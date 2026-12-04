import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliError, cliText, helpText, invalidChoice, requiredValue } from "../../core/cli-help.js";
import { errorText } from "../../core/cli-messages.js";
import { providerId } from "../../core/display-config.js";

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function createMacHudPlatform({ macStatusPath, macRailPath, relevantEnvPrefix, scriptDir, shellQuote,
  home = os.homedir(), runLaunchctl = args => spawnSync("launchctl", args, { stdio: "ignore" }) }) {
const resolvedMacRailPath = macRailPath || (macStatusPath ? path.join(path.dirname(macStatusPath), "ai-battery-macos-rail.applescript") : "");
function parseMacScaleValue(raw, optionName) {
  const named = { small: 0.85, medium: 1, default: 1, large: 1.25, xl: 1.5 };
  const key = String(raw || "").trim().toLowerCase();
  const value = Object.hasOwn(named, key) ? named[key] : Number(key);
  if (!Number.isFinite(value) || value < 0.5 || value > 3) {
    throw invalidChoice(optionName, "0.5..3.0 (or small, medium, large, xl)", "hud");
  }
  return Math.round(value * 100) / 100;
}

function parseMacRailText(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (["black", "dark", "ink"].includes(v)) return "black";
  if (["white", "light", "bright"].includes(v)) return "white";
  throw invalidChoice("--text", "black, white", "hud");
}

function parseMacHudArgs(cliArgs) {
  const options = {
    foreground: false,
    once: false,
    stop: false,
    subcommand: null,
    autostartAction: "status",
    interval: 2,
    provider: "all",
    layout: "menu-bar",
    layoutExplicit: false,
    scale: 1,
    codexIcon: "white",
    railText: "white"
  };

  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === "-Foreground" || arg === "--foreground") {
      options.foreground = true;
    } else if (arg === "-Once" || arg === "--once") {
      options.once = true;
    } else if (arg === "-Stop" || arg === "--stop" || arg === "stop") {
      options.stop = true;
    } else if (arg === "start") {
      // Starting is the default action.
    } else if (arg === "rail" || arg === "--rail") {
      options.layout = "rail";
      options.layoutExplicit = true;
    } else if (arg === "menu-bar" || arg === "--menu-bar") {
      options.layout = "menu-bar";
      options.layoutExplicit = true;
    } else if (arg === "--layout") {
      const next = String(requiredValue(cliArgs, i, "hud")).trim().toLowerCase();
      if (!["menu-bar", "rail"].includes(next)) throw invalidChoice(arg, "menu-bar, rail", "hud");
      options.layout = next;
      options.layoutExplicit = true;
      i += 1;
    } else if (arg.startsWith("--layout=")) {
      const next = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
      if (!["menu-bar", "rail"].includes(next)) throw invalidChoice("--layout", "menu-bar, rail", "hud");
      options.layout = next;
      options.layoutExplicit = true;
    } else if (arg === "--scale" || arg === "--size") {
      options.scale = parseMacScaleValue(requiredValue(cliArgs, i, "hud"), arg);
      i += 1;
    } else if (arg.startsWith("--scale=") || arg.startsWith("--size=")) {
      const eq = arg.indexOf("=");
      options.scale = parseMacScaleValue(arg.slice(eq + 1), arg.slice(0, eq));
    } else if (arg === "--codex-icon") {
      const next = String(requiredValue(cliArgs, i, "hud")).trim().toLowerCase();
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
      options.railText = parseMacRailText(requiredValue(cliArgs, i, "hud"));
      i += 1;
    } else if (arg.startsWith("--text=") || arg.startsWith("--hud-text=")) {
      options.railText = parseMacRailText(arg.slice(arg.indexOf("=") + 1));
    } else if (arg === "status") {
      options.subcommand = "status";
    } else if (arg === "autostart") {
      options.subcommand = "autostart";
      const next = cliArgs[i + 1];
      if (next === "on" || next === "off" || next === "status") {
        options.autostartAction = next;
        i += 1;
      }
    } else if (arg === "-Interval" || arg === "--interval") {
      options.interval = Math.max(1, Number(requiredValue(cliArgs, i, "hud")) || options.interval);
      i += 1;
    } else if (arg === "--provider" || arg === "-p") {
      const next = providerId(requiredValue(cliArgs, i, "hud"));
      if (!["all", "codex", "claude", "antigravity"].includes(next)) throw invalidChoice(arg, "all, codex, claude, gemini", "hud");
      options.provider = next;
      i += 1;
    } else {
      throw cliError(`Unknown HUD command or option: ${arg}.`, `알 수 없는 HUD 명령 또는 옵션: ${arg}.`, "hud");
    }
  }

  return options;
}

function macProviderArgs(provider) {
  return provider === "all" ? "" : ` --provider ${shellQuote(provider)}`;
}

function macCommands(options) {
  const node = shellQuote(process.execPath);
  const batteryJs = shellQuote(path.join(scriptDir, "ai-battery.js"));
  const providerArgs = macProviderArgs(options.provider);
  const codexIconArgs = options.codexIcon === "black" ? " --codex-icon black" : "";
  const panelTextArgs = options.railText === "black" ? " --panel-text black" : "";
  const railTextArgs = options.railText === "black" ? " --rail-text black" : "";
  const envPrefix = relevantEnvPrefix();
  return {
    title: `${envPrefix} ${node} ${batteryJs} --menu-bar-image${providerArgs}${codexIconArgs}${panelTextArgs} 2>/dev/null`,
    detailImage: `${envPrefix} ${node} ${batteryJs} --menu-detail-image${providerArgs} 2>/dev/null`,
    railImage: `${envPrefix} ${node} ${batteryJs} --rail-image${providerArgs}${railTextArgs} 2>/dev/null`,
    detail: `${envPrefix} ${node} ${batteryJs} --no-color${providerArgs} 2>/dev/null`,
    state: `${envPrefix} ${node} ${batteryJs} --hud-state${providerArgs} 2>/dev/null`,
    accountsJson: `${envPrefix} ${node} ${batteryJs} acc list --json 2>/dev/null`,
    cliBase: `${envPrefix} ${node} ${batteryJs}`
  };
}

function macHudPids(layout = "all") {
  const result = spawnSync("ps", ["-axo", "pid=,args="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.status !== 0) return [];
  return macHudPidsFromPsOutput(result.stdout, process.pid, layout);
}

function macHudCommandMatches(cmdline, layout = "all") {
  const text = String(cmdline || "").trim();
  if (path.basename(text.split(/\s+/, 1)[0] || "") !== "osascript") return false;
  if (layout !== "rail" && text.includes("ai-battery-macos-status.applescript")) {
    return text.includes("--menu-bar-image") && text.includes("--menu-detail-image");
  }
  if (layout !== "menu-bar" && text.includes("ai-battery-macos-rail.applescript")) {
    return text.includes("--rail-image");
  }
  return false;
}

function macHudPidsFromPsOutput(output, ownPid = process.pid, layout = "all") {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!match) return null;
      return { pid: Number(match[1]), cmdline: match[2] };
    })
    .filter((proc) => proc
      && Number.isInteger(proc.pid)
      && proc.pid > 0
      && proc.pid !== ownPid
      && macHudCommandMatches(proc.cmdline, layout))
    .map((proc) => proc.pid);
}

function macLaunchAgentLabel(layout = "menu-bar") {
  return layout === "rail" ? "com.ai-battery.hud.rail" : "com.ai-battery.hud";
}

function macLaunchAgentPath(layout = "menu-bar") {
  return path.join(home, "Library", "LaunchAgents", `${macLaunchAgentLabel(layout)}.plist`);
}

function macLaunchctlDomain() {
  return `gui/${typeof process.getuid === "function" ? process.getuid() : ""}`;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function plistString(value) {
  return `    <string>${xmlEscape(value)}</string>`;
}

function macAutostartPlist(options) {
  const layout = options.layout === "rail" ? "rail" : "menu-bar";
  const args = [process.execPath, path.join(scriptDir, "ai-battery-hud.js"), "start", "--interval", String(options.interval)];
  if (options.provider !== "all") args.push("--provider", options.provider);
  if (options.codexIcon === "black") args.push("--codex-icon", "black");
  if (options.railText === "black") args.push("--text", "black");
  if (layout === "rail") {
    args.push("--layout", "rail");
    if (options.scale && options.scale !== 1) args.push("--scale", String(options.scale));
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${macLaunchAgentLabel(layout)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(plistString).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

function macAutostartStatus(layout = "menu-bar") {
  const filePath = macLaunchAgentPath(layout);
  return { enabled: fs.existsSync(filePath), filePath };
}

function verifyMacAutostartOwnership(filePath, layout = "menu-bar") {
  let stat;
  try { stat = fs.lstatSync(filePath); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  const text = stat.isFile() && !stat.isSymbolicLink() ? fs.readFileSync(filePath, "utf8") : "";
  const args = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1];
  const values = [...(args || "").matchAll(/<string>([^<]*)<\/string>/g)].map(match => match[1]);
  const expectedLabel = macLaunchAgentLabel(layout).replace(/\./g, "\\.");
  if (!new RegExp(`<key>Label<\\/key>\\s*<string>${expectedLabel}<\\/string>`).test(text)
    || !/[\\/]ai-battery-hud\.js$/.test(values[1] || "") || values[2] !== "start") {
    throw new Error(`LaunchAgent ownership could not be verified; left untouched: ${filePath}`);
  }
  return true;
}

function macAutostartEnable(options) {
  const layout = options.layout === "rail" ? "rail" : "menu-bar";
  const filePath = macLaunchAgentPath(layout);
  verifyMacAutostartOwnership(filePath, layout);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, macAutostartPlist(options), "utf8");
  runLaunchctl(["bootstrap", macLaunchctlDomain(), filePath]);
  return filePath;
}

function macAutostartDisable(layout = "menu-bar") {
  const filePath = macLaunchAgentPath(layout);
  if (!verifyMacAutostartOwnership(filePath, layout)) return filePath;
  runLaunchctl(["bootout", macLaunchctlDomain(), filePath]);
  fs.rmSync(filePath, { force: true });
  return filePath;
}

function runMacHud(cliArgs) {
  if (cliArgs.includes("--help") || cliArgs.includes("-h") || cliArgs[0] === "help") {
    console.log(helpText("hud", { platform: "darwin" }));
    return;
  }
  let options;
  try {
    options = parseMacHudArgs(cliArgs);
  } catch (error) {
    console.error(`ai-battery-hud: ${errorText(error)}`);
    process.exitCode = 1;
    return;
  }
  const commands = macCommands(options);

  if (options.once) {
    const result = spawnSync(process.execPath, [
      path.join(scriptDir, "ai-battery.js"),
      "--menu-bar",
      ...(options.provider === "all" ? [] : ["--provider", options.provider])
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    if (result.stdout) process.stdout.write(result.stdout);
    process.exit(result.error ? 1 : (result.status ?? 1));
  }

  if (options.subcommand === "status") {
    const pids = macHudPids("menu-bar");
    const railPids = macHudPids("rail");
    const auto = macAutostartStatus("menu-bar");
    const railAuto = macAutostartStatus("rail");
    console.log(`HUD: ${pids.length ? `running (PID ${pids[0]})` : "stopped"}`);
    if (railPids.length || (options.layoutExplicit && options.layout === "rail")) {
      console.log(`HUD Rail: ${railPids.length ? `running (PID ${railPids[0]})` : "stopped"}`);
    }
    console.log(`Autostart: ${auto.enabled ? "on" : "off"}`);
    if (auto.enabled) console.log(`  ${auto.filePath}`);
    if (railAuto.enabled) {
      console.log("Autostart Rail: on");
      console.log(`  ${railAuto.filePath}`);
    }
    process.exit(0);
  }

  if (options.subcommand === "autostart") {
    const layout = options.layout === "rail" ? "rail" : "menu-bar";
    if (options.autostartAction === "on") {
      console.log(`Autostart: on · ${macAutostartEnable(options)}`);
      console.log(cliText("Starts at macOS login.", "macOS 로그인 시 실행합니다."));
    } else if (options.autostartAction === "off") {
      console.log(`Autostart: off · ${macAutostartDisable(layout)}`);
    } else {
      const auto = macAutostartStatus(layout);
      console.log(`Autostart: ${auto.enabled ? "on" : "off"}`);
      if (auto.enabled) console.log(`  ${auto.filePath}`);
    }
    process.exit(0);
  }

  if (options.stop) {
    const pids = macHudPids(options.layoutExplicit ? options.layout : "all");
    if (!pids.length) {
      console.log("HUD: stopped");
      process.exit(0);
    }
    const result = spawnSync("kill", pids.map(String), { stdio: "inherit" });
    if (!result.error && result.status === 0) console.log("HUD: stopped");
    process.exit(result.error ? 1 : (result.status ?? 1));
  }

  const existingPids = macHudPids(options.layout);
  if (existingPids.length) {
    spawnSync("kill", existingPids.map(String), { stdio: "ignore" });
    sleepSync(400);
  }

  const isRail = options.layout === "rail";
  const osascriptArgs = isRail
    ? [
        resolvedMacRailPath,
        commands.railImage,
        commands.detail,
        String(options.interval),
        commands.state,
        String(options.scale)
      ]
    : [
        macStatusPath,
        commands.title,
        commands.detailImage,
        commands.detail,
        String(options.interval),
        commands.state,
        commands.accountsJson,
        commands.cliBase
      ];

  if (options.foreground) {
    const result = spawnSync("osascript", osascriptArgs, { stdio: "inherit" });
    process.exit(result.error ? 1 : (result.status ?? 1));
  }

  const child = spawn("osascript", osascriptArgs, {
    detached: true,
    stdio: "ignore"
  });
  child.unref();
  console.log(`HUD: ${existingPids.length ? "restarted" : "started"} · ${isRail ? "rail" : "menu bar"}`);
  console.log(isRail
    ? cliText("Drag to move, right-click to resize. Stop: ai-battery hud stop rail", "드래그로 이동하고 우클릭으로 크기를 조절합니다. 종료: ai-battery hud stop rail")
    : cliText("Click for details. Stop: ai-battery hud stop", "클릭하면 상세 정보가 표시됩니다. 종료: ai-battery hud stop"));
  process.exit(0);
}

  return {
    macHudCommandMatches,
    macHudPidsFromPsOutput,
    macAutostartEnable,
    macAutostartDisable,
    runMacHud
  };
}
