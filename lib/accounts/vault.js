import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../core/usage-store.js";
import {
  AGY_KEYRING_SERVICE,
  AGY_KEYRING_USER,
  deleteKeyring,
  diagnoseKeyring,
  isKeyringAvailable,
  readKeyring,
  writeKeyring
} from "../platforms/keyring.js";
import {
  newInstallationId,
  normalizeInstallationId,
  parseAgyCredential,
  readInstallationId,
  syncAgySettingsGcp,
  writeFileAtomicSecure,
  writeInstallationId
} from "./token.js";

const CIPHER_PREFIX = "ai-battery-vault:v1:";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_BACKUPS = 5;

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
}

export function createVaultCipher(keyPath) {
  function loadKey(create = false) {
    try {
      const raw = fs.readFileSync(keyPath, "utf8").trim();
      const key = Buffer.from(raw, "base64");
      if (key.length !== KEY_BYTES) throw new Error("Invalid vault key length");
      return key;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (!create) throw new Error("Vault encryption key unavailable");
    }

    ensureSecureDir(path.dirname(keyPath));
    return withFileLock(`${keyPath}.lock`, () => {
      try {
        const raw = fs.readFileSync(keyPath, "utf8").trim();
        const key = Buffer.from(raw, "base64");
        if (key.length === KEY_BYTES) return key;
      } catch {}
      const key = crypto.randomBytes(KEY_BYTES);
      writeFileAtomicSecure(keyPath, key.toString("base64"), 0o600);
      return key;
    }, { timeoutMs: 2500 });
  }

  function encrypt(raw) {
    const plain = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ""), "utf8");
    if (!plain.length) return plain;
    const key = loadKey(true);
    const nonce = crypto.randomBytes(NONCE_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(CIPHER_PREFIX, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packed = Buffer.concat([nonce, ciphertext, tag]).toString("base64");
    return Buffer.from(`${CIPHER_PREFIX}${packed}`, "utf8");
  }

  function decrypt(raw) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ""), "utf8");
    const trimmed = buf.toString("utf8").trim();
    if (!trimmed.startsWith(CIPHER_PREFIX)) return buf;
    const key = loadKey(false);
    const payload = Buffer.from(trimmed.slice(CIPHER_PREFIX.length), "base64");
    if (payload.length < NONCE_BYTES + AUTH_TAG_BYTES) {
      throw new Error("Encrypted snapshot is truncated");
    }
    const nonce = payload.subarray(0, NONCE_BYTES);
    const tag = payload.subarray(payload.length - AUTH_TAG_BYTES);
    const ciphertext = payload.subarray(NONCE_BYTES, payload.length - AUTH_TAG_BYTES);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(CIPHER_PREFIX, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  return { encrypt, decrypt, keyPath };
}

export function createAntigravityVault({
  rootDir,
  tokenFilePath,
  installationIdPath,
  settingsPath,
  platform = process.platform,
  env = process.env,
  noKeyring = false,
  keyringAdapter = null
}) {
  const snapshotsDir = path.join(rootDir, "snapshots");
  const backupsDir = path.join(rootDir, "backups");
  const registryPath = path.join(rootDir, "registry.json");
  const lockPath = path.join(rootDir, "vault.lock");
  const cipher = createVaultCipher(path.join(rootDir, "encryption.key"));

  const keyring = keyringAdapter || {
    available: () => isKeyringAvailable({ platform, env, noKeyring }),
    diagnose: () => diagnoseKeyring({ platform, env, noKeyring }),
    read: () => readKeyring({ service: AGY_KEYRING_SERVICE, user: AGY_KEYRING_USER, platform, env, noKeyring }),
    write: (secret) => writeKeyring({ service: AGY_KEYRING_SERVICE, user: AGY_KEYRING_USER, secret, platform, env, noKeyring }),
    delete: () => deleteKeyring({ service: AGY_KEYRING_SERVICE, user: AGY_KEYRING_USER, platform, env, noKeyring })
  };

  const snapshotPath = (id) => path.join(snapshotsDir, `${id}.enc`);
  const accountInstallIdPath = (id) => path.join(snapshotsDir, `${id}.installation_id`);

  function emptyRegistry() {
    return {
      version: 1,
      active: "",
      previous: "",
      accounts: []
    };
  }

  function loadRegistry() {
    try {
      const text = fs.readFileSync(registryPath, "utf8").replace(/^\uFEFF/, "").trim();
      if (!text) return emptyRegistry();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Invalid account registry at ${registryPath}`);
      }
      return {
        version: 1,
        active: typeof parsed.active === "string" ? parsed.active : "",
        previous: typeof parsed.previous === "string" ? parsed.previous : "",
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : []
      };
    } catch (error) {
      if (error?.code === "ENOENT") return emptyRegistry();
      throw error;
    }
  }

  function saveRegistry(registry) {
    ensureSecureDir(rootDir);
    const payload = {
      version: 1,
      active: registry.active || "",
      previous: registry.previous || "",
      accounts: Array.isArray(registry.accounts) ? registry.accounts : []
    };
    writeFileAtomicSecure(registryPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    return payload;
  }

  function backupRawCredential(raw) {
    if (!raw || !raw.length) return null;
    ensureSecureDir(backupsDir);
    const encrypted = cipher.encrypt(raw);
    const existingFiles = fs.readdirSync(backupsDir)
      .filter(name => /^active-\d+-[a-f0-9]+\.enc$/.test(name))
      .sort();
    // Skip duplicate if latest backup holds identical plaintext.
    if (existingFiles.length) {
      try {
        const latestPlain = cipher.decrypt(fs.readFileSync(path.join(backupsDir, existingFiles[existingFiles.length - 1])));
        if (latestPlain.equals(Buffer.isBuffer(raw) ? raw : Buffer.from(raw))) {
          return path.join(backupsDir, existingFiles[existingFiles.length - 1]);
        }
      } catch {}
    }
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const target = path.join(backupsDir, `active-${stamp}.enc`);
    writeFileAtomicSecure(target, encrypted, 0o600);
    const nextFiles = fs.readdirSync(backupsDir)
      .filter(name => /^active-\d+-[a-f0-9]+\.enc$/.test(name))
      .sort();
    while (nextFiles.length > MAX_BACKUPS) {
      const oldest = nextFiles.shift();
      try { fs.rmSync(path.join(backupsDir, oldest), { force: true }); } catch {}
    }
    return target;
  }

  function readLiveStores() {
    let keyringRaw = null;
    let keyringErr = null;
    if (keyring.available()) {
      const res = keyring.read();
      if (res.ok && res.value) keyringRaw = Buffer.from(res.value, "utf8");
      else if (!res.notFound && res.error) keyringErr = res.error;
    }
    let fileRaw = null;
    let fileErr = null;
    try {
      fileRaw = fs.readFileSync(tokenFilePath);
    } catch (error) {
      if (error?.code !== "ENOENT") fileErr = error.message;
    }
    return { keyringRaw, fileRaw, keyringErr, fileErr };
  }

  function readLiveCredential() {
    const { keyringRaw, fileRaw, keyringErr, fileErr } = readLiveStores();
    if (keyringRaw) {
      try {
        return { ok: true, source: "keyring", credential: parseAgyCredential(keyringRaw) };
      } catch (error) {
        keyringErr = error.message;
      }
    }
    if (fileRaw) {
      try {
        return { ok: true, source: "file", credential: parseAgyCredential(fileRaw) };
      } catch (error) {
        fileErr = error.message;
      }
    }
    return {
      ok: false,
      notFound: !keyringErr && !fileErr,
      source: null,
      credential: null,
      error: [keyringErr && `keyring: ${keyringErr}`, fileErr && `file: ${fileErr}`].filter(Boolean).join("; ") || "No active Antigravity credential found"
    };
  }

  function writeLiveCredential(raw, { backup = true } = {}) {
    const parsed = parseAgyCredential(raw);
    if (backup) {
      const { keyringRaw, fileRaw } = readLiveStores();
      for (const candidate of [keyringRaw, fileRaw]) {
        if (!candidate || candidate.equals(parsed.raw)) continue;
        try {
          parseAgyCredential(candidate);
          backupRawCredential(candidate);
        } catch {}
      }
    }
    const written = [];
    const errors = [];
    if (keyring.available()) {
      const res = keyring.write(parsed.raw.toString("utf8"));
      if (res.ok) written.push("keyring");
      else if (res.error) errors.push(`keyring: ${res.error}`);
    }
    try {
      writeFileAtomicSecure(tokenFilePath, parsed.raw, 0o600);
      written.push("file");
    } catch (error) {
      errors.push(`file: ${error.message}`);
    }
    if (!written.length) {
      throw new Error(`Failed to write Antigravity credential: ${errors.join("; ")}`);
    }
    return { written, errors, credential: parsed };
  }

  function deleteLiveCredential({ backup = true } = {}) {
    if (backup) {
      const { keyringRaw, fileRaw } = readLiveStores();
      for (const candidate of [keyringRaw, fileRaw]) {
        if (!candidate) continue;
        try {
          parseAgyCredential(candidate);
          backupRawCredential(candidate);
        } catch {}
      }
    }
    const errors = [];
    if (keyring.available()) {
      const res = keyring.delete();
      if (!res.ok && !res.notFound && res.error) errors.push(`keyring: ${res.error}`);
    }
    try {
      fs.rmSync(tokenFilePath, { force: true });
    } catch (error) {
      errors.push(`file: ${error.message}`);
    }
    return { ok: errors.length === 0, errors };
  }

  function saveSnapshot(id, raw) {
    ensureSecureDir(snapshotsDir);
    const parsed = parseAgyCredential(raw);
    const encrypted = cipher.encrypt(parsed.raw);
    writeFileAtomicSecure(snapshotPath(id), encrypted, 0o600);
    return parsed;
  }

  function loadSnapshot(id) {
    const file = snapshotPath(id);
    const raw = fs.readFileSync(file);
    const plain = cipher.decrypt(raw);
    return parseAgyCredential(plain);
  }

  function deleteSnapshot(id) {
    fs.rmSync(snapshotPath(id), { force: true });
    fs.rmSync(accountInstallIdPath(id), { force: true });
    try {
      if (fs.existsSync(snapshotsDir) && !fs.readdirSync(snapshotsDir).length) {
        fs.rmdirSync(snapshotsDir);
      }
    } catch {}
  }

  function credentialMatchesAccount(cred, target) {
    if (!cred || !target) return false;
    if (target.id && cred.id === target.id) return true;
    const targetMethod = target.authMethod || "consumer";
    const targetProject = target.projectId || "";
    if (target.sub && cred.sub && cred.sub === target.sub && cred.authMethod === targetMethod && cred.projectId === targetProject) {
      return true;
    }
    if (target.fingerprint && cred.fingerprint && cred.fingerprint === target.fingerprint) return true;
    if (target.email && cred.email && cred.email.toLowerCase() === target.email.toLowerCase() && cred.authMethod === targetMethod && cred.projectId === targetProject) {
      return true;
    }
    return false;
  }

  function deleteBackupsForAccount(target) {
    const removed = [];
    if (!target || !fs.existsSync(backupsDir)) return removed;
    for (const name of fs.readdirSync(backupsDir)) {
      if (!/^active-\d+-[a-f0-9]+\.enc$/.test(name)) continue;
      const file = path.join(backupsDir, name);
      try {
        const plain = cipher.decrypt(fs.readFileSync(file));
        const cred = parseAgyCredential(plain);
        if (credentialMatchesAccount(cred, target)) {
          fs.rmSync(file, { force: true });
          removed.push(file);
        }
      } catch {}
    }
    try {
      if (fs.existsSync(backupsDir) && !fs.readdirSync(backupsDir).length) {
        fs.rmdirSync(backupsDir);
      }
    } catch {}
    return removed;
  }

  function cleanupRedundantTokenFile() {
    if (platform === "linux" || !keyring.available() || !tokenFilePath || !fs.existsSync(tokenFilePath)) {
      return false;
    }
    const { keyringRaw, fileRaw } = readLiveStores();
    if (!keyringRaw || !fileRaw) return false;
    try {
      parseAgyCredential(keyringRaw);
      fs.rmSync(tokenFilePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  function purgeEmptyVault() {
    try {
      const reg = loadRegistry();
      if ((reg.accounts || []).length > 0) return false;
    } catch {
      return false;
    }
    try { fs.rmSync(registryPath, { force: true }); } catch {}
    try { fs.rmSync(cipher.keyPath, { force: true }); } catch {}
    try { fs.rmSync(`${cipher.keyPath}.lock`, { force: true }); } catch {}
    try { fs.rmSync(lockPath, { force: true }); } catch {}
    try { fs.rmSync(backupsDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(snapshotsDir, { recursive: true, force: true }); } catch {}
    try {
      if (fs.existsSync(rootDir) && !fs.readdirSync(rootDir).length) {
        fs.rmdirSync(rootDir);
      }
      const parent = path.dirname(rootDir);
      if (path.basename(parent) === "accounts" && fs.existsSync(parent) && !fs.readdirSync(parent).length) {
        fs.rmdirSync(parent);
      }
    } catch {}
    return true;
  }

  function hasSnapshot(id) {
    return fs.existsSync(snapshotPath(id));
  }

  function readAccountInstallationId(id) {
    return readInstallationId(accountInstallIdPath(id));
  }

  function saveAccountInstallationId(id, installId) {
    ensureSecureDir(snapshotsDir);
    writeInstallationId(accountInstallIdPath(id), installId);
  }

  function allStoredInstallationIds(registry) {
    const used = new Map();
    for (const account of registry.accounts || []) {
      const id = readAccountInstallationId(account.id);
      if (id) used.set(id, account.id);
    }
    return used;
  }

  function ensureAccountInstallationId(registry, accountId, { claimLiveIfUnowned = false, preferredInstallId = "" } = {}) {
    const existing = readAccountInstallationId(accountId);
    if (existing) return existing;
    const used = allStoredInstallationIds(registry);
    const preferred = normalizeInstallationId(preferredInstallId);
    if (preferred && (!used.has(preferred) || used.get(preferred) === accountId)) {
      saveAccountInstallationId(accountId, preferred);
      return preferred;
    }
    const live = readInstallationId(installationIdPath);
    if (claimLiveIfUnowned && live && !used.has(live)) {
      saveAccountInstallationId(accountId, live);
      return live;
    }
    const minted = newInstallationId();
    saveAccountInstallationId(accountId, minted);
    return minted;
  }

  function applyInstallationId(installId) {
    if (!installId || !installationIdPath) return;
    writeInstallationId(installationIdPath, installId);
  }

  function syncSettingsForCredential(credential) {
    if (!settingsPath) return { changed: false };
    return syncAgySettingsGcp(settingsPath, {
      authMethod: credential.authMethod,
      projectId: credential.projectId,
      region: credential.region
    });
  }

  function matchAccount(registry, credential) {
    if (!credential) return null;
    const accounts = registry.accounts || [];
    if (credential.id) {
      const byId = accounts.find(item => item.id === credential.id);
      if (byId) return byId;
    }
    if (credential.sub) {
      const bySub = accounts.filter(item => item.sub && item.sub === credential.sub && (item.authMethod || "consumer") === credential.authMethod && (item.projectId || "") === credential.projectId);
      if (bySub.length === 1) return bySub[0];
    }
    if (credential.fingerprint) {
      const byFp = accounts.find(item => item.fingerprint && item.fingerprint === credential.fingerprint);
      if (byFp) return byFp;
    }
    if (credential.email) {
      const byEmail = accounts.filter(item => item.email && item.email.toLowerCase() === credential.email.toLowerCase() && (item.authMethod || "consumer") === credential.authMethod && (item.projectId || "") === credential.projectId);
      if (byEmail.length === 1) return byEmail[0];
    }
    return null;
  }

  function withVaultLock(fn, timeoutMs = 4000) {
    ensureSecureDir(rootDir);
    return withFileLock(lockPath, fn, { timeoutMs });
  }

  function diagnose() {
    const live = readLiveCredential();
    const { keyringRaw, fileRaw } = readLiveStores();
    let drift = false;
    if (keyringRaw && fileRaw) {
      try {
        drift = parseAgyCredential(keyringRaw).id !== parseAgyCredential(fileRaw).id;
      } catch {
        drift = true;
      }
    }
    let registry = emptyRegistry();
    let registryError = null;
    try {
      registry = loadRegistry();
    } catch (error) {
      registryError = error.message;
    }
    const matched = live.ok ? matchAccount(registry, live.credential) : null;
    const missingSnapshots = registry.accounts.filter(item => !hasSnapshot(item.id)).map(item => item.id);
    const diag = typeof keyring.diagnose === "function"
      ? keyring.diagnose()
      : { available: keyring.available(), backend: keyring.available() ? "custom" : "none", installHint: null, error: null };
    return {
      rootDir,
      registryPath,
      tokenFilePath,
      keyringAvailable: diag.available,
      keyringBackend: diag.backend,
      ...(diag.installHint ? { keyringInstallHint: diag.installHint } : {}),
      liveFound: live.ok,
      liveSource: live.source,
      liveAccountId: live.ok ? live.credential.id : null,
      matchedAccountId: matched?.id || null,
      matchedAlias: matched?.alias || null,
      storedCount: registry.accounts.length,
      drift,
      missingSnapshots,
      registryError
    };
  }

  return {
    rootDir,
    registryPath,
    tokenFilePath,
    installationIdPath,
    settingsPath,
    keyring,
    loadRegistry,
    saveRegistry,
    readLiveStores,
    readLiveCredential,
    writeLiveCredential,
    deleteLiveCredential,
    saveSnapshot,
    loadSnapshot,
    deleteSnapshot,
    deleteBackupsForAccount,
    cleanupRedundantTokenFile,
    purgeEmptyVault,
    hasSnapshot,
    readAccountInstallationId,
    saveAccountInstallationId,
    ensureAccountInstallationId,
    applyInstallationId,
    syncSettingsForCredential,
    matchAccount,
    withVaultLock,
    diagnose
  };
}
