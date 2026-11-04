// @ts-check
// plugins/slack/manifest.js — Slack: the notifications widget and its connector,
// Messages, the realtime transport (Socket Mode or the events relay), Ask Slack
// and the Wake watches (phase 3 increment 3.20a; its FE client since 3.21;
// docs/agents/slack.md, the owner enable map in docs/agents/plugins.md). Light:
// imports nothing.
//
// Sub-features (3.20b): off, a feature's routes answer the host's 503
// plugin_feature_disabled and its workers never start, so none of its timers
// run (server/index.js; the route table in docs/agents/slack.md). The owner's
// config turns every one of them on, as before. messages, notifications and
// realtime have no row: only this default switches them (a probe flips it).
//
// Its Phase 2 row (integrations.slack.enabled: SCRIPTORIUM_SLACK, or
// settings.json, which the 2.9 preset wrote on for the owner) is a live gate
// (2.9b), so liveSetting: settings.json and the default never keep the plugin
// unregistered; its code reads the row live (Settings, Connect and Disconnect
// start and stop its workers with no restart). Only an env line's =0 turns it
// off at boot (the 503 stub until a restart). No guard or liveData: core's
// upstream guard (2.11) keeps an instance that is not the primary off real
// Slack, suppressing refused keys at boot and refusing Connect and sockets.
export default {
  id: "slack",
  title: "Slack",
  platforms: ["darwin", "linux"],
  order: 100,
  defaultEnabled: false,
  settingsKey: "integrations.slack.enabled",
  liveSetting: true,
  features: {
    // Messages (its routes, the Wake watches and their poll) and the
    // notification cards (the reader, its recovery tick and the connector): on
    // with the plugin. The levels and follows routes serve either one.
    messages: { default: true },
    notifications: { default: true },
    // The realtime socket: on with the plugin. Its transport comes from the
    // credentials as before (server/index.js slackRealtimeTransport): the events
    // relay with SLACK_RELAY_URL + _TOKEN, else Socket Mode with SLACK_APP_TOKEN;
    // with neither nothing connects (socketDelivery: transport "socket",
    // enabled false, as before). Off, /messages/status reports
    // socketDelivery.transport "off" and the reader polls.
    realtime: { default: true },
    // Ask Slack's answers (/ask) and its Codex runner: needs a codex the
    // capability scan finds (the same lookup as REAL_CODEX_PATH). The page's
    // search and history need no Codex: they serve with messages too.
    askSlack: { default: true, requires: { tools: ["codex"] } },
    // Slack links open in the desktop app: the flag, macOS, the primary
    // (config.js's old rule). Off the primary the _LOG probe seam still serves
    // /api/slack/open, recording only, while this reads off.
    desktopOpen: {
      default: false,
      settingsKey: "integrations.slackDesktopOpen.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_SLACK_DESKTOP_OPEN", when: "1" }],
      guard: (ctx) =>
        ctx.isPrimary && ctx.platform === "darwin"
          ? { ok: true }
          : { ok: false, reason: "the desktop app opens only from the primary instance on macOS" },
    },
  },
  routePrefixes: ["/api/slack"],
  // Named so the plugin-off probe checks it: an old tab's EventSource gets 204.
  streams: ["/api/slack/notifications/stream"],
  // The events socket's `slack` push topic (5.19): each slack-changed the SSE
  // stream above sends goes there too; the stream is deprecated.
  events: true,
  // STATE_DIR files that keep their paths (D8): the notification state (levels,
  // follows, watermarks), learned names, the media salt, search history and the
  // Wake watches.
  stateFiles: [
    "slack-notifications.json",
    "slack-user-names.json",
    "slack-message-media-salt",
    "slack-search-history.json",
    "slack-wake-watches.json",
  ],
  // The DND bell (3.5): core's list no longer names slack.
  notifications: { sources: [{ id: "slack", dndBell: true }] },
  // The FE client (3.21): Messages, Ask Slack, the chip, the opener and the
  // header group, gated on the features above. Since 4.28b its modules live in
  // client/legacy/ and its markup in client/markup.js (rendered at index.html's
  // slots by activate); the /js/ modules that tree still imports are its
  // scripts/fixtures/fe-legacy-imports.json budget. styles.css is its own
  // rules (4.32; public/styles.css until then): what its UI shares with the
  // WhatsApp chip, Linear's comments or every chip stays in public/css/.
  client: { entry: "client/index.js" },
  styles: "styles.css",
  // The socket and recovery start before the notification store; the Wake
  // manager's afterTasksStart hook does not hold the boot.
  boot: "beforeNotificationsStart",
  // Its own probes (plugins/slack/probes/). The group-"slack" ones stay
  // test/probes.json entries, so `npm run probe:slack` keeps its runner's
  // array (probe-runner); their files resolve here all the same.
  // probe-slack-features drives the core host, so it is a core probe
  // (scripts/, the slack group).
  probes: { unit: ["slack-thread-selection"] },
  // plugins-off's on-leg: the plugin's own row (no token: nothing upstream).
  probe: { env: { SCRIPTORIUM_SLACK: "1" } },
};
