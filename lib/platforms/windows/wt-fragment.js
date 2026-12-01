import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ensureTriggerBinding, readTriggerBinding, removeTriggerBinding } from "./wt-keybinding.js";
export { TRIGGER_KEY_CANDIDATES } from "./wt-keybinding.js";

export const WT_BAR_PROFILE_NAME = "AI Battery Bar";
export const WT_BAR_PROFILE_GUID = "{a1b277e4-ba77-4e91-8c3d-a1ba77e40001}";
export const WT_ATTACH_ACTION_ID = "AiBattery.AttachBar";
export const WT_NEW_TAB_ACTION_ID = "AiBattery.NewTabWithBar";
export const WT_FRAGMENT_DIR_NAME = "ai-battery";
export const WT_FRAGMENT_FILE_NAME = "bar.json";

export function wtFragmentPath(env = process.env) {
  const localAppData = env.LOCALAPPDATA;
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
  const localAppData = env.LOCALAPPDATA;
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

// Read-only appearance mirror from the user's default WT profile so the hidden
// bar pane matches their exact terminal theme, font face, opacity and acrylic.
export function readDefaultProfileAppearance(settingsPath) {
  if (!settingsPath) return {};
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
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
  splitSize = 0.248,
  resizeSteps = 4
}) {
  const font = {};
  if (appearance.fontFace) font.face = appearance.fontFace;
  if (typeof barFontSize === "number") font.size = barFontSize;
  else if (typeof appearance.fontSize === "number") font.size = appearance.fontSize;

  const profile = {
    guid: WT_BAR_PROFILE_GUID,
    name: WT_BAR_PROFILE_NAME,
    hidden: true,
    scrollbarState: "hidden",
    padding: "16, 5, 12, 5",
    suppressApplicationTitle: true,
    closeOnExit: "always",
    ...(Object.keys(font).length ? { font } : {}),
    commandline: `${quoteWinArg(nodePath)} ${quoteWinArg(cliPath)} bar`
  };
  for (const key of ["colorScheme", "background", "foreground", "opacity", "useAcrylic"]) {
    if (appearance[key] !== undefined) profile[key] = appearance[key];
  }

  // Climb to the tab's root container via moveFocus("parent") so splitPane("down")
  // wraps ANY existing split tree ([A|B], 2x2, 3-way) untouched as the upper child
  // and places AI Battery Bar spanning 100% full width underneath all panes.
  const climbToRoot = Array.from({ length: 16 }, () => ({ action: "moveFocus", direction: "parent" }));
  const shrinkBar = Array.from({ length: resizeSteps }, () => ({ action: "resizePane", direction: "down" }));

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
              split: "down",
              size: splitSize,
              profile: WT_BAR_PROFILE_NAME
            },
            ...shrinkBar,
            { action: "moveFocus", direction: "previous" }
          ]
        }
      },
      {
        id: WT_NEW_TAB_ACTION_ID,
        name: "AI Battery: New tab with shared status bar",
        command: {
          action: "multipleActions",
          actions: [
            { action: "newTab" },
            {
              action: "splitPane",
              split: "down",
              size: splitSize,
              profile: WT_BAR_PROFILE_NAME
            },
            ...shrinkBar,
            { action: "moveFocus", direction: "up" }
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
    return !value._aiBattery && value.profiles?.length === 1
      && value.profiles[0].guid === WT_BAR_PROFILE_GUID
      && /ai-battery(?:-shared-bar)?[\\/].*ai-battery\.js.* bar$/.test(value.profiles[0].commandline || "")
      && value.actions?.length === 2
      && [WT_ATTACH_ACTION_ID, WT_NEW_TAB_ACTION_ID].every(id => value.actions.some(action => action.id === id));
  } catch { return false; }
}

function touchWtSettings(settingsPath) {
  if (!settingsPath) return;
  try {
    const now = new Date();
    fs.utimesSync(settingsPath, now, now);
  } catch { /* Best-effort WT hot reload trigger without modifying file bytes. */ }
}

export function installWtFragment({ env = process.env, nodePath = process.execPath, cliPath, bindAutoTrigger = true } = {}) {
  const target = wtFragmentPath(env);
  if (!target) {
    return { ok: false, skipped: true, reason: "LOCALAPPDATA is not set" };
  }
  const settingsPath = findWtSettingsPath(env);
  const appearance = readDefaultProfileAppearance(settingsPath);
  const fragment = managedFragment(buildWtFragment({ nodePath, cliPath, appearance }));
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
      fs.renameSync(temp, target);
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
    actionIds: [WT_ATTACH_ACTION_ID, WT_NEW_TAB_ACTION_ID]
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
    actionIds: [WT_ATTACH_ACTION_ID, WT_NEW_TAB_ACTION_ID],
    error
  };
}
