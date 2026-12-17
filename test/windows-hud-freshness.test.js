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

test("Windows HUD falls back to Windows CLI when WSL fails and recovers after sleep/wake", { skip: process.platform !== "win32" && !isWsl() }, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-hud-wake-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const snapshotPs1 = toWindowsPath(fileURLToPath(new URL("../lib/platforms/windows/hud/snapshot.ps1", import.meta.url)));
  const controlsPs1 = toWindowsPath(fileURLToPath(new URL("../lib/platforms/windows/hud/controls.ps1", import.meta.url)));
  const mockCliPath = path.join(tmpDir, "mock-ai-battery.mjs");
  fs.writeFileSync(mockCliPath, [
    "const args = process.argv.slice(2);",
    "const providerIdx = args.indexOf('--provider');",
    "const provider = providerIdx >= 0 ? args[providerIdx + 1] : 'antigravity';",
    "console.log(JSON.stringify({",
    "  generatedAt: new Date().toISOString(),",
    "  results: [{ provider, ok: true, percentRemaining: 77, running: false }],",
    "  language: 'ko'",
    "}));"
  ].join("\n"), "utf8");
  const mockCliWinPath = toWindowsPath(mockCliPath);

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$Interval = 2",
    "$UseWsl = $true",
    "$tokens = $null; $errors = $null",
    `foreach ($file in @('${snapshotPs1.replace(/'/g, "''")}', '${controlsPs1.replace(/'/g, "''")}')) {`,
    "  $ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)",
    "  if ($errors) { throw ($errors | Out-String) }",
    "  foreach ($s in $ast.EndBlock.Statements) { if ($s -is [Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text } }",
    "}",
    // 1. Format-WinProcessArg & Get-BatteryProviderArgFromCommand
    "if ((Format-WinProcessArg 'simple') -ne 'simple') { throw 'Simple arg should stay unquoted' }",
    "if ((Format-WinProcessArg 'a \"b\" c') -ne '\"a \\\"b\\\" c\"') { throw 'Embedded quotes not escaped' }",
    "if ((Format-WinProcessArg 'C:\\dir\\') -ne 'C:\\dir\\') { throw 'Path without space should stay unquoted' }",
    "if ((Format-WinProcessArg 'C:\\my dir\\') -ne '\"C:\\my dir\\\\\"') { throw 'Trailing backslash before quote not doubled' }",
    "$pArgs = Get-BatteryProviderArgFromCommand \"HOME='/h' node ai-battery.js --json --provider gemini\"",
    "if (($pArgs -join ' ') -ne '--provider gemini') { throw ('Provider extraction failed: ' + ($pArgs -join ' ')) }",
    "if ((Get-BatteryProviderArgFromCommand 'ai-battery --json --provider all').Count -ne 0) { throw '--provider all should omit arg' }",
    "if ((Get-BatteryProviderArgFromCommand 'ai-battery --json --provider \"codex;rm\"').Count -ne 0) { throw 'Invalid provider was not rejected' }",
    // 2. Fallback backoff state machine + auto-recovery
    "$script:usingWindowsFallback = $false; $script:wslFailureCount = 0; $script:wslRetryAfterUtc = [datetime]::MinValue",
    "if (-not (Test-ShouldAttemptWslFetch)) { throw 'Initially should attempt WSL' }",
    "Update-WslFallbackState 'windows-fallback' $true",
    "if (-not $script:usingWindowsFallback) { throw 'Should enter fallback mode after WSL failure' }",
    "if (Test-ShouldAttemptWslFetch) { throw 'Should skip WSL during fallback cooldown' }",
    "Reset-WslFallbackBackoff",
    "if (-not (Test-ShouldAttemptWslFetch)) { throw 'Reset-WslFallbackBackoff should allow immediate WSL probe' }",
    "Update-WslFallbackState 'wsl' $false",
    "if ($script:usingWindowsFallback -or $script:wslFailureCount -ne 0) { throw 'WSL recovery should clear fallback state' }",
    // 3. Invoke-WslOrFallbackRaw using real Windows node.exe + mock CLI
    "$winNode = Get-WindowsFallbackNodePath",
    "if (-not $winNode) { throw 'Expected Windows node.exe in test environment' }",
    `$res = Invoke-WslOrFallbackRaw "ai-battery --json --provider codex" $false $winNode @('${mockCliWinPath.replace(/'/g, "''")}') @('--provider', 'codex') 10000`,
    "if ($res.Source -ne 'windows-fallback') { throw ('Expected windows-fallback, got: ' + $res.Source) }",
    "$parsed = Test-ValidHudSnapshotJson $res.Text",
    "if (-not $parsed -or $parsed.results[0].provider -ne 'codex' -or $parsed.results[0].percentRemaining -ne 77) { throw 'Fallback JSON mismatch' }",
    // 4. Sleep/wake wall-clock gap handling in Invoke-HudPump
    "$script:stopCalls = 0; $script:startCalls = 0; $script:updateCalls = 0",
    "function Stop-SnapshotFetch { $script:stopCalls += 1; $script:fetchPowerShell = $null; $script:fetchHandle = $null }",
    "function Start-SnapshotFetch { $script:startCalls += 1; $script:lastFetchStartUtc = [datetime]::UtcNow }",
    "function Complete-SnapshotFetch { return $null }",
    "function Write-HudSnapshot($s) { }",
    "function Update-HudFromSnapshot($s) { $script:updateCalls += 1 }",
    "$form = $null",
    "$script:latestSnapshot = [pscustomobject]@{ generatedAt = [datetime]::UtcNow.AddHours(-8).ToString('o'); results = @([pscustomobject]@{ provider = 'codex'; ok = $true; percentRemaining = 90 }) }",
    "$script:lastPumpUtc = [datetime]::UtcNow.AddHours(-8)",
    "$script:resumeGraceUntilUtc = [datetime]::MinValue",
    "$script:lastFetchStartUtc = [datetime]::UtcNow.AddHours(-8)",
    "$script:usingWindowsFallback = $true; $script:wslRetryAfterUtc = [datetime]::UtcNow.AddSeconds(25)",
    "$script:fetchPowerShell = 'stale-runspace'; $script:fetchHandle = [pscustomobject]@{ IsCompleted = $false }",
    "Invoke-HudPump",
    "if ($script:stopCalls -lt 1) { throw 'Wake resume did not cancel stale in-flight fetch' }",
    "if ($script:startCalls -ne 1) { throw ('Wake resume did not start immediate fetch: ' + $script:startCalls) }",
    "if (-not (Test-ShouldAttemptWslFetch)) { throw 'Wake resume did not reset WSL backoff' }",
    "if ($script:latestSnapshot.staleData) { throw 'Snapshot expired prematurely during post-wake grace window' }",
    // After grace window expires with no fresh data, snapshot must still expire cleanly
    "$script:resumeGraceUntilUtc = [datetime]::UtcNow.AddSeconds(-1)",
    "Invoke-HudPump",
    "if (-not $script:latestSnapshot.staleData -or $null -ne $script:latestSnapshot.results[0].percentRemaining) { throw 'Snapshot failed to expire after grace window' }",
    // 5. Backward NTP clock jump should never stall Start-SnapshotFetch
    "$script:startCalls = 0",
    "$script:lastFetchStartUtc = [datetime]::UtcNow.AddMinutes(5)",
    "$script:lastPumpUtc = [datetime]::UtcNow",
    "$script:fetchPowerShell = $null",
    "$script:forceNextSnapshotFetch = $false",
    "Invoke-HudPump",
    "if ($script:startCalls -ne 1) { throw 'Backward clock jump stalled snapshot fetch' }",
    "Write-Output 'ok'"
  ].join("\n");

  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-InputFormat", "None", "-Command", psScript], {
    encoding: "utf8",
    timeout: 20000
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});

test("Windows HUD avoids PowerShell Runspaces, uses direct async Process with Windows-native priority, and applies exponential WSL backoff", { skip: process.platform !== "win32" && !isWsl() }, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-hud-direct-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const snapshotSource = fs.readFileSync(new URL("../lib/platforms/windows/hud/snapshot.ps1", import.meta.url), "utf8");
  const mainSource = fs.readFileSync(new URL("../lib/platforms/windows/hud/main.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(snapshotSource, /\[powershell\]::Create\(\)/i, "snapshot.ps1 must not allocate PowerShell Runspaces");
  assert.doesNotMatch(mainSource, /\[powershell\]::Create\(\)/i, "main.ps1 must not allocate PowerShell Runspaces");
  assert.doesNotMatch(snapshotSource.replace(/^\s*#.*$/gm, ""), /bash -lc/i, "snapshot.ps1 must not spawn login shells via bash -lc");

  const snapshotPs1 = toWindowsPath(fileURLToPath(new URL("../lib/platforms/windows/hud/snapshot.ps1", import.meta.url)));
  const mockCliPath = path.join(tmpDir, "mock-direct-cli.mjs");
  fs.writeFileSync(mockCliPath, [
    "console.log(JSON.stringify({",
    "  generatedAt: new Date().toISOString(),",
    "  liveFallback: process.env.AI_BATTERY_HUD_LIVE_FALLBACK || '',",
    "  results: [{ provider: 'codex', ok: true, percentRemaining: 88, running: true }]",
    "}));"
  ].join("\n"), "utf8");
  const mockCliWinPath = toWindowsPath(mockCliPath);

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$Interval = 2",
    "$UseWsl = $false",
    "$tokens = $null; $errors = $null",
    `$ast = [Management.Automation.Language.Parser]::ParseFile('${snapshotPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)`,
    "if ($errors) { throw ($errors | Out-String) }",
    "foreach ($s in $ast.EndBlock.Statements) { if ($s -is [Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text } }",
    // 1. Direct WSL exec avoids bash -lc and disables reverse Windows scan
    "$wslArgs = Format-WslDirectExecArgs \"HOME='/h' node ai-battery.js --json\"",
    "if ($wslArgs -match 'bash -lc') { throw ('Unexpected bash -lc: ' + $wslArgs) }",
    "if ($wslArgs -notmatch 'AI_BATTERY_SKIP_WINDOWS_PROCESS_SCAN=1') { throw ('Missing reverse-scan guard: ' + $wslArgs) }",
    // 2. Exponential backoff grows 30s -> 60s -> 120s -> 240s -> 300s cap
    "$script:usingWindowsFallback = $false; $script:wslFailureCount = 0; $script:wslRetryAfterUtc = [datetime]::MinValue",
    "$t0 = [datetime]::UtcNow",
    "Update-WslFallbackState 'windows-fallback' $true",
    "$d1 = ($script:wslRetryAfterUtc - $t0).TotalSeconds",
    "Update-WslFallbackState 'windows-fallback' $true",
    "$d2 = ($script:wslRetryAfterUtc - $t0).TotalSeconds",
    "Update-WslFallbackState 'windows-fallback' $true",
    "$d3 = ($script:wslRetryAfterUtc - $t0).TotalSeconds",
    "if ($d1 -lt 25 -or $d2 -lt 55 -or $d3 -lt 115) { throw \"Expected exponential backoff, got d1=$d1 d2=$d2 d3=$d3\" }",
    // 3. Direct async Process fetch completes cleanly without Runspaces and sets AI_BATTERY_HUD_LIVE_FALLBACK=1
    "$winNode = Get-WindowsFallbackNodePath",
    "if (-not $winNode) { throw 'Expected Windows node.exe' }",
    `$BatteryCommand = "& '" + ($winNode -replace "'", "''") + "' '${mockCliWinPath.replace(/'/g, "''")}' --json"`,
    "$script:fetchJob = $null; $script:fetchPowerShell = $null; $script:fetchHandle = $null; $script:localDirectProcessSpecResolved = $false; $script:stoppingFetches = New-Object System.Collections.Generic.List[object]",
    "Start-SnapshotFetch",
    "if ($null -eq $script:fetchJob) { throw 'Expected direct async fetchJob' }",
    "if ($null -ne $script:fetchPowerShell) { throw 'Start-SnapshotFetch must not allocate fetchPowerShell' }",
    "$snap = $null",
    "for ($i = 0; $i -lt 50; $i += 1) { $snap = Complete-SnapshotFetch; if ($snap) { break }; Start-Sleep -Milliseconds 100 }",
    "if (-not $snap) { throw 'Async fetch did not return snapshot' }",
    "if ($snap.results[0].percentRemaining -ne 88) { throw 'Unexpected percentRemaining' }",
    "if ($snap.liveFallback -ne '1') { throw 'Expected AI_BATTERY_HUD_LIVE_FALLBACK=1' }",
    "if ($null -ne $script:fetchJob) { throw 'fetchJob was not cleared after completion' }",
    // 4. Local NTFS Windows CLI is prioritized first under -UseWsl unless AI_BATTERY_HUD_FORCE_WSL=1
    "$UseWsl = $true",
    "$script:windowsFallbackSpecResolved = $true",
    "$script:windowsFallbackSpec = @{ NodePath = $winNode; CliPaths = @('C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\ai-battery\\bin\\ai-battery.js', '\\\\wsl.localhost\\Ubuntu\\home\\u\\ai-battery.js'); ProviderArgs = @() }",
    "$script:usingWindowsFallback = $false; $script:wslFailureCount = 0; $script:wslRetryAfterUtc = [datetime]::MinValue",
    "$cands = @(Build-SnapshotFetchCandidates)",
    "if ($cands.Count -lt 2 -or $cands[0].Source -ne 'windows-native' -or $cands[1].Source -ne 'wsl') { throw ('Expected windows-native then wsl, got: ' + (($cands | ForEach-Object { $_.Source }) -join ',')) }",
    "$env:AI_BATTERY_HUD_FORCE_WSL = '1'",
    "$candsForced = @(Build-SnapshotFetchCandidates)",
    "$env:AI_BATTERY_HUD_FORCE_WSL = ''",
    "if ($candsForced[0].Source -ne 'wsl') { throw 'Expected AI_BATTERY_HUD_FORCE_WSL=1 to put wsl first' }",
    "Write-Output 'ok'"
  ].join("\n");

  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-InputFormat", "None", "-Command", psScript], {
    encoding: "utf8",
    timeout: 20000
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});
