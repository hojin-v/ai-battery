$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$source = (Resolve-Path (Join-Path $PSScriptRoot '..\..\lib\platforms\windows\hud')).ProviderPath
$script:hudScale = 1.0
$script:hudDarkText = $false
$script:hudSurfaceBackColor = [System.Drawing.Color]::Black
$script:dockTuiStatusline = $false
$script:hudOneRowHeight = 26
$script:hudTwoRowHeight = 44
$Mode = "floating"

foreach ($file in @("snapshot.ps1", "rendering.ps1", "controls.ps1")) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source $file), [ref]$tokens, [ref]$errors)
  if ($errors) { throw ($errors | Out-String) }
  foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $statement.Extent.Text }
  }
}
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source "main.ps1"), [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($name in @("New-HudRow", "New-HudLabel", "New-HudIconBox", "New-HudDivider")) {
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  Invoke-Expression $definition.Extent.Text
}

# Exercise the real renderer without moving, hiding or activating the user's HUD.
function Sync-HitFormBounds {}
function Save-HudPositionIfReady {}
function Invalidate-DockedTuiIfChanged($Snapshot) {}
function Update-HudVisibilityForFullscreen { $script:visibilityChecks += 1 }
function Assert-Hud($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }

$font = [System.Drawing.Font]::new("Segoe UI", 9)
$form = [System.Windows.Forms.Form]::new()
$form.ShowInTaskbar = $false
$form.Opacity = 0
$form.Size = [System.Drawing.Size]::new(1000, 100)
Enable-HudDoubleBuffering $form
$panel = [System.Windows.Forms.TableLayoutPanel]::new()
Enable-HudDoubleBuffering $panel
$panel.Dock = [System.Windows.Forms.DockStyle]::Fill
$panel.RowCount = 3
$panel.ColumnCount = 1
$panel.GrowStyle = [System.Windows.Forms.TableLayoutPanelGrowStyle]::FixedSize
for ($i = 0; $i -lt 3; $i += 1) { $panel.RowStyles.Add([System.Windows.Forms.RowStyle]::new([System.Windows.Forms.SizeType]::Percent, 33.3333)) | Out-Null }
$form.Controls.Add($panel)
$script:hudProviderRows = @{}
$index = 0
foreach ($provider in @("codex", "claude", "antigravity")) {
  $row = New-HudRow
  $controls = @((New-HudLabel), (New-HudIconBox), (New-HudDivider), (New-HudLabel), (New-HudDivider), (New-HudLabel), (New-HudLabel))
  foreach ($control in $controls) { $row.Controls.Add($control) }
  $panel.Controls.Add($row, 0, $index)
  $script:hudProviderRows[$provider] = @{ Row = $row; Controls = $controls }
  $index += 1
}
$codexRow = $script:hudProviderRows.codex.Row
$claudeRow = $script:hudProviderRows.claude.Row
$antigravityRow = $script:hudProviderRows.antigravity.Row
$codexPrefixLabel, $codexIconLabel, $codexDivider1, $codexResetLabel, $codexDivider2, $codexWeekLabel, $codexExtraLabel = $script:hudProviderRows.codex.Controls
$claudePrefixLabel, $claudeIconLabel, $claudeDivider1, $claudeResetLabel, $claudeDivider2, $claudeWeekLabel, $claudeExtraLabel = $script:hudProviderRows.claude.Controls
$antigravityHudControls = $script:hudProviderRows.antigravity.Controls
$snapshot = @{ generatedAt = "first"; results = @(
  @{ provider = "codex"; ok = $true; running = $true; percentRemaining = 71; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T09:34:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 7 } },
  @{ provider = "claude"; ok = $true; running = $true; percentRemaining = 36; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T00:05:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 82 } },
  @{ provider = "antigravity"; ok = $true; running = $true; percentRemaining = 98; primary = @{ windowMinutes = 300; resetsAt = "2099-01-01T08:08:00Z" }; secondary = @{ windowMinutes = 10080; remainingPercent = 100 } }
) }

try {
  $form.Show()
  Update-HudFromSnapshot $snapshot
  [System.Windows.Forms.Application]::DoEvents()
  Assert-Hud ($codexPrefixLabel.Text.Trim() -eq "Codex") "Initial snapshot did not render: $($codexPrefixLabel.Text)"
  $images = @{}
  $script:visibilityChanges = 0
  $script:textChanges = 0
  $script:layoutChanges = 0
  $panel.add_Layout({ $script:layoutChanges += 1 })
  foreach ($provider in $script:hudProviderRows.Keys) {
    $entry = $script:hudProviderRows[$provider]
    $images[$provider] = $entry.Controls[1].Image
    $entry.Row.add_VisibleChanged({ $script:visibilityChanges += 1 })
    foreach ($control in $entry.Controls) {
      $control.add_VisibleChanged({ $script:visibilityChanges += 1 })
      $control.add_TextChanged({ $script:textChanges += 1 })
    }
  }
  $bounds = $form.Bounds
  for ($i = 0; $i -lt 30; $i += 1) {
    $snapshot.generatedAt = "refresh-$i"
    Update-HudFromSnapshot $snapshot
    [System.Windows.Forms.Application]::DoEvents()
  }
  Assert-Hud ($script:visibilityChanges -eq 0) "Identical refresh hid or showed controls"
  Assert-Hud ($script:layoutChanges -eq 0) "Identical refresh changed layout"
  Assert-Hud ($script:textChanges -eq 0) "Identical refresh replaced text"
  Assert-Hud ($form.Bounds -eq $bounds) "Identical refresh resized the HUD"
  foreach ($provider in $images.Keys) { Assert-Hud ([object]::ReferenceEquals($images[$provider], $script:hudProviderRows[$provider].Controls[1].Image)) "Identical refresh replaced the $provider bitmap" }

  $snapshot.results[0].percentRemaining = 70
  Update-HudFromSnapshot $snapshot
  Assert-Hud ($codexIconLabel.AccessibleName -eq "70") "Changed usage was not updated"
  Assert-Hud (-not [object]::ReferenceEquals($images.codex, $codexIconLabel.Image)) "Changed usage reused an outdated bitmap"
  foreach ($provider in @("claude", "antigravity")) { Assert-Hud ([object]::ReferenceEquals($images[$provider], $script:hudProviderRows[$provider].Controls[1].Image)) "Changed Codex usage replaced the $provider bitmap" }
  Assert-Hud ($script:visibilityChanges -eq 0) "Usage update hid or showed existing controls"

  $snapshot.results[2].primary.resetsAt = "2099-01-01T03:21:00Z"
  $snapshot.results[2].secondary.remainingPercent = 45
  $snapshot.results[2].running = $false
  Update-HudFromSnapshot $snapshot
  $expected = (ConvertTo-HudTexts $snapshot).Rows[2].Parts
  Assert-Hud ($antigravityHudControls[3].Text -eq $expected.ResetValue) "Reset time was not updated"
  Assert-Hud ($antigravityHudControls[5].Text -eq $expected.WeekValue) "Weekly usage was not updated"
  Assert-Hud (-not [object]::ReferenceEquals($images.antigravity, $antigravityHudControls[1].Image)) "Running-state change was not rendered"

  $reordered = @{ results = @($snapshot.results[2], $snapshot.results[0]) }
  Update-HudFromSnapshot $reordered
  Assert-Hud (-not $claudeRow.Visible) "Hidden provider is still visible"
  Assert-Hud ($panel.GetRow($antigravityRow) -eq 0 -and $panel.GetRow($codexRow) -eq 1) "Provider order did not update"
  Show-HudMessage "AI Battery unavailable"
  Assert-Hud ($panel.GetRow($codexRow) -eq 0) "Error message did not move to the first row"
  Update-HudFromSnapshot $snapshot
  Assert-Hud ($claudeRow.Visible -and $antigravityRow.Visible -and $codexIconLabel.AccessibleName -eq "70") "Snapshot did not recover after an error"
  Assert-Hud ($script:visibilityChecks -ge 35) "Unchanged frames skipped visibility checks"
  @{ refreshes = 30; stable = $true; updated = $true; reordered = $true; recovered = $true } | ConvertTo-Json -Compress
} finally {
  foreach ($entry in $script:hudProviderRows.Values) { if ($entry.Controls[1].Image) { $entry.Controls[1].Image.Dispose() } }
  $form.Dispose()
  $font.Dispose()
}
