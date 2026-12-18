import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLI_WRAPPER_MARKER = "AI_BATTERY_MANAGED_CLI_WRAPPER";
export const WRAPPED_CLI_NAMES = ["claude", "agy"];
const positionReader = fileURLToPath(new URL("../../bin/terminal-compositor.js", import.meta.url));
const agySupervisorPath = fileURLToPath(new URL("../../bin/ai-battery-agy-supervisor.js", import.meta.url));

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function isManagedCliWrapper(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(512);
    const len = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString("utf8", 0, len).includes(CLI_WRAPPER_MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function posixCliWrapperDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".local", "share", "ai-battery", "bin");
}

export function windowsCliWrapperDir(homeDir = os.homedir(), env = process.env) {
  if (env.AI_BATTERY_DATA_DIR) return path.join(env.AI_BATTERY_DATA_DIR, "bin");
  if (env.CLAUDEX_BATTERY_DATA_DIR) return path.join(env.CLAUDEX_BATTERY_DATA_DIR, "bin");
  if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "ai-battery", "bin");
  return path.join(homeDir, ".local", "bin");
}

function buildPosixCliWrapperScript(commandName, runnerPath) {
  return `#!/bin/sh
# ${CLI_WRAPPER_MARKER}=1
ai_battery_cmd_name=${shQuote(commandName)}
ai_battery_configured_runner=${shQuote(runnerPath)}
ai_battery_position_reader=${shQuote(positionReader)}
ai_battery_agy_supervisor=${shQuote(agySupervisorPath)}
ai_battery_head=$(command -v head) || ai_battery_head=/usr/bin/head

ai_battery_is_cli_wrapper() {
  ai_battery_hdr=$("$ai_battery_head" -c 256 "$1" 2>/dev/null) || return 1
  case "$ai_battery_hdr" in
    *${CLI_WRAPPER_MARKER}*) return 0 ;;
  esac
  return 1
}

ai_battery_find_real() {
  ai_battery_rem=$PATH
  while :; do
    case "$ai_battery_rem" in
      *:*)
        ai_battery_dir=\${ai_battery_rem%%:*}
        ai_battery_rem=\${ai_battery_rem#*:}
        ai_battery_more=1 ;;
      *) ai_battery_dir=$ai_battery_rem; ai_battery_more=0 ;;
    esac
    ai_battery_cand=\${ai_battery_dir:-.}/$1
    if [ -f "$ai_battery_cand" ] && [ -x "$ai_battery_cand" ]; then
      if ! ai_battery_is_cli_wrapper "$ai_battery_cand"; then
        printf '%s\\n' "$ai_battery_cand"
        return 0
      fi
    fi
    [ "$ai_battery_more" = 1 ] || break
  done
  return 1
}

ai_battery_read_pos() {
  ai_battery_node=$(command -v node 2>/dev/null) || ai_battery_node=
  if [ -n "$ai_battery_node" ] && [ -f "$ai_battery_position_reader" ]; then
    ai_battery_node_pos=$("$ai_battery_node" "$ai_battery_position_reader" --bar-position 2>/dev/null) || ai_battery_node_pos=
    if [ -n "$ai_battery_node_pos" ]; then
      printf '%s\\n' "$ai_battery_node_pos"
      return 0
    fi
  fi
  if [ -n "\${AI_BATTERY_BAR_POSITION:-}" ]; then
    printf '%s\\n' "$AI_BATTERY_BAR_POSITION"
    return 0
  fi
  ai_battery_win_dir=
  if [ -f "$HOME/.local/state/ai-battery/windows-state-dir" ]; then
    ai_battery_win_dir=$(cat "$HOME/.local/state/ai-battery/windows-state-dir" 2>/dev/null | tr -d '\\r\\n')
  fi
  for ai_battery_cfg in \\
    "\${AI_BATTERY_SHARED_USAGE_STATE_DIR:+$AI_BATTERY_SHARED_USAGE_STATE_DIR/display-config.json}" \\
    "\${AI_BATTERY_WINDOWS_STATE_DIR:+$AI_BATTERY_WINDOWS_STATE_DIR/display-config.json}" \\
    "\${AI_BATTERY_STATE_DIR:+$AI_BATTERY_STATE_DIR/display-config.json}" \\
    "\${CLAUDEX_BATTERY_STATE_DIR:+$CLAUDEX_BATTERY_STATE_DIR/display-config.json}" \\
    "\${XDG_STATE_HOME:+$XDG_STATE_HOME/ai-battery/display-config.json}" \\
    "\${ai_battery_win_dir:+$ai_battery_win_dir/display-config.json}" \\
    "$HOME/.local/state/ai-battery/display-config.json"; do
    if [ -n "$ai_battery_cfg" ] && [ -f "$ai_battery_cfg" ]; then
      ai_battery_found=$(sed -n 's/.*"barPosition"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$ai_battery_cfg" 2>/dev/null | "$ai_battery_head" -n 1)
      if [ -n "$ai_battery_found" ]; then
        printf '%s\\n' "$ai_battery_found"
        return 0
      fi
    fi
  done
  printf 'bottom\\n'
}

ai_battery_real=$(ai_battery_find_real "$ai_battery_cmd_name") || ai_battery_real=
if [ -z "$ai_battery_real" ]; then
  printf '%s: command not found on PATH\\n' "$ai_battery_cmd_name" >&2
  exit 127
fi

ai_battery_pos=$(ai_battery_read_pos | tr '[:upper:]' '[:lower:]')
ai_battery_runner=$ai_battery_configured_runner
if [ ! -x "$ai_battery_runner" ]; then
  ai_battery_runner=$(command -v ai-battery-run 2>/dev/null) || ai_battery_runner=
fi
ai_battery_python=$(command -v python3 2>/dev/null) || ai_battery_python=

ai_battery_noninteractive=0
if [ "$ai_battery_cmd_name" = "agy" ] && [ $# -gt 0 ]; then
  case "$1" in
    acp|agent|agents|changelog|conversations|help|install|login|logout|mcp|mic-serve|models|plugin|plugins|remote-control|server|update|usage)
      ai_battery_noninteractive=1 ;;
  esac
fi
for ai_battery_arg in "$@"; do
  case "$ai_battery_arg" in
    -h|--help|-v|-V|--version|-p|--print|--prompt) ai_battery_noninteractive=1; break ;;
  esac
done

ai_battery_has_agy_accounts() {
  if [ "\${AI_BATTERY_AGY_SUPERVISOR:-}" = 1 ]; then return 0; fi
  for ai_battery_reg in \\
    "\${AI_BATTERY_ACCOUNTS_DIR:+$AI_BATTERY_ACCOUNTS_DIR/antigravity/registry.json}" \\
    "\${AI_BATTERY_DATA_DIR:+$AI_BATTERY_DATA_DIR/accounts/antigravity/registry.json}" \\
    "\${XDG_DATA_HOME:+$XDG_DATA_HOME/ai-battery/accounts/antigravity/registry.json}" \\
    "$HOME/.local/share/ai-battery/accounts/antigravity/registry.json"; do
    if [ -n "$ai_battery_reg" ] && [ -f "$ai_battery_reg" ]; then
      return 0
    fi
  done
  return 1
}

ai_battery_node_bin=$(command -v node 2>/dev/null) || ai_battery_node_bin=
ai_battery_use_agy_supervisor=0
if [ "$ai_battery_cmd_name" = "agy" ] && [ "$ai_battery_noninteractive" = 0 ] && [ -t 0 ] && [ -t 1 ] && [ "\${AI_BATTERY_NO_AGY_SUPERVISOR:-}" != 1 ] && [ -z "\${AI_BATTERY_AGY_SESSION:-}" ] && [ -n "$ai_battery_node_bin" ] && [ -f "$ai_battery_agy_supervisor" ] && ai_battery_has_agy_accounts; then
  ai_battery_use_agy_supervisor=1
fi

case "$ai_battery_pos" in
  top|up|t|left|l|right|r)
    if [ "$ai_battery_noninteractive" = 0 ] && [ -t 0 ] && [ -t 1 ] && [ "\${AI_BATTERY_WRAPPED_CLI:-}" != 1 ] && [ -x "$ai_battery_runner" ] && [ -n "$ai_battery_python" ]; then
      if [ -n "$ai_battery_node_bin" ] && [ -z "\${AI_BATTERY_NODE:-}" ]; then
        export AI_BATTERY_NODE="$ai_battery_node_bin"
      fi
      export AI_BATTERY_WRAPPED_CLI=1
      if [ "$ai_battery_use_agy_supervisor" = 1 ]; then
        exec "$ai_battery_runner" --provider all -- "$ai_battery_node_bin" "$ai_battery_agy_supervisor" -- "$ai_battery_real" "$@"
      fi
      exec "$ai_battery_runner" --provider all -- "$ai_battery_real" "$@"
    fi
    ;;
esac

if [ "$ai_battery_use_agy_supervisor" = 1 ] && [ "\${AI_BATTERY_WRAPPED_CLI:-}" != 1 ]; then
  exec "$ai_battery_node_bin" "$ai_battery_agy_supervisor" -- "$ai_battery_real" "$@"
fi

exec "$ai_battery_real" "$@"
`;
}

function buildWindowsCliCmd(nodePath) {
  return [
    "@echo off",
    `rem ${CLI_WRAPPER_MARKER}=1`,
    "setlocal EnableExtensions DisableDelayedExpansion",
    `set "_ai_battery_node=${nodePath}"`,
    'if not exist "%_ai_battery_node%" set "_ai_battery_node=node"',
    '"%_ai_battery_node%" "%~f0.ai-battery.cjs" %*',
    "exit /b %ERRORLEVEL%"
  ].join("\r\n") + "\r\n";
}

function buildWindowsCliBridge(commandName, runnerPath) {
  return `// ${CLI_WRAPPER_MARKER}=1
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { spawnSync } = require("node:child_process");

const CMD_NAME = ${JSON.stringify(commandName)};
const RUNNER = ${JSON.stringify(runnerPath)};
const POSITION_READER = ${JSON.stringify(positionReader)};
const AGY_SUPERVISOR = ${JSON.stringify(agySupervisorPath)};
const MARKER = ${JSON.stringify(CLI_WRAPPER_MARKER)};

function windowsCommandNames(command, env = process.env) {
  const extensions = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return [...extensions.map((ext) => command + ext.toLowerCase()), command];
}

function isManaged(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const header = Buffer.alloc(512);
    const count = fs.readSync(fd, header, 0, header.length, 0);
    return header.toString("utf8", 0, count).includes(MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function findRealCommand(command, env = process.env) {
  for (const entry of (env.PATH || "").split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of windowsCommandNames(command, env)) {
      const candidate = path.resolve(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (isManaged(candidate)) continue;
        return candidate;
      } catch {}
    }
  }
  return null;
}

function readBarPosition(env = process.env) {
  if (fs.existsSync(POSITION_READER)) {
    const result = spawnSync(process.execPath, [POSITION_READER, "--bar-position"], {
      env, encoding: "utf8", windowsHide: true, timeout: 5000
    });
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  }
  const override = String(env.AI_BATTERY_BAR_POSITION || "").trim().toLowerCase();
  if (override) return override;
  const dirs = [
    env.AI_BATTERY_SHARED_USAGE_STATE_DIR,
    env.AI_BATTERY_STATE_DIR,
    env.CLAUDEX_BATTERY_STATE_DIR,
    env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, "ai-battery") : "",
    path.join(os.homedir(), ".local", "state", "ai-battery")
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      const text = fs.readFileSync(path.join(dir, "display-config.json"), "utf8").replace(/^\\uFEFF/, "");
      const parsed = JSON.parse(text);
      const pos = String(parsed?.barPosition || "").trim().toLowerCase();
      if (pos) return pos;
    } catch {}
  }
  return "bottom";
}

function resolveNpmCmdShim(commandPath) {
  if (!/\\.cmd$/i.test(commandPath)) return null;
  let source;
  try { source = fs.readFileSync(commandPath, "utf8"); } catch { return null; }
  if (!source.includes("%dp0%") || !source.includes("%*")) return null;
  const match = source.match(/%dp0%[\\\\/]([^"\\r\\n]+?\\.(?:cjs|mjs|js))"?\\s+%\\*/i);
  if (!match) return null;
  const scriptPath = path.resolve(path.dirname(commandPath), match[1].replace(/[\\\\/]+/g, path.sep));
  if (!fs.existsSync(scriptPath)) return null;
  const localNode = path.join(path.dirname(commandPath), "node.exe");
  return { file: fs.existsSync(localNode) ? localNode : process.execPath, scriptPath };
}

const UNSAFE_CMD_ARGUMENT_RE = /[\\r\\n&|<>^%!()]/;
const UNSAFE_CMD_PATH_RE = /[\\r\\n&|<>^%!]/;

function directLaunch(exe, rest) {
  if (/\\.(cmd|bat)$/i.test(exe)) {
    const shim = resolveNpmCmdShim(exe);
    if (shim) return { file: shim.file, args: [shim.scriptPath, ...rest] };
    if (UNSAFE_CMD_PATH_RE.test(String(exe)) || rest.some((arg) => UNSAFE_CMD_ARGUMENT_RE.test(String(arg)))) {
      throw new Error("Cannot safely pass shell metacharacters through batch command " + exe);
    }
    return { file: "cmd.exe", args: ["/d", "/s", "/c", "call", exe, ...rest] };
  }
  if (/\\.ps1$/i.test(exe)) {
    return { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", exe, ...rest] };
  }
  if (/\\.(js|mjs|cjs)$/i.test(exe)) {
    return { file: process.execPath, args: [exe, ...rest] };
  }
  return { file: exe, args: rest };
}

const real = findRealCommand(CMD_NAME);
if (!real) {
  console.error(CMD_NAME + ": command not found on PATH");
  process.exit(127);
}

const pos = readBarPosition();
const wantsSideOrTop = ["top", "up", "t", "left", "l", "right", "r"].includes(pos);
const cliArgs = process.argv.slice(2);
const agySubcommands = new Set(["acp", "agent", "agents", "changelog", "conversations", "help", "install", "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update", "usage"]);
const nonInteractive = (CMD_NAME === "agy" && cliArgs.length > 0 && agySubcommands.has(cliArgs[0]))
  || cliArgs.some((arg) => ["-h", "--help", "-v", "-V", "--version", "-p", "--print", "--prompt"].includes(arg));
const env = { ...process.env };
function hasAgyAccounts(env = process.env) {
  if (env.AI_BATTERY_AGY_SUPERVISOR === "1") return true;
  const candidates = [
    env.AI_BATTERY_ACCOUNTS_DIR ? path.join(env.AI_BATTERY_ACCOUNTS_DIR, "antigravity", "registry.json") : "",
    env.AI_BATTERY_DATA_DIR ? path.join(env.AI_BATTERY_DATA_DIR, "accounts", "antigravity", "registry.json") : "",
    env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, "ai-battery", "accounts", "antigravity", "registry.json") : "",
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "ai-battery", "accounts", "antigravity", "registry.json") : "",
    path.join(os.homedir(), ".local", "share", "ai-battery", "accounts", "antigravity", "registry.json")
  ].filter(Boolean);
  return candidates.some((file) => fs.existsSync(file));
}

const useAgySupervisor = CMD_NAME === "agy"
  && !nonInteractive
  && process.stdin.isTTY
  && process.stdout.isTTY
  && env.AI_BATTERY_NO_AGY_SUPERVISOR !== "1"
  && !env.AI_BATTERY_AGY_SESSION
  && fs.existsSync(AGY_SUPERVISOR)
  && hasAgyAccounts(env);
let launch;
if (wantsSideOrTop && !nonInteractive && process.stdin.isTTY && process.stdout.isTTY && env.AI_BATTERY_WRAPPED_CLI !== "1" && fs.existsSync(RUNNER)) {
  env.AI_BATTERY_WRAPPED_CLI = "1";
  launch = useAgySupervisor
    ? { file: process.execPath, args: [RUNNER, "--provider", "all", "--left-padding", "2", "--", process.execPath, AGY_SUPERVISOR, "--", real, ...cliArgs] }
    : { file: process.execPath, args: [RUNNER, "--provider", "all", "--left-padding", "2", "--", real, ...cliArgs] };
} else if (useAgySupervisor && env.AI_BATTERY_WRAPPED_CLI !== "1") {
  launch = { file: process.execPath, args: [AGY_SUPERVISOR, "--", real, ...cliArgs] };
} else {
  launch = directLaunch(real, cliArgs);
}

const child = spawn(launch.file, launch.args, { stdio: "inherit", env });
child.on("error", (error) => {
  console.error(CMD_NAME + ": " + error.message);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
`;
}

function writeManagedFile(filePath, content, executable = false) {
  if (fs.existsSync(filePath) && !isManagedCliWrapper(filePath)) {
    return { skipped: true, path: filePath };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  if (executable && process.platform !== "win32") {
    fs.chmodSync(tmp, 0o755);
  }
  fs.renameSync(tmp, filePath);
  return { installed: true, path: filePath };
}

export function installCliPositionWrappers({
  names = WRAPPED_CLI_NAMES,
  runnerPath,
  homeDir = os.homedir(),
  platform = process.platform,
  nodePath = process.execPath,
  windowsDir = null,
  env = process.env
} = {}) {
  if (!runnerPath) return { installed: [], skipped: [] };
  const installed = [];
  const skipped = [];

  if (platform === "win32") {
    const dir = windowsDir || windowsCliWrapperDir(homeDir, env);
    const legacyDir = path.join(homeDir, ".local", "bin");
    const sameAsLegacy = path.resolve(dir).toLowerCase() === path.resolve(legacyDir).toLowerCase();
    for (const name of names) {
      const cmdPath = path.join(dir, `${name}.cmd`);
      const bridgePath = `${cmdPath}.ai-battery.cjs`;
      const cmdRes = writeManagedFile(cmdPath, buildWindowsCliCmd(nodePath), false);
      if (cmdRes.skipped) {
        skipped.push(cmdPath);
        continue;
      }
      writeManagedFile(bridgePath, buildWindowsCliBridge(name, runnerPath), false);
      installed.push(cmdPath);
      // Clean up legacy managed wrappers in ~/.local/bin after migrating to dedicated bin dir
      // so old shims cannot shadow or conflict with native ~/.local/bin/claude.exe.
      if (!sameAsLegacy) {
        for (const oldFile of [path.join(legacyDir, `${name}.cmd`), path.join(legacyDir, `${name}.cmd.ai-battery.cjs`)]) {
          if (fs.existsSync(oldFile) && isManagedCliWrapper(oldFile)) {
            try { fs.unlinkSync(oldFile); } catch {}
          }
        }
      }
    }
    return { dir, installed, skipped };
  }

  const dedicatedDir = posixCliWrapperDir(homeDir);
  const localBinDir = path.join(homeDir, ".local", "bin");
  for (const name of names) {
    const content = buildPosixCliWrapperScript(name, runnerPath);
    const primary = writeManagedFile(path.join(dedicatedDir, name), content, true);
    if (primary.installed) installed.push(primary.path);
    else skipped.push(primary.path);
    // Also place in ~/.local/bin if unoccupied (e.g. claude) so already-open shells pick it up immediately.
    const secondaryPath = path.join(localBinDir, name);
    if (!fs.existsSync(secondaryPath) || isManagedCliWrapper(secondaryPath)) {
      const secondary = writeManagedFile(secondaryPath, content, true);
      if (secondary.installed) installed.push(secondary.path);
    }
  }
  return { dir: dedicatedDir, installed, skipped };
}

export function uninstallCliPositionWrappers({
  names = WRAPPED_CLI_NAMES,
  homeDir = os.homedir(),
  platform = process.platform,
  windowsDir = null,
  env = process.env
} = {}) {
  const removed = [];
  const removeIfManaged = (filePath) => {
    if (fs.existsSync(filePath) && isManagedCliWrapper(filePath)) {
      try {
        fs.unlinkSync(filePath);
        removed.push(filePath);
      } catch {}
    }
  };
  if (platform === "win32") {
    const dirs = [...new Set([
      windowsDir,
      windowsCliWrapperDir(homeDir, env),
      path.join(homeDir, ".local", "bin")
    ].filter(Boolean).map(d => path.resolve(d)))];
    for (const dir of dirs) {
      for (const name of names) {
        const cmdPath = path.join(dir, `${name}.cmd`);
        removeIfManaged(cmdPath);
        removeIfManaged(`${cmdPath}.ai-battery.cjs`);
      }
    }
    return { removed };
  }
  for (const dir of [posixCliWrapperDir(homeDir), path.join(homeDir, ".local", "bin")]) {
    for (const name of names) {
      removeIfManaged(path.join(dir, name));
    }
  }
  return { removed };
}
