# AI Battery

**Codex · Claude · Gemini status and remaining usage at a glance, in your terminal and on your desktop.**

Displays model, reasoning effort, working directory, branch, and remaining context in the same order, alongside a battery row with 5h remaining usage, reset time, and 7d remaining usage.

![npm](https://img.shields.io/npm/v/ai-battery)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-blue)
![License](https://img.shields.io/badge/license-MIT-green)

[Install & Start](#install-and-start) · [Terminal Display](#terminal-display) · [UI by OS](#ui-by-os) · [HUD](#hud) · [Display Settings](#display-settings) · [Restore Settings](#restore-settings)

[한국어](../../../README.md) · [English](../en/) · [日本語](../ja/) · [Español](../es/)

## Install and Start

Requires Node.js 18 or newer. On macOS, Linux, and WSL, Python 3 is also required for Codex terminal integration.

```bash
npm install -g ai-battery
ai-battery setup
```

Then run your existing commands as usual in a new terminal. To apply to the current shell immediately, run the `source` command printed by `setup`.

```bash
codex
claude
agy
```

`ai-battery setup` configures all three tools: Codex's first row and battery row, plus the Claude and Gemini statusline hooks. To configure individual tools, use the commands below. To also show usage on your desktop, run `ai-battery hud`.

| Display Name | Command | Individual Setup |
| --- | --- | --- |
| Codex | `codex` | `ai-battery setup codex` |
| Claude | `claude` | `ai-battery setup claude` |
| Gemini | `agy` | `ai-battery setup gemini` |

`gemini` is the primary target name; `antigravity` and `agy` are also accepted as aliases.

## Terminal Display

Each tool's first row follows the order **model · reasoning effort → current directory → branch → committed changes → remaining context**. Below it, the usage row shows all three tools together.

<img src="../../terminal-preview.svg" alt="Example of shared model, reasoning, directory, branch, changes, and context header row with battery usage row for Codex, Claude, and Gemini" width="1100">

| Display | Meaning |
| --- | --- |
| `high` | Reasoning effort level |
| `main · +12 -3` | Current branch and committed diff against the default branch |
| `83% context left` | Remaining context window for the current conversation |
| Battery · `71%` | Remaining 5h usage limit |
| `5h 18:34` | Reset time for the 5h limit |
| `7d 82%` | Remaining weekly usage limit |

Only fields provided by each tool are shown. The battery changes between green, orange, and red based on remaining usage; the active tool is highlighted brightly while others appear dimmed. When Gemini has no 5h bucket, weekly remaining usage is shown instead.

As the window narrows, the bar shrinks in order: **10 cells · full details → 5 cells · full details → 5 cells · 5h reset time → 10 cells · percentage only → 5 cells · percentage only → 4 cells · percentage only**. Each cell represents 10%, 20%, or 25% respectively, while the numeric percentage always stays visible.

Codex uses its built-in statusline for the first row, while Claude and Gemini use hooks. Running `setup` configures the shared first row automatically and backs up previous settings so `reset` can restore them. Claude on Windows also displays both rows inside the terminal by default.

Gemini (`agy`) renders both the first row and usage row through its own statusline in both default inline mode and `/config` fullscreen mode. `setup gemini` preserves your rendering mode and does not add a docked terminal HUD. [agy Rendering Mode](https://antigravity.google/docs/settings?tab=cli)

### Status Bar Position · Split-Pane Shared Bar

The terminal status bar supports all four edges: **`bottom` · `top`** (horizontal single row) and **`left` · `right`** (vertical battery rail), plus **`off`** (hide terminal battery bar).

<img src="../../terminal-vertical-preview.svg" alt="Vertical TUI status bar (left/right) and Windows Terminal split-pane full-window shared bar preview" width="1100">

In Windows Terminal, after running `ai-battery setup` on Windows or WSL, **whenever any AI (`codex`, `claude`, `agy`) is running in a split tab, a unified bar automatically attaches along the full window edge**. Even if the other split pane is a plain shell or mixes Windows and WSL, it integrates cleanly across the entire window; when all running AI sessions exit or the split closes back to a single pane, the shared bar closes automatically and restores keyboard focus and per-pane display.

```bash
ai-battery config --position right  # Bar position: off / bottom / top / left / right
ai-battery split                    # Check split-pane shared bar status
ai-battery split top                # Override shared bar position only
ai-battery split manual             # Disable auto-attach (manual toggle)
ai-battery split off                # Disable shared bar (per-pane display)
```

Position changes apply to new AI sessions (an active shared bar automatically reopens at the new edge). The tmux shared row on Linux, macOS, and WSL supports top and bottom placement.

## UI by OS

| Platform | In Terminal | Desktop HUD |
| --- | --- | --- |
| Windows | 4-edge status bar (horizontal & vertical rail) · Windows Terminal split shared bar | Transparent **icon HUD** (default) · vertical **rail** · detailed **stack** · taskbar **tray** |
| WSL | 4-edge status bar (horizontal & vertical rail) · Windows Terminal shared bar · tmux shared row | Same Windows desktop icon / rail / stack HUD |
| Linux | 4-edge status bar · tmux shared row | GNOME top panel & detail menu (StatusNotifier on other desktops) · floating **rail** |
| macOS | 4-edge status bar · tmux shared row | Menu bar logo, short battery & percentage with click-to-open detail menu · floating **rail** |

## HUD

```bash
ai-battery hud
```

<img src="../../hud-preview.svg" alt="macOS and Linux panel with detail menu, plus Windows and WSL icon, stack, and rail HUD modes" width="1100">

macOS and Linux show Codex, Claude, and Gemini logos and remaining usage in the system panel with a click-to-open detail menu, plus a floating vertical **rail** mode (`ai-battery hud rail`). Windows and WSL support the default **icon HUD** (logo, battery, percentage), vertical **rail**, detailed **stack**, and taskbar **tray** modes, remembering dragged positions and resize scale.

Preview illustrations are examples; fonts and layout may vary by terminal and desktop environment.

| Task | Command |
| --- | --- |
| Start · status · stop HUD | `ai-battery hud` · `ai-battery hud status` · `ai-battery hud stop` |
| HUD layout modes | `ai-battery hud icon` · `ai-battery hud rail` · `ai-battery hud stack` |
| Windows tray mode | `ai-battery hud -Mode tray` |
| Start automatically at login | `ai-battery hud autostart on` · `ai-battery hud autostart off` |
| Light / dark text & scale | `ai-battery hud light` · `ai-battery hud dark` · `--scale 1.25` |

On Linux, if panel dependencies are missing, install them with `sudo apt install gjs gir1.2-dbusmenu-glib-0.4`. After installing the GNOME extension for the first time, logging out and back in may be required.

## Display Settings

Applies the **same tool order and visibility** to TUI, tmux, and HUD. Default order is Codex → Claude → Gemini.

```bash
ai-battery config
```

Opens an inline settings editor in the terminal. Use **↑↓ select · ←→ reorder · Space show/hide · Tab switch to bar position · Enter save · Esc cancel**. Only checked tools are displayed, and changes update the preview immediately. Pressing Enter saves and applies to both TUI and HUD.

To use a shared row across split panes on Linux, macOS, or WSL, configure tmux. Each pane keeps its first header row (model, reasoning effort, etc.). Windows Terminal native splits automatically show the full-window shared bar whenever at least one AI is running.

tmux preserves your existing status line and **only adds a second row for the battery while an AI is running in that session**. Once all AI tools exit, the extra row collapses automatically. AI sessions in other tmux sessions or terminals do not trigger it.

```bash
ai-battery setup tmux
ai-battery setup claude gemini
tmux
```

You can also hide the terminal battery status bar and use the desktop HUD alone. Select `Off` in `ai-battery config` under Bar position, or run:

```bash
ai-battery config --position off
ai-battery hud
```

| Task | Command |
| --- | --- |
| Watch usage continuously in terminal | `ai-battery --watch 2` |
| Watch a specific tool only | `ai-battery --watch --provider gemini` |
| JSON output | `ai-battery --json` |
| Diagnose installation & integrations | `ai-battery doctor` |
| Help & detailed options | `ai-battery -h` · `ai-battery setup --help` · `ai-battery hud --help` |

CLI output supports Korean and English, following your system display language. Override it explicitly with `LANGUAGE=ko ai-battery -h` or `LANGUAGE=en ai-battery -h`.

## Update

```bash
npm install -g ai-battery@latest
ai-battery setup
```

Changes take effect in new sessions. Restart any running HUD as well. If login autostart is enabled, run `ai-battery hud autostart on` to refresh the registered path.

## Restore Settings

```bash
ai-battery reset
```

Restores integrations added by AI Battery and cleans up its dedicated cache. To reset only specific integrations, pass targets such as `reset claude`, `reset gemini`, `reset codex`, `reset hud`, `reset tmux`, or `reset split`. User-modified settings and unrelated files are preserved.

To uninstall the package as well, run this after restoring settings:

```bash
npm uninstall -g ai-battery
```

All TUIs and HUDs read from the same latest received usage snapshot, and Windows and WSL share usage data automatically. The HUD refreshes every 2 seconds by default. Codex uses log usage event timestamps, while Claude and Gemini use received hook payloads. Before the first reading or after a reset without fresh data, `--%` is shown. Updates may lag behind official usage pages until the tool emits new data.

[Detailed Reference](../../REFERENCE.md) · [Release & Verification](../../RELEASING.md) · [Report Issues](https://github.com/hojin-v/ai-battery/issues)
