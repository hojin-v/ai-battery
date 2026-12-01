import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { normalizeAntigravityPayload } from "../lib/providers/antigravity.js";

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
        AI_BATTERY_TMUX: "row", AI_BATTERY_TMUX_STATUS: "", TMUX: "", AI_BATTERY_COLUMNS: "200" }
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

test("expired Codex data is unknown until a new provider event instead of an invented 100 percent", t => {
  const f = fixture(t);
  const sessions = path.join(f.root, "codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "expired.jsonl"), JSON.stringify({ timestamp: new Date(Date.now() - 20000).toISOString(),
    payload: { rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) - 1 } } } }) + "\n");
  const value = f.read("windows", "codex");
  assert.equal(value.ok, false);
  assert.equal(value.percentRemaining, null);
  assert.equal(value.primary.resetPassed, true);
});
