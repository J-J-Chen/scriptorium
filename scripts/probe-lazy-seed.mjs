// Regression probe: lazy mirror seeding + bounded background parsing (item 10).
//
// Before item 10 every restored mirror seeded at boot: each dead or exited
// session parsed its whole transcript tail, and every live HISTORY splice
// parsed at once (~20s of event-loop stall on a 100-session inventory). Now a
// dead, exited or version-blocked mirror stays DORMANT until a viewer connects
// (seeded in the connect handler), a decision read asks (mirrorForRead with
// seed:true) or a respawn needs the fresh-shell reset; background parses are
// bounded by mirror-seed-budget.js. Two harnesses:
//
// H1 (lazy policy, promotion, every viewer-waiter branch), one measured boot:
//  - A1/A2: dead and exited mirrors stay dormant at boot (no restore seeds, the
//    16 MB dead session never parsed); the boot mark counts them;
//  - A3/A3b: a pending-done confirmation on a not-yet-spliced live session
//    provably ran and waits for its splice (its re-arm count) instead of
//    reading a blank grid, then resolves;
//  - A8: viewer-first on an unverdicted dead daemon (respawn seeds + resets);
//  - A9: a viewer waiting through a demand attach that ends in an exit record;
//  - A10: a live splice with frames queued during the hold (counted on that
//    session): no frame is lost or delivered twice (the coalesced
//    release-before-start path);
//  - A4-A6: mirrorForRead is null while unseeded, seed:true promotes, and the
//    real confirmation seeds a dormant mirror through the accessor;
//  - A7: four simultaneous connect promotions; A11: exited promotions;
//  - A12: closing a session mid-parse releases its demand slot;
//  - A13: the restore pool's accounting identity and the seed chain mark
//    (maxGranted, the background-token K bound; maxActive also counts forced
//    read seeds);
//  - A14: a source tripwire (no grid read or mirror binding outside the
//    mirror owners, in any server module: mirror-tripwire.mjs), plugins'
//    server modules included (a fixture checkout);
//  - A15: nothing seeds once shutdown has begun (I6).
// H2 (budget oracles and the kill switch): six live sessions whose HISTORYs
// reach the server together + three dead ones. A16 at most K=2 mirrors parse
// at once (the implementation-free parse counter) while the bound was provably
// reached (two tokens held, a HISTORY held back), pool priority order; A17
// the knob is the cause (0 = unbounded parses ≥3 at once); A18
// REPORT_VIEWER_LAZY_SEED=0 restores eager seeding; A19 a seed that throws
// serves the raw tail plus the reset.
//
// Isolated servers on temp state dirs; probe-lib's shutdown() pkills each one.
// Every helper process carries its harness state dir in its argv.
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootProbeServer,
  captureReplay,
  check,
  checkCleanFirstSnapshot,
  connectTerminal,
  finish,
  maxOf,
  minOf,
  missingFromRange,
  primeDeadTuiSession,
  renderThrough,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";
import { DIRECT_READ, directReads, staleHelperFiles } from "./mirror-tripwire.mjs";
import { FRESH_SHELL_TERMINAL_RESET } from "../transcript-lib.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HANDSHAKE_IDLE_MS = 20000;
const OUTCOMES = ["attached", "demandAttached", "deadDormant", "deadSeeded", "exited", "blocked", "dropped"];

async function getJson(harness, route) {
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function postJson(harness, route, body) {
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function mirrorStats(harness) {
  return (await getJson(harness, "/api/tasks/_test/mirror-stats")).body;
}

function mirrorOf(stats, id) {
  return (stats?.sessions || []).find((session) => session.id === id) || null;
}

async function waitForStats(harness, predicate, timeoutMs = 8000, everyMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let stats = null;
  for (;;) {
    stats = await mirrorStats(harness);
    if (predicate(stats)) return stats;
    if (Date.now() > deadline) return stats;
    await sleep(everyMs);
  }
}

async function terminalSummary(harness, id) {
  const { body } = await getJson(harness, "/api/terminals");
  return (body?.terminals || []).find((terminal) => terminal.id === id) || null;
}

async function waitForHostPid(harness, id, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const summary = await terminalSummary(harness, id);
    if (summary?.hostPid) return summary.hostPid;
    if (Date.now() > deadline) return null;
    await sleep(50);
  }
}

async function waitForReady(client, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!client.ready) {
    if (Date.now() > deadline) throw new Error("no ready message received");
    await sleep(5);
  }
}

async function waitForMessage(client, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const index = client.allMessages.findIndex(predicate);
    if (index >= 0) return index;
    if (Date.now() > deadline) return -1;
    await sleep(25);
  }
}

async function waitForLog(harness, from, pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pattern.test(harness.logs().slice(from))) return true;
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
}

// `[boot] <label> t+…ms wall=… key=value…` lines for one label, since `from`.
function bootMarks(harness, from, label) {
  return harness
    .logs()
    .slice(from)
    .split("\n")
    .filter((line) => line.startsWith(`[boot] ${label} t+`));
}

function markFields(line) {
  const fields = {};
  for (const match of (line || "").matchAll(/ (\w+)=([\w.-]+)/g)) fields[match[1]] = Number(match[2]);
  return fields;
}

function identityHolds(fields) {
  return (
    fields.retrying === 0 &&
    OUTCOMES.reduce((sum, key) => sum + (fields[key] || 0), 0) === fields.sessions
  );
}

function transcriptPath(harness, id) {
  return path.join(harness.stateDir, "transcripts", `${id}.log`);
}

function transcriptSize(harness, id) {
  try {
    return fsSync.statSync(transcriptPath(harness, id)).size;
  } catch {
    return 0;
  }
}

// Output large enough to matter is produced with no viewer attached (the
// probe never pays for it over the socket); wait until it is on disk.
async function waitForTranscript(harness, id, minBytes, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let stableSince = Date.now();
  for (;;) {
    const size = transcriptSize(harness, id);
    if (size !== last) {
      last = size;
      stableSince = Date.now();
    } else if (size >= minBytes && Date.now() - stableSince >= 300) {
      return size;
    }
    if (Date.now() > deadline) return size;
    await sleep(100);
  }
}

// Type a command into a session (waiting for its prompt first), optionally wait
// for its output, then detach.
async function runInSession(harness, id, command, waitFor = null) {
  const viewer = await connectTerminal(harness.port, id);
  await viewer.settle(600, 10000);
  viewer.send(`${command}\r`);
  if (waitFor) await viewer.waitFor(waitFor, 10000);
  else await sleep(150);
  viewer.close();
  return viewer;
}

function editRegistry(harness, edits) {
  const file = path.join(harness.stateDir, "terminals.json");
  const registry = JSON.parse(fsSync.readFileSync(file, "utf8"));
  for (const entry of registry.terminals || []) edits[entry.id]?.(entry);
  fsSync.writeFileSync(file, JSON.stringify(registry, null, 2));
}

function registryEntry(harness, id) {
  try {
    const registry = JSON.parse(fsSync.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"));
    return (registry.terminals || []).find((entry) => entry.id === id) || null;
  } catch {
    return null;
  }
}

// A persisted pending-done confirmation, as a Stop hook ACKed just before the
// restart would leave it (no agentResume: providerExitProven stays false, so
// the confirmation's grid read runs).
function pendingDone(entry) {
  entry.agentDonePendingAt = Date.now() - 10000;
  entry.activity = { ...entry.activity, kind: "claude", command: "claude", state: "idle" };
  entry.agentResume = null;
}

function writeExitRecord(harness, id, exitCode) {
  fsSync.writeFileSync(
    path.join(harness.stateDir, "ptyhost", `${id}.exit.json`),
    JSON.stringify({
      exitCode,
      signal: null,
      exitedAt: new Date().toISOString(),
      totalWritten: transcriptSize(harness, id),
    }),
  );
}

function killQuietly(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

// Boot with the pool's HISTORYs in hand at once. The daemons stay stopped
// across the boot, so the pool's four handshakes connect and wait. Then the
// server is stopped, a decoy request wakes its parked kevent (a stopped
// process's wakeup collects only the event that woke it, and a HISTORY there
// would parse alone before the rest were read), and the daemons answer; its
// next poll turn reads every HISTORY together. Each must fit one 8 KiB
// AF_UNIX buffer: a multi-MB HISTORY trickles in a buffer per poll turn,
// starved behind every 1 MiB parse slice, so big histories arrive one parse
// apart whatever the bound.
async function startWithHistoriesTogether(harness, pids, env = {}) {
  for (const pid of pids) {
    killQuietly(pid, "SIGSTOP");
    stoppedPids.add(pid);
  }
  await harness.start(env);
  await sleep(800); // the pool's argv checks and connects
  const serverPid = harness.proc.pid;
  stoppedPids.add(serverPid);
  killQuietly(serverPid, "SIGSTOP");
  await sleep(50);
  const decoy = getJson(harness, "/api/config").catch(() => null);
  await sleep(100);
  for (const pid of pids) {
    killQuietly(pid, "SIGCONT");
    stoppedPids.delete(pid);
  }
  await sleep(300);
  killQuietly(serverPid, "SIGCONT");
  stoppedPids.delete(serverPid);
  await decoy;
}

// SIGTERM the server and resolve once it exited.
function sigtermAndAwaitExit(harness) {
  const proc = harness.proc;
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  proc.kill("SIGTERM");
  return exited.then((code) => {
    if (harness.proc === proc) harness.proc = null;
    return code;
  });
}

function shutdownLine(text) {
  const lines = text.split("\n").filter((line) => line.startsWith("[shutdown] exit="));
  const line = lines[lines.length - 1] || "";
  const fields = {};
  for (const match of line.matchAll(/(\w+)=(\S+)/g)) fields[match[1]] = match[2];
  return { line, fields };
}

function countMatches(text, re) {
  return [...text.matchAll(re)].length;
}

const startedAt = Date.now();
const stoppedPids = new Set();
const helperPids = new Set();
const harnesses = [];

try {
  // ===========================================================================
  // H1: lazy policy, promotion, every waiter branch
  // ===========================================================================
  console.log("H1: lazy policy, promotion, waiter branches");
  const h1 = await bootProbeServer({
    env: {
      REPORT_VIEWER_TASKS_TEST: "1",
      // Dbig's >16 MB transcript needs the pre-5.13 30 MiB tail (5.13's
      // default trims at 15 MiB).
      REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: String(30 * 1024 * 1024),
    },
  });
  harnesses.push(h1);

  // Setup, in this registry order: Tx exited (persisted) first. A11 expects
  // whatever exit code this boot persisted.
  const Tx = await h1.createTerminal();
  let txExitCode = null;
  {
    const viewer = await connectTerminal(h1.port, Tx.id);
    await viewer.settle(600, 10000);
    viewer.send("echo TX''-HISTORY; exit 3\r");
    txExitCode = viewer.allMessages[await waitForMessage(viewer, (m) => m.type === "exit")]?.exitCode;
    viewer.close();
  }

  const names = [
    "D1", "Dseam", "Dpd", "Dview", "Dc1", "Dc2", "Dc3", "Dbig",
    "Xrec", "Lpd", "Dfirst", "Xwait", "Ltick", "Xpool",
  ];
  const T = {};
  for (const name of names) T[name] = await h1.createTerminal();
  check(
    "H1 setup: fourteen live ptyhost sessions",
    names.every((name) => T[name].host === "ptyhost" && T[name].hostPid),
  );
  const marker = (name) => `${name.toUpperCase()}-HISTORY`;
  const deadNames = ["D1", "Dseam", "Dpd", "Dview", "Dc1", "Dc2", "Dc3", "Dbig", "Dfirst"];
  // Dbig: ~18 MB of history (its parse outlasts an HTTP round trip by far).
  await runInSession(h1, T.Dbig.id, "seq -f 'BIG-%07g' 1 1400000");
  const bigBytes = await waitForTranscript(h1, T.Dbig.id, 16 * 1024 * 1024);
  check("H1 setup: Dbig carries a >16 MB transcript", bigBytes > 16 * 1024 * 1024, `${bigBytes} bytes`);
  await Promise.all(deadNames.map((name) => primeDeadTuiSession(h1, T[name].id, marker(name))));
  for (const name of ["Lpd", "Xwait", "Xpool", "Xrec"]) {
    await runInSession(h1, T[name].id, `echo ${marker(name).replace("-", "''-")}`, new RegExp(marker(name)));
  }
  await runInSession(h1, T.Ltick.id, "i=0; while :; do printf 'TICK-%06d\\n' $((i++)); sleep 0.005; done");
  // Xrec exits while the server is down: its daemon leaves an exit record.
  await runInSession(h1, T.Xrec.id, "sleep 1; exit 7");
  await h1.stop();
  for (const name of deadNames) killQuietly(T[name].hostPid, "SIGKILL"); // no exit records, like a reboot
  for (const name of ["Lpd", "Xwait", "Xpool"]) {
    process.kill(T[name].hostPid, "SIGSTOP");
    stoppedPids.add(T[name].hostPid);
  }
  // Dfirst: dead, but its pidfile names a live process whose argv lacks the
  // daemon socket: not dead-certain (rank 3, parked behind Lpd), and the async
  // argv check says dead.
  const helper = spawn(process.execPath, ["-e", "setInterval(()=>{},1e9)", h1.stateDir], { stdio: "ignore" });
  helperPids.add(helper.pid);
  fsSync.writeFileSync(
    path.join(h1.stateDir, "ptyhost", `${T.Dfirst.id}.pid.json`),
    JSON.stringify({ pid: helper.pid }),
  );
  editRegistry(h1, { [T.Dpd.id]: pendingDone, [T.Lpd.id]: pendingDone });
  await sleep(1500); // Xrec's `sleep 1; exit 7` finishes while the server is down
  check(
    "H1 setup: Xrec left an exit record while the server was down",
    fsSync.existsSync(path.join(h1.stateDir, "ptyhost", `${T.Xrec.id}.exit.json`)),
  );

  // The measured boot.
  const bootFrom = h1.logs().length;
  const bootAt = Date.now();
  await h1.start({
    REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY: "1",
    REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS: String(HANDSHAKE_IDLE_MS),
    REPORT_VIEWER_MIRROR_SEED_CONCURRENCY: "2",
    REPORT_VIEWER_TEST_SPLICE_HOLD_ID: T.Ltick.id,
    REPORT_VIEWER_TEST_SPLICE_HOLD_MS: "400",
    REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS: "1000",
  });

  // --- A1: lazy at boot ------------------------------------------------------
  const deadCertain = ["D1", "Dseam", "Dpd", "Dview", "Dc1", "Dc2", "Dc3", "Dbig"];
  const a1 = await waitForStats(h1, (stats) =>
    deadCertain.every((name) => mirrorOf(stats, T[name].id)?.state !== "pending-splice"),
  );
  const a1Bad = deadCertain.filter((name) => {
    const m = mirrorOf(a1, T[name].id);
    const dormantDead = m?.state === "dormant" && m?.reason === "dead";
    // The real pending-done confirmation may already have read-seeded Dpd.
    return !(dormantDead || (name === "Dpd" && m?.state === "seeded" && m?.trigger === "read"));
  });
  check(
    "A1: every dead-certain session left pending-splice as dormant(dead), unseeded",
    a1Bad.length === 0,
    a1Bad.map((name) => `${name}=${JSON.stringify(mirrorOf(a1, T[name].id))}`).join(" "),
  );
  const exitedMirrors = [mirrorOf(a1, T.Xrec.id), mirrorOf(a1, Tx.id)];
  check(
    "A1: exited sessions (Xrec, Tx) are dormant(exited) and never pooled",
    exitedMirrors.every((m) => m?.state === "dormant" && m?.reason === "exited" && m?.poolOrder === 0),
    JSON.stringify(exitedMirrors),
  );
  check(
    "A1: no restore seeds, and the boot seeds never touched Dbig (< 1 MB)",
    !a1?.seeds?.restore && (a1?.chars?.boot || 0) < 1024 * 1024,
    `seeds=${JSON.stringify(a1?.seeds)} chars=${JSON.stringify(a1?.chars)}`,
  );

  // --- A2: the queued mark ---------------------------------------------------
  const queued = markFields(bootMarks(h1, bootFrom, "restore attach queued")[0]);
  check(
    "A2: restore attach queued counts dormant=2 (Tx, Xrec), lazy=1, seedConcurrency=2",
    queued.dormant === 2 && queued.lazy === 1 && queued.seedConcurrency === 2,
    JSON.stringify(queued),
  );

  // --- A3: a pending-done confirmation waits for its splice ------------------
  // Proof the confirmation RAN and took the pending-splice wait (its re-arm
  // count), not merely that it had not fired yet when sampled: a confirmation
  // that read the blank grid would commit and drop the pending instead.
  await waitForStats(h1, (stats) => (mirrorOf(stats, T.Lpd.id)?.pendingWaits || 0) >= 1, 10000);
  await sleep(Math.max(0, bootAt + 2500 - Date.now()));
  const a3 = mirrorOf(await mirrorStats(h1), T.Lpd.id);
  check(
    "A3: Lpd's confirmation ran and re-armed on its pending splice (pendingWaits >= 1)",
    a3?.pendingWaits >= 1,
    JSON.stringify(a3),
  );
  check(
    "A3: Lpd (stopped, rank 1) is still pending-splice 2.5s after boot",
    a3?.state === "pending-splice",
    JSON.stringify(a3),
  );
  check(
    "A3: its pending-done is still on disk (not committed off a blank grid)",
    Number.isFinite(registryEntry(h1, T.Lpd.id)?.agentDonePendingAt),
  );

  // --- A8: viewer-first on an unverdicted dead daemon -------------------------
  check("A8 precondition: the pool is still parked on Lpd", Date.now() - bootAt < HANDSHAKE_IDLE_MS);
  const a8Before = mirrorOf(await mirrorStats(h1), T.Dfirst.id);
  check("A8 precondition: Dfirst is pending-splice (unverdicted)", a8Before?.state === "pending-splice", JSON.stringify(a8Before));
  const firstViewer = await connectTerminal(h1.port, T.Dfirst.id);
  // Sampled before the respawned daemon's HISTORY splice re-seeds the mirror.
  const a8Stats = await waitForStats(
    h1,
    (stats) => mirrorOf(stats, T.Dfirst.id)?.state !== "pending-splice",
    10000,
    10,
  );
  const a8 = mirrorOf(a8Stats, T.Dfirst.id);
  await checkCleanFirstSnapshot("A8 viewer-first respawn", firstViewer, marker("Dfirst"));
  check(
    "A8: the respawn seeded it for the waiting viewer and fed the reset",
    a8?.state === "seeded" && a8?.trigger === "respawn" && a8?.waited === true && a8?.resetApplied === true,
    JSON.stringify(a8),
  );
  await firstViewer.settle(800, 10000);
  firstViewer.send("echo FIRST-$((40+2))\r");
  await firstViewer.waitFor(/FIRST-42/, 10000);
  check("A8: the fresh shell answers", /FIRST-42/.test(firstViewer.bytes));
  firstViewer.close();

  // --- A9: a waiting viewer whose demand attach ends in an exit record --------
  check("A9 precondition: the pool is still parked on Lpd", Date.now() - bootAt < HANDSHAKE_IDLE_MS);
  const xwaitViewer = await connectTerminal(h1.port, T.Xwait.id);
  await sleep(300);
  // The record first: the link fails the moment the daemon dies.
  writeExitRecord(h1, T.Xwait.id, 5);
  process.kill(T.Xwait.hostPid, "SIGKILL");
  stoppedPids.delete(T.Xwait.hostPid);
  const xwaitExit = await waitForMessage(xwaitViewer, (m) => m.type === "exit");
  const xwaitData = xwaitViewer.allMessages.findIndex((m) => m.type === "data" && m.data.includes(marker("Xwait")));
  check(
    "A9: the waiting viewer gets the history, then exit code 5",
    xwaitData >= 0 && xwaitExit > xwaitData && xwaitViewer.allMessages[xwaitExit]?.exitCode === 5,
    `data@${xwaitData} exit@${xwaitExit} ${JSON.stringify(xwaitViewer.allMessages[xwaitExit])}`,
  );
  const a9 = mirrorOf(await mirrorStats(h1), T.Xwait.id);
  check("A9: seeded by the exit verdict for its waiter", a9?.state === "seeded" && a9?.trigger === "exit", JSON.stringify(a9));
  xwaitViewer.close();

  // --- A10: live splice waiter, frames queued during the hold ---------------
  check("A10 precondition: the pool is still parked on Lpd", Date.now() - bootAt < HANDSHAKE_IDLE_MS);
  const tickViewer = await connectTerminal(h1.port, T.Ltick.id);
  const tickPid = await waitForHostPid(h1, T.Ltick.id);
  await sleep(1000);
  const a10Ltick = mirrorOf(await mirrorStats(h1), T.Ltick.id);
  const ticks = await renderThrough(tickViewer.dataMessages.join(""));
  tickViewer.close();
  const tickCounts = new Map();
  for (const match of ticks.text.matchAll(/TICK-(\d{6})(?!\d)/g)) {
    const n = Number(match[1]);
    tickCounts.set(n, (tickCounts.get(n) || 0) + 1);
  }
  const tickNumbers = [...tickCounts.keys()];
  const duplicated = [...tickCounts].filter(([, count]) => count !== 1).map(([n]) => n);
  const lo = minOf(tickNumbers);
  const hi = maxOf(tickNumbers);
  const missing = tickNumbers.length ? missingFromRange(new Set(tickNumbers), lo, hi) : ["none rendered"];
  check(
    "A10: Ltick's held splice drained queued frames at link start (its own drainedAtStart >= 1)",
    Boolean(tickPid) && a10Ltick?.drainedAtStart >= 1,
    `hostPid=${tickPid} ${JSON.stringify(a10Ltick)}`,
  );
  check(
    "A10: every rendered TICK occurs exactly once (no duplicate frame)",
    tickNumbers.length > 100 && duplicated.length === 0,
    `${tickNumbers.length} ticks ${lo}..${hi}, duplicated: ${duplicated.slice(0, 5).join(",") || "none"}`,
  );
  check(
    "A10: no TICK missing between the first and last rendered",
    missing.length === 0,
    `missing: ${missing.slice(0, 5).join(",") || "none"}`,
  );

  // --- A3b: the stopped daemon resumes; the confirmation resolves after it ---
  check("A3b precondition: Lpd's handshake window is still open", Date.now() - bootAt < HANDSHAKE_IDLE_MS);
  process.kill(T.Lpd.hostPid, "SIGCONT");
  stoppedPids.delete(T.Lpd.hostPid);
  const lpdPid = await waitForHostPid(h1, T.Lpd.id, 5000);
  const lpdMirror = mirrorOf(await mirrorStats(h1), T.Lpd.id);
  check(
    "A3b: Lpd splices once resumed (seeded by its HISTORY)",
    Boolean(lpdPid) && lpdMirror?.state === "seeded" && lpdMirror?.trigger === "splice",
    `hostPid=${lpdPid} ${JSON.stringify(lpdMirror)}`,
  );
  let lpdPendingGone = false;
  for (const deadline = Date.now() + 5000; Date.now() < deadline; ) {
    if (registryEntry(h1, T.Lpd.id)?.agentDonePendingAt == null) {
      lpdPendingGone = true;
      break;
    }
    await sleep(100);
  }
  check("A3b: its pending-done resolved after the splice", lpdPendingGone);

  // --- A4: null on unseeded ----------------------------------------------------
  const a4 = await postJson(h1, "/api/tasks/_test/mirror-read", { id: T.D1.id, seed: false });
  const a4After = mirrorOf(await mirrorStats(h1), T.D1.id);
  check(
    "A4: mirrorForRead is null on a dormant mirror without seed",
    a4.body?.available === false && a4After?.state === "dormant",
    `${JSON.stringify(a4.body)} → ${a4After?.state}`,
  );

  // --- A5: read promotion -----------------------------------------------------
  const a5 = await postJson(h1, "/api/tasks/_test/mirror-read", { id: T.Dseam.id, seed: true });
  const a5After = mirrorOf(await mirrorStats(h1), T.Dseam.id);
  check(
    "A5: seed:true promotes it and reads the reset, history-bearing grid",
    a5.body?.available === true &&
      (a5.body.lines || []).join("\n").includes(marker("Dseam")) &&
      a5.body.alt === false &&
      a5.body.bracketedPaste === false &&
      a5.body.mouse === "none",
    JSON.stringify({ ...a5.body, lines: undefined }),
  );
  check(
    "A5: Dseam seeded by the read, reset applied",
    a5After?.state === "seeded" && a5After?.trigger === "read" && a5After?.resetApplied === true,
    JSON.stringify(a5After),
  );

  // --- A6: the real confirmation seeded a dormant mirror ----------------------
  const a6 = mirrorOf(await mirrorStats(h1), T.Dpd.id);
  check("A6: Dpd seeded by its decision read", a6?.state === "seeded" && a6?.trigger === "read", JSON.stringify(a6));
  check(
    "A6: the server logged the decision-read seed",
    h1.logs().slice(bootFrom).includes(`terminal ${T.Dpd.id}: dormant mirror seeded for a decision read`),
  );
  check(
    "A6: first lazy seed logged exactly once",
    bootMarks(h1, bootFrom, "first lazy seed").length === 1,
    bootMarks(h1, bootFrom, "first lazy seed").join(" | "),
  );

  // --- A7: four simultaneous promotions --------------------------------------
  const group = ["Dview", "Dc1", "Dc2", "Dc3"];
  const viewers = await Promise.all(group.map((name) => connectTerminal(h1.port, T[name].id)));
  // Each sampled at its own `ready` (before its respawned daemon's splice).
  const promoted = await Promise.all(
    viewers.map(async (viewer, index) => {
      await waitForReady(viewer);
      return mirrorOf(await mirrorStats(h1), T[group[index]].id);
    }),
  );
  for (const [index, name] of group.entries()) {
    const first = await checkCleanFirstSnapshot(`A7 ${name}`, viewers[index], marker(name));
    check(
      `A7 ${name}: its marker occurs exactly once in the first replay`,
      countMatches(first.text, new RegExp(marker(name), "g")) === 1,
    );
    const m = promoted[index];
    check(
      `A7 ${name}: promoted by the connect (view, no wait)`,
      m?.state === "seeded" && m?.trigger === "view" && m?.waited === false,
      JSON.stringify(m),
    );
  }
  await viewers[0].settle(800, 10000);
  viewers[0].send("echo VIEW-$((40+2))\r");
  await viewers[0].waitFor(/VIEW-42/, 10000);
  check("A7: the promoted session's fresh shell answers", /VIEW-42/.test(viewers[0].bytes));
  // Close only once each respawned daemon spliced (a viewer-less splice would
  // be a forced background parse).
  const groupPids = await Promise.all(group.map((name) => waitForHostPid(h1, T[name].id, 10000)));
  check("A7: all four respawned daemons spliced", groupPids.every(Boolean), JSON.stringify(groupPids));
  for (const viewer of viewers) viewer.close();

  // --- A11: exited promotions -------------------------------------------------
  for (const [name, id, code] of [["Xrec", T.Xrec.id, 7], ["Tx", Tx.id, txExitCode]]) {
    const viewer = await connectTerminal(h1.port, id);
    const { replay } = await captureReplay(viewer);
    const exitIndex = await waitForMessage(viewer, (m) => m.type === "exit");
    const firstData = viewer.allMessages.findIndex((m) => m.type === "data");
    const rendered = await renderThrough(`\x1bc${replay}`);
    check(
      `A11 ${name}: first replay carries the history, then exit ${code}`,
      rendered.text.includes(marker(name)) && firstData >= 0 && exitIndex > firstData &&
        viewer.allMessages[exitIndex]?.exitCode === code,
      JSON.stringify(viewer.allMessages[exitIndex]),
    );
    const m = mirrorOf(await mirrorStats(h1), id);
    check(
      `A11 ${name}: promoted by the connect, no fresh-shell reset`,
      m?.state === "seeded" && m?.trigger === "view" && m?.resetApplied === false,
      JSON.stringify(m),
    );
    viewer.close();
  }

  // --- A12: close mid-parse ---------------------------------------------------
  const a12From = h1.logs().length;
  const lostBefore = (await mirrorStats(h1)).budget?.settledLost || 0;
  const bigViewer = await connectTerminal(h1.port, T.Dbig.id);
  await waitForReady(bigViewer);
  await fetch(`http://127.0.0.1:${h1.port}/api/terminals/${T.Dbig.id}`, { method: "DELETE" });
  const a12 = await waitForStats(
    h1,
    (stats) => stats.budget?.demandActive === 0 && stats.budget?.settledLost >= lostBefore + 1,
    3000,
  );
  bigViewer.close();
  check(
    "A12: closing mid-parse released the demand slot (parse cut by disposal)",
    a12?.budget?.demandActive === 0 && a12?.budget?.settledLost >= lostBefore + 1,
    JSON.stringify(a12?.budget),
  );
  const listed = await getJson(h1, "/api/terminals");
  check("A12: the server keeps answering", listed.status === 200);
  check(
    "A12: no uncaught error in the log",
    !/Uncaught|UnhandledPromiseRejection|unhandled rejection|TypeError|ReferenceError/.test(h1.logs().slice(a12From)),
  );

  // --- A13: drain + accounting -------------------------------------------------
  writeExitRecord(h1, T.Xpool.id, 9);
  process.kill(T.Xpool.hostPid, "SIGKILL");
  stoppedPids.delete(T.Xpool.hostPid);
  await waitForLog(h1, bootFrom, /\[boot\] restore pool drained /, 30000);
  await waitForLog(h1, bootFrom, /\[boot\] seed chain drained /, 5000);
  const drainedLines = bootMarks(h1, bootFrom, "restore pool drained");
  const drained = markFields(drainedLines[0]);
  check(
    "A13: restore pool drained once; the identity accounts for every pool session",
    drainedLines.length === 1 && drained.sessions === 13 && identityHolds(drained),
    drainedLines[0],
  );
  check(
    "A13: no dead mirror seeded by the pool; the dead inventory stayed dormant",
    drained.deadSeeded === 0 && drained.deadDormant >= 8,
    `deadSeeded=${drained.deadSeeded} deadDormant=${drained.deadDormant}`,
  );
  check(
    "A13: exits and demand attaches are counted",
    drained.exited >= 1 && drained.demandAttached >= 2,
    `exited=${drained.exited} demandAttached=${drained.demandAttached}`,
  );
  const chainLines = bootMarks(h1, bootFrom, "seed chain drained");
  const chain = markFields(chainLines[0]);
  check(
    "A13: seed chain drained once, at most K=2 background tokens held at once (maxGranted), none stuck",
    chainLines.length === 1 && chain.maxGranted <= 2 && chain.stuck === 0,
    chainLines.join(" | "),
  );
  const a13 = await mirrorStats(h1);
  check(
    "A13: no queued data dropped at a release; no viewer left waiting",
    a13?.droppedQueuedData === 0 && (a13?.sessions || []).every((s) => s.waiting === 0),
    `droppedQueuedData=${a13?.droppedQueuedData}`,
  );

  // --- A14: static tripwire ----------------------------------------------------
  // mirror-tripwire.mjs scans every server module except the mirror owners
  // (fixtures/mirror-owners.json). Its one allowed read: the connect handler
  // binds promoteMirrorForViewer's result (seeded, or waiting for its splice
  // with the ws marked waitingForHistory).
  const directHits = directReads({ cwd: ROOT_DIR });
  check(
    "A14: no direct mirror read or binding outside the mirror owners (every server module)",
    directHits.length === 0,
    directHits.join(" | "),
  );
  check(
    "A14: the tripwire itself matches the shapes it guards",
    ["x.screen.snapshot()", "s?.screen?.readViewport()", "s.screen.readFrame()", "const screen = s.screen;", "const { id, screen } = session;"]
      .every((sample) => countMatches(sample, DIRECT_READ) === 1),
  );
  const staleNames = staleHelperFiles({ cwd: ROOT_DIR });
  check("A14: the pre-item seeding helpers are gone", staleNames.length === 0, staleNames.join(","));
  // Phase 3 increment 3.3: both scans reach a plugin's server side (the index,
  // a manifest, server/** at any depth) and report it by repo-relative path, the
  // key the owners table uses; its client/ and probes/ are not server modules.
  const a14Fixture = fsSync.realpathSync(tmpDir("a14-plugins"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: a14Fixture });
    const gridRead = "export const grid = (s) => s.screen.snapshot();\n";
    for (const [file, text] of Object.entries({
      "plugins/index.js": "export const PLUGINS = [];\n",
      "plugins/zz/manifest.js": "export default { id: \"zz\" };\n",
      "plugins/zz/server/index.js": "export const old = () => mirrorPendingHistory;\n",
      "plugins/zz/server/lib/grid.js": gridRead,
      "plugins/zz/client/grid.js": gridRead,
      "plugins/zz/probes/probe-zz.mjs": gridRead,
    })) {
      fsSync.mkdirSync(path.dirname(path.join(a14Fixture, file)), { recursive: true });
      fsSync.writeFileSync(path.join(a14Fixture, file), text);
    }
    const reads = directReads({ cwd: a14Fixture });
    const stale = staleHelperFiles({ cwd: a14Fixture });
    check(
      "A14: a plugin's server modules are scanned too, by repo-relative path (fixture checkout; client/ and probes/ are not)",
      JSON.stringify(reads) === JSON.stringify(['plugins/zz/server/lib/grid.js: ".screen.snapshot("'])
        && JSON.stringify(stale) === JSON.stringify(["plugins/zz/server/index.js"]),
      `${reads.join(" | ")} / ${stale.join(",")}`,
    );
  } finally {
    fsSync.rmSync(a14Fixture, { recursive: true, force: true });
  }

  // --- A15: no seed during shutdown -------------------------------------------
  const a15From = h1.logs().length;
  const scheduled = await postJson(h1, "/api/tasks/_test/mirror-read", { id: T.D1.id, seed: true, delayMs: 200 });
  const exitCode = await sigtermAndAwaitExit(h1);
  const a15Log = h1.logs().slice(a15From);
  const readLine = a15Log.indexOf("[test] mirror-read state=dormant available=0 shutting=1");
  const a15Exit = shutdownLine(a15Log);
  check(
    "A15: a seed:true read during shutdown leaves the mirror dormant",
    scheduled.body?.scheduled === true && readLine >= 0,
    a15Log.split("\n").filter((line) => line.includes("[test] mirror-read")).join(" | "),
  );
  check(
    "A15: then a clean exit (closed, no stragglers)",
    readLine >= 0 && a15Log.indexOf("[shutdown] exit=") > readLine &&
      a15Exit.fields.exit === "closed" && a15Exit.fields.stragglers === "0" && exitCode === 0,
    a15Exit.line,
  );

  for (const pid of stoppedPids) killQuietly(pid, "SIGCONT");
  stoppedPids.clear();
  await h1.shutdown();
  harnesses.splice(harnesses.indexOf(h1), 1);

  // ===========================================================================
  // H2: budget oracles and the kill switch
  // ===========================================================================
  console.log("H2: budget oracles and the kill switch");
  const h2 = await bootProbeServer({
    env: { REPORT_VIEWER_TASKS_TEST: "1" },
  });
  harnesses.push(h2);
  const L = [];
  for (let n = 1; n <= 6; n += 1) L.push(await h2.createTerminal());
  const E = [];
  for (let n = 1; n <= 3; n += 1) E.push(await h2.createTerminal());
  // A few KB each (see startWithHistoriesTogether).
  await Promise.all(L.map((t, i) => runInSession(h2, t.id, `seq -f 'L${i + 1}-%07g' 1 300`, new RegExp(`L${i + 1}-0000300`))));
  const sizes = L.map((t) => transcriptSize(h2, t.id));
  check("H2 setup: six live sessions, each HISTORY within one socket buffer", sizes.every((size) => size > 3000 && size < 7000), sizes.join(","));
  await Promise.all(E.map((t, i) => runInSession(h2, t.id, `echo E${i + 1}''-HISTORY`, new RegExp(`E${i + 1}-HISTORY`))));
  await h2.stop();
  for (const t of E) killQuietly(t.hostPid, "SIGKILL");
  editRegistry(h2, {
    [L[4].id]: pendingDone,
    [L[5].id]: (entry) => {
      entry.purpose = "review";
    },
  });

  const livePids = L.map((t) => t.hostPid);

  // --- A16: bounded ------------------------------------------------------------
  let from = h2.logs().length;
  await startWithHistoriesTogether(h2, livePids);
  await waitForLog(h2, from, /\[boot\] seed chain drained /, 30000);
  const a16 = await mirrorStats(h2);
  const a16Chain = markFields(bootMarks(h2, from, "seed chain drained")[0]);
  const a16Drained = markFields(bootMarks(h2, from, "restore pool drained")[0]);
  check(
    "A16: at most K=2 mirrors parsed at once (parse counter + seed tracker)",
    a16?.parse?.max <= 2 && a16?.maxSeedParsing <= 2,
    `parse=${JSON.stringify(a16?.parse)} maxSeedParsing=${a16?.maxSeedParsing} waitMs=${a16Chain.waitMs}`,
  );
  check(
    // maxGranted is the oracle; maxWaiting >= 1 holds by the boot hold alone
    // (item 10b), so it only confirms the pool queued past the grants.
    "A16: the bound was reached in this boot: two background tokens held at once (and a HISTORY waited)",
    a16?.budget?.maxGranted === 2 && a16?.budget?.maxWaiting >= 1,
    `maxGranted=${a16?.budget?.maxGranted} maxWaiting=${a16?.budget?.maxWaiting} parse=${JSON.stringify(a16?.parse)}`,
  );
  check(
    "A16: all six live HISTORY splices seeded, none stuck",
    (a16?.seeds?.splice || 0) >= 6 && a16Chain.stuck === 0,
    `splice=${a16?.seeds?.splice} stuck=${a16Chain.stuck}`,
  );
  check("A16: the drained identity holds", a16Drained.sessions === 9 && identityHolds(a16Drained), JSON.stringify(a16Drained));
  const order = (t) => mirrorOf(a16, t.id)?.poolOrder || 0;
  const eOrders = E.map(order);
  const restOrders = L.slice(0, 4).map(order);
  check(
    "A16: pool priority: dead-certain < pending-done < review < the rest",
    eOrders.every((o) => o > 0 && o < order(L[4])) &&
      order(L[4]) < order(L[5]) &&
      restOrders.every((o) => o > order(L[5])),
    `E=${eOrders} L5=${order(L[4])} L6=${order(L[5])} L1-4=${restOrders}`,
  );

  // --- A17: the knob is the cause ---------------------------------------------
  from = h2.logs().length;
  await h2.stop();
  await startWithHistoriesTogether(h2, livePids, { REPORT_VIEWER_MIRROR_SEED_CONCURRENCY: "0" });
  await waitForLog(h2, from, /\[boot\] seed chain drained /, 30000);
  const a17 = await mirrorStats(h2);
  check(
    "A17: unbounded (0), three or more mirrors parse at once",
    a17?.parse?.max >= 3,
    `parse=${JSON.stringify(a17?.parse)} limit=${a17?.limit}`,
  );

  // --- A18: kill switch --------------------------------------------------------
  from = h2.logs().length;
  await h2.restart({ REPORT_VIEWER_LAZY_SEED: "0" });
  await waitForLog(h2, from, /\[boot\] seed chain drained /, 30000);
  const a18 = await mirrorStats(h2);
  const a18Seeded = E.map((t) => mirrorOf(a18, t.id));
  check(
    "A18: LAZY_SEED=0 seeds every dead mirror at restore",
    a18Seeded.every((m) => m?.state === "seeded" && m?.trigger === "restore"),
    JSON.stringify(a18Seeded),
  );
  const a18Queued = markFields(bootMarks(h2, from, "restore attach queued")[0]);
  const a18Drained = markFields(bootMarks(h2, from, "restore pool drained")[0]);
  check(
    "A18: the marks report lazy=0 seedConcurrency=0, deadDormant=0 deadSeeded=3",
    a18Queued.lazy === 0 && a18Queued.seedConcurrency === 0 &&
      a18Drained.deadDormant === 0 && a18Drained.deadSeeded === 3,
    `${JSON.stringify(a18Queued)} ${JSON.stringify(a18Drained)}`,
  );
  check("A18: no first lazy seed", bootMarks(h2, from, "first lazy seed").length === 0);

  // --- A19: throw seam -----------------------------------------------------------
  from = h2.logs().length;
  await h2.restart({ REPORT_VIEWER_TEST_SEED_THROW_ID: E[0].id });
  await waitForStats(h2, (stats) => E.every((t) => mirrorOf(stats, t.id)?.state === "dormant"));
  const thrown = await connectTerminal(h2.port, E[0].id);
  await captureReplay(thrown);
  const raw = thrown.dataMessages[0];
  check(
    "A19: a seed that throws serves the raw tail, history, then the fresh-shell reset",
    raw.startsWith("\x1bc") && raw.includes("E1-HISTORY") && raw.endsWith(FRESH_SHELL_TERMINAL_RESET),
    `starts=${JSON.stringify(raw.slice(0, 2))} history=${raw.includes("E1-HISTORY")} endsWithReset=${raw.endsWith(FRESH_SHELL_TERMINAL_RESET)}`,
  );
  const normal = await connectTerminal(h2.port, E[1].id);
  const { replay: normalReplay, ris } = await captureReplay(normal);
  const normalRendered = await renderThrough(`\x1bc${normalReplay}`);
  check("A19: a sibling seeds normally", ris && normalRendered.text.includes("E2-HISTORY"));
  const a19Broken = await mirrorStats(h2);
  check(
    "A19: only the throwing mirror is broken",
    mirrorOf(a19Broken, E[0].id)?.broken === true && mirrorOf(a19Broken, E[1].id)?.broken === false,
    `${JSON.stringify(mirrorOf(a19Broken, E[0].id))} ${JSON.stringify(mirrorOf(a19Broken, E[1].id))}`,
  );
  const a19 = await waitForStats(h2, (stats) => stats.budget?.active === 0 && stats.budget?.demandActive === 0, 8000);
  check(
    "A19: the budget returns to idle",
    a19?.budget?.active === 0 && a19?.budget?.demandActive === 0,
    JSON.stringify(a19?.budget),
  );
  thrown.close();
  normal.close();
} catch (error) {
  check("probe completed without throwing", false, error.stack || error.message);
} finally {
  for (const pid of stoppedPids) killQuietly(pid, "SIGCONT");
  for (const pid of helperPids) killQuietly(pid, "SIGKILL");
  for (const harness of harnesses) await harness.shutdown();
}
console.log(`  (probe-lazy-seed: ${Math.round((Date.now() - startedAt) / 1000)}s)`);
finish("probe-lazy-seed");
