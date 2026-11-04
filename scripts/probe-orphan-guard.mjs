// Orphan guard for one probe temp dir: a tiny STANDALONE sentinel process.
// probe-lib's registerProbeDir() spawns one per dir (detached, its own session,
// unref'd), the first time the dir is registered and BEFORE any server is
// spawned into it; it then lives for the probe's whole lifetime, independent of
// every server stop/kill9/start inside it. The incident it closes (2026-10-05):
// a probe died without tearing down, and its server plus the ptyhost daemons /
// dtach masters it spawned ran on with nobody left to stop them. That is the
// 2026-07-06 leak class: 240 leaked ptyhost daemons exhausted the pty table and
// broke every new terminal app-wide.
//
// Why a separate process (2026-10-05 review): the first cut was a `node
// --import` preload INSIDE the probe server, so it guarded only while a server
// was alive and running its event loop. A probe SIGKILLed after kill9()/stop()
// (the restart/P5 surface), within ~40ms of a restart's spawn (the new server
// loaded after its parent was already gone and stayed inert), or while its
// server was SIGSTOPped or wedged left ptyhost daemons, dtach masters and the
// stopped/spinning server itself running at ppid 1. A sentinel outside the
// server sees all of those, and SIGKILL ends a stopped or spinning server too.
//
// Usage (probe-lib only):
//   RV_PROBE_GUARD_PARENT=<probe pid> node probe-orphan-guard.mjs --rv-probe-dir=<dir> [--owned]
// Inert (exits at once, touches nothing) unless ALL hold:
//   - RV_PROBE_GUARD_PARENT names the probe; this process's ppid must equal it
//     at load. If it does not, the spawner died before this module loaded: the
//     guard sweeps only when that pid is really gone (ESRCH), and otherwise
//     stays inert (a live pid that is not our parent = not spawned by it).
//   - <dir> passes isSweepableDir: a direct child of os.tmpdir().
// Armed, it polls process.ppid. It fires ONLY when the PROBE is gone (ppid
// changed: macOS reparents to launchd), never when a server exits: ptyhost
// daemons deliberately outlive their server inside a probe, and the restart
// probes depend on that. Firing = boot out the dir's launchd jobs (its
// .launchd-labels, probe-sweep.mjs bootoutProbeLaunchdJobs: a KeepAlive job
// would respawn what the kill ends), SIGKILL everything whose argv or initial
// env names the dir and every process below one (probe-sweep.mjs: a terminal's
// shell, whose env `ps -E` hides), repeated until a pass finds nothing, boot
// the jobs out once more (one a killed process loaded again in between), then
// remove the dir if --owned (probe-lib created it), then exit.
// The dir rides in this process's own argv, so the probe's normal teardown
// (`pkill -f <dir>`, or probe-lib's sweep) ends the guard with everything else.
import { bootoutProbeLaunchdJobs, isSweepableDir, killProcessesUnderUntilQuiet, removeProbeDir } from "./probe-sweep.mjs";

const PARENT_ENV = "RV_PROBE_GUARD_PARENT";
const DIR_FLAG = "--rv-probe-dir=";
const POLL_MS = 200;
const MAX_PASSES = 8;

const parentPid = Number(process.env[PARENT_ENV]);
const dirArg = process.argv.slice(2).find((arg) => arg.startsWith(DIR_FLAG));
const dir = dirArg ? dirArg.slice(DIR_FLAG.length) : "";
const owned = process.argv.slice(2).includes("--owned");

function pidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

// A process forked between one pass's `ps` and its kill (a server that was
// mid-spawn of a daemon, a shell's child) is caught by the next pass
// (killProcessesUnderUntilQuiet, which takes each live session host's shell
// with it); a SIGKILLed server can fork nothing afterwards, so this converges
// in a pass or two. The removal retries a write a shell whose host was already
// gone raced into the dir (its ZDOTDIR is under it).
function sweep() {
  // Before any kill, and before the dir (and its labels file) is removed.
  bootoutProbeLaunchdJobs([dir]);
  killProcessesUnderUntilQuiet([dir], { signal: "SIGKILL", maxPasses: MAX_PASSES });
  // Again after the kills, still before the dir goes: a process the probe left
  // (a detached `service.sh reload` polling for the label to go) may have
  // bootstrapped it right after the first bootout's wait saw it gone.
  bootoutProbeLaunchdJobs([dir]);
  if (owned) {
    try {
      removeProbeDir(dir);
    } catch {
      /* best effort */
    }
  }
}

function main() {
  if (!Number.isInteger(parentPid) || parentPid <= 1 || !dir) return;
  if (!isSweepableDir(dir)) {
    process.stderr.write(`[probe-guard] not armed: ${dir} is not a direct child of the temp dir\n`);
    return;
  }
  if (process.ppid !== parentPid) {
    // The probe died in the ~40ms before this module loaded (we are already
    // reparented), or this process was not spawned by that pid at all.
    if (pidGone(parentPid)) sweep();
    return;
  }
  const timer = setInterval(() => {
    if (process.ppid === parentPid) return;
    clearInterval(timer);
    sweep();
    process.exit(0);
  }, POLL_MS);
}

main();
