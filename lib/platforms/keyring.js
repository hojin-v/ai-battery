import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isWsl } from "./runtime.js";
import { resolveSessionBusAddress } from "./linux-dbus-secrets.js";

export const AGY_KEYRING_SERVICE = "gemini";
export const AGY_KEYRING_USER = "antigravity";
export const AGY_KEYRING_UNIFIED_USER = "antigravity-unified";

const DEFAULT_TIMEOUT_MS = 5000;
const DBUS_HELPER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "linux-dbus-secrets.js");
const linuxBackendCache = new Map();
let cachedInstallHint = null;

export function linuxKeyringInstallHint() {
  if (cachedInstallHint !== null) return cachedInstallHint;
  let osRelease = "";
  try {
    osRelease = fs.readFileSync("/etc/os-release", "utf8").toLowerCase();
  } catch {}
  if (/id_like=.*(?:debian|ubuntu)|^id=(?:ubuntu|debian|linuxmint|pop|elementary)/m.test(osRelease)) {
    cachedInstallHint = "sudo apt install libsecret-tools";
  } else if (/id_like=.*(?:fedora|rhel|centos)|^id=(?:fedora|rhel|centos|rocky|almalinux)/m.test(osRelease)) {
    cachedInstallHint = "sudo dnf install libsecret";
  } else if (/id_like=.*arch|^id=(?:arch|manjaro|endeavouros)/m.test(osRelease)) {
    cachedInstallHint = "sudo pacman -S libsecret";
  } else if (/id_like=.*suse|^id=.*suse/m.test(osRelease)) {
    cachedInstallHint = "sudo zypper install libsecret-tools";
  } else {
    cachedInstallHint = "install libsecret-tools (Debian/Ubuntu) or libsecret";
  }
  return cachedInstallHint;
}

function runLinuxDbusHelper(payload, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const res = spawnSync(process.execPath, [DBUS_HELPER_PATH], {
    env,
    input: JSON.stringify({ ...payload, timeoutMs }),
    encoding: "utf8",
    timeout: Math.max(timeoutMs + 1500, 3000)
  });
  if (res.error) {
    return { ok: false, notFound: false, unavailable: false, value: null, error: res.error.message };
  }
  const stdout = String(res.stdout || "").trim();
  if (!stdout) {
    const stderr = String(res.stderr || "").trim();
    return { ok: false, notFound: false, unavailable: false, value: null, error: stderr || `D-Bus keyring helper exited with ${res.status}` };
  }
  try {
    return JSON.parse(stdout);
  } catch (error) {
    return { ok: false, notFound: false, unavailable: false, value: null, error: `Invalid D-Bus helper output: ${error.message}` };
  }
}

export function resolveLinuxKeyringBackend({ env = process.env, noKeyring = false, bypassCache = false } = {}) {
  if (noKeyring) return { backend: "none", installHint: null };
  if (String(env.AI_BATTERY_ACCOUNT_STORAGE || "").trim().toLowerCase() === "file") {
    return { backend: "none", installHint: null };
  }
  // agy itself forces file-based token storage under WSL; avoid reading/writing
  // a divergent Linux secret-tool/D-Bus entry on WSL.
  if (isWsl()) return { backend: "none", installHint: null };

  const rawAddr = String(env.DBUS_SESSION_BUS_ADDRESS ?? "").trim();
  if (rawAddr.toLowerCase().startsWith("disabled:")) {
    return { backend: "none", installHint: null };
  }

  const cacheKey = `${env.PATH || ""}\0${rawAddr}\0${env.XDG_RUNTIME_DIR || ""}\0${env.AI_BATTERY_LINUX_KEYRING_BACKEND || ""}`;
  if (!bypassCache && linuxBackendCache.has(cacheKey)) {
    return linuxBackendCache.get(cacheKey);
  }

  const save = (result) => {
    if (!bypassCache) {
      if (linuxBackendCache.size >= 8) linuxBackendCache.clear();
      linuxBackendCache.set(cacheKey, result);
    }
    return result;
  };

  const addr = resolveSessionBusAddress(env);
  const forcedBackend = String(env.AI_BATTERY_LINUX_KEYRING_BACKEND || "").trim().toLowerCase();

  if (forcedBackend !== "dbus" && (addr.ok || addr.unsupported || env.XDG_RUNTIME_DIR)) {
    const probe = spawnSync("secret-tool", ["--version"], {
      env,
      encoding: "utf8",
      stdio: "ignore",
      timeout: 1500
    });
    if (!probe.error && probe.status === 0) {
      return save({ backend: "secret-tool", installHint: null });
    }
  }

  if (forcedBackend !== "secret-tool") {
    if (addr.unsupported) {
      return save({
        backend: "none",
        installHint: linuxKeyringInstallHint(),
        error: `Unsupported DBUS_SESSION_BUS_ADDRESS transport; install secret-tool (${linuxKeyringInstallHint()})`
      });
    }
    if (addr.ok) {
      const dbusProbe = runLinuxDbusHelper({ action: "probe" }, { env, timeoutMs: 2000 });
      if (dbusProbe.ok && dbusProbe.available) {
        return save({ backend: "dbus", installHint: null });
      }
      if (!dbusProbe.ok && !dbusProbe.unavailable && dbusProbe.error) {
        return save({
          backend: "none",
          installHint: linuxKeyringInstallHint(),
          error: `${dbusProbe.error} (install: ${linuxKeyringInstallHint()})`
        });
      }
    }
  }

  return save({ backend: "none", installHint: null });
}

export function clearLinuxKeyringCache() {
  linuxBackendCache.clear();
}

function win32CredTarget(service, user) {
  return `${service}:${user}`;
}

function buildWindowsCredScript(action) {
  const csharp = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AiBatteryCredStore {
  private const int CRED_TYPE_GENERIC = 1;
  private const int CRED_PERSIST_LOCAL_MACHINE = 2;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr cred);

  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, CRED_TYPE_GENERIC, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return null;
      throw new InvalidOperationException("CredRead failed: " + err);
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
      return Encoding.UTF8.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static void Write(string target, string user, string secret) {
    byte[] bytes = Encoding.UTF8.GetBytes(secret ?? "");
    IntPtr blob = Marshal.AllocHGlobal(Math.Max(1, bytes.Length));
    try {
      if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL {
        Type = CRED_TYPE_GENERIC,
        TargetName = target,
        UserName = user,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = CRED_PERSIST_LOCAL_MACHINE
      };
      if (!CredWrite(ref cred, 0)) {
        throw new InvalidOperationException("CredWrite failed: " + Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static bool Delete(string target) {
    if (!CredDelete(target, CRED_TYPE_GENERIC, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return false;
      throw new InvalidOperationException("CredDelete failed: " + err);
    }
    return true;
  }
}
`;
  if (action === "read") {
    return `
Add-Type -TypeDefinition @'
${csharp}
'@
$val = [AiBatteryCredStore]::Read($env:AI_BATTERY_CRED_TARGET)
if ($null -eq $val) { exit 44 }
[Console]::Out.Write($val)
`;
  }
  if (action === "write") {
    return `
Add-Type -TypeDefinition @'
${csharp}
'@
$secret = [Console]::In.ReadToEnd()
[AiBatteryCredStore]::Write($env:AI_BATTERY_CRED_TARGET, $env:AI_BATTERY_CRED_USER, $secret)
`;
  }
  return `
Add-Type -TypeDefinition @'
${csharp}
'@
$deleted = [AiBatteryCredStore]::Delete($env:AI_BATTERY_CRED_TARGET)
if (-not $deleted) { exit 44 }
`;
}

export function diagnoseKeyring({ platform = process.platform, env = process.env, noKeyring = false } = {}) {
  if (noKeyring) return { available: false, backend: "none", installHint: null, error: null };
  if (String(env.AI_BATTERY_ACCOUNT_STORAGE || "").trim().toLowerCase() === "file") {
    return { available: false, backend: "none", installHint: null, error: null };
  }
  if (platform === "linux") {
    const resolved = resolveLinuxKeyringBackend({ env, noKeyring });
    return {
      available: resolved.backend !== "none",
      backend: resolved.backend,
      installHint: resolved.installHint || null,
      error: resolved.error || null
    };
  }
  if (platform === "darwin") return { available: true, backend: "keychain", installHint: null, error: null };
  if (platform === "win32") return { available: true, backend: "win32-cred", installHint: null, error: null };
  return { available: false, backend: "none", installHint: null, error: null };
}

export function isKeyringAvailable({ platform = process.platform, env = process.env, noKeyring = false } = {}) {
  return diagnoseKeyring({ platform, env, noKeyring }).available;
}

export function readKeyring({
  service = AGY_KEYRING_SERVICE,
  user = AGY_KEYRING_USER,
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  noKeyring = false
} = {}) {
  const diag = diagnoseKeyring({ platform, env, noKeyring });
  if (!diag.available) {
    return {
      ok: false,
      notFound: true,
      unavailable: true,
      value: null,
      error: diag.error || "OS keyring unavailable",
      ...(diag.installHint ? { installHint: diag.installHint } : {})
    };
  }

  if (platform === "darwin") {
    const res = spawnSync("security", ["find-generic-password", "-s", service, "-a", user, "-w"], {
      env,
      encoding: "utf8",
      timeout: timeoutMs
    });
    if (res.error) return { ok: false, notFound: false, value: null, error: res.error.message };
    if (res.status === 44) return { ok: false, notFound: true, value: null, error: null };
    if (res.status !== 0) {
      const stderr = String(res.stderr || "").trim();
      if (/could not be found/i.test(stderr)) return { ok: false, notFound: true, value: null, error: null };
      return { ok: false, notFound: false, value: null, error: stderr || `security exited with ${res.status}` };
    }
    const raw = String(res.stdout || "").replace(/\r?\n$/, "");
    return { ok: true, notFound: false, value: raw, error: null };
  }

  if (platform === "linux") {
    if (diag.backend === "secret-tool") {
      const res = spawnSync("secret-tool", ["lookup", "service", service, "username", user], {
        env,
        encoding: "utf8",
        timeout: timeoutMs
      });
      if (res.error) return { ok: false, notFound: false, value: null, error: res.error.message };
      if (res.status !== 0) {
        const stderr = String(res.stderr || "").trim();
        if (!stderr && res.status === 1) return { ok: false, notFound: true, value: null, error: null };
        return { ok: false, notFound: false, value: null, error: stderr || `secret-tool exited with ${res.status}` };
      }
      const raw = String(res.stdout || "");
      if (!raw.trim()) return { ok: false, notFound: true, value: null, error: null };
      return { ok: true, notFound: false, value: raw, error: null };
    }
    const res = runLinuxDbusHelper({ action: "read", service, user }, { env, timeoutMs });
    if (!res.ok && !res.notFound && res.error) {
      const hint = linuxKeyringInstallHint();
      return { ...res, installHint: hint, error: `${res.error} (fallback failed; install: ${hint})` };
    }
    return res;
  }

  if (platform === "win32") {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsCredScript("read")], {
      env: { ...env, AI_BATTERY_CRED_TARGET: win32CredTarget(service, user), AI_BATTERY_CRED_USER: user },
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true
    });
    if (res.error) return { ok: false, notFound: false, value: null, error: res.error.message };
    if (res.status === 44) return { ok: false, notFound: true, value: null, error: null };
    if (res.status !== 0) {
      return { ok: false, notFound: false, value: null, error: String(res.stderr || "").trim() || `CredRead exited with ${res.status}` };
    }
    return { ok: true, notFound: false, value: String(res.stdout || ""), error: null };
  }

  return { ok: false, notFound: true, unavailable: true, value: null, error: `Unsupported platform: ${platform}` };
}

export function writeKeyring({
  service = AGY_KEYRING_SERVICE,
  user = AGY_KEYRING_USER,
  secret,
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  noKeyring = false
} = {}) {
  const diag = diagnoseKeyring({ platform, env, noKeyring });
  if (!diag.available) {
    return {
      ok: false,
      unavailable: true,
      error: diag.error || "OS keyring unavailable",
      ...(diag.installHint ? { installHint: diag.installHint } : {})
    };
  }
  const value = String(secret ?? "");

  if (platform === "darwin") {
    // Delete then add or update (-U) using hex or direct password arg.
    const res = spawnSync("security", ["add-generic-password", "-U", "-s", service, "-a", user, "-w", value], {
      env,
      encoding: "utf8",
      timeout: timeoutMs
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status !== 0) {
      return { ok: false, error: String(res.stderr || "").trim() || `security exited with ${res.status}` };
    }
    return { ok: true, error: null };
  }

  if (platform === "linux") {
    const label = `Password for '${user}' on '${service}'`;
    if (diag.backend === "secret-tool") {
      const res = spawnSync("secret-tool", ["store", `--label=${label}`, "service", service, "username", user], {
        env,
        input: value,
        encoding: "utf8",
        timeout: timeoutMs
      });
      if (res.error) return { ok: false, error: res.error.message };
      if (res.status !== 0) {
        return { ok: false, error: String(res.stderr || "").trim() || `secret-tool exited with ${res.status}` };
      }
      return { ok: true, error: null };
    }
    const res = runLinuxDbusHelper({ action: "write", service, user, secret: value, label }, { env, timeoutMs });
    if (!res.ok && res.error) {
      const hint = linuxKeyringInstallHint();
      return { ...res, installHint: hint, error: `${res.error} (fallback failed; install: ${hint})` };
    }
    return res;
  }

  if (platform === "win32") {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsCredScript("write")], {
      env: { ...env, AI_BATTERY_CRED_TARGET: win32CredTarget(service, user), AI_BATTERY_CRED_USER: user },
      input: value,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status !== 0) {
      return { ok: false, error: String(res.stderr || "").trim() || `CredWrite exited with ${res.status}` };
    }
    return { ok: true, error: null };
  }

  return { ok: false, unavailable: true, error: `Unsupported platform: ${platform}` };
}

export function deleteKeyring({
  service = AGY_KEYRING_SERVICE,
  user = AGY_KEYRING_USER,
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  noKeyring = false
} = {}) {
  const diag = diagnoseKeyring({ platform, env, noKeyring });
  if (!diag.available) {
    return {
      ok: false,
      notFound: true,
      unavailable: true,
      error: diag.error || "OS keyring unavailable",
      ...(diag.installHint ? { installHint: diag.installHint } : {})
    };
  }

  if (platform === "darwin") {
    const res = spawnSync("security", ["delete-generic-password", "-s", service, "-a", user], {
      env,
      encoding: "utf8",
      timeout: timeoutMs
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status === 44) return { ok: true, notFound: true, error: null };
    if (res.status !== 0) {
      const stderr = String(res.stderr || "").trim();
      if (/could not be found/i.test(stderr)) return { ok: true, notFound: true, error: null };
      return { ok: false, error: stderr || `security exited with ${res.status}` };
    }
    return { ok: true, notFound: false, error: null };
  }

  if (platform === "linux") {
    if (diag.backend === "secret-tool") {
      const res = spawnSync("secret-tool", ["clear", "service", service, "username", user], {
        env,
        encoding: "utf8",
        timeout: timeoutMs
      });
      if (res.error) return { ok: false, error: res.error.message };
      if (res.status !== 0) {
        return { ok: false, error: String(res.stderr || "").trim() || `secret-tool exited with ${res.status}` };
      }
      return { ok: true, notFound: false, error: null };
    }
    const res = runLinuxDbusHelper({ action: "delete", service, user }, { env, timeoutMs });
    if (!res.ok && res.error) {
      const hint = linuxKeyringInstallHint();
      return { ...res, installHint: hint, error: `${res.error} (fallback failed; install: ${hint})` };
    }
    return res;
  }

  if (platform === "win32") {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsCredScript("delete")], {
      env: { ...env, AI_BATTERY_CRED_TARGET: win32CredTarget(service, user), AI_BATTERY_CRED_USER: user },
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true
    });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status === 44) return { ok: true, notFound: true, error: null };
    if (res.status !== 0) {
      return { ok: false, error: String(res.stderr || "").trim() || `CredDelete exited with ${res.status}` };
    }
    return { ok: true, notFound: false, error: null };
  }

  return { ok: false, unavailable: true, error: `Unsupported platform: ${platform}` };
}
