import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const sleep = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
function read(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function write(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try { fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch { /* Already renamed. */ } }
}
function valid(context) {
  return context?.window > 0 && context?.console > 0 && context?.ownerPid > 0 && typeof context.startedAt === "string";
}
function same(left, right) { return left?.ownerPid === right?.ownerPid && left?.startedAt === right?.startedAt; }

// One existing pane presents usage. Each CLI continues to own its header,
// rendering, input and native splits; only the duplicate usage row is omitted.
export function electUsagePane({ root, context, provider, resolveOwner, participate = true, now = Date.now() }) {
  if (!valid(context) || context.visible !== true) return { showUsage: participate, coordinated: false };
  const directory = path.join(root, String(context.window), ...(context.tab ? ["tab-" + crypto.createHash("sha256").update(context.tab).digest("hex").slice(0, 16)] : []));
  const ownerFile = path.join(directory, "owner.json");
  const lock = path.join(directory, "election.lock");
  let locked = false;
  try {
    fs.mkdirSync(directory, { recursive: true });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try { fs.mkdirSync(lock); locked = true; break; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        try { if (now - fs.statSync(lock).mtimeMs > 5000) fs.rmdirSync(lock); } catch { /* Another client released it. */ }
        sleep(5);
      }
    }
    if (!locked) return { showUsage: true, coordinated: false };
    const previous = read(ownerFile);
    if (!participate) {
      if (same(previous, context)) fs.rmSync(ownerFile, { force: true });
      return { showUsage: false, coordinated: true, window: context.window };
    }
    const owner = same(previous, context) ? context : previous && resolveOwner(previous.ownerPid, previous);
    if (valid(owner) && same(owner, previous) && owner.window === context.window && owner.visible === true) {
      return { showUsage: same(owner, context), coordinated: true, window: context.window, ownerPid: owner.ownerPid };
    }
    write(ownerFile, { ...context, provider, version: 1, electedAt: now });
    return { showUsage: true, coordinated: true, window: context.window, ownerPid: context.ownerPid };
  } catch {
    // Discovery/locking errors must never remove the only visible reading.
    return { showUsage: true, coordinated: false };
  } finally {
    if (locked) { try { fs.rmdirSync(lock); } catch { /* A later attempt can recover a stale lock. */ } }
  }
}
