use framework "AppKit"
use framework "Foundation"
use scripting additions

property statusItem : missing value
property statusMenu : missing value
property detailItem : missing value
property accountRootItem : missing value
property refreshItem : missing value
property quitItem : missing value
property detailView : missing value
property refreshTimer : missing value
property titleCommand : ""
property detailCommand : ""
property tooltipCommand : ""
property stateCommand : ""
property accountsCommand : ""
property cliBaseCommand : ""
property refreshInterval : 2
property activeRefreshInterval : 2
property readyRefreshInterval : 2
property idleRefreshInterval : 2
property fastRefreshInterval : 2
property fastUntilDate : missing value
property lastHudState : ""

on run argv
  if (count of argv) < 2 then error "ai-battery macOS status item requires title and detail commands"

  set titleCommand to item 1 of argv
  set detailCommand to item 2 of argv
  set tooltipCommand to detailCommand
  if (count of argv) is greater than or equal to 4 then
    set tooltipCommand to item 3 of argv
    try
      set refreshInterval to (item 4 of argv) as real
    end try
    if (count of argv) is greater than or equal to 5 then set stateCommand to item 5 of argv
    if (count of argv) is greater than or equal to 6 then set accountsCommand to item 6 of argv
    if (count of argv) is greater than or equal to 7 then set cliBaseCommand to item 7 of argv
  else
    if (count of argv) is greater than or equal to 3 then
      try
        set refreshInterval to (item 3 of argv) as real
      end try
    end if
  end if
  my configureIntervals_()

  current application's NSApplication's sharedApplication()
  current application's NSApp's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)

  set statusItem to current application's NSStatusBar's systemStatusBar()'s statusItemWithLength:(current application's NSVariableStatusItemLength)
  statusItem's button()'s setTitle:"AI --"
  statusItem's button()'s setImagePosition:(current application's NSNoImage)
  statusItem's button()'s setToolTip:"AI Battery"

  set statusMenu to current application's NSMenu's alloc()'s initWithTitle:"AI Battery"
  statusMenu's setDelegate:me
  set detailItem to current application's NSMenuItem's alloc()'s initWithTitle:"Loading..." action:(missing value) keyEquivalent:""
  detailItem's setEnabled:false
  statusMenu's addItem:detailItem
  set accountRootItem to current application's NSMenuItem's alloc()'s initWithTitle:"Gemini Accounts" action:(missing value) keyEquivalent:""
  accountRootItem's setHidden:true
  statusMenu's addItem:accountRootItem
  statusMenu's addItem:(current application's NSMenuItem's separatorItem())

  set refreshItem to current application's NSMenuItem's alloc()'s initWithTitle:"Refresh" action:"refresh:" keyEquivalent:"r"
  refreshItem's setTarget:me
  statusMenu's addItem:refreshItem

  set quitItem to current application's NSMenuItem's alloc()'s initWithTitle:"Quit AI Battery" action:"quit:" keyEquivalent:"q"
  quitItem's setTarget:me
  statusMenu's addItem:quitItem

  statusItem's setMenu:statusMenu
  my refresh_(missing value)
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

on menuWillOpen_(sender)
  my startFastWindow_(30)
  my refresh_(missing value)
end menuWillOpen_

on refresh_(sender)
  set titleText to "AI --"
  set detailText to "AI Battery unavailable"
  set tooltipText to "AI Battery unavailable"
  set hudState to ""
  set imagePath to ""
  set menuImage to missing value
  set detailImage to missing value

  try
    set imagePath to (do shell script (titleCommand as text))
  end try

  try
    set detailText to (do shell script (detailCommand as text))
  end try

  try
    set tooltipText to (do shell script (tooltipCommand as text))
  end try

  if stateCommand is not "" then
    try
      set hudState to (do shell script (stateCommand as text))
    end try
  end if

  if imagePath is "" then set imagePath to "AI --"
  if detailText is "" then set detailText to "AI Battery unavailable"
  if tooltipText is "" then set tooltipText to detailText

  try
    set menuImage to current application's NSImage's alloc()'s initWithContentsOfFile:imagePath
  end try

  try
    set detailImage to current application's NSImage's alloc()'s initWithContentsOfFile:detailText
  end try

  if menuImage is not missing value then
    set imageSize to menuImage's |size|()
    statusItem's setLength:(width of imageSize)
    menuImage's setTemplate:false
    statusItem's button()'s setImage:menuImage
    statusItem's button()'s setImageScaling:(current application's NSImageScaleProportionallyDown)
    statusItem's button()'s setImagePosition:(current application's NSImageOnly)
    statusItem's button()'s setTitle:""
  else
    set titleText to imagePath
    if titleText is "" then set titleText to "AI --"
    statusItem's setLength:(current application's NSVariableStatusItemLength)
    statusItem's button()'s setImage:(missing value)
    statusItem's button()'s setImagePosition:(current application's NSNoImage)
    statusItem's button()'s setTitle:titleText
  end if

  if detailImage is not missing value then
    set detailSize to detailImage's |size|()
    set detailFrame to current application's NSMakeRect(0, 0, (width of detailSize), (height of detailSize))
    set detailView to current application's NSImageView's alloc()'s initWithFrame:detailFrame
    detailView's setImage:detailImage
    detailView's setImageScaling:(current application's NSImageScaleNone)
    detailItem's setView:detailView
    detailItem's setTitle:""
  else
    detailItem's setView:(missing value)
    detailItem's setTitle:detailText
  end if

  statusItem's button()'s setToolTip:tooltipText
  my updateAccountMenu_()
  my updateFastWindowForState_(hudState)
  my scheduleRefresh_(my refreshIntervalForState_(hudState))
end refresh_

on updateAccountMenu_()
  if accountsCommand is "" or cliBaseCommand is "" then
    accountRootItem's setHidden:true
    return
  end if
  set rawJson to ""
  try
    set rawJson to (do shell script (accountsCommand as text))
  end try
  if rawJson is "" then
    accountRootItem's setHidden:true
    return
  end if
  try
    set nsStr to current application's NSString's stringWithString:rawJson
    set nsData to nsStr's dataUsingEncoding:(current application's NSUTF8StringEncoding)
    set parsed to current application's NSJSONSerialization's JSONObjectWithData:nsData options:0 |error|:(missing value)
    if parsed is missing value then return
    set accList to parsed's objectForKey:"accounts"
    set uiLang to "en"
    set langVal to parsed's objectForKey:"language"
    if langVal is not missing value and langVal is not (current application's NSNull's |null|()) then
      set uiLang to (langVal as text)
    end if
    set isKo to (uiLang is "ko")
    if refreshItem is not missing value then
      if isKo then
        refreshItem's setTitle:"새로고침"
      else
        refreshItem's setTitle:"Refresh"
      end if
    end if
    if quitItem is not missing value then
      if isKo then
        quitItem's setTitle:"AI Battery 종료"
      else
        quitItem's setTitle:"Quit AI Battery"
      end if
    end if
    set subMenu to current application's NSMenu's alloc()'s initWithTitle:"Gemini"
    if isKo then
      set activeLabel to "계정 연결"
    else
      set activeLabel to "Connect account"
    end if
    set totalCount to 0
    if accList is not missing value then
      set totalCount to (accList's |count|()) as integer
      repeat with acc in accList
        set accId to (acc's objectForKey:"id") as text
        set compactLbl to (acc's objectForKey:"compactLabel") as text
        set fullLbl to (acc's objectForKey:"label") as text
        if fullLbl is "" then set fullLbl to compactLbl
        if (count of characters of fullLbl) > 26 then
          set fullLbl to (text 1 thru 25 of fullLbl) & "…"
        end if
        set isActive to (acc's objectForKey:"active") as boolean
        set isStored to (acc's objectForKey:"stored") as boolean
        if isActive then set activeLabel to compactLbl
        set fhText to "--%"
        set fhObj to acc's objectForKey:"fiveHour"
        if fhObj is not missing value and fhObj is not (current application's NSNull's |null|()) then
          set pctVal to fhObj's objectForKey:"remainingPercent"
          if pctVal is not missing value and pctVal is not (current application's NSNull's |null|()) then
            set fhText to ((pctVal as integer) as text) & "%"
          end if
        end if
        set wkPart to ""
        set wkObj to acc's objectForKey:"weekly"
        if wkObj is not missing value and wkObj is not (current application's NSNull's |null|()) then
          set wkVal to wkObj's objectForKey:"remainingPercent"
          if wkVal is not missing value and wkVal is not (current application's NSNull's |null|()) then
            set wkPart to "   7d " & ((wkVal as integer) as text) & "%"
          end if
        end if
        set rowTitle to fullLbl & "   5h " & fhText & wkPart
        if isActive then
          if isKo then
            set activeTag to "   [사용중]"
          else
            set activeTag to "   [Active]"
          end if
          set rowItem to current application's NSMenuItem's alloc()'s initWithTitle:(rowTitle & activeTag) action:(missing value) keyEquivalent:""
          rowItem's setEnabled:false
        else if isStored then
          if isKo then
            set switchTag to "   전환"
          else
            set switchTag to "   Switch"
          end if
          set rowItem to current application's NSMenuItem's alloc()'s initWithTitle:(rowTitle & switchTag) action:"switchAccount:" keyEquivalent:""
          rowItem's setTarget:me
          rowItem's setRepresentedObject:accId
        else
          set rowItem to current application's NSMenuItem's alloc()'s initWithTitle:rowTitle action:(missing value) keyEquivalent:""
          rowItem's setEnabled:false
        end if
        subMenu's addItem:rowItem
      end repeat
    end if
    if totalCount > 0 then subMenu's addItem:(current application's NSMenuItem's separatorItem())
    if isKo then
      set addTitle to "+ 계정 추가"
      set refTitle to "↻ 새로고침"
    else
      set addTitle to "+ Add account"
      set refTitle to "↻ Refresh"
    end if
    set addItem to current application's NSMenuItem's alloc()'s initWithTitle:addTitle action:"addAccount:" keyEquivalent:""
    addItem's setTarget:me
    subMenu's addItem:addItem
    if totalCount > 0 then
      set refAccItem to current application's NSMenuItem's alloc()'s initWithTitle:refTitle action:"refreshAccounts:" keyEquivalent:""
      refAccItem's setTarget:me
      subMenu's addItem:refAccItem
    end if
    set rootTitle to "Gemini · " & activeLabel
    if totalCount > 1 then set rootTitle to rootTitle & " (" & (totalCount as text) & ")"
    accountRootItem's setTitle:rootTitle
    accountRootItem's setSubmenu:subMenu
    accountRootItem's setHidden:false
  end try
end updateAccountMenu_

on switchAccount_(sender)
  if cliBaseCommand is "" then return
  set targetId to (sender's representedObject()) as text
  if targetId is "" then return
  try
    do shell script (cliBaseCommand & " acc use " & quoted form of targetId & " --provider gemini >/dev/null 2>&1 &")
  end try
  my startFastWindow_(30)
  my refresh_(missing value)
end switchAccount_

on refreshAccounts_(sender)
  if cliBaseCommand is "" then return
  try
    do shell script (cliBaseCommand & " acc refresh --all --provider gemini >/dev/null 2>&1 &")
  end try
  my startFastWindow_(30)
  my refresh_(missing value)
end refreshAccounts_

on addAccount_(sender)
  if cliBaseCommand is "" then return
  try
    tell application "Terminal"
      activate
      do script (cliBaseCommand & " acc add --login --provider gemini")
    end tell
  end try
end addAccount_

on quit_(sender)
  try
    refreshTimer's invalidate()
  end try
  current application's NSStatusBar's systemStatusBar()'s removeStatusItem:statusItem
  current application's NSApp's terminate:me
end quit_
