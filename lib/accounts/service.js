import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { resetEpochSeconds } from "../core/limits.js";
import { withFileLock } from "../core/usage-store.js";
import { atomicRename } from "../core/atomic-rename.js";
import { createAntigravityVault } from "./vault.js";
import {
  DEFAULT_QUOTA_CACHE_TTL_MS,
  createAccountQuotaStore,
  evaluateWindowState,
  fetchPlanLabelSync,
  fetchQuotaFastAsync,
  fetchQuotaViaAgyCli,
  findRealAgyBinary,
  limitGroupOf,
  normalizePlanLabel,
  resolveAccountQuota,
  resolveSummaryWindowsFromRecord,
  summaryFromQuotas
} from "./quota.js";
import { createAgySessionIpc } from "./session-ipc.js";
import { deriveAccountUsageKey, parseAgyCredential, readInstallationId } from "./token.js";

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  atomicRename(tmp, filePath);
}

export function normalizeAccountProvider(value = "antigravity") {
  const key = String(value || "antigravity").trim().toLowerCase();
  if (["gemini", "agy", "antigravity"].includes(key)) return "antigravity";
  if (key === "claude") return "claude";
  if (key === "codex") return "codex";
  return key;
}

export function shortAccountId(id) {
  const text = String(id || "");
  if (text.startsWith("acct_")) return text.slice(5, 13);
  return text.slice(0, 8);
}

export function accountDisplayLabel(account) {
  const alias = String(account?.alias || "").trim();
  const email = String(account?.email || "").trim();
  const base = alias && email
    ? `${alias} (${email})`
    : alias || email || shortAccountId(account?.id) || "(unknown)";
  return account?.projectId ? `${base} [${account.projectId}]` : base;
}

export function accountCompactLabel(account) {
  const alias = String(account?.alias || "").trim();
  const email = String(account?.email || "").trim();
  if (alias) return account?.projectId ? `${alias} [${account.projectId}]` : alias;
  if (email) {
    const local = email.split("@")[0];
    return account?.projectId ? `${local} [${account.projectId}]` : email;
  }
  return shortAccountId(account?.id) || "account";
}

function validateAlias(alias) {
  const trimmed = String(alias || "").trim();
  if (!trimmed) return "";
  if (!ALIAS_RE.test(trimmed)) {
    throw new Error(`Invalid alias "${trimmed}": use 1-32 letters, digits, ".", "_" or "-"`);
  }
  if (["-", "best", "next", "all", "list", "add", "use", "switch", "refresh", "remove", "rename", "status", "usage"].includes(trimmed.toLowerCase())) {
    throw new Error(`Alias "${trimmed}" is reserved`);
  }
  return trimmed;
}

function orderedAccounts(accounts) {
  return [...(accounts || [])];
}

function scoreCandidateHealth(row, now) {
  const fh = row.fiveHour;
  const wk = row.weekly;
  const fhPct = fh ? fh.remainingPercent : -1;
  const wkPct = wk ? wk.remainingPercent : -1;
  const minPct = fhPct >= 0 && wkPct >= 0 ? Math.min(fhPct, wkPct) : Math.max(fhPct, wkPct);
  const available = minPct > 0;
  const fhReset = fh?.resetsAt && !fh.resetPassed ? resetEpochSeconds(fh.resetsAt) : Number.MAX_SAFE_INTEGER;
  return {
    available,
    minPct,
    fhPct,
    wkPct,
    fhReset: fhReset > 0 ? fhReset : Number.MAX_SAFE_INTEGER
  };
}

export function createAccountService({
  homePath,
  stateDir,
  usageStateDir = stateDir,
  dataDir,
  platform = process.platform,
  env = process.env,
  noKeyring = false,
  keyringAdapter = null,
  quotaFetcher = null,
  nowFn = () => Date.now()
}) {
  const vaultRoot = () => env.AI_BATTERY_ACCOUNTS_DIR
    ? path.join(env.AI_BATTERY_ACCOUNTS_DIR, "antigravity")
    : path.join(dataDir(), "accounts", "antigravity");
  const tokenFilePath = () => env.AI_BATTERY_AGY_TOKEN_FILE || homePath(".gemini", "antigravity-cli", "antigravity-oauth-token");
  const installationIdPath = () => path.join(path.dirname(tokenFilePath()), "installation_id");
  const settingsPath = () => env.AI_BATTERY_AGY_SETTINGS_FILE || path.join(path.dirname(tokenFilePath()), "settings.json");
  const quotaCachePath = () => path.join(usageStateDir(), "antigravity-accounts-usage.json");
  const safeAccountSuffix = (id) => String(id || "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  const canonicalUsagePath = (accountId = "") => {
    const safe = safeAccountSuffix(accountId);
    return path.join(usageStateDir(), safe ? `antigravity-account-usage-${safe}.json` : "antigravity-account-usage.json");
  };
  const localStatuslinePath = () => path.join(stateDir(), "antigravity-statusline.json");
  const sessionsDir = () => path.join(stateDir(), "agy-sessions");

  const getVault = () => createAntigravityVault({
    rootDir: vaultRoot(),
    tokenFilePath: tokenFilePath(),
    installationIdPath: installationIdPath(),
    settingsPath: settingsPath(),
    platform,
    env,
    noKeyring,
    keyringAdapter
  });
  const getQuotaStore = () => createAccountQuotaStore(quotaCachePath());
  const getSessionIpc = () => createAgySessionIpc(sessionsDir());

  function assertSupportedProvider(provider = "antigravity") {
    const normalized = normalizeAccountProvider(provider);
    if (normalized !== "antigravity") {
      throw new Error(`Multi-account management is currently supported for gemini (agy); ${normalized} is not enabled yet.`);
    }
    return normalized;
  }

  function resolveActiveState(vault, registry, { skipLiveProbe = false } = {}) {
    if (skipLiveProbe && registry.active && (registry.accounts || []).some(item => item.id === registry.active)) {
      return {
        live: { ok: false, source: null, credential: null, error: null },
        activeId: registry.active,
        liveUnsaved: false
      };
    }
    const live = vault.readLiveCredential();
    if (live.ok) {
      const matched = vault.matchAccount(registry, live.credential);
      return {
        live,
        activeId: matched?.id || "",
        liveUnsaved: !matched
      };
    }
    return {
      live,
      activeId: registry.active || "",
      liveUnsaved: false
    };
  }

  function buildRows(vault, registry, quotaAll, { now = nowFn(), skipLiveProbe = false } = {}) {
    const { live, activeId, liveUnsaved } = resolveActiveState(vault, registry, { skipLiveProbe });
    const ordered = orderedAccounts(registry.accounts || []);
    const rows = ordered.map((account, index) => {
      const usageKey = deriveAccountUsageKey(account);
      const cached = resolveAccountQuota(quotaAll, account.id, usageKey);
      const summaryWindows = resolveSummaryWindowsFromRecord(cached);
      const fiveHour = evaluateWindowState(summaryWindows.fiveHour, now);
      const weekly = evaluateWindowState(summaryWindows.weekly, now);
      const limitGroup = limitGroupOf(fiveHour, weekly);
      const plan = normalizePlanLabel(cached?.plan || account.plan || "");
      const stale = Boolean(cached?.stale);
      const updatedAt = cached?.updatedAt || null;
      const usageError = cached?.error || null;
      return {
        number: index + 1,
        id: account.id,
        shortId: shortAccountId(account.id),
        provider: "antigravity",
        active: account.id === activeId,
        stored: vault.hasSnapshot(account.id),
        email: account.email || "",
        alias: account.alias || "",
        label: accountDisplayLabel(account),
        compactLabel: accountCompactLabel(account),
        authMethod: account.authMethod || "consumer",
        projectId: account.projectId || "",
        region: account.region || "",
        plan,
        addedAt: account.addedAt || null,
        lastUsedAt: account.lastUsedAt || null,
        fiveHour,
        weekly,
        limitGroup,
        groups: Array.isArray(cached?.groups) ? cached.groups : [],
        updatedAt,
        stale,
        usageError,
        recommended: false
      };
    });

    if (live.ok && liveUnsaved) {
      const cred = live.credential;
      rows.unshift({
        number: 0,
        id: cred.id,
        shortId: shortAccountId(cred.id),
        provider: "antigravity",
        active: true,
        stored: false,
        email: cred.email || "",
        alias: "",
        label: accountDisplayLabel({ id: cred.id, email: cred.email, projectId: cred.projectId }),
        compactLabel: accountCompactLabel({ id: cred.id, email: cred.email, projectId: cred.projectId }),
        authMethod: cred.authMethod || "consumer",
        projectId: cred.projectId || "",
        region: cred.region || "",
        plan: cred.plan || "",
        addedAt: null,
        lastUsedAt: null,
        fiveHour: null,
        weekly: null,
        limitGroup: "",
        groups: [],
        updatedAt: null,
        stale: false,
        usageError: null,
        recommended: false
      });
    }

    // Highlight healthiest inactive candidate with available quota.
    const candidates = rows
      .filter(row => row.stored && !row.active)
      .map(row => ({ row, health: scoreCandidateHealth(row, now) }))
      .filter(item => item.health.available)
      .sort((a, b) =>
        b.health.minPct - a.health.minPct
        || b.health.wkPct - a.health.wkPct
        || a.health.fhReset - b.health.fhReset
        || a.row.number - b.row.number
      );
    if (candidates.length) {
      candidates[0].row.recommended = true;
    }

    return { rows, activeId, live, liveUnsaved };
  }

  function resolveQuery(rows, registry, query) {
    const q = String(query || "").trim();
    if (!q) throw new Error("Account selector is required");
    const storedRows = rows.filter(row => row.stored);
    if (!storedRows.length) {
      throw new Error("No stored Gemini accounts. Run `ai-battery acc add` first.");
    }
    if (q === "-") {
      if (!registry.previous) throw new Error("No previous account recorded");
      const prev = storedRows.find(row => row.id === registry.previous);
      if (!prev) throw new Error("Previous account is no longer stored");
      return prev;
    }
    if (q.toLowerCase() === "best") {
      const now = nowFn();
      const ranked = storedRows
        .filter(row => !row.active)
        .map(row => ({ row, health: scoreCandidateHealth(row, now) }))
        .sort((a, b) =>
          Number(b.health.available) - Number(a.health.available)
          || b.health.minPct - a.health.minPct
          || b.health.wkPct - a.health.wkPct
          || a.health.fhReset - b.health.fhReset
          || a.row.number - b.row.number
        );
      if (!ranked.length) throw new Error("No other stored Gemini account available to switch to");
      return ranked[0].row;
    }
    if (q.toLowerCase() === "next") {
      const idx = storedRows.findIndex(row => row.active);
      if (storedRows.length < 2) throw new Error("Need at least two stored Gemini accounts for `next`");
      return storedRows[(idx + 1 + storedRows.length) % storedRows.length];
    }
    if (/^\d+$/.test(q)) {
      const num = Number.parseInt(q, 10);
      const byNum = storedRows.find(row => row.number === num);
      if (byNum) return byNum;
    }
    const lower = q.toLowerCase();
    const exactId = storedRows.find(row => row.id.toLowerCase() === lower || row.shortId.toLowerCase() === lower);
    if (exactId) return exactId;
    const exactAlias = storedRows.find(row => row.alias && row.alias.toLowerCase() === lower);
    if (exactAlias) return exactAlias;
    const exactEmail = storedRows.filter(row => row.email && row.email.toLowerCase() === lower);
    if (exactEmail.length === 1) return exactEmail[0];
    if (exactEmail.length > 1) {
      throw new Error(`Ambiguous account "${q}": matches ${exactEmail.map(r => `${r.number}:${r.label}`).join(", ")}`);
    }
    const prefixMatches = storedRows.filter(row =>
      row.id.toLowerCase().startsWith(lower)
      || row.shortId.toLowerCase().startsWith(lower)
      || (row.alias && row.alias.toLowerCase().startsWith(lower))
    );
    if (prefixMatches.length === 1) return prefixMatches[0];
    if (prefixMatches.length > 1) {
      throw new Error(`Ambiguous account "${q}": matches ${prefixMatches.map(r => `${r.number}:${r.label}`).join(", ")}`);
    }
    const subMatches = storedRows.filter(row =>
      row.label.toLowerCase().includes(lower) || row.id.toLowerCase().includes(lower)
    );
    if (subMatches.length === 1) return subMatches[0];
    if (subMatches.length > 1) {
      throw new Error(`Ambiguous account "${q}": matches ${subMatches.map(r => `${r.number}:${r.label}`).join(", ")}`);
    }
    throw new Error(`Account not found: "${q}"`);
  }

  function fetchAccountQuota(vault, account, { isActive = false, agyBin = null } = {}) {
    const fetcher = quotaFetcher || ((opts) => fetchQuotaViaAgyCli(opts));
    const snap = vault.hasSnapshot(account.id) ? vault.loadSnapshot(account.id) : null;
    const installationId = vault.readAccountInstallationId(account.id) || "";
    if (platform === "linux" && snap) {
      return fetcher({ agyBin, tokenRaw: snap.raw, installationId, isolated: true, env, platform });
    }
    if (isActive) {
      return fetcher({ agyBin, tokenRaw: snap?.raw || null, installationId, liveTokenPath: vault.tokenFilePath, isolated: false, env, platform });
    }
    if (!snap) throw new Error(`Stored credential snapshot missing for ${account.id}`);
    return fetcher({ agyBin, tokenRaw: snap.raw, installationId, isolated: true, env, platform });
  }

  function updateStoredPlan(vault, accountId, plan) {
    if (!accountId || !plan) return;
    try {
      vault.withVaultLock(() => {
        const reg = vault.loadRegistry();
        const entry = reg.accounts.find(item => item.id === accountId);
        if (entry && entry.plan !== plan) {
          entry.plan = plan;
          vault.saveRegistry(reg);
        }
      });
    } catch {}
  }

  function seedIsolatedLoginHome(tmpHome) {
    const tmpAgyDir = path.join(tmpHome, ".gemini", "antigravity-cli");
    const tmpCacheDir = path.join(tmpAgyDir, "cache");
    fs.mkdirSync(tmpCacheDir, { recursive: true, mode: 0o700 });

    // Seed non-secret UI preferences (theme, trustedWorkspaces) so agy skips first-run onboarding wizard.
    let seededSettings = {};
    try {
      const raw = fs.readFileSync(settingsPath(), "utf8").replace(/^\uFEFF/, "").trim();
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of ["altScreenMode", "colorScheme", "model", "trustedWorkspaces"]) {
          if (Object.hasOwn(parsed, key)) seededSettings[key] = parsed[key];
        }
      }
    } catch {}
    const trusted = Array.isArray(seededSettings.trustedWorkspaces) ? [...seededSettings.trustedWorkspaces] : [];
    const cwd = process.cwd();
    if (cwd && !trusted.includes(cwd)) trusted.push(cwd);
    seededSettings.trustedWorkspaces = trusted;
    fs.writeFileSync(path.join(tmpAgyDir, "settings.json"), `${JSON.stringify(seededSettings, null, 2)}\n`, { mode: 0o600 });

    // Seed onboarding / NUX completion markers so agy jumps straight to sign-in.
    const liveCacheDir = path.join(path.dirname(tokenFilePath()), "cache");
    let onboarding = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true };
    try {
      const existing = JSON.parse(fs.readFileSync(path.join(liveCacheDir, "onboarding.json"), "utf8"));
      if (existing && typeof existing === "object") onboarding = { ...onboarding, ...existing, onboardingComplete: true };
    } catch {}
    fs.writeFileSync(path.join(tmpCacheDir, "onboarding.json"), `${JSON.stringify(onboarding, null, 2)}\n`, { mode: 0o600 });
    try {
      const nuxPath = path.join(liveCacheDir, "nux_state.json");
      if (fs.existsSync(nuxPath)) {
        fs.copyFileSync(nuxPath, path.join(tmpCacheDir, "nux_state.json"));
      }
    } catch {}
  }

  function runLiveAgyLogin(bin, vault) {
    return new Promise((resolve, reject) => {
      const loginEnv = { ...env, AI_BATTERY_WRAPPED_CLI: "1" };
      const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(bin);
      const child = isWinCmd
        ? spawn("cmd.exe", ["/d", "/s", "/c", "call", bin], { env: loginEnv, stdio: "inherit" })
        : spawn(bin, [], { env: loginEnv, stdio: "inherit" });
      let autoClosed = false;
      let closeTimer = null;
      const poll = setInterval(() => {
        if (autoClosed) return;
        try {
          const live = vault.readLiveCredential();
          if (live.ok) {
            autoClosed = true;
            clearInterval(poll);
            closeTimer = setTimeout(() => {
              try { child.kill("SIGTERM"); } catch {}
            }, 800);
          }
        } catch {}
      }, 300);
      child.on("error", (error) => {
        clearInterval(poll);
        if (closeTimer) clearTimeout(closeTimer);
        reject(new Error(`Failed to launch agy for login: ${error.message}`));
      });
      child.on("exit", () => {
        clearInterval(poll);
        if (closeTimer) clearTimeout(closeTimer);
        resolve();
      });
    });
  }

  function runIsolatedAgyLogin(bin, tmpHome, tmpTokenPaths) {
    const candidates = Array.isArray(tmpTokenPaths) ? tmpTokenPaths : [tmpTokenPaths];
    return new Promise((resolve, reject) => {
      const loginEnv = {
        ...env,
        HOME: tmpHome,
        XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
        DBUS_SESSION_BUS_ADDRESS: "disabled:",
        XDG_RUNTIME_DIR: "",
        AI_BATTERY_WRAPPED_CLI: "1"
      };
      const child = spawn(bin, [], { env: loginEnv, stdio: "inherit" });
      let autoClosed = false;
      let closeTimer = null;
      const poll = setInterval(() => {
        if (autoClosed) return;
        for (const candidate of candidates) {
          if (!candidate || !fs.existsSync(candidate)) continue;
          try {
            const raw = fs.readFileSync(candidate);
            parseAgyCredential(raw);
            autoClosed = true;
            clearInterval(poll);
            closeTimer = setTimeout(() => {
              try { child.kill("SIGTERM"); } catch {}
            }, 800);
            return;
          } catch {}
        }
      }, 250);
      child.on("error", (error) => {
        clearInterval(poll);
        if (closeTimer) clearTimeout(closeTimer);
        reject(new Error(`Failed to launch agy for login: ${error.message}`));
      });
      child.on("exit", () => {
        clearInterval(poll);
        if (closeTimer) clearTimeout(closeTimer);
        resolve();
      });
    });
  }

  async function refreshAccountsAsync({ provider = "antigravity", query = "", force = true, agyBin = null, ttlMs = DEFAULT_QUOTA_CACHE_TTL_MS } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    const quotaStore = getQuotaStore();
    const registry = vault.loadRegistry();
    const quotaAll = quotaStore.readAll();
    const { rows, activeId } = buildRows(vault, registry, quotaAll);
    const targets = query
      ? [resolveQuery(rows, registry, query)]
      : rows.filter(row => row.stored);

    const now = nowFn();
    const liveCheck = vault.readLiveCredential();
    const liveMatchedId = liveCheck.ok ? (vault.matchAccount(registry, liveCheck.credential)?.id || "") : "";
    const results = new Array(targets.length);
    const concurrency = Math.min(4, Math.max(1, targets.length));
    let cursor = 0;

    async function worker() {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= targets.length) break;
        const row = targets[index];
        const usageKey = deriveAccountUsageKey(row);
        const existing = resolveAccountQuota(quotaAll, row.id, usageKey);
        const ageMs = existing?.updatedAt ? now - (Date.parse(existing.updatedAt) || 0) : Infinity;
        if (!force && existing && !existing.error && ageMs >= 0 && ageMs < ttlMs) {
          results[index] = { id: row.id, alias: row.alias, label: row.label, cached: true, ok: true };
          continue;
        }
        try {
          let fetched;
          if (quotaFetcher) {
            fetched = fetchAccountQuota(vault, row, { isActive: row.id === activeId, agyBin });
          } else {
            const snap = vault.hasSnapshot(row.id) ? vault.loadSnapshot(row.id) : null;
            let tokenRaw = snap?.raw || null;
            let usedFresherLive = false;
            if (row.id === activeId && liveCheck.ok && liveMatchedId === row.id) {
              const liveExp = liveCheck.credential.expiresAt ? Date.parse(liveCheck.credential.expiresAt) : 0;
              const snapExp = snap?.expiresAt ? Date.parse(snap.expiresAt) : 0;
              if (!snap || (!liveCheck.credential.expired && (snap.expired || liveExp > snapExp))) {
                tokenRaw = liveCheck.credential.raw;
                usedFresherLive = !snap || !liveCheck.credential.raw.equals(snap.raw);
              }
            }
            fetched = await fetchQuotaFastAsync({
              agyBin,
              tokenRaw,
              installationId: vault.readAccountInstallationId(row.id) || "",
              liveTokenPath: row.id === activeId ? vault.tokenFilePath : "",
              isolated: platform === "linux" && Boolean(tokenRaw),
              env,
              platform
            });
            if (usedFresherLive && !fetched.refreshedRaw) {
              fetched.refreshedRaw = tokenRaw;
            }
          }
          if (fetched.refreshedRaw) {
            try {
              vault.withVaultLock(() => { vault.saveSnapshot(row.id, fetched.refreshedRaw); });
            } catch {}
          }
          const plan = normalizePlanLabel(fetched.plan || existing?.plan || row.plan || "");
          const saved = quotaStore.put(row.id, { ...fetched, plan }, { usageKey });
          if (plan) updateStoredPlan(vault, row.id, plan);
          if (row.id === activeId && Array.isArray(fetched.quotas) && fetched.quotas.length) {
            syncCanonicalUsageForAccount(row.id, fetched.quotas, fetched.updatedAt, usageKey);
          }
          results[index] = { id: row.id, alias: row.alias, label: row.label, ok: true, plan, updatedAt: saved.updatedAt };
        } catch (error) {
          if (existing) {
            quotaStore.put(row.id, { ...existing, stale: true, error: error.message }, { usageKey });
          } else {
            quotaStore.put(row.id, { fiveHour: null, weekly: null, groups: [], quotas: [], plan: row.plan || "", updatedAt: new Date(now).toISOString(), stale: true, error: error.message }, { usageKey });
          }
          results[index] = { id: row.id, alias: row.alias, label: row.label, ok: false, error: error.message };
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return {
      provider: "antigravity",
      results,
      ...listAccounts({ provider: "antigravity", refresh: false })
    };
  }

  function moveAccount(query, targetPosition, { provider = "antigravity" } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    return vault.withVaultLock(() => {
      const registry = vault.loadRegistry();
      const quotaAll = getQuotaStore().readAll();
      const { rows } = buildRows(vault, registry, quotaAll);
      const target = resolveQuery(rows, registry, query);
      const currentIdx = registry.accounts.findIndex(item => item.id === target.id);
      if (currentIdx < 0) throw new Error(`Account not found: "${query}"`);
      const count = registry.accounts.length;
      let nextIdx = currentIdx;
      const dir = String(targetPosition ?? "").trim().toLowerCase();
      if (dir === "up" || dir === "left" || dir === "-1") {
        nextIdx = Math.max(0, currentIdx - 1);
      } else if (dir === "down" || dir === "right" || dir === "+1" || dir === "1" && targetPosition === "+1") {
        nextIdx = Math.min(count - 1, currentIdx + 1);
      } else if (/^\d+$/.test(dir)) {
        nextIdx = Math.max(0, Math.min(count - 1, Number.parseInt(dir, 10) - 1));
      } else {
        throw new Error(`Invalid move direction/position: "${targetPosition}" (use up, down, or 1..${count})`);
      }
      if (nextIdx !== currentIdx) {
        const [item] = registry.accounts.splice(currentIdx, 1);
        registry.accounts.splice(nextIdx, 0, item);
        vault.saveRegistry(registry);
      }
      return {
        ok: true,
        provider: "antigravity",
        id: target.id,
        from: currentIdx + 1,
        to: nextIdx + 1,
        changed: nextIdx !== currentIdx,
        ...listAccounts({ provider: "antigravity", refresh: false })
      };
    });
  }

  function refreshAccounts({ provider = "antigravity", query = "", force = true, agyBin = null, ttlMs = DEFAULT_QUOTA_CACHE_TTL_MS } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    const quotaStore = getQuotaStore();
    const registry = vault.loadRegistry();
    const quotaAll = quotaStore.readAll();
    const { rows, activeId } = buildRows(vault, registry, quotaAll);
    const targets = query
      ? [resolveQuery(rows, registry, query)]
      : rows.filter(row => row.stored);

    const results = [];
    const now = nowFn();
    for (const row of targets) {
      const usageKey = deriveAccountUsageKey(row);
      const existing = resolveAccountQuota(quotaAll, row.id, usageKey);
      const ageMs = existing?.updatedAt ? now - (Date.parse(existing.updatedAt) || 0) : Infinity;
      if (!force && existing && !existing.error && ageMs >= 0 && ageMs < ttlMs) {
        results.push({ id: row.id, alias: row.alias, label: row.label, cached: true, ok: true });
        continue;
      }
      try {
        const fetched = fetchAccountQuota(vault, row, { isActive: row.id === activeId, agyBin });
        const plan = normalizePlanLabel(fetched.plan || existing?.plan || row.plan || "");
        const saved = quotaStore.put(row.id, { ...fetched, plan }, { usageKey });
        if (plan) updateStoredPlan(vault, row.id, plan);
        if (row.id === activeId && Array.isArray(fetched.quotas) && fetched.quotas.length) {
          syncCanonicalUsageForAccount(row.id, fetched.quotas, fetched.updatedAt, usageKey);
        }
        results.push({ id: row.id, alias: row.alias, label: row.label, ok: true, plan, updatedAt: saved.updatedAt });
      } catch (error) {
        if (existing) {
          quotaStore.put(row.id, { ...existing, stale: true, error: error.message }, { usageKey });
        } else {
          quotaStore.put(row.id, { fiveHour: null, weekly: null, groups: [], quotas: [], plan: row.plan || "", updatedAt: new Date(now).toISOString(), stale: true, error: error.message }, { usageKey });
        }
        results.push({ id: row.id, alias: row.alias, label: row.label, ok: false, error: error.message });
      }
    }
    return {
      provider: "antigravity",
      results,
      ...listAccounts({ provider: "antigravity", refresh: false })
    };
  }

  function listAccounts({ provider = "antigravity", refresh = false, agyBin = null } = {}) {
    assertSupportedProvider(provider);
    if (refresh) {
      refreshAccounts({ provider, force: true, agyBin });
    }
    const vault = getVault();
    const quotaStore = getQuotaStore();
    const registry = vault.loadRegistry();
    const quotaAll = quotaStore.readAll();
    const { rows, activeId, live, liveUnsaved } = buildRows(vault, registry, quotaAll);
    return {
      provider: "antigravity",
      supported: true,
      activeId,
      previousId: registry.previous || "",
      liveSource: live.source,
      liveFound: live.ok,
      liveUnsaved,
      accounts: rows
    };
  }

  function getHudAccountsSummary({ provider = "antigravity", now = nowFn() } = {}) {
    const normalized = normalizeAccountProvider(provider);
    if (normalized !== "antigravity") {
      return { supported: false, activeId: "", activeAlias: "", activeLabel: "", items: [] };
    }
    try {
      const vault = getVault();
      const registry = vault.loadRegistry();
      if (!(registry.accounts || []).length) {
        // Avoid probing the OS keyring (spawning powershell.exe + csc.exe on Windows)
        // every 2 seconds when multi-account mode is not configured.
        return { supported: true, activeId: "", activeAlias: "", activeLabel: "", count: 0, items: [] };
      }
      const quotaStore = getQuotaStore();
      const quotaAll = quotaStore.readAll();
      const skipLiveProbe = Boolean(registry.active && (registry.accounts || []).length > 0);
      const { rows, activeId } = buildRows(vault, registry, quotaAll, { now, skipLiveProbe });
      const activeRow = rows.find(row => row.active) || null;
      return {
        supported: true,
        activeId,
        activeAlias: activeRow?.alias || "",
        activeLabel: activeRow?.compactLabel || "",
        count: rows.filter(row => row.stored).length,
        items: rows.map(row => ({
          id: row.id,
          number: row.number,
          alias: row.alias,
          email: row.email,
          label: row.label,
          compactLabel: row.compactLabel,
          plan: row.plan,
          active: row.active,
          stored: row.stored,
          recommended: row.recommended,
          fiveHour: row.fiveHour,
          weekly: row.weekly,
          limitGroup: row.limitGroup,
          stale: row.stale,
          updatedAt: row.updatedAt
        }))
      };
    } catch {
      return { supported: true, activeId: "", activeAlias: "", activeLabel: "", count: 0, items: [] };
    }
  }

  function syncCanonicalUsageForAccount(accountId, quotas, timestamp = new Date(nowFn()).toISOString(), usageKey = "") {
    const canonicalKey = usageKey || accountId;
    const sharedPath = canonicalUsagePath(canonicalKey);
    try {
      withFileLock(`${sharedPath}.lock`, () => {
        if (Array.isArray(quotas) && quotas.length) {
          writeJsonAtomic(sharedPath, {
            provider: "antigravity",
            version: 2,
            accountId: accountId || "",
            ...(usageKey ? { accountKey: usageKey } : {}),
            timestamp,
            model: "",
            quotas
          });
        } else {
          // Clear stale canonical record from previous account so UI shows waiting until fresh reading arrives.
          try { fs.rmSync(sharedPath, { force: true }); } catch {}
        }
      }, { timeoutMs: 1500 });
    } catch {}
    if (!Array.isArray(quotas) || !quotas.length) {
      if (accountId && accountId !== canonicalKey) {
        try { fs.rmSync(canonicalUsagePath(accountId), { force: true }); } catch {}
      }
    }
    // Also clear local statusline cache if it belonged to a different account.
    try {
      const localPath = localStatuslinePath();
      if (fs.existsSync(localPath)) {
        const local = JSON.parse(fs.readFileSync(localPath, "utf8"));
        const matchesKey = Boolean(usageKey && local?.accountKey && local.accountKey === usageKey);
        const matchesId = Boolean(accountId && local?.accountId && local.accountId === accountId);
        if (!matchesKey && !matchesId) {
          fs.rmSync(localPath, { force: true });
        }
      }
    } catch {}
  }

  function upsertCredentialIntoRegistry(vault, registry, credential, { alias = "", activate = false, claimLiveInstallId = false, preferredInstallId = "" } = {}) {
    const validAlias = validateAlias(alias);
    const nowIso = new Date(nowFn()).toISOString();
    const matched = vault.matchAccount(registry, credential);
    const targetId = matched?.id || credential.id;
    if (validAlias) {
      const conflict = registry.accounts.find(item =>
        item.id !== targetId && item.alias && item.alias.toLowerCase() === validAlias.toLowerCase()
      );
      if (conflict) {
        throw new Error(`Alias "${validAlias}" is already used by ${accountDisplayLabel(conflict)}`);
      }
    }

    vault.saveSnapshot(targetId, credential.raw);
    const existingIndex = registry.accounts.findIndex(item => item.id === targetId);
    const previousEntry = existingIndex >= 0 ? registry.accounts[existingIndex] : null;
    const entry = {
      id: targetId,
      email: credential.email || previousEntry?.email || "",
      sub: credential.sub || previousEntry?.sub || "",
      alias: validAlias || previousEntry?.alias || "",
      authMethod: credential.authMethod || previousEntry?.authMethod || "consumer",
      projectId: credential.projectId || previousEntry?.projectId || "",
      region: credential.region || previousEntry?.region || "",
      plan: credential.plan || previousEntry?.plan || "",
      fingerprint: credential.fingerprint || previousEntry?.fingerprint || "",
      addedAt: previousEntry?.addedAt || nowIso,
      lastUsedAt: activate ? nowIso : (previousEntry?.lastUsedAt || nowIso)
    };
    if (existingIndex >= 0) registry.accounts[existingIndex] = entry;
    else registry.accounts.push(entry);

    const installId = vault.ensureAccountInstallationId(registry, entry.id, {
      claimLiveIfUnowned: claimLiveInstallId,
      preferredInstallId
    });
    if (activate) {
      if (registry.active && registry.active !== entry.id) {
        registry.previous = registry.active;
      }
      registry.active = entry.id;
    }
    return { entry, installId, updated: existingIndex >= 0 };
  }

  function addCurrentAccount({ provider = "antigravity", alias = "", refresh = false, agyBin = null } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    const quotaStore = getQuotaStore();
    const added = vault.withVaultLock(() => {
      const live = vault.readLiveCredential();
      if (!live.ok) {
        const diag = typeof vault.keyring.diagnose === "function" ? vault.keyring.diagnose() : null;
        if (diag?.installHint) {
          throw new Error(`No active agy login found. Linux keyring access failed (${diag.error || "unavailable"}). Install secret-tool (${diag.installHint}) or run \`ai-battery acc add --login\`.`);
        }
        throw new Error("No active agy login found. Sign in with `agy` first or run `ai-battery acc add --login`.");
      }
      const registry = vault.loadRegistry();
      const { entry, installId, updated } = upsertCredentialIntoRegistry(vault, registry, live.credential, {
        alias,
        activate: true,
        claimLiveInstallId: true
      });
      vault.saveRegistry(registry);
      return { entry, installId, updated, source: live.source, credential: live.credential };
    });

    let detectedPlan = added.entry.plan || "";
    if (!detectedPlan && !quotaFetcher && added.credential?.doc?.token?.access_token) {
      try {
        detectedPlan = fetchPlanLabelSync({
          accessToken: added.credential.doc.token.access_token,
          authMethod: added.credential.authMethod,
          projectId: added.credential.projectId,
          homeDir: env.HOME || os.homedir(),
          env
        });
        if (detectedPlan) {
          added.entry.plan = detectedPlan;
          updateStoredPlan(vault, added.entry.id, detectedPlan);
        }
      } catch {}
    }

    const addedUsageKey = deriveAccountUsageKey(added.entry);
    if (refresh) {
      try {
        const fetched = fetchAccountQuota(vault, added.entry, { isActive: true, agyBin });
        const plan = fetched.plan || detectedPlan || "";
        quotaStore.put(added.entry.id, { ...fetched, plan }, { usageKey: addedUsageKey });
        if (plan) {
          added.entry.plan = plan;
          updateStoredPlan(vault, added.entry.id, plan);
        }
        if (Array.isArray(fetched.quotas) && fetched.quotas.length) {
          syncCanonicalUsageForAccount(added.entry.id, fetched.quotas, fetched.updatedAt, addedUsageKey);
        }
      } catch {}
    } else {
      // Seed from existing statusline cache if available and no account cache exists yet.
      const existingQuota = quotaStore.get(added.entry.id, addedUsageKey);
      if (!existingQuota) {
        try {
          const shared = JSON.parse(fs.readFileSync(canonicalUsagePath(), "utf8"));
          if (shared?.provider === "antigravity" && Array.isArray(shared.quotas) && shared.quotas.length) {
            quotaStore.put(added.entry.id, { ...summaryFromQuotas(shared.quotas, nowFn()), plan: detectedPlan }, { usageKey: addedUsageKey });
          }
        } catch {}
      } else if (detectedPlan && !existingQuota.plan) {
        quotaStore.put(added.entry.id, { ...existingQuota, plan: detectedPlan }, { usageKey: addedUsageKey });
      }
    }

    return {
      ok: true,
      provider: "antigravity",
      updated: added.updated,
      source: added.source,
      account: {
        ...added.entry,
        label: accountDisplayLabel(added.entry),
        compactLabel: accountCompactLabel(added.entry)
      }
    };
  }

  async function loginNewAccount({ provider = "antigravity", alias = "", activate = null, agyBin = null, refresh = true } = {}) {
    assertSupportedProvider(provider);
    const validAlias = validateAlias(alias);
    const bin = agyBin || findRealAgyBinary(env, platform);
    if (!bin) {
      throw new Error("agy CLI binary not found on PATH");
    }
    const vault = getVault();
    const quotaStore = getQuotaStore();

    // First snapshot the currently signed-in account so it is never lost.
    const currentLive = vault.readLiveCredential();
    // Preserve the currently active account by default when adding another account,
    // unless the caller explicitly passed activate=true or there was no live login yet.
    const shouldActivate = typeof activate === "boolean" ? activate : !currentLive.ok;
    if (currentLive.ok) {
      vault.withVaultLock(() => {
        const reg = vault.loadRegistry();
        if (!vault.matchAccount(reg, currentLive.credential)) {
          upsertCredentialIntoRegistry(vault, reg, currentLive.credential, { activate: true, claimLiveInstallId: true });
          vault.saveRegistry(reg);
        }
      });
    }

    let capturedRaw = null;
    let capturedInstallId = "";
    const useIsolatedLogin = platform === "linux" && !vault.keyring.available();
    if (useIsolatedLogin) {
      // On file-only Linux/WSL (no active OS keyring), run official agy in an isolated HOME seeded
      // with UI/onboarding state so theme/consent prompts are skipped while live credentials stay untouched.
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-agy-login-"));
      try {
        try { fs.chmodSync(tmpHome, 0o700); } catch {}
        seedIsolatedLoginHome(tmpHome);
        const tmpUnifiedTokenPath = path.join(tmpHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
        const tmpTokenPath = path.join(tmpHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
        await runIsolatedAgyLogin(bin, tmpHome, [tmpUnifiedTokenPath, tmpTokenPath]);
        const createdPath = fs.existsSync(tmpUnifiedTokenPath)
          ? tmpUnifiedTokenPath
          : (fs.existsSync(tmpTokenPath) ? tmpTokenPath : "");
        if (!createdPath) {
          throw new Error("Login did not complete (no credential file created). Live account was left untouched.");
        }
        capturedRaw = fs.readFileSync(createdPath);
        capturedInstallId = readInstallationId(path.join(tmpHome, ".gemini", "antigravity-cli", "installation_id")) || "";
      } finally {
        try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
      }
    } else {
      // On macOS/Windows and Linux desktops with an OS keyring, currentLive was already snapshotted above;
      // clear live slot without breaking D-Bus/browser opening, run official agy login with auto-close,
      // and restore prevRaw on error, cancel, or termination signal.
      const prevRaw = currentLive.ok ? currentLive.credential.raw : null;
      let restored = false;
      const restorePrevious = () => {
        if (restored || !prevRaw) return;
        restored = true;
        try { vault.writeLiveCredential(prevRaw, { backup: false }); } catch {}
      };
      const onAbortSignal = () => {
        restorePrevious();
        process.exit(130);
      };
      const del = vault.deleteLiveCredential({ backup: false });
      if (!del.ok && vault.readLiveCredential().ok) {
        restorePrevious();
        throw new Error(`Could not clear active agy login before sign-in: ${del.errors.join("; ")}`);
      }
      process.once("SIGINT", onAbortSignal);
      process.once("SIGTERM", onAbortSignal);
      process.once("SIGHUP", onAbortSignal);
      try {
        await runLiveAgyLogin(bin, vault);
        const nextLive = vault.readLiveCredential();
        if (!nextLive.ok) {
          throw new Error("Login did not complete; restored previous account.");
        }
        capturedRaw = nextLive.credential.raw;
      } catch (error) {
        restorePrevious();
        throw error;
      } finally {
        process.off("SIGINT", onAbortSignal);
        process.off("SIGTERM", onAbortSignal);
        process.off("SIGHUP", onAbortSignal);
      }
      if (!shouldActivate) {
        restorePrevious();
      }
    }

    const parsed = parseAgyCredential(capturedRaw);
    const saved = vault.withVaultLock(() => {
      const registry = vault.loadRegistry();
      const { entry, installId, updated } = upsertCredentialIntoRegistry(vault, registry, parsed, {
        alias: validAlias,
        activate: shouldActivate,
        claimLiveInstallId: false,
        preferredInstallId: capturedInstallId
      });
      if (shouldActivate) {
        vault.writeLiveCredential(parsed.raw, { backup: true });
        vault.applyInstallationId(installId);
        vault.syncSettingsForCredential(parsed);
      }
      vault.saveRegistry(registry);
      return { entry, installId, updated };
    });

    if (refresh) {
      try {
        const fetched = quotaFetcher
          ? fetchAccountQuota(vault, saved.entry, { isActive: shouldActivate, agyBin: bin })
          : await fetchQuotaFastAsync({
            agyBin: bin,
            tokenRaw: parsed.raw,
            installationId: saved.installId || "",
            liveTokenPath: shouldActivate ? vault.tokenFilePath : "",
            isolated: platform === "linux",
            env,
            platform
          });
        const savedUsageKey = deriveAccountUsageKey(saved.entry);
        const plan = fetched.plan || saved.entry.plan || "";
        quotaStore.put(saved.entry.id, { ...fetched, plan }, { usageKey: savedUsageKey });
        if (plan) {
          saved.entry.plan = plan;
          updateStoredPlan(vault, saved.entry.id, plan);
        }
        if (shouldActivate && Array.isArray(fetched.quotas) && fetched.quotas.length) {
          syncCanonicalUsageForAccount(saved.entry.id, fetched.quotas, fetched.updatedAt, savedUsageKey);
        }
      } catch {}
    }

    return {
      ok: true,
      provider: "antigravity",
      activated: shouldActivate,
      updated: saved.updated,
      account: {
        ...saved.entry,
        label: accountDisplayLabel(saved.entry),
        compactLabel: accountCompactLabel(saved.entry)
      }
    };
  }

  function switchAccount(query, {
    provider = "antigravity",
    reload = true,
    sessionId = "",
    allSessions = false,
    deferSessionId = "",
    conversationId = null,
    signalNow = true
  } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    const quotaStore = getQuotaStore();
    const ipc = getSessionIpc();

    const outcome = vault.withVaultLock(() => {
      const registry = vault.loadRegistry();
      const quotaAll = quotaStore.readAll();
      const { rows, live } = buildRows(vault, registry, quotaAll);
      const target = resolveQuery(rows, registry, query);

      if (!vault.hasSnapshot(target.id)) {
        throw new Error(`Stored credential snapshot missing for ${target.label}`);
      }
      const targetCred = vault.loadSnapshot(target.id);
      if (targetCred.expired && !targetCred.hasRefreshToken) {
        throw new Error(`Stored credential for ${target.label} is expired and has no refresh token`);
      }

      // Preserve current live token refresh updates & installation_id before swapping out.
      if (live.ok) {
        const outgoing = vault.matchAccount(registry, live.credential);
        if (outgoing) {
          vault.saveSnapshot(outgoing.id, live.credential.raw);
          vault.ensureAccountInstallationId(registry, outgoing.id, { claimLiveIfUnowned: true });
        }
      }

      const targetInstallId = vault.ensureAccountInstallationId(registry, target.id, { claimLiveIfUnowned: false });
      const writeReport = vault.writeLiveCredential(targetCred.raw, { backup: true });
      vault.applyInstallationId(targetInstallId);
      vault.syncSettingsForCredential(targetCred);

      const nowIso = new Date(nowFn()).toISOString();
      if (registry.active && registry.active !== target.id) {
        registry.previous = registry.active;
      }
      registry.active = target.id;
      const entry = registry.accounts.find(item => item.id === target.id);
      if (entry) entry.lastUsedAt = nowIso;
      vault.saveRegistry(registry);

      const targetUsageKey = deriveAccountUsageKey(target);
      const targetQuota = quotaStore.get(target.id, targetUsageKey);
      syncCanonicalUsageForAccount(target.id, targetQuota?.quotas || [], targetQuota?.updatedAt || nowIso, targetUsageKey);

      return {
        target,
        written: writeReport.written,
        warnings: writeReport.errors
      };
    });

    const reloadResult = reload
      ? ipc.triggerReload({
        sessionId,
        allSessions,
        deferSessionId,
        accountId: outcome.target.id,
        alias: outcome.target.alias || outcome.target.compactLabel,
        conversationId,
        signalNow
      })
      : { signaled: 0, sessions: [] };

    return {
      ok: true,
      provider: "antigravity",
      account: {
        id: outcome.target.id,
        shortId: outcome.target.shortId,
        alias: outcome.target.alias,
        email: outcome.target.email,
        label: outcome.target.label,
        compactLabel: outcome.target.compactLabel
      },
      written: outcome.written,
      warnings: outcome.warnings,
      reload: reloadResult
    };
  }

  function renameAccount(query, nextAlias, { provider = "antigravity" } = {}) {
    assertSupportedProvider(provider);
    const validAlias = validateAlias(nextAlias);
    const vault = getVault();
    return vault.withVaultLock(() => {
      const registry = vault.loadRegistry();
      const quotaAll = getQuotaStore().readAll();
      const { rows } = buildRows(vault, registry, quotaAll);
      const target = resolveQuery(rows, registry, query);
      if (validAlias) {
        const conflict = registry.accounts.find(item =>
          item.id !== target.id && item.alias && item.alias.toLowerCase() === validAlias.toLowerCase()
        );
        if (conflict) throw new Error(`Alias "${validAlias}" is already used by ${accountDisplayLabel(conflict)}`);
      }
      const entry = registry.accounts.find(item => item.id === target.id);
      const previousAlias = entry.alias || "";
      entry.alias = validAlias;
      vault.saveRegistry(registry);
      return {
        ok: true,
        provider: "antigravity",
        id: entry.id,
        previousAlias,
        alias: entry.alias,
        label: accountDisplayLabel(entry)
      };
    });
  }

  function removeAccount(query, { provider = "antigravity" } = {}) {
    assertSupportedProvider(provider);
    const vault = getVault();
    const quotaStore = getQuotaStore();
    let shouldPurgeEmpty = false;
    const result = vault.withVaultLock(() => {
      const registry = vault.loadRegistry();
      const quotaAll = quotaStore.readAll();
      const { rows } = buildRows(vault, registry, quotaAll);
      const target = resolveQuery(rows, registry, query);
      const targetUsageKey = deriveAccountUsageKey(target);
      vault.deleteSnapshot(target.id);
      vault.deleteBackupsForAccount(target);
      quotaStore.remove(target.id, { usageKey: targetUsageKey });
      for (const cacheKey of new Set([target.id, targetUsageKey].filter(Boolean))) {
        try { fs.rmSync(canonicalUsagePath(cacheKey), { force: true }); } catch {}
        try { fs.rmSync(`${canonicalUsagePath(cacheKey)}.lock`, { force: true }); } catch {}
      }
      registry.accounts = registry.accounts.filter(item => item.id !== target.id);
      if (registry.active === target.id) registry.active = "";
      if (registry.previous === target.id || registry.previous === registry.active) registry.previous = "";
      vault.saveRegistry(registry);
      if (!registry.accounts.length) {
        shouldPurgeEmpty = true;
      }
      return {
        ok: true,
        provider: "antigravity",
        removed: { id: target.id, alias: target.alias, email: target.email, label: target.label }
      };
    });
    if (shouldPurgeEmpty) {
      vault.purgeEmptyVault();
    }
    return result;
  }

  function windowsMatchReset(incomingWin, storedWin, toleranceSec = 90) {
    if (!incomingWin?.resetsAt || !storedWin?.resetsAt) return false;
    if (incomingWin.remainingPercent === 100 || storedWin.remainingPercent === 100) return false;
    const a = resetEpochSeconds(incomingWin.resetsAt);
    const b = resetEpochSeconds(storedWin.resetsAt);
    return a > 0 && b > 0 && Math.abs(a - b) <= toleranceSec;
  }

  function windowsConflictReset(incomingWin, storedWin, toleranceSec = 120) {
    if (!incomingWin?.resetsAt || !storedWin?.resetsAt) return false;
    if (incomingWin.remainingPercent === 100 || storedWin.remainingPercent === 100) return false;
    const a = resetEpochSeconds(incomingWin.resetsAt);
    const b = resetEpochSeconds(storedWin.resetsAt);
    if (!a || !b) return false;
    const nowSec = nowFn() / 1000;
    if (a <= nowSec || b <= nowSec) return false;
    return Math.abs(a - b) > toleranceSec;
  }

  function resolveStatuslineTargetAccountId(registry, quotaAll, activeId, summary, rawInput) {
    const accounts = registry.accounts || [];
    if (!accounts.length) return "";

    // 1. Prefer explicit email in raw statusLine input when present.
    const rawEmail = String(rawInput?.email || rawInput?.account?.email || rawInput?.user?.email || "").trim().toLowerCase();
    if (rawEmail) {
      const matchedByEmail = accounts.filter(item => item.email && item.email.toLowerCase() === rawEmail);
      if (matchedByEmail.length === 1) return matchedByEmail[0].id;
    }

    // 2. Match by draining weekly/5h reset timestamp across local registry accounts
    //    so an already-running agy session belonging to Account A never overwrites
    //    Account B's quota after a disk switch (and cross-OS duplicate keys never
    //    produce false ambiguity).
    const storedEntries = accounts
      .map(acc => {
        const entry = resolveAccountQuota(quotaAll, acc.id, deriveAccountUsageKey(acc));
        return [acc.id, entry ? resolveSummaryWindowsFromRecord(entry) : null];
      })
      .filter(([, entry]) => Boolean(entry));
    const weeklyMatches = storedEntries
      .filter(([, entry]) => windowsMatchReset(summary.weekly, entry?.weekly))
      .map(([id]) => id);
    const fiveHourMatches = storedEntries
      .filter(([, entry]) => windowsMatchReset(summary.fiveHour, entry?.fiveHour))
      .map(([id]) => id);
    if (weeklyMatches.length === 1 && fiveHourMatches.length === 1 && weeklyMatches[0] !== fiveHourMatches[0]) {
      return "";
    }
    if (weeklyMatches.length === 1) return weeklyMatches[0];
    if (fiveHourMatches.length === 1) return fiveHourMatches[0];

    // 3. Fallback to activeId only if it does not have a conflicting active reset window.
    if (activeId) {
      const activeAcc = accounts.find(item => item.id === activeId);
      const activeCached = resolveSummaryWindowsFromRecord(resolveAccountQuota(quotaAll, activeId, deriveAccountUsageKey(activeAcc)));
      if (windowsConflictReset(summary.weekly, activeCached?.weekly) || windowsConflictReset(summary.fiveHour, activeCached?.fiveHour)) {
        return "";
      }
      return activeId;
    }
    return "";
  }

  function recordActiveStatuslineQuota(normalizedSnapshot, rawInput = null) {
    if (!normalizedSnapshot || !Array.isArray(normalizedSnapshot.quotas) || !normalizedSnapshot.quotas.length) {
      return null;
    }
    try {
      const vault = getVault();
      const registry = vault.loadRegistry();
      if (!(registry.accounts || []).length) return null;
      const activeId = registry.active && registry.accounts.some(item => item.id === registry.active)
        ? registry.active
        : resolveActiveState(vault, registry).activeId;
      const quotaStore = getQuotaStore();
      const quotaAll = quotaStore.readAll();
      const summary = summaryFromQuotas(normalizedSnapshot.quotas, nowFn());
      const targetId = resolveStatuslineTargetAccountId(registry, quotaAll, activeId, summary, rawInput);
      if (!targetId) return null;
      const entry = registry.accounts.find(item => item.id === targetId);
      const usageKey = deriveAccountUsageKey(entry);
      const existing = resolveAccountQuota(quotaAll, targetId, usageKey);
      quotaStore.put(targetId, { ...summary, plan: normalizePlanLabel(existing?.plan || entry?.plan || "") }, { usageKey });
      return targetId;
    } catch {
      return null;
    }
  }

  function getActiveAccountContext() {
    try {
      const vault = getVault();
      const registry = vault.loadRegistry();
      if (!(registry.accounts || []).length) return { id: "", usageKey: "" };
      const activeId = registry.active && registry.accounts.some(item => item.id === registry.active)
        ? registry.active
        : (resolveActiveState(vault, registry).activeId || "");
      if (!activeId) return { id: "", usageKey: "" };
      const entry = registry.accounts.find(item => item.id === activeId);
      return { id: activeId, usageKey: deriveAccountUsageKey(entry) };
    } catch {
      return { id: "", usageKey: "" };
    }
  }

  function getActiveAccountId() {
    return getActiveAccountContext().id;
  }

  function diagnoseAccounts() {
    const vault = getVault();
    const ipc = getSessionIpc();
    return {
      antigravity: {
        ...vault.diagnose(),
        quotaCachePath: quotaCachePath(),
        liveWrappedSessions: ipc.listLiveSessions().length
      }
    };
  }

  function resetAccounts({ purgeVault = false, finalizeActiveLogin = false } = {}) {
    const removed = [];
    const vault = getVault();
    const root = vaultRoot();
    const hadVault = fs.existsSync(root);
    let accountCount = 0;
    let activeLoginRestored = false;
    let redundantTokenFileRemoved = false;

    if (hadVault) {
      try {
        const reg = vault.loadRegistry();
        accountCount = (reg.accounts || []).length;
        if (purgeVault && finalizeActiveLogin && accountCount > 0) {
          const live = vault.readLiveCredential();
          if (!live.ok) {
            const preferred = reg.accounts.find(item => item.id === reg.active) || reg.accounts[0];
            if (preferred && vault.hasSnapshot(preferred.id)) {
              const snap = vault.loadSnapshot(preferred.id);
              vault.writeLiveCredential(snap.raw, { backup: false });
              const installId = vault.readAccountInstallationId(preferred.id);
              if (installId) vault.applyInstallationId(installId);
              vault.syncSettingsForCredential(snap);
              activeLoginRestored = true;
            }
          }
          redundantTokenFileRemoved = vault.cleanupRedundantTokenFile();
        }
      } catch {}
    }

    const quotaPath = quotaCachePath();
    for (const file of [quotaPath, `${quotaPath}.lock`]) {
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed.push(file);
      }
    }
    const uDir = usageStateDir();
    if (fs.existsSync(uDir)) {
      try {
        for (const name of fs.readdirSync(uDir)) {
          if (/^antigravity-account-usage-[\w.-]+\.json(?:\.lock)?$/.test(name)) {
            const full = path.join(uDir, name);
            fs.rmSync(full, { force: true });
            removed.push(full);
          }
        }
      } catch {}
    }
    if (fs.existsSync(sessionsDir())) {
      fs.rmSync(sessionsDir(), { recursive: true, force: true });
      removed.push(sessionsDir());
    }
    let purged = false;
    if (purgeVault && hadVault) {
      fs.rmSync(root, { recursive: true, force: true });
      removed.push(root);
      purged = true;
      try {
        const parent = path.dirname(root);
        if (path.basename(parent) === "accounts" && fs.existsSync(parent) && !fs.readdirSync(parent).length) {
          fs.rmdirSync(parent);
          removed.push(parent);
        }
      } catch {}
    }
    const vaultPreserved = !purgeVault && hadVault && accountCount > 0;
    return {
      ok: true,
      changed: removed.length > 0 || activeLoginRestored || redundantTokenFileRemoved,
      removed,
      purged,
      vaultPreserved,
      accountCount,
      activeLoginRestored,
      redundantTokenFileRemoved
    };
  }

  return {
    listAccounts,
    getHudAccountsSummary,
    addCurrentAccount,
    loginNewAccount,
    switchAccount,
    refreshAccounts,
    refreshAccountsAsync,
    moveAccount,
    renameAccount,
    removeAccount,
    recordActiveStatuslineQuota,
    getActiveAccountId,
    getActiveAccountContext,
    diagnoseAccounts,
    resetAccounts,
    getSessionIpc,
    getVault,
    getQuotaStore
  };
}
