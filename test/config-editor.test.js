import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";
import { editDisplayConfig } from "../lib/core/config-editor.js";

const CLI = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
const HELPER = fileURLToPath(new URL("./helpers/config-editor.py", import.meta.url));
const posix = { skip: process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0 };

function run(t, scenario, language = "ko") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-editor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = spawnSync("python3", [HELPER, process.execPath, CLI, root, scenario, language], { encoding: "utf8", timeout: 12000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const report = JSON.parse(result.stdout);
  report.output = Buffer.from(report.output, "base64").toString("utf8");
  assert.equal(report.modeRestored, true, "raw mode and echo must be restored");
  assert.ok(report.output.includes("\x1b[?25h"), "cursor must be restored");
  assert.doesNotMatch(report.output, /\x1b\[\?1049[hl]/, "editor must remain inline");
  return report;
}

test("config opens inline, reorders with arrows and saves with Enter", posix, t => {
  const result = run(t, "save");
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /표시 도구·순서/);
  assert.match(result.output, /←→ 순서 이동/);
  assert.match(result.output, /Enter 저장 · Esc 취소/);
  assert.match(result.output, /Space 표시\/숨김/);
  assert.deepEqual(result.config.providerOrder, ["codex", "antigravity", "claude"]);
  assert.equal(result.config.providers.claude, false);
  assert.equal(result.config.extra, "preserve");
  assert.match(result.output, /표시 설정 저장: Codex → Gemini/);
});

test("config toggles a provider with Space and saves visibility together with order", posix, t => {
  const result = run(t, "toggle-save");
  assert.equal(result.exitCode, 0);
  assert.equal(result.config.providers.claude, true);
  assert.deepEqual(result.config.providerOrder, ["codex", "antigravity", "claude"]);
  assert.match(result.output, /\[ \] Claude/);
  assert.match(result.output, /\[x\] Claude/);
  assert.match(result.output, /표시 설정 저장: Codex → Gemini → Claude/);
});

test("config can hide every provider without removing them from the editor", posix, t => {
  const result = run(t, "disable-all");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.config.providers, { codex: false, claude: false, antigravity: false });
  assert.match(result.output, /미리보기: 모두 숨김/);
});

for (const scenario of ["cancel", "new-cancel", "interrupt"]) {
  test(`config ${scenario} restores the terminal and leaves settings untouched`, posix, t => {
    const result = run(t, scenario);
    assert.equal(result.exitCode, scenario === "interrupt" ? 130 : 0);
    assert.equal(result.unchanged, true);
    assert.match(result.output, /설정을 취소했습니다/);
  });
}

test("config preserves settings changed by another process while the editor is open", posix, t => {
  const result = run(t, "concurrent");
  assert.equal(result.exitCode, 0);
  assert.equal(result.config.providers.codex, false);
  assert.equal(result.config.extra, "changed while editing");
  assert.deepEqual(result.config.providerOrder, ["codex", "antigravity", "claude"]);
});

test("config merges toggled providers without overwriting another process's visibility changes", posix, t => {
  const result = run(t, "concurrent-toggle");
  assert.equal(result.exitCode, 0);
  assert.equal(result.config.providers.codex, false);
  assert.equal(result.config.providers.claude, true);
  assert.equal(result.config.extra, "changed while editing");
});

test("config remains usable after narrowing the terminal and follows the selected language", posix, t => {
  const result = run(t, "resize", "en");
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Tools & display order/);
  assert.match(result.output, /Enter save · Esc cancel/);
  assert.deepEqual(result.config.providerOrder, ["codex", "antigravity", "claude"]);
});

async function editorTerminal(t, language = "ko") {
  const terminal = new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  const output = new PassThrough();
  Object.assign(output, { columns: 80, rows: 24 });
  let writes = Promise.resolve();
  output.on("data", data => { writes = writes.then(() => new Promise(resolve => terminal.write(data.toString(), resolve))); });
  await new Promise(resolve => terminal.write("previous output\r\n$ ai-battery config\r\n", resolve));
  const done = editDisplayConfig({}, { input, output, language, color: false });
  const flush = () => writes;
  const lines = () => Array.from({ length: terminal.buffer.active.length }, (_, index) => terminal.buffer.active.getLine(index).translateToString(true)).filter(Boolean);
  const resize = async (columns, rows = 24) => {
    await flush();
    terminal.resize(columns, rows);
    Object.assign(output, { columns, rows });
    output.emit("resize");
    await flush();
  };
  t.after(async () => {
    input.emit("keypress", "", { name: "escape" });
    await done;
    await flush();
    terminal.dispose();
    input.destroy();
    output.destroy();
  });
  await flush();
  return { input, done, flush, lines, resize };
}

test("config shows every keyboard hint on one line", async t => {
  const editor = await editorTerminal(t);
  const hints = editor.lines().filter(line => /↑↓|Space|Enter|Esc/.test(line));
  assert.equal(hints.length, 1);
  assert.match(hints[0], /↑↓ 선택 · ←→ 순서 이동 · Space 표시\/숨김 · Enter 저장 · Esc 취소/);
});

test("config erases reflowed rows across repeated terminal resizes and preserves preceding output", async t => {
  const editor = await editorTerminal(t);
  for (const columns of [64, 55, 42, 32, 25, 24, 18, 32, 60, 80]) {
    await editor.resize(columns);
    // Rejoin wrapped shell output as well as inspecting the painted rows.
    const screen = editor.lines().join("\n");
    assert.equal((screen.match(/표시 도구·순서/g) || []).length, 1, `width ${columns}: ${screen}`);
    for (const provider of ["Codex", "Claude", "Gemini"]) {
      assert.equal(editor.lines().filter(line => line.includes(`[x] ${provider}`)).length, 1, `width ${columns}: ${screen}`);
    }
    editor.input.emit("keypress", "", { name: "down" });
    await editor.flush();
  }
  editor.input.emit("keypress", "", { name: "escape" });
  await editor.done;
  await editor.flush();
  assert.deepEqual(editor.lines(), ["previous output", "$ ai-battery config"]);
});

test("config keeps its controls on one line when the terminal height changes", async t => {
  const editor = await editorTerminal(t);
  for (const rows of [12, 8, 6, 3, 12, 24]) {
    await editor.resize(80, rows);
    const hints = editor.lines().filter(line => /↑↓|Space|Enter|Esc/.test(line));
    assert.equal(hints.length, 1, `height ${rows}`);
  }
});

test("editDisplayConfig sets orderChanged=false when only toggling visibility", async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  const output = new PassThrough();
  Object.assign(output, { columns: 80, rows: 24 });
  const promise = editDisplayConfig({
    providerOrder: ["codex", "claude", "antigravity"],
    providers: { codex: true, claude: true, antigravity: true }
  }, { input, output, language: "en", color: false });
  input.emit("keypress", " ", { name: "space" });
  input.emit("keypress", "\r", { name: "return" });
  const result = await promise;
  assert.equal(result.orderChanged, false);
  assert.equal(result.barPositionChanged, false);
  assert.equal(result.barPosition, "bottom");
  assert.deepEqual(result.providerChanges, { codex: false });
  input.destroy();
  output.destroy();
});

test("editDisplayConfig switches to bar position section via Tab and saves updated position", async t => {
  const editor = await editorTerminal(t, "ko");
  assert.match(editor.lines().join("\n"), /▸ 표시 도구·순서 │ 상태바 위치/);

  editor.input.emit("keypress", "\t", { name: "tab" });
  await editor.flush();
  const posScreen = editor.lines().join("\n");
  assert.match(posScreen, /표시 도구·순서 │ ▸ 상태바 위치/);
  assert.match(posScreen, /\[x\] 하단 \(bottom\)/);
  assert.doesNotMatch(posScreen, /미리보기/);
  assert.doesNotMatch(posScreen, /72%/);
  assert.match(posScreen, /↑↓ 선택 · Enter 저장 · Esc 취소 · Tab 전환/);

  editor.input.emit("keypress", "", { name: "down" });
  await editor.flush();
  assert.match(editor.lines().join("\n"), /\[x\] 상단 \(top\)/);

  editor.input.emit("keypress", "", { name: "down" });
  await editor.flush();
  const leftScreen = editor.lines().join("\n");
  assert.match(leftScreen, /\[x\] 좌측 \(left\)/);
  assert.match(leftScreen, /↑↓ 선택 · Enter 저장 · Esc 취소 · Tab 전환/);
  assert.match(leftScreen, /┌─────┬/);
  assert.match(leftScreen, /AGY/);
  assert.doesNotMatch(leftScreen, /\[AGY\]/);
  assert.match(leftScreen, /50%/);

  editor.input.emit("keypress", "\r", { name: "return" });
  const result = await editor.done;
  assert.equal(result.orderChanged, false);
  assert.equal(result.barPositionChanged, true);
  assert.equal(result.barPosition, "left");
});

test("editDisplayConfig lists off as the first bar position item and saves off with mockup", async t => {
  const editor = await editorTerminal(t, "ko");
  editor.input.emit("keypress", "\t", { name: "tab" });
  await editor.flush();
  const initialLines = editor.lines();
  const offIndex = initialLines.findIndex(line => line.includes("[ ] 표시 안 함 (off)"));
  const bottomIndex = initialLines.findIndex(line => line.includes("[x] 하단 (bottom)"));
  assert.ok(offIndex >= 0, `expected off item in: ${initialLines.join("\n")}`);
  assert.equal(bottomIndex, offIndex + 1, "off must be the first item directly above bottom");

  editor.input.emit("keypress", "", { name: "up" });
  await editor.flush();
  const offScreen = editor.lines().join("\n");
  assert.match(offScreen, /\[x\] 표시 안 함 \(off\)/);
  assert.match(offScreen, /상태바 표시 안 함/);
  assert.doesNotMatch(offScreen, /Gemini 50%/);

  editor.input.emit("keypress", "\r", { name: "return" });
  const result = await editor.done;
  assert.equal(result.barPositionChanged, true);
  assert.equal(result.barPosition, "off");
});
