// Process sweep for probe teardown: find and kill every process that belongs
// to ONE probe's unique temp dir. Shared by probe-lib.mjs (shutdown() and its
// exit/signal hook) and probe-orphan-guard.mjs (the per-dir sentinel process
// that fires when the probe itself died). Import-free beyond node: builtins, so
// the sentinel loads it without dragging in probe-lib (and its ws import).
//
// Why not just `pkill -f <dir>`: pkill reads argv only. A probe server's argv
// used to be plain `node server.js`, with the state dir only in its ENV, so the
// CLAUDE.md teardown rule silently missed every server (2026-10-05: an orphaned
// whatsapp-unread probe server sat for 3d18h). The servers now carry the dir in
// argv too (probe-lib's --rv-probe-dir marker), and this sweep also reads each
// process's initial environment (`ps -E`), so a process whose only link to the
// dir is REPORT_VIEWER_STATE_DIR is still found.
// Not a platform binary's, though: macOS `ps -E` hides the environment of
// /bin/zsh, /bin/sleep and the like (codesigned platform binaries), so a probe
// terminal's shell, whose link is its env alone (ZDOTDIR under the dir, a bare
// shell argv), is invisible to both pkill -f and the env match. A teardown that
// removes the dir finds it another way: `descendants` adds every live process
// below a match (the shell is a child of the ptyhost daemon that names the
// dir), so the shell dies with its host instead of on the
// host's hangup, writing its history into a dir being removed.
//
// Safety: a sweep only ever targets a direct child of os.tmpdir() (what
// mkdtempSync(path.join(os.tmpdir(), "<prefix>-")) creates) or this uid's
// `/tmp/ptysock-<uid>-<12 hex>` socket alias dir, and only matches the dir as
// a whole path segment, so it can never reach the live :3777 server's .logs/,
// another checkout, or a sibling probe's temp dir. `descendants` adds only
// processes below such a match (the live server's daemons are launchd's
// children, never a probe process's), and never the sweeping process or its
// ancestors.
//
// It also owns the launchd half of a teardown (bootoutProbeLaunchdJobs, phase 1
// increment 1.1, for 1.5b's LaunchAgent installer probe): a job launchd runs is
// not the probe's child, and under KeepAlive launchd restarts whatever a pkill
// ends, so every teardown path boots a dir's jobs out BEFORE it kills anything.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// The spellings a process may carry for one dir: as given, its realpath, and
// the macOS /private-less alias (TMPDIR is /var/folders/..., its realpath is
// /private/var/folders/...; the shorter spelling is a substring of the longer).
// Exported with mentionsDir for scripts/purge.sh, whose dirs are not temp dirs.
export function dirForms(dir) {
  const forms = new Set([dir, realpathOr(dir)]);
  for (const form of [...forms]) {
    if (form.startsWith("/private/")) forms.add(form.slice("/private".length));
  }
  return [...forms];
}

// A ptyhost socket alias dir (config.js ptyhostSockDir): `/tmp/ptysock-<this
// uid>-<12 hex>`, the short name a long state dir's daemons bind their sockets
// through. It sits outside os.tmpdir() by design (a /var/folders path is what
// is too long), so it is admitted by its exact shape, only for this uid, and,
// since /tmp is shared, only while it is absent or a real directory this uid
// owns (a planted symlink would aim the sweep at its target).
const SOCK_ALIAS_NAME = /^ptysock-(\d+)-[0-9a-f]{12}$/;
function isSockAliasDir(form) {
  const match = SOCK_ALIAS_NAME.exec(path.basename(form));
  if (!match || typeof process.getuid !== "function" || Number(match[1]) !== process.getuid()) return false;
  if (path.dirname(form) !== "/tmp" && path.dirname(form) !== "/private/tmp") return false;
  try {
    const stat = fs.lstatSync(form);
    return stat.isDirectory() && stat.uid === process.getuid();
  } catch (error) {
    return error.code === "ENOENT";
  }
}

// True only for a direct child of os.tmpdir() (either spelling), or for this
// uid's ptyhost socket alias dir in /tmp.
export function isSweepableDir(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || /[\0\n]/.test(dir)) return false;
  const resolved = path.resolve(dir);
  const name = path.basename(resolved);
  if (!name || name === "." || name === "..") return false;
  const tmpRoots = new Set(dirForms(path.resolve(os.tmpdir())));
  return [resolved, realpathOr(resolved)].some(
    (form) => tmpRoots.has(path.dirname(form)) || isSockAliasDir(form),
  );
}

// A match must end the path segment: "<dir>" followed by end, "/", whitespace
// or a list separator. "<tmp>/rv-probe-abc123" never matches "<tmp>/rv-probe-abc1234".
// `strict` (scripts/purge.sh: its dirs are not mkdtemp names and may hold a
// space) also needs the match to start an argument or value (text start,
// whitespace, `=`, `:`, `,` or a quote before it, so a mounted copy's longer
// path never matches) and to be followed by "/" or the end only: a space after
// it may go on into a sibling's name ("…/scriptorium 2").
export function mentionsDir(text, forms, { strict = false } = {}) {
  for (const form of forms) {
    let at = text.indexOf(form);
    while (at !== -1) {
      const next = text[at + form.length];
      const prev = at === 0 ? undefined : text[at - 1];
      const ends = strict
        ? next === undefined || next === "/"
        : next === undefined || next === "/" || next === ":" || next === "," || next === '"' || next === "'" || /\s/.test(next);
      const starts = !strict || prev === undefined || /[\s=:,"']/.test(prev);
      if (ends && starts) return true;
      at = text.indexOf(form, at + 1);
    }
  }
  return false;
}

// One `ps` listing (pid, ppid, state, argv + initial env). `ps` runs with a
// scrubbed env so the listing never matches itself when the caller's own env
// names the dir (a probe's env may carry REPORT_VIEWER_STATE_DIR for the
// servers it spawns).
function listProcesses() {
  const scrubbed = { PATH: "/bin:/usr/bin" };
  const opts = { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: scrubbed };
  let res = spawnSync("ps", ["-axww", "-E", "-o", "pid=,ppid=,stat=,command="], opts);
  if (res.status !== 0 || !res.stdout) {
    // No -E (not macOS ps): argv only, still covers the marker-carrying server.
    res = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,stat=,command="], opts);
  }
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
    if (match) out.push({ pid: Number(match[1]), ppid: Number(match[2]), zombie: match[3].startsWith("Z"), text: match[4] });
  }
  return out;
}

// Pids of every process (other than this one, its ancestors, init and
// `excludePids`) whose argv or initial environment names any of `dirs`. The
// ancestors are skipped because a shell that ran a command mentioning the dir
// carries it in argv; a runner must never sweep itself. Dirs that fail
// isSweepableDir are ignored, never widened.
// `descendants: true` adds every live (non-zombie) process below a match,
// never this process or an ancestor (one is never a match, so never expanded):
// the way to a probe terminal's shell, whose env `ps -E` hides (see above).
export function processesUnder(dirs, { excludePids = [], descendants = false } = {}) {
  const wanted = (Array.isArray(dirs) ? dirs : [dirs]).filter(isSweepableDir);
  if (!wanted.length) return [];
  const forms = wanted.flatMap(dirForms);
  const procs = listProcesses();
  const parentOf = new Map(procs.map((p) => [p.pid, p.ppid]));
  const skip = new Set([0, 1, process.pid, process.ppid, ...excludePids]);
  for (let pid = parentOf.get(process.ppid); pid > 1 && !skip.has(pid); pid = parentOf.get(pid)) skip.add(pid);
  const found = procs.filter((p) => !skip.has(p.pid) && mentionsDir(p.text, forms)).map((p) => p.pid);
  if (!descendants) return found;
  const children = new Map();
  for (const p of procs) {
    if (p.zombie || skip.has(p.pid)) continue;
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const seen = new Set(found);
  for (let i = 0; i < found.length; i += 1) {
    for (const child of children.get(found[i]) || []) {
      if (!seen.has(child)) {
        seen.add(child);
        found.push(child);
      }
    }
  }
  return found;
}

// Synchronous by design: it runs from process 'exit' handlers. Returns the
// pids it signalled.
export function killProcessesUnder(dirs, { signal = "SIGKILL", excludePids = [], descendants = false } = {}) {
  const pids = processesUnder(dirs, { excludePids, descendants });
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
  return pids;
}

// killProcessesUnder with descendants, repeated until a pass finds nothing (at
// most `maxPasses`, `pauseMs` apart): a process forked between one pass's `ps`
// and its kills (a server mid-spawn of a daemon, a shell's child) is caught by
// the next. A teardown that removes the dir afterwards needs both: a probe
// server's zsh writes into the dir (its ZDOTDIR is the probe's own shims dir,
// probe-lib probeBinDir; history on its hangup, .zcompdump as it starts), and a
// survivor's late write makes the removal fail ENOTEMPTY. Only a shell whose
// host is still alive is seen (as its child); one its host already left
// (reparented to launchd, its env hidden) is covered only by removeProbeDir's
// retries, so probe-lib's reapBaseDir runs a descendants pass BEFORE its
// `pkill -f` ends the hosts. Synchronous by design (exit handlers); returns
// every pid it signalled.
export function killProcessesUnderUntilQuiet(dirs, { signal = "SIGKILL", excludePids = [], maxPasses = 8, pauseMs = 150 } = {}) {
  const all = [];
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let pids = [];
    try {
      pids = killProcessesUnder(dirs, { signal, excludePids, descendants: true });
    } catch {
      /* best effort: try the next pass */
    }
    if (!pids.length) break;
    all.push(...pids);
    sleepSync(pauseMs);
  }
  return all;
}

// Removes a probe dir, retrying a removal a late write raced (ENOTEMPTY,
// EBUSY: rmSync's own linear backoff, ~1.5s in all): the backstop for a shell
// no sweep could see (its host gone first). Throws only what rmSync throws
// after its retries.
export function removeProbeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- launchd teardown ------------------------------------------------------
// A probe that bootstraps a LaunchAgent (1.5b's scripts/service.sh probe) lists
// each job label it loaded, one per line, in <dir>/.launchd-labels. Every
// teardown path (probe-lib's exit/signal hook, harness shutdown(), a failed
// boot, the orphan guard) calls bootoutProbeLaunchdJobs(dirs) before its
// pkill/sweep: a job left loaded would outlive the dir, and launchd would
// restart a KeepAlive job the sweep killed.
//
// Only a label of the probe shape ever reaches launchctl: the file lives in a
// temp dir, so a line in it is untrusted (a stray `com.example.real-service`
// must never boot out the user's own agent). Anything else is ignored.
export const PROBE_LAUNCHD_LABEL = /^local\.scriptorium-probe-[a-z0-9]+$/;
export const LAUNCHD_LABELS_FILE = ".launchd-labels";
const LAUNCHCTL_TIMEOUT_MS = 5000; // one launchctl call
const BOOTOUT_BUDGET_MS = 10000; // the whole teardown: every call and the wait
const BOOTOUT_POLL_MS = 200;
// A real labels file holds a few short lines. Anything bigger is not one, and is
// never read (an exit hook must not slurp an arbitrary file).
const LABELS_FILE_MAX_BYTES = 64 * 1024;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// launchctl through PATH (a probe's stub first on PATH stands in for it), never
// through a shell, and bounded twice: by the per-call cap and by `deadline`, the
// whole teardown's (a call past it is not made). `ran`: launchctl answered, i.e.
// exited with a status; a call killed by its timeout, or one that never started
// (`missing`: no launchctl on PATH), did not. Never throws.
function launchctl(args, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ran: false, ok: false, missing: false, stdout: "" };
  try {
    const res = spawnSync("launchctl", args, {
      encoding: "utf8",
      timeout: Math.min(LAUNCHCTL_TIMEOUT_MS, remaining),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const ran = !res.error && typeof res.status === "number";
    return { ran, ok: ran && res.status === 0, missing: res.error?.code === "ENOENT", stdout: res.stdout || "" };
  } catch {
    return { ran: false, ok: false, missing: false, stdout: "" };
  }
}

// The probe-shaped labels a dir's .launchd-labels names, and whether the file
// was there at all (anything there counts, even one that is not read: something
// was written there). Opened O_NONBLOCK and read only when fstat says it is a
// regular file of sane size: a FIFO (or a symlink to one) would block this
// synchronous exit hook forever waiting for a writer, and a device such as
// /dev/zero would never end.
function readLabelsFile(dir) {
  let fd;
  try {
    fd = fs.openSync(path.join(dir, LAUNCHD_LABELS_FILE), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    return { present: error.code !== "ENOENT" && error.code !== "ENOTDIR", labels: [] };
  }
  let text = "";
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > LABELS_FILE_MAX_BYTES) return { present: true, labels: [] };
    const buffer = Buffer.alloc(stat.size);
    text = buffer.toString("utf8", 0, stat.size ? fs.readSync(fd, buffer, 0, stat.size, 0) : 0);
  } catch {
    return { present: true, labels: [] };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  const labels = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => PROBE_LAUNCHD_LABEL.test(line));
  return { present: true, labels };
}

const isUnder = (p, forms) => forms.some((form) => p === form || p.startsWith(`${form}/`));

// True when `p` lies inside a direct child of os.tmpdir() that no longer
// exists: a probe's job whose dir is already gone (a leak nothing else can
// reach). A plist in an EXISTING temp dir belongs to whoever owns that dir (a
// probe run in parallel), so it never qualifies.
function underVanishedTempDir(p) {
  for (const root of dirForms(path.resolve(os.tmpdir()))) {
    if (!p.startsWith(`${root}/`)) continue;
    const rest = p.slice(root.length + 1);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue; // the temp root itself holds it: not a probe dir's
    const name = rest.slice(0, slash);
    if (name === "." || name === "..") continue;
    if (!fs.existsSync(path.join(root, name))) return true;
  }
  return false;
}

// Boots out the launchd jobs that belong to `dirs` (each must pass
// isSweepableDir), then waits until launchd has let go of each. Synchronous (it
// runs from process 'exit' handlers), best effort, never throws, a no-op off
// darwin, and bounded as a WHOLE by `waitMs` (10s): every launchctl call and the
// wait share one deadline, so even a hung launchctl holds an exit hook no longer.
// Returns the labels whose `bootout` ran.
//   1. Every probe-shaped label in each dir's .launchd-labels.
//   2. Only when at least one dir HAD a labels file (an ordinary probe pays
//      nothing, not even a `launchctl list`): every loaded probe-shaped job
//      whose `launchctl print` path lies under a swept dir, or under a direct
//      child of os.tmpdir() that no longer exists. Never a job whose plist
//      sits in a temp dir that still exists and is not being swept: a probe
//      running in parallel owns it.
// A label counts as gone only when `launchctl print` answered and failed; one
// it could not confirm (a timeout, no launchctl, the deadline) is named on
// stderr.
export function bootoutProbeLaunchdJobs(dirs, { waitMs = BOOTOUT_BUDGET_MS } = {}) {
  try {
    if (process.platform !== "darwin" || typeof process.getuid !== "function") return [];
    const wanted = (Array.isArray(dirs) ? dirs : [dirs]).filter(isSweepableDir);
    if (!wanted.length) return [];
    const candidates = new Set();
    let sawLabelsFile = false;
    for (const dir of wanted) {
      const { present, labels } = readLabelsFile(dir);
      if (present) sawLabelsFile = true;
      for (const label of labels) candidates.add(label);
    }
    if (!sawLabelsFile) return [];

    const deadline = Date.now() + waitMs;
    const domain = `gui/${process.getuid()}`;
    const sweptForms = wanted.flatMap(dirForms);
    const listing = launchctl(["list"], deadline);
    for (const line of listing.stdout.split("\n")) {
      const label = line.split("\t")[2]?.trim();
      if (!label || candidates.has(label) || !PROBE_LAUNCHD_LABEL.test(label)) continue;
      const printed = launchctl(["print", `${domain}/${label}`], deadline);
      // The job's own plist: the first `path = ` at the top level (a nested
      // `stdout path = ` never matches, the key must start the line).
      const plist = printed.ok ? /^[ \t]*path = (.+)$/m.exec(printed.stdout)?.[1]?.trim() : null;
      if (!plist || !path.isAbsolute(plist)) continue;
      const resolved = path.resolve(plist);
      if (isUnder(resolved, sweptForms) || underVanishedTempDir(resolved)) candidates.add(label);
    }

    const bootedOut = [...candidates].filter((label) => launchctl(["bootout", `${domain}/${label}`], deadline).ran);
    // bootout returns before launchd has always torn the job down: wait (within
    // the deadline) until `print` no longer finds it, so the sweep after this
    // sees no respawn. Only print's own failure proves a job gone: a timed-out
    // or missing launchctl leaves the label in `loaded`, for the warning.
    let loaded = [...candidates];
    while (loaded.length && Date.now() < deadline) {
      let missing = false;
      loaded = loaded.filter((label) => {
        const printed = launchctl(["print", `${domain}/${label}`], deadline);
        if (printed.missing) missing = true;
        return !(printed.ran && !printed.ok);
      });
      if (!loaded.length || missing || Date.now() >= deadline) break;
      sleepSync(Math.min(BOOTOUT_POLL_MS, deadline - Date.now()));
    }
    if (loaded.length) {
      process.stderr.write(`[probe-sweep] could not confirm launchd let go of ${loaded.join(", ")} within ${waitMs}ms\n`);
    }
    return bootedOut;
  } catch {
    return [];
  }
}
