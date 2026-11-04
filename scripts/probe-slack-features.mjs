#!/usr/bin/env node
// probe-slack-features.mjs — unit for the slack plugin's sub-features (phase 3
// increment 3.20b; the route table in docs/agents/slack.md). The real
// register(ctx) runs through the real plugin host (createPluginHost) over fake
// core handles (core.slack: a fake notification store, task store and trust
// wall; no Slack token, the API base a closed loopback port), once per leg, in
// this process:
//   * the manifest: valid, the five features' shape (messages,
//     notifications, realtime, askSlack, desktopOpen) and its FE client
//     (3.21; since 4.28b just its entry: its tree is client/legacy/, its
//     markup client/markup.js, and its files import no /js/ module outside core/);
//   * the resolver: the owner's config turns every feature on; desktop open
//     only on the primary on macOS with the flag (env, its canonical spelling or
//     settings.json), so a probe or dev instance with the flag (and with the
//     live-Slack opt-in or the _LOG seam) reads off by the guard; Ask Slack is
//     unavailable with no codex; the plugin off turns every feature off;
//   * slackDesktopOpenLog: the _LOG seam only off the primary;
//   * per leg (each feature off alone by its manifest default, askSlack with no
//     codex, the two route groups' any-of rules, the _LOG seam off the primary
//     and on it, the primary owner): the route census (every route of the 3.20a
//     set, each with its own handlers exactly when one of its features is on
//     and the host's feature stub otherwise, and no other route); every off
//     route answers 503 plugin_feature_disabled naming its feature, no-store,
//     also for a malformed JSON body, and 204 to an EventSource; an on GET route
//     answers its own handler (Ask Slack's search status too with askSlack off:
//     Codex unavailable); each feature's ctx.timers.feature count (zero
//     while off: after boot, after the requests and after a runtime stop and
//     start; the reader tick, the Wake poll and the relay's open timer while
//     on); what else each feature owns (the notification connector, the WAKE
//     activity source, a relay connection, socketDelivery.transport "off");
//     and after stopAll no timer of any feature;
//   * the named intervals (5.26): the host's core.every is a real lifecycle
//     registry's behind a recorder, so each worker's ctx.timers.every is
//     pinned (name, period from its row, unref) and listed exactly while its
//     feature runs: slack.search-expiry from register(), slack.notif-recovery
//     and slack.wake-poll from their boot hooks; the test pause and
//     runtime.stop() cancel the last two and runtime.start() re-arms them
//     under the same names (a missed cancel throws "already registered"); the
//     host's stopAll, or the registry's stopAll around it (server.js's order),
//     leaves none.
// The primary legs are census and timers only: no request (they never POST
// /api/slack/open, which would launch the app).
//
// A spanning probe (the move checklist's M5; probe-plugin-layering (e)): it
// drives core (the host, the config loader and schema, plugin-core.js), so it
// lives here and imports the plugin's server/** only; the manifest comes from
// the index scan (plugins-index.mjs).
//
// Run: node scripts/probe-slack-features.mjs (unit tier, the slack group).
// Isolated: an rv- temp dir and loopback sockets of its own; nothing upstream,
// the live server never touched; fictional ids only.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

import { resolveConfig, settingsValue, spellingIndex } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { createPluginCore } from "../plugin-core.js";
import { createLifecycle } from "../src/server/core/lifecycle.js";
import {
  BOOT_PHASES, PLUGIN_ERROR_CODES, createPluginHost, featureStubOf, resolvePluginState, resolvePluginStates, validateManifest,
} from "../plugin-host.js";
import * as slackServer from "../plugins/slack/server/index.js";
import { slackDesktopOpenLog } from "../plugins/slack/server/slack-desktop-link.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";
import { loadPlugins } from "./plugins-index.mjs";

process.env.PROBE_QUIET ??= "1";

const manifest = (await loadPlugins()).find((entry) => entry.id === "slack")?.manifest;
if (!manifest) throw new Error("plugins/slack/manifest.js not found by the index scan");

const FEATURES = ["messages", "notifications", "realtime", "askSlack", "desktopOpen"];
const FAKE_CODEX = "/nonexistent/rv-probe-bin/codex";
const OWNER_SETTINGS = { integrations: { slack: { enabled: true }, slackDesktopOpen: { enabled: true } } };

// The 3.20a route set (44: 36 and the 8 NOTIF_TEST seams), each with the
// features that serve it ([] = always served).
const M = ["messages"];
const N = ["notifications"];
const A = ["askSlack"];
const MA = ["messages", "askSlack"];
const MN = ["messages", "notifications"];
const ROUTES = [
  ["get", "/api/slack/messages/status", []],
  ["post", "/api/slack/notifications/connect", []],
  ["get", "/api/slack/notifications/stream", []],
  ["get", "/api/slack/_test/telemetry", []],
  ["post", "/api/slack/_test/non-ok-body", []],
  ["get", "/api/slack/messages/directory", MA],
  ["get", "/api/slack/messages/conversations", MA],
  ["get", "/api/slack/messages/files/:fileId/preview", M],
  ["get", "/api/slack/messages/wakes", M],
  ["post", "/api/slack/messages/wakes", M],
  ["delete", "/api/slack/messages/wakes", M],
  ["get", "/api/slack/messages/threads", M],
  ["get", "/api/slack/messages/conversations/:conversationId", M],
  ["get", "/api/slack/messages/conversations/:conversationId/history", M],
  ["get", "/api/slack/messages/conversations/:conversationId/threads/:threadTs", M],
  ["post", "/api/slack/messages/conversations/:conversationId/read", M],
  ["post", "/api/slack/messages/conversations/:conversationId/post", M],
  ["post", "/api/slack/messages/conversations/:conversationId/update", M],
  ["post", "/api/slack/messages/conversations/:conversationId/files", M],
  ["post", "/api/slack/messages/reaction", M],
  ["post", "/api/slack/messages/search", M],
  ["get", "/api/slack/notifications/channels", MN],
  ["post", "/api/slack/notifications/mode", MN],
  ["get", "/api/slack/notifications/threads", MN],
  ["post", "/api/slack/notifications/thread", MN],
  ["get", "/api/slack/notifications", N],
  ["post", "/api/slack/notifications/dismiss", N],
  ["post", "/api/slack/notifications/clear", N],
  ["get", "/api/slack/notifications/channel-directory", N],
  ["post", "/api/slack/_test/refresh", N],
  ["post", "/api/slack/_test/age-refresh-floor", N],
  ["post", "/api/slack/_test/pause-recovery", N],
  ["post", "/api/slack/_test/reset-recovery", N],
  ["get", "/api/slack/_test/recovery-state", N],
  ["post", "/api/slack/_test/paced-failure", N],
  ["get", "/api/slack/search/status", MA],
  ["post", "/api/slack/search", MA],
  ["post", "/api/slack/ask", A],
  ["post", "/api/slack/search/release", MA],
  ["get", "/api/slack/search/history", MA],
  ["post", "/api/slack/search/history/open", MA],
  ["post", "/api/slack/search/history/remove", MA],
  ["post", "/api/slack/search/history/clear", MA],
  ["post", "/api/slack/open", ["desktopOpen"]],
].map(([method, routePath, features]) => ({ method, path: routePath, features, key: `${method.toUpperCase()} ${routePath}` }));
const SSE_PATH = "/api/slack/notifications/stream";
const OPEN_PATH = "/api/slack/open";

const concrete = (routePath) => routePath
  .replace(":conversationId", "C0PROBE01").replace(":threadTs", "1700000000.000100").replace(":fileId", "F0PROBE01");
const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
// The workers' ctx.timers.every periods (5.26): the two rows this probe sets
// (distinct from their defaults, so the row is what reaches every()) and the
// search service's min(30s, its context TTL, 15 min by default).
const RECOVERY_TICK_MS = 4321;
const WAKE_POLL_MS = 65_432;
const EVERY_MS = Object.freeze({
  "slack.search-expiry": 30_000,
  "slack.notif-recovery": RECOVERY_TICK_MS,
  "slack.wake-poll": WAKE_POLL_MS,
});
const isLoopbackUrl = (value) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
};

// The config the host and the resolver read: config.js's resolution of these layers.
function configFor({ env = {}, mode = "probe", settings = {} } = {}) {
  const resolved = resolveConfig({ processEnv: env, fileEnv: {}, settings, schema: SCHEMA, mode });
  const index = spellingIndex(SCHEMA);
  return Object.freeze({
    value: (key) => resolved.values[key],
    source: (key) => resolved.sources[key] ?? "none",
    keyOf: (name) => index.get(name)?.key ?? null,
    spelling: (key) => resolved.spellings?.[key]?.name,
  });
}
const settingsFor = (doc = {}) => Object.freeze({ value: (key) => settingsValue(doc, key), values: () => [] });
const capsFor = ({ platform = "darwin", codex = true } = {}) => ({ platform, tools: codex ? { codex: { path: FAKE_CODEX } } : {} });
// The manifest with each named feature's default off (no row turns these on).
function manifestWithout(off = []) {
  const features = { ...manifest.features };
  for (const name of off) features[name] = { ...features[name], default: false };
  return { ...manifest, features };
}

// --- the manifest ------------------------------------------------------------------
{
  check("manifest: valid", validateManifest(manifest).length === 0, JSON.stringify(validateManifest(manifest)));
  const features = manifest.features || {};
  check("manifest: exactly the five sub-features", sameList(Object.keys(features), FEATURES), Object.keys(features).join(","));
  check("manifest: messages, notifications and realtime default on with no row of their own",
    ["messages", "notifications", "realtime"].every((name) => features[name]?.default === true
      && !features[name].settingsKey && !features[name].enableAliases && !features[name].guard && !features[name].requires));
  check("manifest: askSlack defaults on and requires the codex tool",
    features.askSlack?.default === true && sameList(features.askSlack?.requires?.tools || [], ["codex"]));
  const open = features.desktopOpen || {};
  check("manifest: desktopOpen is the integrations.slackDesktopOpen.enabled row, its REPORT_VIEWER_ alias, a guard, default off",
    open.default === false && open.settingsKey === "integrations.slackDesktopOpen.enabled"
      && open.enableAliases?.length === 1 && open.enableAliases[0].env === "REPORT_VIEWER_SLACK_DESKTOP_OPEN"
      && typeof open.guard === "function");
  check("manifest: probes.unit does not list slack-features (a core probe: test/probes.json)",
    !manifest.probes?.unit?.includes("slack-features"));
  // The FE client (3.21). probe-fe-layering (j) refuses an import outside the
  // list; this pins the list to what the client imports. Since 4.28b the
  // modules it named live in client/legacy/ and the page markup in
  // client/markup.js, and the field is gone; the /js/ modules the legacy tree
  // imports are its scripts/fixtures/fe-legacy-imports.json budget, which
  // probe-fe-layering (j) pins.
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const clientFiles = ["index.js", "markup.js", "legacy/slack-messages.js", "legacy/slack-search.js", "legacy/widgets/slack.js"];
  const absent = clientFiles.filter((file) => !fs.existsSync(path.join(repo, "plugins/slack/client", file)));
  check("manifest: the client is just its entry, client/index.js, and the markup and legacy tree are in client/",
    sameList(Object.keys(manifest.client ?? {}), ["entry"]) && manifest.client.entry === "client/index.js" && absent.length === 0,
    JSON.stringify({ client: manifest.client, absent }));
  const clientDir = path.join(repo, "plugins/slack/client");
  const imported = new Set(fs.readdirSync(clientDir).filter((name) => name.endsWith(".js"))
    .flatMap((name) => [...fs.readFileSync(path.join(clientDir, name), "utf8").matchAll(/from\s+"(\/js\/[^"]+)"/g)].map((m) => m[1]))
    .filter((url) => !url.startsWith("/js/core/")));
  check("client: its own files import no public/js module outside core/",
    imported.size === 0, JSON.stringify([...imported]));
}

// --- the resolver -------------------------------------------------------------------
function resolveSlack({ env = {}, mode = "primary", settings = OWNER_SETTINGS, platform = "darwin", codex = true } = {}) {
  return resolvePluginState({
    manifest, config: configFor({ env, mode }), settings: settingsFor(settings), caps: capsFor({ platform, codex }), mode,
  });
}
const stateOf = (result) => Object.fromEntries(Object.entries(result.features).map(([name, f]) => [name, f.state]));
const allOn = (result) => result.state === "on" && FEATURES.every((name) => result.features[name]?.state === "on");
{
  const owner = resolveSlack();
  check("resolver: the owner (primary, macOS, codex, settings on) has the plugin and all five features on",
    allOn(owner), JSON.stringify(stateOf(owner)));
  const many = resolvePluginStates({
    manifests: [{ manifest }], config: configFor({ mode: "primary" }), settings: settingsFor(OWNER_SETTINGS), caps: capsFor(), mode: "primary",
  });
  check("resolver: resolvePluginStates (the dry run's call) agrees", allOn(many.get("slack")), JSON.stringify(stateOf(many.get("slack"))));
  for (const [label, env] of [
    ["REPORT_VIEWER_SLACK_DESKTOP_OPEN=1", { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1" }],
    ["its canonical SCRIPTORIUM_SLACK_DESKTOP_OPEN=1", { SCRIPTORIUM_SLACK_DESKTOP_OPEN: "1" }],
  ]) {
    const result = resolveSlack({ env, settings: { integrations: { slack: { enabled: true } } } });
    check(`resolver: desktopOpen on through ${label} (primary, macOS)`, result.features.desktopOpen.state === "on",
      JSON.stringify(result.features.desktopOpen));
  }
  for (const [label, input] of [
    ["a probe instance with the flag", { mode: "probe", env: { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1" } }],
    ["a dev instance with the flag", { mode: "dev", env: { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1" } }],
    ["a dev instance with the flag, the upstream opt-in and the _LOG seam", {
      mode: "dev",
      env: {
        REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1", SCRIPTORIUM_DEV_ALLOW_UPSTREAM: "1",
        REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG: path.join(os.tmpdir(), "rv-slack-features-unused.log"),
      },
    }],
    ["the primary on Linux with the flag", { platform: "linux", env: { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1" } }],
  ]) {
    const result = resolveSlack(input);
    const open = result.features.desktopOpen;
    check(`resolver: desktopOpen off on ${label} (the guard), the rest on`,
      result.state === "on" && open.state === "off" && open.enabled === true && open.reason.startsWith("guard: ")
        && ["messages", "notifications", "realtime", "askSlack"].every((name) => result.features[name].state === "on"),
      JSON.stringify(stateOf(result)) + JSON.stringify(open));
  }
  for (const [label, env, settings] of [
    ["the flag =0 over settings on", { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "0" }, OWNER_SETTINGS],
    ["no flag at all", {}, { integrations: { slack: { enabled: true } } }],
  ]) {
    const open = resolveSlack({ env, settings }).features.desktopOpen;
    check(`resolver: desktopOpen off on the primary with ${label}`, open.state === "off" && open.enabled === false, JSON.stringify(open));
  }
  const noCodex = resolveSlack({ codex: false });
  check("resolver: askSlack unavailable with no codex (missing tool codex), the rest on",
    noCodex.features.askSlack.state === "unavailable" && /tool codex/.test(noCodex.features.askSlack.reason)
      && ["messages", "notifications", "realtime", "desktopOpen"].every((name) => noCodex.features[name].state === "on"),
    JSON.stringify(noCodex.features.askSlack));
  const pluginOff = resolveSlack({ env: { SCRIPTORIUM_SLACK: "0" } });
  check("resolver: SCRIPTORIUM_SLACK=0 turns the plugin and every feature off",
    pluginOff.state === "off" && FEATURES.every((name) => pluginOff.features[name].state === "off"
      && /^plugin off/.test(pluginOff.features[name].reason)),
    JSON.stringify(stateOf(pluginOff)));
}

// --- slackDesktopOpenLog: the route's _LOG seam ---------------------------------------
{
  const seam = path.join(os.tmpdir(), "rv-slack-features-unused.log");
  check("slackDesktopOpenLog: the primary ignores a stray _LOG seam (a recorded click would never reach the app)",
    slackDesktopOpenLog({ isPrimary: true, logPath: seam }) === "" && slackDesktopOpenLog({ isPrimary: true, logPath: "" }) === "");
  check("slackDesktopOpenLog: off the primary the seam records; unset is none",
    slackDesktopOpenLog({ isPrimary: false, logPath: seam }) === seam
      && slackDesktopOpenLog({ isPrimary: false, logPath: "" }) === ""
      && slackDesktopOpenLog({ isPrimary: false, logPath: undefined }) === "");
}

// --- the legs: register(ctx) through the real host ------------------------------------

// A loopback "relay" that accepts and never answers: the realtime socket stays
// in its handshake (its open timer pending), and the count says who connected.
async function relaySink() {
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/relay`,
    connections: () => connections,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// A loopback port nothing listens on (the Slack API base: never reached, no token).
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function fakeNotificationStore() {
  const connectors = new Map();
  return {
    connectors,
    registerConnector: (connector) => connectors.set(connector.source, connector),
    hasConnector: (source) => connectors.has(source),
    unregisterConnector: (source) => connectors.delete(source),
    get: () => null,
    list: () => [],
    applyCommand: async () => ({ ok: true }),
    bump() {},
    setBacklogFloor() {},
    forgetSource() {},
    clearSystem() {},
    reportSystem() {},
    ingest: () => [],
    resolve() {},
    hasTypeRule: () => false,
    registerTypeRule() {},
  };
}

function fakeTaskStore() {
  return {
    watch: () => null,
    unwatch: () => null,
    list: () => [],
    subscriptions: () => [],
    sweep: () => ({ changed: false }),
    flush: () => true,
    isReadOnly: () => false,
  };
}

async function request(port, method, routePath, { body, headers = {} } = {}) {
  const init = { method: method.toUpperCase(), headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] ??= "application/json";
    init.body = body;
  }
  const res = await fetch(`http://127.0.0.1:${port}${routePath}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, cacheControl: res.headers.get("cache-control") || "" };
}

const isFeatureStub = (answer, features) => answer.status === 503 && answer.json?.ok === false
  && answer.json?.error?.code === PLUGIN_ERROR_CODES.feature && answer.json.error.plugin === "slack"
  && answer.json.error.feature === features.join("|") && typeof answer.json.error.reason === "string"
  && answer.json.error.reason.length > 0 && /no-store/.test(answer.cacheControl);

// The router's routes: "METHOD /path" -> the feature names its stub stands for, or null (its own handlers).
function census(router) {
  const routes = new Map();
  const duplicates = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const handlers = layer.route.stack.map((entry) => entry.handle);
    const stubFor = handlers.length === 1 ? featureStubOf(handlers[0]) : null;
    for (const method of Object.keys(layer.route.methods)) {
      const key = `${method.toUpperCase()} ${layer.route.path}`;
      if (routes.has(key)) duplicates.push(key);
      routes.set(key, stubFor ? [...stubFor] : null);
    }
  }
  return { routes, duplicates };
}

async function runLeg(leg) {
  const label = leg.label;
  const dir = tmpDir("slack-features", { reap: true });
  const relay = await relaySink();
  const apiPort = await closedPort();
  const seamLog = leg.seam ? path.join(dir, "slack-open.log") : "";
  const env = {
    REPORT_VIEWER_SLACK_API_BASE: `http://127.0.0.1:${apiPort}/api`,
    SLACK_NOTIF_RECOVERY_TICK_MS: String(RECOVERY_TICK_MS),
    SCRIPTORIUM_SLACK_WAKE_POLL_MS: String(WAKE_POLL_MS),
    ...(leg.flag ? { REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1" } : {}),
    ...(seamLog ? { REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG: seamLog } : {}),
  };
  const mode = leg.mode ?? "probe";
  const legManifest = manifestWithout(leg.off ?? []);
  const store = fakeNotificationStore();
  const taskStore = fakeTaskStore();
  const hostErrors = [];
  const quiet = { info() {}, log() {}, warn() {}, error: (...args) => hostErrors.push(args.join(" ")) };
  const extensions = createPluginCore({ manifests: [{ manifest: legManifest }], logger: quiet });
  extensions.bind({ notificationStore: store, notifDndConfig: { sourceDndState: () => ({ muted: false }) } });
  const coreDeps = Object.freeze({
    credentialEnv: { SLACK_RELAY_URL: relay.url, SLACK_RELAY_TOKEN: "rv-probe-relay-fixture" },
    notificationStore: store,
    taskStore,
    trustWall: { hosts: new Set(["127.0.0.1", "localhost"]) },
    stateProblems: { onProblem() {} },
    // A probe's upstream guard (config.js upstreamAllowed, server.js
    // refuseUpstream): loopback only.
    upstreamAllowed: isLoopbackUrl,
    refuseUpstream: (res, what, urls) => {
      if (urls.every(isLoopbackUrl)) return false;
      res.status(403).json({ ok: false, code: "upstream-refused", error: `${what} is disabled for isolated state` });
      return true;
    },
    integrationEnabled: () => true,
    integrationDisabledMessage: (id) => `${id} is turned off`,
    refuseDisabledIntegration: () => false,
    integrationForcedOff: () => false,
    settingOverriddenBody: (id) => ({ error: `${id} is set by the environment` }),
    undoConnectEnable() {},
    enableIntegrationsForConnect: () => null,
    refuseOverriddenConnect: () => false,
    storeConnectValues: () => false,
    CODEX_DEFAULTS: { model: null },
    NOTIF_TEST: true,
    STATE_BACKUP_DIR: path.join(dir, "backups"),
  });
  // core.every: a real registry's (server.js hands the host lifecycle.every),
  // behind a recorder of each registration and each cancel.
  const lifecycle = createLifecycle({ logger: quiet });
  const everyCalls = [];
  const every = (name, ms, fn, options) => {
    const call = { name, ms, unref: options?.unref, cancels: 0 };
    everyCalls.push(call);
    const cancel = lifecycle.every(name, ms, fn, options);
    return cancel && (() => {
      call.cancels += 1;
      cancel();
    });
  };
  const listed = () => lifecycle.timers().map((timer) => timer.name).filter((name) => name.startsWith("slack."));
  let ctx = null;
  const host = createPluginHost({
    manifests: [{ manifest: legManifest, server: { register: (c) => { ctx = c; return slackServer.register(c); } } }],
    caps: capsFor({ codex: leg.codex !== false }),
    config: configFor({ env, mode }),
    settings: settingsFor(leg.settings ?? { integrations: { slack: { enabled: true } } }),
    platform: "darwin",
    mode,
    core: {
      stateDir: dir,
      secrets: { suppress() {} },
      logger: quiet,
      shutdownCapMs: 1500,
      isShuttingDown: () => false,
      extensions,
      services: { "core.stateDir": dir, "core.slack": () => coreDeps },
      every,
    },
  });
  host.registerAll();
  await Promise.allSettled(BOOT_PHASES.flatMap((phase) => host.runBootPhase(phase)));
  await sleep(150);

  const status = () => host.status().find((row) => row.id === "slack");
  const want = leg.expect;
  const on = (name) => want[name] === "on";
  const row = status();
  check(`${label}: the plugin is on and registered, no host error`,
    row?.state === "on" && row.registered === true && row.health.errors === 0 && hostErrors.length === 0,
    JSON.stringify({ state: row?.state, reason: row?.reason, health: row?.health, hostErrors }));
  check(`${label}: features ${FEATURES.map((name) => `${name}=${want[name]}`).join(" ")}`,
    FEATURES.every((name) => ctx?.features[name] === want[name] && row?.features[name]?.state === want[name]),
    JSON.stringify(ctx?.features));

  // The census: every 3.20a route, its own handlers exactly when served, and no other.
  const seamServes = Boolean(seamLog) && mode !== "primary";
  const served = (route) => !route.features.length || route.features.some(on) || (route.path === OPEN_PATH && seamServes);
  const { routes, duplicates } = census(ctx.router);
  const wrong = [];
  for (const route of ROUTES) {
    if (!routes.has(route.key)) wrong.push(`${route.key} missing`);
    else if (served(route) ? routes.get(route.key) !== null : !sameList(routes.get(route.key) || [], route.features)) {
      wrong.push(`${route.key} ${served(route) ? "stubbed" : "served"} (${JSON.stringify(routes.get(route.key))})`);
    }
  }
  const extra = [...routes.keys()].filter((key) => !ROUTES.some((route) => route.key === key));
  const offRoutes = ROUTES.filter((route) => !served(route));
  check(`${label}: census: the 3.20a set exactly (${ROUTES.length}), ${offRoutes.length} the feature stub, the rest their own handlers`,
    wrong.length === 0 && extra.length === 0 && duplicates.length === 0, JSON.stringify({ wrong, extra, duplicates }));

  const timersOf = () => Object.fromEntries(FEATURES.map((name) => [name, status()?.features[name]?.timers]));
  // Each worker's timer while its feature is on: the Wake poll (messages), the
  // recovery tick (notifications) and the relay socket's open timer (realtime).
  const timersRight = (counts) => FEATURES.every((name) => {
    if (!on(name)) return counts[name] === 0;
    if (["messages", "notifications", "realtime"].includes(name)) return counts[name] >= 1;
    return Number.isInteger(counts[name]);
  });
  const booted = timersOf();
  check(`${label}: after boot, an off feature has no timer and each on worker has its own`,
    timersRight(booted), JSON.stringify(booted));

  // The named intervals (5.26), in registration order: the search service's
  // at register() (messages or askSlack builds it), then the reader tick and
  // the Wake poll at their boot hooks.
  const workerTimers = [
    ...(on("notifications") ? ["slack.notif-recovery"] : []),
    ...(on("messages") ? ["slack.wake-poll"] : []),
  ];
  const searchTimers = on("messages") || on("askSlack") ? ["slack.search-expiry"] : [];
  const bootTimers = [...searchTimers, ...workerTimers];
  check(`${label}: after boot, the registry lists [${bootTimers.join(", ")}] (an off feature's none)`,
    JSON.stringify(listed()) === JSON.stringify(bootTimers), JSON.stringify(lifecycle.timers()));
  const badCalls = everyCalls.filter((call) => call.ms !== EVERY_MS[call.name] || call.unref !== true);
  check(`${label}: each ctx.timers.every reached core.every as <plugin>.<name>, its row's period, unref'd`,
    everyCalls.length === bootTimers.length && badCalls.length === 0, JSON.stringify(everyCalls));

  // What else each feature owns.
  const registered = extensions.registered();
  check(`${label}: the slack notification connector exactly when notifications is on`,
    registered.connectors.includes("slack") === on("notifications") && store.connectors.has("slack") === on("notifications"),
    JSON.stringify(registered.connectors));
  check(`${label}: the WAKE activity source exactly when messages or notifications is on`,
    registered.activitySources.includes("slack") === (on("messages") || on("notifications")),
    JSON.stringify(registered.activitySources));
  check(`${label}: a relay connection exactly when realtime is on`,
    (relay.connections() > 0) === on("realtime"), `connections=${relay.connections()}`);

  let server = null;
  if (mode !== "primary") {
    const app = express();
    app.use(express.json());
    app.use(host.middleware);
    app.use((error, req, res, _next) => {
      if (host.handleBodyError(error, req, res)) return;
      res.status(error?.status || 500).json({ error: "core" });
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();

    // Every off route: the stub, for its own method, before its handlers run.
    const badStubs = [];
    for (const route of offRoutes) {
      const answer = await request(port, route.method, concrete(route.path), route.method === "get" ? {} : { body: "{}" });
      if (!isFeatureStub(answer, route.features)) badStubs.push(`${route.key} -> ${answer.status} ${answer.text.slice(0, 160)}`);
    }
    check(`${label}: every off route (${offRoutes.length}) answers 503 ${PLUGIN_ERROR_CODES.feature} naming its feature, no-store`,
      badStubs.length === 0, badStubs.join(" | "));
    const offPost = offRoutes.find((route) => route.method === "post");
    if (offPost) {
      const answer = await request(port, "post", concrete(offPost.path), { body: "{" });
      check(`${label}: a malformed JSON body on an off route answers the feature stub (${offPost.key})`,
        isFeatureStub(answer, offPost.features), `${answer.status} ${answer.text.slice(0, 160)}`);
    }
    const offGet = offRoutes.find((route) => route.method === "get");
    if (offGet) {
      const answer = await request(port, "get", concrete(offGet.path), { headers: { accept: "text/event-stream" } });
      check(`${label}: an EventSource on an off route gets 204 no-store (${offGet.key})`,
        answer.status === 204 && /no-store/.test(answer.cacheControl), `${answer.status} ${answer.cacheControl}`);
    }
    // The served GETs answer their own handlers (no token: nothing goes upstream).
    const badServed = [];
    for (const route of ROUTES.filter((r) => r.method === "get" && served(r) && r.path !== SSE_PATH)) {
      const answer = await request(port, "get", concrete(route.path));
      if (answer.status === 404 || answer.json?.error?.code === PLUGIN_ERROR_CODES.feature) {
        badServed.push(`${route.key} -> ${answer.status} ${answer.text.slice(0, 120)}`);
      }
    }
    check(`${label}: every served GET answers its own handler`, badServed.length === 0, badServed.join(" | "));
    if (seamServes) {
      const answer = await request(port, "post", OPEN_PATH, { body: JSON.stringify({ conversationId: "C0PROBE01" }) });
      check(`${label}: /api/slack/open is served by the _LOG seam while desktopOpen reads off (no team yet: ok:false, never the stub)`,
        answer.status === 200 && answer.json?.ok === false && !answer.json?.error?.code && ctx.features.desktopOpen === "off",
        `${answer.status} ${answer.text.slice(0, 160)}`);
    }
    if (!on("askSlack") && served(ROUTES.find((route) => route.path === "/api/slack/search/status"))) {
      // Searching needs no Codex: the page's status answers, its runner pathless.
      const answer = await request(port, "get", "/api/slack/search/status");
      check(`${label}: with askSlack off, Ask Slack's search status still answers: Codex unavailable, not configured`,
        answer.status === 200 && answer.json?.ok === true && answer.json.codex?.code === "codex_unavailable"
          && answer.json.codex.configured === false,
        `${answer.status} ${answer.text.slice(0, 200)}`);
    }
    const delivery = await request(port, "get", "/api/slack/messages/status");
    const transport = delivery.json?.socketDelivery?.transport;
    check(`${label}: /messages/status socketDelivery.transport is ${on("realtime") ? "relay" : "off"}`,
      transport === (on("realtime") ? "relay" : "off"), `${delivery.status} transport=${transport}`);
    const afterRequests = timersOf();
    check(`${label}: after the requests, an off feature still has no timer`, timersRight(afterRequests), JSON.stringify(afterRequests));
    if (on("notifications")) {
      // The reader's test pause (index.js resetSlackNotif "test-pause") cancels the tick.
      const paused = await request(port, "post", "/api/slack/_test/pause-recovery", { body: "{}" });
      check(`${label}: the test pause cancels slack.notif-recovery (the registry drops it)`,
        paused.status === 200 && !listed().includes("slack.notif-recovery")
          && everyCalls.find((call) => call.name === "slack.notif-recovery")?.cancels === 1,
        `${paused.status} ${JSON.stringify(lifecycle.timers())}`);
    }
  }

  // Slack turned off and on at run time (Settings, Disconnect/Connect): an off
  // feature's workers stay down.
  const runtime = host.service("slack.core")?.runtime;
  runtime.stop();
  await sleep(50);
  const stopped = timersOf();
  check(`${label}: runtime.stop() leaves no reader, Wake or socket timer`,
    stopped.messages === 0 && stopped.notifications === 0 && stopped.realtime === 0, JSON.stringify(stopped));
  check(`${label}: runtime.stop() cancels the tick and the Wake poll; the search prune stays`,
    JSON.stringify(listed()) === JSON.stringify(searchTimers)
      && everyCalls.every((call) => call.cancels === (call.name === "slack.search-expiry" ? 0 : 1)),
    JSON.stringify({ listed: listed(), everyCalls }));
  const callsBeforeStart = everyCalls.length;
  runtime.start();
  await sleep(150);
  const restarted = timersOf();
  check(`${label}: runtime.start() restarts only the on features' workers`, timersRight(restarted), JSON.stringify(restarted));
  const rearmed = everyCalls.slice(callsBeforeStart);
  check(`${label}: runtime.start() re-arms them under the same names, nothing "already registered"`,
    JSON.stringify(listed()) === JSON.stringify(bootTimers)
      && JSON.stringify(rearmed.map((call) => call.name)) === JSON.stringify(workerTimers)
      && rearmed.every((call) => call.ms === EVERY_MS[call.name] && call.unref === true)
      && status()?.health.errors === 0 && hostErrors.length === 0,
    JSON.stringify({ listed: listed(), rearmed, health: status()?.health, hostErrors }));

  // Shutdown: the host's stopAll, or (leg.registryStop) server.js's order, the
  // registry's stopAll clearing its timers first and then running the plugins
  // step, so each module's own cancel comes after and is a no-op.
  if (leg.registryStop) {
    lifecycle.register({ name: "plugins", order: { stop: 200 }, stop: () => Promise.allSettled(host.stopAll()) });
    await lifecycle.stopAll().get("plugins");
  } else {
    await Promise.allSettled(host.stopAll());
  }
  const final = status();
  check(`${label}: after stopAll, no timer at all`,
    final.timers === 0 && FEATURES.every((name) => final.features[name].timers === 0), JSON.stringify(timersOf()));
  check(`${label}: after ${leg.registryStop ? "the registry's stopAll" : "stopAll"}, the registry lists no slack timer and no stop threw`,
    listed().length === 0 && final.health.errors === 0 && hostErrors.length === 0,
    JSON.stringify({ timers: lifecycle.timers(), health: final.health, hostErrors }));
  if (server) await new Promise((resolve) => server.close(resolve));
  await relay.close();
}

const ON = Object.fromEntries(FEATURES.map((name) => [name, "on"]));
const legs = [
  { label: "all on (a probe instance asking for desktop open)", flag: true, registryStop: true, expect: { ...ON, desktopOpen: "off" } },
  { label: "messages off", flag: true, off: ["messages"], expect: { ...ON, messages: "off", desktopOpen: "off" } },
  { label: "notifications off", flag: true, off: ["notifications"], expect: { ...ON, notifications: "off", desktopOpen: "off" } },
  { label: "realtime off", flag: true, off: ["realtime"], expect: { ...ON, realtime: "off", desktopOpen: "off" } },
  { label: "askSlack unavailable (no codex)", codex: false, expect: { ...ON, askSlack: "unavailable", desktopOpen: "off" } },
  {
    label: "messages off and no codex (directory, conversations, search and history stubbed)", codex: false, off: ["messages"],
    expect: { ...ON, messages: "off", askSlack: "unavailable", desktopOpen: "off" },
  },
  {
    label: "messages and notifications off (levels and follows stubbed)", off: ["messages", "notifications"],
    expect: { ...ON, messages: "off", notifications: "off", desktopOpen: "off" },
  },
  { label: "the _LOG seam off the primary", flag: true, seam: true, expect: { ...ON, desktopOpen: "off" } },
  // A stray _LOG line on the primary never serves /api/slack/open: the route
  // stays desktopOpen's (the stub here, the flag off).
  {
    label: "the primary with a stray _LOG seam and no flag", mode: "primary", seam: true,
    expect: { ...ON, desktopOpen: "off" },
  },
  { label: "the primary owner", mode: "primary", flag: true, settings: OWNER_SETTINGS, registryStop: true, expect: { ...ON } },
];
for (const leg of legs) {
  try {
    await runLeg(leg);
  } catch (error) {
    check(`${leg.label}: ran`, false, error?.stack || String(error));
  }
}

finish("probe-slack-features");
