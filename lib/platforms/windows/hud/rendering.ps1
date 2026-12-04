function Enable-HudDoubleBuffering($Control) {
  $property = [System.Windows.Forms.Control].GetProperty("DoubleBuffered", [System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic)
  $property.SetValue($Control, $true, $null)
}

function Get-HudDpi {
  try {
    if ($DockWindowHandle -ne 0) {
      $targetDpi = [AiBatteryNative]::GetDpiForWindow([IntPtr]::new([Int64]$DockWindowHandle))
      if ($targetDpi -gt 0) { return [int]$targetDpi }
    }
  } catch {
    # Continue with the HUD window or desktop DPI below.
  }

  try {
    if ($form -and -not $form.IsDisposed -and $form.Handle -ne [IntPtr]::Zero) {
      $windowDpi = [AiBatteryNative]::GetDpiForWindow($form.Handle)
      if ($windowDpi -gt 0) { return [int]$windowDpi }
    }
  } catch {
    # Fall back to the desktop graphics DPI below.
  }

  $graphics = $null
  try {
    $graphics = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
    if ($graphics.DpiX -gt 0) { return [int][math]::Round($graphics.DpiX) }
  } catch {
    # Use the WinForms baseline when the desktop DPI cannot be queried.
  } finally {
    if ($graphics) { $graphics.Dispose() }
  }

  return 96
}

function Clamp-HudUserScale([double]$Value) {
  if ([double]::IsNaN($Value) -or [double]::IsInfinity($Value) -or $Value -le 0) { return 1.0 }
  return [math]::Round([math]::Max(0.5, [math]::Min(3.0, $Value)), 2)
}

function Update-HudDpiScale {
  $dpi = [math]::Max(96, (Get-HudDpi))
  $script:hudDpi = [int]$dpi
  $script:hudDpiScale = [double]$script:hudDpi / 96.0
  $userScale = if ($DockWindowHandle -ne 0) {
    1.0
  } elseif ($null -ne $script:hudUserScale -and $script:hudUserScale -gt 0) {
    Clamp-HudUserScale $script:hudUserScale
  } else {
    1.0
  }
  $script:hudScale = $script:hudDpiScale * $userScale
}

function Scale-HudValue([double]$Value) {
  if ($Value -eq 0) { return 0 }
  $scaled = [int][math]::Round($Value * $script:hudScale)
  if ($Value -gt 0) { return [math]::Max(1, $scaled) }
  return $scaled
}

function Scale-HudDpiValue([double]$Value) {
  if ($Value -eq 0) { return 0 }
  $baseScale = if ($null -ne $script:hudDpiScale -and $script:hudDpiScale -gt 0) {
    [double]$script:hudDpiScale
  } else {
    [double]$script:hudScale
  }
  $scaled = [int][math]::Round($Value * $baseScale)
  if ($Value -gt 0) { return [math]::Max(1, $scaled) }
  return $scaled
}

function New-HudPadding([int]$Left, [int]$Top, [int]$Right, [int]$Bottom) {
  return [System.Windows.Forms.Padding]::new(
    (Scale-HudValue $Left),
    (Scale-HudValue $Top),
    (Scale-HudValue $Right),
    (Scale-HudValue $Bottom)
  )
}

function New-HudBitmapSurface([int]$Width, [int]$Height) {
  $scale = [math]::Max(1.0, [double]$script:hudScale)
  $bitmapWidth = [math]::Max(1, [int][math]::Round($Width * $scale))
  $bitmapHeight = [math]::Max(1, [int][math]::Round($Height * $scale))
  $bitmap = [System.Drawing.Bitmap]::new($bitmapWidth, $bitmapHeight)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  if ([math]::Abs($scale - 1.0) -gt 0.001) {
    $graphics.ScaleTransform([single]$scale, [single]$scale)
  }
  return @{
    Bitmap = $bitmap
    Graphics = $graphics
  }
}

function Test-HudTransparentSurface {
  $value = $Transparent
  if (-not $value) { $value = $env:AI_BATTERY_HUD_TRANSPARENT }
  if (-not $value) { $value = $env:CLAUDEX_BATTERY_HUD_TRANSPARENT }
  if (-not $value) { return $true }
  $normalized = ([string]$value).Trim().ToLowerInvariant()
  return -not (@("0", "false", "no", "off", "solid") -contains $normalized)
}

function Test-HudContrastBackdrop {
  $normalized = ([string]$Backdrop).Trim().ToLowerInvariant()
  if (-not $normalized) { $normalized = "off" }
  return @("1", "true", "yes", "on", "solid", "backdrop") -contains $normalized
}

Update-HudDpiScale
$script:hudDarkText = Test-HudDarkText

function Get-LineText($Parts) {
  return "$($Parts.Prefix)[battery]$($Parts.Suffix)"
}

function Limit-Text([string]$Text, [int]$MaxLength) {
  if ($Text.Length -le $MaxLength) { return $Text }
  return $Text.Substring(0, [math]::Max(0, $MaxLength - 3)) + "..."
}

function Select-TrayPercent($Texts) {
  $items = @()
  foreach ($result in @($Texts.CodexResult, $Texts.ClaudeResult, $Texts.AntigravityResult)) {
    if ($result -and $result.ok -and $null -ne $result.percentRemaining) {
      $items += [PSCustomObject]@{
        Percent = [int]$result.percentRemaining
        Running = [bool]$result.running
      }
    }
  }

  $runningItems = @($items | Where-Object { $_.Running })
  if ($runningItems.Count -gt 0) {
    return [Nullable[int]](@($runningItems | Sort-Object Percent)[0].Percent)
  }
  if ($items.Count -gt 0) {
    return [Nullable[int]](@($items | Sort-Object Percent)[0].Percent)
  }
  return $null
}

function New-ProviderTrayIcon([string]$ProviderLabel, [Nullable[int]]$Percent, [bool]$Running) {
  $bitmap = [System.Drawing.Bitmap]::new(32, 32)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $graphics.Clear([System.Drawing.Color]::Transparent)

  $outlineColor = [System.Drawing.Color]::FromArgb(170, 170, 170)
  $mutedColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
  $activeOutlineColor = if ($Running) { $outlineColor } else { $mutedColor }
  $fillColor = if ($Running) { Get-PercentColor $Percent } else { $mutedColor }
  $textColor = if ($Running) { [System.Drawing.Color]::FromArgb(245, 245, 245) } else { $mutedColor }
  $outlinePen = [System.Drawing.Pen]::new($(if ($null -eq $Percent) { $mutedColor } else { $activeOutlineColor }), 1.6)
  $fillBrush = [System.Drawing.SolidBrush]::new($fillColor)
  $terminalBrush = [System.Drawing.SolidBrush]::new($(if ($null -eq $Percent) { $mutedColor } else { $activeOutlineColor }))
  $textBrush = [System.Drawing.SolidBrush]::new($textColor)
  $labelFont = [System.Drawing.Font]::new("Segoe UI", 7, [System.Drawing.FontStyle]::Bold)
  $percentText = if ($null -eq $Percent) { "--" } else { [string][int]$Percent }
  $percentFontSize = if ($percentText.Length -ge 3) { 8.2 } else { 9.2 }
  $percentFont = [System.Drawing.Font]::new("Segoe UI", $percentFontSize, [System.Drawing.FontStyle]::Bold)
  $centerFormat = [System.Drawing.StringFormat]::new()
  $centerFormat.Alignment = [System.Drawing.StringAlignment]::Center
  $centerFormat.LineAlignment = [System.Drawing.StringAlignment]::Center

  try {
    $graphics.DrawString($ProviderLabel, $labelFont, $textBrush, [System.Drawing.RectangleF]::new(0, -1, 32, 10), $centerFormat)
    $graphics.DrawRectangle($outlinePen, 3, 11, 23, 16)
    $graphics.FillRectangle($terminalBrush, 27, 16, 3, 6)

    if ($null -eq $Percent) {
      $dashPen = [System.Drawing.Pen]::new($mutedColor, 2)
      try {
        $graphics.DrawLine($dashPen, 8, 19, 21, 19)
      } finally {
        $dashPen.Dispose()
      }
    } else {
      $clamped = [math]::Max(0, [math]::Min(100, $Percent))
      $fillWidth = [math]::Floor(($clamped / 100.0) * 19)
      if ($clamped -gt 0 -and $fillWidth -lt 2) { $fillWidth = 2 }
      $graphics.FillRectangle($fillBrush, 5, 13, $fillWidth, 12)
    }
    $graphics.DrawString($percentText, $percentFont, $textBrush, [System.Drawing.RectangleF]::new(4, 11, 22, 16), $centerFormat)
  } finally {
    $outlinePen.Dispose()
    $fillBrush.Dispose()
    $terminalBrush.Dispose()
    $textBrush.Dispose()
    $labelFont.Dispose()
    $percentFont.Dispose()
    $centerFormat.Dispose()
    $graphics.Dispose()
  }

  $handle = $bitmap.GetHicon()
  $sourceIcon = [System.Drawing.Icon]::FromHandle($handle)
  $icon = $sourceIcon.Clone()
  $sourceIcon.Dispose()
  [AiBatteryNative]::DestroyIcon($handle) | Out-Null
  $bitmap.Dispose()
  return $icon
}

function New-SingleBatteryTrayIcon([Nullable[int]]$Percent) {
  $bitmap = [System.Drawing.Bitmap]::new(32, 32)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.Clear([System.Drawing.Color]::Transparent)

  $outlineColor = [System.Drawing.Color]::FromArgb(170, 170, 170)
  $mutedColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
  $fillColor = Get-PercentColor $Percent
  $outlinePen = [System.Drawing.Pen]::new($(if ($null -eq $Percent) { $mutedColor } else { $outlineColor }), 2)
  $fillBrush = [System.Drawing.SolidBrush]::new($fillColor)
  $terminalBrush = [System.Drawing.SolidBrush]::new($(if ($null -eq $Percent) { $mutedColor } else { $outlineColor }))

  try {
    $graphics.DrawRectangle($outlinePen, 4, 9, 21, 14)
    $graphics.FillRectangle($terminalBrush, 26, 13, 3, 6)

    if ($null -eq $Percent) {
      $dashPen = [System.Drawing.Pen]::new($mutedColor, 2)
      try {
        $graphics.DrawLine($dashPen, 8, 16, 21, 16)
      } finally {
        $dashPen.Dispose()
      }
    } else {
      $clamped = [math]::Max(0, [math]::Min(100, $Percent))
      $fillWidth = [math]::Floor(($clamped / 100.0) * 17)
      if ($clamped -gt 0 -and $fillWidth -lt 2) { $fillWidth = 2 }
      $graphics.FillRectangle($fillBrush, 7, 12, $fillWidth, 8)
    }
  } finally {
    $outlinePen.Dispose()
    $fillBrush.Dispose()
    $terminalBrush.Dispose()
    $graphics.Dispose()
  }

  $handle = $bitmap.GetHicon()
  $sourceIcon = [System.Drawing.Icon]::FromHandle($handle)
  $icon = $sourceIcon.Clone()
  $sourceIcon.Dispose()
  [AiBatteryNative]::DestroyIcon($handle) | Out-Null
  $bitmap.Dispose()
  return $icon
}

function New-BatteryImage([Nullable[int]]$Percent, [bool]$Running = $true, [int]$Width = 36, [int]$Height = 16, [bool]$DrawText = $true) {
  $surface = New-HudBitmapSurface $Width $Height
  $bitmap = $surface.Bitmap
  $graphics = $surface.Graphics
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $graphics.Clear([System.Drawing.Color]::Transparent)

  $outlineColor = [System.Drawing.Color]::FromArgb(170, 170, 170)
  $mutedColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
  if ($script:hudDarkText) {
    $outlineColor = [System.Drawing.Color]::FromArgb(58, 58, 58)
    $mutedColor = [System.Drawing.Color]::FromArgb(98, 98, 98)
  }
  $activeOutlineColor = if ($Running) { $outlineColor } else { $mutedColor }
  # The fill always keeps its charge color (matching the terminal bar);
  # running state is signalled by the outline and text colors instead.
  $fillColor = Get-PercentColor $Percent
  $outlinePen = [System.Drawing.Pen]::new($(if ($null -eq $Percent) { $mutedColor } else { $activeOutlineColor }), 1.0)
  $fillBrush = [System.Drawing.SolidBrush]::new($fillColor)
  $interiorColor = if ($script:hudDarkText) {
    [System.Drawing.Color]::FromArgb(246, 246, 246)
  } else {
    # A solid dark interior keeps the desktop from bleeding through the empty
    # part of the battery, so the percent text stays readable on any wallpaper.
    [System.Drawing.Color]::FromArgb(46, 46, 46)
  }
  $interiorBrush = [System.Drawing.SolidBrush]::new($interiorColor)
  $terminalBrush = [System.Drawing.SolidBrush]::new($(if ($null -eq $Percent) { $mutedColor } else { $activeOutlineColor }))
  $textBrush = [System.Drawing.SolidBrush]::new((Get-HudBatteryTextColor $Running))
  $batteryText = if ($null -eq $Percent) { "--" } else { [string][int]$Percent }
  $fontSize = if ($batteryText.Length -ge 3) { 4.4 } elseif ($batteryText.Length -ge 2) { 5.1 } else { 5.8 }
  $batteryFont = $null
  $centerFormat = [System.Drawing.StringFormat]::new()
  $centerFormat.Alignment = [System.Drawing.StringAlignment]::Center
  $centerFormat.LineAlignment = [System.Drawing.StringAlignment]::Center
  $centerFormat.Trimming = [System.Drawing.StringTrimming]::None
  $centerFormat.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap

  try {
    $bodyX = 1
    $bodyY = 3
    $bodyW = $Width - 6
    $bodyH = $Height - 6
    $capW = 2
    $capH = [math]::Max(4, [math]::Floor($bodyH / 2))
    $capY = $bodyY + [math]::Floor(($bodyH - $capH) / 2)

    $graphics.FillRectangle($interiorBrush, $bodyX + 1, $bodyY + 1, $bodyW - 1, $bodyH - 1)
    $graphics.DrawRectangle($outlinePen, $bodyX, $bodyY, $bodyW, $bodyH)
    $graphics.FillRectangle($terminalBrush, $bodyX + $bodyW + 1, $capY, $capW, $capH)

    if ($null -ne $Percent) {
      # The "--" text alone marks the unknown state; a dash line under it
      # just collides with the halo.
      $clamped = [math]::Max(0, [math]::Min(100, $Percent))
      $innerW = $bodyW - 5
      $fillW = [math]::Floor(($clamped / 100.0) * $innerW)
      if ($clamped -gt 0 -and $fillW -lt 2) { $fillW = 2 }
      $graphics.FillRectangle($fillBrush, $bodyX + 3, $bodyY + 3, $fillW, $bodyH - 5)
    }
    if ($DrawText) {
      $textRect = [System.Drawing.RectangleF]::new($bodyX + 3, $bodyY + 2.5, $bodyW - 6, $bodyH - 4)
      do {
        if ($batteryFont) { $batteryFont.Dispose() }
        $fontFamily = if ($font) { $font.FontFamily.Name } else { "Segoe UI" }
        $batteryFont = [System.Drawing.Font]::new($fontFamily, $fontSize, [System.Drawing.FontStyle]::Regular)
        $textSize = $graphics.MeasureString($batteryText, $batteryFont)
        if ($textSize.Width -le ($textRect.Width + 1) -or $fontSize -le 4.0) { break }
        $fontSize -= 0.4
      } while ($true)

      $graphics.DrawString($batteryText, $batteryFont, $textBrush, $textRect, $centerFormat)
    }
  } finally {
    $outlinePen.Dispose()
    $fillBrush.Dispose()
    $interiorBrush.Dispose()
    $terminalBrush.Dispose()
    $textBrush.Dispose()
    if ($batteryFont) { $batteryFont.Dispose() }
    $centerFormat.Dispose()
    $graphics.Dispose()
  }

  return $bitmap
}

function New-StatusMenuLabel($Font, [int]$Width, $Align = [System.Drawing.ContentAlignment]::MiddleLeft) {
  $label = New-Object System.Windows.Forms.Label
  $label.AutoSize = $false
  $label.Width = $Width
  $label.Height = 20
  $label.Font = $Font
  $label.TextAlign = $Align
  $label.Margin = [System.Windows.Forms.Padding]::new(0)
  $label.BackColor = [System.Drawing.SystemColors]::Menu
  return $label
}

function New-StatusMenuRow($Font) {
  $panel = New-Object System.Windows.Forms.FlowLayoutPanel
  $panel.Width = 276
  $panel.Height = 22
  $panel.FlowDirection = [System.Windows.Forms.FlowDirection]::LeftToRight
  $panel.WrapContents = $false
  $panel.Margin = [System.Windows.Forms.Padding]::new(0)
  $panel.Padding = [System.Windows.Forms.Padding]::new(4, 1, 4, 1)
  $panel.BackColor = [System.Drawing.SystemColors]::Menu

  $name = New-StatusMenuLabel $Font 44
  $icon = New-Object System.Windows.Forms.PictureBox
  $icon.Width = 40
  $icon.Height = 20
  $icon.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
  $icon.Margin = [System.Windows.Forms.Padding]::new(0)
  $icon.BackColor = [System.Drawing.SystemColors]::Menu
  $percent = New-StatusMenuLabel $Font 0 ([System.Drawing.ContentAlignment]::MiddleRight)
  $reset = New-StatusMenuLabel $Font 66
  $week = New-StatusMenuLabel $Font 56
  $extra = New-StatusMenuLabel $Font 58

  foreach ($control in @($name, $icon, $percent, $reset, $week, $extra)) {
    $panel.Controls.Add($control) | Out-Null
  }

  $rowHost = New-Object System.Windows.Forms.ToolStripControlHost($panel)
  $rowHost.AutoSize = $false
  $rowHost.Width = $panel.Width
  $rowHost.Height = $panel.Height

  return @{
    Host = $rowHost
    Panel = $panel
    Name = $name
    Icon = $icon
    Percent = $percent
    Reset = $reset
    Week = $week
    Extra = $extra
  }
}

function Set-StatusMenuRow($Row, $Parts) {
  $textColor = $Parts.TextColor
  $Row.Name.Text = $Parts.Prefix.TrimEnd()
  $Row.Percent.Text = $Parts.PercentText
  $Row.Reset.Text = $Parts.ResetText
  $Row.Week.Text = $Parts.WeekText
  $Row.Extra.Text = $Parts.ExtraText

  foreach ($label in @($Row.Name, $Row.Percent, $Row.Reset, $Row.Week, $Row.Extra)) {
    $label.ForeColor = $textColor
  }

  $oldImage = $Row.Icon.Image
  $Row.Icon.Image = New-BatteryImage $Parts.Percent $Parts.Running
  if ($oldImage) { $oldImage.Dispose() }
}

function Dispose-StatusMenuRow($Row) {
  if ($Row.Icon.Image) {
    $Row.Icon.Image.Dispose()
    $Row.Icon.Image = $null
  }
}

$script:brandSvgRendererReady = $false

function Initialize-BrandSvgRenderer {
  if ($script:brandSvgRendererReady) { return $true }
  if ("AiBatterySvgIcons" -as [type]) {
    $script:brandSvgRendererReady = $true
    return $true
  }

  $svgCode = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;

public static class AiBatterySvgIcons {
  // Exact SVG paths matching lib/cli.js MENU_BAR_BRAND_ICONS and docs/antigravity-icon.svg.
  public const string CodexSvgPath = "m297.06 130.97c7.26-21.79 4.76-45.66-6.85-65.48-17.46-30.4-52.56-46.04-86.84-38.68-15.25-17.18-37.16-26.95-60.13-26.81-35.04-.08-66.13 22.48-76.91 55.82-22.51 4.61-41.94 18.7-53.31 38.67-17.59 30.32-13.58 68.54 9.92 94.54-7.26 21.79-4.76 45.66 6.85 65.48 17.46 30.4 52.56 46.04 86.84 38.68 15.24 17.18 37.16 26.95 60.13 26.8 35.06.09 66.16-22.49 76.94-55.86 22.51-4.61 41.94-18.7 53.31-38.67 17.57-30.32 13.55-68.51-9.94-94.51zm-120.28 168.11c-14.03.02-27.62-4.89-38.39-13.88.49-.26 1.34-.73 1.89-1.07l63.72-36.8c3.26-1.85 5.26-5.32 5.24-9.07v-89.83l26.93 15.55c.29.14.48.42.52.74v74.39c-.04 33.08-26.83 59.9-59.91 59.97zm-128.84-55.03c-7.03-12.14-9.56-26.37-7.15-40.18.47.28 1.3.79 1.89 1.13l63.72 36.8c3.23 1.89 7.23 1.89 10.47 0l77.79-44.92v31.1c.02.32-.13.63-.38.83l-64.41 37.19c-28.69 16.52-65.33 6.7-81.92-21.95zm-16.77-139.09c7-12.16 18.05-21.46 31.21-26.29 0 .55-.03 1.52-.03 2.2v73.61c-.02 3.74 1.98 7.21 5.23 9.06l77.79 44.91-26.93 15.55c-.27.18-.61.21-.91.08l-64.42-37.22c-28.63-16.58-38.45-53.21-21.95-81.89zm221.26 51.49-77.79-44.92 26.93-15.54c.27-.18.61-.21.91-.08l64.42 37.19c28.68 16.57 38.51 53.26 21.94 81.94-7.01 12.14-18.05 21.44-31.2 26.28v-75.81c.03-3.74-1.96-7.2-5.2-9.06zm26.8-40.34c-.47-.29-1.3-.79-1.89-1.13l-63.72-36.8c-3.23-1.89-7.23-1.89-10.47 0l-77.79 44.92v-31.1c-.02-.32.13-.63.38-.83l64.41-37.16c28.69-16.55 65.37-6.7 81.91 22 6.99 12.12 9.52 26.31 7.15 40.1zm-168.51 55.43-26.94-15.55c-.29-.14-.48-.42-.52-.74v-74.39c.02-33.12 26.89-59.96 60.01-59.94 14.01 0 27.57 4.92 38.34 13.88-.49.26-1.33.73-1.89 1.07l-63.72 36.8c-3.26 1.85-5.26 5.31-5.24 9.06l-.04 89.79zm14.63-31.54 34.65-20.01 34.65 20v40.01l-34.65 20-34.65-20z";

  public const string ClaudeSvgPath = "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";

  public const string AntigravitySilhouettePath = "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z";

  private const string AntigravityPath7 = "M4.21557 239.063C-25.3231 227.467 25.1577 132.061 37.7105 100.085C50.2634 68.1097 84.3853 51.5888 113.924 63.1848C143.463 74.7809 178.474 138.65 165.921 170.626C153.368 202.601 33.7543 250.659 4.21557 239.063Z";
  private const string AntigravityPath8 = "M183.197 120.315C175.289 129.545 154.652 124.839 137.102 109.803C119.553 94.7668 111.738 75.0955 119.646 65.8656C127.554 56.6357 148.191 61.3423 165.74 76.3782C183.289 91.414 191.105 111.085 183.197 120.315Z";

  private static readonly Dictionary<string, Bitmap> Cache = new Dictionary<string, Bitmap>();
  private static Bitmap AntigravityFieldCache = null;

  public static GraphicsPath ParseSvgPath(string d, FillMode fillMode) {
    var path = new GraphicsPath(fillMode);
    if (string.IsNullOrEmpty(d)) return path;

    int i = 0;
    int len = d.Length;
    char cmd = '\0';
    char prevCmd = '\0';
    float cx = 0f, cy = 0f, sx = 0f, sy = 0f;
    float lastC2X = 0f, lastC2Y = 0f;
    float lastQ1X = 0f, lastQ1Y = 0f;

    while (i < len) {
      SkipSeparators(d, ref i);
      if (i >= len) break;

      char ch = d[i];
      if (IsCommandChar(ch)) {
        cmd = ch;
        i++;
      } else if (cmd == '\0') {
        break;
      }

      if (cmd == 'Z' || cmd == 'z') {
        path.CloseFigure();
        cx = sx;
        cy = sy;
        prevCmd = cmd;
        cmd = '\0';
        continue;
      }

      switch (cmd) {
        case 'M':
        case 'm': {
          float x = ReadNumber(d, ref i);
          float y = ReadNumber(d, ref i);
          if (cmd == 'm') { x += cx; y += cy; }
          path.StartFigure();
          cx = sx = x;
          cy = sy = y;
          prevCmd = cmd;
          cmd = (cmd == 'm') ? 'l' : 'L';
          break;
        }
        case 'L':
        case 'l': {
          float x = ReadNumber(d, ref i);
          float y = ReadNumber(d, ref i);
          if (cmd == 'l') { x += cx; y += cy; }
          path.AddLine(cx, cy, x, y);
          cx = x; cy = y;
          prevCmd = cmd;
          break;
        }
        case 'H':
        case 'h': {
          float x = ReadNumber(d, ref i);
          if (cmd == 'h') x += cx;
          path.AddLine(cx, cy, x, cy);
          cx = x;
          prevCmd = cmd;
          break;
        }
        case 'V':
        case 'v': {
          float y = ReadNumber(d, ref i);
          if (cmd == 'v') y += cy;
          path.AddLine(cx, cy, cx, y);
          cy = y;
          prevCmd = cmd;
          break;
        }
        case 'C':
        case 'c': {
          float x1 = ReadNumber(d, ref i);
          float y1 = ReadNumber(d, ref i);
          float x2 = ReadNumber(d, ref i);
          float y2 = ReadNumber(d, ref i);
          float x = ReadNumber(d, ref i);
          float y = ReadNumber(d, ref i);
          if (cmd == 'c') {
            x1 += cx; y1 += cy;
            x2 += cx; y2 += cy;
            x += cx; y += cy;
          }
          path.AddBezier(cx, cy, x1, y1, x2, y2, x, y);
          lastC2X = x2; lastC2Y = y2;
          cx = x; cy = y;
          prevCmd = cmd;
          break;
        }
        case 'S':
        case 's': {
          float x1 = (prevCmd == 'C' || prevCmd == 'c' || prevCmd == 'S' || prevCmd == 's') ? (2f * cx - lastC2X) : cx;
          float y1 = (prevCmd == 'C' || prevCmd == 'c' || prevCmd == 'S' || prevCmd == 's') ? (2f * cy - lastC2Y) : cy;
          float x2 = ReadNumber(d, ref i);
          float y2 = ReadNumber(d, ref i);
          float x = ReadNumber(d, ref i);
          float y = ReadNumber(d, ref i);
          if (cmd == 's') {
            x2 += cx; y2 += cy;
            x += cx; y += cy;
          }
          path.AddBezier(cx, cy, x1, y1, x2, y2, x, y);
          lastC2X = x2; lastC2Y = y2;
          cx = x; cy = y;
          prevCmd = cmd;
          break;
        }
        case 'Q':
        case 'q': {
          float qx = ReadNumber(d, ref i);
          float qy = ReadNumber(d, ref i);
          float x = ReadNumber(d, ref i);
          float y = ReadNumber(d, ref i);
          if (cmd == 'q') {
            qx += cx; qy += cy;
            x += cx; y += cy;
          }
          float c1x = cx + (2f / 3f) * (qx - cx);
          float c1y = cy + (2f / 3f) * (qy - cy);
          float c2x = x + (2f / 3f) * (qx - x);
          float c2y = y + (2f / 3f) * (qy - y);
          path.AddBezier(cx, cy, c1x, c1y, c2x, c2y, x, y);
          lastQ1X = qx; lastQ1Y = qy;
          cx = x; cy = y;
          prevCmd = cmd;
          break;
        }
        default:
          i++;
          break;
      }
    }
    return path;
  }

  private static bool IsCommandChar(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  }

  private static void SkipSeparators(string s, ref int i) {
    while (i < s.Length) {
      char c = s[i];
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == ',') i++;
      else break;
    }
  }

  private static float ReadNumber(string s, ref int i) {
    SkipSeparators(s, ref i);
    int start = i;
    if (i < s.Length && (s[i] == '+' || s[i] == '-')) i++;
    bool hasDot = false;
    while (i < s.Length) {
      char c = s[i];
      if (c >= '0' && c <= '9') {
        i++;
      } else if (c == '.' && !hasDot) {
        hasDot = true;
        i++;
      } else {
        break;
      }
    }
    if (i < s.Length && (s[i] == 'e' || s[i] == 'E')) {
      int expStart = i;
      i++;
      if (i < s.Length && (s[i] == '+' || s[i] == '-')) i++;
      int digitStart = i;
      while (i < s.Length && s[i] >= '0' && s[i] <= '9') i++;
      if (i == digitStart) i = expStart;
    }
    if (i == start) return 0f;
    float value;
    if (float.TryParse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture, out value)) {
      return value;
    }
    return 0f;
  }

  private static void GaussianBlurPArgb(float[] src, int w, int h, float sigma) {
    if (sigma <= 0.1f) return;
    int radius = Math.Max(1, Math.Min(64, (int)Math.Ceiling(sigma * 3.0f)));
    float[] kernel = new float[radius * 2 + 1];
    float sum = 0f;
    float invTwoSigmaSq = 1.0f / (2.0f * sigma * sigma);
    for (int k = -radius; k <= radius; k++) {
      float v = (float)Math.Exp(-(k * k) * invTwoSigmaSq);
      kernel[k + radius] = v;
      sum += v;
    }
    for (int k = 0; k < kernel.Length; k++) kernel[k] /= sum;

    float[] tmp = new float[src.Length];
    // Horizontal pass
    for (int y = 0; y < h; y++) {
      int rowOff = y * w;
      for (int x = 0; x < w; x++) {
        float b = 0f, g = 0f, r = 0f, a = 0f;
        for (int k = -radius; k <= radius; k++) {
          int sx = x + k;
          if (sx < 0 || sx >= w) continue;
          int idx = (rowOff + sx) * 4;
          float wt = kernel[k + radius];
          b += src[idx] * wt;
          g += src[idx + 1] * wt;
          r += src[idx + 2] * wt;
          a += src[idx + 3] * wt;
        }
        int dstIdx = (rowOff + x) * 4;
        tmp[dstIdx] = b;
        tmp[dstIdx + 1] = g;
        tmp[dstIdx + 2] = r;
        tmp[dstIdx + 3] = a;
      }
    }
    // Vertical pass
    for (int y = 0; y < h; y++) {
      int rowOff = y * w;
      for (int x = 0; x < w; x++) {
        float b = 0f, g = 0f, r = 0f, a = 0f;
        for (int k = -radius; k <= radius; k++) {
          int sy = y + k;
          if (sy < 0 || sy >= h) continue;
          int idx = (sy * w + x) * 4;
          float wt = kernel[k + radius];
          b += tmp[idx] * wt;
          g += tmp[idx + 1] * wt;
          r += tmp[idx + 2] * wt;
          a += tmp[idx + 3] * wt;
        }
        int dstIdx = (rowOff + x) * 4;
        src[dstIdx] = b;
        src[dstIdx + 1] = g;
        src[dstIdx + 2] = r;
        src[dstIdx + 3] = a;
      }
    }
  }

  private static void CompositeBlurredLayer(float[] accum, int bufSize, float scale, float pad, float stdDev, Action<Graphics> drawAction) {
    using (var bmp = new Bitmap(bufSize, bufSize, PixelFormat.Format32bppPArgb)) {
      using (var g = Graphics.FromImage(bmp)) {
        g.Clear(Color.Transparent);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.ScaleTransform(scale, scale);
        g.TranslateTransform(pad, pad);
        drawAction(g);
      }
      var rect = new Rectangle(0, 0, bufSize, bufSize);
      var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
      byte[] bytes = new byte[bufSize * bufSize * 4];
      Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
      bmp.UnlockBits(data);

      float[] layer = new float[bytes.Length];
      for (int i = 0; i < bytes.Length; i++) layer[i] = bytes[i] / 255.0f;

      GaussianBlurPArgb(layer, bufSize, bufSize, stdDev * scale);

      for (int i = 0; i < accum.Length; i += 4) {
        float sa = layer[i + 3];
        if (sa <= 0.0001f) continue;
        float invSa = 1.0f - sa;
        accum[i] = layer[i] + accum[i] * invSa;
        accum[i + 1] = layer[i + 1] + accum[i + 1] * invSa;
        accum[i + 2] = layer[i + 2] + accum[i + 2] * invSa;
        accum[i + 3] = sa + accum[i + 3] * invSa;
      }
    }
  }

  private static void DrawRotatedEllipse(Graphics g, float cx, float cy, float rx, float ry, float angle, Color fill) {
    var st = g.Save();
    g.TranslateTransform(cx, cy);
    g.RotateTransform(angle);
    g.TranslateTransform(-cx, -cy);
    using (var brush = new SolidBrush(fill)) {
      g.FillEllipse(brush, cx - rx, cy - ry, rx * 2f, ry * 2f);
    }
    g.Restore(st);
  }

  private static void DrawMatrixEllipse(Graphics g, float cx, float cy, float rx, float ry, float m11, float m12, float m21, float m22, float dx, float dy, Color fill) {
    var st = g.Save();
    using (var m = new Matrix(m11, m12, m21, m22, dx, dy)) {
      g.MultiplyTransform(m, MatrixOrder.Prepend);
    }
    using (var brush = new SolidBrush(fill)) {
      g.FillEllipse(brush, cx - rx, cy - ry, rx * 2f, ry * 2f);
    }
    g.Restore(st);
  }

  private static Bitmap GetAntigravityColorField() {
    if (AntigravityFieldCache != null) return AntigravityFieldCache;
    // Covers SVG [-60..240] at scale 0.4 -> 120x120 buffer, cropped to [0..180] = 72x72.
    const float pad = 60f;
    const float scale = 0.4f;
    const int bufSize = 120;
    const int cropOffset = 24;
    const int cropSize = 72;

    float[] accum = new float[bufSize * bufSize * 4];
    // Base fill #3186FF
    float baseB = 0xFF / 255.0f, baseG = 0x86 / 255.0f, baseR = 0x31 / 255.0f;
    for (int i = 0; i < accum.Length; i += 4) {
      accum[i] = baseB;
      accum[i + 1] = baseG;
      accum[i + 2] = baseR;
      accum[i + 3] = 1.0f;
    }

    CompositeBlurredLayer(accum, bufSize, scale, pad, 6.25234f, g => DrawMatrixEllipse(g, 36.6225f, 43.0872f, 36.6225f, 43.0872f, -0.112784f, 0.99362f, -0.99362f, -0.112781f, 106.557f, -26.4847f, Color.FromArgb(0xFF, 0xE4, 0x32)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 30.2268f, g => DrawRotatedEllipse(g, 155.163f, 54.9292f, 47.4118f, 48.4541f, 76.9243f, Color.FromArgb(0xFC, 0x41, 0x3D)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 25.6957f, g => DrawRotatedEllipse(g, 14.6006f, 65.4425f, 49.5515f, 64.192f, 74.1257f, Color.FromArgb(0x00, 0xB9, 0x5C)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 25.6957f, g => DrawRotatedEllipse(g, 14.6006f, 65.4425f, 49.5515f, 64.192f, 74.1257f, Color.FromArgb(0x00, 0xB9, 0x5C)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 25.6957f, g => DrawRotatedEllipse(g, 18.1226f, 67.414f, 48.5679f, 53.4688f, 45.6065f, Color.FromArgb(0x00, 0xB9, 0x5C)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 24.4184f, g => DrawRotatedEllipse(g, 121.837f, 166.945f, 46.6356f, 44.9084f, 76.9243f, Color.FromArgb(0x31, 0x86, 0xFF)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 22.1301f, g => DrawMatrixEllipse(g, 53.9456f, 56.8997f, 53.9456f, 56.8997f, -0.409539f, 0.912293f, -0.912294f, -0.409537f, 162.811f, -25.895f, Color.FromArgb(0xFB, 0xBC, 0x04)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 19.7631f, g => {
      using (var p = ParseSvgPath(AntigravityPath7, FillMode.Winding))
      using (var br = new SolidBrush(Color.FromArgb(0x31, 0x86, 0xFF))) {
        g.FillPath(br, p);
      }
    });
    CompositeBlurredLayer(accum, bufSize, scale, pad, 17.6843f, g => {
      using (var p = ParseSvgPath(AntigravityPath8, FillMode.Winding))
      using (var br = new SolidBrush(Color.FromArgb(0x74, 0x9B, 0xFF))) {
        g.FillPath(br, p);
      }
    });
    CompositeBlurredLayer(accum, bufSize, scale, pad, 14.9365f, g => DrawRotatedEllipse(g, 148.928f, 36.7252f, 71.1018f, 44.199f, 34.0763f, Color.FromArgb(0xFC, 0x41, 0x3D)));
    CompositeBlurredLayer(accum, bufSize, scale, pad, 18.4865f, g => DrawRotatedEllipse(g, 37.848f, 46.0346f, 38.1008f, 22.1575f, 112.516f, Color.FromArgb(0xFF, 0xEE, 0x48)));

    var field = new Bitmap(cropSize, cropSize, PixelFormat.Format32bppArgb);
    var rect = new Rectangle(0, 0, cropSize, cropSize);
    var outData = field.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
    byte[] outBytes = new byte[cropSize * cropSize * 4];
    for (int y = 0; y < cropSize; y++) {
      for (int x = 0; x < cropSize; x++) {
        int si = ((y + cropOffset) * bufSize + (x + cropOffset)) * 4;
        int di = (y * cropSize + x) * 4;
        float a = Math.Max(0.0001f, Math.Min(1.0f, accum[si + 3]));
        outBytes[di] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round((accum[si] / a) * 255.0f)));
        outBytes[di + 1] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round((accum[si + 1] / a) * 255.0f)));
        outBytes[di + 2] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round((accum[si + 2] / a) * 255.0f)));
        outBytes[di + 3] = 255;
      }
    }
    Marshal.Copy(outBytes, 0, outData.Scan0, outBytes.Length);
    field.UnlockBits(outData);
    AntigravityFieldCache = field;
    return field;
  }

  private static Bitmap RenderMonoSvg(string svgPath, float viewBox, int pixelSize, Color color) {
    int ss = Math.Max(pixelSize * 2, 32);
    using (var hi = new Bitmap(ss, ss, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(hi)) {
        g.Clear(Color.Transparent);
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        float s = ss / viewBox;
        g.ScaleTransform(s, s);
        using (var path = ParseSvgPath(svgPath, FillMode.Winding))
        using (var brush = new SolidBrush(color)) {
          g.FillPath(brush, path);
        }
      }
      var dst = new Bitmap(pixelSize, pixelSize, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(dst)) {
        g.Clear(Color.Transparent);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.DrawImage(hi, new Rectangle(0, 0, pixelSize, pixelSize));
      }
      return dst;
    }
  }

  private static Bitmap RenderAntigravitySvg(int pixelSize, float opacity) {
    int ss = Math.Max(pixelSize * 2, 36);
    var field = GetAntigravityColorField();
    using (var hiColor = new Bitmap(ss, ss, PixelFormat.Format32bppArgb))
    using (var hiMask = new Bitmap(ss, ss, PixelFormat.Format32bppArgb)) {
      using (var gc = Graphics.FromImage(hiColor)) {
        gc.InterpolationMode = InterpolationMode.HighQualityBicubic;
        gc.PixelOffsetMode = PixelOffsetMode.HighQuality;
        gc.DrawImage(field, new Rectangle(0, 0, ss, ss));
      }
      using (var gm = Graphics.FromImage(hiMask)) {
        gm.Clear(Color.Transparent);
        gm.SmoothingMode = SmoothingMode.HighQuality;
        gm.PixelOffsetMode = PixelOffsetMode.HighQuality;
        float s = ss / 180.0f;
        gm.ScaleTransform(s, s);
        using (var path = ParseSvgPath(AntigravitySilhouettePath, FillMode.Winding))
        using (var brush = new SolidBrush(Color.White)) {
          gm.FillPath(brush, path);
        }
      }

      var rect = new Rectangle(0, 0, ss, ss);
      var cData = hiColor.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
      var mData = hiMask.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      int byteLen = ss * ss * 4;
      byte[] cBytes = new byte[byteLen];
      byte[] mBytes = new byte[byteLen];
      Marshal.Copy(cData.Scan0, cBytes, 0, byteLen);
      Marshal.Copy(mData.Scan0, mBytes, 0, byteLen);
      for (int i = 0; i < byteLen; i += 4) {
        cBytes[i + 3] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(mBytes[i + 3] * opacity)));
      }
      Marshal.Copy(cBytes, 0, cData.Scan0, byteLen);
      hiColor.UnlockBits(cData);
      hiMask.UnlockBits(mData);

      var dst = new Bitmap(pixelSize, pixelSize, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(dst)) {
        g.Clear(Color.Transparent);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.DrawImage(hiColor, new Rectangle(0, 0, pixelSize, pixelSize));
      }
      return dst;
    }
  }

  public static Bitmap GetBrandIcon(string provider, int pixelSize, bool running, bool darkText) {
    int size = Math.Max(8, pixelSize);
    string p = (provider ?? "codex").Trim().ToLowerInvariant();
    string key = p + "|" + size + "|" + (running ? "1" : "0") + "|" + (darkText ? "1" : "0");
    Bitmap cached;
    if (Cache.TryGetValue(key, out cached)) return cached;

    if (Cache.Count >= 64) {
      foreach (var item in Cache.Values) item.Dispose();
      Cache.Clear();
    }

    Bitmap rendered;
    if (p == "claude") {
      Color c = running ? Color.FromArgb(255, 217, 119, 6) : Color.FromArgb(184, 217, 119, 6);
      rendered = RenderMonoSvg(ClaudeSvgPath, 24.0f, size, c);
    } else if (p == "antigravity" || p == "gemini") {
      rendered = RenderAntigravitySvg(size, running ? 1.0f : 0.72f);
    } else {
      Color c = running
        ? (darkText ? Color.FromArgb(255, 17, 17, 17) : Color.FromArgb(255, 245, 245, 247))
        : (darkText ? Color.FromArgb(184, 96, 96, 102) : Color.FromArgb(184, 161, 161, 170));
      rendered = RenderMonoSvg(CodexSvgPath, 320.0f, size, c);
    }
    Cache[key] = rendered;
    return rendered;
  }
}
'@

  Add-Type -TypeDefinition $svgCode -ReferencedAssemblies @("System.Drawing")
  $script:brandSvgRendererReady = $true
  return $true
}

function Resolve-HudCodexIconDark {
  $mode = ([string]$script:hudCodexIconMode).Trim().ToLowerInvariant()
  if ($mode -eq "black") { return $true }
  if ($mode -eq "white") { return $false }
  return [bool]$script:hudDarkText
}

function Draw-BrandIcon($Graphics, [string]$Provider, [single]$X, [single]$Y, [single]$Size, [bool]$Running = $true) {
  $pixelSize = [math]::Max(8, [int][math]::Round($Size))
  if (Initialize-BrandSvgRenderer) {
    $iconBitmap = [AiBatterySvgIcons]::GetBrandIcon($Provider, $pixelSize, $Running, (Resolve-HudCodexIconDark))
    if ($iconBitmap) {
      $state = $Graphics.Save()
      try {
        $Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $Graphics.DrawImage($iconBitmap, [System.Drawing.RectangleF]::new($X, $Y, $Size, $Size))
      } finally {
        $Graphics.Restore($state)
      }
      return
    }
  }
}

function New-RoundedRectPath([single]$X, [single]$Y, [single]$Width, [single]$Height, [single]$Radius) {
  $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $r = [single][math]::Max(0.1, [math]::Min($Radius, [math]::Min($Width / 2.0, $Height / 2.0)))
  $d = [single]($r * 2.0)
  $path.AddArc($X, $Y, $d, $d, 180, 90)
  $path.AddArc(($X + $Width - $d), $Y, $d, $d, 270, 90)
  $path.AddArc(($X + $Width - $d), ($Y + $Height - $d), $d, $d, 0, 90)
  $path.AddArc($X, ($Y + $Height - $d), $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Get-MenuBatteryFillColor([Nullable[int]]$Percent, [bool]$Running = $true) {
  if (-not $Running) {
    return $(if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(113, 113, 122) } else { [System.Drawing.Color]::FromArgb(161, 161, 170) })
  }
  if ($null -eq $Percent) {
    return $(if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(24, 24, 24) } else { [System.Drawing.Color]::FromArgb(255, 255, 255) })
  }
  if ($Percent -le 20) { return [System.Drawing.Color]::FromArgb(255, 69, 58) }
  if ($Percent -le 40) { return [System.Drawing.Color]::FromArgb(255, 159, 10) }
  return [System.Drawing.Color]::FromArgb(48, 209, 88)
}

function Get-HorizontalHudUnit {
  return [double]($script:hudScale * 1.18)
}

function Get-HorizontalProviderDetailText($Parts) {
  $segments = @()
  if ($Parts.ResetValue) { $segments += [string]$Parts.ResetValue }
  if ($Parts.WeekValue) { $segments += [string]$Parts.WeekValue }
  if (-not $segments.Count -and $Parts.ExtraText) { $segments += [string]$Parts.ExtraText }
  return ($segments -join " · ")
}

function Measure-HorizontalBrandHudWidth($Texts, $DrawFont) {
  $padX = Scale-HudValue 10
  if (-not $Texts -or -not $Texts.Rows -or $Texts.Rows.Count -eq 0) {
    return Scale-HudValue 150
  }
  $count = $Texts.Rows.Count
  $slotStep = Scale-HudValue 64
  $slotContent = Scale-HudValue 56
  $contentW = (($count - 1) * $slotStep) + $slotContent
  return [math]::Max((Scale-HudValue 80), ($contentW + ($padX * 2)))
}

function Draw-HorizontalBrandHud($Graphics, [int]$Width, [int]$Height, $Texts, $DrawFont) {
  $Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Default

  if ($script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
    $radius = [single][math]::Min((Scale-HudValue 8), [math]::Floor(($Height - 2) / 2))
    $bgPath = New-RoundedRectPath ([single]0.5) ([single]0.5) ([single]($Width - 1)) ([single]($Height - 1)) $radius
    $bgColor = if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(244, 244, 248) } else { [System.Drawing.Color]::FromArgb(28, 28, 32) }
    $borderColor = if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(196, 196, 204) } else { [System.Drawing.Color]::FromArgb(68, 68, 74) }
    $bgBrush = [System.Drawing.SolidBrush]::new($bgColor)
    $borderPen = [System.Drawing.Pen]::new($borderColor, 1.0)
    try {
      $Graphics.FillPath($bgBrush, $bgPath)
      $Graphics.DrawPath($borderPen, $bgPath)
    } finally {
      $bgBrush.Dispose()
      $borderPen.Dispose()
      $bgPath.Dispose()
    }
  }

  $flags = [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  if (-not $Texts -or -not $Texts.Rows -or $Texts.Rows.Count -eq 0) {
    $msg = if ($script:hudHorizontalMessage) { $script:hudHorizontalMessage } else { "AI --" }
    $msgY = [math]::Max(0, [int][math]::Floor(($Height - $DrawFont.Height) / 2))
    [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $msg, $DrawFont, [System.Drawing.Point]::new((Scale-HudValue 8), $msgY), (Get-HudMutedTextColor), $flags)
    return
  }

  # Crisp integer pixel layout matching macOS / Linux horizontal menu bar:
  # [Real Brand SVG Icon] + right column: [Solid crisp pill bar] above [hinted GDI bold %].
  $padX = Scale-HudValue 10
  $slotStep = Scale-HudValue 64
  $meterOffsetX = Scale-HudValue 24
  $meterW = Scale-HudValue 30
  $meterH = [math]::Max(4, (Scale-HudValue 6))
  if (($meterH % 2) -ne 0) { $meterH += 1 }
  $contentH = Scale-HudValue 26
  $originY = [int][math]::Floor(($Height - $contentH) / 2)
  $pctFontSize = [single][math]::Max(6, (Scale-HudValue 11))
  $pctFont = [System.Drawing.Font]::new("Segoe UI", $pctFontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $pctFlags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix

  try {
    $index = 0
    foreach ($row in $Texts.Rows) {
      $slotX = $padX + ($index * $slotStep)
      $provider = [string]$row.Provider
      $parts = $row.Parts
      $running = [bool]$parts.Running
      $percent = $parts.Percent

      $iconDim = if ($provider -eq "claude") { Scale-HudValue 19 } else { Scale-HudValue 21 }
      $iconY = [int][math]::Floor(($Height - $iconDim) / 2)
      Draw-BrandIcon $Graphics $provider ([single]$slotX) ([single]$iconY) ([single]$iconDim) $running

      # Integer-snapped opaque pill bar (zero TransparencyKey fringe or subpixel blur)
      $meterX = $slotX + $meterOffsetX
      $meterY = $originY + (Scale-HudValue 3)
      $pillRadius = [single]([math]::Floor($meterH / 2))
      $trackFillColor = if ($script:hudDarkText) {
        [System.Drawing.Color]::FromArgb(232, 232, 238)
      } else {
        [System.Drawing.Color]::FromArgb(38, 38, 44)
      }
      $outlineColor = if ($script:hudDarkText) {
        if ($running) { [System.Drawing.Color]::FromArgb(72, 72, 80) } else { [System.Drawing.Color]::FromArgb(148, 148, 158) }
      } else {
        if ($running) { [System.Drawing.Color]::FromArgb(148, 148, 158) } else { [System.Drawing.Color]::FromArgb(92, 92, 102) }
      }
      $trackPath = New-RoundedRectPath ([single]$meterX) ([single]$meterY) ([single]$meterW) ([single]$meterH) $pillRadius
      $trackBrush = [System.Drawing.SolidBrush]::new($trackFillColor)
      $outlinePen = [System.Drawing.Pen]::new($outlineColor, 1.0)
      try {
        $Graphics.FillPath($trackBrush, $trackPath)
        $Graphics.DrawPath($outlinePen, $trackPath)
      } finally {
        $trackBrush.Dispose()
        $outlinePen.Dispose()
        $trackPath.Dispose()
      }

      if ($null -ne $percent) {
        $clamped = [math]::Max(0, [math]::Min(100, [int]$percent))
        $inset = if ($meterH -le 4) { 1 } else { [math]::Max(2, (Scale-HudValue 2)) }
        $innerW = [math]::Max(2, $meterW - ($inset * 2))
        $innerH = [math]::Max(2, $meterH - ($inset * 2))
        $fillW = [int][math]::Round(($clamped / 100.0) * $innerW)
        if ($clamped -gt 0 -and $fillW -lt 2) { $fillW = 2 }
        if ($fillW -gt 0) {
          $innerX = $meterX + $inset
          $innerY = $meterY + $inset
          $fillBrush = [System.Drawing.SolidBrush]::new((Get-MenuBatteryFillColor $percent $running))
          try {
            if ($innerH -le 2) {
              $Graphics.FillRectangle($fillBrush, $innerX, $innerY, $fillW, $innerH)
            } else {
              $fillPath = New-RoundedRectPath ([single]$innerX) ([single]$innerY) ([single]$fillW) ([single]$innerH) ([single]($innerH / 2.0))
              try {
                $Graphics.FillPath($fillBrush, $fillPath)
              } finally {
                $fillPath.Dispose()
              }
            }
          } finally {
            $fillBrush.Dispose()
          }
        }
      }

      # Crisp native Win32 hinted percentage text centered under pill bar
      $pctText = if ($null -eq $percent) { "--" } else { "$([int]$percent)%" }
      $pctColor = if ($running) {
        if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(20, 20, 24) } else { [System.Drawing.Color]::FromArgb(255, 255, 255) }
      } else {
        if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(108, 108, 116) } else { [System.Drawing.Color]::FromArgb(164, 164, 174) }
      }
      $pctRect = [System.Drawing.Rectangle]::new(
        ($meterX - (Scale-HudValue 4)),
        ($meterY + $meterH + (Scale-HudValue 2)),
        ($meterW + (Scale-HudValue 8)),
        (Scale-HudValue 15)
      )
      $pctBackColor = if ($script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
        if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(244, 244, 248) } else { [System.Drawing.Color]::FromArgb(28, 28, 32) }
      } elseif ($script:hudDarkText) {
        [System.Drawing.Color]::FromArgb(254, 254, 254)
      } else {
        [System.Drawing.Color]::FromArgb(18, 18, 18)
      }
      [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $pctText, $pctFont, $pctRect, $pctColor, $pctBackColor, $pctFlags)
      $index += 1
    }
  } finally {
    $pctFont.Dispose()
  }
}

function Get-VerticalRailProviderTag([string]$Provider) {
  switch ($Provider) {
    "codex" { return "CDX" }
    "claude" { return "CLD" }
    "antigravity" { return "AGY" }
    default { return "AI" }
  }
}

function Get-VerticalRailTagColor([string]$Provider, [bool]$Running = $true) {
  switch ($Provider) {
    "antigravity" {
      if ($script:hudDarkText) {
        return $(if ($Running) { [System.Drawing.Color]::FromArgb(37, 99, 235) } else { [System.Drawing.Color]::FromArgb(75, 118, 200) })
      }
      return $(if ($Running) { [System.Drawing.Color]::FromArgb(96, 165, 250) } else { [System.Drawing.Color]::FromArgb(76, 132, 204) })
    }
    "claude" {
      if ($script:hudDarkText) {
        return $(if ($Running) { [System.Drawing.Color]::FromArgb(217, 119, 6) } else { [System.Drawing.Color]::FromArgb(180, 112, 48) })
      }
      return $(if ($Running) { [System.Drawing.Color]::FromArgb(249, 115, 22) } else { [System.Drawing.Color]::FromArgb(204, 110, 42) })
    }
    default {
      if ($script:hudDarkText) {
        return $(if ($Running) { [System.Drawing.Color]::FromArgb(20, 20, 24) } else { [System.Drawing.Color]::FromArgb(92, 92, 102) })
      }
      return $(if ($Running) { [System.Drawing.Color]::FromArgb(255, 255, 255) } else { [System.Drawing.Color]::FromArgb(204, 204, 212) })
    }
  }
}

function Get-VerticalRailMetrics {
  $padY = Scale-HudValue 8
  $tagH = Scale-HudValue 14
  $tagGap = Scale-HudValue 3
  $batH = Scale-HudValue 30
  $batGap = Scale-HudValue 3
  $pctH = Scale-HudValue 14
  $pctGap = Scale-HudValue 2
  $valH = Scale-HudValue 12
  $lblH = Scale-HudValue 10
  $pairGap = Scale-HudValue 3
  $divGap = Scale-HudValue 11
  $blockH = ($tagH + $tagGap) + ($batH + $batGap) + ($pctH + $pctGap) + ($valH + $lblH + $pairGap) + ($valH + $lblH)
  return [PSCustomObject]@{
    Width   = Scale-HudValue 38
    PadX    = Scale-HudValue 3
    PadY    = $padY
    TagH    = $tagH
    TagGap  = $tagGap
    BatH    = $batH
    BatGap  = $batGap
    PctH    = $pctH
    PctGap  = $pctGap
    ValH    = $valH
    LblH    = $lblH
    PairGap = $pairGap
    DivGap  = $divGap
    BlockH  = $blockH
  }
}

function Get-VerticalRailRowStrings($Row) {
  $parts = $Row.Parts
  $percent = $parts.Percent
  $tag = Get-VerticalRailProviderTag ([string]$Row.Provider)
  $pctText = if ($null -eq $percent) { "--%" } else { "$([int]$percent)%" }
  $primaryLbl = "5h"
  $resetVal = "--:--"
  if ($parts.ResetValue) {
    $rawReset = [string]$parts.ResetValue
    if ($rawReset -match '^(\S+)\s+(.+)$') {
      $primaryLbl = $Matches[1]
      $resetVal = $Matches[2]
    } else {
      $resetVal = $rawReset
    }
  }
  $weekLbl = "7d"
  $weekVal = "--%"
  if ($parts.WeekValue) {
    $rawWeek = [string]$parts.WeekValue
    if ($rawWeek -match '^(\S+)\s+(.+)$') {
      $weekLbl = $Matches[1]
      $weekVal = $Matches[2]
    } else {
      $weekVal = $rawWeek
    }
  }
  return [PSCustomObject]@{
    Tag        = $tag
    PctText    = $pctText
    PrimaryLbl = $primaryLbl
    ResetVal   = $resetVal
    WeekLbl    = $weekLbl
    WeekVal    = $weekVal
  }
}

function Measure-VerticalRailHudSize($Texts) {
  $m = Get-VerticalRailMetrics
  $rows = if ($Texts -and $Texts.Rows -and $Texts.Rows.Count -gt 0) { $Texts.Rows } else { @() }
  $count = [math]::Max(1, $rows.Count)
  $h = ($m.PadY * 2) + ($count * $m.BlockH) + ([math]::Max(0, $count - 1) * $m.DivGap)

  $flags = [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $bounds = [System.Drawing.Size]::new(256, 64)
  $maxContentW = [math]::Max(6, (Scale-HudValue 8))

  $tagFont = [System.Drawing.Font]::new("Cascadia Mono", [single](Scale-HudValue 12), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $pctFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudValue 11), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $lblFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudValue 8.5), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $valFont = [System.Drawing.Font]::new("Cascadia Mono", [single](Scale-HudValue 10), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  try {
    if ($rows.Count -eq 0) {
      $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText("AI--", $valFont, $bounds, $flags).Width)
    } else {
      foreach ($row in $rows) {
        $items = Get-VerticalRailRowStrings $row
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.Tag, $tagFont, $bounds, $flags).Width)
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.PctText, $pctFont, $bounds, $flags).Width)
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.PrimaryLbl, $lblFont, $bounds, $flags).Width)
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.ResetVal, $valFont, $bounds, $flags).Width)
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.WeekLbl, $lblFont, $bounds, $flags).Width)
        $maxContentW = [math]::Max($maxContentW, [System.Windows.Forms.TextRenderer]::MeasureText($items.WeekVal, $valFont, $bounds, $flags).Width)
      }
    }
  } finally {
    $tagFont.Dispose()
    $pctFont.Dispose()
    $lblFont.Dispose()
    $valFont.Dispose()
  }

  # Allocate only the measured content width plus minimal side padding.
  $w = $maxContentW + ($m.PadX * 2) + (Scale-HudValue 2)
  $w = [math]::Max((Scale-HudValue 32), [math]::Min((Scale-HudValue 56), $w))
  return [System.Drawing.Size]::new([int]$w, [int]$h)
}

function Draw-FittedRailText($Graphics, [string]$Text, [string]$Family, [single]$StartPx, [System.Drawing.FontStyle]$Style, [System.Drawing.Rectangle]$Rect, [System.Drawing.Color]$Color, [System.Drawing.Color]$BackColor, [int]$FitMaxWidth = 0) {
  if ([string]::IsNullOrEmpty($Text)) { return }
  $measureFlags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $drawFlags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix -bor [System.Windows.Forms.TextFormatFlags]::PreserveGraphicsTranslateTransform
  $fitLimit = if ($FitMaxWidth -gt 0) { $FitMaxWidth } else { [math]::Max(10, $Rect.Width - 6) }
  $px = $StartPx
  $minPx = [single][math]::Max(5.5, (Scale-HudValue 7))
  $drawFont = $null
  try {
    while ($true) {
      if ($drawFont) { $drawFont.Dispose() }
      $drawFont = [System.Drawing.Font]::new($Family, $px, $Style, [System.Drawing.GraphicsUnit]::Pixel)
      $sz = [System.Windows.Forms.TextRenderer]::MeasureText($Text, $drawFont, [System.Drawing.Size]::new(256, 64), $measureFlags)
      if ($sz.Width -le $fitLimit -or $px -le $minPx) { break }
      $px = [single][math]::Max($minPx, $px - 0.5)
    }
    [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $Text, $drawFont, $Rect, $Color, $BackColor, $drawFlags)
  } finally {
    if ($drawFont) { $drawFont.Dispose() }
  }
}

function Draw-VerticalRailHud($Graphics, [int]$Width, [int]$Height, $Texts, $CustomBackColor = $null, $CustomBorderColor = $null) {
  $Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Default

  $backColor = if ($null -ne $CustomBackColor) {
    $CustomBackColor
  } elseif ($script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
    if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(244, 244, 248) } else { [System.Drawing.Color]::FromArgb(28, 28, 32) }
  } elseif ($script:hudDarkText) {
    [System.Drawing.Color]::FromArgb(254, 254, 254)
  } else {
    [System.Drawing.Color]::FromArgb(18, 18, 18)
  }

  if ($null -ne $CustomBackColor -or $script:hudContrastBackdrop -or (-not $script:hudTransparentSurface)) {
    $radius = [single][math]::Min((Scale-HudValue 6), [math]::Floor(($Width - 2) / 2))
    $bgPath = New-RoundedRectPath ([single]0.5) ([single]0.5) ([single]($Width - 1)) ([single]($Height - 1)) $radius
    $bgBrush = [System.Drawing.SolidBrush]::new($backColor)
    $borderColor = if ($null -ne $CustomBorderColor) {
      $CustomBorderColor
    } elseif ($script:hudDarkText) {
      [System.Drawing.Color]::FromArgb(196, 196, 204)
    } else {
      [System.Drawing.Color]::FromArgb(68, 68, 74)
    }
    $borderPen = [System.Drawing.Pen]::new($borderColor, 1.0)
    try {
      $Graphics.FillPath($bgBrush, $bgPath)
      $Graphics.DrawPath($borderPen, $bgPath)
    } finally {
      $bgBrush.Dispose()
      $borderPen.Dispose()
      $bgPath.Dispose()
    }
  }

  $rows = if ($Texts -and $Texts.Rows -and $Texts.Rows.Count -gt 0) { $Texts.Rows } else { @() }
  if ($rows.Count -eq 0) {
    $msgRect = [System.Drawing.Rectangle]::new(2, [int][math]::Floor($Height / 2) - (Scale-HudValue 8), ($Width - 4), (Scale-HudValue 16))
    Draw-FittedRailText $Graphics "AI--" "Cascadia Mono" ([single](Scale-HudValue 10)) ([System.Drawing.FontStyle]::Bold) $msgRect (Get-HudMutedTextColor) $backColor
    return
  }

  $m = Get-VerticalRailMetrics
  $padX = $m.PadX
  $innerW = [math]::Max(12, $Width - ($padX * 2))
  $divInset = [math]::Min([int][math]::Floor($Width / 4), $padX + (Scale-HudValue 1))
  $y = $m.PadY
  $tagH = $m.TagH
  $batH = $m.BatH
  $pctH = $m.PctH
  $valH = $m.ValH
  $lblH = $m.LblH
  $divGap = $m.DivGap
  $divColor = if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(170, 170, 180) } else { [System.Drawing.Color]::FromArgb(74, 74, 84) }
  $divPen = [System.Drawing.Pen]::new($divColor, 1.0)

  try {
    $idx = 0
    foreach ($row in $rows) {
      if ($idx -gt 0) {
        $divY = $y + [int][math]::Floor($divGap / 2)
        $Graphics.DrawLine($divPen, $divInset, $divY, ($Width - $divInset), $divY)
        $y += $divGap
      }
      $parts = $row.Parts
      $items = Get-VerticalRailRowStrings $row
      $running = [bool]$parts.Running
      $percent = $parts.Percent
      $primaryColor = if ($running) {
        if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(20, 20, 24) } else { [System.Drawing.Color]::FromArgb(245, 245, 247) }
      } else {
        if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(108, 108, 116) } else { [System.Drawing.Color]::FromArgb(154, 154, 164) }
      }
      $mutedColor = if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(120, 120, 128) } else { [System.Drawing.Color]::FromArgb(128, 128, 138) }

      # 1. AGY (blue) / CDX (white) / CLD (orange)
      $tagColor = Get-VerticalRailTagColor ([string]$row.Provider) $running
      $tagRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $tagH)
      Draw-FittedRailText $Graphics $items.Tag "Cascadia Mono" ([single](Scale-HudValue 12)) ([System.Drawing.FontStyle]::Bold) $tagRect $tagColor $backColor $innerW
      $y += $tagH + $m.TagGap

      # 2. Vertical battery gauge (centered slim rail + bottom-to-top fill)
      $cx = [int][math]::Floor($Width / 2)
      $railW = [math]::Max(2, (Scale-HudValue 2))
      $barW = [math]::Max(4, (Scale-HudValue 8))
      $railBrush = [System.Drawing.SolidBrush]::new($(if ($script:hudDarkText) { [System.Drawing.Color]::FromArgb(180, 180, 188) } else { [System.Drawing.Color]::FromArgb(84, 84, 94) }))
      try {
        $Graphics.FillRectangle($railBrush, [int]($cx - [math]::Floor($railW / 2)), $y, $railW, $batH)
      } finally {
        $railBrush.Dispose()
      }
      if ($null -ne $percent) {
        $clamped = [math]::Max(0, [math]::Min(100, [int]$percent))
        $fillH = [int][math]::Round(($clamped / 100.0) * $batH)
        if ($clamped -gt 0 -and $fillH -lt 2) { $fillH = 2 }
        if ($fillH -gt 0) {
          $fillColor = Get-MenuBatteryFillColor $percent $running
          $fillBrush = [System.Drawing.SolidBrush]::new($fillColor)
          try {
            $Graphics.FillRectangle($fillBrush, [int]($cx - [math]::Floor($barW / 2)), ($y + $batH - $fillH), $barW, $fillH)
          } finally {
            $fillBrush.Dispose()
          }
        }
      }
      $y += $batH + $m.BatGap

      # 3. Percent directly below battery
      $pctColor = if ($running) { Get-MenuBatteryFillColor $percent $true } else { $primaryColor }
      $pctRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $pctH)
      Draw-FittedRailText $Graphics $items.PctText "Segoe UI" ([single](Scale-HudValue 11)) ([System.Drawing.FontStyle]::Bold) $pctRect $pctColor $backColor $innerW
      $y += $pctH + $m.PctGap

      # 4. Primary window label (e.g. "5h") + reset time beneath
      $fiveLblRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $lblH)
      Draw-FittedRailText $Graphics $items.PrimaryLbl "Segoe UI" ([single](Scale-HudValue 8.5)) ([System.Drawing.FontStyle]::Regular) $fiveLblRect $mutedColor $backColor $innerW
      $y += $lblH
      $resetRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $valH)
      Draw-FittedRailText $Graphics $items.ResetVal "Cascadia Mono" ([single](Scale-HudValue 10)) ([System.Drawing.FontStyle]::Regular) $resetRect $primaryColor $backColor $innerW
      $y += $valH + $m.PairGap

      # 5. Secondary window label (e.g. "7d") + weekly % beneath
      $weekLblRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $lblH)
      Draw-FittedRailText $Graphics $items.WeekLbl "Segoe UI" ([single](Scale-HudValue 8.5)) ([System.Drawing.FontStyle]::Regular) $weekLblRect $mutedColor $backColor $innerW
      $y += $lblH
      $weekRect = [System.Drawing.Rectangle]::new(0, $y, $Width, $valH)
      Draw-FittedRailText $Graphics $items.WeekVal "Cascadia Mono" ([single](Scale-HudValue 10)) ([System.Drawing.FontStyle]::Regular) $weekRect $primaryColor $backColor $innerW
      $y += $valH
      $idx += 1
    }
  } finally {
    $divPen.Dispose()
  }
}

function Format-DetailResetText([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return "" }
  # Widen the space between the window label (e.g. "5h") and time ("18:34" / "--:--").
  return ($Value -replace '^(\S+)\s+(.+)$', '$1  $2')
}

function Get-AccountWindowResetText($Win) {
  if (-not $Win) { return "" }
  if ($Win.resetPassed) {
    return $(if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "reset" "리셋됨" } else { "reset" })
  }
  if (-not $Win.resetsAt) { return "" }
  try {
    return ([datetime]$Win.resetsAt).ToLocalTime().ToString("HH:mm")
  } catch {
    return ""
  }
}

function Get-HorizontalDetailCardLayout($Texts) {
  $rows = if ($Texts -and $Texts.Rows -and $Texts.Rows.Count -gt 0) { $Texts.Rows } else { @() }
  $padX = Scale-HudDpiValue 14
  $padY = Scale-HudDpiValue 8
  $rowH = Scale-HudDpiValue 36
  $acctItemH = Scale-HudDpiValue 24
  $acctActionsH = Scale-HudDpiValue 26
  $acctBoxPad = Scale-HudDpiValue 6
  $footerH = Scale-HudDpiValue 34
  $nameW = Scale-HudDpiValue 52
  $barX = $padX + $nameW + (Scale-HudDpiValue 12)
  $barW = Scale-HudDpiValue 116
  $barH = Scale-HudDpiValue 8
  $pctX = $barX + $barW + (Scale-HudDpiValue 10)
  $pctW = Scale-HudDpiValue 40
  $resetX = $pctX + $pctW + (Scale-HudDpiValue 14)

  $hasAnyAccounts = $false
  foreach ($row in $rows) {
    if ($row.Result -and $row.Result.accounts -and $row.Result.accounts.supported) {
      $hasAnyAccounts = $true
      break
    }
  }
  $toggleBtnW = if ($hasAnyAccounts) { Scale-HudDpiValue 22 } else { 0 }
  $toggleGap = if ($hasAnyAccounts) { Scale-HudDpiValue 8 } else { 0 }

  $metaFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudDpiValue 12), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $flags = [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $resetW = Scale-HudDpiValue 48
  $weekW = Scale-HudDpiValue 46
  $extraW = 0
  $hasWeek = $false
  try {
    foreach ($row in $rows) {
      $p = $row.Parts
      if ($p.ResetValue) {
        $resetDisplay = Format-DetailResetText ([string]$p.ResetValue)
        $sz = [System.Windows.Forms.TextRenderer]::MeasureText($resetDisplay, $metaFont, [System.Drawing.Size]::new(512, 64), $flags)
        $resetW = [math]::Max($resetW, [int]$sz.Width + (Scale-HudDpiValue 2))
      }
      if ($p.WeekValue) {
        $hasWeek = $true
        $sz = [System.Windows.Forms.TextRenderer]::MeasureText([string]$p.WeekValue, $metaFont, [System.Drawing.Size]::new(512, 64), $flags)
        $weekW = [math]::Max($weekW, [int]$sz.Width + (Scale-HudDpiValue 2))
      }
      if (-not $p.ResetValue -and -not $p.WeekValue -and $p.ExtraText) {
        $sz = [System.Windows.Forms.TextRenderer]::MeasureText([string]$p.ExtraText, $metaFont, [System.Drawing.Size]::new(512, 64), $flags)
        $extraW = [math]::Max($extraW, [int]$sz.Width + (Scale-HudDpiValue 2))
      }
    }
  } finally {
    $metaFont.Dispose()
  }

  $metaGap = Scale-HudDpiValue 14
  $weekX = $resetX + $resetW + $metaGap
  $metaRight = if ($hasWeek) { $weekX + $weekW } else { $resetX + [math]::Max($resetW, $extraW) }
  $metaRight = [math]::Max($metaRight, ($resetX + $extraW))
  $rightEdgeReserve = $toggleGap + $toggleBtnW + $padX
  $anyExpanded = $false
  if ($hasAnyAccounts -and $script:expandedAccountProvider) {
    foreach ($row in $rows) {
      if ([string]$row.Provider -eq [string]$script:expandedAccountProvider) { $anyExpanded = $true; break }
    }
  }
  $minCardWidth = if ($anyExpanded) { Scale-HudDpiValue 456 } elseif ($hasAnyAccounts) { Scale-HudDpiValue 424 } else { Scale-HudDpiValue 400 }
  $width = [math]::Max($minCardWidth, ($metaRight + $rightEdgeReserve))
  # Shift week/reset right if card hit minimum width so right edge stays balanced.
  $extraShift = ($width - $rightEdgeReserve) - $metaRight
  if ($extraShift -gt 0) {
    $resetX += $extraShift
    $weekX += $extraShift
  }
  $toggleColX = $width - $padX - $toggleBtnW

  $cursorY = $padY
  $rowBlocks = @()
  if ($rows.Count -eq 0) {
    $cursorY += $rowH
  } else {
    foreach ($row in $rows) {
      $blockY = $cursorY
      $cursorY += $rowH
      $acct = if ($row.Result) { $row.Result.accounts } else { $null }
      $hasAcct = [bool]($acct -and $acct.supported)
      $dropdownY = 0
      $dropdownH = 0
      $expanded = $false
      if ($hasAcct -and $script:expandedAccountProvider -and [string]$script:expandedAccountProvider -eq [string]$row.Provider) {
        $expanded = $true
        $dropdownY = $cursorY + (Scale-HudDpiValue 2)
        $acctItems = if ($acct.items) { @($acct.items) } else { @() }
        $dropdownH = ($acctItems.Count * $acctItemH) + $acctActionsH + ($acctBoxPad * 2)
        $cursorY = $dropdownY + $dropdownH + (Scale-HudDpiValue 6)
      }
      $rowBlocks += @{
        Row = $row
        Y = [int]$blockY
        HasAccounts = $hasAcct
        Expanded = $expanded
        DropdownY = [int]$dropdownY
        DropdownH = [int]$dropdownH
      }
    }
  }
  $height = $cursorY + $padY + $footerH

  return @{
    Width = [int]$width
    Height = [int]$height
    PadX = [int]$padX
    PadY = [int]$padY
    RowH = [int]$rowH
    AcctItemH = [int]$acctItemH
    AcctActionsH = [int]$acctActionsH
    AcctBoxPad = [int]$acctBoxPad
    FooterH = [int]$footerH
    NameX = [int]$padX
    NameW = [int]$nameW
    BarX = [int]$barX
    BarW = [int]$barW
    BarH = [int]$barH
    PctX = [int]$pctX
    PctW = [int]$pctW
    ResetX = [int]$resetX
    ResetW = [int]$resetW
    WeekX = [int]$weekX
    WeekW = [int]$weekW
    ToggleColX = [int]$toggleColX
    ToggleBtnW = [int]$toggleBtnW
    ToggleGap = [int]$toggleGap
    Blocks = $rowBlocks
  }
}

function Get-HorizontalDetailCardSize($Texts) {
  $layout = Get-HorizontalDetailCardLayout $Texts
  return [System.Drawing.Size]::new($layout.Width, $layout.Height)
}

function Get-HorizontalDetailFooterRects([int]$Width, [int]$Height) {
  $footerH = Scale-HudDpiValue 34
  $y = $Height - $footerH
  $btnW = Scale-HudDpiValue 86
  return @{
    Refresh = [System.Drawing.Rectangle]::new((Scale-HudDpiValue 14), $y, $btnW, $footerH)
    Quit = [System.Drawing.Rectangle]::new(($Width - $btnW - (Scale-HudDpiValue 14)), $y, $btnW, $footerH)
  }
}

function Draw-HorizontalDetailCard($Graphics, [int]$Width, [int]$Height, $Texts) {
  $Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $Graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $Graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

  $lightCard = [bool]$script:hudDarkText
  $cardBack = if ($lightCard) { [System.Drawing.Color]::FromArgb(246, 246, 250) } else { [System.Drawing.Color]::FromArgb(38, 38, 43) }
  $cardBorder = if ($lightCard) { [System.Drawing.Color]::FromArgb(204, 204, 212) } else { [System.Drawing.Color]::FromArgb(72, 72, 78) }
  $bgPath = New-RoundedRectPath ([single]0.5) ([single]0.5) ([single]($Width - 1)) ([single]($Height - 1)) ([single](Scale-HudDpiValue 10))
  $bgBrush = [System.Drawing.SolidBrush]::new($cardBack)
  $borderPen = [System.Drawing.Pen]::new($cardBorder, 1.0)
  try {
    $Graphics.FillPath($bgBrush, $bgPath)
    $Graphics.DrawPath($borderPen, $bgPath)
  } finally {
    $bgBrush.Dispose()
    $borderPen.Dispose()
    $bgPath.Dispose()
  }

  $layout = Get-HorizontalDetailCardLayout $Texts
  $nameFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudDpiValue 13), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $metaFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudDpiValue 12), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $smallFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudDpiValue 11), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $footerFont = [System.Drawing.Font]::new("Segoe UI", [single](Scale-HudDpiValue 12), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $leftFlags = [System.Windows.Forms.TextFormatFlags]::Left -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $rightFlags = [System.Windows.Forms.TextFormatFlags]::Right -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $centerFlags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine -bor [System.Windows.Forms.TextFormatFlags]::NoPadding -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
  $script:detailPopupHitAreas = @()

  try {
    foreach ($block in $layout.Blocks) {
      $row = $block.Row
      $y = $block.Y
      $parts = $row.Parts
      $running = [bool]$parts.Running
      $percent = $parts.Percent
      $primaryColor = if ($lightCard) {
        if ($running) { [System.Drawing.Color]::FromArgb(24, 24, 28) } else { [System.Drawing.Color]::FromArgb(110, 110, 118) }
      } else {
        if ($running) { [System.Drawing.Color]::FromArgb(245, 245, 247) } else { [System.Drawing.Color]::FromArgb(161, 161, 170) }
      }
      $metaColor = if ($lightCard) {
        if ($running) { [System.Drawing.Color]::FromArgb(96, 96, 106) } else { [System.Drawing.Color]::FromArgb(132, 132, 140) }
      } else {
        if ($running) { [System.Drawing.Color]::FromArgb(161, 161, 170) } else { [System.Drawing.Color]::FromArgb(142, 142, 147) }
      }

      $label = switch ([string]$row.Provider) {
        "claude" { "Claude" }
        "antigravity" { "Gemini" }
        default { "Codex" }
      }
      $nameRect = [System.Drawing.Rectangle]::new($layout.NameX, $y, $layout.NameW, $layout.RowH)
      [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $label, $nameFont, $nameRect, $primaryColor, $leftFlags)

      $barY = [single]($y + (($layout.RowH - $layout.BarH) / 2.0))
      $trackPath = New-RoundedRectPath ([single]$layout.BarX) $barY ([single]$layout.BarW) ([single]$layout.BarH) ([single]($layout.BarH / 2.0))
      $trackFill = if ($lightCard) {
        if ($running) { [System.Drawing.Color]::FromArgb(224, 224, 232) } else { [System.Drawing.Color]::FromArgb(232, 232, 238) }
      } else {
        [System.Drawing.Color]::FromArgb($(if ($running) { 26 } else { 15 }), 255, 255, 255)
      }
      $trackStroke = if ($lightCard) {
        [System.Drawing.Color]::FromArgb(196, 196, 204)
      } else {
        [System.Drawing.Color]::FromArgb($(if ($running) { 36 } else { 61 }), 255, 255, 255)
      }
      $trackBrush = [System.Drawing.SolidBrush]::new($trackFill)
      $trackPen = [System.Drawing.Pen]::new($trackStroke, 1.0)
      try {
        $Graphics.FillPath($trackBrush, $trackPath)
        $Graphics.DrawPath($trackPen, $trackPath)
      } finally {
        $trackBrush.Dispose()
        $trackPen.Dispose()
        $trackPath.Dispose()
      }

      if ($null -ne $percent) {
        $clamped = [math]::Max(0, [math]::Min(100, [int]$percent))
        $fillW = [single](($clamped / 100.0) * $layout.BarW)
        if ($clamped -gt 0 -and $fillW -lt (Scale-HudDpiValue 4)) { $fillW = [single](Scale-HudDpiValue 4) }
        if ($fillW -gt 0.5) {
          $fillPath = New-RoundedRectPath ([single]$layout.BarX) $barY $fillW ([single]$layout.BarH) ([single]($layout.BarH / 2.0))
          $fillColor = if (-not $running) {
            if ($lightCard) { [System.Drawing.Color]::FromArgb(148, 148, 156) } else { [System.Drawing.Color]::FromArgb(161, 161, 170) }
          } elseif ($clamped -le 20) {
            if ($lightCard) { [System.Drawing.Color]::FromArgb(220, 38, 38) } else { [System.Drawing.Color]::FromArgb(255, 69, 58) }
          } elseif ($clamped -le 40) {
            if ($lightCard) { [System.Drawing.Color]::FromArgb(217, 119, 6) } else { [System.Drawing.Color]::FromArgb(255, 159, 10) }
          } else {
            if ($lightCard) { [System.Drawing.Color]::FromArgb(34, 178, 72) } else { [System.Drawing.Color]::FromArgb(48, 209, 88) }
          }
          $fillBrush = [System.Drawing.SolidBrush]::new($fillColor)
          try {
            $Graphics.FillPath($fillBrush, $fillPath)
          } finally {
            $fillBrush.Dispose()
            $fillPath.Dispose()
          }
        }
      }

      $pctText = if ($null -eq $percent) { "--%" } else { "$([int]$percent)%" }
      $pctRect = [System.Drawing.Rectangle]::new($layout.PctX, $y, $layout.PctW, $layout.RowH)
      [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $pctText, $nameFont, $pctRect, $primaryColor, $rightFlags)

      if ($parts.ResetValue -or $parts.WeekValue) {
        if ($parts.ResetValue) {
          $resetRect = [System.Drawing.Rectangle]::new($layout.ResetX, $y, $layout.ResetW, $layout.RowH)
          $resetDisplay = Format-DetailResetText ([string]$parts.ResetValue)
          [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $resetDisplay, $metaFont, $resetRect, $metaColor, $leftFlags)
        }
        if ($parts.WeekValue) {
          $weekRect = [System.Drawing.Rectangle]::new($layout.WeekX, $y, $layout.WeekW, $layout.RowH)
          [System.Windows.Forms.TextRenderer]::DrawText($Graphics, [string]$parts.WeekValue, $metaFont, $weekRect, $metaColor, $leftFlags)
        }
      } elseif ($parts.ExtraText) {
        $extraRight = if ($layout.ToggleBtnW -gt 0) { $layout.ToggleColX - $layout.ToggleGap } else { $Width - $layout.PadX }
        $extraW = [math]::Max(1, $extraRight - $layout.ResetX)
        $extraRect = [System.Drawing.Rectangle]::new($layout.ResetX, $y, $extraW, $layout.RowH)
        [System.Windows.Forms.TextRenderer]::DrawText($Graphics, [string]$parts.ExtraText, $metaFont, $extraRect, $metaColor, $rightFlags)
      }

      if ($block.HasAccounts) {
        $acct = $row.Result.accounts
        $acctItems = if ($acct.items) { @($acct.items) } else { @() }
        $chevSize = Scale-HudDpiValue 20
        $chevX = $layout.ToggleColX + [int](($layout.ToggleBtnW - $chevSize) / 2)
        $chevY = $y + [int](($layout.RowH - $chevSize) / 2)
        $chevBgFill = if ($block.Expanded) {
          if ($lightCard) { [System.Drawing.Color]::FromArgb(224, 224, 234) } else { [System.Drawing.Color]::FromArgb(62, 62, 72) }
        } else {
          if ($lightCard) { [System.Drawing.Color]::FromArgb(236, 236, 242) } else { [System.Drawing.Color]::FromArgb(48, 48, 56) }
        }
        $chevPath = New-RoundedRectPath ([single]$chevX) ([single]$chevY) ([single]$chevSize) ([single]$chevSize) ([single](Scale-HudDpiValue 5))
        $chevBrush = [System.Drawing.SolidBrush]::new($chevBgFill)
        $chevPen = [System.Drawing.Pen]::new($(if ($block.Expanded) { $primaryColor } else { $metaColor }), [single]([math]::Max(1.3, (Scale-HudDpiValue 1.5))))
        $chevPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $chevPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $chevPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        try {
          $Graphics.FillPath($chevBrush, $chevPath)
          $cx = $chevX + ($chevSize / 2.0)
          $cy = $chevY + ($chevSize / 2.0)
          $halfW = Scale-HudDpiValue 3.6
          $halfH = Scale-HudDpiValue 2.0
          if ($block.Expanded) {
            $pts = @(
              [System.Drawing.PointF]::new([single]($cx - $halfW), [single]($cy + $halfH)),
              [System.Drawing.PointF]::new([single]$cx, [single]($cy - $halfH)),
              [System.Drawing.PointF]::new([single]($cx + $halfW), [single]($cy + $halfH))
            )
          } else {
            $pts = @(
              [System.Drawing.PointF]::new([single]($cx - $halfW), [single]($cy - $halfH)),
              [System.Drawing.PointF]::new([single]$cx, [single]($cy + $halfH)),
              [System.Drawing.PointF]::new([single]($cx + $halfW), [single]($cy - $halfH))
            )
          }
          $Graphics.DrawLines($chevPen, $pts)
        } finally {
          $chevBrush.Dispose()
          $chevPen.Dispose()
          $chevPath.Dispose()
        }
        $toggleHitRect = [System.Drawing.Rectangle]::new(($layout.ToggleColX - (Scale-HudDpiValue 4)), $y, ($layout.ToggleBtnW + (Scale-HudDpiValue 8)), $layout.RowH)
        $script:detailPopupHitAreas += @{ Kind = "toggle"; Provider = [string]$row.Provider; Rect = $toggleHitRect }

        if ($block.Expanded) {
          $boxX = $layout.PadX
          $boxW = $Width - ($layout.PadX * 2)
          $boxPath = New-RoundedRectPath ([single]$boxX) ([single]$block.DropdownY) ([single]$boxW) ([single]$block.DropdownH) ([single](Scale-HudDpiValue 6))
          $boxFill = if ($lightCard) { [System.Drawing.Color]::FromArgb(236, 236, 242) } else { [System.Drawing.Color]::FromArgb(28, 28, 33) }
          $boxBorder = if ($lightCard) { [System.Drawing.Color]::FromArgb(210, 210, 220) } else { [System.Drawing.Color]::FromArgb(58, 58, 66) }
          $boxBrush = [System.Drawing.SolidBrush]::new($boxFill)
          $boxPen = [System.Drawing.Pen]::new($boxBorder, 1.0)
          try {
            $Graphics.FillPath($boxBrush, $boxPath)
            $Graphics.DrawPath($boxPen, $boxPath)
          } finally {
            $boxBrush.Dispose()
            $boxPen.Dispose()
            $boxPath.Dispose()
          }

          $itemY = $block.DropdownY + $layout.AcctBoxPad
          $btnW = Scale-HudDpiValue 48
          $btnH = Scale-HudDpiValue 18
          $innerPad = Scale-HudDpiValue 10
          $btnGap = Scale-HudDpiValue 16
          $groupGap = Scale-HudDpiValue 12
          $pairGap = Scale-HudDpiValue 3
          $lblW = Scale-HudDpiValue 15
          $pctColW = Scale-HudDpiValue 30
          $resetColW = Scale-HudDpiValue 38

          $btnX = $boxX + $boxW - $btnW - $innerPad
          $wkPctX = $btnX - $btnGap - $pctColW
          $wkLblX = $wkPctX - $pairGap - $lblW
          $resetColX = $wkLblX - $groupGap - $resetColW
          $fhPctX = $resetColX - (Scale-HudDpiValue 6) - $pctColW
          $fhLblX = $fhPctX - $pairGap - $lblW
          $nameColX = $boxX + $innerPad
          $nameColW = [math]::Max(1, ($fhLblX - $groupGap - $nameColX))

          $switchLabel = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "Switch" "전환" } else { "Switch" }
          $activeLabel = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "Active" "사용중" } else { "Active" }
          $ellipsisFlags = $leftFlags -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
          foreach ($acc in $acctItems) {
            $fhPct = if ($acc.fiveHour -and $null -ne $acc.fiveHour.remainingPercent) { "$([int]$acc.fiveHour.remainingPercent)%" } else { "--%" }
            $fhReset = Get-AccountWindowResetText $acc.fiveHour
            $hasWk = [bool]($acc.weekly -and $null -ne $acc.weekly.remainingPercent)
            $wkPct = if ($hasWk) { "$([int]$acc.weekly.remainingPercent)%" } else { "--%" }
            $accName = if ($acc.label) { [string]$acc.label } else { [string]$acc.compactLabel }
            $rowColor = if ($acc.active) { $primaryColor } else { $metaColor }
            $fhColor = if ($acc.fiveHour -and $null -ne $acc.fiveHour.remainingPercent) {
              $pctVal = [int]$acc.fiveHour.remainingPercent
              if (-not $acc.active) { $metaColor }
              elseif ($pctVal -le 20) { if ($lightCard) { [System.Drawing.Color]::FromArgb(220, 38, 38) } else { [System.Drawing.Color]::FromArgb(255, 69, 58) } }
              elseif ($pctVal -le 40) { if ($lightCard) { [System.Drawing.Color]::FromArgb(217, 119, 6) } else { [System.Drawing.Color]::FromArgb(255, 159, 10) } }
              else { $primaryColor }
            } else { $metaColor }

            $nameColRect = [System.Drawing.Rectangle]::new($nameColX, $itemY, $nameColW, $layout.AcctItemH)
            $fhLblRect = [System.Drawing.Rectangle]::new($fhLblX, $itemY, $lblW, $layout.AcctItemH)
            $fhPctRect = [System.Drawing.Rectangle]::new($fhPctX, $itemY, $pctColW, $layout.AcctItemH)
            $resetColRect = [System.Drawing.Rectangle]::new($resetColX, $itemY, $resetColW, $layout.AcctItemH)
            $wkLblRect = [System.Drawing.Rectangle]::new($wkLblX, $itemY, $lblW, $layout.AcctItemH)
            $wkPctRect = [System.Drawing.Rectangle]::new($wkPctX, $itemY, $pctColW, $layout.AcctItemH)

            [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $accName, $smallFont, $nameColRect, $rowColor, $ellipsisFlags)
            [System.Windows.Forms.TextRenderer]::DrawText($Graphics, "5h", $smallFont, $fhLblRect, $metaColor, $leftFlags)
            [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $fhPct, $smallFont, $fhPctRect, $fhColor, $rightFlags)
            if ($fhReset) {
              [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $fhReset, $smallFont, $resetColRect, $metaColor, $leftFlags)
            }
            if ($hasWk) {
              [System.Windows.Forms.TextRenderer]::DrawText($Graphics, "7d", $smallFont, $wkLblRect, $metaColor, $leftFlags)
              [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $wkPct, $smallFont, $wkPctRect, $metaColor, $rightFlags)
            }

            $btnY = $itemY + [int](($layout.AcctItemH - $btnH) / 2)
            $btnRect = [System.Drawing.Rectangle]::new($btnX, $btnY, $btnW, $btnH)
            if ($acc.active) {
              $activeColor = if ($lightCard) { [System.Drawing.Color]::FromArgb(22, 163, 74) } else { [System.Drawing.Color]::FromArgb(48, 209, 88) }
              [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $activeLabel, $smallFont, $btnRect, $activeColor, $centerFlags)
            } elseif ($acc.stored) {
              $pillPath = New-RoundedRectPath ([single]$btnX) ([single]$btnY) ([single]$btnW) ([single]$btnH) ([single](Scale-HudDpiValue 4))
              $pillFill = if ($lightCard) { [System.Drawing.Color]::FromArgb(222, 222, 232) } else { [System.Drawing.Color]::FromArgb(62, 62, 72) }
              $pillBrush = [System.Drawing.SolidBrush]::new($pillFill)
              try { $Graphics.FillPath($pillBrush, $pillPath) } finally { $pillBrush.Dispose(); $pillPath.Dispose() }
              [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $switchLabel, $smallFont, $btnRect, $primaryColor, $centerFlags)
              $script:detailPopupHitAreas += @{ Kind = "switch"; Provider = [string]$row.Provider; AccountId = [string]$acc.id; Rect = $btnRect }
            }
            $itemY += $layout.AcctItemH
          }

          $addText = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "+ Add account" "+ 계정 추가" } else { "+ Add account" }
          $refText = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "Refresh" "새로고침" } else { "Refresh" }
          $addRect = [System.Drawing.Rectangle]::new(($boxX + $innerPad), $itemY, (Scale-HudDpiValue 110), $layout.AcctActionsH)
          $refRect = [System.Drawing.Rectangle]::new(($boxX + $boxW - (Scale-HudDpiValue 74) - $innerPad), $itemY, (Scale-HudDpiValue 74), $layout.AcctActionsH)
          $actionColor = if ($lightCard) { [System.Drawing.Color]::FromArgb(37, 99, 235) } else { [System.Drawing.Color]::FromArgb(96, 165, 250) }
          [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $addText, $smallFont, $addRect, $actionColor, $leftFlags)
          $script:detailPopupHitAreas += @{ Kind = "add"; Provider = [string]$row.Provider; Rect = $addRect }
          if ($acctItems.Count -gt 0) {
            [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $refText, $smallFont, $refRect, $metaColor, $rightFlags)
            $script:detailPopupHitAreas += @{ Kind = "refresh"; Provider = [string]$row.Provider; Rect = $refRect }
          }
        }
      }
    }

    $divY = $Height - $layout.FooterH
    $divColor = if ($lightCard) { [System.Drawing.Color]::FromArgb(216, 216, 224) } else { [System.Drawing.Color]::FromArgb(62, 62, 68) }
    $divPen = [System.Drawing.Pen]::new($divColor, 1.0)
    try {
      $Graphics.DrawLine($divPen, $layout.PadX, $divY, ($Width - $layout.PadX), $divY)
    } finally {
      $divPen.Dispose()
    }

    $rects = Get-HorizontalDetailFooterRects $Width $Height
    $footerColor = if ($lightCard) { [System.Drawing.Color]::FromArgb(48, 48, 56) } else { [System.Drawing.Color]::FromArgb(200, 200, 206) }
    $refreshText = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "Refresh" "새로고침" } else { "Refresh" }
    $quitText = if (Get-Command Get-HudUiText -ErrorAction SilentlyContinue) { Get-HudUiText "Quit" "종료" } else { "Quit" }
    [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $refreshText, $footerFont, $rects.Refresh, $footerColor, $leftFlags)
    [System.Windows.Forms.TextRenderer]::DrawText($Graphics, $quitText, $footerFont, $rects.Quit, $footerColor, $rightFlags)
  } finally {
    $nameFont.Dispose()
    $metaFont.Dispose()
    $smallFont.Dispose()
    $footerFont.Dispose()
  }
}
