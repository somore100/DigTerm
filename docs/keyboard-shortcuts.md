# Keyboard shortcuts

Open the shortcuts dialog with **Ctrl+?** (Ctrl+Shift+/). Every shortcut in the first table can be rebound there; the
rest are fixed.

## Terminal and windows (configurable)

| Action | Default |
|---|---|
| New tab | Ctrl+Shift+T |
| Split pane | Ctrl+Shift+D |
| Close pane or tab | Ctrl+Shift+W |
| Zoom this pane (toggle) | Ctrl+Shift+Z |
| Show open tabs | Ctrl+Shift+O |
| Previous / next tab | Ctrl+PageUp / Ctrl+PageDown |
| Find in terminal | Ctrl+Shift+F |
| Copy selection | Ctrl+Shift+C |
| Analyze pasted text | Ctrl+Shift+L |
| Add commands to the queue | Ctrl+Shift+E |
| Show or hide the command list | Ctrl+Shift+B |
| Zoom in / out / reset (this terminal) | Ctrl+= / Ctrl+- / Ctrl+0 |
| Zoom all terminals in / out / reset | Ctrl+Alt+= / Ctrl+Alt+- / Ctrl+Alt+0 |
| Fullscreen | F11 |
| Preferences | Ctrl+, |
| Keyboard shortcuts | Ctrl+? |

Fixed: **Alt+1 … Alt+9** go to tab 1–9.

## Copy and paste

By default Digterm follows terminal conventions: **Ctrl+Shift+C** copies, **Ctrl+Shift+V** pastes, and plain **Ctrl+C**
always interrupts the running program. In Preferences you can switch to the Windows style, where Ctrl+C copies when
text is selected (and interrupts otherwise) and Ctrl+V pastes.

## Viewer

| Action | Keys |
|---|---|
| Next / previous search match | Enter / Shift+Enter in the search box |
| Go to a line | type a number in *Go to line*, Enter |
| Next / previous error line | F8 / Shift+F8 |
| Move the caret, extend the selection | arrow keys, Shift+arrows, Home, End |
| Copy the selection | Ctrl+C |
| Zoom | Ctrl+= / Ctrl+- / Ctrl+0, or Ctrl+wheel |
| Save (when editing a file) | Ctrl+S |
| Close | Esc |

## Mouse

| Action | How |
|---|---|
| Open a folder, file or link in the output | Ctrl+click it |
| Type the install command for a package name in an install command | Ctrl+click it (never runs it) |
| More choices for a name or a selection | right-click |

## Ctrl+F as the search shortcut

Digterm does not use plain Ctrl+F, on purpose. In a terminal that key reaches the program you are running: it moves the
cursor forward in bash and zsh and is used by vim, less and tmux. Taking it over would break those. You can bind
*Find in terminal* to Ctrl+F yourself in the shortcuts dialog if you do not use those programs that way; the default stays
Ctrl+Shift+F, the convention of other terminal emulators.
