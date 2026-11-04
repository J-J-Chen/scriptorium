// @ts-check
// plugins/google/client/index.js — the google plugin's client entry (phase 3
// increment 3.10; app.js started both chips and registered their
// refresh-on-return entries as owner "legacy" until then). activate(host)
// provides the google.notifications service (Settings' Connect refreshes both
// chips through it), registers the two chips' refresh on return and starts
// their polls. The two widgets live in client/legacy/widgets/ (4.28b; their
// shell imports are fe-legacy-imports.json's "google" budget) and the markup
// in index.html: each chip keeps its top-bar place and starts hidden, so it
// shows only once its poll starts with its integration on (2.9c). The loader runs this only while the server runs
// the plugin. It never reads host.features: Gmail's and Calendar's gates are
// live (integrationChipOn), the features a boot snapshot.
import { refreshGcalNotifications, startGcalPolling } from "./legacy/widgets/gcal.js";
import { refreshGmailNotifications, startGmailNotifPolling } from "./legacy/widgets/gmail.js";

export function activate(host) {
  // A refused first registration (the loader dropped this client at its 5s
  // bound) starts nothing: no refresh entries, chips or polls.
  const registered = host.services.provide("google.notifications", Object.freeze({
    refresh: () => Promise.all([refreshGmailNotifications(), refreshGcalNotifications()]),
  }));
  if (!registered) return;
  // Refresh on return, each behind its own floor (app.js's two entries).
  // Calendar's pre-hide reminder evidence is invalidated as soon as the page
  // hides, so it refreshes upstream on every genuine return; its tiny floor
  // folds paired focus+visibility events. Gmail keeps the host's 3000ms default.
  host.refreshOnReturn(() => refreshGcalNotifications({ fresh: true }), { id: "gcal", floorMs: 250 });
  host.refreshOnReturn(() => refreshGmailNotifications({ fresh: true }), { id: "gmail" });
  // What app.js's boot did: each starter unhides its chip only with its
  // integration on (2.9c; off, it stays hidden).
  startGcalPolling();
  startGmailNotifPolling();
}
