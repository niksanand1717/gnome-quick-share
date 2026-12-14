import GObject from "gi://GObject";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import St from "gi://St";
import Clutter from "gi://Clutter";
import Pango from "gi://Pango";

import {
  Extension,
  gettext as _,
} from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import {
  QuickMenuToggle,
  SystemIndicator,
} from "resource:///org/gnome/shell/ui/quickSettings.js";

Gio._promisify(
  Gio.File.prototype,
  "load_contents_async",
  "load_contents_finish",
);

const DOWNLOADS_PATH =
  GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
  `${GLib.get_home_dir()}/Downloads`;
const STATUS_PATH = `${GLib.get_user_runtime_dir()}/quickshare.json`;

function findDaemonBinary(extensionPath) {
  if (extensionPath) {
    const bundled = Gio.File.new_for_path(
      `${extensionPath}/bin/quickshare-daemon`,
    );
    if (bundled.query_exists(null)) return bundled.get_path();
  }
  const userLocal = Gio.File.new_for_path(
    `${GLib.get_home_dir()}/.local/bin/quickshare-daemon`,
  );
  if (userLocal.query_exists(null)) return userLocal.get_path();

  const inPath = GLib.find_program_in_path("quickshare-daemon");
  if (inPath) return inPath;

  return userLocal.get_path();
}

async function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    const procDir = Gio.File.new_for_path(`/proc/${pid}`);
    if (!procDir.query_exists(null)) return false;
    const cmdFile = Gio.File.new_for_path(`/proc/${pid}/cmdline`);
    if (!cmdFile.query_exists(null)) return false;
    const [bytes] = await cmdFile.load_contents_async(null);
    if (!bytes) return false;
    const cmd = new TextDecoder("utf-8").decode(bytes);
    return cmd.includes("quickshare-daemon") || cmd.includes("core_bin");
  } catch (e) {
    return false;
  }
}

const QuickShareToggle = GObject.registerClass(
  class QuickShareToggle extends QuickMenuToggle {
    _init(indicator, extensionPath, settings) {
      super._init({
        title: _("Quick Share"),
        subtitle: _("Checking..."),
        iconName: "send-to-symbolic",
        toggleMode: true,
      });

      this._indicator = indicator;
      this._settings = settings;
      this._daemonPath = findDaemonBinary(extensionPath);
      this._daemonProc = null;
      this._daemonExitPromise = null;
      this._currentProgress = 0;
      this._destroyed = false;
      this._cancellable = new Gio.Cancellable();

      this.menu.setHeader("send-to-symbolic", _("Quick Share"), this._getHostName());

      this._settings.connectObject(
        "changed",
        () => this._onSettingsChanged(),
        this,
      );

      this._statusSection = new PopupMenu.PopupMenuSection();
      this.menu.addMenuItem(this._statusSection);

      this._statusItem = new PopupMenu.PopupMenuItem(
        _("Ready for transfers (Visible to all)"),
        {
          reactive: false,
          can_focus: false,
        },
      );
      this._statusSection.addMenuItem(this._statusItem);

      this._progressBox = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: "quick-share-progress-container",
        x_expand: true,
      });

      const headerBox = new St.BoxLayout({ x_expand: true });
      this._fileNameLabel = new St.Label({
        text: _("File"),
        style_class: "quick-share-title-text",
        x_expand: true,
      });
      this._fileNameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

      this._percentLabel = new St.Label({
        text: "0%",
        style_class: "quick-share-title-text",
        x_align: Clutter.ActorAlign.END,
      });
      headerBox.add_child(this._fileNameLabel);
      headerBox.add_child(this._percentLabel);
      this._progressBox.add_child(headerBox);

      this._barBg = new St.Widget({
        style_class: "quick-share-progress-bg",
        x_expand: true,
      });
      this._barFill = new St.Widget({
        style_class: "quick-share-progress-fill",
        width: 0,
      });
      this._barBg.add_child(this._barFill);
      this._progressBox.add_child(this._barBg);

      this._barBg.connectObject(
        "notify::allocation",
        () => {
          this._updateFillBar(this._currentProgress);
        },
        this,
      );

      this._detailsLabel = new St.Label({
        text: "",
        style_class: "quick-share-sub-text",
      });
      this._progressBox.add_child(this._detailsLabel);

      this._progressMenuItem = new PopupMenu.PopupBaseMenuItem({
        reactive: false,
        can_focus: false,
      });
      this._progressMenuItem.add_child(this._progressBox);
      this._progressMenuItem.hide();
      this.menu.addMenuItem(this._progressMenuItem);

      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

      this._openDownloadsItem = new PopupMenu.PopupMenuItem(
        _("Open Received Files"),
      );
      this._openDownloadsItem.connectObject(
        "activate",
        () => {
          try {
            Gio.AppInfo.launch_default_for_uri(
              GLib.filename_to_uri(this._getDownloadsPath(), null),
              null,
            );
          } catch (e) {
            console.error(`QuickShare: Failed to open Downloads: ${e.message}`);
          }
        },
        this,
      );
      this.menu.addMenuItem(this._openDownloadsItem);

      this.connectObject(
        "clicked",
        () => {
          this._toggleService();
        },
        this,
      );

      this._setupFileMonitor();

      this._syncState();
    }

    _updateFillBar(percent) {
      this._currentProgress = percent;
      const alloc = this._barBg.get_allocation_box();
      const availableWidth = alloc ? alloc.x2 - alloc.x1 : 0;
      const totalWidth =
        availableWidth > 0 ? availableWidth : this._barBg.get_width() || 240;
      const fillWidth = Math.max(
        4,
        Math.round(((percent || 0) / 100) * totalWidth),
      );
      this._barFill.set_width(fillWidth);
    }

    _setupFileMonitor() {
      try {
        const runDir = Gio.File.new_for_path(GLib.get_user_runtime_dir());
        this._dirMonitor = runDir.monitor_directory(
          Gio.FileMonitorFlags.NONE,
          null,
        );
        this._dirMonitor.connectObject(
          "changed",
          (mon, file, otherFile, eventType) => {
            if (file.get_basename() === "quickshare.json") {
              this._syncState();
            }
          },
          this,
        );
      } catch (e) {
        console.error(
          `QuickShare: Failed to setup directory monitor: ${e.message}`,
        );
      }
    }

    _getHostName() {
      const custom = this._settings?.get_string("hostname").trim();
      return custom || GLib.get_host_name();
    }

    _getDownloadsPath() {
      const custom = this._settings?.get_string("download-folder").trim();
      return custom || DOWNLOADS_PATH;
    }

    async _onSettingsChanged() {
      this.menu.setHeader("send-to-symbolic", _("Quick Share"), this._getHostName());
      const data = await this._readStatusFile();
      if (this._destroyed) return;
      const wasRunning = await this._isDaemonRunning(data);
      if (this._destroyed) return;
      if (wasRunning) {
        this.subtitle = _("Restarting...");
        await this._stopDaemon();
        if (this._destroyed) return;
        this._launchDaemon();
      }
      await this._syncState();
    }

    async _toggleService() {
      if (this.checked) {
        this.subtitle = _("Starting...");
        this._launchDaemon();
      } else {
        this.subtitle = _("Stopping...");
        await this._stopDaemon();
        if (this._destroyed) return;
        await this._syncState();
      }
    }

    _launchDaemon() {
      try {
        const launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.NONE);
        launcher.setenv(
          "QUICKSHARE_PORT",
          `${this._settings.get_int("port")}`,
          true,
        );
        const host = this._settings.get_string("hostname").trim();
        if (host) {
          launcher.setenv("QUICKSHARE_HOSTNAME", host, true);
        } else {
          launcher.unsetenv("QUICKSHARE_HOSTNAME");
        }
        const downloadDir = this._settings.get_string("download-folder").trim();
        if (downloadDir) {
          launcher.setenv("QUICKSHARE_DOWNLOAD_DIR", downloadDir, true);
        } else {
          launcher.unsetenv("QUICKSHARE_DOWNLOAD_DIR");
        }

        const proc = launcher.spawnv([this._daemonPath]);
        this._daemonProc = proc;
        this._daemonExitPromise = new Promise((resolve) => {
          proc.wait_async(this._cancellable, (p, res) => {
            try {
              p.wait_finish(res);
            } catch (e) {}
            if (this._daemonProc === proc) {
              this._daemonProc = null;
              this._daemonExitPromise = null;
            }
            resolve();
            if (!this._destroyed) {
              this._syncState();
            }
          });
        });
      } catch (e) {
        console.error(`QuickShare: Error launching daemon: ${e.message}`);
        this._syncState();
      }
    }

    async _stopDaemon() {
      try {
        if (this._daemonProc) {
          const exitPromise = this._daemonExitPromise;
          this._daemonProc.send_signal(15);
          this._daemonProc = null;
          if (exitPromise) {
            await exitPromise;
          }
        } else {
          const data = await this._readStatusFile();
          if (data && data.pid && (await isPidAlive(data.pid))) {
            try {
              const proc = new Gio.Subprocess({
                argv: ["kill", "-15", `${data.pid}`],
                flags: Gio.SubprocessFlags.NONE,
              });
              proc.init(null);
            } catch (e) {
              console.error(`QuickShare: Error stopping daemon: ${e.message}`);
            }
          }
        }
      } catch (e) {
        console.error(`QuickShare: Error stopping daemon: ${e.message}`);
      }
    }

    async _readStatusFile() {
      try {
        const file = Gio.File.new_for_path(STATUS_PATH);
        if (!file.query_exists(null)) return null;
        const [bytes] = await file.load_contents_async(null);
        if (!bytes) return null;
        const str = new TextDecoder("utf-8").decode(bytes).trim();
        if (!str) return null;
        return JSON.parse(str);
      } catch (e) {
        return null;
      }
    }

    async _isDaemonRunning(statusData) {
      if (this._daemonProc) {
        return true;
      }
      if (statusData && statusData.pid) {
        return await isPidAlive(statusData.pid);
      }
      return false;
    }

    async _syncState() {
      const data = await this._readStatusFile();
      if (this._destroyed) return;
      const isRunning = await this._isDaemonRunning(data);
      if (this._destroyed) return;

      this.checked = isRunning;
      this._indicator.updateVisible(isRunning);

      if (!isRunning) {
        this.subtitle = _("Off");
        this._statusItem.label.text = _("Quick Share is turned off");
        this._progressMenuItem.hide();
        return;
      }

      if (data && data.state === "receiving") {
        const p = data.progress || 0;
        const speed = data.speed ? ` • ${data.speed}` : "";
        this.subtitle = _(`Receiving ${p}%${speed}`);

        this._statusItem.label.text = data.device
          ? _(`Receiving from ${data.device}`)
          : _("Receiving...");
        this._fileNameLabel.text = data.file || _("File");
        this._percentLabel.text = `${p}%`;
        this._detailsLabel.text = data.speed ? `${data.speed}` : "";

        this._updateFillBar(p);
        this._progressMenuItem.show();
      } else if (data && data.state === "finished" && data.last_file) {
        this.subtitle = _("Visible");
        this._statusItem.label.text = _("Ready for transfers (Visible to all)");
        this._fileNameLabel.text = `✓ ${data.last_file}`;
        this._percentLabel.text = "100%";
        const folderName = GLib.path_get_basename(this._getDownloadsPath());
        this._detailsLabel.text = _(`Saved to ${folderName}`);
        this._updateFillBar(100);
        this._progressMenuItem.show();
      } else {
        this.subtitle = _("Visible");
        this._statusItem.label.text = _("Ready for transfers (Visible to all)");
        this._progressMenuItem.hide();
      }
    }

    destroy() {
      this._destroyed = true;
      if (this._cancellable) {
        this._cancellable.cancel();
        this._cancellable = null;
      }
      this.disconnectObject(this);
      if (this._settings) {
        this._settings.disconnectObject(this);
        this._settings = null;
      }
      if (this._barBg) {
        this._barBg.disconnectObject(this);
      }
      if (this._openDownloadsItem) {
        this._openDownloadsItem.disconnectObject(this);
        this._openDownloadsItem.destroy();
        this._openDownloadsItem = null;
      }
      if (this._dirMonitor) {
        this._dirMonitor.disconnectObject(this);
        this._dirMonitor.cancel();
        this._dirMonitor = null;
      }
      if (this._barFill) {
        this._barFill.destroy();
        this._barFill = null;
      }
      if (this._barBg) {
        this._barBg.destroy();
        this._barBg = null;
      }
      if (this._fileNameLabel) {
        this._fileNameLabel.destroy();
        this._fileNameLabel = null;
      }
      if (this._percentLabel) {
        this._percentLabel.destroy();
        this._percentLabel = null;
      }
      if (this._detailsLabel) {
        this._detailsLabel.destroy();
        this._detailsLabel = null;
      }
      if (this._progressBox) {
        this._progressBox.destroy();
        this._progressBox = null;
      }
      if (this._progressMenuItem) {
        this._progressMenuItem.destroy();
        this._progressMenuItem = null;
      }
      if (this._statusItem) {
        this._statusItem.destroy();
        this._statusItem = null;
      }
      if (this._statusSection) {
        this._statusSection.destroy();
        this._statusSection = null;
      }
      super.destroy();
    }
  },
);

const QuickShareIndicator = GObject.registerClass(
  class QuickShareIndicator extends SystemIndicator {
    _init(extensionPath, settings) {
      super._init();

      this._icon = this._addIndicator();
      this._icon.icon_name = "send-to-symbolic";
      this._icon.visible = false;

      this.quickToggle = new QuickShareToggle(this, extensionPath, settings);
      this.quickSettingsItems.push(this.quickToggle);
    }

    updateVisible(visible) {
      if (this._icon) {
        this._icon.visible = visible;
      }
    }

    destroy() {
      if (this.quickToggle) {
        this.quickToggle.destroy();
        this.quickToggle = null;
      }
      if (this._icon) {
        this._icon.destroy();
        this._icon = null;
      }
      super.destroy();
    }
  },
);

export default class QuickShareExtension extends Extension {
  enable() {
    this._settings = this.getSettings();
    this._indicator = new QuickShareIndicator(this.path, this._settings);
    Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
  }

  disable() {
    if (this._indicator) {
      this._indicator.destroy();
      this._indicator = null;
    }
    this._settings = null;
  }
}
