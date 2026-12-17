import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { editDisplayConfig } from "../lib/core/config-editor.js";
import { defaultDisplayConfig, isDisplayConfig, normalizeSplitBarMode } from "../lib/core/display-config.js";
import { publishNewest, withFileLock } from "../lib/core/usage-store.js";
import { createProcessScanner } from "../lib/platforms/process-scanner.js";
import { createAntigravityIntegration, normalizeAntigravityPayload } from "../lib/providers/antigravity.js";

const cli = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-usage-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, "shared");
  const run = (side, args, input) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8", input: input ? JSON.stringify(input) : undefined, timeout: 12000,
      env: { ...process.env, HOME: path.join(root, side, "home"), USERPROFILE: path.join(root, side, "home"),
        CODEX_HOME: path.join(root, "codex"), AI_BATTERY_STATE_DIR: path.join(root, side, "state"),
        AI_BATTERY_SHARED_USAGE_STATE_DIR: shared, AI_BATTERY_NO_UPDATE_CHECK: "1", AI_BATTERY_SCAN_CACHE_SECONDS: "60",
        AI_BATTERY_TMUX: "row", AI_BATTERY_TMUX_STATUS: "", TMUX: "", AI_BATTERY_COLUMNS: "200", AI_BATTERY_EXTERNAL_BAR: "" }
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const payload = fraction => ({ product: "antigravity", model: { id: "gemini-pro" },
    session_id: "private-session", email: "private@example.com", workspace: { current_dir: root },
    context_window: { remaining_percentage: 83 },
    quota: { "gemini-5h": { remaining_fraction: fraction, reset_time: "2099-01-01T09:34:00Z" } } });
  const read = (side, provider) => JSON.parse(run(side, ["--provider", provider, "--active-provider", provider, "--json"])).results[0];
  return { root, shared, run, payload, read };
}

test("Gemini Windows/WSL readers share quota; repeated old hooks cannot republish unchanged stale usage", t => {
  const f = fixture(t);
  f.run("windows", ["capture-antigravity", "--silent"], f.payload(.91));
  f.run("wsl", ["capture-antigravity", "--silent"], f.payload(.67));
  assert.equal(f.read("windows", "gemini").percentRemaining, 67);
  assert.equal(f.read("wsl", "gemini").percentRemaining, 67);
  f.run("windows", ["capture-antigravity", "--silent"], f.payload(.91));
  assert.equal(f.read("windows", "gemini").percentRemaining, 67);
  assert.equal(f.read("wsl", "gemini").percentRemaining, 67);
  const shared = fs.readFileSync(path.join(f.shared, "antigravity-account-usage.json"), "utf8");
  assert.doesNotMatch(shared, /private|workspace|session|email|context|transcript/i);
});

test("WSL can read existing native Gemini data before another hook runs", t => {
  const f = fixture(t);
  fs.mkdirSync(f.shared, { recursive: true });
  fs.writeFileSync(path.join(f.shared, "antigravity-statusline.json"), JSON.stringify(normalizeAntigravityPayload(f.payload(.82))));
  assert.equal(f.read("wsl", "gemini").percentRemaining, 82);
});

test("a first hook without quota cannot mask the shared account reading", t => {
  const f = fixture(t);
  f.run("windows", ["capture-antigravity", "--silent"], f.payload(.67));
  f.run("new-pane", ["capture-antigravity", "--silent"], { model: "gemini-pro" });
  assert.equal(f.read("new-pane", "gemini").percentRemaining, 67);
  assert.equal(f.read("windows", "gemini").percentRemaining, 67);
});

test("Codex selects usage event time, not a recently touched older session; all capture paths agree", t => {
  const f = fixture(t);
  const sessions = path.join(f.root, "codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const event = (used, timestamp) => JSON.stringify({ timestamp, payload: { rate_limits: {
    limit_id: "codex", primary: { used_percent: used, window_minutes: 300, resets_at: 4102444800 }
  } } }) + "\n";
  const old = path.join(sessions, "old.jsonl");
  const fresh = path.join(sessions, "fresh.jsonl");
  fs.writeFileSync(old, event(20, new Date(Date.now() - 10000).toISOString()));
  fs.writeFileSync(fresh, event(37, new Date().toISOString()));
  fs.utimesSync(old, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  assert.equal(f.read("windows", "codex").percentRemaining, 63);
  const check = () => {
    for (const command of ["capture-claude", "capture-antigravity"]) {
      const text = f.run("windows", [command, "--provider", "codex", "--no-header", "--muted"], f.payload(.8));
      assert.match(text, /Codex.*63%/);
    }
  };
  check();
  fs.appendFileSync(fresh, event(99, new Date().toISOString()));
  for (const command of ["capture-claude", "capture-antigravity"]) {
    const text = f.run("windows", [command, "--provider", "codex", "--no-header", "--muted"], f.payload(.8));
    assert.match(text, /Codex.*1%/);
  }
  assert.equal(f.read("wsl", "codex").percentRemaining, 1);
});

test("reset-passed Codex 5h window restores to 100 percent like Claude while keeping active 7d usage", t => {
  const f = fixture(t);
  const sessions = path.join(f.root, "codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const activeWeekReset = Math.floor(Date.now() / 1000) + 3 * 86400;
  fs.writeFileSync(path.join(sessions, "expired.jsonl"), JSON.stringify({ timestamp: new Date(Date.now() - 20000).toISOString(),
    payload: { rate_limits: {
      primary: { used_percent: 30, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) - 1 },
      secondary: { used_percent: 57, window_minutes: 10080, resets_at: activeWeekReset }
    } } }) + "\n");
  const value = f.read("windows", "codex");
  assert.equal(value.ok, true);
  assert.equal(value.percentRemaining, 100);
  assert.equal(value.primary.remainingPercent, 100);
  assert.equal(value.primary.resetPassed, true);
  assert.equal(value.secondary.remainingPercent, 43);
  assert.equal(value.secondary.resetPassed, false);
});

test("withFileLock serializes access, breaks stale locks, propagates errors and times out with EBUSY", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, "nested", "state.json.lock");

  const value = withFileLock(lock, () => {
    assert.equal(fs.existsSync(lock), true);
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(fs.existsSync(lock), false);

  assert.throws(() => withFileLock(lock, () => {
    throw new Error("callback-boom");
  }), /callback-boom/);
  assert.equal(fs.existsSync(lock), false);

  fs.writeFileSync(lock, "other-owner");
  assert.throws(
    () => withFileLock(lock, () => "never", { timeoutMs: 25, staleMs: 60000, retryMs: 5 }),
    error => error?.code === "EBUSY"
  );
  assert.equal(fs.readFileSync(lock, "utf8"), "other-owner");

  const staleTime = new Date(Date.now() - 20000);
  fs.utimesSync(lock, staleTime, staleTime);
  assert.equal(withFileLock(lock, () => "recovered", { timeoutMs: 100, staleMs: 5000, retryMs: 5 }), "recovered");
  assert.equal(fs.existsSync(lock), false);

  const kept = withFileLock(lock, () => {
    fs.writeFileSync(lock, "newer-owner");
    return "done";
  });
  assert.equal(kept, "done");
  assert.equal(fs.readFileSync(lock, "utf8"), "newer-owner");
});

test("publishNewest rejects invalid timestamps before taking a lock", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-publish-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "usage.json");
  let writes = 0;
  const read = target => { try { return JSON.parse(fs.readFileSync(target, "utf8")); } catch { return null; } };
  const write = (target, value) => { writes += 1; fs.writeFileSync(target, JSON.stringify(value)); };

  const invalid = publishNewest(file, { timestamp: "not-a-date", pct: 10 }, { read, write, timestamp: v => v?.timestamp });
  assert.deepEqual(invalid, { value: null, changed: false });
  assert.equal(writes, 0);
  assert.equal(fs.existsSync(`${file}.lock`), false);

  const first = publishNewest(file, { timestamp: "2026-07-13T02:00:00.000Z", pct: 50 }, { read, write, timestamp: v => v?.timestamp });
  assert.equal(first.changed, true);
  assert.equal(writes, 1);

  const stale = publishNewest(file, { timestamp: "2026-07-13T01:00:00.000Z", pct: 90 }, { read, write, timestamp: v => v?.timestamp });
  assert.equal(stale.changed, false);
  assert.equal(stale.value.pct, 50);
  assert.equal(writes, 1);
});

test("isDisplayConfig validates owned display-config objects and rejects foreign JSON", () => {
  const defaults = defaultDisplayConfig();
  assert.equal(defaults.splitBar, "auto");
  assert.equal(isDisplayConfig(defaults), true);
  assert.equal(isDisplayConfig({ version: 1, providers: { codex: false } }), true);
  assert.equal(isDisplayConfig({ version: 1, providerOrder: ["claude", "codex", "antigravity"] }), true);
  assert.equal(isDisplayConfig({ version: 1, splitBar: "manual" }), true);
  assert.equal(isDisplayConfig(null), false);
  assert.equal(isDisplayConfig([]), false);
  assert.equal(isDisplayConfig({ version: 1 }), false);
  assert.equal(isDisplayConfig({ version: 2, providers: {} }), false);
  assert.equal(isDisplayConfig({ mySetting: "keep" }), false);

  assert.equal(normalizeSplitBarMode("on"), "auto");
  assert.equal(normalizeSplitBarMode("AUTO"), "auto");
  assert.equal(normalizeSplitBarMode("manual"), "manual");
  assert.equal(normalizeSplitBarMode("off"), "off");
  assert.equal(normalizeSplitBarMode("invalid", "manual"), "manual");
  assert.equal(normalizeSplitBarMode(null), "auto");
});

test("split mode syncs via shared display-config without leaking recovery data or clobbering providers", t => {
  const f = fixture(t);
  f.run("windows", ["config", "--provider-order", "gemini,codex,claude", "--json"]);
  f.run("wsl", ["off", "claude", "--json"]);
  f.run("wsl", ["split", "manual", "--json"]);

  const winStatus = JSON.parse(f.run("windows", ["split", "status", "--json"]));
  assert.equal(winStatus.mode, "manual");
  assert.equal(winStatus.configuredMode, "manual");

  const displayFile = path.join(f.shared, "display-config.json");
  const saved = JSON.parse(fs.readFileSync(displayFile, "utf8"));
  assert.deepEqual(saved.providerOrder, ["antigravity", "codex", "claude"]);
  assert.equal(saved.providers.claude, false);
  assert.equal(saved.splitBar, "manual");
  assert.equal(saved.codexWrapper, undefined);

  // Invalid splitBar value aborts strict writes and leaves file untouched.
  fs.writeFileSync(displayFile, JSON.stringify({ ...saved, splitBar: "bogus" }));
  const bad = spawnSync(process.execPath, [cli, "split", "on"], {
    encoding: "utf8",
    timeout: 10000,
    env: {
      ...process.env,
      HOME: path.join(f.root, "wsl", "home"),
      USERPROFILE: path.join(f.root, "wsl", "home"),
      AI_BATTERY_STATE_DIR: path.join(f.root, "wsl", "state"),
      AI_BATTERY_SHARED_USAGE_STATE_DIR: f.shared
    }
  });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(fs.readFileSync(displayFile, "utf8")).splitBar, "bogus");
});

test("implausible 2099 resets_at in shared claude-statusline.json cannot lock out real Claude readings", t => {
  const f = fixture(t);
  fs.mkdirSync(f.shared, { recursive: true });
  const poisonedPath = path.join(f.shared, "claude-statusline.json");
  fs.writeFileSync(poisonedPath, JSON.stringify({
    version: 1,
    provider: "claude",
    sourceType: "statusline",
    capturedAt: new Date().toISOString(),
    sessionId: "e2e-poisoned",
    rateLimits: {
      fiveHour: { used_percentage: 12, resets_at: 4070908800, window_minutes: 300 },
      sevenDay: { used_percentage: 24, resets_at: 4071168000, window_minutes: 10080 }
    }
  }));
  const realReset5h = Math.floor(Date.now() / 1000) + 7200;
  const realReset7d = Math.floor(Date.now() / 1000) + 345600;
  const payload = JSON.stringify({
    session_id: "real-claude-1",
    model: { display_name: "Claude Sonnet 4.6" },
    workspace: { current_dir: f.root },
    rate_limits: {
      five_hour: { used_percentage: 35, resets_at: realReset5h },
      seven_day: { used_percentage: 50, resets_at: realReset7d }
    }
  });
  const res = spawnSync(process.execPath, [cli, "capture-claude", "--silent"], {
    input: payload,
    encoding: "utf8",
    timeout: 10000,
    env: {
      ...process.env,
      HOME: path.join(f.root, "wsl", "home"),
      USERPROFILE: path.join(f.root, "wsl", "home"),
      AI_BATTERY_STATE_DIR: path.join(f.root, "wsl", "state"),
      AI_BATTERY_SHARED_USAGE_STATE_DIR: f.shared
    }
  });
  assert.equal(res.status, 0, res.stderr);
  const updated = JSON.parse(fs.readFileSync(poisonedPath, "utf8"));
  assert.equal(updated.rateLimits.fiveHour.used_percentage, 35);
  assert.equal(updated.rateLimits.fiveHour.resets_at, realReset5h);
  assert.equal(updated.rateLimits.sevenDay.used_percentage, 50);
  assert.equal(updated.rateLimits.sevenDay.resets_at, realReset7d);
});

test("editDisplayConfig reports orderChanged only when provider order actually changes", async () => {
  const runEditor = async (keys) => {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = value => { input.isRaw = value; };
    const output = new PassThrough();
    Object.assign(output, { columns: 80, rows: 24 });
    const pending = editDisplayConfig({ providers: { codex: true, claude: true, antigravity: true } }, { input, output, language: "en", color: false });
    for (const [text, key] of keys) input.emit("keypress", text, key);
    return pending;
  };

  const toggledOnly = await runEditor([[" ", { name: "space" }], ["", { name: "return" }]]);
  assert.equal(toggledOnly.orderChanged, false);
  assert.deepEqual(toggledOnly.providerChanges, { codex: false });

  const reordered = await runEditor([["", { name: "right" }], ["", { name: "return" }]]);
  assert.equal(reordered.orderChanged, true);
  assert.deepEqual(reordered.providerOrder, ["claude", "codex", "antigravity"]);
});

test("antigravity diagnose honors providerVisible override and read tolerates missing timestamps", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-agy-unit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localState = path.join(root, "local");
  const sharedState = path.join(root, "shared");
  fs.mkdirSync(localState, { recursive: true });
  fs.mkdirSync(sharedState, { recursive: true });
  const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  fs.writeFileSync(path.join(localState, "antigravity-statusline.json"), JSON.stringify({
    provider: "antigravity", timestamp: null, model: "gemini-pro",
    quotas: [{ id: "gemini-5h", remainingPercent: 12, usedPercent: 88, windowMinutes: 300, resetsAt: "2099-01-01T00:00:00Z" }]
  }));
  fs.writeFileSync(path.join(sharedState, "antigravity-account-usage.json"), JSON.stringify({
    provider: "antigravity", version: 1, timestamp: "2026-07-13T05:00:00.000Z", model: "gemini-pro",
    quotas: [{ id: "gemini-5h", remainingPercent: 77, usedPercent: 23, windowMinutes: 300, resetsAt: "2099-01-01T00:00:00Z" }]
  }));

  const agy = createAntigravityIntegration({
    homePath: (...parts) => path.join(root, ...parts),
    stateDir: () => localState,
    usageStateDir: () => sharedState,
    readJson,
    readUserJsonObject: () => ({ ok: true, exists: false, value: {} }),
    readConfig: () => ({ providers: { antigravity: true } }),
    writeConfig: () => {},
    writeJsonAtomic: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    samePath: (a, b) => a === b,
    shellArg: v => v,
    scriptDir: () => root,
    isProviderRunning: () => false,
    providerVisible: () => false
  });
  assert.equal(agy.diagnose().providerEnabled, false);
  assert.equal(agy.read({ runningOverride: false }).percentRemaining, 77);
});

test("process-scanner handles Linux ? no-TTY, UTF-16LE BOM output, and WSL null Windows cache retention", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-proc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = path.join(root, "wsl-windows-processes-scan-cache.json");
  const priorWindows = [{ cmdline: "C:\\Tools\\codex.exe", hasTty: true, source: "windows" }];
  fs.writeFileSync(cachePath, JSON.stringify({ version: 2, capturedAt: new Date(Date.now() - 10_000).toISOString(), value: priorWindows }));
  let writeCount = 0;

  const scanner = createProcessScanner({
    execFileSync: () => { throw new Error("powershell timeout"); },
    isWsl: () => true,
    readJson: file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } },
    readScanCache: () => null,
    scanCachePath: () => cachePath,
    scanCacheSeconds: () => 3,
    writeScanCache: () => { writeCount += 1; }
  });

  const parsed = scanner.parseTtyProcessListOutput("?        /usr/bin/claude\n??       /usr/bin/codex\n-        /usr/bin/agy\npts/0    /usr/bin/codex\n", "wsl");
  assert.deepEqual(parsed.map(p => [p.cmdline, p.hasTty]), [
    ["/usr/bin/claude", false],
    ["/usr/bin/codex", false],
    ["/usr/bin/agy", false],
    ["/usr/bin/codex", true]
  ]);
  assert.equal(scanner.providerRunningInProcesses("claude", parsed, "win32"), false);
  assert.equal(scanner.providerRunningInProcesses("codex", parsed, "win32"), true);

  const bomUtf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Ubuntu-24.04\r\n우분투\r\n", "utf16le")]);
  assert.equal(scanner.decodeCommandOutput(bomUtf16), "Ubuntu-24.04\r\n우분투\r\n");
  assert.equal(scanner.decodeCommandOutput(Buffer.from("Ubuntu\r\n", "utf16le")), "Ubuntu\r\n");
  assert.equal(scanner.decodeCommandOutput(Buffer.from("? /sbin/init\n", "utf8")), "? /sbin/init\n");

  if (process.platform === "linux") {
    const commands = scanner.scanProcessCommands();
    assert.equal(writeCount, 0);
    assert.ok(commands.some(proc => proc.cmdline === "C:\\Tools\\codex.exe"));
  }
});

test("rolling 100% unused buckets never clobber unexpired draining Gemini or Claude quotas, while real resets still win", t => {
  const f = fixture(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const rollingReset = new Date((nowSec + 5 * 3600) * 1000).toISOString();
  const drainingReset = new Date((nowSec + 3 * 3600) * 1000).toISOString();
  const expiredReset = new Date((nowSec - 30) * 1000).toISOString();

  const agyPayload = (fraction, resetIso) => ({
    product: "antigravity",
    model: { id: "Gemini 4 Neon (High)" },
    quota: {
      "gemini-5h": { remaining_fraction: fraction, reset_time: resetIso },
      "gemini-weekly": { remaining_fraction: 0.30, reset_time: new Date((nowSec + 6 * 86400) * 1000).toISOString() }
    }
  });

  // 1. Unused rolling 100% arrives first; active draining 22% (earlier resetsAt) must replace it.
  f.run("windows", ["capture-antigravity", "--silent"], agyPayload(1.0, rollingReset));
  assert.equal(f.read("windows", "gemini").percentRemaining, 100);
  f.run("wsl", ["capture-antigravity", "--silent"], agyPayload(0.22, drainingReset));
  assert.equal(f.read("wsl", "gemini").percentRemaining, 22);
  assert.equal(f.read("windows", "gemini").percentRemaining, 22);

  // 2. Rolling 100% arriving again must NOT clobber the unexpired 22% window.
  f.run("windows", ["capture-antigravity", "--silent"], agyPayload(1.0, rollingReset));
  assert.equal(f.read("wsl", "gemini").percentRemaining, 22);
  assert.equal(f.read("windows", "gemini").percentRemaining, 22);

  // 3. Once the draining window actually expires, a fresh 100% wins cleanly.
  const sharedAgy = path.join(f.shared, "antigravity-account-usage.json");
  const cur = JSON.parse(fs.readFileSync(sharedAgy, "utf8"));
  cur.quotas.find(q => q.id === "gemini-5h").resetsAt = expiredReset;
  fs.writeFileSync(sharedAgy, JSON.stringify(cur));
  f.run("wsl", ["capture-antigravity", "--silent"], agyPayload(1.0, rollingReset));
  assert.equal(f.read("wsl", "gemini").percentRemaining, 100);

  // 4. Same protection for Claude statusline canonical merge.
  const claudePayload = (usedPct, resetSec, sessionId) => ({
    session_id: sessionId,
    model: { display_name: "Claude Opus" },
    workspace: { current_dir: f.root },
    rate_limits: {
      five_hour: { used_percentage: usedPct, resets_at: resetSec },
      seven_day: { used_percentage: 40, resets_at: nowSec + 5 * 86400 }
    }
  });
  f.run("wsl", ["capture-claude", "--silent"], claudePayload(0, nowSec + 5 * 3600, "idle-s"));
  assert.equal(f.read("wsl", "claude").percentRemaining, 100);
  f.run("wsl", ["capture-claude", "--silent"], claudePayload(64, nowSec + 3 * 3600, "active-s"));
  assert.equal(f.read("wsl", "claude").percentRemaining, 36);
  f.run("wsl", ["capture-claude", "--silent"], claudePayload(0, nowSec + 5 * 3600, "idle-s"));
  assert.equal(f.read("wsl", "claude").percentRemaining, 36);
});

test("process-scanner skips reverse Windows Interop when guarded, persists backoff, and reflects WSL activity without wsl.exe", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-proc-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = (name) => path.join(root, `${name}-scan-cache.json`);
  let execCalls = 0;

  // 1. AI_BATTERY_SKIP_WINDOWS_PROCESS_SCAN=1 suppresses WSL -> Windows powershell.exe calls completely.
  const skippedScanner = createProcessScanner({
    execFileSync: () => { execCalls += 1; return ""; },
    isWsl: () => true,
    readJson: file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } },
    readScanCache: () => null,
    scanCachePath: cachePath,
    scanCacheSeconds: () => 10,
    writeScanCache: () => {},
    env: { AI_BATTERY_SKIP_WINDOWS_PROCESS_SCAN: "1" }
  });
  if (process.platform === "linux") {
    skippedScanner.scanProcessCommands();
    assert.equal(execCalls, 0);
  }

  // 2. Failing cross-OS scan records backoff so subsequent polls do not hammer Interop.
  const backingOffScanner = createProcessScanner({
    execFileSync: () => { execCalls += 1; throw new Error("interop timeout"); },
    isWsl: () => true,
    readJson: file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } },
    readScanCache: () => null,
    scanCachePath: cachePath,
    scanCacheSeconds: () => 10,
    writeScanCache: () => {},
    env: {}
  });
  if (process.platform === "linux") {
    backingOffScanner.scanProcessCommands();
    assert.equal(execCalls, 1);
    // Second fresh scanner instance sees persisted backoff file and skips execFileSync.
    const secondInstance = createProcessScanner({
      execFileSync: () => { execCalls += 1; throw new Error("should be backed off"); },
      isWsl: () => true,
      readJson: file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } },
      readScanCache: () => null,
      scanCachePath: cachePath,
      scanCacheSeconds: () => 10,
      writeScanCache: () => {},
      env: {}
    });
    secondInstance.scanProcessCommands();
    assert.equal(execCalls, 1);
  }

  // 3. Windows native process-scanner detects WSL host presence and reflects fresh wsl-activity.json heartbeats.
  const now = Date.now();
  const winScanner = createProcessScanner({
    execFileSync: () => "",
    isWsl: () => false,
    readJson: () => null,
    readScanCache: () => null,
    scanCachePath: cachePath,
    scanCacheSeconds: () => 10,
    writeScanCache: () => {},
    readWslActivity: () => ({ version: 1, providers: { claude: now - 3000, codex: now - 60_000, antigravity: now - 1000 } })
  });
  assert.equal(winScanner.isWslHostRunningInCommands([{ cmdline: "vmmemWSL" }]), true);
  assert.equal(winScanner.isWslHostRunningInCommands([{ cmdline: "explorer.exe" }]), false);
  assert.equal(winScanner.providerRunningInProcesses("claude", [], "win32"), true);
  assert.equal(winScanner.providerRunningInProcesses("antigravity", [], "win32"), true);
  assert.equal(winScanner.providerRunningInProcesses("codex", [], "win32"), false);
});

test("HUD live fallback surfaces active WSL Gemini account over stale Windows account without breaking strict isolation", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-hud-live-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, "shared");
  const wslState = path.join(root, "wsl");
  const winState = path.join(root, "win");
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(wslState, { recursive: true });
  fs.mkdirSync(winState, { recursive: true });
  const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  const writeJsonAtomic = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const baseDeps = (dir, accountCtx) => ({
    homePath: (...p) => path.join(dir, ...p),
    stateDir: () => dir,
    usageStateDir: () => shared,
    readJson,
    readUserJsonObject: () => ({ ok: true, value: {}, exists: false }),
    readConfig: () => ({}),
    writeConfig: () => {},
    writeJsonAtomic,
    samePath: (a, b) => a === b,
    shellArg: s => s,
    scriptDir: () => root,
    isProviderRunning: () => false,
    getActiveAccountContext: () => accountCtx
  });

  // Windows Account A has stale quota from 1 hour ago.
  writeJsonAtomic(path.join(shared, "antigravity-account-usage-key_a.json"), {
    provider: "antigravity",
    version: 2,
    accountId: "acct_a",
    accountKey: "key_a",
    timestamp: new Date(Date.now() - 3600_000).toISOString(),
    model: "gemini-pro",
    quotas: [{ id: "gemini-5h", remainingPercent: 85, usedPercent: 15, windowMinutes: 300, resetsAt: "2099-01-01T00:00:00Z" }]
  });
  const wslAgy = createAntigravityIntegration(baseDeps(wslState, { id: "acct_b", usageKey: "key_b" }));
  const winAgy = createAntigravityIntegration(baseDeps(winState, { id: "acct_a", usageKey: "key_a" }));

  // WSL actively captures Account B at 41%.
  wslAgy.capture({
    session_id: "s-wsl",
    model: { id: "gemini-pro" },
    quota: { "gemini-5h": { remaining_fraction: 0.41, reset_in_seconds: 10000 } }
  });

  // Strict read still returns Account A (85%).
  const strict = winAgy.read();
  assert.equal(strict.ok, true);
  assert.equal(strict.percentRemaining, 85);

  // HUD live fallback (preferRecentLiveFallback: true) picks up active WSL Account B (41%, running: true).
  const hud = winAgy.read({ allowLiveFallback: true, preferRecentLiveFallback: true });
  assert.equal(hud.ok, true);
  assert.equal(hud.percentRemaining, 41);
  assert.equal(hud.running, true);
});
