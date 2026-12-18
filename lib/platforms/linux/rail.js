// Native GJS floating vertical rail HUD: GTK3 owns the window, Node owns usage scans.
import Cairo from "cairo";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { createErrorLogTracker, formatHudError, hudRetryDelaySeconds } from "./hud-error.js";

const value = (name, fallback = "") => {
  const index = ARGV.indexOf(name);
  return index >= 0 ? ARGV[index + 1] : fallback;
};
const busName = value("--bus-name");
const controlPath = "/org/hnode/AiBattery/Hud";
const controlInterface = "org.hnode.AiBattery.Hud";
const env = Object.fromEntries(["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"].map(name => [name, GLib.getenv(name)]));

function railLanguage(vars) {
  const explicit = Boolean(vars.LANGUAGE?.trim());
  const candidates = explicit
    ? vars.LANGUAGE.split(":")
    : [vars.LC_ALL || vars.LC_MESSAGES || vars.LANG || "", ...(GLib.get_language_names?.() || [])];
  for (const candidate of candidates) {
    const base = String(candidate || "").trim().toLowerCase().split(/[_@.\-]/)[0];
    if (base === "ko") return "ko";
    if (base === "en") return "en";
    if (["c", "posix"].includes(base) && explicit) return "en";
  }
  return "en";
}

const language = railLanguage(env);
const t = (english, korean) => language === "ko" ? korean : english;
const encode = text => new TextEncoder().encode(text);
const clampScale = s => Math.max(0.5, Math.min(3.0, Math.round((Number(s) || 1) * 100) / 100));

function rectCoversMonitor(rect, monitor, tolerance = 2) {
  if (!rect || !monitor) return false;
  return rect.x <= monitor.x + tolerance
    && rect.y <= monitor.y + tolerance
    && (rect.x + rect.width) >= (monitor.x + monitor.width - tolerance)
    && (rect.y + rect.height) >= (monitor.y + monitor.height - tolerance);
}

function rectSubstantialOnMonitor(rect, monitor) {
  if (!rect || !monitor) return false;
  const left = Math.max(rect.x, monitor.x);
  const top = Math.max(rect.y, monitor.y);
  const right = Math.min(rect.x + rect.width, monitor.x + monitor.width);
  const bottom = Math.min(rect.y + rect.height, monitor.y + monitor.height);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  const area = Math.max(1, monitor.width * monitor.height);
  return (width * height) / area >= 0.2;
}

function rectCenterInMonitor(rect, monitor) {
  if (!rect || !monitor || rect.width <= 0 || rect.height <= 0) return false;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return cx >= monitor.x && cx < monitor.x + monitor.width
    && cy >= monitor.y && cy < monitor.y + monitor.height;
}

let Gtk;
let Gdk;
let GdkPixbuf;
let GLibUnix;

async function main() {
  try {
    const giGtk = await import("gi://Gtk?version=3.0");
    const giGdk = await import("gi://Gdk?version=3.0");
    Gtk = giGtk.default;
    Gdk = giGdk.default;
    ({ default: GdkPixbuf } = await import("gi://GdkPixbuf?version=2.0"));
    try { ({ default: GLibUnix } = await import("gi://GLibUnix?version=2.0")); } catch { /* Older GLib exports signal_add on GLib. */ }
    let sessionAvailable = true;
    try {
      Gio.bus_get_sync(Gio.BusType.SESSION, null);
    } catch {
      sessionAvailable = false;
    }
    const displayAvailable = Boolean(GLib.getenv("DISPLAY") || GLib.getenv("WAYLAND_DISPLAY"));
    if (ARGV.includes("--probe")) {
      print(JSON.stringify({ sessionAvailable, displayAvailable }));
    } else if (!sessionAvailable || !displayAvailable) {
      throw new Error("No graphical desktop session");
    } else {
      runRail();
    }
  } catch (error) {
    printerr(`ai-battery-hud: ${error.message}`);
    throw error;
  }
}

const controlXml = `<node><interface name="org.hnode.AiBattery.Hud">
  <method name="GetStatus"><arg type="s" direction="out"/></method>
  <method name="Refresh"/><method name="Quit"/>
</interface></node>`;

function runRail() {
  Gtk.init(null);
  const loop = new GLib.MainLoop(null, false);
  const readyFile = value("--ready");
  const interval = Math.max(1, Number(value("--interval", "2")) || 2);
  const provider = value("--provider", "all");
  let scale = clampScale(value("--scale", "1"));
  const pid = new Gio.Credentials().get_unix_pid();
  let snapshot = null;
  let lastError = null;
  let consecutiveErrors = 0;
  const errorLog = createErrorLogTracker();
  let pixbuf = null;
  let railImagePath = "";
  let baseWidth = 44;
  let baseHeight = 130;
  let ready = false;
  let busy = false;
  let pending = false;
  let timer = 0;
  let fullscreenTimer = 0;
  let hiddenForFullscreen = false;
  let fullscreenClearSince = 0;
  let savedPos = null;
  let subprocess = null;
  let fastUntil = 0;
  let owner = 0;
  let controlExport = null;

  const cssProvider = new Gtk.CssProvider();
  cssProvider.load_from_data("window, window.background { background-color: transparent; background-image: none; border: none; box-shadow: none; }");
  Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

  const window = new Gtk.Window({ type: Gtk.WindowType.TOPLEVEL, title: "AI Battery" });
  window.set_decorated(false);
  window.set_app_paintable(true);
  window.set_skip_taskbar_hint(true);
  window.set_skip_pager_hint(true);
  window.set_keep_above(true);
  window.stick();
  window.set_accept_focus(false);
  window.set_resizable(false);
  window.set_type_hint(Gdk.WindowTypeHint.UTILITY);
  window.set_default_size(Math.round(baseWidth * scale), Math.round(baseHeight * scale));

  const screen = window.get_screen();
  const visual = screen?.get_rgba_visual();
  if (visual) window.set_visual(visual);

  window.connect("draw", (_widget, cr) => {
    cr.setOperator(Cairo.Operator.SOURCE);
    cr.setSourceRGBA(0, 0, 0, 0);
    cr.paint();
    return false;
  });

  const display = Gdk.Display.get_default();
  const monitor = display?.get_primary_monitor?.() || display?.get_monitor?.(0);
  if (monitor) {
    const workarea = monitor.get_workarea();
    savedPos = [workarea.x + Math.max(0, workarea.width - Math.round(baseWidth * scale) - 14), workarea.y + 44];
    window.move(savedPos[0], savedPos[1]);
  }

  const area = new Gtk.DrawingArea();
  area.set_app_paintable(true);
  area.set_size_request(Math.round(baseWidth * scale), Math.round(baseHeight * scale));
  area.add_events(
    Gdk.EventMask.BUTTON_PRESS_MASK
    | Gdk.EventMask.BUTTON_RELEASE_MASK
    | Gdk.EventMask.POINTER_MOTION_MASK
    | Gdk.EventMask.LEAVE_NOTIFY_MASK
  );

  area.connect("draw", (_widget, cr) => {
    cr.setOperator(Cairo.Operator.SOURCE);
    cr.setSourceRGBA(0, 0, 0, 0);
    cr.paint();
    cr.setOperator(Cairo.Operator.OVER);
    if (pixbuf) {
      const deviceScale = Math.max(1, window.get_scale_factor?.() || 1);
      cr.save();
      cr.scale(1 / deviceScale, 1 / deviceScale);
      Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0);
      cr.paint();
      cr.restore();
    }
    return false;
  });

  function applyScale(nextScale) {
    scale = clampScale(nextScale);
    if (!railImagePath) return;
    try {
      const deviceScale = Math.max(1, window.get_scale_factor?.() || 1);
      const targetW = Math.max(24, Math.round(baseWidth * scale));
      const targetH = Math.max(32, Math.round(baseHeight * scale));
      pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(railImagePath, targetW * deviceScale, targetH * deviceScale, true);
      area.set_size_request(targetW, targetH);
      window.resize(targetW, targetH);
      area.queue_draw();
    } catch (error) {
      lastError = formatHudError(error, { language, logName: "linux-rail.log" });
    }
  }

  const menu = new Gtk.Menu();
  const largerItem = new Gtk.MenuItem({ label: t("Larger (+)", "크게 (+)") });
  largerItem.connect("activate", () => applyScale(scale + 0.15));
  const smallerItem = new Gtk.MenuItem({ label: t("Smaller (-)", "작게 (-)") });
  smallerItem.connect("activate", () => applyScale(scale - 0.15));
  const resetSizeItem = new Gtk.MenuItem({ label: t("Reset Size (100%)", "기본 크기 (100%)") });
  resetSizeItem.connect("activate", () => applyScale(1));
  const sep = new Gtk.SeparatorMenuItem();
  const refreshItem = new Gtk.MenuItem({ label: t("Refresh", "새로고침") });
  refreshItem.connect("activate", () => {
    fastUntil = GLib.get_monotonic_time() + 30e6;
    refresh();
  });
  const quitItem = new Gtk.MenuItem({ label: t("Quit AI Battery", "AI Battery 종료") });
  quitItem.connect("activate", quit);
  menu.append(largerItem);
  menu.append(smallerItem);
  menu.append(resetSizeItem);
  menu.append(sep);
  menu.append(refreshItem);
  menu.append(quitItem);
  menu.show_all();

  let resizeDrag = null;

  function cornerAt(x, y, w, h) {
    const zone = Math.max(6, Math.min(12, Math.floor(Math.min(w, h) / 4)));
    const left = x < zone;
    const right = x >= w - zone;
    const top = y < zone;
    const bottom = y >= h - zone;
    if (top && left) return "nw";
    if (top && right) return "ne";
    if (bottom && left) return "sw";
    if (bottom && right) return "se";
    return null;
  }

  function setCornerCursor(corner) {
    const gdkWin = area.get_window();
    if (!gdkWin || !display) return;
    if (!corner) {
      gdkWin.set_cursor(null);
      return;
    }
    const name = corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize";
    gdkWin.set_cursor(Gdk.Cursor.new_from_name(display, name));
  }

  area.connect("button-press-event", (_widget, event) => {
    const [, button] = event.get_button();
    if (button === 1) {
      const [, x, y] = event.get_coords();
      const [, xRoot, yRoot] = event.get_root_coords();
      const [curW, curH] = window.get_size();
      const corner = cornerAt(x, y, curW, curH);
      if (corner) {
        const [winX, winY] = window.get_position();
        resizeDrag = { corner, startX: xRoot, startY: yRoot, startScale: scale, startWinX: winX, startWinY: winY, startW: curW, startH: curH };
        setCornerCursor(corner);
        return true;
      }
      window.begin_move_drag(button, Math.round(xRoot), Math.round(yRoot), event.get_time());
      return true;
    }
    if (button === 3) {
      menu.popup_at_pointer(event);
      return true;
    }
    return false;
  });

  area.connect("button-release-event", (_widget, event) => {
    const [, button] = event.get_button();
    if (button === 1 && resizeDrag) {
      resizeDrag = null;
      return true;
    }
    return false;
  });

  area.connect("motion-notify-event", (_widget, event) => {
    if (resizeDrag) {
      const [, xRoot, yRoot] = event.get_root_coords();
      const dx = xRoot - resizeDrag.startX;
      const dy = yRoot - resizeDrag.startY;
      const sx = resizeDrag.corner.includes("w") ? -dx : dx;
      const sy = resizeDrag.corner.includes("n") ? -dy : dy;
      const deltaW = (sx + (sy * (baseWidth / baseHeight))) / 2;
      const nextScale = clampScale(resizeDrag.startScale * ((resizeDrag.startW + deltaW) / resizeDrag.startW));
      applyScale(nextScale);
      const [newW, newH] = window.get_size();
      const nextX = resizeDrag.corner.includes("w") ? resizeDrag.startWinX + (resizeDrag.startW - newW) : resizeDrag.startWinX;
      const nextY = resizeDrag.corner.includes("n") ? resizeDrag.startWinY + (resizeDrag.startH - newH) : resizeDrag.startWinY;
      if (resizeDrag.corner.includes("w") || resizeDrag.corner.includes("n")) {
        window.move(Math.round(nextX), Math.round(nextY));
      }
      return true;
    }
    const [, x, y] = event.get_coords();
    const [curW, curH] = window.get_size();
    setCornerCursor(cornerAt(x, y, curW, curH));
    return false;
  });

  area.connect("leave-notify-event", () => {
    if (!resizeDrag) setCornerCursor(null);
    return false;
  });

  window.connect("configure-event", () => {
    if (!hiddenForFullscreen && window.get_visible()) {
      savedPos = window.get_position();
    }
    return false;
  });

  window.connect("delete-event", () => {
    quit();
    return true;
  });

  function isFullscreenOnRailMonitor() {
    try {
      if (!display || !screen) return false;
      const gdkWin = window.get_window();
      let railMonitor = null;
      if (gdkWin && window.get_visible()) {
        railMonitor = display.get_monitor_at_window(gdkWin);
      } else if (savedPos) {
        const [curW, curH] = window.get_size();
        railMonitor = display.get_monitor_at_point(
          Math.round(savedPos[0] + curW / 2),
          Math.round(savedPos[1] + curH / 2)
        );
      }
      if (!railMonitor) railMonitor = display.get_primary_monitor?.() || display.get_monitor?.(0);
      if (!railMonitor) return false;

      const monitorGeo = railMonitor.get_geometry();
      const workArea = railMonitor.get_workarea();
      const workCoversMonitor = rectCoversMonitor(workArea, monitorGeo, 6);
      const stack = screen.get_window_stack?.();
      if (!Array.isArray(stack) || !stack.length) return false;

      const selfXid = gdkWin?.get_xid?.();
      const skipHints = new Set([
        Gdk.WindowTypeHint.DESKTOP,
        Gdk.WindowTypeHint.DOCK,
        Gdk.WindowTypeHint.SPLASHSCREEN,
        Gdk.WindowTypeHint.NOTIFICATION,
        Gdk.WindowTypeHint.TOOLTIP,
        Gdk.WindowTypeHint.POPUP_MENU,
        Gdk.WindowTypeHint.DROPDOWN_MENU,
        Gdk.WindowTypeHint.COMBO,
        Gdk.WindowTypeHint.DND
      ]);

      for (let i = stack.length - 1; i >= 0; i -= 1) {
        const candidate = stack[i];
        if (!candidate || candidate === gdkWin) continue;
        if (selfXid !== undefined && candidate.get_xid?.() === selfXid) continue;
        const state = candidate.get_state();
        if (state & (Gdk.WindowState.WITHDRAWN | Gdk.WindowState.ICONIFIED)) continue;
        if (candidate.is_visible && !candidate.is_visible()) continue;
        const hint = candidate.get_type_hint?.();
        if (skipHints.has(hint)) continue;

        const rect = candidate.get_frame_extents?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const onMonitor = display.get_monitor_at_window?.(candidate) === railMonitor
          || rectCenterInMonitor(rect, monitorGeo);
        if (!onMonitor) continue;

        const isExplicitFullscreen = (state & Gdk.WindowState.FULLSCREEN) !== 0;
        const isMaximized = (state & Gdk.WindowState.MAXIMIZED) !== 0;
        const covers = rectCoversMonitor(rect, monitorGeo, 2);
        if (isExplicitFullscreen) return true;
        if (covers && hint !== Gdk.WindowTypeHint.UTILITY && !(isMaximized && workCoversMonitor)) {
          return true;
        }
        const isOverlay = hint === Gdk.WindowTypeHint.UTILITY
          || (state & Gdk.WindowState.ABOVE) !== 0;
        if (!isOverlay && rectSubstantialOnMonitor(rect, monitorGeo)) {
          return false;
        }
      }
    } catch {
      // Wayland or restricted WMs may not expose foreign stacking info.
    }
    return false;
  }

  function setHiddenForFullscreen(hidden) {
    if (hiddenForFullscreen === hidden) return;
    hiddenForFullscreen = hidden;
    if (hidden) {
      if (window.get_visible()) {
        savedPos = window.get_position();
      }
      try { menu.popdown(); } catch {}
      window.hide();
      return;
    }
    window.show_all();
    if (savedPos) window.move(savedPos[0], savedPos[1]);
    window.set_keep_above(true);
    window.stick();
  }

  function updateFullscreenVisibility() {
    if (isFullscreenOnRailMonitor()) {
      fullscreenClearSince = 0;
      setHiddenForFullscreen(true);
      return;
    }
    if (hiddenForFullscreen) {
      const now = GLib.get_monotonic_time();
      if (!fullscreenClearSince) {
        fullscreenClearSince = now;
        return;
      }
      if (now - fullscreenClearSince < 300000) return;
    }
    fullscreenClearSince = 0;
    setHiddenForFullscreen(false);
  }

  window.add(area);
  if (isFullscreenOnRailMonitor()) {
    hiddenForFullscreen = true;
  } else {
    window.show_all();
    window.set_keep_above(true);
  }
  fullscreenTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
    updateFullscreenVisibility();
    return GLib.SOURCE_CONTINUE;
  });

  function maybeReady() {
    if (snapshot && !ready && readyFile) {
      GLib.file_set_contents(readyFile, encode(JSON.stringify({ pid, busName, registered: true, presentation: "rail", scale })));
      ready = true;
    }
  }

  function nextInterval(state) {
    if (lastError) return hudRetryDelaySeconds({ interval, consecutiveErrors });
    const fast = Math.min(interval, 2);
    if (GLib.get_monotonic_time() < fastUntil || state === "background-running") return fast;
    return interval;
  }

  function schedule() {
    if (timer) GLib.source_remove(timer);
    timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, nextInterval(snapshot?.state), () => {
      timer = 0;
      refresh();
      return GLib.SOURCE_REMOVE;
    });
  }

  function updateRail(data) {
    if (data.railImage) {
      try {
        railImagePath = data.railImage;
        const base = GdkPixbuf.Pixbuf.new_from_file(railImagePath);
        baseWidth = Math.max(24, base.get_width());
        baseHeight = Math.max(32, base.get_height());
        applyScale(scale);
      } catch (error) {
        lastError = formatHudError(error, { language, logName: "linux-rail.log" });
      }
    }
  }

  function recordScanFailure(error, { timedOut = false } = {}) {
    consecutiveErrors += 1;
    const raw = String(error?.message ?? error ?? "").trim();
    lastError = formatHudError(raw, { language, timedOut, logName: "linux-rail.log" });
    for (const line of errorLog.record(timedOut && !raw ? "Usage scan timed out" : raw)) {
      printerr(line);
    }
  }

  function refresh() {
    if (busy) { pending = true; return; }
    if (timer) { GLib.source_remove(timer); timer = 0; }
    busy = true;
    try {
      subprocess = Gio.Subprocess.new([value("--node"), value("--snapshot"), provider], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
      let timedOut = false;
      let timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
        timedOut = true;
        timeout = 0; subprocess?.force_exit(); return GLib.SOURCE_REMOVE;
      });
      subprocess.communicate_utf8_async(null, null, (process, result) => {
        if (timeout) GLib.source_remove(timeout);
        try {
          const [, stdout, stderr] = process.communicate_utf8_finish(result);
          if (!process.get_successful()) throw new Error(stderr.trim() || (timedOut ? "Usage scan timed out" : "Usage scan failed"));
          const data = JSON.parse(stdout);
          if (snapshot && snapshot.state !== data.state) fastUntil = GLib.get_monotonic_time() + 45e6;
          lastError = null;
          consecutiveErrors = 0;
          for (const line of errorLog.clear()) printerr(line);
          updateRail(data);
          snapshot = data;
          maybeReady();
        } catch (error) {
          recordScanFailure(error, { timedOut });
        } finally {
          subprocess = null;
          busy = false;
          if (pending) { pending = false; refresh(); } else schedule();
        }
      });
    } catch (error) {
      busy = false;
      recordScanFailure(error);
      schedule();
    }
  }

  function quit() {
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { loop.quit(); return GLib.SOURCE_REMOVE; });
  }

  const controls = {
    GetStatus() {
      return JSON.stringify({
        app: "ai-battery",
        running: true,
        pid,
        registered: true,
        presentation: "rail",
        scale,
        state: snapshot?.state || "loading",
        updatedAt: snapshot?.generatedAt || null,
        provider,
        interval,
        rows: snapshot?.rows || [],
        error: lastError
      });
    },
    Refresh: refresh,
    Quit: quit
  };

  owner = Gio.bus_own_name(Gio.BusType.SESSION, busName, Gio.BusNameOwnerFlags.NONE,
    connection => {
      controlExport = Gio.DBusExportedObject.wrapJSObject(controlXml, controls);
      controlExport.export(connection, controlPath);
    },
    () => {
      refresh();
    },
    () => {
      printerr("Linux HUD name unavailable or desktop session ended");
      quit();
    });

  const signalAdd = GLibUnix?.signal_add || GLib.unix_signal_add;
  signalAdd(GLib.PRIORITY_DEFAULT, 15, () => { quit(); return GLib.SOURCE_REMOVE; });
  signalAdd(GLib.PRIORITY_DEFAULT, 2, () => { quit(); return GLib.SOURCE_REMOVE; });
  loop.run();
  if (timer) GLib.source_remove(timer);
  if (fullscreenTimer) GLib.source_remove(fullscreenTimer);
  subprocess?.force_exit();
  Gio.bus_unown_name(owner);
  controlExport?.unexport();
  window.destroy();
}

await main();
