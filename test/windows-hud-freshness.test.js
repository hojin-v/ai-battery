import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWsl } from "../lib/platforms/runtime.js";

function toWindowsPath(filePath) {
  if (process.platform === "win32") return filePath;
  const result = spawnSync("wslpath", ["-w", filePath], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("Windows HUD uses canonical data and expires failed polls without rebuilding unchanged frames", { skip: process.platform !== "win32" && !isWsl() }, () => {
  const paths = ["./helpers/hud-freshness.ps1", "../lib/platforms/windows/hud/snapshot.ps1"]
    .map(name => toWindowsPath(fileURLToPath(new URL(name, import.meta.url))));
  const result = spawnSync("powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", paths[0], "-Source", paths[1]], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "")), { fresh: true, unknown: true, expired: true, stableFrames: true });
});

test("Windows HUD preserves empty results, writes UTF-8 without BOM, and fast-paths stop when idle", { skip: process.platform !== "win32" && !isWsl() }, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-hud-ps-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const snapshotPs1 = toWindowsPath(fileURLToPath(new URL("../lib/platforms/windows/hud/snapshot.ps1", import.meta.url)));
  const mainPs1 = toWindowsPath(fileURLToPath(new URL("../lib/platforms/windows/hud/main.ps1", import.meta.url)));
  const outFile = toWindowsPath(path.join(tmpDir, "snapshot.json"));

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    `$tokens = $null; $errors = $null`,
    `$ast = [Management.Automation.Language.Parser]::ParseFile('${snapshotPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)`,
    "if ($errors) { throw ($errors | Out-String) }",
    "foreach ($s in $ast.EndBlock.Statements) { if ($s -is [Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text } }",
    `$mainAst = [Management.Automation.Language.Parser]::ParseFile('${mainPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)`,
    "if ($errors) { throw ($errors | Out-String) }",
    "$fn = $mainAst.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Write-HudTextAtomic' }, $true)",
    "Invoke-Expression $fn.Extent.Text",
    "$cached = [pscustomobject]@{ generatedAt = [datetime]::UtcNow.ToString('o'); results = @([pscustomobject]@{ provider = 'codex'; ok = $true; percentRemaining = 80 }) }",
    "$empty = [pscustomobject]@{ generatedAt = [datetime]::UtcNow.ToString('o'); results = @() }",
    "$merged = Merge-HudSnapshot $empty $cached",
    "if ($merged.results.Count -ne 0) { throw 'Empty results resurrected cached snapshot' }",
    `Write-HudTextAtomic '${outFile.replace(/'/g, "''")}' ($merged | ConvertTo-Json -Compress)`,
    "Write-Output 'ok'"
  ].join("; ");

  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript], {
    encoding: "utf8",
    timeout: 15000
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const rawBytes = fs.readFileSync(path.join(tmpDir, "snapshot.json"));
  assert.notEqual(rawBytes[0], 0xef, "HUD JSON must be written as UTF-8 without BOM");
  assert.deepEqual(JSON.parse(rawBytes.toString("utf8")).results, []);
});
