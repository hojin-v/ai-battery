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
  const agy = path.join(root, "agy");
  fs.writeFileSync(agy, "#!/bin/sh\nsleep \"$@\"\n", { mode: 0o755 });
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

test("tmux adds transparent border and battery row only while its own AI is running and restores native options", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-g", "status-right", "USER_CLOCK");
  f.tmux("set-option", "-g", "status-interval", "17");
  f.tmux("new-session", "-d", "-s", "other");
  const first = f.tmux("show-options", "-gv", "status-format[0]");
  const globalStyle = f.tmux("show-options", "-gv", "status-style");
  f.control("start");
  assert.equal(f.status(), "on");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  assert.equal(f.status("other"), "on");
  assert.equal(f.tmux("show-options", "-Av", "-t", "main", "status-style"), "bg=default,fg=default");
  assert.equal(f.tmux("show-options", "-Av", "-t", "other", "status-style"), globalStyle);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), /^#\[fill=terminal,bg=terminal,fg=brightblack\]─+$/);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), first);
  const usageRow = f.tmux("show-options", "-v", "-t", "main", "status-format[2]");
  assert.match(usageRow, /^#\[fill=terminal,bg=terminal,fg=terminal,push-default\]/);
  assert.match(usageRow, /#\[fg=brightwhite\]Gemini #\[default\]#\[fg=green\]❚+#\[default\]/);
  assert.match(usageRow, /98%/);
  assert.doesNotMatch(usageRow, /[▮▯]/);
  assert.equal(f.tmux("show-options", "-gv", "status-right"), "USER_CLOCK");
  assert.equal(f.tmux("show-options", "-gv", "status-interval"), "17");
  f.tmux("kill-window", "-t", "main:ai");
  await f.until(() => f.status() === "on");
  assert.equal(f.tmux("show-options", "-t", "main", "status-format"), "");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "");
  assert.equal(f.tmux("show-options", "-Av", "-t", "main", "status-style"), globalStyle);
});

test("tmux stop preserves custom status rows and style and prevents the timer from restoring the battery", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-t", "main", "status-format[0]", "CUSTOM_TOP");
  f.tmux("set-option", "-t", "main", "status-format[1]", "CUSTOM_BOTTOM");
  f.tmux("set-option", "-t", "main", "status-style", "bg=blue,fg=white");
  f.tmux("set-option", "-t", "main", "status", "2");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "4");
  assert.equal(f.tmux("show-options", "-Av", "-t", "main", "status-style"), "bg=default,fg=default");
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), /─+/);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), "CUSTOM_TOP");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[2]"), "CUSTOM_BOTTOM");
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[3]"), /Gemini.*98%/);
  f.control("stop");
  assert.equal(f.status(), "2");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), "CUSTOM_TOP");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), "CUSTOM_BOTTOM");
  assert.doesNotMatch(f.tmux("show-options", "-t", "main", "status-format"), /^status-format\[[23]\]/m);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "bg=blue,fg=white");
  await delay(2400);
  assert.equal(f.status(), "2");
});

test("tmux preserves status edits made while the battery row is active", { skip: !available }, async t => {
  const f = fixture(t);
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  f.tmux("set-option", "-t", "main", "status-format[1]", "USER_EDIT");
  f.tmux("set-option", "-t", "main", "status-style", "bg=magenta,fg=white");
  await delay(2400);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "bg=magenta,fg=white");
  f.control("stop");
  assert.equal(f.status(), "on");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), "USER_EDIT");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "bg=magenta,fg=white");
});

test("tmux does not undo a manual status-off request while AI remains running", { skip: !available }, async t => {
  const f = fixture(t);
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  f.tmux("set-option", "-t", "main", "status", "off");
  await delay(2400);
  assert.equal(f.status(), "off");
  assert.equal(f.tmux("show-options", "-qv", "-t", "main", "@ai_battery_tmux_paused"), "1");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "");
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

test("tmux applies top-to-bottom position changes with edge-facing border and restores inherited options", { skip: !available }, async t => {
  const f = fixture(t);
  f.tmux("set-option", "-g", "status-position", "top");
  const first = f.tmux("show-options", "-gv", "status-format[0]");
  const shared = path.join(f.root, "shared");
  fs.mkdirSync(shared, { recursive: true });
  const config = position => fs.writeFileSync(path.join(shared, "display-config.json"),
    JSON.stringify({ version: 1, barPosition: position }));
  const position = () => f.tmux("show-options", "-Av", "-t", "main", "status-position");
  config("top");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  assert.equal(position(), "top");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), first);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), /Gemini.*98%/);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[2]"), /─+/);
  config("bottom");
  await f.until(() => position() === "bottom");
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), /─+/);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), first);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[2]"), /Gemini.*98%/);
  config("top");
  await f.until(() => position() === "top");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-format[0]"), first);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[1]"), /Gemini.*98%/);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[2]"), /─+/);
  config("off");
  await f.until(() => f.status() === "on");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "");
  config("top");
  await f.until(() => f.status() === "3");
  f.control("stop");
  assert.equal(position(), "top");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-position"), "");
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "");
});

test("tmux degrades without an extra border row when 4 status rows already exist", { skip: !available }, async t => {
  const f = fixture(t);
  for (let i = 0; i < 4; i += 1) f.tmux("set-option", "-t", "main", `status-format[${i}]`, `ROW_${i}`);
  f.tmux("set-option", "-t", "main", "status", "4");
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "5");
  for (let i = 0; i < 4; i += 1) assert.equal(f.tmux("show-options", "-v", "-t", "main", `status-format[${i}]`), `ROW_${i}`);
  assert.match(f.tmux("show-options", "-v", "-t", "main", "status-format[4]"), /Gemini.*98%/);
  assert.equal(f.tmux("show-options", "-Av", "-t", "main", "status-style"), "bg=default,fg=default");
  f.control("stop");
  assert.equal(f.status(), "4");
  assert.doesNotMatch(f.tmux("show-options", "-t", "main", "status-format"), /^status-format\[4\]/m);
  assert.equal(f.tmux("show-options", "-v", "-t", "main", "status-style"), "");
});

test("tmux renders transparent background, top border, and default TUI battery colors in a real PTY", { skip: !available }, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, "state", "antigravity-statusline.json"), JSON.stringify({
    provider: "antigravity", timestamp: new Date().toISOString(), model: "gemini",
    quotas: [{ id: "gemini-5h", remainingPercent: 50, usedPercent: 50, windowMinutes: 300, resetsAt: "2099-01-01T09:34:00Z" }]
  }));
  f.control("start");
  f.tmux("new-window", "-t", "main", "-n", "ai", path.join(f.root, "agy"), "30");
  await f.until(() => f.status() === "3");
  const script = `import fcntl, os, pty, select, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 12, 80, 0, 0))
proc = subprocess.Popen(["tmux", "-S", sys.argv[1], "attach", "-t", "main"], stdin=slave, stdout=slave, stderr=slave, env={**os.environ, "TERM": "xterm-256color"})
os.close(slave)
buf = b""
end = time.monotonic() + 0.6
while time.monotonic() < end:
    if select.select([master], [], [], 0.1)[0]:
        buf += os.read(master, 65536)
proc.terminate()
try: proc.wait(timeout=1)
except Exception: proc.kill()
os.close(master)
sys.stdout.write(buf.decode("utf-8", "replace"))
`;
  const rendered = spawnSync("python3", ["-c", script, path.join(f.root, "socket")], { encoding: "utf8", timeout: 5000 });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.doesNotMatch(rendered.stdout, /\x1b\[42m/, "status rows should not render tmux's green background");
  assert.match(rendered.stdout, /\x1b\[90m[^\x1b]*─{20,}/, "top border should render in gray");
  assert.match(rendered.stdout, /\x1b\[97m[^\x1b]*Gemini /, "active provider label should use bright white like default TUI");
  assert.match(rendered.stdout, /\x1b\[32m❚+/, "filled battery segments should use green uniform glyph");
  assert.match(rendered.stdout, /\x1b\[90m❚+/, "empty battery segments should use gray uniform glyph");
  assert.doesNotMatch(rendered.stdout, /[▮▯]/, "legacy mismatched rectangle glyphs should not appear");
});
