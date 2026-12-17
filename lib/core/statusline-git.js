import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MAX_BRANCH_MEMO_ENTRIES = 64;
const branchChangesMemo = new Map();

function setBranchMemo(gitDir, record) {
  if (branchChangesMemo.size >= MAX_BRANCH_MEMO_ENTRIES && !branchChangesMemo.has(gitDir)) {
    const oldest = branchChangesMemo.keys().next().value;
    if (oldest !== undefined) branchChangesMemo.delete(oldest);
  }
  branchChangesMemo.delete(gitDir);
  branchChangesMemo.set(gitDir, record);
}

export function findGitDir(dir) {
  if (!dir) return null;
  let current;
  try {
    current = path.resolve(String(dir));
    if (!fs.statSync(current).isDirectory()) return null;
  } catch {
    return null;
  }
  for (let depth = 0; depth < 32; depth += 1) {
    const candidate = path.join(current, ".git");
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) return candidate;
      if (stat.isFile()) {
        const text = fs.readFileSync(candidate, "utf8");
        const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m);
        if (match) {
          return path.resolve(current, match[1]);
        }
      }
    } catch { /* Not here; walk up. */ }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function commonGitDir(gitDir) {
  try {
    const commondir = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (commondir) return path.resolve(gitDir, commondir);
  } catch { /* Standard repo without worktree commondir. */ }
  return gitDir;
}

function readLooseOrPackedRef(gitDir, refName) {
  const dirs = [gitDir, commonGitDir(gitDir)];
  for (const root of new Set(dirs)) {
    try {
      const text = fs.readFileSync(path.join(root, refName), "utf8").trim();
      if (/^ref:\s+(.+)$/.test(text)) {
        return readLooseOrPackedRef(gitDir, text.replace(/^ref:\s+/, "").trim());
      }
      if (/^[0-9a-f]{40,64}$/i.test(text)) return text.toLowerCase();
    } catch { /* Try packed-refs. */ }
  }
  try {
    const packed = fs.readFileSync(path.join(commonGitDir(gitDir), "packed-refs"), "utf8");
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space > 0 && line.slice(space + 1).trim() === refName) {
        return line.slice(0, space).trim().toLowerCase();
      }
    }
  } catch { /* No packed-refs. */ }
  return null;
}

function resolveFastBaseRef(gitDir) {
  const common = commonGitDir(gitDir);
  const remotesDir = path.join(common, "refs", "remotes");
  let remotes = [];
  try {
    remotes = fs.readdirSync(remotesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch { /* No remotes dir. */ }
  remotes.sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : a.localeCompare(b)));
  for (const remote of remotes) {
    try {
      const sym = fs.readFileSync(path.join(remotesDir, remote, "HEAD"), "utf8").trim();
      const match = sym.match(/^ref:\s+(refs\/remotes\/.+)$/);
      if (match && match[1].startsWith(`refs/remotes/${remote}/`)) {
        const sha = readLooseOrPackedRef(gitDir, match[1]);
        if (sha) return { ref: match[1], sha };
      }
    } catch { /* No remote HEAD symref. */ }
  }
  for (const candidate of ["main", "master"]) {
    const ref = `refs/heads/${candidate}`;
    const sha = readLooseOrPackedRef(gitDir, ref);
    if (sha) return { ref, sha };
  }
  return null;
}

export function readGitBranchFast(dir) {
  const gitDir = findGitDir(dir);
  if (!gitDir) return null;
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const match = head.match(/^ref:\s+refs\/heads\/(.+)$/);
    if (match) return match[1].trim() || null;
  } catch { /* Fall back. */ }
  return null;
}

function branchCacheFile(gitDir) {
  const hash = crypto.createHash("sha256").update(gitDir).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `ai-battery-git-${hash}.json`);
}

function readBranchCache(gitDir, cacheKey) {
  const mem = branchChangesMemo.get(gitDir);
  if (mem && mem.key === cacheKey) return mem.value;
  try {
    const parsed = JSON.parse(fs.readFileSync(branchCacheFile(gitDir), "utf8"));
    if (parsed && parsed.key === cacheKey && (typeof parsed.value === "string" || parsed.value === null)) {
      setBranchMemo(gitDir, parsed);
      return parsed.value;
    }
  } catch { /* Cache miss. */ }
  return undefined;
}

function writeBranchCache(gitDir, cacheKey, value) {
  const record = { key: cacheKey, value };
  setBranchMemo(gitDir, record);
  try {
    const file = branchCacheFile(gitDir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    try { fs.renameSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch {} }
  } catch { /* Best-effort cache write. */ }
}

// Match Codex's committed branch diff against the default branch merge base.
// Only inspect local refs: status hooks must not block on network/auth prompts.
export function branchChanges(dir) {
  if (!dir) return null;
  const gitDir = findGitDir(dir);
  if (!gitDir) return null;

  let headSha = null;
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (head.startsWith("ref:")) headSha = readLooseOrPackedRef(gitDir, head.slice(4).trim());
    else if (/^[0-9a-f]{40,64}$/i.test(head)) headSha = head.toLowerCase();
  } catch { /* Fall through to git. */ }

  const fastBase = resolveFastBaseRef(gitDir);
  const cacheKey = headSha && fastBase ? `${headSha}:${fastBase.ref}:${fastBase.sha}` : null;
  if (cacheKey) {
    const cached = readBranchCache(gitDir, cacheKey);
    if (cached !== undefined) return cached;
  }

  const deadline = Date.now() + 900;
  const git = args => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    try {
      return execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        timeout: Math.min(250, remaining), maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
      }).trim();
    } catch { return null; }
  };

  let base = fastBase?.ref || null;
  if (!base) {
    const remotes = (git(["remote"]) || "").split(/\r?\n/).filter(Boolean);
    remotes.sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : 0));
    for (const remote of remotes) {
      const ref = git(["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
      if (ref?.startsWith(`refs/remotes/${remote}/`) && git(["rev-parse", "--verify", "--quiet", ref])) {
        base = ref;
        break;
      }
    }
    if (!base) {
      for (const candidate of ["main", "master"]) {
        const ref = `refs/heads/${candidate}`;
        if (git(["rev-parse", "--verify", "--quiet", ref])) { base = ref; break; }
      }
    }
  }
  if (!base) {
    if (cacheKey) writeBranchCache(gitDir, cacheKey, null);
    return null;
  }
  const mergeBase = git(["merge-base", "HEAD", base]);
  if (!mergeBase) {
    if (cacheKey) writeBranchCache(gitDir, cacheKey, null);
    return null;
  }
  const numstat = git(["diff", "--no-ext-diff", "--numstat", `${mergeBase}..HEAD`, "--"]);
  if (numstat === null) return null;
  let additions = 0, deletions = 0;
  for (const line of numstat.split(/\r?\n/)) {
    const [added, removed] = line.split("\t");
    if (/^\d+$/.test(added)) additions += Number(added);
    if (/^\d+$/.test(removed)) deletions += Number(removed);
  }
  const value = `+${additions} -${deletions}`;
  if (cacheKey) writeBranchCache(gitDir, cacheKey, value);
  return value;
}
