// @ts-check
// plugins/usage/manifest.js — the top-bar usage bar (phase 3 increment 3.9;
// docs/agents/integrations.md "Usage widget data sources", the owner enable map
// in docs/agents/plugins.md). Light: imports nothing.
//
// One feature per provider, each with its Phase 0 row and alias; a feature
// turned on by its own row or setting also turns the plugin on
// (enableByFeature), so the owner's plist flags keep the bar as it was. The
// plugin's own row (integrations.usage.enabled, SCRIPTORIUM_PLUGIN_USAGE) turns
// it on with the defaults alone (Codex rollouts, the cost line), or =0 off with
// every provider. The guards are config.js's old claudeUsageEnabled and
// cursorUsageEnabled rules: an isolated instance reads Claude or Cursor only
// through its probe seam; codexLive has no isolated wall (bootProbeServer
// blanks its flag instead).
const isolatedNeeds = (key, seam) => (ctx) =>
  ctx.isPrimary || Boolean(ctx.config.value(key))
    ? { ok: true }
    : { ok: false, reason: `an isolated instance needs ${seam}` };

export default {
  id: "usage",
  title: "Usage bar",
  platforms: ["darwin", "linux"],
  order: 90,
  defaultEnabled: false,
  settingsKey: "integrations.usage.enabled",
  enableByFeature: true,
  features: {
    // The Keychain (`security`) on macOS, ~/.claude/.credentials.json elsewhere.
    claudeOauth: {
      default: false,
      settingsKey: "integrations.claudeUsage.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_CLAUDE_USAGE", when: "1" }],
      guard: isolatedNeeds("integrations.claudeUsage.url", "REPORT_VIEWER_CLAUDE_USAGE_URL"),
    },
    // The ~/.codex/sessions rollouts: no request leaves the machine.
    codex: { default: true },
    codexLive: {
      default: false,
      settingsKey: "integrations.codexLiveUsage.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_CODEX_LIVE_USAGE", when: "1" }],
    },
    cursor: {
      default: false,
      settingsKey: "integrations.cursorUsage.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_CURSOR_USAGE", when: "1" }],
      guard: isolatedNeeds("integrations.cursorUsage.fixture", "REPORT_VIEWER_CURSOR_USAGE_FIXTURE"),
    },
    // The Admin cost report, read only with ANTHROPIC_ADMIN_KEY (ctx.secrets).
    anthropicAdminCost: { default: true },
  },
  routePrefixes: ["/api/usage"],
  // STATE_DIR/usage.json keeps its path (D8).
  stateFiles: ["usage.json"],
  // styles.css is the bar's rows (4.32; public/styles.css until then).
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: {
    unit: ["codex-credit-reader", "usage-features"],
    integration: ["codex-usage", "cursor-usage"],
  },
  // plugins-off's on-leg: the plugin's own row (Codex rollouts only).
  probe: { env: { SCRIPTORIUM_PLUGIN_USAGE: "1" } },
};
