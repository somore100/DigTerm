// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// "Did you mean": after a command fails as "not found", suggest a fix for its first word. Pure functions, no UI.
// Only words we know are ever changed; anything unknown is left alone.
import { COMMANDS } from "./cmddict.js";

const EXTRA = ["git", "npm", "npx", "node", "yarn", "pnpm", "python", "python3", "pip", "pip3", "cargo", "rustc", "docker", "kubectl",
  "systemctl", "journalctl", "sudo", "ssh", "scp", "rsync", "curl", "wget", "make", "grep", "sed", "awk", "tar", "zip", "unzip",
  "ls", "cd", "pwd", "cat", "cp", "mv", "rm", "mkdir", "touch", "clear", "echo", "head", "tail", "find", "which", "man", "nano", "vim",
  "top", "htop", "ps", "kill", "df", "du", "free", "ping", "dnf", "apt", "brew", "chmod", "chown", "less", "sort", "diff", "history"];

export const KNOWN = new Set([...EXTRA, ...COMMANDS.map((r) => r[1].split(/\s+/)[0])]);

// commands that can destroy data: never run automatically
const DANGEROUS = new Set(["rm", "dd", "mkfs", "shred", "kill", "killall", "chmod", "chown", "mv", "del", "taskkill", "rmdir", "format", "sudo", "su", "doas", "pkexec"]); // (privilege tools too: never guess those into a command)

// Windows word -> Linux/macOS command
const WIN_TO_UNIX = { dir: "ls", cls: "clear", type: "cat", copy: "cp", move: "mv", ren: "mv", del: "rm", tasklist: "ps aux", taskkill: "kill",
  ipconfig: "ip a", where: "which", ver: "uname -a", more: "less", chdir: "cd", netstat: "ss -tulpn", findstr: "grep", notepad: "nano", start: "xdg-open", rmdir: "rm -r", md: "mkdir", fc: "diff" };
const UNIX_TO_WIN = { ls: "dir", clear: "cls", cat: "type", cp: "copy", mv: "move", rm: "del", ps: "tasklist", kill: "taskkill", which: "where",
  grep: "findstr", nano: "notepad", touch: "type nul >", pwd: "cd", diff: "fc", "xdg-open": "start", ifconfig: "ipconfig", man: "help", uname: "ver", less: "more" };


// Commands whose usual arguments can be translated too (not only the command word). Only exact, well known forms; null otherwise.
// `win` = the user is on Windows, so `args` is Linux style and the result is Windows style; otherwise the other way round.
const WIN_PATH_CMDS = new Set(["dir", "type", "copy", "move", "ren", "del", "md", "rmdir", "more", "start", "fc", "notepad", "chdir"]);
const SAFE_ARG = /^[\w .,:=@%+-]+$/; // plain words only: no quotes, no shell characters
export function refine(word, args, win) {
  const w = args.split(/\s+/).filter(Boolean);
  const win2unix = (p) => p.replace(/\\/g, "/");
  const unix2win = (p) => p.replace(/\//g, "\\");
  if (win) {
    if (word === "ls" && w.every((a) => /^-[laAhR1]+$/.test(a))) return w.join("").includes("a") || w.join("").includes("A") ? "dir /a" : "dir";
    if (word === "ps" && w.every((a) => /^-?[auxef]+$/.test(a))) return "tasklist";
    if (word === "kill" && /^\d+$/.test(w[0] ?? "") && w.length === 1) return `taskkill /PID ${w[0]}`;
    if (word === "kill" && w[0] === "-9" && /^\d+$/.test(w[1] ?? "") && w.length === 2) return `taskkill /F /PID ${w[1]}`;
    if (word === "rm" && /^-(rf|fr|r)$/.test(w[0] ?? "") && w.length === 2 && SAFE_ARG.test(w[1])) return `rmdir /s${w[0] === "-r" ? "" : " /q"} ${unix2win(w[1])}`;
    if (word === "cp" && w[0] === "-r" && w.length === 3 && SAFE_ARG.test(args)) return `xcopy /e /i ${unix2win(w[1])} ${unix2win(w[2])}`;
    if (word === "man" && w.length === 1) return `help ${w[0]}`;
    if (word === "grep" && w.length >= 2 && w.length <= 3 && /^-[inrRv]+$/.test(w[0])) { // grep -rn text .
      const sw = [...new Set(w[0].slice(1))].map((c) => ({ i: "/i", n: "/n", r: "/s", R: "/s", v: "/v" })[c]);
      return `findstr ${[...new Set(sw)].join(" ")} ${w[1]} ${(w[2] ?? "").replace(/^\.$/, "*")}`.trim();
    }
    return null;
  }
  if (word === "netstat" && w.length === 1 && w[0] === "-ano") return "ss -tulpn";
  if (word === "ipconfig" && w.length === 0) return "ip a";
  if (word === "rmdir" && w[0] === "/s" && /^[\w .,:=@%+\/\\-]+$/.test(args)) {
    const rest = w.slice(1).filter((a) => a.toLowerCase() !== "/q");
    if (rest.length === 1 && !/^\//.test(rest[0])) return `rm -r${w.some((a) => a.toLowerCase() === "/q") ? "f" : ""} ${win2unix(rest[0])}`;
  }
  if (word === "md" && w.length === 1 && SAFE_ARG.test(w[0]) && !/^[A-Za-z]:/.test(w[0])) return `mkdir -p ${win2unix(w[0])}`;
  if (word === "type" && /^nul\s*>\s*\S+$/i.test(args)) return `touch ${args.replace(/^nul\s*>\s*/i, "")}`;
  return null;
}

// Damerau-Levenshtein (adjacent swaps count as one edit, so "gti" is one away from "git")
export function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

export const LEVELS = { high: 0.85, medium: 0.7, low: 0.55 };

// -> { fixed, kind: "translate" | "typo", confidence: 0..1, safe } or null
// shell syntax that chains or redirects commands: the rest of a line with these is never run by a guess
const RISKY = /[;&|`$<>(){}\\\n\r]/;

export function suggest(cmdLine, win = false, known = KNOWN) {
  if (/[\x00-\x1f\x7f]/.test(cmdLine)) return null; // the text of a command can be forged by program output: nothing odd is ever typed back
  const r = suggestWord(cmdLine, win, known);
  return r && { ...r, risky: RISKY.test(cmdLine), safe: r.safe && !RISKY.test(cmdLine) };
}

function suggestWord(cmdLine, win, known) {
  const m = /^(\s*)(\S+)([\s\S]*)$/.exec(cmdLine);
  if (!m) return null;
  const [, , word, rest] = m;
  if (/[/\\=$~.]/.test(word) || known.has(word.toLowerCase()) && !(win ? UNIX_TO_WIN : WIN_TO_UNIX)[word.toLowerCase()]) return null;
  const table = win ? UNIX_TO_WIN : WIN_TO_UNIX;
  const t = table[word.toLowerCase()];
  if (t) {
    const safe = !DANGEROUS.has(word.toLowerCase()) && !DANGEROUS.has(t.split(" ")[0]);
    const exact = refine(word.toLowerCase(), rest.trim(), win); // arguments we know how to translate as well
    if (exact) return { fixed: exact, kind: "translate", confidence: 0.9, safe };
    // other switches differ between systems, so the translation may not behave the same
    // (after commands that take paths, "/home" is a folder, so only one-letter switches such as /s count there)
    const flags = win ? /^\s+-/.test(rest) : /^\s+-/.test(rest) || (WIN_PATH_CMDS.has(word.toLowerCase()) ? /^\s+\/[A-Za-z?](\s|$|:)/ : /^\s+\/[A-Za-z?]+(\s|$|:)/).test(rest);
    return { fixed: t + rest, kind: "translate", confidence: flags ? 0.6 : 0.95, safe };
  }
  const w = word.toLowerCase();
  if (w.length < 3) return null;
  const max = w.length <= 4 ? 1 : 2;
  let best = [], bd = max + 1;
  for (const k of known) {
    if (Math.abs(k.length - w.length) > max) continue;
    const d = distance(w, k);
    if (d < bd) { bd = d; best = [k]; } else if (d === bd) best.push(k);
  }
  if (bd > max) return null;
  let tie = 1;
  if (best.length > 1) { // a cut-off word ("sud") may mean the one command it is the start of ("sudo"); other ties are not guessed
    let starts = best.filter((k) => k.startsWith(w));
    if (starts.length !== 1) starts = best.filter((k) => k.endsWith(w.slice(-1))); // "pytho3": the 3 points to python3
    if (starts.length !== 1) return null;
    best = starts;
    tie = 0.9;
  }
  const confidence = Math.max(0, 1 - bd / (w.length + 2)) * (bd === 1 ? 1 : 0.9) * tie;
  return { fixed: best[0] + rest, kind: "typo", confidence, safe: !DANGEROUS.has(best[0]) };
}
