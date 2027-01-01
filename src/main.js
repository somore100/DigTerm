// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion, getName, getTauriVersion } from "@tauri-apps/api/app";
import { installCandidates, ARCHIVE } from "./install.js";
import { runCommand, runnableSelection } from "./runfile.js";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openAnalyze, finishFollow } from "./analyze.js";
import { maskCopy, loadMask, saveMask, copyLater } from "./mask.js";
import { loadLaunchers, saveLaunchers, normalize, PALETTE, WHERE, inputParts, quoteValue } from "./launchers.js";
import { loadTriggers, saveTriggers, normalizeTrigger, Watcher } from "./triggers.js";
import { PRESETS, platformOf, presetCommands, presetAsButton } from "./presets.js";
import { renderCompare } from "./compare.js";
import { runSelfTest } from "./selftest.js";
import { parseLines, startDelayMs } from "./batch.js";
import { suggest, LEVELS } from "./suggest.js";
import { COLUMNS, searchCommands } from "./cmddict.js";
import { commandsFile, loadCommands, normalizeCommand, saveCommands } from "./mycommands.js";
import { toast, copiedToast } from "./toast.js";
import { showContextMenu } from "./ctxmenu.js";
import { renderFeedbackForm } from "./feedback.js";
import { cwdForLine } from "./folders.js";
import { quotePath, cleanPaste } from "./shelltext.js";
import feedbackConfig from "../feedback.json"; // {to, endpoint}: the relay address is configuration, never a secret

const $ = (id) => document.getElementById(id);

// Isolated window (started with --isolated): starts from scratch and saves nothing. Settings, buttons and the like
// are kept only in memory, and the backend keeps history and layout in a temporary folder that is removed on exit.
const ISOLATED = await invoke("is_isolated").catch(() => false);
if (ISOLATED) {
  const mem = new Map();
  Storage.prototype.getItem = (k) => (mem.has(String(k)) ? mem.get(String(k)) : null);
  Storage.prototype.setItem = (k, v) => { mem.set(String(k), String(v)); };
  Storage.prototype.removeItem = (k) => { mem.delete(String(k)); };
  Storage.prototype.clear = () => mem.clear();
  document.body.classList.add("isolated");
  document.title = "Digterm (isolated)";
  getCurrentWindow().setTitle("Digterm (isolated: nothing is saved)").catch(() => {});
}

// ---------------------------------------------------------------- preferences

const FONT_DEFAULT = 14;
const PREF_DEFAULTS = {
  restoreDirs: true,
  font: FONT_DEFAULT,
  theme: "dark", // auto | light | dark
  tabTitle: "folder", // folder | short | full
  scrollback: 5000,
  commandsHidden: false,
  autoSize: false, // smaller text when there are more terminals in a tab
  copyMode: "output", // output | command
  splitByEntry: true, // Analyze opens one command (true) or the whole run (false)
  winShell: "powershell", // Windows: "powershell" (ls works, command blocks) or "cmd" (the command prompt)
  closeAsk: true, // closing a tab or pane while a command runs asks first: stop it, or keep it running in the background
  ownScope: false, // Linux: each new terminal's shell runs in its own systemd scope, so the system's memory killer can stop it without stopping Digterm
  tempFirst: false, // new tabs start temporary (nothing kept) until their Keep button is pressed
  noPager: false, // new terminals get PAGER=cat (and git's, systemd's): journalctl, git log, systemctl status print straight out instead of opening `less`
  pkgClick: true, // right Ctrl+click a package name in an install command types that command (you press Enter)
  folderLinks: true, // Ctrl+click a folder name in the output to cd into it
  buttonsShown: false, // the colour buttons strip on the left
  autoFix: "off", // off | passive (offer a fix after "command not found") | prefill (type it, you press Enter) | aggressive (run it when sure and harmless)
  autoFixLevel: "medium", // high | medium | low: how sure a suggestion must be
  alwaysOnTop: false, // keep the window above other windows
  screenReader: false, // xterm's screen reader support (off: it slows down large output)
  simpleAsked: false, // the first-launch question about Simple mode was answered (or Simple mode was switched by hand)
  plainMenu: false, // the menu lists every item at once instead of folding sections
  simpleMode: false, // hide the extras (colour buttons, queue buttons, multi-select, automation menu items); shortcuts keep working
  copyStyle: "terminal", // terminal: Ctrl+Shift+C/V only (Ctrl+C interrupts) | windows: Ctrl+C copies when text is selected, Ctrl+V pastes
  newestBottom: false, // Commands list: newest on top (true = first command on top, newest at the bottom, list follows the bottom)
  cleanAge: 0, // autoclean by time: delete closed output older than this many cleanUnit; 0 = never
  cleanUnit: "day", // minute | hour | day | month | year
  cleanMaxMb: 0, // autoclean by size: keep saved output under this many MB; 0 = no limit
  compressAge: 0, // autocompress: gzip closed output older than this many compressUnit; 0 = never
  compressUnit: "day",
  compressMaxMb: 0, // autocompress by size: pack the oldest until uncompressed output is under this many MB; 0 = no limit
  histHideEmpty: false, // History: hide sessions with no recorded commands
  histCompact: true, // History: sessions from the same moment with the same size are shown as one row
  cleanWhole: false, // when over the size: false = delete the oldest until it fits, true = delete all closed output
  keys: {}, // action id -> combo overrides
};

function loadPrefs() {
  try {
    const p = { ...PREF_DEFAULTS, ...JSON.parse(localStorage.getItem("digterm.prefs") || "{}") };
    if (p.cleanupDays > 0 && !p.cleanAge) { p.cleanAge = p.cleanupDays; p.cleanUnit = "day"; } // setting from versions before 0.3
    delete p.cleanupDays;
    if (!p.orderV2) { p.newestBottom = false; p.orderV2 = true; } // newest on top is the default now; the old default is reset once, the choice in Preferences stays
    return p;
  } catch {
    return { ...PREF_DEFAULTS };
  }
}
function savePrefs() {
  try { localStorage.setItem("digterm.prefs", JSON.stringify(prefs)); } catch {}
}
const prefs = loadPrefs();

const CLEAN_UNITS = { minute: 60, hour: 3600, day: 86400, month: 2592000, year: 31536000 };
// Applies the autoclean rules from the preferences; null when no rule is set.
async function runAutoclean() {
  const olderSecs = prefs.cleanAge * (CLEAN_UNITS[prefs.cleanUnit] ?? 86400);
  const maxBytes = Math.round(prefs.cleanMaxMb * 1048576);
  if (!olderSecs && !maxBytes) return null;
  return invoke("autoclean", { olderSecs, maxBytes, whole: prefs.cleanWhole });
}

// Compresses old saved output (gzip) by the compress rules; null when no rule is set.
async function runAutocompress() {
  const olderSecs = prefs.compressAge * (CLEAN_UNITS[prefs.compressUnit] ?? 86400);
  const maxBytes = Math.round(prefs.compressMaxMb * 1048576);
  if (!olderSecs && !maxBytes) return null;
  return invoke("autocompress", { olderSecs, maxBytes });
}
// Compress first, then delete (the size rule then counts the smaller files).
async function runCleanup() {
  const packed = await runAutocompress().catch(() => null);
  const removed = await runAutoclean();
  return { packed, removed };
}

// ---------------------------------------------------------------- theme

const XTERM_THEMES = {
  dark: { background: "#111418" },
  light: {
    background: "#fbfbfc", foreground: "#1d2127", cursor: "#1d2127", cursorAccent: "#fbfbfc",
    selectionBackground: "#b7d3f5",
    black: "#1d2127", red: "#c01c28", green: "#26a269", yellow: "#a2734c", blue: "#1a5fb4",
    magenta: "#a347ba", cyan: "#2aa1b3", white: "#a5a8ad",
    brightBlack: "#5e6670", brightRed: "#e01b24", brightGreen: "#2ec27e", brightYellow: "#b5835a",
    brightBlue: "#3584e4", brightMagenta: "#c061cb", brightCyan: "#33b7c7", brightWhite: "#6e7681",
  },
};
const lightQuery = window.matchMedia("(prefers-color-scheme: light)");
const effectiveTheme = () => (prefs.theme === "auto" ? (lightQuery.matches ? "light" : "dark") : prefs.theme);

function applyTheme() {
  const t = effectiveTheme();
  document.documentElement.dataset.theme = t;
  for (const p of panes.values()) p.term.options.theme = XTERM_THEMES[t];
  // the window's own background shows briefly while resizing, before the page repaints
  getCurrentWindow().setBackgroundColor(t === "light" ? "#fbfbfc" : "#111418").catch(() => {});
}
lightQuery.addEventListener("change", () => { if (prefs.theme === "auto") applyTheme(); });

function setTheme(t) {
  prefs.theme = t;
  savePrefs();
  applyTheme();
}

// ---------------------------------------------------------------- state

const panes = new Map(); // session id -> Pane
const tabs = [];
let activeTab = null;
let activePane = null;
let HOME = "";

const basename = (p) => (p ? p.replace(/\/+$/, "").split("/").pop() || "/" : "");

function fmtPath(cwd, style) {
  if (!cwd) return "Terminal";
  let q = cwd;
  if (HOME && (q === HOME || q.startsWith(`${HOME}/`))) q = `~${q.slice(HOME.length)}`;
  if (style === "full") return q;
  if (style === "short") {
    const parts = q.split("/");
    return parts
      .map((s, i) => (i === parts.length - 1 || s === "" || s === "~" ? s : s[0] === "." ? s.slice(0, 2) : s[0]))
      .join("/") || "/";
  }
  return q === "~" ? "~" : basename(cwd);
}

// ---------------------------------------------------------------- panes

let ctrlHeld = false; // folder links only light up while Ctrl is down
document.addEventListener("keydown", (e) => { if (e.key === "Control" || e.key === "Meta") ctrlHeld = true; });
document.addEventListener("keyup", (e) => { if (e.key === "Control" || e.key === "Meta") ctrlHeld = false; });
window.addEventListener("blur", () => { ctrlHeld = false; });

const IS_WIN = /Windows/i.test(navigator.userAgent);
const CONTROL = /[\x00-\x1f\x7f]/; // typed into the shell, these would act as keystrokes (Ctrl+C, Enter...)
// winShell: the Windows shell of the terminal the text goes to ("powershell" or "cmd"); unused elsewhere
const shellKind = (winShell) => (!IS_WIN ? "sh" : winShell === "cmd" ? "cmd" : "powershell");
const shellQuote = (p, winShell) => quotePath(p, shellKind(winShell));

// strips quotes and the markers `ls -F` appends (/ * @ = |) from a word of terminal output
const cleanName = (w) => w.replace(/^(['"])(.*)\1$/, "$2").replace(/[/*@=|]+$/, "");

// Words of one terminal line, with 1-based column ranges. Quoted names (ls prints 'My Folder') stay whole.
function wordsOf(text) {
  const out = [];
  for (const m of text.matchAll(/'[^']*'|"[^"]*"|\S+/g)) {
    const name = cleanName(m[0]);
    if (!name || name === "." || name === ".." || name.length > 255) continue;
    out.push({ name, x1: m.index + 1, x2: m.index + m[0].length });
    if (out.length >= 64) break;
  }
  return out;
}

// http(s) links, and localhost addresses such as `localhost:5173` that dev servers print
function asUrl(name) {
  const t = name.replace(/[.,;:)\]'"]+$/, "");
  if (/^https?:\/\/\S+$/i.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/\S*)?$/i.test(t)) return `http://${t.replace(/^0\.0\.0\.0/, "localhost")}`;
  return null;
}

// Clears what is typed at the prompt before Digterm types something. Ctrl+E first: Ctrl+U alone only deletes the text before the cursor,
// and the rest would run together with the new command. (Not on Windows: its line editors treat Ctrl+E differently.)
const CLEAR_LINE = IS_WIN ? "\x15" : "\x05\x15";

// What to do with a path found in the output: cd | cat | viewer | browser | reveal (its folder in the file manager) | default (the system's default app).
function openTarget(pane, info, action) {
  if (action === "browser") return void invoke("open_url", { url: info.path }).catch((e) => alert(String(e)));
  if (action === "reveal") return void invoke("open_path", { path: info.path.replace(/[\\/][^\\/]*$/, "") || "/" }).catch((e) => alert(String(e)));
  if (action === "viewer") return openAnalyze({ label: `File: ${basename(info.path)}`, importPath: info.path });
  if (action === "default") return void invoke("open_path", { path: info.path }).catch((e) => alert(String(e)));
  if (action === "list") return void invoke("list_archive", { path: info.path }).then((text) => openAnalyze({ label: `Archive: ${basename(info.path)}`, importText: text })).catch((e) => toast(String(e), 4000));
  if (pane.id === null) return;
  if (CONTROL.test(info.path)) return toast("That name contains control characters, so it is not typed into the shell", 3500);
  if (pane.running) return toast("A command is still running in this terminal", 3000); // typing now would go into that program
  // "catv" shows control characters as ^X instead of letting them change the terminal's state
  const quoted = shellQuote(info.path, pane.winShell);
  const cmd = action === "cd" ? `cd -- ${quoted}${pane.folderMode && !IS_WIN ? " && ls" : ""}` : action === "catv" ? `cat -v -- ${quoted}` : `${IS_WIN ? "type" : "cat --"} ${quoted}`;
  invoke("pty_write", { id: pane.id, data: `${CLEAR_LINE}${IS_WIN ? cmd.replace("cd -- ", "cd ") : cmd}\r` }); // Ctrl+U clears what was typed
  pane.term.focus();
}

const CLEARS = /^(clear|reset|cls|Clear-Host)(\s+-\S+)*\s*$/; // a command that only empties the screen
const BG_AFTER_MS = 10000; // a command running longer than this is a background task

// Run: types a command into the active terminal and enters it. Only from an explicit click on Run.
function runInTerminal({ path, exec, text }) {
  const pane = activePane;
  if (!pane || pane.id === null) return toast("No terminal to run it in");
  if (pane.running) return toast("A command is still running in this terminal");
  const cmd = path ? runCommand(path, !!exec, IS_WIN, (p) => shellQuote(p, pane.winShell)) : runnableSelection(text);
  if (!cmd) return toast("Digterm does not know how to run that");
  if (CONTROL.test(cmd)) return toast("That contains control characters, so it is not typed");
  invoke("pty_write", { id: pane.id, data: `${CLEAR_LINE}${cmd}\r` });
  pane.term.focus();
  toast(`Running: ${cmd}`, 3000);
}
document.addEventListener("digterm-run", (e) => runInTerminal(e.detail));

// The web view refuses to read the clipboard, so the backend does it; the keyboard paste goes another way.
const readClipboard = () => invoke("clipboard_read").then((t) => t ?? "");
const pasteFailed = (e) => toast(`Couldn't read the clipboard (${e?.message || e}). Try Ctrl+Shift+V.`, 5000);
let layoutFailed = false;

// A command's text: what the shell reported (133;E), else the echo between the prompt and the output.
function commandText(b) {
  const one = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
  if (b.command) return Promise.resolve(one(b.command));
  return invoke("read_block", { session: b.session, start: b.cmd_start, end: b.start }).then(one);
}

class Pane {
  constructor(tab, cwd, font) {
    this.tab = tab;
    this.font = font ?? prefs.font; // zoom is per terminal
    this.manual = font !== undefined; // true once zoomed by hand; auto sizing then leaves it alone
    this.id = null;
    this.cwd = cwd ?? null;
    this.lines = 0;
    this.blocks = []; // finished commands, in order
    this.hides = []; // {marker, deco, x0, x1}: black overlay cells over hidden text (right-click > Hide selection)
    this.watcher = new Watcher(() => triggers);
    this.alert = false; // a trigger fired while this terminal was out of sight
    this.running = null; // {li, timer, id}: the command that has started but not finished
    this.queue = null; // {lines, sent, stop, timer, started, bar}: commands waiting to run one after another
    this.doneId = 0; // id of the newest finished command
    this.picked = new Set(); // indexes of commands ticked for "analyze several together"
    this.pickBoxes = [];
    this.lastPick = null;
    this.runFile = "";

    this.el = document.createElement("div");
    this.el.className = "pane";
    this.termEl = document.createElement("div");
    this.termEl.className = "pane-term";
    const close = document.createElement("button");
    close.className = "pane-close";
    close.textContent = "✕";
    close.title = "Close pane";
    close.setAttribute("aria-label", "Close pane");
    close.onclick = (e) => { e.stopPropagation(); closePane(this); };
    const zoomBtn = document.createElement("button");
    zoomBtn.className = "pane-zoom";
    zoomBtn.textContent = "⤢";
    zoomBtn.setAttribute("aria-label", "Zoom this pane");
    zoomBtn.title = "Zoom this pane to fill the tab (Ctrl+Shift+Z)";
    zoomBtn.onclick = (e) => { e.stopPropagation(); toggleZoomPane(this); };
    const queueBtn = document.createElement("button");
    queueBtn.className = "pane-queue";
    queueBtn.textContent = "+Q";
    queueBtn.setAttribute("aria-label", "Add commands to the queue");
    queueBtn.title = "Add commands to run in this terminal after the current one (Ctrl+Shift+E)";
    queueBtn.onclick = (e) => { e.stopPropagation(); focusPane(this); showQueueDialog(); };
    this.el.append(this.termEl, queueBtn, zoomBtn, close);

    // the pane's part of the Commands panel: background tasks (running over 10 s) above the list of commands
    this.listEl = document.createElement("div");
    this.listEl.hidden = true;
    this.bgTitle = Object.assign(document.createElement("h3"), { className: "bg-title", textContent: "Background", title: "Commands that have been running for more than 10 seconds" });
    this.bgEl = document.createElement("ul");
    this.bgEl.className = "block-list bg-list";
    this.bgTitle.hidden = true;
    this.blocksEl = document.createElement("ul");
    this.blocksEl.className = "block-list";
    this.listEl.append(this.bgTitle, this.bgEl, this.blocksEl);
    $("block-lists").append(this.listEl);

    tab.grid.append(this.el);
    tab.panes.push(this);
    layoutTab(tab);
    if (!this.manual) this.font = baseFontFor(tab);

    this.term = new Terminal({
      fontFamily: "monospace",
      fontSize: this.font,
      allowProposedApi: true, // decorations (Hide) are still marked experimental in xterm.js
      scrollback: prefs.scrollback, // full output is kept on disk by the backend, not here
      screenReaderMode: prefs.screenReader,
      theme: XTERM_THEMES[effectiveTheme()],
    });
    this.fit = new FitAddon();
    this.search = new SearchAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.open(this.termEl);
    this.fit.fit();
    this.buildFindBar();
    this.registerCommandMarks();
    this.registerFolderLinks();
    this.buildOlderBar();

    // "windows" style: Ctrl+C copies when text is selected (otherwise it interrupts), Ctrl+V pastes
    this.term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || prefs.copyStyle !== "windows" || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return true;
      if (e.code === "KeyV") return false; // xterm ignores it; the browser's paste event then pastes
      const text = e.code === "KeyC" ? this.selectedText() : "";
      if (!text) return true;
      navigator.clipboard.writeText(maskCopy(text)).then(copiedToast);
      this.term.clearSelection();
      return false;
    });
    this.term.onData((data) => { if (this.id !== null && !this.dead) invoke("pty_write", { id: this.id, data }).catch(() => {}); }); // a reply can arrive after the shell is gone
    // debounced: the shell redraws its prompt on every size change, so only send the settled size
    this.term.onResize(({ rows, cols }) => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        if (this.id === null || (this.sent?.rows === rows && this.sent?.cols === cols)) return;
        this.sent = { rows, cols };
        invoke("pty_resize", { id: this.id, rows, cols }).catch(() => {});
      }, 150);
    });
    // xterm measures letters in the page: while the terminal is hidden they come out 0 wide, and every letter is then
    // padded by a whole cell. So measure again when it shows (a changed font name is what makes xterm do that).
    let unseen = true;
    new ResizeObserver(() => {
      if (!this.termEl.offsetWidth) { unseen = true; return; }
      try {
        if (unseen) this.term.options.fontFamily = this.term.options.fontFamily === "monospace" ? "monospace, monospace" : "monospace";
        unseen = false;
        this.fit.fit();
      } catch {}
    }).observe(this.termEl);
    this.termEl.addEventListener("wheel", (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setPaneFont(this, this.font + (e.deltaY < 0 ? 1 : -1));
    }, { passive: false });
    this.el.addEventListener("mousedown", () => focusPane(this));
    // keyboard and middle-click paste: caught before xterm sees it, so the text can be cleaned first
    this.termEl.addEventListener("paste", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.paste(e.clipboardData?.getData("text/plain") ?? "");
    }, true);
  }

  paste(text) {
    const clean = cleanPaste(text);
    if (clean) this.term.paste(clean);
  }

  // Something Digterm would type now would go into the running program instead of the prompt.
  busy() {
    if (this.running) toast("A command is still running in this terminal", 3000);
    return !!this.running;
  }

  buildFindBar() {
    const bar = document.createElement("div");
    bar.className = "findbar";
    bar.hidden = true;
    const input = document.createElement("input");
    input.placeholder = "Find in terminal";
    const mk = (text, title) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.title = title;
      return b;
    };
    const prev = mk("▲", "Previous (Shift+Enter)");
    const next = mk("▼", "Next (Enter)");
    const caseBtn = mk("Aa", "Match case");
    const all = mk("All output", "Search this terminal's full saved output in the viewer");
    const x = mk("✕", "Close (Esc)");
    for (const [btn, name] of [[prev, "Previous match"], [next, "Next match"], [x, "Close find"]]) btn.setAttribute("aria-label", name);
    let matchCase = false;
    const opts = () => ({ caseSensitive: matchCase });
    input.addEventListener("input", () => this.search.findNext(input.value, opts()));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.shiftKey) this.search.findPrevious(input.value, opts());
        else this.search.findNext(input.value, opts());
      } else if (e.key === "Escape") {
        this.toggleFind(false);
      }
    });
    prev.onclick = () => this.search.findPrevious(input.value, opts());
    next.onclick = () => this.search.findNext(input.value, opts());
    caseBtn.onclick = () => { matchCase = !matchCase; caseBtn.classList.toggle("on", matchCase); this.search.findNext(input.value, opts()); };
    all.onclick = () => analyzeFull(this);
    x.onclick = () => this.toggleFind(false);
    bar.append(input, prev, next, caseBtn, all, x);
    this.el.append(bar);
    this.findBar = bar;
    this.findInput = input;
  }

  toggleFind(show = this.findBar.hidden) {
    this.findBar.hidden = !show;
    if (show) { this.findInput.focus(); this.findInput.select(); }
    else { this.search.clearDecorations?.(); this.term.focus(); }
  }

  triggerFired({ trigger, line }) {
    const away = document.hidden || activeTab !== this.tab;
    if (trigger.notify !== false) {
      toast(`Trigger "${trigger.text}": ${line}`, 6000);
      if (away) {
        this.alert = true;
        renderTabBar();
        try { if (document.hidden && Notification.permission === "granted") new Notification("Digterm", { body: `"${trigger.text}": ${line}` }); } catch {}
      }
    }
    if (trigger.highlight && this.running) { // marks the command in the Commands list, now and after it has finished
      (this.hits ??= new Map()).set(this.running.id, `Trigger "${trigger.text}": ${line}`);
      this.running.li.classList.add("trig-hit");
      this.running.li.title = this.hits.get(this.running.id);
    }
    if (trigger.button) this.offerButton(trigger, line);
  }

  // A trigger may offer one of the saved buttons. Nothing happens until the user clicks Run; a button for this terminal waits for the running command to end.
  offerButton(trigger, line) {
    const l = launchers.find((x) => x.id === trigger.button);
    if (!l || !$("dialog-host").hidden) return; // a missing button, or another dialog is open: do not interrupt
    openDialog("A trigger offers a button", (body) => {
      const text = Object.assign(document.createElement("div"), { className: "note" });
      text.style.whiteSpace = "pre-wrap";
      text.textContent = `Trigger "${trigger.text}" matched:\n${line}\n\nRun the button "${l.name}"?\n${parseLines(l.commands).join("\n")}${l.where === "current" ? "\n\n(It runs in this terminal after the current command ends.)" : ""}`;
      const row = Object.assign(document.createElement("div"), { className: "bg-actions" });
      const run = Object.assign(document.createElement("button"), { textContent: "Run it", className: "linkbtn" });
      run.onclick = () => {
        closeDialog();
        const lines = parseLines(l.commands);
        if (l.where !== "current") return runLauncher(l);
        if (lines.some((x) => inputParts(x, IS_WIN).length > 1)) return toast("That button asks for input: run it yourself from the button strip", 5000);
        this.enqueue(l.cwd ? [`cd ${IS_WIN ? "" : "-- "}${shellQuote(l.cwd, this.winShell)}`, ...lines] : lines, true);
      };
      const no = Object.assign(document.createElement("button"), { textContent: "No" });
      no.onclick = closeDialog;
      row.append(run, no);
      body.append(text, row);
    });
  }

  async start() {
    // let the layout settle first, so the shell starts at its final size and doesn't redraw its prompt
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    try { this.fit.fit(); } catch {}
    const onData = new Channel();
    onData.onmessage = (msg) => {
      const bytes = new Uint8Array(msg);
      this.term.write(bytes);
      if (this.running && triggers.length) for (const h of this.watcher.feed(bytes)) this.triggerFired(h); // only while a command runs, so typed text is not matched
    };
    this.sent = { rows: this.term.rows, cols: this.term.cols };
    this.temp = !!this.tab.temp; // output not kept (until Keep)
    this.winShell = IS_WIN ? prefs.winShell : undefined; // the preference can change later; this terminal keeps its shell
    let info;
    try {
      info = await invoke("pty_spawn", {
        onData,
        rows: this.term.rows,
        cols: this.term.cols,
        cwd: this.cwd,
        temp: this.temp,
        scope: !!prefs.ownScope && !IS_WIN,
        noPager: !!prefs.noPager,
        shell: this.winShell,
      });
    } catch (e) {
      return this.startFailed(e); // never throws: one terminal that cannot start must not stop the others
    }
    this.dead = false;
    this.id = info.id;
    this.runFile = info.run_file;
    panes.set(this.id, this);
    if (info.cwd_missing) await this.folderMissing();
    if (activePane === this) updateStatus();
  }

  // The shell could not be started: the pane stays (and stays in the saved layout), with the reason and a Retry button.
  startFailed(error) {
    this.dead = true;
    invoke("log_error", { text: `pty_spawn: ${error}` }).catch(() => {});
    const bar = Object.assign(document.createElement("div"), { className: "ended-bar start-failed" });
    const msg = Object.assign(document.createElement("div"), { textContent: "This terminal could not start." });
    const detail = Object.assign(document.createElement("pre"), { textContent: String(error) });
    const retry = Object.assign(document.createElement("button"), { textContent: "Retry" });
    retry.onclick = async () => {
      bar.remove();
      await this.start();
      if (this.id !== null) focusPane(this);
      persist();
    };
    const close = Object.assign(document.createElement("button"), { textContent: "Close this terminal" });
    close.onclick = () => closePane(this, true);
    bar.append(msg, detail, retry, close);
    this.el.append(bar);
  }

  // The saved folder is not there, so the shell started in the home folder. The saved one is kept until you go elsewhere.
  async folderMissing() {
    this.wanted = this.cwd;
    this.fallback = await invoke("pty_cwd", { id: this.id }).catch(() => null); // null on Windows
    this.cwd = this.fallback ?? (HOME || this.cwd);
    toast(`Folder not found: ${this.wanted}. Started in your home folder.`, 6000);
  }

  // Remembers the shell's folder at every command start (OSC 133;C), so Ctrl+click on old output resolves correctly.
  registerCommandMarks() {
    this.marks = [];
    this.term.parser?.registerOscHandler(133, (data) => {
      if (data[0] === "C") {
        const marker = this.term.registerMarker(0);
        if (marker) {
          const mark = { marker, cwd: null };
          // program output can contain fake markers: keep the list short and ask the shell for its folder at most every 50 ms
          this.marks = this.marks.filter((m) => !m.marker.isDisposed).slice(-500);
          this.marks.push(mark);
          const now = Date.now();
          if (now - (this.lastCwdAt || 0) < 50) mark.cwd = this.lastCwd ?? null;
          else if (this.id !== null) {
            this.lastCwdAt = now;
            invoke("pty_cwd", { id: this.id }).then((c) => { mark.cwd = this.lastCwd = c; }).catch(() => {});
          }
        }
      }
      else if (data[0] === "B") this.prompted = true; // the shell has printed a prompt and is ready for input
      return false;
    });
  }

  // The terminal keeps only `scrollback` lines; everything is saved on disk. Scrolled to the very top of a full buffer, a bar
  // offers the whole output in the viewer, which reads it from the file a screen at a time instead of holding it in memory.
  buildOlderBar() {
    const bar = document.createElement("div");
    bar.className = "older-bar";
    bar.hidden = true;
    const text = document.createElement("span");
    text.textContent = "Older lines were dropped here (the terminal keeps the last " + prefs.scrollback.toLocaleString() + "). All of it is saved on disk.";
    const open = Object.assign(document.createElement("button"), { textContent: "Open full output" });
    open.onclick = (e) => { e.stopPropagation(); bar.hidden = true; analyzeFull(this); };
    const close = Object.assign(document.createElement("button"), { textContent: "✕", title: "Hide" });
    close.setAttribute("aria-label", "Hide this notice");
    close.onclick = (e) => { e.stopPropagation(); bar.hidden = true; this.olderDismissed = true; };
    bar.append(text, open, close);
    this.el.append(bar);
    const check = () => {
      const b = this.term.buffer.active;
      const full = b.length >= this.term.rows + (this.term.options.scrollback || 0);
      const atTop = b.viewportY === 0 && b.baseY > 0;
      if (!atTop) this.olderDismissed = false;
      bar.hidden = !(full && atTop) || this.olderDismissed || this.id === null;
      if (!bar.hidden) text.firstChild.textContent = `Older lines were dropped here (the terminal keeps the last ${(this.term.options.scrollback || 0).toLocaleString()}). All of it is saved on disk.`;
    };
    this.term.onScroll(check);
    this.termEl.addEventListener("wheel", () => requestAnimationFrame(check), { passive: true });
  }

  // Words in the output that are folders or files (for example in `ls` output): Ctrl+click opens them,
  // right-click shows all choices. Looked up on disk relative to the terminal's current folder.
  registerFolderLinks() {
    const cache = new Map(); // "cwd\0name" -> {kind, path}
    let stamp = 0;
    const lookup = async (names, cwd = this.cwd) => {
      const key = (n) => `${cwd}\0${n}`;
      if (Date.now() - stamp > 5000) { cache.clear(); stamp = Date.now(); }
      const unknown = [...new Set(names)].filter((n) => !cache.has(key(n)) && !asUrl(n));
      if (unknown.length) {
        const res = await invoke("path_info", { cwd, names: unknown });
        unknown.forEach((n, i) => cache.set(key(n), res[i]));
      }
      return names.map((n) => (asUrl(n) ? { kind: "url", path: asUrl(n) } : cache.get(key(n))));
    };

    this.term.registerLinkProvider({
      provideLinks: async (y, done) => {
        if (!prefs.folderLinks || !ctrlHeld || this.id === null) return done(undefined);
        const words = wordsOf(this.term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "");
        if (!words.length) return done(undefined);
        let infos;
        try { infos = await lookup(words.map((w) => w.name), cwdForLine(this.marks, y - 1, this.cwd)); } catch { return done(undefined); }
        done(words.flatMap((w, i) => (infos[i]?.kind ? [{
          range: { start: { x: w.x1, y }, end: { x: w.x2, y } },
          text: w.name,
          activate: (e) => { if (e.ctrlKey || e.metaKey) openTarget(this, infos[i], infos[i].kind === "file" && ARCHIVE.test(infos[i].path) ? "list" : { dir: "cd", text: "viewer", url: "browser" }[infos[i].kind] ?? "reveal"); },
        }] : [])));
      },
    });

    // Easy install: Ctrl over a package name in an install command, click = the command is typed, not run
    this.term.registerLinkProvider({
      provideLinks: (y, done) => {
        if (!prefs.pkgClick || !ctrlHeld || this.id === null) return done(undefined);
        const found = installCandidates(this.term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "");
        done(found.length ? found.map((c) => ({
          range: { start: { x: c.x1, y }, end: { x: c.x2, y } },
          text: c.name,
          activate: (e) => {
            if ((!e.ctrlKey && !e.metaKey) || this.busy()) return;
            invoke("pty_write", { id: this.id, data: `${CLEAR_LINE}${c.cmd}` }); // Ctrl+U clears what was typed; no Enter
            this.term.focus();
            toast(`Typed: ${c.cmd}. Press Enter to install.`, 5000);
          },
        })) : undefined);
      },
    });

    this.termEl.addEventListener("contextmenu", async (e) => {
      const name = this.targetAt(e);
      const cwd = cwdForLine(this.marks, this.targetLine ?? Infinity, this.cwd);
      const selected = this.term.getSelection();
      e.preventDefault();
      const items = [["Paste", () => readClipboard().then((t) => this.paste(t)).catch(pasteFailed)]];
      let info = null;
      if (name && this.id !== null) {
        try { info = (await lookup([name], cwd))[0]; } catch {}
      }
      if (info?.kind === "url") items.push(["Open in browser", () => openTarget(this, info, "browser")]);
      if (info?.kind === "dir") items.push(["Open folder here (cd)", () => openTarget(this, info, "cd")], ["Open in file manager", () => openTarget(this, info, "default")]);
      if ((info?.kind === "text" || info?.kind === "file") && runCommand(info.path, info.exec, IS_WIN, (p) => shellQuote(p, this.winShell))) items.push(["Run in terminal", () => runInTerminal({ path: info.path, exec: info.exec })]);
      if (info?.kind === "text") items.push(["Open in Digterm viewer", () => openTarget(this, info, "viewer")], ...(info.safe ? [["Show in terminal (cat)", () => openTarget(this, info, "cat")]] : IS_WIN ? [] : [["Show in terminal safely (cat -v)", () => openTarget(this, info, "catv")]]), ["Open with default app", () => openTarget(this, info, "default")], ["Show in file manager", () => openTarget(this, info, "reveal")]);
      if (info?.kind === "file" && ARCHIVE.test(info.path)) items.push(["List archive contents", () => openTarget(this, info, "list")]);
      if (info?.kind === "file") items.push(["Open with default app", () => openTarget(this, info, "default")], ["Show in file manager", () => openTarget(this, info, "reveal")]);
      if (info?.kind) items.push([info.kind === "url" ? "Copy link" : "Copy path", () => navigator.clipboard.writeText(info.path).then(() => toast("Copied"))]);
      if (selected) items.push(["Copy", () => navigator.clipboard.writeText(maskCopy(this.selectedText())).then(copiedToast)]);
      if (selected && runnableSelection(selected) && this.id !== null) items.push(["Run selection", () => runInTerminal({ text: selected })]);
      if (selected) items.push(["Hide selection", () => this.hideSelection()]);
      const cell = this.cellAt(e);
      const here = cell ? this.liveHides().filter((h) => h.marker.line === cell.y && cell.x >= h.x0 && cell.x < h.x1) : [];
      if (here.length) items.push(["Show hidden text here", () => this.showHides(here)]);
      if (this.liveHides().length) items.push([`Show all hidden text (${this.liveHides().length})`, () => this.showHides([...this.hides])]);
      items.push(...moveTabItems([this], "Move to tab"));
      items.push(["Reset terminal display", () => this.term.reset()]); // clears a broken state, e.g. after cat of a binary file
      showContextMenu(e.clientX, e.clientY, items);
    });
  }

  // --- Hide in the terminal: black overlay cells (xterm decorations). The text stays in the buffer, so copying from
  // the terminal replaces hidden cells with █ (selectedText). The Commands list and the viewer read the saved output.
  cellAt(e) {
    const r = this.termEl.querySelector(".xterm-screen")?.getBoundingClientRect();
    if (!r) return null;
    const buf = this.term.buffer.active;
    return { x: Math.floor((e.clientX - r.left) / (r.width / this.term.cols)), y: buf.viewportY + Math.floor((e.clientY - r.top) / (r.height / this.term.rows)) };
  }

  // The selection as {start, end} (0-based cells, end exclusive), ordered, or null.
  orderedSelection() {
    const p = this.term.getSelectionPosition?.();
    if (!p) return null;
    const swap = p.start.y > p.end.y || (p.start.y === p.end.y && p.start.x > p.end.x);
    return swap ? { start: p.end, end: p.start } : { start: p.start, end: p.end };
  }

  liveHides() {
    this.hides = this.hides.filter((h) => !h.marker.isDisposed);
    return this.hides;
  }

  hideSelection() {
    const p = this.orderedSelection();
    if (!p) return;
    const buf = this.term.buffer.active;
    const cursor = buf.baseY + buf.cursorY;
    for (let y = p.start.y; y <= p.end.y; y++) {
      const x0 = Math.max(0, y === p.start.y ? p.start.x : 0);
      const x1 = Math.min(this.term.cols, y === p.end.y ? p.end.x : this.term.cols);
      if (x1 <= x0) continue;
      const marker = this.term.registerMarker(y - cursor);
      if (!marker || marker.line < 0) continue;
      const deco = this.term.registerDecoration({ marker, x: x0, width: x1 - x0, backgroundColor: "#000000", foregroundColor: "#000000", layer: "top" });
      if (deco) this.hides.push({ marker, deco, x0, x1 });
    }
    this.term.clearSelection?.();
  }

  showHides(list) {
    for (const h of list) h.deco.dispose();
    this.hides = this.hides.filter((h) => !list.includes(h));
  }

  // The selected text, with hidden cells replaced by █ (the same as getSelection() when nothing is hidden).
  selectedText() {
    const raw = this.term.getSelection();
    const hides = this.liveHides();
    const p = this.orderedSelection();
    if (!raw || !hides.length || !p) return raw;
    const buf = this.term.buffer.active;
    const hiddenAt = (y, x) => hides.some((h) => h.marker.line === y && x >= h.x0 && x < h.x1);
    let out = "";
    for (let y = p.start.y; y <= p.end.y; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const from = y === p.start.y ? p.start.x : 0;
      const to = Math.min(y === p.end.y ? p.end.x : this.term.cols, this.term.cols);
      let t = "";
      for (let x = from; x < to; x++) {
        const c = line.getCell(x);
        if (!c) continue;
        t += hiddenAt(y, x) ? (c.getWidth() === 0 ? "" : "█") : c.getChars() || (c.getWidth() === 0 ? "" : " ");
      }
      const next = y < p.end.y ? buf.getLine(y + 1) : null;
      out += next?.isWrapped ? t : t.replace(/\s+$/, "") + (y < p.end.y ? "\n" : "");
    }
    return out;
  }

  // The word under the mouse (or the selected text when it is a single line), without quotes.
  targetAt(e) {
    this.targetLine = null; // the buffer line under the mouse; decides which command's folder names resolve in
    const screen = this.termEl.querySelector(".xterm-screen");
    const r = screen?.getBoundingClientRect();
    const row = r ? Math.floor((e.clientY - r.top) / (r.height / this.term.rows)) : 0;
    const buf = this.term.buffer.active;
    if (r) this.targetLine = buf.viewportY + row;
    const sel = this.term.getSelection().trim();
    if (sel && !sel.includes("\n") && sel.length < 512) return cleanName(sel);
    if (!r) return null;
    const col = Math.floor((e.clientX - r.left) / (r.width / this.term.cols));
    const line = buf.getLine(buf.viewportY + row)?.translateToString(true);
    return wordsOf(line ?? "").find((w) => col >= w.x1 - 1 && col <= w.x2 - 1)?.name ?? null;
  }

  setPicked(i, on) {
    if (on) this.picked.add(i); else this.picked.delete(i);
    if (this.pickBoxes[i]) this.pickBoxes[i].checked = on;
  }

// A command whose output has started: shown in the list with a live timer until its finished block arrives.
  startRunning(b) {
    if (this.doneId >= b.id) return; // already finished (a start note can arrive after a very quick command)
    if (this.running) {
      if (b.id <= this.running.id) return;
      this.clearRunning();
    }
    const li = document.createElement("li");
    li.className = "running";
    li.hidden = true; // shown only if the command takes a moment, so quick commands do not flicker in and out
    const head = document.createElement("span");
    head.className = "block-head";
    const numEl = Object.assign(document.createElement("span"), { className: "cmd-num", textContent: `${this.blocks.length + 1}.` });
    const cmdText = Object.assign(document.createElement("span"), { className: "cmd-text" });
    commandText(b)
      .then((t) => { cmdText.textContent = cmdText.title = t; })
      .catch(() => {});
    head.append(numEl, cmdText);
    const label = Object.assign(document.createElement("span"), { className: "running-label" });
    const t0 = Date.now();
    const tick = () => { label.textContent = `running · ${formatElapsed(Date.now() - t0)}`; }; // whole seconds: tenths jumped unevenly
    tick();
    const info = Object.assign(document.createElement("span"), { className: "block-info" });
    info.append(head, label);
    const follow = Object.assign(document.createElement("button"), { textContent: "Follow", className: "analyze-btn", title: "Open the output so far in the viewer and keep it up to date" });
    follow.onclick = async () => {
      const end = await invoke("session_len", { id: b.session });
      openAnalyze({ session: b.session, id: b.id, label: `Running: ${cmdText.textContent || "command"}`, start: b.start, end, follow: { id: b.id } });
    };
    li.append(info, follow);
    this.blocksEl.append(li);
    // a command that runs longer than 10 s is a background task: it moves to its own list so it does not sit among the finished commands
    const mem = Object.assign(document.createElement("span"), { className: "bg-mem" });
    let memTimer = null;
    const pollMem = async () => {
      try {
        const u = await invoke("pty_usage", { id: this.id });
        if (u && u.procs) mem.textContent = `${formatKb(u.mem_kb)} · ${u.procs} process${u.procs > 1 ? "es" : ""} · biggest: ${u.top_name} ${formatKb(u.top_kb)}`;
        if (u && u.procs === 1) mem.textContent = `${formatKb(u.mem_kb)} · ${u.top_name}`;
      } catch {}
    };
    const toBackground = () => {
      li.hidden = false; li.classList.add("bg"); this.bgEl.append(li); this.bgTitle.hidden = false;
      info.append(mem);
      const stopBtn = Object.assign(document.createElement("button"), { textContent: "Stop", className: "analyze-btn", title: "Ask the programs of this terminal to stop (like Ctrl+C)" });
      stopBtn.onclick = () => invoke("pty_write", { id: this.id, data: "\x03" });
      const killBtn = Object.assign(document.createElement("button"), { textContent: "Force kill", className: "analyze-btn", title: "Kill the programs of this terminal now (SIGKILL). The shell stays." });
      let armed = 0;
      killBtn.onclick = async () => {
        if (!armed || Date.now() - armed > 3000) { // two clicks: nothing is killed by accident
          armed = Date.now();
          killBtn.textContent = "Really kill?";
          setTimeout(() => { if (killBtn.isConnected) { killBtn.textContent = "Force kill"; armed = 0; } }, 3000);
          return;
        }
        armed = 0;
        killBtn.textContent = "Force kill";
        try {
          const n = await invoke("pty_kill", { id: this.id, force: true });
          toast(n ? `Killed ${n} process${n > 1 ? "es" : ""}` : "Nothing to kill", 2500);
        } catch (e) { toast(String(e), 4000); }
      };
      const actions = Object.assign(document.createElement("span"), { className: "bg-actions" }); // their own row, so the command keeps the full width
      actions.append(follow, stopBtn, killBtn);
      li.append(actions);
      pollMem();
      memTimer = setInterval(pollMem, 2000);
      if (this.running) this.running.memTimer = memTimer;
    };
    this.running = { li, cmdEl: cmdText, id: b.id, timer: setInterval(tick, 200), reveal: setTimeout(() => { li.hidden = false; }, 400), bg: setTimeout(toBackground, BG_AFTER_MS) };
    if (prefs.newestBottom) scrollBlocksToEnd();
  }

  clearRunning() {
    if (!this.running) return;
    clearInterval(this.running.timer);
    clearTimeout(this.running.reveal);
    clearTimeout(this.running.bg);
    clearInterval(this.running.memTimer);
    this.running.li.remove();
    this.running = null;
    this.bgTitle.hidden = !this.bgEl.children.length;
  }

  // Run commands one after another: each is sent when the previous one has finished (after an optional delay).
  startQueue(lines, delayMs, stop, startText, waiting = false) {
    this.cancelQueue();
    const q = (this.queue = { lines, sent: 0, stop, timer: 0, started: false, bar: document.createElement("div"), label: document.createElement("span") });
    q.bar.className = "queue-bar";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    cancel.onclick = () => this.cancelQueue("Queue cancelled");
    q.bar.append(q.label, cancel);
    this.placeQueueBar();
    if (waiting) { // a command is running: the first queued command is sent when it finishes (queueAfter)
      q.started = true;
      q.label.textContent = `Waiting: ${lines.length} queued`;
      q.bar.title = lines.join("\n");
      return;
    }
    const go = () => {
      if (this.queue !== q) return;
      if (this.running || this.id === null) return this.cancelQueue("Queue cancelled: a command is still running");
      q.started = true;
      this.sendQueued();
    };
    if (delayMs > 0) {
      q.label.textContent = `${lines.length} commands, ${startText}`;
      q.timer = setTimeout(go, delayMs);
    } else go();
  }
  // Add commands to run after the current one (and anything already queued) in this terminal.
  enqueue(lines, stop) {
    if (this.id === null) return;
    const q = this.queue;
    if (q) {
      q.lines.push(...lines);
      q.label.textContent = q.started && q.sent ? `Running ${q.sent} of ${q.lines.length}` : `Waiting: ${q.lines.length} queued`;
      q.bar.title = q.lines.slice(q.sent).join("\n");
      this.placeQueueBar();
      return toast(`Added ${lines.length} to the queue`, 2500);
    }
    if (!this.running) return this.startQueue(lines, 0, stop, ""); // nothing is running: start right away
    this.startQueue(lines, 0, stop, "", true);
  }
  sendQueued() {
    const q = this.queue;
    invoke("pty_write", { id: this.id, data: `${CLEAR_LINE}${q.lines[q.sent++]}\r` }); // Ctrl+U clears what was typed
    q.label.textContent = `Running ${q.sent} of ${q.lines.length}`;
    this.placeQueueBar();
  }
  // The bar is there only while something is left to cancel, and has its own strip so it never covers output.
  placeQueueBar() {
    const q = this.queue, left = !!q && q.sent < q.lines.length;
    if (left) this.el.append(q.bar);
    else q?.bar.remove();
    this.el.classList.toggle("has-queue", left);
  }
  queueAfter(b) {
    const q = this.queue;
    if (!q?.started) return;
    if (b.exit !== 0 && q.stop) return this.cancelQueue(`Queue stopped: command ${q.sent} failed (exit ${b.exit ?? "?"})`);
    if (q.sent >= q.lines.length) return this.cancelQueue(`Queue finished: ${q.lines.length} commands`);
    this.sendQueued();
  }
  cancelQueue(message) {
    const q = this.queue;
    if (!q) return;
    clearTimeout(q.timer);
    q.bar.remove();
    this.queue = null;
    this.placeQueueBar();
    if (message) toast(message, 3500);
  }

  // After "command not found": show what was probably meant (passive) or run it when sure and harmless (aggressive)
  offerFix(cmd, b, info) {
    if (prefs.autoFix === "off") return;
    const s = suggest(cmd, IS_WIN);
    if (!s || s.confidence < LEVELS.low) return;
    const run = (enter = true) => {
      if (this.id === null || this.busy()) return false;
      invoke("pty_write", { id: this.id, data: `${CLEAR_LINE}${s.fixed}${enter ? "\r" : ""}` }); // Ctrl+U clears what was typed
      this.term.focus();
      return true;
    };
    const sure = s.confidence >= LEVELS[prefs.autoFixLevel] && b.id === this.doneId && !this.running && !this.queue; // never by itself while something else runs
    const auto = prefs.autoFix === "aggressive" && s.safe && sure;
    const prefill = prefs.autoFix === "prefill" && sure && !s.risky;
    const hint = document.createElement("span");
    hint.className = "fix-hint";
    const code = document.createElement("code");
    code.textContent = s.fixed;
    if (prefill) {
      hint.append("Typed for you, press Enter: ", code);
      run(false);
    } else if (auto) {
      hint.append("Ran instead: ", code);
      run();
    } else {
      const btn = document.createElement("button");
      btn.textContent = "Run";
      btn.onclick = () => { if (run()) hint.remove(); };
      hint.append(s.kind === "translate" ? "Here that is: " : "Did you mean: ", code, " ", btn);
    }
    info.append(hint);
  }

  // Folder mode: `folder` lists the folder; while it is on, opening a folder from the output (click or Ctrl+click) lists
  // the new one too. Typing any other command than cd/ls/folder ends it.
  noteCommand(c, b) {
    if (/^folder(\s|$)/.test(c) && b.exit === 0) this.setFolderMode(true);
    else if (this.folderMode && !/^(cd|ls|folder)(\s|$)/.test(c)) this.setFolderMode(false);
  }

  setFolderMode(on) {
    this.folderMode = on;
    this.el.classList.toggle("folder-mode", on);
  }

  addBlock(b) {
    finishFollow(b); // a viewer following this command stops at the final end
    this.queueAfter(b);
    this.clearRunning();
    this.doneId = Math.max(this.doneId, b.id);
    this.blocks.push(b);
    const num = this.blocks.length;
    const li = document.createElement("li");
    if (this.hits?.has(b.id)) { li.classList.add("trig-hit"); li.title = this.hits.get(b.id); }
    const label = document.createElement("span");
    label.className = b.exit === 0 ? "ok" : "fail";
    b.at = Date.now() - b.ms; // when the command started (earlier sessions are not listed here, so they have no time)
    const when = new Date(b.at);
    label.textContent = `${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · ${b.lines.toLocaleString()} lines · ${formatDuration(b.ms)} · exit ${b.exit ?? "?"}`;
    label.title = `Started ${when.toLocaleString()}`;
    const cmdText = document.createElement("span");
    cmdText.className = "cmd-text";
    commandText(b)
      .then((c) => {
        cmdText.textContent = c;
        cmdText.title = c;
        this.noteCommand(c, b);
        // a line in the list: what is on its older side is no longer on the screen (the list is reversed by CSS)
        if (b.exit === 0 && CLEARS.test(c)) li.after(Object.assign(document.createElement("li"), { className: "cleared-line", textContent: "screen cleared", title: `Cleared ${when.toLocaleString()}` }));
        if (b.exit === 127 || b.exit === 9009) this.offerFix(c, b, info);
      })
      .catch(() => {});
    const idx = this.blocks.length - 1;
    const pick = document.createElement("input");
    pick.type = "checkbox";
    pick.className = "pick";
    pick.title = "Tick several commands to analyze them together (Shift+click ticks a range)";
    this.pickBoxes[idx] = pick;
    pick.onclick = (e) => {
      const from = e.shiftKey && this.lastPick !== null ? Math.min(idx, this.lastPick) : idx;
      const to = e.shiftKey && this.lastPick !== null ? Math.max(idx, this.lastPick) : idx;
      for (let i = from; i <= to; i++) this.setPicked(i, pick.checked);
      this.lastPick = idx;
      updateMultiBar();
    };
    const info = document.createElement("span");
    info.className = "block-info";
    const numEl = document.createElement("span");
    numEl.className = "cmd-num";
    numEl.textContent = `${num}.`;
    const head = document.createElement("span");
    head.className = "block-head";
    head.append(numEl, cmdText);
    info.append(head, label);
    const copy = document.createElement("button");
    copy.textContent = "Copy";
    const doCopy = async (mode) => {
      const start = mode === "command" ? b.cmd_start : b.start;
      // split off: copy the whole run, not just this command. The clipboard is asked before anything is awaited (copyLater).
      const range = prefs.splitByEntry ? Promise.resolve([start, b.end]) : invoke("session_len", { id: b.session }).then((n) => [0, n]);
      const text = range.then(([s, e]) => invoke("read_block", { session: b.session, start: s, end: e })).then((t) => t.trimEnd());
      try {
        const done = await copyLater(text);
        if (!done) return toast("Nothing to copy: this command printed no output");
      } catch (e) { return toast(`Copy failed: ${e?.message || e}`, 5000); } // for example: too large to copy in one piece
      copiedToast();
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1200);
    };
    copy.onclick = () => doCopy(prefs.copyMode);
    copy.title = prefs.copyMode === "command" ? "Copy command and output" : "Copy output only";
    const more = document.createElement("button");
    more.textContent = "▾";
    more.title = "Copy options";
    more.setAttribute("aria-label", "Copy options");
    more.onclick = (e) => {
      e.stopPropagation();
      document.querySelectorAll(".copy-pop").forEach((n) => n.remove());
      const pop = document.createElement("div");
      pop.className = "copy-pop";
      for (const [mode, label] of [["output", "Copy output only"], ["command", "Copy command + output"]]) {
        const item = document.createElement("button");
        item.textContent = (prefs.copyMode === mode ? "✓ " : "") + label;
        item.onclick = () => {
          prefs.copyMode = mode;
          savePrefs();
          copy.title = mode === "command" ? "Copy command and output" : "Copy output only";
          pop.remove();
          doCopy(mode);
        };
        pop.append(item);
      }
      li.append(pop);
    };
    const analyze = document.createElement("button");
    analyze.className = "analyze-btn";
    analyze.textContent = prefs.splitByEntry ? "Analyze" : "Analyze all";
    analyze.onclick = () => (prefs.splitByEntry ? openAnalyze(b) : analyzeFull(this));
    const buttons = document.createElement("span");
    buttons.append(analyze, copy, more);
    li.append(pick, info, buttons);
    this.blocksEl.append(li); // order is done in CSS (column-reverse puts the newest on top)
    if (prefs.newestBottom) scrollBlocksToEnd();
  }

  dispose() {
    clearTimeout(this.resizeTimer); // a resize still waiting would reach a closed session
    this.cancelQueue();
    this.clearRunning();
    this.term.dispose();
    this.el.remove();
    this.listEl.remove();
  }
}

function formatKb(kb) {
  return kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : kb >= 1024 ? `${Math.round(kb / 1024)} MB` : `${kb} kB`;
}

// time of a command that is still running: 42 s, 3 m 05 s, 2 h 04 m
function formatElapsed(ms) {
  const s = Math.floor(ms / 1000), two = (n) => String(n).padStart(2, "0");
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${two(s % 60)} s`;
  return `${Math.floor(s / 3600)} h ${two(Math.floor(s / 60) % 60)} m`;
}

function formatDuration(ms) {
  if (!ms || ms < 1000) return `${ms || 0} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} m ${Math.round(s - m * 60)} s`;
}

async function analyzeFull(pane) {
  if (!pane || pane.id === null) return;
  const end = await invoke("session_len", { id: pane.id });
  const allRanges = pane.blocks.map((b) => [b.start, b.end]);
  if (end > 0) openAnalyze({ session: pane.id, id: "all", label: "Full output of this terminal", start: 0, end, whole: true, allRanges });
}

// Several ticked commands of the active terminal in one viewer. The ranges include each typed command, so it
// shows where one ends and the next begins; "Hide commands" in the viewer leaves them out.
function analyzeSelected(pane) {
  const idx = [...pane.picked].sort((a, b) => a - b).filter((i) => pane.blocks[i]);
  if (!pane || pane.id === null || !idx.length) return;
  const bs = idx.map((i) => pane.blocks[i]);
  openAnalyze({
    session: pane.id,
    id: "multi",
    label: `${bs.length} command${bs.length > 1 ? "s" : ""} (${idx.map((i) => i + 1).join(", ")})`,
    start: bs[0].cmd_start,
    end: bs[bs.length - 1].end,
    whole: true,
    allRanges: bs.map((b) => [b.start, b.end]),
    cmdRanges: bs.map((b) => [b.cmd_start, b.end]),
  });
}

function updateMultiBar() {
  const n = activePane?.picked.size ?? 0;
  $("pick-all").checked = n > 0 && n === activePane.blocks.length;
  $("multi-bar").hidden = n === 0;
  $("analyze-selected").textContent = `Analyze ${n} selected`;
  $("compare-selected").hidden = n !== 2;
}

// Compare two ticked commands side by side.
const MAX_COMPARE_BYTES = 8 * 1048576;
async function compareSelected(pane) {
  const [i, j] = [...pane.picked].sort((x, y) => x - y);
  const [ba, bb] = [pane.blocks[i], pane.blocks[j]];
  if (!ba || !bb) return;
  if (ba.end - ba.start > MAX_COMPARE_BYTES || bb.end - bb.start > MAX_COMPARE_BYTES) return toast("Too large to compare here (over 8 MB each)", 3500);
  const label = (idx) => `${idx + 1}. ${pane.pickBoxes[idx]?.closest("li")?.querySelector(".cmd-text")?.textContent ?? "command"}`;
  try {
    const [ta, tb] = await Promise.all([ba, bb].map((b) => invoke("read_block", { session: b.session, start: b.start, end: b.end })));
    openDialog("Compare two commands", (body) => renderCompare(body, ta, tb, label(i), label(j)));
    document.querySelector("#dialog-host .dialog")?.classList.add("wide");
  } catch (e) { toast(String(e), 3500); }
}
$("compare-selected").onclick = () => activePane && compareSelected(activePane);
$("pick-all").onchange = (e) => {
  if (!activePane) return;
  activePane.blocks.forEach((_, i) => activePane.setPicked(i, e.target.checked));
  updateMultiBar();
};
$("analyze-selected").onclick = () => activePane && analyzeSelected(activePane);
$("clear-selected").onclick = () => {
  if (!activePane) return;
  [...activePane.picked].forEach((i) => activePane.setPicked(i, false));
  updateMultiBar();
};

function setSplitByEntry(v) {
  prefs.splitByEntry = v;
  savePrefs();
  $("split-entry").checked = v;
  document.querySelectorAll(".analyze-btn").forEach((b) => (b.textContent = v ? "Analyze" : "Analyze all"));
}
$("split-entry").onchange = (e) => setSplitByEntry(e.target.checked);
$("split-entry").checked = prefs.splitByEntry;

const MIN_TILE_W = 320;
const MIN_TILE_H = 140;

function layoutTab(tab) {
  // a zoomed pane fills the whole tab; the others stay alive but hidden
  const zoomed = tab.zoomed && tab.panes.includes(tab.zoomed) ? tab.zoomed : null;
  tab.zoomed = zoomed;
  for (const p of tab.panes) p.el.style.display = zoomed && p !== zoomed ? "none" : "";
  if (zoomed) {
    tab.grid.style.gridTemplateColumns = "minmax(0, 1fr)";
    tab.grid.style.gridTemplateRows = "minmax(0, 1fr)";
    return;
  }
  const n = Math.max(1, tab.panes.length);
  // as many columns as fit at the minimum tile width; extra tiles wrap onto more rows
  const maxCols = Math.max(1, Math.floor(($("stage").clientWidth || 1000) / MIN_TILE_W));
  const cols = Math.min(Math.ceil(Math.sqrt(n)), maxCols);
  const rows = Math.ceil(n / cols);
  // tiles never shrink below a usable size; a smaller window scrolls the tab instead
  tab.grid.style.gridTemplateColumns = `repeat(${cols}, minmax(${MIN_TILE_W}px, 1fr))`;
  tab.grid.style.gridTemplateRows = `repeat(${rows}, minmax(${MIN_TILE_H}px, 1fr))`;
  applyAutoFonts(tab);
}

function applyCommandOrder() {
  $("block-lists").classList.toggle("newest-bottom", prefs.newestBottom);
  scrollBlocksToEnd();
}
function scrollBlocksToEnd() {
  const el = $("blocks");
  if (prefs.newestBottom) el.scrollTop = el.scrollHeight;
}

function focusPane(pane) {
  if (!pane) return;
  activePane = pane;
  activeTab = pane.tab;
  pane.tab.last = pane;
  for (const p of panes.values()) p.el.classList.toggle("focused", p === pane);
  for (const t of tabs) for (const p of t.panes) p.listEl.hidden = p !== pane;
  scrollBlocksToEnd();
  updateMultiBar();
  pane.term.focus();
  updateStatus();
  const zl = document.getElementById("zoom-label");
  if (zl) zl.textContent = zoomPercent(pane);
}

function updateStatus() {
  $("lines").textContent = `${(activePane?.lines ?? 0).toLocaleString()} lines captured`;
  $("runfile").textContent = activePane?.runFile ?? "";
}

function splitActive() {
  if (activeTab) addPane(activeTab, activePane?.cwd);
}

let toastTimer = null;
function showToast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

function toggleZoomPane(pane = activePane) {
  if (!pane) return;
  const tab = pane.tab;
  tab.zoomed = tab.zoomed === pane ? null : pane;
  layoutTab(tab);
  focusPane(pane);
  requestAnimationFrame(() => tab.panes.forEach((p) => { try { p.fit.fit(); } catch {} }));
}

async function addPane(tab, cwd, font) {
  const pane = new Pane(tab, cwd, font);
  await pane.start();
  focusPane(pane);
  persist();
  return pane;
}

const runningIn = (list) => list.filter((p) => p.running && p.id !== null && !p.dead);
const visibleTabs = () => tabs.filter((t) => !t.bg);

// A tab with a running command is not closed before the user chose: stop it, keep it running in the background, or cancel.
function askBeforeClosing(list, what, stop, keep) {
  const busy = runningIn(list);
  if (!prefs.closeAsk || !busy.length) return stop();
  openDialog("A command is still running", (body) => {
    const names = busy.map((p) => p.running.cmdEl?.textContent || "a command").slice(0, 3).map((c) => "• " + (c.length > 70 ? c.slice(0, 67) + "…" : c));
    const text = Object.assign(document.createElement("div"), { className: "note" });
    text.style.whiteSpace = "pre-wrap";
    text.textContent = `Closing ${what} now would stop:\n${names.join("\n")}${busy.length > 3 ? `\n… and ${busy.length - 3} more` : ""}\n\n"Keep running" hides it; it stays in the list of background tasks (the ⏳ button in the tab bar) and tells you when it is done.`;
    const row = Object.assign(document.createElement("div"), { className: "bg-actions" });
    const mk = (label, fn, cls = "") => { const b = Object.assign(document.createElement("button"), { textContent: label, className: cls }); b.onclick = () => { closeDialog(); fn?.(); }; return b; };
    const keepBtn = mk("Keep running in the background", keep, "linkbtn");
    row.append(keepBtn, mk(`Stop and close`, stop), mk("Cancel"));
    body.append(text, row);
    setTimeout(() => keepBtn.focus(), 0);
  });
}

function closePane(pane, force = false) {
  const tab = pane.tab;
  if (!force && tab.panes.length > 0) {
    return askBeforeClosing([pane], "this terminal", () => closePane(pane, true), () => {
      if (tab.panes.length > 1) { movePanes([pane], null); sendToBackground(pane.tab); } else sendToBackground(tab);
    });
  }
  if (pane.id !== null) {
    panes.delete(pane.id);
    invoke("pty_close", { id: pane.id });
  }
  tab.panes = tab.panes.filter((p) => p !== pane);
  if (tab.last === pane) tab.last = null;
  const wasActive = activePane === pane;
  pane.dispose();
  if (tab.panes.length === 0) {
    closeTab(tab);
    return;
  }
  layoutTab(tab);
  if (wasActive) focusPane(tab.last ?? tab.panes[0]);
  persist();
}

// ---------------------------------------------------------------- tabs

function createTab() {
  const el = document.createElement("div");
  el.className = "tab";
  const grid = document.createElement("div");
  grid.className = "grid";
  el.append(grid);
  $("stage").append(el);
  const tab = { el, grid, panes: [], last: null };
  tabs.push(tab);
  selectTab(tab);
  return tab;
}

async function newTab(cwd, font, temp = prefs.tempFirst && !ISOLATED) {
  const tab = createTab();
  tab.temp = temp; // a temporary tab is not saved: not in the restored tabs, and its output is deleted when it closes
  renderTabBar(true);
  await addPane(tab, cwd, font);
  return tab;
}

function selectTab(tab) {
  activeTab = tab;
  tab.panes.forEach((p) => { p.alert = false; });
  for (const t of tabs) t.el.classList.toggle("active", t === tab);
  renderTabBar(true);
  const pane = tab.last ?? tab.panes[0];
  if (pane) {
    focusPane(pane);
    requestAnimationFrame(() => tab.panes.forEach((p) => { try { p.fit.fit(); } catch {} }));
  }
}

// Moves terminals (their shells keep running) into another tab, or into a new tab when target is null.
function movePanes(list, target) {
  if (!list.length) return;
  const from = list[0].tab;
  if (target === from || (!target && from.panes.length === list.length)) return;
  const dest = target ?? createTab();
  if (!target) dest.temp = from.temp; // terminals split off a temporary tab stay temporary
  for (const p of list) {
    from.panes = from.panes.filter((x) => x !== p);
    if (from.last === p) from.last = null;
    if (from.zoomed === p) from.zoomed = null;
    p.tab = dest;
    dest.panes.push(p);
    dest.grid.append(p.el);
  }
  dest.zoomed = null;
  if (!from.panes.length) {
    tabs.splice(tabs.indexOf(from), 1);
    from.el.remove();
  } else layoutTab(from);
  layoutTab(dest);
  selectTab(dest);
  focusPane(list[0]);
  requestAnimationFrame(() => dest.panes.forEach((p) => { try { p.fit.fit(); } catch {} }));
  persist();
}

// menu entries for "move into another tab"
function moveTabItems(list, label) {
  const from = list[0].tab;
  const items = tabs.filter((t) => t !== from).map((t) => [`${label}: ${tabs.indexOf(t) + 1}. ${tabTitle(t)}`, () => movePanes(list, t)]);
  if (from.panes.length > list.length) items.push([`${label}: a new tab`, () => movePanes(list, null)]);
  return items;
}

function sendToBackground(tab) {
  tab.bg = true;
  tab.el.classList.remove("active");
  const next = visibleTabs().find((t) => t !== tab);
  if (next) selectTab(next);
  else newTab(null);
  renderTabBar(true);
  persist();
  toast("Keeps running in the background (⏳ in the tab bar)", 3500);
}

function restoreFromBackground(tab) {
  tab.bg = false;
  tab.done = false;
  selectTab(tab);
  persist();
}

function closeTab(tab, force = false) {
  if (!force) return askBeforeClosing(tab.panes, "this tab", () => closeTab(tab, true), () => sendToBackground(tab));
  for (const p of [...tab.panes]) {
    if (p.id !== null) { panes.delete(p.id); invoke("pty_close", { id: p.id }); }
    p.dispose();
  }
  const idx = tabs.indexOf(tab);
  tabs.splice(idx, 1);
  tab.el.remove();
  if (visibleTabs().length === 0) {
    activePane = null;
    activeTab = null;
    newTab(null);
    return;
  }
  if (activeTab === tab || !tabs.includes(activeTab) || activeTab.bg) { const v = visibleTabs(); selectTab(v[Math.min(idx, v.length - 1)]); }
  else renderTabBar(true);
  persist();
}

const tabTitle = (tab) => tab.name || fmtPath(tab.panes[0]?.cwd, prefs.tabTitle); // name: given by hand

// A box in place of the tab's title. Enter or clicking away saves, Escape leaves it; empty goes back to the folder name.
let renaming = false;
function renameTab(tab) {
  const b = [...$("tabs").querySelectorAll(".tab-btn")].find((el) => el.tab === tab);
  if (!b || renaming) return;
  renaming = true;
  const input = Object.assign(document.createElement("input"), { className: "tab-rename", value: tabTitle(tab), maxLength: 40 });
  input.setAttribute("aria-label", "Tab name");
  const was = input.value;
  const finish = (save) => {
    if (!renaming) return;
    renaming = false;
    const name = input.value.trim();
    if (save && name !== was) tab.name = name || undefined;
    renderTabBar(true);
    persist();
    activePane?.term.focus();
  };
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); };
  input.onblur = () => finish(true);
  input.onpointerdown = input.onclick = input.onauxclick = (e) => e.stopPropagation();
  b.firstChild.replaceWith(input);
  input.focus();
  input.select();
}

// Drag a tab sideways to move it: it follows the pointer and the others slide out of its way, as in a browser.
// Pointer events rather than drag and drop: the web view keeps that for dropped files.
let tabDrag = null, tabDragged = false;
function startTabDrag(e, el) {
  if (e.button !== 0 || e.target.closest("button")) return;
  tabDragged = false;
  tabDrag = { el, x: e.clientX };
  window.addEventListener("pointermove", moveTabDrag);
  window.addEventListener("pointerup", endTabDrag);
  window.addEventListener("pointercancel", endTabDrag);
}
function moveTabDrag(e) {
  const d = tabDrag, host = $("tabs");
  if (!(e.buttons & 1)) return endTabDrag(); // released outside the window
  if (!tabDragged) {
    if (Math.abs(e.clientX - d.x) < 6) return; // still a click
    tabDragged = true;
    // where every tab is when the drag starts; the buttons stay there in the page and are only shifted on screen
    d.els = [...host.querySelectorAll(".tab-btn")];
    d.rects = d.els.map((b) => b.getBoundingClientRect());
    d.from = d.to = d.els.indexOf(d.el);
    d.scroll = host.scrollLeft;
    d.el.classList.add("dragging");
    host.classList.add("sorting");
  }
  const edge = host.getBoundingClientRect();
  if (e.clientX < edge.left + 24) host.scrollLeft -= 12;
  else if (e.clientX > edge.right - 24) host.scrollLeft += 12;
  const own = d.rects[d.from], first = d.rects[0], last = d.rects.at(-1);
  const moved = e.clientX - d.x + (host.scrollLeft - d.scroll);
  d.shift = Math.max(first.left - own.left, Math.min(moved, last.left + last.width - own.left - own.width));
  const step = own.width + (d.rects.length > 1 ? d.rects[1].left - first.left - first.width : 0);
  d.to = d.from;
  d.els.forEach((b, i) => {
    if (i === d.from) return;
    const middle = d.rects[i].left + d.rects[i].width / 2;
    let x = 0; // a neighbour steps aside once the dragged tab's leading edge passes its middle
    if (i > d.from && own.left + own.width + d.shift > middle) { x = -step; d.to++; }
    if (i < d.from && own.left + d.shift < middle) { x = step; d.to--; }
    b.style.transform = x ? `translateX(${x}px)` : "";
  });
  d.el.style.transform = `translateX(${d.shift}px)`;
}
function endTabDrag() {
  window.removeEventListener("pointermove", moveTabDrag);
  window.removeEventListener("pointerup", endTabDrag);
  window.removeEventListener("pointercancel", endTabDrag);
  const d = tabDrag, host = $("tabs");
  tabDrag = null;
  if (!tabDragged) return;
  host.classList.remove("sorting");
  const dropped = d.el.getBoundingClientRect().left;
  const order = d.els.map((b) => b.tab).filter((t) => tabs.includes(t) && !t.bg);
  const at = order.indexOf(d.el.tab);
  if (at >= 0) order.splice(d.to, 0, ...order.splice(at, 1));
  let i = 0; // background tabs have no button and keep their place
  tabs.splice(0, tabs.length, ...tabs.map((t) => (t.bg ? t : order[i++] ?? t)));
  renderTabBar(true);
  persist();
  const el = [...host.querySelectorAll(".tab-btn")].find((b) => b.tab === d.el.tab);
  if (!el) return;
  el.style.transform = `translateX(${dropped - el.getBoundingClientRect().left}px)`; // glide from where it was let go
  void el.offsetWidth;
  el.style.transition = "transform 0.15s ease";
  el.style.transform = "";
}

// A tab with a terminal whose output is not kept yet (moving terminals between tabs can mix both kinds).
const isTemp = (tab) => !!tab.temp || tab.panes.some((p) => p.temp);

// The Keep button: the tab's output, from its beginning, goes into History and the tab is restored next time.
async function keepTab(tab) {
  try {
    for (const p of tab.panes) {
      if (!p.temp || p.id === null) continue;
      p.runFile = await invoke("pty_keep", { id: p.id });
      p.temp = false;
    }
    tab.temp = false;
    toast("Kept: this tab's output is now in History", 3000);
  } catch (e) {
    toast(String(e), 6000);
  }
  renderTabBar(true);
  updateStatus();
  persist();
}

let lastBar = "";
let shownTab = ""; // the active tab's label when it was last scrolled into view
function renderTabBar(force = false) {
  if (tabDragged && tabDrag) return; // the buttons are being moved: draw again when the drag ends
  if (renaming) return; // draw again when the name is typed
  const sig = JSON.stringify(tabs.map((t) => [tabTitle(t), t === activeTab, t.panes.some((p) => p.alert), isTemp(t), !!t.bg, !!t.done]));
  if (!force && sig === lastBar) return;
  lastBar = sig;
  const host = $("tabs");
  if (!host.dataset.wheel) { host.dataset.wheel = "1"; host.addEventListener("wheel", (e) => { if (e.deltaX === 0) { host.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false }); }
  const scrolled = host.scrollLeft;
  host.replaceChildren();
  visibleTabs().forEach((tab) => {
    const b = document.createElement("div");
    b.className = "tab-btn" + (tab === activeTab ? " active" : "");
    b.title = fmtPath(tab.panes[0]?.cwd, "full");
    const title = document.createElement("span");
    title.textContent = (tab.panes.some((p) => p.alert) ? "● " : "") + (isTemp(tab) ? "◌ " : "") + tabTitle(tab);
    if (isTemp(tab)) title.title = "Temporary tab: not saved, its output is deleted when it closes";
    const x = document.createElement("button");
    x.textContent = "✕";
    x.setAttribute("aria-label", `Close tab ${tabTitle(tab)}`);
    x.onclick = (e) => { e.stopPropagation(); closeTab(tab); };
    b.append(title, x);
    const keepable = isTemp(tab) && !ISOLATED;
    if (keepable) {
      const keep = Object.assign(document.createElement("button"), { textContent: "Keep", className: "tab-keep", title: "Save this tab's output to History" });
      keep.onclick = (e) => { e.stopPropagation(); keepTab(tab); };
      b.insertBefore(keep, x);
    }
    b.tab = tab;
    b.onpointerdown = (e) => startTabDrag(e, b);
    b.onclick = (e) => {
      if (!tabDragged) { selectTab(tab); if (e.detail === 2) renameTab(tab); } // double-click
      tabDragged = false;
    };
    b.onauxclick = (e) => { if (e.button === 1) closeTab(tab); };
    b.oncontextmenu = (e) => {
      e.preventDefault();
      const items = moveTabItems([...tab.panes], "Combine into");
      showContextMenu(e.clientX, e.clientY, [["Rename tab", () => renameTab(tab)], ...items, ...(keepable ? [["Keep tab (save its output)", () => keepTab(tab)]] : []), ["Close tab", () => closeTab(tab)]]);
    };
    host.append(b);
  });
  const hidden = tabs.filter((t) => t.bg);
  if (hidden.length) {
    const done = hidden.filter((t) => t.done).length;
    const chip = Object.assign(document.createElement("button"), { className: "bg-chip" + (done ? " done" : ""), textContent: `⏳ ${hidden.length}${done ? ` (${done} done)` : ""}` });
    chip.title = "Background tasks: commands that keep running after their tab was closed";
    chip.onclick = (e) => {
      const r = chip.getBoundingClientRect();
      showContextMenu(r.left, r.bottom, hidden.flatMap((t) => {
        const label = `${t.done ? "✓ done" : "running"}: ${t.panes.map((p) => p.running?.cmdEl?.textContent || tabTitle(t)).join(", ").slice(0, 60)}`;
        return [[`Open — ${label}`, () => restoreFromBackground(t)], [`Close — ${label}`, () => closeTab(t, true)]];
      }));
    };
    host.append(chip);
  }
  // with many tabs the active one (and its Keep button) can be past the edge: bring it into view when it changes
  host.scrollLeft = scrolled;
  const on = host.querySelector(".tab-btn.active");
  const label = on ? `${tabs.indexOf(activeTab)} ${on.textContent}` : "";
  if (label !== shownTab) { shownTab = label; on?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }
}

function cycleTab(dir) {
  const v = visibleTabs();
  if (v.length < 2) return;
  selectTab(v[(v.indexOf(activeTab) + dir + v.length) % v.length]);
}

// ---------------------------------------------------------------- overview (all tabs at a glance)

function snapshot(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let i = Math.max(0, buf.length - 14); i < buf.length; i++) {
    out.push(buf.getLine(i)?.translateToString(true) ?? "");
  }
  return out.join("\n").trimEnd();
}

function toggleOverview(force) {
  const ov = $("overview");
  const show = force ?? ov.hidden;
  if (!show) { ov.hidden = true; activePane?.term.focus(); return; }
  ov.replaceChildren();
  const head = document.createElement("div");
  head.className = "ov-head";
  head.textContent = `${visibleTabs().length} ${visibleTabs().length === 1 ? "tab" : "tabs"}`;
  const grid = document.createElement("div");
  grid.className = "ov-grid";
  for (const tab of visibleTabs()) {
    const card = document.createElement("div");
    card.className = "ov-card" + (tab === activeTab ? " active" : "");
    const pre = document.createElement("pre");
    pre.textContent = snapshot((tab.last ?? tab.panes[0]).term);
    const cap = document.createElement("div");
    cap.className = "ov-cap";
    cap.textContent = tab.panes.length > 1 ? `${tabTitle(tab)} · ${tab.panes.length} panes` : tabTitle(tab);
    const x = document.createElement("button");
    x.textContent = "✕";
    x.setAttribute("aria-label", `Close tab ${tabTitle(tab)}`);
    x.onclick = (e) => { e.stopPropagation(); closeTab(tab); toggleOverview(true); };
    card.append(x, pre, cap);
    card.onclick = () => { ov.hidden = true; selectTab(tab); };
    grid.append(card);
  }
  const add = document.createElement("button");
  add.className = "ov-new";
  add.textContent = "+ New tab";
  add.onclick = () => { ov.hidden = true; newTab(activePane?.cwd); };
  ov.append(head, grid, add);
  ov.hidden = false;
}

// ---------------------------------------------------------------- command list panel

function setCommandsHidden(hidden) {
  prefs.commandsHidden = hidden;
  savePrefs();
  $("main").classList.toggle("cmd-hidden", hidden);
  $("blocks-toggle").textContent = hidden ? "‹" : "›";
  requestAnimationFrame(() => { for (const p of panes.values()) { try { p.fit.fit(); } catch {} } });
  placeBlocksToggle();
}
$("blocks-toggle").onclick = () => setCommandsHidden(!prefs.commandsHidden);
// The ‹ › button sits inside the Commands panel's left padding, measured from where the panel really is: a width guessed in CSS
// could put it over the terminal's scrollbar. With the panel hidden, the CSS puts it at the right edge.
function placeBlocksToggle() {
  const btn = $("blocks-toggle"), panel = $("blocks");
  const parent = btn.offsetParent;
  if (prefs.commandsHidden || !parent || !panel.offsetWidth) { btn.style.left = ""; btn.style.right = ""; return; }
  btn.style.right = "auto";
  btn.style.left = `${panel.getBoundingClientRect().left - parent.getBoundingClientRect().left + 1}px`;
}
if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => placeBlocksToggle()).observe($("blocks"));
window.addEventListener("resize", () => placeBlocksToggle());

// ---------------------------------------------------------------- zoom, fullscreen

const clampFont = (px) => Math.min(32, Math.max(8, px));
const zoomPercent = (pane) => `${Math.round(((pane?.font ?? prefs.font) / FONT_DEFAULT) * 100)}%`;

// Text size: the default (Preferences), optionally scaled down as a tab gets more terminals,
// and zoom by hand, which applies to one terminal only so the others are not redrawn.
function autoFontFor(n) {
  const factor = n <= 1 ? 1 : n === 2 ? 0.93 : n <= 4 ? 0.86 : n <= 6 ? 0.79 : 0.72;
  return clampFont(Math.round(prefs.font * factor));
}
const baseFontFor = (tab) => (prefs.autoSize ? autoFontFor(tab.panes.length) : prefs.font);

function applyPaneFont(pane, px) {
  px = clampFont(px);
  if (!pane.term || pane.font === px) return;
  pane.font = px;
  pane.term.options.fontSize = px;
  try { pane.fit.fit(); } catch {}
  const label = document.getElementById("zoom-label");
  if (label && pane === activePane) label.textContent = zoomPercent(pane);
  persist();
}

function applyAutoFonts(tab) {
  for (const p of tab.panes) if (!p.manual) applyPaneFont(p, baseFontFor(tab));
}

function setPaneFont(pane, px) {
  if (!pane) return;
  pane.manual = true;
  applyPaneFont(pane, px);
}

function resetPaneFont(pane) {
  if (!pane) return;
  pane.manual = false;
  applyPaneFont(pane, baseFontFor(pane.tab));
}

// Zoom every terminal by the same step; terminals zoomed by hand keep their difference.
function zoomAll(delta) {
  prefs.font = clampFont(prefs.font + delta);
  savePrefs();
  for (const p of panes.values()) applyPaneFont(p, p.manual ? p.font + delta : baseFontFor(p.tab));
  refreshZoomLabels();
}

function refreshZoomLabels() {
  const a = document.getElementById("zoom-all-label");
  const t = document.getElementById("zoom-label");
  if (a) a.textContent = zoomPercent(null);
  if (t) t.textContent = zoomPercent(activePane);
}

// the default size for new terminals (Preferences); also resets every open terminal to it
function setDefaultFont(px) {
  prefs.font = clampFont(px);
  savePrefs();
  for (const p of panes.values()) resetPaneFont(p);
  refreshZoomLabels();
}

// Simple mode only hides things (CSS on body.simple and a shorter menu); every feature stays reachable by its shortcut.
function setSimpleMode(on) {
  prefs.simpleMode = on;
  prefs.simpleAsked = true;
  document.querySelector(".simple-ask")?.remove();
  savePrefs();
  document.body.classList.toggle("simple", on);
}

function setAlwaysOnTop(on) {
  prefs.alwaysOnTop = on;
  savePrefs();
  getCurrentWindow().setAlwaysOnTop(on).catch(() => {});
}

async function toggleFullscreen() {
  const w = getCurrentWindow();
  await w.setFullscreen(!(await w.isFullscreen()));
}

// ---------------------------------------------------------------- keyboard shortcuts

const ACTIONS = [
  { id: "newTab", label: "New tab", combo: "Ctrl+Shift+T" },
  { id: "splitPane", label: "Split pane", combo: "Ctrl+Shift+D" },
  { id: "closePane", label: "Close pane or tab", combo: "Ctrl+Shift+W" },
  { id: "zoomPane", label: "Zoom pane (toggle)", combo: "Ctrl+Shift+Z" },
  { id: "overview", label: "Show open tabs", combo: "Ctrl+Shift+O" },
  { id: "prevTab", label: "Previous tab", combo: "Ctrl+PageUp" },
  { id: "nextTab", label: "Next tab", combo: "Ctrl+PageDown" },
  { id: "copy", label: "Copy selection", combo: "Ctrl+Shift+C" },
  { id: "find", label: "Find in terminal", combo: "Ctrl+Shift+F" },
  { id: "analyzeText", label: "Analyze pasted text", combo: "Ctrl+Shift+L" },
  { id: "queueAdd", label: "Add commands to the queue", combo: "Ctrl+Shift+E" },
  { id: "commands", label: "Show or hide command list", combo: "Ctrl+Shift+B" },
  { id: "zoomIn", label: "Zoom in", combo: "Ctrl+=" },
  { id: "zoomOut", label: "Zoom out", combo: "Ctrl+-" },
  { id: "zoomReset", label: "Reset zoom", combo: "Ctrl+0" },
  { id: "zoomAllIn", label: "Zoom all terminals in", combo: "Ctrl+Alt+=" },
  { id: "zoomAllOut", label: "Zoom all terminals out", combo: "Ctrl+Alt+-" },
  { id: "zoomAllReset", label: "Reset zoom of all terminals", combo: "Ctrl+Alt+0" },
  { id: "fullscreen", label: "Fullscreen", combo: "F11" },
  { id: "prefs", label: "Preferences", combo: "Ctrl+," },
  { id: "shortcuts", label: "Keyboard shortcuts", combo: "Ctrl+Shift+/" },
];
const comboFor = (a) => prefs.keys[a.id] ?? a.combo;
const pretty = (c) => c.replace("Ctrl+Shift+/", "Ctrl+?").replace("Ctrl+Shift+=", "Ctrl++");
const labelFor = (id) => pretty(comboFor(ACTIONS.find((a) => a.id === id)));

const MODIFIER_CODES = new Set(["ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight"]);
const PUNCT = { Slash: "/", Comma: ",", Period: ".", Equal: "=", Minus: "-", Semicolon: ";", Quote: "'", Backquote: "`", BracketLeft: "[", BracketRight: "]", Backslash: "\\" };

function comboOf(e) {
  if (MODIFIER_CODES.has(e.code)) return null;
  let name = e.code;
  if (name.startsWith("Key")) name = name.slice(3);
  else if (name.startsWith("Digit")) name = name.slice(5);
  else if (PUNCT[name]) name = PUNCT[name];
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(name);
  return parts.join("+");
}

let recorder = null; // set while the shortcuts dialog is waiting for a key

function runAction(id) {
  const analyzeOpen = !!document.getElementById("analyze");
  switch (id) {
    case "newTab": newTab(activePane?.cwd); return true;
    case "splitPane": splitActive(); return true;
    case "closePane": if (activePane) closePane(activePane); return true;
    case "zoomPane": toggleZoomPane(); return true;
    case "overview": toggleOverview(); return true;
    case "prevTab": cycleTab(-1); return true;
    case "nextTab": cycleTab(1); return true;
    case "copy": {
      const text = activePane?.selectedText();
      if (text && !analyzeOpen) { navigator.clipboard.writeText(maskCopy(text)).then(copiedToast); return true; }
      return false; // nothing selected: let the key through
    }
    case "analyzeText": showPasteDialog(); return true;
    case "queueAdd": showQueueDialog(); return true;
    case "commands": setCommandsHidden(!prefs.commandsHidden); return true;
    case "find": if (activePane) activePane.toggleFind(true); return true;
    case "zoomIn": if (analyzeOpen) return false; setPaneFont(activePane, (activePane?.font ?? prefs.font) + 1); return true;
    case "zoomOut": if (analyzeOpen) return false; setPaneFont(activePane, (activePane?.font ?? prefs.font) - 1); return true;
    case "zoomAllIn": if (analyzeOpen) return false; zoomAll(1); return true;
    case "zoomAllOut": if (analyzeOpen) return false; zoomAll(-1); return true;
    case "zoomAllReset": if (analyzeOpen) return false; setDefaultFont(FONT_DEFAULT); return true;
    case "zoomReset": if (analyzeOpen) return false; resetPaneFont(activePane); return true;
    case "fullscreen": toggleFullscreen(); return true;
    case "prefs": showPreferences(); return true;
    case "shortcuts": showShortcuts(); return true;
  }
  return false;
}

function handleShortcut(e) {
  if (e.type !== "keydown") return false;
  const combo = comboOf(e);
  if (!combo) return false;
  if (recorder) { recorder(combo); return true; }
  if (combo === "Escape") {
    if (!$("dialog-host").hidden) { closeDialog(); return true; }
    if (!$("overview").hidden) { toggleOverview(false); return true; }
    return false;
  }
  if (!$("dialog-host").hidden && (combo === "Ctrl+F" || combo === "Ctrl+Shift+F")) {
    const q = document.querySelector("#dialog-host .dialog-search, #dialog-host .dict-search");
    if (q) { q.focus(); q.select(); q.scrollIntoView?.({ block: "nearest" }); return true; }
  }
  const alt = /^Alt\+([1-9])$/.exec(combo);
  if (alt) {
    const t = visibleTabs()[Number(alt[1]) - 1];
    if (t) { selectTab(t); return true; }
    return false;
  }
  for (const a of ACTIONS) {
    if (comboFor(a) === combo || (a.id === "zoomIn" && combo === "Ctrl+Shift+=")) return runAction(a.id);
  }
  return false;
}
// capture phase: handled before xterm sees the key, so shortcuts never reach the shell
document.addEventListener("keydown", (e) => {
  if (handleShortcut(e)) { e.preventDefault(); e.stopPropagation(); }
}, true);

// ---------------------------------------------------------------- dialogs

function closeDialog() {
  const host = $("dialog-host");
  host.hidden = true;
  host.replaceChildren();
  recorder = null;
  activePane?.term.focus();
}

// A search box over a dialog's rows. Every typed word must be in the row; a matching section heading keeps its whole section.
function dialogSearch(body, placeholder) {
  const q = Object.assign(document.createElement("input"), { type: "search", placeholder: `${placeholder} (Ctrl+F)`, className: "dialog-search", ariaLabel: placeholder, spellcheck: false, autocomplete: "off" });
  const none = Object.assign(document.createElement("div"), { className: "note", textContent: "Nothing found.", hidden: true });
  const apply = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    const has = (el) => words.every((w) => el.textContent.toLowerCase().includes(w));
    let head = null, whole = false, found = false;
    for (const el of body.children) {
      if (el.tagName === "H3") { head = el; whole = words.length > 0 && has(el); el.hidden = words.length > 0 && !whole; found ||= whole; continue; }
      const row = el.matches(".opt, .preset");
      const show = !words.length || whole || (row && has(el));
      el.hidden = !show;
      if (show && row) { found = true; if (head) head.hidden = false; }
    }
    none.hidden = !words.length || found;
  };
  q.oninput = apply;
  new MutationObserver(apply).observe(body, { childList: true }); // the shortcuts list is redrawn after a change
  return { q, none, apply };
}

function openDialog(title, build, { search } = {}) {
  const host = $("dialog-host");
  host.replaceChildren();
  const box = document.createElement("div");
  box.className = "dialog";
  const head = document.createElement("header");
  const t = document.createElement("span");
  t.textContent = title;
  const x = document.createElement("button");
  x.textContent = "✕";
  x.setAttribute("aria-label", "Close");
  x.onclick = closeDialog;
  head.append(t, x);
  const body = document.createElement("div");
  body.className = "body";
  const top = Object.assign(document.createElement("div"), { className: "dialog-top" }); // stays put while the rows scroll
  top.append(head);
  box.append(top, body);
  const found = search ? dialogSearch(body, search) : null;
  if (found) { top.append(found.q); box.append(found.none); }
  host.append(box);
  host.onmousedown = (e) => { if (e.target === host) closeDialog(); };
  build(body);
  host.hidden = false;
  found?.q.focus();
}

function opt(label, control) {
  const row = document.createElement("div");
  row.className = "opt";
  const l = document.createElement("span");
  l.textContent = label;
  row.append(l, control);
  return row;
}
const heading = (t) => Object.assign(document.createElement("h3"), { textContent: t });

function showPreferences() {
  openDialog("Preferences", (body) => {
    const theme = document.createElement("select");
    for (const [v, l] of [["auto", "Follow system"], ["light", "Light"], ["dark", "Dark"]]) theme.add(new Option(l, v, false, prefs.theme === v));
    theme.onchange = () => setTheme(theme.value);

    const font = document.createElement("input");
    font.type = "number"; font.min = 8; font.max = 32; font.value = prefs.font;
    font.onchange = () => setDefaultFont(Number(font.value) || FONT_DEFAULT);

    const titleStyle = document.createElement("select");
    for (const [v, l] of [["folder", "Folder name (src)"], ["short", "Shortened path (~/p/L/src)"], ["full", "Full path (~/projects/Local/src)"]]) {
      titleStyle.add(new Option(l, v, false, prefs.tabTitle === v));
    }
    titleStyle.onchange = () => { prefs.tabTitle = titleStyle.value; savePrefs(); renderTabBar(true); };

    const auto = document.createElement("input");
    auto.type = "checkbox"; auto.checked = prefs.autoSize;
    auto.onchange = () => { prefs.autoSize = auto.checked; savePrefs(); tabs.forEach(applyAutoFonts); };

    const restore = document.createElement("input");
    restore.type = "checkbox"; restore.checked = prefs.restoreDirs;
    restore.onchange = () => { prefs.restoreDirs = restore.checked; savePrefs(); };

    const scroll = document.createElement("input");
    scroll.type = "number"; scroll.min = 500; scroll.max = 200000; scroll.step = 500; scroll.value = prefs.scrollback;
    scroll.onchange = () => {
      prefs.scrollback = Math.min(200000, Math.max(500, Number(scroll.value) || 5000));
      savePrefs();
      for (const p of panes.values()) p.term.options.scrollback = prefs.scrollback;
    };

    const fmtBytes = (n) => (n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
    const mask = document.createElement("input");
    mask.type = "checkbox"; mask.checked = loadMask().on;
    mask.onchange = () => saveMask({ ...loadMask(), on: mask.checked });

    const links = document.createElement("input");
    links.type = "checkbox"; links.checked = prefs.folderLinks;
    links.onchange = () => { prefs.folderLinks = links.checked; savePrefs(); };

    const pkg = document.createElement("input");
    pkg.type = "checkbox"; pkg.checked = prefs.pkgClick;
    pkg.onchange = () => { prefs.pkgClick = pkg.checked; savePrefs(); };

    const closeAsk = document.createElement("input");
    closeAsk.type = "checkbox"; closeAsk.checked = prefs.closeAsk;
    closeAsk.onchange = () => { prefs.closeAsk = closeAsk.checked; savePrefs(); };

    const scope = document.createElement("input");
    scope.type = "checkbox"; scope.checked = prefs.ownScope;
    scope.onchange = () => { prefs.ownScope = scope.checked; savePrefs(); };
    const tempFirst = document.createElement("input");
    tempFirst.type = "checkbox"; tempFirst.checked = prefs.tempFirst;
    tempFirst.onchange = () => { prefs.tempFirst = tempFirst.checked; savePrefs(); };
    const noPager = document.createElement("input");
    noPager.type = "checkbox"; noPager.checked = prefs.noPager;
    noPager.onchange = () => { prefs.noPager = noPager.checked; savePrefs(); };
    const winShell = document.createElement("select");
    for (const [v, l] of [["powershell", "PowerShell (ls works, command list)"], ["cmd", "Command Prompt (cmd.exe, no command list)"]]) winShell.add(new Option(l, v, false, prefs.winShell === v));
    winShell.onchange = () => { prefs.winShell = winShell.value; savePrefs(); };

    const split = document.createElement("input");
    split.type = "checkbox"; split.checked = prefs.splitByEntry;
    split.onchange = () => setSplitByEntry(split.checked);

    const order = document.createElement("select");
    for (const [v, l] of [[false, "Newest at the top"], [true, "Newest at the bottom (follows new commands)"]]) order.add(new Option(l, v, false, prefs.newestBottom === v));
    order.onchange = () => { prefs.newestBottom = order.value === "true"; savePrefs(); applyCommandOrder(); };

    const age = document.createElement("input");
    age.type = "number"; age.min = 0; age.max = 100000; age.value = prefs.cleanAge;
    const unit = document.createElement("select");
    for (const u of Object.keys(CLEAN_UNITS)) unit.add(new Option(u + "s", u, false, prefs.cleanUnit === u));
    const ageRow = document.createElement("span");
    ageRow.append(age, " ", unit);
    const maxMb = document.createElement("input");
    maxMb.type = "number"; maxMb.min = 0; maxMb.max = 10000000; maxMb.value = prefs.cleanMaxMb;
    const whole = document.createElement("select");
    for (const [v, l] of [[false, "Delete the oldest until it fits"], [true, "Delete all closed output"]]) whole.add(new Option(l, v, false, prefs.cleanWhole === v));
    const cAge = document.createElement("input");
    cAge.type = "number"; cAge.min = 0; cAge.max = 100000; cAge.value = prefs.compressAge;
    const cUnit = document.createElement("select");
    for (const u of Object.keys(CLEAN_UNITS)) cUnit.add(new Option(u + "s", u, false, prefs.compressUnit === u));
    const cAgeRow = document.createElement("span");
    cAgeRow.append(cAge, " ", cUnit);
    const cMaxMb = document.createElement("input");
    cMaxMb.type = "number"; cMaxMb.min = 0; cMaxMb.max = 10000000; cMaxMb.value = prefs.compressMaxMb;
    const usage = document.createElement("span");
    const showUsage = async () => {
      try { const [n, b] = await invoke("runs_usage"); usage.textContent = `${n} files, ${fmtBytes(b)}`; } catch {}
    };
    showUsage();
    const saveClean = () => {
      prefs.cleanAge = Math.min(100000, Math.max(0, Math.floor(Number(age.value)) || 0));
      prefs.cleanUnit = unit.value;
      prefs.cleanMaxMb = Math.min(10000000, Math.max(0, Number(maxMb.value) || 0));
      prefs.cleanWhole = whole.value === "true";
      prefs.compressAge = Math.min(100000, Math.max(0, Math.floor(Number(cAge.value)) || 0));
      prefs.compressUnit = cUnit.value;
      prefs.compressMaxMb = Math.min(10000000, Math.max(0, Number(cMaxMb.value) || 0));
      savePrefs();
    };
    for (const el of [age, unit, maxMb, whole, cAge, cUnit, cMaxMb]) el.onchange = saveClean;
    const clean = document.createElement("button");
    clean.textContent = "Clean up now";
    clean.title = "Applies the two rules above to closed terminals' saved output; open terminals are never touched";
    clean.onclick = async () => {
      saveClean();
      try {
        const { packed, removed } = await runCleanup();
        const parts = [];
        if (packed?.[0]) parts.push(`compressed ${packed[0]} files, saved ${fmtBytes(packed[1])}`);
        if (removed?.[0]) parts.push(`removed ${removed[0]} files, freed ${fmtBytes(removed[1])}`);
        usage.textContent = packed === null && removed === null ? "Set a rule above first" : parts.length ? `Done: ${parts.join("; ")}` : "Nothing to do";
        setTimeout(showUsage, 2500);
      } catch (e) { usage.textContent = String(e); }
    };
    const cleanRow = document.createElement("span");
    cleanRow.append(clean, " ", usage);

    const plainMenu = document.createElement("input");
    plainMenu.type = "checkbox"; plainMenu.checked = prefs.plainMenu;
    plainMenu.onchange = () => { prefs.plainMenu = plainMenu.checked; savePrefs(); };

    const simple = document.createElement("input");
    simple.type = "checkbox"; simple.checked = prefs.simpleMode;
    simple.onchange = () => setSimpleMode(simple.checked);

    const reader = document.createElement("input");
    reader.type = "checkbox"; reader.checked = prefs.screenReader;
    reader.onchange = () => { prefs.screenReader = reader.checked; savePrefs(); for (const p of panes.values()) p.term.options.screenReaderMode = reader.checked; };

    const onTop = document.createElement("input");
    onTop.type = "checkbox"; onTop.checked = prefs.alwaysOnTop;
    onTop.onchange = () => setAlwaysOnTop(onTop.checked);

    const copyStyle = document.createElement("select");
    for (const [v, l] of [["terminal", "Terminal: Ctrl+Shift+C / Ctrl+Shift+V (Ctrl+C always interrupts)"], ["windows", "Windows: Ctrl+C copies when text is selected, Ctrl+V pastes"]]) copyStyle.add(new Option(l, v, false, prefs.copyStyle === v));
    copyStyle.onchange = () => { prefs.copyStyle = copyStyle.value; savePrefs(); };

    const fix = document.createElement("select");
    for (const [v, l] of [["off", "Off"], ["passive", "Passive: offer a fix after a command is not found"], ["prefill", "Prefill: type the fix on the line, you press Enter"], ["aggressive", "Aggressive: also run it when sure and harmless"]]) fix.add(new Option(l, v, false, prefs.autoFix === v));
    fix.onchange = () => { prefs.autoFix = fix.value; savePrefs(); };
    const fixLevel = document.createElement("select");
    for (const [v, l] of [["high", "High: only near-certain fixes"], ["medium", "Medium"], ["low", "Low: also unsure guesses"]]) fixLevel.add(new Option(l, v, false, prefs.autoFixLevel === v));
    fixLevel.onchange = () => { prefs.autoFixLevel = fixLevel.value; savePrefs(); };

    body.append(
      heading("Appearance"), opt("Theme", theme), opt("Font size", font),
      opt("Simple mode (hide colour buttons, queue buttons, multi-select and automation; shortcuts still work)", simple),
      opt("Plain menu (every item at once, no folding sections)", plainMenu),
      opt("Always on top (keep the window above other windows)", onTop),
      opt("Screen reader support in terminals (can slow down large output)", reader),
      opt("Smaller text when a tab has more terminals", auto),
      heading("Tabs"), opt("Tab title", titleStyle),
      heading("Startup"), opt("Restore directories on start", restore),
      heading("Terminal"), opt("Copy and paste keys", copyStyle),
 opt("Scrollback lines (full output is always saved to disk)", scroll),
      opt("Ctrl+click a folder or file name in the output to open it (archives are listed)", links),
      opt("Ctrl+click a package name in an install command to type that command (you press Enter)", pkg),
      opt("Closing a tab or terminal while a command runs: ask first (stop it, or keep it running in the background)", closeAsk),
      opt("New tabs are temporary until you press Keep on the tab: closing an unkept tab, or a crash, loses its output, and it is not in History until kept (tabs opened from now on)", tempFirst),
      opt("No pager: git log, journalctl, systemctl status, man and the like print everything at once instead of stopping at \"lines 1-37\" (terminals opened from now on; commands run with sudo still use the pager)", noPager),
      ...(IS_WIN ? [opt("Windows: shell for new terminals (applies to terminals opened from now on)", winShell)] : []),
      ...(IS_WIN ? [] : [opt("Linux: start new terminals in their own systemd scope (a runaway program is stopped without taking Digterm along; applies to terminals opened from now on)", scope)]),
      heading("Autocorrect"), opt("Commands that are not found (typos, Windows names on Linux)", fix), opt("How sure a fix must be to run by itself", fixLevel),
      heading("Privacy"), opt("Hide secrets, IPs, emails and MAC addresses when copying (details in the viewer)", mask),
      heading("Commands list"), opt("Order", order),
      opt("Analyze one command at a time (off: Analyze opens the whole run)", split),
      heading("Saved output"), opt("Delete output older than (0 = never)", ageRow),
      opt("Keep saved output under this size in MB (0 = no limit)", maxMb), opt("When over that size", whole),
      opt("Compress output older than (0 = never; kept, but about 10 times smaller)", cAgeRow),
      opt("Compress the oldest when uncompressed output is over this many MB (0 = no limit)", cMaxMb),
      opt("Disk used", cleanRow),
    );
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "Highlight words and folding are set inside the output viewer. Keyboard shortcuts are under the menu.";
    body.append(note);
  }, { search: "Search settings" });
}

function showPasteDialog() {
  openDialog("Analyze pasted text", (body) => {
    const area = document.createElement("textarea");
    area.placeholder = "Paste a log here (for example copied from another terminal)…";
    area.style.cssText = "width:100%;height:300px;box-sizing:border-box;font-family:monospace;font-size:12px;color:inherit;background:var(--bg);border:1px solid var(--line2);border-radius:6px;padding:8px;resize:vertical";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:10px";
    const mk = (text, fn) => Object.assign(document.createElement("button"), { className: "linkbtn", textContent: text, onclick: fn });
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "Open file… takes files up to 20 MB. For bigger ones drop the file onto the window. Nothing is uploaded; it stays on this computer.";
    const picker = Object.assign(document.createElement("input"), { type: "file", hidden: true });
    picker.onchange = async () => {
      const f = picker.files?.[0];
      if (!f) return;
      if (f.size > 20 * 1024 * 1024) { note.textContent = `${f.name} is ${(f.size / 1048576).toFixed(0)} MB: too big for this button. Drop it onto the window instead, which opens big files without loading them whole.`; return; }
      let text;
      try { text = await f.text(); } catch { note.textContent = "Could not read that file."; return; }
      closeDialog();
      openAnalyze({ label: `File: ${f.name}`, importText: text });
    };
    row.append(
      mk("Open file…", () => picker.click()),
      mk("Paste from clipboard", async () => { try { area.value = await readClipboard(); } catch (e) { pasteFailed(e); } }),
      mk("Analyze", () => {
        const text = area.value;
        if (!text) return;
        closeDialog();
        openAnalyze({ label: "Pasted text", importText: text });
      }),
    );
    body.append(area, row, note, picker);
    area.focus();
  });
}

const syncCommands = () => invoke("save_commands", { text: commandsFile(loadCommands()) }).catch((e) => toast(`Your commands were not saved: ${e}`, 5000));

// The "My commands" part of the dictionary dialog.
function myCommandsSection() {
  const box = document.createElement("div");
  box.className = "mine";
  const list = document.createElement("div");
  const form = document.createElement("form");
  const field = (label, placeholder) => Object.assign(document.createElement("input"), { placeholder, ariaLabel: label, spellcheck: false, autocomplete: "off", autocapitalize: "off" });
  const name = field("When I type", "When I type: main.py, py or *.py");
  const run = field("Run", "Run: python3 main.py, python3 or python3 *");
  const add = Object.assign(document.createElement("button"), { type: "submit", textContent: "Add", className: "linkbtn" });
  const warn = Object.assign(document.createElement("div"), { className: "warn" });
  const store = (next) => { saveCommands(next); syncCommands(); render(); };
  const render = () => {
    list.replaceChildren(...loadCommands().map((c) => {
      const row = Object.assign(document.createElement("div"), { className: "mine-row" });
      const text = Object.assign(document.createElement("code"), { textContent: `${c.name}  →  ${c.run}` });
      const del = Object.assign(document.createElement("button"), { type: "button", textContent: "Remove" });
      del.onclick = () => store(loadCommands().filter((x) => x.name !== c.name));
      row.append(text, del);
      return row;
    }));
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const c = normalizeCommand({ name: name.value, run: run.value });
    if (!c) { warn.textContent = "Write one word without spaces or / (or *.ending), and the command to run."; return; }
    warn.textContent = "";
    name.value = run.value = "";
    store([...loadCommands().filter((x) => x.name !== c.name), c]);
    name.focus();
  };
  form.append(name, run, add);
  const note = Object.assign(document.createElement("div"), { className: "note" });
  note.textContent = IS_WIN
    ? "Not available in PowerShell or cmd yet (bash and zsh only)."
    : 'Works for words the shell does not know. A word keeps what follows it (py → python3 makes "py app.py" run "python3 app.py"); in *.py, * is the name you typed. A cd inside such a command does not stick.';
  box.append(Object.assign(document.createElement("h4"), { textContent: "My commands" }), list, form, warn, note);
  render();
  return box;
}

function showCommandDictionary() {
  openDialog("Linux / Windows commands", (body) => {
    const q = document.createElement("input");
    q.placeholder = "Search (for example: delete, ps, network)";
    q.className = "dict-search";
    const table = document.createElement("table");
    table.className = "dict";
    const render = () => {
      table.replaceChildren();
      const head = table.insertRow();
      for (const c of COLUMNS) head.append(Object.assign(document.createElement("th"), { textContent: c }));
      for (const r of searchCommands(q.value)) {
        const tr = table.insertRow();
        r.forEach((c, i) => {
          const td = tr.insertCell();
          td.textContent = c;
          if (i > 0) { td.title = "Click to copy"; td.onclick = () => navigator.clipboard.writeText(c).then(copiedToast).catch(() => {}); }
        });
      }
    };
    q.oninput = render;
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "A reference only: nothing is translated or run. Click a command to copy it.";
    body.append(myCommandsSection(), q, table, note);
    render();
    q.focus();
  });
}

function showQueueDialog() {
  if (!activePane || activePane.id === null) return toast("Open a terminal first");
  const pane = activePane;
  openDialog("Add to queue", (body) => {
    const area = document.createElement("textarea");
    area.placeholder = "One command per line. They run in this terminal after the current command and anything already queued.";
    area.rows = 6;
    area.className = "batch-area";
    const stop = document.createElement("input");
    stop.type = "checkbox";
    const go = Object.assign(document.createElement("button"), { textContent: "Add to queue" });
    const warn = document.createElement("div");
    warn.className = "warn";
    go.onclick = () => {
      const lines = parseLines(area.value);
      if (!lines.length) return void (warn.textContent = "Type at least one command.");
      closeDialog();
      pane.enqueue(lines, stop.checked);
    };
    body.append(area, opt("Stop the queue if a command fails", stop), warn, go);
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = pane.running ? "A command is running here: these start when it finishes." : "Nothing is running here, so the first one starts now.";
    body.append(note);
    area.focus();
  });
}

function showBatchDialog() {
  openDialog("Run commands one by one", (body) => {
    const area = document.createElement("textarea");
    area.placeholder = "One command per line. Each runs after the previous one has finished.\nLines starting with # are skipped.";
    area.rows = 8;
    area.className = "batch-area";
    const mode = document.createElement("select");
    for (const [v, l] of [["now", "Start now"], ["in", "Start in … minutes"], ["at", "Start at a time (HH:MM)"]]) mode.add(new Option(l, v));
    const when = document.createElement("input");
    when.size = 6;
    when.hidden = true;
    mode.onchange = () => { when.hidden = mode.value === "now"; when.placeholder = mode.value === "in" ? "10" : "23:30"; };
    const stop = document.createElement("input");
    stop.type = "checkbox"; stop.checked = true;
    const warn = document.createElement("div");
    warn.className = "warn";
    const go = Object.assign(document.createElement("button"), { textContent: "Start" });
    go.onclick = () => {
      const lines = parseLines(area.value);
      const delay = startDelayMs(mode.value, when.value);
      if (!lines.length) return void (warn.textContent = "Type at least one command.");
      if (delay === null) return void (warn.textContent = mode.value === "in" ? "Minutes must be a number." : "Use a time like 23:30.");
      if (!activePane || activePane.id === null) return void (warn.textContent = "Open a terminal first.");
      if (activePane.running) return void (warn.textContent = "A command is still running in this terminal.");
      const text = mode.value === "in" ? `starting in ${when.value} min` : `starting at ${when.value.trim()}`;
      const pane = activePane;
      closeDialog();
      pane.startQueue(lines, delay, stop.checked, text);
    };
    const row = document.createElement("div");
    row.className = "batch-row";
    row.append(mode, when);
    body.append(area, row, opt("Stop if a command fails", stop), warn, go);
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "Runs in the active terminal. A command you type yourself while the queue runs counts as a step finishing, so wait for it to end.";
    body.append(note);
    area.focus();
  });
}

// ---------------------------------------------------------------- colour buttons

let launchers = loadLaunchers();
let triggers = loadTriggers();
const launched = new Map(); // button id -> the Pane it started
const launcherBusy = (l) => {
  const p = launched.get(l.id);
  return !!p && [...panes.values()].includes(p) && !!(p.running || p.queue);
};

function runLauncher(l) {
  const old = launched.get(l.id);
  const lines = parseLines(l.commands);
  if (CONTROL.test(l.cwd)) return toast("The folder of this button contains control characters");
  // checked before anything is asked, so nothing typed into the input boxes gets thrown away
  if ((l.where === "tab" || l.where === "split") && launcherBusy(l)) { selectTab(old.tab); focusPane(old); return; } // already running in its own tab or pane: show it
  if ((l.where === "current" || l.where === "paste") && activePane?.running) return toast("A command is still running in this terminal");
  if (lines.some((line) => inputParts(line, IS_WIN).length > 1)) {
    // input values are quoted for the shell they go to: the active terminal's, or the one a new terminal gets
    const winShell = l.where === "current" || l.where === "paste" ? activePane?.winShell : prefs.winShell;
    return askInputs(l.name, lines, l.where === "paste" ? "Type it" : "Run", shellKind(winShell), (filled) => startLauncher(l, filled));
  }
  return startLauncher(l, lines);
}

// The command with its input boxes in place. Tab goes to the next box, Enter finishes. Boxes with the same hint share one value.
function askInputs(title, lines, action, kind, done) {
  openDialog(title, (body) => {
    const form = document.createElement("form");
    const boxes = [];
    const warn = Object.assign(document.createElement("div"), { className: "warn" });
    const size = (b) => { b.size = Math.max(b.value.length, b.placeholder.length, 8) + 1; };
    const rows = lines.map((line) => {
      const row = Object.assign(document.createElement("div"), { className: "fill-line" });
      const parts = inputParts(line, IS_WIN).map((part) => {
        if (typeof part === "string") { row.append(part); return part; }
        const box = Object.assign(document.createElement("input"), { type: "text", placeholder: part.hint || "write here", spellcheck: false, autocomplete: "off", autocapitalize: "off" });
        box.setAttribute("aria-label", part.hint || "Value");
        box.oninput = () => {
          warn.textContent = "";
          for (const o of boxes) if (o === box || (part.hint && o.dataset.hint === part.hint)) { o.value = box.value; size(o); }
        };
        box.dataset.hint = part.hint;
        size(box);
        boxes.push(box);
        row.append(box);
        return { box, quote: part.quote };
      });
      form.append(row);
      return parts;
    });
    const note = Object.assign(document.createElement("div"), { className: "note", textContent: "Tab: next box. Enter: finish. What you write is passed to the command as plain text." });
    const go = Object.assign(document.createElement("button"), { type: "submit", textContent: action, className: "linkbtn" });
    form.onsubmit = (e) => {
      e.preventDefault();
      const empty = boxes.find((b) => !b.value);
      if (empty) { warn.textContent = "Fill in every box."; return empty.focus(); }
      const filled = rows.map((parts) => parts.map((p) => (typeof p === "string" ? p : quoteValue(p.box.value, p.quote, IS_WIN, kind))));
      if (filled.some((parts) => parts.includes(null))) return void (warn.textContent = "A value contains a character that cannot be passed safely.");
      closeDialog();
      done(filled.map((parts) => parts.join("")));
    };
    form.append(note, warn, go);
    body.append(form);
    setTimeout(() => boxes[0]?.focus(), 0); // the dialog is still hidden while it is built
  });
}

async function startLauncher(l, lines) {
  if (l.where === "paste") { // like a snippet: the text is typed at the prompt of whatever terminal is active, not run, and can be used again anywhere
    const p = activePane;
    if (!p || p.id === null || p.busy()) return;
    const text = [...(l.cwd ? [`cd ${IS_WIN ? "" : "-- "}${shellQuote(l.cwd, p.winShell)}`] : []), ...lines].join(IS_WIN ? " & " : " && ");
    if (CONTROL.test(text)) return toast("That text contains control characters, so it is not typed");
    invoke("pty_write", { id: p.id, data: `${CLEAR_LINE}${text}` }); // Ctrl+U clears what was typed; no Enter
    p.term.focus();
    return;
  }
  const base = l.cwd || activePane?.cwd || undefined;
  let pane;
  if (l.where === "current") {
    pane = activePane;
    if (!pane || pane.id === null || pane.running) return toast("A command is still running in this terminal");
    if (l.cwd) lines.unshift(`cd ${IS_WIN ? "" : "-- "}${shellQuote(l.cwd, pane.winShell)}`);
  } else if (l.where === "split" && activeTab) {
    pane = await addPane(activeTab, base);
  } else {
    pane = (await newTab(base)).panes[0];
  }
  launched.set(l.id, pane);
  pane.startQueue(lines, 0, true, "");
  renderLaunchers();
}

function stopLauncher(l) {
  const p = launched.get(l.id);
  if (!p || p.id === null) return;
  p.cancelQueue();
  invoke("pty_write", { id: p.id, data: "\x03" }); // Ctrl+C
}

function renderLaunchers() {
  const host = $("launchers");
  host.hidden = !prefs.buttonsShown;
  host.replaceChildren();
  if (!prefs.buttonsShown) return;
  for (const l of launchers) {
    const b = document.createElement("button");
    b.className = "launcher" + (launcherBusy(l) ? " on" : "");
    b.style.setProperty("--c", l.color);
    b.title = `${l.name}${launcherBusy(l) ? " (running, click to show)" : ""}\n${parseLines(l.commands)[0]}${parseLines(l.commands).length > 1 ? " …" : ""}\nRight-click: edit, stop`;
    b.onclick = () => runLauncher(l);
    b.oncontextmenu = (e) => {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, [["Edit…", () => showLauncherEditor(l)], ["Stop (Ctrl+C)", () => stopLauncher(l)], ["Delete", () => { launchers = launchers.filter((x) => x !== l); saveLaunchers(launchers); renderLaunchers(); }]]);
    };
    host.append(b);
  }
  const add = Object.assign(document.createElement("button"), { className: "launcher-add", textContent: "+", title: "New button" });
  add.onclick = () => showLauncherEditor(null);
  host.append(add);
}
setInterval(() => { if (prefs.buttonsShown) for (const [i, b] of [...$("launchers").querySelectorAll(".launcher")].entries()) if (launchers[i]) b.classList.toggle("on", launcherBusy(launchers[i])); }, 1000);

function setButtonsShown(on) {
  prefs.buttonsShown = on;
  savePrefs();
  renderLaunchers();
  requestAnimationFrame(() => tabs.forEach((t) => t.panes.forEach((p) => { try { p.fit.fit(); } catch {} })));
}

function showLauncherEditor(existing) {
  openDialog(existing ? "Edit button" : "New button", (body) => {
    const name = Object.assign(document.createElement("input"), { value: existing?.name ?? "", placeholder: "Name (for example: dev server)" });
    let color = existing?.color ?? PALETTE[0];
    const swatches = document.createElement("div");
    swatches.className = "swatches";
    const paint = () => swatches.querySelectorAll("button").forEach((b) => b.classList.toggle("sel", b.dataset.c === color));
    for (const c of PALETTE) {
      const b = Object.assign(document.createElement("button"), { type: "button" });
      b.dataset.c = c;
      b.style.background = c;
      b.onclick = () => { color = c; paint(); };
      swatches.append(b);
    }
    paint();
    const cwd = Object.assign(document.createElement("input"), { value: existing?.cwd ?? "", placeholder: "Folder (empty: the current terminal's folder)" });
    const where = document.createElement("select");
    for (const [v, l] of WHERE) where.add(new Option(l, v, false, (existing?.where ?? "paste") === v));
    const cmds = Object.assign(document.createElement("textarea"), { value: existing?.commands ?? "", rows: 6, className: "batch-area", placeholder: "Commands, one per line. Each runs after the previous one has finished." });
    const warn = Object.assign(document.createElement("div"), { className: "warn" });
    const save = Object.assign(document.createElement("button"), { textContent: "Save" });
    save.onclick = () => {
      const l = normalize({ id: existing?.id, name: name.value, color, cwd: cwd.value, where: where.value, commands: cmds.value });
      if (!l) return void (warn.textContent = "A button needs a name and at least one command.");
      launchers = existing ? launchers.map((x) => (x === existing ? l : x)) : [...launchers, l];
      saveLaunchers(launchers);
      closeDialog();
      renderLaunchers();
    };
    const addBox = Object.assign(document.createElement("button"), { type: "button", textContent: "Insert input box", className: "linkbtn", title: "Adds {?hint} at the cursor. You fill it in when you click the button." });
    addBox.onclick = () => {
      const at = cmds.selectionStart;
      cmds.setRangeText("{?hint}", at, cmds.selectionEnd, "end");
      cmds.focus();
      cmds.setSelectionRange(at + 2, at + 6); // "hint" is selected: type the gray text over it
    };
    const help = Object.assign(document.createElement("div"), { className: "note", textContent: 'Input box: {?gray text}, for example  git commit -m "{?what changed}"' });
    body.append(opt("Name", name), opt("Colour", swatches), opt("Folder", cwd), opt("Runs", where), cmds, addBox, help, warn, save);
    name.focus();
  });
}

function showPresets() {
  const platform = platformOf(navigator.userAgent);
  openDialog("Presets: read-only checks", (body) => {
    const note = Object.assign(document.createElement("div"), { className: "dim" });
    note.textContent = "Each check only looks at the system. Nothing is changed, installed or deleted. Run opens a new tab; + Button keeps it as a colour button.";
    body.append(note);
    for (const p of PRESETS) {
      const row = document.createElement("div");
      row.className = "preset";
      row.style.setProperty("--c", p.color);
      const head = Object.assign(document.createElement("div"), { className: "preset-head" });
      head.append(Object.assign(document.createElement("b"), { textContent: p.name }), Object.assign(document.createElement("span"), { textContent: p.why }));
      const code = Object.assign(document.createElement("code"), { textContent: presetCommands(p, platform) });
      const run = Object.assign(document.createElement("button"), { textContent: "Run" });
      run.onclick = () => { closeDialog(); runLauncher(presetAsButton(p, platform)); };
      const add = Object.assign(document.createElement("button"), { textContent: "+ Button" });
      add.onclick = () => {
        const l = normalize({ ...presetAsButton(p, platform), id: undefined });
        if (!l || launchers.some((x) => x.name === l.name && x.commands === l.commands)) return toast("Already a button");
        launchers = [...launchers, l];
        saveLaunchers(launchers);
        if (!prefs.buttonsShown) setButtonsShown(true); else renderLaunchers();
        toast(`Added "${l.name}" to the colour buttons`);
      };
      const btns = Object.assign(document.createElement("div"), { className: "preset-btns" });
      btns.append(run, add);
      row.append(head, code, btns);
      body.append(row);
    }
  }, { search: "Search checks" });
}

function showTriggers() {
  openDialog("Output triggers", (body) => {
    const note = Object.assign(document.createElement("div"), { className: "dim" });
    note.textContent = "When a running command prints this text, Digterm can tell you (a message, a ● on the tab if you are elsewhere, a desktop notification if allowed), mark the command in the Commands list, and offer one of your colour buttons. A button is only offered: nothing runs until you click Run it.";
    const list = document.createElement("div");
    const warn = Object.assign(document.createElement("div"), { className: "warn" });
    const render = () => {
      list.replaceChildren();
      for (const t of triggers) {
        const row = document.createElement("div");
        row.className = "trigger";
        const on = Object.assign(document.createElement("input"), { type: "checkbox", checked: t.on, title: "On" });
        on.onchange = () => { t.on = on.checked; saveTriggers(triggers); };
        const extra = [t.regex && "regex", !t.caseless && "case", t.notify === false && "no message", t.highlight && "marks command", t.button && `offers "${launchers.find((x) => x.id === t.button)?.name ?? "(button gone)"}"`].filter(Boolean);
        const label = Object.assign(document.createElement("span"), { textContent: t.text + (extra.length ? `  (${extra.join(", ")})` : "") });
        const del = Object.assign(document.createElement("button"), { textContent: "Delete" });
        del.onclick = () => { triggers = triggers.filter((x) => x !== t); saveTriggers(triggers); render(); };
        row.append(on, label, del);
        list.append(row);
      }
      if (!triggers.length) list.append(Object.assign(document.createElement("div"), { className: "dim", textContent: "No triggers yet." }));
    };
    const text = Object.assign(document.createElement("input"), { placeholder: "Text to watch for (for example: error, finished, Listening on)" });
    const rx = Object.assign(document.createElement("input"), { type: "checkbox" });
    const cs = Object.assign(document.createElement("input"), { type: "checkbox" });
    const msg = Object.assign(document.createElement("input"), { type: "checkbox", checked: true });
    const hl = Object.assign(document.createElement("input"), { type: "checkbox", checked: true });
    const btn = document.createElement("select");
    btn.add(new Option("(none)", ""));
    for (const l of launchers) btn.add(new Option(l.name, l.id));
    const add = Object.assign(document.createElement("button"), { textContent: "Add" });
    add.onclick = () => {
      const t = normalizeTrigger({ text: text.value, regex: rx.checked, caseless: !cs.checked, notify: msg.checked, highlight: hl.checked, button: btn.value });
      if (!t) return void (warn.textContent = "Needs some text. A regular expression must be valid and not too complex.");
      warn.textContent = "";
      triggers = [...triggers, t];
      saveTriggers(triggers);
      text.value = "";
      render();
    };
    text.onkeydown = (e) => { if (e.key === "Enter") add.click(); };
    render();
    body.append(note, list, opt("New trigger", text), opt("It is a regular expression", rx), opt("Match case", cs), opt("Show a message", msg), opt("Mark the command in the Commands list", hl), opt("Offer this button (asks first)", btn), warn, add);
    try { if (typeof Notification !== "undefined" && Notification.permission === "default") Notification.requestPermission(); } catch {}
    text.focus();
  });
}

function showShortcuts() {
  openDialog("Keyboard shortcuts", (body) => {
    const warn = document.createElement("div");
    warn.className = "warn";
    const render = () => {
      body.replaceChildren();
      body.append(warn);
      for (const a of ACTIONS) {
        const b = document.createElement("button");
        b.className = "kb";
        b.textContent = pretty(comboFor(a));
        b.title = "Click, then press the new keys (Esc cancels)";
        b.onclick = () => {
          b.classList.add("recording");
          b.textContent = "Press keys…";
          warn.textContent = "";
          recorder = (combo) => {
            recorder = null;
            if (combo === "Escape") { render(); return; }
            const hasMod = combo.includes("Ctrl") || combo.includes("Alt") || /^F\d+$/.test(combo);
            const taken = ACTIONS.find((o) => o.id !== a.id && comboFor(o) === combo);
            if (!hasMod) warn.textContent = "A shortcut needs Ctrl or Alt (or be an F-key).";
            else if (taken) warn.textContent = `${pretty(combo)} is already used by “${taken.label}”.`;
            else { prefs.keys[a.id] = combo; savePrefs(); warn.textContent = ""; }
            render();
          };
        };
        body.append(opt(a.label, b));
      }
      body.append(opt("Go to tab 1–9", Object.assign(document.createElement("span"), { textContent: "Alt+1 … Alt+9" })));
      const reset = document.createElement("button");
      reset.className = "linkbtn";
      reset.textContent = "Reset all to defaults";
      reset.onclick = () => { prefs.keys = {}; savePrefs(); warn.textContent = ""; render(); };
      body.append(reset);
    };
    render();
  }, { search: "Search shortcuts" });
}

const HIST_RANGES = [["All time", 0], ["Past hour", 3600], ["Past 24 hours", 86400], ["Past 7 days", 7 * 86400], ["Past 30 days", 30 * 86400], ["Past year", 365 * 86400]];
const HIST_SORTS = {
  new: ["Newest first", (a, b) => b.modified - a.modified],
  old: ["Oldest first", (a, b) => a.modified - b.modified],
  big: ["Largest first", (a, b) => b.size - a.size],
  small: ["Smallest first", (a, b) => a.size - b.size],
};

function showHistory() {
  openDialog("History", (body) => {
    const fmtSize = (n) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "Saved output of this and earlier sessions. Click a session to see its commands. Automatic cleanup is under Preferences.";
    const sortSel = document.createElement("select");
    for (const [v, [l]] of Object.entries(HIST_SORTS)) sortSel.add(new Option(l, v));
    const rangeSel = document.createElement("select");
    HIST_RANGES.forEach(([l], i) => rangeSel.add(new Option(l, i)));
    const all = document.createElement("input");
    all.type = "checkbox";
    const allLabel = Object.assign(document.createElement("label"), { className: "an-toggle", title: "Select everything shown" });
    allLabel.append(all, " Select all");
    const compactBox = document.createElement("input");
    compactBox.type = "checkbox";
    compactBox.checked = prefs.histCompact;
    const compactLabel = Object.assign(document.createElement("label"), { className: "an-toggle", title: "Show sessions that started within a minute and have the same size as shown (for example several terminals opened together) as one row" });
    compactLabel.append(compactBox, " Compact");
    const emptyBox = document.createElement("input");
    emptyBox.type = "checkbox";
    emptyBox.checked = prefs.histHideEmpty;
    const emptyLabel = Object.assign(document.createElement("label"), { className: "an-toggle", title: "Hide sessions with no recorded commands (each file is checked once; this can take a moment)" });
    emptyLabel.append(emptyBox, " Hide empty");
    const count = document.createElement("span");
    count.className = "hist-count";
    const mk = (text, title) => Object.assign(document.createElement("button"), { textContent: text, title });
    const copySel = mk("Copy commands", "Copies the command lists of the selected sessions");
    const delSel = mk("Delete selected", "Deletes the saved output of the selected sessions (open terminals are kept)");
    const clear = mk("Clear history", "Deletes the saved output of all closed terminals; open terminals are kept");
    const cacheBtn = mk("Clear cache", "Deletes the unpacked copies of compressed sessions that the viewer made. They are made again when needed. Close viewers that show an old session first.");
    const showCache = () => invoke("cache_size").then((n) => { cacheBtn.textContent = n ? `Clear cache (${formatKb(Math.ceil(n / 1024))})` : "Clear cache"; }).catch(() => {});
    showCache();
    cacheBtn.onclick = async () => { await invoke("clear_unpacked").catch(() => {}); toast("Cache cleared", 2000); showCache(); };
    const bar = document.createElement("div");
    bar.className = "hist-bar";
    bar.append(allLabel, sortSel, rangeSel, compactLabel, emptyLabel, count, copySel, delSel, clear, cacheBtn);
    const list = document.createElement("div");
    list.className = "history";
    body.append(note, bar, list);

    let runs = [];
    const picked = new Set();
    const scanned = new Map(); // closed sessions: name -> list of commands (never changes once closed)
    let rows = 0;
    let checking = false;
    const isEmpty = (r) => !r.open && scanned.has(r.name) && scanned.get(r.name).length === 0;
    const shown = () => {
      const lim = HIST_RANGES[Number(rangeSel.value)][1];
      const since = Date.now() / 1000 - lim;
      return runs.filter((r) => (!lim || r.modified >= since) && !(prefs.histHideEmpty && isEmpty(r))).sort(HIST_SORTS[sortSel.value][1]);
    };
    const getScan = async (r) => {
      if (!r.open && scanned.has(r.name)) return scanned.get(r.name);
      const found = await invoke("scan_run", { name: r.name });
      if (!r.open) scanned.set(r.name, found);
      return found;
    };
    const refreshBar = () => {
      const v = shown();
      const sel = v.filter((r) => picked.has(r.name));
      count.textContent = `${rows || v.length} rows · ${v.length} sessions · ${sel.length} selected${checking ? " · checking…" : ""}`;
      copySel.disabled = delSel.disabled = !sel.length;
      all.checked = v.length > 0 && sel.length === v.length;
    };
    const addRun = (r, same = []) => {
      const members = [r, ...same];
      const row = document.createElement("div");
      row.className = "hist-run";
      const top = document.createElement("div");
      top.className = "hist-top";
      const pick = document.createElement("input");
      pick.type = "checkbox";
      pick.checked = members.every((m) => picked.has(m.name));
      pick.onchange = () => { for (const m of members) pick.checked ? picked.add(m.name) : picked.delete(m.name); refreshBar(); };
      const head = document.createElement("button");
      head.className = "hist-head";
      if (r.ended) head.title = r.ended_tail || r.ended;
      head.textContent = `${new Date(r.modified * 1000).toLocaleString()} · ${fmtSize(r.size)}${r.name.endsWith(".gz") ? " · compressed" : ""}${r.open ? " · open now" : ""}${r.ended ? ` · ⚠ ${r.ended}` : ""}${same.length ? ` · ×${members.length} similar` : ""}`;
      if (same.length) head.title = `${members.length} sessions from the same minute with the same size; the commands of the first are shown. Untick Compact to list each one.`;
      top.append(pick, head);
      const cmds = document.createElement("div");
      cmds.className = "hist-cmds";
      cmds.hidden = true;
      let loaded = false;
      head.onclick = async () => {
        cmds.hidden = !cmds.hidden;
        if (cmds.hidden || loaded) return;
        loaded = true;
        cmds.textContent = r.name.endsWith(".gz") ? "Unpacking and reading…" : "Reading…";
        try {
          const found = [...(await getScan(r))];
          cmds.replaceChildren();
          if (!found.length) cmds.textContent = "No commands recorded in this file.";
          for (const [b, text] of found.reverse()) {
            const line = document.createElement("div");
            line.className = "hist-cmd";
            const label = document.createElement("span");
            const c = text.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
            const when = b.at ? new Date(b.at) : null; // sessions saved before 0.7 have no start time
            label.textContent = `${when ? when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + "  ·  " : ""}${c || "(unknown command)"}  ·  ${b.lines.toLocaleString()} lines · exit ${b.exit ?? "?"}`;
            label.title = when ? `${c}\nStarted ${when.toLocaleString()}` : c;
            const open = document.createElement("button");
            open.textContent = "Analyze";
            open.onclick = () => { closeDialog(); openAnalyze({ run: r.name, start: b.start, end: b.end, label: c || `Command #${b.id}` }); };
            line.append(label, open);
            cmds.append(line);
          }
        } catch (e) {
          cmds.textContent = String(e);
          loaded = false;
        }
      };
      row.append(top, cmds);
      list.append(row);
    };
    const render = () => {
      list.replaceChildren();
      const v = shown();
      if (!v.length) list.textContent = runs.length ? "Nothing in this time range." : "No saved output yet.";
      rows = 0;
      if (!prefs.histCompact) v.forEach((r) => { addRun(r); rows++; });
      else {
        for (let i = 0; i < v.length;) {
          const r = v[i];
          let j = i + 1;
          while (j < v.length && !r.ended && !v[j].ended && fmtSize(v[j].size) === fmtSize(r.size) && v[j].open === r.open && v[j].name.endsWith(".gz") === r.name.endsWith(".gz") && Math.abs(v[j].modified - r.modified) <= 60) j++;
          addRun(r, v.slice(i + 1, j));
          rows++;
          i = j;
        }
      }
      refreshBar();
      if (prefs.histHideEmpty && !checking) checkEmpty();
    };
    const checkEmpty = async () => {
      const todo = shown().filter((r) => !r.open && !scanned.has(r.name));
      if (!todo.length) return;
      checking = true;
      refreshBar();
      for (const r of todo) {
        if (!document.body.contains(list)) break; // dialog closed
        try { await getScan(r); } catch { scanned.set(r.name, [1]); } // unreadable: keep it visible
      }
      checking = false;
      if (document.body.contains(list)) render();
    };
    const load = () => invoke("list_runs").then((r) => {
      runs = r;
      for (const n of [...picked]) if (!runs.some((x) => x.name === n)) picked.delete(n);
      render();
    }).catch((e) => { list.textContent = String(e); });

    sortSel.onchange = rangeSel.onchange = render;
    emptyBox.onchange = () => { prefs.histHideEmpty = emptyBox.checked; savePrefs(); render(); };
    compactBox.onchange = () => { prefs.histCompact = compactBox.checked; savePrefs(); render(); };
    all.onchange = () => {
      for (const r of shown()) all.checked ? picked.add(r.name) : picked.delete(r.name);
      render();
    };
    copySel.onclick = async () => {
      const chosen = shown().filter((r) => picked.has(r.name));
      let out = "";
      try {
        for (const r of chosen) {
          out += `# ${new Date(r.modified * 1000).toLocaleString()} · ${fmtSize(r.size)}\n`;
          for (const [b, text] of await invoke("scan_run", { name: r.name })) {
            const c = text.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
            out += `${b.at ? new Date(b.at).toLocaleTimeString() + "  " : ""}${c || "(unknown command)"}  (${b.lines.toLocaleString()} lines, exit ${b.exit ?? "?"})\n`;
          }
          out += "\n";
        }
        await copyLater(out.trimEnd());
        copiedToast();
      } catch (e) { count.textContent = String(e); }
    };
    const confirmable = (btn, label, armedLabel, act) => {
      const text = btn.textContent;
      btn.onclick = async () => {
        if (!btn.armed) { // second click confirms; native confirm() is not relied on in the webview
          btn.armed = true;
          btn.textContent = armedLabel();
          setTimeout(() => { btn.armed = false; btn.textContent = text; }, 4000);
          return;
        }
        btn.armed = false;
        btn.textContent = text;
        try { await act(); } catch (e) { list.textContent = String(e); return; }
        load();
      };
    };
    confirmable(delSel, "Delete selected", () => `Click again: delete ${picked.size} sessions`, () => invoke("delete_runs", { names: [...picked] }));
    confirmable(clear, "Clear history", () => "Click again to delete all closed history", () => invoke("cleanup_runs", { days: 0 }));
    load();
  });
}

// Tests the running app itself (compiled code, shell, viewer, dialogs, dictionary) and gives a report to copy.
function showSelfTest() {
  if ($("selftest")) return;
  const root = Object.assign(document.createElement("div"), { id: "selftest" });
  const box = Object.assign(document.createElement("div"), { className: "st-box" });
  const head = Object.assign(document.createElement("header"), { textContent: "Self-test" });
  const close = Object.assign(document.createElement("button"), { textContent: "✕", ariaLabel: "Close" });
  head.append(close);
  const note = Object.assign(document.createElement("div"), { className: "note", textContent: "Tests this very app: the compiled backend, a real shell, the viewer, every dialog and the command dictionary. It opens temporary terminals and runs harmless commands in a throw-away folder it deletes afterwards. Shutdown, format and the like are never run. Output triggers may notify while it runs." });
  const mkOpt = (text, on) => { const l = document.createElement("label"); const c = Object.assign(document.createElement("input"), { type: "checkbox", checked: on }); l.append(c, ` ${text}`); return [l, c]; };
  const [lShell, cShell] = mkOpt("Shell tests (opens temporary terminals)", true);
  const [lStress, cStress] = mkOpt("Stress tests (four terminals at once, many panes, menus)", true);
  const start = Object.assign(document.createElement("button"), { textContent: "Start" });
  const stop = Object.assign(document.createElement("button"), { textContent: "Stop", disabled: true });
  const copy = Object.assign(document.createElement("button"), { textContent: "Copy report", disabled: true });
  const bar = Object.assign(document.createElement("div"), { className: "st-bar" });
  bar.append(start, stop, copy);
  const summary = Object.assign(document.createElement("div"), { className: "st-summary" });
  const list = Object.assign(document.createElement("div"), { className: "st-list" });
  box.append(head, note, lShell, lStress, bar, summary, list);
  root.append(box);
  document.body.append(root);
  let stopped = false, running = false, text = "";
  const rows = new Map();
  const mark = { run: "…", pass: "✓", fail: "✗", skip: "–" };
  const count = (rs, s) => rs.filter((r) => r.status === s).length;
  const all = [];
  const report = (e) => {
    let row = rows.get(e);
    if (!row) { row = Object.assign(document.createElement("div"), { className: "st-row" }); rows.set(e, row); list.append(row); all.push(e); }
    row.className = `st-row st-${e.status}`;
    row.textContent = `${mark[e.status]} ${e.group}: ${e.name}${e.detail ? ` — ${e.detail}` : ""}`;
    summary.textContent = `${count(all, "pass")} passed · ${count(all, "fail")} failed · ${count(all, "skip")} skipped`;
    if (e.status === "fail" || e.status === "run") row.scrollIntoView?.({ block: "nearest" });
  };
  const end = () => { root.remove(); activePane?.term.focus(); };
  close.onclick = () => { if (running) { stopped = true; } else end(); };
  start.onclick = async () => {
    if (running) return;
    running = true; stopped = false; start.disabled = true; stop.disabled = false; copy.disabled = true;
    list.replaceChildren(); rows.clear(); all.length = 0; summary.textContent = "Running…";
    const dialogs = [["Preferences", showPreferences], ["Keyboard shortcuts", showShortcuts], ["History of earlier sessions", showHistory], ["Presets", showPresets], ["Output triggers", showTriggers], ["Run commands one by one", showBatchDialog], ["Add to queue", showQueueDialog], ["Analyze pasted text", showPasteDialog], ["Linux / Windows commands", showCommandDictionary], ["About", showAbout], ["Leave feedback", showFeedback], ["New colour button", () => showLauncherEditor(null)]];
    const env = {
      invoke, IS_WIN, shellKind: IS_WIN ? prefs.winShell : "posix", userAgent: navigator.userAgent, prefs,
      version: await getVersion().catch(() => "unknown"),
      activeTab: () => activeTab, selectTab, newTempTab: () => newTab(activePane?.cwd, undefined, true), closeTab, addPane, closePane,
      dialogs, closeDialog, openAnalyze, toggleOverview, zoomAll, setTheme, stopped: () => stopped,
      options: { shell: cShell.checked, stress: cStress.checked },
    };
    try {
      const r = await runSelfTest(env, report);
      text = r.text;
      summary.textContent += stopped ? " · stopped" : ` · done${r.errors.length ? ` · ${r.errors.length} uncaught errors` : ""}`;
    } catch (e) {
      text = `The self-test itself crashed: ${e?.stack || e}`;
      summary.textContent = text;
    }
    running = false; start.disabled = false; stop.disabled = true; copy.disabled = false;
    // also written to a file at once, so the report is not lost if copying it goes wrong
    invoke("save_report", { text }).then((path) => { if (path) summary.textContent += ` · report saved to ${path}`; })
      .catch((e) => { summary.textContent += ` · report not saved: ${e}`; });
  };
  stop.onclick = () => { stopped = true; };
  copy.onclick = () => navigator.clipboard.writeText(maskCopy(text)).then(() => toast("Report copied: paste it where you report the problem"), () => toast("Copy failed", 3000));
  start.focus();
}

function showAbout() {
  openDialog("About", (body) => {
    const wrap = document.createElement("div");
    wrap.className = "about";
    wrap.innerHTML = `<img src="/logo.png" alt="" /><h2>Digterm</h2><div>Version <span id="about-version">…</span> · MIT license · © 2027 somore100</div>
      <p>A terminal that helps you understand large command output: every command's output is a block you can open in a viewer
      with folding, search and a compact view. Earlier sessions stay in History, and a read-only MCP server lets AI tools read them.</p>
      <table class="about-versions"></table>
      <div class="note">github.com/somore100/DigTerm</div>`;
    body.append(wrap);
    const errs = Object.assign(document.createElement("button"), { textContent: "Show last errors" });
    const errBox = Object.assign(document.createElement("pre"), { className: "about-errors", hidden: true });
    errs.onclick = async () => {
      const t = await invoke("read_crash_log").catch(() => "");
      errBox.textContent = t || "No errors have been recorded.";
      errBox.hidden = false;
    };
    wrap.append(errs, errBox);
    const table = wrap.querySelector(".about-versions");
    const row = (k, v) => { const tr = table.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; };
    const ua = navigator.userAgent;
    const webview = ua.match(/(?:AppleWebKit|Chrome|Edg)\/[\d.]+/g)?.join(" · ") ?? "unknown";
    getVersion().then((v) => { wrap.querySelector("#about-version").textContent = v; row("Digterm", v); }).catch(() => {})
      .then(() => getTauriVersion()).then((v) => row("Tauri", v)).catch(() => {})
      .then(() => row("xterm.js", typeof __XTERM_VERSION__ === "undefined" ? "unknown" : __XTERM_VERSION__))
      .then(() => row("Web view", webview))
      .then(() => invoke("system_info")).then((info) => { const os = info.find(([k]) => /^os$/i.test(k)); if (os) row("System", os[1]); }).catch(() => {});
  });
}

function showFeedback() {
  openDialog("Leave feedback", async (body) => {
    const [name, version] = await Promise.all([getName().catch(() => "Digterm"), getVersion().catch(() => "unknown")]);
    renderFeedbackForm(body, {
      appName: name,
      appVersion: version,
      to: feedbackConfig.to,
      issuesUrl: "https://github.com/somore100/DigTerm/issues/new",
      endpoint: (feedbackConfig.endpoint || "").trim(),
      getSystemInfo: () => invoke("system_info"),
      openMailto: (url) => invoke("open_mailto", { url }),
      openUrl: (url) => invoke("open_url", { url }),
      copy: (text) => navigator.clipboard.writeText(text),
    });
    body.querySelector(".fb-title")?.focus();
  });
}

// ---------------------------------------------------------------- menu

const menu = $("menu");

const menuOpen = new Set(); // which menu sections are unfolded

function renderMenu() {
  menu.replaceChildren();
  const themeRow = document.createElement("div");
  themeRow.className = "theme-row";
  for (const t of ["auto", "light", "dark"]) {
    const b = document.createElement("button");
    b.className = `theme-btn theme-${t}` + (prefs.theme === t ? " active" : "");
    b.title = { auto: "Follow system", light: "Light", dark: "Dark" }[t];
    b.onclick = (e) => { e.stopPropagation(); setTheme(t); renderMenu(); };
    themeRow.append(b);
  }
  const mk = (text, fn) => Object.assign(document.createElement("button"), { textContent: text, onclick: (e) => { e.stopPropagation(); fn(); } });
  const zoomRow = (caption, labelId, pct, minus, plus) => {
    const row = document.createElement("div");
    row.className = "zoom-row";
    const cap = Object.assign(document.createElement("span"), { className: "zoom-cap", textContent: caption });
    const lab = Object.assign(document.createElement("span"), { id: labelId, className: "zoom-pct", textContent: pct });
    row.append(cap, mk("−", minus), lab, mk("+", plus));
    return row;
  };
  const cur = () => activePane?.font ?? prefs.font;
  menu.append(
    themeRow,
    zoomRow("All terminals", "zoom-all-label", zoomPercent(null), () => zoomAll(-1), () => zoomAll(1)),
    zoomRow("This terminal", "zoom-label", zoomPercent(activePane), () => setPaneFont(activePane, cur() - 1), () => setPaneFont(activePane, cur() + 1)),
    document.createElement("hr"),
  );

  let target = menu;
  const item = (label, shortcutId, fn) => {
    const b = document.createElement("button");
    const l = document.createElement("span");
    l.textContent = label;
    b.append(l);
    if (shortcutId) b.append(Object.assign(document.createElement("kbd"), { textContent: labelFor(shortcutId) }));
    b.onclick = () => { menu.hidden = true; fn(); };
    target.append(b);
  };
  const sep = () => menu.append(document.createElement("hr"));
  // a folding section: the header toggles it, and it stays open or closed while the app runs
  const group = (title, build) => {
    if (prefs.plainMenu) { sep(); return build(); } // everything at once, a line between the sections
    const head = document.createElement("button");
    const box = document.createElement("div");
    box.className = "menu-group";
    const mark = () => { head.firstChild.textContent = `${menuOpen.has(title) ? "▾" : "▸"} ${title}`; box.hidden = !menuOpen.has(title); };
    head.append(document.createElement("span"));
    head.onclick = (e) => { e.stopPropagation(); menuOpen.has(title) ? menuOpen.delete(title) : menuOpen.add(title); mark(); };
    menu.append(head, box);
    target = box;
    build();
    target = menu;
    mark();
  };
  item("New tab", "newTab", () => newTab(activePane?.cwd));
  item("Split pane", "splitPane", splitActive);
  item("Zoom this pane", "zoomPane", () => toggleZoomPane());
  item("Show open tabs", "overview", () => toggleOverview(true));
  item("Find in terminal", "find", () => activePane?.toggleFind(true));
  item(prefs.commandsHidden ? "Show command list" : "Hide command list", "commands", () => setCommandsHidden(!prefs.commandsHidden));
  if (!prefs.simpleMode) item(prefs.buttonsShown ? "Hide colour buttons" : "Show colour buttons", null, () => setButtonsShown(!prefs.buttonsShown));
  if (!prefs.simpleMode) item("Add to queue…", "queueAdd", showQueueDialog);
  if (!prefs.plainMenu) sep(); // in the plain menu every section starts with its own line
  group("More tabs and windows", () => {
    item("New temporary tab (nothing saved)", null, () => newTab(activePane?.cwd, undefined, true));
    if (!ISOLATED) item("New isolated window (starts from scratch, saves nothing)", null, () => invoke("open_isolated").catch((e) => toast(String(e), 4000)));
  });
  group("Analyze and history", () => {
    item("Analyze full output of this terminal", null, () => analyzeFull(activePane));
    item("Analyze pasted text…", "analyzeText", showPasteDialog);
    item("History of earlier sessions…", null, showHistory);
  });
  if (!prefs.simpleMode) group("Run and automate", () => {
    item("Run commands one by one…", null, showBatchDialog);
    item("Presets (read-only checks)…", null, showPresets);
    item("Output triggers…", null, showTriggers);
  });
  group("Window", () => {
    item("Fullscreen", "fullscreen", toggleFullscreen);
    item((prefs.alwaysOnTop ? "✓ " : "") + "Always on top", null, () => setAlwaysOnTop(!prefs.alwaysOnTop));
    item((prefs.simpleMode ? "✓ " : "") + "Simple mode (fewer buttons)", null, () => setSimpleMode(!prefs.simpleMode));
    item((prefs.plainMenu ? "✓ " : "") + "Plain menu (everything at once)", null, () => { prefs.plainMenu = !prefs.plainMenu; savePrefs(); });
  });
  group("Help", () => {
    item("Linux / Windows commands…", null, showCommandDictionary);
    item("Keyboard shortcuts", "shortcuts", showShortcuts);
    item("Run self-test…", null, showSelfTest);
    item("Leave feedback…", null, showFeedback);
    item("About Digterm", null, showAbout);
  });
  sep();
  item("Preferences", "prefs", showPreferences);
}

$("queue-btn").onclick = () => showQueueDialog();
$("menu-btn").onclick = (e) => { e.stopPropagation(); if (menu.hidden) renderMenu(); menu.hidden = !menu.hidden; };
document.addEventListener("click", (e) => {
  if (!menu.contains(e.target)) menu.hidden = true;
  document.querySelectorAll(".copy-pop").forEach((n) => n.remove());
});
$("new-tab").onclick = () => newTab(activePane?.cwd);
$("split-btn").onclick = splitActive;
$("overview-btn").onclick = () => toggleOverview();

// ---------------------------------------------------------------- persistence of tabs and directories

let lastSaved = "";
let restoring = false; // while the saved tabs are being opened, nothing is saved over them
async function persist() {
  if (restoring) return;
  const data = {
    active: Math.max(0, tabs.filter((t) => !t.temp && !t.bg).indexOf(activeTab)),
    tabs: tabs.filter((t) => !t.temp && !t.bg).map((t) => t.saved ?? { name: t.name, panes: t.panes.map((p) => ({ cwd: p.wanted ?? p.cwd, font: p.font, manual: p.manual })) }),
  };
  const json = JSON.stringify(data);
  if (json === lastSaved) return;
  lastSaved = json;
  try {
    await invoke("save_layout", { json });
    layoutFailed = false;
  } catch (e) {
    lastSaved = ""; // try again next time
    if (!layoutFailed) { // said once, not on every retry
      layoutFailed = true;
      invoke("log_error", { text: `save_layout: ${e}` }).catch(() => {});
      toast(`Couldn't save your tabs and folders: ${e}`, 6000);
    }
  }
}

setInterval(async () => {
  for (const p of panes.values()) {
    const cwd = await invoke("pty_cwd", { id: p.id });
    if (!cwd) continue;
    p.cwd = cwd;
    if (p.wanted && cwd !== p.fallback) p.wanted = null; // you went somewhere else: save that from now on
  }
  renderTabBar();
  persist();
}, 2000);

// ---------------------------------------------------------------- backend events

await listen("pty-lines", (e) => {
  const p = panes.get(e.payload.id);
  if (!p) return;
  p.lines = e.payload.lines;
  if (p === activePane) updateStatus();
});
// dropping a log file onto the window opens it in the viewer
await listen("tauri://drag-drop", (e) => {
  const path = e.payload?.paths?.[0];
  if (path) openAnalyze({ label: `File: ${basename(path)}`, importPath: path });
});
await listen("pty-block", (e) => {
  const p = panes.get(e.payload.session);
  p?.addBlock(e.payload);
  if (p?.tab.bg) {
    p.tab.done = true;
    renderTabBar(true);
    toast(`Background task finished (exit ${e.payload.exit ?? "?"}): ${(e.payload.command || "").slice(0, 60)}`, 6000);
  }
});
// Errors in the window: written to crash.log and shown once in a while, so a failure is not silent
let lastErrorToast = 0;
function reportError(text) {
  invoke("log_error", { text: String(text).slice(0, 4000) }).catch(() => {});
  if (Date.now() - lastErrorToast > 8000) {
    lastErrorToast = Date.now();
    toast("Something went wrong inside Digterm. Details are in crash.log (About → Show last errors).", 6000);
  }
}
window.addEventListener("error", (e) => reportError(`${e.message} at ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => reportError(`unhandled: ${e.reason?.stack || e.reason}`));

await listen("pty-block-start", (e) => panes.get(e.payload.session)?.startRunning(e.payload));
await listen("pty-exit", (e) => {
  const { id, code, busy, tail } = e.payload;
  const p = panes.get(id);
  if (!p) return;
  if (!busy && code < 128) return closePane(p, true); // a normal exit (at the prompt, even with the last command's error code), like closing a terminal window's last shell
  // the shell ended by itself in an unusual way (a script error, a crash): keep the pane and say why
  p.dead = true;
  const bar = document.createElement("div");
  bar.className = "ended-bar";
  const msg = Object.assign(document.createElement("div"), { textContent: `The shell ended with code ${code}${busy ? " while a command was running" : ""}.` });
  const detail = Object.assign(document.createElement("pre"), { textContent: tail || "" });
  detail.hidden = !tail;
  const close = Object.assign(document.createElement("button"), { textContent: "Close this terminal" });
  close.onclick = () => closePane(p, true);
  bar.append(msg, detail, close);
  p.el.append(bar);
});

// ---------------------------------------------------------------- start

applyCommandOrder();
document.body.classList.toggle("simple", !!prefs.simpleMode);
// asked once, on first launch; an isolated window saves nothing, so it would ask every time
if (!ISOLATED && !prefs.simpleAsked && !prefs.simpleMode) {
  const bar = Object.assign(document.createElement("div"), { className: "simple-ask" });
  const text = Object.assign(document.createElement("span"), { textContent: "Digterm has extra tools (queue, colour buttons, multi-select). You can change this later in the menu." });
  const keep = Object.assign(document.createElement("button"), { textContent: "Keep them" });
  keep.onclick = () => setSimpleMode(false);
  const simple = Object.assign(document.createElement("button"), { textContent: "Simple view" });
  simple.onclick = () => setSimpleMode(true);
  bar.append(text, keep, simple);
  document.getElementById("main").before(bar);
}
if (prefs.alwaysOnTop) getCurrentWindow().setAlwaysOnTop(true).catch(() => {});
renderLaunchers();
invoke("clear_unpacked").catch(() => {});
syncCommands(); // the file the shell reads for your own commands
invoke("clear_temp").catch(() => {}); // output of temporary tabs from windows that ended without closing them
invoke("drop_empty_runs").catch(() => {}); // saved sessions in which no command was run // unpacked copies of compressed history from the last run
runCleanup().catch(() => {});
setInterval(() => runCleanup().catch(() => {}), 60000);

new ResizeObserver(() => tabs.forEach(layoutTab)).observe($("stage"));
applyTheme();
setCommandsHidden(prefs.commandsHidden);
try { HOME = (await invoke("home_dir")) ?? ""; } catch {}

// the saved layout, then the copy from the save before it
let layout = null;
try {
  const copies = (await invoke("load_layout")) ?? [];
  for (const [i, raw] of copies.entries()) {
    try { layout = JSON.parse(raw); } catch (e) { reportError(`saved layout ${i ? "backup " : ""}is damaged: ${e}`); continue; }
    if (i) toast("The saved tabs were damaged, so the previous copy was used.", 6000);
    break;
  }
} catch {}

if (prefs.restoreDirs && layout?.tabs?.length) {
  restoring = true;
  for (const t of layout.tabs) {
    let tab;
    try {
      // entries are {cwd, font}; older saves are plain directory strings
      const entries = (t.panes?.length ? t.panes : [null]).map((e) => (e && typeof e === "object" ? e : { cwd: e }));
      // create every pane first and start the shells together, so none is resized right after starting
      tab = createTab();
      tab.name = t.name || undefined;
      const created = entries.map((e) => new Pane(tab, e.cwd, e.manual ? e.font : undefined));
      await Promise.all(created.map((p) => p.start()));
      focusPane(created[0]);
    } catch (e) {
      if (tab) tab.saved = t; // keep what was saved for this tab, and go on with the next one
      reportError(`restoring a tab: ${e?.stack || e}`);
    }
  }
  restoring = false;
  persist();
  selectTab(tabs[Math.min(layout.active ?? 0, tabs.length - 1)]);
} else {
  await newTab(null);
}

// `digterm file.log` and `some-command | digterm -` start the app with that text open in the viewer
invoke("startup_open")
  .then((p) => { if (p) openAnalyze({ label: /digterm-pipe-/.test(p) ? "Piped input" : `File: ${basename(p)}`, importPath: p }); })
  .catch(() => {});
