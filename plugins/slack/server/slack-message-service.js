// Slack message service — composition root for the message browser backend.
//
// This is deliberately transport- and server-agnostic: `api(method, params)`
// is injected by server.js (where the user token and fetch policy belong).
// The service composes and owns four things:
//   * normalize Slack's loose response shapes into a small stable contract
//     (the pure normalizers + shape constants live in slack-message-normalize.js,
//     imported and re-exported here);
//   * bound/cache recent list, history, and thread reads in memory (the
//     time+size-bounded LRU lives in slack-message-cache.js);
//   * coalesce identical reads so two browser requests do not double-call Slack;
//   * make the supported writes (mark read x2, post, update, upload, react)
//     idempotent within a short local window.
//
// It intentionally does NOT persist message text, own a token, or fetch a
// whole workspace. A caller should request pages lazily as a user opens a
// conversation or thread. The write methods are deliberately narrow and do not
// retry: a timed-out write can be ambiguous at Slack's boundary. (Unlike the
// normalizers + cache, the write path stays in this module — it shares deep
// state/helpers with the read path.)

import { createHash } from "node:crypto";

import {
  slackReferencedUserGroupIds,
  slackReferencedUserIds,
} from "./slack-display.js";
import {
  isSlackFileId,
  normalizeSlackFileId,
  normalizeSlackMessageFiles,
  selectSlackFilePrivatePreviewUrl,
} from "./slack-message-files.js";
import { createSlackDirectory } from "./slack-directory.js";
import {
  compareSlackTimestamps,
  isSlackAppId,
  isSlackTimestamp,
  safeHttpUrl,
  slackProfileLabel,
  slackTimestampToMs,
  slackTimestampToIso,
} from "./slack-common.js";

import {
  TimedLruCache,
} from "./slack-message-cache.js";
import {
  DEFAULTS,
  FILE_SHARE_DESTINATION_ID_RE,
  REACTION_NAME_RE,
  avatarForConversation,
  clampPositiveInteger,
  compactUserProfile,
  compareDirectoryEntries,
  isSlackConversationId,
  isSlackUserId,
  messageContexts,
  nonEmptyString,
  normalizeDirectoryCustomEmojis,
  normalizeDirectoryUser,
  normalizeDirectoryUserGroup,
  normalizeSlackConversation,
  normalizeSlackMessage,
  stableMessages,
  withResolvedUserProfile,
} from "./slack-message-normalize.js";

// Re-exported so server.js and this service's probe keep importing the ts
// helpers from here; the bodies live in slack-common.js.
export {
  compareSlackTimestamps,
  isSlackTimestamp,
  slackTimestampToMs,
  slackTimestampToIso,
};

export const SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

const AMBIGUOUS_SLACK_WRITE_CODES = new Set([
  "fatal_error",
  "internal_error",
  "request_timeout",
  "service_unavailable",
]);

// Re-exported so this service's probe + server.js keep importing these from here
// (the bodies live in slack-message-normalize.js).
export {
  compactUserProfile,
  isSlackConversationId,
  normalizeSlackConversation,
  normalizeSlackMessage,
};

export class SlackMessageServiceError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = "SlackMessageServiceError";
    this.code = opts.code || "slack_message_service_error";
    if (opts.status) this.status = opts.status;
    if (opts.method) this.method = opts.method;
    // Server routes can turn this into the familiar Slack-specific error label
    // without parsing Error.message. This is intentionally the raw Slack code,
    // not an API payload (which may contain sensitive message data).
    if (opts.slackError) this.slackError = opts.slackError;
  }
}

function clone(value) {
  // Node >=20 is a project requirement. Returning a clone makes cache callers
  // free to decorate a response without corrupting future cache hits.
  return structuredClone(value);
}

function optionalCursor(value, maxLength) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength || /[\0\r\n]/.test(value)) {
    throw new SlackMessageServiceError("Invalid Slack pagination cursor.", {
      code: "invalid_cursor",
      status: 400,
    });
  }
  return value;
}

function pageLimit(value, fallback, max) {
  if (value == null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new SlackMessageServiceError("Page limit must be a positive integer.", {
      code: "invalid_limit",
      status: 400,
    });
  }
  return Math.min(number, max);
}

function requireConversationId(value) {
  if (!isSlackConversationId(value)) {
    throw new SlackMessageServiceError("Invalid Slack conversation id.", {
      code: "invalid_conversation_id",
      status: 400,
    });
  }
  return value;
}

function requireFileShareDestinationId(value) {
  if (typeof value !== "string" || !FILE_SHARE_DESTINATION_ID_RE.test(value)) {
    throw new SlackMessageServiceError(
      "This thread is not attached to a shareable Slack conversation. Refresh it and try again.",
      {
        code: "invalid_file_destination",
        status: 400,
      },
    );
  }
  return value;
}

function requireThreadTs(value) {
  if (!isSlackTimestamp(value)) {
    throw new SlackMessageServiceError("Invalid Slack thread timestamp.", {
      code: "invalid_thread_ts",
      status: 400,
    });
  }
  return value;
}

function requireMessageTs(value) {
  if (!isSlackTimestamp(value)) {
    throw new SlackMessageServiceError("Invalid Slack message timestamp.", {
      code: "invalid_message_ts",
      status: 400,
    });
  }
  return value;
}

// Slack file_share messages historically expose a singular `file` and only
// later (or in some thread replies) the `files` array. Prefer the array when
// it has entries so a richer multi-file payload wins.

function slackFileShareEntries(rawFile) {
  const shares = rawFile?.shares;
  if (!shares || typeof shares !== "object" || Array.isArray(shares)) return [];
  const entries = [];
  for (const visibility of ["public", "private"]) {
    const byChannel = shares[visibility];
    if (!byChannel || typeof byChannel !== "object" || Array.isArray(byChannel)) continue;
    for (const [channelId, items] of Object.entries(byChannel)) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        entries.push({
          channelId,
          ts: isSlackTimestamp(item.ts) ? item.ts : null,
          threadTs: isSlackTimestamp(item.thread_ts) ? item.thread_ts : null,
        });
      }
    }
  }
  return entries;
}

function slackFileIsSharedToDestination(rawFile, conversationId, threadTs) {
  if (!isSlackFileId(rawFile?.id) || !conversationId) return false;
  return slackFileShareEntries(rawFile).some((entry) => {
    if (entry.channelId !== conversationId) return false;
    if (!threadTs) return true;
    return entry.threadTs === threadTs;
  });
}

function requireFileId(value) {
  const fileId = normalizeSlackFileId(value);
  if (!fileId) {
    throw new SlackMessageServiceError("Invalid Slack file id.", {
      code: "invalid_file_id",
      status: 400,
    });
  }
  return fileId;
}

function requireMessageText(value, maxChars) {
  if (typeof value !== "string" || !value.trim()) {
    throw new SlackMessageServiceError("Message text is required.", {
      code: "invalid_text",
      status: 400,
    });
  }
  if (value.length > maxChars) {
    throw new SlackMessageServiceError(`Message text must be at most ${maxChars} characters.`, {
      code: "message_too_long",
      status: 400,
    });
  }
  // Preserve leading/trailing whitespace exactly as the user entered it. Only
  // the validation check trims, because a whitespace-only Slack message is not
  // useful in this text-only surface.
  return value;
}

function optionalUploadComment(value, maxChars) {
  if (value == null || value === "" || (typeof value === "string" && !value.trim())) return null;
  if (typeof value !== "string") {
    throw new SlackMessageServiceError("File comment must be text.", {
      code: "invalid_text",
      status: 400,
    });
  }
  if (value.length > maxChars) {
    throw new SlackMessageServiceError(`File comment must be at most ${maxChars} characters.`, {
      code: "message_too_long",
      status: 400,
    });
  }
  return value;
}

function requireUploadFilename(value) {
  if (typeof value !== "string") {
    throw new SlackMessageServiceError("Provide a valid file name.", {
      code: "invalid_file_name",
      status: 400,
    });
  }
  // Browsers normally supply a basename, but the route is credential-free and
  // can be called directly. Strip both POSIX and Windows path components so a
  // hostile multipart filename can never become a path or UI control string.
  const filename = value
    .replaceAll("\\", "/")
    .split("/")
    .at(-1)
    ?.trim()
    .normalize("NFC");
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.length > 255 ||
    Buffer.byteLength(filename, "utf8") > 1024 ||
    /[\0-\x1f\x7f\u202a-\u202e\u2066-\u2069]/i.test(filename)
  ) {
    throw new SlackMessageServiceError("Provide a valid file name.", {
      code: "invalid_file_name",
      status: 400,
    });
  }
  return filename;
}

function requireUploadBytes(value) {
  if (!Buffer.isBuffer(value) || value.length === 0) {
    throw new SlackMessageServiceError("Choose a non-empty file to upload.", {
      code: "invalid_file",
      status: 400,
    });
  }
  if (value.length > SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES) {
    throw new SlackMessageServiceError("Slack file uploads are limited to 25 MiB.", {
      code: "file_upload_too_large",
      status: 413,
    });
  }
  return value;
}

function optionalBoolean(value, field) {
  if (value == null) return false;
  if (typeof value !== "boolean") {
    throw new SlackMessageServiceError(`${field} must be true or false.`, {
      code: "invalid_boolean",
      status: 400,
    });
  }
  return value;
}

function requireReactionName(value) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    value.length > 128 ||
    !REACTION_NAME_RE.test(value)
  ) {
    throw new SlackMessageServiceError("Provide a valid Slack emoji name.", {
      code: "invalid_reaction_name",
      status: 400,
    });
  }
  return value.toLowerCase();
}

function requireReactionAction(value) {
  if (value !== "add" && value !== "remove") {
    throw new SlackMessageServiceError("Reaction action must be 'add' or 'remove'.", {
      code: "invalid_reaction_action",
      status: 400,
    });
  }
  return value;
}

function optionalCommandId(value) {
  if (value == null || value === "") return null;
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    value.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new SlackMessageServiceError("Provide a valid command id.", {
      code: "invalid_command_id",
      status: 400,
    });
  }
  return value;
}

function responseCursor(payload) {
  const cursor = payload?.response_metadata?.next_cursor;
  return typeof cursor === "string" && cursor ? cursor : null;
}

function makeMinimalConversation(id) {
  return {
    id,
    type: "unknown",
    name: null,
    title: "Conversation",
    isPrivate: false,
    isIm: false,
    isMpim: false,
    isArchived: false,
    isMember: false,
    peerUserId: null,
    topic: "",
    unreadCount: 0,
    lastRead: null,
    latestTs: null,
    updatedAt: null,
  };
}

// API contract:
//   const service = createSlackMessageService({
//     api: (method, params, transportContext?) => ...,       // read transport
//     writeApi: (method, params, transportContext?) => ...,  // optional write transport
//     uploadApi: (url, bytes, transportContext?) => ...,      // raw external upload
//   })
//   await service.listConversations({ cursor?, limit?, fresh? })
//   await service.getConversation(channelId, { fresh? })
//   await service.getDirectory({ fresh? })
//   await service.getHistory(channelId, { cursor?, limit?, fresh? })
//   await service.getThread(channelId, threadTs, { cursor?, limit?, fresh? })
//   service.peekHistory(channelId, { cursor?, limit? })       // stale-bounded, no transport
//   service.peekThread(channelId, threadTs, { cursor?, limit? })
//   await service.getFileInfo(fileId, { fresh? })
//   await service.markConversationRead({ conversationId, ts })
//   await service.postMessage({ conversationId, text, threadTs?, replyBroadcast?, commandId? })
//   await service.updateMessage({ conversationId, ts, text, commandId? })
//   await service.uploadFile({ conversationId, filename, bytes, text?, threadTs?, commandId })
//   await service.changeReaction({ conversationId, ts, name, action, commandId? })
//
// The injected API function must resolve to the decoded Slack Web API JSON.
// An `{ ok:false, error }` result becomes an Error with `.slackError`, allowing
// server.js to reuse its existing friendly Slack-error mapping. `transportContext`
// is server-internal and opaque to the service's returned shapes; server.js uses
// it to bind every call in an operation to one user token.
export function createSlackMessageService(opts = {}) {
  if (typeof opts.api !== "function") {
    throw new TypeError("createSlackMessageService requires api(method, params)");
  }
  const api = opts.api;
  // The normal server adapter supplies writeApi so it can call its POST path.
  // For a smaller test adapter, the third argument makes the write intent
  // explicit without conflating it with a read call while retaining the
  // server-internal transport context.
  const writeApi =
    typeof opts.writeApi === "function"
      ? opts.writeApi
      : (method, params, transportContext) => api(method, params, { write: true, transportContext });
  const uploadApi =
    typeof opts.uploadApi === "function"
      ? opts.uploadApi
      : async () => {
          throw new SlackMessageServiceError("Slack file upload transport is unavailable.", {
            code: "upload_transport_unavailable",
            status: 500,
          });
        };
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const sleep =
    typeof opts.sleep === "function"
      ? opts.sleep
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const userProfileTtlMs =
    Number(cfg.userProfileTtlMs) > 0 ? Number(cfg.userProfileTtlMs) : DEFAULTS.userProfileTtlMs;
  const userEnrichmentBudgetMs =
    Number.isFinite(Number(cfg.userEnrichmentBudgetMs)) && Number(cfg.userEnrichmentBudgetMs) >= 0
      ? Math.min(Number(cfg.userEnrichmentBudgetMs), 5_000)
      : DEFAULTS.userEnrichmentBudgetMs;
  const userProfileLookupTimeoutMs =
    Number.isFinite(Number(cfg.userProfileLookupTimeoutMs)) && Number(cfg.userProfileLookupTimeoutMs) > 0
      ? Math.min(Number(cfg.userProfileLookupTimeoutMs), 12_000)
      : DEFAULTS.userProfileLookupTimeoutMs;
  const userProfileFailureTtlMs =
    Number(cfg.userProfileFailureTtlMs) > 0
      ? Math.min(Number(cfg.userProfileFailureTtlMs), 5 * 60_000)
      : DEFAULTS.userProfileFailureTtlMs;
  const userGroupTtlMs =
    Number(cfg.userGroupTtlMs) > 0 ? Number(cfg.userGroupTtlMs) : DEFAULTS.userGroupTtlMs;
  const userGroupEnrichmentBudgetMs =
    Number.isFinite(Number(cfg.userGroupEnrichmentBudgetMs)) &&
    Number(cfg.userGroupEnrichmentBudgetMs) >= 0
      ? Math.min(Number(cfg.userGroupEnrichmentBudgetMs), 5_000)
      : DEFAULTS.userGroupEnrichmentBudgetMs;
  const userGroupLookupTimeoutMs =
    Number.isFinite(Number(cfg.userGroupLookupTimeoutMs)) &&
    Number(cfg.userGroupLookupTimeoutMs) > 0
      ? Math.min(Number(cfg.userGroupLookupTimeoutMs), 12_000)
      : DEFAULTS.userGroupLookupTimeoutMs;
  const directoryTtlMs =
    Number(cfg.directoryTtlMs) > 0 ? Number(cfg.directoryTtlMs) : DEFAULTS.directoryTtlMs;
  const timelineStaleGraceMs =
    Number.isFinite(Number(cfg.timelineStaleGraceMs)) && Number(cfg.timelineStaleGraceMs) >= 0
      ? Math.min(Number(cfg.timelineStaleGraceMs), 30 * 60_000)
      : DEFAULTS.timelineStaleGraceMs;
  const fileInfoTtlMs =
    Number(cfg.fileInfoTtlMs) > 0
      ? Math.min(Number(cfg.fileInfoTtlMs), DEFAULTS.fileInfoTtlMs)
      : DEFAULTS.fileInfoTtlMs;
  const fileSharePollDelaysMs = (
    Array.isArray(cfg.fileSharePollDelaysMs)
      ? cfg.fileSharePollDelaysMs
      : DEFAULTS.fileSharePollDelaysMs
  )
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .slice(0, 8);
  const maxFileInfoEntries = clampPositiveInteger(
    cfg.maxFileInfoEntries,
    DEFAULTS.maxFileInfoEntries,
    DEFAULTS.maxFileInfoEntries,
  );
  const byteBudget = Number.isFinite(Number(cfg.maxCacheBytes)) && Number(cfg.maxCacheBytes) > 0
    ? Number(cfg.maxCacheBytes)
    : DEFAULTS.maxCacheBytes;
  let viewerId = nonEmptyString(opts.viewerId);
  // Whether any viewer has been set since construction (see setViewerId).
  let viewerSeen = Boolean(viewerId);
  // This server's own Slack app (server.js reads it off the Socket Mode app
  // token). The viewer's sends from here carry its app_id, and normalizeSentVia
  // leaves those unlabeled. Read on every page so a newly saved token counts.
  const ownAppId = () => {
    const value = typeof opts.ownAppId === "function" ? opts.ownAppId() : opts.ownAppId;
    return isSlackAppId(value) ? value : null;
  };

  const cacheOptions = (maxEntries) => ({
    maxEntries,
    maxBytes: byteBudget,
    now,
  });
  const conversationPages = new TimedLruCache(cacheOptions(cfg.maxConversationPages));
  const directoryCache = new TimedLruCache(cacheOptions(1));
  const historyPages = new TimedLruCache(cacheOptions(cfg.maxHistoryPages));
  const threadPages = new TimedLruCache(cacheOptions(cfg.maxThreadPages));
  const conversationIndex = new TimedLruCache(cacheOptions(cfg.maxConversationIndex));
  const threadRoots = new TimedLruCache(cacheOptions(cfg.maxThreadRoots));
  const activity = new TimedLruCache(cacheOptions(cfg.maxActivityEntries));
  const readCursors = new Map();
  // subscriptions.thread.get is not reachable with this token, so there is no
  // upstream read-back to keep thread reads monotonic the way conversations.info
  // does for channels. This process-shared per-thread cursor is that backstop.
  const threadReadCursors = new Map();
  const readMarkTails = new Map();
  const maxUserProfiles = clampPositiveInteger(cfg.maxUserProfiles, DEFAULTS.maxUserProfiles, 10_000);
  // One shared user-profile + usergroup directory for BOTH Slack surfaces. When
  // the server injects a directory, this service and the notification reader use
  // the SAME cache — no double users.info/usergroups.list spend, and they can't
  // disagree right after a Connect. Absent (a focused test adapter), self-provision
  // one over this service's own api so behavior is unchanged. compactUserProfile is
  // the stored profile shape; the profile in-flight dedupe now lives in the
  // directory (one users.info even when two pages reference the same person).
  const directory =
    opts.directory ||
    createSlackDirectory({
      api: (method, token, params, callOpts) =>
        api(method, params, { token, priority: callOpts?.priority, signal: callOpts?.signal }),
      normalizeProfile: compactUserProfile,
      now,
      profileTtlMs: userProfileTtlMs,
      failureTtlMs: userProfileFailureTtlMs,
      groupTtlMs: userGroupTtlMs,
      groupFailureTtlMs: Math.max(
        1_000,
        Number(cfg.userGroupFailureTtlMs) || DEFAULTS.userGroupFailureTtlMs,
      ),
      groupLookupTimeoutMs: userGroupLookupTimeoutMs,
      maxProfiles: maxUserProfiles,
      maxGroups: clampPositiveInteger(cfg.maxUserGroups, DEFAULTS.maxUserGroups, 10_000),
    });
  const fileInfoCache = new TimedLruCache(cacheOptions(maxFileInfoEntries));
  // `inFlight` retains every active read, including an invalidated older
  // generation that is still awaiting Slack. `currentInFlight` points to the
  // generation a new matching caller may join.
  const inFlight = new Map();
  const currentInFlight = new Map();
  let nextInFlightId = 0;
  const commands = new Map(); // commandId -> pending/success/unknown mutation
  // Upload ticket allocation and raw byte transfer cannot create a visible
  // Slack file on their own: Slack discards them unless completion is called.
  // Remember failures from those stages so the generic mutation classifier
  // does not mistake a transport-shaped error for an ambiguous shared file.
  const definiteWriteFailures = new WeakSet();
  // Incremented by clear(), which severs every active read regardless of why
  // the service was reset (usually an identity/token change).
  let resetEpoch = 0;
  let identityEpoch = 0;

  const threadKey = (conversationId, threadTs) => `${conversationId}\u0000${threadTs}`;
  const pageKey = (kind, details) => `${kind}:${JSON.stringify(details)}`;

  async function call(method, params, { write = false, transportContext = null } = {}) {
    // No retry belongs here. A write may have reached Slack even if the caller
    // observes a transport timeout; the UI must refresh rather than replay an
    // unknown outcome.
    const payload = await (write ? writeApi(method, params, transportContext) : api(method, params, transportContext));
    if (!payload || payload.ok !== true) {
      const slackError = typeof payload?.error === "string" ? payload.error : null;
      throw new SlackMessageServiceError(
        `Slack ${method} failed${slackError ? `: ${slackError}` : "."}`,
        { code: "slack_api_error", method, slackError },
      );
    }
    return payload;
  }

  // A users.list entry as the compact profile users.info yields. normalizeDirectoryUser
  // already folds its displayName to display || real || handle (the canonical
  // label), so seeding it keeps the label identical to a users.info answer — no
  // handle-vs-real-name flip when one path re-seeds the other. An id-only
  // fallback is not a name.
  function directoryUserProfile(user) {
    const field = (value) => (nonEmptyString(value) && value !== user.id ? value : "");
    return {
      display_name: field(user.displayName),
      real_name: field(user.realName),
      name: field(user.name),
      image_72: safeHttpUrl(user.avatarUrl),
    };
  }

  function profilesFromCachedDirectory(ids) {
    const wanted = new Set(ids);
    const profiles = new Map();
    if (!wanted.size) return profiles;
    const directory = directoryCache.get("directory");
    for (const user of Array.isArray(directory?.users) ? directory.users : []) {
      if (!wanted.has(user?.id)) continue;
      const profile = directoryUserProfile(user);
      if (slackProfileLabel(profile)) profiles.set(user.id, profile);
      if (profiles.size === wanted.size) break;
    }
    return profiles;
  }

  function startUserProfileLookup(id, readContext) {
    // Delegated to the shared directory: it owns the cache, the failure backoff,
    // the per-id in-flight dedupe (one users.info even when two pages reference
    // the same person), the local lookup deadline, and the epoch guard
    // (readContext.isCurrent reflects this service's reset/identity epochs, so a
    // late response never lands in the next identity's cache).
    return directory.getProfile(id, {
      token: readContext.transportContext?.token,
      priority: readContext.transportContext?.priority,
      signal: readContext.transportContext?.signal,
      identityIsCurrent: readContext.isCurrent,
      timeoutMs: userProfileLookupTimeoutMs,
    });
  }

  async function waitForUserEnrichment(workers, stopStartingLookups) {
    if (!workers.length) return;
    if (userEnrichmentBudgetMs <= 0) {
      stopStartingLookups();
      return;
    }
    let timer = null;
    try {
      await Promise.race([
        Promise.all(workers),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            // Workers already awaiting Slack are allowed to finish and seed the
            // cache, but none may turn a short display budget into a long
            // background queue after the caller has its primary content.
            stopStartingLookups();
            resolve();
          }, userEnrichmentBudgetMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function resolveUserProfiles(rawItems, readContext) {
    const contexts = messageContexts(rawItems);
    const mentionedIds = [];
    const authorIds = [];
    const seen = new Set();
    const remember = (id, target) => {
      if (!isSlackUserId(id) || seen.has(id)) return;
      seen.add(id);
      target.push(id);
    };
    // Resolve visible mentions first. Previously the author-only pass could
    // consume the entire lookup budget before a single <@U...> was enriched.
    for (const raw of contexts) {
      for (const id of slackReferencedUserIds(raw)) remember(id, mentionedIds);
    }
    for (const raw of contexts) {
      remember(nonEmptyString(raw?.user), authorIds);
    }
    const ids = [...mentionedIds, ...authorIds];

    const profiles = new Map();
    const directoryProfiles = profilesFromCachedDirectory(ids);
    const lookupLimit = Math.max(0, Math.floor(Number(cfg.maxUserLookupsPerRead) || 0));
    const missing = [];
    for (const id of ids) {
      const cached = directory.cachedProfile(id) || directoryProfiles.get(id);
      if (cached) {
        profiles.set(id, cached);
        // Re-seed the shared per-id cache from the identity-safe bulk directory
        // snapshot, so an evicted entry degrades to the cached directory instead
        // of a users.info fanout.
        directory.seedProfile(id, cached);
        continue;
      }
      // A known-but-expired (or restored) name displays now; it still counts as
      // missing, so the bounded refresh below replaces it when Slack answers.
      const known = directory.knownProfile(id);
      if (known) profiles.set(id, known);
      if (!directory.isProfileFailed(id) && missing.length < lookupLimit) {
        missing.push(id);
      }
    }
    if (!missing.length) return profiles;

    const concurrency = Math.max(
      1,
      Math.min(Math.floor(Number(cfg.userLookupConcurrency) || 1), missing.length),
    );
    let next = 0;
    let acceptingLookups = userEnrichmentBudgetMs > 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (acceptingLookups && next < missing.length) {
        if (!readContext.isCurrent()) return;
        const id = missing[next];
        next += 1;
        const profile = await startUserProfileLookup(id, readContext);
        if (profile && readContext.isCurrent()) profiles.set(id, profile);
      }
    });
    // Do not await a rate-pacer queue (or a slow Slack response) before showing
    // the primary list/history/thread content. Already-started work continues
    // safely, but the budget boundary stops the workers from draining a long
    // users.info queue after the page has returned.
    await waitForUserEnrichment(workers, () => {
      acceptingLookups = false;
    });
    acceptingLookups = false;
    return profiles;
  }

  async function resolveUserGroups(rawItems, readContext) {
    const ids = [];
    const seen = new Set();
    for (const raw of messageContexts(rawItems)) {
      for (const id of slackReferencedUserGroupIds(raw)) {
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
    }
    // Delegated to the shared directory: it owns the usergroups.list flight, the
    // { handle, name } cache and the unavailable-until backoff. The display budget
    // keeps a cold lookup from delaying the timeline — the flight still seeds the
    // shared cache for the next read.
    return directory.resolveUserGroups(ids, {
      token: readContext.transportContext?.token,
      priority: readContext.transportContext?.priority,
      signal: readContext.transportContext?.signal,
      identityIsCurrent: readContext.isCurrent,
      budgetMs: userGroupEnrichmentBudgetMs,
    });
  }

  async function cachedRead(
    cache,
    key,
    ttlMs,
    fresh,
    scope,
    transportContext,
    load,
    invalidationAttempts = 0,
  ) {
    if (!fresh) {
      const cached = cache.get(key);
      if (cached) return cloneReadResponse(cached);
    }
    const startResetEpoch = resetEpoch;
    const startIdentityEpoch = identityEpoch;
    const running = currentInFlight.get(key);
    if (running && !running.invalidated) return cloneReadResponse(await running.promise, startIdentityEpoch);
    // A write only invalidates its own conversation (plus the conversation
    // list, whose pages can reorder). Keeping an explicit read record avoids
    // making unrelated channel loads retry or fail because another channel was
    // active at the same time.
    const flightId = `${startIdentityEpoch}:${++nextInFlightId}`;
    const flight = { key, scope, invalidated: false, promise: null };
    const readContext = {
      resetEpoch: startResetEpoch,
      identityEpoch: startIdentityEpoch,
      transportContext,
      isCurrent: () =>
        startResetEpoch === resetEpoch && startIdentityEpoch === identityEpoch && !flight.invalidated,
    };
    const promise = (async () => {
      const value = await load(readContext);
      if (startIdentityEpoch !== identityEpoch) throw identityChangedError();
      if (flight.invalidated) {
        // The old response must neither populate the cache nor reach the
        // caller after a write invalidated its view. Reads are safe to retry
        // once; a second concurrent invalidation becomes an explicit 409
        // instead of spinning against a busy conversation forever.
        if (invalidationAttempts < 1) {
          // The mutation already evicted this view's cache entry. A normal
          // retry can therefore reuse a newer-generation in-flight/cache
          // result when another caller has already started the required read.
          return cachedRead(
            cache,
            key,
            ttlMs,
            false,
            scope,
            transportContext,
            load,
            invalidationAttempts + 1,
          );
        }
        throw new SlackMessageServiceError("Slack view changed while loading. Refresh and try again.", {
          code: "slack_view_changed",
          status: 409,
        });
      }
      cache.set(key, value, ttlMs);
      return value;
    })();
    flight.promise = promise;
    inFlight.set(flightId, flight);
    currentInFlight.set(key, flight);
    try {
      return cloneReadResponse(await promise, startIdentityEpoch);
    } finally {
      inFlight.delete(flightId);
      if (currentInFlight.get(key) === flight) currentInFlight.delete(key);
    }
  }

  function identityChangedError() {
    return new SlackMessageServiceError("Slack connection changed while loading. Try again.", {
      code: "slack_identity_changed",
      status: 409,
    });
  }

  async function loadDirectoryUsers(readContext) {
    const maxUsers = clampPositiveInteger(
      cfg.maxDirectoryUsers,
      DEFAULTS.maxDirectoryUsers,
      10_000,
    );
    const maxPages = clampPositiveInteger(
      cfg.maxDirectoryUserPages,
      DEFAULTS.maxDirectoryUserPages,
      100,
    );
    const pageSize = clampPositiveInteger(
      cfg.maxDirectoryUserPageSize,
      DEFAULTS.maxDirectoryUserPageSize,
      200,
    );
    const users = [];
    const seenIds = new Set();
    let cursor = null;
    let pages = 0;
    let truncated = false;

    while (pages < maxPages && users.length < maxUsers) {
      if (!readContext.isCurrent()) throw identityChangedError();
      const payload = await call(
        "users.list",
        {
          limit: Math.min(pageSize, Math.max(1, maxUsers - users.length)),
          cursor: cursor || undefined,
        },
        { transportContext: readContext.transportContext },
      );
      if (!readContext.isCurrent()) throw identityChangedError();
      pages += 1;
      for (const raw of Array.isArray(payload.members) ? payload.members : []) {
        const user = normalizeDirectoryUser(raw);
        if (!user || seenIds.has(user.id)) continue;
        if (users.length >= maxUsers) {
          truncated = true;
          break;
        }
        seenIds.add(user.id);
        users.push(user);
        // Seed the shared per-id cache so timeline enrichment reuses these
        // profiles instead of a users.info fanout.
        const profile = directoryUserProfile(user);
        if (slackProfileLabel(profile)) directory.seedProfile(user.id, profile);
      }
      const nextCursor = responseCursor(payload);
      if (!nextCursor) {
        cursor = null;
        break;
      }
      if (nextCursor === cursor) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }
    if (cursor) truncated = true;
    users.sort((a, b) => compareDirectoryEntries(a, b, ["displayName", "realName", "name", "id"]));
    return { users, truncated };
  }

  async function loadDirectoryUserGroups(readContext) {
    if (!readContext.isCurrent()) throw identityChangedError();
    // Share the ONE whole-workspace usergroups.list flight the directory owns, so
    // a cold directory tab and a cold timeline mention-enrichment issue a single
    // call. The flight also seeds the shared { handle, name } cache; here we build
    // the tab's own richer normalized list from the raw payload.
    const payload = await directory.fetchUserGroups({
      token: readContext.transportContext?.token,
      priority: readContext.transportContext?.priority,
      signal: readContext.transportContext?.signal,
      identityIsCurrent: readContext.isCurrent,
    });
    if (!readContext.isCurrent()) throw identityChangedError();
    // Propagate a real failure (esp. missing_scope) so a total directory
    // authorization failure is not hidden as an empty-but-successful tab.
    if (!payload?.ok) {
      const error = new Error("Slack usergroups.list failed.");
      if (typeof payload?.error === "string") error.slackError = payload.error;
      throw error;
    }
    const maxGroups = clampPositiveInteger(
      cfg.maxDirectoryUserGroups,
      DEFAULTS.maxDirectoryUserGroups,
      5_000,
    );
    const groups = [];
    const seenIds = new Set();
    for (const raw of Array.isArray(payload.usergroups) ? payload.usergroups : []) {
      const group = normalizeDirectoryUserGroup(raw);
      if (!group || seenIds.has(group.id)) continue;
      seenIds.add(group.id);
      groups.push(group);
    }
    groups.sort((a, b) => compareDirectoryEntries(a, b, ["handle", "name", "id"]));
    return { userGroups: groups.slice(0, maxGroups), truncated: groups.length > maxGroups };
  }

  async function loadDirectoryCustomEmojis(readContext) {
    if (!readContext.isCurrent()) throw identityChangedError();
    const payload = await call("emoji.list", {}, { transportContext: readContext.transportContext });
    if (!readContext.isCurrent()) throw identityChangedError();
    return normalizeDirectoryCustomEmojis(
      payload.emoji,
      cfg.maxDirectoryCustomEmojis,
      cfg.maxDirectoryEmojiAliasDepth,
    );
  }

  async function directoryCollection(load, { failOpen = false } = {}) {
    try {
      return { value: await load(), missingScope: null };
    } catch (error) {
      // These collections are independently useful. During a staged manifest
      // rollout, one missing optional scope should not suppress the other two.
      if (error?.slackError === "missing_scope" || failOpen) {
        return {
          value: null,
          missingScope: error?.slackError === "missing_scope" ? error : null,
        };
      }
      throw error;
    }
  }

  async function getDirectory(input = {}, transportContext = null) {
    return cachedRead(
      directoryCache,
      "directory",
      directoryTtlMs,
      input.fresh === true,
      { kind: "directory" },
      transportContext,
      async (readContext) => {
        const collections = await Promise.all([
          directoryCollection(() => loadDirectoryUsers(readContext)),
          // User-group names are optional display/composer enrichment and use
          // their own short bounded flight. A transient failure there must not
          // discard independently successful users and custom emoji.
          directoryCollection(
            () => loadDirectoryUserGroups(readContext),
            { failOpen: true },
          ),
          directoryCollection(() => loadDirectoryCustomEmojis(readContext)),
        ]);
        const [usersResult, groupsResult, emojisResult] = collections;
        if (collections.every((result) => !result.value)) {
          // Do not turn an entirely unauthorized directory into a misleading
          // successful empty response. Preserve Slack's missing_scope mapping.
          throw collections.find((result) => result.missingScope)?.missingScope;
        }
        return {
          users: usersResult.value?.users || [],
          userGroups: groupsResult.value?.userGroups || [],
          customEmojis: emojisResult.value?.customEmojis || [],
          truncated: collections.some((result) => result.value?.truncated === true),
        };
      },
    );
  }

  async function getFileInfo(fileId, input = {}, transportContext = null) {
    const normalizedFileId = requireFileId(fileId);
    const key = pageKey("file-info", { fileId: normalizedFileId });
    return cachedRead(
      fileInfoCache,
      key,
      fileInfoTtlMs,
      input.fresh === true,
      { kind: "file", fileId: normalizedFileId },
      transportContext,
      async (readContext) => {
        const payload = await call(
          "files.info",
          { file: normalizedFileId },
          { transportContext: readContext.transportContext },
        );
        const normalized = normalizeSlackMessageFiles([payload.file]);
        const file = normalized.files[0] || null;
        if (!file || file.id !== normalizedFileId) {
          throw new SlackMessageServiceError("Slack returned invalid file information.", {
            code: "invalid_slack_response",
            status: 502,
            method: "files.info",
          });
        }
        return {
          file,
          // This value is server-internal. Message/file JSON normalizers never
          // expose Slack's authenticated private URLs to the browser.
          previewUrl: selectSlackFilePrivatePreviewUrl(payload.file),
        };
      },
    );
  }

  function rememberConversation(conversation, readContext = null) {
    if (readContext && !readContext.isCurrent()) return;
    if (!conversation?.id) return;
    conversationIndex.set(conversation.id, conversation, cfg.conversationTtlMs);
    directory.seedConversationNames([{
      id: conversation.id,
      name: conversation.name,
      is_im: conversation.isIm,
      is_mpim: conversation.isMpim,
    }]);
  }

  function conversationForResponse(conversationId, cached = null) {
    const conversation = cached || conversationIndex.get(conversationId) || makeMinimalConversation(conversationId);
    const name = directory.cachedConversationName(conversationId);
    if (!name || conversation.isIm || conversation.isMpim) return clone(conversation);
    return { ...clone(conversation), name, title: `#${name}` };
  }

  // An author the page could only label with its raw id (the 150ms enrichment
  // budget ran out, or the name arrived after the page was cached) takes the
  // directory's known name. Only id-shaped placeholders are replaced: a real
  // name from Slack or the page always wins.
  function healAuthor(author) {
    if (!author || !isSlackUserId(author.id)) return;
    const name = typeof author.name === "string" ? author.name : "";
    if (name && name !== author.id && name !== "Unknown user") return;
    const profile = directory.knownProfile(author.id);
    const label = slackProfileLabel(profile);
    if (!label) return;
    author.name = label;
    if (!author.avatarUrl) author.avatarUrl = safeHttpUrl(profile.image_72) || null;
  }
  // The browser's users.list snapshot is capped and never holds Slack Connect
  // guests, so it cannot name everyone the server knows. Hand it the known
  // labels it would otherwise lack, never rewriting displayText (its offsets
  // index every other range): a "@member"/id placeholder mention gets `label`,
  // and a reaction gets `userLabels` for the reactors the directory knows (the
  // viewer is shown as "You" by the browser).
  function labelMentions(message) {
    const text = typeof message?.displayText === "string" ? message.displayText : "";
    for (const mention of Array.isArray(message?.displayMentions) ? message.displayMentions : []) {
      if (mention?.kind !== "user" || !isSlackUserId(mention.id)) continue;
      const shown = text.slice(mention.start, mention.end);
      if (shown !== "@member" && shown !== `@${mention.id}` && shown !== mention.id) continue;
      const label = slackProfileLabel(directory.knownProfile(mention.id));
      if (label) mention.label = label;
    }
  }
  function labelReactors(message) {
    for (const reaction of Array.isArray(message?.reactions) ? message.reactions : []) {
      const labels = {};
      for (const id of Array.isArray(reaction?.userIds) ? reaction.userIds : []) {
        if (id === viewerId) continue;
        const label = slackProfileLabel(directory.knownProfile(id));
        if (label) labels[id] = label;
      }
      if (Object.keys(labels).length) reaction.userLabels = labels;
    }
  }
  function healMessage(message) {
    if (!message || typeof message !== "object") return;
    healAuthor(message.author);
    labelMentions(message);
    labelReactors(message);
    for (const shared of Array.isArray(message.sharedMessages) ? message.sharedMessages : []) {
      healAuthor(shared?.author);
      labelMentions(shared);
    }
    // A thread-broadcast root is one bounded level (its own threadRoot is null).
    if (message.threadRoot) healMessage(message.threadRoot);
  }

  // A bounded peer lookup may finish after a conversation page was cached.
  // Enrich only the response copy, including cache-only timelines: that lets
  // names/avatars improve immediately without another Slack call or changes to
  // the authoritative message cache, read cursors, or mutation invalidation.
  // Healing reads knownProfile (fresh or stale), never the transport, so the
  // peek paths stay cache-only.
  function cloneReadResponse(value, expectedIdentityEpoch = identityEpoch) {
    if (expectedIdentityEpoch !== identityEpoch) throw identityChangedError();
    const response = clone(value);
    for (const message of Array.isArray(response?.messages) ? response.messages : []) {
      healMessage(message);
    }
    for (const reply of Array.isArray(response?.replies) ? response.replies : []) healMessage(reply);
    if (response?.root) healMessage(response.root);
    const conversations = Array.isArray(response?.conversations)
      ? response.conversations
      : [response?.conversation || response];
    for (const conversation of conversations) {
      if (!conversation?.isIm || !conversation.peerUserId) continue;
      const profile = directory.knownProfile(conversation.peerUserId);
      if (!profile) continue;
      const name = slackProfileLabel(profile);
      const title = nonEmptyString(conversation.title);
      if (name && (!title || [
        "Direct message", "Conversation", conversation.id,
        conversation.peerUserId, `@${conversation.peerUserId}`,
      ].includes(title))) conversation.title = `@${name}`;
      const avatarUrl = avatarForConversation({ user_profile: profile }, "im");
      if (!conversation.avatarUrl && avatarUrl) conversation.avatarUrl = avatarUrl;
    }
    return response;
  }

  function rememberActivity(conversationId, messages, explicitThreadTs = null, readContext = null) {
    if (readContext && !readContext.isCurrent()) return;
    if (!conversationId || !messages?.length) return;
    let conversationLatest = null;
    const perThread = new Map();
    for (const message of messages) {
      if (!conversationLatest || compareSlackTimestamps(message.ts, conversationLatest) > 0) {
        conversationLatest = message.ts;
      }
      const rootTs = message.threadTs || (message.isThreadRoot ? message.ts : null) || explicitThreadTs;
      if (rootTs && (!perThread.get(rootTs) || compareSlackTimestamps(message.ts, perThread.get(rootTs)) > 0)) {
        perThread.set(rootTs, message.ts);
      }
    }
    const keepLatest = (key, ts) => {
      const current = activity.get(key);
      if (!current || compareSlackTimestamps(ts, current) >= 0) {
        activity.set(key, ts, cfg.activityTtlMs);
      }
    };
    if (conversationLatest) keepLatest(`conversation:${conversationId}`, conversationLatest);
    for (const [rootTs, latest] of perThread) {
      keepLatest(`thread:${threadKey(conversationId, rootTs)}`, latest);
    }
  }

  function updateConversationLatest(conversationId, message) {
    const current = conversationIndex.get(conversationId);
    if (!current) return;
    if (current.latestTs && compareSlackTimestamps(current.latestTs, message.ts) > 0) return;
    const next = {
      ...current,
      latestTs: message.ts,
      updatedAt: message.createdAt || current.updatedAt,
    };
    conversationIndex.set(next.id, next, cfg.conversationTtlMs);
  }

  function invalidateConversationListing() {
    // users.conversations pages can be reordered by a new message, so a page
    // that did not previously include this conversation may still be stale.
    // The list cache is small and bounded; clear it rather than guessing which
    // cursor pages Slack will reshuffle.
    conversationPages.clear();
    for (const flight of inFlight.values()) {
      if (flight.scope?.kind === "conversations") flight.invalidated = true;
    }
  }

  // Slack's write APIs do not return an authoritative timeline or reaction
  // aggregate. Invalidate every bounded view of the affected conversation so
  // the next read is source-of-truth rather than applying arithmetic to a
  // potentially stale cached count.
  function invalidateConversationViews(conversationId) {
    historyPages.invalidateWhere((value) => value.conversation?.id === conversationId);
    invalidateConversationListing();
    threadPages.invalidateWhere((value) => value.conversation?.id === conversationId);
    threadRoots.invalidateWhere((_value, key) => key.startsWith(`${conversationId}\u0000`));
    // An old history/thread read for this conversation must not win the race
    // after a write. Conversation-list reads are also invalidated because Slack
    // can move this conversation between cursor pages. Reads for any other
    // conversation remain valid and keep their normal coalescing behavior.
    for (const flight of inFlight.values()) {
      if (flight.scope?.conversationId === conversationId) {
        flight.invalidated = true;
      }
    }
  }

  function pruneCommands() {
    const ttl = Number(cfg.commandTtlMs) > 0 ? Number(cfg.commandTtlMs) : DEFAULTS.commandTtlMs;
    const limit = Number.isInteger(Number(cfg.maxCommands)) && Number(cfg.maxCommands) > 0
      ? Number(cfg.maxCommands)
      : DEFAULTS.maxCommands;
    for (const [key, entry] of commands) {
      if (entry.settledAt != null && now() - entry.settledAt >= ttl) commands.delete(key);
    }
    while (commands.size > limit) {
      const oldestSettled = [...commands.entries()].find(([, entry]) => entry.settledAt != null);
      if (!oldestSettled) break; // never evict a live write and allow a duplicate
      commands.delete(oldestSettled[0]);
    }
  }

  // A response that Slack parsed and returned (including a 4xx/rate limit or
  // `{ok:false}`) is safe to let the caller correct and retry. A transport
  // failure or HTTP 5xx is different: Slack may have accepted the write before
  // the response disappeared. Preserve that command id briefly and make the
  // caller refresh instead of accidentally creating a duplicate post.
  function isUnknownWriteOutcome(error) {
    if (
      error &&
      (typeof error === "object" || typeof error === "function") &&
      definiteWriteFailures.has(error)
    ) {
      return false;
    }
    const slackCode = error?.slackError || error?.code || null;
    // Slack explicitly documents these as potentially partially successful.
    // In particular, completeUploadExternal is single-use and may already have
    // shared the file, so an identical command must never be replayed blindly.
    if (AMBIGUOUS_SLACK_WRITE_CODES.has(slackCode)) return true;
    if (error?.slackError) return false;
    const status = error?.status;
    if (Number.isInteger(status)) {
      // A parsed Slack API rejection has a code and is safe to correct/retry.
      // A malformed/missing 2xx body has no such proof: the mutation may have
      // completed before an intermediary damaged its response.
      return status >= 500 || status === 408 || (status >= 200 && status < 300 && !error?.code);
    }
    return true;
  }

  async function runDefiniteWriteStage(execute) {
    try {
      return await execute();
    } catch (error) {
      if (error && (typeof error === "object" || typeof error === "function")) {
        definiteWriteFailures.add(error);
      }
      throw error;
    }
  }

  async function runCommand(operation, commandId, payload, execute) {
    if (!commandId) return execute();
    pruneCommands();
    // A command id belongs to one user gesture, not one endpoint. Include the
    // operation in the fingerprint so accidentally reusing a post id for a
    // reaction cannot apply two different mutations.
    const key = commandId;
    const fingerprint = JSON.stringify({ operation, payload });
    const existing = commands.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new SlackMessageServiceError("This command id was already used for a different request.", {
          code: "command_id_conflict",
          status: 409,
        });
      }
      if (existing.outcome === "unknown") {
        throw new SlackMessageServiceError(
          "The previous write may have reached Slack. Refresh the conversation before trying again.",
          { code: "command_outcome_unknown", status: 409 },
        );
      }
      return clone(await existing.promise);
    }

    const entry = { fingerprint, promise: null, settledAt: null, outcome: "pending" };
    const promise = Promise.resolve().then(execute);
    entry.promise = promise;
    commands.set(key, entry);
    try {
      const result = await promise;
      entry.settledAt = now();
      entry.outcome = "success";
      return clone(result);
    } catch (error) {
      entry.settledAt = now();
      if (isUnknownWriteOutcome(error)) {
        entry.outcome = "unknown";
      } else if (commands.get(key) === entry) {
        // A known Slack rejection is safe to correct and deliberately retry.
        commands.delete(key);
      }
      throw error;
    }
  }

  async function listConversations(input = {}, transportContext = null) {
    const cursor = optionalCursor(input.cursor, cfg.maxCursorLength);
    const limit = pageLimit(input.limit, cfg.defaultConversationLimit, cfg.maxConversationLimit);
    const key = pageKey("conversations", { cursor, limit });
    return cachedRead(
      conversationPages,
      key,
      cfg.conversationTtlMs,
      input.fresh === true,
      { kind: "conversations" },
      transportContext,
      async (readContext) => {
        const payload = await call(
          "users.conversations",
          {
            types: "public_channel,private_channel,mpim,im",
            exclude_archived: true,
            limit,
            cursor: cursor || undefined,
          },
          { transportContext },
        );
        const rawConversations = Array.isArray(payload.channels) ? payload.channels : [];
        const profiles = await resolveUserProfiles(rawConversations, readContext);
        const conversations = [];
        for (const raw of rawConversations) {
          const conversation = normalizeSlackConversation(withResolvedUserProfile(raw, profiles));
          if (!conversation) continue;
          conversations.push(conversation);
          rememberConversation(conversation, readContext);
        }
        return { conversations, nextCursor: responseCursor(payload) };
      },
    );
  }

  // Exact metadata is independent of users.conversations pagination and of the
  // timeline read. A slow or rejected info call must not hold back message text.
  async function getConversation(conversationId, input = {}, transportContext = null) {
    requireConversationId(conversationId);
    const conversation = await cachedRead(
      conversationIndex,
      conversationId,
      cfg.conversationTtlMs,
      input.fresh === true,
      { kind: "conversation", conversationId },
      transportContext,
      async (readContext) => {
        const payload = await call(
          "conversations.info",
          { channel: conversationId },
          { transportContext },
        );
        if (payload.channel?.id !== conversationId) {
          throw new SlackMessageServiceError("Slack returned invalid conversation information.", {
            code: "invalid_slack_response",
            status: 502,
            method: "conversations.info",
          });
        }
        const profiles = await resolveUserProfiles([payload.channel], readContext);
        const normalized = normalizeSlackConversation(withResolvedUserProfile(payload.channel, profiles));
        rememberConversation(normalized, readContext);
        return normalized;
      },
    );
    return conversationForResponse(conversationId, conversation);
  }

  async function getHistory(conversationId, input = {}, transportContext = null) {
    requireConversationId(conversationId);
    const cursor = optionalCursor(input.cursor, cfg.maxCursorLength);
    const limit = pageLimit(input.limit, cfg.defaultMessageLimit, cfg.maxMessageLimit);
    const key = pageKey("history", { conversationId, cursor, limit });
    return cachedRead(
      historyPages,
      key,
      cfg.historyTtlMs,
      input.fresh === true,
      { kind: "conversation", conversationId },
      transportContext,
      async (readContext) => {
        const payload = await call(
          "conversations.history",
          { channel: conversationId, limit, cursor: cursor || undefined },
          { transportContext },
        );
        const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
        const [profiles, groups] = await Promise.all([
          resolveUserProfiles(rawMessages, readContext),
          resolveUserGroups(rawMessages, readContext),
        ]);
        const messages = stableMessages(rawMessages, {
          conversationId,
          viewerId,
          ownAppId: ownAppId(),
          userProfiles: profiles,
          userGroupNames: groups,
          maxMessageTextChars: cfg.maxMessageTextChars,
        });
        rememberActivity(conversationId, messages, null, readContext);
        return {
          conversation: conversationForResponse(conversationId),
          messages,
          nextCursor: responseCursor(payload),
        };
      },
    );
  }

  function peekHistory(conversationId, input = {}) {
    requireConversationId(conversationId);
    const cursor = optionalCursor(input.cursor, cfg.maxCursorLength);
    const limit = pageLimit(input.limit, cfg.defaultMessageLimit, cfg.maxMessageLimit);
    const key = pageKey("history", { conversationId, cursor, limit });
    const cached = historyPages.getStale(key, timelineStaleGraceMs);
    return cached ? cloneReadResponse(cached) : null;
  }

  async function getThread(conversationId, threadTs, input = {}, transportContext = null) {
    requireConversationId(conversationId);
    requireThreadTs(threadTs);
    const cursor = optionalCursor(input.cursor, cfg.maxCursorLength);
    const limit = pageLimit(input.limit, cfg.defaultMessageLimit, cfg.maxMessageLimit);
    const rootKey = threadKey(conversationId, threadTs);
    const key = pageKey("thread", { conversationId, threadTs, cursor, limit });
    return cachedRead(
      threadPages,
      key,
      cfg.threadTtlMs,
      input.fresh === true,
      { kind: "conversation", conversationId },
      transportContext,
      async (readContext) => {
        const payload = await call(
          "conversations.replies",
          { channel: conversationId, ts: threadTs, limit, cursor: cursor || undefined },
          { transportContext },
        );
        const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
        const [profiles, groups] = await Promise.all([
          resolveUserProfiles(rawMessages, readContext),
          resolveUserGroups(rawMessages, readContext),
        ]);
        const messages = stableMessages(rawMessages, {
          conversationId,
          viewerId,
          ownAppId: ownAppId(),
          userProfiles: profiles,
          userGroupNames: groups,
          maxMessageTextChars: cfg.maxMessageTextChars,
        });
        // `fresh=1` must never resurrect a cached root when Slack's newly
        // fetched page omits it (for example, a later cursor page after a root
        // edit/delete). A non-fresh cursor page may still use the bounded root
        // cache to keep the thread envelope useful without another API call.
        let root =
          messages.find((message) => message.ts === threadTs) ||
          (input.fresh === true ? null : threadRoots.get(rootKey)) ||
          null;
        if (root) {
          // Preserve the canonical root timestamp even if Slack omitted thread_ts
          // on the root response.
          root = { ...root, threadTs: root.threadTs || threadTs, isThreadRoot: true };
          if (readContext.isCurrent()) threadRoots.set(rootKey, root, cfg.threadTtlMs);
        }
        // A subscribed thread's root carries the viewer's own thread cursor.
        // Seed markThreadRead's backstop from it, so a receipt for a reply
        // opened mid-thread (a search hit, a notification) can never move
        // Slack's cursor back over replies already read in another client.
        const upstreamLastRead = rawMessages.find((message) => message?.ts === threadTs)?.last_read;
        const recordedLastRead = threadReadCursors.get(rootKey);
        if (
          readContext.isCurrent() &&
          isSlackTimestamp(upstreamLastRead) &&
          (!isSlackTimestamp(recordedLastRead) ||
            compareSlackTimestamps(upstreamLastRead, recordedLastRead) > 0)
        ) {
          rememberThreadReadCursor(rootKey, upstreamLastRead);
        }
        const replies = messages.filter((message) => message.ts !== threadTs);
        rememberActivity(conversationId, root ? [root, ...replies] : replies, threadTs, readContext);
        return {
          conversation: conversationForResponse(conversationId),
          root,
          replies,
          // Uniform shape lets a simple route render history/thread through the
          // same message list; root is first when it is available.
          messages: root ? [root, ...replies] : replies,
          nextCursor: responseCursor(payload),
        };
      },
    );
  }

  function peekThread(conversationId, threadTs, input = {}) {
    requireConversationId(conversationId);
    requireThreadTs(threadTs);
    const cursor = optionalCursor(input.cursor, cfg.maxCursorLength);
    const limit = pageLimit(input.limit, cfg.defaultMessageLimit, cfg.maxMessageLimit);
    const key = pageKey("thread", { conversationId, threadTs, cursor, limit });
    const cached = threadPages.getStale(key, timelineStaleGraceMs);
    return cached ? cloneReadResponse(cached) : null;
  }

  function rememberReadCursor(conversationId, ts) {
    readCursors.delete(conversationId);
    readCursors.set(conversationId, ts);
    const maxEntries = clampPositiveInteger(
      cfg.maxConversationIndex,
      DEFAULTS.maxConversationIndex,
      DEFAULTS.maxConversationIndex,
    );
    while (readCursors.size > maxEntries) {
      readCursors.delete(readCursors.keys().next().value);
    }
  }

  function rememberThreadReadCursor(key, ts) {
    threadReadCursors.delete(key);
    threadReadCursors.set(key, ts);
    const maxEntries = clampPositiveInteger(
      cfg.maxConversationIndex,
      DEFAULTS.maxConversationIndex,
      DEFAULTS.maxConversationIndex,
    );
    while (threadReadCursors.size > maxEntries) {
      threadReadCursors.delete(threadReadCursors.keys().next().value);
    }
  }

  async function serializeConversationRead(conversationId, operation) {
    const previous = readMarkTails.get(conversationId) || Promise.resolve();
    let release;
    const turn = new Promise((resolve) => {
      release = resolve;
    });
    readMarkTails.set(conversationId, turn);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (readMarkTails.get(conversationId) === turn) readMarkTails.delete(conversationId);
    }
  }

  async function markConversationRead(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const ts = requireMessageTs(input.ts);
    const mutationIdentityEpoch = identityEpoch;

    return serializeConversationRead(conversationId, async () => {
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();

      // Keep cursor movement monotonic across Slack clients. Another client may
      // have read farther since this timeline page loaded; checking Slack's
      // current cursor prevents this older gesture from moving it backwards.
      // Local calls for one conversation are serialized around that check and
      // write so a slower, older receipt cannot finish after a newer one.
      const infoPayload = await call(
        "conversations.info",
        { channel: conversationId },
        { transportContext },
      );
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      const conversation = normalizeSlackConversation(infoPayload.channel);
      const currentLastRead = [
        conversation?.lastRead,
        conversationIndex.get(conversationId)?.lastRead,
        readCursors.get(conversationId),
      ].reduce((latest, candidate) => {
        if (!isSlackTimestamp(candidate)) return latest;
        return !latest || compareSlackTimestamps(candidate, latest) > 0 ? candidate : latest;
      }, null);
      if (currentLastRead && compareSlackTimestamps(currentLastRead, ts) >= 0) {
        rememberReadCursor(conversationId, currentLastRead);
        if (conversation) rememberConversation(conversation);
        return {
          ok: true,
          conversationId,
          ts: currentLastRead,
          changed: false,
        };
      }

      try {
        await call(
          "conversations.mark",
          { channel: conversationId, ts },
          { write: true, transportContext },
        );
      } catch (error) {
        // A public channel the viewer never joined (reachable from message
        // search) has no read cursor to move: a no-op, not a failure, like
        // markThreadRead's message_not_found. Nothing is recorded.
        if ((error?.slackError || error?.code) !== "not_in_channel") throw error;
        if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
        return { ok: true, conversationId, ts, changed: false, notMember: true };
      }
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      rememberReadCursor(conversationId, ts);

      // Timeline bodies did not change, so retain those caches. The conversation
      // listing carries last-read/unread metadata and must be refreshed.
      invalidateConversationListing();
      const current = conversation || conversationIndex.get(conversationId);
      if (current) {
        rememberConversation({
          ...current,
          lastRead: ts,
          unreadCount:
            !current.latestTs || compareSlackTimestamps(ts, current.latestTs) >= 0
              ? 0
              : current.unreadCount,
        });
      }
      return { ok: true, conversationId, ts, changed: true };
    });
  }

  // Slack tracks thread read-state on a per-thread cursor that is separate from
  // the channel-level cursor conversations.mark moves, so a thread receipt needs
  // its own write. subscriptions.thread.mark is the only method that expresses
  // it. It is undocumented, but reachable with the granular user token here:
  // verified against the live workspace, it clears the token-type/scope gate
  // (unlike the read-side subscriptions.thread.get, which is not_allowed_token_
  // type) and does NOT require the legacy `read` scope. It succeeds only for
  // threads the viewer is subscribed to — participated in, @-mentioned, or
  // following — which is exactly the set Slack ever surfaces to the viewer as
  // unread. A thread the viewer never subscribed to has no per-viewer cursor to
  // move and returns message_not_found; that is a benign no-op (the thread was
  // not unread in Slack to begin with), never a failure. `ts` is the timestamp
  // read through (the latest reply the viewer saw), matching Slack's own client.
  async function markThreadRead(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const threadTs = requireThreadTs(input.threadTs);
    const ts = requireMessageTs(input.ts);
    const mutationIdentityEpoch = identityEpoch;
    const cursorKey = threadKey(conversationId, threadTs);
    return serializeConversationRead(cursorKey, async () => {
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      // Keep the thread cursor monotonic without a Slack read-back (getThread
      // seeds it from a subscribed root's last_read). The service
      // is a single shared instance across every tab, so an older receipt (for
      // example a second tab showing fewer replies) that arrives after a newer
      // one must not move Slack's thread cursor backward and re-bold replies the
      // user already read. This mirrors markConversationRead's backward guard,
      // sourced from this local cursor instead of conversations.info.
      const recorded = threadReadCursors.get(cursorKey);
      if (isSlackTimestamp(recorded) && compareSlackTimestamps(recorded, ts) >= 0) {
        return { ok: true, conversationId, threadTs, ts: recorded, changed: false };
      }
      let noSubscription = false;
      try {
        await call(
          "subscriptions.thread.mark",
          { channel: conversationId, thread_ts: threadTs, ts, read: true },
          { write: true, transportContext },
        );
      } catch (error) {
        // message_not_found means the viewer never subscribed to this thread, so
        // there is no per-viewer cursor to move — a no-op, not a failure. Any
        // other error (scope/identity/transport) propagates to the server's map.
        if ((error?.slackError || error?.code) !== "message_not_found") throw error;
        noSubscription = true;
      }
      // The write may have reached the old Slack user if the identity rotated
      // mid-flight; signal a refresh rather than trust the result, as the
      // channel-mark path does after its write.
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      // Serialization on cursorKey guarantees ts is strictly newer than the
      // recorded value here, so record it as the new high-water for the backstop.
      rememberThreadReadCursor(cursorKey, ts);
      return {
        ok: true,
        conversationId,
        threadTs,
        ts,
        changed: !noSubscription,
        ...(noSubscription ? { noSubscription: true } : {}),
      };
    });
  }

  // Following a thread here also subscribes it in Slack (Slack's "Get notified
  // about new replies"), which gives the viewer a per-thread read cursor there:
  // a read on another device then moves it, and the notification reader can
  // clear the card here. Like subscriptions.thread.mark, add/remove are
  // undocumented, form-encoded, and reachable with the granular user token.
  // Verified against the live workspace (2026-10-30): add flips the root's
  // `subscribed` to true and remove back to false, each answering ok when there
  // is nothing to change; a bad thread answers message_not_found, a bad channel
  // channel_not_found. The root is read first, so a subscription Slack already
  // had (the viewer replied, was mentioned, or wrote the root) is reported as
  // `added: false`. `beforeAdd` runs just before the add is sent, so the caller
  // can record it first: a timeout may still have reached Slack.
  async function subscribeThread(input = {}, transportContext = null, { beforeAdd = null } = {}) {
    const conversationId = requireConversationId(input.conversationId);
    const threadTs = requireThreadTs(input.threadTs);
    const mutationIdentityEpoch = identityEpoch;
    return serializeConversationRead(`subscription\u0000${threadKey(conversationId, threadTs)}`, async () => {
      const root = await readSubscriptionRoot(conversationId, threadTs, mutationIdentityEpoch, transportContext);
      if (root?.subscribed === true) return { ok: true, conversationId, threadTs, added: false };
      beforeAdd?.();
      try {
        await call(
          "subscriptions.thread.add",
          { channel: conversationId, thread_ts: threadTs },
          { write: true, transportContext },
        );
      } catch (error) {
        // refused: Slack answered ok:false, nothing changed. unsent: a 429 from
        // Slack or the pacer, never applied. unconfirmed: anything else (a
        // timeout, a dropped connection, a 5xx) may have reached Slack.
        if (error && typeof error === "object") {
          const status = Number(error.status);
          error.subscriptionOutcome =
            (error instanceof SlackMessageServiceError && error.code === "slack_api_error") ||
            (status === 200 && typeof error.code === "string" && error.code)
              ? "refused"
              : status === 429
                ? "unsent"
                : "unconfirmed";
        }
        throw error;
      }
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      return { ok: true, conversationId, threadTs, added: true };
    });
  }

  // Undo a subscribeThread that answered `added: true`, unless the viewer has
  // since replied in the thread (or wrote its root): Slack subscribes repliers
  // on its own, so that subscription is theirs now and stays. A thread that is
  // gone (message_not_found) has nothing left to unsubscribe: a no-op.
  async function unsubscribeThread(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const threadTs = requireThreadTs(input.threadTs);
    const mutationIdentityEpoch = identityEpoch;
    return serializeConversationRead(`subscription\u0000${threadKey(conversationId, threadTs)}`, async () => {
      const root = await readSubscriptionRoot(conversationId, threadTs, mutationIdentityEpoch, transportContext);
      const replyUsers = Array.isArray(root?.reply_users) ? root.reply_users : [];
      if (viewerId && (root?.user === viewerId || replyUsers.includes(viewerId))) {
        return { ok: true, conversationId, threadTs, removed: false, participant: true };
      }
      try {
        await call(
          "subscriptions.thread.remove",
          { channel: conversationId, thread_ts: threadTs },
          { write: true, transportContext },
        );
      } catch (error) {
        if ((error?.slackError || error?.code) !== "message_not_found") throw error;
        return { ok: true, conversationId, threadTs, removed: false, gone: true };
      }
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      return { ok: true, conversationId, threadTs, removed: true };
    });
  }

  async function readSubscriptionRoot(conversationId, threadTs, mutationIdentityEpoch, transportContext) {
    if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
    const payload = await call(
      "conversations.replies",
      { channel: conversationId, ts: threadTs, limit: 1 },
      { transportContext },
    );
    if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
    return (Array.isArray(payload.messages) ? payload.messages : []).find(
      (message) => message?.ts === threadTs,
    );
  }

  // A write's echo carries no enrichment of its own. Name its author (the
  // viewer) and any mention from what the directory already knows — cache only:
  // a send must never wait on users.info.
  function knownProfilesForMessage(raw) {
    const profiles = new Map();
    for (const context of messageContexts([raw])) {
      for (const id of [nonEmptyString(context?.user), ...slackReferencedUserIds(context)]) {
        if (!isSlackUserId(id) || profiles.has(id)) continue;
        const profile = directory.knownProfile(id);
        if (profile) profiles.set(id, profile);
      }
    }
    return profiles;
  }

  function normalizePostedMessage(payload, { conversationId, text, threadTs }) {
    const raw = payload?.message && typeof payload.message === "object" ? { ...payload.message } : {};
    if (!raw.ts && isSlackTimestamp(payload?.ts)) raw.ts = payload.ts;
    if (typeof raw.text !== "string") raw.text = text;
    if (threadTs && !isSlackTimestamp(raw.thread_ts)) raw.thread_ts = threadTs;
    const profiles = knownProfilesForMessage(raw);
    const message = normalizeSlackMessage(withResolvedUserProfile(raw, profiles), {
      conversationId,
      viewerId,
      ownAppId: ownAppId(),
      userProfiles: profiles,
      maxMessageTextChars: cfg.maxMessageTextChars,
    });
    if (!message) {
      throw new SlackMessageServiceError("Slack returned an invalid posted message.", {
        code: "invalid_slack_response",
        status: 502,
        method: "chat.postMessage",
      });
    }
    return message;
  }

  async function postMessage(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const text = requireMessageText(input.text, cfg.maxMessageTextChars);
    const threadTs = input.threadTs == null ? null : requireThreadTs(input.threadTs);
    const replyBroadcast = optionalBoolean(input.replyBroadcast, "replyBroadcast");
    if (replyBroadcast && !threadTs) {
      throw new SlackMessageServiceError("replyBroadcast requires a thread timestamp.", {
        code: "invalid_reply_broadcast",
        status: 400,
      });
    }
    const commandId = optionalCommandId(input.commandId);
    const mutationIdentityEpoch = identityEpoch;
    const request = {
      channel: conversationId,
      text,
      thread_ts: threadTs || undefined,
      reply_broadcast: replyBroadcast || undefined,
    };
    try {
      return await runCommand(
        "post",
        commandId,
        { conversationId, text, threadTs, replyBroadcast },
        async () => {
          // runCommand deliberately schedules work on a microtask so matching
          // command IDs can coalesce. Do not let a token/viewer reset in that
          // small gap send a write with the old operation context.
          if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
          const payload = await call("chat.postMessage", request, { write: true, transportContext });
          if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
          const message = normalizePostedMessage(payload, { conversationId, text, threadTs });
          invalidateConversationViews(conversationId);
          rememberActivity(conversationId, [message], threadTs);
          updateConversationLatest(conversationId, message);
          return { ok: true, message };
        },
      );
    } catch (error) {
      // On an ambiguous outcome the caller is directed to refresh. Do not let
      // that refresh return the old 20-second timeline cache.
      if (isUnknownWriteOutcome(error)) invalidateConversationViews(conversationId);
      throw error;
    }
  }

  function normalizeUpdatedMessage(payload, { conversationId, ts, text }) {
    const raw = payload?.message && typeof payload.message === "object" ? { ...payload.message } : {};
    // chat.update's message object may omit ts; Slack returns it at the top level.
    if (!raw.ts) raw.ts = payload?.ts;
    if (typeof raw.text !== "string") raw.text = typeof payload?.text === "string" ? payload.text : text;
    const profiles = knownProfilesForMessage(raw);
    const message = normalizeSlackMessage(withResolvedUserProfile(raw, profiles), {
      conversationId,
      viewerId,
      ownAppId: ownAppId(),
      userProfiles: profiles,
      maxMessageTextChars: cfg.maxMessageTextChars,
    });
    if (!message || message.ts !== ts || (payload?.channel && payload.channel !== conversationId)) {
      throw new SlackMessageServiceError("Slack returned an invalid updated message.", {
        code: "invalid_slack_response",
        status: 502,
        method: "chat.update",
      });
    }
    // The response is partial: absent reactions/files/thread fields must never
    // overwrite existing message metadata. Return only the edited content and
    // let the caller refresh the authoritative timeline.
    const fields = ["id", "channelId", "ts", "text", "displayText", "displayLinks",
      "displayMentions", "displayStyles", "displaySegments", "textTruncated"];
    const patch = Object.fromEntries(fields.map((key) => [key, message[key]]));
    if (message.editedAt) patch.editedAt = message.editedAt;
    return patch;
  }

  async function updateMessage(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const ts = requireMessageTs(input.ts);
    const text = requireMessageText(input.text, cfg.maxMessageTextChars);
    const commandId = optionalCommandId(input.commandId);
    const mutationIdentityEpoch = identityEpoch;
    try {
      return await runCommand("update", commandId, { conversationId, ts, text }, async () => {
        if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
        // Slack enforces ownership/workspace edit policy. Supplying text without
        // blocks replaces the previous rich-text body; omitted attachments remain.
        const payload = await call("chat.update", { channel: conversationId, ts, text }, {
          write: true,
          transportContext,
        });
        if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
        const message = normalizeUpdatedMessage(payload, { conversationId, ts, text });
        invalidateConversationViews(conversationId);
        // Editing old content is not new conversation/thread activity.
        return { ok: true, conversationId, ts, message, refreshRequired: true };
      });
    } catch (error) {
      if (isUnknownWriteOutcome(error)) invalidateConversationViews(conversationId);
      throw error;
    }
  }

  // Slack's external upload completes before the file-share message exists.
  // Poll files.info until `shares` names this channel/thread. A missing or
  // broken files.info adapter must not delay a confirmed complete — fail open
  // and let the caller refresh. Never treat a visibility miss as upload failure.
  async function waitForCompletedFileShare(
    fileId,
    conversationId,
    threadTs,
    transportContext,
    mutationIdentityEpoch,
  ) {
    if (!fileSharePollDelaysMs.length) return false;
    for (let attempt = 0; ; attempt += 1) {
      if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
      try {
        const payload = await call(
          "files.info",
          { file: fileId },
          { transportContext },
        );
        const rawFile = payload?.file;
        if (slackFileIsSharedToDestination(rawFile, conversationId, threadTs)) {
          return true;
        }
        // Unusable payload (stub adapters, file_not_found mapped to ok:true
        // without a file). Do not burn the backoff budget.
        if (!isSlackFileId(rawFile?.id)) return false;
      } catch {
        return false;
      }
      if (attempt >= fileSharePollDelaysMs.length) return false;
      await sleep(fileSharePollDelaysMs[attempt]);
    }
  }

  async function uploadFile(input = {}, transportContext = null) {
    const conversationId = requireFileShareDestinationId(input.conversationId);
    const filename = requireUploadFilename(input.filename);
    const bytes = requireUploadBytes(input.bytes);
    const text = optionalUploadComment(input.text, cfg.maxMessageTextChars);
    const threadTs = input.threadTs == null ? null : requireThreadTs(input.threadTs);
    const commandId = optionalCommandId(input.commandId);
    if (!commandId) {
      throw new SlackMessageServiceError("Provide a command id for this Slack action.", {
        code: "invalid_command_id",
        status: 400,
      });
    }
    const contentSha256 = createHash("sha256").update(bytes).digest("base64url");
    const mutationIdentityEpoch = identityEpoch;

    try {
      return await runCommand(
        "file-upload",
        commandId,
        {
          conversationId,
          filename,
          byteLength: bytes.length,
          contentSha256,
          text,
          threadTs,
        },
        async () => {
          const fileId = await runDefiniteWriteStage(async () => {
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
            const ticket = await call(
              "files.getUploadURLExternal",
              { filename, length: bytes.length },
              { write: true, transportContext },
            );
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();

            const allocatedFileId = normalizeSlackFileId(ticket.file_id);
            const uploadUrl = safeHttpUrl(ticket.upload_url);
            if (!allocatedFileId || !uploadUrl) {
              throw new SlackMessageServiceError("Slack returned an invalid file upload ticket.", {
                code: "invalid_slack_response",
                status: 502,
                method: "files.getUploadURLExternal",
              });
            }

            await uploadApi(uploadUrl, bytes, transportContext);
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
            return allocatedFileId;
          });

          const completed = await call(
            "files.completeUploadExternal",
            {
              files: [{ id: fileId, title: filename }],
              channel_id: conversationId,
              initial_comment: text || undefined,
              thread_ts: threadTs || undefined,
            },
            { write: true, transportContext },
          );
          if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();

          const normalized = normalizeSlackMessageFiles(completed.files);
          const completedFile = normalized.files.find((candidate) => candidate.id === fileId) || null;
          if (!completedFile) {
            throw new SlackMessageServiceError("Slack returned invalid completed file information.", {
              code: "invalid_slack_response",
              status: 502,
              method: "files.completeUploadExternal",
            });
          }
          // Slack's documented success example contains only `id` and `title`.
          // Preserve its normalized metadata while supplying the already-
          // validated request filename so the local response stays useful and
          // stable across Slack's minimal and expanded response variants.
          const file = {
            ...completedFile,
            name: completedFile.name || filename,
            title: completedFile.title || filename,
          };
          invalidateConversationViews(conversationId);
          await waitForCompletedFileShare(
            fileId,
            conversationId,
            threadTs,
            transportContext,
            mutationIdentityEpoch,
          );
          if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
          return { ok: true, files: [file] };
        },
      );
    } catch (error) {
      if (isUnknownWriteOutcome(error)) invalidateConversationViews(conversationId);
      throw error;
    }
  }

  function slackErrorCode(error) {
    return error?.slackError || error?.code || null;
  }

  async function changeReaction(input = {}, transportContext = null) {
    const conversationId = requireConversationId(input.conversationId);
    const ts = requireThreadTs(input.ts);
    const name = requireReactionName(input.name);
    const action = requireReactionAction(input.action);
    const commandId = optionalCommandId(input.commandId);
    const mutationIdentityEpoch = identityEpoch;
    try {
      return await runCommand(
        "reaction",
        commandId,
        { conversationId, ts, name, action },
        async () => {
          let changed = true;
          try {
            // See postMessage: reject before transport if an identity reset
            // occurred between command registration and this microtask.
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
            await call(
              action === "add" ? "reactions.add" : "reactions.remove",
              { channel: conversationId, timestamp: ts, name },
              { write: true, transportContext },
            );
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
          } catch (error) {
            const code = slackErrorCode(error);
            const alreadyDesired =
              (action === "add" && code === "already_reacted") ||
              (action === "remove" && ["no_reaction", "not_reacted"].includes(code));
            if (!alreadyDesired) throw error;
            if (mutationIdentityEpoch !== identityEpoch) throw identityChangedError();
            // Slack has already converged to the requested state. Treat this
            // as idempotent success, but still re-read before showing totals.
            changed = false;
          }

          invalidateConversationViews(conversationId);
          return {
            ok: true,
            conversationId,
            ts,
            action,
            changed,
            reaction: {
              name,
              // Slack's reactions methods do not return aggregate counts.
              // `null` tells the UI to refresh if it needs an exact total.
              count: null,
              mine: action === "add",
            },
            message: null,
          };
        },
      );
    } catch (error) {
      if (isUnknownWriteOutcome(error)) invalidateConversationViews(conversationId);
      throw error;
    }
  }

  function getCachedActivityTs(ref) {
    if (!ref) return null;
    let key = null;
    if (typeof ref === "string" && isSlackConversationId(ref)) {
      key = `conversation:${ref}`;
    } else if (typeof ref === "object") {
      const conversationId = ref.conversationId || ref.channelId;
      const threadTs = ref.threadTs;
      if (isSlackConversationId(conversationId) && isSlackTimestamp(threadTs)) {
        key = `thread:${threadKey(conversationId, threadTs)}`;
      } else if (isSlackConversationId(conversationId)) {
        key = `conversation:${conversationId}`;
      }
    }
    const latest = key ? activity.get(key) : null;
    return slackTimestampToMs(latest);
  }

  function setViewerId(nextViewerId) {
    const next = nonEmptyString(nextViewerId);
    if (next === viewerId) return;
    // The first viewer since construction is not an identity CHANGE: the shared
    // directory's names were learned under this same token (and server.js has
    // already wiped them if the confirmed owner differs). Keep them as stale.
    const firstViewer = !viewerSeen && next !== null;
    if (next) viewerSeen = true;
    viewerId = next;
    // `mine`, DM identity, and thread roots are all user-scoped. Never serve
    // any cached Slack entity created under a different user token.
    clear({ preserveDirectoryNames: firstViewer });
  }

  function clear({
    preserveIdentity = false,
    preserveCommands = false,
    preserveReadMarks = false,
    preserveDirectoryNames = false,
  } = {}) {
    // Pending reads may have started under a different user/token. Do not
    // coalesce a new identity's request onto their promise; the epoch guards
    // above also prevent an old completion from repopulating these caches.
    for (const flight of inFlight.values()) flight.invalidated = true;
    inFlight.clear();
    currentInFlight.clear();
    directoryCache.clear();
    conversationPages.clear();
    historyPages.clear();
    threadPages.clear();
    conversationIndex.clear();
    threadRoots.clear();
    activity.clear();
    if (!preserveReadMarks) {
      readCursors.clear();
      threadReadCursors.clear();
      readMarkTails.clear();
    }
    // The shared profile/usergroup directory (bumps its generation so a late
    // in-flight resolve cannot repopulate the next identity's cache). A
    // same-identity reset only invalidates: names stay displayable (stale) and
    // in-flight lookups are still aborted and fenced.
    if (preserveDirectoryNames) directory.invalidate();
    else directory.clear();
    fileInfoCache.clear();
    if (!preserveCommands) commands.clear();
    resetEpoch += 1;
    if (!preserveIdentity) identityEpoch += 1;
  }

  function refreshConnection() {
    // Re-validating the same credential can change its granted scopes without
    // changing the Slack identity. Invalidate read-derived state while keeping
    // in-flight writes and their command dedupe records intact — and the
    // identity's known names (stale, refreshed by the next read).
    clear({
      preserveIdentity: true,
      preserveCommands: true,
      preserveReadMarks: true,
      preserveDirectoryNames: true,
    });
  }

  function stats() {
    return {
      conversationPages: conversationPages.size,
      directory: directoryCache.size,
      historyPages: historyPages.size,
      threadPages: threadPages.size,
      conversations: conversationIndex.size,
      threadRoots: threadRoots.size,
      activity: activity.size,
      readCursors: readCursors.size,
      threadReadCursors: threadReadCursors.size,
      ...(() => {
        const d = directory.stats();
        return {
          userProfiles: d.profiles,
          userProfileFailures: d.profileFailures,
          userProfileInFlight: d.profileInFlight,
          userGroups: d.groups,
          userGroupInFlight: d.groupInFlight,
        };
      })(),
      fileInfo: fileInfoCache.size,
      inFlight: inFlight.size,
      commands: commands.size,
    };
  }

  return {
    getDirectory,
    getFileInfo,
    listConversations,
    getConversation,
    getHistory,
    getThread,
    peekHistory,
    peekThread,
    markConversationRead,
    markThreadRead,
    subscribeThread,
    unsubscribeThread,
    postMessage,
    updateMessage,
    uploadFile,
    changeReaction,
    getCachedActivityTs,
    setViewerId,
    clear,
    refreshConnection,
    stats,
  };
}
