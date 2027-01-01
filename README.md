# Digterm

**A Linux terminal built for large command output: searchable logs, automatic output folding, compression and command history.**

Digterm is a normal terminal (your own shell; `vim`, `ssh` and `htop` all work) that keeps everything a command prints.
Long builds, test runs and logs stop scrolling away: every command becomes an entry you can reopen, search, fold and compare.

```
15,009 lines · 12 after collapsing          <- the viewer, with repeated lines folded (the saved output is untouched)
item ⟨1…5000, +1⟩ ×5,000
user ⟨alice ×50, bob ×50⟩ failed to log in ×100
```

- **Search huge logs.** Every byte is saved to disk, and the viewer opens outputs of millions of lines because only the
  visible lines are loaded. → [Searching](docs/features/terminal-search.md)
- **Fold repeated lines.** Thousands of identical or near-identical lines become one row with a count. Folding only
  changes what you see. → [Output folding](docs/features/output-folding.md)
- **Jump to the errors.** F8 goes to the next error line, or show only errors and warnings. → [Error navigation](docs/features/error-navigation.md)
- **Compare two runs.** Pick two commands and see what changed, ignoring timestamps and ids. → [Output comparison](docs/features/output-comparison.md)
- **Keep a history.** Browse, copy and clean up the output of earlier sessions. → [Command history](docs/features/command-history.md)
- **Save space.** Old sessions can be gzipped, and the viewer has a compact display. → [Compression](docs/features/log-compression.md)

**Quick start:** install a package from [Releases](https://github.com/somore100/DigTerm/releases), run any command, and press
**Analyze** next to it in the Commands panel. Or open a file or a pipe directly:

```bash
digterm build.log
some-command 2>&1 | digterm -
```

> **Status:** early development (0.8, a pre-release).
> Linux is the primary platform. Windows and macOS builds are produced by CI but are largely untried
> (see [Platform support](#platform-support)). Not yet code-signed.
> What is stable, experimental and planned is listed under [Project status](#project-status).

Documentation: [features](docs/features/) · [keyboard shortcuts](docs/keyboard-shortcuts.md) · [screenshots still to capture](docs/SCREENSHOTS.md)

## Why Digterm?

- **Nothing is lost.** Every byte a command prints is saved to disk, so a long build or a noisy log never scrolls out of
  reach, and any command's output can be reopened later.
- **Built to be understood, not just displayed.** Search, jump to a line, fold the thousands of repeated lines, and see
  which messages are the same kind (`item ⟨1…5000⟩`, `user ⟨alice ×50, bob ×50⟩ failed to log in`) instead of
  scrolling through them.
- **Never rewrites your output.** Folding, wrapping and highlighting only change what you see. Copy gives you the
  original text, or the folded version if you ask for it, and the saved output stays untouched.
- **Still a normal terminal.** Your shell, your tools, `vim` and `ssh` all work. The extra features appear only when you
  ask for them (Analyze, Patterns, Find), so nothing gets in the way.
- **Works with logs from anywhere.** Paste a log copied from another terminal, or drop a log file onto the window.
- **Private by default.** No account and no telemetry. Your output stays on your computer. Digterm only touches the network when you ask it to: Send in *Leave feedback…* (HTTPS to the relay in `feedback.json`), opening a link, or running the *network* preset (3 pings to 1.1.1.1).
- **Open source.** MIT licensed, and built on open components.

## Features

**Terminal**
- Real shell sessions with full terminal support (powered by xterm.js).
- Tabs and tiled split panes, with a tab overview grid (like *Show Open Tabs* in Fedora's terminal). Double-click a tab
  to rename it (or right-click → *Rename tab*); an empty name goes back to the folder name.
- Reopens your tabs, splits and working directories on start (can be turned off). A terminal that cannot start stays, with a Retry button, and the previous saved layout is kept as a backup.
- Light, dark or follow-system theme, zoom, find in terminal, fullscreen.
- Every shortcut can be rebound (Ctrl+Shift+?).
- Drag tabs to reorder them. Closing a tab while a command runs asks first, and can keep it running in the background.
- `color` and `prompt` as in Windows cmd (bash, zsh).
- **Your own commands** (bash, zsh): in the command dictionary, define what a word the shell does not know should run.

**Per-command output blocks**
- Each command you run becomes a numbered entry in the Commands panel (1., 2., 3. …) showing the command, its line
  count, how long it took and its exit code.
- **Copy** takes the output only, or the command and its output (choose with the ▾ button).
- **Analyze** opens that command's output in the viewer.
- **Split by entry** (checkbox above the list, default set in Preferences): when off, Analyze and Copy work on the
  whole run, so several pasted commands come out together. In the whole-run viewer, **Hide commands** leaves out the
  prompts and typed commands and shows only the output.
- The list can show the newest command at the top or at the bottom (Preferences). At the bottom it follows new commands.
- **History of earlier sessions** (menu): browse the saved output of earlier sessions, open any command in the viewer,
  or clear the history. Sort by date or size, filter by time range (past hour, week, year…), tick several sessions to
  copy their command lists or delete them. Automatic cleanup (Preferences, off by default): delete output older than
  N minutes/hours/days/months/years, and/or keep it under a size limit (delete the oldest until it fits, or all closed
  output). Old output can instead be **compressed** (gzip, usually about 10 times smaller) by the same kind of rules; it stays
  in the history and is unpacked when you open it. Open terminals are never touched. Commands show the time they started.

**Workflow helpers** (all optional; the ones that change behaviour are off by default)
- **Search in dialogs**: Preferences, Keyboard shortcuts and Presets have a search box (Ctrl+F).
- **Temporary until kept** (Preferences, off by default): new tabs start temporary (marked `◌`). **Keep** on the tab
  saves its output to History, including what already ran. Closing an unkept tab, or a crash, loses that output, and
  History and the MCP server do not see it before it is kept. (*Menu → New temporary tab* gives one such tab without
  the option.)
- **No pager** (Preferences, off by default): `git log`, `journalctl`, `systemctl status`, `man` and similar print
  everything at once instead of opening `less` (the `lines 1-37` screen you leave with `q`). It sets `PAGER`,
  `GIT_PAGER` and `SYSTEMD_PAGER` to `cat` in terminals opened from then on. `sudo` normally drops these, so use
  `sudo journalctl --no-pager`; a shell start-up file that sets its own pager also wins.
- **Autocorrect** (Preferences, off by default): after "command not found", offer a fix for typos (`gti` → `git`) or
  a translation (`cls` → `clear`, `ls` → `dir` on Windows); in aggressive mode it runs harmless fixes by itself.
- **Run commands one by one** (menu): paste several commands; each is sent only after the previous one has finished,
  as its own block. Optional start delay (now, in N minutes, at HH:MM) and stop-on-error.
- **Colour buttons** (menu → Show colour buttons, off by default): a strip on the left with a coloured dot per saved
  recipe (name, colour, folder, commands, and whether it runs in a new tab, a new pane or the current terminal).
  Click to run; a pulsing ring means it is running and clicking again shows it. Right-click: edit, stop, delete.
  16 colours. A button can also only *type* its text so you press Enter yourself (the default). **Input boxes**: write
  `{?what changed}` in a command, for example `git commit -m "{?what changed}"`; clicking the button shows the command with
  an underlined box in that place (the gray text goes away as you type, Tab moves to the next box). What you write is passed
  as plain text, so quotes and `$` cannot run anything.
- **Plain menu** (menu → Window, or Preferences; off by default): the menu lists every item at once instead of folding sections.
- **Simple mode** (menu → Window, or Preferences; asked once on first launch): hides the colour buttons, queue buttons,
  multi-select and the automation menu items. Shortcuts keep working.
- **Compare two commands**: tick exactly two commands in the Commands list and press Compare. They open side by side
  with changed, added and removed lines marked; dates, times and ids are ignored (options to also ignore all numbers,
  show only differences, and jump to the next difference). Up to 8 MB per command.
- **Add to queue** (Ctrl+Shift+E, or *+ Queue* in the Commands panel): commands that run in this terminal after the current one
  finishes. Nothing is typed into a program that is running.
- **Temporary tab** and **isolated window** (menu, or `digterm --isolated`): nothing is saved. See [Command history](docs/features/command-history.md).
- **Self-test** (menu → Help → Run self-test): tests the installed app itself, on your hardware: a Rust self-check of the compiled
  backend, a real shell (command text, exit codes, large output, the viewer's backend), every dialog, the viewer's folding and
  search, the command dictionary (each row that is safe is run in a throw-away folder that is deleted afterwards; shutdown, format and
  the like are never run), on Windows with PowerShell also the `cmd` commands of the dictionary through `cmd /c` (ones that need administrator
  rights, the network or change something are skipped, with the reason), and a stress part (four terminals at once, many panes, menus). *Copy report* gives text to paste into a bug report.
  It cannot run `cargo test`: an installed app has no source or compiler.
- **Linux / Windows commands** (menu): searchable reference table, including Digterm's own `folder` command. **Always on top** and the copy/paste key style are
  in Preferences.

**Files, folders and links in the output**
- **Ctrl+click** a folder name (for example in `ls` output) to `cd` into it, a text file to open it in the viewer, any
  other file in its default application, and a `http(s)` or `localhost:port` link in the browser.
- **Right-click** the same names (or select one first) for all choices: open folder here, open in file manager, open in
  the viewer, show in the terminal (`cat`), open with the default app, show in file manager, open in browser, copy path.
- Can be switched off in Preferences. Names are looked up in the folder the command that printed them ran in (Linux), otherwise in the terminal's current folder.

**From the command line**
- `digterm file.log` opens a text file in the viewer.
- `some-command 2>&1 | digterm -` sends any command's output into the viewer. The window opens when the command has
  finished. Up to 1 GiB is kept.

**Output viewer**
- Opens outputs of millions of lines instantly: only the visible lines are ever loaded.
- Search, go to line, keyboard caret (arrows, Shift+arrows, Home/End) and exact text selection and copy.
- Highlighting of words such as `error`, `crash` or `warning`, with your own word lists. Purely visual.
- **Folding** repeated lines, view only (the original is never changed):
  - exact repeats: `line text ×4,213`
  - repeats with number patterns: `item ⟨1…5000, +1⟩ ×5,000`
  - repeats with word/field patterns: `user ⟨alice ×50, bob ×50⟩ failed to log in ×100`
  - repeated multi-line blocks (the same stack trace or record over and over), exact or ignoring numbers:
    `⟲ 3-line block × 40: first line …`
  - always shows both counts, for example `15,009 lines · 12 after collapsing`
- **Compact view** (the **Compact…** button, off by default): squeeze runs of spaces, shorten very long words such as
  hashes and ids, and replace folders that start many paths with a short tag (`⟨1⟩ = /home/me/project`, shown in the
  panel). **Best compression** measures every folding mode and all compact options and applies what saves the most.
  View only; while it is on, copying gives the compact text and long lines are not wrapped.
- **Errors:** jump to the next or previous error line with the ▲ ▼ buttons or F8 / Shift+F8, or show only error lines, or
  only warning and error lines (everything else collapses into `⋯ N lines hidden` rows). Uses the same word lists as the
  highlighting.
- Zoom with Ctrl +/−/0 or Ctrl+wheel.
- **Follow** a running command: its row in the Commands list has a Follow button that opens the output so far in the
  viewer and keeps it growing (with a Follow box that scrolls to the newest line). At the end the view is set to the
  command's exact output and folding becomes available.
- **Hide** (right-click a selection in the terminal or the viewer): draws the selected text as black blocks, for screen
  sharing and screenshots. Show it again from the right-click menu (in the viewer also the Show hidden button). View
  only: the saved output is unchanged and copying from the terminal or viewer gives `█` for hidden text, but the
  Commands list's Copy and Analyze read the saved output, and in the viewer the Patterns panel, search and fold
  summaries still read the original text.
- **Edit** (off by default): text files opened in the viewer (Ctrl+click, drop, `digterm file`) can be edited up to 5 MB
  with an Edit checkbox, saved only when you press Save (or Ctrl+S). It refuses to save if the file changed on disk
  meanwhile, keeps Windows line endings, and `.log` files stay read-only.
- **Leave feedback…** (main menu): bug report, suggestion or question, with an optional list of your computer
  specifications that you can preview before anything leaves the app. **Send** posts the report over HTTPS to a small
  relay (`docs/feedback-relay.gs`, a Google Apps Script that forwards it to the support inbox); the relay address lives
  in `feedback.json`, and no email password is stored in the app. Open in email app, Open in Gmail and Copy report
  are the fallbacks.

**Masking on copy** (on by default): Copy replaces passwords, tokens, keys, IP addresses, email addresses and MAC addresses
with labels such as `<secret>` or `<ip-1>`, and a note says what was hidden, with a **Copy original** button. User names in
paths can be hidden too (viewer → mask options). Turn it off in Preferences → Privacy. It recognises common patterns only,
so check sensitive text before you paste it somewhere. Pasting back into a terminal needs the original.

**Privacy:** your output stays on your machine and nothing is uploaded automatically. The only network use is what you trigger yourself (feedback Send, opening a link, the network preset). Saved output is not encrypted and can contain secrets: see [Command history](docs/features/command-history.md#privacy).

## AI access (read-only MCP server)

Digterm ships a small [MCP](https://modelcontextprotocol.io) server so an AI assistant can look at what you ran. It is
**read-only**: it lists, reads and searches the saved output in Digterm's data folder. It cannot run a command, write a
file or use the network. Requires Node 18+.

```bash
node scripts/mcp/digterm-mcp.mjs
```

Add it to your client, for example Claude Code: `claude mcp add digterm -- node /path/to/DigTerm/scripts/mcp/digterm-mcp.mjs`.
Tools: `list_runs`, `list_commands`, `read_output`, `search`. Things to know:

- Saved output can contain secrets. The server hides common ones (private keys, tokens, cookies, `password=...`, `--password x`, `curl -u`) but this is
  best effort. Set `DIGTERM_MCP_REDACT=0` to turn it off, `DIGTERM_DATA=<folder>` to point at another data folder.
- Output is wrapped with a note that it is data, but a model can still be fooled by text inside it. Only connect
  assistants you trust with what is in your history.

## Keyboard shortcuts

The most used ones (the full list, the viewer keys and how to rebind them are in [docs/keyboard-shortcuts.md](docs/keyboard-shortcuts.md)):

| Action | Default |
|---|---|
| New tab / split pane / close pane | Ctrl+Shift+T / Ctrl+Shift+D / Ctrl+Shift+W |
| Previous / next tab, go to tab 1–9 | Ctrl+PageUp / Ctrl+PageDown, Alt+1 … Alt+9 |
| Find in terminal | Ctrl+Shift+F |
| Copy / paste | Ctrl+Shift+C / Ctrl+Shift+V (plain Ctrl+C still interrupts; a Windows style is in Preferences) |
| Show or hide the command list | Ctrl+Shift+B |
| Add commands to the queue | Ctrl+Shift+E |
| Zoom in / out / reset | Ctrl+= / Ctrl+- / Ctrl+0 |
| Next / previous error in the viewer | F8 / Shift+F8 |
| Keyboard shortcuts (rebind them here) | Ctrl+? |

Plain Ctrl+F is deliberately not the search key: in a terminal it belongs to the program you run (bash, vim, less, tmux).

## How it works

1. The app starts your `$SHELL` on a pseudo-terminal and streams everything it prints into the window.
2. Every byte is also appended, unchanged, to a *run file* on disk.
3. A small shell-integration script (loaded automatically for bash and zsh, no config changes needed) makes the shell
   print invisible markers around each command. The backend uses them to record where each command's output starts
   and ends in the run file, and how many lines it has.
4. The viewer builds a line index over that byte range and reads only the lines on screen. Folding and highlighting are
   computed on top of it and never modify the saved output.

Run files are stored in the app data folder (on Linux, `~/.local/share/dev.digterm.terminal/runs/`).

## Install

Pre-built packages are published on the [Releases](https://github.com/somore100/DigTerm/releases) page when a version
is tagged:

| Platform | Packages |
|---|---|
| Linux (x86-64, arm64 experimental) | `.rpm` (Fedora, openSUSE), `.deb` (Debian, Ubuntu), `.AppImage` (any distribution) |
| Windows (x86-64, arm64 experimental) | `.exe` installer, `.msi` |
| macOS (Apple silicon and Intel) | `.dmg` |

The builds are not code-signed yet, so Windows SmartScreen and macOS Gatekeeper will warn before the first start.

## Build from source

Get the source first (`git clone https://github.com/somore100/DigTerm.git`, or *Code → Download ZIP* on GitHub).

### Linux

System packages on Fedora:

```bash
sudo dnf install -y gcc gcc-c++ make pkgconf-pkg-config webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel libxdo-devel file
```

On Debian or Ubuntu use the equivalent `-dev` packages from the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#linux).

Rust and Node are installed into `./.toolchain` and never touch your home directory:

```bash
scripts/setup-toolchain.sh
source scripts/env.sh
npm ci
npm run tauri dev                              # run with live reload
npm run tauri build -- --bundles rpm,deb       # build Linux packages (in src-tauri/target/release/bundle/)
```

### Windows

Double-click `scripts\setup-windows.bat`, or run it from a terminal in the project folder:

```bat
scripts\setup-windows.bat
```

It uses `winget` to install what is missing (Node, Rust, the Microsoft C++ Build Tools; these go system-wide), asks you to
accept their terms, then builds and runs the app. The first build takes a while. Add `test` to run the Rust tests, `build`
to make an installer, or `setup` to install only. WebView2 is needed too; current Windows 10 and 11 already have it.

### macOS

```bash
bash scripts/setup-mac.sh
```

It asks for Apple's command line tools if they are missing, puts Rust and Node into `./.toolchain`, then builds and runs
the app. It takes the same `test`, `build` (a `.dmg`) and `setup` words.

The Windows and macOS scripts are new and have not been tried on those systems yet.

## Platform support

| Platform | State |
|---|---|
| Linux | Primary target. Full feature set, tested on Fedora and Pop!_OS. |
| Windows | Builds. Starts PowerShell (7 if installed) with command blocks (written without being tried on Windows; Preferences can switch to `cmd.exe`, which has no command list). `color`, `prompt`, your own commands and folder restore are not implemented. |
| macOS | Builds. Command blocks work with zsh; folder restore not implemented. Untried. |

## Roadmap

Roughly in the order I plan to do them. Nothing here is promised, and the order may change.

**Done in 0.8**
- Temporary-until-kept tabs (a **Keep** button saves one), and a **No pager** option; both off by default.
- Search (Ctrl+F) in Preferences, Keyboard shortcuts and Presets; the active tab scrolls into view.
- A **screen cleared** line in the Commands list after `clear`.
- An optional plain menu with no folding sections, and *Show colour buttons* near the top of the menu.
- Security fixes: pasted text can no longer run by itself; Windows PowerShell paths are quoted safely; the MCP server
  hides secrets before searching or paging; printed text can no longer fake commands in History; clicks no longer type
  into a running program.
- The bottom line of a terminal is no longer cut off.

**Done in 0.7**
- Drag a tab sideways to reorder the tabs; it follows the pointer and the others slide aside.
- `color` and `prompt` as in Windows cmd (bash, zsh): `color 0a`, `prompt "hacker : XD"`.
- Your own commands (bash, zsh): in the command dictionary, say that `main.py` means `python3 main.py`, or that `*.py` or a starter word like `py` stands for a longer command.
- Closing a tab or terminal while a command runs asks first: stop it, or keep it running in the background (⏳ button in the tab bar; it says when it finishes). Preferences can turn the question off.
- History shows when each command started (for sessions recorded from now on).
- Output triggers can also mark the command in the Commands list and offer one of your colour buttons (asks before it runs anything).
- Stronger secret hiding in copies and in the MCP server (more token types, cookies, `--password x`, `curl -u`, URLs with `key=`).
- The viewer's line index uses half the memory (4 bytes a line instead of 8).
- Windows: PowerShell starts with command blocks (not yet tried on Windows).
- An in-app self-test (Menu → Help), and more in the command dictionary: loops and 80 more Windows `cmd` commands.
- The queue box no longer covers output; terminal text no longer stays highlighted after a stray selection.
- Setup scripts for Windows and macOS, and a Windows test build that can be run by hand on GitHub.

**Done in 0.6**
- The shell reports each command's text itself (`133;E`), so the Commands list shows names reliably; Copy works on very large output;
  Simple mode (fewer buttons), asked once on first launch; a bar when older lines were dropped from the terminal, with *Open full output*;
  right-click Paste works (read by the backend); colour buttons with 16 colours and input boxes (`{?hint}`); the scrollbar sits at the pane edge;
  a whole-second timer and tidier layout for background tasks; fixes for silent failures and screen-reader labels; stronger secret masking.

**Done in 0.5**
- Isolated windows (`digterm --isolated`) and temporary tabs that save nothing; add to queue (Ctrl+Shift+E, *+ Queue*, *+Q* on a pane);
  background tasks (commands over 10 s) with memory use, Stop and Force kill (Linux); a notice with the last output when a shell ends
  unexpectedly, marked in History; a crash log (About, then Show last errors); the viewer's line index is built in pieces and each viewer has its own;
  foldable minute groups; About with component versions; Ctrl+click on a package name types its install command (never runs it);
  listing the contents of archives; the `folder` command and folder mode; Run for scripts and selected text (explicit clicks only);
  colour buttons that only type their text; menu sections; Select all and Clear cache in History; argument translation between
  Linux and Windows commands; stronger secret hiding in the MCP server; docs and feature pages.

**Done in 0.4**
- History: compact grouping, Hide empty, counters, and automatic removal of sessions that never ran a command; Windows, macOS and Linux installers from CI.

**Done in 0.3**
- Edit small text files; Hide (blackout) selected text; always on top and copy/paste key style; Linux / Windows command
  dictionary; autocorrect for commands that are not found (passive, prefill, aggressive); History sorting, date
  ranges, selection and automatic cleanup by age or size; run commands one by one; colour buttons for saved recipes;
  move or combine terminals between tabs; a content security policy and safer opening of files from the output.

**Done in 0.2**
- Command text, duration and numbering in the Commands list; history of earlier sessions and cleanup of old saved
  output; jumping between errors and a severity filter; Ctrl+click and right-click on folders, files and links;
  whole-run analysis and copy; masking on copy; `digterm file` / `cmd | digterm -`; multi-line block folding; compact
  view with best compression; running commands (with live Follow) and each command's folder; Leave feedback; Rust unit tests in CI.

**Next**
- Export or copy a viewer selection with sensitive details (usernames, IP addresses, paths) masked.
- Step through a pattern's lines with ▲ ▼ buttons, and group by words and ids as well as numbers.

**Then**
- Ctrl+click on `file:line` in the output to open it at that line.
- Diagnostic command presets: seven read-only checks are in the menu ("Presets"). Still to come: editing them, and checks that need elevated privileges (with a clear explanation first).
- New Window.

**Platforms**
- Trying PowerShell on real Windows; cmd and fish integration; remembering folders on Windows and macOS.
- Code signing and automatic updates.

**Maybe**
- Optional local AI assistance (never sends logs anywhere without an explicit choice).
- Skipping full-screen programs such as `vim` in the command list.

## Project status

| | |
|---|---|
| **Stable (works on Linux, tested on Fedora and Pop!_OS)** | tabs and panes, command blocks and the Commands panel, the viewer (search, folding, errors, compare, compact view), History, cleanup and compression, Ctrl+click and right-click on files and links, `digterm file` / `cmd \| digterm -` |
| **Experimental** | Windows and macOS builds and setup scripts (untried), PowerShell integration, the Linux arm64 and Windows arm64 builds, running shells in their own systemd scope (Preferences, off by default; untested on real systems), Stop / Force kill for background tasks (Linux only), autocorrect, the colour buttons, output triggers |
| **Planned** | see the [Roadmap](#roadmap) |

Known limits: the viewer's line index takes 4 bytes per line in memory (8 for ranges over 4 GB; the index is
built in pieces, so the output itself is not loaded), a single line longer than 8 MB is cut when shown, Copy refuses a command's output over 64 MB (copy a selection in the viewer instead), and the
command text in the list comes from the shell itself (bash and zsh); where the shell cannot report it (other shells, or
several commands pasted together) it is read back from the terminal's echo and can look odd after line editing. Windows and
macOS are largely untested. Please report problems in the [issue tracker](https://github.com/somore100/DigTerm/issues).

## Built with

[Tauri 2](https://tauri.app), [xterm.js](https://xtermjs.org) and [portable-pty](https://crates.io/crates/portable-pty).

## License

MIT. Copyright (c) 2027 somore100. Every source file starts with a short header naming the project, its repository and the
author, so a file copied out of the project still says where it came from. `npm run provenance` checks the headers;
`node scripts/provenance.mjs apply` writes them (settings in `.provenance.json`).
