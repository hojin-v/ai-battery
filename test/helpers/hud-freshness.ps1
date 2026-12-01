param([string]$Source)
$ErrorActionPreference = "Stop"
$Interval = 2
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($Source, [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
    Invoke-Expression $statement.Extent.Text
  }
}
$cached = [pscustomobject]@{ generatedAt = [datetime]::UtcNow.AddMinutes(-1).ToString("o"); results = @(
  [pscustomobject]@{ provider = "codex"; ok = $true; running = $true; percentRemaining = 80; primary = $null; secondary = @{ remainingPercent = 70 } }
) }
$fresh = [pscustomobject]@{ generatedAt = [datetime]::UtcNow.ToString("o"); results = @(
  [pscustomobject]@{ provider = "codex"; ok = $true; running = $true; percentRemaining = 25; primary = $null; secondary = $null }
) }
$merged = Merge-HudSnapshot $fresh $cached
if ($merged.results[0].percentRemaining -ne 25 -or $null -ne $merged.results[0].secondary) { throw "HUD mixed stale usage into a fresh snapshot" }
$unknown = [pscustomobject]@{ generatedAt = $fresh.generatedAt; results = @(
  [pscustomobject]@{ provider = "codex"; ok = $false; running = $true; percentRemaining = $null }
) }
if ($null -ne (Merge-HudSnapshot $unknown $cached).results[0].percentRemaining) { throw "HUD replaced unknown usage with an old number" }
if (-not [object]::ReferenceEquals((Get-CurrentHudSnapshot $fresh), $fresh)) { throw "Fresh snapshots should not be cloned" }
$expired = Get-CurrentHudSnapshot $cached
if (-not $expired.staleData -or $null -ne $expired.results[0].percentRemaining -or $null -ne $expired.results[0].secondary) { throw "Expired HUD fallback still displayed quota" }
if ($cached.results[0].percentRemaining -ne 80) { throw "Fallback mutated the original observation" }
if (-not [object]::ReferenceEquals((Get-CurrentHudSnapshot $expired), $expired)) { throw "Expired frames should not be recreated on every refresh" }
@{ fresh = $true; unknown = $true; expired = $true; stableFrames = $true } | ConvertTo-Json -Compress
