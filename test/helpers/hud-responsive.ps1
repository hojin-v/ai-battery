$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$source = (Resolve-Path (Join-Path $PSScriptRoot '..\..\lib\platforms\windows\hud')).ProviderPath
$tokens = $null
$errors = $null
foreach ($file in @("snapshot.ps1", "rendering.ps1")) {
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source $file), [ref]$tokens, [ref]$errors)
  if ($errors) { throw ($errors | Out-String) }
  foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $statement.Extent.Text }
  }
}
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source "main.ps1"), [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($name in @("Get-TuiTextWidth", "Get-TuiProviderDisplayValues", "Get-TuiProviderDisplayWidth", "Get-DockedTuiResponsiveLayout")) {
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  Invoke-Expression $definition.Extent.Text
}
$results = @("codex", "claude", "antigravity") | ForEach-Object {
  @{ provider = $_; ok = $true; running = $true; percentRemaining = 75;
     primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T09:34:00Z" };
     secondary = @{ windowMinutes = 10080; remainingPercent = 82 } }
}
$results[0].secondary.remainingPercent = 7
$results[0].secondary.resetsAt = "2099-01-04T09:00:00Z"
$checked = 0
foreach ($fontName in @("Segoe UI", "Consolas", "Cascadia Mono")) {
  foreach ($scale in @(1.0, 1.5, 2.0)) {
    $script:hudScale = $scale
    $font = [System.Drawing.Font]::new($fontName, [single](12 * $scale), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    try {
      foreach ($count in @(1, 2, 3)) {
        $rows = @($results | Select-Object -First $count)
        # Use real GDI text measurements and check both sides of every boundary.
        Get-DockedTuiResponsiveLayout $rows $font 10000 | Out-Null
        $thresholds = @($script:dockTuiResponsiveThresholds.Split(",") | ForEach-Object { [int]$_ })
        $widths = @($thresholds | ForEach-Object { $_ + 1; $_; $_ - 1 } | Sort-Object -Descending -Unique)
        $seen = @()
        foreach ($width in $widths) {
          $layout = Get-DockedTuiResponsiveLayout $rows $font $width
          if ($seen.Count -eq 0 -or $seen[-1] -ne $layout.Name) { $seen += $layout.Name }
          if ($layout.BarWidth -notin @(4, 5, 10)) { throw "Inexact bar width: $($layout.BarWidth)" }
          $required = [math]::Max(0, $count - 1) * (Get-TuiTextWidth "  $([char]0x2503)  " $font)
          foreach ($row in $rows) {
            $name = Get-ProviderLabel $row.provider
            $values = Get-TuiProviderDisplayValues $row $name $layout.BarWidth $layout.ShowWindows ([bool]$layout.PrimaryOnly)
            $required += Get-TuiProviderDisplayWidth $row $name $font $layout.BarWidth $layout.ShowWindows ([bool]$layout.PrimaryOnly)
            if ($values.Percent -ne " 75%") { throw "Numeric usage was changed" }
            if ($layout.Name -eq "primary-half" -and (-not $values.Primary.StartsWith("5h  ") -or $values.Secondary)) { throw "5h-only stage lost reset time or retained weekly detail" }
          }
          if ($width -ge $thresholds[-1] -and $required -gt $width) { throw "Layout overflows for $fontName scale=$scale providers=$count width=$width" }
        }
        if (($seen -join ",") -ne "full,metrics-half,primary-half,summary-full,summary-half,summary-min") { throw "Unreachable stage for $fontName scale=$scale providers=$count`: $($seen -join ',')" }
        $checked += 1
      }
    } finally { $font.Dispose() }
  }
}
@{ checked = $checked; fits = $true; primaryOnly = $true; exactSteps = $true } | ConvertTo-Json -Compress
