// @ts-check
// The write lock a config/ store takes around a read-modify-write of its file
// (phase 2: config/secrets.js's lock, moved here verbatim in 2.9a so
// config/settings.js and scripts/settings.mjs share it).
//
// createFileLock({busyError, tag}) -> {acquireLock(lockPath, waitMs, log),
//   releaseLock(lockPath, held, log)}
//   busyError(message, {pid}) builds the store's 503 (secrets-locked,
//   settings-locked); `tag` prefixes the two log lines ("[secrets]").
//
// The lock is an O_EXCL file holding {pid, at}. One 10 s old whose pid is
// dead, unreadable, this process's (a write never spans two calls) or alive
// but started after the lock was written (recycled: ps) is replaced, under an
// O_EXCL `<lock>.break` guard so two breakers never both unlink; else a write
// waits up to waitMs (Atomics.wait blocks the caller's event loop), then
// throws busyError naming the pid and the lock path. A lock or guard that is
// not a regular file is never taken or waited on: busyError at once. Nothing
// is left behind, taken or not.
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";

const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 20;
// `<lock>.break` is held for microseconds: one this old is a dead breaker's.
const BREAK_STALE_MS = 2000;
// ps prints lstart to the second, and a holder starts before it writes its
// lock: a recycled pid starts well after (instance-lock.js's skew).
const START_SKEW_MS = 5000;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// A pid's start in ms from `ps -p <pid> -o lstart=`, in a fixed locale and
// zone (instance-lock.js's processStartMs), or null when ps cannot tell. Its
// timeout stays under BREAK_STALE_MS: it may run under the guard.
function processStartMs(pid) {
  let lstart = "";
  try {
    lstart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { PATH: process.env.PATH || "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    }).trim();
  } catch {
    return null;
  }
  const ms = lstart ? Date.parse(`${lstart} UTC`) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Unlink the lock only while it is still the file `seen` describes.
function unlinkIfSame(lockPath, seen) {
  const now = fsSync.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!now?.isFile() || now.dev !== seen.dev || now.ino !== seen.ino) return false;
  try {
    fsSync.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

// Is the lock `seen` a leftover? Only once 10 s old (either way: a clock set
// back), and then when its pid does not parse, is this process's (a write is
// synchronous and never holds it across calls), is dead, or is alive but
// started after the lock was written: a recycled pid. `startOf` runs ps, on
// this path only.
function lockStale(seen, startOf) {
  if (Math.abs(seen.ageMs) < LOCK_STALE_MS) return false;
  if (seen.pid === null || seen.pid === process.pid || !pidAlive(seen.pid)) return true;
  const started = startOf(seen.pid);
  return started !== null && started > seen.mtimeMs + START_SKEW_MS;
}

export function createFileLock({ busyError, tag }) {
  // The lock as read now: null when it is gone, else its identity, age and pid
  // (null when it does not parse). Anything but a regular file is the owner's
  // to clear, never a lock to take or wait on.
  function readLock(lockPath) {
    let stat;
    let raw;
    try {
      stat = fsSync.lstatSync(lockPath);
      if (!stat.isFile()) {
        throw busyError(`${lockPath} is not a regular file; remove it`, { pid: null });
      }
      raw = fsSync.readFileSync(lockPath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    let pid = null;
    try {
      pid = JSON.parse(raw)?.pid;
    } catch {
      pid = null;
    }
    return {
      dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ageMs: Date.now() - stat.mtimeMs, pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    };
  }

  // Remove the stale lock `seen` under `<lock>.break`, an O_EXCL guard: two
  // processes breaking one leftover at once would otherwise both unlink it, the
  // later deleting the lock the first had just taken. Under the guard the lock
  // is read again and removed only while it is still that file (dev, ino, mtime,
  // pid) and still stale. A guard someone else holds: false, the caller retries
  // (one BREAK_STALE_MS old is a dead breaker's and is removed first).
  function breakStale(lockPath, seen, startOf) {
    const guardPath = `${lockPath}.break`;
    let guard;
    try {
      const fd = fsSync.openSync(guardPath, "wx", 0o600);
      try {
        const stat = fsSync.fstatSync(fd);
        guard = { dev: stat.dev, ino: stat.ino };
      } finally {
        fsSync.closeSync(fd);
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const held = fsSync.lstatSync(guardPath, { throwIfNoEntry: false });
      if (held && !held.isFile()) {
        throw busyError(`${guardPath} is not a regular file; remove it`, { pid: null });
      }
      if (held && Math.abs(Date.now() - held.mtimeMs) >= BREAK_STALE_MS) unlinkIfSame(guardPath, held);
      return false;
    }
    try {
      const now = readLock(lockPath);
      const same = now && now.dev === seen.dev && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs && now.pid === seen.pid;
      return Boolean(same && lockStale(now, startOf) && unlinkIfSame(lockPath, now));
    } finally {
      unlinkIfSame(guardPath, guard);
    }
  }

  // Take `lockPath` (O_EXCL, 0600, {pid, at}) and return its identity, waiting
  // up to `waitMs`; a stale lock (lockStale) is replaced.
  function acquireLock(lockPath, waitMs, log) {
    const deadline = Date.now() + waitMs;
    // A pid's start, read once per call: a live holder is not ps'd every poll.
    const starts = new Map();
    const startOf = (pid) => {
      if (!starts.has(pid)) starts.set(pid, processStartMs(pid));
      return starts.get(pid);
    };
    for (;;) {
      let fd = null;
      try {
        fd = fsSync.openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      if (fd !== null) {
        let held = null;
        try {
          const stat = fsSync.fstatSync(fd);
          held = { dev: stat.dev, ino: stat.ino };
          fsSync.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
          return held;
        } catch (error) {
          if (held) unlinkIfSame(lockPath, held);
          throw error;
        } finally {
          fsSync.closeSync(fd);
        }
      }
      const seen = readLock(lockPath);
      if (!seen) continue;
      if (lockStale(seen, startOf) && breakStale(lockPath, seen, startOf)) {
        log.warn?.(`${tag} replaced a stale ${path.basename(lockPath)} (pid ${seen.pid ?? "unknown"})`);
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw busyError(
          `${path.basename(lockPath).replace(/\.lock$/, "")} is being written by pid ${seen.pid ?? "unknown"} (${lockPath}); try again, or remove the lock if nothing is writing it`,
          { pid: seen.pid },
        );
      }
      sleepSync(Math.min(LOCK_POLL_MS, left));
    }
  }

  function releaseLock(lockPath, held, log) {
    try {
      unlinkIfSame(lockPath, held);
    } catch (error) {
      log.warn?.(`${tag} could not remove ${path.basename(lockPath)} (${error?.code || "error"})`);
    }
  }

  return { acquireLock, releaseLock };
}
