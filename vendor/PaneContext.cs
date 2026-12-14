using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Microsoft.Win32.SafeHandles;

// Windows Terminal pane discovery + targeted bare-VK attach trigger.
// Never pops up UI, never touches clipboard, never modifies WT layout directly.
internal static class PaneContext
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Coord
    {
        public short X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SmallRect
    {
        public short Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ConsoleScreenBufferInfo
    {
        public Coord Size;
        public Coord CursorPosition;
        public short Attributes;
        public SmallRect Window;
        public Coord MaximumWindowSize;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size, Usage, ProcessId;
        public IntPtr Heap;
        public uint ModuleId, Threads, ParentId;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Type;
        public InputUnion Union;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeybdInput Keybd;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int Dx, Dy;
        public uint MouseData, Flags, Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeybdInput
    {
        public ushort Vk, Scan;
        public uint Flags, Time;
        public IntPtr ExtraInfo;
    }

    private struct Candidate
    {
        public uint Pid;
        public bool Persistent;
    }

    private class PaneBox
    {
        public string Rid;
        public double Left, Top, Right, Bottom;
        public AutomationElement Element;
    }

    private class SplitGeometry
    {
        public bool IsVertical;
        public double Ratio;
        public HashSet<string> FirstRids;
        public HashSet<string> SecondRids;
    }

    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll")] private static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] private static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(
        string fileName, uint desiredAccess, uint shareMode,
        IntPtr securityAttributes, uint creationDisposition,
        uint flagsAndAttributes, IntPtr templateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleScreenBufferInfo(IntPtr handle, out ConsoleScreenBufferInfo info);
    [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);

    private static int ConsoleViewportColumns()
    {
        const uint GENERIC_READ = 0x80000000;
        const uint FILE_SHARE_READ = 1;
        const uint FILE_SHARE_WRITE = 2;
        const uint OPEN_EXISTING = 3;
        var handle = CreateFileW("CONOUT$", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return 0;
        try
        {
            ConsoleScreenBufferInfo info;
            if (GetConsoleScreenBufferInfo(handle, out info))
            {
                int width = info.Window.Right - info.Window.Left + 1;
                if (width > 0) return width;
            }
        }
        finally { CloseHandle(handle); }
        return 0;
    }

    private static int ActiveTabPaneCount(IntPtr window)
    {
        int bars;
        return ActiveTabPaneCounts(window, out bars);
    }

    private static int CountBarPanes(AutomationElementCollection panes)
    {
        int bars = 0;
        if (panes == null) return 0;
        foreach (AutomationElement pane in panes)
        {
            try
            {
                if (string.Equals(pane.Current.Name, "AI Battery Bar", StringComparison.OrdinalIgnoreCase))
                {
                    bars++;
                }
            }
            catch { }
        }
        return bars;
    }

    private static int ActiveTabPaneCounts(IntPtr window, out int barPaneCount)
    {
        barPaneCount = 0;
        try
        {
            var root = AutomationElement.FromHandle(window);
            var panes = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            if (panes == null) return 0;
            barPaneCount = CountBarPanes(panes);
            return panes.Count;
        }
        catch
        {
            return 0;
        }
    }

    private static string FormatJsonStringArray(List<string> items)
    {
        if (items == null || items.Count == 0) return "[]";
        var sb = new StringBuilder("[");
        for (int i = 0; i < items.Count; i++)
        {
            if (i > 0) sb.Append(",");
            sb.Append("\"").Append(items[i].Replace("\\", "\\\\").Replace("\"", "\\\"")).Append("\"");
        }
        sb.Append("]");
        return sb.ToString();
    }

    private static bool TryFocusedPaneBounds(IntPtr window, out int paneLeft, out int paneTop, out int paneRight, out int paneBottom, out int paneCount)
    {
        paneLeft = 0; paneTop = 0; paneRight = 0; paneBottom = 0; paneCount = 0;
        try
        {
            var root = AutomationElement.FromHandle(window);
            var rootRect = root.Current.BoundingRectangle;
            if (rootRect.IsEmpty || rootRect.Width <= 0 || rootRect.Height <= 0) return false;
            var panes = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            if (panes == null || panes.Count == 0) return false;
            paneCount = panes.Count;

            AutomationElement target = null;
            if (panes.Count == 1)
            {
                target = panes[0];
            }
            else if (GetForegroundWindow() == window)
            {
                foreach (AutomationElement pane in panes)
                {
                    try
                    {
                        if (pane.Current.HasKeyboardFocus)
                        {
                            target = pane;
                            break;
                        }
                    }
                    catch { }
                }
                if (target == null)
                {
                    try
                    {
                        var focused = AutomationElement.FocusedElement;
                        if (focused != null)
                        {
                            var fRect = focused.Current.BoundingRectangle;
                            if (!fRect.IsEmpty)
                            {
                                double cx = fRect.Left + (fRect.Width / 2.0);
                                double cy = fRect.Top + (fRect.Height / 2.0);
                                foreach (AutomationElement pane in panes)
                                {
                                    try
                                    {
                                        var pRect = pane.Current.BoundingRectangle;
                                        if (!pRect.IsEmpty && cx >= pRect.Left && cx <= pRect.Right && cy >= pRect.Top && cy <= pRect.Bottom)
                                        {
                                            target = pane;
                                            break;
                                        }
                                    }
                                    catch { }
                                }
                            }
                        }
                    }
                    catch { }
                }
            }
            if (target == null) return false;
            var rect = target.Current.BoundingRectangle;
            if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) return false;
            paneLeft = (int)Math.Round(rect.Left - rootRect.Left);
            paneTop = (int)Math.Round(rect.Top - rootRect.Top);
            paneRight = (int)Math.Round(rect.Right - rootRect.Left);
            paneBottom = (int)Math.Round(rect.Bottom - rootRect.Top);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string GetTabInfo(IntPtr window, out List<string> tabIds)
    {
        tabIds = new List<string>();
        for (int attempt = 0; attempt < 2; attempt++)
        {
            tabIds = new List<string>();
            try
            {
                var root = AutomationElement.FromHandle(window);
                var tabs = root.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
                string firstTab = "";
                string selectedTab = "";
                int count = 0;
                foreach (AutomationElement tab in tabs)
                {
                    count++;
                    var rid = string.Join("-", Array.ConvertAll(tab.GetRuntimeId(), value => value.ToString()));
                    if (!string.IsNullOrEmpty(rid)) tabIds.Add(rid);
                    if (count == 1) firstTab = rid;
                    object pattern;
                    if (string.IsNullOrEmpty(selectedTab) &&
                        tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern) &&
                        ((SelectionItemPattern)pattern).Current.IsSelected)
                    {
                        selectedTab = rid;
                    }
                }
                if (!string.IsNullOrEmpty(selectedTab)) return selectedTab;
                if (count == 1 && firstTab.Length > 0) return firstTab;
                // When WT hides the tab strip (alwaysShowTabs: false, Focus Mode, Fullscreen),
                // there is exactly one tab with 0 TabItem UIA elements.
                if (count == 0 && ActiveTabPaneCount(window) >= 1) return "single-tab";
            }
            catch { }
            if (attempt == 0) Thread.Sleep(30);
        }
        return "";
    }

    private static string SelectedTab(IntPtr window)
    {
        List<string> ignored;
        return GetTabInfo(window, out ignored);
    }

    private static bool AnyModifierHeld()
    {
        int[] modifiers = { 0x10, 0x11, 0x12, 0x5B, 0x5C }; // Shift, Ctrl, Alt, LWin, RWin
        foreach (var vk in modifiers)
        {
            if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true;
        }
        return false;
    }

    private static string RuntimeIdString(AutomationElement element)
    {
        if (element == null) return "";
        try
        {
            var rid = element.GetRuntimeId();
            if (rid == null || rid.Length == 0) return "";
            return string.Join("-", Array.ConvertAll(rid, value => value.ToString()));
        }
        catch { return ""; }
    }

    private static AutomationElement FindFocusedPane(AutomationElement root, AutomationElementCollection panes)
    {
        if (panes == null || panes.Count == 0) return null;
        foreach (AutomationElement pane in panes)
        {
            try
            {
                if (pane.Current.HasKeyboardFocus) return pane;
            }
            catch { }
        }
        try
        {
            var focused = AutomationElement.FocusedElement;
            if (focused != null)
            {
                var fRect = focused.Current.BoundingRectangle;
                if (!fRect.IsEmpty)
                {
                    double cx = fRect.Left + (fRect.Width / 2.0);
                    double cy = fRect.Top + (fRect.Height / 2.0);
                    foreach (AutomationElement pane in panes)
                    {
                        try
                        {
                            var pRect = pane.Current.BoundingRectangle;
                            if (!pRect.IsEmpty && cx >= pRect.Left && cx <= pRect.Right && cy >= pRect.Top && cy <= pRect.Bottom)
                                return pane;
                        }
                        catch { }
                    }
                }
            }
        }
        catch { }
        return null;
    }

    private static List<PaneBox> SnapshotPaneBoxes(AutomationElementCollection panes)
    {
        var list = new List<PaneBox>();
        if (panes == null) return list;
        foreach (AutomationElement pane in panes)
        {
            var rid = RuntimeIdString(pane);
            if (string.IsNullOrEmpty(rid)) continue;
            try
            {
                var r = pane.Current.BoundingRectangle;
                if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) continue;
                list.Add(new PaneBox
                {
                    Rid = rid,
                    Left = r.Left,
                    Top = r.Top,
                    Right = r.Right,
                    Bottom = r.Bottom,
                    Element = pane
                });
            }
            catch { }
        }
        return list;
    }

    private static bool TryDetectTopLevelSplit(List<PaneBox> boxes, out SplitGeometry split)
    {
        split = null;
        if (boxes == null || boxes.Count < 2) return false;
        double minL = double.MaxValue, minT = double.MaxValue;
        double maxR = double.MinValue, maxB = double.MinValue;
        foreach (var b in boxes)
        {
            if (b.Left < minL) minL = b.Left;
            if (b.Top < minT) minT = b.Top;
            if (b.Right > maxR) maxR = b.Right;
            if (b.Bottom > maxB) maxB = b.Bottom;
        }
        double totalW = maxR - minL;
        double totalH = maxB - minT;
        if (totalW <= 40 || totalH <= 40) return false;

        // Check for a clean top-level vertical divider (Left | Right).
        foreach (var candidate in boxes)
        {
            double seam = candidate.Right;
            if (seam <= minL + 20 || seam >= maxR - 20) continue;
            var first = new List<PaneBox>();
            var second = new List<PaneBox>();
            bool clean = true;
            foreach (var b in boxes)
            {
                if (b.Right <= seam + 16) first.Add(b);
                else if (b.Left >= seam - 16) second.Add(b);
                else { clean = false; break; }
            }
            if (clean && first.Count > 0 && second.Count > 0)
            {
                double firstMaxR = double.MinValue, secondMinL = double.MaxValue;
                var firstRids = new HashSet<string>();
                var secondRids = new HashSet<string>();
                foreach (var b in first) { if (b.Right > firstMaxR) firstMaxR = b.Right; firstRids.Add(b.Rid); }
                foreach (var b in second) { if (b.Left < secondMinL) secondMinL = b.Left; secondRids.Add(b.Rid); }
                double center = (firstMaxR + secondMinL) / 2.0;
                double ratio = (center - minL) / totalW;
                if (ratio > 0.02 && ratio < 0.98)
                {
                    split = new SplitGeometry { IsVertical = true, Ratio = ratio, FirstRids = firstRids, SecondRids = secondRids };
                    return true;
                }
            }
        }

        // Otherwise check for a clean top-level horizontal divider (Top / Bottom).
        foreach (var candidate in boxes)
        {
            double seam = candidate.Bottom;
            if (seam <= minT + 20 || seam >= maxB - 20) continue;
            var first = new List<PaneBox>();
            var second = new List<PaneBox>();
            bool clean = true;
            foreach (var b in boxes)
            {
                if (b.Bottom <= seam + 16) first.Add(b);
                else if (b.Top >= seam - 16) second.Add(b);
                else { clean = false; break; }
            }
            if (clean && first.Count > 0 && second.Count > 0)
            {
                double firstMaxB = double.MinValue, secondMinT = double.MaxValue;
                var firstRids = new HashSet<string>();
                var secondRids = new HashSet<string>();
                foreach (var b in first) { if (b.Bottom > firstMaxB) firstMaxB = b.Bottom; firstRids.Add(b.Rid); }
                foreach (var b in second) { if (b.Top < secondMinT) secondMinT = b.Top; secondRids.Add(b.Rid); }
                double center = (firstMaxB + secondMinT) / 2.0;
                double ratio = (center - minT) / totalH;
                if (ratio > 0.02 && ratio < 0.98)
                {
                    split = new SplitGeometry { IsVertical = false, Ratio = ratio, FirstRids = firstRids, SecondRids = secondRids };
                    return true;
                }
            }
        }
        return false;
    }

    private static bool TryMeasureSplitRatio(AutomationElementCollection livePanes, SplitGeometry split, out double ratio, out AutomationElement resizeTarget)
    {
        ratio = 0;
        resizeTarget = null;
        if (livePanes == null || split == null) return false;
        var boxes = SnapshotPaneBoxes(livePanes);
        var first = new List<PaneBox>();
        var second = new List<PaneBox>();
        foreach (var b in boxes)
        {
            if (split.FirstRids.Contains(b.Rid)) first.Add(b);
            else if (split.SecondRids.Contains(b.Rid)) second.Add(b);
        }
        if (first.Count == 0 || second.Count == 0) return false;
        double minL = double.MaxValue, minT = double.MaxValue;
        double maxR = double.MinValue, maxB = double.MinValue;
        double firstMaxR = double.MinValue, secondMinL = double.MaxValue;
        double firstMaxB = double.MinValue, secondMinT = double.MaxValue;
        foreach (var b in first)
        {
            if (b.Left < minL) minL = b.Left;
            if (b.Top < minT) minT = b.Top;
            if (b.Right > maxR) maxR = b.Right;
            if (b.Bottom > maxB) maxB = b.Bottom;
            if (b.Right > firstMaxR) firstMaxR = b.Right;
            if (b.Bottom > firstMaxB) firstMaxB = b.Bottom;
        }
        foreach (var b in second)
        {
            if (b.Left < minL) minL = b.Left;
            if (b.Top < minT) minT = b.Top;
            if (b.Right > maxR) maxR = b.Right;
            if (b.Bottom > maxB) maxB = b.Bottom;
            if (b.Left < secondMinL) secondMinL = b.Left;
            if (b.Top < secondMinT) secondMinT = b.Top;
        }
        if (split.IsVertical)
        {
            double totalW = maxR - minL;
            if (totalW <= 40) return false;
            ratio = (((firstMaxR + secondMinL) / 2.0) - minL) / totalW;
        }
        else
        {
            double totalH = maxB - minT;
            if (totalH <= 40) return false;
            ratio = (((firstMaxB + secondMinT) / 2.0) - minT) / totalH;
        }
        if (first.Count == 1) resizeTarget = first[0].Element;
        else if (second.Count == 1) resizeTarget = second[0].Element;
        else resizeTarget = first[0].Element;
        return ratio > 0.0 && ratio < 1.0;
    }

    private static void SendAltShiftArrow(ushort arrowVk, int steps)
    {
        if (steps <= 0) return;
        const uint INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        const uint KEYEVENTF_KEYUP = 0x0002;
        const ushort VK_SHIFT = 0x10;
        const ushort VK_MENU = 0x12;

        ushort shiftScan = (ushort)MapVirtualKeyW(VK_SHIFT, 0);
        ushort altScan = (ushort)MapVirtualKeyW(VK_MENU, 0);
        ushort arrowScan = (ushort)MapVirtualKeyW(arrowVk, 0);

        var inputs = new Input[4 + (steps * 2)];
        int idx = 0;
        inputs[idx].Type = INPUT_KEYBOARD;
        inputs[idx].Union.Keybd.Vk = VK_SHIFT;
        inputs[idx].Union.Keybd.Scan = shiftScan;
        idx++;

        inputs[idx].Type = INPUT_KEYBOARD;
        inputs[idx].Union.Keybd.Vk = VK_MENU;
        inputs[idx].Union.Keybd.Scan = altScan;
        idx++;

        for (int i = 0; i < steps; i++)
        {
            inputs[idx].Type = INPUT_KEYBOARD;
            inputs[idx].Union.Keybd.Vk = arrowVk;
            inputs[idx].Union.Keybd.Scan = arrowScan;
            inputs[idx].Union.Keybd.Flags = KEYEVENTF_EXTENDEDKEY;
            idx++;

            inputs[idx].Type = INPUT_KEYBOARD;
            inputs[idx].Union.Keybd.Vk = arrowVk;
            inputs[idx].Union.Keybd.Scan = arrowScan;
            inputs[idx].Union.Keybd.Flags = KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP;
            idx++;
        }

        inputs[idx].Type = INPUT_KEYBOARD;
        inputs[idx].Union.Keybd.Vk = VK_MENU;
        inputs[idx].Union.Keybd.Scan = altScan;
        inputs[idx].Union.Keybd.Flags = KEYEVENTF_KEYUP;
        idx++;

        inputs[idx].Type = INPUT_KEYBOARD;
        inputs[idx].Union.Keybd.Vk = VK_SHIFT;
        inputs[idx].Union.Keybd.Scan = shiftScan;
        inputs[idx].Union.Keybd.Flags = KEYEVENTF_KEYUP;

        SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input)));
    }

    // Work around Windows Terminal bug #20988: when a previous root-split bar
    // closed via Pane::_CloseChild, WT left the root's _desiredSplitPosition at
    // ~0.95 (or ~0.05). Re-attaching the bar copies that stale ratio onto the
    // upper work split, blowing up one pane and collapsing its sibling. Detect
    // any post-attach ratio drift via UIA and restore the exact pre-attach ratio.
    private static void RepairSplitRatioAfterAttach(IntPtr target, string expectedTab, AutomationElement root, SplitGeometry beforeSplit)
    {
        if (beforeSplit == null) return;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            if (GetForegroundWindow() != target) return;
            if (SelectedTab(target) != expectedTab) return;
            if (AnyModifierHeld()) return;
            AutomationElementCollection livePanes;
            try
            {
                livePanes = root.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            }
            catch { return; }
            double afterRatio;
            AutomationElement resizeTarget;
            if (!TryMeasureSplitRatio(livePanes, beforeSplit, out afterRatio, out resizeTarget) || resizeTarget == null)
            {
                return;
            }
            double drift = afterRatio - beforeSplit.Ratio;
            if (Math.Abs(drift) < 0.04) return;

            int steps = (int)Math.Round(Math.Abs(drift) / 0.05);
            if (steps < 1) steps = 1;
            if (steps > 18) steps = 18;
            ushort arrowVk;
            if (beforeSplit.IsVertical)
            {
                arrowVk = drift > 0 ? (ushort)0x25 : (ushort)0x27; // VK_LEFT / VK_RIGHT
            }
            else
            {
                arrowVk = drift > 0 ? (ushort)0x26 : (ushort)0x28; // VK_UP / VK_DOWN
            }

            try
            {
                var currentFocused = FindFocusedPane(root, livePanes);
                if (currentFocused == null || RuntimeIdString(currentFocused) != RuntimeIdString(resizeTarget))
                {
                    resizeTarget.SetFocus();
                    Thread.Sleep(25);
                }
            }
            catch { return; }

            if (GetForegroundWindow() != target) return;
            if (SelectedTab(target) != expectedTab) return;
            if (AnyModifierHeld()) return;

            SendAltShiftArrow(arrowVk, steps);
            Thread.Sleep(55);

            try
            {
                var verifyPanes = root.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
                double verifyRatio;
                AutomationElement ignored;
                if (TryMeasureSplitRatio(verifyPanes, beforeSplit, out verifyRatio, out ignored))
                {
                    if (Math.Abs(verifyRatio - beforeSplit.Ratio) < 0.04) return;
                    if (Math.Abs(verifyRatio - afterRatio) < 0.01) return; // Resize shortcut unbound or blocked.
                }
            }
            catch { return; }
        }
    }

    private static string RestoreFocusAfterExit(long windowHandle, string expectedTab, uint barPid)
    {
        var target = new IntPtr(windowHandle);
        if (target == IntPtr.Zero || !IsWindowVisible(target)) return "{\"restored\":false,\"reason\":\"not-visible\"}";
        if (GetForegroundWindow() != target) return "{\"restored\":false,\"reason\":\"not-foreground\"}";
        if (!string.IsNullOrEmpty(expectedTab) && SelectedTab(target) != expectedTab)
            return "{\"restored\":false,\"reason\":\"tab-mismatch\"}";

        string savedRid = "";
        double savedCx = 0, savedCy = 0;
        bool hasSaved = false;
        int initialPaneCount = 0;
        try
        {
            var root = AutomationElement.FromHandle(target);
            var panes = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            initialPaneCount = panes != null ? panes.Count : 0;
            var focused = FindFocusedPane(root, panes);
            if (focused != null)
            {
                savedRid = RuntimeIdString(focused);
                var r = focused.Current.BoundingRectangle;
                if (!r.IsEmpty)
                {
                    savedCx = r.Left + (r.Width / 2.0);
                    savedCy = r.Top + (r.Height / 2.0);
                    hasSaved = true;
                }
            }
        }
        catch { }

        // Wait for the bar process to finish exiting AND for WT to remove the bar pane
        // from the UIA tree before checking/restoring focus (4-pane grids can take ~300ms).
        if (barPid > 0)
        {
            for (int i = 0; i < 40 && IsWin32PidAlive(barPid); i++) Thread.Sleep(25);
        }
        if (initialPaneCount >= 2)
        {
            for (int i = 0; i < 24 && ActiveTabPaneCount(target) >= initialPaneCount; i++) Thread.Sleep(40);
        }
        Thread.Sleep(120);

        for (int attempt = 0; attempt < 4; attempt++)
        {
            if (GetForegroundWindow() != target) return "{\"restored\":false,\"reason\":\"focus-changed\"}";
            if (!string.IsNullOrEmpty(expectedTab) && SelectedTab(target) != expectedTab)
                return "{\"restored\":false,\"reason\":\"tab-changed\"}";
            try
            {
                var root = AutomationElement.FromHandle(target);
                var panes = root.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
                if (panes == null || panes.Count == 0) return "{\"restored\":false,\"reason\":\"no-panes\"}";

                AutomationElement desired = null;
                if (!string.IsNullOrEmpty(savedRid))
                {
                    foreach (AutomationElement pane in panes)
                    {
                        if (RuntimeIdString(pane) == savedRid) { desired = pane; break; }
                    }
                }
                if (desired == null && hasSaved)
                {
                    double bestDist = double.MaxValue;
                    foreach (AutomationElement pane in panes)
                    {
                        try
                        {
                            var r = pane.Current.BoundingRectangle;
                            if (r.IsEmpty) continue;
                            double dx = (r.Left + (r.Width / 2.0)) - savedCx;
                            double dy = (r.Top + (r.Height / 2.0)) - savedCy;
                            double dist = (dx * dx) + (dy * dy);
                            if (dist < bestDist) { bestDist = dist; desired = pane; }
                        }
                        catch { }
                    }
                }
                if (desired == null) desired = panes[0];

                var currentFocused = FindFocusedPane(root, panes);
                if (currentFocused != null && RuntimeIdString(currentFocused) == RuntimeIdString(desired))
                {
                    return "{\"restored\":true,\"alreadyFocused\":true}";
                }
                desired.SetFocus();
                Thread.Sleep(70);
                var afterFocused = FindFocusedPane(root, panes);
                if (afterFocused != null) return "{\"restored\":true}";
            }
            catch { }
            Thread.Sleep(100);
        }
        return "{\"restored\":false,\"reason\":\"setfocus-failed\"}";
    }

    private static string TriggerAttach(long windowHandle, string expectedTab, ushort vk, int minPanes, int delayMs)
    {
        if (string.IsNullOrEmpty(expectedTab)) return "{\"triggered\":false,\"reason\":\"missing-tab\"}";
        var target = new IntPtr(windowHandle);
        if (target == IntPtr.Zero || !IsWindowVisible(target)) return "{\"triggered\":false,\"reason\":\"not-visible\"}";
        if (delayMs > 0)
        {
            Thread.Sleep(delayMs > 1500 ? 1500 : delayMs);
        }
        // Wait for Ctrl/Alt/Shift/Win release (e.g. user just pressed Alt+Shift+D to split)
        // so bare F24 never interferes and never false-aborts into a 4s cooldown.
        for (int i = 0; i < 40 && AnyModifierHeld(); i++) Thread.Sleep(20);
        if (AnyModifierHeld()) return "{\"triggered\":false,\"reason\":\"modifier-held\"}";
        if (GetForegroundWindow() != target) return "{\"triggered\":false,\"reason\":\"not-foreground\"}";
        if (SelectedTab(target) != expectedTab) return "{\"triggered\":false,\"reason\":\"tab-mismatch\"}";
        int requiredPanes = minPanes < 1 ? 1 : minPanes;

        AutomationElement root;
        AutomationElementCollection panes;
        int beforePaneCount;
        try
        {
            root = AutomationElement.FromHandle(target);
            panes = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            beforePaneCount = panes != null ? panes.Count : 0;
        }
        catch
        {
            return "{\"triggered\":false,\"reason\":\"uia-failed\"}";
        }
        if (beforePaneCount < requiredPanes) return "{\"triggered\":false,\"reason\":\"not-split\"}";
        if (CountBarPanes(panes) > 0) return "{\"triggered\":false,\"reason\":\"bar-already-present\"}";

        // Snapshot the currently focused pane BEFORE sending F24 so we can restore
        // focus to the exact pane the user is working in (e.g. a newly opened split pane)
        // after AiBattery.AttachBar creates the root-split bar.
        AutomationElement focusedBefore = FindFocusedPane(root, panes);
        if (focusedBefore == null)
        {
            // A freshly opened split pane can take ~20-80ms to claim UIA keyboard focus.
            for (int wait = 0; wait < 4 && focusedBefore == null; wait++)
            {
                Thread.Sleep(25);
                if (GetForegroundWindow() != target) return "{\"triggered\":false,\"reason\":\"focus-changed\"}";
                try
                {
                    panes = root.FindAll(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
                    beforePaneCount = panes != null ? panes.Count : 0;
                    if (beforePaneCount < requiredPanes) return "{\"triggered\":false,\"reason\":\"not-split\"}";
                    if (CountBarPanes(panes) > 0) return "{\"triggered\":false,\"reason\":\"bar-already-present\"}";
                    focusedBefore = FindFocusedPane(root, panes);
                }
                catch { }
            }
        }

        string savedRid = "";
        double savedCx = 0, savedCy = 0;
        bool hasSaved = false;
        var beforeRids = new HashSet<string>();
        var beforeBoxes = SnapshotPaneBoxes(panes);
        SplitGeometry beforeSplit;
        TryDetectTopLevelSplit(beforeBoxes, out beforeSplit);
        if (panes != null)
        {
            foreach (AutomationElement pane in panes)
            {
                var rid = RuntimeIdString(pane);
                if (!string.IsNullOrEmpty(rid)) beforeRids.Add(rid);
            }
        }
        if (focusedBefore != null)
        {
            savedRid = RuntimeIdString(focusedBefore);
            try
            {
                var r = focusedBefore.Current.BoundingRectangle;
                if (!r.IsEmpty)
                {
                    savedCx = r.Left + (r.Width / 2.0);
                    savedCy = r.Top + (r.Height / 2.0);
                    hasSaved = true;
                }
            }
            catch { }
        }
        else if (panes != null && panes.Count > 0)
        {
            // Prefer the last TermControl (newest split pane) if UIA focus is still settling,
            // so we never yank focus back to panes[0].
            var fallback = panes[panes.Count - 1];
            savedRid = RuntimeIdString(fallback);
            try
            {
                var r = fallback.Current.BoundingRectangle;
                if (!r.IsEmpty)
                {
                    savedCx = r.Left + (r.Width / 2.0);
                    savedCy = r.Top + (r.Height / 2.0);
                    hasSaved = true;
                }
                fallback.SetFocus();
                Thread.Sleep(30);
            }
            catch { }
        }

        if (GetForegroundWindow() != target) return "{\"triggered\":false,\"reason\":\"focus-changed\"}";

        const uint INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_KEYUP = 0x0002;
        var inputs = new Input[2];
        inputs[0].Type = INPUT_KEYBOARD;
        inputs[0].Union.Keybd.Vk = vk;
        inputs[1].Type = INPUT_KEYBOARD;
        inputs[1].Union.Keybd.Vk = vk;
        inputs[1].Union.Keybd.Flags = KEYEVENTF_KEYUP;
        var sent = SendInput(2, inputs, Marshal.SizeOf(typeof(Input)));
        if (sent != 2) return "{\"triggered\":false,\"reason\":\"sendinput-failed\"}";

        // Restore focus to the exact pre-attach pane once WT inserts the root-split bar pane.
        // Without this, WT's moveFocus(returnFocusDirection) from a full-edge bar jumps
        // to the first child pane (the old AI pane) instead of a newly opened sibling split.
        if (!string.IsNullOrEmpty(savedRid) || hasSaved)
        {
            bool barAppeared = false;
            for (int i = 0; i < 45; i++)
            {
                Thread.Sleep(20);
                if (GetForegroundWindow() != target) return "{\"triggered\":true}";
                try
                {
                    var livePanes = root.FindAll(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
                    if (livePanes != null && livePanes.Count > beforePaneCount)
                    {
                        barAppeared = true;
                        break;
                    }
                }
                catch { }
            }
            if (barAppeared)
            {
                // Allow WT's multipleActions (splitPane + resizePane steps + moveFocus)
                // to finish before measuring and repairing any split-ratio drift (#20988).
                Thread.Sleep(60);
                if (beforeSplit != null)
                {
                    RepairSplitRatioAfterAttach(target, expectedTab, root, beforeSplit);
                }
                // Run two tight passes: immediately after attach/repair and once more
                // ~70ms later in case WT's multipleActions moveFocus or layout animation finishes right after.
                for (int pass = 0; pass < 2; pass++)
                {
                    if (pass > 0)
                    {
                        Thread.Sleep(70);
                        if (beforeSplit != null)
                        {
                            RepairSplitRatioAfterAttach(target, expectedTab, root, beforeSplit);
                        }
                    }
                    if (GetForegroundWindow() != target) break;
                    if (SelectedTab(target) != expectedTab) break;
                    try
                    {
                        var livePanes = root.FindAll(TreeScope.Descendants,
                            new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
                        if (livePanes == null || livePanes.Count == 0) break;

                        AutomationElement desired = null;
                        if (!string.IsNullOrEmpty(savedRid))
                        {
                            foreach (AutomationElement pane in livePanes)
                            {
                                if (RuntimeIdString(pane) == savedRid) { desired = pane; break; }
                            }
                        }
                        if (desired == null && hasSaved)
                        {
                            double bestDist = double.MaxValue;
                            foreach (AutomationElement pane in livePanes)
                            {
                                var rid = RuntimeIdString(pane);
                                if (beforeRids.Count > 0 && !string.IsNullOrEmpty(rid) && !beforeRids.Contains(rid)) continue;
                                try
                                {
                                    var r = pane.Current.BoundingRectangle;
                                    if (r.IsEmpty) continue;
                                    double dx = (r.Left + (r.Width / 2.0)) - savedCx;
                                    double dy = (r.Top + (r.Height / 2.0)) - savedCy;
                                    double dist = (dx * dx) + (dy * dy);
                                    if (dist < bestDist) { bestDist = dist; desired = pane; }
                                }
                                catch { }
                            }
                        }
                        if (desired == null) break;
                        var currentFocused = FindFocusedPane(root, livePanes);
                        if (currentFocused == null || RuntimeIdString(currentFocused) != RuntimeIdString(desired))
                        {
                            desired.SetFocus();
                        }
                    }
                    catch { }
                }
            }
        }
        return "{\"triggered\":true}";
    }

    private static Dictionary<uint, ProcessEntry> SnapshotProcesses()
    {
        var parents = new Dictionary<uint, ProcessEntry>();
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) return parents;
        try
        {
            var entry = new ProcessEntry();
            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
            if (Process32FirstW(snapshot, ref entry))
                do { parents[entry.ProcessId] = entry; } while (Process32NextW(snapshot, ref entry));
        }
        finally { CloseHandle(snapshot); }
        return parents;
    }

    private static List<Candidate> CandidateChain(uint start, string provider)
    {
        var ordered = new List<Candidate>();
        if (provider == "direct")
        {
            ordered.Add(new Candidate { Pid = start, Persistent = true });
            return ordered;
        }
        var parents = SnapshotProcesses();
        var ancestors = new List<uint>();
        uint namedMatch = 0;
        uint nodeAncestor = 0;
        uint current = start;
        for (int depth = 0; depth < 24; depth++)
        {
            ProcessEntry entry;
            if (!parents.TryGetValue(current, out entry)) break;
            ancestors.Add(current);
            var name = Path.GetFileNameWithoutExtension(entry.Name).ToLowerInvariant();
            if (namedMatch == 0 && (
                (provider == "antigravity" && (name == "agy" || name == "gemini")) ||
                (provider == "claude" && (name == "claude" || name == "claude-code")) ||
                (provider == "codex" && name == "codex")))
            {
                namedMatch = current;
            }
            if (nodeAncestor == 0 && (provider == "claude" || provider == "antigravity") && depth > 0 && name == "node")
            {
                nodeAncestor = current;
            }
            if (name == "windowsterminal" || entry.ParentId == current || entry.ParentId == 0) break;
            current = entry.ParentId;
        }
        if (namedMatch != 0) ordered.Add(new Candidate { Pid = namedMatch, Persistent = true });
        if (nodeAncestor != 0 && nodeAncestor != namedMatch) ordered.Add(new Candidate { Pid = nodeAncestor, Persistent = true });
        foreach (var pid in ancestors)
        {
            if (pid != namedMatch && pid != nodeAncestor)
                ordered.Add(new Candidate { Pid = pid, Persistent = false });
        }
        return ordered;
    }

    private static bool TryResolveTerminalConsole(uint candidate, out IntPtr console, out IntPtr window)
    {
        console = IntPtr.Zero;
        window = IntPtr.Zero;
        FreeConsole();
        if (!AttachConsole(candidate)) return false;
        console = GetConsoleWindow();
        if (console == IntPtr.Zero) return false;
        window = GetWindow(console, 4); // GW_OWNER: ConPTY's actual hosting window.
        if (window == IntPtr.Zero) return false;
        uint terminalPid;
        GetWindowThreadProcessId(window, out terminalPid);
        if (terminalPid == 0) return false;
        try
        {
            using (var proc = Process.GetProcessById((int)terminalPid))
            {
                return proc.ProcessName.Equals("WindowsTerminal", StringComparison.OrdinalIgnoreCase);
            }
        }
        catch
        {
            return false;
        }
    }

    private static bool IsWin32PidAlive(uint pid)
    {
        if (pid == 0) return false;
        const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        const uint STILL_ACTIVE = 259;
        var handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (handle == IntPtr.Zero) return false;
        try
        {
            uint code;
            return GetExitCodeProcess(handle, out code) && code == STILL_ACTIVE;
        }
        finally { CloseHandle(handle); }
    }

    private static string CheckPidsAlive(string csv)
    {
        var alive = new List<string>();
        foreach (var part in (csv ?? "").Split(new[] { ',', ' ' }, StringSplitOptions.RemoveEmptyEntries))
        {
            uint pid;
            if (uint.TryParse(part.Trim(), out pid) && IsWin32PidAlive(pid))
            {
                alive.Add(pid.ToString());
            }
        }
        return "{\"alive\":[" + string.Join(",", alive.ToArray()) + "]}";
    }

    private static List<Candidate> SelfAncestorChain()
    {
        var ordered = new List<Candidate>();
        var parents = SnapshotProcesses();
        uint selfPid = (uint)Process.GetCurrentProcess().Id;
        ProcessEntry selfEntry;
        if (!parents.TryGetValue(selfPid, out selfEntry)) return ordered;
        uint current = selfEntry.ParentId;
        for (int depth = 0; depth < 24 && current != 0 && current != selfPid; depth++)
        {
            ProcessEntry entry;
            if (!parents.TryGetValue(current, out entry)) break;
            ordered.Add(new Candidate { Pid = current, Persistent = true });
            var name = Path.GetFileNameWithoutExtension(entry.Name).ToLowerInvariant();
            if (name == "windowsterminal" || entry.ParentId == current || entry.ParentId == 0) break;
            current = entry.ParentId;
        }
        return ordered;
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        var stdout = GetStdHandle(-11);
        string result = "{}";
        try
        {
            if (args.Length >= 4 && args[0] == "--trigger-attach")
            {
                long hwnd;
                ushort vk;
                int minPanes = 2;
                int delayMs = 0;
                if (args.Length >= 5) int.TryParse(args[4], out minPanes);
                if (args.Length >= 6) int.TryParse(args[5], out delayMs);
                if (long.TryParse(args[1], out hwnd) && ushort.TryParse(args[3], out vk) && vk >= 0x84 && vk <= 0x87)
                {
                    result = TriggerAttach(hwnd, args[2], vk, minPanes, delayMs);
                }
            }
            else if (args.Length >= 4 && args[0] == "--restore-focus")
            {
                long hwnd;
                uint barPid = 0;
                if (long.TryParse(args[1], out hwnd) && hwnd != 0 && uint.TryParse(args[3], out barPid))
                {
                    result = RestoreFocusAfterExit(hwnd, args[2], barPid);
                }
            }
            else if (args.Length >= 2 && args[0] == "--tab-state")
            {
                long hwnd;
                if (long.TryParse(args[1], out hwnd) && hwnd != 0)
                {
                    var target = new IntPtr(hwnd);
                    List<string> tabIds;
                    var tab = GetTabInfo(target, out tabIds);
                    int barPaneCount;
                    var paneCount = ActiveTabPaneCounts(target, out barPaneCount);
                    Rect clientRect;
                    bool hasClientRect = GetClientRect(target, out clientRect);
                    int clientWidth = hasClientRect ? Math.Max(0, clientRect.Right - clientRect.Left) : 0;
                    int clientHeight = hasClientRect ? Math.Max(0, clientRect.Bottom - clientRect.Top) : 0;
                    uint dpi = 96;
                    try { uint d = GetDpiForWindow(target); if (d >= 72) dpi = d; } catch { }
                    result = "{\"window\":" + hwnd +
                        ",\"tab\":\"" + tab +
                        "\",\"tabs\":" + FormatJsonStringArray(tabIds) +
                        ",\"paneCount\":" + paneCount +
                        ",\"barPaneCount\":" + barPaneCount +
                        ",\"foreground\":" + (GetForegroundWindow() == target ? "true" : "false") +
                        ",\"clientWidth\":" + clientWidth +
                        ",\"clientHeight\":" + clientHeight +
                        ",\"dpi\":" + dpi + "}";
                }
            }
            else if (args.Length >= 2 && args[0] == "--pids-alive")
            {
                result = CheckPidsAlive(args[1]);
            }
            else
            {
                bool isSelf = args.Length > 0 && args[0] == "self";
                uint pid = 0;
                if (args.Length == 0 || (!isSelf && !uint.TryParse(args[0], out pid))) return 2;
                var provider = args.Length > 1 ? args[1] : "direct";
                var tabMode = args.Length > 2 ? args[2] : "";
                var includeTab = tabMode == "tab" || tabMode == "tab-only";
                var includePaneCount = tabMode == "tab";
                var candidates = isSelf ? SelfAncestorChain() : CandidateChain(pid, provider);
                foreach (var candidate in candidates)
                {
                    IntPtr console;
                    IntPtr window;
                    if (!TryResolveTerminalConsole(candidate.Pid, out console, out window)) continue;
                    string started = "";
                    try
                    {
                        using (var process = Process.GetProcessById((int)candidate.Pid))
                            started = process.StartTime.ToUniversalTime().Ticks.ToString();
                    }
                    catch { started = ""; }
                    List<string> tabIds = new List<string>();
                    var tab = includeTab ? GetTabInfo(window, out tabIds) : "";
                    int paneLeft = 0, paneTop = 0, paneRight = 0, paneBottom = 0, measuredPaneCount = 0;
                    bool paneRectKnown = includeTab && TryFocusedPaneBounds(window, out paneLeft, out paneTop, out paneRight, out paneBottom, out measuredPaneCount);
                    int barPaneCount = 0;
                    int activeCounts = (includePaneCount || includeTab) ? ActiveTabPaneCounts(window, out barPaneCount) : 0;
                    var paneCount = measuredPaneCount > 0 ? measuredPaneCount : activeCounts;
                    var columns = ConsoleViewportColumns();
                    Rect clientRect;
                    bool hasClientRect = GetClientRect(window, out clientRect);
                    int clientWidth = hasClientRect ? Math.Max(0, clientRect.Right - clientRect.Left) : 0;
                    int clientHeight = hasClientRect ? Math.Max(0, clientRect.Bottom - clientRect.Top) : 0;
                    uint dpi = 96;
                    try { uint d = GetDpiForWindow(window); if (d >= 72) dpi = d; } catch { }
                    result = "{\"ownerPid\":" + candidate.Pid +
                        ",\"winHostPid\":" + candidate.Pid +
                        ",\"persistentOwner\":" + (candidate.Persistent ? "true" : "false") +
                        ",\"startedAt\":\"" + started +
                        "\",\"window\":" + window.ToInt64() + ",\"console\":" + console.ToInt64() +
                        ",\"columns\":" + columns +
                        ",\"clientWidth\":" + clientWidth +
                        ",\"clientHeight\":" + clientHeight +
                        ",\"dpi\":" + dpi +
                        ",\"paneCount\":" + paneCount +
                        ",\"barPaneCount\":" + barPaneCount +
                        ",\"paneRectKnown\":" + (paneRectKnown ? "true" : "false") +
                        ",\"paneLeft\":" + paneLeft +
                        ",\"paneTop\":" + paneTop +
                        ",\"paneRight\":" + paneRight +
                        ",\"paneBottom\":" + paneBottom +
                        ",\"foreground\":" + (GetForegroundWindow() == window ? "true" : "false") +
                        ",\"visible\":" + (IsWindowVisible(console) ? "true" : "false") +
                        ",\"tabs\":" + FormatJsonStringArray(tabIds) +
                        ",\"tab\":\"" + tab + "\"}";
                    break;
                }
            }
        }
        catch { result = "{}"; }
        finally { FreeConsole(); }
        if (stdout != IntPtr.Zero && stdout != new IntPtr(-1))
        {
            try
            {
                using (var stream = new FileStream(new SafeFileHandle(stdout, false), FileAccess.Write))
                using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.WriteLine(result);
            }
            catch { }
        }
        return 0;
    }
}
