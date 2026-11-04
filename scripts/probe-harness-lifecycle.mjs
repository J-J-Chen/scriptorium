// Regression probe for the probe HARNESS itself (scripts/probe-lib.mjs,
// probe-sweep.mjs, probe-orphan-guard.mjs): the fault paths no other probe
// drives. Every other probe only ever walks the happy path, so each of these
// could regress with every runner still green.
//
// The 2026-10-05 incidents it pins:
//   - the signal-spool cascade: a crash-seam server that did not die kept
//     answering, later phases talked to the wrong process. start() must refuse
//     a survivor's port loudly (EADDRINUSE + its pid), fail fast on a child
//     killed by a signal, and never spawn before a kill9()'d child is reaped.
//   - an orphaned whatsapp-unread probe server ran 3d18h: a probe that dies
//     must take its server and ptyhost daemons with it, the
//     2026-07-06 leak class (240 leaked daemons exhausted the pty table). Covers
//     SIGKILL with the server up, down (after kill9/stop), SIGSTOPped, and the
//     instant after a restart's spawn; SIGINT/SIGTERM/throw/exit with the exit
//     status preserved; an inline spawnProbeServer probe.
//   - the orphan guard is inert unless armed, never fires while its probe
//     lives, and the sweep matches a dir only as a whole path segment; it
//     reaches a terminal's /bin/zsh (env-only link, which macOS `ps -E` hides)
//     as its host's child, and never matches or expands its own ancestors.
//   - a launchBrowser Chrome (5.2), its profile under the probe's dir, dies
//     with its probe: SIGKILL (the orphan guard) and SIGTERM (the hook alone).
//   - failure artifacts (5.4): a probe that throws, dies by SIGTERM, or fails
//     after its own shutdown() removed its dir, under PROBE_ARTIFACT_DIR,
//     saves its server's output tail and its ptyhost daemon's log. No other
//     fixture sees a CI job's PROBE_ARTIFACT_DIR (they fail on purpose).
// Phase 1 increment 1.1's harness batch:
//   - env spellings: mergeEnv lets a probe's legacy-spelled override replace
//     the canonical SCRIPTORIUM_ spelling a lower layer or the shell carries
//     (two disagreeing spellings of an isolation key would make the server
//     refuse to boot), read back from each server's initial env; a pair the
//     shell itself exports differently is refused by the server's fold, never
//     settled by env order; spawnProbeServer's pins; the owner flags and the
//     live Codex usage read a shell still exports (either spelling) reach a
//     bootProbeServer child as the canonical blank alone (phase 0 increment 0.8);
//   - each probe server's own shims dir (2026-10-30, for PROBE_JOBS): a
//     bootProbeServer or inline spawnProbeServer server renders them under its
//     temp dir (<dir>/viewer-bin, the shell's export replaced), and a boot
//     leaves the checkout's shared .viewer-bin untouched (no entry added,
//     none rewritten); a probe's own override wins;
//   - spacedStateDir: a state dir with a space, nested in the swept base dir;
//   - a coverage run (5.6): with NODE_V8_COVERAGE set a probe server writes V8
//     coverage (server.js's among it) and the checkout gains no file;
//     spawnProbeServer passes the name to a child whose env lacks it;
//   - the launchd teardown: only a probe-shaped label from a dir's
//     .launchd-labels ever reaches launchctl; every teardown path (exit hook,
//     orphan guard, shutdown(), a failed boot) boots it out; a FIFO labels file
//     never blocks; a hung launchctl holds it no longer than its budget (a stub
//     first on PATH, in child processes only: this run never calls the real
//     launchctl). 1.5b: the exit hook and the orphan guard boot it out again
//     after the kill sweep (a bootstrap raced the first bootout's wait), and
//     the hook SIGKILLs a killGroupOnExit group before any bootout.
// Phase 2 increment 2.6b's `secrets` seed (prepareProbeSecrets), which replaces
// secrets.json wholesale while spawnProbeServer's env defaults to this
// process's: a seed with no state dir, one outside the probe's dir (either
// spelling) or behind a symlink out of it, an unknown key or a field on a key
// that takes none throws with nothing written or spawned; a plain restart
// keeps what a Connect wrote over a seed, restart({}, {secrets}) replaces it.
// Phase 2 increment 2.9a's `settings` seed (prepareProbeSettings): an
// explicit object with no state dir, one outside the probe's dir (either
// spelling) or behind a symlink out, or a non-object, throws with nothing
// written or spawned, and so does a valid `secrets` beside it (every check
// before either write); the default seed skips such a state dir (a child that
// dies before it runs shows nothing written) and one a live server is using;
// bootProbeServer() boots on PROBE_DEFAULT_SETTINGS (0600, firstRun false); a
// plain restart keeps what a PATCH wrote, restart({}, {settings}) replaces
// it, and {settings: null} lets the server create its own.
// Each killable "probe" is scripts/fixtures/harness-lifecycle-child.mjs. Never
// touches the live :3777 server: every server here is isolated, and every
// cleanup is scoped to a temp dir this run created.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LISTEN_LINE,
  PROBE_DEFAULT_SETTINGS,
  bootProbeServer,
  check,
  finish,
  freePort,
  mergeEnv,
  probeBinDir,
  probeDeathCause,
  probeSockBudget,
  sleep,
  spawnProbeServer,
  tmpDir,
} from "./probe-lib.mjs";
import { chromePath } from "./probe-needs.mjs";
import { isSweepableDir, killProcessesUnderUntilQuiet, processesUnder } from "./probe-sweep.mjs";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = fs.realpathSync(path.dirname(SCRIPTS));
const CHILD = path.join(SCRIPTS, "fixtures", "harness-lifecycle-child.mjs");
const GUARD = path.join(SCRIPTS, "probe-orphan-guard.mjs");
const SWEEP = path.join(SCRIPTS, "probe-sweep.mjs");
const CLEAR_MS = 5000;
// Dies by SIGKILL before it can listen: a NODE_OPTIONS preload, server.js untouched.
const DIE_BY_SIGNAL = "--import=data:text/javascript,process.kill(process.pid,%22SIGKILL%22)";

const touchedDirs = new Set(); // every temp dir a scenario used; swept at the end
// The fixtures' env: this process's, less a CI job's PROBE_ARTIFACT_DIR.
const FIXTURE_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "PROBE_ARTIFACT_DIR"));
const decoys = new Set();

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// An INDEPENDENT scan (not probe-sweep, which is under test): every process
// whose argv or initial env names `dir` as a whole path segment.
function psUnder(dir) {
  const out = execFileSync("ps", ["-axww", "-E", "-o", "pid=,stat=,command="], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { PATH: "/bin:/usr/bin" },
  });
  const hits = [];
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match || Number(match[1]) === process.pid) continue;
    const text = match[3];
    let at = text.indexOf(dir);
    let named = false;
    while (at !== -1 && !named) {
      const next = text[at + dir.length];
      named = next === undefined || /[/\s:,"']/.test(next);
      at = text.indexOf(dir, at + 1);
    }
    if (!named || /^ps\s/.test(text)) continue;
    const kind = /probe-orphan-guard\.mjs/.test(text)
      ? "guard"
      : /ptyhost\.js/.test(text)
        ? "ptyhost"
        : /server\.js/.test(text)
          ? "server"
          : /--user-data-dir=/.test(text)
            ? "chrome"
            : "other";
    hits.push({ pid: Number(match[1]), stat: match[2], kind });
  }
  return hits;
}

async function waitCleared(dir, ms = CLEAR_MS) {
  const t0 = Date.now();
  let left = psUnder(dir);
  while (left.length && Date.now() - t0 < ms) {
    await sleep(150);
    left = psUnder(dir);
  }
  return { left, ms: Date.now() - t0 };
}

const kinds = (procs) => [...new Set(procs.map((p) => p.kind))].sort().join(",");

// What is left in a dir that should be gone (relative paths, at most 12), for
// a failed removal check: a late write names its writer (a zsh history file).
function leftEntries(dir) {
  try {
    const left = fs.readdirSync(dir, { recursive: true }).map(String).sort();
    return `left: ${left.slice(0, 12).join(" ")}${left.length > 12 ? ` (+${left.length - 12})` : ""}`;
  } catch {
    return "";
  }
}

// A process's INITIAL environment (`ps -E`), as key -> value. Values can be
// secrets (a probe server inherits this shell's env): callers compare them and
// report key names only, never print one.
function initialEnv(pid) {
  let text = "";
  try {
    text = execFileSync("ps", ["-E", "-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      env: { PATH: "/bin:/usr/bin" },
    });
  } catch {
    return new Map();
  }
  const env = new Map();
  for (const match of text.matchAll(/(?:^|\s)([A-Z][A-Z0-9_]*)=(\S*)/g)) {
    if (!env.has(match[1])) env.set(match[1], match[2]);
  }
  return env;
}

// Keys set in both spellings (SCRIPTORIUM_X and REPORT_VIEWER_X): names only.
const bothSpellings = (env) =>
  [...env.keys()].filter((key) => key.startsWith("SCRIPTORIUM_") && key.length > 12 && env.has(`REPORT_VIEWER_${key.slice(12)}`));

// A stub launchctl for the launchd teardown checks, first on a CHILD's PATH
// (never this process's: nothing here may reach the real launchctl). Every call
// appends its argv to calls.log; `list` prints list.txt; `print <target>`
// prints print-<label>.txt and succeeds until a `bootout` of that target, then
// fails like launchd's "Could not find service" (exit 113); `bootstrap <domain>
// <dir>/<label>.plist` loads that target again. With the `rebootstrap` file
// (raceBootstrap()), the first `print` that finds a target booted out loads it
// again before it answers "gone" (logged as `bootstrap (raced) <target>`): a
// `service.sh reload` that saw the same "gone" and bootstrapped at once. A
// subcommand named in the `hang` file (one per line, or `*` for all) never
// answers, so the caller's timeout has to end it. The paths are baked into the
// script: the orphan guard runs with a minimal env.
function makeStubLaunchctl() {
  const dir = tmpDir("lifecycle-launchctl");
  touchedDirs.add(dir);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const script = [
    "#!/bin/sh",
    `d='${dir}'`,
    `[ "$1" = __warm ] && exit 0`,
    `printf '%s\\n' "$*" >> "$d/calls.log"`,
    `if [ -f "$d/hang" ] && grep -qxF -e "$1" -e '*' "$d/hang"; then exec /bin/sleep 30; fi`,
    // Drops target $1 from `booted`: loaded again.
    `unboot() { if [ -f "$d/booted" ]; then grep -vxF -- "$1" "$d/booted" > "$d/booted.new"; mv "$d/booted.new" "$d/booted"; fi; }`,
    `case "$1" in`,
    `  list) [ -f "$d/list.txt" ] && cat "$d/list.txt"; exit 0 ;;`,
    `  bootout) printf '%s\\n' "$2" >> "$d/booted"; exit 0 ;;`,
    `  bootstrap) n="\${3##*/}"; unboot "$2/\${n%.plist}"; exit 0 ;;`,
    `  print)`,
    `    if [ -f "$d/booted" ] && grep -qxF -- "$2" "$d/booted"; then`,
    `      if [ -f "$d/rebootstrap" ]; then rm -f "$d/rebootstrap"; unboot "$2"; printf 'bootstrap (raced) %s\\n' "$2" >> "$d/calls.log"; fi`,
    `      echo "Could not find service" >&2; exit 113`,
    `    fi`,
    `    f="$d/print-\${2##*/}.txt"`,
    `    if [ -f "$f" ]; then cat "$f"; exit 0; fi`,
    `    exit 113 ;;`,
    `esac`,
    `exit 0`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(bin, "launchctl"), script, { mode: 0o755 });
  // The first exec of a freshly written script is slow and uneven (seconds on a
  // loaded machine while the OS vets the new file). Pay it here, untimed and
  // unlogged, so a timed teardown measures the teardown and a first `list`
  // never runs into its own per-call timeout.
  spawnSync(path.join(bin, "launchctl"), ["__warm"], { stdio: "ignore", timeout: 30000 });
  return {
    dir,
    bin,
    // Back to a fresh stub (the script, and so its warm-up, stays).
    reset() {
      for (const name of fs.readdirSync(dir)) {
        if (name !== "bin") fs.rmSync(path.join(dir, name), { force: true });
      }
    },
    hang(subcommands) {
      fs.writeFileSync(path.join(dir, "hang"), `${subcommands.join("\n")}\n`);
    },
    raceBootstrap() {
      fs.writeFileSync(path.join(dir, "rebootstrap"), "");
    },
    calls() {
      try {
        return fs.readFileSync(path.join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
    setList(labels) {
      fs.writeFileSync(path.join(dir, "list.txt"), ["PID\tStatus\tLabel", ...labels.map((l) => `-\t0\t${l}`), ""].join("\n"));
    },
    // `stdoutPath` comes BEFORE `path` (launchd prints it later): a parser that
    // took any "path = " would read the wrong one.
    setPrint(label, plist, { stdoutPath } = {}) {
      const lines = [`gui/${process.getuid()}/${label} = {`, "\tactive count = 1"];
      if (stdoutPath) lines.push(`\tstdout path = ${stdoutPath}`);
      lines.push(`\tpath = ${plist}`, "\ttype = LaunchAgent", "\tstate = running", "}", "");
      fs.writeFileSync(path.join(dir, `print-${label}.txt`), lines.join("\n"));
    },
  };
}

// The labels file lines that must never reach launchctl (each fails the
// ^local\.scriptorium-probe-[a-z0-9]+$ shape), and the substrings that would
// show one in a stub's call log.
const INVALID_LABEL_LINES = [
  "com.example.real-service",
  "local.scriptorium-probe-x; echo hi",
  "../evil",
  "LOCAL.SCRIPTORIUM-PROBE-UPPER",
  "local.scriptorium-probe-",
  "gui/501/local.scriptorium-probe-target",
];
const leakedInvalid = (calls) =>
  calls.filter((line) => /real-service|echo hi|evil|UPPER|probe-target|^\S+ gui\/\d+\/local\.scriptorium-probe-$/.test(line));
// Is `label` loaded once the stub's calls are done? Its last bootout or
// bootstrap (a real one, or the stub's raced one) decides; neither: it was.
function loadedAtEnd(calls, label) {
  const target = `gui/${process.getuid()}/${label}`;
  let loaded = true;
  for (const line of calls) {
    if (line === `bootout ${target}`) loaded = false;
    else if (line === `bootstrap (raced) ${target}` || (line.startsWith("bootstrap ") && line.endsWith(`/${label}.plist`))) loaded = true;
  }
  return loaded;
}

// ---- 1. start() proves its own boot ---------------------------------------
async function survivorOnPort() {
  const h = await bootProbeServer();
  touchedDirs.add(h.stateDir);
  const survivor = h.proc;
  const bootIdOf = async () => (await (await fetch(`http://127.0.0.1:${h.port}/api/config`)).json()).bootId;
  const survivorBootId = await bootIdOf();
  // The instance lock it holds (phase 1 increment 1.4).
  const lockFile = path.join(h.stateDir, "server.lock");
  const readLock = () => {
    try {
      return JSON.parse(fs.readFileSync(lockFile, "utf8"));
    } catch {
      return null;
    }
  };
  const held = readLock();
  check(
    "the server holds <state>/server.lock: its pid, port, mode, root and the bootId it serves",
    held?.pid === survivor.pid && held.port === Number(h.port) && held.mode === "probe" && held.bootId === survivorBootId &&
      held.root === fs.realpathSync(path.resolve(SCRIPTS, "..")),
    JSON.stringify(held),
  );
  check("  and logs `[boot] state dir=<dir> (env)`", h.logs().includes(`[boot] state dir=${h.stateDir} (env) env files=`));
  // The harness forgets a server that is still running (what a crash seam
  // that never fired leaves behind).
  h.proc = null;
  const t0 = Date.now();
  let error = null;
  try {
    await h.start();
  } catch (e) {
    error = e;
  }
  const elapsed = Date.now() - t0;
  check("survivor holds the state dir and port: start() rejects instead of passing", error !== null);
  const head = error ? error.message.split("\n")[0] : "";
  // Since phase 1 increment 1.4 the instance lock refuses the second boot
  // before it binds (probe servers pin LOCK_WAIT_MS=0): never EADDRINUSE.
  check(
    "  refused by the instance lock before it binds: names the surviving pid, no EADDRINUSE",
    head.includes(`instance lock is held by pid ${survivor.pid}`) && !/EADDRINUSE/.test(head),
    head.slice(0, 240),
  );
  check("  and it fails fast, not after the 15s boot timeout", elapsed < 10000, `${elapsed}ms`);
  check("  the port still answers from the survivor", (await bootIdOf()) === survivorBootId);
  check("  and the survivor's lock is untouched", JSON.stringify(readLock()) === JSON.stringify(held));
  await h.shutdown();
  check("shutdown() ends a spawned server h.proc no longer points at", !pidAlive(survivor.pid));
}

async function signalDeathFailsFast() {
  const h = await bootProbeServer();
  touchedDirs.add(h.stateDir);
  await h.stop();
  const t0 = Date.now();
  let error = null;
  try {
    await h.start({ NODE_OPTIONS: DIE_BY_SIGNAL });
  } catch (e) {
    error = e;
  }
  const elapsed = Date.now() - t0;
  const head = error ? error.message.split("\n")[0] : "";
  check("child killed by a signal before listening: start() rejects", error !== null);
  check("  fast (exitCode is null for a signal death; signalCode counts)", elapsed < 5000, `${elapsed}ms`);
  check("  naming the signal", /killed by SIGKILL/.test(head), head.slice(0, 200));
  await h.shutdown();
}

async function kill9ThenStart() {
  const h = await bootProbeServer();
  touchedDirs.add(h.stateDir);
  const old = h.proc;
  // start() assigns this.proc synchronously right after the spawn: sample the
  // old child's reap state at exactly that moment (any later observation would
  // let a SIGCHLD processed in between mask a spawn that did not wait).
  let current = h.proc;
  let reapedAtSpawn = null;
  Object.defineProperty(h, "proc", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (value) => {
      if (value && value !== old && reapedAtSpawn === null) {
        reapedAtSpawn = old.exitCode !== null || old.signalCode !== null;
      }
      current = value;
    },
  });
  const pending = h.kill9(); // deliberately NOT awaited
  check("kill9() returns a promise", typeof pending?.then === "function");
  await h.start();
  check(
    "un-awaited kill9(); start(): the old server is reaped before the new spawn",
    reapedAtSpawn === true,
    reapedAtSpawn === false ? "spawned while the old server was unreaped" : "",
  );
  check("  and the new server boots", (await fetch(`http://127.0.0.1:${h.port}/api/terminals`)).ok);
  // The SIGKILLed server never released its instance lock (phase 1 increment
  // 1.4): the new boot found its pid dead and replaced it.
  const lockFile = path.join(h.stateDir, "server.lock");
  const lockPid = () => {
    try {
      return JSON.parse(fs.readFileSync(lockFile, "utf8")).pid;
    } catch {
      return null;
    }
  };
  check("  over the killed server's stale instance lock, which now names the new pid", lockPid() === h.proc.pid, `lock pid ${lockPid()}`);
  const second = h.proc;
  await h.kill9();
  check("await kill9() resolves only after the reap", second.signalCode === "SIGKILL");
  await h.start();
  await h.stop();
  check("stop() (SIGTERM: the drained shutdown) releases the instance lock", !fs.existsSync(lockFile));
  await h.start();
  check("  and the next start() takes it", lockPid() === h.proc.pid, `lock pid ${lockPid()}`);
  // A restart's overlap, the one case the lock waits for: the old server is
  // still draining (held there by the shutdown test seam) when its successor
  // boots with a real LOCK_WAIT_MS.
  await h.stop();
  await h.start({ REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS: "1500" });
  const draining = h.proc;
  const drainingStart = JSON.parse(fs.readFileSync(lockFile, "utf8")).startedAt;
  const markFile = `${lockFile}.releasing`;
  draining.kill("SIGTERM"); // not stop(): the next start() must not wait for its exit
  const markBy = Date.now() + 3000;
  while (!fs.existsSync(markFile) && Date.now() < markBy) await sleep(25);
  let mark = null;
  try {
    mark = JSON.parse(fs.readFileSync(markFile, "utf8"));
  } catch {
    mark = null;
  }
  check("SIGTERM: shutdown() marks the lock releasing at once, naming its holder",
    mark?.pid === draining.pid && mark.startedAt === drainingStart, JSON.stringify(mark));
  h.proc = null;
  const logFrom = h.logs().length;
  await h.start({ SCRIPTORIUM_LOCK_WAIT_MS: "10000" });
  check("a restart booting during that drain waits on the lock, then takes it and binds",
    lockPid() === h.proc.pid && !pidAlive(draining.pid) &&
      h.logs().slice(logFrom).includes(`[instance-lock] waiting up to 10000ms for pid ${draining.pid}`),
    `lock pid ${lockPid()}; ${h.logs().slice(logFrom).split("\n").find((l) => l.includes("instance-lock")) ?? "no waiting line"}`);
  check("  and the drained server's release took its mark with it", !fs.existsSync(markFile));
  await h.shutdown();
  check("shutdown() leaves nothing under the state dir", psUnder(h.stateDir).length === 0);
}

// ---- 2. a probe that dies takes everything with it ------------------------
// mode -> how the driver ends it (a signal, "stdin" = the fixture throws or
// exits on cue, null = it kills itself), what must be under the dir first, and
// the exit status the probe must keep. hookOnly: the driver SIGKILLs the dir's
// orphan guard first, so only probe-lib's exit/signal hook can clean up (the
// guard would otherwise mask a dead hook ~0.5s later).
const SCENARIOS = [
  { mode: "alive", kill: "SIGKILL", need: ["guard", "server", "ptyhost"], exit: { signal: "SIGKILL" } },
  { mode: "after-kill9", kill: "SIGKILL", need: ["guard", "ptyhost"], none: ["server"], exit: { signal: "SIGKILL" } },
  { mode: "after-stop", kill: "SIGKILL", need: ["guard", "ptyhost"], none: ["server"], exit: { signal: "SIGKILL" } },
  { mode: "sigstop", kill: "SIGKILL", need: ["guard", "server", "ptyhost"], stopped: true, exit: { signal: "SIGKILL" } },
  { mode: "restart-race", kill: null, exit: { signal: "SIGKILL" } },
  { mode: "sigint", kill: "SIGINT", need: ["guard", "server", "ptyhost"], hookOnly: true, exit: { signal: "SIGINT" } },
  { mode: "sigterm", kill: "SIGTERM", need: ["guard", "server", "ptyhost"], hookOnly: true, exit: { signal: "SIGTERM" }, artifacts: true },
  { mode: "throw", kill: "stdin", need: ["guard", "server", "ptyhost"], hookOnly: true, exit: { code: 1 }, artifacts: true },
  { mode: "exit-code", kill: "stdin", need: ["guard", "server", "ptyhost"], hookOnly: true, exit: { code: 3 } },
  { mode: "shutdown-exit", kill: "stdin", need: ["guard", "server", "ptyhost"], hookOnly: true, exit: { code: 4 }, artifacts: true },
  {
    mode: "inline",
    kill: "SIGKILL",
    need: ["guard", "server", "ptyhost"],
    exit: { signal: "SIGKILL" },
    onReady: inlinePinsCheck,
  },
  // A spaced harness (<rv-probe-x>/App Support/scriptorium) dies with its
  // server up: the guard sweeps the base dir and the socket alias dir.
  { mode: "spaced", kill: "SIGKILL", need: ["guard", "server", "ptyhost"], exit: { signal: "SIGKILL" } },
  // The launchd teardown wiring: the orphan guard (SIGKILL) and the exit hook
  // (SIGTERM, guard out of the picture) both boot out the dir's label first,
  // and again after the kill sweep: the stub loads it again the moment the
  // first bootout's wait sees it gone (a racing bootstrap).
  { mode: "launchd-guard", kill: "SIGKILL", need: ["guard"], exit: { signal: "SIGKILL" }, stub: true, race: true },
  { mode: "launchd-hook", kill: "SIGTERM", need: ["guard"], hookOnly: true, exit: { signal: "SIGTERM" }, stub: true, race: true },
  // A killGroupOnExit racer (a detached `service.sh reload` in miniature, out
  // of the sweep's reach) is SIGKILLed before the first bootout: it never
  // bootstraps the label again after the teardown (SIGINT, hook alone).
  { mode: "launchd-group", kill: "SIGINT", need: ["guard"], hookOnly: true, exit: { signal: "SIGINT" }, stub: true, label: true },
  // 5.2: a launchBrowser Chrome (its profile under the probe's reaped dir) dies
  // with its probe: SIGKILL (the orphan guard's sweep matches the profile
  // path) and SIGTERM with the guard gone (the signal hook SIGKILLs it).
  { mode: "browser-guard", kill: "SIGKILL", need: ["guard", "chrome"], exit: { signal: "SIGKILL" }, chrome: true },
  { mode: "browser-hook", kill: "SIGTERM", need: ["guard", "chrome"], hookOnly: true, exit: { signal: "SIGTERM" }, chrome: true },
];

// spawnProbeServer's pins on an inline spawn (an env the probe built itself):
// each pin the env sets in neither spelling is added canonically; one it sets
// (REPORT_VIEWER_DAY_START_HOUR, legacy) is left alone, with no twin.
function inlinePinsCheck(info) {
  const env = initialEnv(info.serverPid);
  check(
    "[inline] spawnProbeServer pins MODE=probe, LOCK_WAIT_MS=0, DEFAULT_PROJECT_DIR='', GITHUB_LOGIN_SUFFIX='' (canonical, neither spelling set)",
    env.get("SCRIPTORIUM_MODE") === "probe" && env.get("SCRIPTORIUM_LOCK_WAIT_MS") === "0" &&
      env.get("SCRIPTORIUM_DEFAULT_PROJECT_DIR") === "" && env.get("SCRIPTORIUM_GITHUB_LOGIN_SUFFIX") === "",
    ["SCRIPTORIUM_MODE", "SCRIPTORIUM_LOCK_WAIT_MS", "SCRIPTORIUM_DEFAULT_PROJECT_DIR", "SCRIPTORIUM_GITHUB_LOGIN_SUFFIX"]
      .filter((k) => !env.has(k)).join(" ") ||
      "all present",
  );
  check(
    "[inline] a pin the env already sets (legacy REPORT_VIEWER_DAY_START_HOUR) is kept, no SCRIPTORIUM_ twin",
    env.get("REPORT_VIEWER_DAY_START_HOUR") === "5" && !env.has("SCRIPTORIUM_DAY_START_HOUR") && !bothSpellings(env).length,
    bothSpellings(env).join(" "),
  );
  check(
    "[inline] no shims dir in the env: spawnProbeServer pins SCRIPTORIUM_BIN_DIR_OVERRIDE=<dir>/viewer-bin, and the server rendered its shims there",
    env.get("SCRIPTORIUM_BIN_DIR_OVERRIDE") === probeBinDir(info.dir) && !env.has("REPORT_VIEWER_BIN_DIR_OVERRIDE") &&
      fs.existsSync(path.join(probeBinDir(info.dir), "rv-signal-post")),
    `${env.get("SCRIPTORIUM_BIN_DIR_OVERRIDE")} vs ${probeBinDir(info.dir)}`,
  );
}

async function runScenario(sc) {
  const stub = sc.stub ? makeStubLaunchctl() : null;
  if (sc.race) stub.raceBootstrap();
  // `label`: the driver names it (and makes `print` find it before any bootout).
  const label = sc.label ? `local.scriptorium-probe-lg${process.pid}` : null;
  if (label) stub.setPrint(label, "/fixture/racer/LaunchAgents/racer.plist");
  const artifactDir = sc.artifacts ? tmpDir("lca") : null;
  const child = spawn(process.execPath, [CHILD, sc.mode], {
    detached: true, // its own group: the driver's signals never reach it by accident
    stdio: ["pipe", "pipe", "pipe"],
    // The stub stands in for launchctl in the fixture AND its orphan guard
    // (which inherits PATH).
    env: {
      ...FIXTURE_ENV,
      ...(stub ? { PATH: `${stub.bin}:${process.env.PATH}`, ...(label ? { RV_TEST_LAUNCHD_LABEL: label } : {}) } : {}),
      ...(artifactDir ? { PROBE_ARTIFACT_DIR: artifactDir } : {}),
    },
  });
  let out = "";
  let info = null;
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  // 'exit' can beat the last stdout chunk (a fixture that prints READY and
  // dies at once): decide only after stdout is fully read.
  const stdoutClosed = new Promise((resolve) => child.stdout.once("close", resolve));
  const ready = new Promise((resolve) => {
    const onData = (data) => {
      out += data;
      const match = /^READY (.*)$/m.exec(out);
      if (match && !info) {
        info = JSON.parse(match[1]);
        resolve(info);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (data) => (out += data));
  });
  const first = await Promise.race([
    ready,
    Promise.all([exited, stdoutClosed]).then(() => info),
    sleep(60000).then(() => null),
  ]);
  if (!first) {
    check(`[${sc.mode}] the fixture probe reached its state`, false, out.slice(-600));
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* gone */
    }
    return;
  }
  touchedDirs.add(info.dir);
  if (sc.need) {
    const before = psUnder(info.dir);
    const missing = sc.need.filter((k) => !before.some((p) => p.kind === k));
    const unwanted = (sc.none || []).filter((k) => before.some((p) => p.kind === k));
    const stopped = !sc.stopped || before.some((p) => p.kind === "server" && p.stat.startsWith("T"));
    check(
      `[${sc.mode}] before the kill: ${sc.need.join("+")} under the dir${sc.none ? `, no ${sc.none.join("/")}` : ""}${sc.stopped ? ", server stopped" : ""}`,
      !missing.length && !unwanted.length && stopped,
      kinds(before),
    );
  }
  if (sc.onReady) sc.onReady(info);
  if (sc.hookOnly) {
    const guards = psUnder(info.dir).filter((p) => p.kind === "guard");
    for (const guard of guards) process.kill(guard.pid, "SIGKILL");
    await sleep(100);
    check(
      `[${sc.mode}] its orphan guard is out of the picture (hook alone must clean up)`,
      guards.length > 0 && !guards.some((guard) => pidAlive(guard.pid)),
    );
  }
  if (sc.kill === "stdin") child.stdin.write("go\n");
  else if (sc.kill) process.kill(child.pid, sc.kill);
  // Bounded: a hook that swallowed the signal would leave the probe running.
  const exit = await Promise.race([exited, sleep(15000).then(() => null)]);
  if (!exit) {
    check(`[${sc.mode}] the probe exits`, false, `still running 15s after ${sc.kill || "its own kill"}`);
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      /* gone */
    }
    await exited;
  }
  const exitOk =
    exit !== null &&
    (sc.exit.signal ? exit.signal === sc.exit.signal : exit.code === sc.exit.code && exit.signal === null);
  check(
    `[${sc.mode}] the probe keeps its own exit status (${sc.exit.signal || `exit ${sc.exit.code}`})`,
    exitOk,
    JSON.stringify(exit),
  );
  const { left, ms } = await waitCleared(info.dir);
  check(
    `[${sc.mode}] nothing under the probe's dir survives it`,
    left.length === 0,
    left.length ? `still alive after ${ms}ms: ${left.map((p) => `${p.pid}:${p.kind}:${p.stat}`).join(" ")}` : `cleared in ${ms}ms`,
  );
  if (info.owned) {
    // The guard removes the dir right after its last sweep: allow it a moment.
    const t0 = Date.now();
    while (fs.existsSync(info.dir) && Date.now() - t0 < 2000) await sleep(100);
    check(`[${sc.mode}] the harness-owned state dir is removed`, !fs.existsSync(info.dir), leftEntries(info.dir));
  }
  if (artifactDir) {
    const saved = path.join(artifactDir, "harness-lifecycle-child");
    const names = (sub) => {
      try {
        return fs.readdirSync(path.join(saved, sub));
      } catch {
        return [];
      }
    };
    const serverLog = names("").find((name) => /^server-1-\d+\.log$/.test(name));
    const tail = serverLog ? fs.readFileSync(path.join(saved, serverLog), "utf8") : "";
    const daemonLog = info.host !== "ptyhost" || names("daemons").some((name) => /__ptyhost__[^/]+\.log$/.test(name));
    check(
      `[${sc.mode}] PROBE_ARTIFACT_DIR: the server's output tail (its listen line, at most 200 lines) and, under ptyhost, the daemon's log were saved`,
      LISTEN_LINE.test(tail) && tail.split("\n").length <= 201 && daemonLog,
      `${names("").join(" ")} | daemons: ${names("daemons").join(" ")}`,
    );
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
  if (info.aliasDir) {
    // The socket alias dir has its own registration and guard.
    const t0 = Date.now();
    while (fs.existsSync(info.aliasDir) && Date.now() - t0 < 3000) await sleep(100);
    check(`[${sc.mode}] its /tmp socket alias dir is removed too`, !fs.existsSync(info.aliasDir));
  }
  if (stub) {
    // The racer bootstraps 0.6 s after it saw the label gone: past the whole
    // teardown, so give it time to show before reading the calls.
    if (info.racerPid) await sleep(1500);
    const calls = stub.calls();
    const target = `gui/${process.getuid()}/${info.label}`;
    const bootouts = calls.filter((line) => line.startsWith("bootout "));
    check(
      `[${sc.mode}] ${sc.hookOnly ? "the exit hook" : "the orphan guard"} booted out the dir's one valid label (trimmed), before and ` +
        "again after the kill sweep, and nothing else",
      bootouts.length === 2 && bootouts.every((line) => line === `bootout ${target}`) && !leakedInvalid(calls).length,
      calls.join(" | ").slice(0, 300),
    );
    if (sc.race) {
      check(
        `[${sc.mode}]   a bootstrap that raced the first bootout's wait is booted out by the second: the label ends unloaded`,
        calls.includes(`bootstrap (raced) ${target}`) && !loadedAtEnd(calls, info.label),
        calls.join(" | ").slice(0, 300),
      );
    }
    if (info.racerPid) {
      check(
        `[${sc.mode}]   the killGroupOnExit racer was SIGKILLed before the first bootout: it never bootstrapped, the label ends unloaded`,
        !calls.some((line) => line.startsWith("bootstrap")) && !loadedAtEnd(calls, info.label) && !pidAlive(info.racerPid),
        calls.filter((line) => !line.startsWith("print ")).join(" | ").slice(0, 300),
      );
      if (pidAlive(info.racerPid)) process.kill(info.racerPid, "SIGKILL");
    }
  }
}

async function runScenarios() {
  const hasChrome = Boolean(chromePath());
  const queue = SCENARIOS.filter((sc) => !sc.chrome || hasChrome);
  if (!hasChrome) console.log("  (no Chrome: browser-guard and browser-hook skipped)");
  // Three at a time: each is an isolated server on its own port and dir.
  const workers = Array.from({ length: 3 }, async () => {
    while (queue.length) await runScenario(queue.shift());
  });
  await Promise.all(workers);
}

// ---- 3. env spellings, spaced state dir ------------------------------------
function harnessUnits() {
  // mergeEnv: a later layer wins whatever its spelling; one spelling survives.
  const a = mergeEnv({ REPORT_VIEWER_X: "a", KEEP: "k" }, { SCRIPTORIUM_X: "b" });
  check(
    "mergeEnv: a canonical later layer replaces a legacy key (one spelling survives)",
    JSON.stringify(a) === JSON.stringify({ KEEP: "k", SCRIPTORIUM_X: "b" }),
    JSON.stringify(a),
  );
  const b = mergeEnv({ SCRIPTORIUM_X: "a" }, { REPORT_VIEWER_X: "b" });
  check(
    "mergeEnv: a legacy later layer replaces a canonical key",
    JSON.stringify(b) === JSON.stringify({ REPORT_VIEWER_X: "b" }),
    JSON.stringify(b),
  );
  const c = mergeEnv({ SCRIPTORIUM_X: "a", REPORT_VIEWER_Y: "y" }, { REPORT_VIEWER_X: undefined }, null, undefined);
  check(
    "mergeEnv: undefined removes both spellings; null/undefined layers are skipped",
    JSON.stringify(c) === JSON.stringify({ REPORT_VIEWER_Y: "y" }) && !("REPORT_VIEWER_X" in c),
    JSON.stringify(c),
  );
  const base = { SCRIPTORIUM_: "bare", REPORT_VIEWER_Z: "z", PLAIN: "1" };
  const d = mergeEnv(base, { REPORT_VIEWER_: "other", PLAIN: "2" });
  check(
    "mergeEnv: a bare prefix (no suffix) and an unprefixed key are ordinary last-wins keys; inputs untouched",
    d.SCRIPTORIUM_ === "bare" && d.REPORT_VIEWER_ === "other" && d.PLAIN === "2" && d.REPORT_VIEWER_Z === "z" &&
      JSON.stringify(base) === JSON.stringify({ SCRIPTORIUM_: "bare", REPORT_VIEWER_Z: "z", PLAIN: "1" }),
    JSON.stringify(d),
  );
  // Inside ONE layer, key order never picks a spelling (process.env's order is
  // whichever the launching shell set first): equal -> the canonical one alone;
  // different -> both pass, for the server's fold to judge (the canonical value
  // wins, or an isolation key refuses to boot), never settled here by order.
  const same = mergeEnv({ REPORT_VIEWER_X: "1", SCRIPTORIUM_X: "1" });
  check(
    "mergeEnv: one layer, both spellings equal: the canonical one alone",
    JSON.stringify(same) === JSON.stringify({ SCRIPTORIUM_X: "1" }),
    JSON.stringify(same),
  );
  const fwd = mergeEnv({ SCRIPTORIUM_X: "1", REPORT_VIEWER_X: "2" });
  const rev = mergeEnv({ REPORT_VIEWER_X: "2", SCRIPTORIUM_X: "1" });
  const isPair = (env) => Object.keys(env).length === 2 && env.SCRIPTORIUM_X === "1" && env.REPORT_VIEWER_X === "2";
  check(
    "mergeEnv: one layer, both spellings different: both pass to the server's fold, in either key order",
    isPair(fwd) && isPair(rev),
    JSON.stringify([fwd, rev]),
  );
  const replaced = mergeEnv({ SCRIPTORIUM_X: "1", REPORT_VIEWER_X: "2" }, { REPORT_VIEWER_X: "3" });
  check(
    "mergeEnv: a later layer replaces such a pair with its one spelling",
    JSON.stringify(replaced) === JSON.stringify({ REPORT_VIEWER_X: "3" }),
    JSON.stringify(replaced),
  );

  // waitForProbeServer's head-line cause (probeDeathCause).
  const lockOut = "[boot] start\n[instance-lock] refused: /tmp/x/state is held by pid 4242 (started 10:00)\n";
  check(
    "probeDeathCause: a refused instance lock names the holder's pid",
    probeDeathCause(lockOut, { port: 4100 }) === " — the state dir's instance lock is held by pid 4242",
    probeDeathCause(lockOut, { port: 4100 }),
  );
  const inUse = probeDeathCause("Error: listen EADDRINUSE: address already in use", { port: 4100, siblingPids: [77] });
  check(
    "probeDeathCause: EADDRINUSE names the port and a still-running sibling",
    inUse.includes("port :4100 is already in use (EADDRINUSE)") && inUse.includes("pid 77"),
    inUse,
  );
  check(
    "probeDeathCause: an output naming neither adds nothing (a lock line on another line than its pid does not count)",
    probeDeathCause("[instance-lock] refused\nheld by pid 9\nboom", { port: 1 }) === "",
  );

  // The listen line, in either product name (1.14), or the [boot] mark.
  const listens = (text) => LISTEN_LINE.test(text);
  check(
    "LISTEN_LINE: matches 'Report viewer: http://localhost:N', 'Scriptorium: http://localhost:N' and '[boot] listening'",
    listens("Report viewer: http://localhost:3777") && listens("x\nScriptorium: http://localhost:4100\n") &&
      listens("[boot] listening on :4100"),
  );
  check(
    "LISTEN_LINE: not mid-line, not another host, not another name",
    !listens("say Scriptorium: http://localhost:1") && !listens("Scriptorium: http://example.com:1") &&
      !listens("Scriptorium2: http://localhost:1") && !listens("[boot] listening2"),
  );
}

// Runs `fn` with process.env keys set (a string) or removed (undefined), then
// restores them: a stand-in for the shell a probe runs in.
async function withProcessEnv(overrides, fn) {
  const prior = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  const apply = (entries) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(Object.entries(overrides));
  try {
    return await fn();
  } finally {
    apply(prior);
  }
}

async function envSpellings() {
  // The probe shell carries the CANONICAL spelling (SCRIPTORIUM_LEAK_SWEEP), so
  // the probe's legacy-spelled override has to replace it, not join it: a
  // composition that only spread the layers would hand the server both, and
  // its fold would refuse to boot. "" stands in safely: it differs from "0"
  // (so a surviving pair is a conflict), and if it ever won it means the
  // isolated default (off).
  const label = "bootProbeServer({env:{REPORT_VIEWER_LEAK_SWEEP:'0'}}) over an inherited canonical SCRIPTORIUM_LEAK_SWEEP boots";
  // A shell export of the shims dir (legacy spelling) the harness must replace
  // with the probe's own: a server that honored it would render shims there.
  const binRoot = tmpDir("lifecycle-bin");
  touchedDirs.add(binRoot);
  const shellBin = path.join(binRoot, "shell-bin");
  // The checkout's own shims dir, as a probe server must leave it: every entry
  // with its ctime (a rewrite of the same bytes moves it too; the real render
  // skips an unchanged file, never writing it). "absent" when there is none.
  const checkoutBin = path.join(path.resolve(SCRIPTS, ".."), ".viewer-bin");
  const snapCheckoutBin = () => {
    try {
      return fs.readdirSync(checkoutBin, { recursive: true }).map(String).sort()
        .map((f) => `${f}:${fs.lstatSync(path.join(checkoutBin, f)).ctimeMs}`).join("\n");
    } catch {
      return "absent";
    }
  };
  const checkoutBinBefore = snapCheckoutBin();
  let h = null;
  try {
    // The owner flags and the live Codex usage read (0.8 blanks them in
    // bootProbeServer's defaults), and the owner's Codex preferences (0.7c):
    // the shell exports each in one spelling or the other, and the child must
    // see neither.
    h = await withProcessEnv({
      SCRIPTORIUM_LEAK_SWEEP: "", REPORT_VIEWER_LEAK_SWEEP: undefined,
      REPORT_VIEWER_REQUESTS: "1", SCRIPTORIUM_REQUESTS: undefined,
      SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "1", REPORT_VIEWER_REVIEWS_CODEX_BYPASS: undefined,
      REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO: "1", SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: undefined,
      REPORT_VIEWER_CODEX_LIVE_USAGE: "1", SCRIPTORIUM_CODEX_LIVE_USAGE: undefined,
      REPORT_VIEWER_CODEX_EFFORT: "ultra", SCRIPTORIUM_CODEX_EFFORT: undefined,
      SCRIPTORIUM_CODEX_LEGACY_OVERRIDES: "1", REPORT_VIEWER_CODEX_LEGACY_OVERRIDES: undefined,
      REPORT_VIEWER_CODEX_MODEL: "fixture-model", SCRIPTORIUM_CODEX_MODEL: undefined,
      REPORT_VIEWER_BIN_DIR_OVERRIDE: shellBin, SCRIPTORIUM_BIN_DIR_OVERRIDE: undefined,
    }, () => bootProbeServer({ env: { REPORT_VIEWER_LEAK_SWEEP: "0" } }));
  } catch (error) {
    check(label, false, error.message.split("\n")[0]);
    return;
  }
  touchedDirs.add(h.baseDir);
  check(label, true);
  check("  unspaced: baseDir and stateDir are the same rv-probe dir", h.baseDir === h.stateDir && path.basename(h.baseDir).startsWith("rv-probe-"));
  let env = initialEnv(h.proc.pid);
  check(
    "  its initial env: the probe's REPORT_VIEWER_LEAK_SWEEP=0 alone, the wall canonical (SCRIPTORIUM_STATE_DIR, _MODE=probe), no pair",
    env.get("REPORT_VIEWER_LEAK_SWEEP") === "0" && !env.has("SCRIPTORIUM_LEAK_SWEEP") &&
      env.get("SCRIPTORIUM_STATE_DIR") === h.stateDir && !env.has("REPORT_VIEWER_STATE_DIR") &&
      env.get("SCRIPTORIUM_MODE") === "probe" && env.get("SCRIPTORIUM_WHATSAPP") === "" && !bothSpellings(env).length,
    `both spellings: ${bothSpellings(env).join(" ") || "none"}`,
  );
  // Each probe server renders its own shims (PROBE_JOBS: a sibling's boot must
  // never rewrite them), never the checkout's shared .viewer-bin.
  check(
    "  its shims dir is its own, <baseDir>/viewer-bin (SCRIPTORIUM_BIN_DIR_OVERRIDE alone, the shell's legacy export replaced), rendered at boot; h.binDir names it",
    env.get("SCRIPTORIUM_BIN_DIR_OVERRIDE") === probeBinDir(h.baseDir) && !env.has("REPORT_VIEWER_BIN_DIR_OVERRIDE") &&
      h.binDir === probeBinDir(h.baseDir) && fs.existsSync(path.join(h.binDir, "rv-signal-post")) &&
      fs.existsSync(path.join(h.binDir, "zdotdir", ".zshrc")) && !fs.existsSync(shellBin),
    `${env.get("SCRIPTORIUM_BIN_DIR_OVERRIDE")} / ${env.has("REPORT_VIEWER_BIN_DIR_OVERRIDE") ? "legacy set" : "no legacy"} / h.binDir ${h.binDir}` +
      ` / shell dir ${fs.existsSync(shellBin) ? "rendered" : "untouched"}`,
  );
  const checkoutBinAfter = snapCheckoutBin();
  check(
    "  the checkout's own .viewer-bin is untouched by the boot (no entry added or removed, none rewritten)",
    checkoutBinAfter === checkoutBinBefore,
    `${checkoutBin}: ${checkoutBinBefore === "absent" ? "absent before" : "present before"}, ${checkoutBinAfter === "absent" ? "absent" : "present"} after`,
  );
  const ownerFlags = [
    "REQUESTS", "REVIEWS_CODEX_BYPASS", "AGENT_RESUME_ASSUME_YOLO", "CODEX_LIVE_USAGE",
    "CODEX_EFFORT", "CODEX_LEGACY_OVERRIDES", "CODEX_MODEL",
  ];
  check(
    "  the owner flags, CODEX_LIVE_USAGE and the Codex preferences the shell exported (either spelling) reach it as the canonical blank alone",
    ownerFlags.every((suffix) => env.get(`SCRIPTORIUM_${suffix}`) === "" && !env.has(`REPORT_VIEWER_${suffix}`)),
    ownerFlags.map((suffix) => `${suffix}:${env.has(`SCRIPTORIUM_${suffix}`) ? "canonical" : "-"}/${env.has(`REPORT_VIEWER_${suffix}`) ? "legacy" : "-"}`).join(" "),
  );
  try {
    await h.restart({ REPORT_VIEWER_WHATSAPP: "1" });
    check("restart({REPORT_VIEWER_WHATSAPP:'1'}) over the canonical SCRIPTORIUM_WHATSAPP blank boots", true);
    env = initialEnv(h.proc.pid);
    check(
      "  the new child's initial env holds REPORT_VIEWER_WHATSAPP=1 and no SCRIPTORIUM_WHATSAPP",
      env.get("REPORT_VIEWER_WHATSAPP") === "1" && !env.has("SCRIPTORIUM_WHATSAPP") && !bothSpellings(env).length,
      `both spellings: ${bothSpellings(env).join(" ") || "none"}`,
    );
  } catch (error) {
    check("restart({REPORT_VIEWER_WHATSAPP:'1'}) over the canonical SCRIPTORIUM_WHATSAPP blank boots", false, error.message.split("\n")[0]);
  } finally {
    await h.shutdown();
  }

  // A probe that passes its own shims dir (the shim probes: their fixture
  // agents baked in) keeps it, in the spelling it used.
  const ownBin = path.join(binRoot, "own-bin");
  let own = null;
  try {
    own = await bootProbeServer({ env: { REPORT_VIEWER_BIN_DIR_OVERRIDE: ownBin } });
    touchedDirs.add(own.baseDir);
    const ownEnv = initialEnv(own.proc.pid);
    check(
      "bootProbeServer({env:{REPORT_VIEWER_BIN_DIR_OVERRIDE}}): the probe's own shims dir wins, as it spelled it, rendered there; h.binDir names it; none under its baseDir",
      ownEnv.get("REPORT_VIEWER_BIN_DIR_OVERRIDE") === ownBin && !ownEnv.has("SCRIPTORIUM_BIN_DIR_OVERRIDE") && own.binDir === ownBin &&
        fs.existsSync(path.join(ownBin, "rv-signal-post")) && !fs.existsSync(probeBinDir(own.baseDir)),
      `${ownEnv.get("REPORT_VIEWER_BIN_DIR_OVERRIDE")} / ${ownEnv.get("SCRIPTORIUM_BIN_DIR_OVERRIDE")} / h.binDir ${own.binDir}`,
    );
  } catch (error) {
    check("bootProbeServer({env:{REPORT_VIEWER_BIN_DIR_OVERRIDE}}) boots", false, error.message.split("\n")[0]);
  } finally {
    await own?.shutdown();
  }

  // The shell exports BOTH spellings of an isolation key, differently, and no
  // layer replaces them: the harness must not settle that by env order (either
  // order is tried); the pair reaches the server, whose fold refuses it as it
  // would without the harness, naming both spellings.
  for (const order of [
    ["SCRIPTORIUM_LEAK_SWEEP", "REPORT_VIEWER_LEAK_SWEEP"],
    ["REPORT_VIEWER_LEAK_SWEEP", "SCRIPTORIUM_LEAK_SWEEP"],
  ]) {
    const values = { SCRIPTORIUM_LEAK_SWEEP: "", REPORT_VIEWER_LEAK_SWEEP: "0" };
    // Delete first, then set in `order`: process.env lists keys in that order.
    let refused = null;
    try {
      const booted = await withProcessEnv({ SCRIPTORIUM_LEAK_SWEEP: undefined, REPORT_VIEWER_LEAK_SWEEP: undefined }, () =>
        withProcessEnv(Object.fromEntries(order.map((key) => [key, values[key]])), () => bootProbeServer()),
      );
      touchedDirs.add(booted.baseDir);
      await booted.shutdown();
    } catch (error) {
      refused = error;
    }
    check(
      `an inherited differing pair (${order[0]} set first), no override: the server's fold refuses the boot, naming both spellings`,
      Boolean(refused) && refused.message.includes("SCRIPTORIUM_LEAK_SWEEP vs REPORT_VIEWER_LEAK_SWEEP"),
      refused ? refused.message.split("\n")[0] : "it booted",
    );
  }
}

async function spacedStateDir() {
  const h = await bootProbeServer({ spacedStateDir: true });
  touchedDirs.add(h.baseDir);
  const aliasDir = probeSockBudget(h.stateDir).aliasDir;
  check(
    "spacedStateDir: the server's state dir is <rv-probe-x>/App Support/scriptorium",
    h.stateDir === path.join(h.baseDir, "App Support", "scriptorium") && h.stateDir.includes("App Support/scriptorium") &&
      path.basename(h.baseDir).startsWith("rv-probe-") && initialEnv(h.proc.pid).get("SCRIPTORIUM_STATE_DIR") === h.stateDir.split(" ")[0],
  );
  await h.createTerminal();
  await sleep(300);
  const before = psUnder(h.baseDir);
  check(
    "  a terminal opens: server + session host run, all named under the base dir (a space in their state paths)",
    before.some((p) => p.kind === "server") && before.some((p) => p.kind === "ptyhost") &&
      fs.existsSync(path.join(h.stateDir, "ptyhost")),
    kinds(before),
  );
  await h.kill9();
  await h.shutdown();
  const { left, ms } = await waitCleared(h.baseDir, 3000);
  check(
    "  kill9 + shutdown: no process names the base dir (processesUnder and an independent scan)",
    processesUnder([h.baseDir]).length === 0 && left.length === 0,
    left.length ? `still alive after ${ms}ms: ${left.map((p) => `${p.pid}:${p.kind}`).join(" ")}` : `cleared in ${ms}ms`,
  );
  check("  and the base dir (and any socket alias dir) is removed", !fs.existsSync(h.baseDir) && (!aliasDir || !fs.existsSync(aliasDir)));

  // The same through the environment (what a runner sets for a whole suite).
  const viaEnv = await withProcessEnv({ PROBE_SPACED_STATE: "1" }, () => bootProbeServer());
  touchedDirs.add(viaEnv.baseDir);
  check("PROBE_SPACED_STATE=1 boots a spaced harness too", viaEnv.stateDir === path.join(viaEnv.baseDir, "App Support", "scriptorium"));
  await viaEnv.shutdown();
  check("  and its shutdown removes the base dir", !fs.existsSync(viaEnv.baseDir));
}

// ---- 3b. a coverage run (5.6) -----------------------------------------------
// NODE_V8_COVERAGE set (scripts/coverage.sh): a bootProbeServer server writes
// V8 coverage there, server.js's among it, and the checkout gains no file;
// spawnProbeServer hands the name to a child whose env (a probe's own) lacks it.
const checkoutStatus = () => spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: ROOT_DIR, encoding: "utf8" }).stdout;

async function coverageRun() {
  const raw = tmpDir("lifecycle-coverage");
  touchedDirs.add(raw);
  const before = checkoutStatus();
  try {
    await withProcessEnv({ NODE_V8_COVERAGE: raw }, async () => {
      const h = await bootProbeServer();
      touchedDirs.add(h.baseDir);
      await h.shutdown();
    });
  } catch (error) {
    check("a coverage run: the probe server boots and shuts down", false, error.message.split("\n")[0]);
  }
  const serverUrl = pathToFileURL(path.join(ROOT_DIR, "server.js")).href;
  const files = fs.readdirSync(raw).filter((file) => /^coverage-.*\.json$/.test(file));
  const fromServer = files.filter((file) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(raw, file), "utf8")).result.some((script) => script.url === serverUrl);
    } catch {
      return false;
    }
  });
  check("a coverage run (NODE_V8_COVERAGE set): the probe server writes V8 coverage there, server.js's among it",
    fromServer.length > 0, `${files.length} file(s), ${fromServer.length} covering server.js`);
  const after = checkoutStatus();
  check("  and the checkout gains no file", after === before, after);

  // An explicit env without the name; the child reports what it got from a
  // NODE_OPTIONS preload and exits before server.js loads.
  const dir = tmpDir("lifecycle-coverage-inline");
  touchedDirs.add(dir);
  const seen = path.join(dir, "seen");
  const report = `import fs from "node:fs";fs.writeFileSync(${JSON.stringify(seen)},process.env.NODE_V8_COVERAGE??"(unset)");process.exit(0);`;
  const env = {
    PATH: process.env.PATH, PORT: String(await freePort()), SCRIPTORIUM_STATE_DIR: path.join(dir, "state"),
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(report)}`,
  };
  await withProcessEnv({ NODE_V8_COVERAGE: raw }, () => exited(spawnProbeServer({ dir, env, stdio: "ignore" })));
  const got = fs.existsSync(seen) ? fs.readFileSync(seen, "utf8") : null;
  check("  spawnProbeServer passes this process's NODE_V8_COVERAGE to a child whose env lacks it", got === raw, String(got));
}

// ---- 4. guard arming + sweep matching -------------------------------------
function decoy(argvTail, env = {}) {
  const proc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", ...argvTail], {
    stdio: "ignore",
    env: { PATH: process.env.PATH, ...env },
  });
  decoys.add(proc);
  return proc;
}

function runGuard(env, dir) {
  const proc = spawn(process.execPath, [GUARD, `--rv-probe-dir=${dir}`], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || "", ...env },
  });
  let stderr = "";
  proc.stderr.on("data", (data) => (stderr += data));
  const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
  return { proc, exited, stderr: () => stderr };
}

async function settles(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => null)]);
}

async function guardArming() {
  const dir = tmpDir("lifecycle-guard");
  touchedDirs.add(dir);
  const bait = decoy([`--decoy=${dir}`]);
  await sleep(300);

  const unarmed = runGuard({}, dir);
  const unarmedExit = await settles(unarmed.exited, 3000);
  check("guard without RV_PROBE_GUARD_PARENT: exits at once, inert", unarmedExit?.code === 0 && pidAlive(bait.pid));

  const nonTmp = runGuard({ RV_PROBE_GUARD_PARENT: String(process.pid) }, "/var/empty/rv-guard-never-armed");
  const nonTmpExit = await settles(nonTmp.exited, 3000);
  check(
    "guard on a dir outside the temp dir: refuses to arm, says so",
    nonTmpExit?.code === 0 && /not armed/.test(nonTmp.stderr()),
    nonTmp.stderr().trim(),
  );

  // A live pid that is not the guard's parent: not spawned by it, stays inert.
  const strangerPid = decoy(["--stranger"]).pid;
  const stranger = runGuard({ RV_PROBE_GUARD_PARENT: String(strangerPid) }, dir);
  const strangerExit = await settles(stranger.exited, 3000);
  check(
    "guard whose named parent is alive but not its parent: inert",
    strangerExit?.code === 0 && pidAlive(bait.pid),
  );

  const armed = runGuard({ RV_PROBE_GUARD_PARENT: String(process.pid) }, dir);
  await sleep(800);
  check("armed guard never fires while its probe lives", armed.proc.exitCode === null && pidAlive(bait.pid));
  armed.proc.kill("SIGKILL");
  await armed.exited;

  // The spawner died before the guard loaded (a probe killed ~0-40ms after
  // spawning it): the named pid is gone, so it sweeps at once.
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => gone.once("exit", resolve));
  const orphaned = runGuard({ RV_PROBE_GUARD_PARENT: String(gone.pid) }, dir);
  const orphanedExit = await settles(orphaned.exited, 5000);
  await sleep(200);
  check("guard whose spawner is already gone at load: sweeps the dir", orphanedExit?.code === 0 && !pidAlive(bait.pid));
}

async function sweepMatching() {
  const dir = tmpDir("lifecycle-sweep");
  touchedDirs.add(dir);
  check("isSweepableDir: a mkdtemp dir under os.tmpdir()", isSweepableDir(dir));
  check("isSweepableDir: refuses os.tmpdir() itself", !isSweepableDir(os.tmpdir()));
  check("isSweepableDir: refuses a nested dir", !isSweepableDir(path.join(dir, "state")));
  check("isSweepableDir: refuses a relative path", !isSweepableDir(path.basename(dir)));
  check("isSweepableDir: refuses the checkout", !isSweepableDir(path.resolve(SCRIPTS, "..")));
  // The ptyhost socket alias dir (Phase 0 increment 0.6) lives in /tmp, outside
  // os.tmpdir(): admitted by its exact shape, for this uid only, never nested,
  // and never as a symlink someone planted in the shared /tmp.
  const uid = process.getuid();
  check("isSweepableDir: admits this uid's /tmp/ptysock-<uid>-<12 hex>", isSweepableDir(`/tmp/ptysock-${uid}-0123456789ab`));
  check("isSweepableDir: refuses another uid's socket alias dir", !isSweepableDir(`/tmp/ptysock-${uid + 1}-0123456789ab`));
  check(
    "isSweepableDir: refuses a misshapen or nested socket alias path",
    !isSweepableDir(`/tmp/ptysock-${uid}-0123456789a`) && !isSweepableDir(`/tmp/ptysock-${uid}-0123456789ab/ptyhost`) &&
      !isSweepableDir("/tmp"),
  );
  {
    const planted = `/tmp/ptysock-${uid}-${Date.now().toString(16).padStart(12, "0").slice(-12)}`;
    fs.symlinkSync(os.homedir(), planted);
    try {
      check("isSweepableDir: refuses a socket alias dir that is a symlink", !isSweepableDir(planted));
    } finally {
      fs.unlinkSync(planted);
    }
  }
  const inside = decoy([`--state=${path.join(dir, "state")}`]);
  const sibling = decoy([`--state=${dir}Z`]);
  const envOnly = decoy(["--env-only"], { REPORT_VIEWER_STATE_DIR: dir });
  await sleep(400);
  const found = new Set(processesUnder([dir]));
  check("sweep matches a process naming a path inside the dir", found.has(inside.pid));
  check("sweep ignores a sibling whose name only starts with the dir's", !found.has(sibling.pid));
  check("sweep matches a process whose only link is its env", found.has(envOnly.pid));
  check("sweep of a non-temp dir matches nothing", processesUnder(["/"]).length === 0);

  // A terminal's shell: a /bin/zsh whose only link to the dir is its env
  // (ZDOTDIR), the child of a host that names the dir. macOS `ps -E` hides a
  // platform binary's env, so pkill -f and the env match miss it; the sweep
  // reaches it as the host's child (descendants), and the until-quiet sweep
  // takes both.
  const host = spawn(
    process.execPath,
    ["-e", "const c=require('child_process').spawn('/bin/zsh',['-fc','sleep 30; :'],{stdio:'ignore'});process.stdout.write(c.pid+'\\n');setInterval(()=>{},1000)", "--", `--host=${dir}`],
    { stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, ZDOTDIR: path.join(dir, "viewer-bin", "zdotdir") } },
  );
  decoys.add(host);
  const zshPid = await new Promise((resolve) => {
    let buf = "";
    host.stdout.on("data", (data) => {
      buf += data;
      if (buf.includes("\n")) resolve(Number(buf.trim()));
    });
    host.once("exit", () => resolve(0));
  });
  await sleep(300);
  const withKids = new Set(processesUnder([dir], { descendants: true }));
  const argvEnvOnly = new Set(processesUnder([dir]));
  check(
    "sweep with descendants reaches a /bin/zsh whose only link is its env, as its host's child",
    zshPid > 0 && withKids.has(host.pid) && withKids.has(zshPid),
    `zsh ${zshPid}: argv/env match ${argvEnvOnly.has(zshPid) ? "sees" : "misses"} it (ps -E), descendants ${withKids.has(zshPid) ? "reach" : "miss"} it`,
  );
  killProcessesUnderUntilQuiet([dir], { signal: "SIGKILL" });
  const t0 = Date.now();
  while ((pidAlive(zshPid) || pidAlive(host.pid)) && Date.now() - t0 < 3000) await sleep(100);
  check("the until-quiet sweep kills that shell with its host", zshPid > 0 && !pidAlive(zshPid) && !pidAlive(host.pid));

  // The sweeper's own ancestors are never matched nor expanded: a grandparent
  // naming the dir, and its other child, outlive a sweep run below it (a
  // shell above a probe may carry the dir in a command line).
  const sweeper = path.join(dir, "sweeper.mjs");
  fs.writeFileSync(
    sweeper,
    `import { processesUnder } from ${JSON.stringify(pathToFileURL(SWEEP).href)};\n` +
      "process.stdout.write(JSON.stringify(processesUnder([process.argv[2]], { descendants: true })));\n",
  );
  const grand = path.join(dir, "grand.cjs");
  fs.writeFileSync(
    grand,
    [
      "const cp = require('child_process');",
      // Its other children: one naming nothing, one naming the dir (a match of its own: the control).
      "const live = ['-e', 'setTimeout(() => {}, 20000)'];",
      "const sib = cp.spawn(process.execPath, live, { stdio: 'ignore' });",
      "const named = cp.spawn(process.execPath, [...live, '--', '--named=' + process.argv[3]], { stdio: 'ignore' });",
      // sh stays the sweeper's parent (`; :` keeps it from exec'ing node).
      "const r = cp.spawnSync('/bin/sh', ['-c', '\"$0\" \"$1\" \"$2\"; :', process.execPath, process.argv[2], process.argv[3]], { encoding: 'utf8' });",
      "process.stdout.write(JSON.stringify({ found: JSON.parse(r.stdout || 'null'), grand: process.pid, parent: r.pid, sibling: sib.pid, named: named.pid, err: r.stderr }));",
      "sib.kill('SIGKILL');",
      "named.kill('SIGKILL');",
    ].join("\n"),
  );
  // TMPDIR: the sweeper must see the dir as a direct child of its os.tmpdir().
  const chain = spawnSync(process.execPath, [grand, sweeper, dir], {
    encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() },
  });
  let seenBySweeper = null;
  try {
    seenBySweeper = JSON.parse(chain.stdout);
  } catch {
    /* reported below */
  }
  check(
    "a sweep never matches or expands its own ancestors: its grandparent naming the dir, its parent and their other child are spared (a process naming the dir beside them is found)",
    Array.isArray(seenBySweeper?.found) && seenBySweeper.found.includes(seenBySweeper.named) &&
      ![seenBySweeper.grand, seenBySweeper.parent, seenBySweeper.sibling].some((pid) => seenBySweeper.found.includes(pid)),
    (chain.stdout || chain.stderr || "").slice(0, 300),
  );
}

// ---- 5. launchd teardown (bootoutProbeLaunchdJobs) ------------------------
// Runs the teardown in a child node process whose PATH starts with the stub:
// the real launchctl is never reached.
function bootoutInChild(stub, dirs, { waitMs, timeoutMs = 30000 } = {}) {
  const code = [
    `import { bootoutProbeLaunchdJobs } from ${JSON.stringify(pathToFileURL(SWEEP).href)};`,
    "const t0 = Date.now();",
    "const opts = process.env.RV_LAUNCHD_WAIT_MS ? { waitMs: Number(process.env.RV_LAUNCHD_WAIT_MS) } : {};",
    "const bootedOut = bootoutProbeLaunchdJobs(JSON.parse(process.env.RV_LAUNCHD_DIRS), opts);",
    "process.stdout.write(JSON.stringify({ bootedOut, ms: Date.now() - t0 }));",
  ].join("\n");
  const env = { PATH: `${stub.bin}:${process.env.PATH}`, RV_LAUNCHD_DIRS: JSON.stringify(dirs) };
  if (waitMs !== undefined) env.RV_LAUNCHD_WAIT_MS = String(waitMs);
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: timeoutMs, env });
  try {
    return { ...JSON.parse(res.stdout), stderr: res.stderr || "" };
  } catch {
    const why = res.error ? `${res.error.code || res.error.message} after ${timeoutMs}ms` : (res.stderr || "").slice(-300);
    return { bootedOut: null, ms: null, stderr: res.stderr || "", error: why };
  }
}

function launchdTeardown() {
  if (process.platform !== "darwin") {
    console.log("  (not macOS: launchd teardown checks skipped)");
    return;
  }
  const uid = process.getuid();
  const stub = makeStubLaunchctl();
  const mk = (kind) => {
    const dir = tmpDir(kind);
    touchedDirs.add(dir);
    return dir;
  };

  // An ordinary probe dir (no labels file) pays nothing: not even a listing.
  const plain = mk("lifecycle-nolabels");
  const none = bootoutInChild(stub, [plain]);
  check(
    "launchd teardown: a dir WITHOUT .launchd-labels makes no launchctl call at all",
    Array.isArray(none.bootedOut) && none.bootedOut.length === 0 && stub.calls().length === 0,
    none.error || stub.calls().join(" | "),
  );

  const swept = mk("lifecycle-launchd");
  const other = mk("lifecycle-launchd-other"); // exists, not swept: a parallel run's
  const gone = path.join(os.tmpdir(), `rv-lifecycle-launchd-gone-${process.pid}-${Date.now()}`); // never created
  fs.writeFileSync(
    path.join(swept, ".launchd-labels"),
    ["  local.scriptorium-probe-fromfile\r", ...INVALID_LABEL_LINES, ""].join("\n"),
  );
  stub.setList([
    "local.scriptorium-probe-fromfile",
    "local.scriptorium-probe-insweep",
    "local.scriptorium-probe-leakgone",
    "local.scriptorium-probe-concurrent",
    "local.scriptorium-probe-elsewhere",
    "com.example.inswept",
  ]);
  stub.setPrint("local.scriptorium-probe-fromfile", path.join(swept, "LaunchAgents", "local.scriptorium-probe-fromfile.plist"));
  stub.setPrint("local.scriptorium-probe-insweep", path.join(swept, "agents", "insweep.plist"));
  stub.setPrint("local.scriptorium-probe-leakgone", path.join(gone, "LaunchAgents", "leakgone.plist"));
  stub.setPrint("local.scriptorium-probe-concurrent", path.join(other, "LaunchAgents", "concurrent.plist"));
  stub.setPrint("local.scriptorium-probe-elsewhere", "/Users/ada/Library/LaunchAgents/local.scriptorium-probe-elsewhere.plist", {
    stdoutPath: path.join(swept, "elsewhere.log"),
  });
  stub.setPrint("com.example.inswept", path.join(swept, "com.example.inswept.plist"));

  const res = bootoutInChild(stub, [swept]);
  const calls = stub.calls();
  const bootouts = calls.filter((line) => line.startsWith("bootout ")).map((line) => line.slice("bootout ".length));
  const want = ["fromfile", "insweep", "leakgone"].map((x) => `gui/${uid}/local.scriptorium-probe-${x}`);
  check(
    "launchd teardown: boots out the labels file's valid label (trimmed), a loaded probe job under the swept dir, and one whose temp dir is gone",
    JSON.stringify([...bootouts].sort()) === JSON.stringify(want.sort()) &&
      JSON.stringify([...(res.bootedOut || [])].sort()) ===
        JSON.stringify(["fromfile", "insweep", "leakgone"].map((x) => `local.scriptorium-probe-${x}`).sort()),
    res.error || bootouts.join(" "),
  );
  check(
    "  an invalid labels-file line never reaches launchctl (other service, ; command, ../, uppercase, empty suffix, a target)",
    leakedInvalid(calls).length === 0,
    leakedInvalid(calls).join(" | "),
  );
  check(
    "  never a probe job whose plist is in an EXISTING temp dir not being swept, or outside the temp dir (a stdout path under the dir does not count)",
    calls.includes(`print gui/${uid}/local.scriptorium-probe-concurrent`) &&
      calls.includes(`print gui/${uid}/local.scriptorium-probe-elsewhere`) &&
      !bootouts.some((t) => /concurrent|elsewhere/.test(t)),
    bootouts.join(" "),
  );
  check("  a loaded job whose label is not probe-shaped is never even printed", !calls.some((line) => line.includes("com.example")));
  const lastBootout = Math.max(...want.map((t) => calls.indexOf(`bootout ${t}`)));
  check(
    "  then waits until `launchctl print` fails for each (bounded, not the full 10s)",
    want.every((t) => calls.lastIndexOf(`print ${t}`) > lastBootout) && typeof res.ms === "number" && res.ms < 5000,
    `${res.ms}ms`,
  );

  // A labels file that is not a small regular file is never read: a FIFO would
  // block the synchronous exit hook forever (no writer), an oversized file is not
  // a labels file. Each still counts as present (something was written there).
  stub.reset();
  const fifoDir = mk("lifecycle-launchd-fifo");
  execFileSync("mkfifo", [path.join(fifoDir, ".launchd-labels")]);
  const bigDir = mk("lifecycle-launchd-big");
  fs.writeFileSync(path.join(bigDir, ".launchd-labels"), `local.scriptorium-probe-big\n${"#".repeat(70 * 1024)}\n`);
  const odd = bootoutInChild(stub, [fifoDir, bigDir], { timeoutMs: 15000 });
  const oddCalls = stub.calls();
  check(
    "launchd teardown: a FIFO or an oversized .launchd-labels is never read (no hang, its label never booted), yet counts as present",
    Array.isArray(odd.bootedOut) && odd.bootedOut.length === 0 && oddCalls.includes("list") &&
      !oddCalls.some((line) => line.includes("probe-big")),
    odd.error || `${odd.ms}ms: ${oddCalls.join(" | ")}`,
  );

  // A launchctl that never answers: the WHOLE teardown (listing, bootouts and
  // the wait) shares one budget, and a timed-out call proves nothing.
  stub.reset();
  const hungDir = mk("lifecycle-launchd-hung");
  fs.writeFileSync(path.join(hungDir, ".launchd-labels"), "local.scriptorium-probe-hunga\nlocal.scriptorium-probe-hungb\n");
  const names = (text) => /local\.scriptorium-probe-hunga\b/.test(text) && /local\.scriptorium-probe-hungb\b/.test(text);
  stub.hang(["*"]);
  const hung = bootoutInChild(stub, [hungDir], { waitMs: 1500 });
  check(
    "launchd teardown: a launchctl that never answers holds it no longer than its whole budget (1.5s here; every call counts, not just the wait)",
    typeof hung.ms === "number" && hung.ms < 3000 && Array.isArray(hung.bootedOut) && hung.bootedOut.length === 0,
    hung.error || `${hung.ms}ms, bootedOut ${JSON.stringify(hung.bootedOut)}`,
  );
  check("  and stderr names each label it could not confirm gone", names(hung.stderr), hung.stderr.trim().slice(0, 200));
  stub.reset();
  stub.hang(["print"]);
  const printHung = bootoutInChild(stub, [hungDir], { waitMs: 1500 });
  check(
    "  a `print` that times out never counts as gone: both bootouts ran, and the warning still names both",
    JSON.stringify([...(printHung.bootedOut || [])].sort()) ===
      JSON.stringify(["local.scriptorium-probe-hunga", "local.scriptorium-probe-hungb"]) &&
      names(printHung.stderr) && typeof printHung.ms === "number" && printHung.ms < 3000,
    printHung.error || `${printHung.ms}ms, bootedOut ${JSON.stringify(printHung.bootedOut)}, stderr ${printHung.stderr.trim().slice(0, 160)}`,
  );
}

// A harness's own teardowns (fixture modes, each with a stub launchctl first on
// its PATH): shutdown() and the failed-boot path both boot the base dir's
// labelled job out, then reap the dir.
function runFixtureToExit(mode, stub, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, mode], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...FIXTURE_ENV, PATH: `${stub.bin}:${process.env.PATH}` },
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const ready = /^READY (\{.*\})$/m.exec(out);
      let info = null;
      try {
        info = ready ? JSON.parse(ready[1]) : null;
      } catch {
        info = null;
      }
      resolve({ info, code, signal, tail: out.slice(-300) });
    });
  });
}

async function launchdHarnessTeardowns() {
  if (process.platform !== "darwin") return;
  const uid = process.getuid();
  await Promise.all(
    [
      ["launchd-shutdown", "harness shutdown()"],
      ["launchd-bootfail", "a failed boot"],
    ].map(async ([mode, what]) => {
      const stub = makeStubLaunchctl();
      const { info, code, signal, tail } = await runFixtureToExit(mode, stub);
      if (info?.dir) touchedDirs.add(info.dir);
      const calls = stub.calls();
      check(
        `[${mode}] ${what} boots the base dir's .launchd-labels job out`,
        code === 0 && Boolean(info?.dir) && (mode !== "launchd-bootfail" || info.threw) &&
          calls.includes(`bootout gui/${uid}/${info.label}`),
        info ? calls.join(" | ").slice(0, 300) : `no READY (exit ${code ?? signal}): ${tail}`,
      );
      if (!info?.dir) return;
      const { left } = await waitCleared(info.dir, 3000);
      check(`[${mode}]   then reaps the dir: removed, nothing names it`, !fs.existsSync(info.dir) && left.length === 0, kinds(left));
    }),
  );
}

// ---- 6. the secrets seed (prepareProbeSecrets) ----------------------------
const seedValue = (tag) => `lin_api_seedwallfixture${tag}`;

async function secretsSeedWall() {
  const dir = tmpDir("lifecycle-seed");
  const outside = tmpDir("lifecycle-seed-out");
  touchedDirs.add(dir);
  touchedDirs.add(outside);
  const linkOut = path.join(dir, "link-out");
  fs.symlinkSync(outside, linkOut);
  const inside = path.join(dir, "state");
  // Explicit envs only, never process.env, and a free PORT: a wall that let a
  // case through would spawn an isolated server, never one on :3777.
  const base = { PATH: process.env.PATH, PORT: String(await freePort()) };
  const seed = { "linear.apiKey": seedValue("a") };
  const refusal = /refusing to seed secrets\.json/;
  for (const [label, env, secrets, message] of [
    ["no state dir in its env", base, seed, refusal],
    ["SCRIPTORIUM_STATE_DIR outside the probe's dir", { ...base, SCRIPTORIUM_STATE_DIR: outside }, seed, refusal],
    ["REPORT_VIEWER_STATE_DIR outside the probe's dir", { ...base, REPORT_VIEWER_STATE_DIR: outside }, seed, refusal],
    ["a state dir through a symlink inside the probe's dir that points out", { ...base, SCRIPTORIUM_STATE_DIR: linkOut }, seed, refusal],
    ["an unknown key", { ...base, SCRIPTORIUM_STATE_DIR: inside }, { "linear.apiKeyz": seedValue("b") }, /unknown secret key/],
    ["a field on a key other than google.refreshToken", { ...base, SCRIPTORIUM_STATE_DIR: inside },
      { "linear.apiKey": { value: seedValue("c"), email: "pat.fixture@example.test" } }, /takes no field email/],
  ]) {
    let error = null;
    let child = null;
    try {
      child = spawnProbeServer({ dir, env, secrets, stdio: "ignore" });
    } catch (caught) {
      error = caught;
    }
    if (child) child.kill("SIGKILL");
    const left = psUnder(dir);
    check(
      `spawnProbeServer({secrets}) with ${label} throws, writes nothing and spawns nothing`,
      !child && message.test(error?.message || "") && fs.readdirSync(outside).length === 0 && !fs.existsSync(inside) && left.length === 0,
      child ? "it spawned a server" : `${error ? error.message.slice(0, 120) : "no throw"}; outside: ${fs.readdirSync(outside).length} entries; ${kinds(left) || "no process"}`,
    );
    if (child) await waitCleared(dir, 3000);
  }

  // Only a call that passes `secrets` seeds: a plain restart keeps what a
  // Connect wrote over the seed, a restart that passes it replaces the file.
  let h = null;
  try {
    h = await bootProbeServer({ secrets: { "linear.apiKey": seedValue("one") } });
    touchedDirs.add(h.baseDir);
    const stored = () => JSON.parse(fs.readFileSync(h.secretsFile, "utf8")).secrets?.["linear.apiKey"] || {};
    check(
      "bootProbeServer({secrets}) seeds secrets.json (source probe, 0600)",
      stored().value === seedValue("one") && stored().source === "probe" && (fs.statSync(h.secretsFile).mode & 0o777) === 0o600,
    );
    // What a Connect leaves: its own entry, written while the server runs.
    const connected = `${JSON.stringify({
      version: 1,
      secrets: { "linear.apiKey": { value: seedValue("two"), setAt: new Date().toISOString(), source: "connect" } },
    }, null, 2)}\n`;
    fs.writeFileSync(h.secretsFile, connected, { mode: 0o600 });
    await h.restart({});
    check("  a plain restart keeps what a Connect wrote (secrets.json byte-identical)", fs.readFileSync(h.secretsFile, "utf8") === connected);
    await h.restart({}, { secrets: { "linear.apiKey": seedValue("three") } });
    check("  restart({}, {secrets}) replaces it with the new seed", stored().value === seedValue("three") && stored().source === "probe");
  } catch (error) {
    check("the seeded harness boots and restarts", false, error.message.split("\n")[0]);
  } finally {
    await h?.shutdown();
  }
}

// ---- 7. the settings seed (prepareProbeSettings) --------------------------
const exited = (child) =>
  child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", resolve));

async function settingsSeedWall() {
  const dir = tmpDir("lifecycle-sseed");
  const outside = tmpDir("lifecycle-sseed-out");
  touchedDirs.add(dir);
  touchedDirs.add(outside);
  const linkOut = path.join(dir, "link-out");
  fs.symlinkSync(outside, linkOut);
  const inside = path.join(dir, "state");
  // Explicit envs only, never process.env, and a free PORT (as the secrets wall).
  const base = { PATH: process.env.PATH, PORT: String(await freePort()) };
  // With a valid budgets.preset, as a boot leaves a file that has one unwritten
  // (5.13: commitBoot records a missing one).
  const custom = { version: 1, features: { tasks: true }, migratedFrom: "probe-fixture", budgets: { preset: "default", rule: "probe-fixture" } };
  const refusal = /refusing to seed settings\.json/;
  for (const [label, env, opts, message] of [
    ["no state dir in its env", base, { settings: custom }, refusal],
    ["SCRIPTORIUM_STATE_DIR outside the probe's dir", { ...base, SCRIPTORIUM_STATE_DIR: outside }, { settings: custom }, refusal],
    ["REPORT_VIEWER_STATE_DIR outside the probe's dir", { ...base, REPORT_VIEWER_STATE_DIR: outside }, { settings: custom }, refusal],
    ["a state dir through a symlink inside the probe's dir that points out", { ...base, SCRIPTORIUM_STATE_DIR: linkOut }, { settings: custom }, refusal],
    ["a non-object", { ...base, SCRIPTORIUM_STATE_DIR: inside }, { settings: [custom] }, /settings\.json object/],
    ["a valid `secrets` beside a refused `settings`", { ...base, SCRIPTORIUM_STATE_DIR: inside },
      { secrets: { "linear.apiKey": seedValue("s") }, settings: "on" }, /settings\.json object/],
  ]) {
    let error = null;
    let child = null;
    try {
      child = spawnProbeServer({ dir, env, ...opts, stdio: "ignore" });
    } catch (caught) {
      error = caught;
    }
    if (child) child.kill("SIGKILL");
    const left = psUnder(dir);
    check(
      `spawnProbeServer({settings}) with ${label} throws, writes nothing and spawns nothing`,
      !child && message.test(error?.message || "") && fs.readdirSync(outside).length === 0 && !fs.existsSync(inside) && left.length === 0,
      child ? "it spawned a server" : `${error ? error.message.slice(0, 120) : "no throw"}; outside: ${fs.readdirSync(outside).length} entries; ${kinds(left) || "no process"}`,
    );
    if (child) await waitCleared(dir, 3000);
  }

  // The default seed never throws: it skips a state dir outside the probe's
  // dir. Each child dies by SIGKILL before server.js loads (a NODE_OPTIONS
  // preload), so whatever lands outside is the seed's. No case without a state
  // dir: that child would be a server on the default state dir if the preload
  // ever failed.
  for (const [label, env] of [
    ["SCRIPTORIUM_STATE_DIR outside the probe's dir", { ...base, SCRIPTORIUM_STATE_DIR: outside }],
    ["REPORT_VIEWER_STATE_DIR outside the probe's dir", { ...base, REPORT_VIEWER_STATE_DIR: outside }],
    ["a state dir through a symlink that points out", { ...base, SCRIPTORIUM_STATE_DIR: linkOut }],
  ]) {
    let error = null;
    let child = null;
    try {
      child = spawnProbeServer({ dir, env: { ...env, NODE_OPTIONS: DIE_BY_SIGNAL }, stdio: "ignore" });
      await exited(child);
    } catch (caught) {
      error = caught;
    }
    check(
      `  the default seed with ${label} writes nothing there (and does not throw)`,
      !error && child?.signalCode === "SIGKILL" && fs.readdirSync(outside).length === 0,
      error ? error.message.slice(0, 120) : `outside: ${fs.readdirSync(outside).join(",") || "empty"}; child ${child?.signalCode || child?.exitCode}`,
    );
  }

  const stored = (file) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  let h = null;
  try {
    h = await bootProbeServer();
    touchedDirs.add(h.baseDir);
    const config = await (await fetch(`http://127.0.0.1:${h.port}/api/config`)).json();
    check(
      "bootProbeServer() boots on PROBE_DEFAULT_SETTINGS (0600; firstRun false, the four integrations on)",
      stored(h.settingsFile) === `${JSON.stringify(PROBE_DEFAULT_SETTINGS, null, 2)}\n` &&
        (fs.statSync(h.settingsFile).mode & 0o777) === 0o600 &&
        config.firstRun === false &&
        ["slack", "linear", "gmail", "gcal"].every((id) => config.integrations?.[id]?.enabled === true),
      `firstRun ${config.firstRun}; integrations ${JSON.stringify(config.integrations || null).slice(0, 160)}`,
    );
    check("  and the server reads it as the probe's (its boot line names probe-lib)", /\[settings\] probe-lib firstRun=false/.test(h.logs()));

    // A live server's state dir: an explicit seed throws, the default skips.
    const live = { ...base, PORT: String(await freePort()), SCRIPTORIUM_STATE_DIR: h.stateDir };
    const before = stored(h.settingsFile);
    let error = null;
    try {
      spawnProbeServer({ dir: h.baseDir, env: live, settings: custom, stdio: "ignore" });
    } catch (caught) {
      error = caught;
    }
    check(
      "  spawnProbeServer({settings}) on a state dir a live probe server uses throws, settings.json untouched",
      /still running/.test(error?.message || "") && stored(h.settingsFile) === before,
      error ? error.message.slice(0, 120) : "no throw",
    );
    fs.rmSync(h.settingsFile);
    error = null;
    try {
      await exited(spawnProbeServer({ dir: h.baseDir, env: { ...live, NODE_OPTIONS: DIE_BY_SIGNAL }, stdio: "ignore" }));
    } catch (caught) {
      error = caught;
    }
    check("  the default seed skips a state dir a live probe server uses", !error && stored(h.settingsFile) === null, error?.message.slice(0, 120));

    // What a PATCH leaves: the running server writes its in-memory settings
    // with the change. A plain restart keeps it.
    const res = await fetch(`http://127.0.0.1:${h.port}/api/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "integrations.slack.enabled": false }),
    });
    const deadline = Date.now() + 5000;
    while (stored(h.settingsFile) === null && Date.now() < deadline) await sleep(100);
    const patched = stored(h.settingsFile);
    check(
      "  a PATCH writes settings.json (slack off)",
      res.status === 200 && JSON.parse(patched || "{}").integrations?.slack?.enabled === false,
      `PATCH ${res.status}; file ${patched === null ? "missing" : "present"}`,
    );
    await h.restart({});
    check("  a plain restart keeps what the PATCH wrote (settings.json byte-identical)", stored(h.settingsFile) === patched);
    await h.restart({}, { settings: custom });
    check(
      "  restart({}, {settings}) replaces it with exactly that object (0600)",
      stored(h.settingsFile) === `${JSON.stringify(custom, null, 2)}\n` && (fs.statSync(h.settingsFile).mode & 0o777) === 0o600,
    );
    await h.stop();
    fs.rmSync(h.settingsFile);
    await h.start({}, { settings: null });
    const created = JSON.parse(stored(h.settingsFile) || "{}").migratedFrom;
    check(
      "  start({}, {settings: null}) seeds nothing: the server creates its own",
      created === "adopt-current" || created === "first-run",
      `migratedFrom ${created}`,
    );
  } catch (error) {
    check("the settings-seeded harness boots and restarts", false, error.message.split("\n")[0]);
  } finally {
    await h?.shutdown();
  }
}

// ---- run ------------------------------------------------------------------
console.log("\nprobe-harness-lifecycle: probe-lib fault paths");
try {
  await survivorOnPort();
  await signalDeathFailsFast();
  await kill9ThenStart();
  harnessUnits();
  await envSpellings();
  await spacedStateDir();
  await coverageRun();
  await secretsSeedWall();
  await settingsSeedWall();
  await runScenarios();
  await guardArming();
  await sweepMatching();
  launchdTeardown();
  await launchdHarnessTeardowns();
} catch (error) {
  check("probe completed without a harness error", false, error.stack || error.message);
} finally {
  for (const proc of decoys) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  // Backstop, scoped to this run's own temp dirs only (each is a direct child
  // of os.tmpdir() that this run or its fixture probes created).
  for (const dir of touchedDirs) {
    if (!isSweepableDir(dir)) continue;
    for (const p of psUnder(dir)) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
finish("probe-harness-lifecycle");
