import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLinuxHudPlatform, desktopExecArg, linuxHudBusName, linuxHudStateDir, parseLinuxHudArgs } from "../lib/platforms/linux/hud.js";
import { createErrorLogTracker, formatHudError, hudRetryDelaySeconds, looksLikeCodeOrTrace } from "../lib/platforms/linux/hud-error.js";
import { cleanupBatteryArtifacts } from "../lib/core/uninstall.js";
import { createGnomeHudIntegration, gnomeHudMetadata } from "../lib/platforms/linux/gnome.js";

const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const linux = { skip: process.platform !== "linux" };
const nativeAvailable = process.platform === "linux"
  && spawnSync("dbus-run-session", ["--version"], { stdio: "ignore" }).status === 0
  && spawnSync("gjs", ["-c", "imports.gi.versions.Dbusmenu='0.4'; void imports.gi.Dbusmenu; void imports.gi.GdkPixbuf;"], { stdio: "ignore" }).status === 0;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-linux-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "xdg-data"), AI_BATTERY_STATE_DIR: path.join(root, "state") };
  const hud = createLinuxHudPlatform({ home, env, scriptDir: path.join(source, "bin") });
  return { root, home, env, hud };
}

test("Linux HUD options accept desktop controls and reject Windows-specific options", () => {
  assert.deepEqual(parseLinuxHudArgs(["--interval", "2", "--provider", "codex", "start"]), {
    action: "start", autostart: "status", interval: 2, provider: "codex", layout: "panel", scale: 1, codexIcon: "white", railText: "white", foreground: false, once: false
  });
  assert.equal(parseLinuxHudArgs(["rail", "black"]).railText, "black");
  assert.equal(parseLinuxHudArgs(["rail", "light"]).railText, "black");
  assert.equal(parseLinuxHudArgs(["rail", "dark"]).railText, "white");
  assert.equal(parseLinuxHudArgs(["rail", "--text", "black"]).railText, "black");
  assert.equal(parseLinuxHudArgs(["--codex-icon", "black"]).codexIcon, "black");
  assert.equal(parseLinuxHudArgs(["--codex-icon=white"]).codexIcon, "white");
  assert.equal(parseLinuxHudArgs(["rail"]).layout, "rail");
  assert.equal(parseLinuxHudArgs(["--rail"]).layout, "rail");
  assert.equal(parseLinuxHudArgs(["--layout", "rail"]).layout, "rail");
  assert.equal(parseLinuxHudArgs(["--layout=rail"]).layout, "rail");
  assert.equal(parseLinuxHudArgs(["--layout=panel"]).layout, "panel");
  assert.equal(parseLinuxHudArgs(["rail", "--scale", "1.5"]).scale, 1.5);
  assert.equal(parseLinuxHudArgs(["rail", "--scale=large"]).scale, 1.25);
  assert.equal(parseLinuxHudArgs(["rail", "--size", "small"]).scale, 0.85);
  assert.equal(parseLinuxHudArgs(["autostart", "on"]).autostart, "on");
  assert.equal(parseLinuxHudArgs(["--stop"]).action, "stop");
  for (const provider of ["gemini", "antigravity", "agy"]) {
    assert.equal(parseLinuxHudArgs(["--provider", provider]).provider, "antigravity");
  }
  for (const args of [["--interval"], ["--interval", "0"], ["--interval", "Infinity"], ["--provider", "invalid"],
    ["--layout", "stack"], ["--layout=invalid"], ["--scale", "0.1"], ["--scale=huge"], ["--codex-icon", "red"], ["--codex-icon=blue"], ["--text", "red"], ["--dock-console"], ["start", "stop"], ["autostart", "invalid"]]) {
    assert.throws(() => parseLinuxHudArgs(args), /ai-battery hud --help/);
  }
});

test("Linux HUD bus names follow isolated state roots across package locations", () => {
  assert.equal(linuxHudStateDir({ XDG_STATE_HOME: "/private/state" }), path.join("/private/state", "ai-battery"));
  assert.equal(linuxHudStateDir({ AI_BATTERY_STATE_DIR: "portable" }), "portable");
  const left = linuxHudBusName("/private/state/ai-battery");
  assert.equal(left, linuxHudBusName("/private/state/./ai-battery"));
  assert.notEqual(left, linuxHudBusName("/another/state/ai-battery"));
  assert.match(left, /^org\.hnode\.AiBattery\.Hud\.state_[a-f0-9]{16}$/);
});

test("Linux autostart preserves foreign files and symlinks", linux, (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.hud.desktopFile), { recursive: true });
  fs.writeFileSync(f.hud.desktopFile, "[Desktop Entry]\nName=Another app\nExec=/bin/true\n");
  const before = fs.readFileSync(f.hud.desktopFile, "utf8");
  assert.throws(() => f.hud.linuxAutostartEnable(parseLinuxHudArgs([])), /ownership/);
  assert.throws(() => f.hud.linuxAutostartDisable(), /ownership/);
  assert.equal(fs.readFileSync(f.hud.desktopFile, "utf8"), before);
  fs.unlinkSync(f.hud.desktopFile);
  const target = path.join(f.root, "foreign.desktop");
  fs.writeFileSync(target, before);
  fs.symlinkSync(target, f.hud.desktopFile);
  assert.throws(() => f.hud.linuxAutostartEnable(parseLinuxHudArgs([])), /ownership/);
  assert.throws(() => f.hud.linuxAutostartDisable(), /ownership/);
  assert.equal(fs.readFileSync(target, "utf8"), before);
});

test("Linux desktop startup preserves argv and environment without shell expansion", { skip: !nativeAvailable }, (t) => {
  const f = fixture(t);
  const bin = path.join(f.root, '사용자 path "quotes" $HOME `cmd` 50% \\');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(f.root, "launched.json");
  fs.writeFileSync(path.join(bin, "ai-battery-hud.js"), `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),home:process.env.HOME,codex:process.env.CODEX_HOME,language:process.env.LANGUAGE}));`);
  f.env.CODEX_HOME = '/tmp/코덱스 home $literal "quote" 80%';
  f.env.LANGUAGE = "ko";
  const hud = createLinuxHudPlatform({ home: f.home, env: f.env, scriptDir: bin });
  const file = hud.linuxAutostartEnable(parseLinuxHudArgs(["--interval", "2", "--provider", "claude"]));
  const result = spawnSync("gio", ["launch", file], { env: f.env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(log) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  assert.ok(fs.existsSync(log), "Desktop entry did not launch the expected executable");
  assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), {
    argv: ["start", "--interval", "2", "--provider", "claude"], home: f.home, codex: f.env.CODEX_HOME, language: "ko"
  });
  hud.linuxAutostartDisable();
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => desktopExecArg("line\nbreak"));
});

test("Linux reset only removes owned panel artwork and logs", linux, (t) => {
  const f = fixture(t);
  const state = f.env.AI_BATTERY_STATE_DIR;
  const icon = path.join(state, "linux-hud", `icon-${"a".repeat(64)}.svg`);
  const note = path.join(state, "linux-hud", "notes.svg");
  const detail = path.join(state, "linux-hud", `detail-${"b".repeat(64)}.svg`);
  fs.mkdirSync(path.dirname(icon), { recursive: true });
  fs.writeFileSync(icon, "<svg/>");
  fs.writeFileSync(detail, "<svg/>");
  fs.writeFileSync(note, "user content");
  fs.writeFileSync(path.join(state, "linux-hud.log"), "owned log");
  const result = cleanupBatteryArtifacts({ roots: [state], home: f.home });
  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(icon), false);
  assert.equal(fs.existsSync(detail), false);
  assert.equal(fs.existsSync(path.join(state, "linux-hud.log")), false);
  assert.equal(fs.readFileSync(note, "utf8"), "user content");
});

function gnomeFixture(t, info = { available: true, version: "50.1", allowed: true, state: null }) {
  const f = fixture(t);
  const calls = [];
  const integration = createGnomeHudIntegration({ home: f.home, env: { ...f.env, XDG_DATA_HOME: path.join(f.root, "data") },
    run(_command, argv) {
      calls.push(argv[2]);
      return { status: 0, stdout: JSON.stringify({ ...info, accepted: info.state !== null }) };
    } });
  return { ...f, integration, calls, info };
}

test("GNOME menu integration installs once and removes only its own files", (t) => {
  const f = gnomeFixture(t);
  assert.equal(gnomeHudMetadata.uuid, "ai-battery@hnode");
  assert.equal(f.integration.prepare().pending, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.integration.target, "metadata.json"), "utf8")), gnomeHudMetadata);
  assert.match(fs.readFileSync(path.join(f.integration.target, "extension.js"), "utf8"), /AI Battery managed GNOME panel/);
  f.info.state = 1;
  assert.equal(f.integration.prepare().pending, false);
  const note = path.join(f.integration.target, "notes.txt");
  fs.writeFileSync(note, "user data");
  assert.equal(f.integration.remove().changed, true);
  assert.equal(fs.existsSync(path.join(f.integration.target, "extension.js")), false);
  assert.equal(fs.readFileSync(note, "utf8"), "user data");
  assert.equal(f.calls.at(-1), "disable");
});

test("GNOME UUID migration removes the managed old identity and preserves unrelated files", (t) => {
  const f = gnomeFixture(t);
  const legacy = path.join(path.dirname(f.integration.target), "ai-battery@hnode.dev");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "metadata.json"), JSON.stringify({ ...gnomeHudMetadata, uuid: "ai-battery@hnode.dev" }));
  fs.writeFileSync(path.join(legacy, "extension.js"), "old managed code");
  fs.writeFileSync(path.join(legacy, "notes.txt"), "user content");
  const result = f.integration.prepare();
  assert.deepEqual(result.migrated, ["ai-battery@hnode.dev"]);
  assert.equal(path.basename(result.path), "ai-battery@hnode");
  assert.equal(fs.existsSync(path.join(legacy, "metadata.json")), false);
  assert.equal(fs.existsSync(path.join(legacy, "extension.js")), false);
  assert.equal(fs.readFileSync(path.join(legacy, "notes.txt"), "utf8"), "user content");
  assert.deepEqual(f.calls, ["info", "disable", "enable"]);
  assert.deepEqual(f.integration.prepare().migrated, []);
  assert.equal(fs.readFileSync(path.join(legacy, "notes.txt"), "utf8"), "user content");
});

test("GNOME reset cleans a managed legacy UUID before it has been migrated", (t) => {
  const f = gnomeFixture(t);
  const legacy = path.join(path.dirname(f.integration.target), "ai-battery@hnode.dev");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "metadata.json"), JSON.stringify({ ...gnomeHudMetadata, uuid: "ai-battery@hnode.dev" }));
  fs.writeFileSync(path.join(legacy, "extension.js"), "old managed code");
  assert.equal(f.integration.remove().changed, true);
  assert.equal(fs.existsSync(legacy), false);
  assert.deepEqual(f.calls, ["disable"]);
});

test("GNOME migration preserves foreign legacy extensions before modifying the new installation", (t) => {
  const f = gnomeFixture(t);
  const legacy = path.join(path.dirname(f.integration.target), "ai-battery@hnode.dev");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "metadata.json"), JSON.stringify({ uuid: "ai-battery@hnode.dev" }));
  fs.writeFileSync(path.join(legacy, "extension.js"), "foreign code");
  assert.throws(() => f.integration.prepare(), /ownership/);
  assert.equal(fs.existsSync(f.integration.target), false);
  assert.equal(fs.readFileSync(path.join(legacy, "extension.js"), "utf8"), "foreign code");
  assert.deepEqual(f.calls, ["info"]);
});

test("GNOME menu integration preserves foreign files and symlink replacements", linux, (t) => {
  const f = gnomeFixture(t);
  fs.mkdirSync(f.integration.target, { recursive: true });
  const metadata = path.join(f.integration.target, "metadata.json");
  const code = path.join(f.integration.target, "extension.js");
  fs.writeFileSync(metadata, JSON.stringify({ uuid: gnomeHudMetadata.uuid }));
  fs.writeFileSync(code, "foreign code");
  assert.throws(() => f.integration.prepare(), /ownership/);
  assert.throws(() => f.integration.remove(), /ownership/);
  assert.equal(fs.readFileSync(code, "utf8"), "foreign code");
  fs.writeFileSync(metadata, JSON.stringify(gnomeHudMetadata));
  const foreign = path.join(f.root, "foreign.js");
  fs.writeFileSync(foreign, "keep this");
  fs.unlinkSync(code);
  fs.symlinkSync(foreign, code);
  assert.throws(() => f.integration.prepare(), /ownership/);
  assert.throws(() => f.integration.remove(), /ownership/);
  assert.equal(fs.readFileSync(foreign, "utf8"), "keep this");
  assert.ok(f.calls.every(action => action === "info"));
});

test("Other desktops retain their standard tray without installing a GNOME extension", (t) => {
  for (const info of [{ available: false }, { available: true, version: "44.0" }]) {
    const f = gnomeFixture(t, info);
    assert.deepEqual(f.integration.prepare(), { supported: false });
    assert.equal(fs.existsSync(f.integration.target), false);
    assert.deepEqual(f.calls, ["info"]);
  }
});

// A private session bus exercises the real GJS service without touching the user's panel.
async function linuxSessionScenario() {
  const assert = (await import("node:assert/strict")).default;
  const fs = (await import("node:fs")).default;
  const path = (await import("node:path")).default;
  const { spawn, spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const source = process.env.AI_BATTERY_TEST_SOURCE;
  const root = process.env.AI_BATTERY_TEST_ROOT;
  const { createLinuxHudPlatform } = await import(pathToFileURL(path.join(source, "lib/platforms/linux/hud.js")));
  const cli = path.join(source, "bin/ai-battery.js");
  const env = { ...process.env, HOME: path.join(root, "home"), CODEX_HOME: path.join(root, "codex"),
    XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "xdg-data"), GIO_USE_VFS: "local",
    AI_BATTERY_STATE_DIR: path.join(root, "state"), AI_BATTERY_DATA_DIR: path.join(root, "data"),
    AI_BATTERY_SHARED_USAGE_STATE_DIR: path.join(root, "shared"), DISPLAY: ":test", LANGUAGE: "ko", AI_BATTERY_NO_UPDATE_CHECK: "1" };
  fs.mkdirSync(path.join(env.CODEX_HOME, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(env.CODEX_HOME, "sessions", "test.jsonl"), JSON.stringify({
    timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: "codex",
      primary: { used_percent: 26, window_minutes: 300, resets_at: 4102444800 } } }
  }) + "\n");
  const mode = path.join(root, "worker-mode");
  fs.writeFileSync(mode, "ok");
  const nodeWrapper = path.join(root, "node-wrapper");
  fs.writeFileSync(nodeWrapper, `#!/usr/bin/env node\nconst fs=require('node:fs');const m=fs.readFileSync(${JSON.stringify(mode)},'utf8');if(m==='error'){console.error('fixture usage failure');process.exit(1)}if(m==='trace'){console.error("node:internal/modules/cjs/loader:1568\\n  throw err;\\n  ^\\n\\nError: Cannot find module '/tmp/ai-battery/lib/platforms/linux/panel-snapshot.js'\\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1564:15) {\\n  code: 'MODULE_NOT_FOUND',\\n  requireStack: []\\n}\\n\\nNode.js v24.22.1");process.exit(1)}const r=require('node:child_process').spawnSync(${JSON.stringify(process.execPath)},process.argv.slice(2),{stdio:'inherit',env:process.env});process.exit(r.status??1);`, { mode: 0o755 });
  const hud = createLinuxHudPlatform({ env, home: env.HOME, scriptDir: path.dirname(cli), node: nodeWrapper });
  const wait = async predicate => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail("Timed out waiting for Linux panel state");
  };
  const watcherPath = path.join(root, "watcher.js");
  const watcherReady = path.join(root, "watcher-ready");
  fs.writeFileSync(watcherPath, `import Gio from 'gi://Gio';import GLib from 'gi://GLib';
    const xml='<node><interface name="org.kde.StatusNotifierWatcher"><method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method></interface></node>';
    let exported;const owner=Gio.bus_own_name(Gio.BusType.SESSION,'org.kde.StatusNotifierWatcher',Gio.BusNameOwnerFlags.NONE,c=>{exported=Gio.DBusExportedObject.wrapJSObject(xml,{RegisterStatusNotifierItem(){}});exported.export(c,'/StatusNotifierWatcher');},()=>{GLib.file_set_contents(ARGV[0],new TextEncoder().encode('ready'));},()=>{});
    new GLib.MainLoop(null,false).run();`);
  let watcher;
  let presenter;
  const startWatcher = async () => {
    fs.rmSync(watcherReady, { force: true });
    watcher = spawn("gjs", ["-m", watcherPath, watcherReady], { env, stdio: "ignore" });
    await wait(() => fs.existsSync(watcherReady));
  };
  const stopWatcher = async () => {
    if (!watcher) return;
    const ended = new Promise(resolve => watcher.once("exit", resolve));
    watcher.kill("SIGTERM");
    await ended;
    watcher = null;
  };
  const probePath = path.join(root, "probe.js");
  fs.writeFileSync(probePath, `import Gio from 'gi://Gio';import GLib from 'gi://GLib';
    function unpack(v){if(v instanceof GLib.Variant)return unpack(v.deepUnpack());if(Array.isArray(v))return v.map(unpack);if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,unpack(x)]));return v;}
    const properties=unpack(Gio.DBus.session.call_sync(ARGV[0],'/StatusNotifierItem','org.freedesktop.DBus.Properties','GetAll',new GLib.Variant('(s)',['org.kde.StatusNotifierItem']),null,Gio.DBusCallFlags.NONE,3000,null))[0];
    const layout=unpack(Gio.DBus.session.call_sync(ARGV[0],'/Menu','com.canonical.dbusmenu','GetLayout',new GLib.Variant('(iias)',[0,-1,['label','visible']]),null,Gio.DBusCallFlags.NONE,3000,null));
    print(JSON.stringify({properties,labels:layout[1][2].map(row=>row[1].label).filter(Boolean)}));`);
  const probe = () => {
    const result = spawnSync("gjs", ["-m", probePath, hud.busName], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const status = () => hud.linuxHudControl("status");
  const capture = [];
  console.log = text => capture.push(text);
  try {
    hud.runLinuxHud(["--interval", "1"]);
    assert.ok(capture.some(line => line.includes("HUD: waiting")));
    assert.equal(status().registered, false);
    await startWatcher();
    await wait(() => status().registered);
    const initial = status();
    assert.equal(initial.rows.find(row => row.provider === "codex").percent, 74);
    const view = probe();
    assert.equal(view.properties.ItemIsMenu, true);
    assert.equal(view.properties.Menu, "/Menu");
    assert.ok(view.labels.some(label => /Codex.*74%/.test(label)));
    assert.ok(view.labels.includes("새로고침"));
    assert.ok(view.labels.includes("AI Battery 종료"));
    const artwork = fs.readFileSync(initial.icon, "utf8");
    assert.match(artwork, /#FFFFFF/);
    assert.match(artwork, /#D97706/);
    assert.equal(fs.readFileSync(initial.detailImage, "utf8"), fs.readFileSync(path.join(env.AI_BATTERY_STATE_DIR, "macos-menu-detail.svg"), "utf8"));
    assert.match(fs.readFileSync(initial.detailImage, "utf8"), /width="404"/);
    const presenterPath = path.join(root, "presenter.js");
    const presenterReady = path.join(root, "presenter-ready");
    fs.writeFileSync(presenterPath, `import Gio from 'gi://Gio';import GLib from 'gi://GLib';
      Gio.DBus.session.call_sync(ARGV[0],'/org/hnode/AiBattery/Hud','org.hnode.AiBattery.Hud','Claim',null,null,Gio.DBusCallFlags.NONE,3000,null);
      GLib.file_set_contents(ARGV[1],new TextEncoder().encode('ready'));new GLib.MainLoop(null,false).run();`);
    presenter = spawn("gjs", ["-m", presenterPath, hud.busName, presenterReady], { env, stdio: "ignore" });
    await wait(() => fs.existsSync(presenterReady));
    assert.equal(status().presentation, "gnome");
    assert.equal(probe().properties.Status, "Passive");
    const presenterEnded = new Promise(resolve => presenter.once("exit", resolve));
    presenter.kill("SIGTERM");
    await presenterEnded;
    presenter = null;
    await wait(() => status().presentation === "status-notifier");
    assert.equal(probe().properties.Status, "Active");

    fs.writeFileSync(mode, "error");
    hud.linuxHudControl("refresh");
    await wait(() => status().error?.includes("fixture usage failure"));
    assert.equal(status().icon, initial.icon);
    assert.ok(probe().labels.some(label => label.includes("사용량 조회 실패")));

    fs.writeFileSync(mode, "trace");
    hud.linuxHudControl("refresh");
    await wait(() => status().error?.includes("HUD 실행 파일을 찾을 수 없습니다"));
    assert.ok(!status().error.includes("node:internal"));
    assert.ok(!status().error.includes("throw err"));
    assert.ok(!status().error.includes("MODULE_NOT_FOUND"));
    const traceMenu = probe().labels.find(label => label.includes("사용량 조회 실패")) || "";
    assert.ok(traceMenu.includes("HUD 실행 파일을 찾을 수 없습니다"));
    assert.ok(!traceMenu.includes("node:internal"));
    assert.ok(!traceMenu.includes("at Module._resolveFilename"));
    const hudLog = fs.readFileSync(path.join(env.AI_BATTERY_STATE_DIR, "linux-hud.log"), "utf8");
    assert.match(hudLog, /MODULE_NOT_FOUND/);

    fs.writeFileSync(mode, "ok");
    hud.linuxHudControl("refresh");
    await wait(() => !status().error);

    const off = spawnSync(process.execPath, [cli, "off", "codex"], { env, encoding: "utf8" });
    assert.equal(off.status, 0, off.stderr);
    hud.linuxHudControl("refresh");
    await wait(() => status().rows.every(row => row.provider !== "codex"));
    assert.ok(!probe().labels.some(label => label.startsWith("Codex")));

    await stopWatcher();
    await wait(() => !status().registered);
    await startWatcher();
    await wait(() => status().registered);
    hud.runLinuxHud(["start", "--provider", "claude"]);
    assert.notEqual(status().pid, initial.pid);
    assert.equal(status().provider, "claude");
    assert.throws(() => hud.runLinuxHud(["--dock-console"]));
    assert.equal(status().running, true);
    hud.runLinuxHud(["stop"]);
    assert.equal(status().running, false);
    hud.runLinuxHud(["autostart", "on"]);
    hud.runLinuxHud(["start"]);
    const reset = spawnSync(process.execPath, [cli, "reset", "hud", "--json"], { env, encoding: "utf8", timeout: 10000 });
    assert.equal(reset.status, 0, reset.stderr);
    assert.equal(status().running, false);
    assert.equal(fs.existsSync(hud.desktopFile), false);
    process.stdout.write("Linux panel registration, menu, data refresh, stale recovery, visibility, unlock reconnect, restart and stop passed.\n");
  } finally {
    presenter?.kill("SIGTERM");
    try { if (status().running) hud.linuxHudControl("quit"); } catch {}
    await stopWatcher();
  }
}

test("native Linux HUD registers, refreshes and reconnects on an isolated desktop bus", { skip: !nativeAvailable }, (t) => {
  const f = fixture(t);
  const result = spawnSync("dbus-run-session", ["--", process.execPath, "--input-type=module"], {
    env: { ...process.env, AI_BATTERY_TEST_SOURCE: source, AI_BATTERY_TEST_ROOT: f.root },
    input: `await (${linuxSessionScenario.toString()})();`, encoding: "utf8", timeout: 35000
  });
  assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Linux panel registration/);
});

test("Linux and macOS rail HUD options, autostart, process matching, and SVG rendering work", async (t) => {
  const f = fixture(t);
  const { renderRailImage, renderMenuBarImage } = await import("../lib/cli.js");
  const { createMacHudPlatform } = await import("../lib/platforms/macos/hud.js");

  const prevStateDir = process.env.AI_BATTERY_STATE_DIR;
  process.env.AI_BATTERY_STATE_DIR = f.env.AI_BATTERY_STATE_DIR;
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.AI_BATTERY_STATE_DIR;
    else process.env.AI_BATTERY_STATE_DIR = prevStateDir;
  });

  const defaultMenuSvg = fs.readFileSync(renderMenuBarImage({
    results: [{ provider: "codex", ok: true, running: true, percentRemaining: 80 }]
  }), "utf8");
  assert.match(defaultMenuSvg, /fill="#FFFFFF"/);
  assert.doesNotMatch(defaultMenuSvg, /fill="#000000"/);

  const blackMenuSvg = fs.readFileSync(renderMenuBarImage({
    results: [{ provider: "codex", ok: true, running: true, percentRemaining: 80 }]
  }, { codexIcon: "black" }), "utf8");
  assert.match(blackMenuSvg, /fill="#000000"/);

  const blackPanelTextSvg = fs.readFileSync(renderMenuBarImage({
    results: [{ provider: "codex", ok: true, running: true, percentRemaining: 80 }]
  }, { text: "black" }), "utf8");
  assert.match(blackPanelTextSvg, /fill="#000000"/);
  assert.match(blackPanelTextSvg, /stroke="#141418"/);
  assert.match(blackPanelTextSvg, /fill="#141418"/);

  const darkTextSvg = fs.readFileSync(renderRailImage({
    results: [{ provider: "codex", ok: true, running: true, percentRemaining: 76 }]
  }, { text: "black" }), "utf8");
  assert.match(darkTextSvg, /fill="#141418"/);

  const svgPath = renderRailImage({
    results: [
      { provider: "codex", ok: true, running: true, percentRemaining: 76, primary: { windowMinutes: 300, resetAt: "2026-12-02T12:00:00Z" }, secondary: { windowMinutes: 10080, remainingPercent: 88 } },
      { provider: "claude", ok: true, running: false, percentRemaining: 42, primary: { windowMinutes: 300 }, secondary: { windowMinutes: 10080, remainingPercent: 60 } },
      { provider: "antigravity", ok: true, running: true, percentRemaining: 19, primary: { windowMinutes: 300 }, secondary: { windowMinutes: 10080, remainingPercent: 30 } }
    ]
  }, { scale: 1.5 });
  const svg = fs.readFileSync(svgPath, "utf8");
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="66" height="566" viewBox="0 0 44 377"/);
  assert.doesNotMatch(svg, /fill="#1C1C20"/);
  assert.match(svg, />CDX</);
  assert.match(svg, />CLD</);
  assert.match(svg, />AGY</);
  assert.match(svg, />76%</);
  assert.match(svg, />88%</);

  assert.notEqual(linuxHudBusName("/private/state/ai-battery", "panel"), linuxHudBusName("/private/state/ai-battery", "rail"));

  const desktop = f.hud.linuxAutostartEnable(parseLinuxHudArgs(["rail", "--interval", "5", "--provider", "codex", "--scale", "1.25"]));
  assert.equal(path.basename(desktop), "ai-battery-hud-rail.desktop");
  const desktopText = fs.readFileSync(desktop, "utf8");
  assert.match(desktopText, /--layout/);
  assert.match(desktopText, /rail/);
  assert.match(desktopText, /--scale/);
  assert.match(desktopText, /1\.25/);
  f.hud.linuxAutostartDisable("rail");

  const macHud = createMacHudPlatform({
    macStatusPath: path.join(source, "bin", "ai-battery-macos-status.applescript"),
    macRailPath: path.join(source, "bin", "ai-battery-macos-rail.applescript"),
    relevantEnvPrefix: () => "",
    scriptDir: path.join(source, "bin"),
    shellQuote: v => `'${v}'`,
    home: f.home,
    runLaunchctl: () => ({ status: 0 })
  });
  assert.equal(macHud.macHudCommandMatches("osascript /app/bin/ai-battery-macos-rail.applescript 'node cli --rail-image'"), true);
  assert.equal(macHud.macHudCommandMatches("osascript /app/bin/ai-battery-macos-rail.applescript 'node cli --rail-image'", "menu-bar"), false);
  assert.equal(macHud.macHudCommandMatches("osascript /app/bin/ai-battery-macos-rail.applescript 'node cli'"), false);
  const plist = macHud.macAutostartEnable({ interval: 3, provider: "all", layout: "rail", scale: 1.5 });
  assert.equal(path.basename(plist), "com.ai-battery.hud.rail.plist");
  const plistText = fs.readFileSync(plist, "utf8");
  assert.match(plistText, /<string>--layout<\/string>\s*<string>rail<\/string>/);
  assert.match(plistText, /<string>--scale<\/string>\s*<string>1\.5<\/string>/);
  macHud.macAutostartDisable("rail");

  // Verify Linux and macOS floating rail HUDs include fullscreen auto-hide logic
  const linuxRailSrc = fs.readFileSync(path.join(source, "lib/platforms/linux/rail.js"), "utf8");
  assert.match(linuxRailSrc, /isFullscreenOnRailMonitor/);
  assert.match(linuxRailSrc, /Gdk\.WindowState\.FULLSCREEN/);
  assert.match(linuxRailSrc, /setHiddenForFullscreen/);
  const macRailSrc = fs.readFileSync(path.join(source, "bin/ai-battery-macos-rail.applescript"), "utf8");
  assert.match(macRailSrc, /use framework "Quartz"/);
  assert.match(macRailSrc, /isFullscreenOnPanelScreen_/);
  assert.match(macRailSrc, /CGWindowListCopyWindowInfo/);
  assert.match(macRailSrc, /orderOut:/);
});

test("Linux HUD error formatter hides stack traces and source snippets while throttling repeated logs", () => {
  const moduleNotFoundTrace = [
    "node:internal/modules/cjs/loader:1568",
    "  throw err;",
    "  ^",
    "",
    "Error: Cannot find module '/home/user/ai-battery/lib/platforms/linux/panel-snapshot.js'",
    "    at Module._resolveFilename (node:internal/modules/cjs/loader:1564:15)",
    "    at Module._load (node:internal/modules/cjs/loader:1341:5) {",
    "  code: 'MODULE_NOT_FOUND',",
    "  requireStack: []",
    "}",
    "",
    "Node.js v24.22.1"
  ].join("\n");

  assert.equal(looksLikeCodeOrTrace(moduleNotFoundTrace), true);
  assert.equal(
    formatHudError(moduleNotFoundTrace, { language: "ko" }),
    "HUD 실행 파일을 찾을 수 없습니다 · ai-battery hud start로 다시 시작하세요"
  );
  assert.equal(
    formatHudError(moduleNotFoundTrace, { language: "en" }),
    "HUD files missing · restart with ai-battery hud start"
  );

  const refErr = "scaledWidth is not defined";
  assert.equal(looksLikeCodeOrTrace(refErr), true);
  assert.equal(formatHudError(refErr, { language: "ko" }), "일시적 내부 오류 (linux-hud.log 확인)");
  assert.equal(formatHudError(refErr, { language: "en", logName: "linux-rail.log" }), "Temporary internal error (see linux-rail.log)");

  const syntaxErr = "file:///app/lib/cli.js:123\nSyntaxError: Unexpected token '}'";
  assert.equal(looksLikeCodeOrTrace(syntaxErr), true);
  assert.doesNotMatch(formatHudError(syntaxErr, { language: "ko" }), /SyntaxError|cli\.js/);

  assert.equal(formatHudError("", { language: "ko", timedOut: true }), "응답 시간이 초과되었습니다");
  assert.equal(formatHudError("", { language: "en", timedOut: true }), "Request timed out");

  assert.equal(looksLikeCodeOrTrace("fixture usage failure"), false);
  assert.equal(formatHudError("fixture usage failure", { language: "ko" }), "fixture usage failure");
  assert.equal(formatHudError("Error: Clean short error", { language: "en" }), "Clean short error");
  assert.equal(formatHudError("a".repeat(200), { language: "en" }).length, 120);

  assert.equal(hudRetryDelaySeconds({ interval: 2, consecutiveErrors: 1 }), 2);
  assert.equal(hudRetryDelaySeconds({ interval: 2, consecutiveErrors: 2 }), 5);
  assert.equal(hudRetryDelaySeconds({ interval: 2, consecutiveErrors: 3 }), 10);
  assert.equal(hudRetryDelaySeconds({ interval: 2, consecutiveErrors: 4 }), 30);

  const tracker = createErrorLogTracker({ repeatIntervalMs: 60000 });
  assert.deepEqual(tracker.record(moduleNotFoundTrace, 1000), [`ai-battery-hud: ${moduleNotFoundTrace}`]);
  assert.deepEqual(tracker.record(moduleNotFoundTrace, 3000), []);
  assert.deepEqual(tracker.record(moduleNotFoundTrace, 5000), []);
  assert.deepEqual(tracker.record(moduleNotFoundTrace, 62000), ["ai-battery-hud: same error repeated 3 more time(s)"]);
  assert.deepEqual(tracker.record("other error", 64000), ["ai-battery-hud: other error"]);
  assert.deepEqual(tracker.record("other error", 66000), []);
  assert.deepEqual(tracker.clear(), ["ai-battery-hud: recovered after 2 failed check(s)"]);
  assert.deepEqual(tracker.clear(), []);

  const gnomeExtSrc = fs.readFileSync(path.join(source, "lib/platforms/linux/gnome-extension/extension.js"), "utf8");
  assert.match(gnomeExtSrc, /function formatMenuError/);
  assert.match(gnomeExtSrc, /line_wrap = true/);
});
