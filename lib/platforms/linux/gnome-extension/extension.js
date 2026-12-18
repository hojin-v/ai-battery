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

function batteryColor(percent, running) {
  if (!running || typeof percent !== "number") return "#a1a1aa";
  if (percent <= 20) return "#ff453a";
  if (percent <= 40) return "#ff9f0a";
  return "#30d158";
}

function formatMenuError(rawError, ko) {
  const raw = String(rawError ?? "").trim();
  if (!raw) return "";
  if (/\b(?:timed out|timeout|ETIMEDOUT)\b/i.test(raw)) {
    return ko ? "응답 시간이 초과되었습니다" : "Request timed out";
  }
  if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/.test(raw) || /\bCannot find (?:module|package)\b/i.test(raw)) {
    return ko
      ? "HUD 실행 파일을 찾을 수 없습니다 · ai-battery hud start로 다시 시작하세요"
      : "HUD files missing · restart with ai-battery hud start";
  }
  if (
    /node:internal\/|\bNode\.js v\d+\.\d+|^\s+at\s+\S+|^\s*\^+\s*$|\b(?:SyntaxError|ReferenceError|TypeError|RangeError|EvalError|URIError)\b|\b(?:is not defined|is not a function|Cannot read properties of)\b|(?:file:\/\/|\/[^\s:'"]+\.[cm]?js|node:[a-z/_-]+):\d+|requireStack:\s*\[|^\s*throw\s+\w+;/m.test(raw)
  ) {
    return ko ? "일시적 내부 오류 (linux-hud.log 확인)" : "Temporary internal error (see linux-hud.log)";
  }
  const cleaned = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" · ")
    .replace(/^Error:\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 120 ? `${cleaned.slice(0, 119).trimEnd()}…` : cleaned;
}

function parseRowLimits(row) {
  if (row?.primary || row?.secondary) {
    return { primary: row.primary || null, secondary: row.secondary || null };
  }
  const meta = String(row?.meta || "").trim();
  if (!meta || meta === "unavailable") return { primary: null, secondary: null };
  const segments = meta.split(/\s*·\s*|\s{2,}/).map(s => s.trim()).filter(Boolean);
  let primary = null;
  let secondary = null;
  for (const seg of segments) {
    const idx = seg.indexOf(" ");
    if (idx <= 0) continue;
    const part = { label: seg.slice(0, idx), value: seg.slice(idx + 1).trim() };
    if (part.label === "7d" || (primary && !secondary)) secondary = part;
    else primary = part;
  }
  return { primary, secondary };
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
      button.menu.box.set_style("padding: 6px 0; border-width: 0;");
      const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      item.set_style("padding: 0; margin: 0;");
      const detail = new St.BoxLayout({ vertical: true, x_expand: true, style: "padding: 4px 0;" });
      item.add_child(detail);
      button.menu.addMenuItem(item);
      const error = new PopupMenu.PopupMenuItem("", { reactive: false, can_focus: false });
      error.set_style("font-size: 11px; color: #a1a1aa;");
      error.label.set_style("max-width: 376px;");
      error.label.clutter_text.line_wrap = true;
      error.label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
      error.label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
      button.menu.addMenuItem(error);
      button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      const refresh = button.menu.addAction("Refresh", () => call(name, "Refresh").catch(console.error));
      const quit = button.menu.addAction("Quit AI Battery", () => call(name, "Quit").catch(console.error));
      for (const action of [refresh, quit]) action.set_style("font-size: 13px; padding: 4px 12px; margin: 0; min-height: 0;");
      button.menu.connect("open-state-changed", (_menu, open) => {
        if (open) call(name, "Refresh", this._cancellable).catch(() => {});
      });
      const panel = { name, button, icon, detail, expandedProvider: "", rowsKey: "", error, refresh, quit, data };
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

  _buildAccountsCard(panel, row, ko) {
    const info = row.accounts || {};
    const items = Array.isArray(info.items) ? info.items : [];
    const card = new St.BoxLayout({
      vertical: true,
      x_expand: true,
      style: "background-color: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.10); border-radius: 7px; padding: 6px 10px; margin: 2px 14px 8px 14px; spacing: 4px;"
    });

    for (const acc of items) {
      const accRow = new St.BoxLayout({ x_expand: true, style: "height: 22px;" });
      const fhVal = acc.fiveHour && typeof acc.fiveHour.remainingPercent === "number" ? Math.round(acc.fiveHour.remainingPercent) : null;
      const fh = fhVal !== null ? `${fhVal}%` : "--%";
      const hasWk = acc.weekly && typeof acc.weekly.remainingPercent === "number";
      const wk = hasWk ? `${Math.round(acc.weekly.remainingPercent)}%` : "";
      const reset = acc.fiveHour?.resetPassed
        ? (ko ? "리셋됨" : "reset")
        : acc.fiveHour?.resetsAt
          ? new Date(acc.fiveHour.resetsAt).toTimeString().slice(0, 5)
          : "";
      const rowColor = acc.active ? "#f5f5f7" : "#a1a1aa";
      const fhColor = acc.active && fhVal !== null
        ? (fhVal <= 20 ? "#ff453a" : fhVal <= 40 ? "#ff9f0a" : "#f5f5f7")
        : rowColor;

      const nameLabel = new St.Label({
        text: acc.label || acc.compactLabel || "",
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: 11.5px; color: ${rowColor}; width: 146px; max-width: 146px; margin-right: 10px;`
      });
      nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
      accRow.add_child(nameLabel);

      accRow.add_child(new St.Label({
        text: "5h",
        y_align: Clutter.ActorAlign.CENTER,
        style: "font-size: 11px; color: #a1a1aa; width: 15px; margin-right: 3px; text-align: left;"
      }));
      accRow.add_child(new St.Label({
        text: fh,
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: 11.5px; color: ${fhColor}; width: 32px; margin-right: 6px; text-align: right;`
      }));
      accRow.add_child(new St.Label({
        text: reset,
        y_align: Clutter.ActorAlign.CENTER,
        style: "font-size: 11px; color: #a1a1aa; width: 36px; margin-right: 10px; text-align: left;"
      }));
      accRow.add_child(new St.Label({
        text: hasWk ? "7d" : "",
        y_align: Clutter.ActorAlign.CENTER,
        style: "font-size: 11px; color: #a1a1aa; width: 15px; margin-right: 3px; text-align: left;"
      }));
      accRow.add_child(new St.Label({
        text: wk,
        y_align: Clutter.ActorAlign.CENTER,
        style: "font-size: 11px; color: #a1a1aa; width: 32px; margin-right: 10px; text-align: right;"
      }));

      if (acc.active) {
        accRow.add_child(new St.Label({
          text: ko ? "사용중" : "Active",
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; color: #30d158; width: 50px; min-width: 50px; max-width: 50px; text-align: center;"
        }));
      } else if (acc.stored) {
        const btn = new St.Button({
          label: ko ? "전환" : "Switch",
          reactive: true,
          can_focus: true,
          y_align: Clutter.ActorAlign.CENTER,
          style: "font-size: 11px; width: 50px; min-width: 50px; max-width: 50px; height: 20px; padding: 0; border-radius: 4px; background-color: rgba(255,255,255,0.12); color: #f5f5f7;"
        });
        btn.connect("clicked", () => {
          call(panel.name, "SwitchAccount", null, new GLib.Variant("(ss)", [row.provider, acc.id])).catch(console.error);
        });
        accRow.add_child(btn);
      } else {
        accRow.add_child(new St.Widget({ style: "width: 50px;" }));
      }
      card.add_child(accRow);
    }

    const actions = new St.BoxLayout({ x_expand: true, style: "height: 22px; margin-top: 2px;" });
    const addBtn = new St.Button({
      label: ko ? "+ 계정 추가" : "+ Add account",
      reactive: true,
      can_focus: true,
      y_align: Clutter.ActorAlign.CENTER,
      style: "font-size: 11.5px; padding: 1px 4px; border-radius: 4px; color: #60a5fa;"
    });
    addBtn.connect("clicked", () => {
      panel.button.menu.close();
      call(panel.name, "AddAccount", null, new GLib.Variant("(s)", [row.provider])).catch(console.error);
    });
    actions.add_child(addBtn);
    actions.add_child(new St.Widget({ x_expand: true }));
    if (items.length) {
      const refreshBtn = new St.Button({
        label: ko ? "새로고침" : "Refresh",
        reactive: true,
        can_focus: true,
        y_align: Clutter.ActorAlign.CENTER,
        style: "font-size: 11.5px; padding: 1px 4px; border-radius: 4px; color: #a1a1aa;"
      });
      refreshBtn.connect("clicked", () => {
        call(panel.name, "RefreshAccounts", null, new GLib.Variant("(s)", [row.provider])).catch(console.error);
      });
      actions.add_child(refreshBtn);
    }
    card.add_child(actions);
    return card;
  }

  _renderRows(panel, data, force = false) {
    const ko = data.language === "ko";
    const rows = Array.isArray(data.rows) && data.rows.length
      ? data.rows
      : [{ provider: "ai", label: "AI Battery", ok: false, percent: null, running: false, meta: "unavailable", accounts: { supported: false } }];

    if (panel.expandedProvider && !rows.some(r => r.provider === panel.expandedProvider && r.accounts?.supported)) {
      panel.expandedProvider = "";
    }

    const key = JSON.stringify({
      language: data.language || "",
      expanded: panel.expandedProvider,
      rows
    });
    if (!force && panel.rowsKey === key) return;
    panel.rowsKey = key;

    panel.detail.destroy_all_children();
    const hasAnyAccounts = rows.some(r => Boolean(r?.accounts?.supported));

    for (const row of rows) {
      const running = row.running === true;
      const percent = typeof row.percent === "number" ? Math.max(0, Math.min(100, row.percent)) : null;
      const primaryColor = running ? "#f5f5f7" : "#a1a1aa";
      const metaColor = running ? "#a1a1aa" : "#8e8e93";
      const hasAccounts = Boolean(row?.accounts?.supported);
      const expanded = hasAccounts && panel.expandedProvider === row.provider;

      const line = new St.BoxLayout({
        x_expand: true,
        style: "padding: 0 14px; height: 34px;"
      });

      const nameLabel = new St.Label({
        text: row.label || row.provider || "",
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: 13px; font-weight: 600; color: ${primaryColor}; width: 58px; margin-right: 10px;`
      });
      line.add_child(nameLabel);

      const trackBg = running ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.06)";
      const trackBorder = running ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.24)";
      const track = new St.BoxLayout({
        y_align: Clutter.ActorAlign.CENTER,
        style: `width: 116px; height: 8px; border-radius: 4px; background-color: ${trackBg}; border: 1px solid ${trackBorder}; margin-right: 10px;`
      });
      const fillW = percent === null ? 0 : (percent > 0 ? Math.max(4, Math.round((percent / 100) * 114)) : 0);
      if (fillW > 0) {
        track.add_child(new St.Widget({
          x_align: Clutter.ActorAlign.START,
          y_align: Clutter.ActorAlign.CENTER,
          style: `width: ${fillW}px; height: 6px; border-radius: 3px; background-color: ${batteryColor(percent, running)};`
        }));
      }
      line.add_child(track);

      line.add_child(new St.Label({
        text: percent === null ? "--%" : `${Math.round(percent)}%`,
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: 13px; font-weight: 700; color: ${primaryColor}; width: 38px; margin-right: 16px; text-align: right;`
      }));

      const ok = row.ok !== undefined ? row.ok === true : String(row.meta || "") !== "unavailable";
      if (!ok) {
        line.add_child(new St.Label({
          text: "unavailable",
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12.5px; color: ${metaColor}; width: 117px; text-align: right;`
        }));
      } else {
        const { primary, secondary } = parseRowLimits(row);
        line.add_child(new St.Label({
          text: primary?.label || "",
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12px; color: ${metaColor}; width: 15px; margin-right: 4px; text-align: left;`
        }));
        line.add_child(new St.Label({
          text: primary?.value || "",
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12.5px; color: ${metaColor}; width: 35px; margin-right: 14px; text-align: left;`
        }));
        line.add_child(new St.Label({
          text: secondary?.label || "",
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12px; color: ${metaColor}; width: 15px; margin-right: 2px; text-align: left;`
        }));
        line.add_child(new St.Label({
          text: secondary?.value || "",
          y_align: Clutter.ActorAlign.CENTER,
          style: `font-size: 12.5px; color: ${metaColor}; width: 32px; text-align: right;`
        }));
      }

      if (hasAnyAccounts) {
        if (hasAccounts) {
          const toggle = new St.Button({
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: `${row.label} ${ko ? "계정" : "Accounts"}`,
            style: `width: 22px; height: 22px; min-width: 22px; min-height: 22px; padding: 0; margin-left: 10px; border-radius: 5px; background-color: ${expanded ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.08)"};`
          });
          toggle.set_child(new St.Icon({
            icon_name: expanded ? "pan-up-symbolic" : "pan-down-symbolic",
            icon_size: 14,
            style: `color: ${expanded ? "#f5f5f7" : "#a1a1aa"};`
          }));
          toggle.connect("clicked", () => {
            panel.expandedProvider = panel.expandedProvider === row.provider ? "" : row.provider;
            this._renderRows(panel, panel.data, true);
          });
          line.add_child(toggle);
        } else {
          line.add_child(new St.Widget({ style: "width: 22px; height: 22px; margin-left: 10px;" }));
        }
      }

      panel.detail.add_child(line);

      if (row.activity) {
        const rightPad = hasAnyAccounts ? 46 : 14;
        panel.detail.add_child(new St.Label({
          text: row.activity,
          style: `font-size: 10.5px; color: #8e8e93; text-align: right; padding: 0 ${rightPad}px 4px 14px;`
        }));
      }

      if (expanded) {
        panel.detail.add_child(this._buildAccountsCard(panel, row, ko));
      }
    }
  }

  _update(panel, data) {
    panel.data = data;
    artwork(panel.icon, data.icon, data.text || "AI Battery");
    this._renderRows(panel, data);
    const ko = data.language === "ko";
    const displayError = data.error ? formatMenuError(data.error, ko) : "";
    panel.error.label.text = displayError
      ? `${ko ? "사용량 조회 실패 · 다시 시도 중" : "Usage unavailable; retrying"}\n${displayError}`
      : "";
    panel.error.visible = Boolean(displayError);
    panel.refresh.label.text = ko ? "새로고침" : "Refresh";
    panel.quit.label.text = ko ? "AI Battery 종료" : "Quit AI Battery";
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
