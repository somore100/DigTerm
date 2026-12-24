// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Text that goes into a shell: quoting a path for it, and cleaning pasted text. Pure functions, no UI.

// PowerShell treats the curly single quotes like ' and the curly double quotes like ", so they are escaped too.
export const PS_SINGLE = /['\u2018\u2019\u201a\u201b]/g;
export const PS_DOUBLE = /["\u201c\u201d\u201e`$]/g;

// kind: "sh" (bash, zsh), "powershell" or "cmd". The result is one argument that the shell does not expand.
export function quotePath(p, kind) {
  if (kind === "cmd") return `"${p}"`; // a Windows name cannot hold a double quote
  if (kind === "powershell") return `'${p.replace(PS_SINGLE, "$&$&")}'`; // inside "..." PowerShell would run $(...)
  return `'${p.replaceAll("'", "'\\''")}'`;
}

// Control characters other than tab and newline are removed. The end-of-paste code (ESC [201~) in clipboard text would
// otherwise close the bracketed paste early, and every line after it would run without Enter being pressed.
export const cleanPaste = (text) => String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
