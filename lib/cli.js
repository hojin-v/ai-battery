#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import windowsLauncher from "../bin/codex-wrapper-win.cjs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { quoteWindowsCommandLineArg, rowptyExePath } from "./platforms/windows/codex-runner.js";
import { isWsl } from "./platforms/runtime.js";
import { createProcessScanner } from "./platforms/process-scanner.js";
import { createWindowsPathIntegration } from "./platforms/windows/path-integration.js";
import { cleanupBatteryArtifacts, isBatteryConfig } from "./core/uninstall.js";
import { createIntegrationFiles } from "./core/integration-files.js";
import { cliError, cliLanguage, cliText, helpText, invalidChoice, requiredValue } from "./core/cli-help.js";
import { errorText, messageText as cliMessageText } from "./core/cli-messages.js";
import { formatClaudeResult, formatDoctorResult, formatResetResult, formatSetupResult, formatSplitBarModeResult, formatSplitBarStatus, formatVisibilityResult } from "./core/cli-output.js";
import { codexTerminalDisplay, claudeTerminalDisplay } from "./core/diagnostics.js";
import { BAR_POSITIONS, DEFAULT_SIDEBAR_WIDTH, LANGUAGES, PROVIDERS, SPLIT_BAR_MODES, SPLIT_BAR_POSITIONS, STATUS_LINE_ITEMS, defaultDisplayConfig, isDisplayConfig, normalizeBarPosition, normalizeLanguage, normalizeOrder, normalizeSidebarWidth, normalizeSplitBarMode, normalizeSplitBarPosition, parseOrder, orderResults, providerId, providerLabel, readConfiguredLanguage } from "./core/display-config.js";
import { canEditConfig, editDisplayConfig } from "./core/config-editor.js";
import { installCliPositionWrappers, posixCliWrapperDir, uninstallCliPositionWrappers } from "./core/cli-wrappers.js";
import { branchChanges, readGitBranchFast } from "./core/statusline-git.js";
import { createAntigravityIntegration } from "./providers/antigravity.js";
import { createAccountService } from "./accounts/service.js";
import { runAccountCli } from "./accounts/cli-handler.js";
import { cleanupPaneAiSession, createCrossOsSessionAlive, diagnosePaneContextHelper, isPaneSharedBarActive, isWslWtContext, paneUsageDecision, preparePaneContextHelper, readConfiguredBarPosition, readConfiguredSplitBarPosition, resolveSplitBarMode } from "./platforms/windows/shared-bar-platform.js";
import { listActiveAiSessions, sharedBarLeasePath, validBarContext } from "./core/shared-bar.js";
import { installWtFragment, removeWtFragment, diagnoseWtFragment, updateWtFragmentPosition } from "./platforms/windows/wt-fragment.js";
import { runSharedBar } from "./platforms/windows/wt-bar.js";
import { tmuxSocket } from "./core/tmux-status.js";
import { publishNewest, withFileLock } from "./core/usage-store.js";
import { atomicRename } from "./core/atomic-rename.js";
import {
  cacheAgeSeconds,
  clamp,
  firstFiniteValue,
  firstPercentValue,
  normalizeLimit,
  percentValue,
  resetEpochSeconds,
  usageInputTokens
} from "./core/limits.js";
import {
  activityColor,
  bar,
  colorize,
  duration,
  numericColumn,
  numericGuard,
  remainingColor,
  resetClock,
  shortWindow,
  statusColorize,
  stripAnsi,
  takeVisibleEnd,
  takeVisibleStart,
  truncateMiddleVisible,
  visibleWidth
} from "./core/terminal.js";

const moduleRequire = createRequire(import.meta.url);

const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FILES = 40;
const CLAUDE_LIMIT_HIT_TAIL_BYTES = 256 * 1024;
const CLAUDE_LIMIT_HIT_MAX_FILES = 80;
const BACKGROUND_USAGE_RUNNING_SECONDS = 5 * 60;
const DIVIDER = "│";
const PROVIDER_DIVIDER = "┃";
const DEFAULT_STATUSLINE_COLUMN_GUARD = 4;
const COMMANDS = new Set([
  "setup",
  "acc",
  "account",
  "accounts",
  "split",
  "bar",
  "reset",
  "doctor",
  "config",
  "lang",
  "hud",
  "on",
  "off",
  "capture-claude",
  "capture-antigravity",
  "install-claude-statusline",
  "uninstall-claude-statusline"
]);
const SPLIT_SUBCOMMANDS = ["status", "on", "auto", "manual", "off", "bottom", "top", "left", "right", "position"];
const TEARDOWN_TARGETS = [...PROVIDERS, "hud", "tmux", "split"];

function normalizeTarget(value) {
  return providerId(value);
}
const CODEX_WRAPPER_MARKER = "AI_BATTERY_MANAGED_CODEX_WRAPPER";
const CODEX_WRAPPER_BRIDGE_MARKER = "AI_BATTERY_MANAGED_CODEX_BRIDGE";
const CODEX_PATH_LOOKUP_MARKER = "AI_BATTERY_CODEX_PATH_LOOKUP=1";
const CODEX_PATH_ONLY_MARKER = "AI_BATTERY_CODEX_PATH_ONLY=1";
const CODEX_PREFERRED_BACKUP_SUFFIX = ".ai-battery-original-link";
const CODEX_TIMESTAMP_BACKUP_MARKER = ".ai-battery-backup-";
const CODEX_STATUS_LINE = STATUS_LINE_ITEMS;
const DEFAULT_STATUSLINE_HEADER_COLUMN_GUARD = 2;
const CODEX_MENU_BAR_COLOR = "#FFFFFF";
const CLAUDE_MENU_BAR_COLOR = "#D97706";
const MENU_BAR_WHITE = "#FFFFFF";
const MENU_DETAIL_GREEN = "#30D158";
const MENU_BAR_WARNING = "#FF9F0A";
const MENU_BAR_DANGER = "#FF453A";
const MENU_BAR_OUTLINE_OPACITY = "0.42";
const MENU_DETAIL_OUTLINE_OPACITY = "0.14";
const MENU_DIM_TEXT = "#A1A1AA";
const MENU_DIM_OUTLINE_OPACITY = "0.24";

function parseArgs(argv) {
  if (argv[0] === "help") argv = ["--help", ...argv.slice(1)];
  const args = {
    command: "",
    provider: "all",
    json: false,
    watch: false,
    interval: 10,
    style: process.stdout.isTTY ? "ansi" : "plain",
    barWidth: 10,
    maxWidth: null,
    leftPadding: 0,
    activeProvider: null,
    showPaths: false,
    menuBar: false,
    menuBarImage: false,
    menuDetailImage: false,
    railImage: false,
    railScale: 1,
    railText: null,
    panelText: null,
    codexIcon: null,
    hudState: false,
    silent: false,
    force: false,
    wrapCodex: true,
    configureCodexStatusLine: true,
    providerOrder: null,
    barPosition: null,
    attachHud: false,
    refreshProcesses: false,
    paneDecisionProvider: null,
    paneCleanupProvider: null,
    sharedBarState: null,
    ownerPid: 0,
    paneCols: 0,
    paneRows: 0,
    header: true,
    usageRow: "auto",
    help: argv.length === 0,
    helpTopic: "",
    version: false,
    subcommand: "",
    targets: [],
    rest: []
  };

  let commandSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!commandSeen && !arg.startsWith("-") && COMMANDS.has(arg)) {
      args.command = arg;
      commandSeen = true;
      if (arg === "hud" || arg === "acc" || arg === "account" || arg === "accounts" || arg === "lang") {
        args.rest = argv.slice(i + 1);
        args.help ||= args.rest.includes("--help") || args.rest.includes("-h");
        break;
      }
    } else if (!arg.startsWith("-") && args.command === "split") {
      if (args.subcommand === "position" && !args.barPosition) {
        const nextPos = normalizeSplitBarPosition(arg, null);
        if (!nextPos) throw invalidChoice("position", SPLIT_BAR_POSITIONS.join(", "), "split");
        args.barPosition = nextPos;
      } else if (args.subcommand) {
        throw cliError(`Unexpected argument: ${arg}.`, `불필요한 인자: ${arg}.`, "split");
      } else {
        args.subcommand = arg;
      }
    } else if (!arg.startsWith("-") && ["setup", "reset", "on", "off"].includes(args.command)) {
      args.targets.push(arg);
    } else if (arg === "--provider" || arg === "-p") {
      args.provider = requiredValue(argv, i, commandSeen ? args.command : "");
      i += 1;
    } else if (arg === "--json") {
      args.json = true;
      args.style = "plain";
    } else if (arg === "--ansi") {
      args.style = "ansi";
    } else if (arg === "--muted") {
      args.style = "muted";
    } else if (arg === "--tmux") {
      args.style = "tmux";
    } else if (arg === "--silent") {
      args.silent = true;
    } else if (arg === "--no-header") {
      args.header = false;
    } else if (arg === "--usage-row") {
      args.usageRow = true;
    } else if (arg === "--no-usage-row") {
      args.usageRow = false;
    } else if (arg === "--force") {
      args.force = true;
    } else if (arg === "--wrap-codex") {
      args.wrapCodex = true;
    } else if (arg === "--no-wrap-codex") {
      args.wrapCodex = false;
    } else if (arg === "--configure-codex-statusline") {
      args.configureCodexStatusLine = true;
    } else if (arg === "--provider-order") {
      const value = requiredValue(argv, i, args.command);
      try { args.providerOrder = parseOrder(value, PROVIDERS, "--provider-order"); }
      catch { throw cliError("--provider-order requires unique comma-separated tools: codex, claude, gemini.", "--provider-order에 codex, claude, gemini를 쉼표로 구분하고 중복 없이 입력하세요.", args.command); }
      i += 1;
    } else if (arg === "--position") {
      const value = requiredValue(argv, i, args.command);
      const isSplit = args.command === "split";
      const nextPos = isSplit ? normalizeSplitBarPosition(value, null) : normalizeBarPosition(value, null);
      if (!nextPos) throw invalidChoice("--position", (isSplit ? SPLIT_BAR_POSITIONS : BAR_POSITIONS).join(", "), args.command);
      args.barPosition = nextPos;
      i += 1;
    } else if (arg === "--interval") {
      args.interval = Math.max(1, Number(requiredValue(argv, i, args.command)) || 2);
      i += 1;
    } else if (arg === "--attach-hud") {
      args.attachHud = true;
    } else if (arg === "--refresh-processes") {
      args.refreshProcesses = true;
    } else if (arg === "--pane-decision") {
      args.paneDecisionProvider = requiredValue(argv, i, args.command);
      i += 1;
    } else if (arg === "--pane-cleanup") {
      args.paneCleanupProvider = requiredValue(argv, i, args.command);
      i += 1;
    } else if (arg === "--shared-bar-state") {
      args.sharedBarState = requiredValue(argv, i, args.command);
      i += 1;
    } else if (arg === "--owner-pid") {
      args.ownerPid = Math.max(0, Math.trunc(Number(requiredValue(argv, i, args.command)) || 0));
      i += 1;
    } else if (arg === "--cols") {
      args.paneCols = Math.max(0, Math.trunc(Number(requiredValue(argv, i, args.command)) || 0));
      i += 1;
    } else if (arg === "--rows") {
      args.paneRows = Math.max(0, Math.trunc(Number(requiredValue(argv, i, args.command)) || 0));
      i += 1;
    } else if (arg === "--watch" || arg === "-w") {
      args.watch = true;
      const maybeInterval = argv[i + 1];
      if (maybeInterval && Number.isFinite(Number(maybeInterval)) && !maybeInterval.startsWith("-")) {
        args.interval = Math.max(1, Number(maybeInterval) || args.interval);
        i += 1;
      }
    } else if (arg === "--no-color") {
      args.style = "plain";
    } else if (arg === "--bar-width") {
      args.barWidth = Math.max(4, Math.min(30, Number(requiredValue(argv, i, args.command)) || args.barWidth));
      i += 1;
    } else if (arg === "--max-width") {
      args.maxWidth = Math.max(20, Number(requiredValue(argv, i, args.command)) || 0) || null;
      i += 1;
    } else if (arg === "--left-padding") {
      args.leftPadding = Math.max(0, Math.min(20, Number(requiredValue(argv, i, args.command)) || 0));
      i += 1;
    } else if (arg === "--active-provider") {
      args.activeProvider = requiredValue(argv, i, args.command);
      i += 1;
    } else if (arg === "--show-paths") {
      args.showPaths = true;
    } else if (arg === "--menu-bar") {
      args.menuBar = true;
      args.style = "plain";
    } else if (arg === "--menu-bar-image") {
      args.menuBarImage = true;
      args.style = "plain";
    } else if (arg === "--menu-detail-image") {
      args.menuDetailImage = true;
      args.style = "plain";
    } else if (arg === "--rail-image") {
      args.railImage = true;
      args.style = "plain";
    } else if (arg === "--rail-scale") {
      const value = Number(requiredValue(argv, i, args.command));
      if (!Number.isFinite(value) || value < 0.5 || value > 3) {
        throw cliError("--rail-scale must be between 0.5 and 3.0.", "--rail-scale은 0.5에서 3.0 사이여야 합니다.", args.helpTopic);
      }
      args.railScale = value;
      i += 1;
    } else if (arg === "--rail-text") {
      const value = String(requiredValue(argv, i, args.command)).trim().toLowerCase();
      if (!["white", "black"].includes(value)) throw invalidChoice(arg, "white, black", args.helpTopic);
      args.railText = value;
      i += 1;
    } else if (arg === "--panel-text") {
      const value = String(requiredValue(argv, i, args.command)).trim().toLowerCase();
      if (!["white", "black"].includes(value)) throw invalidChoice(arg, "white, black", args.helpTopic);
      args.panelText = value;
      i += 1;
    } else if (arg === "--codex-icon") {
      const value = String(requiredValue(argv, i, args.command)).trim().toLowerCase();
      if (!["white", "black"].includes(value)) throw invalidChoice(arg, "white, black", args.helpTopic);
      args.codexIcon = value;
      i += 1;
    } else if (arg.startsWith("--codex-icon=")) {
      const value = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
      if (!["white", "black"].includes(value)) throw invalidChoice("--codex-icon", "white, black", args.helpTopic);
      args.codexIcon = value;
    } else if (arg === "--hud-state") {
      args.hudState = true;
      args.style = "plain";
    } else if (arg === "--version" || arg === "-v") {
      args.version = true;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      if (arg.startsWith("-")) {
        throw cliError(`Unknown option: ${arg}.`, `알 수 없는 옵션: ${arg}.`, commandSeen ? args.command : "");
      }
      if (commandSeen) {
        throw cliError(`Unexpected argument: ${arg}.`, `불필요한 인자: ${arg}.`, args.command);
      }
      throw cliError(`Unknown command: ${arg}.`, `알 수 없는 명령: ${arg}.`);
    }
  }

  args.helpTopic = commandSeen ? args.command : "";
  args.provider = providerId(args.provider);
  args.activeProvider = providerId(args.activeProvider);
  args.targets = args.targets.map(normalizeTarget);
  if (!["all", ...PROVIDERS].includes(args.provider)) {
    throw invalidChoice("--provider", "all, codex, claude, gemini", args.helpTopic);
  }
  if (args.activeProvider && !PROVIDERS.includes(args.activeProvider)) {
    throw invalidChoice("--active-provider", "codex, claude, gemini", args.helpTopic);
  }
  if (args.providerOrder && !["config", "setup"].includes(args.command)) throw cliError("--provider-order requires config or setup.", "--provider-order는 config 또는 setup에서 사용하세요.", args.helpTopic);
  if (args.barPosition && !["config", "setup", "split"].includes(args.command)) throw cliError("--position requires config, setup, or split.", "--position은 config, setup 또는 split에서 사용하세요.", args.helpTopic);
  if (args.command === "split") {
    if (args.subcommand && !SPLIT_SUBCOMMANDS.includes(args.subcommand)) {
      throw invalidChoice("subcommand", SPLIT_SUBCOMMANDS.join(", "), "split");
    }
    if (args.subcommand === "position" && !args.barPosition) {
      throw invalidChoice("position", SPLIT_BAR_POSITIONS.join(", "), "split");
    }
  }
  if (args.targets.length) {
    const choices = args.command === "setup" ? [...PROVIDERS, "tmux", "split", "all"]
      : ["on", "off"].includes(args.command) ? [...PROVIDERS, "all"] : [...TEARDOWN_TARGETS, "all"];
    if (args.targets.some((target) => !choices.includes(target))) {
      throw invalidChoice(
        "target",
        choices.map(target => (target === "antigravity" ? "gemini" : target)).join(", "),
        args.command
      );
    }
  }

  return args;
}

function printHelp(command) {
  console.log(helpText(command, { platform: isWsl() ? "win32" : process.platform }));
}

function userHome() {
  const envHome = String(process.env.HOME || "").trim();
  if (envHome) {
    const looksWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(envHome) || envHome.startsWith("\\\\");
    if (process.platform === "win32" ? looksWindowsAbsolute : envHome.startsWith("/")) {
      return envHome;
    }
  }

  const home = os.homedir();
  if (process.platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(home) || home.includes("\\"))) {
    try {
      const info = os.userInfo();
      if (info?.homedir?.startsWith("/")) return info.homedir;
    } catch {
      // Fall through to a conventional Linux home path.
    }
    if (process.env.USER) return `/home/${process.env.USER}`;
  }
  return home;
}

function homePath(...parts) {
  return path.join(userHome(), ...parts);
}

function stateDir() {
  if (process.env.AI_BATTERY_STATE_DIR) return process.env.AI_BATTERY_STATE_DIR;
  if (process.env.CLAUDEX_BATTERY_STATE_DIR) return process.env.CLAUDEX_BATTERY_STATE_DIR;
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, "ai-battery");
  return homePath(".local", "state", "ai-battery");
}

function dataDir() {
  if (process.env.AI_BATTERY_DATA_DIR) return process.env.AI_BATTERY_DATA_DIR;
  if (process.env.XDG_DATA_HOME) return path.join(process.env.XDG_DATA_HOME, "ai-battery");
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, "ai-battery");
  return homePath(".local", "share", "ai-battery");
}

function legacyStateDir() {
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, "claudex-battery");
  return homePath(".local", "state", "claudex-battery");
}

function hasCustomXdgStateHome() {
  const xdg = String(process.env.XDG_STATE_HOME || "").trim();
  if (!xdg) return false;
  return path.resolve(xdg) !== path.resolve(userHome(), ".local", "state");
}

let windowsStateDirForWslMemo;
function windowsStateDirForWsl() {
  // Account usage is shared between native Windows and WSL without sharing the
  // tools' homes or session stores. Returns null when interop is unavailable.
  if (!isWsl()) return null;
  const override = String(process.env.AI_BATTERY_WINDOWS_STATE_DIR || "").trim();
  if (override) return override;
  // An explicit state directory is an isolation boundary for tests, portable
  // installs, and users who do not want state written to the Windows profile.
  if (process.env.AI_BATTERY_STATE_DIR || process.env.CLAUDEX_BATTERY_STATE_DIR || hasCustomXdgStateHome()) return null;
  if (windowsStateDirForWslMemo !== undefined) return windowsStateDirForWslMemo;

  // Cache the resolved path: the statusline can run every second (refreshInterval)
  // and must not spawn cmd.exe on every invocation.
  const cacheFile = path.join(stateDir(), "windows-state-dir");
  const cached = (() => {
    try { return fs.readFileSync(cacheFile, "utf8").trim(); } catch { return ""; }
  })();
  if (cached && fs.existsSync(cached)) {
    windowsStateDirForWslMemo = cached;
    return cached;
  }

  let resolved = null;
  try {
    const cmdExe = fs.existsSync("/mnt/c/Windows/System32/cmd.exe") ? "/mnt/c/Windows/System32/cmd.exe" : "cmd.exe";
    const home = spawnSync(cmdExe, ["/c", "echo %USERPROFILE%"], { encoding: "utf8", timeout: 2000 });
    const winHome = String(home.stdout || "").trim();
    if (home.status === 0 && /^[A-Za-z]:\\/.test(winHome)) {
      const conv = spawnSync("wslpath", ["-u", winHome], { encoding: "utf8", timeout: 2000 });
      const unixHome = String(conv.stdout || "").trim();
      if (conv.status === 0 && unixHome.startsWith("/")) {
        resolved = path.join(unixHome, ".local", "state", "ai-battery");
      }
    }
  } catch {
    // Interop unavailable (e.g. WSL launched without Windows PATH) -> fall back.
  }

  if (resolved) {
    try {
      fs.mkdirSync(stateDir(), { recursive: true });
      fs.writeFileSync(cacheFile, `${resolved}\n`);
    } catch {
      // Caching is best-effort; resolution still works without it.
    }
  }
  windowsStateDirForWslMemo = resolved;
  return resolved;
}

function sharedStateDir() {
  const override = String(process.env.AI_BATTERY_SHARED_USAGE_STATE_DIR || "").trim();
  if (override) return override;
  return windowsStateDirForWsl() || stateDir();
}

function claudeStateDir() {
  return sharedStateDir();
}

function codexUsageStateDir() {
  return sharedStateDir();
}

function displayConfigPath() {
  return path.join(sharedStateDir(), "display-config.json");
}

function claudeCachePath() {
  return path.join(claudeStateDir(), "claude-statusline.json");
}

function claudeSessionCacheDir(root = claudeStateDir()) {
  return path.join(root, "claude-statusline-sessions");
}

function safeCacheName(value) {
  return String(value || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_");
}

function claudeSessionCachePath(sessionId) {
  return path.join(claudeSessionCacheDir(), `${safeCacheName(sessionId)}.json`);
}

function configPath() {
  return path.join(stateDir(), "config.json");
}

function defaultConfig() {
  return {
    version: 1,
    providers: {
      codex: true,
      claude: true,
      antigravity: true
    },
    providerOrder: [...PROVIDERS],
    codexWrapper: null,
    codexStatusLineBackup: null,
    claudeStatusLineBackup: null,
    antigravityStatusLineBackup: null
  };
}

function readConfig(options = {}) {
  const target = configPath();
  const parsed = readJson(target);
  if (options.strict && fs.existsSync(target)) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`AI Battery config is invalid and was left untouched: ${target}`);
    }
    if (!isBatteryConfig(parsed)) {
      throw new Error(`AI Battery config ownership could not be verified; file was left untouched: ${target}`);
    }
    if (parsed.providers !== undefined
      && (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers))) {
      throw new Error(`AI Battery config providers must be a JSON object: ${target}`);
    }
  }
  const stored = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const defaults = defaultConfig();
  return {
    ...defaults,
    ...stored,
    providers: {
      ...defaults.providers,
      ...(stored.providers ?? {})
    }
  };
}

function writeConfig(config) {
  writeJsonAtomic(configPath(), config);
}

function normalizeDisplayConfig(stored) {
  const defaults = defaultDisplayConfig();
  return {
    version: 1,
    providers: Object.fromEntries(PROVIDERS.map(provider => [provider, stored?.providers?.[provider] !== false])),
    providerOrder: normalizeOrder(stored?.providerOrder, defaults.providerOrder),
    splitBar: normalizeSplitBarMode(stored?.splitBar, defaults.splitBar),
    barPosition: normalizeBarPosition(stored?.barPosition, defaults.barPosition),
    splitBarPosition: stored?.splitBarPosition ? normalizeSplitBarPosition(stored.splitBarPosition, null) : null,
    sidebarWidth: normalizeSidebarWidth(stored?.sidebarWidth, defaults.sidebarWidth),
    language: normalizeLanguage(stored?.language, defaults.language)
  };
}

function readDisplayConfig(options = {}) {
  const target = displayConfigPath();
  if (fs.existsSync(target)) {
    const parsed = readJson(target);
    if (options.strict) {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`AI Battery display config is invalid and was left untouched: ${target}`);
      }
      if (!isDisplayConfig(parsed)) {
        throw new Error(`AI Battery display config ownership could not be verified; file was left untouched: ${target}`);
      }
      if (parsed.providers !== undefined
        && (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers))) {
        throw new Error(`AI Battery display config providers must be a JSON object: ${target}`);
      }
      if (parsed.providerOrder !== undefined && !Array.isArray(parsed.providerOrder)) {
        throw new Error(`AI Battery display config providerOrder must be a JSON array: ${target}`);
      }
      if (parsed.splitBar !== undefined && !SPLIT_BAR_MODES.includes(parsed.splitBar)) {
        throw new Error(`AI Battery display config splitBar must be one of auto, manual, off: ${target}`);
      }
    }
    if (isDisplayConfig(parsed)) return normalizeDisplayConfig(parsed);
    return defaultDisplayConfig();
  }

  const localPath = configPath();
  const sharedLocalPath = path.join(sharedStateDir(), "config.json");
  if (!samePath(sharedLocalPath, localPath) && fs.existsSync(sharedLocalPath)) {
    const sharedConfig = readJson(sharedLocalPath);
    if (isBatteryConfig(sharedConfig)) return normalizeDisplayConfig(sharedConfig);
  }
  if (fs.existsSync(localPath)) {
    return normalizeDisplayConfig(readConfig({ strict: Boolean(options.strict) }));
  }
  return defaultDisplayConfig();
}

function updateDisplayConfig({ providerOrder, providers, splitBar, barPosition, splitBarPosition, sidebarWidth, language } = {}) {
  // Always validate local config ownership/syntax before mutating display config.
  readConfig({ strict: true });
  const target = displayConfigPath();
  const merged = withFileLock(`${target}.lock`, () => {
    const latest = readDisplayConfig({ strict: true });
    const next = {
      version: 1,
      providers: {
        ...latest.providers,
        ...(providers && typeof providers === "object" ? providers : {})
      },
      providerOrder: providerOrder !== undefined
        ? normalizeOrder(providerOrder, PROVIDERS)
        : latest.providerOrder,
      splitBar: splitBar !== undefined
        ? normalizeSplitBarMode(splitBar, latest.splitBar)
        : latest.splitBar,
      barPosition: barPosition !== undefined
        ? normalizeBarPosition(barPosition, latest.barPosition)
        : latest.barPosition,
      splitBarPosition: splitBarPosition !== undefined
        ? (splitBarPosition === null ? null : normalizeSplitBarPosition(splitBarPosition, latest.splitBarPosition || normalizeSplitBarPosition(latest.barPosition, "bottom")))
        : latest.splitBarPosition,
      sidebarWidth: sidebarWidth !== undefined
        ? normalizeSidebarWidth(sidebarWidth, latest.sidebarWidth)
        : latest.sidebarWidth,
      language: language !== undefined
        ? normalizeLanguage(language, latest.language)
        : latest.language
    };
    writeJsonAtomic(target, next);
    return next;
  }, { timeoutMs: 3000 });

  // Mirror only display fields into an existing local config.json so local
  // recovery metadata and extra fields remain intact and compatible with tools/tests.
  const localPath = configPath();
  if (fs.existsSync(localPath)) {
    withFileLock(`${localPath}.lock`, () => {
      if (!fs.existsSync(localPath)) return;
      const local = readConfig({ strict: true });
      local.providerOrder = merged.providerOrder;
      local.providers = { ...local.providers, ...merged.providers };
      if (splitBar !== undefined || local.splitBar !== undefined) {
        local.splitBar = merged.splitBar;
      }
      if (barPosition !== undefined || local.barPosition !== undefined) {
        local.barPosition = merged.barPosition;
      }
      if (splitBarPosition !== undefined || local.splitBarPosition !== undefined) {
        local.splitBarPosition = merged.splitBarPosition;
      }
      if (sidebarWidth !== undefined || local.sidebarWidth !== undefined) {
        local.sidebarWidth = merged.sidebarWidth;
      }
      writeConfig(local);
    }, { timeoutMs: 3000 });
  }
  return merged;
}

const { installManagedText, removeManagedText, stripOwnedBlock } = createIntegrationFiles({ readConfig, writeConfig, writeTextAtomic });

function providerVisible(provider) {
  const config = readDisplayConfig();
  return config.providers?.[provider] !== false;
}

function configuredProviderOrder() {
  return normalizeOrder(readDisplayConfig().providerOrder, PROVIDERS);
}

function diagnoseSharedBar() {
  const fragment = diagnoseWtFragment();
  const helper = diagnosePaneContextHelper();
  const splitBar = resolveSplitBarMode(process.env, { configuredMode: readDisplayConfig().splitBar });
  const backendOverride = String(process.env.AI_BATTERY_SPLIT_BACKEND || "").trim().toLowerCase();
  const usesWtPane = backendOverride !== "in-terminal";
  return {
    ...fragment,
    backend: usesWtPane ? "wt-pane" : "in-terminal",
    mode: splitBar.mode,
    configuredMode: splitBar.configuredMode,
    ...(splitBar.envOverride ? { envOverride: splitBar.envOverride } : {}),
    triggerConfigured: Boolean(fragment.autoAttach),
    helperReady: helper.ready,
    helperPath: helper.path,
    helperError: helper.ready ? null : helper.reason,
    autoAttach: Boolean(splitBar.mode === "auto" && helper.ready && (!usesWtPane || fragment.autoAttach))
  };
}

function antigravityAvailable() {
  return antigravity.available();
}

function providerTargets(targets) {
  const requested = targets.length ? targets : ["all"];
  const providers = new Set();
  for (const target of requested) {
    if (target === "all") {
      PROVIDERS.forEach((provider) => providers.add(provider));
    } else if (PROVIDERS.includes(target)) {
      providers.add(target);
    } else {
      throw new Error("target must be one of: codex, claude, gemini, all");
    }
  }
  return [...providers];
}

function teardownTargets(targets) {
  const requested = targets.length ? targets.map(normalizeTarget) : ["all"];
  const selected = new Set();
  for (const target of requested) {
    if (target === "all") {
      TEARDOWN_TARGETS.forEach((item) => selected.add(item));
    } else if (TEARDOWN_TARGETS.includes(target)) {
      selected.add(target);
    } else {
      throw new Error("target must be one of: codex, claude, gemini, hud, tmux, split-bar, all");
    }
  }
  return [...selected];
}

function setProviderVisibility(targets, visible) {
  const providers = providerTargets(targets);
  const patch = Object.fromEntries(providers.map(provider => [provider, visible]));
  updateDisplayConfig({ providers: patch });
  return {
    configPath: configPath(),
    displayConfigPath: displayConfigPath(),
    providers,
    visible
  };
}

function runningInsideCodex() {
  return Boolean(process.env.CODEX_THREAD_ID || process.env.CODEX_MANAGED_BY_NPM || process.env.CODEX_MANAGED_PACKAGE_ROOT);
}

function runningInsideAiBatteryCodexWrapper() {
  return process.env.AI_BATTERY_WRAPPED_CODEX === "1";
}

function scriptDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin");
}

function packageInfo() {
  const pkg = readJson(path.join(scriptDir(), "..", "package.json")) ?? {};
  return {
    name: pkg.name || "ai-battery",
    version: pkg.version || "0.0.0"
  };
}

function npmRegistryPackageUrl(name) {
  const encoded = String(name)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("%2F");
  return `https://registry.npmjs.org/${encoded}/latest`;
}

function compareVersions(left, right) {
  const parse = (value) => {
    const [main, prerelease = ""] = String(value || "0.0.0").replace(/^v/, "").split("-", 2);
    return {
      parts: main.split(".").map((part) => Number.parseInt(part, 10) || 0),
      prerelease
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a.parts[i] || 0) - (b.parts[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease > b.prerelease ? 1 : -1;
}

function fetchJson(url, timeoutMs = 1800, redirectsLeft = 2) {
  return new Promise((resolve) => {
    const request = https.get(url, {
      headers: {
        Accept: "application/vnd.npm.install-v1+json, application/json",
        "User-Agent": "ai-battery"
      }
    }, (response) => {
      const location = response.headers.location;
      if (
        location
        && response.statusCode >= 300
        && response.statusCode < 400
        && redirectsLeft > 0
      ) {
        response.resume();
        const nextUrl = new URL(location, url).toString();
        fetchJson(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve);
        return;
      }

      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) request.destroy(new Error("response too large"));
      });
      response.on("end", () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          resolve({ ok: false, error: `HTTP ${response.statusCode}` });
          return;
        }
        try {
          resolve({ ok: true, value: JSON.parse(body) });
        } catch {
          resolve({ ok: false, error: "invalid JSON from npm registry" });
        }
      });
    });

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error("timeout"));
    });
    request.on("error", (error) => {
      resolve({ ok: false, error: error.message || String(error) });
    });
  });
}

async function checkPackageVersion() {
  const current = packageInfo();
  const checkedAt = new Date().toISOString();
  if (process.env.AI_BATTERY_NO_UPDATE_CHECK || process.env.NO_UPDATE_NOTIFIER) {
    return {
      name: current.name,
      current: current.version,
      latest: null,
      updateAvailable: false,
      checked: false,
      checkedAt,
      error: "disabled"
    };
  }

  const result = await fetchJson(npmRegistryPackageUrl(current.name));
  if (!result.ok) {
    return {
      name: current.name,
      current: current.version,
      latest: null,
      updateAvailable: false,
      checked: false,
      checkedAt,
      error: result.error
    };
  }

  const latest = result.value?.version ?? null;
  const comparison = latest ? compareVersions(latest, current.version) : 0;
  return {
    name: current.name,
    current: current.version,
    latest,
    updateAvailable: comparison > 0,
    checked: Boolean(latest),
    checkedAt,
    error: latest ? null : "npm registry response did not include a version"
  };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function pathEntries() {
  return (process.env.PATH || "")
    .split(path.delimiter)
    .map((entry) => process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry);
}

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function executableTarget(commandPath) {
  try {
    return fs.realpathSync(commandPath);
  } catch {
    return commandPath;
  }
}

function wrapperCommandTarget(commandPath) {
  // On Windows the PATH command is often an npm-generated .cmd shim. Resolving
  // it can expose the underlying .js file, which is not directly executable by
  // ConPTY/spawn and fails with ERROR_BAD_EXE_FORMAT (193).
  if (process.platform === "win32") return commandPath;
  return executableTarget(commandPath);
}

function findCommand(command, skipPaths = []) {
  const names = commandNames(command);
  const skips = skipPaths.filter(Boolean);

  for (const dir of pathEntries()) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (skips.some((skip) => samePath(candidate, skip))) continue;
      if (safeStat(candidate)?.isFile() && isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function commandNames(command) {
  return process.platform === "win32" ? windowsLauncher.windowsCommandNames(command) : [command];
}

function nvmVersionRoot(commandPath) {
  return String(commandPath || "").match(/^(.*?\/versions\/node\/[^/]+)\//)?.[1] || null;
}

function nvmNodeForCommand(commandPath) {
  const root = nvmVersionRoot(commandPath);
  const node = root ? path.join(root, "bin", "node") : null;
  return node && safeStat(node)?.isFile() && isExecutable(node) ? node : null;
}

function commandHeader(commandPath) {
  try {
    const fd = fs.openSync(commandPath, "r");
    try {
      const header = Buffer.alloc(512);
      const bytes = fs.readSync(fd, header, 0, header.length, 0);
      return header.toString("utf8", 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function usableCodexCommand(commandPath) {
  return Boolean(commandPath && safeStat(commandPath)?.isFile() && isExecutable(commandPath)
    && !managedCodexWrapper(commandPath));
}

function codexWrapperScript(runner = path.join(scriptDir(), "ai-battery-run"), skipPaths = []) {
  // Embed the shared resolver: installed wrappers survive removal of this package.
  const excluded = skipPaths.flatMap((entry) => [path.resolve(entry), executableTarget(entry)]);
  const exclusionChecks = excluded.map((entry) => `  [ "$1" != ${shQuote(entry)} ] && [ "$ai_battery_target" != ${shQuote(entry)} ] || return 0`);
  return [
    "#!/bin/sh",
    `# ${CODEX_WRAPPER_MARKER}=1`,
    `# ${CODEX_PATH_LOOKUP_MARKER}`,
    "# " + CODEX_PATH_ONLY_MARKER,
    `ai_battery_configured_runner=${shQuote(runner || "")}`,
    "ai_battery_is_excluded() {",
    ...exclusionChecks,
    "  return 1",
    "}",
    fs.readFileSync(path.join(scriptDir(), "codex-wrapper.sh"), "utf8")
  ].join("\n");
}

function resolveCodexPaths(runner = codexRunnerPath(), skipPaths = [], wrapperPath = null) {
  if (process.platform === "win32") return null;
  const invocation = wrapperPath ? [wrapperPath] : ["-c", codexWrapperScript(runner, skipPaths)];
  const result = spawnSync("/bin/sh", invocation, {
    encoding: "utf8",
    env: { ...process.env, AI_BATTERY_CODEX_RESOLVE_ONLY: "1" },
    timeout: 5000,
    maxBuffer: 64 * 1024
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  const keys = ["command", "target", "runner", "runnerNode", "activeNode"];
  const fields = result.stdout.split("\0");
  if (fields.length !== keys.length + 1 || fields.at(-1) !== "") return null;
  return Object.fromEntries(keys.map((key, index) => [key, fields[index] || null]));
}

function windowsCodexWrapperScript() {
  return [
    "@echo off",
    "rem " + CODEX_WRAPPER_MARKER + "=1",
    "rem " + CODEX_PATH_LOOKUP_MARKER,
    "rem " + CODEX_PATH_ONLY_MARKER,
    "setlocal EnableExtensions DisableDelayedExpansion",
    'set "_ai_battery_node=' + process.execPath + '"',
    'if not exist "%_ai_battery_node%" set "_ai_battery_node=node"',
    '"%_ai_battery_node%" "%~f0.ai-battery.cjs" %*',
    "exit /b %ERRORLEVEL%",
    ""
  ].join("\r\n");
}

function windowsCodexWrapperBridge() {
  return "// " + CODEX_WRAPPER_MARKER + "=1\n// " + CODEX_WRAPPER_BRIDGE_MARKER + "=1\n"
    + fs.readFileSync(path.join(scriptDir(), "codex-wrapper-win.cjs"), "utf8")
    + "\nrunCodexWrapper(" + JSON.stringify(codexRunnerPath()) + ").catch((error) => {\n"
    + '  console.error("codex: " + error.message); process.exitCode = 1;\n'
    + "});\n";
}

function codexWrapperScriptForPlatform() {
  return process.platform === "win32"
    ? windowsCodexWrapperScript()
    : codexWrapperScript();
}

function managedCodexWrapper(filePath) {
  return commandHeader(filePath).includes(CODEX_WRAPPER_MARKER);
}

function codexWrapperFeatureEnabled(filePath, marker) {
  return commandHeader(filePath).includes(marker);
}

function normalizeWindowsCommandPath(value) {
  let text = String(value || "").trim();
  for (let i = 0; i < 6; i += 1) {
    const before = text;
    text = text.replace(/\\"/g, "\"").trim();
    if (
      (text.startsWith("\"") && text.endsWith("\""))
      || (text.startsWith("'") && text.endsWith("'"))
    ) {
      text = text.slice(1, -1).trim();
    }
    if (text === before) break;
  }
  return text;
}

function windowsCommandSibling(commandPath) {
  commandPath = normalizeWindowsCommandPath(commandPath);
  if (path.extname(commandPath)) return commandPath;
  for (const suffix of [".cmd", ".exe", ".bat", ".ps1"]) {
    const candidate = `${commandPath}${suffix}`;
    if (fs.existsSync(candidate)) return candidate;
  }
  return commandPath;
}

function codexWrapperBridgePath(wrapperPath) { return `${wrapperPath}.ai-battery.cjs`; }

function defaultCodexShimDir() {
  return path.join(dataDir(), "bin");
}

function codexWrapperBasename() {
  return process.platform === "win32" ? "codex.cmd" : "codex";
}

function codexWrapperPathInDir(dir) {
  return path.join(dir, codexWrapperBasename());
}

function legacyCodexWrapperPath() {
  return path.join(homePath(".local", "bin"), codexWrapperBasename());
}

function legacyCodexShimDir() {
  return path.dirname(legacyCodexWrapperPath());
}

function pathIndexForDir(dir) {
  return pathEntries().findIndex((entry) => path.resolve(entry) === path.resolve(dir));
}

function pathDirPrecedesOriginal(dir, originalCommand) {
  const shimIndex = pathIndexForDir(dir);
  if (shimIndex < 0) return false;
  const originalIndex = pathIndexForDir(path.dirname(originalCommand));
  return originalIndex < 0 || shimIndex < originalIndex;
}

function codexInstallSkipPaths(config = readConfig()) {
  const legacyWrapper = legacyCodexWrapperPath();
  const configuredWrapper = config.codexWrapper?.wrapperPath;
  return uniquePaths([
    configuredWrapper && managedCodexWrapper(configuredWrapper) ? configuredWrapper : null,
    process.env.AI_BATTERY_SHIM_DIR ? codexWrapperPathInDir(process.env.AI_BATTERY_SHIM_DIR) : null,
    codexWrapperPathInDir(defaultCodexShimDir()),
    managedCodexWrapper(legacyWrapper) ? legacyWrapper : null
  ]);
}

function canUseCodexShimTarget(wrapperPath, originalCommand) {
  if (samePath(wrapperPath, originalCommand)) return false;
  if (!fs.existsSync(wrapperPath)) return true;
  return managedCodexWrapper(wrapperPath);
}

function selectCodexShimDir(originalCommand, pathCommand = originalCommand) {
  if (process.env.AI_BATTERY_SHIM_DIR) {
    return {
      shimDir: process.env.AI_BATTERY_SHIM_DIR,
      immediate: pathDirPrecedesOriginal(process.env.AI_BATTERY_SHIM_DIR, pathCommand),
      reason: "AI_BATTERY_SHIM_DIR"
    };
  }

  const legacyDir = legacyCodexShimDir();
  const legacyWrapper = codexWrapperPathInDir(legacyDir);
  if (
    pathDirPrecedesOriginal(legacyDir, pathCommand)
    && canUseCodexShimTarget(legacyWrapper, originalCommand)
  ) {
    return {
      shimDir: legacyDir,
      immediate: true,
      reason: `${legacyDir} is already before the original codex on PATH`
    };
  }

  const shimDir = defaultCodexShimDir();
  return {
    shimDir,
    immediate: pathDirPrecedesOriginal(shimDir, pathCommand),
    reason: "AI Battery-owned data directory"
  };
}

function findOriginalCodexCommand(skipPaths = []) {
  const skips = skipPaths.filter(Boolean);
  if (process.platform === "win32") return windowsLauncher.findWindowsPathCommand("codex", process.env, skips);
  for (const dir of pathEntries()) {
    for (const name of commandNames("codex")) {
      const candidate = path.resolve(dir, name);
      if (skips.some((skip) => samePath(candidate, skip))) continue;
      if (usableCodexCommand(candidate)) return candidate;
    }
  }
  return null;
}

function shellRcPath() {
  if (process.env.AI_BATTERY_RC) return process.env.AI_BATTERY_RC;
  const shell = path.basename(process.env.SHELL || "");
  if (shell === "zsh") return homePath(".zshrc");
  if (shell === "bash" && process.platform === "darwin") return homePath(".bash_profile");
  if (shell === "bash") return homePath(".bashrc");
  if (shell === "fish") return homePath(".config", "fish", "config.fish");
  return homePath(".profile");
}

function shellPathBlock(shimDir) {
  const shell = path.basename(process.env.SHELL || "");
  const cliDir = posixCliWrapperDir(userHome());
  const dirs = samePath(cliDir, shimDir) ? [shimDir] : [cliDir, shimDir];
  if (shell === "fish") {
    // fish_add_path -p prepends each call, so reverse order keeps cliDir first.
    return `\n# >>> ai-battery setup >>>\n${[...dirs].reverse().map(dir => `fish_add_path -p ${shQuote(dir)}`).join("\n")}\n# <<< ai-battery setup <<<\n`;
  }
  return `\n# >>> ai-battery setup >>>\nexport PATH=${dirs.map(shQuote).join(":")}` + ':"$PATH"\n# <<< ai-battery setup <<<\n';
}

function updatePosixShellPathFile(rcPath, shimDir) {
  fs.mkdirSync(path.dirname(rcPath), { recursive: true });
  const existing = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, "utf8") : "";
  const withoutAiBatteryBlock = stripOwnedBlock(rcPath, existing, removeAiBatteryShellPathBlock);
  const separator = withoutAiBatteryBlock && !withoutAiBatteryBlock.endsWith("\n") ? "\n" : "";
  const next = `${withoutAiBatteryBlock}${separator}${shellPathBlock(shimDir)}`;
  const changed = next !== existing;
  if (changed) installManagedText(rcPath, next, next.slice(withoutAiBatteryBlock.length));
  return { changed, existing, withoutAiBatteryBlock };
}

function ensureCliPositionWrappers(targets = ["claude", "antigravity"], { updateShellPath = false } = {}) {
  const names = [];
  if (targets.includes("claude")) names.push("claude");
  if (targets.includes("antigravity")) names.push("agy");
  if (!names.length || !codexRunnerExists()) return null;
  const winShimDir = process.platform === "win32" ? defaultCodexShimDir() : null;
  const result = installCliPositionWrappers({
    names,
    runnerPath: codexRunnerPath(),
    homeDir: userHome(),
    platform: process.platform,
    nodePath: process.execPath,
    windowsDir: winShimDir,
    env: process.env
  });
  if (updateShellPath && process.platform === "win32" && winShimDir) {
    try {
      ensureWindowsShimPath(winShimDir, path.join(homePath(".local", "bin"), "claude.exe"));
    } catch { /* Best-effort Windows PATH update. */ }
  } else if (updateShellPath && process.platform !== "win32") {
    let existingCodexDir = null;
    try {
      const configuredWrapper = readConfig().codexWrapper?.wrapperPath;
      if (configuredWrapper) existingCodexDir = path.dirname(configuredWrapper);
    } catch {}
    const shimDir = existingCodexDir || homePath(".local", "bin");
    const rcTargets = [shellRcPath()];
    const profilePath = homePath(".profile");
    if (!process.env.AI_BATTERY_RC && path.basename(process.env.SHELL || "") === "bash" && fs.existsSync(profilePath) && !samePath(rcTargets[0], profilePath)) {
      rcTargets.push(profilePath);
    }
    for (const rcPath of rcTargets) {
      try {
        updatePosixShellPathFile(rcPath, shimDir);
      } catch { /* Best-effort PATH update. */ }
    }
  }
  return result;
}

function tmuxStatusBarActive() {
  const override = String(process.env.AI_BATTERY_TMUX || process.env.CLAUDEX_BATTERY_TMUX || "").toLowerCase();
  if (override === "row") return false;
  if (["status", "plain", "off"].includes(override)) return true;
  if (process.env.TMUX) {
    const target = process.env.TMUX_PANE ? ["-t", process.env.TMUX_PANE] : [];
    const result = spawnSync("tmux", ["display-message", "-p", ...target, "#{AI_BATTERY_TMUX_STATUS}\t#{status}\t#{?@ai_battery_tmux_saved,1,0}\t#{?@ai_battery_tmux_paused,1,0}"], { encoding: "utf8", timeout: 1000 });
    if (result.status === 0) {
      const [enabled, height, managed, paused] = result.stdout.trim().split("\t");
      return enabled === "1" && paused !== "1" && height !== "off" && (height !== "5" || managed === "1");
    }
  }
  // Hooks may retain the integration flag while omitting the TMUX socket.
  return (process.env.AI_BATTERY_TMUX_STATUS || process.env.CLAUDEX_BATTERY_TMUX_STATUS) === "1";
}

function booleanEnvValue(value) {
  if (value === undefined || value === null || value === "") return null;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "show", "row"].includes(normalized)) return true;
  if (["0", "false", "no", "off", "hide", "none"].includes(normalized)) return false;
  return null;
}

function claudeUsageRowVisible(args) {
  if (args.usageRow === true || args.usageRow === false) return args.usageRow;
  const envValue = booleanEnvValue(process.env.AI_BATTERY_CLAUDE_USAGE_ROW ?? process.env.CLAUDEX_BATTERY_CLAUDE_USAGE_ROW);
  if (envValue !== null) return envValue;
  if (process.platform === "win32" && args.attachHud) return false;
  if (readConfiguredBarPosition(process.env) === "off") return false;
  return !tmuxStatusBarActive();
}

function tmuxConfPath() {
  if (process.env.AI_BATTERY_TMUX_CONF) return process.env.AI_BATTERY_TMUX_CONF;
  const legacy = homePath(".tmux.conf");
  if (fs.existsSync(legacy)) return legacy;
  const xdgBase = process.env.XDG_CONFIG_HOME || homePath(".config");
  const xdg = path.join(xdgBase, "tmux", "tmux.conf");
  if (fs.existsSync(xdg)) return xdg;
  return legacy;
}

function removeAiBatteryTmuxBlock(text) {
  return String(text).replace(
    /(?:\r?\n)*# >>> ai-battery tmux >>>\r?\n[\s\S]*?# <<< ai-battery tmux <<<(?:\r?\n)?/g,
    (match, offset) => (offset === 0 ? "" : "\n")
  );
}

// Returns the last set -g status-right "..." value from confText, ignoring our managed block.
// Returns null when no explicit status-right is found.
function extractExistingStatusRight(confText) {
  const stripped = removeAiBatteryTmuxBlock(String(confText));
  const re = /^[ \t]*set(?:-option)?(?:[ \t]+-\w+)*[ \t]+status-right[ \t]+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/gm;
  let last = null;
  for (let m; (m = re.exec(stripped)) !== null;) last = m[1] ?? m[2] ?? null;
  return last;
}

function tmuxStatusBlock(confPath = tmuxConfPath()) {
  const command = `${shQuote(process.execPath)} ${shQuote(path.join(scriptDir(), "ai-battery-tmux.js"))} start --socket #{q:socket_path} --config ${shQuote(confPath)}`;
  return [
    "\n# >>> ai-battery tmux >>>",
    "# Keep the existing status row; append usage only while an AI runs in this session.",
    `run-shell -b "${command.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    "# <<< ai-battery tmux <<<",
    ""
  ].join("\n");
}

function installTmuxStatus({ confPath = tmuxConfPath() } = {}) {
  if (process.platform === "win32") {
    return { skipped: true, reason: "tmux status integration applies to WSL/Linux/macOS" };
  }
  let existing = "";
  try {
    existing = fs.readFileSync(confPath, "utf8");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const withoutBlock = stripOwnedBlock(confPath, existing, removeAiBatteryTmuxBlock);
  const existingStatusRight = extractExistingStatusRight(withoutBlock);
  const next = `${withoutBlock}${tmuxStatusBlock(confPath)}`;
  if (next !== existing) installManagedText(confPath, next, next.slice(withoutBlock.length));
  let active = false;
  let error = null;
  const socket = !process.env.AI_BATTERY_TMUX_CONF ? tmuxSocket() : null;
  if (socket) {
    // Migrate only the old options we still recognize as our status-right block.
    const right = spawnSync("tmux", ["-S", socket, "show-options", "-gv", "status-right"], { encoding: "utf8", timeout: 1500 });
    if (right.stdout?.includes("ai-battery.js") && right.stdout.includes("--tmux")) {
      for (const option of ["status-right", "status-right-length", "status-interval", "status"]) {
        const pattern = new RegExp("^[ \\t]*set(?:-option)?(?:[ \\t]+-(?!t\\b|u\\b|w\\b|a\\b)\\w+)*[ \\t]+" + option + "[ \\t]+(?:\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)'|([^#\\r\\n]+?))(?:[ \\t]+#.*)?$", "gm");
        const match = [...withoutBlock.matchAll(pattern)].at(-1);
        const rawValue = match ? (match[1] ?? match[2] ?? match[3]?.trim()) : null;
        const value = option === "status-right" ? existingStatusRight : rawValue;
        spawnSync("tmux", ["-S", socket, "set-option", value == null ? "-gu" : "-g", option, ...(value == null ? [] : [value])], { timeout: 1500 });
      }
    }
    const result = spawnSync(process.execPath, [path.join(scriptDir(), "ai-battery-tmux.js"), "start", "--socket", socket, "--config", confPath], { encoding: "utf8", timeout: 8000 });
    active = !result.error && result.status === 0;
    if (!active) error = result.error?.message || result.stderr?.trim() || "Could not apply the tmux status bar";
  }
  return {
    ok: !error,
    confPath,
    changed: next !== existing,
    active,
    error,
    updated: existing !== withoutBlock,
    note: active ? null : "Start tmux to show the terminal usage bar."
  };
}

function uninstallTmuxStatus() {
  if (process.platform === "win32") return { skipped: true };
  const confPath = tmuxConfPath();
  const records = readConfig({ strict: true }).integrationFiles || {};
  const paths = uniquePaths([confPath, ...Object.keys(records).filter(file => records[file]?.block?.includes("# >>> ai-battery tmux >>>"))]);
  const socket = tmuxSocket();
  if (socket) for (const file of paths) spawnSync(process.execPath, [path.join(scriptDir(), "ai-battery-tmux.js"), "stop", "--socket", socket, "--config", file], { timeout: 5000 });
  const changedPaths = paths.filter(file => removeManagedText(file, removeAiBatteryTmuxBlock));
  return { changed: changedPaths.length > 0, confPath, changedPaths };
}

function removeAiBatteryShellPathBlock(text) {
  return String(text).replace(
    /(\r?\n)?# >>> ai-battery setup >>>\r?\n[\s\S]*?# <<< ai-battery setup <<<(?:\r?\n)?/g,
    (match, leadingNewline, offset) => (offset === 0 ? "" : (leadingNewline || "\n"))
  );
}

function uniquePaths(paths) {
  const seen = new Set();
  const result = [];
  for (const filePath of paths.filter(Boolean)) {
    const key = path.resolve(filePath);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(filePath);
  }
  return result;
}

function shellRcCandidates() {
  return uniquePaths([
    process.env.AI_BATTERY_RC,
    shellRcPath(),
    homePath(".zshrc"),
    homePath(".bashrc"),
    homePath(".bash_profile"),
    homePath(".profile"),
    homePath(".config", "fish", "config.fish")
  ]);
}

function removeShellPathBlocks(extraShimDirs = [], options = {}) {
  if (process.platform === "win32") {
    return removeWindowsUserPathEntries(options.windowsOwnedShimDirs || []);
  }

  const changed = [];
  const records = readConfig({ strict: true }).integrationFiles || {};
  const paths = uniquePaths([...shellRcCandidates(), ...Object.keys(records).filter(file => records[file]?.block?.includes("# >>> ai-battery setup >>>"))]);
  for (const rcPath of paths) {
    if (removeManagedText(rcPath, removeAiBatteryShellPathBlock)) changed.push(rcPath);
  }
  return changed;
}

const {
  ensureWindowsShimPath,
  removeWindowsUserPathEntries,
  windowsUserPathWithShim
} = createWindowsPathIntegration({
  pathDirPrecedesOriginal,
  samePath,
  uniquePaths
});
function ensureShimPath(shimDir, originalCommand) {
  if (process.platform === "win32") return ensureWindowsShimPath(shimDir, originalCommand);

  const entries = pathEntries();
  const shimIndex = entries.findIndex((entry) => path.resolve(entry) === path.resolve(shimDir));
  const originalDir = path.dirname(originalCommand);
  const originalIndex = entries.findIndex((entry) => path.resolve(entry) === path.resolve(originalDir));
  const activeNow = shimIndex >= 0 && (originalIndex < 0 || shimIndex < originalIndex);
  const rcPath = shellRcPath();
  fs.mkdirSync(path.dirname(rcPath), { recursive: true });
  const existing = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, "utf8") : "";
  const withoutAiBatteryBlock = stripOwnedBlock(rcPath, existing, removeAiBatteryShellPathBlock);
  const separator = withoutAiBatteryBlock && !withoutAiBatteryBlock.endsWith("\n") ? "\n" : "";
  const next = `${withoutAiBatteryBlock}${separator}${shellPathBlock(shimDir)}`;
  const changed = next !== existing;
  if (changed) installManagedText(rcPath, next, next.slice(withoutAiBatteryBlock.length));

  return {
    changed,
    persisted: true,
    rcPath: changed || !activeNow ? rcPath : null,
    note: `${existing === withoutAiBatteryBlock ? "Added" : "Updated"} ${shimDir} before PATH in ${rcPath}. Open a new terminal for plain "codex" to use AI Battery.`
  };
}

function codexWrapperCandidates(config = readConfig()) {
  const activeCodex = findCommand("codex");
  return uniquePaths([
    config.codexWrapper?.wrapperPath,
    ...(config.codexWrapper?.compatibilityWrappers || []).map(item => item.wrapperPath),
    process.env.AI_BATTERY_SHIM_DIR ? codexWrapperPathInDir(process.env.AI_BATTERY_SHIM_DIR) : null,
    codexWrapperPathInDir(defaultCodexShimDir()),
    legacyCodexWrapperPath(),
    activeCodex && managedCodexWrapper(activeCodex) ? activeCodex : null
  ]);
}

function codexTimestampBackups(wrapperPath) {
  const dir = path.dirname(wrapperPath);
  const prefix = `${path.basename(wrapperPath)}${CODEX_TIMESTAMP_BACKUP_MARKER}`;
  try {
    return fs.readdirSync(dir)
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) => path.join(dir, entry))
      .filter((entryPath) => fs.existsSync(entryPath))
      .sort((left, right) => {
        const leftStat = safeStat(left);
        const rightStat = safeStat(right);
        return (rightStat?.mtimeMs ?? 0) - (leftStat?.mtimeMs ?? 0);
      });
  } catch {
    return [];
  }
}

function codexWrapperBackupCandidates(wrapperPath, config = readConfig()) {
  return uniquePaths([
    config.codexWrapper?.wrapperPath === wrapperPath ? config.codexWrapper?.backupPath : null,
    ...(config.codexWrapper?.compatibilityWrappers || []).filter(item => samePath(item.wrapperPath, wrapperPath)).map(item => item.backupPath),
    `${wrapperPath}${CODEX_PREFERRED_BACKUP_SUFFIX}`,
    ...codexTimestampBackups(wrapperPath)
  ]);
}

function existingCodexWrapperBackup(wrapperPath, config = readConfig()) {
  return codexWrapperBackupCandidates(wrapperPath, config).find((backupPath) => (
    fs.existsSync(backupPath)
    && !samePath(backupPath, wrapperPath)
    && !managedCodexWrapper(backupPath)
  )) || null;
}

function nextCodexBackupPath(wrapperPath) {
  const preferred = `${wrapperPath}${CODEX_PREFERRED_BACKUP_SUFFIX}`;
  if (!fs.existsSync(preferred)) return preferred;
  return `${wrapperPath}${CODEX_TIMESTAMP_BACKUP_MARKER}${Date.now()}`;
}

function codexRuntimeHome() {
  const configured = String(process.env.CODEX_HOME || "").trim();
  if (!configured) return homePath(".codex");
  return configured.replace(/^~(?=$|[\\/])/, userHome());
}

function codexConfigTomlPath() {
  return path.join(codexRuntimeHome(), "config.toml");
}

function tomlLineEnding(text) {
  return String(text).includes("\r\n") ? "\r\n" : "\n";
}

function splitTomlLines(text) {
  const source = String(text ?? "");
  const newline = tomlLineEnding(source);
  const body = source.endsWith("\n") ? source.replace(/\r?\n$/, "") : source;
  return {
    lines: body ? body.split(/\r?\n/) : [],
    newline
  };
}

function joinTomlLines(lines, newline) {
  return `${lines.join(newline)}${newline}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tomlSectionBounds(lines, sectionName) {
  const sectionPattern = new RegExp(`^\\s*\\[${escapeRegExp(sectionName)}\\]\\s*(?:#.*)?$`);
  const anySectionPattern = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  const start = lines.findIndex((line) => sectionPattern.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (anySectionPattern.test(lines[index])) {
      end = index;
      break;
    }
  }
  return { start, end };
}

function tomlKeyLine(key, value) {
  return `${key} = ${value}`;
}

function codexStatusLineTomlValue() {
  return `[${CODEX_STATUS_LINE.map((item) => `"${item}"`).join(", ")}]`;
}

function codexStatusLineSettings() {
  return [
    ["status_line", codexStatusLineTomlValue()],
    ["status_line_use_colors", "false"]
  ];
}

function tomlLineKey(line, keys) {
  for (const key of keys) {
    const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
    if (pattern.test(line)) return key;
  }
  return null;
}

function tomlAssignmentEnd(lines, startIndex) {
  const firstLine = String(lines[startIndex] || "");
  const equalsIndex = firstLine.indexOf("=");
  if (equalsIndex < 0) return startIndex + 1;

  let squareDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let escaped = false;
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = index === startIndex
      ? firstLine.slice(equalsIndex + 1)
      : String(lines[index] || "");
    for (const character of line) {
      if (quote) {
        if (quote === '"' && escaped) {
          escaped = false;
          continue;
        }
        if (quote === '"' && character === "\\") {
          escaped = true;
          continue;
        }
        if (character === quote) quote = null;
        continue;
      }
      if (character === "#") break;
      if (character === '"' || character === "'") {
        quote = character;
      } else if (character === "[") {
        squareDepth += 1;
      } else if (character === "]") {
        squareDepth = Math.max(0, squareDepth - 1);
      } else if (character === "{") {
        braceDepth += 1;
      } else if (character === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
    if (!quote && squareDepth === 0 && braceDepth === 0) return index + 1;
  }
  return lines.length;
}

function upsertTomlSectionKeys(text, sectionName, settings) {
  const { lines, newline } = splitTomlLines(text);
  const bounds = tomlSectionBounds(lines, sectionName);

  if (!bounds) {
    const next = [...lines];
    if (next.length && next[next.length - 1] !== "") next.push("");
    next.push(`[${sectionName}]`);
    for (const [key, value] of settings) next.push(tomlKeyLine(key, value));
    return joinTomlLines(next, newline);
  }

  const settingsByKey = new Map(settings);
  const settingKeys = settings.map(([key]) => key);
  const before = lines.slice(0, bounds.start + 1);
  const sectionLines = lines.slice(bounds.start + 1, bounds.end);
  const after = lines.slice(bounds.end);
  const nextSection = [];
  const seen = new Set();

  for (let index = 0; index < sectionLines.length;) {
    const line = sectionLines[index];
    const key = tomlLineKey(line, settingKeys);
    if (!key) {
      nextSection.push(line);
      index += 1;
      continue;
    }
    const assignmentEnd = tomlAssignmentEnd(sectionLines, index);
    index = assignmentEnd;
    if (seen.has(key)) continue;
    nextSection.push(tomlKeyLine(key, settingsByKey.get(key)));
    seen.add(key);
  }

  for (const [key, value] of settings) {
    if (!seen.has(key)) nextSection.push(tomlKeyLine(key, value));
  }

  return joinTomlLines([...before, ...nextSection, ...after], newline);
}

function removeTomlSectionKeys(text, sectionName, keys) {
  const { lines, newline } = splitTomlLines(text);
  const bounds = tomlSectionBounds(lines, sectionName);
  if (!bounds) return joinTomlLines(lines, newline);

  const before = lines.slice(0, bounds.start);
  const sectionHeader = lines[bounds.start];
  const originalSectionLines = lines.slice(bounds.start + 1, bounds.end);
  const sectionLines = [];
  for (let index = 0; index < originalSectionLines.length;) {
    const line = originalSectionLines[index];
    if (tomlLineKey(line, keys)) {
      index = tomlAssignmentEnd(originalSectionLines, index);
      continue;
    }
    sectionLines.push(line);
    index += 1;
  }
  const after = lines.slice(bounds.end);
  const hasMeaningfulSectionLine = sectionLines.some((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("#");
  });
  const next = hasMeaningfulSectionLine
    ? [...before, sectionHeader, ...sectionLines, ...after]
    : [...before, ...after];
  return joinTomlLines(next, newline);
}

function tomlSectionValue(text, sectionName, key) {
  const { lines } = splitTomlLines(text);
  const bounds = tomlSectionBounds(lines, sectionName);
  if (!bounds) return null;
  const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(.*?)\\s*(?:#.*)?$`);
  const sectionLines = lines.slice(bounds.start + 1, bounds.end);
  for (let index = 0; index < sectionLines.length; index += 1) {
    const line = sectionLines[index];
    const match = line.match(pattern);
    if (match) {
      const assignmentEnd = tomlAssignmentEnd(sectionLines, index);
      return [match[1], ...sectionLines.slice(index + 1, assignmentEnd)].join("\n").trim();
    }
  }
  return null;
}

function parseTomlStringArray(value) {
  if (!value) return [];
  return [...String(value).matchAll(/"((?:\\.|[^"\\])*)"/g)]
    .map((match) => match[1].replace(/\\"/g, "\""));
}

function codexStatusLineMatches(text) {
  const statusLine = parseTomlStringArray(tomlSectionValue(text, "tui", "status_line"));
  const useColors = String(tomlSectionValue(text, "tui", "status_line_use_colors") || "").toLowerCase();
  return statusLine.length === CODEX_STATUS_LINE.length
    && statusLine.every((item, index) => item === CODEX_STATUS_LINE[index])
    && useColors === "false";
}

function managedCodexStatusLineMatches(text) {
  if (codexStatusLineMatches(text)) return true;
  // Keep reset compatible with the three-item configuration installed before 0.1.29.
  return isDeepStrictEqual(parseTomlStringArray(tomlSectionValue(text, "tui", "status_line")), ["model-with-reasoning", "current-dir", "git-branch"])
    && String(tomlSectionValue(text, "tui", "status_line_use_colors") || "").toLowerCase() === "false";
}

function managedCodexStatusLineText(text) {
  return upsertTomlSectionKeys(text || "", "tui", codexStatusLineSettings());
}

function codexStatusLineValuesMatch(text, referenceText) {
  const statusValue = tomlSectionValue(text, "tui", "status_line");
  const referenceStatusValue = tomlSectionValue(referenceText || "", "tui", "status_line");
  if ((statusValue === null) !== (referenceStatusValue === null)) return false;
  if (statusValue !== null && !isDeepStrictEqual(
    parseTomlStringArray(statusValue),
    parseTomlStringArray(referenceStatusValue)
  )) return false;
  const colors = tomlSectionValue(text, "tui", "status_line_use_colors");
  const referenceColors = tomlSectionValue(referenceText || "", "tui", "status_line_use_colors");
  return String(colors ?? "").trim().toLowerCase() === String(referenceColors ?? "").trim().toLowerCase();
}

function installCodexStatusLine() {
  const configPath = codexConfigTomlPath();
  try {
    const config = readConfig({ strict: true });
    const existed = fs.existsSync(configPath);
    const existingText = existed ? fs.readFileSync(configPath, "utf8") : "";
    const nextText = managedCodexStatusLineText(existingText);

    if (codexStatusLineMatches(existingText) && nextText === existingText) {
      return {
        ok: true,
        changed: false,
        alreadyConfigured: true,
        configPath
      };
    }

    if (config.codexStatusLineBackup?.configPath
      && !samePath(config.codexStatusLineBackup.configPath, configPath)) {
      const reason = `A restorable Codex status_line backup already belongs to ${config.codexStatusLineBackup.configPath}; refusing to modify a different CODEX_HOME`;
      return {
        ok: false,
        changed: false,
        skipped: true,
        configPath,
        error: reason,
        reason
      };
    }

    let backedUp = false;
    if (!config.codexStatusLineBackup) {
      config.codexStatusLineBackup = {
        configPath,
        text: existed ? existingText : null,
        mode: existed ? (fs.statSync(configPath).mode & 0o777) : null,
        savedAt: new Date().toISOString()
      };
      writeConfig(config);
      backedUp = true;
    }

    const configMode = existed ? (fs.statSync(configPath).mode & 0o777) : 0o600;
    writeTextAtomic(configPath, nextText, configMode);
    return {
      ok: true,
      changed: nextText !== existingText,
      backedUp,
      configPath
    };
  } catch (error) {
    return {
      ok: false,
      changed: false,
      configPath,
      error: error.message
    };
  }
}

function restoreCodexStatusLine(config) {
  const backup = config.codexStatusLineBackup;
  const configPath = backup?.configPath || codexConfigTomlPath();
  if (!backup) {
    return {
      changed: false,
      configPath,
      reason: "No Codex status_line backup found"
    };
  }

  try {
    if (!fs.existsSync(configPath)) {
      config.codexStatusLineBackup = null;
      return {
        changed: false,
        clearedBackup: true,
        configPath,
        reason: "Codex config file is already missing"
      };
    }

    const currentText = fs.readFileSync(configPath, "utf8");
    if (!managedCodexStatusLineMatches(currentText) && codexStatusLineValuesMatch(currentText, backup.text)) {
      config.codexStatusLineBackup = null;
      return {
        changed: false,
        clearedBackup: true,
        alreadyRestored: true,
        configPath,
        reason: "Codex status_line already matches the pre-setup snapshot"
      };
    }
    if (backup.text === null) {
      if (!managedCodexStatusLineMatches(currentText)) {
        return {
          changed: false,
          skipped: true,
          configPath,
          reason: "Codex config changed after AI Battery setup; left it untouched"
        };
      }
      const nextText = removeTomlSectionKeys(currentText, "tui", ["status_line", "status_line_use_colors"]);
      if (nextText.trim()) {
        writeTextAtomic(configPath, nextText, backup.mode ?? (fs.statSync(configPath).mode & 0o777));
      } else {
        fs.rmSync(configPath, { force: true });
      }
      config.codexStatusLineBackup = null;
      return {
        changed: true,
        removed: true,
        clearedBackup: true,
        configPath
      };
    }

    if (!managedCodexStatusLineMatches(currentText)) {
      return {
        changed: false,
        skipped: true,
        configPath,
        reason: "Codex config changed after AI Battery setup; left it untouched"
      };
    }

    const managedText = managedCodexStatusLineText(backup.text);
    if (currentText === managedText) {
      writeTextAtomic(configPath, backup.text, backup.mode ?? (fs.statSync(configPath).mode & 0o777));
    } else {
      const keys = ["status_line", "status_line_use_colors"];
      const originalSettings = keys
        .map((key) => [key, tomlSectionValue(backup.text, "tui", key)])
        .filter(([, value]) => value !== null);
      let nextText = removeTomlSectionKeys(currentText, "tui", keys);
      if (originalSettings.length) {
        nextText = upsertTomlSectionKeys(nextText, "tui", originalSettings);
      }
      writeTextAtomic(configPath, nextText, backup.mode ?? (fs.statSync(configPath).mode & 0o777));
    }
    config.codexStatusLineBackup = null;
    return {
      changed: true,
      restored: true,
      merged: currentText !== managedText,
      clearedBackup: true,
      configPath
    };
  } catch (error) {
    return {
      changed: false,
      configPath,
      error: error.message
    };
  }
}

function diagnoseCodexStatusLine() {
  const configPath = codexConfigTomlPath();
  try {
    const text = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    return {
      configPath,
      configured: codexStatusLineMatches(text),
      backupAvailable: Boolean(readConfig().codexStatusLineBackup)
    };
  } catch (error) {
    return {
      configPath,
      configured: false,
      backupAvailable: Boolean(readConfig().codexStatusLineBackup),
      error: error.message
    };
  }
}

function sameOrInsidePath(childPath, parentPath) {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function canRemoveCodexWrapperWithoutBackup(wrapperPath, config = readConfig()) {
  if (sameOrInsidePath(wrapperPath, defaultCodexShimDir())) return true;
  if (samePath(wrapperPath, legacyCodexWrapperPath())) return true;
  const configuredWrapper = config.codexWrapper?.wrapperPath;
  if (configuredWrapper && samePath(wrapperPath, configuredWrapper)) return true;
  if (config.codexWrapper?.compatibilityWrappers?.some(item => item.owned && samePath(item.wrapperPath, wrapperPath))) return true;
  return false;
}

function removeOrRestoreCodexWrapper(wrapperPath, config) {
  const backupPath = existingCodexWrapperBackup(wrapperPath, config);
  if (!backupPath && !canRemoveCodexWrapperWithoutBackup(wrapperPath, config)) {
    return {
      wrapperPath,
      restoredFrom: null,
      skipped: true,
      reason: "Managed wrapper is outside AI Battery-owned paths and no backup is available for restore"
    };
  }
  if (backupPath) {
    const parkedPath = `${wrapperPath}.ai-battery-removing-${process.pid}-${Date.now()}`;
    fs.renameSync(wrapperPath, parkedPath);
    try {
      fs.renameSync(backupPath, wrapperPath);
    } catch (error) {
      try {
        if (!fs.existsSync(wrapperPath) && fs.existsSync(parkedPath)) {
          fs.renameSync(parkedPath, wrapperPath);
        }
      } catch {
        // Keep the original restore error; the parked path remains recoverable.
      }
      throw error;
    }
    removeManagedCodexBridge(wrapperPath);
    try {
      fs.rmSync(parkedPath, { force: true });
    } catch {
      // The original command is already restored; a parked managed wrapper is harmless.
    }
    return {
      wrapperPath,
      restoredFrom: backupPath
    };
  }
  fs.rmSync(wrapperPath, { force: true });
  removeManagedCodexBridge(wrapperPath);
  return {
    wrapperPath,
    restoredFrom: null
  };
}

function removeManagedCodexBridge(wrapperPath) {
  const bridgePath = codexWrapperBridgePath(wrapperPath);
  try {
    if (fs.readFileSync(bridgePath, "utf8").includes(CODEX_WRAPPER_BRIDGE_MARKER)) {
      fs.rmSync(bridgePath, { force: true });
      return bridgePath;
    }
  } catch {
    // Older wrappers do not have a bridge sidecar.
  }
  return null;
}

function uninstallCodexWrapper({ extraWindowsOwnedShimDirs = [] } = {}) {
  const config = readConfig({ strict: true });
  const statusLine = restoreCodexStatusLine(config);
  if (statusLine.clearedBackup) writeConfig(config);
  const candidates = codexWrapperCandidates(config);
  const windowsOwnedShimDirs = [...new Set([
    ...windowsOwnedShimDirsForUninstall(config),
    ...(Array.isArray(extraWindowsOwnedShimDirs) ? extraWindowsOwnedShimDirs : [])
  ].filter(Boolean))];
  const unmanaged = [];
  const skippedWrappers = [];
  const removedWrappers = [];
  const restoredWrappers = [];

  for (const wrapperPath of candidates) {
    if (!fs.existsSync(wrapperPath)) continue;
    if (!managedCodexWrapper(wrapperPath)) {
      unmanaged.push(wrapperPath);
      continue;
    }
    const result = removeOrRestoreCodexWrapper(wrapperPath, config);
    if (result.skipped) {
      skippedWrappers.push(result);
    } else if (result.restoredFrom) {
      restoredWrappers.push(result);
    } else {
      removedWrappers.push(result.wrapperPath);
    }
  }
  const configuredWrapperPath = config.codexWrapper?.wrapperPath || null;
  const configuredWrapperStillManaged = Boolean(
    configuredWrapperPath
    && fs.existsSync(configuredWrapperPath)
    && managedCodexWrapper(configuredWrapperPath)
  );
  const orphanBridge = configuredWrapperPath && !configuredWrapperStillManaged
    ? removeManagedCodexBridge(configuredWrapperPath)
    : null;

  const recordedWrappers = [configuredWrapperPath, ...(config.codexWrapper?.compatibilityWrappers || []).map(item => item.wrapperPath)].filter(Boolean);
  const configuredBlocked = recordedWrappers.some(file => unmanaged.some(wrapperPath => samePath(wrapperPath, file))
    || skippedWrappers.some(item => samePath(item.wrapperPath, file)));
  const hadConfig = Boolean(config.codexWrapper);
  const clearedWrapperConfig = hadConfig && !configuredBlocked;
  const rcPaths = configuredBlocked
    ? []
    : removeShellPathBlocks(
      candidates.map((wrapperPath) => path.dirname(wrapperPath)),
      { windowsOwnedShimDirs }
    );
  config.integrationFiles = readConfig({ strict: true }).integrationFiles;
  if (clearedWrapperConfig) {
    config.codexWrapper = null;
  }
  if (clearedWrapperConfig) {
    writeConfig(config);
  }

  return {
    changed: Boolean(removedWrappers.length || restoredWrappers.length || orphanBridge || rcPaths.length || clearedWrapperConfig || statusLine.changed || statusLine.clearedBackup),
    wrapperPath: restoredWrappers[0]?.wrapperPath || removedWrappers[0] || null,
    removedWrappers,
    restoredWrappers,
    skippedWrappers,
    orphanBridge,
    statusLine,
    rcPaths,
    configPath: clearedWrapperConfig ? configPath() : null,
    retainedConfig: hadConfig && !clearedWrapperConfig,
    unmanaged,
    reason: configuredBlocked
      ? "Configured Codex wrapper changed after setup; kept its PATH and recovery record"
      : (removedWrappers.length || restoredWrappers.length)
        ? null
        : (skippedWrappers.length ? "Managed Codex wrapper found but left untouched because no restore backup was available" : "No managed Codex wrapper found")
  };
}

function installCodexWrapper(args) {
  const config = readConfig({ strict: true });
  const discoveredOriginal = findOriginalCodexCommand(codexInstallSkipPaths(config));
  const originalCandidate = discoveredOriginal;
  const originalPathForPath = discoveredOriginal || originalCandidate;
  const originalCommand = originalCandidate ? (process.platform === "win32" ? wrapperCommandTarget(originalCandidate) : path.resolve(originalCandidate)) : null;

  if (!originalCommand) {
    return {
      ok: false,
      skipped: true,
      reason: "codex command was not found on PATH"
    };
  }

  const configuredWrapper = config.codexWrapper?.wrapperPath;
  const shimSelection = configuredWrapper && !process.env.AI_BATTERY_SHIM_DIR
    ? { shimDir: path.dirname(configuredWrapper), immediate: pathDirPrecedesOriginal(path.dirname(configuredWrapper), originalPathForPath), reason: "Existing Codex integration" }
    : selectCodexShimDir(originalCommand, originalPathForPath);
  const shimDir = shimSelection.shimDir;
  const wrapperPath = codexWrapperPathInDir(shimDir);
  const newlyInstalled = !fs.existsSync(wrapperPath);

  if (samePath(wrapperPath, originalCommand)) {
    return {
      ok: false,
      skipped: true,
      reason: `Refusing to replace the original codex command at ${wrapperPath}`
    };
  }

  fs.mkdirSync(shimDir, { recursive: true, mode: 0o755 });
  const backupPath = existingCodexWrapperBackup(wrapperPath, config) || null;
  if (fs.existsSync(wrapperPath) && !managedCodexWrapper(wrapperPath)) {
    return {
      ok: false,
      skipped: true,
      reason: `Refusing to replace unmanaged codex command at ${wrapperPath}. Set AI_BATTERY_SHIM_DIR to an empty AI Battery-owned directory.`
    };
  }

  const bridgePath = process.platform === "win32" ? codexWrapperBridgePath(wrapperPath) : null;
  if (bridgePath) writeTextAtomic(bridgePath, windowsCodexWrapperBridge());
  writeTextAtomic(wrapperPath, codexWrapperScriptForPlatform(originalCommand), 0o755);

  const compatibilityWrappers = [];
  for (const staleWrapperPath of codexWrapperCandidates(config)) {
    if (samePath(staleWrapperPath, wrapperPath)) continue;
    if (!fs.existsSync(staleWrapperPath) || !managedCodexWrapper(staleWrapperPath)) continue;
    const previousBackup = existingCodexWrapperBackup(staleWrapperPath, config) || null;
    if (process.platform === "win32") writeTextAtomic(codexWrapperBridgePath(staleWrapperPath), windowsCodexWrapperBridge());
    writeTextAtomic(staleWrapperPath, codexWrapperScriptForPlatform(originalCommand), 0o755);
    compatibilityWrappers.push({ wrapperPath: staleWrapperPath, backupPath: previousBackup, owned: canRemoveCodexWrapperWithoutBackup(staleWrapperPath, config) });
  }

  const pathResult = ensureShimPath(shimDir, originalPathForPath || originalCommand);
  config.integrationFiles = readConfig({ strict: true }).integrationFiles;
  const previousOwnedPath = config.codexWrapper?.pathAddedByAiBattery;
  config.codexWrapper = {
    wrapperPath,
    originalCommand,
    backupPath,
    bridgePath,
    compatibilityWrappers,
    pathAddedByAiBattery: process.platform === "win32"
      ? (pathResult.changed
        ? shimDir
        : (previousOwnedPath && samePath(previousOwnedPath, shimDir) ? previousOwnedPath : null))
      : null,
    installedAt: new Date().toISOString()
  };
  writeConfig(config);

  return {
    ok: true,
    wrapperPath,
    newlyInstalled,
    originalCommand,
    backupPath,
    bridgePath,
    preservedWrappers: compatibilityWrappers.map(item => item.wrapperPath),
    shimSelection,
    path: pathResult
  };
}

function sourcePathCommand(rcPath) {
  if (process.platform === "win32") return null;
  const shell = path.basename(process.env.SHELL || "");
  if (!rcPath) return null;
  if (["bash", "fish", "zsh"].includes(shell)) return `source ${shellArg(rcPath)}`;
  return `. ${shellArg(rcPath)}`;
}

function codexRestartNote() {
  if (!runningInsideCodex() || runningInsideAiBatteryCodexWrapper()) return null;
  return "Current Codex was not started through AI Battery. Exit this Codex session and run plain \"codex\" again from a normal terminal.";
}

function codexRunnerPath() {
  return path.join(scriptDir(), process.platform === "win32" ? "ai-battery-run-win.js" : "ai-battery-run");
}

function codexRunnerExists(runnerPath = codexRunnerPath()) {
  if (process.platform === "win32") return fs.existsSync(runnerPath);
  return isExecutable(runnerPath);
}

function requestedRowptyConptyMode() {
  return String(process.env.AI_BATTERY_ROWPTY_CONPTY || process.env.CLAUDEX_BATTERY_ROWPTY_CONPTY || "auto").toLowerCase();
}

function bundledRowptyConptyRequested() {
  return ["bundled", "node-pty", "nodepty", "auto", "default"].includes(requestedRowptyConptyMode());
}

function rowptyDiagnostic(rowpty, platform = process.platform) {
  if (platform !== "win32") return null;
  const bundledConpty = rowpty ? fs.existsSync(path.join(path.dirname(rowpty), "conpty.dll")) : false;
  return {
    path: rowpty,
    installed: Boolean(rowpty),
    bundledConpty,
    bundledConptyRequested: bundledRowptyConptyRequested()
  };
}

function windowsOwnedShimDirsForUninstall(config) {
  const configuredShimDir = config.codexWrapper?.wrapperPath
    ? path.dirname(config.codexWrapper.wrapperPath)
    : null;
  const explicitlyAdded = config.codexWrapper?.pathAddedByAiBattery;
  if (config.codexWrapper && Object.hasOwn(config.codexWrapper, "pathAddedByAiBattery")) {
    return explicitlyAdded ? [explicitlyAdded] : [];
  }
  if (configuredShimDir && samePath(configuredShimDir, defaultCodexShimDir())) {
    return [configuredShimDir];
  }
  const defaultWrapper = codexWrapperPathInDir(defaultCodexShimDir());
  return managedCodexWrapper(defaultWrapper) ? [defaultCodexShimDir()] : [];
}

function compositorDiagnostic(platform = process.platform) {
  if (platform !== "win32") return null;
  const resolveModule = (name) => {
    try {
      return moduleRequire.resolve(name);
    } catch {
      return null;
    }
  };
  const headlessTerminal = resolveModule("@xterm/headless");
  const nodePty = resolveModule("node-pty");
  return {
    available: Boolean(headlessTerminal && nodePty),
    headlessTerminal,
    nodePty
  };
}

function diagnoseCodex() {
  const config = readConfig();
  const runtimeHome = codexRuntimeHome();
  const sessionsPath = path.join(runtimeHome, "sessions");
  const configuredCodexHome = String(process.env.CODEX_HOME || "").trim() || null;
  const configuredWrapper = config.codexWrapper?.wrapperPath || codexWrapperPathInDir(defaultCodexShimDir());
  const configuredOriginal = config.codexWrapper?.originalCommand || null;
  const activeCodex = findCommand("codex");
  const wrapperInstalled = configuredWrapper ? managedCodexWrapper(configuredWrapper) : false;
  const followsPath = wrapperInstalled && codexWrapperFeatureEnabled(configuredWrapper, CODEX_PATH_ONLY_MARKER);
  const resolvedOriginal = followsPath ? findOriginalCodexCommand(codexInstallSkipPaths(config)) : configuredOriginal;
  const activeIsWrapper = activeCodex ? managedCodexWrapper(activeCodex) : false;
  const activeWrapperBackup = activeIsWrapper ? existingCodexWrapperBackup(activeCodex, config) : null;
  const originalExists = configuredOriginal ? fs.existsSync(configuredOriginal) : false;
  const runnerPath = codexRunnerPath();
  const runnerExists = codexRunnerExists(runnerPath);
  const statusLine = diagnoseCodexStatusLine();
  const compositor = compositorDiagnostic();
  const python3 = findCommand("python3");
  const providerEnabled = providerVisible("codex");
  const notes = [];

  if (configuredCodexHome) {
    notes.push(`CODEX_HOME is set. Codex /resume and AI Battery both use: ${runtimeHome}`);
  }
  if (configuredCodexHome?.includes(",") && !fs.existsSync(runtimeHome)) {
    notes.push("CODEX_HOME contains a comma and the literal path does not exist. Multiple homes are not supported; correct CODEX_HOME before using /resume.");
  }
  if (!fs.existsSync(sessionsPath)) {
    notes.push(`Codex session directory was not found: ${sessionsPath}`);
  }

  if (!providerEnabled) {
    notes.push("Codex provider is hidden. Run: ai-battery on codex");
  }
  if (!wrapperInstalled) {
    notes.push("Codex wrapper is not installed. Run: ai-battery setup codex");
  }
  if (activeIsWrapper && !wrapperInstalled) {
    notes.push("Plain \"codex\" still resolves to an AI Battery wrapper outside the configured shim. Run: ai-battery reset codex");
  }
  if (activeWrapperBackup) {
    notes.push(`A Codex backup is available for restore: ${activeWrapperBackup}`);
  }
  if (wrapperInstalled && !activeIsWrapper) {
    const wrapperDir = path.dirname(configuredWrapper);
    const refreshNote = process.platform === "win32"
      ? `open a new cmd/PowerShell, or run: $env:Path="${wrapperDir};$env:Path"`
      : "open a new terminal or run \"hash -r\" in the parent shell";
    notes.push(`Plain "codex" does not resolve to the AI Battery wrapper in this shell. Ensure ${wrapperDir} is before the original codex on PATH, then ${refreshNote}.`);
  }
  if (!runnerExists) {
    notes.push(`AI Battery runner is missing or not executable: ${runnerPath}`);
  }
  const rowpty = process.platform === "win32" ? rowptyExePath() : null;
  const rowptyInfo = rowptyDiagnostic(rowpty);
  const explicitWindowsLayout = process.env.AI_BATTERY_WIN_LAYOUT || process.env.CLAUDEX_BATTERY_WIN_LAYOUT || process.env.AI_BATTERY_LAYOUT || "";
  const windowsLayout = String(explicitWindowsLayout || "composite").toLowerCase();
  const rowptyLayoutRequested = process.platform === "win32"
    && ["tui", "reserve"].includes(windowsLayout);
  if (rowptyInfo) rowptyInfo.layoutRequested = rowptyLayoutRequested;
  if (wrapperInstalled && process.platform === "win32") {
    if (windowsLayout === "fullscreen") {
      notes.push(`${explicitWindowsLayout ? "Windows Codex is configured for" : "Windows Codex uses"} native fullscreen mode with the docked TUI battery HUD. Codex owns scrolling, input, and its built-in status line directly.`);
    } else if (["composite", "auto"].includes(windowsLayout)) {
      notes.push(compositor?.available
        ? "Windows Codex uses the PTY compositor with a private VT-capable Node runtime when needed."
        : "Windows compositor dependencies are missing; Codex uses the native HUD fallback.");
    } else if (windowsLayout === "plain") {
      notes.push("Windows Codex is configured with no AI Battery terminal display.");
    } else if (windowsLayout === "inline") {
      notes.push("Windows Codex is configured for the experimental inline terminal row. It uses no ConPTY/HUD, but cannot reserve terminal space.");
    } else if (windowsLayout === "hud") {
      notes.push("Windows Codex is configured for the docked HUD.");
    } else if (windowsLayout === "overlay") {
      notes.push("Windows Codex is configured for the same-console overlay row.");
    }
  }
  if (wrapperInstalled && rowptyLayoutRequested && !rowpty) {
    notes.push("rowpty.exe not found, so the Windows Codex TUI uses the overlay fallback. Run: ai-battery setup codex (compiles it locally with the in-box csc.exe).");
  }
  if (rowptyLayoutRequested && rowpty && rowptyInfo?.bundledConptyRequested && !rowptyInfo.bundledConpty) {
    notes.push("conpty.dll is not next to rowpty.exe, so the OS in-box ConPTY is used and Codex history rendering degrades (ghost frames, reordered text). Run: ai-battery setup codex with the node-pty package installed.");
  }
  if (wrapperInstalled && process.platform !== "win32" && !python3) {
    notes.push("Codex wrapper needs python3 for the POSIX PTY row. Install Python 3, then run plain \"codex\" again.");
  }
  if (configuredOriginal && !originalExists && !followsPath) {
    notes.push(`Original codex path saved by setup no longer exists: ${configuredOriginal}`);
  }
  if (wrapperInstalled && !followsPath) notes.push("Codex wrapper pins installation paths. Run: ai-battery setup codex");
  if (followsPath && !resolvedOriginal) notes.push("Original codex was not found on PATH.");
  const restartNote = codexRestartNote();
  if (restartNote) notes.push(restartNote);

  const diagnostic = {
    providerEnabled,
    runtimeHome,
    sessionsPath,
    sessionsExists: fs.existsSync(sessionsPath),
    usageStatePath: codexAccountUsagePath(),
    activeCodex,
    activeIsWrapper,
    activeWrapperBackup,
    wrapperPath: configuredWrapper,
    wrapperInstalled,
    runnerPath,
    runnerExists,
    compositor,
    rowpty: rowptyInfo,
    statusLine,
    python3,
    originalCommand: configuredOriginal,
    originalExists,
    resolvedOriginalCommand: resolvedOriginal,
    pathOriginal: followsPath ? resolvedOriginal : findOriginalCodexCommand(codexInstallSkipPaths(config)),
    pathOnly: followsPath,
    followsPath,
    insideCodex: runningInsideCodex(),
    currentCodexWrapped: runningInsideAiBatteryCodexWrapper(),
    notes
  };
  diagnostic.terminalDisplay = codexTerminalDisplay(diagnostic, { layout: windowsLayout });
  return diagnostic;
}

function diagnoseClaudeStatusLine() {
  const settingsPath = homePath(".claude", "settings.json");
  const recovery = readConfig().claudeStatusLineBackup;
  const settings = readUserJsonObject(settingsPath, `Claude settings at ${settingsPath}`);
  if (!settings.ok) {
    return {
      settingsPath,
      configured: false,
      managed: false,
      backupAvailable: Boolean(recovery),
      error: settings.error
    };
  }
  const statusLine = settings.value.statusLine ?? null;
  const command = statusLine?.command ?? null;
  const managed = managedClaudeStatusLine(statusLine);
  const needsRefresh = process.platform === "win32"
    && managed
    && command.includes("--attach-hud");
  return {
    settingsPath,
    configured: Boolean(statusLine),
    managed,
    needsRefresh,
    backupAvailable: Boolean(recovery),
    originalKnown: recovery ? !recovery.legacyOriginalUnknown : null,
    command,
    error: null
  };
}

async function runDoctor() {
  const recoveryConfig = readConfig({ strict: true });
  const version = await checkPackageVersion();
  const claudeStatusLine = diagnoseClaudeStatusLine();
  const claudeReading = Boolean(readClaudeStatuslineCache());
  return {
    generatedAt: new Date().toISOString(),
    aiBattery: {
      script: fileURLToPath(import.meta.url),
      packageName: version.name,
      version: version.current,
      latestVersion: version.latest,
      updateAvailable: version.updateAvailable,
      updateCheck: {
        checked: version.checked,
        checkedAt: version.checkedAt,
        error: version.error
      },
      stateDir: stateDir(),
      configPath: configPath(),
      displayConfigPath: displayConfigPath(),
      recovery: {
        codexWrapper: Boolean(recoveryConfig.codexWrapper),
        codexStatusLine: Boolean(recoveryConfig.codexStatusLineBackup),
        claudeStatusLine: Boolean(recoveryConfig.claudeStatusLineBackup),
        antigravityStatusLine: Boolean(recoveryConfig.antigravityStatusLineBackup),
        claudeOriginalKnown: recoveryConfig.claudeStatusLineBackup
          ? !recoveryConfig.claudeStatusLineBackup.legacyOriginalUnknown
          : null
      }
    },
    ...((process.platform === "win32" || isWsl()) ? { split: diagnoseSharedBar() } : {}),
    codex: diagnoseCodex(),
    antigravity: {
      ...antigravity.diagnose(),
      accounts: accountService.diagnoseAccounts().antigravity
    },
    ...(process.platform !== "win32" ? { tmux: diagnoseTmux() } : {}),
    claude: {
      providerEnabled: providerVisible("claude"),
      cachePath: claudeCachePath(),
      statuslineCache: claudeReading,
      statusLine: claudeStatusLine,
      terminalDisplay: claudeTerminalDisplay(claudeStatusLine, claudeReading),
      notes: [
        !claudeStatusLine.configured ? "Claude statusLine is not configured. Run: ai-battery setup claude" : null,
        claudeStatusLine.configured && !claudeStatusLine.managed
          ? "Claude statusLine belongs to another tool. AI Battery will not replace it without --force."
          : null,
        claudeStatusLine.needsRefresh
          ? "Claude statusLine is managed by an older AI Battery setup. Run: ai-battery setup claude"
          : null,
        claudeStatusLine.error
      ].filter(Boolean)
    }
  };
}

function diagnoseTmux() {
  const confPath = tmuxConfPath();
  let configured = false;
  let error = null;
  try { const text = fs.readFileSync(confPath, "utf8"); configured = removeAiBatteryTmuxBlock(text) !== text; }
  catch (cause) { if (cause.code !== "ENOENT") error = cause.message; }
  return { available: Boolean(findCommand("tmux")), confPath, configured, insideTmux: Boolean(process.env.TMUX), error };
}

function windowsCscPath() {
  const windir = process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function rowptyVendorSourcePath() {
  return path.join(scriptDir(), "..", "vendor", "rowpty", "RowPty.cs");
}

function nodePtyConptyDir() {
  const arch = process.arch === "arm64" ? "win32-arm64" : "win32-x64";
  const dir = path.join(scriptDir(), "..", "node_modules", "node-pty", "prebuilds", arch, "conpty");
  return fs.existsSync(path.join(dir, "conpty.dll")) ? dir : null;
}

function replacePossiblyLockedFile(sourcePath, targetPath) {
  // A live rowpty session keeps its image and conpty.dll locked; renaming the
  // old file aside still works while the process runs.
  try {
    fs.copyFileSync(sourcePath, targetPath);
    return;
  } catch (error) {
    if (!["EBUSY", "EPERM", "EACCES", "ETXTBSY"].includes(error.code)) throw error;
  }
  let parked = `${targetPath}.old`;
  try {
    fs.unlinkSync(parked);
  } catch (error) {
    // A previous parked copy still locked by an older live session blocks its
    // name; park under a unique name instead.
    if (error.code !== "ENOENT") parked = `${targetPath}.old-${Date.now()}`;
  }
  fs.renameSync(targetPath, parked);
  fs.copyFileSync(sourcePath, targetPath);
}

function sweepParkedRowPtyFiles(binDir) {
  let entries;
  try {
    entries = fs.readdirSync(binDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (/^(rowpty\.exe|conpty\.dll|OpenConsole\.exe)\.old(-\d+)?$/i.test(entry)) {
      try {
        fs.unlinkSync(path.join(binDir, entry));
      } catch {
        // Still locked by a live session; the next setup run collects it.
      }
    }
  }
}

function installRowPtyHost() {
  if (process.platform !== "win32") {
    return { skipped: true, reason: "rowpty host is Windows-only" };
  }
  const sourcePath = rowptyVendorSourcePath();
  if (!fs.existsSync(sourcePath)) {
    return { skipped: true, reason: `vendored rowpty source not found: ${sourcePath}` };
  }
  const csc = windowsCscPath();
  if (!csc) {
    return { skipped: true, reason: ".NET Framework csc.exe not found under %WINDIR%\\Microsoft.NET" };
  }

  const binDir = path.join(dataDir(), "bin");
  const exePath = path.join(binDir, "rowpty.exe");
  const hashPath = path.join(binDir, "rowpty.src.sha256");
  const sourceHash = crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
  const installedHash = (() => {
    try {
      return fs.readFileSync(hashPath, "utf8").trim();
    } catch {
      return null;
    }
  })();

  sweepParkedRowPtyFiles(binDir);
  let compiled = false;
  if (!fs.existsSync(exePath) || installedHash !== sourceHash) {
    fs.mkdirSync(binDir, { recursive: true });
    const buildPath = path.join(binDir, `rowpty.build-${process.pid}.exe`);
    const result = spawnSync(csc, ["/nologo", "/optimize+", `/out:${buildPath}`, sourcePath], {
      encoding: "utf8",
      timeout: 120000,
      windowsHide: true
    });
    if (result.status !== 0) {
      try {
        fs.unlinkSync(buildPath);
      } catch {}
      const detail = `${result.stdout || ""}${result.stderr || ""}`.trim() || result.error?.message || `exit ${result.status}`;
      return { error: `csc.exe failed to compile rowpty: ${detail}` };
    }
    replacePossiblyLockedFile(buildPath, exePath);
    try {
      fs.unlinkSync(buildPath);
    } catch {}
    fs.writeFileSync(hashPath, `${sourceHash}\n`);
    compiled = true;
  }

  const conptyDir = nodePtyConptyDir();
  if (conptyDir) {
    for (const name of ["conpty.dll", "OpenConsole.exe"]) {
      const from = path.join(conptyDir, name);
      const to = path.join(binDir, name);
      const fromStat = safeStat(from);
      const toStat = safeStat(to);
      if (!toStat || toStat.size !== fromStat?.size) {
        replacePossiblyLockedFile(from, to);
      }
    }
  }

  return {
    ok: true,
    exePath,
    compiled,
    conpty: conptyDir
      ? "bundled Windows Terminal ConPTY (default; opt out with AI_BATTERY_ROWPTY_CONPTY=os)"
      : "OS built-in (bundled conpty.dll unavailable; Codex history rendering degrades)"
  };
}

function uninstallRowPtyHost() {
  if (process.platform !== "win32") return { skipped: true };
  const binDir = path.join(dataDir(), "bin");
  try {
    if (fs.lstatSync(binDir).isSymbolicLink()) throw new Error(`Refusing to clean a symlinked runtime directory: ${binDir}`);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  sweepParkedRowPtyFiles(binDir);
  const removed = [];
  const errors = [];
  for (const name of ["rowpty.exe", "conpty.dll", "OpenConsole.exe", "rowpty.src.sha256"]) {
    const target = path.join(binDir, name);
    try {
      fs.unlinkSync(target);
      removed.push(name);
    } catch (error) { if (error.code !== "ENOENT") errors.push({ path: target, error: error.message }); }
  }
  return { removed, errors };
}

function setupTargets(targets) {
  const requested = targets.length ? targets.map(normalizeTarget) : ["all"];
  const selected = new Set();
  for (const target of requested) {
    if (target === "all") {
      // Prepare native split integration where reachable. tmux remains opt-in.
      PROVIDERS.forEach((provider) => selected.add(provider));
      if (process.platform === "win32" || isWslWtContext()) selected.add("split");
    } else if (PROVIDERS.includes(target) || ["tmux", "split"].includes(target)) {
      selected.add(target);
    } else {
      throw new Error("target must be one of: codex, claude, gemini, tmux, split, all");
    }
  }
  return [...selected];
}

function runSetup(args) {
  if (args.providerOrder || args.barPosition) {
    const updatedDisplay = updateDisplayConfig({
      ...(args.providerOrder ? { providerOrder: args.providerOrder } : {}),
      ...(args.barPosition ? { barPosition: args.barPosition } : {})
    });
    if (args.barPosition && updatedDisplay.barPosition !== "off" && !updatedDisplay.splitBarPosition && (process.platform === "win32" || isWsl())) {
      updateWtFragmentPosition({ position: updatedDisplay.barPosition, sidebarWidth: updatedDisplay.sidebarWidth });
    }
  }
  const targets = setupTargets(args.targets);
  const previous = readConfig({ strict: true });
  let tmuxRefreshPath = null;
  if ((!args.targets.length || args.targets.includes("all")) && process.platform !== "win32") {
    const confPath = tmuxConfPath();
    const recorded = Object.entries(previous.integrationFiles || {}).filter(([, record]) => record.block?.includes("# >>> ai-battery tmux >>>"));
    let configured = false;
    try { const text = fs.readFileSync(confPath, "utf8"); configured = removeAiBatteryTmuxBlock(text) !== text; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if ((recorded.length || configured) && !targets.includes("tmux")) {
      targets.push("tmux");
      tmuxRefreshPath = configured || process.env.AI_BATTERY_TMUX_CONF ? confPath : recorded[0][0];
    }
  }
  const results = {};
  if (targets.includes("claude")) {
    const statusLine = installClaudeStatusline(args);
    results.claude = statusLine;
  }
  if (targets.includes("antigravity")) {
    const statusLine = antigravity.install(args);
    results.antigravity = statusLine;
  }
  if (targets.includes("claude") || targets.includes("antigravity")) {
    ensureCliPositionWrappers(targets, { updateShellPath: true });
  }
  if (targets.includes("tmux")) {
    results.tmux = installTmuxStatus(tmuxRefreshPath ? { confPath: tmuxRefreshPath } : {});
  }
  let paneContextHelper = null;
  if ((process.platform === "win32" || isWsl()) && targets.some(target => target === "split" || PROVIDERS.includes(target))) {
    paneContextHelper = preparePaneContextHelper();
  }
  if (targets.includes("split")) {
    if (process.platform === "win32") {
      const backendOverride = String(process.env.AI_BATTERY_SPLIT_BACKEND || "").trim().toLowerCase();
      const splitPosition = readConfiguredSplitBarPosition();
      const usesWtPane = backendOverride !== "in-terminal";
      const fragment = installWtFragment({
        cliPath: path.join(scriptDir(), "ai-battery.js"),
        position: splitPosition,
        sidebarWidth: readDisplayConfig().sidebarWidth,
        bindAutoTrigger: usesWtPane
      });
      const helper = paneContextHelper || preparePaneContextHelper();
      results.split = (fragment.ok || !usesWtPane) ? {
        ...fragment,
        ok: usesWtPane ? fragment.ok : helper.ready,
        backend: usesWtPane ? "wt-pane" : "in-terminal",
        triggerConfigured: Boolean(fragment.autoAttach),
        helperReady: helper.ready,
        helperBuilt: helper.built,
        helperPath: helper.path,
        helperError: helper.ready ? null : helper.reason,
        autoAttach: Boolean(helper.ready && (!usesWtPane || fragment.autoAttach)),
        autoAttachNote: (usesWtPane && fragment.autoAttachNote) || (helper.ready ? null : helper.reason)
      } : fragment;
    } else {
      if (isWsl()) {
        const helper = paneContextHelper || preparePaneContextHelper();
        const backendOverride = String(process.env.AI_BATTERY_SPLIT_BACKEND || "").trim().toLowerCase();
        const usesWtPane = backendOverride !== "in-terminal";
        const fragment = diagnoseWtFragment();
        results.split = {
          ok: helper.ready,
          backend: usesWtPane ? "wt-pane" : "in-terminal",
          triggerConfigured: Boolean(fragment.autoAttach),
          helperReady: helper.ready,
          helperBuilt: helper.built,
          helperPath: helper.path,
          helperError: helper.ready ? null : helper.reason,
          autoAttach: Boolean(helper.ready && (!usesWtPane || fragment.autoAttach)),
          autoAttachNote: (usesWtPane && !fragment.autoAttach ? "Run Windows setup once to install the Windows Terminal bar fragment and shortcut." : null),
          ...(helper.ready ? {} : { reason: helper.reason })
        };
      } else {
        results.split = { ok: true, skipped: true, reason: "Run ai-battery setup split from Windows PowerShell." };
      }
    }
  }
  if (targets.includes("codex")) {
    const wrapCodex = args.wrapCodex;
    const statusLine = args.configureCodexStatusLine ? installCodexStatusLine(args) : null;
    if (wrapCodex) {
      const prerequisite = !codexRunnerExists() ? "AI Battery runner is missing. Reinstall: npm install -g ai-battery@latest"
        : process.platform !== "win32" && !findCommand("python3") ? "Python 3 is required for the Codex terminal row. Install Python 3, then run ai-battery setup codex." : null;
      results.codex = prerequisite ? { ok: false, skipped: true, reason: prerequisite, statusLine }
        : { ...installCodexWrapper(args), statusLine };
    } else {
      results.codex = {
        ok: true,
        wrapperSetupSkipped: true,
        reason: "Codex wrapper setup skipped (--no-wrap-codex). Existing integrations are preserved; remove them with ai-battery reset codex.",
        statusLine
      };
    }
    results.codex.providerEnabled = providerVisible("codex");
    if (process.platform === "win32" && wrapCodex) {
      results.codex.rowpty = windowsSetupNeedsRowPty()
        ? installRowPtyHost()
        : {
          ok: true,
          skipped: true,
          reason: "Not required by the default PTY compositor; set AI_BATTERY_WIN_LAYOUT=tui and run setup codex to install it"
        };
    }
  }
  return results;
}

function setupResultFailed(result) {
  return Boolean(
    result.claude?.error
      || result.antigravity?.error
      || result.claude?.launcher?.error
      || (result.claude?.launcher && result.claude.launcher.ok === false)
      || (result.codex && result.codex.ok === false)
      || result.codex?.path?.ok === false
      || result.codex?.path?.error
      || result.codex?.statusLine?.error
      || result.codex?.rowpty?.error
      || (result.codex?.rowpty && result.codex.rowpty.ok === false)
      || (result.split && result.split.ok === false)
      || (result.tmux && result.tmux.ok === false && !result.tmux.skipped)
  );
}

function runHud(args) {
  const hudPath = path.join(scriptDir(), "ai-battery-hud.js");
  return spawnSync(process.execPath, [hudPath, ...args.rest], {
    stdio: "inherit",
    windowsHide: true
  });
}

function desktopHudSupported() {
  return ["darwin", "win32", "linux"].includes(process.platform);
}

function childResult(result) {
  return {
    ok: !result.error && result.status === 0,
    status: result.status ?? null,
    error: result.error?.message ?? null,
    stdout: (result.stdout || "").trim(),
    stderr: (result.stderr || "").trim()
  };
}

function runHudCommand(args) {
  const hudPath = path.join(scriptDir(), "ai-battery-hud.js");
  return childResult(spawnSync(process.execPath, [hudPath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
    windowsHide: true
  }));
}

function uninstallHud() {
  if (!desktopHudSupported()) {
    return {
      changed: false,
      skipped: true,
      reason: "Desktop HUD is not supported on this platform"
    };
  }

  const stop = runHudCommand(["stop"]);
  const autostart = runHudCommand(["autostart", "off"]);
  const gnome = process.platform === "linux" && !isWsl() ? runHudCommand(["--remove-gnome"]) : null;
  return {
    changed: autostart.ok || stop.ok,
    autostart,
    stop,
    ...(gnome ? { gnome } : {})
  };
}

function runTeardown(args) {
  const targets = teardownTargets(args.targets);
  const results = {};

  const runStep = (name, action) => {
    try {
      results[name] = action();
    } catch (error) {
      results[name] = {
        changed: false,
        error: error.message
      };
    }
  };

  let removedWinCliWrappers = false;
  if (targets.includes("claude")) {
    runStep("claude", () => {
      const removed = uninstallCliPositionWrappers({ names: ["claude"], homeDir: userHome(), platform: process.platform, windowsDir: process.platform === "win32" ? defaultCodexShimDir() : null, env: process.env });
      if (process.platform === "win32" && removed.removed?.length) removedWinCliWrappers = true;
      return uninstallClaudeStatusline({ strict: false });
    });
  }
  if (targets.includes("antigravity")) {
    runStep("antigravity", () => {
      const removed = uninstallCliPositionWrappers({ names: ["agy"], homeDir: userHome(), platform: process.platform, windowsDir: process.platform === "win32" ? defaultCodexShimDir() : null, env: process.env });
      if (process.platform === "win32" && removed.removed?.length) removedWinCliWrappers = true;
      return antigravity.uninstall();
    });
  }
  const fullReset = !args.targets.length || args.targets.includes("all");
  const purgeAccounts = Boolean(args.force);
  if (fullReset) {
    runStep("accounts", () => accountService.resetAccounts({ purgeVault: purgeAccounts, finalizeActiveLogin: purgeAccounts }));
  }
  if (targets.includes("codex")) {
    runStep("codex", () => uninstallCodexWrapper({
      extraWindowsOwnedShimDirs: removedWinCliWrappers ? [defaultCodexShimDir()] : []
    }));
  } else if (targets.includes("claude") || targets.includes("antigravity")) {
    try {
      const cfg = readConfig({ strict: true });
      const cliDir = process.platform === "win32" ? defaultCodexShimDir() : posixCliWrapperDir(userHome());
      const anyWrapperLeft = ["claude", "agy"].some(name => fs.existsSync(path.join(cliDir, process.platform === "win32" ? `${name}.cmd` : name)));
      if (!cfg.codexWrapper && !anyWrapperLeft) {
        removeShellPathBlocks([], { windowsOwnedShimDirs: process.platform === "win32" ? [defaultCodexShimDir()] : [] });
      }
    } catch { /* Best-effort PATH cleanup when no codex wrapper exists. */ }
  }
  if (targets.includes("tmux")) {
    runStep("tmux", uninstallTmuxStatus);
  }
  if (targets.includes("split")) {
    if (process.platform === "win32") runStep("split", removeWtFragment);
    else if (args.targets.includes("split")) results.split = { changed: false, skipped: true, reason: "Run ai-battery reset split from Windows PowerShell." };
  }
  if (targets.includes("hud")) {
    runStep("hud", uninstallHud);
  }
  if (targets.includes("codex")) runStep("rowpty", uninstallRowPtyHost);
  if (fullReset && !teardownResultFailed({ results })) {
    const pending = Object.keys(readConfig({ strict: true }).integrationFiles || {});
    if (pending.length) {
      results.recovery = { error: "Unrestored integration files remain; kept recovery metadata", paths: pending };
      return { targets, fullReset, results };
    }
    const roots = [stateDir(), dataDir(), path.join(os.tmpdir(), "ai-battery")];
    if (process.platform === "win32" && process.env.LOCALAPPDATA
      && !process.env.AI_BATTERY_DATA_DIR && !process.env.AI_BATTERY_STATE_DIR && !process.env.CLAUDEX_BATTERY_STATE_DIR) {
      roots.push(path.join(process.env.LOCALAPPDATA, "ai-battery"));
    }
    results.artifacts = cleanupBatteryArtifacts({
      roots,
      home: userHome(),
      protectedRoots: [codexRuntimeHome(), homePath(".claude"), homePath(".gemini"), path.resolve(scriptDir(), "..")]
    });
  }
  return {
    targets,
    fullReset,
    results
  };
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function listJsonlFiles(root, maxFiles = DEFAULT_MAX_FILES) {
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stat = safeStat(fullPath);
        if (stat) {
          files.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      }
    }
  }

  walk(root);
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

function readTail(filePath, bytes = DEFAULT_TAIL_BYTES) {
  const stat = safeStat(filePath);
  if (!stat) return "";

  const length = Math.min(bytes, stat.size);
  const start = Math.max(0, stat.size - length);
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readHead(filePath, bytes = 32 * 1024) {
  const stat = safeStat(filePath);
  if (!stat) return "";

  const length = Math.min(bytes, stat.size);
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function latestMatchingJsonLine(files, predicate, acceptParsed = null, newestTimestamp = false) {
  let fallback = null;
  let newest = null;
  let newestMs = 0;

  for (const file of files) {
    // Files are sorted by mtimeMs desc; once we have a newer event than this
    // file's last modification time (minus a small clock-skew margin), older
    // files cannot contain a newer event.
    if (newestTimestamp && newest && Number.isFinite(file.mtimeMs) && file.mtimeMs < newestMs - 5000) {
      break;
    }
    const text = readTail(file.path);
    const lines = text.split("\n");

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !predicate(line)) continue;

      try {
        const json = JSON.parse(line);
        if (acceptParsed && !acceptParsed(json)) continue;
        const result = { json, file: file.path };
        if (!newestTimestamp) return result;
        const ts = Date.parse(json.timestamp || "") || 0;
        if (!newest || ts > newestMs) {
          newest = result;
          newestMs = ts;
        }
        break;
      } catch {
        fallback = fallback || { error: "Found a matching line but could not parse it", file: file.path };
      }
    }
  }

  return newest || fallback;
}

function codexSessionMeta(filePath) {
  const text = readHead(filePath);
  const firstLine = text.split("\n").find((line) => line.includes("\"session_meta\""));
  if (!firstLine) return null;
  try {
    const json = JSON.parse(firstLine);
    return json.type === "session_meta" ? json.payload ?? null : null;
  } catch {
    return null;
  }
}

function codexUsageLooksBackground(meta) {
  if (!meta) return false;
  const text = [
    meta.originator,
    meta.source,
    meta.client?.name,
    meta.clientInfo?.name,
    meta.client_info?.name
  ].filter(Boolean).join(" ").toLowerCase();
  if (!text) return false;
  if (text.includes("codex-tui") || /\bcli\b/.test(text)) return false;
  return (
    text.includes("remote")
    || text.includes("mobile")
    || text.includes("desktop")
    || text.includes("codex app")
    || text.includes("codex_app")
    || text.includes("vscode")
    || text.includes("vs code")
  );
}

function sameOrNestedPath(a, b) {
  if (!a || !b) return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  return left === right || left.startsWith(`${right}${path.sep}`) || right.startsWith(`${left}${path.sep}`);
}

function prioritizeCodexSessionFiles(files) {
  const threadId = process.env.CODEX_THREAD_ID;
  const cwd = (runningInsideAiBatteryCodexWrapper() || runningInsideCodex()) ? process.cwd() : null;
  if (!threadId && !cwd) return files;
  const metaCache = new Map();
  const metaFor = (file) => {
    if (!metaCache.has(file.path)) metaCache.set(file.path, codexSessionMeta(file.path));
    return metaCache.get(file.path);
  };

  return [...files].sort((a, b) => {
    const aThread = threadId && a.path.includes(threadId) ? 1 : 0;
    const bThread = threadId && b.path.includes(threadId) ? 1 : 0;
    if (aThread !== bThread) return bThread - aThread;

    const aCwd = cwd && sameOrNestedPath(metaFor(a)?.cwd, cwd) ? 1 : 0;
    const bCwd = cwd && sameOrNestedPath(metaFor(b)?.cwd, cwd) ? 1 : 0;
    if (aCwd !== bCwd) return bCwd - aCwd;

    return b.mtimeMs - a.mtimeMs;
  });
}

function atomicWriteTarget(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) return fs.realpathSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) {
        throw new Error(`Refusing to replace dangling symlink: ${filePath}`);
      }
    } catch (linkError) {
      if (linkError?.code !== "ENOENT") throw linkError;
    }
  }
  return filePath;
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  const targetPath = atomicWriteTarget(filePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
    atomicRename(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

function writeTextAtomic(filePath, text, mode = 0o600) {
  const targetPath = atomicWriteTarget(filePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tempPath, text, { mode });
    atomicRename(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function teardownResultFailed(result) {
  return Object.values(result.results || {}).some((item) => Boolean(
    item?.error
    || item?.ok === false
    || item?.errors?.length
    || item?.retained === true
    || item?.retainedConfig
    || item?.retainedBackup
    || item?.skippedWrappers?.length
    || item?.statusLine?.error
    || item?.statusLine?.skipped
    || (item?.autostart && !item.autostart.ok)
    || (item?.stop && !item.stop.ok)
    || (item?.gnome && !item.gnome.ok)
  ));
}

function windowsSetupNeedsRowPty() {
  const explicit = String(process.env.AI_BATTERY_INSTALL_ROWPTY || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(explicit)) return true;
  const layout = String(
    process.env.AI_BATTERY_WIN_LAYOUT
      || process.env.CLAUDEX_BATTERY_WIN_LAYOUT
      || process.env.AI_BATTERY_LAYOUT
      || "fullscreen"
  ).trim().toLowerCase();
  return layout === "tui" || layout === "reserve";
}

function readUserJsonObject(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, exists: false, value: {}, text: null, mode: null };
    return { ok: false, exists: true, error: `Could not read ${label}: ${error.message}` };
  }

  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, exists: true, error: `${label} must contain a JSON object` };
    }
    return {
      ok: true,
      exists: true,
      value,
      text,
      mode: (safeStat(filePath)?.mode ?? 0o600) & 0o777
    };
  } catch (error) {
    return { ok: false, exists: true, error: `Could not parse ${label}; the file was left untouched: ${error.message}` };
  }
}

const SCAN_CACHE_VERSION = 2;
const CODEX_ACCOUNT_USAGE_VERSION = 1;

function scanCacheSeconds(defaultSeconds) {
  const raw = Number(process.env.AI_BATTERY_SCAN_CACHE_SECONDS);
  if (Number.isFinite(raw)) return clamp(raw, 0, 60);
  return defaultSeconds;
}

function scanCachePath(name) {
  return path.join(stateDir(), `${name}-scan-cache.json`);
}

function readScanCache(name, maxAgeSeconds) {
  if (maxAgeSeconds <= 0) return null;
  const cached = readJson(scanCachePath(name));
  if (!cached || cached.version !== SCAN_CACHE_VERSION) return null;
  const age = cacheAgeSeconds(cached.capturedAt);
  if (age === null || age > maxAgeSeconds) return null;
  return cached;
}

function writeScanCache(name, value, metadata = {}) {
  try {
    writeJsonAtomic(scanCachePath(name), {
      version: SCAN_CACHE_VERSION,
      ...metadata,
      capturedAt: new Date().toISOString(),
      value: value ?? null
    });
  } catch {
    // Scan caching is best-effort; every reader can rebuild from source logs.
  }
}

let wslActivityMemo = null;
let wslActivityWriteMemo = null;

function wslActivityPath() {
  return path.join(sharedStateDir(), "wsl-activity.json");
}

function readWslActivity() {
  const now = Date.now();
  if (wslActivityMemo && now - wslActivityMemo.at < 1000) {
    return wslActivityMemo.value;
  }
  const value = readJson(wslActivityPath());
  wslActivityMemo = { at: now, value: value && typeof value === "object" ? value : null };
  return wslActivityMemo.value;
}

function recordWslActivity(provider = null) {
  if (!isWsl()) return;
  const target = wslActivityPath();
  // Only bridge when a cross-OS shared directory is configured/resolved.
  if (path.dirname(target) === stateDir()) return;
  const now = Date.now();
  const distro = String(process.env.WSL_DISTRO_NAME || "").trim();
  const codexHome = codexRuntimeHome();
  const prev = wslActivityWriteMemo || readJson(target) || {};
  const prevProviders = prev.providers && typeof prev.providers === "object" ? prev.providers : {};
  const metaChanged = (distro && prev.distro !== distro) || (codexHome && prev.codexHome !== codexHome);
  const prevProviderTs = provider ? Number(prevProviders[provider]) || 0 : 0;
  const providerStale = Boolean(provider && (now - prevProviderTs >= 5000 || prevProviderTs > now));
  if (!metaChanged && !providerStale) return;
  // Privacy-safe metadata only: distro, codexHome path, and provider heartbeats.
  const next = {
    version: 1,
    ...(distro ? { distro } : (prev.distro ? { distro: prev.distro } : {})),
    ...(codexHome ? { codexHome } : (prev.codexHome ? { codexHome: prev.codexHome } : {})),
    updatedAt: new Date(now).toISOString(),
    providers: {
      ...prevProviders,
      ...(provider ? { [provider]: now } : {})
    }
  };
  try {
    writeJsonAtomic(target, next);
    wslActivityWriteMemo = next;
    wslActivityMemo = { at: now, value: next };
  } catch {
    // Best-effort cross-OS activity sync.
  }
}

const {
  codexBackgroundReadyInProcesses,
  commandMatchesProvider,
  isProviderRunning,
  isWslHostRunningInCommands,
  isWslProbeBackedOff,
  parseTtyProcessListOutput,
  providerRunningInProcesses,
  scanProcessCommands,
  shellArg
} = createProcessScanner({
  isWsl,
  readJson,
  readScanCache,
  scanCachePath,
  scanCacheSeconds,
  writeScanCache,
  readWslActivity
});
const accountService = createAccountService({
  homePath, stateDir, usageStateDir: codexUsageStateDir, dataDir, platform: process.platform, env: process.env
});
const antigravity = createAntigravityIntegration({
  homePath, stateDir, usageStateDir: codexUsageStateDir, readJson, readUserJsonObject, readConfig, writeConfig,
  writeJsonAtomic, samePath, shellArg, scriptDir, isProviderRunning, providerVisible,
  getActiveAccountId: () => accountService.getActiveAccountId(),
  getActiveAccountContext: () => accountService.getActiveAccountContext(),
  onQuotaCaptured: (snapshot, rawInput) => accountService.recordActiveStatuslineQuota(snapshot, rawInput)
});

function readStdin() {
  return new Promise((resolve, reject) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      input += chunk;
    });
    process.stdin.on("end", () => resolve(input));
    process.stdin.on("error", reject);
  });
}

function claudeLimitFromStatusline(limit, windowMinutes) {
  if (!limit) return null;
  const usedPercentage = firstPercentValue(limit, [
    "used_percentage",
    "usedPercent",
    "percent_used",
    "percentUsed",
    "utilization"
  ]);
  const remainingPercentage = firstPercentValue(limit, [
    "remaining_percentage",
    "remainingPercent",
    "remaining_percent",
    "percent_remaining",
    "percentRemaining"
  ]);
  const resetsAt = resetEpochSeconds(limit.resets_at ?? limit.resetsAt ?? limit.reset_at ?? limit.resetAt);
  const hasUsedPercentage = Number.isFinite(usedPercentage);
  const hasRemainingPercentage = Number.isFinite(remainingPercentage);
  const hasReset = Number.isFinite(resetsAt);
  if (!hasUsedPercentage && !hasRemainingPercentage && !hasReset) return null;
  return {
    ...limit,
    used_percentage: hasUsedPercentage ? usedPercentage : null,
    remaining_percentage: hasRemainingPercentage ? remainingPercentage : null,
    resets_at: hasReset ? resetsAt : null,
    window_minutes: limit.window_minutes ?? limit.windowMinutes ?? windowMinutes
  };
}

function normalizeClaudeCachedLimit(limit, options = {}) {
  if (!limit) return null;
  return normalizeLimit(limit, {
    usedKey: ["used_percentage", "usedPercent", "percent_used", "percentUsed", "utilization"],
    remainingKey: ["remaining_percentage", "remainingPercent", "remaining_percent", "percent_remaining", "percentRemaining"],
    windowMinutes: limit.window_minutes ?? limit.windowMinutes ?? null,
    ...options
  });
}

function isPlausibleResetEpoch(epochSec, windowMinutes = 10080) {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return false;
  const maxFutureSec = (Date.now() / 1000) + Math.max((Number(windowMinutes) || 10080) * 60, 7 * 86400) + (7 * 86400);
  return epochSec <= maxFutureSec;
}

function claudeCanonicalLimit(candidate, previous) {
  if (!candidate) return previous ?? null;
  if (!previous) return candidate;

  const candidateNorm = normalizeClaudeCachedLimit(candidate);
  const previousNorm = normalizeClaudeCachedLimit(previous);
  if (!candidateNorm) return previous;
  if (!previousNorm) return candidate;

  const winMin = candidateNorm.windowMinutes ?? previousNorm.windowMinutes ?? 10080;
  const candidateReset = resetEpochSeconds(candidate.resets_at ?? candidate.resetsAt ?? candidate.reset_at ?? candidate.resetAt);
  const previousReset = resetEpochSeconds(previous.resets_at ?? previous.resetsAt ?? previous.reset_at ?? previous.resetAt);
  const candidatePlausible = isPlausibleResetEpoch(candidateReset, winMin);
  const previousPlausible = isPlausibleResetEpoch(previousReset, winMin);
  if (candidatePlausible && !previousPlausible) return candidate;
  if (!candidatePlausible && previousPlausible) return previous;
  const nowSec = Date.now() / 1000;
  const candidateExpired = candidateReset > 0 && candidateReset <= nowSec;
  const previousExpired = previousReset > 0 && previousReset <= nowSec;
  if (previousExpired && !candidateExpired) return candidate;
  if (!previousExpired && candidateExpired) return previous;
  if (candidatePlausible && previousPlausible && Math.abs(candidateReset - previousReset) > 60) {
    const candidateUnused = candidateNorm.remainingPercent === 100 || candidateNorm.usedPercent === 0;
    const previousUnused = previousNorm.remainingPercent === 100 || previousNorm.usedPercent === 0;
    if (previousUnused && !candidateUnused) return candidate;
    if (!previousUnused && candidateUnused) return previous;
    return candidateReset > previousReset ? candidate : previous;
  }

  if (Number.isFinite(candidateNorm.usedPercent) && Number.isFinite(previousNorm.usedPercent)) {
    return candidateNorm.usedPercent >= previousNorm.usedPercent ? candidate : previous;
  }

  if (Number.isFinite(candidateNorm.remainingPercent) && Number.isFinite(previousNorm.remainingPercent)) {
    return candidateNorm.remainingPercent <= previousNorm.remainingPercent ? candidate : previous;
  }

  return candidate;
}

function claudeCanonicalStatuslineSnapshot(snapshot, previous) {
  if (!previous || previous.provider !== "claude" || previous.sourceType !== "statusline") return snapshot;
  return {
    ...snapshot,
    rateLimits: {
      fiveHour: claudeCanonicalLimit(snapshot.rateLimits?.fiveHour, previous.rateLimits?.fiveHour),
      sevenDay: claudeCanonicalLimit(snapshot.rateLimits?.sevenDay, previous.rateLimits?.sevenDay)
    }
  };
}

function claudeRateLimitsFromStatusline(input) {
  const rateLimits = input.rate_limits ?? input.rateLimits ?? input.limits ?? {};
  const fiveHour = rateLimits.five_hour
    ?? rateLimits.fiveHour
    ?? rateLimits.five_hour_limit
    ?? rateLimits.fiveHourLimit
    ?? rateLimits.session
    ?? rateLimits.session_limit
    ?? rateLimits.sessionLimit
    ?? rateLimits.primary
    ?? null;
  const sevenDay = rateLimits.seven_day
    ?? rateLimits.sevenDay
    ?? rateLimits.seven_day_limit
    ?? rateLimits.sevenDayLimit
    ?? rateLimits.weekly
    ?? rateLimits.weekly_limit
    ?? rateLimits.weeklyLimit
    ?? rateLimits.weekly_scoped
    ?? rateLimits.weeklyScoped
    ?? rateLimits.secondary
    ?? null;
  return { fiveHour, sevenDay, raw: rateLimits };
}

function normalizeClaudeContextWindow(context) {
  if (!context) return null;

  const usedPercentage = firstPercentValue(context, ["used_percentage", "usedPercentage", "percent_used", "percentUsed"]);
  let remainingPercentage = firstPercentValue(context, [
    "remaining_percentage",
    "remainingPercentage",
    "percent_remaining",
    "percentRemaining"
  ]);
  const currentUsage = context.current_usage ?? context.currentUsage ?? null;
  const contextWindowSize = firstFiniteValue(context, ["context_window_size", "contextWindowSize", "size", "max_tokens", "maxTokens"]);
  const totalInputTokens = firstFiniteValue(context, ["total_input_tokens", "totalInputTokens"])
    ?? usageInputTokens(currentUsage)
    ?? firstFiniteValue(context, ["input_tokens", "inputTokens"]);
  const totalOutputTokens = firstFiniteValue(context, ["total_output_tokens", "totalOutputTokens", "output_tokens", "outputTokens"])
    ?? firstFiniteValue(currentUsage, ["output_tokens", "outputTokens"]);
  const totalTokens = firstFiniteValue(context, ["total_tokens", "totalTokens"])
    ?? ((Number.isFinite(totalInputTokens) || Number.isFinite(totalOutputTokens))
      ? (Number(totalInputTokens) || 0) + (Number(totalOutputTokens) || 0)
      : null);

  if (!Number.isFinite(remainingPercentage) && Number.isFinite(usedPercentage)) {
    remainingPercentage = 100 - usedPercentage;
  }
  if (!Number.isFinite(remainingPercentage) && Number.isFinite(contextWindowSize) && Number.isFinite(totalTokens) && contextWindowSize > 0) {
    remainingPercentage = 100 - ((totalTokens / contextWindowSize) * 100);
  }

  return {
    usedPercentage: Number.isFinite(usedPercentage)
      ? clamp(Math.round(usedPercentage), 0, 100)
      : (Number.isFinite(remainingPercentage) ? clamp(100 - Math.round(remainingPercentage), 0, 100) : null),
    remainingPercentage: Number.isFinite(remainingPercentage) ? clamp(Math.round(remainingPercentage), 0, 100) : null,
    contextWindowSize: contextWindowSize ?? null,
    totalInputTokens: totalInputTokens ?? null,
    totalOutputTokens: totalOutputTokens ?? null
  };
}

function claudeContextWindowFromStatusline(input) {
  const context = input.context_window
    ?? input.contextWindow
    ?? input.context
    ?? input.context_window_info
    ?? (input.context_window_size || input.contextWindowSize ? input : null)
    ?? null;
  return normalizeClaudeContextWindow(context);
}

function claudeTranscriptSessionKind(transcriptPath) {
  if (!transcriptPath) return null;
  const text = readTail(transcriptPath, 256 * 1024);
  if (!text) return null;

  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes("\"sessionKind\"")) continue;
    try {
      const json = JSON.parse(line);
      if (typeof json.sessionKind === "string") return json.sessionKind;
    } catch {
      // Keep scanning older lines.
    }
  }
  return null;
}

function claudeStatuslineSessionKind(inputOrCache) {
  return inputOrCache?.sessionKind
    ?? inputOrCache?.session_kind
    ?? claudeTranscriptSessionKind(inputOrCache?.transcriptPath ?? inputOrCache?.transcript_path);
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join(" ");
}

function claudeLimitWindowFromText(text) {
  const lower = text.toLowerCase();
  if (lower.includes("session limit")) return "fiveHour";
  if (
    lower.includes("weekly limit")
    || lower.includes("fable 5 limit")
    || lower.includes("opus limit")
    || lower.includes("sonnet limit")
  ) {
    return "sevenDay";
  }
  return null;
}

function claudeRateLimitHitFromJson(json, filePath) {
  const text = messageText(json.message);
  const isRateLimit = json?.apiErrorStatus === 429
    || json?.error === "rate_limit"
    || text.includes("You've hit your")
    || text.includes("You've reached your");
  if (!isRateLimit) return null;

  const window = claudeLimitWindowFromText(text);
  if (!window) return null;

  return {
    window,
    timestamp: json.timestamp ?? null,
    source: filePath,
    message: text
  };
}

function scanClaudeRateLimitHit() {
  const files = listJsonlFiles(homePath(".claude", "projects"), CLAUDE_LIMIT_HIT_MAX_FILES);
  // A hit only matters while its 5h/7d window can still be active, so files
  // untouched for longer than the longest window cannot change the result.
  const oldestUsefulMtimeMs = Date.now() - (8 * 24 * 60 * 60 * 1000);
  let fallback = null;

  for (const file of files) {
    if (file.mtimeMs < oldestUsefulMtimeMs) break;
    const text = readTail(file.path, CLAUDE_LIMIT_HIT_TAIL_BYTES);
    const lines = text.split("\n");

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (
        !line
        || (
          !line.includes("\"rate_limit\"")
          && !(line.includes("\"apiErrorStatus\"") && line.includes("429"))
          && !line.includes("You've hit your")
          && !line.includes("You've reached your")
        )
      ) {
        continue;
      }

      try {
        const hit = claudeRateLimitHitFromJson(JSON.parse(line), file.path);
        if (hit) return hit;
      } catch {
        fallback = fallback || {
          error: "Found a Claude rate-limit line but could not parse it",
          source: file.path
        };
      }
    }
  }

  return fallback;
}

let claudeRateLimitHitMemo = null;

function sharedClaudeRateLimitHitPath() {
  return path.join(sharedStateDir(), "claude-rate-limit-hit.json");
}

function latestClaudeRateLimitHit() {
  if (claudeRateLimitHitMemo && Date.now() - claudeRateLimitHitMemo.at < 5000) {
    return claudeRateLimitHitMemo.value;
  }

  const cached = readScanCache("claude-rate-limit-hit", scanCacheSeconds(30));
  let value = cached ? cached.value ?? null : scanClaudeRateLimitHit();
  if (!cached) {
    writeScanCache("claude-rate-limit-hit", value);
    if (value?.timestamp) {
      publishNewest(sharedClaudeRateLimitHitPath(), value, {
        read: readJson,
        write: writeJsonAtomic,
        timestamp: item => item?.timestamp
      });
    }
  }
  const sharedHit = readJson(sharedClaudeRateLimitHitPath());
  if (sharedHit?.timestamp && (!value?.timestamp || (Date.parse(sharedHit.timestamp) || 0) > (Date.parse(value.timestamp) || 0))) {
    value = sharedHit;
  }
  claudeRateLimitHitMemo = { at: Date.now(), value };
  return value;
}

function applyClaudeRateLimitHit(limit, hit, window) {
  if (!limit || !hit || hit.window !== window || !hit.timestamp) return limit;

  const hitMillis = Date.parse(hit.timestamp);
  const resetMillis = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN;
  if (Number.isNaN(hitMillis) || Number.isNaN(resetMillis)) return limit;
  if (resetMillis <= Date.now()) return limit;

  const windowMinutes = limit.windowMinutes ?? (window === "fiveHour" ? 300 : 10080);
  const windowStartMillis = resetMillis - (windowMinutes * 60 * 1000);
  if (hitMillis < windowStartMillis || hitMillis > resetMillis) return limit;

  return {
    ...limit,
    usedPercent: 100,
    remainingPercent: 0,
    limitReached: true,
    reachedAt: hit.timestamp,
    reachedSource: hit.source,
    reachedMessage: hit.message
  };
}

function captureClaudeStatusline(input) {
  const rateLimits = claudeRateLimitsFromStatusline(input);
  const sessionId = input.session_id ?? input.sessionId ?? null;
  const globalPath = claudeCachePath();
  const previousSession = sessionId ? readJson(claudeSessionCachePath(sessionId)) : null;
  const sessionKind = claudeStatuslineSessionKind(input);
  const contextWindow = claudeContextWindowFromStatusline(input);
  const baseSnapshot = {
    version: 1,
    provider: "claude",
    sourceType: "statusline",
    capturedAt: new Date().toISOString(),
    sessionId,
    promptId: input.prompt_id ?? input.promptId ?? null,
    transcriptPath: input.transcript_path ?? input.transcriptPath ?? null,
    sessionKind,
    claudeVersion: input.version ?? null,
    workspace: {
      currentDir: input.workspace?.current_dir ?? input.workspace?.currentDir ?? null,
      projectDir: input.workspace?.project_dir ?? input.workspace?.projectDir ?? null
    },
    model: {
      id: typeof input.model === "string" ? input.model : input.model?.id ?? null,
      displayName: typeof input.model === "string" ? input.model : input.model?.display_name ?? input.model?.displayName ?? null
    },
    rateLimits: {
      fiveHour: claudeLimitFromStatusline(rateLimits.fiveHour, 300),
      sevenDay: claudeLimitFromStatusline(rateLimits.sevenDay, 10080)
    },
    rawRateLimits: rateLimits.raw,
    contextWindow
  };

  const mergeWithGlobal = (currentGlobal) => {
    const previous = previousSession ?? currentGlobal;
    const candidate = {
      ...baseSnapshot,
      rateLimits: { ...baseSnapshot.rateLimits }
    };
    if (previous?.provider === "claude" && previous?.sourceType === "statusline") {
      const sameSession = previous.sessionId && candidate.sessionId && previous.sessionId === candidate.sessionId;
      if (!candidate.rateLimits.fiveHour) {
        candidate.rateLimits.fiveHour = previous.rateLimits?.fiveHour ?? null;
      }
      if (!candidate.rateLimits.sevenDay) {
        candidate.rateLimits.sevenDay = previous.rateLimits?.sevenDay ?? null;
      }
      if (sameSession && !candidate.contextWindow) {
        candidate.contextWindow = previous.contextWindow ?? null;
      }
    }
    return claudeCanonicalStatuslineSnapshot(candidate, currentGlobal);
  };

  const sameSemanticSnapshot = (left, right) => Boolean(
    left && right
    && left.sessionId === right.sessionId
    && left.sessionKind === right.sessionKind
    && isDeepStrictEqual(left.rateLimits, right.rateLimits)
    && isDeepStrictEqual(left.contextWindow, right.contextWindow)
    && isDeepStrictEqual(left.model, right.model)
    && isDeepStrictEqual(left.workspace, right.workspace)
  );

  let snapshot;
  if (sessionKind !== "bg") {
    const existingGlobal = readJson(globalPath);
    const preview = mergeWithGlobal(existingGlobal);
    const globalAgeMs = existingGlobal?.capturedAt ? Date.now() - (Date.parse(existingGlobal.capturedAt) || 0) : Infinity;
    if (existingGlobal && sameSemanticSnapshot(preview, existingGlobal) && globalAgeMs >= 0 && globalAgeMs < 5000) {
      snapshot = existingGlobal;
    } else {
      try {
        snapshot = withFileLock(`${globalPath}.lock`, () => {
          const currentGlobal = readJson(globalPath);
          const canonical = mergeWithGlobal(currentGlobal);
          writeJsonAtomic(globalPath, canonical);
          return canonical;
        }, { timeoutMs: 1000 });
      } catch {
        // Lock unavailable or timed out: compute canonical snapshot in-memory without an unlocked write.
        snapshot = mergeWithGlobal(readJson(globalPath));
      }
    }
  } else {
    snapshot = mergeWithGlobal(readJson(globalPath));
  }

  if (snapshot.sessionId) {
    const sessionAgeMs = previousSession?.capturedAt ? Date.now() - (Date.parse(previousSession.capturedAt) || 0) : Infinity;
    if (!previousSession || !sameSemanticSnapshot(snapshot, previousSession) || sessionAgeMs < 0 || sessionAgeMs >= 5000) {
      writeJsonAtomic(claudeSessionCachePath(snapshot.sessionId), snapshot);
    }
  }
  return snapshot;
}

function claudeStatuslineResultFromCache(cache, cachePath, options = {}) {
  if (!cache || cache.provider !== "claude" || cache.sourceType !== "statusline") return null;
  const sessionKind = claudeStatuslineSessionKind(cache);
  if (!options.includeBackground && sessionKind === "bg") return null;

  const primaryBase = normalizeClaudeCachedLimit(cache.rateLimits?.fiveHour);
  const secondaryBase = normalizeClaudeCachedLimit(cache.rateLimits?.sevenDay);
  if (!primaryBase && !secondaryBase) return null;

  const rateLimitHit = latestClaudeRateLimitHit();
  const primary = applyClaudeRateLimitHit(primaryBase, rateLimitHit, "fiveHour");
  const secondary = applyClaudeRateLimitHit(secondaryBase, rateLimitHit, "sevenDay");
  const appliedRateLimitHit = primary?.limitReached || secondary?.limitReached ? rateLimitHit : null;

  return {
    provider: "claude",
    ok: true,
    sourceType: "statusline",
    timestamp: cache.capturedAt ?? null,
    ageSeconds: cacheAgeSeconds(cache.capturedAt ?? null),
    source: cachePath,
    sessionId: cache.sessionId ?? null,
    sessionKind,
    model: cache.model?.displayName || cache.model?.id || null,
    percentRemaining: primary?.remainingPercent ?? secondary?.remainingPercent ?? null,
    percentUsed: primary?.usedPercent ?? secondary?.usedPercent ?? null,
    primary,
    secondary,
    rateLimitHit: appliedRateLimitHit,
    contextWindow: cache.contextWindow ?? null
  };
}

function listClaudeSessionCacheFiles(root = stateDir()) {
  let entries;
  try {
    entries = fs.readdirSync(claudeSessionCacheDir(root), { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => {
      const filePath = path.join(claudeSessionCacheDir(root), entry.name);
      const stat = safeStat(filePath);
      return stat ? { path: filePath, mtimeMs: stat.mtimeMs } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20)
    .map((entry) => entry.path);
}

function readClaudeStatuslineCacheFrom(root) {
  const globalCachePath = path.join(root, "claude-statusline.json");
  const globalResult = claudeStatuslineResultFromCache(readJson(globalCachePath), globalCachePath);
  if (globalResult) return globalResult;

  const sessionCachePaths = listClaudeSessionCacheFiles(root);
  const entries = sessionCachePaths
    .map((cachePath) => ({ cachePath, cache: readJson(cachePath) }))
    .filter((entry) => entry.cache)
    .sort((a, b) => (Date.parse(b.cache.capturedAt ?? "") || 0) - (Date.parse(a.cache.capturedAt ?? "") || 0));

  // Session caches are a fallback only. The account-level rate-limit display
  // should not jump between panes just because another Claude session refreshed.
  for (const entry of entries) {
    const result = claudeStatuslineResultFromCache(entry.cache, entry.cachePath);
    if (result) return result;
  }
  return [globalCachePath, ...sessionCachePaths].some((cachePath) => fs.existsSync(cachePath)) ? null : undefined;
}

function claudeReadingCompare(a, b) {
  for (const key of ["primary", "secondary"]) {
    const left = a?.[key];
    const right = b?.[key];
    if (!left || !right) continue;
    const winMin = left.windowMinutes ?? right.windowMinutes ?? (key === "primary" ? 300 : 10080);
    const leftReset = resetEpochSeconds(left.resetsAt);
    const rightReset = resetEpochSeconds(right.resetsAt);
    const leftPlausible = isPlausibleResetEpoch(leftReset, winMin);
    const rightPlausible = isPlausibleResetEpoch(rightReset, winMin);
    if (leftPlausible && !rightPlausible) return -1;
    if (!leftPlausible && rightPlausible) return 1;
    if (leftPlausible && rightPlausible && Math.abs(leftReset - rightReset) > 60) {
      return rightReset - leftReset;
    }
    if (Number.isFinite(left.usedPercent) && Number.isFinite(right.usedPercent) && left.usedPercent !== right.usedPercent) {
      return right.usedPercent - left.usedPercent;
    }
    if (Number.isFinite(left.remainingPercent) && Number.isFinite(right.remainingPercent) && left.remainingPercent !== right.remainingPercent) {
      return left.remainingPercent - right.remainingPercent;
    }
  }
  return (Date.parse(b?.timestamp || "") || 0) - (Date.parse(a?.timestamp || "") || 0);
}

function readClaudeStatuslineCache() {
  const readings = uniquePaths([claudeStateDir(), stateDir(), legacyStateDir()])
    .map(root => readClaudeStatuslineCacheFrom(root)).filter(Boolean);
  return readings.sort(claudeReadingCompare)[0] ?? null;
}

function claudeStatuslineRefreshInterval() {
  const value = Number(process.env.AI_BATTERY_CLAUDE_REFRESH ?? process.env.CLAUDEX_BATTERY_CLAUDE_REFRESH);
  if (!Number.isFinite(value)) return 1;
  return clamp(Math.floor(value), 1, 60);
}

function installClaudeStatusline(args) {
  const settingsPath = homePath(".claude", "settings.json");
  const settings = readUserJsonObject(settingsPath, `Claude settings at ${settingsPath}`);
  if (!settings.ok) {
    return {
      ok: false,
      settingsPath,
      skipped: true,
      error: settings.error,
      reason: settings.error
    };
  }
  const existing = settings.value;
  const commandParts = [
    process.platform === "win32" ? "node" : shellArg(process.execPath),
    shellArg(path.join(scriptDir(), "ai-battery.js")),
    "capture-claude",
    "--muted",
    "--left-padding",
    "1"
  ];
  if (args.header === false) commandParts.push("--no-header");
  if (args.usageRow === false) commandParts.push("--no-usage-row");
  if (args.usageRow === true) commandParts.push("--usage-row");
  const command = commandParts.join(" ");
  const installedByAiBattery = managedClaudeStatusLine(existing.statusLine);
  const config = readConfig({ strict: true });

  if (config.claudeStatusLineBackup?.settingsPath
    && !samePath(config.claudeStatusLineBackup.settingsPath, settingsPath)) {
    const reason = `A restorable Claude statusLine backup already belongs to ${config.claudeStatusLineBackup.settingsPath}; refusing to modify a different HOME`;
    return {
      ok: false,
      settingsPath,
      command,
      skipped: true,
      error: reason,
      reason
    };
  }

  if (existing.statusLine && !installedByAiBattery && !args.force) {
    return {
      settingsPath,
      command,
      skipped: true,
      reason: "Claude statusLine is already configured by another tool. Re-run with --force to replace it with a restorable backup."
    };
  }

  const nextStatusLine = {
    type: "command",
    command,
    padding: 0,
    refreshInterval: claudeStatuslineRefreshInterval()
  };
  const next = {
    ...existing,
    statusLine: nextStatusLine
  };
  let backedUp = false;
  let configChanged = false;
  if (!installedByAiBattery && !config.claudeStatusLineBackup) {
    config.claudeStatusLineBackup = {
      settingsPath,
      settingsExisted: settings.exists,
      mode: settings.mode,
      hadStatusLine: Object.prototype.hasOwnProperty.call(existing, "statusLine"),
      statusLine: existing.statusLine ?? null,
      managedStatusLines: [],
      savedAt: new Date().toISOString()
    };
    backedUp = true;
    configChanged = true;
  } else if (installedByAiBattery && !config.claudeStatusLineBackup) {
    // Older AI Battery releases did not record the no-statusLine case. We
    // cannot reconstruct an unknown pre-install value, but we can record the
    // exact managed value now so uninstall never removes a later user edit.
    config.claudeStatusLineBackup = {
      settingsPath,
      settingsExisted: true,
      mode: settings.mode,
      hadStatusLine: false,
      statusLine: null,
      managedStatusLines: [existing.statusLine],
      legacyOriginalUnknown: true,
      savedAt: new Date().toISOString()
    };
    configChanged = true;
  }

  if (config.claudeStatusLineBackup) {
    const managedStatusLines = Array.isArray(config.claudeStatusLineBackup.managedStatusLines)
      ? config.claudeStatusLineBackup.managedStatusLines
      : [];
    if (!managedStatusLines.some((item) => isDeepStrictEqual(item, nextStatusLine))) {
      config.claudeStatusLineBackup.managedStatusLines = [...managedStatusLines, nextStatusLine].slice(-5);
      configChanged = true;
    }
  }

  try {
    // Persist the recovery snapshot before changing the user's settings file.
    if (configChanged) writeConfig(config);
    writeJsonAtomic(settingsPath, next, settings.mode ?? 0o600);
  } catch (error) {
    return {
      ok: false,
      settingsPath,
      command,
      backedUp,
      skipped: true,
      error: error.message,
      reason: `Claude settings were not changed: ${error.message}`
    };
  }
  return {
    ok: true,
    settingsPath,
    command,
    backedUp
  };
}

function codexAccountUsagePath() {
  return path.join(codexUsageStateDir(), "codex-account-usage.json");
}

function codexUsageTimestamp(value) {
  const timestamp = Date.parse(value?.timestamp || "");
  return Number.isFinite(timestamp) ? timestamp : null;
}

function codexSharedLimit(limit) {
  if (!limit || typeof limit !== "object") return null;
  return {
    usedPercent: Number.isFinite(limit.usedPercent) ? limit.usedPercent : null,
    remainingPercent: Number.isFinite(limit.remainingPercent) ? limit.remainingPercent : null,
    windowMinutes: Number.isFinite(limit.windowMinutes) ? limit.windowMinutes : null,
    resetsAt: limit.resetsAt ?? null,
    resetPassed: limit.resetPassed === true
  };
}

function codexAccountUsageSnapshot(scan) {
  if (!scan?.ok || codexUsageTimestamp(scan) === null) return null;
  if (![scan.percentRemaining, scan.primary?.remainingPercent, scan.secondary?.remainingPercent].some(Number.isFinite)) return null;
  return {
    timestamp: scan.timestamp,
    planType: scan.planType ?? null,
    limitId: scan.limitId ?? null,
    percentRemaining: Number.isFinite(scan.percentRemaining) ? scan.percentRemaining : null,
    percentUsed: Number.isFinite(scan.percentUsed) ? scan.percentUsed : null,
    primary: codexSharedLimit(scan.primary),
    secondary: codexSharedLimit(scan.secondary),
    reachedType: scan.reachedType ?? null
  };
}

function readCodexAccountUsage() {
  const stored = readJson(codexAccountUsagePath());
  if (stored?.version !== CODEX_ACCOUNT_USAGE_VERSION) return null;
  return codexAccountUsageSnapshot({ ok: true, ...stored.usage });
}

function writeCodexAccountUsage(scan) {
  const usage = codexAccountUsageSnapshot(scan);
  if (!usage) return false;
  return publishNewest(codexAccountUsagePath(), {
      version: CODEX_ACCOUNT_USAGE_VERSION,
      capturedAt: new Date().toISOString(),
      usage
    }, { read: readJson, write: writeJsonAtomic, timestamp: value => value?.usage?.timestamp }).changed;
}

function codexLimitWithResetsIn(limit) {
  if (!limit || typeof limit !== "object") return limit;
  const resetSec = resetEpochSeconds(limit.resetsAt);
  if (!Number.isFinite(resetSec) || resetSec <= 0) return limit;
  return { ...limit, resetsInSeconds: Math.max(0, Math.round(resetSec - Date.now() / 1000)) };
}

function mergeCodexAccountUsage(scan, sharedUsage) {
  if (!sharedUsage || codexUsageTimestamp(sharedUsage) === null) return scan;
  const localTimestamp = codexUsageTimestamp(scan);
  if (scan?.ok && localTimestamp !== null && localTimestamp > codexUsageTimestamp(sharedUsage)) return scan;
  if (scan?.ok && localTimestamp === codexUsageTimestamp(sharedUsage) && isDeepStrictEqual(codexAccountUsageSnapshot(scan), sharedUsage)) return scan;

  const result = {
    ...(scan && typeof scan === "object" ? scan : {}),
    provider: "codex",
    ok: true,
    ...sharedUsage,
    primary: codexLimitWithResetsIn(sharedUsage.primary),
    secondary: codexLimitWithResetsIn(sharedUsage.secondary),
    sharedUsage: true,
    usageUpdate: {
      timestamp: sharedUsage.timestamp,
      shared: true,
      background: false
    }
  };
  delete result.error;
  return result;
}

function managedClaudeStatusLine(statusLine) {
  const command = statusLine?.command ?? "";
  return typeof command === "string"
    && command.includes("ai-battery.js")
    && command.includes("capture-claude");
}

function claudeStatusLineOwnedByBackup(statusLine, backup) {
  const managedStatusLines = Array.isArray(backup?.managedStatusLines)
    ? backup.managedStatusLines
    : [];
  if (managedStatusLines.length) {
    return managedStatusLines.some((item) => isDeepStrictEqual(item, statusLine));
  }
  return managedClaudeStatusLine(statusLine);
}

function claudeSettingsAlreadyRestored(settings, backup) {
  if (!backup) return false;
  const originallyHadStatusLine = typeof backup.hadStatusLine === "boolean"
    ? backup.hadStatusLine
    : Boolean(backup.statusLine);
  const currentlyHasStatusLine = Object.prototype.hasOwnProperty.call(settings.value, "statusLine");
  if (originallyHadStatusLine !== currentlyHasStatusLine) return false;
  return !originallyHadStatusLine || isDeepStrictEqual(settings.value.statusLine, backup.statusLine);
}

function uninstallClaudeStatusline(options = {}) {
  const settingsPath = homePath(".claude", "settings.json");
  const settings = readUserJsonObject(settingsPath, `Claude settings at ${settingsPath}`);
  if (!settings.ok) {
    return {
      settingsPath,
      changed: false,
      skipped: true,
      error: settings.error,
      reason: settings.error
    };
  }
  const existing = settings.value;
  const command = existing.statusLine?.command ?? "";
  const strict = options.strict !== false;
  const config = readConfig({ strict: true });
  const backup = config.claudeStatusLineBackup;

  if (backup?.settingsPath && !samePath(backup.settingsPath, settingsPath)) {
    return {
      settingsPath,
      changed: false,
      skipped: true,
      error: `Claude statusLine backup belongs to ${backup.settingsPath}; refusing to alter a different HOME`,
      reason: `Claude statusLine backup belongs to ${backup.settingsPath}; refusing to alter a different HOME`
    };
  }

  if (backup && claudeSettingsAlreadyRestored(settings, backup)) {
    try {
      config.claudeStatusLineBackup = null;
      writeConfig(config);
      return {
        settingsPath,
        changed: false,
        clearedBackup: true,
        alreadyRestored: true,
        reason: "Claude settings already match the pre-setup snapshot"
      };
    } catch (error) {
      return { settingsPath, changed: false, error: error.message };
    }
  }

  if (!existing.statusLine) {
    return {
      settingsPath,
      changed: false,
      skipped: Boolean(backup),
      retainedBackup: Boolean(backup),
      reason: "No Claude statusLine is configured"
    };
  }

  const installedByAiBattery = backup
    ? claudeStatusLineOwnedByBackup(existing.statusLine, backup)
    : managedClaudeStatusLine(existing.statusLine);
  if (!installedByAiBattery) {
    if (!strict) {
      return {
        settingsPath,
        changed: false,
        skipped: Boolean(backup),
        retainedBackup: Boolean(backup),
        reason: "Claude statusLine is configured by another tool"
      };
    }
    throw new Error(`Claude statusLine exists but does not look like AI Battery's command: ${command}`);
  }

  try {
    const onlyManagedStatusLine = Object.keys(existing).length === 1
      && Object.prototype.hasOwnProperty.call(existing, "statusLine");
    if (backup?.settingsExisted === false && onlyManagedStatusLine) {
      fs.rmSync(settingsPath, { force: true });
    } else {
      const next = { ...existing };
      const hadStatusLine = typeof backup?.hadStatusLine === "boolean"
        ? backup.hadStatusLine
        : Boolean(backup?.statusLine);
      if (hadStatusLine) {
        next.statusLine = backup.statusLine;
      } else {
        delete next.statusLine;
      }
      writeJsonAtomic(settingsPath, next, backup?.mode ?? settings.mode ?? 0o600);
    }
    if (backup) {
      config.claudeStatusLineBackup = null;
      writeConfig(config);
    }
  } catch (error) {
    return {
      settingsPath,
      changed: false,
      error: error.message
    };
  }
  return {
    settingsPath,
    changed: true,
    restored: Boolean(
      backup
      && (backup.settingsExisted !== false || backup.hadStatusLine || backup.statusLine)
    )
  };
}

function wslUncCodexBackoffPath() {
  return path.join(stateDir(), "wsl-unc-codex.backoff.json");
}

function isWslUncCodexBackedOff(now = Date.now()) {
  const state = readJson(wslUncCodexBackoffPath());
  return Number.isFinite(Number(state?.retryAfterMs)) && Number(state.retryAfterMs) > now;
}

function tripWslUncCodexBackoff(now = Date.now(), durationMs = 60_000) {
  try {
    writeJsonAtomic(wslUncCodexBackoffPath(), { retryAfterMs: now + durationMs, at: new Date(now).toISOString() });
  } catch { /* Best-effort backoff. */ }
}

function resolveWindowsWslCodexRoot(processes = null) {
  if (process.platform !== "win32" || process.env.CODEX_HOME) return null;
  if (isWslProbeBackedOff() || isWslUncCodexBackedOff()) return null;
  const activity = readWslActivity();
  const distro = String(activity?.distro || "").trim();
  const codexHome = String(activity?.codexHome || "").trim();
  if (!distro || !/^[A-Za-z0-9._-]+$/.test(distro) || !codexHome.startsWith("/")) return null;
  // Never touch \\wsl.localhost unless WSL is currently running (avoid booting a stopped VM).
  const cachedProcs = Array.isArray(processes)
    ? processes
    : (readJson(scanCachePath("windows-processes"))?.value || []);
  const wslRunning = isWslHostRunningInCommands(cachedProcs);
  const activityMs = Date.parse(activity?.updatedAt || "");
  const recentlyActive = Number.isFinite(activityMs) && (Date.now() - activityMs) >= -5000 && (Date.now() - activityMs) <= 60_000;
  if (!wslRunning && !recentlyActive) return null;
  const winSubpath = codexHome.replace(/\//g, "\\");
  return `\\\\wsl.localhost\\${distro}${winSubpath}`;
}

function readCodex(options = {}) {
  const maxAgeSeconds = options.maxAgeSeconds ?? 4;
  const cached = readScanCache("codex-status", scanCacheSeconds(maxAgeSeconds));
  const processes = options.includeRunning === false ? null : scanProcessCommands(options.processOptions);
  const roots = [codexRuntimeHome()];
  const wslCodexRoot = resolveWindowsWslCodexRoot(processes);
  let files = codexSessionFiles(roots);
  if (wslCodexRoot) {
    const startMs = Date.now();
    try {
      const wslFiles = codexSessionFiles([wslCodexRoot]);
      if (Date.now() - startMs > 1500) {
        tripWslUncCodexBackoff(Date.now(), 60_000);
      }
      if (wslFiles.length) {
        roots.push(wslCodexRoot);
        files = prioritizeCodexSessionFiles([...files, ...wslFiles].sort((a, b) => b.mtimeMs - a.mtimeMs));
      }
    } catch {
      tripWslUncCodexBackoff(Date.now(), 60_000);
    }
  }
  const inputFingerprint = crypto.createHash("sha256")
    .update(JSON.stringify([roots, files.map((file) => [file.path, file.size, file.mtimeMs])]))
    .digest("hex");
  // Changed usage logs must be visible on the next poll, even within the TTL.
  let scan = cached?.value;
  // Backfill legacy scan caches (lacking usageEventOrder/inputFingerprint) into
  // shared account usage; publishNewest() keeps this a no-op when already current.
  if (scan?.ok) writeCodexAccountUsage(scan);
  if (cached?.usageEventOrder !== "timestamp") scan = null;
  if (cached?.inputFingerprint !== inputFingerprint) scan = null;
  if (!scan || typeof scan !== "object") {
    if (options.cachedOnly) return null;
    scan = scanCodexStatus(files, roots);
    writeScanCache("codex-status", scan, { inputFingerprint, usageEventOrder: "timestamp" });
  }
  writeCodexAccountUsage(scan);
  scan = mergeCodexAccountUsage(scan, readCodexAccountUsage());

  const running = typeof options.runningOverride === "boolean"
    ? options.runningOverride
    : (
        options.includeRunning === false
          ? Boolean(scan.running)
          : providerRunningInProcesses("codex", processes)
      );
  if (isWsl()) {
    recordWslActivity(running ? "codex" : null);
  }
  const backgroundReady = processes
    ? codexBackgroundReadyInProcesses(processes)
    : Boolean(scan.backgroundReady);
  const result = { ...scan, running, backgroundReady };
  for (const window of ["primary", "secondary"]) {
    const reset = resetEpochSeconds(result[window]?.resetsAt);
    if (reset > 0 && reset <= Date.now() / 1000) {
      result[window] = {
        ...result[window],
        remainingPercent: 100,
        usedPercent: 0,
        resetsInSeconds: 0,
        resetPassed: true
      };
      if (window === "primary") {
        result.ok = true;
        result.percentRemaining = 100;
        result.percentUsed = 0;
        result.error = null;
      }
    }
  }
  if (result.ok) result.ageSeconds = cacheAgeSeconds(result.timestamp ?? null);
  return result;
}

function scheduleBackgroundProcessRefresh() {
  try {
    const marker = path.join(stateDir(), "process-refresh.stamp");
    const now = Date.now();
    const stat = safeStat(marker);
    if (stat) {
      const ageMs = now - stat.mtimeMs;
      if (ageMs >= 0 && ageMs < 15_000) return;
      // Single-flight guard: never spawn another background worker while an
      // earlier --refresh-processes worker is still alive.
      if (ageMs >= 0 && ageMs < 45_000) {
        try {
          const prevPid = Number.parseInt(fs.readFileSync(marker, "utf8").trim().split(/\s+/)[0], 10);
          if (Number.isInteger(prevPid) && prevPid > 0 && prevPid !== process.pid) {
            process.kill(prevPid, 0);
            return;
          }
        } catch {
          // Prior worker already exited.
        }
      }
    }
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, `${process.pid}\n`);
    const child = spawn(process.execPath, [path.join(scriptDir(), "ai-battery.js"), "--refresh-processes"], {
      cwd: os.tmpdir(),
      stdio: "ignore",
      detached: true,
      windowsHide: true
    });
    if (child.pid) {
      try { fs.writeFileSync(marker, `${child.pid}\n`); } catch {}
    }
    child.on("error", () => {});
    child.unref();
  } catch { /* Best-effort background refresh. */ }
}

function readCodexForClaudeCapture(options = {}) {
  return readCodex(options);
}

function codexSessionFiles(roots) {
  return prioritizeCodexSessionFiles(roots
    .flatMap((root) => listJsonlFiles(path.join(root, "sessions")))
    .sort((a, b) => b.mtimeMs - a.mtimeMs));
}

function scanCodexStatus(files, roots) {
  if (!files.length) {
    return {
      provider: "codex",
      ok: false,
      error: "No Codex session logs found",
      roots
    };
  }

  const isRateLimitLine = (line) => line.includes("\"rate_limits\"");
  const isCodexRateLimit = (json) => {
    const limits = json?.payload?.rate_limits;
    // Model-specific buckets (e.g. premium) can follow the account snapshot
    // with null windows, including immediately after quota exhaustion.
    return limits && typeof limits === "object" && !Array.isArray(limits)
      && (limits.limit_id == null || limits.limit_id === "codex");
  };
  const usageMatch = latestMatchingJsonLine(files, isRateLimitLine, (json) => {
    if (!isCodexRateLimit(json)) return false;
    const limits = json.payload.rate_limits;
    return Boolean(normalizeLimit(limits.primary, { inferResetPassed: false }) || normalizeLimit(limits.secondary, { inferResetPassed: false }));
  }, true);
  // Preserve a metadata-only snapshot when percentages have never been seen;
  // the renderer will show an unknown value rather than inventing a number.
  const match = usageMatch?.json ? usageMatch : latestMatchingJsonLine(files, isRateLimitLine, isCodexRateLimit, true);
  const rateLimits = match?.json?.payload?.rate_limits;

  if (!rateLimits) {
    return {
      provider: "codex",
      ok: false,
      error: "No Codex rate-limit event found in recent logs",
      roots
    };
  }

  // Usage is account-wide; runtime mode still belongs to the locally
  // prioritized session, even when a background session reports newer usage.
  const contextMatch = latestMatchingJsonLine(files, (line) => line.includes("\"turn_context\""));
  const turnContext = contextMatch?.json?.payload ?? null;
  const approvalPolicy = turnContext?.approval_policy ?? null;
  const sandboxMode = turnContext?.sandbox_policy?.type ?? null;
  const collaborationMode = turnContext?.collaboration_mode?.mode ?? null;
  const primary = normalizeLimit(rateLimits.primary, { inferResetPassed: false });
  const secondary = normalizeLimit(rateLimits.secondary, { inferResetPassed: false });
  const sessionMeta = codexSessionMeta(match.file);
  const timestamp = match.json.timestamp ?? null;

  return {
    provider: "codex",
    ok: true,
    planType: rateLimits.plan_type ?? null,
    limitId: rateLimits.limit_id ?? null,
    timestamp,
    source: match.file,
    percentRemaining: primary?.remainingPercent ?? null,
    percentUsed: primary?.usedPercent ?? null,
    primary,
    secondary,
    usageUpdate: {
      timestamp,
      background: codexUsageLooksBackground(sessionMeta)
    },
    approvalPolicy,
    sandboxMode,
    collaborationMode,
    mode: codexModeLabel(approvalPolicy, sandboxMode, collaborationMode),
    reachedType: rateLimits.rate_limit_reached_type ?? null
  };
}

function windowsHudEnabled() {
  const value = process.env.AI_BATTERY_FULLSCREEN_HUD
    ?? process.env.CLAUDEX_BATTERY_FULLSCREEN_HUD
    ?? "1";
  return !["0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

function windowsProviderOwnerPidFromAncestors(provider, ancestors) {
  const executable = provider === "claude"
    ? /^(?:claude|claude-code)(?:\.exe)?$/i
    : /^codex(?:\.exe)?$/i;
  const packageMarkers = provider === "claude"
    ? ["@anthropic-ai/claude-code", "@anthropic-ai\\claude-code", "claude-code/cli.js", "claude-code\\cli.js"]
    : ["@openai/codex"];
  for (const ancestor of ancestors || []) {
    const processId = Number(ancestor.processId ?? ancestor.ProcessId);
    if (!Number.isInteger(processId) || processId <= 0) continue;
    const name = String(ancestor.name ?? ancestor.Name ?? "").trim();
    const commandLine = String(ancestor.commandLine ?? ancestor.CommandLine ?? "").toLowerCase();
    if (executable.test(name) || packageMarkers.some((marker) => commandLine.includes(marker))) {
      return processId;
    }
  }
  return 0;
}

function windowsProcessAncestors(startPid = process.ppid) {
  if (process.platform !== "win32" || !Number.isInteger(Number(startPid)) || Number(startPid) <= 0) return [];
  const script = [
    `$currentId = ${Math.trunc(Number(startPid))}`,
    "$items = @()",
    "for ($depth = 0; $depth -lt 16 -and $currentId -gt 0; $depth++) {",
    "  $item = Get-CimInstance Win32_Process -Filter (\"ProcessId = $currentId\") -ErrorAction SilentlyContinue",
    "  if (-not $item) { break }",
    "  $items += [PSCustomObject]@{ processId = [int]$item.ProcessId; parentProcessId = [int]$item.ParentProcessId; name = [string]$item.Name; commandLine = [string]$item.CommandLine }",
    "  if ([string]$item.Name -match '^(?:claude|claude-code)(?:\\.exe)?$' -or [string]$item.CommandLine -match '@anthropic-ai[\\\\/]claude-code') { break }",
    "  $currentId = [int]$item.ParentProcessId",
    "}",
    "ConvertTo-Json -InputObject @($items) -Compress"
  ].join("; ");
  try {
    const result = spawnSync("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 512 * 1024
    });
    if (result.status !== 0 || !String(result.stdout || "").trim()) return [];
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function windowsProcessIdAlive(processId) {
  const pid = Number(processId);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function claudeNativeSessionOwnerPid(sessionId = "", workspaceHint = "", options = {}) {
  const sessionsRoot = options.sessionsRoot || homePath(".claude", "sessions");
  const processAlive = options.processAlive || windowsProcessIdAlive;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const normalizedWorkspace = workspaceHint
    ? path.resolve(String(workspaceHint)).toLowerCase()
    : "";
  let entries;
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && /^\d+\.json$/i.test(entry.name))
    .map((entry) => {
      const filePath = path.join(sessionsRoot, entry.name);
      const stat = safeStat(filePath);
      if (!stat) return null;
      const metadata = readJson(filePath);
      const pid = Number(metadata?.pid || path.basename(entry.name, ".json"));
      if (!Number.isInteger(pid) || pid <= 0 || !processAlive(pid)) return null;
      if (metadata?.kind && metadata.kind !== "interactive") return null;
      const sessionMatch = Boolean(sessionId && metadata?.sessionId === sessionId);
      if (!sessionMatch && now - stat.mtimeMs > 5 * 60 * 1000) return null;
      if (normalizedWorkspace && metadata?.cwd) {
        const candidateWorkspace = path.resolve(String(metadata.cwd)).toLowerCase();
        if (candidateWorkspace !== normalizedWorkspace) return null;
      }
      return {
        pid,
        sessionMatch,
        mtimeMs: stat.mtimeMs
      };
    })
    .filter(Boolean)
    .sort((left, right) => Number(right.sessionMatch) - Number(left.sessionMatch) || right.mtimeMs - left.mtimeMs);

  if (sessionId) return candidates.find((candidate) => candidate.sessionMatch)?.pid || 0;
  return candidates[0]?.pid || 0;
}

function windowsTuiDockHostPid(hwnd = 0) {
  const root = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "ai-battery")
    : path.join(os.tmpdir(), "ai-battery");
  const windowId = Math.trunc(Number(hwnd) || 0);
  const host = readJson(path.join(root, windowId > 0
    ? `tui-dock-host-${windowId}.json`
    : "tui-dock-host.json"));
  return windowsProcessIdAlive(host?.pid) ? Number(host.pid) : 0;
}

function windowsForegroundTerminalInfo() {
  const nativeLauncher = rowptyExePath();
  if (!nativeLauncher) return { hwnd: 0, title: "" };
  try {
    const result = spawnSync(nativeLauncher, ["--foreground-terminal"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 750,
      windowsHide: true
    });
    if (result.status !== 0) return { hwnd: 0, title: "" };
    const [rawHwnd = "0", rawTitle = ""] = String(result.stdout || "").trimEnd().split("\t", 2);
    const hwnd = Number.parseInt(rawHwnd, 10) || 0;
    let title = "";
    try { title = Buffer.from(rawTitle, "base64").toString("utf8"); } catch { /* Empty title. */ }
    return { hwnd, title };
  } catch {
    return { hwnd: 0, title: "" };
  }
}

function windowsTerminalTitleMatchesProvider(title, provider, workspaceHint = "") {
  const normalizedTitle = String(title || "").trim().toLowerCase();
  if (!normalizedTitle) return false;
  if (provider && normalizedTitle.includes(String(provider).toLowerCase())) return true;
  const workspaceName = path.basename(path.resolve(workspaceHint || ".")).trim().toLowerCase();
  return workspaceName.length >= 2 && normalizedTitle.includes(workspaceName);
}

function launchWindowsProviderDetached(commandArgs, startPid, provider, cwd = process.cwd(), knownOwnerPid = 0) {
  const ownerPlaceholder = "__AI_BATTERY_PROVIDER_OWNER_PID__";
  const dockWindowPlaceholder = "__AI_BATTERY_DOCK_WINDOW__";
  const commandLine = commandArgs.map(quoteWindowsCommandLineArg).join(" ");
  const commandBase64 = Buffer.from(commandLine, "utf8").toString("base64");
  const cwdBase64 = Buffer.from(cwd, "utf8").toString("base64");
  const debugPathBase64 = Buffer.from(process.env.AI_BATTERY_HUD_DEBUG_LOG || "", "utf8").toString("base64");
  const providerPattern = provider === "claude"
    ? "^(?:claude|claude-code)(?:\\.exe)?$"
    : "^codex(?:\\.exe)?$";
  const packagePattern = provider === "claude"
    ? "@anthropic-ai[\\\\/]claude-code"
    : "@openai[\\\\/]codex";
  const nativeLauncher = rowptyExePath();
  if (nativeLauncher && Number(knownOwnerPid) > 0) {
    const nativeCommandLine = commandLine.replace(ownerPlaceholder, String(Math.trunc(Number(knownOwnerPid))));
    const nativeResult = spawnSync(nativeLauncher, [
      "--launch-detached",
      Buffer.from(nativeCommandLine, "utf8").toString("base64"),
      cwdBase64,
      dockWindowPlaceholder
    ], {
      encoding: "utf8",
      stdio: "ignore",
      timeout: 1500,
      windowsHide: true
    });
    if (nativeResult.status === 0) {
      return {
        ok: true,
        ownerPid: Math.trunc(Number(knownOwnerPid)),
        launcherPid: 0,
        ownerPlaceholder,
        dockWindowPlaceholder
      };
    }
  }

  const script = [
    `$debugPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${debugPathBase64}'))`,
    "function Write-LaunchDebug($message) { if ($debugPath) { try { Add-Content -LiteralPath $debugPath -Value ((Get-Date -Format o) + ' provider-launch ' + $message) } catch { } } }",
    "Write-LaunchDebug 'helper started'",
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AiBatteryLaunchWindow { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId); }'",
    "$launchForeground = [AiBatteryLaunchWindow]::GetForegroundWindow()",
    "$launchForegroundPid = [uint32]0",
    "if ($launchForeground -ne [IntPtr]::Zero) { [AiBatteryLaunchWindow]::GetWindowThreadProcessId($launchForeground, [ref]$launchForegroundPid) | Out-Null }",
    `$currentId = ${Math.trunc(Number(startPid) || 0)}`,
    `$ownerPid = ${Math.trunc(Number(knownOwnerPid) || 0)}`,
    "if ($ownerPid -le 0) {",
    "  for ($depth = 0; $depth -lt 16 -and $currentId -gt 0; $depth++) {",
    "    $item = Get-CimInstance Win32_Process -Filter (\"ProcessId = $currentId\") -ErrorAction SilentlyContinue",
    "    if (-not $item) { break }",
    `    if ([string]$item.Name -match '${providerPattern}' -or [string]$item.CommandLine -match '${packagePattern}') { $ownerPid = [int]$item.ProcessId; break }`,
    "    $currentId = [int]$item.ParentProcessId",
    "  }",
    "}",
    "if ($ownerPid -le 0) { exit 2 }",
    "Write-LaunchDebug (\"owner=$ownerPid foreground=$([Int64]$launchForeground) foregroundPid=$launchForegroundPid\")",
    "$terminalPid = 0",
    "$terminalName = ''",
    "$currentId = $ownerPid",
    "for ($depth = 0; $depth -lt 16 -and $currentId -gt 0; $depth++) {",
    "  $item = Get-CimInstance Win32_Process -Filter (\"ProcessId = $currentId\") -ErrorAction SilentlyContinue",
    "  if (-not $item) { break }",
    "  $itemName = [System.IO.Path]::GetFileNameWithoutExtension([string]$item.Name).ToLowerInvariant()",
    "  if (@('windowsterminal','wezterm-gui','alacritty','code','hyper','tabby','conemu64','conemu') -contains $itemName) { $terminalPid = [int]$item.ProcessId; $terminalName = $itemName; break }",
    "  $currentId = [int]$item.ParentProcessId",
    "}",
    "$dockWindow = 0",
    "if ($terminalPid -gt 0 -and $launchForegroundPid -eq $terminalPid) { $dockWindow = [Int64]$launchForeground }",
    "Write-LaunchDebug (\"terminalPid=$terminalPid terminalName=$terminalName dockWindow=$dockWindow\")",
    `$commandLine = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${commandBase64}')).Replace('${ownerPlaceholder}', [string]$ownerPid).Replace('${dockWindowPlaceholder}', [string]$dockWindow)`,
    `$workingDirectory = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${cwdBase64}'))`,
    "$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
    "$startup.ShowWindow = 0",
    "Write-LaunchDebug (\"dispatching $commandLine\")",
    "$result = ([wmiclass]'Win32_Process').Create($commandLine, $workingDirectory, $startup)",
    "Write-LaunchDebug (\"wmiResult=$([int]$result.ReturnValue) processId=$([int]$result.ProcessId)\")",
    "if ([int]$result.ReturnValue -ne 0) { exit [int]$result.ReturnValue }",
    "$ownerPid"
  ].join("; ");
  const result = spawnSync("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    script
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    windowsHide: true
  });
  return {
    ok: result.status === 0,
    ownerPid: result.status === 0 ? Number.parseInt(String(result.stdout || "").trim(), 10) || 0 : 0,
    launcherPid: 0,
    ownerPlaceholder,
    dockWindowPlaceholder
  };
}

function attachWindowsClaudeHud(sessionId, workspaceHint = "", terminalColumns = 0) {
  if (process.platform !== "win32" || !windowsHudEnabled()) return false;
  const hudPath = path.join(scriptDir(), "ai-battery-hud.js");
  if (!fs.existsSync(hudPath)) return false;

  const sessionKey = safeCacheName(sessionId || "unknown");
  const markerPath = path.join(stateDir(), "claude-hud-sessions", `${sessionKey}.json`);
  const normalizedColumns = Math.max(0, Math.trunc(Number(terminalColumns) || 0));
  let previousMarker = null;
  let migrationTargetHwnd = 0;
  try {
    const previous = readJson(markerPath);
    previousMarker = previous;
    const attemptedAt = Date.parse(previous?.attemptedAt || "");
    const ownerResolutionPending = ["resolving-owner", "owner-not-found"].includes(previous?.stage);
    const launcherPending = ["launching-hud", "resolving-window", "launching-host"].includes(previous?.stage)
      && windowsProcessIdAlive(previous?.launcherPid);
    const pendingWindowMs = ownerResolutionPending ? 500 : (launcherPending ? 10 * 1000 : 1000);
    const attemptPending = Number.isFinite(attemptedAt) && Date.now() - attemptedAt < pendingWindowMs;
    const hostPid = windowsTuiDockHostPid(previous?.hwnd);
    const attachmentAlive = (
      hostPid > 0
      && Number(previous?.hostPid) === hostPid
      && Number(previous?.hwnd) > 0
      && windowsProcessIdAlive(previous?.ownerPid)
    );
    if (attachmentAlive) {
      const checkedAt = Date.parse(previous?.windowCheckedAt || "");
      const widthChanged = normalizedColumns > 0
        && Number(previous?.columns) > 0
        && normalizedColumns !== Number(previous.columns);
      const checkDue = widthChanged
        || !Number.isFinite(checkedAt)
        || Date.now() - checkedAt >= 5000;
      if (!checkDue) return false;

      const foreground = windowsForegroundTerminalInfo();
      const movedToAnotherTerminal = foreground.hwnd > 0
        && foreground.hwnd !== Number(previous.hwnd)
        && windowsTerminalTitleMatchesProvider(foreground.title, "claude", workspaceHint);
      if (!movedToAnotherTerminal) {
        writeJsonAtomic(markerPath, {
          ...previous,
          ...(normalizedColumns ? { columns: normalizedColumns } : {}),
          windowCheckedAt: new Date().toISOString()
        });
        return false;
      }
      migrationTargetHwnd = foreground.hwnd;
    }
    if (attemptPending) return false;
  } catch {
    // HUD attachment is best-effort and must never break Claude's statusLine.
  }
  const placement = ["tabs", "tab", "top"].includes(String(
    process.env.AI_BATTERY_WIN_DOCK_POSITION
      || process.env.CLAUDEX_BATTERY_WIN_DOCK_POSITION
      || "bottom"
  ).trim().toLowerCase()) ? "tabs" : "bottom";
  const sessionNumber = Number.parseInt(
    crypto.createHash("sha1").update(String(sessionId || process.ppid)).digest("hex").slice(0, 12),
    16
  );
  const nativeOwnerPid = claudeNativeSessionOwnerPid(sessionId, workspaceHint);
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    const currentMarker = readJson(markerPath);
    const currentHostPid = windowsTuiDockHostPid(currentMarker?.hwnd);
    const currentAttachmentAlive = currentHostPid > 0
      && Number(currentMarker?.hostPid) === currentHostPid
      && Number(currentMarker?.hwnd) > 0
      && windowsProcessIdAlive(currentMarker?.ownerPid);
    if (currentAttachmentAlive && (
      !migrationTargetHwnd || Number(currentMarker.hwnd) === migrationTargetHwnd
    )) return false;
    if (currentAttachmentAlive) previousMarker = currentMarker;
    writeJsonAtomic(markerPath, {
      ...(previousMarker?.hwnd ? { previousHwnd: Number(previousMarker.hwnd) } : {}),
      ...(previousMarker?.hostPid ? { previousHostPid: Number(previousMarker.hostPid) } : {}),
      ...(normalizedColumns ? { columns: normalizedColumns } : {}),
      windowCheckedAt: new Date().toISOString(),
      attemptedAt: new Date().toISOString(),
      ownerPid: nativeOwnerPid,
      stage: nativeOwnerPid ? "launching-hud" : "resolving-owner",
      parentPid: process.ppid
    });
    const ownerPlaceholder = "__AI_BATTERY_PROVIDER_OWNER_PID__";
    const dockWindowPlaceholder = "__AI_BATTERY_DOCK_WINDOW__";
    const hudArgs = [process.execPath,
      hudPath,
      "--dock-console",
      "--dock-window",
      dockWindowPlaceholder,
      "--dock-position",
      placement,
      "--dock-session",
      String(sessionNumber),
      "--dock-owner-pid",
      ownerPlaceholder,
      "--dock-provider",
      "claude",
      "--dock-marker",
      markerPath
    ];
    if (workspaceHint) hudArgs.push("--dock-title-hint", workspaceHint);
    const launched = launchWindowsProviderDetached(
      hudArgs,
      process.ppid,
      "claude",
      process.cwd(),
      nativeOwnerPid
    );
    if (launched.ok) {
      const current = readJson(markerPath);
      if (!current?.attachedAt) {
        writeJsonAtomic(markerPath, {
          ...current,
          attemptedAt: new Date().toISOString(),
          ownerPid: launched.ownerPid || nativeOwnerPid,
          launcherPid: launched.launcherPid,
          stage: "launching-hud",
          parentPid: process.ppid
        });
      }
    }
    if (!launched.ok) {
      const current = readJson(markerPath);
      if (!current?.attachedAt) {
        writeJsonAtomic(markerPath, {
          attemptedAt: new Date().toISOString(),
          ownerPid: launched.ownerPid,
          stage: launched.ownerPid ? "launch-failed" : "owner-not-found",
          parentPid: process.ppid
        });
      }
    }
    return launched.ok;
  } catch {
    return false;
  }
}

function codexModeLabel(approvalPolicy, sandboxMode, collaborationMode) {
  // Mirror Claude's own indicator: label only noteworthy states and stay
  // quiet in the default ask-before-running mode. Approvals (whether Codex
  // asks) and sandbox (what it may touch) are separate axes; "auto" strictly
  // means approvals are off. Values come from the last turn_context, so a
  // mid-session switch shows up after the next message.
  if (collaborationMode === "plan") return "plan";
  if (sandboxMode === "danger-full-access") return "full access";
  if (sandboxMode === "read-only") return "read only";
  if (approvalPolicy === "never" || approvalPolicy === "on-failure") return "auto";
  return null;
}

function usageTotal(usage) {
  if (!usage) return 0;
  return [
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens
  ].reduce((sum, value) => sum + (Number(value) || 0), 0);
}

function readClaude(options = {}) {
  const running = typeof options.runningOverride === "boolean"
    ? options.runningOverride
    : isProviderRunning("claude", options.processOptions);
  if (options.capturedSnapshot) {
    const inMemory = claudeStatuslineResultFromCache(options.capturedSnapshot, claudeCachePath());
    if (inMemory) return { ...inMemory, running };
  }
  const statuslineCache = readClaudeStatuslineCache();
  if (statuslineCache) return { ...statuslineCache, running };

  const root = homePath(".claude", "projects");
  const files = listJsonlFiles(root);
  const statsPath = homePath(".claude", "stats-cache.json");

  if (!files.length) {
    return {
      provider: "claude",
      ok: false,
      running,
      error: "No Claude Code project logs found",
      root
    };
  }

  const match = latestMatchingJsonLine(files, (line) => line.includes("\"usage\""));
  const message = match?.json?.message;
  const usage = message?.usage;

  if (!usage) {
    return {
      provider: "claude",
      ok: false,
      running,
      error: "No Claude usage event found in recent logs",
      root
    };
  }

  let stats = null;
  try {
    stats = JSON.parse(fs.readFileSync(statsPath, "utf8"));
  } catch {
    stats = null;
  }

  return {
    provider: "claude",
    ok: true,
    running,
    timestamp: match.json.timestamp ?? null,
    source: match.file,
    model: message.model ?? null,
    percentRemaining: null,
    percentUsed: null,
    note: "Claude Code local logs do not expose a remaining subscription percentage",
    lastTurnTokens: usageTotal(usage),
    lastTurn: {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
      serviceTier: usage.service_tier ?? null
    },
    stats: stats
      ? {
          lastComputedDate: stats.lastComputedDate ?? null,
          totalSessions: stats.totalSessions ?? null,
          totalMessages: stats.totalMessages ?? null
        }
      : null
  };
}

let sttyColumnsMemo;

function sttyColumns() {
  if (process.platform === "win32") return null;
  if (sttyColumnsMemo !== undefined) return sttyColumnsMemo;

  let ttyFd = null;
  try {
    ttyFd = fs.openSync("/dev/tty", "r");
    const output = execFileSync("stty", ["size"], {
      encoding: "utf8",
      stdio: [ttyFd, "pipe", "ignore"],
      timeout: 100
    }).trim();
    const [, columns] = output.split(/\s+/).map((part) => Number(part));
    sttyColumnsMemo = numericColumn(columns);
    return sttyColumnsMemo;
  } catch {
    sttyColumnsMemo = null;
    return null;
  } finally {
    if (ttyFd !== null) {
      try {
        fs.closeSync(ttyFd);
      } catch {
        // Nothing to clean up if the fd was already closed by the OS.
      }
    }
  }
}

function runtimeTerminalColumns() {
  return numericColumn(process.stdout.columns) ?? sttyColumns();
}

function statusLineColumns(input, observedColumns = null) {
  const explicitColumns = numericColumn(process.env.AI_BATTERY_COLUMNS)
    ?? numericColumn(process.env.CLAUDEX_BATTERY_COLUMNS);
  if (explicitColumns) return explicitColumns;

  const runtimeColumns = runtimeTerminalColumns() ?? numericColumn(observedColumns);
  const payloadCandidates = [
    input.terminal?.columns,
    input.terminal?.cols,
    input.terminal?.width,
    input.terminal_columns,
    input.terminal_width,
    input.columns,
    input.width
  ];

  let payloadColumns = null;
  for (const candidate of payloadCandidates) {
    const columns = numericColumn(candidate);
    if (columns) {
      payloadColumns = columns;
      break;
    }
  }

  if (payloadColumns && runtimeColumns) return Math.min(payloadColumns, runtimeColumns);
  if (payloadColumns) return payloadColumns;
  if (runtimeColumns) return runtimeColumns;

  const envColumns = numericColumn(process.env.COLUMNS) ?? numericColumn(process.stdout.columns);
  if (envColumns) return envColumns;
  return 80;
}

function statusLineHeaderColumns(input, args, observedColumns = null) {
  const guard = numericGuard(process.env.AI_BATTERY_HEADER_COLUMN_GUARD)
    ?? numericGuard(process.env.CLAUDEX_BATTERY_HEADER_COLUMN_GUARD)
    ?? DEFAULT_STATUSLINE_HEADER_COLUMN_GUARD;
  return Math.max(20, statusLineColumns(input, observedColumns) - guard - (Number(args.leftPadding) || 0));
}

function statusLineUsableColumns(input, observedColumns = null) {
  const guard = numericGuard(process.env.AI_BATTERY_COLUMN_GUARD)
    ?? numericGuard(process.env.CLAUDEX_BATTERY_COLUMN_GUARD)
    ?? DEFAULT_STATUSLINE_COLUMN_GUARD;
  return Math.max(20, statusLineColumns(input, observedColumns) - guard);
}

function contextRemainingPercent(input, fallbackContext = null) {
  const context = claudeContextWindowFromStatusline(input) ?? fallbackContext;
  const remaining = context?.remainingPercentage;
  if (typeof remaining === "number") return clamp(Math.round(remaining), 0, 100);

  const used = context?.usedPercentage;
  if (typeof used === "number") return clamp(100 - Math.round(used), 0, 100);
  return null;
}

function contextLeftText(input, fallbackContext = null) {
  const remaining = contextRemainingPercent(input, fallbackContext);
  if (remaining === null) return null;
  return `${remaining}% context left`;
}

function displayPath(dir) {
  if (!dir) return "~";
  const home = userHome();
  if (dir === home) return "~";
  if (dir.startsWith(`${home}/`)) return `~/${path.relative(home, dir)}`;
  return dir;
}

function gitBranchFromDir(dir) {
  if (!dir) return null;
  const fast = readGitBranchFast(dir);
  if (fast) return fast;
  try {
    const branch = execFileSync("git", ["-C", dir, "branch", "--show-current"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 500,
      windowsHide: true
    }).trim();
    return branch || null;
  } catch {
    return null;
  }
}

function statuslineGitBranch(input) {
  const explicit = input.git?.branch
    || input.git_branch
    || input.workspace?.git_branch
    || input.workspace?.git?.branch
    || input.workspace?.branch
    || input.worktree?.branch
    || input.worktree?.original_branch
    || null;
  if (explicit) return explicit;

  const dirs = uniquePaths([
    input.workspace?.current_dir,
    input.workspace?.currentDir,
    input.cwd,
    input.current_dir,
    input.currentDir,
    input.workspace?.project_dir,
    input.workspace?.projectDir
  ].filter(Boolean));

  for (const dir of dirs) {
    const branch = gitBranchFromDir(dir);
    if (branch) return branch;
  }
  return null;
}

function normalizeEffortToken(value) {
  return String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
}

function splitHeaderModelAndEffort(rawModel, rawEffort) {
  let model = String(rawModel || "").trim();
  let effort = typeof rawEffort === "string" ? rawEffort.trim() : "";
  const knownEffortPattern = /^(?:minimal|low|med(?:ium)?|high|x-?high|extra[\s-]?high|very[\s-]?high|max|thinking)(?:[\s-]?(?:effort|reasoning|thinking))?$/i;

  while (model) {
    const match = model.match(/^(.*\S)\s*\(([^()]+)\)\s*$/);
    if (!match) break;
    const base = match[1].trim();
    const tag = match[2].trim();
    if (!base || !tag) break;
    const normalizedTag = normalizeEffortToken(tag);
    const normalizedEffort = normalizeEffortToken(effort);
    const matchesExplicitEffort = Boolean(normalizedEffort && normalizedTag === normalizedEffort);
    const matchesKnownEffort = knownEffortPattern.test(tag);
    if (!matchesExplicitEffort && !matchesKnownEffort) break;
    model = base;
    if (!effort) {
      effort = tag.replace(/\s+(?:effort|reasoning|thinking)$/i, "").trim().toLowerCase();
    }
  }

  return { model, effort: effort || null };
}

function claudeHeader(input, args, capturedClaude = null, observedColumns = null) {
  const fallbackModel = input.product === "antigravity" ? providerLabel("antigravity") : "Claude";
  const rawModel = typeof input.model === "string"
    ? input.model.trim() || fallbackModel
    : input.model?.display_name || input.model?.displayName || input.model?.id || fallbackModel;
  const rawEffort = input.model?.effort || (typeof input.effort === "string" ? input.effort : input.effort?.level) || input.effortLevel || null;
  const { model, effort } = splitHeaderModelAndEffort(rawModel, rawEffort);
  const workspaceRoot = input.workspace?.current_dir
    || input.workspace?.currentDir
    || input.cwd
    || input.current_dir
    || input.currentDir
    || input.workspace?.project_dir
    || input.workspace?.projectDir
    || "";
  const gitBranch = statuslineGitBranch(input);
  const parts = [model];
  if (effort) parts.push(effort);
  parts.push("·");
  parts.push(displayPath(workspaceRoot));
  if (gitBranch) {
    parts.push("·");
    parts.push(gitBranch);
  }
  const changes = branchChanges(workspaceRoot);
  if (changes) parts.push("·", changes);
  const context = contextLeftText(input, capturedClaude?.contextWindow ?? null);
  if (context) parts.push("·", context);
  const columns = statusLineHeaderColumns(input, args, observedColumns);
  const header = truncateMiddleVisible(parts.join(" "), columns);
  return statusColorize({ running: false }, header, args);
}

function limitResetText(limit) {
  if (!limit) return null;
  const label = shortWindow(limit.windowMinutes);
  return `${label} ${resetClock(limit)}`.padEnd(8, " ");
}

function ageText(seconds) {
  if (typeof seconds !== "number" || seconds < 60) return null;
  return `seen ${duration(seconds)} ago`;
}

function divider(args) {
  return colorize(DIVIDER, "gray", args.style);
}

function weekText(secondary) {
  const label = shortWindow(secondary.windowMinutes);
  let text = `${label} ${secondary.remainingPercent}%`;
  if (secondary.remainingPercent <= 10 && !secondary.resetPassed) {
    text += ` ${resetClock(secondary)}`;
  }
  return text;
}

function formatCodex(data, args) {
  if (!data.ok) {
    if (args.maxWidth && !args.showPaths) {
      const hasValidSecondary = args.showSecondary !== false
        && data.secondary
        && Number.isFinite(data.secondary.remainingPercent)
        && !data.secondary.resetPassed;
      if (hasValidSecondary) {
        return `${statusColorize(data, "Codex --%", args)} ${divider(args)} ${statusColorize(data, weekText(data.secondary), args)}`;
      }
      return statusColorize(data, "Codex --%", args);
    }
    return statusColorize(data, `Codex ? (${cliMessageText(data.error)})`, args);
  }

  const batteryColor = remainingColor(data.percentRemaining);
  const primary = data.primary;
  const secondary = data.secondary;
  const bits = [
    `${statusColorize(data, "Codex ", args)}${bar(data.percentRemaining, args.barWidth, batteryColor, args.style)}${statusColorize(data, ` ${Number.isFinite(data.percentRemaining) ? data.percentRemaining : "--"}%`, args)}`
  ];

  if (args.showPrimary !== false) {
    const primaryReset = limitResetText(primary);
    if (primaryReset) {
      bits.push(divider(args));
      bits.push(statusColorize(data, primaryReset, args));
    }
  }
  if (args.showSecondary !== false && secondary) {
    bits.push(divider(args));
    bits.push(statusColorize(data, weekText(secondary), args));
  }
  if (data.reachedType) {
    bits.push(statusColorize(data, `limit ${data.reachedType}`, args));
  }
  if (args.showPaths) {
    const seen = ageText(data.ageSeconds);
    if (seen) bits.push(statusColorize(data, seen, args));
    bits.push(statusColorize(data, data.source, args));
  }

  return bits.join(" ");
}

function formatClaude(data, args) {
  if (!data.ok) return statusColorize(data, args.maxWidth && !args.showPaths
    ? "Claude --%" : `Claude ? (${cliMessageText(data.error)})`, args);

  if (data.sourceType === "statusline") {
    const batteryColor = remainingColor(data.percentRemaining);
    const bits = [
      `${statusColorize(data, "Claude ", args)}${bar(data.percentRemaining, args.barWidth, batteryColor, args.style)}${statusColorize(data, ` ${Number.isFinite(data.percentRemaining) ? data.percentRemaining : "--"}%`, args)}`
    ];
    if (args.showPrimary !== false) {
      const primaryReset = limitResetText(data.primary);
      if (primaryReset) {
        bits.push(divider(args));
        bits.push(statusColorize(data, primaryReset, args));
      }
    }
    if (args.showSecondary !== false && data.secondary) {
      bits.push(divider(args));
      bits.push(statusColorize(data, weekText(data.secondary), args));
    }
    if (args.showPaths) {
      const seen = ageText(data.ageSeconds);
      if (seen) bits.push(statusColorize(data, seen, args));
      bits.push(statusColorize(data, data.source, args));
    }
    return bits.join(" ");
  }

  const bits = [
    `${statusColorize(data, "Claude ", args)}${bar(null, args.barWidth, "gray", args.style)}${statusColorize(data, " --%", args)}`
  ];
  if (args.showPrimary !== false) {
    bits.push(divider(args), statusColorize(data, "5h --:--", args));
  }
  if (args.showSecondary !== false) {
    bits.push(divider(args), statusColorize(data, "7d ---%", args));
  }

  if (args.showPaths) bits.push(statusColorize(data, data.source, args));
  return bits.join(" ");
}

function formatAntigravity(data, args) {
  const name = providerLabel("antigravity");
  if (!data.ok || typeof data.percentRemaining !== "number") {
    const amounts = data.quotas?.filter(quota => quota.remainingAmount != null)
      .map(quota => `${quota.id} ${quota.remainingAmount}`).join(" · ");
    return statusColorize(data, amounts && args.showSecondary !== false ? `${name} ${amounts}` : `${name} --%`, args);
  }
  const bits = [`${statusColorize(data, `${name} `, args)}${bar(data.percentRemaining, args.barWidth, remainingColor(data.percentRemaining), args.style)}${statusColorize(data, ` ${data.percentRemaining}%`, args)}`];
  if (args.showPrimary !== false && data.primary) {
    const label = data.primary.windowMinutes ? shortWindow(data.primary.windowMinutes) : data.primary.id;
    bits.push(divider(args), statusColorize(data, `${label} ${resetClock(data.primary)}`, args));
  }
  if (args.showSecondary !== false && data.secondary) bits.push(divider(args), statusColorize(data, weekText(data.secondary), args));
  if (args.showPaths) bits.push(statusColorize(data, data.source || antigravity.cachePath(), args));
  return bits.join(" ");
}

function compactNumber(value) {
  const number = Number(value) || 0;
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(1)}k`;
  return String(number);
}

function runningOverrideForProvider(args, provider) {
  if (args.runningProviders instanceof Set) return args.runningProviders.has(provider);
  if (args.activeProvider === provider) return true;
  return null;
}

function renderTmuxUsage(runningProviders, maxWidth) {
  const args = { provider: "all", runningProviders, style: "tmux", barWidth: 10, maxWidth, leftPadding: 0 };
  return render(collect(args), args);
}

function collect(args) {
  const results = [];
  const includeHidden = args.provider !== "all";
  if ((args.provider === "all" || args.provider === "codex") && (includeHidden || providerVisible("codex"))) {
    results.push(readCodex({
      runningOverride: runningOverrideForProvider(args, "codex"),
      includeRunning: !(args.runningProviders instanceof Set) && args.activeProvider !== "codex"
    }));
  }
  if ((args.provider === "all" || args.provider === "claude") && (includeHidden || providerVisible("claude"))) {
    results.push(readClaude({ runningOverride: runningOverrideForProvider(args, "claude") }));
  }
  if ((args.provider === "antigravity" || (args.provider === "all" && providerVisible("antigravity") && antigravityAvailable()))) {
    const agyRunningOverride = args.antigravityRunningHint ? true : runningOverrideForProvider(args, "antigravity");
    const hudLiveFallback = process.env.AI_BATTERY_HUD_LIVE_FALLBACK === "1";
    const agyData = antigravity.read({
      runningOverride: agyRunningOverride,
      accountOverride: args.antigravityAccount || null,
      allowLiveFallback: Boolean(args.allowLiveAntigravityFallback || hudLiveFallback),
      preferRecentLiveFallback: hudLiveFallback
    });
    results.push({ ...agyData, accounts: accountService.getHudAccountsSummary({ provider: "antigravity" }) });
  }
  return {
    generatedAt: new Date().toISOString(),
    results: orderResults(results, configuredProviderOrder())
  };
}

function renderLine(snapshot, args) {
  const providerDivider = `  ${colorize(PROVIDER_DIVIDER, "gray", args.style)}  `;
  return snapshot.results
    .map((result) => {
      if (result.provider === "codex") return formatCodex(result, args);
      if (result.provider === "claude") return formatClaude(result, args);
      if (result.provider === "antigravity") return formatAntigravity(result, args);
      return `${result.provider} ?`;
    })
    .join(providerDivider);
}

function renderMenuBar(snapshot) {
  const marks = {
    codex: "◎",
    claude: "✳",
    antigravity: "△"
  };
  const meter = (percent) => {
    if (typeof percent !== "number") return "";
    const width = 3;
    const exact = (clamp(percent, 0, 100) / 100) * width;
    let full = Math.round(exact);
    if (percent > 0 && full === 0) full = 1;
    return `${"▰".repeat(full)}${"▱".repeat(width - full)}`;
  };

  const parts = orderResults(snapshot.results, configuredProviderOrder())
    .map((result) => {
      const mark = marks[result.provider] || "?";
      if (!result.ok || typeof result.percentRemaining !== "number") return `${mark} --`;
      return `${mark}${meter(result.percentRemaining)} ${result.percentRemaining}%`;
    })
    .filter(Boolean);
  return parts.length ? parts.join("  ") : "AI --";
}

function renderHudState(snapshot) {
  const results = snapshot.results.filter(Boolean);
  if (results.some((result) => result.running === true)) return "foreground-running";
  if (results.some(codexBackgroundUsageRunning)) return "background-running";
  if (results.some((result) => result.provider === "codex" && result.backgroundReady === true)) return "background-ready";
  return "idle";
}

function svgEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const MENU_BAR_BRAND_ICONS = {
  // Fallback OpenAI SVG path from Wikimedia Commons ChatGPT-Logo.svg.
  codex: {
    viewBox: 320,
    color: CODEX_MENU_BAR_COLOR,
    path: "m297.06 130.97c7.26-21.79 4.76-45.66-6.85-65.48-17.46-30.4-52.56-46.04-86.84-38.68-15.25-17.18-37.16-26.95-60.13-26.81-35.04-.08-66.13 22.48-76.91 55.82-22.51 4.61-41.94 18.7-53.31 38.67-17.59 30.32-13.58 68.54 9.92 94.54-7.26 21.79-4.76 45.66 6.85 65.48 17.46 30.4 52.56 46.04 86.84 38.68 15.24 17.18 37.16 26.95 60.13 26.8 35.06.09 66.16-22.49 76.94-55.86 22.51-4.61 41.94-18.7 53.31-38.67 17.57-30.32 13.55-68.51-9.94-94.51zm-120.28 168.11c-14.03.02-27.62-4.89-38.39-13.88.49-.26 1.34-.73 1.89-1.07l63.72-36.8c3.26-1.85 5.26-5.32 5.24-9.07v-89.83l26.93 15.55c.29.14.48.42.52.74v74.39c-.04 33.08-26.83 59.9-59.91 59.97zm-128.84-55.03c-7.03-12.14-9.56-26.37-7.15-40.18.47.28 1.3.79 1.89 1.13l63.72 36.8c3.23 1.89 7.23 1.89 10.47 0l77.79-44.92v31.1c.02.32-.13.63-.38.83l-64.41 37.19c-28.69 16.52-65.33 6.7-81.92-21.95zm-16.77-139.09c7-12.16 18.05-21.46 31.21-26.29 0 .55-.03 1.52-.03 2.2v73.61c-.02 3.74 1.98 7.21 5.23 9.06l77.79 44.91-26.93 15.55c-.27.18-.61.21-.91.08l-64.42-37.22c-28.63-16.58-38.45-53.21-21.95-81.89zm221.26 51.49-77.79-44.92 26.93-15.54c.27-.18.61-.21.91-.08l64.42 37.19c28.68 16.57 38.51 53.26 21.94 81.94-7.01 12.14-18.05 21.44-31.2 26.28v-75.81c.03-3.74-1.96-7.2-5.2-9.06zm26.8-40.34c-.47-.29-1.3-.79-1.89-1.13l-63.72-36.8c-3.23-1.89-7.23-1.89-10.47 0l-77.79 44.92v-31.1c-.02-.32.13-.63.38-.83l64.41-37.16c28.69-16.55 65.37-6.7 81.91 22 6.99 12.12 9.52 26.31 7.15 40.1zm-168.51 55.43-26.94-15.55c-.29-.14-.48-.42-.52-.74v-74.39c.02-33.12 26.89-59.96 60.01-59.94 14.01 0 27.57 4.92 38.34 13.88-.49.26-1.33.73-1.89 1.07l-63.72 36.8c-3.26 1.85-5.26 5.31-5.24 9.06l-.04 89.79zm14.63-31.54 34.65-20.01 34.65 20v40.01l-34.65 20-34.65-20z"
  },
  claude: {
    viewBox: 24,
    color: CLAUDE_MENU_BAR_COLOR,
    path: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"
  }
};

const CODEX_MACOS_APP_ASAR = "/Applications/Codex.app/Contents/Resources/app.asar";
const CODEX_MENU_BAR_PNG_ASSET_RE = /^webview\/assets\/codex-app-ga-logo--[^/]+\.png$/;
const CODEX_MENU_BAR_SYMBOL_ASSET_RE = /^webview\/assets\/codex--[^/]+\.js$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let codexMenuBarPngIconPathCache;
let codexMenuBarSvgIconCache;

function readExactSync(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error("Unexpected EOF");
    offset += bytesRead;
  }
  return buffer;
}

function findAsarFile(node, matcher, prefix = "") {
  if (!node?.files || typeof node.files !== "object") return null;
  for (const [name, entry] of Object.entries(node.files)) {
    const filePath = prefix ? `${prefix}/${name}` : name;
    if (entry?.files) {
      const found = findAsarFile(entry, matcher, filePath);
      if (found) return found;
    } else if (matcher(filePath, entry)) {
      return { filePath, entry };
    }
  }
  return null;
}

function readAsarAssetBuffer(asarPath, matcher, maxSize = 128 * 1024) {
  if (!fs.existsSync(asarPath)) return null;

  let fd = null;
  try {
    fd = fs.openSync(asarPath, "r");
    const prefix = readExactSync(fd, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const headerLength = prefix.readUInt32LE(12);
    if (headerLength <= 0 || headerLength > headerSize || headerLength > 16 * 1024 * 1024) return null;

    const header = JSON.parse(readExactSync(fd, headerLength, 16).toString("utf8"));
    const found = findAsarFile(header, matcher);
    if (!found) return null;

    const offset = Number(found.entry.offset);
    const size = Number(found.entry.size);
    if (
      !Number.isSafeInteger(offset)
      || !Number.isSafeInteger(size)
      || offset < 0
      || size <= 0
      || size > maxSize
    ) {
      return null;
    }

    return readExactSync(fd, size, 8 + headerSize + offset);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors while falling back to the bundled SVG path.
      }
    }
  }
}

function readAsarAsset(asarPath, matcher, maxSize) {
  const buffer = readAsarAssetBuffer(asarPath, matcher, maxSize);
  return buffer ? buffer.toString("utf8") : null;
}

function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length >= PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

function codexMenuBarPngIconPath() {
  if (codexMenuBarPngIconPathCache !== undefined) return codexMenuBarPngIconPathCache;
  codexMenuBarPngIconPathCache = null;

  if (process.env.AI_BATTERY_CODEX_ICON && fs.existsSync(process.env.AI_BATTERY_CODEX_ICON)) {
    codexMenuBarPngIconPathCache = process.env.AI_BATTERY_CODEX_ICON;
    return codexMenuBarPngIconPathCache;
  }
  if (process.platform !== "darwin") return codexMenuBarPngIconPathCache;

  const sourceStat = safeStat(CODEX_MACOS_APP_ASAR);
  if (!sourceStat) return codexMenuBarPngIconPathCache;

  for (const root of [stateDir(), path.join(os.tmpdir(), "ai-battery")]) {
    const outputPath = path.join(root, "codex-menu-bar-transparent.png");
    try {
      const outputStat = safeStat(outputPath);
      if (outputStat && outputStat.mtimeMs >= sourceStat.mtimeMs && outputStat.size > 0) {
        codexMenuBarPngIconPathCache = outputPath;
        return codexMenuBarPngIconPathCache;
      }
    } catch {
      // Try extracting a fresh copy below.
    }
  }

  const icon = readAsarAssetBuffer(CODEX_MACOS_APP_ASAR, (filePath) => CODEX_MENU_BAR_PNG_ASSET_RE.test(filePath), 1024 * 1024);
  if (!isPngBuffer(icon)) return codexMenuBarPngIconPathCache;

  for (const root of [stateDir(), path.join(os.tmpdir(), "ai-battery")]) {
    const outputPath = path.join(root, "codex-menu-bar-transparent.png");
    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(outputPath, icon);
      fs.utimesSync(outputPath, sourceStat.atime, sourceStat.mtime);
      codexMenuBarPngIconPathCache = outputPath;
      return codexMenuBarPngIconPathCache;
    } catch {
      // Fall back to the next writable location, then to the inline SVG path.
    }
  }

  return codexMenuBarPngIconPathCache;
}

function extractCodexMenuBarSvgIcon(source) {
  const matches = [...String(source || "").matchAll(/(?:(fillRule:`evenodd`,clipRule:`evenodd`,))?d:`([^`]+)`,fill:`currentColor`/g)];
  if (matches.length < 3) return null;
  return {
    viewBox: 20,
    color: CODEX_MENU_BAR_COLOR,
    paths: matches.slice(0, 3).map((match) => ({
      d: match[2],
      fillRule: match[1] ? "evenodd" : null,
      clipRule: match[1] ? "evenodd" : null
    }))
  };
}

function codexMenuBarSvgIcon() {
  if (codexMenuBarSvgIconCache !== undefined) return codexMenuBarSvgIconCache;
  codexMenuBarSvgIconCache = null;
  if (process.platform !== "darwin") return codexMenuBarSvgIconCache;

  const source = readAsarAsset(CODEX_MACOS_APP_ASAR, (filePath) => CODEX_MENU_BAR_SYMBOL_ASSET_RE.test(filePath));
  const icon = extractCodexMenuBarSvgIcon(source);
  if (icon) codexMenuBarSvgIconCache = icon;
  return codexMenuBarSvgIconCache;
}

function imageDataUri(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === ".svg" ? "image/svg+xml" : "image/png";
  return `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
}

function menuBatteryColor(percent, running = true) {
  if (!running) return MENU_DIM_TEXT;
  if (typeof percent !== "number") return MENU_BAR_WHITE;
  if (percent <= 20) return MENU_BAR_DANGER;
  if (percent <= 40) return MENU_BAR_WARNING;
  return MENU_DETAIL_GREEN;
}

function resolveCodexMenuBarColor(codexIcon) {
  const mode = String(codexIcon || process.env.AI_BATTERY_CODEX_ICON_COLOR || "").trim().toLowerCase();
  if (mode === "black") return "#000000";
  if (mode === "white") return "#FFFFFF";
  return CODEX_MENU_BAR_COLOR;
}

function renderMenuBarSvgIcon(icon, x, y, height, colorOverride = null) {
  const scale = height / icon.viewBox;
  const paths = icon.paths || [{ d: icon.path }];
  const fillColor = colorOverride || icon.color;
  const renderedPaths = paths.map((iconPath) => {
    const ruleAttrs = [
      iconPath.fillRule ? ` fill-rule="${iconPath.fillRule}"` : "",
      iconPath.clipRule ? ` clip-rule="${iconPath.clipRule}"` : ""
    ].join("");
    return `<path d="${iconPath.d}" fill="${fillColor}"${ruleAttrs}/>`;
  }).join("");
  return `<g transform="translate(${x} ${y}) scale(${scale})">${renderedPaths}</g>`;
}

function menuBarImageIcon(provider, x, y, { codexIcon = null } = {}) {
  if (provider === "antigravity") {
    const svg = fs.readFileSync(path.join(scriptDir(), "..", "docs", "antigravity-icon.svg"), "utf8");
    return svg.replace(/<svg\b[^>]*>/, `<svg x="${x}" y="${y}" width="19" height="19" viewBox="0 0 180 180" fill="none" xmlns="http://www.w3.org/2000/svg">`);
  }
  const height = provider === "codex" ? 19 : 17;
  const iconY = provider === "codex" ? y - 0.5 : y;
  const codexColor = resolveCodexMenuBarColor(codexIcon);
  if (provider === "codex" && codexColor !== "#000000") {
    const pngIconPath = codexMenuBarPngIconPath();
    if (pngIconPath) {
      return `<image x="${x}" y="${iconY}" width="${height}" height="${height}" href="${imageDataUri(pngIconPath)}"/>`;
    }
  }

  const icon = provider === "codex"
    ? (codexMenuBarSvgIcon() || MENU_BAR_BRAND_ICONS.codex)
    : (MENU_BAR_BRAND_ICONS[provider] || MENU_BAR_BRAND_ICONS.codex);
  return renderMenuBarSvgIcon(icon, x, iconY, height, provider === "codex" ? codexColor : null);
}

function renderMenuBarImage(snapshot, { codexIcon = null, text = null } = {}) {
  const startX = 0;
  const endPadding = 0;
  const providerWidth = 56;
  const providerContentWidth = 48;
  const height = 24;
  const textMode = String(text || process.env.AI_BATTERY_PANEL_TEXT || "white").trim().toLowerCase();
  const darkText = textMode === "black" || textMode === "dark";
  const effectiveCodexIcon = codexIcon || (darkText ? "black" : null);
  const visibleResults = orderResults(snapshot.results.filter(Boolean), configuredProviderOrder());
  const width = visibleResults.length
    ? startX + ((visibleResults.length - 1) * providerWidth) + providerContentWidth + endPadding
    : 54;
  const items = [];

  visibleResults.forEach((result, index) => {
    const x = startX + (index * providerWidth);
    const running = result.running === true;
    const percent = typeof result.percentRemaining === "number" ? clamp(result.percentRemaining, 0, 100) : null;
    const meterX = x + 23;
    const meterY = 3;
    const meterWidth = 24;
    const meterHeight = 5;
    const meterStroke = 1;
    const meterInnerX = meterX + 2;
    const meterInnerY = meterY + 2;
    const meterInnerWidth = meterWidth - 4;
    const meterInnerHeight = meterHeight - 3;
    const fillWidth = percent === null ? 0 : Math.max(percent > 0 ? 2 : 0, Math.round((percent / 100) * meterInnerWidth));
    const fill = darkText && (!running || typeof percent !== "number") ? "#5C5C66" : menuBatteryColor(percent, running);
    const label = percent === null ? "--" : `${Math.round(percent)}%`;
    const labelX = meterX + (meterWidth / 2);
    const textFill = darkText
      ? (running ? "#141418" : "#5C5C66")
      : (running ? MENU_BAR_WHITE : MENU_DIM_TEXT);
    const outlineStroke = darkText ? "#141418" : MENU_BAR_WHITE;
    const outlineOpacity = running ? MENU_BAR_OUTLINE_OPACITY : MENU_DIM_OUTLINE_OPACITY;

    items.push(menuBarImageIcon(result.provider, x, 3, { codexIcon: effectiveCodexIcon }));
    items.push(`<rect x="${meterX + 0.5}" y="${meterY + 0.5}" width="${meterWidth - 1}" height="${meterHeight}" rx="2.5" fill="none" stroke="${outlineStroke}" stroke-opacity="${outlineOpacity}" stroke-width="${meterStroke}"/>`);
    if (fillWidth > 0) {
      items.push(`<rect x="${meterInnerX}" y="${meterInnerY}" width="${fillWidth}" height="${meterInnerHeight}" rx="0.5" fill="${fill}"/>`);
    }
    items.push(`<text x="${labelX}" y="21.5" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Ubuntu', 'Noto Sans', sans-serif" font-size="10.5" font-weight="700" fill="${textFill}">${svgEscape(label)}</text>`);
  });

  if (!items.length) {
    items.push(`<text x="9" y="16" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Ubuntu', 'Noto Sans', sans-serif" font-size="11" font-weight="650" fill="${darkText ? "#141418" : MENU_BAR_WHITE}">AI --</text>`);
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" text-rendering="geometricPrecision" shape-rendering="geometricPrecision">`,
    ...items,
    "</svg>",
    ""
  ].join("\n");

  for (const root of [stateDir(), path.join(os.tmpdir(), "ai-battery")]) {
    const filePath = path.join(root, "macos-menu-bar.svg");
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, svg, "utf8");
      return filePath;
    } catch {
      // Fall back to the next writable location.
    }
  }
  throw new Error("Could not write macOS menu bar image");
}

function menuDetailLimitParts(limit) {
  if (!limit) return null;
  const label = limit.windowMinutes ? shortWindow(limit.windowMinutes) : limit.id || "?";
  if (label === "5h") return { label, value: resetClock(limit) };
  if (typeof limit.remainingPercent === "number") return { label, value: `${limit.remainingPercent}%` };
  return { label, value: resetClock(limit) };
}

function menuDetailLimitText(limit) {
  const parts = menuDetailLimitParts(limit);
  return parts ? `${parts.label} ${parts.value}` : null;
}

function menuDetailMetaText(result) {
  const parts = [
    menuDetailLimitText(result.primary),
    menuDetailLimitText(result.secondary)
  ].filter(Boolean);
  return parts.join("   ");
}

function shortAgeText(timestamp) {
  const seconds = cacheAgeSeconds(timestamp);
  if (typeof seconds !== "number") return null;
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toISOString().slice(0, 10);
}

function codexBackgroundUsageRunning(result) {
  if (result?.provider !== "codex" || result.running === true) return false;
  if (result.usageUpdate?.background !== true) return false;
  const seconds = cacheAgeSeconds(result.usageUpdate?.timestamp ?? result.timestamp ?? null);
  return typeof seconds === "number" && seconds <= BACKGROUND_USAGE_RUNNING_SECONDS;
}

function menuDetailUsageUpdateText(result) {
  if (result.provider !== "codex" || result.running === true) return null;
  if (codexBackgroundUsageRunning(result)) {
    const timestamp = result.usageUpdate?.timestamp ?? result.timestamp ?? null;
    const age = shortAgeText(timestamp);
    if (age) return `local idle · background running · updated ${age}`;
  }
  if (result.backgroundReady === true) return "local idle · background ready";
  return null;
}

function renderMenuDetailImage(snapshot) {
  const visibleResults = orderResults(snapshot.results.filter(Boolean), configuredProviderOrder());
  const rows = visibleResults.length ? visibleResults : [{ provider: "ai", ok: false }];
  const width = 404;
  const usageTexts = rows.map(menuDetailUsageUpdateText);
  const hasUsageText = usageTexts.some(Boolean);
  const rowHeight = hasUsageText ? 46 : 36;
  const verticalPadding = 8;
  const height = (rows.length * rowHeight) + (verticalPadding * 2);
  const font = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Ubuntu', 'Noto Sans', sans-serif";
  const barX = 86;
  const barWidth = 120;
  const barHeight = 8;
  const pctRightX = 250;
  const primaryLabelX = 268;
  const primaryValueX = 288;
  const secondaryLabelX = 338;
  const secondaryValueRightX = width - 14;
  const items = [];

  rows.forEach((result, index) => {
    const y = verticalPadding + (index * rowHeight);
    const baseline = y + (hasUsageText ? 19 : 22);
    const usageBaseline = y + 38;
    const usageText = usageTexts[index];
    const provider = providerLabel(result.provider);
    const running = result.running === true;
    const percent = typeof result.percentRemaining === "number" ? clamp(result.percentRemaining, 0, 100) : null;
    const fillWidth = percent === null ? 0 : Math.max(percent > 0 ? 3 : 0, Math.round((percent / 100) * barWidth));
    const fill = menuBatteryColor(percent, running);
    const percentText = percent === null ? "--%" : `${Math.round(percent)}%`;
    const primaryParts = result.ok ? menuDetailLimitParts(result.primary) : null;
    const secondaryParts = result.ok ? menuDetailLimitParts(result.secondary) : null;
    const barY = baseline - barHeight;
    const primaryFill = running ? "#F5F5F7" : MENU_DIM_TEXT;
    const metaFill = running ? MENU_DIM_TEXT : "#8E8E93";
    const trackOpacity = running ? "0.10" : "0.06";
    const outlineOpacity = running ? MENU_DETAIL_OUTLINE_OPACITY : MENU_DIM_OUTLINE_OPACITY;

    items.push(`<text x="14" y="${baseline}" font-family="${font}" font-size="13" font-weight="650" fill="${primaryFill}">${svgEscape(provider)}</text>`);
    items.push(`<rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="4" fill="#FFFFFF" fill-opacity="${trackOpacity}" stroke="#FFFFFF" stroke-opacity="${outlineOpacity}" stroke-width="1"/>`);
    if (fillWidth > 0) {
      items.push(`<rect x="${barX}" y="${barY}" width="${fillWidth}" height="${barHeight}" rx="4" fill="${fill}"/>`);
    }
    items.push(`<text x="${pctRightX}" y="${baseline}" text-anchor="end" font-family="${font}" font-size="13" font-weight="700" fill="${primaryFill}">${svgEscape(percentText)}</text>`);
    if (!result.ok) {
      items.push(`<text x="${secondaryValueRightX}" y="${baseline}" text-anchor="end" font-family="${font}" font-size="13" font-weight="550" fill="${metaFill}">unavailable</text>`);
    } else {
      if (primaryParts) {
        const valueX = primaryParts.label.length > 2 ? primaryLabelX + Math.max(21, primaryParts.label.length * 8 + 6) : primaryValueX;
        items.push(`<text x="${primaryLabelX}" y="${baseline}" font-family="${font}" font-size="12.5" font-weight="500" fill="${metaFill}">${svgEscape(primaryParts.label)}</text>`);
        items.push(`<text x="${valueX}" y="${baseline}" font-family="${font}" font-size="13" font-weight="550" fill="${metaFill}">${svgEscape(primaryParts.value)}</text>`);
      }
      if (secondaryParts) {
        items.push(`<text x="${secondaryLabelX}" y="${baseline}" font-family="${font}" font-size="12.5" font-weight="500" fill="${metaFill}">${svgEscape(secondaryParts.label)}</text>`);
        items.push(`<text x="${secondaryValueRightX}" y="${baseline}" text-anchor="end" font-family="${font}" font-size="13" font-weight="550" fill="${metaFill}">${svgEscape(secondaryParts.value)}</text>`);
      }
    }
    if (usageText) {
      items.push(`<text x="${secondaryValueRightX}" y="${usageBaseline}" text-anchor="end" font-family="${font}" font-size="10.5" font-weight="500" fill="#8E8E93">${svgEscape(usageText)}</text>`);
    }
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    ...items,
    "</svg>",
    ""
  ].join("\n");

  for (const root of [stateDir(), path.join(os.tmpdir(), "ai-battery")]) {
    const filePath = path.join(root, "macos-menu-detail.svg");
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, svg, "utf8");
      return filePath;
    } catch {
      // Fall back to the next writable location.
    }
  }
  throw new Error("Could not write macOS menu detail image");
}

function railProviderTag(provider) {
  if (provider === "codex") return "CDX";
  if (provider === "claude") return "CLD";
  if (provider === "antigravity") return "AGY";
  return "AI";
}

function railProviderTagColor(provider, running, darkText = false) {
  if (provider === "antigravity") {
    if (darkText) return running ? "#2563EB" : "#4B76C8";
    return running ? "#60A5FA" : "#4C84CC";
  }
  if (provider === "claude") {
    if (darkText) return running ? "#D97706" : "#B47030";
    return running ? "#F97316" : "#CC6E2A";
  }
  if (darkText) return running ? "#141418" : "#5C5C66";
  return running ? "#FFFFFF" : "#CCCCD4";
}

function railWindowParts(limit, fallbackLabel, fallbackValue, preferPercent = false) {
  if (!limit) return { label: fallbackLabel, value: fallbackValue };
  const label = limit.windowMinutes ? shortWindow(limit.windowMinutes) : (limit.id || fallbackLabel);
  const value = preferPercent
    ? (typeof limit.remainingPercent === "number" ? `${Math.round(limit.remainingPercent)}%` : resetClock(limit))
    : (label === "5h" ? resetClock(limit) : (typeof limit.remainingPercent === "number" ? `${Math.round(limit.remainingPercent)}%` : resetClock(limit)));
  return { label, value: value || fallbackValue };
}

function renderRailImage(snapshot, { scale = 1, backdrop = false, text = null } = {}) {
  const safeScale = Number.isFinite(Number(scale)) ? clamp(Number(scale), 0.5, 3) : 1;
  const textMode = String(text || process.env.AI_BATTERY_RAIL_TEXT || "white").trim().toLowerCase();
  const darkText = textMode === "black" || textMode === "dark";
  const visibleResults = orderResults(snapshot.results.filter(Boolean), configuredProviderOrder());
  const width = 44;
  const padY = 8;
  const tagH = 14;
  const tagGap = 3;
  const batH = 30;
  const batGap = 3;
  const pctH = 14;
  const pctGap = 2;
  const lblH = 10;
  const valH = 12;
  const pairGap = 3;
  const divGap = 11;
  const blockH = (tagH + tagGap) + (batH + batGap) + (pctH + pctGap) + (lblH + valH + pairGap) + (lblH + valH);
  const count = Math.max(1, visibleResults.length);
  const height = (padY * 2) + (count * blockH) + (Math.max(0, count - 1) * divGap);
  const scaledWidth = Math.max(24, Math.round(width * safeScale));
  const scaledHeight = Math.max(32, Math.round(height * safeScale));
  const centerX = width / 2;
  const sansFont = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Ubuntu', 'Noto Sans', sans-serif";
  const monoFont = "'SF Mono', 'Cascadia Mono', 'JetBrains Mono', 'Ubuntu Mono', monospace";
  const items = backdrop
    ? [`<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8" fill="#1C1C20" fill-opacity="0.92" stroke="#44444A" stroke-width="1"/>`]
    : [];

  if (!visibleResults.length) {
    items.push(`<text x="${centerX}" y="${Math.round(height / 2) + 4}" text-anchor="middle" font-family="${monoFont}" font-size="10.5" font-weight="700" fill="${darkText ? "#6C6C74" : "#9A9AA4"}">AI--</text>`);
  } else {
    let y = padY;
    visibleResults.forEach((result, index) => {
      if (index > 0) {
        const divY = y + Math.floor(divGap / 2) + 0.5;
        items.push(`<line x1="6" y1="${divY}" x2="${width - 6}" y2="${divY}" stroke="${darkText ? "#AAAAB4" : "#4A4A54"}" stroke-width="1"/>`);
        y += divGap;
      }
      const running = result.running === true;
      const percent = typeof result.percentRemaining === "number" ? clamp(result.percentRemaining, 0, 100) : null;
      const primaryColor = running
        ? (darkText ? "#141418" : "#F5F5F7")
        : (darkText ? "#6C6C74" : "#9A9AA4");
      const mutedColor = darkText ? "#787880" : "#80808A";
      const trackColor = darkText ? "#B4B4BC" : "#54545E";
      const tag = railProviderTag(result.provider);
      const tagColor = railProviderTagColor(result.provider, running, darkText);

      items.push(`<text x="${centerX}" y="${y + 11}" text-anchor="middle" font-family="${monoFont}" font-size="11.5" font-weight="700" fill="${tagColor}">${svgEscape(tag)}</text>`);
      y += tagH + tagGap;

      items.push(`<rect x="${centerX - 1}" y="${y}" width="2" height="${batH}" rx="1" fill="${trackColor}"/>`);
      if (percent !== null) {
        const fillH = percent > 0 ? Math.max(2, Math.round((percent / 100) * batH)) : 0;
        if (fillH > 0) {
          const fillColor = menuBatteryColor(percent, running);
          items.push(`<rect x="${centerX - 4}" y="${y + batH - fillH}" width="8" height="${fillH}" rx="1.5" fill="${fillColor}"/>`);
        }
      }
      y += batH + batGap;

      const pctText = percent === null ? "--%" : `${Math.round(percent)}%`;
      const pctColor = running ? menuBatteryColor(percent, true) : primaryColor;
      items.push(`<text x="${centerX}" y="${y + 11}" text-anchor="middle" font-family="${sansFont}" font-size="10.5" font-weight="700" fill="${pctColor}">${svgEscape(pctText)}</text>`);
      y += pctH + pctGap;

      const primary = railWindowParts(result.primary, "5h", "--:--", false);
      items.push(`<text x="${centerX}" y="${y + 8}" text-anchor="middle" font-family="${sansFont}" font-size="8.5" font-weight="500" fill="${mutedColor}">${svgEscape(primary.label)}</text>`);
      y += lblH;
      items.push(`<text x="${centerX}" y="${y + 10}" text-anchor="middle" font-family="${monoFont}" font-size="9.5" font-weight="500" fill="${primaryColor}">${svgEscape(primary.value)}</text>`);
      y += valH + pairGap;

      const secondary = railWindowParts(result.secondary, "7d", "--%", true);
      items.push(`<text x="${centerX}" y="${y + 8}" text-anchor="middle" font-family="${sansFont}" font-size="8.5" font-weight="500" fill="${mutedColor}">${svgEscape(secondary.label)}</text>`);
      y += lblH;
      items.push(`<text x="${centerX}" y="${y + 10}" text-anchor="middle" font-family="${monoFont}" font-size="9.5" font-weight="500" fill="${primaryColor}">${svgEscape(secondary.value)}</text>`);
      y += valH;
    });
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${scaledWidth}" height="${scaledHeight}" viewBox="0 0 ${width} ${height}" text-rendering="geometricPrecision" shape-rendering="geometricPrecision">`,
    ...items,
    "</svg>",
    ""
  ].join("\n");

  for (const root of [stateDir(), path.join(os.tmpdir(), "ai-battery")]) {
    const filePath = path.join(root, "hud-rail.svg");
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, svg, "utf8");
      return filePath;
    } catch {
      // Fall back to the next writable location.
    }
  }
  throw new Error("Could not write HUD rail image");
}

function desktopHudSnapshot(provider = "all", { codexIcon = null } = {}) {
  const args = parseArgs(["--provider", provider]);
  const snapshot = collect(args);
  const orderedResults = orderResults(snapshot.results.filter(Boolean), configuredProviderOrder());
  return {
    generatedAt: snapshot.generatedAt,
    state: renderHudState(snapshot),
    panelImage: renderMenuBarImage(snapshot, { codexIcon }),
    detailImage: renderMenuDetailImage(snapshot),
    railImage: renderRailImage(snapshot),
    text: renderLine(snapshot, { ...args, style: "plain" }),
    rows: orderedResults.map((result) => ({
      provider: result.provider,
      label: providerLabel(result.provider),
      ok: result.ok === true,
      percent: typeof result.percentRemaining === "number" ? clamp(result.percentRemaining, 0, 100) : null,
      running: result.running === true,
      primary: result.ok ? menuDetailLimitParts(result.primary) : null,
      secondary: result.ok ? menuDetailLimitParts(result.secondary) : null,
      meta: result.ok ? menuDetailMetaText(result) : "unavailable",
      activity: menuDetailUsageUpdateText(result),
      error: result.error ? cliMessageText(result.error) : null,
      accounts: result.accounts || accountService.getHudAccountsSummary({ provider: result.provider })
    }))
  };
}

function applyLeftPadding(output, args) {
  const padding = Math.max(0, Number(args.leftPadding) || 0);
  if (!padding) return output;
  const prefix = " ".repeat(padding);
  return String(output)
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function render(snapshot, args) {
  const configuredLang = normalizeLanguage(process.env.AI_BATTERY_LANG, null) || readConfiguredLanguage(process.env) || "auto";
  snapshot = { ...snapshot, ...(args.json ? { language: configuredLang } : {}), results: orderResults(snapshot.results, configuredProviderOrder()) };
  if (args.json) return JSON.stringify(snapshot, null, 2);
  if (args.hudState) return renderHudState(snapshot);
  if (args.menuBarImage) return renderMenuBarImage(snapshot, { codexIcon: args.codexIcon, text: args.panelText });
  if (args.menuDetailImage) return renderMenuDetailImage(snapshot);
  if (args.railImage) return renderRailImage(snapshot, { scale: args.railScale, text: args.railText });
  if (args.menuBar) return renderMenuBar(snapshot);

  const maxWidth = args.maxWidth
    ? Math.max(1, args.maxWidth - (Number(args.leftPadding) || 0))
    : null;

  if (args.maxWidth) {
    // Use exact 10%, 20% or 25% steps. Keep 5h reset times after dropping
    // weekly detail, before spending the available space on longer bars.
    const barWidth = Math.max(4, Number(args.barWidth) || 10);
    const widths = [10, 5, 4].filter(width => width <= barWidth);
    const fullWidth = widths[0];
    const shortWidth = widths.find(width => width <= 5);
    const candidates = [
      { barWidth: fullWidth, showPrimary: true, showSecondary: true },
      ...(fullWidth !== shortWidth ? [{ barWidth: shortWidth, showPrimary: true, showSecondary: true }] : []),
      { barWidth: shortWidth, showPrimary: true, showSecondary: false },
      ...widths.map(barWidth => ({ barWidth, showPrimary: false, showSecondary: false }))
    ];
    for (const candidate of candidates) {
      const line = renderLine(snapshot, { ...args, ...candidate });
      if (visibleWidth(line) <= maxWidth) return applyLeftPadding(line, args);
    }
    // A split pane can be too narrow even for the minimum bars. Retain both
    // names and readings rather than letting the one-row terminal wrap away
    // a provider. Detailed errors remain available in diagnostics.
    const readings = snapshot.results.map((result) => {
      const percent = result.ok && Number.isFinite(result.percentRemaining) ? `${result.percentRemaining}%` : "--%";
      const name = providerLabel(result.provider);
      return statusColorize(result, `${name} ${percent}`, args);
    }).join(` ${colorize(PROVIDER_DIVIDER, "gray", args.style)} `);
    return applyLeftPadding(readings, args);
  }

  return applyLeftPadding(renderLine(snapshot, args), args);
}

function printTeardownResult(result) {
  console.log(formatResetResult(result, {
    failed: teardownResultFailed(result),
    wrapped: runningInsideAiBatteryCodexWrapper()
  }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(packageInfo().version);
    return;
  }
  if (args.help) {
    printHelp(args.helpTopic || (args.watch ? "watch" : ""));
    return;
  }

  if (args.command === "acc" || args.command === "account" || args.command === "accounts") {
    await runAccountCli({ command: args.command, rest: args.rest, accountService });
    return;
  }

  if (args.command === "lang") {
    let wantJson = false;
    const positionals = [];
    for (const token of args.rest) {
      if (token === "--json") wantJson = true;
      else if (token.startsWith("-")) throw cliError(`Unknown option: ${token}.`, `알 수 없는 옵션: ${token}.`, "lang");
      else positionals.push(token);
    }
    if (positionals.length > 1) {
      throw cliError(`Unexpected argument: ${positionals[1]}.`, `불필요한 인자: ${positionals[1]}.`, "lang");
    }
    if (!positionals.length) {
      const display = readDisplayConfig({ strict: true });
      const active = cliLanguage();
      const payload = { ok: true, language: display.language, active, displayConfigPath: displayConfigPath() };
      if (wantJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        const ko = active === "ko";
        console.log(display.language === "auto"
          ? (ko ? `언어: auto (현재 감지됨: ${active})` : `Language: auto (active: ${active})`)
          : (ko ? `언어: ${display.language}` : `Language: ${display.language}`));
      }
      return;
    }
    const nextLang = normalizeLanguage(positionals[0], null);
    if (!nextLang) {
      throw invalidChoice("language", LANGUAGES.join(", "), "lang");
    }
    const updated = updateDisplayConfig({ language: nextLang });
    const active = cliLanguage();
    const payload = { ok: true, language: updated.language, active, displayConfigPath: displayConfigPath() };
    if (wantJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const ko = active === "ko";
      console.log(updated.language === "auto"
        ? (ko ? `언어를 자동(auto)으로 설정했습니다 (현재: ${active}).` : `Language set to auto (active: ${active}).`)
        : (ko ? `언어를 ${updated.language}(으)로 설정했습니다.` : `Language set to ${updated.language}.`));
    }
    return;
  }

  if (args.command === "setup") {
    const result = runSetup(args);
    const failed = setupResultFailed(result);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatSetupResult(result, {
        failed,
        reloadCommand: sourcePathCommand(result.codex?.path?.rcPath),
        restartNote: result.codex?.ok && !result.codex.wrapperSetupSkipped ? codexRestartNote() : null
      }));
    }
    if (failed) process.exitCode = 1;
    return;
  }

  if (args.command === "config") {
    const display = readDisplayConfig({ strict: true });
    if (!args.providerOrder && !args.barPosition && !args.json && canEditConfig()) {
      const edited = await editDisplayConfig(display, { color: args.style !== "plain" && !Object.hasOwn(process.env, "NO_COLOR") });
      if (!edited) {
        console.log(cliText("Configuration cancelled.", "설정을 취소했습니다."));
        return;
      }
      // Merge only changed fields inside the lock so concurrent edits survive.
      const saveBarPosition = edited.barPositionChanged || edited.positionTabVisited;
      const latest = updateDisplayConfig({
        ...(edited.orderChanged ? { providerOrder: edited.providerOrder } : {}),
        providers: edited.providerChanges,
        ...(saveBarPosition ? { barPosition: edited.barPosition } : {}),
        ...(edited.sidebarWidthChanged ? { sidebarWidth: edited.sidebarWidth } : {})
      });
      if ((saveBarPosition || edited.sidebarWidthChanged) && (process.platform === "win32" || isWsl())) {
        const effectiveWtPos = latest.splitBarPosition || latest.barPosition;
        if (effectiveWtPos !== "off" && (!latest.splitBarPosition || edited.sidebarWidthChanged)) {
          updateWtFragmentPosition({ position: effectiveWtPos, sidebarWidth: latest.sidebarWidth });
        }
      }
      if (["top", "left", "right"].includes(latest.barPosition)) {
        ensureCliPositionWrappers(["claude", "antigravity"], { updateShellPath: true });
      }
      const visible = latest.providerOrder.filter(provider => latest.providers[provider] !== false).map(providerLabel);
      console.log(`${cliText("Display settings saved", "표시 설정 저장")}: ${visible.join(" → ") || cliText("All hidden", "모두 숨김")}`);
      const posLabel = ({
        off: cliText("off", "표시 안 함 (off)"),
        bottom: cliText("bottom", "하단 (bottom)"),
        top: cliText("top", "상단 (top)"),
        left: cliText("left", "좌측 (left)"),
        right: cliText("right", "우측 (right)")
      })[latest.barPosition] || latest.barPosition;
      console.log(`${cliText("Bar position", "상태바 위치")}: ${posLabel}${latest.barPosition !== "off" && latest.splitBarPosition && latest.splitBarPosition !== latest.barPosition ? ` (${cliText("split", "통합 바")}: ${latest.splitBarPosition})` : ""}`);
      return;
    }
    const current = (args.providerOrder || args.barPosition)
      ? updateDisplayConfig({
        ...(args.providerOrder ? { providerOrder: args.providerOrder } : {}),
        ...(args.barPosition ? { barPosition: args.barPosition } : {})
      })
      : display;
    if (args.barPosition && current.barPosition !== "off" && !current.splitBarPosition && (process.platform === "win32" || isWsl())) {
      updateWtFragmentPosition({ position: current.barPosition, sidebarWidth: current.sidebarWidth });
    }
    if (args.barPosition && ["top", "left", "right"].includes(current.barPosition)) {
      ensureCliPositionWrappers(["claude", "antigravity"], { updateShellPath: true });
    }
    const result = {
      configPath: configPath(),
      displayConfigPath: displayConfigPath(),
      providerOrder: normalizeOrder(current.providerOrder, PROVIDERS),
      providers: Object.fromEntries(PROVIDERS.map(provider => [provider, current.providers[provider] !== false])),
      barPosition: current.barPosition,
      splitBarPosition: current.barPosition === "off" ? "off" : (current.splitBarPosition || current.barPosition),
      sidebarWidth: current.sidebarWidth
    };
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`${cliText("Display settings", "표시 설정")}: ${result.providerOrder.map(provider => `${providerLabel(provider)}${result.providers[provider] ? "" : cliText(" (hidden)", " (숨김)")}`).join(" → ")}`);
      console.log(`${cliText("Bar position", "상태바 위치")}: ${result.barPosition}${result.barPosition !== "off" && current.splitBarPosition && current.splitBarPosition !== result.barPosition ? ` (${cliText("split", "통합 바")}: ${current.splitBarPosition})` : ""}`);
      if (!args.providerOrder && !args.barPosition) {
        console.log(cliText("Run ai-battery config in a terminal: arrows reorder, Space shows/hides, Tab switches to bar position, Enter saves, Esc cancels.", "터미널에서 ai-battery config를 실행하세요: 방향키 순서 이동 · Space 표시/숨김 · Tab 상태바 위치 전환 · Enter 저장 · Esc 취소"));
        console.log(`${cliText("Or use", "명령으로 변경")}: ai-battery config --provider-order ${result.providerOrder.map(provider => provider === "antigravity" ? "gemini" : provider).join(",")} --position ${result.barPosition}`);
      }
    }
    return;
  }

  if (args.command === "reset") {
    const result = runTeardown(args);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!args.silent) {
      printTeardownResult(result);
    }
    if (teardownResultFailed(result)) process.exitCode = 1;
    return;
  }

  if (args.command === "doctor") {
    const result = await runDoctor();
    console.log(args.json ? JSON.stringify(result, null, 2) : formatDoctorResult(result));
    return;
  }

  if (args.command === "hud") {
    const result = runHud(args);
    process.exit(result.status ?? 0);
  }

  if (args.refreshProcesses) {
    scanProcessCommands({ forceRefresh: true });
    return;
  }

  if (args.sharedBarState) {
    const { root, context } = JSON.parse(Buffer.from(args.sharedBarState, "base64").toString("utf8"));
    if (!root || !validBarContext(context)) throw new Error("Invalid shared bar context");
    const isAlive = createCrossOsSessionAlive({ root, context });
    const sessions = listActiveAiSessions({ root, context, isAlive });
    const runningProviders = new Set(sessions.map(session => session.provider));
    console.log(JSON.stringify({
      ...collect({ ...args, runningProviders }),
      sharedBar: {
        sessionCount: sessions.length,
        mode: resolveSplitBarMode().mode,
        position: readConfiguredSplitBarPosition()
      }
    }));
    return;
  }

  if (args.paneDecisionProvider) {
    const provider = providerId(args.paneDecisionProvider) || "codex";
    const decision = paneUsageDecision(provider, {
      ownerPid: args.ownerPid,
      cols: args.paneCols,
      rows: args.paneRows
    });
    const effectiveShow = Boolean(decision.showUsage) && !decision.attaching;
    if (provider === "codex" && !effectiveShow) {
      // Keep shared Codex account usage fresh for the Windows shared bar even
      // while the WSL runner hides its own per-pane bottom row.
      try { readCodex({ includeRunning: false }); } catch {}
    }
    const leasePath = decision.root && decision.context?.window && decision.context?.tab
      ? sharedBarLeasePath(decision.root, decision.context)
      : null;
    console.log(JSON.stringify({
      showUsage: effectiveShow,
      sharedBar: Boolean(decision.sharedBar),
      attaching: Boolean(decision.attaching),
      barSlice: decision.barSlice || null,
      barLeasePath: leasePath,
      columns: decision.columns ?? null
    }));
    return;
  }

  if (args.paneCleanupProvider) {
    const provider = providerId(args.paneCleanupProvider) || "codex";
    cleanupPaneAiSession(provider, { ownerPid: args.ownerPid });
    return;
  }

  if (args.command === "bar") {
    if (process.platform !== "win32" || !process.stdout.isTTY) {
      throw cliError("Run the shared bar in a native Windows Terminal pane.", "통합 바는 Windows Terminal의 전용 pane에서 실행하세요.", "bar");
    }
    await runSharedBar({
      intervalSeconds: process.argv.includes("--interval") ? args.interval : 2,
      renderLine: (columns, opts = {}) => render(collect({
        ...args,
        antigravityAccount: opts.antigravityAccount || null,
        allowLiveAntigravityFallback: true,
        antigravityRunningHint: Boolean(opts.activeProviders?.has("antigravity"))
      }), {
        ...args,
        ...(opts.barWidth ? { barWidth: opts.barWidth } : {}),
        style: args.style === "plain" ? "muted" : args.style,
        maxWidth: Math.max(20, columns - 1)
      })
    });
    return;
  }

  if (args.command === "split") {
    const action = args.subcommand || (args.barPosition ? "position" : "status");
    if (SPLIT_BAR_POSITIONS.includes(action) || action === "position") {
      const targetPos = action === "position" ? args.barPosition : normalizeSplitBarPosition(action);
      const updated = updateDisplayConfig({ splitBarPosition: targetPos });
      const fragmentUpdate = (process.platform === "win32" || isWsl())
        ? updateWtFragmentPosition({ position: targetPos, sidebarWidth: updated.sidebarWidth })
        : { ok: false, updated: false };
      const result = {
        ok: true,
        action: "position",
        position: targetPos,
        barPosition: updated.barPosition,
        splitBarPosition: updated.splitBarPosition,
        fragmentUpdated: Boolean(fragmentUpdate.updated),
        displayConfigPath: displayConfigPath()
      };
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`${cliText("Split bar position", "통합 바 위치")}: ${targetPos}`);
        if (fragmentUpdate.ok) {
          console.log(cliText("Windows Terminal fragment updated.", "Windows Terminal 설정을 반영했습니다."));
        }
      }
      return;
    }
    if (["on", "auto", "manual", "off"].includes(action)) {
      const targetMode = normalizeSplitBarMode(action);
      const updated = updateDisplayConfig({
        splitBar: targetMode,
        ...(args.barPosition ? { splitBarPosition: args.barPosition } : {})
      });
      if (args.barPosition && (process.platform === "win32" || isWsl())) {
        updateWtFragmentPosition({ position: args.barPosition, sidebarWidth: updated.sidebarWidth });
      }
      const resolved = resolveSplitBarMode(process.env, { configuredMode: updated.splitBar });
      const result = {
        ok: true,
        action,
        mode: resolved.mode,
        configuredMode: updated.splitBar,
        position: updated.splitBarPosition || normalizeSplitBarPosition(updated.barPosition, "bottom"),
        envOverride: resolved.envOverride,
        displayConfigPath: displayConfigPath()
      };
      console.log(args.json ? JSON.stringify(result, null, 2) : formatSplitBarModeResult(result));
      return;
    }
    if (action === "status") {
      const display = readDisplayConfig({ strict: true });
      const resolved = resolveSplitBarMode(process.env, { configuredMode: display.splitBar });
      const position = readConfiguredSplitBarPosition(process.env);
      const splitInfo = (process.platform === "win32" || isWsl()) ? diagnoseSharedBar() : null;
      const result = {
        ok: true,
        action: "status",
        mode: resolved.mode,
        configuredMode: resolved.configuredMode,
        position,
        envOverride: resolved.envOverride,
        displayConfigPath: displayConfigPath(),
        platform: process.platform,
        ...(splitInfo ? { split: splitInfo } : {})
      };
      console.log(args.json ? JSON.stringify(result, null, 2) : formatSplitBarStatus(result));
      return;
    }
  }

  if (args.command === "on" || args.command === "off") {
    const visible = args.command === "on";
    const result = setProviderVisibility(args.targets, visible);
    console.log(args.json ? JSON.stringify(result, null, 2) : formatVisibilityResult(result, {
      restartNote: visible && result.providers.includes("codex") && readConfig().codexWrapper ? codexRestartNote() : null
    }));
    return;
  }

  if (args.command === "install-claude-statusline") {
    const result = installClaudeStatusline(args);
    console.log(args.json ? JSON.stringify(result, null, 2) : formatClaudeResult(result));
    if (result.error) process.exitCode = 1;
    return;
  }

  if (args.command === "uninstall-claude-statusline") {
    const result = uninstallClaudeStatusline();
    console.log(args.json ? JSON.stringify(result, null, 2) : formatClaudeResult(result, { removing: true }));
    if (result.error) process.exitCode = 1;
    return;
  }

  if (args.command === "capture-claude" || args.command === "capture-antigravity") {
    const activeProvider = args.command === "capture-antigravity" ? "antigravity" : "claude";
    const inputText = await readStdin();
    if (!inputText.trim()) throw new Error(activeProvider === "claude" ? "capture-claude expected Claude statusline JSON on stdin" : "capture-antigravity expected statusline JSON on stdin");
    let input;
    try { input = JSON.parse(inputText); }
    catch { throw new Error(`${args.command} received invalid JSON`); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${args.command} expected a JSON object`);
    const capturedClaude = activeProvider === "antigravity" ? antigravity.capture(input) : captureClaudeStatusline(input);
    if (isWsl()) {
      recordWslActivity(activeProvider);
    }
    if (activeProvider === "antigravity" && process.env.AI_BATTERY_AGY_SESSION) {
      try {
        const hasExplicitSessionField = Object.hasOwn(input, "session_id") || Object.hasOwn(input, "conversation_id");
        const emptyFreshContext = !capturedClaude.sessionId && (
          hasExplicitSessionField
          || capturedClaude.contextWindow?.usedPercentage === 0
          || capturedClaude.contextWindow?.remainingPercentage === 100
        );
        accountService.getSessionIpc().updateSessionContext(process.env.AI_BATTERY_AGY_SESSION, {
          conversationId: capturedClaude.sessionId || null,
          clearConversation: emptyFreshContext,
          model: capturedClaude.model || null,
          effort: typeof capturedClaude.model === "object" ? capturedClaude.model?.effort || null : null
        });
      } catch {}
    }
    if (args.attachHud && activeProvider === "claude") {
      attachWindowsClaudeHud(
        capturedClaude.sessionId,
        capturedClaude.workspace?.currentDir || capturedClaude.workspace?.projectDir || process.cwd(),
        statusLineColumns(input)
      );
    }
    if (!args.silent) {
      const barHidden = readConfiguredBarPosition(process.env) === "off";
      const usageRowRequested = activeProvider === "antigravity"
        ? (typeof args.usageRow === "boolean" ? args.usageRow : booleanEnvValue(process.env.AI_BATTERY_ANTIGRAVITY_USAGE_ROW) ?? (!barHidden && !tmuxStatusBarActive()))
        : claudeUsageRowVisible(args);
      const externalBarActive = process.env.AI_BATTERY_EXTERNAL_BAR === "1";
      const participate = usageRowRequested && !args.attachHud && !externalBarActive;
      const activeAccountCtx = activeProvider === "antigravity" ? accountService.getActiveAccountContext() : null;
      const sharingOptions = {
        ownerPid: participate && process.platform === "win32" && activeProvider === "claude"
          ? claudeNativeSessionOwnerPid(capturedClaude.sessionId, capturedClaude.workspace?.currentDir || "") : 0,
        ...(activeAccountCtx?.id ? { accountId: activeAccountCtx.id } : {}),
        ...(activeAccountCtx?.usageKey ? { accountKey: activeAccountCtx.usageKey } : {}),
        participate
      };
      const sharing = capturedClaude.sessionKind === "bg" ? { showUsage: false, columns: null } : paneUsageDecision(activeProvider, sharingOptions);
      const contentWidth = Math.max(20, statusLineUsableColumns(input, sharing.columns) - (Number(args.leftPadding) || 0));
      const header = args.header ? claudeHeader(activeProvider === "antigravity" ? { ...input, product: "antigravity" } : input, args, capturedClaude, sharing.columns) : "";
      const usageRowVisible = usageRowRequested && sharing.showUsage && !externalBarActive;
      if (!usageRowVisible) {
        if (header) console.log(applyLeftPadding(header, args));
        return;
      }
      const hookProcessOptions = {
        nonBlocking: true,
        triggerBackgroundRefresh: scheduleBackgroundProcessRefresh
      };
      const results = [];
      if ((args.provider === "all" || args.provider === "codex") && providerVisible("codex")) {
        const codexData = readCodexForClaudeCapture({ processOptions: hookProcessOptions });
        if (codexData) results.push(codexData);
      }
      if ((args.provider === "all" || args.provider === "claude") && providerVisible("claude")) {
        if (activeProvider === "claude") {
          const claudeData = readClaude({ runningOverride: true, capturedSnapshot: capturedClaude });
          results.push({ ...claudeData, running: true });
        } else results.push(readClaude({ processOptions: hookProcessOptions }));
      }
      if ((args.provider === "all" || args.provider === "antigravity") && providerVisible("antigravity") && (activeProvider === "antigravity" || antigravityAvailable())) {
        results.push(antigravity.read({
          runningOverride: activeProvider === "antigravity" ? true : null,
          processOptions: hookProcessOptions
        }));
      }
      const usage = render({
        generatedAt: new Date().toISOString(),
        results
      }, { ...args, activeProvider, leftPadding: 0, maxWidth: contentWidth });
      // A bar may become ready while quota/log collection runs. Recheck lease only
      // so an event-driven hook never leaves a stale duplicate usage row.
      if (isPaneSharedBarActive(sharing, { includePendingAttach: true })) {
        if (header) console.log(applyLeftPadding(header, args));
        return;
      }
      // Inside tmux with the status-bar integration, the battery already shows
      // in tmux's own bar; keep the statusline to the one line tmux can't show.
      const text = header && usage ? `${header}\n${usage}` : (usage || header);
      if (text) console.log(applyLeftPadding(text, args));
    }
    return;
  }

  const watchTty = args.watch && process.stdout.isTTY;
  let lastFrame = null;

  const draw = () => {
    let renderArgs = args;
    if (watchTty && !args.maxWidth && Number.isFinite(process.stdout.columns)) {
      // Keep the line inside the terminal so the single-line repaint never
      // wraps and leaves residue rows behind.
      renderArgs = { ...args, maxWidth: Math.max(20, process.stdout.columns - 1) };
    }
    const output = render(collect(args), renderArgs);
    if (watchTty) {
      if (output === lastFrame) return;
      lastFrame = output;
      process.stdout.write("\u001b[2K\r");
      process.stdout.write(output);
    } else {
      console.log(output);
    }
  };

  draw();

  if (args.watch) {
    setInterval(draw, args.interval * 1000);
    if (watchTty) {
      process.stdout.on("resize", () => {
        lastFrame = null;
        draw();
      });
    }
  }
}

export {
  bar,
  claudeHeader,
  configuredProviderOrder,
  claudeNativeSessionOwnerPid,
  claudeStateDir,
  commandMatchesProvider,
  codexBackgroundReadyInProcesses,
  codexAccountUsageSnapshot,
  codexConfigTomlPath,
  codexRuntimeHome,
  codexUsageStateDir,
  mergeCodexAccountUsage,
  codexStatusLineMatches,
  codexWrapperScript,
  windowsCodexWrapperScript,
  windowsCodexWrapperBridge,
  diagnoseCodex,
  desktopHudSnapshot,
  compositorDiagnostic,
  firstPercentValue,
  installClaudeStatusline,
  installCodexStatusLine,
  installCodexWrapper,
  installRowPtyHost,
  extractExistingStatusRight,
  installTmuxStatus,
  main,
  normalizeLimit,
  parseTtyProcessListOutput,
  removeAiBatteryTmuxBlock,
  runningOverrideForProvider,
  tmuxStatusBarActive,
  removeOrRestoreCodexWrapper,
  removeAiBatteryShellPathBlock,
  percentValue,
  providerRunningInProcesses,
  render,
  renderTmuxUsage,
  renderHudState,
  renderMenuBarImage,
  renderMenuDetailImage,
  renderRailImage,
  rowptyDiagnostic,
  sameFilePath,
  teardownResultFailed,
  visibleWidth,
  uninstallClaudeStatusline,
  uninstallCodexWrapper,
  uninstallRowPtyHost,
  uninstallTmuxStatus,
  windowsOwnedShimDirsForUninstall,
  windowsProviderOwnerPidFromAncestors,
  windowsSetupNeedsRowPty,
  windowsUserPathWithShim,
  windowsCscPath
};

function sameFilePath(leftPath, rightPath) {
  try {
    return fs.realpathSync(leftPath) === fs.realpathSync(rightPath);
  } catch {
    return pathToFileURL(leftPath).href === pathToFileURL(rightPath).href;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return sameFilePath(fileURLToPath(import.meta.url), process.argv[1]);
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(`ai-battery: ${errorText(error)}`);
    process.exit(1);
  });
}
