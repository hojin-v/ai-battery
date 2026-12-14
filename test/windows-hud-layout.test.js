import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWsl } from "../lib/platforms/runtime.js";

test("Windows HUD divider columns align for every provider, font and DPI", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-alignment.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const report = JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim());
  assert.equal(report.aligned, true);
  assert.equal(report.checked, 9);
  for (const sample of report.observations) {
    for (const position of sample.positions) {
      assert.ok(position.divider1 > position.battery);
      assert.ok(position.divider2 > position.divider1);
      assert.ok(position.week > position.divider2);
    }
  }
});

test("Windows HUD refresh preserves controls and bitmaps while updating changed data", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-refresh.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    refreshes: 30, stable: true, updated: true, reordered: true, recovered: true
  });
});

test("Windows TUI density keeps 5h between full detail and summary at every font and DPI", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-responsive.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    checked: 27, fits: true, primaryOnly: true, exactSteps: true
  });
});

test("Windows HUD supports user scaling, corner resize geometry, Codex icon override, and light/dark backdrop rendering", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let hudDir = fileURLToPath(new URL("../lib/platforms/windows/hud", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", hudDir], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    hudDir = mapped.stdout.trim();
  }
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$source = '${hudDir.replace(/'/g, "''")}'`,
    // Syntax check every Windows HUD PowerShell module
    "foreach ($f in @('main.ps1', 'rendering.ps1', 'controls.ps1', 'snapshot.ps1', 'windowing.ps1', 'native.ps1', 'dock.ps1')) {",
    "  $tokens = $null; $errors = $null",
    "  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source $f), [ref]$tokens, [ref]$errors)",
    "  if ($errors) { throw ($f + ': ' + ($errors | Out-String)) }",
    "}",
    // Import function definitions from snapshot.ps1 and rendering.ps1
    "foreach ($f in @('snapshot.ps1', 'rendering.ps1')) {",
    "  $tokens = $null; $errors = $null",
    "  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source $f), [ref]$tokens, [ref]$errors)",
    "  foreach ($s in $ast.EndBlock.Statements) { if ($s -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text } }",
    "}",
    // Import Get-HudResizeCorner and AiBatteryHudForm compilation from main.ps1
    "$tokens = $null; $errors = $null",
    "$mainAst = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'main.ps1'), [ref]$tokens, [ref]$errors)",
    "$cornerFn = $mainAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-HudResizeCorner' }, $true)",
    "Invoke-Expression $cornerFn.Extent.Text",
    "$formCodeMatch = [regex]::Match($mainAst.Extent.Text, '(?s)\\$hudFormCode = @\"\\r?\\n(.*?)\\r?\\n\"@')",
    "if (-not $formCodeMatch.Success) { throw 'AiBatteryHudForm code not found' }",
    "$refs = @([System.Windows.Forms.Form].Assembly.Location, [System.Windows.Forms.Message].Assembly.Location, [System.Drawing.Point].Assembly.Location, [System.ComponentModel.Component].Assembly.Location) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and @('System.dll','mscorlib.dll') -notcontains ([System.IO.Path]::GetFileName($_)) } | Select-Object -Unique",
    "Add-Type -TypeDefinition $formCodeMatch.Groups[1].Value -ReferencedAssemblies $refs",
    "$testForm = New-Object AiBatteryHudForm",
    "$hasWheelEvent = $null -ne $testForm.GetType().GetEvent('HudCtrlWheel')",
    "$testForm.Dispose()",
    // Verify scaling math & bounds
    "$DockWindowHandle = 0",
    "$script:dockTuiStatusline = $false",
    "$script:hudDpi = 96",
    "$script:hudDpiScale = 1.0",
    "$script:hudDarkText = $false",
    "$script:hudCodexIconMode = ''",
    "$script:hudTransparentSurface = $true",
    "$script:hudContrastBackdrop = $false",
    "$font = [System.Drawing.Font]::new('Segoe UI', 9)",
    "$snapshot = @{ results = @(@{ provider = 'codex'; ok = $true; running = $true; percentRemaining = 78; primary = @{ windowMinutes = 300; resetsAt = '2099-01-01T09:34:00Z' }; secondary = @{ windowMinutes = 10080; remainingPercent = 82 } }, @{ provider = 'claude'; ok = $true; running = $false; percentRemaining = 42; primary = @{ windowMinutes = 300; resetsAt = '2099-01-01T10:00:00Z' }; secondary = @{ windowMinutes = 10080; remainingPercent = 65 } }) }",
    "$texts = ConvertTo-HudTexts $snapshot",
    "$script:hudUserScale = 1.0; $script:hudScale = 1.0",
    "$iconW1 = Measure-HorizontalBrandHudWidth $texts $font",
    "$rail1 = Measure-VerticalRailHudSize $texts",
    "$card1 = Get-HorizontalDetailCardSize $texts",
    "$script:hudUserScale = 1.5; $script:hudScale = 1.5",
    "$iconW15 = Measure-HorizontalBrandHudWidth $texts $font",
    "$rail15 = Measure-VerticalRailHudSize $texts",
    "$card15 = Get-HorizontalDetailCardSize $texts",
    // Verify corner hit-testing
    "$cNW = Get-HudResizeCorner 2 2 160 34",
    "$cSE = Get-HudResizeCorner 158 32 160 34",
    "$cCenter = Get-HudResizeCorner 80 17 160 34",
    // Verify Codex icon color override
    "$script:hudDarkText = $false; $script:hudCodexIconMode = ''",
    "$codexAutoLight = Resolve-HudCodexIconDark",
    "$script:hudDarkText = $true",
    "$codexAutoDark = Resolve-HudCodexIconDark",
    "$script:hudCodexIconMode = 'white'",
    "$codexOverrideWhite = Resolve-HudCodexIconDark",
    "$script:hudDarkText = $false; $script:hudCodexIconMode = 'black'",
    "$codexOverrideBlack = Resolve-HudCodexIconDark",
    // Verify black text + backdrop in icon HUD paints light backdrop behind percentage (no dark box)
    "$script:hudUserScale = 1.0; $script:hudScale = 1.0; $script:hudDarkText = $true; $script:hudContrastBackdrop = $true; $script:hudCodexIconMode = ''",
    "$bmp = [System.Drawing.Bitmap]::new($iconW1, 34)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.Clear([System.Drawing.Color]::FromArgb(254, 254, 254))",
    "Draw-HorizontalBrandHud $g $iconW1 34 $texts $font",
    "$bgSample = $bmp.GetPixel(36, 22)",
    "$g.Dispose(); $bmp.Dispose()",
    // Render vertical rail and detail card in both light and dark modes without error
    "foreach ($dark in @($false, $true)) {",
    "  $script:hudDarkText = $dark",
    "  $rb = [System.Drawing.Bitmap]::new($rail15.Width, $rail15.Height)",
    "  $rg = [System.Drawing.Graphics]::FromImage($rb)",
    "  Draw-VerticalRailHud $rg $rail15.Width $rail15.Height $texts",
    "  $rg.Dispose(); $rb.Dispose()",
    "  $cb = [System.Drawing.Bitmap]::new($card1.Width, $card1.Height)",
    "  $cg = [System.Drawing.Graphics]::FromImage($cb)",
    "  Draw-HorizontalDetailCard $cg $card1.Width $card1.Height $texts",
    "  $cg.Dispose(); $cb.Dispose()",
    "}",
    "$font.Dispose()",
    "@{",
    "  hasWheelEvent = $hasWheelEvent;",
    "  clampLow = (Clamp-HudUserScale 0.1);",
    "  clampHigh = (Clamp-HudUserScale 9.0);",
    "  iconScaled = ($iconW15 -gt $iconW1);",
    "  railScaled = ($rail15.Width -gt $rail1.Width -and $rail15.Height -gt $rail1.Height);",
    "  detailCardUnscaled = ($card15.Width -eq $card1.Width -and $card15.Height -eq $card1.Height);",
    "  corners = @($cNW, $cSE, ($null -eq $cCenter));",
    "  codexOverrides = @($codexAutoLight, $codexAutoDark, $codexOverrideWhite, $codexOverrideBlack);",
    "  lightBackdropBright = ($bgSample.R -gt 200 -and $bgSample.G -gt 200 -and $bgSample.B -gt 200)",
    "} | ConvertTo-Json -Compress"
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    hasWheelEvent: true,
    clampLow: 0.5,
    clampHigh: 3,
    iconScaled: true,
    railScaled: true,
    detailCardUnscaled: true,
    corners: ["nw", "se", true],
    codexOverrides: [false, true, false, true],
    lightBackdropBright: true
  });
});

test("Windows HUD fullscreen detection distinguishes video/game/F11 fullscreen from maximized windows and overlays", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let hudDir = fileURLToPath(new URL("../lib/platforms/windows/hud", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", hudDir], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    hudDir = mapped.stdout.trim();
  }
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$source = '${hudDir.replace(/'/g, "''")}'`,
    ". (Join-Path $source 'native.ps1')",
    "$tokens = $null; $errors = $null",
    "$winAst = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'windowing.ps1'), [ref]$tokens, [ref]$errors)",
    "if ($errors) { throw ($errors | Out-String) }",
    "foreach ($s in $winAst.EndBlock.Statements) { if ($s -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text } }",
    "$mon = [PSCustomObject]@{ Left = 0; Top = 0; Right = 2560; Bottom = 1440; Width = 2560; Height = 1440 }",
    "$workWithTaskbar = [PSCustomObject]@{ Left = 0; Top = 0; Right = 2560; Bottom = 1392; Width = 2560; Height = 1392 }",
    "$workAutoHide = [PSCustomObject]@{ Left = 0; Top = 0; Right = 2560; Bottom = 1438; Width = 2560; Height = 1438 }",
    "$fullscreenRect = [PSCustomObject]@{ Left = 0; Top = 0; Right = 2560; Bottom = 1440; Width = 2560; Height = 1440 }",
    "$maximizedWithTaskbarRect = [PSCustomObject]@{ Left = 0; Top = 0; Right = 2560; Bottom = 1392; Width = 2560; Height = 1392 }",
    "$framedStyle = [AiBatteryNative]::WS_CAPTION -bor [AiBatteryNative]::WS_THICKFRAME",
    "$borderlessStyle = 0",
    // Verify SHQueryUserNotificationState P/Invoke succeeds
    "$quns = Get-UserNotificationState",
    // Verify real hidden-state behavior hides form, hitForm, and detailPopupForm together
    "$form = New-Object System.Windows.Forms.Form; $form.ShowInTaskbar = $false; $form.FormBorderStyle = 'None'; $form.StartPosition = 'Manual'; $form.Bounds = [System.Drawing.Rectangle]::new(100, 100, 120, 34)",
    "$hitForm = New-Object System.Windows.Forms.Form; $hitForm.ShowInTaskbar = $false; $hitForm.FormBorderStyle = 'None'; $hitForm.StartPosition = 'Manual'; $hitForm.Bounds = [System.Drawing.Rectangle]::new(100, 100, 120, 34)",
    "$script:detailPopupForm = New-Object System.Windows.Forms.Form; $script:detailPopupForm.ShowInTaskbar = $false; $script:detailPopupForm.FormBorderStyle = 'None'; $script:detailPopupForm.StartPosition = 'Manual'; $script:detailPopupForm.Bounds = [System.Drawing.Rectangle]::new(100, 140, 200, 100)",
    "function Hide-HudMenu { }",
    "function Hide-HorizontalDetailPopup { if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible) { $script:detailPopupForm.Hide() } }",
    "function Show-HitForm { if ($hitForm -and -not $hitForm.IsDisposed -and -not $script:hudHiddenForFullscreen -and -not $script:hudHiddenForDock) { $hitForm.Show() } }",
    "function Sync-HitFormBounds { }",
    "$script:hudHiddenForFullscreen = $false",
    "$script:hudHiddenForDock = $false",
    "$form.Show(); $hitForm.Show(); $script:detailPopupForm.Show()",
    "$detailRecognized = Test-HudWindowHandle $script:detailPopupForm.Handle",
    "Set-HudHiddenForFullscreen $true",
    "$hiddenAll = (-not $form.Visible) -and (-not $hitForm.Visible) -and (-not $script:detailPopupForm.Visible)",
    "Set-HudHiddenForFullscreen $false",
    "$restoredMain = $form.Visible -and $hitForm.Visible -and (-not $script:detailPopupForm.Visible)",
    "$script:detailPopupForm.Dispose(); $hitForm.Dispose(); $form.Dispose()",
    "@{",
    "  qunsValid = ($quns -ge 1 -and $quns -le 7);",
    "  coversFullscreen = (Test-RectCoversMonitor $fullscreenRect $mon);",
    "  maximizedWithTaskbarNotCovers = (-not (Test-RectCoversMonitor $maximizedWithTaskbarRect $mon));",
    "  maximizedOverAutoHideExcluded = (Test-WindowIsStandardMaximizedOverAutoHideTaskbar $true $framedStyle $mon $workAutoHide);",
    "  borderlessFullscreenNotExcluded = (-not (Test-WindowIsStandardMaximizedOverAutoHideTaskbar $false $borderlessStyle $mon $workAutoHide));",
    "  borderlessZoomedNotExcluded = (-not (Test-WindowIsStandardMaximizedOverAutoHideTaskbar $true $borderlessStyle $mon $workAutoHide));",
    "  framedOverVisibleTaskbarNotExcluded = (-not (Test-WindowIsStandardMaximizedOverAutoHideTaskbar $true $framedStyle $mon $workWithTaskbar));",
    "  transparentDoesNotBlock = (-not (Test-WindowBlocksLowerFullscreen ([AiBatteryNative]::WS_EX_TRANSPARENT) $false));",
    "  toolWindowDoesNotBlock = (-not (Test-WindowBlocksLowerFullscreen ([AiBatteryNative]::WS_EX_TOOLWINDOW) $false));",
    "  noActivateDoesNotBlock = (-not (Test-WindowBlocksLowerFullscreen ([AiBatteryNative]::WS_EX_NOACTIVATE) $false));",
    "  backgroundTopMostDoesNotBlock = (-not (Test-WindowBlocksLowerFullscreen ([AiBatteryNative]::WS_EX_TOPMOST) $false));",
    "  foregroundNormalBlocks = (Test-WindowBlocksLowerFullscreen 0 $true);",
    "  backgroundNormalBlocks = (Test-WindowBlocksLowerFullscreen 0 $false);",
    "  detailRecognized = $detailRecognized;",
    "  hiddenAll = $hiddenAll;",
    "  restoredMain = $restoredMain",
    "} | ConvertTo-Json -Compress"
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    qunsValid: true,
    coversFullscreen: true,
    maximizedWithTaskbarNotCovers: true,
    maximizedOverAutoHideExcluded: true,
    borderlessFullscreenNotExcluded: true,
    borderlessZoomedNotExcluded: true,
    framedOverVisibleTaskbarNotExcluded: true,
    transparentDoesNotBlock: true,
    toolWindowDoesNotBlock: true,
    noActivateDoesNotBlock: true,
    backgroundTopMostDoesNotBlock: true,
    foregroundNormalBlocks: true,
    backgroundNormalBlocks: true,
    detailRecognized: true,
    hiddenAll: true,
    restoredMain: true
  });
});
