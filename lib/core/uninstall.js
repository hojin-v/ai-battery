import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDisplayConfig } from "./display-config.js";

const STATE_FILES = /^(?:(?:codex-status|windows-processes|wsl-windows-processes|windows-wsl-probe|claude-rate-limit-hit)-scan-cache\.json(?:\.backoff\.json)?|wsl-unc-codex\.backoff\.json|interop-backoff\.json|wsl-activity\.json|antigravity-live-account\.json|claude-rate-limit-hit\.json(?:\.lock)?|(?:claude|antigravity)-statusline\.json(?:\.lock)?|(?:codex|antigravity)-account-usage(?:-[\w.-]+)?\.json(?:\.lock)?|antigravity-accounts-usage\.json(?:\.lock)?|display-config\.json\.lock|config\.json\.lock|windows-state-dir|windows-localappdata|process-refresh\.stamp|hud-position\.json|hud-snapshot(?:-[\w-]+)?\.json|linux-hud\.log|(?:tui|hud)-dock-(?:request|host)(?:-\d+)?\.json|macos-menu-(?:bar|detail)\.svg|codex-menu-bar-transparent\.png)(?:\.\d+(?:\.\d+)?(?:\.[a-z0-9]+)?\.tmp)?$|^(?:config|display-config)\.json\.\d+(?:\.\d+)?(?:\.[a-z0-9]+)?\.tmp$/;
const HUD_FILES = new Set(["main.ps1", "controls.ps1", "dock.ps1", "native.ps1", "rendering.ps1", "snapshot.ps1", "windowing.ps1", "ai-battery-hud.ps1", "shared-overlay.ps1"]);

function lstat(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

export function isBatteryConfig(value) {
  return Boolean(value && !Array.isArray(value) && value.version === 1
    && ["providers", "codexWrapper", "codexStatusLineBackup", "claudeStatusLineBackup", "antigravityStatusLineBackup"].some(key => Object.hasOwn(value, key)));
}

function inside(file, root) {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function cleanupBatteryArtifacts({ roots, home = os.homedir(), protectedRoots = [] }) {
  const result = { removed: [], retained: [], errors: [] };
  const protectedPaths = [home, path.parse(home).root, ...protectedRoots].map(file => {
    try { return fs.realpathSync(file); } catch { return path.resolve(file); }
  });
  const removeFile = file => {
    const stat = lstat(file);
    if (!stat) return;
    if (!stat.isFile() || stat.isSymbolicLink()) { result.retained.push(file); return; }
    fs.unlinkSync(file);
    result.removed.push(file);
  };
  const prune = directory => {
    if (!fs.readdirSync(directory).length) { fs.rmdirSync(directory); result.removed.push(directory); }
  };
  const visit = (directory, kind) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { result.retained.push(file); continue; }
      if (entry.isDirectory()) {
        if (kind === "root" && entry.name === "accounts") {
          if (!fs.readdirSync(file).length) prune(file);
          else result.retained.push(file);
          continue;
        }
        const childKind = kind === "root" && ["bin", "hud", "hud-cache", "linux-hud", "runtimes", "claude-statusline-sessions", "claude-hud-sessions", "agy-sessions", "pane-sharing", "shared-bars"].includes(entry.name)
          ? entry.name
          : kind === "runtimes" && /^(?:node-v\d+\.\d+\.\d+-win-(?:x64|arm64)|\.node-download-[\w-]+)$/.test(entry.name) ? "runtime"
          : ["pane-sharing", "shared-bars"].includes(kind) && /^\d+$/.test(entry.name) ? "pane-window"
          : kind === "pane-window" && /^(?:tab-[a-f0-9]{16}|window)$/.test(entry.name) ? "pane-tab"
          : kind === "pane-tab" && entry.name === "sessions" ? "pane-sessions"
          : ["pane-window", "pane-tab"].includes(kind) && ["election.lock", "trigger.lock"].includes(entry.name) ? "pane-lock" : null;
        if (childKind) { visit(file, childKind); prune(file); }
        else result.retained.push(file);
        continue;
      }
      let owned = kind === "root" && STATE_FILES.test(entry.name);
      if (kind === "root" && entry.name === "config.json") {
        const config = readJson(file);
        owned = isBatteryConfig(config) && !config.codexWrapper && !config.codexStatusLineBackup && !config.claudeStatusLineBackup && !config.antigravityStatusLineBackup && !Object.keys(config.integrationFiles || {}).length;
      }
      if (kind === "root" && entry.name === "display-config.json") {
        owned = isDisplayConfig(readJson(file));
      }
      if (["claude-statusline-sessions", "claude-hud-sessions", "agy-sessions"].includes(kind)) {
        owned = /^[\w.-]+\.json(?:\.\d+(?:\.\d+)?(?:\.[a-z0-9]+)?\.tmp)?$/.test(entry.name)
          && (entry.name.endsWith(".tmp") || readJson(file)?.provider === "claude" || kind === "claude-hud-sessions" || kind === "agy-sessions");
      }
      if (kind === "bin") owned = /^(?:(?:rowpty\.exe|conpty\.dll|OpenConsole\.exe|rowpty\.src\.sha256)(?:\.old(?:-[\w.-]+)?)?|rowpty\.build-\d+\.exe)$/.test(entry.name);
      if (kind === "bin" && /^pane-context-(?:[a-f0-9]{16}|build-\d+)\.exe$/.test(entry.name)) owned = true;
      if (kind === "bin" && /^pane-context-src-\d+\.cs$/.test(entry.name)) owned = true;
      if (["pane-sharing", "shared-bars"].includes(kind)) owned = /^context-[a-f0-9]{24}\.json(?:\.\d+(?:\.[a-f0-9]+)?\.tmp)?$/.test(entry.name);
      if (["pane-window", "pane-tab"].includes(kind)) owned = /^(?:owner|bar|trigger|dismissed)\.json(?:\.lock|\.\d+(?:\.[a-f0-9]+)?\.tmp)?$/.test(entry.name);
      if (kind === "pane-sessions") owned = /^console-\d+\.json(?:\.\d+\.[a-f0-9]+\.tmp)?$/.test(entry.name);
      if (kind === "hud" || kind === "hud-cache") owned = HUD_FILES.has(entry.name) || /^(?:shared-overlay|rendering)\.ps1\.\d+(?:\.[a-f0-9]+)?\.tmp$/.test(entry.name);
      if (kind === "linux-hud") owned = /^(?:icon|detail)-[a-f0-9]{64}\.svg$/.test(entry.name);
      if (kind === "runtimes") owned = /^\.node-\d+\.\d+\.\d+-(?:x64|arm64)\.lock$/.test(entry.name);
      if (kind === "runtime") owned = /^(?:node\.exe|extract\.ps1|SHASUMS256\.txt|node-v\d+\.\d+\.\d+-win-(?:x64|arm64)\.zip)$/.test(entry.name);
      if (owned) removeFile(file);
      else result.retained.push(file);
    }
  };
  for (const root of [...new Set(roots.filter(Boolean).map(file => path.resolve(file)))]) {
    try {
      const stat = lstat(root);
      if (!stat) continue;
      const resolved = fs.realpathSync(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()
        || protectedPaths.some(file => inside(file, resolved) || (file !== path.resolve(home) && file !== path.parse(home).root && inside(resolved, file)))) {
        result.errors.push({ path: root, error: "Refusing to clean a shared, protected, or symlinked directory" });
        continue;
      }
      visit(root, "root");
      prune(root);
    } catch (error) { result.errors.push({ path: root, error: error.message }); }
  }
  return result;
}
