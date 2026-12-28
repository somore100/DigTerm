// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

export const channels = (globalThis.__channels = []); // one per terminal, so tests can push output in
export class Channel { constructor() { this.onmessage = null; channels.push(this); } }
let n = 0;
export const calls = (globalThis.__calls = []); // every invoke, so tests can check what the UI asked the backend to do
export async function invoke(cmd, args) {
  calls.push([cmd, args]);
  if (cmd === "pty_spawn") {
    if (globalThis.__spawnFail) throw globalThis.__spawnFail;
    n++; globalThis.__lastSpawnId = n;
    return { id: n, run_file: `/tmp/run${n}`, cwd_missing: !!globalThis.__cwdMissing };
  }
  if (cmd === "pty_keep") return `/kept/run${args.id}`;
  if (cmd === "home_dir") return "/home/user";
  if (cmd === "pty_cwd") return globalThis.__cwd ?? "/home/user";
  if (cmd === "load_layout") return globalThis.__layouts ?? [];
  if (cmd === "path_info") return args.names.map((name) => ({ kind: name === "docs" || name === "." ? "dir" : "text", path: `/home/user/${name}`, safe: !/^unsafe/.test(name) }));
  if (cmd.startsWith("analyze_open")) return 10; // a viewer with ten lines
  if (cmd === "read_text_file") return { text: /\.md$/.test(args.path) ? "# Title\n\nSome **bold** and a [link](https://example.com) and `x`.\n\n- one\n  - nested\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<b>code</b>\n```\n\n![pic](http://evil/x.png)" : "hello\r\nworld", stamp: "1-1" };
  if (cmd === "write_text_file") return "2-2";
  if (cmd === "pty_write" && globalThis.__fakeShell) { // a pretend shell: every typed line finishes as one command block
    const text = String(args.data).replace(/\r$/, "");
    const id = (globalThis.__fakeId = (globalThis.__fakeId || 0) + 1);
    const r = globalThis.__fakeShell(text);
    (globalThis.__fakeOuts ??= {})[id * 1000] = r.out;
    setTimeout(() => globalThis.__events["pty-block"]({ payload: { session: args.id, id, cmd_start: id * 1000, start: id * 1000, end: id * 1000 + r.out.length, lines: r.lines ?? r.out.split("\n").filter(Boolean).length, exit: r.exit ?? 0, ms: 5, command: text } }), 5);
    return null;
  }
  if (cmd === "read_block" && globalThis.__fakeOuts?.[args.start] !== undefined) return globalThis.__fakeOuts[args.start];
  if (cmd === "clipboard_read") return globalThis.__clip ?? "pasted text";
  if (cmd === "backend_selftest") return Array.from({ length: 8 }, (_, i) => [`check ${i}`, true, ""]);
  if (cmd === "system_info") return [["OS", "TestOS"], ["RAM", "16.0 GB"]];
  if (cmd === "list_runs" && globalThis.__runs) return globalThis.__runs;
  if (cmd === "list_runs") { const now = Math.floor(Date.now() / 1000); return [{ name: "run-a.raw", size: 5000, modified: now - 60, open: false }, { name: "run-b.raw", size: 9000000, modified: now - 40 * 86400, open: false }, { name: "run-c.raw", size: 200000, modified: now - 3 * 86400, open: false }]; }
  if (cmd === "scan_run" && globalThis.__emptyRuns?.includes(args?.name)) return [];
  if (cmd === "scan_run") return [[{ id: 1, lines: 3, exit: 0, start: 0, end: 5, cmd_start: 0, ms: 0 }, "ls -la"]];
  if (cmd === "delete_runs") return [args.names.length, 1000];
  if (cmd === "read_block" && args.start === 7777) return "one 12:00:01\ntwo\nsame\n";
  if (cmd === "read_block" && args.start === 8888) return "one 13:30:00\nTWO\nsame\nextra\n";
  if (cmd === "session_len") return globalThis.__sessionLen ?? null;
  if (cmd === "analyze_extend") return globalThis.__extendTo ?? 10;
  if (cmd === "analyze_groups") return globalThis.__groups ?? [];
  if (cmd === "analyze_severity") return globalThis.__severity ?? { err: [], warn: [] };
  if (cmd === "analyze_search") return globalThis.__matches ?? [];
  if (cmd === "analyze_lengths") return globalThis.__lengths ?? [];
  if (cmd === "analyze_patterns") return globalThis.__patterns ?? [];
  if (cmd === "analyze_lines") return Array.from({ length: args.count }, (_, i) => globalThis.__lines?.[args.from + i] ?? `line ${args.from + i}`);
  return null;
}
