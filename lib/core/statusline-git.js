import { execFileSync } from "node:child_process";

// Match Codex's committed branch diff against the default branch merge base.
// Only inspect local refs: status hooks must not block on network/auth prompts.
export function branchChanges(dir) {
  if (!dir) return null;
  const deadline = Date.now() + 900;
  const git = args => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    try {
      return execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        timeout: Math.min(250, remaining), maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
      }).trim();
    } catch { return null; }
  };
  const remotes = (git(["remote"]) || "").split(/\r?\n/).filter(Boolean);
  remotes.sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : 0));
  let base = null;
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
  if (!base) return null;
  const mergeBase = git(["merge-base", "HEAD", base]);
  if (!mergeBase) return null;
  const numstat = git(["diff", "--no-ext-diff", "--numstat", `${mergeBase}..HEAD`, "--"]);
  if (numstat === null) return null;
  let additions = 0, deletions = 0;
  for (const line of numstat.split(/\r?\n/)) {
    const [added, removed] = line.split("\t");
    if (/^\d+$/.test(added)) additions += Number(added);
    if (/^\d+$/.test(removed)) deletions += Number(removed);
  }
  return `+${additions} -${deletions}`;
}
