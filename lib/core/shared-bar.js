import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DEFAULT_STALE_MS = 15000;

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
    fs.renameSync(temporary, file);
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

export function sharedBarLeasePath(root, context) {
  const windowId = String(context.window);
  const tabSegment = context?.tab
    ? `tab-${crypto.createHash("sha256").update(String(context.tab)).digest("hex").slice(0, 16)}`
    : "window";
  return path.join(root, windowId, tabSegment, "bar.json");
}

function leaseIsFresh(lease, { now = Date.now(), staleMs = DEFAULT_STALE_MS, isAlive = defaultIsAlive } = {}) {
  if (!lease || !Number.isInteger(lease.pid) || lease.pid <= 0) return false;
  const updatedAt = Number(lease.updatedAt || lease.claimedAt || 0);
  if (!Number.isFinite(updatedAt) || now - updatedAt > staleMs) return false;
  return Boolean(isAlive(lease.pid, lease));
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

export { DEFAULT_STALE_MS };
