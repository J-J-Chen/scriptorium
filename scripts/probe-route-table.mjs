// probe-route-table.mjs: the route-table snapshots (phase 4 increment 4.15;
// docs/agents/api-auth.md "The HTTP kit"). They pin every HTTP route and
// middleware the server registers, and the order Express dispatches them in,
// as 4.5a's GET /api/_test/routes records them, plus each plugin's state, so a
// move (4.16-4.22) can prove it changed none of them:
//   scripts/fixtures/route-table.json            every seam flag on
//   scripts/fixtures/route-table.seams-off.json  every seam flag unset
// A move must leave both unchanged; a deliberate route change updates them in
// the same commit (run --write, then read the fixture diff before committing).
//
//   node scripts/probe-route-table.mjs          # compare (scripts/run-probe.sh probe-route-table)
//   node scripts/probe-route-table.mjs --write  # regenerate both fixtures (darwin only)
//
// Two isolated bootProbeServer boots, one after the other (each shut down; the
// fixture dir is reaped on exit and `pkill -f`'d), both in probe mode with HOME
// a temp dir, one empty env file (no credentials), REPORT_VIEWER_NOTIF_OS=0, the
// WAKE task routes on (SCRIPTORIUM_TASKS=1), every spelling of every test-scope
// schema row cleared (a shell export decides nothing; the TEST_CRASH_* and
// TEST_PROCESS_BOOT_REJECT seams are never set), and every plugin on
// (scripts/plugins-off-lib.mjs pluginsOn: each manifest's probe.env). A plugin
// whose guard still refuses shows as its stub prefixes and its state.
//   - seams on: each SEAM_FLAGS name =1, checked first to be a schema row of
//     scope test and type bool (a rename fails here, not silently);
//   - seams off: the same boot with every seam flag unset in both spellings.
// Each boot waits until no plugin is still booting, then reads the seam and GET
// /api/plugins. A snapshot is {platform, routes (the seam's, sorted), middleware
// (registration order), order (the seam's dispatch order: every row's key in
// registration order, {core, plugins: {<id>}}), plugins (the seam's owned
// paths), states ([{id, state, features}] by id: nothing per-boot, no reason
// text, no path)}, pretty JSON with every object's keys sorted and a trailing
// newline. Checks:
//   - nothing in a snapshot names the temp dirs, HOME, the checkout, the user
//     name or the port;
//   - the seams-off /_test routes are a subset of the seams-on ones, and the
//     seam flags add only /_test routes and remove none; the seams-off /_test
//     paths are printed (4.17 asserts only the route-table seam is left);
//   - compare: each boot equals its fixture, else a capped diff (routes added,
//     removed or changed by "METHOD path [plugin]", middleware order, the
//     dispatch order of core and of each plugin's router: the first position
//     where the two part among the entries both have, owned paths, plugin
//     states). The fixtures are darwin's: on another platform the comparison
//     is skipped (said, not failed). A plugin the fixture names that this tree
//     lacks (a published tree leaves the private cswap-accounts out) is
//     dropped from the fixture's side first, and said.
// An import runs nothing: test/unit/route-table.test.mjs reads diffOrder.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA } from "../config/schema.js";
import { prefixTwin, rowSpellings } from "../config/load.js";
import { loadPlugins } from "./plugins-index.mjs";
import { pluginsOn } from "./plugins-off-lib.mjs";
import { bootProbeServer, check, finish, scaledMs, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEAM = "/api/_test/routes";
const SNAPSHOT_PLATFORM = "darwin";
const SETTLE_MS = 10000;
const MAX_DIFF_LINES = 40;
const ORDER_CONTEXT = 3;
const detail = (value) => JSON.stringify(value)?.slice(0, 600) ?? "";

// Every flag that mounts a /_test route besides probe mode itself (which mounts
// the route-table seam): server.js, src/server/test-seams/ and plugins/*/server
// register no other.
const SEAM_FLAGS = Object.freeze([
  "SCRIPTORIUM_NOTIF_TEST", // /api/notifications/_test/*, the slack plugin's /api/slack/_test/*
  "SCRIPTORIUM_LINEAR_INBOX_TEST", // POST /api/linear/inbox/_test/set
  "SCRIPTORIUM_LINEAR_PLAN_TEST", // /api/linear/plan/_test/*
  "SCRIPTORIUM_REQUESTS_TEST", // /api/requests/_test/* (the Requests console on)
  "SCRIPTORIUM_TEST_PROCESS_SEAMS", // /api/_test/process/* (probe mode)
  "SCRIPTORIUM_TASKS_TEST", // /api/tasks/_test/*
  "SCRIPTORIUM_WORKSPACES_TEST", // /api/workspaces/_test/*
]);

const LEGS = Object.freeze([
  { name: "seams-on", seams: true, fixture: "scripts/fixtures/route-table.json" },
  { name: "seams-off", seams: false, fixture: "scripts/fixtures/route-table.seams-off.json" },
]);

// --- helpers ---------------------------------------------------------------------------
async function getJson(port, pathname) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { headers: { Accept: "application/json" }, redirect: "manual" });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  } catch (error) {
    return { status: 0, json: null, error: error.message };
  }
}

// Every object's keys sorted, arrays in their order: one text per content.
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}
const snapshotText = (snapshot) => `${JSON.stringify(sortKeys(snapshot), null, 2)}\n`;

const routeKey = (row) => `${row.method} ${row.path}${row.plugin ? ` [${row.plugin}]` : ""}`;
const useKey = (row) => `${row.kind} ${row.path} ${row.name}${row.plugin ? ` [${row.plugin}]` : ""}`;
const ownedKey = (entry) => `${entry.plugin} ${entry.field} ${entry.path}`;
const isTestPath = (routePath) => /\/_test(\/|$)/.test(routePath);

// A repeated key gets " #2", " #3" (Express allows the same METHOD path twice).
function occurrences(keys) {
  const seen = new Map();
  return keys.map((key) => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n > 1 ? `${key} #${n}` : key;
  });
}

// rows -> Map(key -> row), each key made unique by occurrences().
function keyed(rows, keyOf) {
  const keys = occurrences(rows.map(keyOf));
  return new Map(rows.map((row, i) => [keys[i], row]));
}

// --- one boot -----------------------------------------------------------------------------
// What both boots share: the plugins (ids, their probe recipe), the test rows
// to clear, and the temp dir (reaped on exit) with its empty env file.
async function bootContext() {
  const manifests = (await loadPlugins(ROOT)).map((plugin) => plugin.manifest);
  const fixtureRoot = tmpDir("route-table", { reap: true });
  const emptyEnvFile = path.join(fixtureRoot, "empty.env");
  fs.writeFileSync(emptyEnvFile, "");
  return {
    pluginIds: new Set(manifests.map((manifest) => manifest.id)),
    on: pluginsOn(manifests),
    testRowNames: SCHEMA.filter((row) => row.scope === "test").flatMap(rowSpellings),
    fixtureRoot,
    emptyEnvFile,
  };
}

// Cleared test rows, then every plugin's recipe, then this leg's seam flags and
// the probe's own knobs: each later name replaces its other spelling.
function legEnv(ctx, seams, home) {
  const env = Object.fromEntries(ctx.testRowNames.map((name) => [name, undefined]));
  Object.assign(env, ctx.on.env);
  for (const flag of SEAM_FLAGS) {
    env[prefixTwin(flag)] = undefined;
    env[flag] = seams ? "1" : undefined;
  }
  return {
    ...env,
    SCRIPTORIUM_ENV_FILES: ctx.emptyEnvFile,
    REPORT_VIEWER_ENV_FILES: undefined,
    HOME: home,
    REPORT_VIEWER_NOTIF_OS: "0",
    SCRIPTORIUM_TASKS: "1",
    REPORT_VIEWER_TASKS: undefined,
  };
}

// GET /api/plugins once no plugin is booting (its async boot hooks settled:
// running or failed), or at the deadline.
async function settledPlugins(port) {
  const deadline = Date.now() + scaledMs(SETTLE_MS);
  for (;;) {
    const rows = (await getJson(port, "/api/plugins")).json?.plugins;
    const settled = Array.isArray(rows) && !rows.some((row) => row.status === "booting");
    if (settled || Date.now() > deadline) return { rows: Array.isArray(rows) ? rows : null, settled };
    await sleep(100);
  }
}

function snapshotOf(table, pluginRows) {
  const states = pluginRows
    .map((row) => ({
      id: row.id,
      state: row.state,
      features: Object.fromEntries(Object.entries(row.features ?? {}).map(([name, feature]) => [name, feature?.state ?? null])),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sortKeys({ platform: process.platform, routes: table.routes, middleware: table.middleware, order: table.order, plugins: table.plugins, states });
}

// The machine-specific strings a snapshot must never carry.
function leakNeedles({ dirs, port }) {
  const paths = new Set();
  for (const dir of [...dirs, ROOT, os.homedir(), os.tmpdir()]) {
    if (!dir) continue;
    paths.add(dir);
    try {
      paths.add(fs.realpathSync(dir));
    } catch {
      /* gone already */
    }
  }
  const needles = [...paths].filter((p) => p.length > 1).map((p) => ({ what: p, test: (text) => text.includes(p) }));
  const user = os.userInfo().username;
  if (user) needles.push({ what: `the user name ${user}`, test: (text) => new RegExp(`\\b${user.replace(/\W/g, "\\$&")}\\b`).test(text) });
  needles.push({ what: `the port ${port}`, test: (text) => new RegExp(`\\b${port}\\b`).test(text) });
  return needles;
}

const isTable = (table) => table?.ok === true && Array.isArray(table.routes) && Array.isArray(table.middleware)
  && Array.isArray(table.plugins) && Array.isArray(table.order?.core) && Boolean(table.order.plugins);

async function bootLeg(ctx, leg) {
  const home = path.join(ctx.fixtureRoot, `home-${leg.name}`);
  fs.mkdirSync(home);
  let harness = null;
  try {
    harness = await bootProbeServer({ env: legEnv(ctx, leg.seams, home), settings: ctx.on.settings() });
    const { port } = harness;
    const plugins = await settledPlugins(port);
    const listed = plugins.settled && plugins.rows.length === ctx.pluginIds.size;
    check(`${leg.name}: GET /api/plugins lists every plugin, none still booting`, listed,
      listed ? "" : detail(plugins.rows?.map((row) => [row.id, row.status])));
    const seam = await getJson(port, SEAM);
    const table = seam.json;
    check(`${leg.name}: GET ${SEAM} answers the table`, seam.status === 200 && isTable(table),
      seam.status === 200 ? "" : detail({ status: seam.status, error: seam.error }));
    if (!plugins.rows || !Array.isArray(table?.routes)) return { snapshot: null, writable: false };
    const snapshot = snapshotOf(table, plugins.rows);
    const text = snapshotText(snapshot);
    const leaks = leakNeedles({ dirs: [ctx.fixtureRoot, home, harness.baseDir, harness.stateDir], port })
      .filter((needle) => needle.test(text)).map((needle) => needle.what);
    check(`${leg.name}: the snapshot names no temp dir, HOME, checkout, user name or port`, leaks.length === 0, leaks.length ? detail(leaks) : "");
    return { snapshot, writable: leaks.length === 0 && plugins.settled && isTable(table) };
  } catch (error) {
    check(`${leg.name}: the boot ran to completion`, false, error.stack || error.message);
    return { snapshot: null, writable: false };
  } finally {
    await harness?.shutdown();
  }
}

// --- the diff -------------------------------------------------------------------------------
function changedFields(before, after) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map((key) => `${key} ${JSON.stringify(before[key]) ?? "(none)"} -> ${JSON.stringify(after[key]) ?? "(none)"}`).join("; ");
}

function diffKeyed(label, expectedRows, actualRows, keyOf) {
  const expected = keyed(expectedRows, keyOf);
  const actual = keyed(actualRows, keyOf);
  const lines = [];
  for (const key of actual.keys()) if (!expected.has(key)) lines.push(`+ ${label} ${key}`);
  for (const key of expected.keys()) if (!actual.has(key)) lines.push(`- ${label} ${key}`);
  for (const [key, row] of actual) {
    const was = expected.get(key);
    if (was && JSON.stringify(was) !== JSON.stringify(row)) lines.push(`~ ${label} ${key}: ${changedFields(was, row)}`);
  }
  return lines;
}

// Middleware order matters: the set's changes, then the first position where
// the two orders part.
function diffMiddleware(expectedRows, actualRows) {
  const lines = diffKeyed("middleware", expectedRows, actualRows, useKey);
  const at = expectedRows.findIndex((row, i) => JSON.stringify(row) !== JSON.stringify(actualRows[i]));
  const first = at === -1 && actualRows.length > expectedRows.length ? expectedRows.length : at;
  if (first !== -1) {
    const show = (row) => (row ? useKey(row) : "(end)");
    lines.push(`~ middleware order parts at #${first}: the fixture has ${show(expectedRows[first])}, this boot ${show(actualRows[first])}`);
  }
  return lines;
}

// One group's dispatch order (keys in registration order): the first position
// where the two part, counted among the entries both have (an added or removed
// row is the route and middleware diff's), with the next few on each side.
function diffOrderGroup(label, expectedKeys = [], actualKeys = []) {
  const expected = occurrences(expectedKeys);
  const actual = occurrences(actualKeys);
  const inActual = new Set(actual);
  const inExpected = new Set(expected);
  const was = expected.filter((key) => inActual.has(key));
  const now = actual.filter((key) => inExpected.has(key));
  const at = was.findIndex((key, i) => key !== now[i]);
  if (at === -1) return [];
  const next = (keys) => keys.slice(at, at + ORDER_CONTEXT).join(" | ");
  return [`~ order ${label} parts at #${at} of the ${was.length} entries both have: the fixture has ${next(was)}; this boot ${next(now)}`];
}

// The seam's `order` ({core, plugins: {<id>}}): core, then each plugin's
// router, one line per group whose order parts. Exported for the unit test.
export function diffOrder(expected, actual) {
  if (!expected?.core || !actual?.core) {
    return [`~ order: ${expected?.core ? "this boot" : "the fixture"} has none${expected?.core ? "" : " (an older fixture: run --write)"}`];
  }
  const ids = [...new Set([...Object.keys(expected.plugins ?? {}), ...Object.keys(actual.plugins ?? {})])].sort();
  return [
    ...diffOrderGroup("core", expected.core, actual.core),
    ...ids.flatMap((id) => diffOrderGroup(`plugin ${id}`, expected.plugins?.[id], actual.plugins?.[id])),
  ];
}

function diffSnapshots(expected, actual) {
  return [
    ...diffKeyed("route", expected.routes, actual.routes, routeKey),
    ...diffMiddleware(expected.middleware, actual.middleware),
    ...diffOrder(expected.order, actual.order),
    ...diffKeyed("owned path", expected.plugins, actual.plugins, ownedKey),
    ...diffKeyed("plugin", expected.states, actual.states, (row) => row.id),
  ];
}

// The fixture without the plugins this tree lacks (a published tree has no
// cswap-accounts), and their ids.
function presentOnly(snapshot, pluginIds) {
  const absent = new Set();
  const keep = (id) => {
    if (!id || pluginIds.has(id)) return true;
    absent.add(id);
    return false;
  };
  const trimmed = {
    ...snapshot,
    routes: snapshot.routes.filter((row) => keep(row.plugin)),
    middleware: snapshot.middleware.filter((row) => keep(row.plugin)),
    plugins: snapshot.plugins.filter((entry) => keep(entry.plugin)),
    states: snapshot.states.filter((row) => keep(row.id)),
  };
  if (snapshot.order?.plugins) {
    trimmed.order = { ...snapshot.order, plugins: Object.fromEntries(Object.entries(snapshot.order.plugins).filter(([id]) => keep(id))) };
  }
  return { trimmed: sortKeys(trimmed), absent: [...absent].sort() };
}

function readFixture(file) {
  try {
    return { snapshot: JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) };
  } catch (error) {
    return { error: error.code === "ENOENT" ? "missing" : error.message };
  }
}

function compareLeg(ctx, leg, snapshot) {
  const { snapshot: fixture, error } = readFixture(leg.fixture);
  if (!fixture) {
    check(`${leg.name}: ${leg.fixture} is readable`, false, `${error}: run node scripts/probe-route-table.mjs --write`);
    return;
  }
  if (fixture.platform !== process.platform) {
    console.log(`  ${leg.name}: comparison skipped: ${leg.fixture} is ${fixture.platform}'s, this is ${process.platform}`);
    return;
  }
  const { trimmed, absent } = presentOnly(fixture, ctx.pluginIds);
  if (absent.length) console.log(`  ${leg.name}: this tree has no ${absent.join(", ")}: dropped from the fixture's side`);
  const lines = diffSnapshots(trimmed, snapshot);
  const same = lines.length === 0 && snapshotText(trimmed) === snapshotText(snapshot);
  const shown = lines.slice(0, MAX_DIFF_LINES);
  if (lines.length > MAX_DIFF_LINES) shown.push(`... and ${lines.length - MAX_DIFF_LINES} more`);
  check(`${leg.name}: the boot matches ${leg.fixture}`, same,
    same ? "" : `(+ this boot only, - the fixture only, ~ fixture -> this boot)\n      ${(shown.length ? shown : ["(the same rows, written differently)"]).join("\n      ")}\n`
      + "    a move must leave it unchanged; a deliberate route change runs --write and commits the fixture with it");
}

// --- the seam flags add only /_test routes ---------------------------------------------------
function checkSeamLegs(on, off) {
  const onKeys = new Set(keyed(on.routes, routeKey).keys());
  const offKeys = new Set(keyed(off.routes, routeKey).keys());
  const keyPath = (key) => key.split(" ")[1];
  const testKeys = (snapshot) => snapshot.routes.filter((row) => isTestPath(row.path)).map(routeKey);
  const onTest = new Set(testKeys(on));
  const offTest = testKeys(off);
  const strays = offTest.filter((key) => !onTest.has(key));
  check(`the seams-off /_test routes are a subset of the seams-on ones (${offTest.length} of ${onTest.size})`,
    strays.length === 0 && onTest.size > offTest.length, strays.length ? detail(strays) : "");
  const added = [...onKeys].filter((key) => !offKeys.has(key));
  const notSeams = added.filter((key) => !isTestPath(keyPath(key)));
  check(`every route the seam flags add is a /_test route (${added.length} added)`, added.length > 0 && notSeams.length === 0,
    notSeams.length ? detail(notSeams) : "");
  const removed = [...offKeys].filter((key) => !onKeys.has(key));
  check("the seam flags remove no route", removed.length === 0, removed.length ? detail(removed) : "");
  console.log(`  seams-off /_test routes: ${offTest.join(", ") || "none"}`);
}

function summarize(leg, snapshot) {
  const states = snapshot.states.map((row) => `${row.id}=${row.state}`).join(", ");
  console.log(`  ${leg.name}: ${snapshot.routes.length} routes (${snapshot.routes.filter((row) => isTestPath(row.path)).length} /_test), `
    + `${snapshot.middleware.length} middleware, ${snapshot.plugins.length} owned paths; ${states}`);
}

// --- run ----------------------------------------------------------------------------------------
async function main(argv) {
  if (argv.some((arg) => arg !== "--write")) {
    console.error(`probe-route-table: unknown argument '${argv.find((arg) => arg !== "--write")}'`);
    console.error("  usage: node scripts/probe-route-table.mjs [--write]");
    process.exit(2);
  }
  const write = argv.includes("--write");

  // The seam flags are schema rows.
  for (const flag of SEAM_FLAGS) {
    const row = SCHEMA.find((r) => r.env === flag);
    const ok = row?.scope === "test" && row.type === "bool";
    check(`seam flag ${flag} is a config/schema.js row of scope test, type bool`, ok,
      ok ? "" : detail(row ? { key: row.key, scope: row.scope, type: row.type } : "no row"));
  }

  const ctx = await bootContext();
  const snapshots = new Map();
  let writable = process.platform === SNAPSHOT_PLATFORM;
  try {
    for (const leg of LEGS) {
      const result = await bootLeg(ctx, leg);
      snapshots.set(leg.name, result.snapshot);
      writable &&= result.writable;
    }
  } finally {
    spawnSync("pkill", ["-f", ctx.fixtureRoot]);
    fs.rmSync(ctx.fixtureRoot, { recursive: true, force: true });
  }

  const on = snapshots.get("seams-on");
  const off = snapshots.get("seams-off");
  if (on && off) {
    for (const leg of LEGS) summarize(leg, snapshots.get(leg.name));
    checkSeamLegs(on, off);
    if (write) {
      check(`--write runs on ${SNAPSHOT_PLATFORM} (the fixtures are its) with both boots settled and clean`, writable,
        writable ? "" : `${process.platform}; nothing written`);
      for (const leg of writable ? LEGS : []) {
        fs.writeFileSync(path.join(ROOT, leg.fixture), snapshotText(snapshots.get(leg.name)));
        console.log(`  wrote ${leg.fixture}`);
      }
    } else {
      for (const leg of LEGS) compareLeg(ctx, leg, snapshots.get(leg.name));
    }
  }

  finish("probe-route-table");
}

// Run only as the entry (an import runs nothing). Compared by realpath: node
// names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false; // no argv[1] on disk: an import
  }
}

if (isEntry()) await main(process.argv.slice(2));
