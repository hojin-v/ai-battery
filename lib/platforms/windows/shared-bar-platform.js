import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claimAutoAttachTrigger, isSharedBarActive, listActiveAiSessions, registerAiSession, unregisterAiSession } from "../../core/shared-bar.js";
import { diagnoseWtFragment, readWtTriggerKeybinding } from "./wt-fragment.js";

const source = fileURLToPath(new URL("../../../vendor/PaneContext.cs", import.meta.url));
const memory = new Map();

function alive(pid) {
  try {
    process.kill(Number(pid), 0);
    return Number(pid) > 0;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function sharedBarRoot(env = process.env) {
  return path.join(
    env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR || path.join(env.LOCALAPPDATA || os.tmpdir(), "ai-battery"),
    "shared-bars"
  );
}

export function ensurePaneContextHelper(env = process.env, { build = true } = {}) {
  if (process.platform !== "win32") return null;
  try {
    const folder = path.join(env.AI_BATTERY_DATA_DIR || path.join(env.LOCALAPPDATA || os.tmpdir(), "ai-battery"), "bin");
    const digest = crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
    const executable = path.join(folder, `pane-context-${digest.slice(0, 16)}.exe`);
    if (fs.existsSync(executable)) return executable;
    if (!build) return null;
    const framework = path.join(env.WINDIR || "C:\\Windows", "Microsoft.NET");
    const compiler = ["Framework64", "Framework"]
      .map(name => path.join(framework, name, "v4.0.30319", "csc.exe"))
      .find(file => fs.existsSync(file));
    if (!compiler) return null;
    fs.mkdirSync(folder, { recursive: true });
    // Copy source to local NTFS first so csc.exe works reliably even when
    // ai-battery is executed from a WSL UNC path (\\wsl$\...).
    const localSource = path.join(folder, `pane-context-src-${process.pid}.cs`);
    const temporary = path.join(folder, `pane-context-build-${process.pid}.exe`);
    try {
      fs.writeFileSync(localSource, fs.readFileSync(source));
      const references = ["UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"]
        .map(name => `/reference:${path.join(path.dirname(compiler), "WPF", name)}`);
      const compiled = spawnSync(
        compiler,
        ["/nologo", "/target:exe", ...references, `/out:${temporary}`, localSource],
        { stdio: "ignore", windowsHide: true, timeout: 15000 }
      );
      if (compiled.status !== 0) return null;
      try { fs.renameSync(temporary, executable); }
      catch { if (!fs.existsSync(executable)) return null; }
    } finally {
      fs.rmSync(localSource, { force: true });
      fs.rmSync(temporary, { force: true });
    }
    return executable;
  } catch {
    return null;
  }
}

export function nativePaneContext(pid, provider = "direct", includeTab = false) {
  if (process.platform !== "win32") return null;
  const executable = ensurePaneContextHelper(process.env, { build: false });
  if (!executable) return null;
  const result = spawnSync(
    executable,
    [String(pid), provider, ...(includeTab ? ["tab"] : [])],
    { encoding: "utf8", windowsHide: true, timeout: 2000 }
  );
  try {
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
}

export function triggerNativeAttachBar(windowHandle, tabId, vk, env = process.env) {
  if (process.platform !== "win32" || !windowHandle || !vk) return false;
  const executable = ensurePaneContextHelper(env, { build: false });
  if (!executable) return false;
  try {
    const child = spawn(
      executable,
      ["--trigger-attach", String(windowHandle), String(tabId || ""), String(vk)],
      { stdio: "ignore", detached: true, windowsHide: true }
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function resolveTriggerBinding(env) {
  // A pre-existing user shortcut can survive reset; it must never trigger an
  // action after our profile/fragment has been removed.
  return diagnoseWtFragment({ env }).valid ? readWtTriggerKeybinding(env) : null;
}

export function resolveCurrentPaneContext(provider, { ownerPid = 0, env = process.env, forceTab = false } = {}) {
  const root = sharedBarRoot(env);
  const mode = ownerPid || provider === "codex" || provider === "direct" ? "direct" : provider;
  const start = ownerPid || process.pid;
  const session = provider === "codex" || provider === "direct" ? String(start) : env.WT_SESSION || String(start);
  const key = crypto.createHash("sha256").update(`${provider}:${session}`).digest("hex").slice(0, 24);
  const cacheFile = path.join(root, `context-${key}.json`);

  let cached = memory.get(key);
  if (!cached) {
    try { cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch { /* First lookup. */ }
  }
  if (!forceTab && cached?.context?.window && cached?.context?.tab && Date.now() - cached.checkedAt < 1000 && alive(cached.context.ownerPid)) {
    return cached.context;
  }

  let context = nativePaneContext(start, mode, forceTab || !cached?.context?.tab);
  // Concurrent status hooks can briefly fail to attach to the provider console.
  // Retain only a recent, live owner; an absent probe must not erase its tab.
  if (!context?.window && !forceTab && cached?.context?.tab
      && Date.now() - cached.checkedAt < 5000 && alive(cached.context.ownerPid)) {
    return cached.context;
  }
  if (context?.window && cached?.context?.window && context.window !== cached.context.window) {
    context = nativePaneContext(start, mode, true);
  }
  if (
    !forceTab
    && cached?.context?.tab
    && ((context?.ownerPid === cached.context.ownerPid && context?.startedAt === cached.context.startedAt)
      || (context?.console && context.console === cached.context.console))
    && context?.window === cached.context.window
  ) {
    context.tab = cached.context.tab;
  }
  if (!forceTab && context?.console === cached?.context?.console && context?.window === cached?.context?.window
      && cached?.context?.persistentOwner && !context?.persistentOwner && alive(cached.context.ownerPid)) {
    context = { ...context, ownerPid: cached.context.ownerPid, startedAt: cached.context.startedAt, persistentOwner: true };
  }
  cached = { checkedAt: Date.now(), context };
  memory.set(key, cached);
  if (context?.window) {
    try {
      fs.mkdirSync(root, { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(cached));
        fs.renameSync(temporary, cacheFile);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } catch { /* Best-effort cache write. */ }
  }
  return context;
}

export function cleanupPaneAiSession(provider, { ownerPid = 0, env = process.env } = {}) {
  if (process.platform !== "win32") return false;
  try {
    const context = resolveCurrentPaneContext(provider, { ownerPid, env });
    if (!context?.window || !context?.console) return false;
    return unregisterAiSession({ root: sharedBarRoot(env), context });
  } catch {
    return false;
  }
}

// Upper panes register their active AI presence in (window, tab), automatically
// trigger AiBattery.AttachBar when >= 2 AI panes share the same tab, and omit
// their own usage row while the native shared bar is alive.
export function paneUsageDecision(provider, { ownerPid = 0, participate = true, env = process.env } = {}) {
  if (!participate) return { showUsage: false, coordinated: false, sharedBar: false, columns: null };
  if (process.platform !== "win32") {
    return { showUsage: true, coordinated: false, sharedBar: false, columns: null };
  }
  const sharedBarDisabled = /^(0|false|off)$/i.test(env.AI_BATTERY_WT_BAR || env.AI_BATTERY_PANE_SHARING || "");
  const autoAttachDisabled = /^(0|false|off)$/i.test(env.AI_BATTERY_WT_AUTO_ATTACH || "");
  try {
    const context = resolveCurrentPaneContext(provider, { ownerPid, env });
    const columns = Number(context?.columns) > 0 ? Math.trunc(Number(context.columns)) : null;
    if (!context?.window || sharedBarDisabled) {
      return { showUsage: true, coordinated: false, sharedBar: false, columns };
    }
    const root = sharedBarRoot(env);
    if (context.tab && context.console) {
      registerAiSession({
        root,
        context,
        provider,
        persistentOwner: Boolean(context.persistentOwner)
      });
    }
    const status = isSharedBarActive({ root, context });
    if (status.active) {
      return {
        showUsage: false,
        coordinated: true,
        sharedBar: true,
        window: status.window,
        ownerPid: status.ownerPid,
        columns
      };
    }
    if (!autoAttachDisabled && context.tab && context.foreground === true) {
      const activeSessions = listActiveAiSessions({ root, context });
      if (activeSessions.length >= 2) {
        const binding = resolveTriggerBinding(env);
        if (binding?.vk) {
          const decision = claimAutoAttachTrigger({ root, context, activeSessions });
          if (decision.shouldTrigger) {
            triggerNativeAttachBar(context.window, context.tab, binding.vk, env);
          }
        }
      }
    }
    return { showUsage: true, coordinated: false, sharedBar: false, columns };
  } catch {
    return { showUsage: true, coordinated: false, sharedBar: false, columns: null };
  }
}
