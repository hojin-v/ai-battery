// Opt-in real Windows Terminal test. Opens only its own test panes, sends no
// model prompts and leaves persistent CLI/terminal settings untouched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

assert.equal(process.platform, "win32");
const source = process.argv[2];
assert.ok(source, "Pass the package source directory");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-panes-"));
const installed = path.join(root, "package");
const state = path.join(root, "state");
const names = ["ai-battery-test-" + Date.now(), "ai-battery-test-other-" + Date.now()];
const quote = value => "'" + value.replace(/'/g, "''") + "'";
const settings = path.join(process.env.USERPROFILE, ".gemini", "antigravity-cli", "settings.json");
const original = fs.readFileSync(settings, "utf8");
function comparableSettings(text) {
  const value = JSON.parse(text);
  if (value.statusLine && typeof value.statusLine === "object") value.statusLine = {
    type: "command", padding: 0, enabled: true, stack_with_default: false, ...value.statusLine
  };
  const sort = item => Array.isArray(item) ? item.map(sort) : item && typeof item === "object"
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(value));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const contexts = new Map();
function copy(from, to) {
  if (fs.statSync(from).isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copy(path.join(from, name), path.join(to, name));
  } else fs.writeFileSync(to, fs.readFileSync(from));
}
function records(label) {
  try { return fs.readFileSync(path.join(root, label + ".jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse); } catch { return []; }
}
async function waitFor(check, description, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(description + "; records=" + JSON.stringify(Object.fromEntries(["a", "b", "c", "d"].map(label => [label, records(label).slice(-2)]))) + "; fixture=" + root);
}
function wt(window, args) {
  const result = spawnSync("wt.exe", ["-w", window, ...args], { encoding: "utf8", timeout: 10000, windowsHide: false });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}
function launch(label, window, split = false, mode = "default") {
  wt(window, [split ? "split-pane" : "new-tab", ...(split ? ["-V"] : []), "--title", "ai-battery test " + label,
    "powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "launch.ps1"), label, mode]);
}
async function expect(label, lines) {
  const record = await waitFor(() => records(label).findLast(item => item.lines === lines && item.header && item.context?.tab),
    label + ": expected " + lines + " native statusline rows");
  contexts.set(label, record.context);
  return record;
}
function stop(label) {
  const context = contexts.get(label) || records(label).findLast(item => item.context?.ownerPid)?.context;
  if (context?.ownerPid) { try { process.kill(context.ownerPid); } catch { /* Already closed. */ } }
}

try {
  fs.mkdirSync(installed);
  for (const file of ["package.json", "lib", "bin", "docs", "vendor"]) copy(path.join(source, file), path.join(installed, file));
  const cli = path.join(installed, "bin", "ai-battery.js");
  const paneModule = pathToFileURL(path.join(installed, "lib", "platforms", "windows", "pane-sharing.js")).href;
  process.env.AI_BATTERY_DATA_DIR = path.join(root, "data");
  const { ensurePaneContextHelper, nativePaneContext } = await import(paneModule);
  assert.ok(ensurePaneContextHelper(), "setup could not compile the native pane discovery helper");
  const hook = path.join(root, "hook.cjs");
  fs.writeFileSync(hook, [
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');",
    "(async()=>{const input=fs.readFileSync(0,'utf8'),label=process.argv[1];",
    "const result=spawnSync(process.execPath,[" + JSON.stringify(cli) + ",'capture-antigravity','--muted','--left-padding','1'],{input,encoding:'utf8',timeout:15000,env:process.env});",
    "const key=crypto.createHash('sha256').update('antigravity:'+process.env.WT_SESSION).digest('hex').slice(0,24);let context;try{context=JSON.parse(fs.readFileSync(path.join(process.env.AI_BATTERY_STATE_DIR,'pane-sharing','context-'+key+'.json'),'utf8')).context}catch{};",
    "const output=result.stdout||'',lines=output.trim().split(/\\r?\\n/).filter(Boolean);",
    "fs.appendFileSync(path.join(" + JSON.stringify(root) + ",label+'.jsonl'),JSON.stringify({at:Date.now(),lines:lines.length,header:!!lines[0],status:result.status,context,error:result.stderr})+'\\n');",
    "process.stdout.write(output);process.stderr.write(result.stderr||'');process.exitCode=result.status??1;})().catch(e=>{console.error(e);process.exitCode=1});"
  ].join("\n"));
  const loader = Buffer.from("require(" + JSON.stringify(hook) + ")").toString("base64");
  const command = "node -e eval(Buffer.from('" + loader + "','base64').toString())";
  for (const label of ["a", "b", "c", "d"]) {
    for (const mode of ["default", "always"]) fs.writeFileSync(path.join(root, label + "-" + mode + ".json"), JSON.stringify({ altScreenMode: mode,
      statusLine: { command: command + " " + label, stack_with_default: false } }));
  }
  fs.writeFileSync(path.join(root, "launch.ps1"), [
    "param([string]$Label,[string]$Mode)",
    "$env:AI_BATTERY_STATE_DIR=" + quote(state),
    "$env:AI_BATTERY_DATA_DIR=" + quote(path.join(root, "data")),
    "$env:AI_BATTERY_SHARED_USAGE_STATE_DIR=" + quote(path.join(root, "shared")),
    "$env:AI_BATTERY_NO_UPDATE_CHECK='1'",
    "$env:PATH=" + quote(path.dirname(process.execPath)) + "+';'+$env:PATH",
    "& (Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe') --settings (Join-Path " + quote(root) + " ($Label+'-'+$Mode+'.json')) --log-file (Join-Path " + quote(root) + " ($Label+'.log'))"
  ].join("\n"));
  launch("a", names[0]);
  const a = await expect("a", 2);
  launch("b", names[0], true, "always");
  const b = await expect("b", 1);
  assert.equal(a.context.window, b.context.window);
  assert.notEqual(a.context.ownerPid, b.context.ownerPid);
  launch("c", names[1]);
  const c = await expect("c", 2);
  assert.notEqual(a.context.window, c.context.window);
  stop("a");
  await expect("b", 2);
  launch("d", names[0]);
  await expect("d", 2);
  stop("d");
  await waitFor(() => nativePaneContext(b.context.ownerPid, "direct", true)?.tab === b.context.tab, "returning to the original tab");
  assert.equal(records("b").at(-1).lines, 2, "returning tab retains its usage row without forcing a native refresh");
  assert.ok(comparableSettings(fs.readFileSync(settings, "utf8")) === comparableSettings(original), "persistent Gemini settings changed");
  for (const label of ["a", "b", "c", "d"]) assert.ok(records(label).every(item => item.status === 0), label + ": statusline command failed");
  const report = { twoAgy: true, inlineAndFullscreen: true, isolatedWindows: true, closedOwnerTakeover: true, tabs: true, settingsPreserved: true };
  fs.writeFileSync(path.join(root, "report.json"), JSON.stringify(report));
  console.log(JSON.stringify({ ...report, fixture: root }));
} finally {
  for (const label of ["a", "b", "c", "d"]) stop(label);
  // Keep private logs locally for failed-test diagnosis; only metadata goes to stdout.
}
