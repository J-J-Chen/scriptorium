// Regression probe: the viewed terminal parses first (item 10b).
//
// terminal-screen.js keeps one FIFO of viewer demands across every mirror.
// While it is non-empty only the head demand's mirror starts new parse ops,
// every other mirror parks at its next op boundary, and the parse budget grants
// no new background token. A demand begins with a viewer's FIRST snapshot on a
// mirror that is behind and ends where that snapshot dance ends. A mirror keeps
// the head for at most REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS (5s by default); at
// boot a screenless hold parks background parsing until the first viewer takes
// it over (capped at 1.5s from `restore attach queued`).
//
// One harness, nine measured boots over one inventory: three sessions D1-D3
// (~4 MB each) re-planted before every boot as legacy dtach entries with dead
// masters, the only entries a boot still seeds eagerly from disk (4.14: the
// background work, forced jobs; the boot then migrates them, 4.13), two live ptyhost
// sessions V and W (~3 MB) and two exited ptyhost sessions X1/X2 (~17 MB,
// dormant until viewed). V's daemon is SIGSTOPped across a boot, so its HISTORY
// cannot arrive until the probe sends SIGCONT, and V's demand provably holds
// the head meanwhile. Every oracle reads `progress` (ops fed vs parsed), which
// no gate state can fake.
//
//  B1 (seed concurrency 8)
//   E1  V's viewer holds the head: every D stays behind with at most one op
//       completed; W's HISTORY waits for a token while capacity is free (only
//       the hold explains it); no op starts off-head; the boot hold was handed
//       to V. After SIGCONT, V renders, then D and W finish and render.
//   E9  the boot marks carry the demand fields.
//   E10 a viewer of a caught-up mirror takes no demand.
//   F9  two exited mirrors seeded back to back: X2 parses nothing while X1 is
//       behind, and X1 is served first.
//  B2 (hold 600ms) E3: two viewers of a stopped V share one tenure. One cap
//       releases both, D finishes while V is still stopped, and a third viewer
//       is refused (barred) until V parses. All three render after SIGCONT.
//  B3  E4: FIFO across mirrors. W's viewer queues behind V's, and W's spliced
//       HISTORY stays parked until V is served.
//  B4  E6: a viewer that leaves ends its demand at once. E13: a Reviews
//       composer read parked behind V's demand counts a keystroke typed
//       meanwhile as unsent text. E7a: SIGTERM with a held demand exits
//       `closed` inside the drain cap.
//  B5  E7b: SIGTERM while a mirror read waits behind the boot hold. The read
//       answers and the drain finishes well before the hold's cap.
//  B6  E8: no viewer. Background parsing waits out the boot hold's cap, then
//       drains (`seed chain drained` bootHold=cap demands=0).
//  B7 (hold 0, the kill switch) F9's negative self-test: the same steps let X2
//       start ops while X1 is head. If they do not, F9's oracle is vacuous.
//  B8  E5: deleting V's terminal mid-demand releases it screen-side (disposed)
//       while the client's socket is paused, so the close path cannot be the
//       one that released it.
//  B9 (D deleted: no legacy entry) E11: no viewer and no forced job: W's HISTORY
//       waits under the boot hold, and the hold's end alone (the idle poke)
//       gets it granted. E12: a re-splice refreshes a displayed viewer without
//       a demand (only a first replay jumps the queue).
//
// Every demand must end where its snapshot is sent: E1 reads released.sent
// within 1 s of V's first data, E4 bounds W's first data behind V's, F9
// requires no cap.
//
// Mutants, each run by hand before landing (2026-10-05: every one red, only in
// the cases listed; the release bounds are 1000 ms against a 5 s tenure;
// m9-m11 added 2026-10-06 by the review repair):
//   m1 delete the _pump gate ............... E1 (D finished in the window), E4,
//                                            E8, F9
//   m3 no screen-side release on dispose ... E5 (queue still 1)
//   m4 no ws-close release ................. E6
//   m5 no budget held() wiring in the host . E1 (W granted with capacity free)
//   m6 every demand pumps, not only the head E4 (F9's X2 is fed before its
//                                            demand begins, so it stays parked)
//   m7 no boot hold in the host ............ E1 (bootHold off), E8, E9
//   m8 no shutdown release ................. E7b (read 1453 ms, drain 1454 ms)
//   m9 no `sent` release in runViewerSnapshot E1 (released.sent), E4, E9, F9
//   m10 no idle poke of the budget ......... E11 (W never granted)
//   m11 no ws.replayed check in the begin .. E12 (demands +1)
//   m12 no typed-since-read check in readFrameOf .. E13 (plugin-core.js since 3.15)
// Not pinned: rearmBootHoldCap (E8's window ends 50 ms before the re-armed
// cap; this inventory's eager seed loop is too short to move the cap past
// it), the connect handler's second begin (needs a re-seed between the
// connect's attach and its snapshot) and Resume's ps refresh after a parked
// read (needs a resumable Codex session).
//
// Isolated server on a temp state dir; probe-lib's shutdown() pkills it.
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { bootProbeServer, check, connectTerminal, finish, renderThrough, sleep } from "./probe-lib.mjs";

const BASE_ENV = {
  REPORT_VIEWER_TASKS_TEST: "1",
  // Empty values beat an inherited shell export (the defaults apply).
  REPORT_VIEWER_LAZY_SEED: "",
  REPORT_VIEWER_MIRROR_SEED_CONCURRENCY: "",
  REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS: "",
  // A stopped daemon must not hit the handshake deadline mid-case.
  REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS: "20000",
  // X1/X2's ~17 MB transcripts need the pre-5.13 30 MiB tail (5.13's default
  // trims at 15 MiB).
  REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: String(30 * 1024 * 1024),
};

let h = null;
const stoppedPids = new Set();
const openViewers = new Set();
let dataOrder = 0;

// An interrupted run (Ctrl-C, a killed agent session) never reaches the
// finally block, and a SIGSTOPped daemon ignores pkill's SIGTERM until it is
// continued: kill it outright, then the server and everything else under the
// state dir, and exit with the signal's status.
for (const [name, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.once(name, () => {
    for (const pid of stoppedPids) signal(pid, "SIGKILL");
    try {
      h?.proc?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    if (h?.stateDir) {
      spawnSync("pkill", ["-9", "-f", h.stateDir], { stdio: "ignore" });
      fsSync.rmSync(h.stateDir, { recursive: true, force: true });
    }
    process.exit(status);
  });
}

async function getJson(route) {
  const response = await fetch(`http://127.0.0.1:${h.port}${route}`);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function postJson(route, body) {
  const response = await fetch(`http://127.0.0.1:${h.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function stats() {
  return (await getJson("/api/tasks/_test/mirror-stats")).body;
}

function mirrorOf(snapshot, id) {
  return (snapshot?.sessions || []).find((session) => session.id === id) || null;
}

function behind(mirror) {
  return Boolean(mirror?.progress) && mirror.progress.parsed < mirror.progress.fed;
}

function caughtUp(mirror) {
  return mirror?.state === "seeded" && !mirror.parsing && !behind(mirror);
}

async function waitForStats(predicate, timeoutMs = 8000, everyMs = 40) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snapshot = await stats();
    if (predicate(snapshot)) return snapshot;
    if (Date.now() > deadline) return snapshot;
    await sleep(everyMs);
  }
}

// Samples mirror-stats back to back until stopped; each sample is stamped with
// the probe clock when its response arrived.
function startSampler(everyMs = 20) {
  const samples = [];
  let running = true;
  const done = (async () => {
    while (running) {
      const body = await stats().catch(() => null);
      if (body) samples.push({ at: performance.now(), wall: Date.now(), s: body });
      await sleep(everyMs);
    }
  })();
  return {
    samples,
    async stop() {
      running = false;
      await done;
      return samples;
    },
  };
}

async function terminalSummary(id) {
  const { body } = await getJson("/api/terminals");
  return (body?.terminals || []).find((terminal) => terminal.id === id) || null;
}

// `[boot] <label> t+…ms wall=… key=value…` lines for one label, since `from`.
function bootMarks(from, label) {
  return h
    .logs()
    .slice(from)
    .split("\n")
    .filter((line) => line.startsWith(`[boot] ${label} t+`));
}

// String values: bootHold is a label (demand|cap|…), not a number.
function markFields(line) {
  const fields = {};
  for (const match of (line || "").matchAll(/ (\w+)=([\w.-]+)/g)) fields[match[1]] = match[2];
  return fields;
}

async function waitForLog(from, pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pattern.test(h.logs().slice(from))) return true;
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
}

function transcriptSize(id) {
  try {
    return fsSync.statSync(path.join(h.stateDir, "transcripts", `${id}.log`)).size;
  } catch {
    return 0;
  }
}

// Output large enough to matter is produced with no viewer attached (the probe
// never pays for it over the socket); wait until it is on disk.
async function waitForTranscript(id, minBytes, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let stableSince = Date.now();
  for (;;) {
    const size = transcriptSize(id);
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

// Type a command into a session (after its prompt), then detach.
async function runInSession(id, command) {
  const client = await connectTerminal(h.port, id);
  await client.settle(600, 10000);
  client.send(`${command}\r`);
  await sleep(200);
  client.close();
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    /* already gone */
  }
}

function stopPid(pid) {
  signal(pid, "SIGSTOP");
  stoppedPids.add(pid);
}

function contPid(pid) {
  signal(pid, "SIGCONT");
  stoppedPids.delete(pid);
}

// A viewer that records when (and in which global order) its first data
// message arrived.
async function viewer(id) {
  const client = await connectTerminal(h.port, id);
  openViewers.add(client);
  client.connectedAt = performance.now();
  client.firstDataAt = null;
  client.firstDataOrder = null;
  const stamp = () => {
    if (client.firstDataOrder !== null) return;
    client.firstDataAt = performance.now();
    client.firstDataOrder = ++dataOrder;
  };
  if (client.dataMessages.length) stamp();
  client.ws.on("message", (raw) => {
    if (client.firstDataOrder !== null) return;
    try {
      if (JSON.parse(String(raw)).type === "data") stamp();
    } catch {
      /* not JSON */
    }
  });
  return client;
}

async function firstData(client, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!client.dataMessages.length) {
    if (Date.now() > deadline) return null;
    await sleep(15);
  }
  return client.dataMessages[0];
}

// What the viewer's first replay shows, rendered through a real emulator.
async function firstRender(client, timeoutMs = 20000) {
  const data = await firstData(client, timeoutMs);
  return data == null ? "" : (await renderThrough(data)).text;
}

function closeViewers() {
  for (const client of openViewers) client.close();
  openViewers.clear();
}

// D back to legacy dtach entries whose masters are dead (no socket under
// <state>/dtach): the last boot migrated them to ptyhost, and a viewer's
// respawn may have given one a daemon, killed here with its pid and exit files.
function plantLegacyD() {
  const file = path.join(h.stateDir, "terminals.json");
  const registry = JSON.parse(fsSync.readFileSync(file, "utf8"));
  const ids = new Set(D.map((t) => t.id));
  for (const entry of registry.terminals || []) {
    if (!ids.has(entry.id)) continue;
    const companion = (ext) => path.join(h.stateDir, "ptyhost", `${entry.id}.${ext}`);
    try {
      signal(JSON.parse(fsSync.readFileSync(companion("pid.json"), "utf8")).pid, "SIGKILL");
    } catch {
      /* no daemon */
    }
    for (const ext of ["pid.json", "exit.json"]) fsSync.rmSync(companion(ext), { force: true });
    entry.host = "dtach";
    delete entry.migratedFrom;
  }
  fsSync.writeFileSync(file, JSON.stringify(registry));
}

// One measured boot: SIGSTOP (or SIGCONT) V's daemon and re-plant D while the
// server is down, then start and wait for `restore attach queued` (the boot
// hold's cap clock).
async function bootWith(label, env, { stopV }) {
  console.log(label);
  closeViewers();
  await h.stop();
  plantLegacyD();
  if (stopV) stopPid(V.hostPid);
  else contPid(V.hostPid);
  const from = h.logs().length;
  await h.start(env);
  const queued = await waitForLog(from, /\[boot\] restore attach queued t\+/, 10000);
  const queuedFields = markFields(bootMarks(from, "restore attach queued")[0]);
  return { from, queued, queuedFields, queuedWall: Number(queuedFields.wall) };
}

function sigtermAndAwaitExit() {
  const proc = h.proc;
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  proc.kill("SIGTERM");
  return exited.then((code) => {
    if (h.proc === proc) h.proc = null;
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

// F9: two dormant exited mirrors viewed back to back, after boot settled. The
// promotion seeds each synchronously at connect (~17 ops of 1 MiB).
async function viewTwoExited(label) {
  const before = (await stats()).demand;
  const sampler = startSampler(10);
  const x1 = await viewer(X1.id);
  const x2 = await viewer(X2.id);
  const [d1, d2] = await Promise.all([firstData(x1, 30000), firstData(x2, 30000)]);
  const samples = await sampler.stop();
  const after = (await stats()).demand;
  const x1Behind = samples.filter((sample) => {
    const m = mirrorOf(sample.s, X1.id);
    return m?.state === "seeded" && behind(m);
  });
  const x2Moved = x1Behind.filter((sample) => (mirrorOf(sample.s, X2.id)?.progress?.parsed || 0) > 0);
  const result = {
    x1,
    x2,
    served: d1 != null && d2 != null,
    queuedBehindBusy: after.queuedBehindBusy - before.queuedBehindBusy,
    startsWhileHeld: after.startsWhileHeld - before.startsWhileHeld,
    backlogStarts: after.backlogStarts - before.backlogStarts,
    capped: after.capped - before.capped,
    x1Behind: x1Behind.length,
    x2Moved: x2Moved.length,
    text1: d1 == null ? "" : (await renderThrough(d1)).text,
    text2: d2 == null ? "" : (await renderThrough(d2)).text,
  };
  console.log(
    `  ${label}: queuedBehindBusy +${result.queuedBehindBusy}, startsWhileHeld +${result.startsWhileHeld}, ` +
      `${result.x1Behind} samples with X1 behind, X2 moved in ${result.x2Moved}, capped +${result.capped}`,
  );
  return result;
}

const startedAt = Date.now();
let V = null;
let W = null;
let X1 = null;
let X2 = null;
let D = [];

try {
  h = await bootProbeServer({ env: BASE_ENV });

  // ===========================================================================
  // Inventory (two setup boots)
  // ===========================================================================
  console.log("setup: inventory");
  D = [await h.createTerminal(), await h.createTerminal(), await h.createTerminal()];
  check("setup: three ptyhost sessions for the legacy entries", D.every((t) => t.host === "ptyhost" && t.hostPid));
  for (const [index, t] of D.entries()) {
    await runInSession(t.id, `seq -f 'D${index + 1}-%07g' 1 350000; echo D${index + 1}''-END`);
  }
  const dSizes = [];
  for (const t of D) dSizes.push(await waitForTranscript(t.id, 4_100_000));
  check("setup: each D carries a ~4 MB transcript", dSizes.every((size) => size >= 4_100_000), dSizes.join(", "));

  await h.restart();
  [V, W, X1, X2] = [
    await h.createTerminal(),
    await h.createTerminal(),
    await h.createTerminal(),
    await h.createTerminal(),
  ];
  check(
    "setup: four ptyhost sessions with daemon pids",
    [V, W, X1, X2].every((t) => t.host === "ptyhost" && t.hostPid),
  );
  await runInSession(V.id, "seq -f 'V-%07g' 1 250000; echo V''-END");
  await runInSession(W.id, "seq -f 'W-%07g' 1 250000; echo W''-END");
  await runInSession(X1.id, "seq -f 'X1-%07g' 1 1400000; echo X1''-END; exit");
  await runInSession(X2.id, "seq -f 'X2-%07g' 1 1400000; echo X2''-END; exit");
  const vwSizes = [await waitForTranscript(V.id, 2_700_000), await waitForTranscript(W.id, 2_700_000)];
  const xSizes = [await waitForTranscript(X1.id, 16_000_000), await waitForTranscript(X2.id, 16_000_000)];
  check("setup: V and W carry ~3 MB transcripts", vwSizes.every((size) => size >= 2_700_000), vwSizes.join(", "));
  check("setup: X1 and X2 carry ~17 MB transcripts", xSizes.every((size) => size >= 16_000_000), xSizes.join(", "));
  {
    const deadline = Date.now() + 30000;
    let exited = false;
    while (!exited && Date.now() < deadline) {
      exited = Boolean((await terminalSummary(X1.id))?.exitedAt && (await terminalSummary(X2.id))?.exitedAt);
      if (!exited) await sleep(200);
    }
    check("setup: X1 and X2 exited (dormant at every later boot)", exited);
  }

  // ===========================================================================
  // B1: E1 priority, E9 marks, E10 caught-up viewer, F9 steady state
  // ===========================================================================
  let boot = await bootWith("B1: priority (seed concurrency 8)", { REPORT_VIEWER_MIRROR_SEED_CONCURRENCY: "8" }, {
    stopV: true,
  });
  check("B1: `restore attach queued` logged", boot.queued);
  {
    const v = await viewer(V.id);
    const sampler = startSampler(20);
    await sleep(800);
    const window = await sampler.stop();
    const dBad = D.map((t, index) => {
      const mirrors = window.map((sample) => mirrorOf(sample.s, t.id));
      const values = new Set(mirrors.map((m) => m?.progress?.parsed));
      const allBehind = mirrors.every((m) => m?.state === "seeded" && behind(m));
      return values.size <= 2 && allBehind ? null : `D${index + 1} parsed ${[...values].join("/")} behind=${allBehind}`;
    }).filter(Boolean);
    check(
      "E1: every D stays behind with at most one op completed while V holds the head",
      window.length >= 10 && dBad.length === 0,
      dBad.join("; ") || `${window.length} samples`,
    );
    const granted = new Set(window.map((sample) => sample.s.budget.granted));
    const freeWaiter = window.some(
      (sample) => sample.s.budget.waiting >= 1 && sample.s.budget.active < sample.s.budget.limit,
    );
    check(
      "E1: W's HISTORY waits for a token with capacity free; nothing is granted",
      freeWaiter &&
        granted.size === 1 &&
        window.every((sample) => mirrorOf(sample.s, W.id)?.state === "pending-splice"),
      `granted ${[...granted].join("/")}, waiter with free capacity: ${freeWaiter}, W ${mirrorOf(window.at(-1)?.s, W.id)?.state}`,
    );
    const last = window.at(-1)?.s;
    check(
      "E1: no op starts off-head, V's mirror is the head, the boot hold was handed to V",
      window.every(
        (sample) =>
          sample.s.demand.startsWhileHeld === 0 &&
          sample.s.demand.backlogStarts === 0 &&
          mirrorOf(sample.s, V.id)?.demand === "head" &&
          sample.s.demand.bootHold === "demand",
      ),
      `startsWhileHeld ${last?.demand.startsWhileHeld}, backlogStarts ${last?.demand.backlogStarts}, V ${mirrorOf(last, V.id)?.demand}, bootHold ${last?.demand.bootHold}`,
    );

    const sentBefore = last?.demand.released.sent ?? 0;
    contPid(V.hostPid);
    await firstData(v);
    let sentAfter = null;
    for (const deadline = Date.now() + 3000; Date.now() < deadline; ) {
      const s = await stats();
      if (s.demand.released.sent > sentBefore && s.demand.queue === 0) {
        sentAfter = { s, ms: v.firstDataAt == null ? null : Math.round(performance.now() - v.firstDataAt) };
        break;
      }
      await sleep(10);
    }
    check(
      "E1: V's demand ends where its snapshot is sent (released.sent, queue empty) within 1 s of its first data",
      sentAfter !== null && sentAfter.ms !== null && sentAfter.ms < 1000,
      sentAfter ? `${sentAfter.ms} ms` : "not released as sent within 3 s",
    );
    const text = await firstRender(v);
    check("E1: after SIGCONT, V's first replay renders its history", text.includes("V-END"));
    const settled = await waitForStats(
      (s) => D.every((t) => caughtUp(mirrorOf(s, t.id))) && caughtUp(mirrorOf(s, W.id)),
      15000,
    );
    check(
      "E1: then every D finishes and W is granted and seeded",
      D.every((t) => caughtUp(mirrorOf(settled, t.id))) && caughtUp(mirrorOf(settled, W.id)),
      `W ${mirrorOf(settled, W.id)?.state}, granted ${settled.budget.granted}`,
    );

    // --- E10: a caught-up mirror takes no demand ------------------------------
    const demandsBefore = (await stats()).demand.demands;
    const d1 = await viewer(D[0].id);
    const d1Text = await firstRender(d1, 5000);
    const demandsAfter = (await stats()).demand.demands;
    const d1Ms = d1.firstDataAt == null ? null : Math.round(d1.firstDataAt - d1.connectedAt);
    check(
      "E10: a viewer of a caught-up mirror takes no demand and is served at once",
      demandsAfter === demandsBefore && d1Ms !== null && d1Ms < 500,
      `demands ${demandsBefore} → ${demandsAfter}, first data after ${d1Ms} ms`,
    );
    check("E1: D1's viewer renders its history", d1Text.includes("D1-END"));
    const w = await viewer(W.id);
    check("E1: W's viewer renders its history", (await firstRender(w)).includes("W-END"));

    // --- E9: boot marks ---------------------------------------------------
    const drainedLogged = await waitForLog(boot.from, /\[boot\] seed chain drained t\+/, 15000);
    const drained = markFields(bootMarks(boot.from, "seed chain drained")[0]);
    check(
      "E9: `seed chain drained` carries demands≥1 capped=0 bootHold=demand and a numeric maxHoldMs",
      drainedLogged &&
        Number(drained.demands) >= 1 &&
        drained.capped === "0" &&
        drained.bootHold === "demand" &&
        Number.isFinite(Number(drained.maxHoldMs)),
      `demands=${drained.demands} capped=${drained.capped} bootHold=${drained.bootHold} maxHoldMs=${drained.maxHoldMs}`,
    );
    check(
      "E9: `restore attach queued` carries demandHoldMs=5000",
      boot.queuedFields.demandHoldMs === "5000",
      `demandHoldMs=${boot.queuedFields.demandHoldMs}`,
    );

    // --- F9: steady state, gate on ------------------------------------------
    const f9 = await viewTwoExited("F9 (gate on)");
    check(
      "F9: precondition: X2's demand queued behind a busy X1 (else INCONCLUSIVE)",
      f9.queuedBehindBusy >= 1 && f9.x1Behind >= 3,
      `queuedBehindBusy +${f9.queuedBehindBusy}, ${f9.x1Behind} samples with X1 behind`,
    );
    check(
      "F9: X2 parses nothing while X1 is behind; no op starts off-head",
      f9.x2Moved === 0 && f9.startsWhileHeld === 0 && f9.backlogStarts === 0,
      `X2 moved in ${f9.x2Moved} samples, startsWhileHeld +${f9.startsWhileHeld}, backlogStarts +${f9.backlogStarts}`,
    );
    check("F9: neither demand ran into its cap (each ended at its snapshot)", f9.capped === 0, `capped +${f9.capped}`);
    check(
      "F9: X1 is served before X2, and both render their history",
      f9.served &&
        f9.x1.firstDataOrder < f9.x2.firstDataOrder &&
        f9.text1.includes("X1-END") &&
        f9.text2.includes("X2-END"),
      `order X1 ${f9.x1.firstDataOrder}, X2 ${f9.x2.firstDataOrder}`,
    );
  }

  // ===========================================================================
  // B2: E3 per-screen tenure cap
  // ===========================================================================
  boot = await bootWith("B2: tenure cap (hold 600ms)", { REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS: "600" }, { stopV: true });
  {
    const begunAt = performance.now();
    const v1 = await viewer(V.id);
    const v2 = await viewer(V.id);
    let capped = null;
    const deadline = Date.now() + 4000;
    while (!capped && Date.now() < deadline) {
      const s = await stats();
      if (s.demand.capped >= 1) capped = { s, at: performance.now() };
      else await sleep(15);
    }
    const capMs = capped ? Math.round(capped.at - begunAt) : null;
    check(
      "E3: one cap releases both viewers of the stopped mirror at once",
      capped !== null &&
        capped.s.demand.capped === 1 &&
        capped.s.demand.queue === 0 &&
        capped.s.demand.released.cap === 2,
      capped
        ? `capped ${capped.s.demand.capped}, queue ${capped.s.demand.queue}, released.cap ${capped.s.demand.released.cap}`
        : "no cap within 4s",
    );
    check("E3: the cap lands one tenure after the demand began", capMs !== null && capMs >= 450 && capMs < 2500, `${capMs} ms`);
    const dDone = await waitForStats((s) => D.every((t) => caughtUp(mirrorOf(s, t.id))), 10000);
    check(
      "E3: every D finishes parsing while V is still stopped",
      D.every((t) => caughtUp(mirrorOf(dDone, t.id))) && mirrorOf(dDone, V.id)?.state === "pending-splice",
    );
    const v3 = await viewer(V.id);
    const refused = await waitForStats((s) => s.demand.refusedBarred >= 1, 3000);
    check(
      "E3: a third viewer is refused while the capped mirror has parsed nothing",
      refused.demand.refusedBarred >= 1 && refused.demand.queue === 0,
      `refusedBarred ${refused.demand.refusedBarred}, queue ${refused.demand.queue}`,
    );
    contPid(V.hostPid);
    const texts = await Promise.all([v1, v2, v3].map((client) => firstRender(client)));
    check("E3: after SIGCONT all three viewers render V's history", texts.every((text) => text.includes("V-END")));
  }

  // ===========================================================================
  // B3: E4 FIFO across mirrors
  // ===========================================================================
  boot = await bootWith("B3: FIFO across viewers", {}, { stopV: true });
  {
    const v = await viewer(V.id);
    await sleep(100);
    const w = await viewer(W.id);
    const seeded = await waitForStats((s) => mirrorOf(s, W.id)?.state === "seeded", 3000);
    check("E4: W's viewer expedites its HISTORY (seeded)", mirrorOf(seeded, W.id)?.state === "seeded");
    const sampler = startSampler(20);
    await sleep(600);
    const window = await sampler.stop();
    const parsed = new Set(window.map((sample) => mirrorOf(sample.s, W.id)?.progress?.parsed));
    const states = new Set(window.map((sample) => mirrorOf(sample.s, W.id)?.demand));
    check(
      "E4: W's seeded HISTORY stays parked behind V's demand",
      window.length >= 8 &&
        parsed.size === 1 &&
        window.every((sample) => behind(mirrorOf(sample.s, W.id))) &&
        [...states].every((state) => state === "queued" || state === "parked") &&
        window.every((sample) => mirrorOf(sample.s, V.id)?.demand === "head"),
      `W parsed ${[...parsed].join("/")}, W demand ${[...states].join("/")}`,
    );
    contPid(V.hostPid);
    const [vText, wText] = await Promise.all([firstRender(v), firstRender(w)]);
    check(
      "E4: V is served before W, and both render their history",
      v.firstDataOrder !== null &&
        v.firstDataOrder < w.firstDataOrder &&
        vText.includes("V-END") &&
        wText.includes("W-END"),
      `order V ${v.firstDataOrder}, W ${w.firstDataOrder}`,
    );
    const gapMs = v.firstDataAt == null || w.firstDataAt == null ? null : Math.round(w.firstDataAt - v.firstDataAt);
    check(
      "E4: W is served within 1.5 s of V (V's demand ended at its snapshot, not at its 5 s tenure)",
      gapMs !== null && gapMs < 1500,
      `${gapMs} ms`,
    );
  }

  // ===========================================================================
  // B4: E6 viewer close, E7a SIGTERM with a held demand
  // ===========================================================================
  boot = await bootWith("B4: viewer close, SIGTERM mid-demand", {}, { stopV: true });
  {
    const v = await viewer(V.id);
    const held = await waitForStats((s) => mirrorOf(s, V.id)?.demand === "head", 3000);
    const parsedBefore = D.map((t) => mirrorOf(held, t.id)?.progress?.parsed ?? 0);
    check(
      "E6: precondition: V's demand holds the head with D behind",
      mirrorOf(held, V.id)?.demand === "head" && D.some((t) => behind(mirrorOf(held, t.id))),
    );
    const closedAt = performance.now();
    v.close();
    openViewers.delete(v);
    const after = await waitForStats(
      (s) =>
        s.demand.released.closed >= 1 &&
        s.demand.queue === 0 &&
        D.some((t, index) => (mirrorOf(s, t.id)?.progress?.parsed ?? 0) > parsedBefore[index]),
      2000,
      15,
    );
    const ms = Math.round(performance.now() - closedAt);
    check(
      "E6: closing the viewer ends its demand at once and D resumes",
      after.demand.released.closed >= 1 &&
        after.demand.queue === 0 &&
        D.some((t, index) => (mirrorOf(after, t.id)?.progress?.parsed ?? 0) > parsedBefore[index]) &&
        ms < 1000,
      `released.closed ${after.demand.released.closed}, queue ${after.demand.queue}, ${ms} ms`,
    );

    // --- E13: the Reviews composer read's read-start check -------------------
    {
      const vHold = await viewer(V.id);
      await waitForStats((s) => mirrorOf(s, V.id)?.demand === "head", 3000);
      const d1 = await viewer(D[0].id);
      const fedBefore = mirrorOf(await stats(), D[0].id)?.progress?.fed ?? 0;
      d1.send("seq -f 'E13-%06g' 1 30000\r");
      const fedMore = await waitForStats((s) => {
        const m = mirrorOf(s, D[0].id);
        return (m?.progress?.fed ?? 0) > fedBefore && behind(m) && mirrorOf(s, V.id)?.demand === "head";
      }, 3000, 15);
      let readResult = null;
      const read = postJson("/api/tasks/_test/review-screen-read", { id: D[0].id }).then((r) => (readResult = r));
      await sleep(150);
      const waitingAtType = readResult === null && behind(mirrorOf(await stats(), D[0].id));
      d1.send("abc"); // typed while the read waits, never submitted
      await sleep(100);
      vHold.close(); // V's demand ends: D1 parses and the read lands
      openViewers.delete(vHold);
      await read;
      check(
        "E13: precondition: the composer read waited behind V's demand on a mirror with output to parse",
        behind(mirrorOf(fedMore, D[0].id)) && waitingAtType,
        `D1 ${JSON.stringify(mirrorOf(fedMore, D[0].id)?.progress)}, waiting at the keystroke ${waitingAtType}`,
      );
      check(
        "E13: a keystroke typed while the read waited counts as unsent text",
        readResult?.status === 200 && readResult.body?.result?.composer === "text",
        JSON.stringify(readResult?.body),
      );
      await waitForStats((s) => caughtUp(mirrorOf(s, D[0].id)), 5000);
      const control = await postJson("/api/tasks/_test/review-screen-read", { id: D[0].id });
      check(
        "E13: the same grid read later, with no new keystroke, is not \"text\" (else E13 is vacuous)",
        control.status === 200 && control.body?.result && control.body.result.composer !== "text",
        JSON.stringify(control.body),
      );
      d1.send("\x15"); // clear the line for later boots
      await sleep(100);
      d1.close();
      openViewers.delete(d1);
    }

    const v2 = await viewer(V.id);
    const heldAgain = await waitForStats((s) => mirrorOf(s, V.id)?.demand === "head", 3000);
    check("E7a: precondition: a new viewer of the stopped V holds the head", mirrorOf(heldAgain, V.id)?.demand === "head");
    const from = h.logs().length;
    await sigtermAndAwaitExit();
    openViewers.delete(v2);
    const { line, fields } = shutdownLine(h.logs().slice(from));
    check(
      "E7a: SIGTERM with a held demand exits closed inside the drain cap",
      fields.exit === "closed" && Number(fields.elapsedMs) < 1500,
      line,
    );
  }

  // ===========================================================================
  // B5: E7b SIGTERM while a read waits behind the boot hold
  // ===========================================================================
  boot = await bootWith("B5: SIGTERM while a read waits behind the boot hold", {}, { stopV: false });
  {
    await sleep(100);
    let answeredAt = null;
    const read = postJson("/api/tasks/_test/mirror-read", { id: D[0].id }).then(
      (result) => {
        answeredAt = performance.now();
        return result;
      },
      (error) => {
        answeredAt = performance.now();
        return { status: 0, body: null, error: error.message };
      },
    );
    await sleep(100);
    const pendingAtSignal = answeredAt === null;
    const from = h.logs().length;
    const signalAt = performance.now();
    const exited = sigtermAndAwaitExit();
    const result = await read;
    await exited;
    const readMs = Math.round(answeredAt - signalAt);
    const { line, fields } = shutdownLine(h.logs().slice(from));
    check("E7b: precondition: the read waits behind the boot hold", pendingAtSignal);
    check(
      "E7b: the read answers soon after SIGTERM (the shutdown release, not the cap)",
      result.status === 200 && result.body?.available === true && readMs < 700,
      `status ${result.status}, available ${result.body?.available}, ${readMs} ms after SIGTERM`,
    );
    check(
      "E7b: the drain exits closed well before the boot hold's cap",
      fields.exit === "closed" && Number(fields.elapsedMs) < 1000,
      line,
    );
  }

  // ===========================================================================
  // B6: E8 boot hold with no viewer
  // ===========================================================================
  boot = await bootWith("B6: boot hold, no viewer", {}, { stopV: false });
  {
    // The cap is re-armed at `restore attach queued` (after the eager seeds),
    // so nothing may parse before queued + 1500 ms: samples ANSWERED up to
    // 50 ms before that (wall clock, the marks' clock) must all be still.
    const startWall = Number(markFields(bootMarks(boot.from, "restore attach start")[0]).wall);
    const sampler = startSampler(25);
    const until = boot.queuedWall + 1450;
    while (Date.now() < until) await sleep(25);
    const window = (await sampler.stop()).filter((sample) => sample.wall < until);
    const moved = window.filter((sample) => D.some((t) => (mirrorOf(sample.s, t.id)?.progress?.parsed ?? 0) > 0));
    console.log(`  eager seed loop: ${boot.queuedWall - startWall} ms from \`restore attach start\` to queued`);
    check(
      "E8: until 50 ms before the re-armed cap (queued + 1450 ms) no D parses anything",
      window.length >= 10 && moved.length === 0 && window.every((sample) => D.every((t) => behind(mirrorOf(sample.s, t.id)))),
      `${window.length} samples, ${moved.length} with D progress`,
    );
    const capped = await waitForStats((s) => s.demand.bootHold === "cap", 3000);
    check("E8: the boot hold then ends at its cap", capped.demand.bootHold === "cap", `bootHold ${capped.demand.bootHold}`);
    const done = await waitForStats(
      (s) => D.every((t) => caughtUp(mirrorOf(s, t.id))) && caughtUp(mirrorOf(s, W.id)) && caughtUp(mirrorOf(s, V.id)),
      15000,
    );
    check(
      "E8: background parsing then drains (D, V and W)",
      D.every((t) => caughtUp(mirrorOf(done, t.id))) && caughtUp(mirrorOf(done, W.id)) && caughtUp(mirrorOf(done, V.id)),
    );
    const drainedLogged = await waitForLog(boot.from, /\[boot\] seed chain drained t\+/, 10000);
    const drained = markFields(bootMarks(boot.from, "seed chain drained")[0]);
    check(
      "E8: `seed chain drained` has bootHold=cap demands=0",
      drainedLogged && drained.bootHold === "cap" && drained.demands === "0",
      `bootHold=${drained.bootHold} demands=${drained.demands}`,
    );
  }

  // ===========================================================================
  // B7: F9 negative self-test (kill switch)
  // ===========================================================================
  boot = await bootWith("B7: kill switch (hold 0)", { REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS: "0" }, { stopV: false });
  {
    const settled = await waitForStats(
      (s) => D.every((t) => caughtUp(mirrorOf(s, t.id))) && caughtUp(mirrorOf(s, W.id)) && caughtUp(mirrorOf(s, V.id)),
      15000,
    );
    check(
      "B7: the gate is off (no boot hold) and boot settles",
      settled.demand.holdMs === 0 && settled.demand.bootHold === "off" && caughtUp(mirrorOf(settled, W.id)),
      `holdMs ${settled.demand.holdMs}, bootHold ${settled.demand.bootHold}`,
    );
    const off = await viewTwoExited("F9 (gate off)");
    check(
      "F9-off: precondition: X2's demand queued behind a busy X1 (else INCONCLUSIVE)",
      off.queuedBehindBusy >= 1,
      `queuedBehindBusy +${off.queuedBehindBusy}`,
    );
    check(
      "F9-off: with the gate off X2 starts ops while X1 is head (else F9's oracle is vacuous)",
      off.startsWhileHeld > 0 && off.x2Moved >= 1,
      `startsWhileHeld +${off.startsWhileHeld}, X2 moved in ${off.x2Moved} samples`,
    );
    check(
      "F9-off: both still render their history",
      off.served && off.text1.includes("X1-END") && off.text2.includes("X2-END"),
    );
  }

  // ===========================================================================
  // B8: E5 session close mid-demand (deletes V)
  // ===========================================================================
  boot = await bootWith("B8: terminal deleted mid-demand", {}, { stopV: true });
  {
    const v = await viewer(V.id);
    const held = await waitForStats((s) => mirrorOf(s, V.id)?.demand === "head", 3000);
    const parsedBefore = D.map((t) => mirrorOf(held, t.id)?.progress?.parsed ?? 0);
    check(
      "E5: precondition: V's demand holds the head with D behind",
      mirrorOf(held, V.id)?.demand === "head" && D.some((t) => behind(mirrorOf(held, t.id))),
    );
    // The close handshake cannot complete: only the screen-side release can end it.
    v.ws._socket.pause();
    const deletedAt = performance.now();
    const deleting = fetch(`http://127.0.0.1:${h.port}/api/terminals/${V.id}`, { method: "DELETE" }).catch(() => null);
    const after = await waitForStats(
      (s) =>
        s.demand.queue === 0 &&
        D.some((t, index) => (mirrorOf(s, t.id)?.progress?.parsed ?? 0) > parsedBefore[index]),
      2000,
      15,
    );
    const ms = Math.round(performance.now() - deletedAt);
    check(
      "E5: deleting the terminal releases its demand screen-side at once and D resumes",
      after.demand.queue === 0 &&
        after.demand.released.disposed >= 1 &&
        after.demand.released.closed === 0 &&
        D.some((t, index) => (mirrorOf(after, t.id)?.progress?.parsed ?? 0) > parsedBefore[index]) &&
        ms < 1000,
      `queue ${after.demand.queue}, released.disposed ${after.demand.released.disposed}, ` +
        `released.closed ${after.demand.released.closed}, ${ms} ms`,
    );
    contPid(V.hostPid); // its pending SIGTERM (the delete's pkill) lands now
    await deleting;
    v.ws._socket.resume();
  }

  // ===========================================================================
  // B9: E11 the idle poke (no legacy entry, no viewer), E12 a displayed re-splice
  // ===========================================================================
  for (const t of D) {
    await fetch(`http://127.0.0.1:${h.port}/api/terminals/${t.id}`, { method: "DELETE" }).catch(() => null);
  }
  boot = await bootWith("B9: no legacy entry, no viewer; then a re-splice", {}, { stopV: false });
  {
    const noLegacy = (await Promise.all(D.map((t) => terminalSummary(t.id)))).every((t) => t === null);
    const sampler = startSampler(25);
    const until = boot.queuedWall + 1000;
    while (Date.now() < until) await sleep(25);
    const window = await sampler.stop();
    const heldBack = window.filter(
      (sample) =>
        sample.s.demand.held &&
        sample.s.budget.waiting >= 1 &&
        sample.s.budget.forced === 0 &&
        sample.s.budget.active === 0 &&
        mirrorOf(sample.s, W.id)?.state === "pending-splice",
    );
    check(
      "E11: precondition: no legacy entry, and W's HISTORY waits under the boot hold with no forced job",
      noLegacy && heldBack.length >= 3,
      `noLegacy ${noLegacy}, ${heldBack.length}/${window.length} samples held back, last budget ${JSON.stringify(window.at(-1)?.s.budget)}`,
    );
    const granted = await waitForStats((s) => caughtUp(mirrorOf(s, W.id)), 6000);
    const sinceQueued = Date.now() - boot.queuedWall;
    check(
      "E11: the boot hold's end alone gets W granted and seeded (the idle poke)",
      caughtUp(mirrorOf(granted, W.id)) && granted.demand.bootHold === "cap" && sinceQueued < 4500,
      `W ${mirrorOf(granted, W.id)?.state}, bootHold ${granted.demand.bootHold}, ${sinceQueued} ms after queued`,
    );

    const w = await viewer(W.id);
    check("E12: W's viewer renders its history", (await firstRender(w)).includes("W-END"));
    const before = await stats();
    const dropped = await postJson("/api/tasks/_test/drop-ptyhost-link", { id: W.id });
    let refresh = null;
    for (const deadline = Date.now() + 8000; Date.now() < deadline && !refresh; ) {
      if (w.dataMessages.length >= 2) refresh = w.dataMessages.at(-1);
      else await sleep(20);
    }
    const after = await waitForStats((s) => caughtUp(mirrorOf(s, W.id)), 5000);
    check(
      "E12: the re-splice re-seeds W and refreshes the displayed viewer",
      dropped.status === 200 &&
        (after.seeds?.splice || 0) > (before.seeds?.splice || 0) &&
        refresh !== null &&
        (await renderThrough(refresh)).text.includes("W-END"),
      `drop ${dropped.status}, splices ${before.seeds?.splice} → ${after.seeds?.splice}, refresh ${refresh !== null}`,
    );
    check(
      "E12: ...without taking a demand (the refresh waits like any other mirror work)",
      after.demand.demands === before.demand.demands && after.demand.queue === 0,
      `demands ${before.demand.demands} → ${after.demand.demands}, queue ${after.demand.queue}`,
    );
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  closeViewers();
  for (const pid of [...stoppedPids]) contPid(pid);
  await h?.shutdown();
}

console.log(`\nelapsed ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
finish("probe-demand-first");
