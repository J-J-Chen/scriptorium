// @ts-check
// plugins/linear/manifest.js — Linear: the inbox chip and its connector, the
// Inbox (a) and Plan (z) pages, the issue view with comments and reactions, the
// workspace popup's tickets, the WAKE activity source and the desktop open
// (phase 3 increment 3.11; docs/agents/integrations.md, the owner enable map in
// docs/agents/plugins.md). Light: imports nothing.
//
// Its Phase 2 row (integrations.linear.enabled: SCRIPTORIUM_LINEAR, or
// settings.json, which the 2.9 preset wrote for the owner) is a live gate
// (2.9b), so liveSetting: settings.json and the default never keep the plugin
// unregistered; its code reads the row live (Settings, Connect and Disconnect
// apply with no restart). Only an env line's =0 turns it off at boot (the 503
// stub until a restart). No guard: a probe server's key is blank.
export default {
  id: "linear",
  title: "Linear",
  platforms: ["darwin", "linux"],
  order: 90,
  defaultEnabled: false,
  settingsKey: "integrations.linear.enabled",
  liveSetting: true,
  features: {
    // linear.app links open in the desktop app (config.js's
    // linearDesktopOpenEnabled until 3.11): the flag, macOS, the primary. Off,
    // /api/linear/open answers {ok:false, reason:"off"} and the page opens the
    // web app; its _LOG probe seam is honored off the primary whatever this says.
    desktopOpen: {
      default: false,
      settingsKey: "integrations.linearDesktopOpen.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_LINEAR_DESKTOP_OPEN", when: "1" }],
      guard: (ctx) =>
        ctx.isPrimary && ctx.platform === "darwin"
          ? { ok: true }
          : { ok: false, reason: "the desktop app opens only from the primary instance on macOS" },
    },
  },
  routePrefixes: ["/api/linear"],
  // STATE_DIR file that keeps its path (D8): the widget's dismiss ledger.
  stateFiles: ["linear-notifications.json"],
  // The DND bell (3.5): core's list no longer names linear.
  notifications: { sources: [{ id: "linear", dndBell: true }] },
  // The legacy FE lives in client/legacy/ and the page markup in
  // client/markup.js (4.28b); the /js/ modules that tree still imports are its
  // scripts/fixtures/fe-legacy-imports.json budget. styles.css is Plan's and
  // Inbox's (4.32; public/styles.css until then).
  client: { entry: "client/index.js" },
  styles: "styles.css",
  // Its own probes (plugins/linear/probes/). probe-linear-inbox (it boots a
  // server; in probes/ since 4.28b, as it imports the legacy FE) and the
  // browser ones are test/probes.json entries.
  probes: { unit: ["linear-api", "linear-plan", "linear-reactions", "linear-plugin"] },
  // plugins-off's on-leg: the plugin's own row (no key: nothing upstream).
  probe: { env: { SCRIPTORIUM_LINEAR: "1" } },
};
