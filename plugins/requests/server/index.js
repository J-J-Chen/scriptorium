// @ts-check
// plugins/requests/server/index.js — the requests plugin's server half (phase 3
// increment 3.17): setupRequests (./requests.js) on the plugin's router, its
// change stream tracked by the host and published on the events socket's
// `requests` topic (5.19), the peek terminal's WebSocket through
// ctx.upgrades, the shutdown quiesce as an onStop, and (5.15) the run logs'
// storage provider `requests.runLogs` through ctx.retention. The Restart
// button's POST /api/server/restart is core's (server.js), whatever this
// plugin's state.
import path from "node:path";
import { WebSocketServer } from "ws";
import { setupRequests } from "./requests.js";

export function register(ctx) {
  // What core seeds (server.js, createPluginHost's core.services): this boot's
  // id as /api/config serves it (the boot reconcile's self-probe compares the
  // two), the checkout whose main the runs merge into, the state dir that
  // holds the token header file, and the port the server listens on.
  const bootId = ctx.services.get("core.bootId");
  const rootDir = ctx.services.get("core.repoRoot");
  const stateDir = ctx.services.get("core.stateDir");
  const port = ctx.services.get("core.port");
  if (typeof bootId !== "string" || !bootId || !rootDir || !stateDir || !Number.isFinite(port)) {
    throw new Error("core.bootId, core.repoRoot, core.stateDir and core.port are not provided");
  }
  // The loader's typed value of a schema row (ctx.config.value is readRow).
  const readRow = (key) => ctx.config.value(key);
  const testSeam = readRow("requests.testSeam");
  const api = setupRequests({
    app: ctx.router,
    rootDir,
    stateDir,
    claudeBin: ctx.caps.tool("claude")?.path ?? "",
    isPrimary: ctx.isPrimary,
    livePort: 3777,
    currentPort: port,
    bootId,
    // Request-run worktrees: `<checkout dir name>-worktrees` beside the
    // checkout (scripts/wt.sh's derivation) unless the row names a dir.
    worktreesRoot: readRow("paths.worktreesRoot") ||
      path.join(path.dirname(rootDir), `${path.basename(rootDir)}-worktrees`),
    worktreesRootSet: Boolean(readRow("paths.worktreesRoot")),
    reapIntervalMs: readRow("requests.reapIntervalMs"),
    reapIdleMs: readRow("requests.reapIdleMs"),
    // The reaper is ctx.timers.every("reap"): "requests.reap" in
    // /api/diagnostics, cancelled when the plugin stops or fails (5.26).
    timers: ctx.timers,
    maxRuns: readRow("requests.maxRuns"),
    maxMergeRetries: readRow("requests.maxMergeRetries"),
    autocompactPct: String(readRow("requests.autocompactPct") ?? (readRow("tools.claudeAutocompactPctOverride") || 80)),
    trackStream: (req, res) => ctx.streams.sse(req, res, { headers: false }),
    // The events socket's `requests` topic (5.19): ctx.events.publish.
    events: ctx.events,
    // 5.15: the run log's cap and the days its logs outlive a finished
    // request (both 0, off, on an install from before 5.13).
    runLogMaxBytes: readRow("requests.runLogMaxBytes"),
    runLogDays: readRow("requests.runLogDays"),
  });
  // Retention (5.15): the expired run logs, as requests.runLogs (null, and
  // nothing registered, without a retention core).
  ctx.retention?.register({ name: "runLogs", label: "Request run logs", ...api.retentionProvider });
  // Probe seams (REQUESTS_TEST): the boot id the reconcile counts as itself,
  // and the run-log limits setupRequests received (probe-retention-providers).
  if (testSeam) ctx.router.get("/api/requests/_test/boot-id", (_req, res) => res.json({ bootId: api.bootId }));
  if (testSeam) ctx.router.get("/api/requests/_test/run-log-limits", (_req, res) => res.json(api.runLogLimits));

  const streamWss = new WebSocketServer({ noServer: true });
  streamWss.on("connection", (ws, _request, requestId) => api.handleStreamConnection(ws, requestId));
  ctx.upgrades.register((pathname) => api.matchStreamPath(pathname), streamWss);

  // Shutdown: no new root-checkout git step starts, and the promise settles
  // with the ones running (the merge queue's `git merge --no-ff` on main). It
  // joins the exit's Promise.allSettled, bounded by the shutdown cap.
  ctx.lifecycle.onStop(() => api.quiesce());
}
