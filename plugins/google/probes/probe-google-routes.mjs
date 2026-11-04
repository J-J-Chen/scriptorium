// Integration probe for the google plugin's routes (phase 3 increment 3.10):
// an isolated server (probe-lib's bootProbeServer, blank credentials) that
// talks only to a loopback fake Google through the token, Gmail and Calendar
// API seams. No Chrome.
//   - boot: /api/plugins lists google on (its liveSetting), registered, with
//     no errors; the settings PATCH refuses its env-only row.
//   - not configured: GET /api/gmail/notifications and /api/gcal/events answer
//     their pre-3.10 shapes; /api/gmail/open answers {ok:false} with the
//     native open off (a non-Gmail URL 400). The refusals are the HTTP kit's
//     envelope (4.5b): {ok:false, code, error} with the old status and
//     sentence (open's invalid_url and open_disabled, read and trash's
//     invalid_request, Connect's three 400s).
//   - Connect: a bad client id 400 before anything is stored; a good one is
//     stored (source connect, a 0600 secrets.json).
//   - auth/start redirects to Google with the unchanged callback URL
//     (http://localhost:<port>/api/gmail/oauth/callback) and both scopes; the
//     callback is reached as a cross-site top-level navigation (Host
//     localhost:<port>, no cookie, no token): a forged state 400, the right
//     state 200 with the refresh token stored, its replay 400, the same GET
//     without navigate 403 (the trust wall, before the plugin).
//   - the live gate (2.9b): a PATCH turning Gmail off answers its
//     notifications {disabled: true} at once; on again, it reads again.
//   - SCRIPTORIUM_GMAIL=0 and SCRIPTORIUM_GCAL=0 keep the plugin on; Connect
//     answers 409 setting-overridden (ok:false).
//   - SCRIPTORIUM_PLUGIN_GOOGLE=0: the plugin off, every /api/gmail and
//     /api/gcal route the 503 plugin_disabled stub, and Disconnect google
//     still removes its files (core's fallback).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { bootProbeServer, check, finish } from "../../../scripts/probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";

const CLIENT_ID = "000000000000-fxprobe.apps.googleusercontent.com";
const CLIENT_SECRET = "fx-google-client-secret";
const OAUTH_CODE = "fx-oauth-code";
const REFRESH_TOKEN = "fx-google-refresh-token";
const ACCESS_TOKEN = "fx-google-access-token";
const EMAIL = "ada.fixture@example.test";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const FAKES = [CLIENT_SECRET, OAUTH_CODE, REFRESH_TOKEN, ACCESS_TOKEN];

// --- the loopback fake Google -------------------------------------------------
const calls = [];
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const send = (payload, status = 200) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    calls.push({ path: url.pathname });
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code" && form.get("code") === OAUTH_CODE) {
        send({ access_token: ACCESS_TOKEN, expires_in: 3600, refresh_token: REFRESH_TOKEN, scope: `${GMAIL_SCOPE} ${GCAL_SCOPE}`, token_type: "Bearer" });
      } else if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === REFRESH_TOKEN) {
        send({ access_token: ACCESS_TOKEN, expires_in: 3600, scope: `${GMAIL_SCOPE} ${GCAL_SCOPE}`, token_type: "Bearer" });
      } else send({ error: "invalid_grant" }, 400);
      return;
    }
    const authed = req.headers.authorization === `Bearer ${ACCESS_TOKEN}`;
    if (url.pathname === "/gmail/v1/users/me/profile") return authed ? send({ emailAddress: EMAIL }) : send({ error: {} }, 401);
    if (url.pathname === "/gmail/v1/users/me/messages") return authed ? send({ messages: [], resultSizeEstimate: 0 }) : send({ error: {} }, 401);
    if (url.pathname === "/calendar/v3/users/me/calendarList") return authed ? send({ items: [] }) : send({ error: {} }, 401);
    send({ error: { message: "Not Found" } }, 404);
  });
});
await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
const FAKE_BASE = `http://127.0.0.1:${fake.address().port}`;
const SEAMS = {
  SCRIPTORIUM_GMAIL_TOKEN_BASE: FAKE_BASE,
  SCRIPTORIUM_GMAIL_API_BASE: FAKE_BASE,
  SCRIPTORIUM_GCAL_API_BASE: FAKE_BASE,
  SCRIPTORIUM_GMAIL_OPEN_NATIVE: "0",
};

// A raw request, so the Host and Sec-Fetch-* headers are exactly what is sent.
function request(port, method, urlPath, { headers = {}, json, host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const body = json === undefined ? null : JSON.stringify(json);
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: urlPath,
      headers: {
        host,
        ...(body === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        ...headers,
      },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json: parsed });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
const NAVIGATE = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const GOOGLE_ROUTES = [
  ["GET", "/api/gmail/notifications"], ["POST", "/api/gmail/notifications/read"], ["POST", "/api/gmail/notifications/trash"],
  ["POST", "/api/gmail/notifications/dismiss"], ["POST", "/api/gmail/notifications/clear"], ["POST", "/api/gmail/open"],
  ["POST", "/api/gmail/connect"], ["GET", "/api/gmail/auth/start"], ["GET", "/api/gmail/oauth/callback?state=x"],
  ["GET", "/api/gcal/events"],
];
const googleRow = async (port) => (await request(port, "GET", "/api/plugins")).json?.plugins?.find((entry) => entry.id === "google");
// A refusal in the HTTP kit's envelope (4.5b): the old status and sentence, ok
// false, the code.
const isRefusal = (answer, status, code, error) =>
  answer.status === status && answer.json?.ok === false && answer.json.code === code && answer.json.error === error;
const outputs = [];

const harness = await bootProbeServer({ env: SEAMS });
try {
  const { port } = harness;
  // --- boot ---------------------------------------------------------------------
  {
    const row = await googleRow(port);
    check("boot: /api/plugins lists google on, \"unset (live setting: the plugin gates itself)\", registered, no errors",
      row?.state === "on" && row?.reason === "unset (live setting: the plugin gates itself)" && row?.registered === true &&
        row?.health?.errors === 0,
      JSON.stringify(row));
    const patched = await request(port, "PATCH", "/api/settings", { json: { "integrations.google.enabled": false } });
    check("boot: a settings PATCH of integrations.google.enabled is refused (an env-only row), 400 setting-unknown",
      patched.status === 400 && patched.json?.code === "setting-unknown", JSON.stringify(patched.json));
  }
  // --- not configured ----------------------------------------------------------
  {
    const gmail = await request(port, "GET", "/api/gmail/notifications");
    const gcal = await request(port, "GET", "/api/gcal/events");
    outputs.push(gmail.text, gcal.text);
    check("not configured: GET /api/gmail/notifications answers 200 {configured: false, notifications: []}",
      gmail.status === 200 && gmail.json?.configured === false && Array.isArray(gmail.json?.notifications) && gmail.json.notifications.length === 0,
      gmail.text.slice(0, 300));
    check("not configured: GET /api/gcal/events answers 200 {configured: false, setup, events: []} with today's date and calendar URL",
      gcal.status === 200 && gcal.json?.configured === false && typeof gcal.json?.setup === "string" &&
        Array.isArray(gcal.json?.events) && /^\d{4}-\d{2}-\d{2}$/.test(gcal.json?.date || "") &&
        /^https:\/\/calendar\.google\.com\//.test(gcal.json?.calendarUrl || ""),
      gcal.text.slice(0, 300));
    const bad = await request(port, "POST", "/api/gmail/open", { json: { url: "https://example.invalid/" } });
    const off = await request(port, "POST", "/api/gmail/open", { json: { url: "https://mail.google.com/mail/u/0/#inbox" } });
    check("open: a non-Gmail URL 400 invalid_url; the native open off answers 200 {ok: false, code: open_disabled} (the client window.open()s)",
      isRefusal(bad, 400, "invalid_url", "Provide a mail.google.com URL.") &&
        off.status === 200 && off.json?.ok === false && off.json.code === "open_disabled" && off.json.error === "Native open disabled.",
      JSON.stringify({ bad: bad.json, off: off.json }));
    const noIds = await Promise.all(["read", "trash"].map((action) => request(port, "POST", `/api/gmail/notifications/${action}`, { json: {} })));
    check("read and trash with no message id: 400 invalid_request before anything else",
      noIds.every((answer) => isRefusal(answer, 400, "invalid_request", "Provide a message id.")),
      JSON.stringify(noIds.map((answer) => answer.json)));
    const shapes = [
      [{ clientId: CLIENT_ID }, 400, "client_secret_required", "Paste the client secret too."],
      [{ clientId: CLIENT_ID, clientSecret: "two\nlines" }, 400, "invalid_client_secret",
        "That doesn't look like a client secret (one line of printable ASCII)."],
    ];
    const answers = [];
    for (const [json, status, code, error] of shapes) {
      const answer = await request(port, "POST", "/api/gmail/connect", { json });
      answers.push({ ok: isRefusal(answer, status, code, error), body: answer.json });
    }
    check("connect: no client secret 400 client_secret_required; a two-line one 400 invalid_client_secret; nothing stored",
      answers.every((answer) => answer.ok) && !fs.existsSync(harness.secretsFile), JSON.stringify(answers));
  }
  // --- Connect and the consent flow ---------------------------------------------
  {
    const refused = await request(port, "POST", "/api/gmail/connect", { json: { clientId: "not-a-client", clientSecret: CLIENT_SECRET } });
    check("connect: a bad client id answers 400 invalid_client_id and stores nothing",
      isRefusal(refused, 400, "invalid_client_id", "That doesn't look like a Google OAuth client ID (…apps.googleusercontent.com).") &&
        !fs.existsSync(harness.secretsFile),
      JSON.stringify(refused.json));
    const stored = await request(port, "POST", "/api/gmail/connect", { json: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const secrets = fs.existsSync(harness.secretsFile) ? JSON.parse(fs.readFileSync(harness.secretsFile, "utf8")) : null;
    const mode = fs.existsSync(harness.secretsFile) ? fs.statSync(harness.secretsFile).mode & 0o777 : null;
    const entries = JSON.stringify(secrets || {});
    check("connect: a good client is stored (source connect, secrets.json 0600)",
      stored.status === 200 && stored.json?.ok === true && mode === 0o600 &&
        entries.includes(CLIENT_ID) && entries.includes("\"connect\""),
      JSON.stringify({ status: stored.status, body: stored.json, mode: mode?.toString(8) }));

    const start = await request(port, "GET", "/api/gmail/auth/start");
    const location = new URL(start.headers.location || "about:blank");
    const scopes = (location.searchParams.get("scope") || "").split(/\s+/);
    check("auth/start: redirects to Google with the unchanged callback URL and the Gmail and Calendar scopes",
      start.status === 302 && location.origin === "https://accounts.google.com" &&
        location.searchParams.get("redirect_uri") === `http://localhost:${port}/api/gmail/oauth/callback` &&
        scopes.includes(GMAIL_SCOPE) && scopes.includes(GCAL_SCOPE) && location.searchParams.get("client_id") === CLIENT_ID,
      start.headers.location);
    const state = location.searchParams.get("state") || "";
    const host = `localhost:${port}`;
    const forged = await request(port, "GET", `/api/gmail/oauth/callback?state=fx-forged&code=${OAUTH_CODE}`, { headers: NAVIGATE, host });
    const notNavigate = await request(port, "GET", `/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${OAUTH_CODE}`,
      { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }, host });
    const granted = await request(port, "GET", `/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${OAUTH_CODE}`, { headers: NAVIGATE, host });
    const replay = await request(port, "GET", `/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${OAUTH_CODE}`, { headers: NAVIGATE, host });
    outputs.push(forged.text, notNavigate.text, granted.text, replay.text);
    const afterSecrets = fs.readFileSync(harness.secretsFile, "utf8");
    check("callback (a cross-site top-level navigation to localhost:<port>, no cookie, no token): the trust wall 403s it without navigate; a forged state 400 (HTML); the right state 200 with the refresh token stored; its replay 400",
      notNavigate.status === 403 && forged.status === 400 && /html/.test(forged.headers["content-type"] || "") &&
        granted.status === 200 && granted.text.includes(`Google connected as <b>${EMAIL}</b>`) &&
        afterSecrets.includes(REFRESH_TOKEN) && replay.status === 400,
      JSON.stringify({ notNavigate: notNavigate.status, forged: forged.status, granted: granted.status, replay: replay.status }));
    const configured = await request(port, "GET", "/api/gmail/notifications?fresh=1");
    outputs.push(configured.text);
    check("connected: Gmail reads through the fake (configured, no unread)",
      configured.status === 200 && configured.json?.configured === true && Array.isArray(configured.json?.notifications) &&
        calls.some((call) => call.path === "/gmail/v1/users/me/messages"),
      configured.text.slice(0, 300));
  }
  // --- the live gate (2.9b) -------------------------------------------------------
  {
    const listReads = () => calls.filter((call) => call.path === "/gmail/v1/users/me/messages").length;
    const offPatch = await request(port, "PATCH", "/api/settings", { json: { "integrations.gmail.enabled": false } });
    const off = await request(port, "GET", "/api/gmail/notifications");
    const readsBefore = listReads();
    const onPatch = await request(port, "PATCH", "/api/settings", { json: { "integrations.gmail.enabled": true } });
    // Not ?fresh=1: only the runtime seam (INTEGRATION_RUNTIME -> google.core
    // runtime.gmail stop() and start(), each invalidating the read) makes this
    // one reach upstream inside the cache's 12 s TTL.
    const on = await request(port, "GET", "/api/gmail/notifications");
    const readsAfter = listReads();
    check("live gate: Gmail turned off answers {configured: false, disabled: true} at once; on again, the runtime seam re-reads upstream (no restart)",
      offPatch.status === 200 && off.json?.disabled === true && off.json?.configured === false &&
        onPatch.status === 200 && on.json?.configured === true && on.json?.disabled !== true && readsAfter > readsBefore,
      JSON.stringify({ off: off.json, on: on.json, readsBefore, readsAfter }));
  }

  // --- env lines pin Gmail and Calendar off ---------------------------------------
  await harness.restart({ ...SEAMS, SCRIPTORIUM_GMAIL: "0", SCRIPTORIUM_GCAL: "0" });
  {
    const port2 = harness.port;
    const row = await googleRow(port2);
    const connect = await request(port2, "POST", "/api/gmail/connect", { json: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    const gmail = await request(port2, "GET", "/api/gmail/notifications");
    check("SCRIPTORIUM_GMAIL=0 and SCRIPTORIUM_GCAL=0: the plugin stays on; Connect answers 409 setting-overridden (ok:false); Gmail reads disabled",
      row?.state === "on" && row?.registered === true && connect.status === 409 && connect.json?.code === "setting-overridden" &&
        connect.json.ok === false && typeof connect.json.error === "string" && connect.json.error !== "" && gmail.json?.disabled === true,
      JSON.stringify({ row, connect: connect.json, gmail: gmail.json }));
  }

  // --- the plugin off -------------------------------------------------------------
  await harness.stop();
  for (const name of ["gmail-notifications.json", "notifications-gcal-dnd-occurrences.json"]) {
    fs.writeFileSync(path.join(harness.stateDir, name), "{}\n");
  }
  await harness.start({ ...SEAMS, SCRIPTORIUM_PLUGIN_GOOGLE: "0" });
  {
    const port3 = harness.port;
    const row = await googleRow(port3);
    check("SCRIPTORIUM_PLUGIN_GOOGLE=0: the plugin is off and not registered",
      row?.state === "off" && row?.registered === false, JSON.stringify(row));
    const answers = [];
    for (const [method, urlPath] of GOOGLE_ROUTES) {
      const answer = await request(port3, method, urlPath, method === "POST" ? { json: {} } : {});
      answers.push(`${method} ${urlPath} ${answer.status} ${answer.json?.error?.code ?? ""}:${answer.json?.error?.plugin ?? ""}`);
    }
    check("SCRIPTORIUM_PLUGIN_GOOGLE=0: every /api/gmail and /api/gcal route answers the 503 plugin_disabled stub",
      answers.every((line) => / 503 plugin_disabled:google$/.test(line)), answers.join("; "));
    const disconnect = await request(port3, "POST", "/api/integrations/google/disconnect", { json: {} });
    const left = ["gmail-notifications.json", "notifications-gcal-dnd-occurrences.json"]
      .filter((name) => fs.existsSync(path.join(harness.stateDir, name)));
    check("SCRIPTORIUM_PLUGIN_GOOGLE=0: Disconnect google still removes the dismiss and DND occurrence ledgers (core's fallback) and records both caches",
      disconnect.status === 200 && left.length === 0 &&
        ["gmail caches", "calendar caches"].every((line) => (disconnect.json?.purged || []).includes(line)),
      JSON.stringify({ status: disconnect.status, body: disconnect.json, left }));
  }
  const leaked = FAKES.filter((value) => outputs.some((text) => text.includes(value)) || harness.logs().includes(value));
  check("no fake credential value in any answer or the server log", leaked.length === 0, `${leaked.length} leaked`);
} finally {
  await harness.shutdown();
  await new Promise((resolve) => fake.close(resolve));
}
finish("probe-google-routes");
