import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeAntigravityPayload } from "../lib/providers/antigravity.js";
import { branchChanges } from "../lib/core/statusline-git.js";
import { claudeHeader, visibleWidth, commandMatchesProvider } from "../bin/ai-battery.js";

const CLI = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-agy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, ".codex"),
    AI_BATTERY_STATE_DIR: path.join(root, "state"), AI_BATTERY_DATA_DIR: path.join(root, "data"),
    AI_BATTERY_COLUMNS: "200", AI_BATTERY_NO_UPDATE_CHECK: "1", AI_BATTERY_TMUX_STATUS: "", AI_BATTERY_TMUX: "row",
    AI_BATTERY_EXTERNAL_BAR: "", AI_BATTERY_WRAPPED_CLI: "" };
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { env, input: input && JSON.stringify(input), encoding: "utf8", timeout: 10000 });
  const settings = path.join(root, ".gemini", "antigravity-cli", "settings.json");
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  return { root, env, run, settings, write };
}
function payload(extra = {}) {
  return { session_id: "agy-test", product: "antigravity", model: { id: "gemini-pro", display_name: "Gemini Pro", effort: "high" },
    workspace: { current_dir: "/project/src", project_dir: "/project" }, git: { branch: "feature" },
    context_window: { remaining_percentage: 83 }, terminal_width: 200,
    quota: { "gemini-weekly": { remaining_fraction: 0.93, reset_time: new Date(Date.now() + 86400000).toISOString() },
      "gemini-5h": { remaining_fraction: 0.71, reset_in_seconds: 3600 },
      "claude-gpt": { remaining_fraction: 0.21, reset_in_seconds: 3600 } }, ...extra };
}

test("Gemini reset restores settings after agy omits documented statusline defaults", t => {
  const f = fixture(t);
  const original = { model: "user-model", altScreenMode: "always", statusLine: { type: "command", command: "user-status", padding: 2 } };
  f.write(f.settings, original);
  const setup = f.run(["setup", "gemini", "--force", "--json"]);
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  const settings = JSON.parse(fs.readFileSync(f.settings, "utf8"));
  for (const key of ["padding", "enabled", "type", "stack_with_default"]) delete settings.statusLine[key];
  f.write(f.settings, settings);
  const reset = f.run(["reset", "gemini", "--json"]);
  assert.equal(reset.status, 0, reset.stderr + reset.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings, "utf8")), original);
});

test("Gemini reset preserves changed statusline options and recovery records", t => {
  const f = fixture(t);
  assert.equal(f.run(["setup", "gemini", "--json"]).status, 0);
  const settings = JSON.parse(fs.readFileSync(f.settings, "utf8"));
  settings.statusLine.padding = 2;
  f.write(f.settings, settings);
  const reset = f.run(["reset", "gemini", "--json"]);
  assert.equal(reset.status, 1, reset.stderr + reset.stdout);
  assert.equal(JSON.parse(reset.stdout).results.antigravity.retainedBackup, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings, "utf8")), settings);
});

function periodPayload() {
  return payload({ quota: {
    "3p-5h": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    "3p-weekly": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    "gemini-5h": { remaining_fraction: 0.98, reset_time: "2099-01-01T09:34:04Z" },
    "gemini-weekly": { remaining_fraction: 0.67, reset_time: "2099-01-04T09:17:10Z" }
  } });
}

test("Antigravity normalizes documented quota buckets, model family and unknown amounts", () => {
  const input = payload();
  const data = normalizeAntigravityPayload(input);
  assert.equal(data.percentRemaining, 71);
  assert.equal(data.primary.id, "gemini-5h");
  assert.equal(data.secondary.remainingPercent, 93);
  assert.ok(Date.parse(data.primary.resetsAt) > Date.now());
  assert.equal(normalizeAntigravityPayload({ ...input, model: { id: "Claude Opus" } }).percentRemaining, 21);
  const amount = normalizeAntigravityPayload({ quota: { credits: { remaining_amount: 200 }, disabled: { remaining_fraction: 1, disabled: true } } });
  assert.equal(amount.percentRemaining, null);
  assert.equal(amount.quotas.length, 1);
  assert.equal(amount.quotas[0].remainingAmount, 200);
  assert.equal(normalizeAntigravityPayload({ quota: { old: { remaining_fraction: 0.2, reset_time: "2000-01-01T00:00:00Z" } } }).ok, false);
});

test("agy keeps 5h and weekly quotas in fixed slots even when weekly remaining is lower", t => {
  const f = fixture(t);
  const input = periodPayload();
  const data = normalizeAntigravityPayload(input);
  assert.equal(data.primary.id, "gemini-5h");
  assert.equal(data.secondary.id, "gemini-weekly");
  assert.equal(data.percentRemaining, 98);
  const reset = new Date(input.quota["gemini-5h"].reset_time);
  const clock = `${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`;
  const result = f.run(["capture-antigravity", "--provider", "antigravity", "--no-header", "--no-color"], input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`98%.*5h ${clock}.*7d 67%`));
  const image = f.run(["--provider", "antigravity", "--menu-detail-image"]);
  assert.equal(image.status, 0, image.stderr);
  const detailSvg = fs.readFileSync(image.stdout.trim(), "utf8");
  assert.doesNotMatch(detailSvg, /·/);
  assert.match(detailSvg, />5h<\/text>/);
  assert.ok(detailSvg.includes(`>${clock}</text>`));
  assert.match(detailSvg, />7d<\/text>/);
  assert.match(detailSvg, />67%<\/text>/);
});

test("agy weekly-only payload displays weekly remaining instead of weekly reset time", t => {
  const f = fixture(t);
  const input = periodPayload();
  delete input.quota["gemini-5h"];
  const data = normalizeAntigravityPayload(input);
  assert.equal(data.primary, null);
  assert.equal(data.secondary.id, "gemini-weekly");
  assert.equal(data.percentRemaining, 67);
  const result = f.run(["capture-antigravity", "--provider", "antigravity", "--no-header", "--no-color"], input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /67%.*7d 67%/);
  assert.doesNotMatch(result.stdout, /\d\d:\d\d|5h/);
});

test("agy third-party buckets do not borrow Gemini quotas and zero reset means unknown", () => {
  const input = { ...periodPayload(), model: { id: "Claude Opus" } };
  const data = normalizeAntigravityPayload(input);
  assert.equal(data.primary.id, "3p-5h");
  assert.equal(data.secondary.id, "3p-weekly");
  assert.equal(data.primary.resetsAt, null);
  assert.equal(data.primary.resetPassed, false);
  assert.equal(data.percentRemaining, 100);
  delete input.quota["3p-5h"]; delete input.quota["3p-weekly"];
  assert.equal(normalizeAntigravityPayload(input).percentRemaining, null);
});

test("agy reads old caches by period without waiting for another hook payload", t => {
  const f = fixture(t);
  const cached = normalizeAntigravityPayload(periodPayload());
  cached.primary = cached.secondary; cached.secondary = null; cached.percentRemaining = 67;
  f.write(path.join(f.env.AI_BATTERY_STATE_DIR, "antigravity-statusline.json"), cached);
  const result = f.run(["--provider", "antigravity", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(result.stdout).results[0];
  assert.equal(row.primary.id, "gemini-5h");
  assert.equal(row.secondary.id, "gemini-weekly");
  assert.equal(row.percentRemaining, 98);
  assert.equal(row.timestamp, cached.timestamp);
});

test("agy setup backs up only statusLine and reset preserves unrelated settings", t => {
  const f = fixture(t);
  const original = { statusLine: { command: "external-command", enabled: false }, theme: "dark" };
  f.write(f.settings, original);
  assert.equal(JSON.parse(f.run(["setup", "antigravity", "--json"]).stdout).antigravity.skipped, true);
  const setup = f.run(["setup", "antigravity", "--force", "--json"]);
  assert.equal(setup.status, 0, setup.stderr);
  const next = JSON.parse(fs.readFileSync(f.settings));
  assert.equal(next.theme, "dark");
  assert.equal(next.statusLine.enabled, true);
  assert.equal(next.statusLine.stack_with_default, false);
  assert.match(next.statusLine.command, /capture-antigravity/);
  next.added = "keep"; f.write(f.settings, next);
  assert.equal(f.run(["reset", "antigravity", "--json"]).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings)), { ...original, added: "keep" });
});

test("agy reset keeps edited statusLine and recovery record", t => {
  const f = fixture(t);
  assert.equal(f.run(["setup", "antigravity", "--json"]).status, 0);
  const next = JSON.parse(fs.readFileSync(f.settings));
  next.statusLine.enabled = false; f.write(f.settings, next);
  const reset = f.run(["reset", "antigravity", "--json"]);
  assert.equal(reset.status, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.settings)).statusLine.enabled, false);
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.env.AI_BATTERY_STATE_DIR, "config.json"))).antigravityStatusLineBackup);
});

test("agy setup handles empty built-in hooks and rejects malformed settings without overwriting", t => {
  const f = fixture(t);
  const original = { statusLine: { type: "", command: "", enabled: true }, theme: "dark" };
  f.write(f.settings, original);
  assert.equal(f.run(["setup", "antigravity"]).status, 0);
  assert.equal(f.run(["reset", "antigravity"]).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings)), original);
  fs.writeFileSync(f.settings, "{ invalid JSON }");
  assert.equal(f.run(["setup", "antigravity"]).status, 1);
  assert.equal(fs.readFileSync(f.settings, "utf8"), "{ invalid JSON }");
});

test("agy cache expires at reset and tmux hides only the duplicate row", t => {
  const f = fixture(t);
  f.env.AI_BATTERY_TMUX = "status";
  const output = f.run(["capture-antigravity", "--no-color"], payload({ model: null }));
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /^Gemini ·/);
  assert.equal(output.stdout.trim().split("\n").length, 1);
  const cachedPath = path.join(f.env.AI_BATTERY_STATE_DIR, "antigravity-statusline.json");
  const cached = JSON.parse(fs.readFileSync(cachedPath));
  cached.primary.resetsAt = "2000-01-01T00:00:00Z";
  cached.quotas.find(quota => quota.windowMinutes === 300).resetsAt = "2000-01-01T00:00:00Z";
  f.write(cachedPath, cached);
  const result = JSON.parse(f.run(["--provider", "antigravity", "--json"]).stdout).results[0];
  assert.equal(result.ok, false);
  assert.equal(result.percentRemaining, null);
  assert.match(result.error, /fresh payload/);
});

test("agy status hook renders the common inline header and caches quota without account data", t => {
  const f = fixture(t);
  const result = f.run(["capture-antigravity", "--provider", "antigravity", "--usage-row", "--no-color"], payload({ email: "private@example.com" }));
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines[0], "Gemini Pro high · /project/src · feature · 83% context left");
  assert.match(lines[1], /^Gemini .*71%.*5h .*7d 93%/);
  const cache = fs.readFileSync(path.join(f.env.AI_BATTERY_STATE_DIR, "antigravity-statusline.json"), "utf8");
  assert.doesNotMatch(cache, /private@example/);
  assert.equal(JSON.parse(cache).percentRemaining, 71);
});

test("agy header separates parenthetical reasoning effort from model name without stripping non-effort suffixes", t => {
  const f = fixture(t);
  const hook = f.run(["capture-antigravity", "--provider", "antigravity", "--usage-row", "--no-color"], payload({
    model: { id: "Gemini 4 Neon (High)", display_name: "Gemini 4 Neon (High)", effort: "high" }
  }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout.trimEnd().split("\n")[0], "Gemini 4 Neon high · /project/src · feature · 83% context left");

  const prevColumns = process.env.AI_BATTERY_COLUMNS;
  process.env.AI_BATTERY_COLUMNS = "200";
  try {
    const renderHeader = (extra) => claudeHeader({
      ...payload(),
      workspace: { current_dir: "/project/src", project_dir: "/project" },
      git: { branch: "feature" },
      ...extra
    }, { style: "plain", leftPadding: 0 });

    assert.equal(
      renderHeader({ model: { id: "Gemini 4 Neon (High)", display_name: "Gemini 4 Neon (High)" } }),
      "Gemini 4 Neon high · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ model: { id: "Gemini 4 Neon (High)", display_name: "Gemini 4 Neon (High)", effort: "medium" } }),
      "Gemini 4 Neon medium · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ model: { id: "Claude Opus 4.6 (Thinking)", display_name: "Claude Opus 4.6 (Thinking)", effort: "high" } }),
      "Claude Opus 4.6 high · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ model: { id: "Claude Opus 4.6 (Thinking)", display_name: "Claude Opus 4.6 (Thinking)" } }),
      "Claude Opus 4.6 thinking · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ model: { id: "Gemini 4 Neon (Auto)", display_name: "Gemini 4 Neon (Auto)", effort: "auto" } }),
      "Gemini 4 Neon auto · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ model: { id: "Gemini 3 Flash (Preview) (Medium)", display_name: "Gemini 3 Flash (Preview) (Medium)", effort: "medium" } }),
      "Gemini 3 Flash (Preview) medium · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ product: undefined, model: { id: "claude-opus-5[1m]", display_name: "Opus 5 (1M context)" } }),
      "Opus 5 (1M context) · /project/src · feature · 83% context left"
    );
    assert.equal(
      renderHeader({ product: undefined, model: { id: "claude-opus-5[1m]", display_name: "Opus 5 (1M context)" }, effort: "xhigh" }),
      "Opus 5 (1M context) xhigh · /project/src · feature · 83% context left"
    );
  } finally {
    if (prevColumns === undefined) delete process.env.AI_BATTERY_COLUMNS;
    else process.env.AI_BATTERY_COLUMNS = prevColumns;
  }
});

test("provider order persists, rejects bad values and drives capture, JSON and desktop artwork", t => {
  const f = fixture(t);
  const order = ["antigravity", "claude", "codex"];
  assert.equal(f.run(["config", "--provider-order", order.join(","), "--json"]).status, 0);
  const cache = payload();
  assert.equal(f.run(["capture-antigravity", "--silent"], cache).status, 0);
  const result = f.run(["capture-antigravity", "--no-header", "--no-color"] , cache);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Gemini .*Claude .*Codex /);
  const json = f.run(["--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).results.map(row => row.provider), order);
  const image = f.run(["--menu-bar-image"]);
  assert.equal(image.status, 0, image.stderr);
  const svg = fs.readFileSync(image.stdout.trim(), "utf8");
  assert.match(svg, /<svg x="0" y="3" width="19"/);
  assert.match(svg, /fill="#FFFFFF"/);
  assert.doesNotMatch(svg, /#315CFF/);
  assert.match(svg, /#3186FF/);
  const detail = f.run(["--menu-detail-image"]);
  const labels = fs.readFileSync(detail.stdout.trim(), "utf8").match(/>(Gemini|Claude|Codex)<\/text>/g);
  assert.deepEqual(labels, [">Gemini</text>", ">Claude</text>", ">Codex</text>"]);
  for (const bad of ["codex,codex", "codex,wat", ""]) assert.equal(f.run(["config", "--provider-order", bad]).status, 1);
  assert.deepEqual(JSON.parse(f.run(["config", "--json"]).stdout).providerOrder, order);
  assert.equal(f.run(["off", "antigravity"]).status, 0);
  assert.deepEqual(JSON.parse(f.run(["--json"]).stdout).results.map(row => row.provider), ["claude", "codex"]);
});

test("common header reports committed branch changes, current directory and inline context", t => {
  const f = fixture(t);
  const git = args => execFileSync("git", ["-C", f.root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(["init", "-b", "main"]); git(["config", "user.name", "Test"]); git(["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(f.root, "a"), "one\ntwo\n"); git(["add", "."]); git(["commit", "-m", "base"]);
  git(["checkout", "-b", "feature"]);
  fs.writeFileSync(path.join(f.root, "a"), "one\nnew\nextra\n"); git(["commit", "-am", "change"]);
  fs.appendFileSync(path.join(f.root, "a"), "uncommitted\n");
  assert.equal(branchChanges(f.root), "+2 -1");
  const current = git(["rev-parse", "HEAD"]);
  git(["remote", "add", "origin", "https://example.invalid/repository"]);
  git(["update-ref", "refs/remotes/origin/trunk", current]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
  assert.equal(branchChanges(f.root), "+0 -0", "verified remote HEAD takes precedence over stale local main");
  git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
  const prevColumns = process.env.AI_BATTERY_COLUMNS;
  process.env.AI_BATTERY_COLUMNS = "200";
  let header;
  try {
    header = claudeHeader({ ...payload(), workspace: { current_dir: f.root, project_dir: "/wrong" } }, { style: "plain", leftPadding: 0 });
  } finally {
    if (prevColumns === undefined) delete process.env.AI_BATTERY_COLUMNS;
    else process.env.AI_BATTERY_COLUMNS = prevColumns;
  }
  assert.match(header, /Gemini Pro high · .* · feature · \+2 -1 · 83% context left$/);
  assert.doesNotMatch(header, / {2,}/);
  assert.equal(branchChanges(path.join(f.root, "missing")), null);
  assert.ok(visibleWidth(header) <= 200);
});

test("process scanner recognizes agy without matching lookalikes or capture hooks", () => {
  assert.equal(commandMatchesProvider("/usr/bin/agy", "antigravity"), true);
  assert.equal(commandMatchesProvider('"C:\\Program Files\\Antigravity\\agy.exe"', "antigravity"), true);
  assert.equal(commandMatchesProvider("node /tmp/ai-battery.js capture-antigravity", "antigravity"), false);
  assert.equal(commandMatchesProvider("/usr/bin/agy-fake", "antigravity"), false);
});

function spawnAsync(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
    if (input !== undefined) child.stdin.write(typeof input === "string" ? input : JSON.stringify(input));
    child.stdin.end();
  });
}

test("shared display-config syncs order/visibility across environments without leaking recovery records and survives concurrent writes", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-shared-display-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, "shared");
  const envFor = (side) => ({
    ...process.env,
    HOME: path.join(root, side, "home"),
    USERPROFILE: path.join(root, side, "home"),
    CODEX_HOME: path.join(root, side, "codex"),
    AI_BATTERY_STATE_DIR: path.join(root, side, "state"),
    AI_BATTERY_DATA_DIR: path.join(root, side, "data"),
    AI_BATTERY_SHARED_USAGE_STATE_DIR: shared,
    AI_BATTERY_NO_UPDATE_CHECK: "1",
    AI_BATTERY_TMUX: "row",
    AI_BATTERY_TMUX_STATUS: "",
    TMUX: ""
  });
  const winEnv = envFor("windows");
  const wslEnv = envFor("wsl");
  fs.mkdirSync(winEnv.AI_BATTERY_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(winEnv.AI_BATTERY_STATE_DIR, "config.json"), JSON.stringify({
    version: 1,
    providers: { codex: true, claude: true, antigravity: true },
    providerOrder: ["codex", "claude", "antigravity"],
    codexWrapper: { wrapperPath: "C:\\win\\codex.cmd" }
  }));

  // Concurrent field updates across Windows and WSL must merge both fields without clobbering.
  const [orderRes, offRes] = await Promise.all([
    spawnAsync(["config", "--provider-order", "gemini,claude,codex", "--json"], winEnv),
    spawnAsync(["off", "codex", "--json"], wslEnv)
  ]);
  assert.equal(orderRes.status, 0, orderRes.stderr);
  assert.equal(offRes.status, 0, offRes.stderr);

  const displayFile = path.join(shared, "display-config.json");
  const sharedDisplay = JSON.parse(fs.readFileSync(displayFile, "utf8"));
  assert.deepEqual(sharedDisplay.providerOrder, ["antigravity", "claude", "codex"]);
  assert.equal(sharedDisplay.providers.codex, false);
  assert.equal(sharedDisplay.codexWrapper, undefined);

  // WSL doctor sees shared visibility for Gemini and exposes displayConfigPath.
  const offGem = spawnSync(process.execPath, [CLI, "off", "gemini", "--json"], { env: winEnv, encoding: "utf8", timeout: 10000 });
  assert.equal(offGem.status, 0, offGem.stderr);
  const wslDoctor = JSON.parse(spawnSync(process.execPath, [CLI, "doctor", "--json"], { env: wslEnv, encoding: "utf8", timeout: 10000 }).stdout);
  assert.equal(wslDoctor.aiBattery.displayConfigPath, displayFile);
  assert.equal(wslDoctor.antigravity.providerEnabled, false);
  assert.equal(wslDoctor.codex.providerEnabled, false);
  assert.equal(wslDoctor.claude.providerEnabled, true);

  // Local Windows config preserved its recovery record.
  assert.equal(JSON.parse(fs.readFileSync(path.join(winEnv.AI_BATTERY_STATE_DIR, "config.json"), "utf8")).codexWrapper.wrapperPath, "C:\\win\\codex.cmd");

  // Corrupt or foreign display-config.json aborts writes and preserves the file.
  fs.writeFileSync(displayFile, '{"foreign":true}');
  const blocked = spawnSync(process.execPath, [CLI, "on", "codex"], { env: wslEnv, encoding: "utf8", timeout: 10000 });
  assert.equal(blocked.status, 1);
  assert.equal(fs.readFileSync(displayFile, "utf8"), '{"foreign":true}');
});

test("concurrent capture-claude writes serialize canonical merge and empty hidden capture emits no blank line", async t => {
  const f = fixture(t);
  const shared = path.join(f.root, "shared");
  const env = { ...f.env, AI_BATTERY_SHARED_USAGE_STATE_DIR: shared };
  const resetAt = Math.floor(Date.now() / 1000) + 7200;
  const makePayload = (sessionId, usedPercent) => ({
    session_id: sessionId,
    model: { id: "claude-sonnet" },
    rate_limits: {
      five_hour: { used_percentage: usedPercent, resets_at: resetAt },
      seven_day: { used_percentage: usedPercent, resets_at: resetAt + 86400 * 5 }
    }
  });
  const runs = await Promise.all([
    spawnAsync(["capture-claude", "--silent"], env, makePayload("sess-a", 20)),
    spawnAsync(["capture-claude", "--silent"], env, makePayload("sess-b", 70)),
    spawnAsync(["capture-claude", "--silent"], env, makePayload("sess-c", 35))
  ]);
  for (const res of runs) assert.equal(res.status, 0, res.stderr);
  const globalCache = JSON.parse(fs.readFileSync(path.join(shared, "claude-statusline.json"), "utf8"));
  assert.equal(globalCache.rateLimits.fiveHour.used_percentage, 70);
  const sessionB = JSON.parse(fs.readFileSync(path.join(shared, "claude-statusline-sessions", "sess-b.json"), "utf8"));
  assert.equal(sessionB.rateLimits.fiveHour.used_percentage, 70);

  // Reading with a null capturedAt never breaks sorting via NaN.
  globalCache.capturedAt = null;
  fs.writeFileSync(path.join(shared, "claude-statusline.json"), JSON.stringify(globalCache));
  const read = spawnSync(process.execPath, [CLI, "--provider", "claude", "--json"], { env, encoding: "utf8", timeout: 10000 });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).results[0].percentRemaining, 30);

  // Hiding all providers with --no-header emits nothing (no stray padded blank line).
  assert.equal(spawnSync(process.execPath, [CLI, "off", "all"], { env, encoding: "utf8", timeout: 10000 }).status, 0);
  const silentRow = spawnSync(process.execPath, [CLI, "capture-claude", "--no-header", "--left-padding", "1"], {
    env, input: JSON.stringify(makePayload("sess-d", 70)), encoding: "utf8", timeout: 10000
  });
  assert.equal(silentRow.status, 0, silentRow.stderr);
  assert.equal(silentRow.stdout, "");
});
