export const PROVIDERS = ["codex", "claude", "antigravity"];
export const STATUS_LINE_ITEMS = ["model-with-reasoning", "current-dir", "git-branch", "branch-changes", "context-remaining"];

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

export function providerLabel(provider) {
  return { codex: "Codex", claude: "Claude", antigravity: "Gemini", ai: "AI" }[provider] || provider;
}
