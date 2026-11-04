#!/usr/bin/env node
// probe-plugin-host.mjs — PURE unit for plugin-host.js, the server plugin host
// (phase 3 increment 3.3): validateManifest; the resolver's truth table over
// config/load.js's real resolveConfig (precedence with provenance, a shellOnly
// alias read from the file layer, when:"set", unlessEnv, liveData isolation, the
// platform rule, guards, requirements, features); a tool only caps.refine()
// finds; a settings change that moves `pending`, never `state`; and, through an
// in-process express app on 127.0.0.1 (no scriptorium server boots), the stub
// shapes (JSON 503 with 4.5b's top-level code and message, SSE 204 or
// destroyed, the upgrade's 503 line and JSON body, a client resetting
// mid-upgrade), the 415 helper, failure isolation, ctx.timers, the
// boot-phase order, requires.plugins (dependency first, a failure cascading,
// a failed plugin's features off), the bounded async onStop, stopBefore, the
// upgrade registry, the body-error mappers, the /plugins asset router (3.4:
// an on plugin's client/** and styles file, no-store; everything else 404) and
// the core facades (3.5, plugin-core.js: registry scoping and withdrawal, the
// DND list, targets, the spawn-env hook equal to today's key, summary fields,
// the activity fan-out, review owners, the account router, and the userAction
// token: accepted in a postJson handler, refused from a timer, expired on an
// injected clock, forged, foreign or kept past its response; 3.15: a click's
// single-use launch reservation, review activity and claim scoped to the
// owner, the Reviews evidence handle fields and readFrame's typedSinceRead);
// and (3.20b) a feature's routes and timers: ctx.router.feature (on, off,
// any-of, every method and postJson; the 503 plugin_feature_disabled stub, an
// EventSource's 204, a malformed body's stub, handlers that never run,
// featureStubOf, an undeclared name failing register()) and ctx.timers.feature
// (counts in status().features, cross-facade clear, cleared on a failure and
// on stop); and (5.19) ctx.events.publish over the real events socket: the topic
// offered before register(), a foreign or undeclared topic refused, a failed
// plugin's topic withdrawn, a taken name failing the plugin; and (5.15)
// ctx.retention.register: the provider id, its candidates kept to the plugin's
// state, a failed plugin's providers unregistered, none after stopAll; and
// (5.26) ctx.timers.every over a real createLifecycle() (a fake interval
// clock): "<plugin id>.<name>" and {unref} reach core.every, listed in
// timers(); a throw or rejection logged once by the host and counted in
// health, never by the registry (whose isFatal never sees it); counted in
// count() and a feature's timers; refusals and a duplicate live name; cancel,
// clear, markFailed and stopAll (the registry's and the host's) cancel it; one
// made after either stop is a no-op; and the fallback without core.every.
// Fake manifests with fictional ids only.
// Run: node scripts/probe-plugin-host.mjs
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import express from "express";
import { WebSocketServer } from "ws";
import { resolveConfig, settingsValue, spellingIndex } from "../config/load.js";
import {
  BOOT_PHASES, PLUGIN_ERROR_CODES, createPluginHost, featureStubOf, pluginEnvName, pluginSettingsKey, resolvePluginState,
  resolvePluginStates, validateManifest,
} from "../plugin-host.js";
import { createPluginCore } from "../plugin-core.js";
import { createLifecycle } from "../src/server/core/lifecycle.js";
import { createEventsSocket } from "../src/server/http/events-socket.js";
import { createTaskAdapters } from "../task-adapters.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

// --- fixtures -------------------------------------------------------------------
// A fixture schema, resolved by the real loader: the config adapter the host
// documents (value/source/keyOf/spelling) over resolveConfig's result.
const row = (key, env, type, extra = {}) => ({
  key, env, aliases: env.startsWith("SCRIPTORIUM_") ? [env.replace("SCRIPTORIUM_", "REPORT_VIEWER_")] : [], type,
  ...(type === "bool" ? { default: false } : {}), scope: "integration", sources: ["process", "file", "settings"],
  doc: "probe fixture row", ...extra,
});
const SCHEMA = [
  row("integrations.acme.enabled", "SCRIPTORIUM_ACME", "bool", { restartRequired: true }),
  row("integrations.acmeLegacy.enabled", "SCRIPTORIUM_ACME_LEGACY", "bool"),
  row("integrations.acmeWidget.enabled", "SCRIPTORIUM_ACME_WIDGET", "bool"),
  row("paths.acmeDir", "ACME_DIR", "path"),
  row("integrations.acme.db", "SCRIPTORIUM_ACME_DB", "path", { sources: ["process", "file"] }),
  row("integrations.acme.prefs", "SCRIPTORIUM_ACME_PREFS", "path", { sources: ["process", "file"] }),
];
const INDEX = spellingIndex(SCHEMA);
function loaderConfig({ proc = {}, file = {}, mode = "primary" } = {}) {
  const resolved = resolveConfig({ processEnv: proc, fileEnv: file, settings: {}, schema: SCHEMA, mode });
  return {
    value: (key) => resolved.values[key],
    source: (key) => resolved.sources[key],
    keyOf: (env) => INDEX.get(env)?.key ?? null,
    spelling: (key) => resolved.spellings[key]?.name,
  };
}
const settingsOf = (doc = {}) => ({ value: (key) => settingsValue(doc, key) });
const acmeOn = (value) => ({ integrations: { acme: { enabled: value } } });

const CAPS = {
  static: Object.freeze({
    platform: "darwin",
    tools: { "acme-cli": { path: "/fx/bin/acme-cli" }, gh: { path: "" } },
    apps: { Acme: "", Example: "/Applications/Example.app" },
    facilities: { opener: { available: true, via: "open" }, keychain: { available: false, via: null } },
    missing: ["gh"],
  }),
  summary: () => ({ refined: {} }),
};
const BASE = Object.freeze({
  id: "acme", title: "Acme", platforms: ["darwin", "linux"], order: 10, defaultEnabled: false,
  settingsKey: "integrations.acme.enabled",
});

function resolve(manifest = {}, { proc, file, settings, mode = "primary", platform = "darwin", caps = CAPS, plugins } = {}) {
  return resolvePluginState({
    manifest: { ...BASE, ...manifest }, config: loaderConfig({ proc, file, mode }), settings: settingsOf(settings),
    caps, platform, mode, plugins,
  });
}
const shape = (r) => `${r.state}/${r.source}/${r.reason}`;
function expect(name, r, state, source, reasonPart = "") {
  check(name, r.state === state && r.source === source && r.reason.includes(reasonPart), shape(r));
}

function captureLogger() {
  const lines = [];
  const at = (level) => (...args) => lines.push(`${level} ${args.map(String).join(" ")}`);
  return { lines, logger: { log: at("log"), info: at("info"), warn: at("warn"), error: at("error") } };
}

// --- validateManifest -----------------------------------------------------------
{
  const full = {
    ...BASE, id: "acme-tools", settingsKey: pluginSettingsKey("acme-tools"),
    enableAliases: [{ env: "REPORT_VIEWER_ACME", when: "1", shellOnly: true }, { env: "ACME_DIR", when: "set" }],
    enableByFeature: true, guard: () => ({ ok: true }), liveData: { fixtureEnv: ["SCRIPTORIUM_ACME_DB"] },
    requires: { tools: ["acme-cli", { name: "acme-ctl", unlessEnv: ["SCRIPTORIUM_ACME_DB"] }], capabilities: ["app:Example"], plugins: ["acme"] },
    optional: { tools: ["gh"] },
    features: { widget: { default: true, settingsKey: "integrations.acmeWidget.enabled", requires: { tools: ["acme-cli"] } } },
    routePrefixes: ["/api/acme-tools"], legacyPaths: ["/acme-hook"], upgradePaths: ["/api/acme-tools/socket"],
    streams: ["/api/acme-tools/events"], stateFiles: ["acme-tools.json"],
    config: [
      { key: pluginSettingsKey("acme-tools"), env: pluginEnvName("acme-tools"), restartRequired: true },
      { key: "integrations.acmeWidget.enabled", env: "SCRIPTORIUM_ACME_WIDGET", restartRequired: true },
    ],
    notifications: { sources: [{ id: "acme-tools", dndBell: true }] }, boot: "afterTasksStart", stopBefore: ["acme"], events: true,
    client: { entry: "client/index.js" }, styles: "styles.css",
    probes: { unit: ["acme-tools"], integration: ["acme-tools-browser"] }, probe: { env: { SCRIPTORIUM_ACME: "1" }, fixtures: ["acme.db"] },
    entries: ["acme-session-runner.js"],
  };
  const problems = validateManifest(full);
  check("validateManifest: a manifest using every field validates", problems.length === 0, problems.join("; "));
  check("pluginSettingsKey/pluginEnvName: a dashed id's own enable row",
    pluginSettingsKey("acme-tools") === "integrations.acmeTools.enabled" && pluginEnvName("acme-tools") === "SCRIPTORIUM_PLUGIN_ACME_TOOLS");
  const cases = [
    ["not an object", null, "not an object"],
    ["an unknown field", { ...BASE, defualtEnabled: false }, "unknown field defualtEnabled"],
    ["a bad id", { ...BASE, id: "Acme_X" }, "id must be"],
    ["no defaultEnabled", { ...BASE, defaultEnabled: undefined }, "defaultEnabled"],
    ["an unknown platform", { ...BASE, platforms: ["win32"] }, "platforms"],
    ["no settingsKey", { ...BASE, settingsKey: undefined }, "settingsKey"],
    ["an alias when", { ...BASE, enableAliases: [{ env: "SCRIPTORIUM_ACME", when: "yes" }] }, "when must be"],
    ["an enable row without restartRequired", { ...BASE, config: [{ key: "integrations.acme.enabled", env: "SCRIPTORIUM_ACME" }] }, "restartRequired"],
    ["its own row under another env", { ...BASE, settingsKey: "integrations.acme.enabled",
      config: [{ key: "integrations.acme.enabled", env: "SCRIPTORIUM_ACME", restartRequired: true }] }, "SCRIPTORIUM_PLUGIN_ACME"],
    ["a pattern route prefix", { ...BASE, routePrefixes: ["/api/acme/:id"] }, "routePrefixes"],
    ["the bare /api prefix", { ...BASE, routePrefixes: ["/api"] }, "not a plugin's own prefix"],
    ["an unknown boot phase", { ...BASE, boot: "early" }, "boot must be"],
    ["stopBefore itself", { ...BASE, stopBefore: ["acme"] }, "stopBefore names the plugin itself"],
    ["an events topic list (5.19: a boolean; the topic is the id)", { ...BASE, events: ["acme"] }, "events must be a boolean"],
    ["a client outside client/", { ...BASE, client: { entry: "../x.js" } }, "client must be"],
    ["a client listing legacyModules (deleted in 4.28b)", { ...BASE, client: { entry: "client/index.js", legacyModules: [] } }, "client must be"],
    ["a stylesheet not named styles.css (the fingerprint hashes only that)", { ...BASE, styles: "client/theme.css" }, "styles must be"],
    ["a requirement kind", { ...BASE, requires: { apps: ["Example"] } }, "unknown kind apps"],
    ["an unlessEnv that is not a name", { ...BASE, requires: { tools: [{ name: "x", unlessEnv: ["lower"] }] } }, "unlessEnv"],
    ["a feature without default", { ...BASE, features: { widget: {} } }, "default must be a boolean"],
    ["a liveData shape", { ...BASE, liveData: { fixtures: [] } }, "liveData"],
    ["a state file path", { ...BASE, stateFiles: ["../acme.json"] }, "stateFiles"],
    ["a core-only notification source (3.5)", { ...BASE, notifications: { sources: [{ id: "agent", dndBell: true }] } },
      "agent is a core-only source"],
  ];
  for (const [name, manifest, part] of cases) {
    const found = validateManifest(manifest);
    check(`validateManifest refuses ${name}`, found.some((p) => p.includes(part)), found.join("; ") || "no problem");
  }
}

// --- the resolver: precedence with provenance -------------------------------------
expect("nothing set: off by default", resolve(), "off", "default", "not enabled");
expect("settings.json true: on (settings)", resolve({}, { settings: acmeOn(true) }), "on", "settings", "settings");
expect("settings.json false: off (settings)", resolve({}, { settings: acmeOn(false) }), "off", "settings", "settings: off");
expect("env file =1 beats settings false (file)", resolve({}, { file: { SCRIPTORIUM_ACME: "1" }, settings: acmeOn(false) }),
  "on", "file", "env SCRIPTORIUM_ACME");
expect("env file =0 beats settings true (off, file)", resolve({}, { file: { SCRIPTORIUM_ACME: "0" }, settings: acmeOn(true) }),
  "off", "file", "env SCRIPTORIUM_ACME=0");
expect("process =0 beats the file's =1 (off, process)", resolve({}, { proc: { SCRIPTORIUM_ACME: "0" }, file: { SCRIPTORIUM_ACME: "1" } }),
  "off", "process", "=0");
expect("process =1 in the legacy spelling: on, named by that spelling",
  resolve({}, { proc: { REPORT_VIEWER_ACME: "1" }, settings: acmeOn(false) }), "on", "process", "env REPORT_VIEWER_ACME");
expect("a set-but-empty process value blocks settings (the loader's rule): off, process",
  resolve({}, { proc: { SCRIPTORIUM_ACME: "" }, settings: acmeOn(true) }), "off", "process", "=0");
expect("defaultEnabled true with nothing set: on (default)", resolve({ defaultEnabled: true }), "on", "default", "default");

// --- aliases ----------------------------------------------------------------------
{
  const legacy = { enableAliases: [{ env: "REPORT_VIEWER_ACME_LEGACY", when: "1" }] };
  expect("an alias =1 on its own row: on (process)", resolve(legacy, { proc: { REPORT_VIEWER_ACME_LEGACY: "1" } }),
    "on", "process", "env REPORT_VIEWER_ACME_LEGACY");
  expect("an alias =1 from the env file: on (file)", resolve(legacy, { file: { REPORT_VIEWER_ACME_LEGACY: "1" } }), "on", "file");
  expect("an alias =0 beats the canonical =1 and settings: off",
    resolve(legacy, { proc: { REPORT_VIEWER_ACME_LEGACY: "0" }, file: { SCRIPTORIUM_ACME: "1" }, settings: acmeOn(true) }),
    "off", "process", "env REPORT_VIEWER_ACME_LEGACY=0");

  const shellOnlyOther = { enableAliases: [{ env: "REPORT_VIEWER_ACME_LEGACY", when: "1", shellOnly: true }] };
  expect("a shellOnly alias read from the file layer: off", resolve(shellOnlyOther, { file: { REPORT_VIEWER_ACME_LEGACY: "1" } }),
    "off", "default", "not enabled");
  expect("a shellOnly alias from the process env: on", resolve(shellOnlyOther, { proc: { REPORT_VIEWER_ACME_LEGACY: "1" } }), "on", "process");
  const shellOnlySame = { enableAliases: [{ env: "REPORT_VIEWER_ACME", when: "1", shellOnly: true }] };
  expect("a shellOnly alias on the settingsKey row: the file's =1 in either spelling is off",
    resolve(shellOnlySame, { file: { SCRIPTORIUM_ACME: "1" } }), "off", "default");
  expect("... while settings.json still counts", resolve(shellOnlySame, { file: { REPORT_VIEWER_ACME: "1" }, settings: acmeOn(true) }),
    "on", "settings");

  const setAlias = { enableAliases: [{ env: "ACME_DIR", when: "set" }] };
  expect("when:\"set\": a non-empty value in the shell: on", resolve(setAlias, { proc: { ACME_DIR: "/fx/reports" } }), "on", "process", "env ACME_DIR");
  expect("when:\"set\": in the env file: on", resolve(setAlias, { file: { ACME_DIR: "/fx/reports" } }), "on", "file");
  expect("when:\"set\": set but empty: off", resolve(setAlias, { proc: { ACME_DIR: "" } }), "off", "default");
  expect("when:\"set\": only settings.json's path row (not an env alias): off",
    resolve(setAlias, { settings: { paths: { acmeDir: "/fx/reports" } } }), "off", "default");
}

// --- guard, liveData, requirements, platform --------------------------------------
{
  let guardCalls = 0;
  const guarded = {
    guard: ({ isPrimary }) => {
      guardCalls += 1;
      return isPrimary ? { ok: true } : { ok: false, reason: "needs the acme fixture" };
    },
  };
  expect("a guard that refuses: off (guard: …)", resolve(guarded, { proc: { SCRIPTORIUM_ACME: "1" }, mode: "dev" }),
    "off", "process", "guard: needs the acme fixture");
  expect("the same guard on the primary: on", resolve(guarded, { proc: { SCRIPTORIUM_ACME: "1" } }), "on", "process");
  guardCalls = 0;
  resolve(guarded);
  check("a guard is never consulted for a plugin nobody enabled", guardCalls === 0, `${guardCalls} calls`);
  expect("a guard that throws: off, never a crash", resolve({ guard: () => { throw new Error("boom"); } }, { proc: { SCRIPTORIUM_ACME: "1" } }),
    "off", "process", "guard: threw: boom");

  const live = { liveData: { fixtureEnv: ["SCRIPTORIUM_ACME_DB", "SCRIPTORIUM_ACME_PREFS"] } };
  const on = { SCRIPTORIUM_ACME: "1" };
  expect("liveData on a dev instance with no fixture env: off (isolated)", resolve(live, { proc: on, mode: "dev" }),
    "off", "process", "isolated: a dev instance needs SCRIPTORIUM_ACME_DB and SCRIPTORIUM_ACME_PREFS");
  expect("liveData with only one of its fixtures: off", resolve(live, { proc: { ...on, SCRIPTORIUM_ACME_DB: "/fx/a.db" }, mode: "probe" }),
    "off", "process", "isolated");
  expect("liveData with every fixture (one from the file): on",
    resolve(live, { proc: { ...on, SCRIPTORIUM_ACME_DB: "/fx/a.db" }, file: { SCRIPTORIUM_ACME_PREFS: "/fx/p" }, mode: "dev" }), "on", "process");
  expect("liveData on the primary needs no fixture: on", resolve(live, { proc: on }), "on", "process");
  expect("liveData: true is primary only", resolve({ liveData: true }, { proc: on, mode: "probe" }), "off", "process", "primary instance only");
  // A fixture-backed plugin with a soft app (the whatsapp shape): the data is a
  // file, so a missing app is reported only, and the fixture env is the wall.
  const soft = { ...live, optional: { capabilities: ["app:Acme"] } };
  const fixtures = { SCRIPTORIUM_ACME_DB: "/fx/a.db", SCRIPTORIUM_ACME_PREFS: "/fx/p" };
  const softOn = resolve(soft, { proc: { ...on, ...fixtures }, mode: "probe" });
  check("liveData fixtures + a soft app that is missing: on, optionalMissing names it",
    softOn.state === "on" && softOn.optionalMissing.join() === "capability app:Acme", JSON.stringify(softOn));
  const softPresent = resolve({ ...live, optional: { capabilities: ["app:Example"] } }, { proc: { ...on, ...fixtures }, mode: "probe" });
  check("  the app present: on, nothing missing", softPresent.state === "on" && softPresent.optionalMissing.length === 0,
    JSON.stringify(softPresent));
  expect("the same with no fixture on an isolated instance: off (isolated)",
    resolve(soft, { proc: on, mode: "probe" }), "off", "process", "isolated");

  const unless = { requires: { tools: [{ name: "acme-ctl", unlessEnv: ["SCRIPTORIUM_ACME_DB"] }] } };
  expect("unlessEnv: no tool and no fixture env: unavailable", resolve(unless, { proc: on }), "unavailable", "process", "missing tool acme-ctl");
  expect("unlessEnv: the fixture env stands in for the tool: on", resolve(unless, { proc: { ...on, SCRIPTORIUM_ACME_DB: "/fx/a.db" } }), "on", "process");
  // The wechat shape (3.7): macOS only, and one fixture that both lifts the
  // isolated wall (liveData) and stands in for the required tool (unlessEnv).
  const badge = {
    platforms: ["darwin"], liveData: { fixtureEnv: ["SCRIPTORIUM_ACME_DB"] },
    requires: { tools: [{ name: "acme-ctl", unlessEnv: ["SCRIPTORIUM_ACME_DB"] }] },
  };
  const fxDb = { SCRIPTORIUM_ACME_DB: "/fx/a.db" };
  expect("darwin-only with a fixture-backed tool, on linux: unavailable (platform), fixture or not",
    resolve(badge, { proc: { ...on, ...fxDb }, platform: "linux", mode: "probe" }), "unavailable", "process", "platform: linux (needs darwin)");
  expect("  on darwin, the fixture and no tool: on, on the primary",
    resolve(badge, { proc: { ...on, ...fxDb } }), "on", "process");
  expect("  and on an isolated instance (the fixture lifts the wall too)",
    resolve(badge, { proc: { ...on, ...fxDb }, mode: "probe" }), "on", "process");
  expect("  neither the tool nor the fixture, on the primary: unavailable (missing tool)",
    resolve(badge, { proc: on }), "unavailable", "process", "missing tool acme-ctl");
  expect("a present tool: on", resolve({ requires: { tools: ["acme-cli"] } }, { proc: on }), "on", "process");
  expect("capabilities: a missing app and a facility that is not there",
    resolve({ requires: { capabilities: ["app:Acme", "keychain", "app:Example", "opener"] } }, { proc: on }),
    "unavailable", "process", "missing capability app:Acme, capability keychain");
  const optional = resolve({ optional: { tools: ["gh"] } }, { proc: on });
  check("an optional tool that is missing is reported only", optional.state === "on" && optional.optionalMissing.join() === "tool gh",
    JSON.stringify(optional));
  expect("a required plugin that is not on: unavailable", resolve({ requires: { plugins: ["acme-base"] } }, { proc: on, plugins: { "acme-base": "off" } }),
    "unavailable", "process", "missing plugin acme-base");

  expect("platform: darwin-only on linux is unavailable even when enabled (provenance kept)",
    resolve({ platforms: ["darwin"] }, { proc: on, platform: "linux" }), "unavailable", "process", "platform: linux (needs darwin)");
  expect("platform comes before an env =0", resolve({ platforms: ["darwin"] }, { proc: { SCRIPTORIUM_ACME: "0" }, platform: "linux" }),
    "unavailable", "process", "platform");
  expect("an enabled plugin with a guard that also fails its requirement reports the guard first",
    resolve({ ...guarded, requires: { tools: ["acme-ctl"] } }, { proc: on, mode: "dev" }), "off", "process", "guard:");
}

// --- features -----------------------------------------------------------------------
{
  const manifest = {
    features: {
      widget: { default: true },
      gizmo: { default: false, settingsKey: "integrations.acmeWidget.enabled" },
      dial: { default: true, requires: { tools: ["acme-ctl"] } },
      knob: { default: true, guard: () => ({ ok: false, reason: "primary only" }) },
    },
  };
  const r = resolve(manifest, { proc: { SCRIPTORIUM_ACME: "1" }, settings: { integrations: { acmeWidget: { enabled: true } } } });
  const f = r.features;
  check("features inside an on plugin: default, settings, a missing requirement, a guard",
    f.widget.state === "on" && f.widget.source === "default" && f.gizmo.state === "on" && f.gizmo.source === "settings"
      && f.dial.state === "unavailable" && f.dial.reason === "missing tool acme-ctl" && f.knob.state === "off" && f.knob.reason === "guard: primary only",
    JSON.stringify(f));
  const zero = resolve(manifest, { proc: { SCRIPTORIUM_ACME: "1", SCRIPTORIUM_ACME_WIDGET: "0" }, settings: { integrations: { acmeWidget: { enabled: true } } } });
  check("a feature's env =0 beats its settings value", zero.features.gizmo.state === "off" && zero.features.gizmo.source === "process",
    JSON.stringify(zero.features.gizmo));
  const off = resolve(manifest);
  check("a plugin that is not on has every feature off", Object.values(off.features).every((x) => x.state === "off" && x.reason === "plugin off"),
    JSON.stringify(off.features));
}

// --- enableByFeature: a feature asked for makes its plugin a candidate (3.9) ---------
{
  const features = {
    widget: { default: true },
    gizmo: {
      default: false, settingsKey: "integrations.acmeWidget.enabled",
      enableAliases: [{ env: "REPORT_VIEWER_ACME_LEGACY", when: "1" }],
    },
  };
  const byFeature = { enableByFeature: true, features };
  expect("enableByFeature: nothing asked is off (a feature's default never counts)", resolve(byFeature), "off", "default", "not enabled");
  const asked = resolve(byFeature, { proc: { SCRIPTORIUM_ACME_WIDGET: "1" } });
  expect("enableByFeature: a feature's own env row makes the plugin a candidate", asked, "on", "process", "feature gizmo: env SCRIPTORIUM_ACME_WIDGET");
  check("enableByFeature: ... the asking feature is on and the others resolve as usual",
    asked.features.gizmo.state === "on" && asked.features.widget.state === "on" && asked.features.widget.source === "default",
    JSON.stringify(asked.features));
  expect("enableByFeature: ... a feature's alias in the env file", resolve(byFeature, { file: { REPORT_VIEWER_ACME_LEGACY: "1" } }),
    "on", "file", "feature gizmo: env REPORT_VIEWER_ACME_LEGACY");
  expect("enableByFeature: ... a feature's settings.json value",
    resolve(byFeature, { settings: { integrations: { acmeWidget: { enabled: true } } } }), "on", "settings", "feature gizmo: settings");
  expect("enableByFeature: the plugin's own =0 still wins",
    resolve(byFeature, { proc: { SCRIPTORIUM_ACME: "0", SCRIPTORIUM_ACME_WIDGET: "1" } }), "off", "process", "env SCRIPTORIUM_ACME=0");
  expect("enableByFeature: the plugin's own settings false still wins",
    resolve(byFeature, { proc: { SCRIPTORIUM_ACME_WIDGET: "1" }, settings: acmeOn(false) }), "off", "settings", "settings: off");
  const featureZero = resolve(byFeature, { proc: { SCRIPTORIUM_ACME: "1", SCRIPTORIUM_ACME_WIDGET: "0" } });
  check("enableByFeature: a feature's =0 turns that feature off, never its plugin",
    featureZero.state === "on" && featureZero.features.gizmo.state === "off" && featureZero.features.widget.state === "on", shape(featureZero));
  expect("enableByFeature: the plugin's own guard still applies",
    resolve({ ...byFeature, guard: () => ({ ok: false, reason: "primary only" }) }, { proc: { SCRIPTORIUM_ACME_WIDGET: "1" } }),
    "off", "process", "guard: primary only");
  expect("without enableByFeature a feature's row never enables its plugin", resolve({ features }, { proc: { SCRIPTORIUM_ACME_WIDGET: "1" } }),
    "off", "default", "not enabled");
  check("validateManifest: enableByFeature must be a boolean",
    validateManifest({ ...BASE, enableByFeature: "yes" }).some((p) => p.includes("enableByFeature must be a boolean")));
}

// --- liveSetting: a 2.9b live gate never keeps the plugin unregistered (3.20a) ------------
{
  const live = { liveSetting: true };
  expect("liveSetting: settings.json false still registers it (the plugin gates itself)",
    resolve(live, { settings: acmeOn(false) }), "on", "settings", "settings: off (live setting");
  expect("liveSetting: nothing set (the default) registers it too", resolve(live), "on", "default", "unset (live setting");
  expect("liveSetting: settings.json true", resolve(live, { settings: acmeOn(true) }), "on", "settings", "settings");
  expect("liveSetting: an env =0 still turns it off", resolve(live, { proc: { SCRIPTORIUM_ACME: "0" }, settings: acmeOn(true) }),
    "off", "process", "env SCRIPTORIUM_ACME=0");
  expect("liveSetting: ... in the env file too", resolve(live, { file: { SCRIPTORIUM_ACME: "0" } }), "off", "file", "env SCRIPTORIUM_ACME=0");
  expect("liveSetting: its guard still applies", resolve({ ...live, guard: () => ({ ok: false, reason: "primary only" }) }),
    "off", "default", "guard: primary only");
  check("validateManifest: liveSetting must be a boolean",
    validateManifest({ ...BASE, liveSetting: "yes" }).some((p) => p.includes("liveSetting must be a boolean")));
  const doc = acmeOn(false);
  const liveHost = createPluginHost({
    manifests: [{ manifest: { ...BASE, liveSetting: true }, server: { register() {} } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(doc), mode: "primary", core: { logger: captureLogger().logger },
  });
  liveHost.registerAll();
  doc.integrations.acme.enabled = true;
  const liveRow = liveHost.status()[0];
  check("liveSetting: registered, and a settings change is never pending (the plugin applies it live)",
    liveRow.state === "on" && liveRow.registered === true && liveRow.pending === false, JSON.stringify(liveRow));
}

// --- resolvePluginStates: dependencies, cycles, invalid manifests, order --------------
{
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, ...extra });
  const states = resolvePluginStates({
    manifests: [
      m("acme-top", 30, { requires: { plugins: ["acme-base"] } }),
      { manifest: m("acme-base", 20), server: null },
      m("acme-needs-off", 40, { requires: { plugins: ["acme-off"] } }),
      m("acme-off", 50, { defaultEnabled: false }),
      m("acme-c", 60, { requires: { plugins: ["acme-d"] } }),
      m("acme-d", 61, { requires: { plugins: ["acme-c"] } }),
      { ...m("acme-bad", 5), boot: "whenever" },
    ],
    config: loaderConfig(), settings: settingsOf(), caps: CAPS, mode: "primary",
  });
  const s = (id) => states.get(id)?.state;
  check("resolvePluginStates: a dependency resolves first, in either input order", s("acme-top") === "on" && s("acme-base") === "on");
  check("resolvePluginStates: a dependency that is off leaves its dependant unavailable",
    s("acme-needs-off") === "unavailable" && states.get("acme-needs-off").reason === "missing plugin acme-off");
  check("resolvePluginStates: a cycle is unavailable, never a hang", s("acme-c") === "unavailable" && s("acme-d") === "unavailable");
  check("resolvePluginStates: an invalid manifest is failed (invalid manifest: …)",
    s("acme-bad") === "failed" && states.get("acme-bad").reason.startsWith("invalid manifest:"), states.get("acme-bad")?.reason);
  check("resolvePluginStates: sorted by order, then id (an invalid one last)",
    [...states.keys()].join() === "acme-base,acme-top,acme-needs-off,acme-off,acme-c,acme-d,acme-bad", [...states.keys()].join());

  // optional.plugins and a feature's requires.plugins read the other plugins'
  // states too (not only requires.plugins), and a soft edge back is no cycle.
  const soft = resolvePluginStates({
    manifests: [
      m("acme-linked", 10, {
        optional: { plugins: ["acme-base", "acme-off"] },
        features: {
          linked: { default: true, requires: { plugins: ["acme-base"] } },
          dark: { default: true, requires: { plugins: ["acme-off"] } },
        },
      }),
      m("acme-base", 20, { optional: { plugins: ["acme-linked"] } }),
      m("acme-off", 50, { defaultEnabled: false }),
    ],
    config: loaderConfig(), settings: settingsOf(), caps: CAPS, mode: "primary",
  });
  const linked = soft.get("acme-linked");
  check("resolvePluginStates: a feature requiring an on plugin is on, one requiring an off plugin unavailable",
    linked?.state === "on" && linked.features.linked.state === "on" && linked.features.dark.state === "unavailable"
      && linked.features.dark.reason === "missing plugin acme-off", JSON.stringify(linked));
  check("resolvePluginStates: optional.plugins lists only the plugins that are not on",
    JSON.stringify(linked?.optionalMissing) === JSON.stringify(["plugin acme-off"])
      && soft.get("acme-base")?.state === "on" && soft.get("acme-base").optionalMissing.length === 0,
    JSON.stringify([linked?.optionalMissing, soft.get("acme-base")]));
}

// --- a tool only caps.refine() finds; pending moves, state does not --------------------
{
  const refinedCaps = { ...CAPS, summary: () => ({ refined: { "acme-ctl": { path: "/fx/login/acme-ctl", note: "login shell" } } }) };
  const host = createPluginHost({
    manifests: [{ manifest: { ...BASE, requires: { tools: ["acme-ctl"] } }, server: { register() {} } }],
    caps: refinedCaps, config: loaderConfig({ proc: { SCRIPTORIUM_ACME: "1" } }), settings: settingsOf(), mode: "primary",
    core: { logger: captureLogger().logger },
  });
  host.registerAll();
  const [row0] = host.status();
  check("a tool only the login shell found leaves the plugin unavailable, its reason saying restart to enable",
    row0.state === "unavailable" && row0.reason.includes("missing tool acme-ctl") && row0.reason.includes("restart to enable")
      && row0.registered === false && host.publicList()[0].state === "unavailable", JSON.stringify(row0));

  const doc = acmeOn(false);
  const pendingHost = createPluginHost({
    manifests: [{ manifest: { ...BASE, features: { gizmo: { default: false, settingsKey: "integrations.acmeWidget.enabled" } } }, server: { register() {} } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(doc), mode: "primary", core: { logger: captureLogger().logger },
  });
  pendingHost.registerAll();
  const listBefore = JSON.stringify(pendingHost.publicList());
  check("before a settings change: off, nothing pending", pendingHost.status()[0].state === "off" && pendingHost.status()[0].pending === false);
  doc.integrations.acme.enabled = true;
  doc.integrations.acmeWidget = { enabled: true };
  const after = pendingHost.status()[0];
  check("a settings change moves pending, never state (until a restart)",
    after.state === "off" && after.pending === true && after.registered === false && JSON.stringify(pendingHost.publicList()) === listBefore,
    JSON.stringify(after));
  check("... and a feature's own settings key moves the feature's pending", after.features.gizmo.pending === true, JSON.stringify(after.features));
  const envHost = createPluginHost({
    manifests: [{ manifest: BASE, server: null }], caps: CAPS, config: loaderConfig({ proc: { SCRIPTORIUM_ACME: "0" } }),
    settings: settingsOf(doc), mode: "primary", core: { logger: captureLogger().logger },
  });
  check("an env line that decides the key leaves a settings change not pending", envHost.status()[0].pending === false);
  const featureDoc = {};
  const byFeatureHost = createPluginHost({
    manifests: [{
      manifest: { ...BASE, enableByFeature: true, features: { gizmo: { default: false, settingsKey: "integrations.acmeWidget.enabled" } } },
      server: { register() {} },
    }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(featureDoc), mode: "primary", core: { logger: captureLogger().logger },
  });
  byFeatureHost.registerAll();
  featureDoc.integrations = { acmeWidget: { enabled: true } };
  const byFeatureRow = byFeatureHost.status()[0];
  check("enableByFeature: a feature's settings change moves its plugin's pending too, never its state",
    byFeatureRow.state === "off" && byFeatureRow.pending === true && byFeatureRow.features.gizmo.pending === true, JSON.stringify(byFeatureRow));
}

// --- no plugins: every entry point is a pass-through ------------------------------------
{
  const host = createPluginHost({ manifests: [], caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary" });
  let nexted = false;
  host.middleware({ path: "/api/terminals", headers: {} }, {}, () => {
    nexted = true;
  });
  host.registerAll();
  check("no plugins: the middleware calls next, upgrade and handleBodyError decline, every list is empty",
    nexted && host.upgrade({ url: "/api/terminals/x/socket" }, {}, null) === false
      && host.handleBodyError(new Error("x"), { path: "/api/x" }, {}) === false
      && host.publicList().length === 0 && host.status().length === 0 && host.stopAll().length === 0
      && host.socketServers().length === 0 && host.sseClients().length === 0 && host.summaryLine() === "" && host.runBootPhase("late").length === 0);
}

// --- the HTTP host: dispatch, stubs, 415, failure isolation, timers, upgrades ----------
function request(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolveRequest) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolveRequest({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolveRequest({ error: error.code || error.message }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// An EventSource-shaped GET: a 200 resolves once "event: connected" arrives.
function openStream(port, urlPath) {
  return new Promise((resolveStream) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: urlPath, headers: { Accept: "text/event-stream" }, agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        res.on("end", () => resolveStream({ status: res.statusCode, headers: res.headers }));
        return;
      }
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.includes("event: connected")) resolveStream({ status: 200, headers: res.headers, text, close: () => req.destroy() });
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolveStream({ error: error.code || error.message }));
    req.end();
  });
}

// A raw WebSocket upgrade: everything the server wrote before the socket closed.
function rawUpgrade(port, urlPath, { keepMs = 300 } = {}) {
  return new Promise((resolveUpgrade) => {
    let data = "";
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${urlPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("error", () => {});
    const timer = setTimeout(() => socket.destroy(), keepMs);
    socket.on("close", () => {
      clearTimeout(timer);
      resolveUpgrade(data);
    });
  });
}

const { lines: logs, logger } = captureLogger();
const alphaWss = new WebSocketServer({ noServer: true });
const alphaConnections = [];
alphaWss.on("connection", (ws, _req, match) => {
  alphaConnections.push(match);
  ws.terminate();
});
const alpha = { ctx: null, ticks: 0, timeoutFired: false, interval: null, flushes: 0 };
const betaCalls = [];
const deltaTimerFired = { value: false };
const fakePlatform = Object.freeze({ name: "darwin" });
const httpManifests = [
  {
    manifest: {
      ...BASE, id: "alpha", title: "Alpha", order: 10, defaultEnabled: true, settingsKey: pluginSettingsKey("alpha"),
      routePrefixes: ["/api/alpha"], legacyPaths: ["/alpha-legacy"], upgradePaths: ["/api/alpha/socket"], streams: ["/api/alpha/events"],
      stateFiles: ["alpha-legacy.json"], boot: "afterTasksStart", client: { entry: "client/index.js" }, styles: "styles.css",
    },
    server: {
      register(ctx) {
        alpha.ctx = ctx;
        ctx.router.get("/api/alpha/ping", (_req, res) => res.json({ ok: true, plugin: ctx.id }));
        ctx.router.postJson("/api/alpha/act", (req, res) => res.json({ ok: true, got: req.body?.n }));
        ctx.router.postJson("/api/alpha/strict", (_req, res) => res.json({ ok: true }));
        ctx.mountLegacy("/alpha-legacy", (_req, res) => res.json({ ok: true, legacy: true }));
        ctx.router.get("/api/alpha/events", (req, res) => {
          ctx.streams.sse(req, res, { retryMs: 500 }).send("connected", { plugin: ctx.id });
        });
        ctx.upgrades.register("/api/alpha/socket", alphaWss);
        ctx.bodyErrors.register("/api/alpha/strict", (_error, _req, res) => {
          res.status(422).json({ ok: false, code: "alpha_bad_json" });
        });
        ctx.services.provide("alpha.echo", (x) => x);
        alpha.interval = ctx.timers.setInterval(() => {
          alpha.ticks += 1;
        }, 15);
        ctx.timers.setTimeout(() => {
          alpha.timeoutFired = true;
        }, 5);
        ctx.timers.setTimeout(() => {
          throw new Error("a timer that throws on purpose");
        }, 5);
        ctx.lifecycle.onFlush(() => {
          alpha.flushes += 1;
        });
      },
    },
  },
  {
    manifest: {
      ...BASE, id: "beta", title: "Beta", order: 20, defaultEnabled: false, settingsKey: pluginSettingsKey("beta"),
      routePrefixes: ["/api/beta"], streams: ["/api/beta/events"], upgradePaths: ["/api/beta/socket"],
    },
    server: { register: (ctx) => betaCalls.push(ctx) },
  },
  {
    manifest: {
      ...BASE, id: "gamma", title: "Gamma", order: 30, defaultEnabled: true, settingsKey: pluginSettingsKey("gamma"),
      routePrefixes: ["/api/gamma"], requires: { tools: ["acme-ctl"] },
    },
    server: { register: (ctx) => betaCalls.push(ctx) },
  },
  {
    manifest: {
      ...BASE, id: "delta", title: "Delta", order: 40, defaultEnabled: true, settingsKey: pluginSettingsKey("delta"),
      routePrefixes: ["/api/delta"], streams: ["/api/delta/events"], upgradePaths: ["/api/delta/socket"],
    },
    server: {
      register(ctx) {
        ctx.services.provide("delta.thing", 1);
        ctx.timers.setTimeout(() => {
          deltaTimerFired.value = true;
        }, 5);
        throw new Error("delta exploded on purpose");
      },
    },
  },
];
const buildHttpHost = () => createPluginHost({
  manifests: httpManifests, caps: CAPS, config: loaderConfig(), settings: settingsOf(), platform: fakePlatform, mode: "primary",
  core: { logger, stateDir: "/fx/state", secrets: { fake: true }, shutdownCapMs: 500, isShuttingDown: () => false },
});
const host = buildHttpHost();
{
  const list = host.publicList();
  check("publicList: {id, state, client, styles, features} per plugin, nothing per-boot",
    list.every((entry) => Object.keys(entry).join() === "id,state,client,styles,features")
      && list[0].client === "/plugins/alpha/client/index.js" && list[0].styles === "/plugins/alpha/styles.css" && list[1].client === null,
    JSON.stringify(list));
  check("publicList is the same for the same inputs (stable across boots)", JSON.stringify(buildHttpHost().publicList()) === JSON.stringify(list));
}
host.registerAll();
{
  const st = Object.fromEntries(host.status().map((s) => [s.id, s]));
  check("registerAll: only the plugins that are on run register(); off and unavailable never do", betaCalls.length === 0
    && st.beta.registered === false && st.beta.timers === 0 && st.beta.streams === 0 && st.gamma.registered === false, JSON.stringify(betaCalls.length));
  check("failure isolation: a throw in register() marks only that plugin failed (logged)",
    st.delta.state === "failed" && st.delta.reason === "register() threw: delta exploded on purpose" && st.delta.registered === false
      && st.alpha.state === "on" && st.alpha.registered === true && st.alpha.status === "booting"
      && logs.some((l) => l.includes("[plugins] delta failed: register() threw: delta exploded on purpose")),
    JSON.stringify({ delta: st.delta, alpha: st.alpha.status }));
  check("failure isolation: the failed plugin's timers are cleared and its services withdrawn",
    st.delta.timers === 0 && alpha.ctx.services.get("delta.thing") === undefined && typeof alpha.ctx.services.get("alpha.echo") === "function");
  check("summaryLine names each state", host.summaryLine() === "[plugins] on=alpha off=beta unavailable=gamma failed=delta", host.summaryLine());
  check("isOn: on and registered only", host.isOn("alpha") && !host.isOn("beta") && !host.isOn("delta") && !host.isOn("nobody"));
  check("service(name): core reads an on plugin's service; a failed plugin's is withdrawn, an unknown name undefined",
    typeof host.service("alpha.echo") === "function" && host.service("delta.thing") === undefined && host.service("nobody.here") === undefined);
  check("ctx: platform adapter, secrets, caps view, mode",
    alpha.ctx.platform === fakePlatform && alpha.ctx.secrets.fake === true && alpha.ctx.caps.static.platform === "darwin"
      && alpha.ctx.caps.summary().refined !== undefined && alpha.ctx.isPrimary === true && alpha.ctx.isShuttingDown() === false);
  check("ctx.statePath: new state under plugins/<id>/, a manifest stateFile where it is",
    alpha.ctx.statePath("cache.json") === "/fx/state/plugins/alpha/cache.json" && alpha.ctx.statePath("alpha-legacy.json") === "/fx/state/alpha-legacy.json");
  let threw = false;
  try {
    alpha.ctx.statePath("../secrets.json");
  } catch {
    threw = true;
  }
  check("ctx.statePath refuses a path out of its directory", threw);
  alpha.ctx.logger.warn("hello from alpha");
  check("ctx.logger is prefixed", logs.some((l) => l === "warn [plugin:alpha] hello from alpha"), logs.at(-1));
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(host.middleware);
// The /plugins asset router over a fixture tree (alpha on, beta off, delta failed).
const assetRoot = tmpDir("plugin-assets", { reap: true });
for (const [rel, text] of Object.entries({
  "plugins/index.js": "export const PLUGINS = [];\n",
  "plugins/alpha/manifest.js": "export default {};\n",
  "plugins/alpha/server/index.js": "export function register() {}\n",
  "plugins/alpha/client/index.js": "export function activate() {}\n",
  "plugins/alpha/client/parts/view.js": "export const VIEW = 1;\n",
  "plugins/alpha/client/.hidden.js": "export const HIDDEN = 1;\n",
  "plugins/alpha/styles.css": ".alpha-chip { color: red; }\n",
  "plugins/alpha/other.css": ".alpha-other {}\n",
  "plugins/beta/client/index.js": "export function activate() {}\n",
  "plugins/beta/styles.css": ".beta-chip {}\n",
  "plugins/delta/client/index.js": "export function activate() {}\n",
})) {
  fs.mkdirSync(path.dirname(path.join(assetRoot, rel)), { recursive: true });
  fs.writeFileSync(path.join(assetRoot, rel), text);
}
app.use("/plugins", host.assetRouter({ rootDir: assetRoot, setHeaders: (res) => res.setHeader("Cache-Control", "no-store") }));
app.get("/api/core/ping", (_req, res) => res.json({ ok: true, core: true }));
app.use((error, req, res, _next) => {
  if (host.handleBodyError(error, req, res)) return;
  res.status(error.status || 500).json({ error: "core", status: error.status || 500 });
});
const server = http.createServer(app);
const upgradeLog = [];
server.on("upgrade", (req, socket, head) => {
  // What the socket had for 'error' before and after the host took it (the
  // http server drops its own listener before 'upgrade').
  const errorListeners = socket.listenerCount("error");
  const took = host.upgrade(req, socket, head);
  upgradeLog.push([req.url, took, errorListeners, socket.listenerCount("error")]);
  if (!took) socket.destroy();
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const { port } = server.address();
const JSON_HEADERS = { "Content-Type": "application/json" };

{
  const ping = await request(port, "GET", "/api/alpha/ping");
  check("dispatch: an on plugin's route answers through its router", ping.status === 200 && ping.json?.plugin === "alpha", JSON.stringify(ping));
  const core = await request(port, "GET", "/api/core/ping");
  check("dispatch: a path no plugin owns falls through to core", core.status === 200 && core.json?.core === true);
  const unrouted = await request(port, "GET", "/api/alpha/nothing-here");
  check("dispatch: an owned path the router lacks falls through (express 404)", unrouted.status === 404, String(unrouted.status));
  const legacy = await request(port, "GET", "/alpha-legacy");
  check("mountLegacy: a declared legacy path answers", legacy.status === 200 && legacy.json?.legacy === true);

  const served = (r, text) => r.status === 200 && r.text === text && r.headers?.["cache-control"] === "no-store";
  const entry = await request(port, "GET", "/plugins/alpha/client/index.js");
  check("assets: an on plugin's client entry is served, no-store, as JavaScript",
    served(entry, "export function activate() {}\n") && /javascript/.test(entry.headers?.["content-type"] || ""), JSON.stringify(entry.headers));
  const nested = await request(port, "GET", "/plugins/alpha/client/parts/view.js");
  check("assets: anything under its client/ is served", served(nested, "export const VIEW = 1;\n"), String(nested.status));
  const css = await request(port, "GET", "/plugins/alpha/styles.css");
  check("assets: its manifest's styles file is served, no-store, as CSS",
    served(css, ".alpha-chip { color: red; }\n") && /text\/css/.test(css.headers?.["content-type"] || ""), JSON.stringify(css.headers));
  const head = await request(port, "HEAD", "/plugins/alpha/styles.css");
  check("assets: HEAD on the styles file answers 200", head.status === 200, String(head.status));
  const notFound = async (url, label, method = "GET") => {
    const r = await request(port, method, url);
    check(`assets: ${label} is 404`, r.status === 404 && r.headers?.["cache-control"] === "no-store", `${url} -> ${r.status}`);
  };
  await notFound("/plugins/alpha/other.css", "another .css in its dir (only the manifest's styles)");
  await notFound("/plugins/alpha/manifest.js", "its manifest.js");
  await notFound("/plugins/alpha/server/index.js", "its server/**");
  await notFound("/plugins/alpha/client/.hidden.js", "a dotfile under client/");
  await notFound("/plugins/alpha/client/missing.js", "a missing client file");
  await notFound("/plugins/alpha/client/%2e%2e/manifest.js", "an encoded .. out of client/");
  await notFound("/plugins/alpha/client", "the client dir itself (no redirect, no index)");
  await notFound("/plugins/alpha/styles.css", "a POST to the styles file", "POST");
  await notFound("/plugins/beta/client/index.js", "an off plugin's client");
  await notFound("/plugins/beta/styles.css", "an off plugin's styles");
  await notFound("/plugins/delta/client/index.js", "a failed plugin's client");
  await notFound("/plugins/nobody/client/index.js", "an unknown id");
  await notFound("/plugins/index.js", "plugins/index.js");
  await notFound("/plugins/", "the /plugins root");

  // The legacy object, plus its code and a message top-level (4.5b), worded
  // "<title> is off on this server (<code>)." (these fixtures' titles are
  // their ids, capitalized).
  const STUB_TEXT = { plugin_disabled: "is off", plugin_unavailable: "is unavailable", plugin_failed: "failed" };
  const stubMessage = (code, plugin) => `${plugin[0].toUpperCase()}${plugin.slice(1)} ${STUB_TEXT[code]} on this server (${code}).`;
  const stubBody = (code, plugin, reasonPart) => (r) => r.status === 503 && r.headers?.["cache-control"] === "no-store"
    && r.json?.ok === false && r.json.error?.code === code && r.json.error.plugin === plugin && String(r.json.error.reason).includes(reasonPart)
    && r.json.code === code && r.json.message === stubMessage(code, plugin);
  const beta = await request(port, "GET", "/api/beta/anything?x=1");
  check("stub: an off plugin's path is a JSON 503 plugin_disabled", stubBody(PLUGIN_ERROR_CODES.off, "beta", "not enabled")(beta), beta.text);
  const betaPost = await request(port, "POST", "/api/beta/do", { headers: JSON_HEADERS, body: "{}" });
  check("stub: every method gets it (a JSON POST too)", stubBody("plugin_disabled", "beta", "")(betaPost), betaPost.text);
  const gamma = await request(port, "GET", "/api/gamma/x");
  check("stub: an unavailable plugin is plugin_unavailable with its reason", stubBody("plugin_unavailable", "gamma", "missing tool acme-ctl")(gamma), gamma.text);
  const delta = await request(port, "GET", "/api/delta/x");
  check("stub: a failed plugin is plugin_failed", stubBody("plugin_failed", "delta", "register() threw")(delta), delta.text);

  const betaSse = await openStream(port, "/api/beta/events");
  check("stub: an EventSource on an off plugin gets 204 (it stops reconnecting)", betaSse.status === 204, JSON.stringify(betaSse));
  const gammaSse = await openStream(port, "/api/gamma/events");
  check("stub: an EventSource on an unavailable plugin gets 204", gammaSse.status === 204, JSON.stringify(gammaSse));
  const deltaSse = await openStream(port, "/api/delta/events");
  check("stub: an EventSource on a failed plugin is destroyed (native retry keeps going)", Boolean(deltaSse.error), JSON.stringify(deltaSse));
  const bootingSse = await openStream(port, "/api/alpha/events");
  check("an EventSource on an on plugin still in its boot phase is destroyed", Boolean(bootingSse.error), JSON.stringify(bootingSse));

  const text = await request(port, "POST", "/api/alpha/act", { headers: { "Content-Type": "text/plain" }, body: "n=3" });
  check("postJson: a non-JSON body is 415 json-required", text.status === 415 && text.json?.code === "json-required" && text.json.ok === false,
    JSON.stringify(text.json));
  const noType = await request(port, "POST", "/api/alpha/act", { body: "{\"n\":3}" });
  check("postJson: no Content-Type is 415 too", noType.status === 415);
  const json = await request(port, "POST", "/api/alpha/act", { headers: JSON_HEADERS, body: "{\"n\":3}" });
  check("postJson: a JSON body reaches the handler", json.status === 200 && json.json?.got === 3, JSON.stringify(json.json));

  const strict = await request(port, "POST", "/api/alpha/strict", { headers: JSON_HEADERS, body: "{bad" });
  check("body errors: a plugin's mapper answers express.json's error on its path", strict.status === 422 && strict.json?.code === "alpha_bad_json",
    JSON.stringify(strict.json));
  const unmapped = await request(port, "POST", "/api/alpha/act", { headers: JSON_HEADERS, body: "{bad" });
  check("body errors: an owned path with no mapper is core's", unmapped.status === 400 && unmapped.json?.error === "core", JSON.stringify(unmapped.json));
  const offBody = await request(port, "POST", "/api/beta/do", { headers: JSON_HEADERS, body: "{bad" });
  check("body errors: an off plugin's path gets its stub, not a parse error", stubBody("plugin_disabled", "beta", "")(offBody), offBody.text);
  const coreBody = await request(port, "POST", "/api/core/thing", { headers: JSON_HEADERS, body: "{bad" });
  check("body errors: a core path is core's", coreBody.status === 400 && coreBody.json?.error === "core");

  const betaUp = await rawUpgrade(port, "/api/beta/socket");
  // Its body is the HTTP stub's (JSON, no-store, its length declared).
  const upgradeBody = (raw) => {
    const [head = "", body = ""] = raw.split("\r\n\r\n");
    const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1]);
    let json = null;
    try {
      json = JSON.parse(body);
    } catch {
      /* reported by the check */
    }
    const ok = /\r\ncontent-type: application\/json/i.test(head) && /\r\ncache-control: no-store/i.test(head) && length === Buffer.byteLength(body);
    return { ok, json };
  };
  const upStub = (raw, code, plugin) => {
    const { ok, json } = upgradeBody(raw);
    return stubBody(code, plugin, "")({ status: 503, headers: { "cache-control": ok ? "no-store" : "" }, json });
  };
  check("stub: an upgrade on an off plugin's path gets an HTTP/1.1 503 line and the stub's JSON body, then the socket goes",
    betaUp.startsWith("HTTP/1.1 503") && upStub(betaUp, "plugin_disabled", "beta") && upgradeLog.at(-1)[1] === true, JSON.stringify(betaUp));
  const deltaUp = await rawUpgrade(port, "/api/delta/socket");
  check("stub: an upgrade on a failed plugin's path gets the 503 too (plugin_failed)",
    deltaUp.startsWith("HTTP/1.1 503") && upStub(deltaUp, "plugin_failed", "delta"), JSON.stringify(deltaUp));
  // The refused socket handles its own 'error' (the server's listener is gone
  // by 'upgrade'), so a client that resets mid-handshake never surfaces as an
  // unhandled 'error' event, which would end the server. Checked by listener
  // count, then by clients that reset right after their request.
  const refused = upgradeLog.at(-1);
  check("stub: a refused upgrade's socket gets an 'error' listener (the http server's is gone by then)",
    refused[1] === true && refused[2] === 0 && refused[3] >= 1, JSON.stringify(refused));
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(String(error?.code || error?.message || error));
  process.on("uncaughtException", onUncaught);
  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolveReset) => {
      const client = net.connect(port, "127.0.0.1", () => {
        client.write(`GET /api/beta/socket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
        client.resetAndDestroy();
      });
      client.on("error", () => {});
      client.on("close", resolveReset);
    });
  }
  await sleep(100);
  process.off("uncaughtException", onUncaught);
  check("stub: 40 clients that reset right after their upgrade request leave no unhandled socket error",
    uncaught.length === 0, uncaught.slice(0, 3).join(", "));
  const alphaUp = await rawUpgrade(port, "/api/alpha/socket");
  check("upgrade registry: an on plugin's registered path reaches its WebSocketServer (match passed on)",
    alphaUp.startsWith("HTTP/1.1 101") && alphaConnections.at(-1) === "/api/alpha/socket", JSON.stringify({ alphaUp, alphaConnections }));
  const coreUp = await rawUpgrade(port, "/api/core/socket");
  check("upgrade registry: a path no plugin owns is declined (false, core decides)", coreUp === "" && upgradeLog.at(-1)[1] === false,
    JSON.stringify(upgradeLog.at(-1)));
  const unregisteredUp = await rawUpgrade(port, "/api/alpha/other-socket");
  check("upgrade registry: an on plugin's path with no registration is declined", unregisteredUp === "" && upgradeLog.at(-1)[1] === false);
  check("socketServers: the registered WebSocketServers", host.socketServers().length === 1 && host.socketServers()[0] === alphaWss);
  // Plugins reach upgrades only through ctx.upgrades.register (phase 4
  // increment 4.6): ctx hands out no emitter to listen on, the registry is
  // frozen and refuses a bare listener. A listener written in plugin code is
  // probe-server-layering S13's (it scans plugins/*/server).
  const emitters = Object.entries(alpha.ctx)
    .filter(([, value]) => value && (typeof value === "object" || typeof value === "function") && typeof value.listenerCount === "function")
    .map(([key]) => key);
  let lifecycleRefused = false;
  try {
    alpha.ctx.lifecycle.on("upgrade", () => {});
  } catch {
    lifecycleRefused = true;
  }
  let bareListenerRefused = false;
  try {
    alpha.ctx.upgrades.register("/api/alpha/socket", (_req, socket) => socket.destroy());
  } catch (error) {
    bareListenerRefused = error instanceof TypeError;
  }
  let registryFrozen = false;
  try {
    alpha.ctx.upgrades.on = () => {};
  } catch {
    registryFrozen = true;
  }
  check("upgrade listener: ctx gives a plugin no way to listen (no emitter in it, lifecycle.on knows no \"upgrade\", a frozen register-only registry that refuses a bare listener)",
    emitters.length === 0 && Object.keys(alpha.ctx.upgrades).join() === "register" && Object.isFrozen(alpha.ctx.upgrades)
      && lifecycleRefused && bareListenerRefused && registryFrozen && host.socketServers().length === 1,
    JSON.stringify({ emitters, keys: Object.keys(alpha.ctx.upgrades), lifecycleRefused, bareListenerRefused, registryFrozen }));
}

// --- timers -----------------------------------------------------------------------------
{
  await sleep(60);
  const st = host.status().find((s) => s.id === "alpha");
  check("ctx.timers: a fired timeout leaves the count, the interval stays counted",
    alpha.timeoutFired && alpha.ticks > 0 && st.timers === 1, JSON.stringify({ timers: st.timers, ticks: alpha.ticks }));
  check("ctx.timers: a callback that throws is logged and counted in health, never fatal",
    st.health.errors === 1 && st.health.lastError.includes("a timer that throws on purpose")
      && logs.some((l) => l.includes("[plugin:alpha] timer threw: a timer that throws on purpose")), JSON.stringify(st.health));
  check("ctx.timers: the failed plugin's timer never fired", deltaTimerFired.value === false);
  alpha.ctx.timers.clear(alpha.interval);
  const ticks = alpha.ticks;
  await sleep(40);
  check("ctx.timers.clear stops and uncounts a timer", alpha.ticks === ticks && host.status().find((s) => s.id === "alpha").timers === 0);
  alpha.interval = alpha.ctx.timers.setInterval(() => {
    alpha.ticks += 1;
  }, 15);
}

// --- boot phases --------------------------------------------------------------------------
{
  host.runBootPhase("afterTerminalsRestored");
  host.runBootPhase("beforeNotificationsStart");
  const before = host.status().find((s) => s.id === "alpha").status;
  host.runBootPhase("afterTasksStart");
  const afterStatus = host.status().find((s) => s.id === "alpha").status;
  check("an on plugin boots at its manifest's boot phase", before === "booting" && afterStatus === "running", `${before} -> ${afterStatus}`);
  const stream = await openStream(port, "/api/alpha/events");
  check("once booted, its EventSource is served (ctx.streams.sse: headers, retry, events)",
    stream.status === 200 && stream.headers["content-type"] === "text/event-stream" && stream.text.startsWith("retry: 500\n\n")
      && stream.text.includes("event: connected\ndata: {\"plugin\":\"alpha\"}"), JSON.stringify(stream));
  await sleep(20);
  check("ctx.streams.sse tracks the client (status streams, sseClients)",
    host.status().find((s) => s.id === "alpha").streams === 1 && host.sseClients().length === 1);
  stream.close?.();
  await sleep(50);
  check("a closed stream leaves the count", host.status().find((s) => s.id === "alpha").streams === 0 && host.sseClients().length === 0);
}

// The boot-phase order, failures in hooks, and the default `late` phase.
{
  const { lines, logger: orderLogger } = captureLogger();
  const order = [];
  const hooksFor = (id, extra = () => {}) => ({
    register(ctx) {
      for (const phase of BOOT_PHASES) ctx.lifecycle.on(phase, () => order.push(`${id}:${phase}`));
      extra(ctx);
    },
  });
  let lateCtx = null;
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const orderHost = createPluginHost({
    manifests: [
      { manifest: m("ord-two", 20, { boot: "beforeNotificationsStart" }), server: hooksFor("ord-two") },
      { manifest: m("ord-one", 10), server: hooksFor("ord-one", (ctx) => {
        lateCtx = ctx;
      }) },
      { manifest: m("ord-throws", 30), server: { register(ctx) {
        ctx.lifecycle.on("afterTerminalsRestored", () => {
          throw new Error("hook failed on purpose");
        });
        ctx.lifecycle.on("late", () => order.push("ord-throws:late"));
      } } },
      { manifest: m("ord-rejects", 40), server: { register(ctx) {
        ctx.lifecycle.on("beforeNotificationsStart", () => Promise.reject(new Error("async hook failed on purpose")));
      } } },
      { manifest: m("ord-slow", 50, { boot: "afterTasksStart" }), server: { register(ctx) {
        ctx.lifecycle.on("afterTasksStart", () => sleep(30));
      } } },
      { manifest: m("ord-async", 60), server: { register() {
        return Promise.resolve();
      } } },
      { manifest: m("ord-legacy", 70), server: { register(ctx) {
        ctx.mountLegacy("/never-declared", () => {});
      } } },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: orderLogger },
  });
  orderHost.registerAll();
  const statusOf = (id) => orderHost.status().find((s) => s.id === id);
  check("register() must be synchronous: a returned promise marks the plugin failed",
    statusOf("ord-async").state === "failed" && statusOf("ord-async").reason.includes("must be synchronous"), statusOf("ord-async").reason);
  check("ctx.mountLegacy refuses a path the manifest does not list (register fails)",
    statusOf("ord-legacy").state === "failed" && statusOf("ord-legacy").reason.includes("legacyPaths"), statusOf("ord-legacy").reason);
  const settled = [];
  for (const phase of BOOT_PHASES) {
    settled.push(...orderHost.runBootPhase(phase));
    if (phase === "beforeNotificationsStart") {
      check("a plugin whose boot phase ran is running; one booting at late is not yet",
        statusOf("ord-two").status === "running" && statusOf("ord-one").status === "booting", `${statusOf("ord-two").status} ${statusOf("ord-one").status}`);
    }
    if (phase === "afterTasksStart") {
      check("an async boot hook keeps its plugin booting until it settles", statusOf("ord-slow").status === "booting");
      lateCtx.lifecycle.on("afterTerminalsRestored", () => order.push("too late"));
    }
  }
  await Promise.all(settled);
  check("boot phases run in phase order, plugins in order within a phase (the default phase is late)",
    order.join() === [
      "ord-one:afterTerminalsRestored", "ord-two:afterTerminalsRestored",
      "ord-one:beforeNotificationsStart", "ord-two:beforeNotificationsStart",
      "ord-one:afterTasksStart", "ord-two:afterTasksStart",
      "ord-one:late", "ord-two:late",
    ].join(), order.join());
  check("a hook that throws fails its plugin (its later hooks never run); one that rejects fails it once settled",
    statusOf("ord-throws").state === "failed" && statusOf("ord-throws").reason === "boot hook afterTerminalsRestored threw: hook failed on purpose"
      && statusOf("ord-rejects").state === "failed" && statusOf("ord-rejects").reason.includes("async hook failed on purpose")
      && statusOf("ord-one").status === "running" && statusOf("ord-slow").status === "running",
    JSON.stringify(orderHost.status().map((s) => [s.id, s.state, s.status])));
  check("a phase run twice, an unknown phase and a hook added after its phase do nothing (logged)",
    orderHost.runBootPhase("late").length === 0 && orderHost.runBootPhase("never").length === 0 && !order.includes("too late")
      && lines.some((l) => l.includes("boot phase late already ran")) && lines.some((l) => l.includes("unknown boot phase never"))
      && lines.some((l) => l.includes("afterTerminalsRestored already ran; hook ignored")));
}

// requires.plugins: a dependency registers and boots before its dependents
// and stops and flushes after them, whatever their `order`; a dependency that
// fails takes its dependents with it; a plugin failed after boot lists every
// feature off.
{
  const calls = [];
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const track = (id, extra = () => {}) => ({ register(ctx) {
    calls.push(`register:${id}`);
    for (const phase of BOOT_PHASES) ctx.lifecycle.on(phase, () => calls.push(`${phase}:${id}`));
    ctx.lifecycle.onStop(() => calls.push(`stop:${id}`));
    ctx.lifecycle.onFlush(() => calls.push(`flush:${id}`));
    extra(ctx);
  } });
  let storeSeen;
  const depHost = createPluginHost({
    manifests: [
      { manifest: m("dep-app", 10, { requires: { plugins: ["dep-base"] } }), server: track("dep-app", (ctx) => {
        storeSeen = ctx.services.get("dep.store");
      }) },
      { manifest: m("dep-base", 20), server: track("dep-base", (ctx) => ctx.services.provide("dep.store", { kind: "store" })) },
      { manifest: m("fail-app", 5, { requires: { plugins: ["fail-base"] }, features: { board: { default: true } } }), server: track("fail-app") },
      { manifest: m("fail-base", 30), server: { register() {
        throw new Error("fail-base exploded on purpose");
      } } },
      { manifest: m("late-base", 40, { features: { sync: { default: true } } }), server: track("late-base", (ctx) => {
        ctx.lifecycle.on("late", () => {
          throw new Error("late-base's late hook failed on purpose");
        });
      }) },
      { manifest: m("late-app", 50, { requires: { plugins: ["late-base"] } }), server: track("late-app") },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: captureLogger().logger },
  });
  depHost.registerAll();
  const st = () => Object.fromEntries(depHost.status().map((s) => [s.id, s]));
  check("requires.plugins: the dependency registers first (whatever its order), so its service is there for the dependent",
    calls.indexOf("register:dep-base") >= 0 && calls.indexOf("register:dep-base") < calls.indexOf("register:dep-app")
      && storeSeen?.kind === "store", calls.join());
  check("requires.plugins: the listings keep plugin order (order, then id)",
    depHost.publicList().map((p) => p.id).join() === "fail-app,dep-app,dep-base,fail-base,late-base,late-app",
    depHost.publicList().map((p) => p.id).join());
  const failApp = st()["fail-app"];
  const failAppPublic = depHost.publicList().find((p) => p.id === "fail-app");
  check("requires.plugins: a dependency failing in register() fails its dependent, whose register() never runs",
    st()["fail-base"].state === "failed" && failApp.state === "failed" && failApp.reason === "requires plugin fail-base, which failed"
      && failApp.registered === false && !calls.includes("register:fail-app"), JSON.stringify([failApp.state, failApp.reason, calls]));
  check("a plugin that failed lists every feature off (plugin failed), in /api/config and /api/plugins",
    failAppPublic.features.board === "off" && failApp.features.board.state === "off" && failApp.features.board.reason === "plugin failed",
    JSON.stringify([failAppPublic.features, failApp.features]));
  calls.length = 0;
  for (const phase of BOOT_PHASES) depHost.runBootPhase(phase);
  check("requires.plugins: boot hooks run dependency first",
    calls.indexOf("afterTerminalsRestored:dep-base") < calls.indexOf("afterTerminalsRestored:dep-app")
      && calls.indexOf("late:dep-base") < calls.indexOf("late:dep-app"), calls.join());
  const lateBase = st()["late-base"];
  const lateApp = st()["late-app"];
  check("a dependency failing in a boot hook fails its registered dependent too; features turn off; isOn agrees",
    lateBase.state === "failed" && lateBase.features.sync.state === "off" && lateBase.features.sync.reason === "plugin failed"
      && depHost.publicList().find((p) => p.id === "late-base").features.sync === "off" && !depHost.isOn("late-base", "sync")
      && lateApp.state === "failed" && lateApp.reason === "requires plugin late-base, which failed" && !calls.includes("late:late-app"),
    JSON.stringify([lateBase.state, lateBase.features, lateApp.state, lateApp.reason]));
  check("requires.plugins: the dependent stops before what it requires (plugins whose register() ran, a failed one too)",
    depHost.stopOrder().join() === "late-app,late-base,fail-base,dep-app,dep-base", depHost.stopOrder().join());
  calls.length = 0;
  depHost.flushAll();
  check("requires.plugins: flush follows the stop order", calls.filter((c) => c.startsWith("flush:dep-")).join() === "flush:dep-app,flush:dep-base",
    calls.join());
}

// --- stop: the order, stopBefore, the bounded async onStop, flush ---------------------------
{
  const calls = [];
  const flushes = [];
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  let neverSettles = null;
  let stopCtx = null;
  const stopHost = createPluginHost({
    manifests: [
      { manifest: m("stop-first", 10), server: { register(ctx) {
        stopCtx = ctx;
        ctx.lifecycle.onStop(() => calls.push("stop-first"));
        ctx.lifecycle.onStop(() => {
          throw new Error("a stop that throws on purpose");
        });
        ctx.lifecycle.onFlush(() => flushes.push("stop-first"));
        ctx.lifecycle.onFlush(() => {
          throw new Error("a flush that throws on purpose");
        });
      } } },
      { manifest: m("stop-describer", 50, { stopBefore: ["stop-accounts"] }), server: { register(ctx) {
        ctx.lifecycle.onStop(() => {
          calls.push("stop-describer");
          return sleep(60);
        });
        ctx.lifecycle.onFlush(() => flushes.push("stop-describer"));
      } } },
      { manifest: m("stop-accounts", 60), server: { register(ctx) {
        ctx.lifecycle.onStop(() => {
          calls.push("stop-accounts");
          neverSettles = new Promise(() => {});
          return neverSettles;
        });
        ctx.lifecycle.onFlush(() => flushes.push("stop-accounts"));
      } } },
      { manifest: m("stop-off", 70, { defaultEnabled: false }), server: { register(ctx) {
        ctx.lifecycle.onStop(() => calls.push("stop-off"));
      } } },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary",
    core: { logger: captureLogger().logger, shutdownCapMs: 200 },
  });
  stopHost.registerAll();
  check("stop order: reverse order, with stopBefore ahead of the plugin it names (only registered plugins)",
    stopHost.stopOrder().join() === "stop-describer,stop-accounts,stop-first", stopHost.stopOrder().join());
  stopHost.flushAll();
  stopHost.flushAll();
  check("flushAll: synchronous, in stop order, repeatable, a throwing flush isolated",
    flushes.join() === "stop-describer,stop-accounts,stop-first,stop-describer,stop-accounts,stop-first"
      && stopHost.status().find((s) => s.id === "stop-first").health.errors === 2, flushes.join());
  const started = Date.now();
  const pending = stopHost.stopAll();
  check("stopAll calls every onStop at once, in stop order, and returns the async ones",
    calls.join() === "stop-describer,stop-accounts,stop-first" && pending.length === 2, `${calls.join()} (${pending.length})`);
  check("stopAll: the plugin's timers close first; a timer set after stop never fires",
    stopCtx.timers.count() === 0 && stopCtx.isShuttingDown() === true);
  let lateFired = false;
  stopCtx.timers.setTimeout(() => {
    lateFired = true;
  }, 1);
  const results = await Promise.allSettled(pending);
  const elapsed = Date.now() - started;
  check("an async onStop delays the exit until it settles, and one that never settles is cut at the cap",
    results.every((r) => r.status === "fulfilled") && results[0].value.status === "fulfilled" && results[1].value.status === "capped"
      && elapsed >= 190 && elapsed < 1500, JSON.stringify({ elapsed, results: results.map((r) => r.value) }));
  check("a timer set after stop never fired", lateFired === false);
  check("stopAll runs once", stopHost.stopAll().length === 0);

  const oneHost = createPluginHost({
    manifests: [{ manifest: m("stop-one", 10), server: { register(ctx) {
      ctx.lifecycle.onStop(() => sleep(80));
    } } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: captureLogger().logger, shutdownCapMs: 1500 },
  });
  oneHost.registerAll();
  const oneStarted = Date.now();
  await Promise.allSettled(oneHost.stopAll());
  const oneElapsed = Date.now() - oneStarted;
  check("the exit's allSettled waits for an async onStop well inside the cap", oneElapsed >= 75 && oneElapsed < 1000, `${oneElapsed}ms`);
}

// --- 3.5: the core facades (plugin-core.js) --------------------------------------------------
// A host over plugin-core with an injected clock, fake stores and a fake terminal map: the
// registries' scoping, a failed plugin's withdrawal, the DND list, the target resolvers, the
// spawn-env and summary hooks, the activity fan-out, the review owners, the account router and
// the userAction token (accepted inside a postJson handler, refused from a timer, forged,
// foreign, expired after 30 s on the clock, or revoked once its response was sent).
{
  let clock = 5_000_000;
  const TODAY = ["slack", "linear", "gmail", "gcal", "reviews"];
  const { lines: coreLogs, logger: coreLogger } = captureLogger();
  const fm = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const seen = { omega: {}, sigma: {}, activity: [], closed: [], ws: [], timerError: null, stashed: null, slow: null };
  const facadeManifests = [
    {
      manifest: fm("omega", 10, {
        routePrefixes: ["/api/omega"],
        // slack: a core bell, so the core-source guard refuses it. zeta-feed:
        // a source whose connector core's store already holds but core never
        // registered (a move's mid-state), so the has-a-connector guard does.
        notifications: { sources: [{ id: "omega-feed", dndBell: true }, { id: "omega-quiet" }, { id: "slack", dndBell: true }, { id: "zeta-feed" }] },
      }),
      server: {
        register(ctx) {
          // The refusal's message (so a check names the guard that fired), or false.
          const refused = (fn) => {
            try {
              fn();
              return false;
            } catch (error) {
              return String(error?.message || error);
            }
          };
          const o = seen.omega;
          o.ctx = ctx;
          ctx.notifications.registerSource({ id: "omega-feed", dndBell: true });
          o.connector = ctx.notifications.registerConnector({ source: "omega-feed", reconcileIntervalMs: 0, reconcile: async () => [] });
          o.refusals = {
            coreSource: refused(() => ctx.notifications.registerSource({ id: "agent" })),
            coreBell: refused(() => ctx.notifications.registerSource({ id: "slack", dndBell: true })),
            foreignSource: refused(() => ctx.notifications.registerSource({ id: "sigma-feed", dndBell: true })),
            bellMismatch: refused(() => ctx.notifications.registerSource({ id: "omega-quiet", dndBell: true })),
            dupSource: refused(() => ctx.notifications.registerSource({ id: "omega-feed", dndBell: true })),
            coreConnector: refused(() => ctx.notifications.registerConnector({ source: "zeta-feed", reconcile: async () => [] })),
            dupConnector: refused(() => ctx.notifications.registerConnector({ source: "omega-feed", reconcile: async () => [] })),
            coreActivity: refused(() => ctx.tasks.registerActivitySource("slack", { getActivityTs: () => 1 })),
            agentActivity: refused(() => ctx.tasks.registerActivitySource("agent", { getActivityTs: () => 1 })),
            coreTarget: refused(() => ctx.terminals.registerTargetResolver("base", () => "/x")),
            dupTarget: refused(() => ctx.terminals.registerTargetResolver("ticket", () => "/x")),
            foreignIngest: refused(() => ctx.notifications.ingest("slack", [])),
            foreignIdIngest: refused(() => ctx.notifications.ingest("omega-feed", [{ id: "slack:C1:1", title: "rewritten" }])),
            coreTypeRule: refused(() => ctx.notifications.registerTypeRule("event-reminder", { sticky: false })),
            foreignActivity: refused(() => ctx.tasks.registerActivitySource("beta-feed", { getActivityTs: () => 1 })),
            foreignTicket: refused(() => ctx.workspaces.registerTicketProvider({ id: "acme", lookup: () => null })),
            foreignTarget: refused(() => ctx.terminals.registerTargetResolver("acme-dir", () => "/etc")),
            ownDndState: ctx.notifications.dndState("omega-feed"),
            coreDndState: refused(() => ctx.notifications.dndState("slack")),
            coreGet: refused(() => ctx.notifications.get("slack:C1:1")),
            foreignGet: refused(() => ctx.notifications.get("sigma-feed:1")),
          };
          o.ownGet = ctx.notifications.get("omega-feed:held");
          o.missingGet = ctx.notifications.get("omega-feed:none");
          o.ownIngest = ctx.notifications.ingest("omega-feed", [{ id: "omega-feed:1", title: "own" }, { localId: "2" }]);
          ctx.notifications.registerTypeRule("omega-alert", { expiry: true });
          o.refusals.dupTypeRule = refused(() => ctx.notifications.registerTypeRule("omega-alert", {}));
          ctx.workspaces.registerTicketProvider({ id: "omega", lookup: (input) => ({ identifier: String(input).toUpperCase() }) });
          o.refusals.dupTicket = refused(() => ctx.workspaces.registerTicketProvider({ id: "omega", lookup: () => null }));
          ctx.tasks.registerActivitySource("omega-feed", { getActivityTs: () => 42 });
          ctx.terminals.registerTargetResolver("omega-dir", (ws, target) => {
            o.resolverFrozen = Object.isFrozen(ws) && Object.isFrozen(target);
            return `/fx/omega/${target.name}`;
          });
          o.refusals.dupOwnTarget = refused(() => ctx.terminals.registerTargetResolver("omega-dir", () => "/x"));
          ctx.terminals.registerTargetResolver("omega-throws", () => {
            throw new Error("no dir on purpose");
          });
          ctx.terminals.registerTargetResolver("omega-async", async () => "/fx/late");
          ctx.terminals.onSpawnEnv((handle) => ({ OMEGA_TERMINAL: handle.id, REPORT_VIEWER_CLAUDE_ACCOUNTS_URL: "spoofed", lower: "x", NUM: 1 }));
          // Every key but omega, windowDescription and agentTitle (a plugin's
          // since 3.14) is core's (CORE_SUMMARY_KEYS), set or not; claudeAccount
          // is the earlier hook's (the fixture core hook below; the
          // cswap-accounts plugin's since 3.18), which runs first.
          ctx.terminals.summaryFields((handle) => ({
            omega: handle.id, claudeAccount: "spoofed", id: "spoof", alive: false, review: true, signalHealth: "missing",
            agentSupport: {}, agentRecovery: "x", windowDescription: { status: "ready" }, agentTitle: "omega's",
          }));
          ctx.terminals.onActivity((handle, state, previousState, options) => {
            seen.activity.push(["omega", handle.id, state, Object.isFrozen(handle), Object.isFrozen(options)]);
          });
          ctx.terminals.onClose((handle) => seen.closed.push(["omega", handle.id, Object.isFrozen(handle)]));
          ctx.terminals.onClose(() => {
            throw new Error("close listener throws on purpose");
          });
          ctx.reviewOwners.register((id) => id === "t-2");
          ctx.reviewOwners.register(() => {
            throw new Error("owner throws on purpose");
          });
          ctx.workspaces.onChange((change) => seen.ws.push(["omega", change.id]));
          ctx.router.postJson("/api/omega/type", (req, res) => {
            res.json({ ok: ctx.terminals.write("t-1", "typed", req.userAction), enumerable: Object.keys(req).includes("userAction") });
          });
          ctx.router.postJson("/api/omega/stash", (req, res) => {
            seen.stashed = req.userAction;
            res.json({ ok: true });
          });
          ctx.router.postJson("/api/omega/slow", (req, res) => {
            clock += 29_000;
            const early = ctx.terminals.write("t-1", "at-29s", req.userAction);
            clock += 2_000;
            let late = null;
            try {
              ctx.terminals.write("t-1", "at-31s", req.userAction);
            } catch (error) {
              late = error.code;
            }
            seen.slow = { early, late };
            res.json({ ok: true });
          });
          ctx.timers.setTimeout(() => {
            try {
              ctx.terminals.write("t-1", "from-a-timer", undefined);
            } catch (error) {
              seen.timerError = error.code;
            }
          }, 1);
        },
      },
    },
    {
      manifest: fm("sigma", 20, { notifications: { sources: [{ id: "sigma-feed", dndBell: true }] } }),
      server: {
        register(ctx) {
          const s = seen.sigma;
          ctx.notifications.registerSource({ id: "sigma-feed", dndBell: true });
          ctx.notifications.registerConnector({ source: "sigma-feed", reconcileIntervalMs: 0, reconcile: async () => [] });
          ctx.tasks.registerActivitySource("sigma-feed", { getActivityTs: () => 7 });
          ctx.workspaces.registerTicketProvider({ id: "sigma", lookup: () => ({ identifier: "SIG-1" }) });
          ctx.notifications.registerTypeRule("sigma-alert", {});
          ctx.terminals.registerTargetResolver("sigma-dir", () => "/fx/sigma");
          ctx.terminals.onSpawnEnv(() => ({ SIGMA_TERMINAL: "1" }));
          ctx.terminals.summaryFields(() => ({ sigma: true }));
          ctx.terminals.onActivity(() => seen.activity.push(["sigma"]));
          ctx.terminals.onClose(() => seen.closed.push(["sigma"]));
          ctx.reviewOwners.register((id) => id === "t-3");
          ctx.workspaces.onChange((change) => seen.ws.push(["sigma", change.id]));
          ctx.agents.registerAccountRouter({
            configDirForSession: () => "/fx/profile", routingStatus: () => "sigma-route", backgroundLease: async () => ({ ok: true }),
          });
          try {
            ctx.agents.registerAccountRouter({ configDirForSession() {}, routingStatus() {}, backgroundLease() {} });
          } catch {
            s.secondRouterRefused = true;
          }
          s.routingBefore = facadeCore.agents.routingStatus("t-1");
          s.isReviewBefore = facadeCore.isReviewOwned("t-3");
          s.ctx = ctx;
          throw new Error("sigma exploded on purpose");
        },
      },
    },
    // Off: never registers, but its bells join the DND list (gcal deduplicated).
    { manifest: fm("tau", 30, { defaultEnabled: false, notifications: { sources: [{ id: "tau-feed", dndBell: true }, { id: "gcal", dndBell: true }, { id: "tau-quiet" }] } }) },
  ];
  const facadeCore = createPluginCore({ manifests: facadeManifests, now: () => clock, logger: coreLogger });
  for (const id of TODAY) facadeCore.core.notifications.registerSource({ id, dndBell: true });
  const storeConnectors = new Map([["zeta-feed", { source: "zeta-feed" }]]);
  const storeTypeRules = new Map([["event-reminder", { sticky: true, expiry: true }]]);
  const storeCards = new Map([["omega-feed:held", { id: "omega-feed:held", state: "resolved-upstream", ts: 7, raw: { n: 1 } }]]);
  const fakeStore = {
    registerConnector: (connector) => storeConnectors.set(connector.source, connector),
    unregisterConnector: (source) => storeConnectors.delete(source),
    hasConnector: (source) => storeConnectors.has(source),
    registerTypeRule: (type, rule) => storeTypeRules.set(type, rule),
    hasTypeRule: (type) => storeTypeRules.has(type),
    ingest: (_source, partials) => partials,
    resolve: () => {},
    get: (id) => storeCards.get(id) ?? null,
  };
  const sessions = new Map([
    ["t-1", {
      id: "t-1", cwd: "/fx/one", closed: false, purpose: null, activity: { state: "idle" }, ptyProcess: { write: () => true },
      agentResume: { version: 1, provider: "codex", sessionId: "fx-session" }, aiSignalHold: true, aiWaitOrigin: "message",
      hostPid: 4242, agentInvocationToken: "fx-invocation-token",
    }],
    ["t-2", { id: "t-2", cwd: "/fx/two", closed: false, purpose: null, activity: null, ptyProcess: { write: () => true, pid: 777 } }],
  ]);
  const writes = [];
  let mirrorReads = 0;
  let registrySaves = 0;
  const wsListeners = new Set();
  const wsAdds = [];
  const created = [];
  const passThrough = [];
  facadeCore.bind({
    notificationStore: fakeStore,
    notifDndConfig: { sourceDndState: (source) => ({ enabled: false, source }) },
    workspaceStore: {
      onChange: (fn) => (wsListeners.add(fn), () => wsListeners.delete(fn)),
      get: (id) => ({ id, tickets: [] }),
      list: () => [{ id: "ws_fx", tickets: [{ identifier: "ABC-1" }], autoOpenReports: true }],
      addItem: (id, item) => (wsAdds.push([id, item]), id === "ws_gone" ? null : { id: `item-${wsAdds.length}`, ...item }),
    },
    terminals: {
      get: (id) => sessions.get(id),
      ids: () => sessions.keys(),
      isReview: (session) => session?.id === "t-2",
      create: async (opts) => (created.push(opts), sessions.get("t-2")),
      processState: (session) => ({ id: session?.id ?? null, agent: { kind: "codex" } }),
      liveCwds: () => new Map([["t-1", "/fx/one"]]),
      hibernate: (id) => (passThrough.push(["hibernate", id]), true),
      canHibernate: (id) => (passThrough.push(["canHibernate", id]), false),
      restore: (id) => (passThrough.push(["restore", id]), true),
      writeInput: (session, data) => (writes.push([session?.id, data]), true),
      mirrorForRead: (session) => {
        mirrorReads += 1;
        if (session.id !== "t-1") return null; // unseeded
        return {
          readViewport: async () => ({ lines: ["$ "], cursorRow: 0, cursorCol: 2 }),
          readFrame: () => ({ view: { lines: ["$ "], cursorRow: 0, cursorCol: 2, alt: false }, frame: { rows: [], cursorRow: 0, cursorCol: 2 }, modes: { bracketedPaste: true, mouse: null } }),
        };
      },
      resumeAgent: () => ({ ok: true }),
      saveRegistry: () => {
        registrySaves += 1;
      },
    },
  });
  facadeCore.core.tasks.registerActivitySource("slack", { read: () => ({ notifications: [] }), extract: () => null });
  facadeCore.core.terminals.registerTargetResolver("ticket", (ws, target) => (ws.tickets.length ? `/fx/ticket/${target.identifier}` : null));
  // A fixture of the first hook (server.js's cswap route until 3.18).
  facadeCore.core.terminals.onSpawnEnv((session) => ({
    REPORT_VIEWER_CLAUDE_ACCOUNTS_URL: `http://127.0.0.1:3823/api/terminals/${session.id}/claude-accounts`,
  }));
  facadeCore.core.terminals.summaryFields((session) => ({ claudeAccount: session.id === "t-1" ? { number: 1 } : null }));
  facadeCore.core.terminals.onActivity((session, state) => {
    seen.activity.push(["core", session.id, state, session === sessions.get(session.id)]);
    if (state === "boom") throw new Error("core listener throws on purpose");
  });
  const facadeHost = createPluginHost({
    manifests: facadeManifests, caps: CAPS, config: loaderConfig(), settings: settingsOf(), platform: fakePlatform, mode: "primary",
    core: { logger: coreLogger, extensions: facadeCore },
  });
  facadeHost.registerAll();
  const st = Object.fromEntries(facadeHost.status().map((s) => [s.id, s]));
  const o = seen.omega;
  check("facades: each ctx carries terminals, notifications, tasks, workspaces, agents, reviewOwners",
    ["terminals", "notifications", "tasks", "workspaces", "agents", "reviewOwners"].every((k) => o.ctx[k] && Object.isFrozen(o.ctx[k])));
  check("notifications: a plugin registers its own manifest's source and connector", o.connector === true && storeConnectors.has("omega-feed"));
  const r = o.refusals;
  const said = (value, re) => typeof value === "string" && re.test(value);
  check("notifications: a core source its manifest declares (slack) is refused by the core-source guard",
    said(r.coreBell, /slack is a core source/), JSON.stringify(r.coreBell));
  check("notifications: a core-only id (agent), a foreign source, a dndBell unlike the manifest's and a second registration are refused",
    said(r.coreSource, /agent is a core source/) && said(r.foreignSource, /sigma-feed is not in this plugin's/)
      && said(r.bellMismatch, /dndBell differs/) && said(r.dupSource, /already registered/), JSON.stringify(r));
  check("notifications: a connector for a declared source core's store already serves (zeta-feed) or a second one is refused",
    said(r.coreConnector, /zeta-feed already has a connector/) && said(r.dupConnector, /omega-feed already has a connector/),
    JSON.stringify(r));
  check("notifications: ingest is own-sources only, and a partial's id outside its source is refused (own ids pass)",
    said(r.foreignIngest, /slack is a core source/) && said(r.foreignIdIngest, /is not in source omega-feed/)
      && Array.isArray(o.ownIngest) && o.ownIngest.length === 2, JSON.stringify({ r, ownIngest: o.ownIngest }));
  check("notifications: a type rule core's store holds (event-reminder) or a second one is refused, the store's rule kept",
    said(r.coreTypeRule, /event-reminder is already registered/) && said(r.dupTypeRule, /omega-alert is already registered/)
      && storeTypeRules.get("event-reminder").sticky === true && storeTypeRules.get("omega-alert")?.expiry === true,
    JSON.stringify([...storeTypeRules]));
  check("notifications: get reads its own source's card as a deep-frozen copy (null when none) and refuses a core or foreign one",
    o.ownGet?.state === "resolved-upstream" && o.ownGet.ts === 7 && Object.isFrozen(o.ownGet) && Object.isFrozen(o.ownGet.raw)
      && o.ownGet !== storeCards.get("omega-feed:held") && o.missingGet === null
      && said(r.coreGet, /get: slack is a core source/) && said(r.foreignGet, /sigma-feed is not in this plugin's/),
    JSON.stringify({ ownGet: o.ownGet, missingGet: o.missingGet, coreGet: r.coreGet, foreignGet: r.foreignGet }));
  check("notifications: dndState answers for its own source (frozen) and refuses a core one",
    r.ownDndState?.source === "omega-feed" && Object.isFrozen(r.ownDndState) && said(r.coreDndState, /slack is a core source/),
    JSON.stringify(r));
  check("tasks/targets: core's activity ids (slack, agent) and target types (base, ticket) are refused",
    said(r.coreActivity, /slack is already registered/) && said(r.agentActivity, /agent is core's/)
      && said(r.coreTarget, /base is core's/) && said(r.dupTarget, /ticket is not this plugin's/)
      && said(r.dupOwnTarget, /omega-dir is already registered/), JSON.stringify(r));
  check("ids: an activity source, ticket provider or target type outside its id, <id>-… and its sources is refused",
    said(r.foreignActivity, /beta-feed is not this plugin's/) && said(r.foreignTicket, /acme is not this plugin's/)
      && said(r.foreignTarget, /acme-dir is not this plugin's/) && !facadeCore.targetTypes().includes("acme-dir"), JSON.stringify(r));
  check("workspaces: a ticket provider round-trips through lookupTicket; a second one with its id is refused",
    facadeCore.lookupTicket("omega", "fx-1")?.identifier === "FX-1" && facadeCore.lookupTicket("nope", "x") === null
      && said(r.dupTicket, /omega is already registered/) && facadeCore.ticketProviderIds().join() === "omega",
    JSON.stringify({ ids: facadeCore.ticketProviderIds(), dup: r.dupTicket }));
  const reg = facadeCore.registered();
  check("a failed plugin is withdrawn: sigma failed, and its sources, connector, type rule, activity source, ticket provider, target, hooks, owner, listener and router are gone",
    st.sigma.state === "failed" && !storeConnectors.has("sigma-feed") && !facadeCore.activitySources().has("sigma-feed")
      && !facadeCore.targetTypes().includes("sigma-dir") && reg.reviewOwners === 2
      && !reg.sources.includes("sigma-feed") && reg.sources.includes("omega-feed") && !reg.typeRules.includes("sigma-alert")
      && reg.typeRules.includes("omega-alert") && !reg.ticketProviders.includes("sigma")
      && reg.accountRouter === null && wsListeners.size === 1,
    JSON.stringify(reg));
  check("while it was on, sigma's router and review owner answered; a second router was refused",
    seen.sigma.routingBefore === "sigma-route" && seen.sigma.isReviewBefore === true && seen.sigma.secondRouterRefused === true,
    JSON.stringify(seen.sigma));
  let lateRefused = false;
  try {
    seen.sigma.ctx.terminals.onSpawnEnv(() => ({}));
  } catch (error) {
    lateRefused = error.code === "plugin-inactive";
  }
  check("a withdrawn plugin's later registration throws plugin-inactive", lateRefused);
  check("agents: with no router the fallbacks answer (undefined, null, accounts-disabled)",
    facadeCore.agents.configDirForSession({ id: "t-1" }) === undefined && facadeCore.agents.routingStatus("t-1") === null
      && facadeCore.agents.backgroundLease({}).reason === "accounts-disabled");

  const dnd = facadeCore.dndSourceIds();
  check("DND list: core's bells, then every manifest's (failed and off ones too), deduplicated, bell-less sources out",
    JSON.stringify(dnd) === JSON.stringify([...TODAY, "omega-feed", "sigma-feed", "tau-feed"]) && Object.isFrozen(dnd), JSON.stringify(dnd));
  let frozenRefused = false;
  try {
    facadeCore.core.notifications.registerSource({ id: "late", dndBell: true });
  } catch {
    frozenRefused = true;
  }
  check("DND list: frozen once read (a core registration after that throws)", frozenRefused);
  {
    const coreOnly = createPluginCore({
      manifests: [{ id: "acme-feed", notifications: { sources: [{ id: "agent", dndBell: true }, { id: "system", dndBell: true }, { id: "acme-feed", dndBell: true }] } }],
      logger: coreLogger,
    });
    for (const id of TODAY) coreOnly.core.notifications.registerSource({ id, dndBell: true });
    check("DND list: a manifest's core-only id (agent, system) never joins it",
      JSON.stringify(coreOnly.dndSourceIds()) === JSON.stringify([...TODAY, "acme-feed"]), JSON.stringify(coreOnly.dndSourceIds()));
  }
  {
    const bare = createPluginCore({ manifests: [], logger: coreLogger });
    for (const id of TODAY) bare.core.notifications.registerSource({ id, dndBell: true });
    const derived = bare.dndSourceIds();
    check("DND list with no plugin equals today's constant as a set (notification-dnd-config.js before 3.5)",
      derived.length === 5 && new Set(derived).size === 5 && ["slack", "linear", "gmail", "gcal", "reviews"].every((id) => derived.includes(id)),
      JSON.stringify(derived));
  }

  const adapters = createTaskAdapters({ sources: () => facadeCore.activitySources(), getTerminal: (id) => sessions.get(id) });
  check("tasks: the adapters read the registry live (omega's cursor; sigma's gone; agent stays core)",
    adapters.getActivityTs({ source: "omega-feed", key: "k" }) === 42 && adapters.getActivityTs({ source: "sigma-feed", key: "k" }) === null
      && adapters.sources.join() === "slack,omega-feed,agent", adapters.sources.join());

  const ws = { id: "ws_fx", tickets: [{ identifier: "FX-1" }] };
  check("targets: core's ticket resolver gets the workspace, a plugin's its type; the list is base, home, then each type",
    facadeCore.resolveTarget("ticket", ws, { identifier: "FX-1" }) === "/fx/ticket/FX-1"
      && facadeCore.resolveTarget("omega-dir", ws, { name: "n" }) === "/fx/omega/n" && o.resolverFrozen === true
      && facadeCore.targetTypes().join() === "base,home,ticket,omega-dir,omega-throws,omega-async", facadeCore.targetTypes().join());
  check("targets: a throw, a promise or an unknown type answer null (the route uses the base dir), the throw logged once",
    facadeCore.resolveTarget("omega-throws", ws, {}) === null && facadeCore.resolveTarget("omega-throws", ws, {}) === null
      && facadeCore.resolveTarget("omega-async", ws, {}) === null && facadeCore.resolveTarget("nope", ws, {}) === null
      && coreLogs.filter((l) => l.includes("terminal target omega-throws")).length === 1);

  const before = (enabled, port, id) => ({
    REPORT_VIEWER_CLAUDE_ACCOUNTS_URL: enabled ? `http://127.0.0.1:${port}/api/terminals/${id}/claude-accounts` : "",
  });
  const env = facadeCore.spawnEnv(sessions.get("t-1"));
  check("spawn env: the first hook's key and value first, a plugin's names after; a duplicate key, a lowercase name and a non-string dropped",
    JSON.stringify(env) === JSON.stringify({ ...before(true, 3823, "t-1"), OMEGA_TERMINAL: "t-1" }), JSON.stringify(env));
  const fields = facadeCore.summaryFields(sessions.get("t-1"), { id: "t-1" });
  check("summary: the first hook's claudeAccount first, a plugin's fields after (windowDescription, agentTitle: a plugin's since 3.14); a plugin sets no core key (review, signalHealth, id, …), set or not",
    JSON.stringify(fields) === JSON.stringify({
      claudeAccount: { number: 1 }, omega: "t-1", windowDescription: { status: "ready" }, agentTitle: "omega's",
    }), JSON.stringify(fields));
  {
    const alone = createPluginCore({ logger: coreLogger });
    alone.core.terminals.summaryFields(() => ({ id: "spoof", alive: false, extra: 1 }));
    const own = alone.summaryFields({ id: "t-9" }, { id: "t-9", alive: true });
    check("summary: a reserved key (terminalSummary's head) is dropped even from core's own hook",
      JSON.stringify(own) === JSON.stringify({ extra: 1 }), JSON.stringify(own));
  }

  seen.activity.length = 0;
  facadeCore.emitActivity(sessions.get("t-1"), "finished", "running", { quietRestore: false });
  let rethrown = null;
  try {
    facadeCore.emitActivity(sessions.get("t-1"), "boom", "finished", {});
  } catch (error) {
    rethrown = error.message;
  }
  check("activity: core's listener gets the session, a plugin's a frozen handle; a withdrawn one nothing",
    JSON.stringify(seen.activity[0]) === JSON.stringify(["core", "t-1", "finished", true])
      && JSON.stringify(seen.activity[1]) === JSON.stringify(["omega", "t-1", "finished", true, true])
      && !seen.activity.some((e) => e[0] === "sigma"), JSON.stringify(seen.activity));
  check("activity: core's throw is rethrown after every listener ran (agent-activity logs it as before)",
    rethrown === "core listener throws on purpose" && seen.activity.at(-1)[0] === "omega", JSON.stringify(seen.activity));
  check("review owners: a registered owner claims its terminal; a withdrawn one no longer does; a throwing one reads false, logged once",
    facadeCore.isReviewOwned("t-2") === true && facadeCore.isReviewOwned("t-3") === false && facadeCore.isReviewOwned("t-1") === false
      && facadeCore.isReviewOwned("t-1") === false && coreLogs.filter((l) => l.includes("reviewOwners threw")).length === 1,
    JSON.stringify(coreLogs.filter((l) => l.includes("reviewOwners"))));
  for (const fn of wsListeners) fn({ id: "ws_fx", removed: false, workspace: { id: "ws_fx" } });
  check("workspaces.onChange: the plugin's listener gets the change; the withdrawn one is unsubscribed",
    JSON.stringify(seen.ws) === JSON.stringify([["omega", "ws_fx"]]), JSON.stringify(seen.ws));

  const t = o.ctx.terminals;
  const handle = t.get("t-1");
  let assigned = false;
  try {
    handle.cwd = "/elsewhere";
    assigned = true;
  } catch {
    assigned = false;
  }
  check("terminals.get: one stable read-only handle per session (no pty, no write)",
    handle === t.get("t-1") && Object.isFrozen(handle) && !("ptyProcess" in handle) && handle.cwd === "/fx/one" && !assigned
      && handle.activityState === "idle" && t.get("nope") === null);
  {
    // 3.14: what the window-descriptions store reads, as frozen copies of the field now.
    const before = handle.agentResume;
    sessions.get("t-1").agentResume.sessionId = "fx-session-2";
    check("terminals.get: the handle reads agentResume, activity, aiSignalHold and aiWaitOrigin as frozen copies, live",
      Object.isFrozen(before) && before.sessionId === "fx-session" && handle.agentResume.sessionId === "fx-session-2"
        && Object.isFrozen(handle.activity) && handle.activity.state === "idle" && handle.aiSignalHold === true
        && handle.aiWaitOrigin === "message" && t.get("t-2").agentResume === null && t.get("t-2").activity === null,
      JSON.stringify({ agentResume: handle.agentResume, activity: handle.activity }));
    sessions.get("t-1").agentResume.sessionId = "fx-session";
    // 3.18: what the cswap-accounts session service reads (the claim token, a liveness stamp's pid).
    check("terminals.get: the handle reads agentInvocationToken, and hostProcessPid as the ptyhost pid, else the dtach client's (never the pty)",
      handle.agentInvocationToken === "fx-invocation-token" && t.get("t-2").agentInvocationToken === null
        && handle.hostProcessPid === 4242 && t.get("t-2").hostProcessPid === 777 && !("ptyProcess" in t.get("t-2")),
      JSON.stringify({ token: handle.agentInvocationToken, pids: [handle.hostProcessPid, t.get("t-2").hostProcessPid] }));
    check("terminals.get: handle.review is core's isReviewTerminal (bound isReview)",
      handle.review === false && t.get("t-2").review === true);
    check("terminals.ids: every id core holds now, as a fresh array",
      JSON.stringify(t.ids()) === JSON.stringify(["t-1", "t-2"]) && t.ids() !== t.ids(), JSON.stringify(t.ids()));
    facadeCore.emitClose(sessions.get("t-2"));
    facadeCore.emitClose(sessions.get("t-1"));
    check("terminals.onClose: a plugin's listener gets the closed terminal's frozen handle; a withdrawn one nothing; a throw is logged once",
      JSON.stringify(seen.closed) === JSON.stringify([["omega", "t-2", true], ["omega", "t-1", true]])
        && coreLogs.filter((l) => l.includes("onClose threw")).length === 1 && facadeCore.registered().closeListeners === 2,
      JSON.stringify({ closed: seen.closed, logs: coreLogs.filter((l) => l.includes("onClose")) }));
  }
  const read = await t.read("t-1");
  const frame = await t.readFrame("t-1");
  const unseeded = await t.read("t-2");
  check("terminals.read/readFrame: through mirrorForRead; an unseeded mirror reads null",
    read?.lines?.[0] === "$ " && frame?.modes?.bracketedPaste === true && Object.isFrozen(frame) && unseeded === null && mirrorReads === 3,
    JSON.stringify({ read, mirrorReads }));
  const state = t.processState("t-1");
  const plainWs = o.ctx.workspaces.get("ws_fx");
  const cwds = t.liveCwds();
  check("terminals.processState and workspaces.get: frozen copies for a plugin; liveCwds a copy",
    state?.agent?.kind === "codex" && Object.isFrozen(state) && Object.isFrozen(state.agent) && Object.isFrozen(plainWs)
      && cwds instanceof Map && cwds.get("t-1") === "/fx/one", JSON.stringify(state));
  {
    // 3.13 (the report watcher): list() as get() answers each, and addFile, the
    // store's addItem with a file item and nothing else.
    const listed = o.ctx.workspaces.list();
    const added = o.ctx.workspaces.addFile("ws_fx", { path: "/fx/reports/ABC-1:x/plan.md", title: "plan.md", type: "terminal" });
    const untitled = o.ctx.workspaces.addFile("ws_fx", { path: "/fx/reports/ABC-1:x/other.md" });
    const gone = o.ctx.workspaces.addFile("ws_gone", { path: "/fx/r.md", title: "r.md" });
    let noPath = null;
    try {
      o.ctx.workspaces.addFile("ws_fx", { title: "x" });
    } catch (error) {
      noPath = error.name;
    }
    check("workspaces.list and addFile (3.13): a frozen list; addFile adds only {type: \"file\", ref: {path}, title?} through the store's addItem, its answer frozen; no path throws",
      Array.isArray(listed) && Object.isFrozen(listed) && Object.isFrozen(listed[0]) && listed[0].tickets[0].identifier === "ABC-1"
        && JSON.stringify(wsAdds) === JSON.stringify([
          ["ws_fx", { type: "file", ref: { path: "/fx/reports/ABC-1:x/plan.md" }, title: "plan.md" }],
          ["ws_fx", { type: "file", ref: { path: "/fx/reports/ABC-1:x/other.md" } }],
          ["ws_gone", { type: "file", ref: { path: "/fx/r.md" }, title: "r.md" }],
        ])
        && Object.isFrozen(added) && added.type === "file" && untitled?.title === undefined && gone === null && noPath === "TypeError",
      JSON.stringify({ listed, wsAdds, added, gone, noPath }));
  }
  check("terminals.hibernate, canHibernate and restore pass through to core's",
    t.hibernate("t-2") === true && t.canHibernate("t-2") === false && t.restore("t-2") === true
      && JSON.stringify(passThrough) === JSON.stringify([["hibernate", "t-2"], ["canHibernate", "t-2"], ["restore", "t-2"]]));
  const spawned = await t.spawn({ cwd: "/fx/two", cols: 80, rows: 24, shell: "/bin/sh" });
  const spawnRefusal = async (opts, token) => {
    try {
      await t.spawn(opts, token);
      return null;
    } catch (error) {
      return error.code || error.name;
    }
  };
  const launchRefused = await spawnRefusal({ cwd: "/fx/two", initialAgentLaunch: { prompt: "from a timer" } });
  const purposeRefused = await spawnRefusal({ cwd: "/fx/two", purpose: "fun" });
  check("terminals.spawn: only cwd, cols, rows, purpose and initialAgentLaunch reach core (an unknown key dropped); a handle comes back",
    spawned === t.get("t-2") && JSON.stringify(created[0]) === JSON.stringify({ cwd: "/fx/two", cols: 80, rows: 24 }),
    JSON.stringify(created));
  const launchToken = facadeCore.userActions.mint({}, null, "omega");
  await t.spawn({ cwd: "/fx/two", initialAgentLaunch: { prompt: "a click" } }, launchToken);
  check("terminals.spawn: an agent launch needs a live userAction (refused without one, typed with one); an unknown purpose throws",
    launchRefused === "user-action-required" && purposeRefused === "TypeError" && created.length === 2
      && created[1].initialAgentLaunch?.prompt === "a click", JSON.stringify({ launchRefused, purposeRefused, created }));
  let badPurpose = false;
  try {
    t.markPurpose("t-1", "fun");
  } catch {
    badPurpose = true;
  }
  check("terminals.markPurpose: stamps review and saves the registry once; an unknown purpose throws",
    t.markPurpose("t-1", "review") === true && t.markPurpose("t-1", "review") === false && sessions.get("t-1").purpose === "review"
      && registrySaves === 1 && badPurpose);

  // userAction: refused from a timer, accepted inside a postJson handler.
  await sleep(20);
  check("userAction: a timer-originated write throws user-action-required and types nothing",
    seen.timerError === "user-action-required" && !writes.some(([, data]) => data === "from-a-timer"), String(seen.timerError));
  const facadeApp = express();
  facadeApp.use(express.json());
  facadeApp.use(facadeHost.middleware);
  const facadeServer = http.createServer(facadeApp);
  await new Promise((resolveListen) => facadeServer.listen(0, "127.0.0.1", resolveListen));
  const facadePort = facadeServer.address().port;
  const typed = await request(facadePort, "POST", "/api/omega/type", { headers: JSON_HEADERS, body: "{}" });
  check("userAction: a write inside a router.postJson handler with req.userAction types (the token is not enumerable)",
    typed.json?.ok === true && typed.json.enumerable === false && writes.some(([id, data]) => id === "t-1" && data === "typed"), typed.text);
  await request(facadePort, "POST", "/api/omega/slow", { headers: JSON_HEADERS, body: "{}" });
  check("userAction: live 30 s from the request's start on the injected clock (a write at 29 s types, at 31 s throws)",
    seen.slow?.early === true && seen.slow.late === "user-action-required", JSON.stringify(seen.slow));
  await request(facadePort, "POST", "/api/omega/stash", { headers: JSON_HEADERS, body: "{}" });
  await sleep(20);
  const refusedWith = (token) => {
    try {
      t.write("t-1", "late", token);
      return null;
    } catch (error) {
      return error.code;
    }
  };
  const foreign = facadeCore.userActions.mint({}, null, "sigma");
  check("userAction: a token kept past its response, a forged one, another plugin's and none are all refused",
    seen.stashed && refusedWith(seen.stashed) === "user-action-required" && refusedWith(Object.freeze({})) === "user-action-required"
      && refusedWith(foreign) === "user-action-required" && refusedWith(undefined) === "user-action-required"
      && !writes.some(([, data]) => data === "late"));
  {
    // A client that hangs up ("close" alone) keeps the token to its deadline,
    // so a send is never cut between its paste and its Enter; "finish" revokes.
    const res = new EventEmitter();
    const token = facadeCore.userActions.mint({}, res, "omega");
    res.emit("close");
    const afterHangUp = facadeCore.userActions.isLive(token, "omega");
    res.emit("finish");
    check("userAction: a client hang-up keeps the token live; the sent response revokes it",
      afterHangUp === true && facadeCore.userActions.isLive(token, "omega") === false);
  }
  let resumeRefused = null;
  try {
    await t.resumeAgent("t-1");
  } catch (error) {
    resumeRefused = error.code;
  }
  check("userAction: resumeAgent types a command, so it needs the token too", resumeRefused === "user-action-required");
  check("userAction: core's own facade writes without one (agent-continue keeps its direct path)",
    facadeCore.core.terminals.write("t-1", "core", undefined) === true);
  await new Promise((resolveClose) => facadeServer.close(resolveClose));
  facadeHost.stopAll();
}

// --- 3.15: the launch reservation, review activity and claim, handle fields, typedSinceRead ------
{
  let fclock = 1_000_000;
  const logs = [];
  const logger = { warn: (...args) => logs.push(args.join(" ")), info() {}, error() {}, log() {} };
  const rhoManifest = { id: "rho" };
  const core315 = createPluginCore({ manifests: [rhoManifest], now: () => fclock, logger, userActionTtlMs: 1_000, userActionOpenMaxMs: 5_000 });
  const ids = ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2", "00000000-0000-4000-8000-0000000000a3",
    "00000000-0000-4000-8000-0000000000a4", "00000000-0000-4000-8000-0000000000a5", "00000000-0000-4000-8000-0000000000a6"];
  let nextId = 0;
  const made = [];
  const claimed = [];
  const sessions315 = new Map([
    ["r-1", { id: "r-1", closed: false, busyEvidenceAt: 11, idleEvidenceAt: 12, waitingAt: 13, shellInputAt: 0, ptyProcess: {} }],
    ["r-2", { id: "r-2", closed: false, busyEvidenceAt: null, idleEvidenceAt: null, waitingAt: null }],
  ]);
  let typeDuringRead = false;
  let frameNull = false;
  core315.bind({
    terminals: {
      get: (id) => sessions315.get(id),
      ids: () => sessions315.keys(),
      isReview: () => false,
      newId: () => ids[nextId++],
      create: async (opts) => (made.push(opts), sessions315.get("r-1")),
      claimReview: (list) => (claimed.push([...list]), { stamped: list.length, hotDropped: false }),
    },
  });
  const rho = core315.forPlugin({ id: "rho", manifest: rhoManifest });
  const kappa = core315.forPlugin({ id: "kappa", manifest: {} });
  const codeOf = async (fn) => {
    try {
      await fn();
      return null;
    } catch (error) {
      return error.code || error.name;
    }
  };
  const res = new EventEmitter();
  const token = core315.userActions.mint({}, res, "rho");
  check("reserveId: without a live token it throws user-action-required", await codeOf(() => rho.terminals.reserveId(undefined)) === "user-action-required");
  const reserved = rho.terminals.reserveId(token);
  check("reserveId: with one it returns newId's id", reserved === ids[0], reserved);
  fclock += 2_000; // past the 1 s TTL, the click's response still open
  const launch = { prompt: "a slow click" };
  const writeRefused = await codeOf(() => rho.terminals.write("r-1", "x", token));
  await rho.terminals.spawn({ cwd: "/fx", purpose: "review", id: reserved, initialAgentLaunch: launch });
  check("spawn: a launch with the reserved id and no token, past the TTL but before finish, reaches create once with that id",
    made.length === 1 && made[0].id === reserved && made[0].initialAgentLaunch?.prompt === "a slow click" && writeRefused === "user-action-required",
    JSON.stringify({ made, writeRefused }));
  check("spawn: the same id again is a TypeError (single use)",
    await codeOf(() => rho.terminals.spawn({ cwd: "/fx", id: reserved, initialAgentLaunch: launch })) === "TypeError");
  check("spawn: an unreserved id is a TypeError",
    await codeOf(() => rho.terminals.spawn({ cwd: "/fx", id: "00000000-0000-4000-8000-0000000000ff" })) === "TypeError");
  const fresh = core315.userActions.mint({}, new EventEmitter(), "rho");
  const second = rho.terminals.reserveId(fresh);
  check("spawn: another plugin's reservation is a TypeError for it",
    await codeOf(() => kappa.terminals.spawn({ cwd: "/fx", id: second, initialAgentLaunch: launch })) === "TypeError");
  // The 30 s rule, not the open-response one: past the TTL with the click's
  // response still open, a reservation needs a live token (assert, not isOpen).
  check("reserveId: a token past its TTL reserves nothing while its click's response is still open",
    await codeOf(() => rho.terminals.reserveId(token)) === "user-action-required");
  res.emit("finish");
  check("reserveId: a finished token reserves nothing", await codeOf(() => rho.terminals.reserveId(token)) === "user-action-required");
  const doneRes = new EventEmitter();
  const third = rho.terminals.reserveId(core315.userActions.mint({}, doneRes, "rho"));
  doneRes.emit("finish");
  check("spawn: after the click's response is sent its reservation is refused (user-action-required)",
    await codeOf(() => rho.terminals.spawn({ cwd: "/fx", id: third, initialAgentLaunch: launch })) === "user-action-required" && made.length === 1);
  const longRes = new EventEmitter();
  const longToken = core315.userActions.mint({}, longRes, "rho");
  const fourth = rho.terminals.reserveId(longToken);
  fclock += 6_000; // past openMaxMs, never finished
  check("spawn: past openMaxMs a reservation is refused",
    await codeOf(() => rho.terminals.spawn({ cwd: "/fx", id: fourth, initialAgentLaunch: launch })) === "user-action-required" && made.length === 1);
  const lastRes = new EventEmitter();
  const fifth = rho.terminals.reserveId(core315.userActions.mint({}, lastRes, "rho"));
  rho.reviewOwners.register((id) => id === "r-1");
  // fifth's reserveId pruned the expired ones; the rest were used at spawn.
  const reservedBefore = core315.registered().launchReservations;
  core315.withdraw("rho");
  const kept = core315.forPlugin({ id: "rho", manifest: rhoManifest });
  check("withdraw: drops the plugin's reservations", reservedBefore === 1 && core315.registered().launchReservations === 0,
    JSON.stringify({ reservedBefore, after: core315.registered().launchReservations }));
  check("withdraw: a withdrawn plugin cannot spawn, even with an id it reserved (plugin-inactive)",
    await codeOf(() => kept.terminals.spawn({ cwd: "/fx", id: fifth })) === "plugin-inactive" && made.length === 1);
  check("withdraw: a withdrawn plugin's claim is refused (plugin-inactive)", await codeOf(() => kept.reviewOwners.claim(["r-1"])) === "plugin-inactive");

  // reviewOwners.onActivity and claim, through a fresh core (rho is withdrawn above).
  const core2 = createPluginCore({ manifests: [], now: () => fclock, logger });
  const claimed2 = [];
  core2.bind({ terminals: { get: (id) => sessions315.get(id), isReview: () => false, claimReview: (list) => (claimed2.push([...list]), { stamped: list.length, hotDropped: true }) } });
  const owner1 = core2.forPlugin({ id: "rho", manifest: {} });
  const owner2 = core2.forPlugin({ id: "kappa", manifest: {} });
  const heard = [];
  owner1.reviewOwners.register((id) => id === "r-1");
  owner1.reviewOwners.onActivity((handle, state, previous) => heard.push([handle.id, state, previous, handle.busyEvidenceAt, handle.idleEvidenceAt, handle.waitingAt, Object.isFrozen(handle)]));
  owner2.reviewOwners.register((id) => id === "r-2");
  owner2.reviewOwners.onActivity(() => {
    throw new Error("kappa listener throws on purpose");
  });
  core2.emitReviewActivity(sessions315.get("r-1"), "finished", "running");
  core2.emitReviewActivity(sessions315.get("r-2"), "running", null);
  core2.emitReviewActivity(sessions315.get("r-2"), "finished", "running");
  check("reviewOwners.onActivity: a listener gets a frozen handle (busy/idle/waiting evidence) only for ids its own fn claims",
    JSON.stringify(heard) === JSON.stringify([["r-1", "finished", "running", 11, 12, 13, true]]), JSON.stringify(heard));
  check("reviewOwners.onActivity: a throwing listener is reported once",
    logs.filter((line) => line.includes("kappa: reviewOwners.onActivity threw")).length === 1, JSON.stringify(logs));
  const result = owner1.reviewOwners.claim(["r-1", "r-2", "", 7]);
  const none = owner1.reviewOwners.claim(["r-2"]);
  check("reviewOwners.claim: core gets only the ids the owner's fn claims; a frozen result; none owned never reaches core",
    JSON.stringify(claimed2) === JSON.stringify([["r-1"]]) && Object.isFrozen(result) && result.stamped === 1 && result.hotDropped === true
      && Object.isFrozen(none) && none.stamped === 0 && claimed2.length === 1, JSON.stringify({ claimed2, result, none }));

  // readFrame's typedSinceRead, and a null frame after a good viewport.
  const core3 = createPluginCore({ manifests: [], logger });
  core3.bind({ terminals: { get: (id) => sessions315.get(id), mirrorForRead: (session) => ({
    readViewport: async () => {
      if (typeDuringRead) session.shellInputAt = Date.now() + 1;
      return true;
    },
    readFrame: () => (frameNull ? null : { view: { lines: ["> "] }, frame: { rows: [] }, modes: { bracketedPaste: true } }),
  }) } });
  const view = core3.forPlugin({ id: "rho", manifest: {} }).terminals;
  sessions315.get("r-1").shellInputAt = 0;
  const quiet = await view.readFrame("r-1");
  delete sessions315.get("r-2").shellInputAt;
  const noInput = await view.readFrame("r-2");
  typeDuringRead = true;
  const typed = await view.readFrame("r-1");
  typeDuringRead = false;
  frameNull = true;
  const nullFrame = await view.readFrame("r-1");
  const nullRead = await view.read("r-1");
  frameNull = false;
  check("readFrame: typedSinceRead false with no input since the read began; true when input lands during the read",
    quiet?.typedSinceRead === false && noInput?.typedSinceRead === false && typed?.typedSinceRead === true && quiet.modes.bracketedPaste === true,
    JSON.stringify({ quiet: quiet?.typedSinceRead, noInput: noInput?.typedSinceRead, typed: typed?.typedSinceRead }));
  check("readFrame: a null frame after a good viewport reads null from both read and readFrame", nullFrame === null && nullRead === null);
  check("3.15 facades: no stray create or claim from the refused paths", made.length === 1 && claimed.length === 0);
}

// --- 3.20b: a feature's routes and timers (ctx.router.feature, ctx.timers.feature) ----------
// kappa's features: fast (on), slow (off: default), gated (off: its guard), tooled (unavailable:
// a missing tool). A stubbed route's handlers never run; lambda names an undeclared feature (its
// register() fails); mu's boot hook throws (its feature timers are cleared with the rest).
{
  const { lines: featureLogs, logger: featureLogger } = captureLogger();
  const kappa = { runs: 0, ticks: 0, fired: false, threw: [] };
  const counted = (_req, res) => {
    kappa.runs += 1;
    res.json({ ok: true, ran: true });
  };
  const fm = (id, order, features, extra = {}) => ({
    ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), routePrefixes: [`/api/${id}`], features, ...extra,
  });
  const featureHost = createPluginHost({
    manifests: [
      {
        manifest: fm("kappa", 10, {
          fast: { default: true },
          slow: { default: false },
          gated: { default: true, guard: () => ({ ok: false, reason: "never here" }) },
          tooled: { default: true, requires: { tools: ["acme-ctl"] } },
        }),
        server: {
          register(ctx) {
            kappa.ctx = ctx;
            const fast = ctx.router.feature("fast");
            const slow = ctx.router.feature("slow");
            const either = ctx.router.feature(["slow", "fast"]);
            const neither = ctx.router.feature(["slow", "gated"]);
            kappa.facades = { fast, slow, either, neither };
            fast.get("/api/kappa/fast", (_req, res) => res.json({ ok: true, fast: true }));
            fast.postJson("/api/kappa/fast-json", (req, res) => res.json({ ok: true, n: req.body?.n }));
            fast.get("/api/kappa/fast-stub", (req, res) => fast.stub(req, res));
            slow.get("/api/kappa/slow", counted).post("/api/kappa/slow", counted).put("/api/kappa/slow", counted)
              .patch("/api/kappa/slow", counted).delete("/api/kappa/slow", counted);
            slow.all("/api/kappa/slow-all", counted);
            slow.postJson("/api/kappa/slow-json", counted);
            slow.get("/api/kappa/slow-events", counted);
            either.get("/api/kappa/either", (_req, res) => res.json({ ok: true, either: true }));
            neither.post("/api/kappa/neither", counted);
            ctx.router.feature("tooled").get("/api/kappa/tooled", counted);
            for (const [what, call] of [
              ["router.feature(\"nope\")", () => ctx.router.feature("nope")],
              ["router.feature([])", () => ctx.router.feature([])],
              ["router.feature([\"fast\", 3])", () => ctx.router.feature(["fast", 3])],
              ["timers.feature(\"nope\")", () => ctx.timers.feature("nope")],
              ["timers.feature([\"fast\"])", () => ctx.timers.feature(["fast"])],
            ]) {
              try {
                call();
              } catch (error) {
                if (/not a feature this plugin's manifest declares/.test(error.message)) kappa.threw.push(what);
              }
            }
            const ft = ctx.timers.feature("fast");
            kappa.ft = ft;
            kappa.interval = ft.setInterval(() => {
              kappa.ticks += 1;
            }, 15);
            kappa.longFast = ft.setTimeout(() => {}, 60_000);
            ft.setTimeout(() => {
              kappa.fired = true;
            }, 5);
            kappa.plain = ctx.timers.setTimeout(() => {}, 60_000);
          },
        },
      },
      {
        manifest: fm("lambda", 20, { only: { default: true } }),
        server: {
          register(ctx) {
            ctx.router.feature("missing");
          },
        },
      },
      {
        manifest: fm("mu", 30, { worker: { default: true } }),
        server: {
          register(ctx) {
            ctx.timers.feature("worker").setInterval(() => {}, 1000);
            ctx.lifecycle.on("late", () => {
              throw new Error("mu's hook throws on purpose");
            });
          },
        },
      },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), platform: fakePlatform, mode: "primary",
    core: { logger: featureLogger, stateDir: "/fx/state", shutdownCapMs: 500, isShuttingDown: () => false },
  });
  featureHost.registerAll();
  // Booted (kappa serves an EventSource only then); mu's hook throws here.
  featureHost.runBootPhase("late");
  const statusOf = (id) => featureHost.status().find((s) => s.id === id);
  {
    const k = statusOf("kappa");
    const states = Object.fromEntries(Object.entries(k.features).map(([name, f]) => [name, `${f.state}/${f.reason}`]));
    check("router.feature: kappa on, its features fast on, slow off, gated off (guard), tooled unavailable",
      k.state === "on" && k.registered && k.features.fast.state === "on" && k.features.slow.state === "off"
        && k.features.gated.state === "off" && k.features.tooled.state === "unavailable", JSON.stringify(states));
    const { fast, slow, either, neither } = kappa.facades;
    check("router.feature: `on` is any named feature on (fast, [slow, fast]); off for slow and [slow, gated]",
      fast.on === true && slow.on === false && either.on === true && neither.on === false && Object.isFrozen(fast));
    check("router.feature / timers.feature: an undeclared, empty or non-string name throws (5 of 5)",
      kappa.threw.length === 5, JSON.stringify(kappa.threw));
    const l = statusOf("lambda");
    check("router.feature: an undeclared feature fails register() (lambda failed, its reason names it)",
      l.state === "failed" && l.reason.includes("router.feature: \"missing\" is not a feature this plugin's manifest declares")
        && featureLogs.some((line) => line.includes("[plugins] lambda failed")), l.reason);
    const stubs = kappa.ctx.router.stack.filter((layer) => layer.route)
      .map((layer) => [`${Object.keys(layer.route.methods).join(",")} ${layer.route.path}`, featureStubOf(layer.route.stack.at(-1).handle)]);
    const stubOf = (key) => stubs.find(([k2]) => k2 === key)?.[1];
    check("featureStubOf: a stub route names its features; a feature's own route and any other function, null",
      JSON.stringify(stubOf("get /api/kappa/slow")) === '["slow"]' && JSON.stringify(stubOf("post /api/kappa/neither")) === '["slow","gated"]'
        && JSON.stringify(stubOf("post /api/kappa/slow-json")) === '["slow"]' && stubOf("get /api/kappa/fast") === null
        && stubOf("get /api/kappa/either") === null && featureStubOf(counted) === null && featureStubOf(undefined) === null,
      JSON.stringify(stubs));
    check("router.feature: off, postJson registers the stub alone (no 415 or userAction step), on its full chain",
      kappa.ctx.router.stack.find((layer) => layer.route?.path === "/api/kappa/slow-json").route.stack.length === 1
        && kappa.ctx.router.stack.find((layer) => layer.route?.path === "/api/kappa/fast-json").route.stack.length === 3);
  }
  const fapp = express();
  fapp.use(express.json({ limit: "1mb" }));
  fapp.use(featureHost.middleware);
  fapp.use((error, req, res, _next) => {
    if (featureHost.handleBodyError(error, req, res)) return;
    res.status(error.status || 500).json({ error: "core", status: error.status || 500 });
  });
  const featureServer = http.createServer(fapp);
  await new Promise((resolveListen) => featureServer.listen(0, "127.0.0.1", resolveListen));
  const fport = featureServer.address().port;
  // The legacy object, plus its code and a message top-level (4.5b); kappa's
  // title is BASE's.
  const featureMessage = (feature) => {
    const names = feature.split("|");
    return `${names.length > 1 ? `The ${names.join(" and ")} features of` : `The ${feature} feature of`} ${BASE.title} `
      + `${names.length > 1 ? "are" : "is"} off on this server (${PLUGIN_ERROR_CODES.feature}).`;
  };
  const isStub = (answer, feature, reasonPart) => answer.status === 503 && answer.json?.ok === false
    && answer.json.error?.code === PLUGIN_ERROR_CODES.feature && answer.json.error.plugin === "kappa"
    && answer.json.error.feature === feature && answer.json.error.reason.includes(reasonPart)
    && answer.json.code === PLUGIN_ERROR_CODES.feature && answer.json.message === featureMessage(feature)
    && answer.headers["cache-control"] === "no-store" && /application\/json/.test(answer.headers["content-type"] || "");
  {
    check("PLUGIN_ERROR_CODES.feature is plugin_feature_disabled", PLUGIN_ERROR_CODES.feature === "plugin_feature_disabled");
    const fast = await request(fport, "GET", "/api/kappa/fast");
    const either = await request(fport, "GET", "/api/kappa/either");
    check("router.feature: an on feature's route, and an any-of route with one on, answer their own handlers",
      fast.status === 200 && fast.json?.fast === true && either.status === 200 && either.json?.either === true, JSON.stringify([fast, either].map((a) => a.status)));
    const jsonOk = await request(fport, "POST", "/api/kappa/fast-json", { headers: JSON_HEADERS, body: '{"n":7}' });
    const jsonPlain = await request(fport, "POST", "/api/kappa/fast-json", { headers: { "Content-Type": "text/plain" }, body: "7" });
    check("router.feature: an on feature's postJson keeps the 415 helper", jsonOk.status === 200 && jsonOk.json?.n === 7 && jsonPlain.status === 415,
      JSON.stringify([jsonOk.status, jsonPlain.status]));
    const answers = [];
    for (const [method, urlPath, body] of [
      ["GET", "/api/kappa/slow"], ["POST", "/api/kappa/slow", "{}"], ["PUT", "/api/kappa/slow", "{}"], ["PATCH", "/api/kappa/slow", "{}"],
      ["DELETE", "/api/kappa/slow"], ["GET", "/api/kappa/slow-all"], ["PUT", "/api/kappa/slow-all", "{}"],
      ["POST", "/api/kappa/slow-json", "{}"],
    ]) {
      answers.push([`${method} ${urlPath}`, await request(fport, method, urlPath, body === undefined ? {} : { headers: JSON_HEADERS, body })]);
    }
    const plainToStub = await request(fport, "POST", "/api/kappa/slow-json", { headers: { "Content-Type": "text/plain" }, body: "x" });
    answers.push(["POST /api/kappa/slow-json (text/plain)", plainToStub]);
    const bad = answers.filter(([, answer]) => !isStub(answer, "slow", "not enabled"));
    check("router.feature: every method of an off feature (get/post/put/patch/delete/all/postJson) answers 503 plugin_feature_disabled, no-store",
      bad.length === 0, JSON.stringify(bad.map(([what, answer]) => [what, answer.status, answer.text])));
    const head = await request(fport, "HEAD", "/api/kappa/slow");
    check("router.feature: HEAD on an off GET route is the stub's 503 too", head.status === 503, String(head.status));
    const events = await openStream(fport, "/api/kappa/slow-events");
    check("router.feature: an EventSource on an off feature's route gets 204 no-store (never retried into a 503)",
      events.status === 204 && events.headers?.["cache-control"] === "no-store", JSON.stringify(events));
    const neither = await request(fport, "POST", "/api/kappa/neither", { headers: JSON_HEADERS, body: "{}" });
    check("router.feature: an any-of route with none on names both features and each one's reason",
      isStub(neither, "slow|gated", "slow: not enabled; gated: guard: never here"), neither.text);
    const tooled = await request(fport, "GET", "/api/kappa/tooled");
    check("router.feature: an unavailable feature's route is the stub with its missing requirement", isStub(tooled, "tooled", "missing tool acme-ctl"), tooled.text);
    const selfStub = await request(fport, "GET", "/api/kappa/fast-stub");
    check("router.feature: the facade's stub(req, res) answers it from a handler (feature fast)",
      selfStub.status === 503 && selfStub.json?.error?.feature === "fast" && selfStub.json.error.code === PLUGIN_ERROR_CODES.feature, selfStub.text);
    const malformedOff = await request(fport, "POST", "/api/kappa/slow", { headers: JSON_HEADERS, body: "{" });
    const malformedOffJson = await request(fport, "POST", "/api/kappa/slow-json", { headers: JSON_HEADERS, body: "{" });
    const malformedOn = await request(fport, "POST", "/api/kappa/fast-json", { headers: JSON_HEADERS, body: "{" });
    check("handleBodyError: a malformed body on an off feature's path answers its stub; on an on feature's path core answers",
      isStub(malformedOff, "slow", "not enabled") && isStub(malformedOffJson, "slow", "not enabled")
        && malformedOn.status === 400 && malformedOn.json?.error === "core", JSON.stringify([malformedOff.status, malformedOffJson.status, malformedOn.text]));
    check("router.feature: a stubbed route's handlers never ran", kappa.runs === 0, String(kappa.runs));
  }
  {
    await sleep(40);
    const k = statusOf("kappa");
    const { ft } = kappa;
    check("timers.feature: a feature's timers count under status().features[name].timers (fast 2: the interval and a long timeout; a fired one left)",
      kappa.fired && kappa.ticks > 0 && k.features.fast.timers === 2 && k.features.slow.timers === 0 && k.features.gated.timers === 0,
      JSON.stringify(Object.fromEntries(Object.entries(k.features).map(([name, f]) => [name, f.timers]))));
    check("timers.feature: the plugin's count (and ctx.timers.count()) holds every facade's; a facade's count() its own",
      k.timers === 3 && kappa.ctx.timers.count() === 3 && ft.count() === 2 && kappa.ctx.timers.feature("slow").count() === 0,
      JSON.stringify({ timers: k.timers, all: kappa.ctx.timers.count(), fast: ft.count() }));
    check("timers.feature: one facade per name, with no nested .feature",
      kappa.ctx.timers.feature("fast") === ft && ft.feature === undefined && Object.isFrozen(ft));
    kappa.ctx.timers.clearTimeout(kappa.longFast);
    ft.clear(kappa.plain);
    const afterClear = statusOf("kappa");
    check("timers.feature: any facade's clear clears and uncounts the plugin's timer",
      afterClear.features.fast.timers === 1 && afterClear.timers === 1, JSON.stringify({ fast: afterClear.features.fast.timers, all: afterClear.timers }));
    const m = statusOf("mu");
    check("timers.feature: a plugin that fails in a boot hook has its feature timers cleared",
      m.state === "failed" && m.features.worker.timers === 0 && m.timers === 0, JSON.stringify({ state: m.state, worker: m.features.worker }));
    featureHost.stopAll();
    const ticks = kappa.ticks;
    await sleep(40);
    const stopped = statusOf("kappa");
    check("timers.feature: stopAll ends a feature's interval and zeroes its count", kappa.ticks === ticks
      && stopped.timers === 0 && Object.values(stopped.features).every((f) => f.timers === 0), JSON.stringify({ ticks, now: kappa.ticks }));
  }
  await new Promise((resolveClose) => featureServer.close(resolveClose));
}

// --- 5.19: ctx.events.publish (the events socket's push topics) -------------------------------
// A host over the real events socket (src/server/http/events-socket.js, import-free) with a
// recording connection: a plugin with `events: true` gets the topic named its id before its
// register() (a publish from register() goes out), any other name is refused (counted once
// per name, logged), a plugin without the field publishes nothing, a failed plugin's topic is
// withdrawn and its publish dropped (register() throwing, a boot hook throwing, a dependent
// failing with it), a taken name fails the plugin, and a host without core.events returns
// false from every publish.
{
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const socket = createEventsSocket({ bootId: "boot-fx", terminalSummaries: () => [], every: () => () => {}, log: { warn: () => {} } });
  const offered = [];
  const withdrawn = [];
  const publisher = {
    offer: (topic) => {
      offered.push(topic);
      return socket.publisher.offer(topic);
    },
    withdraw: (topic) => {
      withdrawn.push(topic);
      return socket.publisher.withdraw(topic);
    },
    publish: socket.publisher.publish,
  };
  const ctxs = {};
  const keep = (id, extra) => (ctx) => {
    ctxs[id] = ctx;
    extra?.(ctx);
  };
  const { lines, logger } = captureLogger();
  const eventsHost = createPluginHost({
    manifests: [
      { manifest: m("ev-echo", 10, { events: true }), server: { register: keep("ev-echo", (ctx) => {
        ctxs.registerPublish = ctx.events.publish("ev-echo", { phase: "register" });
      }) } },
      { manifest: m("ev-quiet", 20), server: { register: keep("ev-quiet") } },
      { manifest: m("ev-boom", 30, { events: true }), server: { register: keep("ev-boom", () => {
        throw new Error("ev-boom exploded on purpose");
      }) } },
      { manifest: m("ev-hook", 40, { events: true, boot: "afterTasksStart" }), server: { register: keep("ev-hook", (ctx) => {
        ctx.lifecycle.on("afterTasksStart", () => {
          throw new Error("ev-hook's boot hook threw on purpose");
        });
      }) } },
      { manifest: m("ev-dependent", 50, { events: true, requires: { plugins: ["ev-hook"] } }), server: { register: keep("ev-dependent") } },
      { manifest: m("terminals", 60, { events: true }), server: { register: keep("terminals") } },
      { manifest: m("ev-off", 70, { events: true, defaultEnabled: false }), server: { register: keep("ev-off") } },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary",
    core: { logger, shutdownCapMs: 200, events: publisher },
  });
  const frames = [];
  const conn = socket.attachConnection({ send: (frame) => frames.push(frame) });
  eventsHost.registerAll();
  const statusOf = (id) => eventsHost.status().find((s) => s.id === id);
  // The socket connected before registerAll: a second one sees what was offered.
  const later = [];
  socket.attachConnection({ send: (frame) => later.push(frame) });
  check("ctx.events: offered just before register() for each on plugin with events: true, in run order (the off one never)",
    offered.join() === "ev-echo,ev-boom,ev-hook,ev-dependent,terminals"
      && JSON.stringify(later[0]?.topics) === JSON.stringify(["terminals", "ev-echo", "ev-hook", "ev-dependent"]),
    JSON.stringify({ offered, ready: later[0]?.topics }));
  check("ctx.events: a publish from register() goes out (its topic was offered first)", ctxs.registerPublish === true
    && socket.stats().seq["ev-echo"] === 1, JSON.stringify(socket.stats().seq));
  check("ctx.events: a name the socket refuses (a core topic) fails that plugin", statusOf("terminals").state === "failed"
    && statusOf("terminals").reason.includes("events topic terminals is taken") && ctxs.terminals === undefined, statusOf("terminals").reason);
  check("ctx.events: register() throwing withdraws the topic it was offered", statusOf("ev-boom").state === "failed"
    && withdrawn.includes("ev-boom") && !socket.stats().seq["ev-boom"], JSON.stringify({ withdrawn, seq: socket.stats().seq }));
  check("ctx.events: frozen, publish only", Object.isFrozen(ctxs["ev-echo"].events) && Object.keys(ctxs["ev-echo"].events).join() === "publish");

  socket.handleConnectionMessage(conn, { type: "subscribe", topics: ["ev-echo", "ev-hook", "ev-dependent", "ev-boom", "ev-quiet"] });
  const subscribed = frames.find((f) => f.type === "subscribed");
  check("a subscribe names an off, failed or undeclared plugin's topic unknown", JSON.stringify(subscribed?.topics) === JSON.stringify(["ev-echo", "ev-hook", "ev-dependent"])
    && JSON.stringify(subscribed?.unknown) === JSON.stringify(["ev-boom", "ev-quiet"]), JSON.stringify(subscribed));
  frames.length = 0;
  const echo = ctxs["ev-echo"];
  const sent = echo.events.publish("ev-echo", { requestId: "req_fx1" });
  check("ctx.events.publish: its own topic reaches a subscribed socket as {type, seq, payload} (seq +1)", sent === true
    && JSON.stringify(frames) === JSON.stringify([{ type: "ev-echo", seq: 2, payload: { requestId: "req_fx1" } }]), JSON.stringify(frames));
  frames.length = 0;
  const errorsBefore = statusOf("ev-echo").health.errors;
  const wrong = [echo.events.publish("ev-hook", { x: 1 }), echo.events.publish("ev-hook", { x: 2 }), echo.events.publish("terminals", {}),
    echo.events.publish(undefined, {}), ctxs["ev-quiet"].events.publish("ev-quiet", {})];
  const echoNow = statusOf("ev-echo");
  check("ctx.events.publish: another plugin's topic, a core topic or no name is refused (false), nothing sent",
    wrong.every((r) => r === false) && frames.length === 0 && socket.stats().seq["ev-hook"] === 0, JSON.stringify({ wrong, frames }));
  check("…counted in health once per name, and logged", echoNow.health.errors - errorsBefore === 3
    && echoNow.health.lastError.includes("is not this plugin's")
    && lines.filter((l) => l.includes("[plugin:ev-echo] events.publish threw")).length === 3, JSON.stringify(echoNow.health));
  check("ctx.events.publish: a plugin whose manifest lacks events: true publishes nothing (refused)",
    statusOf("ev-quiet").health.errors === 1 && statusOf("ev-quiet").state === "on", JSON.stringify(statusOf("ev-quiet").health));
  check("ctx.events.publish: a failed plugin's ctx publishes nothing", ctxs["ev-boom"].events.publish("ev-boom", {}) === false);

  const hookBefore = ctxs["ev-hook"].events.publish("ev-hook", { n: 1 });
  check("ctx.events.publish: a running plugin's own topic is sent", hookBefore === true && frames.at(-1)?.type === "ev-hook");
  eventsHost.runBootPhase("afterTerminalsRestored");
  eventsHost.runBootPhase("beforeNotificationsStart");
  eventsHost.runBootPhase("afterTasksStart");
  frames.length = 0;
  const after = [ctxs["ev-hook"].events.publish("ev-hook", { n: 2 }), ctxs["ev-dependent"].events.publish("ev-dependent", { n: 2 })];
  check("a boot hook throwing withdraws the topic, and its dependent's (failed with it); their publishes are dropped",
    statusOf("ev-hook").state === "failed" && statusOf("ev-dependent").state === "failed"
      && withdrawn.includes("ev-hook") && withdrawn.includes("ev-dependent")
      && after.every((r) => r === false) && frames.length === 0,
    JSON.stringify({ withdrawn, after, frames, hook: statusOf("ev-hook").state, dep: statusOf("ev-dependent").state }));
  const resub = [];
  const c2 = socket.attachConnection({ send: (frame) => resub.push(frame) });
  socket.handleConnectionMessage(c2, { type: "subscribe", topics: ["ev-hook", "ev-echo"] });
  check("…and a later subscribe finds it unknown; the healthy plugin's still answers its marker",
    JSON.stringify(resub[0]?.topics) === JSON.stringify(["terminals", "ev-echo"])
      && JSON.stringify(resub[1]?.unknown) === JSON.stringify(["ev-hook"])
      && resub[2]?.type === "ev-echo" && resub[2]?.full === true, JSON.stringify(resub));

  const bareHost = createPluginHost({
    manifests: [{ manifest: m("ev-bare", 10, { events: true }), server: { register: keep("ev-bare") } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: captureLogger().logger },
  });
  bareHost.registerAll();
  check("no core.events (no events socket): the plugin registers and every publish returns false",
    bareHost.status()[0].state === "on" && ctxs["ev-bare"].events.publish("ev-bare", {}) === false
      && bareHost.status()[0].health.errors === 0);
}

// --- 5.15: ctx.retention.register (storage providers) ----------------------------------------
// A host over a recording retention core: the provider registers as "<plugin id>.<name>"; a
// candidate outside the plugin's state (its stateFiles or plugins/<id>/, inside the state dir)
// or malformed is dropped (skipped outside-plugin-state, counted in health once per name) at
// scan and again at apply; a bad name or a missing scan/apply throws; a failed plugin's
// providers are unregistered (register() throwing, a boot hook throwing, a dependent); after
// stopAll a scan is empty and an apply skips plugin-not-running; no core.retention: null.
{
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const registered = new Map();
  const unregistered = [];
  const retentionCore = {
    register: (provider) => registered.set(provider.id, provider),
    unregister: (id) => {
      unregistered.push(id);
      return registered.delete(id);
    },
  };
  const applied = [];
  const offered = [
    { path: "rt-a/runs/one.log", bytes: 5, action: "delete", reason: "idle" },
    { path: "plugins/rt-a/cache.bin", bytes: 7, action: "trim", afterBytes: 2, reason: "budget" },
    { path: "rt-a.json", bytes: 3, action: "delete", reason: "expired" },
    { path: "../escape.log", bytes: 1, action: "delete", reason: "idle" },
    { path: "/abs/rt-a/x.log", bytes: 1, action: "delete", reason: "idle" },
    { path: "rt-a/../rt-b/x.log", bytes: 1, action: "delete", reason: "idle" },
    { path: "rt-b/x.log", bytes: 1, action: "delete", reason: "idle" },
    { path: "rt-a.json.old", bytes: 1, action: "delete", reason: "idle" },
    { path: "plugins/rt-b/x", bytes: 1, action: "delete", reason: "idle" },
    { path: "rt-a/x.log", bytes: 1, action: "trim", reason: "idle" },
    { path: "rt-a/y.log", bytes: 1, action: "delete", reason: "" },
    { path: "rt-a/z.log", bytes: -1, action: "delete", reason: "idle" },
  ];
  const provider = (name) => ({
    name,
    label: `Fixture ${name}`,
    scan: async () => ({ candidates: offered.map((c) => ({ ...c })), skipped: [{ reason: "own-skip", count: 1 }] }),
    apply: async (list) => {
      applied.push(...list.map((c) => c.path));
      return { done: list.map((c) => ({ path: c.path, action: c.action, reason: c.reason, before: c.bytes, after: 0 })), skipped: [], failed: [] };
    },
  });
  const ctxs = {};
  const retentionHost = createPluginHost({
    manifests: [
      { manifest: m("rt-a", 10, { stateFiles: ["rt-a.json", "rt-a"] }), server: { register: (ctx) => {
        ctxs.a = ctx;
        ctxs.aId = ctx.retention.register(provider("runLogs"));
        for (const [key, bad] of [["badName", { ...provider("Bad-Name") }], ["noScan", { ...provider("other"), scan: null }]]) {
          try {
            ctx.retention.register(bad);
          } catch (error) {
            ctxs[key] = error.message;
          }
        }
      } } },
      { manifest: m("rt-boom", 20), server: { register: (ctx) => {
        ctxs.boomId = ctx.retention.register(provider("logs"));
        throw new Error("rt-boom exploded on purpose");
      } } },
      { manifest: m("rt-hook", 30, { boot: "afterTasksStart" }), server: { register: (ctx) => {
        ctxs.hookId = ctx.retention.register(provider("logs"));
        ctx.lifecycle.on("afterTasksStart", () => {
          throw new Error("rt-hook's boot hook threw on purpose");
        });
      } } },
      { manifest: m("rt-dependent", 40, { requires: { plugins: ["rt-hook"] } }), server: { register: (ctx) => {
        ctxs.depId = ctx.retention.register(provider("logs"));
      } } },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary",
    core: { logger: captureLogger().logger, shutdownCapMs: 200, stateDir: "/fixture/state", retention: retentionCore },
  });
  retentionHost.registerAll();
  const statusOf = (id) => retentionHost.status().find((s) => s.id === id);
  const stub = { shouldStop: () => false, between: async () => {}, now: Date.now };
  check("ctx.retention.register: the id is <plugin id>.<name>, its label kept; frozen, register only",
    ctxs.aId === "rt-a.runLogs" && registered.get("rt-a.runLogs")?.label === "Fixture runLogs" && Object.isFrozen(ctxs.a.retention) &&
      Object.keys(ctxs.a.retention).join() === "register", JSON.stringify([...registered.keys()]));
  check("ctx.retention.register: a name that is not lowerCamel throws, a provider without scan or apply throws (the plugin stays on)",
    /not a provider name/.test(ctxs.badName || "") && /needs scan and apply/.test(ctxs.noScan || "") && statusOf("rt-a").state === "on",
    JSON.stringify({ badName: ctxs.badName, noScan: ctxs.noScan }));
  const errorsBefore = statusOf("rt-a").health.errors;
  const scanned = await registered.get("rt-a.runLogs").scan(stub);
  const again = await registered.get("rt-a.runLogs").scan(stub);
  check("scan: only candidates under its stateFiles or plugins/<id>/ pass (a trim with afterBytes); the rest skipped outside-plugin-state",
    JSON.stringify(scanned.candidates.map((c) => c.path)) === JSON.stringify(["rt-a/runs/one.log", "plugins/rt-a/cache.bin", "rt-a.json"]) &&
      JSON.stringify(scanned.skipped) === JSON.stringify([{ reason: "own-skip", count: 1 }, { reason: "outside-plugin-state", count: 9 }]),
    JSON.stringify(scanned));
  check("…counted in health once per provider name (two scans: one error)", statusOf("rt-a").health.errors - errorsBefore === 1 &&
    again.candidates.length === 3 && /outside this plugin's state/.test(statusOf("rt-a").health.lastError), JSON.stringify(statusOf("rt-a").health));
  const result = await registered.get("rt-a.runLogs").apply(offered.map((c) => ({ ...c })), stub);
  check("apply: the plugin's apply sees only the candidates that pass the same filter",
    JSON.stringify(applied) === JSON.stringify(["rt-a/runs/one.log", "plugins/rt-a/cache.bin", "rt-a.json"]) && result.done.length === 3,
    JSON.stringify(applied));
  check("register() throwing: the provider it registered is unregistered with the plugin's failure",
    ctxs.boomId === "rt-boom.logs" && statusOf("rt-boom").state === "failed" && !registered.has("rt-boom.logs") && unregistered.includes("rt-boom.logs"),
    JSON.stringify({ unregistered, state: statusOf("rt-boom").state }));
  retentionHost.runBootPhase("afterTerminalsRestored");
  retentionHost.runBootPhase("beforeNotificationsStart");
  retentionHost.runBootPhase("afterTasksStart");
  check("a boot hook throwing unregisters its plugin's provider and its dependent's (failed with it)",
    statusOf("rt-hook").state === "failed" && statusOf("rt-dependent").state === "failed" && !registered.has("rt-hook.logs") &&
      !registered.has("rt-dependent.logs") && registered.has("rt-a.runLogs"), JSON.stringify({ unregistered, left: [...registered.keys()] }));
  const kept = registered.get("rt-a.runLogs");
  retentionHost.stopAll();
  const stoppedScan = await kept.scan(stub);
  const stoppedApply = await kept.apply([{ path: "rt-a/runs/one.log", bytes: 5, action: "delete", reason: "idle" }], stub);
  check("after stopAll: a scan lists nothing, an apply skips plugin-not-running (the plugin's apply never runs)",
    stoppedScan.candidates.length === 0 && stoppedApply.done.length === 0 && stoppedApply.skipped[0]?.reason === "plugin-not-running" && applied.length === 3,
    JSON.stringify({ stoppedScan, stoppedApply }));

  const bare = {};
  const bareHost = createPluginHost({
    manifests: [{ manifest: m("rt-bare", 10), server: { register: (ctx) => {
      bare.id = ctx.retention.register(provider("logs"));
    } } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: captureLogger().logger },
  });
  bareHost.registerAll();
  check("no core.retention: register returns null, the plugin registers", bare.id === null && bareHost.status()[0].state === "on");
}

// --- 5.26: ctx.timers.every (a named singleton interval on core.every) ------------------------
// ev-a registers its intervals through core.every, here a real createLifecycle() on a fake
// interval clock (a tick runs on demand) with isFatal accepting everything, so a plugin step's
// error reaching it would be rethrown; a recorder wraps it. ev-boom's register() throws after
// its every(), ev-hook's boot hook throws after its every(). A last host has no core.every.
{
  const m = (id, order, extra = {}) => ({ ...BASE, id, order, defaultEnabled: true, settingsKey: pluginSettingsKey(id), ...extra });
  const live = new Map();
  let seq = 0;
  const clock = {
    setInterval: (fn, ms) => {
      const handle = { id: ++seq, fn, ms, unrefed: false, unref() { this.unrefed = true; } };
      live.set(handle.id, handle);
      return handle;
    },
    clearInterval: (handle) => live.delete(handle?.id),
  };
  const { lines: registryLogs, logger: registryLogger } = captureLogger();
  const lifecycle = createLifecycle({ logger: registryLogger, isFatal: () => true, ...clock });
  const asked = [];
  const handleOf = new Map();
  const every = (name, ms, fn, options) => {
    const before = seq;
    const cancel = lifecycle.every(name, ms, fn, options);
    asked.push({ name, ms, options, started: typeof cancel === "function" });
    if (seq > before) handleOf.set(name, live.get(seq));
    return cancel;
  };
  const tick = (name) => handleOf.get(name)?.fn();
  const listed = () => lifecycle.timers().map((t) => t.name);
  const ev = { polls: 0, refused: {} };
  const { lines: everyLogs, logger: everyLogger } = captureLogger();
  const everyHost = createPluginHost({
    manifests: [
      { manifest: m("ev-a", 10, { features: { fast: { default: true } } }), server: { register(ctx) {
        ev.ctx = ctx;
        ev.poll = ctx.timers.every("poll", 1000, () => {
          ev.polls += 1;
        });
        ev.kept = ctx.timers.every("kept-ref", 2000, () => {}, { unref: false });
        ev.fast = ctx.timers.feature("fast").every("fast-tick", 500, () => {});
        ctx.timers.every("boom", 100, () => {
          throw new Error("an every step that throws on purpose");
        });
        ctx.timers.every("lost", 100, async () => {
          throw new Error("an every step that rejects on purpose");
        });
        for (const [key, args] of [
          ["spaced", ["Bad Name", 100, () => {}]], ["empty", ["", 100, () => {}]], ["dotted", ["a.b", 100, () => {}]],
          ["notFn", ["tick", 100, "tick"]], ["zero", ["tick", 0, () => {}]],
        ]) {
          try {
            ctx.timers.every(...args);
          } catch (error) {
            ev.refused[key] = error;
          }
        }
      } } },
      { manifest: m("ev-boom", 20), server: { register(ctx) {
        ev.boomCtx = ctx;
        ctx.timers.every("doomed", 100, () => {});
        throw new Error("ev-boom exploded on purpose");
      } } },
      { manifest: m("ev-hook", 30, { boot: "afterTasksStart" }), server: { register(ctx) {
        ctx.timers.every("hooked", 100, () => {});
        ctx.lifecycle.on("afterTasksStart", () => {
          throw new Error("ev-hook's boot hook threw on purpose");
        });
      } } },
    ],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary",
    core: { logger: everyLogger, shutdownCapMs: 200, every },
  });
  everyHost.registerAll();
  const statusOf = (id) => everyHost.status().find((s) => s.id === id);
  const askedOf = (name) => asked.filter((a) => a.name === name);
  check("ctx.timers.every: core.every gets \"<plugin id>.<name>\", its ms and {unref} (true by default, false kept)",
    askedOf("ev-a.poll")[0]?.ms === 1000 && askedOf("ev-a.poll")[0]?.options?.unref === true
      && askedOf("ev-a.kept-ref")[0]?.options?.unref === false && askedOf("ev-a.fast-tick")[0]?.ms === 500,
    JSON.stringify(asked));
  check("ctx.timers.every: the registry unrefs by default and keeps {unref: false}",
    handleOf.get("ev-a.poll")?.unrefed === true && handleOf.get("ev-a.kept-ref")?.unrefed === false);
  check("ctx.timers.every: listed in the registry's timers() by that name (a failed plugin's is gone)",
    JSON.stringify(listed()) === JSON.stringify(["ev-a.poll", "ev-a.kept-ref", "ev-a.fast-tick", "ev-a.boom", "ev-a.lost", "ev-hook.hooked"]),
    JSON.stringify(listed()));
  const a = statusOf("ev-a");
  check("ctx.timers.every: counted in status().timers and count(); a feature facade's under features[name].timers",
    a.timers === 5 && ev.ctx.timers.count() === 5 && a.features.fast.timers === 1 && ev.ctx.timers.feature("fast").count() === 1,
    JSON.stringify({ timers: a.timers, fast: a.features.fast.timers }));
  check("ctx.timers.every: a name off /^[a-z0-9][a-z0-9-]*$/, a callback that is not a function or a bad interval throws a TypeError (the plugin stays on)",
    ["spaced", "empty", "dotted", "notFn", "zero"].every((key) => ev.refused[key] instanceof TypeError) && a.state === "on",
    JSON.stringify(Object.fromEntries(Object.entries(ev.refused).map(([key, error]) => [key, error?.message]))));
  tick("ev-a.poll");
  check("ctx.timers.every: a tick runs the step, the registry counts the run",
    ev.polls === 1 && lifecycle.timers().find((t) => t.name === "ev-a.poll")?.runs === 1);
  const errorsBefore = a.health.errors;
  let escaped = null;
  try {
    tick("ev-a.boom");
    await tick("ev-a.lost");
  } catch (error) {
    escaped = error;
  }
  await sleep(10);
  const afterThrow = statusOf("ev-a");
  const threw = (text) => everyLogs.filter((line) => line.includes(`[plugin:ev-a] timer threw: ${text}`)).length;
  check("ctx.timers.every: a throw and a rejection are logged once each by the host and counted in health, never fatal",
    escaped === null && afterThrow.health.errors - errorsBefore === 2 && threw("an every step that throws on purpose") === 1
      && threw("an every step that rejects on purpose") === 1 && afterThrow.state === "on",
    JSON.stringify({ escaped: escaped?.message, health: afterThrow.health, everyLogs }));
  check("ctx.timers.every: ... and never by the registry (no [lifecycle] line, no failure counted, its isFatal never asked)",
    !registryLogs.some((line) => line.includes("[lifecycle] every"))
      && lifecycle.timers().filter((t) => t.name === "ev-a.boom" || t.name === "ev-a.lost").every((t) => t.runs === 1 && t.failures === 0),
    JSON.stringify({ registryLogs, timers: lifecycle.timers() }));
  let duplicate = null;
  try {
    ev.ctx.timers.feature("fast").every("poll", 1000, () => {});
  } catch (error) {
    duplicate = error;
  }
  check("ctx.timers.every: a second live timer of that name throws, from any facade",
    /timer ev-a\.poll is already registered/.test(duplicate?.message || "") && statusOf("ev-a").timers === 5, duplicate?.message);
  ev.ctx.timers.clearInterval(ev.kept);
  const afterClear = statusOf("ev-a");
  check("ctx.timers.every: clearInterval(handle) cancels it: unlisted, its interval cleared, uncounted",
    !listed().includes("ev-a.kept-ref") && ![...live.values()].includes(handleOf.get("ev-a.kept-ref")) && afterClear.timers === 4,
    JSON.stringify({ listed: listed(), timers: afterClear.timers }));
  const rearmed = ev.ctx.timers.every("kept-ref", 2000, () => {});
  check("ctx.timers.every: the name can be re-armed after its cancel", listed().includes("ev-a.kept-ref") && statusOf("ev-a").timers === 5);
  rearmed();
  ev.fast();
  check("ctx.timers.every: its returned cancel cancels it too (the feature's count follows)",
    !listed().includes("ev-a.kept-ref") && !listed().includes("ev-a.fast-tick") && statusOf("ev-a").features.fast.timers === 0
      && statusOf("ev-a").timers === 3, JSON.stringify(listed()));
  check("markFailed (register() threw): its every() is cancelled, unlisted and uncounted",
    statusOf("ev-boom").state === "failed" && askedOf("ev-boom.doomed")[0]?.started === true && !listed().includes("ev-boom.doomed")
      && ![...live.values()].includes(handleOf.get("ev-boom.doomed")) && statusOf("ev-boom").timers === 0, JSON.stringify(listed()));
  const late = ev.boomCtx.timers.every("late", 100, () => {});
  check("ctx.timers.every after the plugin's timers closed: a no-op cancel, core.every never asked, never counted",
    typeof late === "function" && askedOf("ev-boom.late").length === 0 && statusOf("ev-boom").timers === 0 && late() === undefined);
  everyHost.runBootPhase("afterTerminalsRestored");
  everyHost.runBootPhase("beforeNotificationsStart");
  everyHost.runBootPhase("afterTasksStart");
  check("markFailed (a boot hook threw): its every() is unlisted", statusOf("ev-hook").state === "failed" && !listed().includes("ev-hook.hooked"),
    JSON.stringify(listed()));
  // The registry's stopAll runs before its stop steps (the host's `plugins` entry among them).
  const seenAtStop = [];
  lifecycle.register({ name: "plugins", order: { stop: 200 }, stop: () => {
    seenAtStop.push({ listed: listed().length, live: live.size, counted: statusOf("ev-a").timers });
    const after = ev.ctx.timers.every("after-registry", 100, () => {});
    seenAtStop.push({ after: typeof after, started: askedOf("ev-a.after-registry")[0]?.started, counted: statusOf("ev-a").timers });
    return everyHost.stopAll();
  } });
  lifecycle.stopAll();
  check("the registry's stopAll clears it before the plugins' stop step (the host still counts it until then)",
    JSON.stringify(seenAtStop[0]) === JSON.stringify({ listed: 0, live: 0, counted: 3 }), JSON.stringify(seenAtStop));
  check("ctx.timers.every once the registry stopped (core.every answers null): a no-op cancel, never counted",
    JSON.stringify(seenAtStop[1]) === JSON.stringify({ after: "function", started: false, counted: 3 }), JSON.stringify(seenAtStop));
  const closedLate = ev.ctx.timers.every("after-close", 100, () => {});
  check("the host's stopAll: every timer uncounted; one made after it never reaches core.every",
    statusOf("ev-a").timers === 0 && statusOf("ev-a").status === "stopped" && typeof closedLate === "function"
      && askedOf("ev-a.after-close").length === 0 && live.size === 0, JSON.stringify(statusOf("ev-a")));

  // No core.every (the probe's hosts): a tracked setInterval, unref'd the same way.
  const bare = { ticks: 0, keptTicks: 0, handles: [] };
  const realSetInterval = globalThis.setInterval;
  const bareHost = createPluginHost({
    manifests: [{ manifest: m("ev-bare", 10), server: { register(ctx) {
      bare.ctx = ctx;
      bare.tick = ctx.timers.every("tick", 10, () => {
        bare.ticks += 1;
      });
      ctx.timers.every("kept", 10, () => {
        bare.keptTicks += 1;
      }, { unref: false });
      ctx.timers.every("boom", 10, () => {
        throw new Error("a bare every step that throws on purpose");
      });
      try {
        ctx.timers.every("tick", 10, () => {});
      } catch (error) {
        bare.duplicate = error;
      }
    } } }],
    caps: CAPS, config: loaderConfig(), settings: settingsOf(), mode: "primary", core: { logger: captureLogger().logger },
  });
  try {
    globalThis.setInterval = (...args) => {
      const handle = realSetInterval(...args);
      bare.handles.push(handle);
      return handle;
    };
    bareHost.registerAll();
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  await sleep(60);
  const b = bareHost.status()[0];
  check("no core.every: a plain interval that ticks, unref'd by default ({unref: false} kept), counted",
    bare.ticks > 0 && bare.handles.length === 3 && bare.handles[0].hasRef() === false && bare.handles[1].hasRef() === true
      && b.timers === 3 && b.state === "on", JSON.stringify({ ticks: bare.ticks, timers: b.timers, refs: bare.handles.map((h) => h.hasRef()) }));
  check("no core.every: a throw is counted in health; a duplicate live name throws",
    b.health.errors > 0 && /a bare every step that throws on purpose/.test(b.health.lastError || "")
      && /timer ev-bare\.tick is already registered/.test(bare.duplicate?.message || ""), JSON.stringify(b.health));
  bare.ctx.timers.clear(bare.tick);
  const ticks = bare.ticks;
  await sleep(40);
  check("no core.every: clear stops and uncounts it", bare.ticks === ticks && bareHost.status()[0].timers === 2);
  bareHost.stopAll();
  const keptTicks = bare.keptTicks;
  await sleep(40);
  check("no core.every: the host's stopAll clears the rest (the ref'd one too)",
    keptTicks > 0 && bare.keptTicks === keptTicks && bareHost.status()[0].timers === 0, JSON.stringify({ keptTicks, now: bare.keptTicks }));
}

// --- the HTTP host's stop: timers end, nothing fires after ---------------------------------
{
  const pending = host.stopAll();
  const ticks = alpha.ticks;
  await sleep(50);
  const st = host.status().find((s) => s.id === "alpha");
  check("stopAll on the HTTP host: its interval ends, status stopped, nothing pending", alpha.ticks === ticks && st.timers === 0
    && st.status === "stopped" && pending.length === 0, JSON.stringify({ ticks, now: alpha.ticks, st: st.status }));
}

await new Promise((resolveClose) => server.close(resolveClose));
alphaWss.close();
finish("probe-plugin-host");
