import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { render } from "../bin/ai-battery.js";
import { stripAnsi, truncateMiddleVisible, visibleWidth } from "../lib/core/terminal.js";

const names = ["Codex", "Claude", "Gemini"];
const results = ["codex", "claude", "antigravity"].map((provider, index) => ({
  provider, ok: true, sourceType: "statusline", running: true,
  percentRemaining: [71, 36, 98][index],
  primary: { windowMinutes: 300, resetsAt: "2099-01-01T09:34:00Z" },
  secondary: { windowMinutes: 10080, remainingPercent: [7, 82, 100][index], resetsAt: "2099-01-04T09:00:00Z" }
}));

function isolatedConfig(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-layout-"));
  const previous = process.env.AI_BATTERY_STATE_DIR;
  process.env.AI_BATTERY_STATE_DIR = root;
  try { run(); }
  finally {
    if (previous === undefined) delete process.env.AI_BATTERY_STATE_DIR;
    else process.env.AI_BATTERY_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function draw(rows, width, options = {}) {
  return render({ results: rows }, { barWidth: 10, maxWidth: width, leftPadding: 2, style: "plain", ...options });
}

function stage(output) {
  const plain = stripAnsi(output);
  const bars = plain.match(/[❚░─]+/g) || [];
  if (!bars.length) return "readings";
  assert.ok(bars.every(bar => bar.length === bars[0].length), plain);
  assert.ok([4, 5, 10].includes(bars[0].length), plain);
  return `${bars[0].length}:${plain.includes("7d ") ? "all" : plain.includes("5h ") ? "primary" : "none"}`;
}

for (const count of [1, 2, 3]) {
  test(`${count} providers resize through exact battery steps and keep 5h before hiding details`, () => isolatedConfig(() => {
    const rows = results.slice(0, count);
    const options = { leftPadding: count === 1 ? 6 : 2 };
    const observed = [];
    for (let width = 240; width >= 20; width -= 1) {
      const output = draw(rows, width, options);
      const current = stage(output);
      if (observed.at(-1) !== current) observed.push(current);
      for (const [index, row] of rows.entries()) {
        assert.ok(output.includes(names[index]), output);
        assert.ok(output.includes(`${row.percentRemaining}%`), output);
      }
      if (current !== "readings") assert.ok(visibleWidth(output) <= width, `width ${width}: ${output}`);
      if (current === "5:primary") {
        assert.equal((output.match(/5h \d{2}:\d{2}/g) || []).length, count, output);
        assert.doesNotMatch(output, /7d/);
      }
    }
    assert.deepEqual(observed.filter(value => value !== "readings"), [
      "10:all", "5:all", "5:primary", "10:none", "5:none", "4:none"
    ]);
  }));
}

test("bounded custom battery widths use exact steps while explicit unbounded widths remain available", () => isolatedConfig(() => {
  for (const barWidth of [4, 5, 6, 7, 8, 9, 10, 15, 30]) {
    const output = draw(results, 240, { barWidth });
    const expected = barWidth >= 10 ? 10 : barWidth >= 5 ? 5 : 4;
    assert.equal(stage(output), `${expected}:all`);
  }
  assert.match(draw(results.slice(0, 1), null, { barWidth: 8 }), /[❚░]{8} /);
}));

test("color and tmux formatting choose the same density as plain text", () => isolatedConfig(() => {
  for (const width of [160, 130, 110, 95, 80, 65, 60]) {
    const plain = draw(results, width);
    for (const style of ["ansi", "muted", "tmux"]) {
      const colored = draw(results, width, { style });
      assert.doesNotMatch(colored, /[▮▯]/);
      assert.equal(stage(colored), stage(plain));
      assert.equal(visibleWidth(colored), visibleWidth(plain));
    }
  }
}));

test("narrow fallback guards ok:false, NaN percentages, and small barWidth", () => isolatedConfig(() => {
  const broken = [
    { provider: "codex", ok: false, percentRemaining: 42, error: "stale" },
    { provider: "claude", ok: true, sourceType: "statusline", percentRemaining: Number.NaN }
  ];
  const narrow = stripAnsi(draw(broken, 20, { leftPadding: 0 }));
  assert.equal(narrow, "Codex --% ┃ Claude --%");
  const smallBar = stripAnsi(draw(results.slice(0, 1), 80, { barWidth: 2, leftPadding: 0 }));
  assert.match(smallBar, /Codex .*71%/);
}));

test("truncateMiddleVisible keeps combining marks intact and accounts for supplementary wide chars", () => {
  const combined = "prefix-e\u0301-middle-a\u0301-suffix";
  const cut = truncateMiddleVisible(combined, 12);
  assert.ok(visibleWidth(cut) <= 12, cut);
  assert.doesNotMatch(cut, /…[\u0300-\u036f]/);
  const emoji = "🚀folder/漢字/branch-name-long";
  const cutEmoji = truncateMiddleVisible(emoji, 14);
  assert.ok(visibleWidth(cutEmoji) <= 14, cutEmoji);
});
