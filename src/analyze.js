// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

import { invoke } from "@tauri-apps/api/core";
import { maskCopy, loadMask, saveMask, MASK_KINDS, copyLater } from "./mask.js";
import { copiedToast, toast } from "./toast.js";
import { showContextMenu } from "./ctxmenu.js";
import { renderMarkdown } from "./markdown.js";
import { runCommand, runnableSelection } from "./runfile.js";
import { compactLine, pickAliases, logDates, groupByMinute } from "./compact.js";

let ROW = 18;

const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Highlighting is purely client-side and never touches the stored output.
const DEFAULTS = {
  on: true,
  err: "error, errors, fail, failed, failure, fatal, panic, crash, crashed, segfault, denied",
  warn: "warn, warning, warnings, deprecated",
  note: "",
  font: 13,
  wrap: true,
};

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("digterm.viewer") || "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings(s) {
  try {
    localStorage.setItem("digterm.viewer", JSON.stringify(s));
  } catch {}
}

const reEsc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function buildHighlighter(s) {
  if (!s.on) return null;
  const map = new Map();
  // later entries win, so errors beat warnings beat notes when a word is in several lists
  for (const [list, cls] of [[s.note, "note"], [s.warn, "warn"], [s.err, "err"]]) {
    for (const w of list.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) map.set(w, cls);
  }
  if (!map.size) return null;
  const words = [...map.keys()].sort((a, b) => b.length - a.length).map(reEsc);
  const re = new RegExp(`\\b(${words.join("|")})\\b`, "gi");
  return (escaped) => escaped.replace(re, (m) => `<mark class="w-${map.get(m.toLowerCase())}">${m}</mark>`);
}

// Viewers that follow a running command, by "session:command id": called with the finished block.
const followers = new Map();
export function finishFollow(b) {
  followers.get(`${b.session}:${b.id}`)?.(b);
}

let viewSeq = 0; // every viewer gets its own number, so the backend keeps a separate line index for each

export async function openAnalyze(block) {
  const viewId = ++viewSeq;
  const call = (cmd, args = {}) => invoke(cmd, { ...args, view: viewId });
  let total;
  // whole-run view: optionally only the output of each command, without prompts and typed commands
  const hideCmd = !!block.whole && !!block.allRanges?.length && loadSettings().hideCmd;
  try {
    if (hideCmd) total = await call("analyze_open_ranges", { session: block.session, ranges: block.allRanges });
    else if (block.cmdRanges) total = await call("analyze_open_ranges", { session: block.session, ranges: block.cmdRanges });
    else if (block.importText !== undefined) total = await call("analyze_open_text", { text: block.importText });
    else if (block.run) total = await call("analyze_open_run", { name: block.run, start: block.start, end: block.end });
    else if (block.importPath) total = await call("analyze_open_file", { path: block.importPath });
    else total = await call("analyze_open", { session: block.session, start: block.start, end: block.end });
  } catch (err) {
    alert(String(err));
    return;
  }

  const root = document.createElement("div");
  root.id = "analyze";
  root.innerHTML = `
    <div class="an-bar">
      <strong>${esc(String(block.label ?? `Command #${block.id}`))}</strong>
      <span class="an-count"></span>
      <input class="an-search" placeholder="Search (Enter = next, Shift+Enter = previous)" />
      <span class="an-matches"></span>
      <input class="an-goto" placeholder="Go to line" size="8" />
      <select class="an-mode" title="Fold repeated lines (view only)">
        <option value="off">No folding</option>
        <option value="exact">Fold exact repeats</option>
        <option value="numbers">Fold repeats + number patterns</option>
        <option value="fields">Fold repeats + word/field patterns</option>
        <option value="blocks">Fold repeated multi-line blocks</option>
        <option value="blocks-numbers">Fold repeated blocks (ignore numbers)</option>
        <option value="minutes">Fold lines by minute (timestamps)</option>
        <option value="sev-err">Show only error lines</option>
        <option value="sev-warn">Show only warning + error lines</option>
      </select>
      <span class="an-sevnav" title="Jump between lines with error words (F8 / Shift+F8). Uses the filter's words; the filter above decides whether warnings count too.">
        <button class="an-prev-err">▲</button><button class="an-next-err">▼ Error</button>
      </span>
      <label class="an-toggle" title="Show only each command's output, without the prompts and typed commands" hidden><input type="checkbox" class="an-hide-cmd" /> Hide commands</label>
      <label class="an-toggle"><input type="checkbox" class="an-hl-on" /> Highlight</label>
      <label class="an-toggle" title="Show long lines as indented sub-lines instead of scrolling sideways"><input type="checkbox" class="an-wrap" /> Wrap long lines</label>
      <span class="an-seg" title="Raw: exactly what the program printed (no folding, no compact view). Formatted: your folding and compact settings."><button class="seg-raw">Raw</button><button class="seg-fmt sel">Formatted</button></span>
      <button class="an-hl-edit" title="Edit highlight words">Words…</button>
      <button class="an-patterns-btn" title="Group all lines by pattern">Patterns</button>
      <button class="an-compact-btn" title="Shorter display text: fewer spaces, shortened long words and folders (view only)">Compact…</button>
      <label class="an-toggle" title="Replace IP addresses, emails, user names and secrets with labels when copying (the output itself is not changed)"><input type="checkbox" class="an-mask-on" /> Mask on copy</label>
      <button class="an-mask-edit" title="Choose what is masked">Mask…</button>
      <label class="an-toggle an-follow-wrap" title="Keep scrolling to the newest output while the command runs" hidden><input type="checkbox" class="an-follow" checked /> Follow</label>
      <label class="an-toggle an-edit-wrap" title="Edit this text file (small files only). Nothing is written until you press Save." hidden><input type="checkbox" class="an-edit" /> Edit</label>
      <button class="an-save" hidden>Save</button>
      <button class="an-discard" hidden>Discard</button>
      <button class="an-unhide-all" title="Show all hidden text again" hidden>Show hidden</button>
      <button class="an-run" title="Run this file in the active terminal" hidden>Run</button>
      <button class="an-copy-sel">Copy selection</button>
      <button class="an-copy-all">Copy all</button>
      <button class="an-close">Close</button>
    </div>
    <div class="an-hl-panel" hidden>
      <label>Errors <input class="hl-err" /></label>
      <label>Warnings <input class="hl-warn" /></label>
      <label>Your words <input class="hl-note" placeholder="e.g. timeout, retry" /></label>
      <span class="an-hint">comma-separated, whole words, not case sensitive · Ctrl +/− zooms</span>
    </div>
    <div class="an-compact-panel" hidden>
      <label class="an-toggle"><input type="checkbox" class="cp-spaces" /> Squeeze spaces</label>
      <label class="an-toggle"><input type="checkbox" class="cp-tokens" /> Shorten long words (hashes, ids)</label>
      <label class="an-toggle"><input type="checkbox" class="cp-paths" /> Shorten repeated folders</label>
      <label class="an-toggle" title="2026-11-17T19:16:05.0638102Z becomes 19:16:05.06; the date is shown once below"><input type="checkbox" class="cp-times" /> Shorten timestamps</label>
      <label class="an-toggle cp-group-wrap" title="Print the time down to the minute once; the lines below it show only the seconds. Needs Shorten timestamps. Not used while lines are folded."><input type="checkbox" class="cp-group" /> Group lines by minute</label>
      <button class="cp-best" title="Tries every folding mode and all compact options and applies what saves the most">Best compression</button>
      <button class="cp-off">Off</button>
      <span class="an-hint">view only · while on, copying gives the compact text and long lines do not wrap</span>
      <div class="cp-info"></div>
    </div>
    <div class="an-mask-panel" hidden></div>
    <div class="an-main"><div class="an-body"><div class="an-spacer"></div><div class="an-rows"></div></div><div class="an-md" hidden></div><textarea class="an-editor" spellcheck="false" hidden></textarea><aside class="an-patterns" hidden></aside></div>`;
  document.body.append(root);

  const settings = loadSettings();
  let highlight = buildHighlighter(settings);
  const hlOn = root.querySelector(".an-hl-on");
  const hlPanel = root.querySelector(".an-hl-panel");
  hlOn.checked = settings.on;
  for (const k of ["err", "warn", "note"]) root.querySelector(`.hl-${k}`).value = settings[k];

  function applyFont() {
    ROW = Math.round(settings.font * 1.4);
    root.style.setProperty("--an-font", `${settings.font}px`);
    root.style.setProperty("--row", `${ROW}px`);
  }
  applyFont();

  const body = root.querySelector(".an-body");
  const spacer = root.querySelector(".an-spacer");
  const rows = root.querySelector(".an-rows");
  const searchEl = root.querySelector(".an-search");
  const matchesEl = root.querySelector(".an-matches");
  const gotoEl = root.querySelector(".an-goto");
  const countEl = root.querySelector(".an-count");
  const modeEl = root.querySelector(".an-mode");
  const patBtn = root.querySelector(".an-patterns-btn");
  const patEl = root.querySelector(".an-patterns");
  const copyAllEl = root.querySelector(".an-copy-all");
  const wrapEl = root.querySelector(".an-wrap");
  wrapEl.checked = settings.wrap;
  const maskOn = root.querySelector(".an-mask-on");
  const maskPanel = root.querySelector(".an-mask-panel");
  {
    const m = loadMask();
    maskOn.checked = m.on;
    maskOn.onchange = () => saveMask({ ...loadMask(), on: maskOn.checked });
    for (const [k, text] of MASK_KINDS) {
      const l = document.createElement("label");
      const c = document.createElement("input");
      c.type = "checkbox";
      c.checked = m[k];
      c.onchange = () => saveMask({ ...loadMask(), [k]: c.checked });
      l.append(c, ` ${text}`);
      maskPanel.append(l);
    }
    const hint = document.createElement("span");
    hint.className = "an-hint";
    hint.textContent = "applies to every Copy button · same value gets the same label · may hide a little too much";
    maskPanel.append(hint);
    root.querySelector(".an-mask-edit").onclick = () => { maskPanel.hidden = !maskPanel.hidden; };
  }
  const hideEl = root.querySelector(".an-hide-cmd");
  if (block.whole && block.allRanges?.length) {
    hideEl.parentElement.hidden = false;
    hideEl.checked = hideCmd;
    hideEl.onchange = () => {
      settings.hideCmd = hideEl.checked;
      saveSettings(settings);
      close();
      openAnalyze(block); // reopen with the new setting
    };
  }

  const cache = new Map();
  let matches = [];
  let matchIdx = -1;
  let lastQuery = null;
  let anchor = null; // [firstLine, lastLine] of the clicked row
  let sel = null; // [firstLine, lastLine] original lines, inclusive
  let token = 0;
  let caret = null; // {v, col}: keyboard caret, in view rows
  let tpos = null; // anchor while selecting text with Shift
  let tsel = null; // {a, b} ordered text selection
  let wantCol = 0;
  let charW = 8;
  let moving = Promise.resolve();

  // --- long lines are shown as sub-lines; rows then differ in height, tracked as "extras"
  const cp = { spaces: false, tokens: false, paths: false, times: false }; // compact view options
  let raw = false; // Raw view: no folding and no compact view, exactly what the program printed
  let dropDate = false; // timestamps lose their date when all of them show the same one
  let aliases = []; // folder tags, picked from the first lines when "Shorten repeated folders" is first used
  let sampleLines = null;
  const compactSet = () => cp.spaces || cp.tokens || cp.paths || cp.times; // chosen, even if Raw hides it
  const compactOn = () => !raw && compactSet();
  const folded = () => collapsed && !raw;
  const cz = (t) => (compactOn() ? compactLine(t, cp, aliases, { dropDate }) : t);
  let grp = false; // tree view by minute (needs cp.times)
  // Text of consecutive lines `from`.. as shown. The tree view needs the line before them to know whether the minute changed.
  async function czRange(from, lines) {
    if (!(grp && cp.times && compactOn() && !folded())) return lines.map(cz);
    const prev = from > 0 ? (await call("analyze_lines", { from: from - 1, count: 1 }))[0] ?? null : null;
    return groupByMinute(lines, prev, cp, aliases, { dropDate });
  }
  // --- hidden text: black blocks over chosen parts of lines (right-click > Hide). View only: the saved output is
  // untouched. Hidden characters become U+E000 in the displayed text (same length, so columns and wrapping stay valid);
  // they are drawn as black blocks and copy as "█".
  const HIDE = "\uE000";
  const hidden = new Map(); // original line -> sorted, merged [from, to) column ranges; to may be Infinity
  const hiddenCount = () => [...hidden.values()].reduce((n, rs) => n + rs.length, 0);
  const fullyHidden = (line) => !!hidden.get(line)?.some(([a, b]) => a <= 0 && b === Infinity);
  function maskLine(line, t) {
    const rs = hidden.get(line);
    if (!rs) return t;
    if (compactOn()) return HIDE.repeat(t.length); // compact view moves columns: hide the whole line to be safe
    let out = "", pos = 0;
    for (const [a, b] of rs) {
      const from = Math.max(pos, Math.min(a, t.length)), to = Math.min(b, t.length);
      if (to <= from) continue;
      out += t.slice(pos, from) + HIDE.repeat(to - from);
      pos = to;
    }
    return out + t.slice(pos);
  }
  const maskSummary = (line, text) => (fullyHidden(line) ? HIDE.repeat(Math.min(text.length, 60)) : text);
  function addHidden(line, from, to) {
    const rs = [...(hidden.get(line) ?? []), [from, to]].sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const r of rs) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    hidden.set(line, merged);
  }
  let lens = null; // UTF-16 length of every original line, loaded after the viewer opens
  let wrapOn = settings.wrap;
  const wrapEff = () => wrapOn && !compactOn(); // compact text no longer matches the line lengths wrapping is planned with
  let wrapW = Infinity; // characters per sub-line
  let ex = []; // [{v, n}] view rows that take n extra visual rows, sorted by v
  let exCum = []; // cumulative extra rows including each entry
  let visTotal = total;

  // --- collapsed view model: runs of identical consecutive lines shown as one row ---
  const groupsByMode = {}; // mode -> [{first, count, summary}], loaded on first use
  let groups = [];
  let collapsed = false;
  let expanded = new Set();
  let eff = []; // active (collapsed) groups
  let cum = []; // cumulative lines removed up to and including group k
  let vstart = []; // view index of group k's row
  let viewTotal = total;

  function rebuild() {
    eff = folded() ? groups.filter((g) => !expanded.has(g.first)) : [];
    cum = [];
    vstart = [];
    let removed = 0;
    for (const g of eff) {
      vstart.push(g.first - removed);
      removed += g.count - 1;
      cum.push(removed);
    }
    viewTotal = total - removed;
    rebuildExtras();
    countEl.textContent = folded()
      ? `${total.toLocaleString()} lines · ${viewTotal.toLocaleString()} after collapsing`
      : `${total.toLocaleString()} lines`;
    const how = [folded() && "collapsed", compactOn() && "compact"].filter(Boolean).join(", ");
    copyAllEl.textContent = how ? `Copy all (${how})` : raw && (collapsed || compactSet()) ? "Copy all (raw)" : "Copy all";
  }

  function computeWrapW() {
    wrapW = wrapEff() ? Math.max(30, Math.floor((body.clientWidth - 150) / charW)) : Infinity;
  }

  function rebuildExtras() {
    ex = [];
    exCum = [];
    if (wrapEff() && lens && Number.isFinite(wrapW)) {
      const list = [];
      for (let L = 0; L < total; L++) {
        if (lens[L] <= wrapW) continue;
        const k = lastGroupAtOrBefore(eff, (m) => eff[m].first <= L);
        if (k >= 0 && L < eff[k].first + eff[k].count && (L !== eff[k].first || eff[k].summary)) continue;
        list.push({ v: viewOf(L), n: Math.ceil(lens[L] / wrapW) - 1 });
      }
      eff.forEach((g, k) => {
        if (g.summary && g.summary.length > wrapW) list.push({ v: vstart[k], n: Math.ceil(g.summary.length / wrapW) - 1 });
      });
      list.sort((a, b) => a.v - b.v);
      ex = list;
    }
    let c = 0;
    for (const e of ex) { c += e.n; exCum.push(c); }
    visTotal = viewTotal + c;
    spacer.style.height = `${visTotal * ROW + 28}px`;
  }

  function extraBefore(v) {
    const k = lastGroupAtOrBefore(ex, (m) => ex[m].v < v);
    return k < 0 ? 0 : exCum[k];
  }
  const yOfV = (v) => (v + extraBefore(v)) * ROW;
  function exN(v) {
    const k = lastGroupAtOrBefore(ex, (m) => ex[m].v <= v);
    return k >= 0 && ex[k].v === v ? ex[k].n : 0;
  }
  // which view row (and sub-line of it) is drawn at pixel height y
  function vAtY(y) {
    const r = Math.max(0, Math.floor(y / ROW));
    const k = lastGroupAtOrBefore(ex, (m) => ex[m].v + exCum[m] - ex[m].n <= r);
    if (k < 0) return { v: r, sub: 0 };
    const start = ex[k].v + exCum[k] - ex[k].n;
    if (r <= start + ex[k].n) return { v: ex[k].v, sub: r - start };
    return { v: r - exCum[k], sub: 0 };
  }

  function relayoutWrap() {
    const topLine = rowAt(vAtY(body.scrollTop).v).line;
    computeWrapW();
    rebuild();
    body.scrollTop = yOfV(viewOf(topLine));
    render();
  }

  function lastGroupAtOrBefore(arr, key) {
    let lo = 0, hi = arr.length - 1, k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (key(m)) { k = m; lo = m + 1; } else hi = m - 1;
    }
    return k;
  }

  function rowAt(v) {
    const k = lastGroupAtOrBefore(eff, (m) => vstart[m] <= v);
    if (k < 0) return { line: v, count: 1 };
    if (vstart[k] === v) return { line: eff[k].first, count: eff[k].count, summary: eff[k].summary };
    return { line: v + cum[k], count: 1 };
  }

  function viewOf(line) {
    const k = lastGroupAtOrBefore(eff, (m) => eff[m].first <= line);
    if (k < 0) return line;
    if (line < eff[k].first + eff[k].count) return vstart[k];
    return line - cum[k];
  }

  function hasMatchIn(a, b) {
    let lo = 0, hi = matches.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (matches[m] < a) lo = m + 1; else hi = m;
    }
    return lo < matches.length && matches[lo] <= b;
  }

  async function fetchLines(from, to) {
    const lines = await call("analyze_lines", { from, count: to - from });
    const shown = await czRange(from, lines);
    shown.forEach((t, i) => cache.set(from + i, maskLine(from + i, t)));
  }

  async function render() {
    const my = ++token;
    const first = Math.max(0, vAtY(body.scrollTop).v - 20);
    const last = Math.min(viewTotal, vAtY(body.scrollTop + body.clientHeight).v + 21);
    const infos = [];
    for (let v = first; v < last; v++) infos.push({ ...rowAt(v), v });

    const need = infos.filter((r) => !r.summary).map((r) => r.line).filter((l) => !cache.has(l));
    if (need.length) {
      if (cache.size > 20000) cache.clear();
      let runStart = need[0], prev = need[0];
      for (let i = 1; i <= need.length; i++) {
        if (i === need.length || need[i] !== prev + 1) {
          await fetchLines(runStart, prev + 1);
          if (i < need.length) { runStart = need[i]; prev = need[i]; }
        } else prev = need[i];
      }
      if (my !== token) return;
    }

    const cur = matchIdx >= 0 ? matches[matchIdx] : -1;
    let html = "";
    for (const r of infos) {
      const t = r.summary ? maskSummary(r.line, r.summary) : cache.get(r.line) ?? "";
      const end = r.line + r.count - 1;
      let cls = "row";
      if (matches.length && hasMatchIn(r.line, end)) cls += cur >= r.line && cur <= end ? " cur" : " hit";
      if (sel && r.line <= sel[1] && end >= sel[0]) cls += " sel";
      const badge = r.count > 1 ? `<span class="rep" title="Click to expand">×${r.count.toLocaleString()}</span>` : folded() && expanded.has(r.line) ? `<span class="rep un" title="Click to fold again">▾</span>` : "";
      const nSub = wrapEff() && lens && Number.isFinite(wrapW) && t.length > wrapW ? Math.ceil(t.length / wrapW) : 1;
      let inner = "";
      for (let j = 0; j < nSub; j++) {
        const start = nSub > 1 ? j * wrapW : 0;
        const chunk = nSub > 1 ? t.slice(start, start + wrapW) : t;
        const lastSub = j === nSub - 1;
        inner += `<div class="sl${j ? " cont" : ""}" data-sub="${j}"><span class="ln">${j ? "│" : r.line + 1}</span><span class="tx">${rowHtml(chunk, r.v, start, lastSub)}</span>${lastSub ? badge : ""}</div>`;
      }
      html += `<div class="${cls}" data-line="${r.line}" data-count="${r.count}" data-v="${r.v}">${inner}</div>`;
    }
    rows.style.top = `${yOfV(first)}px`;
    rows.innerHTML = html;
  }

  function segHtml(s) {
    const h = highlight ? highlight(esc(s)) : esc(s);
    return h.replace(/\uE000+/g, (m) => `<span class="hid">${"█".repeat(m.length)}</span>`);
  }

  // Row text with the caret and any text selection drawn in; falls back to plain highlighted text.
  // `text` is one sub-line starting at column `start` of its row; `last` marks the final sub-line.
  function rowHtml(text, v, start = 0, last = true) {
    let c = -1;
    if (caret && caret.v === v) {
      const l = caret.col - start;
      if (l >= 0 && (l < text.length || (l === text.length && last))) c = l;
    }
    let from = -1, to = -1;
    if (tsel && v >= tsel.a.v && v <= tsel.b.v) {
      const a = v === tsel.a.v ? tsel.a.col : 0;
      const b = v === tsel.b.v ? tsel.b.col : Infinity;
      const f = Math.max(0, a - start);
      const t2 = Math.min(text.length, b - start);
      if (t2 > f) { from = f; to = t2; }
    }
    if (c < 0 && from < 0) return segHtml(text);
    const pts = [...new Set([0, text.length, ...(c >= 0 ? [c] : []), ...(from >= 0 ? [from, to] : [])])].sort((x, y) => x - y);
    let html = "";
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p === c) html += '<span class="caret"></span>';
      const q = pts[i + 1];
      if (q === undefined) break;
      const seg = text.slice(p, q);
      html += from >= 0 && p >= from && q <= to ? `<span class="tsel">${segHtml(seg)}</span>` : segHtml(seg);
    }
    return html;
  }

  function measureChar() {
    const probe = document.createElement("span");
    probe.className = "tx";
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    probe.textContent = "M".repeat(100);
    rows.append(probe);
    charW = probe.getBoundingClientRect().width / 100 || 8;
    probe.remove();
  }

  async function textOfView(v) {
    const r = rowAt(v);
    if (r.summary) return maskSummary(r.line, r.summary);
    if (!cache.has(r.line)) await fetchLines(r.line, r.line + 1);
    return cache.get(r.line) ?? "";
  }

  const textSync = (v) => {
    const r = rowAt(v);
    return r.summary ? maskSummary(r.line, r.summary) : cache.get(r.line) ?? "";
  };
  const cmpPos = (p, q) => p.v - q.v || p.col - q.col;

  function setTextSel(anchorPos) {
    const c = cmpPos(anchorPos, caret);
    tpos = anchorPos;
    tsel = c === 0 ? null : c < 0 ? { a: anchorPos, b: caret } : { a: caret, b: anchorPos };
    sel = null;
  }

  function ensureVisible(v) {
    const top = yOfV(v);
    const h = (1 + exN(v)) * ROW;
    if (top < body.scrollTop) body.scrollTop = top;
    else if (top + h > body.scrollTop + body.clientHeight) body.scrollTop = top + h - body.clientHeight;
  }

  // Arrow keys move the caret; at a line's end it wraps to the next or previous line.
  async function moveCaret(key, shift, ctrl) {
    if (!caret) { caret = { v: vAtY(body.scrollTop).v, col: 0 }; wantCol = 0; }
    const start = { ...caret };
    let { v, col } = caret;
    const len = async (x) => (await textOfView(x)).length;
    const page = Math.max(1, Math.floor(body.clientHeight / ROW) - 1);
    switch (key) {
      case "ArrowLeft":
        if (col > 0) col--;
        else if (v > 0) { v--; col = await len(v); }
        wantCol = col;
        break;
      case "ArrowRight": {
        const l = await len(v);
        if (col < l) col++;
        else if (v < viewTotal - 1) { v++; col = 0; }
        wantCol = col;
        break;
      }
      case "ArrowUp": if (v > 0) { v--; col = Math.min(wantCol, await len(v)); } break;
      case "ArrowDown": if (v < viewTotal - 1) { v++; col = Math.min(wantCol, await len(v)); } break;
      case "PageUp": v = Math.max(0, v - page); col = Math.min(wantCol, await len(v)); break;
      case "PageDown": v = Math.min(viewTotal - 1, v + page); col = Math.min(wantCol, await len(v)); break;
      case "Home": if (ctrl) v = 0; col = 0; wantCol = 0; break;
      case "End": if (ctrl) v = viewTotal - 1; col = await len(v); wantCol = col; break;
    }
    caret = { v, col };
    if (shift) setTextSel(tpos ?? start);
    else {
      tpos = null;
      tsel = null;
      const r = rowAt(v);
      sel = [r.line, r.line + r.count - 1];
      anchor = sel;
    }
    ensureVisible(v);
    render();
  }

  async function tselText() {
    const { a, b } = tsel;
    if (!folded()) {
      const lines = (await textFor(a.v, b.v + 1)).split("\n");
      if (a.v === b.v) return lines[0].slice(a.col, b.col);
      lines[0] = lines[0].slice(a.col);
      lines[lines.length - 1] = lines[lines.length - 1].slice(0, b.col);
      return lines.join("\n");
    }
    const out = [];
    for (let v = a.v; v <= b.v; v++) {
      const t = await textOfView(v);
      out.push(t.slice(v === a.v ? a.col : 0, v === b.v ? b.col : t.length));
    }
    return out.join("\n");
  }

  function jumpTo(line) {
    caret = { v: viewOf(line), col: 0 };
    wantCol = 0;
    body.scrollTop = Math.max(0, yOfV(viewOf(line)) - body.clientHeight / 2);
    render();
  }

  async function textFor(from, to) {
    const parts = [];
    for (let i = from; i < to; i += 20000) {
      const chunk = await call("analyze_lines", { from: i, count: Math.min(20000, to - i) });
      parts.push(...(await czRange(i, chunk)).map((t, k) => maskLine(i + k, t)));
    }
    return parts.join("\n");
  }

  async function collapsedText() {
    const parts = [];
    let cursor = 0;
    for (const g of eff) {
      if (g.first > cursor) parts.push(await textFor(cursor, g.first));
      const line = g.summary !== undefined && g.summary !== null ? maskSummary(g.first, g.summary) : maskLine(g.first, cz((await call("analyze_lines", { from: g.first, count: 1 }))[0]));
      parts.push(`${line}  ×${g.count}`);
      cursor = g.first + g.count;
    }
    if (cursor < total) parts.push(await textFor(cursor, total));
    return parts.join("\n");
  }

  async function copyText(button, getText) {
    try {
      const done = await copyLater(Promise.resolve().then(getText).then((t) => t.replace(/\uE000/g, "█")));
      if (!done) return toast("Nothing to copy");
    } catch (e) { return toast(`Copy failed: ${e?.message || e}`, 5000); }
    copiedToast();
    const old = button.textContent;
    button.textContent = loadMask().on ? "Copied (masked)" : "Copied";
    setTimeout(() => (button.textContent = old), 1200);
  }

  function step(dir) {
    if (!matches.length) return;
    matchIdx = (matchIdx + dir + matches.length) % matches.length;
    matchesEl.textContent = `${matchIdx + 1} / ${matches.length.toLocaleString()}`;
    jumpTo(matches[matchIdx]);
  }

  body.addEventListener("scroll", render);
  body.addEventListener("click", (e) => {
    if (!window.getSelection().isCollapsed && !e.shiftKey) return; // the click that ends a drag: keep the selection
    const row = e.target.closest(".row");
    if (!row) return;
    const line = Number(row.dataset.line);
    const count = Number(row.dataset.count);
    if (e.target.classList.contains("rep")) {
      const top = rowAt(vAtY(body.scrollTop).v).line;
      if (e.target.classList.contains("un")) expanded.delete(line);
      else expanded.add(line);
      rebuild();
      body.scrollTop = yOfV(viewOf(top));
      render();
      return;
    }
    const v = Number(row.dataset.v);
    const text = textSync(v);
    const sl = e.target.closest(".sl") ?? row.querySelector(".sl");
    const sub = Number(sl.dataset.sub || 0);
    const tx = sl.querySelector(".tx").getBoundingClientRect();
    const local = Math.max(0, Math.round((e.clientX - tx.left) / charW));
    const col = Math.max(0, Math.min(text.length, (sub ? sub * wrapW : 0) + local));
    const hadCaret = !!caret;
    const before = caret ? { ...caret } : { v, col };
    caret = { v, col };
    wantCol = col;
    if (e.shiftKey && hadCaret) {
      setTextSel(tpos ?? before);
    } else {
      tpos = null;
      tsel = null;
      const span = [line, line + count - 1];
      anchor = span;
      sel = span;
    }
    render();
  });

  // --- severity: lines with error / warning words (the highlight word lists), found by the backend
  let sev = null; // {err: [lines], warn: [lines]}, reset when the word lists change
  const wordList = (t) => t.split(",").map((w) => w.trim()).filter(Boolean);
  async function loadSeverity() {
    if (!sev) sev = await call("analyze_severity", { err: wordList(settings.err), warn: wordList(settings.warn) });
    return sev;
  }
  const sevLines = async (withWarn) => {
    const s = await loadSeverity();
    return withWarn ? [...s.err, ...s.warn].sort((a, b) => a - b) : s.err;
  };
  // everything between the kept lines becomes one collapsed row ("N lines hidden")
  function groupsAround(keep) {
    const out = [];
    const gap = (from, to) => {
      const n = to - from;
      if (n >= 2) out.push({ first: from, count: n, summary: `⋯ ${n.toLocaleString()} lines hidden` });
    };
    let prev = 0;
    for (const k of keep) { gap(prev, k); prev = k + 1; }
    gap(prev, total);
    return out;
  }

  async function stepSeverity(dir) {
    const lines = await sevLines(modeEl.value === "sev-warn");
    if (!lines.length) { matchesEl.textContent = "no error lines"; return; }
    const cur = caret ? rowAt(caret.v).line : -1;
    let next;
    if (dir > 0) next = lines.find((l) => l > cur) ?? lines[0];
    else next = [...lines].reverse().find((l) => l < cur) ?? lines[lines.length - 1];
    matchesEl.textContent = `line ${(next + 1).toLocaleString()} · ${lines.indexOf(next) + 1} / ${lines.length.toLocaleString()}`;
    jumpTo(next);
  }
  root.querySelector(".an-next-err").onclick = () => stepSeverity(1);
  root.querySelector(".an-prev-err").onclick = () => stepSeverity(-1);

  modeEl.addEventListener("change", async () => {
    const topLine = rowAt(vAtY(body.scrollTop).v).line;
    const mode = modeEl.value;
    if (mode.startsWith("sev-")) {
      modeEl.disabled = true;
      try { groupsByMode[mode] = groupsAround(await sevLines(mode === "sev-warn")); } finally { modeEl.disabled = false; }
    } else if (mode !== "off" && !groupsByMode[mode]) {
      modeEl.disabled = true;
      groupsByMode[mode] = await call("analyze_groups", { mode });
      modeEl.disabled = false;
    }
    collapsed = mode !== "off";
    groups = collapsed ? groupsByMode[mode] : [];
    expanded = new Set();
    rebuild();
    body.scrollTop = yOfV(viewOf(topLine));
    render();
  });

  wrapEl.addEventListener("change", () => {
    wrapOn = wrapEl.checked;
    settings.wrap = wrapOn;
    saveSettings(settings);
    relayoutWrap();
  });

  // --- patterns: every line grouped by shape (numbers replaced), across the whole output
  let patterns = null;
  function renderPatterns() {
    patEl.replaceChildren();
    const head = document.createElement("div");
    head.className = "pat-head";
    head.textContent = `${patterns.length.toLocaleString()} patterns · click one to step through its lines`;
    patEl.append(head);
    patterns.forEach((p, i) => {
      const row = document.createElement("div");
      row.className = "pat";
      row.dataset.i = i;
      const count = document.createElement("span");
      count.className = "pc";
      count.textContent = `${p.count.toLocaleString()}×`;
      const tmpl = document.createElement("span");
      tmpl.className = "pt";
      const shown = p.template === "" ? "(empty line)" : p.template.replace(/#/g, "⟨#⟩");
      tmpl.innerHTML = segHtml(shown);
      row.title = `first at line ${p.first + 1}, last at line ${p.last + 1}`;
      row.append(count, tmpl);
      patEl.append(row);
    });
  }
  patBtn.onclick = async () => {
    patEl.hidden = !patEl.hidden;
    if (!patEl.hidden && !patterns) {
      patEl.textContent = "Scanning…";
      patterns = await call("analyze_patterns");
      renderPatterns();
    }
  };
  patEl.addEventListener("click", async (e) => {
    const row = e.target.closest(".pat");
    if (!row) return;
    const p = patterns[Number(row.dataset.i)];
    matches = await call("analyze_pattern_lines", { template: p.template });
    matchIdx = -1;
    lastQuery = null;
    searchEl.value = "";
    if (!matches.length) { matchesEl.textContent = "no lines"; render(); return; }
    step(1);
  });

  searchEl.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    const q = searchEl.value;
    if (!q) { matches = []; matchIdx = -1; lastQuery = null; matchesEl.textContent = ""; render(); return; }
    if (q !== lastQuery) {
      matches = await call("analyze_search", { query: q, caseSensitive: false });
      matchIdx = -1;
      lastQuery = q;
      if (!matches.length) { matchesEl.textContent = "no matches"; render(); return; }
    }
    step(e.shiftKey ? -1 : 1);
  });
  gotoEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const n = Math.min(total, Math.max(1, parseInt(gotoEl.value, 10) || 1)) - 1;
    anchor = [n, n]; sel = [n, n];
    jumpTo(n);
  });
  root.querySelector(".an-copy-sel").onclick = (e) => {
    const native = nativeSelText();
    if (native) copyText(e.target, async () => native);
    else if (tsel) copyText(e.target, tselText);
    else if (sel) copyText(e.target, () => textFor(sel[0], sel[1] + 1));
  };
  // --- live follow: a running command's output grows; the line index is extended as the run file grows
  let stopFollow = () => {};
  if (block.follow) {
    const key = `${block.session}:${block.follow.id}`;
    const followBox = root.querySelector(".an-follow");
    root.querySelector(".an-follow-wrap").hidden = false;
    modeEl.disabled = true; // folding is computed for a fixed number of lines: available once the command has finished
    modeEl.title = "Folding is available when the command has finished";
    matchesEl.textContent = "running…";
    let busy = false;
    async function grow(n) {
      if (n === total) return;
      const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 2 * ROW;
      cache.delete(total - 1); // the last line may have been unfinished
      cache.delete(total - 2);
      total = n;
      sev = null;
      lens = wrapEff() ? new Uint32Array(await call("analyze_lengths")) : null;
      rebuild();
      if (followBox.checked && atEnd) body.scrollTop = body.scrollHeight;
      render();
    }
    async function poll(finalEnd) {
      if (busy || !root.isConnected) return;
      busy = true;
      try {
        const end = finalEnd ?? (await invoke("session_len", { id: block.session }));
        await grow(await call("analyze_extend", { end }));
      } catch { /* the next poll tries again */ } finally { busy = false; }
    }
    const timer = setInterval(() => poll(), 700);
    stopFollow = () => { clearInterval(timer); followers.delete(key); };
    followers.set(key, async (b) => {
      stopFollow();
      while (busy) await new Promise((r) => setTimeout(r, 40));
      await poll(b.end);
      root.querySelector(".an-follow-wrap").hidden = true;
      modeEl.disabled = false;
      modeEl.title = "Fold repeated lines (view only)";
      matchesEl.textContent = `finished · exit ${b.exit ?? "?"}`;
    });
  }

  // --- edit mode: small text files only, off by default; .log files stay read-only
  const editWrap = root.querySelector(".an-edit-wrap");
  const editBox = root.querySelector(".an-edit");
  const editor = root.querySelector(".an-editor");
  const saveBtn = root.querySelector(".an-save");
  const discardBtn = root.querySelector(".an-discard");
  let editStamp = "", eol = "\n", original = "", savedOnce = false;
  // Run: the file is run by the active terminal (the viewer closes so you see it)
  const runBtn = root.querySelector(".an-run");
  const runWith = (detail) => { document.dispatchEvent(new CustomEvent("digterm-run", { detail })); };
  if (block.importPath && block.importText === undefined) {
    invoke("path_info", { cwd: null, names: [block.importPath] }).then(([info]) => {
      const q = (p) => `'${p.replaceAll("'", "'\\''")}'`;
      if (info?.kind && runCommand(info.path, info.exec, /Windows/i.test(navigator.userAgent), q)) {
        runBtn.hidden = false;
        runBtn.onclick = () => { if (dirty()) return unsavedNote(); close(); runWith({ path: info.path, exec: info.exec }); };
      }
    }).catch(() => {});
  }
  const editing = () => !editor.hidden;
  const dirty = () => editing() && editor.value !== original;
  const unsavedNote = () => { matchesEl.textContent = "Unsaved changes: press Save or Discard first"; };
  if (block.importPath && block.importText === undefined) {
    editWrap.hidden = false;
    if (/\.log(\.\d+)?$/i.test(block.importPath)) {
      editBox.disabled = true;
      editWrap.title = "Log files are read-only: a program is usually still writing to them";
    }
  }
  // Markdown files: Formatted shows the rendered text, Raw (and Edit) show the file as it is
  const mdEl = root.querySelector(".an-md");
  const isMd = !!block.importPath && block.importText === undefined && /\.(md|markdown)$/i.test(block.importPath);
  let mdReady = false;
  const mdOn = () => isMd && mdReady && !raw && !editing();
  function syncMd() {
    body.hidden = editing() || mdOn();
    mdEl.hidden = !mdOn();
  }
  if (isMd) {
    invoke("read_text_file", { path: block.importPath })
      .then((f) => {
        mdEl.replaceChildren(renderMarkdown(f.text, { openUrl: (url) => invoke("open_url", { url }).catch(() => {}) }));
        mdReady = true;
        syncMd();
        matchesEl.textContent = "Showing formatted Markdown. Raw shows the file as it is.";
      })
      .catch(() => {}); // too big or unreadable: the plain rows stay
  }
  function showEditing(on) {
    editor.hidden = !on;
    saveBtn.hidden = !on;
    discardBtn.hidden = !on;
    syncMd();
    if (on) editor.focus();
  }
  async function saveEdit() {
    let text = editor.value;
    if (eol === "\r\n") text = text.replace(/\n/g, "\r\n"); // keep Windows line endings
    try {
      editStamp = await invoke("write_text_file", { path: block.importPath, text, stamp: editStamp });
      original = editor.value;
      savedOnce = true;
      matchesEl.textContent = "Saved";
    } catch (err) {
      alert(String(err));
    }
  }
  editBox.addEventListener("change", async () => {
    if (editBox.checked) {
      try {
        const f = await invoke("read_text_file", { path: block.importPath });
        editStamp = f.stamp;
        eol = f.text.includes("\r\n") ? "\r\n" : "\n";
        editor.value = f.text;
        original = editor.value; // the box may normalize line endings; compare against what it holds
        showEditing(true);
        matchesEl.textContent = "Editing: Ctrl+S saves";
      } catch (err) {
        alert(String(err));
        editBox.checked = false;
      }
      return;
    }
    if (dirty()) { editBox.checked = true; unsavedNote(); return; }
    showEditing(false);
    matchesEl.textContent = "";
    if (savedOnce) { close(); openAnalyze(block); } // show the saved text (the line index is rebuilt)
  });
  saveBtn.onclick = saveEdit;
  discardBtn.onclick = () => { editor.value = original; matchesEl.textContent = "Changes discarded"; };
  editor.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "s") { e.preventDefault(); saveEdit(); }
  });

  // --- compact view
  const cpPanel = root.querySelector(".an-compact-panel");
  const cpInfo = root.querySelector(".cp-info");
  const cpBoxes = { spaces: root.querySelector(".cp-spaces"), tokens: root.querySelector(".cp-tokens"), paths: root.querySelector(".cp-paths"), times: root.querySelector(".cp-times") };
  let bestNote = "";
  let dateNote = "";
  async function loadAliases() {
    if (sampleLines) return;
    sampleLines = await call("analyze_lines", { from: 0, count: Math.min(total, 20000) });
    aliases = pickAliases(sampleLines);
    const dates = logDates(sampleLines);
    dropDate = dates.length === 1;
    dateNote = dropDate ? `Dates left out of the timestamps: ${dates[0]}` : "";
  }
  async function applyCompact() {
    if (cp.paths || cp.times) await loadAliases();
    cache.clear();
    tsel = null;
    tpos = null;
    wrapEl.disabled = compactOn();
    wrapEl.title = compactOn() ? "Wrapping is off while the compact view is on" : "Show long lines as indented sub-lines instead of scrolling sideways";
    const legend = cp.paths && aliases.length ? aliases.map((a) => `${a.tag} = ${a.prefix}`).join("   ") : "";
    cpInfo.textContent = [bestNote, cp.times ? dateNote : "", legend].filter(Boolean).join("\n");
    relayoutWrap();
  }
  for (const k of Object.keys(cpBoxes)) {
    cpBoxes[k].onchange = () => { cp[k] = cpBoxes[k].checked; bestNote = ""; syncGrp(); applyCompact(); };
  }
  // Raw / Formatted switch: Raw shows exactly what the program printed; the folding and compact choices are kept for Formatted.
  const segRaw = root.querySelector(".seg-raw"), segFmt = root.querySelector(".seg-fmt");
  function setRaw(on) {
    if (raw === on) return;
    raw = on;
    segRaw.classList.toggle("sel", raw);
    segFmt.classList.toggle("sel", !raw);
    root.classList.toggle("is-raw", raw);
    syncMd();
    cache.clear();
    tsel = null;
    tpos = null;
    wrapEl.disabled = compactOn();
    wrapEl.title = compactOn() ? "Wrapping is off while the compact view is on" : "Show long lines as indented sub-lines instead of scrolling sideways";
    if (wrapEff() && !lens) call("analyze_lengths").then((l) => { lens = new Uint32Array(l); relayoutWrap(); }).catch(() => {});
    relayoutWrap();
  }
  segRaw.onclick = () => setRaw(true);
  segFmt.onclick = () => setRaw(false);
  root.querySelector(".an-compact-btn").onclick = () => { cpPanel.hidden = !cpPanel.hidden; };
  const grpBox = root.querySelector(".cp-group");
  const syncGrp = () => { grpBox.disabled = !cp.times; if (!cp.times) { grp = false; grpBox.checked = false; } };
  grpBox.onchange = () => { grp = grpBox.checked; bestNote = ""; applyCompact(); };
  syncGrp();
  root.querySelector(".cp-off").onclick = () => {
    grp = false;
    grpBox.checked = false;
    for (const k of Object.keys(cp)) { cp[k] = false; cpBoxes[k].checked = false; }
    bestNote = "";
    applyCompact();
  };
  // Estimates the size of every folding mode from the line lengths, plus the saving of all compact
  // options measured on the first lines, and applies the smallest combination.
  async function bestCompression() {
    const btn = root.querySelector(".cp-best");
    btn.disabled = true;
    cpInfo.textContent = "Measuring…";
    try {
      if (!lens) lens = new Uint32Array(await call("analyze_lengths"));
      let all = 0;
      for (let i = 0; i < total; i++) all += lens[i] + 1;
      await loadAliases();
      const all3 = { spaces: true, tokens: true, paths: true, times: true };
      let before = 0, after = 0;
      for (const l of sampleLines) { before += l.length + 1; after += compactLine(l, all3, aliases, { dropDate }).length + 1; }
      const ratio = before ? after / before : 1;
      let bestMode = "off", bestSize = all;
      for (const mode of ["exact", "numbers", "fields", "blocks", "blocks-numbers"]) {
        groupsByMode[mode] ??= await call("analyze_groups", { mode });
        let size = all;
        for (const g of groupsByMode[mode]) {
          let removed = 0;
          for (let L = g.first; L < g.first + g.count; L++) removed += lens[L] + 1;
          size -= removed - ((g.summary?.length ?? lens[g.first]) + 1);
        }
        if (size < bestSize * 0.97) { bestMode = mode; bestSize = size; } // a lossier mode must be clearly better
      }
      if (bestSize > all * 0.95) bestMode = "off";
      const useCompact = ratio < 0.98;
      const est = Math.round((bestMode === "off" ? all : bestSize) * (useCompact ? ratio : 1));
      for (const k of Object.keys(cp)) { cp[k] = useCompact; cpBoxes[k].checked = useCompact; }
      syncGrp();
      modeEl.value = bestMode;
      modeEl.dispatchEvent(new Event("change"));
      const name = modeEl.selectedOptions[0].textContent;
      bestNote = `Best: ${[bestMode !== "off" && name, useCompact && "compact view"].filter(Boolean).join(" + ") || "nothing saves enough here"} · about ${all.toLocaleString()} → ${est.toLocaleString()} characters (−${Math.round((1 - est / all) * 100)}%)`;
      await applyCompact();
    } catch (e) {
      cpInfo.textContent = `Could not measure: ${e}`;
    } finally {
      btn.disabled = false;
    }
  }
  root.querySelector(".cp-best").onclick = bestCompression;

  // The parts of lines the current selection covers, as {line, from, to} in original line columns.
  function nativeSpans() {
    const s = window.getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return [];
    const range = s.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) return [];
    const out = [];
    for (const row of rows.querySelectorAll(".row")) {
      if (!range.intersectsNode(row)) continue;
      const line = Number(row.dataset.line);
      if (Number(row.dataset.count) > 1) { out.push({ line, from: 0, to: Infinity }); continue; }
      for (const tx of row.querySelectorAll(".tx")) {
        if (!range.intersectsNode(tx)) continue;
        const r = document.createRange();
        r.selectNodeContents(tx);
        if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
        if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
        const pre = document.createRange();
        pre.setStart(tx, 0);
        pre.setEnd(r.startContainer, r.startOffset);
        const sub = Number(tx.closest(".sl")?.dataset.sub || 0);
        const from = (sub ? sub * wrapW : 0) + pre.toString().length;
        const to = from + r.toString().length;
        if (to > from) out.push({ line, from, to });
      }
    }
    return out;
  }
  function selectionSpans() {
    const native = nativeSpans();
    if (native.length) return native;
    if (tsel) {
      const out = [];
      for (let v = tsel.a.v; v <= tsel.b.v; v++) {
        const r = rowAt(v);
        out.push(r.count > 1 ? { line: r.line, from: 0, to: Infinity } : { line: r.line, from: v === tsel.a.v ? tsel.a.col : 0, to: v === tsel.b.v ? tsel.b.col : Infinity });
      }
      return out;
    }
    if (sel && sel[1] - sel[0] < 20000) {
      const out = [];
      for (let l = sel[0]; l <= sel[1]; l++) out.push({ line: l, from: 0, to: Infinity });
      return out;
    }
    return [];
  }
  function refreshHidden() {
    cache.clear();
    sel = null;
    tsel = null;
    tpos = null;
    window.getSelection()?.removeAllRanges();
    root.querySelector(".an-unhide-all").hidden = hiddenCount() === 0;
    render();
  }
  root.querySelector(".an-unhide-all").onclick = () => { hidden.clear(); refreshHidden(); };

  root.addEventListener("contextmenu", (e) => {
    if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return; // keep the native menu for typing fields
    e.preventDefault();
    const btn = root.querySelector(".an-copy-sel");
    const items = [];
    const spans = selectionSpans();
    if (spans.length) {
      items.push([compactOn() ? "Hide selected lines" : "Hide selection", () => {
        for (const sp of spans) compactOn() ? addHidden(sp.line, 0, Infinity) : addHidden(sp.line, sp.from, sp.to);
        refreshHidden();
      }]);
    }
    const rowEl = e.target.closest?.(".row");
    if (rowEl && hidden.has(Number(rowEl.dataset.line))) {
      items.push(["Show hidden text on this line", () => { hidden.delete(Number(rowEl.dataset.line)); refreshHidden(); }]);
    }
    if (hiddenCount()) items.push([`Show all hidden text (${hiddenCount()})`, () => { hidden.clear(); refreshHidden(); }]);
    const native = nativeSelText();
    if (native && runnableSelection(native)) items.push(["Run selection in terminal", () => { close(); runWith({ text: native }); }]);
    if (native) items.push(["Copy selection", () => copyText(btn, async () => native)]);
    else if (tsel) items.push(["Copy selection", () => copyText(btn, tselText)]);
    else if (sel) items.push(["Copy selection", () => copyText(btn, () => textFor(sel[0], sel[1] + 1))]);
    items.push([folded() ? "Copy all (collapsed)" : raw ? "Copy all (raw)" : "Copy all", () => copyText(copyAllEl, () => (folded() ? collapsedText() : textFor(0, total)))]);
    showContextMenu(e.clientX, e.clientY, items);
  });
  copyAllEl.onclick = (e) => copyText(e.target, () => (folded() ? collapsedText() : textFor(0, total)));

  function refreshHighlight() {
    settings.on = hlOn.checked;
    for (const k of ["err", "warn", "note"]) settings[k] = root.querySelector(`.hl-${k}`).value;
    saveSettings(settings);
    highlight = buildHighlighter(settings);
    render();
    // the error/warning word lists also define the severity lines: refresh them shortly after typing stops
    clearTimeout(sevTimer);
    sevTimer = setTimeout(() => {
      sev = null;
      delete groupsByMode["sev-err"];
      delete groupsByMode["sev-warn"];
      if (modeEl.value.startsWith("sev-")) modeEl.dispatchEvent(new Event("change"));
    }, 600);
  }
  let sevTimer = 0;
  hlOn.addEventListener("change", refreshHighlight);
  hlPanel.addEventListener("input", refreshHighlight);
  root.querySelector(".an-hl-edit").onclick = () => { hlPanel.hidden = !hlPanel.hidden; };

  function zoom(delta) {
    const topLine = rowAt(vAtY(body.scrollTop).v).line;
    settings.font = delta === 0 ? DEFAULTS.font : Math.min(32, Math.max(8, settings.font + delta));
    saveSettings(settings);
    applyFont();
    measureChar();
    computeWrapW();
    rebuild();
    body.scrollTop = yOfV(viewOf(topLine));
    render();
  }
  root.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  const close = () => { stopFollow(); resizeObs.disconnect(); root.remove(); document.removeEventListener("keydown", onKey); invoke("analyze_close", { view: viewId }).catch(() => {}); };
  const NAV = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
  const onKey = (e) => {
    if ([...document.querySelectorAll("#analyze")].pop() !== root) return; // only the viewer on top reacts to keys (Esc must not close them all)
    const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName);
    if (!typing && !e.altKey && NAV.has(e.key) && (!e.ctrlKey || e.key === "Home" || e.key === "End")) {
      e.preventDefault();
      moving = moving.then(() => moveCaret(e.key, e.shiftKey, e.ctrlKey));
    }
    if (!typing && e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "c" && tsel && !window.getSelection().toString()) {
      copyText(root.querySelector(".an-copy-sel"), tselText);
    }
    if (e.key === "F8") { e.preventDefault(); stepSeverity(e.shiftKey ? -1 : 1); }
    if (e.key === "Escape") { if (dirty()) unsavedNote(); else close(); }
    if (e.ctrlKey && !e.shiftKey && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoom(1); }
    if (e.ctrlKey && !e.shiftKey && e.key === "-") { e.preventDefault(); zoom(-1); }
    if (e.ctrlKey && !e.shiftKey && e.key === "0") { e.preventDefault(); zoom(0); }
    if (e.ctrlKey && e.shiftKey && e.code === "KeyC" && !window.getSelection().toString()) {
      if (tsel) copyText(root.querySelector(".an-copy-sel"), tselText);
      else if (sel) copyText(root.querySelector(".an-copy-sel"), () => textFor(sel[0], sel[1] + 1));
    }
  };
  document.addEventListener("keydown", onKey);
  root.querySelector(".an-close").onclick = () => { if (dirty()) unsavedNote(); else close(); };

  // Dragging selected text would start the browser's drag-and-drop ghost; the viewer has no use for it.
  root.addEventListener("dragstart", (e) => e.preventDefault());

  // Copying a mouse selection: build the text from the rows ourselves so every row ends in a newline
  // (also folded rows) and line numbers and "×N" badges are left out.
  function nativeSelText() {
    const s = window.getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return "";
    const range = s.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) return "";
    const part = (el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
      if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
      return r.toString();
    };
    const lines = [];
    for (const row of rows.querySelectorAll(".row")) {
      if (!range.intersectsNode(row)) continue;
      lines.push([...row.querySelectorAll(".tx")].filter((t) => range.intersectsNode(t)).map(part).join(""));
    }
    return lines.join("\n");
  }
  body.addEventListener("copy", (e) => {
    const text = nativeSelText();
    if (!text) return;
    e.clipboardData.setData("text/plain", maskCopy(text));
    copiedToast();
    e.preventDefault();
  });
  // Pressing a toolbar button must not clear the mouse selection (the buttons are not selectable text).
  root.querySelector(".an-bar").addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) e.preventDefault();
  });

  // the sub-line width follows the viewer's width
  const resizeObs = new ResizeObserver(() => {
    const before = wrapW;
    computeWrapW();
    if (before !== wrapW) relayoutWrap();
  });
  resizeObs.observe(body);

  measureChar();
  computeWrapW();
  rebuild();
  render();
  searchEl.focus();
  call("analyze_lengths")
    .then((buf) => {
      lens = new Uint32Array(buf);
      relayoutWrap();
    })
    .catch(() => {});
}
