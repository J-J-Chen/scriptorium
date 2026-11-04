// plugins/google/server/index.js — the google plugin's server half (phase 3
// increment 3.10): server.js's Gmail and Calendar blocks, moved in whole and in
// their order, inside register(ctx). The routes (every /api/gmail and /api/gcal
// path, the shared OAuth client's Connect and consent among them) go on
// ctx.router; the handles they read from server.js come from the core.google
// service (server.js googleCoreDeps) and ctx: the OAuth client and refresh token
// through ctx.secrets, the rows through ctx.config, the Gmail open steer through
// ctx.platform. The two connectors, the gmail WAKE activity source and the two
// DND bells register here, and server.js reaches back through the google.core
// service (the 2.9b runtime toggles, Disconnect's purge, the NOTIF_TEST seed).
// Gmail and Calendar each stay gated live by their Phase 2 rows (2.9b).
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createCachedRead,
  createLogger,
  fetchResilient,
  gmailActivityTs,
  isPlainObject,
  loadStateFile,
  readResilientJson,
  stateFileRow,
  toFiniteNumber,
  writeAtomicJson,
} from "../../../plugin-sdk.js";
import { summarizeLinearText } from "../../../shared/linear-inbox-model.js";
import { registerGoogleConnectors } from "./connector.js";

export function register(ctx) {
const app = ctx.router;
const STATE_DIR = ctx.services.get("core.stateDir");
const PORT = ctx.services.get("core.port");
// The loader's typed value of a schema row (ctx.config.value is readRow).
const readRow = (key) => ctx.config.value(key);
// The SecretStore (server.js's SECRETS): the OAuth client and refresh token.
const SECRETS = ctx.secrets;
// server.js's handles (googleCoreDeps), read once here: every one is built by now.
const coreDeps = ctx.services.get("core.google");
if (typeof coreDeps !== "function" || typeof STATE_DIR !== "string") {
  throw new Error("core.google and core.stateDir are not provided");
}
const {
  notificationStore, taskStore, stateProblems, STATE_BACKUP_DIR,
  integrationEnabled, refuseDisabledIntegration, integrationForcedOff, settingOverriddenBody,
  enableIntegrations, undoConnectEnable, refuseOverriddenConnect, storeConnectValues,
  makeDismissLedger, registerWidgetDismissRoutes: registerDismissRoutesOn,
  upstreamAllowed, upstreamRefusal, refuseUpstream,
  GMAIL_SCOPE, GCAL_SCOPE, NOTIF_DND_INTERVAL_RETENTION_MS,
} = coreDeps();
const stateLog = createLogger("state");
const settingsLog = createLogger("settings");
const secretsLog = createLogger("secrets");
const gmailLog = createLogger("gmail");
const calendarLog = createLogger("calendar");
// Gmail's open steer, through the platform adapter (null off macOS).
const steerBrowserTab = ctx.platform?.steerBrowserTab ?? null;
// The two sources' DND state, through the notifications facade (a frozen copy).
const notifDndConfig = { sourceDndState: (id) => ctx.notifications.dndState(id) };
// The DND bells (core's list named gmail, gcal until 3.10).
ctx.notifications.registerSource({ id: "gmail", dndBell: true });
ctx.notifications.registerSource({ id: "gcal", dndBell: true });
// The shared /dismiss + /clear pair, on this plugin's router.
const registerWidgetDismissRoutes = (base, dismiss, read) => registerDismissRoutesOn(base, dismiss, read, app);
// The HTTP kit's error envelope (4.5b, docs/agents/api-auth.md "The HTTP kit"):
// {ok: false, code, error: "<sentence>"}. Statuses and sentences are the
// pre-4.5b ones; the codes are new, so snake_case. The refusals core's helpers
// write (integration-disabled, credential-overridden, the secrets store codes,
// the shared dismiss pair) are core's.
const refuse = (res, status, code, error) => res.status(status).json({ ok: false, code, error });
// Disconnect's read fence (server.js's integrationEpochs.google until 3.10): a
// read that awaited across a Disconnect drops what it fetched with the old
// credential instead of caching it back (Calendar, Gmail's message metadata).
const integrationEpochs = { google: 0 };
// The Calendar DND occurrence ledger (server.js kept these beside the shared
// 36h retention window, core.google's NOTIF_DND_INTERVAL_RETENTION_MS, and
// config.js exported its path until 3.10).
const GCAL_DND_OCCURRENCE_PATH = path.join(STATE_DIR, "notifications-gcal-dnd-occurrences.json");
const GCAL_DND_OCCURRENCE_MAX = 2048;
let gcalDndOccurrenceEvidence = null;

// The Connect routes check the pasted values against these BEFORE any upstream
// call or write and answer 400: a Google desktop client id has Google's own
// shape (a Linear or Slack token: 1-256 visible ASCII characters, the plugins'
// own rules). Each is well inside what SECRETS.set accepts (one line, at most 8 KiB).
const CONNECT_GMAIL_CLIENT_ID_RE = /^[A-Za-z0-9.-]+\.apps\.googleusercontent\.com$/;
const CONNECT_GMAIL_CLIENT_SECRET_RE = /^[\x20-\x7e]{1,512}$/;

// Google's Connect: refused only when env lines keep both Gmail and Calendar
// off (one off is a Gmail-only or Calendar-only install).
function googleForcedOff() {
  return integrationForcedOff("gmail") && integrationForcedOff("gcal");
}

// --- Gmail notifications widget -------------------------------------------------
// Unread inbox email as a top-bar notification center, same frame as Linear and
// Slack. Beyond the shared local ×-dismiss, cards offer two Gmail-side actions:
// mark read (messages.modify removing UNREAD) and trash (messages.trash) — both
// covered by the gmail.modify scope, the narrowest one that can do this (full
// `mail.google.com` would also allow permanent deletion; we never do that).
//
// Auth is Google OAuth with a *Desktop app* client: desktop clients accept
// loopback redirect URIs on any localhost port without pre-registration, so the
// same pasted client works for the live server and dev instances. The client
// id/secret and the refresh token (the actual credential, with its email and
// scope) are SecretStore keys: a Connect and the OAuth callback store them in
// STATE_DIR/secrets.json (2.6b); the primary's .env.local client lines still
// win while they are there.
// There is no push for localhost (Gmail push needs a public Pub/Sub endpoint),
// so this polls like Linear: ~15s client poll over a ~12s server cache.
const GMAIL_NOTIF_CACHE_TTL_MS = readRow("google.gmail.notifCacheTtlMs");
const GMAIL_NOTIF_FRESH_FLOOR_MS = 3_000;
const GMAIL_NOTIF_RETRY_TTL_MS = 20_000;
const GMAIL_NOTIF_DISMISS_CAP = 2000;
const GMAIL_NOTIF_MAX_RESULTS = 25;
// What counts as a notification. Tabbed inboxes may want "category:primary
// in:inbox is:unread" so promotions/social don't swamp the widget.
const GMAIL_NOTIF_QUERY = readRow("google.gmail.notifQuery");
const GMAIL_NOTIF_STATE_PATH = path.join(STATE_DIR, "gmail-notifications.json");
// Test seams: probes point these at a mock Google (same pattern as
// REPORT_VIEWER_SLACK_API_BASE).
const GMAIL_API_BASE = readRow("google.gmail.apiBase");
const GMAIL_TOKEN_BASE = readRow("google.gmail.tokenBase");
// Every Google upstream the OAuth client and refresh token reach: core's
// upstream guard (2.11) refuses Connect and sign-in unless it allows all three
// (GCAL_API_BASE is the Calendar block's, below; read at request time).
const GOOGLE_UPSTREAMS = () => [GMAIL_API_BASE, GMAIL_TOKEN_BASE, GCAL_API_BASE];
const GMAIL_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
// GMAIL_SCOPE and GCAL_SCOPE come from config.js (2.9a: its
// integrationConfigured reads GCAL_SCOPE too).
// The Calendar widget shares this OAuth client and refresh token: one consent
// grants both scopes. Tokens minted before the Calendar widget existed lack
// the calendar scope and surface as its "authorize" stage until re-consent.
const GOOGLE_OAUTH_SCOPES = `${GMAIL_SCOPE} ${GCAL_SCOPE}`;
const GMAIL_REDIRECT_URI = `http://localhost:${PORT}/api/gmail/oauth/callback`;

const gmailNotifRead = createCachedRead({
  read: readGmailNotifications,
  ttlMs: GMAIL_NOTIF_CACHE_TTL_MS,
  retryTtlMs: GMAIL_NOTIF_RETRY_TTL_MS,
  freshFloorMs: GMAIL_NOTIF_FRESH_FLOOR_MS,
  onPublish: () => notificationStore?.bump("gmail"),
});
let gmailAccessToken = { token: null, expiresAt: 0 };
let gmailOauthPending = null; // { state, verifier, startedAt } for the in-flight consent
// A message's headers/snippet never change, so metadata is fetched once per id.
const gmailMessageMetaCache = new Map();

// Dismissals are plain message-id hides (the Linear model): a Gmail message id
// is born once and never accrues new activity, so the Slack watermark machinery
// doesn't apply — new mail in the same thread is a new id and surfaces normally.
const gmailDismiss = makeDismissLedger({
  statePath: GMAIL_NOTIF_STATE_PATH,
  name: "gmail-dismissed",
  cap: GMAIL_NOTIF_DISMISS_CAP,
  onChange: (ids) => {
    gmailNotifRead.invalidate();
    // Bridge the widget × into the unified store (see linearDismiss).
    // `gmail-widget` has NO ack-upstream policy and must never gain one.
    for (const id of ids) {
      void notificationStore?.applyCommand({
        id: `gmail:${id}`,
        command: "dismiss",
        widgetId: "gmail-widget",
      });
    }
  },
});

// The refresh token is the store's google.refreshToken (2.6b; the primary's
// 2.6a boot imported gmail-oauth.json's, which nothing reads or writes any more:
// it stays on disk as the rollback copy). gmailTokens caches it; the callback
// and an invalid_grant update both.
function loadGmailTokens() {
  const refreshToken = SECRETS.get("google.refreshToken");
  if (!refreshToken) return null;
  const meta = SECRETS.meta("google.refreshToken") || {};
  return {
    refreshToken,
    email: typeof meta.email === "string" ? meta.email : "",
    // Tokens from before scope tracking were minted for Gmail only (the import
    // copies such a file's scope as "").
    scope: typeof meta.scope === "string" && meta.scope ? meta.scope : GMAIL_SCOPE,
  };
}

let gmailTokens = loadGmailTokens();

// A revoked grant is permanent: drop the token that failed so the widget falls
// back to "Authorize" instead of erroring on every poll. Compare first, in
// memory and in the store: a re-consent during the refresh's await stored a new
// token, which a late invalid_grant for the old one must not remove. A store
// failure is logged and memory is still cleared (the next boot reads the dead
// token again and lands here once more).
function forgetGmailTokens(failed) {
  if (gmailTokens === failed) {
    gmailTokens = null;
    gmailAccessToken = { token: null, expiresAt: 0 };
  }
  if (SECRETS.get("google.refreshToken") !== failed.refreshToken) return;
  try {
    SECRETS.unset(["google.refreshToken"]);
  } catch (error) {
    secretsLog.warn(`[secrets] could not remove the revoked Google refresh token: ${error.message}`);
  }
}

function gmailClientCreds() {
  const clientId = (SECRETS.get("google.clientId") || "").trim();
  const clientSecret = (SECRETS.get("google.clientSecret") || "").trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// The widget's setup ladder: paste an OAuth client ("client") -> run the
// consent flow ("authorize") -> connected (null).
function gmailSetupStage() {
  if (!gmailClientCreds()) return "client";
  if (!gmailTokens) return "authorize";
  return null;
}

async function getGmailAccessToken() {
  // A backstop for the readers' own gates (2.9b): Gmail and Calendar share it.
  if (!integrationEnabled("gmail") && !integrationEnabled("gcal")) throw new Error("Google is turned off in Settings.");
  const creds = gmailClientCreds();
  const tokens = gmailTokens;
  if (!creds || !tokens) return null;
  if (gmailAccessToken.token && Date.now() < gmailAccessToken.expiresAt - 30_000) {
    return gmailAccessToken.token;
  }
  const response = await fetchResilient(`${GMAIL_TOKEN_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: tokens.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const payload = await readResilientJson(response);
  if (!response.ok || !payload.access_token) {
    if (payload.error === "invalid_grant") {
      forgetGmailTokens(tokens);
      throw new Error("Gmail access was revoked — re-authorize from the widget.");
    }
    throw new Error(
      payload.error_description ||
        payload.error ||
        `Google token endpoint returned ${response.status}`,
    );
  }
  // A re-consent during the await stored new tokens and their access token:
  // this one is for the old grant, so answer with the current ones (or null
  // once they are gone) instead of overwriting the new account's.
  if (gmailTokens !== tokens) return getGmailAccessToken();
  gmailAccessToken = {
    token: payload.access_token,
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
  };
  return gmailAccessToken.token;
}

async function gmailApi(token, pathName, { method = "GET", body } = {}) {
  const response = await fetchResilient(`${GMAIL_API_BASE}/gmail/v1/users/me${pathName}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await readResilientJson(response);
  if (!response.ok) {
    throw Object.assign(
      new Error(
        payload.error?.message ||
          `Gmail returned ${response.status} ${response.statusText}`.trim(),
      ),
      { status: response.status },
    );
  }
  return payload;
}

// `"Jane Doe" <jane@example.com>` -> `Jane Doe`; bare addresses stay as-is.
function gmailFromDisplay(from) {
  if (!from) return "";
  const match = String(from).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return match[1].trim() || match[2].trim();
  return String(from).trim();
}

// Gmail snippets are HTML-entity-encoded plain text. &amp; decodes LAST so
// double-encoded sequences don't double-decode.
function decodeGmailEntities(text) {
  return String(text || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function gmailInboxUrl() {
  const email = gmailTokens?.email || "";
  return email
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}`
    : "https://mail.google.com/mail/";
}

// #all/<message id> resolves to the containing thread in the Gmail web app.
function gmailMessageUrl(id) {
  return `${gmailInboxUrl()}#all/${id}`;
}

async function fetchGmailMessageMeta(token, id) {
  const googleEpoch = integrationEpochs.google;
  try {
    const msg = await gmailApi(
      token,
      `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
    );
    if (googleEpoch !== integrationEpochs.google) return; // a Disconnect landed mid-read
    const headers = new Map(
      (msg.payload?.headers || []).map((h) => [
        String(h?.name || "").toLowerCase(),
        h?.value || "",
      ]),
    );
    gmailMessageMetaCache.set(id, {
      id,
      threadId: msg.threadId || id,
      label: "Email",
      actor: gmailFromDisplay(headers.get("from")),
      title: headers.get("subject") || "(no subject)",
      summary: summarizeLinearText(decodeGmailEntities(msg.snippet)),
      url: gmailMessageUrl(id),
      createdAt: Number(msg.internalDate)
        ? new Date(Number(msg.internalDate)).toISOString()
        : null,
    });
  } catch (error) {
    // Raced a delete/archival between list and get: skip this id.
    if (error.status !== 404) throw error;
    gmailMessageMetaCache.set(id, null);
  }
}

async function readGmailNotifications() {
  // Turned off (2.9b): `setup` still says which step a widget offers.
  if (!integrationEnabled("gmail")) return { configured: false, disabled: true, setup: gmailSetupStage() || "authorize", notifications: [] };
  const stage = gmailSetupStage();
  if (stage) return { configured: false, setup: stage, notifications: [] };
  try {
    const token = await getGmailAccessToken();
    const list = await gmailApi(
      token,
      `/messages?q=${encodeURIComponent(GMAIL_NOTIF_QUERY)}&maxResults=${GMAIL_NOTIF_MAX_RESULTS}`,
    );
    const ids = (list.messages || []).map((m) => m?.id).filter(Boolean);
    const missing = ids.filter((id) => !gmailMessageMetaCache.has(id));
    // Gmail enforces a per-user concurrency cap ("Too many concurrent
    // requests"), so the metadata fetches run through a small worker pool
    // rather than all at once.
    const queue = [...missing];
    await Promise.all(
      Array.from({ length: Math.min(5, queue.length) }, async () => {
        while (queue.length) {
          const id = queue.shift();
          await fetchGmailMessageMeta(token, id);
        }
      }),
    );
    // Keep the meta cache from growing without bound across long uptimes.
    if (gmailMessageMetaCache.size > 500) {
      const keep = new Set(ids);
      for (const key of gmailMessageMetaCache.keys()) {
        if (gmailMessageMetaCache.size <= 500) break;
        if (!keep.has(key)) gmailMessageMetaCache.delete(key);
      }
    }
    return {
      configured: true,
      notifications: ids.map((id) => gmailMessageMetaCache.get(id)).filter(Boolean),
    };
  } catch (error) {
    // getGmailAccessToken may have demoted us to the "authorize" stage
    // (revoked grant) — report the stage the failure left us in.
    const setup = gmailSetupStage();
    return {
      configured: !setup,
      setup,
      notifications: [],
      error: error.message || "Unable to reach Gmail.",
    };
  }
}

app.get("/api/gmail/notifications", async (req, res) => {
  // ?fresh=1 (the tab-refocus refresh) bypasses the cache so mail read in
  // Gmail while this tab was hidden disappears the moment the user looks back.
  // Shared warm cache with the store's reconcile warmer (+ the mid-read
  // invalidation guard the Linear route already had). Turned off (2.9b): the
  // reader's {configured: false, disabled: true, setup}.
  const result = integrationEnabled("gmail")
    ? await gmailNotifRead.fetch({ fresh: req.query?.fresh === "1" })
    : await readGmailNotifications();
  const notifications = (result.notifications || [])
    .filter((n) => !gmailDismiss.has(n.id))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const dnd = notifDndConfig.sourceDndState("gmail");
  res.json({
    configured: !!result.configured,
    ...(result.disabled && { disabled: true }),
    setup: result.setup || null,
    email: gmailTokens?.email || null,
    error: result.error || null,
    dnd: dnd.enabled,
    dndEpoch: dnd.epoch,
    dndRevision: dnd.revision,
    dndSuppressedThrough: dnd.suppressedThrough,
    inboxUrl: gmailInboxUrl(),
    notifications,
  });
});

// /api/gmail/notifications/{dismiss,clear} — the shared widget-dismiss route pair.
registerWidgetDismissRoutes(
  "/api/gmail/notifications",
  gmailDismiss.dismiss,
  readGmailNotifications,
);

// The two Gmail-side actions. Mark read removes the UNREAD label; trash moves
// the message to Gmail's trash (recoverable for 30 days — never a permanent
// delete). Either way the message stops matching the unread query, so the
// cache is dropped rather than serving the stale card for up to a TTL. A
// refusal is the envelope (4.5b): 400 invalid_request | not_connected, 409
// integration-disabled (core's), 502 upstream_error (no access token); a
// message Gmail refused stays a soft 200 {ok: false, handled}, coded
// mark_read_failed or trash_failed.
const GMAIL_ACTION_FAILED = Object.freeze({
  read: ["mark_read_failed", "Gmail did not mark every message read."],
  trash: ["trash_failed", "Gmail did not trash every message."],
});
async function gmailNotifAction(req, res, action) {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [req.body?.id]).filter(
    (id) => typeof id === "string" && id,
  );
  if (!ids.length) {
    refuse(res, 400, "invalid_request", "Provide a message id.");
    return;
  }
  if (refuseDisabledIntegration(res, "gmail")) return;
  if (gmailSetupStage()) {
    refuse(res, 400, "not_connected", "Gmail is not connected.");
    return;
  }
  let token;
  try {
    token = await getGmailAccessToken();
  } catch (error) {
    refuse(res, 502, "upstream_error", error.message || "Unable to reach Google.");
    return;
  }
  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        if (action === "read") {
          await gmailApi(token, `/messages/${encodeURIComponent(id)}/modify`, {
            method: "POST",
            body: { removeLabelIds: ["UNREAD"] },
          });
        } else {
          await gmailApi(token, `/messages/${encodeURIComponent(id)}/trash`, {
            method: "POST",
          });
        }
        return true;
      } catch (error) {
        // A message that no longer exists is as handled as it gets.
        return error.status === 404;
      }
    }),
  );
  gmailNotifRead.invalidate();
  const handled = results.filter(Boolean).length;
  const [code, error] = GMAIL_ACTION_FAILED[action];
  res.json(results.every(Boolean) ? { ok: true, handled } : { ok: false, code, error, handled });
}

app.post("/api/gmail/notifications/read", (req, res) => gmailNotifAction(req, res, "read"));
app.post("/api/gmail/notifications/trash", (req, res) => gmailNotifAction(req, res, "trash"));

// --- Surface the browser's EXISTING Gmail tab (don't open the message) ------
// Clicking a Gmail card should just bring the user's Gmail tab to the front, NOT
// navigate it to the specific message. Finding/raising that tab from inside the
// page is impossible for Gmail: window.name is wiped on cross-origin navigation
// (kills named-window reuse) and Gmail's COOP severs any window.open() handle.
// So we steer from OUTSIDE the sandbox: find the real Gmail tab in the default
// Chrome-family browser via AppleScript and FOCUS it (falling back to opening
// `url` — an inbox URL — in a new tab when none exists). Survives reloads, COOP,
// and dragging the tab to another window. macOS + Chrome-family only; the client
// falls back to window.open() when this reports not-ok.
const GMAIL_OPEN_NATIVE = process.platform === "darwin" && readRow("google.gmail.openNative");

// The Chrome-family tab-steerer is `./browser-steer.js`'s, reached through the
// platform adapter (ctx.platform.steerBrowserTab: null off macOS; server.js
// imported it directly until 3.10). Each route keeps its own not-found fallback
// policy.

// A refusal is the envelope (4.5b): 400 invalid_url; the soft 200 {ok: false}
// answers (the client then window.open()s) carry open_disabled or open_failed.
app.post("/api/gmail/open", (req, res) => {
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!/^https:\/\/mail\.google\.com\//.test(url)) {
    refuse(res, 400, "invalid_url", "Provide a mail.google.com URL.");
    return;
  }
  if (!GMAIL_OPEN_NATIVE || !steerBrowserTab) {
    res.json({ ok: false, code: "open_disabled", error: "Native open disabled." });
    return;
  }
  // Surface the existing Gmail tab; do NOT navigate it. Fallback for a
  // non-Chrome default browser / no Automation permission: {ok:false} so the
  // client window.open()s. (/api/notifications/open falls back to
  // PLATFORM.openUrl instead — a new tab is fine for a deep link, wrong for
  // Gmail.)
  steerBrowserTab(
    {
      url,
      match: [{ kind: "prefix", value: "https://mail.google.com" }],
      navigate: false,
      dryRunEnv: "REPORT_VIEWER_GMAIL_OPEN_DRYRUN",
    },
    (result) => {
      if (result.dryRun) {
        res.json({ ok: true, dryRun: true, bundleId: result.bundleId, url });
        return;
      }
      res.json(result.ok ? { ok: true } : { ok: false, code: "open_failed", error: result.error || "Couldn't steer the browser tab." });
    },
  );
});

// /api/notifications/open moved up next to its /api/notifications/* siblings —
// still OUTSIDE the `if (notificationStore)` block so it works with
// REPORT_VIEWER_NOTIF=0.

// Stage 1 of the connect flow: store a pasted Desktop OAuth client (both keys in
// one write). The secret isn't a real secret for desktop clients (Google's own
// docs say so), but it is still kept as one: STATE_DIR/secrets.json, 0600. A
// refusal is the envelope (4.5b): 400 invalid_client_id |
// client_secret_required | invalid_client_secret, 409 setting-overridden; core's
// helpers answer 403 upstream-refused (an isolated instance aimed at the real
// Google, 2.11), 409 credential-overridden and the secrets store's codes.
app.post("/api/gmail/connect", (req, res) => {
  const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
  const clientSecret =
    typeof req.body?.clientSecret === "string" ? req.body.clientSecret.trim() : "";
  if (!CONNECT_GMAIL_CLIENT_ID_RE.test(clientId)) {
    refuse(res, 400, "invalid_client_id", "That doesn't look like a Google OAuth client ID (…apps.googleusercontent.com).");
    return;
  }
  if (!clientSecret) {
    refuse(res, 400, "client_secret_required", "Paste the client secret too.");
    return;
  }
  if (!CONNECT_GMAIL_CLIENT_SECRET_RE.test(clientSecret)) {
    refuse(res, 400, "invalid_client_secret", "That doesn't look like a client secret (one line of printable ASCII).");
    return;
  }
  const client = [["google.clientId", clientId], ["google.clientSecret", clientSecret]];
  if (refuseUpstream(res, "Google Connect", GOOGLE_UPSTREAMS())) return;
  if (refuseOverriddenConnect(res, client)) return;
  // Env lines keeping both Gmail and Calendar off (2.9b): the client would be
  // stored unused. One of them off is a Gmail-only or Calendar-only install.
  if (googleForcedOff()) {
    res.status(409).json({ ok: false, ...settingOverriddenBody("gmail") });
    return;
  }
  if (!storeConnectValues(res, client, "the Google OAuth client")) return;
  notificationStore?.setBacklogFloor?.("gmail", Date.now());
  notificationStore?.setBacklogFloor?.("gcal", Date.now());
  gmailNotifRead.invalidate();
  res.json({ ok: true });
});

// Stage 2: the consent flow, PKCE + state. `prompt=consent` forces Google to
// mint a refresh token even if the user authorized before. A page, as the
// callback is: the widget's Authorize link opens it in a tab, so a refusal is
// its sentence as text, never the JSON envelope (4.5b leaves both alone).
app.get("/api/gmail/auth/start", (req, res) => {
  const creds = gmailClientCreds();
  if (!creds) {
    res.status(400).send("Add the Google OAuth client first (widget → Connect).");
    return;
  }
  if (googleForcedOff()) {
    res.status(409).send(settingOverriddenBody("gmail").error);
    return;
  }
  if (!GOOGLE_UPSTREAMS().every((url) => upstreamAllowed(url))) {
    res.status(403).send(upstreamRefusal("Google sign-in"));
    return;
  }
  gmailOauthPending = {
    state: randomUUID(),
    verifier: randomBytes(48).toString("base64url"),
    startedAt: Date.now(),
  };
  const url = new URL(GMAIL_AUTH_URL);
  url.searchParams.set("client_id", creds.clientId);
  url.searchParams.set("redirect_uri", GMAIL_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_OAUTH_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", gmailOauthPending.state);
  url.searchParams.set(
    "code_challenge",
    createHash("sha256").update(gmailOauthPending.verifier).digest("base64url"),
  );
  url.searchParams.set("code_challenge_method", "S256");
  res.redirect(url.toString());
});

app.get("/api/gmail/oauth/callback", async (req, res) => {
  // Fixed messages only — nothing from the query string is reflected.
  const finish = (ok, message) => {
    res
      .status(ok ? 200 : 400)
      .type("html")
      .send(
        `<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;padding:40px;background:#1e1e2e;color:#cdd6f4">${message}${
          ok ? "<script>setTimeout(() => window.close(), 1500)</script>" : ""
        }`,
      );
  };
  // Only the callback carrying this sign-in's state ends it: this path is the
  // trust wall's one cross-site navigation, so a forged callback must not be
  // able to cancel a sign-in in progress.
  const pending = gmailOauthPending;
  if (pending && req.query?.state === pending.state) gmailOauthPending = null;
  if (
    !pending ||
    req.query?.state !== pending.state ||
    Date.now() - pending.startedAt > 10 * 60_000
  ) {
    finish(false, "This sign-in attempt expired — go back to the widget and authorize again.");
    return;
  }
  const code = typeof req.query?.code === "string" ? req.query.code : "";
  if (!code) {
    finish(false, "Google didn't grant access. Authorize again from the widget.");
    return;
  }
  const creds = gmailClientCreds();
  if (!creds) {
    finish(false, "The OAuth client is gone — reconnect from the widget.");
    return;
  }
  if (googleForcedOff()) {
    // Each line as the store names it (the spelling actually set, and its env
    // file), as /api/gmail/connect and /auth/start do; escaped for this page.
    const lines = ["gmail", "gcal"].map((id) => settingOverriddenBody(id).error).join(" ");
    const html = lines.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    finish(false, `Gmail and Google Calendar are turned off by env lines. ${html} Then authorize again.`);
    return;
  }
  let payload;
  try {
    const response = await fetch(`${GMAIL_TOKEN_BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        code,
        code_verifier: pending.verifier,
        grant_type: "authorization_code",
        redirect_uri: GMAIL_REDIRECT_URI,
      }),
      signal: AbortSignal.timeout(8000),
    });
    payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.refresh_token) {
      gmailLog.warn(
        "Gmail code exchange failed:",
        payload?.error_description || payload?.error || "no refresh token",
      );
      finish(
        false,
        "Google didn't return a refresh token. Remove the app's access at myaccount.google.com/permissions, then authorize again.",
      );
      return;
    }
  } catch (error) {
    gmailLog.warn("Gmail code exchange failed:", error.message);
    finish(false, "Couldn't reach Google's token endpoint. Try again.");
    return;
  }
  let email = "";
  try {
    const profile = await fetch(`${GMAIL_API_BASE}/gmail/v1/users/me/profile`, {
      headers: { Authorization: `Bearer ${payload.access_token}` },
      signal: AbortSignal.timeout(8000),
    });
    const data = await profile.json().catch(() => ({}));
    if (typeof data.emailAddress === "string") {
      email = data.emailAddress.replace(/[^\w.@+-]/g, "");
    }
  } catch {
    /* cosmetic — the widget works without knowing the address */
  }
  // A Google consent turns Gmail on, and Calendar when the token carries its
  // scope (2.9b; the Calendar widget's Authorize runs this same flow, so it
  // turns Gmail on too). A refusal (a newer settings.json) stores nothing, and
  // a failed token write puts the settings back.
  const grantedScope = typeof payload.scope === "string" && payload.scope ? payload.scope : GOOGLE_OAUTH_SCOPES;
  let googleEnabled;
  try {
    googleEnabled = enableIntegrations(["gmail", ...(grantedScope.split(/\s+/).includes(GCAL_SCOPE) ? ["gcal"] : [])], "connect");
  } catch (error) {
    settingsLog.warn(`[settings] the Google sign-in could not turn Gmail on: ${error?.message || error}`);
    finish(false, "Couldn't turn Google on in Settings (see the server log). Authorize again from the widget.");
    return;
  }
  // The refresh token is stored with its email and scope (no env name, so no
  // 409); the access token stays in memory only. A failed write keeps the
  // token stored before, if any.
  try {
    SECRETS.set("google.refreshToken", payload.refresh_token, {
      source: "connect",
      fields: {
        email,
        scope: grantedScope,
      },
    });
  } catch (error) {
    secretsLog.warn(`[secrets] the Google sign-in was not saved: ${error?.message || error}`);
    undoConnectEnable(googleEnabled, "the Google sign-in");
    finish(false, "Couldn't save the Google sign-in. Authorize again from the widget.");
    return;
  }
  gmailTokens = loadGmailTokens();
  notificationStore?.setBacklogFloor?.("gmail", Date.now());
  notificationStore?.setBacklogFloor?.("gcal", Date.now());
  gmailAccessToken = {
    token: payload.access_token,
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
  };
  gmailNotifRead.invalidate();
  gcalEventsCache.clear();
  gcalCalendarsCache = { at: 0, items: null };
  notificationStore?.bump("gmail");
  notificationStore?.bump("gcal");
  finish(true, `Google connected${email ? ` as <b>${email}</b>` : ""}. You can close this tab.`);
});

// --- Google Calendar widget ------------------------------------------------------
// Today's schedule in the top bar: the widget face shows the next two
// not-yet-ended timed events (any RSVP state except declined); clicking opens
// an in-app day view navigable a day at a time. Read-only — no actions mutate
// the calendar. Reuses the Gmail OAuth client/refresh token (GOOGLE_OAUTH_SCOPES
// bundles calendar.readonly into the same consent). The endpoint serves whole
// local days; the client derives "next two" itself so the face and the day
// view share one cache.
const GCAL_API_BASE = readRow("google.gcal.apiBase");
const GCAL_EVENTS_CACHE_TTL_MS = readRow("google.gcal.eventsCacheTtlMs");
const GCAL_EVENTS_FRESH_FLOOR_MS = 5_000;
const GCAL_EVENTS_RETRY_TTL_MS = 20_000;
const GCAL_CALENDARS_TTL_MS = 10 * 60_000;
const gcalEventsCache = new Map(); // "YYYY-MM-DD" -> { at, ttl, data }
let gcalCalendarsCache = { at: 0, items: null };

function gcalDndOccurrenceTiming(ev) {
  const eventId = typeof ev?.id === "string" ? ev.id : "";
  if (!eventId || ev.allDay || ev.myStatus === "declined") return null;
  const start = Date.parse(ev.start);
  const end = Date.parse(ev.end);
  const leads = Array.isArray(ev.reminders) ? ev.reminders : [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || !leads.length) return null;
  const earliestLeadMinutes = Math.max(...leads);
  if (!Number.isFinite(earliestLeadMinutes)) return null;
  const fireAt = start - earliestLeadMinutes * 60_000;
  return {
    eventId,
    key: JSON.stringify([eventId, ev.start, fireAt]),
    start,
    end,
    fireAt,
  };
}

// A corrupt evidence file is quarantined with a card (state-files.js) and the
// next observed occurrence rebuilds a bounded file; a newer version's file is
// read, never written this session. An invalid entry is dropped on its own.
let gcalDndOccurrenceReadOnly = false;

function loadGcalDndOccurrenceEvidence() {
  if (gcalDndOccurrenceEvidence) return gcalDndOccurrenceEvidence;
  const evidence = new Map();
  const loaded = loadStateFile(GCAL_DND_OCCURRENCE_PATH, {
    name: "gcal-dnd",
    version: stateFileRow("gcal-dnd").version,
    validate: (json) => {
      if (!isPlainObject(json)) return "is not an object";
      if (json.entries !== undefined && !Array.isArray(json.entries)) return "entries is not a list";
      return true;
    },
    defaults: () => null,
    backupDir: STATE_BACKUP_DIR,
    onProblem: stateProblems.onProblem,
    log: stateLog,
  });
  gcalDndOccurrenceReadOnly = loaded.status === "newer";
  const parsed = loaded.data;
  for (const entry of Array.isArray(parsed?.entries) ? parsed.entries : []) {
    const key = typeof entry?.key === "string" ? entry.key : "";
    let eventId = "";
    if (key) {
      try {
        const occurrence = JSON.parse(key);
        if (Array.isArray(occurrence) && typeof occurrence[0] === "string") {
          eventId = occurrence[0];
        }
      } catch {
        // The entry is discarded by the validation below.
      }
    }
    const firstSeenAt = toFiniteNumber(entry?.firstSeenAt, NaN);
    const endAt = toFiniteNumber(entry?.endAt, NaN);
    if (
      !key ||
      key.length > 4096 ||
      !eventId ||
      !Number.isFinite(firstSeenAt) ||
      firstSeenAt < 0 ||
      !Number.isFinite(endAt)
    ) {
      continue;
    }
    evidence.set(key, { eventId, firstSeenAt, endAt });
  }
  gcalDndOccurrenceEvidence = evidence;
  return evidence;
}

function writeGcalDndOccurrenceEvidence(evidence) {
  if (gcalDndOccurrenceReadOnly) return;
  const entries = [...evidence].map(([key, entry]) => ({ key, ...entry }));
  writeAtomicJson(GCAL_DND_OCCURRENCE_PATH, { version: stateFileRow("gcal-dnd").version, entries });
}

function observeGcalDndOccurrences(events, observedAt = Date.now()) {
  const evidence = loadGcalDndOccurrenceEvidence();
  let changed = false;
  for (const [key, entry] of evidence) {
    if (entry.endAt > observedAt) continue;
    evidence.delete(key);
    changed = true;
  }
  for (const ev of events || []) {
    const timing = gcalDndOccurrenceTiming(ev);
    if (!timing || timing.end <= observedAt) continue;
    const existing = evidence.get(timing.key);
    if (!existing) {
      evidence.set(timing.key, {
        eventId: timing.eventId,
        firstSeenAt: observedAt,
        endAt: timing.end,
      });
      changed = true;
    } else if (existing.eventId !== timing.eventId || existing.endAt !== timing.end) {
      evidence.set(timing.key, {
        ...existing,
        eventId: timing.eventId,
        endAt: timing.end,
      });
      changed = true;
    }
  }
  if (evidence.size > GCAL_DND_OCCURRENCE_MAX) {
    const keep = new Set(
      [...evidence]
        .sort((left, right) => left[1].endAt - right[1].endAt)
        .slice(-GCAL_DND_OCCURRENCE_MAX)
        .map(([key]) => key),
    );
    for (const key of evidence.keys()) {
      if (!keep.has(key)) evidence.delete(key);
    }
    changed = true;
  }
  if (changed) {
    try {
      writeGcalDndOccurrenceEvidence(evidence);
    } catch (error) {
      calendarLog.warn("Calendar DND occurrence evidence write failed:", error?.message || error);
    }
  }
  return evidence;
}

// The calendars a day draws from: every calendar on the user's list,
// including ones currently unchecked in Google Calendar's sidebar (the user
// wants the full picture here, not Google's current checkbox state). Primary
// sorts first so the dedupe below prefers its copy of an invite.
async function listGcalCalendars(token) {
  if (gcalCalendarsCache.items && Date.now() - gcalCalendarsCache.at < GCAL_CALENDARS_TTL_MS) {
    return gcalCalendarsCache.items;
  }
  const googleEpoch = integrationEpochs.google;
  const response = await fetchResilient(`${GCAL_API_BASE}/calendar/v3/users/me/calendarList?maxResults=250`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const payload = await readResilientJson(response);
  if (!response.ok) {
    throw new Error(
      payload.error?.message || `Calendar returned ${response.status} ${response.statusText}`.trim(),
    );
  }
  const items = (payload.items || [])
    .filter((c) => c?.id)
    .map((c) => ({
      id: c.id,
      primary: !!c.primary,
      name: c.summaryOverride || c.summary || c.id,
      // Validated because it lands in an inline style attribute client-side.
      color:
        typeof c.backgroundColor === "string" && /^#[0-9a-f]{3,8}$/i.test(c.backgroundColor)
          ? c.backgroundColor
          : "",
      // The calendar's default reminders, used to resolve an event's
      // reminders.useDefault into concrete lead times for the widget's alerts.
      defaultReminders: Array.isArray(c.defaultReminders) ? c.defaultReminders : [],
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  const result = items.length
    ? items
    : [{ id: "primary", primary: true, name: "Calendar", color: "", defaultReminders: [] }];
  if (googleEpoch === integrationEpochs.google) gcalCalendarsCache = { at: Date.now(), items: result };
  return result;
}

function gcalSetupStage() {
  if (!gmailClientCreds()) return "client";
  const scopes = (gmailTokens?.scope || "").split(/\s+/);
  if (!gmailTokens || !scopes.includes(GCAL_SCOPE)) return "authorize";
  return null;
}

// The server and the user share a machine, so "today" is the server's local day.
function localDateString(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

// An event's popup-reminder lead times (minutes before start), resolved from
// the event's own overrides or — when it defers — the calendar's defaults.
// Only `popup` reminders count: those are the ones Google would pop on screen,
// which is what the widget mirrors (email reminders alert elsewhere). Sorted
// earliest-first (largest minutes) and capped; [] means Google wouldn't alert.
function resolveGcalReminderMinutes(item, calDefaults = []) {
  const r = item.reminders;
  if (!r) return [];
  const list = r.useDefault ? calDefaults : r.overrides;
  if (!Array.isArray(list)) return [];
  const minutes = list
    .filter((o) => o && o.method === "popup")
    .map((o) => Number(o.minutes))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return [...new Set(minutes)].sort((a, b) => b - a).slice(0, 5);
}

// One Calendar API item -> the widget's shape. All-day items carry plain
// dates; timed items carry RFC3339 datetimes the client renders in local time.
// description/attendees feed the in-app detail card; both are capped because
// Google allows them to be enormous (mailing-list invites, pasted documents).
function mapGcalEvent(item, calDefaults = []) {
  const allAttendees = (item.attendees || []).filter((a) => a?.email || a?.displayName);
  const self = allAttendees.find((a) => a.self);
  return {
    reminders: resolveGcalReminderMinutes(item, calDefaults),
    id: item.id,
    created: typeof item.created === "string" ? item.created : null,
    title: item.summary || "(no title)",
    start: item.start?.dateTime || item.start?.date || null,
    end: item.end?.dateTime || item.end?.date || null,
    allDay: !!item.start?.date,
    location: item.location || "",
    meetUrl: item.hangoutLink || "",
    url: item.htmlLink || null,
    description: typeof item.description === "string" ? item.description.slice(0, 8000) : "",
    organizer: item.organizer?.displayName || item.organizer?.email || "",
    attendees: allAttendees.slice(0, 30).map((a) => ({
      name: a.displayName || a.email,
      status: a.responseStatus || "needsAction",
      organizer: !!a.organizer,
      self: !!a.self,
    })),
    attendeesTotal: allAttendees.length,
    // Solo/own events carry no attendee list — they're yours, i.e. accepted.
    myStatus: self?.responseStatus || "accepted",
  };
}

async function readGcalEvents(dateStr) {
  if (!integrationEnabled("gcal")) return { configured: false, disabled: true, setup: gcalSetupStage() || "authorize", events: [] };
  const setup = gcalSetupStage();
  if (setup) return { configured: false, setup, events: [] };
  try {
    const token = await getGmailAccessToken();
    const calendars = await listGcalCalendars(token);
    const dayStart = new Date(`${dateStr}T00:00:00`);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const params = new URLSearchParams({
      timeMin: dayStart.toISOString(),
      timeMax: dayEnd.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "50",
    });
    // One fetch per visible calendar through a small pool (the same per-user
    // concurrency cap as Gmail applies). Results keep calendar order so the
    // dedupe below is deterministic.
    const perCalendar = new Array(calendars.length);
    const queue = calendars.map((cal, index) => ({ cal, index }));
    const failures = [];
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const { cal, index } = queue.shift();
          try {
            const response = await fetchResilient(
              `${GCAL_API_BASE}/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events?${params}`,
              { headers: { Authorization: `Bearer ${token}` } },
            );
            const payload = await readResilientJson(response);
            if (!response.ok) {
              throw new Error(
                payload.error?.message ||
                  `Calendar returned ${response.status} ${response.statusText}`.trim(),
              );
            }
            perCalendar[index] = payload.items || [];
          } catch (error) {
            // One flaky shared calendar shouldn't blank the whole day — keep
            // partial results unless every calendar failed.
            failures.push(error);
            calendarLog.warn(`Calendar "${cal.name}" failed:`, error.message);
          }
        }
      }),
    );
    if (failures.length === calendars.length) throw failures[0];
    // Merge: an invite can sit on several calendars with the same event id —
    // the first copy in calendar order (primary first) wins.
    const byId = new Map();
    calendars.forEach((cal, index) => {
      for (const item of perCalendar[index] || []) {
        // workingLocation pseudo-events ("Home"/"Office") are schedule noise.
        if (!item?.id || item.status === "cancelled" || item.eventType === "workingLocation") {
          continue;
        }
        if (byId.has(item.id)) continue;
        byId.set(item.id, {
          ...mapGcalEvent(item, cal.defaultReminders),
          calendar: cal.name,
          color: cal.color,
        });
      }
    });
    const events = [...byId.values()].sort(
      (a, b) => Number(b.allDay) - Number(a.allDay) || new Date(a.start) - new Date(b.start),
    );
    return { configured: true, events };
  } catch (error) {
    // getGmailAccessToken may have demoted the connection (revoked grant).
    const setupNow = gcalSetupStage();
    return {
      configured: !setupNow,
      setup: setupNow,
      events: [],
      error: error.message || "Unable to reach Google Calendar.",
    };
  }
}

function gcalReminderOverlapsDnd(ev, intervals, occurrenceEvidence, now = Date.now()) {
  const timing = gcalDndOccurrenceTiming(ev);
  if (!timing || now < timing.fireAt || now >= timing.end) return false;
  // A newly-created event after a historical DND interval was never
  // suppressible during that interval even when its nominal reminder window
  // reaches backward into it (for example, a newly-arrived 30-minute invite).
  // Persisted first-seen timestamps for [id,start,fireAt] distinguish covered
  // invitations from proven reschedules/reminder-only changes. Google's generic
  // `updated` cannot: reminder changes do not advance it, while unrelated edits do.
  const createdAt = Date.parse(ev.created);
  const firstSeenAt = occurrenceEvidence?.get(timing.key)?.firstSeenAt;
  const cutoff = now - NOTIF_DND_INTERVAL_RETENTION_MS;
  return (intervals || []).some((interval) => {
    const intervalEnd = interval.endedAt == null ? now : interval.endedAt;
    const overlaps = intervalEnd >= cutoff &&
      interval.startedAt < timing.end &&
      intervalEnd >= timing.fireAt;
    if (!overlaps) return false;

    // Creation inside the interval is definitive evidence that this invite was
    // covered even if the server's next Calendar fetch happened after DND.
    if (
      Number.isFinite(createdAt) &&
      createdAt >= interval.startedAt &&
      createdAt <= intervalEnd
    ) {
      return true;
    }
    // Conversely, an invite created after the interval is definitely fresh.
    if (Number.isFinite(createdAt) && createdAt > intervalEnd) return false;
    if (!Number.isFinite(firstSeenAt) || firstSeenAt <= intervalEnd) return true;

    // For an older event, first-seen-after-DND is only proof of a fresh
    // reschedule/reminder change when a different fingerprint for the same
    // event was already observed by the interval's end. With no such baseline,
    // conservatively treat an unchanged occurrence missed between polls as
    // covered rather than replaying it after DND.
    for (const [key, evidence] of occurrenceEvidence || []) {
      if (
        key !== timing.key &&
        evidence.eventId === timing.eventId &&
        evidence.firstSeenAt <= intervalEnd
      ) {
        return false;
      }
    }
    return true;
  });
}

app.get("/api/gcal/events", async (req, res) => {
  const dateStr =
    typeof req.query?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : localDateString(new Date());
  if (!integrationEnabled("gcal")) {
    // Turned off (2.9b): no read, no cache, no gcal-dnd evidence; `setup`
    // still says which step the widget offers.
    const dnd = notifDndConfig.sourceDndState("gcal");
    res.json({
      configured: false,
      disabled: true,
      setup: gcalSetupStage() || "authorize",
      error: null,
      dnd: dnd.enabled,
      dndEpoch: dnd.epoch,
      dndRevision: dnd.revision,
      dndSuppressedThrough: dnd.suppressedThrough,
      date: dateStr,
      today: localDateString(new Date()),
      calendarUrl: `https://calendar.google.com/calendar/u/0/r/day/${dateStr.replaceAll("-", "/")}`,
      events: [],
    });
    return;
  }
  const now = Date.now();
  const cached = gcalEventsCache.get(dateStr);
  const maxAge = req.query?.fresh === "1" ? GCAL_EVENTS_FRESH_FLOOR_MS : (cached?.ttl ?? 0);
  let result;
  let observedAt;
  if (cached && now - cached.at < maxAge) {
    result = cached.data;
    observedAt = cached.at;
  } else {
    const googleEpoch = integrationEpochs.google;
    result = await readGcalEvents(dateStr);
    // Read with a token a Disconnect removed meanwhile: answer as it now stands.
    if (googleEpoch !== integrationEpochs.google) result = { configured: false, setup: gcalSetupStage(), events: [] };
    const ttl =
      result.configured && !result.error ? GCAL_EVENTS_CACHE_TTL_MS : GCAL_EVENTS_RETRY_TTL_MS;
    observedAt = Date.now();
    gcalEventsCache.set(dateStr, { at: observedAt, ttl, data: result });
    // The view only walks day by day — keep the per-day cache bounded.
    if (gcalEventsCache.size > 31) {
      for (const key of gcalEventsCache.keys()) {
        if (gcalEventsCache.size <= 31) break;
        gcalEventsCache.delete(key);
      }
    }
  }
  const occurrenceEvidence = observeGcalDndOccurrences(result.events, observedAt);
  const dnd = notifDndConfig.sourceDndState("gcal");
  const events = (result.events || []).map((event) => ({
    ...event,
    dndSuppressed: gcalReminderOverlapsDnd(
      event,
      dnd.suppressedIntervals,
      occurrenceEvidence,
    ),
  }));
  res.json({
    configured: !!result.configured,
    setup: result.setup || null,
    error: result.error || null,
    dnd: dnd.enabled,
    dndEpoch: dnd.epoch,
    dndRevision: dnd.revision,
    dndSuppressedThrough: dnd.suppressedThrough,
    date: dateStr,
    today: localDateString(new Date()),
    calendarUrl: `https://calendar.google.com/calendar/u/0/r/day/${dateStr.replaceAll("-", "/")}`,
    events,
  });
});

// The notification connectors (server.js registerNotificationConnectors'
// Gmail/Calendar half until 3.10). Gmail is a warmer: the store's 15s reconcile
// fetches with no tab open, filtered through the widget's dismiss ledger so a
// card the user x'd is never (re-)born past its ledger. Calendar reads the day
// cache a polling tab warms. checkedAt = the cache's real fetch stamp for the
// degrade watchdog. Each reads nothing while its integration is turned off
// (2.9b): the answer {configured: false} latches health "not configured", so no
// degraded or health card, and its cards stay as they are.
{
  const withCheckedAt = (cache, fallback) =>
    cache.data ? { ...cache.data, checkedAt: cache.at } : fallback;
  const disabledRead = (id, empty = { notifications: [] }) =>
    (integrationEnabled(id) ? null : { configured: false, disabled: true, ...empty });
  registerGoogleConnectors(ctx.notifications, {
    readGmail: async () => {
      const off = disabledRead("gmail");
      if (off) return off;
      const data = (await gmailNotifRead.fetch()) || { configured: false, notifications: [] };
      const result = { ...data, checkedAt: gmailNotifRead.get().at };
      if (Array.isArray(result.notifications)) {
        result.notifications = result.notifications.filter((n) => !gmailDismiss.has(n.id));
      }
      return result;
    },
    readGcal: () =>
      disabledRead("gcal", { events: [] }) ||
      withCheckedAt(gcalEventsCache.get(localDateString(new Date())) || { data: null }, {
        configured: false,
        events: [],
      }),
  });
}

// The gmail WAKE activity reader (server.js registered it as core's until 3.10;
// plugin-core.js tasks.registerActivitySource): a passive reader of the SAME
// warm cache the connector uses (zero added API load). Turned off (2.9b), it
// reads as not configured: no cursor, no health.
if (taskStore) {
  const readCache = (cache, fallback) => (cache?.data ? { ...cache.data, checkedAt: cache.at } : fallback);
  const readCacheIf = (id, cache) => (integrationEnabled(id)
    ? readCache(cache, { configured: false, notifications: [] })
    : { configured: false, disabled: true, notifications: [] });
  ctx.tasks.registerActivitySource("gmail", {
    read: () => readCacheIf("gmail", gmailNotifRead.get()),
    extract: gmailActivityTs,
  });
}

// What server.js reaches back for (the google.core service): a settings toggle
// (INTEGRATION_RUNTIME, 2.9b), Disconnect's purge (2.7) and the NOTIF_TEST seed.
// Gmail and Calendar have no workers of their own: their connectors read through
// warm caches, so a toggle drops those caches and re-runs the connector at once
// (off: it latches "not configured", which clears a degraded card; on: it reads
// again, with the backlog floor at now so what piled up while off does not
// alert, as after a Connect).
const runtime = Object.freeze({
  gmail: Object.freeze({
    start: () => {
      notificationStore?.setBacklogFloor?.("gmail", Date.now());
      gmailNotifRead.invalidate();
      notificationStore?.bump("gmail");
    },
    stop: () => {
      gmailNotifRead.invalidate();
      notificationStore?.bump("gmail");
    },
  }),
  gcal: Object.freeze({
    start: () => {
      notificationStore?.setBacklogFloor?.("gcal", Date.now());
      gcalEventsCache.clear();
      gcalCalendarsCache = { at: 0, items: null };
      notificationStore?.bump("gcal");
    },
    stop: () => {
      gcalEventsCache.clear();
      notificationStore?.bump("gcal");
    },
  }),
});
// Disconnect's steps 3 and 4: fence the reads in flight, forget the tokens and
// every cache, remove the dismiss ledger (reset() forgets every hide and
// deletes gmail-notifications.json; fileStep records a failure) and remove the
// Calendar DND occurrence ledger. Core then removes gmail-oauth.json
// (the pre-2.6b import's rollback copy) and records the two purged lines.
function purge({ fileStep, rel, removeFile }) {
  integrationEpochs.google += 1;
  gmailTokens = null;
  gmailAccessToken = { token: null, expiresAt: 0 };
  gmailOauthPending = null;
  gmailNotifRead.invalidate();
  gmailMessageMetaCache.clear();
  fileStep(rel(GMAIL_NOTIF_STATE_PATH), () => gmailDismiss.reset());
  gcalEventsCache.clear();
  gcalCalendarsCache = { at: 0, items: null };
  gcalDndOccurrenceEvidence = null;
  gcalDndOccurrenceReadOnly = false;
  removeFile(GCAL_DND_OCCURRENCE_PATH);
}
// The NOTIF_TEST source-cache seam (/api/notifications/_test/source-cache).
function seedNotificationCache(source, data) {
  if (source === "gmail") gmailNotifRead.seed(data, { ttl: 10 * 60_000 });
  else if (source === "gcal") {
    const observedAt = Date.now();
    gcalEventsCache.set(localDateString(new Date()), { at: observedAt, ttl: 60000, data });
    observeGcalDndOccurrences(data?.events, observedAt);
  }
}
ctx.services.provide("google.core", Object.freeze({ runtime, purge, seedNotificationCache }));
}
