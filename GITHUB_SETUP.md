# GitHub repository setup (suggested values)

These settings live on GitHub, not in the repository, and have **not** been changed. Set them in the repository's
*Settings* page (the gear next to *About* on the main page).

## About: description

> A Linux terminal built for large command output: searchable logs, automatic output folding, compression, and command history.

## About: website

Leave empty until a project page exists (do not point it at the Releases page).

## Topics

`terminal`, `terminal-emulator`, `linux`, `linux-terminal`, `output-folding`, `log-viewer`, `log-compression`,
`terminal-search`, `command-history`, `rust`, `tauri`, `developer-tools`, `open-source`

Optionally also: `xterm-js`, `mcp`.

## Social preview

*Settings, then General, then Social preview.* Upload a 1280×640 image: the logo plus a real capture of the folding
before/after (see [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md), capture 1). Do not use a mock-up.

## Releases

- Releases are drafts until reviewed. Check the installers, then publish. The release notes should start with one
  sentence saying what Digterm is and which platforms are tested (Linux only so far).

## Other

- Enable *Issues* (feedback links there) and consider *Discussions* for questions.
- Pin the `Build` and `Check` workflows' actions to commit SHAs when convenient.
