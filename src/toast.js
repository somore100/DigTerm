// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

// A small gray note that appears at the bottom of the window and fades away by itself.
import { setMaskNotice } from "./mask.js";

let el = null;
let timer = 0;

export function toast(text, ms = 1400) {
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(timer);
  timer = setTimeout(() => el.classList.remove("show"), ms);
}

// After something was put on the clipboard.
export const copiedToast = () => toast("Copied");

// Shown when a copy had something hidden, so it is never a surprise; the unchanged text is one click away.
let note = null;
let noteTimer = 0;
function closeNote() {
  clearTimeout(noteTimer);
  note?.remove();
  note = null; // the original text is dropped with it
}
setMaskNotice((original, summary) => {
  closeNote();
  note = Object.assign(document.createElement("div"), { className: "mask-notice" });
  const text = Object.assign(document.createElement("span"), { textContent: `Hidden in the copy: ${summary || "private details"}` });
  const raw = Object.assign(document.createElement("button"), { textContent: "Copy original" });
  raw.onclick = () => {
    closeNote();
    navigator.clipboard.writeText(original).then(() => toast("Original copied, nothing hidden"), () => toast("Copy failed", 3000));
  };
  const close = Object.assign(document.createElement("button"), { textContent: "✕", title: "Dismiss" });
  close.onclick = closeNote;
  note.append(text, raw, close);
  note.onmousedown = (e) => e.preventDefault(); // the terminal keeps the keyboard and its selection
  document.body.append(note);
  noteTimer = setTimeout(closeNote, 8000);
});
