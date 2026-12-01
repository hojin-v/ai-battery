import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { electUsagePane } from "../../core/pane-sharing.js";

const source = fileURLToPath(new URL("../../../vendor/PaneContext.cs", import.meta.url));
const memory = new Map();
function alive(pid) { try { process.kill(Number(pid), 0); return Number(pid) > 0; } catch { return false; } }
export function paneSharingRoot(env = process.env) {
  return path.join(env.AI_BATTERY_STATE_DIR || env.CLAUDEX_BATTERY_STATE_DIR || path.join(env.LOCALAPPDATA || os.tmpdir(), "ai-battery"), "pane-sharing");
}

export function ensurePaneContextHelper(env = process.env) {
  if (process.platform !== "win32") return null;
  try {
    const folder = path.join(env.AI_BATTERY_DATA_DIR || path.join(env.LOCALAPPDATA || os.tmpdir(), "ai-battery"), "bin");
    const digest = crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
    // Content-addressed names let an upgrade compile alongside a helper that
    // another statusline is currently running. Never mark an older binary current.
    const executable = path.join(folder, `pane-context-${digest.slice(0, 16)}.exe`);
    if (fs.existsSync(executable)) return executable;
    const framework = path.join(env.WINDIR || "C:\\Windows", "Microsoft.NET");
    const compiler = ["Framework64", "Framework"].map(name => path.join(framework, name, "v4.0.30319", "csc.exe")).find(file => fs.existsSync(file));
    if (!compiler) return null;
    fs.mkdirSync(folder, { recursive: true });
    const temporary = path.join(folder, `pane-context-build-${process.pid}.exe`);
    try {
      const references = ["UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"]
        .map(name => "/reference:" + path.join(path.dirname(compiler), "WPF", name));
      const compiled = spawnSync(compiler, ["/nologo", "/target:exe", ...references, `/out:${temporary}`, source], { stdio: "ignore", windowsHide: true, timeout: 5000 });
      if (compiled.status !== 0) return null;
      try { fs.renameSync(temporary, executable); }
      catch { if (!fs.existsSync(executable)) return null; }
    } finally { fs.rmSync(temporary, { force: true }); }
    return executable;
  } catch { return null; }
}

export function nativePaneContext(pid, provider = "direct", includeTab = false) {
  if (process.platform !== "win32") return null;
  const executable = ensurePaneContextHelper();
  if (!executable) return null;
  const result = spawnSync(executable, [String(pid), provider, ...(includeTab ? ["tab"] : [])], { encoding: "utf8", windowsHide: true, timeout: 2000 });
  try { return result.status === 0 ? JSON.parse(result.stdout) : null; } catch { return null; }
}

export function paneUsageDecision(provider, { ownerPid = 0, participate = true } = {}) {
  if (process.platform !== "win32" || /^(0|false|off)$/i.test(process.env.AI_BATTERY_PANE_SHARING || "")) return { showUsage: true, coordinated: false };
  const root = paneSharingRoot();
  const mode = ownerPid || provider === "codex" ? "direct" : provider;
  const start = ownerPid || process.pid;
  const session = provider === "codex" ? String(start) : process.env.WT_SESSION || String(start);
  const key = crypto.createHash("sha256").update(`${provider}:${session}`).digest("hex").slice(0, 24);
  const cacheFile = path.join(root, `context-${key}.json`);
  try {
    let cached = memory.get(key);
    if (!cached) { try { cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch { /* First hook. */ } }
    let context;
    if (cached?.context?.tab && Date.now() - cached.checkedAt < 5000 && alive(cached.context?.ownerPid)) context = cached.context;
    else {
      context = nativePaneContext(start, mode, !cached?.context?.tab);
      if (context?.window && cached?.context?.window && context.window !== cached.context.window) context = nativePaneContext(start, mode, true);
      if (cached?.context?.tab && context?.ownerPid === cached.context.ownerPid && context?.startedAt === cached.context.startedAt
        && context?.window === cached?.context?.window) context.tab = cached.context.tab;
      cached = { checkedAt: Date.now(), context };
      memory.set(key, cached);
      if (context?.window) {
        fs.mkdirSync(root, { recursive: true });
        const temporary = cacheFile + "." + process.pid + ".tmp";
        try { fs.writeFileSync(temporary, JSON.stringify(cached)); fs.renameSync(temporary, cacheFile); }
        finally { fs.rmSync(temporary, { force: true }); }
      }
    }
    if (!context?.tab) return { showUsage: true, coordinated: false };
    return electUsagePane({ root, context, provider, participate, resolveOwner: (pid, previous) => {
      if (!alive(pid)) return null;
      const owner = nativePaneContext(pid);
      if (!owner?.ownerPid) throw new Error("Pane owner could not be inspected");
      return { ...owner, tab: previous.tab };
    } });
  } catch { return { showUsage: true, coordinated: false }; }
}
