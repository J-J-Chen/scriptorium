// @ts-check
// plugins/report-watcher/manifest.js — auto-open generated reports (phase 3
// increment 3.13; docs/agents/workspaces.md, the owner enable map in
// docs/agents/plugins.md). Light: imports nothing.
//
// Off by default. The owner's plist keeps it on through REPORTS_DIR (an alias
// that counts once set, as config.js's reportsConfig did since phase 0
// increment 0.12); SCRIPTORIUM_ or REPORT_VIEWER_REPORTS_WATCH=0 stays the kill
// switch, and =1 or settings.json's integrations.reportWatch.enabled also ask
// for it. The guard is reportsConfig's other half: no reports root, nothing to
// watch, whoever asked.
export default {
  id: "report-watcher",
  title: "Report auto-open",
  // fs.watch recursive: macOS and Linux (Node 20+).
  platforms: ["darwin", "linux"],
  order: 120,
  defaultEnabled: false,
  settingsKey: "integrations.reportWatch.enabled",
  enableAliases: [{ env: "REPORTS_DIR", when: "set" }],
  guard: (ctx) =>
    ctx.config.value("paths.reportsDir")
      ? { ok: true }
      : { ok: false, reason: "no reports root (REPORTS_DIR)" },
  // The watch starts at the late boot phase, once restored workspaces exist.
  boot: "late",
  client: { entry: "client/index.js" },
  probes: { unit: ["report-watcher"] },
  // plugins-off's on-leg: a root that need not exist (the watcher only starts
  // on an existing root, and a fresh state dir has no workspace opting in).
  probe: { env: { REPORTS_DIR: "/nonexistent/rv-probe-reports" } },
};
