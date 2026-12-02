use framework "AppKit"
use framework "Foundation"
use scripting additions

property railPanel : missing value
property railView : missing value
property refreshTimer : missing value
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
  railPanel's orderFrontRegardless()
  current application's NSApp's |run|()
end run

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
  current application's NSApp's terminate:me
end quit_
