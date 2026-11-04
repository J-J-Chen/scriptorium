// The server plugin host (phase 3 increment 3.3, docs/agents/plugins.md). Each
// plugin under plugins/<id>/ declares a manifest; the host decides its state ONCE
// per boot, registers the plugins that are on, and answers every path a plugin
// that is not on owns with a stub, so a disabled plugin runs nothing: no routes,
// timers, streams or sockets.
//
//   validateManifest(manifest) -> problems: strings naming the field ([] = valid)
//   resolvePluginState({manifest, config, settings, caps, platform, mode, plugins})
//     -> {state: on|off|unavailable, reason, source, enabled, features, ...}
//   resolvePluginStates({manifests, config, settings, caps, platform, mode})
//     -> Map id -> that result, every manifest (the dry run; requires.plugins
//        resolve in dependency order; an invalid manifest is failed)
//   createPluginHost({manifests, caps, config, settings, platform, mode, core})
//     -> the host server.js wires in (below)
//
// The resolver's order (pure; a throwing guard or adapter reads as refused/unset):
//   1. a platform the manifest does not list: unavailable (platform);
//   2. the settingsKey row or any enableAlias set to 0 in an env layer: off (env);
//   3. a candidate when that row is 1 or an alias matches its `when` ("1", or
//      "set": any non-empty value) in an env layer, else when settings.json holds
//      true, else by default (defaultEnabled; a feature's `default`). A shellOnly
//      alias counts only from the process layer, and so does the rest of its row.
//      With `enableByFeature`, a plugin its own row and aliases leave at its
//      default is a candidate once a feature is enabled by that feature's own
//      row, aliases or setting (a feature's `default` never counts). With
//      `liveSetting` (slack's and linear's 2.9b live gate; google's env-only
//      row), a row no env layer decides is a
//      candidate whatever settings.json or the default say: the plugin reads
//      the row live itself, so only an env =0 turns it off at boot;
//   4. a failed guard: off (guard: …); liveData on an instance that is not the
//      primary without every liveData.fixtureEnv name set: off (isolated);
//   5. a hard requirement (requires {tools, capabilities, plugins}) not met and
//      not excused by its unlessEnv: unavailable (missing …);
//   6. otherwise on. Features resolve the same way (no platform or liveData
//      step) inside an on plugin; a plugin that is not on has every feature off.
//      A feature's routes and timers (3.20b): ctx.router.feature(name | [names])
//      serves its routes while any named feature is on and registers the 503
//      plugin_feature_disabled stub (204 to an EventSource) otherwise;
//      ctx.timers.feature(name)'s timers count as status().features[name].timers.
// Precedence is process env > env file > settings.json > default, and the env
// layers come from Phase 2's loader: process.env holds the launched env only
// (no env-file value enters it since 2.12).
//
// The inputs are plain objects, so the dry run and the probe build their own:
// - config, the boot's config (server.js: config.js's installed RESOLVED, which
//   reads settings.json's boot layer since 2.9b; the dry run and the probe:
//   config/load.js resolveConfig with `settings: {}`):
//     value(key)    a schema row's typed value (RESOLVED.values[key])
//     source(key)   "process" | "file" | "default" | "none" (RESOLVED.sources[key];
//                   "settings", from a resolution that read settings.json, is
//                   taken as that layer)
//     keyOf(env)    the schema key `env` is a spelling of (config/load.js
//                   spellingIndex(SCHEMA).get(env)?.key), or null: how an alias,
//                   a fixtureEnv or an unlessEnv name reaches its row. A name
//                   with a "." is taken as a key as it is.
//     spelling(key) optional: the env name that set the row
//                   (RESOLVED.spellings[key]?.name), for reasons only
//     live(key)     optional: config.js live(key), handed on as ctx.config.live
// - settings, settings.json as it is now: value(key) -> the stored value or
//   undefined (server.js: settingsValue(SETTINGS.current(), key)); a plain
//   settings document works too. Read at construction for the boot state and
//   again by status() for `pending`, which never moves `state`.
// - caps: capabilities.js createCapabilities()'s result. The resolver reads
//   caps.static (the platform name the manifests' `platforms` match is
//   caps.static.platform); status() reads caps.summary().refined.
// - platform: the platform adapter (ctx.platform). mode: INSTANCE_MODE.
// - core: {stateDir, secrets, logger, createLogger, shutdownCapMs, isShuttingDown,
//   services, extensions, now, every}. shutdownCapMs bounds each async onStop
//   (server.js's SHUTDOWN_CAP_MS); services seeds services.get; extensions is
//   plugin-core.js's createPluginCore() (3.5: server.js's, with core's own
//   registrations; one of the host's own, unbound, when absent): each ctx
//   carries its forPlugin() facades, router.postJson mints req.userAction
//   through its userActions, and markFailed withdraws the plugin's
//   registrations. now (default Date.now) clocks that fallback's tokens.
//   events (5.19): the events socket's publisher {offer(topic), withdraw(topic),
//   publish(topic, payload)} (src/server/http/events-socket.js). registerAll
//   offers topic <id> for each plugin whose manifest says `events: true`, just
//   before its register() (a name already taken fails that plugin), and
//   markFailed withdraws it; ctx.events.publish reaches it. Without `events`
//   (the probe's hosts) nothing is offered and every publish returns false.
//   retention (5.15): core's storage retention {register(provider),
//   unregister(id)} (src/server/core/retention.js createRetention's).
//   ctx.retention.register({name, label, scan, apply}) registers a provider
//   with the id "<plugin id>.<name>"; its candidates must name a path inside
//   the plugin's own state (a manifest stateFiles entry or plugins/<id>/,
//   relative, no "..") or they are dropped (skipped outside-plugin-state,
//   noted once in health); while the plugin is not on its scan lists nothing
//   and its apply acts on nothing, and markFailed unregisters it. Without
//   `retention` (an older shape, the probe's hosts) a register is a no-op
//   answering null.
//   routeTable (4.5a): src/server/http/route-table.js's table; each plugin's
//   router is recorded as it is made (classify: featureStubOf), and
//   ownedPaths() lists every owned path with its manifest field, plugin, state
//   and whether it is served now. Without it (the probe's hosts) nothing is recorded.
//   every (5.26): the lifecycle registry's every(name, ms, fn, {unref}) ->
//   cancel | null (src/server/core/lifecycle.js), behind ctx.timers.every
//   (makeTimers below). Without it (the probe's hosts) that is a tracked
//   setInterval.
//
// Imports node:path, express, config/load.js and plugin-core.js only; no write,
// spawn, listen or timer at load, and building the host runs only the
// manifests' guards.
import path from "node:path";
import express from "express";
import { settingsValue } from "./config/load.js";
import { CORE_NOTIFICATION_SOURCES, CORE_TERMINAL_TARGETS, createPluginCore } from "./plugin-core.js";

export const BOOT_PHASES = Object.freeze(["afterTerminalsRestored", "beforeNotificationsStart", "afterTasksStart", "late"]);
export const DEFAULT_BOOT_PHASE = "late";
export const PLUGIN_STATES = Object.freeze(["on", "off", "unavailable", "failed"]);
export const PLUGIN_PLATFORMS = Object.freeze(["darwin", "linux"]);
// The stub's error code per state that is not on (item 5), and `feature`: the
// stub of a route ctx.router.feature() registered for a feature that is not on
// inside a plugin that is (3.20b).
export const PLUGIN_ERROR_CODES = Object.freeze({
  off: "plugin_disabled", unavailable: "plugin_unavailable", failed: "plugin_failed",
  feature: "plugin_feature_disabled",
});
// The stub's top-level message per code (4.5b), worded as core's cswap-accounts
// stub (server.js): "<title> is off on this server (plugin_disabled)."
const STUB_STATE_TEXT = Object.freeze({
  plugin_disabled: "is off", plugin_unavailable: "is unavailable", plugin_failed: "failed",
});
// The methods ctx.router.feature() offers (plus postJson).
const FEATURE_ROUTE_METHODS = Object.freeze(["get", "post", "put", "patch", "delete", "all"]);
// Every feature stub handler -> the feature names it stands for, so a probe can
// tell a stub route from a feature's own in a router's stack.
const FEATURE_STUBS = new WeakMap();
export function featureStubOf(handler) {
  return FEATURE_STUBS.get(handler) ?? null;
}
export const MANIFEST_FIELDS = Object.freeze([
  "id", "title", "platforms", "order", "defaultEnabled",
  "settingsKey", "enableAliases", "enableByFeature", "liveSetting", "guard", "liveData",
  "requires", "optional", "features",
  "routePrefixes", "legacyPaths", "upgradePaths", "streams", "stateFiles",
  "config", "notifications", "terminalTargets", "boot", "stopBefore", "events",
  "client", "styles", "probes", "probe", "entries",
]);
const FEATURE_FIELDS = Object.freeze(["default", "settingsKey", "enableAliases", "requires", "guard"]);
const REQUIREMENT_KINDS = Object.freeze(["tools", "capabilities", "plugins"]);
const PATH_FIELDS = Object.freeze(["routePrefixes", "legacyPaths", "upgradePaths", "streams"]);
// server.js's SHUTDOWN_CAP_MS today; the caller passes its own (core.shutdownCapMs).
const DEFAULT_STOP_CAP_MS = 1500;

const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// config/load.js's row key and env name grammars.
const KEY_RE = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
const FEATURE_NAME_RE = /^[a-z][a-zA-Z0-9]*$/;
const PROBE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const ROOT_ENTRY_RE = /^[A-Za-z0-9._-]+\.(?:js|cjs|mjs)$/;
const FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;
// A ctx.timers.every name: "<plugin id>.<name>" stays parseable (5.26).
const TIMER_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const ENV_LAYERS = Object.freeze(["process", "file"]);

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isThenable = (value) => value !== null && (typeof value === "object" || typeof value === "function")
  && typeof value.then === "function";
const errorText = (error) => String(error?.message || error);

// The config row and env name of a plugin with no Phase 2 key (item 2).
export function pluginSettingsKey(id) {
  return `integrations.${String(id).replace(/-([a-z0-9])/g, (_m, c) => c.toUpperCase())}.enabled`;
}
export function pluginEnvName(id) {
  return `SCRIPTORIUM_PLUGIN_${String(id).toUpperCase().replace(/-/g, "_")}`;
}

// A literal URL path a plugin owns: absolute, no empty or dot segment, no
// pattern syntax.
function isLiteralPath(value) {
  if (typeof value !== "string" || !/^\/[A-Za-z0-9._~\-/]*$/.test(value)) return false;
  const segments = value.slice(1).split("/");
  return segments.every((s, i) => (s !== "" || (i === segments.length - 1 && value.length > 1)) && s !== "." && s !== "..");
}

// A path under the plugin's own directory.
function isRelativePath(value) {
  return typeof value === "string" && value !== "" && !value.startsWith("/") && !value.includes("\\")
    && value.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

// Does `owned` (a literal path) cover `pathname`: itself, or anything below it.
function pathCovers(owned, pathname) {
  if (pathname === owned) return true;
  return pathname.startsWith(owned.endsWith("/") ? owned : `${owned}/`);
}

// --- validateManifest ---------------------------------------------------------

function aliasProblems(aliases, where, bad) {
  if (aliases === undefined) return;
  if (!Array.isArray(aliases)) {
    bad(`${where}enableAliases must be an array`);
    return;
  }
  for (const alias of aliases) {
    if (!isPlainObject(alias)) {
      bad(`${where}enableAliases entries are {env, when, shellOnly?}`);
      continue;
    }
    for (const field of Object.keys(alias)) {
      if (!["env", "when", "shellOnly"].includes(field)) bad(`${where}enableAliases: unknown field ${field}`);
    }
    if (typeof alias.env !== "string" || !ENV_NAME_RE.test(alias.env)) bad(`${where}enableAliases: env must be an UPPER_SNAKE name`);
    if (alias.when !== "1" && alias.when !== "set") bad(`${where}enableAliases ${alias.env}: when must be "1" or "set"`);
    if (alias.shellOnly !== undefined && typeof alias.shellOnly !== "boolean") bad(`${where}enableAliases ${alias.env}: shellOnly must be a boolean`);
  }
}

function requirementProblems(req, where, bad) {
  if (req === undefined) return;
  if (!isPlainObject(req)) {
    bad(`${where} must be {tools?, capabilities?, plugins?}`);
    return;
  }
  for (const [kind, list] of Object.entries(req)) {
    if (!REQUIREMENT_KINDS.includes(kind)) {
      bad(`${where}: unknown kind ${kind}`);
      continue;
    }
    if (!Array.isArray(list)) {
      bad(`${where}.${kind} must be an array`);
      continue;
    }
    for (const entry of list) {
      if (kind === "plugins") {
        if (typeof entry !== "string" || !ID_RE.test(entry)) bad(`${where}.plugins entries are plugin ids`);
        continue;
      }
      const ok = (typeof entry === "string" && entry !== "") || (isPlainObject(entry) && typeof entry.name === "string"
        && entry.name !== "" && Object.keys(entry).every((f) => f === "name" || f === "unlessEnv")
        && (entry.unlessEnv === undefined || (Array.isArray(entry.unlessEnv) && entry.unlessEnv.length > 0
          && entry.unlessEnv.every((env) => typeof env === "string" && ENV_NAME_RE.test(env)))));
      if (!ok) bad(`${where}.${kind} entries are a name or {name, unlessEnv: [UPPER_SNAKE names]}`);
    }
  }
}

function stringListProblems(value, field, test, what, bad) {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every(test)) bad(`${field} must be an array of ${what}`);
  else if (new Set(value).size !== value.length) bad(`${field} has a duplicate`);
}

export function validateManifest(manifest) {
  if (!isPlainObject(manifest)) return ["the manifest is not an object"];
  const out = [];
  const label = typeof manifest.id === "string" && manifest.id ? manifest.id : "(no id)";
  const bad = (what) => out.push(`${label}: ${what}`);
  for (const field of Object.keys(manifest)) if (!MANIFEST_FIELDS.includes(field)) bad(`unknown field ${field}`);

  // Identity.
  if (typeof manifest.id !== "string" || !ID_RE.test(manifest.id)) bad("id must be a lowercase name (its plugins/<id> directory)");
  if (typeof manifest.title !== "string" || !manifest.title.trim()) bad("title must be a non-empty string");
  if (!Array.isArray(manifest.platforms) || !manifest.platforms.length
    || !manifest.platforms.every((p) => PLUGIN_PLATFORMS.includes(p))) {
    bad(`platforms must be a non-empty subset of ${PLUGIN_PLATFORMS.join("|")}`);
  }
  if (!Number.isFinite(manifest.order)) bad("order must be a number");
  if (typeof manifest.defaultEnabled !== "boolean") bad("defaultEnabled must be a boolean");

  // Enablement.
  if (typeof manifest.settingsKey !== "string" || !KEY_RE.test(manifest.settingsKey)) {
    bad(`settingsKey must be a dotted schema key (a Phase 2 key, or ${pluginSettingsKey(label)} as its own config row)`);
  }
  aliasProblems(manifest.enableAliases, "", bad);
  if (manifest.enableByFeature !== undefined && typeof manifest.enableByFeature !== "boolean") {
    bad("enableByFeature must be a boolean");
  }
  if (manifest.liveSetting !== undefined && typeof manifest.liveSetting !== "boolean") bad("liveSetting must be a boolean");
  if (manifest.guard !== undefined && typeof manifest.guard !== "function") bad("guard must be a function");
  if (manifest.liveData !== undefined && manifest.liveData !== true && !(isPlainObject(manifest.liveData)
    && Object.keys(manifest.liveData).every((f) => f === "fixtureEnv") && Array.isArray(manifest.liveData.fixtureEnv)
    && manifest.liveData.fixtureEnv.length > 0 && manifest.liveData.fixtureEnv.every((env) => typeof env === "string" && ENV_NAME_RE.test(env)))) {
    bad("liveData must be true or {fixtureEnv: [UPPER_SNAKE names]}");
  }

  // Requirements and features.
  requirementProblems(manifest.requires, "requires", bad);
  requirementProblems(manifest.optional, "optional", bad);
  const featureKeys = [];
  if (manifest.features !== undefined) {
    if (!isPlainObject(manifest.features)) bad("features must be an object of {default, settingsKey?, enableAliases?, requires?, guard?}");
    else {
      for (const [name, feature] of Object.entries(manifest.features)) {
        const where = `feature ${name}: `;
        if (!FEATURE_NAME_RE.test(name)) bad(`${where}a feature name is camelCase`);
        if (!isPlainObject(feature)) {
          bad(`${where}must be an object`);
          continue;
        }
        for (const field of Object.keys(feature)) if (!FEATURE_FIELDS.includes(field)) bad(`${where}unknown field ${field}`);
        if (typeof feature.default !== "boolean") bad(`${where}default must be a boolean`);
        if (feature.settingsKey !== undefined) {
          if (typeof feature.settingsKey !== "string" || !KEY_RE.test(feature.settingsKey)) bad(`${where}settingsKey must be a dotted schema key`);
          else featureKeys.push(feature.settingsKey);
        }
        aliasProblems(feature.enableAliases, where, bad);
        requirementProblems(feature.requires, `${where}requires`, bad);
        if (feature.guard !== undefined && typeof feature.guard !== "function") bad(`${where}guard must be a function`);
      }
    }
  }

  // Routes and state.
  for (const field of PATH_FIELDS) stringListProblems(manifest[field], field, isLiteralPath, "literal absolute paths", bad);
  for (const prefix of Array.isArray(manifest.routePrefixes) ? manifest.routePrefixes : []) {
    if (["/", "/api", "/api/"].includes(prefix)) bad(`routePrefixes: ${prefix} is not a plugin's own prefix`);
  }
  stringListProblems(manifest.stateFiles, "stateFiles", (f) => typeof f === "string" && FILE_NAME_RE.test(f) && f !== "." && f !== "..",
    "STATE_DIR file names", bad);

  // Config rows, notifications, boot.
  if (manifest.config !== undefined) {
    if (!Array.isArray(manifest.config)) bad("config must be an array of config/schema.js rows");
    else {
      const enableKeys = new Set([manifest.settingsKey, ...featureKeys]);
      for (const row of manifest.config) {
        if (!isPlainObject(row) || typeof row.key !== "string" || !KEY_RE.test(row.key) || typeof row.env !== "string"
          || !ENV_NAME_RE.test(row.env)) {
          bad("config rows need a dotted key and an UPPER_SNAKE env (config/schema.js rows)");
          continue;
        }
        if (enableKeys.has(row.key) && row.restartRequired !== true) bad(`config ${row.key}: an enable key is restartRequired: true`);
        if (row.key === manifest.settingsKey && typeof manifest.id === "string"
          && (row.key !== pluginSettingsKey(manifest.id) || row.env !== pluginEnvName(manifest.id))) {
          bad(`config ${row.key}: a plugin's own enable row is ${pluginSettingsKey(manifest.id)} with env ${pluginEnvName(manifest.id)}`);
        }
      }
    }
  }
  if (manifest.notifications !== undefined) {
    const sources = manifest.notifications?.sources;
    if (!isPlainObject(manifest.notifications) || Object.keys(manifest.notifications).some((f) => f !== "sources")
      || !Array.isArray(sources) || !sources.every((s) => isPlainObject(s) && typeof s.id === "string" && s.id !== ""
        && Object.keys(s).every((f) => f === "id" || f === "dndBell") && (s.dndBell === undefined || typeof s.dndBell === "boolean"))) {
      bad("notifications must be {sources: [{id, dndBell?}]}");
    } else {
      for (const s of sources) if (CORE_NOTIFICATION_SOURCES.includes(s.id)) bad(`notifications: ${s.id} is a core-only source`);
    }
  }
  // A target type other than the plugin's own id or <id>-… (3.12: the FE's "ticket").
  stringListProblems(manifest.terminalTargets, "terminalTargets",
    (t) => typeof t === "string" && ID_RE.test(t) && !CORE_TERMINAL_TARGETS.includes(t), "target types (never base or home)", bad);
  if (manifest.boot !== undefined && !BOOT_PHASES.includes(manifest.boot)) bad(`boot must be one of ${BOOT_PHASES.join("|")}`);
  stringListProblems(manifest.stopBefore, "stopBefore", (id) => typeof id === "string" && ID_RE.test(id), "plugin ids", bad);
  if (Array.isArray(manifest.stopBefore) && manifest.stopBefore.includes(manifest.id)) bad("stopBefore names the plugin itself");
  // 5.19: true offers the events-socket push topic named the plugin's id.
  if (manifest.events !== undefined && typeof manifest.events !== "boolean") bad("events must be a boolean");

  // Client, probes, root entries.
  if (manifest.client !== undefined) {
    const client = manifest.client;
    // 4.28b deleted client.legacyModules: the shell modules a client may
    // still import are scripts/fixtures/fe-legacy-imports.json's (a probe-time
    // budget; the browser never reads a manifest's list).
    if (!isPlainObject(client) || Object.keys(client).some((f) => f !== "entry")
      || !isRelativePath(client.entry) || !client.entry.startsWith("client/") || !client.entry.endsWith(".js")) {
      bad("client must be {entry: \"client/….js\"}");
    }
  }
  // Exactly styles.css: the one stylesheet asset-fingerprint.js hashes (any
  // other name would change without reloading the page on a restart).
  if (manifest.styles !== undefined && manifest.styles !== "styles.css") {
    bad("styles must be \"styles.css\" (the plugin dir's stylesheet)");
  }
  if (manifest.probes !== undefined) {
    if (!isPlainObject(manifest.probes) || Object.keys(manifest.probes).some((f) => f !== "unit" && f !== "integration")) {
      bad("probes must be {unit?, integration?}");
    } else {
      for (const tier of ["unit", "integration"]) {
        stringListProblems(manifest.probes[tier], `probes.${tier}`, (n) => typeof n === "string" && PROBE_NAME_RE.test(n), "probe names", bad);
      }
    }
  }
  if (manifest.probe !== undefined) {
    const probe = manifest.probe;
    if (!isPlainObject(probe) || Object.keys(probe).some((f) => f !== "env" && f !== "fixtures")
      || (probe.env !== undefined && !(isPlainObject(probe.env)
        && Object.entries(probe.env).every(([name, value]) => ENV_NAME_RE.test(name) && typeof value === "string")))
      || (probe.fixtures !== undefined && !(Array.isArray(probe.fixtures) && probe.fixtures.every((f) => typeof f === "string")))) {
      bad("probe must be {env?: {UPPER_SNAKE: string}, fixtures?: [string]}");
    }
  }
  stringListProblems(manifest.entries, "entries", (f) => typeof f === "string" && ROOT_ENTRY_RE.test(f), "root file names", bad);
  return out;
}

// --- resolvePluginState -------------------------------------------------------

// A name's schema key: a key as it is, an env name through config.keyOf.
function rowKey(config, name) {
  if (typeof name !== "string" || !name) return null;
  if (name.includes(".")) return name;
  try {
    return config?.keyOf?.(name) ?? null;
  } catch {
    return null;
  }
}

function readSlot(config, key) {
  if (!key || !config) return { value: undefined, source: "none" };
  try {
    return { value: config.value(key), source: config.source(key) ?? "none" };
  } catch {
    return { value: undefined, source: "none" };
  }
}

// The row's value when one of `layers` set it, else null.
function envSlot(config, key, layers) {
  const slot = readSlot(config, key);
  return layers.includes(slot.source) ? slot : null;
}

function spellingOf(config, key) {
  try {
    return config?.spelling?.(key) || key;
  } catch {
    return key;
  }
}

const isZero = (v) => v === false || v === 0 || (typeof v === "string" && v.trim() === "0");
const isOne = (v) => v === true || v === 1 || (typeof v === "string" && v.trim() === "1");
const isSetValue = (v) => v !== undefined && v !== null && v !== false && v !== ""
  && !(Array.isArray(v) && v.length === 0);

// A fixture or unlessEnv name: set to a non-empty value in an env layer.
function isEnvSet(config, name) {
  const slot = envSlot(config, rowKey(config, name), ENV_LAYERS);
  return Boolean(slot && isSetValue(slot.value));
}

// settings.json's value for an enable key, as a boolean, or undefined (unset
// or not a boolean the bool grammar reads).
function storedSetting(settings, config, key) {
  let value;
  if (settings && typeof settings.value === "function") {
    try {
      value = settings.value(key);
    } catch {
      value = undefined;
    }
  } else if (isPlainObject(settings)) {
    value = settingsValue(settings, key);
  }
  if (value === undefined || value === null) {
    const slot = readSlot(config, key);
    if (slot.source === "settings") value = slot.value;
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (/^(?:1|true|on|yes)$/i.test(value.trim())) return true;
    if (/^(?:0|false|off|no)$/i.test(value.trim())) return false;
  }
  return undefined;
}

// Steps 2 and 3: did the config ask for it, and from which layer.
function enableDecision({ settingsKey, enableAliases, fallback }, config, settings) {
  const aliases = (Array.isArray(enableAliases) ? enableAliases : [])
    .filter(isPlainObject).map((alias) => ({ ...alias, key: rowKey(config, alias.env) }));
  // Provenance is per row, so a shellOnly alias makes its whole row shell-only:
  // the canonical spelling of the same row is read from the process layer too.
  const shellOnly = new Set(aliases.filter((alias) => alias.shellOnly && alias.key).map((alias) => alias.key));
  const layersOf = (key) => (shellOnly.has(key) ? ["process"] : ENV_LAYERS);
  const canonical = settingsKey ? envSlot(config, settingsKey, layersOf(settingsKey)) : null;
  const slots = aliases.map((alias) => ({ alias, slot: alias.key ? envSlot(config, alias.key, layersOf(alias.key)) : null }));
  if (canonical && isZero(canonical.value)) {
    return { enabled: false, source: canonical.source, reason: `env ${spellingOf(config, settingsKey)}=0` };
  }
  for (const { alias, slot } of slots) {
    if (slot && isZero(slot.value)) return { enabled: false, source: slot.source, reason: `env ${alias.env}=0` };
  }
  if (canonical && isOne(canonical.value)) {
    return { enabled: true, source: canonical.source, reason: `env ${spellingOf(config, settingsKey)}` };
  }
  for (const { alias, slot } of slots) {
    if (slot && (alias.when === "set" ? isSetValue(slot.value) : isOne(slot.value))) {
      return { enabled: true, source: slot.source, reason: `env ${alias.env}` };
    }
  }
  const stored = settingsKey ? storedSetting(settings, config, settingsKey) : undefined;
  if (stored !== undefined) return { enabled: stored, source: "settings", reason: stored ? "settings" : "settings: off" };
  return { enabled: fallback === true, source: "default", reason: fallback === true ? "default" : "not enabled" };
}

const capsView = (caps) => caps?.static ?? caps ?? null;
const hasTool = (view, name) => Boolean(view?.tools?.[name]?.path);

// A capability: an app (app:<Name>), a facility (notifier, opener, …) or a tool.
function hasCapability(view, name) {
  if (name.startsWith("app:")) return Boolean(view?.apps?.[name.slice(4)]);
  if (isPlainObject(view?.facilities) && Object.hasOwn(view.facilities, name)) return Boolean(view.facilities[name]?.available);
  return hasTool(view, name);
}

function pluginStateOf(plugins, id) {
  const entry = plugins instanceof Map ? plugins.get(id) : plugins?.[id];
  return typeof entry === "string" ? entry : entry?.state ?? null;
}

function missingRequirements(req, { caps, config, plugins }) {
  const missing = { tools: [], capabilities: [], plugins: [] };
  if (!isPlainObject(req)) return missing;
  const view = capsView(caps);
  for (const [kind, has] of [["tools", hasTool], ["capabilities", hasCapability]]) {
    for (const raw of Array.isArray(req[kind]) ? req[kind] : []) {
      const name = typeof raw === "string" ? raw : raw?.name;
      if (typeof name !== "string" || !name) continue;
      const unlessEnv = Array.isArray(raw?.unlessEnv) ? raw.unlessEnv : [];
      if (has(view, name) || unlessEnv.some((env) => isEnvSet(config, env))) continue;
      missing[kind].push(name);
    }
  }
  for (const id of Array.isArray(req.plugins) ? req.plugins : []) {
    if (pluginStateOf(plugins, id) !== "on") missing.plugins.push(id);
  }
  return missing;
}

// A plugin's steps 2 and 3. With enableByFeature, a plugin its own row and
// aliases left at its default (no =0, no setting) takes the first feature
// enabled by that feature's own row, aliases or setting; a feature's default
// never counts, so a plugin of default-on features stays off unasked. With
// liveSetting, settings.json and the default never keep the plugin off: its
// code reads the row live (2.9b), so a Settings toggle needs no restart and is
// never pending; an env layer still decides.
function pluginDecision(manifest, config, settings) {
  const decision = enableDecision({
    settingsKey: manifest?.settingsKey, enableAliases: manifest?.enableAliases, fallback: manifest?.defaultEnabled,
  }, config, settings);
  if (manifest?.liveSetting === true && (decision.source === "settings" || decision.source === "default")) {
    // Unset reads "unset", not the default's "not enabled": the plugin is on.
    const why = decision.source === "default" ? "unset" : decision.reason;
    return { enabled: true, source: decision.source, reason: `${why} (live setting: the plugin gates itself)` };
  }
  if (decision.enabled || decision.source !== "default" || manifest?.enableByFeature !== true
    || !isPlainObject(manifest?.features)) return decision;
  for (const [name, feature] of Object.entries(manifest.features)) {
    const asked = enableDecision({
      settingsKey: feature?.settingsKey, enableAliases: feature?.enableAliases, fallback: false,
    }, config, settings);
    if (asked.enabled) return { enabled: true, source: asked.source, reason: `feature ${name}: ${asked.reason}` };
  }
  return decision;
}

const missingItems = (missing) => [
  ...missing.tools.map((name) => `tool ${name}`),
  ...missing.capabilities.map((name) => `capability ${name}`),
  ...missing.plugins.map((id) => `plugin ${id}`),
];

// guard(ctx) -> {ok, reason} (a boolean works too). Synchronous; a throw or a
// promise is a refusal.
function runGuard(guard, guardCtx) {
  if (typeof guard !== "function") return { ok: true };
  try {
    const verdict = guard(guardCtx);
    if (isThenable(verdict)) {
      verdict.then(undefined, () => {});
      return { ok: false, reason: "a guard is synchronous" };
    }
    if (verdict === true || verdict?.ok === true) return { ok: true };
    return { ok: false, reason: typeof verdict?.reason === "string" && verdict.reason ? verdict.reason : "refused" };
  } catch (error) {
    return { ok: false, reason: `threw: ${errorText(error)}` };
  }
}

function liveDataRefusal(liveData, { mode, config }) {
  if (!liveData || mode === "primary") return null;
  const fixtures = isPlainObject(liveData) && Array.isArray(liveData.fixtureEnv) ? liveData.fixtureEnv : [];
  if (fixtures.length && fixtures.every((env) => isEnvSet(config, env))) return null;
  return fixtures.length
    ? `isolated: a ${mode ?? "non-primary"} instance needs ${fixtures.join(" and ")}`
    : "isolated: live data, the primary instance only";
}

function resolveFeature(feature, pluginState, inputs) {
  const decision = enableDecision({
    settingsKey: feature?.settingsKey, enableAliases: feature?.enableAliases, fallback: feature?.default,
  }, inputs.config, inputs.settings);
  const done = (state, reason) => Object.freeze({ state, reason, source: decision.source, enabled: decision.enabled });
  if (pluginState !== "on") return done("off", `plugin ${pluginState}`);
  if (!decision.enabled) return done("off", decision.reason);
  const guard = runGuard(feature?.guard, inputs.guardCtx);
  if (!guard.ok) return done("off", `guard: ${guard.reason}`);
  const missing = missingItems(missingRequirements(feature?.requires, inputs));
  if (missing.length) return done("unavailable", `missing ${missing.join(", ")}`);
  return done("on", decision.reason);
}

// `enabled` is steps 2 and 3 alone (did the config ask for it); `pending`
// compares it with a later read of settings.json. `missing` (when unavailable
// for a requirement) and `optionalMissing` (when on) list what is absent.
export function resolvePluginState({
  manifest, config = null, settings = null, caps = null, platform = capsView(caps)?.platform ?? null, mode = null, plugins = {},
} = {}) {
  const decision = pluginDecision(manifest, config, settings);
  const guardCtx = Object.freeze({ config, settings, caps: capsView(caps), platform, mode, isPrimary: mode === "primary" });
  const inputs = { config, settings, caps, plugins, guardCtx };
  const result = (state, reason, extra = {}) => {
    const features = {};
    if (isPlainObject(manifest?.features)) {
      for (const [name, feature] of Object.entries(manifest.features)) features[name] = resolveFeature(feature, state, inputs);
    }
    return Object.freeze({
      state, reason, source: decision.source, enabled: decision.enabled, features: Object.freeze(features), ...extra,
    });
  };
  const platforms = manifest?.platforms;
  if (Array.isArray(platforms) && !platforms.includes(platform)) {
    return result("unavailable", `platform: ${platform ?? "unknown"} (needs ${platforms.join(" or ")})`);
  }
  if (!decision.enabled) return result("off", decision.reason);
  const guard = runGuard(manifest?.guard, guardCtx);
  if (!guard.ok) return result("off", `guard: ${guard.reason}`);
  const isolated = liveDataRefusal(manifest?.liveData, { mode, config });
  if (isolated) return result("off", isolated);
  const missing = missingRequirements(manifest?.requires, inputs);
  const items = missingItems(missing);
  if (items.length) return result("unavailable", `missing ${items.join(", ")}`, { missing: Object.freeze(missing) });
  return result("on", decision.reason, {
    optionalMissing: Object.freeze(missingItems(missingRequirements(manifest?.optional, inputs))),
  });
}

// --- resolvePluginStates ------------------------------------------------------

// An entry is a manifest or plugins/index.js's {manifest, server}.
const manifestOf = (entry) => (isPlainObject(entry?.manifest) ? entry.manifest : entry);
const orderValue = (manifest) => (Number.isFinite(manifest?.order) ? manifest.order : Infinity);
const byOrderThenId = (a, b) => (orderValue(a) - orderValue(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const pluginList = (req) => (Array.isArray(req?.plugins) ? req.plugins : []);
const softPluginIds = (manifest) => [
  ...pluginList(manifest?.optional),
  ...Object.values(isPlainObject(manifest?.features) ? manifest.features : {}).flatMap((feature) => pluginList(feature?.requires)),
];

function invalidResult(reason) {
  return Object.freeze({ state: "failed", reason, source: null, enabled: false, features: Object.freeze({}) });
}

function invalidReason(problems) {
  return `invalid manifest: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}`;
}

// Every manifest's state, sorted by order then id. A plugin's requires.plugins
// are resolved first (a cycle leaves each one on it unavailable), then its
// optional and feature plugins are read; a duplicate id after the first is
// dropped.
export function resolvePluginStates({ manifests = [], ...inputs } = {}) {
  const valid = new Map();
  const results = new Map();
  for (const entry of manifests) {
    const manifest = manifestOf(entry);
    const id = typeof manifest?.id === "string" && manifest.id ? manifest.id : null;
    if (!id || valid.has(id) || results.has(id)) continue;
    const problems = validateManifest(manifest);
    if (problems.length) results.set(id, invalidResult(invalidReason(problems)));
    else valid.set(id, manifest);
  }
  const visiting = new Set();
  const resolve = (id) => {
    if (results.has(id)) return results.get(id);
    const manifest = valid.get(id);
    if (!manifest) return null;
    if (visiting.has(id)) return { state: "unavailable" };
    visiting.add(id);
    const plugins = {};
    for (const dep of manifest.requires?.plugins ?? []) plugins[dep] = resolve(dep)?.state ?? null;
    visiting.delete(id);
    const result = resolvePluginState({ manifest, ...inputs, plugins });
    results.set(id, result);
    return result;
  };
  const ids = [...valid.values()].sort(byOrderThenId).map((manifest) => manifest.id);
  for (const id of ids) resolve(id);
  // optional.plugins and a feature's requires.plugins shape only what an on
  // plugin reports (optionalMissing, a feature's state), never its own state,
  // so they read the states above (a soft edge never makes a cycle).
  for (const id of ids) {
    const manifest = valid.get(id);
    const soft = softPluginIds(manifest);
    if (!soft.length || results.get(id)?.state !== "on") continue;
    const plugins = {};
    for (const dep of [...(manifest.requires?.plugins ?? []), ...soft]) plugins[dep] = results.get(dep)?.state ?? null;
    results.set(id, resolvePluginState({ manifest, ...inputs, plugins }));
  }
  const sorted = [...results.keys()].map((id) => valid.get(id) ?? { id }).sort(byOrderThenId);
  return new Map(sorted.map(({ id }) => [id, results.get(id)]));
}

// --- the host -----------------------------------------------------------------

// ctx.logger: core.createLogger(`plugin:<id>`) when the core hands one in
// (server.js: src/server/core/logger.js, phase 4 increment 4.9), else the
// host's logger with the `[plugin:<id>]` prefix as the first argument.
function pluginLogger(core, base, id) {
  if (typeof core.createLogger === "function") return core.createLogger(`plugin:${id}`);
  return prefixedLogger(base, `[plugin:${id}]`);
}

function prefixedLogger(base, prefix) {
  const at = (level) => (...args) => (base[level] ?? base.log)?.call(base, prefix, ...args);
  return Object.freeze({ debug: at("debug"), log: at("log"), info: at("info"), warn: at("warn"), error: at("error") });
}

function wantsEventStream(req) {
  return String(req.headers?.accept || "").includes("text/event-stream");
}

function requestPath(req) {
  if (typeof req.path === "string") return req.path;
  try {
    return new URL(req.url, "http://localhost").pathname;
  } catch {
    return "";
  }
}

// Plain node response calls, so a stub answers the same under express or not.
function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function isJsonRequest(req) {
  if (typeof req.is === "function") return Boolean(req.is("application/json"));
  return /^application\/json\b/i.test(String(req.headers?.["content-type"] || ""));
}

// 415 unless the body is JSON (a JSON POST always preflights, so a cross-site
// form or no-cors fetch never reaches the handler). The same answer as the HTTP
// kit's jsonOnly(), and the same tag, so the route table reads a postJson route
// as JSON-gated (Symbol.for: this module stays off src/server/http/).
function requireJson(req, res, next) {
  if (!isJsonRequest(req)) {
    sendJson(res, 415, { ok: false, error: "Send the request as JSON.", code: "json-required" });
    return;
  }
  next();
}
requireJson[Symbol.for("scriptorium.http.jsonGate")] = true;

// An upgrade the host refuses: the status line and the stub's JSON body, then
// the socket goes (server.js rejectUpgrade's shape). Node drops the http
// server's socket 'error' listener before it emits 'upgrade', so a peer that
// resets mid-write (a tab closing during the handshake: EPIPE, ECONNRESET)
// would otherwise be an unhandled 'error' event that ends the process.
function refuseUpgrade(socket, body) {
  try {
    if (socket.destroyed) return;
    socket.on("error", () => {});
    socket.once("finish", () => socket.destroy());
    const text = JSON.stringify(body);
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n" +
      `Cache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  } catch {
    socket.destroy?.();
  }
}

// What a stub's message calls a plugin: its manifest title, else its id.
function pluginLabel(record) {
  const title = record.manifest?.title;
  return typeof title === "string" && title.trim() ? title.trim() : record.id;
}

// The stub body of a plugin that is not on, or not ready (item 5): the legacy
// object error its readers parse (error.code, error.plugin, error.reason: the
// requests console, Settings, Reviews, the claude shim's runner), plus the
// envelope's top-level code (the object's) and a message (4.5b).
function pluginStubBody(record) {
  const code = PLUGIN_ERROR_CODES[record.state] ?? PLUGIN_ERROR_CODES.unavailable;
  const reason = record.state === "on" ? "not registered yet" : record.reason;
  return {
    ok: false, error: { code, plugin: record.id, reason },
    code, message: `${pluginLabel(record)} ${STUB_STATE_TEXT[code]} on this server (${code}).`,
  };
}

// The stub body of a route whose features are all off (3.20b), likewise:
// `feature` is the route's names joined by "|".
function featureStubBody(record, { feature, reason }) {
  const code = PLUGIN_ERROR_CODES.feature;
  const names = String(feature).split("|");
  const what = names.length > 1 ? `The ${names.join(" and ")} features of` : `The ${names[0]} feature of`;
  return {
    ok: false, error: { code, plugin: record.id, feature, reason },
    code, message: `${what} ${pluginLabel(record)} ${names.length > 1 ? "are" : "is"} off on this server (${code}).`,
  };
}

// A registration's match against a path: a literal path (itself or below it),
// a RegExp (its exec result) or a function (its truthy result).
function matchRegistration(match, pathname, req) {
  if (typeof match === "string") return pathCovers(match, pathname) ? pathname : null;
  if (match instanceof RegExp) return match.exec(pathname);
  if (typeof match === "function") return match(pathname, req) || null;
  return null;
}

export function createPluginHost({
  manifests = [], caps = null, config = null, settings = null, platform = null, mode = null, core = {},
} = {}) {
  const logger = core.logger ?? console;
  const stopCapMs = Number.isFinite(core.shutdownCapMs) && core.shutdownCapMs > 0 ? core.shutdownCapMs : DEFAULT_STOP_CAP_MS;
  const platformName = capsView(caps)?.platform ?? (typeof platform === "string" ? platform : platform?.name ?? null);
  const platformAdapter = typeof platform === "string" ? null : platform;
  // The core facades (3.5): server.js's, or the host's own (unbound: a facade
  // that needs a core handle throws not-ready).
  const extensions = core.extensions ?? createPluginCore({ manifests, now: core.now, logger });
  const resolveInputs = { config, settings, caps, platform: platformName, mode };
  const services = new Map(Object.entries(isPlainObject(core.services) ? core.services : {})
    .map(([name, value]) => [name, { value, owner: null }]));
  const phasesRun = new Set();
  let lastPhaseIndex = -1;
  let registeredAll = false;
  let stopping = false;

  // One record per plugin (a duplicate id after the first is dropped).
  const records = [];
  const byId = new Map();
  for (const entry of manifests) {
    const manifest = manifestOf(entry);
    const id = typeof manifest?.id === "string" && manifest.id ? manifest.id : null;
    if (!id) {
      logger.warn?.("[plugins] a manifest has no id: ignored");
      continue;
    }
    if (byId.has(id)) {
      logger.warn?.(`[plugins] ${id}: a second manifest with this id is ignored`);
      continue;
    }
    const problems = validateManifest(manifest);
    const record = {
      id,
      manifest,
      server: isPlainObject(entry?.manifest) ? entry.server ?? null : null,
      problems,
      result: null,
      state: "off",
      reason: "",
      registerCalled: false,
      registered: false,
      status: "inactive",
      bootIndex: BOOT_PHASES.indexOf(BOOT_PHASES.includes(manifest.boot) ? manifest.boot : DEFAULT_BOOT_PHASE),
      phaseReached: false,
      pendingBoot: 0,
      booted: false,
      router: null,
      upgrades: [],
      bodyErrors: [],
      hooks: Object.fromEntries(BOOT_PHASES.map((phase) => [phase, []])),
      stops: [],
      flushes: [],
      // handle -> {repeat, feature}: feature is null for ctx.timers itself, the
      // name for a ctx.timers.feature(name) facade's (3.20b). An every() timer
      // (5.26) is keyed by its cancel function and adds {name, cancel}.
      timers: new Map(),
      // The routes ctx.router.feature() stubbed: {method, layer, handler}, for
      // handleBodyError (a malformed body on an off feature's path).
      featureStubs: [],
      timersClosed: false,
      streams: new Set(),
      // 5.19: its push topic (<id>) is offered on the events socket; the
      // topic names a ctx.events.publish was refused for (counted once each).
      eventsOffered: false,
      refusedTopics: new Set(),
      // 5.15: the retention provider ids it registered, and the names of its
      // providers a refused candidate was noted for (once each).
      retentionIds: [],
      retentionRefused: new Set(),
      errors: 0,
      lastError: null,
    };
    records.push(record);
    byId.set(id, record);
  }
  records.sort((a, b) => byOrderThenId(a.manifest, b.manifest));
  // The run order (register, boot phases; stop and flush run its reverse): plugin
  // order, except that a plugin comes after every plugin its requires.plugins
  // names, so a dependency's register() has provided its services first and
  // it stops after its dependents. A cycle (each one on it is unavailable)
  // keeps plugin order for what is left. `records` itself stays in plugin
  // order: /api/config and /api/plugins list it.
  const runOrder = [];
  {
    const left = [...records];
    const placed = new Set();
    const needs = (record) => (Array.isArray(record.manifest.requires?.plugins) ? record.manifest.requires.plugins : [])
      .filter((id) => byId.has(id) && id !== record.id);
    while (left.length) {
      let next = left.findIndex((record) => needs(record).every((id) => placed.has(id)));
      if (next < 0) next = 0;
      const [record] = left.splice(next, 1);
      placed.add(record.id);
      runOrder.push(record);
    }
  }

  // The boot state, once (resolvePluginStates' rules over the same records).
  const results = resolvePluginStates({ manifests: records.map((record) => record.manifest), ...resolveInputs });
  for (const record of records) {
    record.result = results.get(record.id) ?? invalidResult("invalid manifest");
    record.state = record.result.state;
    record.reason = record.result.reason;
    if (record.problems.length) logger.warn?.(`[plugins] ${record.id}: ${record.reason}`);
  }

  // Every literal path a plugin owns, longest first: its stub's reach and its
  // router's. A path from an invalid manifest still counts when it is literal.
  const owned = [];
  for (const record of records) {
    for (const field of PATH_FIELDS) {
      const list = record.manifest[field];
      for (const p of Array.isArray(list) ? list : []) if (isLiteralPath(p)) owned.push({ path: p, field, record });
    }
  }
  owned.sort((a, b) => b.path.length - a.path.length);
  const ownerOf = (pathname) => owned.find((entry) => pathCovers(entry.path, pathname))?.record ?? null;

  const serving = (record) => record.state === "on" && record.registered;

  function noteError(record, where, error) {
    record.errors += 1;
    record.lastError = `${where}: ${errorText(error)}`;
    logger.warn?.(`[plugin:${record.id}] ${where} threw:`, errorText(error));
  }

  // Runs a plugin callback outside register() and the boot hooks (a timer, a
  // flush): a throw or a rejection is logged and counted, never fatal (an
  // uncaught throw would end the process: src/server/core/errors.js).
  function guarded(record, where, fn) {
    try {
      const out = fn();
      if (isThenable(out)) out.then(undefined, (error) => noteError(record, where, error));
      return out;
    } catch (error) {
      noteError(record, where, error);
      return undefined;
    }
  }

  function closeTimers(record) {
    record.timersClosed = true;
    for (const [handle, { repeat, cancel }] of record.timers) {
      if (cancel) cancel();
      else (repeat ? clearInterval : clearTimeout)(handle);
    }
    record.timers.clear();
  }

  // A feature's live ctx.timers.feature(name) timers.
  function featureTimerCount(record, name) {
    let count = 0;
    for (const entry of record.timers.values()) if (entry.feature === name) count += 1;
    return count;
  }

  // Throws (failing register()) unless every name is a feature the manifest declares.
  function declaredFeatures(record, names, what) {
    const list = typeof names === "string" ? [names] : names;
    if (!Array.isArray(list) || !list.length
      || !list.every((name) => typeof name === "string" && Object.hasOwn(record.result.features, name))) {
      throw new Error(`${what}: ${JSON.stringify(names)} is not a feature this plugin's manifest declares`);
    }
    return list;
  }

  function endStreams(record) {
    for (const res of [...record.streams]) {
      record.streams.delete(res);
      try {
        res.end();
      } catch {
        /* already gone */
      }
    }
  }

  // --- the events socket's push topics (5.19) -------------------------------------
  // registerAll, just before register(): a plugin whose manifest says
  // `events: true` gets the topic named its id. A name the socket refuses (a
  // core topic, a frame type) throws, so that plugin fails (D14).
  function offerEvents(record) {
    if (record.manifest.events !== true || typeof core.events?.offer !== "function") return;
    if (!core.events.offer(record.id)) throw new Error(`events topic ${record.id} is taken`);
    record.eventsOffered = true;
  }

  function withdrawEvents(record) {
    if (!record.eventsOffered) return;
    record.eventsOffered = false;
    try {
      core.events.withdraw(record.id);
    } catch (error) {
      noteError(record, "events withdraw", error);
    }
  }

  // ctx.events.publish: only the plugin's own topic (its id, with `events:
  // true`); another name is refused, counted in health and logged once per
  // name. Dropped, silently, while the plugin is not on (it failed) or its
  // topic is not offered (no events socket). True when the frame went out.
  function publishEvent(record, topic, payload) {
    if (topic !== record.id || record.manifest.events !== true) {
      const name = typeof topic === "string" ? topic : `(${typeof topic})`;
      if (!record.refusedTopics.has(name)) {
        record.refusedTopics.add(name);
        noteError(record, "events.publish", new Error(`topic ${name} is not this plugin's (its id, with manifest events: true)`));
      }
      return false;
    }
    if (record.state !== "on" || !record.eventsOffered) return false;
    try {
      return core.events.publish(topic, payload) === true;
    } catch (error) {
      noteError(record, "events.publish", error);
      return false;
    }
  }

  // --- storage retention providers (5.15) ------------------------------------------
  // A candidate path a plugin's provider may name: relative to the state dir,
  // no empty, "." or ".." segment, under one of its manifest's stateFiles or
  // plugins/<id>/.
  function retentionPathOk(record, rel) {
    if (typeof rel !== "string" || !rel || rel.includes("\\") || rel.includes("\0") || path.isAbsolute(rel)) return false;
    if (rel.split("/").some((part) => part === "" || part === "." || part === "..")) return false;
    if (core.stateDir) {
      const root = path.resolve(core.stateDir);
      const full = path.resolve(root, rel);
      if (!full.startsWith(`${root}${path.sep}`)) return false;
    }
    const stateFiles = Array.isArray(record.manifest.stateFiles) ? record.manifest.stateFiles : [];
    if (stateFiles.some((name) => typeof name === "string" && name && (rel === name || rel.startsWith(`${name}/`)))) return true;
    return rel.startsWith(`plugins/${record.id}/`);
  }

  function retentionCandidateOk(record, c) {
    return isPlainObject(c) && retentionPathOk(record, c.path)
      && (c.action === "delete" || (c.action === "trim" && Number.isFinite(c.afterBytes)))
      && typeof c.reason === "string" && c.reason !== "" && Number.isFinite(c.bytes) && c.bytes >= 0;
  }

  // ctx.retention.register: the provider on core's retention as
  // "<plugin id>.<name>", wrapped (above). Null without a retention core.
  function registerRetention(record, provider) {
    const retention = core.retention;
    if (typeof retention?.register !== "function") return null;
    const { name, label, scan, apply } = isPlainObject(provider) ? provider : {};
    if (typeof name !== "string" || !FEATURE_NAME_RE.test(name)) {
      throw new Error(`retention.register: ${JSON.stringify(name)} is not a provider name (a lowercase letter, then letters and digits)`);
    }
    if (typeof scan !== "function" || typeof apply !== "function") throw new TypeError("retention.register: a provider needs scan and apply");
    const id = `${record.id}.${name}`;
    const live = () => record.state === "on" && !stopping;
    retention.register({
      id,
      label: typeof label === "string" && label ? label : id,
      async scan(ctx) {
        if (!live()) return { candidates: [], skipped: [] };
        let result;
        try {
          result = await scan(ctx);
        } catch (error) {
          noteError(record, `retention ${name} scan`, error);
          throw error;
        }
        const candidates = [];
        let refused = 0;
        for (const c of Array.isArray(result?.candidates) ? result.candidates : []) {
          if (retentionCandidateOk(record, c)) candidates.push(c);
          else refused += 1;
        }
        if (refused && !record.retentionRefused.has(name)) {
          record.retentionRefused.add(name);
          noteError(record, `retention ${name}`, new Error(`${refused} candidate(s) outside this plugin's state (its stateFiles or plugins/${record.id}/) dropped`));
        }
        return {
          candidates,
          skipped: [...(Array.isArray(result?.skipped) ? result.skipped : []), ...(refused ? [{ reason: "outside-plugin-state", count: refused }] : [])],
          processChecks: Number(result?.processChecks) || 0,
        };
      },
      async apply(candidates, ctx) {
        const list = Array.isArray(candidates) ? candidates : [];
        if (!live()) return { done: [], skipped: list.map((c) => ({ path: c?.path ?? null, reason: "plugin-not-running" })), failed: [] };
        try {
          return await apply(list.filter((c) => retentionCandidateOk(record, c)), ctx);
        } catch (error) {
          noteError(record, `retention ${name} apply`, error);
          throw error;
        }
      },
    });
    record.retentionIds.push(id);
    return id;
  }

  function unregisterRetention(record) {
    for (const id of record.retentionIds.splice(0)) {
      try {
        core.retention?.unregister?.(id);
      } catch (error) {
        noteError(record, "retention unregister", error);
      }
    }
  }

  // D14: a throw in register() or a boot hook marks the plugin failed: its
  // paths answer plugin_failed, its timers stop, its streams end (an
  // EventSource then retries into the stub's destroy) and its services go.
  // Every plugin still on that requires it fails with it (its state was
  // decided while this one was on), before its own register() when that is
  // still to come.
  function markFailed(record, where, error, reason = `${where} threw: ${errorText(error)}`) {
    if (record.state === "failed") return;
    record.state = "failed";
    record.status = "failed";
    record.reason = reason;
    record.errors += 1;
    record.lastError = record.reason;
    logger.error?.(`[plugins] ${record.id} failed: ${record.reason}`);
    closeTimers(record);
    endStreams(record);
    withdrawEvents(record);
    unregisterRetention(record);
    for (const [name, service] of services) if (service.owner === record.id) services.delete(name);
    extensions.withdraw(record.id);
    for (const other of runOrder) {
      if (other.state === "on" && Array.isArray(other.manifest.requires?.plugins) && other.manifest.requires.plugins.includes(record.id)) {
        markFailed(other, where, error, `requires plugin ${record.id}, which failed`);
      }
    }
  }

  function maybeBooted(record) {
    if (record.state === "on" && record.registered && record.phaseReached && record.pendingBoot === 0 && !record.booted) {
      record.booted = true;
      if (record.status === "booting") record.status = "running";
    }
  }

  // The stub for a plugin that is not on, or not ready (item 5).
  function stub(record, req, res, eventStream) {
    if (eventStream) {
      // A non-200 ends an EventSource for good, a network error keeps its retry
      // (the shutdown fence's rule): 204 when off or unavailable, the socket
      // goes when failed or still booting.
      if (record.state === "off" || record.state === "unavailable") {
        res.statusCode = 204;
        res.setHeader("Cache-Control", "no-store");
        res.end();
      } else {
        req.socket?.destroy();
      }
      return;
    }
    sendJson(res, 503, pluginStubBody(record));
  }

  // The stub of a route whose features are all off (3.20b): JSON gets 503
  // plugin_feature_disabled, no-store, for every method; an EventSource gets 204
  // (a feature is decided once per boot, as an off plugin is).
  function featureStub(record, { feature, reason }, req, res) {
    if (wantsEventStream(req)) {
      res.statusCode = 204;
      res.setHeader("Cache-Control", "no-store");
      res.end();
      return;
    }
    sendJson(res, 503, featureStubBody(record, { feature, reason }));
  }

  // ctx.router.feature(name | [names]) (3.20b): the router's methods when any
  // named feature is on; otherwise each one registers the same method and path
  // with the feature stub and never touches its handlers. `stub(req, res)`
  // answers that stub, `on` says which it is.
  function makeFeatureRouter(record, router, names) {
    const list = declaredFeatures(record, names, "router.feature");
    const now = list.map((name) => [name, featureNow(record, record.result.features[name])]);
    const on = now.some(([, feature]) => feature.state === "on");
    const shape = {
      feature: list.join("|"),
      reason: now.map(([name, feature]) => (list.length > 1 ? `${name}: ${feature.reason}` : feature.reason)).join("; "),
    };
    const stub = (req, res) => featureStub(record, shape, req, res);
    const handler = (req, res) => stub(req, res);
    FEATURE_STUBS.set(handler, Object.freeze([...list]));
    const facade = { on, stub };
    const stubbed = (method, verb = method) => (routePath) => {
      router[method](routePath, handler);
      record.featureStubs.push({ method: verb, layer: router.stack.at(-1), handler });
      return facade;
    };
    for (const method of FEATURE_ROUTE_METHODS) {
      facade[method] = on
        ? (routePath, ...handlers) => {
          router[method](routePath, ...handlers);
          return facade;
        }
        : stubbed(method);
    }
    facade.postJson = on
      ? (routePath, ...handlers) => {
        router.postJson(routePath, ...handlers);
        return facade;
      }
      : stubbed("post");
    return Object.freeze(facade);
  }

  // The feature stub a body error on `pathname` would have reached, or null.
  function featureStubFor(record, pathname, method) {
    const verb = String(method || "").toLowerCase();
    for (const entry of record.featureStubs) {
      if (entry.method !== "all" && entry.method !== verb && !(entry.method === "get" && verb === "head")) continue;
      let matched = false;
      try {
        matched = Boolean(entry.layer?.match(pathname));
      } catch {
        matched = false;
      }
      if (matched) return entry.handler;
    }
    return null;
  }

  // ctx.timers, and through .feature(name) a facade whose timers count as that
  // feature's (status().features[name].timers; 3.20b). Every facade's timers
  // are the plugin's: any facade's clear clears them, and they all close when
  // the plugin stops or fails. count() is per facade (ctx.timers: all of them).
  //
  // every(name, ms, fn, {unref = true}) (5.26) is a named singleton interval:
  // core.every (server.js: lifecycle.every) registers it as "<plugin id>.<name>",
  // so /api/diagnostics lists it and the registry's stopAll clears it too. Its
  // step runs through guarded() and hands the registry a promise that never
  // rejects, so a failure logs once, here, and counts in health (never the
  // registry's isFatal). It returns its cancel function, the handle clear()
  // takes; once the plugin's timers closed, or the registry stopped (null), a
  // no-op that never fires. Without core.every (the probe's hosts): a tracked
  // setInterval, unref'd the same way. A per-connection interval stays on
  // setInterval: a live name is unique, and a duplicate throws.
  function makeTimers(record) {
    const facades = new Map();
    function facadeFor(feature) {
      function track(repeat, fn, ms, args) {
        if (typeof fn !== "function") throw new TypeError("ctx.timers: the callback is not a function");
        let handle = null;
        const run = () => {
          if (!repeat) record.timers.delete(handle);
          guarded(record, "timer", () => fn(...args));
        };
        handle = repeat ? setInterval(run, ms) : setTimeout(run, ms);
        // Closed (stopped or failed): a timer still comes back, but never fires.
        if (record.timersClosed) (repeat ? clearInterval : clearTimeout)(handle);
        else record.timers.set(handle, { repeat, feature });
        return handle;
      }
      function every(name, ms, fn, { unref = true } = {}) {
        if (typeof name !== "string" || !TIMER_NAME_RE.test(name)) {
          throw new TypeError(`ctx.timers.every: ${JSON.stringify(name)} is not a timer name (${TIMER_NAME_RE})`);
        }
        if (typeof fn !== "function") throw new TypeError("ctx.timers: the callback is not a function");
        if (!Number.isFinite(ms) || ms <= 0) throw new TypeError(`ctx.timers.every: ${name} needs a positive interval`);
        if (record.timersClosed) return () => {};
        const full = `${record.id}.${name}`;
        for (const entry of record.timers.values()) {
          if (entry.name === full) throw new Error(`ctx.timers.every: timer ${full} is already registered`);
        }
        let stop;
        if (typeof core.every === "function") {
          stop = core.every(full, ms, () => {
            const out = guarded(record, "timer", fn);
            return isThenable(out) ? Promise.resolve(out).then(() => undefined, () => undefined) : undefined;
          }, { unref });
          if (typeof stop !== "function") return () => {};
        } else {
          const handle = setInterval(() => guarded(record, "timer", fn), ms);
          if (unref) handle.unref?.();
          stop = () => clearInterval(handle);
        }
        const cancel = () => clear(cancel);
        record.timers.set(cancel, { repeat: true, feature, name: full, cancel: stop });
        return cancel;
      }
      function clear(handle) {
        const entry = record.timers.get(handle);
        record.timers.delete(handle);
        if (entry?.cancel) entry.cancel();
        else (entry?.repeat ? clearInterval : clearTimeout)(handle);
      }
      const timers = {
        setTimeout: (fn, ms, ...args) => track(false, fn, ms, args),
        setInterval: (fn, ms, ...args) => track(true, fn, ms, args),
        every,
        clearTimeout: clear,
        clearInterval: clear,
        clear,
        count: () => (feature === null ? record.timers.size : featureTimerCount(record, feature)),
      };
      if (feature === null) {
        timers.feature = (name) => {
          const [declared] = declaredFeatures(record, typeof name === "string" ? name : [], "timers.feature");
          if (!facades.has(declared)) facades.set(declared, facadeFor(declared));
          return facades.get(declared);
        };
      }
      return Object.freeze(timers);
    }
    return facadeFor(null);
  }

  // Throws (failing register()) unless the plugin's manifest owns `p`.
  function assertOwned(record, p, what) {
    if (typeof p === "string" && ownerOf(p) !== record) {
      throw new Error(`${what} ${p} is not under this plugin's routePrefixes, legacyPaths, upgradePaths or streams`);
    }
  }

  function makeContext(record) {
    const { id, manifest } = record;
    const router = express.Router();
    record.router = router;
    core.routeTable?.recordRouter(router, "", { plugin: id, classify: featureStubOf });
    // After the 415: req.userAction, the token a facade's terminal write needs
    // (live 30 s from here and until the response is sent; this plugin's only).
    const mintUserAction = (req, res, next) => {
      extensions.userActions.mint(req, res, id);
      next();
    };
    router.postJson = (routePath, ...handlers) => router.post(routePath, requireJson, mintUserAction, ...handlers);
    // A feature's routes (3.20b): served while one of `names` is on, the
    // feature stub otherwise.
    router.feature = (names) => makeFeatureRouter(record, router, names);
    const stateFiles = Array.isArray(manifest.stateFiles) ? manifest.stateFiles : [];
    const featureStates = Object.freeze(Object.fromEntries(
      Object.entries(record.result.features).map(([name, feature]) => [name, feature.state]),
    ));
    return Object.freeze({
      id,
      manifest,
      mode,
      isPrimary: mode === "primary",
      features: featureStates,
      // Config and storage.
      config: Object.freeze({
        value: (key) => config?.value(key),
        source: (key) => config?.source(key),
        live: (key) => (typeof config?.live === "function" ? config.live(key) : config?.value(key)),
      }),
      secrets: core.secrets ?? null,
      // Existing STATE_DIR files (manifest.stateFiles) keep their paths; new
      // state goes under STATE_DIR/plugins/<id>/ (D8). A path only: the plugin
      // creates the directory when it first writes.
      statePath(name) {
        if (typeof name !== "string" || !name || path.isAbsolute(name) || name.split(/[\\/]/).includes("..")) {
          throw new Error(`statePath: ${JSON.stringify(name)} is not a relative name`);
        }
        if (!core.stateDir) throw new Error("statePath: the host has no state dir");
        if (stateFiles.includes(name)) return path.join(core.stateDir, name);
        return path.join(core.stateDir, "plugins", id, name);
      },
      logger: pluginLogger(core, logger, id),
      // Routing: the router serves only paths the manifest owns (the dispatcher
      // routes by them), with full paths ("/api/<id>/…").
      router,
      mountLegacy(legacyPath, ...handlers) {
        if (!Array.isArray(manifest.legacyPaths) || !manifest.legacyPaths.includes(legacyPath)) {
          throw new Error(`mountLegacy: ${legacyPath} is not in this plugin's legacyPaths`);
        }
        router.all(legacyPath, ...handlers);
      },
      upgrades: Object.freeze({
        // `match`: a literal path (itself or below), a RegExp or a function
        // (pathname, req); the WebSocketServer ({noServer: true}) gets
        // "connection" (ws, req, matchResult).
        register(match, wss) {
          if (typeof wss?.handleUpgrade !== "function") throw new TypeError("upgrades.register: not a WebSocketServer");
          assertOwned(record, match, "upgrades.register:");
          record.upgrades.push({ match, wss });
        },
      }),
      streams: Object.freeze({
        // Tracks an SSE response for the streams count and the shutdown end
        // loop (until it closes). Sets the event-stream headers unless
        // `headers: false` (a faithful move that writes its own).
        sse(req, res, { headers = true, retryMs } = {}) {
          record.streams.add(res);
          const drop = () => record.streams.delete(res);
          res.once?.("close", drop);
          req?.once?.("close", drop);
          if (headers) {
            res.setHeader("Cache-Control", "no-cache, no-transform");
            res.setHeader("Connection", "keep-alive");
            res.setHeader("Content-Type", "text/event-stream");
            res.setHeader("X-Accel-Buffering", "no");
            res.flushHeaders?.();
          }
          if (Number.isFinite(retryMs)) res.write(`retry: ${retryMs}\n\n`);
          return Object.freeze({
            send(event, data = {}) {
              if (res.writableEnded || res.destroyed) return false;
              try {
                return res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
              } catch {
                return false;
              }
            },
            end() {
              drop();
              try {
                res.end();
              } catch {
                /* already gone */
              }
            },
          });
        },
      }),
      // The events socket (5.19): publish(topic, payload) sends {type: topic,
      // seq, payload} to every socket subscribed to the plugin's own topic
      // (its id, manifest `events: true`). False when refused or dropped.
      events: Object.freeze({
        publish: (topic, payload) => publishEvent(record, topic, payload),
      }),
      // Storage retention (5.15): register({name, label, scan, apply}) adds a
      // provider "<id>.<name>" to core's retention (src/server/core/
      // retention.js has the contract); its candidates stay inside this
      // plugin's state. Returns the id, or null without a retention core.
      retention: Object.freeze({
        register: (provider) => registerRetention(record, provider),
      }),
      bodyErrors: Object.freeze({
        // `map(error, req, res)` answers an express.json (or route) error on a
        // matching path, synchronously; one that sends nothing leaves it to core.
        register(match, map) {
          if (typeof map !== "function") throw new TypeError("bodyErrors.register: the mapper is not a function");
          assertOwned(record, match, "bodyErrors.register:");
          record.bodyErrors.push({ match, map });
        },
      }),
      // Lifecycle.
      timers: makeTimers(record),
      lifecycle: Object.freeze({
        on(phase, fn) {
          if (!BOOT_PHASES.includes(phase)) throw new Error(`lifecycle.on: unknown boot phase ${phase}`);
          if (typeof fn !== "function") throw new TypeError("lifecycle.on: the hook is not a function");
          if (phasesRun.has(phase)) {
            logger.warn?.(`[plugins] ${id}: boot phase ${phase} already ran; hook ignored`);
            return;
          }
          record.hooks[phase].push(fn);
        },
        // May return a promise: the exit's Promise.allSettled awaits it, up to
        // the shutdown cap. Runs after the plugin's timers are cleared.
        onStop(fn) {
          if (typeof fn !== "function") throw new TypeError("lifecycle.onStop: not a function");
          record.stops.push(fn);
        },
        // Synchronous: shutdown's first pass and the final flush before exit.
        onFlush(fn) {
          if (typeof fn !== "function") throw new TypeError("lifecycle.onFlush: not a function");
          record.flushes.push(fn);
        },
      }),
      isShuttingDown: () => stopping || Boolean(core.isShuttingDown?.()),
      // Shared services.
      services: Object.freeze({
        provide(name, value) {
          if (typeof name !== "string" || !name) throw new TypeError("services.provide: a service needs a name");
          if (services.has(name)) throw new Error(`services.provide: ${name} is already provided`);
          services.set(name, { value, owner: id });
        },
        get: (name) => services.get(name)?.value,
      }),
      platform: platformAdapter,
      caps: Object.freeze({
        static: capsView(caps),
        tool: (name) => caps?.tool?.(name) ?? capsView(caps)?.tools?.[name] ?? null,
        has: (key) => Boolean(caps?.has?.(key)),
        summary: () => caps?.summary?.() ?? null,
      }),
      // The core facades (3.5, plugin-core.js): terminals, notifications,
      // tasks, workspaces, agents, reviewOwners, scoped to this plugin.
      ...extensions.forPlugin({ id, manifest }),
    });
  }

  // register(ctx) for every plugin that is on, in order, synchronously, once.
  function registerAll() {
    if (registeredAll) {
      logger.warn?.("[plugins] registerAll ran twice; the second call does nothing");
      return;
    }
    registeredAll = true;
    for (const record of runOrder) {
      if (record.state !== "on") continue;
      record.registerCalled = true;
      record.status = "booting";
      try {
        const register = record.server?.register;
        if (record.server && typeof register !== "function") throw new Error("server/index.js exports no register(ctx)");
        // Its push topic first, so a publish from register() already goes out.
        offerEvents(record);
        // Built even for a plugin with no server side, so its router exists.
        const ctx = makeContext(record);
        const out = register ? register(ctx) : undefined;
        if (isThenable(out)) {
          out.then(undefined, () => {});
          throw new Error("register() must be synchronous (it returned a promise)");
        }
        record.registered = true;
      } catch (error) {
        markFailed(record, "register()", error);
      }
    }
  }

  // The hooks of one boot phase, in run order (dependencies first), at server.js's slot for it.
  // Synchronous: an async hook's promise is returned (it never rejects), and
  // its plugin counts as booting until it settles. A phase after a plugin's
  // `boot` phase also completes that plugin's boot.
  function runBootPhase(name) {
    const index = BOOT_PHASES.indexOf(name);
    if (index < 0) {
      logger.warn?.(`[plugins] unknown boot phase ${name}; nothing ran`);
      return [];
    }
    if (phasesRun.has(name)) {
      logger.warn?.(`[plugins] boot phase ${name} already ran`);
      return [];
    }
    if (index < lastPhaseIndex) logger.warn?.(`[plugins] boot phase ${name} ran after ${BOOT_PHASES[lastPhaseIndex]}`);
    phasesRun.add(name);
    lastPhaseIndex = Math.max(lastPhaseIndex, index);
    const settled = [];
    for (const record of runOrder) {
      if (!record.registered || record.state !== "on") continue;
      for (const hook of record.hooks[name]) {
        let out;
        try {
          out = hook();
        } catch (error) {
          markFailed(record, `boot hook ${name}`, error);
          break;
        }
        if (isThenable(out)) {
          record.pendingBoot += 1;
          settled.push(Promise.resolve(out).then(
            () => undefined,
            (error) => markFailed(record, `boot hook ${name}`, error),
          ).finally(() => {
            record.pendingBoot -= 1;
            maybeBooted(record);
          }));
        }
      }
      if (record.bootIndex <= index) record.phaseReached = true;
      maybeBooted(record);
    }
    return settled;
  }

  // The run order reversed (a dependent before what it requires), then every
  // plugin's stopBefore ahead of the plugins it names (a cycle keeps the
  // reverse order for what is left, logged).
  function stopSequence() {
    const remaining = runOrder.filter((record) => record.registerCalled).reverse();
    const out = [];
    const mustPrecede = (a, b) => Array.isArray(a.manifest.stopBefore) && a.manifest.stopBefore.includes(b.id);
    while (remaining.length) {
      const next = remaining.findIndex((record) => !remaining.some((other) => other !== record && mustPrecede(other, record)));
      if (next < 0) {
        logger.warn?.(`[plugins] stopBefore cycle among ${remaining.map((record) => record.id).join(", ")}; reverse order kept`);
        out.push(...remaining);
        break;
      }
      out.push(...remaining.splice(next, 1));
    }
    return out;
  }

  // One onStop result, bounded by the cap; resolves, never rejects.
  function bounded(record, promise) {
    let timer = null;
    const capped = new Promise((resolve) => {
      timer = setTimeout(() => {
        logger.warn?.(`[plugins] ${record.id} stop did not settle within ${stopCapMs}ms`);
        resolve({ id: record.id, status: "capped" });
      }, stopCapMs);
      timer.unref?.();
    });
    const done = Promise.resolve(promise).then(
      () => ({ id: record.id, status: "fulfilled" }),
      (error) => {
        noteError(record, "onStop", error);
        return { id: record.id, status: "rejected" };
      },
    );
    return Promise.race([done, capped]).finally(() => clearTimeout(timer));
  }

  // runShutdown's first step: every registered plugin, in stop order, clears
  // its timers and runs its onStop hooks (last registered first). The promises
  // are the async ones, for the exit's Promise.allSettled. Once.
  function stopAll() {
    if (stopping) return [];
    stopping = true;
    const pending = [];
    for (const record of stopSequence()) {
      closeTimers(record);
      for (const stop of [...record.stops].reverse()) {
        let out;
        try {
          out = stop();
        } catch (error) {
          noteError(record, "onStop", error);
          continue;
        }
        if (isThenable(out)) pending.push(bounded(record, out));
      }
      if (record.status !== "failed") record.status = "stopped";
    }
    return pending;
  }

  // Every onFlush, in stop order, synchronously (shutdown's first pass and the
  // final flush right before exit).
  function flushAll() {
    for (const record of stopSequence()) {
      for (const flush of record.flushes) {
        const out = guarded(record, "onFlush", flush);
        if (isThenable(out)) logger.warn?.(`[plugins] ${record.id}: an onFlush returned a promise; nothing waits for it`);
      }
    }
  }

  // Express middleware, mounted once right after express.json (behind the trust
  // wall, the shutdown fence and the API token; ahead of the error handler).
  function middleware(req, res, next) {
    const record = owned.length ? ownerOf(requestPath(req)) : null;
    if (!record) {
      next();
      return;
    }
    const eventStream = wantsEventStream(req);
    if (!serving(record)) {
      stub(record, req, res, eventStream);
      return;
    }
    if (eventStream && !record.booted) {
      req.socket?.destroy();
      return;
    }
    record.router(req, res, next);
  }

  // The upgrade router (src/server/http/upgrade-router.js) asks after its trust,
  // token and shutdown checks and the core sockets: true when the host took the
  // socket (a plugin's server, or the 503 for a plugin that is not on), false
  // to fall through to the terminals match. A plugin never listens itself.
  function upgrade(req, socket, head) {
    if (!owned.length) return false;
    let pathname;
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
    } catch {
      return false;
    }
    const record = ownerOf(pathname);
    if (!record) return false;
    if (!serving(record)) {
      refuseUpgrade(socket, pluginStubBody(record));
      return true;
    }
    for (const { match, wss } of record.upgrades) {
      let matched;
      try {
        matched = matchRegistration(match, pathname, req);
      } catch (error) {
        noteError(record, "upgrade match", error);
        continue;
      }
      if (!matched) continue;
      try {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, matched));
      } catch (error) {
        noteError(record, "handleUpgrade", error);
        socket.destroy();
      }
      return true;
    }
    return false;
  }

  // server.js's error handler asks first: true when the response is answered
  // (a plugin's mapper, or the stub for a path of a plugin that is not on).
  function handleBodyError(error, req, res) {
    if (!owned.length) return false;
    const pathname = requestPath(req);
    const record = ownerOf(pathname);
    if (!record) return false;
    if (!serving(record)) {
      stub(record, req, res, false);
      return true;
    }
    // express.json runs before routing, so a malformed body on an off
    // feature's path reaches here, never its stub route: answer the stub.
    const featureOff = featureStubFor(record, pathname, req.method);
    if (featureOff) {
      featureOff(req, res);
      return true;
    }
    for (const { match, map } of record.bodyErrors) {
      let matched;
      try {
        matched = matchRegistration(match, pathname, req);
      } catch {
        matched = null;
      }
      if (!matched) continue;
      try {
        map(error, req, res);
      } catch (mapError) {
        noteError(record, "body-error mapper", mapError);
      }
      return Boolean(res.headersSent || res.writableEnded);
    }
    return false;
  }

  const socketServers = () => [...new Set(records.flatMap((record) => record.upgrades.map(({ wss }) => wss)))];
  const sseClients = () => records.flatMap((record) => [...record.streams]);
  const assetUrl = (id, file) => (typeof file === "string" && file ? `/plugins/${id}/${file}` : null);

  // A feature as it stands now: the boot's, except that a plugin that failed
  // after boot has every feature off (the resolver's rule for a plugin that
  // is not on), as isOn() answers.
  function featureNow(record, feature) {
    if (record.state === "on" || feature.state === "off") return feature;
    return { ...feature, state: "off", reason: `plugin ${record.state}` };
  }

  // /api/config.plugins: stable across boots (no status, health, pending or time).
  function publicList() {
    return records.map((record) => ({
      id: record.id,
      state: record.state,
      client: assetUrl(record.id, record.manifest.client?.entry),
      styles: assetUrl(record.id, record.manifest.styles),
      features: Object.fromEntries(Object.entries(record.result.features)
        .map(([name, feature]) => [name, featureNow(record, feature).state])),
    }));
  }

  // A tool only the login shell found (caps.refine) cannot turn a plugin on
  // before a restart, but its reason says so.
  function reasonNow(record) {
    const missingTools = record.state === "unavailable" ? record.result.missing?.tools ?? [] : [];
    let refined = {};
    try {
      refined = caps?.summary?.()?.refined ?? {};
    } catch {
      refined = {};
    }
    const found = missingTools.filter((name) => refined[name]);
    return found.length ? `${record.reason} (${found.join(", ")} found via your login shell: restart to enable)` : record.reason;
  }

  // GET /api/plugins: publicList plus the runtime view. `pending`: settings.json
  // now asks for a different on/off than the boot decided (a restart applies it).
  function status() {
    return records.map((record) => {
      const { manifest, result } = record;
      const enabledNow = (unit, fallback) => enableDecision({
        settingsKey: unit?.settingsKey, enableAliases: unit?.enableAliases, fallback,
      }, config, settings).enabled;
      const valid = record.problems.length === 0;
      const features = {};
      for (const [name, feature] of Object.entries(result.features)) {
        const declared = manifest.features?.[name];
        const now = featureNow(record, feature);
        features[name] = {
          state: now.state, reason: now.reason, source: feature.source,
          pending: valid && enabledNow(declared, declared?.default) !== feature.enabled,
          timers: featureTimerCount(record, name),
        };
      }
      return {
        id: record.id,
        title: typeof manifest.title === "string" ? manifest.title : record.id,
        state: record.state,
        reason: reasonNow(record),
        source: result.source,
        registered: record.registered,
        status: record.status,
        health: { errors: record.errors, lastError: record.lastError },
        timers: record.timers.size,
        streams: record.streams.size,
        pending: valid && pluginDecision(manifest, config, settings).enabled !== result.enabled,
        features,
        client: assetUrl(record.id, manifest.client?.entry),
        styles: assetUrl(record.id, manifest.styles),
      };
    });
  }

  function isOn(id, feature) {
    const record = byId.get(id);
    if (!record || record.state !== "on") return false;
    return feature === undefined ? true : record.result.features[feature]?.state === "on";
  }

  // One boot line, or "" with no plugins: `[plugins] on=a,b off=c unavailable= failed=`.
  function summaryLine() {
    if (!records.length) return "";
    const of = (state) => records.filter((record) => record.state === state).map((record) => record.id).join(",");
    return `[plugins] ${PLUGIN_STATES.map((state) => `${state}=${of(state)}`).join(" ")}`;
  }

  // The browser's half of an on plugin (3.4): server.js mounts this at
  // /plugins, after /shared. /plugins/<id>/client/** is express.static over
  // <rootDir>/plugins/<id>/client and /plugins/<id>/<styles> is exactly the
  // manifest's styles file, both with the caller's headers (server.js: no-cache,
  // revalidated; src/server/http/static.js), and only
  // while the plugin is on (isOn: one that failed later stops being served).
  // Everything else under /plugins answers 404: an off, unavailable, failed or
  // unknown id, plugins/index.js, a manifest, server/** and probes/**.
  function assetRouter({ rootDir, setHeaders } = {}) {
    const router = express.Router();
    const clients = new Map(); // id -> express.static over its client dir
    const notFound = (res) => {
      res.status(404).set("Cache-Control", "no-store").type("text/plain").send("Not found");
    };
    router.use("/:id/client", (req, res, next) => {
      const { id } = req.params;
      const record = byId.get(id);
      if (!record || !isOn(id) || !record.manifest.client?.entry) return notFound(res);
      if (!clients.has(id)) {
        clients.set(id, express.static(path.join(rootDir, "plugins", id, "client"), {
          index: false, redirect: false, dotfiles: "ignore", setHeaders,
        }));
      }
      return clients.get(id)(req, res, next);
    });
    router.use((req, res) => {
      const match = /^\/([^/]+)\/(.+)$/.exec(req.path);
      const record = match ? byId.get(match[1]) : null;
      const styles = typeof record?.manifest.styles === "string" ? path.posix.normalize(record.manifest.styles) : null;
      if (!record || !isOn(record.id) || !styles || match[2] !== styles
        || (req.method !== "GET" && req.method !== "HEAD")) {
        notFound(res);
        return;
      }
      // The caller's headers, as for client/** (send keeps a Cache-Control
      // already set); no-store without them, as before.
      if (setHeaders) setHeaders(res);
      else res.setHeader("Cache-Control", "no-store");
      res.sendFile(styles, { root: path.join(rootDir, "plugins", record.id), dotfiles: "ignore" }, (error) => {
        if (error && !res.headersSent) notFound(res);
      });
    });
    return router;
  }

  return Object.freeze({
    middleware,
    registerAll,
    runBootPhase,
    stopAll,
    flushAll,
    upgrade,
    socketServers,
    sseClients,
    handleBodyError,
    publicList,
    status,
    isOn,
    // Core's read of a plugin's service (the anthropic Disconnect asks the usage
    // plugin's); undefined while the plugin is not on.
    service: (name) => services.get(name)?.value,
    assetRouter,
    ownedPaths: () => owned.map(({ path: ownedPath, field, record }) => ({
      path: ownedPath, field, plugin: record.id, state: record.state, serving: Boolean(serving(record)),
    })),
    stopOrder: () => stopSequence().map((record) => record.id),
    summaryLine,
  });
}
