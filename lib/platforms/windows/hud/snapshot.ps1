function Format-WinProcessArg([string]$Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Invoke-ProcessTextWithTimeout([string]$FilePath, [string]$Arguments, [int]$TimeoutMs = 15000) {
  $proc = $null
  try {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $proc = [System.Diagnostics.Process]::Start($psi)
    if (-not $proc) {
      return @{ Ok = $false; ExitCode = -1; Stdout = ""; Stderr = ""; TimedOut = $false }
    }
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $exited = $proc.WaitForExit($TimeoutMs)
    if (-not $exited) {
      try { $proc.Kill() } catch { }
      return @{ Ok = $false; ExitCode = -1; Stdout = ""; Stderr = ""; TimedOut = $true }
    }
    $stdout = if ($stdoutTask.Wait(2000)) { $stdoutTask.Result } else { "" }
    $stderr = if ($stderrTask.Wait(2000)) { $stderrTask.Result } else { "" }
    return @{ Ok = ($proc.ExitCode -eq 0); ExitCode = $proc.ExitCode; Stdout = $stdout; Stderr = $stderr; TimedOut = $false }
  } catch {
    return @{ Ok = $false; ExitCode = -1; Stdout = ""; Stderr = [string]$_.Exception.Message; TimedOut = $false }
  } finally {
    if ($proc) { try { $proc.Dispose() } catch { } }
  }
}

function Test-ValidHudSnapshotJson([string]$Text) {
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  try {
    $parsed = $Text | ConvertFrom-Json
    if ($null -ne $parsed -and $null -ne $parsed.results) { return $parsed }
  } catch { }
  return $null
}

function Get-BatteryProviderArgFromCommand([string]$Command) {
  if ([string]::IsNullOrWhiteSpace($Command)) { return @() }
  $match = [regex]::Match($Command, "(?:^|\s)(?:--provider|-p)(?:=|\s+)(?:'([^']+)'|`"([^`"]+)`"|([^\s'`"]+))(?=\s|$)")
  if (-not $match.Success) { return @() }
  $rawVal = if ($match.Groups[1].Success) { $match.Groups[1].Value } elseif ($match.Groups[2].Success) { $match.Groups[2].Value } else { $match.Groups[3].Value }
  $val = $rawVal.Trim().ToLowerInvariant()
  if (@("codex", "claude", "antigravity", "gemini", "agy", "all") -contains $val) {
    if ($val -eq "all") { return @() }
    return @("--provider", $val)
  }
  return @()
}

function Get-WindowsFallbackNodePath {
  try {
    $cmd = Get-Command "node.exe" -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
      return [string]$cmd.Source
    }
  } catch { }
  if ($env:LOCALAPPDATA) {
    try {
      $runtimesDir = Join-Path $env:LOCALAPPDATA "ai-battery\runtimes"
      if (Test-Path -LiteralPath $runtimesDir) {
        $runtimeNode = Get-ChildItem -LiteralPath $runtimesDir -Directory -ErrorAction SilentlyContinue |
          Sort-Object Name -Descending |
          ForEach-Object { Join-Path $_.FullName "node.exe" } |
          Where-Object { Test-Path -LiteralPath $_ } |
          Select-Object -First 1
        if ($runtimeNode) { return [string]$runtimeNode }
      }
    } catch { }
  }
  foreach ($candidate in @(
    $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "nodejs\node.exe" } else { $null }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe" } else { $null })
  )) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      return [string]$candidate
    }
  }
  return $null
}

function Get-WslDefaultDistroName {
  if (-not [string]::IsNullOrWhiteSpace($script:cachedWslDistroName)) {
    return $script:cachedWslDistroName
  }
  try {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = "wsl.exe"
    $psi.Arguments = "-l -q"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::Unicode
    $proc = [System.Diagnostics.Process]::Start($psi)
    try {
      $outTask = $proc.StandardOutput.ReadToEndAsync()
      $errTask = $proc.StandardError.ReadToEndAsync()
      if ($proc.WaitForExit(3000) -and $proc.ExitCode -eq 0 -and $outTask.Wait(1000)) {
        $raw = $outTask.Result -replace "`0", ""
        foreach ($line in ($raw -split "`r?`n")) {
          $name = $line.Trim().Trim([char]0xFEFF)
          if ($name) {
            $script:cachedWslDistroName = $name
            return $name
          }
        }
      } else {
        try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
      }
    } finally {
      $proc.Dispose()
    }
  } catch { }
  return $null
}

function Get-WindowsFallbackCliCandidates([string]$Command, [string]$ExplicitCliPath = "") {
  $candidates = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  $addCandidate = {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    $key = $Path.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { return }
    try {
      if (Test-Path -LiteralPath $Path) {
        $seen[$key] = $true
        $candidates.Add($Path)
      }
    } catch { }
  }

  $isAiBatteryCmd = (-not [string]::IsNullOrWhiteSpace($ExplicitCliPath)) -or ($Command -match 'ai-battery')
  if ($isAiBatteryCmd) {
    # Prefer local NTFS installs first (much faster than loading ESM over \\wsl.localhost 9P).
    if ($env:APPDATA) {
      & $addCandidate (Join-Path $env:APPDATA "npm\node_modules\ai-battery\bin\ai-battery.js")
    }
    if ($env:LOCALAPPDATA) {
      & $addCandidate (Join-Path $env:LOCALAPPDATA "ai-battery\bin\ai-battery.js")
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($ExplicitCliPath)) {
    & $addCandidate $ExplicitCliPath
  }

  if ($candidates.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($Command)) {
    $match = [regex]::Match($Command, "(?:'(/[^']+/ai-battery\.js)'|`"(/[^`"]+/ai-battery\.js)`"|(?:\s|^)(/[^\s'`"]+/ai-battery\.js))")
    if ($match.Success) {
      $linuxPath = if ($match.Groups[1].Success) { $match.Groups[1].Value } elseif ($match.Groups[2].Success) { $match.Groups[2].Value } else { $match.Groups[3].Value }
      $distro = Get-WslDefaultDistroName
      if ($distro -and $linuxPath.StartsWith("/")) {
        $uncPath = "\\wsl.localhost\$distro" + ($linuxPath -replace '/', '\')
        & $addCandidate $uncPath
      }
    }
  }

  return @($candidates)
}

function Resolve-WindowsFallbackSpec([string]$Command, [string]$ExplicitCliPath = "") {
  if ($script:windowsFallbackSpecResolved -and $script:windowsFallbackSpec) {
    return $script:windowsFallbackSpec
  }
  $nodePath = Get-WindowsFallbackNodePath
  $cliPaths = if ($nodePath) { Get-WindowsFallbackCliCandidates $Command $ExplicitCliPath } else { @() }
  $providerArgs = Get-BatteryProviderArgFromCommand $Command
  $spec = @{
    NodePath = $nodePath
    CliPaths = @($cliPaths)
    ProviderArgs = @($providerArgs)
  }
  if ($nodePath -and $cliPaths.Count -gt 0) {
    $script:windowsFallbackSpec = $spec
    $script:windowsFallbackSpecResolved = $true
  }
  return $spec
}

function Reset-WslFallbackBackoff {
  $script:wslRetryAfterUtc = [datetime]::MinValue
  $script:wslFailureCount = 0
}

function Invoke-WslOrFallbackRaw([string]$Command, [bool]$TryWsl = $true, [string]$FallbackNode = "", [string[]]$FallbackCliPaths = @(), [string[]]$ProviderArgs = @(), [int]$TimeoutMs = 15000) {
  $wslFailed = $false
  if ($TryWsl) {
    $wslArgs = "bash -lc " + (Format-WinProcessArg "$Command 2>/dev/null")
    $wslRes = Invoke-ProcessTextWithTimeout "wsl.exe" $wslArgs $TimeoutMs
    $wslText = ([string]$wslRes.Stdout).Trim()
    if ($wslRes.Ok -and (Test-ValidHudSnapshotJson $wslText)) {
      return @{ Source = "wsl"; WslFailed = $false; Text = $wslText }
    }
    $wslFailed = $true
  }

  if (-not [string]::IsNullOrWhiteSpace($FallbackNode) -and $FallbackCliPaths -and $FallbackCliPaths.Count -gt 0) {
    foreach ($cliPath in $FallbackCliPaths) {
      if ([string]::IsNullOrWhiteSpace($cliPath)) { continue }
      $argTokens = @((Format-WinProcessArg $cliPath), "--json")
      foreach ($pArg in @($ProviderArgs)) {
        if (-not [string]::IsNullOrWhiteSpace($pArg)) {
          $argTokens += (Format-WinProcessArg $pArg)
        }
      }
      $winRes = Invoke-ProcessTextWithTimeout $FallbackNode ($argTokens -join " ") $TimeoutMs
      $winText = ([string]$winRes.Stdout).Trim()
      if ($winRes.Ok -and (Test-ValidHudSnapshotJson $winText)) {
        return @{ Source = "windows-fallback"; WslFailed = $wslFailed; Text = $winText }
      }
    }
  }

  return @{ Source = "none"; WslFailed = $wslFailed; Text = "" }
}

function Update-WslFallbackState([string]$Source, [bool]$WslFailed) {
  if ($Source -eq "wsl") {
    $script:wslFailureCount = 0
    $script:usingWindowsFallback = $false
    $script:wslRetryAfterUtc = [datetime]::MinValue
    return
  }
  if ($WslFailed) {
    $script:wslFailureCount = ([int]$script:wslFailureCount) + 1
    if ($Source -eq "windows-fallback" -or $script:wslFailureCount -ge 2) {
      $script:usingWindowsFallback = $true
      $script:wslRetryAfterUtc = [datetime]::UtcNow.AddSeconds(30)
    }
  }
}

function Test-ShouldAttemptWslFetch {
  if (-not $script:usingWindowsFallback) { return $true }
  if ($null -eq $script:wslRetryAfterUtc -or $script:wslRetryAfterUtc -eq [datetime]::MinValue) { return $true }
  return ([datetime]::UtcNow -ge $script:wslRetryAfterUtc)
}

function Invoke-AiBatteryJson {
  if ($UseWsl) {
    $fallback = Resolve-WindowsFallbackSpec $BatteryCommand $script:fallbackCliPath
    $tryWsl = Test-ShouldAttemptWslFetch
    $res = Invoke-WslOrFallbackRaw $BatteryCommand $tryWsl ([string]$fallback.NodePath) @($fallback.CliPaths) @($fallback.ProviderArgs) 15000
    Update-WslFallbackState ([string]$res.Source) ([bool]$res.WslFailed)
    $text = ([string]$res.Text).Trim()
    if (-not $text) { throw "ai-battery produced no output" }
    return $text | ConvertFrom-Json
  }
  $output = Invoke-LocalBatteryCommandOutput $BatteryCommand
  $text = ($output -join "`n").Trim()
  if (-not $text) { throw "ai-battery produced no output" }
  return $text | ConvertFrom-Json
}

function Invoke-LocalBatteryCommandOutput([string]$Command) {
  try {
    return Invoke-Expression "$Command 2>`$null"
  } catch {
    $trimmed = $Command.TrimStart()
    if ($trimmed.StartsWith("&")) { throw }
    return Invoke-Expression "& $Command 2>`$null"
  }
}

function Get-DurationText([Nullable[int]]$Seconds) {
  if ($null -eq $Seconds) { return "?" }
  if ($Seconds -le 0) { return "now" }
  $minutes = [math]::Floor($Seconds / 60)
  if ($minutes -lt 60) { return "${minutes}m" }
  $hours = [math]::Floor($minutes / 60)
  $restMinutes = $minutes % 60
  if ($hours -lt 48) {
    if ($restMinutes -gt 0) { return "${hours}h${restMinutes}m" }
    return "${hours}h"
  }
  $days = [math]::Floor($hours / 24)
  $restHours = $hours % 24
  if ($restHours -gt 0) { return "${days}d${restHours}h" }
  return "${days}d"
}

function Get-ResetClock($Limit) {
  if (-not $Limit -or -not $Limit.resetsAt) { return "--:--" }
  if ($Limit.resetPassed) { return "--:--" }
  try {
    return ([datetime]$Limit.resetsAt).ToLocalTime().ToString("HH:mm")
  } catch {
    return "--:--"
  }
}

function Get-WindowText($Minutes) {
  if ($Minutes -eq 300) { return "5h" }
  if ($Minutes -eq 10080) { return "7d" }
  if (-not $Minutes) { return "?" }
  if (($Minutes % 1440) -eq 0) { return "$($Minutes / 1440)d" }
  if (($Minutes % 60) -eq 0) { return "$($Minutes / 60)h" }
  return "${Minutes}m"
}

function Get-Bar([Nullable[int]]$Percent, [int]$Width = 10) {
  $unknown = [string][char]0x2500
  $fullBlock = [string][char]0x2588
  $emptyBlock = [string][char]0x2591
  if ($null -eq $Percent) { return $unknown * $Width }
  # Whole cells only, matching bar() in ai-battery.js: partial blocks read as
  # a hole in the bar and render inconsistently across fonts.
  $clamped = [math]::Max(0, [math]::Min(100, $Percent))
  $full = [int][math]::Round(($clamped / 100.0) * $Width)
  if ($clamped -gt 0 -and $full -eq 0) { $full = 1 }
  return ($fullBlock * $full) + ($emptyBlock * ($Width - $full))
}

function Get-BatteryIcon([Nullable[int]]$Percent) {
  return ""
}

function Get-PercentColor([Nullable[int]]$Percent) {
  if ($null -eq $Percent) { return [System.Drawing.Color]::FromArgb(150, 150, 150) }
  if ($Percent -le 20) { return [System.Drawing.Color]::FromArgb(255, 92, 92) }
  if ($Percent -le 40) { return [System.Drawing.Color]::FromArgb(255, 158, 67) }
  return [System.Drawing.Color]::FromArgb(80, 220, 120)
}

function Test-HudDarkText {
  $normalized = ([string]$Text).Trim().ToLowerInvariant()
  return @("dark", "black", "ink", "light-taskbar", "lightbar") -contains $normalized
}

function Get-HudActiveTextColor {
  if ($script:hudDarkText) { return [System.Drawing.Color]::FromArgb(28, 28, 28) }
  return [System.Drawing.Color]::FromArgb(235, 235, 235)
}

function Get-HudMutedTextColor {
  if ($script:hudDarkText) { return [System.Drawing.Color]::FromArgb(88, 88, 88) }
  return [System.Drawing.Color]::FromArgb(145, 145, 145)
}

function Get-HudDividerColor {
  if ($script:hudDarkText) { return [System.Drawing.Color]::FromArgb(100, 100, 100) }
  return [System.Drawing.Color]::FromArgb(132, 132, 132)
}

function Get-HudBatteryTextColor([bool]$Running) {
  if ($script:hudDarkText) {
    if ($Running) { return [System.Drawing.Color]::FromArgb(20, 20, 20) }
    return [System.Drawing.Color]::FromArgb(78, 78, 78)
  }
  if ($Running) { return [System.Drawing.Color]::FromArgb(255, 255, 255) }
  return [System.Drawing.Color]::FromArgb(235, 235, 235)
}

function Get-ActivityColor($Result) {
  if ($Result -and $Result.running) { return Get-HudActiveTextColor }
  return Get-HudMutedTextColor
}

function Get-DividerColor {
  return Get-HudDividerColor
}

function Format-Parts($Result, [string]$Name) {
  $isRunning = [bool]($Result -and $Result.running)
  $textColor = Get-ActivityColor $Result
  $displayName = $Name.PadRight(6)
  $resetText = ""
  $resetValue = ""
  $weekText = ""
  $weekValue = ""
  $extraText = ""

  if (-not $Result -or -not $Result.ok) {
    return @{
      Prefix = "$displayName "
      Icon = Get-BatteryIcon $null
      Percent = $null
      PercentText = ""
      ResetText = ""
      ResetValue = ""
      WeekText = ""
      WeekValue = ""
      ExtraText = "?"
      Suffix = " ?"
      Running = $isRunning
      TextColor = $textColor
      IconColor = Get-PercentColor $null
    }
  }

  if ($null -eq $Result.percentRemaining) {
    $resetValue = "5h --:--"
    $weekValue = "7d ---%"
    $divider = [string][char]0x2502
    return @{
      Prefix = "$displayName "
      Icon = Get-BatteryIcon $null
      Percent = $null
      PercentText = "--"
      ResetText = $resetValue
      ResetValue = $resetValue
      WeekText = $weekValue
      WeekValue = $weekValue
      ExtraText = ""
      Suffix = " $divider $resetValue $divider $weekValue"
      Running = $isRunning
      TextColor = $textColor
      IconColor = Get-PercentColor $null
    }
  }

  $divider = [string][char]0x2502
  if ($Result.primary) {
    $resetWindow = Get-WindowText $Result.primary.windowMinutes
    if ($Result.provider -eq "antigravity" -and -not $Result.primary.windowMinutes) { $resetWindow = $Result.primary.id }
    $resetValue = "$resetWindow $(Get-ResetClock $Result.primary)".PadRight(8)
    $resetText = $resetValue
  }
  if ($Result.secondary -and $null -ne $Result.secondary.remainingPercent) {
    $weekWindow = Get-WindowText $Result.secondary.windowMinutes
    # Space plus a thin space (U+2009): a single space reads slightly tighter
    # here than the "5h <time>" gap because the digits hug their left edge,
    # while a full double space looks padded. The label keeps a fixed width,
    # so the HUD does not resize when the digit count changes.
    $weekValue = "$weekWindow $([char]0x2009)$([int]$Result.secondary.remainingPercent)%"
    $weekText = $weekValue
  }
  $percentText = "$($Result.percentRemaining)"
  $suffix = ""
  if ($resetText) {
    $suffix += " $divider " + $resetText
  }
  if ($weekText) {
    $suffix += " $divider " + $weekText
  }
  return @{
    Prefix = "$displayName "
    Icon = Get-BatteryIcon $Result.percentRemaining
    Percent = $Result.percentRemaining
    PercentText = $percentText
    ResetText = $resetText
    ResetValue = $resetValue
    WeekText = $weekText
    WeekValue = $weekValue
    ExtraText = ""
    Suffix = $suffix
    Running = $isRunning
    TextColor = $textColor
    IconColor = Get-PercentColor $Result.percentRemaining
  }
}

function Get-Provider($Snapshot, [string]$Name) {
  return @($Snapshot.results | Where-Object { $_.provider -eq $Name })[0]
}

function Copy-MissingProperty($Target, $Source, [string]$Name) {
  if (-not $Target -or -not $Source) { return }
  if ($null -eq $Target.$Name -and $null -ne $Source.$Name) {
    $Target | Add-Member -NotePropertyName $Name -NotePropertyValue $Source.$Name -Force
  }
}

function Merge-HudSnapshot($Snapshot, $CachedSnapshot) {
  # The CLI already selects the newest shared provider data. Do not mix a
  # previous quota or weekly bucket back into that authoritative snapshot.
  if (-not $Snapshot -or $null -eq $Snapshot.results) { return $CachedSnapshot }
  return $Snapshot
}

function Get-CurrentHudSnapshot($Snapshot) {
  if (-not $Snapshot -or $Snapshot.staleData) { return $Snapshot }
  $age = 999999
  try { $age = ([datetime]::UtcNow - ([datetime]$Snapshot.generatedAt).ToUniversalTime()).TotalSeconds } catch {}
  if ($age -le [math]::Max(10, 2 * $Interval + 2)) { return $Snapshot }
  $result = $Snapshot | Select-Object *
  $result | Add-Member -NotePropertyName "staleData" -NotePropertyValue $true -Force
  $result.results = @($Snapshot.results | ForEach-Object {
    $row = $_ | Select-Object *
    foreach ($pair in @(@("ok", $false), @("percentRemaining", $null), @("percentUsed", $null), @("primary", $null), @("secondary", $null))) {
      $row | Add-Member -NotePropertyName $pair[0] -NotePropertyValue $pair[1] -Force
    }
    $row
  })
  return $result
}

function ConvertTo-HudTexts($Snapshot) {
  if ($Snapshot -and $Snapshot.PSObject.Properties["language"]) {
    $snapLang = ([string]$Snapshot.language).Trim().ToLowerInvariant()
    if ($snapLang -eq "ko" -or $snapLang -eq "en") {
      $script:hudLanguage = $snapLang
    } elseif ($snapLang -eq "auto") {
      $script:hudLanguage = Get-HudUiLanguage
    }
  }
  $codex = Get-Provider $Snapshot "codex"
  $claude = Get-Provider $Snapshot "claude"
  $antigravity = Get-Provider $Snapshot "antigravity"
  $rows = @()
  foreach ($result in $Snapshot.results) {
    if (-not $result) { continue }
    $name = Get-ProviderLabel $result.provider
    $rows += @{ Provider = $result.provider; Name = $name; Result = $result; Parts = (Format-Parts $result $name) }
  }
  $codexVisible = $null -ne $codex
  $claudeVisible = $null -ne $claude
  return @{
    Codex = $(if ($codexVisible) { Format-Parts $codex "Codex" } else { $null })
    Claude = $(if ($claudeVisible) { Format-Parts $claude "Claude" } else { $null })
    CodexResult = $codex
    ClaudeResult = $claude
    CodexVisible = $codexVisible
    ClaudeVisible = $claudeVisible
    Antigravity = $(if ($antigravity) { Format-Parts $antigravity "Gemini" } else { $null })
    AntigravityResult = $antigravity
    AntigravityVisible = $null -ne $antigravity
    Rows = $rows
  }
}

function Get-ProviderLabel([string]$Provider) {
  switch ($Provider) {
    "codex" { return "Codex" }
    "claude" { return "Claude" }
    "antigravity" { return "Gemini" }
    default { return $Provider }
  }
}

function Get-Texts {
  $cachedSnapshot = Read-HudSnapshot
  $shouldWriteSnapshot = $true
  if ($script:initialHudSnapshot) {
    $snapshot = Merge-HudSnapshot $script:initialHudSnapshot $cachedSnapshot
    $script:initialHudSnapshot = $null
  } else {
    try {
      $snapshot = Merge-HudSnapshot (Invoke-AiBatteryJson) $cachedSnapshot
    } catch {
      if ($cachedSnapshot) {
        $snapshot = Get-CurrentHudSnapshot $cachedSnapshot
        $shouldWriteSnapshot = $false
      } else {
        throw
      }
    }
  }
  if ($shouldWriteSnapshot) {
    Write-HudSnapshot $snapshot
  }
  return ConvertTo-HudTexts $snapshot
}

$script:latestSnapshot = $null
$script:fetchPowerShell = $null
$script:fetchHandle = $null
$script:stoppingFetches = New-Object System.Collections.Generic.List[object]
$script:lastFetchStartUtc = [datetime]::MinValue
$script:forceNextSnapshotFetch = $false
$script:wslFailureCount = 0
$script:wslRetryAfterUtc = [datetime]::MinValue
$script:usingWindowsFallback = $false
$script:cachedWslDistroName = $null
$script:windowsFallbackSpec = $null
$script:windowsFallbackSpecResolved = $false

function Clear-StoppedSnapshotFetches {
  if (-not $script:stoppingFetches -or $script:stoppingFetches.Count -eq 0) { return }
  for ($i = $script:stoppingFetches.Count - 1; $i -ge 0; $i -= 1) {
    $entry = $script:stoppingFetches[$i]
    $done = $true
    try { $done = (-not $entry.StopHandle) -or $entry.StopHandle.IsCompleted } catch { $done = $true }
    if ($done) {
      try { if ($entry.StopHandle) { $entry.Ps.EndStop($entry.StopHandle) } } catch { }
      try { $entry.Ps.Dispose() } catch { }
      $script:stoppingFetches.RemoveAt($i)
    }
  }
}

function Request-HudSnapshotRefresh {
  if ($script:fetchPowerShell) {
    $script:forceNextSnapshotFetch = $true
    return
  }
  $script:forceNextSnapshotFetch = $false
  Start-SnapshotFetch
}

function Start-SnapshotFetch {
  Clear-StoppedSnapshotFetches
  if ($script:fetchPowerShell) { return }
  $useWslShell = [bool]$UseWsl
  $tryWsl = $true
  $fallbackNode = ""
  $fallbackCliPaths = @()
  $providerArgs = @()
  if ($useWslShell) {
    $tryWsl = Test-ShouldAttemptWslFetch
    $fallback = Resolve-WindowsFallbackSpec $BatteryCommand $script:fallbackCliPath
    if ($fallback) {
      $fallbackNode = [string]$fallback.NodePath
      $fallbackCliPaths = @($fallback.CliPaths)
      $providerArgs = @($fallback.ProviderArgs)
    }
  }
  $ps = [powershell]::Create()
  $null = $ps.AddScript({
    param($Command, $UseWslShell, $TryWsl, $FallbackNode, $FallbackCliPaths, $ProviderArgs)
    function Format-BgWinArg([string]$Value) {
      if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
      if ($Value -notmatch '[\s"]') { return $Value }
      $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
      $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
      return '"' + $escaped + '"'
    }
    function Invoke-BgProcess([string]$FilePath, [string]$Arguments, [int]$TimeoutMs = 15000) {
      $proc = $null
      try {
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = $FilePath
        $psi.Arguments = $Arguments
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
        $proc = [System.Diagnostics.Process]::Start($psi)
        if (-not $proc) { return @{ Ok = $false; Stdout = "" } }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutMs)) {
          try { $proc.Kill() } catch { }
          return @{ Ok = $false; Stdout = "" }
        }
        $stdout = if ($stdoutTask.Wait(2000)) { $stdoutTask.Result } else { "" }
        $null = $stderrTask.Wait(500)
        return @{ Ok = ($proc.ExitCode -eq 0); Stdout = $stdout }
      } catch {
        return @{ Ok = $false; Stdout = "" }
      } finally {
        if ($proc) { try { $proc.Dispose() } catch { } }
      }
    }
    function Test-BgSnapshot([string]$Text) {
      if ([string]::IsNullOrWhiteSpace($Text)) { return $false }
      try {
        $parsed = $Text | ConvertFrom-Json
        return ($null -ne $parsed -and $null -ne $parsed.results)
      } catch {
        return $false
      }
    }
    try {
      if ($UseWslShell) {
        $wslFailed = $false
        if ($TryWsl) {
          $wslArgs = "bash -lc " + (Format-BgWinArg "$Command 2>/dev/null")
          $wslRes = Invoke-BgProcess "wsl.exe" $wslArgs 15000
          $wslText = ([string]$wslRes.Stdout).Trim()
          if ($wslRes.Ok -and (Test-BgSnapshot $wslText)) {
            return @{ Source = "wsl"; WslFailed = $false; Text = $wslText }
          }
          $wslFailed = $true
        }
        if (-not [string]::IsNullOrWhiteSpace($FallbackNode) -and $FallbackCliPaths) {
          foreach ($cliPath in @($FallbackCliPaths)) {
            if ([string]::IsNullOrWhiteSpace($cliPath)) { continue }
            $argTokens = @((Format-BgWinArg $cliPath), "--json")
            foreach ($pArg in @($ProviderArgs)) {
              if (-not [string]::IsNullOrWhiteSpace($pArg)) {
                $argTokens += (Format-BgWinArg $pArg)
              }
            }
            $winRes = Invoke-BgProcess $FallbackNode ($argTokens -join " ") 15000
            $winText = ([string]$winRes.Stdout).Trim()
            if ($winRes.Ok -and (Test-BgSnapshot $winText)) {
              return @{ Source = "windows-fallback"; WslFailed = $wslFailed; Text = $winText }
            }
          }
        }
        return @{ Source = "none"; WslFailed = $wslFailed; Text = "" }
      } else {
        try {
          $output = Invoke-Expression "$Command 2>`$null"
        } catch {
          $trimmed = $Command.TrimStart()
          if ($trimmed.StartsWith("&")) { throw }
          $output = Invoke-Expression "& $Command 2>`$null"
        }
        return @{ Source = "local"; WslFailed = $false; Text = (($output -join "`n").Trim()) }
      }
    } catch {
      return @{ Source = "none"; WslFailed = [bool]$UseWslShell; Text = "" }
    }
  }).AddArgument($BatteryCommand).AddArgument($useWslShell).AddArgument([bool]$tryWsl).AddArgument($fallbackNode).AddArgument($fallbackCliPaths).AddArgument($providerArgs)
  $script:fetchHandle = $ps.BeginInvoke()
  $script:fetchPowerShell = $ps
  $script:lastFetchStartUtc = [datetime]::UtcNow
}

function Stop-SnapshotFetch {
  Clear-StoppedSnapshotFetches
  if (-not $script:fetchPowerShell) { return }
  $ps = $script:fetchPowerShell
  $script:fetchPowerShell = $null
  $script:fetchHandle = $null
  try {
    # BeginStop avoids blocking the WinForms UI thread if a child process hung across sleep.
    $stopHandle = $ps.BeginStop($null, $null)
    if ($script:stoppingFetches) {
      $script:stoppingFetches.Add(@{ Ps = $ps; StopHandle = $stopHandle })
    }
  } catch {
    try { $ps.Dispose() } catch { }
  }
}

function Complete-SnapshotFetch {
  Clear-StoppedSnapshotFetches
  if (-not $script:fetchPowerShell -or -not $script:fetchHandle.IsCompleted) { return $null }
  $raw = $null
  try {
    $raw = $script:fetchPowerShell.EndInvoke($script:fetchHandle)
  } catch {
    $raw = $null
  }
  try { $script:fetchPowerShell.Dispose() } catch { }
  $script:fetchPowerShell = $null
  $script:fetchHandle = $null
  if ($null -eq $raw) { return $null }
  $text = ""
  $lastItem = $null
  foreach ($item in $raw) {
    if ($null -ne $item) { $lastItem = $item }
  }
  if ($lastItem -is [hashtable] -and $lastItem.ContainsKey("Text")) {
    if ($UseWsl) {
      Update-WslFallbackState ([string]$lastItem.Source) ([bool]$lastItem.WslFailed)
    }
    $text = ([string]$lastItem.Text).Trim()
  } else {
    $text = (($raw) -join "`n").Trim()
  }
  if (-not $text) { return $null }
  return Test-ValidHudSnapshotJson $text
}
