// Real-server probe for mirror eviction (phase 5 increment 5.20;
// src/server/terminals/mirror-budget.js). One isolated server
// (bootProbeServer) on one state dir, four boots, all with the probe seam
// SCRIPTORIUM_TEST_MIRROR_EVICT_MS=1500 (the idle window; the sweep runs every
// 375 ms while a trigger is on) and the TASKS_TEST mirror routes:
//
// 0. The owner's shape: settings budgets.preset "legacy" and neither key set
//    (so both 0 from their legacyDefault, the seam alone turning nothing on):
//    /api/config terminalScrollback is 50000, /api/diagnostics lists the three
//    budget items at their legacy defaults, no "mirror eviction" timer, no
//    `[mirror-evict]` line, and an exited terminal viewed then left keeps its
//    seeded mirror over two idle windows.
//    "Not set" holds whatever the owner opted into: BASE_ENV blanks the three
//    keys (and the mirror scrollback C's sizes rest on), which shadows an env
//    file line and a shell export alike. The boots read an env file standing
//    in for .env.local (SCRIPTORIUM_ENV_FILES) that opts in to all three, and
//    a shell export (REPORT_VIEWER_ spelling) opts in to the idle trigger; the
//    file's hard cap, which nothing blanks, shows the file is read.
// A. The default preset with SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN=30 (budget 0):
//    terminalScrollback 20000, the timer every 375 ms, the on line;
//    - an exited terminal viewed then left becomes dormant ("evicted", also as
//      /api/diagnostics' dormantReason), its `[mirror-evict]` line names it
//      (idle), and the next viewer's snapshot renders exactly as the
//      pre-eviction one (renderThrough: text, cursor, buffer); after a second
//      eviction mirrorForRead({seed:true}) (the mirror-read route) answers a
//      seeded screen with its text;
//    - a live daemon nobody views and an exited terminal still viewed are never
//      evicted; the viewed one is once its viewer leaves.
// B. The same keys after a restart with two daemons SIGKILLed (dead, no exit
//    record), one of them carrying a persisted pending-done confirmation
//    (stale-background-fallback, 120 s): both stay dormant ("dead") until a
//    decision read seeds them with the fresh-shell reset (modes off, normal
//    buffer); the dead one is evicted, a second read re-applies the reset and
//    reads the same lines, and a viewer's first snapshot after another
//    eviction is clean (checkCleanFirstSnapshot); the pending-done one stays
//    seeded throughout (its pendingDone shown held).
// C. SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN=0, SCRIPTORIUM_MIRROR_BUDGET_MB=3:
//    three exited terminals of ~1.1 MiB each, left in order: crossing 3 MiB
//    evicts only the least recently viewed (budget); a live terminal printing
//    ~2.8 MiB then pushes the rest out, older first, and is itself never
//    evicted.
// Teardown: harness.shutdown() (pkill -f of the probe's dir); the env file's
// dir is a reaped tmpDir.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  PROBE_DEFAULT_SETTINGS,
  bootProbeServer,
  captureReplay,
  check,
  checkCleanFirstSnapshot,
  connectTerminal,
  finish,
  primeDeadTuiSession,
  renderThrough,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";

const EVICT_MS = 1500;
const SWEEP_MS = EVICT_MS / 4;
// The owner's opt-in lines (operations.md "Budgets"), which every boot must
// shadow; the hard cap (99, never reached here) is the read proof.
const envDir = fs.realpathSync(tmpDir("mirror-evict-env", { reap: true }));
const OWNER_ENV_FILE = path.join(envDir, "owner.env");
fs.writeFileSync(OWNER_ENV_FILE, [
  "SCRIPTORIUM_BROWSER_SCROLLBACK=30000",
  "SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN=7",
  "SCRIPTORIUM_MIRROR_BUDGET_MB=64",
  "SCRIPTORIUM_SCREEN_SCROLLBACK=1000",
  "SCRIPTORIUM_TERMINAL_HARD_CAP=99",
  "",
].join("\n"));
const OWNER_EXPORT = { REPORT_VIEWER_MIRROR_IDLE_EVICT_MIN: "9" };
const BASE_ENV = {
  REPORT_VIEWER_TASKS_TEST: "1", SCRIPTORIUM_TEST_MIRROR_EVICT_MS: String(EVICT_MS), SCRIPTORIUM_ENV_FILES: OWNER_ENV_FILE,
  // A blank resolves the preset's default (source "env") and shadows the
  // same key's env-file line; IDLE_ON and BUDGET_ON replace the two triggers.
  SCRIPTORIUM_BROWSER_SCROLLBACK: "", SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "", SCRIPTORIUM_MIRROR_BUDGET_MB: "",
  SCRIPTORIUM_SCREEN_SCROLLBACK: "",
};
const IDLE_ON = { SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "30", SCRIPTORIUM_MIRROR_BUDGET_MB: "0" };
const BUDGET_ON = { SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "0", SCRIPTORIUM_MIRROR_BUDGET_MB: "3" };
const LEGACY_SETTINGS = { ...PROBE_DEFAULT_SETTINGS, budgets: { preset: "legacy", rule: "probe-mirror-evict" } };

async function until(read, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

let harness = null;
const viewers = [];
try {
  // The shell export: in this process's env while the harness copies it (its
  // inherited layer, kept for every later start), then put back.
  const exported = Object.fromEntries(Object.keys(OWNER_EXPORT).map((name) => [name, process.env[name]]));
  Object.assign(process.env, OWNER_EXPORT);
  try {
    harness = await bootProbeServer({ env: BASE_ENV, settings: LEGACY_SETTINGS });
  } finally {
    for (const [name, value] of Object.entries(exported)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const base = `http://127.0.0.1:${harness.port}`;
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response.json().catch(() => null);
  };
  const stats = () => api("GET", "/api/tasks/_test/mirror-stats");
  const mirrorOf = async (id) => (await stats())?.sessions?.find((session) => session.id === id) ?? null;
  const evicted = async (id) => {
    const mirror = await mirrorOf(id);
    return mirror?.state === "dormant" && mirror.reason === "evicted" ? mirror : null;
  };
  const seeded = async (id) => (await mirrorOf(id))?.state === "seeded";
  const read = (id) => api("POST", "/api/tasks/_test/mirror-read", { id, seed: true });
  const diagnostics = () => api("GET", "/api/diagnostics");
  const budgetItem = (body, key) => (body?.budgets?.items || []).find((item) => item.key === key) ?? null;
  const timerOf = (body) => (body?.timers || []).find((timer) => timer.name === "mirror eviction") ?? null;
  const logs = () => harness.logs();
  const evictLines = (from = 0) => logs().slice(from).split("\n").filter((line) => line.includes("[mirror-evict] evicted"));
  const named = (lines, id) => lines.some((line) => line.includes(id));
  const connect = async (id) => {
    const viewer = await connectTerminal(harness.port, id);
    viewers.push(viewer);
    return viewer;
  };
  const leave = async (viewer) => {
    viewer.close();
    await Promise.race([viewer.closed, sleep(3000)]);
  };
  const sawExit = (viewer) => until(() => viewer.allMessages.some((message) => message.type === "exit"), 10_000, 50);
  // A terminal that prints `command` and exits, viewed through it, then left.
  const exitedTerminal = async (command) => {
    const terminal = await harness.createTerminal();
    const viewer = await connect(terminal.id);
    await viewer.settle(600, 10_000);
    viewer.send(`${command}; exit\r`);
    await sawExit(viewer);
    await leave(viewer);
    return terminal;
  };
  const rendered = async (viewer) => {
    const { replay } = await captureReplay(viewer);
    const { term, text } = await renderThrough(`\x1bc${replay}`);
    const buffer = term.buffer.active;
    return { text, cursor: [buffer.cursorX, buffer.cursorY], type: buffer.type };
  };

  // --- 0: the owner's shape (legacy preset, keys unset) -----------------------------------------------
  const config0 = await api("GET", "/api/config");
  check("legacy: /api/config terminalScrollback is 50000", config0?.terminalScrollback === 50_000,
    String(config0?.terminalScrollback));
  const diag0 = await diagnostics();
  const items0 = ["terminal.browserScrollback", "mirror.idleEvictMin", "mirror.budgetMb"].map((key) => budgetItem(diag0, key));
  check("legacy: /api/diagnostics budgets list browserScrollback 50000 and both eviction keys 0, the preset's defaults",
    diag0?.budgets?.preset === "legacy" && items0.map((item) => item?.value).join() === "50000,0,0" &&
      items0[1]?.env === "SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN" && items0[2]?.env === "SCRIPTORIUM_MIRROR_BUDGET_MB",
    JSON.stringify(items0));
  const screen0 = budgetItem(diag0, "screen.scrollback");
  const hardCap0 = budgetItem(diag0, "terminal.hardCap");
  check("setup: the env file standing in for .env.local is read (its hard cap, 99, from .env.local)",
    hardCap0?.value === 99 && hardCap0.source === ".env.local", JSON.stringify(hardCap0));
  check("the owner's opt-in lines (that env file's, a shell export's) never reach the probe: all three keys and the mirror " +
    "scrollback come from BASE_ENV's blank (source env) at the preset's default",
    [...items0, screen0].every((item) => item?.source === "env") && screen0?.value === 20_000,
    JSON.stringify([...items0, screen0]));
  const x = await exitedTerminal("echo X-''MARK");
  const xViewer = await connect(x.id);
  await captureReplay(xViewer);
  await leave(xViewer);
  await sleep(2 * EVICT_MS + 2 * SWEEP_MS);
  check("legacy: an exited terminal viewed then left keeps its seeded mirror past two idle windows", await seeded(x.id),
    JSON.stringify(await mirrorOf(x.id)));
  const diag0b = await diagnostics();
  check("legacy: no \"mirror eviction\" timer is registered", Array.isArray(diag0b?.timers) && !timerOf(diag0b),
    JSON.stringify(diag0b?.timers?.map((timer) => timer.name)));
  check("legacy: no [mirror-evict] line at all (not even the on line)", !logs().includes("[mirror-evict]"));

  // --- A: the idle trigger ------------------------------------------------------------------------------
  const fromA = logs().length;
  await harness.restart(IDLE_ON, { settings: PROBE_DEFAULT_SETTINGS });
  const config = await api("GET", "/api/config");
  check("default preset: /api/config terminalScrollback is 20000", config?.terminalScrollback === 20_000,
    String(config?.terminalScrollback));
  const diagA = await diagnostics();
  const itemsA = ["terminal.browserScrollback", "mirror.idleEvictMin", "mirror.budgetMb"].map((key) => budgetItem(diagA, key));
  check("default preset: the budget items read 20000 (the blank: the preset's default), 30 and 0 (env)",
    diagA?.budgets?.preset === "default" && itemsA.map((item) => `${item?.value}:${item?.source}`).join() === "20000:env,30:env,0:env",
    JSON.stringify(itemsA));
  const timer = await until(async () => timerOf(await diagnostics()), 10_000, 200);
  check("on: one \"mirror eviction\" lifecycle.every timer every 375 ms once the restore settled", timer?.everyMs === SWEEP_MS,
    JSON.stringify(timer));
  check("on: one on line", /\[mirror-evict\] on: idle 1500ms, budget off, sweep every 375ms/.test(logs().slice(fromA)));
  check("restored exited terminal: dormant (exited), never evicted while unseeded",
    (await mirrorOf(x.id))?.state === "dormant" && (await mirrorOf(x.id))?.reason === "exited");

  // Controls first, so they sit through every window below.
  const live = await harness.createTerminal();
  const liveViewer = await connect(live.id);
  await liveViewer.settle(600, 10_000);
  liveViewer.send("echo L-''MARK\r");
  await liveViewer.waitFor(/L-MARK/);
  await leave(liveViewer);
  const watched = await harness.createTerminal();
  const watchedViewer = await connect(watched.id);
  await watchedViewer.settle(600, 10_000);
  watchedViewer.send("echo W-''MARK; exit\r");
  await sawExit(watchedViewer);

  const e = await exitedTerminal("printf '\\033[1;32mE-GREEN\\033[0m E-''MARK-%d\\n' 1 2 3");
  const before = await connect(e.id);
  const pre = await rendered(before);
  await leave(before);
  check("setup: the exited terminal's snapshot shows its output", pre.text.includes("E-MARK-3"), pre.text.trim().slice(-120));
  const gone = await until(() => evicted(e.id), 8000);
  check("an exited terminal viewed then left becomes dormant (evicted)", Boolean(gone), JSON.stringify(await mirrorOf(e.id)));
  const eRow = (await diagnostics())?.terminals?.find((row) => row.id === e.id);
  check("/api/diagnostics: its mirror row says dormant, dormantReason evicted", eRow?.mirror?.state === "dormant" &&
    eRow.mirror.dormantReason === "evicted", JSON.stringify(eRow?.mirror));
  check("its [mirror-evict] line names it (idle)", evictLines(fromA).some((line) => line.includes(`${e.id} (idle)`)),
    evictLines(fromA).join(" | "));
  const after = await connect(e.id);
  const post = await rendered(after);
  check("the reconnect snapshot renders exactly as the pre-eviction one (text, cursor, buffer)",
    post.text === pre.text && post.cursor.join() === pre.cursor.join() && post.type === pre.type,
    JSON.stringify({ pre: pre.cursor, post: post.cursor, preType: pre.type, postType: post.type }));
  const reseeded = await mirrorOf(e.id);
  check("the view reseeded it", reseeded?.state === "seeded" && reseeded.trigger === "view", JSON.stringify(reseeded));
  await leave(after);
  check("evicted again once left", Boolean(await until(() => evicted(e.id), 8000)));
  const eRead = await read(e.id);
  check("mirrorForRead({seed:true}) after eviction answers a seeded screen with its text",
    eRead?.available === true && eRead.state === "seeded" && eRead.lines.some((line) => line.includes("E-MARK-3")),
    JSON.stringify(eRead));

  check("a live daemon nobody views is never evicted", await seeded(live.id), JSON.stringify(await mirrorOf(live.id)));
  check("an exited terminal with a viewer is never evicted", await seeded(watched.id), JSON.stringify(await mirrorOf(watched.id)));
  check("neither is named in a [mirror-evict] line", !named(evictLines(fromA), live.id) && !named(evictLines(fromA), watched.id));
  await leave(watchedViewer);
  check("the watched one is evicted once its viewer leaves", Boolean(await until(() => evicted(watched.id), 8000)));

  // Two live daemons with history and a dead TUI's modes, ended below.
  const dead = await harness.createTerminal();
  const pending = await harness.createTerminal();
  await primeDeadTuiSession(harness, dead.id, "D-MARK");
  await primeDeadTuiSession(harness, pending.id, "P-MARK");
  check("live daemons are never evicted (two more, viewed then left)", (await seeded(dead.id)) && (await seeded(pending.id)));

  // --- B: dead daemons, a pending-done confirmation ---------------------------------------------------------
  await harness.stop();
  const pidFile = (id) => path.join(harness.stateDir, "ptyhost", `${id}.pid.json`);
  const daemonsOf = (id) => {
    try {
      return execFileSync("pgrep", ["-f", pidFile(id)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  for (const id of [dead.id, pending.id]) for (const pid of daemonsOf(id)) process.kill(pid, "SIGKILL");
  check("setup: both daemons are gone", Boolean(await until(() => !daemonsOf(dead.id).length && !daemonsOf(pending.id).length, 5000)));
  const registryFile = path.join(harness.stateDir, "terminals.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  const entry = registry.terminals.find((item) => item.id === pending.id);
  entry.agentDonePendingAt = Date.now();
  entry.agentDonePendingMode = "stale-background-fallback";
  entry.activity = { ...entry.activity, kind: "claude", command: "claude", state: "idle" };
  entry.agentResume = null;
  fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
  const fromB = logs().length;
  await harness.start(IDLE_ON);
  const dormantDead = await until(async () => {
    const [d, p] = [await mirrorOf(dead.id), await mirrorOf(pending.id)];
    return d?.reason === "dead" && p?.reason === "dead" && d.state === "dormant" && p.state === "dormant" ? [d, p] : null;
  }, 10_000);
  check("dead daemons: both mirrors dormant (dead) after the boot", Boolean(dormantDead), JSON.stringify(dormantDead));
  check("setup: the pending-done confirmation is held", (await mirrorOf(pending.id))?.pendingDone === true);
  const read1 = await read(dead.id);
  const pendingRead = await read(pending.id);
  const modesOff = (answer) => answer?.available === true && answer.state === "seeded" && answer.alt === false &&
    answer.mouse === "none" && answer.bracketedPaste === false;
  check("a decision read seeds the dead one with the fresh-shell reset (normal buffer, mouse and paste off)",
    modesOff(read1) && read1.lines.some((line) => line.includes("D-MARK")), JSON.stringify(read1));
  check("and the pending-done one", modesOff(pendingRead), JSON.stringify(pendingRead));
  check("the dead one is evicted", Boolean(await until(() => evicted(dead.id), 8000)));
  const evictedDead = await mirrorOf(dead.id);
  check("its reset is no longer applied in the fresh screen", evictedDead?.resetApplied === false, JSON.stringify(evictedDead));
  await sleep(EVICT_MS + 2 * SWEEP_MS);
  const held = await mirrorOf(pending.id);
  check("a pending-done terminal is never evicted (seeded past the window, its confirmation still held)",
    held?.state === "seeded" && held.pendingDone === true && !named(evictLines(fromB), pending.id), JSON.stringify(held));
  const read2 = await read(dead.id);
  check("a second read reseeds it with the reset re-applied and reads the same lines",
    modesOff(read2) && JSON.stringify(read2.lines) === JSON.stringify(read1.lines) && (await mirrorOf(dead.id))?.resetApplied === true,
    JSON.stringify({ read1: read1?.lines?.slice(0, 3), read2: read2?.lines?.slice(0, 3) }));
  check("evicted again", Boolean(await until(() => evicted(dead.id), 8000)));
  const deadViewer = await connect(dead.id);
  await checkCleanFirstSnapshot("dead daemon after eviction", deadViewer, "D-MARK");
  await leave(deadViewer);

  // --- C: the budget trigger ----------------------------------------------------------------------------------
  const fromC = logs().length;
  await harness.restart(BUDGET_ON);
  check("budget on: the on line", /\[mirror-evict\] on: idle off, budget 3 MiB, sweep every 375ms/.test(logs().slice(fromC)));
  const lines1200 = "seq -f 'B-%06g' 1 1200";
  const b1 = await exitedTerminal(lines1200);
  const b2 = await exitedTerminal(lines1200);
  const b3 = await exitedTerminal(lines1200);
  check("over budget: the least recently viewed exited terminal is evicted", Boolean(await until(() => evicted(b1.id), 8000)),
    evictLines(fromC).join(" | "));
  await sleep(4 * SWEEP_MS);
  check("back under budget: the newer two stay seeded", (await seeded(b2.id)) && (await seeded(b3.id)),
    JSON.stringify([await mirrorOf(b2.id), await mirrorOf(b3.id)]));
  check("its line says budget", evictLines(fromC).some((line) => line.includes(`${b1.id} (budget)`)), evictLines(fromC).join(" | "));
  const big = await harness.createTerminal();
  const bigViewer = await connect(big.id);
  await bigViewer.settle(600, 10_000);
  bigViewer.send("seq -f 'BL-%06g' 1 3000; echo BL-''DONE\r");
  await bigViewer.waitFor(/BL-DONE/, 20_000);
  await leave(bigViewer);
  const both = await until(async () => (await evicted(b2.id)) && (await evicted(b3.id)), 8000);
  check("a big live terminal pushes the other two out", Boolean(both), evictLines(fromC).join(" | "));
  const text = evictLines(fromC).join("\n");
  check("least recently viewed first: b2 before b3", text.indexOf(b2.id) >= 0 && text.indexOf(b2.id) < text.indexOf(b3.id));
  check("the live terminal is counted, never evicted", (await seeded(big.id)) && !named(evictLines(fromC), big.id));
  const bigRow = (await diagnostics())?.terminals?.find((row) => row.id === big.id);
  check("setup: the live one alone holds over 2 MiB of mirror", bigRow?.mirror?.estBytes > 2 * 1024 * 1024, String(bigRow?.mirror?.estBytes));
} catch (error) {
  check("probe-mirror-evict ran to completion", false, error?.stack || String(error));
} finally {
  for (const viewer of viewers) {
    try {
      viewer.close();
    } catch {
      /* closed */
    }
  }
  await harness?.shutdown();
}
finish("probe-mirror-evict");
