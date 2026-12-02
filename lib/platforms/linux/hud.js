import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cliError, cliText, helpText, invalidChoice, requiredValue } from "../../core/cli-help.js";
import { createGnomeHudIntegration } from "./gnome.js";
import { errorText } from "../../core/cli-messages.js";
import { providerId } from "../../core/display-config.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const marker = "X-AI-Battery-Managed=true";
const busPrefix = "org.hnode.AiBattery.Hud";
const railBusPrefix = "org.hnode.AiBattery.HudRail";

export function linuxHudStateDir(env = process.env, home = os.homedir()) {
  return env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR
    || path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "ai-battery");
}

export function linuxHudBusName(root, layout = "panel") {
  const prefix = layout === "rail" ? railBusPrefix : busPrefix;
  return `${prefix}.state_${crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16)}`;
}

function parseScaleValue(raw, optionName) {
  const named = { small: 0.85, medium: 1, default: 1, large: 1.25, xl: 1.5 };
  const key = String(raw || "").trim().toLowerCase();
  const value = Object.hasOwn(named, key) ? named[key] : Number(key);
  if (!Number.isFinite(value) || value < 0.5 || value > 3) {
    throw invalidChoice(optionName, "0.5..3.0 (or small, medium, large, xl)", "hud");
  }
  return Math.round(value * 100) / 100;
}

export function parseLinuxHudArgs(argv) {
  const options = { action: "start", autostart: "status", interval: 2, provider: "all", layout: "panel", scale: 1, codexIcon: "white", railText: "white", foreground: false, once: false };
  const parseRailText = raw => {
    const v = String(raw || "").trim().toLowerCase();
    if (["black", "dark", "ink"].includes(v)) return "black";
    if (["white", "light", "bright"].includes(v)) return "white";
    throw invalidChoice("--text", "black, white", "hud");
  };
  let actionSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (["start", "stop", "status", "autostart"].includes(arg) && !actionSeen) {
      options.action = arg;
      actionSeen = true;
      if (arg === "autostart" && ["on", "off", "status"].includes(argv[i + 1])) options.autostart = argv[++i];
    } else if (["rail", "--rail"].includes(arg)) {
      options.layout = "rail";
    } else if (["panel", "--panel"].includes(arg)) {
      options.layout = "panel";
    } else if (arg === "--layout") {
      const next = String(requiredValue(argv, i, "hud")).trim().toLowerCase();
      if (!["panel", "rail"].includes(next)) throw invalidChoice(arg, "panel, rail", "hud");
      options.layout = next;
      i += 1;
    } else if (arg.startsWith("--layout=")) {
      const next = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
      if (!["panel", "rail"].includes(next)) throw invalidChoice("--layout", "panel, rail", "hud");
      options.layout = next;
    } else if (arg === "--scale" || arg === "--size") {
      options.scale = parseScaleValue(requiredValue(argv, i, "hud"), arg);
      i += 1;
    } else if (arg.startsWith("--scale=") || arg.startsWith("--size=")) {
      const eq = arg.indexOf("=");
      options.scale = parseScaleValue(arg.slice(eq + 1), arg.slice(0, eq));
    } else if (arg === "--codex-icon") {
      const next = String(requiredValue(argv, i, "hud")).trim().toLowerCase();
      if (!["white", "black"].includes(next)) throw invalidChoice(arg, "white, black", "hud");
      options.codexIcon = next;
      i += 1;
    } else if (arg.startsWith("--codex-icon=")) {
      const next = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
      if (!["white", "black"].includes(next)) throw invalidChoice("--codex-icon", "white, black", "hud");
      options.codexIcon = next;
    } else if (arg === "black" || arg === "--black" || arg === "light" || arg === "--light") {
      options.railText = "black";
    } else if (arg === "white" || arg === "--white" || arg === "dark" || arg === "--dark") {
      options.railText = "white";
    } else if (arg === "--text" || arg === "--hud-text") {
      options.railText = parseRailText(requiredValue(argv, i, "hud"));
      i += 1;
    } else if (arg.startsWith("--text=") || arg.startsWith("--hud-text=")) {
      options.railText = parseRailText(arg.slice(arg.indexOf("=") + 1));
    } else if (["--interval", "-Interval"].includes(arg)) {
      const value = requiredValue(argv, i, "hud");
      options.interval = Number(value);
      if (!Number.isFinite(options.interval) || options.interval < 1) throw cliError("--interval must be at least 1 second.", "--interval은 1초 이상이어야 합니다.", "hud");
      i += 1;
    } else if (arg === "--provider" || arg === "-p") {
      options.provider = providerId(requiredValue(argv, i, "hud"));
      if (!["all", "codex", "claude", "antigravity"].includes(options.provider)) throw invalidChoice(arg, "all, codex, claude, gemini", "hud");
      i += 1;
    } else if (arg === "--foreground" || arg === "-Foreground") {
      options.foreground = true;
    } else if (arg === "--once" || arg === "-Once") {
      options.once = true;
    } else if (arg === "--stop" || arg === "-Stop") {
      options.action = "stop";
      actionSeen = true;
    } else {
      throw cliError(`Unknown HUD command or option: ${arg}.`, `알 수 없는 HUD 명령 또는 옵션: ${arg}.`, "hud");
    }
  }
  return options;
}

export function desktopExecArg(value) {
  if (/[\r\n\0]/.test(String(value))) throw new Error("Invalid newline in desktop command");
  // Desktop Entry string escaping is decoded before Exec argument quoting.
  return `"${String(value).replace(/%/g, "%%").replace(/\\/g, "\\\\\\\\").replace(/["`$]/g, char => `\\\\${char}`)}"`;
}

export function createLinuxHudPlatform({ scriptDir, home = os.homedir(), env = process.env,
  run = spawnSync, launch = spawn, node = process.execPath } = {}) {
  const root = linuxHudStateDir(env, home);
  const bus = linuxHudBusName(root, "panel");
  const railBus = linuxHudBusName(root, "rail");
  const native = path.join(directory, "panel.js");
  const railNative = path.join(directory, "rail.js");
  const gjs = env.AI_BATTERY_GJS || (fs.existsSync("/usr/bin/gjs") ? "/usr/bin/gjs" : "gjs");
  const autostartDir = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "autostart");
  const desktopFile = path.join(autostartDir, "ai-battery-hud.desktop");
  const railDesktopFile = path.join(autostartDir, "ai-battery-hud-rail.desktop");
  const hudEntry = path.join(scriptDir || path.resolve(directory, "../../../bin"), "ai-battery-hud.js");
  const gnome = createGnomeHudIntegration({ home, env, run });

  function busFor(layout = "panel") {
    return layout === "rail" ? railBus : bus;
  }

  function desktopFor(layout = "panel") {
    return layout === "rail" ? railDesktopFile : desktopFile;
  }

  function control(action, layout = "panel") {
    const result = run(gjs, ["-m", native, "--bus-name", busFor(layout), "--control", action], { env, encoding: "utf8", timeout: 4000 });
    if (result.error || result.status !== 0) {
      if (action === "status") return { running: false, error: result.error?.message || result.stderr?.trim() };
      throw new Error(result.error?.message || result.stderr?.trim() || "Linux HUD control failed");
    }
    return JSON.parse(result.stdout);
  }

  function verifyAutostart(filePath = desktopFile) {
    let stat;
    try { stat = fs.lstatSync(filePath); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
    const text = stat.isFile() && !stat.isSymbolicLink() ? fs.readFileSync(filePath, "utf8") : "";
    if (!text.split(/\r?\n/).includes(marker) || !/^Exec=.*ai-battery-hud\.js/m.test(text)) {
      throw new Error(`Linux autostart ownership could not be verified; left untouched: ${filePath}`);
    }
    return true;
  }

  function linuxAutostartEnable(options) {
    const targetDesktop = desktopFor(options.layout);
    verifyAutostart(targetDesktop);
    const names = ["AI_BATTERY_STATE_DIR", "CLAUDEX_BATTERY_STATE_DIR", "AI_BATTERY_DATA_DIR", "AI_BATTERY_SHARED_USAGE_STATE_DIR", "XDG_STATE_HOME", "XDG_DATA_HOME", "CODEX_HOME", "LANGUAGE"];
    const vars = [`HOME=${home}`, ...names.filter(name => env[name]).map(name => `${name}=${env[name]}`)];
    const command = ["/usr/bin/env", ...vars, node, hudEntry, "start", "--interval", String(options.interval), "--provider", options.provider,
      ...(options.codexIcon === "black" ? ["--codex-icon", "black"] : []),
      ...(options.railText === "black" ? ["--text", "black"] : []),
      ...(options.layout === "rail" ? ["--layout", "rail", ...(options.scale && options.scale !== 1 ? ["--scale", String(options.scale)] : [])] : [])];
    const name = options.layout === "rail" ? "AI Battery Rail" : "AI Battery";
    const text = ["[Desktop Entry]", "Type=Application", "Version=1.0", `Name=${name}`, "Comment=Codex and Claude usage in the panel",
      `Exec=${command.map(desktopExecArg).join(" ")}`, "Terminal=false", "X-GNOME-Autostart-enabled=true", marker, ""].join("\n");
    fs.mkdirSync(path.dirname(targetDesktop), { recursive: true });
    fs.writeFileSync(targetDesktop, text, { mode: 0o600 });
    return targetDesktop;
  }

  function linuxAutostartDisable(layout = "panel") {
    const targetDesktop = desktopFor(layout);
    if (verifyAutostart(targetDesktop)) fs.unlinkSync(targetDesktop);
    return targetDesktop;
  }

  function runLinuxHud(argv) {
    if (argv.length === 1 && argv[0] === "--remove-gnome") {
      gnome.remove();
      return;
    }
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      console.log(helpText("hud", { platform: "linux" }));
      return;
    }
    const options = parseLinuxHudArgs(argv);
    const explicitLayout = argv.some(arg => ["rail", "--rail", "panel", "--panel"].includes(arg) || arg.startsWith("--layout"));
    if (options.action === "autostart") {
      if (options.autostart === "on") {
        console.log(`Autostart: on · ${linuxAutostartEnable(options)}`);
        console.log(cliText("Starts at desktop login.", "데스크톱 로그인 시 실행합니다."));
      } else if (options.autostart === "off") console.log(`Autostart: off · ${linuxAutostartDisable(options.layout)}`);
      else console.log(`Autostart: ${verifyAutostart(desktopFor(options.layout)) ? "on" : "off"}`);
      return;
    }
    if (options.once) {
      const result = run(node, [path.join(path.dirname(hudEntry), "ai-battery.js"), "--menu-bar", "--provider", options.provider], { env, stdio: "inherit" });
      process.exitCode = result.status ?? 1;
      return;
    }
    const stopLayout = layout => {
      const current = control("status", layout);
      if (current.running) control("quit", layout);
      for (let i = 0; current.running && control("status", layout).running && i < 15; i += 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      if (current.running && control("status", layout).running) {
        throw new Error(`Linux ${layout} HUD is still stopping; retry shortly`);
      }
      return current.running;
    };
    if (options.action === "status") {
      const panelStatus = control("status", "panel");
      const railStatus = control("status", "rail");
      console.log(`HUD: ${panelStatus.running ? `running (PID ${panelStatus.pid})` : "stopped"} · Linux panel`);
      if (panelStatus.presentation === "gnome") console.log("Menu: macOS SVG");
      if (panelStatus.running && !panelStatus.registered) console.log(cliText("Waiting for the desktop panel; reconnects automatically after unlock.", "데스크톱 패널 대기 중 · 잠금 해제 후 자동 연결됩니다."));
      if (railStatus.running || explicitLayout && options.layout === "rail") {
        console.log(`HUD Rail: ${railStatus.running ? `running (PID ${railStatus.pid})` : "stopped"} · Linux rail`);
      }
      console.log(`Autostart: ${verifyAutostart(desktopFile) ? "on" : "off"}`);
      if (verifyAutostart(railDesktopFile)) console.log("Autostart Rail: on");
      return;
    }
    if (options.action === "stop") {
      if (explicitLayout) stopLayout(options.layout);
      else {
        stopLayout("panel");
        stopLayout("rail");
      }
      console.log("HUD: stopped");
      return;
    }

    const isRail = options.layout === "rail";
    const status = control("status", options.layout);
    stopLayout(options.layout);
    const entry = isRail ? railNative : native;
    let launchEnv = isRail && env.DISPLAY && !env.GDK_BACKEND ? { ...env, GDK_BACKEND: "x11" } : { ...env };
    if (options.codexIcon === "black") launchEnv.AI_BATTERY_CODEX_ICON_COLOR = "black";
    if (options.railText === "black") {
      if (isRail) launchEnv.AI_BATTERY_RAIL_TEXT = "black";
      else launchEnv.AI_BATTERY_PANEL_TEXT = "black";
    }
    const probe = run(gjs, ["-m", entry, "--probe"], { env: launchEnv, encoding: "utf8", timeout: 4000 });
    if (probe.error || probe.status !== 0) {
      throw new Error(isRail
        ? cliText("Linux rail HUD dependencies are missing. Install: sudo apt install gjs gir1.2-gtk-3.0", "Linux 레일 HUD 구성 요소가 없습니다. 설치: sudo apt install gjs gir1.2-gtk-3.0")
        : cliText("Linux panel dependencies are missing. Install: sudo apt install gjs gir1.2-dbusmenu-glib-0.4", "Linux 패널 구성 요소가 없습니다. 설치: sudo apt install gjs gir1.2-dbusmenu-glib-0.4"));
    }
    const available = JSON.parse(probe.stdout);
    if (!available.sessionAvailable || (!available.hostAvailable && !available.displayAvailable && !env.DISPLAY && !env.WAYLAND_DISPLAY)) {
      throw new Error(cliText("Run the Linux HUD inside your graphical desktop session.", "Linux HUD는 그래픽 데스크톱 세션에서 실행하세요."));
    }
    let integration;
    if (!isRail) {
      try { integration = gnome.prepare(); }
      catch (error) { console.error(`ai-battery-hud: ${errorText(error)}`); }
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const ready = path.join(root, `hud-snapshot-linux-ready-${process.pid}-${Date.now()}.json`);
    const args = ["-m", entry, "--bus-name", busFor(options.layout), "--node", node, "--snapshot", path.join(directory, "panel-snapshot.js"),
      "--interval", String(options.interval), "--provider", options.provider, "--state-dir", root, "--ready", ready,
      ...(isRail ? ["--scale", String(options.scale)] : [])];
    if (options.foreground) {
      const result = run(gjs, args, { env: launchEnv, stdio: "inherit" });
      process.exitCode = result.status ?? 1;
      return;
    }
    const logFile = path.join(root, isRail ? "linux-rail.log" : "linux-hud.log");
    const fd = fs.openSync(logFile, "a", 0o600);
    let child;
    try { child = launch(gjs, args, { env: launchEnv, detached: true, stdio: ["ignore", fd, fd] }); }
    finally { fs.closeSync(fd); }
    child.unref();
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !fs.existsSync(ready)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (!fs.existsSync(ready)) {
      if (control("status", options.layout).running) control("quit", options.layout);
      throw new Error(cliText(`Linux HUD did not become ready. Log: ${logFile}`, `Linux HUD를 시작하지 못했습니다. 로그: ${logFile}`));
    }
    const readyState = JSON.parse(fs.readFileSync(ready, "utf8"));
    fs.unlinkSync(ready);
    if (isRail) {
      console.log(`HUD: ${status.running ? "restarted" : "started"} · Linux rail`);
      console.log(cliText("Drag to move, scroll or right-click to resize. Stop: ai-battery hud stop rail", "드래그로 이동하고 스크롤·우클릭으로 크기를 조절합니다. 종료: ai-battery hud stop rail"));
      return;
    }
    console.log(`HUD: ${readyState.registered ? status.running ? "restarted" : "started" : "waiting"} · Linux panel`);
    console.log(readyState.registered
      ? cliText("Click for details. Stop: ai-battery hud stop", "클릭하면 상세 정보가 표시됩니다. 종료: ai-battery hud stop")
      : cliText("The panel reconnects automatically. On Ubuntu, enable Ubuntu AppIndicators if needed.", "패널이 활성화되면 자동 연결됩니다. Ubuntu에서는 Ubuntu AppIndicators를 활성화하세요."));
    if (integration?.pending) console.log(cliText("Sign out and back in once to activate the macOS-style detail menu.", "macOS 스타일 상세 메뉴를 적용하려면 한 번 로그아웃한 뒤 다시 로그인하세요."));
    if (integration?.blocked) console.log(cliText("Enable user extensions in GNOME Extensions for the detail menu.", "상세 메뉴를 표시하려면 GNOME Extensions에서 사용자 확장을 켜세요."));
  }

  return { runLinuxHud, linuxAutostartEnable, linuxAutostartDisable, linuxHudControl: control, desktopFile, busName: bus };
}
