#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { updateTmuxStatus } from "../lib/core/tmux-status.js";
import { commandMatchesProvider, renderTmuxUsage } from "../lib/cli.js";
import { readConfiguredBarPosition } from "../lib/platforms/windows/shared-bar-platform.js";

const value = name => process.argv[process.argv.indexOf(name) + 1];
try {
  updateTmuxStatus({ action: process.argv[2], socket: value("--socket"), token: value("--token"),
    config: process.argv.includes("--config") ? value("--config") : "",
    position: readConfiguredBarPosition(process.env),
    script: fileURLToPath(import.meta.url), matches: commandMatchesProvider, renderUsage: renderTmuxUsage });
} catch (error) {
  // A timer can fire while the last session or the server is closing. Never
  // send status job errors into the user's pane or start another server.
  if (process.argv[2] === "start") { console.error("ai-battery tmux: " + error.message); process.exitCode = 1; }
}
