import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// Windows and WSL publishers may update the same account snapshot at once.
// Serialize the compare/write so an older observation cannot win that race.
export function publishNewest(file, value, { read, write, timestamp }) {
  const current = read(file);
  const currentTime = Date.parse(timestamp(current) || "");
  const nextTime = Date.parse(timestamp(value) || "");
  if (Number.isFinite(currentTime) && currentTime >= nextTime) return { value: current, changed: false };
  const lock = file + ".lock";
  const identity = crypto.randomBytes(8).toString("hex");
  let held = false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 40; attempt++) {
      try { fs.writeFileSync(lock, identity, { flag: "wx", mode: 0o600 }); held = true; break; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch { /* Another writer released it. */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    if (!held) return { value: read(file), changed: false };
    const previous = read(file);
    const before = Date.parse(timestamp(previous) || "");
    const after = nextTime;
    if (!Number.isFinite(after) || (Number.isFinite(before) && before >= after)) return { value: previous, changed: false };
    write(file, value);
    return { value, changed: true };
  } catch { return { value: read(file), changed: false }; }
  finally {
    if (held) {
      try { if (fs.readFileSync(lock, "utf8") === identity) fs.unlinkSync(lock); } catch { /* Best effort. */ }
    }
  }
}
