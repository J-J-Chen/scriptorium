#!/usr/bin/env node
// probe-notif-disconnect.mjs: POST /api/integrations/:id/disconnect (phase 2
// increment 2.7) for slack, linear, google and anthropic.
//
// An isolated server (bootNotifServer) talks only to one loopback fake: Linear
// GraphQL, Google's token and Gmail endpoints, Slack's Web API and Socket Mode
// open (plus a WebSocket that says hello) and the Anthropic cost report, each
// through its seam. The fake records every request, unknown paths included.
// Its env file is a fixture. Before each Disconnect the whole fixture is
// seeded again while the server is down, so each one runs with every other
// integration connected: every credential (probe-lib's secrets seed), a
// parsable backup and a parsable quarantined copy of secrets.json holding
// them, an unparsable backup and a backup that is a symlink to a file outside
// the state dir, and the integrations' own files. Live, it gets cards for
// every source (the source-cache seam), the dismiss ledgers and a Slack
// channel level. For each id, in turn:
//   - the response is {ok, revokedUpstream: false, removed, purged, kept,
//     unscrubbed}, `kept` empty; every key is gone from secrets.json, the
//     backup and the quarantined copy (rewritten at 0600); the unparsable
//     backup and the symlink are listed as unscrubbed with a card, and the
//     symlink's target is byte-identical;
//   - its files are removed or reset, its widget reads "not configured", its
//     Slack socket closes, and purgeSource left no card of its sources with
//     exactly one snapshot (none for anthropic, which has no source);
//   - every other integration's keys, copies, files and cards are untouched
//     (and Slack's socket stays open);
//   - step 6 (2.9b): its integrations.<id>.enabled keys are off (google: Gmail
//     and Calendar; anthropic has none), named in `settings.disabled`, live
//     in /api/config and in settings.json;
//   - no request reached the fake while it was in flight.
// Then each Connect works again after a Disconnect, turns its integration on
// again (2.9b) and its first reconcile alerts only on what is newer than the
// Connect (the backlog floor). Then the
// refusals: 409 credential-overridden for a key the launched env holds and for
// Google's forgetClient when the client id is env-held, each changing nothing
// (secrets.json byte-identical, the cards and ledger kept, no `purged`); no
// 409 for google without forgetClient when only the client id is env-held (its
// file-layer twin is checked purely, on a primary-mode store); 415
// json-required for a text/plain POST; 404 integration_not_found for an
// unknown id (both the HTTP kit's envelope). Then what stays on disk is `kept`,
// never `purged`: a newer version's notifications.json and usage.json (read
// only), a ledger and the Wake registry that cannot be removed, each with a
// card; a newer version's slack-notifications.json (rewritten emptied at v6),
// slack-user-names.json and slack-search-history.json (removed) hold only
// Slack's data, so they are `purged` all the same (2.2b). With
// SCRIPTORIUM_LINEAR=1 launched, a Linear Disconnect still purges
// but leaves the setting as the env line says: `settings.kept` names it, and
// `kept` and the disconnect-kept card say the line keeps it on. Every boot
// seeds probe-lib's settings (all four on), since a Disconnect persists its
// off. No request anywhere was an upstream revoke.
//
// Never touches the live :3777 server or a real upstream. The fake values are
// not credential-shaped (the Slack app token keeps the xapp- prefix its
// Connect requires).
// Run: node scripts/probe-notif-disconnect.mjs (probe-notif-all.sh disconnect)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";

import { SCHEMA } from "../config/schema.js";
import { createSecretStore, disconnectPlan } from "../config/secrets.js";
import { bootNotifServer, check, connectNotif, emit, finish, getHistory, listNotifs, sleep, sourceCache } from "./notif-probe-lib.mjs";
import { PROBE_DEFAULT_SETTINGS, tmpDir } from "./probe-lib.mjs";

const MARKER = "fixturedisconnect";
const LINEAR_KEY = `fake-linear-${MARKER}-0000`;
const LINEAR_KEY_TWO = `fake-linear-${MARKER}-0001`;
const LINEAR_KEY_ENV = `fake-linear-${MARKER}-0002`;
const GOOGLE_ID = `1001-${MARKER}.apps.googleusercontent.com`;
const GOOGLE_ID_ENV = `1002-${MARKER}.apps.googleusercontent.com`;
const GOOGLE_SECRET = `fake-client-secret-${MARKER}`;
const REFRESH = `fake-refresh-${MARKER}`;
const ACCESS = `fake-access-${MARKER}`;
const OAUTH_CODE = "fixture-consent-code";
const SLACK_USER = `fake-slack-user-${MARKER}`;
const SLACK_APP = `xapp-1-A0FAKE0001-1-fake${MARKER}`;
const ANTHROPIC_KEY = `fake-admin-key-${MARKER}`;
const ANTHROPIC_WORKSPACE = `fake-workspace-${MARKER}`;
const GOOGLE_SCOPES = "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.readonly";
const FAKE_VALUES = [LINEAR_KEY, LINEAR_KEY_TWO, LINEAR_KEY_ENV, GOOGLE_SECRET, REFRESH, ACCESS, SLACK_USER, SLACK_APP, ANTHROPIC_KEY];
// An upstream revoke in any spelling: Slack's auth.revoke, Google's /revoke,
// a Linear revoke or logout mutation.
const REVOKE = /revoke|logout|apiKeyDelete|deauthori[sz]e/i;

const KEYS = {
  linear: ["linear.apiKey"],
  anthropic: ["anthropic.adminKey", "anthropic.costWorkspaceId"],
  google: ["google.refreshToken", "google.clientId", "google.clientSecret"],
  slack: ["slack.userToken", "slack.appToken"],
};
const ALL_KEYS = Object.values(KEYS).flat();
const SEED = {
  "linear.apiKey": LINEAR_KEY,
  "anthropic.adminKey": ANTHROPIC_KEY,
  "anthropic.costWorkspaceId": ANTHROPIC_WORKSPACE,
  "google.clientId": GOOGLE_ID,
  "google.clientSecret": GOOGLE_SECRET,
  "google.refreshToken": { value: REFRESH, email: "pat.fixture@example.test", scope: GOOGLE_SCOPES },
  "slack.userToken": SLACK_USER,
  "slack.appToken": SLACK_APP,
};
// Each integration's files (relative to the state dir) and whether a
// Disconnect removes ("gone") or resets ("reset": no fixture marker left) it.
const FILES = {
  linear: { "linear-notifications.json": "gone" },
  anthropic: { "usage.json": "reset" },
  google: {
    "gmail-notifications.json": "gone",
    "gmail-oauth.json": "gone",
    "gmail-oauth.json.corrupt-1700000000000": "gone",
    "notifications-gcal-dnd-occurrences.json": "gone",
  },
  slack: {
    "slack-notifications.json": "reset",
    "slack-user-names.json": "gone",
    "slack-search-history.json": "gone",
    "slack-wake-watches.json": "gone",
  },
};
// The fixture marker each "reset" file holds before its Disconnect.
const RESET_MARKERS = { "usage.json": "4242.42", "slack-notifications.json": "C0FIXTURE1" };
const SOURCES = { linear: ["linear"], anthropic: [], google: ["gmail", "gcal"], slack: ["slack"] };
// Step 6's settings (2.9b): integrations.<id>.enabled per Disconnect id.
const SETTING_IDS = { linear: ["linear"], anthropic: [], google: ["gmail", "gcal"], slack: ["slack"] };
const BACKUP = "backups/secrets.json.v1.2026-01-01T00-00-00-000Z";
const BAD_BACKUP = "backups/secrets.json.v1.2026-01-02T00-00-00-000Z";
const LINK_BACKUP = "backups/secrets.json.v1.link";
const CORRUPT = "secrets.json.corrupt-1700000000000";

const scrub = (text) => String(text).replace(new RegExp(`\\S*${MARKER}\\S*`, "g"), "<fake value>");
const detail = (value) => scrub(JSON.stringify(value));
const iso = (ms) => new Date(ms).toISOString();
const slackSec = (ms) => (ms / 1000).toFixed(6);
const readBody = (req) =>
  new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => resolve(text));
    req.on("error", () => resolve(text));
  });

// --- fixtures outside the state dir -----------------------------------------------
const fixtureRoot = tmpDir("disconnect", { reap: true });
const fixtureEnv = path.join(fixtureRoot, "fixture.env");
fs.writeFileSync(fixtureEnv, "# probe-notif-disconnect: the server's only env file\n");
const outsideCopy = path.join(fixtureRoot, "outside-secrets.json");

// --- pure: the Disconnect plan on a primary-mode store with a file layer ----------
{
  const dir = fs.mkdtempSync(path.join(fixtureRoot, "plan-"));
  const envFile = path.join(dir, "fixture.env");
  fs.writeFileSync(envFile, `GMAIL_OAUTH_CLIENT_ID=${GOOGLE_ID_ENV}\n`);
  const store = createSecretStore({
    file: path.join(dir, "secrets.json"),
    schema: SCHEMA,
    mode: "primary",
    stateDir: dir,
    envFiles: [envFile],
    fileEnv: { GMAIL_OAUTH_CLIENT_ID: GOOGLE_ID_ENV },
    refuseImportUnder: [],
    log: { log() {}, info() {}, warn() {}, error() {} },
  });
  const plain = disconnectPlan(store, "google");
  const forget = disconnectPlan(store, "google", { forgetClient: true });
  check("plan: a google Disconnect unsets only the refresh token (its email and scope are its fields)",
    JSON.stringify(plain.keys) === JSON.stringify(["google.refreshToken"]), detail(plain.keys));
  check("plan: a file-sourced client id does not block a google Disconnect without forgetClient",
    store.source("google.clientId") === "file" && plain.overridden.length === 0, detail(plain.overridden));
  check("plan: with forgetClient it blocks, naming the env line and its file",
    forget.keys.includes("google.clientId") && forget.keys.includes("google.clientSecret") && forget.overridden.length === 1 &&
      forget.overridden[0].source === "file" && forget.overridden[0].name === "GMAIL_OAUTH_CLIENT_ID" && forget.overridden[0].file === envFile,
    detail(forget.overridden));
  check("plan: slack covers the relay pair too; an unknown id has no plan",
    disconnectPlan(store, "slack").keys.includes("slack.relayUrl") && disconnectPlan(store, "fixture-unknown") === null);
}

// --- the fake upstream ------------------------------------------------------------
async function bootFakeUpstream() {
  // Every request, unknown paths included: {method, path, at, kind, revoke}.
  const calls = [];
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (ws, req) => {
    const appId = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("app") || "";
    ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: appId } }));
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const body = await readBody(req);
    const call = { method: req.method, path: url.pathname, at: Date.now(), kind: "unknown", revoke: REVOKE.test(`${url.pathname} ${body}`) };
    calls.push(call);
    const auth = req.headers.authorization || req.headers["x-api-key"] || "";
    const send = (payload, status = 200) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/graphql") {
      let query = "";
      try {
        query = String(JSON.parse(body).query || "");
      } catch {
        /* not JSON */
      }
      call.kind = "linear";
      if (auth !== LINEAR_KEY && auth !== LINEAR_KEY_TWO && auth !== LINEAR_KEY_ENV) {
        send({ errors: [{ message: "Authentication required, not authenticated" }] }, 400);
      } else if (/\bviewer\b/.test(query)) {
        send({ data: { viewer: { id: "linear-viewer-fixture", name: "Robin Fixture", organization: { urlKey: "fixture-org" } } } });
      } else {
        send({ data: { notifications: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
      }
      return;
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      call.kind = "token";
      if (form.get("grant_type") === "authorization_code" && form.get("code") === OAUTH_CODE) {
        send({ access_token: ACCESS, expires_in: 3600, scope: GOOGLE_SCOPES, token_type: "Bearer", refresh_token: REFRESH });
      } else if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === REFRESH) {
        send({ access_token: ACCESS, expires_in: 3600, scope: GOOGLE_SCOPES, token_type: "Bearer" });
      } else {
        send({ error: "invalid_request" }, 400);
      }
      return;
    }
    if (url.pathname.startsWith("/gmail/v1/users/me/")) {
      call.kind = "gmail";
      if (auth !== `Bearer ${ACCESS}`) send({ error: { message: "Invalid Credentials" } }, 401);
      else if (url.pathname.endsWith("/profile")) send({ emailAddress: "pat.fixture@example.test" });
      else if (url.pathname.endsWith("/messages")) send({ messages: [], resultSizeEstimate: 0 });
      else send({ error: { message: "Not Found" } }, 404);
      return;
    }
    if (url.pathname === "/v1/organizations/cost_report") {
      call.kind = "cost";
      send({ data: [], has_more: false });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const method = url.pathname.slice("/api/".length);
      call.kind = "slack";
      if (method === "auth.test") {
        if (auth === `Bearer ${SLACK_USER}`) {
          send({ ok: true, url: "https://fixture-team.slack.test/", team: "Fixture Team", team_id: "T0FIXTURE", user: "Sam Fixture", user_id: "U0FIXTURE" });
        } else {
          send({ ok: false, error: "invalid_auth" });
        }
      } else if (method === "apps.connections.open") {
        if (auth === `Bearer ${SLACK_APP}`) send({ ok: true, url: `ws://127.0.0.1:${server.address().port}/link/?app=A0FAKE0001` });
        else send({ ok: false, error: "invalid_auth" });
      } else if (method === "users.conversations") {
        send({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
      } else {
        send({ ok: false, error: "unknown_method" });
      }
      return;
    }
    send({ error: "not found" }, 404);
  });
  server.on("upgrade", (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws, req));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    calls,
    openSockets: () => [...sockets.clients].filter((ws) => ws.readyState === ws.OPEN).length,
    async close() {
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const fake = await bootFakeUpstream();
const bodies = [];
let harness = null;
let client = null;

async function request(method, route, body, { redirect = "follow", contentType = "application/json" } = {}) {
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method,
    redirect,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  bodies.push(text);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* HTML or empty */
  }
  return { status: response.status, json, text, location: response.headers.get("location") };
}
const post = (route, body, opts) => request("POST", route, body, opts);
const get = (route, opts) => request("GET", route, undefined, opts);

// A Disconnect, with every request the fake saw while it was in flight.
async function disconnect(id, body = {}) {
  const mark = fake.calls.length;
  const response = await post(`/api/integrations/${id}/disconnect`, body);
  return { ...response, upstream: fake.calls.slice(mark).map((call) => `${call.method} ${call.path}`) };
}

const statePath = (rel) => path.join(harness.stateDir, rel);
const readJson = (rel) => {
  try {
    return JSON.parse(fs.readFileSync(statePath(rel), "utf8"));
  } catch {
    return null;
  }
};
const bytesOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
const sameBytes = (a, b) => (a === null ? b === null : b !== null && a.equals(b));
const modeOf = (rel) => fs.statSync(statePath(rel)).mode & 0o777;
const storedKeys = (rel = "secrets.json") => Object.keys(readJson(rel)?.secrets || {});
const storedSetting = (key) => key.split(".").reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), readJson("settings.json"));
const holdsAny = (rel, keys) => keys.some((key) => storedKeys(rel).includes(key));
const holdsAll = (rel, keys) => keys.every((key) => storedKeys(rel).includes(key));
const exists = (rel) => Boolean(fs.lstatSync(statePath(rel), { throwIfNoEntry: false }));
function fileState(rel, expect) {
  if (!exists(rel)) return "gone";
  if (expect === "reset") return fs.readFileSync(statePath(rel), "utf8").includes(RESET_MARKERS[rel]) ? "kept" : "reset";
  return "kept";
}
const liveCards = async (source) => ((await listNotifs(harness.port, `source=${source}`)).notifications || [])
  .filter((card) => card.state !== "resolved-upstream");
const liveIds = async (source) => (await liveCards(source)).map((card) => card.id);

async function waitFor(fn, ms = 6000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

// The fixture copy of secrets.json the backups and the quarantine hold.
function copyDoc() {
  const secrets = {};
  for (const [key, given] of Object.entries(SEED)) {
    const entry = typeof given === "string" ? { value: given } : { ...given };
    secrets[key] = { ...entry, setAt: "2026-01-01T00:00:00.000Z", source: "probe" };
  }
  return { version: 1, secrets };
}

const write = (rel, data, mode = 0o600) => {
  fs.mkdirSync(path.dirname(statePath(rel)), { recursive: true });
  fs.writeFileSync(statePath(rel), typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`, { mode });
};
const usageDoc = (version = 1) => {
  const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, "0")}`;
  return {
    version,
    claude: null,
    codex: { fixture: "codex-keep" },
    cursor: null,
    claudeCost: { total: 4242.42, workspace: 0.5, currency: "USD", month },
  };
};

// Written while the server is down, over whatever the last Disconnect left.
function writeStateFixtures() {
  write(BACKUP, copyDoc());
  write(BAD_BACKUP, '{"version": 1, "secrets": {"linear.apiKey": ');
  write(CORRUPT, copyDoc());
  fs.writeFileSync(outsideCopy, `${JSON.stringify(copyDoc(), null, 2)}\n`, { mode: 0o600 });
  fs.rmSync(statePath(LINK_BACKUP), { force: true });
  fs.symlinkSync(outsideCopy, statePath(LINK_BACKUP));
  write("slack-user-names.json", {
    version: 1,
    identityKey: "T0FIXTURE:U0FIXTURE",
    users: { U0FIXTURE2: { d: "Lee Fixture", s: Date.now() } },
  });
  write("slack-search-history.json", { version: 2, identities: { "T0FIXTURE:U0FIXTURE": [] } });
  write("slack-wake-watches.json", { version: 1, entries: [] });
  write("gmail-oauth.json", { refresh_token: REFRESH, email: "pat.fixture@example.test" });
  write("gmail-oauth.json.corrupt-1700000000000", "{not json");
  write("usage.json", usageDoc());
}

// A fresh server over `secrets` (SEED by default) and a fresh notification
// client; the server's boot backlog cut is at most `bootAt`.
let bootAt = 0;
async function boot({ secrets = SEED, env = {}, before = () => {} } = {}) {
  await client?.close().catch(() => {});
  client = null;
  await harness.stop();
  // The last server's Socket Mode link closes with it.
  await waitFor(() => fake.openSockets() === 0, 4000);
  before();
  // A Disconnect persisted its integration's off (2.9b): every boot starts
  // with all four on again.
  await harness.start(env, { ...(secrets ? { secrets } : {}), settings: PROBE_DEFAULT_SETTINGS });
  bootAt = Date.now();
  client = await connectNotif(harness.port);
  await client.hello({ subscriptions: [{ widgetId: "all", criteria: {} }], focused: false });
}

// Every integration connected, with keys, copies, files, cards and ledgers.
async function seedAll(label) {
  await boot({ before: writeStateFixtures });
  await post("/api/linear/notifications/dismiss", { id: "lin-fixture-hidden" });
  await post("/api/gmail/notifications/dismiss", { id: "gm-fixture-hidden" });
  await post("/api/slack/notifications/mode", { id: "C0FIXTURE1", name: "fixture-room", level: "mentions" });
  const now = Date.now();
  await sourceCache(harness.port, "slack", {
    configured: true,
    notifications: [{ id: "D0FIXTURE1", direct: true, title: "Pat Fixture", summary: "hello", latestTs: slackSec(now) }],
  });
  await sourceCache(harness.port, "linear", {
    configured: true,
    notifications: [{ id: "lin-fixture-1", type: "issueMention", label: "Mentioned", title: "FIX-1", createdAt: iso(now) }],
  });
  await sourceCache(harness.port, "gmail", {
    configured: true,
    notifications: [{ id: "gm-fixture-1", subject: "Fixture mail", actor: "Lee Fixture", createdAt: now }],
  });
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [{
      id: "gc-fixture-1", title: "Fixture sync", start: iso(now + 2 * 60_000), end: iso(now + 30 * 60_000),
      allDay: false, reminders: [10], calendar: "Work",
    }],
  });
  await emit(harness.port, [{ localId: "keep", priority: "fyi", title: "control card" }]);
  const seeded = await waitFor(async () => {
    for (const source of ["slack", "linear", "gmail", "gcal", "test"]) if (!(await liveCards(source)).length) return false;
    return Object.values(FILES).every((files) => Object.keys(files).every(exists));
  });
  check(`${label}: fixture: a card for every source, every integration file, the ledgers and the Slack level`, seeded,
    detail(Object.fromEntries(Object.values(FILES).flatMap((files) => Object.keys(files)).map((rel) => [rel, exists(rel)]))));
  check(`${label}: fixture: secrets.json, the backup and the quarantined copy hold every key`,
    holdsAll("secrets.json", ALL_KEYS) && holdsAll(BACKUP, ALL_KEYS) && holdsAll(CORRUPT, ALL_KEYS));
  check(`${label}: fixture: Slack's Socket Mode connection is open`, await waitFor(() => fake.openSockets() > 0, 8000));
}

// Every other integration as seedAll left it.
async function othersUntouched(id) {
  const others = Object.keys(KEYS).filter((other) => other !== id);
  const off = [];
  for (const other of others) {
    if (!holdsAll("secrets.json", KEYS[other])) off.push(`${other}: secrets.json`);
    if (!holdsAll(BACKUP, KEYS[other]) || !holdsAll(CORRUPT, KEYS[other])) off.push(`${other}: a copy`);
    for (const [rel, expect] of Object.entries(FILES[other])) if (fileState(rel, expect) !== "kept") off.push(rel);
    for (const source of SOURCES[other]) if (!(await liveCards(source)).length) off.push(`${source} cards`);
  }
  if (id !== "slack" && fake.openSockets() === 0) off.push("Slack's socket");
  if ((await liveCards("test")).length !== 1) off.push("the control card");
  return off;
}

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_ENV_FILES: fixtureEnv,
    REPORT_VIEWER_TASKS: "1",
    SCRIPTORIUM_LINEAR_API_URL: `${fake.base}/graphql`,
    REPORT_VIEWER_GMAIL_TOKEN_BASE: fake.base,
    REPORT_VIEWER_GMAIL_API_BASE: fake.base,
    REPORT_VIEWER_GCAL_API_BASE: fake.base,
    REPORT_VIEWER_SLACK_API_BASE: fake.base,
    SLACK_CONNECTIONS_OPEN_URL: `${fake.base}/api/apps.connections.open`,
    REPORT_VIEWER_COST_API_BASE: fake.base,
    // The usage plugin (3.9) owns usage.json's cost line: the anthropic
    // Disconnect purges it through the plugin's usage.claudeCost service.
    SCRIPTORIUM_PLUGIN_USAGE: "1",
    // Blanks: a shell export would answer before the store (and 409 every
    // Disconnect); the refusals below pass their own values on a restart.
    GMAIL_OAUTH_CLIENT_ID: "",
    GMAIL_OAUTH_CLIENT_SECRET: "",
    ANTHROPIC_ADMIN_KEY: "",
    ANTHROPIC_COST_WORKSPACE_ID: "",
  });

  // --- each Disconnect, with every other integration connected ----------------------
  for (const [id, body] of [["linear", {}], ["anthropic", {}], ["google", { forgetClient: true }], ["slack", {}]]) {
    await seedAll(id);
    const outsideBefore = bytesOf(outsideCopy);
    const snapshotsBefore = client.snapshotCount;
    const response = await disconnect(id, body);
    await client.settle(250, 3000);
    const json = response.json || {};
    check(`${id}: Disconnect answers {ok, revokedUpstream: false} with what it removed, nothing kept`,
      response.status === 200 && json.ok === true && json.revokedUpstream === false &&
        KEYS[id].every((key) => json.removed?.includes(key)) && Array.isArray(json.purged) &&
        Array.isArray(json.kept) && !json.kept.length,
      detail({ status: response.status, removed: json.removed, purged: json.purged, kept: json.kept, error: json.error }));
    check(`${id}: no request reached an upstream while it was in flight`, !response.upstream.length, detail(response.upstream));
    const settingKeys = SETTING_IDS[id].map((sid) => `integrations.${sid}.enabled`);
    const config = (await get("/api/config")).json;
    const savedOff = await waitFor(() => settingKeys.every((key) => storedSetting(key) === false), 3000);
    check(`${id}: step 6 turned ${settingKeys.length ? settingKeys.join(" and ") : "no setting (none exists)"} off: named in settings.disabled, live and saved`,
      JSON.stringify(json.settings?.disabled) === JSON.stringify(settingKeys) && Array.isArray(json.settings?.kept) &&
        !json.settings.kept.length && SETTING_IDS[id].every((sid) => config?.integrations?.[sid]?.enabled === false) && savedOff,
      detail({ settings: json.settings, integrations: SETTING_IDS[id].map((sid) => config?.integrations?.[sid]) }));
    check(`${id}: every key is gone from secrets.json, the backup and the quarantined copy`,
      !holdsAny("secrets.json", KEYS[id]) && !holdsAny(BACKUP, KEYS[id]) && !holdsAny(CORRUPT, KEYS[id]),
      detail({ store: storedKeys(), backup: storedKeys(BACKUP), corrupt: storedKeys(CORRUPT) }));
    check(`${id}: the scrubbed copies are 0600 and named in the response`,
      modeOf(BACKUP) === 0o600 && modeOf(CORRUPT) === 0o600 && json.scrubbed?.includes(BACKUP) && json.scrubbed?.includes(CORRUPT),
      detail(json.scrubbed));
    const card = (await liveCards("system")).find((c) => c.id === `system:secrets-unscrubbed:${id}`);
    check(`${id}: the unparsable backup and the symlink are listed as unscrubbed, with a card`,
      json.unscrubbed?.includes(BAD_BACKUP) && json.unscrubbed?.includes(LINK_BACKUP) && card &&
        card.body.includes(BAD_BACKUP) && card.body.includes(LINK_BACKUP),
      detail({ unscrubbed: json.unscrubbed, card: card?.title }));
    check(`${id}: a symlinked copy is never followed (its target is byte-identical, the link kept)`,
      sameBytes(outsideBefore, bytesOf(outsideCopy)) && fs.lstatSync(statePath(LINK_BACKUP)).isSymbolicLink());
    const states = Object.fromEntries(Object.entries(FILES[id]).map(([rel, expect]) => [rel, fileState(rel, expect)]));
    check(`${id}: every listed file is removed or reset, and named in purged`,
      Object.entries(FILES[id]).every(([rel, expect]) => states[rel] === "gone" || (expect === "reset" && states[rel] === "reset")) &&
        Object.keys(FILES[id]).every((rel) => json.purged?.some((entry) => entry === rel || entry.startsWith(`${rel} `))),
      detail({ states, purged: json.purged }));
    const leftover = [];
    for (const source of SOURCES[id]) leftover.push(...(await liveIds(source)));
    const ownInClient = [...client.entities.values()].filter((c) => SOURCES[id].includes(c.source));
    check(`${id}: purgeSource left no card and every tab got exactly ${SOURCES[id].length ? "one snapshot" : "no snapshot"}`,
      !leftover.length && !ownInClient.length && client.snapshotCount - snapshotsBefore === (SOURCES[id].length ? 1 : 0) &&
        SOURCES[id].every((source) => json.purged?.includes(`notifications:${source}`)),
      detail({ leftover, snapshots: client.snapshotCount - snapshotsBefore }));
    const history = (await getHistory(harness.port)).history || [];
    check(`${id}: no tombstone in history`, !history.some((entry) => SOURCES[id].includes(entry.source)));
    const off = await othersUntouched(id);
    check(`${id}: every other integration's keys, copies, files and cards are untouched`, !off.length, detail(off));
    if (id === "linear") {
      check("linear: the widget reads not configured", (await get("/api/linear/notifications")).json?.configured === false);
    } else if (id === "anthropic") {
      check("anthropic: usage.json keeps the other providers' numbers", readJson("usage.json")?.codex?.fixture === "codex-keep" &&
        readJson("usage.json")?.claudeCost === null, detail(readJson("usage.json")));
    } else if (id === "google") {
      check("google: Gmail is back at the client stage (forgetClient)",
        (await get("/api/gmail/notifications")).json?.setup === "client");
    } else if (id === "slack") {
      check("slack: the widget reads not configured", (await get("/api/slack/notifications")).json?.configured === false);
      check("slack: the Socket Mode connection closed", await waitFor(() => fake.openSockets() === 0, 4000));
      check("slack: the reset notif state holds no level, follow or dismiss",
        (() => {
          const doc = readJson("slack-notifications.json") || {};
          return !Object.keys(doc.channels || {}).length && !Object.keys(doc.dismissed || {}).length && doc.lastGood === null;
        })(), detail(Object.keys(readJson("slack-notifications.json") || {})));
    }
  }

  // --- Connect again: the first reconcile alerts only on what is newer ---------------
  // Each one is Disconnected (again, for Slack) first; the backlog item is newer
  // than both the boot and that Disconnect, so only the Connect's floor can
  // silence it.
  const reconnect = async (label, connect, seed) => {
    const gone = await disconnect(label);
    check(`${label}: Disconnect before the reconnect`, gone.status === 200 && gone.json?.ok === true && !gone.upstream.length,
      detail({ status: gone.status, upstream: gone.upstream }));
    const disconnectedAt = Date.now();
    await sleep(Math.max(0, bootAt + 2500 - Date.now(), disconnectedAt + 1500 - Date.now()));
    const before = Date.now();
    check(`${label}: some time passed since boot and the Disconnect (the backlog item is newer than both)`,
      before - 1000 > bootAt && before - 1000 > disconnectedAt);
    const connected = await connect();
    check(`${label}: Connect works again`, connected.ok, detail(connected.detail));
    const integrations = (await get("/api/config")).json?.integrations || {};
    check(`${label}: Connect turned ${SETTING_IDS[label].join(" and ")} on again (2.9b)`,
      SETTING_IDS[label].every((sid) => integrations[sid]?.enabled === true), detail(integrations));
    const alertsBefore = client.alerts.length;
    const { oldId, newId } = await seed(before - 1000, Date.now() + 60_000);
    await waitFor(() => client.entities.has(oldId) && client.entities.has(newId), 4000);
    const alerted = client.alerts.slice(alertsBefore).map((a) => a.id);
    check(`${label}: its first reconcile alerts on nothing older than the Connect`,
      client.entities.has(oldId) && !alerted.includes(oldId), detail(alerted));
    check(`${label}: a newer item still alerts`, alerted.includes(newId), detail(alerted));
  };
  await reconnect("linear", async () => {
    const response = await post("/api/linear/notifications/connect", { key: LINEAR_KEY_TWO });
    return { ok: response.status === 200 && response.json?.ok === true, detail: { status: response.status } };
  }, async (oldTs, newTs) => {
    await sourceCache(harness.port, "linear", {
      configured: true,
      notifications: [
        { id: "lin-backlog", type: "issueMention", label: "Mentioned", title: "FIX-2", createdAt: iso(oldTs) },
        { id: "lin-fresh", type: "issueMention", label: "Mentioned", title: "FIX-3", createdAt: iso(newTs) },
      ],
    });
    return { oldId: "linear:lin-backlog", newId: "linear:lin-fresh" };
  });
  await reconnect("google", async () => {
    const client1 = await post("/api/gmail/connect", { clientId: GOOGLE_ID, clientSecret: GOOGLE_SECRET });
    const start = await get("/api/gmail/auth/start", { redirect: "manual" });
    const state = start.location ? new URL(start.location).searchParams.get("state") || "" : "";
    const callback = await get(`/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${OAUTH_CODE}`);
    return {
      ok: client1.status === 200 && start.status === 302 && callback.status === 200 && /Google connected/.test(callback.text) &&
        holdsAll("secrets.json", KEYS.google),
      detail: { client: client1.status, start: start.status, callback: callback.status },
    };
  }, async (oldTs, newTs) => {
    await sourceCache(harness.port, "gmail", {
      configured: true,
      notifications: [
        // Gmail's createdAt is internalDate (ms).
        { id: "gm-backlog", subject: "Older mail", actor: "Lee Fixture", createdAt: oldTs },
        { id: "gm-fresh", subject: "Newer mail", actor: "Lee Fixture", createdAt: newTs },
      ],
    });
    return { oldId: "gmail:gm-backlog", newId: "gmail:gm-fresh" };
  });
  await reconnect("slack", async () => {
    const response = await post("/api/slack/notifications/connect", { key: SLACK_USER });
    return { ok: response.status === 200 && response.json?.ok === true, detail: { status: response.status, error: response.json?.error } };
  }, async (oldTs, newTs) => {
    await sourceCache(harness.port, "slack", {
      configured: true,
      notifications: [
        { id: "D0BACKLOG1", direct: true, title: "Pat Fixture", summary: "older", latestTs: slackSec(oldTs) },
        { id: "D0FRESH01", direct: true, title: "Pat Fixture", summary: "newer", latestTs: slackSec(newTs) },
      ],
    });
    return { oldId: "slack:D0BACKLOG1", newId: "slack:D0FRESH01" };
  });

  // --- refusals: a 409 changes nothing ---------------------------------------------
  await boot({ secrets: null, env: { LINEAR_API_KEY: LINEAR_KEY_ENV, GMAIL_OAUTH_CLIENT_ID: GOOGLE_ID_ENV } });
  await post("/api/linear/notifications/dismiss", { id: "lin-fixture-hidden" });
  await post("/api/gmail/notifications/dismiss", { id: "gm-fixture-hidden" });
  const linearCards = ["linear:lin-backlog", "linear:lin-fresh"];
  const gmailCards = ["gmail:gm-backlog", "gmail:gm-fresh"];
  const holdsCards = async (source, ids) => {
    const live = await liveIds(source);
    return ids.every((cardId) => live.includes(cardId));
  };
  check("fixture: the reconnected Linear and Gmail cards and both ledgers survived the restart",
    (await holdsCards("linear", linearCards)) && (await holdsCards("gmail", gmailCards)) &&
      exists("linear-notifications.json") && exists("gmail-notifications.json"),
    detail({ linear: await liveIds("linear"), gmail: await liveIds("gmail") }));
  let before = bytesOf(harness.secretsFile);
  const overridden = await disconnect("linear");
  check("a key the launched env holds answers 409 credential-overridden, naming the env line",
    overridden.status === 409 && overridden.json?.ok === false && overridden.json.code === "credential-overridden" &&
      overridden.json.source === "process" &&
      overridden.json?.name === "LINEAR_API_KEY" && /LINEAR_API_KEY/.test(overridden.json?.error || "") &&
      /Disconnect again/.test(overridden.json?.error || ""),
    detail({ status: overridden.status, body: overridden.json }));
  check("the 409 changes nothing (secrets.json byte-identical, the Linear cards and ledger kept, no purged)",
    sameBytes(before, bytesOf(harness.secretsFile)) && holdsAll("secrets.json", KEYS.linear) &&
      (await holdsCards("linear", linearCards)) && exists("linear-notifications.json") &&
      overridden.json?.purged === undefined && !overridden.upstream.length,
    detail({ linear: await liveIds("linear"), purged: overridden.json?.purged }));
  before = bytesOf(harness.secretsFile);
  const forgetGoogle = await disconnect("google", { forgetClient: true });
  check("google with forgetClient answers 409 naming GMAIL_OAUTH_CLIENT_ID",
    forgetGoogle.status === 409 && forgetGoogle.json?.code === "credential-overridden" &&
      JSON.stringify(forgetGoogle.json?.names) === JSON.stringify(["GMAIL_OAUTH_CLIENT_ID"]),
    detail({ status: forgetGoogle.status, names: forgetGoogle.json?.names }));
  check("that 409 changes nothing (secrets.json byte-identical with the client, the Gmail cards and ledger kept, no purged)",
    sameBytes(before, bytesOf(harness.secretsFile)) && holdsAll("secrets.json", KEYS.google) &&
      (await holdsCards("gmail", gmailCards)) && exists("gmail-notifications.json") &&
      forgetGoogle.json?.purged === undefined && !forgetGoogle.upstream.length,
    detail({ gmail: await liveIds("gmail"), purged: forgetGoogle.json?.purged }));
  const plainGoogle = await disconnect("google");
  check("google without forgetClient is no 409 when only the client id is env-held",
    plainGoogle.status === 200 && plainGoogle.json?.removed?.includes("google.refreshToken") &&
      holdsAll("secrets.json", ["google.clientId", "google.clientSecret"]) && !holdsAny("secrets.json", ["google.refreshToken"]),
    detail({ status: plainGoogle.status, removed: plainGoogle.json?.removed, error: plainGoogle.json?.error }));
  before = bytesOf(harness.secretsFile);
  const textPlain = await post("/api/integrations/slack/disconnect", "{}", { contentType: "text/plain" });
  check("a text/plain POST answers 415 json-required (the envelope, its sentence kept) and changes nothing",
    textPlain.status === 415 && textPlain.json?.ok === false && textPlain.json.code === "json-required" &&
      textPlain.json.error === "Send JSON (Content-Type: application/json)." &&
      sameBytes(before, bytesOf(harness.secretsFile)) && holdsAll("secrets.json", ["slack.userToken"]),
    detail({ status: textPlain.status, body: textPlain.json }));
  const unknown = await post("/api/integrations/fixture-unknown/disconnect", {});
  check("an unknown id answers 404 integration_not_found in the envelope",
    unknown.status === 404 && unknown.json?.ok === false && unknown.json.code === "integration_not_found" &&
      unknown.json.error === 'No integration "fixture-unknown" to disconnect.',
    detail({ status: unknown.status, body: unknown.json }));

  // --- what stays on disk is kept, never purged --------------------------------------
  // notifications.json and usage.json from a newer version load read-only, so
  // their Linear cards and cost figure stay on disk; a ledger and the Wake
  // registry that are directories cannot be removed.
  let liveBefore = null;
  let usageBefore = null;
  await boot({
    before: () => {
      const live = readJson("notifications.json");
      write("notifications.json", { ...live, version: 99 });
      write("usage.json", usageDoc(99));
      liveBefore = bytesOf(statePath("notifications.json"));
      usageBefore = bytesOf(statePath("usage.json"));
      // Newer Slack files (2.2b): they hold only Slack's data, so Disconnect
      // rewrites (notif state) or removes (names, history) them all the same.
      write("slack-notifications.json", {
        version: 7, dismissed: {}, channels: { C0FIXTURE9: { name: "newer-room", level: "muted" } }, mentionsOnly: {},
        // Owned by the fake's identity, so the boot's owner check keeps it.
        threadSubscriptions: {}, threads: {}, activity: { identityKey: "T0FIXTURE:U0FIXTURE", conversations: {} }, lastGood: null,
        lastFullSuccessAt: 0, probeNewerField: "fixture",
      });
      write("slack-user-names.json", { version: 2, identityKey: "T0FIXTURE:U0FIXTURE", users: {}, probeNewerField: "fixture" });
      write("slack-search-history.json", { version: 3, identities: {}, probeNewerField: "fixture" });
    },
  });
  check("fixture: the newer notifications.json still holds the Linear cards",
    (await holdsCards("linear", linearCards)) && liveBefore?.includes("lin-backlog"));
  const newerChannels = (await get("/api/slack/notifications/channels")).json?.channels || [];
  check("fixture: the newer slack-notifications.json is served (read-only), its file still v7",
    newerChannels.some((c) => c.id === "C0FIXTURE9" && c.level === "muted") && readJson("slack-notifications.json")?.version === 7,
    detail({ channels: newerChannels, version: readJson("slack-notifications.json")?.version }));
  for (const rel of ["linear-notifications.json", "slack-wake-watches.json"]) {
    fs.rmSync(statePath(rel), { force: true });
    fs.mkdirSync(statePath(`${rel}/fixture-entry`), { recursive: true });
  }
  const keptCard = async (id) => (await liveCards("system")).find((c) => c.id === `system:disconnect-kept:${id}`);
  const lists = (json, name) => ({
    kept: (json?.kept || []).some((entry) => entry.startsWith(`${name} (`)),
    purged: (json?.purged || []).some((entry) => entry === name || entry.startsWith(`${name} `)),
  });
  const cost = await disconnect("anthropic");
  const costEntry = lists(cost.json, "usage.json claudeCost");
  check("anthropic: a newer usage.json is kept (read-only), not purged, its cost figure on disk, with a card",
    cost.status === 200 && costEntry.kept && !costEntry.purged && sameBytes(usageBefore, bytesOf(statePath("usage.json"))) &&
      Boolean(await keptCard("anthropic")),
    detail({ purged: cost.json?.purged, kept: cost.json?.kept }));
  const linear = await disconnect("linear");
  const cardsEntry = lists(linear.json, "notifications:linear");
  const ledgerEntry = lists(linear.json, "linear-notifications.json");
  check("linear: the cards of a newer notifications.json are kept (read-only), not purged, the file byte-identical",
    linear.status === 200 && cardsEntry.kept && !cardsEntry.purged && sameBytes(liveBefore, bytesOf(statePath("notifications.json"))),
    detail({ purged: linear.json?.purged, kept: linear.json?.kept }));
  check("linear: a ledger that cannot be removed is kept, not purged, with a card",
    ledgerEntry.kept && !ledgerEntry.purged && exists("linear-notifications.json") && Boolean(await keptCard("linear")),
    detail({ kept: linear.json?.kept }));
  const slack = await disconnect("slack");
  const wakeEntry = lists(slack.json, "slack-wake-watches.json");
  check("slack: a Wake registry that cannot be removed is kept, not purged",
    slack.status === 200 && wakeEntry.kept && !wakeEntry.purged && exists("slack-wake-watches.json"),
    detail({ purged: slack.json?.purged, kept: slack.json?.kept }));
  const notifEntry = lists(slack.json, "slack-notifications.json");
  const rewritten = readJson("slack-notifications.json") || {};
  check("slack: a newer slack-notifications.json is rewritten emptied at v6 (no unknown key), purged, not kept",
    notifEntry.purged && !notifEntry.kept && rewritten.version === 6 && rewritten.probeNewerField === undefined &&
      !Object.keys(rewritten.channels || {}).length,
    detail({ purged: slack.json?.purged, kept: slack.json?.kept, keys: Object.keys(rewritten), version: rewritten.version }));
  const namesEntry = lists(slack.json, "slack-user-names.json");
  const historyEntry = lists(slack.json, "slack-search-history.json");
  check("slack: a newer slack-user-names.json and slack-search-history.json are removed, purged, not kept",
    namesEntry.purged && !namesEntry.kept && !exists("slack-user-names.json") &&
      historyEntry.purged && !historyEntry.kept && !exists("slack-search-history.json"),
    detail({ purged: slack.json?.purged, kept: slack.json?.kept }));

  // --- the usage plugin off (3.9): the purge drops the cost line itself -------------
  // Its usage.claudeCost service is absent, so purgeIntegration rewrites
  // usage.json without the cost figure, the other providers' numbers kept, and
  // keeps a newer version's copy.
  await boot({ env: { SCRIPTORIUM_PLUGIN_USAGE: "0" }, before: () => write("usage.json", usageDoc()) });
  const offCost = await disconnect("anthropic");
  const offEntry = lists(offCost.json, "usage.json claudeCost");
  check("anthropic with the usage plugin off: usage.json's cost line is purged, the other providers' numbers kept",
    offCost.status === 200 && offEntry.purged && !offEntry.kept && readJson("usage.json")?.claudeCost === null &&
      readJson("usage.json")?.codex?.fixture === "codex-keep",
    detail({ purged: offCost.json?.purged, kept: offCost.json?.kept, usage: readJson("usage.json") }));
  let offNewerBefore = null;
  await boot({
    env: { SCRIPTORIUM_PLUGIN_USAGE: "0" },
    before: () => {
      write("usage.json", usageDoc(99));
      offNewerBefore = bytesOf(statePath("usage.json"));
    },
  });
  const offNewer = await disconnect("anthropic");
  const offNewerEntry = lists(offNewer.json, "usage.json claudeCost");
  check("anthropic with the usage plugin off: a newer usage.json is kept (read-only), not purged, byte-identical",
    offNewer.status === 200 && offNewerEntry.kept && !offNewerEntry.purged &&
      sameBytes(offNewerBefore, bytesOf(statePath("usage.json"))),
    detail({ purged: offNewer.json?.purged, kept: offNewer.json?.kept }));

  // --- an env line deciding the setting: the purge stands, the setting stays ----------
  await boot({ env: { SCRIPTORIUM_LINEAR: "1" } });
  const pinned = await disconnect("linear");
  const pinnedKept = pinned.json?.settings?.kept || [];
  check("with SCRIPTORIUM_LINEAR=1 launched: Disconnect still purges (the key removed) and leaves the setting on",
    pinned.status === 200 && pinned.json?.removed?.includes("linear.apiKey") && !holdsAny("secrets.json", KEYS.linear) &&
      JSON.stringify(pinned.json?.settings?.disabled) === "[]" && (await get("/api/config")).json?.integrations?.linear?.enabled === true,
    detail({ status: pinned.status, removed: pinned.json?.removed, settings: pinned.json?.settings }));
  const pinnedCard = await keptCard("linear");
  check("  settings.kept names the key and the env line; kept and the disconnect-kept card say it stays on",
    pinnedKept.length === 1 && pinnedKept[0].key === "integrations.linear.enabled" && pinnedKept[0].name === "SCRIPTORIUM_LINEAR" &&
      pinnedKept[0].source === "process" &&
      (pinned.json?.kept || []).some((entry) => entry.startsWith("setting integrations.linear.enabled (SCRIPTORIUM_LINEAR")) &&
      Boolean(pinnedCard) && pinnedCard.body.includes("integrations.linear.enabled"),
    detail({ kept: pinned.json?.kept, settingsKept: pinnedKept, card: pinnedCard?.body }));

  // --- hygiene -----------------------------------------------------------------------
  const revokes = fake.calls.filter((call) => call.revoke).map((call) => `${call.method} ${call.path}`);
  check("no request anywhere was an upstream revoke", fake.calls.length > 0 && !revokes.length,
    detail({ calls: fake.calls.length, revokes }));
  const strays = [...fs.readdirSync(harness.stateDir), ...fs.readdirSync(statePath("backups")).map((name) => `backups/${name}`)]
    .filter((name) => /secrets\.json\.(lock$|.*\.tmp$)/.test(name));
  check("no lock or temp file is left beside secrets.json", !strays.length, strays.join(", "));
  const leaked = FAKE_VALUES.filter((value) => harness.logs().includes(value) || bodies.some((text) => text.includes(value)));
  check("no fake credential value in any response or server output", !leaked.length, `${leaked.length} leaked`);
} finally {
  await client?.close().catch(() => {});
  await harness?.shutdown();
  await fake.close();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
finish("probe-notif-disconnect");
