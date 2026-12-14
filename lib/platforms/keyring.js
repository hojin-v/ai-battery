import { spawnSync } from "node:child_process";
import { isWsl } from "./runtime.js";

export const AGY_KEYRING_SERVICE = "gemini";
export const AGY_KEYRING_USER = "antigravity";

const DEFAULT_TIMEOUT_MS = 5000;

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

export function isKeyringAvailable({ platform = process.platform, env = process.env, noKeyring = false } = {}) {
  if (noKeyring) return false;
  if (String(env.AI_BATTERY_ACCOUNT_STORAGE || "").trim().toLowerCase() === "file") return false;
  if (platform === "linux") {
    // agy itself forces file-based token storage under WSL; avoid reading/writing
    // a divergent Linux secret-tool entry on WSL.
    if (isWsl()) return false;
    if (!env.DBUS_SESSION_BUS_ADDRESS && !env.XDG_RUNTIME_DIR) return false;
    const probe = spawnSync("secret-tool", ["--version"], {
      env,
      encoding: "utf8",
      stdio: "ignore",
      timeout: 1500
    });
    return !probe.error && probe.status === 0;
  }
  return platform === "darwin" || platform === "win32";
}

export function readKeyring({
  service = AGY_KEYRING_SERVICE,
  user = AGY_KEYRING_USER,
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  noKeyring = false
} = {}) {
  if (!isKeyringAvailable({ platform, env, noKeyring })) {
    return { ok: false, notFound: true, unavailable: true, value: null, error: "OS keyring unavailable" };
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
  if (!isKeyringAvailable({ platform, env, noKeyring })) {
    return { ok: false, unavailable: true, error: "OS keyring unavailable" };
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
  if (!isKeyringAvailable({ platform, env, noKeyring })) {
    return { ok: false, notFound: true, unavailable: true, error: "OS keyring unavailable" };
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
