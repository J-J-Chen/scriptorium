// plugins/report-watcher/server/index.js — the report-watcher plugin's server
// entry (phase 3 increment 3.13; server.js built the watcher inline until then).
// register(ctx) builds the watcher over the reports root (the manifest's guard
// guarantees one) and the workspaces facade: it reads the workspaces live at
// event time and opens a new report as a file item in each workspace that asked
// (autoOpenReports with a matching ticket). The watch is decided at the late
// boot phase (restored workspaces) and again after every workspace delta, never
// once the server is stopping: the workspace commands stay accepted through the
// shutdown drain, and a refresh then would re-arm the watch onStop closed.
import { createReportWatcher } from "./report-watcher.js";

export function register(ctx) {
  const log = ctx.logger;
  const watcher = createReportWatcher({
    reportsRoot: ctx.config.value("paths.reportsDir"),
    getWorkspaces: () => ctx.workspaces.list(),
    onReport: (workspaceId, absPath, title) => {
      try {
        ctx.workspaces.addFile(workspaceId, { path: absPath, title });
      } catch (error) {
        log.warn("report auto-open addItem failed:", error.message);
      }
    },
    log,
  });
  let stopped = false;
  const refresh = () => {
    if (!stopped && !ctx.isShuttingDown()) watcher.refresh();
  };
  ctx.lifecycle.on("late", refresh);
  ctx.workspaces.onChange(refresh);
  ctx.lifecycle.onStop(() => {
    stopped = true;
    watcher.stop();
  });
}
