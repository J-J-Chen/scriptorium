// Identity-scoped questions and bounded result snapshots. Every mutation commits
// atomically before changing memory; run IDs fence late saves after deletion,
// clearing history, or starting the same question again.
//
// The file loads through state-files.js (row `slack-search-history`, phase 2
// increment 2.2b): something that isn't a regular file, a corrupt or mis-shaped
// file and one below v1 (version-less included) are moved aside with a card; a
// v1 file is backed up and read as it is (the entries read both versions); a
// newer version's file is served read-only and never written (mutations change
// memory only). A file over the read limit, or one that can't be stat'ed or
// tightened to 0600, is left untouched and history answers 503
// history_unavailable. Metadata over the write budget at load (results already
// dropped) is quarantined (a newer file stays, served empty). Keys a newer
// version wrote stay at the top and per entry (a re-asked question keeps its
// entry's); a result and its filters are rebuilt, and an unknown identity key
// is dropped. list() and get() return known fields only. clearAll()
// (Disconnect) drops them with the file.
import fsSync from "node:fs";
import { randomUUID } from "node:crypto";
import {
  chmodPrivate, isPlainObject, loadStateFile, quarantineStateFile, stateFileRow, writeAtomicJson,
} from "../../../plugin-sdk.js";
import { isSlackTimestamp, safeHttpUrl } from "./slack-common.js";
import {
  normalizeSlackSearchCapabilities, normalizeSlackSearchInput, slackSearchAccess,
  slackSearchFingerprint, SlackSearchError, validateSlackSearchAnswer,
} from "./slack-search-model.js";

// slack-search-history.json: its name, version (2), oldest readable version (1)
// and newer mode come from the STATE_FILES row.
const ROW = stateFileRow("slack-search-history");
const VERSION = ROW.version;
// The top-level keys this version writes; any other is a newer version's and is
// written back as it was read.
const FILE_KEYS = ["version", "identities"];
// An entry's known keys: every other is a newer version's, kept on disk and
// never returned by list() or get().
const ENTRY_KEYS = [
  "id", "query", "filters", "mode", "priorQuestions", "createdAt", "updatedAt", "runId", "result", "resultRunId",
];
const ENTRY_KEY_SET = new Set(ENTRY_KEYS);
// Over this the file is not read: history is unavailable, the file untouched.
const MAX_READ_BYTES = 16 * 1024 * 1024;
const ENTRY_ID = /^[a-zA-Z0-9-]{1,80}$/;
const SOURCE_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const CHANNEL_ID = /^[CDG][A-Z0-9]{1,63}$/;
const USER_ID = /^[UW][A-Z0-9]{1,63}$/;
const byteLength = (value) => Buffer.byteLength(JSON.stringify(value));
const text = (value, max) => typeof value === "string" ? value.replace(/\0/g, "").slice(0, max) : "";

function validIdentity(key) {
  return typeof key === "string" && /^[A-Z0-9]{1,64}:[A-Z0-9]{1,64}$/.test(key);
}

function sourceLink(value) {
  const safe = safeHttpUrl(value, { maxChars: 4_000 });
  if (!safe) return null;
  const url = new URL(safe);
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com") || url.hostname.endsWith(".slack-gov.com"))
    ? safe : null;
}

function normalizeSource(raw, channelTypes) {
  if (!raw || typeof raw.id !== "string" || !SOURCE_ID.test(raw.id) ||
      !CHANNEL_ID.test(raw.channelId || "") || !isSlackTimestamp(raw.ts)) return null;
  const permalink = sourceLink(raw.permalink);
  const type = raw.conversationType;
  if (!permalink || !(channelTypes.includes(type) || (type === "channel" && channelTypes.includes("public_channel") &&
      channelTypes.includes("private_channel")) || (type === "conversation" && channelTypes.includes("private_channel") &&
      channelTypes.includes("mpim"))) || (raw.channelId.startsWith("D") && type !== "im")) return null;
  const seen = new Set([raw.ts]);
  const context = (Array.isArray(raw.context) ? raw.context.slice(0, 4) : []).flatMap((item) => {
    if (!isSlackTimestamp(item?.ts) || seen.has(item.ts)) return [];
    seen.add(item.ts);
    return [{ ts: item.ts, userId: USER_ID.test(item.userId || "") ? item.userId : "",
      userName: text(item.userName, 256), text: text(item.text, 1_000) }];
  });
  return {
    id: raw.id, channelId: raw.channelId, channelName: text(raw.channelName, 256) || raw.channelId,
    conversationType: type, conversationLabel: text(raw.conversationLabel, 300),
    userId: USER_ID.test(raw.userId || "") ? raw.userId : "", userName: text(raw.userName, 256),
    ts: raw.ts, ...(isSlackTimestamp(raw.threadTs) ? { threadTs: raw.threadTs } : {}),
    text: text(raw.text, 6_000), permalink, context,
  };
}

function normalizeResearch(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = { limited: raw.limited === true };
  for (const key of ["calls", "searches", "reads", "sources", "verificationRejected"]) {
    if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) result[key] = Math.min(raw[key], 10_000);
  }
  return result;
}

function normalizeResult(raw, savedAt, maxBytes) {
  try {
    if (!raw || !Number.isFinite(savedAt) || typeof raw.accessKey !== "string" || raw.accessKey.length > 500 ||
        !Array.isArray(raw.matches) || raw.matches.length > 100) return null;
    const capabilities = JSON.parse(raw.accessKey);
    if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return null;
    const accessKey = JSON.stringify(normalizeSlackSearchCapabilities(capabilities));
    const { coverage, channelTypes, missingScopes } = slackSearchAccess(capabilities);
    const seen = new Set();
    const matches = raw.matches.flatMap((candidate) => {
      const source = normalizeSource(candidate, channelTypes);
      if (!source || seen.has(source.id)) return [];
      seen.add(source.id);
      return [source];
    });
    if (matches.length !== raw.matches.length) return null;
    const answer = raw.answer == null ? null : validateSlackSearchAnswer(raw.answer, matches);
    if (!Array.isArray(raw.sourceIdsUsed) || raw.sourceIdsUsed.length > 100 ||
        raw.sourceIdsUsed.some((id) => !seen.has(id))) return null;
    const sourceIdsUsed = [...new Set(raw.sourceIdsUsed)];
    // An answer may cite only sources actually supplied to the model.
    if (answer?.paragraphs.some((paragraph) => paragraph.sourceIds.some((id) => !sourceIdsUsed.includes(id)))) return null;
    const result = { savedAt, accessKey, coverage, channelTypes, missingScopes, matches, answer, sourceIdsUsed,
      research: normalizeResearch(raw.research) };
    if (byteLength(result) > maxBytes) {
      // Preserve answer citations first. Context and uncited search matches can
      // be omitted when a large Unicode-heavy snapshot reaches its byte budget.
      for (const match of matches) match.context = [];
      const cited = new Set(answer?.paragraphs.flatMap((paragraph) => paragraph.sourceIds) || []);
      for (let index = matches.length - 1; index >= 0 && byteLength(result) > maxBytes; index--) {
        if (!cited.has(matches[index].id)) matches.splice(index, 1);
      }
      const retained = new Set(matches.map((match) => match.id));
      result.sourceIdsUsed = sourceIdsUsed.filter((id) => retained.has(id));
    }
    return byteLength(result) <= maxBytes ? result : null;
  } catch { return null; }
}

// An entry's keys this version does not know (a newer version's), as read.
function extrasOf(entry) {
  if (!isPlainObject(entry)) return {};
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !ENTRY_KEY_SET.has(key)));
}

// An entry's known keys only (get()).
function knownOf(entry) {
  return Object.fromEntries(ENTRY_KEYS.filter((key) => Object.hasOwn(entry, key)).map((key) => [key, entry[key]]));
}

function normalizeEntries(entries, maxResultBytes) {
  const fingerprints = new Set(), ids = new Set();
  return entries.flatMap((entry) => {
    try {
      if (!entry || typeof entry.id !== "string" || !ENTRY_ID.test(entry.id) || ids.has(entry.id) ||
          !Number.isFinite(entry.createdAt) || !Number.isFinite(entry.updatedAt)) return [];
      const input = normalizeSlackSearchInput(entry);
      const fingerprint = slackSearchFingerprint(input);
      if (fingerprints.has(fingerprint)) return [];
      fingerprints.add(fingerprint); ids.add(entry.id);
      const result = normalizeResult(entry.result, entry.result?.savedAt, maxResultBytes);
      // Unknown keys first, then every known one rebuilt (filters and result
      // included), so a raw known value never leaks through unchecked.
      return [{ ...extrasOf(entry), id: entry.id, ...input, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
        ...(typeof entry.runId === "string" && ENTRY_ID.test(entry.runId) ? { runId: entry.runId } : {}),
        ...(result ? { result, ...(typeof entry.resultRunId === "string" && ENTRY_ID.test(entry.resultRunId)
          ? { resultRunId: entry.resultRunId } : {}) } : {}) }];
    } catch { return []; }
  }).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
}

// Built from known keys only: a newer version's entry keys never reach a list.
function metadata(entry) {
  const { id, query, filters, mode, priorQuestions, createdAt, updatedAt, result } = entry;
  return { id, query, filters, mode, priorQuestions, createdAt, updatedAt, hasResult: !!result, ...(result ? {
    resultSavedAt: result.savedAt, resultKind: result.answer ? "answer" : "messages", messageCount: result.matches.length,
  } : {}) };
}

export function createSlackSearchHistory({ path, now = Date.now, write = writeAtomicJson, log = console,
  maxResultBytes = 400 * 1024, maxIdentityBytes = 10 * 1024 * 1024, maxFileBytes = 12 * 1024 * 1024,
  // loadStateFile's backup dir (older files; default <dir>/backups) and problem
  // sink (corrupt or newer files: server.js's reporter turns them into cards).
  backupDir, onStateProblem }) {
  const problemOpts = {
    name: ROW.name, cardKey: ROW.cardKey, log,
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
  };
  let identities = Object.create(null);
  let loadFailure = false;
  // A newer version's file: served from memory, never written.
  let readOnlyNewer = false;
  // The file's own top level as read, with this version's keys emptied: unknown
  // keys keep their values and their place when the file is written back.
  let rawTop = {};

  function bound(next) {
    const copies = Object.fromEntries(Object.entries(next).map(([key, entries]) => [key, entries.map((entry) => ({ ...entry }))]));
    const oldest = (entries) => entries.filter((entry) => entry.result).sort((a, b) => a.result.savedAt - b.result.savedAt);
    const drop = (entry) => { delete entry.result; delete entry.resultRunId; };
    for (const entries of Object.values(copies)) {
      for (const entry of oldest(entries)) {
        if (byteLength(entries) <= maxIdentityBytes) break;
        drop(entry);
      }
    }
    // The whole file as written: the unknown top-level keys count too.
    const fileOf = () => ({ ...rawTop, version: VERSION, identities: copies });
    for (const entry of oldest(Object.values(copies).flat())) {
      if (byteLength(fileOf()) + 1 <= maxFileBytes) break;
      drop(entry);
    }
    if (byteLength(fileOf()) + 1 > maxFileBytes) throw new Error("History metadata exceeds budget");
    return copies;
  }

  function load() {
    // Before the read: something that isn't a regular file is moved aside
    // unread, and a permissive file is tightened to 0600. A file over the read
    // limit, or a stat or chmod that fails (not ENOENT), leaves history
    // unavailable with the file untouched: its version is unknown, and a newer
    // version's file is never moved aside or written over.
    try {
      const stat = fsSync.statSync(path);
      if (!stat.isFile()) {
        quarantineStateFile(path, { ...problemOpts, detail: "is not a regular file" });
        return;
      }
      if (stat.size > MAX_READ_BYTES) {
        loadFailure = true;
        log.warn?.(`[state] ${ROW.name}: the history file is over the 16 MiB read limit; history is unavailable, the file untouched`);
        return;
      }
      chmodPrivate(path, { strict: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        loadFailure = true;
        log.warn?.(`[state] ${ROW.name}: the history file could not be read (${error?.code || "error"}); history is unavailable`);
        return;
      }
    }
    // No migrations: v1 entries read as they are (they hold no results).
    const loaded = loadStateFile(path, {
      ...problemOpts, version: VERSION, minVersion: ROW.minVersion, newerMode: ROW.newer,
      validate: (json) => {
        if (!isPlainObject(json)) return "is not an object";
        if (!isPlainObject(json.identities)) return "identities is not an object";
        return true;
      },
      defaults: () => null, backupDir,
    });
    readOnlyNewer = loaded.status === "newer";
    const raw = loaded.data;
    if (!isPlainObject(raw)) return;
    rawTop = { ...raw };
    for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
    try {
      const restored = Object.create(null);
      // An identity key this version can't read is dropped: it is a privacy
      // namespace, never kept unread.
      for (const [key, entries] of Object.entries(raw.identities)) {
        if (validIdentity(key) && Array.isArray(entries)) restored[key] = normalizeEntries(entries, maxResultBytes);
      }
      identities = bound(restored);
    } catch (error) {
      // A file that parsed and validated but still cannot be applied: start
      // empty, and move a current-version file aside (a newer one stays where
      // it is, unwritten).
      identities = Object.create(null);
      rawTop = {};
      if (!readOnlyNewer) {
        quarantineStateFile(path, { ...problemOpts, detail: `could not be loaded (${error?.name || "Error"})` });
      }
    }
  }
  load();

  function assertKey(identityKey) {
    if (!validIdentity(identityKey)) throw new SlackSearchError("slack_identity_changed", "Reconnect Slack to load your questions.", 409);
    if (loadFailure) throw new SlackSearchError("history_unavailable", "Search history could not be read. Search is still available.", 503);
  }

  // A newer version's file is never written: the change stays in memory.
  function commit(next) {
    try {
      const bounded = bound(next);
      if (!readOnlyNewer) write(path, { ...rawTop, version: VERSION, identities: bounded }, { mode: 0o600, pretty: false });
      identities = bounded;
    } catch {
      throw new SlackSearchError("history_unavailable", "Search history could not be saved. Search is still available.", 503);
    }
  }

  function list(identityKey) {
    assertKey(identityKey);
    return structuredClone((identities[identityKey] || []).map(metadata));
  }

  function get(identityKey, id) {
    assertKey(identityKey);
    if (typeof id !== "string" || !ENTRY_ID.test(id)) throw new SlackSearchError("invalid_history_id", "Choose a saved question.");
    const entry = (identities[identityKey] || []).find((candidate) => candidate.id === id);
    return entry ? structuredClone(knownOf(entry)) : null;
  }

  function record(identityKey, input) {
    assertKey(identityKey);
    const normalized = normalizeSlackSearchInput(input);
    const fingerprint = slackSearchFingerprint(normalized);
    const entries = identities[identityKey] || [];
    const previous = entries.find((entry) => slackSearchFingerprint(normalizeSlackSearchInput(entry)) === fingerprint);
    // The same question again keeps its entry's unknown keys (a newer version's).
    const entry = {
      ...extrasOf(previous), id: previous?.id || randomUUID(), ...normalized, runId: randomUUID(),
      createdAt: previous?.createdAt ?? now(), updatedAt: now(),
      ...(previous?.result ? { result: previous.result, resultRunId: previous.resultRunId } : {}),
    };
    const nextEntries = [entry, ...entries.filter((item) => item.id !== entry.id)].slice(0, 50);
    commit({ ...identities, [identityKey]: nextEntries });
    return get(identityKey, entry.id);
  }

  function saveResult(identityKey, id, runId, value) {
    assertKey(identityKey);
    const entries = identities[identityKey] || [];
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry || typeof runId !== "string" || runId !== entry.runId) return false;
    const result = normalizeResult(value, now(), maxResultBytes);
    if (!result) return false;
    const next = entries.map((candidate) => candidate === entry ? { ...entry, result, resultRunId: runId } : candidate);
    commit({ ...identities, [identityKey]: next });
    return identities[identityKey].some((candidate) => candidate.id === id && candidate.result?.savedAt === result.savedAt && candidate.resultRunId === runId);
  }

  function remove(identityKey, id) {
    assertKey(identityKey);
    if (typeof id !== "string" || !ENTRY_ID.test(id)) throw new SlackSearchError("invalid_history_id", "Choose a saved question.");
    const entries = identities[identityKey] || [];
    const next = entries.filter((entry) => entry.id !== id);
    if (next.length !== entries.length) commit({ ...identities, [identityKey]: next });
    return list(identityKey);
  }

  function clear(identityKey) {
    assertKey(identityKey);
    if (identities[identityKey]?.length) commit({ ...identities, [identityKey]: [] });
    return [];
  }

  // Disconnect (2.7): every identity's questions and results go, the file with
  // them. A late saveResult finds no entry (its runId is gone) and writes nothing.
  // False when the file stays (the removal failed); memory is cleared either way.
  // The unknown keys go too; a newer version's file is removed like any other,
  // and once it is gone the next question writes a fresh one.
  function clearAll() {
    identities = Object.create(null);
    loadFailure = false;
    rawTop = {};
    try {
      fsSync.rmSync(path, { force: true });
      readOnlyNewer = false;
      return true;
    } catch (error) {
      log.warn?.("Unable to remove the Slack search history:", error.message);
      return false;
    }
  }

  return { list, get, record, saveResult, remove, clear, clearAll };
}
