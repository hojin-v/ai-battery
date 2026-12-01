using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using Microsoft.Win32.SafeHandles;

// Read-only console/window discovery. Never sends input or changes a terminal's layout.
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
            if (attempt == 0) System.Threading.Thread.Sleep(30);
        }
        return "";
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

    private static List<uint> CandidateChain(uint start, string provider)
    {
        var ordered = new List<uint>();
        if (provider == "direct")
        {
            ordered.Add(start);
            return ordered;
        }
        var parents = SnapshotProcesses();
        var ancestors = new List<uint>();
        uint namedMatch = 0;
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
            if (name == "windowsterminal" || entry.ParentId == current || entry.ParentId == 0) break;
            current = entry.ParentId;
        }
        // Prefer the explicit provider process when found, then fall back to the
        // nearest ancestor attached to a Windows Terminal ConPTY (handles npm/node shims
        // and hooks spawned with CREATE_NO_WINDOW).
        if (namedMatch != 0) ordered.Add(namedMatch);
        foreach (var pid in ancestors)
        {
            if (pid != namedMatch) ordered.Add(pid);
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
            uint pid;
            if (args.Length == 0 || !uint.TryParse(args[0], out pid)) return 2;
            var provider = args.Length > 1 ? args[1] : "direct";
            var includeTab = args.Length > 2 && args[2] == "tab";
            var candidates = CandidateChain(pid, provider);
            foreach (var owner in candidates)
            {
                IntPtr console;
                IntPtr window;
                if (!TryResolveTerminalConsole(owner, out console, out window)) continue;
                var process = Process.GetProcessById((int)owner);
                var started = process.StartTime.ToUniversalTime().Ticks.ToString();
                var tab = includeTab ? SelectedTab(window) : "";
                var paneCount = includeTab ? ActiveTabPaneCount(window) : 0;
                var columns = ConsoleViewportColumns();
                Rect clientRect;
                int clientHeight = GetClientRect(window, out clientRect) ? Math.Max(0, clientRect.Bottom - clientRect.Top) : 0;
                result = "{\"ownerPid\":" + owner + ",\"startedAt\":\"" + started +
                    "\",\"window\":" + window.ToInt64() + ",\"console\":" + console.ToInt64() +
                    ",\"columns\":" + columns +
                    ",\"clientHeight\":" + clientHeight +
                    ",\"paneCount\":" + paneCount +
                    ",\"visible\":" + (IsWindowVisible(console) ? "true" : "false") +
                    ",\"tab\":\"" + tab + "\"}";
                break;
            }
        }
        catch { result = "{}"; }
        finally { FreeConsole(); }
        using (var stream = new FileStream(new SafeFileHandle(stdout, false), FileAccess.Write))
        using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.WriteLine(result);
        return 0;
    }
}
