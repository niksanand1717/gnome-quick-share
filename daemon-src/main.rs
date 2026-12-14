#[macro_use]
extern crate log;

use std::ffi::CString;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use rqs_lib::channel::{ChannelAction, ChannelDirection, ChannelMessage};
use rqs_lib::{State, Visibility, RQS};
use tokio::sync::broadcast;

const DEFAULT_PORT: u32 = 12345;
static HOSTNAME_OVERRIDE: OnceLock<Option<CString>> = OnceLock::new();

#[cfg(unix)]
#[no_mangle]
pub unsafe extern "C" fn uname(buf: *mut libc::utsname) -> libc::c_int {
    type UnameFn = unsafe extern "C" fn(*mut libc::utsname) -> libc::c_int;
    let real_uname: UnameFn = std::mem::transmute(libc::dlsym(
        libc::RTLD_NEXT,
        c"uname".as_ptr(),
    ));
    let ret = real_uname(buf);
    if ret == 0 && !buf.is_null() {
        if let Some(Some(host)) = HOSTNAME_OVERRIDE.get() {
            let bytes = host.as_bytes_with_nul();
            let dst = &mut (*buf).nodename;
            let len = bytes.len().min(dst.len());
            for (d, &b) in dst.iter_mut().zip(bytes[..len].iter()) {
                *d = b as libc::c_char;
            }
            dst[len - 1] = 0;
        }
    }
    ret
}

#[derive(Clone, Default, serde::Serialize)]
struct TransferInfo {
    state: String,
    device: String,
    file: String,
    total_bytes: u64,
    received_bytes: u64,
    progress: u8,
    speed: String,
    last_file: String,
    pid: u32,
}

fn get_status_path() -> PathBuf {
    let runtime_dir = std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(runtime_dir).join("quickshare.json")
}

fn save_status(info: &TransferInfo) {
    if let Ok(json) = serde_json::to_string(info) {
        let _ = fs::write(get_status_path(), json);
    }
}

fn sanitize_filename(raw: &str) -> String {
    let clean = std::path::Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.trim())
        .unwrap_or("");
    if clean.is_empty() {
        "File".to_string()
    } else {
        clean.to_string()
    }
}

#[tokio::main]
async fn main() -> Result<(), anyhow::Error> {
    if std::env::var("RUST_LOG").is_err() {
        std::env::set_var(
            "RUST_LOG",
            "INFO,mdns_sd=ERROR,polling=ERROR,neli=ERROR,bluez_async=ERROR",
        );
    }
    tracing_subscriber::fmt::init();

    let _ = HOSTNAME_OVERRIDE.set(
        std::env::var("QUICKSHARE_HOSTNAME")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|s| CString::new(s).ok()),
    );

    let port = std::env::var("QUICKSHARE_PORT")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&p| p > 0 && p <= u16::MAX as u32)
        .unwrap_or(DEFAULT_PORT);

    let download_dir = std::env::var("QUICKSHARE_DOWNLOAD_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    info!("Starting Quick Share Core Service (rqs_lib) on port {port}...");
    let mut rqs = RQS::new(Visibility::Visible, Some(port), download_dir);
    let (_send_tx, _ble) = rqs.run().await?;

    let discovery_channel = broadcast::channel(10);
    let _ = rqs.discovery(discovery_channel.0);

    let my_pid = std::process::id();
    let state = Arc::new(Mutex::new(TransferInfo {
        state: "idle".to_string(),
        pid: my_pid,
        ..Default::default()
    }));
    save_status(&TransferInfo {
        state: "idle".to_string(),
        pid: my_pid,
        ..Default::default()
    });

    let mut rx = rqs.message_sender.subscribe();
    let sender = rqs.message_sender.clone();
    let state_clone = Arc::clone(&state);

    tokio::spawn(async move {
        let mut last_instant = Instant::now();
        let mut last_ack = 0u64;

        while let Ok(msg) = rx.recv().await {
            if msg.direction != ChannelDirection::LibToFront {
                continue;
            }

            match msg.state {
                Some(State::WaitingForUserConsent) => {
                    info!("Incoming transfer request. Auto-accepting...");
                    let _ = sender.send(ChannelMessage {
                        id: msg.id.clone(),
                        direction: ChannelDirection::FrontToLib,
                        action: Some(ChannelAction::AcceptTransfer),
                        ..Default::default()
                    });

                    if let Some(meta) = &msg.meta {
                        let dev = meta.source.as_ref().map(|s| s.name.clone()).unwrap_or_else(|| "Android Device".to_string());
                        let raw_fname = meta.files.as_ref().and_then(|f| f.first()).cloned().unwrap_or_else(|| "File".to_string());
                        let fname = sanitize_filename(&raw_fname);
                        
                        let mut st = state_clone.lock().unwrap();
                        st.state = "receiving".to_string();
                        st.device = dev.clone();
                        st.file = fname.clone();
                        st.total_bytes = meta.total_bytes;
                        st.received_bytes = 0;
                        st.progress = 0;
                        st.pid = my_pid;
                        last_instant = Instant::now();
                        last_ack = 0;
                        save_status(&st);

                        let _ = Command::new("notify-send")
                            .args([
                                "-i", "send-to-symbolic",
                                "-u", "low",
                                "Quick Share",
                                &format!("Receiving from {}: {}", dev, fname)
                            ])
                            .spawn();
                    }
                }
                Some(State::ReceivingFiles) => {
                    if let Some(meta) = &msg.meta {
                        let now = Instant::now();
                        let elapsed = now.duration_since(last_instant).as_secs_f64();
                        let mut speed_str = String::new();

                        if elapsed >= 0.5 {
                            let diff = meta.ack_bytes.saturating_sub(last_ack);
                            let mbps = (diff as f64 / elapsed) / (1024.0 * 1024.0);
                            speed_str = format!("{:.1} MB/s", mbps);
                            last_instant = now;
                            last_ack = meta.ack_bytes;
                        }

                        let percent = if meta.total_bytes > 0 {
                            ((meta.ack_bytes as f64 / meta.total_bytes as f64) * 100.0) as u8
                        } else {
                            0
                        };

                        let mut st = state_clone.lock().unwrap();
                        st.state = "receiving".to_string();
                        st.received_bytes = meta.ack_bytes;
                        st.total_bytes = meta.total_bytes;
                        st.progress = percent.min(100);
                        if !speed_str.is_empty() {
                            st.speed = speed_str;
                        }
                        save_status(&st);
                    }
                }
                Some(State::Finished) => {
                    let mut st = state_clone.lock().unwrap();
                    st.state = "finished".to_string();
                    st.progress = 100;
                    let last = st.file.clone();
                    st.last_file = last.clone();
                    save_status(&st);

                    let _ = Command::new("notify-send")
                        .args([
                            "-i", "send-to-symbolic",
                            "-u", "normal",
                            "Quick Share",
                            &format!("✓ Received: {} (Saved to Downloads)", last)
                        ])
                        .spawn();
                    info!("Transfer finished successfully.");
                }
                Some(State::Cancelled) | Some(State::Disconnected) | Some(State::Rejected) => {
                    let mut st = state_clone.lock().unwrap();
                    if st.state == "receiving" {
                        info!("Transfer ended ({:?}). Resetting state to idle.", msg.state);
                        st.state = "idle".to_string();
                        st.progress = 0;
                        st.speed = String::new();
                        save_status(&st);
                    }
                }
                _ => {}
            }
        }
    });

    info!("Quick Share Daemon running (1 start + 1 finish notification). Ready for transfers.");
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate())?;
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                info!("Received SIGINT signal.");
            }
            _ = sigterm.recv() => {
                info!("Received SIGTERM signal.");
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }

    info!("Stopping service cleanly.");
    let _ = fs::remove_file(get_status_path());
    rqs.stop().await;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename_traversal() {
        assert_eq!(sanitize_filename("../../etc/shadow"), "shadow");
        assert_eq!(sanitize_filename("/var/tmp/bad.sh"), "bad.sh");
        assert_eq!(sanitize_filename("safe_file.png"), "safe_file.png");
        assert_eq!(sanitize_filename(""), "File");
        assert_eq!(sanitize_filename("   "), "File");
    }

    #[test]
    fn test_transfer_info_serialization() {
        let info = TransferInfo {
            state: "receiving".to_string(),
            device: "Galaxy A54".to_string(),
            file: "video.mp4".to_string(),
            total_bytes: 1000,
            received_bytes: 500,
            progress: 50,
            speed: "12.5 MB/s".to_string(),
            last_file: String::new(),
            pid: 12345,
        };
        let json = serde_json::to_string(&info).expect("Failed to serialize");
        assert!(json.contains("\"pid\":12345"));
        assert!(json.contains("\"progress\":50"));
        assert!(json.contains("\"state\":\"receiving\""));
        assert!(json.contains("\"device\":\"Galaxy A54\""));
    }
}
