import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { paneProviders } from "../lib/core/tmux-status.js";
import { commandMatchesProvider } from "../bin/ai-battery.js";

const available = process.platform === "linux" && spawnSync("tmux", ["-V"]).status === 0;
const helper = fileURLToPath(new URL("../bin/ai-battery-tmux.js", import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-tmux-"));
  const socket = path.join(root, "socket");
  const env = { ...process.env, HOME: path.join(root, "home"), AI_BATTERY_STATE_DIR: path.join(root, "state"),
    CODEX_HOME: path.join(root, "codex"), AI_BATTERY_SHARED_USAGE_STATE_DIR: path.join(root, "shared"), AI_BATTERY_NO_UPDATE_CHECK: "1" };
  const tmux = (...args) => {
    const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", env, timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/\n$/, "");
  };
  const control = action => {
    const result = spawnSync(process.execPath, [helper, action, "--socket", socket, "--config", path.join(root, "tmux.conf")], { env, encoding: "utf8", timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
  };
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "main", "-x", "120", "-y", "30");
  t.after(() => { spawnSync("tmux", ["-S", socket, "kill-server"]); fs.rmSync(root, { recursive: true, force: true }); });
  fs.copyFileSync("/bin/sleep", path.join(root, "agy"));
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  fs.writeFileSync(path.join(root, "state", "antigravity-statusline.json"), JSON.stringify({
    provider: "antigravity", timestamp: new Date().toISOString(), model: "gemini",
    quotas: [{ id: "gemini-5h", remainingPercent: 98, usedPercent: 2, windowMinutes: 300, resetsAt: "2099-01-01T09:34:00Z" }]
  }));
  const status = (session = "main") => tmux("show-options", "-Av", "-t", session, "status");
  const until = async predicate => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) { if (predicate()) return; await delay(80); }
    assert.fail("tmux status did not update");
  };
  return { root, tmux, control, status, until };
}

test("tmux activity is scoped to pane descendants, not other sessions or desktop processes", () => {
  const panes = [{ session: "$0", pid: 10 }, { session: "$linked", pid: 10 }, { session: "$1", pid: 20 }];
  const processes = [
    { pid: 10, ppid: 1, hasTty: true, cmdline: "bash" },
    { pid: 11, ppid: 10, hasTty: true, cmdline: "python3 ai-battery-run -- codex" },
    { pid: 12, ppid: 11, hasTty: true, cmdline: "/bin/codex" },
    { pid: 30, ppid: 1, hasTty: true, cmdline: "/bin/claude" },
    { pid: 21, ppid: 20, hasTty: false, cmdline: "/bin/agy" }
  ];
  const result = paneProviders(panes, processes, commandMatchesProvider);
  assert.deepEqual([...result.get("$0")], ["codex"]);
  assert.deepEqual([...result.get("$linked")], ["codex"]);
  assert.equal(result.has("$1"), false);
});

test("tmux appends a second row only while its own AI is running and restores native options", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-g", "status-right", "USER_CLOCK");
  f.tmux("set-option", "-g", "status-interval", "17");
  f.tmux("new-session", "-d", "-s", "other");
  const first = f.tmux("show-options", "-gv", "status-format[0]");
  f.control("start");
  assert.equal(f.status(), "on");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "2");
  assert.equal(f.status("other"), "on");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), first);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), /Gemini.*98%/);
  assert.equal(f.tmux("show-options", "-gv", "status-right"), "USER_CLOCK");
  assert.equal(f.tmux("show-options", "-gv", "status-interval"), "17");
  f.tmux("kill-window", "-t", "main:ai");
  await f.until(() => f.status() === "on");
  assert.equal(f.tmux("show-options", "-t", "main", "status-format"), "");
});

test("tmux stop preserves custom status rows and prevents the timer from restoring the battery", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-t", "main", "status-format[0]", "CUSTOM_TOP");
  f.tmux("set-option", "-t", "main", "status-format[1]", "CUSTOM_BOTTOM");
  f.tmux("set-option", "-t", "main", "status", "2");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), "CUSTOM_TOP");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), "CUSTOM_BOTTOM");
  f.control("stop");
  assert.equal(f.status(), "2");
  assert.doesNotMatch(f.tmux("show-options", "-t", "main", "status-format"), /^status-format\[2\]/m);
  await delay(2400);
  assert.equal(f.status(), "2");
});

test("tmux preserves status edits made while the battery row is active", { skip: !available }, async t => {
  const f = fixture(t);
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "2");
  f.tmux("set-option", "-t", "main", "status-format[0]", "USER_EDIT");
  await delay(2400);
  f.control("stop");
  assert.equal(f.status(), "on");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), "USER_EDIT");
});

test("tmux does not undo a manual status-off request while AI remains running", { skip: !available }, async t => {
  const f = fixture(t);
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "2");
  f.tmux("set-option", "-t", "main", "status", "off");
  await delay(2400);
  assert.equal(f.status(), "off");
  assert.equal(f.tmux("show-options", "-qv", "-t", "main", "@ai_battery_tmux_paused"), "1");
  f.control("stop");
  assert.equal(f.status(), "off");
});

test("tmux respects pre-existing status off while AI is running", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-g", "status", "off");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await delay(2400);
  assert.equal(f.status(), "off");
  assert.equal(f.tmux("show-options", "-t", "main", "status-format"), "");
  f.control("stop");
  assert.equal(f.status(), "off");
});

test("tmux applies top-to-bottom position changes and restores the inherited position", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-g", "status-position", "top");
  const shared = path.join(f.root, "shared");
  fs.mkdirSync(shared, { recursive: true });
  const config = position => fs.writeFileSync(path.join(shared, "display-config.json"),
    JSON.stringify({ version: 1, barPosition: position }));
  const position = () => f.tmux("show-options", "-Av", "-t", "main", "status-position");
  config("top");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "2");
  assert.equal(position(), "top");
  config("bottom");
  await f.until(() => position() === "bottom");
  config("top");
  await f.until(() => position() === "top");
  config("off");
  await f.until(() => f.status() === "on");
  config("top");
  await f.until(() => f.status() === "2");
  f.control("stop");
  assert.equal(position(), "top");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-position"), "");
});
