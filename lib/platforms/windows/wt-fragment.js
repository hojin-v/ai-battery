import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { atomicRename } from "../../core/atomic-rename.js";
import { DEFAULT_SIDEBAR_WIDTH, normalizeSidebarWidth, normalizeSplitBarPosition } from "../../core/display-config.js";
import { isWsl } from "../runtime.js";
import { ensureTriggerBinding, readTriggerBinding, removeTriggerBinding } from "./wt-keybinding.js";
export { TRIGGER_KEY_CANDIDATES } from "./wt-keybinding.js";

export const WT_BAR_PROFILE_NAME = "AI Battery Bar";
export const WT_BAR_PROFILE_GUID = "{a1b277e4-ba77-4e91-8c3d-a1ba77e40001}";
export const WT_ATTACH_ACTION_ID = "AiBattery.AttachBar";
export const WT_FRAGMENT_DIR_NAME = "ai-battery";
export const WT_FRAGMENT_FILE_NAME = "bar.json";

let wslLocalAppDataMemo;

function wslLocalStateDir(env = process.env) {
  if (env.AI_BATTERY_STATE_DIR) return env.AI_BATTERY_STATE_DIR;
  if (env.CLAUDEX_BATTERY_STATE_DIR) return env.CLAUDEX_BATTERY_STATE_DIR;
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, "ai-battery");
  const home = String(env.HOME || "").trim() || os.homedir();
  return path.join(home, ".local", "state", "ai-battery");
}

function hasCustomXdgStateHome(env = process.env) {
  const xdg = String(env.XDG_STATE_HOME || "").trim();
  if (!xdg) return false;
  const home = String(env.HOME || "").trim() || os.homedir();
  return path.resolve(xdg) !== path.resolve(home, ".local", "state");
}

function normalizeWslWindowsPath(rawPath, platform = process.platform) {
  const text = String(rawPath || "").trim();
  if (!text) return "";
  if (platform === "win32" || !isWsl()) return text;
  if (/^[A-Za-z]:[\\/]/.test(text)) {
    const conv = spawnSync("wslpath", ["-u", text], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000
    });
    const unixPath = String(conv.stdout || "").trim();
    if (conv.status === 0 && unixPath.startsWith("/")) return unixPath;
    const drive = text[0].toLowerCase();
    return `/mnt/${drive}/${text.slice(3).replace(/\\/g, "/")}`;
  }
  return text;
}

export function resolveWindowsLocalAppData(env = process.env, { platform = process.platform } = {}) {
  const direct = normalizeWslWindowsPath(env.LOCALAPPDATA, platform);
  if (direct) return direct;
  if (platform === "win32" || !isWsl()) return null;
  const override = normalizeWslWindowsPath(env.AI_BATTERY_WINDOWS_LOCALAPPDATA, platform);
  if (override) return override;
  if (env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR || env.AI_BATTERY_DATA_DIR || hasCustomXdgStateHome(env)) return null;
  if (wslLocalAppDataMemo !== undefined) return wslLocalAppDataMemo;

  const cacheFile = path.join(wslLocalStateDir(env), "windows-localappdata");
  try {
    const cached = fs.readFileSync(cacheFile, "utf8").trim();
    if (cached && fs.existsSync(cached)) {
      wslLocalAppDataMemo = cached;
      return cached;
    }
  } catch { /* Cache miss. */ }

  let resolved = null;
  try {
    const cmdExe = fs.existsSync("/mnt/c/Windows/System32/cmd.exe") ? "/mnt/c/Windows/System32/cmd.exe" : "cmd.exe";
    const out = spawnSync(cmdExe, ["/c", "echo %LOCALAPPDATA%"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000
    });
    const winPath = String(out.stdout || "").trim();
    if (out.status === 0 && /^[A-Za-z]:\\/.test(winPath)) {
      const conv = spawnSync("wslpath", ["-u", winPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000
      });
      const unixPath = String(conv.stdout || "").trim();
      if (conv.status === 0 && unixPath.startsWith("/")) resolved = unixPath;
    }
  } catch { /* WSL interop unavailable. */ }

  if (resolved) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, `${resolved}\n`);
    } catch { /* Best-effort cache write. */ }
  }
  wslLocalAppDataMemo = resolved;
  return resolved;
}

export function wtFragmentPath(env = process.env) {
  const localAppData = resolveWindowsLocalAppData(env);
  if (!localAppData) return null;
  return path.join(
    localAppData,
    "Microsoft",
    "Windows Terminal",
    "Fragments",
    WT_FRAGMENT_DIR_NAME,
    WT_FRAGMENT_FILE_NAME
  );
}

export function candidateWtSettingsPaths(env = process.env) {
  const localAppData = resolveWindowsLocalAppData(env);
  if (!localAppData) return [];
  return [
    path.join(localAppData, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"),
    path.join(localAppData, "Packages", "Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe", "LocalState", "settings.json"),
    path.join(localAppData, "Microsoft", "Windows Terminal", "settings.json")
  ];
}

export function findWtSettingsPath(env = process.env) {
  for (const candidate of candidateWtSettingsPaths(env)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* Continue checking other WT channels. */ }
  }
  return null;
}

export function ensureWtTriggerKeybinding(settingsPath) { return ensureTriggerBinding(settingsPath, WT_ATTACH_ACTION_ID); }
export function removeWtTriggerKeybinding(settingsPath) { return removeTriggerBinding(settingsPath, WT_ATTACH_ACTION_ID); }
export function readWtTriggerKeybinding(env = process.env) { return readTriggerBinding(findWtSettingsPath(env), WT_ATTACH_ACTION_ID); }

function stripJsonComments(text) {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      result += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) result += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      result += ch;
    }
  }
  // Remove trailing commas only outside strings (paths may contain ",}").
  let clean = "";
  inString = false; escaped = false;
  for (let i = 0; i < result.length; i += 1) {
    const ch = result[i];
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '\"') inString = false;
    } else {
      if (ch === '\"') inString = true;
      if (ch === "," && /^\s*[}\]]/.test(result.slice(i + 1))) continue;
      clean += ch;
    }
  }
  return clean;
}

const BUILTIN_WT_SCHEMES = {
  "campbell": { background: "#0C0C0C", foreground: "#CCCCCC" },
  "campbell powershell": { background: "#012456", foreground: "#CCCCCC" },
  "dark+": { background: "#1E1E1E", foreground: "#CCCCCC" },
  "ubuntu": { background: "#300A24", foreground: "#FFFFFF" },
  "one half dark": { background: "#282C34", foreground: "#DCDFE4" },
  "one half light": { background: "#FAFAFA", foreground: "#383A42" },
  "tango dark": { background: "#000000", foreground: "#D3D7CF" },
  "tango light": { background: "#FFFFFF", foreground: "#555753" },
  "solarized dark": { background: "#002B36", foreground: "#839496" },
  "solarized light": { background: "#FDF6E3", foreground: "#657B83" },
  "vintage": { background: "#000000", foreground: "#C0C0C0" },
  "frost": { background: "#FFFFFF", foreground: "#000000" }
};

function normalizeHexColor(value) {
  const text = String(value || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(text)) return text.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(text)) {
    const [r, g, b] = text.slice(1).toUpperCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  if (/^#[0-9a-f]{8}$/i.test(text)) {
    return `#${text.slice(3).toUpperCase()}`;
  }
  return null;
}

function resolveProfileColorPair(profile, schemes) {
  if (!profile || typeof profile !== "object") return null;
  const schemeName = typeof profile.colorScheme === "string"
    ? profile.colorScheme
    : (typeof profile.colorScheme?.dark === "string"
      ? profile.colorScheme.dark
      : (typeof profile.colorScheme?.light === "string" ? profile.colorScheme.light : ""));
  const scheme = schemeName ? schemes.get(schemeName.toLowerCase()) : null;
  const background = normalizeHexColor(profile.background) || normalizeHexColor(scheme?.background);
  const foreground = normalizeHexColor(profile.foreground) || normalizeHexColor(scheme?.foreground);
  if (!background && !foreground) return null;
  return { background, foreground };
}

// Read all WT profile + fragment color schemes (including Microsoft.WSL Ubuntu
// purple #300A24) so the shared bar can dynamically match the active tab theme.
export function readWtProfileColorMap(env = process.env) {
  const schemes = new Map(Object.entries(BUILTIN_WT_SCHEMES));
  const rawProfilesByGuid = new Map();
  const byDistro = new Map();

  const ingestFile = (filePath) => {
    try {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(stripJsonComments(raw));
      if (Array.isArray(parsed?.schemes)) {
        for (const scheme of parsed.schemes) {
          if (scheme?.name) {
            schemes.set(String(scheme.name).toLowerCase(), {
              background: normalizeHexColor(scheme.background),
              foreground: normalizeHexColor(scheme.foreground)
            });
          }
        }
      }
      const list = Array.isArray(parsed?.profiles)
        ? parsed.profiles
        : (Array.isArray(parsed?.profiles?.list) ? parsed.profiles.list : []);
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const guid = String(item.guid || "").toLowerCase();
        if (guid) {
          rawProfilesByGuid.set(guid, { ...(rawProfilesByGuid.get(guid) || {}), ...item });
        }
      }
      return parsed;
    } catch {
      return null;
    }
  };

  const fragmentRoots = [];
  const localAppData = resolveWindowsLocalAppData(env);
  if (localAppData) {
    fragmentRoots.push(path.join(localAppData, "Microsoft", "Windows Terminal", "Fragments"));
  }
  const programData = process.platform === "win32"
    ? String(env.PROGRAMDATA || "C:\\ProgramData").trim()
    : (isWsl() && !env.LOCALAPPDATA && fs.existsSync("/mnt/c/ProgramData") ? "/mnt/c/ProgramData" : "");
  if (programData) {
    fragmentRoots.push(path.join(programData, "Microsoft", "Windows Terminal", "Fragments"));
  }
  for (const fragmentsRoot of fragmentRoots) {
    try {
      for (const dirEntry of fs.readdirSync(fragmentsRoot, { withFileTypes: true })) {
        if (!dirEntry.isDirectory() || dirEntry.name === WT_FRAGMENT_DIR_NAME) continue;
        const subDir = path.join(fragmentsRoot, dirEntry.name);
        try {
          for (const fileEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
            if (fileEntry.isFile() && fileEntry.name.toLowerCase().endsWith(".json")) {
              ingestFile(path.join(subDir, fileEntry.name));
            }
          }
        } catch { /* Skip unreadable fragment subfolder. */ }
      }
    } catch { /* No fragments directory. */ }
  }

  const settingsPath = findWtSettingsPath(env);
  const settings = settingsPath ? ingestFile(settingsPath) : null;
  const inherited = settings?.profiles?.defaults || {};
  const fallbackColors = resolveProfileColorPair(inherited, schemes) || BUILTIN_WT_SCHEMES.campbell;
  const byGuid = new Map();

  for (const [guid, item] of rawProfilesByGuid.entries()) {
    const merged = { ...inherited, ...item };
    const explicitColors = resolveProfileColorPair(merged, schemes);
    const colors = explicitColors || fallbackColors;
    byGuid.set(guid, colors);
    if (explicitColors) {
      const nameKey = String(merged.name || "").trim().toLowerCase();
      if (nameKey) byDistro.set(nameKey, explicitColors);
      const distroType = String(merged["wsl.distribution-type"] || "").trim().toLowerCase();
      if (distroType && !byDistro.has(distroType)) byDistro.set(distroType, explicitColors);
    }
  }

  const defaultGuid = String(settings?.defaultProfile || "").toLowerCase();
  const defaultColors = (defaultGuid && byGuid.get(defaultGuid)) || fallbackColors;

  return { byGuid, byDistro, defaultColors };
}

// Read-only appearance mirror from the user's default WT profile so the hidden
// bar pane matches their exact terminal theme, font face, opacity and acrylic.
export function readDefaultProfileAppearance(settingsPath) {
  if (!settingsPath) return {};
  try {
    const raw = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(stripJsonComments(raw));
    const list = Array.isArray(parsed?.profiles?.list) ? parsed.profiles.list : [];
    const defaultGuid = String(parsed?.defaultProfile || "").toLowerCase();
    const target = list.find(item => String(item?.guid || "").toLowerCase() === defaultGuid);
    const inherited = parsed?.profiles?.defaults || {};
    const profile = { ...inherited, ...target, font: { ...inherited.font, ...target?.font } };
    const mirrored = {};
    for (const key of ["colorScheme", "background", "foreground", "opacity", "useAcrylic"]) {
      if (profile[key] !== undefined) mirrored[key] = profile[key];
    }
    if (profile.font && typeof profile.font === "object") {
      if (typeof profile.font.face === "string") mirrored.fontFace = profile.font.face;
      if (typeof profile.font.size === "number") mirrored.fontSize = profile.font.size;
    }
    return mirrored;
  } catch {
    return {};
  }
}

function quoteWinArg(value) {
  const text = String(value ?? "");
  if (text.length && !/[ \t"]/.test(text)) return text;
  return `"${text.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
}

export function buildWtFragment({
  nodePath,
  cliPath,
  appearance = {},
  barFontSize = null,
  position = "bottom",
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
  windowClientWidth = null,
  windowClientHeight = null,
  windowDpi = 96,
  splitSize = null,
  resizeSteps = null
}) {
  const normalizedPos = normalizeSplitBarPosition(position, "bottom");
  const normalizedSidebarWidth = normalizeSidebarWidth(sidebarWidth, DEFAULT_SIDEBAR_WIDTH);
  const splitDirection = normalizedPos === "top" ? "up"
    : normalizedPos === "left" ? "left"
      : normalizedPos === "right" ? "right"
        : "down";
  const returnFocusDirection = normalizedPos === "top" ? "down"
    : normalizedPos === "left" ? "right"
      : normalizedPos === "right" ? "left"
        : "up";
  const isVertical = normalizedPos === "left" || normalizedPos === "right";
  const isFirstChild = normalizedPos === "top" || normalizedPos === "left";

  const font = {};
  if (appearance.fontFace) font.face = appearance.fontFace;
  if (typeof barFontSize === "number") font.size = barFontSize;
  else if (typeof appearance.fontSize === "number") font.size = appearance.fontSize;

  // Windows Terminal's splitPane `size` always sets the SECOND child's fraction:
  // - down/right (bar is second child): size = barFraction.
  // - up/left (bar is first child): size = 1 - barFraction.
  // Each resizePane step shrinks the bar by exactly 0.05 (5% of root container):
  // - bottom/top: start at desiredFinalFraction + 0.15 (default 0.20 so WT
  //   Pane::CanSplit never rejects 2x2 / stacked grids), then 3 resizePane steps
  //   shrink it to exact ~36 DIPs (1 crisp row + 4px top/bottom padding, zero
  //   wasted blank rows on 1440p/4K windows and zero clipping at 100%-200% DPI).
  // - left/right: target ~73 DIPs scaled by exact window DPI (5 full cols + safe
  //   cell pitch buffer, 2 DIP horizontal padding) so 1100-1440 DIP windows never
  //   clip "18:43" at 100%-200% DPI and wide/maximized windows stay slim.
  const round3 = (n) => Math.round(n * 1000) / 1000;
  let defaultVerticalBarFraction = 0.11;
  if (isVertical && Number.isFinite(Number(windowClientWidth)) && Number(windowClientWidth) >= 400) {
    const dpi = Number.isFinite(Number(windowDpi)) && Number(windowDpi) >= 72 ? Number(windowDpi) : 96;
    const scale = dpi / 96;
    const fontSize = typeof font.size === "number" && font.size > 0 ? font.size : 12;
    const charPx = Math.max(11, Math.round(fontSize * 0.92)) * scale;
    const targetBarPx = Math.ceil((normalizedSidebarWidth * charPx) + (18 * scale));
    const desiredFinalFraction = Math.max(0.026, Math.min(0.105, targetBarPx / Number(windowClientWidth)));
    defaultVerticalBarFraction = round3(Math.max(0.076, Math.min(0.160, desiredFinalFraction + 0.05)));
  }
  let defaultHorizontalBarFraction = 0.20;
  if (!isVertical && Number.isFinite(Number(windowClientHeight)) && Number(windowClientHeight) >= 300) {
    const dpi = Number.isFinite(Number(windowDpi)) && Number(windowDpi) >= 72 ? Number(windowDpi) : 96;
    const scale = dpi / 96;
    const fontSize = typeof font.size === "number" && font.size > 0 ? font.size : 12;
    const lineDip = Math.max(16, Math.round(fontSize * 1.67));
    const targetBarPx = Math.ceil((lineDip + 16) * scale);
    const paneAreaHeight = Math.max(240, Number(windowClientHeight) - Math.round(40 * scale));
    const desiredFinalFraction = Math.max(0.022, Math.min(0.090, targetBarPx / paneAreaHeight));
    defaultHorizontalBarFraction = round3(Math.max(0.172, Math.min(0.240, desiredFinalFraction + 0.15)));
  }
  const effectiveSplitSize = typeof splitSize === "number"
    ? splitSize
    : (isVertical
      ? (isFirstChild ? round3(1 - defaultVerticalBarFraction) : defaultVerticalBarFraction)
      : (isFirstChild ? round3(1 - defaultHorizontalBarFraction) : defaultHorizontalBarFraction));
  const effectiveResizeSteps = typeof resizeSteps === "number"
    ? resizeSteps
    : (isVertical ? 1 : 3);

  const profile = {
    guid: WT_BAR_PROFILE_GUID,
    name: WT_BAR_PROFILE_NAME,
    hidden: true,
    scrollbarState: "hidden",
    padding: isVertical ? "2, 4, 2, 4" : "16, 4, 12, 4",
    suppressApplicationTitle: true,
    closeOnExit: "always",
    ...(Object.keys(font).length ? { font } : {}),
    commandline: `${quoteWinArg(nodePath)} ${quoteWinArg(cliPath)} bar`
  };
  for (const key of ["colorScheme", "background", "foreground", "opacity", "useAcrylic"]) {
    if (appearance[key] !== undefined) profile[key] = appearance[key];
  }

  // Climb to the tab's root container via moveFocus("parent") so splitPane
  // wraps ANY existing split tree ([A|B], top/bottom, 2x2) untouched as the
  // sibling and places AI Battery Bar along the configured edge (bottom/top/left/right).
  // Windows Terminal rejects splitSize < ~0.20 on stacked/compact layouts, so we
  // split at 0.20 and shrink the root-level bar cleanly without altering upper split ratios.
  const climbToRoot = Array.from({ length: 16 }, () => ({ action: "moveFocus", direction: "parent" }));
  const shrinkBar = Array.from({ length: Math.max(0, Number(effectiveResizeSteps) || 0) }, () => ({ action: "resizePane", direction: splitDirection }));

  return {
    profiles: [profile],
    actions: [
      {
        id: WT_ATTACH_ACTION_ID,
        name: "AI Battery: Attach shared status bar",
        command: {
          action: "multipleActions",
          actions: [
            ...climbToRoot,
            {
              action: "splitPane",
              split: splitDirection,
              size: effectiveSplitSize,
              profile: WT_BAR_PROFILE_NAME
            },
            ...shrinkBar,
            { action: "moveFocus", direction: returnFocusDirection }
          ]
        }
      }
    ]
  };
}

function managedFragment(content) {
  const digest = crypto.createHash("sha256").update(JSON.stringify(content)).digest("hex");
  return { ...content, _aiBattery: { version: 1, digest } };
}

function ownedFragment(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const { _aiBattery, ...content } = parsed;
    return _aiBattery?.version === 1 && managedFragment(content)._aiBattery.digest === _aiBattery.digest;
  } catch { return false; }
}

function legacyFragment(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    const actions = Array.isArray(value.actions) ? value.actions : [];
    const allowedIds = new Set([WT_ATTACH_ACTION_ID, "AiBattery.NewTabWithBar"]);
    return !value._aiBattery && value.profiles?.length === 1
      && value.profiles[0].guid === WT_BAR_PROFILE_GUID
      && /ai-battery(?:-shared-bar)?[\\/].*ai-battery\.js.* bar$/.test(value.profiles[0].commandline || "")
      && actions.length >= 1 && actions.length <= 2
      && actions.some(action => action?.id === WT_ATTACH_ACTION_ID)
      && actions.every(action => allowedIds.has(action?.id));
  } catch { return false; }
}

function touchWtSettings(settingsPath) {
  if (!settingsPath) return;
  try {
    const now = new Date();
    fs.utimesSync(settingsPath, now, now);
  } catch { /* Best-effort WT hot reload trigger without modifying file bytes. */ }
}

export function installWtFragment({ env = process.env, nodePath = process.execPath, cliPath, bindAutoTrigger = true, position = "bottom", sidebarWidth = DEFAULT_SIDEBAR_WIDTH } = {}) {
  const target = wtFragmentPath(env);
  if (!target) {
    return { ok: false, skipped: true, reason: "LOCALAPPDATA is not set" };
  }
  const settingsPath = findWtSettingsPath(env);
  const appearance = readDefaultProfileAppearance(settingsPath);
  const effectivePosition = normalizeSplitBarPosition(position, "bottom");
  const effectiveWidth = normalizeSidebarWidth(sidebarWidth, DEFAULT_SIDEBAR_WIDTH);
  const fragment = managedFragment(buildWtFragment({ nodePath, cliPath, appearance, position: effectivePosition, sidebarWidth: effectiveWidth }));
  let backupPath = null;
  if (fs.existsSync(target) && !ownedFragment(target)) {
    if (!legacyFragment(target)) {
      return { ok: false, skipped: true, reason: "Existing Windows Terminal bar fragment was edited; preserved.", fragmentPath: target };
    }
    backupPath = `${target}.ai-battery-backup-${Date.now()}`;
    fs.copyFileSync(target, backupPath, fs.constants.COPYFILE_EXCL);
  }
  const content = `${JSON.stringify(fragment, null, 2)}\n`;

  const changed = !fs.existsSync(target) || fs.readFileSync(target, "utf8") !== content;
  if (changed) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temp, content, "utf8");
      atomicRename(temp, target);
    } finally {
      try { fs.unlinkSync(temp); } catch { /* Already renamed. */ }
    }
  }
  const trigger = bindAutoTrigger ? ensureWtTriggerKeybinding(settingsPath) : { ok: false };
  if (changed && !trigger.changed) touchWtSettings(settingsPath);
  return {
    ok: true,
    changed: changed || Boolean(trigger.changed),
    autoAttach: trigger.ok,
    autoTriggerKey: trigger.key || null,
    autoAttachNote: trigger.reason || null,
    backupPath,
    fragmentPath: target,
    wtSettingsPath: settingsPath,
    profileName: WT_BAR_PROFILE_NAME,
    actionIds: [WT_ATTACH_ACTION_ID]
  };
}

export function removeWtFragment({ env = process.env } = {}) {
  const target = wtFragmentPath(env);
  if (!target) return { ok: true, removed: false, fragmentPath: null };
  const existed = fs.existsSync(target);
  if (existed && !ownedFragment(target)) {
    return { ok: true, removed: false, retained: true, fragmentPath: target, reason: "Edited Windows Terminal bar fragment preserved." };
  }
  const keyRemoved = removeWtTriggerKeybinding(findWtSettingsPath(env));
  if (keyRemoved.retained) return { ok: false, retained: true, fragmentPath: target, error: keyRemoved.reason };
  if (existed) {
    fs.rmSync(target, { force: true });
    try {
      const folder = path.dirname(target);
      if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
    } catch { /* Keep non-empty directory. */ }
    touchWtSettings(findWtSettingsPath(env));
  }
  return { ok: true, removed: existed || keyRemoved.removed, fragmentPath: target, keybindingRemoved: keyRemoved.removed };
}

export function updateWtFragmentPosition({ env = process.env, position = "bottom", sidebarWidth = DEFAULT_SIDEBAR_WIDTH, windowClientWidth = null, windowClientHeight = null, windowDpi = 96 } = {}) {
  const target = wtFragmentPath(env);
  if (!target || !fs.existsSync(target) || !ownedFragment(target)) {
    return { ok: false, updated: false, reason: "Fragment not managed or missing." };
  }
  try {
    const existing = JSON.parse(fs.readFileSync(target, "utf8"));
    const profile = existing?.profiles?.[0];
    const cmd = String(profile?.commandline || "");
    const match = cmd.match(/^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)\s+bar$/);
    if (!match) return { ok: false, updated: false, reason: "Could not parse bar commandline." };
    const unquote = (token) => token.startsWith("\"") && token.endsWith("\"")
      ? token.slice(1, -1).replace(/\\"/g, "\"").replace(/\\\\/g, "\\")
      : token;
    const nodePath = unquote(match[1]);
    const cliPath = unquote(match[2]);
    const settingsPath = findWtSettingsPath(env);
    const appearance = readDefaultProfileAppearance(settingsPath);
    const nextPos = normalizeSplitBarPosition(position, "bottom");
    const nextWidth = normalizeSidebarWidth(sidebarWidth, DEFAULT_SIDEBAR_WIDTH);
    const built = buildWtFragment({ nodePath, cliPath, appearance, position: nextPos, sidebarWidth: nextWidth, windowClientWidth, windowClientHeight, windowDpi });
    // Avoid triggering a WT settings reload right before F24 when the existing
    // fragment already matches the direction, padding, and within 0.4% size.
    if (windowClientWidth !== null || windowClientHeight !== null) {
      const prevActions = existing?.actions?.[0]?.command?.actions || [];
      const nextActions = built?.actions?.[0]?.command?.actions || [];
      const prevSplit = prevActions.find(a => a?.action === "splitPane");
      const nextSplit = nextActions.find(a => a?.action === "splitPane");
      const prevResizes = prevActions.filter(a => a?.action === "resizePane").length;
      const nextResizes = nextActions.filter(a => a?.action === "resizePane").length;
      if (
        prevSplit && nextSplit
        && prevSplit.split === nextSplit.split
        && prevResizes === nextResizes
        && profile?.padding === built.profiles?.[0]?.padding
        && Math.abs(Number(prevSplit.size) - Number(nextSplit.size)) <= 0.004
      ) {
        return { ok: true, updated: false, position: nextPos, fragmentPath: target };
      }
    }
    const fragment = managedFragment(built);
    const content = `${JSON.stringify(fragment, null, 2)}\n`;
    const changed = fs.readFileSync(target, "utf8") !== content;
    if (changed) {
      const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(temp, content, "utf8");
        atomicRename(temp, target);
      } finally {
        try { fs.unlinkSync(temp); } catch {}
      }
      touchWtSettings(settingsPath);
    }
    return { ok: true, updated: changed, position: nextPos, fragmentPath: target };
  } catch (error) {
    return { ok: false, updated: false, reason: error?.message || "Failed to update fragment." };
  }
}

export function isWtFragmentValid({ env = process.env } = {}) {
  const fragmentPath = wtFragmentPath(env);
  if (!fragmentPath || !fs.existsSync(fragmentPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(fragmentPath, "utf8"));
    return Boolean(
      Array.isArray(parsed?.profiles)
      && parsed.profiles.some(p => p?.name === WT_BAR_PROFILE_NAME)
      && Array.isArray(parsed?.actions)
      && parsed.actions.some(a => a?.id === WT_ATTACH_ACTION_ID)
    );
  } catch {
    return false;
  }
}

export function diagnoseWtFragment({ env = process.env } = {}) {
  const fragmentPath = wtFragmentPath(env);
  const wtSettingsPath = findWtSettingsPath(env);
  const trigger = readWtTriggerKeybinding(env);
  let installed = false;
  let valid = false;
  let error = null;
  if (fragmentPath && fs.existsSync(fragmentPath)) {
    installed = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(fragmentPath, "utf8"));
      valid = Boolean(
        Array.isArray(parsed?.profiles)
        && parsed.profiles.some(p => p?.name === WT_BAR_PROFILE_NAME)
        && Array.isArray(parsed?.actions)
        && parsed.actions.some(a => a?.id === WT_ATTACH_ACTION_ID)
      );
    } catch (err) {
      error = err.message;
    }
  }
  return {
    available: Boolean(wtSettingsPath || fragmentPath),
    installed,
    valid,
    autoAttach: Boolean(valid && trigger),
    autoTriggerKey: trigger?.key || null,
    fragmentPath,
    wtSettingsPath,
    profileName: WT_BAR_PROFILE_NAME,
    actionIds: [WT_ATTACH_ACTION_ID],
    error
  };
}
