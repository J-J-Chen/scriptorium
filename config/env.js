// The one place a module reads the resolved config or the raw process env (phase
// 2 increment 2.3a). It loads no files and imports only its pure siblings
// (schema.js, load.js; no node: module), so a leaf module that a unit probe
// imports alone never pulls in config.js and its env-file load.
//
// - launchedEnv(): a frozen copy of process.env now. config.js takes it first,
//   credentials included: the loader's and the SecretStore's process layer.
// - scrubProcessEnv(names): deletes each name from process.env. config.js's one
//   mutation of it (2.12): every credential spelling, then every instance-key
//   spelling, before anything spawns. No env-file value ever enters it.
// - captureRawEnv(): config.js calls it once, after the credential scrub and
//   before the instance-key scrub: the env as launched, both spellings as set
//   (2.12 removed the alias fold; the loader resolves the spellings).
// - rawEnv(): that snapshot. Before the capture (a unit probe importing a leaf
//   module) it is a fresh frozen copy of process.env at each call.
// - installResolved(values, {sources, spellings}): config.js installs the
//   loader's frozen values, and where each came from, once.
// - readRow(key): the installed value, or, when nothing is installed yet, that
//   one row resolved from rawEnv() alone (no env file, no settings).
// - readRowText(key): the row as config.js's ENV holds it (load.js envView): a
//   bool as "1"/"0", "" when set but empty, undefined when no layer set it. For
//   a report of how a flag was set (server.js featureReport), never a value.
// - readRowOrigin(key): where the row's value came from, {source, spelling}:
//   the loader's layer ("process", "file", "settings", "default" or "none")
//   and the env name it read there (once installed, the name as launched), or
//   null. For a reason (the plugin host's config adapter), never a value.
// - readRowSource(key): which layer decided the installed value: "process",
//   "file", "settings" (settings.json, config.js's boot layer: 2.9b) or
//   "default". For a report (featureReport's reasons), never a value.
//
// - envWithRows(keys): the default `env` of a leaf reader that reads names off
//   an injectable env (a prefixed internal name, or `env.CODEX_HOME`): rawEnv() with
//   each named row's spellings replaced by its readRowText under the row's
//   internal name, so the reader sees the row as config.js resolved it
//   (process > file > settings.json's boot layer, 2.9b).
// - readRawFlag(name): a RAW_RULE_ROWS flag's text as written (config.js
//   RAW_FLAG_ENV, installRawFlags): the shell's, either spelling, else an env
//   file's open, valid line; before the install, the launched env alone. For a
//   reader whose rule reads the string (CURSOR_HOOKS: on only for "1"), where
//   readRowText's bool grammar would turn `true` on.
//
// config.js (2.3b) captures and installs; other modules read through it. No
// root module reads process.env but restart-preflight.js (exempt from 2.12's
// eslint rule: node built-ins only); in config/, env.js and file-lock.js's `ps`
// PATH do.
import { SCHEMA } from "./schema.js";
import { envViewText, internalName, resolveConfig, rowSpellings } from "./load.js";

let rawSnapshot = null;
let installed = null;
let installedOrigin = null;

export function launchedEnv() {
  return Object.freeze({ ...process.env });
}

export function scrubProcessEnv(names) {
  for (const name of names) delete process.env[name];
}

export function captureRawEnv(env = process.env) {
  rawSnapshot = Object.freeze({ ...env });
  return rawSnapshot;
}

export function rawEnv() {
  return rawSnapshot ?? Object.freeze({ ...process.env });
}

export function installResolved(values, { sources = {}, spellings = {} } = {}) {
  if (installed) throw new Error("[config] installResolved called twice");
  if (!values || typeof values !== "object") throw new TypeError("[config] installResolved needs the loader's values");
  installed = Object.isFrozen(values) ? values : Object.freeze({ ...values });
  installedOrigin = Object.freeze({ sources: Object.freeze({ ...sources }), spellings: Object.freeze({ ...spellings }) });
}

let rawFlags = null;
export function installRawFlags(flags) {
  if (rawFlags) throw new Error("[config] installRawFlags called twice");
  rawFlags = Object.freeze({ ...flags });
}

export function readRawFlag(name) {
  if (rawFlags) return rawFlags[name];
  const env = rawEnv();
  return env[`SCRIPTORIUM_${name}`] ?? env[`REPORT_VIEWER_${name}`];
}

export function isResolvedInstalled() {
  return installed !== null;
}

const rowsByKey = new Map(SCHEMA.map((row) => [row.key, row]));

function inputRow(key, reader) {
  const row = rowsByKey.get(key);
  if (!row || row.wire || row.removed) throw new Error(`[config] ${reader}: no input row ${key}`);
  return row;
}

export function readRow(key) {
  const row = inputRow(key, "readRow");
  if (installed) return installed[key];
  return resolveConfig({ processEnv: rawEnv(), schema: [row] }).values[key];
}

export function readRowText(key) {
  const row = inputRow(key, "readRowText");
  if (row.secret) throw new Error(`[config] readRowText: ${key} is a credential`);
  if (installed) return envViewText(row, { values: installed, ...installedOrigin });
  return envViewText(row, resolveConfig({ processEnv: rawEnv(), schema: [row] }));
}

export function readRowOrigin(key) {
  const row = inputRow(key, "readRowOrigin");
  if (row.secret) throw new Error(`[config] readRowOrigin: ${key} is a credential`);
  const origin = installed ? installedOrigin : resolveConfig({ processEnv: rawEnv(), schema: [row] });
  return Object.freeze({ source: origin.sources[key] ?? "none", spelling: origin.spellings[key]?.name ?? null });
}

export function readRowSource(key) {
  const row = inputRow(key, "readRowSource");
  if (row.secret) throw new Error(`[config] readRowSource: ${key} is a credential`);
  if (installed) return installedOrigin.sources[key] ?? "default";
  return resolveConfig({ processEnv: rawEnv(), schema: [row] }).sources[key];
}

export function envWithRows(keys) {
  const env = { ...rawEnv() };
  for (const key of keys) {
    const row = inputRow(key, "envWithRows");
    for (const name of rowSpellings(row)) delete env[name];
    const text = readRowText(key);
    if (text !== undefined) env[internalName(row)] = text;
  }
  return Object.freeze(env);
}
