// AI Battery managed GNOME panel. Usage collection stays in the separate service.
import Clutter from "gi://Clutter";
import Cogl from "gi://Cogl";
import GdkPixbuf from "gi://GdkPixbuf";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import St from "gi://St";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

const prefix = "org.hnode.AiBattery.Hud.state_";
const iface = "org.hnode.AiBattery.Hud";
const object = "/org/hnode/AiBattery/Hud";

function call(name, method, cancellable = null, params = null) {
  return new Promise((resolve, reject) => {
    Gio.DBus.session.call(name, object, iface, method, params, null, Gio.DBusCallFlags.NO_AUTO_START, 3000, cancellable,
      (bus, result) => { try { resolve(bus.call_finish(result).deepUnpack()); } catch (error) { reject(error); } });
  });
}

function artwork(actor, file, description) {
  const themeScale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
  const renderScale = Math.max(2, themeScale);
  if (actor._artwork === `${file}:${renderScale}`) return;
  let pixbuf = GdkPixbuf.Pixbuf.new_from_file(file);
  const width = pixbuf.width;
  const height = pixbuf.height;
  pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(file, width * renderScale, height * renderScale, false);
  const content = St.ImageContent.new_with_preferred_size(width, height);
  const format = pixbuf.has_alpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
  if (content.set_bytes) {
    content.set_bytes(global.stage.context.get_backend().get_cogl_context(), pixbuf.read_pixel_bytes(), format,
      pixbuf.width, pixbuf.height, pixbuf.rowstride);
  } else {
    content.set_data(pixbuf.get_pixels(), format, pixbuf.width, pixbuf.height, pixbuf.rowstride);
  }
  actor.set_content(content);
  actor.set_size(width, height);
  actor.accessible_name = description;
  actor._artwork = `${file}:${renderScale}`;
}

export default class AiBattery extends Extension {
  enable() {
    this._panels = new Map();
    this._pending = new Set();
    this._cancellable = new Gio.Cancellable();
    this._changed = Gio.DBus.session.signal_subscribe(null, iface, "Changed", object, null, Gio.DBusSignalFlags.NONE,
      (_bus, _sender, _path, _iface, _signal, parameters) => {
        try {
          const data = JSON.parse(parameters.deepUnpack()[0]);
          if (data.app === "ai-battery" && data.busName?.startsWith(prefix)) this._add(data.busName);
        } catch (error) { console.error(error); }
      });
    this._names = Gio.DBus.session.signal_subscribe("org.freedesktop.DBus", "org.freedesktop.DBus", "NameOwnerChanged",
      "/org/freedesktop/DBus", null, Gio.DBusSignalFlags.NONE, (_bus, _sender, _path, _iface, _signal, parameters) => {
        const [name, , owner] = parameters.deepUnpack();
        if (!name.startsWith(prefix)) return;
        if (owner) this._add(name);
        else this._remove(name);
      });
    Gio.DBus.session.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames", null, null,
      Gio.DBusCallFlags.NONE, 3000, this._cancellable, (bus, result) => {
        try {
          for (const name of bus.call_finish(result).deepUnpack()[0]) if (name.startsWith(prefix)) this._add(name);
        } catch (error) { if (this._cancellable && !this._cancellable.is_cancelled()) console.error(error); }
      });
    this._scale = St.ThemeContext.get_for_stage(global.stage).connect("notify::scale-factor", () => {
      for (const panel of this._panels.values()) this._update(panel, panel.data);
    });
  }

  async _add(name) {
    if (!this._panels || this._panels.has(name) || this._pending.has(name)) return;
    this._pending.add(name);
    try {
      const [json] = await call(name, "GetStatus", this._cancellable);
      if (!this._panels) return;
      const data = JSON.parse(json);
      if (data.app !== "ai-battery" || !data.detailImage) return;
      const button = new PanelMenu.Button(1, "AI Battery");
      const icon = new St.Widget({ content_gravity: Clutter.ContentGravity.RESIZE_FILL, y_align: Clutter.ActorAlign.CENTER });
      button.add_child(icon);
      button.menu.actor.set_style("-arrow-border-width: 0; -arrow-border-color: transparent;");
      button.menu.box.set_style("padding: 6px 0;");
      const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      item.set_style("padding: 0;");
      const detail = new St.Widget({ content_gravity: Clutter.ContentGravity.RESIZE_FILL });
      item.add_child(detail);
      button.menu.addMenuItem(item);
      const accountSection = new PopupMenu.PopupMenuSection();
      button.menu.addMenuItem(accountSection);
      const error = new PopupMenu.PopupMenuItem("", { reactive: false, can_focus: false });
      error.set_style("font-size: 11px; color: #a1a1aa;");
      button.menu.addMenuItem(error);
      button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      const refresh = button.menu.addAction("Refresh", () => call(name, "Refresh").catch(console.error));
      const quit = button.menu.addAction("Quit AI Battery", () => call(name, "Quit").catch(console.error));
      for (const action of [refresh, quit]) action.set_style("font-size: 13px; padding: 4px 12px; margin: 0; min-height: 0;");
      button.menu.connect("open-state-changed", (_menu, open) => {
        if (open) call(name, "Refresh", this._cancellable).catch(() => {});
      });
      const panel = { name, button, icon, detail, accountSection, accountMenus: new Map(), accountKey: "", error, refresh, quit, data };
      panel.signal = Gio.DBus.session.signal_subscribe(name, iface, "Changed", object, null, Gio.DBusSignalFlags.NONE,
        (_bus, _sender, _path, _iface, _signal, parameters) => {
          try { this._update(panel, JSON.parse(parameters.deepUnpack()[0])); } catch (error) { console.error(error); }
        });
      this._panels.set(name, panel);
      this._update(panel, data);
      Main.panel.addToStatusArea(`ai-battery-${name.slice(prefix.length)}`, button, 0, "right");
      await call(name, "Claim", this._cancellable);
    } catch (error) {
      this._remove(name);
      if (this._cancellable && !this._cancellable.is_cancelled()) console.error(error);
    } finally { this._pending?.delete(name); }
  }

  _updateAccounts(panel, data) {
    const ko = data.language === "ko";
    const rows = (data.rows || []).filter(row => row?.accounts?.supported);
    const key = JSON.stringify({
      language: data.language || "",
      rows: rows.map(row => ({ provider: row.provider, label: row.label, accounts: row.accounts }))
    });
    if (panel.accountKey === key) return;
    panel.accountKey = key;

    const wasOpen = new Set();
    for (const [provider, submenu] of panel.accountMenus.entries()) {
      if (submenu.menu?.isOpen) wasOpen.add(provider);
    }
    panel.accountSection.removeAll();
    panel.accountMenus.clear();

    for (const row of rows) {
      const info = row.accounts;
      const items = Array.isArray(info.items) ? info.items : [];
      const activeSuffix = info.activeLabel ? ` · ${info.activeLabel}` : "";
      const countSuffix = info.count > 0 ? ` (${info.count})` : "";
      const title = `${row.label} ${ko ? "계정" : "Accounts"}${activeSuffix}${countSuffix}`;
      const sub = new PopupMenu.PopupSubMenuMenuItem(title, false);
      sub.set_style("font-size: 12px; padding: 3px 12px; margin: 0; min-height: 0; color: #a1a1aa;");

      for (const acc of items) {
        const entry = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
        entry.set_style("padding: 3px 12px 3px 18px; min-height: 0;");
        const box = new St.BoxLayout({ x_expand: true, style: "spacing: 6px;" });
        const fhVal = acc.fiveHour && typeof acc.fiveHour.remainingPercent === "number" ? Math.round(acc.fiveHour.remainingPercent) : null;
        const fh = fhVal !== null ? `${fhVal}%` : "--%";
        const hasWk = acc.weekly && typeof acc.weekly.remainingPercent === "number";
        const wk = hasWk ? `${Math.round(acc.weekly.remainingPercent)}%` : "";
        const reset = acc.fiveHour?.resetPassed
          ? (ko ? "리셋됨" : "reset")
          : acc.fiveHour?.resetsAt
            ? new Date(acc.fiveHour.resetsAt).toTimeString().slice(0, 5)
            : "";
        const rowColor = acc.active ? "#ffffff" : "#a1a1aa";
        const fhColor = acc.active && fhVal !== null
          ? (fhVal <= 20 ? "#ff453a" : fhVal <= 40 ? "#ff9f0a" : "#ffffff")
          : rowColor;
        const nameLabel = new St.Label({
          text: acc.label || acc.compactLabel || "",
          y_align: Clutter.ActorAlign.CENTER,
          x_expand: true,
          style: `font-size: 12px; color: ${rowColor}; width: 152px; max-width: 152px; margin-right: 8px;`
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(nameLabel);
        box.add_child(new St.Label({
          text: "5h",
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; color: #a1a1aa; width: 16px; text-align: left;"
        }));
        box.add_child(new St.Label({
          text: fh,
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12px; color: ${fhColor}; width: 36px; text-align: right;`
        }));
        box.add_child(new St.Label({
          text: reset,
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; color: #a1a1aa; width: 44px; text-align: left; margin-right: 10px;"
        }));
        box.add_child(new St.Label({
          text: hasWk ? "7d" : "",
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; color: #a1a1aa; width: 16px; text-align: left;"
        }));
        box.add_child(new St.Label({
          text: wk,
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; color: #a1a1aa; width: 36px; text-align: right; margin-right: 12px;"
        }));
        if (acc.active) {
          box.add_child(new St.Label({
            text: ko ? "사용중" : "Active",
            y_align: Clutter.ActorAlign.CENTER,
            style: "font-size: 11px; color: #30d158; width: 52px; text-align: center;"
          }));
        } else if (acc.stored) {
          const btn = new St.Button({
            label: ko ? "전환" : "Switch",
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: "font-size: 11px; width: 52px; padding: 2px 6px; border-radius: 4px; background-color: rgba(255,255,255,0.12); color: #ffffff;"
          });
          btn.connect("clicked", () => {
            call(panel.name, "SwitchAccount", null, new GLib.Variant("(ss)", [row.provider, acc.id])).catch(console.error);
          });
          box.add_child(btn);
        }
        entry.add_child(box);
        sub.menu.addMenuItem(entry);
      }

      const actionsRow = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      actionsRow.set_style("padding: 4px 12px 4px 20px; min-height: 0;");
      const actionsBox = new St.BoxLayout({ x_expand: true, style: "spacing: 8px;" });
      const addBtn = new St.Button({
        label: ko ? "+ 계정 추가" : "+ Add account",
        reactive: true,
        can_focus: true,
        style: "font-size: 11px; padding: 2px 8px; border-radius: 4px; background-color: rgba(255,255,255,0.08); color: #d4d4d8;"
      });
      addBtn.connect("clicked", () => {
        panel.button.menu.close();
        call(panel.name, "AddAccount", null, new GLib.Variant("(s)", [row.provider])).catch(console.error);
      });
      actionsBox.add_child(addBtn);
      if (items.length) {
        const refreshBtn = new St.Button({
          label: ko ? "↻ 새로고침" : "↻ Refresh",
          reactive: true,
          can_focus: true,
          style: "font-size: 11px; padding: 2px 8px; border-radius: 4px; background-color: rgba(255,255,255,0.08); color: #d4d4d8;"
        });
        refreshBtn.connect("clicked", () => {
          call(panel.name, "RefreshAccounts", null, new GLib.Variant("(s)", [row.provider])).catch(console.error);
        });
        actionsBox.add_child(refreshBtn);
      }
      actionsRow.add_child(actionsBox);
      sub.menu.addMenuItem(actionsRow);

      panel.accountSection.addMenuItem(sub);
      panel.accountMenus.set(row.provider, sub);
      if (wasOpen.has(row.provider)) sub.setSubmenuShown(true);
    }
  }

  _update(panel, data) {
    panel.data = data;
    artwork(panel.icon, data.icon, data.text || "AI Battery");
    artwork(panel.detail, data.detailImage, data.text || "AI Battery usage");
    this._updateAccounts(panel, data);
    panel.error.label.text = data.error ? `${data.language === "ko" ? "사용량 조회 실패 · 다시 시도 중" : "Usage unavailable; retrying"}\n${data.error}` : "";
    panel.error.visible = Boolean(data.error);
    panel.refresh.label.text = data.language === "ko" ? "새로고침" : "Refresh";
    panel.quit.label.text = data.language === "ko" ? "AI Battery 종료" : "Quit AI Battery";
  }

  _remove(name) {
    const panel = this._panels?.get(name);
    if (!panel) return;
    Gio.DBus.session.signal_unsubscribe(panel.signal);
    panel.button.destroy();
    this._panels.delete(name);
    call(name, "Release").catch(() => {});
  }

  disable() {
    this._cancellable.cancel();
    Gio.DBus.session.signal_unsubscribe(this._names);
    Gio.DBus.session.signal_unsubscribe(this._changed);
    St.ThemeContext.get_for_stage(global.stage).disconnect(this._scale);
    for (const name of this._panels.keys()) this._remove(name);
    this._panels = null;
    this._pending = null;
    this._cancellable = null;
  }
}
