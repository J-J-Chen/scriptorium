// plugins/requests/server/requests.js — feature/bug request console (the
// requests plugin's server half since phase 3 increment 3.17; register() in
// ./index.js wires it, docs/agents/workspaces.md).
//
// A self-service queue: the user files a feature/bug request from the UI, an
// autonomous `claude` agent implements it in a disposable git worktree off the
// CURRENT `main`, the change is gated and merged through a serialized merge
// queue, and it becomes live on the main app. Frontend changes are live
// immediately (static files are no-store); server-side changes flag the request
// `needs-restart` so the user can restart the live server from the UI.
//
// Followups are always-forward: a followup on a merged request starts a fresh
// run off current `main` (which already contains the prior work), re-deriving
// context from the request thread + recorded run summaries. We never roll back.
//
// State lives under STATE_DIR/requests/<id>.json (one file per request) and
// per-run agent logs under STATE_DIR/request-runs/<runId>.log (5.15: plus
// <runId>.log.1 once the log reached runLogMaxBytes; 4.12: a running run
// writes it through one write stream, ./run-log.js). A request in a terminal
// status can be deleted (DELETE /api/requests/:id), and retention's
// requests.runLogs provider deletes such a request's run logs runLogDays
// after its last update (retentionProvider below; register() in ./index.js).

import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  API_TOKEN_HEADER_FILE, HttpError, childEnv, createLogger, jsonOnly, readTokenHeaderFile, sendError, swallow, sweepStrayProcesses,
  writeAtomicJson,
} from "../../../plugin-sdk.js";
import { createRunLogWriter } from "./run-log.js";

// The notify() stub's lines; setupRequests' own `log` option stays its seam.
const requestsLog = createLogger("requests");

const RUN_TIMEOUT_MS = 25 * 60 * 1000; // hard cap per agent run
const MAX_THREAD_CHARS = 24000; // cap on thread transcript fed to the agent
// The knobs below are setupRequests options: register() (./index.js) passes
// the loader's typed values (ctx.config); these defaults are their schema rows'
// (config/schema.js), for a caller that passes none (the probes).
// Cap concurrent agent runs so filing a burst of requests doesn't spawn too many
// heavyweight claude agents + boot-health servers at once. Merges are serialized
// regardless (one merge queue), so this only parallelizes the implement phase.
// Override with SCRIPTORIUM_MAX_RUNS (unset or 0: 7).
const DEFAULT_MAX_RUNS = 7;
// A failed merge (a conflict that couldn't auto-resolve, or a transient git
// error) is usually recoverable: a fresh always-forward followup run rebuilt on
// the current integration head sidesteps it. Auto-retry up to this many times
// before surfacing the request as failed, so a genuinely un-mergeable change
// still stops instead of looping forever. SCRIPTORIUM_MAX_MERGE_RETRIES; 0 means
// no retries.
const DEFAULT_MAX_MERGE_RETRIES = 2;
// Periodic backstop for reconcileInterruptedRunsOnBoot. That boot sweep has a
// cross-instance safety gate: if ANOTHER instance answers on the live port at
// boot (any answer but our own bootId) it touches nothing, and it skips work
// this process already owns. A run it leaves behind that way would otherwise
// stay "running" and its request stuck "implementing" forever, and the FE
// offers no Retry there (gated to "failed"). This interval closes the hole.
// (Until the bootId fence, the live server answered its OWN boot probe — the
// probe fires after server.js has already called listen — so EVERY live
// restart skipped the boot sweep and this reaper, ~28 min later, was the only
// recovery.) Override with SCRIPTORIUM_REQUESTS_REAP_MS (0 disables).
const DEFAULT_REAP_INTERVAL_MS = 3 * 60 * 1000;
// Idle grace before a "running" record absent from activeRuns is deemed dead:
// past RUN_TIMEOUT_MS a live agent would already have been killed, so its log
// going silent that long means the process that owned it is gone. Guards the
// brief window where a just-scheduled run is "running" before activeRuns is set.
// SCRIPTORIUM_REQUESTS_REAP_IDLE_MS; its row's default (1500000) is RUN_TIMEOUT_MS.
const DEFAULT_REAP_IDLE_MS = RUN_TIMEOUT_MS;
// Request agents run headless (`claude -p`) and can fill the context window on a
// long implementation. Auto-compact (summarize-and-continue) is what lets an
// interactive session keep going past that point; we want the same for these
// agents so a big request doesn't die at the limit. The trigger threshold is set
// per-process via CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (a percentage of the context
// window). It MUST be a real process env var — it's ignored in settings.json's
// `env` block — which is exactly what we hand to spawn() below, so setting it
// here guarantees auto-compact for the spawned agent without touching the
// operator's own interactive sessions. Override with SCRIPTORIUM_AUTOCOMPACT_PCT
// (0 included), else the inherited CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, else 80.
const DEFAULT_AUTOCOMPACT_PCT = "80";

// Ask the OS for a free TCP port (avoids boot-health gate collisions under
// concurrency, which the old random-port scheme could hit).
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// pkill -f accepts an extended regular expression, not a literal argv fragment.
// Escape the unique state path before using it as the teardown scope.
function escapeProcessMatch(value) {
  return String(value).replace(/[\\.^$|?*+()[\]{}]/g, "\\$&");
}
const REQUEST_STATUSES = new Set([
  "queued",
  "follow-up",
  "implementing",
  "merging",
  "clarifying",
  "merged",
  "followed-up",
  "needs-restart",
  "failed",
  "complete",
]);
// The statuses no run or merge follows on its own (5.15): only a request in
// one can be deleted, and only its run logs expire. Every other status
// (queued, follow-up, implementing, merging, clarifying, needs-restart) still
// has work, an answer or a restart pending.
export const TERMINAL_REQUEST_STATUSES = Object.freeze(["merged", "followed-up", "failed", "complete"]);
const TERMINAL_STATUSES = new Set(TERMINAL_REQUEST_STATUSES);
// The ids this module mints (`req_<base36>_<hex>`, `run_<base36>_<hex>`), or
// any plain name: never a path. A route or record naming anything else names
// no file.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DAY_MS = 86_400_000;

// The agent prompt's "never drive" rule (phase 1 increment 1.3): the primary
// names its own port; any other instance names the primary's (`livePort`, the
// literal 3777) and its own, so a dev server never calls itself the primary.
// Pure: probe-requests-clean-main pins both arms.
export function requestAgentServerRule({ isPrimary, livePort, currentPort }) {
  return isPrimary === true
    ? `NEVER start or drive the primary server on port ${currentPort}`
    : `NEVER start or drive the primary server (port ${livePort}) or this server on port ${currentPort}`;
}

export function setupRequests(options) {
  const {
    app,
    rootDir, // the MAIN repo working tree (holds `main`)
    stateDir,
    claudeBin = "claude",
    // Is this the primary instance (ctx.isPrimary, config.js
    // IS_PRIMARY_INSTANCE)? Only the primary clears pending restarts and,
    // unscoped, reconciles, sweeps or reaps the shared request state
    // (mayTouchSharedRuns below). Defaults to false: an unwired caller fails
    // closed. The Restart button's route is core's (server.js, 3.17).
    isPrimary = false,
    // The primary's port, which a non-primary's agent prompt names
    // (requestAgentServerRule): the literal 3777 in register() (./index.js).
    livePort = 3777,
    // This server's own port: the agent prompt names it, and the boot
    // reconcile probes it for its own bootId.
    currentPort = livePort,
    // Where per-request worktrees live. Configurable so a dev/test instance can
    // use a directory fully separate from the live server's (they share one git
    // repo, so an unscoped cleanup must never reach across instances).
    // register() passes WORKTREES_ROOT's row, else this default.
    worktreesRoot = path.join(path.dirname(rootDir), `${path.basename(rootDir)}-worktrees`),
    // Is this instance scoped to its own worktrees by WORKTREES_ROOT (a dev boot
    // or probe)? Then it may reconcile, sweep and reap unscoped
    // (mayTouchSharedRuns below). Injected so a probe can scope one instance.
    worktreesRootSet = false,
    // Orphan-run reaper cadence + idle grace (see the constants above). Injected
    // so a probe can drive it deterministically without waiting minutes.
    reapIntervalMs = DEFAULT_REAP_INTERVAL_MS,
    reapIdleMs = DEFAULT_REAP_IDLE_MS,
    // The plugin's ctx.timers (5.26; register() passes it): the reaper is its
    // every("reap") timer, "requests.reap" in /api/diagnostics, cancelled when
    // the plugin stops or fails. Without it (the probes), an unref'd global
    // setInterval. The boot-health poll and the change stream's heartbeat stay
    // on the globals: one per gate run, one per connection.
    timers = null,
    // The run knobs (the constants above).
    maxRuns = DEFAULT_MAX_RUNS,
    maxMergeRetries = DEFAULT_MAX_MERGE_RETRIES,
    autocompactPct = DEFAULT_AUTOCOMPACT_PCT,
    // Hands each change stream (GET /api/requests/events) to the plugin host
    // (ctx.streams.sse, headers: false): its stream count and the shutdown end
    // loop, after which each tab's EventSource reconnects natively (retry:).
    trackStream = () => {},
    // ctx.events (5.19): each change also goes to the events socket's
    // `requests` topic, whose payload is the SSE `change` event's data.
    events = null,
    // This process's boot identity (server.js's BOOT_ID, served on /api/config).
    // The boot reconcile counts a live-port answer as its own only when the
    // served bootId equals it, so it must never be absent: an old server with
    // no bootId would then match "itself" (undefined === undefined) and have
    // its in-flight runs reconciled — and SIGKILLed — by us. Defaults to a
    // fresh id, which matches no other process.
    bootId,
    // Test seam: how long the boot reconcile waits on its live-port probe.
    bootProbeTimeoutMs = 1500,
    // 5.15 (config/schema.js requests.runLogMaxBytes, requests.runLogDays;
    // register() passes the loader's values, 0 on an install from before 5.13):
    // the run log's cap (0: none) and the days after a terminal request's last
    // update its run logs expire (0: never). The schema defaults are 8 MiB and
    // 30; these defaults are off, for a caller that passes none (the probes).
    runLogMaxBytes = 0,
    runLogDays = 0,
    log = console,
  } = options;
  const ownBootId = typeof bootId === "string" && bootId ? bootId : randomUUID();
  const MAX_CONCURRENT_RUNS = maxRuns;
  const MAX_MERGE_RETRIES = maxMergeRetries;
  const AUTOCOMPACT_PCT = String(autocompactPct);

  const REQUESTS_DIR = path.join(stateDir, "requests");
  const RUNLOGS_DIR = path.join(stateDir, "request-runs");
  fsSync.mkdirSync(REQUESTS_DIR, { recursive: true });
  fsSync.mkdirSync(RUNLOGS_DIR, { recursive: true });

  // In-memory run handles: runId -> { proc, clients:Set<ws>, buffer, requestId, closed }
  const activeRuns = new Map();
  // Latest run id per request, for the peek stream.
  const latestRunByRequest = new Map();
  // Serialize merges so `main` only ever moves forward, conflict-free.
  let mergeChain = Promise.resolve();
  // Root-checkout git children in flight, and the shutdown quiesce that parks
  // new ones (see quiesce() in the returned API).
  const rootGitInFlight = new Set();
  let quiescing = false;

  // ---- store helpers -------------------------------------------------------

  function requestFile(id) {
    return path.join(REQUESTS_DIR, `${id}.json`);
  }

  async function listRequests() {
    let names = [];
    try {
      names = await fs.readdir(REQUESTS_DIR);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const req = JSON.parse(await fs.readFile(path.join(REQUESTS_DIR, name), "utf8"));
        if (req && req.id) out.push(req);
      } catch (error) {
        // skip corrupt/unreadable; ENOENT = concurrently removed, stay silent
        if (error.code !== "ENOENT") log.warn("Unable to read request file %s:", name, error.message);
      }
    }
    out.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return out;
  }

  async function loadRequest(id) {
    // A route's :id is the client's: one that is not a request id (`..%2Fx`)
    // never names a path outside REQUESTS_DIR, it is just not found.
    if (!SAFE_ID.test(String(id))) return null;
    try {
      return JSON.parse(await fs.readFile(requestFile(id), "utf8"));
    } catch (error) {
      // A torn request file is otherwise indistinguishable from "no such request".
      if (error.code !== "ENOENT") log.warn("Unable to read request %s:", id, error.message);
      return null;
    }
  }

  // The ids DELETE removed in this process (5.15). A handler that read a
  // record before an await (the /message, /complete and /retry routes, a boot
  // sweep) can resume after the synchronous DELETE ran; saveRequest then
  // writes nothing and answers null, so a deleted request never comes back
  // and the caller starts no run. Ids are never reused; the oldest are
  // forgotten past 1000 (a handler's await lasts milliseconds).
  const deletedRequestIds = new Set();
  function rememberDeleted(id) {
    deletedRequestIds.add(id);
    if (deletedRequestIds.size > 1000) deletedRequestIds.delete(deletedRequestIds.values().next().value);
  }

  // The record written (temp+rename), or null when DELETE removed it meanwhile.
  async function saveRequest(req) {
    if (deletedRequestIds.has(req.id)) {
      requestsLog.info(`[requests] not saving ${req.id}: deleted`);
      return null;
    }
    req.updatedAt = new Date().toISOString();
    // Atomic temp+rename (throws on failure). Files are KBs; the sync write is
    // fine. Gains a trailing newline vs the old in-place write — JSON-neutral.
    writeAtomicJson(requestFile(req.id), req);
    return req;
  }

  function summarizeRequest(req) {
    return {
      id: req.id,
      title: req.title,
      kind: req.kind,
      status: req.status,
      // The original request description (first thread entry) so the requests
      // page can search body text, not just titles. Bounded so the list payload
      // stays small even for long descriptions.
      body: (req.thread?.[0]?.text || "").slice(0, 4000),
      needsRestart: Boolean(req.needsRestart),
      createdAt: req.createdAt,
      updatedAt: req.updatedAt,
      threadCount: Array.isArray(req.thread) ? req.thread.length : 0,
      runCount: Array.isArray(req.runs) ? req.runs.length : 0,
      lastRunStatus: req.runs?.[req.runs.length - 1]?.status || null,
    };
  }

  function addThread(req, role, text, meta) {
    if (!Array.isArray(req.thread)) req.thread = [];
    req.thread.push({
      id: randomUUID(),
      role,
      text: String(text || ""),
      at: new Date().toISOString(),
      ...(meta ? { meta } : {}),
    });
  }

  function setStatus(req, status) {
    if (REQUEST_STATUSES.has(status)) req.status = status;
  }

  // The "shipped" state for a request that just merged. A first merge is
  // "merged" ("Shipped"); a request that has merged before and is shipping
  // again is a re-shipped followup, so it reads "followed-up" ("Followed up")
  // instead of reverting to "Shipped". Callers must have already flipped the
  // current run's status to "merged" so it's counted.
  function shippedStatusFor(req) {
    const mergedRuns = (req.runs || []).filter((r) => r.status === "merged").length;
    return mergedRuns > 1 ? "followed-up" : "merged";
  }

  // ---- small process helpers ----------------------------------------------

  function git(args, cwd, { trim = true } = {}) {
    const inRoot = cwd === rootDir;
    // Shutting down: a root-checkout step started now would be killed with
    // the process group. It never settles; boot's reconcile resumes the run.
    if (inRoot && quiescing) return new Promise(() => {});
    const child = new Promise((resolve, reject) => {
      execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          const output = String(stdout);
          resolve(trim ? output.trim() : output);
        }
      });
    });
    if (inRoot) {
      rootGitInFlight.add(child);
      const settled = () => rootGitInFlight.delete(child);
      child.then(settled, settled);
    }
    return child;
  }

  // The branch the live repo integrates into. `main` on the live server; on the
  // isolated dev server it's whatever the worktree has checked out (e.g.
  // `wt/requests`), so dev runs merge into themselves and never touch `main`.
  let integrationBranchCache = null;
  async function integrationBranch() {
    if (!integrationBranchCache) {
      integrationBranchCache = await git(["rev-parse", "--abbrev-ref", "HEAD"], rootDir);
    }
    return integrationBranchCache;
  }

  async function gitMainHead() {
    return git(["rev-parse", await integrationBranch()], rootDir);
  }

  // The root checkout is the integration checkout (main on the live server),
  // never an agent's scratch space. `git diff` alone misses untracked source
  // files, which is how a successful request merge could leave main visibly
  // polluted. Use porcelain + NUL delimiters so an ordinary status marker's
  // leading space and paths containing whitespace survive intact.
  async function integrationCheckoutChanges() {
    const raw = await git(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      rootDir,
      { trim: false },
    );
    const entries = [];
    const records = raw.split("\0");
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) continue;
      const status = record.slice(0, 2);
      const file = record.slice(3);
      if (!file) continue;
      entries.push({ file, status, untracked: status === "??" });
      // In -z porcelain, a rename/copy has a second, source-path record.
      if (status.includes("R") || status.includes("C")) index += 1;
    }
    return entries;
  }

  function integrationCheckoutBlockedDetail(entries, branch) {
    const tracked = entries.filter((entry) => !entry.untracked).map((entry) => entry.file);
    const untracked = entries.filter((entry) => entry.untracked).map((entry) => entry.file);
    const parts = [
      `Request blocked: the ${branch} integration checkout is not clean. ` +
        "Feature work must stay in its own worktree; main is merge-only.",
    ];
    if (tracked.length) parts.push(`Modified/staged: ${tracked.join(", ")}.`);
    if (untracked.length) parts.push(`Untracked: ${untracked.join(", ")}.`);
    parts.push(`Commit, stash (use \`git stash -u\` when appropriate), or move that work in ${rootDir}, then click Retry.`);
    return parts.join(" ");
  }

  async function integrationCheckoutPreflight() {
    let branch;
    try {
      branch = await integrationBranch();
      const entries = await integrationCheckoutChanges();
      if (!entries.length) return { ok: true, entries: [] };
      return {
        ok: false,
        entries,
        detail: integrationCheckoutBlockedDetail(entries, branch),
      };
    } catch (error) {
      // This is a safety gate, so a failed inspection must not silently send an
      // agent into a checkout whose integration state we could not establish.
      return {
        ok: false,
        entries: [],
        detail: `Request blocked: could not verify the integration checkout${branch ? ` (${branch})` : ""}: ${error.message}`,
      };
    }
  }

  function symlinkShared(worktreePath) {
    for (const name of ["node_modules", ".env.local"]) {
      const src = path.join(rootDir, name);
      const dest = path.join(worktreePath, name);
      try {
        if (fsSync.existsSync(src) && !fsSync.existsSync(dest)) {
          fsSync.symlinkSync(src, dest);
        }
      } catch {
        // best effort
      }
    }
  }

  // ---- run log streaming (peek) -------------------------------------------

  function logFileFor(runId) {
    return path.join(RUNLOGS_DIR, `${runId}.log`);
  }

  // The run log's cap (5.15, runLogMaxBytes; 0: none): before an append that
  // would take <runId>.log past it, the log moves to <runId>.log.1 (replacing
  // an older .1) and the append starts a fresh one, so a run keeps at most
  // twice the cap (a single chunk over the cap is written whole). Every reader
  // joins the two: the peek's replay (readRunLog) reads .1 then .log in one
  // synchronous step, the reaper's idle clock takes the newer mtime, and a
  // delete or retention removes both. The live peek is unaffected: its chunks
  // go from memory, never from the file.
  //
  // 4.12: a running run's chunks go through one write stream (flags "a",
  // ./run-log.js): open() at the run's start, close() at its end (executeRun's
  // finally: every end path, cancel and a crash too; a reaped run's too) and
  // closeAll() in quiesce(). The file trails by the writes in flight;
  // readRunLog adds the chunks not yet on disk, so a replay misses none.
  const runLog = createRunLogWriter({ fileFor: logFileFor, maxBytes: runLogMaxBytes, onError: noteRunLogFailure });

  // A run's whole log as the peek replays it: the rotated part, then the
  // current one ("" when neither exists).
  function readRunLog(runId) {
    return runLog.read(runId);
  }

  // A run-log write that fails (a full disk, a removed run-logs dir) is
  // counted on every chunk but logged at warn once per run, the rest at debug:
  // the peek loses those lines, the run itself goes on. Bounded to the latest
  // runs. A failed rotation is not counted (the append grows the log).
  const runLogWriteFailures = new Map();

  function noteRunLogFailure(error, { runId, op }) {
    if (op === "rotate") {
      swallow("requests", error, { context: `run ${runId} log rotate` });
      return;
    }
    const failures = (runLogWriteFailures.get(runId) ?? 0) + 1;
    runLogWriteFailures.set(runId, failures);
    if (runLogWriteFailures.size > 100) runLogWriteFailures.delete(runLogWriteFailures.keys().next().value);
    swallow("requests", error, { level: failures === 1 ? "warn" : "debug", context: `run ${runId} log ${op}` });
  }

  function appendRunLog(run, chunk) {
    const handle = activeRuns.get(run.runId);
    runLog.append(run.runId, chunk);
    if (handle) {
      handle.buffer += chunk;
      if (handle.buffer.length > 4 * 1024 * 1024) {
        handle.buffer = handle.buffer.slice(-2 * 1024 * 1024);
      }
      for (const ws of handle.clients) {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "data", data: chunk }));
          } catch {
            /* the peek socket closed mid-send; its close handler drops it */
          }
        }
      }
    }
  }

  function handleStreamConnection(ws, requestId) {
    let runId = latestRunByRequest.get(requestId);
    if (!runId) {
      // No in-memory run (e.g. the server restarted). Fall back to the most
      // recent run recorded on disk so the peek shows the historical log
      // instead of "no agent working".
      try {
        const req = JSON.parse(fsSync.readFileSync(requestFile(requestId), "utf8"));
        const lastRun = req.runs?.[req.runs.length - 1];
        if (lastRun?.runId) runId = lastRun.runId;
      } catch {
        /* no readable request file: the peek says "no agent run yet" */
      }
    }
    if (!runId) {
      try {
        ws.send(JSON.stringify({ type: "data", data: "\x1b[2m(no agent run yet)\x1b[0m\r\n" }));
      } catch {
        /* the peek socket already closed */
      }
      ws.close();
      return;
    }
    // Replay the existing log, its rotated part (5.15) first.
    const existing = readRunLog(runId);
    if (existing) {
      try {
        ws.send(JSON.stringify({ type: "data", data: existing }));
      } catch {
        /* the peek socket already closed */
      }
    }
    const handle = activeRuns.get(runId);
    if (!handle) {
      // Run already finished; nothing live to stream.
      try {
        ws.send(JSON.stringify({ type: "data", data: "\r\n\x1b[2m(run finished)\x1b[0m\r\n" }));
      } catch {
        /* the peek socket already closed */
      }
      ws.close();
      return;
    }
    handle.clients.add(ws);
    ws.on("close", () => handle.clients.delete(ws));
  }

  // ---- stream-json formatting ---------------------------------------------

  function shortJson(value, max = 200) {
    let s;
    try {
      s = typeof value === "string" ? value : JSON.stringify(value);
    } catch {
      s = String(value);
    }
    s = s.replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max) + "…" : s;
  }

  // Translate one stream-json event to human-readable terminal text; returns
  // { text, sessionId?, result?, isError? } extras for the orchestrator.
  function formatEvent(evt) {
    const out = { text: "" };
    if (!evt || typeof evt !== "object") return out;
    if (evt.type === "system" && evt.subtype === "init") {
      out.sessionId = evt.session_id;
      out.text = `\x1b[2m— agent session ${String(evt.session_id || "").slice(0, 8)} —\x1b[0m\r\n`;
      return out;
    }
    if (evt.type === "assistant" && evt.message?.content) {
      const lines = [];
      for (const block of evt.message.content) {
        if (block.type === "text" && block.text?.trim()) {
          lines.push(block.text.trim().replace(/\n/g, "\r\n"));
        } else if (block.type === "tool_use") {
          const input = block.input || {};
          const hint =
            input.file_path || input.path || input.command || input.pattern || "";
          lines.push(`\x1b[36m→ ${block.name}\x1b[0m ${shortJson(hint || input, 160)}`);
        }
      }
      out.text = lines.length ? lines.join("\r\n") + "\r\n" : "";
      return out;
    }
    if (evt.type === "user" && evt.message?.content) {
      // tool results — keep terse to avoid flooding the peek view
      for (const block of evt.message.content) {
        if (block.type === "tool_result") {
          const content = Array.isArray(block.content)
            ? block.content.map((c) => c.text || "").join(" ")
            : block.content;
          out.text = `\x1b[2m  ↳ ${shortJson(content, 120)}\x1b[0m\r\n`;
        }
      }
      return out;
    }
    if (evt.type === "result") {
      out.result = evt.result;
      out.isError = Boolean(evt.is_error);
      out.sessionId = evt.session_id;
      const cost = evt.total_cost_usd ? ` · $${Number(evt.total_cost_usd).toFixed(3)}` : "";
      out.text = `\x1b[2m— run ${evt.subtype || "ended"}${cost} —\x1b[0m\r\n`;
      return out;
    }
    return out;
  }

  // Parse the agent's final-message JSON contract out of result text.
  function parseContract(resultText) {
    if (typeof resultText !== "string") return null;
    const matches = [...resultText.matchAll(/```json\s*([\s\S]*?)```/gi)];
    const raw = matches.length ? matches[matches.length - 1][1] : null;
    const candidate = raw || resultText;
    try {
      const obj = JSON.parse(candidate.trim());
      if (obj && typeof obj === "object" && typeof obj.status === "string") return obj;
    } catch {
      // try to find a bare {...} with a status field
      const m = candidate.match(/\{[\s\S]*"status"[\s\S]*\}/);
      if (m) {
        try {
          return JSON.parse(m[0]);
        } catch {
          /* not JSON after all: no contract (null below) */
        }
      }
    }
    return null;
  }

  // ---- prompt construction -------------------------------------------------

  function threadTranscript(req) {
    const lines = [];
    for (const entry of req.thread || []) {
      const who = entry.role === "user" ? "USER" : entry.role === "agent" ? "AGENT" : "SYSTEM";
      lines.push(`[${who}] ${entry.text}`);
    }
    let text = lines.join("\n\n");
    if (text.length > MAX_THREAD_CHARS) text = "…\n" + text.slice(-MAX_THREAD_CHARS);
    return text;
  }

  function priorRunsContext(req) {
    const merged = (req.runs || []).filter((r) => r.status === "merged");
    if (!merged.length) return "";
    const lines = merged.map((r, i) => {
      const files = (r.filesTouched || []).join(", ");
      return `- Run ${i + 1}: ${r.summary || "(no summary)"}${files ? ` [files: ${files}]` : ""}${
        r.commits?.length ? ` [commits: ${r.commits.map((c) => c.slice(0, 8)).join(", ")}]` : ""
      }`;
    });
    return [
      "# This is a FOLLOWUP on an already-shipped request",
      "Your earlier work is ALREADY MERGED into `main` and is present in this",
      "worktree (freshly branched from current `main`). Previous runs:",
      lines.join("\n"),
      "Continue forward from the current code. Do not redo or revert prior work",
      "unless this followup explicitly asks for it.",
    ].join("\n");
  }

  function buildPrompt(req, { followup }) {
    const blocks = [
      "You are an autonomous senior engineer working in an isolated git worktree",
      "of the `scriptorium` project. Implement the user's request end-to-end and",
      "commit it on the current branch.",
      "",
      "# Project rules",
      "Read CLAUDE.md in the repo root for architecture and HARD RULES, and obey",
      `them. In particular: ${requestAgentServerRule({ isPrimary, livePort, currentPort })}; if you`,
      "must verify at runtime, use `scripts/dev.sh` on a throwaway port and kill it",
      "before finishing. Match the existing code style; keep diffs focused.",
      "",
      "# Working agreement",
      "- Work ONLY in this worktree, on the current branch. Do not run `git",
      "  worktree`, `git branch`, `git merge`, `git push`, `git checkout <branch>`,",
      "  and do not touch `main`. The root integration checkout must remain clean;",
      "  the server handles merging only after that clean-state gate passes.",
      "- Make focused changes that fully satisfy the request.",
      "- Verify your change (`node --check` on edited JS, or a brief dev-server boot",
      "  you kill). Never leave a process running.",
      "- COMMIT the moment the change is complete and your verification passes —",
      "  BEFORE any optional extra review. Commit everything on this branch with a",
      "  clear message ending in the Co-Authored-By trailer per CLAUDE.md. Your",
      "  committed work is what ships; anything left uncommitted is discarded.",
      "- You have a HARD ~25-minute wall-clock budget and are SIGKILLed if you",
      "  exceed it. Do NOT launch background Workflows/sub-tasks and then block",
      "  waiting on them (e.g. TaskOutput), and do not run long polling waits — a",
      "  blocked wait will burn the whole budget and lose your work. Commit first;",
      "  if you want a self-review, do it inline and briefly, after committing.",
      "",
      "# Output contract",
      "Your FINAL message must be exactly one fenced ```json block:",
      '{ "status": "completed" | "needs_clarification" | "failed",',
      '  "summary": "<1-3 sentences on what you did or why blocked>",',
      '  "questions": ["..."],          // only when needs_clarification',
      '  "filesTouched": ["relative/path", ...] }',
      "If you need a user decision to proceed safely, set status",
      '"needs_clarification", DO NOT commit, and list specific questions.',
      "",
      `# Request (${req.kind})`,
      req.title,
      "",
      req.thread?.[0]?.text || "",
    ];
    const prior = followup ? priorRunsContext(req) : "";
    if (prior) {
      blocks.push("", prior);
    }
    blocks.push("", "# Conversation so far", threadTranscript(req));
    return blocks.join("\n");
  }

  // ---- agent run -----------------------------------------------------------

  function newRunId() {
    return `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  }

  async function createWorktree(req, runNumber) {
    const base = await gitMainHead();
    const branch = `req/${req.id}/${runNumber}`;
    const worktreePath = path.join(worktreesRoot, `req-${req.id}-${runNumber}`);
    fsSync.mkdirSync(worktreesRoot, { recursive: true });
    // Clean any stale worktree at that path.
    try {
      await git(["worktree", "remove", "--force", worktreePath], rootDir);
    } catch {
      /* no stale worktree there */
    }
    try {
      await git(["branch", "-D", branch], rootDir);
    } catch {
      /* no stale branch; a real problem fails the `worktree add` below */
    }
    await git(["worktree", "add", "-b", branch, worktreePath, base], rootDir);
    symlinkShared(worktreePath);
    return { base, branch, worktreePath };
  }

  async function removeWorktree(branch, worktreePath) {
    try {
      await git(["worktree", "remove", "--force", worktreePath], rootDir);
    } catch (error) {
      swallow("requests", error, { context: `remove worktree ${worktreePath}` });
    }
    try {
      await git(["branch", "-D", branch], rootDir);
    } catch (error) {
      swallow("requests", error, { context: `delete branch ${branch}` });
    }
  }

  // Spawn the agent; resolve with { contract, resultText, sessionId, code }.
  function runAgent({ run, worktreePath, prompt, resumeSessionId }) {
    return new Promise((resolve) => {
      // config.js resolved no claude binary (""): fail the run like a spawn error.
      if (!claudeBin) {
        appendRunLog(run, "\r\n\x1b[31m— failed to start agent: claude not installed —\x1b[0m\r\n");
        resolve({ contract: null, resultText: "", sessionId: resumeSessionId || null, code: -1, spawnError: true });
        return;
      }
      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--dangerously-skip-permissions",
      ];
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      const proc = spawn(claudeBin, args, {
        cwd: worktreePath,
        // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: keep auto-compact on for this headless
        // run so a long implementation compacts instead of hitting the context
        // wall. Scoped to the spawned agent only.
        // The schema-derived child env (config/child-env.js, purpose agent-run):
        // the agent never inherits a credential, an app knob, PORT or any
        // REPORT_VIEWER_*/SCRIPTORIUM_* name.
        env: childEnv({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: AUTOCOMPACT_PCT }, { purpose: "agent-run" }),
        stdio: ["pipe", "pipe", "pipe"],
      });
      const handle = activeRuns.get(run.runId);
      if (handle) handle.proc = proc;

      let sessionId = resumeSessionId || null;
      let resultText = "";
      let isError = false;
      let stdoutBuf = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        appendRunLog(run, "\r\n\x1b[31m— run timed out, killing agent —\x1b[0m\r\n");
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }, RUN_TIMEOUT_MS);

      proc.stdin.write(prompt);
      proc.stdin.end();

      proc.stdout.on("data", (data) => {
        stdoutBuf += data.toString("utf8");
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let evt;
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          const f = formatEvent(evt);
          if (f.sessionId) sessionId = f.sessionId;
          if (typeof f.result === "string") resultText = f.result;
          if (f.isError) isError = true;
          if (f.text) appendRunLog(run, f.text);
        }
      });

      proc.stderr.on("data", (data) => {
        appendRunLog(run, `\x1b[31m${data.toString("utf8").replace(/\n/g, "\r\n")}\x1b[0m`);
      });

      proc.on("error", (err) => {
        clearTimeout(timer);
        appendRunLog(run, `\r\n\x1b[31m— failed to start agent: ${err.message} —\x1b[0m\r\n`);
        resolve({ contract: null, resultText: "", sessionId, code: -1, spawnError: true });
      });

      proc.on("close", (code) => {
        clearTimeout(timer);
        // The agent's background Bash jobs run in their own process groups, so
        // the agent exiting (or being SIGKILLed on timeout/cancel) only ORPHANS
        // them — the 2026-07-06 incident left four `yes` burning full cores for
        // five days. Anything still rooted (cwd) in this run's worktree is the
        // run's residue: kill it before the pipeline moves on to gates/merge/
        // worktree removal. sweepStrayProcesses never throws.
        sweepStrayProcesses({ worktreePath }).then((strays) => {
          if (strays.length) {
            try {
              const listing = strays
                .map((s) => `${s.pid} ${s.command.slice(0, 60)}`)
                .join("; ");
              appendRunLog(
                run,
                `\r\n\x1b[33m— killed ${strays.length} stray process${strays.length === 1 ? "" : "es"} the run left behind: ${listing} —\x1b[0m\r\n`,
              );
            } catch (error) {
              swallow("requests", error, { context: "stray-process listing" });
            }
          }
          const contract = parseContract(resultText);
          resolve({ contract, resultText, sessionId, code, isError, timedOut });
        });
      });
    });
  }

  // ---- gates ---------------------------------------------------------------

  async function runGates(worktreePath, changedFiles) {
    const jsFiles = changedFiles.filter((f) => /\.(js|mjs|cjs)$/.test(f));
    for (const file of jsFiles) {
      try {
        await new Promise((resolve, reject) => {
          execFile(
            process.execPath,
            ["--check", file],
            { cwd: worktreePath },
            (err, _out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()),
          );
        });
      } catch (err) {
        return { ok: false, detail: `Syntax check failed for ${file}:\n${err.message}` };
      }
    }
    // Boot health check: start the server on an ephemeral port + temp state,
    // confirm it answers, then kill it. Catches runtime/load errors that
    // --check cannot.
    const boot = await bootHealthCheck(worktreePath);
    if (!boot.ok) return boot;
    return { ok: true };
  }

  async function bootHealthCheck(worktreePath) {
    let port;
    try {
      port = await getFreePort();
    } catch {
      port = 3950 + Math.floor(Math.random() * 49);
    }
    return new Promise((resolve) => {
      const tmpState = path.join(worktreePath, ".gate-state", randomUUID());
      try {
        fsSync.mkdirSync(tmpState, { recursive: true });
      } catch {
        /* the gate server's instance lock creates it at boot anyway */
      }
      const child = spawn(process.execPath, ["server.js"], {
        cwd: worktreePath,
        // childEnv (purpose server-boot) drops the inherited PORT, every app knob
        // and credential and every REPORT_VIEWER_*/SCRIPTORIUM_* name; the gate
        // server's own isolation keys ride as overrides.
        env: childEnv({
          PORT: String(port),
          SCRIPTORIUM_STATE_DIR: tmpState,
          SCRIPTORIUM_WORKTREES_ROOT: path.join(tmpState, "worktrees"),
          // Probe mode, never primary whatever its port (config.js instance
          // mode): no Slack, relay or upstream singleton, no leak sweep, no
          // Restart route, no credential import.
          SCRIPTORIUM_MODE: "probe",
          // API auth as the primary runs it (probe mode alone turns it off), so
          // the health fetch below goes through the report-mode middleware.
          SCRIPTORIUM_API_AUTH: "report",
          // The console on, as the tree will boot under the owner's plist
          // (the plugin host registers the requests plugin only with it, phase
          // 0 increment 0.9): the health check below refuses a tree whose
          // requests plugin is not on, so a register() that throws fails here,
          // not after the next restart (the host catches the throw and boots
          // on with the console gone, its Restart button with it).
          // Non-primary and scoped to the temp root above, as it always ran here.
          REPORT_VIEWER_REQUESTS: "1",
          // No credential blanks (2.11): the server-boot purpose strips the
          // credential rows, and probe mode's upstream guard keeps a boot-health
          // server off the live Socket Mode connection and Slack's Web API.
        }, { purpose: "server-boot" }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let settled = false;
      const cleanup = async () => {
        const childClosed = child.exitCode !== null
          ? Promise.resolve()
          : new Promise((closed) => {
              const fallback = setTimeout(closed, 1000);
              fallback.unref?.();
              child.once("close", () => {
                clearTimeout(fallback);
                closed();
              });
            });
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
        await new Promise((cleaned) => {
          execFile(
            "pkill",
            ["-9", "-f", escapeProcessMatch(tmpState)],
            () => cleaned(),
          );
        });
        await childClosed;
        await fs.rm(tmpState, { recursive: true, force: true }).catch(() => {});
      };
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        void cleanup().finally(() => resolve(result));
      };
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (out += d.toString()));
      child.on("error", (err) => done({ ok: false, detail: `Server failed to boot: ${err.message}` }));
      child.on("close", (code) => {
        if (!settled) done({ ok: false, detail: `Server exited before responding (code ${code}):\n${out.slice(-1200)}` });
      });
      // Up, and its requests plugin on: /api/config's `plugins` row (the
      // child's `[plugins] requests failed: …` line is in `out`).
      const tryPing = async () => {
        let body;
        try {
          // The child's own API token (api-token.js), so an enforcing child
          // answers too; read per ping, as the child writes it at boot.
          const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
            headers: readTokenHeaderFile(path.join(tmpState, API_TOKEN_HEADER_FILE)),
          });
          if (!res.ok) return;
          body = await res.json().catch(() => null);
        } catch {
          return; // not up yet
        }
        const row = Array.isArray(body?.plugins) ? body.plugins.find((plugin) => plugin?.id === "requests") : null;
        if (row?.state === "on") done({ ok: true });
        else done({ ok: false, detail: `The requests plugin is ${row?.state ?? "missing"} at boot:\n${out.slice(-1200)}` });
      };
      const poll = setInterval(tryPing, 400);
      const timer = setTimeout(
        () => done({ ok: false, detail: `Server did not respond within timeout:\n${out.slice(-1200)}` }),
        12000,
      );
    });
  }

  function serverSideChange(changedFiles) {
    return changedFiles.some(
      (f) =>
        !f.startsWith("public/") &&
        // A plugin's browser half is served from disk, no-store, like public/.
        !/^plugins\/[^/]+\/client\//.test(f) &&
        f !== "CLAUDE.md" &&
        !f.startsWith("docs/") &&
        /\.(js|mjs|cjs|json)$/.test(f),
    );
  }

  // Merge the branch into main through the serialized queue. Returns
  // { ok, commits, filesTouched, needsRestart, detail }.
  // Is a git rebase currently in progress in this worktree?
  async function rebaseInProgress(worktreePath) {
    for (const name of ["rebase-merge", "rebase-apply"]) {
      try {
        const p = await git(["rev-parse", "--git-path", name], worktreePath);
        const abs = path.isAbsolute(p) ? p : path.join(worktreePath, p);
        if (fsSync.existsSync(abs)) return true;
      } catch (error) {
        // git could not answer (the worktree gone or broken): read as no rebase.
        swallow("requests", error, { level: "warn", context: `rebase check ${worktreePath}` });
      }
    }
    return false;
  }

  // Rebase the feature branch onto the integration head; if it conflicts, run an
  // agent in the worktree to resolve the conflicts and continue, silently.
  async function rebaseOntoTarget(worktreePath, target, run) {
    try {
      await git(["rebase", target], worktreePath);
      return { ok: true };
    } catch {
      appendRunLog(
        run,
        `\r\n\x1b[33m— merge conflict against ${target}; resolving automatically —\x1b[0m\r\n`,
      );
      const resolved = await resolveRebaseWithAgent(worktreePath, target, run);
      if (resolved) {
        appendRunLog(run, `\x1b[32m— conflict resolved —\x1b[0m\r\n`);
        return { ok: true };
      }
      try {
        await git(["rebase", "--abort"], worktreePath);
      } catch {
        /* no rebase left to abort; the failure is reported below */
      }
      return { ok: false, detail: `Could not auto-resolve the merge conflict against ${target}.` };
    }
  }

  async function resolveRebaseWithAgent(worktreePath, target, run) {
    const prompt = [
      "You are resolving a git rebase conflict in this repository. A feature",
      `branch is being rebased onto "${target}" and has stopped on conflicts.`,
      "",
      "Do exactly this, and nothing else:",
      "1. Run `git status` to see the conflicted files.",
      "2. For each conflicted file, edit it to a correct, coherent merged result",
      "   that keeps BOTH the incoming changes from the base branch AND this",
      "   feature's intent. Remove every conflict marker.",
      "3. `git add` each resolved file, then run `git rebase --continue`.",
      "4. Repeat until the rebase completes with no conflicts remaining.",
      "",
      "Do NOT start any long-running servers. Do NOT run `git rebase --abort`.",
      "Do NOT touch `main` or other branches. When the rebase is fully complete,",
      "stop. Your final message can just say `resolved`.",
    ].join("\n");
    for (let attempt = 0; attempt < 2; attempt++) {
      await runAgent({ run, worktreePath, prompt });
      if (!(await rebaseInProgress(worktreePath))) return true;
    }
    return !(await rebaseInProgress(worktreePath));
  }

  // Requests with a merge waiting in, or running at the head of, the merge
  // queue (id -> count): DELETE's busy check (5.15).
  const mergeQueued = new Map();

  function mergeBranch(req, run, base, branch) {
    mergeQueued.set(req.id, (mergeQueued.get(req.id) || 0) + 1);
    const task = mergeChain.then(async () => {
      const worktreePath = run.worktree;
      const target = await integrationBranch();
      // A feature branch can safely be rebased in its own worktree, but never
      // merge into a root checkout with unrelated WIP. Check the ENTIRE
      // checkout (including untracked files), not just overlap with this
      // request, so main remains an honest clean integration branch.
      const checkout = await integrationCheckoutPreflight();
      if (!checkout.ok) {
        return {
          ok: false,
          blocked: true,
          files: checkout.entries.map((entry) => entry.file),
          detail: checkout.detail,
        };
      }
      // Move the branch onto current integration head so the merge is
      // always-forward. On conflict (common when several requests edit the same
      // files), let the agent resolve it automatically rather than failing.
      const rebased = await rebaseOntoTarget(worktreePath, target, run);
      if (!rebased.ok) {
        return { ok: false, detail: rebased.detail };
      }
      const headAfter = await git(["rev-parse", "HEAD"], worktreePath);
      const commits = (await git(["rev-list", `${target}..${headAfter}`], worktreePath))
        .split("\n")
        .filter(Boolean);
      const filesTouched = (await git(["diff", "--name-only", target, headAfter], worktreePath))
        .split("\n")
        .filter(Boolean);
      if (!commits.length) {
        // After rebasing onto the integration head there's nothing new — the
        // change is already present (e.g. another request shipped it, or a
        // conflict resolution folded it in). Treat as done, not failed.
        return { ok: true, commits: [], filesTouched: [], needsRestart: false, noop: true };
      }
      try {
        await git(
          [
            "merge",
            "--no-ff",
            headAfter,
            "-m",
            `request ${req.id}: ${req.title}\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`,
          ],
          rootDir,
        );
      } catch (err) {
        // Belt-and-suspenders: a writer could dirty main after the preflight but
        // before git receives the merge. Re-run the full gate and classify that
        // as an actionable block instead of spending the retry budget.
        const stderr = String(err.stderr || err.message || "");
        if (/would be overwritten by merge/i.test(stderr)) {
          const afterRace = await integrationCheckoutPreflight();
          if (!afterRace.ok) {
            return {
              ok: false,
              blocked: true,
              files: afterRace.entries.map((entry) => entry.file),
              detail: afterRace.detail,
            };
          }
        }
        throw err;
      }
      return {
        ok: true,
        commits,
        filesTouched,
        needsRestart: serverSideChange(filesTouched),
      };
    });
    const leave = () => {
      const left = (mergeQueued.get(req.id) || 1) - 1;
      if (left > 0) mergeQueued.set(req.id, left);
      else mergeQueued.delete(req.id);
    };
    task.then(leave, leave);
    // keep the chain alive even if this task throws
    mergeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  // The core run lifecycle for one request. Its run log's stream (4.12)
  // closes however the run ends: a return, a throw, a cancel's SIGKILL.
  async function executeRun(req, opts) {
    const started = { runId: null };
    try {
      return await executeRunSteps(req, opts, started);
    } finally {
      if (started.runId) void runLog.close(started.runId);
    }
  }

  async function executeRunSteps(req, { followup, resumeSessionId, resumeWorktree, resumeBranch }, started) {
    // Fail before allocating a run log or creating a worktree. In the normal
    // live setup those files live in ignored `.logs/`, but the ordering also
    // keeps a custom state dir from making the checkout look dirty itself.
    const checkout = await integrationCheckoutPreflight();
    if (!checkout.ok) {
      addThread(req, "system", checkout.detail, { kind: "blocked" });
      setStatus(req, "failed");
      await saveRequest(req);
      notify(req, `Request "${req.title}" blocked by dirty integration checkout`);
      broadcastChange(req.id);
      return;
    }

    const runNumber = (req.runs?.length || 0) + 1;
    const runId = newRunId();
    latestRunByRequest.set(req.id, runId);
    const handle = { proc: null, clients: new Set(), buffer: "", requestId: req.id, closed: false };
    activeRuns.set(runId, handle);
    // A fresh log file and its stream. A failed create counts as the run's
    // first log-write failure (warn): its appends then log at debug.
    started.runId = runId;
    runLog.open(runId);

    let base;
    let branch;
    let worktreePath;
    if (resumeWorktree && fsSync.existsSync(resumeWorktree)) {
      worktreePath = resumeWorktree;
      branch = resumeBranch;
      base = await git(["rev-parse", "HEAD"], rootDir);
    } else {
      try {
        const wt = await createWorktree(req, runNumber);
        base = wt.base;
        branch = wt.branch;
        worktreePath = wt.worktreePath;
      } catch (err) {
        activeRuns.delete(runId);
        addThread(req, "system", `Could not create worktree: ${err.message}`);
        setStatus(req, "failed");
        await saveRequest(req);
        broadcastChange(req.id);
        return;
      }
    }

    const run = {
      runId,
      runNumber,
      branch,
      worktree: worktreePath,
      base,
      status: "running",
      startedAt: new Date().toISOString(),
      logFile: logFileFor(runId),
      commits: [],
      filesTouched: [],
      summary: "",
      sessionId: resumeSessionId || null,
    };
    if (!Array.isArray(req.runs)) req.runs = [];
    req.runs.push(run);
    setStatus(req, "implementing");
    await saveRequest(req);
    broadcastChange(req.id);

    const prompt = resumeSessionId
      ? // resuming an existing agent session: just deliver the new user input
        latestUserText(req)
      : buildPrompt(req, { followup });

    appendRunLog(run, `\x1b[2m— ${followup ? "followup" : "initial"} run on ${branch} —\x1b[0m\r\n`);

    const result = await runAgent({ run, worktreePath, prompt, resumeSessionId });
    run.sessionId = result.sessionId || run.sessionId;
    handle.closed = true;

    const contract = result.contract;
    const status = contract?.status || (result.code === 0 ? "completed" : "failed");

    if (status === "needs_clarification") {
      run.status = "blocked";
      run.summary = contract?.summary || "Needs clarification.";
      run.endedAt = new Date().toISOString();
      const questions = Array.isArray(contract?.questions) ? contract.questions : [];
      const qText = questions.length
        ? questions.map((q) => `• ${q}`).join("\n")
        : contract?.summary || "The agent needs more information to proceed.";
      addThread(req, "agent", qText, { kind: "clarification" });
      setStatus(req, "clarifying");
      // keep the worktree + session for resume
      run.resumeSessionId = run.sessionId;
      activeRuns.delete(runId);
      await saveRequest(req);
      notify(req, `Request "${req.title}" needs your input`);
      broadcastChange(req.id);
      return;
    }

    if (status !== "completed") {
      // No clean "completed" contract — the agent errored, crashed, or was
      // SIGKILLed on the run timeout. But if it COMMITTED work on the branch
      // before dying, that commit is its deliberate output: salvage it through
      // the normal gate+merge path rather than deleting the branch (removeWorktree
      // runs `git branch -D`, which would throw the commit away). Regression for
      // the 25-min-timeout run that had already committed a green fix, then hung
      // on a self-review and lost everything. Only committed work is salvaged;
      // gates still protect `main`.
      let committed = 0;
      if (worktreePath && base) {
        try {
          committed = Number(
            (await git(["rev-list", "--count", `${base}..HEAD`], worktreePath)).trim(),
          ) || 0;
        } catch (error) {
          // Counts as nothing committed: the run fails rather than merging blind.
          swallow("requests", error, { level: "warn", context: `run ${runId} commit count` });
        }
      }
      if (!committed) {
        run.status = "failed";
        run.summary = contract?.summary
          || (result.timedOut
            ? "Agent hit the run time limit before committing."
            : `Agent ended without completing (code ${result.code}).`);
        run.endedAt = new Date().toISOString();
        addThread(req, "agent", run.summary, { kind: "failed" });
        setStatus(req, "failed");
        activeRuns.delete(runId);
        await removeWorktree(branch, worktreePath);
        await saveRequest(req);
        notify(req, `Request "${req.title}" failed`);
        broadcastChange(req.id);
        return;
      }
      appendRunLog(
        run,
        `\r\n\x1b[33m— agent ended without a clean result${result.timedOut ? " (timed out)" : ""} but left ${committed} commit(s); gating + salvaging them —\x1b[0m\r\n`,
      );
    }

    // completed (or salvageable committed work): gate, then merge.
    let changedFiles = [];
    try {
      const target = await integrationBranch();
      changedFiles = (await git(["diff", "--name-only", target, "HEAD"], worktreePath))
        .split("\n")
        .filter(Boolean);
    } catch (error) {
      // An empty list skips only the syntax checks; the boot check still runs.
      swallow("requests", error, { level: "warn", context: `run ${runId} changed files` });
    }
    appendRunLog(run, `\x1b[2m— running gates —\x1b[0m\r\n`);
    const gate = await runGates(worktreePath, changedFiles);
    if (!gate.ok) {
      run.status = "failed";
      run.summary = `Gates failed: ${gate.detail}`;
      run.endedAt = new Date().toISOString();
      appendRunLog(run, `\r\n\x1b[31m${gate.detail}\x1b[0m\r\n`);
      addThread(req, "agent", `Implementation failed its checks:\n${gate.detail}`, { kind: "failed" });
      setStatus(req, "failed");
      activeRuns.delete(runId);
      await removeWorktree(branch, worktreePath);
      await saveRequest(req);
      notify(req, `Request "${req.title}" failed its checks`);
      broadcastChange(req.id);
      return;
    }

    // Entering the serialized merge queue — surface that it's waiting its turn.
    setStatus(req, "merging");
    await saveRequest(req);
    broadcastChange(req.id);
    appendRunLog(run, `\x1b[2m— merge queued —\x1b[0m\r\n`);
    let merge;
    try {
      merge = await mergeBranch(req, run, base, branch);
    } catch (err) {
      merge = { ok: false, detail: err.message };
    }
    if (!merge.ok) {
      run.status = "failed";
      run.endedAt = new Date().toISOString();
      appendRunLog(run, `\r\n\x1b[31m${merge.detail}\x1b[0m\r\n`);
      activeRuns.delete(runId);
      await removeWorktree(branch, worktreePath);

      // The orchestration layer recovers from merge failures on its own: a
      // fresh always-forward followup is rebuilt on the current integration
      // head, which sidesteps the conflict (or transient git error) that broke
      // the merge. Re-queue automatically until the retry budget is spent.
      //
      // EXCEPT a merge BLOCKED by uncommitted changes in the live checkout:
      // re-running the agent can't clear the dirty file, so every retry fails
      // identically (the observed 3×-identical-failure loop that spent the
      // whole budget). Surface it immediately with an actionable message and
      // let the user commit/stash then hit Retry — don't burn a no-win rerun.
      const retries = req.mergeRetries || 0;
      if (!merge.blocked && retries < MAX_MERGE_RETRIES) {
        req.mergeRetries = retries + 1;
        run.summary = `Merge failed: ${merge.detail} — retrying.`;
        addThread(
          req,
          "system",
          `Merge didn't land (${merge.detail}). Re-running automatically on the latest base (attempt ${req.mergeRetries} of ${MAX_MERGE_RETRIES}).`,
        );
        setStatus(req, "queued");
        await saveRequest(req);
        broadcastChange(req.id);
        return { retry: true };
      }

      run.summary = merge.blocked ? merge.detail : `Merge failed: ${merge.detail}`;
      req.mergeRetries = 0;
      addThread(req, "agent", run.summary, { kind: "failed" });
      setStatus(req, "failed");
      await saveRequest(req);
      broadcastChange(req.id);
      return;
    }

    req.mergeRetries = 0;

    if (merge.noop) {
      run.status = "merged";
      run.summary = contract?.summary || "Already integrated.";
      run.endedAt = new Date().toISOString();
      setStatus(req, shippedStatusFor(req));
      addThread(req, "agent", `${run.summary}\n\nThis change was already present in main — nothing to merge.`, {
        kind: "merged",
      });
      appendRunLog(run, `\x1b[32m— already integrated (no new commits) —\x1b[0m\r\n`);
      activeRuns.delete(runId);
      await removeWorktree(branch, worktreePath);
      await saveRequest(req);
      broadcastChange(req.id);
      return;
    }

    run.status = "merged";
    run.commits = merge.commits;
    run.filesTouched = merge.filesTouched;
    run.summary = contract?.summary || "Implemented and merged.";
    run.endedAt = new Date().toISOString();
    req.mergedCommits = [...(req.mergedCommits || []), ...merge.commits];
    req.needsRestart = req.needsRestart || merge.needsRestart;
    setStatus(req, merge.needsRestart ? "needs-restart" : shippedStatusFor(req));
    const liveNote = merge.needsRestart
      ? "Merged to main. It changes server-side code, so it needs a server restart to go live — use the button below."
      : "Merged to main. Frontend changes apply after a page reload — use the button below.";
    addThread(req, "agent", `${run.summary}\n\n${liveNote}`, {
      kind: "merged",
      needsRestart: merge.needsRestart,
      commits: merge.commits,
      filesTouched: merge.filesTouched,
    });
    appendRunLog(run, `\x1b[32m— merged (${merge.commits.length} commit(s)) —\x1b[0m\r\n`);
    activeRuns.delete(runId);
    await removeWorktree(branch, worktreePath);
    await saveRequest(req);
    notify(req, `Request "${req.title}" shipped`);
    broadcastChange(req.id);
  }

  function latestUserText(req) {
    for (let i = req.thread.length - 1; i >= 0; i--) {
      if (req.thread[i].role === "user") return req.thread[i].text;
    }
    return "";
  }

  // Requests that are queued (waiting for a run slot) or actively running.
  const pendingRequests = new Set();
  const runQueue = [];
  let activeRunCount = 0;

  // A request is "busy" if it's queued or actively running.
  function requestIsBusy(req) {
    return pendingRequests.has(req.id);
  }

  function dispatchRuns() {
    while (activeRunCount < MAX_CONCURRENT_RUNS && runQueue.length) {
      const job = runQueue.shift();
      activeRunCount++;
      let retryAfter = false;
      executeRun(job.req, job.opts)
        .then((result) => {
          // A failed merge asks the orchestration layer to recover by re-running
          // off the latest base. Re-queue only once this run is fully cleaned up
          // (below), so the pendingRequests guard doesn't swallow it.
          if (result?.retry) retryAfter = true;
        })
        .catch(async (err) => {
          swallow("requests", err, { level: "error", context: `run of request ${job.req.id} crashed` });
          try {
            const fresh = (await loadRequest(job.req.id)) || job.req;
            addThread(fresh, "system", `Run crashed: ${err.message}`);
            setStatus(fresh, "failed");
            await saveRequest(fresh);
            broadcastChange(fresh.id);
          } catch (error) {
            swallow("requests", error, { level: "error", context: `recording the crashed run of request ${job.req.id}` });
          }
        })
        .finally(() => {
          activeRunCount--;
          pendingRequests.delete(job.req.id);
          if (retryAfter) scheduleRun(job.req, { followup: true });
          dispatchRuns();
        });
    }
  }

  // Kick off (or resume) work for a request through the concurrency-capped
  // queue. Fire-and-forget; no-ops if the request already has a pending run.
  function scheduleRun(req, opts = {}) {
    if (pendingRequests.has(req.id)) return;
    pendingRequests.add(req.id);
    runQueue.push({ req, opts });
    // If it will wait behind the cap, reflect a queued state immediately —
    // but keep an explicit "follow-up" state visible rather than overwriting it.
    if (
      activeRunCount >= MAX_CONCURRENT_RUNS &&
      req.status !== "implementing" &&
      req.status !== "follow-up"
    ) {
      setStatus(req, "queued");
      saveRequest(req)
        .then(() => broadcastChange(req.id))
        .catch(() => {});
    }
    dispatchRuns();
  }

  // ---- notifications (stub — to be replaced by the real system later) ------

  function notify(req, message) {
    // Placeholder hook. The user plans to redo notifications; for now just log
    // and rely on the in-app status/thread updates.
    requestsLog.info(`[requests] ${message}`);
  }

  // ---- change broadcast (the events socket, and the deprecated SSE) --------

  const changeClients = new Set();
  // Both paths get every change: the events socket's `requests` topic
  // ({type:"requests", seq, payload: {requestId}}) and each SSE client
  // (`event: change`, the same data), until the SSE route goes (5.19).
  function broadcastChange(requestId) {
    const data = { requestId };
    events?.publish("requests", data);
    const payload = `event: change\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of changeClients) {
      try {
        res.write(payload);
      } catch {
        /* the stream closed; its close handler drops it */
      }
    }
  }

  // ---- HTTP API ------------------------------------------------------------

  // A refusal is the HTTP kit's envelope (4.5b): {ok: false, code, error}, the
  // status and `error` text these routes always answered, no-store. A missing
  // request is "request-not-found" on every route (DELETE's code since 5.15,
  // one code per condition); the other codes are new, so snake_case. A throw
  // still reaches the global handler (next), which answers the same envelope.
  function refuse(req, res, status, code, message) {
    sendError(req, res, new HttpError(status, code, message), { log: false });
  }
  const requestNotFound = (req, res) => refuse(req, res, 404, "request-not-found", "Request not found.");

  app.get("/api/requests", async (_req, res, next) => {
    try {
      const all = await listRequests();
      res.json({ requests: all.map(summarizeRequest) });
    } catch (err) {
      next(err);
    }
  });

  // Deprecated (5.19, CHANGELOG.md): the events socket's `requests` topic
  // replaces this stream; it stays for old tabs one minor release, then goes.
  app.get("/api/requests/events", (req, res) => {
    trackStream(req, res);
    res.set({
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    // retry: the native EventSource reconnect delay (Chrome's default is 3s).
    // A server restart ends this stream (the plugin host's end loop, via
    // trackStream); the reopen refreshes the list once, ~0.5s after the new
    // server answers.
    res.write(`retry: 500\nevent: connected\ndata: {}\n\n`);
    changeClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(`event: heartbeat\ndata: {}\n\n`);
      } catch {
        /* the stream closed; its close handler clears this timer */
      }
    }, 25000);
    req.on("close", () => {
      clearInterval(heartbeat);
      changeClients.delete(res);
    });
  });

  app.get("/api/requests/:id", async (req, res, next) => {
    try {
      const found = await loadRequest(req.params.id);
      if (!found) {
        requestNotFound(req, res);
        return;
      }
      res.json({ request: found, busy: requestIsBusy(found) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/requests", async (req, res, next) => {
    try {
      const title = String(req.body?.title || "").trim();
      const body = String(req.body?.body || "").trim();
      const kind = req.body?.kind === "bug" ? "bug" : "feature";
      if (!title) {
        refuse(req, res, 400, "title_required", "A title is required.");
        return;
      }
      const id = `req_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
      const now = new Date().toISOString();
      const request = {
        id,
        title,
        kind,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        needsRestart: false,
        thread: [],
        runs: [],
        mergedCommits: [],
      };
      addThread(request, "user", body || title);
      await saveRequest(request);
      scheduleRun(request, { followup: false });
      res.status(201).json({ request: summarizeRequest(request) });
    } catch (err) {
      next(err);
    }
  });

  // A route that read the record before DELETE removed it (saveRequest's
  // null): the same 404 as a request never found, and no run starts.
  function requestGone(req, res) {
    requestNotFound(req, res);
  }

  app.post("/api/requests/:id/message", async (req, res, next) => {
    try {
      const found = await loadRequest(req.params.id);
      if (!found) {
        requestNotFound(req, res);
        return;
      }
      const text = String(req.body?.text || "").trim();
      if (!text) {
        refuse(req, res, 400, "message_required", "Message text is required.");
        return;
      }
      addThread(found, "user", text);

      if (requestIsBusy(found)) {
        // Agent is mid-run; the message is recorded and will inform the next run.
        if (!(await saveRequest(found))) return requestGone(req, res);
        broadcastChange(found.id);
        res.json({ request: summarizeRequest(found), queued: true });
        return;
      }

      const blockedRun = [...(found.runs || [])].reverse().find((r) => r.status === "blocked");
      if (found.status === "clarifying" && blockedRun?.resumeSessionId) {
        // Resume the same agent session in its worktree with the answer.
        if (!(await saveRequest(found))) return requestGone(req, res);
        scheduleRun(found, {
          followup: false,
          resumeSessionId: blockedRun.resumeSessionId,
          resumeWorktree: blockedRun.worktree,
          resumeBranch: blockedRun.branch,
        });
      } else {
        // Followup on a merged/failed request: fresh run off current main.
        // Leave the terminal "Shipped" state immediately so the badge reflects
        // that there's new work pending, not a shipped request.
        setStatus(found, "follow-up");
        if (!(await saveRequest(found))) return requestGone(req, res);
        scheduleRun(found, { followup: true });
      }
      broadcastChange(found.id);
      res.json({ request: summarizeRequest(found), queued: false });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/requests/:id/cancel", async (req, res, next) => {
    try {
      const found = await loadRequest(req.params.id);
      if (!found) {
        requestNotFound(req, res);
        return;
      }
      const runId = latestRunByRequest.get(found.id);
      const handle = runId && activeRuns.get(runId);
      if (handle?.proc) {
        try {
          handle.proc.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Manually mark a request complete (user is done with it), or reopen it.
  // `complete` defaults to true; pass { complete: false } to reopen.
  app.post("/api/requests/:id/complete", async (req, res, next) => {
    try {
      const found = await loadRequest(req.params.id);
      if (!found) {
        requestNotFound(req, res);
        return;
      }
      const complete = req.body?.complete !== false;
      if (complete) {
        if (found.status !== "complete") {
          found.statusBeforeComplete = found.status;
          setStatus(found, "complete");
          addThread(found, "system", "Marked complete.");
        }
      } else if (found.status === "complete") {
        const prior = found.statusBeforeComplete;
        const restore =
          prior && prior !== "complete" && REQUEST_STATUSES.has(prior)
            ? prior
            : found.mergedCommits?.length
              ? found.needsRestart
                ? "needs-restart"
                : shippedStatusFor(found)
              : "queued";
        setStatus(found, restore);
        delete found.statusBeforeComplete;
        addThread(found, "system", "Reopened.");
      }
      if (!(await saveRequest(found))) return requestGone(req, res);
      broadcastChange(found.id);
      res.json({ request: summarizeRequest(found), busy: requestIsBusy(found) });
    } catch (err) {
      next(err);
    }
  });

  // Retry a request that failed (or was interrupted by a restart): a fresh,
  // always-forward run off current main.
  app.post("/api/requests/:id/retry", async (req, res, next) => {
    try {
      const found = await loadRequest(req.params.id);
      if (!found) {
        requestNotFound(req, res);
        return;
      }
      if (requestIsBusy(found)) {
        res.json({ request: summarizeRequest(found), queued: true });
        return;
      }
      setStatus(found, "queued");
      addThread(found, "system", "Retrying…");
      if (!(await saveRequest(found))) return requestGone(req, res);
      scheduleRun(found, { followup: true });
      broadcastChange(found.id);
      res.json({ request: summarizeRequest(found), queued: false });
    } catch (err) {
      next(err);
    }
  });

  // ---- delete (5.15) and the busy rule it shares with retention ----------

  // A request's record read synchronously (so a check and the delete after it
  // are one step no other handler interleaves with), or null: an id that is
  // no plain name, no regular file (a link is never followed), unreadable or
  // not JSON.
  function readRequestSync(id) {
    if (!SAFE_ID.test(String(id))) return null;
    const file = requestFile(id);
    try {
      if (!fsSync.lstatSync(file).isFile()) return null;
      const found = JSON.parse(fsSync.readFileSync(file, "utf8"));
      return found && typeof found === "object" && found.id === id ? found : null;
    } catch {
      return null;
    }
  }

  // Why a request may not be deleted (nor its run logs expire) now, or null:
  // "status" (not terminal), "merge-queue" (its merge waits or runs),
  // "run-active" (a run, or a queued run, of it in this process).
  function requestBusyReason(found) {
    if (!TERMINAL_STATUSES.has(found.status)) return "status";
    if (mergeQueued.has(found.id)) return "merge-queue";
    if (requestInUseHere(found.id)) return "run-active";
    return null;
  }

  // Every run id the record (or this process) names that is a plain name.
  function runIdsOf(found) {
    const ids = new Set();
    for (const run of Array.isArray(found.runs) ? found.runs : []) {
      if (typeof run?.runId === "string" && SAFE_ID.test(run.runId)) ids.add(run.runId);
    }
    const latest = latestRunByRequest.get(found.id);
    if (latest && SAFE_ID.test(latest)) ids.add(latest);
    return [...ids];
  }

  // One run log file removed if it is a regular file: true when removed.
  function removeRunLogFile(file) {
    try {
      if (!fsSync.lstatSync(file).isFile()) return false;
      fsSync.unlinkSync(file);
      return true;
    } catch (error) {
      if (error?.code !== "ENOENT") swallow("requests", error, { level: "warn", context: `remove ${path.basename(file)}` });
      return false;
    }
  }

  // DELETE /api/requests/:id (5.15). JSON only (the kit's jsonOnly gate, 4.5b):
  // 415 json-required (send `{}`: a body-less request is not JSON to req.is).
  // Every refusal is the envelope {ok: false, error, code}. 404 {code:
  // "request-not-found"}, a JSON body (an older server answers this method with
  // express's HTML "Cannot DELETE" 404, no code). 409 {code: "request-busy",
  // reason: status | merge-queue | run-active, status}. Otherwise the record,
  // then every run log of it (each run's <runId>.log and .log.1) go in one
  // synchronous step, the change is broadcast, and 200 {ok, id, removedLogs}.
  app.delete("/api/requests/:id", jsonOnly({ message: "Send the request as JSON." }), (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = String(req.params.id || "");
    const found = readRequestSync(id);
    if (!found) {
      res.status(404).json({ ok: false, error: "Request not found.", code: "request-not-found" });
      return;
    }
    const busy = requestBusyReason(found);
    if (busy) {
      res.status(409).json({
        ok: false,
        error: busy === "status"
          ? `A request that is ${found.status} cannot be deleted; only a merged, followed-up, failed or complete one can.`
          : "This request still has a run or a merge in progress.",
        code: "request-busy",
        reason: busy,
        status: found.status ?? null,
      });
      return;
    }
    const runIds = runIdsOf(found);
    try {
      fsSync.unlinkSync(requestFile(id));
    } catch (error) {
      swallow("requests", error, { level: "warn", context: `delete request ${id}` });
      res.status(500).json({ ok: false, error: "The request could not be deleted (see the server log).", code: "request-delete-failed" });
      return;
    }
    let removedLogs = 0;
    for (const runId of runIds) {
      for (const file of [logFileFor(runId), `${logFileFor(runId)}.1`]) if (removeRunLogFile(file)) removedLogs += 1;
      runLogWriteFailures.delete(runId);
    }
    latestRunByRequest.delete(id);
    rememberDeleted(id);
    requestsLog.info(`[requests] deleted ${id} (${removedLogs} run log file${removedLogs === 1 ? "" : "s"})`);
    broadcastChange(id);
    res.json({ ok: true, id, removedLogs });
  });

  // On boot, the live server is already running the merged code, so any request
  // that was waiting on a restart has now shipped. Clear that state at startup
  // so the "Restart to ship" badge/button can't linger after the restart that
  // satisfied it — persisted, so it's gone even on a refresh elsewhere. Only the
  // primary instance ships; a dev boot must not touch this. Idempotent: once
  // cleared, later boots skip these requests.
  async function clearPendingRestartsOnBoot() {
    if (!isPrimary) return;
    const all = await listRequests();
    for (const req of all) {
      const pending =
        req.needsRestart ||
        req.status === "needs-restart" ||
        req.statusBeforeComplete === "needs-restart";
      if (!pending) continue;
      req.needsRestart = false;
      if (req.status === "needs-restart") setStatus(req, shippedStatusFor(req));
      if (req.statusBeforeComplete === "needs-restart")
        req.statusBeforeComplete = shippedStatusFor(req);
      await saveRequest(req);
      broadcastChange(req.id);
    }
  }
  clearPendingRestartsOnBoot().catch(() => {});

  // On boot, any run still marked "running" was orphaned when the previous
  // server process died (a restart — including the feature's own "Restart
  // server" button — or a crash). Its agent process is gone. Rather than make
  // the user retry, AUTO-RESUME: re-queue the request so the work continues by
  // itself. Restarts become invisible to in-flight work. Clarification blocks
  // (status "clarifying") are left alone — they wait on the user and resume via
  // their saved agent session + worktree, so we must not sweep those worktrees.
  //
  // Timing: setupRequests runs from register() during server.js's module load
  // (the plugin host's registerAll) and server.js has no top-level await, so
  // it reaches listen() (and its synchronous callback) before the
  // first await below resolves. By the time this does anything, HTTP and WS are
  // being served — a Retry, a followup or a new request can schedule work
  // mid-reconcile, so it skips whatever this process already owns.
  async function reconcileInterruptedRunsOnBoot() {
    // First gate (phase 1 increment 1.3), the one the orphan sweep and the
    // reaper share: only the primary, or an instance scoped to its own
    // worktrees root (a dev boot / probe), reconciles at all. A non-primary
    // misboot that only set PORT (or MODE) shares the live STATE_DIR: the
    // instance lock refuses it while the live server runs, but while that
    // server is down it boots, and must leave the live server's runs (their
    // worktrees, their agents' process trees) to that server's next boot.
    if (!mayTouchSharedRuns()) return;
    let all = await listRequests();
    // CRITICAL cross-instance gate: a second instance sharing this STATE_DIR
    // would see the other's in-flight runs as "interrupted": it would mark
    // them, delete their worktrees out from under running agents, and — worst
    // — stray-sweep would SIGKILL a run's process tree. The instance lock
    // (phase 1 increment 1.4) now refuses that second boot, so the probe only
    // has to tell this process from a stranger answering its own port: if
    // ANOTHER instance answers there, touch nothing. "Another" is decided by
    // bootId, never by the port merely answering: on a normal boot the probe
    // reaches THIS process (see Timing above), so a bare "something answered"
    // skipped the sweep on every restart. (Probed only when a running run
    // exists.)
    if (all.some((req) => (req.runs || []).some((r) => r.status === "running"))) {
      if ((await instanceOnOwnPort()) === "other") return;
      // Requests may have moved while the probe was out: work from a fresh
      // read, never the pre-probe snapshot.
      all = await listRequests();
    }
    const keepWorktrees = new Set();
    const toResume = [];
    for (const snapshot of all) {
      if (snapshot.status === "clarifying") {
        // Preserve the blocked run's worktree so the user's answer can resume
        // it — even if the request is skipped below (an answer that arrived
        // mid-reconcile may re-block into that same worktree before the sweep).
        const blocked = [...(snapshot.runs || [])].reverse().find((r) => r.status === "blocked");
        if (blocked?.worktree) keepWorktrees.add(path.resolve(blocked.worktree));
      }
      // Work this process queued or is running is not orphaned, and executeRun
      // holds its own in-memory copy of the entity — writing it from here would
      // race that copy (cf. reapOrphanedRuns).
      if (requestInUseHere(snapshot.id)) continue;
      // The old server's death orphaned each running run's agent — but the
      // agent's own background jobs survive in their own process groups. Sweep
      // them before discarding the worktree they're rooted in.
      for (const run of snapshot.runs || []) {
        if (run.status !== "running" || !run.worktree) continue;
        await sweepStrayProcesses({ worktreePath: run.worktree });
        await removeWorktree(run.branch, run.worktree);
      }
      // Reload right before mutating (the cleanup above awaits): a request that
      // gained work here meanwhile is skipped rather than overwritten with this
      // stale copy — losing, say, the followup message that scheduled it.
      const req = await loadRequest(snapshot.id);
      if (!req || requestInUseHere(req.id)) continue;
      let changed = false;
      for (const run of req.runs || []) {
        if (run.status === "running") {
          run.status = "interrupted";
          run.endedAt = new Date().toISOString();
          changed = true;
        }
      }
      if (
        req.status === "implementing" ||
        req.status === "queued" ||
        req.status === "merging" ||
        req.status === "follow-up"
      ) {
        // "merging" included: a restart mid-merge must not strand the request.
        // The followup is always-forward — if the merge had actually landed
        // before the crash, the rebase finds no new commits and resolves as a
        // no-op ("already integrated"); otherwise it redoes the work and merges.
        addThread(req, "system", "Resuming automatically after a server restart.");
        setStatus(req, "queued");
        changed = true;
        toResume.push(req);
      }
      if (changed) {
        await saveRequest(req);
        broadcastChange(req.id);
      }
    }
    // Sweep stale worktrees BEFORE scheduling resumes (which create fresh ones).
    await sweepOrphanWorktrees(keepWorktrees);
    for (const queued of toResume) {
      // Reload once more (the sweep awaits git): a request marked complete,
      // canceled or rescheduled here meanwhile is no longer this reconcile's to
      // resume, and running the stale copy would overwrite that change.
      const req = await loadRequest(queued.id);
      if (!req || requestInUseHere(req.id) || req.status !== "queued") continue;
      scheduleRun(req, { followup: (req.runs || []).some((r) => r.status === "merged") });
    }
  }

  // Who is serving this server's own port (currentPort), per its /api/config:
  // "self" ONLY when the answer is a 200 whose JSON body carries our own bootId
  // string; "none" ONLY when the fetch itself fails (refused, or no answer
  // within the timeout). Every other answer — a foreign or missing bootId, a
  // non-200, a body that isn't JSON (or that the timeout cuts off) — is
  // "other": fail safe, someone else is there.
  async function instanceOnOwnPort() {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${currentPort}/api/config`, {
        // This state dir's API token (api-token.js); a foreign instance ignores it.
        headers: readTokenHeaderFile(path.join(stateDir, API_TOKEN_HEADER_FILE)),
        signal: AbortSignal.timeout(bootProbeTimeoutMs),
      });
    } catch {
      return "none";
    }
    if (!response.ok) return "other";
    let body;
    try {
      body = await response.json();
    } catch {
      return "other";
    }
    return typeof body?.bootId === "string" && body.bootId === ownBootId ? "self" : "other";
  }

  // The cross-instance gate the boot reconcile, the orphan sweep and the reaper
  // share: the primary instance, or an instance explicitly scoped to its own
  // worktrees (worktreesRootSet: WORKTREES_ROOT is set; a dev boot / probe).
  // Anything else may share the live STATE_DIR and git repo, so it touches no
  // run, worktree or process.
  function mayTouchSharedRuns() {
    return isPrimary === true || worktreesRootSet === true;
  }

  // A request this process has queued or running: in pendingRequests, or
  // holding a live run handle.
  function requestInUseHere(id) {
    if (pendingRequests.has(id)) return true;
    for (const handle of activeRuns.values()) if (handle.requestId === id) return true;
    return false;
  }

  // Remove request worktrees git still tracks, except any in keepWorktrees
  // (clarification blocks awaiting the user) and any belonging to a request
  // this process has queued or running. Runs after the boot reconcile, while
  // HTTP is already served: a run scheduled meanwhile owns a fresh
  // req-<id>-<n> worktree, and every other req- worktree is stale.
  async function sweepOrphanWorktrees(keepWorktrees = new Set()) {
    // A non-primary boot (dev/probe instance) may only sweep when its worktree
    // root was explicitly scoped away from the live server's: the git repo is
    // shared and `git worktree list` is global, so a dev boot inheriting the
    // default root would delete the live server's in-flight worktrees out from
    // under their running agents.
    if (!mayTouchSharedRuns()) return;
    let list = "";
    try {
      list = await git(["worktree", "list", "--porcelain"], rootDir);
    } catch {
      return;
    }
    // CRITICAL: only sweep worktrees that are direct children of THIS instance's
    // worktreesRoot. The git repo is shared (live + any dev instance), and
    // `git worktree list` is global — an unscoped sweep would delete another
    // instance's in-progress worktrees out from under its running agents.
    const ownRoot = path.resolve(worktreesRoot);
    const paths = [...list.matchAll(/^worktree (.+)$/gm)]
      .map((m) => m[1])
      .filter(
        (p) => path.basename(p).startsWith("req-") && path.dirname(path.resolve(p)) === ownRoot,
      );
    for (const wt of paths) {
      if (keepWorktrees.has(path.resolve(wt))) continue;
      let branch = "";
      try {
        branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], wt);
      } catch {
        /* a broken worktree: removed below without its branch */
      }
      // Checked last, with no await before the removal: work can be scheduled
      // while each git call above (and each earlier removal) is out. The name
      // is `req-<request id>-<run number>` (createWorktree).
      const owner = /^req-(.+)-\d+$/.exec(path.basename(wt))?.[1];
      if (owner && requestInUseHere(owner)) continue;
      await removeWorktree(branch, wt);
    }
    try {
      await git(["worktree", "prune"], rootDir);
    } catch (error) {
      swallow("requests", error, { context: "worktree prune" });
    }
  }

  // Milliseconds since a run's log was last written: the newer of <runId>.log
  // and its rotated .1 (5.15). A missing log = nothing is writing it = cold
  // (Infinity).
  function runLogIdleMs(runId) {
    let newest = -Infinity;
    for (const file of [logFileFor(runId), `${logFileFor(runId)}.1`]) {
      try {
        newest = Math.max(newest, fsSync.statSync(file).mtimeMs);
      } catch {
        /* this half is missing */
      }
    }
    return Number.isFinite(newest) ? Date.now() - newest : Infinity;
  }

  // Periodic backstop for the boot reconcile (see DEFAULT_REAP_INTERVAL_MS). On
  // the sole serving instance `activeRuns` is the ground truth of what WE run:
  // a "running" record absent from it AND silent past reapIdleMs is a corpse in
  // any instance — a live one would still be writing its log, and past
  // RUN_TIMEOUT_MS its agent would already have been killed. So reap it exactly
  // as the boot sweep does (interrupt + clean worktree) and auto-resume the
  // request, WITHOUT the boot sweep's cross-instance port gate: the idle guard
  // already refuses to touch anything another instance is actively writing.
  async function reapOrphanedRuns() {
    // Cross-instance safety — the SAME predicate sweepOrphanWorktrees uses
    // (mayTouchSharedRuns): only the primary instance, or an instance explicitly
    // scoped to its own state via REPORT_VIEWER_WORKTREES_ROOT (a dev boot /
    // probe), may reap. A misboot that only set PORT shares the live STATE_DIR;
    // its reaper resuming a request or deleting a worktree there would spawn a
    // duplicate agent onto main or pull a worktree out from under a live merge —
    // the exact class the boot reconcile's port probe defeats. The live server's
    // own runs stay protected regardless by the per-request activeRuns skip
    // below; this gate stops a rogue SECOND writer.
    if (!mayTouchSharedRuns()) return;
    let all;
    try {
      all = await listRequests();
    } catch {
      return;
    }
    const toResume = [];
    for (const req of all) {
      // A request THIS process is actively running (any run in activeRuns) is
      // not stuck, and executeRun holds its own in-memory copy of the entity —
      // writing it from here would race that copy and could revert executeRun's
      // progress (even un-merge a just-merged run). Skip it whole; a stale
      // sibling record is harmless history, reaped on a later pass once the live
      // run is gone. The stuck case we exist for has ZERO runs in activeRuns.
      if ((req.runs || []).some((r) => r.status === "running" && activeRuns.has(r.runId))) {
        continue;
      }
      let changed = false;
      let sawFreshRun = false;
      for (const run of req.runs || []) {
        if (run.status !== "running") continue;
        // Silent < reapIdleMs: either a run this process just scheduled (activeRuns
        // is set before the record persists, so this is rare) or another instance's
        // genuinely live run — don't touch it, and don't resume over it.
        if (runLogIdleMs(run.runId) < reapIdleMs) {
          sawFreshRun = true;
          continue;
        }
        run.status = "interrupted";
        run.endedAt = new Date().toISOString();
        // A no-op unless this process still holds the run's log stream.
        void runLog.close(run.runId);
        if (run.worktree) {
          await sweepStrayProcesses({ worktreePath: run.worktree });
          await removeWorktree(run.branch, run.worktree);
        }
        changed = true;
      }
      // Clarification blocks (status "clarifying") wait on the user — never
      // auto-resume them; their blocked run + worktree are preserved above
      // because we only touch "running" records. requestIsBusy guards a request
      // already queued (in pendingRequests) but not yet started.
      if (
        !sawFreshRun &&
        !requestIsBusy(req) &&
        (req.status === "implementing" ||
          req.status === "queued" ||
          req.status === "merging" ||
          req.status === "follow-up")
      ) {
        addThread(req, "system", "Resuming automatically after an interrupted run.");
        setStatus(req, "queued");
        changed = true;
        toResume.push(req);
      }
      if (changed) {
        await saveRequest(req);
        broadcastChange(req.id);
      }
    }
    for (const req of toResume) {
      scheduleRun(req, { followup: (req.runs || []).some((r) => r.status === "merged") });
    }
  }

  // ---- retention (5.15): the requests.runLogs storage provider ------------
  // For src/server/core/retention.js through ctx.retention (./index.js). scan:
  // the run logs (<runId>.log, .log.1) of each request in a terminal status
  // whose updatedAt and the file's own mtime are both more than runLogDays
  // days old (0: none), never one busy here (skipped request-busy); action
  // delete, reason idle. apply re-checks each in one synchronous step: the
  // record still there, terminal, not busy and still old, the run still its,
  // the same regular file (inode) still old; then unlinks it. The records
  // stay (a run's log then replays nothing).
  const runLogPath = (name) => path.relative(stateDir, path.join(RUNLOGS_DIR, name)).split(path.sep).join("/");
  const updatedMs = (found) => Date.parse(found?.updatedAt ?? "");

  async function scanRunLogs() {
    if (!(runLogDays > 0)) return { candidates: [], skipped: [] };
    const cutoff = Date.now() - runLogDays * DAY_MS;
    const candidates = [];
    let busy = 0;
    for (const found of await listRequests()) {
      if (!SAFE_ID.test(String(found.id)) || !TERMINAL_STATUSES.has(found.status) || !(updatedMs(found) <= cutoff)) continue;
      if (requestBusyReason(found)) {
        busy += 1;
        continue;
      }
      for (const runId of runIdsOf(found)) {
        for (const name of [`${runId}.log`, `${runId}.log.1`]) {
          let stat;
          try {
            stat = await fs.lstat(path.join(RUNLOGS_DIR, name));
          } catch {
            continue;
          }
          if (!stat.isFile() || !(stat.mtimeMs <= cutoff)) continue;
          candidates.push({
            path: runLogPath(name),
            bytes: stat.size,
            action: "delete",
            reason: "idle",
            modifiedAt: new Date(stat.mtimeMs).toISOString(),
            ref: { requestId: found.id, runId, name, ino: stat.ino },
          });
        }
      }
    }
    return { candidates, skipped: busy ? [{ reason: "request-busy", count: busy }] : [] };
  }

  function removeExpiredRunLogNow(c) {
    if (!(runLogDays > 0)) return { skip: "off" };
    const found = readRequestSync(c.ref.requestId);
    if (!found) return { skip: "gone" };
    const busy = requestBusyReason(found);
    if (busy) return { skip: busy === "status" ? "status" : "busy" };
    const cutoff = Date.now() - runLogDays * DAY_MS;
    if (!(updatedMs(found) <= cutoff)) return { skip: "young" };
    if (!runIdsOf(found).includes(c.ref.runId)) return { skip: "changed" };
    const file = path.join(RUNLOGS_DIR, c.ref.name);
    let stat;
    try {
      stat = fsSync.lstatSync(file);
    } catch {
      return { skip: "gone" };
    }
    if (!stat.isFile() || stat.ino !== c.ref.ino) return { skip: "changed" };
    if (!(stat.mtimeMs <= cutoff)) return { skip: "young" };
    fsSync.unlinkSync(file);
    return { before: stat.size };
  }

  async function applyRunLogs(candidates, ctx) {
    const done = [];
    const skipped = [];
    const failed = [];
    for (const c of candidates) {
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      await ctx.between(c.ref.name);
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      let outcome;
      try {
        outcome = removeExpiredRunLogNow(c);
      } catch (error) {
        failed.push({ path: c.path, error: error?.code || "error" });
        continue;
      }
      if (outcome.skip) skipped.push({ path: c.path, reason: outcome.skip });
      else done.push({ path: c.path, action: "delete", reason: c.reason, before: outcome.before, after: 0 });
    }
    return { done, skipped, failed };
  }

  const bootReconcile = reconcileInterruptedRunsOnBoot().catch(() => {});

  let reaping = false;
  const every = timers?.every ?? ((_name, ms, fn) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return () => clearInterval(handle);
  });
  // The pass's promise goes back to every(), which times it; it never rejects.
  const cancelReap = reapIntervalMs > 0
    ? every("reap", reapIntervalMs, () => {
      if (reaping) return undefined;
      reaping = true;
      return reapOrphanedRuns()
        .catch(() => {})
        .finally(() => {
          reaping = false;
        });
    })
    : null;

  return {
    handleStreamConnection,
    matchStreamPath(pathname) {
      const m = pathname.match(/^\/api\/requests\/([^/]+)\/stream$/);
      return m ? m[1] : null;
    },
    // Server shutdown. launchd reaps the whole process group when the server
    // exits, so a root-checkout git child killed mid-way (above all the merge
    // queue's `git merge --no-ff` on main) can leave index.lock or MERGE_HEAD
    // in the live checkout. From here no new root-checkout git step starts (a
    // request left "merging" is resumed by boot's reconcile); the returned
    // promise settles with the ones already running. The caller bounds it.
    quiesce() {
      quiescing = true;
      // No reaper pass starts from here (a no-op once the plugin's timers closed).
      cancelReap?.();
      // Every run log's stream ends (4.12); a later chunk is written synchronously.
      return Promise.allSettled([...rootGitInFlight, runLog.closeAll()]);
    },
    // The boot identity the reconcile's live-port probe counts as itself
    // (the bootId option; a fresh id when it was missing). register() must pass
    // the BOOT_ID /api/config serves (core.bootId) — its REQUESTS_TEST seam
    // (./index.js) exposes this for probe-requests-reap-orphans to compare.
    get bootId() {
      return ownBootId;
    },
    // The requests.runLogs storage provider's scan and apply (5.15; ./index.js
    // registers it through ctx.retention).
    retentionProvider: Object.freeze({ scan: scanRunLogs, apply: applyRunLogs }),
    // The run-log cap and expiry this console runs with (the very values
    // the run-log writer and the provider read): the REQUESTS_TEST seam serves them
    // so probe-retention-providers pins register()'s wiring per budget preset.
    get runLogLimits() {
      return { maxBytes: runLogMaxBytes, days: runLogDays };
    },
    // The run-log writer's streams (4.12; probe-retention-providers):
    // {open, closing, ending}, all 0 once every run ended.
    get runLogStats() {
      return runLog.stats();
    },
    // Test seams (probe-requests-reap-orphans): drive one reaper pass
    // deterministically; await the boot reconcile's completion.
    _reapOrphanedRuns: reapOrphanedRuns,
    _bootReconcile: bootReconcile,
  };
}
