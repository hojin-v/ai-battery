import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import EventEmitter from "node:events";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  diagnosePaneContextHelper,
  isPaneSharedBarActive,
  paneUsageDecision,
  preparePaneContextHelper,
  readConfiguredSplitBarMode,
  resolveSplitBarMode
} from "../lib/platforms/windows/shared-bar-platform.js";
import {
  claimAutoAttachTrigger,
  listActiveAiSessions,
  listWindowSharedBarLeases,
  markSharedBarDismissed,
  migrateSharedBarTab,
  registerAiSession,
  resolveMigratedTab,
  unregisterAiSession,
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
  buildWtFragment,
  diagnoseWtFragment,
  installWtFragment,
  ensureWtTriggerKeybinding,
  readWtTriggerKeybinding,
  removeWtTriggerKeybinding,
  readDefaultProfileAppearance,
  readWtProfileColorMap,
  removeWtFragment,
  updateWtFragmentPosition,
  wtFragmentPath
} from "../lib/platforms/windows/wt-fragment.js";
import {
  BAR_ENTER_SEQUENCE,
  BAR_EXIT_SEQUENCE,
  evaluateSplitLifecycle,
  formatBarFrame,
  formatVerticalBarFrame,
  formatVerticalStatusLines,
  handleBarInputChunk,
  oscThemeSequence,
  resolveTabAntigravityAccount,
  resolveTabThemeColors,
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
    assert.equal(installed.autoTriggerKey, "f24");
    assert.equal(readWtTriggerKeybinding(env)?.vk, 0x87);
    assert.match(fs.readFileSync(wtSettings, "utf8"), /User comment in WT settings/);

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

    assert.equal(parsed.actions.length, 1);
    const attach = parsed.actions.find(a => a.id === WT_ATTACH_ACTION_ID);
    assert.ok(attach);
    assert.equal(attach.command.action, "multipleActions");
    assert.equal(attach.command.actions[0].action, "moveFocus");
    assert.equal(attach.command.actions[0].direction, "parent");
    assert.ok(attach.command.actions.some(a => a.action === "splitPane" && a.split === "down" && a.size === 0.2 && a.profile === WT_BAR_PROFILE_NAME));
    assert.equal(attach.command.actions.filter(a => a.action === "resizePane" && a.direction === "down").length, 3);
    assert.equal(attach.command.actions.at(-1).action, "moveFocus");
    assert.equal(attach.command.actions.at(-1).direction, "up");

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
  assert.ok(frame.includes("\x1b[2;1H\x1b[J"));
  assert.ok(frame.endsWith("\x1b[?2026l"));
  // On a compact 1-row bar, CSI 2;1H would clamp to Row 1 and CSI J would erase it.
  const oneRowFrame = formatBarFrame("Codex 71% · Claude 84%", 120, 1);
  assert.ok(oneRowFrame.includes("\x1b[1;1HCodex 71% · Claude 84%\x1b[0m\x1b[K"));
  assert.equal(oneRowFrame.includes("\x1b[2;1H"), false);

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
      focusBounceGraceMs: 0,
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
  assert.equal(fragment.profiles[0].padding, "16, 4, 12, 4");
  assert.equal(fragment.actions.length, 1);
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
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true });
      let text = "";
      let errors = "";
      child.stderr.on("data", data => { errors += data; });
      child.stdout.on("data", data => { text += data; });
      child.on("error", reject);
      child.on("close", status => { try { assert.equal(status, 0, errors); resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    })));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(results.filter(result => result.value.claimed).length, 1);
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

test("auto-attach triggers once when 2+ distinct AI panes share a tab and respects dismissal and cooldown", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-auto-attach-"));
  try {
    const alive = new Set([7001, 7002, 7003]);
    const isAlive = pid => alive.has(pid);
    const pane1 = { window: 3001, tab: "tab-A", console: 111, ownerPid: 7001, startedAt: "s1" };
    const pane2 = { window: 3001, tab: "tab-A", console: 222, ownerPid: 7002, startedAt: "s2" };
    const pane3 = { window: 3001, tab: "tab-A", console: 333, ownerPid: 7003, startedAt: "s3" };

    registerAiSession({ root, context: pane1, provider: "claude", now: 1000, persistentOwner: true });
    let sessions = listActiveAiSessions({ root, context: pane1, now: 1100, isAlive });
    assert.equal(sessions.length, 1);
    assert.equal(claimAutoAttachTrigger({ root, context: pane1, activeSessions: sessions, now: 1100, isAlive }).shouldTrigger, false);

    // 2nd AI pane joins the same tab -> triggers once.
    registerAiSession({ root, context: pane2, provider: "antigravity", now: 1200, persistentOwner: true });
    sessions = listActiveAiSessions({ root, context: pane2, now: 1200, isAlive });
    assert.equal(sessions.length, 2);
    const first = claimAutoAttachTrigger({ root, context: pane2, activeSessions: sessions, now: 1200, isAlive });
    assert.equal(first.shouldTrigger, true);

    // Cooldown suppresses concurrent/duplicate trigger.
    const dup = claimAutoAttachTrigger({ root, context: pane1, activeSessions: sessions, now: 1500, isAlive });
    assert.equal(dup.shouldTrigger, false);
    assert.equal(dup.reason, "cooldown");

    // Manual dismissal suppresses re-trigger for the same set of panes.
    markSharedBarDismissed({ root, context: pane1, sessions, now: 6000 });
    const afterDismiss = claimAutoAttachTrigger({ root, context: pane1, activeSessions: sessions, now: 7000, isAlive });
    assert.equal(afterDismiss.shouldTrigger, false);
    assert.equal(afterDismiss.reason, "dismissed");

    // Opening a 3rd AI pane clears dismissal and allows auto-attach again.
    registerAiSession({ root, context: pane3, provider: "codex", now: 7500, persistentOwner: true });
    const threeSessions = listActiveAiSessions({ root, context: pane3, now: 7500, isAlive });
    assert.equal(threeSessions.length, 3);
    assert.equal(claimAutoAttachTrigger({ root, context: pane3, activeSessions: threeSessions, now: 7500, isAlive }).shouldTrigger, true);

    // Unregistering cleans up cleanly.
    assert.equal(unregisterAiSession({ root, context: pane2 }), true);
    assert.equal(listActiveAiSessions({ root, context: pane1, now: 8000, isAlive }).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});



test("AI exit keeps the root-split bar open while >=1 AI remains split and closes when all AIs exit or split ends", () => {
  // While >= 1 AI session remains in a split tab (paneCount >= 3), keep the unified bar open.
  const stayedSplit = evaluateSplitLifecycle({ myTab: "a", selectedTab: "a", paneCount: 3,
    hadMultipleWorkPanes: true, activeAiSessions: 1, hadMultipleAiSessions: true, hadAnyAiSession: true });
  assert.equal(stayedSplit.shouldExit, false);
  const otherTab = evaluateSplitLifecycle({ myTab: "a", selectedTab: "b", paneCount: 8,
    hadMultipleWorkPanes: true, activeAiSessions: 0, hadMultipleAiSessions: true, hadAnyAiSession: true });
  assert.equal(otherTab.shouldExit, false);
  // When ALL AI sessions exit (aiCount === 0), close the unified bar even if split shells remain open.
  const allAiExited = evaluateSplitLifecycle({ myTab: "a", selectedTab: "a", paneCount: 3,
    hadMultipleWorkPanes: true, activeAiSessions: 0, hadMultipleAiSessions: true, hadAnyAiSession: true });
  assert.equal(allAiExited.shouldExit, true);
  assert.equal(allAiExited.reason, "ai-sessions-ended");
  // When the split ends (paneCount drops to 2: 1 work pane + 1 bar), close the bar so single pane restores its bar.
  const splitClosed = evaluateSplitLifecycle({ myTab: "a", selectedTab: "a", paneCount: 2,
    hadMultipleWorkPanes: true, activeAiSessions: 1, hadMultipleAiSessions: true, hadAnyAiSession: true });
  assert.equal(splitClosed.shouldExit, true);
  assert.equal(splitClosed.reason, "split-ended");
  const unresolved = evaluateSplitLifecycle({ myTab: "a", selectedTab: "", paneCount: 1, hadMultipleWorkPanes: true });
  assert.equal(unresolved.shouldExit, false);
});

test("single AI in a split tab (paneCount >= 2) auto-attaches unified bar while single-pane tab does not", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-single-ai-split-"));
  try {
    const env = { LOCALAPPDATA: root, AI_BATTERY_SPLIT_BAR: "auto" };
    const triggers = [];
    const common = {
      env,
      platform: "win32",
      resolveTrigger: () => ({ key: "f24", vk: 0x87 }),
      triggerAttach: (...args) => { triggers.push(args); return true; },
      isAlive: () => true
    };
    // 1. Single pane (paneCount: 1) + 1 AI -> stays single-pane, no trigger.
    const single = paneUsageDecision("antigravity", {
      ...common,
      resolveContext: () => ({ window: 777, tab: "t-split", console: 101, ownerPid: 5001, persistentOwner: true, foreground: true, paneCount: 1 })
    });
    assert.equal(single.showUsage, true);
    assert.equal(triggers.length, 0);

    // 2. Tab becomes split (paneCount: 2, second pane is plain shell) + 1 AI -> auto-attaches unified bar!
    const splitWithShell = paneUsageDecision("antigravity", {
      ...common,
      resolveContext: () => ({ window: 777, tab: "t-split", console: 101, ownerPid: 5001, persistentOwner: true, foreground: true, paneCount: 2 })
    });
    assert.equal(splitWithShell.showUsage, true);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0][0], 777);
    assert.equal(triggers[0][1], "t-split");
    assert.equal(triggers[0][2], 0x87);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("automatic trigger preserves JSONC, skips busy keys and removes only its own binding after user edits", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-trigger-"));
  try {
    const file = path.join(root, "settings.json");
    const original = '{\r\n  // profile comment\r\n  "profiles": {"defaults": {"font": {"face": "test ,} font"}}},\r\n  "actions": [{"keys":["f24"],"command":"User.action"}],\r\n  "keybindings": [ /* user shortcut */ {"id":"User.keep","keys":"ctrl+1"}, ],\r\n}';
    fs.writeFileSync(file, original);
    const first = ensureWtTriggerKeybinding(file);
    assert.equal(first.ok, true);
    assert.equal(first.key, "f23");
    const installed = fs.readFileSync(file, "utf8");
    assert.match(installed, /profile comment/);
    assert.match(installed, /test ,} font/);
    assert.match(installed, /user shortcut/);
    assert.equal(ensureWtTriggerKeybinding(file).changed, false);
    // A profile save after setup must survive uninstall.
    fs.writeFileSync(file, installed.replace('test ,} font', 'new font'));
    assert.equal(removeWtTriggerKeybinding(file).removed, true);
    const removed = fs.readFileSync(file, "utf8");
    assert.match(removed, /new font/);
    assert.match(removed, /User.keep/);
    assert.match(removed, /user shortcut/);
    assert.doesNotMatch(removed, /AiBattery.AttachBar/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("automatic trigger keeps user shortcuts and respects changes to its own binding", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-trigger-edits-"));
  try {
    const busy = path.join(root, "busy.json");
    const original = JSON.stringify({keybindings:[21,22,23,24].map(n=>({id:'User.'+n,keys:'f'+n}))});
    fs.writeFileSync(busy, original);
    assert.equal(ensureWtTriggerKeybinding(busy).ok, false);
    assert.equal(fs.readFileSync(busy, "utf8"), original);
    const custom = path.join(root, "custom.json");
    fs.writeFileSync(custom, JSON.stringify({keybindings:[{id:WT_ATTACH_ACTION_ID,keys:'ctrl+shift+b'}]}));
    assert.equal(ensureWtTriggerKeybinding(custom).ok, false);
    assert.equal(removeWtTriggerKeybinding(custom).removed, false);
    const owned = path.join(root, "owned.json");
    fs.writeFileSync(owned, '{}');
    assert.equal(ensureWtTriggerKeybinding(owned).ok, true);
    const edited = fs.readFileSync(owned, "utf8").replace('f24','ctrl+shift+b');
    fs.writeFileSync(owned, edited);
    assert.equal(ensureWtTriggerKeybinding(owned).ok, false);
    assert.equal(removeWtTriggerKeybinding(owned).retained, true);
    assert.equal(fs.readFileSync(owned, "utf8"), edited);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("AI presence counts distinct consoles, remains during CLI idle, and ends when the owner exits", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-sessions-"));
  try {
    const a = {window:50,tab:'a',console:100,ownerPid:1};
    const b = {window:50,tab:'a',console:101,ownerPid:2};
    registerAiSession({root,context:a,provider:'antigravity',persistentOwner:true,now:1000});
    registerAiSession({root,context:a,provider:'antigravity',persistentOwner:true,now:2000});
    registerAiSession({root,context:b,provider:'antigravity',persistentOwner:true,now:2000});
    assert.equal(listActiveAiSessions({root,context:a,now:999999,isAlive:()=>true}).length,2);
    assert.equal(listActiveAiSessions({root,context:{...a,tab:'b'},now:999999,isAlive:()=>true}).length,0);
    assert.equal(listActiveAiSessions({root,context:a,now:999999,isAlive:pid=>pid===1}).length,1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("reset preserves a pre-existing user binding and disables its automatic trigger", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-trigger-reset-"));
  try {
    const env = { LOCALAPPDATA: root };
    const settings = path.join(root, "Microsoft", "Windows Terminal", "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const original = JSON.stringify({ keybindings: [{ id: WT_ATTACH_ACTION_ID, keys: "f24" }] });
    fs.writeFileSync(settings, original);
    assert.equal(installWtFragment({ env, cliPath: "battery.js" }).autoAttach, true);
    assert.equal(diagnoseWtFragment({ env }).autoAttach, true);
    removeWtFragment({ env });
    assert.equal(fs.readFileSync(settings, "utf8"), original);
    assert.equal(diagnoseWtFragment({ env }).autoAttach, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("reset after unrelated user edit restores strict JSON and deletes verified backup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-strict-json-"));
  try {
    const file = path.join(root, "settings.json");
    const original = JSON.stringify({
      defaultProfile: "{a}",
      keybindings: [{ id: "User.keep", keys: "ctrl+1" }]
    }, null, 2);
    fs.writeFileSync(file, original);
    assert.equal(ensureWtTriggerKeybinding(file).ok, true);
    const record = JSON.parse(fs.readFileSync(`${file}.ai-battery-trigger.json`, "utf8"));
    assert.equal(record.addedComma, true);
    assert.equal(record.createdKeybindings, false);
    assert.equal(fs.existsSync(record.backupPath), true);

    // Unrelated edit forces AST removal path instead of full backup restore.
    const edited = fs.readFileSync(file, "utf8").replace('"{a}"', '"{b}"');
    fs.writeFileSync(file, edited);

    assert.equal(removeWtTriggerKeybinding(file).removed, true);
    const after = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(after); // Must be strict JSON (no trailing comma).
    assert.equal(parsed.defaultProfile, "{b}");
    assert.deepEqual(parsed.keybindings, [{ id: "User.keep", keys: "ctrl+1" }]);
    assert.equal(fs.existsSync(record.backupPath), false);
    assert.equal(fs.existsSync(`${file}.ai-battery-trigger.json`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("reset preserves pre-existing trailing commas and comments around owned items and commas", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-jsonc-comments-"));
  try {
    // 1. Pre-existing trailing comma + comments before/after comma must stay intact.
    const trailing = path.join(root, "trailing.json");
    fs.writeFileSync(trailing, '{\n  "defaultProfile": "old",\n  "keybindings": [\n    {"id":"User.keep","keys":"ctrl+1"} /* before */ , /* after */\n  ]\n}');
    assert.equal(ensureWtTriggerKeybinding(trailing).ok, true);
    const record = JSON.parse(fs.readFileSync(`${trailing}.ai-battery-trigger.json`, "utf8"));
    assert.equal(record.addedComma, false);
    fs.writeFileSync(trailing, fs.readFileSync(trailing, "utf8").replace('"old"', '"new"'));
    assert.equal(removeWtTriggerKeybinding(trailing).removed, true);
    const trailingAfter = fs.readFileSync(trailing, "utf8");
    assert.match(trailingAfter, /\/\* before \*\/ , \/\* after \*\//);
    assert.doesNotMatch(trailingAfter, /AiBattery\.AttachBar/);
    assert.equal(fs.existsSync(record.backupPath), false);

    // 2. Owned item as first/middle item with comment between owned item and its comma.
    const middle = path.join(root, "middle.json");
    fs.writeFileSync(middle, '{\n  "keybindings": [\n    {"id":"User.first","keys":"ctrl+1"}\n  ]\n}');
    assert.equal(ensureWtTriggerKeybinding(middle).ok, true);
    const midInstalled = fs.readFileSync(middle, "utf8");
    const withCommentAndNext = midInstalled.replace(
      '{"id":"AiBattery.AttachBar","keys":"f24"}',
      '{"id":"AiBattery.AttachBar","keys":"f24"} /* keep comment */ , {"id":"User.last","keys":"ctrl+2"}'
    );
    fs.writeFileSync(middle, withCommentAndNext);
    assert.equal(removeWtTriggerKeybinding(middle).removed, true);
    const midAfter = fs.readFileSync(middle, "utf8");
    assert.match(midAfter, /\/\* keep comment \*\//);
    assert.match(midAfter, /User\.first/);
    assert.match(midAfter, /User\.last/);
    assert.doesNotMatch(midAfter, /AiBattery\.AttachBar/);
    // Stripping comments leaves strict JSON.
    const midParsed = JSON.parse(midAfter.replace(/\/\*[^*]*\*\//g, ""));
    assert.equal(midParsed.keybindings.length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("reset removes newly-created keybindings property and added root comma after unrelated edits", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-created-kb-"));
  try {
    // 1. Settings originally without keybindings -> unrelated edit -> property & root comma removed.
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, '{\n  "defaultProfile": "{a}"\n}');
    assert.equal(ensureWtTriggerKeybinding(file).ok, true);
    const record = JSON.parse(fs.readFileSync(`${file}.ai-battery-trigger.json`, "utf8"));
    assert.equal(record.createdKeybindings, true);
    assert.equal(record.addedComma, true);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"{a}"', '"{b}"'));
    assert.equal(removeWtTriggerKeybinding(file).removed, true);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(parsed, { defaultProfile: "{b}" });
    assert.equal(fs.existsSync(record.backupPath), false);

    // 2. If user added another keybinding inside newly-created keybindings, keep keybindings array with user binding.
    const shared = path.join(root, "shared.json");
    fs.writeFileSync(shared, '{\n  "defaultProfile": "{a}"\n}');
    assert.equal(ensureWtTriggerKeybinding(shared).ok, true);
    const withUserKb = fs.readFileSync(shared, "utf8").replace(
      '{"id":"AiBattery.AttachBar","keys":"f24"}',
      '{"id":"User.added","keys":"ctrl+k"}, {"id":"AiBattery.AttachBar","keys":"f24"}'
    );
    fs.writeFileSync(shared, withUserKb);
    assert.equal(removeWtTriggerKeybinding(shared).removed, true);
    const sharedParsed = JSON.parse(fs.readFileSync(shared, "utf8"));
    assert.deepEqual(sharedParsed, {
      defaultProfile: "{a}",
      keybindings: [{ id: "User.added", keys: "ctrl+k" }]
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("WT Settings UI key-reordered binding is still recognized as owned on setup and reset", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-reordered-keys-"));
  try {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ keybindings: [{ id: "User.keep", keys: "ctrl+1" }] }, null, 2));
    assert.equal(ensureWtTriggerKeybinding(file).ok, true);
    // Simulate WT Settings UI re-serializing with reversed property order.
    const reordered = fs.readFileSync(file, "utf8").replace(
      '{"id":"AiBattery.AttachBar","keys":"f24"}',
      '{"keys":"f24","id":"AiBattery.AttachBar"}'
    );
    fs.writeFileSync(file, reordered);
    const second = ensureWtTriggerKeybinding(file);
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
    assert.equal(removeWtTriggerKeybinding(file).removed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      keybindings: [{ id: "User.keep", keys: "ctrl+1" }]
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("backup safety verifies ownership, symlink, and originalHash and infers legacy v1 records", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-backup-safety-"));
  try {
    // 1. Tampered backup is preserved (never deleted) even when AST removal succeeds.
    const tampered = path.join(root, "tampered.json");
    fs.writeFileSync(tampered, JSON.stringify({ keybindings: [{ id: "User.keep", keys: "ctrl+1" }] }));
    assert.equal(ensureWtTriggerKeybinding(tampered).ok, true);
    const tamperedRec = JSON.parse(fs.readFileSync(`${tampered}.ai-battery-trigger.json`, "utf8"));
    fs.writeFileSync(tamperedRec.backupPath, '{"userEditedBackup":true}');
    fs.writeFileSync(tampered, fs.readFileSync(tampered, "utf8").replace("User.keep", "User.keep2"));
    assert.equal(removeWtTriggerKeybinding(tampered).removed, true);
    assert.equal(fs.existsSync(tamperedRec.backupPath), true);

    // 2. Out-of-directory backupPath is rejected on restore and never unlinked.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-outside-"));
    try {
      const foreign = path.join(outsideDir, "precious.json");
      const target = path.join(root, "foreign-target.json");
      const original = JSON.stringify({ keybindings: [{ id: "User.keep", keys: "ctrl+1" }] });
      fs.writeFileSync(target, original);
      fs.writeFileSync(foreign, original);
      assert.equal(ensureWtTriggerKeybinding(target).ok, true);
      const recFile = `${target}.ai-battery-trigger.json`;
      const rec = JSON.parse(fs.readFileSync(recFile, "utf8"));
      rec.backupPath = foreign;
      fs.writeFileSync(recFile, JSON.stringify(rec));
      assert.equal(removeWtTriggerKeybinding(target).retained, true);
      assert.equal(fs.existsSync(foreign), true);
    } finally { fs.rmSync(outsideDir, { recursive: true, force: true }); }

    // 3. Symlinked backupPath is rejected and never unlinked.
    const symSettings = path.join(root, "sym.json");
    const symOriginal = JSON.stringify({ keybindings: [{ id: "User.keep", keys: "ctrl+1" }] });
    fs.writeFileSync(symSettings, symOriginal);
    assert.equal(ensureWtTriggerKeybinding(symSettings).ok, true);
    const symRec = JSON.parse(fs.readFileSync(`${symSettings}.ai-battery-trigger.json`, "utf8"));
    const realTarget = path.join(root, "real-file.json");
    fs.writeFileSync(realTarget, symOriginal);
    fs.unlinkSync(symRec.backupPath);
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realTarget, symRec.backupPath, "file");
      symlinkCreated = true;
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
    }
    if (symlinkCreated) {
      assert.equal(removeWtTriggerKeybinding(symSettings).retained, true);
      assert.equal(fs.lstatSync(symRec.backupPath).isSymbolicLink(), true);
    }

    // 4. User-edited keybinding preserves both record and backup.
    const editedSettings = path.join(root, "edited.json");
    fs.writeFileSync(editedSettings, JSON.stringify({ keybindings: [] }));
    assert.equal(ensureWtTriggerKeybinding(editedSettings).ok, true);
    const editedRec = JSON.parse(fs.readFileSync(`${editedSettings}.ai-battery-trigger.json`, "utf8"));
    fs.writeFileSync(editedSettings, fs.readFileSync(editedSettings, "utf8").replace("f24", "ctrl+alt+b"));
    assert.equal(removeWtTriggerKeybinding(editedSettings).retained, true);
    assert.equal(fs.existsSync(`${editedSettings}.ai-battery-trigger.json`), true);
    assert.equal(fs.existsSync(editedRec.backupPath), true);

    // 5. Legacy v1 record (no addedComma/createdKeybindings fields) infers from verified backup.
    const legacy = path.join(root, "legacy.json");
    fs.writeFileSync(legacy, JSON.stringify({ defaultProfile: "{x}", keybindings: [{ id: "User.keep", keys: "ctrl+1" }] }, null, 2));
    assert.equal(ensureWtTriggerKeybinding(legacy).ok, true);
    const legacyRecFile = `${legacy}.ai-battery-trigger.json`;
    const legacyRec = JSON.parse(fs.readFileSync(legacyRecFile, "utf8"));
    delete legacyRec.addedComma;
    delete legacyRec.createdKeybindings;
    fs.writeFileSync(legacyRecFile, JSON.stringify(legacyRec));
    fs.writeFileSync(legacy, fs.readFileSync(legacy, "utf8").replace('"{x}"', '"{y}"'));
    assert.equal(removeWtTriggerKeybinding(legacy).removed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(legacy, "utf8")), {
      defaultProfile: "{y}",
      keybindings: [{ id: "User.keep", keys: "ctrl+1" }]
    });
    assert.equal(fs.existsSync(legacyRec.backupPath), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("readDefaultProfileAppearance handles UTF-8 BOM in Windows Terminal settings.json", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-wt-bom-"));
  try {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, `\uFEFF{"defaultProfile":"{1}","profiles":{"list":[{"guid":"{1}","colorScheme":"Campbell","font":{"face":"Consolas","size":11}}]}}`, "utf8");
    const appearance = readDefaultProfileAppearance(file);
    assert.equal(appearance.colorScheme, "Campbell");
    assert.equal(appearance.fontFace, "Consolas");
    assert.equal(appearance.fontSize, 11);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("isPaneSharedBarActive rechecks lease only without console probing and handles missing context", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-recheck-"));
  try {
    const context = { window: 4040, tab: "tab-recheck" };
    const alive = new Set([9001]);
    const isAlive = pid => alive.has(pid);

    assert.equal(isPaneSharedBarActive(null), false);
    assert.equal(isPaneSharedBarActive({ root: null, context: null }), false);
    assert.equal(isPaneSharedBarActive({ root, context: { window: 4040, tab: "" } }, { isAlive }), false);
    assert.equal(isPaneSharedBarActive({ root, context }, { now: 1000, isAlive }), false);

    // Simulate a bar attaching while usage collection ran.
    claimSharedBar({ root, context, pid: 9001, startedAt: "t1", now: 1200, isAlive });
    assert.equal(isPaneSharedBarActive({ root, context }, { now: 1500, isAlive }), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("preparePaneContextHelper and diagnosePaneContextHelper report readiness without building when build:false", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-helper-diag-"));
  try {
    const dataDir = path.join(root, "data");
    const winDir = path.join(root, "Windows");
    const env = { AI_BATTERY_DATA_DIR: dataDir, WINDIR: winDir };

    // Non-win32 returns unavailable without touching disk.
    const nonWin = diagnosePaneContextHelper(env, { platform: "linux" });
    assert.equal(nonWin.ready, false);
    assert.equal(nonWin.path, null);

    // Missing csc.exe
    const noCsc = diagnosePaneContextHelper(env, { platform: "win32" });
    assert.equal(noCsc.ready, false);
    assert.equal(noCsc.compiler, null);
    assert.match(noCsc.reason, /csc\.exe not found/);

    // csc.exe exists but WPF references missing
    const fwDir = path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319");
    fs.mkdirSync(fwDir, { recursive: true });
    fs.writeFileSync(path.join(fwDir, "csc.exe"), "stub");
    const noWpf = diagnosePaneContextHelper(env, { platform: "win32" });
    assert.equal(noWpf.ready, false);
    assert.ok(noWpf.compiler);
    assert.match(noWpf.reason, /UIAutomationClient\.dll/);

    // All WPF references exist, build:false must NOT invoke compiler
    const wpfDir = path.join(fwDir, "WPF");
    fs.mkdirSync(wpfDir, { recursive: true });
    for (const dll of ["UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"]) {
      fs.writeFileSync(path.join(wpfDir, dll), "stub");
    }
    const notBuilt = diagnosePaneContextHelper(env, { platform: "win32" });
    assert.equal(notBuilt.ready, false);
    assert.equal(notBuilt.built, false);
    assert.match(notBuilt.reason, /ai-battery setup split/);

    // 0-byte executable is NOT treated as ready
    const sourceHash = crypto.createHash("sha256")
      .update(fs.readFileSync(new URL("../vendor/PaneContext.cs", import.meta.url)))
      .digest("hex")
      .slice(0, 16);
    const exePath = path.join(dataDir, "bin", `pane-context-${sourceHash}.exe`);
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, "");
    assert.equal(diagnosePaneContextHelper(env, { platform: "win32" }).ready, false);

    // Non-empty valid hash-addressed executable is immediately ready (without touching compiler)
    fs.writeFileSync(exePath, "MZ-valid-helper");
    const ready = preparePaneContextHelper(env, { build: false, platform: "win32" });
    assert.equal(ready.ready, true);
    assert.equal(ready.built, false);
    assert.equal(ready.path, exePath);
    assert.equal(ready.reason, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("runSharedBar retries transient empty tab on startup and tolerates renderLine errors", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-retry-"));
  try {
    const stdout = Object.assign(new EventEmitter(), {
      columns: 100,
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
    let calls = 0;
    let renderCalls = 0;
    const running = runSharedBar({
      intervalSeconds: 10,
      renderLine: () => {
        renderCalls += 1;
        if (renderCalls === 1) throw new Error("transient log read error");
        return "Recovered";
      },
      stdout,
      stdin,
      env: { AI_BATTERY_STATE_DIR: stateDir },
      startupTabRetryDelayMs: 0,
      resolveContext: () => {
        calls += 1;
        return calls === 1
          ? { window: 9191, tab: "", startedAt: "t1" }
          : { window: 9191, tab: "tab-settled", startedAt: "t1" };
      }
    });
    assert.equal(calls, 2);
    assert.equal(isSharedBarActive({ root: path.join(stateDir, "shared-bars"), context: { window: 9191, tab: "tab-settled" } }).active, true);
    stdin.emit("data", "q");
    const result = await running;
    assert.equal(result.reason, "user-quit");
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test("resolveSplitBarMode and paneUsageDecision honor display-config splitBar modes and env overrides", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-split-mode-"));
  try {
    const sharedDir = path.join(root, "shared");
    const localState = path.join(root, "state");
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(localState, { recursive: true });

    const baseEnv = { AI_BATTERY_STATE_DIR: localState, AI_BATTERY_SHARED_USAGE_STATE_DIR: sharedDir };
    const writeMode = (splitBar, dir = sharedDir) => {
      fs.writeFileSync(path.join(dir, "display-config.json"), JSON.stringify({
        version: 1,
        providers: { codex: true, claude: true, antigravity: true },
        providerOrder: ["codex", "claude", "antigravity"],
        splitBar
      }));
    };

    // Missing config defaults to auto; invalid/foreign JSON falls back safely to auto.
    assert.equal(readConfiguredSplitBarMode(baseEnv), "auto");
    fs.writeFileSync(path.join(sharedDir, "display-config.json"), '{"foreign":true}');
    assert.equal(readConfiguredSplitBarMode(baseEnv), "auto");

    // Shared config takes precedence over local state config.
    writeMode("off", localState);
    writeMode("manual", sharedDir);
    assert.equal(readConfiguredSplitBarMode(baseEnv), "manual");
    assert.deepEqual(resolveSplitBarMode(baseEnv), { mode: "manual", configuredMode: "manual", envOverride: null });

    // Env overrides take highest precedence.
    assert.deepEqual(
      resolveSplitBarMode({ ...baseEnv, AI_BATTERY_WT_BAR: "0" }),
      { mode: "off", configuredMode: "manual", envOverride: "AI_BATTERY_WT_BAR" }
    );
    assert.deepEqual(
      resolveSplitBarMode({ ...baseEnv, AI_BATTERY_PANE_SHARING: "false" }),
      { mode: "off", configuredMode: "manual", envOverride: "AI_BATTERY_PANE_SHARING" }
    );
    writeMode("auto", sharedDir);
    assert.deepEqual(
      resolveSplitBarMode({ ...baseEnv, AI_BATTERY_WT_AUTO_ATTACH: "off" }),
      { mode: "manual", configuredMode: "auto", envOverride: "AI_BATTERY_WT_AUTO_ATTACH" }
    );
    writeMode("off", sharedDir);
    assert.deepEqual(
      resolveSplitBarMode({ ...baseEnv, AI_BATTERY_WT_AUTO_ATTACH: "0" }),
      { mode: "off", configuredMode: "off", envOverride: null }
    );

    const sharedRoot = path.join(localState, "shared-bars");
    const tab = { window: 7777, tab: "tab-modes" };
    const alive = new Set([process.pid, 4101, 4102, 9999]);
    const isAlive = pid => alive.has(pid);
    const pane1 = { ...tab, console: 111, ownerPid: 4101, startedAt: "t1", columns: 96, foreground: false };
    const pane2 = { ...tab, console: 222, ownerPid: 4102, startedAt: "t2", columns: 108, foreground: true };

    // 1. "off" mode: no session registration, no auto-attach, no hiding even if a bar lease exists.
    writeMode("off", sharedDir);
    claimSharedBar({ root: sharedRoot, context: tab, pid: 9999, startedAt: "bar", isAlive });
    let triggers = 0;
    const offDecision = paneUsageDecision("claude", {
      env: baseEnv,
      platform: "win32",
      resolveContext: () => pane2,
      resolveTrigger: () => ({ vk: 0x87 }),
      triggerAttach: () => { triggers += 1; },
      isAlive
    });
    assert.deepEqual(offDecision, {
      showUsage: true,
      coordinated: false,
      sharedBar: false,
      columns: 108,
      root: null,
      context: null
    });
    assert.equal(triggers, 0);
    assert.equal(listActiveAiSessions({ root: sharedRoot, context: tab, isAlive }).length, 0);

    // 2. "manual" mode: hides duplicate row when bar is active, registers session, but NEVER auto-triggers when bar is absent.
    writeMode("manual", sharedDir);
    const manualWithBar = paneUsageDecision("claude", {
      env: baseEnv,
      platform: "win32",
      resolveContext: () => pane2,
      resolveTrigger: () => ({ vk: 0x87 }),
      triggerAttach: () => { triggers += 1; },
      isAlive
    });
    assert.equal(manualWithBar.showUsage, false);
    assert.equal(manualWithBar.coordinated, true);
    assert.equal(manualWithBar.sharedBar, true);
    assert.equal(manualWithBar.root, sharedRoot);
    assert.equal(triggers, 0);

    releaseSharedBar({ leaseFile: sharedBarLeasePath(sharedRoot, tab), pid: 9999, startedAt: "bar" });
    registerAiSession({ root: sharedRoot, context: pane1, provider: "codex" });
    const manualNoBar = paneUsageDecision("claude", {
      env: baseEnv,
      platform: "win32",
      resolveContext: () => pane2,
      resolveTrigger: () => ({ vk: 0x87 }),
      triggerAttach: () => { triggers += 1; },
      isAlive
    });
    assert.equal(manualNoBar.showUsage, true);
    assert.equal(manualNoBar.sharedBar, false);
    assert.equal(manualNoBar.root, sharedRoot);
    assert.equal(triggers, 0);
    assert.equal(listActiveAiSessions({ root: sharedRoot, context: tab, isAlive }).length, 2);

    // 3. "auto" mode: triggers native attach when 2+ active AI sessions exist in foreground tab.
    writeMode("auto", sharedDir);
    const autoNoBar = paneUsageDecision("claude", {
      env: baseEnv,
      platform: "win32",
      resolveContext: () => pane2,
      resolveTrigger: () => ({ vk: 0x87 }),
      triggerAttach: () => { triggers += 1; },
      isAlive
    });
    assert.equal(autoNoBar.showUsage, true);
    assert.equal(triggers, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("WT fragment placement (top/left/right/bottom), Ubuntu fragment theme matching, and vertical sidebar layout", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-pos-theme-"));
  try {
    // 1. Placement directions and vertical vs horizontal defaults
    const topFrag = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "top" });
    const topSplit = topFrag.actions[0].command.actions.find(a => a.action === "splitPane");
    assert.equal(topSplit.split, "up");
    assert.equal(topSplit.size, 0.8);
    assert.equal(topFrag.actions[0].command.actions.filter(a => a.action === "resizePane" && a.direction === "up").length, 3);
    assert.deepEqual(topFrag.actions[0].command.actions.at(-1), { action: "moveFocus", direction: "down" });

    const leftFrag = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "left" });
    const leftSplit = leftFrag.actions[0].command.actions.find(a => a.action === "splitPane");
    assert.equal(leftSplit.split, "left");
    assert.equal(leftSplit.size, 0.89);
    assert.equal(leftFrag.profiles[0].padding, "2, 4, 2, 4");
    assert.equal(leftFrag.actions[0].command.actions.filter(a => a.action === "resizePane" && a.direction === "left").length, 1);
    assert.deepEqual(leftFrag.actions[0].command.actions.at(-1), { action: "moveFocus", direction: "right" });

    const rightFrag = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "right" });
    const rightSplit = rightFrag.actions[0].command.actions.find(a => a.action === "splitPane");
    assert.equal(rightSplit.split, "right");
    assert.equal(rightSplit.size, 0.11);
    assert.equal(rightFrag.actions[0].command.actions.filter(a => a.action === "resizePane" && a.direction === "right").length, 1);
    assert.deepEqual(rightFrag.actions[0].command.actions.at(-1), { action: "moveFocus", direction: "left" });

    // Dynamic windowClientWidth + DPI keeps vertical bar slim (~73 DIPs) across 1440px, 2560px, and 200% HiDPI.
    const right1440 = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "right", windowClientWidth: 1424, windowDpi: 96 });
    const right2560 = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "right", windowClientWidth: 2560, windowDpi: 96 });
    const rightHidpi = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "right", windowClientWidth: 2854, windowDpi: 192 });
    const s1440 = right1440.actions[0].command.actions.find(a => a.action === "splitPane").size;
    const s2560 = right2560.actions[0].command.actions.find(a => a.action === "splitPane").size;
    const sHidpi = rightHidpi.actions[0].command.actions.find(a => a.action === "splitPane").size;
    assert.ok(Math.abs(((s1440 - 0.05) * 1424) - 73) <= 3);
    assert.ok(Math.abs(((s2560 - 0.05) * 2560) - 73) <= 3);
    assert.ok(Math.abs(((sHidpi - 0.05) * 2854) - 146) <= 5);
    const left2560 = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "left", windowClientWidth: 2560, windowDpi: 96 });
    const sLeft2560 = left2560.actions[0].command.actions.find(a => a.action === "splitPane").size;
    assert.ok(Math.abs(((1 - sLeft2560 - 0.05) * 2560) - 73) <= 3);

    // Dynamic windowClientHeight + DPI keeps horizontal bottom/top bars crisp (~36 DIPs = 1 full row) across 1080p, 1440p, and 200% HiDPI.
    const bot1440 = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "bottom", windowClientHeight: 1390, windowDpi: 96 });
    const sBot1440 = bot1440.actions[0].command.actions.find(a => a.action === "splitPane").size;
    assert.ok(Math.abs(((sBot1440 - 0.15) * 1350) - 36) <= 3);
    const botHidpi = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "bottom", windowClientHeight: 2080, windowDpi: 192 });
    const sBotHidpi = botHidpi.actions[0].command.actions.find(a => a.action === "splitPane").size;
    assert.ok(Math.abs(((sBotHidpi - 0.15) * 2000) - 72) <= 4);
    const top1440 = buildWtFragment({ nodePath: "node.exe", cliPath: "ai-battery.js", position: "top", windowClientHeight: 1390, windowDpi: 96 });
    const sTop1440 = top1440.actions[0].command.actions.find(a => a.action === "splitPane").size;
    assert.ok(Math.abs(((1 - sTop1440 - 0.15) * 1350) - 36) <= 3);

    // 2. Fragment updateWtFragmentPosition switches an installed fragment cleanly
    const env = { LOCALAPPDATA: root };
    const installed = installWtFragment({ env, nodePath: "node.exe", cliPath: "C:\\ai-battery\\bin\\ai-battery.js", bindAutoTrigger: false });
    assert.equal(installed.ok, true);
    const updated = updateWtFragmentPosition({ env, position: "right" });
    assert.equal(updated.ok, true);
    assert.equal(updated.updated, true);
    const reread = JSON.parse(fs.readFileSync(installed.fragmentPath, "utf8"));
    assert.equal(reread.actions[0].command.actions.find(a => a.action === "splitPane").split, "right");

    // 3. Ubuntu fragment colorScheme resolves #300A24 for both profileId and wslDistro
    const wslFragDir = path.join(root, "Microsoft", "Windows Terminal", "Fragments", "Microsoft.WSL");
    fs.mkdirSync(wslFragDir, { recursive: true });
    fs.writeFileSync(path.join(wslFragDir, "{ubuntu-guid}.json"), JSON.stringify({
      profiles: [{ guid: "{ubuntu-guid}", name: "Ubuntu-24.04", colorScheme: "Ubuntu", "wsl.distribution-type": "ubuntu" }],
      schemes: [{ name: "Ubuntu", background: "#300A24", foreground: "#FFFFFF" }]
    }));
    const colorMap = readWtProfileColorMap(env);
    const byGuid = resolveTabThemeColors([{ profileId: "{UBUNTU-GUID}" }], colorMap);
    assert.deepEqual(byGuid, { background: "#300A24", foreground: "#FFFFFF" });
    const byDistro = resolveTabThemeColors([{ wslDistro: "Ubuntu-24.04" }], colorMap);
    assert.deepEqual(byDistro, { background: "#300A24", foreground: "#FFFFFF" });
    assert.equal(oscThemeSequence(byGuid), "\x1b]11;#300A24\x07\x1b]10;#FFFFFF\x07");

    // 4. 5-column AGY/CDX/CLD vertical battery rail & axis-anchored optical alignment
    const strip = s => s.replace(/\x1b\[[0-9;]*m/g, "");
    const railLines = formatVerticalStatusLines("\x1b[32mGemini 9%\x1b[0m │ 5h 01:26 │ 7d 74% ┃ \x1b[32mCodex 100%\x1b[0m │ 5h --:-- │ 7d 43% ┃ \x1b[32mClaude 99%\x1b[0m │ 5h 04:00 │ 7d 5%", 5, 30, { fullWidth: true });
    assert.ok(railLines.some(l => l.includes("AGY") && !l.includes("[AGY]") && l.includes("38;2;96;165;250m")));
    assert.ok(railLines.some(l => l.includes("CDX") && !l.includes("[CDX]") && l.includes("97m")));
    assert.ok(railLines.some(l => l.includes("CLD") && !l.includes("[CLD]") && l.includes("38;2;249;115;22m")));
    assert.ok(railLines.findIndex(l => l.includes("5h")) < railLines.findIndex(l => l.includes("01:26")));
    assert.ok(railLines.findIndex(l => l.includes("7d")) < railLines.findIndex(l => l.includes("74%")));
    const plainRail = railLines.map(strip);
    // Percentages shift cleanly around center axis col 2 (100% -> 0, 99% -> 1, 9% -> 2)
    assert.equal(plainRail.find(l => l.includes("100%")), "100%");
    assert.equal(plainRail.find(l => l.includes("99%")), " 99%");
    assert.equal(plainRail.find(l => l.includes("9%") && !l.includes("99%")), "  9%");
    // 5h and 7d stay compact and anchored around center axis col 2
    assert.equal(plainRail.find(l => l.includes("5h")), " 5h");
    assert.equal(plainRail.find(l => l.includes("01:26")).indexOf(":"), 2);
    assert.equal(plainRail.find(l => l.includes("7d")), " 7d");
    assert.ok(railLines.some(l => l.includes("─")));
    const vFrame = formatVerticalBarFrame(railLines, 6, 30);
    assert.ok(vFrame.startsWith("\x1b[?2026h"));
    assert.equal(shouldAutoExitOnResize({ vertical: true, initialColumns: 22, currentColumns: 24 }), false);
    assert.equal(shouldAutoExitOnResize({ vertical: true, initialColumns: 22, currentColumns: 90 }), true);

    // 5. Single-pane non-bottom positioned bar lifecycle (stays alive at 1 session, exits at 0)
    const aliveSingle = evaluateSplitLifecycle({ myTab: "t1", selectedTab: "t1", paneCount: 2, activeAiSessions: 1, singlePaneBar: true, hadAnyAiSession: true });
    assert.equal(aliveSingle.shouldExit, false);
    const endedSingle = evaluateSplitLifecycle({ myTab: "t1", selectedTab: "t1", paneCount: 2, activeAiSessions: 0, singlePaneBar: true, hadAnyAiSession: true });
    assert.equal(endedSingle.shouldExit, true);
    assert.equal(endedSingle.reason, "ai-sessions-ended");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("PaneContext TriggerAttach preserves newly focused split pane and avoids panes[0] focus steal", () => {
  const cs = fs.readFileSync(new URL("../vendor/PaneContext.cs", import.meta.url), "utf8");
  const start = cs.indexOf("private static string TriggerAttach(");
  const end = cs.indexOf("private static Dictionary<uint, ProcessEntry> SnapshotProcesses(");
  assert.ok(start > 0 && end > start, "TriggerAttach method must exist in PaneContext.cs");
  const body = cs.slice(start, end);

  // Must wait generously for split shortcut modifiers (Alt+Shift) to release instead of aborting into cooldown.
  assert.match(body, /for \(int i = 0; i < 40 && AnyModifierHeld\(\); i\+\+\) Thread\.Sleep\(20\);/);
  // Must never force focus back onto panes[0] while a new split pane is initializing.
  assert.doesNotMatch(body, /panes\[0\]\.SetFocus\(\)/);
  assert.match(body, /panes\[panes\.Count - 1\]/);
  // Must snapshot pre-attach focus and restore it after the bar pane appears in UIA.
  assert.match(body, /savedRid = RuntimeIdString\(focusedBefore\)/);
  assert.match(body, /livePanes\.Count > beforePaneCount/);
  assert.match(body, /desired\.SetFocus\(\)/);
  // Must detect and repair WT bug #20988 split-ratio drift after re-attaching bar.
  assert.match(body, /TryDetectTopLevelSplit\(beforeBoxes, out beforeSplit\)/);
  assert.match(body, /RepairSplitRatioAfterAttach\(target, expectedTab, root, beforeSplit\)/);
  assert.match(cs, /SendAltShiftArrow\(ushort arrowVk, int steps\)/);
  assert.match(cs, /KEYEVENTF_EXTENDEDKEY = 0x0001/);
});

test("single-pane tab never triggers auto-attach or hides bar even with stale sibling sessions, and orphaned hooks do not register", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-single-pane-guard-"));
  try {
    const env = { AI_BATTERY_STATE_DIR: root, AI_BATTERY_SPLIT_BAR: "auto" };
    const sharedRoot = path.join(root, "shared-bars");
    const tab = { window: 888, tab: "tab-codex" };
    // Pre-populate stale/cross-tab sessions in the same tab directory.
    registerAiSession({ root: sharedRoot, context: { ...tab, console: 101, ownerPid: 5001 }, provider: "antigravity", persistentOwner: false });
    registerAiSession({ root: sharedRoot, context: { ...tab, console: 102, ownerPid: 5002 }, provider: "antigravity", persistentOwner: false });

    let triggerCalls = 0;
    const decision = paneUsageDecision("codex", {
      env,
      platform: "win32",
      resolveContext: () => ({
        ...tab,
        console: 202,
        ownerPid: 6001,
        persistentOwner: true,
        foreground: true,
        paneCount: 1
      }),
      resolveTrigger: () => ({ key: "f24", vk: 0x87 }),
      triggerAttach: () => { triggerCalls += 1; return true; },
      isAlive: () => true
    });
    assert.equal(decision.showUsage, true);
    assert.equal(Boolean(decision.attaching), false);
    assert.equal(triggerCalls, 0);

    // Orphaned hook processes must never register into a tab's sessions/.
    const orphanTab = { window: 889, tab: "tab-orphan" };
    paneUsageDecision("antigravity", {
      env,
      platform: "win32",
      resolveContext: () => ({
        ...orphanTab,
        console: 303,
        ownerPid: 7001,
        persistentOwner: false,
        orphaned: true,
        foreground: true,
        paneCount: 1
      }),
      resolveTrigger: () => ({ key: "f24", vk: 0x87 }),
      triggerAttach: () => { triggerCalls += 1; return true; },
      isAlive: () => true
    });
    assert.equal(listActiveAiSessions({ root: sharedRoot, context: orphanTab, isAlive: () => true }).length, 0);

    // Consecutive unfulfilled auto-attach triggers back off exponentially and reset on lease claim.
    const backoffTab = { window: 890, tab: "tab-backoff" };
    const sessions = [
      { console: 1, ownerPid: 9001 },
      { console: 2, ownerPid: 9002 }
    ];
    const t1 = claimAutoAttachTrigger({ root: sharedRoot, context: backoffTab, activeSessions: sessions, now: 10000, cooldownMs: 4000, isAlive: () => true });
    assert.equal(t1.shouldTrigger, true);
    const t2 = claimAutoAttachTrigger({ root: sharedRoot, context: backoffTab, activeSessions: sessions, now: 14500, cooldownMs: 4000, isAlive: () => true });
    assert.equal(t2.shouldTrigger, true);
    // After 2nd attempt, cooldown doubles to 8000ms so +5000ms is still suppressed.
    const t3Blocked = claimAutoAttachTrigger({ root: sharedRoot, context: backoffTab, activeSessions: sessions, now: 19500, cooldownMs: 4000, isAlive: () => true });
    assert.equal(t3Blocked.shouldTrigger, false);
    assert.equal(t3Blocked.reason, "cooldown");
    const t3Allowed = claimAutoAttachTrigger({ root: sharedRoot, context: backoffTab, activeSessions: sessions, now: 23000, cooldownMs: 4000, isAlive: () => true });
    assert.equal(t3Allowed.shouldTrigger, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shared bar propagates live tab antigravity accountKey to renderLine across OSes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-tab-agy-acct-"));
  try {
    const sharedRoot = path.join(root, "shared-bars");
    const tab = { window: 9292, tab: "tab-agy-sync" };
    const host = process.platform === "win32" ? "win32" : "wsl";
    registerAiSession({
      root: sharedRoot,
      context: { ...tab, console: 111, ownerPid: process.pid, ownerHost: host, accountId: "acct_older", accountKey: "key_older" },
      provider: "antigravity",
      persistentOwner: true,
      now: 1000
    });
    registerAiSession({
      root: sharedRoot,
      context: { ...tab, console: 222, ownerPid: process.pid, ownerHost: host, accountId: "acct_newer", accountKey: "key_newer" },
      provider: "antigravity",
      persistentOwner: true,
      now: 2000
    });
    // Heartbeat without account fields preserves existing accountKey/accountId.
    registerAiSession({
      root: sharedRoot,
      context: { ...tab, console: 222, ownerPid: process.pid, ownerHost: host },
      provider: "antigravity",
      persistentOwner: true,
      now: 3000
    });
    const sessions = listActiveAiSessions({ root: sharedRoot, context: tab, isAlive: () => true });
    assert.deepEqual(resolveTabAntigravityAccount(sessions), { id: "acct_newer", usageKey: "key_newer" });

    const observed = [];
    const stdout = Object.assign(new EventEmitter(), { columns: 120, rows: 2, writes: [], write(c) { this.writes.push(c); return true; } });
    const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode(v) { this.isRaw = v; }, resume() {}, pause() {} });
    const running = runSharedBar({
      intervalSeconds: 10,
      renderLine: (_cols, opts) => {
        observed.push(opts);
        return `Gemini ${opts?.antigravityAccount?.usageKey || "none"}`;
      },
      stdout,
      stdin,
      env: { AI_BATTERY_STATE_DIR: root },
      resolveContext: () => ({ ...tab, startedAt: "t1", clientHeight: 800 }),
      autoExitEnabled: false,
      focusBounceEnabled: false
    });
    stdin.emit("data", "q");
    await running;
    assert.ok(observed.some(o => o?.antigravityAccount?.usageKey === "key_newer" && o?.activeProviders?.has("antigravity")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("single-tab <-> multi-tab transitions migrate bar lease and prevent duplicate shared bars", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-tab-migrate-"));
  try {
    const sharedRoot = path.join(root, "shared-bars");
    const alive = new Set([5001, 5002, 7001]);
    const isAlive = pid => alive.has(pid);

    // 1. Bar 1 claims lease while WT tab strip is hidden ("single-tab") and pane 1 registers.
    const now = Date.now();
    const singleCtx = { window: 98765, tab: "single-tab" };
    const realCtx = { window: 98765, tab: "42-198744-4-99" };
    const claimed = claimSharedBar({ root: sharedRoot, context: singleCtx, pid: 5001, startedAt: "t1", now: now - 2000, isAlive });
    assert.equal(claimed.claimed, true);
    registerAiSession({
      root: sharedRoot,
      context: { ...singleCtx, console: 111, ownerPid: 7001 },
      provider: "antigravity",
      persistentOwner: true,
      now: now - 2000
    });

    // 2. Even before migration completes, a duplicate bar seeing barPaneCount >= 2 is rejected.
    const dupReal = claimSharedBar({
      root: sharedRoot,
      context: realCtx,
      pid: 5002,
      startedAt: "t2",
      barPaneCount: 2,
      now: now - 1000,
      isAlive
    });
    assert.equal(dupReal.claimed, false);
    assert.equal(dupReal.reason, "already-active");

    // 3. Migrating "single-tab" -> "42-198744-4-99" moves lease & sessions and records redirect.
    const moved = migrateSharedBarTab({
      root: sharedRoot,
      window: 98765,
      fromTab: "single-tab",
      toTab: "42-198744-4-99",
      pid: 5001,
      startedAt: "t1",
      now: now - 500,
      isAlive
    });
    assert.equal(moved.migrated, true);
    assert.equal(isSharedBarActive({ root: sharedRoot, context: realCtx, now, isAlive }).active, true);
    assert.equal(isSharedBarActive({ root: sharedRoot, context: singleCtx, now, isAlive }).active, false);
    assert.equal(resolveMigratedTab({ root: sharedRoot, context: singleCtx, now }), "42-198744-4-99");
    assert.equal(listActiveAiSessions({ root: sharedRoot, context: realCtx, now, isAlive }).length, 1);

    // 4. Reverse duplicate guard: claiming "single-tab" while another live bar exists in the window is rejected.
    const dupSingle = claimSharedBar({
      root: sharedRoot,
      context: singleCtx,
      pid: 5002,
      startedAt: "t2",
      now,
      isAlive
    });
    assert.equal(dupSingle.claimed, false);
    assert.equal(dupSingle.reason, "already-active");
    assert.equal(listWindowSharedBarLeases({ root: sharedRoot, window: 98765, now, isAlive }).length, 1);

    // 5. paneUsageDecision follows migrated.json AND refuses to trigger when barPaneCount > 0.
    let triggers = 0;
    const migratedPane = paneUsageDecision("antigravity", {
      env: { AI_BATTERY_STATE_DIR: root, AI_BATTERY_SPLIT_BAR: "auto" },
      platform: "win32",
      resolveContext: () => ({
        window: 98765,
        tab: "single-tab",
        console: 111,
        ownerPid: 7001,
        persistentOwner: true,
        foreground: true,
        paneCount: 3,
        barPaneCount: 1
      }),
      resolveTrigger: () => ({ key: "f24", vk: 0x87 }),
      triggerAttach: () => { triggers += 1; return true; },
      isAlive: () => true
    });
    assert.equal(migratedPane.sharedBar, true);
    assert.equal(migratedPane.showUsage, false);
    assert.equal(triggers, 0);

    // Even with no lease on a different tab, barPaneCount > 0 blocks F24 re-attach.
    const blockedByUiBar = paneUsageDecision("antigravity", {
      env: { AI_BATTERY_STATE_DIR: root, AI_BATTERY_SPLIT_BAR: "auto" },
      platform: "win32",
      resolveContext: () => ({
        window: 98766,
        tab: "tab-fresh",
        console: 222,
        ownerPid: 7001,
        persistentOwner: true,
        foreground: true,
        paneCount: 3,
        barPaneCount: 1
      }),
      resolveTrigger: () => ({ key: "f24", vk: 0x87 }),
      triggerAttach: () => { triggers += 1; return true; },
      isAlive: () => true
    });
    assert.equal(blockedByUiBar.sharedBar, false);
    assert.equal(triggers, 0);

    // 6. PaneContext.cs TriggerAttach must check CountBarPanes(panes) > 0 before sending F24.
    const cs = fs.readFileSync(new URL("../vendor/PaneContext.cs", import.meta.url), "utf8");
    assert.match(cs, /CountBarPanes\(panes\) > 0.*bar-already-present/);

    // 7. registerAiSession skips redundant unchanged persistent writes within minRewriteIntervalMs
    //    but writes immediately when account or geometry changes.
    const sessCtx = { window: 98765, tab: "42-198744-4-99", console: 555, ownerPid: 7001, startedAt: "st-1", accountId: "acct_1", accountKey: "key_1" };
    const firstReg = registerAiSession({ root: sharedRoot, context: sessCtx, provider: "antigravity", persistentOwner: true, cols: 80, now: now + 100 });
    assert.equal(Boolean(firstReg.skipped), false);
    const secondReg = registerAiSession({ root: sharedRoot, context: sessCtx, provider: "antigravity", persistentOwner: true, cols: 80, now: now + 2000 });
    assert.equal(secondReg.skipped, true);
    const changedAcct = registerAiSession({ root: sharedRoot, context: { ...sessCtx, accountId: "acct_2", accountKey: "key_2" }, provider: "antigravity", persistentOwner: true, cols: 80, now: now + 3000 });
    assert.equal(Boolean(changedAcct.skipped), false);
    assert.equal(changedAcct.record.accountKey, "key_2");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
