import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { electUsagePane } from "../lib/core/pane-sharing.js";
import { cleanupBatteryArtifacts } from "../lib/core/uninstall.js";

const pane = (pid, window = 100, extra = {}) => ({ ownerPid: pid, startedAt: `start-${pid}`, window, console: pid + 1000, visible: true, ...extra });
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-panes-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "pane-sharing");
  const live = new Map();
  const decide = (context, provider = "antigravity", options = {}) => {
    live.set(context.ownerPid, context);
    return electUsagePane({ root, context, provider, resolveOwner: pid => live.get(pid), ...options });
  };
  return { base, root, live, decide };
}

test("two Gemini instances and mixed providers keep one stable presenter per window", t => {
  const { decide } = fixture(t);
  assert.equal(decide(pane(1)).showUsage, true);
  assert.equal(decide(pane(2)).showUsage, false);
  assert.equal(decide(pane(3), "claude").showUsage, false);
  assert.equal(decide(pane(4), "codex").showUsage, false);
  for (let i = 0; i < 4; i++) {
    assert.equal(decide(pane(1)).showUsage, true);
    assert.equal(decide(pane(2)).showUsage, false);
  }
  assert.equal(decide(pane(5, 200)).showUsage, true);
  assert.equal(decide(pane(6, 200), "claude").showUsage, false);
});

test("closing a presenter transfers ownership and PID reuse cannot retain it", t => {
  const { decide, live } = fixture(t);
  decide(pane(1));
  assert.equal(decide(pane(2)).showUsage, false);
  live.delete(1);
  assert.equal(decide(pane(2)).showUsage, true);
  live.set(2, pane(2, 100, { startedAt: "another-process" }));
  assert.equal(decide(pane(3), "codex").showUsage, true);
});

test("each tab keeps an independent presenter across tab switches", t => {
  const { decide } = fixture(t);
  const first = { tab: "tab-a" };
  const second = { tab: "tab-b" };
  assert.equal(decide(pane(1, 100, first)).showUsage, true);
  assert.equal(decide(pane(2, 100, first)).showUsage, false);
  assert.equal(decide(pane(3, 100, second)).showUsage, true);
  assert.equal(decide(pane(4, 100, second)).showUsage, false);
  assert.equal(decide(pane(1, 100, first)).showUsage, true);
  assert.equal(decide(pane(4, 100, second)).showUsage, false);
});

test("inactive tabs and panes moved into other windows do not suppress a visible pane", t => {
  const { decide, live } = fixture(t);
  decide(pane(1));
  live.set(1, pane(1, 100, { visible: false }));
  assert.equal(decide(pane(2)).showUsage, true);
  assert.equal(decide(pane(1)).showUsage, false);
  live.set(2, pane(2, 200));
  live.set(1, pane(1, 100, { visible: false }));
  assert.equal(decide(pane(3)).showUsage, true);
  assert.equal(decide(pane(2, 200)).showUsage, true);
});

test("header-only and background sessions release ownership without taking over", t => {
  const { decide } = fixture(t);
  decide(pane(1));
  assert.equal(decide(pane(2), "claude", { participate: false }).showUsage, false);
  assert.equal(decide(pane(3)).showUsage, false);
  assert.equal(decide(pane(1), "antigravity", { participate: false }).showUsage, false);
  assert.equal(decide(pane(3)).showUsage, true);
});

test("unavailable discovery, storage and an interrupted election retain local usage", t => {
  const { root, decide } = fixture(t);
  for (const context of [null, {}, pane(1, 0), pane(1, 100, { visible: false })]) {
    assert.deepEqual(electUsagePane({ root, context }), { showUsage: true, coordinated: false });
  }
  decide(pane(1));
  assert.equal(decide(pane(2), "claude", { resolveOwner: () => { throw new Error("access denied"); } }).showUsage, true);
  assert.equal(decide(pane(2)).showUsage, false, "failed discovery must not replace the presenter");
  fs.mkdirSync(path.join(root, "100", "election.lock"));
  assert.equal(decide(pane(2)).showUsage, true);
  fs.utimesSync(path.join(root, "100", "election.lock"), new Date(0), new Date(0));
  assert.equal(decide(pane(2)).showUsage, false, "stale lock is recovered");
});

test("reset removes only owned coordination files and helpers", t => {
  const { base, root, decide } = fixture(t);
  decide(pane(1));
  decide(pane(2, 200, { tab: "tab-cleanup" }));
  fs.writeFileSync(path.join(root, `context-${"a".repeat(24)}.json`), "{}");
  fs.writeFileSync(path.join(root, "keep.json"), "keep");
  fs.mkdirSync(path.join(base, "bin"));
  fs.writeFileSync(path.join(base, "bin", "pane-context-0123456789abcdef.exe"), "fixture");
  fs.writeFileSync(path.join(base, "bin", "personal.exe"), "keep");
  const cleaned = cleanupBatteryArtifacts({ roots: [base] });
  assert.deepEqual(cleaned.errors, []);
  assert.equal(fs.existsSync(path.join(root, "100")), false);
  assert.equal(fs.existsSync(path.join(root, "200")), false);
  assert.equal(fs.existsSync(path.join(root, `context-${"a".repeat(24)}.json`)), false);
  assert.equal(fs.readFileSync(path.join(root, "keep.json"), "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(base, "bin", "pane-context-0123456789abcdef.exe")), false);
  assert.equal(fs.readFileSync(path.join(base, "bin", "personal.exe"), "utf8"), "keep");
});
