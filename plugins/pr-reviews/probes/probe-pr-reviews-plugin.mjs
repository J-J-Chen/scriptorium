#!/usr/bin/env node
// probe-pr-reviews-plugin.mjs — PURE unit for the pr-reviews plugin's wiring
// (phase 3 increment 3.15): the manifest's enable surface and its guard
// (config.js's old prReviewsEnabled wall: an isolated =1 also needs the
// probes' gh seam, integrations.prReviews.ghPath), ghPathFor, the legacy
// checkout roots, the hibernate seam, and register(ctx) over a fake ctx: the
// routes (postJson exactly for the four click routes), the body-error mapper,
// the 'reviews' source and its floor connector, the review ownership and
// activity hooks, one afterTerminalsRestored hook and one onStop, and the
// Codex permission row; the four click routes hand the service the request's
// userAction (pr-review-routes.js click); the HTTP kit's envelope (4.5b): a
// PrReviewError keeps its status, code, message and extras, any other throw
// is 500 internal whatever status it carried, restore's own JSON gate keeps
// unsupported-media-type, the mapper's 400 keeps its text; then startAndClaim's
// start-then-claim with its logged failures; the manifest's client and styles
// (3.16): the client entry, its markup.js and styles.css exist, the client is
// just its entry since 4.28b (the Reviews FE moved into client/legacy/) and the
// client's own files import no public/js module outside core/. The probe never
// runs the real boot hook (start() would poll gh).
// A fixture dir only; no server, no spawn, no git, no network. (Listed in the
// manifest's probes.unit.)
import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { stateFileRow } from "../../../plugin-sdk.js";
import { checkoutRoots, ghPathFor, hibernateTimings, register, startAndClaim } from "../server/index.js";
import { registerPrReviewRoutes } from "../server/pr-review-routes.js";
import { PrReviewError } from "../server/pr-review-service.js";
import manifest from "../manifest.js";

const fixtureRoot = tmpDir("pr-reviews-plugin-probe", { reap: true });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- manifest.js: the enable surface and the guard ----------------------------

check("manifest: default off, enabled by its Phase 2 row and the legacy =1, on macOS and Linux, order 95",
  manifest.id === "pr-reviews" && manifest.title === "Reviews" && manifest.order === 95 && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.prReviews.enabled" &&
    same(manifest.enableAliases, [{ env: "REPORT_VIEWER_PR_REVIEWS", when: "1" }]) &&
    same(manifest.platforms, ["darwin", "linux"]),
  JSON.stringify(manifest));
check("manifest: owns /api/pr-reviews, keeps pr-reviews.json and pr-reviews/, boots after the terminal restore",
  same(manifest.routePrefixes, ["/api/pr-reviews"]) && same(manifest.stateFiles, ["pr-reviews.json", "pr-reviews"]) &&
    manifest.boot === "afterTerminalsRestored" && same(manifest.optional, { tools: ["gh"] }),
  JSON.stringify({ routePrefixes: manifest.routePrefixes, stateFiles: manifest.stateFiles, boot: manifest.boot }));
// scripts/probe-pr-reviews-facade.mjs's inline manifest mirrors this field.
check("manifest: notifications declares the 'reviews' DND bell (the facade probe's inline literal)",
  same(manifest.notifications, { sources: [{ id: "reviews", dndBell: true }] }), JSON.stringify(manifest.notifications));
check("manifest: the unit probes listed; probe.env turns it on through the =1 and seams that are no binary",
  same(manifest.probes, { unit: ["pr-review-store", "pr-review-checkout", "pr-review-agent-settings", "pr-review-queue", "pr-reviews-plugin"] }) &&
    same(manifest.probe?.env, { REPORT_VIEWER_PR_REVIEWS: "1", REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null", REPORT_VIEWER_REAL_CODEX: "/dev/null" }),
  JSON.stringify({ probes: manifest.probes, probe: manifest.probe }));
check("manifest: its client (3.16) is just its entry (4.28b: the Reviews FE is its client/legacy/), styles.css, no entries",
  same(manifest.client, { entry: "client/index.js" }) &&
    manifest.styles === "styles.css" && manifest.entries === undefined,
  JSON.stringify({ client: manifest.client, styles: manifest.styles }));
{
  // The client's own files import no public/js module outside core/ (the
  // legacy tree's are its fe-legacy-imports.json budget: probe-fe-layering (j)).
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "..");
  const pluginDir = path.join(repo, "plugins", "pr-reviews");
  check("manifest: client/index.js, client/markup.js and styles.css exist",
    ["client/index.js", "client/markup.js", "styles.css"].every((file) => fs.existsSync(path.join(pluginDir, file))));
  const clientDir = path.join(pluginDir, "client");
  const imported = new Set(fs.readdirSync(clientDir).filter((name) => name.endsWith(".js"))
    .flatMap((name) => [...fs.readFileSync(path.join(clientDir, name), "utf8").matchAll(/from\s+"(\/js\/[^"]+)"/g)].map((m) => m[1]))
    .filter((url) => !url.startsWith("/js/core/")));
  check("client: its own files import no public/js module outside core/",
    imported.size === 0, JSON.stringify([...imported]));
}
check("state-files: the pr-reviews row the store loads through still exists", Boolean(stateFileRow("pr-reviews")));

// The guard's ctx: the host's {config, isPrimary, ...}; only the ghPath row matters.
const guardCtx = (isPrimary, rows = {}) => ({ isPrimary, config: { value: (key) => rows[key] } });
const GH_ROW = "integrations.prReviews.ghPath";
for (const [label, isPrimary, rows, ok] of [
  ["the primary, no gh seam", true, {}, true],
  ["the primary, with the seam", true, { [GH_ROW]: "/tmp/fx-gh" }, true],
  ["an isolated instance, the seam", false, { [GH_ROW]: "/tmp/fx-gh" }, true],
  ["an isolated instance, no seam", false, {}, false],
  ["an isolated instance, a blank seam", false, { [GH_ROW]: "" }, false],
  ["an isolated instance, an undefined seam", false, { [GH_ROW]: undefined }, false],
]) {
  const answer = manifest.guard(guardCtx(isPrimary, rows));
  check(`guard: ${label} -> ${ok ? "ok" : "refused"}`,
    answer?.ok === ok && (ok || /^an isolated instance polls GitHub only through its _GH probe seam$/.test(answer.reason)), JSON.stringify(answer));
}

// --- ghPathFor, checkoutRoots, hibernateTimings ----------------------------------

const ghCtx = (row, located) => ({
  config: { value: (key) => (key === GH_ROW ? row : undefined) },
  caps: { tool: (name) => (name === "gh" && located !== undefined ? { path: located } : null) },
});
check("ghPathFor: an explicit value wins verbatim (relative or absolute), even over a located gh",
  ghPathFor(ghCtx("fixtures/gh", "/opt/fx/bin/gh")) === "fixtures/gh" && ghPathFor(ghCtx("/tmp/fx-gh", "/opt/fx/bin/gh")) === "/tmp/fx-gh");
check("ghPathFor: unset, the gh capabilities located; else a bare gh",
  ghPathFor(ghCtx(undefined, "/opt/fx/bin/gh")) === "/opt/fx/bin/gh" && ghPathFor(ghCtx("", "/opt/fx/bin/gh")) === "/opt/fx/bin/gh" &&
    ghPathFor(ghCtx(undefined, undefined)) === "gh" && ghPathFor(ghCtx(undefined, "")) === "gh");

const stateDir = path.join(fixtureRoot, "state");
fs.mkdirSync(path.join(stateDir, "pr-reviews"), { recursive: true });
fs.mkdirSync(path.join(stateDir, "pr-reviews-old"));
fs.mkdirSync(path.join(stateDir, "other"));
fs.writeFileSync(path.join(stateDir, "pr-reviews-x"), "a file, not a root");
const roots = checkoutRoots(stateDir, path.join(stateDir, "pr-reviews"));
check("checkoutRoots: the plugin's root first, then every STATE_DIR/pr-reviews* directory (never a file)",
  same([...roots].sort(), [path.join(stateDir, "pr-reviews", "checkouts"), path.join(stateDir, "pr-reviews-old", "checkouts")].sort()) &&
    roots[0] === path.join(stateDir, "pr-reviews", "checkouts"), JSON.stringify(roots));
check("checkoutRoots: no state dir yet reads the default root alone",
  same(checkoutRoots(path.join(fixtureRoot, "missing"), "/fx/pr-reviews"), ["/fx/pr-reviews/checkouts"]));
check("hibernateTimings: 400 -> quiet 400, sweep 100; 2000 -> sweep 500; unset -> the service's defaults",
  same(hibernateTimings(400), { hibernateQuietMs: 400, hibernateSweepMs: 100 }) &&
    same(hibernateTimings(2000), { hibernateQuietMs: 2000, hibernateSweepMs: 500 }) &&
    same(hibernateTimings(undefined), {}) && same(hibernateTimings(null), {}));

// --- register(ctx) over a fake ctx ------------------------------------------------

const CONTRACT_ROUTES = [
  "GET /api/pr-reviews", "POST /api/pr-reviews/refresh", "PATCH /api/pr-reviews/settings", "POST /api/pr-reviews/runs",
  "GET /api/pr-reviews/runs/:id", "POST /api/pr-reviews/runs/:id/send", "POST /api/pr-reviews/runs/:id/restart",
  "POST /api/pr-reviews/runs/:id/resume", "POST /api/pr-reviews/runs/:id/restore", "POST /api/pr-reviews/runs/:id/close",
  "POST /api/pr-reviews/runs/:id/ack", "POST /api/pr-reviews/skip", "POST /api/pr-reviews/ignore",
  "GET /api/pr-reviews/cleanup-checkouts", "POST /api/pr-reviews/cleanup-checkouts",
];
const CLICK_ROUTES = ["POST /api/pr-reviews/runs", "POST /api/pr-reviews/runs/:id/send", "POST /api/pr-reviews/runs/:id/restart",
  "POST /api/pr-reviews/runs/:id/resume"];

function fakeCtx({ rows = {}, dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const seen = {
    routes: [], postJson: [], bodyErrors: [], sources: [], connectors: [], owners: [], activity: [], hooks: [], stops: [], ingests: [],
  };
  const route = (method, json = false) => (routePath, ...handlers) => {
    seen.routes.push({ key: `${method} ${routePath}`, handler: handlers.at(-1) });
    if (json) seen.postJson.push(`${method} ${routePath}`);
  };
  const ctx = {
    config: { value: (key) => rows[key] },
    caps: { tool: (name) => (name === "codex" ? { path: "/nonexistent/fx-codex" } : name === "gh" ? { path: "/nonexistent/fx-gh" } : null) },
    services: {
      get: (name) => ({
        "core.stateDir": dir,
        "core.assertPathAllowed": (value) => value,
        "core.terminalPath": "/usr/bin:/bin",
        "core.stateProblems": () => {},
      })[name],
    },
    statePath: (name) => path.join(dir, name),
    logger: { info() {}, warn() {}, error() {} },
    router: { get: route("GET"), post: route("POST"), patch: route("PATCH"), postJson: route("POST", true) },
    bodyErrors: { register: (match, map) => seen.bodyErrors.push({ match, map }) },
    notifications: {
      registerSource: (source) => seen.sources.push(source),
      registerConnector: (connector) => (seen.connectors.push(connector), true),
      ingest: (source, partials) => (seen.ingests.push([source, partials]), partials),
      resolve() {},
      dndState: () => null,
    },
    terminals: {
      reserveId() { throw new Error("never reached in this probe"); },
      get: () => null, spawn: async () => null, close: async () => false, write: () => false, readFrame: async () => null,
      processState: () => null, resumeAgent: async () => ({ ok: false }), canHibernate: () => false, hibernate: () => false,
      restore: () => false, liveCwds: () => new Map(),
    },
    reviewOwners: {
      register: (fn) => seen.owners.push(fn),
      onActivity: (fn) => seen.activity.push(fn),
      claim: () => ({ stamped: 0, hotDropped: false }),
    },
    lifecycle: {
      on: (phase, fn) => seen.hooks.push([phase, fn]),
      onStop: (fn) => seen.stops.push(fn),
    },
  };
  return { ctx, seen };
}

// Enough of express's req/res for the kit's route(), sendError and jsonOnly.
function fakeRes() {
  const res = { statusCode: 0, body: null, headers: {}, headersSent: false, destroyed: false, writableEnded: false };
  const sent = () => ((res.headersSent = true), (res.writableEnded = true), res);
  res.set = (name, value) => ((res.headers[name] = value), res);
  res.setHeader = (name, value) => {
    res.headers[name] = value;
  };
  res.once = () => res;
  res.removeListener = () => res;
  res.status = (code) => ((res.statusCode = code), res);
  res.json = (body) => ((res.body = body), sent());
  res.end = (text) => ((res.body = JSON.parse(text)), sent());
  return res;
}
const fakeReq = (fields) => ({ once() {}, removeListener() {}, ...fields });

{
  const { ctx, seen } = fakeCtx({ dir: path.join(fixtureRoot, "reg-a"), rows: { "reviews.testHibernateMs": 400 } });
  register(ctx);
  const keys = seen.routes.map((entry) => entry.key);
  check("register: the 15 contract routes, each once", same([...keys].sort(), [...CONTRACT_ROUTES].sort()), JSON.stringify(keys));
  check("register: postJson exactly for runs, send, restart and resume (restore keeps its own 415)",
    same([...seen.postJson].sort(), [...CLICK_ROUTES].sort()), JSON.stringify(seen.postJson));
  check("register: one body-error mapper on /api/pr-reviews", seen.bodyErrors.length === 1 && seen.bodyErrors[0].match === "/api/pr-reviews");
  const parse = fakeRes();
  seen.bodyErrors[0].map(Object.assign(new SyntaxError("bad"), { type: "entity.parse.failed" }), {}, parse);
  const big = fakeRes();
  seen.bodyErrors[0].map({ type: "entity.too.large" }, {}, big);
  const other = fakeRes();
  seen.bodyErrors[0].map(new Error("something else"), {}, other);
  check("register: the mapper answers a parse error 400 invalid-request (no-store), a too-large body too, and nothing to another error",
    parse.statusCode === 400 && parse.body?.code === "invalid-request" && parse.headers["Cache-Control"] === "no-store" &&
      big.statusCode === 400 && big.body?.error === "The request is too large." && other.statusCode === 0 && other.body === null,
    JSON.stringify({ parse: parse.body, big: big.body, other: other.statusCode }));
  check("register: the mapper's 400s are the envelope, their code and text kept (4.5b)",
    same(parse.body, { ok: false, code: "invalid-request", error: "The request body is not valid JSON." }) &&
      same(big.body, { ok: false, code: "invalid-request", error: "The request is too large." }),
    JSON.stringify({ parse: parse.body, big: big.body }));
  check("register: the 'reviews' source with its DND bell", same(seen.sources, [{ id: "reviews", dndBell: true }]), JSON.stringify(seen.sources));
  const connector = seen.connectors[0];
  check("register: one 'reviews' connector, reconciled every 30 s, healthy",
    seen.connectors.length === 1 && connector.source === "reviews" && connector.reconcileIntervalMs === 30000 &&
      connector.health()?.state === "connected");
  check("register: its reconcile offers nothing before the service knows an account", same(await connector.reconcile(), []));
  check("register: reviewOwners.register and onActivity once each; the owner claims no unknown terminal",
    seen.owners.length === 1 && seen.activity.length === 1 && seen.owners[0]("00000000-0000-4000-8000-000000000000") === false);
  check("register: one afterTerminalsRestored hook and one onStop (the hook is not run here: start() polls gh)",
    seen.hooks.length === 1 && seen.hooks[0][0] === "afterTerminalsRestored" && seen.stops.length === 1);
  const get = seen.routes.find((entry) => entry.key === "GET /api/pr-reviews").handler;
  const snap = fakeRes();
  await get(fakeReq({ method: "GET", path: "/api/pr-reviews" }), snap);
  check("register: GET /api/pr-reviews answers 200 enabled:true (the plugin is on), sandboxed Codex by default",
    snap.statusCode === 200 && snap.body?.enabled === true && snap.body?.agent?.access === "workspace-write" && snap.body.agent.approvals === "on-request",
    JSON.stringify({ status: snap.statusCode, agent: snap.body?.agent }));
  seen.stops[0]();
}
for (const [bypass, access] of [[true, "full"], [false, "workspace-write"], [undefined, "workspace-write"], ["1", "workspace-write"]]) {
  const { ctx, seen } = fakeCtx({ dir: path.join(fixtureRoot, `reg-${String(bypass)}`), rows: { "agents.reviewsCodexBypass": bypass } });
  register(ctx);
  const res = fakeRes();
  await seen.routes.find((entry) => entry.key === "GET /api/pr-reviews").handler(fakeReq({ method: "GET", path: "/api/pr-reviews" }), res);
  check(`register: agents.reviewsCodexBypass ${JSON.stringify(bypass)} -> ${access === "full" ? "bypass" : "sandbox"}`,
    res.body?.agent?.access === access, JSON.stringify(res.body?.agent));
  seen.stops[0]();
}

// --- the click routes thread req.userAction --------------------------------------

// Each of the four click routes over a fake service: the userAction the host
// minted on the request reaches the service method (Resume's is pinned nowhere
// else: a real server's resume only answers 409 not-resumable before the token).
{
  const handlers = new Map();
  const record = (method) => (routePath, ...fns) => handlers.set(`${method} ${routePath}`, fns.at(-1));
  const fakeRouter = { get: record("GET"), post: record("POST"), patch: record("PATCH"), postJson: record("POST") };
  const got = {};
  const service = {};
  for (const name of ["startRun", "sendRun", "restartRun", "resumeRun"]) {
    service[name] = (...args) => ((got[name] = args.at(-1)), { status: 202, body: {} });
  }
  registerPrReviewRoutes(fakeRouter, { service, bodyErrors: { register() {} } });
  const SENTINEL = Object.freeze({ click: "fixture" });
  const methodOf = {
    "POST /api/pr-reviews/runs": "startRun", "POST /api/pr-reviews/runs/:id/send": "sendRun",
    "POST /api/pr-reviews/runs/:id/restart": "restartRun", "POST /api/pr-reviews/runs/:id/resume": "resumeRun",
  };
  for (const key of CLICK_ROUTES) {
    const res = fakeRes();
    await handlers.get(key)(fakeReq({ method: "POST", path: key.slice(5), params: { id: "x" }, body: { clientRequestId: "r" }, get: () => undefined,
      userAction: SENTINEL }), res);
    check(`click route: ${key} hands ${methodOf[key]} the request's userAction`,
      res.statusCode === 202 && got[methodOf[key]]?.userAction === SENTINEL, JSON.stringify({ status: res.statusCode, body: res.body }));
  }
}

// --- the HTTP kit's envelope (4.5b) --------------------------------------------------

// route() over a fake service that throws: a PrReviewError answers its own
// status, code, message and contract extras (nothing else); any other throw is
// 500 internal even when it carries a status (as before the kit); restore's
// JSON gate comes first and keeps its 415 code; a 202 {status, body} passes.
{
  const handlers = new Map();
  const record = (method) => (routePath, ...fns) => handlers.set(`${method} ${routePath}`, fns);
  const fakeRouter = { get: record("GET"), post: record("POST"), patch: record("PATCH"), postJson: record("POST") };
  const service = {
    snapshot() {
      throw Object.assign(new Error("fixture: a status-carrying throw (expected in this probe's log)"), { status: 403, code: "forbidden" });
    },
    updateSettings() {
      throw new PrReviewError(400, "invalid-settings", { field: "prompt", message: "Keep it on one line." });
    },
    startRun() {
      throw new PrReviewError(409, "concurrency-limit", { limit: 4, stray: "never sent" });
    },
    getRun() {
      throw new PrReviewError(404, "not-found");
    },
    restoreRun: () => ({ status: 202, body: { run: null } }),
  };
  registerPrReviewRoutes(fakeRouter, { service, bodyErrors: { register() {} } });
  const call = async (key, fields = {}) => {
    const res = fakeRes();
    const [method, routePath] = key.split(" ");
    await handlers.get(key).at(-1)(fakeReq({ method, path: routePath, params: { id: "x" }, body: {}, get: () => undefined, ...fields }), res);
    return res;
  };
  const settings = await call("PATCH /api/pr-reviews/settings");
  const limit = await call("POST /api/pr-reviews/runs");
  const missing = await call("GET /api/pr-reviews/runs/:id");
  check("envelope: a PrReviewError answers its status, code and message, ok:false, its contract extra and no other field, no-store",
    settings.statusCode === 400 && same(settings.body, { ok: false, code: "invalid-settings", error: "Keep it on one line.", field: "prompt" }) &&
      limit.statusCode === 409 && same(limit.body, { ok: false, code: "concurrency-limit", error: "Four reviews are already running. Wait for one to finish.", limit: 4 }) &&
      missing.statusCode === 404 && same(missing.body, { ok: false, code: "not-found", error: "That review was not found." }) &&
      [settings, limit, missing].every((res) => res.headers["Cache-Control"] === "no-store"),
    JSON.stringify({ settings: [settings.statusCode, settings.body], limit: [limit.statusCode, limit.body], missing: [missing.statusCode, missing.body] }));
  const thrown = await call("GET /api/pr-reviews");
  check("envelope: any other throw is 500 internal, \"Unexpected server error.\", even one carrying a 403",
    thrown.statusCode === 500 && same(thrown.body, { ok: false, code: "internal", error: "Unexpected server error." }),
    JSON.stringify({ status: thrown.statusCode, body: thrown.body }));
  const restore = handlers.get("POST /api/pr-reviews/runs/:id/restore");
  const passed = [];
  const plain = fakeRes();
  restore[0](fakeReq({ is: () => false, headers: { "content-type": "text/plain" } }), plain, () => passed.push("text/plain"));
  const asJson = fakeRes();
  restore[0](fakeReq({ is: () => "application/json", headers: { "content-type": "application/json" } }), asJson, () => passed.push("json"));
  check("envelope: restore's JSON gate runs first and answers text/plain 415 unsupported-media-type with its text; JSON passes",
    restore.length === 2 && restore[0][Symbol.for("scriptorium.http.jsonGate")] === true && plain.statusCode === 415 &&
      same(plain.body, { ok: false, error: "Send the request as JSON.", code: "unsupported-media-type" }) && same(passed, ["json"]) &&
      asJson.statusCode === 0,
    JSON.stringify({ stack: restore.length, status: plain.statusCode, body: plain.body, passed }));
  const restored = await call("POST /api/pr-reviews/runs/:id/restore");
  check("envelope: a handler's {status, body} answers as before (202 {run})", restored.statusCode === 202 && same(restored.body, { run: null }),
    JSON.stringify({ status: restored.statusCode, body: restored.body }));
}

// --- startAndClaim ------------------------------------------------------------------

{
  const logged = [];
  const logger = { error: (...args) => logged.push(args.join(" ")) };
  const claims = [];
  const owners = (fn) => ({ claim: (ids) => (claims.push([...ids]), fn ? fn(ids) : { stamped: ids.length, hotDropped: false }) });
  const threw = startAndClaim({ service: { start() { throw new Error("boom"); } }, reviewOwners: owners(), logger });
  check("startAndClaim: a throwing start logs once and returns null (no claim)",
    threw === null && logged.length === 1 && /^Reviews start failed: boom$/.test(logged[0]) && claims.length === 0, JSON.stringify(logged));
  const empty = startAndClaim({ service: { start: () => ({ reviewTerminalIds: [] }) }, reviewOwners: owners(), logger });
  const nothing = startAndClaim({ service: { start: () => undefined }, reviewOwners: owners(), logger });
  check("startAndClaim: no ids, no claim", empty === null && nothing === null && claims.length === 0);
  const result = startAndClaim({ service: { start: () => ({ reviewTerminalIds: ["t-1", "t-2"] }) }, reviewOwners: owners(), logger });
  check("startAndClaim: ids -> one claim(ids), core's result back",
    same(claims, [["t-1", "t-2"]]) && same(result, { stamped: 2, hotDropped: false }), JSON.stringify({ claims, result }));
  logged.length = 0;
  const failed = startAndClaim({
    service: { start: () => ({ reviewTerminalIds: ["t-3"] }) },
    reviewOwners: owners(() => { throw new Error("claim broke"); }),
    logger,
  });
  check("startAndClaim: a throwing claim logs and returns null", failed === null && logged.length === 1 && /^Reviews migration failed: claim broke$/.test(logged[0]),
    JSON.stringify(logged));
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-pr-reviews-plugin");
