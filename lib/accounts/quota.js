import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { clamp, resetEpochSeconds } from "../core/limits.js";
import { withFileLock } from "../core/usage-store.js";
import { atomicRename } from "../core/atomic-rename.js";
import { mapTierIdToPlan, normalizeInstallationId, normalizePlanLabel, parseAgyCredential, writeFileAtomicSecure, writeInstallationId } from "./token.js";

export { mapTierIdToPlan, normalizePlanLabel };

export const DEFAULT_QUOTA_CACHE_TTL_MS = 60 * 1000;
const CODE_ASSIST_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const QUOTA_SUMMARY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const FALLBACK_PROJECT_ID = "default-cli-project";
const CODE_ASSIST_USER_AGENT = "antigravity/cli/1.5.23";
const THIRD_PARTY_BUCKET_RE = /^(?:3p)(?:[-_]|$)|claude|gpt|openai/i;

export function resolvePlanFromCodeAssist(response, { authMethod = "consumer", projectId = "" } = {}) {
  if (!response || typeof response !== "object") return "";
  for (const tier of [response.paidTier, response.currentTier]) {
    if (!tier || typeof tier !== "object") continue;
    const label = mapTierIdToPlan(tier.id, tier.name, { authMethod, projectId });
    if (label) return label;
  }
  return mapTierIdToPlan("", "", { authMethod, projectId });
}

export function resolveDefaultProjectId({ tokenProjectId = "", homeDir = os.homedir(), env = process.env } = {}) {
  if (String(tokenProjectId || "").trim()) return String(tokenProjectId).trim();
  for (const key of ["ANTIGRAVITY_PROJECT_ID", "GEMINI_DEFAULT_PROJECT"]) {
    if (String(env[key] || "").trim()) return String(env[key]).trim();
  }
  if (homeDir) {
    try {
      const cached = fs.readFileSync(path.join(homeDir, ".gemini", "antigravity-cli", "cache", "default_project_id.txt"), "utf8").trim();
      if (cached) return cached;
    } catch {}
  }
  return FALLBACK_PROJECT_ID;
}

export function fetchPlanLabelSync({
  accessToken,
  authMethod = "consumer",
  projectId = "",
  homeDir = os.homedir(),
  env = process.env,
  timeoutMs = 5000
} = {}) {
  const token = String(accessToken || "").trim();
  if (!token || env.AI_BATTERY_DISABLE_PLAN_FETCH === "1") return "";
  const resolvedProject = resolveDefaultProjectId({ tokenProjectId: projectId, homeDir, env });
  const script = `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => raw += c);
process.stdin.on("end", async () => {
  try {
    const req = JSON.parse(raw);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), req.timeoutMs || 4500);
    const res = await fetch(req.endpoint, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + req.accessToken,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "antigravity/cli/1.5.23"
      },
      body: JSON.stringify({
        cloudaicompanionProject: req.project,
        metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI", duetProject: req.project }
      }),
      signal: ac.signal
    });
    clearTimeout(timer);
    if (!res.ok) process.exit(0);
    const data = await res.json();
    process.stdout.write(JSON.stringify({ paidTier: data.paidTier || null, currentTier: data.currentTier || null }));
  } catch {}
});
`;
  const res = spawnSync(process.execPath, ["-e", script], {
    input: JSON.stringify({
      endpoint: CODE_ASSIST_ENDPOINT,
      accessToken: token,
      project: resolvedProject,
      timeoutMs: Math.max(1000, timeoutMs - 500)
    }),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true
  });
  if (res.error || res.status !== 0 || !String(res.stdout || "").trim()) return "";
  try {
    return resolvePlanFromCodeAssist(JSON.parse(res.stdout), { authMethod, projectId });
  } catch {
    return "";
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  atomicRename(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function normalizeWindowName(windowValue, bucketId) {
  const w = String(windowValue || "").trim().toLowerCase();
  if (["5h", "5-hour", "five_hour", "five-hour"].includes(w)) return "5h";
  if (["weekly", "week", "7d"].includes(w)) return "weekly";
  const id = String(bucketId || "").trim().toLowerCase();
  if (/weekly|7d/.test(id)) return "weekly";
  if (/5h|five/.test(id)) return "5h";
  return "";
}

function lowerWindow(current, candidate) {
  if (!current) return candidate;
  if (candidate.remainingPercent < current.remainingPercent) return candidate;
  if (candidate.remainingPercent === current.remainingPercent && candidate.resetsAt) {
    const curSec = resetEpochSeconds(current.resetsAt);
    const nextSec = resetEpochSeconds(candidate.resetsAt);
    if (!curSec || (nextSec > 0 && nextSec < curSec)) return candidate;
  }
  return current;
}

export function isGeminiBucket(entry) {
  const group = String(entry?.group || "").trim();
  const id = String(entry?.id || "").trim();
  if (THIRD_PARTY_BUCKET_RE.test(id) || /claude|gpt|openai/i.test(group)) return false;
  return /gemini/i.test(group) || /gemini/i.test(id);
}

export function selectPrimarySummaryWindows(buckets) {
  const valid = (buckets || []).filter(
    b => b && (b.window === "5h" || b.window === "weekly") && typeof b.remainingPercent === "number"
  );
  const gemini = valid.filter(isGeminiBucket);
  const pool = gemini.length ? gemini : valid;
  let fiveHour = null;
  let weekly = null;
  for (const entry of pool) {
    const candidate = {
      remainingPercent: entry.remainingPercent,
      resetsAt: entry.resetsAt || null,
      group: entry.group || ""
    };
    if (entry.window === "5h") {
      fiveHour = lowerWindow(fiveHour, candidate);
    } else if (entry.window === "weekly") {
      weekly = lowerWindow(weekly, candidate);
    }
  }
  return { fiveHour, weekly };
}

export function resolveSummaryWindowsFromRecord(record) {
  if (!record || typeof record !== "object") return { fiveHour: null, weekly: null };
  const groupBuckets = Array.isArray(record.groups)
    ? record.groups.flatMap(g => (g?.buckets || []).map(b => ({
      ...b,
      window: b.window || normalizeWindowName("", b.id),
      group: b.group || g?.name || ""
    })))
    : [];
  if (groupBuckets.length) {
    return selectPrimarySummaryWindows(groupBuckets);
  }
  return { fiveHour: record.fiveHour || null, weekly: record.weekly || null };
}

export function parseAgyUsageJson(rawText, now = Date.now()) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new Error("Empty output from agy usage");
  // Handle any leading non-JSON lines if agy prints notices before the JSON object.
  const firstBrace = trimmed.indexOf("{");
  const jsonText = firstBrace >= 0 ? trimmed.slice(firstBrace) : trimmed;
  const parsed = JSON.parse(jsonText);
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    throw new Error("Unexpected agy usage JSON structure");
  }

  const groups = [];
  const quotas = [];

  for (const group of rawGroups) {
    const groupName = String(group?.name || "").trim();
    const buckets = [];
    for (const bucket of group?.buckets || []) {
      const rawFraction = bucket?.remaining_fraction ?? bucket?.remainingFraction;
      // Protobuf3 JSON omits zero-valued numeric fields (0% remaining when exhausted).
      const fraction = rawFraction === undefined && (bucket?.window || bucket?.id || bucket?.reset_time)
        ? 0
        : rawFraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const remainingPercent = clamp(Math.round(fraction * 100), 0, 100);
      const resetSec = resetEpochSeconds(bucket?.reset_time);
      const resetsAt = resetSec > 0 ? new Date(resetSec * 1000).toISOString() : null;
      const window = normalizeWindowName(bucket?.window, bucket?.id);
      const entry = {
        id: String(bucket?.id || `${groupName}-${window}`),
        name: String(bucket?.name || ""),
        window,
        remainingPercent,
        usedPercent: 100 - remainingPercent,
        windowMinutes: window === "weekly" ? 10080 : window === "5h" ? 300 : null,
        resetsAt,
        resetPassed: resetsAt !== null && resetSec <= now / 1000,
        group: groupName
      };
      buckets.push(entry);
      quotas.push(entry);
    }
    groups.push({ name: groupName, description: String(group?.description || ""), buckets });
  }

  const { fiveHour, weekly } = selectPrimarySummaryWindows(quotas);

  return {
    fiveHour,
    weekly,
    groups,
    quotas,
    updatedAt: new Date(now).toISOString(),
    stale: false,
    error: null
  };
}

export function summaryFromQuotas(quotas, now = Date.now()) {
  const groupMap = new Map();
  const normalizedBuckets = [];
  for (const q of quotas || []) {
    if (typeof q?.remainingPercent !== "number") continue;
    const window = q.windowMinutes === 10080 ? "weekly" : q.windowMinutes === 300 ? "5h" : normalizeWindowName("", q.id);
    if (!window) continue;
    const isThirdParty = THIRD_PARTY_BUCKET_RE.test(String(q.id || ""));
    const groupName = q.group || (isThirdParty ? "Claude and GPT models" : "Gemini Models");
    const resetSec = resetEpochSeconds(q.resetsAt);
    const resetsAt = resetSec > 0 ? new Date(resetSec * 1000).toISOString() : null;
    const bucket = {
      id: q.id,
      window,
      remainingPercent: q.remainingPercent,
      usedPercent: 100 - q.remainingPercent,
      windowMinutes: window === "weekly" ? 10080 : 300,
      resetsAt,
      resetPassed: resetsAt !== null && resetSec <= now / 1000,
      group: groupName
    };
    normalizedBuckets.push(bucket);
    if (!groupMap.has(groupName)) groupMap.set(groupName, { name: groupName, description: "", buckets: [] });
    groupMap.get(groupName).buckets.push(bucket);
  }
  const { fiveHour, weekly } = selectPrimarySummaryWindows(normalizedBuckets);
  return {
    fiveHour,
    weekly,
    groups: [...groupMap.values()],
    quotas: Array.isArray(quotas) ? quotas : [],
    updatedAt: new Date(now).toISOString(),
    stale: false,
    error: null
  };
}

export function evaluateWindowState(windowData, now = Date.now()) {
  if (!windowData || typeof windowData.remainingPercent !== "number") return null;
  const resetSec = resetEpochSeconds(windowData.resetsAt);
  const resetPassed = resetSec > 0 && resetSec <= now / 1000;
  return {
    remainingPercent: resetPassed ? 100 : windowData.remainingPercent,
    rawRemainingPercent: windowData.remainingPercent,
    resetsAt: resetSec > 0 ? new Date(resetSec * 1000).toISOString() : null,
    resetPassed,
    group: windowData.group || ""
  };
}

export function limitGroupOf(fiveHour, weekly) {
  if (!fiveHour && !weekly) return "";
  if (!fiveHour) return weekly.group || "";
  if (!weekly) return fiveHour.group || "";
  if (weekly.remainingPercent < fiveHour.remainingPercent) return weekly.group || "";
  if (fiveHour.remainingPercent < weekly.remainingPercent) return fiveHour.group || "";
  return fiveHour.group || weekly.group || "";
}

export function findRealAgyBinary(env = process.env, platform = process.platform) {
  if (env.AI_BATTERY_AGY_BIN && fs.existsSync(env.AI_BATTERY_AGY_BIN)) {
    return env.AI_BATTERY_AGY_BIN;
  }
  const exts = platform === "win32"
    ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const rawDir of String(env.PATH || "").split(path.delimiter)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `agy${platform === "win32" ? ext.toLowerCase() : ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        const header = fs.readFileSync(candidate, { encoding: "utf8" }).slice(0, 512);
        if (header.includes("AI_BATTERY_MANAGED_CLI_WRAPPER")) continue;
        return candidate;
      } catch {}
    }
  }
  return null;
}

export function parseQuotaSummaryApi(summary, { plan = "", now = Date.now() } = {}) {
  const rawGroups = Array.isArray(summary?.groups) ? summary.groups : [];
  const groups = [];
  const quotas = [];

  for (const group of rawGroups) {
    const groupName = String(group?.displayName || group?.name || "").trim();
    const buckets = [];
    for (const bucket of group?.buckets || []) {
      const rawFraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
      // Protobuf3 JSON omits zero-valued numeric fields (0% remaining when exhausted).
      const fraction = rawFraction === undefined && (bucket?.window || bucket?.bucketId || bucket?.id || bucket?.resetTime || bucket?.reset_time)
        ? 0
        : rawFraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const remainingPercent = clamp(Math.round(fraction * 100), 0, 100);
      const resetSec = resetEpochSeconds(bucket?.resetTime || bucket?.reset_time);
      const resetsAt = resetSec > 0 ? new Date(resetSec * 1000).toISOString() : null;
      const window = normalizeWindowName(bucket?.window, bucket?.bucketId || bucket?.id);
      const entry = {
        id: String(bucket?.bucketId || bucket?.id || `${groupName}-${window}`),
        name: String(bucket?.displayName || bucket?.name || ""),
        window,
        remainingPercent,
        usedPercent: 100 - remainingPercent,
        windowMinutes: window === "weekly" ? 10080 : window === "5h" ? 300 : null,
        resetsAt,
        resetPassed: resetsAt !== null && resetSec <= now / 1000,
        group: groupName
      };
      buckets.push(entry);
      quotas.push(entry);
    }
    groups.push({ name: groupName, description: String(group?.description || ""), buckets });
  }

  const { fiveHour, weekly } = selectPrimarySummaryWindows(quotas);
  const normalizedPlan = normalizePlanLabel(plan);

  return {
    fiveHour,
    weekly,
    groups,
    quotas,
    ...(normalizedPlan ? { plan: normalizedPlan } : {}),
    updatedAt: new Date(now).toISOString(),
    stale: false,
    error: null
  };
}

async function postCodeAssistJson(url, accessToken, body, timeoutMs = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": CODE_ASSIST_USER_AGENT
      },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      let reason = "";
      try {
        const errBody = await res.json();
        const errObj = errBody?.error;
        if (typeof errObj?.message === "string" && errObj.message.trim()) {
          detail = `HTTP ${res.status}: ${errObj.message.trim()}`;
        }
        const details = Array.isArray(errObj?.details) ? errObj.details : [];
        for (const item of details) {
          if (typeof item?.reason === "string" && item.reason.trim()) {
            reason = item.reason.trim();
            break;
          }
        }
      } catch {}
      const err = new Error(detail);
      err.status = res.status;
      if (reason) err.reason = reason;
      if (res.status === 403 && (reason === "VALIDATION_REQUIRED" || /verify your account/i.test(detail))) {
        err.validationRequired = true;
      }
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchQuotaDirectAsync(cred, { homeDir = os.homedir(), env = process.env, timeoutMs = 8000 } = {}) {
  const accessToken = String(cred?.doc?.token?.access_token || "").trim();
  if (!accessToken) throw new Error("Missing access_token");
  const expiryMs = cred?.expiresAt ? Date.parse(cred.expiresAt) : NaN;
  if (Number.isFinite(expiryMs) && expiryMs <= Date.now() + 30_000) {
    const err = new Error("Access token expired");
    err.expired = true;
    throw err;
  }
  const initialProject = resolveDefaultProjectId({ tokenProjectId: cred.projectId, homeDir, env });
  const assist = await postCodeAssistJson(CODE_ASSIST_ENDPOINT, accessToken, {
    cloudaicompanionProject: initialProject,
    metadata: {
      ideType: "IDE_UNSPECIFIED",
      platform: "PLATFORM_UNSPECIFIED",
      pluginType: "GEMINI",
      duetProject: initialProject
    }
  }, timeoutMs);
  const project = String(cred.projectId || assist?.cloudaicompanionProject || initialProject).trim() || FALLBACK_PROJECT_ID;
  const plan = resolvePlanFromCodeAssist(assist, { authMethod: cred.authMethod, projectId: cred.projectId }) || cred.plan;
  const summary = await postCodeAssistJson(QUOTA_SUMMARY_ENDPOINT, accessToken, { project }, timeoutMs);
  return parseQuotaSummaryApi(summary, { plan });
}

function spawnAgyUsageAsync(bin, childEnv, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["usage", "--json"], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("agy usage timed out"));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`agy usage failed: ${err.message}`));
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = String(stderr || stdout || "").trim().split(/\r?\n/)[0] || `exit ${code}`;
        reject(new Error(detail));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function fetchQuotaFastAsync({
  agyBin,
  tokenRaw = null,
  installationId = "",
  liveTokenPath = "",
  isolated = false,
  timeoutMs = 15000,
  env = process.env,
  platform = process.platform
}) {
  // Fast path (~300ms): use non-expired access_token directly via HTTP.
  if (tokenRaw && env.AI_BATTERY_DISABLE_DIRECT_QUOTA !== "1") {
    try {
      const cred = parseAgyCredential(tokenRaw);
      return await fetchQuotaDirectAsync(cred, { homeDir: env.HOME || os.homedir(), env, timeoutMs: Math.min(8000, timeoutMs) });
    } catch (error) {
      if (error?.validationRequired) {
        throw new Error("Google account verification required (403 VALIDATION_REQUIRED). Verify this account in your browser.");
      }
      // Fall through to official agy CLI refresh (handles expired access tokens cleanly).
    }
  }

  const bin = agyBin || findRealAgyBinary(env, platform);
  if (!bin) throw new Error("agy CLI binary not found on PATH");

  let tmpHome = null;
  try {
    const childEnv = { ...env };
    let tokenPathForPlan = liveTokenPath;
    if (isolated) {
      if (platform !== "linux") throw new Error("Isolated agy usage query is only supported on Linux/WSL");
      if (!tokenRaw) throw new Error("Missing token for isolated usage query");
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-agy-usage-"));
      try { fs.chmodSync(tmpHome, 0o700); } catch {}
      const agyDir = path.join(tmpHome, ".gemini", "antigravity-cli");
      const tokenPath = path.join(agyDir, "antigravity-oauth-token");
      writeFileAtomicSecure(tokenPath, tokenRaw, 0o600);
      try {
        if (parseAgyCredential(tokenRaw).unified) {
          writeFileAtomicSecure(path.join(agyDir, "antigravity-oauth-token-unified"), tokenRaw, 0o600);
        }
      } catch {}
      const validInstallId = normalizeInstallationId(installationId);
      if (validInstallId) {
        writeInstallationId(path.join(agyDir, "installation_id"), validInstallId);
      }
      tokenPathForPlan = tokenPath;
      childEnv.HOME = tmpHome;
      childEnv.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
      childEnv.DBUS_SESSION_BUS_ADDRESS = "disabled:";
      childEnv.XDG_RUNTIME_DIR = "";
    }
    const stdout = await spawnAgyUsageAsync(bin, childEnv, timeoutMs);
    const parsed = parseAgyUsageJson(stdout);
    let plan = "";
    let refreshedRaw = null;
    try {
      const rawAfter = tokenPathForPlan && fs.existsSync(tokenPathForPlan) ? fs.readFileSync(tokenPathForPlan) : tokenRaw;
      if (rawAfter) {
        if (isolated && tokenRaw && !rawAfter.equals(Buffer.isBuffer(tokenRaw) ? tokenRaw : Buffer.from(tokenRaw))) {
          refreshedRaw = rawAfter;
        }
        const cred = parseAgyCredential(rawAfter);
        if (env.AI_BATTERY_DISABLE_PLAN_FETCH !== "1" && cred.doc?.token?.access_token) {
          try {
            const initialProject = resolveDefaultProjectId({ tokenProjectId: cred.projectId, homeDir: env.HOME || os.homedir(), env });
            const assist = await postCodeAssistJson(CODE_ASSIST_ENDPOINT, cred.doc.token.access_token, {
              cloudaicompanionProject: initialProject,
              metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI", duetProject: initialProject }
            }, 4500);
            plan = resolvePlanFromCodeAssist(assist, { authMethod: cred.authMethod, projectId: cred.projectId });
          } catch {}
        }
        if (!plan) plan = cred.plan || "";
      }
    } catch {}
    return { ...parsed, ...(plan ? { plan } : {}), ...(refreshedRaw ? { refreshedRaw } : {}) };
  } finally {
    if (tmpHome) {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    }
  }
}

export function fetchQuotaViaAgyCli({
  agyBin,
  tokenRaw = null,
  installationId = "",
  liveTokenPath = "",
  isolated = false,
  timeoutMs = 15000,
  env = process.env,
  platform = process.platform
}) {
  const bin = agyBin || findRealAgyBinary(env, platform);
  if (!bin) {
    throw new Error("agy CLI binary not found on PATH");
  }
  let tmpHome = null;
  try {
    const childEnv = { ...env };
    let tokenPathForPlan = liveTokenPath;
    if (isolated) {
      if (platform !== "linux") {
        throw new Error("Isolated agy usage query is only supported on Linux/WSL");
      }
      if (!tokenRaw) throw new Error("Missing token for isolated usage query");
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-agy-usage-"));
      try { fs.chmodSync(tmpHome, 0o700); } catch {}
      const agyDir = path.join(tmpHome, ".gemini", "antigravity-cli");
      const tokenPath = path.join(agyDir, "antigravity-oauth-token");
      writeFileAtomicSecure(tokenPath, tokenRaw, 0o600);
      try {
        if (parseAgyCredential(tokenRaw).unified) {
          writeFileAtomicSecure(path.join(agyDir, "antigravity-oauth-token-unified"), tokenRaw, 0o600);
        }
      } catch {}
      const validInstallId = normalizeInstallationId(installationId);
      if (validInstallId) {
        writeInstallationId(path.join(agyDir, "installation_id"), validInstallId);
      }
      tokenPathForPlan = tokenPath;
      childEnv.HOME = tmpHome;
      childEnv.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
      childEnv.DBUS_SESSION_BUS_ADDRESS = "disabled:";
      childEnv.XDG_RUNTIME_DIR = "";
    }
    const res = spawnSync(bin, ["usage", "--json"], {
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true
    });
    if (res.error) throw new Error(`agy usage failed: ${res.error.message}`);
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().split(/\r?\n/)[0] || `exit ${res.status}`;
      throw new Error(detail);
    }
    const parsed = parseAgyUsageJson(res.stdout);
    let plan = "";
    try {
      const rawForPlan = tokenPathForPlan && fs.existsSync(tokenPathForPlan)
        ? fs.readFileSync(tokenPathForPlan)
        : tokenRaw;
      if (rawForPlan) {
        const cred = parseAgyCredential(rawForPlan);
        plan = fetchPlanLabelSync({
          accessToken: cred.doc?.token?.access_token,
          authMethod: cred.authMethod,
          projectId: cred.projectId,
          homeDir: env.HOME || os.homedir(),
          env
        }) || cred.plan;
      }
    } catch {}
    return { ...parsed, ...(plan ? { plan } : {}) };
  } finally {
    if (tmpHome) {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    }
  }
}

function quotaEntryHasData(entry) {
  return Boolean(entry && (entry.fiveHour || entry.weekly || (Array.isArray(entry.quotas) && entry.quotas.length)));
}

function isQuotaEntryFresher(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const candStale = Boolean(candidate.stale);
  const curStale = Boolean(current.stale);
  const candTs = Date.parse(candidate.updatedAt || "") || 0;
  const curTs = Date.parse(current.updatedAt || "") || 0;
  if (candStale !== curStale) {
    if (!candStale && quotaEntryHasData(candidate)) {
      return candTs >= curTs || !quotaEntryHasData(current) || curStale;
    }
    if (!curStale && quotaEntryHasData(current)) {
      return false;
    }
  }
  return candTs > curTs;
}

export function resolveAccountQuota(quotaAll, accountId, usageKey = "") {
  const accounts = quotaAll?.accounts;
  if (!accounts || typeof accounts !== "object") return null;
  const byId = accountId ? (accounts[accountId] || null) : null;
  const byKey = usageKey && usageKey !== accountId ? (accounts[usageKey] || null) : null;
  if (!byKey) return byId;
  if (!byId) return byKey;
  return isQuotaEntryFresher(byKey, byId) ? byKey : byId;
}

export function createAccountQuotaStore(cacheFilePath) {
  function readAll() {
    const data = readJsonSafe(cacheFilePath);
    if (!data || typeof data !== "object" || Array.isArray(data) || !data.accounts || typeof data.accounts !== "object") {
      return { version: 1, accounts: {} };
    }
    return { version: 1, accounts: { ...data.accounts } };
  }

  function get(accountId, usageKey = "") {
    if (!accountId && !usageKey) return null;
    const all = readAll();
    return resolveAccountQuota(all, accountId, usageKey);
  }

  function put(accountId, snapshot, { usageKey = "" } = {}) {
    if (!accountId || !snapshot) return null;
    return withFileLock(`${cacheFilePath}.lock`, () => {
      const all = readAll();
      const existingPlan = all.accounts[accountId]?.plan || (usageKey ? all.accounts[usageKey]?.plan : "") || "";
      const record = {
        fiveHour: snapshot.fiveHour || null,
        weekly: snapshot.weekly || null,
        groups: Array.isArray(snapshot.groups) ? snapshot.groups : [],
        quotas: Array.isArray(snapshot.quotas) ? snapshot.quotas : [],
        plan: normalizePlanLabel(snapshot.plan || existingPlan),
        updatedAt: snapshot.updatedAt || new Date().toISOString(),
        stale: Boolean(snapshot.stale),
        error: snapshot.error || null,
        ...(usageKey ? { accountKey: usageKey } : {})
      };
      all.accounts[accountId] = record;
      if (usageKey && usageKey !== accountId) {
        const currentShared = all.accounts[usageKey] || null;
        if (!record.stale || !currentShared || currentShared.stale) {
          all.accounts[usageKey] = record;
        }
      }
      writeJsonAtomic(cacheFilePath, all);
      return all.accounts[accountId];
    }, { timeoutMs: 2000 });
  }

  function remove(accountId, { usageKey = "" } = {}) {
    if (!accountId && !usageKey) return;
    try {
      withFileLock(`${cacheFilePath}.lock`, () => {
        const all = readAll();
        let changed = false;
        if (accountId && Object.hasOwn(all.accounts, accountId)) {
          delete all.accounts[accountId];
          changed = true;
        }
        if (usageKey && usageKey !== accountId && Object.hasOwn(all.accounts, usageKey)) {
          delete all.accounts[usageKey];
          changed = true;
        }
        if (changed) writeJsonAtomic(cacheFilePath, all);
      }, { timeoutMs: 2000 });
    } catch {}
  }

  return { cacheFilePath, readAll, get, put, remove };
}
