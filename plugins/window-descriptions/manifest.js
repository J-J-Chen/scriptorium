// @ts-check
// plugins/window-descriptions/manifest.js — the window hover descriptions
// (phase 3 increment 3.14; docs/agents/window-descriptions.md, the owner
// enable map in docs/agents/plugins.md). Light: imports nothing.
//
// Off by default: a description sends a transcript digest to Codex (Claude
// through the cswap-accounts plugin as the fallback) and spends real allowances (D11).
// Enabled by its Phase 0 row (SCRIPTORIUM_ or REPORT_VIEWER_WINDOW_DESCRIPTIONS=1,
// or settings.json). The guard is config.js's old windowDescriptionsEnabled
// rule: an isolated instance also needs an explicit describer binary
// (REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX), so a .env.local line can never
// spend real quota from a worktree or probe boot.
export default {
  id: "window-descriptions",
  title: "Window hover descriptions",
  platforms: ["darwin", "linux"],
  order: 100,
  defaultEnabled: false,
  settingsKey: "integrations.windowDescriptions.enabled",
  enableAliases: [{ env: "REPORT_VIEWER_WINDOW_DESCRIPTIONS", when: "1" }],
  guard: (ctx) =>
    ctx.isPrimary || Boolean(ctx.config.value("integrations.windowDescriptions.codexPath"))
      ? { ok: true }
      : { ok: false, reason: "an isolated instance needs REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX" },
  // STATE_DIR/window-descriptions.json keeps its path (D8).
  stateFiles: ["window-descriptions.json"],
  // The store and its pending ids are pruned once the terminals are restored.
  boot: "afterTerminalsRestored",
  // An in-flight Claude description is cancelled (and discarded) before the
  // cswap-accounts gateway stops, never recorded as a routing failure (the cswap-accounts
  // plugin's onStop, 3.18).
  stopBefore: ["cswap-accounts"],
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: { unit: ["window-description", "window-description-digest", "window-descriptions-plugin"] },
  // plugins-off's on-leg: the describer seam makes the isolated probe server
  // eligible; /dev/null is no binary, so nothing is ever described.
  probe: { env: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1", REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: "/dev/null" } },
};
