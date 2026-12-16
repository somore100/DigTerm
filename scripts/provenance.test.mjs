// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Tests for scripts/provenance.mjs: where headers go, that notices are kept, and that applying twice changes nothing.
import { inspect, headerLines } from "./provenance.mjs";

const cfg = { project: "P", author: "me", year: "2027", url: "https://example.com/p", license: "MIT", skipDirs: [] };
const bad = [];
const check = (c, m) => { if (!c) bad.push(m); };
const apply = (content, file) => { const r = inspect(content, file, cfg); return r.text ?? content; };

// each kind of file gets its header in the right place and keeps the rest
const js = apply("import x from 'x';\n", "a.js");
check(js.startsWith("// P: https://example.com/p\n// SPDX-FileCopyrightText: 2027 me\n// SPDX-License-Identifier: MIT\n\nimport"), "js header at the top, blank line, then code");
check(apply("#!/usr/bin/env node\nx\n", "a.mjs").split("\n").slice(0, 2).join("|") === "#!/usr/bin/env node|// P: https://example.com/p", "a shebang stays first");
check(apply("#![cfg_attr(a)]\nfn main() {}\n", "main.rs").startsWith("// P:"), "a Rust inner attribute is not a shebang");
check(apply("<!doctype html>\n<html></html>\n", "a.html").startsWith("<!doctype html>\n<!--\n  P: https://example.com/p"), "html: doctype first, then the comment");
check(apply("body {}\n", "a.css").startsWith("/*\n * P: https://example.com/p\n * SPDX-FileCopyrightText: 2027 me\n * SPDX-License-Identifier: MIT\n */\n"), "css block comment");
check(apply("name: x\n", "w.yml").startsWith("# P: https://example.com/p"), "yaml uses #");
check(apply("# coding: utf-8\nx = 1\n", "a.py").split("\n")[1] === "# P: https://example.com/p", "python: after the encoding line");
check(apply("export A=1\n", "zshenv").startsWith("# P:"), "zshenv is recognised by name");
check(inspect("{}", "a.json", cfg).status === "skip", "json cannot hold a comment: skipped");

// a description comment that follows stays untouched, and a second run changes nothing
const described = "// What this file does.\nconst a = 1;\n";
const once = apply(described, "a.js");
check(once.includes("\n\n// What this file does.\nconst a = 1;\n"), "the file's own comment is kept");
check(inspect(once, "a.js", cfg).status === "ok", "applying again finds nothing to do");

// a changed setting updates the header in place
const newer = { ...cfg, year: "2028" };
const upd = inspect(once, "a.js", newer);
check(upd.status === "outdated" && upd.text.includes("2028 me") && !upd.text.includes("2027") && upd.text.endsWith("const a = 1;\n"), "a new year replaces the header and nothing else");
const noLic = inspect(once, "a.js", { ...cfg, license: null });
check(noLic.status === "outdated" && !noLic.text.includes("License"), "without a licence the licence line goes away");
check(!headerLines({ ...cfg, license: null }).some((l) => l.includes("License")), "no licence line when no licence is chosen");

// someone else's notice is never touched
for (const text of ["// Copyright (c) 2019 Someone Else\nx\n", "/* Licensed under the Apache License */\nx\n", "// SPDX-License-Identifier: GPL-3.0\nx\n", "# (c) Somebody\nx\n"]) {
  check(inspect(text, text.startsWith("#") ? "a.py" : "a.js", cfg).status === "foreign", `foreign notice kept: ${text.split("\n")[0]}`);
}
// Windows line endings are kept
check(apply("a\r\nb\r\n", "a.js").includes("\r\n") && !/[^\r]\n/.test(apply("a\r\nb\r\n", "a.js")), "CRLF files stay CRLF");

if (bad.length) { console.error(`provenance test FAILED:\n- ${bad.join("\n- ")}`); process.exit(1); }
console.log("provenance test passed");
