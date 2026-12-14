import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicRename } from "./atomic-rename.js";

const DEFAULT_STALE_MS = 15000;
const DEFAULT_SESSION_IDLE_MS = 15000;
const DEFAULT_TRIGGER_COOLDOWN_MS = 4000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    atomicRename(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* Already renamed or cleaned up. */ }
  }
}

function defaultIsAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function validBarContext(context) {
  return Number(context?.window) > 0 && Boolean(context?.tab);
}

export function sharedBarTabDir(root, context) {
  const windowId = String(context.window);
  const tabSegment = context?.tab
    ? `tab-${crypto.createHash("sha256").update(String(context.tab)).digest("hex").slice(0, 16)}`
    : "window";
  return path.join(root, windowId, tabSegment);
}

export function sharedBarLeasePath(root, context) {
  return path.join(sharedBarTabDir(root, context), "bar.json");
}

function sessionsDirPath(root, context) {
  return path.join(sharedBarTabDir(root, context), "sessions");
}

function triggerStatePath(root, context) {
  return path.join(sharedBarTabDir(root, context), "trigger.json");
}

function dismissedStatePath(root, context) {
  return path.join(sharedBarTabDir(root, context), "dismissed.json");
}

function migratedStatePath(root, context) {
  return path.join(sharedBarTabDir(root, context), "migrated.json");
}

export function resolveMigratedTab({ root, context, now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000 }) {
  if (!validBarContext(context)) return String(context?.tab || "");
  let current = String(context.tab);
  const seen = new Set([current]);
  for (let hop = 0; hop < 4; hop += 1) {
    const info = readJson(migratedStatePath(root, { window: context.window, tab: current }));
    const next = typeof info?.to === "string" ? info.to.trim() : "";
    const at = Number(info?.at || 0);
    if (!next || seen.has(next) || !Number.isFinite(at) || now - at > maxAgeMs) break;
    seen.add(next);
    current = next;
  }
  return current;
}

export function listWindowSharedBarLeases({
  root,
  window,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  if (!root || !Number(window)) return [];
  const windowDir = path.join(root, String(window));
  let entries;
  try {
    entries = fs.readdirSync(windowDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("tab-")) continue;
    const leaseFile = path.join(windowDir, entry.name, "bar.json");
    const lease = readJson(leaseFile);
    if (leaseIsFresh(lease, { now, staleMs, isAlive })) {
      active.push({ ...lease, leaseFile });
    }
  }
  return active;
}

function leaseIsFresh(lease, { now = Date.now(), staleMs = DEFAULT_STALE_MS, isAlive = defaultIsAlive } = {}) {
  if (!lease || !Number.isInteger(lease.pid) || lease.pid <= 0) return false;
  const updatedAt = Number(lease.updatedAt || lease.claimedAt || 0);
  if (!Number.isFinite(updatedAt) || now - updatedAt > staleMs) return false;
  return Boolean(isAlive(lease.pid, lease));
}

function sessionIsActive(session, {
  now = Date.now(),
  idleMs = DEFAULT_SESSION_IDLE_MS,
  isAlive = defaultIsAlive
} = {}) {
  if (!session || !Number(session.console)) return false;
  const updatedAt = Number(session.updatedAt || 0);
  // Persistent CLI owner PID (codex runner, agy.exe, claude node.exe): stays active
  // as long as the CLI process is alive, even while idle between prompts.
  if (session.persistentOwner && Number.isInteger(session.ownerPid) && session.ownerPid > 0) {
    return Boolean(isAlive(session.ownerPid, session));
  }
  // Ephemeral hook process (no persistent parent identified): rely on recent heartbeat.
  return Number.isFinite(updatedAt) && now - updatedAt <= idleMs;
}

export function registerAiSession({
  root,
  context,
  provider = "unknown",
  now = Date.now(),
  persistentOwner = false,
  cols = 0,
  rows = 0,
  minRewriteIntervalMs = 15000
}) {
  if (!validBarContext(context) || !Number(context?.console)) return null;
  const dir = sessionsDirPath(root, context);
  const consoleId = String(context.console);
  const file = path.join(dir, `console-${consoleId}.json`);
  const existing = readJson(file);
  const ownerPid = Number(context.ownerPid) || 0;
  const startedAt = String(context.startedAt || "");
  const sameOwner = Boolean(
    existing
    && Number(existing.ownerPid) === ownerPid
    && String(existing.startedAt || "") === startedAt
  );
  const hasRect = Boolean(context.paneRectKnown)
    && Number.isFinite(Number(context.paneLeft))
    && Number.isFinite(Number(context.paneTop));
  const keepExistingRect = !hasRect && sameOwner && Boolean(existing?.paneRectKnown);
  const liveCols = Number(cols) > 0 ? Math.trunc(Number(cols))
    : (Number(context.columns) > 0 ? Math.trunc(Number(context.columns))
      : (sameOwner && Number(existing?.cols) > 0 ? Math.trunc(Number(existing.cols)) : 0));
  const liveRows = Number(rows) > 0 ? Math.trunc(Number(rows))
    : (Number(context.rows) > 0 ? Math.trunc(Number(context.rows))
      : (sameOwner && Number(existing?.rows) > 0 ? Math.trunc(Number(existing.rows)) : 0));
  const sameRectAsExisting = hasRect && sameOwner && existing?.paneRectKnown
    && Number(existing.paneLeft) === Number(context.paneLeft)
    && Number(existing.paneTop) === Number(context.paneTop)
    && Number(existing.paneRight) === Number(context.paneRight)
    && Number(existing.paneBottom) === Number(context.paneBottom);
  const initCols = (sameRectAsExisting || keepExistingRect) && Number(existing?.initCols) > 0
    ? Math.trunc(Number(existing.initCols))
    : liveCols;
  const initRows = (sameRectAsExisting || keepExistingRect) && Number(existing?.initRows) > 0
    ? Math.trunc(Number(existing.initRows))
    : liveRows;
  const accountId = String(context.accountId || (sameOwner ? existing?.accountId : "") || "").trim();
  const accountKey = String(context.accountKey || (sameOwner ? existing?.accountKey : "") || "").trim();
  const record = {
    version: 1,
    provider: String(provider || "unknown"),
    console: Number(context.console),
    ownerPid,
    startedAt,
    persistentOwner: Boolean(persistentOwner && ownerPid > 0),
    ...(context.ownerHost ? { ownerHost: String(context.ownerHost) } : {}),
    ...(context.wslDistro ? { wslDistro: String(context.wslDistro) } : {}),
    ...(Number(context.winHostPid) > 0 ? { winHostPid: Number(context.winHostPid) } : {}),
    ...(context.profileId ? { profileId: String(context.profileId) } : {}),
    ...(accountId ? { accountId } : {}),
    ...(accountKey ? { accountKey } : {}),
    ...(liveCols > 0 ? { cols: liveCols } : {}),
    ...(liveRows > 0 ? { rows: liveRows } : {}),
    ...(initCols > 0 ? { initCols } : {}),
    ...(initRows > 0 ? { initRows } : {}),
    ...(hasRect ? {
      paneRectKnown: true,
      paneLeft: Number(context.paneLeft),
      paneTop: Number(context.paneTop),
      ...(Number.isFinite(Number(context.paneRight)) ? { paneRight: Number(context.paneRight) } : {}),
      ...(Number.isFinite(Number(context.paneBottom)) ? { paneBottom: Number(context.paneBottom) } : {})
    } : keepExistingRect ? {
      paneRectKnown: true,
      paneLeft: Number(existing.paneLeft),
      paneTop: Number(existing.paneTop),
      ...(Number.isFinite(Number(existing.paneRight)) ? { paneRight: Number(existing.paneRight) } : {}),
      ...(Number.isFinite(Number(existing.paneBottom)) ? { paneBottom: Number(existing.paneBottom) } : {})
    } : {}),
    window: Number(context.window),
    tab: String(context.tab || ""),
    registeredAt: sameOwner && Number.isFinite(Number(existing?.registeredAt)) ? Number(existing.registeredAt) : now,
    updatedAt: now
  };
  // Persistent owners stay active by PID liveness (not heartbeat age), so skip
  // redundant cross-FS writes when all session metadata is unchanged and recent.
  if (sameOwner && record.persistentOwner && existing?.persistentOwner && minRewriteIntervalMs > 0) {
    const prevAge = now - Number(existing.updatedAt || 0);
    if (prevAge >= 0 && prevAge < minRewriteIntervalMs) {
      const unchanged = existing.provider === record.provider
        && existing.window === record.window
        && existing.tab === record.tab
        && (existing.ownerHost || "") === (record.ownerHost || "")
        && (existing.wslDistro || "") === (record.wslDistro || "")
        && (Number(existing.winHostPid) || 0) === (Number(record.winHostPid) || 0)
        && (existing.profileId || "") === (record.profileId || "")
        && (existing.accountId || "") === (record.accountId || "")
        && (existing.accountKey || "") === (record.accountKey || "")
        && (Number(existing.cols) || 0) === (Number(record.cols) || 0)
        && (Number(existing.rows) || 0) === (Number(record.rows) || 0)
        && Boolean(existing.paneRectKnown) === Boolean(record.paneRectKnown)
        && (!record.paneRectKnown || (
          Number(existing.paneLeft) === Number(record.paneLeft)
          && Number(existing.paneTop) === Number(record.paneTop)
          && Number(existing.paneRight) === Number(record.paneRight)
          && Number(existing.paneBottom) === Number(record.paneBottom)
        ));
      if (unchanged) {
        return { file, record: existing, skipped: true };
      }
    }
  }
  writeJsonAtomic(file, record);
  return { file, record };
}

// Deterministically pick the single in-terminal edge pane that owns the unified
// status bar for a split tab (leftmost for left, rightmost for right, topmost
// for top, bottommost for bottom) without creating extra tabs, panes, or HUDs.
export function selectSharedBarLeader(sessions = [], position = "bottom") {
  if (!Array.isArray(sessions) || !sessions.length) return null;
  if (sessions.length === 1) return sessions[0];
  const pos = String(position || "bottom").trim().toLowerCase();
  const num = (value, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  const sorted = [...sessions].sort((a, b) => {
    const aKnown = Boolean(a?.paneRectKnown) && Number.isFinite(Number(a?.paneLeft)) && Number.isFinite(Number(a?.paneTop));
    const bKnown = Boolean(b?.paneRectKnown) && Number.isFinite(Number(b?.paneLeft)) && Number.isFinite(Number(b?.paneTop));
    if (aKnown && bKnown) {
      if (pos === "left") {
        const dx = num(a.paneLeft) - num(b.paneLeft);
        if (Math.abs(dx) > 4) return dx;
        const dy = num(a.paneTop) - num(b.paneTop);
        if (Math.abs(dy) > 4) return dy;
      } else if (pos === "right") {
        const dx = num(b.paneLeft) - num(a.paneLeft);
        if (Math.abs(dx) > 4) return dx;
        const dy = num(a.paneTop) - num(b.paneTop);
        if (Math.abs(dy) > 4) return dy;
      } else if (pos === "top") {
        const dy = num(a.paneTop) - num(b.paneTop);
        if (Math.abs(dy) > 4) return dy;
        const dx = num(a.paneLeft) - num(b.paneLeft);
        if (Math.abs(dx) > 4) return dx;
      } else {
        const dy = num(b.paneTop) - num(a.paneTop);
        if (Math.abs(dy) > 4) return dy;
        const dx = num(a.paneLeft) - num(b.paneLeft);
        if (Math.abs(dx) > 4) return dx;
      }
    }
    const aReg = num(a?.registeredAt, num(a?.updatedAt, 0));
    const bReg = num(b?.registeredAt, num(b?.updatedAt, 0));
    if (aReg !== bReg) {
      return (pos === "right" || pos === "bottom") ? (bReg - aReg) : (aReg - bReg);
    }
    return num(a?.console, 0) - num(b?.console, 0);
  });
  return sorted[0];
}

function normalizedPaneRects(sessions) {
  const entries = sessions.map((session) => {
    const left = Number(session.paneLeft);
    const top = Number(session.paneTop);
    const rawRight = Number.isFinite(Number(session.paneRight)) ? Number(session.paneRight) : (left + 100);
    const rawBottom = Number.isFinite(Number(session.paneBottom)) ? Number(session.paneBottom) : (top + 100);
    let right = rawRight;
    let bottom = rawBottom;
    if (Number(session.initCols) > 0 && Number(session.cols) > 0 && rawRight > left) {
      const scaled = Math.round(left + ((rawRight - left) / Number(session.initCols)) * Number(session.cols));
      if (scaled > left + 16) right = Math.min(rawRight, scaled);
    }
    if (Number(session.initRows) > 0 && Number(session.rows) > 0 && rawBottom > top) {
      const scaled = Math.round(top + ((rawBottom - top) / Number(session.initRows)) * Number(session.rows));
      if (scaled > top + 16) bottom = Math.min(rawBottom, scaled);
    }
    return { session, left, top, right, bottom };
  });

  // Clamp stale pre-split right/bottom bounds against younger sibling panes so
  // panes that were split without regaining focus never falsely claim an edge.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const a of entries) {
      for (const b of entries) {
        if (a === b) continue;
        if (b.left > a.left + 32 && b.top < a.bottom - 16 && b.bottom > a.top + 16) {
          a.right = Math.min(a.right, b.left);
        }
        if (b.top > a.top + 24 && b.left < a.right - 16 && b.right > a.left + 16) {
          a.bottom = Math.min(a.bottom, b.top);
        }
      }
    }
  }
  return entries;
}

// Select all active AI panes touching the target window edge so a split tab
// can render one continuous full-window unified status bar across stacked
// (left/right) or side-by-side (top/bottom) panes without extra WT panes or HUDs.
export function selectSharedBarEdgeGroup(sessions = [], position = "bottom", { currentConsole = 0, currentCols = 0, currentRows = 0 } = {}) {
  if (!Array.isArray(sessions) || !sessions.length) {
    return { edgeSessions: [], isEdgeMember: false, sliceIndex: -1, sliceCount: 0, sliceOffset: 0, sliceLength: 0, totalSpan: 0 };
  }
  const pos = String(position || "bottom").trim().toLowerCase();
  const isVertical = pos === "left" || pos === "right";
  const allHaveRect = sessions.length > 1 && sessions.every(
    s => Boolean(s?.paneRectKnown) && Number.isFinite(Number(s?.paneLeft)) && Number.isFinite(Number(s?.paneTop))
  );

  let edgeEntries;
  if (!allHaveRect) {
    const leader = selectSharedBarLeader(sessions, pos);
    edgeEntries = leader ? [{ session: leader, left: 0, top: 0, right: 100, bottom: 100 }] : [];
  } else {
    const rects = normalizedPaneRects(sessions);
    const minLeft = Math.min(...rects.map(r => r.left));
    const maxRight = Math.max(...rects.map(r => r.right));
    const minTop = Math.min(...rects.map(r => r.top));
    const maxBottom = Math.max(...rects.map(r => r.bottom));
    const xTol = 48;
    const yTol = 36;

    if (pos === "left") {
      edgeEntries = rects.filter(r => (r.left - minLeft) <= xTol).sort((a, b) => (a.top - b.top) || (a.session.console - b.session.console));
    } else if (pos === "right") {
      edgeEntries = rects.filter(r => (maxRight - r.right) <= xTol).sort((a, b) => (a.top - b.top) || (a.session.console - b.session.console));
    } else if (pos === "top") {
      edgeEntries = rects.filter(r => (r.top - minTop) <= yTol).sort((a, b) => (a.left - b.left) || (a.session.console - b.session.console));
    } else {
      edgeEntries = rects.filter(r => (maxBottom - r.bottom) <= yTol).sort((a, b) => (a.left - b.left) || (a.session.console - b.session.console));
    }
    if (!edgeEntries.length) {
      const leader = selectSharedBarLeader(sessions, pos);
      edgeEntries = leader ? [{ session: leader, left: 0, top: 0, right: 100, bottom: 100 }] : [];
    }
  }

  const edgeSessions = edgeEntries.map(e => e.session);
  const targetConsole = Number(currentConsole);
  const sliceIndex = edgeSessions.findIndex(s => Number(s.console) === targetConsole);
  const isEdgeMember = sliceIndex >= 0;

  const myEntry = isEdgeMember ? edgeEntries[sliceIndex] : null;
  const mySpan = isVertical
    ? (Number(currentRows) > 0 ? Math.trunc(Number(currentRows)) : (Number(myEntry?.session?.rows) || 0))
    : (Number(currentCols) > 0 ? Math.trunc(Number(currentCols)) : (Number(myEntry?.session?.cols) || 0));
  const myPx = myEntry ? Math.max(1, isVertical ? (myEntry.bottom - myEntry.top) : (myEntry.right - myEntry.left)) : 0;

  const spans = edgeEntries.map((entry) => {
    const isMe = Number(entry.session.console) === targetConsole;
    const direct = isVertical
      ? (isMe && Number(currentRows) > 0 ? Math.trunc(Number(currentRows)) : Number(entry.session.rows))
      : (isMe && Number(currentCols) > 0 ? Math.trunc(Number(currentCols)) : Number(entry.session.cols));
    if (Number.isFinite(direct) && direct > 0) return Math.trunc(direct);
    const px = Math.max(1, isVertical ? (entry.bottom - entry.top) : (entry.right - entry.left));
    if (mySpan > 0 && myPx > 0) return Math.max(1, Math.round(mySpan * (px / myPx)));
    return isVertical ? 24 : 80;
  });

  const totalSpan = spans.reduce((sum, n) => sum + n, 0);
  const sliceOffset = isEdgeMember ? spans.slice(0, sliceIndex).reduce((sum, n) => sum + n, 0) : 0;
  const sliceLength = isEdgeMember ? spans[sliceIndex] : 0;

  return {
    edgeSessions,
    isEdgeMember,
    sliceIndex,
    sliceCount: edgeSessions.length,
    sliceOffset,
    sliceLength,
    totalSpan
  };
}

export function unregisterAiSession({ root, context }) {
  if (!validBarContext(context) || !Number(context?.console)) return false;
  const file = path.join(sessionsDirPath(root, context), `console-${context.console}.json`);
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function clearTabAiSessions({ root, context }) {
  if (!validBarContext(context)) return false;
  try {
    fs.rmSync(sessionsDirPath(root, context), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function listActiveAiSessions({
  root,
  context,
  now = Date.now(),
  idleMs = DEFAULT_SESSION_IDLE_MS,
  isAlive = defaultIsAlive,
  pruneStale = true
}) {
  if (!validBarContext(context)) return [];
  const dir = sessionsDirPath(root, context);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^console-\d+\.json$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const record = readJson(file);
    if (sessionIsActive(record, { now, idleMs, isAlive })) {
      active.push(record);
    } else if (pruneStale) {
      try { fs.rmSync(file, { force: true }); } catch { /* Best-effort prune. */ }
    }
  }
  return active.sort((a, b) => a.console - b.console);
}

function sessionSetKey(sessions) {
  return sessions.map(s => `${s.console}:${s.ownerPid || 0}`).sort().join(",");
}

export function markSharedBarDismissed({ root, context, sessions = [], now = Date.now() }) {
  if (!validBarContext(context)) return false;
  writeJsonAtomic(dismissedStatePath(root, context), {
    version: 1,
    sessionKey: sessionSetKey(sessions),
    dismissedAt: now
  });
  return true;
}

export function clearSharedBarDismissed({ root, context }) {
  if (!validBarContext(context)) return false;
  try {
    fs.rmSync(dismissedStatePath(root, context), { force: true });
    return true;
  } catch {
    return false;
  }
}

// Decide whether an upper AI pane should automatically trigger AiBattery.AttachBar.
// Requires >= 2 distinct active AI panes in the same (window, tab), no active bar,
// not dismissed for this exact set of AI panes, and outside the trigger cooldown.
export function claimAutoAttachTrigger({
  root,
  context,
  activeSessions = [],
  minSessions = 2,
  now = Date.now(),
  cooldownMs = DEFAULT_TRIGGER_COOLDOWN_MS,
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  if (!validBarContext(context) || !context.tab) return { shouldTrigger: false, reason: "missing-tab" };
  if (activeSessions.length < Math.max(1, Number(minSessions) || 2)) return { shouldTrigger: false, reason: "single-session" };
  if (isSharedBarActive({ root, context, now, staleMs, isAlive }).active) {
    return { shouldTrigger: false, reason: "already-active" };
  }
  const currentKey = sessionSetKey(activeSessions);
  const dismissed = readJson(dismissedStatePath(root, context));
  if (dismissed && dismissed.sessionKey === currentKey) {
    return { shouldTrigger: false, reason: "dismissed" };
  }
  if (dismissed && dismissed.sessionKey !== currentKey) {
    clearSharedBarDismissed({ root, context });
  }
  const triggerFile = triggerStatePath(root, context);
  const previous = readJson(triggerFile);
  const sameSessionKey = Boolean(previous && previous.sessionKey === currentKey);
  const prevAttempts = sameSessionKey ? Math.max(1, Number(previous.attempts) || 1) : 0;
  const effectiveCooldown = sameSessionKey
    ? Math.min(60000, cooldownMs * (2 ** Math.min(Math.max(0, prevAttempts - 1), 4)))
    : cooldownMs;
  if (previous && Number.isFinite(previous.triggeredAt) && now - previous.triggeredAt < effectiveCooldown) {
    return { shouldTrigger: false, reason: "cooldown" };
  }
  // Use an atomic mkdir lock so two concurrent hooks don't double-fire VK_F24.
  const lockDir = path.join(sharedBarTabDir(root, context), "trigger.lock");
  fs.mkdirSync(sharedBarTabDir(root, context), { recursive: true });
  try {
    fs.mkdirSync(lockDir);
  } catch (error) {
    if (error?.code === "EEXIST") {
      try {
        if (now - fs.statSync(lockDir).mtimeMs > cooldownMs) {
          fs.rmdirSync(lockDir);
          fs.mkdirSync(lockDir);
        } else {
          return { shouldTrigger: false, reason: "locked" };
        }
      } catch {
        return { shouldTrigger: false, reason: "locked" };
      }
    } else {
      return { shouldTrigger: false, reason: "lock-error" };
    }
  }
  try {
    const recheck = readJson(triggerFile);
    const recheckSame = Boolean(recheck && recheck.sessionKey === currentKey);
    const recheckAttempts = recheckSame ? Math.max(1, Number(recheck.attempts) || 1) : 0;
    const recheckCooldown = recheckSame
      ? Math.min(60000, cooldownMs * (2 ** Math.min(Math.max(0, recheckAttempts - 1), 4)))
      : cooldownMs;
    if (recheck && Number.isFinite(recheck.triggeredAt) && now - recheck.triggeredAt < recheckCooldown) {
      return { shouldTrigger: false, reason: "cooldown" };
    }
    writeJsonAtomic(triggerFile, {
      version: 1,
      triggeredAt: now,
      pid: process.pid,
      sessionKey: currentKey,
      attempts: recheckAttempts + 1
    });
    return { shouldTrigger: true, reason: "auto-attach", sessionKey: currentKey };
  } finally {
    try { fs.rmdirSync(lockDir); } catch { /* Already cleaned. */ }
  }
}

// Clear the auto-attach cooldown trigger (e.g. after a live position change
// closed the old bar) so the new bar attaches immediately at the new edge.
export function clearAutoAttachTrigger({ root, context }) {
  if (!validBarContext(context) || !context.tab) return false;
  try {
    fs.rmSync(triggerStatePath(root, context), { force: true });
    return true;
  } catch {
    return false;
  }
}

// Check whether an auto-attach trigger was just fired for this tab (within the
// short boot window while Windows Terminal opens the root-split bar pane), so
// sibling AI panes can fold their internal bars smoothly in one synchronized step.
export function isAutoAttachPending({
  root,
  context,
  now = Date.now(),
  windowMs = 1800
}) {
  if (!validBarContext(context) || !context.tab) return false;
  const trigger = readJson(triggerStatePath(root, context));
  if (!trigger || !Number.isFinite(trigger.triggeredAt)) return false;
  const age = now - trigger.triggeredAt;
  return age >= 0 && age <= windowMs;
}

// Check whether a dedicated native shared bar pane is actively running in the
// same Windows Terminal window + tab. Read-only and lock-free (atomic writes).
export function isSharedBarActive({
  root,
  context,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  if (!validBarContext(context)) return { active: false };
  const leaseFile = sharedBarLeasePath(root, context);
  const lease = readJson(leaseFile);
  if (leaseIsFresh(lease, { now, staleMs, isAlive })) {
    return {
      active: true,
      leaseFile,
      ownerPid: lease.pid,
      startedAt: lease.startedAt || "",
      window: lease.window,
      tab: lease.tab || ""
    };
  }
  return { active: false, leaseFile };
}

// Claim the shared bar lease for (window, tab). If another live bar already
// owns this tab, returns { claimed: false, existing } so duplicate bars exit.
export function claimSharedBar({
  root,
  context,
  pid = process.pid,
  startedAt = "",
  claimedAt = null,
  barPaneCount = 0,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  if (!validBarContext(context)) return { claimed: false, reason: "invalid-context" };
  const leaseFile = sharedBarLeasePath(root, context);
  fs.mkdirSync(path.dirname(leaseFile), { recursive: true });
  const lock = leaseFile + ".lock";
  // Claiming is exclusive across concurrently launched native panes.
  let held = false;
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try { fs.writeFileSync(lock, String(pid), { flag: "wx" }); held = true; break; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    if (!held) return { claimed: false, reason: "claim-busy" };
    const isOtherOwner = (item) => Boolean(
      item && (item.pid !== pid || (startedAt && item.startedAt && item.startedAt !== startedAt))
    );
    const existing = readJson(leaseFile);
    if (isOtherOwner(existing) && leaseIsFresh(existing, { now, staleMs, isAlive })) {
      return { claimed: false, reason: "already-active", leaseFile, existing };
    }
    // Guard against "single-tab" <-> real UIA tab ID transitions spawning a duplicate bar
    // in the same tab before the existing bar finishes migrating its lease directory.
    if (String(context.tab) === "single-tab") {
      const otherLive = listWindowSharedBarLeases({ root, window: context.window, now, staleMs, isAlive })
        .find(item => isOtherOwner(item));
      if (otherLive) {
        return { claimed: false, reason: "already-active", leaseFile: otherLive.leaseFile, existing: otherLive };
      }
    } else if (Number(barPaneCount) >= 2) {
      const singleLeaseFile = sharedBarLeasePath(root, { window: context.window, tab: "single-tab" });
      const singleLease = readJson(singleLeaseFile);
      if (isOtherOwner(singleLease) && leaseIsFresh(singleLease, { now, staleMs, isAlive })) {
        return { claimed: false, reason: "already-active", leaseFile: singleLeaseFile, existing: singleLease };
      }
    }
    clearSharedBarDismissed({ root, context });
    clearAutoAttachTrigger({ root, context });
    try { fs.rmSync(migratedStatePath(root, context), { force: true }); } catch {}
    const effectiveClaimedAt = Number.isFinite(Number(claimedAt)) && Number(claimedAt) > 0 ? Number(claimedAt) : now;
    const record = {
      version: 1,
      pid,
      startedAt: String(startedAt || ""),
      window: Number(context.window),
      tab: String(context.tab || ""),
      claimedAt: effectiveClaimedAt,
      updatedAt: now
    };
    writeJsonAtomic(leaseFile, record);
    return { claimed: true, leaseFile, record };
  } catch {
    // A transient Windows file-sharing failure must not leave an error pane.
    return { claimed: false, reason: "lease-unavailable", leaseFile };
  } finally {
    if (held) { try { fs.unlinkSync(lock); } catch {} }
  }
}

export function migrateSharedBarTab({
  root,
  window,
  fromTab,
  toTab,
  pid = process.pid,
  startedAt = "",
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  const from = String(fromTab || "").trim();
  const to = String(toTab || "").trim();
  if (!root || !Number(window) || !from || !to || from === to) {
    return { migrated: false, reason: "noop" };
  }
  const fromCtx = { window: Number(window), tab: from };
  const toCtx = { window: Number(window), tab: to };
  const oldLeaseFile = sharedBarLeasePath(root, fromCtx);
  const oldLease = readJson(oldLeaseFile);
  const claim = claimSharedBar({
    root,
    context: toCtx,
    pid,
    startedAt,
    claimedAt: oldLease?.claimedAt || now,
    now,
    staleMs,
    isAlive
  });
  if (!claim.claimed) {
    return { migrated: false, reason: claim.reason === "already-active" ? "target-active" : claim.reason, existing: claim.existing || null };
  }
  // Move/copy active session files from the old tab directory into the new tab directory.
  const oldSessionsDir = sessionsDirPath(root, fromCtx);
  const newSessionsDir = sessionsDirPath(root, toCtx);
  try {
    const entries = fs.readdirSync(oldSessionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/^console-\d+\.json$/.test(entry.name)) continue;
      const src = path.join(oldSessionsDir, entry.name);
      const dst = path.join(newSessionsDir, entry.name);
      const srcRec = readJson(src);
      if (srcRec) {
        const dstRec = readJson(dst);
        if (!dstRec || Number(srcRec.updatedAt || 0) >= Number(dstRec.updatedAt || 0)) {
          writeJsonAtomic(dst, { ...srcRec, tab: to });
        }
      }
      try { fs.rmSync(src, { force: true }); } catch {}
    }
  } catch { /* No sessions directory to migrate. */ }
  try {
    writeJsonAtomic(migratedStatePath(root, fromCtx), { version: 1, from, to, at: now });
  } catch {}
  releaseSharedBar({ leaseFile: oldLeaseFile, pid, startedAt });
  return { migrated: true, leaseFile: claim.leaseFile, tab: to, record: claim.record };
}

export function heartbeatSharedBar({ leaseFile, pid = process.pid, startedAt = "", now = Date.now() }) {
  if (!leaseFile) return false;
  const current = readJson(leaseFile);
  if (!current || current.pid !== pid) return false;
  if (startedAt && current.startedAt && current.startedAt !== startedAt) return false;
  writeJsonAtomic(leaseFile, { ...current, updatedAt: now });
  return true;
}

export function releaseSharedBar({ leaseFile, pid = process.pid, startedAt = "" }) {
  if (!leaseFile) return false;
  const current = readJson(leaseFile);
  if (!current || current.pid !== pid) return false;
  if (startedAt && current.startedAt && current.startedAt !== startedAt) return false;
  try {
    fs.rmSync(leaseFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

export { DEFAULT_STALE_MS, DEFAULT_SESSION_IDLE_MS, DEFAULT_TRIGGER_COOLDOWN_MS };
