import { spawn } from "node:child_process";
import { claimSharedBar, clearTabAiSessions, heartbeatSharedBar, listActiveAiSessions, markSharedBarDismissed, releaseSharedBar } from "../../core/shared-bar.js";
import { resolveCurrentPaneContext, sharedBarRoot } from "./shared-bar-platform.js";
import { WT_BAR_PROFILE_GUID } from "./wt-fragment.js";
import { charWidth } from "../../core/terminal.js";

const ESC = "\x1b";
const CSI = `${ESC}[`;

export const BAR_ENTER_SEQUENCE = `${CSI}?1049h${CSI}?2026h${CSI}?25l${CSI}?7l${CSI}2J${CSI}H${CSI}?1004h${CSI}?2026l`;
export const BAR_EXIT_SEQUENCE = `${CSI}?2026h${CSI}?1004l${CSI}0m${CSI}?7h${CSI}?25h${CSI}?1049l${CSI}?2026l`;

export function formatBarFrame(text, columns = 80) {
  let clean = "";
  let width = 0;
  for (const token of String(text || "").replace(/[\r\n]+/g, " ").match(/\x1b\[[0-?]*[ -/]*[@-~]|./gu) || []) {
    if (token.startsWith(ESC)) { if (token.endsWith("m")) clean += token; continue; }
    const next = charWidth(token);
    if (width + next > Math.max(1, columns - 1)) break;
    clean += token;
    width += next;
  }
  // Paint on Row 1 and explicitly clear Row 2 so even when Windows Terminal
  // keeps a 2-cell internal buffer (MINIMUM_VISIBLE_CELLS = 2), the second row
  // stays completely blank and unobtrusive.
  return `${CSI}?2026h${CSI}0m${CSI}?25l${CSI}1;1H${clean}${CSI}0m${CSI}K${CSI}2;1H${CSI}2K${CSI}?2026l`;
}

// Detect when all upper work panes in the tab were closed and Windows Terminal
// expanded the remaining bottom bar pane to occupy the whole tab.
export function shouldAutoExitOnResize({ initialRows = 2, currentRows = 2, windowClientHeight = 0 }) {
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
  hadMultipleAiSessions = false
}) {
  const aiCount = activeAiSessions === null || activeAiSessions === undefined ? null : Number(activeAiSessions);
  const nextHadMultiAi = hadMultipleAiSessions || (aiCount !== null && aiCount >= 2);
  const onSameTab = Boolean(myTab && selectedTab && myTab === selectedTab);
  const nextHadSplit = hadMultipleWorkPanes || (onSameTab && paneCount >= 3);

  // If 2+ AI sessions were active and the user exited one or both (even without
  // closing the split pane), automatically close the shared bar so a single
  // remaining AI pane returns to its responsive single-pane display.
  if (nextHadMultiAi && aiCount !== null && aiCount <= 1) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      shouldExit: true,
      reason: "ai-sessions-ended"
    };
  }

  if (!onSameTab || !paneCount) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      shouldExit: false,
      reason: null
    };
  }

  if (paneCount <= 1) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      shouldExit: true,
      reason: "last-pane-closed"
    };
  }
  if (nextHadSplit && paneCount === 2) {
    return {
      hadMultipleWorkPanes: nextHadSplit,
      hadMultipleAiSessions: nextHadMultiAi,
      shouldExit: true,
      reason: "split-ended"
    };
  }
  return {
    hadMultipleWorkPanes: nextHadSplit,
    hadMultipleAiSessions: nextHadMultiAi,
    shouldExit: false,
    reason: null
  };
}

export function handleBarInputChunk(chunk, { onFocusIn, onQuit } = {}) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
  if (text.includes("\x03") || /(?:^|[^\x1b])q/i.test(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))) {
    onQuit?.();
    return "quit";
  }
  if (text.includes(`${CSI}I`)) {
    onFocusIn?.();
    return "focus-in";
  }
  return "ignored";
}

function defaultBounceFocus() {
  try {
    const child = spawn("wt.exe", ["-w", "0", "move-focus", "up"], {
      stdio: "ignore",
      detached: true,
      windowsHide: true
    });
    child.unref();
  } catch { /* Best-effort focus bounce. */ }
}

export function buildWtLaunchArgs({ attachCurrent = false, profileName = WT_BAR_PROFILE_GUID, splitSize = 0.08 } = {}) {
  if (attachCurrent) {
    throw new Error("Use the Windows Terminal command palette action: AI Battery: Attach shared status bar");
  }
  return ["-w", "0", "new-tab", ";", "split-pane", "-H", "-s", String(splitSize), "-p", profileName, ";", "move-focus", "up"];
}

export function launchWtWithBar({
  attachCurrent = false,
  profileName = WT_BAR_PROFILE_GUID,
  splitSize = 0.08,
  spawnFn = spawn
} = {}) {
  const wtArgs = buildWtLaunchArgs({ attachCurrent, profileName, splitSize });
  const child = spawnFn("wt.exe", wtArgs, {
    stdio: "ignore",
    detached: true,
    windowsHide: true
  });
  child.unref?.();
  child.on?.("error", () => {});
  return { ok: true, command: "wt.exe", args: wtArgs };
}

export function runSharedBar({
  intervalSeconds = 2,
  renderLine,
  stdout = process.stdout,
  stdin = process.stdin,
  env = process.env,
  resolveContext = () => resolveCurrentPaneContext("direct", { ownerPid: process.pid, env, forceTab: true }),
  bounceFocus = defaultBounceFocus,
  autoExitEnabled = true,
  focusBounceEnabled = true
}) {
  const root = sharedBarRoot(env);
  let context = null;
  let leaseFile = null;
  let ownerStartedAt = "";

  if (process.platform === "win32" || resolveContext !== undefined) {
    try {
      context = resolveContext();
    } catch {
      context = null;
    }
    if (context?.window) {
      ownerStartedAt = String(context.startedAt || "");
      const claim = claimSharedBar({
        root,
        context,
        pid: process.pid,
        startedAt: ownerStartedAt
      });
      if (!claim.claimed) {
        // Another live AI Battery Bar is already active in this tab.
        return Promise.resolve({ exited: true, reason: claim.reason, existingPid: claim.existing?.pid });
      }
      if (claim.claimed) leaseFile = claim.leaseFile;
    }
  }

  return new Promise((resolve) => {
    let closed = false;
    let lastFrame = null;
    let lastBounceAt = 0;
    let autoExitTimer = null;
    let pollTimer = null;
    let lifecycleTimer = null;
    let hadMultipleWorkPanes = Number(context?.paneCount || 0) >= 3;
    const initialSessions = context?.window ? listActiveAiSessions({ root, context }) : [];
    let hadMultipleAiSessions = initialSessions.length >= 2;
    const myTab = String(context?.tab || "");
    const initialRows = Math.max(1, Number(stdout.rows) || 2);
    const intervalMs = Math.max(500, Math.round((Number(intervalSeconds) || 2) * 1000));

    const draw = (force = false) => {
      if (closed) return;
      const cols = Math.max(20, Number(stdout.columns) || 80);
      const text = renderLine(cols);
      const frame = formatBarFrame(text, cols);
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
      stdout.off?.("resize", onResize);
      stdin.off?.("data", onData);
      try { if (stdin.isTTY && oldRaw !== undefined) stdin.setRawMode?.(oldRaw); } catch {}
      try { stdin.pause?.(); } catch {}
      for (const [signal, handler] of signalHandlers) process.off(signal, handler);
      try { stdout.write(BAR_EXIT_SEQUENCE); } catch {}
      if (reason === "user-quit" && context?.window) {
        markSharedBarDismissed({ root, context, sessions: listActiveAiSessions({ root, context }) });
      }
      if (["split-ended", "last-pane-closed"].includes(reason) && context?.window) clearTabAiSessions({ root, context });
      if (leaseFile) {
        releaseSharedBar({ leaseFile, pid: process.pid, startedAt: ownerStartedAt });
        leaseFile = null;
      }
      resolve({ exited: true, reason });
    };

    const onResize = () => {
      if (closed) return;
      const currentRows = Number(stdout.rows) || 2;
      if (autoExitEnabled && !myTab && shouldAutoExitOnResize({
        initialRows,
        currentRows,
        windowClientHeight: context?.clientHeight || 0
      })) {
        if (!autoExitTimer) {
          autoExitTimer = setTimeout(() => {
            autoExitTimer = null;
            const settledRows = Number(stdout.rows) || 2;
            if (shouldAutoExitOnResize({
              initialRows,
              currentRows: settledRows,
              windowClientHeight: context?.clientHeight || 0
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
        onFocusIn: () => {
          if (!focusBounceEnabled) return;
          const now = Date.now();
          if (now - lastBounceAt < 250) return;
          lastBounceAt = now;
          bounceFocus();
        }
      });
    };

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

    try { stdout.write(BAR_ENTER_SEQUENCE); } catch {}
    draw(true);

    lifecycleTimer = setInterval(() => {
      if (closed || !autoExitEnabled || !context?.window) return;
      try {
        const live = resolveContext();
        const check = evaluateSplitLifecycle({ myTab, selectedTab: String(live?.tab || ""),
          paneCount: Number(live?.paneCount || 0), hadMultipleWorkPanes, hadMultipleAiSessions,
          activeAiSessions: listActiveAiSessions({ root, context }).length });
        hadMultipleWorkPanes = check.hadMultipleWorkPanes;
        hadMultipleAiSessions = check.hadMultipleAiSessions;
        if (check.shouldExit) stop(check.reason);
      } catch { /* A transient probe failure must not close a working bar. */ }
    }, 1000);

    pollTimer = setInterval(() => {
      if (closed) return;
      if (leaseFile) {
        if (!heartbeatSharedBar({ leaseFile, pid: process.pid, startedAt: ownerStartedAt })) { stop("lease-lost"); return; }
      }
      draw(false);
    }, intervalMs);
  });
}
