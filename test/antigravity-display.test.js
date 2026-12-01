import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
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
    AI_BATTERY_COLUMNS: "200", AI_BATTERY_NO_UPDATE_CHECK: "1", AI_BATTERY_TMUX_STATUS: "", AI_BATTERY_TMUX: "row" };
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
  assert.ok(fs.readFileSync(image.stdout.trim(), "utf8").includes(`5h ${clock} · 7d 67%`));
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
  assert.match(svg, /fill="#000000"/);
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
  const header = claudeHeader({ ...payload(), workspace: { current_dir: f.root, project_dir: "/wrong" } }, { style: "plain", leftPadding: 0 });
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
