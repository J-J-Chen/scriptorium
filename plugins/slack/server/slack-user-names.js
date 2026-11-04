// Durable, identity-scoped Slack user names (STATE_DIR/slack-user-names.json).
//
// The shared directory (slack-directory.js) learns id -> profile from users.info,
// users.list and Socket events, but only in memory: every restart began cold, so
// the first Messages open after a deploy showed raw U-ids until a 150ms-budgeted
// users.info caught up. This store is the directory's disk tier. server.js binds
// it to the directory's confirmed owner ("TEAM:USER"), restores that owner's names
// as STALE directory entries (displayed at once, refreshed by the next read) and
// records every fenced name the directory learns afterwards.
//
// Privacy: ONE identity per file — binding another identity forgets the file's
// names (and the next save rewrites it). Only display strings and an avatar URL
// are kept; never a token, email, title or raw Slack payload. The file is 0o600
// (atomic write + a strict chmod on load, like slack-search-history.js).
//
// The file loads through state-files.js (row `slack-user-names`, phase 2
// increment 2.2b): something that isn't a regular file, a corrupt or mis-shaped
// file and one below v1 (version-less included) are moved aside with a card; a
// newer version's file is served read-only and never written; a file over the
// read limit, or one that can't be stat'ed or tightened to 0600, keeps the names
// in memory only with the file untouched. The keys a newer version wrote stay at
// the top and per entry until this version re-records that user; another
// identity's bind and a Disconnect purge drop them.
//
// DI like slack-notif-state.js: the atomic-json helpers are injected so the probe
// runs the real ones over a temp dir; the state-files names come from the SDK.

import fsSync from "node:fs";
import path from "node:path";

import { isPlainObject, loadStateFile, quarantineStateFile, stateFileRow, toFiniteNumber } from "../../../plugin-sdk.js";
import { safeHttpUrl, slackProfileLabel } from "./slack-common.js";

// slack-user-names.json: its name, version and newer mode come from the
// STATE_FILES row. A bump needs a loadStateFile migration (there is none yet).
const ROW = stateFileRow("slack-user-names");
// The top-level keys this version writes; any other is a newer version's and is
// written back as it was read.
const FILE_KEYS = ["version", "identityKey", "users"];

const IDENTITY_RE = /^[A-Z0-9]{1,128}:[A-Z0-9]{1,128}$/;
const USER_ID_RE = /^[UW][A-Z0-9]{1,63}$/;
const MAX_NAME_CHARS = 256;
const MAX_AVATAR_CHARS = 1024;
// A re-observed, unchanged name refreshes its lastSeen at most this often, so
// the per-read re-seeds of a busy timeline never turn into a save per read.
const SEEN_REFRESH_MS = 24 * 60 * 60_000;

function nameField(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return "";
  return text.slice(0, MAX_NAME_CHARS);
}

// The stored entry: d/r/n = display_name/real_name/handle, a = avatar, s = lastSeen.
function entryFromProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  const entry = {
    d: nameField(profile.display_name),
    r: nameField(profile.real_name),
    n: nameField(profile.name),
  };
  if (!entry.d && !entry.r && !entry.n) return null;
  const a = safeHttpUrl(profile.image_72, { maxChars: MAX_AVATAR_CHARS });
  if (a) entry.a = a;
  return entry;
}

// Back to the directory's compact profile shape (compactUserProfile).
function profileFromEntry(entry) {
  return { display_name: entry.d, real_name: entry.r, name: entry.n, image_72: entry.a || null };
}

// "Unchanged" means the same displayed label and avatar. users.info keeps an
// empty display_name while the users.list seed carries the folded label in it,
// so the raw fields differ for one person; comparing them would rewrite the
// whole file each time the two paths alternate.
function sameEntry(left, right) {
  return (
    slackProfileLabel(profileFromEntry(left)) === slackProfileLabel(profileFromEntry(right)) &&
    (left.a || "") === (right.a || "")
  );
}

export function createSlackUserNameStore({
  path: file,
  writeAtomicJson,
  createDebouncedSaver,
  chmodPrivate,
  // loadStateFile's backup dir (older files; default <dir>/backups) and problem
  // sink (corrupt or newer files: server.js's reporter turns them into cards).
  backupDir,
  onStateProblem,
  now = Date.now,
  maxEntries = 5_000,
  maxAgeMs = 90 * 24 * 60 * 60_000,
  maxFileBytes = 4 * 1024 * 1024,
  debounceMs = 2_000,
  log = console,
}) {
  const problemOpts = {
    name: ROW.name, cardKey: ROW.cardKey, log,
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
  };
  // id -> entry, least recently seen first (the eviction order).
  let users = new Map();
  // The identity the in-memory names belong to (from the file, or the last bind).
  let fileIdentity = null;
  // The identity currently allowed to record; null = recording is off.
  let boundIdentity = null;
  // A file we could not read (not ENOENT, not corrupt) or one over the read
  // limit is never overwritten: the store degrades to memory-only for this
  // process.
  let disabled = false;
  // A newer version's file: served from memory, never written (save() answers
  // true without writing, so the debounce does not retry).
  let readOnlyNewer = false;
  // The file's own top level as read, with this version's keys emptied: unknown
  // keys keep their values and their place when the file is written back.
  let rawTop = {};

  // Age + count bound, oldest first. Called on load, bind and save.
  function prune() {
    const cutoff = now() - maxAgeMs;
    for (const [id, entry] of users) {
      if (entry.s < cutoff) users.delete(id);
    }
    while (users.size > maxEntries) users.delete(users.keys().next().value);
  }

  // Disk only (load): every known field is set here, so a raw value never leaks
  // through unchecked; any other key is kept as written (profileFromEntry reads
  // d, r, n and a only, so it never reaches the directory).
  function normalizeStored(id, raw, at) {
    if (!USER_ID_RE.test(id) || !isPlainObject(raw)) return null;
    const entry = entryFromProfile({ display_name: raw.d, real_name: raw.r, name: raw.n, image_72: raw.a });
    // toFiniteNumber, not Number(): an object whose toString is not callable
    // would throw.
    const seen = toFiniteNumber(raw.s, NaN);
    if (!entry || !Number.isSafeInteger(seen) || seen <= 0) return null;
    // A future lastSeen (clock skew, hand edit) must not make an entry immortal.
    const out = { ...raw, d: entry.d, r: entry.r, n: entry.n, s: Math.min(seen, at) };
    if (entry.a) out.a = entry.a;
    else delete out.a;
    return out;
  }

  function validateFile(json) {
    if (!isPlainObject(json)) return "is not an object";
    if (!IDENTITY_RE.test(typeof json.identityKey === "string" ? json.identityKey : "")) return "has no valid identity";
    if (!isPlainObject(json.users)) return "users is not an object";
    return true;
  }

  function load() {
    users = new Map();
    fileIdentity = null;
    boundIdentity = null;
    disabled = false;
    readOnlyNewer = false;
    rawTop = {};
    // Before the read: something that isn't a regular file is moved aside
    // unread, and a permissive file is tightened to 0600. A file over the read
    // limit, or a stat or chmod that fails (not ENOENT), keeps the names in
    // memory only with the file untouched: its version is unknown, and a newer
    // version's file is never moved aside or written over.
    try {
      const stat = fsSync.statSync(file);
      if (!stat.isFile()) {
        quarantineStateFile(file, { ...problemOpts, detail: "is not a regular file" });
        return stats();
      }
      if (stat.size > maxFileBytes) {
        disabled = true;
        log.warn?.(
          `[state] ${ROW.name}: ${path.basename(file)} is over its ${maxFileBytes}-byte read limit; keeping names in memory only, the file untouched`,
        );
        return stats();
      }
      chmodPrivate(file, { strict: true, log });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        disabled = true;
        log.warn?.(
          `[state] ${ROW.name}: ${path.basename(file)} is unavailable (${error?.code || "error"}); keeping names in memory only, the file untouched`,
        );
        return stats();
      }
    }
    // No migrations: the store has written version 1 since it was created; a
    // version-less file is below minVersion and is moved aside.
    const loaded = loadStateFile(file, {
      ...problemOpts, version: ROW.version, minVersion: ROW.minVersion, newerMode: ROW.newer, validate: validateFile,
      defaults: () => null, backupDir,
    });
    readOnlyNewer = loaded.status === "newer";
    const raw = loaded.data;
    if (!isPlainObject(raw)) return stats();
    rawTop = { ...raw };
    for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
    try {
      const at = now();
      // The file is written newest first; reverse it before the (stable) sort
      // so entries seen in the same millisecond (one users.list sweep) keep
      // their eviction order across a reload instead of flipping each boot.
      const entries = Object.entries(raw.users)
        .reverse()
        .map(([id, value]) => [id, normalizeStored(id, value, at)])
        .filter(([, entry]) => entry)
        .sort((left, right) => left[1].s - right[1].s);
      fileIdentity = raw.identityKey;
      users = new Map(entries);
      prune();
    } catch (error) {
      // A file that parsed and validated but still cannot be applied: start
      // empty rather than crash the boot, and move a current-version file aside
      // (a newer one stays where it is, unwritten).
      users = new Map();
      fileIdentity = null;
      rawTop = {};
      if (!readOnlyNewer) {
        quarantineStateFile(file, { ...problemOpts, detail: `could not be loaded (${error?.name || "Error"})` });
      }
    }
    return stats();
  }

  function save() {
    if (disabled || readOnlyNewer || !fileIdentity) return true;
    prune();
    const payload = { ...rawTop, version: ROW.version, identityKey: fileIdentity, users: {} };
    // Newest first until the byte budget is spent (compact JSON + the trailing
    // newline writeAtomicJson appends), so a pathological set can never grow
    // the file past what load() accepts.
    let bytes = Buffer.byteLength(JSON.stringify(payload)) + 1;
    for (const [id, entry] of [...users].reverse()) {
      const size = Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(entry)) + 2;
      if (bytes + size > maxFileBytes) break;
      bytes += size;
      payload.users[id] = entry;
    }
    try {
      writeAtomicJson(file, payload, { mode: 0o600, pretty: false });
      return true;
    } catch (error) {
      log.warn?.("Unable to persist Slack user names:", error.message);
      return false;
    }
  }

  const saver = createDebouncedSaver({ save, debounceMs, log, label: "slack user names" });

  // Allow recording for `identityKey` and return its restored names, oldest first
  // ([id, compact profile] pairs). Names from another identity are forgotten,
  // never handed over. Binding the same identity again (a token rotation, a
  // directory hard reset) returns everything recorded so far.
  function bind(identityKey) {
    if (!IDENTITY_RE.test(identityKey || "")) {
      boundIdentity = null;
      return [];
    }
    if (fileIdentity !== identityKey) {
      const hadOther = fileIdentity !== null || users.size > 0;
      users = new Map();
      fileIdentity = identityKey;
      // The file's unknown keys may be the other owner's: never handed over.
      rawTop = {};
      if (hadOther) saver.saveSoon();
    }
    boundIdentity = identityKey;
    prune();
    return [...users].map(([id, entry]) => [id, profileFromEntry(entry)]);
  }

  // Stop recording (the directory was hard-reset). Memory is kept so a rebind
  // to the same identity restores it.
  function unbind() {
    boundIdentity = null;
  }

  function record(id, profile) {
    if (!boundIdentity || !USER_ID_RE.test(id || "")) return false;
    const next = entryFromProfile(profile);
    if (!next) return false;
    const at = now();
    const previous = users.get(id);
    if (previous && sameEntry(previous, next) && at - previous.s < SEEN_REFRESH_MS) return false;
    next.s = at;
    users.delete(id);
    users.set(id, next);
    while (users.size > maxEntries) users.delete(users.keys().next().value);
    saver.saveSoon();
    return true;
  }

  function flush() {
    return saver.pending ? saver.flush() : { ok: true };
  }

  // Disconnect (2.7): forget every name and remove the file; recording stays
  // off until a Connect binds an identity again. False when the file stays.
  // The file's unknown keys go with it; a newer version's file, or one kept
  // memory-only (oversize, unchmoddable), is removed too, and once it is gone
  // the next Connect writes a fresh one.
  function purge() {
    saver.cancel();
    users = new Map();
    fileIdentity = null;
    boundIdentity = null;
    rawTop = {};
    try {
      fsSync.rmSync(file, { force: true });
      readOnlyNewer = false;
      disabled = false;
      return true;
    } catch (error) {
      log.warn?.("Unable to remove the Slack user names file:", error.message);
      return false;
    }
  }

  function stats() {
    return {
      entries: users.size,
      fileIdentity,
      boundIdentity,
      pendingSave: saver.pending,
      disabled,
      readOnly: readOnlyNewer,
    };
  }

  return {
    load,
    bind,
    unbind,
    record,
    flush,
    purge,
    stats,
    get fileIdentity() {
      return fileIdentity;
    },
    get boundIdentity() {
      return boundIdentity;
    },
  };
}
