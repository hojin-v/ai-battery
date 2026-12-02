import fs from "node:fs";
import { isWsl } from "../platforms/runtime.js";

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

// Windows readers/antivirus (including WSL writing to NTFS over /mnt/c) can
// briefly retain a destination handle during a concurrent hook update. Keep
// replacement atomic and bound retries to 115 ms.
export function atomicRename(source, destination) {
  const retryablePlatform = process.platform === "win32" || isWsl();
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(source, destination); return; }
    catch (error) {
      if (!retryablePlatform || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 7) throw error;
      Atomics.wait(SLEEP_BUFFER, 0, 0, Math.min(20, 5 * 2 ** attempt));
    }
  }
}
