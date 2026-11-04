// @ts-check
// plugins/wechat/manifest.js — the WeChat unread chip (phase 3 increment 3.7,
// from the whatsapp template; docs/agents/integrations.md "WeChat unread
// chip", the owner enable map in docs/agents/plugins.md). Light: imports
// nothing.
//
// The count on WeChat for Mac's Dock badge, read through lsappinfo
// (server/reader.js), and the top-bar chip (client/). Off (the default),
// /api/wechat/* answers the host's 503 stub and the page has no chip.
export default {
  id: "wechat",
  title: "WeChat unread chip",
  // lsappinfo and the Dock badge are macOS's: elsewhere the plugin is
  // unavailable instead of a chip that turns red after three failed reads.
  platforms: ["darwin"],
  order: 75,
  defaultEnabled: false,
  settingsKey: "integrations.wechat.enabled",
  // The owner's flag (an env-file line is read on the primary only, 2.11): a
  // bare count is all it reads, and liveData keeps an isolated =1 off without
  // its fixture.
  enableAliases: [{ env: "REPORT_VIEWER_WECHAT", when: "1" }],
  // config.js's old wechatEnabled rule: a dev, probe or worktree boot never
  // reports the real app's badge, so an isolated instance comes up only with
  // the fixture that stands in for lsappinfo and the app bundle.
  liveData: { fixtureEnv: ["SCRIPTORIUM_WECHAT_FIXTURE"] },
  requires: { tools: [{ name: "lsappinfo", unlessEnv: ["SCRIPTORIUM_WECHAT_FIXTURE"] }] },
  // Soft: the chip already hides while WeChat is closed or not installed.
  optional: { capabilities: ["app:WeChat"] },
  routePrefixes: ["/api/wechat"],
  // A fixture boot's `open` record (config.js's WECHAT_OPEN_LOG default until
  // 3.7) keeps its path at the state dir's root.
  stateFiles: ["wechat-open.log"],
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: { unit: ["wechat"] },
  // plugins-off's on-leg: the =1 and a fixture that need not exist (a read
  // then fails, which the chip shows only after three), its `open` recorded.
  probe: {
    env: {
      REPORT_VIEWER_WECHAT: "1",
      REPORT_VIEWER_WECHAT_FIXTURE: "/var/empty/wechat-fixture.json",
      REPORT_VIEWER_WECHAT_OPEN_LOG: "/var/empty/wechat-open.log",
    },
  },
};
