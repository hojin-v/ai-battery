import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicRename } from "../core/atomic-rename.js";

const SESSION_FILE_RE = /^[A-Za-z0-9_.-]+\.json$/;

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  atomicRename(tmp, filePath);
}

function safeId(value) {
  return String(value || "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
}

export function createAgySessionIpc(sessionsDir) {
  const sessionPath = (sessionId) => path.join(sessionsDir, `${safeId(sessionId)}.json`);

  function newSessionId() {
    return `agy-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  }

  function registerSession({ sessionId, childPid, supervisorPid = process.pid, cwd = process.cwd(), args = [], conversationId = null, resetConversation = false }) {
    const id = safeId(sessionId || newSessionId());
    const existing = readJsonSafe(sessionPath(id)) || {};
    const record = {
      version: 1,
      sessionId: id,
      childPid: Number(childPid) || 0,
      supervisorPid: Number(supervisorPid) || 0,
      cwd: String(cwd || ""),
      args: Array.isArray(args) ? args : [],
      conversationId: resetConversation ? (conversationId || null) : (conversationId || existing.conversationId || null),
      hasObservedStatusline: resetConversation ? false : Boolean(existing.hasObservedStatusline),
      model: existing.model || null,
      effort: existing.effort || null,
      updatedAt: new Date().toISOString(),
      switchRequest: existing.switchRequest || null
    };
    writeJsonAtomic(sessionPath(id), record);
    return record;
  }

  function updateSessionContext(sessionId, { conversationId, clearConversation = false, model, effort } = {}) {
    if (!sessionId) return null;
    const file = sessionPath(sessionId);
    const existing = readJsonSafe(file);
    if (!existing) return null;
    const next = {
      ...existing,
      ...(conversationId
        ? { conversationId: String(conversationId) }
        : (clearConversation ? { conversationId: null } : {})),
      hasObservedStatusline: true,
      ...(model ? { model: typeof model === "string" ? model : model?.id || model?.display_name || existing.model } : {}),
      ...(effort ? { effort: String(effort) } : {}),
      updatedAt: new Date().toISOString()
    };
    writeJsonAtomic(file, next);
    return next;
  }

  function listLiveSessions() {
    let entries;
    try {
      entries = fs.readdirSync(sessionsDir);
    } catch {
      return [];
    }
    const live = [];
    for (const name of entries) {
      if (!SESSION_FILE_RE.test(name)) continue;
      const file = path.join(sessionsDir, name);
      const record = readJsonSafe(file);
      if (!record || !isPidAlive(record.supervisorPid)) {
        try { fs.rmSync(file, { force: true }); } catch {}
        continue;
      }
      live.push(record);
    }
    live.sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));
    return live;
  }

  function readSession(sessionId) {
    if (!sessionId) return null;
    return readJsonSafe(sessionPath(sessionId));
  }

  function writeSwitchRequest(sessionId, request) {
    const file = sessionPath(sessionId);
    const existing = readJsonSafe(file);
    if (!existing) return null;
    const next = {
      ...existing,
      ...(request?.conversationId ? { conversationId: String(request.conversationId) } : {}),
      switchRequest: {
        accountId: request.accountId || "",
        alias: request.alias || "",
        conversationId: request.conversationId || existing.conversationId || null,
        requestedAt: new Date().toISOString()
      },
      updatedAt: new Date().toISOString()
    };
    writeJsonAtomic(file, next);
    return next;
  }

  function consumeSwitchRequest(sessionId) {
    const file = sessionPath(sessionId);
    const existing = readJsonSafe(file);
    if (!existing?.switchRequest) return null;
    const req = existing.switchRequest;
    const next = { ...existing, switchRequest: null, updatedAt: new Date().toISOString() };
    writeJsonAtomic(file, next);
    return req;
  }

  function signalChildReload(record) {
    const pid = Number(record?.childPid);
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return false;
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }

  function triggerReload({
    sessionId = "",
    allSessions = false,
    deferSessionId = "",
    accountId = "",
    alias = "",
    conversationId = null,
    signalNow = true
  } = {}) {
    const live = listLiveSessions();
    if (!live.length) return { signaled: 0, sessions: [] };
    const safeTargetId = sessionId ? safeId(sessionId) : "";
    const safeDeferId = deferSessionId ? safeId(deferSessionId) : "";
    const targets = safeTargetId && !allSessions
      ? live.filter(item => item.sessionId === safeTargetId)
      : live;
    const triggered = [];
    for (const target of targets) {
      const isDeferred = Boolean(safeDeferId && target.sessionId === safeDeferId);
      const targetConversationId = targets.length === 1 ? conversationId : null;
      const updated = writeSwitchRequest(target.sessionId, { accountId, alias, conversationId: targetConversationId });
      if (!updated) continue;
      const signaled = (signalNow && !isDeferred) ? signalChildReload(updated) : false;
      triggered.push({
        sessionId: updated.sessionId,
        childPid: updated.childPid,
        conversationId: updated.switchRequest?.conversationId || null,
        signaled,
        deferred: isDeferred
      });
    }
    return { signaled: triggered.filter(item => item.signaled).length, sessions: triggered };
  }

  function unregisterSession(sessionId) {
    if (!sessionId) return;
    try { fs.rmSync(sessionPath(sessionId), { force: true }); } catch {}
  }

  return {
    sessionsDir,
    newSessionId,
    registerSession,
    updateSessionContext,
    listLiveSessions,
    readSession,
    writeSwitchRequest,
    consumeSwitchRequest,
    signalChildReload,
    triggerReload,
    unregisterSession
  };
}
