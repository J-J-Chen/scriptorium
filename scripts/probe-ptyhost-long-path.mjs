// Regression probe: ptyhost socket path length (Phase 0 increment 0.6).
//
// macOS caps a unix socket path (sun_path) at 104 bytes, NUL included, and
// Node's listen gives EINVAL past it. A state dir deep enough that
// `<stateDir>/ptyhost/<13 chars>.sock` exceeds 103 bytes (a deep clone, a
// probe's /var/folders temp dir) used to fail every terminal create, and the
// daemon spawned its shell BEFORE it listened, so each failure stranded an
// orphan shell. Now config.js ptyhostSockDir names such sockets through
// `/tmp/ptysock-<uid>-<sha256(stateDir) first 12 hex>/ptyhost`, a symlink back
// to the state dir's ptyhost/ (terminal-host.js ensureSockAlias), and
// ptyhost.js refuses an over-long --sock with exit 12 before the pty exists.
//
// Boots its own server (spawnProbeServer, not bootProbeServer: the state dir
// must sit deep inside the probe dir) on a >=120-byte state dir under
// `<tmp>/rv-lp-…/`, and checks:
//   1. both the tmp dir (a reaped tmpDir) and the /tmp alias dir (reapOnExit)
//      are registered;
//   2. the boot names the alias; the alias dir is 0700 and ours; its `ptyhost`
//      link points at the state dir; create + input round-trip; the daemon's
//      --sock is the alias form while --transcript/--pidfile name the state
//      dir; the socket inode lives in the state dir, nothing but the link in /tmp;
//   3. a restart with the alias dir wiped (a /tmp cleanup) heals it, reattaches
//      the SAME daemon (no respawn) and replays its output;
//   4. a create with the alias wiped while the server runs heals it first;
//   5. a corrupt terminals.json: rediscovery re-adopts an alias daemon;
//   6. close kills the alias daemon and removes its socket inode;
//   7. a forced over-long --sock: the daemon exits 12, writes nothing, and no
//      shell is left; a listen error after the spawn kills the shell too (the
//      fixture shell ignores SIGHUP, so the master's own hangup would not);
//   8. a second boot whose socket path is exactly 103 bytes stays direct;
//   9. teardown: `pkill -f <tmp>` alone already ends an alias daemon (its
//      --transcript names the state dir), and with `pkill -f <alias dir>`
//      nothing naming either dir survives; both dirs are removed.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureReplay,
  check,
  connectTerminal,
  finish,
  freePort,
  probeSockBudget,
  reapOnExit,
  renderThrough,
  sleep,
  spawnProbeServer,
  tmpDir,
  waitForProbeServer,
} from "./probe-lib.mjs";
import { processesUnder } from "./probe-sweep.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PTYHOST_BIN = path.join(ROOT_DIR, "ptyhost.js");
const UID = process.getuid();
const bytes = (p) => Buffer.byteLength(p);
const sockName = (id) => `${id.slice(0, 13)}.sock`;

// A short kind: section 8's 103-byte direct socket path must still fit under it.
const tmp = tmpDir("lp", { reap: true });
const stateDir = path.join(tmp, "p".repeat(Math.max(10, 120 - bytes(tmp) - "/state".length)), "state");
const budget = probeSockBudget(stateDir);
const aliasDir = budget.aliasDir;
const aliasSockDir = path.join(aliasDir || "/nonexistent", "ptyhost");
const realPtyhostDir = path.join(stateDir, "ptyhost");

function pgrep(pattern) {
  const res = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
  return String(res.stdout || "").split("\n").filter(Boolean).map(Number).filter((pid) => pid !== process.pid);
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fsSync.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function argvOf(pid) {
  try {
    return String(execFileSync("ps", ["-p", String(pid), "-ww", "-o", "command="], { encoding: "utf8" })).trim();
  } catch {
    return "";
  }
}

function lstatOrNull(p) {
  try {
    return fsSync.lstatSync(p);
  } catch {
    return null;
  }
}

async function waitUntil(predicate, timeoutMs = 6000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await sleep(stepMs);
  }
}

// bootProbeServer's isolation env, replicated (process-hygiene.md "Writing a
// probe"): this probe's state dir is nested, so it spawns the server itself.
function serverEnv(port, dir) {
  return {
    ...process.env,
    REPORT_VIEWER_CURSOR_PLUGIN: "",
    REPORT_VIEWER_WHATSAPP: "",
    REPORT_VIEWER_NOTIF_OS: "0",
    PORT: String(port),
    REPORT_VIEWER_STATE_DIR: dir,
    REPORT_VIEWER_WORKTREES_ROOT: path.join(tmp, "worktrees"),
    SLACK_APP_TOKEN: "",
    SLACK_RELAY_URL: "",
    SLACK_RELAY_TOKEN: "",
    SLACK_API_TOKEN: "",
    SLACK_API_KEY: "",
    LINEAR_API_KEY: "",
    LINEAR_API_TOKEN: "",
    // A shell's warn or error would hide the info-level `[ptyhost] socket dir`
    // line this probe parses (bootProbeServer blanks it the same way).
    SCRIPTORIUM_LOG_LEVEL: "",
  };
}

async function startServer(dir) {
  const port = await freePort();
  const child = spawnProbeServer({ dir: tmp, env: serverEnv(port, dir) });
  const server = { child, port, log: "" };
  child.stdout.on("data", (d) => (server.log += d));
  child.stderr.on("data", (d) => (server.log += d));
  await waitForProbeServer(child, { timeoutMs: 20000 });
  const ok = await waitUntil(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/terminals`)).ok;
    } catch {
      return false;
    }
  }, 20000, 150);
  if (!ok) throw new Error(`probe server on :${port} never answered /api/terminals\n${server.log}`);
  return server;
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null || server.child.signalCode !== null) return;
  const exited = new Promise((resolve) => server.child.once("exit", resolve));
  server.child.kill("SIGTERM");
  const timer = setTimeout(() => server.child.kill("SIGKILL"), 6000);
  await exited;
  clearTimeout(timer);
}

async function createTerminal(server) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 80, rows: 24, workspaceKey: "probe" }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`create terminal failed: ${res.status} ${JSON.stringify(body)}\n${server.log.slice(-2000)}`);
  return body.terminal;
}

async function roundTrip(server, id, word) {
  const viewer = await connectTerminal(server.port, id);
  await viewer.settle(600, 8000);
  viewer.send(`echo ${word.slice(0, 2)}''${word.slice(2)}\r`);
  let ok = true;
  try {
    await viewer.waitFor(new RegExp(word), 8000);
  } catch {
    ok = false;
  }
  viewer.close();
  return ok;
}

const bootLine = (log) => /\[ptyhost\] socket dir (\S+) \((\d+) bytes; (alias|direct)\)/.exec(log);

function aliasDirSound() {
  const stat = lstatOrNull(aliasDir);
  return Boolean(stat) && stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o700 && stat.uid === UID;
}

function aliasLinkSound() {
  const stat = lstatOrNull(aliasSockDir);
  if (!stat?.isSymbolicLink()) return false;
  return fsSync.readlinkSync(aliasSockDir) === realPtyhostDir;
}

let server = null;
try {
  // --- 1. fixture + registration ---------------------------------------------
  check(
    "fixture: the state dir is >= 120 bytes, so its direct socket path is over budget",
    bytes(stateDir) >= 120 && budget.alias && budget.bytes > 103,
    `state dir ${bytes(stateDir)} bytes, direct socket path ${budget.bytes} bytes`,
  );
  reapOnExit(aliasDir);
  await sleep(300);
  check(
    "tmpDir and reapOnExit register both the tmp dir and the alias dir (an orphan guard each)",
    pgrep(`probe-orphan-guard.mjs --rv-probe-dir=${tmp}`).length > 0 &&
      pgrep(`probe-orphan-guard.mjs --rv-probe-dir=${aliasDir}`).length > 0,
    aliasDir,
  );
  fsSync.mkdirSync(stateDir, { recursive: true });

  // --- 2. boot on the alias ---------------------------------------------------
  server = await startServer(stateDir);
  const line = bootLine(server.log);
  check(
    "boot log names the alias socket dir",
    line?.[1] === aliasSockDir && line?.[3] === "alias" && Number(line?.[2]) <= 103,
    line?.[0] || "no [ptyhost] socket dir line",
  );
  check("the alias dir is a real directory, mode 0700, owned by this uid", aliasDirSound());
  check("the alias dir's ptyhost link points at the state dir's ptyhost/", aliasLinkSound());

  const first = await createTerminal(server);
  check("create on a long state dir succeeds (ptyhost)", first?.host === "ptyhost", JSON.stringify(first?.host));
  check("input round-trips through the alias-socket daemon", await roundTrip(server, first.id, "LPONE"));
  const firstRecord = readJson(path.join(realPtyhostDir, `${first.id}.pid.json`));
  const firstSock = path.join(aliasSockDir, sockName(first.id));
  check("pid.json records the alias socket path", firstRecord?.sock === firstSock, String(firstRecord?.sock));
  const firstArgv = argvOf(firstRecord?.pid);
  check(
    "daemon argv: --sock is the alias form, --transcript and --pidfile name the state dir",
    firstArgv.includes(`--sock ${firstSock}`) &&
      firstArgv.includes(`--transcript ${path.join(stateDir, "transcripts")}/`) &&
      firstArgv.includes(`--pidfile ${realPtyhostDir}/`),
    firstArgv.slice(0, 400),
  );
  check(
    "the socket inode lives in the state dir; the alias dir holds only the link",
    lstatOrNull(path.join(realPtyhostDir, sockName(first.id)))?.isSocket() === true &&
      JSON.stringify(fsSync.readdirSync(aliasDir)) === JSON.stringify(["ptyhost"]),
    JSON.stringify(fsSync.readdirSync(aliasDir)),
  );

  // --- 3. restart with the alias wiped: boot heals it, reattaches -------------
  await stopServer(server);
  fsSync.rmSync(aliasDir, { recursive: true, force: true }); // a /tmp cleanup
  check("the daemon outlives its server and the alias dir", processAlive(firstRecord?.pid));
  server = await startServer(stateDir);
  check("restart heals the wiped alias dir (0700) and its link", aliasDirSound() && aliasLinkSound());
  const viewer = await connectTerminal(server.port, first.id);
  const { replay } = await captureReplay(viewer, 10000);
  const rendered = await renderThrough(`\x1bc${replay}`);
  check("reattach replays the daemon's output", rendered.text.includes("LPONE"));
  viewer.close();
  check("reattach input round-trips", await roundTrip(server, first.id, "LPTWO"));
  check(
    "reattach reached the SAME daemon (no respawn)",
    readJson(path.join(realPtyhostDir, `${first.id}.pid.json`))?.pid === firstRecord?.pid && processAlive(firstRecord?.pid),
  );

  // --- 4. alias wiped while the server runs: a create heals it first ----------
  fsSync.rmSync(aliasDir, { recursive: true, force: true });
  const second = await createTerminal(server).catch((error) => ({ error }));
  check("a create after the alias was wiped succeeds", second?.host === "ptyhost", String(second?.error?.message || ""));
  check("that create re-made the alias first", aliasDirSound() && aliasLinkSound());
  if (second?.id) check("its input round-trips", await roundTrip(server, second.id, "LPTHREE"));

  // --- 5. corrupt registry: rediscovery re-adopts alias daemons ---------------
  await stopServer(server);
  fsSync.writeFileSync(path.join(stateDir, "terminals.json"), "{ not json ");
  server = await startServer(stateDir);
  const readopted = await waitUntil(async () => {
    const body = await (await fetch(`http://127.0.0.1:${server.port}/api/terminals`)).json();
    const ids = new Set((body.terminals || []).map((t) => t.id));
    return ids.has(first.id) && (!second?.id || ids.has(second.id));
  }, 8000);
  check("rediscovery re-adopts the alias-socket daemons from their pid records", readopted);
  check("a re-adopted alias daemon still round-trips", await roundTrip(server, first.id, "LPFOUR"));

  // --- 6. close kills the alias daemon and its socket -------------------------
  await fetch(`http://127.0.0.1:${server.port}/api/terminals/${first.id}`, { method: "DELETE" });
  const closed = await waitUntil(() => !processAlive(firstRecord?.pid), 6000);
  check(
    "close ends the alias daemon and removes its socket inode and pid record",
    closed &&
      !lstatOrNull(path.join(realPtyhostDir, sockName(first.id))) &&
      !lstatOrNull(path.join(realPtyhostDir, `${first.id}.pid.json`)) &&
      pgrep(firstSock).length === 0,
  );

  // --- 7. ptyhost.js run directly: an over-long --sock, a listen error --------
  // The fixture shell ignores SIGHUP, so only an explicit kill (or never
  // spawning it) ends it; its argv names this dir, so pgrep finds a survivor.
  const fakeShell = path.join(tmp, "fake-shell.sh");
  fsSync.writeFileSync(fakeShell, "#!/bin/sh\ntrap '' HUP\nwhile :; do sleep 1; done\n", { mode: 0o755 });
  const runDaemon = (sock, label) => {
    const dir = path.join(tmp, `direct-${label}`);
    fsSync.mkdirSync(dir, { recursive: true });
    const files = {
      transcript: path.join(dir, "transcripts", "t.log"),
      pidfile: path.join(dir, "t.pid.json"),
      exitfile: path.join(dir, "t.exit.json"),
    };
    const res = spawnSync(
      process.execPath,
      [
        PTYHOST_BIN, "--id", `forced-${label}`, "--sock", sock,
        "--transcript", files.transcript, "--pidfile", files.pidfile, "--exitfile", files.exitfile,
        "--shell", fakeShell, "--cwd", tmp, "--cols", "80", "--rows", "24",
      ],
      { cwd: ROOT_DIR, encoding: "utf8", timeout: 15000, env: { PATH: process.env.PATH, HOME: os.homedir(), TMPDIR: os.tmpdir() } },
    );
    return { res, files };
  };
  const longSock = path.join(realPtyhostDir, "forcedlongsoc.sock");
  const forced = runDaemon(longSock, "long");
  await sleep(500);
  check(
    `a forced over-long --sock (${bytes(longSock)} bytes) makes the daemon exit 12 with a clear line`,
    forced.res.status === 12 && /over the 103-byte unix socket path limit/.test(forced.res.stderr),
    `status ${forced.res.status}; ${String(forced.res.stderr).trim().slice(0, 200)}`,
  );
  check(
    "...before the pty: no shell left, no pid record, no transcript",
    pgrep(fakeShell).length === 0 && !lstatOrNull(forced.files.pidfile) && !lstatOrNull(forced.files.transcript),
    `shells ${pgrep(fakeShell).join(",") || "none"}`,
  );
  const listenFail = runDaemon(path.join(tmp, "no-such-dir", "x.sock"), "enoent");
  const shellPid = Number(/shell pid (\d+)/.exec(String(listenFail.res.stdout))?.[1]) || 0;
  await sleep(500);
  check(
    "a listen error after the pty spawn exits 1 and kills the shell (no orphan)",
    listenFail.res.status === 1 && shellPid > 0 && !processAlive(shellPid) && pgrep(fakeShell).length === 0,
    `status ${listenFail.res.status}, shell pid ${shellPid || "?"} ${processAlive(shellPid) ? "ALIVE" : "gone"}`,
  );

  // --- 8. a 103-byte socket path stays direct ---------------------------------
  await stopServer(server);
  server = null;
  const directPad = 103 - bytes(path.join(tmp, "x", "ptyhost", `${"x".repeat(13)}.sock`)) + 1;
  if (directPad >= 1) {
    const directState = path.join(tmp, "d".repeat(directPad));
    const directBudget = probeSockBudget(directState);
    check("fixture: the second state dir's socket path is exactly 103 bytes", directBudget.bytes === 103 && !directBudget.alias, String(directBudget.bytes));
    // The alias dir this state dir WOULD get, were it over budget.
    const directAlias = path.join(
      "/tmp",
      `ptysock-${UID}-${createHash("sha256").update(directState).digest("hex").slice(0, 12)}`,
    );
    fsSync.mkdirSync(directState, { recursive: true });
    server = await startServer(directState);
    const directLine = bootLine(server.log);
    check(
      "a 103-byte socket path boots direct",
      directLine?.[1] === path.join(directState, "ptyhost") && directLine?.[2] === "103" && directLine?.[3] === "direct",
      directLine?.[0] || "no [ptyhost] socket dir line",
    );
    const third = await createTerminal(server).catch((error) => ({ error }));
    check("a create on the 103-byte path succeeds", third?.host === "ptyhost", String(third?.error?.message || ""));
    if (third?.id) {
      check("its input round-trips", await roundTrip(server, third.id, "LPFIVE"));
      const record = readJson(path.join(directState, "ptyhost", `${third.id}.pid.json`));
      check(
        "its daemon binds the direct path (exactly 103 bytes)",
        record?.sock === path.join(directState, "ptyhost", sockName(third.id)) && bytes(record?.sock || "") === 103,
        String(record?.sock),
      );
    }
    check("no alias dir is made for a direct state dir", !lstatOrNull(directAlias));
    await stopServer(server);
    server = null;
  } else {
    console.log(`  (skipped the 103-byte direct boot: ${os.tmpdir()} is too long to build one under it)`);
  }

  // --- 9. teardown leaves nothing ---------------------------------------------
  // One live alias daemon (the second terminal) is still running, serverless.
  const survivorPid = second?.id ? readJson(path.join(realPtyhostDir, `${second.id}.pid.json`))?.pid : 0;
  check("fixture: an alias daemon is still running for the teardown check", processAlive(survivorPid));
  spawnSync("pkill", ["-f", tmp]);
  await waitUntil(() => !processAlive(survivorPid), 4000);
  check("`pkill -f <tmp>` alone ends the alias daemon (--transcript names the state dir)", !processAlive(survivorPid));
  spawnSync("pkill", ["-f", aliasDir]);
  await sleep(300);
  const left = processesUnder([tmp, aliasDir]);
  check("after both pkills nothing names the tmp dir or the alias dir", left.length === 0, left.join(","));
  fsSync.rmSync(tmp, { recursive: true, force: true });
  fsSync.rmSync(aliasDir, { recursive: true, force: true });
  check("both dirs are removed", !lstatOrNull(tmp) && !lstatOrNull(aliasDir));
} catch (error) {
  check("probe ran without throwing", false, `${error.stack || error.message}${server ? `\n${server.log.slice(-3000)}` : ""}`);
} finally {
  if (server) await stopServer(server).catch(() => {});
}

finish("ptyhost-long-path");
