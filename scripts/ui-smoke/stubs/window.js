// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

export function getCurrentWindow() {
  return { setFullscreen: async () => {}, isFullscreen: async () => false, setBackgroundColor: async () => {}, setAlwaysOnTop: async (v) => { globalThis.__onTop = v; } };
}
