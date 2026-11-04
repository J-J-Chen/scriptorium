// @ts-check
// plugins/google/manifest.js — Google: the Gmail and Calendar chips, their
// notification connectors and DND bells, Gmail's WAKE activity source, the Gmail
// open steer and the shared OAuth client's Connect and consent routes (phase 3
// increment 3.10; docs/agents/notifications.md, the owner enable map in
// docs/agents/plugins.md). Light: imports nothing.
//
// Its own row (integrations.google.enabled: SCRIPTORIUM_PLUGIN_GOOGLE) is a core
// env-only row, so liveSetting: the default never keeps the plugin unregistered,
// and only an env line's =0 turns it off at boot (the 503 stub until a restart).
// Gmail and Calendar are each gated live by their Phase 2 rows (2.9b), which
// Settings, Connect and Disconnect flip with no restart. No guard: a probe
// server's credentials are blank.
export default {
  id: "google",
  title: "Google (Gmail, Calendar)",
  platforms: ["darwin", "linux"],
  order: 85,
  defaultEnabled: false,
  settingsKey: "integrations.google.enabled",
  liveSetting: true,
  // A boot snapshot of the two live gates (/api/plugins), for the record only:
  // the code reads integrationEnabled("gmail" | "gcal") live and never gates on
  // ctx.features or host.features.
  features: {
    gmail: { default: false, settingsKey: "integrations.gmail.enabled" },
    gcal: { default: false, settingsKey: "integrations.gcal.enabled" },
  },
  routePrefixes: ["/api/gmail", "/api/gcal"],
  // STATE_DIR files that keep their paths: Gmail's dismiss ledger and the
  // Calendar DND occurrence ledger. gmail-oauth.json (the pre-2.6b import's
  // rollback copy) stays core's: Disconnect removes it even with the plugin off.
  stateFiles: ["gmail-notifications.json", "notifications-gcal-dnd-occurrences.json"],
  // The DND bells (core's list named gmail and gcal until 3.10); order 85 keeps
  // them first: gmail, gcal, linear (90), reviews (95), slack (100).
  notifications: { sources: [{ id: "gmail", dndBell: true }, { id: "gcal", dndBell: true }] },
  // The client and its two widgets (client/legacy/widgets/, 4.28b); the chips'
  // markup stays in index.html. styles.css is the chips' own rules (4.32;
  // public/styles.css until then).
  client: { entry: "client/index.js" },
  styles: "styles.css",
  // Its own probes (plugins/google/probes/).
  probes: { unit: ["google-plugin"], integration: ["google-routes"] },
  // plugins-off's on-leg: the plugin's own row (no credential: nothing upstream).
  probe: { env: { SCRIPTORIUM_PLUGIN_GOOGLE: "1" } },
};
