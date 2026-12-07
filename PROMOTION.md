# Promotion notes

Everything below only claims what the project does today. No benchmarks have been run, so no speed or size comparison
is made. Capture real screenshots first ([docs/SCREENSHOTS.md](docs/SCREENSHOTS.md)); announcements are much stronger
with the folding before/after image.

## Short description

A Linux terminal built for large command output: searchable logs, output folding, compression and command history.

## Medium description

Digterm is a normal terminal (your own shell, `vim` and `ssh` work) that saves everything a command prints. Each command
becomes an entry you can open in a viewer made for very large outputs: search, jump between errors, fold thousands of
repeated lines into one row with a count, and compare two runs. The saved output is never modified, and nothing leaves
your computer unless you press Send in the feedback form. It is early software: Linux is the main platform, Windows and macOS builds exist but are untested. MIT licensed.

## Feature highlights (all in the current code)

- Every command's output saved to disk and reopenable; History of earlier sessions with cleanup and gzip compression
- Viewer that loads only visible lines: search, go to line, error navigation (F8)
- Folding of repeated lines, number patterns, word patterns and repeated multi-line blocks; view only
- Compare two commands, ignoring dates, times and ids
- Compact display, masking on copy, hide-selection for screenshots
- Tabs, split panes, command queue, colour buttons, temporary tabs, isolated window
- `digterm file.log` and `cmd 2>&1 | digterm -`
- Read-only MCP server so an AI assistant can read your history (opt-in)

## Draft announcements

### Show HN

**Show HN: Digterm, a terminal that keeps and folds large command output**

I kept losing the one interesting line in long build and test logs, so I built a terminal that saves everything a
command prints and opens it in a viewer for big outputs. You can search it, jump between error lines, fold thousands of
repeated lines into one row (`item ⟨1…5000⟩ ×5,000`), and compare two runs. Folding is view-only; the saved output is
never changed. It runs your normal shell. Built with Tauri, Rust and xterm.js; MIT licensed. Linux is the main platform
(Windows/macOS builds exist but are untested), and it is early: opening very large outputs still needs memory about the
size of the output. Feedback welcome: https://github.com/somore100/DigTerm

### Reddit (Linux communities)

**A terminal for people who read long logs: it keeps every command's output and folds repeated lines**

Digterm is an early-stage Linux terminal built with Tauri. It saves each command's output, lets you search it later, jump
to errors, fold repeated lines, and compare two runs. RPM, DEB and AppImage builds are on the releases page. I tested on
Fedora and Pop!_OS; I would like to hear what breaks on other distributions. MIT licensed. https://github.com/somore100/DigTerm

### Reddit (command-line communities)

**`cmd 2>&1 | digterm -` opens any output in a viewer with search and repeated-line folding**

It is a normal terminal, but you can also pipe output into it or open a file with `digterm file.log`. Folding only
changes the view, never the data. It is not a replacement for grep or less, it is for when you want to see the shape of a
very repetitive log. Early software, feedback welcome: https://github.com/somore100/DigTerm

### Product Hunt

Tagline: A Linux terminal that keeps, searches and folds large command output.
Description: Digterm saves everything your commands print and opens it in a viewer built for big logs: search, error
jumps, repeated-line folding and comparing two runs. Your own shell, MIT licensed, nothing leaves your computer by default.
First comment: say that it is early, Linux-first, and ask what log problems people have.

### Short social post

Digterm: a Linux terminal that saves every command's output and folds the repeated lines, so 15,000 lines of log become
12 you can read. Search, error jumps, compare two runs. Open source, early: github.com/somore100/DigTerm

## Before posting

- Capture the screenshots and the folding GIF.
- Publish a release that has working installers, and say which platforms are tested.
- Measure memory and time on a multi-GB output before claiming anything about large files, and mention the known limits (see the README).
