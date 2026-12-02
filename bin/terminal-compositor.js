import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HeadlessTerminalCompositor } from "../lib/platforms/windows/terminal-compositor.js";
import { readConfiguredBarPosition } from "../lib/platforms/windows/shared-bar-platform.js";

export * from "../lib/platforms/windows/terminal-compositor.js";

function parseStdioArgs(argv) {
  const opts = { position: "bottom", sidebarWidth: 5, cols: 80, rows: 24, statusVisible: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--position" && argv[i + 1]) opts.position = argv[++i];
    else if (arg === "--sidebar-width" && argv[i + 1]) opts.sidebarWidth = Number(argv[++i]) || 5;
    else if (arg === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]) || 80;
    else if (arg === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]) || 24;
    else if (arg === "--hidden") opts.statusVisible = false;
  }
  return opts;
}

function sendFrame(type, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
  const header = Buffer.allocUnsafe(5);
  header[0] = type;
  header.writeUInt32BE(payload.length, 1);
  return process.stdout.write(Buffer.concat([header, payload]));
}

function runStdioCompositor(argv) {
  const opts = parseStdioArgs(argv);
  const compositor = new HeadlessTerminalCompositor({
    columns: opts.cols,
    rows: opts.rows,
    statusVisible: opts.statusVisible,
    statusPosition: opts.position,
    sidebarWidth: opts.sidebarWidth,
    windowsMode: false,
    writeHost: (data) => sendFrame(1, data),
    onReply: (data) => sendFrame(2, data),
    onTitle: (title) => {
      const safeTitle = String(title || "").replace(/[\x00-\x1f\x7f]/g, " ");
      if (safeTitle) sendFrame(1, `\x1b]0;${safeTitle}\x07`);
    }
  });
  compositor.start();

  let buffer = Buffer.alloc(0);
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    try { await compositor.dispose(); } catch {}
    process.stdout.end(() => process.exit(0));
  };

  process.stdin.on("data", (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 5) {
      const type = buffer[0];
      const len = buffer.readUInt32BE(1);
      if (buffer.length < 5 + len) break;
      const payload = buffer.subarray(5, 5 + len);
      buffer = buffer.subarray(5 + len);
      if (type === 1) {
        compositor.write(payload);
      } else if (type === 2) {
        compositor.setStatusText(payload.toString("utf8"));
      } else if (type === 3 && payload.length >= 4) {
        const cols = payload.readUInt16BE(0);
        const rows = payload.readUInt16BE(2);
        compositor.resize(cols, rows).catch(() => {});
      } else if (type === 4 && payload.length >= 1) {
        compositor.setStatusVisible(payload[0] !== 0).catch(() => {});
      } else if (type === 5) {
        compositor.input(payload);
      } else if (type === 7 && payload.length >= 4) {
        const offset = payload.readUInt16BE(0);
        const total = payload.readUInt16BE(2);
        compositor.setStatusSlice(total > 0 ? { offset, total } : null).catch(() => {});
      } else if (type === 6) {
        void shutdown();
        return;
      }
    }
  });

  process.stdin.on("end", () => { void shutdown(); });
  process.stdin.on("error", () => { void shutdown(); });
  process.stdout.on("error", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
  process.on("SIGINT", () => { void shutdown(); });
}

function sameScriptPath(left, right) {
  let a;
  let b;
  try { a = fs.realpathSync(left); } catch { a = path.resolve(left); }
  try { b = fs.realpathSync(right); } catch { b = path.resolve(right); }
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (
  process.argv[1]
  && sameScriptPath(process.argv[1], fileURLToPath(import.meta.url))
) {
  if (process.argv.includes("--bar-position")) {
    process.stdout.write(`${readConfiguredBarPosition()}\n`);
  } else if (process.argv.includes("--stdio")) {
    runStdioCompositor(process.argv.slice(2));
  }
}
