#!/usr/bin/env node
// Regression probe: the request runner's orphan-run recovery — the boot
// reconcile's live-port probe (bootId fence) and the periodic reaper.
//
// reconcileInterruptedRunsOnBoot touches nothing if ANOTHER instance answers
// /api/config on the live port at boot (its cross-instance safety gate). It
// used to count ANY answer — but server.js listens in the same tick
// setupRequests runs and the probe only fires after an awaited read, so on a
// normal live boot the server answered its OWN probe and every live restart
// left its in-flight runs "running" (until the reaper, ~28 min later). Now the
// answer is "self" only when it is a 200 JSON body carrying our own bootId;
// a foreign/missing bootId, non-JSON or non-200 answer skips, and only a failed
// fetch means nobody is serving. The reconcile runs while HTTP is live, so it
// must not touch work scheduled meanwhile nor sweep that work's worktree.
//
// The reaper is the backstop for whatever the boot sweep leaves (another
// instance held the port, work this process owned): on the sole serving
// instance `activeRuns` is the ground truth of what WE run, so a "running"
// record absent from it and silent past reapIdleMs is a corpse — reaped +
// auto-resumed (the FE offers no Retry on a stuck "implementing" request — it's
// gated to "failed"). It must NOT reap a live run (in activeRuns), a
// freshly-scheduled run (idle guard), or disturb a clarification block.
//
// The reaper's interval (5.26) is the plugin's ctx.timers.every("reap"):
// register() passes `timers: ctx.timers`, a recording every pins its period,
// unref, overlap guard and quiesce() cancel, and the REQUESTS=1 boot lists it
// in /api/diagnostics as requests.reap (absent with the flag blank).
//
// The reconcile resumes only what is still queued when it schedules: a request
// marked complete while its worktree sweep was out is not run again. And the
// real server.js seeds the plugin (core.bootId) with the same BOOT_ID it
// serves on /api/config — the fence above is only as good as that wiring.
//
// Instance mode (phase 1 increment 1.3): setupRequests takes `isPrimary`
// (the plugin's ctx.isPrimary: the instance mode is primary) where it compared ports. The reaper, the
// orphan sweep AND the boot reconcile run only on the primary or on an
// instance scoped by REPORT_VIEWER_WORKTREES_ROOT; the pending-restart clear
// only on the primary. A non-primary misboot sharing a state dir that holds a
// running run, whose live-port probe finds nobody, leaves the run, its
// worktree and its process alone.
//
// The console's flag (phase 0 increment 0.9): the plugin host registers the
// requests plugin only with REPORT_VIEWER_REQUESTS=1 (its manifest, phase 3
// increment 3.17; probe-lib blanks it). With =1 the real boot serves the
// console; blank, the host's stubs answer every /api/requests path (503
// plugin_disabled, the SSE 204, the stream upgrade 503), the REQUESTS_TEST seam
// included, features.requests is false, and POST /api/server/restart (core's)
// still answers, skipped off the primary.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import { bootProbeServer, check, finish, freePort, requireNeeds, tmpDir } from "../../../scripts/probe-lib.mjs";

// git on PATH (each case drives a real repo): a SKIP without it, never a FAIL.
requireNeeds(["git"]);

// The worktrees-root scope (setupRequests' worktreesRootSet) is an option
// register() fills from the WORKTREES_ROOT row: unset here, so every instance
// below is unscoped unless its case passes worktreesRootSet: true.
const { setupRequests } = await import("../server/requests.js");

const root = tmpDir("reap");
// Reaped: the fake agents and gate servers run in worktrees under it.
const stateDir = tmpDir("reap-state", { reap: true });
const worktreesRoot = path.join(stateDir, "worktrees");
const REQUESTS_DIR = path.join(stateDir, "requests");
const RUNLOGS_DIR = path.join(stateDir, "request-runs");
const REAP_IDLE_MS = 800;

function git(args, cwd = root) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function getReq(port, id) {
  const res = await fetch(`http://127.0.0.1:${port}/api/requests/${id}`);
  return (await res.json()).request;
}
async function waitForPath(file, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${file}`);
}
async function waitFor(fn, ms = 5000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(25);
  }
  throw new Error(`condition not met (last=${JSON.stringify(last)})`);
}
// Plant a request straight into the store, bypassing the API — the store reads
// the dir fresh, so this is exactly a record a prior process left behind.
function plant(req) {
  fs.writeFileSync(path.join(REQUESTS_DIR, `${req.id}.json`), JSON.stringify(req));
}
function baseReq(id, over = {}) {
  const now = new Date().toISOString();
  return {
    id,
    title: id,
    kind: "feature",
    status: "implementing",
    createdAt: now,
    updatedAt: now,
    needsRestart: false,
    thread: [],
    runs: [],
    mergedCommits: [],
    ...over,
  };
}
// Create a run log with mtime set `ageMs` in the past.
function writeRunLog(runId, ageMs) {
  const file = path.join(RUNLOGS_DIR, `${runId}.log`);
  fs.writeFileSync(file, "planted\n");
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, t, t);
}

// One raw request to a probe server, so Origin and Sec-Fetch-Site are exactly
// what the page's own same-origin fetch sends (the trust wall passes it).
function rawRequest(port, { method = "GET", urlPath, headers = {}, body = null }) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", (error) => resolve({ status: "error", text: error.message }));
    req.end(body ?? undefined);
  });
}
// A same-origin WebSocket upgrade: 101, a refusal's status, or "error" (the
// server destroyed the socket: no handler claimed the path).
function rawUpgrade(port, urlPath) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: urlPath,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        origin: `http://127.0.0.1:${port}`,
        "sec-websocket-version": "13",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
      },
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve("error"));
    req.end();
  });
}
function listenOn(app, port) {
  return new Promise((resolve, reject) => {
    const instance = app.listen(port, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
}

let server;
// Every other server the boot cases stand up (closed in finally).
const extraServers = [];
// Processes a case plants in a worktree (killed in finally if still alive).
const strays = [];
try {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(REQUESTS_DIR, { recursive: true });
  fs.mkdirSync(RUNLOGS_DIR, { recursive: true });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "probe@example.test"]);
  git(["config", "user.name", "Probe"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
  fs.writeFileSync(
    path.join(root, "server.js"),
    [
      'const http = require("node:http");',
      "const port = Number(process.env.PORT || 0);",
      // The merge gate's boot check: /api/config's plugins row has requests on.
      "const body = JSON.stringify({ plugins: [{ id: 'requests', state: 'on' }] });",
      "http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); }).listen(port, '127.0.0.1');",
      "",
    ].join("\n"),
  );
  git(["add", "tracked.txt", "server.js"]);
  git(["commit", "-m", "base"]);

  const agentReady = path.join(stateDir, "agent-ready");
  const agentRelease = path.join(stateDir, "agent-release");
  const claudeBin = path.join(stateDir, "fake-claude");
  fs.writeFileSync(
    claudeBin,
    [
      "#!/bin/sh",
      // The paths are baked in: an agent's env is childEnv's agent-run purpose
      // (config/child-env.js), the env as launched, so a name this probe set in
      // process.env after config.js loaded never reaches it.
      `touch '${agentReady}'`,
      `while [ ! -e '${agentRelease}' ]; do sleep 0.02; done`,
      'printf "feature\\n" > feature.txt',
      "git add feature.txt",
      'git commit -m "feature" >/dev/null',
      "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"{\\\"status\\\":\\\"completed\\\",\\\"summary\\\":\\\"probe feature\\\",\\\"filesTouched\\\":[\\\"feature.txt\\\"]}\",\"is_error\":false}'",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const clearGate = () => {
    for (const f of [agentReady, agentRelease]) if (fs.existsSync(f)) fs.rmSync(f);
  };

  const app = express();
  app.use(express.json());
  // The primary instance: isPrimary, so the reaper's cross-instance gate lets
  // it run.
  const requests = setupRequests({
    app,
    rootDir: root,
    stateDir,
    worktreesRoot,
    claudeBin,
    isPrimary: true,
    livePort: 1,
    reapIntervalMs: 0, // disable the auto-timer; we drive _reapOrphanedRuns by hand
    reapIdleMs: REAP_IDLE_MS,
  });
  // A misboot sharing the SAME state dir: not primary and not scoped by
  // WORKTREES_ROOT → its reaper must refuse to touch anything.
  // Its own express app is never served; we only drive its reaper by hand. Built
  // now (empty store) so its boot reconcile is a no-op.
  const misbootApp = express();
  misbootApp.use(express.json());
  const misboot = setupRequests({
    app: misbootApp,
    rootDir: root,
    stateDir,
    worktreesRoot,
    claudeBin,
    isPrimary: false,
    livePort: 1,
    reapIntervalMs: 0,
    reapIdleMs: REAP_IDLE_MS,
  });
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  const { port } = server.address();

  // ---- 1. A live run (in activeRuns) is NEVER reaped ----------------------
  clearGate();
  const liveRes = await fetch(`http://127.0.0.1:${port}/api/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "live run", body: "probe", kind: "feature" }),
  });
  const liveId = (await liveRes.json()).request.id;
  await waitForPath(agentReady); // its agent is spawned + blocked → run is in activeRuns
  await requests._reapOrphanedRuns();
  const live = await getReq(port, liveId);
  check(
    "live run in activeRuns is not reaped",
    live.status === "implementing" &&
      live.runs.length === 1 &&
      live.runs[0].status === "running",
    `status=${live.status} runs=${live.runs.map((r) => r.status)}`,
  );
  // cancel it so it never merges (kills the blocked agent)
  await fetch(`http://127.0.0.1:${port}/api/requests/${liveId}/cancel`, { method: "POST" });
  await waitFor(async () => (await getReq(port, liveId)).status === "failed");

  // ---- 2. A fresh-log orphan is spared by the idle guard ------------------
  const freshId = "req_fresh";
  const freshRun = "run_fresh";
  writeRunLog(freshRun, 0); // just written → idle < REAP_IDLE_MS
  plant(baseReq(freshId, { runs: [{ runId: freshRun, status: "running", worktree: null }] }));
  await requests._reapOrphanedRuns();
  const fresh = await getReq(port, freshId);
  check(
    "fresh-log orphan is spared by the idle guard",
    fresh.status === "implementing" && fresh.runs[0].status === "running",
    `status=${fresh.status} run=${fresh.runs[0].status}`,
  );

  // ---- 3. A clarification block is left alone -----------------------------
  const clarId = "req_clar";
  const blockedWt = path.join(stateDir, "blocked-wt");
  fs.mkdirSync(blockedWt, { recursive: true });
  plant(
    baseReq(clarId, {
      status: "clarifying",
      runs: [
        { runId: "run_blocked", status: "blocked", worktree: blockedWt, branch: "x" },
        { runId: "run_clar_stale", status: "running", worktree: null }, // no log → cold
      ],
    }),
  );
  await requests._reapOrphanedRuns();
  const clar = await getReq(port, clarId);
  check(
    "clarifying request is not auto-resumed",
    clar.status === "clarifying",
    `status=${clar.status}`,
  );
  check(
    "clarifying block's blocked run + worktree are preserved",
    clar.runs.find((r) => r.runId === "run_blocked")?.status === "blocked" &&
      fs.existsSync(blockedWt),
  );
  check(
    "a stale running sibling under a block is still reaped",
    clar.runs.find((r) => r.runId === "run_clar_stale")?.status === "interrupted",
    `stale=${clar.runs.find((r) => r.runId === "run_clar_stale")?.status}`,
  );

  // ---- 4. A cold orphan is reaped AND its request auto-resumed ------------
  clearGate();
  const orphId = "req_orphan";
  const orphRun = "run_orphan";
  writeRunLog(orphRun, 5000); // silent 5s ≫ idle grace → cold
  plant(baseReq(orphId, { runs: [{ runId: orphRun, status: "running", worktree: null }] }));
  await requests._reapOrphanedRuns();
  const afterReap = await getReq(port, orphId);
  check(
    "cold orphan run is marked interrupted",
    afterReap.runs.find((r) => r.runId === orphRun)?.status === "interrupted",
    `run=${afterReap.runs.find((r) => r.runId === orphRun)?.status}`,
  );
  // the resume was scheduled: a fresh run spawns its agent and blocks at ready
  await waitForPath(agentReady);
  const resumed = await waitFor(async () => {
    const r = await getReq(port, orphId);
    return r.runs.length >= 2 ? r : null;
  });
  check(
    "stuck request is auto-resumed with a fresh run",
    resumed.runs.length === 2 &&
      resumed.runs.some((r) => r.status === "running") &&
      resumed.status === "implementing",
    `runs=${resumed.runs.map((r) => r.status)} status=${resumed.status}`,
  );
  // let the resumed run finish → it must actually land, proving real recovery
  fs.writeFileSync(agentRelease, "go\n");
  const shipped = await waitFor(async () => {
    const r = await getReq(port, orphId);
    return r.mergedCommits?.length ? r : null;
  });
  check(
    "the auto-resumed run merges to main (real recovery, not just re-queue)",
    shipped.mergedCommits.length === 1 &&
      shipped.runs.some((r) => r.status === "merged") &&
      fs.existsSync(path.join(root, "feature.txt")),
    `merged=${shipped.mergedCommits.length} runs=${shipped.runs.map((r) => r.status)}`,
  );

  // ---- 5. A misboot sharing the state dir must NOT reap (cross-instance gate) --
  const misId = "req_misboot";
  const misRun = "run_misboot";
  writeRunLog(misRun, 5000); // cold by the idle guard — only the port gate spares it
  plant(baseReq(misId, { runs: [{ runId: misRun, status: "running", worktree: null }] }));
  await misboot._reapOrphanedRuns();
  const mis = await getReq(port, misId);
  check(
    "a misboot (not primary, unscoped) reaper refuses to touch shared state",
    mis.status === "implementing" &&
      mis.runs.find((r) => r.runId === misRun)?.status === "running",
    `status=${mis.status} run=${mis.runs.find((r) => r.runId === misRun)?.status}`,
  );

  // ---- 6–11. The boot reconcile's live-port probe (bootId fence) ---------
  // Each boot instance gets its own state + worktree root. Git prints worktree
  // paths realpath'd (/private/var/… on macOS) and the orphan sweep matches
  // them against its root, so the root must be a realpath too or the sweep
  // could never see a worktree here and the in-use case would pass vacuously.
  const bootBase = path.join(fs.realpathSync(stateDir), "boot");
  const bootReadyDir = path.join(stateDir, "boot-ready");
  fs.mkdirSync(bootReadyDir, { recursive: true });
  // The boot cases' agent: marks its worktree ready by name, holds until the
  // section releases it, then exits uncommitted (→ run failed, worktree removed).
  const bootClaude = path.join(stateDir, "fake-boot-claude");
  fs.writeFileSync(
    bootClaude,
    [
      "#!/bin/sh",
      // Baked in, as above: the agent's env never carries a late process.env name.
      `touch '${bootReadyDir}'/"$(basename "$PWD")"`,
      `while [ ! -e '${bootReadyDir}/release' ]; do sleep 0.02; done`,
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const bootDir = (name) => {
    const dir = path.join(bootBase, name);
    fs.mkdirSync(path.join(dir, "requests"), { recursive: true });
    return dir;
  };
  const plantIn = (dir, req) =>
    fs.writeFileSync(path.join(dir, "requests", `${req.id}.json`), JSON.stringify(req));
  const readIn = (dir, id) =>
    JSON.parse(fs.readFileSync(path.join(dir, "requests", `${id}.json`), "utf8"));
  const listedWorktrees = () =>
    [...git(["worktree", "list", "--porcelain"]).matchAll(/^worktree (.+)$/gm)].map((m) => m[1]);
  // A real worktree a dead run left behind (createWorktree's naming).
  const orphanWorktree = (dir, id, n) => {
    const wt = path.join(dir, "worktrees", `req-${id}-${n}`);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(["worktree", "add", "-q", "-b", `req/${id}/${n}`, wt, "main"]);
    return wt;
  };
  const runningReq = (id, wt) =>
    baseReq(id, {
      runs: [{ runId: `run_${id}`, runNumber: 1, status: "running", worktree: wt, branch: wt ? `req/${id}/1` : undefined }],
    });
  const bootInstance = (dir, port, over = {}) =>
    setupRequests({
      app: over.app || express().use(express.json()),
      rootDir: root,
      stateDir: dir,
      worktreesRoot: path.join(dir, "worktrees"),
      claudeBin: bootClaude,
      isPrimary: true,
      // The reconcile probes this server's own port (currentPort, phase 1
      // increment 1.4); livePort only names the primary in the agent prompt,
      // so it points where nothing answers.
      livePort: 1,
      currentPort: port,
      reapIntervalMs: 0,
      ...over,
    });
  const bootRequestIds = []; // [dir, id] whose resumed runs the section must drain

  // ---- 6. Same-tick listen answering our OWN bootId → the run reconciles ----
  // Today's live bug, reproduced exactly as server.js wires it: /api/config is
  // registered first, setupRequests runs, and listen() follows in the same tick.
  {
    const dir = bootDir("self");
    const id = "req_boot_self";
    const wt = orphanWorktree(dir, id, 1);
    plantIn(dir, runningReq(id, wt));
    const port = await freePort();
    const app = express();
    app.use(express.json());
    let configHits = 0;
    app.get("/api/config", (_req, res) => {
      configHits++;
      res.json({ homeDir: "/", bootId: "boot-self" });
    });
    const instance = bootInstance(dir, port, { app, bootId: "boot-self" });
    extraServers.push(app.listen(port, "127.0.0.1")); // same tick, no await
    await instance._bootReconcile;
    const after = readIn(dir, id);
    check(
      "same-tick listen + own bootId: the probe was answered by this process",
      configHits === 1,
      `configHits=${configHits}`,
    );
    check(
      "same-tick listen + own bootId: the interrupted run reconciles",
      after.runs[0].status === "interrupted" && Boolean(after.runs[0].endedAt),
      `run=${after.runs[0].status}`,
    );
    check(
      "same-tick listen + own bootId: the dead run's worktree is removed",
      !fs.existsSync(wt) && !listedWorktrees().includes(wt),
    );
    check(
      "same-tick listen + own bootId: the request is resumed",
      after.thread.some((t) => /Resuming automatically after a server restart/.test(t.text)),
      `status=${after.status}`,
    );
    await waitForPath(path.join(bootReadyDir, `req-${id}-2`), 15000);
    bootRequestIds.push([dir, id]);
  }

  // ---- 7. Nothing on the port (connection refused) → the run reconciles ----
  {
    const dir = bootDir("refused");
    const id = "req_boot_refused";
    // "failed" + a stale running run: reconciled but not resumed (no agent).
    plantIn(dir, { ...runningReq(id, null), status: "failed" });
    const instance = bootInstance(dir, await freePort(), { bootId: "boot-refused" });
    await instance._bootReconcile;
    const after = readIn(dir, id);
    check(
      "nothing serving the live port (refused): the run reconciles",
      after.runs[0].status === "interrupted" && after.status === "failed",
      `run=${after.runs[0].status} status=${after.status}`,
    );
  }

  // ---- 8–11. Another instance answers → touch nothing ----------------------
  // A misboot sharing the live state dir (doomed to EADDRINUSE, so it never
  // listens): whatever answers the port owns these runs unless it is provably us.
  {
    const dir = bootDir("other");
    const id = "req_boot_other";
    const wt = orphanWorktree(dir, id, 1);
    plantIn(dir, runningReq(id, wt));
    const answers = [
      ["a foreign bootId", "boot-other", (res) => res.json({ bootId: "someone-else" })],
      // No bootId on either side: an old server vs an instance built without
      // one — undefined must never equal undefined.
      ["a missing bootId (and none passed in)", undefined, (res) => res.json({ homeDir: "/" })],
      ["a non-JSON 200", "boot-other", (res) => res.type("text/plain").send("ok")],
      ["a non-200", "boot-other", (res) => res.status(404).type("text/plain").send("Cannot GET")],
    ];
    for (const [label, bootId, answer] of answers) {
      const stub = express();
      let hits = 0;
      stub.get("/api/config", (_req, res) => {
        hits++;
        answer(res);
      });
      const port = await freePort();
      extraServers.push(await listenOn(stub, port));
      const instance = bootInstance(dir, port, bootId ? { bootId } : {});
      await instance._bootReconcile;
      const after = readIn(dir, id);
      check(
        `another instance answers with ${label}: the run is left alone`,
        hits === 1 &&
          after.status === "implementing" &&
          after.runs[0].status === "running" &&
          fs.existsSync(wt) &&
          listedWorktrees().includes(wt),
        `hits=${hits} status=${after.status} run=${after.runs[0].status} wt=${fs.existsSync(wt)}`,
      );
    }
  }

  // ---- 12. A run scheduled DURING the reconcile keeps its worktree --------
  // HTTP is live while the reconcile works. Hold its probe answer, file a new
  // request meanwhile (its run creates req-<id>-1 and starts its agent), then
  // let the reconcile finish: it must skip that request AND its orphan sweep
  // must not remove that worktree.
  {
    const dir = bootDir("race");
    const orphanId = "req_race_orphan";
    plantIn(dir, runningReq(orphanId, null));
    const port = await freePort();
    const app = express();
    app.use(express.json());
    let markHit;
    const configHit = new Promise((resolve) => (markHit = resolve));
    let releaseConfig;
    const configReleased = new Promise((resolve) => (releaseConfig = resolve));
    app.get("/api/config", async (_req, res) => {
      markHit();
      await configReleased;
      res.json({ bootId: "boot-race" });
    });
    const instance = bootInstance(dir, port, {
      app,
      bootId: "boot-race",
      bootProbeTimeoutMs: 60000, // the hold below, not the timeout, decides
    });
    extraServers.push(app.listen(port, "127.0.0.1"));
    await configHit;
    const created = await fetch(`http://127.0.0.1:${port}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "mid-reconcile", body: "probe", kind: "feature" }),
    });
    const newId = (await created.json()).request.id;
    await waitForPath(path.join(bootReadyDir, `req-${newId}-1`), 15000);
    const newWt = path.join(dir, "worktrees", `req-${newId}-1`);
    const sweepRoot = path.resolve(path.join(dir, "worktrees"));
    check(
      "mid-reconcile run's worktree is a candidate the orphan sweep would remove",
      listedWorktrees().some((p) => p === newWt && path.dirname(path.resolve(p)) === sweepRoot),
      `listed=${listedWorktrees().map((p) => path.basename(p)).join(",")}`,
    );
    releaseConfig();
    await instance._bootReconcile;
    const fresh = readIn(dir, newId);
    check(
      "a run scheduled during the reconcile keeps its worktree",
      fs.existsSync(newWt) && listedWorktrees().includes(newWt),
    );
    check(
      "a run scheduled during the reconcile is left running",
      fresh.status === "implementing" && fresh.runs.length === 1 && fresh.runs[0].status === "running",
      `status=${fresh.status} runs=${fresh.runs.map((r) => r.status)}`,
    );
    const orphan = readIn(dir, orphanId);
    check(
      "the pre-existing orphan in the same reconcile is still reconciled",
      orphan.runs[0].status === "interrupted",
      `run=${orphan.runs[0].status}`,
    );
    await waitForPath(path.join(bootReadyDir, `req-${orphanId}-2`), 15000);
    bootRequestIds.push([dir, newId], [dir, orphanId]);
  }

  // ---- 13. A request completed while the reconcile sweeps is not resumed ----
  // The reconcile queues each interrupted request, then awaits its worktree
  // sweep (git) before scheduling them. Hold that sweep's last git step (a PATH
  // shim parks `git worktree prune`), mark one queued request complete
  // meanwhile, then let it finish: only the untouched sentinel may run.
  {
    const dir = bootDir("resume-race");
    const racedId = "req_resume_raced";
    const sentinelId = "req_resume_sentinel";
    plantIn(dir, runningReq(racedId, null));
    plantIn(dir, runningReq(sentinelId, null));
    const hold = path.join(stateDir, "git-hold");
    const shimDir = path.join(stateDir, "git-shim");
    fs.mkdirSync(shimDir, { recursive: true });
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(shimDir, "git"),
      [
        "#!/bin/sh",
        `if [ "$1 $2" = "worktree prune" ] && [ -e '${hold}.armed' ]; then`,
        `  touch '${hold}.waiting'`,
        "  i=0",
        `  while [ ! -e '${hold}.release' ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done`,
        "fi",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${shimDir}${path.delimiter}${savedPath}`;
    fs.writeFileSync(`${hold}.armed`, "");
    try {
      const port = await freePort();
      const app = express();
      app.use(express.json());
      app.get("/api/config", (_req, res) => res.json({ bootId: "boot-resume-race" }));
      const instance = bootInstance(dir, port, { app, bootId: "boot-resume-race" });
      extraServers.push(app.listen(port, "127.0.0.1"));
      await waitForPath(`${hold}.waiting`, 15000);
      const completed = await fetch(`http://127.0.0.1:${port}/api/requests/${racedId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ complete: true }),
      });
      fs.writeFileSync(`${hold}.release`, "");
      await instance._bootReconcile;
      // The sentinel's resumed agent proves the reconcile scheduled; the raced
      // request's would have started alongside it (no run queue between them).
      await waitForPath(path.join(bootReadyDir, `req-${sentinelId}-2`), 15000);
      bootRequestIds.push([dir, sentinelId]);
      await sleep(500);
      const raced = readIn(dir, racedId);
      check(
        "a request completed during the reconcile's sweep is not resumed",
        completed.status === 200 &&
          raced.status === "complete" &&
          raced.runs.length === 1 &&
          !fs.existsSync(path.join(bootReadyDir, `req-${racedId}-2`)),
        `complete=${completed.status} status=${raced.status} runs=${raced.runs.map((r) => r.status)} ` +
          `agent=${fs.existsSync(path.join(bootReadyDir, `req-${racedId}-2`))}`,
      );
      if (raced.status !== "complete") bootRequestIds.push([dir, racedId]);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(`${hold}.armed`, { force: true });
      fs.writeFileSync(`${hold}.release`, "");
    }
  }

  // ---- 14. A non-primary misboot reconciles nothing, even with nobody home --
  // The class the reconcile's isPrimary gate exists for: an instance that is
  // not primary and not scoped by REPORT_VIEWER_WORKTREES_ROOT shares this
  // state dir, and its probe of the live port finds NOBODY (the live server
  // down mid-restart, or slow): before the gate, "none" meant "the runs are
  // orphans" and it interrupted the run, removed its worktree and SIGKILLed
  // the process rooted there. The same state then booted by a scoped instance
  // proves the fixture is one a reconcile does tear down.
  {
    const dir = bootDir("not-primary");
    const id = "req_not_primary";
    const pendingId = "req_not_primary_pending";
    const wt = orphanWorktree(dir, id, 1);
    plantIn(dir, runningReq(id, wt));
    plantIn(dir, baseReq(pendingId, { status: "needs-restart", needsRestart: true }));
    // A process rooted in the run's worktree: the agent's background job the
    // stray sweep kills (own process group, no tty). Its argv names the
    // worktree, so the finally's pkill -f <stateDir> reaps it too.
    const stray = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", wt], {
      cwd: wt,
      detached: true,
      stdio: "ignore",
    });
    strays.push(stray);
    const strayExit = new Promise((resolve) => stray.once("exit", resolve));
    const strayAlive = () => stray.exitCode === null && stray.signalCode === null;
    await sleep(200); // let it chdir + settle so lsof sees its cwd
    const deadPort = await freePort(); // nothing answers: the probe would read "none"
    const misbootInstance = bootInstance(dir, deadPort, { isPrimary: false, bootId: "boot-not-primary" });
    await misbootInstance._bootReconcile;
    await misbootInstance._reapOrphanedRuns();
    await sleep(300);
    const after = readIn(dir, id);
    check(
      "non-primary + unscoped + nobody on the live port: the running run is left alone",
      after.status === "implementing" && after.runs.length === 1 && after.runs[0].status === "running" &&
        !after.thread.some((t) => /Resuming automatically/.test(t.text)),
      `status=${after.status} runs=${after.runs.map((r) => r.status)}`,
    );
    check(
      "non-primary + unscoped: the run's worktree is left alone",
      fs.existsSync(wt) && listedWorktrees().includes(wt),
    );
    check("non-primary + unscoped: the process rooted in the worktree is left alive", strayAlive());
    check(
      "non-primary: a pending restart is not cleared (only the primary ships)",
      readIn(dir, pendingId).needsRestart === true && readIn(dir, pendingId).status === "needs-restart",
    );

    // Control: the same state under an instance scoped by WORKTREES_ROOT (a dev
    // boot) does reconcile it, so the checks above are not vacuous.
    const scoped = bootInstance(dir, deadPort, { isPrimary: false, worktreesRootSet: true, bootId: "boot-scoped" });
    await scoped._bootReconcile;
    const killed = await Promise.race([strayExit.then(() => true), sleep(5000).then(() => false)]);
    const reconciled = readIn(dir, id);
    check(
      "control: a scoped (REPORT_VIEWER_WORKTREES_ROOT) instance reconciles the same run and removes its worktree",
      reconciled.runs[0].status === "interrupted" && !fs.existsSync(wt) && !listedWorktrees().includes(wt),
      `run=${reconciled.runs[0].status} wt=${fs.existsSync(wt)}`,
    );
    check("control: ... and kills the process rooted there", killed && !strayAlive());
    check(
      "control: a scoped instance that is not primary still never clears a pending restart",
      readIn(dir, pendingId).needsRestart === true,
    );
    await waitForPath(path.join(bootReadyDir, `req-${id}-2`), 15000);
    bootRequestIds.push([dir, id]);

    // The primary clears it (clearPendingRestartsOnBoot runs unawaited).
    const shipDir = bootDir("primary-ship");
    plantIn(shipDir, baseReq(pendingId, { status: "needs-restart", needsRestart: true }));
    const primary = bootInstance(shipDir, deadPort, { isPrimary: true, bootId: "boot-primary-ship" });
    await primary._bootReconcile;
    const shipped = await waitFor(() => {
      const req = readIn(shipDir, pendingId);
      return req.needsRestart === false ? req : null;
    });
    check("primary: a pending restart is cleared on boot", shipped.status === "merged", `status=${shipped.status}`);
  }

  // ---- 14b. The reaper is the plugin's every("reap") timer (5.26) -----------
  // A recording ctx.timers.every: a positive reapIntervalMs registers "reap"
  // once at that period, unref'd (no options); a tick hands every() the pass's
  // promise, which resolves, and an overlapping tick starts nothing; quiesce()
  // cancels it. reapIntervalMs 0 registers nothing. Non-primary and unscoped,
  // so neither the boot reconcile nor a pass touches anything.
  {
    const registered = [];
    let cancels = 0;
    const timers = {
      every: (name, ms, fn, options) => {
        registered.push({ name, ms, fn, unref: options?.unref !== false });
        return () => {
          cancels += 1;
        };
      },
    };
    const timed = bootInstance(bootDir("reap-timer"), 1, { isPrimary: false, reapIntervalMs: 1234, timers });
    await timed._bootReconcile;
    check(
      "the reaper: ctx.timers.every(\"reap\", reapIntervalMs) once, unref'd",
      registered.length === 1 && registered[0].name === "reap" && registered[0].ms === 1234 && registered[0].unref,
      JSON.stringify(registered.map(({ name, ms, unref }) => [name, ms, unref])),
    );
    const tick = registered[0].fn();
    const overlap = registered[0].fn();
    let settled = "pending";
    await Promise.resolve(tick).then(() => { settled = "resolved"; }, () => { settled = "rejected"; });
    check(
      "a reaper tick hands every() the pass's promise (resolved); one while it runs starts nothing",
      typeof tick?.then === "function" && settled === "resolved" && overlap === undefined,
      JSON.stringify({ settled, overlap: typeof overlap }),
    );
    await timed.quiesce();
    check("quiesce() cancels the reaper", cancels === 1, `cancels=${cancels}`);
    const off = bootInstance(bootDir("reap-timer-off"), 1, { isPrimary: false, reapIntervalMs: 0, timers });
    await off._bootReconcile;
    check("reapIntervalMs 0: no reaper timer", registered.length === 1, `registered=${registered.length}`);
  }

  // ---- 15. register() wires setupRequests with the bootId /api/config serves --
  // The fence is only as good as that wiring: a server whose requests module
  // held another id would treat every boot's own answer as a foreign instance.
  // Its instance wiring is a SOURCE check: server.js seeds core.bootId and
  // core.port, register() passes them on with `isPrimary: ctx.isPrimary` and
  // the prompt's literal `livePort: 3777` (case 14's gates are only as good as
  // those arguments; that the reconcile probes currentPort is pinned by
  // bootInstance's livePort 1 above). Restart is core's (server.js), skipped
  // off the primary: 16 posts to it only on a probe-mode boot under a
  // fictional label, after proving the mode.
  {
    const strip = (text) => text.replace(/\/\/[^\n]*/g, "");
    const serverSource = strip(fs.readFileSync(new URL("../../../server.js", import.meta.url), "utf8"));
    const registerSource = strip(fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8"));
    const at = registerSource.indexOf("setupRequests({");
    let callText = "";
    if (at >= 0) {
      const body = registerSource.slice(at + "setupRequests(".length);
      let depth = 0;
      for (let i = 0; i < body.length; i += 1) {
        if (body[i] === "{") depth += 1;
        else if (body[i] === "}" && --depth === 0) {
          callText = body.slice(0, i + 1);
          break;
        }
      }
    }
    check(
      "register(): setupRequests gets isPrimary: ctx.isPrimary, the prompt's livePort: 3777, the reconcile's currentPort: port and bootId (core.port, core.bootId)",
      /\bisPrimary:\s*ctx\.isPrimary\s*,/.test(callText) && /\blivePort:\s*3777\s*,/.test(callText) &&
        /\bcurrentPort:\s*port\s*,/.test(callText) && /\bbootId\s*,/.test(callText) &&
        /const port = ctx\.services\.get\("core\.port"\);/.test(registerSource) &&
        /const bootId = ctx\.services\.get\("core\.bootId"\);/.test(registerSource),
      callText ? callText.replace(/\s+/g, " ").slice(0, 400) : "no setupRequests({ call in register()",
    );
    check(
      "server.js seeds the plugin host with core.bootId: BOOT_ID and core.port: PORT",
      /"core\.bootId":\s*BOOT_ID\b/.test(serverSource) && /"core\.port":\s*PORT\b/.test(serverSource),
    );
    check(
      "register(): setupRequests gets timers: ctx.timers (the reaper's every, 5.26)",
      /\btimers:\s*ctx\.timers\s*,/.test(callText),
      callText ? callText.replace(/\s+/g, " ").slice(0, 400) : "no setupRequests({ call in register()",
    );
  }
  {
    // The console is the owner's opt-in (phase 0 increment 0.9): probe-lib
    // blanks the flag, so this boot passes =1. The label is fictional (a
    // probe server otherwise reads the live one from .env.local): case 16's
    // Restart POST then has two refusals, the probe mode and an unsupervised
    // label, before any preflight or kickstart.
    const harness = await bootProbeServer({
      env: {
        REPORT_VIEWER_REQUESTS: "1", REPORT_VIEWER_REQUESTS_TEST: "1",
        SCRIPTORIUM_SERVICE_LABEL: "local.scriptorium-probe.none",
      },
    });
    try {
      const base = `http://127.0.0.1:${harness.port}`;
      const lastFeatureLine = () =>
        harness.logs().split("\n").filter((line) => line.startsWith("[features] ")).at(-1) || "";
      const readIds = async () => {
        const config = await (await fetch(`${base}/api/config`)).json();
        const requests = await (await fetch(`${base}/api/requests/_test/boot-id`)).json();
        return { served: config.bootId, own: requests.bootId };
      };
      const first = await readIds();
      await harness.restart();
      const second = await readIds();
      check(
        "the requests boot reconcile's id is the bootId /api/config serves",
        typeof first.served === "string" &&
          first.served.length > 0 &&
          first.own === first.served &&
          second.own === second.served,
        JSON.stringify({ first, second }),
      );
      check("the bootId changes on every boot", second.served !== first.served, JSON.stringify({ first, second }));
      {
        const config = await (await fetch(`${base}/api/config`)).json();
        const list = await rawRequest(harness.port, { urlPath: "/api/requests" });
        const stream = await rawUpgrade(harness.port, "/api/requests/req_flag_probe/stream");
        const plugin = (await (await fetch(`${base}/api/plugins`)).json()).plugins?.find((row) => row.id === "requests");
        check(
          "REQUESTS=1: the requests plugin serves the console (on and running; GET /api/requests 200, the stream upgrade 101)",
          plugin?.state === "on" && plugin?.status === "running" &&
            list.status === 200 && Array.isArray(JSON.parse(list.text).requests) && stream === 101,
          `plugin=${plugin?.state}/${plugin?.status} list=${list.status} stream=${stream}`,
        );
        check(
          "REQUESTS=1: features.requests is on(env=1)",
          config.features?.requests === true && lastFeatureLine().startsWith("[features] requests=on(env=1) "),
          `${config.features?.requests} ${lastFeatureLine().slice(0, 120)}`,
        );
        const timers = (await (await fetch(`${base}/api/diagnostics`)).json()).timers || [];
        const reap = timers.filter((timer) => timer.name === "requests.reap");
        check(
          "REQUESTS=1: /api/diagnostics timers lists the reaper once, as requests.reap at the 3 min default (5.26)",
          reap.length === 1 && reap[0].everyMs === 180000,
          JSON.stringify(timers.map((timer) => [timer.name, timer.everyMs])),
        );
      }

      // ---- 16. The flag blank: the host's stubs, never the console ----------
      // The same state dir, the REQUESTS_TEST seam still set: the plugin is
      // off, so its paths get the host's stubs (an old tab's EventSource 204
      // stops for good). Restart (a same-origin JSON POST, so the trust wall
      // passes it) is core's and still mounted: a probe instance answers
      // skipped, never a preflight or a kickstart. The POST goes out only once
      // /api/config proves the probe mode.
      await harness.restart({ REPORT_VIEWER_REQUESTS: "" });
      const config = await (await fetch(`${base}/api/config`)).json();
      const plugin = (await (await fetch(`${base}/api/plugins`)).json()).plugins?.find((row) => row.id === "requests");
      check(
        "REQUESTS blank: features.requests is off(default) and the requests plugin is off",
        config.features?.requests === false && lastFeatureLine().startsWith("[features] requests=off(default) ") &&
          plugin?.state === "off",
        `${config.features?.requests} plugin=${plugin?.state} ${lastFeatureLine().slice(0, 120)}`,
      );
      const offTimers = (await (await fetch(`${base}/api/diagnostics`)).json()).timers || [];
      check(
        "REQUESTS blank: no requests.reap timer",
        Array.isArray(offTimers) && !offTimers.some((timer) => timer.name === "requests.reap"),
        JSON.stringify(offTimers.map((timer) => timer.name)),
      );
      const gets = {};
      for (const urlPath of ["/api/requests", "/api/requests/req_flag_probe", "/api/requests/_test/boot-id"]) {
        const answer = await rawRequest(harness.port, { urlPath });
        let code = null;
        try {
          code = JSON.parse(answer.text).error?.code ?? null;
        } catch {}
        gets[urlPath] = `${answer.status} ${code}`;
      }
      check(
        "REQUESTS blank: every console GET answers the host's 503 plugin_disabled (the list, a request, the REQUESTS_TEST seam)",
        Object.values(gets).every((got) => got === "503 plugin_disabled"),
        JSON.stringify(gets),
      );
      const events = await rawRequest(harness.port, { urlPath: "/api/requests/events", headers: { accept: "text/event-stream" } });
      check("REQUESTS blank: the change stream answers 204 (an EventSource stops)", events.status === 204, `events=${events.status}`);
      const stream = await rawUpgrade(harness.port, "/api/requests/req_flag_probe/stream");
      check("REQUESTS blank: the requests stream upgrade is refused 503", stream === 503, `upgrade=${stream}`);
      if (config.instance?.mode === "probe") {
        const restart = await rawRequest(harness.port, {
          method: "POST",
          urlPath: "/api/server/restart",
          headers: {
            origin: base,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        });
        let body = null;
        try {
          body = JSON.parse(restart.text);
        } catch {}
        check(
          "REQUESTS blank: POST /api/server/restart is core's and still answers, skipped on a probe instance",
          restart.status === 200 && body?.ok === false && body?.skipped === true &&
            String(body?.reason).startsWith("Restart only applies to the primary instance"),
          `restart=${restart.status} ${restart.text.slice(0, 160)}`,
        );
      } else {
        check("REQUESTS blank: the boot is a probe instance before the Restart POST (not sent)", false, JSON.stringify(config.instance));
      }
    } finally {
      await harness.shutdown();
    }
  }

  // Drain: release every boot-case agent; each exits uncommitted, so its run
  // fails and executeRun removes its worktree — nothing left for teardown.
  fs.writeFileSync(path.join(bootReadyDir, "release"), "go\n");
  for (const [dir, id] of bootRequestIds) {
    await waitFor(() => readIn(dir, id).status === "failed", 15000);
  }
} catch (error) {
  check("probe ran to completion", false, error.stack || error.message);
} finally {
  await new Promise((resolve) => server?.close(resolve) || resolve());
  await Promise.all(extraServers.map((srv) => new Promise((resolve) => srv.close(() => resolve()))));
  for (const child of strays) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
  // Backstop (Hard rule): reap+auto-resume may leave an agent child spinning
  // under our unique state dir in its own process group (it survives the server
  // close). pkill -f <stateDir> matches its command line before we rm the dir.
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", stateDir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  fs.rmSync(stateDir, { recursive: true, force: true });
}

finish("probe-requests-reap-orphans");
