// The instance lock (phase 1 increment 1.4; docs/agents/foundation.md "The state
// dir and the instance lock"): one server per state dir. A fresh clone's state
// dir is a per-user default every clone shares (config.js
// resolveDefaultStateDir), so without this a second clone, or a misboot that
// only set PORT, would load, rewrite and reconcile the live server's stores.
//
// `<STATE_DIR>/server.lock` holds `{pid, port, root, mode, bootId, startedAt}`
// (plus, on Linux, `startTicks` and `kernelBootId`). It does not go through
// atomic-json.js: the exclusive create IS the lock (a temp+rename would replace
// a live holder's file). It is created whole: written to a temp sibling, then
// hard-linked into place, which fails with EEXIST while a lock exists. A holder
// is stale, and its lock removed, when its pid is dead or now runs something
// other than `server.js`, or when that pid started at another time than the lock
// says (a recycled pid now running another server.js): on Linux the kernel's
// start ticks and boot id from /proc, which no clock step moves; elsewhere `ps`'s
// lstart within 5 s. A live holder that is this same instance (same root and
// port) AND is shutting down (its shutdown() marked the lock releasing) is
// polled for up to `waitMs`: a restart's overlap. Any other live holder,
// including this same instance still running (a second `node server.js` in the
// live root must not slip in at its next restart), or one still there past
// `waitMs`, refuses the boot with one `[instance-lock] refused: …` line
// (probe-lib's probeDeathCause parses it).
// Synchronous throughout: server.js loads its stores at module level, right
// after it holds the lock, and has no top-level await. ptyhost daemons never
// take it.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { rawEnv } from "./config/env.js";

export const INSTANCE_LOCK_FILE = "server.lock";
// `<lock>.releasing`: {pid, startedAt} of a holder whose shutdown has begun.
const RELEASING_SUFFIX = ".releasing";
// The error code acquireInstanceLock throws for a live holder: server.js prints
// the message and exits 1; anything else is a real failure and propagates.
export const INSTANCE_LOCK_REFUSED = "EINSTANCELOCK";
// ps prints lstart to the second, and a pid's start is its fork, a little before
// node starts: a recycled pid's start differs by far more.
const START_SKEW_MS = 5000;
const POLL_MS = 200;
// A lock that does not parse (a disk error, or the O_EXCL fallback's create
// before its write) is given this long, then treated as a dead writer's.
const UNPARSED_GRACE_MS = 2000;

// One `ps -p <pid> -o <field>=` read, in a fixed locale and zone (every process
// then reads one pid's lstart the same way whatever TZ it was started with): the
// trimmed value, "" when ps ran and exited non-zero (the pid is gone, or this ps
// rejects the options: the caller re-checks the pid), or null when ps itself
// could not run (no ps on PATH, a timeout).
function psField(pid, field) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", `${field}=`], {
      encoding: "utf8",
      env: { PATH: rawEnv().PATH || "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch (error) {
    return typeof error?.status === "number" && error.status !== 0 ? "" : null;
  }
}

// A pid's start time in ms, from ps (null when unknown).
function processStartMs(pid) {
  const lstart = psField(pid, "lstart");
  if (!lstart) return null;
  const ms = Date.parse(`${lstart} UTC`);
  return Number.isFinite(ms) ? ms : null;
}

// Linux: a pid's start as the kernel records it, `/proc/<pid>/stat` field 22
// (clock ticks since boot; read after the last ")", since the command name may
// hold spaces or parens) and this boot's id. Null where there is no /proc
// (macOS) or the pid is gone.
export function procStart(pid, { procRoot = "/proc" } = {}) {
  let stat;
  try {
    stat = fsSync.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  const ticks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  if (!/^\d+$/.test(ticks || "")) return null;
  let kernelBootId = null;
  try {
    kernelBootId = fsSync.readFileSync(path.join(procRoot, "sys", "kernel", "random", "boot_id"), "utf8").trim() || null;
  } catch {
    kernelBootId = null;
  }
  return { ticks, kernelBootId };
}

function procCommand(pid, { procRoot }) {
  try {
    return fsSync.readFileSync(path.join(procRoot, String(pid), "cmdline"), "utf8").replace(/\0/g, " ").trim();
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Is the holder a live server.js? "live" | "stale". When it cannot tell (no ps,
// a ps that rejects the options) it keeps the holder: never two servers on one
// dir. Exported for probe-state-dir (`procRoot` is its fake /proc seam).
export function holderState(holder, { selfPid = process.pid, procRoot = "/proc" } = {}) {
  const pid = holder?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return "stale";
  // Our own pid in a lock we have not written: an earlier process's, recycled.
  if (pid === selfPid || !pidAlive(pid)) return "stale";
  const proc = typeof holder.startTicks === "string" ? procStart(pid, { procRoot }) : null;
  if (proc) {
    const command = procCommand(pid, { procRoot });
    if (command !== null && !command.includes("server.js")) return "stale";
    if (holder.kernelBootId && proc.kernelBootId && holder.kernelBootId !== proc.kernelBootId) return "stale";
    return proc.ticks === holder.startTicks ? "live" : "stale";
  }
  let command = psField(pid, "command");
  if (command === "") {
    if (!pidAlive(pid)) return "stale";
    command = null;
  }
  if (command !== null && !command.includes("server.js")) return "stale";
  const started = processStartMs(pid);
  const recorded = Date.parse(holder.startedAt);
  if (started !== null && Number.isFinite(recorded) && Math.abs(started - recorded) > START_SKEW_MS) return "stale";
  return "live";
}

// The lock file as read now: null when it is gone, else its raw text, the
// parsed holder (null when it does not parse), its age and identity. Anything
// but a regular file (a directory, a symlink, dangling or not) is an error for
// the owner to clear, never a lock to take or wait on.
function readLock(lockPath) {
  let stat;
  let raw;
  try {
    stat = fsSync.lstatSync(lockPath);
    if (!stat.isFile()) throw new Error(`${lockPath} is not a regular file; remove it`);
    raw = fsSync.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch {
    holder = null;
  }
  if (!holder || typeof holder !== "object" || !Number.isInteger(holder.pid)) holder = null;
  return { raw, holder, ageMs: Date.now() - stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}

// Create `target` whole, holding `record`: a temp sibling linked into place
// (false: it exists). A filesystem without hard links falls back to an O_EXCL
// create and write.
function createWhole(target, record) {
  const text = `${JSON.stringify(record)}\n`;
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fsSync.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    fsSync.linkSync(tmp, target);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(error?.code)) throw error;
  } finally {
    fsSync.rmSync(tmp, { force: true });
  }
  let fd;
  try {
    fd = fsSync.openSync(target, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
  try {
    fsSync.writeSync(fd, text);
  } catch (error) {
    fsSync.closeSync(fd);
    fsSync.rmSync(target, { force: true });
    throw error;
  }
  fsSync.closeSync(fd);
  return true;
}

// Unlink `file` only while it is still the file `seen` describes (dev and ino,
// and its text unless `seen.raw` is null).
function unlinkIfSame(file, seen) {
  const now = fsSync.lstatSync(file, { throwIfNoEntry: false });
  if (!now?.isFile() || now.dev !== seen.dev || now.ino !== seen.ino) return false;
  if (seen.raw !== null && fsSync.readFileSync(file, "utf8") !== seen.raw) return false;
  try {
    fsSync.unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

// Remove a lock judged stale (`seen`: its raw text, dev and ino) under the
// takeover guard `server.lock.takeover`, created whole and holding this boot's
// `record`. The guard holder re-checks that the lock is still that same file
// before unlinking it, so boots that judged one lock stale never remove a fresh
// lock one of them has since created. A guard is cleared only when its holder
// is dead by the same test as a lock's (or, unreadable, when it is old by
// either clock direction), never by age alone: a guard holder that is merely
// stalled keeps it. Returns null when it ran or cleared a dead guard (go
// round again), or `{holder}` while a live boot holds the guard (`holder` null
// for a guard still being written). Exported for probe-state-dir.
export function removeStaleLock(lockPath, seen, { record = { pid: process.pid }, procRoot = "/proc" } = {}) {
  const guard = `${lockPath}.takeover`;
  if (!createWhole(guard, record)) {
    const other = readLock(guard);
    if (!other) return null;
    const dead = other.holder
      ? holderState(other.holder, { procRoot }) === "stale"
      : Math.abs(other.ageMs) >= UNPARSED_GRACE_MS;
    if (!dead) return { holder: other.holder };
    unlinkIfSame(guard, other);
    return null;
  }
  const mine = fsSync.lstatSync(guard);
  try {
    unlinkIfSame(lockPath, seen);
  } finally {
    unlinkIfSame(guard, { dev: mine.dev, ino: mine.ino, raw: null });
  }
  return null;
}

// Has `holder` marked its lock releasing (its shutdown has begun)? A mark is
// honored only for the holder it names, so one a holder left behind (killed
// mid-drain) never makes a boot wait on its successor.
function isReleasing(lockPath, holder) {
  try {
    const mark = JSON.parse(fsSync.readFileSync(`${lockPath}${RELEASING_SUFFIX}`, "utf8"));
    return mark?.pid === holder.pid && mark?.startedAt === holder.startedAt;
  } catch {
    return false;
  }
}

function describe(holder) {
  return `pid ${holder.pid} (port ${holder.port ?? "?"}, root ${holder.root ?? "?"}, mode ${holder.mode ?? "?"})`;
}

let held = null;

// Take `<dir>/server.lock`, creating `dir` (0700) if it is missing. `info`
// carries {port, root, mode, bootId}; pid and startedAt are this process's.
// Returns the handle releaseInstanceLock takes. A live holder throws an error
// with code INSTANCE_LOCK_REFUSED whose message is the refusal line: at once,
// or after `waitMs` when it is this same instance (same root and port) shutting
// down. Timed on the monotonic clock, so a wall-clock step neither cuts the wait
// short nor stretches it.
export function acquireInstanceLock({ dir, info = {}, waitMs = 15000, log = console, procRoot = "/proc" } = {}) {
  fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, INSTANCE_LOCK_FILE);
  const startedMs = processStartMs(process.pid) ?? Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000;
  const proc = procStart(process.pid, { procRoot });
  const record = {
    pid: process.pid,
    port: info.port ?? null,
    root: info.root ?? null,
    mode: info.mode ?? null,
    bootId: info.bootId ?? null,
    startedAt: new Date(startedMs).toISOString(),
    ...(proc ? { startTicks: proc.ticks, kernelBootId: proc.kernelBootId } : {}),
  };
  const deadline = performance.now() + Math.max(0, waitMs);
  let announced = false;
  let unparsedSince = null;
  let gone = 0;
  for (;;) {
    if (createWhole(lockPath, record)) {
      // A mark a killed holder left behind: never ours, and no longer meant.
      fsSync.rmSync(`${lockPath}${RELEASING_SUFFIX}`, { force: true });
      held = { lockPath, pid: record.pid, startedAt: record.startedAt };
      return held;
    }
    const seen = readLock(lockPath);
    if (!seen) {
      // Released between our create and read: create again, backing off if
      // another boot keeps winning the create.
      if (++gone > 3) sleepSync(POLL_MS);
      continue;
    }
    gone = 0;
    let blocking = seen.holder;
    if (!seen.holder) {
      // Old by its mtime (either direction: a clock set back leaves it in the
      // future) or by our own watch: a dead writer's. Younger: still being
      // written.
      unparsedSince ??= performance.now();
      if (Math.abs(seen.ageMs) < UNPARSED_GRACE_MS && performance.now() - unparsedSince < UNPARSED_GRACE_MS) {
        sleepSync(POLL_MS);
        continue;
      }
    } else {
      unparsedSince = null;
    }
    if (!seen.holder || holderState(seen.holder, { procRoot }) === "stale") {
      const busy = removeStaleLock(lockPath, seen, { record, procRoot });
      if (!busy) continue;
      if (!busy.holder) {
        sleepSync(POLL_MS / 4);
        continue;
      }
      // Another live boot is replacing that stale lock: it is the holder now.
      blocking = busy.holder;
    }
    const draining =
      blocking.root === record.root && blocking.port === record.port && isReleasing(lockPath, blocking);
    if (!draining || performance.now() >= deadline) {
      throw Object.assign(
        new Error(
          `[instance-lock] refused: state dir ${dir} is held by ${describe(blocking)}; ` +
            "stop it or set SCRIPTORIUM_STATE_DIR",
        ),
        { code: INSTANCE_LOCK_REFUSED, holder: blocking },
      );
    }
    if (!announced) {
      announced = true;
      log.log?.(`[instance-lock] waiting up to ${waitMs}ms for ${describe(blocking)} to finish shutting down and release ${dir}`);
    }
    sleepSync(POLL_MS);
  }
}

// Mark the lock `handle` holds as releasing: shutdown() calls it as it begins,
// so a restart of this same instance waits for the drain instead of being
// refused. Created whole beside the lock; synchronous and best-effort (false
// when it could not), never a throw on the way down.
export function markInstanceLockReleasing(handle = held) {
  if (!handle) return false;
  const markPath = `${handle.lockPath}${RELEASING_SUFFIX}`;
  try {
    const mark = { pid: handle.pid, startedAt: handle.startedAt };
    if (createWhole(markPath, mark)) return true;
    fsSync.rmSync(markPath, { force: true });
    return createWhole(markPath, mark);
  } catch {
    return false;
  }
}

// Remove the lock `handle` took (default: this process's), only while it is
// still ours (same pid and startedAt), and its releasing mark first (so the
// mark never outlives the lock into a successor's tenure). Synchronous, so a
// process "exit" listener can run it. Returns whether it removed the lock.
export function releaseInstanceLock(handle = held) {
  if (!handle) return false;
  if (handle === held) held = null;
  try {
    const holder = JSON.parse(fsSync.readFileSync(handle.lockPath, "utf8"));
    if (holder?.pid !== handle.pid || holder?.startedAt !== handle.startedAt) return false;
    fsSync.rmSync(`${handle.lockPath}${RELEASING_SUFFIX}`, { force: true });
    fsSync.unlinkSync(handle.lockPath);
    return true;
  } catch {
    return false;
  }
}
