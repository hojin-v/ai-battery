import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const RETRYABLE_LOCK_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

// Exclusive lockfile helper safe across Windows and WSL/NTFS (DrvFs), where
// concurrent unlinks can transiently surface EPERM/EACCES/EBUSY alongside EEXIST.
export function withFileLock(lockFile, fn, { timeoutMs = 1500, staleMs = 10000, retryMs = 10 } = {}) {
  const identity = crypto.randomBytes(8).toString("hex");
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const stepMs = Math.max(1, Number(retryMs) || 10);
  let held = false;

  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      fs.writeFileSync(lockFile, identity, { flag: "wx", mode: 0o600 });
      held = true;
      break;
    } catch (error) {
      if (!RETRYABLE_LOCK_CODES.has(error?.code)) throw error;
      let staleBroken = false;
      if (error.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockFile);
          if (Date.now() - stat.mtimeMs > staleMs) {
            const staleId = fs.readFileSync(lockFile, "utf8");
            if (Date.now() - fs.statSync(lockFile).mtimeMs > staleMs && fs.readFileSync(lockFile, "utf8") === staleId) {
              fs.unlinkSync(lockFile);
              staleBroken = true;
            }
          }
        } catch { /* Another writer released it. */ }
      }
      const remaining = deadline - Date.now();
      if (staleBroken && remaining >= 0) continue;
      if (remaining <= 0) break;
      Atomics.wait(SLEEP_BUFFER, 0, 0, Math.min(stepMs, remaining));
    }
  }

  if (!held) {
    const error = new Error(`Timed out waiting for lock: ${lockFile}`);
    error.code = "EBUSY";
    throw error;
  }

  try {
    return fn();
  } finally {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        if (fs.readFileSync(lockFile, "utf8") === identity) fs.unlinkSync(lockFile);
        break;
      } catch (error) {
        if (error?.code === "ENOENT" || !RETRYABLE_LOCK_CODES.has(error?.code) || attempt >= 5) break;
        Atomics.wait(SLEEP_BUFFER, 0, 0, Math.min(20, 5 * (attempt + 1)));
      }
    }
  }
}

// Windows and WSL publishers may update the same account snapshot at once.
// Serialize the compare/write so an older observation cannot win that race.
export function publishNewest(file, value, { read, write, timestamp }) {
  const current = read(file);
  const currentTime = Date.parse(timestamp(current) || "");
  const nextTime = Date.parse(timestamp(value) || "");
  if (!Number.isFinite(nextTime) || (Number.isFinite(currentTime) && currentTime >= nextTime)) {
    return { value: current, changed: false };
  }
  try {
    return withFileLock(`${file}.lock`, () => {
      const previous = read(file);
      const before = Date.parse(timestamp(previous) || "");
      if (Number.isFinite(before) && before >= nextTime) return { value: previous, changed: false };
      write(file, value);
      return { value, changed: true };
    });
  } catch {
    return { value: read(file), changed: false };
  }
}
