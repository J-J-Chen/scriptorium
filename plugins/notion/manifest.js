// @ts-check
// The notion plugin (phase 3 increment 3.8): a Notion page linked in a Slack
// message opens in the Notion desktop app instead of a browser tab.
// server/index.js serves POST /api/notion/open; client/index.js registers the
// page opener with the FE host's links registry, which slack-message-render.js
// asks on a click. Off (the default), the route answers the host's 503 stub and
// Notion links stay plain new-tab links.
//
// Enabled by its Phase 2 row (SCRIPTORIUM_ or REPORT_VIEWER_NOTION_DESKTOP_OPEN=1,
// or settings.json), on macOS only. The guard is config.js's old rule: the
// primary only, since `open` launches the real app and .env.local reaches every
// worktree and probe boot; an isolated instance comes up only with the _LOG
// probe seam, which records the deep link instead (server/index.js honours it
// off the primary only).
export default {
  id: "notion",
  title: "Notion desktop links",
  platforms: ["darwin"],
  order: 80,
  defaultEnabled: false,
  settingsKey: "integrations.notionDesktopOpen.enabled",
  enableAliases: [{ env: "REPORT_VIEWER_NOTION_DESKTOP_OPEN", when: "1" }],
  guard: (ctx) =>
    ctx.isPrimary || Boolean(ctx.config.value("integrations.notionDesktopOpen.log"))
      ? { ok: true }
      : { ok: false, reason: "an isolated instance opens Notion only through its _LOG probe seam" },
  routePrefixes: ["/api/notion"],
  client: { entry: "client/index.js" },
  probes: { unit: ["notion-links"], integration: ["notion-desktop-link"] },
  // plugins-off's on-leg: the seam makes the isolated probe server eligible;
  // that leg clicks nothing, so /dev/null records nothing anywhere.
  probe: { env: { REPORT_VIEWER_NOTION_DESKTOP_OPEN: "1", REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG: "/dev/null" } },
};
