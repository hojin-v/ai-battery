// Shared pure-JS error formatting and log throttling for Linux HUD services (GJS + Node).

const ANSI_PATTERN = /\u001B\[[0-9;]*[A-Za-z]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

const MISSING_MODULE_PATTERNS = [
  /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/,
  /\bCannot find (?:module|package)\b/i
];

const TIMEOUT_PATTERNS = [
  /\b(?:timed out|timeout|ETIMEDOUT)\b/i
];

const CODE_OR_TRACE_PATTERNS = [
  /node:internal\//,
  /\bNode\.js v\d+\.\d+/,
  /^\s+at\s+\S+/m,
  /^\s*\^+\s*$/m,
  /\b(?:SyntaxError|ReferenceError|TypeError|RangeError|EvalError|URIError|AggregateError)\b/,
  /\b(?:is not defined|is not a function|Cannot read properties of|Cannot access .+ before initialization)\b/,
  /Unexpected (?:token|end of JSON input|non-whitespace character)|Expected property name|JSON\.parse/i,
  /(?:file:\/\/|\/[^\s:'"]+\.[cm]?js|node:[a-z/_-]+):\d+/i,
  /\{\s*\n?\s*code:\s*['"][A-Z_]+['"]/,
  /requireStack:\s*\[/,
  /^\s*throw\s+\w+;/m,
  /\b(?:GLib|Gio|Gdk|Gtk)\.[A-Za-z0-9_]+Error\b/
];

export function looksLikeCodeOrTrace(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  return CODE_OR_TRACE_PATTERNS.some((pattern) => pattern.test(text));
}

function isMissingHudRuntime(text) {
  if (MISSING_MODULE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (/\bENOENT\b/i.test(text) && /(?:panel-snapshot\.js|ai-battery)/i.test(text)) return true;
  return false;
}

function cleanSingleLine(text, maxLength = 120) {
  const normalized = String(text ?? "")
    .replace(ANSI_PATTERN, "")
    .replace(CONTROL_PATTERN, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" · ")
    .replace(/^Error:\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function formatHudError(rawError, { language = "en", timedOut = false, logName = "linux-hud.log", maxLength = 120 } = {}) {
  const ko = language === "ko";
  const raw = String(rawError?.message ?? rawError ?? "").trim();

  if (timedOut || TIMEOUT_PATTERNS.some((pattern) => pattern.test(raw))) {
    return ko ? "응답 시간이 초과되었습니다" : "Request timed out";
  }

  if (isMissingHudRuntime(raw)) {
    return ko
      ? "HUD 실행 파일을 찾을 수 없습니다 · ai-battery hud start로 다시 시작하세요"
      : "HUD files missing · restart with ai-battery hud start";
  }

  if (!raw) {
    return ko ? "일시적 오류가 발생했습니다" : "Temporary error occurred";
  }

  if (looksLikeCodeOrTrace(raw)) {
    if (logName) {
      return ko
        ? `일시적 내부 오류 (${logName} 확인)`
        : `Temporary internal error (see ${logName})`;
    }
    return ko ? "일시적 내부 오류" : "Temporary internal error";
  }

  const cleaned = cleanSingleLine(raw, maxLength);
  if (!cleaned) {
    return ko ? "일시적 오류가 발생했습니다" : "Temporary error occurred";
  }
  return cleaned;
}

export function hudRetryDelaySeconds({ interval = 2, consecutiveErrors = 0 } = {}) {
  const base = Math.max(1, Number(interval) || 2);
  if (consecutiveErrors <= 1) return Math.min(5, base);
  if (consecutiveErrors === 2) return Math.min(10, Math.max(5, base * 2));
  if (consecutiveErrors === 3) return Math.min(20, Math.max(10, base * 4));
  return 30;
}

export function createErrorLogTracker({ repeatIntervalMs = 10 * 60 * 1000 } = {}) {
  let lastRaw = "";
  let suppressed = 0;
  let lastLoggedAt = 0;

  return {
    record(rawError, now = Date.now()) {
      const raw = String(rawError?.message ?? rawError ?? "").trim() || "Unknown error";
      const lines = [];
      if (raw !== lastRaw) {
        if (suppressed > 0) {
          lines.push(`ai-battery-hud: previous error repeated ${suppressed} more time(s)`);
        }
        lastRaw = raw;
        suppressed = 0;
        lastLoggedAt = now;
        lines.push(`ai-battery-hud: ${raw}`);
        return lines;
      }
      suppressed += 1;
      if (now - lastLoggedAt >= repeatIntervalMs) {
        lines.push(`ai-battery-hud: same error repeated ${suppressed} more time(s)`);
        suppressed = 0;
        lastLoggedAt = now;
      }
      return lines;
    },
    clear() {
      const lines = [];
      if (lastRaw) {
        if (suppressed > 0) {
          lines.push(`ai-battery-hud: recovered after ${suppressed + 1} failed check(s)`);
        }
        lastRaw = "";
        suppressed = 0;
        lastLoggedAt = 0;
      }
      return lines;
    }
  };
}
