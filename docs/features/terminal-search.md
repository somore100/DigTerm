# Searching terminal output

## The problem

A build, a test run or a service log can print tens of thousands of lines. The terminal's scrollback is limited, and
scrolling to find one message is slow. Digterm has two searches, for two different jobs.

## Find in the terminal

Searches what the terminal window holds, including its scrollback.

- Open it with **Ctrl+Shift+F** (menu: *Find in terminal*).
- **Enter** goes to the next match and **Shift+Enter** to the previous one. The ▲ ▼ buttons do the same. **Esc** closes the bar.
- **Aa** turns on match case.
- **All output** opens this terminal's full saved output in the viewer, for output that has already left the scrollback.

## Search in the viewer (whole output)

Searches the **saved output** of a command, so it finds lines that scrolled out of the terminal long ago. Open an
output in the viewer with **Analyze** in the Commands panel, with Ctrl+click on a file name, with `digterm file.log`, or
with `some-command 2>&1 | digterm -`.

- Type in the **Search** box. **Enter** = next matching line, **Shift+Enter** = previous.
- **Go to line** jumps to a line number.
- The search ignores upper and lower case and matches plain text (no regular expressions). It reports up to 200,000
  matching lines.
- Only the lines on screen are loaded into the window, so opening a large output does not fill the window's memory.
  (Indexing the output does need memory in the backend, see [Known limits](../../README.md#project-status).)
- [Error navigation](error-navigation.md) jumps between lines that look like errors without typing anything.

## Why plain Ctrl+F is not the default

In a terminal, Ctrl+F belongs to the program you are running: it moves the cursor forward in bash and zsh, and vim,
less and tmux use it as well. Digterm leaves it to them. The find shortcut can be rebound to any combination in the
shortcuts dialog (**Ctrl+?**). See [Keyboard shortcuts](../keyboard-shortcuts.md).

## Limitations

- The terminal find only covers the terminal's own scrollback buffer, which has a size limit; use the viewer for older output.
- The viewer's search is not case-sensitive and has no regular expressions.
