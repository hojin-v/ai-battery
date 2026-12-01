import fs from "node:fs";

// Windows readers/antivirus can briefly retain a destination handle during a
// concurrent hook update. Keep replacement atomic and bound retries to 115 ms.
export function atomicRename(source, destination) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(source, destination); return; }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 7) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, 5 * 2 ** attempt));
    }
  }
}
