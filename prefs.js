import Adw from "gi://Adw";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import Gtk from "gi://Gtk";

import {
  ExtensionPreferences,
  gettext as _,
} from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

const DEFAULT_DOWNLOADS =
  GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
  `${GLib.get_home_dir()}/Downloads`;

const QuickSharePrefsPage = GObject.registerClass(
  class QuickSharePrefsPage extends Adw.PreferencesPage {
    _init(settings, window) {
      super._init({
        title: _("Quick Share"),
        icon_name: "send-to-symbolic",
      });

      this._settings = settings;
      this._window = window;

      const group = new Adw.PreferencesGroup({
        title: _("Daemon Settings"),
        description: _("Changes apply immediately and restart the daemon if it is running."),
      });
      this.add(group);

      const portRow = new Adw.SpinRow({
        title: _("TCP Port"),
        subtitle: _("Port used for incoming transfers (open this port in your firewall)"),
        adjustment: new Gtk.Adjustment({
          lower: 1,
          upper: 65535,
          step_increment: 1,
          page_increment: 100,
        }),
      });
      this._settings.bind(
        "port",
        portRow,
        "value",
        Gio.SettingsBindFlags.DEFAULT,
      );
      group.add(portRow);

      const hostRow = new Adw.EntryRow({
        title: _("Device Name (Hostname)"),
        show_apply_button: true,
      });
      hostRow.text = this._settings.get_string("hostname");
      hostRow.connect("apply", () => {
        this._settings.set_string("hostname", hostRow.text.trim());
      });
      this._settingsChangedId = this._settings.connect(
        "changed::hostname",
        () => {
          const val = this._settings.get_string("hostname");
          if (hostRow.text !== val) {
            hostRow.text = val;
          }
        },
      );
      group.add(hostRow);

      const folderRow = new Adw.ActionRow({
        title: _("Received Files Folder"),
      });
      const updateFolderSubtitle = () => {
        const custom = this._settings.get_string("download-folder").trim();
        folderRow.subtitle = custom || `${DEFAULT_DOWNLOADS} (${_("Default")})`;
      };
      updateFolderSubtitle();
      this._folderChangedId = this._settings.connect(
        "changed::download-folder",
        updateFolderSubtitle,
      );

      const chooseBtn = new Gtk.Button({
        label: _("Choose…"),
        valign: Gtk.Align.CENTER,
      });
      chooseBtn.connect("clicked", () => this._chooseFolder());

      const resetBtn = new Gtk.Button({
        icon_name: "edit-clear-symbolic",
        tooltip_text: _("Reset to default Downloads folder"),
        valign: Gtk.Align.CENTER,
      });
      resetBtn.connect("clicked", () => {
        this._settings.set_string("download-folder", "");
      });

      folderRow.add_suffix(chooseBtn);
      folderRow.add_suffix(resetBtn);
      group.add(folderRow);
    }

    _chooseFolder() {
      const dialog = new Gtk.FileDialog({
        title: _("Select Received Files Folder"),
      });
      const current = this._settings.get_string("download-folder").trim();
      const initialPath = current || DEFAULT_DOWNLOADS;
      dialog.set_initial_folder(Gio.File.new_for_path(initialPath));

      dialog.select_folder(this._window, null, (dlg, res) => {
        try {
          const folder = dlg.select_folder_finish(res);
          const path = folder?.get_path();
          if (path) {
            this._settings.set_string("download-folder", path);
          }
        } catch (e) {
          if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)) {
            console.error(`QuickShare: Failed to select folder: ${e.message}`);
          }
        }
      });
    }

    vfunc_unroot() {
      if (this._settings && this._settingsChangedId) {
        this._settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = 0;
      }
      if (this._settings && this._folderChangedId) {
        this._settings.disconnect(this._folderChangedId);
        this._folderChangedId = 0;
      }
      this._settings = null;
      this._window = null;
      super.vfunc_unroot();
    }
  },
);

export default class QuickSharePreferences extends ExtensionPreferences {
  fillPreferencesWindow(window) {
    const settings = this.getSettings();
    window._settings = settings;
    window.add(new QuickSharePrefsPage(settings, window));
  }
}
