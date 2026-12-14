use framework "AppKit"
use framework "Foundation"
use framework "Quartz"
use scripting additions

property railPanel : missing value
property railView : missing value
property refreshTimer : missing value
property fullscreenTimer : missing value
property hiddenForFullscreen : false
property fullscreenClearSince : missing value
property ownPid : 0
property railCommand : ""
property tooltipCommand : ""
property stateCommand : ""
property refreshInterval : 2
property activeRefreshInterval : 2
property readyRefreshInterval : 2
property idleRefreshInterval : 2
property fastRefreshInterval : 2
property fastUntilDate : missing value
property lastHudState : ""
property hasPositioned : false
property railScale : 1.0
property lastImagePath : ""

on run argv
  if (count of argv) < 1 then error "ai-battery macOS rail requires rail image command"

  set railCommand to item 1 of argv
  if (count of argv) is greater than or equal to 2 then set tooltipCommand to item 2 of argv
  if (count of argv) is greater than or equal to 3 then
    try
      set refreshInterval to (item 3 of argv) as real
    end try
  end if
  if (count of argv) is greater than or equal to 4 then set stateCommand to item 4 of argv
  if (count of argv) is greater than or equal to 5 then
    try
      set railScale to (item 5 of argv) as real
    end try
  end if
  if railScale < 0.5 then set railScale to 0.5
  if railScale > 3.0 then set railScale to 3.0
  my configureIntervals_()

  current application's NSApplication's sharedApplication()
  current application's NSApp's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)
  set ownPid to (current application's NSProcessInfo's processInfo()'s processIdentifier()) as integer

  set initialFrame to current application's NSMakeRect(0, 0, 44, 130)
  set styleMask to (current application's NSWindowStyleMaskBorderless) + (current application's NSWindowStyleMaskNonactivatingPanel) + (current application's NSWindowStyleMaskResizable)
  set railPanel to current application's NSPanel's alloc()'s initWithContentRect:initialFrame styleMask:styleMask backing:(current application's NSBackingStoreBuffered) defer:false
  railPanel's setLevel:(current application's NSStatusWindowLevel)
  railPanel's setOpaque:false
  railPanel's setBackgroundColor:(current application's NSColor's clearColor())
  railPanel's setHasShadow:false
  railPanel's setMovableByWindowBackground:true
  railPanel's setHidesOnDeactivate:false
  railPanel's setCollectionBehavior:((current application's NSWindowCollectionBehaviorCanJoinAllSpaces) + (current application's NSWindowCollectionBehaviorStationary))

  set railView to current application's NSImageView's alloc()'s initWithFrame:(current application's NSMakeRect(0, 0, 44, 130))
  railView's setAutoresizingMask:((current application's NSViewWidthSizable) + (current application's NSViewHeightSizable))
  railView's setImageScaling:(current application's NSImageScaleProportionallyUpOrDown)
  railView's setToolTip:"AI Battery"

  set contextMenu to current application's NSMenu's alloc()'s initWithTitle:"AI Battery"
  set largerItem to current application's NSMenuItem's alloc()'s initWithTitle:"Larger (+)" action:"scaleUp:" keyEquivalent:"+"
  largerItem's setTarget:me
  contextMenu's addItem:largerItem

  set smallerItem to current application's NSMenuItem's alloc()'s initWithTitle:"Smaller (-)" action:"scaleDown:" keyEquivalent:"-"
  smallerItem's setTarget:me
  contextMenu's addItem:smallerItem

  set resetSizeItem to current application's NSMenuItem's alloc()'s initWithTitle:"Reset Size (100%)" action:"scaleReset:" keyEquivalent:"0"
  resetSizeItem's setTarget:me
  contextMenu's addItem:resetSizeItem

  contextMenu's addItem:(current application's NSMenuItem's separatorItem())

  set refreshItem to current application's NSMenuItem's alloc()'s initWithTitle:"Refresh" action:"refresh:" keyEquivalent:"r"
  refreshItem's setTarget:me
  contextMenu's addItem:refreshItem

  set quitItem to current application's NSMenuItem's alloc()'s initWithTitle:"Quit AI Battery" action:"quit:" keyEquivalent:"q"
  quitItem's setTarget:me
  contextMenu's addItem:quitItem

  railView's setMenu:contextMenu
  railPanel's setContentView:railView
  my refresh_(missing value)
  if my isFullscreenOnPanelScreen_() then
    set hiddenForFullscreen to true
    railPanel's orderOut:(missing value)
  else
    railPanel's orderFrontRegardless()
  end if
  set fullscreenTimer to current application's NSTimer's scheduledTimerWithTimeInterval:0.3 target:me selector:"checkFullscreen:" userInfo:(missing value) repeats:true
  current application's NSRunLoop's currentRunLoop()'s addTimer:fullscreenTimer forMode:(current application's NSRunLoopCommonModes)
  current application's NSApp's |run|()
end run

on isFullscreenOnPanelScreen_()
  try
    set panelScreen to railPanel's screen()
    if panelScreen is missing value then set panelScreen to current application's NSScreen's mainScreen()
    if panelScreen is missing value then return false

    set screenFrame to panelScreen's frame()
    set allScreens to current application's NSScreen's screens()
    if (allScreens's |count|()) is 0 then return false
    set primaryFrame to (allScreens's objectAtIndex:0)'s frame()
    set primaryHeight to (current application's NSHeight(primaryFrame)) as real

    set qLeft to (current application's NSMinX(screenFrame)) as real
    set qWidth to (current application's NSWidth(screenFrame)) as real
    set qHeight to (current application's NSHeight(screenFrame)) as real
    set qTop to primaryHeight - (((current application's NSMinY(screenFrame)) as real) + qHeight)
    set qRight to qLeft + qWidth
    set qBottom to qTop + qHeight
    set screenArea to qWidth * qHeight
    if screenArea <= 0 then return false

    -- 17 = kCGWindowListOptionOnScreenOnly (1) + kCGWindowListExcludeDesktopElements (16)
    set windowList to current application's CGWindowListCopyWindowInfo(17, 0)
    if windowList is missing value then return false
    set skipOwners to {"Dock", "Window Server", "WindowServer", "Control Center", "SystemUIServer", "Notification Center", "Wallpaper"}

    repeat with winInfo in windowList
      set wPid to 0
      try
        set wPid to (winInfo's objectForKey:"kCGWindowOwnerPID") as integer
      end try
      if wPid is not ownPid then
        set wAlpha to 1.0
        try
          set wAlpha to (winInfo's objectForKey:"kCGWindowAlpha") as real
        end try
        set wLayer to 0
        try
          set wLayer to (winInfo's objectForKey:"kCGWindowLayer") as integer
        end try
        set wOwner to ""
        try
          set wOwner to (winInfo's objectForKey:"kCGWindowOwnerName") as text
        end try
        if wAlpha > 0.01 and wLayer >= 0 and wOwner is not in skipOwners then
          set boundsDict to winInfo's objectForKey:"kCGWindowBounds"
          if boundsDict is not missing value then
            set bx to (boundsDict's objectForKey:"X") as real
            set by to (boundsDict's objectForKey:"Y") as real
            set bw to (boundsDict's objectForKey:"Width") as real
            set bh to (boundsDict's objectForKey:"Height") as real
            if bw > 0 and bh > 0 then
              set cx to bx + (bw / 2.0)
              set cy to by + (bh / 2.0)
              if cx >= qLeft and cx < qRight and cy >= qTop and cy < qBottom then
                if bx <= (qLeft + 2.0) and by <= (qTop + 2.0) and (bx + bw) >= (qRight - 2.0) and (by + bh) >= (qBottom - 2.0) then
                  return true
                end if
                if wLayer is 0 then
                  set ovL to bx
                  if qLeft > ovL then set ovL to qLeft
                  set ovT to by
                  if qTop > ovT then set ovT to qTop
                  set ovR to bx + bw
                  if qRight < ovR then set ovR to qRight
                  set ovB to by + bh
                  if qBottom < ovB then set ovB to qBottom
                  set ovW to ovR - ovL
                  set ovH to ovB - ovT
                  if ovW > 0 and ovH > 0 and ((ovW * ovH) / screenArea) >= 0.2 then
                    return false
                  end if
                end if
              end if
            end if
          end if
        end if
      end if
    end repeat
  end try
  return false
end isFullscreenOnPanelScreen_

on checkFullscreen_(sender)
  if my isFullscreenOnPanelScreen_() then
    set fullscreenClearSince to missing value
    if not hiddenForFullscreen then
      set hiddenForFullscreen to true
      railPanel's orderOut:(missing value)
    end if
    return
  end if
  if hiddenForFullscreen then
    if fullscreenClearSince is missing value then
      set fullscreenClearSince to current application's NSDate's date()
      return
    end if
    try
      if ((fullscreenClearSince's timeIntervalSinceNow()) as real) > -0.3 then return
    end try
    set fullscreenClearSince to missing value
    set hiddenForFullscreen to false
    railPanel's orderFrontRegardless()
  end if
end checkFullscreen_

on configureIntervals_()
  set activeRefreshInterval to refreshInterval
  set readyRefreshInterval to refreshInterval
  set idleRefreshInterval to refreshInterval

  set fastRefreshInterval to 2
  if refreshInterval is less than 2 then set fastRefreshInterval to refreshInterval
end configureIntervals_

on scheduleRefresh_(secondsUntilRefresh)
  try
    refreshTimer's invalidate()
  end try
  set refreshTimer to current application's NSTimer's scheduledTimerWithTimeInterval:secondsUntilRefresh target:me selector:"refresh:" userInfo:(missing value) repeats:false
  current application's NSRunLoop's currentRunLoop()'s addTimer:refreshTimer forMode:(current application's NSRunLoopCommonModes)
end scheduleRefresh_

on fastWindowActive_()
  if fastUntilDate is missing value then return false
  try
    set secondsLeft to (fastUntilDate's timeIntervalSinceNow()) as real
    if secondsLeft is greater than 0 then return true
  end try
  return false
end fastWindowActive_

on startFastWindow_(secondsToRun)
  set fastUntilDate to current application's NSDate's dateWithTimeIntervalSinceNow:(secondsToRun)
end startFastWindow_

on refreshIntervalForState_(hudState)
  if (my fastWindowActive_()) then return fastRefreshInterval
  if hudState is "background-running" then return fastRefreshInterval
  if hudState is "foreground-running" then return activeRefreshInterval
  if hudState is "background-ready" then return readyRefreshInterval
  return idleRefreshInterval
end refreshIntervalForState_

on updateFastWindowForState_(hudState)
  if hudState is "" then return
  if lastHudState is "" then
    set lastHudState to hudState
    return
  end if
  if hudState is not lastHudState then
    set lastHudState to hudState
    my startFastWindow_(45)
  end if
end updateFastWindowForState_

on refresh_(sender)
  if sender is not missing value then my startFastWindow_(30)
  set imagePath to ""
  set tooltipText to "AI Battery"
  set hudState to ""
  set railImage to missing value

  try
    set imagePath to (do shell script (railCommand as text))
  end try

  if tooltipCommand is not "" then
    try
      set tooltipText to (do shell script (tooltipCommand as text))
    end try
  end if

  if stateCommand is not "" then
    try
      set hudState to (do shell script (stateCommand as text))
    end try
  end if

  if imagePath is not "" then set lastImagePath to imagePath
  my applyRailImage_(lastImagePath)

  my updateFastWindowForState_(hudState)
  my scheduleRefresh_(my refreshIntervalForState_(hudState))
end refresh_

on applyRailImage_(imagePath)
  if imagePath is "" then return
  set railImage to missing value
  try
    set railImage to current application's NSImage's alloc()'s initWithContentsOfFile:imagePath
  end try
  if railImage is not missing value then
    set imageSize to railImage's |size|()
    set baseW to width of imageSize
    set baseH to height of imageSize
    set nextW to baseW * railScale
    set nextH to baseH * railScale
    if nextW < 24 then set nextW to 24
    if nextH < 32 then set nextH to 32
    railPanel's setContentAspectRatio:(current application's NSMakeSize(baseW, baseH))
    railPanel's setMinSize:(current application's NSMakeSize(baseW * 0.5, baseH * 0.5))
    railPanel's setMaxSize:(current application's NSMakeSize(baseW * 3.0, baseH * 3.0))
    railImage's setSize:(current application's NSMakeSize(nextW, nextH))
    if not hasPositioned then
      set screenFrame to current application's NSScreen's mainScreen()'s visibleFrame()
      set originX to (originX of screenFrame) + (width of screenFrame) - nextW - 14
      set originY to (originY of screenFrame) + (height of screenFrame) - nextH - 14
      set hasPositioned to true
    else
      set currentFrame to railPanel's frame()
      set originX to (originX of currentFrame) + (width of currentFrame) - nextW
      set originY to (originY of currentFrame) + (height of currentFrame) - nextH
    end if
    railPanel's setFrame:(current application's NSMakeRect(originX, originY, nextW, nextH)) display:true
    railView's setFrame:(current application's NSMakeRect(0, 0, nextW, nextH))
    railView's setImage:railImage
  end if
end applyRailImage_

on scaleUp_(sender)
  set railScale to railScale + 0.15
  if railScale > 3.0 then set railScale to 3.0
  my applyRailImage_(lastImagePath)
end scaleUp_

on scaleDown_(sender)
  set railScale to railScale - 0.15
  if railScale < 0.5 then set railScale to 0.5
  my applyRailImage_(lastImagePath)
end scaleDown_

on scaleReset_(sender)
  set railScale to 1.0
  my applyRailImage_(lastImagePath)
end scaleReset_

on quit_(sender)
  try
    refreshTimer's invalidate()
  end try
  try
    fullscreenTimer's invalidate()
  end try
  current application's NSApp's terminate:me
end quit_
