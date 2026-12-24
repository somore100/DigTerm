// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Colour buttons: saved recipes (commands + folder + where to run) kept in localStorage. Pure helpers, no UI.
import { parseLines } from "./batch.js";
import { quotePath, PS_SINGLE, PS_DOUBLE } from "./shelltext.js";

export const PALETTE = ["#7c3aed", "#2563eb", "#0891b2", "#16a34a", "#ca8a04", "#ea580c", "#dc2626", "#db2777", "#65a30d", "#0d9488", "#4f46e5", "#c026d3", "#e11d48", "#92400e", "#64748b", "#d4d4d8"];
export const WHERE = [["paste", "Type it only, do not run it (you press Enter)"], ["tab", "In a new tab"], ["split", "In a new pane next to this one"], ["current", "In the current terminal"]];
const KEY = "digterm.buttons";

export function loadLaunchers() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.map(normalize).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function saveLaunchers(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
}

// Input boxes: {?hint} in a command is filled in when the button is clicked. A line is split into plain text and
// slots; `quote` says which quotes surround the slot, so the value can be made safe for that place.
export function inputParts(line, win = false) {
  const parts = [];
  let quote = "", last = 0, i = 0;
  while (i < line.length) {
    const m = line[i] === "{" && line[i + 1] === "?" ? /^\{\?([^{}]*)\}/.exec(line.slice(i)) : null;
    if (m) {
      parts.push(line.slice(last, i), { hint: m[1].trim(), quote });
      last = i += m[0].length;
      continue;
    }
    const c = line[i];
    if (c === "\\" && quote !== "'" && !win) { i += 2; continue; } // on Windows a backslash is part of a path
    if (quote) { if (c === quote) quote = ""; } else if (c === "'" || c === '"') quote = c;
    i++;
  }
  parts.push(line.slice(last));
  return parts;
}

// What gets typed for a value: always plain text to the shell, never a new command. null: cannot be done safely.
// `quote` says which quotes surround the slot; on Windows, `kind` says which shell ("powershell" or "cmd").
export function quoteValue(v, quote, win = false, kind = "powershell") {
  if (/[\x00-\x1f\x7f]/.test(v)) return null;
  const plain = /^[\w./:@%+,-]+$/.test(v) || (win && /^[\w.\\/:@+,-]+$/.test(v));
  if (win && v.includes('"')) return null; // Windows programs do not get a double quote back reliably
  if (win && kind === "cmd") return quote === '"' || plain ? v : `"${v}"`; // cmd knows no single quotes
  if (win) {
    if (quote === "'") return v.replace(PS_SINGLE, "$&$&");
    if (quote === '"') return v.replace(PS_DOUBLE, "`$&");
    return plain && !v.startsWith("@") ? v : quotePath(v, "powershell");
  }
  if (quote === "'") return v.replaceAll("'", "'\\''");
  if (quote === '"') return v.replace(/[\\"$`]/g, "\\$&").replaceAll("!", `"'!'"`); // ! would recall history
  if (plain || v === "~") return v;
  if (v.startsWith("~/")) return `~/${quoteValue(v.slice(2), "", win)}`; // keep ~ meaning the home folder
  return `'${v.replaceAll("'", "'\\''")}'`;
}

// Cleans one recipe from the editor or from storage; null when it has no name or no command.
export function normalize(l) {
  if (!l || typeof l !== "object") return null;
  const name = String(l.name ?? "").trim().slice(0, 30);
  const commands = String(l.commands ?? "");
  if (!name || !parseLines(commands).length) return null;
  return {
    id: String(l.id || Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
    name,
    color: PALETTE.includes(l.color) ? l.color : PALETTE[0],
    cwd: /[\x00-\x1f\x7f]/.test(String(l.cwd ?? "")) ? "" : String(l.cwd ?? "").trim(),
    commands,
    where: WHERE.some(([v]) => v === l.where) ? l.where : "tab",
  };
}
