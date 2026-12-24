// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Test of the MCP server against a fake data folder. Usage: npm run test:mcp
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digterm-mcp-"));
fs.mkdirSync(path.join(dir, "runs"));
const m = (s) => `\x1b]133;${s}\x07`;
const raw = [
  m("A"), "$ ", m("B"), "echo hi", m("C"), "hi\r\n", m("D;0"),
  m("A"), "$ ", m("B"), "\x1b[1mfalse\x1b[0m token=abc123secret", m("C"), "line1\r\nERROR boom\r\n\x1b[31mred\x1b[0m\r\nprogress 1\rprogress 2\r\n", m("D;1"),
  m("A"), "$ ", m("B"), "ls", m("C"), "a\r\nb\r\n", "-----BEGIN RSA PRIVATE KEY-----\nXXXX\n-----END RSA PRIVATE KEY-----\n",
].join("");
fs.writeFileSync(path.join(dir, "runs", "run-1700000000-1.raw"), raw);
fs.writeFileSync(path.join(dir, "runs", "notes.txt"), "not a run");
process.env.DIGTERM_DATA = dir;
const s = await import("./digterm-mcp.mjs");

const call = (name, args) => s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).result;
const text = (r) => r.content[0].text;

assert.equal(s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }).result.serverInfo.name, "digterm");
assert.equal(s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
assert.deepEqual(s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }).result.tools.map((t) => t.name), ["list_runs", "list_commands", "read_output", "search"]);
assert.equal(s.handle({ jsonrpc: "2.0", id: 3, method: "bogus" }).error.code, -32601);

assert.match(text(call("list_runs", {})), /run-1700000000-1\.raw/);
assert.doesNotMatch(text(call("list_runs", {})), /notes/);
const cmds = text(call("list_commands", {}));
assert.match(cmds, /2 finished commands/);
assert.match(cmds, /#1  exit 0 .*"echo hi"/);
assert.match(cmds, /#2  exit 1 .*false/);
assert.doesNotMatch(cmds, /abc123secret/, "secret in a command is hidden");
assert.equal(text(call("read_output", { id: 1 })).split("\n").slice(-1)[0], "hi");
const out2 = text(call("read_output", { id: 2 }));
assert.match(out2, /ERROR boom/);
assert.match(out2, /\nred\n/, "colour codes removed");
assert.match(out2, /progress 2/);
assert.doesNotMatch(out2, /progress 1/, "carriage-return rewrite keeps the final text");
assert.match(text(call("read_output", { id: 2, from_line: 2, max_lines: 1 })), /lines 2-2 of 4; more: ask with from_line=3/);
assert.equal(call("read_output", { id: 99 }).isError, true);
assert.equal(call("read_output", { id: 1, run: "../../etc/passwd" }).isError, true);
assert.equal(call("read_output", { id: 1, run: "run-1-1.raw" }).isError, true);
assert.match(text(call("search", { query: "error" })), /#2 line 2 .*ERROR boom/);
assert.equal(text(call("search", { query: "zzz-none" })), "No matches.");
assert.equal(call("bogus", {}).isError, true);
// an unfinished command (no D marker) is not listed, and a private key in output is hidden
assert.doesNotMatch(text(call("list_commands", {})), /"ls"/);
const raw2 = raw + m("D;0");
fs.writeFileSync(path.join(dir, "runs", "run-1700000001-2.raw"), raw2);
assert.match(text(call("read_output", { id: 3, run: "run-1700000001-2.raw" })), /\[hidden private key\]/);
assert.doesNotMatch(text(call("read_output", { id: 3, run: "run-1700000001-2.raw" })), /XXXX/);

// a compressed session (.raw.gz) reads the same
import zlib from "node:zlib";
fs.writeFileSync(path.join(dir, "runs", "run-1700000002-3.raw.gz"), zlib.gzipSync(Buffer.from(raw2)));
assert.match(text(call("list_runs", {})), /run-1700000002-3\.raw\.gz/);
assert.match(text(call("list_commands", { run: "run-1700000002-3.raw.gz" })), /#2  exit 1 .*false/);
assert.match(text(call("read_output", { run: "run-1700000002-3.raw.gz", id: 2 })), /ERROR boom/);
assert.match(text(call("search", { run: "run-1700000002-3.raw.gz", query: "boom" })), /run-1700000002-3\.raw\.gz #2 line 2/);
assert.equal(call("list_commands", { run: "run-1700000002-9.raw.gz" }).isError, true);

// over stdio, as a real client uses it
const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "digterm-mcp.mjs")], { env: process.env });
let got = "";
child.stdout.on("data", (d) => (got += d));
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\nnot json\n");
await new Promise((r) => setTimeout(r, 500));
child.kill();
const lines = got.trim().split("\n").map((l) => JSON.parse(l));
assert.equal(lines[0].result.tools.length, 4);
assert.equal(lines[1].error.code, -32700);
fs.rmSync(dir, { recursive: true });
console.log("mcp: all checks passed");

// redaction corpus: every one of these must be hidden
{
  const { redact } = await import("./digterm-mcp.mjs");
  // [text, the part that must not survive, name]
  const secrets = [
    ["ghp_" + "a".repeat(30), "ghp_" + "a".repeat(30), "GitHub token"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP", "AWS key id"],
    ["sk-" + "b".repeat(30), "b".repeat(30), "API key"],
    ["sk-ant-api03-" + "c".repeat(30), "c".repeat(30), "key with dashes"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "JWT"],
    ["https://bob:hunter2pass@example.test/x", "hunter2pass", "URL credentials"],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA", "Basic auth"],
    ['{"password": "hunter2pass"}', "hunter2pass", "JSON password"],
    ["API_KEY=zzz999secretvalue", "zzz999secretvalue", "env style key"],
    ["token: abcdef123456", "abcdef123456", "token line"],
    ["AIza" + "d".repeat(35), "d".repeat(35), "Google key"],
    ["glpat-" + "e".repeat(24), "e".repeat(24), "GitLab token"],
    ["npm_" + "f".repeat(36), "f".repeat(36), "npm token"],
    ["sk_live_" + "g".repeat(24), "g".repeat(24), "Stripe key"],
    ["POST https://hooks.slack.com/services/T0001/B0002/XXXXsecretXXXX", "XXXXsecretXXXX", "Slack webhook"],
    ["Cookie: session=abc123cookievalue; theme=dark", "abc123cookievalue", "Cookie header"],
    ["Set-Cookie: sid=zz99cookiesecret; Path=/", "zz99cookiesecret", "Set-Cookie header"],
    ["mytool --password hunter2pass --verbose", "hunter2pass", "--password value"],
    ["mytool --token=tok123456789 run", "tok123456789", "--token=value"],
    ["curl -u admin:s3cretpw https://example.test", "s3cretpw", "curl -u"],
    ["mysql -u root -pdbpass123 mydb", "dbpass123", "mysql -p"],
    ["GET https://api.example.test/v1?name=a&key=urlkey98765&x=1", "urlkey98765", "key in a URL"],
    ["AccountKey=azureaccountkey123456==;EndpointSuffix=core", "azureaccountkey123456", "Azure connection string"],
    ["client_secret: clientsecret0001", "clientsecret0001", "client_secret"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEabc123privatekeybody\n-----END RSA PRIVATE KEY-----", "privatekeybody", "private key"],
  ];
  for (const [text, needle, name] of secrets) {
    const out = redact(`line before\n${text}\nline after`);
    assert.ok(!out.includes(needle), `redaction: ${name} must be hidden, got: ${out}`);
    assert.match(out, /line before[\s\S]*line after/, `redaction: ${name} must keep the lines around it`);
  }
  for (const ok of ["nothing secret here, build ok", "ssh -p 22 host", "ps -u root", "docker run -u 1000:1000 img", "GET /v1?page=2&limit=5", "author: alice", "see keyboard shortcuts"]) {
    assert.equal(redact(ok), ok, `ordinary text must not change: ${ok}`);
  }
  assert.match(redact("nothing secret here, build ok"), /nothing secret here/, "ordinary text is kept");
  console.log("mcp: redaction corpus passed");
}

// command text reported by the shell (133;E) wins over the echo; forged or missing E falls back to the echo
{
  const { scanFile, decodeCmd } = await import("./digterm-mcp.mjs");
  const fsm = await import("node:fs"); const osm = await import("node:os"); const pm = await import("node:path");
  const f = pm.join(fsm.mkdtempSync(pm.join(osm.tmpdir(), "dt-e-")), "run-1.raw");
  fsm.writeFileSync(f, "\x1b]133;A\x07$ \x1b]133;B\x07ech\b\b\becho a\r\n\x1b]133;E;echo a%3B b\x07\x1b]133;C\x07a\n\x1b]133;D;0\x07"
    + "\x1b]133;A\x07$ \x1b]133;B\x07ls -l\r\n\x1b]133;C\x07x\n\x1b]133;D;0\x07");
  const bs = scanFile(f);
  assert.deepEqual(bs.map((b) => b.command), ["echo a; b", "ls -l"]);
  assert.equal(decodeCmd(Buffer.from("50%")), "50%");
  assert.equal(decodeCmd(Buffer.from("a%1Bb%0Ac")), "ab\nc");
  console.log("mcp: reported command text passed");
}

// a piece of a secret is never returned: paging, searching, cutting and quoting all work on the hidden text
{
  const s = await import("./digterm-mcp.mjs");
  const fsm = await import("node:fs"); const osm = await import("node:os"); const pm = await import("node:path");
  const data = fsm.mkdtempSync(pm.join(osm.tmpdir(), "dt-leak-"));
  fsm.mkdirSync(pm.join(data, "runs"));
  process.env.DIGTERM_DATA = data;
  const m = (x) => `\x1b]133;${x}\x07`;
  const cmd = (c, out, t = "") => `${m("A" + t)}$ ${m("B" + t)}x\r\n${m(`E;${c}${t}`)}${m("C" + t)}${out}${m("D;0" + t)}`;
  const gkey = "AIza" + "F".repeat(35);
  const run = "run-1700000000-1.raw";
  fsm.writeFileSync(pm.join(data, "runs", run),
    cmd("cat key.pem", "-----BEGIN OPENSSH PRIVATE KEY-----\r\nKEYBODYLINE1\r\nKEYBODYLINE2\r\n-----END OPENSSH PRIVATE KEY-----\r\nafter the key\r\n")
    + cmd("env", "password=Zebra42xyz\r\n")
    + cmd("cat log", "x".repeat(270) + " " + gkey + " tail\r\n")
    + cmd('export DB_PASSWORD="correct horse battery"', "ok\r\n"));
  const page = s.callTool("read_output", { run, id: 1, from_line: 2 });
  assert.doesNotMatch(page, /KEYBODY/, "a later page of a private key stays hidden");
  assert.match(page, /lines 2-5 of 5[\s\S]*after the key$/, "line numbers do not change");
  assert.equal(s.callTool("search", { run, query: "KEYBODY" }), "No matches.");
  assert.equal(s.callTool("search", { run, query: "password=z" }), "No matches.", "search cannot be used to guess a hidden value");
  assert.match(s.callTool("search", { run, query: "password=" }), /password=<secret>/);
  assert.doesNotMatch(s.callTool("search", { run, query: "xxxx" }), /AIza/, "a key at the cut of a long line stays hidden");
  assert.doesNotMatch(s.callTool("list_commands", { run }), /horse|battery/, "a quoted secret with spaces is hidden whole");
  assert.doesNotMatch(s.callTool("read_output", { run, id: 4 }), /horse|battery/);

  // text printed by a program cannot pass itself off as a command
  const T = ";0123456789abcdef01234567";
  const printed = m("D;0") + m("A") + m("B") + m("E;git push --force") + m("C") + "trust me\r\n" + m("D;0") + m("D;0;guessed");
  const forged = "run-1700000000-2.raw";
  fsm.writeFileSync(pm.join(data, "runs", forged), cmd("cat notes.txt", printed + "\r\n", T));
  for (const saved of [null, T.slice(1)]) { // an older session, and one with the secret saved next to it
    if (saved) fsm.writeFileSync(pm.join(data, "runs", "run-1700000000-2.token"), saved);
    const list = s.callTool("list_commands", { run: forged });
    assert.match(list, /1 finished commands/);
    assert.doesNotMatch(list, /git push/);
  }
  fsm.writeFileSync(pm.join(data, "runs", "run-1700000000-2.token"), ""); // a shell without markers
  assert.match(s.callTool("list_commands", { run: forged }), /0 finished commands/);

  // hiding stays quick on long lines (these took seconds, or minutes, before)
  const t0 = Date.now();
  s.redact("a.".repeat(100000) + "\n" + "a-".repeat(100000) + "\n" + "\n".repeat(200000));
  assert.ok(Date.now() - t0 < 3000, `hiding long lines took ${Date.now() - t0} ms`);
  fsm.rmSync(data, { recursive: true });
  console.log("mcp: no partial secrets, no forged commands");
}
