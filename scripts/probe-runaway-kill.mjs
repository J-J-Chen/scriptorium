#!/usr/bin/env node
// probe-runaway-kill.mjs — E2E for the watchdog "Kill process" button: the
// server-side POST /api/notifications/kill-process endpoint + the leak-monitor
// killRunaway() authorizer, driven through a real booted server.
//
// It boots a probe server with the leak sweep FORCED ON (fast cadence, notify-
// only: REPORT_VIEWER_LEAK_KILL blank, so the manual path is what's under test
// and the boot also pins server.js's wiring of the default; phase 0 increment
// 0.8 made auto-kill =1 opt-in), spawns a genuine
// orphaned CPU-burning `yes` (tty-less, reparented to launchd), waits for the
// monitor to card it, then kills it through the HTTP endpoint and asserts the
// process dies and the warning clears without a follow-up success card.
// Also pins the authorization wall (an unflagged pid is refused, never signalled)
// and input validation.
//
// SAFETY: the spawned `yes` is a real runaway — the finally block pkills it by a
// unique token AND by pid, and the probe never enables autoKill, so it can never
// signal anything but its own fixture. (Were the default ever to regress to
// on, the monitor would auto-kill this `yes` — ~100% CPU, cwd in the temp dir —
// before carding it, and the card check below fails.)

import { spawn, execSync } from "node:child_process";
import os from "node:os";
import { isEnvelope } from "./fixtures/http-envelope-contract.mjs";
import { bootProbeServer, check, finish, sleep } from "./probe-lib.mjs";

const TOKEN = `rv-runaway-probe-${process.pid}-${Math.floor(process.hrtime()[1] % 1e6)}`;

function pkillToken() {
  try {
    execSync(`pkill -9 -f ${TOKEN}`);
  } catch {
    /* nothing matched */
  }
}

// The orphaned `yes` (parent sh exits, so it reparents to launchd => ppid 1).
function findYesPid() {
  let out = "";
  try {
    out = execSync("ps -Ao pid=,ppid=,command=").toString();
  } catch {
    return null;
  }
  for (const line of out.split("\n")) {
    if (!line.includes(TOKEN)) continue;
    if (line.includes("sh -c") || line.includes("pkill")) continue;
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) return { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] };
  }
  return null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function systemCards(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/notifications?source=system`);
  if (!res.ok) return [];
  return (await res.json()).notifications || [];
}

async function waitFor(fn, { timeoutMs = 12000, everyMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(everyMs);
  }
}

console.log("\nprobe-runaway-kill");

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_LEAK_SWEEP: "1", // force the monitor on for a temp state dir
    REPORT_VIEWER_LEAK_SWEEP_MS: "400", // fast cadence so 3 sweeps ~ 1.2s
    REPORT_VIEWER_LEAK_CPU_PCT: "85", // `yes` pegs a core (~100%); avoid carding idle daemons
    // Unset (blank wins over any shell or .env.local line): the default must be
    // notify-only, so the MANUAL kill is what's under test.
    REPORT_VIEWER_LEAK_KILL: "",
    REPORT_VIEWER_LEAK_MIN_AGE_SEC: "999999", // never card the user's live ptyhost daemons as "leaked"
  },
});
const { port } = harness;

try {
  // Spawn a REAL orphaned runaway in a neutral dir (no workspace attribution).
  // A node intermediate spawns a detached `yes` then exits immediately, so `yes`
  // reparents to launchd (ppid 1) — the tty-less orphan shape the monitor cards.
  // (`sh -c '… &'` doesn't work: the shell outlives the job, so ppid never hits 1.)
  const inter = spawn(
    process.execPath,
    [
      "-e",
      `require("child_process").spawn("yes",[process.env.RV_TOKEN],{detached:true,stdio:"ignore",cwd:process.env.RV_CWD}).unref();`,
    ],
    { stdio: "ignore", env: { ...process.env, RV_TOKEN: TOKEN, RV_CWD: os.tmpdir() } },
  );
  inter.unref();

  const found = await waitFor(() => {
    const y = findYesPid();
    return y && y.ppid === 1 ? y : null;
  });
  check("fixture: orphaned tty-less `yes` is running (ppid 1)", Boolean(found), JSON.stringify(found));
  if (!found) throw new Error("fixture yes never orphaned");
  const pid = found.pid;

  // The monitor should card it after the confirmation streak. The sweep
  // interval is floored at 5s (Math.max(5000, …)), so 3 consecutive confirming
  // sweeps take ~15s regardless of REPORT_VIEWER_LEAK_SWEEP_MS — wait past that.
  const card = await waitFor(
    async () => {
      const cards = await systemCards(port);
      return cards.find((c) => c.id === `system:runaway-${pid}` && c.type === "runaway-process") || null;
    },
    { timeoutMs: 25000 },
  );
  check("monitor: cards the orphaned runaway", Boolean(card), card ? card.title : "no card");
  check("card: raw marks it killable + carries the pid", card?.raw?.killable === true && card?.raw?.pid === pid);

  // Input validation.
  const bad = await fetch(`http://127.0.0.1:${port}/api/notifications/kill-process`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pid: "notanumber" }),
  });
  const badBody = await bad.json().catch(() => ({}));
  check(
    "endpoint: rejects a non-integer pid (400, envelope bad_pid)",
    bad.status === 400 && isEnvelope(badBody) && badBody.code === "bad_pid",
    JSON.stringify(badBody),
  );

  // Authorization wall: a pid with no runaway card is refused and never signalled.
  const unflagged = await fetch(`http://127.0.0.1:${port}/api/notifications/kill-process`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pid: 999999 }),
  });
  const unflaggedBody = await unflagged.json().catch(() => ({}));
  check(
    "endpoint: refuses an unflagged pid (403 not-flagged; envelope not_flagged, reason and error kept)",
    unflagged.status === 403 && unflaggedBody.reason === "not-flagged" && isEnvelope(unflaggedBody)
      && unflaggedBody.code === "not_flagged" && unflaggedBody.error === "not-flagged",
    JSON.stringify(unflaggedBody),
  );

  // Kill the flagged runaway.
  const killRes = await fetch(`http://127.0.0.1:${port}/api/notifications/kill-process`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pid }),
  });
  const killBody = await killRes.json().catch(() => ({}));
  check("endpoint: kills the flagged runaway (200 ok)", killRes.status === 200 && killBody.ok === true && killBody.killed === true, JSON.stringify(killBody));

  const dead = await waitFor(() => (alive(pid) ? null : true), { timeoutMs: 4000 });
  check("kill: the runaway process is actually dead", Boolean(dead));

  // A successful kill resolves the warning and stays silent.
  const resolved = await waitFor(async () => {
    const cards = await systemCards(port);
    const warn = cards.find((c) => c.id === `system:runaway-${pid}`);
    const rec = cards.find((c) => c.id === `system:runaway-killed-${pid}`);
    const warnGone = !warn || warn.state === "resolved-upstream";
    return warnGone && !rec ? { warn } : null;
  });
  check("card: the warning clears without a killed-success record", Boolean(resolved));
} finally {
  pkillToken();
  const leftover = findYesPid();
  if (leftover) {
    try {
      process.kill(leftover.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  await harness.shutdown();
}

finish("probe-runaway-kill");
