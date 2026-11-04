// probe-plugins-off.mjs: the server plugin host with every plugin off, then each
// plugin on alone (phase 3 increment 3.3; docs/agents/plugins.md). Run through
// `scripts/probe-plugins-all.sh plugins-off`, or directly:
//   node scripts/probe-plugins-off.mjs              # all-off, then every on-leg
//   node scripts/probe-plugins-off.mjs --only <id>  # all-off, then that one's
//
// The manifests come from scripts/plugins-index.mjs loadPlugins (manifest.js
// only), never plugins/index.js: that one also imports each plugin's server
// side, which reaches config.js, whose load would read the checkout's .env.local
// and scrub credential and instance names from this process's env. With no plugin there is no on-leg, and every check
// below still runs over the empty list.
//
// Every server is an isolated bootProbeServer (reaped on exit) whose env files
// are one empty temp file (REPORT_VIEWER_ENV_FILES), so the checkout's
// .env.local never reaches it; every spelling of every manifest's enable row
// and alias is removed from its env, and its settings.json turns each enable
// key off (probe-lib's default seed otherwise). A liveSetting manifest (slack:
// settings.json never keeps it unregistered) is turned off by its row's env
// spelling =0 instead, on every leg but its own.
//   - All-off: /api/config.plugins lists every manifest (order, then id), each
//     {id, state, client, styles} and features only, none on; GET /api/plugins
//     answers no-store {plugins} with the same ids, unregistered, inactive, no
//     timers, streams, errors or pending; the `[plugins]` boot line names them
//     all (none at all with no manifest); every routePrefix and legacyPath
//     answers the 503 stub (plugin_disabled | plugin_unavailable, the plugin,
//     a reason; that code and a message top-level, 4.5b; no-store), a
//     malformed JSON body there too, every streams path
//     a 204 to an EventSource, every upgradePath an `HTTP/1.1 503`. The core
//     paths pass through unchanged: /api/config's own fields, a malformed JSON
//     body on a core route (the core error handler's 400), a core WebSocket,
//     and the trust wall still refuses a cross-site GET /api/plugins. The
//     /plugins mount (3.4) answers 404 no-store for plugins/index.js, the
//     root and every manifest's client entry, styles and manifest.js. A restart
//     serves the same /api/config.plugins (stable: no per-boot field), and the
//     drained shutdown exits through "closed" with no plugin step failing.
//   - On-leg (a manifest's probe.env in the launched env, nothing else
//     changed): that plugin is on in /api/config, registered and running in
//     /api/plugins (its async boot hooks settled) with no error; every other
//     plugin it does not require stays off; the boot line lists it under on=;
//     no `[plugins] <id> failed` line; its routePrefixes no longer answer its
//     stub; its client and styles URLs are served (200, no-cache + ETag); the drained shutdown runs its stops without a plugin step failing.
//     A manifest without probe.env has no on-leg (said, not failed), nor does
//     one whose platforms leave out this one (it is unavailable here); a plugin
//     that requires another names that one's enable env in its probe.env too.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { PLUGIN_ERROR_CODES } from "../plugin-host.js";
import { pluginsOff } from "./plugins-off-lib.mjs";
import { loadPlugins } from "./plugins-index.mjs";
import { bootProbeServer, check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_KEYS = ["client", "features", "id", "state", "styles"];
const STUB_CODES = new Set([PLUGIN_ERROR_CODES.off, PLUGIN_ERROR_CODES.unavailable]);
const RUNNING_WAIT_MS = 8000;

// --- arguments ------------------------------------------------------------------
function usage(message) {
  console.error(`probe-plugins-off: ${message}`);
  console.error("  usage: node scripts/probe-plugins-off.mjs [--only <plugin id>]");
  process.exit(2);
}
const argv = process.argv.slice(2);
let only = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--only" && argv[i + 1] && !argv[i + 1].startsWith("-")) only = argv[(i += 1)];
  else usage(`unknown argument '${argv[i]}'`);
}

// --- the manifests (in plugin order: order, then id) ------------------------------
const MANIFESTS = (await loadPlugins(ROOT)).map((plugin) => plugin.manifest);
const IDS = MANIFESTS.map((m) => m.id);
if (only !== null && !IDS.includes(only)) {
  usage(`no plugin '${only}' (plugins: ${IDS.length ? IDS.join(", ") : "none"})`);
}

// Every manifest's enable rows and aliases out of each leg's env, its enable
// keys false in settings.json (scripts/plugins-off-lib.mjs): settings.json and
// the leg's own probe.env decide.
const OFF = pluginsOff(MANIFESTS);
const allOffSettings = () => OFF.settings();

// --- fixture root: the empty env file --------------------------------------------
const fixtureRoot = tmpDir("plugins-off", { reap: true });
const emptyEnvFile = path.join(fixtureRoot, "empty.env");
fs.writeFileSync(emptyEnvFile, "");
const legEnv = (extra = {}) => ({ ...OFF.env, REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...extra });

// --- HTTP helpers ------------------------------------------------------------------
const detail = (value) => JSON.stringify(value)?.slice(0, 400) ?? "";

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

// An EventSource's request: the status, then the connection is dropped (a
// stream that opened would never end on its own).
function eventStreamStatus(port, pathname) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, headers: { Accept: "text/event-stream" } }, (res) => {
      resolve(res.statusCode);
      res.destroy();
    });
    req.on("error", () => resolve("dropped"));
    req.setTimeout(3000, () => {
      req.destroy();
      resolve("timeout");
    });
  });
}

// A raw WebSocket upgrade: the response's first line ("" when the socket closed
// with none).
function upgradeStatusLine(port, pathname) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: pathname,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("plugins-off-key!").toString("base64"), // 16 bytes
      },
    });
    let done = false;
    const finishWith = (line) => {
      if (done) return;
      done = true;
      req.destroy();
      resolve(line);
    };
    req.on("upgrade", (res) => finishWith(`HTTP/1.1 ${res.statusCode}`));
    req.on("response", (res) => finishWith(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`));
    req.on("error", () => finishWith(""));
    req.setTimeout(3000, () => finishWith("timeout"));
    req.end();
  });
}

function openCoreSocket(port, pathname) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve(false);
    }, 3000);
    ws.once("open", () => {
      clearTimeout(timer);
      ws.close();
      resolve(true);
    });
    ws.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

const ownedPaths = (manifest) => [...(manifest.routePrefixes ?? []), ...(manifest.legacyPaths ?? [])];
const isStub = (res, id) => res.status === 503 && res.json?.ok === false && res.json.error?.plugin === id;
const pluginsLine = (logs) => logs.split("\n").filter((line) => line.startsWith("[plugins] on="));
// `[plugins] on=a,b off=c unavailable= failed=` -> {on: ["a", "b"], off: ["c"], ...}.
const lineStates = (line) => Object.fromEntries(line.split(" ").slice(1).map((pair) => {
  const [state, ids = ""] = pair.split("=");
  return [state, ids ? ids.split(",") : []];
}));
const exitLines = (logs) => logs.split("\n").filter((line) => line.startsWith("[shutdown] exit="));
// Each tag anywhere on its line, not at column 0: the logger writes these
// failures behind a timestamp and level (src/server/core/logger.js).
const failedStepLines = (logs) => logs.split("\n").filter((line) =>
  /\[shutdown\] plugins failed|\[lifecycle\] (start|flush) plugins|\[plugins\] \S+ failed|stop did not settle/.test(line));

// The public entry's shape: exactly the five keys, URLs under /plugins/<id>/.
function publicEntryOk(entry) {
  const asset = (value) => value === null || (typeof value === "string" && value.startsWith(`/plugins/${entry.id}/`));
  return JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(PUBLIC_KEYS) && asset(entry.client) && asset(entry.styles)
    && entry.features !== null && typeof entry.features === "object" && !Array.isArray(entry.features);
}

// --- the all-off leg -----------------------------------------------------------------
async function allOffLeg() {
  let harness = null;
  try {
    harness = await bootProbeServer({ env: legEnv(), settings: allOffSettings() });
    const { port } = harness;
    const config = (await request(port, "/api/config")).json;
    const list = config?.plugins;
    check("all-off: /api/config.plugins is an array of every manifest, in order then id",
      Array.isArray(list) && JSON.stringify(list.map((p) => p.id)) === JSON.stringify(IDS), detail(list));
    check("  each entry is {id, state, client, styles, features} only (no status, health, pending or time)",
      Array.isArray(list) && list.every(publicEntryOk), detail(list));
    check("  no plugin is on (off, or unavailable on this platform)",
      Array.isArray(list) && list.every((p) => p.state === "off" || p.state === "unavailable"), detail(list?.map((p) => [p.id, p.state])));
    check("  /api/config keeps its core fields",
      typeof config?.bootId === "string" && typeof config.assetVersion === "string" && config.features && typeof config.features === "object"
        && config.instance?.mode === "probe" && config.integrations && typeof config.integrations === "object",
      detail(config && Object.keys(config)));

    const status = await request(port, "/api/plugins");
    const rows = status.json?.plugins;
    check("all-off: GET /api/plugins answers 200 no-store {plugins} with the same ids",
      status.status === 200 && /no-store/.test(status.headers.get("cache-control") || "") && Array.isArray(rows)
        && JSON.stringify(rows.map((p) => p.id)) === JSON.stringify(IDS), detail({ status: status.status, rows }));
    check("  each one unregistered, inactive, with no timers, streams, errors or pending change",
      Array.isArray(rows) && rows.every((p) => p.registered === false && p.status === "inactive" && p.timers === 0 && p.streams === 0
        && p.health?.errors === 0 && p.pending === false && typeof p.reason === "string"), detail(rows));
    const crossSite = await request(port, "/api/plugins", { headers: { "Sec-Fetch-Site": "cross-site" } });
    check("  the trust wall still stands ahead of it (a cross-site GET is a 403)", crossSite.status === 403, String(crossSite.status));

    const lines = pluginsLine(harness.logs());
    check(IDS.length ? "all-off: one `[plugins]` boot line, naming every plugin off or unavailable" : "all-off: no `[plugins]` boot line with no plugin",
      IDS.length
        ? lines.length === 1 && lineStates(lines[0]).on?.length === 0
          && IDS.every((id) => [...(lineStates(lines[0]).off ?? []), ...(lineStates(lines[0]).unavailable ?? [])].includes(id))
        : lines.length === 0,
      detail(lines));

    // The stubs on every path a plugin that is not on owns.
    for (const manifest of MANIFESTS) {
      const entry = list?.find((p) => p.id === manifest.id);
      const code = PLUGIN_ERROR_CODES[entry?.state];
      for (const owned of ownedPaths(manifest)) {
        const res = await request(port, owned, { headers: { Accept: "application/json" } });
        check(`all-off: ${manifest.id} ${owned} answers the 503 stub (${code}, the plugin, a reason; that code and a message top-level; no-store)`,
          isStub(res, manifest.id) && STUB_CODES.has(res.json.error.code) && res.json.error.code === code
            && typeof res.json.error.reason === "string" && res.json.error.reason !== ""
            && res.json.code === code && typeof res.json.message === "string" && res.json.message.endsWith(` on this server (${code}).`)
            && /no-store/.test(res.headers.get("cache-control") || ""), detail({ status: res.status, body: res.json ?? res.text }));
        const bad = await request(port, owned, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
        check(`  a malformed JSON body there gets the stub too, not the core 400`, isStub(bad, manifest.id),
          detail({ status: bad.status, body: bad.json ?? bad.text }));
      }
      for (const stream of manifest.streams ?? []) {
        const got = await eventStreamStatus(port, stream);
        check(`all-off: ${manifest.id} stream ${stream} answers an EventSource 204 (it stops retrying)`, got === 204, String(got));
      }
      for (const upgradePath of manifest.upgradePaths ?? []) {
        const line = await upgradeStatusLine(port, upgradePath);
        check(`all-off: ${manifest.id} upgrade ${upgradePath} gets HTTP/1.1 503 and the close`, /^HTTP\/1\.1 503\b/.test(line), line);
      }
    }

    // The /plugins mount (3.4) serves only plugins that are on: with every one
    // off, each manifest's client and styles answer 404, and so do
    // plugins/index.js and a manifest.
    const assetPaths = ["/plugins/index.js", "/plugins/"];
    for (const manifest of MANIFESTS) {
      if (manifest.client?.entry) assetPaths.push(`/plugins/${manifest.id}/${manifest.client.entry}`);
      if (manifest.styles) assetPaths.push(`/plugins/${manifest.id}/${manifest.styles}`);
      assetPaths.push(`/plugins/${manifest.id}/manifest.js`);
    }
    for (const assetPath of assetPaths) {
      const res = await request(port, assetPath);
      check(`all-off: ${assetPath} answers 404 no-store (the /plugins mount serves on plugins only)`,
        res.status === 404 && /no-store/.test(res.headers.get("cache-control") || ""), detail({ status: res.status }));
    }

    // Core paths pass through the dispatcher, the error handler and the upgrade router.
    const coreBad = await request(port, "/api/workspaces/update", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{",
    });
    // The HTTP kit's envelope (4.5a): fixed text, never body-parser's message.
    check("all-off: a malformed JSON body on a core route still gets the core error handler's 400 envelope",
      coreBad.status === 400 && coreBad.json?.ok === false && coreBad.json.code === "invalid_request"
        && coreBad.json.error === "Invalid JSON request body." && /no-store/.test(coreBad.headers.get("cache-control") || ""),
      detail({ status: coreBad.status, body: coreBad.json ?? coreBad.text }));
    check("all-off: a core WebSocket (/api/workspaces/socket) still opens", await openCoreSocket(port, "/api/workspaces/socket"));

    // Stable across boots, and the drained shutdown with the plugin stop step first.
    await harness.restart();
    const again = (await request(harness.port, "/api/config")).json?.plugins;
    check("all-off: a restart serves the same /api/config.plugins (nothing per-boot in it)",
      Array.isArray(again) && JSON.stringify(again) === JSON.stringify(list), detail({ before: list, after: again }));
    const exits = exitLines(harness.logs());
    check("all-off: the restart's drained shutdown exits through \"closed\" (the plugin stop added no wait)",
      exits.length === 1 && /exit=closed\b/.test(exits[0]), detail(exits));
    check("  and no plugin start, stop or flush step failed", failedStepLines(harness.logs()).length === 0,
      detail(failedStepLines(harness.logs())));
  } catch (error) {
    check("all-off leg ran to completion", false, error.stack || error.message);
  } finally {
    await harness?.shutdown();
  }
}

// --- one on-leg -------------------------------------------------------------------------
async function onLeg(manifest) {
  const id = manifest.id;
  const probeEnv = manifest.probe?.env;
  if (!probeEnv || typeof probeEnv !== "object") {
    console.log(`  (no on-leg for ${id}: its manifest has no probe.env)`);
    return;
  }
  if (Array.isArray(manifest.platforms) && !manifest.platforms.includes(process.platform)) {
    console.log(`  (no on-leg for ${id}: ${process.platform} is not among its platforms, ${manifest.platforms.join(", ")})`);
    return;
  }
  const required = new Set(manifest.requires?.plugins ?? []);
  let harness = null;
  try {
    harness = await bootProbeServer({ env: legEnv(probeEnv), settings: allOffSettings() });
    const { port } = harness;
    const list = (await request(port, "/api/config")).json?.plugins;
    const mine = list?.find((p) => p.id === id);
    check(`on-leg ${id}: /api/config.plugins has it on`, mine?.state === "on" && publicEntryOk(mine), detail(mine));
    check(`  every plugin it does not require stays off`,
      Array.isArray(list) && list.every((p) => p.id === id || required.has(p.id) || p.state !== "on"), detail(list?.map((p) => [p.id, p.state])));
    let row = null;
    const deadline = Date.now() + RUNNING_WAIT_MS;
    for (;;) {
      row = (await request(port, "/api/plugins")).json?.plugins?.find((p) => p.id === id) ?? null;
      if (row?.status === "running" || row?.status === "failed" || Date.now() > deadline) break;
      await sleep(100);
    }
    check(`  /api/plugins: registered and running (its async boot hooks settled), no error`,
      row?.registered === true && row.status === "running" && row.health?.errors === 0, detail(row));
    const lines = pluginsLine(harness.logs());
    check(`  the [plugins] boot line lists it under on=`, lines.length === 1 && (lineStates(lines[0]).on ?? []).includes(id), detail(lines));
    check(`  no \`[plugins] ${id} failed\` line`, !harness.logs().includes(`[plugins] ${id} failed`));
    for (const owned of manifest.routePrefixes ?? []) {
      const res = await request(port, owned, { headers: { Accept: "application/json" } });
      check(`  ${owned} no longer answers its stub`, !isStub(res, id), detail({ status: res.status, body: res.json ?? res.text }));
    }
    for (const asset of [mine?.client, mine?.styles].filter(Boolean)) {
      const res = await request(port, asset);
      check(`  ${asset} is served (200, no-cache + ETag: revalidated) from the /plugins mount`,
        res.status === 200 && res.headers.get("cache-control") === "no-cache" && Boolean(res.headers.get("etag")),
        detail({ status: res.status, cacheControl: res.headers.get("cache-control") }));
    }
    await harness.stop();
    const exits = exitLines(harness.logs());
    check(`  the drained shutdown ran its stops (one exit line; no plugin step failed)`,
      exits.length === 1 && failedStepLines(harness.logs()).length === 0, detail({ exits, failed: failedStepLines(harness.logs()) }));
  } catch (error) {
    check(`on-leg ${id} ran to completion`, false, error.stack || error.message);
  } finally {
    await harness?.shutdown();
  }
}

console.log(`plugins: ${IDS.length ? IDS.join(", ") : "none"}${only ? ` (--only ${only})` : ""}`);
await allOffLeg();
for (const manifest of MANIFESTS) {
  if (only === null || manifest.id === only) await onLeg(manifest);
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-plugins-off");
