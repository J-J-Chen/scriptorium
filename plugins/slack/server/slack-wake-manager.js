// Server-side manager for exact Slack message/thread WAKE watches.
//
// The task store owns lifecycle (watch/unwatch, dormant -> tray); this module
// owns the Slack-specific half of the bridge:
//   * identity-scoped, collision-safe exact references;
//   * a durable activity cursor + authoritative content fingerprint;
//   * bounded polling of only the task store's current subscriptions; and
//   * Socket Mode observations as an acceleration path, never as correctness.
//
// `probe(ref, { identity, reason })` is injected by server.js. It must perform
// an authoritative Slack read and return either a fingerprint value directly or
// `{ fingerprint }`. For a prospective-thread message (`{ ts }` without
// `threadTs`) the probe must include the root and its replies, so the first reply
// changes the fingerprint even if Socket Mode was disconnected. For a thread
// (`{ threadTs }` without `ts`) it fingerprints the whole thread. For an exact
// reply (`{ threadTs, ts }`) it fingerprints that message.
//
// The registry (slack-wake-watches.json, row `slack-wake`) loads through
// state-files.js: a corrupt one is moved aside with a card, a newer version's is
// served read-only and never written, and the keys a newer version wrote survive
// a load and save at the top level and per entry (2.2b). An entry's sourceRef is
// always rebuilt canonical; a fresh baseline is a new record without extras.

import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";

import { writeAtomicJson } from "../../../plugin-sdk.js";
import { isSlackIdShape, SLACK_TS_RE, slackTimestampToMs } from "./slack-common.js";
import { isPlainObject, loadStateFile, mapLimit, stateFileRow } from "../../../plugin-sdk.js";

export const SLACK_MESSAGE_WATCH_KIND = "slack-message-watch";
const SOURCE_REF_VERSION = 1;
const REGISTRY_ROW = stateFileRow("slack-wake");
const REGISTRY_VERSION = REGISTRY_ROW.version;
// The top-level keys this version writes; any other is a newer version's and is
// written back as it was read.
const REGISTRY_FILE_KEYS = ["version", "entries"];

const DEFAULTS = Object.freeze({
  // Socket Mode is the fast path; polling is its bounded correctness backstop.
  // At most two watches enter a round every minute by default, which prevents
  // a collection of large threads from multiplying into a Web API storm.
  pollIntervalMs: 60_000,
  pollCap: 2,
  pollConcurrency: 4,
  eventProbeCap: 2,
  refreshOnStart: true,
  maxTitleChars: 240,
  maxBodyChars: 4_000,
  maxDeepLinkChars: 4_096,
  maxFingerprintChars: 8_192,
});

export class SlackWakeManagerError extends Error {
  constructor(
    message,
    {
      code = "slack_wake_error",
      status = null,
      slackError = null,
      retryAfterMs = null,
      cause = null,
    } = {},
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = "SlackWakeManagerError";
    this.code = code;
    if (Number.isInteger(status) && status >= 400 && status <= 599) this.status = status;
    if (typeof slackError === "string" && slackError) this.slackError = slackError;
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) this.retryAfterMs = retryAfterMs;
  }
}

function safeErrorCode(value) {
  return typeof value === "string" && /^[a-z0-9_:-]{1,128}$/i.test(value) ? value : null;
}

// Preserve only the small, public error contract consumed by server.js. The
// original error remains the cause, but arbitrary upstream fields and payloads
// never cross the manager boundary.
function probeFailure(error) {
  const upstreamCode = safeErrorCode(error?.code);
  const slackError =
    safeErrorCode(error?.slackError) ||
    (error?.name === "SlackApiError" ? upstreamCode : null);
  const status =
    Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      ? error.status
      : null;
  const publicMessage =
    status && status < 500 && typeof error?.message === "string" && error.message.trim()
      ? error.message.trim().slice(0, 500)
      : "Unable to verify the Slack message watch.";
  return new SlackWakeManagerError(publicMessage, {
    code: upstreamCode || "slack_watch_probe_failed",
    status,
    slackError,
    retryAfterMs:
      Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0
        ? error.retryAfterMs
        : null,
    cause: error,
  });
}

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function requireSlackId(value, label) {
  const id = cleanString(value);
  if (!id || !isSlackIdShape(id)) {
    throw new SlackWakeManagerError(`Provide a valid Slack ${label}.`, {
      code: `invalid_${label.replaceAll(" ", "_")}`,
    });
  }
  return id;
}

function optionalSlackTs(value, label) {
  if (value == null || value === "") return null;
  const ts = cleanString(value);
  if (!ts || !SLACK_TS_RE.test(ts)) {
    throw new SlackWakeManagerError(`Provide a valid Slack ${label}.`, {
      code: `invalid_${label.replaceAll(" ", "_")}`,
    });
  }
  return ts;
}

/**
 * Canonical target. Three exact shapes plus one coarse one:
 *   `{ ts }`         exact/prospective-root message watch
 *   `{ threadTs }`   whole-thread watch
 *   `{ threadTs, ts }` exact reply inside a thread
 *   `{}` (neither)   whole-CONVERSATION watch — wakes on the next new top-level
 *                    message in the channel/DM/group-DM. Deliberately coarse:
 *                    "tell me when something new lands here", the row-level peer
 *                    of pin. (Conversation-only watches used to be illegal; they
 *                    are now a first-class shape.)
 */
export function canonicalSlackWakeRef(raw) {
  if (!raw || typeof raw !== "object") {
    throw new SlackWakeManagerError("A Slack message watch requires an exact reference.", {
      code: "invalid_slack_watch_ref",
    });
  }
  const conversationId = requireSlackId(raw.conversationId || raw.channelId, "conversation id");
  let threadTs = optionalSlackTs(raw.threadTs ?? raw.thread_ts, "thread timestamp");
  const ts = optionalSlackTs(raw.ts ?? raw.messageTs, "message timestamp");
  // Slack often repeats a root's ts as thread_ts. It is still the same exact
  // root-message watch as `{ ts }`, not a third identity between that and the
  // distinct whole-thread watch `{ threadTs }`.
  if (threadTs && ts && threadTs === ts) threadTs = null;
  return { conversationId, threadTs, ts };
}

export function canonicalSlackWakeIdentity(raw) {
  if (!raw || typeof raw !== "object") {
    throw new SlackWakeManagerError("Slack is not connected to a verified identity.", {
      code: "slack_identity_unavailable",
    });
  }
  return {
    teamId: requireSlackId(raw.teamId ?? raw.team_id, "team id"),
    viewerId: requireSlackId(raw.viewerId ?? raw.userId ?? raw.user_id, "viewer id"),
  };
}

export function slackWakeIdentityKey(rawIdentity) {
  const identity = canonicalSlackWakeIdentity(rawIdentity);
  return JSON.stringify(["slack", identity.teamId, identity.viewerId]);
}

function sourceRefTuple(identity, ref) {
  return [
    SLACK_MESSAGE_WATCH_KIND,
    SOURCE_REF_VERSION,
    identity.teamId,
    identity.viewerId,
    ref.conversationId,
    ref.threadTs,
    ref.ts,
  ];
}

/**
 * A task-store-compatible ref. `key` is self-describing because the current
 * task-store subscription projection preserves only `{source,key,watermark}`.
 */
export function createSlackMessageWatchSourceRef(rawIdentity, rawRef) {
  const identity = canonicalSlackWakeIdentity(rawIdentity);
  const ref = canonicalSlackWakeRef(rawRef);
  const key = JSON.stringify(sourceRefTuple(identity, ref));
  return {
    source: "slack",
    kind: SLACK_MESSAGE_WATCH_KIND,
    key,
    identityKey: slackWakeIdentityKey(identity),
    teamId: identity.teamId,
    viewerId: identity.viewerId,
    conversationId: ref.conversationId,
    threadTs: ref.threadTs,
    ts: ref.ts,
  };
}

/** Parse an untrusted persisted/task-store source ref; invalid shapes are null. */
export function parseSlackMessageWatchSourceRef(raw) {
  const candidate = raw?.sourceRef && typeof raw.sourceRef === "object" ? raw.sourceRef : raw;
  if (!candidate || candidate.source !== "slack" || typeof candidate.key !== "string") return null;
  if (candidate.kind != null && candidate.kind !== SLACK_MESSAGE_WATCH_KIND) return null;
  let tuple;
  try {
    tuple = JSON.parse(candidate.key);
  } catch {
    return null;
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 7 ||
    tuple[0] !== SLACK_MESSAGE_WATCH_KIND ||
    tuple[1] !== SOURCE_REF_VERSION
  ) {
    return null;
  }
  try {
    const identity = canonicalSlackWakeIdentity({ teamId: tuple[2], viewerId: tuple[3] });
    const ref = canonicalSlackWakeRef({
      conversationId: tuple[4],
      threadTs: tuple[5],
      ts: tuple[6],
    });
    const canonical = createSlackMessageWatchSourceRef(identity, ref);
    if (canonical.key !== candidate.key) return null;
    for (const field of [
      "identityKey",
      "teamId",
      "viewerId",
      "conversationId",
      "threadTs",
      "ts",
    ]) {
      if (candidate[field] != null && candidate[field] !== canonical[field]) return null;
    }
    return { sourceRef: canonical, identity, ref };
  } catch {
    return null;
  }
}

export function slackMessageWatchTaskId(rawSourceRef) {
  const parsed = parseSlackMessageWatchSourceRef(rawSourceRef);
  if (!parsed) {
    throw new SlackWakeManagerError("Invalid Slack message watch source reference.", {
      code: "invalid_slack_watch_source_ref",
    });
  }
  // The JSON tuple is already collision-safe. Keeping it intact also makes a
  // task record inspectable without relying on a probabilistic hash.
  return `${SLACK_MESSAGE_WATCH_KIND}:${parsed.sourceRef.key}`;
}

function stableJson(value, seen = new Set()) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("fingerprint contains a non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("fingerprint contains a cycle");
    seen.add(value);
    const out = `[${value.map((item) => stableJson(item, seen)).join(",")}]`;
    seen.delete(value);
    return out;
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) throw new TypeError("fingerprint contains a cycle");
    seen.add(value);
    const keys = Object.keys(value).sort();
    const out = `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key], seen)}`)
      .join(",")}}`;
    seen.delete(value);
    return out;
  }
  throw new TypeError("fingerprint contains an unsupported value");
}

export function normalizeSlackWakeFingerprint(value, maxChars = DEFAULTS.maxFingerprintChars) {
  const serialized = typeof value === "string" ? value : stableJson(value);
  if (serialized.length <= maxChars) return serialized;
  return `sha256:${createHash("sha256").update(serialized).digest("base64url")}`;
}

function unwrapSlackEvent(raw) {
  if (!raw || typeof raw !== "object") return { event: null, eventId: null, payload: null };
  const payload = raw.type === "events_api" && raw.payload ? raw.payload : raw.payload?.event ? raw.payload : raw;
  const event = payload?.event && typeof payload.event === "object" ? payload.event : raw.event || raw;
  const eventId = cleanString(payload?.event_id) || cleanString(raw.event_id) || null;
  return { event, eventId, payload };
}

function validObservedConversation(value) {
  const id = cleanString(value);
  return id && isSlackIdShape(id) ? id : null;
}

function validObservedTs(value) {
  const ts = cleanString(value);
  return ts && SLACK_TS_RE.test(ts) ? ts : null;
}

function observationKey(parts) {
  return JSON.stringify(parts);
}

/**
 * Normalize the Slack event shapes relevant to exact watches. Reactions are
 * deliberately marked `requiresProbe`: their event proves that some message in
 * a channel changed, but does not always carry enough thread context to prove
 * that an exact watched target changed.
 */
export function normalizeSlackWakeObservation(raw) {
  const { event, eventId, payload } = unwrapSlackEvent(raw);
  if (!event || typeof event !== "object") return null;

  if (event.type === "reaction_added" || event.type === "reaction_removed") {
    if (event.item?.type !== "message") return null;
    const conversationId = validObservedConversation(event.item.channel);
    const ts = validObservedTs(event.item.ts);
    if (!conversationId || !ts) return null;
    const changeTs = validObservedTs(event.event_ts || payload?.event_time) || null;
    const key = observationKey([
      "reaction",
      event.type,
      conversationId,
      ts,
      cleanString(event.reaction),
      cleanString(event.user),
      changeTs,
      eventId,
    ]);
    return {
      kind: "reaction",
      conversationId,
      threadTs: null,
      ts,
      changeTs,
      observedAt: slackTimestampToMs(changeTs),
      eventKey: key,
      requiresProbe: true,
    };
  }

  if (event.type !== "message") return null;
  const conversationId = validObservedConversation(
    event.channel || event.message?.channel || event.previous_message?.channel,
  );
  if (!conversationId) return null;
  const subtype = event.subtype || null;

  if (subtype === "message_changed") {
    const message = event.message || {};
    const previous = event.previous_message || {};
    const ts = validObservedTs(message.ts || previous.ts);
    if (!ts) return null;
    const threadTs = validObservedTs(message.thread_ts || previous.thread_ts);
    const changeTs = validObservedTs(message.edited?.ts || event.event_ts) || null;
    return {
      kind: "edit",
      conversationId,
      threadTs,
      ts,
      changeTs,
      observedAt: slackTimestampToMs(changeTs),
      eventKey: observationKey(["edit", conversationId, threadTs, ts, changeTs, eventId]),
      requiresProbe: false,
    };
  }

  if (subtype === "message_deleted") {
    const previous = event.previous_message || {};
    const ts = validObservedTs(event.deleted_ts || previous.ts);
    if (!ts) return null;
    const threadTs = validObservedTs(previous.thread_ts);
    const changeTs = validObservedTs(event.event_ts) || null;
    return {
      kind: "delete",
      conversationId,
      threadTs,
      ts,
      changeTs,
      observedAt: slackTimestampToMs(changeTs),
      eventKey: observationKey(["delete", conversationId, threadTs, ts, changeTs, eventId]),
      requiresProbe: false,
    };
  }

  if (subtype === "message_replied") {
    const root = event.message || {};
    const threadTs = validObservedTs(root.thread_ts || root.ts);
    const replies = Array.isArray(root.replies) ? root.replies : [];
    const replyTs = validObservedTs(
      root.latest_reply || replies[replies.length - 1]?.ts || event.ts,
    );
    if (!threadTs || !replyTs) return null;
    const changeTs = validObservedTs(event.event_ts || replyTs) || replyTs;
    return {
      kind: "reply",
      conversationId,
      threadTs,
      ts: replyTs,
      changeTs,
      observedAt: slackTimestampToMs(changeTs),
      // Same semantic key as the plain reply event, so receiving both shapes for
      // one reply cannot double-advance a watch.
      eventKey: observationKey(["reply", conversationId, threadTs, replyTs]),
      requiresProbe: false,
    };
  }

  const threadTs = validObservedTs(event.thread_ts);
  const ts = validObservedTs(event.ts);
  if (!ts) return null;
  if (!threadTs || threadTs === ts) {
    // A brand-new top-level message. Exact message/thread watches key off an
    // ALREADY-EXISTING ts, so this only matters to a whole-CONVERSATION watch.
    // Restrict to plain human messages: any subtype (channel_join, bot_message,
    // file shares, …) is noise a "waiting to hear back" channel wake must skip.
    if (subtype) return null;
    const topChangeTs = validObservedTs(event.event_ts || ts) || ts;
    return {
      kind: "message",
      conversationId,
      threadTs: null,
      ts,
      changeTs: topChangeTs,
      observedAt: slackTimestampToMs(topChangeTs),
      eventKey: observationKey(["message", conversationId, ts]),
      requiresProbe: false,
    };
  }
  const changeTs = validObservedTs(event.event_ts || ts) || ts;
  return {
    kind: "reply",
    conversationId,
    threadTs,
    ts,
    changeTs,
    observedAt: slackTimestampToMs(changeTs),
    eventKey: observationKey(["reply", conversationId, threadTs, ts]),
    requiresProbe: false,
  };
}

export function slackWakeObservationMatchesRef(observation, rawRef) {
  if (!observation || observation.requiresProbe) return false;
  let ref;
  try {
    ref = canonicalSlackWakeRef(rawRef);
  } catch {
    return false;
  }
  if (observation.conversationId !== ref.conversationId) return false;
  if (!ref.threadTs && !ref.ts) {
    // Whole-conversation watch: only a new TOP-LEVEL message counts as "something
    // new landed here". Replies belong to their thread, and edits/deletes are not
    // new arrivals — matching them would make a channel wake noisy and diverge
    // from the poll fingerprint (latest top-level ts). Reactions never reach here
    // (requiresProbe short-circuits at the top, and reactionNeedsProbe excludes
    // conversation watches).
    return observation.kind === "message";
  }
  if (ref.threadTs && !ref.ts) {
    // Whole-thread watch: root changes and every reply change belong to it.
    return observation.threadTs === ref.threadTs || observation.ts === ref.threadTs;
  }
  if (ref.ts) {
    // Exact message watch. A root that has no replies yet becomes a thread when
    // the first reply's thread_ts equals the watched message timestamp.
    return observation.ts === ref.ts || observation.threadTs === ref.ts;
  }
  return false;
}

function requirePositiveInteger(value, fallback, name) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1) {
    throw new SlackWakeManagerError(`${name} must be a positive integer.`, {
      code: "invalid_slack_wake_config",
    });
  }
  return number;
}

function boundedConfigText(value, maxChars, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return (text || fallback).slice(0, maxChars);
}

function validCursor(value) {
  if (value == null || value === "") return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
}

// Disk only (restore): every known field is rebuilt here, so a raw value never
// leaks through unchecked; any other key is kept as written. The sourceRef is
// always the canonical one (never merged), and a legacy top-level `key` is
// consumed, not kept.
function normalizeRegistryEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const { key, sourceRef, cursor: rawCursor, fingerprint: rawFingerprint, lastObservationKey, updatedAt, ...extra } = raw;
  const parsed = parseSlackMessageWatchSourceRef(sourceRef || { source: "slack", key });
  const cursor = validCursor(rawCursor);
  if (!parsed || cursor == null) return null;
  let fingerprint = null;
  if (rawFingerprint != null) {
    if (typeof rawFingerprint !== "string") return null;
    fingerprint = rawFingerprint;
  }
  return {
    ...extra,
    key: parsed.sourceRef.key,
    sourceRef: parsed.sourceRef,
    cursor,
    fingerprint,
    lastObservationKey:
      typeof lastObservationKey === "string" ? lastObservationKey.slice(0, 4_096) : null,
    updatedAt: Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : 0,
  };
}

function cloneEntry(entry) {
  return entry ? { ...entry, sourceRef: { ...entry.sourceRef } } : null;
}

export function createSlackWakeManager(opts = {}) {
  const stateDir = opts.stateDir;
  const taskStore = opts.taskStore;
  const probe = opts.probe;
  const getIdentity = opts.getIdentity;
  if (!stateDir) throw new SlackWakeManagerError("Slack wake manager requires stateDir.");
  if (!taskStore || typeof taskStore !== "object") {
    throw new SlackWakeManagerError("Slack wake manager requires taskStore.");
  }
  for (const method of ["watch", "unwatch", "list", "subscriptions", "sweep", "flush"]) {
    if (typeof taskStore[method] !== "function") {
      throw new SlackWakeManagerError(`Slack wake manager requires taskStore.${method}().`);
    }
  }
  if (typeof probe !== "function") {
    throw new SlackWakeManagerError("Slack wake manager requires an authoritative probe().");
  }
  if (typeof getIdentity !== "function") {
    throw new SlackWakeManagerError("Slack wake manager requires getIdentity().");
  }

  const cfg = {
    ...DEFAULTS,
    ...(opts.config || {}),
  };
  cfg.pollIntervalMs = requirePositiveInteger(cfg.pollIntervalMs, DEFAULTS.pollIntervalMs, "pollIntervalMs");
  cfg.pollCap = requirePositiveInteger(cfg.pollCap, DEFAULTS.pollCap, "pollCap");
  cfg.pollConcurrency = requirePositiveInteger(
    cfg.pollConcurrency,
    DEFAULTS.pollConcurrency,
    "pollConcurrency",
  );
  cfg.eventProbeCap = requirePositiveInteger(
    cfg.eventProbeCap,
    cfg.pollCap,
    "eventProbeCap",
  );
  const log = opts.logger || console;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  // The poll's named interval: the messages feature's ctx.timers facade from
  // server/index.js (3.20b), its every ("slack.wake-poll" in /api/diagnostics;
  // 5.26), else an unref'd setInterval of the globals. Either returns its cancel.
  const setInterval = opts.timers?.setInterval ?? globalThis.setInterval;
  const clearInterval = opts.timers?.clearInterval ?? globalThis.clearInterval;
  const every = opts.timers?.every ?? ((_name, ms, fn, { unref = true } = {}) => {
    const handle = setInterval(fn, ms);
    if (unref) handle?.unref?.();
    return () => clearInterval(handle);
  });
  const registryPath = opts.registryPath || path.join(stateDir, "slack-wake-watches.json");
  // loadStateFile's backup dir (older files) and problem sink (corrupt or newer
  // files: server.js's state problem reporter turns them into system cards).
  const backupDir = opts.backupDir || path.join(stateDir, "backups");
  const onStateProblem = typeof opts.onStateProblem === "function" ? opts.onStateProblem : undefined;
  // A newer version's registry: its entries are served from memory and never
  // written back this session.
  let readOnlyNewer = false;
  // The registry's own top level as read, with this version's keys emptied:
  // unknown keys keep their values and their place when it is written back.
  let rawTop = {};
  const entries = new Map();
  const lastProbeAtByKey = new Map();
  const watchFlights = new Map();
  const reactionProbeFlights = new Map();
  let pollOffset = 0;
  let eventProbeOffset = 0;
  let refreshPromise = null;
  let timer = null;
  let started = false;

  function currentIdentity() {
    try {
      return canonicalSlackWakeIdentity(getIdentity());
    } catch {
      return null;
    }
  }

  function requireCurrentIdentity() {
    const identity = currentIdentity();
    if (!identity) {
      throw new SlackWakeManagerError("Connect Slack before watching a message.", {
        code: "slack_identity_unavailable",
      });
    }
    return identity;
  }

  function identityMatches(parsed, identity = currentIdentity()) {
    return Boolean(
      parsed &&
        identity &&
        parsed.identity.teamId === identity.teamId &&
        parsed.identity.viewerId === identity.viewerId,
    );
  }

  // An entry without unknown keys serializes exactly as before 2.2b; one with
  // them writes them first, as they were read (the in-memory key is derived).
  function serializeRegistry() {
    return {
      ...rawTop,
      version: REGISTRY_VERSION,
      entries: [...entries.values()]
        .sort((left, right) => left.key.localeCompare(right.key))
        .map((entry) => {
          const { key: _key, sourceRef, cursor, fingerprint, lastObservationKey, updatedAt, ...extra } = entry;
          return { ...extra, sourceRef, cursor, fingerprint, lastObservationKey, updatedAt };
        }),
    };
  }

  // Throws on a failed write (writeAtomicJson rethrows; 0600 by default), as
  // the hand-rolled tmp+rename it replaced did: the callers decide.
  function saveNow() {
    if (readOnlyNewer) return;
    writeAtomicJson(registryPath, serializeRegistry());
  }

  // A corrupt registry is quarantined with a card (it used to be skipped and
  // then overwritten by the next save); a newer one is served read-only.
  function restore() {
    const loaded = loadStateFile(registryPath, {
      name: REGISTRY_ROW.name,
      version: REGISTRY_VERSION,
      minVersion: REGISTRY_ROW.minVersion,
      newerMode: REGISTRY_ROW.newer,
      cardKey: REGISTRY_ROW.cardKey,
      validate: (json) => {
        if (!isPlainObject(json)) return "is not an object";
        if (!Array.isArray(json.entries)) return "entries is not a list";
        return true;
      },
      defaults: () => null,
      backupDir,
      onProblem: onStateProblem,
      log,
    });
    readOnlyNewer = loaded.status === "newer";
    const payload = loaded.data;
    rawTop = {};
    if (isPlainObject(payload)) {
      rawTop = { ...payload };
      for (const key of REGISTRY_FILE_KEYS) if (key in rawTop) rawTop[key] = null;
    }
    if (!Array.isArray(payload?.entries)) return;
    for (const raw of payload.entries) {
      let entry = null;
      try {
        entry = normalizeRegistryEntry(raw);
      } catch {
        // A malformed entry is skipped, as before; the rest still load.
      }
      if (!entry) continue;
      const previous = entries.get(entry.key);
      if (!previous || entry.updatedAt >= previous.updatedAt) entries.set(entry.key, entry);
    }
  }

  function nextCursor(previous = null) {
    const floor = Math.max(1, Math.floor(Number(now()) || 0));
    return previous == null ? floor : Math.max(floor, previous + 1);
  }

  function currentSubscriptionRecords() {
    const identity = currentIdentity();
    if (!identity) return [];
    let raw;
    try {
      raw = taskStore.subscriptions();
    } catch (error) {
      log.warn?.("Slack wake subscriptions read failed:", error.message);
      return [];
    }
    const byKey = new Map();
    for (const subscription of Array.isArray(raw) ? raw : []) {
      const parsed = parseSlackMessageWatchSourceRef(subscription);
      if (!identityMatches(parsed, identity)) continue;
      const existing = byKey.get(parsed.sourceRef.key);
      const watermark = validCursor(subscription.watermark);
      if (!existing) {
        byKey.set(parsed.sourceRef.key, { ...parsed, subscription, watermark });
      } else if (
        watermark != null &&
        (existing.watermark == null || watermark < existing.watermark)
      ) {
        existing.watermark = watermark;
      }
    }
    return [...byKey.values()].sort((left, right) =>
      left.sourceRef.key.localeCompare(right.sourceRef.key),
    );
  }

  function liveTaskForKey(key) {
    let tasks;
    try {
      tasks = taskStore.list();
    } catch (error) {
      log.warn?.("Slack wake task list failed:", error.message);
      return null;
    }
    return (
      (Array.isArray(tasks) ? tasks : []).find((task) => {
        const parsed = parseSlackMessageWatchSourceRef(task?.sourceRef);
        return task?.watch === true && parsed?.sourceRef.key === key;
      }) || null
    );
  }

  function liveWatchKeys(tasks = null) {
    let snapshot = tasks;
    if (!snapshot) {
      try {
        snapshot = taskStore.list();
      } catch (error) {
        log.warn?.("Slack wake task list failed:", error.message);
        return null;
      }
    }
    return new Set(
      (Array.isArray(snapshot) ? snapshot : [])
        .filter((task) => task?.watch === true)
        .map((task) => parseSlackMessageWatchSourceRef(task?.sourceRef)?.sourceRef.key)
        .filter(Boolean),
    );
  }

  // Completing a surfaced WAKE removes its task without calling this manager.
  // Registry records are useful only while a watch task exists (or its create
  // is outcome-ambiguous in flight), so prune those inert fingerprints before
  // they can accumulate indefinitely.
  function pruneOrphanEntries(tasks = null) {
    // A task store serving a newer version's file read-only may list nothing
    // it could not read: no proof a watch is gone, so its baselines stay.
    if (taskStore.isReadOnly?.()) return 0;
    const live = liveWatchKeys(tasks);
    if (!live) return 0;
    const removed = [];
    for (const key of entries.keys()) {
      if (live.has(key) || watchFlights.has(key)) continue;
      removed.push([key, cloneEntry(entries.get(key))]);
      entries.delete(key);
      lastProbeAtByKey.delete(key);
    }
    if (!removed.length) return 0;
    try {
      saveNow();
      return removed.length;
    } catch (error) {
      for (const [key, entry] of removed) entries.set(key, entry);
      log.warn?.("Slack wake orphan prune failed:", error.message);
      return 0;
    }
  }

  function list() {
    const identity = currentIdentity();
    if (!identity) return [];
    let tasks;
    try {
      tasks = taskStore.list();
    } catch (error) {
      log.warn?.("Slack wake task list failed:", error.message);
      return [];
    }
    pruneOrphanEntries(tasks);
    return (Array.isArray(tasks) ? tasks : [])
      .map((task) => {
        if (task?.watch !== true) return null;
        const parsed = parseSlackMessageWatchSourceRef(task?.sourceRef);
        if (!identityMatches(parsed, identity)) return null;
        const entry = entries.get(parsed.sourceRef.key);
        return {
          ...task,
          sourceRef: parsed.sourceRef,
          ref: parsed.ref,
          cursor: entry?.cursor ?? null,
          fingerprint: entry?.fingerprint ?? null,
        };
      })
      .filter(Boolean);
  }

  async function authoritativeFingerprint(ref, identity, reason) {
    let result;
    try {
      result = await probe(ref, { identity, reason });
    } catch (error) {
      throw probeFailure(error);
    }
    const value =
      result && typeof result === "object" && Object.hasOwn(result, "fingerprint")
        ? result.fingerprint
        : result;
    if (value == null) {
      throw new SlackWakeManagerError("Slack did not return an authoritative watch fingerprint.", {
        code: "slack_watch_probe_incomplete",
      });
    }
    try {
      return normalizeSlackWakeFingerprint(value, cfg.maxFingerprintChars);
    } catch (error) {
      throw new SlackWakeManagerError("Slack returned an invalid watch fingerprint.", {
        code: "invalid_slack_watch_fingerprint",
        cause: error,
      });
    }
  }

  function taskWatchPayload(sourceRef, input = {}) {
    return {
      title: boundedConfigText(input.title, cfg.maxTitleChars, "Slack message"),
      body: boundedConfigText(input.body, cfg.maxBodyChars),
      deepLink: boundedConfigText(input.deepLink, cfg.maxDeepLinkChars),
      sourceRef,
      ...(input.sleepAt === undefined ? {} : { sleepAt: input.sleepAt }),
    };
  }

  async function applyTaskWatch(payload) {
    const result = await taskStore.watch(payload);
    if (result?.ok === false) {
      if (result.reason === "invalid-date") {
        throw new SlackWakeManagerError("Choose a future sleep time.", {
          code: "invalid_sleep_at",
          status: 400,
        });
      }
      throw new SlackWakeManagerError(result.reason || "Task store rejected the Slack watch.", {
        code: "task_watch_rejected",
      });
    }
    const flushed = taskStore.flush();
    if (flushed?.ok === false) {
      throw new SlackWakeManagerError("Unable to durably persist the Slack watch task.", {
        code: "task_watch_flush_failed",
      });
    }
    return result || { ok: true, id: payload.id };
  }

  function optionalFutureSleepAt(value) {
    if (value === undefined) return undefined;
    const sleepAt = Number(value);
    if (!Number.isFinite(sleepAt) || sleepAt <= now()) {
      throw new SlackWakeManagerError("Choose a future sleep time.", {
        code: "invalid_sleep_at",
        status: 400,
      });
    }
    return sleepAt;
  }

  function watch(input = {}) {
    const sleepAt = optionalFutureSleepAt(input.sleepAt);
    const ref = canonicalSlackWakeRef(input.ref || input);
    const identity = requireCurrentIdentity();
    const sourceRef = createSlackMessageWatchSourceRef(identity, ref);
    const key = sourceRef.key;
    if (watchFlights.has(key)) {
      const existingFlight = watchFlights.get(key);
      // A parallel ordinary `w` must not swallow a later explicit `s`: wait for
      // its initial dropped watch to exist, then re-enter to schedule that exact
      // durable watch. Normal duplicate watches retain their current singleflight.
      return sleepAt === undefined ? existingFlight : existingFlight.then(() => watch(input));
    }

    const flight = (async () => {
      let existingTask = liveTaskForKey(key);
      let entry = entries.get(key);
      // A registry entry without a watch-owned task is an inert orphan from a
      // completed/unwatched task or an outcome-ambiguous prior create. Never
      // reuse its old fingerprint: a new watch begins at authoritative "now".
      // Conversely, an extant task with a missing registry is recovered at its
      // captured watermark so rebuilding state does not manufacture activity.
      if (!entry || !existingTask) {
        const fingerprint = await authoritativeFingerprint(ref, identity, "watch");
        const current = requireCurrentIdentity();
        if (slackWakeIdentityKey(current) !== slackWakeIdentityKey(identity)) {
          throw new SlackWakeManagerError("Slack identity changed while creating the watch.", {
            code: "slack_identity_changed",
          });
        }
        // The per-key flight normally makes this uncontended. Re-read anyway so
        // an embedding that calls through two manager facades cannot regress a
        // baseline completed while this probe was in flight.
        existingTask = liveTaskForKey(key);
        const concurrent = entries.get(key);
        if (existingTask && concurrent) {
          entry = concurrent;
        } else {
          const restoredWatermark = validCursor(existingTask?.trigger?.watermark);
          entry = {
            key,
            sourceRef,
            cursor:
              restoredWatermark ??
              nextCursor(existingTask ? null : concurrent?.cursor ?? entry?.cursor ?? null),
            fingerprint,
            lastObservationKey: null,
            updatedAt: now(),
          };
          const before = cloneEntry(concurrent || entries.get(key));
          entries.set(key, entry);
          try {
            // Baseline durability precedes taskStore.watch(). The store captures
            // getActivityTs(sourceRef) synchronously, so its watermark can never
            // precede the durable manager baseline.
            saveNow();
          } catch (error) {
            if (before) entries.set(key, before);
            else entries.delete(key);
            throw new SlackWakeManagerError("Unable to persist the Slack watch baseline.", {
              code: "slack_watch_persist_failed",
              cause: error,
            });
          }
        }
      }

      existingTask ||= liveTaskForKey(key);
      const payload = taskWatchPayload(sourceRef, { ...input, sleepAt });
      // An exception from taskStore.watch is outcome-ambiguous: it propagates
      // and a newly persisted baseline stays. Should the task write have
      // committed before the throw, it must never exist without its watermark
      // source. Orphan state is inert because refresh reads task subscriptions,
      // not registry keys.
      const result = await applyTaskWatch(payload);
      return {
        ...result,
        ok: true,
        id: result?.id || existingTask?.id || slackMessageWatchTaskId(sourceRef),
        created: result?.created ?? !existingTask,
        sourceRef,
        ref,
        cursor: entry.cursor,
      };
    })().finally(() => {
      watchFlights.delete(key);
      // Safe for both failure directions: a committed task retains its entry;
      // an uncommitted outcome-ambiguous baseline becomes an inert orphan.
      pruneOrphanEntries();
    });
    watchFlights.set(key, flight);
    return flight;
  }

  async function unwatch(input = {}) {
    const identity = requireCurrentIdentity();
    const ref = canonicalSlackWakeRef(input.ref || input);
    const sourceRef = createSlackMessageWatchSourceRef(identity, ref);
    const task = liveTaskForKey(sourceRef.key);
    const result = await taskStore.unwatch({ sourceRef, durable: true });
    if (result?.ok === false) return result;
    // `durable:true` makes task removal the first committed half. Only after it
    // succeeds may the Slack registry baseline be deleted and acknowledged.
    const removedEntry = entries.delete(sourceRef.key);
    lastProbeAtByKey.delete(sourceRef.key);
    if (removedEntry) saveNow();
    return {
      ...(result || { ok: true }),
      ok: true,
      id: result?.ids?.[0] || task?.id || null,
      sourceRef,
      ref,
    };
  }

  function getActivityTs(rawSourceRef) {
    const parsed = parseSlackMessageWatchSourceRef(rawSourceRef);
    if (!identityMatches(parsed)) return null;
    return entries.get(parsed.sourceRef.key)?.cursor ?? null;
  }

  function selectRoundRobin(records, cap, offset) {
    if (!records.length) return { selected: [], nextOffset: 0 };
    const start = offset % records.length;
    const count = Math.min(cap, records.length);
    const selected = [];
    for (let index = 0; index < count; index += 1) {
      selected.push(records[(start + index) % records.length]);
    }
    return { selected, nextOffset: (start + count) % records.length };
  }

  async function runProbeBatch(records, reason) {
    if (!records.length) return { probed: 0, changed: 0, baselined: 0, errors: 0 };
    const identity = currentIdentity();
    if (!identity) return { probed: 0, changed: 0, baselined: 0, errors: 0 };
    const identityKey = slackWakeIdentityKey(identity);
    const results = await mapLimit(records, cfg.pollConcurrency, async (record) => {
      try {
        const fingerprint = await authoritativeFingerprint(record.ref, identity, reason);
        return { record, fingerprint, completedAt: now(), error: null };
      } catch (error) {
        log.warn?.(
          `Slack wake ${reason} probe failed for ${record.ref.conversationId}:`,
          error.message,
        );
        return { record, fingerprint: null, completedAt: now(), error };
      }
    });

    const identityAfterProbe = currentIdentity();
    if (!identityAfterProbe || slackWakeIdentityKey(identityAfterProbe) !== identityKey) {
      return { probed: results.length, changed: 0, baselined: 0, errors: results.length };
    }
    const subscribed = new Map(
      currentSubscriptionRecords().map((record) => [record.sourceRef.key, record]),
    );
    const updates = new Map();
    let changed = 0;
    let baselined = 0;
    let errors = 0;
    for (const result of results) {
      if (result.error) {
        errors += 1;
        continue;
      }
      const key = result.record.sourceRef.key;
      const liveSubscription = subscribed.get(key);
      if (!liveSubscription) continue; // unwatched/surfaced while probe was in flight
      lastProbeAtByKey.set(key, Number(result.completedAt) || now());
      const current = entries.get(key);
      if (!current) {
        // Defensive recovery after a missing/corrupt registry. Use the task's
        // persisted watermark where available, so rebuilding a fingerprint does
        // not itself manufacture activity past the task's baseline.
        updates.set(key, {
          key,
          sourceRef: liveSubscription.sourceRef,
          cursor: liveSubscription.watermark ?? 0,
          fingerprint: result.fingerprint,
          lastObservationKey: null,
          updatedAt: now(),
        });
        baselined += 1;
        continue;
      }
      if (current.fingerprint == null) {
        // A null fingerprint following a direct Socket observation normally
        // exists only while its surfaced task is not subscribed. If the task is
        // already dormant again, rearming raced (or outlived) rebaselining. A
        // silent baseline could hide an update after rearm, so conservatively
        // advance once and let the task store surface it again.
        const rearmedAfterObservation =
          current.lastObservationKey != null &&
          liveSubscription.watermark != null &&
          liveSubscription.watermark >= current.cursor;
        updates.set(key, {
          ...current,
          cursor: rearmedAfterObservation ? nextCursor(current.cursor) : current.cursor,
          fingerprint: result.fingerprint,
          updatedAt: now(),
        });
        if (rearmedAfterObservation) changed += 1;
        else baselined += 1;
        continue;
      }
      if (current.fingerprint === result.fingerprint) continue;
      updates.set(key, {
        ...current,
        cursor: nextCursor(current.cursor),
        fingerprint: result.fingerprint,
        lastObservationKey: null,
        updatedAt: now(),
      });
      changed += 1;
    }

    if (updates.size) {
      const before = new Map([...updates.keys()].map((key) => [key, cloneEntry(entries.get(key))]));
      for (const [key, entry] of updates) entries.set(key, entry);
      try {
        saveNow();
      } catch (error) {
        for (const [key, entry] of before) {
          if (entry) entries.set(key, entry);
          else entries.delete(key);
        }
        throw new SlackWakeManagerError("Unable to persist Slack wake activity.", {
          code: "slack_watch_persist_failed",
          cause: error,
        });
      }
    }
    if (changed) await Promise.resolve(taskStore.sweep());
    return { probed: results.length, changed, baselined, errors };
  }

  // A direct Socket event proves that activity moved, but it is not a complete
  // snapshot. Refresh its fingerprint after the wake has surfaced even though
  // surfaced tasks are deliberately absent from subscriptions(). This closes
  // the event -> rearm -> first-poll gap without making Socket delivery the
  // correctness mechanism. If rearm wins the race, advance conservatively;
  // silently accepting a possibly post-rearm snapshot would lose activity.
  async function rebaselineAfterObservation(records, observation) {
    if (!records.length) return { probed: 0, baselined: 0, rearmed: 0, errors: 0 };
    const identity = currentIdentity();
    if (!identity) return { probed: 0, baselined: 0, rearmed: 0, errors: 0 };
    const identityKey = slackWakeIdentityKey(identity);
    const unique = [...new Map(records.map((record) => [record.sourceRef.key, record])).values()];
    const results = await mapLimit(unique, cfg.pollConcurrency, async (record) => {
      try {
        const fingerprint = await authoritativeFingerprint(
          record.ref,
          identity,
          "socket-rebaseline",
        );
        return { record, fingerprint, completedAt: now(), error: null };
      } catch (error) {
        log.warn?.(
          `Slack wake socket rebaseline failed for ${record.ref.conversationId}:`,
          error.message,
        );
        return { record, fingerprint: null, completedAt: now(), error };
      }
    });

    const identityAfterProbe = currentIdentity();
    if (!identityAfterProbe || slackWakeIdentityKey(identityAfterProbe) !== identityKey) {
      return { probed: results.length, baselined: 0, rearmed: 0, errors: results.length };
    }
    const subscriptions = new Map(
      currentSubscriptionRecords().map((record) => [record.sourceRef.key, record]),
    );
    const updates = new Map();
    let baselined = 0;
    let rearmed = 0;
    let errors = 0;
    for (const result of results) {
      if (result.error) {
        errors += 1;
        continue;
      }
      const key = result.record.sourceRef.key;
      const current = entries.get(key);
      const liveTask = liveTaskForKey(key);
      if (
        !current ||
        current.fingerprint !== null ||
        current.lastObservationKey !== observation.eventKey ||
        !liveTask
      ) {
        continue;
      }
      lastProbeAtByKey.set(key, Number(result.completedAt) || now());
      const isRearmed =
        subscriptions.has(key) &&
        ["asleep", "waiting", "parked", "dropped"].includes(liveTask.state);
      updates.set(key, {
        ...current,
        cursor: isRearmed ? nextCursor(current.cursor) : current.cursor,
        fingerprint: result.fingerprint,
        updatedAt: now(),
      });
      if (isRearmed) rearmed += 1;
      else baselined += 1;
    }

    if (updates.size) {
      const before = new Map([...updates.keys()].map((key) => [key, cloneEntry(entries.get(key))]));
      for (const [key, entry] of updates) entries.set(key, entry);
      try {
        saveNow();
      } catch (error) {
        for (const [key, entry] of before) {
          if (entry) entries.set(key, entry);
          else entries.delete(key);
        }
        throw new SlackWakeManagerError("Unable to persist Slack wake rebaseline.", {
          code: "slack_watch_persist_failed",
          cause: error,
        });
      }
    }
    if (rearmed) await Promise.resolve(taskStore.sweep());
    return { probed: results.length, baselined, rearmed, errors };
  }

  function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      pruneOrphanEntries();
      const records = currentSubscriptionRecords();
      const selection = selectRoundRobin(records, cfg.pollCap, pollOffset);
      pollOffset = selection.nextOffset;
      return runProbeBatch(selection.selected, "poll");
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  function reactionDirectlyMatches(record, observation) {
    if (record.ref.ts && record.ref.ts === observation.ts) return true;
    return Boolean(!record.ref.ts && record.ref.threadTs === observation.ts);
  }

  function reactionNeedsProbe(record, observation) {
    if (reactionDirectlyMatches(record, observation)) return false;
    // A whole-conversation watch only fires on new top-level messages, so a
    // reaction anywhere in the channel is never its business — skip the probe.
    if (!record.ref.threadTs && !record.ref.ts) return false;
    // Exact non-root replies cannot be affected by a reaction on another ts.
    // Whole threads and prospective roots still need a read because reaction
    // events omit the parent thread timestamp for a reacted-to reply.
    return !record.ref.threadTs || !record.ref.ts;
  }

  async function applyDirectObservation(observation, matched) {
    const updates = new Map();
    for (const record of matched) {
      const key = record.sourceRef.key;
      const current = entries.get(key);
      if (current?.lastObservationKey === observation.eventKey) continue;
      const lastProbeAt = lastProbeAtByKey.get(key);
      if (
        lastProbeAt != null &&
        observation.observedAt != null &&
        lastProbeAt >= observation.observedAt
      ) {
        // A delayed/retried push that is older than an authoritative successful
        // probe cannot prove anything newer. The next poll remains the floor.
        continue;
      }
      const base = current || {
        key,
        sourceRef: record.sourceRef,
        cursor: record.watermark ?? 0,
        fingerprint: null,
        lastObservationKey: null,
        updatedAt: 0,
      };
      updates.set(key, {
        ...base,
        cursor: nextCursor(base.cursor),
        // The event proves a change but is not an authoritative content
        // snapshot. Null makes the rebaseline/poll establish fresh truth.
        fingerprint: null,
        lastObservationKey: observation.eventKey,
        updatedAt: now(),
      });
    }
    if (!updates.size) return { matched: matched.length, changed: 0 };
    const before = new Map([...updates.keys()].map((key) => [key, cloneEntry(entries.get(key))]));
    for (const [key, entry] of updates) entries.set(key, entry);
    try {
      saveNow();
    } catch (error) {
      for (const [key, entry] of before) {
        if (entry) entries.set(key, entry);
        else entries.delete(key);
      }
      throw new SlackWakeManagerError("Unable to persist Slack wake activity.", {
        code: "slack_watch_persist_failed",
        cause: error,
      });
    }
    await Promise.resolve(taskStore.sweep());
    const rebaseline = await rebaselineAfterObservation(
      matched.filter((record) => updates.has(record.sourceRef.key)),
      observation,
    );
    return { matched: matched.length, changed: updates.size, rebaseline };
  }

  function coalescedReactionProbe(observation) {
    const channel = observation.conversationId;
    const existing = reactionProbeFlights.get(channel);
    if (existing) {
      existing.pending = true;
      existing.observation = observation;
      return existing.promise;
    }

    const flight = { pending: true, observation, promise: null };
    flight.promise = (async () => {
      const aggregate = { matched: 0, probed: 0, changed: 0, baselined: 0, errors: 0 };
      // One trailing pass closes the read/event race while collapsing an emoji
      // burst to at most two authoritative batches per channel singleflight.
      for (let pass = 0; pass < 2 && flight.pending; pass += 1) {
        flight.pending = false;
        await Promise.resolve();
        const records = currentSubscriptionRecords().filter(
          (record) =>
            record.ref.conversationId === channel &&
            reactionNeedsProbe(record, flight.observation),
        );
        const selection = selectRoundRobin(records, cfg.eventProbeCap, eventProbeOffset);
        eventProbeOffset = selection.nextOffset;
        const result = await runProbeBatch(selection.selected, "reaction");
        aggregate.matched = Math.max(aggregate.matched, selection.selected.length);
        aggregate.probed += result.probed;
        aggregate.changed += result.changed;
        aggregate.baselined += result.baselined;
        aggregate.errors += result.errors;
      }
      return aggregate;
    })().finally(() => {
      if (reactionProbeFlights.get(channel) === flight) reactionProbeFlights.delete(channel);
    });
    reactionProbeFlights.set(channel, flight);
    return flight.promise;
  }

  async function observe(rawEvent) {
    const observation = normalizeSlackWakeObservation(rawEvent);
    if (!observation) return { matched: 0, changed: 0, ignored: true };
    const subscriptions = currentSubscriptionRecords().filter(
      (record) => record.ref.conversationId === observation.conversationId,
    );
    if (observation.requiresProbe) {
      // A reaction on the selected message/root is itself conclusive and wakes
      // immediately. Only ambiguous reply-vs-thread relationships need Slack.
      const direct = subscriptions.filter((record) =>
        reactionDirectlyMatches(record, observation),
      );
      const directResult = await applyDirectObservation(observation, direct);
      const probeResult = await coalescedReactionProbe(observation);
      return {
        matched: directResult.matched + probeResult.matched,
        probed: probeResult.probed,
        changed: directResult.changed + probeResult.changed,
        baselined: probeResult.baselined,
        errors: probeResult.errors,
        rebaseline: directResult.rebaseline,
        observation,
      };
    }

    const matched = subscriptions.filter((record) =>
      slackWakeObservationMatchesRef(observation, record.ref),
    );
    return { ...(await applyDirectObservation(observation, matched)), observation };
  }

  function start() {
    if (started) return refreshPromise || Promise.resolve({ alreadyStarted: true });
    started = true;
    // The cancel: shutdown() and purge() call it, or the next start()'s name is taken.
    timer = every("wake-poll", cfg.pollIntervalMs, () => {
      refresh().catch((error) => log.warn?.("Slack wake refresh failed:", error.message));
    });
    return cfg.refreshOnStart ? refresh() : Promise.resolve({ started: true });
  }

  async function shutdown() {
    if (timer) timer();
    timer = null;
    started = false;
    if (refreshPromise) {
      try {
        await refreshPromise;
      } catch {
        // The periodic path already logged; shutdown still persists known truth.
      }
    }
    saveNow();
  }

  // Disconnect (2.7): stop polling, let an in-flight refresh settle (its probe
  // is fenced on the identity a Disconnect has already cleared), then forget
  // every registry record and remove the file. The WAKE tasks are the task
  // store's and stay; a Connect's start() resumes polling.
  async function purge() {
    if (timer) timer();
    timer = null;
    started = false;
    if (refreshPromise) {
      try {
        await refreshPromise;
      } catch {
        // The periodic path already logged; the purge goes ahead.
      }
    }
    entries.clear();
    lastProbeAtByKey.clear();
    pollOffset = 0;
    eventProbeOffset = 0;
    readOnlyNewer = false;
    rawTop = {};
    fsSync.rmSync(registryPath, { force: true });
  }

  function stats() {
    return {
      entries: entries.size,
      currentIdentityWatches: list().length,
      currentSubscriptions: currentSubscriptionRecords().length,
      started,
      refreshInFlight: Boolean(refreshPromise),
      pollOffset,
      pollIntervalMs: cfg.pollIntervalMs,
      pollCap: cfg.pollCap,
      pollConcurrency: cfg.pollConcurrency,
      eventProbeCap: cfg.eventProbeCap,
      reactionProbeFlights: reactionProbeFlights.size,
    };
  }

  restore();

  return {
    watch,
    unwatch,
    list,
    getActivityTs,
    activityTs: getActivityTs,
    observe,
    start,
    shutdown,
    purge,
    refresh,
    stats,
    registryPath,
  };
}
