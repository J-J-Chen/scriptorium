// Integration probe for scripts/service.sh (phase 1 increment 1.5b): a REAL
// launchd job in this user's gui domain, under a probe label, never the live
// one. macOS only; run by name (`node scripts/probe-service-install.mjs`), in
// no runner, one run at a time: it refuses to start while any
// local.scriptorium-probe-* job is loaded (another run, or a crashed run's
// residue to clean first).
//
// Live safety, three layers on every service.sh/server.sh call:
//   - the label: local.scriptorium-probe-<hex>, made here (never from
//     service-env or .env.local), checked against the probe shape before each
//     launchctl call, passed as --label wherever the command takes one;
//   - the env: `env -i` with HOME=<root>/home (the plist lives under the root,
//     never in ~/Library/LaunchAgents, so launchd never loads it at login),
//     PATH=<guard dir>:<PATH>, SCRIPTORIUM_SERVICE_LABEL=<label> and
//     SCRIPTORIUM_ENV_FILES=/dev/null (no .env.local: its label line is the
//     owner's);
//   - the guard: a `launchctl` first on PATH (this process's PATH too, so
//     probe-lib's teardown goes through it) that passes on, argv unchanged,
//     only `list` with no arguments and print/bootout/kickstart/bootstrap of a
//     probe label in this user's gui domain (bootstrap: the plist's file name
//     AND its Label), and refuses anything else with exit 97 before launchd
//     sees it. Its self-test runs first, against a recorder its
//     GUARD_REAL_LAUNCHCTL names (proven to be the exec target before any live
//     label is tried), so the owner's label never reaches the real launchctl.
//
// The job: service.sh install --label <L> --port <free> --state-dir
// "<root>/App Support/s" --no-keepalive, with the --env set that keeps a
// primary off live data (launchd runs it as SCRIPTORIUM_MODE=primary under the
// real HOME): no env files, no leak sweep, the Requests worktrees root, the
// Slack Connect file and the agent shim dir under the root, and the Requests
// console on, as the owner's plist runs it (the Restart under test is core's
// POST /api/server/restart, mounted either way). Then:
//   - the plist under <root>/home, 0600, marked; launchd loaded it from there;
//     install took the bootId only from the job itself (the state dir's lock,
//     launchd's pid); /api/config answers as primary; its sockets bind through
//     the /tmp alias dir;
//   - Restart as same-origin JSON -> a new bootId (the route finds no plist
//     under the real HOME and preflights with its own node; kickstart -k
//     restarts the probe label);
//   - server.sh status (env -i, no --label) reads the plist's port and state
//     dir, names the generator, the label's pid holds the lock;
//   - a key PlistBuddy adds -> service.sh reload -> a new bootId and the key in
//     `launchctl print`; service.sh logs answers;
//   - service.sh uninstall -> no plist, `launchctl print` fails.
//
// Teardown: the root (an rv-svc- dir directly under os.tmpdir()) is
// registered with reapOnExit, and its .launchd-labels names the label before
// install, so probe-lib's exit/signal hook and the orphan guard boot the job
// out (and wait until launchd let go) before their pkill, even after a crash,
// and again after it (a bootstrap that raced the first bootout's wait). Every
// script runs detached (no Ctrl-C reaches it) and killGroupOnExit: on
// exit/SIGINT/SIGTERM its group dies before the first bootout, so a reload
// waiting for the label to go never loads it again behind the teardown. The
// state dir is past the socket budget, so the job binds its terminal sockets
// through /tmp/ptysock-<uid>-<hash> (probeSockBudget), registered too. The
// normal end does the same by hand: kill any script still running, bootout,
// wait, pkill -f <root> and the alias dir, bootout again, rm -rf both; then no
// probe-shaped job may be listed and nothing may name either.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  check as record,
  finish,
  freePort,
  killGroupOnExit,
  probeSockBudget,
  reapOnExit,
  requireNeeds,
  sleep,
  stateTokenHeaders,
  tmpDir,
} from "./probe-lib.mjs";
import { LAUNCHD_LABELS_FILE, PROBE_LAUNCHD_LABEL } from "./probe-sweep.mjs";

requireNeeds(["macos"]);

// A pass is one line; the detail prints only for a failure.
const check = (name, ok, detail = "") => record(name, ok, ok ? "" : detail);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UID = process.getuid();
const DOMAIN = `gui/${UID}`;
const LABEL_SHAPE = /^local\.scriptorium-probe-[a-z0-9]+$/;
// A live label (config.js DEFAULT_SERVICE_LABEL, what an install runs unless it
// names its own; a prefix of the probe shape): only ever handed to the guard's
// self-test, whose exec target is then a recorder.
const LIVE_LABEL = "local.scriptorium";
// GUARD_REAL_LAUNCHCTL is the self-test's seam alone: never inherited.
delete process.env.GUARD_REAL_LAUNCHCTL;
const REAL_PATH = process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";

const LABEL = `local.scriptorium-probe-${randomBytes(6).toString("hex")}`;
// Before every launchctl call (through the guard or a script): the label is
// probe-shaped by this probe's rule and by probe-sweep's.
function assertProbeLabel() {
  if (!LABEL_SHAPE.test(LABEL) || !PROBE_LAUNCHD_LABEL.test(LABEL)) {
    throw new Error(`probe-service-install: ${JSON.stringify(LABEL)} is not a probe label; refusing to call launchctl`);
  }
}
assertProbeLabel();

// --- The root, the guard, the teardown registration (all synchronous) --------
// Not reaped here: reapOnExit (below) registers it once PATH leads with the
// guard, the PATH the orphan guard it spawns inherits.
const TMP_ROOT = fs.realpathSync(tmpDir("svc"));
const HOME = path.join(TMP_ROOT, "home");
const STATE = path.join(TMP_ROOT, "App Support", "s");
const PLIST = path.join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
const GUARD_DIR = path.join(TMP_ROOT, "guard");
const GUARD = path.join(GUARD_DIR, "launchctl");
fs.mkdirSync(HOME);
fs.mkdirSync(GUARD_DIR);

fs.writeFileSync(
  GUARD,
  `#!/bin/sh
# launchctl guard (scripts/probe-service-install.mjs): first on PATH for every
# service.sh/server.sh call the probe makes and for its own launchctl calls.
# Passes on (exec, same argv) only these forms, each naming a probe label
# (local.scriptorium-probe-[a-z0-9]+) in this user's gui domain:
#   list                                    (no arguments)
#   print gui/<uid>/<label>
#   bootout gui/<uid>/<label>
#   kickstart [-k|-p|-s]... gui/<uid>/<label>
#   bootstrap gui/<uid> /<dir>/<label>.plist (its Label, by plutil, the same)
# Anything else exits 97, the reason on stderr, and never reaches launchd. The
# exec target: GUARD_REAL_LAUNCHCTL (the self-test's recorder), else /bin/launchctl.
real="\${GUARD_REAL_LAUNCHCTL:-/bin/launchctl}"
uid="$(/usr/bin/id -u)"
all="$*"
refuse() {
  printf 'launchctl guard: refused (%s): launchctl %s\\n' "$1" "$all" >&2
  exit 97
}
is_probe_label() {
  case "$1" in
    local.scriptorium-probe-?*) ;;
    *) return 1 ;;
  esac
  case "\${1#local.scriptorium-probe-}" in
    *[!abcdefghijklmnopqrstuvwxyz0123456789]*) return 1 ;;
  esac
  return 0
}
target_ok() {
  case "$1" in
    "gui/$uid/"*) is_probe_label "\${1#gui/$uid/}" ;;
    *) return 1 ;;
  esac
}
[ $# -ge 1 ] || refuse "no subcommand"
case "$1" in
  list)
    [ $# -eq 1 ] || refuse "list takes no argument here"
    ;;
  print|bootout)
    [ $# -eq 2 ] || refuse "$1 takes exactly gui/<uid>/<probe label>"
    target_ok "$2" || refuse "not a probe label in gui/$uid"
    ;;
  kickstart)
    n=0
    target=""
    for arg in "$@"; do
      n=$((n + 1))
      [ "$n" -eq 1 ] && continue
      [ -z "$target" ] || refuse "kickstart takes one target, last"
      case "$arg" in
        -k|-p|-s) ;;
        *) target="$arg" ;;
      esac
    done
    target_ok "$target" || refuse "not a probe label in gui/$uid"
    ;;
  bootstrap)
    [ $# -eq 3 ] || refuse "bootstrap takes exactly gui/<uid> <plist>"
    [ "$2" = "gui/$uid" ] || refuse "not this user's gui domain"
    case "$3" in
      /*.plist) ;;
      *) refuse "not an absolute .plist path" ;;
    esac
    name="\${3##*/}"
    is_probe_label "\${name%.plist}" || refuse "the plist's file name is not a probe label"
    [ -f "$3" ] || refuse "no plist file there"
    inner="$(/usr/bin/plutil -extract Label raw -o - "$3" 2>/dev/null)" || refuse "the plist has no Label"
    [ "$inner" = "\${name%.plist}" ] || refuse "the plist's Label is not its file name's label"
    ;;
  *)
    refuse "subcommand not allowed"
    ;;
esac
exec "$real" "$@"
`,
  { mode: 0o755 },
);
// Every teardown path boots this label out first (probe-lib, probe-sweep).
fs.writeFileSync(path.join(TMP_ROOT, LAUNCHD_LABELS_FILE), `${LABEL}\n`);
process.env.PATH = `${GUARD_DIR}:${REAL_PATH}`;
const unregister = reapOnExit(TMP_ROOT);
// The job's ptyhost socket alias dir (null if STATE fit the budget): outside
// the root, so it has its own registration (swept and removed at exit).
const ALIAS_DIR = probeSockBudget(STATE).aliasDir;
const unregisterAlias = ALIAS_DIR ? reapOnExit(ALIAS_DIR) : () => {};

// --- Helpers ------------------------------------------------------------------
// The guard, for this probe's own launchctl calls (to the real launchctl). A
// guard that did not run (removed, a timeout) throws: no answer is never "gone".
function launchctl(args) {
  assertProbeLabel();
  const r = spawnSync(GUARD, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 10000 });
  if (r.error || typeof r.status !== "number") throw new Error(`launchctl ${args.join(" ")}: ${r.error?.message || r.signal}`);
  return r;
}
const loaded = () => launchctl(["print", `${DOMAIN}/${LABEL}`]).status === 0;
async function waitGone(ms) {
  const deadline = Date.now() + ms;
  while (loaded()) {
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
  return true;
}
const probeJobs = () => (launchctl(["list"]).stdout || "").split("\n").filter((line) => line.includes("local.scriptorium-probe"));

// A process run detached (its own group, killed whole on a timeout, by the
// teardown, or by probe-lib's exit/signal hook before its first bootout).
const inFlight = new Set();
function killInFlight() {
  for (const child of inFlight) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}
function run(cmd, args, { env = { PATH: "/usr/bin:/bin" }, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: TMP_ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    killGroupOnExit(child);
    inFlight.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      inFlight.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });
}
const show = (r) => JSON.stringify({ code: r.code, signal: r.signal, stdout: r.stdout.slice(-1500), stderr: r.stderr.slice(-1500) });

// service.sh / server.sh under `env -i`: the probe's HOME, the guard first on
// PATH, the label and no env files. (A PATH too long for one argv element
// falls back to node's dir and the system dirs.)
let pathValue = `${GUARD_DIR}:${REAL_PATH}`;
if (`PATH=${pathValue}`.length >= 900) pathValue = `${GUARD_DIR}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
const ISOLATED = [`HOME=${HOME}`, `PATH=${pathValue}`, `SCRIPTORIUM_SERVICE_LABEL=${LABEL}`, "SCRIPTORIUM_ENV_FILES=/dev/null"];
function scriptCall(name, args) {
  assertProbeLabel();
  return run("/usr/bin/env", ["-i", ...ISOLATED, "/bin/bash", path.join(ROOT, "scripts", name), ...args]);
}

// One HTTP request to the job (node:http: Origin and Sec-Fetch-Site set as a
// same-origin page would). null when nothing answers. A primary enforces the
// API token (2.14), so each request carries the header file the job's current
// boot wrote (read per call: a restart mints a new token).
function request(port, method, urlPath, { headers = {}, body = null, timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const sent = { ...stateTokenHeaders(STATE), ...headers };
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: sent, timeout: timeoutMs }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    if (body !== null) req.write(body);
    req.end();
  });
}
const apiConfig = async (port) => {
  const res = await request(port, "GET", "/api/config");
  return res?.status === 200 && res.json && typeof res.json.bootId === "string" ? res.json : null;
};
async function waitBoot(port, notBootId, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const config = await apiConfig(port);
    if (config && config.bootId !== notBootId) return config;
    if (Date.now() > deadline) return null;
    await sleep(300);
  }
}
const logTail = () =>
  ["service.err.log", "service.out.log"]
    .map((name) => {
      try {
        return `${name}: ${fs.readFileSync(path.join(STATE, "logs", name), "utf8").slice(-1500)}`;
      } catch {
        return `${name}: (none)`;
      }
    })
    .join("\n");

// --- 1. The guard, against a recorder ---------------------------------------------
function guardSelfTest() {
  const recorder = path.join(TMP_ROOT, "recorder");
  const recorded = path.join(TMP_ROOT, "recorder.log");
  fs.writeFileSync(recorder, `#!/bin/sh\nfor a in "$@"; do printf '%s\\037' "$a"; done >> "${recorded}"\nprintf '\\n' >> "${recorded}"\n`, {
    mode: 0o755,
  });
  const calls = () => {
    try {
      return fs.readFileSync(recorded, "utf8").split("\n").filter(Boolean).map((line) => line.split("\x1f").slice(0, -1));
    } catch {
      return [];
    }
  };
  const guarded = (args) =>
    spawnSync(GUARD, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", GUARD_REAL_LAUNCHCTL: recorder }, timeout: 10000 });

  // First: the exec target IS the recorder. Until this holds, no live label is tried.
  const first = [`print`, `${DOMAIN}/${LABEL}`];
  const proof = guarded(first);
  const proven = proof.status === 0 && JSON.stringify(calls()) === JSON.stringify([first]);
  check("guard: GUARD_REAL_LAUNCHCTL is its exec target (a probe-label print reached the recorder, argv unchanged)", proven, JSON.stringify({ proof, calls: calls() }));
  if (!proven) return false;

  const fixture = (dir, fileLabel, innerLabel) => {
    const file = path.join(TMP_ROOT, "guard-fixtures", dir, `${fileLabel}.plist`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${innerLabel}</string></dict></plist>\n`,
    );
    return file;
  };
  const livePlist = fixture("live", LIVE_LABEL, LIVE_LABEL);
  const probeNamedLive = fixture("probe-named", LABEL, LIVE_LABEL);
  const liveNamedProbe = fixture("live-named", LIVE_LABEL, LABEL);
  const okPlist = fixture("ok", LABEL, LABEL);
  const live = `${DOMAIN}/${LIVE_LABEL}`;
  const refusedAll = (forms) => {
    const before = calls().length;
    const bad = forms.filter((args) => {
      const r = guarded(args);
      return r.status !== 97 || !/^launchctl guard: refused \(/.test(r.stderr);
    });
    return { ok: bad.length === 0 && calls().length === before, bad };
  };
  const liveForms = refusedAll([
    ["print", live],
    ["bootout", live],
    ["kickstart", "-k", live],
    ["kickstart", live],
    ["bootstrap", DOMAIN, livePlist],
    ["bootstrap", DOMAIN, probeNamedLive],
    ["bootstrap", DOMAIN, liveNamedProbe],
  ]);
  check(
    `guard: refuses ${LIVE_LABEL} in every form service.sh/server.sh use (print, bootout, kickstart [-k], bootstrap by file name or by ` +
      "Label), exit 97, the recorder never called",
    liveForms.ok,
    JSON.stringify(liveForms.bad),
  );
  const otherForms = refusedAll([
    [],
    ["print", DOMAIN],
    ["print", `gui/0/${LABEL}`],
    ["print", `user/${UID}/${LABEL}`],
    ["print", `${DOMAIN}/${LABEL}`, "extra"],
    ["print", `${DOMAIN}/local.scriptorium-probe-ABC`],
    ["print", `${DOMAIN}/local.scriptorium-probe-`],
    ["print", `${DOMAIN}/${LABEL}\n${LIVE_LABEL}`],
    ["kickstart", "-k", `${DOMAIN}/${LABEL}`, live],
    ["kickstart", "-x", `${DOMAIN}/${LABEL}`],
    ["bootout", DOMAIN, livePlist],
    ["bootout", DOMAIN, okPlist],
    ["bootstrap", `gui/0`, okPlist],
    ["bootstrap", DOMAIN, path.join(TMP_ROOT, "guard-fixtures", "missing", `${LABEL}.plist`)],
    ["list", LIVE_LABEL],
    ["remove", LIVE_LABEL],
    ["enable", live],
    ["disable", live],
    ["kill", "SIGTERM", live],
    ["start", LIVE_LABEL],
    ["stop", LIVE_LABEL],
    ["load", livePlist],
    ["unload", livePlist],
    ["setenv", "PROBE_X", "1"],
  ]);
  check(
    "guard: refuses no subcommand, a domain-level print, another uid or domain, an extra argument, a malformed or smuggled label, " +
      "a second kickstart target or an unknown option, bootout by plist, a missing plist and every other subcommand",
    otherForms.ok,
    JSON.stringify(otherForms.bad),
  );
  const before = calls().length;
  const allowed = [["list"], ["bootout", `${DOMAIN}/${LABEL}`], ["kickstart", "-k", `${DOMAIN}/${LABEL}`], ["bootstrap", DOMAIN, okPlist]];
  const passed = allowed.every((args) => guarded(args).status === 0);
  check(
    "guard: list, and bootout/kickstart -k/bootstrap of the probe label, reach the exec target with argv unchanged",
    passed && JSON.stringify(calls().slice(before)) === JSON.stringify(allowed),
    JSON.stringify(calls().slice(before)),
  );
  return liveForms.ok && otherForms.ok && passed;
}

// --- 2. The real job --------------------------------------------------------------
async function exercise() {
  const port = await freePort();
  const install = await scriptCall("service.sh", [
    "install", "--label", LABEL, "--port", String(port), "--state-dir", STATE, "--no-keepalive",
    "--env", "SCRIPTORIUM_ENV_FILES=/dev/null",
    "--env", "SCRIPTORIUM_LEAK_SWEEP=0",
    "--env", `SCRIPTORIUM_WORKTREES_ROOT=${path.join(TMP_ROOT, "wt")}`,
    "--env", `SCRIPTORIUM_SLACK_ENV_FILE=${path.join(TMP_ROOT, "slack.env")}`,
    "--env", `SCRIPTORIUM_BIN_DIR_OVERRIDE=${path.join(TMP_ROOT, "viewer-bin")}`,
    "--env", "SCRIPTORIUM_REQUESTS=1",
  ]);
  const printed = launchctl(["print", `${DOMAIN}/${LABEL}`]);
  const marker = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :ScriptoriumGenerator", PLIST], { encoding: "utf8" });
  const installed =
    install.code === 0 && install.stdout.includes(`Installed launchd label ${LABEL}`) && install.stdout.includes(`http://localhost:${port}`) &&
    fs.existsSync(PLIST) && (fs.statSync(PLIST).mode & 0o777) === 0o600 && marker.stdout.trim() === "scripts/service.sh install" &&
    printed.status === 0 && printed.stdout.includes(`path = ${PLIST}`) &&
    !fs.existsSync(path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`));
  check(
    "install: the plist under the probe HOME (0600, marked; none in the real ~/Library/LaunchAgents), launchd loaded it from there, " +
      "the URL printed",
    installed,
    `${show(install)} print=${printed.status} ${printed.stdout.slice(0, 400)}\n${logTail()}`,
  );
  if (!installed) return;

  const first = await apiConfig(port);
  check("install: /api/config answers on the probe port as the primary", first?.instance?.mode === "primary", JSON.stringify(first));
  if (!first) return;
  // Made after listen (terminal-host.js ensureSockAlias): the teardown's
  // removal check below is only worth something if the job made it. (A short
  // TMPDIR fits the budget: no alias dir, nothing to check.)
  if (ALIAS_DIR) {
    let aliasMade = false;
    for (let i = 0; i < 50 && !aliasMade; i += 1) {
      aliasMade = fs.existsSync(path.join(ALIAS_DIR, "ptyhost"));
      if (!aliasMade) await sleep(100);
    }
    check(
      `install: the job binds its sockets through ${ALIAS_DIR} (STATE is past the 103-byte socket budget), which the teardown removes`,
      aliasMade,
    );
  }

  // Restart, as the Requests console's button posts it (core's route).
  const restart = await request(port, "POST", "/api/server/restart", {
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${port}`,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
    },
    body: "{}",
    timeoutMs: 60000,
  });
  const second = restart?.json?.ok ? await waitBoot(port, first.bootId, 45000) : null;
  check(
    "Restart (same-origin JSON POST /api/server/restart): ok with the old bootId, then a new bootId (kickstart -k of the probe label)",
    restart?.status === 200 && restart.json?.ok === true && restart.json.bootId === first.bootId && Boolean(second),
    `${JSON.stringify(restart)} second=${JSON.stringify(second?.bootId)}\n${logTail()}`,
  );
  if (!second) return;

  const pid = /^\tpid = (\d+)/m.exec(launchctl(["print", `${DOMAIN}/${LABEL}`]).stdout || "")?.[1] ?? "?";
  const status = await scriptCall("server.sh", ["status"]);
  check(
    "server.sh status (env -i, the label from the env): the label's pid, the generated plist, the plist's port and state dir, " +
      "the lock held by the label's pid, the new bootId",
    status.code === 0 && status.stdout.includes(`label:    ${LABEL} loaded, pid ${pid}`) &&
      status.stdout.includes(`plist:    ${PLIST} (generated by scripts/service.sh install), runs ${ROOT}`) &&
      status.stdout.includes(`state:    ${STATE} (port ${port}, mode primary)`) && status.stdout.includes("= the label's pid") &&
      status.stdout.includes(`answers: mode primary, bootId ${second.bootId}`),
    show(status),
  );

  const mark = `mark-${randomBytes(4).toString("hex")}`;
  const added = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Add :EnvironmentVariables:PROBE_RELOAD_MARK string ${mark}`, PLIST], { encoding: "utf8" });
  const reload = added.status === 0 ? await scriptCall("service.sh", ["reload", "--label", LABEL]) : null;
  const third = reload?.code === 0 ? await apiConfig(port) : null;
  const afterReload = launchctl(["print", `${DOMAIN}/${LABEL}`]);
  const stillMarked = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :ScriptoriumGenerator", PLIST], { encoding: "utf8" });
  check(
    "reload after a PlistBuddy edit: exit 0, a new bootId, the added key in `launchctl print`, the marker key kept",
    reload?.code === 0 && reload.stdout.includes(`Reloaded launchd label ${LABEL}`) && Boolean(third) && third.bootId !== second.bootId &&
      afterReload.status === 0 && afterReload.stdout.includes(`PROBE_RELOAD_MARK => ${mark}`) &&
      stillMarked.stdout.trim() === "scripts/service.sh install",
    `${added.stderr} ${reload ? show(reload) : "(no reload)"} third=${third?.bootId}\n${logTail()}`,
  );

  const logs = await scriptCall("service.sh", ["logs", "--label", LABEL, "-n", "5"]);
  check("logs: tails the plist's StandardErrorPath (exit 0)", logs.code === 0, show(logs));

  const uninstall = await scriptCall("service.sh", ["uninstall", "--label", LABEL]);
  const gone = launchctl(["print", `${DOMAIN}/${LABEL}`]);
  check(
    "uninstall: exit 0, the plist removed, `launchctl print` fails, nothing answers on the port; the state dir is named as left",
    uninstall.code === 0 && !fs.existsSync(PLIST) && gone.status !== 0 && !(await apiConfig(port)) &&
      uninstall.stdout.includes(`state dir:  ${STATE}`),
    `${show(uninstall)} print=${gone.status}`,
  );
}

// --- Run --------------------------------------------------------------------------
// The normal teardown (the exit hook repeats it if this never runs): any
// script still running killed (its whole group), bootout, wait until launchd
// let go, pkill -f <root> and the alias dir, bootout again if loaded (a
// bootstrap that raced the wait); the `launchctl list` residue check (through
// the guard, still in the root); rm -rf both; nothing may name either once
// their orphan guards are stopped.
async function teardown() {
  let gone = false;
  let jobs = null;
  killInFlight();
  const bootoutAndWait = async () => {
    if (loaded()) launchctl(["bootout", `${DOMAIN}/${LABEL}`]);
    return waitGone(30000);
  };
  try {
    gone = await bootoutAndWait();
  } catch (error) {
    process.stderr.write(`[probe-service-install] bootout: ${error.message}\n`);
  }
  spawnSync("pkill", ["-f", TMP_ROOT]);
  if (ALIAS_DIR) spawnSync("pkill", ["-f", ALIAS_DIR]);
  try {
    gone = (await bootoutAndWait()) && gone;
  } catch (error) {
    process.stderr.write(`[probe-service-install] second bootout: ${error.message}\n`);
  }
  try {
    jobs = probeJobs();
  } catch (error) {
    process.stderr.write(`[probe-service-install] launchctl list: ${error.message}\n`);
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  if (ALIAS_DIR) fs.rmSync(ALIAS_DIR, { recursive: true, force: true });
  unregister();
  unregisterAlias();
  await sleep(500);
  const pgrep = (dir) => (dir ? spawnSync("pgrep", ["-fl", dir], { encoding: "utf8" }).stdout.trim() : "");
  const residue = [pgrep(TMP_ROOT), pgrep(ALIAS_DIR)].filter(Boolean).join(" | ");
  return { gone, jobs, residue };
}

try {
  const others = probeJobs();
  check("no other probe-shaped launchd job is loaded (one run at a time)", others.length === 0, others.join(" | "));
  if (others.length === 0 && guardSelfTest()) await exercise();
} catch (error) {
  check("the probe ran to its end", false, String(error?.stack || error));
} finally {
  const { gone, jobs, residue } = await teardown();
  const aliasLeft = Boolean(ALIAS_DIR) && fs.existsSync(ALIAS_DIR);
  check(
    "teardown: the label gone, no probe-shaped job listed (launchctl list), the root and the socket alias dir removed, nothing names either",
    gone && Array.isArray(jobs) && jobs.length === 0 && !residue && !fs.existsSync(TMP_ROOT) && !aliasLeft,
    JSON.stringify({ gone, jobs, residue, aliasLeft }),
  );
}
finish("service-install");
