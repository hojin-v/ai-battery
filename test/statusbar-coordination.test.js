import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installCliPositionWrappers } from "../lib/core/cli-wrappers.js";
import { claimSharedBar, registerAiSession, listActiveAiSessions, selectSharedBarEdgeGroup, selectSharedBarLeader, unregisterAiSession } from "../lib/core/shared-bar.js";
import {
  paneUsageDecision, preparePaneContextHelper, readConfiguredBarPosition
} from "../lib/platforms/windows/shared-bar-platform.js";
import { readWtProfileColorMap } from "../lib/platforms/windows/wt-fragment.js";
import { resolveTabThemeColors } from "../lib/platforms/windows/wt-bar.js";
import { isWsl } from "../lib/platforms/runtime.js";

const cli = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
const runner = fileURLToPath(new URL("../bin/ai-battery-run", import.meta.url));
const posix = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0;
const { Terminal } = createRequire(import.meta.url)("@xterm/headless");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-position 한글 ' "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, HOME: root, USERPROFILE: root,
    AI_BATTERY_STATE_DIR: path.join(root, "local"),
    AI_BATTERY_SHARED_USAGE_STATE_DIR: path.join(root, "shared"),
    AI_BATTERY_BAR_POSITION: "", AI_BATTERY_SPLIT_BAR_POSITION: "",
    AI_BATTERY_WT_BAR: "", AI_BATTERY_PANE_SHARING: "", AI_BATTERY_WT_AUTO_ATTACH: "",
    AI_BATTERY_SPLIT_BACKEND: "", AI_BATTERY_EXTERNAL_BAR: "", AI_BATTERY_WRAPPED_CLI: "",
    AI_BATTERY_NO_UPDATE_CHECK: "1", CODEX_HOME: path.join(root, "codex"),
    TMUX: "", AI_BATTERY_TMUX_STATUS: ""
  };
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const config = (dir, position) => write(path.join(dir, "display-config.json"),
    "\uFEFF" + JSON.stringify({ version: 1, barPosition: position, splitBar: "auto" }));
  return { root, env, write, config };
}

function inTerminal(command, env) {
  const code = `import errno,json,os,pty,select,subprocess,sys,time
master,slave=pty.openpty()
child=subprocess.Popen(json.loads(sys.argv[1]),stdin=slave,stdout=slave,stderr=slave)
os.close(slave)
output=b''
try:
    deadline=time.monotonic()+8
    while time.monotonic()<deadline:
        if not select.select([master],[],[],0.05)[0]: continue
        try: data=os.read(master,65536)
        except OSError as e:
            if e.errno==errno.EIO: break
            raise
        if not data: break
        output+=data
    print(json.dumps({'code':child.wait(timeout=1),'output':output.decode()}))
finally:
    if child.poll() is None: child.kill()
    child.wait()
    os.close(master)
`;
  const result = spawnSync("python3", ["-c", code, JSON.stringify(command)], { env, encoding: "utf8", timeout: 12000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("POSIX wrappers and runner use the same shared config, including BOM and XDG precedence", { skip: !posix }, t => {
  const f = fixture(t);
  f.config(f.env.AI_BATTERY_STATE_DIR, "right");
  f.config(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "top");
  assert.equal(readConfiguredBarPosition(f.env), "top");
  const result = spawnSync("python3", ["-c", "import runpy,sys; print(runpy.run_path(sys.argv[1])['read_bar_position']())", runner], {
    env: f.env, encoding: "utf8", timeout: 8000
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "top");

  const realDir = path.join(f.root, "real");
  const fakeRunner = path.join(f.root, "runner");
  f.write(fakeRunner, "#!/usr/bin/env python3\nimport json,sys\nprint(json.dumps(sys.argv[1:]))\nsys.exit(17)\n");
  fs.chmodSync(fakeRunner, 0o755);
  for (const name of ["claude", "agy"]) {
    f.write(path.join(realDir, name), '#!/bin/sh\nprintf "direct:%s\\n" "$*"\n');
    fs.chmodSync(path.join(realDir, name), 0o755);
  }
  const installed = installCliPositionWrappers({ runnerPath: fakeRunner, homeDir: f.root, platform: "linux" });
  const env = { ...f.env, PATH: [installed.dir, realDir, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  for (const name of ["claude", "agy"]) {
    const command = path.join(installed.dir, name);
    const result = inTerminal([command, "resume", "session with spaces"], env);
    assert.equal(result.code, 17, result.output);
    assert.deepEqual(JSON.parse(result.output), ["--provider", "all", "--", path.join(realDir, name), "resume", "session with spaces"]);
    const help = inTerminal([command, "--help"], env);
    assert.equal(help.code, 0, help.output);
    assert.match(help.output, /direct:--help/);
  }
  const xdg = path.join(f.root, "xdg");
  f.config(path.join(xdg, "ai-battery"), "left");
  const xdgEnv = { ...f.env, XDG_STATE_HOME: xdg, AI_BATTERY_STATE_DIR: "", AI_BATTERY_SHARED_USAGE_STATE_DIR: "" };
  assert.equal(readConfiguredBarPosition(xdgEnv), "left");
  assert.equal(inTerminal([path.join(installed.dir, "claude")], { ...env, ...xdgEnv, PATH: env.PATH }).code, 17);
});

test("registered pane profile and geometry survive coordination and resolve tab theme colors", t => {
  const f = fixture(t);
  const context = { window: 51, tab: "one", console: 100, ownerPid: process.pid, profileId: "{WSL-PROFILE}", paneRectKnown: true, paneLeft: 0, paneTop: 0, paneRight: 500, paneBottom: 800 };
  const root = path.join(f.root, "bars");
  registerAiSession({ root, context, provider: "claude", persistentOwner: true, now: 1000 });
  // Heartbeat without fresh paneRect preserves original geometry and registeredAt.
  registerAiSession({ root, context: { window: 51, tab: "one", console: 100, ownerPid: process.pid, profileId: "{WSL-PROFILE}" }, provider: "claude", persistentOwner: true, now: 3000 });
  const sessions = listActiveAiSessions({ root, context });
  assert.equal(sessions[0].provider, "claude");
  assert.equal(sessions[0].profileId, "{WSL-PROFILE}");
  assert.equal(sessions[0].paneRectKnown, true);
  assert.equal(sessions[0].paneLeft, 0);
  assert.equal(sessions[0].registeredAt, 1000);
  f.write(path.join(f.root, "Microsoft", "Windows Terminal", "settings.json"), JSON.stringify({
    defaultProfile: "{POWERSHELL}", profiles: { list: [
      { guid: "{POWERSHELL}", colorScheme: "Campbell Powershell" },
      { guid: "{WSL-PROFILE}", colorScheme: "Ubuntu" }
    ] }
  }));
  const colorMap = readWtProfileColorMap({ LOCALAPPDATA: f.root });
  assert.equal(resolveTabThemeColors(sessions, colorMap).background, "#300A24");
});

test("in-terminal Leader-Pane coordination keeps exactly one edge bar across all four positions without extra panes or HUDs", t => {
  const f = fixture(t);
  const base = { window: 51, tab: "one", ownerPid: process.pid, persistentOwner: true, foreground: false, visible: false };
  const leftPane = { ...base, console: 101, paneRectKnown: true, paneLeft: 0, paneTop: 0, paneRight: 500, paneBottom: 800 };
  const rightPane = { ...base, console: 202, paneRectKnown: true, paneLeft: 504, paneTop: 0, paneRight: 1000, paneBottom: 800 };
  const topPane = { ...base, console: 303, paneRectKnown: true, paneLeft: 0, paneTop: 0, paneRight: 1000, paneBottom: 400 };
  const bottomPane = { ...base, console: 404, paneRectKnown: true, paneLeft: 0, paneTop: 404, paneRight: 1000, paneBottom: 800 };

  const decide = (ctx, position, extraEnv = {}) => paneUsageDecision("codex", {
    env: { ...f.env, AI_BATTERY_BAR_POSITION: position, AI_BATTERY_SPLIT_BACKEND: "in-terminal", ...extraEnv },
    platform: "win32",
    isAlive: () => true,
    resolveContext: () => ctx,
    resolveTrigger: () => { throw new Error("No WT shortcut or extra pane should be triggered in in-terminal mode"); }
  });

  // Single pane always keeps its own bar.
  const solo = decide(leftPane, "left");
  assert.equal(solo.showUsage, true);
  assert.equal(solo.sharedBar, false);

  // Opening a second pane on the right: for `left`, leftPane leads and rightPane hides its duplicate bar.
  const rightOnLeftMode = decide(rightPane, "left");
  assert.equal(rightOnLeftMode.showUsage, false);
  assert.equal(rightOnLeftMode.coordinated, true);
  assert.equal(rightOnLeftMode.sharedBar, true);
  assert.equal(rightOnLeftMode.leaderConsole, 101);

  const leftOnLeftMode = decide(leftPane, "left");
  assert.equal(leftOnLeftMode.showUsage, true);
  assert.equal(leftOnLeftMode.coordinated, true);
  assert.equal(leftOnLeftMode.isLeader, true);

  // Switching position to `right`: rightPane becomes the sole leader, leftPane hides.
  assert.equal(decide(rightPane, "right").showUsage, true);
  assert.equal(decide(leftPane, "right").showUsage, false);

  // `split off` restores individual bars on both panes.
  f.write(path.join(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "display-config.json"),
    JSON.stringify({ version: 1, barPosition: "left", splitBar: "off" }));
  assert.equal(decide(leftPane, "left").showUsage, true);
  assert.equal(decide(rightPane, "left").showUsage, true);

  // Re-enabling `auto` and closing leftPane: rightPane immediately restores its own bar.
  f.write(path.join(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "display-config.json"),
    JSON.stringify({ version: 1, barPosition: "left", splitBar: "auto" }));
  unregisterAiSession({ root: leftOnLeftMode.root, context: leftPane });
  const afterClose = decide(rightPane, "left");
  assert.equal(afterClose.showUsage, true);
  assert.equal(afterClose.coordinated, false);

  // Top/bottom split geometry election.
  assert.equal(selectSharedBarLeader([topPane, bottomPane], "top").console, 303);
  assert.equal(selectSharedBarLeader([topPane, bottomPane], "bottom").console, 404);
  // Explicit legacy WT shared bar lease still suppresses individual panes if manually invoked.
  claimSharedBar({ root: leftOnLeftMode.root, context: rightPane });
  assert.equal(decide(rightPane, "left").showUsage, false);
});

test("WSL setup can build and reuse its Windows pane helper without a PowerShell installation step", { skip: !isWsl() }, t => {
  const f = fixture(t);
  const env = { ...f.env, AI_BATTERY_DATA_DIR: path.join(f.root, "helper"), WT_SESSION: "fixture" };
  assert.equal(preparePaneContextHelper(env, { wslBridge: true, build: false }).ready, false);
  const built = preparePaneContextHelper(env, { wslBridge: true });
  assert.equal(built.ready, true, built.reason);
  assert.equal(built.built, true);
  const reused = preparePaneContextHelper(env, { wslBridge: true, build: false });
  assert.equal(reused.ready, true);
  assert.equal(reused.built, false);
});

test("shared snapshot counts distinct live AI panes and observes split mode changes", { skip: !posix }, t => {
  const f = fixture(t);
  const root = path.join(f.root, "bars");
  const context = { window: 51, tab: "one" };
  const state = Buffer.from(JSON.stringify({ root, context })).toString("base64");
  const configFile = path.join(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "display-config.json");
  f.write(configFile, JSON.stringify({ version: 1, providers: { codex: false, claude: false, antigravity: false }, splitBar: "auto", splitBarPosition: "right" }));
  for (const console of [1, 2]) registerAiSession({ root, context: { ...context, console, ownerPid: process.pid }, provider: "claude" });
  registerAiSession({ root, context: { ...context, tab: "other", console: 3, ownerPid: process.pid }, provider: "codex" });
  registerAiSession({ root, context: { ...context, console: 4, ownerPid: 99999999 }, provider: "claude", persistentOwner: true });
  const snapshot = () => {
    const result = spawnSync(process.execPath, [cli, "--shared-bar-state", state], { env: f.env, encoding: "utf8", timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(snapshot().sharedBar, { sessionCount: 2, mode: "auto", position: "right" });
  f.write(configFile, JSON.stringify({ version: 1, providers: { codex: false, claude: false, antigravity: false }, splitBar: "off", barPosition: "top" }));
  assert.deepEqual(snapshot().sharedBar, { sessionCount: 2, mode: "off", position: "top" });
});

test("POSIX top and side bars survive a child's absolute cursor moves and full-screen clears", { skip: !posix }, async t => {
  const f = fixture(t);
  const meter = path.join(f.root, "meter.py");
  f.write(meter, "#!/usr/bin/env python3\nprint('Codex 80% │ 5h 12:34 ┃ Claude 70%')\n");
  fs.chmodSync(meter, 0o755);
  const child = "import os,time; [(os.write(1,b'\\x1b[H\\x1b[2JCHILD'),time.sleep(0.25)) for _ in range(5)]";
  for (const position of ["top", "left", "right"]) {
    const result = inTerminal(["python3", runner, "--", "python3", "-c", child], {
      ...f.env, AI_BATTERY_BAR_POSITION: position, AI_BATTERY_BIN: meter
    });
    assert.equal(result.code, 0, result.output);
    const host = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    try {
      // Inspect the final composed screen before returning to the user's shell.
      const output = result.output.slice(0, result.output.lastIndexOf("\x1b[?1049l"));
      await new Promise(resolve => host.write(output, resolve));
      const line = row => host.buffer.active.getLine(row).translateToString(true);
      if (position === "top") {
        assert.match(line(0), /Codex 80%/);
        assert.match(line(1), /^CHILD/);
      } else {
        assert.match(line(0), /CDX/);
        assert.match(line(0), /CHILD/);
        const childColumn = position === "left" ? 6 : 0;
        assert.equal(host.buffer.active.getLine(0).getCell(childColumn).isBgDefault(), true);
      }
    } finally { host.dispose(); }
  }
});

test("WT color map supports short/ARGB hex colors and dark Campbell default for unspecified profiles", t => {
  const f = fixture(t);
  f.write(path.join(f.root, "Microsoft", "Windows Terminal", "settings.json"), JSON.stringify({
    defaultProfile: "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}",
    profiles: {
      list: [
        { guid: "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}", name: "Windows PowerShell" },
        { guid: "{short-hex}", background: "#123", foreground: "#FFABCDEF" }
      ]
    }
  }));
  const colorMap = readWtProfileColorMap({ LOCALAPPDATA: f.root });
  assert.deepEqual(colorMap.defaultColors, { background: "#0C0C0C", foreground: "#CCCCCC" });
  assert.deepEqual(colorMap.byGuid.get("{short-hex}"), { background: "#112233", foreground: "#ABCDEF" });
});

test("Windows CLI position wrappers install in dedicated LOCALAPPDATA bin dir and migrate legacy wrappers", t => {
  const f = fixture(t);
  const localAppData = path.join(f.root, "LocalAppData");
  const legacyDir = path.join(f.root, ".local", "bin");
  f.write(path.join(legacyDir, "claude.cmd"), "@echo off\r\nrem AI_BATTERY_MANAGED_CLI_WRAPPER=1\r\n");
  f.write(path.join(legacyDir, "claude.cmd.ai-battery.cjs"), "// AI_BATTERY_MANAGED_CLI_WRAPPER=1\n");
  const res = installCliPositionWrappers({
    runnerPath: path.join(f.root, "runner.js"),
    homeDir: f.root,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData }
  });
  assert.equal(res.dir, path.join(localAppData, "ai-battery", "bin"));
  assert.equal(fs.existsSync(path.join(localAppData, "ai-battery", "bin", "claude.cmd")), true);
  assert.equal(fs.existsSync(path.join(localAppData, "ai-battery", "bin", "agy.cmd")), true);
  assert.equal(fs.existsSync(path.join(legacyDir, "claude.cmd")), false);
  assert.equal(fs.existsSync(path.join(legacyDir, "claude.cmd.ai-battery.cjs")), false);
});

test("symlinked terminal-compositor.js resolves --bar-position and setup --position persists config", { skip: !posix }, t => {
  const f = fixture(t);
  f.config(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "left");
  const realCompositor = fileURLToPath(new URL("../bin/terminal-compositor.js", import.meta.url));
  const linkPath = path.join(f.root, "terminal-compositor-link.js");
  fs.symlinkSync(realCompositor, linkPath);
  const posRes = spawnSync(process.execPath, [linkPath, "--bar-position"], { env: f.env, encoding: "utf8", timeout: 5000 });
  assert.equal(posRes.status, 0, posRes.stderr);
  assert.equal(posRes.stdout.trim(), "left");

  const setupRes = spawnSync(process.execPath, [cli, "setup", "claude", "--position", "top", "--json"], { env: f.env, encoding: "utf8", timeout: 8000 });
  assert.equal(setupRes.status, 0, setupRes.stderr + setupRes.stdout);
  assert.equal(readConfiguredBarPosition(f.env), "top");
});

test("split layout (left 1, right stacked 2) coordinates full-window edge slices even with stale pre-split rects", t => {
  const f = fixture(t);
  const base = { window: 77, tab: "main", ownerPid: process.pid, persistentOwner: true, foreground: false, visible: false };
  // Left pane originally opened full-width (paneRight=1440) before right panes split off.
  const leftPane = { ...base, console: 11, paneRectKnown: true, paneLeft: 0, paneTop: 0, paneRight: 1440, paneBottom: 800 };
  // Right-top originally opened full-height (paneBottom=800) before right-bottom split below it.
  const rightTop = { ...base, console: 22, paneRectKnown: true, paneLeft: 720, paneTop: 0, paneRight: 1440, paneBottom: 800 };
  const rightBot = { ...base, console: 33, paneRectKnown: true, paneLeft: 720, paneTop: 400, paneRight: 1440, paneBottom: 800 };

  const decide = (ctx, position, cols, rows, extra = {}) => paneUsageDecision("codex", {
    cols,
    rows,
    env: { ...f.env, AI_BATTERY_BAR_POSITION: position, ...(extra.env || {}) },
    platform: "win32",
    isAlive: () => true,
    resolveContext: () => ctx,
    resolveTrigger: extra.resolveTrigger || (() => null),
    ...(extra.triggerAttach ? { triggerAttach: extra.triggerAttach } : {})
  });

  // Register all three panes with live post-split dimensions.
  decide(leftPane, "right", 80, 40);
  decide(rightTop, "right", 80, 20);
  decide(rightBot, "right", 80, 20);

  // Right position: left hides; rightTop and rightBot share the full 40-row right window edge.
  const dLeft = decide(leftPane, "right", 80, 40);
  const dTop = decide(rightTop, "right", 80, 20);
  const dBot = decide(rightBot, "right", 80, 20);
  assert.equal(dLeft.showUsage, false);
  assert.equal(dLeft.barSlice, null);
  assert.equal(dTop.showUsage, true);
  assert.deepEqual(dTop.barSlice, { offset: 0, length: 20, total: 40, index: 0, count: 2 });
  assert.equal(dBot.showUsage, true);
  assert.deepEqual(dBot.barSlice, { offset: 20, length: 20, total: 40, index: 1, count: 2 });

  // Left position: only leftPane spans the left edge (single pane, no slice).
  assert.equal(decide(leftPane, "left", 80, 40).showUsage, true);
  assert.equal(decide(leftPane, "left", 80, 40).barSlice, null);
  assert.equal(decide(rightTop, "left", 80, 20).showUsage, false);
  assert.equal(decide(rightBot, "left", 80, 20).showUsage, false);

  // Bottom/top with no WT trigger (or AI_BATTERY_SPLIT_BACKEND=in-terminal) falls back cleanly to horizontal edge slicing.
  assert.equal(decide(rightTop, "bottom", 80, 20).showUsage, false);
  assert.deepEqual(decide(leftPane, "bottom", 80, 40).barSlice, { offset: 0, length: 80, total: 160, index: 0, count: 2 });
  assert.deepEqual(decide(rightBot, "bottom", 80, 20).barSlice, { offset: 80, length: 80, total: 160, index: 1, count: 2 });

  assert.equal(decide(rightBot, "top", 80, 20).showUsage, false);
  assert.deepEqual(decide(leftPane, "top", 80, 40).barSlice, { offset: 0, length: 80, total: 160, index: 0, count: 2 });
  assert.deepEqual(decide(rightTop, "top", 80, 20).barSlice, { offset: 80, length: 80, total: 160, index: 1, count: 2 });

  // Default mode WITH a valid WT trigger auto-attaches the native WT root-split bar pane outside all AI panes for every position.
  for (const pos of ["right", "bottom"]) {
    let triggerCalls = 0;
    const fgPane = { ...rightBot, foreground: true, tab: `wt-${pos}` };
    const peerA = { ...leftPane, tab: `wt-${pos}` };
    const peerB = { ...rightTop, tab: `wt-${pos}` };
    decide(peerA, pos, 80, 40);
    decide(peerB, pos, 80, 20);
    const attached = decide(fgPane, pos, 80, 20, {
      resolveTrigger: () => ({ key: "f24", vk: 135 }),
      triggerAttach: () => { triggerCalls += 1; return true; }
    });
    assert.equal(triggerCalls, 1, `expected WT root-split auto-attach for ${pos}`);
    assert.equal(attached.showUsage, true);
    // Once the root-split WT bar claims its lease, ALL AI panes hide their internal bars.
    claimSharedBar({ root: attached.root, context: fgPane });
    assert.equal(decide(peerA, pos, 80, 40).showUsage, false);
    assert.equal(decide(peerB, pos, 80, 20).showUsage, false);
    assert.equal(decide(fgPane, pos, 80, 20).showUsage, false);
  }

  // Direct unit check on selectSharedBarEdgeGroup fallback when pane rects are absent.
  const noRect = selectSharedBarEdgeGroup(
    [{ console: 1, registeredAt: 10 }, { console: 2, registeredAt: 20 }],
    "right",
    { currentConsole: 2, currentRows: 24 }
  );
  assert.equal(noRect.edgeSessions.length, 1);
  assert.equal(noRect.isEdgeMember, true);
});

test("barPosition off hides battery rows while keeping headers, HUD cache, and direct runner execution", t => {
  const f = fixture(t);

  // config --position off persists off and split off still disables splitBar mode
  const cfgRes = spawnSync(process.execPath, [cli, "config", "--position", "off", "--json"], { env: f.env, encoding: "utf8", timeout: 8000 });
  assert.equal(cfgRes.status, 0, cfgRes.stderr);
  const cfg = JSON.parse(cfgRes.stdout);
  assert.equal(cfg.barPosition, "off");
  assert.equal(cfg.splitBarPosition, "off");
  assert.equal(readConfiguredBarPosition(f.env), "off");

  const splitOffRes = spawnSync(process.execPath, [cli, "split", "off", "--json"], { env: f.env, encoding: "utf8", timeout: 8000 });
  assert.equal(splitOffRes.status, 0, splitOffRes.stderr);
  assert.equal(JSON.parse(splitOffRes.stdout).mode, "off");

  const badSplitPos = spawnSync(process.execPath, [cli, "split", "position", "off"], { env: f.env, encoding: "utf8", timeout: 8000 });
  assert.equal(badSplitPos.status, 1);

  // paneUsageDecision suppresses both per-pane usage and shared-bar auto-attach when barPosition is off
  let triggerCalls = 0;
  const offDecision = paneUsageDecision("codex", {
    env: { ...f.env, AI_BATTERY_BAR_POSITION: "off" },
    platform: "win32",
    isAlive: () => true,
    resolveContext: () => ({ window: 9, tab: "t", console: 1, paneCount: 2, foreground: true, ownerPid: process.pid }),
    resolveTrigger: () => ({ key: "f24", vk: 135 }),
    triggerAttach: () => { triggerCalls += 1; return true; }
  });
  assert.equal(offDecision.showUsage, false);
  assert.equal(triggerCalls, 0);

  // capture-claude: updates HUD cache and prints only the 1st header row (no battery row)
  const claudePayload = JSON.stringify({
    session_id: "sess-off-1",
    model: { display_name: "Claude Sonnet" },
    workspace: { current_dir: f.root },
    context_window: { remaining_percentage: 82 },
    rate_limits: { five_hour: { used_percentage: 25, resets_at: Math.floor(Date.now() / 1000) + 3600 } }
  });
  const claudeCap = spawnSync(process.execPath, [cli, "capture-claude", "--no-color"], {
    env: f.env, input: claudePayload, encoding: "utf8", timeout: 8000
  });
  assert.equal(claudeCap.status, 0, claudeCap.stderr);
  const claudeLines = claudeCap.stdout.trim().split("\n").filter(Boolean);
  assert.equal(claudeLines.length, 1, `expected only header line, got: ${claudeCap.stdout}`);
  assert.match(claudeLines[0], /Claude Sonnet/);
  assert.doesNotMatch(claudeCap.stdout, /75%/);
  const claudeCache = JSON.parse(fs.readFileSync(path.join(f.env.AI_BATTERY_SHARED_USAGE_STATE_DIR, "claude-statusline.json"), "utf8"));
  assert.equal(claudeCache.rateLimits.fiveHour.used_percentage, 25);

  // capture-antigravity: updates HUD cache and prints only the 1st header row (no battery row)
  const agyPayload = JSON.stringify({
    session_id: "agy-off-1",
    model: { id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro" },
    workspace: { current_dir: f.root },
    context_window: { remaining_percentage: 91 },
    quota: { "gemini_5h": { remaining_fraction: 0.64, reset_in_seconds: 3600 } }
  });
  const agyCap = spawnSync(process.execPath, [cli, "capture-antigravity", "--no-color"], {
    env: f.env, input: agyPayload, encoding: "utf8", timeout: 8000
  });
  assert.equal(agyCap.status, 0, agyCap.stderr);
  const agyLines = agyCap.stdout.trim().split("\n").filter(Boolean);
  assert.equal(agyLines.length, 1, `expected only header line, got: ${agyCap.stdout}`);
  assert.match(agyLines[0], /Gemini 2\.5 Pro/);
  assert.doesNotMatch(agyCap.stdout, /64%/);
  const agyCache = JSON.parse(fs.readFileSync(path.join(f.env.AI_BATTERY_STATE_DIR, "antigravity-statusline.json"), "utf8"));
  assert.equal(agyCache.percentRemaining, 64);

  // HUD snapshot (--json) still receives live Claude and Gemini percentages when barPosition is off
  const hudSnapshot = spawnSync(process.execPath, [cli, "--json"], { env: f.env, encoding: "utf8", timeout: 8000 });
  assert.equal(hudSnapshot.status, 0, hudSnapshot.stderr);
  const results = JSON.parse(hudSnapshot.stdout).results;
  assert.equal(results.find(r => r.provider === "claude")?.percentRemaining, 75);
  assert.equal(results.find(r => r.provider === "antigravity")?.percentRemaining, 64);

  // POSIX ai-battery-run execs child directly (even without a TTY) when barPosition is off
  if (posix) {
    const runRes = spawnSync(runner, ["--", process.execPath, "-e", "console.log('DIRECT_OK')"], {
      env: f.env, encoding: "utf8", timeout: 8000
    });
    assert.equal(runRes.status, 0, runRes.stderr);
    assert.equal(runRes.stdout.trim(), "DIRECT_OK");
  }
});
