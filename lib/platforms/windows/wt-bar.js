import { spawn } from "node:child_process";
import { claimSharedBar, clearAutoAttachTrigger, clearTabAiSessions, heartbeatSharedBar, listActiveAiSessions, listWindowSharedBarLeases, markSharedBarDismissed, migrateSharedBarTab, releaseSharedBar } from "../../core/shared-bar.js";
import { createCrossOsLeaseAlive, createCrossOsSessionAlive, nativeTabState, readConfiguredBarPosition, readConfiguredSidebarWidth, readConfiguredSplitBarPosition, resolveCurrentPaneContext, scheduleNativeFocusRestore, sharedBarRoot } from "./shared-bar-platform.js";
import { readWtProfileColorMap } from "./wt-fragment.js";
import { charWidth, stripAnsi, visibleWidth } from "../../core/terminal.js";

const ESC = "\x1b";
const CSI = `${ESC}[`;

export const BAR_ENTER_SEQUENCE = `${CSI}?1049h${CSI}?2026h${CSI}?25l${CSI}?7l${CSI}2J${CSI}H${CSI}?1004h${CSI}?2026l`;
export const BAR_EXIT_SEQUENCE = `${CSI}?2026h${CSI}?1004l${CSI}0m${CSI}?7h${CSI}?25h${CSI}?1049l${CSI}?2026l`;

function clipAnsiLine(text, maxCells) {
  let clean = "";
  let width = 0;
  for (const token of String(text || "").replace(/[\r\n]+/g, " ").match(/\x1b\[[0-?]*[ -/]*[@-~]|./gu) || []) {
    if (token.startsWith(ESC)) { if (token.endsWith("m")) clean += token; continue; }
    const next = charWidth(token);
    if (width + next > Math.max(1, maxCells)) break;
    clean += token;
    width += next;
  }
  return clean;
}

export function formatBarFrame(text, columns = 80, rows = 2) {
  const clean = clipAnsiLine(text, Math.max(1, columns - 1));
  // Paint on Row 1 and clear Row 2 downward only when the buffer has >=2 rows;
  // on a 1-row buffer, CSI 2;1H clamps to Row 1 and CSI J would erase Row 1.
  const clearBelow = Number(rows) >= 2 ? `${CSI}2;1H${CSI}J` : "";
  return `${CSI}?2026h${CSI}0m${CSI}?25l${CSI}1;1H${clean}${CSI}0m${CSI}K${clearBelow}${CSI}?2026l`;
}

function verticalBarColor(percent, running) {
  if (!running) return `${CSI}90m`;
  if (typeof percent !== "number") return `${CSI}90m`;
  if (percent <= 20) return `${CSI}31m`;
  if (percent <= 40) return `${CSI}33m`;
  return `${CSI}32m`;
}

function placeAnsiAt(ansiText, width, startCol) {
  const clipped = clipAnsiLine(ansiText, width);
  const w = visibleWidth(clipped);
  if (w >= width) return clipped;
  const clampedStart = Math.max(0, Math.min(width - w, Math.trunc(startCol)));
  return `${" ".repeat(clampedStart)}${clipped}`;
}

function centerAnsiCell(ansiText, width, alignBias = "left", axis = null) {
  const clipped = clipAnsiLine(ansiText, width);
  const w = visibleWidth(clipped);
  if (w >= width) return clipped;
  if (typeof axis === "number" && Number.isFinite(axis)) {
    const start = axis - Math.floor(w / 2);
    return placeAnsiAt(clipped, width, start);
  }
  const gap = width - w;
  const left = alignBias === "right" ? Math.ceil(gap / 2) : Math.floor(gap / 2);
  return `${" ".repeat(left)}${clipped}`;
}

function placePercentCell(ansiText, plainText, width, axis) {
  const clipped = clipAnsiLine(ansiText, width);
  const w = visibleWidth(clipped);
  if (w >= width) return clipped;
  // Anchor the units digit on `axis` (directly under the vertical battery bar)
  // and `%` at `axis + 1`, so 100% (4ch) -> axis-2, 99% (3ch) -> axis-1,
  // 9% (2ch) -> axis — every length change shifts smoothly around the center axis.
  if (plainText.endsWith("%") && w >= 2 && w <= 4) {
    return placeAnsiAt(clipped, width, axis + 2 - w);
  }
  return centerAnsiCell(clipped, width, "left", axis);
}

function shortVerticalProviderTag(name, width) {
  const lower = String(name || "").toLowerCase();
  const code = lower.startsWith("codex") ? "CDX"
    : lower.startsWith("claude") ? "CLD"
      : (lower.startsWith("gemini") || lower.startsWith("antigravity")) ? "AGY"
        : String(name || "AI").slice(0, 3).toUpperCase();
  return code.slice(0, Math.max(1, width));
}

function verticalProviderTagColor(name, running) {
  const lower = String(name || "").toLowerCase();
  const weight = running ? "1;" : "";
  if (lower.startsWith("gemini") || lower.startsWith("antigravity")) {
    return `${CSI}${weight}38;2;96;165;250m`;
  }
  if (lower.startsWith("claude")) {
    return `${CSI}${weight}38;2;249;115;22m`;
  }
  if (lower.startsWith("codex")) {
    return running ? `${CSI}1;97m` : `${CSI}37m`;
  }
  return running ? `${CSI}1;97m` : `${CSI}90m`;
}

const VERTICAL_PARTIAL_BLOCKS = ["", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

function renderVerticalBatteryRows(percent, barRows, width, running, alignBias = "left", axis = null) {
  const rows = [];
  if (barRows <= 0) return rows;
  const clamped = typeof percent === "number" ? Math.max(0, Math.min(100, percent)) : null;
  const totalEighths = clamped === null ? 0 : Math.round((clamped / 100) * barRows * 8);
  const effectiveEighths = (clamped !== null && clamped > 0 && totalEighths === 0) ? 1 : totalEighths;
  const fillColor = verticalBarColor(clamped, running);
  // Fill bottom-to-top: empty segments show a slim centered rail │, partial uses ▁..▇, full uses █.
  for (let r = barRows - 1; r >= 0; r -= 1) {
    const rowEighths = Math.max(0, Math.min(8, effectiveEighths - (r * 8)));
    const glyph = rowEighths <= 0
      ? `${CSI}90m│${CSI}0m`
      : `${fillColor}${VERTICAL_PARTIAL_BLOCKS[rowEighths]}${CSI}0m`;
    rows.push(centerAnsiCell(glyph, width, alignBias, axis));
  }
  return rows;
}

// Convert a multi-provider ANSI line (separated by ┃) into a 5-column vertical
// battery rail (AGY/CDX/CLD, 3-row battery, %, 5hr / 00:00, 7dy / XX%).
export function formatVerticalStatusLines(text, columns = 5, rows = 30, options = {}) {
  const fullWidth = Boolean(options?.fullWidth);
  const alignBias = options?.alignBias === "right" ? "right" : "left";
  const maxWidth = fullWidth ? Math.max(3, columns) : Math.max(3, columns - 1);
  // Shared vertical center axis so AGY, battery bar, percentages, 5hr, 15:02 (:),
  // 7dy, and 7d% all align to the exact same center column (no per-item drift).
  const axis = maxWidth % 2 === 1
    ? Math.floor(maxWidth / 2)
    : (alignBias === "right" ? Math.ceil((maxWidth - 1) / 2) : Math.floor((maxWidth - 1) / 2));
  const segments = String(text || "").split(/\s*(?:\x1b\[[0-?]*[ -/]*[@-~])*┃(?:\x1b\[[0-?]*[ -/]*[@-~])*\s*/u).filter(Boolean);
  if (!segments.length) return [];

  const providerCount = segments.length;
  const dividersCount = Math.max(0, providerCount - 1);
  const rowsPerProvider = Math.floor(Math.max(1, rows - dividersCount) / providerCount);
  const showWeekLabel = rowsPerProvider >= 9;
  const showWeek = rowsPerProvider >= 7;
  const showResetLabel = rowsPerProvider >= 6;
  const showReset = rowsPerProvider >= 4;
  const fixedRows = 2
    + (showReset ? 1 : 0) + (showResetLabel ? 1 : 0)
    + (showWeek ? 1 : 0) + (showWeekLabel ? 1 : 0);
  const barRows = Math.max(0, Math.min(3, rowsPerProvider - fixedRows));

  const out = [];
  const divider = `${CSI}90m${"─".repeat(Math.min(maxWidth, 5))}${CSI}0m`;

  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) out.push(centerAnsiCell(divider, maxWidth, alignBias, axis));
    const rawSegment = segments[i];
    const parts = rawSegment.split(/\s*(?:\x1b\[[0-?]*[ -/]*[@-~])*│(?:\x1b\[[0-?]*[ -/]*[@-~])*\s*/u).map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;

    const headPlain = stripAnsi(parts[0]).trim();
    const running = !/^\s*\x1b\[(?:2|90|38;5;24[0-9])m/.test(parts[0]) && /\x1b\[(?:1|32|33|31|36|37|97|38;2)/.test(rawSegment);
    const headMatch = headPlain.match(/^(Codex|Claude|Gemini|Antigravity)\b(.*)$/i);
    if (!headMatch) {
      out.push(centerAnsiCell(clipAnsiLine(headPlain, maxWidth), maxWidth, alignBias, axis));
      continue;
    }

    const tag = shortVerticalProviderTag(headMatch[1], maxWidth);
    const pctMatch = headMatch[2].match(/(\d{1,3})%/);
    const percent = pctMatch ? Number(pctMatch[1]) : null;
    const pctText = percent !== null ? `${percent}%` : "--%";

    const tagAnsi = `${verticalProviderTagColor(headMatch[1], running)}${tag}${CSI}0m`;
    const pctAnsi = running
      ? `${CSI}1m${verticalBarColor(percent, true)}${pctText}${CSI}0m`
      : `${CSI}90m${pctText}${CSI}0m`;

    out.push(centerAnsiCell(tagAnsi, maxWidth, alignBias, axis));
    for (const barRow of renderVerticalBatteryRows(percent, barRows, maxWidth, running, alignBias, axis)) {
      out.push(barRow);
    }
    out.push(placePercentCell(pctAnsi, pctText, maxWidth, axis));

    const metaColor = running ? `${CSI}37m` : `${CSI}90m`;
    let resetText = null;
    let weekText = null;
    for (let p = 1; p < parts.length; p += 1) {
      const plain = stripAnsi(parts[p]).trim();
      const fiveMatch = plain.match(/^5h\s+(.+)$/i);
      if (fiveMatch) { resetText = fiveMatch[1]; continue; }
      const weekMatch = plain.match(/^7d\s+(\d{1,3})%$/i);
      if (weekMatch) { weekText = `${weekMatch[1]}%`; }
    }
    if (showReset && resetText) {
      if (showResetLabel) out.push(centerAnsiCell(`${CSI}90m5h${CSI}0m`, maxWidth, alignBias, axis));
      out.push(centerAnsiCell(`${metaColor}${resetText}${CSI}0m`, maxWidth, alignBias, axis));
    }
    if (showWeek && weekText) {
      if (showWeekLabel) out.push(centerAnsiCell(`${CSI}90m7d${CSI}0m`, maxWidth, alignBias, axis));
      out.push(placePercentCell(`${metaColor}${weekText}${CSI}0m`, weekText, maxWidth, axis));
    }
  }
  return out.slice(0, Math.max(1, rows));
}

export function formatVerticalBarFrame(textOrLines, columns = 24, rows = 20) {
  const lines = Array.isArray(textOrLines)
    ? textOrLines.slice(0, Math.max(1, rows)).map(line => clipAnsiLine(line, Math.max(1, columns)))
    : formatVerticalStatusLines(textOrLines, columns, rows, { fullWidth: true });
  let frame = `${CSI}?2026h${CSI}0m${CSI}?25l`;
  for (let r = 0; r < lines.length; r += 1) {
    frame += `${CSI}${r + 1};1H${lines[r]}${CSI}0m${CSI}K`;
  }
  if (lines.length < rows) {
    frame += `${CSI}${lines.length + 1};1H${CSI}J`;
  }
  return `${frame}${CSI}?2026l`;
}

export function resolveTabAntigravityAccount(sessions = []) {
  const candidates = (sessions || [])
    .filter(s => s?.provider === "antigravity" && (s.accountKey || s.accountId))
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  if (!candidates.length) return null;
  return {
    id: String(candidates[0].accountId || ""),
    usageKey: String(candidates[0].accountKey || "")
  };
}

export function resolveTabThemeColors(sessions = [], colorMap = null) {
  if (!colorMap) return null;
  for (const session of sessions || []) {
    const guid = String(session?.profileId || "").trim().toLowerCase();
    if (guid && colorMap.byGuid?.has(guid)) return colorMap.byGuid.get(guid);
  }
  for (const session of sessions || []) {
    if (String(session?.profileId || "").trim()) continue;
    const distro = String(session?.wslDistro || "").trim().toLowerCase();
    if (distro && colorMap.byDistro?.has(distro)) return colorMap.byDistro.get(distro);
    if (distro.startsWith("ubuntu") && colorMap.byDistro?.has("ubuntu")) return colorMap.byDistro.get("ubuntu");
  }
  return colorMap.defaultColors || null;
}

export function oscThemeSequence(colors) {
  if (!colors) return "";
  let seq = "";
  if (colors.background) seq += `${ESC}]11;${colors.background}\x07`;
  if (colors.foreground) seq += `${ESC}]10;${colors.foreground}\x07`;
  return seq;
}

// Detect when all upper work panes in the tab were closed and Windows Terminal
// expanded the remaining bottom/top/side bar pane to occupy the whole tab.
export function shouldAutoExitOnResize({
  initialRows = 2,
  currentRows = 2,
  windowClientHeight = 0,
  vertical = false,
  initialColumns = 24,
  currentColumns = 24
}) {
  if (vertical) {
    const cols = Number(currentColumns) || 0;
    const startCols = Math.max(8, Number(initialColumns) || 24);
    return cols >= Math.max(60, Math.round(startCols * 2.5));
  }
  const rows = Number(currentRows) || 0;
  const start = Math.max(1, Number(initialRows) || 2);
  if (rows < 8) return false;
  if (Number(windowClientHeight) > 0) {
    // At 10pt font (~14-16 DIPs/row), occupying >= 50% of window height means no
    // sibling work panes remain above the bar.
    return rows * 13 >= Number(windowClientHeight) * 0.5;
  }
  return rows >= Math.max(10, start * 3);
}

// Decide whether the shared bar should auto-close based on live tab pane count.
// Only evaluates when our tab is currently selected (so switching to another tab
// with fewer panes never closes this tab's bar).
export function evaluateSplitLifecycle({
  myTab = "",
  selectedTab = "",
  paneCount = 0,
  hadMultipleWorkPanes = false,
  activeAiSessions = null,
  hadMultipleAiSessions = false,
  singlePaneBar = false,
  hadAnyAiSession = false
}) {
  const aiCount = activeAiSessions === null || activeAiSessions === undefined ? null : Number(activeAiSessions);
  const nextHadMultiAi = hadMultipleAiSessions || (aiCount !== null && aiCount >= 2);
  const nextHadAnyAi = hadAnyAiSession || (aiCount !== null && aiCount >= 1);
  const onSameTab = Boolean(myTab && selectedTab && myTab === selectedTab);
  const nextHadSplit = hadMultipleWorkPanes || (onSameTab && paneCount >= 3);

  // When running as a non-bottom single-pane positioned bar (e.g. Claude/Gemini
  // at top/left/right), keep the bar alive while >= 1 AI session is active and
  // exit cleanly once all AI sessions close.
  if (singlePaneBar) {
    if (nextHadAnyAi && aiCount !== null && aiCount <= 0) {
      return {
        hadMultipleWorkPanes: nextHadSplit,
        hadMultipleAiSessions: nextHadMultiAi,
        hadAnyAiSession: nextHadAnyAi,
        shouldExit: true,
        reason: "ai-sessions-ended"
      };
    }
    if (onSameTab && paneCount > 0 && paneCount <= 1) {
      return {
        hadMultipleWorkPanes: nextHadSplit,
        hadMultipleAiSessions: nextHadMultiAi,
        hadAnyAiSession: nextHadAnyAi,
        shouldExit: true,
        reason: "last-pane-closed"
      };
    }
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      hadAnyAiSession: nextHadAnyAi,
      shouldExit: false,
      reason: null
    };
  }

  if (!onSameTab || !paneCount) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      hadAnyAiSession: nextHadAnyAi,
      shouldExit: false,
      reason: null
    };
  }

  if (paneCount <= 1) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      hadAnyAiSession: nextHadAnyAi,
      shouldExit: true,
      reason: "last-pane-closed"
    };
  }
  if (nextHadSplit && paneCount === 2) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      hadAnyAiSession: nextHadAnyAi,
      shouldExit: true,
      reason: "split-ended"
    };
  }
  // Keep the unified bar open as long as the tab stays split (paneCount >= 3)
  // AND at least one AI session (agy/codex/claude) is still running. Once ALL
  // AI sessions in the tab exit (aiCount <= 0), close the bar cleanly even if
  // plain shell panes remain split.
  if (nextHadAnyAi && aiCount !== null && aiCount <= 0) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      hadAnyAiSession: nextHadAnyAi,
      shouldExit: true,
      reason: "ai-sessions-ended"
    };
  }
  return {
    hadMultipleWorkPanes: nextHadSplit,
    hadMultipleAiSessions: nextHadMultiAi,
    hadAnyAiSession: nextHadAnyAi,
    shouldExit: false,
    reason: null
  };
}

export function handleBarInputChunk(chunk, { onFocusIn, onFocusOut, onQuit } = {}) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
  if (text.includes("\x03") || /(?:^|[^\x1b])q/i.test(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))) {
    onQuit?.();
    return "quit";
  }
  const lastIn = text.lastIndexOf(`${CSI}I`);
  const lastOut = text.lastIndexOf(`${CSI}O`);
  if (lastIn >= 0 && lastIn > lastOut) {
    onFocusIn?.();
    return "focus-in";
  }
  if (lastOut >= 0 && lastOut > lastIn) {
    onFocusOut?.();
    return "focus-out";
  }
  return "ignored";
}

function defaultBounceFocus() {
  try {
    const child = spawn("wt.exe", ["-w", "0", "move-focus", "previous"], {
      stdio: "ignore",
      detached: true,
      windowsHide: true
    });
    child.on?.("error", () => {});
    child.unref();
  } catch { /* Best-effort focus bounce. */ }
}

const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function runSharedBar({
  intervalSeconds = 2,
  renderLine,
  stdout = process.stdout,
  stdin = process.stdin,
  env = process.env,
  resolveContext = undefined,
  resolveTabState = undefined,
  bounceFocus = defaultBounceFocus,
  autoExitEnabled = true,
  focusBounceEnabled = true,
  focusBounceGraceMs = 600,
  startupTabRetryDelayMs = 80
}) {
  const root = sharedBarRoot(env);
  const customResolver = resolveContext !== undefined;
  const getContext = resolveContext || (() => resolveCurrentPaneContext("direct", { ownerPid: process.pid, env, forceTab: true, includePaneCount: true }));
  if (!customResolver && readConfiguredBarPosition(env) === "off") {
    return { reason: "bar-off", active: false };
  }
  const barPosition = readConfiguredSplitBarPosition(env);
  const initialSidebarWidth = readConfiguredSidebarWidth(env);
  const isVerticalPosition = barPosition === "left" || barPosition === "right";
  const colorMap = !customResolver ? readWtProfileColorMap(env) : null;
  let lastThemeKey = "";
  let enteredAltScreen = false;
  let earlyFrame = null;

  // Paint the live usage frame BEFORE spawning PaneContext.exe (~200-300ms UIA
  // probe) so the newly opened root-split bar pane renders immediately instead
  // of flashing an empty black box during startup.
  if (process.platform === "win32" && !customResolver) {
    try {
      const cols = Math.max(5, Number(stdout.columns) || 80);
      const rows = Math.max(1, Number(stdout.rows) || 2);
      const vertical = (isVerticalPosition && rows >= 4) || (cols <= 48 && rows >= 8);
      const barWidth = vertical ? Math.max(4, Math.min(10, cols - 7)) : undefined;
      const defaultColors = colorMap?.defaultColors || null;
      stdout.write(BAR_ENTER_SEQUENCE);
      enteredAltScreen = true;
      if (defaultColors) {
        const seq = oscThemeSequence(defaultColors);
        if (seq) {
          lastThemeKey = `${defaultColors.background || ""}|${defaultColors.foreground || ""}`;
          stdout.write(seq);
        }
      }
      const text = renderLine(vertical ? 240 : cols, { barWidth });
      earlyFrame = vertical ? formatVerticalBarFrame(text, cols, rows) : formatBarFrame(text, cols, rows);
      stdout.write(earlyFrame);
    } catch {}
  }

  let context = null;
  let leaseFile = null;
  let ownerStartedAt = "";
  let myClaimedAt = Date.now();

  if (process.platform === "win32" || customResolver) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        context = getContext();
      } catch {
        context = null;
      }
      if (!context?.window || context.tab || attempt === 2) break;
      if (startupTabRetryDelayMs > 0) Atomics.wait(WAIT_ARRAY, 0, 0, startupTabRetryDelayMs);
    }
    if (context?.window) {
      ownerStartedAt = String(context.startedAt || "");
      const claim = claimSharedBar({
        root,
        context,
        pid: process.pid,
        startedAt: ownerStartedAt,
        barPaneCount: Number(context.barPaneCount) || 0
      });
      if (!claim.claimed) {
        if (enteredAltScreen) {
          try {
            if (lastThemeKey) stdout.write(`${ESC}]111\x07${ESC}]110\x07`);
            stdout.write(BAR_EXIT_SEQUENCE);
          } catch {}
        }
        // Another live AI Battery Bar is already active in this tab.
        return Promise.resolve({ exited: true, reason: claim.reason, existingPid: claim.existing?.pid });
      }
      if (claim.claimed) {
        leaseFile = claim.leaseFile;
        myClaimedAt = Number(claim.record?.claimedAt) || myClaimedAt;
      }
    }
  }

  return new Promise((resolve) => {
    let closed = false;
    let lastFrame = earlyFrame;
    const startedAtMs = Date.now();
    let lastBounceAt = 0;
    let heartbeatFailures = 0;
    let autoExitTimer = null;
    let startupFocusTimer = null;
    let pollTimer = null;
    let lifecycleTimer = null;
    let barHasFocus = false;
    let currentContext = context;
    let currentTab = String(context?.tab || "");
    let hadMultipleWorkPanes = Number(context?.paneCount || 0) >= 3;
    const activeSessionsNow = () => currentContext?.window
      ? listActiveAiSessions({ root, context: currentContext, isAlive: createCrossOsSessionAlive({ root, context: currentContext, env }) })
      : [];
    const initialSessions = activeSessionsNow();
    let currentSessions = initialSessions;
    let hadMultipleAiSessions = initialSessions.length >= 2;
    let hadAnyAiSession = initialSessions.length >= 1;
    const singlePaneBar = false;
    const initialRows = Math.max(1, Number(stdout.rows) || 2);
    const initialColumns = Math.max(5, Number(stdout.columns) || 80);
    const intervalMs = Math.max(500, Math.round((Number(intervalSeconds) || 2) * 1000));

    const syncThemeColors = (sessions) => {
      if (!colorMap || closed) return;
      const colors = resolveTabThemeColors(sessions, colorMap);
      const nextKey = colors ? `${colors.background || ""}|${colors.foreground || ""}` : "";
      if (!nextKey || nextKey === lastThemeKey) return;
      lastThemeKey = nextKey;
      const seq = oscThemeSequence(colors);
      if (seq) {
        try { stdout.write(seq); } catch {}
      }
    };

    const draw = (force = false) => {
      if (closed) return;
      const cols = Math.max(5, Number(stdout.columns) || 80);
      const rows = Math.max(1, Number(stdout.rows) || 2);
      const vertical = (isVerticalPosition && rows >= 4) || (cols <= 48 && rows >= 8);
      let text;
      try {
        const barWidth = vertical ? Math.max(4, Math.min(10, cols - 7)) : undefined;
        const antigravityAccount = resolveTabAntigravityAccount(currentSessions);
        const activeProviders = new Set((currentSessions || []).map(s => s?.provider).filter(Boolean));
        text = renderLine(vertical ? 240 : cols, { barWidth, antigravityAccount, activeProviders });
      } catch {
        return;
      }
      const frame = vertical
        ? formatVerticalBarFrame(text, cols, rows)
        : formatBarFrame(text, cols, rows);
      if (!force && frame === lastFrame) return;
      lastFrame = frame;
      try { stdout.write(frame); } catch { /* Stream closing. */ }
    };

    const stop = (reason = "exit") => {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      clearInterval(lifecycleTimer);
      if (autoExitTimer) clearTimeout(autoExitTimer);
      if (startupFocusTimer) clearTimeout(startupFocusTimer);
      stdout.off?.("resize", onResize);
      stdin.off?.("data", onData);
      try { if (stdin.isTTY && oldRaw !== undefined) stdin.setRawMode?.(oldRaw); } catch {}
      try { stdin.pause?.(); } catch {}
      for (const [signal, handler] of signalHandlers) process.off(signal, handler);
      try {
        if (lastThemeKey) stdout.write(`${ESC}]111\x07${ESC}]110\x07`);
        stdout.write(BAR_EXIT_SEQUENCE);
      } catch {}
      if (currentContext?.window) {
        if (reason === "user-quit") {
          markSharedBarDismissed({ root, context: currentContext, sessions: activeSessionsNow() });
        } else if (["SIGINT", "SIGBREAK", "SIGHUP"].includes(reason)) {
          const activeSessions = activeSessionsNow();
          if (activeSessions.length >= 2) {
            markSharedBarDismissed({ root, context: currentContext, sessions: activeSessions });
          }
        }
      }
      if (["split-ended", "last-pane-closed"].includes(reason) && currentContext?.window) clearTabAiSessions({ root, context: currentContext });
      const releaseHandles = () => {
        if (["config-changed", "ai-sessions-ended", "split-ended"].includes(reason) && currentContext?.window) {
          clearAutoAttachTrigger({ root, context: currentContext });
        }
        if (leaseFile) {
          releaseSharedBar({ leaseFile, pid: process.pid, startedAt: ownerStartedAt });
          leaseFile = null;
        }
      };
      const focusRestoreArmed = !customResolver && currentContext?.window && reason !== "last-pane-closed"
        ? scheduleNativeFocusRestore(currentContext.window, currentTab, process.pid, env)
        : false;
      if (focusRestoreArmed) {
        setTimeout(() => {
          releaseHandles();
          resolve({ exited: true, reason });
        }, 120);
      } else {
        releaseHandles();
        resolve({ exited: true, reason });
      }
    };

    const onResize = () => {
      if (closed) return;
      const currentRows = Number(stdout.rows) || 2;
      const currentColumns = Number(stdout.columns) || 80;
      if (autoExitEnabled && !currentTab && shouldAutoExitOnResize({
        initialRows,
        currentRows,
        windowClientHeight: context?.clientHeight || 0,
        vertical: isVerticalPosition,
        initialColumns,
        currentColumns
      })) {
        if (!autoExitTimer) {
          autoExitTimer = setTimeout(() => {
            autoExitTimer = null;
            const settledRows = Number(stdout.rows) || 2;
            const settledCols = Number(stdout.columns) || 80;
            if (shouldAutoExitOnResize({
              initialRows,
              currentRows: settledRows,
              windowClientHeight: context?.clientHeight || 0,
              vertical: isVerticalPosition,
              initialColumns,
              currentColumns: settledCols
            })) {
              stop("last-pane-closed");
            }
          }, 250);
        }
        return;
      }
      if (autoExitTimer) {
        clearTimeout(autoExitTimer);
        autoExitTimer = null;
      }
      draw(true);
    };

    const onData = (chunk) => {
      if (closed) return;
      handleBarInputChunk(chunk, {
        onQuit: () => stop("user-quit"),
        onFocusOut: () => {
          barHasFocus = false;
        },
        onFocusIn: () => {
          barHasFocus = true;
          if (!focusBounceEnabled) return;
          const now = Date.now();
          if (now - startedAtMs < focusBounceGraceMs) return;
          if (now - lastBounceAt < 250) return;
          lastBounceAt = now;
          bounceFocus();
        }
      });
    };
    if (focusBounceEnabled) {
      startupFocusTimer = setTimeout(() => {
        startupFocusTimer = null;
        if (closed || !barHasFocus) return;
        const now = Date.now();
        if (now - lastBounceAt < 250) return;
        lastBounceAt = now;
        bounceFocus();
      }, focusBounceGraceMs + 150);
    }

    const signalHandlers = new Map();
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
      const handler = () => stop(signal);
      try {
        process.once(signal, handler);
        signalHandlers.set(signal, handler);
      } catch {}
    }

    const oldRaw = stdin.isTTY ? stdin.isRaw : undefined;
    try {
      if (stdin.isTTY) {
        stdin.setRawMode?.(true);
        stdin.resume?.();
        stdin.on("data", onData);
      }
    } catch {}
    stdout.on?.("resize", onResize);

    if (!enteredAltScreen) {
      try { stdout.write(BAR_ENTER_SEQUENCE); } catch {}
    }
    syncThemeColors(initialSessions);
    draw(!enteredAltScreen || Boolean(resolveTabAntigravityAccount(initialSessions)));

    lifecycleTimer = setInterval(() => {
      if (closed || !autoExitEnabled || !currentContext?.window) return;
      try {
        if (!customResolver) {
          if (readConfiguredBarPosition(env) === "off") {
            stop("config-changed");
            return;
          }
          const nextPos = readConfiguredSplitBarPosition(env);
          const nextSideW = readConfiguredSidebarWidth(env);
          if (nextPos !== barPosition || (isVerticalPosition && nextSideW !== initialSidebarWidth)) {
            stop("config-changed");
            return;
          }
        }
        // Use UIA-only --tab-state on cached window HWND (zero AttachConsole churn).
        const live = resolveTabState
          ? resolveTabState(currentContext.window)
          : (customResolver ? getContext() : nativeTabState(currentContext.window, env));
        const liveTabId = String(live?.tab || "");
        const liveTabs = Array.isArray(live?.tabs) ? live.tabs.filter(Boolean) : [];
        const liveBarPanes = Number(live?.barPaneCount) || 0;
        const leaseAlive = createCrossOsLeaseAlive({ env });

        // Migrate lease + sessions when Windows Terminal transitions between
        // hidden-tab-strip ("single-tab") and visible TabItem RuntimeIds.
        let migratedTarget = "";
        if (currentTab === "single-tab" && liveTabId && liveTabId !== "single-tab") {
          if (liveTabs.length === 1) {
            migratedTarget = liveTabs[0];
          } else if (liveBarPanes >= 1) {
            migratedTarget = liveTabId;
          } else if (liveTabs.length === 2 && liveBarPanes === 0) {
            migratedTarget = liveTabs.find(t => t !== liveTabId) || "";
          }
        } else if (currentTab && currentTab !== "single-tab" && liveTabId === "single-tab") {
          migratedTarget = "single-tab";
        }
        if (migratedTarget && migratedTarget !== currentTab) {
          const moved = migrateSharedBarTab({
            root,
            window: currentContext.window,
            fromTab: currentTab,
            toTab: migratedTarget,
            pid: process.pid,
            startedAt: ownerStartedAt,
            isAlive: leaseAlive
          });
          if (moved.migrated) {
            currentTab = migratedTarget;
            currentContext = { ...currentContext, tab: migratedTarget };
            leaseFile = moved.leaseFile;
          } else if (moved.reason === "target-active") {
            stop("duplicate-bar");
            return;
          }
        }

        // Self-heal if two AI Battery Bar panes somehow exist in the same selected tab:
        // the younger bar exits cleanly so only the older bar remains.
        if (currentTab && currentTab === liveTabId && liveBarPanes >= 2) {
          const leases = listWindowSharedBarLeases({ root, window: currentContext.window, isAlive: leaseAlive });
          const olderInSameTab = leases.find(item =>
            item.pid !== process.pid
            && (item.tab === currentTab || item.tab === "single-tab")
            && (
              Number(item.claimedAt || 0) < myClaimedAt
              || (Number(item.claimedAt || 0) === myClaimedAt && Number(item.pid) < process.pid)
            )
          );
          if (olderInSameTab) {
            stop("duplicate-bar");
            return;
          }
        }

        const liveSessions = activeSessionsNow();
        const prevAccount = resolveTabAntigravityAccount(currentSessions);
        const nextAccount = resolveTabAntigravityAccount(liveSessions);
        currentSessions = liveSessions;
        syncThemeColors(liveSessions);
        if ((prevAccount?.usageKey || "") !== (nextAccount?.usageKey || "") || (prevAccount?.id || "") !== (nextAccount?.id || "")) {
          draw(true);
        }
        const check = evaluateSplitLifecycle({ myTab: currentTab, selectedTab: liveTabId,
          paneCount: Number(live?.paneCount || 0), hadMultipleWorkPanes, hadMultipleAiSessions,
          activeAiSessions: liveSessions.length, singlePaneBar, hadAnyAiSession });
        hadMultipleWorkPanes = check.hadMultipleWorkPanes;
        hadMultipleAiSessions = check.hadMultipleAiSessions;
        hadAnyAiSession = check.hadAnyAiSession ?? hadAnyAiSession;
        if (check.shouldExit) stop(check.reason);
      } catch { /* A transient probe failure must not close a working bar. */ }
    }, 1000);

    pollTimer = setInterval(() => {
      if (closed) return;
      if (leaseFile) {
        let aliveLease = false;
        try {
          aliveLease = heartbeatSharedBar({ leaseFile, pid: process.pid, startedAt: ownerStartedAt });
        } catch {
          aliveLease = false;
        }
        if (aliveLease) {
          heartbeatFailures = 0;
        } else {
          heartbeatFailures += 1;
          if (heartbeatFailures >= 3) {
            stop("lease-lost");
            return;
          }
        }
      }
      draw(false);
    }, intervalMs);
  });
}
