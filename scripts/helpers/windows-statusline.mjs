import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

assert.equal(process.platform, "win32");
const source = process.argv[2] || fileURLToPath(new URL("../..", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery hook 한글 & 100% (test) "));
const installed = path.join(root, "package");
const home = path.join(root, "home");
const state = path.join(root, "state");
const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
const cli = path.join(installed, "bin", "ai-battery.js");
const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
  AI_BATTERY_STATE_DIR: state, AI_BATTERY_DATA_DIR: path.join(root, "data"),
  AI_BATTERY_SHARED_USAGE_STATE_DIR: path.join(root, "shared"),
  AI_BATTERY_NO_UPDATE_CHECK: "1", LANGUAGE: "en", AI_BATTERY_COLUMNS: "200",
  AI_BATTERY_SKIP_WINDOWS_PATH_WRITE: "1", TMUX: "", AI_BATTERY_TMUX_STATUS: "",
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
const payload = JSON.stringify({ product: "antigravity", session_id: "windows-hook-test",
  model: { id: "gemini-pro", display_name: "Gemini Fixture", effort: "high" },
  workspace: { current_dir: home, project_dir: home }, terminal_width: 200,
  context_window: { remaining_percentage: 83 }, email: "must-not-be-cached@example.com",
  quota: { "gemini-5h": { remaining_fraction: 0.98, reset_time: "2099-01-01T09:34:00Z" },
    "gemini-weekly": { remaining_fraction: 0.67, reset_time: "2099-01-04T09:00:00Z" } } });

function copyFixture(from, to) {
  if (fs.statSync(from).isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyFixture(path.join(from, name), path.join(to, name));
  } else fs.writeFileSync(to, fs.readFileSync(from));
}

async function checkAgyScreens(statusLine) {
  const require = createRequire(import.meta.url);
  const pty = require(process.env.AI_BATTERY_TEST_PTY_MODULE);
  const { Terminal } = require(process.env.AI_BATTERY_TEST_XTERM_MODULE);
  const modes = [];
  const nativeSettings = path.join(process.env.USERPROFILE, ".gemini", "antigravity-cli", "settings.json");
  const originalSettings = fs.readFileSync(nativeSettings, "utf8");
  for (const mode of ["default", "always"]) {
    const overrides = path.join(root, `mode-${mode}.json`);
    const log = path.join(root, `agy-${mode}.log`);
    fs.writeFileSync(overrides, JSON.stringify({ altScreenMode: mode, statusLine }));
    const terminal = new Terminal({ cols: 140, rows: 36, allowProposedApi: true });
    let writes = Promise.resolve();
    let exited = false;
    const child = pty.spawn(process.env.AI_BATTERY_TEST_AGY, ["--settings", overrides, "--log-file", log], {
      cols: 140, rows: 36, cwd: process.env.AI_BATTERY_TEST_AGY_CWD,
      env: { ...env, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TERM: "xterm-256color" }
    });
    terminal.onData(data => { if (!exited) child.write(data); });
    child.onExit(() => { exited = true; });
    child.onData(data => {
      writes = writes.then(() => new Promise(resolve => terminal.write(data, resolve)));
    });
    try {
      let usageShown = false;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !exited) {
        await new Promise(resolve => setTimeout(resolve, 100));
        await writes;
        const buffer = terminal.buffer.active;
        const lines = Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index).translateToString(true));
        usageShown = lines.some(line => /Gemini (?:[❚░─]+ )?(?:\d+|--)%/.test(line));
        if (usageShown) break;
      }
      assert.ok(usageShown, `agy ${mode} did not display the usage row; log=${fs.existsSync(log) ? fs.readFileSync(log, "utf8").split(/\r?\n/).filter(line => /statusline|error/i.test(line)).slice(-3).join("\n") : "missing"}`);
      const failures = fs.readFileSync(log, "utf8").split(/\r?\n/).filter(line => /statusline:.*(?:failed|error|disabled)/i.test(line));
      assert.deepEqual(failures, [], `${mode}: ${failures.join("\n")}`);
      assert.equal(terminal.buffer.active.type === "alternate", mode === "always");
      modes.push({ mode, usageShown, alternateScreen: terminal.buffer.active.type === "alternate", hookErrors: failures.length });
    } finally {
      if (!exited) child.write("\x04");
      const deadline = Date.now() + 2000;
      while (!exited && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      if (!exited) child.kill();
      await writes;
      terminal.dispose();
    }
  }
  const normalizeSettings = text => {
    const value = JSON.parse(text);
    if (value.statusLine && typeof value.statusLine === "object") value.statusLine = {
      type: "command", padding: 0, enabled: true, stack_with_default: false, ...value.statusLine
    };
    return value;
  };
  assert.ok(isDeepStrictEqual(normalizeSettings(fs.readFileSync(nativeSettings, "utf8")), normalizeSettings(originalSettings)), "Session rendering overrides changed persistent settings");
  return modes;
}

try {
  fs.mkdirSync(installed);
  for (const file of ["package.json", "lib", "bin", "docs", "vendor"]) {
    copyFixture(path.join(source, file), path.join(installed, file));
  }
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const oldCommand = `node "${cli}" capture-antigravity --muted --left-padding 1`;
  fs.writeFileSync(settings, JSON.stringify({ altScreenMode: "always", colorScheme: "dark", statusLine: { command: oldCommand } }));
  const old = spawnSync("cmd.exe", ["/c", oldCommand], { env, cwd: home, input: payload, encoding: "utf8", timeout: 10000 });
  assert.notEqual(old.status, 0, "The old quoted command must reproduce the reported Windows failure");
  assert.match(old.stderr, /Cannot find module/);

  const setup = spawnSync(process.execPath, [cli, "setup", "gemini", "--json"], { env, cwd: home, encoding: "utf8", timeout: 10000 });
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  assert.equal(JSON.parse(setup.stdout).antigravity.changed, true);
  const next = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(next.altScreenMode, "always");
  assert.equal(next.colorScheme, "dark");
  assert.equal(next.statusLine.stack_with_default, false);
  assert.ok(next.statusLine.command.includes("ai-battery.js") && next.statusLine.command.includes("capture-antigravity"));

  let executions = 0;
  for (const shellArgs of [["/c"], ["/d", "/s", "/c"]]) {
    for (const windowsVerbatimArguments of [false, true]) {
      const run = spawnSync("cmd.exe", [...shellArgs, next.statusLine.command], {
        env, cwd: home, input: payload, encoding: "utf8", timeout: 10000, windowsVerbatimArguments
      });
      assert.equal(run.status, 0, run.stderr);
      const lines = run.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 2, run.stdout);
      assert.match(lines[0], /Gemini Fixture high/);
      assert.match(lines[0], /83% context left/);
      assert.match(lines[1], /Gemini .*98%.*5h \d{2}:\d{2}.*7d 67%/);
      executions += 1;
    }
  }
  const cached = fs.readFileSync(path.join(state, "antigravity-statusline.json"), "utf8");
  assert.equal(JSON.parse(cached).percentRemaining, 98);
  assert.ok(!cached.includes("must-not-be-cached@example.com"));
  const modes = process.env.AI_BATTERY_TEST_AGY ? await checkAgyScreens(next.statusLine) : null;
  const reset = spawnSync(process.execPath, [cli, "reset", "gemini", "--json"], { env, cwd: home, encoding: "utf8", timeout: 10000 });
  assert.equal(reset.status, 0, reset.stderr + reset.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { altScreenMode: "always", colorScheme: "dark" });
  console.log(JSON.stringify({ repaired: true, executions, unicodePath: true, stdin: true, modePreserved: true, restored: true, ...(modes ? { modes } : {}) }));
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
