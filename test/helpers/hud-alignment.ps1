$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$source = (Resolve-Path (Join-Path $PSScriptRoot '..\..\lib\platforms\windows\hud')).ProviderPath
$DockWindowHandle = 0
$Text = "light"
$Transparent = "off"
$Backdrop = "off"
$script:hudDarkText = $false
$script:hudSurfaceBackColor = [System.Drawing.Color]::Black

# Import function definitions only; the production files also start UI timers.
foreach ($file in @("snapshot.ps1", "rendering.ps1", "controls.ps1")) {
  $errors = $null
  $fileTokens = $null
  $fileAst = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source $file), [ref]$fileTokens, [ref]$errors)
  if ($errors) { throw ($errors | Out-String) }
  foreach ($statement in $fileAst.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $statement.Extent.Text }
  }
}

# Load the real control constructors without starting another desktop HUD.
$parseErrors = $null
$tokens = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source "main.ps1"), [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
foreach ($name in @("New-HudRow", "New-HudLabel", "New-HudIconBox", "New-HudDivider")) {
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  Invoke-Expression $definition.Extent.Text
}

$observations = @()
foreach ($fontName in @("Segoe UI", "Consolas", "Cascadia Mono")) {
  $font = [System.Drawing.Font]::new($fontName, 12)
  try {
    foreach ($scale in @(1.0, 1.5, 2.0)) {
      $script:hudScale = $scale
      $snapshot = @{ results = @(
        @{ provider = "codex"; ok = $true; running = $true; percentRemaining = 71; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T09:34:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 7 } },
        @{ provider = "claude"; ok = $true; running = $true; percentRemaining = 36; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T00:05:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 82 } },
        @{ provider = "antigravity"; ok = $true; running = $true; percentRemaining = 98; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T08:08:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 100 } }
      ) }
      $texts = ConvertTo-HudTexts $snapshot
      $prefixWidth = Get-SharedHudColumnWidth @($texts.Rows | ForEach-Object { $_.Parts.Prefix }) 48
      $resetWidth = Get-SharedHudColumnWidth @($texts.Rows | ForEach-Object { $_.Parts.ResetValue })
      $weekWidth = Get-SharedHudColumnWidth @($texts.Rows | ForEach-Object { $_.Parts.WeekValue })
      $positions = @()
      foreach ($row in $texts.Rows) {
        $panel = New-HudRow
        $panel.Width = 2000
        $panel.Height = 60
        $c = @((New-HudLabel), (New-HudIconBox), (New-HudDivider), (New-HudLabel), (New-HudDivider), (New-HudLabel), (New-HudLabel))
        # Reproduce the formerly different initial widths for the new provider.
        if ($row.Provider -ne "antigravity") { $c[1].Width = Scale-HudValue 42 }
        try {
          foreach ($control in $c) { $panel.Controls.Add($control) | Out-Null }
          Set-HudParts $row.Parts ($c[0]) ($c[1]) ($c[2]) ($c[3]) ($c[4]) ($c[5]) ($c[6]) $resetWidth $weekWidth $prefixWidth
          $panel.PerformLayout()
          $positions += [PSCustomObject]@{ name = $row.Name; battery = $c[1].Left; divider1 = $c[2].Left; divider2 = $c[4].Left; week = $c[5].Left }
        } finally {
          if ($c[1].Image) { $c[1].Image.Dispose() }
          $panel.Dispose()
        }
      }
      foreach ($column in @("battery", "divider1", "divider2", "week")) {
        if (@($positions | ForEach-Object { $_.$column } | Select-Object -Unique).Count -ne 1) {
          throw "$fontName scale=$scale $column is misaligned: $($positions | ConvertTo-Json -Compress)"
        }
      }
      $observations += @{ font = $font.Name; scale = $scale; positions = $positions }
    }
  } finally { $font.Dispose() }
}
@{ checked = $observations.Count; aligned = $true; observations = $observations } | ConvertTo-Json -Depth 6 -Compress
