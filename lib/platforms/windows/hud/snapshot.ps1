function Format-WinProcessArg([string]$Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Invoke-ProcessTextWithTimeout([string]$FilePath, [string]$Arguments, [int]$TimeoutMs = 15000, [hashtable]$ExtraEnv = $null) {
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
    if ($ExtraEnv) {
      foreach ($k in $ExtraEnv.Keys) {
        $psi.EnvironmentVariables[[string]$k] = [string]$ExtraEnv[$k]
      }
    }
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

function Resolve-LocalDirectProcessSpec([string]$Command) {
  if ([string]::IsNullOrWhiteSpace($Command)) { return $null }
  $trimmed = $Command.Trim()
  if ($trimmed.StartsWith("&")) {
    $trimmed = $trimmed.Substring(1).TrimStart()
  }
  # Reject shell pipelines, redirections, chaining, or subexpressions.
  if ($trimmed -match '[|;<>`$()]') { return $null }
  $tokens = New-Object System.Collections.Generic.List[string]
  $i = 0
  $len = $trimmed.Length
  while ($i -lt $len) {
    while ($i -lt $len -and [char]::IsWhiteSpace($trimmed[$i])) { $i += 1 }
    if ($i -ge $len) { break }
    $ch = $trimmed[$i]
    if ($ch -eq "'") {
      $i += 1
      $sb = [System.Text.StringBuilder]::new()
      $closed = $false
      while ($i -lt $len) {
        if ($trimmed[$i] -eq "'") {
          if (($i + 1) -lt $len -and $trimmed[$i + 1] -eq "'") {
            $null = $sb.Append("'")
            $i += 2
            continue
          }
          $i += 1
          $closed = $true
          break
        }
        $null = $sb.Append($trimmed[$i])
        $i += 1
      }
      if (-not $closed) { return $null }
      $tokens.Add($sb.ToString())
    } elseif ($ch -eq '"') {
      $i += 1
      $sb = [System.Text.StringBuilder]::new()
      $closed = $false
      while ($i -lt $len) {
        if ($trimmed[$i] -eq '"') {
          $i += 1
          $closed = $true
          break
        }
        $null = $sb.Append($trimmed[$i])
        $i += 1
      }
      if (-not $closed) { return $null }
      $tokens.Add($sb.ToString())
    } else {
      $start = $i
      while ($i -lt $len -and -not [char]::IsWhiteSpace($trimmed[$i])) { $i += 1 }
      $tokens.Add($trimmed.Substring($start, $i - $start))
    }
  }
  if ($tokens.Count -lt 1) { return $null }
  $exe = $tokens[0]
  if (-not (Test-Path -LiteralPath $exe)) {
    try {
      $cmdInfo = Get-Command $exe -ErrorAction SilentlyContinue
      if ($cmdInfo -and $cmdInfo.CommandType -eq "Application" -and $cmdInfo.Source) {
        $exe = [string]$cmdInfo.Source
      } else {
        return $null
      }
    } catch {
      return $null
    }
  }
  $argTokens = @()
  for ($j = 1; $j -lt $tokens.Count; $j += 1) {
    $argTokens += (Format-WinProcessArg $tokens[$j])
  }
  return @{
    FilePath = $exe
    Arguments = ($argTokens -join " ")
  }
}

function Format-WslDirectExecArgs([string]$Command) {
  # Avoid login-shell overhead (`bash -lc`) and prevent reverse WSL->Windows
  # PowerShell process-scan bounces when the Windows HUD invokes WSL directly.
  return "--exec sh -c " + (Format-WinProcessArg "export AI_BATTERY_SKIP_WINDOWS_PROCESS_SCAN=1; $Command 2>/dev/null")
}

function Get-LocalWindowsNtfsCliPaths($FallbackSpec) {
  if (-not $FallbackSpec -or [string]::IsNullOrWhiteSpace([string]$FallbackSpec.NodePath) -or -not $FallbackSpec.CliPaths) {
    return @()
  }
  $local = @()
  foreach ($cliPath in @($FallbackSpec.CliPaths)) {
    $p = [string]$cliPath
    if (-not [string]::IsNullOrWhiteSpace($p) -and (-not $p.StartsWith("\\"))) {
      $local += $p
    }
  }
  return @($local)
}

function Test-HudPreferLocalWindowsNative {
  if (-not $UseWsl) { return $false }
  if ($env:AI_BATTERY_HUD_FORCE_WSL -eq "1") { return $false }
  $fallback = Resolve-WindowsFallbackSpec $BatteryCommand $script:fallbackCliPath
  $localPaths = @(Get-LocalWindowsNtfsCliPaths $fallback)
  return ($localPaths.Count -gt 0)
}

function Get-EffectiveHudPollIntervalSeconds {
  $base = [math]::Max(1, [int]$Interval)
  # When genuinely polling over wsl.exe (no local Windows NTFS CLI available),
  # floor the poll cadence to reduce vsock/SessionLeader churn.
  if ($UseWsl -and (-not (Test-HudPreferLocalWindowsNative)) -and (-not $script:usingWindowsFallback)) {
    return [math]::Max(4, $base)
  }
  return $base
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
  $winEnv = @{ AI_BATTERY_HUD_LIVE_FALLBACK = "1" }
  if ($TryWsl) {
    $wslArgs = Format-WslDirectExecArgs $Command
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
      $winRes = Invoke-ProcessTextWithTimeout $FallbackNode ($argTokens -join " ") $TimeoutMs $winEnv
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
      # Exponential backoff (30s -> 60s -> 120s -> 240s -> 300s) avoids hammering a degraded WSL vsock.
      $exp = [math]::Min(4, [math]::Max(0, $script:wslFailureCount - 1))
      $cooldownSec = [math]::Min(300, 30 * [int][math]::Pow(2, $exp))
      $script:wslRetryAfterUtc = [datetime]::UtcNow.AddSeconds($cooldownSec)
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
    $localNtfsPaths = @(Get-LocalWindowsNtfsCliPaths $fallback)
    if ($env:AI_BATTERY_HUD_FORCE_WSL -ne "1" -and $localNtfsPaths.Count -gt 0) {
      $winRes = Invoke-WslOrFallbackRaw $BatteryCommand $false ([string]$fallback.NodePath) $localNtfsPaths @($fallback.ProviderArgs) 15000
      $winText = ([string]$winRes.Text).Trim()
      if ($winText) { return $winText | ConvertFrom-Json }
    }
    $tryWsl = Test-ShouldAttemptWslFetch
    $res = Invoke-WslOrFallbackRaw $BatteryCommand $tryWsl ([string]$fallback.NodePath) @($fallback.CliPaths) @($fallback.ProviderArgs) 15000
    Update-WslFallbackState ([string]$res.Source) ([bool]$res.WslFailed)
    $text = ([string]$res.Text).Trim()
    if (-not $text) { throw "ai-battery produced no output" }
    return $text | ConvertFrom-Json
  }
  $direct = Resolve-LocalDirectProcessSpec $BatteryCommand
  if ($direct) {
    $res = Invoke-ProcessTextWithTimeout $direct.FilePath $direct.Arguments 15000 @{ AI_BATTERY_HUD_LIVE_FALLBACK = "1" }
    $text = ([string]$res.Stdout).Trim()
    if ($res.Ok -and $text) { return $text | ConvertFrom-Json }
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
$script:fetchJob = $null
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
$script:localDirectProcessSpec = $null
$script:localDirectProcessSpecResolved = $false

function Test-SnapshotFetchInFlight {
  return ($null -ne $script:fetchJob) -or ($null -ne $script:fetchPowerShell)
}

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
  if (Test-SnapshotFetchInFlight) {
    $script:forceNextSnapshotFetch = $true
    return
  }
  $script:forceNextSnapshotFetch = $false
  Start-SnapshotFetch
}

function Dispose-FetchJobProcess($Job) {
  if (-not $Job) { return }
  $proc = $Job.Proc
  $Job.Proc = $null
  $Job.StdoutTask = $null
  $Job.StderrTask = $null
  if ($proc) {
    try {
      if (-not $proc.HasExited) { $proc.Kill() }
    } catch { }
    try { $proc.Dispose() } catch { }
  }
}

function Build-SnapshotFetchCandidates {
  $candidates = New-Object System.Collections.Generic.List[hashtable]
  $winEnv = @{ AI_BATTERY_HUD_LIVE_FALLBACK = "1" }
  if ($UseWsl) {
    $fallback = Resolve-WindowsFallbackSpec $BatteryCommand $script:fallbackCliPath
    $fallbackNode = if ($fallback) { [string]$fallback.NodePath } else { "" }
    $fallbackCliPaths = if ($fallback -and $fallback.CliPaths) { @($fallback.CliPaths) } else { @() }
    $providerArgs = if ($fallback -and $fallback.ProviderArgs) { @($fallback.ProviderArgs) } else { @() }
    $localNtfsPaths = @(Get-LocalWindowsNtfsCliPaths $fallback)
    $preferNative = ($env:AI_BATTERY_HUD_FORCE_WSL -ne "1") -and ($localNtfsPaths.Count -gt 0)

    $addWinCandidate = {
      param([string]$CliPath, [string]$SourceName)
      if ([string]::IsNullOrWhiteSpace($fallbackNode) -or [string]::IsNullOrWhiteSpace($CliPath)) { return }
      $argTokens = @((Format-WinProcessArg $CliPath), "--json")
      foreach ($pArg in $providerArgs) {
        if (-not [string]::IsNullOrWhiteSpace($pArg)) {
          $argTokens += (Format-WinProcessArg $pArg)
        }
      }
      $candidates.Add(@{
        Source = $SourceName
        FilePath = $fallbackNode
        Arguments = ($argTokens -join " ")
        ExtraEnv = $winEnv
        TimeoutMs = 15000
      })
    }

    if ($preferNative) {
      # Prefer native Windows NTFS CLI first: zero 2s wsl.exe vsock polling,
      # while still reflecting WSL usage & running state via shared state files.
      foreach ($cliPath in $localNtfsPaths) {
        & $addWinCandidate $cliPath "windows-native"
      }
      if (Test-ShouldAttemptWslFetch) {
        $candidates.Add(@{
          Source = "wsl"
          FilePath = "wsl.exe"
          Arguments = (Format-WslDirectExecArgs $BatteryCommand)
          ExtraEnv = $null
          TimeoutMs = 15000
        })
      }
      return @($candidates)
    }

    if (Test-ShouldAttemptWslFetch) {
      $candidates.Add(@{
        Source = "wsl"
        FilePath = "wsl.exe"
        Arguments = (Format-WslDirectExecArgs $BatteryCommand)
        ExtraEnv = $null
        TimeoutMs = 15000
      })
    }
    foreach ($cliPath in $fallbackCliPaths) {
      & $addWinCandidate $cliPath "windows-fallback"
    }
    return @($candidates)
  }

  if (-not $script:localDirectProcessSpecResolved) {
    $script:localDirectProcessSpec = Resolve-LocalDirectProcessSpec $BatteryCommand
    $script:localDirectProcessSpecResolved = $true
  }
  if ($script:localDirectProcessSpec) {
    $candidates.Add(@{
      Source = "local"
      FilePath = $script:localDirectProcessSpec.FilePath
      Arguments = $script:localDirectProcessSpec.Arguments
      ExtraEnv = $winEnv
      TimeoutMs = 15000
    })
  } else {
    $encodedCmd = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes("$BatteryCommand 2>`$null"))
    $candidates.Add(@{
      Source = "local"
      FilePath = "powershell.exe"
      Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encodedCmd"
      ExtraEnv = $winEnv
      TimeoutMs = 15000
    })
  }
  return @($candidates)
}

function Start-NextFetchCandidate($Job) {
  while ($Job.CandidateIndex -lt $Job.Candidates.Count) {
    $spec = $Job.Candidates[$Job.CandidateIndex]
    $Job.CandidateIndex += 1
    try {
      $psi = [System.Diagnostics.ProcessStartInfo]::new()
      $psi.FileName = [string]$spec.FilePath
      $psi.Arguments = [string]$spec.Arguments
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
      $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
      if ($spec.ExtraEnv) {
        foreach ($k in $spec.ExtraEnv.Keys) {
          $psi.EnvironmentVariables[[string]$k] = [string]$spec.ExtraEnv[$k]
        }
      }
      $proc = [System.Diagnostics.Process]::Start($psi)
      if (-not $proc) {
        if ($spec.Source -eq "wsl") { $Job.WslFailed = $true }
        continue
      }
      $Job.Proc = $proc
      $Job.StdoutTask = $proc.StandardOutput.ReadToEndAsync()
      $Job.StderrTask = $proc.StandardError.ReadToEndAsync()
      $Job.CurrentSource = [string]$spec.Source
      $Job.AttemptStartedUtc = [datetime]::UtcNow
      $Job.TimeoutMs = [int]$spec.TimeoutMs
      return $true
    } catch {
      if ($spec.Source -eq "wsl") { $Job.WslFailed = $true }
    }
  }
  return $false
}

function Start-SnapshotFetch {
  Clear-StoppedSnapshotFetches
  if (Test-SnapshotFetchInFlight) { return }
  $candidates = @(Build-SnapshotFetchCandidates)
  $script:lastFetchStartUtc = [datetime]::UtcNow
  if ($candidates.Count -eq 0) {
    if ($UseWsl) { Update-WslFallbackState "none" $false }
    return
  }
  # Direct async System.Diagnostics.Process avoids creating a new PowerShell
  # Runspace every poll (which leaked AppDomain memory and burned CPU).
  $job = @{
    Candidates = $candidates
    CandidateIndex = 0
    Proc = $null
    StdoutTask = $null
    StderrTask = $null
    CurrentSource = ""
    AttemptStartedUtc = [datetime]::UtcNow
    TimeoutMs = 15000
    WslFailed = $false
  }
  if (Start-NextFetchCandidate $job) {
    $script:fetchJob = $job
  } else {
    if ($UseWsl -and $job.WslFailed) {
      Update-WslFallbackState "none" $true
    }
  }
}

function Stop-SnapshotFetch {
  Clear-StoppedSnapshotFetches
  if ($script:fetchJob) {
    $job = $script:fetchJob
    $script:fetchJob = $null
    Dispose-FetchJobProcess $job
  }
  if (-not $script:fetchPowerShell) { return }
  $ps = $script:fetchPowerShell
  $script:fetchPowerShell = $null
  $script:fetchHandle = $null
  try {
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
  if ($script:fetchJob) {
    $job = $script:fetchJob
    $proc = $job.Proc
    if (-not $proc) {
      $script:fetchJob = $null
      return $null
    }
    $exited = $false
    try { $exited = $proc.HasExited } catch { $exited = $true }
    if (-not $exited) {
      $elapsedMs = ([datetime]::UtcNow - $job.AttemptStartedUtc).TotalMilliseconds
      if ($elapsedMs -lt $job.TimeoutMs) {
        return $null
      }
      # Timed out: kill child cleanly and advance to any remaining fallback candidate.
      $timedOutSource = $job.CurrentSource
      Dispose-FetchJobProcess $job
      if ($timedOutSource -eq "wsl") { $job.WslFailed = $true }
      if (Start-NextFetchCandidate $job) {
        return $null
      }
      $script:fetchJob = $null
      if ($UseWsl -and $job.WslFailed) {
        Update-WslFallbackState "none" $true
      }
      return $null
    }

    $exitCode = -1
    try { $exitCode = $proc.ExitCode } catch { $exitCode = -1 }
    $stdout = ""
    try {
      if ($job.StdoutTask -and $job.StdoutTask.Wait(250)) {
        $stdout = ([string]$job.StdoutTask.Result).Trim()
      }
    } catch { $stdout = "" }
    try {
      if ($job.StderrTask) { $null = $job.StderrTask.Wait(50) }
    } catch { }
    $source = $job.CurrentSource
    Dispose-FetchJobProcess $job

    $parsed = if ($exitCode -eq 0 -and $stdout) { Test-ValidHudSnapshotJson $stdout } else { $null }
    if ($parsed) {
      $script:fetchJob = $null
      if ($UseWsl) {
        if ($source -eq "wsl" -or $source -eq "windows-fallback") {
          Update-WslFallbackState $source ([bool]$job.WslFailed)
        }
      }
      return $parsed
    }

    if ($source -eq "wsl") { $job.WslFailed = $true }
    if (Start-NextFetchCandidate $job) {
      return $null
    }
    $script:fetchJob = $null
    if ($UseWsl -and $job.WslFailed) {
      Update-WslFallbackState "none" $true
    }
    return $null
  }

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
