#!/usr/bin/env node
// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Provenance headers: the same three comment lines at the top of every source file, so a file that is copied out of
// its project still says where it came from. No dependencies. The settings live in .provenance.json in the project folder.
//   node scripts/provenance.mjs check            lists files whose header is missing or wrong (exit 1 if any)
//   node scripts/provenance.mjs apply --dry      shows what apply would do
//   node scripts/provenance.mjs apply            writes the headers
// A file that already carries someone else's copyright or licence notice is never changed: it is listed for a manual merge.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// How each kind of file writes a comment. `block` styles wrap the three lines in one comment.
const LINE = (p) => ({ kind: "line", prefix: p });
const STYLES = {
  ".js": LINE("//"), ".mjs": LINE("//"), ".cjs": LINE("//"), ".ts": LINE("//"), ".tsx": LINE("//"), ".gs": LINE("//"),
  ".rs": LINE("//"), ".kt": LINE("//"), ".cs": LINE("//"), ".java": LINE("//"), ".c": LINE("//"), ".cpp": LINE("//"), ".h": LINE("//"), ".go": LINE("//"), ".swift": LINE("//"),
  ".bat": LINE("::"), ".cmd": LINE("::"), ".py": LINE("#"), ".sh": LINE("#"), ".bash": LINE("#"), ".zsh": LINE("#"), ".ps1": LINE("#"), ".rb": LINE("#"), ".gd": LINE("#"), ".yml": LINE("#"), ".yaml": LINE("#"), ".toml": LINE("#"),
  ".css": { kind: "block", open: "/*", close: " */", prefix: " *" },
  ".html": { kind: "block", open: "<!--", close: "-->", prefix: " " },
};
const BY_NAME = { zshenv: LINE("#"), zshrc: LINE("#"), bashrc: LINE("#") };
export const styleFor = (file) => BY_NAME[path.basename(file)] ?? STYLES[path.extname(file).toLowerCase()] ?? null;

export function headerLines(cfg) {
  const text = [`${cfg.project}: ${cfg.url}`, `SPDX-FileCopyrightText: ${cfg.year} ${cfg.author}`];
  if (cfg.license) text.push(`SPDX-License-Identifier: ${cfg.license}`);
  return text;
}

const NOTICE = /copyright|\(c\)|©|licen[sc]ed under|licen[sc]e:|SPDX-/i;

// Where a header goes: after a shebang, an encoding line or the doctype, which have to stay first.
function insertionPoint(lines, style, file) {
  let i = 0;
  if (/^#!(?!\[)/.test(lines[i] ?? "")) i++; // a shebang (but #![ is a Rust attribute)
  if (path.extname(file) === ".py" && /coding[:=]/.test(lines[i] ?? "")) i++;
  if (path.extname(file) === ".html" && /^\s*<!doctype/i.test(lines[i] ?? "")) i++;
  return i;
}

// The comment that starts at line i, as {end, text}: one block comment, or a run of line comments.
function commentAt(lines, i, style) {
  if (style.kind === "block") {
    if (!lines[i]?.trim().startsWith(style.open)) return null;
    let j = i;
    while (j < lines.length && !lines[j].includes(style.close.trim())) j++;
    return { end: Math.min(j + 1, lines.length), text: lines.slice(i, j + 1).join("\n") };
  }
  let j = i;
  while (j < lines.length && lines[j].startsWith(style.prefix)) j++;
  return j > i ? { end: j, text: lines.slice(i, j).join("\n") } : null;
}

function render(cfg, style) {
  const lines = headerLines(cfg);
  if (style.kind === "line") return lines.map((l) => `${style.prefix} ${l}`);
  return [style.open, ...lines.map((l) => `${style.prefix} ${l}`), style.close];
}

// What a file needs: {status: "ok" | "missing" | "outdated" | "foreign" | "skip", text?: new content}
export function inspect(content, file, cfg) {
  const style = styleFor(file);
  if (!style) return { status: "skip" };
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const at = insertionPoint(lines, style, file);
  const want = render(cfg, style);
  const first = commentAt(lines, at, style);
  const mine = first && first.text.includes(`SPDX-FileCopyrightText:`) && first.text.includes(cfg.author) && first.text.includes(cfg.url);
  if (mine) {
    const have = lines.slice(at, first.end);
    if (have.join("\n") === want.join("\n")) return { status: "ok" };
    return { status: "outdated", text: [...lines.slice(0, at), ...want, ...lines.slice(first.end)].join(eol) };
  }
  // someone else's notice near the top (or ours in another shape): leave the file alone
  if (lines.slice(0, 30).some((l) => NOTICE.test(l))) return { status: "foreign" };
  const rest = lines.slice(at);
  const gap = rest.length && rest[0].trim() !== "" ? [""] : []; // a blank line between the header and what follows
  return { status: "missing", text: [...lines.slice(0, at), ...want, ...gap, ...rest].join(eol) };
}

export function walk(root, cfg, dir = root, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (cfg.skipDirs.includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(root, cfg, p, out);
    else if (e.isFile() && styleFor(p)) out.push(p);
  }
  return out;
}

function main() {
  const [mode, ...flags] = process.argv.slice(2);
  const root = process.cwd();
  if (!["check", "apply"].includes(mode) || !fs.existsSync(path.join(root, ".provenance.json"))) {
    console.error("usage (run in the project folder, where .provenance.json is): provenance.mjs check | apply [--dry]");
    process.exit(2);
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(root, ".provenance.json"), "utf8"));
  const dry = flags.includes("--dry");
  const tally = { ok: 0, missing: [], outdated: [], foreign: [] };
  for (const file of walk(root, cfg)) {
    const rel = path.relative(root, file);
    const content = fs.readFileSync(file, "utf8");
    const r = inspect(content, file, cfg);
    if (r.status === "ok") tally.ok++;
    else if (r.status === "foreign") tally.foreign.push(rel);
    else if (r.status === "missing" || r.status === "outdated") {
      tally[r.status].push(rel);
      if (mode === "apply" && !dry) fs.writeFileSync(file, r.text);
    }
  }
  const show = (title, list) => list.length && console.log(`${title} (${list.length}):\n${list.map((f) => `  ${f}`).join("\n")}`);
  show(mode === "apply" ? (dry ? "Would add a header to" : "Added a header to") : "Missing a header", tally.missing);
  show(mode === "apply" ? (dry ? "Would update" : "Updated") : "Header differs from .provenance.json", tally.outdated);
  show("Has another notice: merge by hand", tally.foreign);
  console.log(`${tally.ok} files already correct.`);
  if (mode === "check" && (tally.missing.length || tally.outdated.length)) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
