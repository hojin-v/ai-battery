function Set-HudControlVisible($Control, [bool]$Visible) {
  # Visible reads false when a parent is hidden; Tag records the intended state.
  if ($Control.Tag -ne $Visible) {
    $Control.Visible = $Visible
    $Control.Tag = $Visible
  }
}

function Set-HudBatteryImage($Box, [Nullable[int]]$Percent, [bool]$Running) {
  if (-not $script:hudBatteryRenderKeys) { $script:hudBatteryRenderKeys = @{} }
  $key = "$Percent|$Running|$script:hudScale|$script:hudDarkText"
  if (-not $Box.Image -or $script:hudBatteryRenderKeys[$Box] -ne $key) {
    $image = New-BatteryImage $Percent $Running 36 16 $false
    $oldImage = $Box.Image
    $Box.AccessibleName = if ($null -eq $Percent) { "--" } else { [string][int]$Percent }
    $Box.ForeColor = Get-HudBatteryTextColor $Running
    $Box.Image = $image
    $script:hudBatteryRenderKeys[$Box] = $key
    if ($oldImage) { $oldImage.Dispose() }
  }
  Set-HudControlVisible $Box $true
}

function New-HudGlyphImage([string]$Kind, [System.Drawing.Color]$Color, [int]$Width = 21, [int]$Height = 18) {
  $surface = New-HudBitmapSurface $Width $Height
  $bitmap = $surface.Bitmap
  $graphics = $surface.Graphics
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $graphics.Clear([System.Drawing.Color]::Transparent)

  if ($Kind -eq "reset") {
    $pen = [System.Drawing.Pen]::new($Color, 2.1)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $brush = [System.Drawing.SolidBrush]::new($Color)
    try {
      $arcX = 3.6
      $arcY = 2.5
      $arcW = 13.0
      $arcH = 13.0
      $startAngle = 150.0
      $sweepAngle = 190.0
      $endAngle = ($startAngle + $sweepAngle) * [math]::PI / 180.0
      $centerX = $arcX + ($arcW / 2.0)
      $centerY = $arcY + ($arcH / 2.0)
      $radiusX = $arcW / 2.0
      $radiusY = $arcH / 2.0

      $graphics.DrawArc($pen, [single]$arcX, [single]$arcY, [single]$arcW, [single]$arcH, [single]$startAngle, [single]$sweepAngle)

      $tipX = $centerX + ($radiusX * [math]::Cos($endAngle))
      $tipY = $centerY + ($radiusY * [math]::Sin($endAngle))
      $dirX = -[math]::Sin($endAngle)
      $dirY = [math]::Cos($endAngle)
      $length = [math]::Sqrt(($dirX * $dirX) + ($dirY * $dirY))
      if ($length -gt 0) {
        $dirX = $dirX / $length
        $dirY = $dirY / $length
      }
      $normalX = -$dirY
      $normalY = $dirX
      $headLength = 4.8
      $headWidth = 3.3
      $baseX = $tipX - ($dirX * $headLength)
      $baseY = $tipY - ($dirY * $headLength)

      $points = @(
        [System.Drawing.PointF]::new([single]$tipX, [single]$tipY),
        [System.Drawing.PointF]::new([single]($baseX + ($normalX * $headWidth)), [single]($baseY + ($normalY * $headWidth))),
        [System.Drawing.PointF]::new([single]($baseX - ($normalX * $headWidth)), [single]($baseY - ($normalY * $headWidth)))
      )
      $graphics.FillPolygon($brush, $points)
    } finally {
      $pen.Dispose()
      $brush.Dispose()
      $graphics.Dispose()
    }
    return $bitmap
  }

  $sourceSize = 48
  $source = [System.Drawing.Bitmap]::new($sourceSize, $sourceSize)
  $sourceGraphics = [System.Drawing.Graphics]::FromImage($source)
  $sourceGraphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $sourceGraphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $sourceGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $sourceGraphics.Clear([System.Drawing.Color]::Transparent)

  $brush = [System.Drawing.SolidBrush]::new($Color)
  $format = [System.Drawing.StringFormat]::new()
  $format.Alignment = [System.Drawing.StringAlignment]::Center
  $format.LineAlignment = [System.Drawing.StringAlignment]::Near

  try {
    $glyph = [string][char]0x2466
    $maxIconWidth = 12
    $maxIconHeight = 12
    $sourceGraphics.DrawString(
      $glyph,
      $symbolFont,
      $brush,
      [System.Drawing.RectangleF]::new([single]0, [single]0, [single]$sourceSize, [single]$sourceSize),
      $format
    )

    $left = $sourceSize
    $top = $sourceSize
    $right = -1
    $bottom = -1
    for ($y = 0; $y -lt $sourceSize; $y += 1) {
      for ($x = 0; $x -lt $sourceSize; $x += 1) {
        if ($source.GetPixel($x, $y).A -gt 0) {
          if ($x -lt $left) { $left = $x }
          if ($x -gt $right) { $right = $x }
          if ($y -lt $top) { $top = $y }
          if ($y -gt $bottom) { $bottom = $y }
        }
      }
    }

    if ($right -ge $left -and $bottom -ge $top) {
      $sourceRect = [System.Drawing.Rectangle]::new($left, $top, ($right - $left + 1), ($bottom - $top + 1))
      $scale = [math]::Min(1.0, [math]::Min(($maxIconWidth / [double]$sourceRect.Width), ($maxIconHeight / [double]$sourceRect.Height)))
      $targetWidth = [math]::Max(1, [int][math]::Round($sourceRect.Width * $scale))
      $targetHeight = [math]::Max(1, [int][math]::Round($sourceRect.Height * $scale))
      $targetX = [math]::Floor(($Width - $targetWidth) / 2)
      $targetY = [math]::Floor(($Height - $targetHeight) / 2)
      $targetRect = [System.Drawing.Rectangle]::new([int]$targetX, [int]$targetY, $targetWidth, $targetHeight)
      $graphics.DrawImage($source, $targetRect, $sourceRect, [System.Drawing.GraphicsUnit]::Pixel)
    }
  } finally {
    $brush.Dispose()
    $format.Dispose()
    $sourceGraphics.Dispose()
    $source.Dispose()
    $graphics.Dispose()
  }

  return $bitmap
}

function Set-HudLineIconImage($Box, [string]$Kind, [string]$Value, [System.Drawing.Color]$Color) {
  $oldImage = $Box.Image
  if ([string]::IsNullOrWhiteSpace($Value)) {
    $Box.Image = $null
    $Box.Visible = $false
  } else {
    $Box.Image = New-HudGlyphImage $Kind $Color
    $Box.Visible = $true
  }
  if ($oldImage) { $oldImage.Dispose() }
}

function Set-HudMetricLabel($Label, [string]$Value, [System.Drawing.Color]$Color, [Nullable[int]]$FixedWidth = $null) {
  $Label.Text = $Value
  $Label.ForeColor = $Color
  if ([string]::IsNullOrWhiteSpace($Value)) {
    $Label.Width = 0
    Set-HudControlVisible $Label $false
  } else {
    $Label.Width = if ($null -ne $FixedWidth -and $FixedWidth -gt 0) {
      [int]$FixedWidth
    } else {
      (Get-LabelTextWidth $Label) + (Scale-HudValue 1)
    }
    Set-HudControlVisible $Label $true
  }
}

function Set-HudDivider($Divider, [string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) {
    Set-HudControlVisible $Divider $false
    $Divider.Width = 0
  } else {
    Set-HudControlVisible $Divider $true
    $Divider.Width = Scale-HudValue 1
  }
}

function Get-HudTextWidth([string]$Value, $Font = $font) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return 0 }
  return [System.Windows.Forms.TextRenderer]::MeasureText(
    $Value,
    $Font,
    [System.Drawing.Size]::new(1000, 1000),
    [System.Windows.Forms.TextFormatFlags]::NoPadding
  ).Width
}

function Get-SharedHudColumnWidth([string[]]$Values, [int]$Minimum = 0) {
  $width = Scale-HudValue $Minimum
  foreach ($value in $Values) {
    $width = [math]::Max($width, (Get-HudTextWidth $value) + (Scale-HudValue 1))
  }
  return [int]$width
}

function Set-HudParts($Parts, $PrefixLabel, $BatteryBox, $Divider1, $ResetLabel, $Divider2, $WeekLabel, $ExtraLabel, [Nullable[int]]$ResetWidth = $null, [Nullable[int]]$WeekWidth = $null, [Nullable[int]]$PrefixWidth = $null) {
  $PrefixLabel.Text = $Parts.Prefix
  $PrefixLabel.ForeColor = $Parts.TextColor
  $PrefixLabel.Width = if ($null -ne $PrefixWidth) { [int]$PrefixWidth } else { [math]::Max((Scale-HudValue 48), (Get-LabelTextWidth $PrefixLabel) + (Scale-HudValue 1)) }
  Set-HudControlVisible $PrefixLabel $true
  $BatteryBox.Width = Scale-HudValue 42
  Set-HudBatteryImage $BatteryBox $Parts.Percent $Parts.Running
  Set-HudDivider $Divider1 $Parts.ResetValue
  Set-HudMetricLabel $ResetLabel $Parts.ResetValue $Parts.TextColor $ResetWidth
  Set-HudDivider $Divider2 $Parts.WeekValue
  Set-HudMetricLabel $WeekLabel $Parts.WeekValue $Parts.TextColor $WeekWidth
  Set-HudMetricLabel $ExtraLabel $Parts.ExtraText $Parts.TextColor
}

function Set-HudControlsVisible($Controls, [bool]$Visible) {
  foreach ($control in $Controls) {
    Set-HudControlVisible $control $Visible
  }
}

function Get-LabelTextWidth($Label) {
  if (-not $Label.Text) { return 0 }
  return [System.Windows.Forms.TextRenderer]::MeasureText(
    $Label.Text,
    $Label.Font,
    [System.Drawing.Size]::new(1000, 1000),
    [System.Windows.Forms.TextFormatFlags]::NoPadding
  ).Width
}

function Get-ControlLayoutWidth($Control) {
  # Control.Visible reads as $false while the form is still hidden, so track
  # the intended visibility in Tag to keep pre-show layout math correct.
  if ($Control.Tag -ne $true) { return 0 }
  $baseWidth = $Control.Width
  return $baseWidth + $Control.Margin.Left + $Control.Margin.Right
}

function Get-HudControlsWidth($Controls) {
  $width = 0
  foreach ($control in $Controls) {
    $width += Get-ControlLayoutWidth $control
  }
  return $width
}

function Resize-HudToContent {
  if ($Mode -eq "tray") { return }

  $oldRight = $form.Left + $form.Width
  $oldBottom = $form.Top + $form.Height
  $visibleCount = @($script:hudVisibleProviders).Count
  if ($providerDivider) { $providerDivider.Visible = $false; $providerDivider.Tag = $false }
  if ($script:dockTuiStatusline) {
    Set-DockedTuiWindowRegion
    Sync-HitFormBounds
    return
  }
  if ($script:hudHorizontalPanel) {
    if ($script:hudCustomLayout -eq "rail") {
      $railSize = Measure-VerticalRailHudSize $script:latestHudTexts
      $desiredWidth = $railSize.Width
      $desiredHeight = $railSize.Height
    } else {
      $desiredWidth = Measure-HorizontalBrandHudWidth $script:latestHudTexts $font
      $desiredHeight = Scale-HudValue 34
    }
    if (($form.Width -ne $desiredWidth) -or ($form.Height -ne $desiredHeight)) {
      $form.Size = [System.Drawing.Size]::new($desiredWidth, $desiredHeight)
      if (-not $script:resizeDrag) {
        $newX = if ($script:hudAnchorX -eq "right") { $oldRight - $form.Width } else { $form.Left }
        $newY = if ($script:hudAnchorY -eq "bottom") { $oldBottom - $form.Height } else { $form.Top }
        if ($script:positionSaveReady -and (Get-Command Get-OnScreenPoint -ErrorAction SilentlyContinue)) {
          $form.Location = Get-OnScreenPoint ([int]$newX) ([int]$newY) ([int]$form.Width) ([int]$form.Height)
        } else {
          $form.Location = [System.Drawing.Point]::new([int]$newX, [int]$newY)
        }
        Sync-HitFormBounds
        Save-HudPositionIfReady
      } else {
        Sync-HitFormBounds
      }
    }
    if ($script:horizontalPaintPanel) { $script:horizontalPaintPanel.Invalidate() }
    if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible) {
      Update-HorizontalDetailPopupBounds
    }
    return
  }
  $contentWidth = 0
  foreach ($name in $script:hudVisibleProviders) {
    $contentWidth = [math]::Max($contentWidth, (Get-HudControlsWidth $script:hudProviderRows[$name].Controls))
  }
  $desiredWidth = [math]::Max((Scale-HudValue 150), $panel.Padding.Left + $panel.Padding.Right + $contentWidth + (Scale-HudValue 1))
  $rowHeight = $script:hudTwoRowHeight - $script:hudOneRowHeight
  $desiredHeight = $script:hudOneRowHeight + [math]::Max(0, $visibleCount - 1) * $rowHeight
  for ($i = 0; $i -lt 3; $i += 1) {
    $sizeType = if ($i -lt $visibleCount) { [System.Windows.Forms.SizeType]::Percent } else { [System.Windows.Forms.SizeType]::Absolute }
    $height = if ($i -lt $visibleCount) { 100 / [math]::Max(1, $visibleCount) } else { 0 }
    $style = $panel.RowStyles[$i]
    if ($style.SizeType -ne $sizeType) { $style.SizeType = $sizeType }
    if ([math]::Abs($style.Height - $height) -gt 0.01) { $style.Height = $height }
  }

  if (([math]::Abs($form.Width - $desiredWidth) -gt 1) -or ($form.Height -ne $desiredHeight)) {
    $form.Size = [System.Drawing.Size]::new($desiredWidth, $desiredHeight)
    if (-not $script:resizeDrag) {
      $newX = if ($script:hudAnchorX -eq "right") { $oldRight - $form.Width } else { $form.Left }
      $newY = if ($script:hudAnchorY -eq "bottom") { $oldBottom - $form.Height } else { $form.Top }
      if ($script:positionSaveReady -and (Get-Command Get-OnScreenPoint -ErrorAction SilentlyContinue)) {
        $form.Location = Get-OnScreenPoint ([int]$newX) ([int]$newY) ([int]$form.Width) ([int]$form.Height)
      } else {
        $form.Location = [System.Drawing.Point]::new([int]$newX, [int]$newY)
      }
      Sync-HitFormBounds
      Save-HudPositionIfReady
    } else {
      Sync-HitFormBounds
    }
  }
}

function Show-HudMessage([string]$Message) {
  $key = "message:$Message|$script:hudScale|$script:hudDarkText|$script:hudContrastBackdrop|$script:hudCodexIconMode|$script:hudHorizontalPanel"
  if ($script:hudVisualKey -eq $key) { return }
  $script:hudVisualKey = $null
  $script:latestHudTexts = $null
  $script:hudHorizontalMessage = $Message
  $codexPrefixLabel.Text = $Message
  $codexPrefixLabel.ForeColor = Get-HudMutedTextColor
  $codexPrefixLabel.Width = (Get-LabelTextWidth $codexPrefixLabel) + (Scale-HudValue 1)
  $codexPrefixLabel.Visible = $true
  $codexPrefixLabel.Tag = $true
  foreach ($label in @($codexResetLabel, $codexWeekLabel, $codexExtraLabel, $claudePrefixLabel, $claudeResetLabel, $claudeWeekLabel, $claudeExtraLabel)) {
    $label.Text = ""
    $label.Width = 0
    $label.Visible = $false
    $label.Tag = $false
  }
  foreach ($divider in @($codexDivider1, $codexDivider2, $claudeDivider1, $claudeDivider2)) {
    $divider.Visible = $false
    $divider.Width = 0
    $divider.Tag = $false
  }
  Set-HudBatteryImage $codexIconLabel $null $false
  $oldImage = $claudeIconLabel.Image
  $claudeIconLabel.Image = $null
  $claudeIconLabel.Visible = $false
  $claudeIconLabel.Tag = $false
  if ($oldImage) { $oldImage.Dispose() }
  $script:codexRowVisible = $true
  $script:claudeRowVisible = $false
  Set-HudControlVisible $codexRow $true
  Set-HudControlVisible $claudeRow $false
  Set-HudControlVisible $antigravityRow $false
  Set-HudControlsVisible $antigravityHudControls $false
  $script:hudVisibleProviders = @("codex")
  if (-not $script:dockTuiStatusline -and $panel.GetRow($codexRow) -ne 0) { $panel.SetRow($codexRow, 0) }
  Resize-HudToContent
  $script:hudVisualKey = $key
}

function Update-HudFromSnapshot($Snapshot) {
  if (-not $Snapshot) {
    Show-HudMessage "AI Battery starting..."
    Invalidate-DockedTuiIfChanged $Snapshot
    Update-HudVisibilityForFullscreen
    return
  }

  try {
    $texts = ConvertTo-HudTexts $Snapshot
    if ($texts.Rows.Count -eq 0) {
      Show-HudMessage "No providers enabled"
      Invalidate-DockedTuiIfChanged $Snapshot
      Update-HudVisibilityForFullscreen
      return
    }
    # Timestamps and fetch metadata do not affect the frame. Keep polling and
    # caching fresh snapshots, but leave an identical screen untouched.
    $visualRows = @($texts.Rows | ForEach-Object {
      $acctSig = if ($_.Result -and $_.Result.accounts -and $_.Result.accounts.items) {
        @($_.Result.accounts.items | ForEach-Object {
          $fh = if ($_.fiveHour -and $null -ne $_.fiveHour.remainingPercent) { [int]$_.fiveHour.remainingPercent } else { -1 }
          $fhReset = if ($_.fiveHour -and $_.fiveHour.resetsAt) { [string]$_.fiveHour.resetsAt } else { "" }
          $fhPassed = if ($_.fiveHour -and $_.fiveHour.resetPassed) { 1 } else { 0 }
          $wk = if ($_.weekly -and $null -ne $_.weekly.remainingPercent) { [int]$_.weekly.remainingPercent } else { -1 }
          $wkPassed = if ($_.weekly -and $_.weekly.resetPassed) { 1 } else { 0 }
          "$($_.id):$([int][bool]$_.active):$([int][bool]$_.stored):$([int][bool]$_.stale):$($_.plan):$($_.limitGroup):$($_.label):$fh`:$fhReset`:$fhPassed`:$wk`:$wkPassed"
        }) -join "|"
      } else { "" }
      @{ Provider = $_.Provider; Prefix = $_.Parts.Prefix; Percent = $_.Parts.Percent;
         Running = $_.Parts.Running; Color = $_.Parts.TextColor.ToArgb();
         Reset = $_.Parts.ResetValue; Week = $_.Parts.WeekValue; Extra = $_.Parts.ExtraText;
         Accounts = $acctSig }
    })
    $key = (@{ Rows = $visualRows; Scale = $script:hudScale; DarkText = $script:hudDarkText; Backdrop = [bool]$script:hudContrastBackdrop; CodexIcon = [string]$script:hudCodexIconMode; Layout = $script:hudCustomLayout; Lang = [string]$script:hudLanguage } | ConvertTo-Json -Depth 5 -Compress)
    if ($script:hudVisualKey -eq $key) {
      Invalidate-DockedTuiIfChanged $Snapshot
      Update-HudVisibilityForFullscreen
      return
    }
    $script:hudVisualKey = $null
    $script:latestHudTexts = $texts
    $script:codexRowVisible = [bool]$texts.CodexVisible
    $script:claudeRowVisible = [bool]$texts.ClaudeVisible
    $script:hudVisibleProviders = @($texts.Rows | ForEach-Object { $_.Provider })
    $prefixValues = @($texts.Rows | ForEach-Object { $_.Parts.Prefix })
    $resetValues = @($texts.Rows | ForEach-Object { $_.Parts.ResetValue } | Where-Object { $_ })
    $weekValues = @($texts.Rows | ForEach-Object { $_.Parts.WeekValue } | Where-Object { $_ })
    $resetWidth = Get-SharedHudColumnWidth $resetValues
    $weekWidth = Get-SharedHudColumnWidth $weekValues
    $prefixWidth = Get-SharedHudColumnWidth $prefixValues 48
    $panel.SuspendLayout()
    try {
      foreach ($name in $script:hudProviderRows.Keys) {
        $entry = $script:hudProviderRows[$name]
        if ($script:hudVisibleProviders -notcontains $name) { Set-HudControlVisible $entry.Row $false }
      }
      $index = 0
      foreach ($row in $texts.Rows) {
        $entry = $script:hudProviderRows[$row.Provider]
        if (-not $entry) { continue }
        $c = $entry.Controls
        $entry.Row.SuspendLayout()
        try {
          Set-HudParts $row.Parts ($c[0]) ($c[1]) ($c[2]) ($c[3]) ($c[4]) ($c[5]) ($c[6]) $resetWidth $weekWidth $prefixWidth
        } finally { $entry.Row.ResumeLayout() }
        if (-not $script:dockTuiStatusline -and $panel.GetRow($entry.Row) -ne $index) { $panel.SetRow($entry.Row, $index) }
        Set-HudControlVisible $entry.Row $true
        $index += 1
      }
    } finally { $panel.ResumeLayout() }
    Resize-HudToContent
    if ($script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible) {
      try { Update-HorizontalDetailPopupBounds } catch { $script:detailPopupForm.Invalidate() }
    }
    $script:hudVisualKey = $key
  } catch {
    Show-HudMessage "AI Battery unavailable"
  }
  Invalidate-DockedTuiIfChanged $Snapshot
  Update-HudVisibilityForFullscreen
}

$script:lastPumpUtc = [datetime]::UtcNow
$script:resumeGraceUntilUtc = [datetime]::MinValue

function Handle-HudSystemResume {
  $now = [datetime]::UtcNow
  $script:lastPumpUtc = $now
  $script:resumeGraceUntilUtc = $now.AddSeconds(15)
  $script:lastFetchStartUtc = [datetime]::MinValue
  if (Get-Command Reset-WslFallbackBackoff -ErrorAction SilentlyContinue) {
    Reset-WslFallbackBackoff
  }
  if (Get-Command Stop-SnapshotFetch -ErrorAction SilentlyContinue) {
    Stop-SnapshotFetch
  }
  $script:forceNextSnapshotFetch = $true
  if ($form -and -not $form.IsDisposed) {
    if (-not $script:dockTuiStatusline) {
      if (Get-Command Get-OnScreenPoint -ErrorAction SilentlyContinue) {
        try {
          $onScreen = Get-OnScreenPoint ([int]$form.Left) ([int]$form.Top) ([int]$form.Width) ([int]$form.Height)
          if ($onScreen.X -ne $form.Left -or $onScreen.Y -ne $form.Top) {
            $form.Location = $onScreen
          }
        } catch { }
      }
      if (Get-Command Sync-HitFormBounds -ErrorAction SilentlyContinue) {
        try { Sync-HitFormBounds } catch { }
      }
      if (Get-Command Ensure-HudTopMost -ErrorAction SilentlyContinue) {
        try { Ensure-HudTopMost } catch { }
      }
    }
    try { $form.Invalidate($true) } catch { }
    if ($script:horizontalPaintPanel -and -not $script:horizontalPaintPanel.IsDisposed) {
      try { $script:horizontalPaintPanel.Invalidate() } catch { }
    }
    if ($script:dockTuiPaintPanel -and -not $script:dockTuiPaintPanel.IsDisposed) {
      try { $script:dockTuiPaintPanel.Invalidate() } catch { }
    }
  }
}

$script:lastDiskSnapshotWriteUtc = [datetime]::MinValue

function Invoke-HudPump {
  # Everything here must return quickly: this runs on the UI thread, and the
  # actual data fetch runs as an async child process without allocating a Runspace.
  $now = [datetime]::UtcNow
  if ($null -eq $script:lastPumpUtc -or $script:lastPumpUtc -eq [datetime]::MinValue) {
    $script:lastPumpUtc = $now
  } else {
    $pumpGap = ($now - $script:lastPumpUtc).TotalSeconds
    $script:lastPumpUtc = $now
    $resumeThreshold = [math]::Max(15, 3 * [math]::Max(1, $Interval))
    if ($pumpGap -gt $resumeThreshold) {
      Handle-HudSystemResume
    } elseif ($pumpGap -lt -5) {
      # System clock stepped backwards (e.g. NTP sync after wake); reset timers so polling never stalls.
      $script:lastFetchStartUtc = [datetime]::MinValue
      if (Get-Command Reset-WslFallbackBackoff -ErrorAction SilentlyContinue) {
        Reset-WslFallbackBackoff
      }
    }
  }

  if ($null -ne $script:lastFetchStartUtc -and ($now - $script:lastFetchStartUtc).TotalSeconds -lt 0) {
    $script:lastFetchStartUtc = [datetime]::MinValue
  }

  if ($script:fetchPowerShell -and -not $script:fetchHandle.IsCompleted -and
      ($now - $script:lastFetchStartUtc).TotalSeconds -gt 30) {
    Stop-SnapshotFetch
  } elseif ($script:fetchJob -and ($now - $script:lastFetchStartUtc).TotalSeconds -gt 45) {
    Stop-SnapshotFetch
  }

  $fresh = Complete-SnapshotFetch
  if ($fresh) {
    $script:resumeGraceUntilUtc = [datetime]::MinValue
    $merged = Merge-HudSnapshot $fresh $script:latestSnapshot
    $script:latestSnapshot = $merged
    $prevVisualKey = $script:hudVisualKey
    Update-HudFromSnapshot $merged
    $visualChanged = ($script:hudVisualKey -ne $prevVisualKey)
    if ($visualChanged -or ($now - $script:lastDiskSnapshotWriteUtc).TotalSeconds -ge 30) {
      Write-HudSnapshot $merged
      $script:lastDiskSnapshotWriteUtc = $now
    }
    if ($script:forceNextSnapshotFetch) {
      $script:forceNextSnapshotFetch = $false
      Start-SnapshotFetch
    }

    return
  }

  $inResumeGrace = ($null -ne $script:resumeGraceUntilUtc -and $script:resumeGraceUntilUtc -ne [datetime]::MinValue -and $now -lt $script:resumeGraceUntilUtc)
  if (-not $inResumeGrace) {
    $current = Get-CurrentHudSnapshot $script:latestSnapshot
    if ($current -and -not [object]::ReferenceEquals($current, $script:latestSnapshot)) {
      $script:latestSnapshot = $current
      Update-HudFromSnapshot $current
    }
  }

  $fetchInFlight = ($null -ne $script:fetchJob) -or ($null -ne $script:fetchPowerShell)
  $pollInterval = if (Get-Command Get-EffectiveHudPollIntervalSeconds -ErrorAction SilentlyContinue) {
    Get-EffectiveHudPollIntervalSeconds
  } else {
    [math]::Max(1, $Interval)
  }
  if (-not $fetchInFlight -and
      ($script:forceNextSnapshotFetch -or ($now - $script:lastFetchStartUtc).TotalSeconds -ge $pollInterval)) {
    $script:forceNextSnapshotFetch = $false
    Start-SnapshotFetch
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.add_Tick({ Invoke-HudPump })
# WinEvent hooks wake fullscreen checks immediately on foreground/Z-order/show
# changes. The UI timer is only a fallback: 1000ms for floating HUDs (minimal
# idle CPU), 150ms/16ms when docked to a terminal window.
$topMostTimer = New-Object System.Windows.Forms.Timer
$topMostTimer.Interval = if ($DockWindowHandle -ne 0) { $script:dockIdleTrackingInterval } else { 1000 }
$topMostTimer.add_Tick({
  Update-HudVisibilityForFullscreen
  Update-HudDockRequest
  if ($script:dockSessionTrackingEnabled -or $script:dockTargetHandle -ne [IntPtr]::Zero) {
    Update-DockSessionLifetime
    Update-HudDockPlacement
  }
})
$menuAutoHideTimer = New-Object System.Windows.Forms.Timer
$menuAutoHideTimer.Interval = 50
$menuAutoHideTimer.add_Tick({
  Update-HudMenuAutoHide
  Update-DetailPopupAutoHide
  $menuOpen = ($null -ne $menu -and -not $menu.IsDisposed -and $menu.Visible)
  $popupOpen = ($null -ne $script:detailPopupForm -and -not $script:detailPopupForm.IsDisposed -and $script:detailPopupForm.Visible)
  if (-not $menuOpen -and -not $popupOpen) {
    $menuAutoHideTimer.Stop()
  }
})
