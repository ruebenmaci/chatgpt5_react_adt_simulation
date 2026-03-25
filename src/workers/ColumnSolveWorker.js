// ColumnSolveWorker.js
// Runs the heavy solver off the main thread so the UI (and timer) stays responsive.

/* eslint-disable no-restricted-globals */

import { simulateColumn } from "../lib/sim/CounterCurrentColumnSimulator";

// Mirror worker console to the main thread (best-effort)
function postConsole(level, args) {
  try {
    self.postMessage({ type: "console", level, args });
  } catch {}
}

const _log = console.log.bind(console);
const _warn = console.warn.bind(console);
const _error = console.error.bind(console);

console.log = (...args) => {
  postConsole("log", args);
  _log(...args);
};
console.warn = (...args) => {
  postConsole("warn", args);
  _warn(...args);
};
console.error = (...args) => {
  postConsole("error", args);
  _error(...args);
};

self.onmessage = (ev) => {
  const msg = ev?.data || {};
  if (msg.type !== "solve") return;

  const payload = msg.payload || {};
  try {
    const out = simulateColumn({
      ...payload,
      onProgress: (p) => {
        try {
          self.postMessage({ type: "progress", p });
        } catch {}
      },
    });

    self.postMessage({ type: "result", out });
  } catch (err) {
    self.postMessage({
      type: "error",
      message: err?.message || String(err),
      stack: err?.stack || "",
    });
  }
};

/* eslint-enable no-restricted-globals */
