// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// Masking of sensitive details in copied text. Pure text-to-text; the saved output is never changed.
// On by default (user names in paths are not: a copied `cd /home/name` must still work). Everything it hides is replaced by a label such as <ip-1>, and the same value always gets
// the same label inside one piece of text, so a log stays readable ("<ip-1> connected, <ip-1> closed").

const KEY = "digterm.mask";
export const MASK_DEFAULTS = { on: true, ips: true, emails: true, users: false, secrets: true, macs: true };
export const MASK_KINDS = [
  ["ips", "IP addresses"],
  ["emails", "Email addresses"],
  ["users", "User names in paths (/home/name)"],
  ["secrets", "Passwords, tokens and keys"],
  ["macs", "MAC addresses"],
];

export function loadMask() {
  try {
    return { ...MASK_DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return { ...MASK_DEFAULTS };
  }
}

export function saveMask(m) {
  try { localStorage.setItem(KEY, JSON.stringify(m)); } catch {}
}

const SECRET_KEY = String.raw`(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|credential|account[_-]?key|client[_-]?secret|shared[_-]?access[_-]?key|session[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?token|refresh[_-]?token)`;

const KEYWORD = new RegExp(SECRET_KEY, "i");
const ASSIGN = /(["']?\s*[:=]\s*)(?!(?:Bearer|Basic)\b)("[^"]*"|'[^']*'|[^\s,;&]+)/y;

// name=value and "name": value, where the name holds a secret word. Written as a walk over the words: one regular
// expression for the whole thing takes seconds on a long line.
function maskAssignments(t) {
  let out = "", done = 0;
  for (const m of t.matchAll(/[A-Za-z0-9_.-]+/g)) {
    if (m.index < done || !KEYWORD.test(m[0])) continue;
    ASSIGN.lastIndex = m.index + m[0].length;
    const a = ASSIGN.exec(t);
    if (!a) continue;
    out += `${t.slice(done, m.index)}${m[0]}${a[1]}<secret>${a[2].replace(/[^\n]/g, "")}`; // a quoted value can span lines
    done = ASSIGN.lastIndex;
  }
  return out + t.slice(done);
}

// `found`, when given, is filled with how many different addresses and how many secrets and names were hidden.
export function maskText(text, o = MASK_DEFAULTS, found = null) {
  const labels = { ip: new Map(), email: new Map(), mac: new Map() };
  const label = (kind, value) => {
    const m = labels[kind];
    const k = value.toLowerCase();
    if (!m.has(k)) m.set(k, m.size + 1);
    return `<${kind}-${m.get(k)}>`;
  };
  let t = text;
  let names = 0;
  const hidden = (s) => (s.match(/<secret>|<private key>/g) || []).length;

  if (o.secrets) {
    t = t.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private key>");
    t = t.replace(/(?<=[a-z0-9+.-]:\/\/)([^\s:@\/]+):([^\s@\/]+)@/gi, "<user>:<secret>@"); // user:password@host
    t = maskAssignments(t);
    t = t.replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1$2<secret>");
    t = t.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<secret>");
    t = t.replace(/\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bsk-[A-Za-z0-9_-]{20,}\b/g, "<secret>");
    // the upper limit keeps a long line of near-misses from taking seconds
    t = t.replace(/\beyJ[A-Za-z0-9_-]{8,16000}\.[A-Za-z0-9_-]{8,16000}\.[A-Za-z0-9_-]{8,16000}\b/g, "<secret>"); // JWT
    // more token shapes: Google, GitLab, npm, Stripe, Slack webhooks, Hugging Face, SendGrid, Anthropic/OpenAI style keys with dashes
    t = t.replace(/\bAIza[0-9A-Za-z_-]{35}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bnpm_[A-Za-z0-9]{36}\b|\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b|\bhf_[A-Za-z0-9]{30,}\b|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "<secret>");
    t = t.replace(/(hooks\.slack\.com\/services\/)[A-Za-z0-9\/]+/gi, "$1<secret>");
    // headers that carry credentials: the whole value goes
    t = t.replace(/^([ \t]*(?:Set-Cookie|Cookie|Proxy-Authorization|X-Api-Key|X-Auth-Token|X-Amz-Security-Token)[ \t]*:[ \t]*).+$/gim, "$1<secret>");
    // command-line forms: --password hunter2, --token=abc, curl -u user:pass, mysql -phunter2
    t = t.replace(/(\s--(?:password|passwd|pass|token|secret|api-?key|access-?key|client-secret|auth-token)(?:=|\s+))(?!-)("[^"]*"|'[^']*'|\S+)/gi, "$1<secret>");
    t = t.replace(/(\bcurl\b[^\n]*?\s(?:-u|--user)\s+)("[^"]*"|'[^']*'|\S+)/gi, "$1<secret>");
    t = t.replace(/(\bmysql\w*\b[^\n]*?\s-p)(?=\S)("[^"\n]*"|'[^'\n]*'|\S+)/g, "$1<secret>");
    // secrets in the query part of a URL
    t = t.replace(/([?&](?:key|sig|signature|auth|code|session|sessionid|sid)=)[^&\s#]+/gi, "$1<secret>");
  }
  // the look-behind tries each run of characters once; without it a long line with no @ takes minutes
  if (o.emails) t = t.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, (m) => label("email", m));
  if (o.users) {
    t = t.replace(/\/(home|Users)\/([^\/\s'"<>:]+)/g, (m, dir) => (names++, `/${dir}/<user>`));
    t = t.replace(/([A-Za-z]:\\Users\\)([^\\\s'"<>:]+)/gi, (m, dir) => (names++, `${dir}<user>`));
  }
  if (o.macs) t = t.replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, (m) => label("mac", m));
  if (o.ips) {
    t = t.replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, (m) =>
      m.startsWith("127.") || m === "0.0.0.0" ? m : label("ip", m)); // loopback is not sensitive
  }
  if (found) Object.assign(found, { secrets: hidden(t) - hidden(text), ips: labels.ip.size, emails: labels.email.size, macs: labels.mac.size, users: names });
  return t;
}

// Copies text that is still being fetched. The clipboard is asked right away, inside the click, with a promise of the text:
// WebKit (the Linux and macOS web view) can refuse a write that starts after an await, and the click no longer counts by
// then, so a large output that took a moment to read was reported as copied but never reached the clipboard.
// Falls back to writeText where ClipboardItem is missing. Resolves to the text that was copied (masked if masking is on).
export async function copyLater(textPromise) {
  const p = Promise.resolve(textPromise).then((t) => maskCopy(String(t ?? "")));
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": p.then((t) => new Blob([t], { type: "text/plain" })) })]);
      return p;
    } catch {
      // fall through: some web views have ClipboardItem but refuse promises in it
    }
  }
  const t = await p;
  await navigator.clipboard.writeText(t);
  return t;
}

const NOUNS = [["secrets", "secret", "secrets"], ["ips", "IP address", "IP addresses"], ["emails", "email", "emails"], ["macs", "MAC address", "MAC addresses"], ["users", "user name", "user names"]];
export const maskSummary = (found) => NOUNS.filter(([k]) => found[k] > 0).map(([k, one, many]) => `${found[k]} ${found[k] === 1 ? one : many}`).join(", ");

let notice = null; // told (original, summary) whenever a copy had something hidden
export function setMaskNotice(fn) { notice = fn; }

// Used by every Copy button: masks unless the user has turned masking off.
export function maskCopy(text) {
  const m = loadMask();
  if (!m.on) return text;
  const found = {};
  const out = maskText(text, m, found);
  if (out !== text) notice?.(text, maskSummary(found));
  return out;
}
