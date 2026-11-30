import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { isWsl } from "./runtime.js";

const neutral = value => /^(?:c|posix)(?:[.@_-]|$)/i.test(value || "");

export function detectSystemUiLocale({ platform = process.platform, wsl = isWsl(), run = execFileSync, read = fs.readFileSync } = {}) {
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500, windowsHide: true };
  if (platform === "win32" || wsl) {
    try {
      const output = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Globalization.CultureInfo]::CurrentUICulture.Name"], options);
      const locale = String(output).replace(/^\uFEFF/, "").trim().split(/\r?\n/).find(line => /^[a-z]{2,3}(?:-[a-z0-9]+)*$/i.test(line));
      if (locale) return locale;
    } catch { /* Fall back when Windows interop or PowerShell is unavailable. */ }
  }
  if (platform === "darwin") {
    try {
      const output = run("defaults", ["read", "-g", "AppleLanguages"], options);
      const locale = String(output).match(/[a-z]{2,3}(?:-[a-z0-9]+)*/i)?.[0];
      if (locale) return locale;
    } catch { /* Use the runtime locale if no UI preference is available. */ }
  }
  if (platform === "linux" && !wsl) {
    for (const file of ["/etc/locale.conf", "/etc/default/locale"]) {
      try {
        const text = read(file, "utf8");
        for (const key of ["LC_MESSAGES", "LANG"]) {
          const value = String(text).match(new RegExp(`^\\s*(?:export\\s+)?${key}=["']?([^"'\\s]+)`, "m"))?.[1];
          if (value && !neutral(value)) return value;
        }
      } catch { /* Not every distribution has both files. */ }
    }
  }
  return null;
}

let cachedLocale;
export function systemUiLocale() {
  cachedLocale ??= detectSystemUiLocale() || Intl.DateTimeFormat().resolvedOptions().locale;
  return cachedLocale;
}
