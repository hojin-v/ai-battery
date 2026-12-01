import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import EventEmitter from "node:events";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  claimSharedBar,
  heartbeatSharedBar,
  isSharedBarActive,
  releaseSharedBar,
  sharedBarLeasePath
} from "../lib/core/shared-bar.js";
import {
  WT_ATTACH_ACTION_ID,
  WT_BAR_PROFILE_GUID,
  WT_BAR_PROFILE_NAME,
  WT_NEW_TAB_ACTION_ID,
  buildWtFragment,
  diagnoseWtFragment,
  installWtFragment,
  readDefaultProfileAppearance,
  removeWtFragment,
  wtFragmentPath
} from "../lib/platforms/windows/wt-fragment.js";
import {
  BAR_ENTER_SEQUENCE,
  BAR_EXIT_SEQUENCE,
  buildWtLaunchArgs,
  evaluateSplitLifecycle,
  formatBarFrame,
  handleBarInputChunk,
  runSharedBar,
  shouldAutoExitOnResize
} from "../lib/platforms/windows/wt-bar.js";
import { cleanupBatteryArtifacts } from "../lib/core/uninstall.js";

test("shared-bar lease coordinates upper panes only while a native bar is alive in the same tab", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-shared-bar-"));
  try {
    const tabA = { window: 1001, tab: "42-10-1" };
    const tabB = { window: 1001, tab: "42-10-2" };
    const otherWindow = { window: 2002, tab: "42-10-1" };
    const alivePids = new Set([5001]);
    const isAlive = pid => alivePids.has(pid);

    assert.equal(isSharedBarActive({ root, context: tabA, now: 1000, isAlive }).active, false);

    const claimed = claimSharedBar({ root, context: tabA, pid: 5001, startedAt: "t1", now: 1000, isAlive });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.leaseFile, sharedBarLeasePath(root, tabA));

    // Active in tabA, isolated from tabB and otherWindow.
    assert.equal(isSharedBarActive({ root, context: tabA, now: 2000, isAlive }).active, true);
    assert.equal(isSharedBarActive({ root, context: tabB, now: 2000, isAlive }).active, false);
    assert.equal(isSharedBarActive({ root, context: otherWindow, now: 2000, isAlive }).active, false);

    // A second bar launched in the same tab sees already-active and does not overwrite.
    const dup = claimSharedBar({ root, context: tabA, pid: 5002, startedAt: "t2", now: 3000, isAlive });
    assert.equal(dup.claimed, false);
    assert.equal(dup.reason, "already-active");

    // Heartbeat extends liveness past stale window.
    assert.equal(heartbeatSharedBar({ leaseFile: claimed.leaseFile, pid: 5001, startedAt: "t1", now: 14000 }), true);
    assert.equal(isSharedBarActive({ root, context: tabA, now: 20000, isAlive }).active, true);

    // Stale heartbeat automatically restores upper pane usage rows.
    assert.equal(isSharedBarActive({ root, context: tabA, now: 35000, isAlive }).active, false);

    // Dead PID also immediately restores upper pane usage rows and allows takeover.
    alivePids.delete(5001);
    assert.equal(isSharedBarActive({ root, context: tabA, now: 15000, isAlive }).active, false);

    alivePids.add(5003);
    const takeover = claimSharedBar({ root, context: tabA, pid: 5003, startedAt: "t3", now: 16000, isAlive });
    assert.equal(takeover.claimed, true);
    assert.equal(isSharedBarActive({ root, context: tabA, now: 17000, isAlive }).ownerPid, 5003);

    // Clean release removes the lease file.
    assert.equal(releaseSharedBar({ leaseFile: takeover.leaseFile, pid: 5003, startedAt: "t3" }), true);
    assert.equal(isSharedBarActive({ root, context: tabA, now: 17000, isAlive }).active, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("WT JSON Fragment registers hidden bar profile, root-split multipleActions, mirrors theme, and uninstalls cleanly", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-wt-fragment-"));
  try {
    const localAppData = path.join(tempRoot, "LocalAppData");
    const wtSettings = path.join(localAppData, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json");
    fs.mkdirSync(path.dirname(wtSettings), { recursive: true });
    fs.writeFileSync(wtSettings, `{
      // User comment in WT settings.json
      "defaultProfile": "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}",
      "profiles": {
        "list": [
          {
            "guid": "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}",
            "name": "Windows PowerShell",
            "colorScheme": "One Half Dark",
            "opacity": 92,
            "useAcrylic": true,
            "font": { "face": "Cascadia Mono NF", "size": 12 },
          }
        ]
      }
    }`, "utf8");
    const originalSettingsBytes = fs.readFileSync(wtSettings, "utf8");

    const appearance = readDefaultProfileAppearance(wtSettings);
    assert.equal(appearance.colorScheme, "One Half Dark");
    assert.equal(appearance.opacity, 92);
    assert.equal(appearance.useAcrylic, true);
    assert.equal(appearance.fontFace, "Cascadia Mono NF");

    const env = { LOCALAPPDATA: localAppData };
    const installed = installWtFragment({
      env,
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\Users\\test user\\ai-battery\\bin\\ai-battery.js"
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.fragmentPath, wtFragmentPath(env));
    // Never modifies the user's settings.json.
    assert.equal(fs.readFileSync(wtSettings, "utf8"), originalSettingsBytes);

    const parsed = JSON.parse(fs.readFileSync(installed.fragmentPath, "utf8"));
    assert.equal(parsed.profiles.length, 1);
    const barProfile = parsed.profiles[0];
    assert.equal(barProfile.guid, WT_BAR_PROFILE_GUID);
    assert.equal(barProfile.name, WT_BAR_PROFILE_NAME);
    assert.equal(barProfile.hidden, true);
    assert.equal(barProfile.scrollbarState, "hidden");
    assert.equal(barProfile.closeOnExit, "always");
    assert.equal(barProfile.suppressApplicationTitle, true);
    assert.equal(barProfile.colorScheme, "One Half Dark");
    assert.equal(barProfile.font.face, "Cascadia Mono NF");
    assert.equal(barProfile.font.size, 12);
    assert.match(barProfile.commandline, /node\.exe".*ai-battery\.js" bar$/);

    const attach = parsed.actions.find(a => a.id === WT_ATTACH_ACTION_ID);
    assert.ok(attach);
    assert.equal(attach.command.action, "multipleActions");
    assert.equal(attach.command.actions[0].action, "moveFocus");
    assert.equal(attach.command.actions[0].direction, "parent");
    assert.ok(attach.command.actions.some(a => a.action === "splitPane" && a.split === "down" && a.profile === WT_BAR_PROFILE_NAME));
    assert.ok(attach.command.actions.some(a => a.action === "resizePane" && a.direction === "down"));
    assert.equal(attach.command.actions.at(-1).action, "moveFocus");
    assert.equal(attach.command.actions.at(-1).direction, "previous");

    const newTab = parsed.actions.find(a => a.id === WT_NEW_TAB_ACTION_ID);
    assert.ok(newTab);
    assert.equal(newTab.command.actions[0].action, "newTab");

    const diag = diagnoseWtFragment({ env });
    assert.equal(diag.installed, true);
    assert.equal(diag.valid, true);

    const removed = removeWtFragment({ env });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(installed.fragmentPath), false);
    assert.equal(fs.readFileSync(wtSettings, "utf8"), originalSettingsBytes);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("native bar renderer handles synchronized framing, focus bounce, auto-exit heuristic, and clean teardown", async () => {
  const frame = formatBarFrame("Codex 71% · Claude 84%", 120);
  assert.ok(frame.startsWith("\x1b[?2026h"));
  assert.ok(frame.includes("\x1b[1;1HCodex 71% · Claude 84%\x1b[0m\x1b[K"));
  assert.ok(frame.includes("\x1b[2;1H\x1b[2K"));
  assert.ok(frame.endsWith("\x1b[?2026l"));

  // Auto-exit heuristic: stays open on normal window maximize (2 -> 3-4 rows),
  // exits when all sibling panes close and bar expands to full tab height.
  assert.equal(shouldAutoExitOnResize({ initialRows: 2, currentRows: 2, windowClientHeight: 800 }), false);
  assert.equal(shouldAutoExitOnResize({ initialRows: 2, currentRows: 4, windowClientHeight: 1080 }), false);
  assert.equal(shouldAutoExitOnResize({ initialRows: 2, currentRows: 35, windowClientHeight: 800 }), true);
  assert.equal(shouldAutoExitOnResize({ initialRows: 2, currentRows: 24, windowClientHeight: 0 }), true);

  let bounced = 0;
  let quit = 0;
  assert.equal(handleBarInputChunk("\x1b[I", { onFocusIn: () => { bounced += 1; }, onQuit: () => { quit += 1; } }), "focus-in");
  assert.equal(bounced, 1);
  assert.equal(quit, 0);
  assert.equal(handleBarInputChunk("q", { onFocusIn: () => { bounced += 1; }, onQuit: () => { quit += 1; } }), "quit");
  assert.equal(quit, 1);

  assert.deepEqual(
    buildWtLaunchArgs({ attachCurrent: false }),
    ["-w", "0", "new-tab", ";", "split-pane", "-H", "-s", "0.08", "-p", WT_BAR_PROFILE_GUID, ";", "move-focus", "up"]
  );
  assert.throws(() => buildWtLaunchArgs({ attachCurrent: true }), /command palette/);

  // End-to-end bar lifecycle with fake streams and real lease directory.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-run-"));
  try {
    const stdout = Object.assign(new EventEmitter(), {
      columns: 120,
      rows: 2,
      writes: [],
      write(chunk) { this.writes.push(chunk); return true; }
    });
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode(value) { this.isRaw = value; },
      resume() {},
      pause() {}
    });
    let focusBounces = 0;
    const context = { window: 9090, tab: "tab-runtime-1", startedAt: "ticks-1", clientHeight: 700 };

    const running = runSharedBar({
      intervalSeconds: 10,
      renderLine: (cols) => `Shared Bar (${cols})`,
      stdout,
      stdin,
      env: { AI_BATTERY_STATE_DIR: stateDir },
      resolveContext: () => context,
      bounceFocus: () => { focusBounces += 1; }
    });

    // Lease is active while bar runs.
    const leaseRoot = path.join(stateDir, "shared-bars");
    assert.equal(isSharedBarActive({ root: leaseRoot, context }).active, true);
    assert.equal(stdout.writes[0], BAR_ENTER_SEQUENCE);
    assert.ok(stdout.writes[1].includes("Shared Bar (120)"));

    // Focus-in triggers bounce.
    stdin.emit("data", "\x1b[I");
    assert.equal(focusBounces, 1);

    // Pressing q cleanly exits, restores terminal, and releases lease.
    stdin.emit("data", "q");
    const result = await running;
    assert.equal(result.reason, "user-quit");
    assert.equal(stdout.writes.at(-1), BAR_EXIT_SEQUENCE);
    assert.equal(isSharedBarActive({ root: leaseRoot, context }).active, false);

    // Uninstall artifact cleanup removes shared-bars state cleanly.
    const cleaned = cleanupBatteryArtifacts({ roots: [stateDir], home: os.tmpdir() });
    assert.equal(cleaned.errors.length, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("evaluateSplitLifecycle closes bar when split ends or last pane closes without affecting other tabs", () => {
  // New tab launched with bar before splitting: stays open (paneCount = 2, never saw split yet).
  let state = evaluateSplitLifecycle({ myTab: "tab-1", selectedTab: "tab-1", paneCount: 2, hadMultipleWorkPanes: false });
  assert.equal(state.shouldExit, false);
  assert.equal(state.hadMultipleWorkPanes, false);

  // User splits top pane -> 3 panes (2 work + 1 bar): stays open and records split.
  state = evaluateSplitLifecycle({ myTab: "tab-1", selectedTab: "tab-1", paneCount: 3, hadMultipleWorkPanes: state.hadMultipleWorkPanes });
  assert.equal(state.shouldExit, false);
  assert.equal(state.hadMultipleWorkPanes, true);

  // User switches to another tab (tab-2 has only 1 pane): must NOT close tab-1's bar.
  const otherTab = evaluateSplitLifecycle({ myTab: "tab-1", selectedTab: "tab-2", paneCount: 1, hadMultipleWorkPanes: state.hadMultipleWorkPanes });
  assert.equal(otherTab.shouldExit, false);

  // User returns to tab-1 and closes one split pane (paneCount drops 3 -> 2): bar exits -> original single-pane display returns.
  const splitEnded = evaluateSplitLifecycle({ myTab: "tab-1", selectedTab: "tab-1", paneCount: 2, hadMultipleWorkPanes: state.hadMultipleWorkPanes });
  assert.equal(splitEnded.shouldExit, true);
  assert.equal(splitEnded.reason, "split-ended");

  // All work panes closed (paneCount = 1): bar always exits.
  const allClosed = evaluateSplitLifecycle({ myTab: "tab-1", selectedTab: "tab-1", paneCount: 1, hadMultipleWorkPanes: false });
  assert.equal(allClosed.shouldExit, true);
  assert.equal(allClosed.reason, "last-pane-closed");
});

test("buildWtFragment produces valid structure with custom splitSize and defaults", () => {
  const fragment = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js" });
  assert.equal(fragment.profiles[0].padding, "16, 5, 12, 5");
  assert.equal(fragment.actions.length, 2);
});

test("bar clipping counts colored screen cells and keeps ANSI sequences complete", () => {
  const frame = formatBarFrame("\x1b[97mCodex\x1b[0m \x1b[32m❚❚❚❚❚\x1b[0m 81% · Gemini 60%", 26);
  assert.match(frame, /81% · Gemini/);
  assert.doesNotMatch(frame, /Gemini 60%/);
  const wide = formatBarFrame("\x1b[32m한글한글한글\x1b[0m", 10);
  assert.match(wide, /한글한글\x1b\[0m/);
});


test("unresolved tab identity never hides an AI pane in another tab", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-tab-"));
  try {
    claimSharedBar({ root, context: { window: 100, tab: "one" }, pid: process.pid });
    assert.equal(isSharedBarActive({ root, context: { window: 100, tab: "" } }).active, false);
    assert.equal(claimSharedBar({ root, context: { window: 100 } }).claimed, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("setup and reset preserve user edits to the managed Terminal fragment", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-edits-"));
  try {
    const env = { LOCALAPPDATA: root };
    const first = installWtFragment({ env, nodePath: "node.exe", cliPath: "battery.js" });
    const value = JSON.parse(fs.readFileSync(first.fragmentPath, "utf8"));
    value.profiles[0].font = { size: 16 };
    const edited = JSON.stringify(value);
    fs.writeFileSync(first.fragmentPath, edited);
    assert.equal(installWtFragment({ env, cliPath: "next.js" }).ok, false);
    assert.equal(removeWtFragment({ env }).retained, true);
    assert.equal(fs.readFileSync(first.fragmentPath, "utf8"), edited);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("simultaneous native bar launches select one lease owner", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-race-"));
  try {
    const moduleUrl = new URL("../lib/core/shared-bar.js", import.meta.url).href;
    const code = `import {claimSharedBar} from ${JSON.stringify(moduleUrl)};
      console.log(JSON.stringify(claimSharedBar({root:${JSON.stringify(root)},context:{window:77,tab:'one'},isAlive:()=>true})));`;
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true });
      let text = "";
      child.stdout.on("data", data => { text += data; });
      child.on("error", reject);
      child.on("exit", status => { try { assert.equal(status, 0); resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    })));
    assert.equal(results.filter(value => value.claimed).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the previous worktree fragment is backed up before migration", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-migrate-"));
  try {
    const env = { LOCALAPPDATA: root };
    const file = wtFragmentPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = JSON.stringify(buildWtFragment({ nodePath: "node.exe", cliPath: "C:\\Projects\\ai-battery-shared-bar\\bin\\ai-battery.js" }));
    fs.writeFileSync(file, original);
    const installed = installWtFragment({ env, cliPath: "next.js" });
    assert.equal(installed.ok, true);
    assert.equal(fs.readFileSync(installed.backupPath, "utf8"), original);
    assert.equal(removeWtFragment({ env }).removed, true);
    assert.equal(fs.existsSync(installed.backupPath), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
