function Limit-Number([int]$Value, [int]$Min, [int]$Max) {
  if ($Max -lt $Min) { return $Min }
  return [math]::Max($Min, [math]::Min($Max, $Value))
}

function Set-HudAnchorFromPlacement($Location, [Nullable[int]]$Width, [Nullable[int]]$Height) {
  $placementWidth = if ($null -ne $Width -and $Width -gt 0) { [int]$Width } else { [int]$form.Width }
  $placementHeight = if ($null -ne $Height -and $Height -gt 0) { [int]$Height } else { [int]$form.Height }
  $center = [System.Drawing.Point]::new(
    [int]($Location.X + [math]::Floor($placementWidth / 2)),
    [int]($Location.Y + [math]::Floor($placementHeight / 2))
  )
  $bounds = [System.Windows.Forms.Screen]::FromPoint($center).Bounds
  $leftDistance = [math]::Abs($Location.X - $bounds.Left)
  $rightDistance = [math]::Abs($bounds.Right - ($Location.X + $placementWidth))
  $topDistance = [math]::Abs($Location.Y - $bounds.Top)
  $bottomDistance = [math]::Abs($bounds.Bottom - ($Location.Y + $placementHeight))

  $script:hudAnchorX = if ($rightDistance -lt $leftDistance) { "right" } else { "left" }
  $script:hudAnchorY = if ($bottomDistance -lt $topDistance) { "bottom" } else { "top" }
}

function Set-HudAnchorFromPositionKeyword {
  $script:hudAnchorX = if ($Position -like "*left*") { "left" } else { "right" }
  $script:hudAnchorY = if ($Position -like "top*") { "top" } else { "bottom" }
}

function Get-WindowRectObject([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return $null }
  $rect = New-Object AiBatteryRect
  if (-not [AiBatteryNative]::GetWindowRect($Handle, [ref]$rect)) { return $null }
  return [PSCustomObject]@{
    Left = [int]$rect.Left
    Top = [int]$rect.Top
    Right = [int]$rect.Right
    Bottom = [int]$rect.Bottom
    Width = [int]($rect.Right - $rect.Left)
    Height = [int]($rect.Bottom - $rect.Top)
  }
}

function Get-WindowVisibleRectObject([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return $null }
  $extRect = New-Object AiBatteryRect
  try {
    $hr = [AiBatteryNative]::DwmGetWindowAttributeRect(
      $Handle,
      [AiBatteryNative]::DWMWA_EXTENDED_FRAME_BOUNDS,
      [ref]$extRect,
      [System.Runtime.InteropServices.Marshal]::SizeOf([type][AiBatteryRect])
    )
    if ($hr -eq 0) {
      $extW = [int]($extRect.Right - $extRect.Left)
      $extH = [int]($extRect.Bottom - $extRect.Top)
      if ($extW -gt 0 -and $extH -gt 0) {
        return [PSCustomObject]@{
          Left = [int]$extRect.Left
          Top = [int]$extRect.Top
          Right = [int]$extRect.Right
          Bottom = [int]$extRect.Bottom
          Width = $extW
          Height = $extH
        }
      }
    }
  } catch { }
  return Get-WindowRectObject $Handle
}

function Get-MonitorBoundsInfo([IntPtr]$Monitor) {
  if ($Monitor -eq [IntPtr]::Zero) { return $null }
  $info = New-Object AiBatteryMonitorInfo
  $info.CbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
  if (-not [AiBatteryNative]::GetMonitorInfo($Monitor, [ref]$info)) { return $null }
  return [PSCustomObject]@{
    Monitor = [PSCustomObject]@{
      Left = [int]$info.Monitor.Left
      Top = [int]$info.Monitor.Top
      Right = [int]$info.Monitor.Right
      Bottom = [int]$info.Monitor.Bottom
      Width = [int]($info.Monitor.Right - $info.Monitor.Left)
      Height = [int]($info.Monitor.Bottom - $info.Monitor.Top)
    }
    Work = [PSCustomObject]@{
      Left = [int]$info.Work.Left
      Top = [int]$info.Work.Top
      Right = [int]$info.Work.Right
      Bottom = [int]$info.Work.Bottom
      Width = [int]($info.Work.Right - $info.Work.Left)
      Height = [int]($info.Work.Bottom - $info.Work.Top)
    }
  }
}

function Get-MonitorRectObject([IntPtr]$Monitor) {
  $bounds = Get-MonitorBoundsInfo $Monitor
  if (-not $bounds) { return $null }
  return $bounds.Monitor
}

function Test-RectCoversMonitor($WindowRect, $MonitorRect, [int]$Tolerance = 2) {
  if (-not $WindowRect -or -not $MonitorRect) { return $false }
  return (
    $WindowRect.Left -le ($MonitorRect.Left + $Tolerance) -and
    $WindowRect.Top -le ($MonitorRect.Top + $Tolerance) -and
    $WindowRect.Right -ge ($MonitorRect.Right - $Tolerance) -and
    $WindowRect.Bottom -ge ($MonitorRect.Bottom - $Tolerance)
  )
}

function Test-WindowIsStandardMaximizedOverAutoHideTaskbar([bool]$IsZoomed, [int]$Style, $MonitorRect, $WorkRect) {
  if (-not $IsZoomed -or -not $MonitorRect -or -not $WorkRect) { return $false }
  # Only distinguish maximized framed windows when the monitor has no reserved
  # taskbar band (auto-hide taskbar or secondary monitor without a taskbar).
  if (-not (Test-RectCoversMonitor $WorkRect $MonitorRect 6)) { return $false }
  $caption = 0x00C00000
  $thickFrame = 0x00040000
  return (($Style -band $caption) -eq $caption) -and (($Style -band $thickFrame) -eq $thickFrame)
}

function Test-WindowBlocksLowerFullscreen([int]$ExStyle, [bool]$IsForeground) {
  $transparent = 0x20
  $toolWindow = 0x80
  $noActivate = 0x08000000
  $topMost = 0x00000008
  if (($ExStyle -band ($transparent -bor $toolWindow -bor $noActivate)) -ne 0) {
    return $false
  }
  # Background always-on-top overlays (PiP, FPS/chat widgets, recording HUDs)
  # sit above non-topmost fullscreen windows in Z-order and must not mask them.
  if ((($ExStyle -band $topMost) -ne 0) -and (-not $IsForeground)) {
    return $false
  }
  return $true
}

function Test-RectIsSubstantialOnMonitor($WindowRect, $MonitorRect) {
  if (-not $WindowRect -or -not $MonitorRect) { return $false }
  $left = [math]::Max([int]$WindowRect.Left, [int]$MonitorRect.Left)
  $top = [math]::Max([int]$WindowRect.Top, [int]$MonitorRect.Top)
  $right = [math]::Min([int]$WindowRect.Right, [int]$MonitorRect.Right)
  $bottom = [math]::Min([int]$WindowRect.Bottom, [int]$MonitorRect.Bottom)
  $width = [math]::Max(0, $right - $left)
  $height = [math]::Max(0, $bottom - $top)
  $monitorArea = [math]::Max(1, [int]$MonitorRect.Width * [int]$MonitorRect.Height)
  $windowArea = $width * $height
  return (($windowArea / $monitorArea) -ge 0.20)
}

function Test-HudWindowHandle([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return $false }
  if ($form -and -not $form.IsDisposed -and $Handle -eq $form.Handle) { return $true }
  if ($hitForm -and -not $hitForm.IsDisposed -and $Handle -eq $hitForm.Handle) { return $true }
  if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $Handle -eq $script:detailPopupForm.Handle) { return $true }
  return $false
}

function Get-WindowClassName([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return "" }
  $builder = New-Object System.Text.StringBuilder 256
  [AiBatteryNative]::GetClassName($Handle, $builder, $builder.Capacity) | Out-Null
  return $builder.ToString()
}

function Test-WindowCloaked([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return $false }
  $value = 0
  try {
    $hr = [AiBatteryNative]::DwmGetWindowAttribute($Handle, [AiBatteryNative]::DWMWA_CLOAKED, [ref]$value, 4)
  } catch {
    return $false
  }
  if ($hr -ne 0) { return $false }
  return ($value -ne 0)
}

function Get-UserNotificationState {
  $state = 0
  try {
    $hr = [AiBatteryNative]::SHQueryUserNotificationState([ref]$state)
    if ($hr -eq 0) { return [int]$state }
  } catch { }
  return 0
}

# Desktop and shell surfaces span the monitor or sit in the topmost band,
# so they must neither trigger fullscreen hiding nor mask a fullscreen window.
$script:hudSkipWindowClasses = @(
  "Shell_TrayWnd",
  "Shell_SecondaryTrayWnd",
  "NotifyIconOverflowWindow",
  "TopLevelWindowForOverflowXamlIsland",
  "XamlExplorerHostIslandWindow",
  "EdgeUiInputTopWndClass",
  "EdgeUiInputWndClass",
  "ForegroundStaging",
  "MultitaskingViewFrame",
  "TaskListThumbnailWnd",
  "ThumbnailDeviceHelperWnd",
  "ApplicationManager_DesktopShellWindow",
  "Progman",
  "WorkerW"
)

function Test-FullscreenOnHudMonitor {
  if (-not $form -or $form.IsDisposed) { return $false }
  $hudMonitor = [AiBatteryNative]::MonitorFromWindow($form.Handle, [AiBatteryNative]::MONITOR_DEFAULTTONEAREST)
  if ($hudMonitor -eq [IntPtr]::Zero) { return $false }
  $monitorBounds = Get-MonitorBoundsInfo $hudMonitor
  if (-not $monitorBounds) { return $false }
  $monitorRect = $monitorBounds.Monitor
  $workRect = $monitorBounds.Work

  $foreground = [AiBatteryNative]::GetForegroundWindow()
  $quns = Get-UserNotificationState
  if (($quns -eq [AiBatteryNative]::QUNS_BUSY -or
       $quns -eq [AiBatteryNative]::QUNS_RUNNING_D3D_FULL_SCREEN -or
       $quns -eq [AiBatteryNative]::QUNS_PRESENTATION_MODE) -and
      $foreground -ne [IntPtr]::Zero -and
      (-not (Test-HudWindowHandle $foreground)) -and
      ([AiBatteryNative]::MonitorFromWindow($foreground, [AiBatteryNative]::MONITOR_DEFAULTTONEAREST) -eq $hudMonitor) -and
      ($script:hudSkipWindowClasses -notcontains (Get-WindowClassName $foreground))) {
    return $true
  }

  # Walk the Z-order from the top down. Transient overlays, click-through
  # surfaces, and background always-on-top utilities are ignored so we still
  # detect fullscreen videos, games, and F11 windows beneath them. A
  # substantial normal interactive window stops the search.
  $handle = [AiBatteryNative]::GetTopWindow([IntPtr]::Zero)
  for ($scanned = 0; $scanned -lt 4096 -and $handle -ne [IntPtr]::Zero; $scanned += 1) {
    $next = [AiBatteryNative]::GetWindow($handle, [AiBatteryNative]::GW_HWNDNEXT)
    # Filter cheapest-first: most windows are hidden or live on another monitor.
    if ((-not (Test-HudWindowHandle $handle)) -and
        [AiBatteryNative]::IsWindowVisible($handle) -and
        (-not [AiBatteryNative]::IsIconic($handle)) -and
        ([AiBatteryNative]::MonitorFromWindow($handle, [AiBatteryNative]::MONITOR_DEFAULTTONEAREST) -eq $hudMonitor) -and
        (-not (Test-WindowCloaked $handle)) -and
        ($script:hudSkipWindowClasses -notcontains (Get-WindowClassName $handle))) {
      $exStyle = [AiBatteryNative]::GetWindowLong($handle, [AiBatteryNative]::GWL_EXSTYLE)
      if (($exStyle -band [AiBatteryNative]::WS_EX_TRANSPARENT) -eq 0) {
        $windowRect = Get-WindowVisibleRectObject $handle
        if ($windowRect -and $windowRect.Width -gt 0 -and $windowRect.Height -gt 0) {
          if (Test-RectCoversMonitor $windowRect $monitorRect) {
            $style = [AiBatteryNative]::GetWindowLong($handle, [AiBatteryNative]::GWL_STYLE)
            $isZoomed = [AiBatteryNative]::IsZoomed($handle)
            if (-not (Test-WindowIsStandardMaximizedOverAutoHideTaskbar $isZoomed $style $monitorRect $workRect)) {
              return $true
            }
            if (Test-WindowBlocksLowerFullscreen $exStyle ($handle -eq $foreground)) {
              return $false
            }
          } elseif ((Test-RectIsSubstantialOnMonitor $windowRect $monitorRect) -and
                    (Test-WindowBlocksLowerFullscreen $exStyle ($handle -eq $foreground))) {
            return $false
          }
        }
      }
    }
    $handle = $next
  }

  return $false
}

function Set-TaskbarPosition {
  $taskbarHandle = [AiBatteryNative]::FindWindow("Shell_TrayWnd", $null)
  if ($taskbarHandle -eq [IntPtr]::Zero) { return $false }

  $taskbarRect = Get-WindowRectObject $taskbarHandle
  if (-not $taskbarRect) { return $false }

  $trayHandle = [AiBatteryNative]::FindWindowEx($taskbarHandle, [IntPtr]::Zero, "TrayNotifyWnd", $null)
  $trayRect = Get-WindowRectObject $trayHandle
  if (-not $trayRect) {
    $trayRect = [PSCustomObject]@{
      Left = $taskbarRect.Right
      Top = $taskbarRect.Bottom
      Right = $taskbarRect.Right
      Bottom = $taskbarRect.Bottom
      Width = 0
      Height = 0
    }
  }

  $screen = [System.Windows.Forms.Screen]::FromHandle($taskbarHandle)
  $bounds = $screen.Bounds
  $margin = 6
  $isHorizontal = $taskbarRect.Width -ge $taskbarRect.Height

  if ($isHorizontal) {
    $x = $trayRect.Left - $form.Width - $margin
    $y = $taskbarRect.Top + [math]::Floor(($taskbarRect.Height - $form.Height) / 2)
  } else {
    $isLeft = $taskbarRect.Left -le $bounds.Left
    $x = if ($isLeft) { $taskbarRect.Right + $margin } else { $taskbarRect.Left - $form.Width - $margin }
    $y = $trayRect.Top - $form.Height - $margin
  }

  $x = Limit-Number $x ($bounds.Left + $margin) ($bounds.Right - $form.Width - $margin)
  $y = Limit-Number $y ($bounds.Top + $margin) ($bounds.Bottom - $form.Height - $margin)
  $form.Location = [System.Drawing.Point]::new([int]$x, [int]$y)
  Set-HudAnchorFromPlacement $form.Location ([Nullable[int]]$form.Width) ([Nullable[int]]$form.Height)
  return $true
}

function Get-OnScreenPoint([int]$X, [int]$Y, [int]$W, [int]$H) {
  $rect = [System.Drawing.Rectangle]::new($X, $Y, [math]::Max(1, $W), [math]::Max(1, $H))
  foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
    # Compare against the full monitor bounds, not the working area: sitting
    # on top of the taskbar is this HUD's primary use case, and the taskbar
    # band is outside every working area.
    $overlap = [System.Drawing.Rectangle]::Intersect($screen.Bounds, $rect)
    if ($overlap.Width -ge 24 -and $overlap.Height -ge 10) {
      return [System.Drawing.Point]::new($X, $Y)
    }
  }

  # The saved spot is no longer on any screen (monitor unplugged or layout
  # changed), so pull the HUD back into the primary working area.
  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $margin = 18
  $newX = Limit-Number $X ($area.Left + $margin) ($area.Right - $W - $margin)
  $newY = Limit-Number $Y ($area.Top + $margin) ($area.Bottom - $H - $margin)
  return [System.Drawing.Point]::new([int]$newX, [int]$newY)
}

function Set-Position {
  if ($DockWindowHandle -ne 0) {
    Update-HudDockPlacement
    return
  }
  if ($Position -eq "saved") {
    $savedPlacement = Read-HudPlacement
    if ($savedPlacement) {
      if ($null -ne $savedPlacement.Width -and $savedPlacement.Width -gt 0) {
        $form.Width = [int]$savedPlacement.Width
      }
      if ($null -ne $savedPlacement.Height -and $savedPlacement.Height -gt 0) {
        $form.Height = [int]$savedPlacement.Height
      }
      $form.Location = Get-OnScreenPoint ([int]$savedPlacement.X) ([int]$savedPlacement.Y) ([int]$form.Width) ([int]$form.Height)
      Set-HudAnchorFromPlacement $form.Location ([Nullable[int]]$form.Width) ([Nullable[int]]$form.Height)
      return
    }
  }

  if ($Position -eq "taskbar") {
    if (Set-TaskbarPosition) { return }
  }

  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $margin = if ($Mode -eq "statusline") { 8 } else { 18 }
  $x = if ($Position -like "*left*") {
    $area.Left + $margin
  } elseif ($Position -like "*center*") {
    $area.Left + [math]::Floor(($area.Width - $form.Width) / 2)
  } else {
    $area.Right - $form.Width - $margin
  }
  $y = if ($Position -like "top*") { $area.Top + $margin } else { $area.Bottom - $form.Height - $margin }
  $form.Location = [System.Drawing.Point]::new($x, $y)
  Set-HudAnchorFromPositionKeyword
}

function Ensure-HudTopMost {
  if (-not $form -or $form.IsDisposed) { return }
  if ($script:hudHiddenForFullscreen -or $script:hudHiddenForDock) { return }
  if ($null -ne $script:dockTargetHandle -and $script:dockTargetHandle -ne [IntPtr]::Zero) {
    # Docked HUDs are z-ordered against the terminal window instead of the
    # topmost band; Sync-HudDockZOrder maintains that on every placement tick.
    return
  }
  if ($hitForm -and -not $hitForm.IsDisposed -and $hitForm.Visible) {
    $hitForm.TopMost = $true
    [AiBatteryNative]::SetWindowPos(
      $hitForm.Handle,
      [AiBatteryNative]::HWND_TOPMOST,
      0,
      0,
      0,
      0,
      [AiBatteryNative]::SWP_NOMOVE -bor [AiBatteryNative]::SWP_NOSIZE -bor [AiBatteryNative]::SWP_NOACTIVATE -bor [AiBatteryNative]::SWP_SHOWWINDOW
    ) | Out-Null
  }
  $form.TopMost = $true
  [AiBatteryNative]::SetWindowPos(
    $form.Handle,
    [AiBatteryNative]::HWND_TOPMOST,
    0,
    0,
    0,
    0,
    [AiBatteryNative]::SWP_NOMOVE -bor [AiBatteryNative]::SWP_NOSIZE -bor [AiBatteryNative]::SWP_NOACTIVATE -bor [AiBatteryNative]::SWP_SHOWWINDOW
  ) | Out-Null
}

$script:hudHiddenForDock = $false

function Apply-HudHiddenState {
  $hidden = $script:hudHiddenForFullscreen -or $script:hudHiddenForDock
  if ($env:AI_BATTERY_HUD_DEBUG_LOG) {
    try { Add-Content $env:AI_BATTERY_HUD_DEBUG_LOG "apply hidden=$hidden fullscreen=$($script:hudHiddenForFullscreen) dock=$($script:hudHiddenForDock) formVisible=$($form -and -not $form.IsDisposed -and $form.Visible)" } catch { }
  }
  if ($hidden) {
    Hide-HudMenu
    if (Get-Command Hide-HorizontalDetailPopup -ErrorAction SilentlyContinue) {
      Hide-HorizontalDetailPopup
    }
    if ($hitForm -and -not $hitForm.IsDisposed) {
      [AiBatteryNative]::ShowWindow($hitForm.Handle, [AiBatteryNative]::SW_HIDE) | Out-Null
      if ($hitForm.Visible) { $hitForm.Hide() }
    }
    if ($form -and -not $form.IsDisposed) {
      [AiBatteryNative]::ShowWindow($form.Handle, [AiBatteryNative]::SW_HIDE) | Out-Null
      if ($form.Visible) { $form.Hide() }
    }
    return
  }

  if ($form -and -not $form.IsDisposed) {
    if (-not $form.Visible) { $form.Show() }
    # Always issue the native show: the managed Visible flag reports true even
    # when the first Show() was suppressed by an SW_HIDE STARTUPINFO.
    [AiBatteryNative]::ShowWindow($form.Handle, [AiBatteryNative]::SW_SHOWNOACTIVATE) | Out-Null
  }
  Show-HitForm
  Sync-HitFormBounds
}

function Set-HudHiddenForFullscreen([bool]$Hidden) {
  if ($Hidden -and $script:hudHiddenForFullscreen) {
    $stillVisible = ($form -and -not $form.IsDisposed -and $form.Visible) -or
      ($hitForm -and -not $hitForm.IsDisposed -and $hitForm.Visible) -or
      ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible)
    if ($stillVisible) {
      Apply-HudHiddenState
      return
    }
  }
  if ($script:hudHiddenForFullscreen -eq $Hidden) { return }
  $script:hudHiddenForFullscreen = $Hidden
  Apply-HudHiddenState
}

function Set-HudHiddenForDock([bool]$Hidden) {
  if ($script:hudHiddenForDock -eq $Hidden) { return }
  $script:hudHiddenForDock = $Hidden
  Apply-HudHiddenState
}

# --- Terminal-docked placement -------------------------------------------
# When -DockWindowHandle is given, the terminal is shortened by one status
# row and a borderless HUD strip occupies the released pixels immediately
# below it. Codex keeps its native status line and owns its viewport directly;
# the HUD supplies only the second AI Battery row.
