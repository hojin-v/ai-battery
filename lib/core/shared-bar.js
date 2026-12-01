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
  persistentOwner = false
}) {
  if (!validBarContext(context) || !Number(context?.console)) return null;
  const dir = sessionsDirPath(root, context);
  const consoleId = String(context.console);
  const file = path.join(dir, `console-${consoleId}.json`);
  const record = {
    version: 1,
    console: Number(context.console),
    ownerPid: Number(context.ownerPid) || 0,
    startedAt: String(context.startedAt || ""),
    persistentOwner: Boolean(persistentOwner && Number(context.ownerPid) > 0),
    provider: String(provider || "unknown"),
    window: Number(context.window),
    tab: String(context.tab || ""),
    updatedAt: now
  };
  writeJsonAtomic(file, record);
  return { file, record };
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
  now = Date.now(),
  cooldownMs = DEFAULT_TRIGGER_COOLDOWN_MS,
  staleMs = DEFAULT_STALE_MS,
  isAlive = defaultIsAlive
}) {
  if (!validBarContext(context) || !context.tab) return { shouldTrigger: false, reason: "missing-tab" };
  if (activeSessions.length < 2) return { shouldTrigger: false, reason: "single-session" };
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
  if (previous && Number.isFinite(previous.triggeredAt) && now - previous.triggeredAt < cooldownMs) {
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
    if (recheck && Number.isFinite(recheck.triggeredAt) && now - recheck.triggeredAt < cooldownMs) {
      return { shouldTrigger: false, reason: "cooldown" };
    }
    writeJsonAtomic(triggerFile, {
      version: 1,
      triggeredAt: now,
      pid: process.pid,
      sessionKey: currentKey
    });
    return { shouldTrigger: true, reason: "auto-attach", sessionKey: currentKey };
  } finally {
    try { fs.rmdirSync(lockDir); } catch { /* Already cleaned. */ }
  }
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
    const existing = readJson(leaseFile);
    if (
      existing
      && (existing.pid !== pid || (startedAt && existing.startedAt && existing.startedAt !== startedAt))
      && leaseIsFresh(existing, { now, staleMs, isAlive })
    ) {
      return { claimed: false, reason: "already-active", leaseFile, existing };
    }
    clearSharedBarDismissed({ root, context });
    const record = {
      version: 1,
      pid,
      startedAt: String(startedAt || ""),
      window: Number(context.window),
      tab: String(context.tab || ""),
      claimedAt: now,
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
