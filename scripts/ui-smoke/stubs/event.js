// Digterm: https://github.com/somore100/DigTerm
// SPDX-FileCopyrightText: 2027 somore100
// SPDX-License-Identifier: MIT

export const handlers = (globalThis.__events = {}); // lets tests emit backend events
export async function listen(name, fn) { handlers[name] = fn; return () => {}; }
