// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Your own commands: a word (or *.ending) the shell does not know, and what to run for it. Kept in localStorage; the
// backend writes them to a file that the bash and zsh integration reads when a command is not found. Pure helpers, no UI.
const KEY = "digterm.mycommands";
const NAME = /^(\*\.[A-Za-z0-9_+-]+|[A-Za-z0-9_][A-Za-z0-9_.+-]*)$/;

// null when the pair cannot be used
export function normalizeCommand(c) {
  const name = String(c?.name ?? "").trim();
  const run = String(c?.run ?? "").trim();
  if (!NAME.test(name) || name.length > 60 || !run || run.length > 1000 || /[\x00-\x1f\x7f]/.test(run)) return null;
  return { name, run };
}

export function loadCommands() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.map(normalizeCommand).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function saveCommands(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
}

// the file the shell reads: one "name<TAB>command" per line
export const commandsFile = (list) => list.map((c) => `${c.name}\t${c.run}\n`).join("");
