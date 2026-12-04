import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROVIDERS = ["codex", "claude", "antigravity"];
export const STATUS_LINE_ITEMS = ["model-with-reasoning", "current-dir", "git-branch", "branch-changes", "context-remaining"];
export const SPLIT_BAR_MODES = ["auto", "manual", "off"];
export const SPLIT_BAR_POSITIONS = ["bottom", "top", "left", "right"];
export const BAR_POSITIONS = ["off", ...SPLIT_BAR_POSITIONS];
export const LANGUAGES = ["auto", "ko", "en"];
export const DEFAULT_SIDEBAR_WIDTH = 5;
export const MIN_SIDEBAR_WIDTH = 5;
export const MAX_SIDEBAR_WIDTH = 5;

export function normalizeLanguage(value, fallback = "auto") {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["auto", "system", "default"].includes(normalized)) return "auto";
  if (["ko", "kr", "korean", "ko-kr", "ko_kr"].includes(normalized)) return "ko";
  if (["en", "english", "en-us", "en_us"].includes(normalized)) return "en";
  return fallback;
}

export function readConfiguredLanguage(env = process.env) {
  const hasExplicitScope = Boolean(
    env.AI_BATTERY_SHARED_USAGE_STATE_DIR
    || env.AI_BATTERY_WINDOWS_STATE_DIR
    || env.AI_BATTERY_STATE_DIR
    || env.CLAUDEX_BATTERY_STATE_DIR
    || env.XDG_STATE_HOME
    || env.HOME
    || env.USERPROFILE
  );
  if (!hasExplicitScope) return null;
  const home = String(env.HOME || env.USERPROFILE || os.homedir() || "").trim();
  const candidates = [];
  if (env.AI_BATTERY_SHARED_USAGE_STATE_DIR) candidates.push(env.AI_BATTERY_SHARED_USAGE_STATE_DIR);
  if (env.AI_BATTERY_WINDOWS_STATE_DIR) candidates.push(env.AI_BATTERY_WINDOWS_STATE_DIR);
  if (env.AI_BATTERY_STATE_DIR) candidates.push(env.AI_BATTERY_STATE_DIR);
  if (env.CLAUDEX_BATTERY_STATE_DIR) candidates.push(env.CLAUDEX_BATTERY_STATE_DIR);
  if (env.XDG_STATE_HOME) candidates.push(path.join(env.XDG_STATE_HOME, "ai-battery"));
  if (home) {
    const localState = path.join(home, ".local", "state", "ai-battery");
    try {
      const winDir = fs.readFileSync(path.join(localState, "windows-state-dir"), "utf8").trim();
      if (winDir) candidates.push(winDir);
    } catch {}
    candidates.push(localState);
  }
  for (const dir of [...new Set(candidates.filter(Boolean))]) {
    try {
      const text = fs.readFileSync(path.join(dir, "display-config.json"), "utf8").replace(/^\uFEFF/, "").trim();
      if (!text) continue;
      const parsed = JSON.parse(text);
      const lang = normalizeLanguage(parsed?.language, null);
      if (lang === "ko" || lang === "en") return lang;
      if (lang === "auto") return null;
    } catch {}
  }
  return null;
}

export function normalizeSidebarWidth(value, fallback = DEFAULT_SIDEBAR_WIDTH) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(num)));
}

export function normalizeSplitBarMode(value, fallback = "auto") {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "on") return "auto";
  return SPLIT_BAR_MODES.includes(normalized) ? normalized : fallback;
}

export function normalizeSplitBarPosition(value, fallback = "bottom") {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "down" || normalized === "b") return "bottom";
  if (normalized === "up" || normalized === "t") return "top";
  if (normalized === "l") return "left";
  if (normalized === "r") return "right";
  return SPLIT_BAR_POSITIONS.includes(normalized) ? normalized : fallback;
}

export function normalizeBarPosition(value, fallback = "bottom") {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "off" || normalized === "none" || normalized === "hidden" || normalized === "hide") return "off";
  const edge = normalizeSplitBarPosition(normalized, null);
  return edge || fallback;
}

export function providerId(value) {
  return value === "gemini" || value === "agy" ? "antigravity" : value;
}

export function normalizeOrder(value, defaults) {
  if (!Array.isArray(value)) return [...defaults];
  const selected = [...new Set(value.map(providerId).filter(item => defaults.includes(item)))];
  return [...selected, ...defaults.filter(item => !selected.includes(item))];
}

export function parseOrder(value, choices, label) {
  const items = String(value).split(",").map(item => providerId(item.trim()));
  if (!items.length || items.some(item => !choices.includes(item)) || new Set(items).size !== items.length) {
    throw new Error(`${label}: use unique comma-separated values from ${choices.join(", ")}`);
  }
  return normalizeOrder(items, choices);
}

export function orderResults(results, order) {
  const providers = normalizeOrder(order, PROVIDERS);
  return [...results].sort((a, b) => providers.indexOf(a.provider) - providers.indexOf(b.provider));
}

export function defaultDisplayConfig() {
  return {
    version: 1,
    providers: Object.fromEntries(PROVIDERS.map(provider => [provider, true])),
    providerOrder: [...PROVIDERS],
    splitBar: "auto",
    barPosition: "bottom",
    splitBarPosition: null,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    language: "auto"
  };
}

export function isDisplayConfig(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && value.version === 1
    && (Object.hasOwn(value, "providers") || Object.hasOwn(value, "providerOrder") || Object.hasOwn(value, "splitBar") || Object.hasOwn(value, "barPosition") || Object.hasOwn(value, "splitBarPosition") || Object.hasOwn(value, "sidebarWidth") || Object.hasOwn(value, "language")));
}

export function providerLabel(provider) {
  return { codex: "Codex", claude: "Claude", antigravity: "Gemini", ai: "AI" }[provider] || provider;
}
