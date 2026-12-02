import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

const TOKEN = "@ai_battery_tmux_token";
const SAVED = "@ai_battery_tmux_saved";
const PAUSED = "@ai_battery_tmux_paused";
const quote = text => "'" + String(text).replace(/'/g, "'\\''") + "'";
const rows = value => value === "off" ? 0 : value === "on" ? 1 : Number(value);

export function tmuxSocket() {
  const result = spawnSync("tmux", ["display-message", "-p", "#{socket_path}"], { encoding: "utf8", timeout: 1500 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function paneProviders(panes, processes, matches) {
  const parents = new Map(processes.map(item => [item.pid, item]));
  const roots = new Map();
  for (const pane of panes.filter(item => !item.dead)) {
    if (!roots.has(pane.pid)) roots.set(pane.pid, new Set());
    roots.get(pane.pid).add(pane.session);
  }
  const result = new Map();
  for (const process of processes) {
    if (!process.hasTty) continue;
    const providers = ["codex", "claude", "antigravity"].filter(provider => matches(process.cmdline, provider));
    if (!providers.length) continue;
    let pid = process.pid;
    const seen = new Set();
    while (pid && !seen.has(pid)) {
      if (roots.has(pid)) {
        for (const session of roots.get(pid)) {
          if (!result.has(session)) result.set(session, new Set());
          providers.forEach(provider => result.get(session).add(provider));
        }
        break;
      }
      seen.add(pid);
      pid = parents.get(pid)?.ppid;
    }
  }
  return result;
}

function processTree() {
  if (process.platform !== "linux") {
    const result = spawnSync("ps", ["-axo", "pid=,ppid=,tty=,args="], { encoding: "utf8", timeout: 1500, maxBuffer: 4 * 1024 * 1024 });
    return String(result.stdout || "").split("\n").flatMap(line => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), hasTty: !["??", "-"].includes(match[3]), cmdline: match[4] }] : [];
    });
  }
  return fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(name => {
    try {
      const stat = fs.readFileSync(path.join("/proc", name, "stat"), "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return [{ pid: Number(name), ppid: Number(fields[1]), hasTty: Number(fields[4]) !== 0,
        cmdline: fs.readFileSync(path.join("/proc", name, "cmdline"), "utf8").replaceAll("\0", " ").trim() }];
    } catch { return []; }
  });
}

export function updateTmuxStatus({ socket, action = "tick", token, script, matches, renderUsage, config = "", position = "bottom" }) {
  const run = (...args) => {
    const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8", timeout: 2000, maxBuffer: 2 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || "tmux connection closed");
    return result.stdout.replace(/\r?\n$/, "");
  };
  const get = (...args) => run("show-options", ...args);
  const set = (...args) => run("set-option", ...args);
  const currentToken = get("-gqv", TOKEN);
  if (action === "start") {
    const version = run("display-message", "-p", "#{version}").match(/^(\d+)\.(\d+)/);
    if (version && Number(version[1]) <= 3 && (Number(version[1]) < 3 || Number(version[2]) < 2)) throw new Error("tmux 3.2 or newer is required");
    token = crypto.randomBytes(12).toString("hex");
    set("-g", TOKEN, token);
    set("-g", "@ai_battery_tmux_config", config);
    run("set-environment", "-g", "AI_BATTERY_TMUX_STATUS", "1");
  } else if (!currentToken || (action === "tick" && token !== currentToken)) return;
  if (action === "stop") {
    if (config && get("-gqv", "@ai_battery_tmux_config") !== config) return;
    set("-gu", TOKEN);
    set("-gu", "@ai_battery_tmux_config");
    run("set-environment", "-gu", "AI_BATTERY_TMUX_STATUS");
  }

  const sessionLines = run("list-sessions", "-F", "#{session_id}\t#{session_width}").split("\n").filter(Boolean);
  const paneLines = run("list-panes", "-a", "-F", "#{session_id}\t#{pane_pid}\t#{pane_dead}").split("\n");
  const panes = paneLines.map(line => { const [session, pid, dead] = line.split("\t"); return { session, pid: Number(pid), dead: dead === "1" }; });
  const active = (action === "stop" || position === "off") ? new Map() : paneProviders(panes, processTree(), matches);
  const readFormats = (session, global = false) => {
    const flags = global ? ["-g"] : ["-t", session];
    const listing = get(...flags, "status-format");
    return Object.fromEntries([...listing.matchAll(/^status-format\[(\d+)\]/gm)].map(match =>
      [match[1], get("-v", ...flags, "status-format[" + match[1] + "]")]));
  };
  const writeFormats = (session, formats) => {
    const commands = ["set-option", "-u", "-t", session, "status-format"];
    for (const [index, value] of Object.entries(formats)) commands.push(";", "set-option", "-t", session, "status-format[" + index + "]", value);
    run(...commands);
  };
  for (const line of sessionLines) {
    const [session, sessionWidth] = line.split("\t");
    if (action === "start" || action === "stop") set("-u", "-t", session, PAUSED);
    if (action === "start") run("set-environment", "-t", session, "AI_BATTERY_TMUX_STATUS", "1");
    if (action === "stop") run("set-environment", "-u", "-t", session, "AI_BATTERY_TMUX_STATUS");
    let saved;
    try { saved = JSON.parse(get("-qv", "-t", session, SAVED)); } catch { /* Not managed yet. */ }
    const providers = active.get(session);
    const currentFormats = saved ? readFormats(session) : null;
    const manualChange = saved && Date.now() - (saved.updatedAt || 0) > 500 &&
      (rows(get("-Av", "-t", session, "status")) !== saved.row + 1 || currentFormats[saved.row] !== saved.managed[saved.row]);
    if (manualChange && action === "tick") set("-t", session, PAUSED, "1");
    if (get("-qv", "-t", session, PAUSED) && !saved) continue;
    if (providers?.size && !saved) {
      const height = rows(get("-Av", "-t", session, "status"));
      if (!Number.isInteger(height) || height < 1 || height >= 5) continue;
    }
    const widths = providers?.size ? run("list-clients", "-t", session, "-F", "#{client_width}").split("\n").map(Number).filter(value => value > 0) : [];
    const text = providers?.size ? renderUsage(providers, widths.length ? Math.min(...widths) : (Number(sessionWidth) || 120)) : "";
    if (!text || manualChange) {
      if (!saved) continue;
      const current = readFormats(session);
      if (!saved.edited && isDeepStrictEqual(current, saved.managed)) writeFormats(session, saved.localFormats);
      else if (current[saved.row] === saved.managed[saved.row]) {
        if (saved.effective[saved.row] === undefined) set("-u", "-t", session, "status-format[" + saved.row + "]");
        else set("-t", session, "status-format[" + saved.row + "]", saved.effective[saved.row]);
      }
      if (current[saved.row] === saved.managed[saved.row] && get("-Av", "-t", session, "status") === String(saved.row + 1).replace(/^1$/, "on")) {
        if (saved.localStatus) set("-t", session, "status", saved.localStatus);
        else set("-u", "-t", session, "status");
      }
      if (saved.managedPosition && get("-v", "-t", session, "status-position") === saved.managedPosition) {
        if (saved.localStatusPosition) set("-t", session, "status-position", saved.localStatusPosition);
        else set("-u", "-t", session, "status-position");
      }
      set("-u", "-t", session, SAVED);
      continue;
    }
    const wasManaged = Boolean(saved);
    if (!saved) {
      const count = rows(get("-Av", "-t", session, "status"));
      if (!Number.isInteger(count) || count < 1 || count >= 5) continue;
      const localFormats = readFormats(session);
      const effective = Object.keys(localFormats).length ? localFormats : readFormats(session, true);
      const localStatusPosition = get("-v", "-t", session, "status-position") || null;
      saved = { row: count, localStatus: get("-v", "-t", session, "status") || null, localStatusPosition, managedPosition: null, localFormats, effective, managed: effective };
    }
    const current = readFormats(session);
    if (wasManaged && !isDeepStrictEqual(current, saved.managed)) saved.edited = true;
    // Preserve edits made while the bar is active, including a replacement of
    // the battery row itself. The first status row is otherwise unchanged.
    if (current[saved.row] !== undefined && current[saved.row] !== saved.managed[saved.row] && get("-qv", "-t", session, SAVED)) continue;
    const next = { ...(Object.keys(current).length ? current : saved.effective), [saved.row]: text };
    if (!isDeepStrictEqual(current, next)) writeFormats(session, next);
    const statusPosition = position === "top" ? "top" : "bottom";
    if (get("-Av", "-t", session, "status-position") !== statusPosition) {
      set("-t", session, "status-position", statusPosition);
      saved.managedPosition = statusPosition;
    }
    saved.managed = next;
    saved.updatedAt = Date.now();
    set("-t", session, SAVED, JSON.stringify(saved));
    if (rows(get("-Av", "-t", session, "status")) !== saved.row + 1) set("-t", session, "status", String(saved.row + 1));
  }
  if (action !== "stop" && get("-gqv", TOKEN) === token) {
    const command = [process.execPath, script, "tick", "--socket", socket, "--token", token].map(quote).join(" ").replaceAll("#", "##");
    run("run-shell", "-b", "-d", "2", command);
  }
}
