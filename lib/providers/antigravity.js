import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clamp, resetEpochSeconds } from "../core/limits.js";
import { withFileLock } from "../core/usage-store.js";

function sameStatusLine(left, right) {
  const normalize = value => value && typeof value === "object" && !Array.isArray(value)
    ? { type: "command", padding: 0, enabled: true, stack_with_default: false, ...value } : value;
  // agy omits default-valued fields when saving settings. These are the
  // documented defaults; commands, nondefaults and unknown fields stay exact.
  return isDeepStrictEqual(normalize(left), normalize(right));
}

function selectAntigravityLimits(quotas, model, now) {
  const modelName = typeof model === "string" ? model : model?.id || model?.display_name || "";
  const family = /claude|opus|sonnet|haiku|gpt|codex|openai/i.test(modelName)
    ? /^(?:3p)(?:[-_]|$)|claude|gpt|openai/i : /gemini/i;
  const normalized = quotas.map(quota => {
    const seconds = resetEpochSeconds(quota.resetsAt);
    const resetsAt = seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
    return { ...quota, resetsAt, resetPassed: resetsAt !== null && seconds <= now / 1000 };
  });
  const matching = normalized.filter(quota => family.test(quota.id));
  // Unrecognized bucket names can be used, but never borrow another model family's quota.
  const candidates = (matching.length ? matching : normalized.filter(quota => !/gemini|^3p(?:[-_]|$)|claude|gpt|openai/i.test(quota.id)))
    .filter(quota => typeof quota.remainingPercent === "number")
    .sort((a, b) => a.remainingPercent - b.remainingPercent || a.id.localeCompare(b.id));
  // Periods have fixed meanings in every renderer: primary is 5h, secondary is 7d.
  const primary = candidates.find(quota => quota.windowMinutes === 300)
    ?? candidates.find(quota => !quota.windowMinutes) ?? null;
  const secondary = candidates.find(quota => quota.windowMinutes === 10080 && !quota.resetPassed) ?? null;
  const reading = primary ?? secondary;
  const ok = Boolean(reading && !reading.resetPassed);
  return { quotas: normalized, primary, secondary, ok,
    percentRemaining: ok ? reading.remainingPercent : null,
    percentUsed: ok ? reading.usedPercent : null,
    error: ok ? null : reading?.resetPassed ? "Gemini quota reset; waiting for a fresh payload" : "Gemini quota percentage unavailable" };
}

// https://antigravity.google/docs/cli/statusline
// agy invokes a shell command, sends JSON on stdin, and accepts ANSI/multiline stdout.
export function normalizeAntigravityPayload(input, now = Date.now()) {
  const quotas = Object.entries(input.quota || {}).flatMap(([id, value]) => {
    if (!value || typeof value !== "object" || value.disabled === true) return [];
    const fraction = value.remaining_fraction;
    const remainingPercent = typeof fraction === "number" && Number.isFinite(fraction)
      ? clamp(Math.round(fraction * 100), 0, 100) : null;
    const resetTime = resetEpochSeconds(value.reset_time);
    const resetSeconds = resetTime > 0 ? resetTime
      : typeof value.reset_in_seconds === "number" && Number.isFinite(value.reset_in_seconds) && value.reset_in_seconds > 0
        ? Math.floor(now / 1000 + value.reset_in_seconds) : null;
    return [{ id, remainingPercent, remainingAmount: value.remaining_amount ?? null,
      usedPercent: remainingPercent === null ? null : 100 - remainingPercent,
      windowMinutes: /weekly|7d/i.test(id) ? 10080 : /5h|five.hour/i.test(id) ? 300 : null,
      resetsAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString(),
      resetPassed: resetSeconds !== null && resetSeconds <= now / 1000 }];
  });
  return {
    provider: "antigravity", sourceType: "statusline", timestamp: new Date(now).toISOString(),
    sessionId: input.session_id || input.conversation_id || null,
    model: typeof input.model === "object" && input.model ? { id: input.model.id, display_name: input.model.display_name, effort: input.model.effort } : input.model || "",
    workspace: input.workspace ? { current_dir: input.workspace.current_dir, project_dir: input.workspace.project_dir } : null,
    contextWindow: input.context_window ? {
      remainingPercentage: input.context_window.remaining_percentage,
      usedPercentage: input.context_window.used_percentage
    } : null,
    agentState: input.agent_state || null,
    ...selectAntigravityLimits(quotas, input.model, now)
  };
}

export function antigravityStatuslineCommand(scriptPath, flags, shellArg, platform = process.platform) {
  if (platform === "win32") {
    // agy's cmd /c invocation applies Windows argv escaping to the whole
    // command. Embedded path quotes then reach Node as literal quotes. Keep
    // the quoted script path out of the shell arguments and decode it inside
    // Node instead. The plain marker
    // preserves managed-hook detection and the normal CLI argv positions.
    const loader = `process.argv[1]=${JSON.stringify(scriptPath)};import(require('node:url').pathToFileURL(process.argv[1]).href).catch(error=>{console.error(error);process.exitCode=1});`;
    const encoded = Buffer.from(loader, "utf8").toString("base64");
    return ["node", "-e", `eval(Buffer.from('${encoded}','base64').toString())`, "ai-battery.js", "capture-antigravity", ...flags].join(" ");
  }
  return [shellArg(process.execPath), shellArg(scriptPath), "capture-antigravity", ...flags].join(" ");
}

export function createAntigravityIntegration({ homePath, stateDir, usageStateDir = stateDir, readJson, readUserJsonObject, readConfig, writeConfig, writeJsonAtomic, samePath, shellArg, scriptDir, isProviderRunning, providerVisible = provider => readConfig().providers?.[provider] !== false, getActiveAccountId = () => "", getActiveAccountContext = null, onQuotaCaptured = null }) {
  const settingsPath = () => homePath(".gemini", "antigravity-cli", "settings.json");
  const cachePath = () => path.join(stateDir(), "antigravity-statusline.json");
  const safeAccountSuffix = id => String(id || "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  const usageCachePath = (accountId = "") => {
    const safe = safeAccountSuffix(accountId);
    return path.join(usageStateDir(), safe ? `antigravity-account-usage-${safe}.json` : "antigravity-account-usage.json");
  };
  const liveAccountMarkerPath = () => path.join(usageStateDir(), "antigravity-live-account.json");
  const resolveActiveAccount = (override = null) => {
    if (override && (override.id || override.usageKey)) {
      const id = String(override.id || "");
      const usageKey = String(override.usageKey || "");
      return { id, usageKey, isMultiAccount: Boolean(id || usageKey) };
    }
    if (typeof getActiveAccountContext === "function") {
      try {
        const ctx = getActiveAccountContext();
        const id = String(ctx?.id || "");
        const usageKey = String(ctx?.usageKey || "");
        return { id, usageKey, isMultiAccount: Boolean(id || usageKey) };
      } catch {}
    }
    const id = String(getActiveAccountId?.() || "");
    return { id, usageKey: "", isMultiAccount: Boolean(id) };
  };
  const recordMatchesActive = (value, active) => {
    if (!active.isMultiAccount) return true;
    if (active.usageKey && value?.accountKey && value.accountKey === active.usageKey) return true;
    if (active.id && value?.accountId && value.accountId === active.id) return true;
    return false;
  };
  const backupKey = "antigravityStatusLineBackup";
  const managed = value => typeof value?.command === "string" && value.command.includes("ai-battery.js") && value.command.includes("capture-antigravity");

  function install(args = {}) {
    const target = settingsPath();
    const settings = readUserJsonObject(target, `Gemini settings at ${target}`);
    if (!settings.ok) return { ok: false, settingsPath: target, error: settings.error };
    const config = readConfig({ strict: true });
    const backup = config[backupKey];
    if (backup?.settingsPath && !samePath(backup.settingsPath, target)) {
      return { ok: false, settingsPath: target, error: `Gemini recovery record belongs to ${backup.settingsPath}; settings preserved` };
    }
    const existing = settings.value.statusLine;
    if (existing?.command && !managed(existing) && !args.force) {
      return { settingsPath: target, skipped: true, reason: "Existing Gemini statusLine preserved. Replace: ai-battery setup gemini --force" };
    }
    const flags = ["--muted", "--left-padding", "1"];
    if (args.header === false) flags.push("--no-header");
    if (args.usageRow === false) flags.push("--no-usage-row");
    if (args.usageRow === true) flags.push("--usage-row");
    const command = antigravityStatuslineCommand(path.join(scriptDir(), "ai-battery.js"), flags, shellArg);
    const next = { type: "command", command, padding: 0, enabled: true, stack_with_default: false };
    if (!backup) config[backupKey] = {
      settingsPath: target, settingsExisted: settings.exists, mode: settings.mode,
      hadStatusLine: Boolean(Object.hasOwn(settings.value, "statusLine") && !managed(existing)),
      statusLine: managed(existing) ? null : existing ?? null, managedStatusLines: []
    };
    const record = config[backupKey];
    record.managedStatusLines ??= [];
    if (!record.managedStatusLines.some(value => isDeepStrictEqual(value, next))) record.managedStatusLines.push(next);
    // Save recovery before changing the settings file.
    writeConfig(config);
    writeJsonAtomic(target, { ...settings.value, statusLine: next }, settings.mode ?? 0o600);
    return { ok: true, changed: !isDeepStrictEqual(existing, next), settingsPath: target, command: next.command, backedUp: !backup };
  }

  function uninstall() {
    const target = settingsPath();
    const settings = readUserJsonObject(target, `Gemini settings at ${target}`);
    if (!settings.ok) return { settingsPath: target, error: settings.error };
    const config = readConfig({ strict: true });
    const backup = config[backupKey];
    if (backup?.settingsPath && !samePath(backup.settingsPath, target)) return { settingsPath: target, retainedBackup: true, error: "Gemini recovery record belongs to a different HOME" };
    const existing = settings.value.statusLine;
    const restored = backup && (backup.hadStatusLine ? isDeepStrictEqual(existing, backup.statusLine) : !Object.hasOwn(settings.value, "statusLine"));
    if (restored) {
      config[backupKey] = null; writeConfig(config);
      return { settingsPath: target, changed: false, alreadyRestored: true };
    }
    const owned = backup ? backup.managedStatusLines.some(value => sameStatusLine(value, existing)) : managed(existing);
    if (!owned) return { settingsPath: target, changed: false, skipped: Boolean(backup), retainedBackup: Boolean(backup), reason: "Gemini settings changed; settings and recovery record preserved" };
    if (backup?.settingsExisted === false && Object.keys(settings.value).length === 1) fs.rmSync(target, { force: true });
    else {
      const next = { ...settings.value };
      if (backup?.hadStatusLine) next.statusLine = backup.statusLine;
      else delete next.statusLine;
      writeJsonAtomic(target, next, backup?.mode ?? settings.mode ?? 0o600);
    }
    config[backupKey] = null; writeConfig(config);
    return { settingsPath: target, changed: true, restored: Boolean(backup?.hadStatusLine || backup?.settingsExisted) };
  }

  function quotaFingerprint(quotas) {
    return [...(quotas || [])]
      .sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")))
      .map(q => {
        const resetSec = resetEpochSeconds(q.resetsAt);
        // Bucket resetsAt to 10s intervals so +/-1s reset_in_seconds jitter never looks like new quota data.
        const resetBucket = resetSec > 0 ? Math.round(resetSec / 10) : 0;
        return {
          id: q.id,
          remainingPercent: q.remainingPercent ?? null,
          remainingAmount: q.remainingAmount ?? null,
          windowMinutes: q.windowMinutes ?? null,
          resetBucket
        };
      });
  }

  function mergeCanonicalQuotas(existingQuotas, incomingQuotas) {
    const byId = new Map();
    for (const q of existingQuotas || []) {
      if (q?.id) byId.set(q.id, q);
    }
    for (const incoming of incomingQuotas || []) {
      if (!incoming?.id) continue;
      const prev = byId.get(incoming.id);
      if (!prev) {
        byId.set(incoming.id, incoming);
        continue;
      }
      const prevReset = resetEpochSeconds(prev.resetsAt);
      const nextReset = resetEpochSeconds(incoming.resetsAt);
      const nowSec = Date.now() / 1000;
      const prevExpired = prevReset > 0 && prevReset <= nowSec;
      const nextExpired = nextReset > 0 && nextReset <= nowSec;
      const prevUnused = prev.remainingPercent === 100;
      const nextUnused = incoming.remainingPercent === 100;
      if (prevExpired && !nextExpired) {
        byId.set(incoming.id, incoming);
      } else if (!prevExpired && nextExpired) {
        continue;
      } else if (prevReset > 0 && nextReset > 0) {
        if (Math.abs(nextReset - prevReset) > 60) {
          // An unused 100% bucket carries a rolling (now + window) reset timestamp
          // that is always later than an active draining window's fixed resetsAt.
          // Never let a rolling 100% clobber an unexpired draining bucket, and let
          // an actively draining bucket replace a rolling 100%.
          if (prevUnused && !nextUnused) {
            byId.set(incoming.id, incoming);
          } else if (!prevUnused && nextUnused) {
            continue;
          } else if (nextReset > prevReset) {
            byId.set(incoming.id, incoming);
          }
        } else if (typeof prev.remainingPercent === "number" && typeof incoming.remainingPercent === "number") {
          // Same bounded reset window: usage drains monotonically, so an idle stale pane
          // with a higher remainingPercent cannot clobber a fresher lower reading.
          if (incoming.remainingPercent <= prev.remainingPercent) {
            byId.set(incoming.id, incoming);
          }
        } else if (typeof incoming.remainingPercent === "number") {
          byId.set(incoming.id, incoming);
        }
      } else {
        // Without a bounded reset window on both sides, accept the incoming reading
        // so buckets without resetsAt never latch permanently at their lowest value.
        byId.set(incoming.id, incoming);
      }
    }
    return [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  function capture(input) {
    const snapshot = normalizeAntigravityPayload(input);
    const active = resolveActiveAccount();
    const activeAccountId = active.id;
    const activeUsageKey = active.usageKey;
    const canonicalKey = activeUsageKey || activeAccountId;
    const receivedQuotas = snapshot.quotas.length > 0;
    let capturedAccountId = activeAccountId;
    if (receivedQuotas && onQuotaCaptured) {
      try {
        const rawSnapshot = { ...snapshot, quotas: snapshot.quotas.map(q => ({ ...q })) };
        const resolved = onQuotaCaptured(rawSnapshot, input);
        if (activeAccountId) {
          capturedAccountId = resolved || "";
        }
      } catch {}
    }
    const foreignQuotaPayload = Boolean(receivedQuotas && activeAccountId && capturedAccountId !== activeAccountId);
    if (activeAccountId) snapshot.accountId = activeAccountId;
    if (activeUsageKey) snapshot.accountKey = activeUsageKey;
    const previousRaw = readJson(cachePath());
    const previous = previousRaw && recordMatchesActive(previousRaw, active) ? previousRaw : null;
    const sharedPath = usageCachePath(canonicalKey);
    const previousSharedCandidates = [...new Set([
      sharedPath,
      ...(activeAccountId && activeAccountId !== canonicalKey ? [usageCachePath(activeAccountId)] : [])
    ])];
    const previousShared = previousSharedCandidates
      .map(file => readJson(file))
      .filter(value => value?.provider === "antigravity" && recordMatchesActive(value, active))
      .sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0))[0] || null;
    if (foreignQuotaPayload) {
      const fallbackQuotas = Array.isArray(previousShared?.quotas) && previousShared.quotas.length
        ? previousShared.quotas
        : (Array.isArray(previous?.quotas) && previous.quotas.length ? previous.quotas : []);
      if (fallbackQuotas.length) {
        snapshot.quotas = fallbackQuotas;
        Object.assign(snapshot, selectAntigravityLimits(fallbackQuotas, snapshot.model, Date.now()));
      } else {
        snapshot.quotas = [];
        snapshot.primary = null;
        snapshot.secondary = null;
        snapshot.percentRemaining = null;
        snapshot.percentUsed = null;
        snapshot.ok = false;
      }
      snapshot.quotaObservedAt = previousShared?.timestamp || previous?.quotaObservedAt || previous?.timestamp || snapshot.timestamp;
      writeJsonAtomic(cachePath(), snapshot);
      return snapshot;
    }
    if (!snapshot.quotas.length) {
      const fallbackQuotas = Array.isArray(previous?.quotas) && previous.quotas.length
        ? previous.quotas
        : (Array.isArray(previousShared?.quotas) && previousShared.quotas.length ? previousShared.quotas : []);
      if (fallbackQuotas.length) {
        snapshot.quotas = fallbackQuotas;
        Object.assign(snapshot, selectAntigravityLimits(fallbackQuotas, snapshot.model, Date.now()));
      }
    }
    const family = model => /claude|opus|sonnet|haiku|gpt|codex|openai/i.test(typeof model === "string" ? model : model?.id || model?.display_name || "") ? "third-party" : "gemini";
    const incomingFp = quotaFingerprint(snapshot.quotas);
    const sameAsLocal = family(snapshot.model) === family(previous?.model) && isDeepStrictEqual(incomingFp, quotaFingerprint(previous?.quotas));
    const sameAsShared = family(snapshot.model) === family(previousShared?.model) && isDeepStrictEqual(incomingFp, quotaFingerprint(previousShared?.quotas));
    if (sameAsLocal) {
      snapshot.quotaObservedAt = previous?.quotaObservedAt || previous?.timestamp || snapshot.timestamp;
    } else if (sameAsShared) {
      snapshot.quotaObservedAt = previousShared?.timestamp || snapshot.timestamp;
    } else {
      snapshot.quotaObservedAt = snapshot.timestamp;
    }
    if (receivedQuotas) {
      const modelStr = typeof snapshot.model === "string" ? snapshot.model : snapshot.model?.id || snapshot.model?.display_name || "";
      try {
        withFileLock(`${sharedPath}.lock`, () => {
          const current = readJson(sharedPath);
          const sameAccount = recordMatchesActive(current, active);
          const mergedQuotas = sameAccount && current?.provider === "antigravity" && Array.isArray(current.quotas)
            ? mergeCanonicalQuotas(current.quotas, snapshot.quotas)
            : snapshot.quotas;
          const modelFamilyChanged = Boolean(modelStr && current?.model && family(modelStr) !== family(current.model));
          const changed = !current
            || !sameAccount
            || modelFamilyChanged
            || !isDeepStrictEqual(quotaFingerprint(mergedQuotas), quotaFingerprint(current.quotas));
          const prevTs = sameAccount ? (Date.parse(current?.timestamp || "") || 0) : 0;
          const nextTs = changed || !current?.timestamp
            ? Math.max(prevTs, Date.parse(snapshot.quotaObservedAt || snapshot.timestamp || "") || Date.now())
            : prevTs;
          const canonicalTs = new Date(nextTs).toISOString();
          if (changed || !current?.timestamp) {
            writeJsonAtomic(sharedPath, {
              provider: "antigravity",
              version: active.isMultiAccount ? 2 : 1,
              ...(activeAccountId ? { accountId: activeAccountId } : {}),
              ...(activeUsageKey ? { accountKey: activeUsageKey } : {}),
              timestamp: canonicalTs,
              model: modelStr || (sameAccount ? current?.model : "") || "",
              quotas: mergedQuotas
            });
          }
          // Keep the local snapshot aligned with canonical quotas so an idle pane
          // cannot retain stale higher quotas above the shared canonical record.
          if (!isDeepStrictEqual(quotaFingerprint(mergedQuotas), incomingFp)) {
            snapshot.quotas = mergedQuotas;
            Object.assign(snapshot, selectAntigravityLimits(mergedQuotas, snapshot.model, Date.now()));
            snapshot.quotaObservedAt = canonicalTs;
          }
        }, { timeoutMs: 1000 });
      } catch { /* Best-effort shared publish. */ }
    }
    // Deliberately exclude account email and transcript contents from the cache.
    writeJsonAtomic(cachePath(), snapshot);
    if (receivedQuotas && active.isMultiAccount) {
      try {
        writeJsonAtomic(liveAccountMarkerPath(), {
          version: 1,
          ...(activeAccountId ? { accountId: activeAccountId } : {}),
          ...(activeUsageKey ? { accountKey: activeUsageKey } : {}),
          updatedAt: snapshot.quotaObservedAt || snapshot.timestamp
        });
      } catch { /* Best-effort cross-OS live account pointer. */ }
    }
    return snapshot;
  }

  function readForAccount(active, options = {}) {
    const localRecordRaw = readJson(cachePath());
    const localRecord = localRecordRaw && recordMatchesActive(localRecordRaw, active) ? localRecordRaw : null;
    const candidateFiles = active.isMultiAccount
      ? [...new Set([
          cachePath(),
          ...(active.usageKey ? [usageCachePath(active.usageKey)] : []),
          ...(active.id ? [usageCachePath(active.id)] : [])
        ])]
      : [...new Set([cachePath(), path.join(usageStateDir(), "antigravity-statusline.json"), usageCachePath()])];
    const records = candidateFiles
      .map(file => ({ file, value: readJson(file) }))
      .filter(({ value }) =>
        value?.provider === "antigravity"
        && Array.isArray(value.quotas)
        && value.quotas.length
        && recordMatchesActive(value, active)
      )
      .sort((a, b) => (Date.parse(b.value.quotaObservedAt || b.value.timestamp || "") || 0) - (Date.parse(a.value.quotaObservedAt || a.value.timestamp || "") || 0));
    const cached = records[0]?.value;
    const localAgeMs = localRecordRaw?.timestamp ? Date.now() - (Date.parse(localRecordRaw.timestamp) || 0) : Infinity;
    const recentStatuslineActive = Number.isFinite(localAgeMs) && localAgeMs >= 0 && localAgeMs <= 20000 && localRecordRaw?.agentState !== "exited";
    const running = typeof options.runningOverride === "boolean"
      ? options.runningOverride
      : (isProviderRunning("antigravity", options.processOptions) || recentStatuslineActive);
    if (cached?.provider !== "antigravity") return { provider: "antigravity", ok: false, running, error: "Waiting for Gemini statusLine payload", source: cachePath() };
    const preferredModel = localRecord?.model && localAgeMs <= 15 * 60 * 1000 ? localRecord.model : cached.model;
    const limits = Array.isArray(cached.quotas) ? selectAntigravityLimits(cached.quotas, preferredModel, Date.now()) : {};
    const timestamp = cached.quotaObservedAt || cached.timestamp;
    const snapshot = { ...cached, ...limits, model: preferredModel, timestamp, running, source: records[0].file, ageSeconds: Math.max(0, (Date.now() - (Date.parse(timestamp) || Date.now())) / 1000) };
    return snapshot;
  }

  function read(options = {}) {
    // Backfill old installations too, so the first WSL/HUD reader can see an
    // existing native Windows hook without waiting for another agent event.
    // When multi-account mode is active, strictly scope reads to the active
    // account (matching either cross-OS accountKey or local accountId) so an
    // untagged legacy or other-account statusLine never bleeds into the UI.
    const active = resolveActiveAccount(options.accountOverride || null);
    const primary = readForAccount(active, options);
    if (options.accountOverride || !options.allowLiveFallback) {
      return primary;
    }
    const marker = readJson(liveAccountMarkerPath());
    const liveKey = String(marker?.accountKey || "");
    const liveId = String(marker?.accountId || "");
    if (!liveKey && !liveId) return primary;
    if ((liveKey && liveKey === active.usageKey) || (liveId && liveId === active.id)) return primary;
    const markerUpdatedMs = Date.parse(marker?.updatedAt || "");
    const markerFresh = Number.isFinite(markerUpdatedMs) && (Date.now() - markerUpdatedMs) >= -5000 && (Date.now() - markerUpdatedMs) <= 20000;
    const primaryTsMs = Date.parse(primary?.timestamp || "");
    const primaryLocallyActive = Boolean(primary.ok && Number.isFinite(primaryTsMs) && (Date.now() - primaryTsMs) <= 20000 && primary.running);
    const shouldTryLive = !primary.ok || (Boolean(options.preferRecentLiveFallback) && markerFresh && !primaryLocallyActive && (!Number.isFinite(primaryTsMs) || markerUpdatedMs > primaryTsMs));
    if (!shouldTryLive) return primary;
    const fallback = readForAccount({ id: liveId, usageKey: liveKey, isMultiAccount: true }, options);
    if (!fallback.ok) return primary;
    return markerFresh ? { ...fallback, running: true } : fallback;
  }

  function diagnose() {
    const settings = readUserJsonObject(settingsPath(), "Gemini settings");
    const statusLine = settings.value?.statusLine;
    return { providerEnabled: providerVisible("antigravity"), settingsPath: settingsPath(),
      configured: Boolean(statusLine), managed: managed(statusLine), enabled: statusLine?.enabled !== false,
      cachePath: cachePath(), statuslineCache: readJson(cachePath())?.provider === "antigravity", error: settings.error || null };
  }
  const available = () => {
    const active = resolveActiveAccount();
    return [...new Set([
      cachePath(),
      ...(active.usageKey ? [usageCachePath(active.usageKey)] : []),
      ...(active.id ? [usageCachePath(active.id)] : []),
      usageCachePath(),
      path.join(usageStateDir(), "antigravity-statusline.json"),
      settingsPath()
    ])].some(file => fs.existsSync(file));
  };
  return { install, uninstall, capture, read, diagnose, cachePath, usageCachePath, settingsPath, available };
}
