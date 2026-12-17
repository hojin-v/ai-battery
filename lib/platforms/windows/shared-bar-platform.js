import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicRename } from "../../core/atomic-rename.js";
import { DEFAULT_SIDEBAR_WIDTH, isDisplayConfig, normalizeBarPosition, normalizeSidebarWidth, normalizeSplitBarMode, normalizeSplitBarPosition } from "../../core/display-config.js";
import { claimAutoAttachTrigger, isAutoAttachPending, isSharedBarActive, listActiveAiSessions, listWindowSharedBarLeases, registerAiSession, resolveMigratedTab, selectSharedBarEdgeGroup, unregisterAiSession } from "../../core/shared-bar.js";
import { isWsl } from "../runtime.js";
import { isWtFragmentValid, readWtTriggerKeybinding, resolveWindowsLocalAppData, updateWtFragmentPosition } from "./wt-fragment.js";

const source = fileURLToPath(new URL("../../../vendor/PaneContext.cs", import.meta.url));
const MAX_CACHE_ENTRIES = 64;
const memory = new Map();
let sourceDigestCache = null;
let wslWinStateDirMemo;
const wslSessionAliveCache = new Map();
const winPidsAliveCache = new Map();
let wslSessionCheckBackoff = { failures: 0, retryAfterMs: 0 };

function setBoundedMap(map, key, value, maxAgeMs = 60_000, maxSize = MAX_CACHE_ENTRIES) {
  const now = Date.now();
  if (map.size >= maxSize) {
    for (const [k, entry] of map.entries()) {
      const ts = Number(entry?.at ?? entry?.checkedAt ?? 0);
      if (maxAgeMs > 0 && ts > 0 && now - ts > maxAgeMs) {
        map.delete(k);
      }
    }
    while (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.delete(key);
  map.set(key, value);
}

function wslInteropBackoffPath(env = process.env) {
  const base = env.AI_BATTERY_STATE_DIR
    || env.CLAUDEX_BATTERY_STATE_DIR
    || (env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, "ai-battery") : path.join(String(env.HOME || "").trim() || os.homedir(), ".local", "state", "ai-battery"));
  return path.join(base, "interop-backoff.json");
}

function isWslInteropBackedOff(env = process.env, now = Date.now()) {
  if (process.platform === "win32" || !isWsl()) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(wslInteropBackoffPath(env), "utf8"));
    return Number.isFinite(Number(parsed?.retryAfterMs)) && Number(parsed.retryAfterMs) > now;
  } catch {
    return false;
  }
}

function tripWslInteropBackoff(env = process.env, durationMs = 30_000) {
  if (process.platform === "win32" || !isWsl()) return;
  try {
    const file = wslInteropBackoffPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ retryAfterMs: Date.now() + durationMs })}\n`, "utf8");
    try { atomicRename(tmp, file); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  } catch { /* Best-effort circuit breaker. */ }
}

function spawnTimedOut(result) {
  return Boolean(result && (result.error?.code === "ETIMEDOUT" || result.signal === "SIGTERM" || result.signal === "SIGKILL"));
}

function alive(pid) {
  try {
    process.kill(Number(pid), 0);
    return Number(pid) > 0;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isValidHelperExe(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function paneContextSourceDigest() {
  const stat = fs.statSync(source);
  if (sourceDigestCache && sourceDigestCache.mtimeMs === stat.mtimeMs && sourceDigestCache.size === stat.size) {
    return sourceDigestCache;
  }
  const bytes = fs.readFileSync(source);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  sourceDigestCache = { mtimeMs: stat.mtimeMs, size: stat.size, digest, bytes };
  return sourceDigestCache;
}

function findDotNetCompiler(env = process.env, wsl = false) {
  let windowsDir = env.WINDIR || "C:\\Windows";
  if (wsl) {
    const converted = spawnSync("wslpath", ["-u", windowsDir], { encoding: "utf8", timeout: 2000 });
    windowsDir = converted.status === 0 ? converted.stdout.trim() : "/mnt/c/Windows";
  }
  const framework = path.join(windowsDir, "Microsoft.NET");
  return ["Framework64", "Framework"]
    .map(name => path.join(framework, name, "v4.0.30319", "csc.exe"))
    .find(file => fs.existsSync(file)) || null;
}

function wpfReferencePaths(compiler) {
  const wpfDir = path.join(path.dirname(compiler), "WPF");
  return ["UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"]
    .map(name => path.join(wpfDir, name));
}

function hasCustomXdgStateHome(env = process.env) {
  const xdg = String(env.XDG_STATE_HOME || "").trim();
  if (!xdg) return false;
  const home = String(env.HOME || "").trim() || os.homedir();
  return path.resolve(xdg) !== path.resolve(home, ".local", "state");
}

function resolveWslWindowsStateDir(env = process.env) {
  if (process.platform === "win32" || !isWsl()) return null;
  const override = String(env.AI_BATTERY_WINDOWS_STATE_DIR || "").trim();
  if (override) return override;
  if (env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR || hasCustomXdgStateHome(env)) return null;
  const home = String(env.HOME || "").trim() || os.homedir();
  if (wslWinStateDirMemo && wslWinStateDirMemo.home === home && fs.existsSync(wslWinStateDirMemo.dir)) {
    return wslWinStateDirMemo.dir;
  }
  const cacheFile = path.join(home, ".local", "state", "ai-battery", "windows-state-dir");
  try {
    const cached = fs.readFileSync(cacheFile, "utf8").trim();
    if (cached && fs.existsSync(cached)) {
      wslWinStateDirMemo = { home, dir: cached };
      return cached;
    }
  } catch { /* Fall through. */ }
  const localAppData = resolveWindowsLocalAppData(env);
  if (localAppData) {
    const derived = path.join(path.dirname(path.dirname(localAppData)), ".local", "state", "ai-battery");
    if (fs.existsSync(derived)) {
      wslWinStateDirMemo = { home, dir: derived };
      return derived;
    }
  }
  return null;
}

export function isWslWtContext(env = process.env, platform = process.platform) {
  if (platform === "win32" || !isWsl()) return false;
  if (env.TMUX || env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (String(env.WT_SESSION || "").trim()) return true;
  // DefTerm-launched `wsl.exe` (e.g. Start Menu `wsl` or Win+R) routes into
  // Windows Terminal without exporting WT_SESSION; allow PaneContext `self`
  // probing whenever Windows LOCALAPPDATA interop is reachable.
  return Boolean(resolveWindowsLocalAppData(env, { platform }));
}

export function sharedBarRoot(env = process.env, { platform = process.platform } = {}) {
  const explicit = env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR;
  if (explicit) return path.join(explicit, "shared-bars");
  const localAppData = resolveWindowsLocalAppData(env, { platform });
  return path.join(
    path.join(localAppData || os.tmpdir(), "ai-battery"),
    "shared-bars"
  );
}

function displayConfigCandidates(env = process.env) {
  const dirs = [];
  const push = (dir) => {
    const value = String(dir || "").trim();
    if (value && !dirs.includes(value)) dirs.push(value);
  };
  push(env.AI_BATTERY_SHARED_USAGE_STATE_DIR);
  push(resolveWslWindowsStateDir(env));
  if (env.AI_BATTERY_STATE_DIR) push(env.AI_BATTERY_STATE_DIR);
  else if (env.CLAUDEX_BATTERY_STATE_DIR) push(env.CLAUDEX_BATTERY_STATE_DIR);
  else if (env.XDG_STATE_HOME) push(path.join(env.XDG_STATE_HOME, "ai-battery"));
  else {
    const envHome = String(env.HOME || "").trim();
    const looksWinHome = envHome && (/^[A-Za-z]:[\\/]/.test(envHome) || envHome.startsWith("\\\\"));
    const home = process.platform === "win32"
      ? (looksWinHome ? envHome : String(env.USERPROFILE || "").trim() || os.homedir())
      : (envHome || os.homedir());
    if (home) push(path.join(home, ".local", "state", "ai-battery"));
  }
  return dirs.map(dir => path.join(dir, "display-config.json"));
}

function readFirstDisplayConfig(env = process.env) {
  for (const file of displayConfigCandidates(env)) {
    try {
      const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(text);
      if (isDisplayConfig(parsed)) return parsed;
    } catch {
      // Missing or invalid config -> fall through to next candidate or default.
    }
  }
  return null;
}

export function readConfiguredSplitBarMode(env = process.env) {
  const parsed = readFirstDisplayConfig(env);
  return parsed ? normalizeSplitBarMode(parsed.splitBar, "auto") : "auto";
}

export function readConfiguredBarPosition(env = process.env) {
  const override = String(env.AI_BATTERY_BAR_POSITION || "").trim();
  if (override) return normalizeBarPosition(override, "bottom");
  const parsed = readFirstDisplayConfig(env);
  return parsed?.barPosition ? normalizeBarPosition(parsed.barPosition, "bottom") : "bottom";
}

export function readConfiguredSplitBarPosition(env = process.env) {
  const override = String(env.AI_BATTERY_SPLIT_BAR_POSITION || env.AI_BATTERY_BAR_POSITION || "").trim();
  if (override) return normalizeSplitBarPosition(override, "bottom");
  const parsed = readFirstDisplayConfig(env);
  if (parsed?.splitBarPosition) return normalizeSplitBarPosition(parsed.splitBarPosition, "bottom");
  if (parsed?.barPosition) return normalizeSplitBarPosition(parsed.barPosition, "bottom");
  return "bottom";
}

export function readConfiguredSidebarWidth(env = process.env) {
  const override = String(env.AI_BATTERY_SIDEBAR_WIDTH || "").trim();
  if (override) return normalizeSidebarWidth(override, DEFAULT_SIDEBAR_WIDTH);
  const parsed = readFirstDisplayConfig(env);
  return parsed?.sidebarWidth !== undefined
    ? normalizeSidebarWidth(parsed.sidebarWidth, DEFAULT_SIDEBAR_WIDTH)
    : DEFAULT_SIDEBAR_WIDTH;
}

export function resolveSplitBarMode(env = process.env, { configuredMode } = {}) {
  const configured = configuredMode !== undefined
    ? normalizeSplitBarMode(configuredMode, "auto")
    : readConfiguredSplitBarMode(env);
  if (/^(0|false|off)$/i.test(env.AI_BATTERY_WT_BAR || env.AI_BATTERY_PANE_SHARING || "")) {
    const source = /^(0|false|off)$/i.test(env.AI_BATTERY_WT_BAR || "") ? "AI_BATTERY_WT_BAR" : "AI_BATTERY_PANE_SHARING";
    return { mode: "off", configuredMode: configured, envOverride: source };
  }
  if (/^(0|false|off)$/i.test(env.AI_BATTERY_WT_AUTO_ATTACH || "")) {
    if (configured === "off") return { mode: "off", configuredMode: configured, envOverride: null };
    return {
      mode: "manual",
      configuredMode: configured,
      envOverride: configured === "auto" ? "AI_BATTERY_WT_AUTO_ATTACH" : null
    };
  }
  return { mode: configured, configuredMode: configured, envOverride: null };
}

export function preparePaneContextHelper(env = process.env, { build = true, platform = process.platform, wslBridge: wslBridgeOverride = undefined } = {}) {
  const wslBridge = platform !== "win32" && (wslBridgeOverride ?? isWslWtContext(env, platform));
  if (platform !== "win32" && !wslBridge) {
    return { ready: false, built: false, path: null, compiler: null, reason: "PaneContext helper is Windows-only." };
  }
  let srcInfo;
  try {
    srcInfo = paneContextSourceDigest();
  } catch {
    return { ready: false, built: false, path: null, compiler: null, reason: "PaneContext helper source not found." };
  }
  const localAppData = resolveWindowsLocalAppData(env, { platform });
  const baseDir = env.AI_BATTERY_DATA_DIR || (localAppData ? path.join(localAppData, "ai-battery") : null);
  if (!baseDir) {
    return { ready: false, built: false, path: null, compiler: null, reason: "PaneContext helper is not built. Run: ai-battery setup split" };
  }
  const folder = path.join(baseDir, "bin");
  const executable = path.join(folder, `pane-context-${srcInfo.digest.slice(0, 16)}.exe`);
  if (isValidHelperExe(executable)) {
    return { ready: true, built: false, path: executable, compiler: null, reason: null };
  }
  if (wslBridge && !build) {
    return { ready: false, built: false, path: executable, compiler: null, reason: "PaneContext helper is not built. Run: ai-battery setup split" };
  }
  const compiler = findDotNetCompiler(env, wslBridge);
  if (!compiler) {
    return {
      ready: false,
      built: false,
      path: executable,
      compiler: null,
      reason: ".NET Framework csc.exe not found under %WINDIR%\\Microsoft.NET"
    };
  }
  const refPaths = wpfReferencePaths(compiler);
  const missingRef = refPaths.find(file => !fs.existsSync(file));
  if (missingRef) {
    return {
      ready: false,
      built: false,
      path: executable,
      compiler,
      reason: `WPF UI Automation assembly not found: ${path.basename(missingRef)}`
    };
  }
  if (!build) {
    return {
      ready: false,
      built: false,
      path: executable,
      compiler,
      reason: "PaneContext helper is not built. Run: ai-battery setup split"
    };
  }
  try {
    fs.mkdirSync(folder, { recursive: true });
    // Copy source to local NTFS first so csc.exe works reliably even when
    // ai-battery is executed from a WSL UNC path (\\wsl$\...).
    const localSource = path.join(folder, `pane-context-src-${process.pid}.cs`);
    const temporary = path.join(folder, `pane-context-build-${process.pid}.exe`);
    try {
      fs.writeFileSync(localSource, srcInfo.bytes);
      const nativePath = file => wslBridge ? toWindowsPath(file) : file;
      const references = refPaths.map(file => `/reference:${nativePath(file)}`);
      const compiled = spawnSync(
        compiler,
        ["/nologo", "/target:exe", ...references, `/out:${nativePath(temporary)}`, nativePath(localSource)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 15000 }
      );
      if (compiled.error || compiled.status !== 0) {
        const detail = `${compiled.stderr || ""}\n${compiled.stdout || ""}\n${compiled.error?.message || ""}`
          .split(/\r?\n/)
          .map(line => line.trim())
          .find(Boolean) || `exit ${compiled.status}`;
        return {
          ready: false,
          built: false,
          path: executable,
          compiler,
          reason: `csc.exe failed to compile PaneContext helper: ${detail}`
        };
      }
      if (!isValidHelperExe(executable)) {
        try {
          atomicRename(temporary, executable);
        } catch (error) {
          if (!isValidHelperExe(executable)) {
            return {
              ready: false,
              built: false,
              path: executable,
              compiler,
              reason: `Could not publish PaneContext helper: ${error.message}`
            };
          }
        }
      }
    } finally {
      fs.rmSync(localSource, { force: true });
      fs.rmSync(temporary, { force: true });
    }
    if (!isValidHelperExe(executable)) {
      return {
        ready: false,
        built: false,
        path: executable,
        compiler,
        reason: "PaneContext helper binary is missing after build."
      };
    }
    return { ready: true, built: true, path: executable, compiler, reason: null };
  } catch (error) {
    return {
      ready: false,
      built: false,
      path: executable,
      compiler,
      reason: error?.message || "Failed to prepare PaneContext helper."
    };
  }
}

export function diagnosePaneContextHelper(env = process.env, options = {}) {
  return preparePaneContextHelper(env, { ...options, build: false });
}

function findPreviousHelperExe(folder) {
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    let best = null;
    for (const entry of entries) {
      if (!entry.isFile() || !/^pane-context-[a-f0-9]{16}\.exe$/i.test(entry.name)) continue;
      const full = path.join(folder, entry.name);
      try {
        const stat = fs.statSync(full);
        if (stat.size <= 0) continue;
        if (!best || stat.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: stat.mtimeMs };
      } catch {}
    }
    return best?.path || null;
  } catch {
    return null;
  }
}

export function ensurePaneContextHelper(env = process.env, { build = true, wslBridge = undefined } = {}) {
  const result = preparePaneContextHelper(env, { build, wslBridge });
  if (result.ready) return result.path;
  if (!build && result.path) {
    const previous = findPreviousHelperExe(path.dirname(result.path));
    if (previous) {
      const rebuilt = preparePaneContextHelper(env, { build: true, wslBridge });
      return rebuilt.ready ? rebuilt.path : previous;
    }
  }
  return null;
}

function readLinuxProcStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    const comm = stat.slice(stat.indexOf("(") + 1, closeParen);
    const rest = stat.slice(closeParen + 2).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    const pgrp = Number(rest[2]);
    const sid = Number(rest[3]);
    const ttyNr = Number(rest[4]);
    const starttime = String(rest[19] || "");
    let cmdline = "";
    try {
      cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    } catch {}
    return { pid: Number(pid), ppid, pgrp, sid, ttyNr, comm, starttime, cmdline };
  } catch {
    return null;
  }
}

export function resolveWslLinuxOwner(startPid, provider, env = process.env) {
  const initialPid = Number(startPid) || process.pid;
  const startInfo = readLinuxProcStat(initialPid);
  const seen = new Set();
  let namedMatch = null;
  let nodeMatch = null;

  const inspectChain = (pid, startDepth = 0) => {
    let current = pid;
    for (let depth = startDepth; depth < 24 && current > 1 && !seen.has(current); depth += 1) {
      seen.add(current);
      const info = current === initialPid && startInfo ? startInfo : readLinuxProcStat(current);
      if (!info) break;
      const comm = info.comm.toLowerCase();
      const cmd = info.cmdline.toLowerCase();
      const tokens = info.cmdline.split(/\s+/).filter(Boolean);
      const exeBase = path.basename(tokens[0] || comm).toLowerCase();
      const argBases = tokens.slice(1, 4).map(t => path.basename(t).toLowerCase());
      if (!namedMatch && (
        (provider === "antigravity" && (comm === "agy" || exeBase === "agy" || exeBase === "gemini" || argBases.some(b => b === "agy" || b === "agy.js" || b === "gemini" || b === "gemini.js"))) ||
        (provider === "claude" && (comm === "claude" || exeBase === "claude" || exeBase === "claude-code" || cmd.includes("@anthropic-ai/claude-code") || cmd.includes("/claude-code"))) ||
        (provider === "codex" && (comm === "codex" || exeBase === "codex" || cmd.includes("ai-battery-run")))
      )) {
        namedMatch = info;
      }
      if (!nodeMatch && (provider === "claude" || provider === "antigravity") && depth > 0 && (comm === "node" || exeBase === "node")) {
        nodeMatch = info;
      }
      if (info.ppid <= 1 || info.ppid === current) break;
      current = info.ppid;
    }
  };

  inspectChain(initialPid, 0);
  // If an intermediate shell (e.g. sh -c running a statusline hook) was canceled
  // and this process was reparented to PID 1, recover the live owner via process
  // group or the Antigravity supervisor PID before falling back to ephemeral PID.
  if (!namedMatch && startInfo && startInfo.pgrp > 1 && startInfo.pgrp !== startInfo.pid && !seen.has(startInfo.pgrp)) {
    inspectChain(startInfo.pgrp, 1);
  }
  if (!namedMatch && provider === "antigravity") {
    const supPid = Number(env?.AI_BATTERY_AGY_SUPERVISOR_PID) || 0;
    if (supPid > 1 && !seen.has(supPid)) {
      const supInfo = readLinuxProcStat(supPid);
      if (supInfo) namedMatch = supInfo;
    }
  }

  const chosen = namedMatch || nodeMatch;
  if (chosen) {
    return {
      ownerPid: chosen.pid,
      startedAt: chosen.starttime,
      persistentOwner: true,
      sid: startInfo?.sid || 0,
      ttyNr: startInfo?.ttyNr || 0,
      orphaned: false
    };
  }
  const parentInfo = startInfo && startInfo.ppid > 1 ? readLinuxProcStat(startInfo.ppid) : null;
  const reparentedToInit = Boolean(
    startInfo && (
      startInfo.ppid <= 1
      || parentInfo?.cmdline === "/init"
      || /^relay\(\d+\)$/i.test(parentInfo?.comm || "")
    )
  );
  return {
    ownerPid: startInfo?.pid || initialPid,
    startedAt: startInfo?.starttime || "",
    persistentOwner: Number(startPid) > 0 && /\bai-battery-run\b/.test(startInfo?.cmdline || ""),
    sid: startInfo?.sid || 0,
    ttyNr: startInfo?.ttyNr || 0,
    orphaned: reparentedToInit
  };
}

export function nativePaneContext(pid, provider = "direct", tabMode = false, env = process.env) {
  const wsl = isWslWtContext(env);
  if (process.platform !== "win32" && !wsl) return null;
  if (wsl && isWslInteropBackedOff(env)) return null;
  const executable = ensurePaneContextHelper(env, { build: false, wslBridge: true });
  if (!executable) return null;
  const tabArg = tabMode === "tab-only" ? ["tab-only"] : tabMode ? ["tab"] : [];
  const targetArg = wsl ? "self" : String(pid);
  const result = spawnSync(
    executable,
    [targetArg, provider, ...tabArg],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 2500 }
  );
  if (wsl && spawnTimedOut(result)) {
    tripWslInteropBackoff(env, 30_000);
    return null;
  }
  try {
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
}

export function nativeTabState(windowHandle, env = process.env) {
  if (!windowHandle) return null;
  const wsl = isWslWtContext(env);
  if (process.platform !== "win32" && !wsl) return null;
  if (wsl && isWslInteropBackedOff(env)) return null;
  const executable = ensurePaneContextHelper(env, { build: false, wslBridge: true });
  if (!executable) return null;
  const result = spawnSync(
    executable,
    ["--tab-state", String(windowHandle)],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 2000 }
  );
  if (wsl && spawnTimedOut(result)) {
    tripWslInteropBackoff(env, 30_000);
    return null;
  }
  try {
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
}

export function nativePidsAlive(pids, env = process.env) {
  const unique = [...new Set((pids || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!unique.length) return new Set();
  if (process.platform === "win32") {
    return new Set(unique.filter(alive));
  }
  if (!isWsl()) return new Set();
  const key = unique.sort((a, b) => a - b).join(",");
  const cached = winPidsAliveCache.get(key);
  if (cached && Date.now() - cached.at < 2000) return cached.alive;
  if (isWslInteropBackedOff(env)) return cached?.alive || new Set();
  const executable = ensurePaneContextHelper(env, { build: false, wslBridge: true });
  if (!executable) return new Set();
  const result = spawnSync(
    executable,
    ["--pids-alive", key],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 2000 }
  );
  if (spawnTimedOut(result)) {
    tripWslInteropBackoff(env, 30_000);
    return cached?.alive || new Set();
  }
  try {
    const parsed = result.status === 0 ? JSON.parse(result.stdout) : null;
    const set = new Set((parsed?.alive || []).map(Number));
    setBoundedMap(winPidsAliveCache, key, { at: Date.now(), alive: set }, 30_000);
    return set;
  } catch {
    return new Set();
  }
}

function isWslLinuxPidAliveLocal(pid, startedAt = "") {
  if (!alive(pid)) return false;
  if (!startedAt) return true;
  const info = readLinuxProcStat(pid);
  return Boolean(info && (!info.starttime || info.starttime === String(startedAt)));
}

function batchCheckWslSessionsFromWindows(distro, sessions) {
  const now = Date.now();
  const key = `${distro}:${sessions.map(s => `${s.ownerPid}:${s.startedAt || ""}`).sort().join(",")}`;
  const cached = wslSessionAliveCache.get(key);
  if (cached && now - cached.at < 5000) return cached.alive;
  const fallbackAlive = () => new Set(sessions.map(s => Number(s.ownerPid)).filter(n => Number.isInteger(n) && n > 0));
  if (wslSessionCheckBackoff.retryAfterMs > now) {
    return cached?.alive || fallbackAlive();
  }
  const checks = sessions.map(s => {
    const pid = Number(s.ownerPid);
    const start = String(s.startedAt || "").replace(/[^0-9]/g, "");
    if (!Number.isInteger(pid) || pid <= 0) return "";
    return `if [ -r /proc/${pid}/stat ]; then s=$(cat /proc/${pid}/stat 2>/dev/null) && r=\${s##*) } && set -- $r && shift 19 && { [ -z "${start}" ] || [ "$1" = "${start}" ]; } && echo ${pid}; fi`;
  }).filter(Boolean).join("; ");
  if (!checks) return new Set();
  try {
    const args = [...(distro ? ["-d", distro] : []), "--exec", "sh", "-c", `${checks}; true`];
    const wslExe = process.platform === "win32" ? "wsl.exe" : "/mnt/c/Windows/System32/wsl.exe";
    const result = spawnSync(wslExe, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 2000
    });
    if (result.error || result.status !== 0) {
      // Transient wsl.exe failure: back off exponentially and fall back to live Win32 host PIDs.
      const failures = wslSessionCheckBackoff.failures + 1;
      const delayMs = Math.min(300_000, 30_000 * (2 ** Math.min(4, failures - 1)));
      wslSessionCheckBackoff = { failures, retryAfterMs: now + delayMs };
      return fallbackAlive();
    }
    wslSessionCheckBackoff = { failures: 0, retryAfterMs: 0 };
    const set = new Set(
      String(result.stdout || "").split(/\r?\n/).map(line => Number(line.trim())).filter(n => Number.isInteger(n) && n > 0)
    );
    setBoundedMap(wslSessionAliveCache, key, { at: now, alive: set }, 30_000);
    return set;
  } catch {
    const failures = wslSessionCheckBackoff.failures + 1;
    const delayMs = Math.min(300_000, 30_000 * (2 ** Math.min(4, failures - 1)));
    wslSessionCheckBackoff = { failures, retryAfterMs: now + delayMs };
    return fallbackAlive();
  }
}

export function createCrossOsLeaseAlive({ env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    return (pid) => alive(pid);
  }
  return (pid, lease) => {
    const updatedAt = Number(lease?.updatedAt || lease?.claimedAt || 0);
    // Trust fresh Win32 wt-bar heartbeats (every 2s) at 0ms steady-state cost.
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt <= 4500) return true;
    return nativePidsAlive([pid], env).has(Number(pid));
  };
}

export function createCrossOsSessionAlive({ root, context, env = process.env, platform = process.platform } = {}) {
  let winBatch = null;
  const wslBatches = new Map();
  const currentDistro = String(env.WSL_DISTRO_NAME || "").trim();

  const readTabSessions = () => {
    if (!root || !context?.window || !context?.tab) return [];
    try {
      const dir = path.join(
        root,
        String(context.window),
        `tab-${crypto.createHash("sha256").update(String(context.tab)).digest("hex").slice(0, 16)}`,
        "sessions"
      );
      return fs.readdirSync(dir)
        .filter(name => /^console-\d+\.json$/.test(name))
        .map(name => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { return null; } })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  return (pid, session) => {
    const host = session?.ownerHost || "win32";
    if (platform === "win32") {
      if (host !== "wsl") return alive(pid);
      if (Number(session?.winHostPid) > 0 && !alive(session.winHostPid)) return false;
      const distro = String(session?.wslDistro || "").trim();
      if (!wslBatches.has(distro)) {
        const matching = readTabSessions().filter(s => s?.ownerHost === "wsl" && String(s?.wslDistro || "").trim() === distro && s.persistentOwner);
        if (!matching.some(s => Number(s.ownerPid) === Number(pid))) matching.push(session);
        wslBatches.set(distro, batchCheckWslSessionsFromWindows(distro, matching));
      }
      return wslBatches.get(distro).has(Number(pid));
    }
    if (host === "wsl" && (!session?.wslDistro || !currentDistro || session.wslDistro === currentDistro)) {
      return isWslLinuxPidAliveLocal(pid, session?.startedAt || "");
    }
    if (host !== "wsl") {
      if (!winBatch) {
        const winPids = readTabSessions().filter(s => (s?.ownerHost || "win32") !== "wsl" && s.persistentOwner).map(s => Number(s.ownerPid));
        winPids.push(Number(pid));
        winBatch = nativePidsAlive(winPids, env);
      }
      return winBatch.has(Number(pid));
    }
    const distro = String(session?.wslDistro || "").trim();
    if (!wslBatches.has(distro)) {
      const matching = readTabSessions().filter(s => s?.ownerHost === "wsl" && s.wslDistro === distro && s.persistentOwner);
      if (!matching.some(s => Number(s.ownerPid) === Number(pid))) matching.push(session);
      wslBatches.set(distro, batchCheckWslSessionsFromWindows(distro, matching));
    }
    return wslBatches.get(distro).has(Number(pid));
  };
}

function toWindowsPath(filePath) {
  const text = String(filePath || "");
  if (!text) return "";
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\")) return text.replace(/\//g, "\\");
  const mnt = text.match(/^\/mnt\/([a-zA-Z])\/(.*)$/);
  if (mnt) return `${mnt[1].toUpperCase()}:\\${mnt[2].replace(/\//g, "\\")}`;
  if (text.startsWith("/") && isWsl()) {
    const converted = spawnSync("wslpath", ["-w", text], { encoding: "utf8", timeout: 2000 });
    if (converted.status === 0 && converted.stdout.trim()) return converted.stdout.trim();
  }
  return text;
}

export function scheduleNativeFocusRestore(windowHandle, tabId, barPid, env = process.env) {
  if ((process.platform !== "win32" && !isWslWtContext(env)) || !windowHandle) return false;
  const executable = ensurePaneContextHelper(env, { build: false, wslBridge: true });
  if (!executable) return false;
  try {
    const child = spawn(
      executable,
      ["--restore-focus", String(windowHandle), String(tabId || ""), String(Math.max(0, Number(barPid) || 0))],
      { cwd: os.tmpdir(), stdio: "ignore", detached: true, windowsHide: true }
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function triggerNativeAttachBar(windowHandle, tabId, vk, env = process.env, { minPanes = 2, delayMs = 0 } = {}) {
  if ((process.platform !== "win32" && !isWslWtContext(env)) || !windowHandle || !vk) return false;
  const executable = ensurePaneContextHelper(env, { build: false, wslBridge: true });
  if (!executable) return false;
  try {
    const triggerArgs = ["--trigger-attach", String(windowHandle), String(tabId || ""), String(vk), String(Math.max(1, Number(minPanes) || 2))];
    if (Number(delayMs) > 0) triggerArgs.push(String(Math.min(1500, Math.trunc(Number(delayMs)))));
    const child = spawn(
      executable,
      triggerArgs,
      { cwd: os.tmpdir(), stdio: "ignore", detached: true, windowsHide: true }
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function resolveTriggerBinding(env) {
  // A pre-existing user shortcut can survive reset; it must never trigger an
  // action after our profile/fragment has been removed.
  return isWtFragmentValid({ env }) ? readWtTriggerKeybinding(env) : null;
}

function findExistingLiveConsoleSession(root, windowId, consoleId, { env = process.env, platform = process.platform } = {}) {
  if (!root || !Number(windowId) || !Number(consoleId)) return null;
  const windowDir = path.join(root, String(windowId));
  let entries;
  try {
    entries = fs.readdirSync(windowDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const currentDistro = String(env?.WSL_DISTRO_NAME || "").trim();
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("tab-")) continue;
    const sessionFile = path.join(windowDir, entry.name, "sessions", `console-${Number(consoleId)}.json`);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    } catch {
      continue;
    }
    if (!record?.tab || !record.persistentOwner || !Number.isInteger(record.ownerPid) || record.ownerPid <= 0) continue;
    let isRecordAlive = false;
    if (platform === "win32") {
      isRecordAlive = (record.ownerHost || "win32") === "win32"
        ? alive(record.ownerPid)
        : (Number(record.winHostPid) > 0 ? alive(record.winHostPid) : false);
    } else if (record.ownerHost === "wsl" && (!record.wslDistro || !currentDistro || record.wslDistro === currentDistro)) {
      isRecordAlive = isWslLinuxPidAliveLocal(record.ownerPid, record.startedAt || "");
    }
    if (!isRecordAlive) continue;
    if (!best || Number(record.updatedAt || 0) > Number(best.updatedAt || 0)) {
      best = record;
    }
  }
  return best;
}

export function resolveCurrentPaneContext(provider, { ownerPid = 0, env = process.env, forceTab = false, includePaneCount = false, columnsOnly = false, cols = 0, rows = 0 } = {}) {
  const wsl = isWslWtContext(env);
  const root = sharedBarRoot(env);
  const mode = ownerPid || provider === "codex" || provider === "direct" ? "direct" : provider;
  const start = ownerPid || process.pid;
  const wslLinuxOwner = wsl ? resolveWslLinuxOwner(start, provider, env) : null;
  const session = wsl
    ? (wslLinuxOwner?.persistentOwner
      ? `wsl:${env.WT_SESSION || ""}:owner:${wslLinuxOwner.ownerPid}:${wslLinuxOwner.startedAt || ""}`
      : (env.WT_SESSION
        ? `wsl:${env.WT_SESSION}:provider:${provider}`
        : `wsl:sid:${wslLinuxOwner?.sid || 0}:tty:${wslLinuxOwner?.ttyNr || 0}:provider:${provider}`))
    : (ownerPid || provider === "codex" || provider === "direct" ? String(start) : env.WT_SESSION || String(start));
  const key = crypto.createHash("sha256").update(`${provider}:${session}`).digest("hex").slice(0, 24);
  const cacheFile = path.join(root, `context-${key}.json`);

  let cached = memory.get(key);
  if (!cached) {
    try { cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch { /* First lookup. */ }
  }
  if (cached?.context?.window && cached?.context?.tab) {
    const migrated = resolveMigratedTab({ root, context: cached.context });
    if (migrated && migrated !== cached.context.tab) {
      cached = { ...cached, context: { ...cached.context, tab: migrated } };
    }
  }
  if (!forceTab && !includePaneCount && cached && !cached.context?.window && Date.now() - cached.checkedAt < 5000) {
    return cached.context || null;
  }
  const cacheAlive = cached?.context?.ownerPid
    ? (wsl ? isWslLinuxPidAliveLocal(cached.context.ownerPid, cached.context.startedAt) : alive(cached.context.ownerPid))
    : false;
  const sizeChanged = (Number(cols) > 0 && Number(cached?.lastCols) > 0 && Number(cols) !== Number(cached.lastCols))
    || (Number(rows) > 0 && Number(cached?.lastRows) > 0 && Number(rows) !== Number(cached.lastRows));
  const persistContextCache = (entry) => {
    setBoundedMap(memory, key, entry, 120_000);
    if (!entry?.context?.window || forceTab) return;
    try {
      fs.mkdirSync(root, { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(entry));
        atomicRename(temporary, cacheFile);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } catch { /* Best-effort cache write. */ }
  };

  if (!forceTab && !includePaneCount && cached?.context?.window && (columnsOnly || cached?.context?.tab) && cacheAlive) {
    const age = Date.now() - cached.checkedAt;
    // When a dedicated shared bar is already actively heartbeating for this tab,
    // skip spawning PaneContext.exe (~1s across WSL->Windows interop) while our
    // persistent owner PID is still alive. If the bar closes, bar.json disappears
    // immediately and normal probing resumes on the very next hook.
    if (!columnsOnly && !sizeChanged && cached.context.tab) {
      const fastLeaseAlive = createCrossOsLeaseAlive({ env });
      let barAlive = isSharedBarActive({ root, context: cached.context, isAlive: fastLeaseAlive }).active;
      if (!barAlive && cached.context.tab === "single-tab") {
        barAlive = listWindowSharedBarLeases({ root, window: cached.context.window, isAlive: fastLeaseAlive }).length > 0;
      }
      if (barAlive) {
        return cached.context;
      }
    }
    const cacheTtlMs = wsl ? 15000 : 5000;
    const tabRefreshMs = wsl ? 4000 : 1500;
    if (!sizeChanged && age < cacheTtlMs) {
      // Refresh lightweight UIA-only paneCount/foreground periodically so split
      // creation (Alt+Shift+D) or split closure is detected promptly without AttachConsole churn.
      if (!columnsOnly && age >= tabRefreshMs) {
        const liveTab = nativeTabState(cached.context.window, env);
        if (liveTab && liveTab.tab) {
          let effectiveTab = cached.context.tab;
          if (effectiveTab === "single-tab" && liveTab.tab !== "single-tab" && Array.isArray(liveTab.tabs) && liveTab.tabs.length === 1) {
            effectiveTab = liveTab.tabs[0];
          } else if (effectiveTab !== "single-tab" && liveTab.tab === "single-tab") {
            effectiveTab = "single-tab";
          }
          if (liveTab.tab === effectiveTab) {
            cached = {
              ...cached,
              checkedAt: Date.now(),
              context: {
                ...cached.context,
                tab: effectiveTab,
                paneCount: Number(liveTab.paneCount) || cached.context.paneCount || 0,
                ...(Number.isFinite(Number(liveTab.barPaneCount)) ? { barPaneCount: Number(liveTab.barPaneCount) } : {}),
                ...(typeof liveTab.foreground === "boolean" ? { foreground: liveTab.foreground } : {}),
                ...(Number(liveTab.clientWidth) > 0 ? { clientWidth: Number(liveTab.clientWidth) } : {}),
                ...(Number(liveTab.clientHeight) > 0 ? { clientHeight: Number(liveTab.clientHeight) } : {}),
                ...(Number(liveTab.dpi) >= 72 ? { dpi: Number(liveTab.dpi) } : {})
              }
            };
            persistContextCache(cached);
          }
        }
      }
      return cached.context;
    }
    if (!columnsOnly && sizeChanged) {
      const liveTab = nativeTabState(cached.context.window, env);
      if (liveTab && liveTab.tab) {
        let effectiveTab = cached.context.tab;
        if (effectiveTab === "single-tab" && liveTab.tab !== "single-tab" && Array.isArray(liveTab.tabs) && liveTab.tabs.length === 1) {
          effectiveTab = liveTab.tabs[0];
        } else if (effectiveTab !== "single-tab" && liveTab.tab === "single-tab") {
          effectiveTab = "single-tab";
        }
        if (liveTab.tab === effectiveTab) {
          cached = {
            ...cached,
            checkedAt: Date.now(),
            lastCols: Number(cols) || cached.lastCols || 0,
            lastRows: Number(rows) || cached.lastRows || 0,
            context: {
              ...cached.context,
              tab: effectiveTab,
              paneCount: Number(liveTab.paneCount) || cached.context.paneCount || 0,
              ...(Number.isFinite(Number(liveTab.barPaneCount)) ? { barPaneCount: Number(liveTab.barPaneCount) } : {}),
              ...(typeof liveTab.foreground === "boolean" ? { foreground: liveTab.foreground } : {}),
              ...(Number(liveTab.clientWidth) > 0 ? { clientWidth: Number(liveTab.clientWidth) } : {}),
              ...(Number(liveTab.clientHeight) > 0 ? { clientHeight: Number(liveTab.clientHeight) } : {}),
              ...(Number(liveTab.dpi) >= 72 ? { dpi: Number(liveTab.dpi) } : {})
            }
          };
          persistContextCache(cached);
          return cached.context;
        }
      }
    }
  }

  const tabMode = columnsOnly ? false : ((forceTab || includePaneCount) ? "tab" : ((!cached?.context?.tab || !cached?.context?.paneRectKnown) ? "tab-only" : false));
  let context = nativePaneContext(start, mode, tabMode, env);
  const profileId = String(env.WT_PROFILE_ID || "").trim();
  if (wsl && context?.window) {
    const linuxOwner = wslLinuxOwner || resolveWslLinuxOwner(start, provider, env);
    context = {
      ...context,
      winHostPid: Number(context.winHostPid || context.ownerPid) || 0,
      ownerPid: linuxOwner.ownerPid,
      startedAt: linuxOwner.startedAt,
      persistentOwner: linuxOwner.persistentOwner,
      ...(linuxOwner.orphaned ? { orphaned: true } : {}),
      ownerHost: "wsl",
      wslDistro: String(env.WSL_DISTRO_NAME || "").trim(),
      ...(profileId ? { profileId } : {})
    };
  } else if (context?.window && profileId) {
    context = { ...context, profileId };
  }
  // If an uncached or ephemeral hook runs from a background tab whose console
  // already has a live persistent session in another tab of the same window,
  // keep that console pinned to its real tab instead of adopting SelectedTab().
  if (!forceTab && !cached?.context?.tab && context?.window && context?.console) {
    const existingConsole = findExistingLiveConsoleSession(root, context.window, context.console, { env });
    if (existingConsole?.tab && (existingConsole.tab !== context.tab || !context.persistentOwner)) {
      context = {
        ...context,
        tab: existingConsole.tab,
        ...(!context.persistentOwner && existingConsole.persistentOwner && existingConsole.provider === provider ? {
          ownerPid: existingConsole.ownerPid,
          startedAt: existingConsole.startedAt || "",
          persistentOwner: true
        } : {}),
        ...(existingConsole.paneRectKnown ? {
          paneRectKnown: true,
          paneLeft: existingConsole.paneLeft,
          paneTop: existingConsole.paneTop,
          ...(Number.isFinite(Number(existingConsole.paneRight)) ? { paneRight: existingConsole.paneRight } : {}),
          ...(Number.isFinite(Number(existingConsole.paneBottom)) ? { paneBottom: existingConsole.paneBottom } : {})
        } : {})
      };
    }
  }
  // Concurrent status hooks can briefly fail to attach to the provider console.
  // Retain only a recent, live owner; an absent probe must not erase its tab.
  if (!context?.window && !forceTab && cached?.context?.tab
      && Date.now() - cached.checkedAt < 8000 && cacheAlive) {
    return cached.context;
  }
  if (context?.window && cached?.context?.window && context.window !== cached.context.window) {
    const reProbed = nativePaneContext(start, mode, includePaneCount ? "tab" : "tab-only", env);
    if (reProbed?.window) {
      context = wsl
        ? { ...context, ...reProbed, ownerPid: context.ownerPid, startedAt: context.startedAt, persistentOwner: context.persistentOwner, ownerHost: "wsl", wslDistro: context.wslDistro, winHostPid: Number(reProbed.winHostPid || reProbed.ownerPid) || context.winHostPid, ...(profileId ? { profileId } : {}) }
        : { ...reProbed, ...(profileId ? { profileId } : {}) };
    }
  }
  if (
    !forceTab
    && cached?.context?.tab
    && ((context?.ownerPid === cached.context.ownerPid && context?.startedAt === cached.context.startedAt)
      || (context?.console && context.console === cached.context.console))
    && context?.window === cached.context.window
  ) {
    context.tab = cached.context.tab;
    if (!context.paneRectKnown && cached.context.paneRectKnown) {
      context.paneRectKnown = true;
      context.paneLeft = cached.context.paneLeft;
      context.paneTop = cached.context.paneTop;
      context.paneRight = cached.context.paneRight;
      context.paneBottom = cached.context.paneBottom;
    }
  }
  if (!forceTab && context?.console === cached?.context?.console && context?.window === cached?.context?.window
      && cached?.context?.persistentOwner && !context?.persistentOwner && cacheAlive) {
    context = { ...context, ownerPid: cached.context.ownerPid, startedAt: cached.context.startedAt, persistentOwner: true };
  }
  if (
    cached?.context?.window
    && cached?.context?.tab
    && cached?.context?.console
    && context?.window
    && (context.window !== cached.context.window || (context.tab && context.tab !== cached.context.tab))
  ) {
    unregisterAiSession({ root, context: cached.context });
  }
  cached = {
    checkedAt: Date.now(),
    context,
    lastCols: Number(cols) > 0 ? Math.trunc(Number(cols)) : (Number(context?.columns) || 0),
    lastRows: Number(rows) > 0 ? Math.trunc(Number(rows)) : 0
  };
  setBoundedMap(memory, key, cached, 120_000);
  if (context?.window && !forceTab && context?.persistentOwner !== false) {
    try {
      fs.mkdirSync(root, { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(cached));
        atomicRename(temporary, cacheFile);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } catch { /* Best-effort cache write. */ }
  }
  return context;
}

export function cleanupPaneAiSession(provider, { ownerPid = 0, env = process.env } = {}) {
  if (process.platform !== "win32" && !isWslWtContext(env)) return false;
  try {
    const context = resolveCurrentPaneContext(provider, { ownerPid, env });
    if (!context?.window || !context?.console) return false;
    return unregisterAiSession({ root: sharedBarRoot(env), context });
  } catch {
    return false;
  }
}

export function isPaneSharedBarActive(decision, options = {}) {
  if (!decision?.root || !decision?.context) return false;
  const isAlive = options.isAlive || createCrossOsLeaseAlive({ env: decision.env || process.env });
  if (isSharedBarActive({ root: decision.root, context: decision.context, isAlive, ...options }).active) {
    return true;
  }
  if (options.includePendingAttach) {
    return isAutoAttachPending({ root: decision.root, context: decision.context, windowMs: options.pendingWindowMs });
  }
  return false;
}

// Upper panes register their active AI presence in (window, tab). By default,
// when >= 2 AI panes share the same tab, the edge Leader pane renders the
// unified status bar inside its own terminal buffer (no extra tab/pane and no
// external HUD window), while sibling AI panes hide their duplicate bar.
export function paneUsageDecision(provider, {
  ownerPid = 0,
  cols = 0,
  rows = 0,
  accountId = "",
  accountKey = "",
  participate = true,
  env = process.env,
  platform = process.platform,
  resolveContext = null,
  resolveTrigger = resolveTriggerBinding,
  triggerAttach = triggerNativeAttachBar,
  isAlive = undefined
} = {}) {
  if (!participate) return { showUsage: false, coordinated: false, sharedBar: false, columns: null, root: null, context: null };
  const parsedDisplayConfig = readFirstDisplayConfig(env);
  const barPosOverride = String(env.AI_BATTERY_BAR_POSITION || "").trim();
  const effectiveBarPos = barPosOverride
    ? normalizeBarPosition(barPosOverride, "bottom")
    : (parsedDisplayConfig?.barPosition ? normalizeBarPosition(parsedDisplayConfig.barPosition, "bottom") : "bottom");
  if (effectiveBarPos === "off") {
    return { showUsage: false, coordinated: false, sharedBar: false, columns: null, root: null, context: null };
  }
  const wslWt = isWslWtContext(env, platform);
  if (platform !== "win32" && !wslWt) {
    return { showUsage: true, coordinated: false, sharedBar: false, columns: null, root: null, context: null };
  }
  const { mode } = resolveSplitBarMode(env, {
    configuredMode: parsedDisplayConfig ? normalizeSplitBarMode(parsedDisplayConfig.splitBar, "auto") : "auto"
  });
  if (mode === "off") {
    try {
      const context = resolveContext
        ? resolveContext(provider, { ownerPid, env, columnsOnly: true })
        : resolveCurrentPaneContext(provider, { ownerPid, env, columnsOnly: true });
      const columns = Number(context?.columns) > 0 ? Math.trunc(Number(context.columns)) : null;
      return { showUsage: true, coordinated: false, sharedBar: false, columns, root: null, context: null };
    } catch {
      return { showUsage: true, coordinated: false, sharedBar: false, columns: null, root: null, context: null };
    }
  }
  const autoAttachDisabled = mode !== "auto";
  try {
    const context = resolveContext
      ? resolveContext(provider, { ownerPid, env, cols, rows })
      : resolveCurrentPaneContext(provider, { ownerPid, env, cols, rows });
    const columns = Number(cols) > 0
      ? Math.trunc(Number(cols))
      : (Number(context?.columns) > 0 ? Math.trunc(Number(context.columns)) : null);
    if (!context?.window) {
      return { showUsage: true, coordinated: false, sharedBar: false, columns, root: null, context: null };
    }
    const root = sharedBarRoot(env, { platform });
    const migratedTab = context.tab ? resolveMigratedTab({ root, context }) : "";
    const activeContext = migratedTab && migratedTab !== context.tab ? { ...context, tab: migratedTab } : context;
    if (activeContext.tab && activeContext.console && !activeContext.orphaned) {
      const sessionContext = (accountId || accountKey)
        ? { ...activeContext, ...(accountId ? { accountId } : {}), ...(accountKey ? { accountKey } : {}) }
        : activeContext;
      registerAiSession({
        root,
        context: sessionContext,
        provider,
        persistentOwner: Boolean(activeContext.persistentOwner),
        cols: Number(cols) > 0 ? Math.trunc(Number(cols)) : (columns || 0),
        rows: Number(rows) > 0 ? Math.trunc(Number(rows)) : 0
      });
    }
    const leaseAlive = isAlive || createCrossOsLeaseAlive({ env, platform });
    let status = isSharedBarActive({ root, context: activeContext, isAlive: leaseAlive });
    if (!status.active && activeContext.tab === "single-tab") {
      const windowLease = listWindowSharedBarLeases({ root, window: activeContext.window, isAlive: leaseAlive })[0];
      if (windowLease) {
        status = { active: true, window: windowLease.window, ownerPid: windowLease.pid, leaseFile: windowLease.leaseFile, tab: windowLease.tab };
      }
    } else if (!status.active && Number(activeContext.barPaneCount) > 0) {
      const singleStatus = isSharedBarActive({ root, context: { window: activeContext.window, tab: "single-tab" }, isAlive: leaseAlive });
      if (singleStatus.active) status = singleStatus;
    }
    if (status.active) {
      return {
        showUsage: false,
        coordinated: true,
        sharedBar: true,
        barSlice: null,
        window: status.window,
        ownerPid: status.ownerPid,
        columns,
        root,
        context: activeContext,
        env
      };
    }
    const backendOverride = String(env.AI_BATTERY_SPLIT_BACKEND || "").trim().toLowerCase();
    if (!autoAttachDisabled && activeContext.tab) {
      const sessionAlive = isAlive || createCrossOsSessionAlive({ root, context: activeContext, env, platform });
      const activeSessions = listActiveAiSessions({ root, context: activeContext, isAlive: sessionAlive });
      const knownPaneCount = Number(activeContext.paneCount || 0);
      const knownBarPaneCount = Number(activeContext.barPaneCount || 0);
      const knownSinglePane = knownPaneCount === 1;
      const isSplitTab = !knownSinglePane && (activeSessions.length >= 2 || knownPaneCount >= 2);
      if (activeSessions.length >= 1 && isSplitTab) {
        const position = readConfiguredSplitBarPosition(env);
        const prefersWtPane = triggerAttach !== triggerNativeAttachBar || backendOverride !== "in-terminal";
        if (prefersWtPane) {
          const binding = resolveTrigger(env);
          if (binding?.vk) {
            if (activeContext.foreground === true && knownBarPaneCount <= 0) {
              const minSessions = knownPaneCount >= 2 ? 1 : 2;
              const decision = claimAutoAttachTrigger({ root, context: activeContext, activeSessions, minSessions, isAlive: leaseAlive });
              if (decision.shouldTrigger) {
                let attachDelayMs = 0;
                const isSidePos = position === "left" || position === "right";
                const canTuneSide = isSidePos && Number(activeContext.clientWidth) >= 400;
                const canTuneHoriz = !isSidePos && Number(activeContext.clientHeight) >= 300;
                if (triggerAttach === triggerNativeAttachBar && (canTuneSide || canTuneHoriz)) {
                  try {
                    const tuned = updateWtFragmentPosition({
                      env,
                      position,
                      sidebarWidth: readConfiguredSidebarWidth(env),
                      ...(canTuneSide ? { windowClientWidth: Number(activeContext.clientWidth) } : {}),
                      ...(canTuneHoriz ? { windowClientHeight: Number(activeContext.clientHeight) } : {}),
                      windowDpi: Number(activeContext.dpi) || 96
                    });
                    if (tuned?.updated) attachDelayMs = 250;
                  } catch {}
                }
                triggerAttach(activeContext.window, activeContext.tab, binding.vk, env, {
                  minPanes: 2,
                  ...(attachDelayMs > 0 ? { delayMs: attachDelayMs } : {})
                });
              }
            }
            const attaching = triggerAttach === triggerNativeAttachBar
              && isAutoAttachPending({ root, context: activeContext });
            return { showUsage: true, attaching, coordinated: false, sharedBar: false, columns, root, context: activeContext, env };
          }
          // If WT fragment/trigger is explicitly expected (legacy override/test), stop here;
          // otherwise fall back cleanly to in-terminal edge coordination.
          if (triggerAttach !== triggerNativeAttachBar || backendOverride === "wt-pane") {
            return { showUsage: true, coordinated: false, sharedBar: false, columns, root, context: activeContext, env };
          }
        }
        if (activeSessions.length < 2) {
          return { showUsage: true, coordinated: false, sharedBar: false, barSlice: null, columns, root, context: activeContext, env };
        }
        const edge = selectSharedBarEdgeGroup(activeSessions, position, {
          currentConsole: activeContext.console,
          currentCols: columns || 0,
          currentRows: Number(rows) > 0 ? Math.trunc(Number(rows)) : 0
        });
        const leader = edge.edgeSessions[0] || null;
        const isEdgeMember = edge.isEdgeMember || !leader;
        const isLeader = !leader || Number(leader.console) === Number(activeContext.console);
        const barSlice = isEdgeMember && edge.sliceCount > 1
          ? {
            offset: edge.sliceOffset,
            length: edge.sliceLength,
            total: edge.totalSpan,
            index: edge.sliceIndex,
            count: edge.sliceCount
          }
          : null;
        return {
          showUsage: isEdgeMember,
          coordinated: true,
          sharedBar: !isEdgeMember,
          isLeader,
          leaderConsole: leader ? Number(leader.console) : Number(activeContext.console),
          sessionCount: activeSessions.length,
          barSlice,
          columns,
          root,
          context: activeContext,
          env
        };
      }
    }
    return { showUsage: true, coordinated: false, sharedBar: false, barSlice: null, columns, root, context: activeContext, env };
  } catch {
    return { showUsage: true, coordinated: false, sharedBar: false, barSlice: null, columns: null, root: null, context: null };
  }
}
