// @ts-check
// plugins/whatsapp/manifest.js — the WhatsApp unread chip (phase 3 increment
// 3.6, the reference plugin; docs/agents/integrations.md "WhatsApp unread
// chip", the owner enable map in docs/agents/plugins.md). Light: imports
// nothing.
//
// Read-only reads of WhatsApp for Mac's local chat store (server/reader.js),
// a notification card per unread chat (server/connector.js) and the top-bar
// chip (client/). Off (the default), /api/whatsapp/* answers the host's 503
// stub and the page has no chip.
export default {
  id: "whatsapp",
  title: "WhatsApp unread chip",
  platforms: ["darwin"],
  order: 70,
  defaultEnabled: false,
  settingsKey: "integrations.whatsapp.enabled",
  // The owner's flag: the shell, or since 2.11 an env-file line on the primary
  // only (the row's fileModes; a worktree or probe boot never reads one).
  enableAliases: [{ env: "REPORT_VIEWER_WHATSAPP", when: "1" }],
  // config.js's old whatsappEnabled rule: a dev, probe or worktree boot never
  // reads the real chat store or the own-number plist, so an isolated instance
  // comes up only with BOTH fixture paths; the primary reads the real ones.
  liveData: { fixtureEnv: ["SCRIPTORIUM_WHATSAPP_DB", "SCRIPTORIUM_WHATSAPP_PREFS"] },
  // Soft: the data is the group-container file, so a missing app is reported
  // only (an `open` of it then fails as before).
  optional: { capabilities: ["app:WhatsApp"] },
  routePrefixes: ["/api/whatsapp"],
  // Not a DND bell (WhatsApp for Mac banners itself): the DND list stays core's five.
  notifications: { sources: [{ id: "whatsapp", dndBell: false }] },
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: { unit: ["whatsapp"] },
  // plugins-off's on-leg: the =1 and both fixture paths (none exists, so the
  // reader answers `absent`), the app pinned running so no pgrep runs.
  probe: {
    env: {
      REPORT_VIEWER_WHATSAPP: "1",
      REPORT_VIEWER_WHATSAPP_DB: "/var/empty/whatsapp-fixture.sqlite",
      REPORT_VIEWER_WHATSAPP_PREFS: "/var/empty/whatsapp-fixture.plist",
      REPORT_VIEWER_WHATSAPP_APP_RUNNING: "1",
    },
  },
};
