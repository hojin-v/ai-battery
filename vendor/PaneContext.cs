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
    [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

    private static string SelectedTab(IntPtr window)
    {
        var root = AutomationElement.FromHandle(window);
        var tabs = root.FindAll(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
        foreach (AutomationElement tab in tabs)
        {
            object pattern;
            if (tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern) &&
                ((SelectionItemPattern)pattern).Current.IsSelected)
                return string.Join("-", Array.ConvertAll(tab.GetRuntimeId(), value => value.ToString()));
        }
        return "";
    }

    private static uint FindOwner(uint start, string provider)
    {
        if (provider == "direct") return start;
        var parents = new Dictionary<uint, ProcessEntry>();
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) return 0;
        try
        {
            var entry = new ProcessEntry();
            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
            if (Process32FirstW(snapshot, ref entry))
                do { parents[entry.ProcessId] = entry; } while (Process32NextW(snapshot, ref entry));
        }
        finally { CloseHandle(snapshot); }
        uint current = start;
        for (int depth = 0; depth < 24; depth++)
        {
            ProcessEntry entry;
            if (!parents.TryGetValue(current, out entry)) break;
            var name = Path.GetFileNameWithoutExtension(entry.Name).ToLowerInvariant();
            if ((provider == "antigravity" && name == "agy") ||
                (provider == "claude" && (name == "claude" || name == "claude-code")) ||
                (provider == "codex" && name == "codex")) return current;
            if (entry.ParentId == current) break;
            current = entry.ParentId;
        }
        return 0;
    }

    public static int Main(string[] args)
    {
        var stdout = GetStdHandle(-11);
        string result = "{}";
        try
        {
            uint pid;
            if (args.Length == 0 || !uint.TryParse(args[0], out pid)) return 2;
            var owner = FindOwner(pid, args.Length > 1 ? args[1] : "direct");
            if (owner == 0) return 0;
            var process = Process.GetProcessById((int)owner);
            var started = process.StartTime.ToUniversalTime().Ticks.ToString();
            FreeConsole();
            if (AttachConsole(owner))
            {
                var console = GetConsoleWindow();
                var window = GetWindow(console, 4); // GW_OWNER: ConPTY's actual hosting window.
                uint terminalPid;
                GetWindowThreadProcessId(window, out terminalPid);
                var terminal = terminalPid > 0 ? Process.GetProcessById((int)terminalPid).ProcessName : "";
                if (terminal.Equals("WindowsTerminal", StringComparison.OrdinalIgnoreCase))
                {
                    var tab = args.Length > 2 && args[2] == "tab" ? SelectedTab(window) : "";
                    result = "{\"ownerPid\":" + owner + ",\"startedAt\":\"" + started +
                        "\",\"window\":" + window.ToInt64() + ",\"console\":" + console.ToInt64() +
                        ",\"visible\":" + (IsWindowVisible(console) ? "true" : "false") +
                        ",\"tab\":\"" + tab + "\"}";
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
