// Log rotation (phase 4 increment 4.11): the server's own stdout and stderr
// files, which launchd (the plist's StandardOutPath/StandardErrorPath) or
// start.sh (`>>`) opens for it and nothing else ever trims.
//
// createLogRotation({stateDir, maxBytes, platform, logger, every, execFile, ...})
//   start() (the lifecycle entry, after listen) runs one pass, then one every
//     10 minutes through every() (lifecycle.every: unref'd, listed in
//     /api/diagnostics as `logs.rotate`, cleared by stopAll), but only when the
//     boot pass found a file it may rotate: under a pipe or a TTY (a probe, a
//     dev server, npm start) nothing matches, so it checks nothing, spawns
//     nothing, logs nothing and arms no timer. stop() ends the timer, and a
//     pass still copying then unlinks its copy and skips the truncate.
//   pass() (exported for the probes) is one pass:
//   1. fstat fd 1 and fd 2 and find each one's file among logCandidates
//      (STATE_DIR/launchd.{out,err}.log, logs/server.log, logs/service.{out,err}.log)
//      by dev + inode. A fd that is not a regular file, or no candidate, does
//      nothing; a path is never acted on unless it IS the fd's file.
//   2. Prove each matched fd was opened O_APPEND, once per fd (the verdict is
//      kept): darwin `lsof -a -p <pid> -d <fds> -F fG +fg` (async execFile,
//      2 s timeout; the G field's file flags carry AP, or the 0x8 bit when lsof
//      prints them in hex), linux /proc/<pid>/fdinfo/<fd> `flags:` & 0o2000,
//      any other platform no check. A file is rotated only when every fd of
//      this process on it is proven: a truncate under a fd without O_APPEND
//      would leave its next write at the old offset, a hole of NUL bytes. A file
//      that is not is left alone for good, said in ONE warn line per boot.
//   3. Past maxBytes (the logging.maxBytes row, SCRIPTORIUM_LOG_MAX_BYTES:
//      10 MiB, at least 1 MiB; a file AT the cap stays), and with the volume's
//      free space (statfs) at least the file's size plus 64 MiB (else one warn
//      line and no copy: a copy must not take the last free space the state
//      files and transcripts need), copy it to `<file>.1.tmp` (a
//      stale one a killed pass left is unlinked first; created
//      O_EXCL|O_NOFOLLOW, 0600) through a second fd whose dev + inode are
//      checked again, in chunks off the event loop, datasync it, then in ONE
//      synchronous step copy what was appended meanwhile, fsync it, rename it
//      over `<file>.1` (the older generation goes only now), fsync the
//      directory (best effort) and ftruncate the fd to 0: the copy is on disk
//      before the truncate, and no line this process writes falls between the
//      copy and the truncate (another process's can: accepted). Writers on an
//      O_APPEND fd then continue at offset 0. One info line:
//      `rotated <file> (<bytes> bytes) to <file>.1`. A copy that fails, or
//      that stop() interrupts, unlinks its temp: the live file and the older
//      `.1` stay whole.
//   4. fchmod the live file 0600 (every pass, rotated, skipped or failed;
//      done before step 3).
// A failure is logged (warn) and the next pass tries again; the same failure
// again is not logged again until a pass gets past it. A pass never throws or
// rejects, so neither the boot nor the timer can end. Nothing runs at module
// load.
// Imports only built-ins and lifecycle.js (its bare interval): everything else
// arrives in the parameters (layering rule S2; statfs too, for the tests).
import { execFile as nodeExecFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { intervalEvery } from "./lifecycle.js";

export const LOG_ROTATE_TIMER = "logs.rotate";
export const LOG_ROTATE_EVERY_MS = 10 * 60_000;
export const LOG_ROTATE_DEFAULT_BYTES = 10_485_760;
export const LOG_ROTATE_MIN_BYTES = 1_048_576;
const LSOF_TIMEOUT_MS = 2000;
// O_APPEND: linux's open flag (fdinfo prints the open flags in octal), and
// macOS's (lsof's hex file flags are the kernel's f_flag: the open flags with
// the access mode bumped by one, so the append bit is unchanged).
const LINUX_O_APPEND = 0o2000;
const DARWIN_O_APPEND = 0x8;
const COPY_CHUNK_BYTES = 1 << 20;
// What the synchronous last step may still copy; above it another async
// round runs first (at most CATCH_UP_ROUNDS).
const SYNC_TAIL_BYTES = 256 * 1024;
const CATCH_UP_ROUNDS = 8;
// The free space a rotation leaves beside its copy, at least.
export const LOG_ROTATE_RESERVE_BYTES = 64 * 1_048_576;

// The files a pass may rotate: the service's log names under the state dir.
export function logCandidates(stateDir) {
  return [
    path.join(stateDir, "launchd.out.log"),
    path.join(stateDir, "launchd.err.log"),
    path.join(stateDir, "logs", "server.log"),
    path.join(stateDir, "logs", "service.out.log"),
    path.join(stateDir, "logs", "service.err.log"),
  ];
}

// lsof's -F G field (file flags; names after +fg, else hex) -> true, false or
// null (unreadable).
function appendFromFlags(value, platform) {
  const fileFlags = String(value).split(";")[0].trim();
  if (!fileFlags) return null;
  if (/^0x[0-9a-f]+$/i.test(fileFlags)) {
    return platform === "darwin" ? (Number.parseInt(fileFlags, 16) & DARWIN_O_APPEND) !== 0 : null;
  }
  return fileFlags.split(",").map((name) => name.trim()).includes("AP");
}

// `lsof -F fG +fg` output -> Map(fd -> true | false | null). Lines are
// p<pid>, f<fd>, G<flags>; a G line belongs to the f line above it.
export function parseLsofAppend(stdout, { platform = "darwin" } = {}) {
  const verdicts = new Map();
  let fd = null;
  for (const raw of String(stdout ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("p")) fd = null;
    else if (line.startsWith("f")) fd = /^f\d+$/.test(line) ? Number(line.slice(1)) : null;
    else if (line.startsWith("G") && fd !== null) verdicts.set(fd, appendFromFlags(line.slice(1), platform));
  }
  return verdicts;
}

// /proc/<pid>/fdinfo/<fd> text -> true, false or null (no flags line).
export function parseFdinfoAppend(text) {
  const match = /^flags:\s*([0-7]+)\s*$/m.exec(String(text ?? ""));
  return match ? (Number.parseInt(match[1], 8) & LINUX_O_APPEND) !== 0 : null;
}

function lsofAppend(fds, { pid, execFile, platform }) {
  return new Promise((resolve) => {
    const fail = (reason) => resolve(new Map(fds.map((fd) => [fd, { append: null, reason }])));
    try {
      execFile(
        "lsof",
        ["-a", "-p", String(pid), "-d", fds.join(","), "-F", "fG", "+fg"],
        { encoding: "utf8", timeout: LSOF_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            fail(`lsof failed (${error.killed ? "timed out" : error.code ?? error.message})`);
            return;
          }
          const parsed = parseLsofAppend(stdout, { platform });
          resolve(new Map(fds.map((fd) => {
            const append = parsed.has(fd) ? parsed.get(fd) : null;
            return [fd, { append, reason: append === null ? "lsof named no file flags" : "" }];
          })));
        },
      );
    } catch (error) {
      fail(`lsof failed (${error?.code ?? error?.message ?? error})`);
    }
  });
}

async function fdinfoAppend(fds, { pid, procRoot }) {
  const verdicts = new Map();
  for (const fd of fds) {
    try {
      const append = parseFdinfoAppend(await fs.readFile(path.join(procRoot, String(pid), "fdinfo", String(fd)), "utf8"));
      verdicts.set(fd, { append, reason: append === null ? "fdinfo has no flags line" : "" });
    } catch (error) {
      verdicts.set(fd, { append: null, reason: `fdinfo unreadable (${error?.code ?? error?.message})` });
    }
  }
  return verdicts;
}

// Each fd's O_APPEND verdict, {append: true | false | null, reason}. Never
// rejects: a check that cannot answer is null (unproven).
export async function checkAppend(fds, { platform = process.platform, pid = process.pid, execFile = nodeExecFile, procRoot = "/proc" } = {}) {
  if (platform === "darwin") return lsofAppend(fds, { pid, execFile, platform });
  if (platform === "linux") return fdinfoAppend(fds, { pid, procRoot });
  return new Map(fds.map((fd) => [fd, { append: null, reason: `no O_APPEND check on ${platform}` }]));
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function fstatFd(fd) {
  try {
    return fsSync.fstatSync(fd, { bigint: true });
  } catch {
    return null; // a closed fd: nothing to rotate
  }
}

// fd 1/2 -> the candidate each is: [{file, dev, ino, fds}], one entry per file
// (fd 1 and 2 often share one).
export function matchFds(fds, candidates) {
  const files = [];
  for (const file of candidates) {
    let stat;
    try {
      stat = fsSync.statSync(file, { bigint: true, throwIfNoEntry: false });
    } catch {
      stat = undefined; // an unreadable dir: not this fd's file
    }
    if (stat?.isFile()) files.push({ file, dev: stat.dev, ino: stat.ino });
  }
  const matches = new Map();
  for (const fd of fds) {
    const stat = fstatFd(fd);
    if (!stat?.isFile()) continue;
    const found = files.find((entry) => sameFile(entry, stat));
    if (!found) continue;
    const key = `${found.dev}:${found.ino}`;
    if (!matches.has(key)) matches.set(key, { ...found, fds: [] });
    matches.get(key).fds.push(fd);
  }
  return [...matches.values()];
}

async function copyRange(src, dst, from, to) {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let at = from;
  while (at < to) {
    const { bytesRead } = await src.read(buffer, 0, Math.min(COPY_CHUNK_BYTES, to - at), at);
    if (bytesRead === 0) break;
    await dst.write(buffer, 0, bytesRead, at);
    at += bytesRead;
  }
  return at;
}

function copyRangeSync(srcFd, dstFd, from, to) {
  const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1, to - from)));
  let at = from;
  while (at < to) {
    const bytesRead = fsSync.readSync(srcFd, buffer, 0, Math.min(buffer.length, to - at), at);
    if (bytesRead === 0) break;
    fsSync.writeSync(dstFd, buffer, 0, bytesRead, at);
    at += bytesRead;
  }
  return at;
}

async function unlinkIfThere(file) {
  await fs.unlink(file).catch((error) => {
    if (error?.code !== "ENOENT") throw error;
  });
}

// The rename into place durable before the truncate. Best effort: a file
// system that cannot fsync a directory still rotates.
function fsyncDirSync(dir) {
  let dirFd = null;
  try {
    dirFd = fsSync.openSync(dir, "r");
    fsSync.fsyncSync(dirFd);
  } catch {
    /* best effort */
  }
  try {
    if (dirFd !== null) fsSync.closeSync(dirFd);
  } catch {
    /* best effort */
  }
}

// statfs(dir) -> the bytes an unprivileged writer may still use, or null
// when it cannot say (then the copy is tried; a failed copy cleans up).
async function freeBytes(statfs, dir) {
  try {
    const stats = await statfs(dir);
    const free = Number(stats?.bavail) * Number(stats?.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

// Step 3's copy and truncate, `src` being the file opened read-only (its dev +
// inode checked): {bytes} once rotated, {stopped: true} when isStopped() turned
// true while it copied. Throws on a failure. Short of the rename, the temp is
// unlinked on the way out, so the older .1 and the live file stay whole.
async function copyThenTruncate({ file, fd, src, size, isStopped, info }) {
  const target = `${file}.1`;
  const temp = `${target}.tmp`;
  await unlinkIfThere(temp); // a copy a killed pass left
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fsSync.constants;
  const dst = await fs.open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  let renamed = false;
  try {
    await dst.chmod(0o600);
    let copied = await copyRange(src, dst, 0, size);
    for (let round = 0; round < CATCH_UP_ROUNDS; round += 1) {
      const grown = Number(fsSync.fstatSync(fd).size);
      if (grown - copied <= SYNC_TAIL_BYTES) break;
      copied = await copyRange(src, dst, copied, grown);
    }
    await dst.datasync(); // the bulk on disk off the loop; the sync step's fsync then has little left
    if (isStopped()) return { stopped: true };
    // One synchronous step: the rest, the copy on disk and in place, the
    // truncate and the line (the live file's first when it is stdout).
    const end = Number(fsSync.fstatSync(fd).size);
    if (end < copied) throw new Error(`${file} shrank while it was copied`);
    const bytes = copyRangeSync(src.fd, dst.fd, copied, end);
    fsSync.fsyncSync(dst.fd);
    fsSync.renameSync(temp, target);
    renamed = true;
    fsyncDirSync(path.dirname(file));
    fsSync.ftruncateSync(fd, 0);
    info(`rotated ${file} (${bytes} bytes) to ${target}`);
    return { bytes };
  } finally {
    await dst.close().catch(() => {});
    if (!renamed) await unlinkIfThere(temp).catch(() => {});
  }
}

export function createLogRotation({
  stateDir,
  maxBytes = LOG_ROTATE_DEFAULT_BYTES,
  platform = process.platform,
  logger = console,
  every = intervalEvery,
  execFile = nodeExecFile,
  pid = process.pid,
  procRoot = "/proc",
  fds = [1, 2],
  candidates = stateDir ? logCandidates(stateDir) : [],
  everyMs = LOG_ROTATE_EVERY_MS,
  statfs = (dir) => fs.statfs(dir),
} = {}) {
  const limit = Math.max(LOG_ROTATE_MIN_BYTES, Number.isFinite(maxBytes) ? maxBytes : LOG_ROTATE_DEFAULT_BYTES);
  // fd -> {append, reason}: each fd is checked once (its open flags never change).
  const verdicts = new Map();
  const warned = new Set();
  // file -> the kind of the last failure or skip warned for it, so a pass
  // that meets the same one again (every 10 minutes) does not log it again.
  const lastTrouble = new Map();
  let started = false;
  let stopped = false;
  let busy = false;
  let cancelEvery = null;
  const info = (line) => logger.info?.(line);
  const warn = (line) => logger.warn?.(line);
  const trouble = (file, kind, line) => {
    if (lastTrouble.get(file) === kind) return;
    lastTrouble.set(file, kind);
    warn(line);
  };

  async function verify(matches) {
    const unchecked = [...new Set(matches.flatMap((match) => match.fds))].filter((fd) => !verdicts.has(fd));
    if (unchecked.length) {
      for (const [fd, verdict] of await checkAppend(unchecked, { platform, pid, execFile, procRoot })) verdicts.set(fd, verdict);
    }
    const allowed = [];
    const refused = [];
    for (const match of matches) {
      const bad = match.fds.filter((fd) => verdicts.get(fd)?.append !== true);
      if (!bad.length) {
        allowed.push(match);
        continue;
      }
      if (warned.has(match.file)) continue;
      warned.add(match.file);
      refused.push(`${match.file} (${bad.map((fd) => {
        const verdict = verdicts.get(fd);
        return verdict?.append === false
          ? `fd ${fd} is not O_APPEND: a truncate would leave a hole of NUL bytes`
          : `fd ${fd}: O_APPEND unproven, ${verdict?.reason || "no answer"}`;
      }).join("; ")})`);
    }
    if (refused.length) warn(`not rotating ${refused.join(", ")}`);
    return allowed;
  }

  // One file: {file, rotated, bytes}, plus `skipped` when it is over the cap
  // but was not copied. Throws on a failure (pass() logs it).
  async function rotate(match) {
    const fd = match.fds[0];
    const now = fstatFd(fd);
    if (!now || !sameFile(now, match)) return { file: match.file, rotated: false };
    // Step 4 first, so a pass whose copy then fails or is skipped still
    // leaves the live file 0600.
    fsSync.fchmodSync(fd, 0o600);
    const size = Number(now.size);
    if (size <= limit) return { file: match.file, rotated: false, bytes: 0 };
    const free = await freeBytes(statfs, path.dirname(match.file));
    if (free !== null && free < size + LOG_ROTATE_RESERVE_BYTES) {
      trouble(match.file, "low-space", `not rotating ${match.file} for now: ${size} bytes to copy, ${free} free on its volume ` +
        `(a copy leaves at least ${LOG_ROTATE_RESERVE_BYTES})`);
      return { file: match.file, rotated: false, bytes: 0, skipped: "low-space" };
    }
    const src = await fs.open(match.file, "r");
    try {
      const opened = await src.stat({ bigint: true });
      if (!sameFile(opened, match)) throw new Error(`${match.file} is no longer the fd's file`);
      const copy = await copyThenTruncate({ file: match.file, fd, src, size, isStopped: () => stopped, info });
      return copy.stopped ? { file: match.file, rotated: false, stopped: true } : { file: match.file, rotated: true, bytes: copy.bytes };
    } finally {
      await src.close().catch(() => {});
    }
  }

  // One pass: {matched, allowed, results}. Never rejects.
  async function pass() {
    if (stopped || busy) return { matched: 0, allowed: 0, results: [] };
    busy = true;
    try {
      const matches = matchFds(fds, candidates);
      if (!matches.length) return { matched: 0, allowed: 0, results: [] };
      const allowed = await verify(matches);
      const results = [];
      for (const match of allowed) {
        if (stopped) break;
        try {
          const result = await rotate(match);
          if (!result.skipped && !result.stopped) lastTrouble.delete(match.file);
          results.push(result);
        } catch (error) {
          const message = error?.message || String(error);
          trouble(match.file, `failed: ${message}`, `${match.file}: rotation failed: ${message}`);
          results.push({ file: match.file, rotated: false, error: message });
        }
      }
      return { matched: matches.length, allowed: allowed.length, results };
    } catch (error) {
      warn(`pass failed: ${error?.message || error}`);
      return { matched: 0, allowed: 0, results: [], error: error?.message || String(error) };
    } finally {
      busy = false;
    }
  }

  // The boot pass, then the timer when it found a file it may rotate. Returns
  // the boot pass's promise (resolves with its result; never rejects).
  function start() {
    if (started) return null;
    started = true;
    return pass().then((result) => {
      if (!stopped && result.allowed > 0) {
        try {
          cancelEvery = every(LOG_ROTATE_TIMER, everyMs, () => pass()) ?? null;
        } catch (error) {
          warn(`the ${LOG_ROTATE_TIMER} timer could not start: ${error?.message || error}`);
        }
      }
      return result;
    });
  }

  function stop() {
    stopped = true;
    cancelEvery?.();
    cancelEvery = null;
  }

  return { start, stop, pass, limit, armed: () => cancelEvery !== null };
}
