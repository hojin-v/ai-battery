export const PROVIDERS = ["codex", "claude", "antigravity"];
export const STATUS_LINE_ITEMS = ["model-with-reasoning", "current-dir", "git-branch", "branch-changes", "context-remaining"];
export const SPLIT_BAR_MODES = ["auto", "manual", "off"];
export const SPLIT_BAR_POSITIONS = ["bottom", "top", "left", "right"];
export const BAR_POSITIONS = ["off", ...SPLIT_BAR_POSITIONS];
export const DEFAULT_SIDEBAR_WIDTH = 5;
export const MIN_SIDEBAR_WIDTH = 5;
export const MAX_SIDEBAR_WIDTH = 5;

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
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH
  };
}

export function isDisplayConfig(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && value.version === 1
    && (Object.hasOwn(value, "providers") || Object.hasOwn(value, "providerOrder") || Object.hasOwn(value, "splitBar") || Object.hasOwn(value, "barPosition") || Object.hasOwn(value, "splitBarPosition") || Object.hasOwn(value, "sidebarWidth")));
}

export function providerLabel(provider) {
  return { codex: "Codex", claude: "Claude", antigravity: "Gemini", ai: "AI" }[provider] || provider;
}
