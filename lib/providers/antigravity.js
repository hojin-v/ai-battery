import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clamp, resetEpochSeconds } from "../core/limits.js";
import { publishNewest } from "../core/usage-store.js";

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

export function createAntigravityIntegration({ homePath, stateDir, usageStateDir = stateDir, readJson, readUserJsonObject, readConfig, writeConfig, writeJsonAtomic, samePath, shellArg, scriptDir, isProviderRunning }) {
  const settingsPath = () => homePath(".gemini", "antigravity-cli", "settings.json");
  const cachePath = () => path.join(stateDir(), "antigravity-statusline.json");
  const usageCachePath = () => path.join(usageStateDir(), "antigravity-account-usage.json");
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

  function capture(input) {
    const snapshot = normalizeAntigravityPayload(input);
    const receivedQuotas = snapshot.quotas.length > 0;
    const previous = readJson(cachePath());
    if (!snapshot.quotas.length && Array.isArray(previous?.quotas) && previous.quotas.length) Object.assign(snapshot, selectAntigravityLimits(previous.quotas, snapshot.model, Date.now()));
    const sorted = quotas => [...(quotas || [])].sort((a, b) => a.id.localeCompare(b.id));
    const family = model => /claude|opus|sonnet|haiku|gpt|codex|openai/i.test(typeof model === "string" ? model : model?.id || model?.display_name || "") ? "third-party" : "gemini";
    snapshot.quotaObservedAt = family(snapshot.model) === family(previous?.model) && isDeepStrictEqual(sorted(snapshot.quotas), sorted(previous?.quotas))
      ? previous?.quotaObservedAt || previous?.timestamp || snapshot.timestamp : snapshot.timestamp;
    // Deliberately exclude account email and transcript contents from the cache.
    writeJsonAtomic(cachePath(), snapshot);
    if (receivedQuotas) publishNewest(usageCachePath(), {
      provider: "antigravity", version: 1, timestamp: snapshot.quotaObservedAt,
      model: typeof snapshot.model === "string" ? snapshot.model : snapshot.model?.id || snapshot.model?.display_name || "",
      quotas: snapshot.quotas
    }, { read: readJson, write: writeJsonAtomic, timestamp: value => value?.timestamp });
    return snapshot;
  }

  function read(options = {}) {
    // Backfill old installations too, so the first WSL/HUD reader can see an
    // existing native Windows hook without waiting for another agent event.
    const records = [...new Set([cachePath(), path.join(usageStateDir(), "antigravity-statusline.json"), usageCachePath()])]
      .map(file => ({ file, value: readJson(file) }))
      .filter(({ value }) => value?.provider === "antigravity" && Array.isArray(value.quotas) && value.quotas.length)
      .sort((a, b) => Date.parse(b.value.quotaObservedAt || b.value.timestamp || "") - Date.parse(a.value.quotaObservedAt || a.value.timestamp || ""));
    const cached = records[0]?.value;
    const running = options.runningOverride ?? isProviderRunning("antigravity");
    if (cached?.provider !== "antigravity") return { provider: "antigravity", ok: false, running, error: "Waiting for Gemini statusLine payload", source: cachePath() };
    const limits = Array.isArray(cached.quotas) ? selectAntigravityLimits(cached.quotas, cached.model, Date.now()) : {};
    const timestamp = cached.quotaObservedAt || cached.timestamp;
    const snapshot = { ...cached, ...limits, timestamp, running, source: records[0].file, ageSeconds: Math.max(0, (Date.now() - Date.parse(timestamp)) / 1000) };
    return snapshot;
  }

  function diagnose() {
    const settings = readUserJsonObject(settingsPath(), "Gemini settings");
    const statusLine = settings.value?.statusLine;
    return { providerEnabled: readConfig().providers.antigravity !== false, settingsPath: settingsPath(),
      configured: Boolean(statusLine), managed: managed(statusLine), enabled: statusLine?.enabled !== false,
      cachePath: cachePath(), statuslineCache: readJson(cachePath())?.provider === "antigravity", error: settings.error || null };
  }
  const available = () => [cachePath(), usageCachePath(), path.join(usageStateDir(), "antigravity-statusline.json"), settingsPath()].some(file => fs.existsSync(file));
  return { install, uninstall, capture, read, diagnose, cachePath, usageCachePath, settingsPath, available };
}
