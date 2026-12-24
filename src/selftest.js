// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// In-app self-test: exercises the real running app (backend, shell integration, viewer, dialogs, dictionary) so problems
// that only show on certain hardware, systems or compiled builds can be found and copied into a bug report.
// It never touches anything outside a throw-away folder it creates itself (dt-selftest-*), and it refuses commands
// that look destructive. Pure logic and the DOM only: main.js hands in everything else through `env`.
import { COMMANDS, searchCommands } from "./cmddict.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Second line of defence: nothing matching this is ever typed into a terminal by the self-test.
export const DANGEROUS = /(^|[\s;&|(])(shutdown|reboot|halt|poweroff|init\s+[06]|mkfs\S*|format|fdisk|diskpart|dd|sudo|su|Restart-Computer|Stop-Computer|Format-Volume|Clear-Disk|Remove-Partition)(\s|$|;)/i;

// Dictionary rows (first column) with a safe command to run for each shell: sh = bash/zsh, ps = PowerShell.
// They run inside the throw-away folder, which holds a.txt ("alpha", "beta") and a folder sub.
// Every dictionary row must be in RUN or in SKIP: a new row without a decision fails the test on purpose.
export const RUN = {
  "List files": { sh: "ls -la", ps: "Get-ChildItem", expect: /a\.txt/ },
  "Change folder": { sh: "cd sub && pwd && cd ..", ps: "Set-Location sub; (Get-Location).Path; Set-Location ..", expect: /sub/ },
  "Browse folders (Digterm)": { sh: "folder", ps: "folder", expect: /a\.txt/ },
  "Current folder": { sh: "pwd", ps: "(Get-Location).Path", expect: /dt-selftest-/ },
  "Show a file": { sh: "cat a.txt", ps: "Get-Content a.txt", expect: /alpha\s+beta/ },
  "First lines of a file": { sh: "head -n 1 a.txt", ps: "Get-Content a.txt -TotalCount 1", expect: /alpha/ },
  "Copy a file": { sh: "cp a.txt b.txt && cat b.txt", ps: "Copy-Item a.txt b.txt; Get-Content b.txt", expect: /beta/ },
  "Move or rename": { sh: "mv b.txt c.txt && ls c.txt", ps: "Move-Item b.txt c.txt; Get-ChildItem c.txt", expect: /c\.txt/ },
  "Delete a file": { sh: "rm c.txt && echo gone", ps: "Remove-Item c.txt; 'gone'", expect: /gone/ },
  "Delete a folder": { sh: "rm -r sub && echo gone", ps: "Remove-Item -Recurse sub; 'gone'", expect: /gone/ },
  "Make a folder": { sh: "mkdir -p x/y && ls x", ps: "New-Item -ItemType Directory x\\y | Out-Null; Get-ChildItem x", expect: /y/ },
  "Create an empty file": { sh: "touch e.txt && ls e.txt", ps: "New-Item e.txt | Out-Null; Get-ChildItem e.txt", expect: /e\.txt/ },
  "Search text in files": { sh: "grep -rn alpha .", ps: "Get-ChildItem -File -Recurse | Select-String -Pattern alpha", expect: /alpha/ },
  "Find files by name": { sh: "find . -name '*.txt'", ps: "Get-ChildItem -Recurse -Filter *.txt", expect: /a\.txt/ },
  "Where is a command": { sh: "which ls", ps: "Get-Command Get-Date", expect: /ls|Get-Date/ },
  "Clear the screen": { sh: "clear", ps: "Clear-Host", expect: null },
  "Print text": { sh: "echo hi", ps: "echo hi", expect: /hi/ },
  "Environment variable": { sh: "echo $HOME", ps: "$env:USERPROFILE", expect: /\S/ },
  "Set a variable": { sh: "export A=1; echo $A", ps: "$env:A = \"1\"; $env:A", expect: /1/ },
  "List processes": { sh: "ps aux | head -n 3", ps: "Get-Process | Select-Object -First 3", expect: /\S/ },
  "Stop a process": { sh: "sleep 30 & kill $!; echo stopped", ps: null, expect: /stopped/ },
  "Disk space": { sh: "df -h | head -n 3", ps: "Get-PSDrive | Select-Object -First 3", expect: /\S/ },
  "Memory use": { sh: "free -h", ps: "Get-CimInstance Win32_OperatingSystem | Select-Object -First 1", expect: /\S/ },
  "Network addresses": { sh: "ip a | head -n 5", ps: "Get-NetIPAddress | Select-Object -First 3", expect: /\S/ },
  "Network connections": { sh: "ss -tulpn | head -n 3", ps: "Get-NetTCPConnection | Select-Object -First 3", expect: /\S/ },
  "Ping": { sh: "ping -c 1 127.0.0.1", ps: "Test-Connection 127.0.0.1 -Count 1", expect: /\S/ },
  "Count lines": { sh: "wc -l a.txt", ps: "(Get-Content a.txt).Count", expect: /2/ },
  "Sort lines": { sh: "sort -r a.txt", ps: "Get-Content a.txt | Sort-Object -Descending", expect: /beta\s+alpha/ },
  "Compare files": { sh: "diff a.txt a.txt && echo same", ps: "Compare-Object (Get-Content a.txt) (Get-Content a.txt); 'same'", expect: /same/ },
  "Show command help": { sh: "help cd | head -n 2", ps: "Get-Help Get-Date | Select-Object -First 3", expect: /\S/ },
  "Read command history": { sh: "history | tail -n 1", ps: "Get-History | Select-Object -Last 1", expect: null },
  "Permissions": { sh: "chmod +x a.txt && ls -l a.txt", ps: null, expect: /a\.txt/ },
  "Join commands": { sh: "echo a && echo b", ps: "echo a; if ($?) { echo b }", expect: /a\s+b/ },
  "Loop: run a command N times": { sh: "for i in $(seq 3); do echo x; done", ps: "1..3 | ForEach-Object { echo x }", expect: /x\s+x\s+x/ },
  "Loop: count with the number": { sh: "for i in $(seq 1 3); do echo $i; done", ps: "foreach ($i in 1..3) { echo $i }", expect: /1\s+2\s+3/ },
  "Loop: for each file": { sh: "for f in *.txt; do echo \"$f\"; done", ps: "Get-ChildItem *.txt | ForEach-Object { echo $_.Name }", expect: /a\.txt/ },
  "Loop: for each line of a file": { sh: "while read -r line; do echo \"$line\"; done < a.txt", ps: "Get-Content a.txt | ForEach-Object { echo $_ }", expect: /alpha\s+beta/ },
  "Loop: repeat until it works": { sh: "until true; do sleep 2; done; echo ok", ps: "while (-not ($true)) { Start-Sleep 2 }; 'ok'", expect: /ok/ },
  "Who am I": { sh: "whoami", ps: "whoami", expect: /\S/ },
  "Today's date and time": { sh: "date", ps: "Get-Date", expect: /\d/ },
  "Make a .zip": { sh: "if command -v zip >/dev/null; then zip -rq a.zip x && ls a.zip; else echo no-zip-installed; fi", ps: "Compress-Archive x a.zip; Get-ChildItem a.zip", expect: /a\.zip|no-zip/ },
  "Unpack a .zip": { sh: "if command -v unzip >/dev/null && [ -f a.zip ]; then mkdir -p zo && unzip -q a.zip -d zo && ls zo; else echo no-unzip-or-zip; fi", ps: "Expand-Archive a.zip zo; Get-ChildItem zo", expect: /x|no-unzip/ },
  "Unpack a .tar.gz": { sh: "tar -czf t.tgz a.txt && mkdir -p to && tar -xzf t.tgz -C to && ls to", ps: "tar -czf t.tgz a.txt; New-Item -ItemType Directory to | Out-Null; tar -xzf t.tgz -C to; Get-ChildItem to", expect: /a\.txt/ },
  "Environment of the shell": { sh: "env | head -n 3", ps: "Get-ChildItem Env: | Select-Object -First 3", expect: /\S/ },
  "Computer name": { sh: "hostname", ps: "hostname", expect: /\S/ },
};
const CMD_ONLY = [
  "System version",
  "Search path for programs",
  "Text encoding (code page)",
  "Installed drivers",
  "Network addresses in detail",
  "Network card (MAC) addresses",
  "Devices on the local network",
  "Network statistics",
  "Connections as numbers",
  "Routing table",
  "Look up a name (DNS)",
  "DNS cache",
  "Trace the route to a host",
  "Trace the route with packet loss",
  "List drives",
  "Name (label) of a drive",
  "Rename a drive's label",
  "Free space on one drive",
  "File system of a drive",
  "Check a disk for errors",
  "File compression state",
  "Drive letter for a folder",
  "Partition tool help",
  "Folder tree",
  "File types and their programs",
  "Services of each process",
  "Running services",
  "All services",
  "Scheduled tasks",
  "Startup programs",
  "Files opened from the network",
  "Processor",
  "Computer maker and model",
  "Motherboard",
  "BIOS version",
  "Memory modules",
  "Power plans",
  "Sleep states",
  "What can wake the computer",
  "Speed test of CPU, memory, disk",
  "Group policy in effect",
  "Audit settings",
  "Boot entries",
  "Disk encryption state",
  "Verify system files",
  "Check the Windows image",
  "Event log names",
];
export const SKIP = {
  ...Object.fromEntries(CMD_ONLY.map((t) => [t, "only its Windows cmd command is tested (see the cmd group)"])),
  "Follow a file's end": "never ends (tail -f)",
  "Download a file": "needs the network",
  "Run as administrator": "needs administrator rights",
  "Edit a file": "opens an editor",
  "Open a file or folder": "opens another program",
  "Loop: forever, with a pause": "never ends",
  "Loop: repeat and show the result (watch)": "never ends",
  "Open a file in the viewer (Digterm)": "digterm command line is not installed in every setup",
  "Send output to the viewer (Digterm)": "needs the digterm command line",
  "Window that saves nothing (Digterm)": "opens a window",
  "Run after the current command (Digterm)": "a shortcut, not a shell command",
  "Type an install command (Digterm)": "a mouse action, not a shell command",
  "List what is in an archive (Digterm)": "a mouse action, not a shell command",
};

// Windows cmd commands: run through "cmd /c" from PowerShell on Windows. A second entry is the reason it is not run.
const WHY = {
  net: "needs the network",
  admin: "needs administrator rights",
  asks: "asks for a new name and changes the drive",
  disk: "partition tool, never started by the test",
  heavy: "benchmark: stresses the machine and needs administrator rights",
  screen: "clears the screen (Clear-Host is tested instead)",
};
export const WINDOWS_CMD = [
  ["ver"],
  ["hostname"],
  ["whoami"],
  ["date /t"],
  ["time /t"],
  ["systeminfo"],
  ["set"],
  ["path"],
  ["chcp"],
  ["driverquery /fo table"],
  ["ipconfig"],
  ["ipconfig /all"],
  ["getmac"],
  ["arp -a"],
  ["netstat -e"],
  ["netstat -s"],
  ["netstat -n"],
  ["netstat -r"],
  ["route print"],
  ["nslookup microsoft.com", WHY.net],
  ["ping 1.1.1.1", WHY.net],
  ["ping google.com", WHY.net],
  ["tracert google.com", WHY.net],
  ["pathping google.com", WHY.net],
  ["ipconfig /displaydns"],
  ["vol C:"],
  ["fsutil volume diskfree C:"],
  ["fsutil fsinfo volumeinfo C:"],
  ["fsutil fsinfo drives"],
  ["chkdsk C:", WHY.admin],
  ["compact /q C:\\Windows"],
  ["label C:", WHY.asks],
  ["mountvol"],
  ["subst"],
  ["diskpart /?", WHY.disk],
  ["tasklist"],
  ["tasklist /svc"],
  ["sc query"],
  ["sc query type= service state= all"],
  ["schtasks /query"],
  ["schtasks /query /fo table"],
  ["driverquery /fo list"],
  ["tasklist /fo table"],
  ["openfiles /query", WHY.admin],
  ["doskey /history"],
  ["wmic os get Caption,Version"],
  ["wmic cpu get name"],
  ["wmic computersystem get manufacturer,model"],
  ["wmic bios get smbiosbiosversion"],
  ["wmic memorychip get capacity,speed"],
  ["wmic logicaldisk get caption,size,freespace"],
  ["wmic process get name"],
  ["wmic service get name,state"],
  ["wmic startup get caption,command"],
  ["wmic baseboard get product,manufacturer"],
  ["powercfg /list"],
  ["powercfg /getactivescheme"],
  ["powercfg /a"],
  ["powercfg /lastwake"],
  ["powercfg /devicequery wake_armed"],
  ["winsat cpu", WHY.heavy],
  ["winsat mem", WHY.heavy],
  ["winsat disk -drive C", WHY.heavy],
  ["dir"],
  ["dir /a"],
  ["tree /a /f"],
  ["where cmd"],
  ["where powershell"],
  ["assoc"],
  ["ftype"],
  ["whoami /all"],
  ["gpresult /r"],
  ["auditpol /get /category:*", WHY.admin],
  ["bcdedit /enum", WHY.admin],
  ["manage-bde -status", WHY.admin],
  ["sfc /verifyonly", WHY.admin],
  ["DISM /Online /Cleanup-Image /CheckHealth", WHY.admin],
  ["wevtutil el"],
  ["cls", WHY.screen],
  ["help"],
];
// a chain of read-only commands in one line, as people paste them
export const CMD_CHAIN = "ver & hostname & whoami & date /t & time /t & getmac & ipconfig & arp -a & netstat -e & netstat -s & route print & tasklist & sc query & powercfg /list & vol C: & fsutil volume diskfree C: & driverquery /fo table";
const CMD_EXIT_OK = { help: [0, 1] }; // cmd's help ends with 1 even when it works
const CMD_MAY_PRINT_NOTHING = new Set(["doskey /history", "subst"]);
const NEEDS_ADMIN = /denied|administrator|privilege|elevat|zavrnjen|skrbni/i;

// the rows of one cell that lists several commands
export const cellCommands = (cell) => cell.split(/\s{2}(?:or|and)\s{2}/).map((c) => c.trim());

// Large output: the same shape on both kinds of shell.
const BIG = { sh: (n) => `seq 1 ${n}`, ps: (n) => `1..${n}` };

export function formatReport(header, results, errors) {
  const mark = { pass: "PASS", fail: "FAIL", skip: "skip", run: "…" };
  const lines = [...header, ""];
  let group = "";
  for (const r of results) {
    if (r.group !== group) { group = r.group; lines.push(`## ${group}`); }
    lines.push(`${mark[r.status] ?? r.status}  ${r.name}${r.detail ? `: ${r.detail}` : ""}${r.ms >= 50 ? ` (${r.ms} ms)` : ""}`);
  }
  const n = (s) => results.filter((r) => r.status === s).length;
  lines.push("", `Result: ${n("pass")} passed, ${n("fail")} failed, ${n("skip")} skipped`);
  if (errors.length) lines.push("", "Uncaught errors seen while testing:", ...errors.map((e) => `  ${e}`));
  return lines.join("\n");
}

// env: invoke, IS_WIN, shellKind ("posix" | "powershell" | "cmd"), version, userAgent, prefs,
//   newTempTab(), closeTab(tab), addPane(tab), closePane(pane), selectTab(tab), tabs(), openDialog helpers: dialogs [[name, open]],
//   closeDialog(), openAnalyze(block), toggleOverview(on), zoomAll(delta), setTheme(t), stopped(), options {shell, stress}
// report(entry) is called whenever a step starts or ends.
export async function runSelfTest(env, report) {
  const results = [];
  const errors = [];
  const onError = (e) => errors.push(String(e?.message || e?.reason?.message || e?.reason || e));
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onError);
  const t0 = performance.now();
  const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
  const step = async (group, name, fn) => {
    if (env.stopped()) return;
    const entry = { group, name, status: "run", detail: "", ms: 0 };
    results.push(entry);
    report(entry);
    const start = performance.now();
    const seen = errors.length;
    try {
      const r = await fn();
      if (r && r.skip) { entry.status = "skip"; entry.detail = r.skip; }
      else { entry.status = "pass"; entry.detail = typeof r === "string" ? r : ""; }
    } catch (e) {
      entry.status = "fail";
      entry.detail = e?.message ?? String(e);
    }
    if (errors.length > seen && entry.status === "pass") { entry.status = "fail"; entry.detail = `uncaught error: ${errors.slice(seen).join(" | ")}`; }
    entry.ms = Math.round(performance.now() - start);
    report(entry);
  };
  const waitFor = async (fn, ms, what) => {
    const from = Date.now();
    for (;;) {
      if (env.stopped()) throw new Error("stopped");
      const v = await fn();
      if (v) return v;
      if (Date.now() - from > ms) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
      await sleep(40);
    }
  };
  const tempTabs = [];
  const original = { tab: env.activeTab() };
  let clipboardBefore = null;
  let lag = 0;
  let lastTick = performance.now();
  const lagTimer = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - lastTick - 50); lastTick = now; }, 50);

  // one terminal, driven by typing into it and reading the finished blocks it reports
  const openShell = async () => {
    const tab = await env.newTempTab();
    tempTabs.push(tab);
    const pane = tab.panes[0];
    ok(pane && pane.id !== null, "the terminal did not start");
    // the shell is ready when it has shown a prompt and stopped printing (PowerShell can pause while still loading)
    let last = -1, same = 0;
    await waitFor(async () => {
      const n = await env.invoke("session_len", { id: pane.id }).catch(() => null);
      if (n > 0 && n === last) same++; else { same = 0; last = n; }
      return same >= 8 && pane.prompted;
    }, 60000, "the shell to start and show a prompt");
    return {
      pane,
      tab,
      async run(text, timeout = 15000, readOutput = true) {
        if (DANGEROUS.test(text)) throw new Error(`refused: "${text.slice(0, 60)}" looks destructive`);
        const n = pane.blocks.length;
        await env.invoke("pty_write", { id: pane.id, data: `${text}\r` });
        await waitFor(() => pane.blocks.length > n, timeout, `"${text.slice(0, 50)}" to finish (no command block appeared)`);
        const b = pane.blocks[n];
        let out = "";
        if (readOutput) out = String(await env.invoke("read_block", { session: b.session, start: b.start, end: b.end })).replace(/\r/g, "");
        return { b, out };
      },
    };
  };

  try {
    // ------------------------------------------------------------------ environment and backend
    await step("Environment", "Clipboard: copy, then read back through the backend (paste path)", async () => {
      clipboardBefore = await env.invoke("clipboard_read").catch(() => null);
      const mark = `digterm-selftest-${Date.now()}`;
      await navigator.clipboard.writeText(mark);
      const back = await env.invoke("clipboard_read");
      ok(back === mark, `wrote one text, the backend read back ${JSON.stringify(String(back).slice(0, 40))}`);
    });
    await step("Environment", "Backend answers (home folder, system info, isolation)", async () => {
      const home = await env.invoke("home_dir");
      ok(typeof home === "string" && home.length > 0, "home_dir gave nothing");
      const info = await env.invoke("system_info");
      ok(Array.isArray(info) && info.length > 0, "system_info gave nothing");
      await env.invoke("is_isolated");
      return `${info.map((r) => r.join("=")).slice(0, 3).join(", ")}`;
    });
    await step("Environment", "Files: path_info tells a folder from a file", async () => {
      const home = await env.invoke("home_dir");
      const [r] = await env.invoke("path_info", { names: ["."], cwd: home });
      ok(r && r.kind === "dir", `expected a folder, got ${JSON.stringify(r)}`);
    });
    await step("Environment", "History: saved sessions can be listed", async () => {
      const runs = await env.invoke("list_runs");
      ok(Array.isArray(runs), "list_runs did not return a list");
      await env.invoke("runs_usage");
      return `${runs.length} sessions`;
    });
    await step("Environment", "Compiled code: Rust self-check (scanner, text cleaning, index, base64)", async () => {
      const rows = await env.invoke("backend_selftest");
      ok(Array.isArray(rows) && rows.length > 5, "the Rust self-check returned nothing");
      const bad = rows.filter((r) => !r[1]);
      ok(!bad.length, bad.map((r) => `${r[0]}${r[2] ? ` (${r[2]})` : ""}`).join("; "));
      return `${rows.length} checks`;
    });

    // ------------------------------------------------------------------ windows, dialogs, preferences
    for (const [name, open] of env.dialogs) {
      await step("Dialogs", `${name} opens and closes`, async () => {
        open();
        const host = document.getElementById("dialog-host");
        await waitFor(() => !host.hidden && host.textContent.trim().length > 3, 2000, "the dialog to open (or it is empty)");
        env.closeDialog();
        ok(host.hidden, "the dialog did not close");
      });
    }
    await step("Dialogs", "Preferences: every checkbox and list can be changed and put back", async () => {
      env.dialogs.find(([n]) => n === "Preferences")[1]();
      await sleep(60);
      const host = document.getElementById("dialog-host");
      let n = 0;
      for (const box of host.querySelectorAll("input[type=checkbox]")) {
        for (let i = 0; i < 2; i++) { box.checked = !box.checked; box.dispatchEvent(new window.Event("change", { bubbles: true })); await sleep(5); }
        n++;
      }
      for (const sel of host.querySelectorAll("select")) {
        const first = sel.value;
        for (const o of [...sel.options]) { sel.value = o.value; sel.dispatchEvent(new window.Event("change", { bubbles: true })); await sleep(5); n++; }
        sel.value = first;
        sel.dispatchEvent(new window.Event("change", { bubbles: true }));
      }
      env.closeDialog();
      return `${n} settings toggled`;
    });
    await step("Dialogs", "Menu opens, its sections fold and unfold", async () => {
      const btn = document.getElementById("menu-btn");
      btn.click();
      await sleep(40);
      const menu = document.getElementById("menu");
      ok(!menu.hidden && menu.querySelectorAll("button").length > 5, "the menu did not open");
      const heads = [...menu.children].filter((c) => c.tagName === "BUTTON" && /^[▸▾]/.test(c.textContent));
      for (const h of heads) { h.click(); await sleep(5); h.click(); await sleep(5); }
      btn.click();
      return `${heads.length} sections`;
    });
    await step("Dialogs", "Theme and zoom: light, dark, zoom in and out, then back", async () => {
      const theme = env.prefs.theme;
      for (const t of ["light", "dark", theme]) { env.setTheme(t); await sleep(20); }
      const font = env.prefs.font;
      for (let i = 0; i < 3; i++) { env.zoomAll(1); await sleep(10); }
      for (let i = 0; i < 6; i++) { env.zoomAll(-1); await sleep(10); }
      env.zoomAll(font - env.prefs.font);
    });

    // ------------------------------------------------------------------ the command dictionary
    await step("Dictionary", "Every row has a task and three non-empty columns", async () => {
      const bad = COMMANDS.filter((r) => r.length !== 4 || r.some((c) => !String(c).trim()));
      ok(!bad.length, `incomplete rows: ${bad.map((r) => r[0]).join(", ")}`);
      const titles = COMMANDS.map((r) => r[0]);
      const dup = titles.filter((t, i) => titles.indexOf(t) !== i);
      ok(!dup.length, `duplicate rows: ${dup.join(", ")}`);
      return `${COMMANDS.length} rows`;
    });
    await step("Dictionary", "The dialog shows every row and its search filters", async () => {
      env.dialogs.find(([n]) => n === "Linux / Windows commands")[1]();
      await sleep(60);
      const host = document.getElementById("dialog-host");
      const rows = () => host.querySelectorAll("table.dict tr").length - 1;
      ok(rows() === COMMANDS.length, `shows ${rows()} of ${COMMANDS.length} rows`);
      const q = host.querySelector(".dict-search");
      q.value = "loop";
      q.dispatchEvent(new window.Event("input", { bubbles: true }));
      await sleep(30);
      ok(rows() === searchCommands("loop").length && rows() >= 6, `search "loop" shows ${rows()} rows`);
      q.value = "zzzz-no-such-command";
      q.dispatchEvent(new window.Event("input", { bubbles: true }));
      await sleep(30);
      ok(rows() === 0, "a search with no match should show no rows");
      env.closeDialog();
    });
    await step("Dictionary", "Every listed Windows command is in the cmd column", async () => {
      const have = new Set(COMMANDS.flatMap((r) => cellCommands(r[2])));
      const missing = WINDOWS_CMD.map(([c]) => c).filter((c) => !have.has(c));
      ok(!missing.length, `not in the dictionary: ${missing.join(", ")}`);
      const danger = WINDOWS_CMD.filter(([c, why]) => !why && DANGEROUS.test(c)).map(([c]) => c);
      ok(!danger.length && !DANGEROUS.test(CMD_CHAIN), `safety rule blocks: ${danger.join(", ") || "the chain"}`);
      return `${WINDOWS_CMD.length} commands`;
    });
    await step("Dictionary", "Every row has a test or a reason to skip it", async () => {
      const missing = COMMANDS.map((r) => r[0]).filter((t) => !(t in RUN) && !(t in SKIP));
      ok(!missing.length, `no decision for: ${missing.join(", ")}`);
      const stale = [...Object.keys(RUN), ...Object.keys(SKIP)].filter((t) => !COMMANDS.some((r) => r[0] === t));
      ok(!stale.length, `the test lists rows that are gone: ${stale.join(", ")}`);
      const danger = Object.entries(RUN).flatMap(([t, v]) => [v.sh, v.ps].filter(Boolean).filter((c) => DANGEROUS.test(c)).map(() => t));
      ok(!danger.length, `safety rule blocks: ${danger.join(", ")}`);
    });

    // ------------------------------------------------------------------ the viewer, on text from memory
    await step("Viewer", "Opens text, folds every way, searches, jumps, switches Raw/Formatted, closes", async () => {
      const lines = [];
      for (let i = 0; i < 4000; i++) {
        lines.push(i % 7 === 0 ? `2026-12-01 10:${String(i % 60).padStart(2, "0")}:00 ERROR something failed ${i}` : i % 5 === 0 ? `WARN slow ${i}` : `item ${i % 13} ok`);
      }
      lines.push("x".repeat(30000));
      env.openAnalyze({ label: "Self-test text", importText: lines.join("\n") });
      const root = await waitFor(() => { const r = document.getElementById("analyze"); return r && /lines/.test(r.querySelector(".an-count")?.textContent || "") ? r : null; }, 10000, "the viewer to open");
      const mode = root.querySelector(".an-mode");
      let n = 0;
      for (const o of [...mode.options]) {
        mode.value = o.value;
        mode.dispatchEvent(new window.Event("change", { bubbles: true }));
        await sleep(120);
        ok(document.getElementById("analyze") === root, `the viewer vanished after choosing "${o.textContent}"`);
        n++;
      }
      mode.value = "off";
      mode.dispatchEvent(new window.Event("change", { bubbles: true }));
      await sleep(80);
      const search = root.querySelector(".an-search");
      search.value = "ERROR";
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await sleep(250);
      const matches = (root.querySelector(".an-matches")?.textContent || "").trim();
      const go = root.querySelector(".an-goto");
      go.value = "3000";
      go.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await sleep(100);
      for (const label of ["Raw", "Formatted"]) {
        [...root.querySelectorAll("button")].find((b) => b.textContent.trim() === label)?.click();
        await sleep(80);
      }
      root.querySelector(".an-next-err")?.click();
      await sleep(80);
      root.querySelector(".an-close").click();
      await sleep(80);
      ok(!document.getElementById("analyze"), "the viewer did not close");
      return `${n} folding modes; search shows "${matches}"`;
    });
    await step("Viewer", "Backend: open, read lines, search, fold, patterns, lengths, close", async () => {
      const text = Array.from({ length: 5000 }, (_, i) => `row ${i % 50} value ${i}`).join("\n");
      const view = 910001;
      const total = await env.invoke("analyze_open_text", { text, view });
      ok(total === 5000, `opened ${total} lines instead of 5000`);
      const some = await env.invoke("analyze_lines", { from: 2500, count: 3, view });
      ok(some.length === 3 && some[0] === "row 0 value 2500", `wrong lines: ${JSON.stringify(some)}`);
      const hits = await env.invoke("analyze_search", { query: "value 4999", caseSensitive: false, view });
      ok(hits.length === 1 && hits[0] === 4999, `search found ${JSON.stringify(hits)}`);
      for (const mode of ["exact", "numbers", "fields", "blocks", "blocks-numbers", "minutes"]) await env.invoke("analyze_groups", { mode, view });
      await env.invoke("analyze_patterns", { view });
      await env.invoke("analyze_lengths", { view });
      await env.invoke("analyze_close", { view });
    });

    // ------------------------------------------------------------------ the real shell
    const kind = env.shellKind;
    const shellSteps = env.options.shell;
    let sh = null;
    let shellDead = "";
    const sub = (id) => (kind === "powershell" ? "ps" : "sh");
    if (!shellSteps) {
      results.push({ group: "Shell", name: "Shell tests", status: "skip", detail: "switched off in the options", ms: 0 });
      report(results.at(-1));
    } else if (kind === "cmd") {
      results.push({ group: "Shell", name: "Shell tests", status: "skip", detail: "cmd.exe sends no command markers; choose PowerShell in Preferences to test the command list", ms: 0 });
      report(results.at(-1));
    } else {
      await step("Shell", "A temporary terminal starts and shows its first prompt", async () => {
        sh = await openShell();
        return `session ${sh.pane.id}`;
      });
      if (!sh) shellDead = "the terminal did not start";
      let dir = "";
      const S = sub();
      const t = (cmdText) => (S === "ps" ? cmdText.ps : cmdText.sh);
      if (!shellDead) {
        await step("Shell", "A command makes a block with its text, exit code and output", async () => {
          const { b, out } = await sh.run("echo digterm-selftest-1");
          ok(b.exit === 0, `exit code ${b.exit}`);
          ok(/digterm-selftest-1/.test(out), `output was ${JSON.stringify(out.slice(0, 80))}`);
          ok(b.command && b.command.includes("echo digterm-selftest-1"), `the shell did not report the command text (133;E): ${JSON.stringify(b.command)}`);
          ok(b.lines === 1, `output counted as ${b.lines} lines instead of 1 (an empty first line?)`);
        });
        await step("Shell", "A failing command reports its exit code", async () => {
          const { b } = await sh.run(S === "ps" ? "cmd /c exit 3" : "sh -c 'exit 3'");
          ok(b.exit === 3, `exit code ${b.exit}, expected 3`);
        });
        await step("Shell", "Text with quotes, a semicolon, a percent sign and non-ASCII is reported exactly", async () => {
          const text = S === "ps" ? "echo 'a;b %41 héllo ✓'" : "echo 'a;b %41 héllo ✓'";
          const { b, out } = await sh.run(text);
          ok(b.command === text, `reported ${JSON.stringify(b.command)}`);
          ok(out.includes("héllo ✓"), `output was ${JSON.stringify(out.slice(0, 60))}`);
        });
        await step("Shell", "UTF-8 letters such as ŠČŽ come out unchanged", async () => {
          const letters = "ŠČŽ šćž đ";
          const { b, out } = await sh.run(`echo '${letters}'`);
          ok(out.includes(letters), `output was ${JSON.stringify(out.slice(0, 60))}`);
          ok(b.command === `echo '${letters}'`, `reported ${JSON.stringify(b.command)}`);
        });
        await step("Shell", "Several lines of output are counted", async () => {
          const { b } = await sh.run(S === "ps" ? "1..5" : "seq 1 5");
          ok(b.lines === 5, `${b.lines} lines instead of 5`);
        });
        await step("Shell", "Sandbox folder for the dictionary tests", async () => {
          const setup = S === "ps"
            ? "$d = Join-Path $env:TEMP ('dt-selftest-' + [guid]::NewGuid().ToString('N').Substring(0,8)); New-Item -ItemType Directory $d | Out-Null; Set-Location $d; Set-Content a.txt 'alpha','beta'; New-Item -ItemType Directory sub | Out-Null; (Get-Location).Path"
            : "d=$(mktemp -d -t dt-selftest-XXXXXX) && cd \"$d\" && printf 'alpha\\nbeta\\n' > a.txt && mkdir sub && pwd";
          const { b, out } = await sh.run(setup);
          ok(b.exit === 0 && /dt-selftest-/.test(out), `could not make the folder: ${out.slice(0, 120)}`);
          dir = out.trim();
        });
      }
      // every dictionary row that can be run safely, run here
      for (const row of COMMANDS) {
        const title = row[0];
        if (CMD_ONLY.includes(title)) continue; // shown in the cmd group below
        if (title in SKIP) { results.push({ group: "Dictionary (run in the shell)", name: title, status: "skip", detail: SKIP[title], ms: 0 }); report(results.at(-1)); continue; }
        const spec = RUN[title];
        if (!spec) continue; // the "every row has a decision" step reports this
        await step("Dictionary (run in the shell)", title, async () => {
          if (shellDead || !dir) return { skip: "no sandbox folder" };
          const text = t(spec);
          if (!text) return { skip: S === "ps" ? "no PowerShell version tested" : "no Linux version tested" };
          const { b, out } = await sh.run(text, 25000);
          ok(b.exit === 0, `exit ${b.exit} for: ${text.slice(0, 80)} -> ${out.trim().slice(0, 100)}`);
          if (spec.expect) ok(spec.expect.test(out), `output ${JSON.stringify(out.trim().slice(0, 100))} for: ${text.slice(0, 80)}`);
        });
      }
      // the Windows cmd column, through cmd.exe
      const CMD_GROUP = "Windows cmd commands (run through cmd /c)";
      if (S !== "ps") {
        results.push({ group: CMD_GROUP, name: `${WINDOWS_CMD.length} commands`, status: "skip", detail: "Windows only", ms: 0 });
        report(results.at(-1));
      } else {
        for (const [command, why] of [...WINDOWS_CMD, [CMD_CHAIN]]) {
          if (why) { results.push({ group: CMD_GROUP, name: command, status: "skip", detail: why, ms: 0 }); report(results.at(-1)); continue; }
          await step(CMD_GROUP, command === CMD_CHAIN ? "Read-only commands chained with &" : command, async () => {
            if (shellDead || !dir) return { skip: "no sandbox folder" };
            const call = `cmd /c '${command}'`;
            const text = command.startsWith("wmic ") ? `if (Get-Command wmic -ErrorAction SilentlyContinue) { ${call} } else { 'NOT-INSTALLED' }` : call;
            const { b, out } = await sh.run(text, 60000);
            if (/^\s*NOT-INSTALLED\s*$/.test(out)) return { skip: "WMIC is not installed on this Windows" };
            const fine = (CMD_EXIT_OK[command] ?? [0]).includes(b.exit);
            if (!fine && NEEDS_ADMIN.test(out)) return { skip: "needs administrator rights here" };
            ok(fine, `exit ${b.exit}: ${out.trim().slice(0, 100)}`);
            if (!CMD_MAY_PRINT_NOTHING.has(command)) ok(out.trim(), "printed nothing");
          });
        }
      }
      if (!shellDead) {
        // large output and the viewer's backend on it
        const bigN = 100000;
        let big = null;
        await step("Large output", `${bigN.toLocaleString()} lines are captured`, async () => {
          const r = await sh.run(S === "ps" ? BIG.ps(bigN) : BIG.sh(bigN), 90000, false);
          ok(r.b.exit === 0, `exit ${r.b.exit}`);
          ok(r.b.lines >= bigN && r.b.lines <= bigN + 2, `${r.b.lines} lines`);
          big = r.b;
          return `${r.b.lines} lines`;
        });
        await step("Large output", "The viewer's backend reads, searches and folds it", async () => {
          if (!big) return { skip: "no big output" };
          const view = 910002;
          const total = await env.invoke("analyze_open", { session: big.session, start: big.start, end: big.end, view });
          ok(total >= bigN, `opened ${total} lines`);
          const mid = await env.invoke("analyze_lines", { from: 50000, count: 2, view });
          ok(mid.some((l) => l.trim() === "50001" || l.trim() === "50000"), `middle lines ${JSON.stringify(mid)}`);
          const hits = await env.invoke("analyze_search", { query: "99999", caseSensitive: false, view });
          ok(hits.length >= 1, "searching for 99999 found nothing");
          await env.invoke("analyze_groups", { mode: "numbers", view });
          await env.invoke("analyze_close", { view });
        });
        await step("Large output", "The viewer opens the block and scrolls to the end", async () => {
          if (!big) return { skip: "no big output" };
          env.openAnalyze({ session: big.session, id: big.id, label: "Self-test big output", start: big.start, end: big.end });
          const root = await waitFor(() => { const r = document.getElementById("analyze"); return r && /lines/.test(r.querySelector(".an-count")?.textContent || "") ? r : null; }, 15000, "the viewer to open");
          const go = root.querySelector(".an-goto");
          go.value = "99990";
          go.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await sleep(300);
          root.querySelector(".an-close").click();
          await sleep(100);
          ok(!document.getElementById("analyze"), "the viewer did not close");
        });
      }
      if (!shellDead) {
        await step("Shell", "Cleanup of the sandbox folder", async () => {
          const clean = S === "ps"
            ? "Set-Location ~; if ($d -like '*dt-selftest-*') { Remove-Item -Recurse -Force $d; 'cleaned' }"
            : "cd \"$HOME\" && case \"$d\" in */dt-selftest-*) rm -rf -- \"$d\" && echo cleaned;; esac";
          const { out } = await sh.run(clean);
          ok(/cleaned/.test(out), `the folder was not removed: ${out.slice(0, 100)}`);
        });
      }

      // ------------------------------------------------------------------ stress
      if (env.options.stress && !shellDead) {
        await step("Stress", "Four more terminals at once, each printing 30,000 lines", async () => {
          lag = 0;
          const many = await Promise.all([1, 2, 3, 4].map(() => openShell()));
          const runs = await Promise.all(many.map((m) => m.run(S === "ps" ? "1..30000" : "seq 1 30000", 90000, false)));
          for (const r of runs) ok(r.b.lines >= 30000 && r.b.exit === 0, `a terminal ended with ${r.b.lines} lines, exit ${r.b.exit}`);
          return `slowest pause of the window: ${Math.round(lag)} ms`;
        });
        await step("Stress", "The window stayed responsive (no pause over 3 s)", async () => {
          ok(lag < 3000, `the window froze for ${Math.round(lag)} ms`);
          return `${Math.round(lag)} ms`;
        });
        await step("Stress", "Panes: split five times and close them again", async () => {
          const tab = sh.tab;
          env.selectTab(tab);
          const added = [];
          for (let i = 0; i < 5; i++) added.push(await env.addPane(tab));
          await sleep(200);
          for (const p of added) { env.closePane(p); await sleep(30); }
          ok(tab.panes.length === 1, `${tab.panes.length} panes left, expected 1`);
        });
        await step("Stress", "Overview and tab bar: toggled 20 times", async () => {
          for (let i = 0; i < 20; i++) { env.toggleOverview(true); await sleep(10); env.toggleOverview(false); await sleep(10); }
        });
        await step("Stress", "Menu: opened and closed 100 times", async () => {
          const btn = document.getElementById("menu-btn");
          for (let i = 0; i < 100; i++) { btn.click(); await sleep(2); btn.click(); }
          await sleep(20);
        });
      }
    }
  } finally {
    clearInterval(lagTimer);
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onError);
    for (const tab of tempTabs) { try { env.closeTab(tab); } catch {} }
    try { if (original.tab) env.selectTab(original.tab); } catch {}
    if (clipboardBefore) { try { await navigator.clipboard.writeText(clipboardBefore); } catch {} }
  }
  const header = [
    `Digterm self-test, version ${env.version}`,
    `Platform: ${env.userAgent}`,
    `Shell: ${env.shellKind}; took ${Math.round((performance.now() - t0) / 1000)} s`,
  ];
  return { results, errors, text: formatReport(header, results, errors) };
}
