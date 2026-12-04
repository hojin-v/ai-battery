# npm release

The prepared version is **0.2.5**, following the published 0.2.4. Preparing or pushing this release does not publish it to npm.

## Changes in 0.2.5

- Add multi-account management for Gemini (`agy`) via `ai-battery acc` (`list`, `add [--login]`, `use`, `refresh`, `usage`, `move`, `rename [--clear]`, `remove`, plus interactive TUI picker) with AES-256-GCM encrypted local vault snapshots, cross-platform OS keyring integration (Linux `secret-tool`, macOS `security`, Windows Credential Manager), per-account `installation_id` isolation, and per-account canonical quota caches to prevent cross-account or cross-OS cache bleed.
- Add 0-PTY `ai-battery-agy-supervisor` respawn wrapper across POSIX and Windows so switching accounts from CLI (`!ai-battery acc use <account>` inside `agy` or from another terminal) or from the desktop HUD automatically reconnects and resumes the active conversation (`--resume <conversationId>`) while preserving launch flags such as `--dangerously-skip-permissions`.
- Integrate inline account dropdown panels into existing desktop HUDs across Windows/WSL, Linux (GNOME Shell & SNI), and macOS with aligned `5h` / reset / `7d` columns, `alias (email)` display with end-ellipsis, live visual-key invalidation, one-click switching, refresh, and `+ Add account` interactive login terminals.
- Add `ai-battery lang [auto|ko|en]` to manually configure CLI, TUI, and desktop HUD display language via shared `display-config.json`.
- Upgrade `ai-battery config` and `ai-battery acc` interactive pickers to single-write DEC synchronized output (`\x1b[?2026h`…`\x1b[?2026l`) with clean foreground-only blue selection highlighting and white bold headers.
- Eliminate repeated Windows keyring subprocess spawns on the `capture-antigravity` statusline hot path, parse omitted protobuf3 zero-percent quota buckets accurately, and disable ANSI escape sequences on piped `ai-battery acc` output.

## Fixes in 0.2.4

- Separate trailing parenthetical reasoning effort labels (such as `(High)`, `(Medium)`, `(Low)`, `(Minimal)`, `(XHigh)`, `(Extra High)`, `(Max)`, `(Thinking)`, or a tag matching the explicit `effort`) from the model display name in the common statusline header so `agy` renders `Model effort` consistently with Codex and Claude instead of duplicating reasoning as `Model (Effort) effort`, while preserving non-effort parenthetical suffixes such as `(1M context)` and `(Preview)`.

## Fixes in 0.2.3

- Add **Off (`off`)** as the first option in `ai-battery config`'s bar position tab (`표시 안 함 (off)` / `Off`, plus `--position off` on `config` and `setup`) to hide terminal battery status bars across Windows, WSL, Linux, and macOS while keeping the shared first header row (`model · dir · branch · changes · context`) and live HUD quota caching intact.
- Bypass PTY/compositor wrapping for Codex (`ai-battery-run`, `codex-runner.js`), hide Claude/Gemini battery rows while preserving cache capture and headers, suppress/auto-close Windows Terminal shared split bars, and fold tmux battery rows automatically when `barPosition` is set to `off`, without changing `bottom`/`auto` setup defaults or `ai-battery split off` behavior.

## Fixes in 0.2.2

- Add floating vertical rail HUD support (`ai-battery hud rail`) for Linux (GTK3/GJS) and macOS (AppKit) with `--scale`/`--size`, corner-drag and context-menu resizing, `light`/`dark`/`black`/`white` text switching, `--codex-icon white|black`, and rail autostart entries. Fix Linux panel GJS language helper import and GNOME HiDPI/native-theme popup styling, and add top/bottom mockups to `ai-battery config`.
- Bring Windows and WSL HUDs to parity: add `--scale`/`--size`, `--codex-icon white|black`, `--interval`, and `-p`/`--provider` CLI/autostart options, corner-drag and Ctrl+scroll resizing with saved scale persistence across `icon`/`rail`/`stack` layouts, live black/white text and backdrop toggles in a localized EN/KO context menu, light-themed detail popups, and fix the dark percentage background box when using black text with `--backdrop`. Separate `icon`/`rail`/`stack` into `Commands` in Windows/WSL `ai-battery hud --help`.
- Fit Windows rail HUD width tightly to rendered content, preserve split pane focus on shared-bar attach, and use brand icons with transparent backgrounds in preview artwork.

## Fixes in 0.2.1

- Support all four status bar positions (`bottom`, `top`, `left`, `right`) across single-pane and split-screen layouts on Windows PowerShell and WSL without external HUD overlays. Use Windows Terminal native root-split shared bars (`AiBattery.AttachBar`) along the full window edge whenever a split tab has at least one active AI session (`agy`, `codex`, or `claude`), with DPI-aware vertical sizing, axis-aligned vertical rails (`5h`/`7d`), tab-profile theme matching, immediate pre-UIA startup painting, and synchronized pending-attach folding.
- Automatically close the shared bar when all AI sessions in the tab exit (even if split shell panes remain open) or when the split ends back to a single pane, restoring keyboard focus to the active work pane via UIA. Fix semicolon SGR 58 escape codes that caused dim/blink rendering artifacts in Windows Terminal.
- Guard Windows `node-pty` ConPTY `inSocket`/`outSocket` against benign `EPIPE`/`ECONNRESET` shutdown errors so exiting Codex/Claude/Gemini never throws an unhandled socket error, and ensure `ai-battery reset` cleans Windows CLI wrapper PATH entries even when Codex wrapping was skipped.
- Prevent rolling unused 100% quota buckets from overwriting unexpired draining Gemini or Claude 5h quotas across Windows and WSL.
- Automatically attach the native Windows Terminal shared bar when at least two AI panes share a tab. Close it when the split or AI sessions end, preserve idle CLI sessions, and remember manual dismissal. Register one unused F24–F21 shortcut with foreground/tab/modifier guards; preserve JSONC comments and other settings, and restore only owned changes.

- Keep native tmux status contents and append a session-scoped usage row only while Codex, Claude or Gemini runs in its panes. Restore the original row count and format on exit or reset; detect tools behind shell/Python launchers too.
- Share Gemini quota snapshots across Windows and WSL, retain observation time for unchanged payloads and serialize account updates. Select Codex usage by event timestamp across sessions and remove the separate Claude cache path. Use the same canonical readings for all renderers.
- Default desktop HUD polling to two seconds; remove stale weekly/value backfills and rapid retries that cannot request new provider data. Expire failed HUD polls and reset Codex windows to unknown until another real observation arrives.

- Integrate the native Windows Terminal shared-bar worktree: a dedicated full-width bottom pane, hidden profile and command-palette actions. Preserve existing split trees; suppress per-pane usage only while the same tab has a live bar and restore it on closure. Existing splits use the root-container action because wt.exe cannot select a parent container. Keep WSL pane coordination in tmux. Preserve edited fragments and back up the earlier worktree fragment on migration.
- Default Windows Claude to its native two-row statusline without an attached HUD or extra terminal host, and recognize this configuration in diagnostics.
- Restore Gemini settings even when agy omits documented statusline defaults while saving. Preserve actual user changes and their recovery records.
- Keep safe cleanup for artifacts from the withdrawn pane coordinator. Make native Windows tests independent of the user's locale and home directory.

## Changes in 0.2.0

- Add Gemini (agy CLI) quota capture and native statusline output in both inline and alternate-screen modes. Use `gemini` as the primary target name, with `antigravity` and `agy` aliases. Fix Windows command quoting for installation paths containing spaces, Unicode and shell metacharacters.
- Configure every provider with plain `ai-battery setup`, including Codex's built-in first row: model/reasoning, directory, branch, committed changes and remaining context. Individual setup remains available, and previous settings are saved for restore.
- Add the inline `ai-battery config` editor for shared provider visibility and order. Keep keyboard hints on one line and erase reflowed rows correctly after terminal resizing.
- Align HUD columns across providers, preserve official logo colors, and avoid hiding controls or replacing unchanged images during refresh.
- Restrict responsive battery bars to 10, 5 and 4 cells, adding a 5h-only stage before hiding window details.
- Follow the system UI language for neutral locales, including Windows UI language under WSL. Simplify the README and add terminal/HUD previews.

## Fixes in 0.1.29

- Change the GNOME extension UUID to `ai-battery@hnode`. Migrate the owned legacy `ai-battery@hnode.dev` directory and activation settings during HUD startup. Reset handles both identities and preserves unrelated files. GNOME may require a new login to discover the new UUID.

## Fixes in 0.1.28

- Restore the 0.1.24 automatic Codex wrapper default, including after reset. Keep the 0.1.26 non-destructive refresh behavior. Explicit opt-out skips setup without removing existing integrations.
- Diagnose visibility, TUI readiness and current-session attachment separately; report incomplete setup for missing prerequisites. Restore the 0.1.24 PTY EOF exit-status fix.
- See [the published-package regression audit](SETUP-REGRESSION.md). Test upgrades from the last working 0.1.24 and the current 0.1.27.

## Fixes in 0.1.27

- POSIX terminal rows measure Korean/full-width text in screen cells, retain colors while clipping, and clear the old tail without space padding. Repeated refreshes no longer wrap the bottom row and accumulate meter copies in the Codex screen or scrollback. Bounded rows show unavailable providers as `Codex --%` / `Claude --%`; detailed diagnostics retain localized errors.

The active runner keeps its Python code until the next launch. Updating the CLI formatter also mitigates the reported Korean-error overflow in already-running sessions, since each status poll loads the formatter again. Existing Codex processes need not be terminated.

## Fixes in 0.1.26

- `setup` no longer invokes Codex teardown. It refreshes previously selected wrappers in place and preserves PATH blocks, built-in status lines, original-command backups and compatibility paths cached by existing shells. Wrapper replacement is atomic so an already-open script keeps its original bytes. Integration removal is explicit through `reset`.
- POSIX setup persists the shell PATH block even when the current process already has the shim on PATH. A session-only environment no longer makes setup report success while fresh shells lose the integration.
- A fresh install still leaves Codex independent until `--wrap-codex` or `--configure-codex-statusline` is requested. Setup explains how to enable terminal display instead of implying that standalone configuration creates a terminal row.
- Previously selected tmux integration is refreshed by default setup, including after npm updates. Fully removed managed blocks can be installed again without discarding current user configuration. Partial/edited blocks and retargeted symlinks remain protected. tmux commands use the stable bin entrypoint and quote paths for the config parser.
- Setup inside tmux applies owned status options to the running server without sourcing unrelated user configuration. Setup outside tmux reports `configured` and `Start: tmux`; doctor distinguishes configuration from being inside a tmux session.
- The GNOME HUD popup removes both the content border and box-pointer border. Korean and English main/setup examples use `ai-battery setup tmux`.

## Validation and package preparation

```text
npm run check
npm run smoke:linux
mkdir -p .cache/releases/0.2.5
npm pack --dry-run --json
npm pack --pack-destination .cache/releases/0.2.5 --json
```

The regression suite includes real PTYs: an already-running wrapped Codex remains interactive during setup, the same Bash command cache launches it again, a fresh shell displays the usage row, and an attached tmux client displays the bar after live setup. An open wrapper reader retains its old bytes, compatibility command paths and recovery backups survive, and user Codex/shell/tmux settings are compared exactly.

POSIX screen regressions replay actual output into a terminal emulator and inspect the rendered rows, cursor and scrollback. They cover repeated Korean error rows, narrow widths, wide/combining characters, control sequences, shorter replacement text, resize and keyboard input through a live PTY.

Install the published 0.2.4 into an isolated npm prefix, open the PTY fixture, upgrade that prefix to the exact 0.2.5 tarball, and run default setup while the original terminal remains open. Codex's managed first-row fields should update while unrelated settings, the original recovery snapshot, shell integration and running sessions remain intact. The same fixture can cover legacy 0.1.24 and 0.1.27 upgrades. Save the lifecycle report, package manifest, SHA256 checksum, installed-package smoke report and publish dry-run under `.cache/releases/0.2.5/`.

The Linux GUI smoke test opens the actual popup in an isolated GNOME 50.1 Wayland session, verifies zero border width for the content and box pointer, and saves a screenshot. It also checks shared macOS SVG size, provider visibility, extension fallback/reconnect and shutdown. Native Windows/macOS runtime tests require their respective environments; platform-neutral regressions still run here.

On Windows or WSL with Windows Node installed, `npm run check` also installs the source into a native Windows fixture path containing spaces, Unicode and shell metacharacters. It upgrades the old Gemini hook, runs the generated command through `cmd /c` with JSON stdin, and verifies header, usage, privacy, rendering preferences and reset. The optional agy/ConPTY check in `scripts/helpers/windows-statusline.mjs` verifies the actual inline and alternate-screen TUIs without sending a model prompt.

Inspect the tarball for runtime modules, stable bin entrypoints and required platform files. Exclude tests, logs, credentials, node_modules and `.cache`. Publish the exact tested tarball.

## Publish manually

```text
npm whoami
npm publish .cache/releases/0.2.5/ai-battery-0.2.5.tgz --access public --tag latest
npm view ai-battery version dist-tags --json
```

Authenticate with `npm login` if required, and complete npm 2FA when requested. If 0.2.5 is already published, increment the version and repeat verification. Tag the tested commit `v0.2.5` after publication.

## Update and enable terminal display

```text
npm install -g ai-battery@0.2.5
ai-battery setup
ai-battery setup tmux
tmux
```

Plain setup enables the Codex usage row outside tmux. Run the printed source command in existing shells. New shells load it automatically. Subsequent setup calls preserve that choice. Re-running setup does not require closing running Codex sessions.

GNOME caches loaded extension JavaScript. After its display code changes, sign out and back in when convenient, then start the HUD again. The terminal integration does not require a desktop restart.

Restore integrations before explicitly removing the npm package:

```text
ai-battery reset && npm uninstall -g ai-battery
```

Reset preserves edited/unrecognized files, incomplete recovery records and unrelated provider settings. It never invokes npm uninstall itself. Only explicit reset removes integrations; existing Bash terminals may then need `hash -r` (zsh: `rehash`).
