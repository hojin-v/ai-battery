#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAgySessionIpc } from "../lib/accounts/session-ipc.js";
import { cliLanguage } from "../lib/core/cli-help.js";
import { errorText } from "../lib/core/cli-messages.js";

function userHome() {
  const envHome = String(process.env.HOME || "").trim();
  if (envHome && (process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(envHome) : envHome.startsWith("/"))) {
    return envHome;
  }
  return os.homedir();
}

function stateDir() {
  if (process.env.AI_BATTERY_STATE_DIR) return process.env.AI_BATTERY_STATE_DIR;
  if (process.env.CLAUDEX_BATTERY_STATE_DIR) return process.env.CLAUDEX_BATTERY_STATE_DIR;
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, "ai-battery");
  return path.join(userHome(), ".local", "state", "ai-battery");
}

function parseSupervisorArgs(argv) {
  const sep = argv.indexOf("--");
  const cmd = sep >= 0 ? argv.slice(sep + 1) : argv;
  if (!cmd.length) {
    throw new Error("Usage: ai-battery-agy-supervisor -- <agy-binary> [args...]");
  }
  return { command: cmd[0], args: cmd.slice(1) };
}

export function extractInitialConversationId(originalArgs) {
  for (let i = 0; i < originalArgs.length; i += 1) {
    const arg = originalArgs[i];
    if (["-r", "--resume", "--conversation"].includes(arg)) {
      const value = String(originalArgs[i + 1] || "").trim();
      if (value && !value.startsWith("-")) return value;
      i += 1;
      continue;
    }
    const eqMatch = String(arg || "").match(/^--(?:resume|conversation)=(.+)$/);
    if (eqMatch && eqMatch[1].trim()) return eqMatch[1].trim();
  }
  return null;
}

export function buildResumeArgs(originalArgs, conversationId, { preserveContinue = false } = {}) {
  const kept = [];
  let hadContinue = false;
  for (let i = 0; i < originalArgs.length; i += 1) {
    const arg = originalArgs[i];
    if (["-c", "--continue"].includes(arg)) {
      hadContinue = true;
      continue;
    }
    if (["-r", "--resume", "--conversation", "-i", "--prompt-interactive"].includes(arg)) {
      i += 1;
      continue;
    }
    if (/^--(?:resume|conversation|prompt-interactive)=/.test(arg)) continue;
    kept.push(arg);
  }
  if (conversationId) {
    return [...kept, "--resume", conversationId];
  }
  if (hadContinue && preserveContinue) {
    return [...kept, "--continue"];
  }
  return kept;
}

function resolveLaunch(command, args) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    return { file: "cmd.exe", args: ["/d", "/s", "/c", "call", command, ...args] };
  }
  if (/\.(js|mjs|cjs)$/i.test(command)) {
    return { file: process.execPath, args: [command, ...args] };
  }
  return { file: command, args };
}

function spawnOnce(command, args, env, onSpawn) {
  return new Promise((resolve, reject) => {
    const launch = resolveLaunch(command, args);
    const child = spawn(launch.file, launch.args, {
      stdio: "inherit",
      env
    });
    if (child.pid && onSpawn) onSpawn(child.pid, child);
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code: code ?? 0, signal: signal || null }));
  });
}

export async function runSupervisor(argv = process.argv.slice(2)) {
  const { command, args: initialArgs } = parseSupervisorArgs(argv);
  const ipc = createAgySessionIpc(path.join(stateDir(), "agy-sessions"));
  const sessionId = ipc.newSessionId();
  let currentArgs = [...initialArgs];
  let currentConversationId = extractInitialConversationId(initialArgs);
  let activeChild = null;
  let lastResult = { code: 0, signal: null };

  const onSigint = () => {
    // Interactive child owns foreground terminal SIGINT; wait for child exit.
  };
  const onSigterm = () => {
    if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
      try { activeChild.kill("SIGTERM"); } catch {}
    }
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    for (;;) {
      const childEnv = {
        ...process.env,
        AI_BATTERY_AGY_SESSION: sessionId,
        AI_BATTERY_AGY_SUPERVISOR_PID: String(process.pid),
        AI_BATTERY_WRAPPED_CLI: "1"
      };
      lastResult = await spawnOnce(command, currentArgs, childEnv, (childPid, child) => {
        activeChild = child;
        ipc.registerSession({
          sessionId,
          childPid,
          supervisorPid: process.pid,
          cwd: process.cwd(),
          args: initialArgs,
          conversationId: currentConversationId,
          resetConversation: true
        });
      });
      activeChild = null;

      const req = ipc.consumeSwitchRequest(sessionId);
      if (!req) break;

      const latest = ipc.readSession(sessionId);
      const conversationId = req.conversationId || latest?.conversationId || null;
      const preserveContinue = !latest?.hasObservedStatusline;
      const label = req.alias || req.accountId || (cliLanguage() === "ko" ? "다음 계정" : "next account");
      if (process.stderr.isTTY) {
        if (conversationId) {
          process.stderr.write(cliLanguage() === "ko"
            ? `\n↻ agy 계정을 전환했습니다: ${label} — 세션을 이어서 실행합니다...\n`
            : `\n↻ Switched agy account to ${label} — resuming session...\n`);
        } else {
          process.stderr.write(cliLanguage() === "ko"
            ? `\n↻ agy 계정을 전환했습니다: ${label} — 새 세션을 다시 시작합니다...\n`
            : `\n↻ Switched agy account to ${label} — starting fresh session...\n`);
        }
      }
      currentConversationId = conversationId;
      currentArgs = buildResumeArgs(initialArgs, conversationId, { preserveContinue });
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    ipc.unregisterSession(sessionId);
  }

  if (lastResult.signal) {
    process.kill(process.pid, lastResult.signal);
    return;
  }
  process.exit(lastResult.code ?? 0);
}

function sameScriptPath(left, right) {
  let a;
  let b;
  try { a = fs.realpathSync(left); } catch { a = path.resolve(left); }
  try { b = fs.realpathSync(right); } catch { b = path.resolve(right); }
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (process.argv[1] && sameScriptPath(process.argv[1], fileURLToPath(import.meta.url))) {
  runSupervisor().catch((error) => {
    console.error(`ai-battery-agy-supervisor: ${errorText(error)}`);
    process.exit(1);
  });
}
