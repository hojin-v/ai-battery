param(
  [int]$Interval = 2,
  [string]$Position = $(if ($env:AI_BATTERY_HUD_POSITION) { $env:AI_BATTERY_HUD_POSITION } elseif ($env:CLAUDEX_BATTERY_HUD_POSITION) { $env:CLAUDEX_BATTERY_HUD_POSITION } else { "saved" }),
  [ValidateSet("tray", "statusline", "floating", "icon", "rail", "horizontal")]
  [string]$Mode = $(if ($env:AI_BATTERY_HUD_MODE) { $env:AI_BATTERY_HUD_MODE } elseif ($env:CLAUDEX_BATTERY_HUD_MODE) { $env:CLAUDEX_BATTERY_HUD_MODE } else { "icon" }),
  [string]$BatteryCommand = $(if ($env:AI_BATTERY_COMMAND) { $env:AI_BATTERY_COMMAND } elseif ($env:CLAUDEX_BATTERY_COMMAND) { $env:CLAUDEX_BATTERY_COMMAND } else { "ai-battery --json" }),
  [string]$BatteryCommandBase64 = "",
  [string]$FallbackCliPathBase64 = "",
  [string]$InitialJsonBase64 = "",
  [int]$Width = 282,
  [double]$Scale = $(if ($env:AI_BATTERY_HUD_SCALE) { [double]$env:AI_BATTERY_HUD_SCALE } elseif ($env:CLAUDEX_BATTERY_HUD_SCALE) { [double]$env:CLAUDEX_BATTERY_HUD_SCALE } else { 0.0 }),
  [ValidateSet("", "white", "black")]
  [string]$CodexIcon = $(if ($env:AI_BATTERY_CODEX_ICON_COLOR) { $env:AI_BATTERY_CODEX_ICON_COLOR } else { "" }),
  [string]$Backdrop = $(if ($env:AI_BATTERY_HUD_BACKDROP) { $env:AI_BATTERY_HUD_BACKDROP } elseif ($env:CLAUDEX_BATTERY_HUD_BACKDROP) { $env:CLAUDEX_BATTERY_HUD_BACKDROP } else { "off" }),
  [string]$Text = $(if ($env:AI_BATTERY_HUD_TEXT) { $env:AI_BATTERY_HUD_TEXT } elseif ($env:CLAUDEX_BATTERY_HUD_TEXT) { $env:CLAUDEX_BATTERY_HUD_TEXT } else { "light" }),
  [string]$Transparent = "",
  [double]$Opacity = $(if ($env:AI_BATTERY_HUD_OPACITY) { [double]$env:AI_BATTERY_HUD_OPACITY } elseif ($env:CLAUDEX_BATTERY_HUD_OPACITY) { [double]$env:CLAUDEX_BATTERY_HUD_OPACITY } else { 1.0 }),
  [switch]$Locked,
  [switch]$Movable,
  [switch]$ClickThrough,
  [switch]$StopExisting,
  [switch]$UseWsl,
  [switch]$Once,
  [string]$ReadyPath = "",
  [Int64]$DockWindowHandle = 0,
  [Int64]$DockSession = 0,
  [int]$DockOwnerPid = 0,
  [ValidateSet("", "codex", "claude", "antigravity")]
  [string]$DockProvider = "",
  [string]$DockMarkerPath = "",
  [ValidateSet("bottom", "tabs")]
  [string]$DockPlacement = $(if ($env:AI_BATTERY_WIN_DOCK_POSITION) { $env:AI_BATTERY_WIN_DOCK_POSITION } elseif ($env:CLAUDEX_BATTERY_WIN_DOCK_POSITION) { $env:CLAUDEX_BATTERY_WIN_DOCK_POSITION } else { "bottom" })
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
if ($env:AI_BATTERY_HUD_DEBUG_LOG) { Add-Content $env:AI_BATTERY_HUD_DEBUG_LOG "boot dock=$DockWindowHandle placement=$DockPlacement once=$Once mode=$Mode scale=$Scale codexIcon=$CodexIcon" }

function Get-HudConfiguredLanguage {
  if (-not [string]::IsNullOrWhiteSpace($env:AI_BATTERY_LANG)) {
    $envLang = ([string]$env:AI_BATTERY_LANG).Trim().ToLowerInvariant()
    if ($envLang -eq "ko" -or $envLang -eq "en") { return $envLang }
  }
  $dirs = @()
  if ($env:AI_BATTERY_SHARED_USAGE_STATE_DIR) { $dirs += $env:AI_BATTERY_SHARED_USAGE_STATE_DIR }
  if ($env:AI_BATTERY_WINDOWS_STATE_DIR) { $dirs += $env:AI_BATTERY_WINDOWS_STATE_DIR }
  if ($env:AI_BATTERY_STATE_DIR) { $dirs += $env:AI_BATTERY_STATE_DIR }
  if ($env:USERPROFILE) { $dirs += (Join-Path $env:USERPROFILE ".local\state\ai-battery") }
  foreach ($dir in ($dirs | Select-Object -Unique)) {
    try {
      $cfgPath = Join-Path $dir "display-config.json"
      if (Test-Path -LiteralPath $cfgPath) {
        $parsed = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $lang = ([string]$parsed.language).Trim().ToLowerInvariant()
        if ($lang -eq "ko" -or $lang -eq "en") { return $lang }
        if ($lang -eq "auto") { return $null }
      }
    } catch { }
  }
  return $null
}

function Get-HudUiLanguage {
  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:LANGUAGE)) {
    $candidates += ($env:LANGUAGE -split ":")
  } else {
    $configured = Get-HudConfiguredLanguage
    if ($configured) { return $configured }
    foreach ($val in @($env:LC_ALL, $env:LC_MESSAGES, $env:LANG)) {
      if (-not [string]::IsNullOrWhiteSpace($val)) { $candidates += $val }
    }
    try { $candidates += [System.Globalization.CultureInfo]::CurrentUICulture.Name } catch { }
  }
  foreach ($candidate in $candidates) {
    $base = ([string]$candidate).Trim().ToLowerInvariant() -replace '[_@.\-].*$', ''
    if ($base -eq "ko") { return "ko" }
    if ($base -eq "en") { return "en" }
    if ((@("c", "posix") -contains $base) -and (-not [string]::IsNullOrWhiteSpace($env:LANGUAGE))) { return "en" }
  }
  return "en"
}

$script:hudLanguage = Get-HudUiLanguage
function Get-HudUiText([string]$English, [string]$Korean) {
  if ($script:hudLanguage -eq "ko") { return $Korean }
  return $English
}

if (-not [string]::IsNullOrWhiteSpace($BatteryCommandBase64)) {
  try {
    $BatteryCommand = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($BatteryCommandBase64))
  } catch {
    # Fall back to BatteryCommand/env defaults; the HUD can still show an error row.
  }
}

$script:fallbackCliPath = ""
if (-not [string]::IsNullOrWhiteSpace($FallbackCliPathBase64)) {
  try {
    $script:fallbackCliPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($FallbackCliPathBase64))
  } catch {
    $script:fallbackCliPath = ""
  }
}

$script:hudStopScanFailed = $false

function Stop-ExistingHudProcesses([bool]$DockedOnly = $false) {
  $script:hudStopScanFailed = $false
  $currentPid = $PID
  $hudProcesses = @()
  $dockHandlePattern = if ($DockWindowHandle -ne 0) {
    '-DockWindowHandle\s+[''"]?' + [regex]::Escape([string]$DockWindowHandle) + '(?:[''"]|\s|$)'
  } else {
    "-DockWindowHandle"
  }
  try {
    $hudProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop |
      Where-Object {
      $_.ProcessId -ne $currentPid -and
      $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
      $_.CommandLine -and
      $_.CommandLine -like "*ai-battery-hud.ps1*" -and
      $_.CommandLine -notlike "*Start-Process*" -and
      ($(if ($DockedOnly) { $_.CommandLine -match $dockHandlePattern } else { $_.CommandLine -notlike "*-DockWindowHandle*" }))
    })
  } catch {
    $script:hudStopScanFailed = $true
    if ($env:AI_BATTERY_HUD_DEBUG_LOG) {
      try { Add-Content $env:AI_BATTERY_HUD_DEBUG_LOG "stop scan unavailable: $($_.Exception.Message)" } catch { }
    }
    return
  }

  foreach ($hudProcess in $hudProcesses) {
    try {
      Stop-Process -Id $hudProcess.ProcessId -Force -ErrorAction Stop
      Wait-Process -Id $hudProcess.ProcessId -Timeout 3 -ErrorAction SilentlyContinue
    } catch {
      # The process may already have exited.
    }
  }
}

$script:hudDockRequestPathCache = $null
function Get-HudDockRequestPath {
  if ($script:hudDockRequestPathCache) { return $script:hudDockRequestPathCache }
  $root = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "ai-battery"
  } else {
    Join-Path $env:TEMP "ai-battery"
  }
  if (-not (Test-Path -LiteralPath $root)) {
    New-Item -ItemType Directory -Force -Path $root | Out-Null
  }
  $name = if ($DockWindowHandle -ne 0) { "tui-dock-request-$DockWindowHandle.json" } else { "hud-dock-request.json" }
  $script:hudDockRequestPathCache = Join-Path $root $name
  return $script:hudDockRequestPathCache
}

function Get-HudDockHostPath {
  $root = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "ai-battery" } else { Join-Path $env:TEMP "ai-battery" }
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  return Join-Path $root "tui-dock-host-$DockWindowHandle.json"
}

function Write-HudDockHostMarker {
  if ($DockWindowHandle -eq 0) { return }
  try {
    $targetDpi = 0
    $formDpi = 0
    try { $targetDpi = [int][AiBatteryNative]::GetDpiForWindow([IntPtr]::new([Int64]$DockWindowHandle)) } catch { }
    try { if ($form -and $form.Handle -ne [IntPtr]::Zero) { $formDpi = [int][AiBatteryNative]::GetDpiForWindow($form.Handle) } } catch { }
    $marker = @{
      pid = $PID
      hwnd = [Int64]$DockWindowHandle
      at = [datetime]::UtcNow.ToString("o")
      dpiAwareness = [string]$script:hudDpiAwareness
      targetDpi = $targetDpi
      formDpi = $formDpi
      hudDpi = [int]$script:hudDpi
      stripHeight = [int]$script:dockStripHeight
      formHeight = if ($form) { [int]$form.Height } else { 0 }
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Get-HudDockHostPath), $marker, [System.Text.UTF8Encoding]::new($false))
  } catch { }
}

function Remove-HudDockHostMarker {
  if ($DockWindowHandle -eq 0) { return }
  $path = Get-HudDockHostPath
  try {
    if (Test-Path -LiteralPath $path) {
      $marker = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
      if ([int]$marker.pid -eq $PID) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    }
  } catch { }
}

function Test-HudMutexRunning([string]$MutexName = "Local\AiBatteryHud") {
  try {
    $mutex = [System.Threading.Mutex]::OpenExisting($MutexName)
    $mutex.Dispose()
    return $true
  } catch {
    return $false
  }
}

function Request-HudStop {
  if ($DockWindowHandle -eq 0 -and -not (Test-HudMutexRunning)) {
    return $false
  }
  $requestPath = Get-HudDockRequestPath
  try {
    $request = @{ stop = $true; at = [datetime]::UtcNow.ToString("o") } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($requestPath, $request, [System.Text.UTF8Encoding]::new($false))
  } catch {
    return $false
  }

  for ($wait = 0; $wait -lt 40; $wait += 1) {
    Start-Sleep -Milliseconds 150
    if (-not (Test-Path -LiteralPath $requestPath)) { return $true }
    if ($DockWindowHandle -eq 0 -and -not (Test-HudMutexRunning)) {
      Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue
      return $true
    }
  }
  Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue
  return $true
}

if ($StopExisting) {
  if (Request-HudStop) {
    Start-Sleep -Milliseconds 400
  }
  Stop-ExistingHudProcesses
  if (-not $Once) {
    exit 0
  }
} elseif (-not $Once -and $DockWindowHandle -eq 0) {
  # Dock launches must never kill a running HUD: they hand the new dock
  # target to it via the request file below instead.
  Stop-ExistingHudProcesses
}

$script:singleInstanceMutex = $null
if (-not $Once) {
  # A replaced instance we just stopped can hold the mutex handle for a
  # moment after Stop-Process returns; retry briefly before treating the
  # mutex owner as a genuinely running HUD.
  $createdNew = $false
  $mutexAttempts = if ($DockWindowHandle -ne 0) { 3 } else { 20 }
  for ($mutexAttempt = 0; $mutexAttempt -lt $mutexAttempts; $mutexAttempt += 1) {
    $mutexName = if ($DockWindowHandle -ne 0) { "Local\AiBatteryTuiStatusline_$DockWindowHandle" } else { "Local\AiBatteryHud" }
    $script:singleInstanceMutex = [System.Threading.Mutex]::new($true, $mutexName, [ref]$createdNew)
    if ($createdNew) { break }
    $script:singleInstanceMutex.Dispose()
    $script:singleInstanceMutex = $null
    Start-Sleep -Milliseconds 150
  }
  if (-not $createdNew -and $DockWindowHandle -ne 0) {
    # A HUD is already running: ask it to adopt this dock target.
    $requestPath = Get-HudDockRequestPath
    $requestWritten = $false
    try {
      $request = @{
        hwnd = [Int64]$DockWindowHandle
        placement = $DockPlacement
        session = [Int64]$DockSession
        ownerPid = [int]$DockOwnerPid
        provider = $DockProvider
        markerPath = $DockMarkerPath
        at = [datetime]::UtcNow.ToString("o")
      } | ConvertTo-Json -Compress
      [System.IO.File]::WriteAllText($requestPath, $request, [System.Text.UTF8Encoding]::new($false))
      $requestWritten = $true
    } catch {
      # If the request cannot be written, fall through to the takeover check.
    }

    # A healthy HUD (docked or floating) consumes the request within a tick or
    # two. If it is still on disk the mutex owner is a zombie (e.g. an
    # orphaned instance from a killed session): replace it.
    $consumed = $false
    if ($requestWritten) {
      for ($wait = 0; $wait -lt 14; $wait += 1) {
        Start-Sleep -Milliseconds 150
        if (-not (Test-Path -LiteralPath $requestPath)) { $consumed = $true; break }
      }
    }
    if (-not $consumed) {
      Stop-ExistingHudProcesses $true
      Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue
      for ($mutexAttempt = 0; $mutexAttempt -lt 20; $mutexAttempt += 1) {
        $script:singleInstanceMutex = [System.Threading.Mutex]::new($true, $mutexName, [ref]$createdNew)
        if ($createdNew) { break }
        $script:singleInstanceMutex.Dispose()
        $script:singleInstanceMutex = $null
        Start-Sleep -Milliseconds 150
      }
    }
  }
  if (-not $createdNew) {
    exit 0
  }
}

function Release-SingleInstance {
  if ($script:singleInstanceMutex) {
    try {
      $script:singleInstanceMutex.ReleaseMutex()
    } catch {
      # Already released.
    }
    $script:singleInstanceMutex.Dispose()
    $script:singleInstanceMutex = $null
  }
}

function Get-HudStatePath {
  $root = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "ai-battery"
  } else {
    Join-Path $env:TEMP "ai-battery"
  }
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  return Join-Path $root "hud-position.json"
}

function Get-HudSourceId {
  if ($UseWsl) { return "wsl" }
  return "windows"
}

function Get-HudSnapshotPath {
  $root = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "ai-battery"
  } else {
    Join-Path $env:TEMP "ai-battery"
  }
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  return Join-Path $root "hud-snapshot.json"
}

function Get-HudSnapshotCandidatePaths {
  $root = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "ai-battery"
  } else {
    Join-Path $env:TEMP "ai-battery"
  }
  return @(
    (Join-Path $root "hud-snapshot.json"),
    (Join-Path $root "hud-snapshot-windows.json"),
    (Join-Path $root "hud-snapshot-wsl.json")
  )
}

function Get-LegacyHudStatePath {
  $root = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "claudex-battery"
  } else {
    Join-Path $env:TEMP "claudex-battery"
  }
  return Join-Path $root "hud-position.json"
}

$script:hudAnchorX = "left"
$script:hudAnchorY = "top"
$script:codexRowVisible = $true
$script:claudeRowVisible = $true

function Write-HudTextAtomic([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tempPath = "$Path.$PID.$([guid]::NewGuid().ToString('N').Substring(0, 8).ToLowerInvariant()).tmp"
  try {
    [System.IO.File]::WriteAllText($tempPath, $Text, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $tempPath -Destination $Path -Force
  } catch {
    Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
    throw
  }
}

function Signal-HudReady {
  if ([string]::IsNullOrWhiteSpace($ReadyPath)) { return }
  try {
    $payload = @{
      Ready = $true
      Pid = $PID
      At = [datetime]::UtcNow.ToString("o")
      Mode = $Mode
    } | ConvertTo-Json -Compress
    Write-HudTextAtomic $ReadyPath $payload
  } catch {
    # Readiness is diagnostic only.
  }
}

function Read-HudPlacement {
  foreach ($path in @((Get-HudStatePath), (Get-LegacyHudStatePath))) {
    try {
      if (-not (Test-Path $path)) { continue }
      $state = Get-Content $path -Raw | ConvertFrom-Json
      if ($null -ne $state.X -and $null -ne $state.Y) {
        return $state
      }
    } catch {
      # Try the next state path.
    }
  }
  return $null
}

function Read-HudPosition {
  $state = Read-HudPlacement
  if (-not $state) { return $null }
  return [System.Drawing.Point]::new([int]$state.X, [int]$state.Y)
}

function Write-HudPosition($Point) {
  try {
    $width = $null
    $height = $null
    if ($form -and -not $form.IsDisposed) {
      $width = [int]$form.Width
      $height = [int]$form.Height
    }
    $payload = @{
      X = [int]$Point.X
      Y = [int]$Point.Y
      Width = $width
      Height = $height
      Scale = [double]$script:hudUserScale
    } | ConvertTo-Json -Compress
    Write-HudTextAtomic (Get-HudStatePath) $payload
  } catch {
    # Position persistence is helpful but not required for the HUD to run.
  }
}

function Get-SnapshotAgeSeconds($Snapshot) {
  if (-not $Snapshot -or -not $Snapshot.generatedAt) { return $null }
  try {
    return [math]::Max(0, [int](([datetime]::UtcNow - ([datetime]$Snapshot.generatedAt).ToUniversalTime()).TotalSeconds))
  } catch {
    return $null
  }
}

function Read-HudSnapshot {
  $maxAge = if ($env:AI_BATTERY_HUD_CACHE_SECONDS) { [int]$env:AI_BATTERY_HUD_CACHE_SECONDS } else { 900 }
  $best = $null
  $bestTime = [datetime]::MinValue
  foreach ($path in (Get-HudSnapshotCandidatePaths)) {
    try {
      if (-not (Test-Path -LiteralPath $path)) { continue }
      $snapshot = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
      $age = Get-SnapshotAgeSeconds $snapshot
      if ($null -eq $age -or $age -gt $maxAge) { continue }
      $generated = ([datetime]$snapshot.generatedAt).ToUniversalTime()
      if ($generated -ge $bestTime) {
        $best = $snapshot
        $bestTime = $generated
      }
    } catch {
      # Cached data is optional.
    }
  }
  return $best
}

function Read-InitialHudSnapshot {
  if ([string]::IsNullOrWhiteSpace($InitialJsonBase64)) { return $null }
  try {
    $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($InitialJsonBase64))
    if ([string]::IsNullOrWhiteSpace($json)) { return $null }
    return $json | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Write-HudSnapshot($Snapshot) {
  try {
    if (-not $Snapshot) { return }
    $Snapshot | Add-Member -NotePropertyName "hudSource" -NotePropertyValue (Get-HudSourceId) -Force
    $payload = $Snapshot | ConvertTo-Json -Depth 20 -Compress
    Write-HudTextAtomic (Get-HudSnapshotPath) $payload
  } catch {
    # The HUD can still run without a warm-start cache.
  }
}

$script:initialHudSnapshot = Read-InitialHudSnapshot

. (Join-Path $PSScriptRoot "native.ps1")

. (Join-Path $PSScriptRoot "snapshot.ps1")

if ($Once) {
  $texts = Get-Texts
  foreach ($row in $texts.Rows) { Write-Output "$($row.Parts.Prefix)[battery]$($row.Parts.Suffix)" }
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if (-not ("AiBatteryHudForm" -as [type])) {
  # Borderless WinForms windows still inherit Win32 SM_CXMINTRACK (~136px at 100% DPI),
  # which stretches slim vertical rail HUDs far wider than their content. Override
  # WM_GETMINMAXINFO so both the HUD and its transparent hit-test form can shrink to fit.
  $hudFormCode = @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class AiBatteryHudForm : Form {
  private const int WM_GETMINMAXINFO = 0x0024;
  private const int WM_MOUSEWHEEL = 0x020A;
  private const int MK_CONTROL = 0x0008;
  public event Action<int> HudCtrlWheel;
  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int X;
    public int Y;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct MINMAXINFO {
    public POINT ptReserved;
    public POINT ptMaxSize;
    public POINT ptMaxPosition;
    public POINT ptMinTrackSize;
    public POINT ptMaxTrackSize;
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_MOUSEWHEEL) {
      long wp = m.WParam.ToInt64();
      int keys = (int)(wp & 0xFFFF);
      if ((keys & MK_CONTROL) != 0) {
        int delta = (short)((wp >> 16) & 0xFFFF);
        var handler = HudCtrlWheel;
        if (handler != null) {
          handler(delta);
          m.Result = IntPtr.Zero;
          return;
        }
      }
    }
    base.WndProc(ref m);
    if (m.Msg == WM_GETMINMAXINFO && m.LParam != IntPtr.Zero) {
      MINMAXINFO mmi = (MINMAXINFO)Marshal.PtrToStructure(m.LParam, typeof(MINMAXINFO));
      mmi.ptMinTrackSize.X = 1;
      mmi.ptMinTrackSize.Y = 1;
      Marshal.StructureToPtr(mmi, m.LParam, false);
    }
  }
}
"@
  try {
    $hudFormRefs = @(
      [System.Windows.Forms.Form].Assembly.Location,
      [System.Windows.Forms.Message].Assembly.Location,
      [System.Drawing.Point].Assembly.Location,
      [System.ComponentModel.Component].Assembly.Location
    ) | Where-Object {
      -not [string]::IsNullOrWhiteSpace($_) -and
      @("System.dll", "mscorlib.dll") -notcontains ([System.IO.Path]::GetFileName($_))
    } | Select-Object -Unique
    Add-Type -TypeDefinition $hudFormCode -ReferencedAssemblies $hudFormRefs
  } catch {
    # Fall back to standard Form if dynamic type compilation is unavailable.
  }
}
function New-HudForm {
  if ("AiBatteryHudForm" -as [type]) {
    return New-Object AiBatteryHudForm
  }
  return New-Object System.Windows.Forms.Form
}
try {
  [System.Windows.Forms.Application]::SetHighDpiMode([System.Windows.Forms.HighDpiMode]::PerMonitorV2) | Out-Null
} catch {
  # Windows PowerShell/.NET Framework does not expose SetHighDpiMode; the
  # native DPI awareness call above covers that runtime.
}
[System.Windows.Forms.Application]::EnableVisualStyles()
try {
  [System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)
} catch {
  # The default is already GDI text rendering on older WinForms.
}

$script:hudUserScale = 1.0
if ($DockWindowHandle -eq 0) {
  if ($Scale -gt 0) {
    $script:hudUserScale = [math]::Round([math]::Max(0.5, [math]::Min(3.0, [double]$Scale)), 2)
  } elseif ($Position -eq "saved") {
    $savedForScale = Read-HudPlacement
    if ($savedForScale -and $null -ne $savedForScale.Scale) {
      try {
        $parsedSavedScale = [double]$savedForScale.Scale
        if (-not [double]::IsNaN($parsedSavedScale) -and -not [double]::IsInfinity($parsedSavedScale) -and $parsedSavedScale -ge 0.5 -and $parsedSavedScale -le 3.0) {
          $script:hudUserScale = [math]::Round($parsedSavedScale, 2)
        }
      } catch { }
    }
  }
}
$script:hudCodexIconMode = ([string]$CodexIcon).Trim().ToLowerInvariant()

. (Join-Path $PSScriptRoot "rendering.ps1")

if ($Mode -eq "tray") {
  $context = [System.Windows.Forms.ApplicationContext]::new()
  $trayFont = [System.Drawing.Font]::new("Segoe UI", 9, [System.Drawing.FontStyle]::Regular)
  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $menu.Font = $trayFont
  $codexRow = New-StatusMenuRow $trayFont
  $claudeRow = New-StatusMenuRow $trayFont
  $menu.Items.Add($codexRow.Host) | Out-Null
  $menu.Items.Add($claudeRow.Host) | Out-Null
  $antigravityRow = New-StatusMenuRow $trayFont
  $menu.Items.Add($antigravityRow.Host) | Out-Null
  $trayRows = @{ codex = $codexRow; claude = $claudeRow; antigravity = $antigravityRow }
  $menu.Items.Add("-") | Out-Null
  $refreshItem = $menu.Items.Add("Refresh")
  $exitItem = $menu.Items.Add("Exit")

  $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
  $notifyIcon.ContextMenuStrip = $menu
  $notifyIcon.Visible = $true
  $notifyIcon.Text = "AI Battery"
  $script:currentTrayIcon = $null
  $script:lastBalloonText = "AI Battery"

  function Set-SingleNotifyIcon($Texts) {
    $trayPercent = Select-TrayPercent $Texts
    $newIcon = New-SingleBatteryTrayIcon $trayPercent
    $oldIcon = $script:currentTrayIcon
    $notifyIcon.Icon = $newIcon
    $script:currentTrayIcon = $newIcon
    if ($oldIcon) { $oldIcon.Dispose() }

    $shortParts = @()
    foreach ($row in $Texts.Rows) {
      $shortParts += $(if ($null -ne $row.Result.percentRemaining) { "$($row.Name) $($row.Result.percentRemaining)%" } else { "$($row.Name) --%" })
    }
    $notifyIcon.Text = Limit-Text "AI Battery: $($shortParts -join ', ')" 63
  }

  function Update-Tray {
    try {
      $texts = Get-Texts
      foreach ($entry in $trayRows.Values) { $entry.Host.Visible = $false }
      $lines = @()
      $index = 0
      foreach ($row in $texts.Rows) {
        $entry = $trayRows[$row.Provider]
        if (-not $entry) { continue }
        $entry.Host.Visible = $true
        $menu.Items.Remove($entry.Host)
        $menu.Items.Insert($index, $entry.Host)
        Set-StatusMenuRow $entry $row.Parts
        $lines += Get-LineText $row.Parts
        $index += 1
      }
      Set-SingleNotifyIcon $texts
      $script:lastBalloonText = $lines -join "`n"
    } catch {
      $codexRow.Host.Visible = $true
      $claudeRow.Host.Visible = $true
      $antigravityRow.Host.Visible = $false
      Set-StatusMenuRow $codexRow @{
        Prefix = "Codex  "
        Percent = $null
        PercentText = "?"
        ResetText = ""
        WeekText = ""
        ExtraText = "unavailable"
        Running = $false
        TextColor = [System.Drawing.Color]::FromArgb(255, 92, 92)
      }
      Set-StatusMenuRow $claudeRow @{
        Prefix = "Claude "
        Percent = $null
        PercentText = "?"
        ResetText = ""
        WeekText = ""
        ExtraText = ""
        Running = $false
        TextColor = [System.Drawing.Color]::FromArgb(145, 145, 145)
      }
      $newIcon = New-SingleBatteryTrayIcon $null
      $oldIcon = $script:currentTrayIcon
      $notifyIcon.Icon = $newIcon
      $script:currentTrayIcon = $newIcon
      if ($oldIcon) { $oldIcon.Dispose() }
      $notifyIcon.Text = "AI Battery unavailable"
      $script:lastBalloonText = "AI Battery unavailable"
    }
  }

  $refreshItem.add_Click({ Update-Tray })
  $exitItem.add_Click({
    $notifyIcon.Visible = $false
    Dispose-StatusMenuRow $codexRow
    Dispose-StatusMenuRow $claudeRow
    Dispose-StatusMenuRow $antigravityRow
    if ($notifyIcon.Icon) { $notifyIcon.Icon.Dispose() }
    $notifyIcon.Dispose()
    $trayFont.Dispose()
    Release-SingleInstance
    $context.ExitThread()
  })
  $openMenu = {
    param($sender, $event)
    if ($event.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
      Update-Tray
      $menu.Show([System.Windows.Forms.Cursor]::Position)
    }
  }
  $notifyIcon.add_MouseClick($openMenu)

  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = [math]::Max(1, $Interval) * 1000
  $timer.add_Tick({ Update-Tray })
  Update-Tray
  $timer.Start()
  Signal-HudReady
  [System.Windows.Forms.Application]::Run($context)
  Release-SingleInstance
  exit 0
}

$script:dockTuiStatusline = ($DockWindowHandle -ne 0)
$script:hudCustomLayout = if ($script:dockTuiStatusline) { "dock" } elseif ($Mode -eq "rail") { "rail" } elseif (@("icon", "horizontal") -contains $Mode) { "icon" } else { "stack" }
$script:hudHorizontalPanel = ($script:hudCustomLayout -eq "icon") -or ($script:hudCustomLayout -eq "rail")
$script:latestHudTexts = $null
$script:hudHorizontalMessage = "AI Battery starting..."
$script:dockPlacementMode = $DockPlacement
$script:dockStripHeight = if ($script:dockTuiStatusline) { Scale-HudValue 20 } else { 0 }
$script:dockJoinOverlap = if ($script:dockTuiStatusline -and $script:dockPlacementMode -eq "bottom") { [math]::Max(1, (Scale-HudValue 8)) } else { 0 }
$script:dockHorizontalInset = 0
$script:dockLeftOpticalInset = 1
$script:dockSquareCorners = $false
$script:dockTuiResponsiveLayoutName = ""
$script:dockTuiResponsiveThresholds = ""
$script:dockOuterBorderColor = [System.Drawing.Color]::FromArgb(72, 72, 72)
$form = New-HudForm
Enable-HudDoubleBuffering $form
$form.Text = "AI Battery"
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Width = if ($script:hudCustomLayout -eq "rail") { Scale-HudValue 38 } else { Scale-HudValue $Width }
$form.Height = if ($script:dockTuiStatusline) { $script:dockStripHeight + $script:dockJoinOverlap } elseif ($script:hudCustomLayout -eq "rail") { Scale-HudValue 140 } elseif ($script:hudHorizontalPanel) { Scale-HudValue 34 } elseif ($Mode -eq "floating") { Scale-HudValue 44 } elseif ($Mode -eq "statusline") { Scale-HudValue 44 } else { Scale-HudValue 54 }
$script:hudTwoRowHeight = Scale-HudValue 44
$script:hudOneRowHeight = [math]::Max((Scale-HudValue 20), $script:hudTwoRowHeight - (Scale-HudValue 18))
$form.TopMost = ($DockWindowHandle -eq 0)
$form.ShowInTaskbar = $false
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.Padding = [System.Windows.Forms.Padding]::new(0)
$script:hudTransparentSurface = if ($script:dockTuiStatusline) { $false } else { Test-HudTransparentSurface }
$script:hudContrastBackdrop = Test-HudContrastBackdrop
$script:hudChromeBackColor = if ($script:dockTuiStatusline) {
  [System.Drawing.Color]::FromArgb(12, 12, 12)
} elseif ($script:hudDarkText) {
  [System.Drawing.Color]::FromArgb(244, 244, 248)
} else {
  [System.Drawing.Color]::FromArgb(24, 24, 24)
}
if ($script:hudTransparentSurface) {
  $transparentBackColor = if ($script:hudDarkText) {
    [System.Drawing.Color]::FromArgb(254, 254, 254)
  } else {
    [System.Drawing.Color]::FromArgb(18, 18, 18)
  }
  $form.BackColor = $transparentBackColor
  $form.TransparencyKey = $transparentBackColor
} else {
  $form.BackColor = $script:hudChromeBackColor
}
$script:hudSurfaceBackColor = if ($script:hudTransparentSurface) {
  $form.BackColor
} else {
  $script:hudChromeBackColor
}
$script:hudStackBackColor = if ($script:dockTuiStatusline) {
  $script:hudChromeBackColor
} elseif ($script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
  $script:hudChromeBackColor
} else {
  $script:hudSurfaceBackColor
}
$form.Opacity = if ($script:dockTuiStatusline) {
  1.0
} else {
  [math]::Max(0.2, [math]::Min(1.0, $Opacity))
}

function New-HudMainFont {
  if ($script:dockTuiStatusline) {
    # Use explicit physical pixels for the dock strip. Windows PowerShell's
    # WinForms host otherwise keeps the 96-DPI font after a monitor move.
    return [System.Drawing.Font]::new(
      "Cascadia Mono",
      [single](Scale-HudValue 12),
      [System.Drawing.FontStyle]::Regular,
      [System.Drawing.GraphicsUnit]::Pixel
    )
  }
  $basePt = if ($Mode -eq "statusline") { 8.5 } else { 9.0 }
  $scaledPt = [single][math]::Max(5.5, ($basePt * (Clamp-HudUserScale $script:hudUserScale)))
  return [System.Drawing.Font]::new("Segoe UI", $scaledPt, [System.Drawing.FontStyle]::Regular)
}

function New-HudSymbolFont {
  if ($script:dockTuiStatusline) {
    return [System.Drawing.Font]::new(
      "Cascadia Mono",
      [single](Scale-HudValue 16),
      [System.Drawing.FontStyle]::Regular,
      [System.Drawing.GraphicsUnit]::Pixel
    )
  }
  $basePt = if ($Mode -eq "statusline") { 11.5 } else { 12.0 }
  $scaledPt = [single][math]::Max(7.0, ($basePt * (Clamp-HudUserScale $script:hudUserScale)))
  return [System.Drawing.Font]::new("Cascadia Mono", $scaledPt, [System.Drawing.FontStyle]::Regular)
}

$font = New-HudMainFont
$symbolFont = New-HudSymbolFont
$menuFont = [System.Drawing.Font]::new("Segoe UI", 9, [System.Drawing.FontStyle]::Regular)

$panel = New-Object System.Windows.Forms.TableLayoutPanel
Enable-HudDoubleBuffering $panel
$panel.Dock = [System.Windows.Forms.DockStyle]::Fill
$panel.RowCount = $(if ($script:dockTuiStatusline) { 1 } else { 3 })
$panel.ColumnCount = 1
$panel.GrowStyle = [System.Windows.Forms.TableLayoutPanelGrowStyle]::FixedSize
$panel.Padding = if ($script:dockTuiStatusline) {
  New-HudPadding 8 2 2 2
} elseif (@("floating", "statusline", "icon", "rail", "horizontal") -contains $Mode) {
  New-HudPadding 6 4 2 3
} else {
  New-HudPadding 10 7 10 6
}
$panel.BackColor = $script:hudStackBackColor
$panel.RowStyles.Add([System.Windows.Forms.RowStyle]::new([System.Windows.Forms.SizeType]::Percent, $(if ($script:dockTuiStatusline) { 100 } else { 50 }))) | Out-Null
if (-not $script:dockTuiStatusline) {
  $panel.RowStyles.Add([System.Windows.Forms.RowStyle]::new([System.Windows.Forms.SizeType]::Percent, 50)) | Out-Null
  $panel.RowStyles.Add([System.Windows.Forms.RowStyle]::new([System.Windows.Forms.SizeType]::Absolute, 0)) | Out-Null
}
$panel.ColumnStyles.Add([System.Windows.Forms.ColumnStyle]::new([System.Windows.Forms.SizeType]::Percent, 100)) | Out-Null

function New-HudRow {
  $row = New-Object System.Windows.Forms.FlowLayoutPanel
  Enable-HudDoubleBuffering $row
  $row.Dock = [System.Windows.Forms.DockStyle]::Fill
  $row.FlowDirection = [System.Windows.Forms.FlowDirection]::LeftToRight
  $row.WrapContents = $false
  $row.Margin = [System.Windows.Forms.Padding]::new(0)
  $row.Padding = [System.Windows.Forms.Padding]::new(0)
  $row.BackColor = if ($null -ne $script:hudStackBackColor) { $script:hudStackBackColor } else { $script:hudSurfaceBackColor }
  return $row
}

function New-HudLabel([int]$RightMargin = 0) {
  $label = New-Object System.Windows.Forms.Label
  $label.AutoSize = $false
  $label.Width = 0
  $label.Height = Scale-HudValue 18
  $label.Font = $font
  $label.UseCompatibleTextRendering = $false
  $label.BackColor = if ($null -ne $script:hudStackBackColor) { $script:hudStackBackColor } else { $script:hudSurfaceBackColor }
  $label.Margin = New-HudPadding 0 0 $RightMargin 0
  $label.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
  return $label
}

function New-HudIconBox {
  $box = New-Object System.Windows.Forms.PictureBox
  $box.Width = Scale-HudValue 40
  $box.Height = Scale-HudValue 18
  $box.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
  $box.BackColor = if ($null -ne $script:hudStackBackColor) { $script:hudStackBackColor } else { $script:hudSurfaceBackColor }
  $box.ForeColor = Get-HudBatteryTextColor $true
  $box.Margin = New-HudPadding 0 0 2 0
  $box.add_Paint({
    param($sender, $event)
    $text = [string]$sender.AccessibleName
    if ([string]::IsNullOrWhiteSpace($text)) { return }

    $drawFont = $null
    $disposeDrawFont = $false
    try {
      $drawFont = $font
      if (-not $drawFont) {
        $drawFont = [System.Drawing.Font]::new("Segoe UI", 9, [System.Drawing.FontStyle]::Regular)
        $disposeDrawFont = $true
      }
      $rect = [System.Drawing.Rectangle]::new(
        (Scale-HudValue 2),
        0,
        [math]::Max(1, $sender.Width - (Scale-HudValue 4)),
        $sender.Height
      )
      $flags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor
        [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor
        [System.Windows.Forms.TextFormatFlags]::SingleLine -bor
        [System.Windows.Forms.TextFormatFlags]::NoPadding
      [System.Windows.Forms.TextRenderer]::DrawText($event.Graphics, $text, $drawFont, $rect, $sender.ForeColor, $flags)
    } finally {
      if ($disposeDrawFont -and $drawFont) { $drawFont.Dispose() }
    }
  })
  return $box
}

function New-HudLineIconBox {
  $box = New-Object System.Windows.Forms.PictureBox
  $box.Width = Scale-HudValue 21
  $box.Height = Scale-HudValue 18
  $box.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::CenterImage
  $box.BackColor = $script:hudSurfaceBackColor
  $box.Margin = New-HudPadding 3 0 0 0
  return $box
}

function New-HudDivider {
  $divider = New-Object System.Windows.Forms.Panel
  $divider.AutoSize = $false
  $divider.Width = Scale-HudValue 1
  $divider.Height = Scale-HudValue 12
  $divider.BackColor = Get-DividerColor
  $divider.Margin = New-HudPadding 4 3 4 3
  return $divider
}

function Draw-TuiSegment($Graphics, [string]$Value, $Color, [ref]$X, [int]$Y, $DrawFont) {
  if ([string]::IsNullOrEmpty($Value)) { return }
  $flags = [System.Windows.Forms.TextFormatFlags]::NoPadding -bor
    [System.Windows.Forms.TextFormatFlags]::NoPrefix -bor
    [System.Windows.Forms.TextFormatFlags]::SingleLine
  [System.Windows.Forms.TextRenderer]::DrawText(
    $Graphics,
    $Value,
    $DrawFont,
    [System.Drawing.Point]::new([int]$X.Value, $Y),
    $Color,
    $flags
  )
  $size = [System.Windows.Forms.TextRenderer]::MeasureText(
    $Value,
    $DrawFont,
    [System.Drawing.Size]::new(4096, 64),
    $flags
  )
  $X.Value = [int]$X.Value + [int]$size.Width
}

function Get-TuiTextWidth([string]$Value, $DrawFont) {
  if ([string]::IsNullOrEmpty($Value)) { return 0 }
  $flags = [System.Windows.Forms.TextFormatFlags]::NoPadding -bor
    [System.Windows.Forms.TextFormatFlags]::NoPrefix -bor
    [System.Windows.Forms.TextFormatFlags]::SingleLine
  $size = [System.Windows.Forms.TextRenderer]::MeasureText(
    $Value,
    $DrawFont,
    [System.Drawing.Size]::new(4096, 64),
    $flags
  )
  return [int]$size.Width
}

function Get-TuiProviderDisplayValues($Result, [string]$Name, [int]$BarWidth, [bool]$ShowWindows, [bool]$PrimaryOnly = $false) {
  $percent = if ($Result -and $Result.ok -and $null -ne $Result.percentRemaining) { [int]$Result.percentRemaining } else { $null }
  $values = [ordered]@{
    Prefix = $Name + " "
    Bar = ([string][char]0x275A) * $BarWidth
    Percent = $(if ($null -ne $percent) { " $percent%" } else { " --%" })
    Primary = ""
    Secondary = ""
  }
  if ($ShowWindows -and $Result -and $Result.primary) {
    $primaryLabel = Get-WindowText $Result.primary.windowMinutes
    if ($Result.provider -eq "antigravity" -and -not $Result.primary.windowMinutes -and $Result.primary.id) {
      $primaryLabel = [string]$Result.primary.id
    }
    $values.Primary = "$primaryLabel  $(Get-ResetClock $Result.primary)"
  }
  if ($ShowWindows -and -not $PrimaryOnly -and $Result -and $Result.secondary -and $null -ne $Result.secondary.remainingPercent) {
    $values.Secondary = "$(Get-WindowText $Result.secondary.windowMinutes)  $([int]$Result.secondary.remainingPercent)%"
    if ($Result.secondary.remainingPercent -le 10 -and -not $Result.secondary.resetPassed) {
      $values.Secondary += " $(Get-ResetClock $Result.secondary)"
    }
  }
  return [PSCustomObject]$values
}

function Get-TuiProviderDisplayWidth($Result, [string]$Name, $DrawFont, [int]$BarWidth, [bool]$ShowWindows, [bool]$PrimaryOnly = $false) {
  $values = Get-TuiProviderDisplayValues $Result $Name $BarWidth $ShowWindows $PrimaryOnly
  $width = (Get-TuiTextWidth $values.Prefix $DrawFont) +
    (Get-TuiTextWidth $values.Bar $DrawFont) +
    (Get-TuiTextWidth $values.Percent $DrawFont)
  $metricDivider = "  $([char]0x2502)  "
  if ($values.Primary) {
    $width += (Get-TuiTextWidth $metricDivider $DrawFont) + (Get-TuiTextWidth $values.Primary $DrawFont)
  }
  if ($values.Secondary) {
    $width += (Get-TuiTextWidth $metricDivider $DrawFont) + (Get-TuiTextWidth $values.Secondary $DrawFont)
  }
  return $width
}

function Get-DockedTuiResponsiveLayout($Results, $DrawFont, [int]$AvailableWidth) {
  # Match the text TUI: 10/5 cells with both windows, 5 cells with 5h only,
  # then 10/5/4-cell summaries. Each stage must fit its actual content.
  $candidates = @(
    [PSCustomObject]@{ Name = "full"; BarWidth = 10; ShowWindows = $true },
    [PSCustomObject]@{ Name = "metrics-half"; BarWidth = 5; ShowWindows = $true },
    [PSCustomObject]@{ Name = "primary-half"; BarWidth = 5; ShowWindows = $true; PrimaryOnly = $true },
    [PSCustomObject]@{ Name = "summary-full"; BarWidth = 10; ShowWindows = $false },
    [PSCustomObject]@{ Name = "summary-half"; BarWidth = 5; ShowWindows = $false },
    [PSCustomObject]@{ Name = "summary-min"; BarWidth = 4; ShowWindows = $false }
  )
  $providerDividerWidth = [math]::Max(0, @($Results).Count - 1) * (Get-TuiTextWidth "  $([char]0x2503)  " $DrawFont)
  $requiredWidths = @()
  foreach ($candidate in $candidates) {
    $required = $providerDividerWidth
    foreach ($result in $Results) {
      $required += Get-TuiProviderDisplayWidth $result (Get-ProviderLabel $result.provider) $DrawFont $candidate.BarWidth $candidate.ShowWindows ([bool]$candidate.PrimaryOnly)
    }
    $requiredWidths += $required
  }

  $script:dockTuiResponsiveThresholds = $requiredWidths -join ","
  for ($i = 0; $i -lt $candidates.Count; $i += 1) {
    if ($AvailableWidth -ge $requiredWidths[$i]) { return $candidates[$i] }
  }
  return $candidates[-1]
}

function Draw-TuiProvider($Graphics, $Result, [string]$Name, [ref]$X, [int]$Y, $DrawFont, $Layout) {
  $running = Get-DockedTuiProviderRunning $Result $Name
  $textColor = if ($running) { [System.Drawing.Color]::FromArgb(255, 255, 255) } else { [System.Drawing.Color]::FromArgb(125, 125, 125) }
  $dividerColor = [System.Drawing.Color]::FromArgb(105, 105, 105)
  $percent = if ($Result -and $Result.ok -and $null -ne $Result.percentRemaining) { [int]$Result.percentRemaining } else { $null }
  $clamped = if ($null -ne $percent) { [math]::Max(0, [math]::Min(100, $percent)) } else { 0 }
  $barWidth = [math]::Max(1, [int]$Layout.BarWidth)
  $filled = if ($null -ne $percent) { [int][math]::Round(($clamped / 100.0) * $barWidth) } else { 0 }
  if ($clamped -gt 0 -and $filled -eq 0) { $filled = 1 }
  $barGlyph = [string][char]0x275A
  $values = Get-TuiProviderDisplayValues $Result $Name $barWidth ([bool]$Layout.ShowWindows) ([bool]$Layout.PrimaryOnly)

  Draw-TuiSegment $Graphics $values.Prefix $textColor $X $Y $DrawFont
  $barStart = [int]$X.Value
  Draw-TuiSegment $Graphics $values.Bar ([System.Drawing.Color]::FromArgb(82, 82, 82)) $X $Y $DrawFont
  if ($filled -gt 0) {
    $overlayValue = $barStart
    $overlayX = [ref]$overlayValue
    Draw-TuiSegment $Graphics ($barGlyph * $filled) (Get-PercentColor $percent) $overlayX $Y $DrawFont
  }
  Draw-TuiSegment $Graphics $values.Percent $textColor $X $Y $DrawFont

  if ($values.Primary) {
    Draw-TuiSegment $Graphics "  $([char]0x2502)  " $dividerColor $X $Y $DrawFont
    Draw-TuiSegment $Graphics $values.Primary $textColor $X $Y $DrawFont
  }
  if ($values.Secondary) {
    Draw-TuiSegment $Graphics "  $([char]0x2502)  " $dividerColor $X $Y $DrawFont
    Draw-TuiSegment $Graphics $values.Secondary $textColor $X $Y $DrawFont
  }
}

function Get-DockedTuiProviderRunning($Result, [string]$Name) {
  if ($script:dockTuiStatusline -and $script:dockSessionTrackingEnabled) {
    $provider = if ($Result -and $Result.provider) { $Result.provider } else { $Name }
    return Test-DockProviderActiveForTarget $provider ([Int64]$script:dockTargetHandle)
  }
  return [bool]($Result -and $Result.running)
}

function Draw-DockedTuiStatusline($Graphics, [int]$Width, [int]$Height) {
  $snapshot = $script:latestSnapshot
  if (-not $snapshot -or -not $snapshot.results) { return }
  $xValue = Scale-HudValue 15
  $x = [ref]$xValue
  $rightPadding = Scale-HudValue 10
  $availableWidth = [math]::Max(1, $Width - $xValue - $rightPadding)
  $layout = Get-DockedTuiResponsiveLayout $snapshot.results $font $availableWidth
  if ($script:dockTuiResponsiveLayoutName -ne $layout.Name) {
    $script:dockTuiResponsiveLayoutName = $layout.Name
    if (Get-Command Write-HudDockDebug -ErrorAction SilentlyContinue) {
      Write-HudDockDebug "dock responsive layout -> $($layout.Name) width=$availableWidth thresholds=$script:dockTuiResponsiveThresholds"
    }
  }
  $visibleTop = [math]::Max(0, [int]$script:dockJoinOverlap - (Scale-HudValue 2))
  $visibleHeight = [math]::Max(1, $Height - $visibleTop)
  $y = $visibleTop + [math]::Max(0, [int][math]::Floor(($visibleHeight - $font.Height) / 2) - 1)
  $index = 0
  foreach ($result in $snapshot.results) {
    if ($index -gt 0) { Draw-TuiSegment $Graphics "  $([char]0x2503)  " ([System.Drawing.Color]::FromArgb(150, 150, 150)) $x $y $font }
    Draw-TuiProvider $Graphics $result (Get-ProviderLabel $result.provider) $x $y $font $layout
    $index += 1
  }
}

$script:dockTuiRenderKey = $null

function Get-DockedTuiRenderKey($Snapshot) {
  if (-not $Snapshot -or -not $Snapshot.results) { return "empty" }
  $parts = @()
  foreach ($result in $Snapshot.results) {
    $name = $result.provider
    if (-not $result) { $parts += "$name`:missing"; continue }
    $primary = if ($result.primary) {
      $primaryLabel = Get-WindowText $result.primary.windowMinutes
      if ($result.provider -eq "antigravity" -and -not $result.primary.windowMinutes -and $result.primary.id) {
        $primaryLabel = [string]$result.primary.id
      }
      "${primaryLabel}:$(Get-ResetClock $result.primary)"
    } else { "" }
    $secondary = if ($result.secondary) {
      "$($result.secondary.windowMinutes):$($result.secondary.remainingPercent):$($result.secondary.resetPassed):$(Get-ResetClock $result.secondary)"
    } else { "" }
    $running = Get-DockedTuiProviderRunning $result $name
    $parts += "$name`:$running`:$($result.ok):$($result.percentRemaining):$primary`:$secondary"
  }
  return $parts -join "|"
}

function Invalidate-DockedTuiIfChanged($Snapshot) {
  if (-not $script:dockTuiPaintPanel) { return }
  $nextKey = Get-DockedTuiRenderKey $Snapshot
  if ($script:dockTuiRenderKey -eq $nextKey) { return }
  $script:dockTuiRenderKey = $nextKey
  $script:dockTuiPaintPanel.Invalidate()
}

function Draw-DockedTuiOuterBorder($Graphics, [int]$Width, [int]$Height) {
  if (-not (Test-DockBottomPlacement) -or $Width -lt 4 -or $Height -lt 4) { return }
  $radius = [math]::Min((Scale-HudValue 8), [math]::Floor(($Height - 1) / 2))
  $left = [single]0.5
  $right = [single]($Width - 0.5)
  $bottom = [single]($Height - 0.5)
  $arcTop = [single]($Height - ($radius * 2) + 0.5)
  $arcDiameter = [single](($radius * 2) - 1)
  $rightArcLeft = [single]($Width - ($radius * 2) + 0.5)
  $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $pen = [System.Drawing.Pen]::new($script:dockOuterBorderColor, 0.5)
  try {
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    # The terminal covers the open top edge. Only the three exposed edges are
    # painted so the overlap cannot create a horizontal join line.
    $path.StartFigure()
    if ($script:dockSquareCorners) {
      $path.AddLine($left, [single]0, $left, $bottom)
      $path.AddLine($left, $bottom, $right, $bottom)
      $path.AddLine($right, $bottom, $right, [single]0)
    } else {
      $path.AddLine($left, [single]0, $left, [single]($Height - $radius))
      $path.AddArc($left, $arcTop, $arcDiameter, $arcDiameter, 180, -90)
      $path.AddLine([single]$radius, $bottom, [single]($Width - $radius), $bottom)
      $path.AddArc($rightArcLeft, $arcTop, $arcDiameter, $arcDiameter, 90, -90)
      $path.AddLine($right, [single]($Height - $radius), $right, [single]0)
    }
    $Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $Graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::GammaCorrected
    $Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $Graphics.DrawPath($pen, $path)
  } finally {
    $pen.Dispose()
    $path.Dispose()
  }
}

$codexRow = New-HudRow
$claudeRow = New-HudRow
$antigravityRow = New-HudRow
$codexPrefixLabel = New-HudLabel
$codexIconLabel = New-HudIconBox
$codexDivider1 = New-HudDivider
$codexResetLabel = New-HudLabel
$codexDivider2 = New-HudDivider
$codexWeekLabel = New-HudLabel
$codexExtraLabel = New-HudLabel
$claudePrefixLabel = New-HudLabel
$claudeIconLabel = New-HudIconBox
$claudeDivider1 = New-HudDivider
$claudeResetLabel = New-HudLabel
$claudeDivider2 = New-HudDivider
$claudeWeekLabel = New-HudLabel
$claudeExtraLabel = New-HudLabel
$providerDivider = New-HudDivider
$providerDivider.Margin = New-HudPadding 8 3 8 3

foreach ($label in @($codexPrefixLabel, $claudePrefixLabel)) {
  $label.AutoSize = $false
  $label.Width = Scale-HudValue 48
}
foreach ($label in @($codexIconLabel, $claudeIconLabel)) {
  $label.Width = Scale-HudValue 42
}

$codexHudControls = @($codexPrefixLabel, $codexIconLabel, $codexDivider1, $codexResetLabel, $codexDivider2, $codexWeekLabel, $codexExtraLabel)
$claudeHudControls = @($claudePrefixLabel, $claudeIconLabel, $claudeDivider1, $claudeResetLabel, $claudeDivider2, $claudeWeekLabel, $claudeExtraLabel)

$antigravityHudControls = @((New-HudLabel), (New-HudIconBox), (New-HudDivider), (New-HudLabel), (New-HudDivider), (New-HudLabel), (New-HudLabel))
$script:hudProviderRows = @{
  codex = @{ Row = $codexRow; Controls = $codexHudControls }
  claude = @{ Row = $claudeRow; Controls = $claudeHudControls }
  antigravity = @{ Row = $antigravityRow; Controls = $antigravityHudControls }
}
$script:hudVisibleProviders = @("codex", "claude")

function Test-PointInBounds($Bounds, [System.Drawing.Point]$Point) {
  if (-not $Bounds) { return $false }
  return $Bounds.Contains($Point)
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.Font = $menuFont
$menu.AutoClose = $true
$script:hudMenuOpenedAt = [datetime]::UtcNow
$script:hudMenuLastInsideAt = [datetime]::UtcNow
$script:hudMenuReadyForOutsideClick = $false
$toggleLayoutItem = $null
$iconModeItem = $null
$railModeItem = $null
$stackModeItem = $null
$largerSizeItem = $null
$smallerSizeItem = $null
$resetSizeItem = $null
$whiteTextItem = $null
$blackTextItem = $null
$backdropItem = $null

function Update-HudMenuChecks {
  if ($iconModeItem) { $iconModeItem.Checked = ($script:hudCustomLayout -eq "icon") }
  if ($railModeItem) { $railModeItem.Checked = ($script:hudCustomLayout -eq "rail") }
  if ($stackModeItem) { $stackModeItem.Checked = ($script:hudCustomLayout -eq "stack") }
  if ($whiteTextItem) { $whiteTextItem.Checked = (-not $script:hudDarkText) }
  if ($blackTextItem) { $blackTextItem.Checked = ([bool]$script:hudDarkText) }
  if ($backdropItem) { $backdropItem.Checked = ([bool]$script:hudContrastBackdrop) }
  if ($resetSizeItem) {
    $pct = [int][math]::Round((Clamp-HudUserScale $script:hudUserScale) * 100)
    $resetSizeItem.Text = if ($pct -eq 100) {
      Get-HudUiText "Reset Size (100%)" "기본 크기 (100%)"
    } else {
      Get-HudUiText "Reset Size (100%) · $pct%" "기본 크기 (100%) · $pct%"
    }
  }
}

function Apply-HudAppearance {
  if ($script:dockTuiStatusline) { return }
  $script:hudChromeBackColor = if ($script:hudDarkText) {
    [System.Drawing.Color]::FromArgb(244, 244, 248)
  } else {
    [System.Drawing.Color]::FromArgb(24, 24, 24)
  }
  if ($script:hudTransparentSurface) {
    $transparentBackColor = if ($script:hudDarkText) {
      [System.Drawing.Color]::FromArgb(254, 254, 254)
    } else {
      [System.Drawing.Color]::FromArgb(18, 18, 18)
    }
    $form.BackColor = $transparentBackColor
    $form.TransparencyKey = $transparentBackColor
  } else {
    $form.BackColor = $script:hudChromeBackColor
  }
  $script:hudSurfaceBackColor = if ($script:hudTransparentSurface) {
    $form.BackColor
  } else {
    $script:hudChromeBackColor
  }
  $script:hudStackBackColor = if ($script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
    $script:hudChromeBackColor
  } else {
    $script:hudSurfaceBackColor
  }
  $panel.BackColor = $script:hudStackBackColor
  if ($script:horizontalPaintPanel) {
    $script:horizontalPaintPanel.BackColor = $script:hudSurfaceBackColor
  }
  $dividerColor = Get-DividerColor
  foreach ($entry in $script:hudProviderRows.Values) {
    $entry.Row.BackColor = $script:hudStackBackColor
    foreach ($ctrl in $entry.Controls) {
      if ($ctrl -is [System.Windows.Forms.Panel]) {
        $ctrl.BackColor = $dividerColor
      } else {
        $ctrl.BackColor = $script:hudStackBackColor
      }
    }
  }
  if ($providerDivider) { $providerDivider.BackColor = $dividerColor }
  if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed) {
    $script:detailPopupForm.BackColor = if ($script:hudDarkText) {
      [System.Drawing.Color]::FromArgb(246, 246, 250)
    } else {
      [System.Drawing.Color]::FromArgb(38, 38, 43)
    }
    $script:detailPopupForm.Invalidate()
  }
  $script:hudBatteryRenderKeys = @{}
  $script:hudVisualKey = $null
  Update-HudFromSnapshot $script:latestSnapshot
  if ($script:horizontalPaintPanel) { $script:horizontalPaintPanel.Invalidate() }
  $form.Invalidate($true)
  Update-HudMenuChecks
}

function Set-HudUserScale([double]$NextScale, [switch]$SkipSave) {
  if ($script:dockTuiStatusline) { return }
  $clamped = Clamp-HudUserScale $NextScale
  if ([math]::Abs($clamped - $script:hudUserScale) -lt 0.005) { return }
  $script:hudUserScale = $clamped
  Update-HudDpiScale
  $script:hudTwoRowHeight = Scale-HudValue 44
  $script:hudOneRowHeight = [math]::Max((Scale-HudValue 20), $script:hudTwoRowHeight - (Scale-HudValue 18))

  $oldFont = $script:font
  $oldSymbolFont = $script:symbolFont
  $script:font = New-HudMainFont
  $script:symbolFont = New-HudSymbolFont

  $panel.Padding = if (@("floating", "statusline", "icon", "rail", "horizontal") -contains $Mode) {
    New-HudPadding 6 4 2 3
  } else {
    New-HudPadding 10 7 10 6
  }
  foreach ($entry in $script:hudProviderRows.Values) {
    foreach ($ctrl in $entry.Controls) {
      if ($ctrl -is [System.Windows.Forms.Label]) {
        $ctrl.Font = $script:font
        $ctrl.Height = Scale-HudValue 18
      } elseif ($ctrl -is [System.Windows.Forms.PictureBox]) {
        $ctrl.Width = Scale-HudValue 42
        $ctrl.Height = Scale-HudValue 18
        $ctrl.Margin = New-HudPadding 0 0 2 0
      } elseif ($ctrl -is [System.Windows.Forms.Panel]) {
        $ctrl.Width = Scale-HudValue 1
        $ctrl.Height = Scale-HudValue 12
        $ctrl.Margin = New-HudPadding 4 3 4 3
      }
    }
  }
  if ($oldFont) { try { $oldFont.Dispose() } catch { } }
  if ($oldSymbolFont) { try { $oldSymbolFont.Dispose() } catch { } }

  $script:hudBatteryRenderKeys = @{}
  $script:hudVisualKey = $null
  Update-HudFromSnapshot $script:latestSnapshot
  if ($script:horizontalPaintPanel) { $script:horizontalPaintPanel.Invalidate() }
  if (-not $SkipSave) { Save-HudPositionIfReady }
  Update-HudMenuChecks
}

if (-not $script:dockTuiStatusline) {
  $setHudLayout = {
    param([string]$NextLayout)
    $script:hudCustomLayout = $NextLayout
    $script:hudHorizontalPanel = ($NextLayout -eq "icon" -or $NextLayout -eq "rail")
    if ($script:horizontalPaintPanel) {
      $script:horizontalPaintPanel.Visible = $script:hudHorizontalPanel
      $panel.Visible = -not $script:hudHorizontalPanel
      if ($script:hudHorizontalPanel) { $script:horizontalPaintPanel.BringToFront(); $script:horizontalPaintPanel.Invalidate() }
      else { Hide-HorizontalDetailPopup; $panel.BringToFront() }
    }
    $script:hudVisualKey = $null
    Update-HudFromSnapshot $script:latestSnapshot
    Update-HudMenuChecks
  }
  $iconModeItem = $menu.Items.Add((Get-HudUiText "Icon Panel" "아이콘 패널"))
  $iconModeItem.add_Click({ & $setHudLayout "icon" })
  $railModeItem = $menu.Items.Add((Get-HudUiText "Rail Panel" "세로 레일"))
  $railModeItem.add_Click({ & $setHudLayout "rail" })
  $stackModeItem = $menu.Items.Add((Get-HudUiText "Stack Panel" "스택 패널"))
  $stackModeItem.add_Click({ & $setHudLayout "stack" })
  $menu.Items.Add("-") | Out-Null

  $largerSizeItem = $menu.Items.Add((Get-HudUiText "Larger (+)" "크게 (+)"))
  $largerSizeItem.add_Click({ Set-HudUserScale ($script:hudUserScale + 0.15) })
  $smallerSizeItem = $menu.Items.Add((Get-HudUiText "Smaller (-)" "작게 (-)"))
  $smallerSizeItem.add_Click({ Set-HudUserScale ($script:hudUserScale - 0.15) })
  $resetSizeItem = $menu.Items.Add((Get-HudUiText "Reset Size (100%)" "기본 크기 (100%)"))
  $resetSizeItem.add_Click({ Set-HudUserScale 1.0 })
  $menu.Items.Add("-") | Out-Null

  $whiteTextItem = $menu.Items.Add((Get-HudUiText "White Text" "흰색 글자"))
  $whiteTextItem.add_Click({
    $script:hudDarkText = $false
    $script:hudCodexIconMode = ""
    Apply-HudAppearance
  })
  $blackTextItem = $menu.Items.Add((Get-HudUiText "Black Text" "검은색 글자"))
  $blackTextItem.add_Click({
    $script:hudDarkText = $true
    $script:hudCodexIconMode = ""
    Apply-HudAppearance
  })
  $backdropItem = $menu.Items.Add((Get-HudUiText "Backdrop" "배경 표시"))
  $backdropItem.add_Click({
    $script:hudContrastBackdrop = -not $script:hudContrastBackdrop
    Apply-HudAppearance
  })
  $menu.Items.Add("-") | Out-Null

  $refreshMenuItem = $menu.Items.Add((Get-HudUiText "Refresh" "새로고침"))
  $refreshMenuItem.add_Click({ try { Request-HudManualRefresh } catch { } })
  Update-HudMenuChecks
}
$exitItem = $menu.Items.Add((Get-HudUiText "Quit AI Battery" "AI Battery 종료"))
$exitItem.add_Click({ $form.Close() })
$menu.add_Opened({
  $script:hudMenuOpenedAt = [datetime]::UtcNow
  $script:hudMenuLastInsideAt = [datetime]::UtcNow
  $script:hudMenuReadyForOutsideClick = $false
  if ($menuAutoHideTimer -and -not $menuAutoHideTimer.Enabled) { $menuAutoHideTimer.Start() }
})
function Hide-HudMenu {
  if ($menu -and -not $menu.IsDisposed -and $menu.Visible) {
    $menu.Close([System.Windows.Forms.ToolStripDropDownCloseReason]::CloseCalled)
  }
}
$form.ContextMenuStrip = $menu
$panel.ContextMenuStrip = $menu

foreach ($label in $codexHudControls) {
  $label.ContextMenuStrip = $menu
  $codexRow.Controls.Add($label) | Out-Null
}
foreach ($label in $claudeHudControls) {
  $label.ContextMenuStrip = $menu
  $claudeRow.Controls.Add($label) | Out-Null
}
foreach ($control in $antigravityHudControls) {
  $control.ContextMenuStrip = $menu
  $antigravityRow.Controls.Add($control) | Out-Null
}
$antigravityRow.ContextMenuStrip = $menu
$codexRow.ContextMenuStrip = $menu
$claudeRow.ContextMenuStrip = $menu
$providerDivider.ContextMenuStrip = $menu
$script:dockCombinedRow = $null
$script:dockTuiPaintPanel = $null
$script:horizontalPaintPanel = $null
if ($script:dockTuiStatusline) {
  $script:dockTuiPaintPanel = New-Object System.Windows.Forms.Panel
  $script:dockTuiPaintPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
  $script:dockTuiPaintPanel.Margin = [System.Windows.Forms.Padding]::new(0)
  $script:dockTuiPaintPanel.BackColor = [System.Drawing.Color]::FromArgb(12, 12, 12)
  $script:dockTuiPaintPanel.ContextMenuStrip = $menu
  try {
    $doubleBuffered = $script:dockTuiPaintPanel.GetType().GetProperty(
      "DoubleBuffered",
      ([System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic)
    )
    if ($doubleBuffered) { $doubleBuffered.SetValue($script:dockTuiPaintPanel, $true, $null) }
  } catch { }
  $script:dockTuiPaintPanel.add_Paint({
    param($sender, $event)
    Draw-DockedTuiStatusline $event.Graphics $sender.Width $sender.Height
    Draw-DockedTuiOuterBorder $event.Graphics $sender.Width $sender.Height
  })
} else {
  $panel.Controls.Add($codexRow, 0, 0) | Out-Null
  $panel.Controls.Add($claudeRow, 0, 1) | Out-Null
  $panel.Controls.Add($antigravityRow, 0, 2) | Out-Null
  $script:horizontalPaintPanel = New-Object System.Windows.Forms.Panel
  Enable-HudDoubleBuffering $script:horizontalPaintPanel
  $script:horizontalPaintPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
  $script:horizontalPaintPanel.Margin = [System.Windows.Forms.Padding]::new(0)
  $script:horizontalPaintPanel.BackColor = $script:hudSurfaceBackColor
  $script:horizontalPaintPanel.ContextMenuStrip = $menu
  $script:horizontalPaintPanel.Visible = $script:hudHorizontalPanel
  $panel.Visible = -not $script:hudHorizontalPanel
  $script:horizontalPaintPanel.add_Paint({
    param($sender, $event)
    if ($script:hudCustomLayout -eq "rail") {
      Draw-VerticalRailHud $event.Graphics $sender.Width $sender.Height $script:latestHudTexts
    } else {
      Draw-HorizontalBrandHud $event.Graphics $sender.Width $sender.Height $script:latestHudTexts $font
    }
  })
}
if ($script:dockTuiStatusline) {
  $form.Controls.Add($script:dockTuiPaintPanel)
} else {
  $form.Controls.Add($panel)
  $form.Controls.Add($script:horizontalPaintPanel)
  if ($script:hudHorizontalPanel) { $script:horizontalPaintPanel.BringToFront() }
}

$hitForm = $null
if ((-not $ClickThrough) -and $script:hudTransparentSurface) {
  $hitForm = New-HudForm
  $hitForm.Text = "AI Battery hit area"
  $hitForm.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
  $hitForm.Width = $form.Width
  $hitForm.Height = $form.Height
  $hitForm.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $hitForm.ShowInTaskbar = $false
  $hitForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $hitForm.BackColor = [System.Drawing.Color]::Black
  $hitForm.Opacity = 0.01
  $hitForm.TopMost = ($DockWindowHandle -eq 0)
  $hitForm.ContextMenuStrip = $menu
}

function Sync-HitFormBounds {
  if (-not $hitForm -or $hitForm.IsDisposed) { return }
  $hitForm.Bounds = [System.Drawing.Rectangle]::new($form.Left, $form.Top, $form.Width, $form.Height)
}

function Set-DockedTuiWindowRegion {
  if (-not $script:dockTuiStatusline -or -not $form -or $form.IsDisposed) { return }
  if ($form.Region) {
    $oldRegion = $form.Region
    $form.Region = $null
    $oldRegion.Dispose()
  }
  $rounded = if (Test-DockBottomPlacement) { [AiBatteryNative]::DWMWCP_DONOTROUND } else { [AiBatteryNative]::DWMWCP_ROUND }
  $ncRendering = if ($script:dockSquareCorners) { [AiBatteryNative]::DWMNCRP_DISABLED } else { [AiBatteryNative]::DWMNCRP_USEWINDOWSTYLE }
  $noBorder = [AiBatteryNative]::DWMWA_COLOR_NONE
  try {
    [AiBatteryNative]::DwmSetWindowAttribute($form.Handle, [AiBatteryNative]::DWMWA_WINDOW_CORNER_PREFERENCE, [ref]$rounded, 4) | Out-Null
    [AiBatteryNative]::DwmSetWindowAttribute($form.Handle, [AiBatteryNative]::DWMWA_BORDER_COLOR, [ref]$noBorder, 4) | Out-Null
    [AiBatteryNative]::DwmSetWindowAttribute($form.Handle, [AiBatteryNative]::DWMWA_NCRENDERING_POLICY, [ref]$ncRendering, 4) | Out-Null
  } catch { }
  if (Test-DockBottomPlacement -and -not $script:dockSquareCorners) {
    $radius = [math]::Min((Scale-HudValue 8), [math]::Floor($form.Height / 2))
    $diameter = $radius * 2
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    try {
      # A square top removes the sliver between the two HWNDs. The exposed
      # bottom keeps the same rounded silhouette as Windows Terminal.
      $path.StartFigure()
      $path.AddLine(0, 0, $form.Width, 0)
      $path.AddLine($form.Width, 0, $form.Width, ($form.Height - $radius))
      $path.AddArc(($form.Width - $diameter), ($form.Height - $diameter), $diameter, $diameter, 0, 90)
      $path.AddLine(($form.Width - $radius), $form.Height, $radius, $form.Height)
      $path.AddArc(0, ($form.Height - $diameter), $diameter, $diameter, 90, 90)
      $path.AddLine(0, ($form.Height - $radius), 0, 0)
      $path.CloseFigure()
      $form.Region = [System.Drawing.Region]::new($path)
    } finally {
      $path.Dispose()
    }
  }
}

function Show-HitForm {
  if (-not $hitForm -or $hitForm.IsDisposed) { return }
  if ($script:hudHiddenForFullscreen -or $script:hudHiddenForDock) { return }
  Sync-HitFormBounds
  if (-not $hitForm.Visible) {
    $hitForm.Show()
  }
  $style = [AiBatteryNative]::GetWindowLong($hitForm.Handle, [AiBatteryNative]::GWL_EXSTYLE)
  $style = $style -bor [AiBatteryNative]::WS_EX_TOOLWINDOW -bor [AiBatteryNative]::WS_EX_NOACTIVATE
  [AiBatteryNative]::SetWindowLong($hitForm.Handle, [AiBatteryNative]::GWL_EXSTYLE, $style) | Out-Null
}

$script:detailPopupForm = $null
$script:detailPopupOpenedAt = [datetime]::MinValue
$script:detailPopupReadyForOutsideClick = $false
$script:expandedAccountProvider = $null
$script:detailPopupHitAreas = @()

function Get-BatteryBaseCommand {
  $cmd = [string]$BatteryCommand
  $idx = $cmd.IndexOf(" --json")
  if ($idx -gt 0) { return $cmd.Substring(0, $idx).Trim() }
  return $cmd.Trim()
}

$script:hudAccountRefreshInFlight = $false
$script:activeActionWatchers = New-Object System.Collections.Generic.List[object]

function Dispose-ActiveActionWatchers {
  if (-not $script:activeActionWatchers) { return }
  foreach ($entry in @($script:activeActionWatchers)) {
    try { if ($entry.Timer) { $entry.Timer.Stop(); $entry.Timer.Dispose() } } catch { }
    try {
      if ($entry.Proc) {
        if (-not $entry.Proc.HasExited -and $entry.KillOnClose) { $entry.Proc.Kill() }
        $entry.Proc.Dispose()
      }
    } catch { }
  }
  $script:activeActionWatchers.Clear()
}

function Request-HudManualRefresh {
  try {
    if (Get-Command Reset-WslFallbackBackoff -ErrorAction SilentlyContinue) {
      Reset-WslFallbackBackoff
    }
    Request-HudSnapshotRefresh
  } catch { }
  $agy = if ($script:latestSnapshot) { Get-Provider $script:latestSnapshot "antigravity" } else { $null }
  $hasStoredAccounts = [bool]($agy -and $agy.accounts -and $agy.accounts.supported -and ([int]$agy.accounts.count -gt 0))
  if ($hasStoredAccounts -and -not $script:hudAccountRefreshInFlight) {
    try { Start-HudAccountAction "refresh" "antigravity" "" } catch { }
  }
}

function Start-HudAccountAction([string]$Action, [string]$ProviderName, [string]$TargetId = "") {
  if ($Action -eq "refresh" -and $script:hudAccountRefreshInFlight) { return }
  $baseCmd = Get-BatteryBaseCommand
  $prov = if ($ProviderName) { $ProviderName } else { "gemini" }
  if ($Action -eq "add") {
    $loginCmd = "$baseCmd acc add --login --provider $prov"
    $waitLine = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) {
      Get-HudUiText "Opening sign-in window... Please wait a moment." "로그인 창을 여는 중입니다. 잠시만 기다려 주세요..."
    } else {
      "Opening sign-in window... Please wait a moment."
    }
    $closePrompt = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) {
      Get-HudUiText "Press Enter to close..." "닫으려면 Enter 키를 누르세요..."
    } else {
      "Press Enter to close..."
    }
    $proc = $null
    try {
      if ($UseWsl) {
        $bashScript = @(
          "printf '%s\n' '$($waitLine -replace "'", "'\''")'",
          $loginCmd,
          "_rc=`$?",
          "echo ''",
          "if [ `$_rc -ne 0 ]; then",
          "  read -r -p '$($closePrompt -replace "'", "'\''")' _",
          "else",
          "  sleep 1.5",
          "fi"
        ) -join "`n"
        $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($bashScript))
        $wslCmd = "-e bash -lc `"umask 077; tmp=/tmp/ai-battery-login-`$`$.sh; printf %s $b64 | base64 -d > `$tmp && bash `$tmp; rc=`$?; rm -f `$tmp; exit `$rc`""
        $proc = Start-Process -FilePath "wsl.exe" -ArgumentList $wslCmd -PassThru
      } else {
        $psScript = @(
          "Write-Host '$($waitLine -replace "'", "''")'",
          $loginCmd,
          "`$rc = `$LASTEXITCODE",
          "Write-Host ''",
          "if (`$rc -ne 0) {",
          "  Read-Host '$($closePrompt -replace "'", "''")' | Out-Null",
          "} else {",
          "  Start-Sleep -Milliseconds 1500",
          "}"
        ) -join "`r`n"
        $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($psScript))
        $proc = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $encoded) -PassThru
      }
    } catch { }
    if ($proc) {
      $watchTimer = New-Object System.Windows.Forms.Timer
      $watchTimer.Interval = 500
      $entry = @{ Timer = $watchTimer; Proc = $proc; KillOnClose = $false }
      $script:activeActionWatchers.Add($entry)
      $watchTimer.Tag = $entry
      $watchTimer.add_Tick({
        param($sender, $event)
        $e = $sender.Tag
        $p = if ($e) { $e.Proc } else { $null }
        $done = $true
        try { $done = ($null -eq $p) -or $p.HasExited } catch { $done = $true }
        if ($done) {
          $sender.Stop()
          try { if ($e) { [void]$script:activeActionWatchers.Remove($e) } } catch { }
          try { if ($p) { $p.Dispose() } } catch { }
          try { $sender.Dispose() } catch { }
          try { Request-HudSnapshotRefresh } catch { }
        }
      })
      $watchTimer.Start()
    }
    return
  }
  $subCmd = if ($Action -eq "refresh") {
    $script:hudAccountRefreshInFlight = $true
    "$baseCmd acc refresh --all --provider $prov --json"
  } else {
    "$baseCmd acc use $TargetId --provider $prov --json"
  }

  $filePath = ""
  $arguments = ""
  if ($UseWsl) {
    $useNativeAction = $false
    if ($Action -eq "refresh" -and (Get-Command Test-HudPreferLocalWindowsNative -ErrorAction SilentlyContinue) -and (Test-HudPreferLocalWindowsNative)) {
      $spec = Resolve-WindowsFallbackSpec $BatteryCommand $script:fallbackCliPath
      $localPaths = @(Get-LocalWindowsNtfsCliPaths $spec)
      if ($spec -and $spec.NodePath -and $localPaths.Count -gt 0) {
        $filePath = [string]$spec.NodePath
        $arguments = (@((Format-WinProcessArg $localPaths[0]), "acc", "refresh", "--all", "--provider", (Format-WinProcessArg $prov), "--json") -join " ")
        $useNativeAction = $true
      }
    }
    if (-not $useNativeAction) {
      $filePath = "wsl.exe"
      $arguments = "--exec sh -c " + (Format-WinProcessArg "$subCmd >/dev/null 2>&1")
    }
  } else {
    $direct = if (Get-Command Resolve-LocalDirectProcessSpec -ErrorAction SilentlyContinue) {
      Resolve-LocalDirectProcessSpec $subCmd
    } else { $null }
    if ($direct) {
      $filePath = $direct.FilePath
      $arguments = $direct.Arguments
    } else {
      $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes("$subCmd >`$null 2>`$null"))
      $filePath = "powershell.exe"
      $arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
    }
  }

  $proc = $null
  try {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $filePath
    $psi.Arguments = $arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
  } catch {
    $proc = $null
  }
  if (-not $proc) {
    if ($Action -eq "refresh") { $script:hudAccountRefreshInFlight = $false }
    return
  }

  $pollTimer = New-Object System.Windows.Forms.Timer
  $pollTimer.Interval = 250
  $entry = @{ Timer = $pollTimer; Proc = $proc; IsRefresh = ($Action -eq "refresh"); StartedUtc = [datetime]::UtcNow; KillOnClose = $true }
  $script:activeActionWatchers.Add($entry)
  $pollTimer.Tag = $entry
  $pollTimer.add_Tick({
    param($sender, $event)
    $state = $sender.Tag
    $done = $true
    $timedOut = $false
    try {
      if ($state -and $state.Proc) {
        $done = $state.Proc.HasExited
        if (-not $done -and ([datetime]::UtcNow - $state.StartedUtc).TotalSeconds -ge 45) {
          $timedOut = $true
          $done = $true
        }
      }
    } catch { $done = $true }
    if ($done) {
      $sender.Stop()
      if ($state -and $state.IsRefresh) { $script:hudAccountRefreshInFlight = $false }
      try { if ($state) { [void]$script:activeActionWatchers.Remove($state) } } catch { }
      try {
        if ($state -and $state.Proc) {
          if ($timedOut) { try { $state.Proc.Kill() } catch { } }
          $state.Proc.Dispose()
        }
      } catch { }
      try { $sender.Dispose() } catch { }
      try { Request-HudSnapshotRefresh } catch { }
    }
  })
  $pollTimer.Start()
}

function Hide-HorizontalDetailPopup {
  $script:detailPopupReadyForOutsideClick = $false
  if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible) {
    $script:detailPopupForm.Hide()
  }
}

function Update-DetailPopupAutoHide {
  if (-not $script:detailPopupForm -or $script:detailPopupForm.IsDisposed -or -not $script:detailPopupForm.Visible) { return }
  $now = [datetime]::UtcNow
  $buttons = [System.Windows.Forms.Control]::MouseButtons
  if (-not $script:detailPopupReadyForOutsideClick) {
    if ($buttons -eq [System.Windows.Forms.MouseButtons]::None -and ($now - $script:detailPopupOpenedAt).TotalMilliseconds -ge 150) {
      $script:detailPopupReadyForOutsideClick = $true
    }
    return
  }
  if (([AiBatteryNative]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) {
    Hide-HorizontalDetailPopup
    return
  }
  if ($buttons -ne [System.Windows.Forms.MouseButtons]::None) {
    $point = [System.Windows.Forms.Cursor]::Position
    $insidePopup = Test-PointInBounds $script:detailPopupForm.Bounds $point
    $insideHud = Test-PointInBounds $form.Bounds $point
    if ($hitForm -and -not $hitForm.IsDisposed) {
      $insideHud = $insideHud -or (Test-PointInBounds $hitForm.Bounds $point)
    }
    if (-not $insidePopup -and -not $insideHud) {
      Hide-HorizontalDetailPopup
    }
  }
}

function Update-HorizontalDetailPopupBounds {
  if (-not $script:detailPopupForm -or $script:detailPopupForm.IsDisposed) { return }
  $size = Get-HorizontalDetailCardSize $script:latestHudTexts
  $script:detailPopupForm.Size = $size
  $screen = [System.Windows.Forms.Screen]::FromControl($form)
  $work = $screen.WorkingArea
  $gap = Scale-HudDpiValue 6
  $x = $form.Left + [int][math]::Floor(($form.Width - $size.Width) / 2)
  $x = [math]::Max($work.Left + $gap, [math]::Min($work.Right - $size.Width - $gap, $x))
  $y = $form.Bottom + $gap
  if (($y + $size.Height) -gt ($work.Bottom - $gap)) {
    $y = $form.Top - $size.Height - $gap
  }
  $y = [math]::Max($work.Top + $gap, [math]::Min($work.Bottom - $size.Height - $gap, $y))
  $script:detailPopupForm.Location = [System.Drawing.Point]::new([int]$x, [int]$y)
  $regionPath = New-RoundedRectPath ([single]0) ([single]0) ([single]$size.Width) ([single]$size.Height) ([single](Scale-HudDpiValue 10))
  try {
    $oldRegion = $script:detailPopupForm.Region
    $script:detailPopupForm.Region = [System.Drawing.Region]::new($regionPath)
    if ($oldRegion) { $oldRegion.Dispose() }
  } finally {
    $regionPath.Dispose()
  }
  $script:detailPopupForm.Invalidate()
}

function Toggle-HorizontalDetailPopup {
  if (-not $script:hudHorizontalPanel) { return }
  if ($script:hudHiddenForFullscreen -or $script:hudHiddenForDock) {
    Hide-HorizontalDetailPopup
    return
  }
  if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible) {
    Hide-HorizontalDetailPopup
    return
  }
  if (-not $script:detailPopupForm -or $script:detailPopupForm.IsDisposed) {
    $popup = New-Object System.Windows.Forms.Form
    Enable-HudDoubleBuffering $popup
    $popup.Text = "AI Battery Details"
    $popup.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
    $popup.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $popup.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $popup.ShowInTaskbar = $false
    $popup.TopMost = $true
    $popup.BackColor = if ($script:hudDarkText) {
      [System.Drawing.Color]::FromArgb(246, 246, 250)
    } else {
      [System.Drawing.Color]::FromArgb(38, 38, 43)
    }
    $popup.add_Paint({
      param($sender, $event)
      Draw-HorizontalDetailCard $event.Graphics $sender.Width $sender.Height $script:latestHudTexts
    })
    $popup.add_MouseClick({
      param($sender, $event)
      if ($event.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
      $pt = [System.Drawing.Point]::new($event.X, $event.Y)
      foreach ($hit in @($script:detailPopupHitAreas)) {
        if ($hit -and $hit.Rect -and $hit.Rect.Contains($pt)) {
          if ($hit.Kind -eq "toggle") {
            if ($script:expandedAccountProvider -eq $hit.Provider) {
              $script:expandedAccountProvider = $null
            } else {
              $script:expandedAccountProvider = [string]$hit.Provider
            }
            Update-HorizontalDetailPopupBounds
            return
          } elseif ($hit.Kind -eq "switch") {
            Start-HudAccountAction "use" $hit.Provider $hit.AccountId
            $sender.Invalidate()
            return
          } elseif ($hit.Kind -eq "refresh") {
            Start-HudAccountAction "refresh" $hit.Provider ""
            $sender.Invalidate()
            return
          } elseif ($hit.Kind -eq "add") {
            Hide-HorizontalDetailPopup
            Start-HudAccountAction "add" $hit.Provider ""
            return
          }
        }
      }
      $rects = Get-HorizontalDetailFooterRects $sender.Width $sender.Height
      if ($rects.Refresh.Contains($pt)) {
        try { Request-HudManualRefresh } catch { }
        $sender.Invalidate()
      } elseif ($rects.Quit.Contains($pt)) {
        Hide-HorizontalDetailPopup
        $form.Close()
      }
    })
    $script:detailPopupForm = $popup
  }
  Update-HorizontalDetailPopupBounds
  $script:detailPopupOpenedAt = [datetime]::UtcNow
  $script:detailPopupReadyForOutsideClick = $false
  $script:detailPopupForm.Show()
  if ($menuAutoHideTimer -and -not $menuAutoHideTimer.Enabled) { $menuAutoHideTimer.Start() }
  $popupStyle = [AiBatteryNative]::GetWindowLong($script:detailPopupForm.Handle, [AiBatteryNative]::GWL_EXSTYLE)
  $popupStyle = $popupStyle -bor [AiBatteryNative]::WS_EX_TOOLWINDOW -bor [AiBatteryNative]::WS_EX_NOACTIVATE
  [AiBatteryNative]::SetWindowLong($script:detailPopupForm.Handle, [AiBatteryNative]::GWL_EXSTYLE, $popupStyle) | Out-Null
  $swpFlags = [AiBatteryNative]::SWP_NOMOVE -bor [AiBatteryNative]::SWP_NOSIZE -bor [AiBatteryNative]::SWP_NOACTIVATE -bor [AiBatteryNative]::SWP_SHOWWINDOW
  [AiBatteryNative]::SetWindowPos($script:detailPopupForm.Handle, [AiBatteryNative]::HWND_TOPMOST, 0, 0, 0, 0, $swpFlags) | Out-Null
}

$dragging = $false
$dragOffset = [System.Drawing.Point]::new(0, 0)
$script:dragStartScreen = [System.Drawing.Point]::new(0, 0)
$script:dragMoved = $false
$script:resizeDrag = $null

function Get-HudResizeCorner([int]$LocalX, [int]$LocalY, [int]$Width, [int]$Height) {
  if ($script:dockTuiStatusline -or $Width -le 0 -or $Height -le 0) { return $null }
  $maxZone = [math]::Max(10, (Scale-HudDpiValue 12))
  $zone = [math]::Max(6, [math]::Min($maxZone, [int][math]::Floor([math]::Min($Width, $Height) / 4)))
  $left = $LocalX -lt $zone
  $right = $LocalX -ge ($Width - $zone)
  $top = $LocalY -lt $zone
  $bottom = $LocalY -ge ($Height - $zone)
  if ($top -and $left) { return "nw" }
  if ($top -and $right) { return "ne" }
  if ($bottom -and $left) { return "sw" }
  if ($bottom -and $right) { return "se" }
  return $null
}

function Set-HudResizeCursor([string]$Corner) {
  $cursor = if ($Corner -eq "nw" -or $Corner -eq "se") {
    [System.Windows.Forms.Cursors]::SizeNWSE
  } elseif ($Corner -eq "ne" -or $Corner -eq "sw") {
    [System.Windows.Forms.Cursors]::SizeNESW
  } else {
    [System.Windows.Forms.Cursors]::Default
  }
  foreach ($target in @($form, $hitForm, $panel, $script:horizontalPaintPanel)) {
    if ($target -and -not $target.IsDisposed -and $target.Cursor -ne $cursor) {
      $target.Cursor = $cursor
    }
  }
}

$mouseDown = {
  param($sender, $event)
  if ($event.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $screenPoint = $sender.PointToScreen([System.Drawing.Point]::new($event.X, $event.Y))
    $localX = $screenPoint.X - $form.Left
    $localY = $screenPoint.Y - $form.Top
    $corner = Get-HudResizeCorner $localX $localY $form.Width $form.Height
    if ($corner) {
      $script:dragging = $false
      $script:dragMoved = $false
      $script:resizeDrag = @{
        Corner = $corner
        StartX = $screenPoint.X
        StartY = $screenPoint.Y
        StartScale = [double]$script:hudUserScale
        StartLeft = [int]$form.Left
        StartTop = [int]$form.Top
        StartWidth = [math]::Max(1, [int]$form.Width)
        StartHeight = [math]::Max(1, [int]$form.Height)
        Moved = $false
      }
      Set-HudResizeCursor $corner
      return
    }
    $script:dragging = $true
    $script:dragMoved = $false
    $script:dragStartScreen = $screenPoint
    $script:dragOffset = [System.Drawing.Point]::new(
      ($screenPoint.X - $form.Location.X),
      ($screenPoint.Y - $form.Location.Y)
    )
  }
}
$mouseMove = {
  param($sender, $event)
  $screenPoint = $sender.PointToScreen([System.Drawing.Point]::new($event.X, $event.Y))
  if ($script:resizeDrag) {
    $dx = $screenPoint.X - $script:resizeDrag.StartX
    $dy = $screenPoint.Y - $script:resizeDrag.StartY
    if ((-not $script:resizeDrag.Moved) -and (([math]::Abs($dx) -ge 2) -or ([math]::Abs($dy) -ge 2))) {
      $script:resizeDrag.Moved = $true
      Hide-HorizontalDetailPopup
    }
    if ($script:resizeDrag.Moved) {
      $sx = if ($script:resizeDrag.Corner.Contains("w")) { -$dx } else { $dx }
      $sy = if ($script:resizeDrag.Corner.Contains("n")) { -$dy } else { $dy }
      $aspect = [double]$script:resizeDrag.StartWidth / [double]$script:resizeDrag.StartHeight
      $deltaW = ($sx + ($sy * $aspect)) / 2.0
      $nextScale = Clamp-HudUserScale ($script:resizeDrag.StartScale * (($script:resizeDrag.StartWidth + $deltaW) / [double]$script:resizeDrag.StartWidth))
      if ([math]::Abs($nextScale - $script:hudUserScale) -ge 0.02) {
        Set-HudUserScale $nextScale -SkipSave
        $nextX = if ($script:resizeDrag.Corner.Contains("w")) { $script:resizeDrag.StartLeft + ($script:resizeDrag.StartWidth - $form.Width) } else { $script:resizeDrag.StartLeft }
        $nextY = if ($script:resizeDrag.Corner.Contains("n")) { $script:resizeDrag.StartTop + ($script:resizeDrag.StartHeight - $form.Height) } else { $script:resizeDrag.StartTop }
        $form.Location = [System.Drawing.Point]::new([int]$nextX, [int]$nextY)
        Sync-HitFormBounds
      }
    }
    return
  }
  if ($script:dragging) {
    if ((-not $script:dragMoved) -and (([math]::Abs($screenPoint.X - $script:dragStartScreen.X) -ge 4) -or ([math]::Abs($screenPoint.Y - $script:dragStartScreen.Y) -ge 4))) {
      $script:dragMoved = $true
      Hide-HorizontalDetailPopup
    }
    if ($script:dragMoved) {
      $form.Location = [System.Drawing.Point]::new(($screenPoint.X - $script:dragOffset.X), ($screenPoint.Y - $script:dragOffset.Y))
      Sync-HitFormBounds
    }
    return
  }
  $localX = $screenPoint.X - $form.Left
  $localY = $screenPoint.Y - $form.Top
  Set-HudResizeCursor (Get-HudResizeCorner $localX $localY $form.Width $form.Height)
}
$mouseUp = {
  param($sender, $event)
  if ($script:resizeDrag) {
    $wasResizeMoved = [bool]$script:resizeDrag.Moved
    $script:resizeDrag = $null
    $screenPoint = $sender.PointToScreen([System.Drawing.Point]::new($event.X, $event.Y))
    Set-HudResizeCursor (Get-HudResizeCorner ($screenPoint.X - $form.Left) ($screenPoint.Y - $form.Top) $form.Width $form.Height)
    if ($wasResizeMoved) {
      Save-HudPositionIfReady
      Ensure-HudTopMost
    } elseif ($script:hudHorizontalPanel) {
      Toggle-HorizontalDetailPopup
    }
    return
  }
  $wasDragging = $script:dragging
  $wasMoved = $script:dragMoved
  $script:dragging = $false
  $script:dragMoved = $false
  if ($wasDragging -and (-not $wasMoved) -and $script:hudHorizontalPanel) {
    Toggle-HorizontalDetailPopup
    return
  }
  if ($canMove -and $wasMoved) {
    Set-HudAnchorFromPlacement $form.Location ([Nullable[int]]$form.Width) ([Nullable[int]]$form.Height)
    Write-HudPosition $form.Location
    Ensure-HudTopMost
  }
}
$mouseLeave = {
  param($sender, $event)
  if (-not $script:resizeDrag) {
    Set-HudResizeCursor $null
  }
}
# A docked HUD is glued to its terminal window; dragging and position saving
# are floating-mode concepts.
$canMove = ($DockWindowHandle -eq 0) -and ($Movable -or ((@("floating", "icon", "rail", "horizontal") -contains $Mode) -and (-not $Locked)))
$script:positionSaveReady = $false
$script:hudHiddenForFullscreen = $false

function Save-HudPositionIfReady {
  if (-not $canMove -or -not $script:positionSaveReady) { return }
  Set-HudAnchorFromPlacement $form.Location ([Nullable[int]]$form.Width) ([Nullable[int]]$form.Height)
  Write-HudPosition $form.Location
}

if ($canMove) {
  $dragControls = @($form, $panel, $codexRow, $claudeRow, $antigravityRow) + $codexHudControls + $claudeHudControls + $antigravityHudControls
  if ($script:horizontalPaintPanel) { $dragControls += $script:horizontalPaintPanel }
  if ($hitForm) { $dragControls += $hitForm }
  foreach ($control in $dragControls) {
    $control.add_MouseDown($mouseDown)
    $control.add_MouseMove($mouseMove)
    $control.add_MouseUp($mouseUp)
    $control.add_MouseLeave($mouseLeave)
  }
  $ctrlWheelHandler = [Action[int]]{
    param($delta)
    $step = if ($delta -gt 0) { 0.1 } elseif ($delta -lt 0) { -0.1 } else { 0 }
    if ($step -ne 0) { Set-HudUserScale ($script:hudUserScale + $step) }
  }
  foreach ($wheelForm in @($form, $hitForm)) {
    if ($wheelForm -and ($wheelForm -is [AiBatteryHudForm])) {
      $wheelForm.add_HudCtrlWheel($ctrlWheelHandler)
    }
  }
}

. (Join-Path $PSScriptRoot "windowing.ps1")

. (Join-Path $PSScriptRoot "dock.ps1")
Initialize-HudDockResizeGrip

$script:fullscreenClearSinceUtc = [datetime]::MinValue
$script:lastFullscreenCheckUtc = [datetime]::MinValue

function Update-HudVisibilityForFullscreen {
  if (-not $form -or $form.IsDisposed) { return }
  $script:lastFullscreenCheckUtc = [datetime]::UtcNow
  if ($script:dockTuiStatusline) {
    # The docked strip is part of the terminal UI. Maximize/fullscreen/snap
    # layouts are repaired by Update-HudDockPlacement instead of hiding it.
    $script:fullscreenClearSinceUtc = [datetime]::MinValue
    Set-HudHiddenForFullscreen $false
    return
  }
  if (Test-FullscreenOnHudMonitor) {
    $script:fullscreenClearSinceUtc = [datetime]::MinValue
    Set-HudHiddenForFullscreen $true
    return
  }
  if ($script:hudHiddenForFullscreen) {
    $now = [datetime]::UtcNow
    if ($script:fullscreenClearSinceUtc -eq [datetime]::MinValue) {
      $script:fullscreenClearSinceUtc = $now
      return
    }
    if (($now - $script:fullscreenClearSinceUtc).TotalMilliseconds -lt 300) {
      return
    }
  }
  $script:fullscreenClearSinceUtc = [datetime]::MinValue
  Set-HudHiddenForFullscreen $false
  Ensure-HudTopMost
}

$script:fullscreenCheckPending = $false

function Update-HudMenuAutoHide {
  if (-not $menu -or $menu.IsDisposed -or -not $menu.Visible) { return }
  $now = [datetime]::UtcNow
  $point = [System.Windows.Forms.Cursor]::Position
  $insideMenu = Test-PointInBounds $menu.Bounds $point
  $insideHud = Test-PointInBounds $form.Bounds $point
  if ($hitForm -and -not $hitForm.IsDisposed) {
    $insideHud = $insideHud -or (Test-PointInBounds $hitForm.Bounds $point)
  }

  if ($insideMenu -or $insideHud) {
    $script:hudMenuLastInsideAt = $now
  }

  $buttons = [System.Windows.Forms.Control]::MouseButtons
  if (-not $script:hudMenuReadyForOutsideClick) {
    if ($buttons -eq [System.Windows.Forms.MouseButtons]::None) {
      $script:hudMenuReadyForOutsideClick = $true
    }
    return
  }

  if ($buttons -ne [System.Windows.Forms.MouseButtons]::None -and -not $insideMenu) {
    Hide-HudMenu
    return
  }

  if ((-not $insideMenu) -and (-not $insideHud) -and (($now - $script:hudMenuLastInsideAt).TotalMilliseconds -gt 1500)) {
    Hide-HudMenu
  }
}

function Request-FullscreenCheck([bool]$Immediate = $false) {
  if (-not $form -or $form.IsDisposed) { return }
  $minGapMs = if ($script:dockTargetHandle -ne [IntPtr]::Zero) { 40 } else { 250 }
  if (-not $Immediate -and (([datetime]::UtcNow - $script:lastFullscreenCheckUtc).TotalMilliseconds -lt $minGapMs)) {
    return
  }
  if ($form.InvokeRequired) {
    if ($script:fullscreenCheckPending) { return }
    $script:fullscreenCheckPending = $true
    try {
      $form.BeginInvoke([Action]{
        $script:fullscreenCheckPending = $false
        Apply-DockPendingMoveSizeState
        Update-HudVisibilityForFullscreen
        Update-HudDockPlacement
      }) | Out-Null
    } catch {
      $script:fullscreenCheckPending = $false
    }
    return
  }
  Apply-DockPendingMoveSizeState
  Update-HudVisibilityForFullscreen
  Update-HudDockPlacement
}

$script:fullscreenEventCallback = $null
$script:fullscreenEventHooks = @()

function Start-FullscreenEventHooks {
  if ($script:fullscreenEventCallback) { return }
  $script:fullscreenEventCallback = [AiBatteryWinEventDelegate]{
    param($hook, $eventType, $hwnd, $idObject, $idChild, $eventThread, $eventTime)
    if ($idChild -ne 0) { return }
    if ($script:dockTargetHandle -ne [IntPtr]::Zero) {
      if (($eventType -eq [AiBatteryNative]::EVENT_SYSTEM_MOVESIZESTART -or
          $eventType -eq [AiBatteryNative]::EVENT_SYSTEM_MOVESIZEEND) -and
          $hwnd -eq $script:dockTargetHandle) {
        Set-DockPendingMoveSizeState ($eventType -eq [AiBatteryNative]::EVENT_SYSTEM_MOVESIZESTART)
        Request-FullscreenCheck $true
        return
      }
      # Global reorder/location traffic is noisy and made the dock repeatedly
      # show itself. The 150ms fallback still maintains relative Z-order.
      if ($hwnd -ne $script:dockTargetHandle) { return }
    }
    if ($idObject -ne [AiBatteryNative]::OBJID_WINDOW) { return }
    $isImmediate = (
      $eventType -eq [AiBatteryNative]::EVENT_SYSTEM_FOREGROUND -or
      $eventType -eq [AiBatteryNative]::EVENT_OBJECT_SHOW -or
      $eventType -eq [AiBatteryNative]::EVENT_OBJECT_HIDE -or
      $eventType -eq [AiBatteryNative]::EVENT_OBJECT_CLOAKED -or
      $eventType -eq [AiBatteryNative]::EVENT_OBJECT_UNCLOAKED
    )
    Request-FullscreenCheck $isImmediate
  }

  $events = if ($script:dockTargetHandle -ne [IntPtr]::Zero) {
    @(
      [AiBatteryNative]::EVENT_SYSTEM_FOREGROUND,
      [AiBatteryNative]::EVENT_SYSTEM_MOVESIZESTART,
      [AiBatteryNative]::EVENT_SYSTEM_MOVESIZEEND,
      [AiBatteryNative]::EVENT_OBJECT_SHOW,
      [AiBatteryNative]::EVENT_OBJECT_HIDE,
      [AiBatteryNative]::EVENT_OBJECT_REORDER,
      [AiBatteryNative]::EVENT_OBJECT_LOCATIONCHANGE,
      [AiBatteryNative]::EVENT_OBJECT_CLOAKED,
      [AiBatteryNative]::EVENT_OBJECT_UNCLOAKED
    )
  } else {
    # Floating HUD does not need global LOCATIONCHANGE (which fires hundreds of
    # times/sec on every scroll/animation in every app). Foreground/show/hide/
    # cloak/reorder + the 1s fallback timer catch all fullscreen transitions.
    @(
      [AiBatteryNative]::EVENT_SYSTEM_FOREGROUND,
      [AiBatteryNative]::EVENT_OBJECT_SHOW,
      [AiBatteryNative]::EVENT_OBJECT_HIDE,
      [AiBatteryNative]::EVENT_OBJECT_REORDER,
      [AiBatteryNative]::EVENT_OBJECT_CLOAKED,
      [AiBatteryNative]::EVENT_OBJECT_UNCLOAKED
    )
  }
  $flags = [AiBatteryNative]::WINEVENT_OUTOFCONTEXT -bor [AiBatteryNative]::WINEVENT_SKIPOWNPROCESS
  foreach ($eventId in $events) {
    try {
      $hook = [AiBatteryNative]::SetWinEventHook($eventId, $eventId, [IntPtr]::Zero, $script:fullscreenEventCallback, 0, 0, $flags)
      if ($hook -ne [IntPtr]::Zero) {
        $script:fullscreenEventHooks += $hook
      }
    } catch {
      # Polling still covers older or restricted Windows environments.
    }
  }
}

function Stop-FullscreenEventHooks {
  foreach ($hook in $script:fullscreenEventHooks) {
    try {
      [AiBatteryNative]::UnhookWinEvent($hook) | Out-Null
    } catch {
      # The hook may already be gone during shutdown.
    }
  }
  $script:fullscreenEventHooks = @()
  $script:fullscreenEventCallback = $null
}

. (Join-Path $PSScriptRoot "controls.ps1")

$script:powerModeChangedHandler = $null
try {
  $script:powerModeChangedHandler = [Microsoft.Win32.PowerModeChangedEventHandler]{
    param($sender, $eventArgs)
    if ($eventArgs -and $eventArgs.Mode -eq [Microsoft.Win32.PowerModes]::Resume) {
      if ($form -and -not $form.IsDisposed) {
        try {
          if ($form.InvokeRequired) {
            $form.BeginInvoke([Action]{ Handle-HudSystemResume }) | Out-Null
          } else {
            Handle-HudSystemResume
          }
        } catch { }
      }
    }
  }
  [Microsoft.Win32.SystemEvents]::add_PowerModeChanged($script:powerModeChangedHandler)
} catch {
  $script:powerModeChangedHandler = $null
}

$form.add_FormClosed({
  if ($script:powerModeChangedHandler) {
    try { [Microsoft.Win32.SystemEvents]::remove_PowerModeChanged($script:powerModeChangedHandler) } catch { }
    $script:powerModeChangedHandler = $null
  }
  Remove-HudDockHostMarker
  try { Restore-DockTargetSpace } catch { }
  if ($canMove) {
    Write-HudPosition $form.Location
  }
  $timer.Stop()
  $timer.Dispose()
  $topMostTimer.Stop()
  $topMostTimer.Dispose()
  $menuAutoHideTimer.Stop()
  $menuAutoHideTimer.Dispose()
  Stop-FullscreenEventHooks
  Stop-SnapshotFetch
  Dispose-ActiveActionWatchers
  foreach ($box in @($codexIconLabel, $claudeIconLabel, $antigravityHudControls[1])) {
    if ($box.Image) {
      $box.Image.Dispose()
      $box.Image = $null
    }
  }
  if ($menu -and -not $menu.IsDisposed) {
    $menu.Dispose()
  }
  $font.Dispose()
  $symbolFont.Dispose()
  if ($menuFont) { $menuFont.Dispose() }
  if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed) {
    $script:detailPopupForm.Close()
    $script:detailPopupForm.Dispose()
  }
  if ($hitForm -and -not $hitForm.IsDisposed) {
    $hitForm.Close()
    $hitForm.Dispose()
  }
  Release-SingleInstance
})

$form.add_LocationChanged({
  # No position save here: writing the state file on every drag pixel causes
  # visible hitches. MouseUp and Resize-HudToContent persist the placement.
  Sync-HitFormBounds
})
$form.add_SizeChanged({
  Set-DockedTuiWindowRegion
  Sync-HitFormBounds
})
$form.add_Shown({
  if (-not $script:dockTuiStatusline) {
    Resize-HudToContent
  }
  Update-HudVisibilityForFullscreen
  Show-HitForm
  Update-HudDockPlacement
  Signal-HudReady
})

Set-Position
$script:positionSaveReady = $true

$diskSnapshot = Read-HudSnapshot
if ($script:initialHudSnapshot) {
  $script:latestSnapshot = Merge-HudSnapshot $script:initialHudSnapshot $diskSnapshot
  $script:initialHudSnapshot = $null
  Write-HudSnapshot $script:latestSnapshot
} else {
  $script:latestSnapshot = $diskSnapshot
}
$script:latestSnapshot = Get-CurrentHudSnapshot $script:latestSnapshot
Update-HudFromSnapshot $script:latestSnapshot
Start-SnapshotFetch
$style = [AiBatteryNative]::GetWindowLong($form.Handle, [AiBatteryNative]::GWL_EXSTYLE)
$style = $style -bor [AiBatteryNative]::WS_EX_TOOLWINDOW -bor [AiBatteryNative]::WS_EX_NOACTIVATE
if ($ClickThrough) {
  $style = $style -bor [AiBatteryNative]::WS_EX_TRANSPARENT
}
[AiBatteryNative]::SetWindowLong($form.Handle, [AiBatteryNative]::GWL_EXSTYLE, $style) | Out-Null
if ($script:dockTuiStatusline) {
  $rounded = [AiBatteryNative]::DWMWCP_ROUND
  try {
    [AiBatteryNative]::DwmSetWindowAttribute($form.Handle, [AiBatteryNative]::DWMWA_WINDOW_CORNER_PREFERENCE, [ref]$rounded, 4) | Out-Null
  } catch { }
  Set-DockedTuiWindowRegion
}
$timer.Start()
Start-FullscreenEventHooks
$topMostTimer.Start()
Write-HudDockHostMarker
if ($env:AI_BATTERY_HUD_DEBUG_LOG) { Add-Content $env:AI_BATTERY_HUD_DEBUG_LOG "run dockTarget=$([Int64]$script:dockTargetHandle)" }
[System.Windows.Forms.Application]::Run($form)
if ($env:AI_BATTERY_HUD_DEBUG_LOG) { Add-Content $env:AI_BATTERY_HUD_DEBUG_LOG "run returned" }
