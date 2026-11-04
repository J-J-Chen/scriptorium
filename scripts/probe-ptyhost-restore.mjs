// Regression probe: fair boot re-adoption of surviving ptyhost daemons.
//
// A bounded restore pool must not turn into head-of-line blocking: if its first
// N daemons are wedged, later live daemons still need their HISTORY spliced and
// hidden-agent observation restored. Opening a queued terminal is demand work
// and must bypass the boot queue. Failed boot attempts are retried later rather
// than abandoning hidden sessions permanently.
//
// The same boot pins the restart timing marks (boot-timing.js): every boot mark
// lands once, the pool's "drained" mark waits out pending retries, logs once and
// accounts for every session, the bounded parse chain's "seed chain drained"
// logs once within its K (maxGranted: background tokens only), the first
// viewer replay logs once despite later re-snapshots, and every line carries a
// wall clock plus counts only (no cwd, no terminal content).
//
// Parse tokens are taken only after HISTORY arrives: while the pool's slots
// are parked on the two stopped daemons' handshakes (inside one idle window),
// the budget holds no token and has no waiter (TASKS_TEST mirror-stats).
//
// A second boot pins the pool's verdicts for a HELLO that decides the session
// itself: fake daemons answer at real terminals' sockets, one speaking a
// foreign protocol version and one reporting its shell already exited. The
// drained mark counts them as blocked and exited, never as attached. A third
// splices and then reports an exit right behind its HISTORY (start() drains
// it, clearing hostLink): that splice was ours, so it counts as attached.
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  sleep,
} from "./probe-lib.mjs";

async function terminalMap(harness) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`);
  const body = await response.json();
  return new Map((body.terminals || []).map((terminal) => [terminal.id, terminal]));
}

async function waitFor(harness, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = new Map();
  while (Date.now() < deadline) {
    snapshot = await terminalMap(harness);
    if (predicate(snapshot)) return snapshot;
    await sleep(50);
  }
  return snapshot;
}

const BOOT_LINE = /^\[boot\] ([a-z ]+) t\+\d+ms wall=\d{13}((?: \w+=[\w.-]+)*)$/;
// The [boot] info lines that are not timing marks (config.js
// instanceModeLogLine, phase 1 increment 1.3; stateDirLogLine, 1.4;
// restart-preflight.js serviceBootLine, 1.5). Only their exact shapes are exempt.
const INSTANCE_LINE = /^\[boot\] instance mode=(?:primary|dev|probe) source=(?:env|inferred|invalid) port=\d+$/;
const STATE_DIR_LINE = /^\[boot\] state dir=\S.* \((?:env|legacy-state|worktree|default)\) env files=\S.*$/;
const SERVICE_LINE = /^\[boot\] service label=[A-Za-z0-9][A-Za-z0-9.-]* supervised=(?:yes|no)$/;

function bootLines(text) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("[boot] ") && ![INSTANCE_LINE, STATE_DIR_LINE, SERVICE_LINE].some((re) => re.test(line)))
    .map((line) => ({ line, match: BOOT_LINE.exec(line) }));
}

async function mirrorStats(harness) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/tasks/_test/mirror-stats`);
  return response.json();
}

function bootField(entry, key) {
  return Number(new RegExp(` ${key}=(\\d+)`).exec(entry?.line || "")?.[1]);
}

async function waitForLog(harness, from, pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(harness.logs().slice(from))) return true;
    await sleep(50);
  }
  return pattern.test(harness.logs().slice(from));
}

// A stand-in daemon: listens on a real terminal's socket, records its pid
// where the server looks (its argv names the socket, as liveness requires),
// and answers every connect with HELLO + an empty HISTORY. Mode "blocked"
// speaks protocol v2; mode "exited" is v1 with an exit in its HELLO; mode
// "drained-exit" is a live v1 HELLO with an EXIT frame in the same write.
const FAKE_DAEMON = `
const net = require("node:net");
const fs = require("node:fs");
const [sock, pidFile, mode] = process.argv.slice(2);
const frame = (type, payload) => {
  const out = Buffer.alloc(5 + payload.length);
  out[0] = type;
  out.writeUInt32LE(payload.length, 1);
  payload.copy(out, 5);
  return out;
};
const exit = { exitCode: 3, signal: 0, exitedAt: new Date().toISOString(), totalWritten: 0 };
const hello = mode === "blocked"
  ? { v: 2, pid: process.pid, cols: 80, rows: 24, totalWritten: 0, trimGen: 0 }
  : { v: 1, pid: process.pid, shellPid: 0, cols: 80, rows: 24, totalWritten: 0, trimGen: 0,
      startedAt: new Date().toISOString(), exited: mode === "exited" ? exit : null };
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  const frames = [frame(0x01, Buffer.from(JSON.stringify(hello))), frame(0x02, Buffer.alloc(8))];
  if (mode === "drained-exit") frames.push(frame(0x04, Buffer.from(JSON.stringify(exit))));
  socket.write(Buffer.concat(frames));
});
server.listen(sock, () => fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid })));
`;

// Production keeps a five-second idle window. Shorten only this isolated probe
// so two deliberately stopped daemons release their slots quickly, while
// leaving room to sample the budget while they are still parked.
const IDLE_MS = 1500;

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY: "2",
    REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS: String(IDLE_MS),
    REPORT_VIEWER_TASKS_TEST: "1", // the mirror-stats seam
  },
});
const terminals = [];
const stoppedPids = new Set();
const fakePids = new Set();
let demandViewer = null;

try {
  for (let i = 0; i < 4; i += 1) {
    terminals.push(await harness.createTerminal({ cols: 80, rows: 24 }));
  }
  check(
    "fixture created four live ptyhost sessions",
    terminals.every((terminal) => terminal.host === "ptyhost" && terminal.hostPid),
  );

  await harness.stop();
  for (const terminal of terminals.slice(0, 2)) {
    process.kill(terminal.hostPid, "SIGSTOP");
    stoppedPids.add(terminal.hostPid);
  }

  const bootLogFrom = harness.logs().length;
  await harness.start();

  // Both pool slots go to the stopped daemons (registry order, same rank).
  // Once the pump started them, a token taken before HISTORY would be held
  // (or waited for) well within 150ms; sample inside their idle window.
  const stoppedIds = terminals.slice(0, 2).map((terminal) => terminal.id);
  const stoppedOf = (stats) => stoppedIds.map((id) => (stats?.sessions || []).find((s) => s.id === id));
  for (const deadline = Date.now() + IDLE_MS; Date.now() < deadline; ) {
    if (stoppedOf(await mirrorStats(harness)).every((s) => s?.poolOrder > 0)) break;
    await sleep(20);
  }
  await sleep(150);
  const parked = await mirrorStats(harness);
  const sampledAt = Date.now();
  const queuedWall = Number(
    / wall=(\d{13})/.exec(
      harness
        .logs()
        .slice(bootLogFrom)
        .split("\n")
        .find((line) => line.startsWith("[boot] restore attach queued ")) || "",
    )?.[1],
  );
  const parkedStopped = stoppedOf(parked);
  check(
    "the pool is parked on both stopped daemons, inside their idle window",
    parkedStopped.every((s) => s?.poolOrder > 0 && s.state === "pending-splice") &&
      Number.isFinite(queuedWall) && sampledAt - queuedWall < IDLE_MS,
    `${JSON.stringify(parkedStopped)} sinceQueued=${sampledAt - queuedWall}ms`,
  );
  check(
    "parked handshakes hold no parse token and wait for none (tokens come after HISTORY)",
    parked?.budget?.active === 0 && parked.budget.grantedActive === 0 && parked.budget.waiting === 0,
    JSON.stringify(parked?.budget),
  );

  // Terminal 4 is still behind the two occupied restore slots. Its viewer
  // should start a normal demand attach immediately, preserving ordered input
  // even if the link has not completed yet.
  demandViewer = await connectTerminal(harness.port, terminals[3].id);
  await captureReplay(demandViewer, 1500);
  demandViewer.send("echo RESTORE-DEMAND-OK\r");
  await demandViewer.waitFor(/RESTORE-DEMAND-OK/, 3000);
  check("viewer-demand attach bypasses the saturated boot pool", true);

  // Once the two stopped daemons hit one idle timeout, their workers must move
  // on. The old pool retried each forever and terminal 3 remained hostPid:null.
  const afterFairTurn = await waitFor(
    harness,
    (snapshot) => Boolean(snapshot.get(terminals[2].id)?.hostPid),
    IDLE_MS + 3000,
  );
  check(
    "wedged early daemons release restore slots for later sessions",
    Boolean(afterFairTurn.get(terminals[2].id)?.hostPid),
    `later hostPid=${afterFairTurn.get(terminals[2].id)?.hostPid || "unset"}`,
  );

  // Requeued failures must remain self-healing: when the daemons can run again,
  // the server adopts them without a viewer opening either terminal.
  for (const pid of stoppedPids) process.kill(pid, "SIGCONT");
  stoppedPids.clear();
  const recovered = await waitFor(
    harness,
    (snapshot) => terminals.every((terminal) => snapshot.get(terminal.id)?.hostPid),
    5000,
  );
  check(
    "failed boot attaches retry after the fair turn",
    terminals.every((terminal) => recovered.get(terminal.id)?.hostPid),
  );

  // Restart timing marks. Drained only once the retries above have settled;
  // the seed chain once the last background parse released its token too.
  await waitForLog(harness, bootLogFrom, /\[boot\] restore pool drained /, 6000);
  await waitForLog(harness, bootLogFrom, /\[boot\] seed chain drained /, 4000);
  const lines = bootLines(harness.logs().slice(bootLogFrom));
  const byLabel = (label) => lines.filter((entry) => entry.match?.[1] === label);
  check(
    "every boot timing line has the canonical shape (wall clock, counts only)",
    lines.length > 0 && lines.every((entry) => entry.match),
    lines.filter((entry) => !entry.match).map((entry) => entry.line).join(" | "),
  );
  const onceLabels = [
    "modules loaded",
    "build",
    "listening",
    "terminals restored",
    "listen callback done",
    "restore attach start",
    "event loop first free",
    "restore attach queued",
    "first viewer replay",
    "restore pool drained",
    "seed chain drained",
  ];
  const counts = onceLabels.map((label) => `${label}=${byLabel(label).length}`);
  check(
    "each boot mark logs exactly once (first replay despite later re-snapshots)",
    onceLabels.every((label) => byLabel(label).length === 1),
    counts.join(", "),
  );
  check("the pool's first-pass mark logs at most once", byLabel("restore pool first pass").length <= 1);
  const drained = byLabel("restore pool drained")[0];
  check(
    "drained counts the whole pool, its failed attempts and no pending retry",
    bootField(drained, "sessions") === 4 &&
      bootField(drained, "failedAttempts") >= 2 &&
      bootField(drained, "retrying") === 0,
    drained?.line,
  );
  const outcomes = ["attached", "demandAttached", "deadDormant", "deadSeeded", "exited", "blocked", "dropped"];
  check(
    "drained accounts for every pool session exactly once (no dead daemon here)",
    outcomes.reduce((sum, key) => sum + bootField(drained, key), 0) === 4 &&
      bootField(drained, "deadDormant") === 0,
    drained?.line,
  );
  // maxGranted is the K oracle (maxActive also counts forced jobs).
  const seedChain = byLabel("seed chain drained")[0];
  check(
    "seed chain drained: at most K=2 background tokens held at once, none stuck",
    bootField(seedChain, "maxGranted") <= 2 && bootField(seedChain, "stuck") === 0,
    seedChain?.line,
  );
  check(
    "restored-session marks count the inventory",
    bootField(byLabel("terminals restored")[0], "sessions") === 4 &&
      bootField(byLabel("restore attach queued")[0], "poolSessions") === 4,
  );

  // --- Second boot: HELLO-decided verdicts ----------------------------------
  demandViewer?.close();
  demandViewer = null;
  const fakes = {
    blocked: await harness.createTerminal({ cols: 80, rows: 24 }),
    exited: await harness.createTerminal({ cols: 80, rows: 24 }),
    "drained-exit": await harness.createTerminal({ cols: 80, rows: 24 }),
  };
  await harness.stop();
  const ptyhostDir = path.join(harness.stateDir, "ptyhost");
  const fakeScript = path.join(harness.stateDir, "fake-ptyhost.cjs");
  fsSync.writeFileSync(fakeScript, FAKE_DAEMON);
  const fakesUp = [];
  for (const [mode, terminal] of Object.entries(fakes)) {
    try {
      process.kill(terminal.hostPid, "SIGKILL");
    } catch {
      /* already gone */
    }
    const pidFile = path.join(ptyhostDir, `${terminal.id}.pid.json`);
    fsSync.rmSync(pidFile, { force: true });
    const fake = spawn(
      process.execPath,
      [fakeScript, path.join(ptyhostDir, `${terminal.id.slice(0, 13)}.sock`), pidFile, mode],
      { stdio: "ignore", detached: true },
    );
    fake.unref();
    fakePids.add(fake.pid);
    fakesUp.push({ pidFile, pid: fake.pid });
  }
  for (const deadline = Date.now() + 4000; Date.now() < deadline; ) {
    const up = fakesUp.every(({ pidFile, pid }) => {
      try {
        return JSON.parse(fsSync.readFileSync(pidFile, "utf8")).pid === pid;
      } catch {
        return false;
      }
    });
    if (up) break;
    await sleep(25);
  }
  const secondFrom = harness.logs().length;
  await harness.start();
  await waitForLog(harness, secondFrom, /\[boot\] restore pool drained /, 8000);
  const drained2 = bootLines(harness.logs().slice(secondFrom)).find(
    (entry) => entry.match?.[1] === "restore pool drained",
  );
  const verdicts = await terminalMap(harness);
  check(
    "a HELLO that decides the session is counted as its verdict (blocked, exited), never attached; " +
      "a splice whose EXIT start() drained is attached",
    bootField(drained2, "sessions") === 7 &&
      bootField(drained2, "attached") === 5 &&
      bootField(drained2, "blocked") === 1 &&
      bootField(drained2, "exited") === 1 &&
      outcomes.reduce((sum, key) => sum + bootField(drained2, key), 0) === 7,
    drained2?.line,
  );
  const exitedAtOf = (mode) => verdicts.get(fakes[mode].id)?.exitedAt || null;
  check(
    "both reported exits are the sessions' exits; the blocked session stays unexited",
    Boolean(exitedAtOf("exited")) && Boolean(exitedAtOf("drained-exit")) && !exitedAtOf("blocked"),
    JSON.stringify({ exited: exitedAtOf("exited"), drained: exitedAtOf("drained-exit"), blocked: exitedAtOf("blocked") }),
  );
} finally {
  demandViewer?.close();
  for (const pid of fakePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const pid of stoppedPids) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      /* daemon already exited */
    }
  }
  await harness.shutdown();
}

finish("probe-ptyhost-restore");
