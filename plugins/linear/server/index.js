// plugins/linear/server/index.js — the linear plugin's server half (phase 3
// increment 3.11): server.js's Linear block, moved in whole and in its order,
// inside register(ctx). The routes (every /api/linear path) go on ctx.router;
// the handles it read from server.js come from the core.linear service
// (server.js linearCoreDeps) and ctx: the token through ctx.secrets, the rows
// through ctx.config, the open through ctx.platform. The connector, the WAKE
// activity source, the DND bell and the ticket provider register here, and
// server.js reaches back through the linear.core service (the 2.9b runtime
// toggle, Disconnect's purge, the NOTIF_TEST seed). /api/linear/open is the
// desktopOpen feature (config.js's linearDesktopOpenEnabled until 3.11).
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createCachedRead, jsonOnly, linearActivityTs, slackEmojiForName } from "../../../plugin-sdk.js";
import {
  buildPlanModel,
  compactLinearReactions,
  isLinearReactionEmoji,
  linearTaskKey,
  mapLinearAssignedPayload,
  mapLinearIssueDetail,
  pickGithubUrl,
} from "../../../shared/linear-plan-model.js";
import {
  mapLinearNotificationNode,
  normalizeLinearInboxItem,
  sortLinearInbox,
} from "../../../shared/linear-inbox-model.js";
import { LINEAR_GRAPHQL_URL, linearToken as linearTokenFrom, linearGraphql as linearGraphqlWith } from "./linear-api.js";
import {
  LINEAR_EMOJIS_QUERY,
  LINEAR_REACTION_FIELDS,
  changeLinearReaction,
  createLinearEmojiNames,
  fetchLinearEmojiImage,
} from "./linear-reactions.js";
import { registerLinearConnector } from "./connector.js";

export function register(ctx) {
// ctx.timers stands in for the global (cleared when the plugin stops).
const { setTimeout } = ctx.timers;
const app = ctx.router;
const STATE_DIR = ctx.services.get("core.stateDir");
// The loader's typed value of a schema row (ctx.config.value is readRow).
const readRow = (key) => ctx.config.value(key);
// server.js's handles (linearCoreDeps), read once here: every one is built by now.
const coreDeps = ctx.services.get("core.linear");
if (typeof coreDeps !== "function" || typeof STATE_DIR !== "string") {
  throw new Error("core.linear and core.stateDir are not provided");
}
const {
  notificationStore, taskStore, workspaceStore, LINEAR_WORKSPACE,
  integrationEnabled, integrationDisabledMessage, refuseDisabledIntegration, integrationForcedOff,
  settingOverriddenBody, undoConnectEnable, enableIntegrationsForConnect, refuseOverriddenConnect, storeConnectValues,
  makeDismissLedger, registerWidgetDismissRoutes: registerDismissRoutesOn, refuseUpstream,
} = coreDeps();
// SECRETS' env-named view (server.js's credentialEnv): the stored key.
const credentialEnv = ctx.secrets.view();
const PLATFORM = ctx.platform;
// The live sessions, as handles (their activity is a frozen copy).
const terminals = Object.freeze({ get: (id) => ctx.terminals.get(id) });
// The source's DND state, through the notifications facade (a frozen copy).
const notifDndConfig = { sourceDndState: (id) => ctx.notifications.dndState(id) };
ctx.notifications.registerSource({ id: "linear", dndBell: true });
// The desktopOpen feature (=1, macOS, the primary: its guard), and its probe
// seam, honored off the primary only (config.js's two exports until 3.11).
const LINEAR_DESKTOP_OPEN_ENABLED = ctx.features.desktopOpen === "on";
const LINEAR_DESKTOP_OPEN_LOG = ctx.isPrimary ? "" : ctx.config.value("integrations.linearDesktopOpen.log") || "";
// The shared /dismiss + /clear pair, on this plugin's router.
const registerWidgetDismissRoutes = (base, dismiss, read) => registerDismissRoutesOn(base, dismiss, read, app);
// Disconnect's read fence (server.js's integrationEpochs.linear until 3.11): a
// read that awaited across a Disconnect drops what it fetched.
const integrationEpochs = { linear: 0 };

// The HTTP kit's error envelope (4.5b, docs/agents/api-auth.md "The HTTP kit"):
// {ok: false, code, error: "<sentence>"} plus a route's own fields. Statuses
// and sentences are the pre-4.5b ones; the codes are new, so snake_case. The
// refusals core's helpers write (integration-disabled, credential-overridden,
// the settings and secrets store codes, the shared dismiss pair) are core's.
const refuse = (res, status, code, error, extras = {}) => res.status(status).json({ ok: false, code, error, ...extras });
// A caught error keeps its status (400 when it has none, as before) and its
// message; its code when it carries one of ours (never a system ENOENT or
// UND_ERR_*), else `request_failed`.
const OWN_CODE_RE = /^[a-z][a-z0-9_-]*$/;
function refuseCaught(res, error) {
  const code = typeof error?.code === "string" && OWN_CODE_RE.test(error.code) ? error.code : "request_failed";
  refuse(res, error?.status || 400, code, error?.message);
}

// Gated (2.9b, integrationEnabled): while Linear is turned off its key reads as
// none, so every reader and poller behind it sees "not configured" and calls
// nothing upstream (Slack's twins are the slack plugin's, plugins/slack).
const linearToken = () => (integrationEnabled("linear") ? linearTokenFrom(credentialEnv) : undefined);
// SCRIPTORIUM_LINEAR_API_URL: a probe's loopback fake Linear (2.6b). Read
// resolved, never from process.env: the row's parse refuses a non-loopback
// value, which process.env would still hold.
const LINEAR_API_URL = readRow("linear.apiUrl") ?? LINEAR_GRAPHQL_URL;
const linearGraphql = (query, variables, opts = {}) => linearGraphqlWith(query, variables, {
  ...opts,
  url: opts.url ?? LINEAR_API_URL,
  ...(opts.token === undefined ? { token: linearToken() || "" } : {}),
});

// --- Linear notifications widget ----------------------------------------------
// Reads the signed-in user's Linear inbox (unread notifications) for a top-bar
// "notification center" widget. Closing/clearing is a LOCAL dismissal — we never
// mutate the user's real Linear inbox; dismissed ids are filtered out and the
// set is persisted to disk so they stay hidden across restarts/reloads. New
// notifications (new ids) still surface; reading/archiving in Linear itself
// drops them here too (we only show unread, non-archived items).
// Cache TTL caps how often we actually hit Linear regardless of how many tabs
// poll /api/linear/notifications. Kept just under the client's ~15s poll so a
// normal poll usually gets a fresh read, while bursts (multiple tabs, reloads)
// still collapse to ~1 Linear call per cycle. 12s = at most 300 calls/hr, well
// under a personal API key's 1,500/hr. Env-tunable for tests.
const LINEAR_NOTIF_CACHE_TTL_MS = readRow("linear.notifCacheTtlMs");
// How fresh "?fresh=1" really means — a tab-refocus refresh still serves the
// cache when it's only a couple seconds old, absorbing alt-tab bursts.
const LINEAR_NOTIF_FRESH_FLOOR_MS = 3_000;
const LINEAR_NOTIF_RETRY_TTL_MS = 20_000;
const LINEAR_NOTIF_DISMISS_CAP = 2000;
const LINEAR_NOTIF_STATE_PATH = path.join(STATE_DIR, "linear-notifications.json");
// The Linear workspace slug in the links the server builds (phase 1 increment
// 1.6): LINEAR_WORKSPACE pins it; otherwise the org's urlKey, learned from the
// viewer{organization{urlKey}} the plan, inbox, notification and Connect reads
// carry (memory only). Before one is learned, the inbox link is linear.app's
// root (it opens the last workspace) and a bare pasted ticket ID gets no URL
// until enrichment fills the API's own.
let linearLearnedSlug = "";
function noteLinearOrganization(payload) {
  const urlKey = payload?.data?.viewer?.organization?.urlKey;
  if (typeof urlKey === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(urlKey)) linearLearnedSlug = urlKey;
}
function linearWorkspaceSlug() {
  return LINEAR_WORKSPACE || linearLearnedSlug;
}
function linearInboxUrl() {
  const slug = linearWorkspaceSlug();
  return slug ? `https://linear.app/${slug}/inbox` : "https://linear.app/";
}
// The Linear notifications cache is now shared by the GET route AND the store's
// reconcile-driven warmer. A fresh read bumps the store so a
// tab-closed reconcile discovers new cards without a browser poll.
const linearNotifRead = createCachedRead({
  read: readLinearNotifications,
  ttlMs: LINEAR_NOTIF_CACHE_TTL_MS,
  retryTtlMs: LINEAR_NOTIF_RETRY_TTL_MS,
  freshFloorMs: LINEAR_NOTIF_FRESH_FLOOR_MS,
  onPublish: () => notificationStore?.bump("linear"),
});

// Assigned-issue graph for the Plan surface. Cached separately from the inbox
// poll: this read is heavier (relations + projects) and only needed when Plan
// is open. Join workspace/WAKE facts on every GET so those stay live.
const LINEAR_PLAN_CACHE_TTL_MS = readRow("linear.planCacheTtlMs");
const LINEAR_PLAN_FRESH_FLOOR_MS = 3_000;
const LINEAR_PLAN_TEST = readRow("linear.planTest");
let linearPlanCache = { at: 0, ttl: LINEAR_PLAN_CACHE_TTL_MS, data: null };
let linearPlanTestIssues = null;
// Test seam extras (REPORT_VIEWER_LINEAR_PLAN_TEST): workspace emoji and the
// image bytes served for their upstream URLs, a forced reaction-write failure,
// a hold on reaction writes, and a log of every call the real reaction code
// made through the seam's stand-in transports (GET /_test/stats).
let linearPlanTestEmojis = null;
let linearPlanTestEmojiFiles = {};
let linearPlanTestReactionFailure = "";
let linearPlanTestReactionHoldMs = 0;
let linearPlanTestStats = { reactionCalls: [], emojiFetches: [] };
const LINEAR_PLAN_TEST_VIEWER_ID = "viewer-test";
const LINEAR_PLAN_QUERY = `
  query ReportViewerPlan($first: Int!, $after: String) {
    viewer {
      name
      organization { urlKey }
      assignedIssues(
        first: $first
        after: $after
        filter: { state: { type: { nin: ["completed", "canceled"] } } }
      ) {
        pageInfo { hasNextPage endCursor }
        nodes {
          identifier
          title
          url
          priorityLabel
          state { name type }
          assignee { name }
          project { id name }
          attachments(first: 8) {
            nodes { url title sourceType }
          }
        relations(first: 15) {
          nodes {
            type
            relatedIssue {
              identifier
              title
              url
              state { name type }
              assignee { name }
            }
          }
        }
        inverseRelations(first: 15) {
          nodes {
            type
            issue {
              identifier
              title
              url
              state { name type }
              assignee { name }
            }
          }
        }
        }
      }
    }
  }
`;

// title/subtitle/url live on the base Notification interface and populate for
// EVERY notification type — the old per-type fragments left anything else
// (notably PullRequestNotification, the bulk of this inbox) as an untitled
// card with NO url, so clicking it dismissed but never opened Linear.
const LINEAR_PLAN_ISSUE_QUERY = `
  query ReportViewerPlanIssue($id: String!) {
    viewer { id }
    issue(id: $id) {
      identifier
      ${LINEAR_REACTION_FIELDS}
      title
      description
      url
      createdAt
      updatedAt
      dueDate
      estimate
      priorityLabel
      state { name type }
      assignee { name }
      creator { name }
      team { name }
      project { id name }
      cycle { name }
      labels { nodes { name color } }
      parent { identifier title url state { name type } }
      children(first: 12) {
        nodes { identifier title url state { name type } assignee { name } }
      }
      attachments(first: 12) {
        nodes { url title sourceType }
      }
      relations(first: 15) {
        nodes {
          type
          relatedIssue {
            identifier title url
            state { name type }
            assignee { name }
          }
        }
      }
      inverseRelations(first: 15) {
        nodes {
          type
          issue {
            identifier title url
            state { name type }
            assignee { name }
          }
        }
      }
      comments(first: 50) {
        nodes { id body createdAt user { name } parent { id } ${LINEAR_REACTION_FIELDS} }
      }
      history(first: 40) {
        nodes {
          createdAt
          updatedDescription
          autoArchived
          autoClosed
          fromTitle
          toTitle
          fromPriority
          toPriority
          actor { name }
          fromState { name }
          toState { name }
          fromAssignee { name }
          toAssignee { name }
          fromProject { name }
          toProject { name }
          fromCycle { name }
          toCycle { name }
        }
      }
    }
  }
`;

const LINEAR_COMMENT_CREATE = `
  mutation ReportViewerCommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment {
        id
        body
        createdAt
        url
        user { name }
        parent { id }
      }
    }
  }
`;

const LINEAR_NOTIF_QUERY = `
  query ReportViewerNotifications($first: Int!) {
    viewer { organization { urlKey } }
    notifications(first: $first) {
      nodes {
        id
        type
        createdAt
        readAt
        archivedAt
        title
        subtitle
        url
        actor { name }
        ... on IssueNotification {
          issue { identifier title url }
          comment { id url body }
        }
      }
    }
  }
`;

const LINEAR_INBOX_QUERY = `
  query ReportViewerInbox($first: Int!, $after: String) {
    viewer { organization { urlKey } }
    notifications(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        type
        createdAt
        updatedAt
        readAt
        archivedAt
        title
        subtitle
        url
        actor { name }
        ... on IssueNotification {
          issue { identifier title url state { name type } }
          comment { id url body createdAt }
        }
        ... on PullRequestNotification {
          pullRequest { url title }
        }
        ... on ProjectNotification {
          project { url name }
        }
      }
    }
  }
`;
const LINEAR_INBOX_CACHE_TTL_MS = readRow("linear.inboxCacheTtlMs");
const LINEAR_INBOX_FRESH_FLOOR_MS = 3_000;
const LINEAR_INBOX_RETRY_TTL_MS = 20_000;
const LINEAR_INBOX_PAGE = 40;
const LINEAR_INBOX_TEST = readRow("linear.inboxTest");
let linearInboxCache = { at: 0, ttl: LINEAR_INBOX_CACHE_TTL_MS, data: null };
let linearInboxTestNotifications = null;

const linearDismiss = makeDismissLedger({
  statePath: LINEAR_NOTIF_STATE_PATH,
  name: "linear-dismissed",
  cap: LINEAR_NOTIF_DISMISS_CAP,
  onChange: (ids) => {
    invalidateLinearNotificationCaches();
    // Bridge the widget × into the unified store so the notification center + OS
    // push converge with the widget. `linear-widget` has NO
    // ack-upstream policy and must never gain one.
    for (const id of ids) {
      void notificationStore?.applyCommand({
        id: `linear:${id}`,
        command: "dismiss",
        widgetId: "linear-widget",
      });
    }
  },
});
// /api/linear/notifications/read still hides marked ids from the widget
// immediately (Linear can report a card unread for a beat after notificationUpdate).
const dismissLinearNotifs = linearDismiss.dismiss;

async function readLinearNotifications() {
  // Turned off (2.9b): before the test seam too, so a probe sees the gate.
  if (!integrationEnabled("linear")) return { configured: false, disabled: true, notifications: [] };
  if (LINEAR_INBOX_TEST) {
    const notifications = sortLinearInbox(
      (linearInboxTestNotifications || []).map(normalizeLinearInboxItem).filter(Boolean),
    ).filter((item) => !item.readAt && !item.archivedAt);
    return { configured: true, notifications };
  }
  if (!linearToken()) return { configured: false, notifications: [] };
  let payload;
  try {
    const result = await linearGraphql(LINEAR_NOTIF_QUERY, { first: 50 });
    if (!result.ok) {
      return { configured: true, notifications: [], error: result.error };
    }
    payload = result.payload;
    noteLinearOrganization(payload);
  } catch (error) {
    return { configured: true, notifications: [], error: error.message || "Unable to reach Linear." };
  }
  const nodes = payload.data?.notifications?.nodes || [];
  const notifications = [];
  for (const node of nodes) {
    const mapped = mapLinearNotificationNode(node);
    if (!mapped || mapped.readAt || mapped.archivedAt) continue; // unread / "new" only
    notifications.push(mapped);
  }
  return { configured: true, notifications };
}

function invalidateLinearNotificationCaches() {
  linearNotifRead.invalidate();
  linearInboxCache = { at: 0, ttl: LINEAR_INBOX_CACHE_TTL_MS, data: null };
  // Inbox and Plan share the Linear key; clear the Plan cache too so a fresh
  // /connect doesn't leave Plan serving a "not configured" snapshot for a TTL.
  linearPlanCache = { at: 0, ttl: LINEAR_PLAN_CACHE_TTL_MS, data: null };
}

function cloneLinearInboxItems(items) {
  return sortLinearInbox((items || []).map(normalizeLinearInboxItem).filter(Boolean)).filter(
    (item) => !item.archivedAt,
  );
}

async function fetchLinearInboxPage({ first = LINEAR_INBOX_PAGE, after = null } = {}) {
  if (!linearToken()) return { configured: false, notifications: [], hasMore: false, cursor: null };
  const variables = { first, after: after || null };
  const result = await linearGraphql(LINEAR_INBOX_QUERY, variables);
  if (!result.ok) {
    return {
      configured: true,
      notifications: [],
      hasMore: false,
      cursor: null,
      error: result.error,
    };
  }
  noteLinearOrganization(result.payload);
  const connection = result.payload.data?.notifications;
  const notifications = [];
  for (const node of connection?.nodes || []) {
    const mapped = mapLinearNotificationNode(node);
    if (mapped && !mapped.archivedAt) notifications.push(mapped);
  }
  return {
    configured: true,
    notifications,
    hasMore: Boolean(connection?.pageInfo?.hasNextPage && connection.pageInfo.endCursor),
    cursor: connection?.pageInfo?.endCursor || null,
  };
}

async function readLinearInbox({ after = null } = {}) {
  if (!integrationEnabled("linear")) return { configured: false, disabled: true, notifications: [], hasMore: false, cursor: null };
  if (LINEAR_INBOX_TEST) {
    const notifications = cloneLinearInboxItems(linearInboxTestNotifications || []);
    return { configured: true, notifications, hasMore: false, cursor: null };
  }
  return fetchLinearInboxPage({ first: LINEAR_INBOX_PAGE, after });
}

app.get("/api/linear/notifications", async (req, res) => {
  // ?fresh=1 (the tab-refocus refresh) bypasses the cache so a notification
  // read in Linear while this tab was hidden disappears the moment the user
  // looks back, instead of up to a cache TTL later. Shared warm cache with the
  // store's reconcile warmer. Turned off (2.9b): the reader answers
  // {configured: false, disabled: true} (the cache never holds an upstream
  // read: a toggle invalidates it).
  const result = integrationEnabled("linear")
    ? await linearNotifRead.fetch({ fresh: req.query?.fresh === "1" })
    : { configured: false, disabled: true, notifications: [] };
  const notifications = (result.notifications || [])
    .filter((n) => !linearDismiss.has(n.id))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const dnd = notifDndConfig.sourceDndState("linear");
  res.json({
    configured: !!result.configured,
    ...(result.disabled && { disabled: true }),
    error: result.error || null,
    dnd: dnd.enabled,
    dndEpoch: dnd.epoch,
    dndRevision: dnd.revision,
    dndSuppressedThrough: dnd.suppressedThrough,
    inboxUrl: linearInboxUrl(),
    notifications,
  });
});

if (LINEAR_INBOX_TEST) {
  app.post("/api/linear/inbox/_test/set", (req, res) => {
    linearInboxTestNotifications = Array.isArray(req.body?.notifications)
      ? req.body.notifications
      : [];
    invalidateLinearNotificationCaches();
    res.json({ ok: true });
  });
}

app.get("/api/linear/inbox", async (req, res) => {
  if (!integrationEnabled("linear")) {
    // Turned off (2.9b): no read, no cache touch.
    res.json({ configured: false, disabled: true, error: null, inboxUrl: linearInboxUrl(), hasMore: false, cursor: null, notifications: [] });
    return;
  }
  const now = Date.now();
  const after = typeof req.query?.after === "string" && req.query.after ? req.query.after : null;
  const maxAge = req.query?.fresh === "1" ? LINEAR_INBOX_FRESH_FLOOR_MS : linearInboxCache.ttl;
  let result;
  if (!after && linearInboxCache.data && now - linearInboxCache.at < maxAge) {
    result = linearInboxCache.data;
  } else {
    const linearEpoch = integrationEpochs.linear;
    try {
      result = await readLinearInbox({ after });
    } catch (error) {
      result = {
        configured: true,
        notifications: [],
        hasMore: false,
        cursor: null,
        error: error.message || "Unable to reach Linear.",
      };
    }
    // Read with a key a Disconnect removed meanwhile: neither cached nor served.
    if (linearEpoch !== integrationEpochs.linear) {
      result = { configured: false, notifications: [], hasMore: false, cursor: null };
    } else if (!after) {
      const ttl =
        result.configured && !result.error ? LINEAR_INBOX_CACHE_TTL_MS : LINEAR_INBOX_RETRY_TTL_MS;
      linearInboxCache = { at: now, ttl, data: result };
    }
  }
  const notifications = sortLinearInbox(result.notifications || []).filter(
    (item) => !item.archivedAt,
  );
  res.json({
    configured: !!result.configured,
    error: result.error || null,
    inboxUrl: linearInboxUrl(),
    hasMore: !!result.hasMore,
    cursor: result.cursor || null,
    notifications,
  });
});

// /api/linear/notifications/{dismiss,clear} — the shared widget-dismiss route pair.
registerWidgetDismissRoutes(
  "/api/linear/notifications",
  linearDismiss.dismiss,
  readLinearNotifications,
);

// Mark notifications READ in Linear itself (notificationUpdate.readAt). Used
// when a card is clicked to OPEN its target: the user is acting on the thing,
// so the unread badge in the real Linear inbox shouldn't linger after the
// widget considers it handled. The explicit × close stays local-only — hiding
// a card here shouldn't erase its unread cue in Linear.
app.post("/api/linear/notifications/read", async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [req.body?.id]).filter(
    (id) => typeof id === "string" && id,
  );
  if (!ids.length) {
    refuse(res, 400, "invalid_request", "Provide a notification id to mark read.");
    return;
  }
  if (refuseDisabledIntegration(res, "linear")) return;
  const token = linearToken();
  if (LINEAR_INBOX_TEST && linearInboxTestNotifications) {
    const readAt = new Date().toISOString();
    const markedIds = [];
    for (const item of linearInboxTestNotifications) {
      if (!ids.includes(item?.id) || item.readAt) continue;
      item.readAt = readAt;
      markedIds.push(item.id);
    }
    // Same hide as a widget click-to-open: the unread widget must not wait on
    // Linear's next notifications query, which can still report the card.
    dismissLinearNotifs(markedIds);
    invalidateLinearNotificationCaches();
    res.json({ ok: true, marked: markedIds.length });
    return;
  }
  if (!token) {
    refuse(res, 400, "not_connected", "Linear is not connected.");
    return;
  }
  const readAt = new Date().toISOString();
  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        // resilient:false — a mark-read mutation must NOT be retried on timeout.
        const result = await linearGraphql(
          "mutation($id: String!, $input: NotificationUpdateInput!) { notificationUpdate(id: $id, input: $input) { success } }",
          { id, input: { readAt } },
          { resilient: false, timeoutMs: 8000, token },
        );
        return (
          !result.payload?.errors?.length &&
          result.payload?.data?.notificationUpdate?.success === true
        );
      } catch {
        return false;
      }
    }),
  );
  // Hide from the unread widget immediately. Linear's notifications query can
  // still return the card as unread for a beat after notificationUpdate, and
  // an in-flight widget poll can write that snapshot back over the invalidate.
  // Local dismiss is how click-to-open already hides a card; Inbox `d` must
  // do the same or the diamond stays lit until a later refresh happens to win.
  const markedIds = ids.filter((_, index) => results[index]);
  dismissLinearNotifs(markedIds);
  invalidateLinearNotificationCaches();
  // A write Linear refused for some id stays a soft 200 {ok: false, marked},
  // with a code and a sentence (4.5b).
  res.json(results.every(Boolean)
    ? { ok: true, marked: markedIds.length }
    : { ok: false, code: "mark_read_failed", error: "Linear did not mark every notification read.", marked: markedIds.length });
});

// Open a linear.app URL in the desktop app via LaunchServices, bypassing the
// browser's external-protocol prompt ("Open Linear.app?") that Chrome puts in
// front of linear:// links — cancel it once and click-to-open quietly goes
// dead. The deep link is constructed server-side from a strictly validated
// linear.app URL (no shell; the app's own resolveDeeplink accepts
// workspace-first paths, stripping linear:// and an optional linear.app/).
// The real `open` runs only with SCRIPTORIUM_LINEAR_DESKTOP_OPEN=1 on macOS on
// the live instance (the manifest's desktopOpen feature); off, the answer is
// 200 {ok:false, reason:"off"} and the page opens the web app instead
// (linear-client.js openInLinearApp). SCRIPTORIUM_LINEAR_DESKTOP_OPEN_LOG is
// the probe seam, honored off the live instance only: it records the deep
// link's argv to that file and answers {ok:true, recorded:true}. On, the
// platform adapter's openApp decides: {ok:false, reason:"app-missing"} at once,
// with no spawn, when Linear.app is not installed (caps found none at boot and
// a re-stat of the app dirs finds none now, so an install since boot opens),
// else its `open` runs.
// Launches an app: JSON only (postJson answers 415 json-required otherwise; a
// JSON POST always preflights). A refusal is the envelope (4.5b): 400
// invalid_url; the soft 200 {ok:false} answers carry a code too, and keep
// their reason: record_failed, open_disabled (reason "off"), app_missing
// (reason "app-missing"), unavailable (reason "unavailable": no opener) and
// open_failed.
app.postJson("/api/linear/open", async (req, res) => {
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  const match = url.match(/^https:\/\/linear\.app(\/\S*)?$/i);
  if (!match) {
    refuse(res, 400, "invalid_url", "Provide a linear.app URL.");
    return;
  }
  const deepLink = `linear:/${match[1] || "/"}`;
  if (LINEAR_DESKTOP_OPEN_LOG) {
    try {
      await fs.appendFile(LINEAR_DESKTOP_OPEN_LOG, `${JSON.stringify([deepLink])}\n`);
      res.json({ ok: true, recorded: true });
    } catch {
      res.json({ ok: false, code: "record_failed", error: "Couldn't record the Linear link." });
    }
    return;
  }
  if (!LINEAR_DESKTOP_OPEN_ENABLED) {
    res.json({ ok: false, code: "open_disabled", reason: "off", error: "Linear desktop open is off on this instance." });
    return;
  }
  // No timeout, as the route's `open` had before the adapter: a slow app launch
  // is not a failure.
  const opened = await PLATFORM.openApp(deepLink, { app: "Linear", timeoutMs: 0 });
  if (opened.reason === "app-missing") {
    res.json({ ok: false, code: "app_missing", reason: "app-missing", error: "The Linear app isn't installed." });
    return;
  }
  res.json(
    opened.ok
      ? { ok: true }
      : {
        ok: false,
        code: opened.reason === "unavailable" ? "unavailable" : "open_failed",
        ...(opened.reason ? { reason: opened.reason } : {}),
        error: "Couldn't open the Linear app.",
      },
  );
});

// Parse a pasted Linear ticket reference — a full linear.app URL or a bare
// identifier (e.g. "OPS-462"). Returns {identifier, url}; throws (status 400,
// code invalid_ticket) if no identifier can be found. Reused by the workspace
// config popup's add-ticket.
function parseLinearTicketInput(input = "") {
  const value = String(input || "").trim();
  if (!value) {
    throw Object.assign(new Error("Paste a Linear ticket ID or URL."), { status: 400, code: "invalid_ticket" });
  }
  const urlMatch = value.match(/linear\.app\/[^/\s]+\/issue\/([A-Z][A-Z0-9]+-\d+)/i);
  const idMatch = value.match(/\b([A-Z][A-Z0-9]+-\d+)\b/i);
  const identifier = (urlMatch?.[1] || idMatch?.[1] || "").toUpperCase();
  if (!identifier) {
    throw Object.assign(new Error("Could not find a Linear ticket ID in that input."), {
      status: 400,
      code: "invalid_ticket",
    });
  }
  const slug = linearWorkspaceSlug();
  return {
    identifier,
    url: urlMatch ? value : slug ? `https://linear.app/${slug}/issue/${identifier}` : "",
  };
}

// Enrich a ticket reference with title/state/assignee/etc. from the Linear API.
// Fail-open: with no token (or on any API error) it returns the parsed
// identifier+url with a `fetchError` so the card still renders.
async function fetchLinearIssue(input) {
  const parsed = parseLinearTicketInput(input);
  const token = linearToken();
  const fallback = {
    identifier: parsed.identifier,
    url: parsed.url,
    title: "",
    state: "",
    assignee: "",
    priority: "",
    labels: [],
    source: token ? "linear" : "local",
    fetchError: "",
  };
  if (!token) {
    return {
      ...fallback,
      fetchError: integrationEnabled("linear") ? "Set LINEAR_API_KEY to fetch ticket details." : integrationDisabledMessage("linear"),
    };
  }
  try {
    const result = await linearGraphql(
      `
          query ReportViewerIssue($id: String!) {
            issue(id: $id) {
              identifier
              title
              url
              priorityLabel
              state { name }
              assignee { name }
              labels { nodes { name } }
            }
          }
        `,
      { id: parsed.identifier },
      { token, timeoutMs: 8000 },
    );
    if (!result.ok) {
      return { ...fallback, source: "local", fetchError: result.error };
    }
    const issue = result.payload.data?.issue;
    if (!issue) {
      return { ...fallback, source: "local", fetchError: "Linear did not return a matching issue." };
    }
    return {
      ...fallback,
      identifier: issue.identifier || parsed.identifier,
      url: issue.url || parsed.url,
      title: issue.title || "",
      state: issue.state?.name || "",
      assignee: issue.assignee?.name || "",
      priority: issue.priorityLabel || "",
      labels: (issue.labels?.nodes || []).map((label) => label.name).filter(Boolean),
      fetchError: "",
    };
  } catch (error) {
    return { ...fallback, source: "local", fetchError: error.message || "Linear lookup failed." };
  }
}

// Look up a Linear ticket by URL or ID for the workspace config popup. Read-only.
// A refusal is the envelope (4.5b): 400 invalid_ticket (no ticket ID in the
// input); anything else thrown keeps its status (400 when none) as
// request_failed. The lookup itself fails open (fetchError).
app.post("/api/linear/issue", async (req, res) => {
  try {
    const issue = await fetchLinearIssue((req.body || {}).input);
    res.json({ ok: true, issue });
  } catch (error) {
    refuseCaught(res, error);
  }
});

async function fetchLinearAssignedIssues() {
  const token = linearToken();
  if (!token) return { configured: false, ...(!integrationEnabled("linear") && { disabled: true }), viewer: "", issues: [] };
  const issues = [];
  let viewer = "";
  let after = null;
  for (let page = 0; page < 8; page += 1) {
    const result = await linearGraphql(
      LINEAR_PLAN_QUERY,
      after ? { first: 25, after } : { first: 25 },
      { token, timeoutMs: 15000 },
    );
    if (!result.ok) {
      return { configured: true, viewer, issues, error: result.error };
    }
    noteLinearOrganization(result.payload);
    const mapped = mapLinearAssignedPayload(result.payload);
    if (mapped.viewer) viewer = mapped.viewer;
    issues.push(...mapped.issues);
    const pageInfo = result.payload.data?.viewer?.assignedIssues?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }
  return { configured: true, viewer, issues: await enrichForeignGithubLinks(issues, token) };
}

async function enrichForeignGithubLinks(issues, token) {
  const seen = new Set();
  const missing = [];
  for (const issue of issues || []) {
    const id = issue?.identifier;
    if (!id || issue.githubUrl || issue.mine || seen.has(id)) continue;
    seen.add(id);
    missing.push(id);
  }
  if (!missing.length) return issues;
  const found = {};
  try {
    for (let i = 0; i < Math.min(missing.length, 24); i += 8) {
      const chunk = missing.slice(i, i + 8);
      const fields = chunk
        .map(
          (id, idx) =>
            `i${idx}: issue(id: ${JSON.stringify(id)}) { identifier attachments(first: 8) { nodes { url sourceType } } }`,
        )
        .join("\n");
      const result = await linearGraphql(
        `query ReportViewerPlanGithub {\n${fields}\n}`,
        undefined,
        { token, timeoutMs: 12000, retries: 0 },
      );
      if (!result.ok) continue;
      for (const node of Object.values(result.payload.data || {})) {
        const identifier = node?.identifier;
        if (!identifier) continue;
        const url = pickGithubUrl(node.attachments?.nodes);
        if (url) found[String(identifier).toUpperCase()] = url;
      }
    }
  } catch {
    return issues;
  }
  if (!Object.keys(found).length) return issues;
  return issues.map((issue) =>
    found[issue.identifier] && !issue.githubUrl
      ? { ...issue, githubUrl: found[issue.identifier] }
      : issue,
  );
}

function planWorkspaceFacts() {
  const workspacesByTicket = {};
  const runningWorkspaceIds = [];
  if (!workspaceStore) return { workspacesByTicket, runningWorkspaceIds };
  for (const ws of workspaceStore.list()) {
    let running = false;
    for (const item of ws.items || []) {
      if (item.type !== "terminal") continue;
      const terminalId = item.ref?.terminalId;
      const session = terminalId ? terminals.get(terminalId) : null;
      if (session?.activity?.state === "running") running = true;
    }
    if (running) runningWorkspaceIds.push(ws.id);
    for (const ticket of ws.tickets || []) {
      const identifier = ticket.identifier;
      if (!identifier) continue;
      if (!workspacesByTicket[identifier]) workspacesByTicket[identifier] = [];
      workspacesByTicket[identifier].push({ id: ws.id, name: ws.name || "" });
    }
  }
  return { workspacesByTicket, runningWorkspaceIds };
}

function planWakeFacts() {
  const wakeByTicket = {};
  if (!taskStore) return wakeByTicket;
  for (const task of taskStore.list()) {
    const identifier = linearTaskKey(task.sourceRef);
    if (!identifier) continue;
    wakeByTicket[identifier] = { id: task.id, state: task.state };
  }
  return wakeByTicket;
}

function buildLinearPlanPayload(fetched) {
  const facts = { ...planWorkspaceFacts(), wakeByTicket: planWakeFacts() };
  const model = buildPlanModel(fetched.issues || [], {
    tasks: taskStore ? taskStore.list() : [],
    facts,
  });
  return {
    configured: Boolean(fetched.configured),
    error: fetched.error || "",
    viewer: fetched.viewer || "",
    tasks: Boolean(taskStore),
    next: model.next,
    ready: model.ready,
    projects: model.projects,
    issues: model.issues,
  };
}

if (LINEAR_PLAN_TEST) {
  app.post("/api/linear/plan/_test/set", (req, res) => {
    linearPlanTestIssues = Array.isArray(req.body?.issues) ? req.body.issues : [];
    linearPlanTestEmojis = Array.isArray(req.body?.emojis) ? req.body.emojis : null;
    linearPlanTestEmojiFiles =
      req.body?.emojiFiles && typeof req.body.emojiFiles === "object" ? req.body.emojiFiles : {};
    linearPlanTestReactionFailure =
      typeof req.body?.failReactions === "string" ? req.body.failReactions : "";
    linearPlanTestReactionHoldMs = Math.max(0, Math.min(10_000, Number(req.body?.holdReactionsMs) || 0));
    linearPlanTestStats = { reactionCalls: [], emojiFetches: [] };
    linearPlanCache = { at: 0, ttl: LINEAR_PLAN_CACHE_TTL_MS, data: null };
    linearEmojiNames.reset();
    linearEmojiImageCache.clear();
    res.json({ ok: true });
  });
  // Change only how reaction writes behave (and restart their log), keeping
  // the seeded issues as earlier writes left them.
  app.post("/api/linear/plan/_test/reactions", (req, res) => {
    linearPlanTestReactionFailure =
      typeof req.body?.failReactions === "string" ? req.body.failReactions : "";
    linearPlanTestReactionHoldMs = Math.max(0, Math.min(10_000, Number(req.body?.holdReactionsMs) || 0));
    linearPlanTestStats = { ...linearPlanTestStats, reactionCalls: [] };
    res.json({ ok: true });
  });
  app.get("/api/linear/plan/_test/stats", (req, res) => {
    res.json(linearPlanTestStats);
  });
}

// Workspace (custom) emoji, for reaction chips and the picker. Their images
// live on uploads.linear.app behind the API key, so the browser loads them
// through GET /api/linear/emoji/:name (below), never the upstream URL. The name
// list is stale-while-revalidate (linear-reactions.js): 10 min, 1 min after a
// failure, and a stalled read never holds a ticket. No list just means a custom
// reaction shows as :name:.
const LINEAR_EMOJI_LIST_CAP = 250;
const LINEAR_EMOJI_IMAGE_MAX_BYTES = 1024 * 1024;
const LINEAR_EMOJI_IMAGE_TTL_MS = 60 * 60_000;
const LINEAR_EMOJI_IMAGE_CACHE_CAP = 64;
const linearEmojiImageCache = new Map();

function linearEmojiImagePath(name) {
  return `/api/linear/emoji/${encodeURIComponent(name)}`;
}

async function readLinearCustomEmojis() {
  if (!integrationEnabled("linear")) return { ok: false, nodes: [] };
  if (LINEAR_PLAN_TEST && linearPlanTestEmojis) {
    return { ok: true, nodes: linearPlanTestEmojis };
  }
  if (!linearToken()) return { ok: false, nodes: [] };
  const result = await linearGraphql(
    LINEAR_EMOJIS_QUERY,
    { first: LINEAR_EMOJI_LIST_CAP },
    { timeoutMs: 8000 },
  );
  if (!result.ok) return { ok: false, nodes: [] };
  return { ok: true, nodes: result.payload?.data?.emojis?.nodes || [] };
}

const linearEmojiNames = createLinearEmojiNames({
  read: readLinearCustomEmojis,
  isName: isLinearReactionEmoji,
});

// A workspace emoji shadows a standard one of the same name, as in the picker.
function linearEmojiDisplay(name) {
  if (linearEmojiNames.names().has(name)) {
    return { glyph: "", imageUrl: linearEmojiImagePath(name) };
  }
  return { glyph: slackEmojiForName(name) || "", imageUrl: "" };
}

// A failed read names its code (4.5b), which the detail route's 502 carries.
async function fetchLinearIssueDetail(identifier) {
  if (!integrationEnabled("linear")) {
    return { ok: false, code: "integration-disabled", error: integrationDisabledMessage("linear"), issue: null };
  }
  if (!linearToken()) {
    return { ok: false, code: "not_configured", error: "Set LINEAR_API_KEY to fetch ticket details.", issue: null };
  }
  const [result] = await Promise.all([
    linearGraphql(LINEAR_PLAN_ISSUE_QUERY, { id: identifier }, { timeoutMs: 12000 }),
    linearEmojiNames.current(),
  ]);
  if (!result.ok) {
    return { ok: false, code: "upstream_error", error: result.error, issue: null };
  }
  const issue = mapLinearIssueDetail(result.payload, { emojiFor: linearEmojiDisplay });
  if (!issue) return { ok: false, code: "issue_not_found", error: "Linear did not return a matching issue.", issue: null };
  return { ok: true, error: "", issue };
}

// A refusal is the envelope (4.5b): 400 invalid_ticket; 404 issue_not_found
// (the test seam); 502 not_configured | upstream_error | issue_not_found (the
// read failed); request_failed for anything else thrown (its status, 400 when
// none). Turned off it stays a soft 200 {ok: false}, now coded
// integration-disabled (core's code for the same gate).
app.get("/api/linear/plan/issue/:identifier", async (req, res) => {
  try {
    const parsed = parseLinearTicketInput(req.params.identifier);
    if (!integrationEnabled("linear")) {
      // Turned off (2.9b): the detail pane shows the sentence.
      res.json({
        ok: false, code: "integration-disabled", configured: false, disabled: true, issue: null,
        error: integrationDisabledMessage("linear"),
      });
      return;
    }
    if (LINEAR_PLAN_TEST && linearPlanTestIssues) {
      const raw = findTestLinearIssue(parsed.identifier);
      if (!raw) {
        refuse(res, 404, "issue_not_found", `No test issue ${parsed.identifier}.`);
        return;
      }
      const relatedNode = (id) => {
        const other =
          linearPlanTestIssues.find(
            (issue) => String(issue?.identifier || "").toUpperCase() === String(id || "").toUpperCase(),
          ) || { identifier: id };
        return {
          identifier: other.identifier,
          title: other.title || "",
          url: other.url || "",
          state: { name: other.state || "", type: other.stateType || "" },
          assignee: { name: other.assignee || "" },
        };
      };
      await linearEmojiNames.current();
      res.json({
        ok: true,
        issue: mapLinearIssueDetail({
          data: {
            viewer: { id: LINEAR_PLAN_TEST_VIEWER_ID },
            issue: {
              ...raw,
              reactions: Array.isArray(raw.reactions) ? raw.reactions : [],
              description: raw.description || "",
              url: raw.url || "",
              state: { name: raw.state, type: raw.stateType },
              assignee: { name: raw.assignee },
              project: raw.projectId ? { id: raw.projectId, name: raw.projectName } : null,
              attachments: { nodes: raw.attachments || [] },
              relations: {
                nodes: (raw.blocks || []).map((id) => ({ type: "blocks", relatedIssue: relatedNode(id) })),
              },
              inverseRelations: {
                nodes: (raw.blockedBy || []).map((id) => ({ type: "blocks", issue: relatedNode(id) })),
              },
              comments: { nodes: Array.isArray(raw.comments) ? raw.comments : raw.comments?.nodes || [] },
              history: { nodes: Array.isArray(raw.history) ? raw.history : raw.history?.nodes || [] },
              creator: typeof raw.creator === "string" ? { name: raw.creator } : raw.creator || null,
              children: { nodes: raw.children || [] },
              parent: raw.parent || null,
            },
          },
        }, { emojiFor: linearEmojiDisplay }),
      });
      return;
    }
    const result = await fetchLinearIssueDetail(parsed.identifier);
    if (!result.ok) {
      refuse(res, result.issue ? 200 : 502, result.code, result.error, { issue: result.issue });
      return;
    }
    res.json(result);
  } catch (error) {
    refuseCaught(res, error);
  }
});

function linearCommentNodes(issue) {
  if (Array.isArray(issue?.comments?.nodes)) return issue.comments.nodes;
  if (Array.isArray(issue?.comments)) return issue.comments;
  return [];
}

function appendTestLinearComment(raw, { body, parentId }) {
  const comments = linearCommentNodes(raw);
  if (parentId && !comments.some((row) => row?.id === parentId)) {
    const err = new Error("No comment to reply to.");
    err.status = 400;
    err.code = "parent_not_found";
    throw err;
  }
  const created = {
    id: `cmt-${randomUUID()}`,
    body,
    createdAt: new Date().toISOString(),
    user: { name: "You" },
    parent: parentId ? { id: parentId } : null,
  };
  raw.comments = [...comments, created];
  return created;
}

async function createLinearIssueComment(identifier, { body, parentId }) {
  if (!linearToken()) {
    const err = new Error("Set LINEAR_API_KEY to comment from here.");
    err.status = 400;
    err.code = "not_configured";
    throw err;
  }
  const input = { issueId: identifier, body };
  if (parentId) input.parentId = parentId;
  // resilient:false — a commentCreate mutation must NOT be retried on timeout;
  // a re-issued write can double-post.
  const result = await linearGraphql(
    LINEAR_COMMENT_CREATE,
    { input },
    { resilient: false, timeoutMs: 12000 },
  );
  const created = result.payload?.data?.commentCreate;
  if (!result.ok || !created?.success || !created.comment) {
    const err = new Error(result.error || "Linear did not accept that comment.");
    err.status = 502;
    err.code = "upstream_error";
    throw err;
  }
  return created.comment;
}

// A refusal is the envelope (4.5b): 400 invalid_ticket | comment_required |
// comment_too_long | not_configured | parent_not_found (the test seam), 404
// issue_not_found (the test seam), 409 integration-disabled (core's), 502
// upstream_error (Linear refused it), request_failed for anything else thrown
// (a transport failure: its status, 400 when none). Never retried
// (resilient:false).
app.post("/api/linear/plan/issue/:identifier/comment", async (req, res) => {
  try {
    const parsed = parseLinearTicketInput(req.params.identifier);
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    const parentId = typeof req.body?.parentId === "string" ? req.body.parentId.trim() : "";
    if (!body) {
      refuse(res, 400, "comment_required", "Write a comment first.");
      return;
    }
    if (body.length > 100_000) {
      refuse(res, 400, "comment_too_long", "Comment is too long.");
      return;
    }
    if (refuseDisabledIntegration(res, "linear")) return;
    let comment;
    if (LINEAR_PLAN_TEST && linearPlanTestIssues) {
      const raw = findTestLinearIssue(parsed.identifier);
      if (!raw) {
        refuse(res, 404, "issue_not_found", `No test issue ${parsed.identifier}.`);
        return;
      }
      comment = appendTestLinearComment(raw, { body, parentId });
    } else {
      comment = await createLinearIssueComment(parsed.identifier, { body, parentId });
    }
    res.json({
      ok: true,
      comment: {
        id: comment.id || "",
        body: comment.body || body,
        createdAt: comment.createdAt || new Date().toISOString(),
        author: comment.user?.name || comment.author || "You",
        parentId: comment.parent?.id || parentId || "",
        url: comment.url || "",
      },
    });
  } catch (error) {
    refuseCaught(res, error);
  }
});

// Reactions: add or remove YOUR reaction on a ticket or one of its comments
// (linear-reactions.js reads the target first, so add is idempotent and remove
// deletes only your own reaction ids). The answer is the target's reactions
// after the write, mapped like the detail GET.
const LINEAR_REACTION_COMMENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Like Linear's issue(id:), the seam resolves a test issue by identifier, id or
// any of its previousIdentifiers (a ticket that moved teams).
function findTestLinearIssue(id) {
  const wanted = String(id || "").toUpperCase();
  return (linearPlanTestIssues || []).find((issue) =>
    [issue?.identifier, issue?.id, ...(Array.isArray(issue?.previousIdentifiers) ? issue.previousIdentifiers : [])]
      .some((value) => value && String(value).toUpperCase() === wanted),
  );
}

function testLinearIssueUuid(raw) {
  return raw?.id || `issue-${raw?.identifier}`;
}

// Test seam: Linear's GraphQL for the four reaction operations over the seeded
// issues, so the probes run the real changeLinearReaction. Errors take Linear's
// shapes (a missing entity is an INPUT_ERROR, never a null field).
async function testLinearReactionGraphql(query, variables = {}, opts = {}) {
  const operation = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] || "";
  linearPlanTestStats.reactionCalls.push({ operation, variables, resilient: opts.resilient !== false });
  const ok = (data) => ({ ok: true, status: 200, payload: { data }, error: "" });
  const failure = (message, code) => ({
    ok: false,
    status: 200,
    payload: { data: null, errors: [{ message, ...(code ? { extensions: { code } } : {}) }] },
    error: message,
  });
  const notFound = (kind) => failure(`Entity not found: ${kind}`, "INPUT_ERROR");
  const viewer = { id: LINEAR_PLAN_TEST_VIEWER_ID };
  const findComment = (id) => {
    for (const issue of linearPlanTestIssues || []) {
      const comment = linearCommentNodes(issue).find((row) => row?.id === id);
      if (comment) return { issue, comment };
    }
    return null;
  };
  const writeRefused = async () => {
    if (linearPlanTestReactionHoldMs) {
      await new Promise((resolve) => setTimeout(resolve, linearPlanTestReactionHoldMs));
    }
    return linearPlanTestReactionFailure ? failure(linearPlanTestReactionFailure) : null;
  };
  if (operation === "ReportViewerIssueReactions") {
    const raw = findTestLinearIssue(variables.id);
    if (!raw) return notFound("Issue");
    return ok({
      viewer,
      issue: { id: testLinearIssueUuid(raw), identifier: raw.identifier, reactions: raw.reactions || [] },
    });
  }
  if (operation === "ReportViewerCommentReactions") {
    const raw = findTestLinearIssue(variables.issueId);
    if (!raw) return notFound("Issue");
    const found = findComment(variables.id);
    if (!found) return notFound("Comment");
    return ok({
      viewer,
      issue: { id: testLinearIssueUuid(raw) },
      comment: {
        id: found.comment.id,
        issue: { id: testLinearIssueUuid(found.issue) },
        reactions: found.comment.reactions || [],
      },
    });
  }
  if (operation === "ReportViewerReactionCreate") {
    const refused = await writeRefused();
    if (refused) return refused;
    const input = variables.input || {};
    const holder = input.commentId
      ? findComment(input.commentId)?.comment
      : (linearPlanTestIssues || []).find((issue) => testLinearIssueUuid(issue) === input.issueId);
    if (!holder) return notFound(input.commentId ? "Comment" : "Issue");
    const reaction = {
      id: input.id,
      emoji: input.emoji,
      createdAt: new Date().toISOString(),
      user: { id: LINEAR_PLAN_TEST_VIEWER_ID, name: "You" },
    };
    holder.reactions = [...(Array.isArray(holder.reactions) ? holder.reactions : []), reaction];
    return ok({ reactionCreate: { success: true, reaction } });
  }
  if (operation === "ReportViewerReactionDelete") {
    const refused = await writeRefused();
    if (refused) return refused;
    for (const issue of linearPlanTestIssues || []) {
      for (const holder of [issue, ...linearCommentNodes(issue)]) {
        const rows = Array.isArray(holder?.reactions) ? holder.reactions : [];
        if (rows.some((row) => row?.id === variables.id)) {
          holder.reactions = rows.filter((row) => row?.id !== variables.id);
          return ok({ reactionDelete: { success: true } });
        }
      }
    }
    return notFound("Reaction");
  }
  return failure(`The test seam has no ${operation || "such operation"}.`);
}

// JSON only: the kit's gate answers 415 json-required with the route's own
// sentence. A refusal is the envelope (4.5b): 400 invalid_ticket |
// invalid_emoji | invalid_comment_id | invalid_action | not_configured, 404
// issue_not_found | comment_not_found, 409 integration-disabled (core's), 502
// upstream_error (Linear refused the read or the write) | upstream_unreachable
// (no answer: a write may still have landed), request_failed for anything
// else thrown. The writes are never retried (linear-reactions.js).
app.post("/api/linear/plan/issue/:identifier/reaction", jsonOnly({ message: "Send the reaction as JSON." }), async (req, res) => {
  try {
    const parsed = parseLinearTicketInput(req.params.identifier);
    const emoji = typeof req.body?.emoji === "string" ? req.body.emoji.trim() : "";
    const commentId = typeof req.body?.commentId === "string" ? req.body.commentId.trim() : "";
    const action = req.body?.action;
    if (!isLinearReactionEmoji(emoji)) {
      refuse(res, 400, "invalid_emoji", "Pick an emoji to react with.");
      return;
    }
    if (commentId && !LINEAR_REACTION_COMMENT_ID_RE.test(commentId)) {
      refuse(res, 400, "invalid_comment_id", "That isn't a Linear comment id.");
      return;
    }
    if (action !== "add" && action !== "remove") {
      refuse(res, 400, "invalid_action", "Reaction action must be 'add' or 'remove'.");
      return;
    }
    if (refuseDisabledIntegration(res, "linear")) return;
    const testSeam = LINEAR_PLAN_TEST && linearPlanTestIssues;
    if (!testSeam && !linearToken()) {
      refuse(res, 400, "not_configured", "Set LINEAR_API_KEY to react from here.");
      return;
    }
    const changed = await changeLinearReaction(
      { identifier: parsed.identifier, commentId, emoji, action },
      { graphql: testSeam ? testLinearReactionGraphql : linearGraphql },
    );
    await linearEmojiNames.current();
    res.json({
      ok: true,
      commentId,
      reactions: compactLinearReactions(changed.rows, {
        viewerId: changed.viewerId,
        emojiFor: linearEmojiDisplay,
      }),
    });
  } catch (error) {
    refuseCaught(res, error);
  }
});

// The picker's workspace-emoji list: names plus this server's image path.
// `fresh` is false when the last read of Linear's list failed, so the browser
// asks again soon instead of keeping a stale (or empty) list for 10 minutes.
app.get("/api/linear/emojis", async (req, res) => {
  if (!integrationEnabled("linear")) {
    res.json({ fresh: false, disabled: true, emojis: [] });
    return;
  }
  const { names, fresh } = await linearEmojiNames.current({ waitMs: 5000 });
  res.json({
    fresh,
    emojis: [...names.keys()].map((name) => ({ name, url: linearEmojiImagePath(name) })),
  });
});

// Test seam: serves the seeded `emojiFiles` for their upstream URLs (status,
// type, a base64 body or `size` filler bytes, declared length) and logs every
// request, so the probes run the real fetchLinearEmojiImage with only fetch
// swapped.
async function testLinearEmojiFetch(url, init = {}) {
  linearPlanTestStats.emojiFetches.push({
    url,
    redirect: init.redirect || "",
    authorized: Boolean(init.headers?.Authorization),
  });
  const file = linearPlanTestEmojiFiles[url];
  if (!file) return new Response("", { status: 404 });
  const headers = {};
  if (file.type) headers["content-type"] = file.type;
  if (file.location) headers.location = file.location;
  if (file.length !== undefined) headers["content-length"] = String(file.length);
  const body = Number.isInteger(file.size) && file.size > 0
    ? Buffer.alloc(Math.min(file.size, 4 * 1024 * 1024), 7)
    : Buffer.from(String(file.base64 || ""), "base64");
  return new Response(body, {
    status: file.status || 200,
    headers,
  });
}

// Only a name from Linear's own emoji list resolves (linear-reactions.js keeps
// the key on https uploads.linear.app, refuses redirects and non-raster types,
// and caps the body at 1 MiB). Cached an hour.
async function loadLinearEmojiImage(name) {
  const { names } = await linearEmojiNames.current();
  const url = names.get(name);
  if (!url) return null;
  const cached = linearEmojiImageCache.get(name);
  if (cached && cached.url === url && Date.now() - cached.at < LINEAR_EMOJI_IMAGE_TTL_MS) {
    return cached;
  }
  const testSeam = LINEAR_PLAN_TEST && linearPlanTestEmojis;
  const image = await fetchLinearEmojiImage(url, {
    token: testSeam ? "test-token" : linearToken(),
    fetchImpl: testSeam ? testLinearEmojiFetch : fetch,
    maxBytes: LINEAR_EMOJI_IMAGE_MAX_BYTES,
  });
  if (!image) return null;
  const entry = { ...image, url, at: Date.now() };
  linearEmojiImageCache.delete(name);
  linearEmojiImageCache.set(name, entry);
  while (linearEmojiImageCache.size > LINEAR_EMOJI_IMAGE_CACHE_CAP) {
    linearEmojiImageCache.delete(linearEmojiImageCache.keys().next().value);
  }
  return entry;
}

// An <img> source: a refusal answers no image, now in the envelope (4.5b; the
// bodies were empty before): 400 invalid_emoji, 404 integration-disabled (Linear
// turned off) or emoji_not_found.
app.get("/api/linear/emoji/:name", async (req, res) => {
  const name = String(req.params.name || "");
  if (!isLinearReactionEmoji(name)) {
    refuse(res, 400, "invalid_emoji", "That isn't an emoji name.");
    return;
  }
  // Turned off (2.9b): no image, cached ones included (the caches stay warm
  // for a re-enable; Disconnect clears them).
  if (!integrationEnabled("linear")) {
    refuse(res, 404, "integration-disabled", integrationDisabledMessage("linear"));
    return;
  }
  let image = null;
  try {
    image = await loadLinearEmojiImage(name);
  } catch {
    image = null;
  }
  if (!image) {
    refuse(res, 404, "emoji_not_found", "No such workspace emoji.");
    return;
  }
  res.set({
    "Content-Type": image.type,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
  res.send(image.bytes);
});

app.get("/api/linear/plan", async (req, res) => {
  if (!integrationEnabled("linear")) {
    // Turned off (2.9b): before the test seam and the cache.
    res.json({ ...buildLinearPlanPayload({ configured: false, viewer: "", issues: [] }), disabled: true });
    return;
  }
  const now = Date.now();
  const maxAge = req.query?.fresh === "1" ? LINEAR_PLAN_FRESH_FLOOR_MS : LINEAR_PLAN_CACHE_TTL_MS;
  let fetched;
  if (LINEAR_PLAN_TEST && linearPlanTestIssues) {
    fetched = { configured: true, viewer: "test", issues: linearPlanTestIssues };
  } else if (linearPlanCache.data && now - linearPlanCache.at < maxAge) {
    fetched = linearPlanCache.data;
  } else {
    const linearEpoch = integrationEpochs.linear;
    try {
      fetched = await fetchLinearAssignedIssues();
    } catch (error) {
      fetched = {
        configured: true,
        viewer: "",
        issues: [],
        error: error.message || "Unable to reach Linear.",
      };
    }
    // Read with a key a Disconnect removed meanwhile: neither cached nor served.
    if (linearEpoch !== integrationEpochs.linear) {
      fetched = { configured: false, viewer: "", issues: [] };
    } else {
      const ttl =
        fetched.configured && !fetched.error ? LINEAR_PLAN_CACHE_TTL_MS : 20_000;
      linearPlanCache = { at: now, ttl, data: fetched };
    }
  }
  res.json(buildLinearPlanPayload(fetched));
});

// Connect checks the pasted key against this BEFORE any upstream call or write
// and answers 400: 1-256 visible ASCII characters (no space, no control
// character), well inside what SECRETS.set accepts (server.js's rule until 3.11).
const CONNECT_TOKEN_RE = /^[\x21-\x7e]{1,256}$/;

// "Connect" flow: validate a pasted Linear personal API key, then store it
// (storeConnectValues), so the widget populates without a server restart. A
// refusal is the envelope (4.5b): 400 key_required | invalid_key | key_rejected
// (Linear refused the key), 409 setting-overridden, 502 upstream_unreachable;
// core's helpers answer 403 upstream-refused (an isolated instance aimed at the
// real Linear, 2.11), 409 credential-overridden, the settings store's codes
// (enableIntegrationsForConnect) and the secrets store's (storeConnectValues).
// A pasted key's shape refusal ([code, message]), or null when it may be tried.
function connectKeyShapeRefusal(key) {
  if (!key) return ["key_required", "Paste a Linear personal API key."];
  if (!CONNECT_TOKEN_RE.test(key)) {
    return ["invalid_key", "That doesn't look like a Linear API key (one line of visible characters, no spaces)."];
  }
  return null;
}

app.post("/api/linear/notifications/connect", async (req, res) => {
  const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
  const shape = connectKeyShapeRefusal(key);
  if (shape) {
    refuse(res, 400, ...shape);
    return;
  }
  if (refuseUpstream(res, "Linear Connect", [readRow("linear.apiUrl")])) return;
  if (refuseOverriddenConnect(res, [["linear.apiKey", key]])) return;
  // An env line keeping Linear off (2.9b): the key would be stored unused.
  if (integrationForcedOff("linear")) {
    res.status(409).json({ ok: false, ...settingOverriddenBody("linear") });
    return;
  }
  let viewer;
  try {
    // Validate the PASTED key (not the ambient env one) — pass it explicitly.
    // Resilient (worst case ~16.7s at timeoutMs 8000 + one retry) so a dead
    // network doesn't reject a good key on a single dark-wake blip; the FE
    // submit button holds a pending state for that window.
    const result = await linearGraphql("query { viewer { id name organization { urlKey } } }", undefined, {
      token: key,
      timeoutMs: 8000,
    });
    if (!result.ok || !result.payload?.data?.viewer?.id) {
      refuse(res, 400, "key_rejected", result.payload?.errors?.[0]?.message || "That key didn't work. Check it and try again.");
      return;
    }
    viewer = result.payload.data.viewer;
  } catch (error) {
    refuse(res, 502, "upstream_unreachable", error.message || "Couldn't reach Linear.");
    return;
  }
  // Turn Linear on first (2.9b): a refusal stores nothing, and a failed key
  // write puts the setting back (undoConnectEnable).
  const enabled = enableIntegrationsForConnect(res, ["linear"], "Linear");
  if (!enabled) return;
  if (!storeConnectValues(res, [["linear.apiKey", key]], "the Linear key")) {
    undoConnectEnable(enabled, "the Linear key");
    return;
  }
  notificationStore?.setBacklogFloor?.("linear", Date.now());
  noteLinearOrganization({ data: { viewer } });
  // Clear notif + inbox + plan caches so Inbox/Plan don't serve a stale
  // "not configured" snapshot for a TTL right after connecting.
  invalidateLinearNotificationCaches();
  if (enabled.length) notificationStore?.bump("linear");
  res.json({ ok: true, viewer: { name: viewer.name || "" } });
});

// The notification connector (server.js registerNotificationConnectors' Linear
// half). Warmer: actively fetch so the store's 15s reconcile refreshes the cache
// with no tab open (tab-closed discovery). Then filter through the widget's
// dismiss ledger so a card the user × 'd is never (re-)born past its ledger.
// checkedAt = the cache's real fetch stamp for the degrade watchdog. Nothing
// while Linear is turned off (2.9b): {configured: false} latches health "not
// configured", so no degraded or health card, and its cards stay as they are.
{
  const disabledRead = (id, empty = { notifications: [] }) =>
    (integrationEnabled(id) ? null : { configured: false, disabled: true, ...empty });
  registerLinearConnector(ctx.notifications, {
    readLinear: async () => {
      const off = disabledRead("linear");
      if (off) return off;
      const data = (await linearNotifRead.fetch()) || { configured: false, notifications: [] };
      const result = { ...data, checkedAt: linearNotifRead.get().at };
      if (Array.isArray(result.notifications)) {
        result.notifications = result.notifications.filter((n) => !linearDismiss.has(n.id));
      }
      return result;
    },
  });
}

// The WAKE activity reader (server.js registered it in place until 3.11): a
// passive reader of the same warm cache, with the withCheckedAt shape; turned
// off (2.9b) it reads as not configured: no cursor, no health.
if (taskStore) {
  const readCache = (cache, fallback) => (cache?.data ? { ...cache.data, checkedAt: cache.at } : fallback);
  const readCacheIf = (id, cache) => (integrationEnabled(id)
    ? readCache(cache, { configured: false, notifications: [] })
    : { configured: false, disabled: true, notifications: [] });
  ctx.tasks.registerActivitySource("linear", {
    read: () => readCacheIf("linear", linearNotifRead.get()),
    extract: linearActivityTs,
  });
}

// The ticket provider (plugin-core.js lookupTicket, 3.5): the issue lookup the
// workspace popup's add-ticket posts to /api/linear/issue. It fails open to a
// local ticket (no key, an API error) and throws (status 400) on an input with
// no identifier. No core caller reads it yet.
ctx.workspaces.registerTicketProvider({ id: "linear", lookup: (input) => fetchLinearIssue(input) });

// What server.js reaches back for (the linear.core service): a settings toggle
// (INTEGRATION_RUNTIME, 2.9b), Disconnect's purge (2.7) and the NOTIF_TEST seed.
// Linear has no workers of its own: its connector reads through warm caches, so
// a toggle drops those caches and re-runs the connector at once (off: it latches
// "not configured", which clears a degraded card; on: it reads again, with the
// backlog floor at now so what piled up while off does not alert, as after a
// Connect).
const runtime = Object.freeze({
  start: () => {
    notificationStore?.setBacklogFloor?.("linear", Date.now());
    invalidateLinearNotificationCaches();
    notificationStore?.bump("linear");
  },
  stop: () => {
    invalidateLinearNotificationCaches();
    notificationStore?.bump("linear");
  },
});
// Disconnect's steps 3 and 4: fence the reads in flight, drop every cache and
// the learned slug, and remove the dismiss ledger's file (fileStep records it).
function purge({ fileStep, rel, purged }) {
  integrationEpochs.linear += 1;
  invalidateLinearNotificationCaches();
  fileStep(rel(LINEAR_NOTIF_STATE_PATH), () => linearDismiss.reset());
  linearLearnedSlug = "";
  linearEmojiNames.reset();
  linearEmojiImageCache.clear();
  purged.push("linear caches");
}
// The NOTIF_TEST source-cache seam (/api/notifications/_test/source-cache).
function seedNotificationCache(data) {
  linearNotifRead.seed(data, { ttl: 10 * 60_000 });
}
ctx.services.provide("linear.core", Object.freeze({ runtime, purge, seedNotificationCache }));
}
