// @ts-check
// THE temp+rename persistence primitive. Every JSON/text state file the app
// writes goes through here (the three stores, the terminal registry, the Slack
// notif state, requests, the notif config, and the legacy widget writers):
// write a `${target}.<pid>.tmp` sibling, fsync-free rename over the target so a
// crash/SIGKILL mid-write can never leave a torn file, and RETHROW on any failure
// (callers such as saveTerminalRegistry's rollback branches rely on the throw).
//
// Consolidated from three drifted copies:
// notification-store/workspace-store's plain `writeAtomic` and task-store's
// `writeAtomic` + `makePrivate` (0o600, chmod-strict tmp+dest). The daemon-owned
// ptyhost transcripts are NOT written through here — the daemon is their sole
// writer/trimmer.
import fsSync from "node:fs";
import path from "node:path";

// Resolve the real write target. A worktree's `.env.local` is a symlink into the
// main checkout (scripts/wt.sh); renaming a tmp file onto the symlink PATH would
// replace the link with a detached regular file (main's file never updated, the
// live server never sees the change). Following the link means the tmp sibling
// lands next to — and renames over — the real file, leaving the symlink intact.
// State files are never symlinks, so this is a no-op for them.
export function resolveWriteTarget(file) {
  try {
    if (fsSync.lstatSync(file).isSymbolicLink()) return fsSync.realpathSync(file);
  } catch {
    // ENOENT (first write) or any stat error: write at the given path.
  }
  return file;
}

// chmod `file` to `mode` (0o600 by default). ENOENT -> false (nothing to tighten);
// any other error -> throw when `strict`, else warn via `log` and return false.
// Moved from task-store's makePrivate (the "task store" prefix dropped).
export function chmodPrivate(file, { mode = 0o600, strict = false, log = console } = {}) {
  try {
    fsSync.chmodSync(file, mode);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    if (strict) throw error;
    log.warn?.(`could not tighten ${path.basename(file)} permissions:`, error.message);
    return false;
  }
  return true;
}

// Every write is private by default (0o600): state files hold transcripts'
// metadata, tokens and message text. An explicit mode wins (viewer-bin's 0755
// shims and 0644 data files).
export const DEFAULT_WRITE_MODE = 0o600;

function writeAtomicRaw(file, text, mode = DEFAULT_WRITE_MODE) {
  const target = resolveWriteTarget(file);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fsSync.mkdirSync(path.dirname(target), { recursive: true });
    fsSync.writeFileSync(tmp, text, { encoding: "utf8", mode });
    // writeFileSync preserves an existing tmp's mode; tighten it explicitly before
    // the rename, then tighten the destination too (a pre-existing file created by
    // an older version under a permissive umask).
    chmodPrivate(tmp, { mode, strict: true });
    fsSync.renameSync(tmp, target);
    chmodPrivate(target, { mode, strict: true });
  } catch (error) {
    // Never leave a torn tmp sibling behind (it would dirty a tracked dir / linger
    // in the state dir). Best-effort cleanup, then rethrow so the caller decides.
    try {
      fsSync.unlinkSync(tmp);
    } catch {
      /* already gone / best effort */
    }
    throw error;
  }
}

// Atomically write `payload` as pretty JSON with a trailing newline (the byte
// shape every state-dir reader/probe expects). `mode` (default 0o600) is set on
// the tmp AND the destination.
export function writeAtomicJson(file, payload, { mode = DEFAULT_WRITE_MODE, pretty = true } = {}) {
  const text = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  writeAtomicRaw(file, `${text}\n`, mode);
}

// Atomically write a raw string (exact bytes, no trailing newline appended). For
// non-JSON targets (viewer-bin.js's shims, a marker file). `mode` defaults to
// 0o600 like writeAtomicJson.
export function writeAtomicText(file, text, { mode = DEFAULT_WRITE_MODE } = {}) {
  writeAtomicRaw(file, text, mode);
}

// Move a file a reader could not parse aside as `<file>.corrupt-<ts>` so boot can
// proceed on defaults while the only copy is preserved for hand recovery. ENOENT
// is swallowed (nothing to quarantine); a failed rename warns but never throws.
// Returns the quarantined path, or null when nothing was moved (callers that
// report the quarantine name the real file; the rest ignore it).
export function quarantineCorruptFile(file, log = console) {
  const target = `${file}.corrupt-${Date.now()}`;
  try {
    fsSync.renameSync(file, target);
    log.warn?.(`quarantined corrupt file ${path.basename(file)}`);
    return target;
  } catch (error) {
    if (error.code !== "ENOENT") log.warn?.(`could not quarantine ${path.basename(file)}:`, error.message);
    return null;
  }
}

// Every debounced saver this process made (phase 4 increment 4.7), in memory
// only: flushPendingSavers, the exit's backstop, flushes any that is still
// pending after the lifecycle's flushes, so a store that never registered its
// flush loses no save. dispose() takes a saver out.
const liveSavers = new Set();

// A debounced saver around a synchronous `save(): boolean`. saveSoon coalesces to
// one save per debounce window and RE-ARMS itself if save() returns false (a
// transient write failure retries). flush() cancels the timer, saves now, re-arms
// on failure, and returns { ok }. Generalized from task-store's saveSoon/flush.
export function createDebouncedSaver({ save, debounceMs, log = console, label = "store" }) {
  let timer = null;
  // A flush() whose save failed, with no change since: the backstop then names
  // a failed write, not a store the lifecycle never flushed.
  let flushFailed = false;
  function arm() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!save()) arm();
    }, debounceMs);
    timer.unref?.();
  }
  function saveSoon() {
    flushFailed = false;
    arm();
  }
  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const ok = save();
    flushFailed = !ok;
    if (!ok) {
      log.warn?.(`${label}: flush could not persist; retrying in the background`);
      arm();
    }
    return { ok };
  }
  function cancel() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
  const saver = {
    label,
    saveSoon,
    flush,
    cancel,
    dispose() {
      liveSavers.delete(saver);
    },
    get pending() {
      return timer !== null;
    },
    get flushFailed() {
      return flushFailed;
    },
  };
  liveSavers.add(saver);
  return saver;
}

// The exit backstop: flush every live saver still pending, logging each one. A
// normal shutdown logs nothing here, since every store flushes through the
// lifecycle first. A `backstop flushed` line names a store the lifecycle never
// flushed; `backstop retried` names one whose own flush just failed to write.
export function flushPendingSavers(log = console) {
  for (const saver of [...liveSavers]) {
    if (!saver.pending) continue;
    log.warn?.(
      saver.flushFailed
        ? `[lifecycle] backstop retried ${saver.label} (its flush failed)`
        : `[lifecycle] backstop flushed ${saver.label}`,
    );
    try {
      saver.flush();
    } catch (error) {
      log.warn?.(`[lifecycle] backstop flush of ${saver.label} failed:`, error?.message || error);
    }
  }
}
