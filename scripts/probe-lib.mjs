// Shared harness for scripts/probe-*.mjs — standing regression probes for the
// terminal backend (born out of the 2026-06-09 deep dive that root-caused
// "text drawn in the wrong location" to the detach-on-hide transcript gap).
//
// Each probe boots an ISOLATED server: its own port, a throwaway state dir,
// and a scoped worktrees root. The live :3777 server is never touched.
//
// Every server.js spawn goes through spawnProbeServer() (bootProbeServer uses
// it) and is gated on waitForProbeServer(); see "Probe-server process
// lifecycle" below and the 2026-10-05 / 2026-07-06 incidents it cites. Note
// that registering a dir (any spawn) installs process-wide 'exit'/SIGINT/
// SIGTERM teardown hooks and starts a detached orphan-guard process: a probe
// that adds its own SIGINT/SIGTERM handler owns the exit code from then on.
//
// Env spellings (phase 1 increment 1.1, decision D1): SCRIPTORIUM_<X> is the
// canonical name of every knob, REPORT_VIEWER_<X> its alias, and the server's
// config.js refuses to boot when the two spellings of an isolation key
// disagree. So the harness builds every server env with mergeEnv(), where a
// later layer replaces a key in EITHER spelling: probes keep passing their
// legacy-spelled overrides over the harness's canonical base, and the child
// sees one spelling of each key the harness or a probe sets (a pair the
// launching shell itself exports differently passes through to the server's
// fold, which judges it as it would without the harness).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { SKIP_EXIT, chromePath, firstUnmetNeed } from "./probe-needs.mjs";
import { bootoutProbeLaunchdJobs, isSweepableDir, killProcessesUnder, killProcessesUnderUntilQuiet, removeProbeDir } from "./probe-sweep.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORPHAN_GUARD_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "probe-orphan-guard.mjs");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// PROBE_TIME_SCALE (phase 5 increment 5.3; default 1) multiplies UPPER BOUNDS
// only: waitFor's and waitForProbeServer's timeouts, a harness's boot and
// teardown deadlines, the terminal client's waits and its settle cap,
// notif-probe-lib's waits, and the runner's per-probe timeout. sleep() never scales: a fixed sleep is often an
// ordering step against a fixed server seam (a 600ms demand hold, a negative
// window), and stretching it would change what its check proves. A probe opts
// a sleep in with sleepScaled() once it has checked that the other side of the
// race scales too. Unset or empty is 1; anything but a positive number is 1
// with one warning (the runner refuses it before anything runs).
let warnedTimeScale = false;
export function timeScale(env = process.env) {
  const raw = env.PROBE_TIME_SCALE;
  if (raw === undefined || raw === "") return 1;
  if (/^[0-9]+(\.[0-9]+)?$/.test(raw) && Number(raw) > 0) return Number(raw);
  if (!warnedTimeScale) {
    warnedTimeScale = true;
    console.error(`probe-lib: PROBE_TIME_SCALE='${raw}' is not a positive number; using 1`);
  }
  return 1;
}
// Capped at setTimeout's ceiling: a longer delay would fire at once.
export const scaledMs = (ms) => Math.min(Math.round(ms * timeScale()), 2 ** 31 - 1);
export const sleepScaled = (ms) => sleep(scaledMs(ms));

// A condition wait: polls `predicate` (sync or async) every `intervalMs` until
// it returns something truthy, and resolves with that value; throws after
// `timeoutMs` (scaled) naming `label`. The replacement for a fixed sleep that
// stands in for "until X happened".
export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50, label = "condition" } = {}) {
  const limit = scaledMs(timeoutMs);
  const deadline = Date.now() + limit;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`waitFor ${label} timed out after ${limit}ms`);
    await sleep(intervalMs);
  }
}

// The state dir's API token header (api-token.js writes it at boot, 0600) as
// fetch() headers, {} without it: the harness's own requests pass a server
// that enforces the token (a probe boot runs with auth off; the header is
// harmless there). The same one-line shape api-token.js readTokenHeaderFile
// accepts, read here without importing the server's modules.
export function stateTokenHeaders(stateDir) {
  try {
    const found = /^x-scriptorium-token:[ \t]*([0-9a-f]{64})[ \t]*\r?\n?$/i.exec(fsSync.readFileSync(path.join(stateDir, "api-token.header"), "utf8"));
    return found ? { "x-scriptorium-token": found[1] } : {};
  } catch {
    return {};
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---- Probe-server process lifecycle ---------------------------------------
// The 2026-10-05 signal-spool cascade + orphan hunt, four holes in one place:
//   1. kill9() returned before the child was reaped, so the start() after it
//      raced the dying process for the port.
//   2. start() took the first 200 on its port as its own, even when an older
//      server that never died was answering; and a child killed by a SIGNAL
//      (exitCode stays null, signalCode is set) was polled for the full 15s.
//   3. The pkill -f <stateDir> backstop never matched the SERVER (argv was
//      `node server.js`; the state dir lived only in its env), so a server
//      stop() did not know about survived teardown.
//   4. A probe that died (uncaught throw, Ctrl-C, a timeout's SIGKILL) left
//      its server + ptyhost daemons running: a whatsapp-unread probe server
//      sat for 3d18h, the 2026-07-06 pty-exhaustion leak class.
// spawnProbeServer() is the one spawn path (bootProbeServer and the probes
// that boot server.js themselves): it puts the dir in argv, tracks the child
// for the exit/signal hook below, and reads the child's OWN listen line.
// registerProbeDir() starts ONE orphan guard per dir (probe-orphan-guard.mjs,
// a detached sentinel process, not a preload in the server: a preload guarded
// only while a server was alive, so a probe SIGKILLed between kill9()/stop()
// and the next start(), or while its server was SIGSTOPped, still leaked its
// daemons; 2026-10-05 review). The sentinel outlives every server restart.

// The server's own listen line, in either product name (phase 1 increment 1.14
// renames "Report viewer" to "Scriptorium"), or the [boot] mark.
export const LISTEN_LINE = /^(?:(?:Report viewer|Scriptorium): http:\/\/localhost:\d+|\[boot\] listening\b)/m;
const OUTPUT_TAIL_CHARS = 8000;
const childState = new WeakMap(); // child -> lifecycle record
const liveChildren = new Set(); // tracked children still running
const detachedGroups = new Set(); // killGroupOnExit children still running
const probeDirs = new Map(); // dir -> { owned } swept by the exit hook
const orphanGuards = new Map(); // dir -> its orphan-guard sentinel process
const artifactServers = []; // { port, log } per spawned server, kept only under PROBE_ARTIFACT_DIR
const tmpDirs = new Set(); // tmpDir()s removed by the exit hook (the reaped ones are probeDirs)
const liveBrowsers = new Set(); // launchBrowser() Chrome processes still running

function processAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function describeExit(child) {
  return child.signalCode !== null ? `killed by ${child.signalCode}` : `exit ${child.exitCode}`;
}

// Resolves once `child` has exited, or after `timeoutMs` (never rejects).
function awaitExit(child, timeoutMs) {
  const state = childState.get(child);
  if (!processAlive(child)) return Promise.resolve(true);
  const exited = state ? state.exited : new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// Signal a child and resolve only after its 'exit' (bounded). SIGTERM gets
// `graceMs`, then SIGKILL; a SIGKILL that still has not reaped in `killWaitMs`
// (an unkillable D-state) resolves anyway; the next start() then fails loudly
// on the port instead of hanging.
async function terminateChild(child, { signal = "SIGTERM", graceMs = 4000, killWaitMs = 3000 } = {}) {
  if (!processAlive(child)) return;
  const state = childState.get(child);
  if (state) state.signalled = true;
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
  if (await awaitExit(child, scaledMs(signal === "SIGKILL" ? killWaitMs : graceMs))) return;
  try {
    child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  await awaitExit(child, scaledMs(killWaitMs));
}

// Synchronous last resort (process 'exit' and signal handlers allow nothing
// else): SIGKILL every killGroupOnExit group (a script that would bootstrap
// a label again), boot out every registered dir's launchd jobs (its
// .launchd-labels; before the kills, or launchd would respawn what they end),
// SIGKILL every tracked child, sweep every registered dir (argv + env), boot
// the jobs out once more (a bootstrap that raced the first bootout's wait,
// from a process only the sweep reached), remove the dirs the harness created.
function emergencyTeardown() {
  for (const child of detachedGroups) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  detachedGroups.clear();
  for (const proc of liveBrowsers) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  liveBrowsers.clear();
  if (probeDirs.size) bootoutProbeLaunchdJobs([...probeDirs.keys()]);
  for (const child of liveChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  liveChildren.clear();
  if (probeDirs.size) {
    // The sweep also ends each dir's orphan guard (the dir is in its argv).
    // Until a pass finds nothing, each pass taking a terminal's shell with its
    // host (descendants: `ps -E` hides a /bin/zsh's env), and the removal
    // retries: a dying shell's late write into its ZDOTDIR (under the dir)
    // would leave the dir behind.
    try {
      killProcessesUnderUntilQuiet([...probeDirs.keys()], { signal: "SIGKILL" });
    } catch {
      /* best effort */
    }
    // A no-op for a dir without .launchd-labels (no launchctl call at all).
    bootoutProbeLaunchdJobs([...probeDirs.keys()]);
    for (const [dir, { owned }] of probeDirs) {
      if (!owned) continue;
      try {
        removeProbeDir(dir);
      } catch {
        /* best effort */
      }
    }
    probeDirs.clear();
  }
  for (const dir of [...orphanGuards.keys()]) stopOrphanGuard(dir);
  for (const dir of tmpDirs) {
    try {
      fsSync.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* best effort */
    }
  }
  tmpDirs.clear();
}

// Failure artifacts (phase 5 increment 5.4). With PROBE_ARTIFACT_DIR set (CI
// sets it), a probe that ends non-zero (77, a skip, aside) or by SIGINT or
// SIGTERM leaves $PROBE_ARTIFACT_DIR/<probe>/ for the job to upload: each
// server it spawned as server-<n>-<port>.log (that output's last 200 lines),
// and each ptyhost daemon log (`ptyhost/<id>.log`, `.log.old`: its last MiB)
// under daemons/, named by the dir and its path in it. A harness's shutdown()
// (before it deletes the terminals, which removes their logs), its failed
// boot and reapOnExit's release read a dir's logs first (stashArtifacts, at
// most ARTIFACT_STASH_BYTES held, by name); the dirs still
// registered are read at exit, before the teardown removes them. Synchronous
// (it runs from 'exit'), best effort, once per process. Screenshots are not
// collected: the browser probes write them only under --shots.
const ARTIFACT_DIR = process.env.PROBE_ARTIFACT_DIR || "";
const ARTIFACT_LOG_LINES = 200;
const ARTIFACT_LOG_CHARS = 64 * 1024;
const ARTIFACT_FILE_BYTES = 1024 * 1024;
const ARTIFACT_STASH_BYTES = 32 * 1024 * 1024;
const ARTIFACT_WALK_ENTRIES = 5000;
const stashedArtifacts = new Map(); // name -> data, read from dirs removed before exit
let stashedBytes = 0;
let artifactsWritten = false;

// `code` is the exit status, or the signal name a signal teardown passes.
function writeFailureArtifacts(code) {
  if (!ARTIFACT_DIR || artifactsWritten || code === 0 || code === SKIP_EXIT) return;
  artifactsWritten = true;
  const probe = path.basename(process.argv[1] || "probe").replace(/\.m?js$/, "") || "probe";
  const out = path.join(path.resolve(ARTIFACT_DIR), probe);
  const save = (name, data) => {
    const file = path.join(out, name);
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, data);
  };
  try {
    artifactServers.forEach((server, i) => {
      save(`server-${i + 1}-${server.port}.log`, server.log.split("\n").slice(-ARTIFACT_LOG_LINES - 1).join("\n"));
    });
    for (const [name, data] of stashedArtifacts) save(name, data);
    for (const { name, data } of [...probeDirs.keys()].flatMap(daemonLogsUnder)) save(name, data);
  } catch (error) {
    process.stderr.write(`[probe-lib] failure artifacts for ${probe}: ${error.message}\n`);
  }
}

// Before an orderly teardown removes `dir` mid-run: keep its daemon logs in
// case the probe fails later.
function stashArtifacts(dir) {
  if (!ARTIFACT_DIR || artifactsWritten) return;
  for (const { name, data } of daemonLogsUnder(dir)) {
    const grows = data.length - (stashedArtifacts.get(name)?.length ?? 0);
    if (stashedBytes + grows > ARTIFACT_STASH_BYTES) return;
    stashedBytes += grows;
    stashedArtifacts.set(name, data);
  }
}

// The daemon logs under `dir` as { name: daemons/<dir>__<path>, data }:
// symlinks and node_modules/.git never followed, at most
// ARTIFACT_WALK_ENTRIES entries visited.
function daemonLogsUnder(dir) {
  const found = [];
  const stack = [""];
  let visited = 0;
  while (stack.length && visited < ARTIFACT_WALK_ENTRIES) {
    const rel = stack.pop();
    let entries;
    try {
      entries = fsSync.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > ARTIFACT_WALK_ENTRIES) break;
      const child = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git") stack.push(child);
      } else if (entry.isFile() && path.basename(rel) === "ptyhost" && /\.log(?:\.old)?$/.test(entry.name)) {
        const data = logTail(path.join(dir, child));
        if (data) found.push({ name: path.join("daemons", [path.basename(dir), ...child.split(path.sep)].join("__")), data });
      }
    }
  }
  return found;
}

// A log's last ARTIFACT_FILE_BYTES, or null when it cannot be read.
function logTail(file) {
  try {
    const { size } = fsSync.statSync(file);
    const length = Math.min(size, ARTIFACT_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = fsSync.openSync(file, "r");
    try {
      fsSync.readSync(fd, buffer, 0, length, size - length);
    } finally {
      fsSync.closeSync(fd);
    }
    return buffer;
  } catch {
    return null;
  }
}

let teardownHooksInstalled = false;
function installTeardownHooks() {
  if (teardownHooksInstalled) return;
  teardownHooksInstalled = true;
  // 'exit' covers finish(), a normal end, and an uncaught throw/rejection; it
  // never changes the exit code. SIGHUP is deliberately NOT hooked: a listener
  // would override a `nohup` run's ignored SIGHUP; a hangup that does kill the
  // probe is the orphan guard's case (like SIGKILL). The failure artifacts go
  // first, while the dirs still exist.
  process.on("exit", writeFailureArtifacts);
  process.on("exit", emergencyTeardown);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const onSignal = () => {
      writeFailureArtifacts(signal);
      emergencyTeardown();
      // Keep the signal's own semantics: with no other listener, re-raise it
      // so the probe still dies BY the signal (exit 130/143 to the runner).
      // A probe that installed its own handler owns the exit, as before.
      if (process.listenerCount(signal) === 1) {
        process.removeListener(signal, onSignal);
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, onSignal);
  }
}

// One orphan guard per dir (see probe-orphan-guard.mjs): detached into its own
// session, so a Ctrl-C or a runner's process-group kill aimed at the probe does
// not take the guard down with it; unref'd with stdio ignored, so it never holds
// the probe's event loop open; a minimal env (TMPDIR kept: isSweepableDir reads
// os.tmpdir()), so no probe NODE_OPTIONS or seam leaks into it. Re-spawned if a
// probe's own pkill ended it mid-run. A dir first registered unowned and later
// owned keeps its first guard (rm-on-fire off): no caller does that.
function ensureOrphanGuard(dir, owned) {
  const prior = orphanGuards.get(dir);
  if (prior && processAlive(prior)) return;
  const env = { PATH: process.env.PATH || "/usr/bin:/bin", RV_PROBE_GUARD_PARENT: String(process.pid) };
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  let guard;
  try {
    guard = spawn(process.execPath, [ORPHAN_GUARD_PATH, `--rv-probe-dir=${dir}`, ...(owned ? ["--owned"] : [])], {
      detached: true,
      stdio: "ignore",
      env,
    });
  } catch (error) {
    process.stderr.write(`[probe-lib] orphan guard for ${dir} did not start: ${error.message}\n`);
    return;
  }
  guard.on("error", (error) => {
    process.stderr.write(`[probe-lib] orphan guard for ${dir} did not start: ${error.message}\n`);
  });
  guard.unref();
  orphanGuards.set(dir, guard);
}

function stopOrphanGuard(dir) {
  const guard = orphanGuards.get(dir);
  orphanGuards.delete(dir);
  if (!guard || !processAlive(guard)) return;
  try {
    guard.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

function registerProbeDir(dir, { owned = false } = {}) {
  const prior = probeDirs.get(dir);
  probeDirs.set(dir, { owned: owned || Boolean(prior?.owned) });
  installTeardownHooks();
  ensureOrphanGuard(dir, owned || Boolean(prior?.owned));
  noteInLedger(dir, owned || Boolean(prior?.owned));
}

// scripts/probe-run.mjs hands each probe PROBE_LEDGER, a file of the dirs it
// registered (`<1|0 owned>\t<dir>` lines): after a timeout or a stop the runner
// sweeps them as this teardown would. Best effort: no ledger, no line.
function noteInLedger(dir, owned) {
  const ledger = process.env.PROBE_LEDGER;
  if (!ledger) return;
  try {
    fsSync.appendFileSync(ledger, `${owned ? 1 : 0}\t${dir}\n`);
  } catch {
    /* the runner is gone or the dir was removed */
  }
}

// ---- Probe-server env ----------------------------------------------------
// The two spellings of one knob (config.js's alias layer, mirrored because
// probe-lib must not import config.js: its module body loads .env.local into
// this process). A prefix counts only with a non-empty suffix: a bare
// "SCRIPTORIUM_" is an ordinary name.
const CANONICAL_ENV_PREFIX = "SCRIPTORIUM_";
const LEGACY_ENV_PREFIX = "REPORT_VIEWER_";
function envKeySuffix(key) {
  for (const prefix of [CANONICAL_ENV_PREFIX, LEGACY_ENV_PREFIX]) {
    if (key.startsWith(prefix) && key.length > prefix.length) return key.slice(prefix.length);
  }
  return null;
}

// Layers env objects left to right into a new object. Each key a layer sets
// first removes both spellings (SCRIPTORIUM_X / REPORT_VIEWER_X) from the
// result, then lands as that layer spells it: a later layer wins whatever its
// spelling, so a probe's legacy-spelled override over the harness's canonical
// base reaches the server as one spelling (two disagreeing spellings of an
// isolation key would make the server's fold refuse to boot).
// Inside ONE layer, key order never picks between its two spellings (for
// process.env that order is just whichever the launching shell set first); the
// layer's pair is settled the way config.js's fold settles it: equal values ->
// the canonical spelling alone; different values -> both pass through, so the
// server's fold applies its own rule exactly as it would without the harness
// (the canonical value wins with a warning, or a differing isolation key
// refuses to boot: fail closed, and the list of those keys stays in config.js
// alone). A later layer that sets the key replaces such a pair like any other.
// A value of `undefined` removes both spellings (child_process already omits an
// undefined value: it is "unset"). A null/undefined layer is skipped; a key with
// neither prefix is an ordinary last-wins key. Never mutates its inputs.
export function mergeEnv(...layers) {
  const out = {};
  for (const layer of layers) {
    if (layer == null) continue;
    // suffix -> this layer's { canonical, legacy } values (a key it names with
    // an undefined value counts as named: it unsets).
    const pairs = new Map();
    for (const [key, value] of Object.entries(layer)) {
      const suffix = envKeySuffix(key);
      if (suffix === null) {
        delete out[key];
        if (value !== undefined) out[key] = value;
        continue;
      }
      if (!pairs.has(suffix)) pairs.set(suffix, {});
      pairs.get(suffix)[key === CANONICAL_ENV_PREFIX + suffix ? "canonical" : "legacy"] = value;
    }
    for (const [suffix, { canonical, legacy }] of pairs) {
      delete out[CANONICAL_ENV_PREFIX + suffix];
      delete out[LEGACY_ENV_PREFIX + suffix];
      if (canonical !== undefined) out[CANONICAL_ENV_PREFIX + suffix] = canonical;
      if (legacy !== undefined && (canonical === undefined || String(legacy) !== String(canonical))) {
        out[LEGACY_ENV_PREFIX + suffix] = legacy;
      }
    }
  }
  return out;
}

// Pins every probe server gets, filled by spawnProbeServer only when the env
// sets neither spelling (so the inline spawners and probe-fe-smoke get them
// without per-probe edits). Each is read since the increment named:
// the instance mode (1.3), the lock wait (1.4: a held instance lock refuses at
// once instead of waiting), the default project dir and the GitHub login suffix
// strip (1.6) and the day start (1.7). The last three shield every probe from
// the owner's preference lines (every probe server reads .env.local): the home
// dir as the default dir and no extra file root (a probe that needs a project
// dir passes its own), no login suffix (the shipped default; a probe that
// asserts a stripped name passes its own), and the 4am day start the probes'
// date expectations assume.
const PROBE_SPAWN_PINS = Object.freeze({
  MODE: "probe",
  DAY_START_HOUR: "4",
  DEFAULT_PROJECT_DIR: "",
  GITHUB_LOGIN_SUFFIX: "",
  LOCK_WAIT_MS: "0",
});

// The generated shims dir a probe server renders at boot (config.js
// VIEWER_BIN_DIR), under the probe's own temp dir. Unset, a server renders
// <checkout>/.viewer-bin, which every probe server of one checkout shares: the
// shims bake in the server's resolved agent binaries (viewer-bin.js
// viewerPaths), so with probes running at once (PROBE_JOBS) one server's boot
// rewrote the shims under another's shells (2026-10-30: probe-terminal-env's
// `agent` ran the REAL Cursor CLI a sibling server had resolved, not its
// fixture). It is also the live server's dir in the root checkout.
export function probeBinDir(dir) {
  return path.join(dir, "viewer-bin");
}

// The shims dir a server spawned into `dir` with `env` renders, as config.js
// reads it (canonical spelling first): the pin when neither spelling is set,
// <checkout>/.viewer-bin for a blank override.
function bootBinDir(env, dir) {
  const value = env.SCRIPTORIUM_BIN_DIR_OVERRIDE ?? env.REPORT_VIEWER_BIN_DIR_OVERRIDE;
  if (value == null) return probeBinDir(dir);
  return value || path.join(ROOT_DIR, ".viewer-bin");
}

// `dir` is the spawn's probe dir: BIN_DIR_OVERRIDE is pinned under it.
function withProbePins(env, dir) {
  const out = { ...env };
  // A coverage run (scripts/coverage.sh, 5.6): the server writes V8 coverage
  // too, whatever env the probe built.
  if (process.env.NODE_V8_COVERAGE && out.NODE_V8_COVERAGE == null) out.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  const pins = { ...PROBE_SPAWN_PINS, BIN_DIR_OVERRIDE: probeBinDir(dir) };
  for (const [suffix, value] of Object.entries(pins)) {
    if (out[CANONICAL_ENV_PREFIX + suffix] == null && out[LEGACY_ENV_PREFIX + suffix] == null) {
      out[CANONICAL_ENV_PREFIX + suffix] = value;
    }
  }
  return out;
}

// ---- Seeded credentials ---------------------------------------------------
// A probe server's credentials come from its SecretStore (config/secrets.js):
// the launched env first, then STATE_DIR/secrets.json. Since phase 2 increment
// 2.6b a Connect writes that file and answers 409 when the launched env holds a
// different value, so a probe that Connects over an existing credential seeds
// that credential here instead of in the env: `secrets` is { "<store key>":
// value }, a value being a string or { value, email, scope } (only
// google.refreshToken takes those fields). It replaces the whole file, and only
// when a call passes it: a plain restart keeps what a Connect wrote. The keys
// mirror the store's (probe-lib must not import config.js: its module body
// loads .env.local into this process), since the store ignores an unknown key
// and a typo would seed nothing.
export const PROBE_SECRET_KEYS = Object.freeze([
  "slack.appToken", "slack.relayToken", "slack.relayUrl", "slack.userToken", "linear.apiKey",
  "google.clientId", "google.clientSecret", "anthropic.adminKey", "anthropic.costWorkspaceId", "google.refreshToken",
]);
const PROBE_SECRET_FIELDS = Object.freeze({ "google.refreshToken": ["email", "scope"] });
const PROBE_SECRET_SET_AT = "2026-01-01T00:00:00.000Z";

// `p` with its deepest existing ancestor resolved through symlinks (a state
// dir may not exist yet; a link inside the probe dir must not lead out of it).
function realFormOf(p) {
  const tail = [];
  let head = path.resolve(p);
  for (;;) {
    try {
      return path.join(fsSync.realpathSync(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(p);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

function insideDir(root, p) {
  return [[path.resolve(root), path.resolve(p)], [realFormOf(root), realFormOf(p)]].every(([r, c]) => {
    const rel = path.relative(r, c);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  });
}

// Check `secrets` and return the write of <stateDir>/secrets.json ({version:
// 1, secrets: {key: {value, ...fields, setAt, source: "probe"}}}, 0600; tmp +
// rename, so the mode holds over an existing file). Refuses a state dir
// outside `root` (the probe's own temp dir), or one a live probe server is
// using: its next Connect would race this write. Every check runs before
// either seed writes (spawnProbeServer), so a refused seed writes nothing.
function prepareProbeSecrets({ root, stateDir, secrets }) {
  if (secrets === null || typeof secrets !== "object" || Array.isArray(secrets)) {
    throw new TypeError("probe-lib: `secrets` is an object of store key -> value");
  }
  if (typeof stateDir !== "string" || !stateDir || !isSweepableDir(root) || !insideDir(root, stateDir)) {
    throw new Error(`probe-lib: refusing to seed secrets.json in ${stateDir || "the default state dir"}: not inside the probe's temp dir ${root}`);
  }
  const busy = [...liveChildren].some((c) => childState.get(c)?.stateDir === path.resolve(stateDir) && processAlive(c));
  if (busy) throw new Error(`probe-lib: refusing to seed secrets.json in ${stateDir}: a probe server there is still running`);
  const entries = {};
  for (const [key, given] of Object.entries(secrets)) {
    if (!PROBE_SECRET_KEYS.includes(key)) throw new Error(`probe-lib: unknown secret key ${key}`);
    const { value, ...fields } = typeof given === "string" ? { value: given } : { ...given };
    if (typeof value !== "string" || !value.trim()) throw new TypeError(`probe-lib: the seeded ${key} needs a non-blank string value`);
    for (const [name, field] of Object.entries(fields)) {
      if (!(PROBE_SECRET_FIELDS[key] || []).includes(name) || typeof field !== "string") {
        throw new TypeError(`probe-lib: the seeded ${key} takes no field ${name}`);
      }
    }
    entries[key] = { value, ...fields, setAt: PROBE_SECRET_SET_AT, source: "probe" };
  }
  return () => writeSeedFile(path.join(stateDir, "secrets.json"), { version: 1, secrets: entries });
}

// `json` as `file`, 0600, through a tmp file: renamed over an existing file
// (the mode holds), or, with `keep`, linked in only while none exists (a file
// already there, or one that appears meanwhile, is left as it is).
function writeSeedFile(file, json, { keep = false } = {}) {
  fsSync.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.seed`;
  fsSync.rmSync(tmp, { force: true });
  try {
    fsSync.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (!keep) {
      fsSync.renameSync(tmp, file);
    } else {
      try {
        fsSync.linkSync(tmp, file);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  } finally {
    fsSync.rmSync(tmp, { force: true });
  }
  return file;
}

// ---- Seeded settings ------------------------------------------------------
// Since phase 2 increment 2.9a a server's first boot creates
// STATE_DIR/settings.json (config/settings.js): adopt-current when
// workspaces.json exists, else first-run, whose onboarding is still owed. A
// probe server instead boots on PROBE_DEFAULT_SETTINGS, so it looks like an
// existing install with the four credential-backed integrations on (2.9b
// gates each of them on its key: off, it reads and starts nothing) and onboarding done
// (2.10's checklist stays shut in the FE probes), but on a new install's
// budgets (budgets.preset default, phase 5 increment 5.13: a settings.json
// without one reads as an install from before 5.13, the legacy preset). `settings`:
//   - absent: the default, linked in only when the state dir has no
//     settings.json yet (a restart keeps what the server or a PATCH wrote; a
//     probe that deletes the file to test a creation passes null), and only
//     into a state dir inside the probe's dir that no live probe server is
//     using (otherwise skipped: nothing is written);
//   - null: no seed (the server creates its own on boot);
//   - an object: exactly that, replacing any file (0600, tmp + rename), with
//     the secrets seed's wall: it throws for a state dir outside the probe's
//     dir or one a live server is using, before anything is written.
export const PROBE_DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  integrations: Object.freeze({
    slack: Object.freeze({ enabled: true }),
    linear: Object.freeze({ enabled: true }),
    gmail: Object.freeze({ enabled: true }),
    gcal: Object.freeze({ enabled: true }),
  }),
  onboarding: Object.freeze({ completedAt: "2026-01-01T00:00:00.000Z" }),
  migratedFrom: "probe-lib",
  budgets: Object.freeze({ preset: "default", rule: "probe-lib" }),
});

// Check `settings` (see "Seeded settings") and return its write, or null when
// nothing is to be written.
function prepareProbeSettings({ root, stateDir, settings }) {
  if (settings === null) return null;
  const busy = () => [...liveChildren].some((c) => childState.get(c)?.stateDir === path.resolve(stateDir) && processAlive(c));
  const walled = typeof stateDir !== "string" || !stateDir || !isSweepableDir(root) || !insideDir(root, stateDir);
  if (settings === undefined) {
    if (walled || busy()) return null;
    return () => writeSeedFile(path.join(stateDir, "settings.json"), PROBE_DEFAULT_SETTINGS, { keep: true });
  }
  if (typeof settings !== "object" || Array.isArray(settings)) {
    throw new TypeError("probe-lib: `settings` is a settings.json object (or null for no seed)");
  }
  if (walled) {
    throw new Error(`probe-lib: refusing to seed settings.json in ${stateDir || "the default state dir"}: not inside the probe's temp dir ${root}`);
  }
  if (busy()) throw new Error(`probe-lib: refusing to seed settings.json in ${stateDir}: a probe server there is still running`);
  const json = JSON.parse(JSON.stringify(settings));
  return () => writeSeedFile(path.join(stateDir, "settings.json"), json);
}

// The state dir a spawn env names (canonical spelling first, as config.js's
// fold reads it), or null (the server would use its default).
function envStateDir(env) {
  const dir = env.SCRIPTORIUM_STATE_DIR || env.REPORT_VIEWER_STATE_DIR;
  return dir ? path.resolve(dir) : null;
}

// Spawn server.js for a probe. `dir` is the probe's unique temp dir (its state
// dir, or the base dir that contains it) and must be a direct child of
// os.tmpdir(). The child:
//   - carries `--rv-probe-dir=<dir>` in argv (server.js ignores extra argv;
//     only argv[2] === "--import-check" means anything), so `pkill -f <dir>`
//     and the CLAUDE.md teardown rule finally match the server itself;
//   - is tracked: if this process exits or takes SIGINT/SIGTERM before
//     tearing it down, the hook SIGKILLs it and sweeps `dir`;
//   - is covered by `dir`'s orphan guard (started here, before the spawn, if
//     it is not running yet), which sweeps `dir` if THIS process dies without
//     running any hook (SIGKILL), whether or not a server is up at that moment;
//   - is readable by waitForProbeServer(), which trusts only its own listen line;
//   - gets PROBE_SPAWN_PINS for each pin `env` sets in neither spelling, and
//     SCRIPTORIUM_BIN_DIR_OVERRIDE = probeBinDir(dir) likewise (its shims under
//     `dir`, never the checkout's shared .viewer-bin; an override `env` sets in
//     either spelling wins), and this process's NODE_V8_COVERAGE when `env`
//     lacks it (a coverage run, 5.6);
//   - has the /tmp socket alias dir its state dir needs past the 103-byte
//     budget (probeSockBudget; a run id in the dir's name can push it there)
//     registered and removed with `dir`, as bootProbeServer does.
// To cover a headless Chrome too, launch it with launchBrowser({ dir }): its
// profile is then under the dir, so the same sweeps end it.
// `keep: true` (a --keep debugging run that must outlive the probe) skips the
// tracking and the guard; the argv marker stays so `pkill -f <dir>` ends it.
// `secrets` (see "Seeded credentials") and `settings` (see "Seeded
// settings": the default seed unless null) are written to the state dir `env`
// names first, which must lie inside `dir`: `env` defaults to this process's,
// whose state dir may be the live one.
export function spawnProbeServer({ dir, env = process.env, cwd = ROOT_DIR, keep = false, stdio, secrets, settings } = {}) {
  if (!isSweepableDir(dir)) {
    throw new Error(`spawnProbeServer: ${dir} must be a unique temp dir directly under ${os.tmpdir()}`);
  }
  const stateDir = envStateDir(env);
  const writeSecrets = secrets !== undefined ? prepareProbeSecrets({ root: dir, stateDir, secrets }) : null;
  const writeSettings = prepareProbeSettings({ root: dir, stateDir, settings });
  writeSecrets?.();
  writeSettings?.();
  // Guard first: a probe killed right after this spawn is already covered.
  if (!keep) {
    registerProbeDir(dir);
    const aliasDir = stateDir ? probeSockBudget(stateDir).aliasDir : null;
    if (aliasDir) registerProbeDir(aliasDir, { owned: true });
  }
  const child = spawn(process.execPath, ["server.js", `--rv-probe-dir=${dir}`], {
    cwd,
    env: withProbePins(env, dir),
    stdio: stdio || ["ignore", "pipe", "pipe"],
  });
  const state = {
    dir,
    stateDir, // a seed refuses a state dir this child still uses
    port: env.PORT || "?",
    listening: false,
    signalled: false,
    stdout: "", // the listen line arrives here (console.log)
    output: "", // stdout + stderr tail, for error messages
    exited: null,
    notify: new Set(),
  };
  state.exited = new Promise((resolve) => {
    child.once("exit", () => {
      liveChildren.delete(child);
      for (const fn of state.notify) fn();
      resolve();
    });
  });
  const artifact = ARTIFACT_DIR ? { port: state.port, log: "" } : null;
  if (artifact) artifactServers.push(artifact);
  const onOutput = (data) => {
    state.output = (state.output + data).slice(-OUTPUT_TAIL_CHARS);
    if (artifact) artifact.log = (artifact.log + data).slice(-ARTIFACT_LOG_CHARS);
  };
  // stdout alone for the listen line, so a stderr chunk landing mid-line can
  // never split it.
  child.stdout?.on("data", (data) => {
    onOutput(data);
    if (state.listening) return;
    state.stdout = (state.stdout + data).slice(-OUTPUT_TAIL_CHARS);
    if (LISTEN_LINE.test(state.stdout)) {
      state.listening = true;
      for (const fn of state.notify) fn();
    }
  });
  child.stderr?.on("data", onOutput);
  childState.set(child, state);
  if (!keep) liveChildren.add(child);
  return child;
}

async function answersHttp(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, { signal: AbortSignal.timeout(1000) });
    return res.status > 0;
  } catch {
    return false;
  }
}

// The cause clause a dead child's head line carries (waitForProbeServer), read
// from its output tail: EADDRINUSE (a different process holds the port; plus
// `siblingPids`, servers from this probe still running on the same dir), and a
// refused instance lock (phase 1 increment 1.4's `[instance-lock] refused …
// held by pid <N>`: another server owns the state dir). "" when the output
// names neither. Exported for probe-harness-lifecycle.
export function probeDeathCause(output, { port = "?", siblingPids = [] } = {}) {
  let cause = "";
  if (/EADDRINUSE/.test(output)) {
    cause +=
      ` — port :${port} is already in use (EADDRINUSE): a different process holds it` +
      (siblingPids.length ? ` (still running from this probe: pid ${siblingPids.join(", ")})` : "");
  }
  const lock = /\[instance-lock\] refused\b[^\n]*?\bheld by pid (\d+)/.exec(output);
  if (lock) cause += ` — the state dir's instance lock is held by pid ${lock[1]}`;
  return cause;
}

// Resolve once `child` (from spawnProbeServer) has printed its OWN listen line:
// server.js logs it from the listen callback, so the port is bound by this
// very process, not by an older server that never died and is still answering.
// Fails fast when the child exits first (a signal death included), and names
// the cause in the head line (probeDeathCause: EADDRINUSE plus any
// still-running sibling under the same dir, or a held instance lock).
export async function waitForProbeServer(child, { timeoutMs: unscaledMs = 15000 } = {}) {
  const timeoutMs = scaledMs(unscaledMs);
  const state = childState.get(child);
  if (!state) throw new TypeError("waitForProbeServer: child was not spawned by spawnProbeServer");
  if (!state.listening && processAlive(child)) {
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        state.notify.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      state.notify.add(done);
    });
  }
  if (state.listening) return;
  const port = state.port;
  const tail = state.output.slice(-2000);
  if (!processAlive(child)) {
    const siblingPids = [...liveChildren]
      .filter((c) => c !== child && childState.get(c)?.dir === state.dir)
      .map((c) => c.pid);
    const cause = probeDeathCause(state.output, { port, siblingPids });
    throw new Error(`probe server pid ${child.pid} died (${describeExit(child)}) before listening on :${port}${cause}\n${tail}`);
  }
  const foreign = (await answersHttp(port)) ? ` — and something else is answering HTTP on :${port}` : "";
  throw new Error(`probe server pid ${child.pid} did not report listening on :${port} within ${timeoutMs}ms${foreign}\n${tail}`);
}

// For a probe that spawns its own detached terminal hosts outside a harness
// (fixture daemons under a temp root): registers `dir` like a harness state
// dir, so the exit/SIGINT/SIGTERM hook and the dir's orphan guard (a SIGKILL,
// a SIGHUP or any other death the hook cannot catch) boot out the launchd jobs
// its .launchd-labels names, sweep everything naming it (argv + env) and
// remove it. `dir` must be a direct child of os.tmpdir().
// Returns an unregister function (the caller cleaned up itself).
export function reapOnExit(dir) {
  if (!isSweepableDir(dir)) {
    throw new Error(`reapOnExit: ${dir} must be a unique temp dir directly under ${os.tmpdir()}`);
  }
  registerProbeDir(dir, { owned: true });
  return () => {
    stashArtifacts(dir);
    probeDirs.delete(dir);
    stopOrphanGuard(dir);
  };
}

// ---- Temp dirs, the run id and Chrome (phase 5 increment 5.2) ---------------
// The run id scripts/probe-run.mjs hands each probe it starts (PROBE_RUN_ID);
// a probe run directly gets pid<pid>. Every tmpDir() and bootProbeServer() dir
// carries it (`rv-<kind>-<id>-XXXXXX`), so the runner can tell which entries in
// os.tmpdir() a run leaked.
export const PROBE_RUN_ID = /^[A-Za-z0-9]{1,24}$/.test(process.env.PROBE_RUN_ID || "") ? process.env.PROBE_RUN_ID : `pid${process.pid}`;

// mkdtemp `<os.tmpdir()>/rv-<kind>-<PROBE_RUN_ID>-XXXXXX`.
function mkRunDir(kind) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(kind)) throw new Error(`tmpDir: kind ${JSON.stringify(kind)} must be lowercase letters, digits and dashes`);
  return fsSync.mkdtempSync(path.join(os.tmpdir(), `rv-${kind}-${PROBE_RUN_ID}-`));
}

// A probe's temp dir, removed when the probe exits (its exit and signal hooks).
// `reap: true` when a process may live there (a server, a daemon, a Chrome, a
// fixture child): reapOnExit then also sweeps whatever names it and arms the
// dir's orphan guard. `keep: true` (a --keep debugging run) leaves it.
export function tmpDir(kind, { reap = false, keep = false } = {}) {
  const dir = mkRunDir(kind);
  if (keep) return dir;
  if (reap) {
    reapOnExit(dir);
  } else {
    tmpDirs.add(dir);
    installTeardownHooks();
  }
  return dir;
}

// The Chrome to launch (probe-needs chromePath: CHROME_PATH, then the known
// installs), or null. Only with PROBE_INSTALL_CHROME=1 does it download one
// (`npx @puppeteer/browsers install chrome@stable`) into `<dir>/chrome-install`.
export function resolveChrome({ dir } = {}) {
  const found = chromePath();
  if (found || process.env.PROBE_INSTALL_CHROME !== "1" || !dir) return found;
  const res = spawnSync("npx", ["--yes", "@puppeteer/browsers", "install", "chrome@stable", "--path", path.join(dir, "chrome-install")], {
    encoding: "utf8",
    timeout: 10 * 60 * 1000,
  });
  // Its last line is `chrome@<version> <path to the binary>`.
  const line = (res.stdout || "").trim().split("\n").pop() || "";
  const binary = line.slice(line.indexOf(" ") + 1).trim();
  return res.status === 0 && path.isAbsolute(binary) && fsSync.existsSync(binary) ? binary : null;
}

// Is `dir` a registered probe dir or inside one, in either spelling (as given,
// realpath: /var vs /private/var)?
function insideProbeDir(dir) {
  const forms = (p) => {
    try {
      return [p, fsSync.realpathSync(p)];
    } catch {
      return [p];
    }
  };
  const roots = [...probeDirs.keys()].flatMap(forms);
  return forms(dir).some((form) => roots.some((root) => form === root || form.startsWith(`${root}${path.sep}`)));
}
let browserLaunches = 0;

// A headless Chrome whose profile lies under a probe dir, so its argv names
// the dir and the sweeps and the orphan guard end it with the probe (the
// CLAUDE.md hard rule). `dir` must be a reaped dir or inside one (a harness's
// baseDir or stateDir, a reapOnExit or tmpDir(…, {reap: true}) dir); without
// one it makes tmpDir("chrome", {reap: true}). The profile is
// `<dir>/chrome-profile` (`chrome-profile-<n>` for a later launch in the same
// probe). No Chrome: SKIP (exit 77). The exit and signal hooks SIGKILL a
// Chrome still running, so puppeteer's own signal handlers are off by default
// (its SIGTERM handler closed Chrome and left the probe running). Other options
// go to puppeteer.launch as given (headless defaults to true).
export async function launchBrowser({ dir, ...puppeteerOpts } = {}) {
  const home = dir ? path.resolve(dir) : tmpDir("chrome", { reap: true });
  if (!insideProbeDir(home)) {
    throw new Error(`launchBrowser: ${home} is not a reaped probe dir or inside one (reapOnExit, tmpDir(…, {reap: true}), a harness's dir)`);
  }
  const executablePath = resolveChrome({ dir: home });
  if (!executablePath) {
    console.log("SKIP: needs chrome (set CHROME_PATH, or PROBE_INSTALL_CHROME=1 to download one)");
    process.exit(SKIP_EXIT);
  }
  const { default: puppeteer } = await import("puppeteer-core");
  browserLaunches += 1;
  const userDataDir = path.join(home, browserLaunches === 1 ? "chrome-profile" : `chrome-profile-${browserLaunches}`);
  installTeardownHooks();
  const browser = await puppeteer.launch({
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ...puppeteerOpts,
    executablePath,
    userDataDir,
  });
  const proc = browser.process();
  if (proc) {
    liveBrowsers.add(proc);
    proc.once("exit", () => liveBrowsers.delete(proc));
  }
  return browser;
}

// A child spawned `detached: true` (its own process group) that may load a
// launchd job, e.g. scripts/service.sh mid-`reload`: on exit/SIGINT/SIGTERM the
// hook SIGKILLs its whole group FIRST, before any bootout. Detached, it never
// gets the probe's Ctrl-C; left running, it would see the teardown's bootout
// finish and bootstrap the label again after it. Dropped once its stdio closes.
// (A SIGKILLed probe is the orphan guard's case: its sweep reaches the group
// only through argv/env naming the dir, then boots the jobs out again.)
export function killGroupOnExit(child) {
  installTeardownHooks();
  detachedGroups.add(child);
  child.once("close", () => detachedGroups.delete(child));
}

// The ptyhost socket budget of a probe state dir: config.js ptyhostSockDir's
// rule, mirrored because probe-lib must not import config.js (its module body
// loads .env.local into this process). probe-config-env pins the two equal.
// `bytes` is the direct socket path's length; past 103 the server names its
// daemons' sockets through `aliasDir` (`/tmp/ptysock-<uid>-<hash>`, outside
// the probe dir), which teardown must sweep and remove too.
export function probeSockBudget(stateDir, { uid = process.getuid() } = {}) {
  const ptyhostDir = path.join(stateDir, "ptyhost");
  const bytes = Buffer.byteLength(path.join(ptyhostDir, `${"x".repeat(13)}.sock`));
  if (bytes <= 103) return { bytes, alias: false, aliasDir: null, sockDir: ptyhostDir };
  const hash = createHash("sha256").update(String(stateDir)).digest("hex").slice(0, 12);
  const aliasDir = path.join("/tmp", `ptysock-${uid}-${hash}`);
  return { bytes, alias: true, aliasDir, sockDir: path.join(aliasDir, "ptyhost") };
}

// `spacedStateDir` (or PROBE_SPACED_STATE=1 in the environment; from phase 1
// increment 1.4 on, a new install's state dir is under "Application Support")
// boots the server on `<rv-probe-x>/App Support/scriptorium`: a state dir with
// a space in it, nested two levels down. The harness then has two dirs:
// `stateDir`, what the server uses (files a probe reads live there), and
// `baseDir`, the rv-probe-x dir that is registered, named in the server's
// --rv-probe-dir, guarded, pkilled, swept and removed. Unspaced, they are the
// same dir.
// `secrets` seeds the first boot's secrets.json (see "Seeded credentials");
// start(env, { secrets }) and restart(env, { secrets }) seed a later one.
// Without it no secrets.json is written: a probe boot imports nothing.
// `settings` (see "Seeded settings") likewise for settings.json, except that
// without it every start() links in PROBE_DEFAULT_SETTINGS while the state dir
// has no settings.json; null boots with none (the server creates one).
// `cwd` boots another checkout's server.js (a probe's own copy under its temp
// dir; its REPO_ROOT is that copy); the default is this checkout.
export async function bootProbeServer({
  graceMs = 500,
  env: extraEnv = {},
  spacedStateDir = process.env.PROBE_SPACED_STATE === "1",
  secrets,
  settings,
  cwd,
} = {}) {
  const baseDir = mkRunDir("probe");
  const stateDir = spacedStateDir ? path.join(baseDir, "App Support", "scriptorium") : baseDir;
  if (stateDir !== baseDir) fsSync.mkdirSync(stateDir, { recursive: true });
  // A long TMPDIR (or the spaced, nested state dir) pushes the socket path past
  // the budget: the server then binds through a /tmp alias dir. Say so (a slow
  // or odd probe run is then diagnosable) and reap that dir with the state dir.
  const sockBudget = probeSockBudget(stateDir);
  const sockAliasDir = sockBudget.aliasDir;
  if (sockAliasDir) {
    process.stderr.write(`[probe-lib] socket path ${sockBudget.bytes} bytes (alias)\n`);
    registerProbeDir(sockAliasDir, { owned: true });
  }
  const port = await freePort();
  // Four layers through mergeEnv (a later one replaces a key in either
  // spelling, so the server sees one spelling of each):
  //   inherited: this process's env minus both spellings of the keys that
  //     place an instance (a stray shell export must not survive even as the
  //     other spelling). A pair the shell exports with two different values
  //     and no later layer replaces reaches the server as the pair: its fold
  //     refuses a differing isolation key (LEAK_SWEEP, DEV_ALLOW_UPSTREAM, ...)
  //     exactly as it would without the harness, never settled by env order.
  //     Also minus the two Connect env-file names 2.6b removed (Connect writes
  //     STATE_DIR/secrets.json): a stale shell export would only add a
  //     removed-name diagnostic to every probe boot;
  //   defaults: blanks a probe may override with its own extraEnv (that is
  //     the opt-in path);
  //   extraEnv: the probe's knobs, in either spelling (e.g. a small
  //     REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES);
  //   forced: the isolation wall, which always wins.
  const inherited = mergeEnv(process.env, {
    SCRIPTORIUM_STATE_DIR: undefined,
    SCRIPTORIUM_SLACK_ENV_FILE: undefined,
    SCRIPTORIUM_ENV_LOCAL_FILE: undefined,
    SCRIPTORIUM_WORKTREES_ROOT: undefined,
    SCRIPTORIUM_MODE: undefined,
  });
  const defaults = {
    // Live shells export this to the launchd plugin dir. Neutralize before
    // extraEnv so a probe can point at its own isolated plugin without
    // inheriting the live path (and without this empty value wiping that
    // harness override).
    SCRIPTORIUM_CURSOR_PLUGIN: "",
    // The WhatsApp chip reads the user's REAL WhatsApp store unless pointed at a
    // fixture; a stray shell export must not opt a probe server in. A probe opts
    // in explicitly (with REPORT_VIEWER_WHATSAPP_DB at its fixture) via extraEnv.
    SCRIPTORIUM_WHATSAPP: "",
    // The owner flags (the Requests console, bypass-mode Reviews agents, a
    // bypass-mode resume of an unknown agent): plist or shell only, never
    // .env.local, so only a shell that still exports one could reach a probe.
    // Blanked as defense in depth (phase 0 increment 0.8); a probe that needs
    // one passes it in extraEnv, in either spelling.
    SCRIPTORIUM_REQUESTS: "",
    SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "",
    SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: "",
    // The server's log level (phase 4 increment 4.9): a shell's warn or error
    // would hide the info lines probes parse. Blank reads as info (and blocks
    // settings.json); a probe of the level passes its own in extraEnv.
    SCRIPTORIUM_LOG_LEVEL: "",
    // The agent turn-state mode (4.26): a shell export of hooks or legacy must
    // not reach a probe server, which runs the default (shadow) unless it pins
    // one in extraEnv. The blank also outranks a seeded settings value.
    SCRIPTORIUM_AGENT_STATE: "",
    // The live Codex usage read has no isolated requirement (the usage
    // plugin's codexLive feature): a shell or .env.local =1 would turn the
    // plugin on and run the real `codex app-server` account read from every
    // probe. probe-codex-usage opts in with its fake codex.
    SCRIPTORIUM_CODEX_LIVE_USAGE: "",
    // The owner's Codex preferences (config.js codexDefaults, phase 0
    // increment 0.7c): a probe server renders the stock Codex args unless it
    // passes these in extraEnv, in either spelling (probe-codex-stop does).
    SCRIPTORIUM_CODEX_EFFORT: "",
    SCRIPTORIUM_CODEX_LEGACY_OVERRIDES: "",
    SCRIPTORIUM_CODEX_MODEL: "",
    // The app CSP's escape hatch (phase 0 increment 0.15): an owner's
    // report-only line must not reach a probe server, so probes test the
    // enforcing policy; probe-trust-wall passes report-only in extraEnv.
    SCRIPTORIUM_CSP: "",
    // spawnProbeServer's PROBE_SPAWN_PINS says why: a held instance lock
    // refuses at once (1.4), and the rest (the default project dir and the
    // login suffix, read since 1.6; the day start, read since 1.7) shield the
    // probe from the owner's .env.local preference lines.
    SCRIPTORIUM_DAY_START_HOUR: "4",
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: "",
    SCRIPTORIUM_GITHUB_LOGIN_SUFFIX: "",
    SCRIPTORIUM_LOCK_WAIT_MS: "0",
    // This probe's own shims dir (probeBinDir says why), replacing a shell
    // export in either spelling; a probe that renders its fixture shims
    // elsewhere passes its own override in extraEnv, in either spelling.
    SCRIPTORIUM_BIN_DIR_OVERRIDE: probeBinDir(baseDir),
  };
  const forced = {
    PORT: String(port),
    SCRIPTORIUM_STATE_DIR: stateDir,
    // Scope request worktrees away from the live server's (the git repo is
    // shared; an unscoped boot would sweep live in-flight worktrees).
    SCRIPTORIUM_WORKTREES_ROOT: path.join(stateDir, "worktrees"),
    // The instance mode (read from phase 1 increment 1.3 on): a probe server.
    SCRIPTORIUM_MODE: "probe",
    // server.js no longer reads this (detach-on-hide was removed for punching
    // holes in the transcript). Kept as defense-in-depth: an exact revert of
    // that removal honors it and fails the probes faster.
    SCRIPTORIUM_DETACH_GRACE_MS: String(graceMs),
    // No credential blanks (phase 2 increment 2.11): probe mode reads no
    // credential or integration line from an env file, and the upstream guard
    // suppresses any credential whose upstream is not loopback, so a shell's
    // live export reaches nothing real. A probe that wants a token passes it to
    // start()/restart() with its loopback fake, or seeds `secrets`.
  };
  const env = mergeEnv(inherited, defaults, extraEnv, forced);

  // Every server this harness spawned; shutdown() ends the ones still alive.
  const children = new Set();
  // Owned: if this probe exits without shutdown(), the exit hook sweeps the
  // dir's processes AND removes it.
  registerProbeDir(baseDir, { owned: true });

  // The dir-wide teardown both shutdown() and a failed boot end with: the
  // dir's launchd jobs first (.launchd-labels; a KeepAlive job would respawn
  // what the kills end), then one SIGKILL pass over the dir's processes AND
  // their descendants (a terminal's shell: pkill -f and the env match cannot
  // see a /bin/zsh, only its parentage can, and the SIGTERM below would hang
  // it up first, its history written into the dir as it is removed), then
  // `pkill -f` (ptyhost daemons, servers, the orphan guard, any legacy dtach
  // master left from before 4.14: all carry the dir in argv), the argv + ENV sweep until quiet for whatever pkill
  // cannot see, and the dir itself (removeProbeDir retries a late write).
  const reapBaseDir = async () => {
    bootoutProbeLaunchdJobs([baseDir]);
    try {
      killProcessesUnder([baseDir], { signal: "SIGKILL", descendants: true });
    } catch {
      /* best effort: the sweep below runs anyway */
    }
    await new Promise((resolve) => {
      const pkill = spawn("pkill", ["-f", baseDir], { stdio: "ignore" });
      pkill.on("exit", resolve);
      pkill.on("error", resolve);
    });
    killProcessesUnderUntilQuiet([baseDir], { signal: "SIGKILL" });
    // Again after the kills: a bootstrap that raced the first bootout's wait.
    bootoutProbeLaunchdJobs([baseDir]);
    stashArtifacts(baseDir);
    removeProbeDir(baseDir);
    probeDirs.delete(baseDir);
    // Both sweeps already ended the dir's orphan guard (argv names the dir).
    stopOrphanGuard(baseDir);
    if (sockAliasDir) await reapSockAliasDir(sockAliasDir);
  };

  const harness = {
    port,
    stateDir,
    baseDir,
    // Where Connect stores a credential (and `secrets` seeds one).
    secretsFile: path.join(stateDir, "secrets.json"),
    // The boot's shims dir (config.js VIEWER_BIN_DIR): probeBinDir(baseDir)
    // unless the probe passed its own override (a blank one: the checkout's).
    binDir: bootBinDir(env, baseDir),
    // What the server's first boot creates (and `settings` seeds).
    settingsFile: path.join(stateDir, "settings.json"),
    proc: null,
    logBuffer: "",
    logs() {
      return this.logBuffer;
    },

    // `secrets` (see "Seeded credentials") replaces secrets.json before this
    // boot; without it the file is left as the last server wrote it.
    // `settings` (see "Seeded settings") replaces settings.json; without it
    // the default is linked in only where none exists, null seeds nothing.
    async start(extraEnv2 = {}, { secrets, settings } = {}) {
      // A child this harness already signalled (kill9() not awaited, a stop()
      // still draining) must be reaped before the next one binds the port:
      // "h.kill9(); await h.start()" is safe without the caller awaiting.
      await Promise.all(
        [...children].filter((c) => childState.get(c)?.signalled).map((c) => awaitExit(c, scaledMs(5000))),
      );
      const proc = spawnProbeServer({
        dir: baseDir,
        cwd,
        // mergeEnv: a restart's legacy-spelled override (REPORT_VIEWER_WHATSAPP
        // over the canonical blank) replaces the base key instead of joining it
        // as a second spelling.
        env: mergeEnv(env, extraEnv2),
        secrets,
        settings,
      });
      children.add(proc);
      this.proc = proc;
      proc.stdout.on("data", (d) => (this.logBuffer += d));
      proc.stderr.on("data", (d) => (this.logBuffer += d));
      const deadline = Date.now() + scaledMs(15000);
      try {
        // Only this child's own listen line counts (see waitForProbeServer):
        // a 200 from a survivor on the same port is not a boot.
        await waitForProbeServer(proc, { timeoutMs: 15000 });
      } catch (error) {
        throw new Error(`${error.message.split("\n")[0]}\n${this.logBuffer}`);
      }
      for (;;) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/terminals`, { headers: stateTokenHeaders(stateDir) });
          if (res.ok) return;
        } catch {
          /* routes not answering yet */
        }
        if (!processAlive(proc) || Date.now() > deadline) {
          throw new Error(
            `probe server ${!processAlive(proc) ? `died (${describeExit(proc)})` : "failed to boot"} on :${port}\n${this.logBuffer}`,
          );
        }
        await sleep(150);
      }
    },

    async createTerminal({ cols = 80, rows = 24 } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}/api/terminals`, {
        method: "POST",
        headers: { "content-type": "application/json", ...stateTokenHeaders(stateDir) },
        body: JSON.stringify({ cols, rows, workspaceKey: "probe" }),
      });
      if (!res.ok) throw new Error(`create terminal failed: ${res.status}`);
      return (await res.json()).terminal;
    },

    async deleteTerminal(id) {
      await fetch(`http://127.0.0.1:${port}/api/terminals/${id}`, { method: "DELETE", headers: stateTokenHeaders(stateDir) }).catch(
        () => {},
      );
    },

    async stop() {
      if (!this.proc) return;
      const proc = this.proc;
      this.proc = null;
      // Resolves only after the child's 'exit' (bounded): SIGTERM, 4s, SIGKILL.
      await terminateChild(proc, { signal: "SIGTERM", graceMs: 4000 });
    },

    // Simulate a server CRASH (or the harshest deploy): SIGKILL — no shutdown
    // handler runs, no registry flush, nothing graceful. Ptyhost daemons keep
    // capturing right through it; that's the P5 acceptance surface.
    // Returns a promise that settles once the child is reaped (bounded, never
    // rejects). Callers that do not await it stay correct: start() waits for
    // the reap itself before spawning the next server.
    kill9() {
      if (!this.proc) return Promise.resolve();
      const proc = this.proc;
      this.proc = null;
      return terminateChild(proc, { signal: "SIGKILL" });
    },

    // Simulate a launchd kickstart: SIGTERM, then a fresh boot on the same
    // state dir (ptyhost daemons survive — they're parented to init). Per-call env overrides ride on top of the boot env; `secrets`
    // and `settings` re-seed their file once the old server is gone (start()).
    async restart(extraEnv2 = {}, opts = {}) {
      await this.stop();
      await this.start(extraEnv2, opts);
    },

    // The legacy half of a reboot: kill any dtach master under this
    // instance's state dir (a fixture's, or residue from before 4.14 deleted
    // the dtach host; the -f pattern embeds the unique tmp state dir, so it
    // can never match the live server's sessions). Stale socket files remain,
    // exactly as after a real reboot.
    async killDtachMasters() {
      await new Promise((resolve) => {
        const pkill = spawn("pkill", ["-f", path.join(stateDir, "dtach")], { stdio: "ignore" });
        pkill.on("exit", resolve);
        pkill.on("error", resolve);
      });
      await sleep(300);
    },

    // The ptyhost half of a reboot: SIGKILL every daemon this instance
    // spawned (their argv embeds the unique state dir). SIGKILL specifically —
    // a real reboot leaves no exit records, and neither must this.
    async killPtyhostDaemons() {
      await new Promise((resolve) => {
        const pkill = spawn("pkill", ["-9", "-f", path.join(stateDir, "ptyhost")], {
          stdio: "ignore",
        });
        pkill.on("exit", resolve);
        pkill.on("error", resolve);
      });
      await sleep(300);
    },

    // Full reboot analog: the ptyhost daemons and any legacy dtach master.
    async killSessionHosts() {
      await this.killDtachMasters();
      await this.killPtyhostDaemons();
    },

    async shutdown() {
      stashArtifacts(baseDir);
      // Close terminals while the server is up so it kills their ptyhost daemons.
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/terminals`, { headers: stateTokenHeaders(stateDir) });
        if (res.ok) {
          for (const t of (await res.json()).terminals || []) {
            await this.deleteTerminal(t.id);
          }
        }
      } catch {
        /* server already down */
      }
      await this.stop();
      // Every other server this harness spawned that is still alive: one the
      // probe dropped from h.proc (a crash seam that never fired), or one a
      // second start() replaced. stop() never knew about those.
      await Promise.all(
        [...children].filter(processAlive).map((c) => terminateChild(c, { signal: "SIGKILL" })),
      );
      // Backstop: anything still referencing our unique base dir.
      await reapBaseDir();
    },
  };

  try {
    await harness.start({}, { secrets, settings });
  } catch (error) {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    await reapBaseDir();
    throw error;
  }
  return harness;
}

// Teardown of a ptyhost socket alias dir (probeSockBudget): `pkill -f` it and
// sweep argv + env (a daemon names it in --sock), then remove it. The daemons
// also name the state dir (--transcript, --pidfile), so the state dir's own
// sweep normally got them already.
async function reapSockAliasDir(dir) {
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", dir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  killProcessesUnderUntilQuiet([dir], { signal: "SIGKILL" });
  removeProbeDir(dir);
  probeDirs.delete(dir);
  stopOrphanGuard(dir);
}

// A minimal WS terminal client. Unlike app.js it never auto-resizes: the pty
// keeps whatever geometry the probe set explicitly. `headers`: an enforce
// server's token (stateTokenHeaders(stateDir)).
export function connectTerminal(port, id, { headers } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${id}/socket`, headers ? { headers } : undefined);
    const client = {
      ws,
      dataMessages: [],
      allMessages: [],
      geometryMessages: [],
      ready: null,
      closed: new Promise((r) => ws.once("close", r)),
      get bytes() {
        return this.dataMessages.join("");
      },
      send(data) {
        ws.send(JSON.stringify({ type: "input", data }));
      },
      resize(cols, rows, flags = {}) {
        ws.send(JSON.stringify({ type: "resize", cols, rows, ...flags }));
      },
      // P3 geometry shapes: a fit-driven request (applies only from the
      // controller) and an explicit claim. Bare resize() stays the legacy
      // claim-by-resizing path.
      fitResize(cols, rows) {
        this.resize(cols, rows, { fit: 1 });
      },
      claim(cols, rows) {
        this.resize(cols, rows, { claim: 1 });
      },
      async waitForGeometry(predicate, timeoutMs = 8000) {
        const deadline = Date.now() + scaledMs(timeoutMs);
        for (;;) {
          const match = this.geometryMessages.find(predicate);
          if (match) return match;
          if (Date.now() > deadline) {
            throw new Error(
              `waitForGeometry timed out; saw: ${JSON.stringify(this.geometryMessages.slice(-5))}`,
            );
          }
          await sleep(50);
        }
      },
      close() {
        try {
          ws.close();
        } catch {
          /* already closed */
        }
      },
      async waitFor(regex, timeoutMs = 8000) {
        const deadline = Date.now() + scaledMs(timeoutMs);
        while (!regex.test(this.bytes)) {
          if (Date.now() > deadline) {
            throw new Error(`waitFor ${regex} timed out; tail: ${JSON.stringify(this.bytes.slice(-300))}`);
          }
          await sleep(50);
        }
      },
      // Resolves once no data has arrived for quietMs (never scaled), or at
      // the maxMs cap (scaled).
      async settle(quietMs = 800, maxMs = 10000) {
        const deadline = Date.now() + scaledMs(maxMs);
        let lastLen = -1;
        let lastChange = Date.now();
        for (;;) {
          const len = this.bytes.length;
          if (len !== lastLen) {
            lastLen = len;
            lastChange = Date.now();
          } else if (Date.now() - lastChange >= quietMs) {
            return;
          }
          if (Date.now() > deadline) return;
          await sleep(100);
        }
      },
    };
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      client.allMessages.push(message);
      if (message.type === "data" && typeof message.data === "string") {
        client.dataMessages.push(message.data);
      } else if (message.type === "ready" && !client.ready) {
        client.ready = message;
      } else if (message.type === "geometry") {
        client.geometryMessages.push(message);
      }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

// The replay is always the first data message. Returns { replay, ris } with
// any leading RIS (\x1bc — the idempotent-replay prefix) stripped.
export async function captureReplay(client, timeoutMs = 5000) {
  const deadline = Date.now() + scaledMs(timeoutMs);
  while (!client.dataMessages.length) {
    if (Date.now() > deadline) throw new Error("no replay data message received");
    await sleep(50);
  }
  const raw = client.dataMessages[0];
  const ris = raw.startsWith("\x1bc");
  return { replay: ris ? raw.slice(2) : raw, ris };
}

export function numbersIn(text, prefix) {
  const out = new Set();
  for (const match of text.matchAll(new RegExp(`${prefix}(\\d{3,6})(?!\\d)`, "g"))) {
    out.add(Number(match[1]));
  }
  return out;
}

// Render a byte stream through the real emulator and return the full buffer
// text — for assertions on what a viewer actually SEES, not on raw bytes
// (snapshots are serialized grids; raw-byte scans can be vacuous against
// them). Lazy import so raw-only probes don't pay for it.
export async function renderThrough(bytes, cols = 80, rows = 24) {
  const headless = await import("@xterm/headless");
  const { Terminal } = headless.default ?? headless;
  const term = new Terminal({
    cols,
    rows,
    scrollback: 50000,
    convertEol: false,
    allowProposedApi: true,
  });
  await new Promise((resolve) => term.write(bytes, resolve));
  const buffer = term.buffer.active;
  const lines = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (line) lines.push(line.translateToString(true));
  }
  return { term, text: lines.join("\n") };
}

// Spread-free min/max: flood probes produce sets too large for Math.max(...).
export function maxOf(values) {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  return max;
}

export function minOf(values) {
  let min = Infinity;
  for (const value of values) if (value < min) min = value;
  return min;
}

export function missingFromRange(set, from, to) {
  const missing = [];
  for (let n = from; n <= to; n += 1) if (!set.has(n)) missing.push(n);
  return missing;
}

// Dead-TUI fixtures (probe-respawn-modes, probe-lazy-seed).
// Claude's real footprint: alt screen + all mouse protocols + SGR encoding +
// focus reporting + bracketed paste. A fresh shell owns NONE of these modes;
// an ordinary reconnect to the still-live process must preserve all of them.
export const MODE_SET =
  "printf '\\e[?1049h\\e[?1000h\\e[?1002h\\e[?1003h\\e[?1006h\\e[?1004h\\e[?2004h\\e[?1h'; echo MODE''-MARK\r";

export function inputModes(term) {
  const modes = term.modes;
  let encoding = null;
  try {
    encoding = (term._core.coreMouseService || term._core.mouseStateService).activeEncoding;
  } catch {
    /* internal accessor unavailable — encoding stays unasserted */
  }
  return { mouse: modes.mouseTrackingMode, focus: modes.sendFocusMode, encoding };
}

// The FIRST data message after a reboot must already be the fresh-shell view:
// dead input modes off, normal buffer, main-buffer history intact. Returns the
// rendered first replay for callers that assert more.
export async function checkCleanFirstSnapshot(label, viewer, historyMarker) {
  const { replay } = await captureReplay(viewer);
  const first = await renderThrough(`\x1bc${replay}`);
  const modes = inputModes(first.term);
  check(
    `${label}: first snapshot has mouse tracking + focus reporting neutralized`,
    modes.mouse === "none" && !modes.focus,
    `mouseTrackingMode → ${modes.mouse}, sendFocusMode → ${modes.focus}`,
  );
  check(
    `${label}: first snapshot has bracketed paste + DECCKM neutralized`,
    !first.term.modes.bracketedPasteMode && !first.term.modes.applicationCursorKeysMode,
    `bracketedPaste → ${first.term.modes.bracketedPasteMode}, appCursorKeys → ${first.term.modes.applicationCursorKeysMode}`,
  );
  check(
    `${label}: first snapshot is the normal buffer with main history`,
    first.term.buffer.active.type === "normal" && first.text.includes(historyMarker),
    `buffer → ${first.term.buffer.active.type}`,
  );
  return first;
}

// Give a session main-buffer history, then leave it in Claude's mode footprint.
export async function primeDeadTuiSession(harness, id, marker) {
  const viewer = await connectTerminal(harness.port, id);
  await viewer.settle(800, 10000);
  viewer.send(`echo ${marker.replace("-", "''-")}\r`);
  await viewer.waitFor(new RegExp(marker), 8000);
  viewer.send(MODE_SET);
  await viewer.waitFor(/MODE-MARK/, 8000);
  await viewer.settle(500, 5000);
  viewer.close();
}

// A probe calls this before it does anything with what its test/probes.json
// entry `needs` (scripts/probe-needs.mjs: chrome, macos, native, zsh,
// sqlite3, python3, git, lsof, relay-deps): an unmet one prints one
// `SKIP: needs <name> (<hint>)` line and exits 77, which probe-run.mjs counts
// as SKIP, so `node scripts/probe-x.mjs` run directly skips cleanly too (phase
// 5 increment 5.1; it replaces 3.2's skipUnlessPlatform, which exited 0).
export function requireNeeds(needs) {
  const unmet = firstUnmetNeed(needs, { root: ROOT_DIR });
  if (!unmet) return;
  console.log(`SKIP: needs ${unmet.need} (${unmet.hint})`);
  process.exit(SKIP_EXIT);
}

const results = [];
export function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  // PROBE_QUIET=1 suppresses the per-pass line (noisy probes run under probe-unit);
  // failures always print, and finish()'s summary line is unchanged.
  if (ok && process.env.PROBE_QUIET === "1") return;
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// scripts/probe-run.mjs hands each probe PROBE_RESULT, a file this probe's
// check tally goes to (`{pid, label, passed, total, failed: [names]}`): when
// every failed check is in test/known-flakes.json the runner retries the probe
// once (5.3). Only the runner's own child counts (the pid), so a nested probe
// cannot speak for its parent; no file (a crash, a probe that never tallies)
// means no retry. A probe with its own summary calls this with its results.
export function reportChecks(label, checks) {
  const file = process.env.PROBE_RESULT;
  if (!file) return;
  const failed = checks.filter((r) => !r.ok).map((r) => String(r.name));
  try {
    fsSync.writeFileSync(file, `${JSON.stringify({ pid: process.pid, label, passed: checks.length - failed.length, total: checks.length, failed })}\n`);
  } catch {
    /* the runner is gone */
  }
}

// Run by `node --test` (NODE_TEST_CONTEXT set; phase 5 increment 5.5),
// finish() reports each check as one test (per-check results, and per-check
// JUnit under probe-run's --node-test), sets process.exitCode and arms an
// unref'd timer that exits after NODE_TEST_EXIT_MS: the reporter has time to
// flush, a probe with no open handle exits sooner on its own, and one that
// still holds a server or socket cannot hang the run. Code after finish()
// then still runs, so a probe ends with it. Outside node --test it exits at
// once, as always.
export const NODE_TEST_EXIT_MS = 5000;
export function finish(label) {
  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${label}: ${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — FAILED: ${failed.map((r) => r.name).join("; ")}` : ""}`,
  );
  reportChecks(label, results);
  if (process.env.NODE_TEST_CONTEXT) {
    const { test } = process.getBuiltinModule("node:test");
    const assert = process.getBuiltinModule("node:assert");
    for (const r of results) test(String(r.name), () => assert.ok(r.ok, String(r.detail || r.name)));
    process.exitCode = failed.length ? 1 : 0;
    setTimeout(() => process.exit(process.exitCode), NODE_TEST_EXIT_MS).unref();
    return;
  }
  process.exit(failed.length ? 1 : 0);
}
