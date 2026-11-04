#!/usr/bin/env node
// probe-leaked-daemon-cleanup.mjs — E2E for the leaked-daemons card's Clean up
// button: POST /api/notifications/clean-leaked-daemons + the leak monitor's
// cleanLeakedDaemons(), driven through a real booted server against REAL
// terminal hosts (the 2026-10-06 report: "I click on it but it doesn't go away").
//
// Fixture, under one temp root: a DEAD state dir (two ptyhost daemons and a
// legacy dtach master, no client on any socket: a probe harness that died) and an
// ALIVE one (a ptyhost daemon with a client connected, standing in for a
// running dev/worktree server). The dtach master is a stand-in (phase 4
// increment 4.14 deleted the dtach host, so no dtach install is needed): a
// node script named `dtach`, run as `dtach -n <dir>/dtach/x.sock ...`, so its
// argv matches leak-monitor's residue pattern, listening on that socket as a
// master does. The probe server runs with the leak sweep
// forced on and scoped to that root by REPORT_VIEWER_LEAK_SCOPE_ROOT, so it
// can never even look at the live server's daemons.
//
// Pins: the card counts only the dead dir; the click proves it orphaned by
// sampling for orphanProofMs, SIGTERMs the dead dir's hosts (the daemons tear
// down within the grace, no SIGKILL), and clears the card; the alive dir's
// daemon survives; a click with no live card is refused (403), and so is a
// body-less (CORS-simple) POST (415). The fixture root is an `rv-` temp dir,
// i.e. probe residue — the only kind the button may kill.
//
// SAFETY: every fixture process carries the temp root in its argv; the finally
// block pkills by it and removes it, and probe-lib's exit/signal reaper does
// the same for an interrupted run.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEnvelope } from "./fixtures/http-envelope-contract.mjs";
import { bootProbeServer, check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function pidsMatching(pattern) {
  try {
    return execFileSync("pgrep", ["-f", pattern]).toString().trim().split("\n").map(Number).filter(Boolean);
  } catch {
    return [];
  }
}

function spawnDaemon(stateDir, id) {
  for (const sub of ["ptyhost", "transcripts"]) fs.mkdirSync(path.join(stateDir, sub), { recursive: true });
  const sock = path.join(stateDir, "ptyhost", `${id}.sock`);
  const child = spawn(
    process.execPath,
    [
      "--max-old-space-size=64",
      path.join(ROOT_DIR, "ptyhost.js"),
      ...["--id", id, "--sock", sock],
      ...["--transcript", path.join(stateDir, "transcripts", `${id}.log`)],
      ...["--pidfile", path.join(stateDir, "ptyhost", `${id}.pid.json`)],
      ...["--exitfile", path.join(stateDir, "ptyhost", `${id}.exit.json`)],
      ...["--shell", "/bin/zsh", "--cwd", stateDir, "--cols", "80", "--rows", "24"],
    ],
    { detached: true, stdio: "ignore", cwd: stateDir },
  );
  child.unref();
  return { pid: child.pid, sock };
}

// A legacy dtach master's stand-in: `<root>/bin/dtach -n <sock> -E -z /bin/zsh`
// (ps shows `<node> <root>/bin/dtach -n <sock> …`, which leak-monitor reads as
// a dtach master) that listens on <sock>, no client, until a signal ends it.
function spawnFakeDtachMaster(fixtureRoot, sock) {
  const bin = path.join(fixtureRoot, "bin", "dtach");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, [
    `#!${process.execPath}`,
    'const sock = process.argv[process.argv.indexOf("-n") + 1];',
    'require("node:net").createServer((c) => c.on("error", () => {})).listen(sock);',
    "",
  ].join("\n"), { mode: 0o755 });
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  const child = spawn(bin, ["-n", sock, "-E", "-z", "/bin/zsh"], { detached: true, stdio: "ignore", cwd: path.dirname(path.dirname(sock)) });
  child.unref();
  return child.pid;
}

async function waitFor(fn, { timeoutMs = 12000, everyMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(everyMs);
  }
}

async function leakCard(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/notifications?source=system`);
  if (!res.ok) return null;
  return ((await res.json()).notifications || []).find((n) => n.id === "system:leaked-daemons") || null;
}

console.log("\nprobe-leaked-daemon-cleanup");

// Reaped: an interrupted run (Ctrl-C, a runner timeout) never reaches the
// finally below; probe-lib's exit/signal reaper takes the fixture down with it.
const fixtureRoot = tmpDir("leakfix", { reap: true });
const dead = path.join(fixtureRoot, "dead");
const live = path.join(fixtureRoot, "alive");
let harness = null;
let client = null;

try {
  const deadA = spawnDaemon(dead, "dead-a");
  const deadB = spawnDaemon(dead, "dead-b");
  const liveD = spawnDaemon(live, "live-d");
  const dtachSock = path.join(dead, "dtach", "dead-c.sock");
  const fakeDtachPid = spawnFakeDtachMaster(fixtureRoot, dtachSock);
  const ready = await waitFor(
    () => [deadA, deadB, liveD].every((d) => fs.existsSync(d.sock)) && fs.existsSync(dtachSock),
  );
  check("fixture: three ptyhost daemons and a dtach master listening", Boolean(ready));
  const dtachPid = pidsMatching(`dtach -n ${dtachSock}`)[0];
  check("fixture: the stand-in dtach master is running, its argv a dtach master's", Boolean(dtachPid) && dtachPid === fakeDtachPid && alive(dtachPid),
    JSON.stringify({ dtachPid, fakeDtachPid }));
  // The alive dir's "server": a client attached to its daemon.
  client = net.connect(liveD.sock);
  client.on("error", () => {});
  client.on("data", () => {});
  await new Promise((resolve) => client.once("connect", resolve));
  await sleep(1500); // ps etime is whole seconds; the age gate below is 1s

  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_NOTIF_TEST: "1",
      REPORT_VIEWER_LEAK_SWEEP: "1", // force the monitor on for a temp state dir
      REPORT_VIEWER_LEAK_SCOPE_ROOT: fixtureRoot, // ...and never let it see anything else
      REPORT_VIEWER_LEAK_MIN_AGE_SEC: "1",
      REPORT_VIEWER_LEAK_KILL: "0",
      REPORT_VIEWER_LEAK_CPU_PCT: "100000", // no runaway cards
    },
  });
  const { port } = harness;

  const card = await waitFor(() => leakCard(port));
  check(
    "card: counts only the dead dir's daemons (the attached dir is a live server)",
    card?.title === "2 leaked terminal daemons" &&
      JSON.stringify(card?.raw?.dirs) === JSON.stringify([dead]) &&
      card?.raw?.cleanable === 2,
    JSON.stringify({ title: card?.title, raw: card?.raw }),
  );

  const simple = await fetch(`http://127.0.0.1:${port}/api/notifications/clean-leaked-daemons`, {
    method: "POST",
  });
  const simpleBody = await simple.json().catch(() => ({}));
  check(
    "endpoint: a body-less POST (no CORS preflight) is refused before anything runs (415, envelope json-required)",
    simple.status === 415 && isEnvelope(simpleBody) && simpleBody.code === "json-required"
      && simpleBody.error === "application/json body required" && alive(deadA.pid) && alive(deadB.pid),
    `${simple.status} ${JSON.stringify(simpleBody)}`,
  );

  const clickedAt = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/api/notifications/clean-leaked-daemons`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const body = await res.json().catch(() => ({}));
  const tookMs = Date.now() - clickedAt;
  check(
    "endpoint: cleans the dead dir (each daemon exits on SIGTERM, no SIGKILL) and reports the card cleared (200)",
    res.status === 200 && body.ok === true && body.killed === 3 && body.forced === 0 && body.cleared === true,
    JSON.stringify(body),
  );
  check(
    "endpoint: proved the dir orphaned over ≥15s before signalling",
    tookMs >= 15000,
    `click took ${tookMs}ms`,
  );
  check(
    "kill: the dead dir's daemons and dtach master are gone",
    !alive(deadA.pid) && !alive(deadB.pid) && !alive(dtachPid),
    JSON.stringify({ a: alive(deadA.pid), b: alive(deadB.pid), dtach: alive(dtachPid) }),
  );
  check("kill: the attached dir's daemon is untouched", alive(liveD.pid));
  const after = await leakCard(port);
  check("card: resolved", after?.state === "resolved-upstream", JSON.stringify(after?.state));

  const again = await fetch(`http://127.0.0.1:${port}/api/notifications/clean-leaked-daemons`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const againBody = await again.json().catch(() => ({}));
  check(
    "endpoint: refused with no live card (403 not-flagged; envelope not_flagged, reason kept)",
    again.status === 403 && againBody.reason === "not-flagged" && isEnvelope(againBody) && againBody.code === "not_flagged",
    `${again.status} ${JSON.stringify(againBody)}`,
  );
} catch (error) {
  check("probe completed without throwing", false, error.stack || error.message);
} finally {
  client?.destroy();
  try {
    execFileSync("pkill", ["-9", "-f", fixtureRoot]);
  } catch {
    /* nothing left */
  }
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  await harness?.shutdown();
}
finish("probe-leaked-daemon-cleanup");
