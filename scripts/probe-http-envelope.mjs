// probe-http-envelope.mjs: the HTTP envelope contract against live probe
// instances (phase 4 increments 4.5a/4.5b; docs/agents/api-auth.md "The HTTP
// kit").
//   node scripts/probe-http-envelope.mjs                 # core, then every listed plugin
//   node scripts/probe-http-envelope.mjs --plugin <id>   # core, then that plugin only
//
// First, with no server: every row of scripts/fixtures/http-envelope-contract.mjs
// (ROUTES and each PLUGIN_ROUTES table) is well formed, every plugin that owns
// /api paths has a table with rows and every table names a plugin of this
// tree, and the count of rows not migrated (legacyObjectError ones aside) is
// no higher than the merge-base's copy (none there: establishing).
//
// Then isolated bootProbeServer instances, one at a time (each reaped on exit,
// `pkill -f` its dir), with the WAKE task routes on, HOME a temp dir, one empty
// env file (no credentials) and the API token off (probe mode). Each reads
// GET /api/_test/routes.
//   Core: every plugin off (scripts/plugins-off-lib.mjs). Checks:
//   - the seam answers no-store; every recorded core /api route (no plugin,
//     no _test seam) has a row and every row a recorded route, with the same
//     jsonOnly; the error handlers are last at "/" with /api/settings's before;
//   - malformed JSON to each row that is not a GET, a side effect or
//     legacyBodyless answers the global handler's 400 envelope, no-store, with
//     nothing of the sent body in it (LEGACY_BODY_ERRORS keep their own fixed
//     answer); the body is one V8's parse error quotes whole, which is checked
//     first, so the "nothing of it" half can fail;
//   - each row's `invalid` body answers its status, in the envelope when the row
//     is migrated, else a legacy shape;
//   - text/plain to each JSON-gated route answers 415 in the envelope (its
//     contract row's code when it lists one, else json-required); no
//     legacyBodyless row is JSON-gated (rowProblems refuses the pair and the
//     table check compares each row's jsonOnly with its stack);
//   - every routePrefixes and legacyPaths entry of an off plugin answers the
//     host's 503 stub (the legacyObjectError shape, with the object's code and
//     a message top-level), no-store.
//   Each PLUGIN_ROUTES plugin (4.5b): that plugin alone on, through its
//   manifest's probe.env, once its boot settled. The same table, malformed,
//   invalid and text/plain checks over the routes its router records and its
//   rows. A plugin not for this platform is skipped (said, not failed); one
//   that does not come on fails.
// A side-effect or legacyBodyless row is never sent anything else.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEGACY_BODY_ERRORS, MALFORMED_BODY, MALFORMED_JSON, PLUGIN_ROUTES, PLUGIN_STUB, ROUTES, isEnvelope, isLegacyError, isPluginStub,
  pluginRowProblems, rowProblems, unmigratedCount,
} from "./fixtures/http-envelope-contract.mjs";
import { resolveBase } from "./probe-lint-ratchet.mjs";
import { loadPlugins } from "./plugins-index.mjs";
import { pluginsOff, pluginsOn } from "./plugins-off-lib.mjs";
import { bootProbeServer, check, finish, requireNeeds, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT = "scripts/fixtures/http-envelope-contract.mjs";
const SEAM = "/api/_test/routes";
const MARKER = "zq-marker";
const SETTLE_MS = 10_000;
const detail = (value) => JSON.stringify(value)?.slice(0, 600) ?? "";
const noStore = (res) => /no-store/.test(res.headers.get("cache-control") || "");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

requireNeeds(["git"]);

const argv = process.argv.slice(2);
const onlyPlugin = argv[0] === "--plugin" ? argv[1] : null;
if (argv.length && !(argv.length === 2 && onlyPlugin)) {
  console.error("usage: node scripts/probe-http-envelope.mjs [--plugin <id>]");
  process.exit(2);
}

async function request(port, pathname, { method = "GET", headers = {}, body } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, body, redirect: "manual" });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, headers: res.headers, text, json };
  } catch (error) {
    return { status: 0, headers: new Headers(), text: "", json: null, error: error.message };
  }
}

// A route's path with each :param a fictional id no state holds.
const concrete = (routePath) => routePath.replace(/:[A-Za-z_]+/g, "probe-missing");
const split = (key) => {
  const at = key.indexOf(" ");
  return { method: key.slice(0, at), routePath: key.slice(at + 1) };
};

// --- the contract on its own, and the ratchet against the merge-base -------------
function baseContract() {
  const base = resolveBase({ cwd: ROOT });
  if (!base) return { base, contract: null };
  const shown = spawnSync("git", ["show", `${base.sha}:${CONTRACT}`], { cwd: ROOT, encoding: "utf8" });
  if (shown.status !== 0) return { base, contract: null };
  const url = `data:text/javascript;base64,${Buffer.from(shown.stdout).toString("base64")}`;
  return { base, contract: import(url) };
}

async function staticChecks() {
  const problems = [...rowProblems(), ...pluginRowProblems()];
  check("every contract row is well formed, core's and each plugin's", problems.length === 0, detail(problems));
  const ownsApi = (m) => [...(m.routePrefixes ?? []), ...(m.legacyPaths ?? [])].some((p) => p === "/api" || p.startsWith("/api/"));
  const tableless = MANIFESTS.filter((m) => ownsApi(m) && !Object.keys(PLUGIN_ROUTES[m.id] ?? {}).length).map((m) => m.id);
  check("every plugin that owns /api paths has a PLUGIN_ROUTES table with rows", tableless.length === 0, detail(tableless));
  const strays = Object.keys(PLUGIN_ROUTES).filter((id) => !MANIFESTS.some((m) => m.id === id));
  check("every PLUGIN_ROUTES table names a plugin of this tree", strays.length === 0, detail(strays));
  const { base, contract } = baseContract();
  const now = unmigratedCount();
  if (!contract) {
    console.log(`  establishing: no ${CONTRACT} at the base (${base ? base.sha.slice(0, 8) : "none"}); not migrated = ${now}`);
    return;
  }
  const { ROUTES: baseRoutes, PLUGIN_ROUTES: basePlugins = {} } = await contract;
  const before = unmigratedCount(baseRoutes, basePlugins);
  // [owner, rows, the base's rows]: core's table and each plugin's.
  const tables = [["core", ROUTES, baseRoutes], ...Object.entries(PLUGIN_ROUTES).map(([id, rows]) => [id, rows, basePlugins[id] ?? {}])];
  const owned = (pick) => tables.flatMap(([owner, rows, baseRows]) =>
    Object.keys(rows).filter((key) => pick(rows[key], baseRows[key])).map((key) => `${owner}: ${key}`));
  check(`the not-migrated count does not grow (${before} at ${base.sha.slice(0, 8)}, ${base.how} -> ${now})`, now <= before,
    detail(owned((row, baseRow) => !row.migrated && !row.legacyObjectError && !(baseRow && !baseRow.migrated))));
  // A legacy object answer is exempt from that count, so no row becomes one
  // the base did not already list (an envelope route excused back to {error}).
  const newObjects = owned((row, baseRow) => row.legacyObjectError && !baseRow?.legacyObjectError);
  check("no row newly claims legacyObjectError (the base's set may only shrink)", newObjects.length === 0, detail(newObjects));
}

// --- the probe servers -------------------------------------------------------------
const MANIFESTS = (await loadPlugins(ROOT)).map((plugin) => plugin.manifest);
const OFF = pluginsOff(MANIFESTS);

async function withProbeServer(name, { env, settings }, run) {
  const fixtureRoot = tmpDir("http-envelope", { reap: true });
  const emptyEnvFile = path.join(fixtureRoot, "empty.env");
  fs.writeFileSync(emptyEnvFile, "");
  fs.mkdirSync(path.join(fixtureRoot, "home"));
  let harness = null;
  try {
    harness = await bootProbeServer({
      env: {
        ...env, REPORT_VIEWER_ENV_FILES: emptyEnvFile, HOME: path.join(fixtureRoot, "home"),
        REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_TASKS: "1",
      },
      settings,
    });
    await run(harness.port);
  } catch (error) {
    check(`probe-http-envelope ${name} leg ran to completion`, false, error.stack || error.message);
  } finally {
    await harness?.shutdown();
    spawnSync("pkill", ["-f", fixtureRoot]);
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

async function readTable(port, label) {
  const seam = await request(port, SEAM, { headers: { Accept: "application/json" } });
  const ok = seam.status === 200 && seam.json?.ok === true && Array.isArray(seam.json.routes) && Array.isArray(seam.json.middleware) && noStore(seam);
  check(`${label}: GET /api/_test/routes answers the table, no-store`, ok, detail({ status: seam.status }));
  return ok ? seam.json : null;
}

// The recorded /api routes of one owner (core: no plugin), _test seams aside,
// against its rows: completeness both ways and the same jsonOnly.
function checkRecorded(table, rows, { plugin = null, label }) {
  const recorded = new Map(table.routes
    .filter((row) => (row.plugin ?? null) === plugin && row.path.startsWith("/api/") && !row.path.includes("/_test/"))
    .map((row) => [`${row.method} ${row.path}`, row]));
  const missing = [...recorded.keys()].filter((key) => !rows[key]);
  const stale = Object.keys(rows).filter((key) => !recorded.has(key));
  check(`${label}: every recorded route has a contract row (${recorded.size} recorded)`, missing.length === 0,
    `add rows to ${CONTRACT}: ${detail(missing)}`);
  check(`${label}: every contract row is a recorded route`, stale.length === 0, detail(stale));
  const gates = [...recorded].filter(([key, row]) => rows[key] && rows[key].jsonOnly !== Boolean(row.jsonOnly));
  check(`${label}: each row's jsonOnly matches its recorded stack`, gates.length === 0, detail(gates.map(([key, row]) => [key, row.stack])));
  return recorded;
}

function checkCoreTable(table) {
  const recorded = checkRecorded(table, ROUTES, { label: "core" });
  check("core: no plugin route is recorded with every plugin off", table.routes.every((row) => !row.plugin), detail(table.routes.filter((row) => row.plugin)));
  const errors = table.middleware.filter((row) => row.kind === "error").map((row) => row.path);
  check("core: the error handlers are /api/settings's, then the global one last", detail(errors) === detail(["/api/settings", "/"])
    && table.middleware.at(-1)?.kind === "error", detail(table.middleware.slice(-3)));
  return recorded;
}

function malformedSelfCheck() {
  let parseMessage = "";
  try {
    JSON.parse(MALFORMED_BODY);
  } catch (error) {
    parseMessage = error.message;
  }
  check("the malformed body is one V8's parse error quotes", MALFORMED_BODY.includes(MARKER) && parseMessage.includes(MARKER), parseMessage);
}

async function malformedLeg(port, rows, label) {
  let sent = 0;
  for (const [key, row] of Object.entries(rows)) {
    const { method, routePath } = split(key);
    if (method === "GET" || row.sideEffect || row.legacyBodyless) continue;
    sent += 1;
    const res = await request(port, concrete(routePath), {
      method, headers: { "Content-Type": "application/json", Accept: "application/json" }, body: MALFORMED_BODY,
    });
    const legacy = LEGACY_BODY_ERRORS[key];
    const shape = legacy
      ? res.status === legacy.status && detail(res.json) === detail(legacy.body) && noStore(res)
      : res.status === MALFORMED_JSON.status && detail(res.json) === detail(MALFORMED_JSON.body) && noStore(res);
    check(`${label} malformed JSON: ${key} answers ${legacy ? "its own legacy 400" : "the 400 envelope"}, quoting nothing sent`,
      shape && !res.text.includes(MARKER), detail({ status: res.status, body: res.json ?? res.text }));
  }
  return sent;
}

async function invalidLeg(port, rows, label) {
  for (const [key, row] of Object.entries(rows)) {
    if (!row.invalid) continue;
    const { method, routePath } = split(key);
    const res = await request(port, concrete(routePath), {
      method, headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(row.invalid.json),
    });
    // A migrated row's answer carries a code its row lists.
    const shape = row.migrated ? isEnvelope(res.json) && row.codes.includes(res.json.code) : isLegacyError(res.json);
    check(`${label} invalid body: ${key} answers ${row.invalid.status} in its ${row.migrated ? "envelope, a code its row lists" : "legacy shape"}`,
      res.status === row.invalid.status && shape, detail({ status: res.status, body: res.json ?? res.text }));
  }
}

// A JSON gate answers 415 in the envelope: the row's own 415 code when its
// codes list one jsonOnly({code}) could carry, else json-required.
async function jsonGateLeg(port, recorded, rows, label) {
  let gated = 0;
  for (const [key, row] of recorded) {
    if (!row.jsonOnly) continue;
    gated += 1;
    const expected = rows[key]?.codes.includes("unsupported-media-type") ? "unsupported-media-type" : "json-required";
    const res = await request(port, concrete(row.path), { method: row.method, headers: { "Content-Type": "text/plain" }, body: "x" });
    check(`${label} text/plain: ${key} answers 415 ${expected} in the envelope, a code its row lists`,
      res.status === 415 && isEnvelope(res.json) && res.json.code === expected && Boolean(rows[key]?.codes.includes(expected)),
      detail({ status: res.status, body: res.json }));
  }
  console.log(`  ${label} text/plain leg: ${gated} JSON-gated route(s)`);
}

async function stubLeg(port, owned) {
  const reachable = owned.filter((entry) => entry.field === "routePrefixes" || entry.field === "legacyPaths");
  check("core: the seam lists every off plugin's owned paths", reachable.length > 0 && owned.every((entry) => entry.serving === false),
    detail(owned));
  for (const entry of reachable) {
    const res = await request(port, entry.path, { headers: { Accept: "application/json" } });
    check(`plugin stub: ${entry.plugin} ${entry.path} answers ${PLUGIN_STUB.status} {ok:false, error:{code, plugin, reason}, code, message}, no-store`,
      res.status === PLUGIN_STUB.status && isPluginStub(res.json, entry.plugin) && noStore(res), detail({ status: res.status, body: res.json }));
  }
}

async function coreLeg() {
  await withProbeServer("core", { env: OFF.env, settings: OFF.settings() }, async (port) => {
    const table = await readTable(port, "core");
    if (!table) return;
    const recorded = checkCoreTable(table);
    const sent = await malformedLeg(port, ROUTES, "core");
    check(`core: the malformed-JSON leg reached the routes it may (${sent})`, sent > 10, String(sent));
    await invalidLeg(port, ROUTES, "core");
    await jsonGateLeg(port, recorded, ROUTES, "core");
    await stubLeg(port, table.plugins);
  });
}

// /api/plugins once the plugin's async boot settled (running or failed), or at
// the deadline.
async function settledState(port, id) {
  const deadline = Date.now() + SETTLE_MS * Math.max(1, Number(process.env.PROBE_TIME_SCALE) || 1);
  for (;;) {
    const rows = (await request(port, "/api/plugins")).json?.plugins;
    const mine = Array.isArray(rows) ? rows.find((row) => row.id === id) : null;
    if ((mine && mine.status !== "booting") || Date.now() > deadline) return mine ?? null;
    await sleep(100);
  }
}

async function pluginLeg(id, rows) {
  const manifest = MANIFESTS.find((m) => m.id === id);
  if (!manifest) {
    console.log(`  (skipped ${id}: this tree has no such plugin)`);
    return;
  }
  if (Array.isArray(manifest.platforms) && !manifest.platforms.includes(process.platform)) {
    console.log(`  (skipped ${id}: ${process.platform} is not among its platforms)`);
    return;
  }
  const on = pluginsOn([manifest]);
  // Every plugin off but this one, whose own enable key is on.
  const settings = OFF.settings();
  const parts = manifest.settingsKey.split(".");
  let node = settings;
  for (const part of parts.slice(0, -1)) node = node[part] ??= {};
  node[parts.at(-1)] = true;
  await withProbeServer(id, { env: { ...OFF.env, ...on.env }, settings }, async (port) => {
    const state = await settledState(port, id);
    check(`${id}: the plugin is on alone, its boot settled`, state?.state === "on", detail(state));
    if (state?.state !== "on") return;
    const table = await readTable(port, id);
    if (!table) return;
    const recorded = checkRecorded(table, rows, { plugin: id, label: id });
    await malformedLeg(port, rows, id);
    await invalidLeg(port, rows, id);
    await jsonGateLeg(port, recorded, rows, id);
  });
}

await staticChecks();
malformedSelfCheck();
await coreLeg();
const plugins = Object.entries(PLUGIN_ROUTES).filter(([id]) => !onlyPlugin || id === onlyPlugin);
if (onlyPlugin) check(`--plugin ${onlyPlugin} names a PLUGIN_ROUTES table`, plugins.length === 1, Object.keys(PLUGIN_ROUTES).join(", "));
for (const [id, rows] of plugins) await pluginLeg(id, rows);

finish("probe-http-envelope");
