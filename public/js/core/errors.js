// @ts-check
// core/errors.js — the FE error report sink (notifications design §9's thrown
// and uncaught errors): dedupe, POST to the store, then the bus's
// fe-error:reported. Any module reports through here without importing the
// notification channel (4.28a moved it out of notifications/transport.js, which
// kept channel.js in the window-manager import cycle). The capture itself
// (guard(), the window error/unhandledrejection listeners) stays in transport.js;
// silent stalls are the server's heartbeat check.

import { emit } from "./bus.js";

const reportedErrors = new Set();

export function reportFeErrorOnce(message) {
  const key = String(message).slice(0, 200);
  if (reportedErrors.has(key)) return;
  reportedErrors.add(key);
  // best-effort to the store (which broadcasts it back as a system card)…
  fetch("/api/notifications/report-error", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: key, at: Date.now() }),
  }).catch(() => {});
  // …and a local sticky toast (transport.js), so even a dead channel can't silence it.
  emit("fe-error:reported", { message: key });
}
