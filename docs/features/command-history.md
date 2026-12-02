# Command history and earlier sessions

## The problem

A terminal forgets: scrollback is limited, a closed tab is gone, and the output of a command from last week cannot be
looked at again. Shell history keeps the command, not what it printed.

## How it works

Every byte a terminal prints is saved to disk unchanged, one file per terminal session. A small shell-integration
script (loaded automatically for bash and zsh) marks where each command starts and ends, so each command becomes a
numbered entry in the **Commands panel** with its text, line count, duration and exit code.

**History of earlier sessions** (menu) lists the saved sessions:

- Click a session to see its commands, and open any command in the viewer.
- Sort by date or size, filter by time range (past hour, week, year …).
- **Compact** groups sessions from the same minute with the same size; **Hide empty** hides sessions in which no command was run.
- **Select all**, or tick sessions, to **Copy commands** or **Delete selected**. **Clear history** deletes all closed sessions (open terminals are kept). **Clear cache** removes the unpacked copies of compressed sessions.
- Sessions in which no command was ever run are deleted automatically when their terminal closes.
- Sessions whose shell ended in an unusual way (in the middle of a command, or by a signal) are marked with a warning and
  show the last output when you hover them. Normal exits are not marked.

### Cleaning up

Automatic cleanup is under Preferences (off by default): delete output older than N minutes, hours, days, months or years,
and/or keep it under a size limit. Open terminals are never touched. See also [log compression](log-compression.md).

### Temporary tabs and isolated windows

- **New temporary tab** (menu): its output is not part of History and is deleted when the tab closes.
- **New isolated window** (menu, or `digterm --isolated`): starts from scratch and saves nothing; everything it used is
  removed when it closes.

## Privacy

Saved output can contain secrets, because it is whatever the programs printed. It stays on your computer in files only
you can read, but it is not encrypted. Use temporary tabs or an isolated window for sensitive work, and automatic cleanup
for the rest. The optional read-only [MCP server](../../README.md#ai-access-read-only-mcp-server) lets an AI tool read this history; only connect assistants you trust.

## Limitations

- Command text is read back from what the terminal echoed, so a line edited with Backspace or a prompt that redraws itself
  can give odd text in the list. Output and exit codes are not affected.
- History entries have no start time yet (only the time the file last changed).
