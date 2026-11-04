// The route walk (phase 5 increment 5.5; docs/agents/api-auth.md "The trust
// wall"): one probe server (test/helpers/probe-server.mjs: bootProbeServer,
// the API token enforced, the WAKE task routes and the requests console on
// (no handler of its runs: every request below is refused before one, and its
// boot sweep is scoped to the state dir's worktrees), HOME a temp dir, one
// empty env file) and every HTTP route and upgrade path GET /api/_test/routes
// records (4.5a; its `upgrades`, 5.5). A route's `:param` is a fixture value,
// except the hook routes', which name a live terminal. Per route:
//   - Host: 127.0.0.1, localhost and [::1] on the port pass the Host check
//     (sent with Sec-Fetch-Site cross-site, the wall's next refusal, so no
//     handler runs: 403, never 421); the right host on another port and a
//     foreign host get 421.
//   - Sec-Fetch-Site same-site (another localhost port) gets 403 on every
//     method; a mutating route also refuses a foreign Origin and `Origin:
//     null` (403).
//   - No token gets 401 (the two exempt routes aside: Google's OAuth redirect
//     and the browser's CSP reports, which skip Origin and Sec-Fetch-Site too).
//   - Malformed JSON to a mutating route gets the global handler's 400
//     envelope (express.json runs before routing, so no handler runs; a
//     plugin route that is not served, or a feature stub, answers the host's
//     503 stub instead), and text/plain to a JSON-gated one gets 415 in the
//     envelope.
// The hook routes (POST /api/terminals/:id/signal, every signal type, and
// /claude-accounts when its plugin is in the tree) reach their handler with
// no Origin and the token, as the curl shims send them: never 401, 403 or
// 421, and the handler's own JSON (a plain shell's outcome signal is its 503
// agent_state_unavailable, which keeps the shim's write-ahead record). Every upgrade path refuses a
// foreign or `null` Origin, Sec-Fetch-Site cross-site and a missing token; a
// literal core path with the token and no Origin is accepted (101).
// Coverage: test/route-coverage.json lists the routes no behaviour suite
// (test/integration/*.test.mjs, its `const COVERS = [...]` line) tests yet. A
// route neither covered nor listed fails, and so does a listed route a suite
// now covers, or a COVERS entry no route matches: the list only shrinks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../scripts/probe-lib.mjs";
import { FOREIGN_ORIGIN, bootTestServer, isEnvelope } from "../helpers/probe-server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SEAM = "/api/_test/routes";
const COVERAGE_FILE = "test/route-coverage.json";
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
// api-token.js EXEMPT, http-trust.js's NAVIGATE_ALLOWLIST and BROWSER_REPORT_ROUTES.
const TOKEN_EXEMPT = new Set(["GET /api/gmail/oauth/callback", "POST /api/csp-report"]);
const BROWSER_REPORT = "POST /api/csp-report";
const HOOK_ROUTES = new Set(["POST /api/terminals/:id/signal", "POST /api/terminals/:id/claude-accounts"]);
// Every `type` the /signal route reads (server.js), plus its default.
const SIGNAL_TYPES = [
  "done", "stop", "legacy-done", "agent-turn-complete", "claude-notification", "claude-session-start", "claude-stop-failure",
  "claude-submit", "codex-legacy-notify", "codex-session-start", "codex-stop", "cursor-session-start", "cursor-stop",
  "cursor-submit", "resume-exited",
];
const MALFORMED = '{"zq-route-walk": ';

const fixtureRoot = tmpDir("route-walk", { reap: true });
const emptyEnv = path.join(fixtureRoot, "empty.env");
fs.writeFileSync(emptyEnv, "");
fs.mkdirSync(path.join(fixtureRoot, "home"));
const server = await bootTestServer({
  env: { REPORT_VIEWER_ENV_FILES: emptyEnv, HOME: path.join(fixtureRoot, "home"), REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_REQUESTS: "1", REPORT_VIEWER_REQUESTS_REAP_MS: "0" },
});
after(() => server.shutdown());

const table = (await server.request("GET", SEAM)).json;
const routes = table?.routes ?? [];
const upgrades = table?.upgrades ?? [];
const keyOf = (row) => `${row.method} ${row.path}`;

// A live terminal for the hook routes (a plain shell in a workspace's home).
const created = await server.request("POST", "/api/workspaces/create", { json: { name: "route-walk" } });
const workspaceId = created.json?.workspace?.id;
const opened = await server.request("POST", "/api/terminals", {
  json: { workspaceId, terminalTarget: { type: "home" }, cols: 80, rows: 24 },
});
const terminalId = opened.json?.terminal?.id;

const concrete = (row) => row.path.replace(/:([A-Za-z_]+)\??/g, (_m, name) => (name === "id" && HOOK_ROUTES.has(keyOf(row)) ? terminalId : `zq-${name}`));

test("the seam lists every route and upgrade path, and the hook routes have a live terminal", () => {
  assert.ok(routes.length >= 100, `${routes.length} routes`);
  for (const p of ["/api/events/socket", "/api/workspaces/socket", "/api/terminals/:id/socket"]) {
    assert.ok(upgrades.some((u) => u.path === p), `upgrades lists ${p}: ${JSON.stringify(upgrades)}`);
  }
  assert.equal(created.status, 200, created.text);
  assert.equal(opened.status, 201, opened.text);
  assert.ok(terminalId, "a terminal id");
});

for (const row of routes) {
  const key = keyOf(row);
  test(`the trust wall and the token: ${key}${row.plugin ? ` (${row.plugin})` : ""}`, async () => {
    const url = concrete(row);
    const problems = [];
    const expect = async (what, status, options) => {
      const res = await server.request(row.method, url, options);
      if (res.status !== status) problems.push(`${what}: ${res.status}, want ${status}`);
      return res;
    };
    const browserReport = key === BROWSER_REPORT;
    // Host passes for each loopback name (the wall's next check answers);
    // a wrong port or a foreign host is 421.
    for (const hostname of ["127.0.0.1", "localhost", "[::1]"]) {
      const res = await server.request(row.method, url, { token: false, headers: { host: `${hostname}:${server.port}`, "sec-fetch-site": "cross-site" } });
      if (browserReport ? res.status === 421 : res.status !== 403) problems.push(`Host ${hostname}: ${res.status}`);
    }
    await expect("Host on another port", 421, { token: false, headers: { host: `127.0.0.1:${server.port + 1}` } });
    await expect("a foreign Host", 421, { token: false, headers: { host: `evil.example:${server.port}` } });
    if (!browserReport) {
      await expect("Sec-Fetch-Site same-site", 403, { headers: { "sec-fetch-site": "same-site" } });
      if (!SAFE.has(row.method)) {
        await expect("a foreign Origin", 403, { headers: { origin: FOREIGN_ORIGIN } });
        await expect("Origin: null", 403, { headers: { origin: "null" } });
      }
    }
    if (!TOKEN_EXEMPT.has(key)) await expect("no token", 401, { token: false });
    if (!SAFE.has(row.method) && !browserReport) {
      const stub = Boolean(row.featureStub) || (row.plugin && row.served === false);
      const res = await expect("malformed JSON", stub ? 503 : 400, { body: MALFORMED, headers: { "content-type": "application/json" } });
      const shaped = stub ? res.json?.ok === false && typeof res.json.code === "string" : isEnvelope(res.json);
      if (!shaped || res.text.includes("zq-route-walk")) problems.push(`malformed JSON: not the ${stub ? "stub" : "envelope"}, or the body echoed: ${res.text.slice(0, 160)}`);
    }
    if (row.jsonOnly) {
      const res = await expect("text/plain to a JSON-only route", 415, { body: "{}", headers: { "content-type": "text/plain" } });
      if (!isEnvelope(res.json)) problems.push(`415 outside the envelope: ${res.text.slice(0, 160)}`);
    }
    assert.deepEqual(problems, []);
  });
}

test("the hook routes reach their handler for every signal type with no Origin and the token, as the curl shims send them", async () => {
  const problems = [];
  const reached = (what, res) => {
    if ([401, 403, 415, 421].includes(res.status) || typeof res.json?.ok !== "boolean") problems.push(`${what}: ${res.status} ${res.text.slice(0, 120)}`);
  };
  for (const type of SIGNAL_TYPES) reached(type, await server.request("POST", `/api/terminals/${terminalId}/signal?type=${type}`, { json: {} }));
  if (routes.some((row) => keyOf(row) === "POST /api/terminals/:id/claude-accounts")) {
    reached("claude-accounts", await server.request("POST", `/api/terminals/${terminalId}/claude-accounts`, { json: {} }));
  }
  assert.deepEqual(problems, []);
});

for (const { path: upgradePath, plugin } of upgrades) {
  test(`the upgrade wall: ${upgradePath}${plugin ? ` (${plugin})` : ""}`, async () => {
    const url = upgradePath.replace(/:([A-Za-z_]+)/g, (_m, name) => (name === "id" ? terminalId : `zq-${name}`));
    const problems = [];
    for (const [what, options, status] of [
      ["a foreign Origin", { headers: { origin: FOREIGN_ORIGIN } }, 403],
      ["Origin: null", { headers: { origin: "null" } }, 403],
      ["Sec-Fetch-Site cross-site", { headers: { "sec-fetch-site": "cross-site" } }, 403],
      ["a foreign Host", { headers: { host: `evil.example:${server.port}` } }, 421],
      ["no token", { token: false }, 401],
    ]) {
      const res = await server.upgrade(url, options);
      if (res.status !== status) problems.push(`${what}: ${res.status}${res.error ? ` (${res.error})` : ""}, want ${status}`);
    }
    if (!plugin && !upgradePath.includes(":")) {
      const res = await server.upgrade(url);
      if (res.status !== 101) problems.push(`the token and no Origin: ${res.status}, want 101`);
    }
    assert.deepEqual(problems, []);
  });
}

// --- route coverage ------------------------------------------------------------
function coveredRoutes() {
  const dir = path.join(ROOT, "test", "integration");
  const covers = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".test.mjs") && f !== "routes.test.mjs")) {
    const found = /^const COVERS = (\[[^\n]*\]);$/m.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    for (const key of found ? JSON.parse(found[1]) : []) covers.set(key, file);
  }
  return covers;
}

test(`${COVERAGE_FILE}: every route is behaviour-tested or listed, and the list only shrinks`, () => {
  const listed = JSON.parse(fs.readFileSync(path.join(ROOT, COVERAGE_FILE), "utf8")).untested;
  assert.ok(Array.isArray(listed), `${COVERAGE_FILE} has an untested list`);
  const covers = coveredRoutes();
  const keys = new Set(routes.map(keyOf).filter((key) => key !== `GET ${SEAM}`));
  const neither = [...keys].filter((key) => !covers.has(key) && !listed.includes(key));
  const nowTested = listed.filter((key) => covers.has(key));
  const unknownCovers = [...covers.keys()].filter((key) => !keys.has(key));
  assert.deepEqual({ neither, nowTested, unknownCovers }, { neither: [], nowTested: [], unknownCovers: [] },
    "a new route needs a behaviour suite (its COVERS line) or a line in the list; drop a line once its route is covered");
  assert.deepEqual([...listed].sort(), listed, `${COVERAGE_FILE} stays sorted`);
});
