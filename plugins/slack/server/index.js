// plugins/slack/server/index.js — the slack plugin's server half (phase 3
// increment 3.20a): server.js's inline Slack block, moved in whole and in its
// order, inside register(ctx). The routes (every /api/slack path and the
// notifications SSE) go on ctx.router, behind the telemetry middleware; the
// core handles it read come from the core.slack service (server.js
// slackCoreDeps) and ctx; the connector, the WAKE activity source, the boot
// steps (beforeNotificationsStart: socket and recovery; afterTasksStart: the
// Wake manager) and the stops register here. server.js reaches back through
// the slack.core service (the 2.9b runtime toggle, Disconnect's purge, the
// NOTIF_TEST seed). The reader takes the service objects below (slackServices,
// phase 4 increment 4.22a), not a bag of 89 names.
// Sub-features (3.20b; the manifest, the route table in docs/agents/slack.md):
// each route goes through its feature's router (routes.*: the host's 503
// plugin_feature_disabled stub while off), and messages', notifications' and
// realtime's workers take their timers from ctx.timers.feature, so a feature
// that is off starts nothing.
// The upstream guard (phase 2 2.11): server.js suppresses refused keys at boot;
// here the Connect, the socket supervisor and the MCP research check it live.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebSocket } from "ws";
import {
  chmodPrivate,
  createDebouncedSaver,
  createLogger,
  fetchResilient,
  jsonOnly,
  mapLimit,
  readResilientJson,
  slackActivityTs,
  writeAtomicJson,
} from "../../../plugin-sdk.js";
import { attachSlackHeartbeat } from "./slack-socket-heartbeat.js";
import { createSlackApiClient } from "./slack-api.js";
import { createSlackRatePacer } from "./slack-rate-pacer.js";
import { createSlackMethodCooldowns, createSlackTransport } from "./slack-transport.js";
import {
  isSlackAppId,
  isSlackIdShape,
  slackAppIdFromAppToken,
  slackProfileLabel,
  slackUserToken as slackUserTokenFrom,
} from "./slack-common.js";
import { createSlackNotifState } from "./slack-notif-state.js";
import { createSlackDirectory } from "./slack-directory.js";
import { createSlackUserNameStore } from "./slack-user-names.js";
import { registerSlackSearchRoutes } from "./slack-search-routes.js";
import { createSlackSearchResearch } from "./slack-search-research.js";
import { createCodexSlackAnswer } from "./codex-slack-answer.js";
import { createSlackSocketSupervisor, openSlackSocketUrl } from "./slack-socket-supervisor.js";
import { buildSlackDesktopUrl, openSlackDesktopUrl, slackDesktopOpenLog } from "./slack-desktop-link.js";
import { createSlackEventDeliveryMonitor } from "./slack-event-delivery.js";
import {
  createSlackRelayInbox,
  describeSlackRelayUrl,
  openSlackRelayTarget,
  slackRelayConfig,
  SLACK_RELAY_PING_FRAME,
  SLACK_RELAY_PONG_TYPE,
  SLACK_RELAY_REPLACED_CLOSE_CODE,
  SLACK_RELAY_REPLACED_RECONNECT_FLOOR_MS,
} from "./slack-events-relay.js";
import {
  compactUserProfile,
  compareSlackTimestamps,
  createSlackMessageService,
  isSlackTimestamp,
  SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES,
} from "./slack-message-service.js";
import {
  isSlackFileId,
  SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES,
} from "./slack-message-files.js";
import {
  slackDisplayText,
  slackReferencesBroadcast,
  slackReferencedUserGroupIds,
  slackReferencedUserIds,
} from "./slack-display.js";
import {
  SLACK_NOTIFY_DEFAULT_LEVEL,
  SLACK_NOTIFY_LEVELS,
  isSlackNotifyLevel,
  slackNotificationPassesLevel,
  slackNotifyLevelFromLegacyMode,
  slackThreadCardPassesSubscription,
  slackThreadSubscriptionKey,
} from "./slack-notify-levels.js";
import {
  SLACK_NOISE_SUBTYPES,
  SLACK_REALTIME_IGNORED_SUBTYPES,
  createSlackNotificationReader,
  latestSlackMessageTs,
  slackAppUrl,
  slackConversationUrl,
  slackMessageIsConversationVisible,
  slackMessageIsNotificationActivity,
  slackReadFailure,
  slackThreadUrl,
} from "./slack-notifications.js";
import {
  createSlackWakeManager,
  parseSlackMessageWatchSourceRef,
} from "./slack-wake-manager.js";
import { mapSlack, registerSlackConnector, slackNotificationRef } from "./connector.js";
import { createSlackThreadRegistry } from "./thread-registry.js";

export function register(ctx) {
// ctx.timers stands in for the globals (cleared when the plugin stops).
const { setTimeout, clearTimeout, setInterval, clearInterval } = ctx.timers;
const app = ctx.router;
// The sub-features this boot (3.20b): a route belongs to one feature, or to
// any of two; the always-served ones (status, Connect, the SSE stream, the
// telemetry seams) stay on `app`.
const on = (name) => ctx.features[name] === "on";
const routes = Object.freeze({
  messages: app.feature("messages"),
  notifications: app.feature("notifications"),
  askSlack: app.feature("askSlack"),
  // The directory, the conversation list and the Ask Slack page's search and
  // history (no Codex): either feature reads them.
  messagesOrAsk: app.feature(["messages", "askSlack"]),
  // The channel levels and thread follows: Messages reads and sets them too.
  levels: app.feature(["messages", "notifications"]),
});
// The workers' timers, counted per feature (GET /api/plugins features.*.timers).
const featureTimers = Object.freeze({
  messages: ctx.timers.feature("messages"),
  notifications: ctx.timers.feature("notifications"),
  realtime: ctx.timers.feature("realtime"),
});
const SECRETS = ctx.secrets;
const STATE_DIR = ctx.services.get("core.stateDir");
// The loader's typed value of a schema row (ctx.config.value is readRow).
const readRow = (key) => ctx.config.value(key);
// server.js's handles (slackCoreDeps), read once here: every one is built by now.
const coreDeps = ctx.services.get("core.slack");
if (typeof coreDeps !== "function" || typeof STATE_DIR !== "string") {
  throw new Error("core.slack and core.stateDir are not provided");
}
const {
  credentialEnv, notificationStore, taskStore, trustWall, stateProblems,
  upstreamAllowed, refuseUpstream,
  integrationEnabled, integrationDisabledMessage, refuseDisabledIntegration, integrationForcedOff,
  settingOverriddenBody, undoConnectEnable, enableIntegrationsForConnect, refuseOverriddenConnect, storeConnectValues,
  CODEX_DEFAULTS, NOTIF_TEST, STATE_BACKUP_DIR,
} = coreDeps();
// The source's DND state, through the notifications facade (a frozen copy).
const notifDndConfig = { sourceDndState: (id) => ctx.notifications.dndState(id) };
ctx.notifications.registerSource({ id: "slack", dndBell: true });

const slackLog = createLogger("slack");
const slackSocketLog = createLogger("slack-socket");

// The Slack service objects (phase 4 increment 4.22a): the primitives below,
// grouped by what they own, are what the notification reader takes. Declared
// here with the plugin's in-flight state as their fields, filled from the
// primitives and sealed where the reader is built (near the end of register):
//   transport  - Web API calls (the paced envelope), the per-method 429
//                cooldown map (not the pacer's), the realtime socket;
//   identity   - the token, team and viewer ids a result belongs to; relayAppId
//                (the app the relay named) and mediaSalt (the message media
//                cache partition's salt);
//   names      - the user and conversation name caches; search (the search
//                service, null while messages and askSlack are off);
//   notifState - slackNotif (watermarks, cursors, tracked threads) and its save;
//   cards      - whether a card survives the levels, follows and dismissals;
//   readState  - the conversation reads, their candidates and read metadata.
const slackServices = {
  transport: {},
  identity: { relayAppId: null, mediaSalt: null },
  names: { search: null },
  notifState: {},
  cards: {},
  readState: {},
};
// Gated (2.9b, integrationEnabled): while Slack or Linear is turned off its
// token reads as none, so every reader and poller behind it sees "not
// configured" and calls nothing upstream. slackStoredUserToken is the token
// whatever the setting (Connect's identity comparison, the boot fingerprint).
const slackStoredUserToken = () => slackUserTokenFrom(credentialEnv);
const slackUserToken = () => (integrationEnabled("slack") ? slackStoredUserToken() : "");

// --- Slack realtime transport: Socket Mode or the events relay ---------------
// SLACK_RELAY_URL + SLACK_RELAY_TOKEN (both, through the SecretStore: an
// env-file line, else secrets.json; stored by scripts/slack-relay.sh activate)
// make the always-on events relay (slack-events-relay.js,
// cloudflare/slack-relay/) the realtime transport in place of Socket Mode;
// unset, Socket Mode runs exactly as before. Read live
// through credentialEnv like SLACK_APP_TOKEN (server.js's upstream guard and
// onUnsafeUrl suppress them). The token and the URL's query are never logged.
// The app id the relay reported (its hello, or an event body's api_app_id),
// slackServices.identity.relayAppId: names the app when no SLACK_APP_TOKEN is
// set (the settings link on the "stopped sending live events" card, the
// viewer's own sends).

function currentSlackRelayConfig() {
  return slackRelayConfig(credentialEnv);
}

// "off" while the realtime feature is (3.20b).
function slackRealtimeTransport() {
  if (!on("realtime")) return "off";
  return currentSlackRelayConfig().enabled ? "relay" : "socket";
}

// The credential the supervisor connects with ("" = no realtime transport, as
// while Slack is turned off (2.9b) or the realtime feature is off (3.20b)).
function slackRealtimeCredential() {
  if (!on("realtime") || !integrationEnabled("slack")) return "";
  const relay = currentSlackRelayConfig();
  return relay.enabled ? relay.token : credentialEnv.SLACK_APP_TOKEN || "";
}

function slackRealtimeConfigured() {
  return Boolean(slackRealtimeCredential());
}

function slackRealtimeLabel() {
  return slackRealtimeTransport() === "relay" ? "Slack events relay" : "Slack Socket Mode";
}

function slackConfiguredAppId() {
  return (
    slackAppIdFromAppToken(credentialEnv.SLACK_APP_TOKEN) ||
    (slackRealtimeTransport() === "relay" ? slackServices.identity.relayAppId : null)
  );
}

{
  const relay = currentSlackRelayConfig();
  if (!on("realtime")) {
    slackLog.info("Slack realtime: off (the realtime feature); the notification reader polls.");
  } else if (relay.enabled) {
    slackLog.info(`Slack realtime: events relay at ${describeSlackRelayUrl(relay.url)} (Socket Mode unused).`);
  } else if (relay.problem) {
    slackLog.warn(`Slack events relay ignored (${relay.problem}); realtime stays on Socket Mode.`);
  }
}

let slackWakeManager = null;

// The NOTIF_TEST source-cache seam's Slack branch (server.js POST
// /api/notifications/_test/source-cache asks it through the slack.core service).
function seedNotificationCache(data) {
        // Go through the production publication helper: its immediate connector
        // bump is the behavior this seam's Slack integration probes must pin.
        cacheSlackNotificationResult(
          slackTagNotificationResult(data, slackNotificationIdentitySnapshot()),
        );
}

const CONNECT_SLACK_TOKEN_RE = /^[\x21-\x7e]{1,1024}$/;

// Slack's workers: the realtime socket (Socket Mode or the relay), the
// recovery loop and the Wake manager. Stopped by Disconnect (2.7 step 3) and
// by turning Slack off; started by Connect and by turning Slack on. Before the
// first start, or after a stop, slackWorkersStopped is true.
let slackWorkersStopped = false;

function stopSlackWorkers(reason) {
  slackSocketSupervisor.stop();
  slackRelayInbox.noteDown();
  slackReader.stop();
  slackWorkersStopped = true;
  // Its "stopped sending live events" evidence and card are about a socket
  // that no longer runs.
  slackEventDelivery.reset(reason);
}

// Idempotent: each start is a no-op when already running (or, for the
// socket, with no realtime credential).
function startSlackWorkers() {
  if (ctx.isShuttingDown() || !integrationEnabled("slack")) return;
  slackWorkersStopped = false;
  // Each feature's own (3.20b); no Wake manager exists while messages is off.
  if (on("realtime")) void slackSocketSupervisor.connect();
  if (on("notifications")) slackReader.startRecovery();
  void startSlackWakeManager();
  broadcastSlackChange();
}

// Turning Slack on or off at runtime (2.9b): server.js's INTEGRATION_RUNTIME.slack
// runs these through the slack.core service.
const runtime = Object.freeze({
    start: () => {
      if (on("notifications")) notificationStore?.setBacklogFloor?.("slack", Date.now());
      startSlackWorkers();
    },
    stop: () => {
      stopSlackWorkers("disabled");
      void slackWakeManager?.shutdown().catch(() => {});
      slackMessageStatusCache = { token: "", at: 0, data: null };
      if (on("notifications")) notificationStore?.bump("slack");
      broadcastSlackChange();
    },
});

// --- Slack notifications widget -----------------------------------------------
// The Slack analogue of the Linear widget above: reads the signed-in user's
// unread conversations (channels, group DMs, and direct messages) and surfaces
// them in a top-bar notification center. Closing/clearing is a LOCAL dismissal —
// we never mark anything read in Slack itself; dismissed conversation ids are
// filtered out and persisted to disk so they stay hidden across restarts. New
// unreads (or fresh activity that bumps a conversation's latest ts) resurface.
// The one visible difference from Linear: the badge reads "<total> @ <direct>",
// where <direct> is the number of those unreads that are DMs or @-mentions.
//
// Mechanism: Slack's old one-shot digest (users.counts) is a legacy method that
// modern user tokens can't call (`not_allowed_token_type`), so we reconstruct
// unread state from modern, scope-able methods instead:
//   users.conversations    -> the conversations the user belongs to
//   conversations.info     -> per-conversation `last_read`; for DMs/group-DMs also
//                             `unread_count_display` + `latest` (channels expose
//                             only `last_read`, so they always need a history read)
//   conversations.history  -> the unread slice, to count messages/@-mentions and
//                             preview (also confirms whether a channel is unread)
// Channel notification levels: Slack decides whether a channel alerts you via
// your per-channel prefs, but those are only readable via users.prefs.get,
// which needs the legacy `read` scope granular apps can't request. So the
// level lives here instead — one of four, mirroring Slack's own channel
// notification prefs, persisted in the state file alongside dismissals:
//   all                 every unread message (the default; stored as ABSENCE)
//   mentions-broadcasts @-mentions of you plus @channel/@here/@everyone
//   mentions            @-mentions of you only
//   muted               nothing
// DMs and group DMs always notify on every message, as in Slack, so they carry
// no level. A demoted channel is also HIDDEN from the Messages navigation list
// by the frontend; the level itself is the only server-side state.
// This requires the *:read scopes (channels/groups/im/mpim) on top of *:history;
// see docs/slack-app-manifest.yaml. Per-conversation calls are bounded by the
// caps below and run with limited concurrency so a busy account can't fan out.
const SLACK_NOTIF_CACHE_TTL_MS = readRow("slack.notif.cacheTtlMs");
const SLACK_NOTIF_RETRY_TTL_MS = 20_000;
// Correctness cannot depend on a browser tab happening to poll. The server owns
// a steady, rotating observation floor plus a less frequent authoritative full
// reconstruction. Failed event reads get their own exact-target retry below.
const SLACK_NOTIF_SERVER_REFRESH_MS = readRow("slack.notif.serverRefreshMs");
const SLACK_NOTIF_FULL_REFRESH_MS = readRow("slack.notif.fullRefreshMs");
const SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS = readRow("slack.notif.socketDownRefreshMs");
// Healthy Socket Mode already points at the exact changed target. Between full
// sweeps, rotate a small REST window to catch events Socket Mode never delivered
// and to advance stale-card proofs without spending ~100 calls every minute.
const SLACK_NOTIF_ROUTINE_SCAN_CAP = 12;
const SLACK_NOTIF_ROUTINE_ENRICH_CAP = 6;
const SLACK_NOTIF_ROUTINE_THREAD_CAP = 4;
// During a prolonged Socket outage, rotate an even smaller discovery window at
// the emergency floor. These caps fit beneath the per-method budgets instead of
// keeping all ~100 calls continuously saturated until reconnect.
const SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP = 6;
const SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP = 4;
const SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP = 4;
const SLACK_NOTIF_RECOVERY_TICK_MS = readRow("slack.notif.recoveryTickMs");
const SLACK_NOTIF_RETRY_BASE_MS = readRow("slack.notif.retryBaseMs");
// One operation deadline spans auth, list, every fan-out wave, enrichment, and
// proof cleanup. Per-call timeouts alone multiply by the number of concurrency
// waves (an 80-item sweep could otherwise occupy the singleton for ~2 minutes).
// The 8s default stays below the widget's 10s request contract, leaving enough
// margin to publish the fail-open last-good response before the browser aborts.
const SLACK_NOTIF_READ_TIMEOUT_MS = readRow("slack.notif.readTimeoutMs");
const SLACK_NOTIF_RECOVERY_ENABLED = readRow("slack.notif.recoveryEnabled");
const SLACK_NOTIF_DISMISS_CAP = 2000;
// Higher than the maximum source union (5 list pages × 200 conversations plus
// the 100 tracked-thread registry), so restart persistence never truncates a
// card merely because it sat outside one bounded observation window.
const SLACK_NOTIF_LAST_GOOD_CAP = 2000;
// Bound the level map like the dismissal map: the endpoint takes any channel id
// and a left channel is never cleaned up otherwise.
const SLACK_NOTIF_CHANNEL_CAP = 2000;
// Cap how many unread conversations we enrich (name + mention count) per poll,
// so an account with a huge backlog can't fan out into hundreds of API calls.
const SLACK_NOTIF_ENRICH_CAP = 25;
// A full enrichment pass already spends 25 conversations.history calls. Keep
// the direct-message root recovery within the history pacer's 30-call burst so
// one pass remains network-bound instead of queueing past its operation
// deadline. The rotating selector below eventually covers every candidate.
const SLACK_DIRECT_ROOT_RECOVERY_CAP = 5;
// Cap how many of the user's conversations we probe for unread state per poll
// (conversations.info, one call each). DMs/group-DMs are probed first.
const SLACK_NOTIF_SCAN_CAP = 80;
// How many of those per-conversation calls run at once.
const SLACK_NOTIF_CONCURRENCY = 8;
// Proof-based cleanup is also bounded/rotated. It is allowed to leave a stale
// card briefly; it is never allowed to turn one recovery sweep into unbounded
// API fan-out and trigger Slack's rate limiter.
const SLACK_NOTIF_REVALIDATE_CAP = 8;
// How many pages of users.conversations (200/page) to page through.
const SLACK_NOTIF_LIST_PAGES = 5;
const SLACK_NOTIF_STATE_PATH = path.join(STATE_DIR, "slack-notifications.json");
// The shared directory's durable name tier (slack-user-names.js): one Slack
// identity's id -> name map, 0o600. Constructed here (no I/O) so the directory's
// onProfile hook can reach it; load() runs with the other Slack durable state.
const SLACK_USER_NAMES_PATH = path.join(STATE_DIR, "slack-user-names.json");
const slackUserNameStore = createSlackUserNameStore({
  path: SLACK_USER_NAMES_PATH,
  writeAtomicJson,
  createDebouncedSaver,
  chmodPrivate,
  // Loads through state-files.js (row slack-user-names, readOnly).
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: stateProblems.onProblem,
});
// The Slack notification reader's mutable state, gathered into ONE object
// so the reader factory (createSlackNotificationReader) builds over a
// single injected `state`. Every field is FILLED at its former `let`/`const`'s
// original site (those declarations became `slackNotif.…` assignments just below),
// so initialization order and values are byte-for-byte unchanged — a pure
// mechanical rename. `resetSlackNotif(scope, opts)` consolidates the four reset
// scopes (timing / owner / test-pause / identity). The `durable.*` group mirrors
// `buildSlackNotifSnapshot` — the persisted state slack-notif-state.js load/saves.
const slackNotif = {
  cache: null,
  quarantinedIds: null,
  identityEpoch: 0,
  threadRevalidationScans: null,
  offsets: {},
  refresh: {},
  recovery: {},
  activity: {},
  timing: {},
  durable: {},
  // Volatile, identity-scoped: the set of conversation ids the CURRENT viewer is a
  // member of, learned from every complete `users.conversations` broad read. The
  // Socket fast lane consults it to suppress cards for channels the viewer never
  // joined (an app/user token still RECEIVES their message events) — see
  // slackSocketChannelSuppressed. `identityKey` guards a stale set from a prior
  // owner; an unestablished/mismatched set fails open (never suppresses).
  members: { identityKey: null, ids: new Set() },
  // "<channel>:<threadTs>" -> { lastActivityTs, attempts }: channel thread roots
  // the unread history slices showed with a reply the registry had not seen,
  // waiting for a probe that reads them (discoverSlackChannelThreadsFromSlices).
  // Volatile and identity-scoped, always a subset of `durable.threads`; a
  // restart drops it and the registry rotation reaches those roots instead.
  pendingChannelThreads: new Map(),
  // "<dm>:<threadTs>" -> the latest reply Slack's thread cursor shows read on
  // another device (rememberSlackDirectThreadReads). Volatile, identity-scoped.
  directThreadReads: new Map(),
};
// The thread registry (./thread-registry.js; declared in this block until 3.20a).
const {
  SLACK_THREAD_PROBE_CAP,
  SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
  normalizeSlackThreadActivityTs,
  slackTrackedThreadPriority,
  compareSlackTrackedThreads,
  registerSlackThread,
  pruneSlackThreads,
  slackMessagesThreadIndexOffsets,
  readRecentSlackMessageThreads,
} = createSlackThreadRegistry({ slackNotif, isSlackThreadFollowed, scheduleSlackNotifStateSave });
slackNotif.cache = { at: 0, ttl: SLACK_NOTIF_CACHE_TTL_MS, data: null };
slackNotif.quarantinedIds = new Set();
slackNotif.identityEpoch = 0;
const SLACK_NOTIFICATION_RESULT_IDENTITY = Symbol("slackNotificationResultIdentity");
const SLACK_NOTIFICATION_READ_META = Symbol("slackNotificationReadMeta");
slackNotif.offsets.scan = 0;
slackNotif.offsets.enrich = 0;
slackNotif.offsets.mutedEnrich = 0;
slackNotif.offsets.directRootRecovery = 0;
slackNotif.offsets.revalidation = 0;
// A read mention can be followed by more than one oldest-first replies page of
// ordinary chatter. Remember the continuation between bounded cache probes so
// revalidation eventually proves the stale mention gone instead of rereading
// page one forever. Identity changes clear the map below.
slackNotif.threadRevalidationScans = new Map();

async function withSlackNotificationReadDeadline(
  work,
  timeoutMs = SLACK_NOTIF_READ_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const boundedTimeoutMs = Math.max(100, Number(timeoutMs) || SLACK_NOTIF_READ_TIMEOUT_MS);
  const timer = featureTimers.notifications.setTimeout(() => {
    const error = new Error("Slack notification read exceeded its overall deadline.");
    error.name = "TimeoutError";
    error.code = "slack_notification_deadline";
    controller.abort(error);
  }, boundedTimeoutMs);
  timer.unref?.();
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function slackNotificationCredentialFingerprint(token) {
  return token
    ? createHash("sha256").update(String(token)).digest("hex")
    : null;
}

function slackNotificationIdentitySnapshot() {
  return { epoch: slackNotif.identityEpoch, token: slackUserToken() };
}

function slackNotificationIdentityIsCurrent(identity) {
  return (
    identity?.epoch === slackNotif.identityEpoch &&
    identity?.token === slackUserToken()
  );
}

function slackTagNotificationResult(result, identity) {
  if (!result || typeof result !== "object") return result;
  Object.defineProperty(result, SLACK_NOTIFICATION_RESULT_IDENTITY, {
    configurable: true,
    enumerable: false,
    value: identity,
  });
  return result;
}

function slackTagNotificationReadMeta(result, meta) {
  if (!result || typeof result !== "object") return result;
  Object.defineProperty(result, SLACK_NOTIFICATION_READ_META, {
    configurable: true,
    enumerable: false,
    value: meta || {},
  });
  return result;
}

function slackNotificationReadMeta(result) {
  return result?.[SLACK_NOTIFICATION_READ_META] || {};
}

function slackNotificationResultIdentity(result) {
  return result?.[SLACK_NOTIFICATION_RESULT_IDENTITY] || null;
}

function slackNotificationResultIsCurrent(result) {
  return slackNotificationIdentityIsCurrent(slackNotificationResultIdentity(result));
}

// Force the next caller through a fresh read without throwing away valid
// observations. A bounded read cannot reconstruct every card in one pass, so
// `data: null` here would turn ordinary user actions (dismiss/level/follow or a
// same-token reconnect) into a visible partial-snapshot flicker.
function invalidateSlackNotificationCache({ preserve = true } = {}) {
  const data =
    preserve && slackNotificationResultIsCurrent(slackNotif.cache.data)
      ? slackNotif.cache.data
      : null;
  slackNotif.cache = { at: 0, ttl: SLACK_NOTIF_CACHE_TTL_MS, data };
  if (slackNotif.refresh.promise) {
    // User policy/read state changed while a reconstruction was in flight. Its
    // captured view can still commit safely (merge re-gates every card), but a
    // forced follow-up is required to discover cards a relaxed policy adds.
    slackNotif.refresh.pending = true;
    slackNotif.refresh.pendingBroadcast = true;
  }
}

function cacheSlackNotificationResult(result, at = Date.now(), { bump = true } = {}) {
  if (!slackNotificationResultIsCurrent(result)) return false;
  const ttl =
    result.configured && !result.error ? SLACK_NOTIF_CACHE_TTL_MS : SLACK_NOTIF_RETRY_TTL_MS;
  slackNotif.cache = { at, ttl, data: result };
  // A cache publication is normally the Slack source's push boundary. The
  // coordinated refresh can defer this one step until retained cards have been
  // proof-checked, avoiding a stale-card ingest immediately followed by resolve.
  if (bump) notificationStore?.bump("slack");
  return true;
}

// A hard wipe (the token changed): forget the directory's names and its owner,
// and stop recording until the next confirmed identity re-binds the name store.
function clearSlackUserNames() {
  slackDirectory.clear();
  slackUserNameStore.unbind();
}

// Every point that has just CONFIRMED the Slack identity (auth.test in the
// notification lane, the Messages status route, Connect — and boot, behind the
// lastGood credential fence) calls this. The directory keeps its names for the
// same owner and hard-wipes for a different one; a new owner also re-binds the
// durable name store: its names for that owner return as stale entries, and what
// the directory learned under the current token before confirmation is recorded.
// Only that pre-confirmation snapshot is recorded — re-recording the restored
// entries would stamp every remembered name "seen now" on each boot, so the
// store's 90-day expiry could never drop anyone.
function adoptSlackUserNameIdentity(key) {
  if (!slackDirectory.adoptIdentity(key)) return false;
  const learned = slackDirectory.knownProfiles();
  slackDirectory.seedKnown(slackUserNameStore.bind(key));
  for (const [id, profile] of learned) slackUserNameStore.record(id, profile);
  return true;
}

const SLACK_ERROR_LABELS = {
  invalid_auth: "That token isn't valid anymore.",
  not_authed: "No Slack token was provided.",
  account_inactive: "That Slack account is inactive.",
  token_revoked: "That token has been revoked.",
  token_expired: "That token has expired.",
  missing_scope:
    "The token is missing a permission. Reinstall the Slack app with the user scopes below, then reconnect.",
  not_allowed_token_type:
    "This token type can't read your messages. Reinstall the Slack app with the user scopes below, then reconnect.",
  no_permission: "The token doesn't have permission for that.",
  cant_update_message: "You can only edit messages sent by your connected Slack account.",
  edit_window_closed: "This workspace's time limit for editing that message has passed.",
  file_not_found: "That Slack file is no longer available.",
  file_deleted: "That Slack file was deleted.",
  not_visible: "The connected Slack user can't view that file.",
  access_denied: "The connected Slack user can't view that file.",
  file_upload_size_restricted: "This file is larger than the workspace allows.",
  file_type_not_allowed: "This workspace does not allow that file type.",
  file_uploads_disabled: "File uploads are disabled in this workspace.",
  file_uploads_except_images_disabled: "This workspace only allows image uploads.",
  storage_limit_reached: "This workspace has reached its Slack file storage limit.",
  posting_to_channel_denied: "The connected Slack user cannot upload files to that conversation.",
  invalid_channel: "Slack rejected that conversation id.",
  team_access_not_granted:
    "The connected Slack token cannot access this workspace.",
  ekm_access_denied:
    "Workspace administrators have suspended posting through Slack's key-management policy.",
};

function slackErrorMessage(code) {
  if (!code) return "Slack request failed.";
  return SLACK_ERROR_LABELS[code] || `Slack error: ${code}`;
}

function slackArgumentErrorMessage(error, code) {
  if (code !== "invalid_arguments") return null;
  const pointers = Array.isArray(error?.argumentPointers)
    ? error.argumentPointers.filter((pointer) => typeof pointer === "string")
    : [];
  if (pointers.includes("/channel_id")) {
    return "Slack rejected this conversation as a file destination. Refresh the thread and try again.";
  }
  if (pointers.includes("/thread_ts")) {
    return "Slack rejected this thread's root message. Refresh the thread and try again.";
  }
  if (pointers.some((pointer) => pointer === "/files" || pointer.startsWith("/files/"))) {
    return "Slack could not match the uploaded file. Try uploading it again.";
  }
  if (pointers.includes("/initial_comment")) {
    return "Slack rejected the file caption. Shorten it and try again.";
  }
  if (pointers.includes("/filename") || pointers.includes("/length")) {
    return "Slack rejected the file metadata. Try pasting or choosing the file again.";
  }
  if (error?.method === "files.getUploadURLExternal") {
    return "Slack rejected the file name or size. Try pasting or choosing the file again.";
  }
  if (error?.method === "files.completeUploadExternal") {
    return "Slack rejected the final file-share request. Refresh the conversation before trying again.";
  }
  return null;
}

// Slack returns HTTP 200 with { ok: false, error } on API-level failures, so the
// caller must inspect `ok` itself. This helper only throws on transport errors.
// Test seam (same pattern as REPORT_VIEWER_COST_API_BASE): lets a probe point
// the Web API at a local mock without a competing real connection.
const SLACK_API_BASE = readRow("slack.apiBase");
// Extra Slack sync diagnostics in the server log (deferred cursor and target syncs).
const SLACK_DEBUG = readRow("slack.debug");

// Non-sensitive Slack performance telemetry. Async-local scopes let concurrent
// HTTP requests, target reads, and background sweeps accumulate independent
// method counts and wait/upstream timings without ever retaining params or
// response content. Fast reads stay quiet; slow/high-fan-out/rate-limited scopes
// emit one compact JSON summary to the existing server log.
const slackTelemetryStorage = new AsyncLocalStorage();
const SLACK_TELEMETRY_SLOW_MS = readRow("slack.telemetry.slowMs");
const SLACK_TELEMETRY_CALL_WARN = readRow("slack.telemetry.callWarn");
const SLACK_TELEMETRY_PACER_WARN_MS = readRow("slack.telemetry.pacerWarnMs");
const SLACK_TELEMETRY_RECENT_CAP = 20;
const slackTelemetryRecent = [];

function slackTelemetryRouteOperation(req) {
  const pathname = String(req.path || "");
  if (pathname === "/notifications") return "http.notifications";
  if (pathname.startsWith("/notifications/")) return "http.notification-command";
  if (pathname === "/messages/threads") return "http.messages.thread-index";
  if (pathname === "/messages/conversations") return "http.messages.conversations";
  if (/^\/messages\/conversations\/[^/]+\/threads\/[^/]+$/.test(pathname)) {
    return "http.messages.thread";
  }
  if (/^\/messages\/conversations\/[^/]+\/history$/.test(pathname)) {
    return "http.messages.history";
  }
  if (pathname === "/messages/status") return "http.messages.status";
  if (pathname === "/messages/search") return "http.messages.search";
  if (pathname.startsWith("/messages/")) return "http.messages.other";
  if (pathname === "/search") return "http.search.messages";
  if (pathname === "/ask") return "http.search.answer";
  if (pathname.startsWith("/search/")) return "http.search.other";
  return "http.slack.other";
}

function createSlackTelemetryScope(operation) {
  return {
    operation: String(operation || "unknown")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .slice(0, 80),
    startedAt: Date.now(),
    calls: 0,
    pacerWaitMs: 0,
    upstreamMs: 0,
    rateLimits: 0,
    pacedTimeouts: 0,
    methods: new Map(),
    finished: false,
  };
}

function noteSlackApiTelemetry(
  method,
  {
    pacerWaitMs = 0,
    upstreamMs = 0,
    status = 0,
    paced = false,
    rateLimited = Number(status) === 429 && !paced,
  } = {},
) {
  const scope = slackTelemetryStorage.getStore();
  if (!scope || scope.finished) return;
  const safeMethod = /^[a-zA-Z0-9._-]{1,80}$/.test(method || "")
    ? method
    : "unknown";
  const wait = Math.max(0, Math.round(Number(pacerWaitMs) || 0));
  const upstream = Math.max(0, Math.round(Number(upstreamMs) || 0));
  const upstreamRateLimited = rateLimited === true;
  const entry = scope.methods.get(safeMethod) || {
    calls: 0,
    pacerWaitMs: 0,
    upstreamMs: 0,
    rateLimits: 0,
    pacedTimeouts: 0,
  };
  entry.calls += 1;
  entry.pacerWaitMs += wait;
  entry.upstreamMs += upstream;
  entry.rateLimits += upstreamRateLimited ? 1 : 0;
  entry.pacedTimeouts += paced ? 1 : 0;
  scope.methods.set(safeMethod, entry);
  scope.calls += 1;
  scope.pacerWaitMs += wait;
  scope.upstreamMs += upstream;
  scope.rateLimits += upstreamRateLimited ? 1 : 0;
  scope.pacedTimeouts += paced ? 1 : 0;
}

function finishSlackTelemetryScope(scope, status = null) {
  if (!scope || scope.finished) return;
  scope.finished = true;
  const durationMs = Math.max(0, Date.now() - scope.startedAt);
  const methods = [...scope.methods.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([method, entry]) => ({ method, ...entry }));
  const summary = {
    operation: scope.operation,
    durationMs,
    ...(Number.isInteger(status) ? { status } : {}),
    calls: scope.calls,
    pacerWaitMs: scope.pacerWaitMs,
    upstreamMs: scope.upstreamMs,
    rateLimits: scope.rateLimits,
    pacedTimeouts: scope.pacedTimeouts,
    methods,
  };
  if (NOTIF_TEST) {
    slackTelemetryRecent.push(summary);
    if (slackTelemetryRecent.length > SLACK_TELEMETRY_RECENT_CAP) {
      slackTelemetryRecent.splice(
        0,
        slackTelemetryRecent.length - SLACK_TELEMETRY_RECENT_CAP,
      );
    }
  }
  if (
    durationMs < SLACK_TELEMETRY_SLOW_MS &&
    scope.calls < SLACK_TELEMETRY_CALL_WARN &&
    scope.pacerWaitMs < SLACK_TELEMETRY_PACER_WARN_MS &&
    scope.rateLimits === 0 &&
    scope.pacedTimeouts === 0
  ) {
    return;
  }
  slackLog.warn("Slack API telemetry:", JSON.stringify(summary));
}

function slackTelemetryMiddleware(req, res, next) {
  // This SSE response can stay open for hours and never owns an upstream read;
  // measuring its connection lifetime as Slack latency would be pure noise.
  if (req.path === "/notifications/stream") {
    next();
    return;
  }
  const activeScope = slackTelemetryStorage.getStore();
  if (activeScope && !activeScope.finished) {
    next();
    return;
  }
  const scope = createSlackTelemetryScope(slackTelemetryRouteOperation(req));
  res.once("finish", () => finishSlackTelemetryScope(scope, res.statusCode));
  res.once("close", () => finishSlackTelemetryScope(scope, res.statusCode));
  slackTelemetryStorage.run(scope, next);
}
// Aggregate only method names/counts/timing for Slack routes. The telemetry
// context never records request params, ids, message text, URLs, or credentials.
app.use("/api/slack", slackTelemetryMiddleware);

async function withSlackTelemetry(operation, work) {
  const activeScope = slackTelemetryStorage.getStore();
  if (activeScope && !activeScope.finished) return work();
  const scope = createSlackTelemetryScope(operation);
  try {
    return await slackTelemetryStorage.run(scope, work);
  } finally {
    finishSlackTelemetryScope(scope);
  }
}

// Slack rate limits are scoped to a Web API method (and credential/workspace),
// not to the whole notification pipeline. Keep those cooldowns separate so a
// throttled conversations.info proof cannot suppress an unrelated DM/thread
// refresh. Keys use the credential fingerprint, never the token itself.
// The per-(credential, method) reactive cooldown map, shared by the transport
// envelope (fast-fail) and the recovery scheduler. Moved into slack-transport.js
// (createSlackMethodCooldowns) as a DI object; the fingerprint keys never carry
// the token itself.
const slackCooldowns = createSlackMethodCooldowns({
  credentialFingerprint: slackNotificationCredentialFingerprint,
  now: Date.now,
  cap: 64,
});

// The single proactive choke point BOTH Slack Web API surfaces acquire through
// before every outbound call — the notification pipeline (`slackApiGet`, using
// background for sweeps and realtime for exact Socket proofs) and the interactive
// message browser (`slackMessageApi`, interactive unless the caller is a
// background wake/nav probe). Keyed on the
// same `${fingerprint}:${method}` string the reactive cooldown map uses, so the
// two paths finally share one view of the per-(credential, method) Slack bucket
// and stop starving each other. Disabled with REPORT_VIEWER_SLACK_PACER=0; a
// transparent pass-through whenever a mock Slack base is configured (the offline
// probe suites), so pacing never slows them — probe-slack-rate-pacer covers the
// real math with an injected clock instead.
const slackRatePacerEnabled = readRow("slack.pacer.enabled");
// Pass-through whenever a mock Slack base is configured (the offline probe
// suites) — real pacing would only slow them, and the shared cooldown fast-fail
// would leak a simulated 429 from one sub-test into the next. The dedicated
// probe-slack-rate-pacer covers the real math with an injected clock instead.
// Unset, it is on exactly when the Web API base is not Slack's own (a mock; a
// refused base value resolves to slack.com, which is paced).
const slackRatePacerFast = readRow("slack.pacer.fast") ?? SLACK_API_BASE !== "https://slack.com";
// The message-browser path only participates in the shared cooldown/pacer when
// pacing is truly active; otherwise it runs exactly as it did pre-pacer.
const slackRatePacerActive = slackRatePacerEnabled && !slackRatePacerFast;
const slackRatePacer = createSlackRatePacer({
  fast: slackRatePacerFast,
  interactiveTimeoutMs: readRow("slack.pacer.interactiveTimeoutMs"),
  backgroundTimeoutMs: readRow("slack.pacer.backgroundTimeoutMs"),
});

// A real 429 (from either surface): record the reactive cooldown that fast-fails
// later PATH-A calls AND fold the Retry-After into the shared pacer so the
// interactive path (which never consults the cooldown map) also backs off.
function noteSlack429Backoff(cooldownKey, method, retryAfterMs) {
  if (!cooldownKey || !(Number(retryAfterMs) > 0)) return;
  slackCooldowns.register(cooldownKey, retryAfterMs);
  if (slackRatePacerEnabled) slackRatePacer.penalize(cooldownKey, retryAfterMs, method);
}

// ONE Slack Web API client for both surfaces, over the resilient fetch with
// retries:0 so the client's own loop is the only retry layer. The notification
// pipeline used to call fetchResilient directly; the message browser had a second
// client with the platform default fetch — they are now the same client behind
// the shared transport envelope below.
const slackMessageApi = createSlackApiClient({
  baseUrl: SLACK_API_BASE,
  fetchImpl: (url, init) => fetchResilient(url, init, { retries: 0 }),
});

// The one paced/cooldown/telemetry envelope both lanes acquire through. The
// notification lane (slackApiGet) uses cooldown "always" + payload decorations;
// the message lane uses "when-active" so a probe pass-through never registers a
// simulated 429 into the shared map.
const slackTransport = createSlackTransport({
  api: slackMessageApi,
  pacer: slackRatePacer,
  cooldowns: slackCooldowns,
  telemetry: noteSlackApiTelemetry,
  noteBackoff: noteSlack429Backoff,
  enabled: slackRatePacerEnabled,
  active: slackRatePacerActive,
  now: Date.now,
});

// Slack's file URLs are authenticated separately from Web API JSON calls. The
// preview proxy below will only send the user token to Slack-owned origins (or
// the explicitly configured local probe origin), never to a URL supplied by
// the browser or an external-file provider.
const SLACK_API_ORIGIN = new URL(SLACK_API_BASE).origin;
const SLACK_FILE_HOST_SUFFIXES = ["files.slack.com", "slack-edge.com", "slack-files.com"];

function isAllowedSlackFileUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return false;
  if (url.origin === SLACK_API_ORIGIN) return true;
  if (url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  return SLACK_FILE_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  );
}

// The notification lane's Web API entry point: a thin wrapper over the shared
// transport. cooldown "always" (it self-throttles even in probe pass-through),
// retries:0 (the refresh/target schedulers own safe retries), okFalseAsPayload so
// callers branch on an ok:false body, and the payload decorations the read-failure
// classifier reads off it.
function slackApiGet(method, token, params = {}, { priority = "background", signal } = {}) {
  return readSlackConversationNames(method, token, () => slackTransport.get(method, token, params, {
    priority,
    signal,
    retries: 0,
    okFalseAsPayload: true,
    cooldown: "always",
    decorate: true,
  }));
}

// Retain display metadata from either Slack surface as soon as the response
// arrives. History/enrichment can be slow or fail independently; a known name
// must not wait behind them. This adds no API calls and never caches read state.
async function readSlackConversationNames(method, token, read) {
  if (method !== "users.conversations" && method !== "conversations.info") return read();
  const identity = slackNotificationIdentitySnapshot();
  const generation = slackDirectory.generation;
  const payload = await read();
  if (
    payload?.ok &&
    token === identity.token &&
    slackNotificationIdentityIsCurrent(identity) &&
    generation === slackDirectory.generation
  ) {
    const changed = slackDirectory.seedConversationNames(
      method === "conversations.info" ? [payload.channel] : payload.channels,
    );
    if (changed.length) slackReader.refreshConversationNames();
  }
  return payload;
}

// ONE user-profile + usergroup + channel-name cache shared by the notification reader
// (name resolution) and the message browser (author/mention avatars + names), so
// they stop double-spending users.info/usergroups.list and can never disagree
// right after a Connect. api is the notification transport; the profile shape is
// the message service's compactUserProfile so a profile fetched by either lane is
// reusable by both. List/info responses also seed channel names for immediate
// Socket notification titles. The group lookup gets the same 1s local deadline the service
// used. clear() (identity change / Connect) severs both surfaces at once.
const slackDirectory = createSlackDirectory({
  api: slackApiGet,
  normalizeProfile: compactUserProfile,
  now: Date.now,
  // The profile per-lookup deadline is per-call (the message service passes 1s;
  // the notification lane passes none and relies on the transport's own bound).
  // The usergroups.list flight is shared, so it keeps the 1s the service used.
  groupLookupTimeoutMs: 1_000,
  // Every fenced name goes to the durable tier, but only while the store is
  // bound to the directory's CURRENT owner: after a hard wipe (owner null) a
  // name is held in memory until adoptSlackUserNameIdentity confirms whose it is.
  onProfile: (id, profile) => {
    if (slackDirectory.owner && slackDirectory.owner === slackUserNameStore.boundIdentity) {
      slackUserNameStore.record(id, profile);
    }
  },
});

// The message browser reads/writes through the SAME transport (cooldown
// "when-active"), so both surfaces finally share one view of the per-(credential,
// method) Slack bucket. It does not share the notification cache: a timeline is
// fetched lazily when the user opens it, not swept workspace-wide. It DOES share
// the profile/usergroup directory above.
const slackMessageService = createSlackMessageService({
  directory: slackDirectory,
  // Our own Slack app (the Socket Mode token's app), so the viewer's sends from
  // here are not labeled "via" it. Read live: Connect can save a new token.
  ownAppId: slackConfiguredAppId,
  api: (method, params, transportContext) => {
    const token = typeof transportContext?.token === "string" ? transportContext.token : slackUserToken();
    if (!token) {
      const error = new Error("Connect Slack before browsing messages.");
      error.slackError = "not_authed";
      throw error;
    }
    return readSlackConversationNames(method, token, () => slackTransport.get(method, token, params, {
      priority: transportContext?.priority === "background" ? "background" : "interactive",
      signal: transportContext?.signal,
      cooldown: "when-active",
    }));
  },
  // This deliberately uses the non-retrying POST path. A network failure after
  // Slack accepts a mutation is ambiguous; the service records only confirmed
  // command results and the caller should refresh rather than resend blindly.
  writeApi: (method, params, transportContext) => {
    const token = typeof transportContext?.token === "string" ? transportContext.token : slackUserToken();
    if (!token) {
      const error = new Error("Connect Slack before sending messages.");
      error.slackError = "not_authed";
      throw error;
    }
    // Writes are user gestures — always interactive priority so a paced read
    // never delays a send/reaction/read-receipt.
    // subscriptions.thread.mark is legacy form-only; its add/remove siblings
    // use the same form shape. Slack documents JSON for
    // both external-upload methods too, but its canonical guide and official
    // SDKs send them as forms (with `files` encoded as JSON inside its field);
    // match that proven wire shape for the complete upload transaction.
    const useForm = [
      "subscriptions.thread.mark",
      "subscriptions.thread.add",
      "subscriptions.thread.remove",
      "files.getUploadURLExternal",
      "files.completeUploadExternal",
    ].includes(method);
    const write = useForm ? slackTransport.postForm : slackTransport.post;
    return write(method, token, params, {
      priority: "interactive",
      cooldown: "when-active",
      signal: transportContext?.signal,
      ...(method === "files.completeUploadExternal" ? { timeoutMs: 120_000 } : {}),
    });
  },
  // Slack's upload URL is already a short-lived capability. The raw transport
  // intentionally receives no OAuth token and validates every destination
  // against the Slack file-host wall before sending user-selected bytes.
  uploadApi: (uploadUrl, bytes, transportContext) => {
    return slackTransport.uploadExternal(uploadUrl, bytes, {
      isAllowedUrl: isAllowedSlackFileUrl,
      signal: transportContext?.signal,
      timeoutMs: 120_000,
    });
  },
});

const SLACK_MESSAGE_STATUS_TTL_MS = 5 * 60_000;
const SLACK_MESSAGE_MEDIA_SALT_PATH = path.join(STATE_DIR, "slack-message-media-salt");
const SLACK_OAUTH_SCOPES_HEADER_MAX_CHARS = 16_384;
const SLACK_OAUTH_SCOPE_MAX_COUNT = 256;
const SLACK_OAUTH_SCOPE_MAX_CHARS = 128;
const SLACK_OAUTH_SCOPE_RE = /^[a-z0-9][a-z0-9._:-]*$/;
let slackMessageStatusCache = { token: "", at: 0, data: null };

// Every channel the viewer has joined (public and private, never DMs or group
// DMs: levels are channels-only) for the widget's "Mute channels…" picker, so a
// level can be set on a channel BEFORE it ever produces a card. One bounded
// users.conversations walk on the caller's lane, cached per credential+identity
// for a minute so reopening the picker is free. No level rides along: the picker
// reads each channel's level from the shared FE projection, the one copy the
// card controls and the Messages nav already agree on.
const SLACK_CHANNEL_DIRECTORY_TTL_MS = 60_000;
const SLACK_CHANNEL_DIRECTORY_PAGES = 10;
let slackChannelDirectory = { cache: null, flight: null };

function slackChannelDirectoryOwnedBy(entry, token, identityKey) {
  return Boolean(entry) && entry.token === token && entry.identityKey === identityKey;
}

async function walkSlackChannelDirectory(token, priority) {
  const byId = new Map();
  let cursor = "";
  let pages = 0;
  do {
    const payload = await readSlackConversationNames("users.conversations", token, () =>
      slackTransport.get(
        "users.conversations",
        token,
        {
          types: "public_channel,private_channel",
          exclude_archived: true,
          limit: 200,
          cursor: cursor || undefined,
        },
        { priority, cooldown: "when-active" },
      ));
    for (const channel of payload?.channels || []) {
      // `types` already leaves DMs out; re-check so a level can never land on one.
      if (!isSlackIdShape(channel?.id || "") || channel.is_im || channel.is_mpim) continue;
      byId.set(channel.id, {
        id: channel.id,
        name: typeof channel.name === "string" ? channel.name : "",
        isPrivate: channel.is_private === true || channel.is_group === true,
      });
    }
    cursor = payload?.response_metadata?.next_cursor || "";
    pages += 1;
  } while (cursor && pages < SLACK_CHANNEL_DIRECTORY_PAGES);
  const channels = [...byId.values()].sort((a, b) =>
    (a.name || a.id).localeCompare(b.name || b.id, undefined, { sensitivity: "base" }));
  // `complete` is false only when the page cap cut the walk short, so the picker
  // can say it is showing a partial list instead of implying it is everything.
  return { channels, complete: !cursor };
}

async function readSlackChannelDirectory(token, priority) {
  const identityKey = slackMessageIdentityKey();
  const { cache } = slackChannelDirectory;
  if (
    slackChannelDirectoryOwnedBy(cache, token, identityKey) &&
    Date.now() - cache.at < SLACK_CHANNEL_DIRECTORY_TTL_MS
  ) {
    return cache.result;
  }
  let { flight } = slackChannelDirectory;
  if (!slackChannelDirectoryOwnedBy(flight, token, identityKey)) {
    flight = { token, identityKey, promise: walkSlackChannelDirectory(token, priority) };
    slackChannelDirectory.flight = flight;
    flight.promise.then(
      (result) => {
        // clearSlackMessageCache (a Connect) replaced the state mid-walk: this
        // result belongs to a superseded identity and must not be cached.
        if (slackChannelDirectory.flight !== flight) return;
        slackChannelDirectory = {
          cache: { token, identityKey, at: Date.now(), result },
          flight: null,
        };
      },
      () => {
        if (slackChannelDirectory.flight === flight) slackChannelDirectory.flight = null;
      },
    );
  }
  const result = await flight.promise;
  // The credential changed while Slack answered: never hand one identity's
  // channel list to another.
  if (slackUserToken() !== token || slackMessageIdentityKey() !== identityKey) {
    const error = new Error("Slack credentials changed while listing channels. Try again.");
    error.status = 409;
    error.code = "slack_credentials_changed";
    throw error;
  }
  return result;
}

function clearSlackMessageCache() {
  slackMessageStatusCache = { token: "", at: 0, data: null };
  slackMessageService.clear?.();
  slackServices.names.search?.invalidate();
  slackChannelDirectory = { cache: null, flight: null };
}

function readSlackMessageMediaSalt() {
  const noFollow = fsSync.constants.O_NOFOLLOW || 0;
  const descriptor = fsSync.openSync(
    SLACK_MESSAGE_MEDIA_SALT_PATH,
    fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK | noFollow,
  );
  try {
    const stat = fsSync.fstatSync(descriptor);
    if (!stat.isFile() || stat.size !== 32) {
      throw new Error("Slack message media cache salt is invalid.");
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("Slack message media cache salt has an unexpected owner.");
    }
    if ((stat.mode & 0o077) !== 0) fsSync.fchmodSync(descriptor, 0o600);
    const candidate = fsSync.readFileSync(descriptor);
    if (candidate.length !== 32) {
      throw new Error("Slack message media cache salt is invalid.");
    }
    return candidate;
  } finally {
    fsSync.closeSync(descriptor);
  }
}

function fsyncSlackMessageStateDirectory() {
  const directoryOnly = fsSync.constants.O_DIRECTORY || 0;
  const descriptor = fsSync.openSync(
    STATE_DIR,
    fsSync.constants.O_RDONLY | directoryOnly,
  );
  try {
    fsSync.fsyncSync(descriptor);
  } finally {
    fsSync.closeSync(descriptor);
  }
}

function loadSlackMessageMediaSalt() {
  fsSync.mkdirSync(STATE_DIR, { recursive: true });
  try {
    return readSlackMessageMediaSalt();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  // Write and flush a private inode before publishing it with an atomic hard
  // link. A concurrent process either wins that link or reads the complete
  // winner; no reader can observe a zero-byte/partial target after EEXIST.
  const generated = randomBytes(32);
  const temporaryPath = `${SLACK_MESSAGE_MEDIA_SALT_PATH}.${process.pid}.${randomUUID()}.tmp`;
  const noFollow = fsSync.constants.O_NOFOLLOW || 0;
  const descriptor = fsSync.openSync(
    temporaryPath,
    fsSync.constants.O_WRONLY |
      fsSync.constants.O_CREAT |
      fsSync.constants.O_EXCL |
      noFollow,
    0o600,
  );
  try {
    fsSync.writeFileSync(descriptor, generated);
    fsSync.fsyncSync(descriptor);
  } finally {
    fsSync.closeSync(descriptor);
  }

  let published = false;
  try {
    fsSync.linkSync(temporaryPath, SLACK_MESSAGE_MEDIA_SALT_PATH);
    published = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  } finally {
    // Persist the winning directory entry before dropping this process's
    // temporary link. This also lets a losing concurrent publisher make the
    // winner durable if that process stopped between link() and fsync().
    fsyncSlackMessageStateDirectory();
    try {
      fsSync.unlinkSync(temporaryPath);
    } catch {
      // The published target is independent of its temporary hard link. An
      // orphaned private temp file is harmless and can be removed manually.
    }
  }
  return published ? generated : readSlackMessageMediaSalt();
}

function slackMessageMediaKeyForToken(token) {
  // The key is a cache partition, not an authentication credential. A
  // server-only persisted salt makes it stable across process restarts without
  // exposing a reusable fingerprint of the Slack token. Changing credentials
  // still moves private media into a different browser-cache namespace.
  const identity = slackServices.identity;
  if (!identity.mediaSalt) {
    const candidate = loadSlackMessageMediaSalt();
    if (candidate.length !== 32) {
      throw new Error("Slack message media cache salt is invalid.");
    }
    identity.mediaSalt = candidate;
  }
  return createHmac("sha256", identity.mediaSalt)
    .update("report-viewer:slack-message-media:v1\0")
    .update(token)
    .digest("base64url");
}

function slackOauthScopeSet(value) {
  // Some local Web API proxies and older mocks omit this header. Preserve the
  // existing optimistic capability in that unknown case; a present empty or
  // malformed header is still a bounded, authoritative list with no files:read.
  if (value == null) return null;
  if (
    typeof value !== "string" ||
    value.length > SLACK_OAUTH_SCOPES_HEADER_MAX_CHARS ||
    /[\0\r\n]/.test(value)
  ) {
    return new Set();
  }
  const parts = value.split(",");
  if (parts.length > SLACK_OAUTH_SCOPE_MAX_COUNT) return new Set();
  const scopes = new Set();
  for (const part of parts) {
    const scope = part.trim().toLowerCase();
    if (
      scope.length > 0 &&
      scope.length <= SLACK_OAUTH_SCOPE_MAX_CHARS &&
      SLACK_OAUTH_SCOPE_RE.test(scope)
    ) {
      scopes.add(scope);
    }
  }
  return scopes;
}

function slackReadSyncCapabilities(oauthScopes, { configured = true } = {}) {
  // Expose only the narrow capability result, never Slack's raw OAuth grant
  // header. A missing header is different from a confirmed missing scope:
  // proxies and older test doubles may omit x-oauth-scopes even though the
  // token can still mark reads, so preserve that uncertainty as null instead
  // of advertising a false positive or false negative.
  if (!configured) {
    return {
      known: true,
      channel: false,
      privateChannel: false,
      im: false,
      mpim: false,
    };
  }
  if (!(oauthScopes instanceof Set)) {
    return {
      known: false,
      channel: null,
      privateChannel: null,
      im: null,
      mpim: null,
    };
  }
  return {
    known: true,
    channel: oauthScopes.has("channels:write"),
    privateChannel: oauthScopes.has("groups:write"),
    im: oauthScopes.has("im:write"),
    mpim: oauthScopes.has("mpim:write"),
  };
}

function slackSearchCapabilities(oauthScopes, { configured = true } = {}) {
  // Search grants are independent of timeline/history and read-sync grants.
  // Preserve unknown headers so Ask Slack never assumes private access.
  const known = !configured || oauthScopes instanceof Set;
  const granted = (scope) => !configured ? false : known ? oauthScopes.has(scope) : null;
  return {
    known,
    publicChannel: granted("search:read.public"),
    privateChannel: granted("search:read.private"),
    im: granted("search:read.im"),
    mpim: granted("search:read.mpim"),
  };
}

async function readSlackMessageStatus() {
  // A Connect request can replace the token while auth.test is in flight. Do
  // not commit that stale identity, or a later message read could use the new
  // token while calculating `mine` and cache ownership for the old viewer.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = slackUserToken();
    if (!token) {
      return {
        configured: false,
        viewer: null,
        workspace: null,
        // Socket Mode is connected separately for the legacy notification
        // widget. Timeline event reduction arrives in a later backend slice,
        // so do not advertise stale cached messages as real-time.
        realtime: false,
        socketMode: !!currentSlackSocketObservation().ready,
        mediaKey: null,
        capabilities: {
          history: false,
          post: false,
          reactions: false,
          files: false,
          fileUploads: false,
          readSync: slackReadSyncCapabilities(null, { configured: false }),
          search: slackSearchCapabilities(null, { configured: false }),
        },
        limits: { fileUploadMaxBytes: SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES },
      };
    }
    if (
      slackMessageStatusCache.data &&
      slackMessageStatusCache.token === token &&
      Date.now() - slackMessageStatusCache.at < SLACK_MESSAGE_STATUS_TTL_MS
    ) {
      return { ...slackMessageStatusCache.data, realtime: false, socketMode: !!currentSlackSocketObservation().ready };
    }
    // A process can receive a token change outside the Connect route (for
    // example, from a local environment reload). Clear before looking up the
    // new identity: two workspaces could otherwise share a user-shaped id while
    // their cached channel/message data belongs to different workspaces.
    if (slackMessageStatusCache.token && slackMessageStatusCache.token !== token) {
      clearSlackMessageCache();
    }

    let auth;
    let oauthScopes;
    try {
      const authResult = await slackTransport.getAuthTest(token, { priority: "interactive" });
      auth = authResult.payload;
      oauthScopes = slackOauthScopeSet(authResult.oauthScopesHeader);
    } catch (error) {
      // A replaced/revoked old token must not make the new connection look
      // broken. Start over against the token currently in the process.
      if (slackUserToken() !== token) continue;
      throw error;
    }
    if (slackUserToken() !== token) continue;

    // Status can be the first authenticated request after credentials were
    // replaced outside the Connect form. Apply the same owner transition as
    // notification reads so old live/history cards cannot remain visible until
    // the next correctness-floor sweep.
    reconcileSlackNotificationOwner(auth.team_id || null, auth.user_id || null);
    setSlackConversationActivityIdentity(auth.team_id || null, auth.user_id || null);
    const result = {
      configured: true,
      viewer: {
        id: auth.user_id || null,
        name: auth.user || null,
        avatarUrl: null,
      },
      workspace: {
        id: auth.team_id || null,
        name: auth.team || null,
        url: auth.url || null,
      },
      // This opaque, credential-scoped key partitions the browser's
      // short-lived thumbnail cache. It conveys no credential or authority;
      // the preview route still verifies the current server-owned token.
      // Concurrent cold status reads can both finish auth.test before either
      // populates the status cache. Deriving the same partition also lets the
      // browser reuse unchanged media after this server process restarts.
      mediaKey: slackMessageMediaKeyForToken(token),
      realtime: false,
      socketMode: !!currentSlackSocketObservation().ready,
      // Slack includes the token's grants in x-oauth-scopes. Treat an omitted
      // header as unknown for compatibility with proxies, but do not advertise
      // previews/uploads when the corresponding grant is explicitly absent.
      capabilities: {
        history: true,
        post: true,
        reactions: true,
        files: oauthScopes === null || oauthScopes.has("files:read"),
        fileUploads: oauthScopes === null || oauthScopes.has("files:write"),
        readSync: slackReadSyncCapabilities(oauthScopes),
        search: slackSearchCapabilities(oauthScopes),
      },
      limits: { fileUploadMaxBytes: SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES },
    };
    // Reaction ownership (`mine`) is derived while normalizing messages. Keep
    // it server-owned and token-scoped instead of trusting a frontend-supplied
    // id.
    slackMessageService.setViewerId(auth.user_id || null);
    // After setViewerId: a real viewer change hard-wipes the directory there, and
    // this re-binds the owner (restoring its durable names) on top of that.
    adoptSlackUserNameIdentity(slackActivityIdentityKey(auth.team_id, auth.user_id));
    slackMessageStatusCache = { token, at: Date.now(), data: result };
    return result;
  }

  const error = new Error("Slack credentials changed while verifying the connection. Try again.");
  error.status = 409;
  error.code = "slack_credentials_changed";
  throw error;
}

// A message route first resolves the server-owned viewer, then starts a
// service operation. A concurrent Connect request can clear the status cache
// in the tiny handoff between separate awaits, so this helper invokes `start`
// synchronously after its final token check. That lets the service transport
// capture the verified token before another event-loop turn; a later Connect
// clears the service epoch and makes the now-in-flight work reject instead of
// crossing identities.
async function withSlackMessageIdentity(start, { priority = "interactive" } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await readSlackMessageStatus();
    const token = slackUserToken();
    if (!token || slackMessageStatusCache.token === token) return start({ token, priority });
  }
  const error = new Error("Slack credentials changed while starting the message request. Try again.");
  error.status = 409;
  error.code = "slack_credentials_changed";
  throw error;
}

function slackMessageIdentityKey(status = slackMessageStatusCache.data) {
  const workspaceId = typeof status?.workspace?.id === "string" ? status.workspace.id : "";
  const viewerId = typeof status?.viewer?.id === "string" ? status.viewer.id : "";
  return workspaceId && viewerId ? `${workspaceId}:${viewerId}` : null;
}

// Ask Slack shares the already-verified user identity and paced transport. Its
// evidence stays outside the timeline cache and it never performs read-receipt
// calls. Capture the token synchronously after the status fence;
// the search service checks it again before publishing asynchronous results.
async function readSlackSearchIdentity({ signal } = {}) {
  signal?.throwIfAborted();
  return withSlackMessageIdentity(({ token }) => {
    signal?.throwIfAborted();
    requireSlackMessageToken();
    const status = slackMessageStatusCache.data;
    const identityKey = slackMessageIdentityKey(status);
    if (!identityKey) {
      const error = new Error("Reconnect Slack before searching.");
      error.status = 401;
      error.code = "not_configured";
      throw error;
    }
    return {
      identityKey,
      teamId: status.workspace.id,
      teamName: status.workspace.name,
      userId: status.viewer.id,
      searchCapabilities: { ...status.capabilities.search },
      token,
    };
  });
}

// Explicit loopback fixture seam; production always uses Slack's MCP host.
const SLACK_MCP_URL = readRow("slack.mcpUrl");
// The Codex runner answers only while askSlack is on: the feature requires the
// codex the capability scan found (config.js's REAL_CODEX_PATH is that path).
// Off, it has no path, so it never spawns and its status and answers say
// codex_unavailable, as with no codex before 3.20b. The search service serves
// Messages' "/" search and the Ask Slack page, so it is built while either one
// is on, and only /ask is askSlack's (its routes: slack-search-routes.js).
const slackAnswerRunner = createCodexSlackAnswer({
  codexPath: on("askSlack") ? ctx.caps.tool("codex")?.path || "" : "", model: CODEX_DEFAULTS.model,
});
slackServices.names.search = registerSlackSearchRoutes(app, (on("messages") || on("askSlack")) && {
  getIdentity: readSlackSearchIdentity,
  // RTS methods are reads but use POST, keeping user questions out of URLs and
  // using the shared non-retrying envelope with its method-specific cooldown.
  api: {
    get: (method, token, params, { signal } = {}) => (method.startsWith("assistant.search.") ? slackTransport.post : slackTransport.get)(
      method, token, params, { priority: "interactive", signal, cooldown: "always" },
    ),
  },
  runner: slackAnswerRunner,
  // The MCP endpoint takes the user token: the upstream guard (2.11) leaves an
  // isolated instance seed-only research unless it is a loopback fixture.
  createResearch: upstreamAllowed(SLACK_MCP_URL) ? (options) => createSlackSearchResearch({
    ...options,
    ...(SLACK_MCP_URL ? { endpoint: SLACK_MCP_URL } : {}),
  }) : null,
  resolveEvidenceDisplay: async ({ channelId, userId, peerUserId }, { identity, signal }) => {
    const ctx = {
      token: identity.token, priority: "interactive", signal, timeoutMs: 1_000,
      identityIsCurrent: () => slackUserToken() === identity.token && slackMessageIdentityKey() === identity.identityKey,
    };
    // A name the directory already knows (fresh or stale) needs no users.info:
    // citations hydrate one at a time, so each lookup would add up to 1s.
    const resolveName = (id) => {
      if (!id) return "";
      const known = ctx.identityIsCurrent() ? slackProfileLabel(slackDirectory.knownProfile(id)) : "";
      return known || slackDirectory.resolveUserName(id, ctx);
    };
    const [userName, peerName] = await Promise.all([
      resolveName(userId),
      peerUserId ? resolveName(peerUserId) : "",
    ]);
    return { channelName: peerName || slackDirectory.cachedConversationName(channelId), userName };
  },
  // "/" overlay hits label themselves from names the directory already holds:
  // a page of 20 hits must never fan out into users.info calls.
  resolveQuickSearchNames: ({ userIds, channelIds }, { identity }) => {
    const userNames = new Map();
    const conversationNames = new Map();
    if (slackUserToken() !== identity.token || slackMessageIdentityKey() !== identity.identityKey) {
      return { userNames, conversationNames };
    }
    for (const id of userIds) {
      const label = slackProfileLabel(slackDirectory.knownProfile(id));
      if (label) userNames.set(id, label);
    }
    for (const id of channelIds) {
      const name = slackDirectory.cachedConversationName(id);
      if (name) conversationNames.set(id, name);
    }
    return { userNames, conversationNames };
  },
  historyPath: path.join(STATE_DIR, "slack-search-history.json"),
  // The history store's load (state-files.js row slack-search-history, readOnly).
  historyOptions: { backupDir: STATE_BACKUP_DIR, onStateProblem: stateProblems.onProblem },
  // Its expiry prune, "slack.search-expiry" (5.26): the plugin's own timers,
  // not a feature's, since either feature builds the service.
  timers: ctx.timers,
}, { askRouter: routes.askSlack, searchRouter: routes.messagesOrAsk, messagesRouter: routes.messages });

// Slack message timestamps are "<epoch seconds>.<microseconds>" strings.
// A deep link that opens the conversation in the Slack app (or web client).

const SLACK_NOTIFICATION_TERMINAL_ABSENCE_CODES = new Set([
  "channel_not_found",
  "channel_is_limited_access",
  "not_in_channel",
]);
const SLACK_NOTIFICATION_TERMINAL_THREAD_ABSENCE_CODES = new Set([
  "message_not_found",
  "thread_not_found",
]);

// These Slack verdicts are positive proof that the cached card can no longer
// be opened or read by this viewer. Transport/auth/rate failures remain
// fail-open, but retaining one of these forever would strand a stale card and
// make every recovery sweep retry a condition that cannot recover.
function slackNotificationIsTerminallyAbsent(error, endpoint = "conversation") {
  const code =
    (typeof error === "string" && error) ||
    error?.error ||
    error?.slackError ||
    error?.code ||
    null;
  const normalized = String(code || "");
  return (
    SLACK_NOTIFICATION_TERMINAL_ABSENCE_CODES.has(normalized) ||
    (endpoint === "replies" &&
      SLACK_NOTIFICATION_TERMINAL_THREAD_ABSENCE_CODES.has(normalized))
  );
}

function rotateSlackCandidates(items, capacity, kind) {
  if (capacity <= 0 || !items.length) return [];
  const offset =
    kind === "scan"
      ? slackNotif.offsets.scan
      : kind === "muted-enrich"
        ? slackNotif.offsets.mutedEnrich
        : kind === "direct-root"
          ? slackNotif.offsets.directRootRecovery
        : slackNotif.offsets.enrich;
  const start = offset % items.length;
  const count = Math.min(capacity, items.length);
  const selected = [];
  for (let i = 0; i < count; i += 1) selected.push(items[(start + i) % items.length]);
  const next = (start + count) % items.length;
  if (kind === "scan") slackNotif.offsets.scan = next;
  else if (kind === "muted-enrich") slackNotif.offsets.mutedEnrich = next;
  else if (kind === "direct-root") slackNotif.offsets.directRootRecovery = next;
  else slackNotif.offsets.enrich = next;
  return selected;
}

// Bounded reads are discovery windows, not snapshots. Pin conversations that
// already have a visible card (so they can be authoritatively rechecked), plus
// activity Socket Mode observed in the last few minutes. DMs keep their former
// priority; the remaining channel capacity rotates so a missed Socket event
// cannot strand one channel permanently outside the first 80.
function selectSlackConversationProbeCandidates(
  conversations,
  limit = SLACK_NOTIF_SCAN_CAP,
) {
  const cap = Math.max(0, Math.min(Number(limit) || 0, SLACK_NOTIF_SCAN_CAP));
  const visibleIds = new Set(
    (slackNotif.cache.data?.notifications || [])
      .map(slackNotificationConversationId)
      .filter(Boolean),
  );
  const recentCutoff = Date.now() / 1000 - 5 * 60;
  const recent = [];
  const visible = [];
  const direct = [];
  const discovery = [];
  for (const conversation of conversations) {
    const known = parseFloat(knownSlackConversationActivity(conversation.id, "0"));
    if (known >= recentCutoff) recent.push(conversation);
    else if (visibleIds.has(conversation.id)) visible.push(conversation);
    else if (conversation.is_im || conversation.is_mpim) direct.push(conversation);
    else discovery.push(conversation);
  }
  recent.sort(
    (left, right) =>
      parseFloat(knownSlackConversationActivity(right.id, "0")) -
      parseFloat(knownSlackConversationActivity(left.id, "0")),
  );
  const priority = [...recent, ...visible, ...direct];
  // Keep most of the window deterministic for visible/direct traffic, while
  // reserving a rotating quarter so even an overflow of >80 priority items can
  // never strand candidate 81 forever.
  const fixedCount = Math.min(priority.length, Math.floor(cap * 0.75));
  const fixed = priority.slice(0, fixedCount);
  return [
    ...fixed,
    ...rotateSlackCandidates(
      [...priority.slice(fixedCount), ...discovery],
      cap - fixed.length,
      "scan",
    ),
  ];
}

function selectSlackConversationEnrichCandidates(
  candidates,
  limit = SLACK_NOTIF_ENRICH_CAP,
) {
  const cap = Math.max(0, Math.min(Number(limit) || 0, SLACK_NOTIF_ENRICH_CAP));
  const recentCutoff = Date.now() / 1000 - 5 * 60;
  const visibleIds = new Set(
    (slackNotif.cache.data?.notifications || [])
      .map(slackNotificationConversationId)
      .filter(Boolean),
  );
  const urgent = [];
  const discovery = [];
  const mutedDiscovery = [];
  for (const item of candidates) {
    const isDirect =
      item.info.is_im === true || item.base.is_im === true ||
      item.info.is_mpim === true || item.base.is_mpim === true;
    // A muted channel can never build a conversation card, but an occasional
    // low-priority slot still learns its activity for the Messages/search
    // indexes. It must never crowd out the actionable window.
    const muted = !isDirect && slackChannelNotifyLevel(item.info.id) === "muted";
    if (muted) mutedDiscovery.push(item);
    else if (isDirect || visibleIds.has(item.info.id) || (item.recency || 0) >= recentCutoff) {
      urgent.push(item);
    }
    else discovery.push(item);
  }
  urgent.sort((a, b) => (b.recency || 0) - (a.recency || 0));
  const fixedCount = Math.min(urgent.length, Math.floor(cap * 0.75));
  const fixed = urgent.slice(0, fixedCount);
  const remaining = cap - fixed.length;
  const mutedReserve = mutedDiscovery.length && remaining ? 1 : 0;
  const rotating = rotateSlackCandidates(
    [...urgent.slice(fixedCount), ...discovery],
    remaining - mutedReserve,
    "enrich",
  );
  const muted = rotateSlackCandidates(
    mutedDiscovery,
    remaining - rotating.length,
    "muted-enrich",
  );
  return [...fixed, ...rotating, ...muted];
}

// The conversations the signed-in user belongs to (channels, private channels,
// group DMs, and DMs), paged up to a bound. Throws with `slackError` set on an
// API-level failure (e.g. missing_scope) so the caller can surface it.
async function slackListConversations(
  token,
  { priority = "background", signal } = {},
) {
  const out = [];
  let cursor;
  for (let page = 0; page < SLACK_NOTIF_LIST_PAGES && !signal?.aborted; page++) {
    const resp = await slackApiGet(
      "users.conversations",
      token,
      {
        types: "public_channel,private_channel,mpim,im",
        exclude_archived: true,
        limit: 200,
        cursor: cursor || undefined,
      },
      { priority, signal },
    );
    if (!resp.ok) {
      // The notification lane's own ok:false-payload → Error bridge (not the
      // transport). Read the transport's non-enumerable payload decorations and
      // re-emit them on the error as the canonical .method/.cooldownKey the
      // read-failure classifier consumes; the Slack error code rides slackError.
      const error = new Error(resp.error || "users.conversations failed");
      error.slackError = resp.error;
      if (resp.retryAfterMs) error.retryAfterMs = resp.retryAfterMs;
      error.method = resp.slackMethod || "users.conversations";
      error.cooldownKey = resp.slackCooldownKey;
      throw error;
    }
    for (const conversation of resp.channels || []) {
      if (conversation?.id) out.push(conversation);
    }
    cursor = resp.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  // `complete` is true only when pagination fully drained without an abort — i.e.
  // `out` is the viewer's ENTIRE membership. The Socket membership gate trusts
  // absence-means-non-member only for a complete list, so a run truncated at the
  // page cap (a >1000-channel account) or aborted mid-scan never establishes the
  // suppression set (it fails open instead of silencing a real member channel).
  out.complete = !cursor && !signal?.aborted;
  return out;
}

// System/noise message subtypes that shouldn't count as a notification.

// Both now delegate to the shared slackDirectory. The identity-currency check the
// old bodies did inline is passed as ctx.identityIsCurrent so a late resolve
// after an identity change still refuses to write the next identity's cache.
async function slackResolveUserName(
  identity,
  userId,
  { priority = "background", signal } = {},
) {
  return slackDirectory.resolveUserName(userId, {
    token: identity?.token,
    priority,
    signal,
    identityIsCurrent: () => slackNotificationIdentityIsCurrent(identity),
  });
}

async function slackResolveUserGroups(
  identity,
  raw,
  { priority = "background", signal } = {},
) {
  // Returns id -> { handle, name }; slackDisplayText's displayUserGroup accepts
  // either that object or a bare handle string, so the decode path is unchanged.
  return slackDirectory.resolveUserGroups(slackReferencedUserGroupIds(raw), {
    token: identity?.token,
    priority,
    signal,
    identityIsCurrent: () => slackNotificationIdentityIsCurrent(identity),
  });
}

// Thread roots can appear in an ordinary history page even though their newest
// reply is absent from that timeline. Preserve just the ownership facts the
// notification sweep needs; the thread probe below remains the authority for
// the unread tail and its card.
function slackHistoryThreadRoots(messages, myId) {
  return (Array.isArray(messages) ? messages : []).flatMap((message) => {
    const rootTs = typeof message?.ts === "string" ? message.ts : "";
    const parentTs = typeof message?.thread_ts === "string" ? message.thread_ts : "";
    const latestReplyTs = typeof message?.latest_reply === "string"
      ? message.latest_reply
      : "";
    // A root is either unadorned (the usual history shape) or self-parented.
    // Never mistake a thread-broadcast reply for a root merely because it is
    // conversation-visible.
    if (
      !isSlackTimestamp(rootTs) ||
      !isSlackTimestamp(latestReplyTs) ||
      (parentTs && parentTs !== rootTs)
    ) {
      return [];
    }
    return [{
      threadTs: rootTs,
      latestReplyTs,
      participantHint: Boolean(
        myId &&
          (message.user === myId ||
            (Array.isArray(message.reply_users) && message.reply_users.includes(myId)) ||
            slackReferencedUserIds(message).includes(myId)),
      ),
      ...(typeof message.subscribed === "boolean"
        ? { subscribedHint: message.subscribed }
        : {}),
      // A subscribed parent also carries the viewer's own thread cursor
      // (`last_read`, verified on a live channel parent 2026-10-22); channel
      // thread discovery skips a root whose newest reply is already read there.
      ...(isSlackTimestamp(message.last_read)
        ? { lastReadHint: message.last_read }
        : {}),
    }];
  });
}

// A reply in the unread history page names its own parent even when Slack has
// omitted that parent from both the page and conversations.info.latest. Keep
// the same compact ownership fact as a root carrying latest_reply so the
// bounded replies probe can build the thread card without another history read.
function slackThreadOwnershipFromReply(message, myId) {
  const replyTs = typeof message?.ts === "string" ? message.ts : "";
  const threadTs = typeof message?.thread_ts === "string" ? message.thread_ts : "";
  if (
    !isSlackTimestamp(replyTs) ||
    !isSlackTimestamp(threadTs) ||
    replyTs === threadTs
  ) {
    return null;
  }
  return {
    threadTs,
    latestReplyTs: replyTs,
    participantHint: Boolean(
      myId &&
        (message.user === myId || slackReferencedUserIds(message).includes(myId)),
    ),
  };
}

// The unread slice of a conversation: messages newer than `lastRead`, used to
// count real unread messages, count @-mentions of the signed-in user (personal
// and channel-wide separately), and grab the newest message text for the inline
// preview — plus the newest *mentioning* message, which is what a mention-gated
// channel card should preview. Best-effort — on any failure the card just falls
// back to whatever conversations.info already gave us.
async function slackUnreadSlice(
  token,
  channelId,
  lastRead,
  myId,
  { priority = "background", signal } = {},
) {
  const empty = {
    unreadCount: 0,
    mentionCount: 0,
    broadcastCount: 0,
    observedNewestTs: null,
    newestText: "",
    newestBlocks: null,
    newestTs: null,
    newestMentionText: "",
    newestMentionBlocks: null,
    newestMentionTs: null,
    threadReplies: [],
    // Compact ownership facts for roots and ordinary replies history exposes.
    // DMs are the important case: conversations.info can name a reply as
    // `latest` without preserving its `thread_ts`, while either a root carries
    // `latest_reply` or the reply itself names the parent here.
    threadRoots: [],
    truncated: false,
  };
  try {
    const hist = await slackApiGet(
      "conversations.history",
      token,
      {
        channel: channelId,
        oldest: lastRead || undefined,
        inclusive: false,
        limit: 50,
      },
      { priority, signal },
    );
    if (!hist.ok || !Array.isArray(hist.messages)) {
      return {
        ...empty,
        readFailure: slackReadFailure(
          "conversations.history",
          hist.error ? hist : "invalid_response",
        ),
      };
    }
    // history is newest-first; keep only genuine unread messages from others.
    const unreadMessages = hist.messages.filter((message) => {
      if (lastRead && parseFloat(message.ts) <= parseFloat(lastRead)) return false;
      if (myId && message.user === myId) return false; // my own messages aren't notifications
      if (message.subtype && SLACK_NOISE_SUBTYPES.has(message.subtype)) return false;
      return true;
    });
    const threadReplies = unreadMessages.filter(
      (message) => !slackMessageIsConversationVisible(message),
    );
    const threadRoots = [
      ...slackHistoryThreadRoots(hist.messages, myId),
      ...threadReplies
        .map((message) => slackThreadOwnershipFromReply(message, myId))
        .filter(Boolean),
    ];
    const mentionsMe = (message) =>
      Boolean(myId && slackReferencedUserIds(message).includes(myId));
    const broadcasts = (message) => slackReferencesBroadcast(message);
    const mentionCount = unreadMessages.filter(mentionsMe).length;
    const broadcastCount = unreadMessages.filter(
      (message) => !mentionsMe(message) && broadcasts(message),
    ).length;
    const newest = unreadMessages[0] || null;
    const newestMention = unreadMessages.find(
      (message) => mentionsMe(message) || broadcasts(message),
    ) || null;
    return {
      unreadCount: unreadMessages.length,
      mentionCount,
      broadcastCount,
      // Keep this separate from `newestTs`: the notification preview excludes
      // our own/noise messages, but the Messages activity index needs the real
      // newest channel-visible timestamp from the page Slack just returned.
      observedNewestTs: hist.messages[0]?.ts || null,
      newestText: newest?.text || "",
      newestBlocks: Array.isArray(newest?.blocks) ? newest.blocks : null,
      newestTs: newest?.ts || null,
      newestMentionText: newestMention?.text || "",
      newestMentionBlocks: Array.isArray(newestMention?.blocks) ? newestMention.blocks : null,
      newestMentionTs: newestMention?.ts || null,
      threadReplies,
      threadRoots,
      truncated:
        hist.has_more === true ||
        Boolean(String(hist.response_metadata?.next_cursor || "").trim()),
    };
  } catch (error) {
    return { ...empty, readFailure: slackReadFailure("conversations.history", error) };
  }
}

// Slack message text carries raw markup (<@U…>, <#C…|name>, <!here>,
// <url|label>). Decode the common tokens so previews read the way Slack renders
// them — mention-gated cards in particular always contain an <@id> token. User
// ids resolve through the cached lookup, bounded so one preview can't fan out.
async function slackDecodeText(
  identity,
  text,
  _myId,
  blocks = null,
  { priority = "background", signal } = {},
) {
  if (!text && !blocks) return "";
  const raw = { text: text || "", blocks: Array.isArray(blocks) ? blocks : [] };
  const userNames = new Map();
  const ids = slackReferencedUserIds(raw).slice(0, 12);
  const [, userGroupNames] = await Promise.all([
    mapLimit(ids, 4, async (id) => {
      const name = await slackResolveUserName(identity, id, { priority, signal });
      if (name) userNames.set(id, name);
    }, { signal }),
    slackResolveUserGroups(identity, raw, { priority, signal }),
  ]);
  return slackDisplayText(raw, { userNames, userGroupNames });
}

// Archives permalink that opens the thread pane directly (both web and the
// desktop app, which intercepts archives links). focusTs picks the message
// highlighted inside the thread.

// Build cards for tracked threads with unread replies. The thread parent —
// fetched with a user token via conversations.replies limit:1 — carries the
// THREAD-level read state (`subscribed`, `last_read`, `latest_reply`): the
// same signal behind Slack's own Threads-view badge. Slack-subscribed and
// app-followed threads notify on every reply; a direct @mention also notifies
// when Slack's subscription flag is absent or briefly stale.

// Cheap read-detection between full sweeps: re-probe just the conversations
// behind currently-cached cards (one conversations.info each, never the full
// sweep) and drop any the user has READ in Slack since — last_read caught up
// to the card's newest activity. Slack has no Events-API push for read
// cursors (channel_marked & co. are legacy-RTM-only), so without this a card
// already read in the Slack app lingers until the sweep cache expires. A
// floor keeps tab-refocus bursts to at most one probe round per few seconds.
// The recovery tick also runs it on the server's own clock, at most once per
// SLACK_NOTIF_REVALIDATE_MS since the last check of any kind, so a read on
// another device clears here without a tab returning to focus.
slackNotif.timing.revalidatedAt = 0;
const SLACK_REVALIDATE_FLOOR_MS = readRow("slack.notif.revalidateFloorMs");
const SLACK_NOTIF_REVALIDATE_MS = readRow("slack.notif.revalidateMs");

slackNotif.refresh.promise = null;
slackNotif.refresh.pending = false;
slackNotif.refresh.pendingBroadcast = false;
slackNotif.refresh.pendingReason = null;
slackNotif.refresh.pendingReadOptions = null;
slackNotif.recovery.timer = null;
slackNotif.recovery.interval = null;
slackNotif.recovery.attempts = 0;
slackNotif.recovery.pausedForTest = false;
slackNotif.recovery.testSchedule = null;
slackNotif.timing.lastAttemptAt = 0;
slackNotif.timing.lastSuccessAt = 0;
slackNotif.timing.lastFullSuccessAt = 0;
slackNotif.recovery.lastSocketRecycleGeneration = -1;
// Retry scheduling may wait for the longest method cooldown involved in the
// failed pass. This is deliberately NOT an entry gate: a Socket event can still
// run all unaffected Slack methods immediately while only the throttled method
// fails fast from its own cooldown map.
slackNotif.recovery.notBefore = 0;

// The ONE reset entry point for the reader's mutable state, consolidating the
// four blocks that used to live scattered across server.js. Each scope is the
// EXACT field list of the block it replaces — do not shrink it (the "owner"
// list is load-bearing for the identity fence). "identity" is the one
// logic-bearing scope: it computes `adoptLegacyThreads` off the PRIOR identity
// key, so it must run before that key is overwritten — the caller passes the
// freshly-computed key as `opts.next`.
function resetSlackNotif(scope, opts = {}) {
  switch (scope) {
    case "timing":
      slackNotif.recovery.attempts = 0;
      slackNotif.timing.lastAttemptAt = 0;
      slackNotif.timing.lastSuccessAt = 0;
      slackNotif.timing.lastFullSuccessAt = 0;
      slackNotif.recovery.notBefore = 0;
      slackNotif.timing.revalidatedAt = 0;
      if (slackNotif.recovery.timer) {
        clearTimeout(slackNotif.recovery.timer);
        slackNotif.recovery.timer = null;
      }
      return;
    case "owner":
      // Source-local ids, read watermarks, levels, and followed roots all carry
      // the old viewer's semantics. Forget them atomically before the new owner
      // can ingest an identical channel id/timestamp; `resolved-upstream` would be
      // a one-way state and incorrectly suppress that new owner's card. A
      // Disconnect passes {forget: false}: its purgeSource drops the cards whole.
      if (opts.forget !== false) notificationStore?.forgetSource("slack", "identity-changed");
      slackNotif.durable.dismissed = {};
      slackNotif.durable.channels = {};
      slackNotif.durable.threadSubscriptions = {};
      slackNotif.durable.lastGood = null;
      slackNotif.members = { identityKey: null, ids: new Set() };
      slackNotif.quarantinedIds = new Set();
      invalidateSlackNotificationCache({ preserve: false });
      resetSlackNotif("timing");
      // The file's unknown top-level keys (a newer version's) may be the old
      // viewer's too: the save below drops them.
      slackNotifStateStore.forgetUnknown();
      saveSlackNotifState();
      return;
    case "test-pause":
      // The recovery tick's cancel (its every() handle; null while stopped).
      slackNotif.recovery.interval?.();
      slackNotif.recovery.interval = null;
      clearTimeout(slackNotif.recovery.timer);
      slackNotif.recovery.timer = null;
      slackNotif.refresh.pending = false;
      slackNotif.refresh.pendingBroadcast = false;
      slackNotif.refresh.pendingReason = null;
      slackNotif.refresh.pendingReadOptions = null;
      slackNotif.recovery.attempts = 0;
      slackNotif.recovery.notBefore = 0;
      slackNotif.recovery.pausedForTest = true;
      slackNotif.recovery.testSchedule = null;
      slackNotif.recovery.needsReadyCatchup = false;
      return;
    case "identity": {
      const { next } = opts;
      const adoptLegacyThreads = Boolean(
        next &&
          !slackNotif.durable.activityIdentityKey &&
          slackNotif.durable.awaitingIdentityAdoption,
      );
      slackNotif.durable.activityIdentityKey = next;
      slackNotif.durable.conversationActivity = {};
      slackNotif.members = { identityKey: null, ids: new Set() };
      slackNotif.threadRevalidationScans.clear();
      slackNotif.activity.events.clear();
      slackSocketSupervisor.setActivityBaseline(new Map());
      if (adoptLegacyThreads) pruneSlackThreads();
      else slackNotif.durable.threads = {};
      slackNotif.durable.awaitingIdentityAdoption = false;
      slackNotif.offsets.threadWeakProbe = 0;
      slackNotif.offsets.threadUnsubscribedProbe = 0;
      slackNotif.offsets.threadPriorityProbe = 0;
      slackNotif.offsets.threadPreferredProbe = 0;
      slackNotif.offsets.messagesThreadIndex = slackMessagesThreadIndexOffsets();
      slackNotif.pendingChannelThreads.clear();
      slackNotif.directThreadReads.clear();
      slackNotif.offsets.directRootRecovery = 0;
      // Re-seed followed threads into the (now cleared) discovery registry so an
      // identity (re)establish keeps probing them. Subscriptions are durable and
      // not identity-scoped, so any that belong to another workspace never match.
      if (next) seedFollowedSlackThreads();
      saveSlackNotifState();
      return;
    }
    default:
      throw new Error(`resetSlackNotif: unknown scope "${scope}"`);
  }
}

// A bounded Slack read is an observation, never an authoritative snapshot: the
// scan/enrich/thread windows deliberately omit candidates and individual calls
// can fail. New observations win by id; old cards survive until a targeted
// revalidation, dismissal watermark, or level change positively proves they no
// longer belong. This is the cache-side counterpart to the unified store's
// discover-only reconcile invariant.

// A durable lastGood snapshot is enough until Socket Mode is up. Boot used to
// treat lastFullSuccessAt===0 as "full due" and fire the 80-scan while the
// socket was still connecting (the 107s restart storm).

routes.notifications.get("/api/slack/notifications", async (req, res) => {
  // The Socket target lane commits its exact card to this identity-tagged cache
  // before it ingests the unified banner and emits `slack-changed`. That push
  // path can therefore read a complete current snapshot immediately, even when
  // an unrelated workspace-wide correctness sweep (or an older widget poll) is
  // still in flight. A cache-only request never starts or joins upstream work:
  // if no identity-current snapshot exists, fail promptly so a later genuine
  // Socket target cannot get coalesced behind that broad read in the browser.
  // Ordinary reads retain their existing blocking freshness contract.
  if (!integrationEnabled("slack")) {
    // Turned off (2.9b): no read, cached or not; the fields an old widget
    // reads, as an unconfigured Slack answers them.
    const dnd = notifDndConfig.sourceDndState("slack");
    res.json({
      configured: false,
      disabled: true,
      error: null,
      dnd: dnd.enabled,
      dndEpoch: dnd.epoch,
      dndRevision: dnd.revision,
      dndSuppressedThrough: dnd.suppressedThrough,
      realtime: false,
      workspaceUrl: "https://app.slack.com",
      appUrl: "slack://open",
      directCount: 0,
      notifications: [],
      channels: [],
    });
    return;
  }
  let result;
  if (req.query.cached === "1") {
    result =
      slackNotif.cache.data &&
      slackNotificationResultIsCurrent(slackNotif.cache.data)
        ? slackNotif.cache.data
        : null;
    if (!result) {
      res.status(409).json({ ok: false, code: "snapshot_not_ready", error: "Slack notification snapshot is not ready." });
      return;
    }
  } else {
    // A new credential/owner has no safe union to merge a small observation
    // into. Its first read must reconstruct broadly regardless of the prior
    // identity's process-global cadence (which resetSlackNotif("timing") also
    // clears on known transitions).
    const socketDown =
      slackRealtimeConfigured() &&
      !currentSlackSocketObservation().ready;
    const fullDue = slackReader.fullRefreshDue({ socketDown });
    result = await slackReader.ensureFresh({
      reason: "http",
      readOptions: fullDue
        ? {}
        : socketDown
          ? {
              scanCap: SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
              enrichCap: SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
              threadProbeCap: SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
              limited: true,
            }
          : {
              scanCap: SLACK_NOTIF_ROUTINE_SCAN_CAP,
              enrichCap: SLACK_NOTIF_ROUTINE_ENRICH_CAP,
              threadProbeCap: SLACK_NOTIF_ROUTINE_THREAD_CAP,
              limited: true,
            },
    });
  }
  const notifications = (result.notifications || [])
    // Hidden only while there's nothing newer than what was dismissed.
    .filter(slackNotificationSurvivesDismissWatermark)
    // A cached push can race a local mute/unfollow that deliberately preserved
    // broad-read observations. Re-apply current local policy at response time so
    // the fast path cannot resurrect a card the user just silenced.
    .filter(slackNotificationSurvivesCurrentLevel)
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  // The DM/mention count is computed AFTER dismissal so the badge stays honest.
  const directCount = notifications.filter((n) => n.direct).length;
  const dnd = notifDndConfig.sourceDndState("slack");
  res.json({
    configured: !!result.configured,
    error: result.error || null,
    dnd: dnd.enabled,
    dndEpoch: dnd.epoch,
    dndRevision: dnd.revision,
    dndSuppressedThrough: dnd.suppressedThrough,
    // Whether real-time Socket Mode push is live (vs. plain polling). Lets the
    // widget show the connection mode and stop relying on the slow poll.
    realtime: !!currentSlackSocketObservation().ready,
    workspaceUrl: result.workspaceUrl || "https://app.slack.com",
    appUrl: result.appUrl || "slack://open",
    directCount,
    notifications,
    // The demoted channels, so the dropdown can list them with an undo even when
    // they have no current cards — load-bearing for a muted channel, which
    // produces no card at all and would otherwise be unreachable from here.
    channels: Object.entries(slackNotif.durable.channels).map(([id, entry]) => ({
      id,
      name: entry?.name || "",
      level: slackChannelNotifyLevel(id),
    })),
  });
});

if (NOTIF_TEST) {
  // Probe-only controls/observability. No ids, params, message bodies, URLs, or
  // credential fingerprints are returned; production never registers these.
  app.get("/api/slack/_test/telemetry", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      summaries: slackTelemetryRecent,
      policy: {
        healthyRotationMs: SLACK_NOTIF_SERVER_REFRESH_MS,
        fullRefreshMs: SLACK_NOTIF_FULL_REFRESH_MS,
        socketDownRotationMs: SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS,
        healthyCaps: {
          scan: SLACK_NOTIF_ROUTINE_SCAN_CAP,
          enrich: SLACK_NOTIF_ROUTINE_ENRICH_CAP,
          threads: SLACK_NOTIF_ROUTINE_THREAD_CAP,
        },
        socketDownCaps: {
          scan: SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
          enrich: SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
          threads: SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
        },
      },
    });
  });

  routes.notifications.post("/api/slack/_test/refresh", async (req, res) => {
    const mode = req.body?.mode;
    const readOptions = mode === "full" || mode === "cache"
      ? {}
      : mode === "outage"
        ? {
            scanCap: SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
            enrichCap: SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
            threadProbeCap: SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
            limited: true,
          }
        : mode === "routine"
          ? {
              scanCap: SLACK_NOTIF_ROUTINE_SCAN_CAP,
              enrichCap: SLACK_NOTIF_ROUTINE_ENRICH_CAP,
              threadProbeCap: SLACK_NOTIF_ROUTINE_THREAD_CAP,
              limited: true,
            }
          : null;
    if (!readOptions) {
      res.status(400).json({ ok: false, code: "invalid_request", error: "mode must be full, routine, outage, or cache" });
      return;
    }
    const result = await slackReader.ensureFresh({
      force: mode !== "cache",
      reason: `test-${mode}`,
      broadcast: true,
      queueIfBusy: true,
      readOptions,
      deadlineMs: Number(req.body?.timeoutMs) || null,
    });
    res.json({
      ok: !result?.error,
      configured: result?.configured === true,
      notifications: result?.notifications?.length || 0,
    });
  });

  routes.notifications.post("/api/slack/_test/age-refresh-floor", (_req, res) => {
    // Make the periodic cadence due without changing the cached cards or the
    // most recent attempt marker. This pins the distinction between a broad
    // attempt and a broad SUCCESS: a failed attempt must not satisfy the floor.
    slackNotif.timing.lastAttemptAt = 0;
    slackNotif.timing.lastSuccessAt = 0;
    slackNotif.timing.lastFullSuccessAt = 0;
    slackNotif.cache.at = 0;
    res.json({ ok: true });
  });

  routes.notifications.post("/api/slack/_test/pause-recovery", (_req, res) => {
    resetSlackNotif("test-pause");
    res.json({ ok: true });
  });

  routes.notifications.post("/api/slack/_test/reset-recovery", (_req, res) => {
    // Isolate one real-timer scheduling scenario without disabling the timer
    // path the scenario is meant to exercise.
    clearTimeout(slackNotif.recovery.timer);
    slackNotif.recovery.timer = null;
    slackNotif.recovery.attempts = 0;
    slackNotif.recovery.notBefore = 0;
    slackNotif.recovery.pausedForTest = false;
    slackNotif.recovery.testSchedule = null;
    res.json({ ok: true });
  });

  routes.notifications.get("/api/slack/_test/recovery-state", (_req, res) => {
    res.json({
      attempts: slackNotif.recovery.attempts,
      scheduled: slackNotif.recovery.testSchedule,
      lastFullSuccessAt: slackNotif.timing.lastFullSuccessAt || 0,
      lastSuccessAt: slackNotif.timing.lastSuccessAt || 0,
    });
  });

  app.post("/api/slack/_test/non-ok-body", async (req, res) => {
    const timeoutMs = Math.max(1, Number(req.body?.timeoutMs) || 250);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const error = new Error("Test Slack body deadline elapsed.");
      error.name = "TimeoutError";
      controller.abort(error);
    }, timeoutMs);
    timer.unref?.();
    try {
      await slackApiGet("auth.test", slackUserToken(), {}, {
        priority: "interactive",
        signal: controller.signal,
      });
      res.json({ ok: true, status: 200 });
    } catch (error) {
      res.json({
        ok: false,
        status: Number(error?.status) || 0,
        retryAfterMs: Number(error?.retryAfterMs) || 0,
      });
    } finally {
      clearTimeout(timer);
    }
  });

  routes.notifications.post("/api/slack/_test/paced-failure", (_req, res) => {
    const method = "conversations.info";
    const cooldownKey = slackCooldowns.methodKey(
      method,
      slackUserToken(),
    );
    const before = slackCooldowns.active(cooldownKey);
    const failure = slackReadFailure("test-paced", {
      code: "slack_paced",
      status: 429,
      paced: true,
      retryAfterMs: 30_000,
      slackMethod: method,
      slackCooldownKey: cooldownKey,
    });
    slackReader.noteCooldown(failure);
    noteSlackApiTelemetry(method, {
      status: 429,
      paced: true,
      rateLimited: false,
      pacerWaitMs: 1,
    });
    const after = slackCooldowns.active(cooldownKey);
    res.json({
      paced: failure.paced === true,
      cooldownCreated: !before && Boolean(after),
    });
  });
}

// --- Slack message browser ---------------------------------------------------
// These routes are deliberately separate from /api/slack/notifications. They
// read only the channel or thread a user asked to open, cache that small view in
// memory, and return normalized text-first data for a future custom layout.
const SLACK_MESSAGE_DEFAULT_LIMIT = 50;
const SLACK_MESSAGE_MAX_LIMIT = 200;
// A whole-thread Wake fingerprint must be complete: old-reply edits/reactions
// can occur on any page. Five 200-message pages keep one authoritative read
// bounded; larger threads are rejected instead of silently hashing a prefix.
const SLACK_WAKE_THREAD_MAX_PAGES = 5;
const SLACK_MESSAGE_MAX_TEXT_CHARS = 40_000;
const SLACK_MESSAGE_FILE_UPLOAD_MULTIPART_OVERHEAD_BYTES = 128 * 1024;
const SLACK_MESSAGE_FILE_UPLOAD_MAX_REQUEST_BYTES =
  SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES + SLACK_MESSAGE_FILE_UPLOAD_MULTIPART_OVERHEAD_BYTES;
const SLACK_MESSAGE_FILE_UPLOAD_MAX_CONCURRENCY = 2;
const SLACK_MESSAGE_FILE_UPLOAD_RETRY_AFTER_MS = 1_000;
let slackMessageFileUploadsActive = 0;
const SLACK_MESSAGE_PREVIEW_MAX_BYTES = SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES;
const SLACK_MESSAGE_PREVIEW_CACHE_SECONDS = 5 * 60;
const SLACK_MESSAGE_PREVIEW_MIME_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function slackMessageRequestError(
  message,
  { status = 400, code = "invalid_request", retryAfterMs = null } = {},
) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (Number.isFinite(retryAfterMs)) error.retryAfterMs = retryAfterMs;
  return error;
}

function slackMessageConversationId(value) {
  if (typeof value !== "string" || !isSlackIdShape(value)) {
    throw slackMessageRequestError("Provide a valid Slack conversation id.");
  }
  return value;
}

function slackMessageTimestamp(value) {
  if (!isSlackTimestamp(value)) {
    throw slackMessageRequestError("Provide a valid Slack message timestamp.");
  }
  return value;
}

function slackMessageWakeRef(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw slackMessageRequestError("Choose a Slack message or thread to watch.");
  }
  const conversationId = slackMessageConversationId(value.conversationId);
  let threadTs = value.threadTs == null || value.threadTs === ""
    ? null
    : slackMessageTimestamp(value.threadTs);
  const ts = value.ts == null || value.ts === ""
    ? null
    : slackMessageTimestamp(value.ts);
  // Neither ts nor threadTs = a whole-conversation watch (wake on the next new
  // top-level message in the channel/DM). Once illegal, now a first-class shape.
  if (threadTs && ts && threadTs === ts) threadTs = null;
  return { conversationId, threadTs, ts };
}

function slackMessageWakeTitle(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw slackMessageRequestError("Give this Wake a name.");
  }
  const title = value.replace(/\s+/g, " ").trim();
  if (title.length > 240) {
    throw slackMessageRequestError("Wake names must be at most 240 characters.");
  }
  return title;
}

function slackMessageWakeSleepAt(value) {
  if (value === undefined) return undefined;
  const sleepAt = Number(value);
  if (!Number.isFinite(sleepAt) || sleepAt <= Date.now()) {
    throw slackMessageRequestError("Choose a future sleep time.", {
      code: "invalid_sleep_at",
    });
  }
  return sleepAt;
}

function slackMessageWakeId(value) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    value.length > 512 ||
    /[\0\r\n]/.test(value)
  ) {
    throw slackMessageRequestError("Provide a valid Slack Wake id.");
  }
  return value;
}

function slackMessageFileId(value) {
  if (!isSlackFileId(value)) {
    throw slackMessageRequestError("Provide a valid Slack file id.");
  }
  return value;
}

function slackMessageMediaKey(value) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(value)
  ) {
    throw slackMessageRequestError("Provide the current Slack media key.");
  }
  return value;
}

function slackMessageCommandId(value) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(value)
  ) {
    throw slackMessageRequestError("Provide a command id for this Slack action.");
  }
  return value;
}

function slackMessageText(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw slackMessageRequestError("Message text is required.");
  }
  if (value.length > SLACK_MESSAGE_MAX_TEXT_CHARS) {
    throw slackMessageRequestError(
      `Message text must be at most ${SLACK_MESSAGE_MAX_TEXT_CHARS} characters.`,
    );
  }
  return value;
}

function slackMessageOptionalFileComment(value) {
  if (value == null || value === "" || (typeof value === "string" && !value.trim())) return null;
  if (typeof value !== "string") {
    throw slackMessageRequestError("File comment must be text.");
  }
  if (value.length > SLACK_MESSAGE_MAX_TEXT_CHARS) {
    throw slackMessageRequestError(
      `File comment must be at most ${SLACK_MESSAGE_MAX_TEXT_CHARS} characters.`,
    );
  }
  return value;
}

function slackMessageUploadFilename(value) {
  if (typeof value !== "string") {
    throw slackMessageRequestError("Provide a valid file name.");
  }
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
    throw slackMessageRequestError("Provide a valid file name.");
  }
  return filename;
}

function slackMessageOptionalThreadTs(value) {
  if (value == null) return null;
  return slackMessageTimestamp(value);
}

function slackMessageReplyBroadcast(value, threadTs) {
  if (value == null) return false;
  if (typeof value !== "boolean") {
    throw slackMessageRequestError("replyBroadcast must be true or false.");
  }
  if (value && !threadTs) {
    throw slackMessageRequestError("replyBroadcast requires a thread timestamp.");
  }
  return value;
}

function slackMessageReactionName(value) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    value.length > 128 ||
    !/^[a-z0-9_+-]+(?:::[a-z0-9-]+)?$/i.test(value)
  ) {
    throw slackMessageRequestError("Provide a valid Slack emoji name.");
  }
  return value.toLowerCase();
}

function slackMessageReactionAction(value) {
  if (value !== "add" && value !== "remove") {
    throw slackMessageRequestError("Reaction action must be 'add' or 'remove'.");
  }
  return value;
}

function slackMessagePostInput(req) {
  const conversationId = slackMessageConversationId(req.params.conversationId);
  const threadTs = slackMessageOptionalThreadTs(req.body?.threadTs);
  return {
    conversationId,
    text: slackMessageText(req.body?.text),
    threadTs,
    replyBroadcast: slackMessageReplyBroadcast(req.body?.replyBroadcast, threadTs),
    commandId: slackMessageCommandId(req.body?.commandId),
  };
}

function slackMessageUpdateInput(req) {
  return {
    conversationId: slackMessageConversationId(req.params.conversationId),
    ts: slackMessageTimestamp(req.body?.ts),
    text: slackMessageText(req.body?.text),
    commandId: slackMessageCommandId(req.body?.commandId),
  };
}

function requireTrustedSlackMessageFileUploadRequest(req) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  const fetchSite = req.headers["sec-fetch-site"];
  const remoteAddress = req.socket?.remoteAddress;
  let requestOrigin = null;
  let suppliedOrigin = null;
  try {
    const hostUrl = new URL(`http://${host}`);
    const originUrl = new URL(origin);
    if (
      typeof host !== "string" ||
      typeof origin !== "string" ||
      hostUrl.username ||
      hostUrl.password ||
      hostUrl.pathname !== "/" ||
      hostUrl.search ||
      hostUrl.hash ||
      !trustWall.hosts.has(host.toLowerCase()) ||
      origin !== originUrl.origin ||
      originUrl.protocol !== "http:"
    ) {
      throw new Error("untrusted origin");
    }
    requestOrigin = hostUrl.origin;
    suppliedOrigin = originUrl.origin;
  } catch {
    // Fall through to the single public rejection below. Never reflect a
    // caller-controlled Host or Origin value in the response.
  }
  if (
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress) ||
    !requestOrigin ||
    suppliedOrigin !== requestOrigin ||
    fetchSite !== "same-origin"
  ) {
    throw slackMessageRequestError(
      "Slack file uploads require a same-origin request from the local Scriptorium.",
      { status: 403, code: "cross_origin_request" },
    );
  }
}

function rejectOversizedSlackMessageFileUpload(req) {
  const contentLength = req.headers["content-length"];
  if (contentLength == null) return;
  if (
    typeof contentLength !== "string" ||
    !/^(?:0|[1-9]\d*)$/.test(contentLength) ||
    !Number.isSafeInteger(Number(contentLength))
  ) {
    throw slackMessageRequestError("Provide a valid Slack file upload length.", {
      code: "invalid_content_length",
    });
  }
  if (Number(contentLength) > SLACK_MESSAGE_FILE_UPLOAD_MAX_REQUEST_BYTES) {
    throw slackMessageRequestError("Slack file uploads are limited to 25 MiB.", {
      status: 413,
      code: "file_upload_too_large",
    });
  }
}

function acquireSlackMessageFileUpload() {
  if (slackMessageFileUploadsActive >= SLACK_MESSAGE_FILE_UPLOAD_MAX_CONCURRENCY) {
    throw slackMessageRequestError(
      "Two Slack file uploads are already in progress. Try again in a moment.",
      {
        status: 503,
        code: "file_upload_busy",
        retryAfterMs: SLACK_MESSAGE_FILE_UPLOAD_RETRY_AFTER_MS,
      },
    );
  }
  slackMessageFileUploadsActive += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slackMessageFileUploadsActive = Math.max(0, slackMessageFileUploadsActive - 1);
  };
}

async function slackMessageMultipartForm(req) {
  const contentType = req.headers["content-type"];
  if (
    typeof contentType !== "string" ||
    !/^multipart\/form-data\s*;/i.test(contentType) ||
    !/\bboundary=(?:"[^"]+"|[^;\s]+)/i.test(contentType)
  ) {
    throw slackMessageRequestError("Use multipart/form-data for Slack file uploads.");
  }

  const chunks = [];
  let totalBytes = 0;
  try {
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > SLACK_MESSAGE_FILE_UPLOAD_MAX_REQUEST_BYTES) {
        chunks.length = 0;
        const error = slackMessageRequestError("Slack file uploads are limited to 25 MiB.", {
          status: 413,
          code: "file_upload_too_large",
        });
        // A chunked or dishonest request has crossed the hard cap. Destroy it
        // immediately instead of continuing to drain an attacker-controlled
        // stream; the ordinary browser path is rejected earlier from its
        // Content-Length and receives the normal JSON 413.
        req.destroy(error);
        throw error;
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error?.code === "file_upload_too_large") throw error;
    throw slackMessageRequestError("Unable to read the Slack file upload.", {
      code: "invalid_multipart",
    });
  }

  try {
    const request = new Request("http://localhost/slack-file-upload", {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: Buffer.concat(chunks, totalBytes),
    });
    return await request.formData();
  } catch (error) {
    throw slackMessageRequestError("Provide a valid multipart Slack file upload.", {
      code: "invalid_multipart",
    });
  }
}

function slackMessageSingleFormValue(form, name, { optional = false } = {}) {
  const values = form.getAll(name);
  if (values.length === 0 && optional) return null;
  if (values.length !== 1 || typeof values[0] !== "string") {
    throw slackMessageRequestError(`Provide exactly one ${name} field.`);
  }
  return values[0];
}

async function slackMessageFileUploadInput(req) {
  const conversationId = slackMessageConversationId(req.params.conversationId);
  const form = await slackMessageMultipartForm(req);
  const allowedFields = new Set(["file", "text", "threadTs", "commandId"]);
  for (const key of form.keys()) {
    if (!allowedFields.has(key)) {
      throw slackMessageRequestError(`Unexpected multipart field: ${key}.`);
    }
  }

  const files = form.getAll("file");
  const file = files.length === 1 ? files[0] : null;
  if (
    !file ||
    typeof file !== "object" ||
    typeof file.arrayBuffer !== "function" ||
    typeof file.name !== "string"
  ) {
    throw slackMessageRequestError("Provide exactly one file.");
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0) {
    throw slackMessageRequestError("Choose a non-empty file to upload.");
  }
  if (file.size > SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES) {
    throw slackMessageRequestError("Slack file uploads are limited to 25 MiB.", {
      status: 413,
      code: "file_upload_too_large",
    });
  }

  const text = slackMessageSingleFormValue(form, "text", { optional: true });
  const threadTs = slackMessageSingleFormValue(form, "threadTs", { optional: true });
  const commandId = slackMessageSingleFormValue(form, "commandId");
  const filename = slackMessageUploadFilename(file.name);
  const normalizedText = slackMessageOptionalFileComment(text);
  const normalizedThreadTs = threadTs ? slackMessageTimestamp(threadTs) : null;
  const normalizedCommandId = slackMessageCommandId(commandId);
  let bytes;
  try {
    bytes = Buffer.from(await file.arrayBuffer());
  } catch {
    throw slackMessageRequestError("Unable to read the selected Slack file.", {
      code: "invalid_file",
    });
  }
  if (bytes.length !== file.size) {
    throw slackMessageRequestError("Slack file upload length changed while reading it.", {
      code: "invalid_file",
    });
  }

  return {
    conversationId,
    filename,
    bytes,
    text: normalizedText,
    threadTs: normalizedThreadTs,
    commandId: normalizedCommandId,
  };
}

function slackMessageReactionInput(req) {
  return {
    conversationId: slackMessageConversationId(req.body?.conversationId),
    ts: slackMessageTimestamp(req.body?.ts),
    name: slackMessageReactionName(req.body?.name),
    action: slackMessageReactionAction(req.body?.action),
    commandId: slackMessageCommandId(req.body?.commandId),
  };
}

function slackMessageReadInput(req) {
  const identityKey = typeof req.body?.identityKey === "string"
    ? req.body.identityKey.trim()
    : "";
  if (!/^[A-Z0-9]{1,128}:[A-Z0-9]{1,128}$/.test(identityKey)) {
    throw slackMessageRequestError("Refresh Messages before marking Slack as read.", {
      status: 409,
      code: "slack_identity_changed",
    });
  }
  return {
    conversationId: slackMessageConversationId(req.params.conversationId),
    throughTs: slackMessageTimestamp(req.body?.throughTs),
    threadTs:
      req.body?.threadTs == null || req.body.threadTs === ""
        ? null
        : slackMessageTimestamp(req.body.threadTs),
    identityKey,
  };
}

function slackMessageQueryOptions(query, { allowCached = false } = {}) {
  const rawLimit = query.limit;
  if (rawLimit != null && typeof rawLimit !== "string") {
    throw slackMessageRequestError("Provide a valid page limit.");
  }
  const limit = rawLimit == null || rawLimit === "" ? SLACK_MESSAGE_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > SLACK_MESSAGE_MAX_LIMIT) {
    throw slackMessageRequestError(`Limit must be an integer from 1 to ${SLACK_MESSAGE_MAX_LIMIT}.`);
  }
  const cursor = query.cursor;
  if (
    cursor != null &&
    (typeof cursor !== "string" || cursor.length > 2048 || /[\r\n]/.test(cursor))
  ) {
    throw slackMessageRequestError("Provide a valid Slack pagination cursor.");
  }
  const fresh = query.fresh;
  if (fresh != null && fresh !== "0" && fresh !== "1") {
    throw slackMessageRequestError("fresh must be 0 or 1.");
  }
  const cached = query.cached;
  if (cached != null && cached !== "0" && cached !== "1") {
    throw slackMessageRequestError("cached must be 0 or 1.");
  }
  if (cached === "1" && !allowCached) {
    throw slackMessageRequestError("cached reads are available only for message timelines.");
  }
  if (cached === "1" && fresh === "1") {
    throw slackMessageRequestError("cached and fresh cannot both be 1.");
  }
  return {
    limit,
    cursor: cursor || null,
    fresh: fresh === "1",
    cached: cached === "1",
  };
}

function requireSlackMessageToken() {
  if (slackUserToken()) return true;
  // Turned off (2.9b): the same 401 not_configured an unconfigured Slack
  // answers (what every widget already reads as "connect Slack"), marked.
  const disabled = !integrationEnabled("slack");
  const error = new Error(disabled ? integrationDisabledMessage("slack") : "Connect Slack before browsing messages.");
  error.status = 401;
  error.code = "not_configured";
  if (disabled) error.disabled = true;
  throw error;
}

function sendSlackMessageError(res, error) {
  // SlackApiError now exposes .slackError (a getter over .code), so this covers a
  // thrown SlackApiError without an instanceof check. Deliberately NOT `|| .code`:
  // a SlackMessageServiceError always has a local .code (e.g.
  // invalid_file_destination) that must stay a local 400 + its own message, not be
  // re-mapped as a Slack API error code.
  const slackCode = error?.slackError || null;
  // Slack commonly returns HTTP 200 with `{ok:false,error}`. Those API-level
  // errors still need an HTTP error response locally, so only trust a real
  // failing upstream status here and otherwise map its Slack error code below.
  let status = Number.isInteger(error?.status) && error.status >= 400 ? error.status : null;
  if (!status) {
    if (["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"].includes(slackCode)) {
      status = 401;
    } else if ([
      "missing_scope",
      "no_permission",
      "cant_update_message",
      "edit_window_closed",
      "restricted_action",
      "not_in_channel",
      "not_visible",
      "access_denied",
      "file_uploads_disabled",
      "file_uploads_except_images_disabled",
      "storage_limit_reached",
      "posting_to_channel_denied",
      "team_access_not_granted",
      "ekm_access_denied",
    ].includes(slackCode)) {
      status = 403;
    } else if (["file_upload_size_restricted", "snippet_too_large"].includes(slackCode)) {
      status = 413;
    } else if (slackCode === "file_type_not_allowed") {
      status = 415;
    } else if (["channel_not_found", "message_not_found", "thread_not_found", "file_not_found", "file_deleted"].includes(slackCode)) {
      status = 404;
    } else if (["invalid_cursor", "invalid_arguments", "invalid_arg_name", "invalid_ts_latest", "invalid_channel"].includes(slackCode)) {
      status = 400;
    } else if (["is_archived", "thread_locked", "restricted_action_thread_locked", "cannot_reply_to_message"].includes(slackCode)) {
      status = 409;
    } else if (["rate_limited", "ratelimited"].includes(slackCode)) {
      status = 429;
    } else {
      status = 502;
    }
  }
  const code = slackCode || error?.code || (status === 502 ? "slack_unavailable" : "request_failed");
  let message;
  if ((status === 400 && !slackCode) || (status === 401 && code === "not_configured")) {
    message = error.message;
  } else if (slackCode) {
    message = slackArgumentErrorMessage(error, slackCode) || slackErrorMessage(slackCode);
  } else if (["file_upload_busy", "wake_unwatch_persist_failed"].includes(code)) {
    message = error.message;
  } else if (status >= 500) {
    message = "Unable to reach Slack.";
  } else {
    message = error?.message || "Slack request failed.";
  }
  // The HTTP kit's envelope (4.5b): ok:false added; the status, code and text
  // as before (a Slack Web API error code passes through as the code).
  const body = { ok: false, code, error: message };
  if (error?.disabled === true) Object.assign(body, { configured: false, disabled: true });
  if (Number.isFinite(error?.retryAfterMs)) {
    body.retryAfterMs = error.retryAfterMs;
    res.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1_000))));
  }
  res.status(status).json(body);
}

// "Open in Slack": hand a slack:// deep link to the desktop app through
// LaunchServices (slack-desktop-link.js), so the click skips the browser's
// https redirect page and its "Open Slack.app?" prompt. Body: { conversationId?,
// ts?, threadTs?, fileId? }. The team comes from the server's own identity,
// read synchronously (the browser's fallback window.open must stay inside its
// click's user activation, so no auth.test here); never from the body. Any
// answer but { ok:true } makes the browser open the https permalink instead.
// JSON-only: a JSON POST always preflights, so another site can't fire it.
// The desktopOpen feature (the flag, macOS, the primary: the manifest's guard)
// opens the app; off, the route is the feature stub and the page opens the
// permalink. Off the primary the _LOG probe seam serves it anyway, recording
// only: it answers ok:true, so on the primary a stray line would swallow every
// click with no https fallback.
// The envelope (4.5b): jsonOnly() answers a body that is not JSON 415
// json-required, as does a JSON body that is not an object. The refusals the
// page reads as "open the permalink" stay 200 {ok: false} and gain a code:
// integration-disabled (Slack turned off, core's code for it), not_configured
// (no team), invalid_request (400, a bad target), and openSlackDesktopUrl's
// own (slack-desktop-link.js).
const desktopOpenLog = slackDesktopOpenLog({
  isPrimary: ctx.isPrimary, logPath: ctx.config.value("integrations.slackDesktopOpen.logPath"),
});
(desktopOpenLog ? app : app.feature("desktopOpen")).post("/api/slack/open", jsonOnly(), async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(415).json({ ok: false, code: "json-required", error: "Send the request as JSON." });
    return;
  }
  if (!integrationEnabled("slack")) {
    // The browser opens the https permalink instead.
    res.json({ ok: false, code: "integration-disabled", error: integrationDisabledMessage("slack") });
    return;
  }
  // Same precedence as the WAKE manager's getIdentity.
  const teamId =
    slackMessageStatusCache.data?.workspace?.id ||
    (slackUserToken() ? currentSlackActivityIdentity()?.teamId : null) ||
    null;
  const built = buildSlackDesktopUrl(body, teamId);
  if (built.error === "no-team") {
    res.json({ ok: false, code: "not_configured", error: "Slack isn't connected." });
    return;
  }
  if (built.error) {
    res.status(400).json({ ok: false, code: "invalid_request", error: built.error });
    return;
  }
  res.json(
    await openSlackDesktopUrl(built.url, {
      enabled: on("desktopOpen"),
      logPath: desktopOpenLog,
    }),
  );
});

app.get("/api/slack/messages/status", async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    // socketDelivery: the Socket Mode (or events relay) delivery counters +
    // silent-delivery detector state (slack-event-delivery.js) + `transport`
    // and, on the relay, its hello/replay stats; read-only, no ids, tokens,
    // URLs or content. An older server omits it; nothing in the browser
    // depends on it.
    // Turned off (2.9b): the token gate makes it the unconfigured shape.
    res.json({
      ...(await readSlackMessageStatus()),
      ...(!integrationEnabled("slack") && { configured: false, disabled: true }),
      socketDelivery: slackEventDeliverySnapshot(),
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

// A compact, credential-free browser contract for mention completion and
// workspace emoji rendering. Slack credentials remain server-side; the
// service bounds, normalizes, sorts, caches, and identity-binds each source.
routes.messagesOrAsk.get("/api/slack/messages/directory", async (_req, res) => {
  try {
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.getDirectory({}, transportContext),
    );
    res.set("Cache-Control", "no-store");
    res.json({
      users: result.users || [],
      userGroups: result.userGroups || [],
      customEmojis: result.customEmojis || [],
      truncated: result.truncated === true,
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

function slackMessagePreviewError(message, code, status) {
  return Object.assign(new Error(message), { code, status });
}

function slackMessagePreviewMimeType(response) {
  const value = response.headers.get("content-type") || "";
  return value.split(";", 1)[0].trim().toLowerCase();
}

function slackMessagePreviewByteLimit(maxBytes, isIdentityCurrent) {
  let bytes = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      // A Connect action can occur after response headers are committed. Stop
      // before forwarding the first byte from the former identity; pipeline()
      // then destroys both sides of the relay.
      if (!isIdentityCurrent()) {
        callback(
          slackMessagePreviewError(
            "Slack connection changed while this preview loaded. Refresh and try again.",
            "slack_identity_changed",
            409,
          ),
        );
        return;
      }
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(
          slackMessagePreviewError(
            "Slack file preview exceeded the local size limit.",
            "file_preview_too_large",
            413,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

function slackMessagePreviewEntityTag(value) {
  if (typeof value !== "string" || value.length > 1_024) return null;
  const tag = value.trim();
  return /^(?:W\/)?"[!#-~]*"$/.test(tag) ? tag : null;
}

function setSlackMessagePreviewCacheHeaders(res, entityTag) {
  const headers = {
    "Cache-Control": `private, max-age=${SLACK_MESSAGE_PREVIEW_CACHE_SECONDS}`,
    "Content-Disposition": "inline",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  };
  if (entityTag) headers.ETag = entityTag;
  res.set(headers);
}

// Resolve a Slack file by id, then relay a Slack-hosted raster preview
// (original bytes for safe images; generated thumbnail otherwise).
// The caller can neither choose the upstream URL nor observe the OAuth token.
// `mediaKey` is a credential-scoped browser-cache partition, not authentication.
routes.messages.get("/api/slack/messages/files/:fileId/preview", async (req, res) => {
  const abortController = new AbortController();
  const abortUpstream = () => {
    if (!res.writableEnded) abortController.abort();
  };
  req.once("aborted", abortUpstream);
  res.once("close", abortUpstream);

  try {
    const fileId = slackMessageFileId(req.params.fileId);
    const mediaKey = slackMessageMediaKey(req.query.key);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity(async (transportContext) => {
      if (slackMessageStatusCache.data?.mediaKey !== mediaKey) {
        throw slackMessagePreviewError(
          "Slack connection changed before this preview loaded. Refresh and try again.",
          "slack_media_key_changed",
          409,
        );
      }
      const resolved = await slackMessageService.getFileInfo(
        fileId,
        {},
        transportContext,
      );
      if (!resolved?.previewUrl) {
        throw slackMessagePreviewError(
          "This Slack file has no safe inline preview.",
          "file_preview_unavailable",
          404,
        );
      }
      if (
        slackUserToken() !== transportContext.token ||
        slackMessageStatusCache.data?.mediaKey !== mediaKey
      ) {
        throw slackMessagePreviewError(
          "Slack connection changed while this preview loaded. Refresh and try again.",
          "slack_identity_changed",
          409,
        );
      }
      const requestEntityTag = slackMessagePreviewEntityTag(
        req.headers["if-none-match"],
      );
      const upstream = await slackTransport.getRaw(resolved.previewUrl, transportContext.token, {
        isAllowedUrl: isAllowedSlackFileUrl,
        signal: abortController.signal,
        ifNoneMatch: requestEntityTag,
      });
      // A Connect action may replace the token while files.info or the byte
      // request is in flight. Do not return a thumbnail captured under the
      // identity that was just disconnected.
      if (
        slackUserToken() !== transportContext.token ||
        slackMessageStatusCache.data?.mediaKey !== mediaKey
      ) {
        await upstream.body?.cancel().catch(() => {});
        throw slackMessagePreviewError(
          "Slack connection changed while this preview loaded. Refresh and try again.",
          "slack_identity_changed",
          409,
        );
      }
      const upstreamEntityTag = slackMessagePreviewEntityTag(
        upstream.headers.get("etag"),
      );
      if (upstream.status === 304) {
        if (!requestEntityTag) {
          await upstream.body?.cancel().catch(() => {});
          throw slackMessagePreviewError(
            "Slack returned an invalid file-preview revalidation response.",
            "invalid_file_preview",
            502,
          );
        }
        await upstream.body?.cancel().catch(() => {});
        return {
          upstream: null,
          identityToken: transportContext.token,
          entityTag: upstreamEntityTag || requestEntityTag,
          notModified: true,
        };
      }
      return {
        upstream,
        identityToken: transportContext.token,
        entityTag: upstreamEntityTag,
        notModified: false,
      };
    });

    if (result.notModified) {
      if (
        slackUserToken() !== result.identityToken ||
        slackMessageStatusCache.data?.mediaKey !== mediaKey
      ) {
        throw slackMessagePreviewError(
          "Slack connection changed while this preview loaded. Refresh and try again.",
          "slack_identity_changed",
          409,
        );
      }
      res.status(304);
      setSlackMessagePreviewCacheHeaders(res, result.entityTag);
      res.end();
      return;
    }

    const mimeType = slackMessagePreviewMimeType(result.upstream);
    if (!SLACK_MESSAGE_PREVIEW_MIME_TYPES.has(mimeType)) {
      await result.upstream.body?.cancel().catch(() => {});
      throw slackMessagePreviewError(
        "Slack did not return a safe image preview for this file.",
        "invalid_file_preview",
        415,
      );
    }
    const contentLengthHeader = result.upstream.headers.get("content-length");
    const contentLength =
      contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())
        ? Number(contentLengthHeader)
        : null;
    if (contentLength !== null && contentLength > SLACK_MESSAGE_PREVIEW_MAX_BYTES) {
      await result.upstream.body?.cancel().catch(() => {});
      throw slackMessagePreviewError(
        "Slack file preview exceeded the local size limit.",
        "file_preview_too_large",
        413,
      );
    }
    if (!result.upstream.body) {
      throw slackMessagePreviewError(
        "Slack returned an empty file preview.",
        "invalid_file_preview",
        502,
      );
    }

    res.status(200);
    setSlackMessagePreviewCacheHeaders(res, result.entityTag);
    res.set("Content-Type", mimeType);
    await pipeline(
      Readable.fromWeb(result.upstream.body),
      slackMessagePreviewByteLimit(
        SLACK_MESSAGE_PREVIEW_MAX_BYTES,
        () =>
          slackUserToken() === result.identityToken &&
          slackMessageStatusCache.data?.mediaKey === mediaKey,
      ),
      res,
    );
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
    } else {
      sendSlackMessageError(res, error);
    }
  } finally {
    // Also releases the raw transport's combined-signal listeners after a
    // successful body, when neither the disconnect nor timeout path fired.
    abortController.abort();
    req.off("aborted", abortUpstream);
    res.off("close", abortUpstream);
  }
});

function slackThreadHintsFromMessage(message) {
  return {
    participantHint: message?.threadParticipantHint === true,
    ...(message?.threadSubscriptionKnown === true
      ? { subscribedHint: message?.threadSubscribed === true }
      : {}),
  };
}

function rememberSlackThreadRoot(conversationId, root, fallbackActivityTs = null) {
  if (!root?.ts || !(root.isThreadRoot || Number(root.replyCount) > 0)) return false;
  const activityTs = latestSlackMessageTs(root.latestReplyTs, fallbackActivityTs, root.ts);
  return registerSlackThread(
    conversationId,
    root.ts,
    activityTs,
    slackThreadHintsFromMessage(root),
  );
}

function harvestSlackThreadRoots(conversationId, messages) {
  let changed = false;
  for (const message of Array.isArray(messages) ? messages : []) {
    changed = rememberSlackThreadRoot(conversationId, message) || changed;
  }
  return changed;
}




function slackWakeMessageFingerprint(message) {
  if (!message || typeof message !== "object") return null;
  const reactions = (Array.isArray(message.reactions) ? message.reactions : [])
    .map((reaction) => ({
      name: reaction?.name || null,
      count: Number.isFinite(Number(reaction?.count)) ? Number(reaction.count) : 0,
      mine: reaction?.mine === true,
    }))
    .sort((left, right) => String(left.name).localeCompare(String(right.name)));
  const files = (Array.isArray(message.files) ? message.files : [])
    .map((file) => ({
      id: file?.id || null,
      name: file?.name || null,
      title: file?.title || null,
      mimeType: file?.mimeType || null,
      sizeBytes: Number.isFinite(Number(file?.sizeBytes)) ? Number(file.sizeBytes) : null,
      mode: file?.mode || null,
    }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
  return {
    ts: message.ts || null,
    threadTs: message.threadTs || null,
    // Keep the fingerprint bounded even when Slack returns a very large
    // message. The digest preserves edit detection without retaining the full
    // text in the persisted Wake watermark.
    textHash: createHash("sha256").update(String(message.text || "")).digest("base64url"),
    subtype: message.subtype || null,
    editedAt: message.editedAt || null,
    replyCount: Number.isFinite(Number(message.replyCount)) ? Number(message.replyCount) : 0,
    latestReplyTs: message.latestReplyTs || null,
    reactions,
    files,
  };
}

function slackWakeFingerprintForThreadRead(ref, pages) {
  const messagesByTs = new Map();
  let root = null;
  for (const page of pages) {
    if (page?.root?.ts) root = page.root;
    for (const message of Array.isArray(page?.messages) ? page.messages : []) {
      if (message?.ts) messagesByTs.set(message.ts, message);
    }
  }
  if (root?.ts) messagesByTs.set(root.ts, root);

  const exactReply = Boolean(ref.threadTs && ref.ts && ref.ts !== ref.threadTs);
  if (exactReply) {
    return {
      kind: "message",
      conversationId: ref.conversationId,
      threadTs: ref.threadTs,
      ts: ref.ts,
      message: slackWakeMessageFingerprint(messagesByTs.get(ref.ts)) || { missing: true },
    };
  }

  return {
    kind: ref.threadTs ? "thread" : "prospective-thread",
    conversationId: ref.conversationId,
    threadTs: ref.threadTs || ref.ts,
    root: slackWakeMessageFingerprint(root || messagesByTs.get(ref.threadTs || ref.ts)) || {
      missing: true,
    },
    messages: [...messagesByTs.values()]
      .sort((left, right) => compareSlackTimestamps(left.ts, right.ts))
      .map(slackWakeMessageFingerprint),
  };
}

function slackWakeFingerprintForConversationRead(ref, messages) {
  // A whole-conversation watch cares about ONE thing: has a new HUMAN top-level
  // message landed? The latest such ts is that signal — it advances on a new
  // message (and a new thread root) and is trim-immune. We must count the SAME
  // messages the Socket path fires on (normalizeSlackWakeObservation -> kind
  // "message"): plain top-level only. So skip anything with a subtype
  // (channel_join, bot_message, file shares, thread_broadcast) and skip replies
  // (threadTs set and != ts); conversations.history only returns top-level
  // entries + thread roots, but a broadcast reply can appear, so gate on both.
  // Content is deliberately NOT digested: an edit keeps the same ts and must not
  // resurface. (One residual edge: deleting the CURRENT newest human message
  // regresses latestTs, which the manager's equality compare treats as a change
  // and fires once — a rare, harmless one-shot for a snapshot fingerprint.)
  let latestTs = null;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message?.ts) continue;
    if (message.subtype) continue;
    if (message.threadTs && message.threadTs !== message.ts) continue;
    if (!latestTs || compareSlackTimestamps(message.ts, latestTs) > 0) latestTs = message.ts;
  }
  return { kind: "conversation", conversationId: ref.conversationId, latestTs };
}

async function probeSlackWakeConversation(ref, { reason }) {
  let history;
  try {
    history = await withSlackMessageIdentity(
      (transportContext) =>
        slackMessageService.getHistory(
          ref.conversationId,
          { fresh: true, limit: SLACK_MESSAGE_MAX_LIMIT },
          transportContext,
        ),
      { priority: "background" }, // wake proof: yields to interactive opens
    );
  } catch (error) {
    const code = error?.slackError || error?.code;
    if (["channel_not_found", "not_in_channel", "is_archived"].includes(code)) {
      if (reason === "watch") throw error;
      return { fingerprint: slackWakeMissingFingerprint(ref) };
    }
    throw error;
  }
  return { fingerprint: slackWakeFingerprintForConversationRead(ref, history?.messages) };
}

function slackWakeTargetPresent(ref, pages) {
  const wantedTs = ref.ts || ref.threadTs;
  return pages.some(
    (page) =>
      page?.root?.ts === wantedTs ||
      (Array.isArray(page?.messages) &&
        page.messages.some((message) => message?.ts === wantedTs)),
  );
}

function slackWakeMissingFingerprint(ref) {
  return {
    kind: "missing",
    conversationId: ref.conversationId,
    threadTs: ref.threadTs,
    ts: ref.ts,
  };
}

function slackWakeOverflowFingerprint(ref, pages) {
  // We cannot prove changes beyond the scan ceiling, but retaining a digest of
  // everything observed (including the root reply counters) means a rearmed
  // oversized watch still detects subsequent activity visible in that bounded
  // read instead of becoming permanently inert.
  const observedThreadRef = {
    conversationId: ref.conversationId,
    threadTs: ref.threadTs || ref.ts,
    ts: null,
  };
  const observedDigest = createHash("sha256")
    // Overflow always hashes the whole observed prefix. In particular, an
    // exact reply that disappeared must not collapse this to `{missing:true}`.
    .update(JSON.stringify(slackWakeFingerprintForThreadRead(observedThreadRef, pages)))
    .digest("base64url");
  return {
    kind: "overflow",
    code: "slack_wake_thread_too_large",
    conversationId: ref.conversationId,
    threadTs: ref.threadTs,
    ts: ref.ts,
    maxMessages: SLACK_WAKE_THREAD_MAX_PAGES * SLACK_MESSAGE_MAX_LIMIT,
    observedDigest,
  };
}

function slackWakeMissingTargetError(ref) {
  return slackMessageRequestError(
    ref.threadTs && !ref.ts
      ? "That Slack thread no longer exists or is not visible."
      : "That Slack message no longer exists or is not visible.",
    {
      status: 404,
      code: ref.threadTs && !ref.ts ? "thread_not_found" : "message_not_found",
    },
  );
}

async function probeSlackWakeRef(ref, { identity, reason } = {}) {
  const status = await readSlackMessageStatus();
  if (
    status?.workspace?.id !== identity?.teamId ||
    status?.viewer?.id !== identity?.viewerId
  ) {
    throw slackMessageRequestError("Slack identity changed while checking this Wake.", {
      status: 409,
      code: "slack_identity_changed",
    });
  }
  if (!ref.threadTs && !ref.ts) {
    return probeSlackWakeConversation(ref, { reason });
  }
  const rootTs = ref.threadTs || ref.ts;
  const pages = [];
  try {
    let page = await withSlackMessageIdentity(
      (transportContext) =>
        slackMessageService.getThread(
          ref.conversationId,
          rootTs,
          { fresh: true, limit: SLACK_MESSAGE_MAX_LIMIT },
          transportContext,
        ),
      { priority: "background" }, // wake proof: yields to interactive opens
    );
    pages.push(page);

    const seenCursors = new Set();
    const exactReply = Boolean(ref.threadTs && ref.ts);
    const exactReplyFound = () =>
      exactReply &&
      pages.some((candidate) =>
        (candidate.messages || []).some((message) => message?.ts === ref.ts),
      );
    // Exact-message fingerprints stop as soon as the selected reply is found.
    // If it is absent (for example after deletion), exhaust the bounded thread
    // so a missing fingerprint is authoritative. Whole-thread/root watches
    // always consume every page because any reply can change independently.
    while (page?.nextCursor && !exactReplyFound()) {
      const cursor = page.nextCursor;
      if (seenCursors.has(cursor)) {
        throw slackMessageRequestError("Slack repeated a thread cursor while checking this Wake.", {
          status: 502,
          code: "slack_wake_cursor_stalled",
        });
      }
      if (pages.length >= SLACK_WAKE_THREAD_MAX_PAGES) {
        if (reason !== "watch") {
          // An established thread growing beyond the supported correctness
          // bound is itself a state transition. Surface it once so the user is
          // not left with a permanently quiet watch that can no longer prove
          // updates. A rearm stays dormant while the bounded observation is
          // unchanged and can surface again when that observation advances.
          return { fingerprint: slackWakeOverflowFingerprint(ref, pages) };
        }
        throw slackMessageRequestError(
          "This Slack thread is too large to watch safely (more than 1,000 messages).",
          { status: 422, code: "slack_wake_thread_too_large" },
        );
      }
      seenCursors.add(cursor);
      page = await withSlackMessageIdentity(
        (transportContext) =>
          slackMessageService.getThread(
            ref.conversationId,
            rootTs,
            { fresh: true, cursor, limit: SLACK_MESSAGE_MAX_LIMIT },
            transportContext,
          ),
        { priority: "background" }, // wake proof: yields to interactive opens
      );
      pages.push(page);
    }
  } catch (error) {
    const code = error?.slackError || error?.code;
    if (["message_not_found", "thread_not_found", "channel_not_found"].includes(code)) {
      if (reason === "watch") throw error;
      return { fingerprint: slackWakeMissingFingerprint(ref) };
    }
    throw error;
  }
  if (!slackWakeTargetPresent(ref, pages)) {
    if (reason === "watch") throw slackWakeMissingTargetError(ref);
    return { fingerprint: slackWakeMissingFingerprint(ref) };
  }
  return { fingerprint: slackWakeFingerprintForThreadRead(ref, pages) };
}

// Messages' (3.20b): no manager, poll or Wake route while messages is off.
if (taskStore && on("messages")) {
  slackWakeManager = createSlackWakeManager({
    timers: featureTimers.messages,
    stateDir: STATE_DIR,
    backupDir: STATE_BACKUP_DIR,
    onStateProblem: stateProblems.onProblem,
    taskStore,
    probe: probeSlackWakeRef,
    getIdentity: () => {
      const cached = {
        teamId: slackMessageStatusCache.data?.workspace?.id,
        viewerId: slackMessageStatusCache.data?.viewer?.id,
      };
      if (cached.teamId && cached.viewerId) return cached;
      // The activity identity is persisted and lets a restored watch attempt
      // its first authoritative read before any browser opens Messages. The
      // probe re-verifies it through auth.test before touching message data, so
      // an externally replaced token cannot cross workspace identities.
      return slackUserToken() ? currentSlackActivityIdentity() : null;
    },
    logger: createLogger("slack-wake"),
    config: {
      pollIntervalMs: readRow("slack.wake.pollIntervalMs"),
      pollCap: readRow("slack.wake.pollCap"),
      pollConcurrency: readRow("slack.wake.pollConcurrency"),
    },
  });
}

function publicSlackWake(task) {
  if (!task?.id || !task?.ref) return null;
  return {
    id: task.id,
    title: typeof task.title === "string" ? task.title : "",
    ref: task.ref,
    state: task.state || "dropped",
    surfaceReason: task.surfaceReason || null,
    createdAt: task.createdAt || null,
    updatedAt: task.updatedAt || null,
  };
}

function currentSlackWakes() {
  return (slackWakeManager?.list() || []).map(publicSlackWake).filter(Boolean);
}

function requireSlackWakeManager() {
  if (!slackWakeManager) {
    throw slackMessageRequestError(
      "Wake tasks are disabled. Enable REPORT_VIEWER_TASKS to watch Slack messages.",
      { status: 409, code: "wake_disabled" },
    );
  }
  return slackWakeManager;
}

async function startSlackWakeManager() {
  if (!slackWakeManager) return;
  if (slackWakeManager.stats().entries > 0) {
    try {
      // Prime the verified identity on boot when there is durable Wake state to
      // restore. A fresh install with no watches adds no background auth call.
      await readSlackMessageStatus();
    } catch (error) {
      slackLog.warn("Slack Wake identity prime failed:", error.message);
    }
  }
  try {
    await slackWakeManager.start();
  } catch (error) {
    // start() installs its periodic timer before its immediate refresh. A
    // transient first read can therefore recover on a later bounded poll.
    slackLog.warn("Slack Wake manager failed to start:", error.message);
  }
}

routes.messages.get("/api/slack/messages/wakes", async (_req, res) => {
  try {
    if (!slackWakeManager) {
      res.set("Cache-Control", "no-store");
      res.json({ enabled: false, wakes: [] });
      return;
    }
    requireSlackMessageToken();
    await readSlackMessageStatus();
    res.set("Cache-Control", "no-store");
    res.json({ enabled: true, wakes: currentSlackWakes() });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.post("/api/slack/messages/wakes", async (req, res) => {
  try {
    const manager = requireSlackWakeManager();
    const ref = slackMessageWakeRef(req.body?.ref);
    const title = slackMessageWakeTitle(req.body?.title);
    const sleepAt = slackMessageWakeSleepAt(req.body?.sleepAt);
    slackMessageCommandId(req.body?.commandId);
    requireSlackMessageToken();
    const status = await readSlackMessageStatus();
    const rootTs = ref.threadTs || ref.ts;
    const deepLink =
      (rootTs
        ? slackThreadUrl(status.workspace?.url, ref.conversationId, rootTs, ref.ts || rootTs)
        : slackConversationUrl(status.workspace?.id, status.workspace?.url, ref.conversationId)) ||
      "";
    const result = await manager.watch({ ref, title, deepLink, sleepAt });
    const wake = currentSlackWakes().find((item) => item.id === result.id) || null;
    if (!wake) {
      throw slackMessageRequestError("The Slack Wake was created but could not be read back.", {
        status: 500,
        code: "wake_readback_failed",
      });
    }
    res.set("Cache-Control", "no-store");
    res.status(result.created === false ? 200 : 201).json({
      ok: true,
      wake,
      wakes: currentSlackWakes(),
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.delete("/api/slack/messages/wakes", async (req, res) => {
  try {
    const manager = requireSlackWakeManager();
    const id = slackMessageWakeId(req.body?.id);
    slackMessageCommandId(req.body?.commandId);
    requireSlackMessageToken();
    await readSlackMessageStatus();
    const wake = manager.list().find((item) => item.id === id) || null;
    if (wake) {
      const result = await manager.unwatch({ ref: wake.ref });
      if (result?.ok === false) {
        throw slackMessageRequestError("Unable to durably remove this Slack Wake. Try again.", {
          status: 503,
          code: "wake_unwatch_persist_failed",
        });
      }
    }
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, wakes: currentSlackWakes() });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.get("/api/slack/messages/threads", async (req, res) => {
  try {
    const options = slackMessageQueryOptions(req.query);
    requireSlackMessageToken();
    const threads = await withSlackMessageIdentity(
      () => readRecentSlackMessageThreads(options),
    );
    res.set("Cache-Control", "no-store");
    res.json({ threads });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messagesOrAsk.get("/api/slack/messages/conversations", async (req, res) => {
  try {
    const options = slackMessageQueryOptions(req.query);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.listConversations(options, transportContext),
    );
    const conversations = (result.conversations || []).map((conversation) => ({
      ...conversation,
      knownActivityTs: knownSlackConversationActivity(
        conversation.id,
        conversation.latestTs,
      ),
    }));
    res.set("Cache-Control", "no-store");
    res.json({ conversations, nextCursor: result.nextCursor || null });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.get("/api/slack/messages/conversations/:conversationId", async (req, res) => {
  try {
    const conversationId = slackMessageConversationId(req.params.conversationId);
    const options = slackMessageQueryOptions(req.query);
    requireSlackMessageToken();
    const conversation = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.getConversation(conversationId, options, transportContext),
    );
    res.set("Cache-Control", "no-store");
    res.json({
      conversation: {
        ...conversation,
        knownActivityTs: knownSlackConversationActivity(conversationId, conversation.latestTs),
      },
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.get("/api/slack/messages/conversations/:conversationId/history", async (req, res) => {
  try {
    const conversationId = slackMessageConversationId(req.params.conversationId);
    const options = slackMessageQueryOptions(req.query, { allowCached: true });
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      options.cached
        ? slackMessageService.peekHistory(conversationId, options)
        : slackMessageService.getHistory(conversationId, options, transportContext),
    );
    res.set("Cache-Control", "no-store");
    if (!result) {
      res.json({ conversationId, cached: false });
      return;
    }
    if (!options.cached) {
      registerSlackConversationActivity(
        conversationId,
        latestSlackMessageTs((result.messages || []).map((message) => message.ts)),
      );
      harvestSlackThreadRoots(conversationId, result.messages);
    }
    res.json({
      conversationId,
      conversation: result.conversation,
      messages: result.messages || [],
      nextCursor: result.nextCursor || null,
      ...(options.cached ? { cached: true } : {}),
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.get("/api/slack/messages/conversations/:conversationId/threads/:threadTs", async (req, res) => {
  let conversationId = null;
  let threadTs = null;
  let options = null;
  try {
    conversationId = slackMessageConversationId(req.params.conversationId);
    threadTs = slackMessageTimestamp(req.params.threadTs);
    options = slackMessageQueryOptions(req.query, { allowCached: true });
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      options.cached
        ? slackMessageService.peekThread(conversationId, threadTs, options)
        : slackMessageService.getThread(conversationId, threadTs, options, transportContext),
    );
    res.set("Cache-Control", "no-store");
    if (!result) {
      res.json({ conversationId, threadTs, cached: false });
      return;
    }
    const threadActivityTs = latestSlackMessageTs(
      result.root?.latestReplyTs,
      (result.messages || []).map((message) => message.ts),
      threadTs,
    );
    const threadHints = slackThreadHintsFromMessage(result.root);
    if ((result.messages || []).some((message) => message?.threadParticipantHint === true)) {
      threadHints.participantHint = true;
    }
    if (!options.cached) {
      registerSlackThread(
        conversationId,
        threadTs,
        threadActivityTs,
        threadHints,
      );
    }
    res.json({
      conversationId,
      threadTs,
      conversation: result.conversation,
      root: result.root || null,
      replies: result.replies || [],
      messages: result.messages || [],
      nextCursor: result.nextCursor || null,
      ...(options.cached ? { cached: true } : {}),
    });
  } catch (error) {
    // This route is the authoritative selected-thread read. A terminal Slack
    // absence is therefore positive evidence that an unfollowed metadata entry
    // is stale; retire it so the next metadata-only index cannot resurrect the
    // deleted row. Cached misses and transient failures stay fail-open, while a
    // durable app-owned follow remains probeable in case access later returns.
    if (
      conversationId &&
      threadTs &&
      options?.cached !== true &&
      slackNotificationIsTerminallyAbsent(error, "replies")
    ) {
      slackReader.retireTrackedThreadIfUnfollowed(conversationId, threadTs);
    }
    sendSlackMessageError(res, error);
  }
});

const SLACK_READ_IDENTITY_ERROR_CODES = new Set([
  "slack_identity_changed",
  "slack_credentials_changed",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "not_configured",
]);
const SLACK_READ_RETRYABLE_ERROR_CODES = new Set([
  "slack_unavailable",
  "ratelimited",
  "rate_limited",
  "internal_error",
  "request_timeout",
  "service_unavailable",
]);

function slackReadRetryDetails(error, code) {
  const status = Number(error?.status) || 0;
  const retryable =
    status === 429 ||
    status >= 500 ||
    SLACK_READ_RETRYABLE_ERROR_CODES.has(code);
  const retryAfterMs = Math.min(60_000, Math.max(0, Number(error?.retryAfterMs) || 0));
  return {
    retryable,
    ...(retryable && retryAfterMs > 0 ? { retryAfterMs } : {}),
  };
}

async function dismissUnifiedSlackNotificationThrough(notificationId, throughTs) {
  if (!notificationStore) return { changed: false, reason: "disabled" };
  const id = `slack:${notificationId}`;
  const entity = notificationStore.list({ source: "slack" }).find((item) => item.id === id);
  if (!entity) return { changed: false, reason: "missing" };

  const exactActivityTs = entity.raw?.latestTs;
  const hasNewerActivity =
    typeof exactActivityTs === "string" &&
    isSlackTimestamp(exactActivityTs)
      ? compareSlackTimestamps(exactActivityTs, throughTs) > 0
      : Number(entity.ts) > Math.round(Number.parseFloat(throughTs) * 1000);
  if (hasNewerActivity) return { changed: false, reason: "newer_activity" };

  await notificationStore.applyCommand({
    id,
    command: "dismiss",
    widgetId: "slack-messages",
    dismissWatermarkTs: Math.round(Number.parseFloat(throughTs) * 1000),
  });
  return { changed: true };
}

function slackThreadOwnershipProofForRead(conversationId, threadTs, throughTs) {
  const proofs = slackNotificationReadMeta(slackNotif.cache.data).threadOwnershipProofs || [];
  return proofs.find(
    (proof) =>
      proof?.id === conversationId &&
      proof.threadTs === threadTs &&
      proof.throughTs === throughTs &&
      slackNotificationSocketActivityGeneration({ id: conversationId }) <=
        (Number(proof.socketEventSeq) || 0),
  ) || null;
}

// True when the conversation's latest activity (a thread reply — a complete
// slice showed no conversation-visible unread) has been READ here: some tracked
// thread in this conversation carries a dismiss watermark that reaches it. Only
// the thread that OWNS the latest activity can match, because a sibling thread's
// read-through is bounded by its own newest reply, which is older than the
// conversation's newest. Keyed off the thread-suffixed watermark ids
// (`${conversationId}:${threadTs}`); the bare conversation id has no colon, so it
// is never mistaken for a thread watermark.
function slackConversationLatestReadInThread(conversationId, latestTs) {
  const latest = Number.parseFloat(latestTs);
  if (!Number.isFinite(latest)) return false;
  const prefix = `${conversationId}:`;
  for (const [key, watermark] of Object.entries(slackNotif.durable.dismissed)) {
    if (!key.startsWith(prefix)) continue;
    if (Number.isFinite(watermark) && watermark >= latest) return true;
  }
  return false;
}

// Reading is a split local/upstream operation. The exact local watermark is
// authoritative for this app and succeeds even when the connected Slack token
// still needs a write scope. A channel/DM receipt moves Slack's channel cursor
// via conversations.mark; a thread receipt moves the thread's own cursor via
// subscriptions.thread.mark (see markThreadRead) rather than over-marking the
// channel, so a thread read here clears the matching unread in the Slack client.
routes.messages.post("/api/slack/messages/conversations/:conversationId/read", async (req, res) => {
  try {
    const input = slackMessageReadInput(req);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity(async (transportContext) => {
      if (slackMessageIdentityKey() !== input.identityKey) {
        throw slackMessageRequestError("Slack connection changed while marking this view read.", {
          status: 409,
          code: "slack_identity_changed",
        });
      }

      const notificationId = input.threadTs
        ? `${input.conversationId}:${input.threadTs}`
        : input.conversationId;
      const localChanged = dismissSlackNotifThrough(notificationId, input.throughTs);
      let unified = { changed: false };
      try {
        unified = await dismissUnifiedSlackNotificationThrough(
          notificationId,
          input.throughTs,
        );
      } catch (error) {
        slackLog.warn("Unable to synchronize the unified Slack notification:", error.message);
      }

      if (input.threadTs) {
        // A complete source proof can establish that this exact reply had no
        // conversation-level unread sibling and that one thread owned every
        // unread message in the slice. Carry the read watermark to the parent
        // id only in that exact case. This prevents the fallback parent from
        // resurrecting after the thread is read, without hiding an unrelated
        // top-level DM/channel message or a reply in another thread.
        let parent = { changed: false, reason: "not-thread-owned" };
        if (
          slackThreadOwnershipProofForRead(
            input.conversationId,
            input.threadTs,
            input.throughTs,
          )
        ) {
          const parentLocalChanged = dismissSlackNotifThrough(
            input.conversationId,
            input.throughTs,
          );
          let parentUnified = { changed: false };
          try {
            parentUnified = await dismissUnifiedSlackNotificationThrough(
              input.conversationId,
              input.throughTs,
            );
          } catch (error) {
            slackLog.warn(
              "Unable to synchronize the unified Slack parent notification:",
              error.message,
            );
          }
          parent = {
            changed: parentLocalChanged || parentUnified.changed,
            unified: parentUnified,
          };
          // The proof shows no top-level unread, so this read caught the
          // conversation up. Slack's DM/channel unread BADGE is driven by the
          // CHANNEL cursor, which the thread mark below never moves — so a
          // thread-only read leaves the conversation bold in Slack even though
          // nothing top-level is unread (verified live: subscriptions.thread.mark
          // advanced the thread cursor but conversations.info.unread_count_display
          // stayed until conversations.mark ran). Advance the channel cursor too:
          // safe because the proof guarantees no top-level unread through
          // throughTs; identity-pinned by transportContext; in its own try/catch
          // so a thread-mark failure below cannot skip it and vice versa; and only
          // on this genuine read — a dismiss never reaches here.
          try {
            await slackMessageService.markConversationRead(
              { conversationId: input.conversationId, ts: input.throughTs },
              transportContext,
            );
          } catch (error) {
            // Non-fatal: the local dismissal stands and the thread mark still runs;
            // the badge clears on a later read. The endpoint's own retryable-error
            // path also re-attempts while the view is open.
            if (SLACK_DEBUG) {
              slackLog.warn(
                `Slack channel-cursor sync deferred for ${input.conversationId}:`,
                error?.slackError || error?.code || error?.message,
              );
            }
          }
        }
        // Slack tracks thread reads on a cursor separate from the channel's, so
        // sync this thread's own cursor upstream. A thread the viewer never
        // subscribed to reports changed:false (noSubscription) — it was never
        // unread in Slack — and a scope/identity error is surfaced exactly like
        // the channel path so the local dismissal still stands.
        try {
          const marked = await slackMessageService.markThreadRead(
            {
              conversationId: input.conversationId,
              threadTs: input.threadTs,
              ts: input.throughTs,
            },
            transportContext,
          );
          return {
            ok: true,
            notificationId,
            local: { ok: true, changed: localChanged, unified, parent },
            slack: {
              ok: true,
              supported: true,
              changed: marked.changed,
              ts: marked.ts,
              ...(marked.noSubscription ? { noSubscription: true } : {}),
            },
          };
        } catch (error) {
          const code = error?.slackError || error?.code || "slack_unavailable";
          if (SLACK_READ_IDENTITY_ERROR_CODES.has(code)) throw error;
          return {
            ok: true,
            notificationId,
            local: { ok: true, changed: localChanged, unified, parent },
            slack: {
              ok: false,
              supported: true,
              code,
              ...slackReadRetryDetails(error, code),
            },
          };
        }
      }

      try {
        const marked = await slackMessageService.markConversationRead(
          { conversationId: input.conversationId, ts: input.throughTs },
          transportContext,
        );
        return {
          ok: true,
          notificationId,
          local: { ok: true, changed: localChanged, unified },
          slack: { ok: true, supported: true, changed: marked.changed, ts: marked.ts },
        };
      } catch (error) {
        const code = error?.slackError || error?.code || "slack_unavailable";
        if (SLACK_READ_IDENTITY_ERROR_CODES.has(code)) throw error;
        return {
          ok: true,
          notificationId,
          local: { ok: true, changed: localChanged, unified },
          slack: {
            ok: false,
            supported: true,
            code,
            ...slackReadRetryDetails(error, code),
          },
        };
      }
    });
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

// Writes carry a caller-generated command id. Confirmed duplicate submits are
// coalesced in the message service; an ambiguous transport failure is never
// automatically repeated, avoiding duplicate Slack posts.
routes.messages.post("/api/slack/messages/conversations/:conversationId/post", async (req, res) => {
  try {
    const input = slackMessagePostInput(req);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.postMessage(input, transportContext),
    );
    if (input.threadTs) {
      registerSlackThread(
        input.conversationId,
        input.threadTs,
        result.message?.ts,
        { participantHint: true, subscribedHint: true },
      );
      if (input.replyBroadcast === true) {
        registerSlackConversationActivity(input.conversationId, result.message?.ts);
      }
    } else {
      registerSlackConversationActivity(input.conversationId, result.message?.ts);
    }
    res.set("Cache-Control", "no-store");
    res.status(201).json({
      ...result,
      conversationId: input.conversationId,
      threadTs: result.message?.threadTs || null,
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

routes.messages.post("/api/slack/messages/conversations/:conversationId/update", async (req, res) => {
  try {
    const input = slackMessageUpdateInput(req);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.updateMessage(input, transportContext),
    );
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

// File sends use Slack's external upload flow: request a one-use upload URL,
// POST the selected bytes without the OAuth token, then complete/share the file
// into exactly this channel or thread. The multipart body is bounded and kept
// only in process memory; neither bytes nor Slack's private upload URL are
// persisted or returned to the browser.
routes.messages.post("/api/slack/messages/conversations/:conversationId/files", async (req, res) => {
  const abortController = new AbortController();
  let releaseUpload = null;
  const abortUpload = () => {
    if (!res.writableEnded) abortController.abort();
  };
  req.once("aborted", abortUpload);
  res.once("close", abortUpload);
  try {
    // This credential-backed multipart endpoint is otherwise form-POSTable by
    // any website. Require both an exact loopback Origin/Host match and modern
    // Fetch Metadata before even checking credentials or touching the body.
    requireTrustedSlackMessageFileUploadRequest(req);
    // Reject disconnected callers before buffering a potentially large
    // multipart body. `withSlackMessageIdentity` below still performs the
    // token/identity verification that binds all three Slack upload stages.
    requireSlackMessageToken();
    // Browser FormData supplies Content-Length. Reject a declared oversized
    // request before admission or body reads; chunked bodies retain the same
    // streaming hard cap below.
    rejectOversizedSlackMessageFileUpload(req);
    releaseUpload = acquireSlackMessageFileUpload();
    const input = await slackMessageFileUploadInput(req);
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.uploadFile(
        input,
        { ...transportContext, signal: abortController.signal },
      ),
    );
    if (input.threadTs) {
      // completeUploadExternal does not return the file-share message ts. Keep
      // the known root and participation hints, then let the required fresh
      // timeline read supply exact activity instead of inventing a timestamp.
      registerSlackThread(
        input.conversationId,
        input.threadTs,
        null,
        { participantHint: true, subscribedHint: true },
      );
    }
    res.set("Cache-Control", "no-store");
    res.status(201).json({
      ...result,
      conversationId: input.conversationId,
      threadTs: input.threadTs,
    });
  } catch (error) {
    sendSlackMessageError(res, error);
  } finally {
    releaseUpload?.();
    req.off("aborted", abortUpload);
    res.off("close", abortUpload);
  }
});

routes.messages.post("/api/slack/messages/reaction", async (req, res) => {
  try {
    const input = slackMessageReactionInput(req);
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) =>
      slackMessageService.changeReaction(input, transportContext),
    );
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

const slackNotifStateStore = createSlackNotifState({
  path: SLACK_NOTIF_STATE_PATH,
  writeAtomicJson,
  createDebouncedSaver,
  normalizeThreadActivityTs: normalizeSlackThreadActivityTs,
  lastGoodCap: SLACK_NOTIF_LAST_GOOD_CAP,
  // Loads through state-files.js (row slack-notif-state, readOnly).
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: stateProblems.onProblem,
});
const slackNotifState = slackNotifStateStore.load();
slackUserNameStore.load();
// conversationId -> watermark (Slack ts, seconds): the newest unread activity
// the user has dismissed. The card shows again only for newer activity.
slackNotif.durable.dismissed = slackNotifState.dismissed;
// channelId -> { name, level }: channels the user moved off the every-message
// default. Absence means `all`.
slackNotif.durable.channels = slackNotifState.channels;
// Threads with recent reply activity and viewer-participation hints. The map is
// owned by the same team/viewer identity as the timestamp-only activity index.
// Replies are invisible to channel history and there is no "list my threads"
// API, so Socket Mode and lazy reads cooperatively populate this bounded map.
slackNotif.durable.threads = slackNotifState.threads;
// "<channel>:<threadTs>" -> { channel, threadTs, name }: threads the user chose
// to FOLLOW (report-viewer's "Get notified about this thread"). Unlike the
// `threads` discovery registry this is durable — never age-pruned, never wiped
// on identity change — and it OVERRIDES both Slack's own `subscribed` flag and
// the channel's notify level so every reply surfaces (even in a muted channel).
// Kept, like `slackNotif.durable.channels`, keyed by ids meaningful only inside one
// workspace; a stale entry for another workspace simply never matches a probe.
slackNotif.durable.threadSubscriptions = slackNotifState.threadSubscriptions;
// Rotates the weak (unsubscribed/unknown) roots' channel-fair list across
// sweeps (see selectSlackThreadCandidates).
slackNotif.offsets.threadWeakProbe = 0;
slackNotif.offsets.threadUnsubscribedProbe = 0;
// Full/routine reads can discover more unread DM-thread roots from
// conversations.info.latest than fit in one bounded replies pass. Rotate that
// priority overflow so every missed-Socket root is eventually probed.
slackNotif.offsets.threadPriorityProbe = 0;
// Rotates which followed threads are probed when more are followed than fit in a
// single sweep's bounded selection budget (see selectSlackThreadCandidates).
slackNotif.offsets.followedProbe = 0;
// The same rotation for subscribed/participant unfollowed roots, which share a
// limited read's slots with the followed tier (see selectSlackThreadCandidates).
slackNotif.offsets.threadPreferredProbe = 0;
slackNotif.offsets.messagesThreadIndex = slackMessagesThreadIndexOffsets();
slackNotif.durable.awaitingIdentityAdoption = slackNotifState.adoptLegacyThreads;
slackNotif.durable.activityIdentityKey = slackNotifState.activityIdentityKey;
slackNotif.durable.conversationActivity = slackNotifState.conversationActivity;
slackNotif.durable.lastGood = slackNotifState.lastGood;
if (
  Number.isFinite(slackNotifState.lastFullSuccessAt) &&
  slackNotifState.lastFullSuccessAt > 0
) {
  slackNotif.timing.lastFullSuccessAt = slackNotifState.lastFullSuccessAt;
}
slackNotif.activity.eventSeq = 0;
slackNotif.activity.events = new Map();
const SLACK_SOCKET_ACTIVITY_EVENT_CAP = 2000;

// The unified store restores before Slack can authenticate. A POSITIVE mismatch
// between the current credential and a persisted last-good fingerprint cannot
// safely expose the old namespace, so hold it out by forgetting it until
// auth.test proves whether this is a same-viewer rotation or a different owner.
// Missing fingerprints (the one-time rollout from pre-feature state) and a
// temporarily missing env token remain fail-open: absence is not identity proof
// and must not destructively erase recoverable cards/history.
// The stored token, whatever the setting: a Slack turned off at boot still
// holds out another identity's cards before it is turned on.
const slackBootCredentialFingerprint = slackNotificationCredentialFingerprint(
  slackStoredUserToken(),
);
const slackBootCredentialMismatch = Boolean(
  slackBootCredentialFingerprint &&
  slackNotif.durable.lastGood?.credentialFingerprint &&
  slackNotif.durable.lastGood.credentialFingerprint !== slackBootCredentialFingerprint,
);
if (slackBootCredentialMismatch) {
  notificationStore?.forgetSource("slack", "credential-unverified");
}

function restoreSlackNotificationCacheFromDurableState() {
  if (!slackUserToken() || slackBootCredentialMismatch) return false;
  const ownerKey =
    slackNotif.durable.lastGood?.identityKey || slackNotif.durable.activityIdentityKey;
  const [teamId, viewerId, ...extra] = String(ownerKey || "").split(":");
  if (!teamId || !viewerId || extra.length) return false;

  const liveEntities = notificationStore?.list({ source: "slack" }) || [];
  const liveCards = liveEntities
    .filter((entity) => entity.state === "unread" || entity.state === "read")
    .map((entity) => entity.raw)
    .filter((notification) => notification?.id);
  const liveIds = new Set(liveCards.map((notification) => notification.id));
  const cards = new Map();
  for (const notification of slackNotif.durable.lastGood?.data?.notifications || []) {
    if (notification?.id) cards.set(notification.id, notification);
  }
  // The canonical store is the fresher source when both persisted views contain
  // an id. This also bridges a pre-lastGood rollout: all restored active cards
  // seed the legacy widget before its first bounded 25-item observation.
  for (const notification of liveCards) cards.set(notification.id, notification);
  const notifications = [...cards.values()]
    .filter(
      (notification) =>
        slackNotificationSurvivesDismissWatermark(notification) &&
        slackNotificationSurvivesCurrentLevel(notification),
    )
    .sort((left, right) =>
      String(right.createdAt || "").localeCompare(String(left.createdAt || "")),
    )
    .slice(0, SLACK_NOTIF_LAST_GOOD_CAP);
  if (!notifications.length) return false;

  const identity = slackNotificationIdentitySnapshot();
  const data = slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        configured: true,
        workspaceUrl:
          slackNotif.durable.lastGood?.data?.workspaceUrl || "https://app.slack.com",
        appUrl: slackNotif.durable.lastGood?.data?.appUrl || slackAppUrl(teamId),
        notifications,
      },
      identity,
    ),
    { partialFailures: [], recoverable: true, teamId, viewerId },
  );
  // Force an immediate authenticated refresh, but never expose a lastGood-only
  // card to the unified connector until a fresh observation/proof releases it.
  slackNotif.cache = { at: 0, ttl: SLACK_NOTIF_CACHE_TTL_MS, data };
  slackNotif.quarantinedIds = new Set(
    notifications
      .filter((notification) => !liveIds.has(notification.id))
      .map((notification) => notification.id),
  );
  // Upgrade / missing timestamp: lastGood is enough. Don't treat boot as a
  // five-minute-overdue full reconstruction (lastFullSuccessAt===0).
  if (!slackNotif.timing.lastFullSuccessAt) slackNotif.timing.lastFullSuccessAt = Date.now();
  return true;
}

restoreSlackNotificationCacheFromDurableState();

// Restore the persisted owner's Slack names at boot so the first Messages read
// and the first Socket card after a restart already have names — behind the
// SAME fence as the notification cache restore above (a token is present and
// its fingerprint does not positively contradict lastGood), and only when the
// name file belongs to the persisted owner. Otherwise auth.test adopts later; a
// different confirmed owner hard-wipes these anyway.
{
  const ownerKey = slackNotif.durable.activityIdentityKey;
  const lastGoodOwner = slackNotif.durable.lastGood?.identityKey;
  if (
    slackUserToken() &&
    !slackBootCredentialMismatch &&
    ownerKey &&
    slackUserNameStore.fileIdentity === ownerKey &&
    (!lastGoodOwner || lastGoodOwner === ownerKey)
  ) {
    adoptSlackUserNameIdentity(ownerKey);
  }
}

// Gather the durable state into the snapshot the state store persists.
function buildSlackNotifSnapshot() {
  return {
    dismissed: slackNotif.durable.dismissed,
    channels: slackNotif.durable.channels,
    threadSubscriptions: slackNotif.durable.threadSubscriptions,
    threads: slackNotif.durable.threads,
    activityIdentityKey: slackNotif.durable.activityIdentityKey,
    conversationActivity: slackNotif.durable.conversationActivity,
    lastGood: slackNotif.durable.lastGood,
    lastFullSuccessAt: slackNotif.timing.lastFullSuccessAt || 0,
  };
}

function saveSlackNotifState() {
  return slackNotifStateStore.save(buildSlackNotifSnapshot());
}

// --- per-channel notification level -----------------------------------------
// The policy itself (what each level means, the persisted shape, the v5
// migration) lives in slack-notify-levels.js so it is unit-testable without a
// server. What stays here is the stateful glue.

function slackChannelNotifyLevel(conversationId) {
  const level = slackNotif.durable.channels[conversationId]?.level;
  return isSlackNotifyLevel(level) ? level : SLACK_NOTIFY_DEFAULT_LEVEL;
}

// --- explicit "Follow this thread" subscriptions -----------------------------
// The report-viewer equivalent of Slack's "Get notified about this thread": an
// app-owned, durable per-thread follow that surfaces the thread card on EVERY
// reply, bypassing Slack's own `subscribed` flag and the channel notify level.
// Since 2026-10-30 a follow also subscribes the thread in Slack (see
// syncSlackFollowSubscription), so a read on another device can clear it.

const SLACK_THREAD_SUBSCRIPTION_CAP = 200;

function isSlackThreadFollowed(channel, threadTs) {
  if (!channel || !threadTs) return false;
  return Object.prototype.hasOwnProperty.call(
    slackNotif.durable.threadSubscriptions,
    slackThreadSubscriptionKey(channel, threadTs),
  );
}

// Register every followed thread into the discovery registry so the bounded
// candidate selector always has it available. registerSlackThread is a no-op
// until an identity is known, so this is called at boot AND after identity is
// (re)established (which wipes the registry). Followed threads are exempt from
// the age/size prune, so seeding them with the root ts as activity is safe.
function seedFollowedSlackThreads() {
  for (const entry of Object.values(slackNotif.durable.threadSubscriptions)) {
    if (!entry?.channel || !entry?.threadTs) continue;
    registerSlackThread(entry.channel, entry.threadTs, entry.threadTs, {});
  }
}

// Persisted synchronously (like a channel-level change): a follow is user intent
// and must survive a crash in the next debounce window. Returns whether the set
// changed and whether the cap blocked a new follow.
function setSlackThreadFollowed(channel, threadTs, name, followed) {
  const key = slackThreadSubscriptionKey(channel, threadTs);
  const exists = Object.prototype.hasOwnProperty.call(slackNotif.durable.threadSubscriptions, key);
  if (followed) {
    if (!exists && Object.keys(slackNotif.durable.threadSubscriptions).length >= SLACK_THREAD_SUBSCRIPTION_CAP) {
      return { ok: false, reason: "cap" };
    }
    const prior = slackNotif.durable.threadSubscriptions[key];
    slackNotif.durable.threadSubscriptions[key] = {
      channel,
      threadTs,
      name: typeof name === "string" && name ? name : prior?.name || "",
      ...(prior?.upstream ? { upstream: prior.upstream } : {}),
    };
    // Make sure the newly-followed thread is tracked (and thus probed) right away.
    registerSlackThread(channel, threadTs, threadTs, {});
  } else {
    if (!exists) return { ok: true, changed: false };
    delete slackNotif.durable.threadSubscriptions[key];
  }
  saveSlackNotifState();
  return { ok: true, changed: true };
}

// Slack's side of a follow (subscribeThread/unsubscribeThread in
// slack-message-service.js). A follow subscribes the thread in Slack unless
// Slack already had it subscribed; an unfollow unsubscribes only a thread the
// follow itself subscribed (`upstream: "added"`), never one the viewer was
// subscribed to on their own. The entry records "added" BEFORE the add is
// sent, so a timeout or a restart mid-call can't leave an unrecorded Slack
// subscription behind; "failed" means Slack refused it or can't reach the
// thread. Nothing is retried on its own: a click is the retry. A follow whose
// read failed for a reason that says nothing about the thread stays
// unrecorded, for the boot sync below. A rollback past this change drops
// `upstream`, and the boot sync then records those follows as "existing".
// Serialized per thread, so an unfollow waits for an in-flight follow and sees
// its outcome.
const slackFollowSyncTails = new Map();
const SLACK_FOLLOW_UNREACHABLE_CODES = new Set([
  "channel_not_found",
  "thread_not_found",
  "message_not_found",
  "not_in_channel",
]);

async function withSlackFollowLock(key, operation) {
  const previous = slackFollowSyncTails.get(key) || Promise.resolve();
  let release;
  const turn = new Promise((resolve) => {
    release = resolve;
  });
  slackFollowSyncTails.set(key, turn);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (slackFollowSyncTails.get(key) === turn) slackFollowSyncTails.delete(key);
  }
}

function recordSlackFollowUpstream(key, upstream) {
  const entry = slackNotif.durable.threadSubscriptions[key];
  if (!entry || (entry.upstream ?? null) === upstream) return;
  if (upstream) entry.upstream = upstream;
  else delete entry.upstream;
  saveSlackNotifState();
}

async function syncSlackFollowSubscription(conversationId, threadTs, followed, { priority = "interactive" } = {}) {
  const key = slackThreadSubscriptionKey(conversationId, threadTs);
  const verb = followed ? "subscribe" : "unsubscribe";
  // The account this follow was made under: a Connect for someone else while
  // the call waits must not subscribe (or unsubscribe) their thread instead.
  const expectedIdentity = slackMessageIdentityKey();
  let addSent = false;
  try {
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity((transportContext) => {
      if (expectedIdentity && slackMessageIdentityKey() !== expectedIdentity) {
        throw slackMessageRequestError("Slack connection changed during the follow.", {
          status: 409,
          code: "slack_identity_changed",
        });
      }
      return followed
        ? slackMessageService.subscribeThread({ conversationId, threadTs }, transportContext, {
            beforeAdd: () => {
              addSent = true;
              recordSlackFollowUpstream(key, "added");
            },
          })
        : slackMessageService.unsubscribeThread({ conversationId, threadTs }, transportContext);
    }, { priority });
    if (followed) {
      if (!result.added) recordSlackFollowUpstream(key, "existing");
      slackLog.info(`[slack-follow] ${key}: ${result.added ? "subscribed in Slack" : "already subscribed in Slack"}`);
      return { ok: true, subscribed: true, added: result.added };
    }
    const kept = result.participant ? "kept in Slack (you replied in it)" : null;
    slackLog.info(`[slack-follow] ${key}: ${kept || (result.removed ? "unsubscribed in Slack" : "gone in Slack")}`);
    return { ok: true, removed: result.removed === true, ...(result.participant ? { participant: true } : {}) };
  } catch (error) {
    const code = error?.slackError || error?.code || "slack_unavailable";
    const unreachable = SLACK_FOLLOW_UNREACHABLE_CODES.has(code);
    if (!followed) {
      // A thread Slack can no longer reach has nothing left to unsubscribe.
      if (unreachable) {
        slackLog.info(`[slack-follow] ${key}: gone in Slack (${code})`);
        return { ok: true, removed: false };
      }
      slackLog.warn(`[slack-follow] ${key}: ${verb} in Slack failed (${code})`);
      return { ok: false, code };
    }
    // refused: nothing changed in Slack. unconfirmed: the add went out and may
    // have landed; it stays "added", so an unfollow removes it (a no-op if it
    // never landed). unsent: nothing reached Slack, and the record "added"
    // just before the send is taken back.
    let outcome = addSent ? error?.subscriptionOutcome || "unconfirmed" : "unsent";
    if (!addSent && unreachable) outcome = "refused";
    if (outcome === "refused") recordSlackFollowUpstream(key, "failed");
    else if (outcome === "unsent") recordSlackFollowUpstream(key, null);
    slackLog.warn(`[slack-follow] ${key}: ${verb} in Slack failed (${code}, ${outcome})`);
    return { ok: false, code, outcome };
  }
}

// Follows saved before Slack subscriptions existed (or whose read failed before
// any write) carry no `upstream`. Settle each once, a while after boot, so the
// threads followed earlier get a Slack read cursor too. Never a retry loop: the
// first failure that says nothing about its thread (offline, say) stops the
// pass, and the rest wait for the next boot. None over a newer version's file
// (read-only): the records could not be saved.
const SLACK_FOLLOW_SYNC_DELAY_MS = readRow("slack.follow.syncDelayMs");
let slackFollowBootSync = null;

function syncUnrecordedSlackFollows() {
  if (slackFollowBootSync || !slackUserToken()) return slackFollowBootSync;
  if (slackNotifStateStore.isReadOnly()) return null;
  const keys = Object.keys(slackNotif.durable.threadSubscriptions).filter(
    (key) => !slackNotif.durable.threadSubscriptions[key]?.upstream,
  );
  if (!keys.length) return null;
  slackFollowBootSync = (async () => {
    const counts = { added: 0, existing: 0, failed: 0 };
    let stopped = null;
    for (const key of keys) {
      const result = await withSlackFollowLock(key, () => {
        const entry = slackNotif.durable.threadSubscriptions[key];
        // Unfollowed, or followed again by a click, while the pass ran.
        if (!entry || entry.upstream) return null;
        return syncSlackFollowSubscription(entry.channel, entry.threadTs, true, { priority: "background" });
      });
      if (!result) continue;
      if (result.ok) counts[result.added ? "added" : "existing"] += 1;
      else if (result.outcome === "unconfirmed") counts.added += 1;
      else if (result.outcome === "refused") counts.failed += 1;
      else {
        stopped = result.code;
        break;
      }
    }
    slackLog.info(
      `[slack-follow] boot sync of ${keys.length} older follow(s): subscribed ${counts.added}, ` +
        `already subscribed ${counts.existing}, failed ${counts.failed}` +
        (stopped ? `; stopped at a failed read (${stopped}), the rest wait for the next boot` : ""),
    );
  })().finally(() => {
    slackFollowBootSync = null;
  });
  return slackFollowBootSync;
}

/**
 * The conversation a built card belongs to. Cards carry an explicit `ref`; the
 * derivation from `id` covers a card minted before refs were attached (and gives
 * thread cards, whose id is "<channel>:<threadTs>", their channel).
 */
function slackNotificationConversationId(notification) {
  return (
    notification?.ref?.conversationId ||
    slackNotificationRef(notification)?.conversationId ||
    null
  );
}

/**
 * Would this already-built card still be produced under the CURRENT level?
 * `unsubscribedThreadTs` names a thread an unfollow just unsubscribed in Slack:
 * its card still carries `subscribed: true` from the last read, which is stale.
 */
function slackNotificationSurvivesCurrentLevel(notification, { unsubscribedThreadTs = null } = {}) {
  const conversationId = slackNotificationConversationId(notification);
  if (!conversationId) return true;
  // Resolve the follow FRESH from the live map (never the card's stale
  // `raw.followed`) so unfollowing a thread lets the level gate retract its card.
  const threadTs =
    notification?.ref?.threadTs || slackNotificationRef(notification)?.threadTs || null;
  const followed =
    notification?.type === "thread" && isSlackThreadFollowed(conversationId, threadTs);
  const card =
    notification?.type === "thread" && unsubscribedThreadTs && threadTs === unsubscribedThreadTs
      ? { ...notification, subscribed: false }
      : notification;
  return slackNotificationPassesLevel(
    card,
    slackChannelNotifyLevel(conversationId),
    { followed },
  );
}

/**
 * Retract live notification-store cards a level change just silenced.
 *
 * Filtering the source is NOT enough: reconcile() is discover-only, the Slack
 * connector has no probe(), and there is no type rule for dm/mention/
 * thread-reply — so a card that simply stops being reported lingers `unread`
 * forever, still toasting (decideAlert returns toast:true for every priority).
 * The proof is always the level map, never absence from a read.
 *
 * Retraction is a WATERMARKED DISMISS, not `resolve()`. Slack is a SNAPSHOT
 * source: it re-reports the same card with the same `latestTs` for as long as
 * the message stays unread, and `resolve()` is a one-way door that only reopens
 * on a strictly ADVANCED ts. Resolving here would mean (a) un-muting leaves the
 * card invisible until genuinely new activity arrives, and (b) after
 * `resolvedRetentionMs` the sweep evicts it to history, so the next reconcile
 * re-creates it as a NEW entity and alerts again — an unrecallable native OS
 * push for a message the user already dealt with. A dismiss with the entity's
 * own ts as the watermark is exactly the right semantics ("hidden until
 * something newer"), and the store never evicts dismissed entities for
 * precisely this reason. No widgetId is passed, so the ack-upstream policy
 * resolves to all-false and nothing is written back to Slack.
 */
async function retractSilencedSlackNotifications(conversationId, options = {}) {
  if (!notificationStore || !conversationId) return 0;
  const targets = [];
  for (const entity of notificationStore.list({ source: "slack" })) {
    if (entity.state === "dismissed" || entity.state === "resolved-upstream") continue;
    const raw = entity.raw;
    if (slackNotificationConversationId(raw) !== conversationId) continue;
    if (slackNotificationSurvivesCurrentLevel(raw, options)) continue;
    targets.push(entity.id);
  }
  await Promise.all(
    targets.map((id) => notificationStore.applyCommand({ id, command: "dismiss" })),
  );
  return targets.length;
}

function scheduleSlackNotifStateSave() {
  slackNotifStateStore.scheduleSave(buildSlackNotifSnapshot);
}

if (
  slackNotif.timing.lastFullSuccessAt &&
  slackNotif.timing.lastFullSuccessAt !== slackNotifState.lastFullSuccessAt
) {
  scheduleSlackNotifStateSave();
}

const SLACK_CONVERSATION_ACTIVITY_CAP = 1000;

function slackActivityIdentityKey(teamId, viewerId) {
  return teamId && viewerId ? `${teamId}:${viewerId}` : null;
}

function currentSlackActivityIdentity() {
  const [teamId, viewerId, ...extra] = String(
    slackNotif.durable.activityIdentityKey || "",
  ).split(":");
  if (!teamId || !viewerId || extra.length) return null;
  return { teamId, viewerId };
}

function reconcileSlackNotificationOwner(teamId, viewerId) {
  const nextOwner = slackActivityIdentityKey(teamId, viewerId);
  if (!nextOwner) return false;
  const priorOwner =
    slackNotif.durable.lastGood?.identityKey || slackNotif.durable.activityIdentityKey;
  const liveSlackEntities = notificationStore?.list({ source: "slack" }) || [];
  const changed = priorOwner
    ? priorOwner !== nextOwner
    : liveSlackEntities.length > 0;
  if (!changed) return false;
  resetSlackNotif("owner");
  return true;
}

function setSlackConversationActivityIdentity(teamId, viewerId) {
  const next = slackActivityIdentityKey(teamId, viewerId);
  if (next === slackNotif.durable.activityIdentityKey) return;
  resetSlackNotif("identity", { next });
}

function pruneSlackConversationActivity() {
  const entries = Object.entries(slackNotif.durable.conversationActivity);
  if (entries.length <= SLACK_CONVERSATION_ACTIVITY_CAP) return;
  entries.sort((left, right) => -compareSlackTimestamps(left[1], right[1]));
  slackNotif.durable.conversationActivity = Object.fromEntries(
    entries.slice(0, SLACK_CONVERSATION_ACTIVITY_CAP),
  );
}

function registerSlackConversationActivity(conversationId, activityTs) {
  if (
    !slackNotif.durable.activityIdentityKey ||
    !isSlackIdShape(conversationId || "") ||
    !isSlackTimestamp(activityTs)
  ) {
    return false;
  }
  const current = slackNotif.durable.conversationActivity[conversationId];
  if (current && compareSlackTimestamps(activityTs, current) <= 0) return false;
  slackNotif.durable.conversationActivity[conversationId] = activityTs;
  pruneSlackConversationActivity();
  scheduleSlackNotifStateSave();
  return true;
}

function knownSlackConversationActivity(conversationId, fallbackTs = null) {
  const tracked = slackNotif.durable.conversationActivity[conversationId] || null;
  if (!tracked) return fallbackTs;
  if (!fallbackTs || compareSlackTimestamps(tracked, fallbackTs) > 0) return tracked;
  return fallbackTs;
}

// A separate, volatile Socket-only generation fence for proof/removal races.
// Full REST reads also populate slackNotif.durable.conversationActivity for scan ordering, so
// that timestamp index cannot distinguish a pushed event from the read doing
// the proof. These markers can: only the proved Socket-event path writes them.
function registerSlackSocketActivityEvent(
  conversationId,
  threadTs = null,
  activityTs = null,
) {
  const ids = [];
  if (isSlackIdShape(conversationId || "")) ids.push(conversationId);
  if (ids.length && isSlackTimestamp(threadTs)) ids.push(`${conversationId}:${threadTs}`);
  if (!ids.length) return false;
  const marker = {
    eventSeq: ++slackNotif.activity.eventSeq,
    socketGeneration: slackSocketSupervisor.observation().generation,
    activityTs: isSlackTimestamp(activityTs) ? activityTs : null,
  };
  for (const id of ids) {
    slackNotif.activity.events.delete(id);
    slackNotif.activity.events.set(id, marker);
  }
  while (slackNotif.activity.events.size > SLACK_SOCKET_ACTIVITY_EVENT_CAP) {
    slackNotif.activity.events.delete(slackNotif.activity.events.keys().next().value);
  }
  return true;
}

function slackNotificationSocketActivityGeneration(notification) {
  return slackNotif.activity.events.get(notification?.id)?.eventSeq || 0;
}

function slackSocketObservationCoversActivity(
  socketObservation,
  conversationId,
  activityTs,
) {
  const baselineTs = socketObservation?.activityBaseline?.get(conversationId);
  if (
    isSlackTimestamp(baselineTs) &&
    compareSlackTimestamps(baselineTs, activityTs) >= 0
  ) {
    // This activity was already known when Slack sent `hello`; the new socket
    // was never responsible for delivering it. Load-bearing after a recycle:
    // otherwise the catch-up that caused the reconnect can indict every fresh
    // generation again until its timestamp ages past the ready-time tolerance.
    return true;
  }
  const marker = slackNotif.activity.events.get(conversationId);
  return Boolean(
    marker &&
      marker.socketGeneration === socketObservation?.generation &&
      isSlackTimestamp(marker.activityTs) &&
      compareSlackTimestamps(marker.activityTs, activityTs) >= 0
  );
}


function updateSlackThreadMentionScan(channel, threadTs, oldest, cursor) {
  const key = `${channel}:${threadTs}`;
  const current = slackNotif.durable.threads[key];
  if (!current) return;
  const nextCursor = typeof cursor === "string" ? cursor.trim().slice(0, 1024) : "";
  const nextOldest = nextCursor && isSlackTimestamp(oldest) ? oldest : null;
  if (
    current.mentionScanCursor === (nextCursor || undefined) &&
    current.mentionScanOldest === (nextOldest || undefined)
  ) {
    return;
  }
  if (nextCursor && nextOldest) {
    current.mentionScanCursor = nextCursor;
    current.mentionScanOldest = nextOldest;
  } else {
    delete current.mentionScanCursor;
    delete current.mentionScanOldest;
  }
  scheduleSlackNotifStateSave();
}



// Persist the v2→v3 migration right away so each restart doesn't re-drop (and
// re-warn about) the same legacy entries.
if (slackNotifState.migrated) saveSlackNotifState();

// Seed the discovery registry with followed threads so the candidate selector can
// reach them immediately (a no-op until an identity is known — then re-seeded by
// setSlackConversationActivityIdentity after it wipes the registry).
seedFollowedSlackThreads();
// Then, once Slack has had time to connect, give the follows saved before Slack
// subscriptions existed their Slack side (syncUnrecordedSlackFollows). Follows
// are Messages' and the notifications' (3.20b): neither on, no sync.
if (on("messages") || on("notifications")) {
  setTimeout(() => {
    syncUnrecordedSlackFollows()?.catch((error) =>
      slackLog.warn("[slack-follow] boot sync failed:", error?.message || error),
    );
  }, SLACK_FOLLOW_SYNC_DELAY_MS).unref();
}

// Newest unread activity ts (seconds) carried by a notification card — what a
// dismissal watermark records and what the dismissed filter compares against.
function slackNotifActivityTs(notification) {
  const ts = parseFloat(notification?.latestTs || "");
  if (Number.isFinite(ts) && ts > 0) return ts;
  const created = Date.parse(notification?.createdAt || "");
  return Number.isFinite(created) ? created / 1000 : null;
}

// A dismiss watermark hides a Slack card only while nothing newer than the
// dismissed activity has arrived. Shared by the /api/slack/notifications endpoint
// filter, the unified connector's read filter, and its retraction backstop, so
// all three silence a read/dismissed card with identical reasoning — the durable
// `slackNotif.durable.dismissed` ledger, never a card's mere absence from a read.
// `notification` is the source-shaped card (its `id` is the bare `conversationId`
// or `conversationId:threadTs`, which is exactly how the ledger is keyed and how
// `entity.raw` from the connector is shaped).
function slackNotificationSurvivesDismissWatermark(notification) {
  const watermark = slackNotif.durable.dismissed[notification?.id];
  if (watermark == null) return true;
  const activityTs = slackNotifActivityTs(notification);
  return activityTs != null && activityTs > watermark;
}

// Dismissing records a per-conversation watermark, NOT a bare conversation id:
// the old id-set model meant clicking a card once silenced that conversation
// permanently — every later DM/mention in it was swallowed. With a watermark,
// only the activity the user actually dismissed stays hidden; anything newer
// brings the card back.
function capSlackDismissWatermarks() {
  const keys = Object.keys(slackNotif.durable.dismissed);
  if (keys.length <= SLACK_NOTIF_DISMISS_CAP) return;
  keys
    .sort((a, b) => slackNotif.durable.dismissed[a] - slackNotif.durable.dismissed[b])
    .slice(0, keys.length - SLACK_NOTIF_DISMISS_CAP)
    .forEach((id) => delete slackNotif.durable.dismissed[id]);
}

// Messages supplies the exact highest Slack timestamp the user actually saw.
// Never fall back to the cache's newest value here: a new arrival can race the
// read receipt and must remain visible rather than being swallowed by it.
function dismissSlackNotifThrough(id, throughTs) {
  if (
    typeof id !== "string" ||
    !id ||
    typeof throughTs !== "string" ||
    !isSlackTimestamp(throughTs)
  ) {
    return false;
  }
  const watermark = Number.parseFloat(throughTs);
  if (!Number.isFinite(watermark) || watermark <= 0) return false;
  const existing = slackNotif.durable.dismissed[id];
  if (existing != null && existing >= watermark) return false;
  slackNotif.durable.dismissed[id] = watermark;
  capSlackDismissWatermarks();
  saveSlackNotifState();
  return true;
}

function dismissSlackNotifs(ids, sourceNotifs = null) {
  const source = sourceNotifs || slackNotif.cache.data?.notifications || [];
  const byId = new Map(source.map((n) => [n.id, n]));
  const nowTs = Date.now() / 1000;
  let changed = false;
  for (const id of ids) {
    if (typeof id !== "string" || !id) continue;
    const watermark = slackNotifActivityTs(byId.get(id)) ?? nowTs;
    const existing = slackNotif.durable.dismissed[id];
    if (existing != null && existing >= watermark) continue;
    slackNotif.durable.dismissed[id] = watermark;
    changed = true;
  }
  capSlackDismissWatermarks();
  if (changed) {
    saveSlackNotifState();
    invalidateSlackNotificationCache();
  }
  return changed;
}

routes.notifications.post("/api/slack/notifications/dismiss", (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids
    : req.body?.id != null
      ? [req.body.id]
      : [];
  if (!ids.length) {
    res.status(400).json({ ok: false, code: "invalid_request", error: "Provide a notification id to dismiss." });
    return;
  }
  dismissSlackNotifs(ids);
  res.json({ ok: true });
});

routes.notifications.post("/api/slack/notifications/clear", async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.filter((id) => typeof id === "string")
    : null;
  if (ids && ids.length) {
    dismissSlackNotifs(ids);
    res.json({ ok: true });
    return;
  }
  // No ids supplied: dismiss everything Slack currently reports as unread. Pass
  // the fresh read as the watermark source — the cache may be stale or empty.
  const result = await withSlackNotificationReadDeadline(async (signal) => {
    let current = await slackReader.read({ signal });
    if (!signal.aborted && !slackNotificationResultIsCurrent(current)) {
      current = await slackReader.read({ signal });
    }
    return current;
  });
  if (!slackNotificationResultIsCurrent(result)) {
    res.status(409).json({ ok: false, code: "slack_identity_changed", error: "Slack connection changed. Try clearing again." });
    return;
  }
  const all = result.notifications || [];
  dismissSlackNotifs(
    all.map((n) => n.id),
    all,
  );
  res.json({ ok: true });
});

// Just the per-channel notification levels, with no Slack traffic at all — local
// state only. The Messages page needs the levels to hide muted destinations, and
// must not have to trigger /api/slack/notifications' full unread sweep to get them.
routes.levels.get("/api/slack/notifications/channels", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    levels: SLACK_NOTIFY_LEVELS,
    channels: Object.entries(slackNotif.durable.channels).map(([id, entry]) => ({
      id,
      name: entry?.name || "",
      level: slackChannelNotifyLevel(id),
    })),
  });
});

// Every joined channel, for the widget's "Mute channels…" picker (see
// readSlackChannelDirectory). Unlike /channels above this can reach Slack, so it
// rides the Messages identity fence and error mapping.
routes.notifications.get("/api/slack/notifications/channel-directory", async (_req, res) => {
  try {
    requireSlackMessageToken();
    const result = await withSlackMessageIdentity(({ token, priority }) =>
      readSlackChannelDirectory(token, priority),
    );
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (error) {
    sendSlackMessageError(res, error);
  }
});

// Set a channel's notification level: "all" (every message, the default),
// "mentions-broadcasts" (@you plus @channel/@here), "mentions" (@you only), or
// "muted" (nothing). (See the section comment — Slack's own per-channel prefs
// aren't readable, so the level is kept here.) The legacy 2-value `mode` body is
// still accepted: a tab running older frontend code keeps posting it.
routes.levels.post("/api/slack/notifications/mode", async (req, res) => {
  const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
  // An explicit `level` wins; a legacy `mode`-only body is translated (its
  // "mentions" meant mention-OR-@channel, which is `mentions-broadcasts`).
  const level =
    req.body?.level == null
      ? slackNotifyLevelFromLegacyMode(req.body?.mode)
      : req.body.level;
  if (!isSlackIdShape(id) || !isSlackNotifyLevel(level)) {
    res.status(400).json({
      ok: false,
      code: "invalid_request",
      error: `Provide a conversation id and a level of ${SLACK_NOTIFY_LEVELS
        .map((value) => `'${value}'`)
        .join(", ")}.`,
    });
    return;
  }
  const name = typeof req.body?.name === "string" ? req.body.name : "";
  if (level === SLACK_NOTIFY_DEFAULT_LEVEL) {
    delete slackNotif.durable.channels[id];
  } else {
    if (
      !Object.prototype.hasOwnProperty.call(slackNotif.durable.channels, id) &&
      Object.keys(slackNotif.durable.channels).length >= SLACK_NOTIF_CHANNEL_CAP
    ) {
      res.status(429).json({
        ok: false,
        code: "too_many_channel_levels",
        error: "Too many per-channel notification levels are stored.",
      });
      return;
    }
    slackNotif.durable.channels[id] = { name: name || slackNotif.durable.channels[id]?.name || "", level };
  }
  // Synchronous, not the debounced save: a level change is user intent and must
  // survive a crash in the next 500ms.
  saveSlackNotifState();
  // Force a read while retaining unrelated observations; the merge applies the
  // new policy and the explicit retraction below handles already-live cards.
  invalidateSlackNotificationCache();
  // Filtering the source only stops FUTURE cards. Anything already live has to be
  // retracted explicitly — see retractSilencedSlackNotifications.
  const retracted = await retractSilencedSlackNotifications(id);
  res.json({ ok: true, level, retracted });
});

// The threads the user has chosen to follow. Local state only, no Slack traffic —
// the Messages page reads this to light the Follow control on thread surfaces.
routes.levels.get("/api/slack/notifications/threads", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    threads: Object.values(slackNotif.durable.threadSubscriptions).map((entry) => ({
      conversationId: entry.channel,
      threadTs: entry.threadTs,
      name: entry.name || "",
    })),
  });
});

async function refreshSlackFollowTarget(conversationId, threadTs, activityTs) {
  // The reader's target lane: none while notifications is off (3.20b).
  if (!on("notifications")) return false;
  const activityIdentity = currentSlackActivityIdentity();
  const notificationIdentity = slackNotificationIdentitySnapshot();
  const ownerKey = slackActivityIdentityKey(
    activityIdentity?.teamId,
    activityIdentity?.viewerId,
  );
  if (!ownerKey || !notificationIdentity.token) return false;
  await slackReader.performTargetRefresh([{
    epoch: notificationIdentity.epoch,
    token: notificationIdentity.token,
    ownerKey,
    conversationId,
    threadTs,
    // Read the matching conversation slice too. If it contains only this
    // thread's replies, that positive proof transfers the old parent fallback
    // to the thread card without waiting for a broad reconstruction.
    includeConversation: true,
    activityTs,
    conversationActivityTs: activityTs,
    mentionActivityTs: null,
    attempts: 0,
    notBeforeAt: 0,
    deferredPayloads: [],
  }]);
  return true;
}

// Follow ("subscribe to") a thread, or unfollow it. A followed thread surfaces
// its "N new replies" notification card on EVERY reply — overriding Slack's own
// auto-subscribe flag AND the channel notify level (even a muted channel), the
// report-viewer equivalent of Slack's "Get notified about this thread". It also
// subscribes the thread in Slack (syncSlackFollowSubscription), so Slack keeps a
// read cursor for it and a read on another device clears the card here; that
// sync failing never fails a follow, which still notifies you HERE; an unfollow
// of a thread the follow subscribed fails (502) until Slack confirms the
// unsubscribe. The response's `slack` says what happened there (absent when
// nothing was sent).
routes.levels.post("/api/slack/notifications/thread", async (req, res) => {
  const conversationId =
    typeof req.body?.conversationId === "string" ? req.body.conversationId.trim() : "";
  const threadTs = typeof req.body?.threadTs === "string" ? req.body.threadTs.trim() : "";
  const name = typeof req.body?.name === "string" ? req.body.name : "";
  const followed = req.body?.followed === true || req.body?.followed === "true";
  // The SAME timestamp validator registerSlackThread uses (isSlackTimestamp, ≤16
  // digit seconds). A looser check here accepted a 17–20-digit threadTs that
  // setSlackThreadFollowed persisted but registerSlackThread then rejected —
  // followed-but-never-tracked. One validator closes that gap.
  if (!isSlackIdShape(conversationId) || !isSlackTimestamp(threadTs)) {
    res.status(400).json({ ok: false, code: "invalid_request", error: "Provide a conversation id and a thread timestamp." });
    return;
  }
  const key = slackThreadSubscriptionKey(conversationId, threadTs);
  let result = null;
  let slack = null;
  let slackOff = false;
  await withSlackFollowLock(key, async () => {
    const prior = slackNotif.durable.threadSubscriptions[key];
    if (!followed && prior?.upstream === "added") {
      // Unsubscribe in Slack first. An unfollow that can't reach Slack fails as
      // a whole and keeps the follow (and its record), so a subscription this
      // follow added is never left in Slack with nothing here to remove it.
      // With Slack turned off in Settings (2.9b) that is the gated upstream
      // writes' 409, not a 502 whose "Try again" cannot succeed.
      if (!integrationEnabled("slack")) {
        slackOff = true;
        return;
      }
      slack = await syncSlackFollowSubscription(conversationId, threadTs, false);
      if (!slack.ok) return;
    }
    result = setSlackThreadFollowed(conversationId, threadTs, name, followed);
    // A click is the explicit retry of a "failed" or unrecorded add. With no
    // Slack connected the entry stays unrecorded, for the boot sync. Over a
    // newer version's file (read-only) the follow is session-only, as every
    // change is: an add whose record can't be saved would be orphaned.
    if (
      result.ok &&
      followed &&
      slackUserToken() &&
      !slackNotifStateStore.isReadOnly() &&
      prior?.upstream !== "added" &&
      prior?.upstream !== "existing"
    ) {
      slack = await syncSlackFollowSubscription(conversationId, threadTs, true);
    }
  });
  if (slackOff && refuseDisabledIntegration(res, "slack")) return;
  if (!result) {
    res.status(502).json({
      ok: false,
      code: slack?.code || "not_configured",
      error: `Couldn't unsubscribe the thread in Slack (${slack?.code || "not_configured"}), so it is still followed. Try again.`,
    });
    return;
  }
  if (!result.ok) {
    res.status(429).json({ ok: false, code: "too_many_followed_threads", error: "Too many followed threads are stored." });
    return;
  }
  // A follow only ADDS visibility (nothing live to retract); an unfollow may need
  // to pull a card the channel level no longer permits — same watermarked-dismiss
  // path a level change uses (see retractSilencedSlackNotifications).
  let retracted = 0;
  if (followed) {
    const tracked = slackNotif.durable.threads[`${conversationId}:${threadTs}`];
    // A follow is an exact-thread visibility change, not a reason to crawl the
    // whole workspace. Complete one target-lane observation before acknowledging
    // the follow, so a subsequent read cannot race an older queued observation.
    // If identity/Slack is unavailable, the 60s rotation and five-minute broad
    // reconstruction remain the fail-open correctness backstops.
    try {
      await refreshSlackFollowTarget(
        conversationId,
        threadTs,
        tracked?.lastActivityTs || threadTs,
      );
    } catch (error) {
      if (SLACK_DEBUG) {
        slackLog.warn("Slack followed-thread target refresh deferred:", error.message);
      }
    }
  } else {
    invalidateSlackNotificationCache();
    retracted = await retractSilencedSlackNotifications(
      conversationId,
      slack?.removed ? { unsubscribedThreadTs: threadTs } : {},
    );
  }
  res.json({ ok: true, followed, retracted, ...(slack ? { slack } : {}) });
});

// "Connect" flow: validate a pasted Slack user token via auth.test and/or an
// app-level token (xapp-, real-time Socket Mode push: see the Socket Mode section
// below) by opening a connection, then store both in one write
// (storeConnectValues) and apply them, so the widget populates without a server
// restart. Either token failing a check stores and applies neither.
app.post("/api/slack/notifications/connect", async (req, res) => {
  const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
  const appToken = typeof req.body?.appToken === "string" ? req.body.appToken.trim() : "";
  if (!key && !appToken) {
    res.status(400).json({ ok: false, code: "token_required", error: "Paste a Slack user token." });
    return;
  }
  // Shape first, before the isolation wall and any upstream call or write.
  if ((key && !CONNECT_SLACK_TOKEN_RE.test(key)) || (appToken && !CONNECT_SLACK_TOKEN_RE.test(appToken))) {
    res.status(400).json({
      ok: false,
      code: "invalid_token",
      error: "That doesn't look like a Slack token (one line of visible characters, no spaces).",
    });
    return;
  }
  // The upstream guard's refusal (403 upstream-refused) names the mode, its
  // reason and the fix (config.js).
  if (refuseUpstream(res, "Slack Connect", [readRow("slack.apiBase")])) return;
  if (appToken && refuseUpstream(res, "Slack Socket Mode", [readRow("slack.socket.connectionsOpenUrl")])) return;
  // After the guard (its 403 names the real problem on an isolated instance),
  // before Slack is called: both tokens' env override.
  const entries = [...(key ? [["slack.userToken", key]] : []), ...(appToken ? [["slack.appToken", appToken]] : [])];
  if (refuseOverriddenConnect(res, entries)) return;
  // An env line keeping Slack off (2.9b): the tokens would be stored unused.
  if (integrationForcedOff("slack")) {
    // The core helper's body (settings' setting-overridden), in the envelope.
    res.status(409).json({ ok: false, ...settingOverriddenBody("slack") });
    return;
  }

  // User token (drives the widget). Required unless the caller is only updating
  // the app token on an already-connected widget.
  let auth = null;
  if (key) {
    try {
      auth = await slackApiGet("auth.test", key);
    } catch (error) {
      res.status(502).json({ ok: false, code: "slack_unavailable", error: error.message || "Couldn't reach Slack." });
      return;
    }
    if (!auth.ok) {
      res.status(400).json({
        ok: false,
        code: "token_rejected",
        error: auth.error ? slackErrorMessage(auth.error) : "That token didn't work. Check it and try again.",
      });
      return;
    }
  }

  // App-level token (optional): enables real-time push. Validate it by opening a
  // Socket Mode connection — Slack only hands back a wss URL for a good token.
  if (appToken) {
    if (!appToken.startsWith("xapp-")) {
      res.status(400).json({ ok: false, code: "invalid_token", error: "The app-level token should start with xapp-." });
      return;
    }
    let data;
    try {
      // Same resilient open (retries:2) the supervisor uses, so a first attempt
      // over a stale post-wake undici socket no longer fails the Connect verify.
      ({ data } = await openSlackSocketUrl(appToken, {
        fetchResilient,
        readResilientJson,
        url: SLACK_CONNECTIONS_OPEN_URL,
        timeoutMs: SLACK_SOCKET_CONNECT_TIMEOUT_MS,
      }));
    } catch (error) {
      res.status(502).json({
        ok: false,
        code: "slack_unavailable",
        error: error.message || "Couldn't reach Slack to verify the app token.",
      });
      return;
    }
    if (!data.ok) {
      res.status(400).json({
        ok: false,
        code: "token_rejected",
        error:
          data.error === "invalid_auth"
            ? "That app-level token isn't valid. Make sure it starts with xapp- and has connections:write."
            : `Slack rejected the app token: ${data.error || "unknown error"}`,
      });
      return;
    }
    if (!upstreamAllowed(data.url)) {
      res.status(400).json({
        ok: false,
        code: "non_loopback_socket",
        error: "The isolated Slack mock returned a non-loopback WebSocket target.",
      });
      return;
    }
  }

  // Capture what the write replaces BEFORE it (credentialEnv reads the store
  // live), then turn Slack on (2.9b: a refusal stores nothing; a failed write
  // puts the setting back), write and apply
  // in this one synchronous turn. The stored token, whatever the setting: a
  // same-token reconnect of a Slack that was off is no identity change.
  const previousSlackToken = slackStoredUserToken();
  const previousAppId = slackAppIdFromAppToken(credentialEnv.SLACK_APP_TOKEN);
  const enabled = enableIntegrationsForConnect(res, ["slack"], "Slack");
  if (!enabled) return;
  const slackWhat = appToken ? (key ? "the Slack tokens" : "the Slack app token") : "the Slack token";
  if (!storeConnectValues(res, entries, slackWhat)) {
    undoConnectEnable(enabled, slackWhat);
    return;
  }
  if (on("notifications")) notificationStore?.setBacklogFloor?.("slack", Date.now());
  if (key) {
    // A same-token reconnect is also how an installation refreshes newly
    // granted scopes. Refresh read/status state in that case, but do not turn a
    // concurrently completing write into a false identity change or discard
    // its command-dedupe record.
    const slackIdentityChanged = previousSlackToken !== key;
    reconcileSlackNotificationOwner(auth.team_id || null, auth.user_id || null);
    if (slackIdentityChanged) {
      slackNotif.identityEpoch += 1;
      resetSlackNotif("timing");
    }
    invalidateSlackNotificationCache({ preserve: !slackIdentityChanged });
    if (slackIdentityChanged) {
      clearSlackUserNames();
      clearSlackMessageCache();
    } else {
      slackMessageStatusCache = { token: "", at: 0, data: null };
      slackMessageService.refreshConnection?.();
    }
    // The token was just verified by auth.test. Publish its identity to the
    // restored Wake manager immediately instead of waiting for Messages UI or
    // the much broader legacy notification scan to run.
    setSlackConversationActivityIdentity(auth.team_id || null, auth.user_id || null);
    // After the clear: a rotated token for the same person gets its durable
    // names back at once; a different person starts empty (the file is forgotten).
    adoptSlackUserNameIdentity(slackActivityIdentityKey(auth.team_id, auth.user_id));
  }
  if (appToken) {
    // Silent-delivery evidence belongs to one app; a token for a different
    // app starts over (the same app re-entered keeps its state and card).
    if (slackAppIdFromAppToken(appToken) !== previousAppId) slackEventDelivery.reset("app token changed");
    // On the relay the app token only names the app; its connection stays.
    if (slackRealtimeTransport() === "socket") slackSocketSupervisor.restart();
  }

  res.json({ ok: true, viewer: { name: auth?.user || "" }, realtime: slackRealtimeConfigured() });
  if (enabled.length || (key && slackWorkersStopped)) {
    // The Connect that turned Slack on, or the first after a Disconnect,
    // starts what was not running: the socket (no-op when it restarted above
    // or there is no app token), the recovery loop and the Wake manager.
    startSlackWorkers();
  } else if (key) {
    slackWakeManager?.refresh().catch((error) => {
      slackLog.warn("Slack Wake refresh after Connect failed:", error.message);
    });
  }
});

// Disconnect's Slack steps 3 and 4 (server.js purgeIntegration runs them
// through the slack.core service): `pending` is the Wake registry's purge.
function purge({ fileStep, rel, purged }) {
  let pending = null;
    stopSlackWorkers("disconnected");
    if (slackWakeManager) pending = { name: rel(slackWakeManager.registryPath), promise: slackWakeManager.purge() };
    // No Wake manager while messages is off: the registry file alone.
    else fileStep("slack-wake-watches.json", () => fsSync.rmSync(path.join(STATE_DIR, "slack-wake-watches.json"), { force: true }));
    slackNotif.identityEpoch += 1;
    // The owner/identity resets the Connect of another account runs, without
    // forgetSource's per-card resolutions (purgeSource follows).
    resetSlackNotif("owner", { forget: false });
    resetSlackNotif("identity", { next: null });
    clearSlackUserNames();
    fileStep(rel(SLACK_USER_NAMES_PATH), () => slackUserNameStore.purge());
    clearSlackMessageCache();
    // No search service while messages and askSlack are off: the file alone.
    fileStep("slack-search-history.json", () => (slackServices.names.search
      ? slackServices.names.search.purgeHistory()
      : fsSync.rmSync(path.join(STATE_DIR, "slack-search-history.json"), { force: true })));
    // The resets above saved the emptied state; this write says whether the
    // old one (levels, watermarks, the last notification read) left the disk.
    // purge() writes it even over a newer version's file (read-only until now):
    // that file holds only Slack's data, so Disconnect rewrites it too.
    fileStep(rel(SLACK_NOTIF_STATE_PATH), () => slackNotifStateStore.purge(buildSlackNotifSnapshot()), "could not be rewritten");
    purged.push("slack caches");
  return pending;
}

// --- Slack real-time (Socket Mode) ------------------------------------------
// Polling alone lagged up to ~2 min (60s client poll + 60s server cache). A
// localhost server can't take Slack's HTTP webhooks (no public URL) and RTM is
// deprecated, but Socket Mode fits: the server opens an OUTBOUND WebSocket to
// Slack and receives the signed-in user's own message events ("workspace
// events", perspectival to the installing user) live. An envelope that names
// the configured viewer can publish a locally-decidable provisional card at
// once; an independent exact-target REST lane then enriches or retracts it.
// Ambiguous app-scoped envelopes stay REST-gated, and a throttled full
// reconstruction remains the fail-open correctness backstop.
// Results reach the browser over SSE. Requires an app-level
// token (xapp-, connections:write) alongside the user token; see
// docs/slack-app-manifest.yaml.
const SLACK_CONNECTIONS_OPEN_URL = readRow("slack.socket.connectionsOpenUrl");
// Socket events also take a tiny, independent fast lane through the SAME card
// builder, restricted to the affected conversation/thread. This debounce only
// coalesces a burst; unlike the full reconstruction throttle above it is not a
// user-visible delay.
const SLACK_EVENT_TARGET_DEBOUNCE_MS = readRow("slack.notif.eventTargetDebounceMs");
const SLACK_EVENT_TARGET_BATCH_CAP = 16;
const SLACK_EVENT_TARGET_QUEUE_CAP = 512;
const SLACK_EVENT_TARGET_PROOF_ATTEMPTS = 4;
const SLACK_EVENT_TARGET_DEFERRED_EVENT_CAP = 16;
const SLACK_EVENT_TARGET_RETRY_BASE_MS = 150;
const slackEventClients = new Set(); // SSE responses subscribed to the widget
// The SSE `retry:` the preamble advertises (ms; matches the requests plugin's).
const SSE_RETRY_MS = 500;

// Conversation ids whose timeline changed since the last SSE push, so a client
// with that channel/DM/thread already open can refresh JUST that timeline
// instead of every open view. Accumulated across coalesced Socket Mode frames
// (one broadcast can represent several messages) and drained on each broadcast.
// An empty/absent set on the wire means "no per-conversation hint" — the client
// still refreshes its notification indexes; it just skips a targeted timeline
// reload. Capped so a broadcast stall can't let it grow without bound.
const slackPendingChangedConversations = new Set();
const SLACK_CHANGED_CONVERSATIONS_CAP = 512;

function noteSlackChangedConversation(conversationId) {
  if (
    typeof conversationId !== "string" ||
    !isSlackIdShape(conversationId) ||
    slackPendingChangedConversations.size >= SLACK_CHANGED_CONVERSATIONS_CAP
  ) {
    return;
  }
  slackPendingChangedConversations.add(conversationId);
}

// The Socket Mode lifecycle state (the former 11 module lets) now lives inside
// createSlackSocketSupervisor (slack-socket-supervisor.js); the supervisor is
// constructed below once handleSlackSocketFrame and the reader catch-up hooks are
// in scope.

// Half-open detection for the Socket Mode ws (a laptop changes networks and the
// old interface goes away, but the TCP connection stays "ESTABLISHED" locally
// forever — realtime push silently dies with no close event; the 2026-06-15
// stranded-socket incident). We probe with a periodic ping AND count Slack's own
// server keepalive pings as liveness — see slack-socket-heartbeat.js for the
// full rationale (ignoring inbound pings was the cause of the reconnect churn:
// a quiet-but-live socket was terminated every heartbeat and reconnected in a
// loop). The socket is declared dead only after deadMs of TOTAL inbound silence.
const SLACK_SOCKET_HEARTBEAT_MS = readRow("slack.socket.heartbeatMs");
const SLACK_SOCKET_DEAD_MS = readRow("slack.socket.deadMs");
const SLACK_SOCKET_CONNECT_TIMEOUT_MS = readRow("slack.socket.connectTimeoutMs");
const SLACK_SOCKET_HELLO_TIMEOUT_MS = readRow("slack.socket.helloTimeoutMs");
const SLACK_SOCKET_RECONNECT_BASE_MS = readRow("slack.socket.reconnectBaseMs");
const SLACK_SOCKET_STABLE_MS = readRow("slack.socket.stableMs");

// The realtime connection as the notification reader judges it (its
// missed-activity evidence and recycle): the supervisor's observation(), so the
// reader's many call sites stay unchanged. A relay connection replaying a
// backlog is not yet accountable for live delivery, since events Slack sends
// meanwhile queue behind the backlog: it reports `replaying` while a batch is
// open, and after a drain its readyAt moves up to the drain. Socket Mode's
// observation passes through unchanged. (Defined as a function so it is in
// scope above the supervisor construction; it is only ever CALLED at request
// time.)
function currentSlackSocketObservation() {
  const observation = slackSocketSupervisor.observation();
  if (!observation.ready || slackRealtimeTransport() !== "relay") return observation;
  const liveSince = slackRelayInbox.liveSince(observation.generation);
  if (liveSince == null) return { ...observation, replaying: true };
  return { ...observation, readyAt: Math.max(observation.readyAt, liveSince) };
}

// The first hello gets one bounded pass as well: boot's full read may have taken
// its snapshot before a slow Socket handshake completed. This is still only a
// small rotating observation, never a second broad boot sweep.
slackNotif.recovery.needsReadyCatchup = true;

// Slack can disable an app's event subscriptions while its Socket Mode
// connection stays healthy (more than 95% failed deliveries over an hour, e.g.
// a laptop asleep with no connection open; re-enabling is manual). The monitor
// (slack-event-delivery.js) counts every frame and, after this long of a
// healthy socket with zero events_api frames while REST reads keep proving
// missed activity, raises ONE system card and backs off the missed-activity
// recycles. 0 disables the detector; isolated instances (no app token) are inert.
// The row's default is slack-event-delivery.js's SLACK_EVENTS_SILENT_WINDOW_MS
// (probe-config-schema pins the two together).
const SLACK_EVENTS_SILENT_MS = readRow("slack.eventsSilentMs");
const SLACK_EVENTS_SILENT_CARD_KEY = "slack-events-silent";

// The system card's text stays byte-stable for a given window and transport
// (the store's identical-content guard is what keeps a re-report from
// re-alerting); the app id only picks the settings link.
function slackEventsSilentCardBody(minutes) {
  if (slackRealtimeTransport() === "relay") {
    return (
      `The events relay is connected, but Slack has sent it no events for ${minutes}+ minutes while ` +
      "new messages arrived, so Slack cards now come only from the slower backup reads. Slack turns " +
      "an app's events off after about an hour of failed deliveries to its Request URL (for example " +
      "while the relay was down). Turn them back on in the app's Event Subscriptions settings, where " +
      "Slack verifies the Request URL again."
    );
  }
  return (
    `Socket Mode is connected, but Slack has sent no events for ${minutes}+ minutes while new ` +
    "messages arrived, so Slack cards now come only from the slower backup reads. Slack turns " +
    "an app's events off after about an hour of failed deliveries (for example while this " +
    "server was asleep or down). Turn them back on in the app's Event Subscriptions settings."
  );
}

function publishSlackEventsSilentCard({ active, reason, wasActive }) {
  if (!notificationStore) return;
  if (!active) {
    const existing = notificationStore.get(`system:${SLACK_EVENTS_SILENT_CARD_KEY}`);
    if (!existing || existing.state === "resolved-upstream") return;
    notificationStore.clearSystem(SLACK_EVENTS_SILENT_CARD_KEY);
    // The monitor logs a clear of its own state; a card restored from the
    // store (raised by a previous run) is cleared quietly otherwise.
    if (!wasActive) {
      slackLog.info(
        `Slack event delivery: cleared the "stopped sending live events" card an earlier run raised (${reason || "cleared"}).`,
      );
    }
    return;
  }
  const appId = slackConfiguredAppId();
  const minutes = Math.max(1, Math.round(SLACK_EVENTS_SILENT_MS / 60_000));
  notificationStore.reportSystem({
    type: "slack-events-silent",
    key: SLACK_EVENTS_SILENT_CARD_KEY,
    title: "Slack stopped sending live events",
    body: slackEventsSilentCardBody(minutes),
    priority: "action",
    deepLink: appId
      ? `https://api.slack.com/apps/${appId}/event-subscriptions`
      : "https://api.slack.com/apps",
    raw: {
      appId: appId || null,
      linkLabel: appId ? "Open Event Subscriptions" : "Open Slack app settings",
      windowMs: SLACK_EVENTS_SILENT_MS,
    },
  });
}

const slackEventDelivery = createSlackEventDeliveryMonitor({
  windowMs: SLACK_EVENTS_SILENT_MS,
  isEnabled: slackRealtimeConfigured,
  transport: slackRealtimeTransport,
  onSilentChange: publishSlackEventsSilentCard,
  log: createLogger("slack-events"),
});

function startSlackSocketHeartbeat(ws) {
  attachSlackHeartbeat(ws, {
    intervalMs: SLACK_SOCKET_HEARTBEAT_MS,
    deadMs: SLACK_SOCKET_DEAD_MS,
    log: (message) => slackSocketLog.warn(message),
    // A half-open socket was never healthy: restart the silent-delivery span.
    // Observe-only; the heartbeat module itself terminates the socket.
    onStale: () => slackEventDelivery.noteHeartbeatDead(),
    // The relay never pings first; its Worker answers this application ping
    // and protocol pings alike, so after a wake a half-open relay socket goes
    // quiet and is terminated like a half-open Socket Mode one.
    appPingFrame: slackRealtimeTransport() === "relay" ? SLACK_RELAY_PING_FRAME : null,
    label: slackRealtimeLabel(),
    setInterval: featureTimers.realtime.setInterval,
    clearInterval: featureTimers.realtime.clearInterval,
  });
}

// Relay replay batching + event_id dedupe (slack-events-relay.js). A hello
// announcing a buffered backlog defers the ready catch-up to the end of the
// replay, and frames that waited 30s+ in the relay (a nap the socket survived)
// batch the same way: ONE bounded read after the backlog, never one REST read
// per replayed event (Tier-3 limits).
const slackRelayInbox = createSlackRelayInbox({
  onReplayDrained: onSlackRelayReplayDrained,
  setTimeoutFn: featureTimers.realtime.setTimeout,
  clearTimeoutFn: featureTimers.realtime.clearTimeout,
});

function onSlackRelayReplayDrained({ generation, frames, expected, reason, durationMs }) {
  // A newer connection (or shutdown) owns the catch-up now.
  if (ctx.isShuttingDown() || generation !== slackSocketSupervisor.observation().generation) return;
  slackLog.info(
    `Slack events relay: replayed ${frames}${expected == null ? "" : `/${expected}`} buffered ` +
      `event${frames === 1 ? "" : "s"} in ${Math.round(durationMs)}ms (${reason}); one catch-up read.`,
  );
  // The replayed events were applied as hints only; this read builds their cards.
  // With notifications off (3.20b) no read: Messages gets the changed hints.
  if (!on("notifications")) {
    broadcastSlackChange();
    return;
  }
  if (frames > 0) slackNotif.recovery.needsReadyCatchup = true;
  slackReader.requestSocketReadyCatchup();
}

// The relay's hello names the app (null when its buffer is empty); every event
// body names it too (api_app_id), so the newest valid one wins.
function noteSlackRelayAppId(appId) {
  if (typeof appId === "string" && isSlackAppId(appId)) slackServices.identity.relayAppId = appId;
}

function noteSlackRelayHello(generation, msg) {
  noteSlackRelayAppId(msg.connection_info?.app_id);
  slackRelayInbox.noteHello(generation, msg.relay);
}

// The relay closes an older connection with 4000 "replaced" when a newer one
// takes over. Taking it straight back would start a tug-of-war with that other
// consumer (and its ACKs delete events this server then never sees), so the
// next reconnect waits.
function slackRealtimeReconnectFloorAfterClose(code) {
  if (slackRealtimeTransport() !== "relay" || code !== SLACK_RELAY_REPLACED_CLOSE_CODE) return 0;
  slackLog.warn(
    "Slack events relay: another consumer replaced this connection (another Scriptorium with " +
      `this SLACK_RELAY_URL and SLACK_RELAY_TOKEN?); reconnecting in ${SLACK_RELAY_REPLACED_RECONNECT_FLOOR_MS / 1000}s.`,
  );
  return SLACK_RELAY_REPLACED_RECONNECT_FLOOR_MS;
}

// socketDelivery for /api/slack/messages/status: the monitor's view plus, on
// the relay, the replay batches and the dedupe set's size.
function slackEventDeliverySnapshot() {
  const snapshot = slackEventDelivery.snapshot();
  // The realtime feature off (3.20b): nothing connects, and the transport says so.
  if (!on("realtime")) return { ...snapshot, transport: "off" };
  if (snapshot.transport !== "relay") return snapshot;
  return { ...snapshot, relay: { ...snapshot.relay, ...slackRelayInbox.snapshot() } };
}

function broadcastSlackChangeForConversations(conversationIds) {
  const conversations = [
    ...new Set(
      [...conversationIds].filter(
        (id) => typeof id === "string" && isSlackIdShape(id),
      ),
    ),
  ];
  const data = {
    changedAt: new Date().toISOString(),
    conversations,
  };
  // Both paths get every change (5.19): the events socket's `slack` topic
  // ({type:"slack", seq, payload: data}) and each deprecated SSE client
  // (`event: slack-changed`, the same data).
  ctx.events.publish("slack", data);
  const payload = JSON.stringify(data);
  for (const res of slackEventClients) {
    try {
      res.write("event: slack-changed\n");
      res.write(`data: ${payload}\n\n`);
    } catch {
      /* dead client; its close handler removes it */
    }
  }
}

function broadcastSlackChange() {
  const conversations = [...slackPendingChangedConversations];
  slackPendingChangedConversations.clear();
  broadcastSlackChangeForConversations(conversations);
}

// Handle one Socket Mode frame. Slack requires an ACK ({envelope_id}) within 3s
// for every enveloped message or it retries and eventually drops the socket, so
// ACK first, then do work.
function slackSocketPayloadMatchesActivityIdentity(payload) {
  const identity = currentSlackActivityIdentity();
  if (!identity) return false;
  const eventTeamId = payload?.team_id || payload?.event?.team || null;
  if (eventTeamId && eventTeamId !== identity.teamId) return false;
  // Events API includes only one representative authorization when an event is
  // visible through multiple installations. It is not an exhaustive viewer
  // list, so rejecting a same-team event because that one entry names another
  // installer silently loses valid activity. The targeted REST proof below is
  // still scoped to this app's configured user token.
  return true;
}

function slackSocketPayloadExplicitlyAuthorizesActivityIdentity(payload) {
  const identity = currentSlackActivityIdentity();
  if (!identity) return false;
  const eventTeamId = payload?.team_id || payload?.event?.team || null;
  if (!eventTeamId || eventTeamId !== identity.teamId) return false;
  return (Array.isArray(payload?.authorizations) ? payload.authorizations : [])
    .some((authorization) => authorization?.user_id === identity.viewerId);
}

function slackSocketThreadParticipantHint(event, viewerId) {
  return Boolean(
    viewerId &&
      (event?.user === viewerId ||
        event?.parent_user_id === viewerId ||
        slackReferencedUserIds(event).includes(viewerId)),
  );
}

// Apply viewer-owned activity only after either the envelope names this viewer
// explicitly or an exact REST target read proves that the configured user can
// see activity at least as new as the event. Socket Mode is app-scoped and can
// otherwise carry a same-team event belonging solely to another installation.
function applySlackProvedSocketPayload(payload) {
  if (!slackSocketPayloadMatchesActivityIdentity(payload)) return;
  const event = payload?.event;
  if (
    event?.type === "message" ||
    event?.type === "reaction_added" ||
    event?.type === "reaction_removed"
  ) {
    slackWakeManager?.observe({ type: "events_api", payload }).catch((error) => {
      slackLog.warn("Slack Wake event handling failed:", error.message);
    });
  }
  if (
    event?.type !== "message" ||
    SLACK_REALTIME_IGNORED_SUBTYPES.has(event.subtype)
  ) {
    return;
  }
  if (!slackMessageIsNotificationActivity(event)) return;
  registerSlackProvedMessageActivity(event);
}

// The local indexes a proved message event feeds: the thread registry, the
// Socket activity marker and the conversation activity index (scan order).
function registerSlackProvedMessageActivity(event) {
  if (event.thread_ts) {
    registerSlackThread(event.channel, event.thread_ts, event.ts, {
      participantHint: slackSocketThreadParticipantHint(
        event,
        currentSlackActivityIdentity()?.viewerId,
      ),
    });
  }
  registerSlackSocketActivityEvent(
    event.channel,
    event.thread_ts || null,
    event.ts || null,
  );
  if (!event.thread_ts || event.subtype === "thread_broadcast") {
    registerSlackConversationActivity(event.channel, event.ts);
  }
}

// A replayed relay event: Slack delivered it to the relay while this server was
// away, suspended or between connections. Already ACKed, it is applied ONLY as
// cheap local hints: the changed-conversation SSE mark, and when the envelope
// names this viewer, the indexes a proved live event feeds. Never a provisional
// card, an exact-target REST read or a Wake observation (Wake's own poll
// catches up), so a replay of thousands of events costs no REST at all; the ONE
// catch-up read after the replay drains (onSlackRelayReplayDrained) builds the
// cards.
function applySlackRelayReplayHints(payload, explicitlyAuthorized) {
  const event = payload?.event;
  if (event?.type !== "message" || SLACK_REALTIME_IGNORED_SUBTYPES.has(event.subtype)) return;
  if (!slackMessageIsNotificationActivity(event)) return;
  noteSlackChangedConversation(event.channel);
  if (explicitlyAuthorized) registerSlackProvedMessageActivity(event);
}

function handleSlackSocketFrame(ws, raw, generation) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (msg.envelope_id) {
    try {
      ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
    } catch {
      /* socket gone; reconnect handles it */
    }
  }
  const relay = slackRealtimeTransport() === "relay";
  // The relay's answer to our application ping: liveness only (the heartbeat
  // already counted it), not a delivery frame.
  if (relay && msg.type === SLACK_RELAY_PONG_TYPE) return msg.type;
  if (msg.type === "disconnect") {
    slackEventDelivery.noteFrame(generation, {
      type: msg.type,
      disconnectReason: msg.reason,
    });
    // Slack is cycling this connection (refresh_requested ~hourly, or a warning;
    // the relay's relay_shutdown). Close and let the close handler reopen.
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return msg.type;
  }
  if (msg.type !== "events_api") {
    const hello = msg.type === "hello";
    slackEventDelivery.noteFrame(generation, {
      type: msg.type,
      numConnections: hello ? msg.num_connections : null,
      relay: relay && hello ? msg.relay : null,
    });
    if (relay && hello) noteSlackRelayHello(generation, msg);
    return msg.type;
  }
  handleSlackEventsApiFrame(msg, generation, relay);
  return msg.type;
}

function handleSlackEventsApiFrame(msg, generation, relay) {
  const payload = msg.payload;
  // Buffered before this connection, or held 30s+ in the relay (a backlog
  // that built while this server was suspended arrives as replay:false).
  const replay = relay && slackRelayInbox.isReplayFrame(msg.relay);
  if (replay) slackRelayInbox.noteReplayFrame(generation);
  // The relay re-sends an un-ACKed frame after a reconnect, and Slack can retry
  // a delivery the relay already forwarded: apply each event_id once.
  if (relay && slackRelayInbox.isDuplicate(payload?.event_id)) {
    slackEventDelivery.noteFrame(generation, { type: msg.type, duplicate: true });
    return;
  }
  const identityMatches = slackSocketPayloadMatchesActivityIdentity(payload);
  const event = payload?.event;
  const explicitlyAuthorized =
    identityMatches && slackSocketPayloadExplicitlyAuthorizesActivityIdentity(payload);
  // Counted (and the silent-delivery state cleared) before the identity
  // drop: any events_api frame proves Slack is delivering events again.
  slackEventDelivery.noteFrame(generation, {
    type: msg.type,
    eventType: typeof event?.type === "string" ? event.type : null,
    retryAttempt: msg.retry_attempt,
    retryReason: msg.retry_reason,
    identityDropped: !identityMatches,
    explicitlyAuthorized,
    replay,
    receivedAt: replay ? slackRelayInbox.receivedAtLocal(msg.relay) : null,
  });
  if (!identityMatches) return;
  if (relay) noteSlackRelayAppId(payload?.api_app_id);
  if (replay) {
    applySlackRelayReplayHints(payload, explicitlyAuthorized);
    return;
  }
  if (
    explicitlyAuthorized &&
    (event?.type === "reaction_added" || event?.type === "reaction_removed")
  ) {
    applySlackProvedSocketPayload(payload);
  }
  if (event?.type === "message") {
    if (explicitlyAuthorized) applySlackProvedSocketPayload(payload);
    if (slackMessageIsNotificationActivity(event)) {
      // Hint the next SSE push at which conversation changed so an open
      // timeline (channel/DM, or a thread whose parent is this channel) can
      // refresh itself. Recorded on the same branch that schedules the
      // refresh so the hint and the actual re-read never diverge.
      noteSlackChangedConversation(event.channel);
      if (!on("notifications")) {
        // No reader (3.20b): Messages' live refresh still gets its hint.
        broadcastSlackChange();
        return;
      }
      if (explicitlyAuthorized) slackReader.publishSocketEvent(event);
      slackReader.enqueueEventTarget(event, payload, {
        deferViewerState: !explicitlyAuthorized,
      });
    }
  }
}

// The Socket Mode supervisor owns the ws lifecycle + the reconnect/restart/stop
// state machine (slack-socket-supervisor.js). Frame handling, the ready/down
// catch-up, and the activity index stay here and are wired in as callbacks.
const slackSocketSupervisor = createSlackSocketSupervisor({
  timers: featureTimers.realtime,
  getCredential: slackRealtimeCredential,
  // The relay opens its configured URL with a bearer header (no network call);
  // Socket Mode asks apps.connections.open for a fresh wss URL.
  openSocketUrl: async (token, { signal } = {}) => {
    const relay = currentSlackRelayConfig();
    if (relay.enabled) return openSlackRelayTarget(relay);
    return openSlackSocketUrl(token, {
      fetchResilient,
      readResilientJson,
      url: SLACK_CONNECTIONS_OPEN_URL,
      timeoutMs: SLACK_SOCKET_CONNECT_TIMEOUT_MS,
      signal,
    });
  },
  WebSocketImpl: WebSocket,
  heartbeat: startSlackSocketHeartbeat,
  onFrame: handleSlackSocketFrame,
  onReady: () => {
    slackEventDelivery.noteSocketReady(slackSocketSupervisor.observation().generation);
    // A relay replay in progress runs this catch-up when it drains.
    if (slackRelayInbox.isReplaying()) return;
    if (on("notifications")) slackReader.requestSocketReadyCatchup();
  },
  onDown: ({ wasReady }) => {
    slackEventDelivery.noteSocketDown();
    slackRelayInbox.noteDown();
    if (wasReady && on("notifications")) slackReader.requestSocketDownCatchup();
  },
  onRestart: () => {
    slackEventDelivery.noteSocketDown();
    slackRelayInbox.noteDown();
    // A restart's generation bump fences the dying socket's close handler, so
    // this is the only catch-up signal on that path (see the supervisor header).
    slackNotif.recovery.needsReadyCatchup = true;
  },
  activitySnapshot: () => new Map(Object.entries(slackNotif.durable.conversationActivity)),
  isSocketUrlAllowed: (url) => upstreamAllowed(url),
  onUnsafeUrl: () => {
    // The guard refused the target (an isolated instance got a non-loopback
    // one): stop retrying this credential.
    if (slackRealtimeTransport() === "relay") {
      SECRETS.suppress(["slack.relayUrl", "slack.relayToken"], "a non-loopback relay target");
    } else {
      SECRETS.suppress(["slack.appToken"], "a non-loopback Socket Mode target");
    }
  },
  isShuttingDown: () => ctx.isShuttingDown(),
  label: slackRealtimeLabel,
  reconnectFloorAfterClose: slackRealtimeReconnectFloorAfterClose,
  now: Date.now,
  log: slackSocketLog,
  timeouts: {
    connectMs: SLACK_SOCKET_CONNECT_TIMEOUT_MS,
    helloMs: SLACK_SOCKET_HELLO_TIMEOUT_MS,
    reconnectBaseMs: SLACK_SOCKET_RECONNECT_BASE_MS,
    stableMs: SLACK_SOCKET_STABLE_MS,
  },
});

// SSE the widget subscribes to so the browser updates the instant a real-time
// refresh lands, instead of waiting for its fallback poll.
// Deprecated (5.19, CHANGELOG.md): the events socket's `slack` topic replaces
// this stream; it stays for old tabs one minor release, then goes.
app.get("/api/slack/notifications/stream", (req, res) => {
  res.set({
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Content-Type": "text/event-stream",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  slackEventClients.add(res);
  // Tracked by the host too: its shutdown ends the stream (plugin host).
  ctx.streams.sse(req, res, { headers: false });
  // Native EventSource reconnect delay (Chrome's default is 3s). A restart
  // ends this stream; the widget's reopen resync then runs once, ~0.5s after
  // the new server answers.
  res.write(`retry: ${SSE_RETRY_MS}\n`);
  res.write("event: connected\n");
  res.write(`data: ${JSON.stringify({ realtime: !!currentSlackSocketObservation().ready })}\n\n`);
  const heartbeat = setInterval(() => {
    try {
      res.write("event: heartbeat\ndata: {}\n\n");
    } catch {
      /* ignore */
    }
  }, 25_000);
  heartbeat.unref?.();
  req.on("close", () => {
    clearInterval(heartbeat);
    slackEventClients.delete(res);
  });
});

// express.json and route errors on this plugin's paths (server.js's error
// handler asks the host first): anything not answered here goes on to core's.
ctx.bodyErrors.register("/api/slack", (error, req, res) => {
  const status = error.status || error.statusCode || 500;
  // Body-parser failures bypass the feature router. Never echo a malformed
  // question/evidence body or log the error's attached body in this path.
  // Both answers are the HTTP kit's envelope, keyed as its sendError keys it
  // ({ok, code, error}) and no-store, so a malformed body answers exactly the
  // global handler's 400 (probe-http-envelope's malformed leg compares them).
  if (req.path === "/api/slack/ask" || /^\/api\/slack\/search(?:\/|$)/.test(req.path)) {
    res.set("Cache-Control", "no-store");
    res.status(status).json({
      ok: false,
      code: status === 413 ? "request_too_large" : status === 400 ? "invalid_request" : "request_failed",
      error: status === 413 ? "Search request is too large." : status === 400
        ? "Invalid JSON request body." : "Unable to complete this search request.",
    });
    return;
  }
  // express.json() runs before the message routes, so malformed JSON reaches
  // this shared handler rather than their local error mapper. Keep the public
  // Slack-message API envelope stable without changing other API contracts.
  if (status === 400 && req.path.startsWith("/api/slack/messages/")) {
    res.set("Cache-Control", "no-store");
    res.status(400).json({ ok: false, code: "invalid_request", error: "Invalid JSON request body." });
    return;
  }
});

// The notification connector (server.js registerNotificationConnectors' Slack
// half): a passive reader of the warm cache; nothing while Slack is turned off.
// The notifications feature's (3.20b): off, no Slack cards at all.
if (on("notifications")) {
  const withCheckedAt = (cache, fallback) =>
    cache.data ? { ...cache.data, checkedAt: cache.at } : fallback;
  const disabledRead = (id, empty = { notifications: [] }) =>
    (integrationEnabled(id) ? null : { configured: false, disabled: true, ...empty });
  registerSlackConnector(ctx.notifications, {
    readSlack: () => {
      const off = disabledRead("slack");
      if (off) return off;
      // Backstop for the endpoint's retractions: a card that merely stops being
      // reported would linger `unread` forever (reconcile() is discover-only, the
      // Slack connector has no probe(), and no type rule expires dm/mention/
      // thread-reply). Two DURABLE server-side ledgers prove a live card should be
      // silenced — never a card's absence from a read, which keeps an empty or
      // failed Slack read from wiping live cards:
      //   1. the per-channel notification LEVEL (mute/mentions/…), and
      //   2. the READ/DISMISS WATERMARK ledger (`slackNotif.durable.dismissed`). This
      //      second one is load-bearing for THREADS: a thread read is local-only
      //      (Slack exposes no thread read cursor), so the source re-reports the
      //      same thread card on every poll, and dismissUnifiedSlackNotification-
      //      Through on the read can only dismiss an entity that ALREADY exists —
      //      if the read raced ahead of this connector creating the entity, that
      //      intent was lost and the card re-ingested as `unread` forever. The
      //      legacy widget never had this bug because ITS filter always consults
      //      this same ledger.
      // Same watermarked-dismiss as the endpoint (see
      // retractSilencedSlackNotifications for why not resolve()); fire-and-forget
      // because this is the backstop, not the primary path.
      for (const entity of notificationStore.list({ source: "slack" })) {
        if (entity.state === "dismissed" || entity.state === "resolved-upstream") continue;
        const localId = entity.id.slice("slack:".length);
        const readWatermark = slackNotif.durable.dismissed[localId];
        // Keyed off the reliable localId (from the entity id), not entity.raw.id,
        // so a raw that ever lost its id can't hide a genuine retraction.
        const activityTs = slackNotifActivityTs(entity.raw);
        const silencedByRead =
          readWatermark != null && !(activityTs != null && activityTs > readWatermark);
        const silencedByLevel = !slackNotificationSurvivesCurrentLevel(entity.raw);
        if (!silencedByRead && !silencedByLevel) continue;
        void notificationStore.applyCommand({
          id: entity.id,
          command: "dismiss",
          // Anchor the read case to the ledger's exact high-water so a delayed
          // intermediate poll cannot resurrect already-seen activity; the level
          // case defaults to the entity's own ts (see applyState).
          ...(silencedByRead ? { dismissWatermarkTs: Math.round(readWatermark * 1000) } : {}),
        });
      }
      // Filter the read through the SAME ledger the endpoint uses, so a card the
      // user already read is never (re-)BORN in the store past its watermark.
      // reconcile is discover-only, so this governs only births; the retraction
      // loop above handles entities that already went live.
      const data = withCheckedAt(slackNotif.cache, { configured: false, notifications: [] });
      if (Array.isArray(data.notifications)) {
        data.notifications = data.notifications.filter(
          (notification) =>
            !slackNotif.quarantinedIds.has(notification.id) &&
            slackNotificationSurvivesDismissWatermark(notification),
        );
      }
      return data;
    },
    slackHealth: () => {
      if (!integrationEnabled("slack")) return null;
      const socketExpected = Boolean(
        slackUserToken() && slackRealtimeConfigured(),
      );
      if (!socketExpected || currentSlackSocketObservation().ready) return null;
      return {
        state: "degraded",
        detail: "Slack real-time connection is down; notifications are using REST polling.",
      };
    },
  });
}

// The WAKE activity reader (server.js registered it in place until 3.20a): the
// notification cache and the Wake manager's cursors, so neither feature on, none.
if (taskStore && (on("messages") || on("notifications"))) {
  const readCache = (cache, fallback) => (cache?.data ? { ...cache.data, checkedAt: cache.at } : fallback);
  const readCacheIf = (id, cache) => (integrationEnabled(id)
    ? readCache(cache, { configured: false, notifications: [] })
    : { configured: false, disabled: true, notifications: [] });
  ctx.tasks.registerActivitySource("slack", {
    read: () => readCacheIf("slack", slackNotif.cache),
    extract: slackActivityTs,
    isActivityRef: (key) =>
      Boolean(parseSlackMessageWatchSourceRef({ source: "slack", key })),
    getActivityTs: (key) => {
      // A persisted activity identity is sufficient to attempt a probe, whose
      // first step re-verifies auth. It is not sufficient to surface a task:
      // only a status identity verified for the current token may expose the
      // manager cursor to the global Wake store.
      if (
        !slackMessageStatusCache.data?.workspace?.id ||
        !slackMessageStatusCache.data?.viewer?.id ||
        slackMessageStatusCache.token !== slackUserToken()
      ) {
        return null;
      }
      return slackWakeManager?.getActivityTs({ source: "slack", key }) ?? null;
    },
  });
}

// The Slack notification reader: the read / refresh /
// recovery / revalidate / target-refresh / socket-catch-up orchestration, extracted
// into slack-notifications.js. server.js keeps the low-level primitives + SSE
// broadcast + socket supervisor and injects them here; routes + the socket handler
// + shutdown call the returned API.
// The service objects, filled and sealed (their state fields stay writable).
Object.assign(slackServices.transport, {
  slackApiGet,
  withSlackTelemetry,
  slackCooldowns,
  slackErrorMessage,
  mapSlack,
  withSlackNotificationReadDeadline,
  slackNotificationIsTerminallyAbsent,
  // The realtime transport (Socket Mode or the events relay): configured, its
  // name for log lines ("Slack Socket Mode", "Slack events relay"), and what
  // its socket has observed.
  slackSocketSupervisor,
  slackEventDelivery,
  slackRealtimeConfigured,
  slackRealtimeLabel,
  currentSlackSocketObservation,
  slackSocketObservationCoversActivity,
  slackNotificationSocketActivityGeneration,
  applySlackProvedSocketPayload,
  slackSocketThreadParticipantHint,
});
Object.assign(slackServices.identity, {
  slackUserToken,
  slackNotificationCredentialFingerprint,
  slackNotificationIdentitySnapshot,
  slackNotificationIdentityIsCurrent,
  slackTagNotificationResult,
  slackNotificationResultIdentity,
  slackNotificationResultIsCurrent,
  slackActivityIdentityKey,
  currentSlackActivityIdentity,
  reconcileSlackNotificationOwner,
  setSlackConversationActivityIdentity,
});
Object.assign(slackServices.names, {
  slackConversationName: slackDirectory.cachedConversationName,
  slackCachedUserProfile: slackDirectory.knownProfile,
  slackResolveUserName,
  slackDecodeText,
  slackReferencedUserIds,
  adoptSlackUserNameIdentity,
});
Object.assign(slackServices.notifState, {
  slackNotif,
  scheduleSlackNotifStateSave,
  cacheSlackNotificationResult,
  registerSlackThread,
  isSlackThreadFollowed,
  updateSlackThreadMentionScan,
  dismissSlackNotifThrough,
  registerSlackConversationActivity,
  knownSlackConversationActivity,
  compareSlackTrackedThreads,
  slackTrackedThreadPriority,
  slackNotifActivityTs,
  slackChannelNotifyLevel,
});
Object.assign(slackServices.cards, {
  slackThreadCardPassesSubscription,
  slackNotificationSurvivesCurrentLevel,
  slackNotificationSurvivesDismissWatermark,
});
Object.assign(slackServices.readState, {
  slackListConversations,
  slackUnreadSlice,
  slackHistoryThreadRoots,
  slackConversationLatestReadInThread,
  selectSlackConversationProbeCandidates,
  selectSlackConversationEnrichCandidates,
  rotateSlackCandidates,
  slackTagNotificationReadMeta,
  slackNotificationReadMeta,
});
for (const service of Object.values(slackServices)) Object.seal(service);

const slackReader = createSlackNotificationReader({
  ...slackServices,
  notifications: { notificationStore, broadcastSlackChange, broadcastSlackChangeForConversations },
  logger: createLogger("slack-notifications"),
  // Its recovery tick, retry and target debounce (3.20b): the notifications
  // feature's; nothing starts them while it is off.
  timers: featureTimers.notifications,
  isShuttingDown: () => ctx.isShuttingDown(),
  // The read's caps, refresh intervals and target-lane bounds.
  limits: Object.freeze({
    SLACK_NOTIF_CONCURRENCY,
    SLACK_NOTIF_SCAN_CAP,
    SLACK_NOTIF_ENRICH_CAP,
    SLACK_NOTIF_REVALIDATE_CAP,
    SLACK_NOTIF_LAST_GOOD_CAP,
    SLACK_THREAD_PROBE_CAP,
    SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
    SLACK_DIRECT_ROOT_RECOVERY_CAP,
    SLACK_NOTIF_ROUTINE_SCAN_CAP,
    SLACK_NOTIF_ROUTINE_ENRICH_CAP,
    SLACK_NOTIF_ROUTINE_THREAD_CAP,
    SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
    SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
    SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
    SLACK_NOTIF_FULL_REFRESH_MS,
    SLACK_NOTIF_SERVER_REFRESH_MS,
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS,
    SLACK_NOTIF_RECOVERY_TICK_MS,
    SLACK_NOTIF_RECOVERY_ENABLED,
    SLACK_NOTIF_RETRY_BASE_MS,
    SLACK_REVALIDATE_FLOOR_MS,
    SLACK_NOTIF_REVALIDATE_MS,
    SLACK_EVENT_TARGET_QUEUE_CAP,
    SLACK_EVENT_TARGET_BATCH_CAP,
    SLACK_EVENT_TARGET_DEBOUNCE_MS,
    SLACK_EVENT_TARGET_RETRY_BASE_MS,
    SLACK_EVENT_TARGET_PROOF_ATTEMPTS,
    SLACK_EVENT_TARGET_DEFERRED_EVENT_CAP,
  }),
});

// --- Boot and shutdown (server.js's lifecycle table until 3.20a) ---------------
// The starts run at this plugin's boot phases, each logged as startAll did on a
// throw (never failing the plugin) and never returning a promise (a pending
// boot hook would hold the SSE): slack socket (60) and slack reader (70) at
// beforeNotificationsStart (75), slack wake (150) at afterTasksStart (155).
const lifecycleLog = createLogger("lifecycle");
const runStart = (name, start) => {
  try {
    return start();
  } catch (error) {
    lifecycleLog.warn(`[lifecycle] start ${name} failed:`, error?.message || error);
    return undefined;
  }
};
  // Open the Slack real-time socket if an app-level token is configured. No-op
  // otherwise; the widget still works via polling. Not while Slack is turned
  // off (2.9b): turning it on starts it (startSlackWorkers).
const startSlackSocket = () => {
    if (!integrationEnabled("slack")) {
      slackWorkersStopped = true;
      return undefined;
    }
    return on("realtime") ? slackSocketSupervisor.connect() : undefined;
};
  // Correctness is server-owned: catch up immediately on boot, retry incomplete
  // reads, and keep a bounded REST floor even when no browser tab is open.
  // Not while Slack is turned off (2.9b).
const startSlackReader = () => {
    if (integrationEnabled("slack")) slackReader.startRecovery();
};
// Each start only while its feature is on (3.20b).
ctx.lifecycle.on("beforeNotificationsStart", () => {
  void runStart("slack socket", startSlackSocket);
  if (on("notifications")) runStart("slack reader", startSlackReader);
});
  // Not while Slack is turned off (2.9b).
if (on("messages")) {
  ctx.lifecycle.on("afterTasksStart", () => {
    void runStart("slack wake", () => (integrationEnabled("slack") ? startSlackWakeManager() : undefined));
  });
}
// The stops, registered in reverse: the host runs them last-registered first,
// after this plugin's timers are cleared, so the socket fence goes first, then
// search (160), the answer runner (150), the reader (120), the notif-state (100)
// and user-name (90) flushes, the Wake manager (30), and last the SSE end loop
// runShutdown ran. A returned promise joins the exit's drain (the cap bounds it).
  // End the SSE streams (every tab holds the requests plugin's while it is
  // on); otherwise exit waits for the straggler sweep. EventSource reconnects
  // natively (retry:).
ctx.lifecycle.onStop(() => {
  for (const res of [...slackEventClients]) {
    slackEventClients.delete(res);
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }
});
  // It awaits an in-flight refresh before its final save; the drain awaits it.
  // Each feature's stop only while it is on (3.20b).
if (slackWakeManager) ctx.lifecycle.onStop(() => slackWakeManager?.shutdown().catch(() => {}));
// Names learned since the last debounced (2s) save survive the restart.
ctx.lifecycle.onStop(() => slackUserNameStore.flush());
// Flush a pending debounced Slack-state save so a just-changed mute/follow/
// dismiss watermark survives the restart (no-op when nothing is pending).
ctx.lifecycle.onStop(() => slackNotifStateStore.flush());
if (on("notifications")) ctx.lifecycle.onStop(() => slackReader.stop());
ctx.lifecycle.onStop(() => slackAnswerRunner.stop());
if (slackServices.names.search) ctx.lifecycle.onStop(() => slackServices.names.search.stop());
  // Fence + tear down Socket Mode early so no reconnect fires during shutdown.
if (on("realtime")) {
  ctx.lifecycle.onStop(() => {
      slackSocketSupervisor.stop();
      slackRelayInbox.noteDown();
  });
}
// The debounced stores' final flush (shutdown's first pass and right before
// exit), in the flush order core had: notif state (40), then user names (30).
ctx.lifecycle.onFlush(() => slackNotifStateStore.flush());
ctx.lifecycle.onFlush(() => slackUserNameStore.flush());

// What server.js asks of this plugin while it is on (pluginHost.service).
ctx.services.provide("slack.core", Object.freeze({ runtime, purge, seedNotificationCache }));
}
