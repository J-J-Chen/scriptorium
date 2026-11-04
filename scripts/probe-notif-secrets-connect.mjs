#!/usr/bin/env node
// probe-notif-secrets-connect.mjs: the Connect routes store what they verify in
// STATE_DIR/secrets.json (phase 2 increment 2.6b; it retired
// probe-env-local-write, whose still-valid checks are here).
//
// An isolated server (bootNotifServer) talks only to one loopback fake: Linear
// GraphQL through the SCRIPTORIUM_LINEAR_API_URL seam, Google's token and
// Gmail endpoints through the GMAIL_TOKEN_BASE / GMAIL_API_BASE seams (and
// GCAL_API_BASE: the upstream guard refuses Google unless all three are
// loopback), and Slack's Web API and Socket Mode open (plus a WebSocket that
// says hello) through the SLACK_API_BASE / SLACK_CONNECTIONS_OPEN_URL seams,
// which also lift the guard's Connect 403. Its env files are a fixture, so the
// checkout's .env.local is never read by it.
//   - A value that would plant a second env line (CR/LF), or a spaced token,
//     is refused 400 before any upstream call, and nothing is stored; a
//     well-formed Slack token the fake refuses stores nothing either.
//   - Linear, the Gmail client (one write for both keys), the OAuth callback
//     (refresh token with email and scope; no gmail-oauth.json) and Slack
//     (user + app token in one write) each store a `source: "connect"` entry
//     in a 0600 secrets.json, over probe-lib's blank credentials (a blank
//     never answers 409). A consent that returns no refresh token keeps the
//     stored one.
//   - A good Slack user token sent with an app token Slack refuses stores and
//     applies neither; a Connect of another app's token starts its delivery
//     evidence over (socketDelivery's healthySince moves to the new hello).
//   - A Connect while secrets.json.lock is held by a live process answers 503
//     secrets-locked (the envelope, the sentence naming the code), stores
//     nothing and leaves the lock as it was.
//   - A restart with no credential in the env serves the stored ones: the
//     `[secrets] sources` line says store and each integration reads with the
//     connected value (Linear, a Gmail refresh grant, Slack auth.test and its
//     Socket Mode open).
//   - A refresh grant in flight across a re-consent: a late invalid_grant for
//     the old token keeps the newly stored one (also after a restart), and a
//     late success leaves the new account's access token in use. A revoked
//     token (invalid_grant) is removed from secrets.json, Gmail back at
//     "authorize".
//   - A different value in the launched env answers 409 {ok: false, error:
//     <sentence naming the env name>, code: "credential-overridden", source:
//     "process", name, names}, checked for every key of a two-key Connect before any
//     upstream call or write (secrets.json byte-identical), one 409 naming
//     both env lines when both differ; the same value is a 200.
//   - No lock or temp file is left beside secrets.json; the checkout's
//     .env.local and the fixture env file keep their sha256 and mtime; no
//     server output, response or other state file carries a fake credential
//     (each one carries MARKER).
// Also env-file.js's formatEnvLine (export-env's writer): CR, LF and NUL are
// refused with status 400, and `#`, whitespace, `$` and quotes parse back.
//
// Never touches the live :3777 server or a real upstream.
// Run: node scripts/probe-notif-secrets-connect.mjs (probe-notif-all.sh secrets-connect)
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { parseEnvText } from "../config/load.js";
import { formatEnvLine } from "../env-file.js";
import { bootNotifServer, check, finish, sleep } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// In every fake credential, so one scan finds any of them in any output.
// Letters and digits only: it must fit a Google OAuth client id.
const MARKER = "zq26bconnectfixture";
const LINEAR_KEY = `lin_api_${MARKER}one`;
const LINEAR_KEY_ENV = `lin_api_${MARKER}env`;
const LINEAR_KEY_REFUSED = `lin_api_${MARKER}refused`;
const GMAIL_ID = `1001-${MARKER}.apps.googleusercontent.com`;
const GMAIL_ID_TWO = `1002-${MARKER}.apps.googleusercontent.com`;
const GMAIL_SECRET = `GOCSPX-${MARKER}one`;
const GMAIL_SECRET_ENV = `GOCSPX-${MARKER}env`;
const GMAIL_SECRET_REFUSED = `GOCSPX-${MARKER}refused`;
const REFRESH_TOKEN = `1//${MARKER}refresh`;
const REFRESH_TOKEN_TWO = `1//${MARKER}refreshtwo`;
const ACCESS_TOKEN = `ya29.${MARKER}access`;
const ACCESS_TOKEN_TWO = `ya29.${MARKER}accesstwo`;
const SLACK_USER = `xoxp-1-${MARKER}user`;
const SLACK_USER_TWO = `xoxp-1-${MARKER}usertwo`;
const SLACK_USER_REFUSED = `xoxp-1-${MARKER}refused`;
const SLACK_APP = `xapp-1-A0FIXTURE01-1-${MARKER}app`;
const SLACK_APP_ENV = `xapp-1-A0FIXTURE02-1-${MARKER}env`;
const SLACK_APP_REFUSED = `xapp-1-A0FIXTURE03-1-${MARKER}refused`;
const OAUTH_CODE = "fixture-consent-code";
const FIXTURE_EMAIL = "pat.fixture@example.test";
const FIXTURE_EMAIL_TWO = "lee.fixture@example.test";
// Each refresh token's access token, and the account each one reads.
const ACCESS_FOR = { [REFRESH_TOKEN]: ACCESS_TOKEN, [REFRESH_TOKEN_TWO]: ACCESS_TOKEN_TWO };
const EMAIL_FOR = { [`Bearer ${ACCESS_TOKEN}`]: FIXTURE_EMAIL, [`Bearer ${ACCESS_TOKEN_TWO}`]: FIXTURE_EMAIL_TWO };
const GOOGLE_SCOPES = "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.readonly";

// A check's detail never carries a fake value, even one a server wrongly echoed.
const scrub = (text) => String(text).replace(new RegExp(`\\S*${MARKER}\\S*`, "g"), "<fake value>");
const detail = (value) => scrub(JSON.stringify(value));

// --- pure: env-file.js formatEnvLine -------------------------------------------
{
  for (const [label, value] of [["CR", "abc\rdef"], ["LF", "abc\nINJECTED=1"], ["NUL", "abc\0def"]]) {
    let error = null;
    try {
      formatEnvLine("TOKEN", value);
    } catch (caught) {
      error = caught;
    }
    check(`formatEnvLine refuses a value with ${label} (status 400)`, error?.status === 400, error ? error.message : "no throw");
  }
  const values = {
    TOKEN: "lin_api_fixture0123456789",
    HASHED: "a#b",
    SPACED_HASH: "a b # c",
    DOLLAR: "x$&y$1",
    QUOTED: '"wrapped"',
    SINGLE: "'lead",
    EMPTY: "",
  };
  const parsed = Object.fromEntries(parseEnvText(Object.entries(values).map(([key, value]) => formatEnvLine(key, value)).join("\n")));
  const mismatched = Object.keys(values).filter((key) => parsed[key] !== values[key]);
  check("formatEnvLine lines parse back identically (#, whitespace, $, quotes, empty)", mismatched.length === 0, mismatched.join(", "));
  check("formatEnvLine writes a plain token unquoted", formatEnvLine("TOKEN", "xoxp-1-abc") === "TOKEN=xoxp-1-abc");
  check("formatEnvLine double-quotes a value with # or whitespace",
    formatEnvLine("A", "a#b") === 'A="a#b"' && formatEnvLine("B", "a b") === 'B="a b"');
}

// --- fixtures ------------------------------------------------------------------
const fixtureRoot = tmpDir("secrets-connect", { reap: true });
const fixtureEnv = path.join(fixtureRoot, "fixture.env");
fs.writeFileSync(fixtureEnv, "# probe-notif-secrets-connect: the server's only env file\n");
const checkoutEnvLocal = path.join(ROOT_DIR, ".env.local");
// sha256 + mtime (never printed), or null when the file is absent.
function fingerprint(file) {
  try {
    const { mtimeMs } = fs.statSync(file);
    return { sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"), mtimeMs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const sameFingerprint = (a, b) => (a === null ? b === null : b !== null && a.sha256 === b.sha256 && a.mtimeMs === b.mtimeMs);
const checkoutBefore = fingerprint(checkoutEnvLocal);
const fixtureBefore = fingerprint(fixtureEnv);

const readBody = (req) =>
  new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => resolve(text));
    req.on("error", () => resolve(text));
  });

// The fake upstream. `calls` keeps what each request carried (compared, never
// printed). `options`: the refresh token a code exchange returns (null: none),
// whether a refresh grant answers invalid_grant, and a promise every refresh
// grant awaits before it answers (a race the probe sets up).
async function bootFakeUpstream() {
  const calls = [];
  const options = { gmailRefreshToken: REFRESH_TOKEN, refreshError: false, holdRefresh: null };
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (ws, req) => {
    const appId = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("app") || "";
    // Socket Mode is ready once Slack says hello.
    ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: appId } }));
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const body = await readBody(req);
    const auth = req.headers.authorization || "";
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
      const viewer = /\bviewer\b/.test(query);
      calls.push({ kind: "linear", auth, viewer });
      if (auth !== LINEAR_KEY && auth !== LINEAR_KEY_ENV) {
        send({ errors: [{ message: "Authentication required, not authenticated" }] }, 400);
      } else if (viewer) {
        send({ data: { viewer: { id: "linear-viewer-fixture", name: "Robin Fixture" } } });
      } else {
        send({ data: { notifications: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
      }
      return;
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      const call = {
        kind: "token",
        grant: form.get("grant_type"),
        clientId: form.get("client_id"),
        clientSecret: form.get("client_secret"),
        code: form.get("code"),
        refresh: form.get("refresh_token"),
      };
      calls.push(call);
      if (call.grant === "authorization_code" && call.code === OAUTH_CODE) {
        send({
          access_token: ACCESS_FOR[options.gmailRefreshToken] || ACCESS_TOKEN,
          expires_in: 3600,
          scope: GOOGLE_SCOPES,
          token_type: "Bearer",
          ...(options.gmailRefreshToken ? { refresh_token: options.gmailRefreshToken } : {}),
        });
      } else if (call.grant === "refresh_token" && ACCESS_FOR[call.refresh]) {
        if (options.holdRefresh) await options.holdRefresh;
        call.answered = true;
        if (options.refreshError) send({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
        else send({ access_token: ACCESS_FOR[call.refresh], expires_in: 3600, scope: GOOGLE_SCOPES, token_type: "Bearer" });
      } else {
        send({ error: "invalid_request" }, 400);
      }
      return;
    }
    if (url.pathname.startsWith("/gmail/v1/users/me/")) {
      calls.push({ kind: "gmail", method: url.pathname.slice("/gmail/v1/users/me/".length), auth });
      if (!EMAIL_FOR[auth]) send({ error: { message: "Invalid Credentials" } }, 401);
      else if (url.pathname.endsWith("/profile")) send({ emailAddress: EMAIL_FOR[auth] });
      else if (url.pathname.endsWith("/messages")) send({ messages: [], resultSizeEstimate: 0 });
      else send({ error: { message: "Not Found" } }, 404);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const method = url.pathname.slice("/api/".length);
      calls.push({ kind: "slack", method, auth });
      if (method === "auth.test") {
        if (auth === `Bearer ${SLACK_USER}`) {
          send({
            ok: true,
            url: "https://fixture-team.slack.test/",
            team: "Fixture Team",
            team_id: "T0FIXTURE",
            user: "Sam Fixture",
            user_id: "U0FIXTURE",
          });
        } else if (auth === `Bearer ${SLACK_USER_TWO}`) {
          send({
            ok: true,
            url: "https://other-fixture-team.slack.test/",
            team: "Other Fixture Team",
            team_id: "T0FIXTURE2",
            user: "Lee Fixture",
            user_id: "U0FIXTURE2",
          });
        } else {
          send({ ok: false, error: "invalid_auth" });
        }
      } else if (method === "apps.connections.open") {
        const token = auth.replace(/^Bearer /, "");
        if (token === SLACK_APP || token === SLACK_APP_ENV) {
          send({ ok: true, url: `ws://127.0.0.1:${server.address().port}/link/?app=${token.split("-")[2]}` });
        } else {
          send({ ok: false, error: "invalid_auth" });
        }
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
    options,
    // The calls since `mark` (a calls.length) matching `fn`.
    since: (mark, fn) => calls.slice(mark).filter(fn),
    async close() {
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const fake = await bootFakeUpstream();
// Every response body the probe read, for the leak scan.
const bodies = [];
let harness = null;

async function request(method, route, body, { redirect = "follow", scan = true } = {}) {
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method,
    redirect,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (scan) bodies.push({ where: `${method} ${route.split("?")[0]}`, text });
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* HTML or empty */
  }
  return { status: response.status, json, text, location: response.headers.get("location") };
}
const post = (route, body) => request("POST", route, body);
const get = (route, opts) => request("GET", route, undefined, opts);

function readSecrets() {
  try {
    return JSON.parse(fs.readFileSync(harness.secretsFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const secretsBytes = () => (fs.existsSync(harness.secretsFile) ? fs.readFileSync(harness.secretsFile) : null);
const sameBytes = (a, b) => (a === null ? b === null : b !== null && a.equals(b));
const modeOf = (file) => fs.statSync(file).mode & 0o777;
// A stored entry as a check may print it: whether it holds `value`, never the value.
function entryShape(key, value) {
  const entry = readSecrets()?.secrets?.[key];
  if (!entry) return null;
  const { value: stored, ...fields } = entry;
  return { ...fields, holds: stored === value };
}
const connected = (shape) => shape?.holds === true && shape.source === "connect" && !Number.isNaN(Date.parse(shape.setAt));
// Anything left beside secrets.json: its lock, a temp file, a corrupt copy.
const strays = () => fs.readdirSync(harness.stateDir).filter((name) => name.startsWith("secrets.json") && name !== "secrets.json");

// The last boot's `[secrets] sources` line as {key: source}.
function lastSources() {
  const line = [...harness.logs().matchAll(/\[secrets\] sources ([^\n]*)/g)].at(-1)?.[1] || "";
  return Object.fromEntries(line.trim().split(/\s+/).filter(Boolean).map((pair) => pair.split("=")));
}

// A 409 for `names` set in the launched env, exactly as the Connect widgets
// read it: `error` the sentence naming each (an old tab shows it as text),
// `name` the first.
function overridden(response, ...names) {
  const body = response.json || {};
  const lead = names.length === 1 ? `${names[0]} is set` : `${names.join(" and ")} are set`;
  return (
    response.status === 409 &&
    body.ok === false &&
    typeof body.error === "string" &&
    body.error.startsWith(`${lead} in the server's launch environment`) &&
    body.error.includes("then Connect again") &&
    body.code === "credential-overridden" &&
    body.source === "process" &&
    body.name === names[0] &&
    JSON.stringify(body.names) === JSON.stringify(names)
  );
}
const overriddenDetail = (response) => detail({
  status: response.status, code: response.json?.code, source: response.json?.source, name: response.json?.name,
  names: response.json?.names, error: response.json?.error,
});

async function waitFor(fn, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return true;
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
}

// Slack's socketDelivery.socket once `fn` holds for it (or the last read).
async function pollSocket(fn, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const socket = (await get("/api/slack/messages/status")).json?.socketDelivery?.socket || {};
    if (fn(socket) || Date.now() > deadline) return socket;
    await sleep(50);
  }
}

// Holds every refresh grant from now until the returned release() runs.
function holdRefreshes() {
  let release;
  fake.options.holdRefresh = new Promise((resolve) => (release = resolve));
  return () => {
    fake.options.holdRefresh = null;
    release();
  };
}

const LINEAR_CONNECT = "/api/linear/notifications/connect";
const GMAIL_CONNECT = "/api/gmail/connect";
const SLACK_CONNECT = "/api/slack/notifications/connect";
const STORED_KEYS = ["linear.apiKey", "google.clientId", "google.clientSecret", "google.refreshToken", "slack.userToken", "slack.appToken"];

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_ENV_FILES: fixtureEnv,
    SCRIPTORIUM_LINEAR_API_URL: `${fake.base}/graphql`,
    REPORT_VIEWER_GMAIL_TOKEN_BASE: fake.base,
    REPORT_VIEWER_GMAIL_API_BASE: fake.base,
    SCRIPTORIUM_GCAL_API_BASE: fake.base,
    REPORT_VIEWER_SLACK_API_BASE: fake.base,
    SLACK_CONNECTIONS_OPEN_URL: `${fake.base}/api/apps.connections.open`,
    // A shell export would answer before the store and turn a Connect into a
    // 409, and probe-lib blanks no credential since 2.11 (its guard keeps a
    // probe on loopback fakes): this probe blanks each it Connects.
    SLACK_API_TOKEN: "",
    SLACK_APP_TOKEN: "",
    SLACK_RELAY_URL: "",
    SLACK_RELAY_TOKEN: "",
    LINEAR_API_KEY: "",
    GMAIL_OAUTH_CLIENT_ID: "",
    GMAIL_OAUTH_CLIENT_SECRET: "",
  });
  check("a probe boot without `secrets` has no secrets.json", !fs.existsSync(harness.secretsFile));

  // --- refused before any upstream call: nothing stored ------------------------
  const shapes = [
    ["a CR/LF Linear key", LINEAR_CONNECT, { key: `${LINEAR_KEY}\r\nINJECTED=1` }, /doesn't look like a Linear API key/],
    ["a spaced Linear key", LINEAR_CONNECT, { key: "lin api fixture" }, /doesn't look like a Linear API key/],
    ["a Gmail client id that would plant a second line", GMAIL_CONNECT,
      { clientId: `INJECTED=1\n${GMAIL_ID}`, clientSecret: GMAIL_SECRET }, /Google OAuth client ID/],
    ["a Gmail client secret with a newline", GMAIL_CONNECT,
      { clientId: GMAIL_ID, clientSecret: `${GMAIL_SECRET}\nLINEAR_API_KEY=planted` }, /client secret/],
    ["a CR/LF Slack user token", SLACK_CONNECT, { key: `${SLACK_USER}\r\nSLACK_APP_TOKEN=x` }, /Slack token/],
    ["a spaced Slack app token", SLACK_CONNECT, { appToken: "xapp-fixture token" }, /Slack token/],
  ];
  for (const [label, route, body, message] of shapes) {
    const response = await post(route, body);
    check(`${label} gets 400 before any upstream call`, response.status === 400 && message.test(response.json?.error || ""),
      detail({ status: response.status, error: response.json?.error }));
  }
  check("no refused shape reached the fake upstream", fake.calls.length === 0, `${fake.calls.length} calls`);
  check("no refused shape wrote secrets.json", !fs.existsSync(harness.secretsFile));
  const refusedUpstream = await post(SLACK_CONNECT, { key: SLACK_USER_REFUSED });
  check("control: a well-formed Slack token reaches the fake, which refuses it (400)",
    refusedUpstream.status === 400 && fake.calls.some((c) => c.method === "auth.test" && c.auth === `Bearer ${SLACK_USER_REFUSED}`),
    detail({ status: refusedUpstream.status, error: refusedUpstream.json?.error }));
  check("control: an upstream-refused token writes nothing", !fs.existsSync(harness.secretsFile));

  // --- Connect stores the value, over probe-lib's blanks (no 409) -----------------
  let mark = fake.calls.length;
  const linear = await post(LINEAR_CONNECT, { key: LINEAR_KEY });
  check("Linear Connect validates the key against the seam's fake and answers 200",
    linear.status === 200 && linear.json?.ok === true && linear.json?.viewer?.name === "Robin Fixture" &&
      fake.since(mark, (c) => c.kind === "linear" && c.viewer && c.auth === LINEAR_KEY).length === 1,
    detail({ status: linear.status, body: linear.json }));
  check("Linear Connect stores linear.apiKey (source connect)", connected(entryShape("linear.apiKey", LINEAR_KEY)),
    detail(entryShape("linear.apiKey", LINEAR_KEY)));
  check("secrets.json is 0600", fs.existsSync(harness.secretsFile) && modeOf(harness.secretsFile) === 0o600,
    fs.existsSync(harness.secretsFile) ? modeOf(harness.secretsFile).toString(8) : "absent");

  const gmail = await post(GMAIL_CONNECT, { clientId: GMAIL_ID, clientSecret: GMAIL_SECRET });
  const gmailId = entryShape("google.clientId", GMAIL_ID);
  const gmailSecret = entryShape("google.clientSecret", GMAIL_SECRET);
  check("Gmail Connect stores the client id and secret in one write (source connect, one setAt)",
    gmail.status === 200 && gmail.json?.ok === true && connected(gmailId) && connected(gmailSecret) && gmailId.setAt === gmailSecret.setAt,
    detail({ status: gmail.status, gmailId, gmailSecret }));
  check("the other stored entry is kept", connected(entryShape("linear.apiKey", LINEAR_KEY)));

  // The consent flow: /auth/start builds the Google URL from the stored client
  // (its body names the client id, which goes to Google by design: not scanned).
  const startConsent = async () => {
    const start = await get("/api/gmail/auth/start", { redirect: "manual", scan: false });
    const location = start.location ? new URL(start.location) : null;
    return { status: start.status, location, state: location?.searchParams.get("state") || "" };
  };
  // A whole consent whose code exchange returns `refreshToken`.
  const consentReturning = async (refreshToken) => {
    fake.options.gmailRefreshToken = refreshToken;
    const { state } = await startConsent();
    const result = await get(`/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${OAUTH_CODE}`);
    fake.options.gmailRefreshToken = REFRESH_TOKEN;
    return result;
  };
  const consent = await startConsent();
  check("OAuth start redirects to Google with the stored client id",
    consent.status === 302 && consent.location?.searchParams.get("client_id") === GMAIL_ID && consent.state !== "",
    detail({ status: consent.status, host: consent.location?.host }));
  mark = fake.calls.length;
  const callback = await get(`/api/gmail/oauth/callback?state=${encodeURIComponent(consent.state)}&code=${OAUTH_CODE}`);
  const exchange = fake.since(mark, (c) => c.kind === "token" && c.grant === "authorization_code");
  const refresh = entryShape("google.refreshToken", REFRESH_TOKEN);
  check("the OAuth callback exchanges the code with the stored client and answers 200",
    callback.status === 200 && /Google connected/.test(callback.text) && exchange.length === 1 &&
      exchange[0].clientId === GMAIL_ID && exchange[0].clientSecret === GMAIL_SECRET && exchange[0].code === OAUTH_CODE,
    detail({ status: callback.status, exchanges: exchange.length }));
  check("the callback stores google.refreshToken with its email and scope (source connect)",
    connected(refresh) && refresh.email === FIXTURE_EMAIL && refresh.scope === GOOGLE_SCOPES, detail(refresh));
  check("the callback writes no gmail-oauth.json", !fs.existsSync(path.join(harness.stateDir, "gmail-oauth.json")));
  const gmailRead = await get("/api/gmail/notifications?fresh=1");
  check("Gmail reads as connected, with the stored email",
    gmailRead.status === 200 && gmailRead.json?.configured === true && gmailRead.json?.setup === null && gmailRead.json?.email === FIXTURE_EMAIL,
    detail({ status: gmailRead.status, configured: gmailRead.json?.configured, setup: gmailRead.json?.setup, error: gmailRead.json?.error }));

  // A consent whose exchange returns no refresh token keeps the stored one.
  const beforeNoRefresh = secretsBytes();
  const noRefresh = await consentReturning(null);
  check("a consent with no refresh token answers 400 and keeps the stored one (secrets.json byte-identical)",
    noRefresh.status === 400 && sameBytes(beforeNoRefresh, secretsBytes()), detail({ status: noRefresh.status }));

  mark = fake.calls.length;
  const slack = await post(SLACK_CONNECT, { key: SLACK_USER, appToken: SLACK_APP });
  const slackUser = entryShape("slack.userToken", SLACK_USER);
  const slackApp = entryShape("slack.appToken", SLACK_APP);
  check("Slack Connect verifies both tokens with the fake and answers 200",
    slack.status === 200 && slack.json?.ok === true && slack.json?.viewer?.name === "Sam Fixture" &&
      fake.since(mark, (c) => c.method === "auth.test" && c.auth === `Bearer ${SLACK_USER}`).length >= 1 &&
      fake.since(mark, (c) => c.method === "apps.connections.open" && c.auth === `Bearer ${SLACK_APP}`).length >= 1,
    detail({ status: slack.status, body: slack.json }));
  check("Slack Connect stores the user and app token in one write (source connect, one setAt)",
    connected(slackUser) && connected(slackApp) && slackUser.setAt === slackApp.setAt, detail({ slackUser, slackApp }));
  check("secrets.json stays 0600 with nothing left beside it",
    modeOf(harness.secretsFile) === 0o600 && strays().length === 0, detail({ mode: modeOf(harness.secretsFile).toString(8), strays: strays() }));

  // A good user token (another account) with an app token Slack refuses: the
  // user token passes auth.test, the app token fails, and neither is stored
  // or applied.
  const beforeRefusedApp = secretsBytes();
  mark = fake.calls.length;
  const refusedApp = await post(SLACK_CONNECT, { key: SLACK_USER_TWO, appToken: SLACK_APP_REFUSED });
  check("Slack: a good user token with an app token Slack refuses answers 400 and stores neither (secrets.json byte-identical)",
    refusedApp.status === 400 && /app-level token isn't valid/.test(refusedApp.json?.error || "") &&
      fake.since(mark, (c) => c.method === "auth.test" && c.auth === `Bearer ${SLACK_USER_TWO}`).length === 1 &&
      sameBytes(beforeRefusedApp, secretsBytes()),
    detail({ status: refusedApp.status, error: refusedApp.json?.error }));
  mark = fake.calls.length;
  const afterRefusedApp = await get("/api/slack/messages/status");
  check("  nor applies the user token: Slack still reads as the connected account",
    afterRefusedApp.json?.viewer?.id === "U0FIXTURE" && fake.since(mark, (c) => c.auth === `Bearer ${SLACK_USER_TWO}`).length === 0,
    detail({ status: afterRefusedApp.status, viewer: afterRefusedApp.json?.viewer?.id }));

  // Silent-delivery evidence belongs to one app: a Connect of another app's
  // token starts it over (the route reads the previous app id before its
  // write), so the new socket's hello opens a new healthy span.
  const firstApp = await pollSocket((socket) => socket.ready && socket.healthySince);
  const otherApp = await post(SLACK_CONNECT, { appToken: SLACK_APP_ENV });
  const secondApp = await pollSocket((socket) => socket.ready && socket.generation !== firstApp.generation);
  check("Slack: a Connect of another app's token resets delivery evidence (healthySince moves to the new socket's hello)",
    otherApp.status === 200 && Boolean(firstApp.healthySince) && secondApp.ready === true && secondApp.generation !== firstApp.generation &&
      Date.parse(secondApp.healthySince) > Date.parse(firstApp.healthySince),
    detail({ status: otherApp.status, before: firstApp, after: secondApp }));
  const backToApp = await post(SLACK_CONNECT, { appToken: SLACK_APP });
  check("  and the first app's token Connects again (stored for the restart below)",
    backToApp.status === 200 && connected(entryShape("slack.appToken", SLACK_APP)), detail({ status: backToApp.status }));

  // A Connect whose write fails (secrets.json.lock held by a live process, so
  // never stale) answers the store's 503 after its upstream check, stores
  // nothing and leaves the lock alone.
  const lockFile = `${harness.secretsFile}.lock`;
  const lockText = `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`;
  fs.writeFileSync(lockFile, lockText, { mode: 0o600, flag: "wx" });
  const beforeLocked = secretsBytes();
  mark = fake.calls.length;
  const locked = await post(LINEAR_CONNECT, { key: LINEAR_KEY_ENV });
  check("a Connect while secrets.json.lock is held answers 503 secrets-locked and stores nothing",
    locked.status === 503 && typeof locked.json?.error === "string" && locked.json.error.includes("secrets-locked") &&
      locked.json.ok === false && locked.json.code === "secrets-locked" &&
      fake.since(mark, (c) => c.kind === "linear" && c.viewer && c.auth === LINEAR_KEY_ENV).length === 1 &&
      sameBytes(beforeLocked, secretsBytes()) && connected(entryShape("linear.apiKey", LINEAR_KEY)),
    detail({ status: locked.status, error: locked.json?.error, code: locked.json?.code, ok: locked.json?.ok }));
  check("  and leaves the planted lock as it was", fs.readFileSync(lockFile, "utf8") === lockText);
  fs.rmSync(lockFile);
  check("  (lock removed by the probe: nothing left beside secrets.json)", strays().length === 0, detail({ strays: strays() }));

  // --- a restart serves the stored values ------------------------------------------
  // Marked between stop and start: every call after it is the new server's,
  // whose env holds only probe-lib's blanks (its boot reads count too).
  await harness.stop();
  mark = fake.calls.length;
  await harness.start({});
  const sources = lastSources();
  check("after a restart the `[secrets] sources` line says store for every connected key",
    STORED_KEYS.every((key) => sources[key] === "store"), detail(Object.fromEntries(STORED_KEYS.map((key) => [key, sources[key]]))));
  const linearRead = await get("/api/linear/notifications?fresh=1");
  check("Linear reads with the stored key after the restart",
    linearRead.json?.configured === true && linearRead.json?.error === null &&
      fake.since(mark, (c) => c.kind === "linear" && c.auth === LINEAR_KEY).length >= 1,
    detail({ status: linearRead.status, configured: linearRead.json?.configured, error: linearRead.json?.error }));
  const gmailAfter = await get("/api/gmail/notifications?fresh=1");
  check("Gmail refreshes with the stored refresh token and client after the restart",
    gmailAfter.json?.configured === true && gmailAfter.json?.email === FIXTURE_EMAIL &&
      fake.since(mark, (c) => c.kind === "token" && c.grant === "refresh_token" && c.refresh === REFRESH_TOKEN &&
        c.clientId === GMAIL_ID && c.clientSecret === GMAIL_SECRET).length >= 1,
    detail({ status: gmailAfter.status, configured: gmailAfter.json?.configured, setup: gmailAfter.json?.setup, error: gmailAfter.json?.error }));
  const slackStatus = await get("/api/slack/messages/status");
  const slackOpened = await waitFor(
    () => fake.since(mark, (c) => c.method === "apps.connections.open" && c.auth === `Bearer ${SLACK_APP}`).length >= 1,
  );
  check("Slack authenticates with the stored user token and opens Socket Mode with the stored app token",
    slackStatus.json?.configured === true && slackOpened &&
      fake.since(mark, (c) => c.method === "auth.test" && c.auth === `Bearer ${SLACK_USER}`).length >= 1,
    detail({ status: slackStatus.status, configured: slackStatus.json?.configured, opened: slackOpened }));

  // --- a refresh grant in flight across a re-consent ---------------------------------
  // Each race restarts (no access token in memory) with every refresh grant
  // held, so the boot's own Gmail read and the probe's are mid-await when a
  // consent stores another refresh token; then the held grants answer.
  const refreshes = () => fake.since(mark, (c) => c.kind === "token" && c.grant === "refresh_token");
  // A late invalid_grant for the old token: forgetGmailTokens compares before
  // it unsets, so the token stored meanwhile stays.
  fake.options.refreshError = true;
  let release = holdRefreshes();
  await harness.stop();
  mark = fake.calls.length;
  await harness.start({});
  let heldRead = get("/api/gmail/notifications?fresh=1");
  await waitFor(() => refreshes().length >= 1);
  const revokedRace = await consentReturning(REFRESH_TOKEN_TWO);
  release();
  await heldRead;
  await waitFor(() => refreshes().every((c) => c.answered));
  const afterRevokedRace = await get("/api/gmail/notifications?fresh=1");
  fake.options.refreshError = false;
  const reconsented = entryShape("google.refreshToken", REFRESH_TOKEN_TWO);
  check("a late invalid_grant for the old refresh token keeps the one a consent stored meanwhile",
    revokedRace.status === 200 && refreshes().length >= 1 && refreshes().every((c) => c.refresh === REFRESH_TOKEN && c.answered) &&
      connected(reconsented) && reconsented.email === FIXTURE_EMAIL_TWO,
    detail({ callback: revokedRace.status, refreshes: refreshes().length, reconsented }));
  check("  and Gmail reads as the new account",
    afterRevokedRace.json?.configured === true && afterRevokedRace.json?.setup === null && afterRevokedRace.json?.email === FIXTURE_EMAIL_TWO,
    detail({ configured: afterRevokedRace.json?.configured, setup: afterRevokedRace.json?.setup, error: afterRevokedRace.json?.error }));

  // A late success for the old token: the reads in flight go on with the
  // re-consented account's access token, never the old grant's.
  release = holdRefreshes();
  await harness.stop();
  mark = fake.calls.length;
  await harness.start({});
  check("the re-consented refresh token survives a restart (`[secrets] sources` says store)",
    lastSources()["google.refreshToken"] === "store", detail({ source: lastSources()["google.refreshToken"] }));
  heldRead = get("/api/gmail/notifications?fresh=1");
  await waitFor(() => refreshes().length >= 1);
  const successRace = await consentReturning(REFRESH_TOKEN);
  const releaseMark = fake.calls.length;
  release();
  await heldRead;
  const held = refreshes().length;
  await waitFor(() => fake.since(releaseMark, (c) => c.kind === "gmail").length >= held);
  const readsAfter = fake.since(releaseMark, (c) => c.kind === "gmail");
  check("a late refresh for the old token leaves the re-consented account's access token in use",
    successRace.status === 200 && held >= 1 && refreshes().every((c) => c.refresh === REFRESH_TOKEN_TWO) &&
      readsAfter.length >= 1 && readsAfter.every((c) => c.auth === `Bearer ${ACCESS_TOKEN}`) &&
      connected(entryShape("google.refreshToken", REFRESH_TOKEN)),
    detail({ callback: successRace.status, held, reads: readsAfter.length,
      withNewToken: readsAfter.filter((c) => c.auth === `Bearer ${ACCESS_TOKEN}`).length }));

  // --- the launched env holds other values: a revoked grant, then 409s ---------------
  // Every refresh grant answers invalid_grant from this boot on (its own Gmail
  // read too) until the revoked check is done. The launched client id is
  // GMAIL_ID_TWO (the id the same-value Connect below stores).
  fake.options.refreshError = true;
  await harness.restart({
    LINEAR_API_KEY: LINEAR_KEY_ENV,
    GMAIL_OAUTH_CLIENT_ID: GMAIL_ID_TWO,
    GMAIL_OAUTH_CLIENT_SECRET: GMAIL_SECRET_ENV,
    SLACK_APP_TOKEN: SLACK_APP_ENV,
  });
  const revoked = await get("/api/gmail/notifications?fresh=1");
  fake.options.refreshError = false;
  const storedAfterRevoke = readSecrets()?.secrets || {};
  check("a revoked refresh token (invalid_grant) is removed from secrets.json and Gmail asks to authorize again",
    revoked.json?.setup === "authorize" && !("google.refreshToken" in storedAfterRevoke) &&
      STORED_KEYS.filter((key) => key !== "google.refreshToken").every((key) => key in storedAfterRevoke),
    detail({ setup: revoked.json?.setup, keys: Object.keys(storedAfterRevoke) }));
  check("  secrets.json stays 0600 with nothing left beside it",
    modeOf(harness.secretsFile) === 0o600 && strays().length === 0, detail({ strays: strays() }));

  let before = secretsBytes();
  mark = fake.calls.length;
  const linearRefused = await post(LINEAR_CONNECT, { key: LINEAR_KEY_REFUSED });
  check("Linear: a different LINEAR_API_KEY in the launched env answers 409 credential-overridden",
    overridden(linearRefused, "LINEAR_API_KEY"), overriddenDetail(linearRefused));
  check("Linear: the 409 stores nothing and never calls Linear with the refused key",
    sameBytes(before, secretsBytes()) && fake.since(mark, (c) => c.auth === LINEAR_KEY_REFUSED).length === 0);

  // The id equals the launched env's, the secret differs: both are checked
  // before either is written.
  const gmailRefused = await post(GMAIL_CONNECT, { clientId: GMAIL_ID_TWO, clientSecret: GMAIL_SECRET_REFUSED });
  check("Gmail: a different GMAIL_OAUTH_CLIENT_SECRET in the launched env answers 409",
    overridden(gmailRefused, "GMAIL_OAUTH_CLIENT_SECRET"), overriddenDetail(gmailRefused));
  // Both differ: one 409 names both env lines, so one edit and restart does.
  const gmailBoth = await post(GMAIL_CONNECT, { clientId: GMAIL_ID, clientSecret: GMAIL_SECRET_REFUSED });
  check("Gmail: both client keys overridden answer one 409 naming both env lines",
    overridden(gmailBoth, "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET"), overriddenDetail(gmailBoth));
  check("Gmail: the 409s store neither key (secrets.json byte-identical)", sameBytes(before, secretsBytes()));

  // Likewise the user token (not overridden) with the app token (overridden).
  mark = fake.calls.length;
  const slackRefused = await post(SLACK_CONNECT, { key: SLACK_USER_REFUSED, appToken: SLACK_APP_REFUSED });
  check("Slack: a different SLACK_APP_TOKEN in the launched env answers 409",
    overridden(slackRefused, "SLACK_APP_TOKEN"), overriddenDetail(slackRefused));
  check("Slack: the 409 comes before any Slack call and stores neither token",
    sameBytes(before, secretsBytes()) &&
      fake.since(mark, (c) => c.auth === `Bearer ${SLACK_USER_REFUSED}` || c.auth === `Bearer ${SLACK_APP_REFUSED}`).length === 0);

  const linearSame = await post(LINEAR_CONNECT, { key: LINEAR_KEY_ENV });
  check("Linear: the same value as the launched env is a 200, not a 409",
    linearSame.status === 200 && linearSame.json?.ok === true, detail({ status: linearSame.status, body: linearSame.json }));
  const gmailSame = await post(GMAIL_CONNECT, { clientId: GMAIL_ID_TWO, clientSecret: GMAIL_SECRET_ENV });
  check("Gmail: the same secret as the launched env is a 200 and stores the new id",
    gmailSame.status === 200 && connected(entryShape("google.clientId", GMAIL_ID_TWO)),
    detail({ status: gmailSame.status, body: gmailSame.json }));
  const slackSame = await post(SLACK_CONNECT, { appToken: SLACK_APP_ENV });
  check("Slack: the same app token as the launched env is a 200",
    slackSame.status === 200 && slackSame.json?.ok === true, detail({ status: slackSame.status, body: slackSame.json }));
  check("secrets.json ends 0600 with nothing left beside it",
    modeOf(harness.secretsFile) === 0o600 && strays().length === 0, detail({ strays: strays() }));

  // --- no fake value in any output, response or other state file -------------------
  const leaks = [];
  if (harness.logs().includes(MARKER)) leaks.push("server output");
  for (const { where, text } of bodies) if (text.includes(MARKER)) leaks.push(`${where} response`);
  const holdsMarker = (file) => {
    try {
      return fs.readFileSync(file).includes(MARKER);
    } catch {
      return false; // a temp file the server renamed away meanwhile
    }
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && file !== harness.secretsFile && holdsMarker(file)) leaks.push(path.relative(harness.stateDir, file));
    }
  };
  walk(harness.stateDir);
  check("no server output, response or state file other than secrets.json carries a fake credential",
    leaks.length === 0, leaks.join(", "));
} catch (error) {
  check("probe ran to completion", false, scrub(error.stack || error.message));
} finally {
  await harness?.shutdown();
  await fake.close();
}

check("the checkout's .env.local keeps its sha256 and mtime (or stays absent)",
  sameFingerprint(checkoutBefore, fingerprint(checkoutEnvLocal)), checkoutBefore ? "present" : "absent");
check("the fixture env file keeps its sha256 and mtime", sameFingerprint(fixtureBefore, fingerprint(fixtureEnv)));

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-notif-secrets-connect");
