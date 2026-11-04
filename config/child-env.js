// The env a child process gets (phase 2 increment 2.4a): one rule, derived from
// config/schema.js, for every spawn that passes an env. Phase 0's
// childProcessEnv dropped a fixed list (the app's secrets, the keys the env
// files filled, PORT, REPORTS_DIR, every prefixed name); an app knob the plist
// or the login env set under an unprefixed name, or a secret under a name the
// list did not know, still reached every shell and agent.
//
// childEnv(overrides, {purpose}):
//   - base: rawEnv() (config/env.js), the env as launched (both spellings as
//     set, no credential; no env-file value ever lands in it);
//   - strip: every app-owned row's names (canonical, aliases, implied twins and
//     its export name), every REPORT_VIEWER_*/SCRIPTORIUM_* name, schema row or
//     not, and every secret row; an external row (HOME, LANG, CODEX_HOME, ...)
//     passes unless it is secret, and so does a name no row claims. ALWAYS_PASS
//     passes whatever a row says. Started by `npm run`, npm's lifecycle residue
//     goes too (npm_*, INIT_CWD, NODE, COLOR and npm's PATH prepends: nvm
//     refuses to run with npm_config_prefix set, and <checkout>/node_modules/.bin
//     would shadow the user's own tools);
//   - then terminal.passEnv (SCRIPTORIUM_TERMINAL_PASS_ENV): the names the owner
//     keeps, each from the base, else an env file, else settings. A name no
//     child may carry is skipped (passEnvDiagnostics: config.js reports it
//     once): a credential, or one that says which instance this is (an
//     isolation row, a shell-env-only row, a primary-only row (fileModes
//     without dev, 2.11), an instance.* row), which would let a server started
//     from a shell claim the state dir, port or label of this one, turn on an
//     integration only the primary reads, or run bypass-mode agents;
//   - then the rows whose `passTo` names this purpose, then `overrides` (the
//     wire vars), which always win. A stripped NODE_V8_COVERAGE stays an own
//     undefined key (Node would copy it back in from process.env).
// `self` is rawEnv() unchanged (plus overrides): the restart preflight's import
// check resolves config exactly as the server it checks.
//
// Import-free of config.js (config.js installs the file layer here), so a leaf
// module and a unit probe can import it alone.
import path from "node:path";
import { SCHEMA } from "./schema.js";
import { PASS_TO_PURPOSES, isPrefixedName, prefixTwin, rowSpellings } from "./load.js";
import { rawEnv, readRow } from "./env.js";
import { REPO_ROOT } from "./paths.js";

export const CHILD_ENV_PURPOSES = PASS_TO_PURPOSES;
// Passed to every purpose whatever a row says (none of them is a secret).
export const ALWAYS_PASS = Object.freeze(["HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]);
// Names npm's run-script sets besides npm_* (only stripped when npm started us).
const NPM_LIFECYCLE_EXTRA_KEYS = ["INIT_CWD", "NODE", "COLOR"];
// Names Node copies from process.env into every child_process spawn's env
// unless that env has its own key (a coverage run's NODE_V8_COVERAGE, 5.6). A
// child this env strips one from gets it as an own undefined key, which Node
// then leaves out of the child.
const NODE_PROPAGATED = Object.freeze(["NODE_V8_COVERAGE"]);
const PASS_ENV_KEY = "terminal.passEnv";

// The layers past the launched env: config.js installs its env-file layer (as
// written) once; settings carry no env values yet.
let layers = { fileEnv: {}, settingsEnv: {} };
export function installChildEnvLayers({ fileEnv = {}, settingsEnv = {} } = {}) {
  layers = { fileEnv: Object.freeze({ ...fileEnv }), settingsEnv: Object.freeze({ ...settingsEnv }) };
}

// Drop the PATH entries `npm run` prepends: `<dir>/node_modules/.bin` for the
// package root and each ancestor, and npm's node-gyp-bin shim dir. Only when npm
// started the server (`npmLifecycle`); otherwise PATH is returned unchanged.
export function scrubNpmPath(pathValue, { npmLifecycle, rootDir = REPO_ROOT } = {}) {
  const value = typeof pathValue === "string" ? pathValue : "";
  if (!npmLifecycle) return value;
  const root = path.resolve(rootDir);
  const isRootOrAncestor = (dir) => {
    const rel = path.relative(dir, root);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  return value
    .split(path.delimiter)
    .filter((entry) => {
      if (!entry) return false;
      const normalized = entry.replace(/\/+$/, "");
      if (/\/@npmcli\/run-script\/lib\/node-gyp-bin$/.test(normalized)) return false;
      if (normalized.endsWith("/node_modules/.bin")) {
        return !isRootOrAncestor(path.resolve(normalized.slice(0, -"/node_modules/.bin".length) || "/"));
      }
      return true;
    })
    .join(path.delimiter);
}

// Why terminal.passEnv may not name a row's spellings, or null when it may.
function passEnvRefusal(row) {
  if (row.secret) return "is a credential";
  if (row.wire || row.removed) return null;
  const primaryOnly = Array.isArray(row.fileModes) && !row.fileModes.includes("dev");
  if (row.isolation || !(row.sources || []).includes("file") || primaryOnly || row.key.startsWith("instance.")) {
    return "says which instance this is (an isolation, shell-env-only, primary-only or instance row)";
  }
  return null;
}

// Per schema: the names stripped from every child, the secret rows' names and
// the names terminal.passEnv may not keep (name -> reason), each with its other
// prefix too (a wire row has one spelling, but passEnv looks a name up by both).
const NAME_SETS = new WeakMap();
export function childEnvNames(schema = SCHEMA) {
  let sets = NAME_SETS.get(schema);
  if (sets) return sets;
  const stripped = new Set();
  const secret = new Set();
  const refused = new Map();
  for (const row of schema) {
    const names = [...rowSpellings(row), ...(row.exportAs ? [row.exportAs] : [])];
    const refusal = passEnvRefusal(row);
    for (const name of names) {
      if (row.secret) secret.add(name);
      if (row.secret || row.external !== true) stripped.add(name);
      if (!refusal) continue;
      for (const spelling of [name, prefixTwin(name)]) if (spelling && !refused.has(spelling)) refused.set(spelling, refusal);
    }
  }
  sets = { stripped, secret, refused };
  NAME_SETS.set(schema, sets);
  return sets;
}

// One `invalid` diagnostic (config/load.js's shape; names only, never a value)
// per name terminal.passEnv lists that it may not keep: childEnv skips each.
// config.js adds them to CONFIG_DIAGNOSTICS once, at boot, with the spelling and
// layer that set the list.
export function passEnvDiagnostics(names, { env = null, source = null, schema = SCHEMA } = {}) {
  const { refused } = childEnvNames(schema);
  return (Array.isArray(names) ? names : [])
    .filter((name) => refused.has(name))
    .map((name) => ({
      level: "warn", code: "invalid", key: PASS_ENV_KEY, env, source,
      reason: `${name} ${refused.get(name)}; it never reaches a child`,
    }));
}

function passEnvList() {
  try {
    const value = readRow(PASS_ENV_KEY);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function layerValue(env, name) {
  if (env[name] !== undefined) return env[name];
  const twin = prefixTwin(name);
  return twin !== null && env[twin] !== undefined ? env[twin] : undefined;
}

export function childEnv(overrides = {}, {
  purpose,
  env = rawEnv(),
  schema = SCHEMA,
  passEnv = passEnvList(),
  fileEnv = layers.fileEnv,
  settingsEnv = layers.settingsEnv,
  rootDir = REPO_ROOT,
} = {}) {
  if (!CHILD_ENV_PURPOSES.includes(purpose)) {
    throw new TypeError(`childEnv: purpose must be one of ${CHILD_ENV_PURPOSES.join("|")}`);
  }
  if (purpose === "self") return { ...env, ...overrides };
  const { stripped, secret, refused } = childEnvNames(schema);
  const npmLifecycle = Boolean(env.npm_lifecycle_event);
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || secret.has(name)) continue;
    if (!ALWAYS_PASS.includes(name)) {
      if (stripped.has(name) || isPrefixedName(name)) continue;
      if (npmLifecycle && (name.startsWith("npm_") || NPM_LIFECYCLE_EXTRA_KEYS.includes(name))) continue;
    }
    out[name] = value;
  }
  if (npmLifecycle && typeof out.PATH === "string") out.PATH = scrubNpmPath(out.PATH, { npmLifecycle, rootDir });
  for (const name of passEnv) {
    if (typeof name !== "string" || !name || refused.has(name)) continue;
    const value = layerValue(env, name) ?? layerValue(fileEnv, name) ?? layerValue(settingsEnv, name);
    if (value !== undefined) out[name] = value;
  }
  for (const row of schema) {
    if (!Array.isArray(row.passTo) || !row.passTo.includes(purpose) || row.secret || row.wire) continue;
    for (const name of rowSpellings(row)) {
      const value = env[name] ?? fileEnv[name];
      if (value !== undefined) {
        out[row.env] = value;
        break;
      }
    }
  }
  for (const name of NODE_PROPAGATED) {
    if (out[name] === undefined && (env[name] !== undefined || process.env[name] !== undefined)) out[name] = undefined;
  }
  return { ...out, ...overrides };
}
