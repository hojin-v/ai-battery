import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicRename } from "../core/atomic-rename.js";

export const AUTH_METHOD_CONSUMER = "consumer";
export const AUTH_METHOD_GCP = "gcp";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseIdTokenClaims(idToken) {
  const value = String(idToken || "").trim();
  const parts = value.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(decoded);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return {
      email: typeof payload.email === "string" ? payload.email.trim() : "",
      emailVerified: Boolean(payload.email_verified),
      sub: typeof payload.sub === "string" ? payload.sub.trim() : "",
      exp: Number.isFinite(Number(payload.exp)) ? Number(payload.exp) : 0,
      iat: Number.isFinite(Number(payload.iat)) ? Number(payload.iat) : 0
    };
  } catch {
    return null;
  }
}

export function tokenFingerprint(parsed) {
  const secret = String(parsed?.token?.refresh_token || parsed?.token?.access_token || "").trim();
  if (!secret) return "";
  return crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

const PLAN_TIER_MAP = {
  "free-tier": "Free",
  "standard-tier": "Standard",
  "g1-plus-tier": "Plus",
  "g1-pro-tier": "Pro",
  "g1-ultra-tier": "Ultra"
};

const PLAN_NAME_MAP = {
  "free": "Free",
  "standard": "Standard",
  "plus": "Plus",
  "pro": "Pro",
  "ultra": "Ultra",
  "google ai plus": "Plus",
  "google ai pro": "Pro",
  "google ai ultra": "Ultra",
  "antigravity starter quota": "Plus"
};

export function normalizePlanLabel(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  return PLAN_TIER_MAP[lower] || PLAN_NAME_MAP[lower] || raw;
}

export function mapTierIdToPlan(tierId, displayName = "", { authMethod = AUTH_METHOD_CONSUMER, projectId = "" } = {}) {
  const id = String(tierId || "").trim().toLowerCase();
  const mapped = PLAN_TIER_MAP[id] || normalizePlanLabel(displayName);
  const isGcp = String(authMethod || "").trim().toLowerCase() === AUTH_METHOD_GCP && Boolean(String(projectId || "").trim());
  if (isGcp) {
    return mapped && mapped.toLowerCase() !== "free" ? mapped : "PayGo";
  }
  return mapped || "";
}

export function planLabelFromToken(parsed) {
  return mapTierIdToPlan(parsed?.user_tier, parsed?.tier_display_name, {
    authMethod: parsed?.auth_method,
    projectId: parsed?.project_id
  });
}

export function deriveAccountId(parsed) {
  const claims = parseIdTokenClaims(parsed?.id_token);
  const sub = claims?.sub || "";
  const base = sub || tokenFingerprint(parsed);
  if (!base) return "";
  const authMethod = String(parsed?.auth_method || "").trim().toLowerCase();
  const projectId = String(parsed?.project_id || "").trim();
  const scope = authMethod === AUTH_METHOD_GCP && projectId ? `${base}:gcp:${projectId}` : base;
  return `acct_${crypto.createHash("sha256").update(scope).digest("hex").slice(0, 10)}`;
}

// Stable, privacy-safe cross-OS key for shared usage files (Windows <-> WSL).
// Unlike deriveAccountId (which falls back to refresh_token hash when agy omits
// id_token/sub), this hashes the normalized email/sub so separate logins to the
// same Google account share usage caches without exposing plaintext email.
export function deriveAccountUsageKey(account) {
  if (!account || typeof account !== "object") return "";
  const email = String(account.email || "").trim().toLowerCase();
  const sub = String(account.sub || "").trim();
  const base = email || sub;
  if (!base) return String(account.id || "").trim();
  const authMethod = String(account.authMethod || account.auth_method || AUTH_METHOD_CONSUMER).trim().toLowerCase() || AUTH_METHOD_CONSUMER;
  const projectId = String(account.projectId || account.project_id || "").trim();
  const scope = authMethod === AUTH_METHOD_GCP && projectId ? `${base}:gcp:${projectId}` : base;
  return `key_${crypto.createHash("sha256").update(scope).digest("hex").slice(0, 12)}`;
}

export function parseAgyCredential(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
  if (!text.trim()) throw new Error("Empty Antigravity credential document");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid Antigravity credential JSON: ${error.message}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Antigravity credential must be a JSON object");
  }
  const token = doc.token && typeof doc.token === "object" ? doc.token : {};
  const accessToken = String(token.access_token || "").trim();
  const refreshToken = String(token.refresh_token || "").trim();
  if (!accessToken && !refreshToken) {
    throw new Error("Credential document contains neither access_token nor refresh_token");
  }
  const claims = parseIdTokenClaims(doc.id_token);
  const email = claims?.email || String(doc.id_token_email || "").trim();
  const sub = claims?.sub || "";
  const authMethod = String(doc.auth_method || AUTH_METHOD_CONSUMER).trim().toLowerCase() || AUTH_METHOD_CONSUMER;
  const projectId = String(doc.project_id || "").trim();
  const region = String(doc.region || "").trim().toLowerCase();
  const expiryRaw = String(token.expiry || "").trim();
  const expiryMs = expiryRaw ? Date.parse(expiryRaw) : NaN;
  const expiresAt = Number.isFinite(expiryMs) ? new Date(expiryMs).toISOString() : null;
  const fingerprint = tokenFingerprint(doc);
  const id = deriveAccountId(doc);
  const plan = planLabelFromToken(doc);

  return {
    raw: Buffer.isBuffer(raw) ? raw : Buffer.from(text, "utf8"),
    doc,
    id,
    email,
    sub,
    authMethod,
    projectId,
    region,
    plan,
    fingerprint,
    expiresAt,
    expired: expiresAt !== null && Date.parse(expiresAt) <= Date.now(),
    hasRefreshToken: Boolean(refreshToken),
    unified: Boolean(doc.unified)
  };
}

export function normalizeInstallationId(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return UUID_RE.test(normalized) ? normalized : "";
}

export function newInstallationId() {
  return crypto.randomUUID().toLowerCase();
}

export function readInstallationId(filePath) {
  try {
    const value = normalizeInstallationId(fs.readFileSync(filePath, "utf8"));
    return value || null;
  } catch {
    return null;
  }
}

export function writeFileAtomicSecure(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  try {
    const existing = fs.readFileSync(filePath);
    if (existing.equals(buf)) {
      if (process.platform !== "win32") {
        try { fs.chmodSync(filePath, mode); } catch {}
      }
      return;
    }
  } catch {}
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, buf, { mode });
    if (process.platform !== "win32") {
      try { fs.chmodSync(tmp, mode); } catch {}
    }
    atomicRename(tmp, filePath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(filePath, mode); } catch {}
    }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

export function writeInstallationId(filePath, id) {
  const normalized = normalizeInstallationId(id);
  if (!normalized) throw new Error("Invalid installation_id UUID");
  writeFileAtomicSecure(filePath, normalized, 0o600);
}

export function syncAgySettingsGcp(settingsPath, { authMethod = AUTH_METHOD_CONSUMER, projectId = "", region = "" } = {}) {
  const isGcp = String(authMethod || "").trim().toLowerCase() === AUTH_METHOD_GCP || Boolean(String(projectId || "").trim());
  let exists = false;
  let doc = {};
  try {
    const raw = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "").trim();
    exists = true;
    doc = raw ? JSON.parse(raw) : {};
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error(`Settings file is not a JSON object: ${settingsPath}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    if (!isGcp) return { changed: false };
  }

  if (isGcp) {
    const nextRegion = String(region || "").trim().toLowerCase() || "global";
    const prev = doc.gcp && typeof doc.gcp === "object" && !Array.isArray(doc.gcp) ? doc.gcp : {};
    if (prev.project === projectId && prev.location === nextRegion) {
      return { changed: false };
    }
    doc.gcp = { ...prev, project: projectId, location: nextRegion };
  } else {
    if (!exists || !Object.hasOwn(doc, "gcp")) {
      return { changed: false };
    }
    delete doc.gcp;
  }

  writeFileAtomicSecure(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  return { changed: true };
}
