import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWsl } from "../lib/platforms/runtime.js";

test("Windows Gemini hook repairs quoting and runs from paths with spaces and Unicode", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("../scripts/helpers/windows-statusline.mjs", import.meta.url));
  let command = process.execPath;
  let args = [helper];
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
    const source = path.win32.dirname(path.win32.dirname(path.win32.dirname(helper)));
    const quote = value => `'${value.replace(/'/g, "''")}'`;
    command = "powershell.exe";
    // Some Windows Node releases crash when launching an ESM entrypoint on a
    // WSL UNC share. Copy only the harness to the native temp directory.
    const script = `$ErrorActionPreference='Stop'; $probe=Join-Path $env:TEMP ('ai-battery-statusline-'+[Guid]::NewGuid().ToString()+'.mjs'); Copy-Item -LiteralPath ${quote(helper)} -Destination $probe; Push-Location $env:TEMP; try { & node.exe $probe ${quote(source)}; $probeExit=$LASTEXITCODE } finally { Pop-Location; Remove-Item -LiteralPath $probe -Force }; exit $probeExit`;
    args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script];
  }
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    repaired: true, executions: 4, unicodePath: true, stdin: true, modePreserved: true, restored: true
  });
});
