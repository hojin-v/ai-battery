import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createProcessScanner({
  execFileSync: runExecFileSync = execFileSync,
  isWsl,
  readJson,
  readScanCache,
  scanCachePath,
  scanCacheSeconds,
  writeScanCache,
  readWslActivity = null,
  env = process.env
}) {
function shellArg(value) {
  const text = String(value);
  if (process.platform === "win32") return `"${text.replace(/"/g, '\\"')}"`;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

const PROVIDER_EXECUTABLE_RE = {
  codex: /^codex(?:\.(?:cmd|exe|bat|js|mjs|cjs))?$/i,
  claude: /^(?:claude|claude-code)(?:\.(?:cmd|exe|bat|js|mjs|cjs))?$/i,
  antigravity: /^agy(?:\.(?:cmd|exe|bat|js|mjs|cjs))?$/i
};
const PROVIDER_PACKAGE_MARKERS = {
  codex: ["@openai/codex"],
  claude: ["@anthropic-ai/claude-code", "claude-code"]
};
const AI_BATTERY_RUNNER_RE = /^(?:ai-battery-run|claudex-battery-run|ai-battery-run-win\.js)$/i;
const RUNNER_OPTIONS_WITH_VALUES = new Set([
  "--interval",
  "--bar-width",
  "--provider",
  "--layout",
  "--left-padding"
]);

function claudeCommandIsBackground(cmdline) {
  return /(^|\s)daemon\s+run(\s|$)/.test(cmdline)
    || cmdline.includes("--bg-pty-host")
    || cmdline.includes("--bg-spare");
}

function codexCommandIsBackground(cmdline) {
  const tokens = commandLineTokens(cmdline);
  if (!tokens.length) return false;

  let commandIndex = -1;
  const firstBase = commandTokenBasename(tokens[0]).toLowerCase();
  if (tokenMatchesProviderExecutable(tokens[0], "codex")) {
    commandIndex = 0;
  } else if (/^(?:node(?:\.exe)?|python(?:\d+(?:\.\d+)*)?|(?:ba|z)?sh)$/i.test(firstBase) && tokenMatchesProviderExecutable(tokens[1], "codex")) {
    commandIndex = 1;
  }

  return commandIndex >= 0 && tokens[commandIndex + 1] === "app-server";
}

function commandLineTokens(cmdline) {
  return (String(cmdline || "").match(/"(?:(?:\\.|[^"\\])*)"|'[^']*'|\S+/g) || [])
    .map((token) => token.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1").replace(/\\"/g, "\""))
    .filter(Boolean);
}

function commandTokenBasename(token) {
  return String(token || "")
    .replace(/^["']|["']$/g, "")
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() || "";
}

function tokenMatchesProviderExecutable(token, provider) {
  return Boolean(PROVIDER_EXECUTABLE_RE[provider]?.test(commandTokenBasename(token)));
}

function tokenMatchesProviderPackage(token, provider) {
  const lower = String(token || "").toLowerCase();
  return (PROVIDER_PACKAGE_MARKERS[provider] || []).some((marker) => lower.includes(marker));
}

function commandInvokesAiBatteryRunner(tokens) {
  return tokens.some((token) => AI_BATTERY_RUNNER_RE.test(commandTokenBasename(token)));
}

function tokensAfterLastSeparator(tokens) {
  const index = tokens.lastIndexOf("--");
  return index >= 0 ? tokens.slice(index + 1) : [];
}

function aiBatteryRunnerCommandTokens(tokens) {
  const runnerIndex = tokens.findIndex((token) => AI_BATTERY_RUNNER_RE.test(commandTokenBasename(token)));
  if (runnerIndex < 0) return [];

  for (let i = runnerIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--") return tokens.slice(i + 1);
    if (token.startsWith("--")) {
      const option = token.split("=", 1)[0];
      if (RUNNER_OPTIONS_WITH_VALUES.has(option) && !token.includes("=")) i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return tokens.slice(i);
  }
  return [];
}

function commandMatchesProvider(cmdline, provider) {
  const text = String(cmdline || "");
  if (provider === "codex" && codexCommandIsBackground(text)) return false;
  if (provider === "claude" && claudeCommandIsBackground(text)) return false;
  if (
    text.includes("ai-battery.js")
    && !tokenMatchesProviderPackage(text, "codex")
    && !tokenMatchesProviderPackage(text, "claude")
  ) {
    return false;
  }

  const tokens = commandLineTokens(text);
  if (!tokens.length) return false;

  if (tokens.some((token) => tokenMatchesProviderPackage(token, provider))) return true;

  const firstBase = commandTokenBasename(tokens[0]).toLowerCase();
  if (tokenMatchesProviderExecutable(tokens[0], provider)) return true;
  if (/^(?:node(?:\.exe)?|python(?:\d+(?:\.\d+)*)?|(?:ba|z)?sh)$/i.test(firstBase) && tokenMatchesProviderExecutable(tokens[1], provider)) return true;

  const runnerCommand = commandInvokesAiBatteryRunner(tokens)
    ? aiBatteryRunnerCommandTokens(tokens)
    : [];
  if (runnerCommand.some((token) => tokenMatchesProviderExecutable(token, provider))) return true;

  const afterSeparator = tokensAfterLastSeparator(tokens);
  if (
    /^(?:rowpty(?:\.exe)?|cmd(?:\.exe)?)$/i.test(firstBase)
    && afterSeparator.some((token) => tokenMatchesProviderExecutable(token, provider))
  ) {
    return true;
  }

  if (/^cmd(?:\.exe)?$/i.test(firstBase)) {
    const callIndex = tokens.findIndex((token) => /^call$/i.test(token));
    if (callIndex >= 0 && tokens.slice(callIndex + 1).some((token) => tokenMatchesProviderExecutable(token, provider))) {
      return true;
    }
  }

  if (provider === "codex") {
    return false;
  }
  if (provider === "claude") return false;
  return false;
}

function processHasControllingTty(pid) {
  try {
    const stat = fs.readFileSync(path.join("/proc", String(pid), "stat"), "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const ttyNr = Number(afterComm[4]);
    return Number.isFinite(ttyNr) && ttyNr !== 0;
  } catch {
    return false;
  }
}

const WSL_HOST_PROCESS_RE = /(?:^|[\\/\s"'])(?:vmmem(?:wsl)?|wslhost|wsl)(?:\.exe)?(?=$|[\s"'])/i;
const WSL_ACTIVITY_ACTIVE_MS = 20_000;
const WSL_PROCESS_SCAN_MIN_SECONDS = 20;
const WSL_TO_WIN_SCAN_MIN_SECONDS = 15;
const CROSS_OS_BACKOFF_BASE_MS = 30_000;
const CROSS_OS_BACKOFF_MAX_MS = 300_000;

function isWslHostRunningInCommands(commands) {
  return Array.isArray(commands) && commands.some((proc) => WSL_HOST_PROCESS_RE.test(String(proc?.cmdline || "")));
}

function backoffFilePath(name) {
  try {
    const base = scanCachePath?.(name);
    return base ? `${base}.backoff.json` : null;
  } catch {
    return null;
  }
}

function readCrossOsBackoff(name) {
  const file = backoffFilePath(name);
  if (!file) return { failures: 0, retryAfterMs: 0, lastScanMs: 0 };
  const parsed = readJson?.(file);
  if (!parsed || typeof parsed !== "object") return { failures: 0, retryAfterMs: 0, lastScanMs: 0 };
  return {
    failures: Number.isFinite(Number(parsed.failures)) ? Math.max(0, Math.trunc(Number(parsed.failures))) : 0,
    retryAfterMs: Number.isFinite(Number(parsed.retryAfterMs)) ? Number(parsed.retryAfterMs) : 0,
    lastScanMs: Number.isFinite(Number(parsed.lastScanMs)) ? Number(parsed.lastScanMs) : 0
  };
}

function writeCrossOsBackoff(name, state) {
  const file = backoffFilePath(name);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, "utf8");
    try {
      fs.renameSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch {
    // Best-effort backoff persistence.
  }
}

function recordCrossOsFailure(name, now = Date.now()) {
  const prev = readCrossOsBackoff(name);
  const failures = prev.failures + 1;
  const delayMs = Math.min(CROSS_OS_BACKOFF_MAX_MS, CROSS_OS_BACKOFF_BASE_MS * (2 ** Math.min(4, failures - 1)));
  const next = { failures, retryAfterMs: now + delayMs, lastScanMs: prev.lastScanMs };
  writeCrossOsBackoff(name, next);
  return next;
}

function recordCrossOsSuccess(name, now = Date.now()) {
  const prev = readCrossOsBackoff(name);
  if (prev.failures > 0 || prev.retryAfterMs > 0 || Math.abs(now - prev.lastScanMs) >= 1000) {
    writeCrossOsBackoff(name, { failures: 0, retryAfterMs: 0, lastScanMs: now });
  }
}

function isCrossOsBackedOff(name, now = Date.now()) {
  const state = readCrossOsBackoff(name);
  return state.retryAfterMs > now;
}

function listWindowsProcessCommands() {
  try {
    const psExe = process.platform !== "win32" && fs.existsSync("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")
      ? "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
      : "powershell.exe";
    // Direct ManagementObjectSearcher avoids importing the heavy CimCmdlets
    // module (~5x faster, ~35MB less peak RAM) and returns process Name when
    // CommandLine is null (e.g. protected vmmemWSL) so Windows detects active WSL
    // without spawning wsl.exe.
    const query = "$s=[System.Management.ManagementObjectSearcher]::new('SELECT Name,CommandLine FROM Win32_Process');try{$r=$s.Get();try{foreach($p in $r){$c=$p['CommandLine'];if($c){$c}elseif($p['Name']){$p['Name']}}}finally{$r.Dispose()}}finally{$s.Dispose()}";
    const output = runExecFileSync(psExe, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      query
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    });
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((cmdline) => ({ cmdline, hasTty: true, source: "windows" }));
  } catch {
    return null;
  }
}

function decodeCommandOutput(buffer) {
  if (typeof buffer === "string") return buffer.replace(/^\uFEFF/, "").replace(/\0/g, "");
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  const hasUtf16LeBom = raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe;
  const looksUtf16Le = hasUtf16LeBom || (raw.length >= 2 && raw.length % 2 === 0 && raw.includes(0));
  const text = looksUtf16Le ? raw.toString("utf16le") : raw.toString("utf8");
  return text.replace(/^\uFEFF/, "").replace(/\0/g, "");
}

function parseTtyProcessListOutput(output, source = null) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      const space = trimmed.indexOf(" ");
      if (space < 0) return null;
      const tty = trimmed.slice(0, space);
      const cmdline = trimmed.slice(space + 1).trim();
      if (!cmdline) return null;
      const proc = { cmdline, hasTty: tty !== "?" && tty !== "??" && tty !== "-" };
      if (source) proc.source = source;
      return proc;
    })
    .filter(Boolean);
}

function listDarwinProcessCommands() {
  try {
    const output = runExecFileSync("ps", ["-axo", "tty=,args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024
    });
    return parseTtyProcessListOutput(output);
  } catch {
    return [];
  }
}

function runningWslDistros() {
  if (process.platform !== "win32") return [];
  try {
    const output = decodeCommandOutput(runExecFileSync("wsl.exe", [
      "--list",
      "--running",
      "--quiet"
    ], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2500,
      maxBuffer: 256 * 1024,
      windowsHide: true
    }));
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

function listWslProcessCommands() {
  const distros = runningWslDistros();
  if (distros === null) return null;
  if (!distros.length) return [];

  const commands = [];
  let hadFailure = false;
  for (const distro of distros) {
    try {
      const output = decodeCommandOutput(runExecFileSync("wsl.exe", [
        "--distribution",
        distro,
        "--exec",
        "ps",
        "-axo",
        "tty=,args="
      ], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2500,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      }));
      commands.push(...parseTtyProcessListOutput(output, "wsl"));
    } catch {
      hadFailure = true;
    }
  }
  if (hadFailure && !commands.length) return null;
  return commands;
}

function listProcProcessCommands() {
  const procRoot = "/proc";
  let entries;
  try {
    entries = fs.readdirSync(procRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const ownPid = process.pid;
  const commands = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    if (pid === ownPid) continue;

    let cmdline = "";
    try {
      cmdline = fs.readFileSync(path.join(procRoot, entry.name, "cmdline"), "utf8").replace(/\0/g, " ").trim();
    } catch {
      continue;
    }
    if (!cmdline) continue;
    commands.push({ pid, cmdline });
  }
  return commands;
}

const PROCESS_SCAN_TTL_MS = 2000;
const ERROR_FALLBACK_MAX_AGE_SECONDS = 30;
const NONBLOCKING_STALE_MAX_AGE_SECONDS = 60;
let processScanMemo = null;

function readBoundedFallbackCache(name, maxAgeSeconds) {
  const cached = readScanCache(name, maxAgeSeconds);
  if (cached && Array.isArray(cached.value)) return cached.value;
  const raw = readJson(scanCachePath(name));
  if (!raw || !Array.isArray(raw.value)) return [];
  const savedMs = Date.parse(raw.capturedAt || raw.savedAt || raw.timestamp || "");
  if (Number.isFinite(savedMs) && Date.now() - savedMs <= maxAgeSeconds * 1000) {
    return raw.value;
  }
  return [];
}

function scanProcessCommands(options = {}) {
  const nonBlocking = Boolean(options?.nonBlocking);
  const triggerBackgroundRefresh = typeof options?.triggerBackgroundRefresh === "function"
    ? options.triggerBackgroundRefresh
    : null;
  if (!options?.forceRefresh && processScanMemo && Date.now() - processScanMemo.at < PROCESS_SCAN_TTL_MS && (!processScanMemo.nonBlocking || nonBlocking)) {
    return processScanMemo.commands;
  }

  let commands;
  const ttlSeconds = scanCacheSeconds(10);
  const now = Date.now();
  if (process.platform === "win32") {
    // Spawning PowerShell for the process list is the slow part on Windows, so
    // share one recent scan between the HUD, statusline, and watch invocations.
    // Windows and WSL draw on the same desktop, so include running WSL distros
    // ONLY when a WSL host process (vmmemWSL/wslhost/wsl) is actually running,
    // rate-limited and protected by exponential backoff to prevent vsock churn.
    const cached = !options?.forceRefresh ? readScanCache("windows-processes", ttlSeconds) : null;
    if (cached) {
      commands = Array.isArray(cached.value) ? cached.value : [];
    } else if (nonBlocking) {
      commands = readBoundedFallbackCache("windows-processes", NONBLOCKING_STALE_MAX_AGE_SECONDS);
      triggerBackgroundRefresh?.();
    } else {
      const windowsCommands = listWindowsProcessCommands();
      if (windowsCommands === null) {
        commands = readBoundedFallbackCache("windows-processes", ERROR_FALLBACK_MAX_AGE_SECONDS);
      } else {
        let resolvedWsl = [];
        if (isWslHostRunningInCommands(windowsCommands)) {
          const wslState = readCrossOsBackoff("windows-wsl-probe");
          const wslMinGapMs = Math.max(WSL_PROCESS_SCAN_MIN_SECONDS, ttlSeconds) * 1000;
          const withinBackoff = wslState.retryAfterMs > now;
          const withinMinGap = !options?.forceRefresh && wslState.lastScanMs > 0 && (now - wslState.lastScanMs) < wslMinGapMs;
          if (withinBackoff || withinMinGap) {
            resolvedWsl = readBoundedFallbackCache("windows-processes", Math.max(ERROR_FALLBACK_MAX_AGE_SECONDS, WSL_PROCESS_SCAN_MIN_SECONDS + 15))
              .filter(item => item?.source === "wsl");
          } else {
            const wslCommands = listWslProcessCommands();
            if (wslCommands === null) {
              recordCrossOsFailure("windows-wsl-probe", now);
              resolvedWsl = readBoundedFallbackCache("windows-processes", ERROR_FALLBACK_MAX_AGE_SECONDS)
                .filter(item => item?.source === "wsl");
            } else {
              recordCrossOsSuccess("windows-wsl-probe", now);
              resolvedWsl = wslCommands;
            }
          }
        }
        commands = [
          ...windowsCommands,
          ...resolvedWsl
        ];
        writeScanCache("windows-processes", commands);
      }
    }
  } else if (process.platform === "darwin") {
    commands = listDarwinProcessCommands();
  } else {
    commands = listProcProcessCommands();
    if (isWsl() && env?.AI_BATTERY_SKIP_WINDOWS_PROCESS_SCAN !== "1") {
      // WSL shares a visible desktop with native Windows apps. Pull in the
      // Windows process list too, while keeping the Linux /proc scan as the
      // source for WSL TTY ownership. Guard with failure backoff and a longer
      // TTL to avoid hammering WSL Interop when Windows/vsock is under stress.
      const wslWinTtl = Math.max(WSL_TO_WIN_SCAN_MIN_SECONDS, ttlSeconds);
      const cached = !options?.forceRefresh ? readScanCache("wsl-windows-processes", wslWinTtl) : null;
      let windowsCommands = cached?.value;
      if (!Array.isArray(windowsCommands)) {
        if (nonBlocking || (!options?.forceRefresh && isCrossOsBackedOff("wsl-windows-processes", now))) {
          windowsCommands = readBoundedFallbackCache("wsl-windows-processes", NONBLOCKING_STALE_MAX_AGE_SECONDS);
          if (nonBlocking && !isCrossOsBackedOff("wsl-windows-processes", now)) {
            triggerBackgroundRefresh?.();
          }
        } else {
          const scanned = listWindowsProcessCommands();
          if (scanned === null) {
            recordCrossOsFailure("wsl-windows-processes", now);
            windowsCommands = readBoundedFallbackCache("wsl-windows-processes", ERROR_FALLBACK_MAX_AGE_SECONDS);
          } else {
            recordCrossOsSuccess("wsl-windows-processes", now);
            windowsCommands = scanned;
            writeScanCache("wsl-windows-processes", windowsCommands);
          }
        }
      }
      commands = [...commands, ...windowsCommands];
    }
  }

  processScanMemo = { at: Date.now(), commands, nonBlocking };
  return commands;
}

function wslActivityShowsProviderRunning(provider, now = Date.now()) {
  if (typeof readWslActivity !== "function") return false;
  try {
    const activity = readWslActivity();
    const ts = Number(activity?.providers?.[provider]);
    if (!Number.isFinite(ts) || ts <= 0) return false;
    const age = now - ts;
    return age >= -5000 && age <= WSL_ACTIVITY_ACTIVE_MS;
  } catch {
    return false;
  }
}

function providerRunningInProcesses(provider, processes, platform = process.platform) {
  const needsTty = platform !== "win32";
  const foundInProc = processes.some((proc) => {
    if (!commandMatchesProvider(proc.cmdline, provider)) return false;
    if (proc.source === "wsl" && proc.hasTty === false) return false;
    if (!needsTty) return true;
    if (proc.hasTty === undefined) proc.hasTty = processHasControllingTty(proc.pid);
    return proc.hasTty;
  });
  if (foundInProc) return true;
  if (platform === "win32" && wslActivityShowsProviderRunning(provider)) return true;
  return false;
}

function isProviderRunning(provider, options = {}) {
  return providerRunningInProcesses(provider, scanProcessCommands(options));
}

function codexBackgroundReadyInProcesses(processes) {
  return processes.some((proc) => codexCommandIsBackground(proc.cmdline));
}

function isWslProbeBackedOff(now = Date.now()) {
  return isCrossOsBackedOff("windows-wsl-probe", now);
}

  return {
    codexBackgroundReadyInProcesses,
    commandMatchesProvider,
    decodeCommandOutput,
    isProviderRunning,
    isWslHostRunningInCommands,
    isWslProbeBackedOff,
    parseTtyProcessListOutput,
    providerRunningInProcesses,
    scanProcessCommands,
    shellArg
  };
}
