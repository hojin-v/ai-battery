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
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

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
        try
        {
            var root = AutomationElement.FromHandle(window);
            var panes = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"));
            return panes != null ? panes.Count : 0;
        }
        catch
        {
            return 0;
        }
    }

    private static string SelectedTab(IntPtr window)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            var root = AutomationElement.FromHandle(window);
            var tabs = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
            string firstTab = "";
            int count = 0;
            foreach (AutomationElement tab in tabs)
            {
                count++;
                var rid = string.Join("-", Array.ConvertAll(tab.GetRuntimeId(), value => value.ToString()));
                if (count == 1) firstTab = rid;
                object pattern;
                if (tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern) &&
                    ((SelectionItemPattern)pattern).Current.IsSelected)
                    return rid;
            }
            if (count == 1 && firstTab.Length > 0) return firstTab;
            if (attempt == 0) Thread.Sleep(30);
        }
        return "";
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

    private static string TriggerAttach(long windowHandle, string expectedTab, ushort vk)
    {
        var target = new IntPtr(windowHandle);
        if (target == IntPtr.Zero || !IsWindowVisible(target)) return "{\"triggered\":false,\"reason\":\"not-visible\"}";
        if (GetForegroundWindow() != target) return "{\"triggered\":false,\"reason\":\"not-foreground\"}";
        if (!string.IsNullOrEmpty(expectedTab))
        {
            var selected = SelectedTab(target);
            if (selected != expectedTab) return "{\"triggered\":false,\"reason\":\"tab-mismatch\"}";
        }
        // Never auto-attach on a single unsplit pane.
        if (ActiveTabPaneCount(target) < 2) return "{\"triggered\":false,\"reason\":\"not-split\"}";
        // Wait briefly if user is holding Ctrl/Alt/Shift/Win so bare F24 never interferes.
        for (int i = 0; i < 12 && AnyModifierHeld(); i++) Thread.Sleep(25);
        if (AnyModifierHeld()) return "{\"triggered\":false,\"reason\":\"modifier-held\"}";
        if (GetForegroundWindow() != target) return "{\"triggered\":false,\"reason\":\"focus-changed\"}";

        if (SelectedTab(target) != expectedTab) return "{\"triggered\":false,\"reason\":\"tab-changed\"}";
        if (ActiveTabPaneCount(target) < 2) return "{\"triggered\":false,\"reason\":\"not-split\"}";
        const uint INPUT_KEYBOARD = 1;
        const uint KEYEVENTF_KEYUP = 0x0002;
        var inputs = new Input[2];
        inputs[0].Type = INPUT_KEYBOARD;
        inputs[0].Union.Keybd.Vk = vk;
        inputs[1].Type = INPUT_KEYBOARD;
        inputs[1].Union.Keybd.Vk = vk;
        inputs[1].Union.Keybd.Flags = KEYEVENTF_KEYUP;
        var sent = SendInput(2, inputs, Marshal.SizeOf(typeof(Input)));
        return sent == 2 ? "{\"triggered\":true}" : "{\"triggered\":false,\"reason\":\"sendinput-failed\"}";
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
                (provider == "antigravity" && name == "agy") ||
                (provider == "claude" && (name == "claude" || name == "claude-code")) ||
                (provider == "codex" && name == "codex")))
            {
                namedMatch = current;
            }
            if (provider == "claude" && depth > 0 && name == "node")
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
            var terminal = Process.GetProcessById((int)terminalPid).ProcessName;
            return terminal.Equals("WindowsTerminal", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        var stdout = GetStdHandle(-11);
        string result = "{}";
        try
        {
            if (args.Length >= 4 && args[0] == "--trigger-attach")
            {
                long hwnd;
                ushort vk;
                if (long.TryParse(args[1], out hwnd) && ushort.TryParse(args[3], out vk) && vk >= 0x84 && vk <= 0x87)
                {
                    result = TriggerAttach(hwnd, args[2], vk);
                }
            }
            else
            {
                uint pid;
                if (args.Length == 0 || !uint.TryParse(args[0], out pid)) return 2;
                var provider = args.Length > 1 ? args[1] : "direct";
                var includeTab = args.Length > 2 && args[2] == "tab";
                var candidates = CandidateChain(pid, provider);
                foreach (var candidate in candidates)
                {
                    IntPtr console;
                    IntPtr window;
                    if (!TryResolveTerminalConsole(candidate.Pid, out console, out window)) continue;
                    var process = Process.GetProcessById((int)candidate.Pid);
                    var started = process.StartTime.ToUniversalTime().Ticks.ToString();
                    var tab = includeTab ? SelectedTab(window) : "";
                    var paneCount = includeTab ? ActiveTabPaneCount(window) : 0;
                    var columns = ConsoleViewportColumns();
                    Rect clientRect;
                    int clientHeight = GetClientRect(window, out clientRect) ? Math.Max(0, clientRect.Bottom - clientRect.Top) : 0;
                    result = "{\"ownerPid\":" + candidate.Pid +
                        ",\"persistentOwner\":" + (candidate.Persistent ? "true" : "false") +
                        ",\"startedAt\":\"" + started +
                        "\",\"window\":" + window.ToInt64() + ",\"console\":" + console.ToInt64() +
                        ",\"columns\":" + columns +
                        ",\"clientHeight\":" + clientHeight +
                        ",\"paneCount\":" + paneCount +
                        ",\"foreground\":" + (GetForegroundWindow() == window ? "true" : "false") +
                        ",\"visible\":" + (IsWindowVisible(console) ? "true" : "false") +
                        ",\"tab\":\"" + tab + "\"}";
                    break;
                }
            }
        }
        catch { result = "{}"; }
        finally { FreeConsole(); }
        using (var stream = new FileStream(new SafeFileHandle(stdout, false), FileAccess.Write))
        using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.WriteLine(result);
        return 0;
    }
}
