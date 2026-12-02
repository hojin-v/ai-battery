import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { HeadlessTerminalCompositor } from "../bin/terminal-compositor.js";
import { terminalSize } from "../bin/ai-battery-run-win.js";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless");

test("Windows size polling uses the live console when cached rows are stale", () => {
  const stream = { columns: 80, rows: 24, getWindowSize: () => [80, 24], _handle: {
    getWindowSize: (size) => { size[0] = 120; size[1] = 40; return 0; }
  } };
  assert.deepEqual(terminalSize(stream), { cols: 120, rows: 40 });
  stream._handle.getWindowSize = () => -1;
  assert.deepEqual(terminalSize(stream), { cols: 80, rows: 24 });
});

test("battery refresh preserves the child screen without clearing it", async () => {
  const writes = [];
  const compositor = new HeadlessTerminalCompositor({ columns: 60, rows: 10, frameIntervalMs: 0, writeHost: (data) => { writes.push(data); return true; } });
  try {
    compositor.start();
    await compositor.write("Codex conversation");
    await compositor.setStatusText("Codex 76% | Claude 100%");
    await compositor.flush();
    writes.length = 0;
    await compositor.setStatusText("Codex 75% | Claude 100%");
    await compositor.flush();
    const frame = writes.join("");
    assert.doesNotMatch(frame, /\x1b\[2J/);
    assert.doesNotMatch(frame, /Codex conversation/);
    assert.match(frame, /Claude 100%/);
    assert.match(frame, /\x1b\[10;1H/);
    writes.length = 0;
    await compositor.write("\x1b[?25l\x1b[?25h");
    await compositor.flush();
    assert.doesNotMatch(writes.join(""), /\x1b\[2J/);
    assert.doesNotMatch(writes.join(""), /Codex conversation/);
  } finally { await compositor.dispose(); }
});

test("scrolling moves only child rows and matches the logical screen", async () => {
  const writes = [];
  const host = new Terminal({ allowProposedApi: true, cols: 60, rows: 12 });
  const compositor = new HeadlessTerminalCompositor({ columns: 60, rows: 12, frameIntervalMs: 0, writeHost: (data) => { writes.push(data); return true; } });
  const drainHost = async () => {
    for (const data of writes.splice(0)) await new Promise((resolve) => host.write(data, resolve));
  };
  try {
    compositor.start();
    await compositor.setStatusText("Codex 76% | Claude 100%");
    await compositor.write("\x1b[?1049h" + Array.from({ length: 11 }, (_, row) => `\x1b[${row + 1};1Hline ${row}`).join(""));
    await compositor.flush();
    await drainHost();
    for (const direction of ["S", "T"]) {
      await compositor.write(`\x1b[2${direction}`);
      await compositor.flush();
      assert.match(writes.join(""), new RegExp("\\x1b\\[1;9r\\x1b\\[2" + direction));
      await drainHost();
      const snapshot = compositor.snapshot();
      for (let row = 0; row < 11; row += 1) {
        assert.equal(host.buffer.active.getLine(row).translateToString(true).trimEnd(), snapshot.lines[row].trimEnd());
      }
      assert.equal(host.buffer.active.getLine(11).translateToString(true).trimEnd(), snapshot.status.trimEnd());
    }
  } finally { await compositor.dispose(); host.dispose(); }
});

test("transcript scrolling preserves the warning footer and its background style", async () => {
  const writes = [];
  const host = new Terminal({ allowProposedApi: true, cols: 100, rows: 12 });
  const compositor = new HeadlessTerminalCompositor({ columns: 100, rows: 12, frameIntervalMs: 0, writeHost: (data) => { writes.push(data); return true; } });
  const drain = async () => {
    for (const data of writes.splice(0)) await new Promise((resolve) => host.write(data, resolve));
  };
  try {
    compositor.start();
    await compositor.setStatusText("Codex 68% | Claude 100%");
    await compositor.write("\x1b[?1049h" + Array.from({ length: 9 }, (_, row) => `\x1b[${row + 1};1Hbody ${row}`).join("")
      + "\x1b[10;1HGPT model | workspace\x1b[11;1H? for shortcuts\x1b[11;75H\x1b[33m⚠ 1 warning\x1b[0m | f2");
    await compositor.flush();
    await drain();
    for (const direction of ["S", "T"]) {
      await compositor.write(`\x1b[1;9r\x1b[2${direction}\x1b[r`);
      await compositor.flush();
      assert.match(writes.join(""), new RegExp("\\x1b\\[1;9r\\x1b\\[2" + direction));
      await drain();
      assert.match(host.buffer.active.getLine(9).translateToString(true), /GPT model/);
      assert.match(host.buffer.active.getLine(10).translateToString(true), /1 warning/);
      for (let col = 74; col < 85; col += 1) {
        const actual = host.buffer.active.getLine(10).getCell(col);
        const expected = compositor.terminal.buffer.active.getLine(10).getCell(col);
        assert.equal(actual.getBgColor(), expected.getBgColor());
        assert.equal(actual.isInverse(), expected.isInverse());
      }
    }
    await compositor.write("\x1b[11;1H\x1b[2K? for shortcuts");
    await compositor.flush();
    await drain();
    assert.doesNotMatch(host.buffer.active.getLine(10).translateToString(true), /warning/);
    assert.match(host.buffer.active.getLine(11).translateToString(true), /Claude/);
  } finally { await compositor.dispose(); host.dispose(); }
});

test("colored battery text retains original styles and repeated output produces no repaint", async () => {
  const writes = [];
  const compositor = new HeadlessTerminalCompositor({ columns: 100, rows: 12, frameIntervalMs: 0, writeHost: (data) => { writes.push(data); return true; } });
  const text = "  \x1b[97mCodex\x1b[0m \x1b[32m❚❚❚\x1b[0m 68% \x1b[90m┃ Claude\x1b[0m \x1b[32m❚❚❚❚\x1b[0m \x1b[90m100% │ 5h --:--\x1b[0m";
  try {
    compositor.start();
    await compositor.setStatusText(text);
    await compositor.flush();
    assert.ok(writes.join("").includes(text));
    writes.length = 0;
    await compositor.write("\x1b[0m");
    await compositor.flush();
    assert.equal(writes.length, 0);
    const chunks = Array.from({ length: 200 }, (_, i) => compositor.write(`\x1b[1;1Hframe-${i}`));
    await Promise.all(chunks);
    await compositor.flush();
    assert.match(compositor.snapshot().lines[0], /frame-199/);
    assert.match(compositor.snapshot().status, /Claude/);
  } finally { await compositor.dispose(); }
});


test("a real shared bar can release the per-pane usage row and restore it without losing the header", async () => {
  const writes = [];
  const compositor = new HeadlessTerminalCompositor({ columns: 60, rows: 10, frameIntervalMs: 0,
    writeHost(data) { writes.push(data); return true; } });
  try {
    compositor.start();
    await compositor.write("\x1b[9;1HGPT high · work · main · 80% context left");
    await compositor.setStatusText("Codex 70%");
    await compositor.setStatusVisible(false);
    assert.equal(compositor.childRows, 10);
    writes.length = 0;
    await compositor.setStatusText("Codex 69%");
    await compositor.flush();
    assert.doesNotMatch(writes.join(""), /Codex 69%/);
    assert.match(compositor.snapshot().lines.join("\n"), /80% context left/);
    await compositor.setStatusVisible(true);
    await compositor.flush();
    assert.equal(compositor.childRows, 9);
    assert.match(writes.join(""), /Codex 69%/);
  } finally { await compositor.dispose(); }
});

test("colored cells without explicit underline color never emit semicolon SGR 58 codes", async () => {
  const writes = [];
  const compositor = new HeadlessTerminalCompositor({
    columns: 80,
    rows: 6,
    frameIntervalMs: 0,
    writeHost(data) { writes.push(data); return true; }
  });
  try {
    compositor.start();
    await compositor.write(
      "\x1b[1;1H\x1b[38;2;215;119;87mClaude\x1b[0m \x1b[37mAgy\x1b[0m \x1b[38;5;250mPrompt\x1b[0m"
      + "\x1b[2;1H\x1b[4;38;2;215;119;87mPlainLink\x1b[0m \x1b[4;58:2::255:0:0mRedUL\x1b[0m \x1b[4;58:5:196mPalUL\x1b[0m"
    );
    await compositor.flush();
    const frame = writes.join("");

    // Semicolon-separated SGR 58 causes Windows Terminal to misparse 2 as DIM and 5 as BLINK.
    assert.doesNotMatch(frame, /58;/);
    // Plain truecolor and palette cells without underline must not carry any SGR 58 code.
    assert.match(frame, /\x1b\[0;38;2;215;119;87mClaude/);
    assert.match(frame, /\x1b\[0;37mAgy/);
    assert.match(frame, /\x1b\[0;38;5;250mPrompt/);
    // Underlined text without explicit underline color omits SGR 58.
    assert.match(frame, /\x1b\[0;4;38;2;215;119;87mPlainLink/);
    // Explicit underline colors use ITU T.416 colon subparameters.
    assert.match(frame, /\x1b\[0;4;58:2::255:0:0mRedUL/);
    assert.match(frame, /\x1b\[0;4;58:5:196mPalUL/);
  } finally { await compositor.dispose(); }
});

test("right sidebar aligns flush to the right edge and stays fixed when narrow", async () => {
  const writes = [];
  const host = new Terminal({ allowProposedApi: true, cols: 30, rows: 12 });
  const compositor = new HeadlessTerminalCompositor({
    columns: 30,
    rows: 12,
    statusPosition: "right",
    sidebarWidth: 5,
    frameIntervalMs: 0,
    writeHost(data) { writes.push(data); return true; }
  });
  const drainHost = async () => {
    for (const data of writes.splice(0)) await new Promise((resolve) => host.write(data, resolve));
  };
  try {
    // 30 cols is narrow (<47) yet must still keep the fixed 6-column right sidebar.
    assert.equal(compositor.effectivePosition, "right");
    assert.equal(compositor.childColumns, 24);
    compositor.start();
    await compositor.setStatusText("\x1b[32mClaude 100%\x1b[0m │ 5h 02:15");
    await compositor.flush();
    await drainHost();
    // Divider is at col 25 (0-based 24), rail occupies cols 26..30 (0-based 25..29) flush to right edge.
    const row0 = host.buffer.active.getLine(0).translateToString(false);
    assert.equal(row0[24], "│");
    assert.equal(row0.slice(25, 30), " CLD ");
    // Percentages anchor around center axis col 2 (100% -> 0, 99% -> 1, 9% -> 2)
    // and 5h stays compact and aligned on the shared axis over 02:15.
    const allRows = Array.from({ length: 12 }, (_, r) => host.buffer.active.getLine(r).translateToString(false));
    const pctRow = allRows.find(line => line.includes("100%"));
    assert.ok(pctRow, "expected 100% row in narrow right sidebar");
    assert.equal(pctRow.slice(24, 30), "│100% ");
    const labelRow = allRows.find(line => line.includes("5h"));
    assert.ok(labelRow, "expected 5h row aligned over reset clock");
    assert.equal(labelRow.slice(24, 30), "│ 5h  ");
    const clockRow = allRows.find(line => line.includes("02:15"));
    assert.ok(clockRow, "expected 02:15 row flush to right edge");
    assert.equal(clockRow.slice(24, 30), "│02:15");
    // Even shrinking to 20 columns preserves the fixed right sidebar instead of hiding it.
    await compositor.resize(20, 12);
    assert.equal(compositor.effectivePosition, "right");
    assert.equal(compositor.childColumns, 14);
  } finally { await compositor.dispose(); host.dispose(); }
});

test("multi-pane vertical and horizontal bar slices span the full window seamlessly", async () => {
  const statusText = "\x1b[32mGemini 17%\x1b[0m │ 5h 01:26 │ 7d 74% ┃ \x1b[32mCodex 100%\x1b[0m │ 5h 03:10 │ 7d 43% ┃ \x1b[32mClaude 95%\x1b[0m │ 5h 04:00 │ 7d 88%";
  const topWrites = [];
  const botWrites = [];
  const topHost = new Terminal({ allowProposedApi: true, cols: 40, rows: 15 });
  const botHost = new Terminal({ allowProposedApi: true, cols: 40, rows: 15 });
  const topComp = new HeadlessTerminalCompositor({
    columns: 40,
    rows: 15,
    statusPosition: "right",
    sidebarWidth: 5,
    statusSlice: { offset: 0, total: 30 },
    frameIntervalMs: 0,
    writeHost(data) { topWrites.push(data); return true; }
  });
  const botComp = new HeadlessTerminalCompositor({
    columns: 40,
    rows: 15,
    statusPosition: "right",
    sidebarWidth: 5,
    statusSlice: { offset: 15, total: 30 },
    frameIntervalMs: 0,
    writeHost(data) { botWrites.push(data); return true; }
  });
  const drain = async (host, buf) => {
    for (const data of buf.splice(0)) await new Promise((resolve) => host.write(data, resolve));
  };
  try {
    topComp.start();
    botComp.start();
    await topComp.setStatusText(statusText);
    await botComp.setStatusText(statusText);
    await topComp.flush();
    await botComp.flush();
    await drain(topHost, topWrites);
    await drain(botHost, botWrites);
    const topRail = Array.from({ length: 15 }, (_, r) => topHost.buffer.active.getLine(r).translateToString(false).slice(34, 40));
    const botRail = Array.from({ length: 15 }, (_, r) => botHost.buffer.active.getLine(r).translateToString(false).slice(34, 40));
    // Every row across BOTH stacked panes has a continuous │ divider.
    assert.ok(topRail.every(row => row[0] === "│"));
    assert.ok(botRail.every(row => row[0] === "│"));
    // Combined 30-row window rail shows all 3 providers with top in topPane and bottom in botPane.
    assert.match(topRail.join("\n"), /AGY/);
    assert.match(topRail.join("\n"), /CDX/);
    assert.match(botRail.join("\n"), /CLD/);
    assert.doesNotMatch(botRail.join("\n"), /AGY/);
  } finally {
    await topComp.dispose();
    await botComp.dispose();
    topHost.dispose();
    botHost.dispose();
  }

  // Horizontal bottom slice across two 30-col side-by-side panes (60 cols total).
  const leftWrites = [];
  const rightWrites = [];
  const leftHost = new Terminal({ allowProposedApi: true, cols: 30, rows: 6 });
  const rightHost = new Terminal({ allowProposedApi: true, cols: 30, rows: 6 });
  const leftComp = new HeadlessTerminalCompositor({
    columns: 30,
    rows: 6,
    statusPosition: "bottom",
    statusSlice: { offset: 0, total: 60 },
    frameIntervalMs: 0,
    writeHost(data) { leftWrites.push(data); return true; }
  });
  const rightComp = new HeadlessTerminalCompositor({
    columns: 30,
    rows: 6,
    statusPosition: "bottom",
    statusSlice: { offset: 30, total: 60 },
    frameIntervalMs: 0,
    writeHost(data) { rightWrites.push(data); return true; }
  });
  try {
    const wideStatus = "AGY 17% 5h 01:26 | CDX 100% 5h 03:10 | CLD 95% 5h 04:00";
    leftComp.start();
    rightComp.start();
    await leftComp.setStatusText(wideStatus);
    await rightComp.setStatusText(wideStatus);
    await leftComp.flush();
    await rightComp.flush();
    await drain(leftHost, leftWrites);
    await drain(rightHost, rightWrites);
    const combinedBottom = leftHost.buffer.active.getLine(5).translateToString(false)
      + rightHost.buffer.active.getLine(5).translateToString(false);
    assert.ok(combinedBottom.startsWith(wideStatus), `unexpected combined bottom: ${JSON.stringify(combinedBottom)}`);
  } finally {
    await leftComp.dispose();
    await rightComp.dispose();
    leftHost.dispose();
    rightHost.dispose();
  }
});
