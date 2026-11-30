import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderMenuBarImage, renderMenuDetailImage } from "../bin/ai-battery.js";
import { providerLabel } from "../lib/core/display-config.js";

// Documentation illustrations. Panel/menu artwork comes from the actual HUD renderer.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-readme-"));
const previousState = process.env.AI_BATTERY_STATE_DIR;
const previousTimezone = process.env.TZ;
process.env.AI_BATTERY_STATE_DIR = scratch;
process.env.TZ = "Asia/Seoul";
const escape = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const mono = "ui-monospace, 'DejaVu Sans Mono', Consolas, monospace";
const text = (x, y, value, size = 14, fill = "#edf0f5", font = mono) => `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" fill="${fill}">${escape(value)}</text>`;
const svg = (width, height, title, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"><title>${escape(title)}</title>${body.join("\n")}</svg>\n`;
const results = [
  { provider: "codex", percentRemaining: 71, weekly: 82, model: "GPT high", running: false },
  { provider: "claude", percentRemaining: 36, weekly: 59, model: "Opus high", running: true },
  { provider: "antigravity", percentRemaining: 98, weekly: 67, model: "Gemini Pro high", running: true }
].map(row => ({ ...row, ok: true,
  primary: { windowMinutes: 300, resetsAt: "2099-01-01T09:34:00Z" },
  secondary: { windowMinutes: 10080, remainingPercent: row.weekly } }));
const charge = row => row.percentRemaining <= 20 ? "#ff5c5c" : row.percentRemaining <= 40 ? "#ff9e43" : "#50dc78";

try {
  const terminal = [
    '<rect width="1120" height="264" rx="12" fill="#111318"/>',
    text(28, 32, "SESSION HEADER / same field order in every tool", 12, "#9ba5b5")
  ];
  results.forEach((row, index) => {
    const y = 68 + index * 39;
    terminal.push(text(28, y, providerLabel(row.provider), 14, "#9ba5b5"));
    terminal.push(text(138, y, `${row.model} · ~/project · main · +12 -3 · 83% context left`, 15));
  });
  terminal.push('<path d="M28 171H1092" stroke="#2e3440"/>');
  terminal.push(text(28, 195, "SHARED USAGE ROW", 11, "#9ba5b5"));
  results.forEach((row, index) => {
    const x = 28 + index * 363, y = 234;
    const foreground = row.running ? "#edf0f5" : "#9ba5b5";
    terminal.push(text(x, y, providerLabel(row.provider), 14, foreground));
    for (let cell = 0; cell < 8; cell++) {
      terminal.push(`<rect x="${x + 64 + cell * 6}" y="${y - 13}" width="4" height="14" fill="${cell < Math.round(row.percentRemaining / 100 * 8) ? charge(row) : "#526052"}"/>`);
    }
    terminal.push(text(x + 120, y, `${row.percentRemaining}%`, 14, foreground));
    terminal.push(text(x + 156, y, "│", 14, "#798391"));
    terminal.push(text(x + 172, y, "5h 18:34", 14, foreground));
    terminal.push(text(x + 245, y, "│", 14, "#798391"));
    terminal.push(text(x + 261, y, `7d ${row.weekly}%`, 14, foreground));
    if (index < 2) terminal.push(text(x + 339, y, "┃", 14, "#798391"));
  });
  fs.writeFileSync(path.join(root, "docs/terminal-preview.svg"), svg(1120, 264, "Codex, Claude and Gemini: common session headers and shared battery row", terminal));

  const panel = fs.readFileSync(renderMenuBarImage({ results }), "utf8");
  const detail = fs.readFileSync(renderMenuDetailImage({ results }), "utf8");
  const hud = [
    '<rect width="1040" height="320" rx="12" fill="#111318"/>',
    text(26, 30, "macOS / Linux", 17), text(546, 30, "Windows / WSL", 17),
    '<rect x="20" y="48" width="492" height="254" rx="10" fill="#29292e"/>',
    '<path d="M30 48H502Q512 48 512 58V94H20V58Q20 48 30 48Z" fill="#c8c8ce"/>',
    text(34, 77, "Menu bar / Panel", 12, "#35353b"),
    `<g transform="translate(286 56) scale(1.25)">${panel}</g>`,
    text(37, 119, "Click for details", 11, "#a1a1aa"),
    `<g transform="translate(36 130)">${detail}</g>`,
    text(50, 281, "Refresh", 12, "#c8c8ce"), text(430, 281, "Quit", 12, "#c8c8ce"),
    '<rect x="532" y="48" width="488" height="254" rx="10" fill="#252d3d"/>',
    '<path d="M532 216L1020 112V302H532Z" fill="#333e53"/>',
    text(551, 78, "Floating HUD", 12, "#c7d0e2"),
    text(551, 102, "Transparent · drag to move", 11, "#aab5c8"),
    '<rect x="532" y="276" width="488" height="26" rx="6" fill="#172030"/>',
    '<rect x="730" y="283" width="12" height="12" rx="2" fill="#8d9bb2"/>',
    '<rect x="755" y="283" width="12" height="12" rx="2" fill="#8d9bb2"/>',
    '<rect x="780" y="283" width="12" height="12" rx="2" fill="#8d9bb2"/>'
  ];
  results.forEach((row, index) => {
    const y = 150 + index * 33;
    const foreground = row.running ? "#edf0f5" : "#9ba5b5";
    hud.push(text(561, y, providerLabel(row.provider), 15, foreground));
    hud.push(`<rect x="636" y="${y - 13}" width="41" height="16" fill="#2e2e2e" stroke="#a0a0a0"/>`);
    hud.push(`<rect x="639" y="${y - 10}" width="${Math.round(row.percentRemaining / 100 * 35)}" height="10" fill="${charge(row)}"/>`);
    hud.push(`<rect x="678" y="${y - 8}" width="3" height="6" fill="#a0a0a0"/>`);
    hud.push(text(645, y, row.percentRemaining, 13, foreground));
    hud.push(text(696, y, `│ 5h 18:34 │ 7d ${row.weekly}%`, 15, foreground));
  });
  fs.writeFileSync(path.join(root, "docs/hud-preview.svg"), svg(1040, 320, "UI illustrations: macOS and Linux panel/menu; Windows and WSL floating HUD", hud));
  console.log("Updated docs/terminal-preview.svg and docs/hud-preview.svg");
} finally {
  if (previousState === undefined) delete process.env.AI_BATTERY_STATE_DIR;
  else process.env.AI_BATTERY_STATE_DIR = previousState;
  if (previousTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = previousTimezone;
  fs.rmSync(scratch, { recursive: true, force: true });
}
