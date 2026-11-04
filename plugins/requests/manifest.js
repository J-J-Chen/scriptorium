// @ts-check
// plugins/requests/manifest.js — the Requests console (phase 3 increment 3.17;
// docs/agents/workspaces.md, the owner enable map in docs/agents/plugins.md).
// Light: imports nothing.
export default {
  id: "requests",
  title: "Requests console",
  // git, claude and ps only; the Restart button's launchctl route is core's.
  platforms: ["darwin", "linux"],
  order: 110,
  defaultEnabled: false,
  settingsKey: "integrations.requests.enabled",
  // The owner's plist flag (Phase 0 0.9): the shell, or since 2.11 an env-file
  // line on the primary only (the row's fileModes; a worktree or probe boot
  // never reads one).
  enableAliases: [{ env: "REPORT_VIEWER_REQUESTS", when: "1" }],
  // No guard and no liveData: 0.9 set no isolated requirement, and 1.3's
  // primary-only steps stay inside setupRequests (ctx.isPrimary). A probe or
  // dev boot with the flag runs the console against its own state dir.
  // Reported only: a missing claude fails each run, as before the move.
  optional: { tools: ["claude"] },
  routePrefixes: ["/api/requests"],
  // Named so the plugin-off probe checks them: an old tab's EventSource gets
  // 204 and stops, a peek terminal's upgrade 503.
  streams: ["/api/requests/events"],
  upgradePaths: ["/api/requests"],
  // The events socket's `requests` push topic (5.19): each change the SSE
  // stream above sends goes there too; the stream is deprecated.
  events: true,
  // STATE_DIR/requests/<id>.json and STATE_DIR/request-runs/<runId>.log keep
  // their paths (D8).
  stateFiles: ["requests", "request-runs"],
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: {
    unit: ["requests-clean-main"],
    integration: ["requests-reap-orphans", "requests-quiesce"],
  },
  probe: { env: { REPORT_VIEWER_REQUESTS: "1" } },
};
