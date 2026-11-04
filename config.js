// The bootstrap module. It is server.js's FIRST import (server.js line 1:
// `import "./config.js";`) so its .env.local/.env load runs as a module-evaluation
// side effect BEFORE any other module server.js imports evaluates. ESM evaluates a
// module's imports depth-first in source order, so every sibling that reads
// config at module-evaluation time (readRow: terminal-screen.js,
// notification-os.js, …; process.env: transcript-lib.js until 2.4a)
// sees the env-file values.
//
// This closes the ".env.local ORDERING FOOTGUN": the launchd plist sets only
// PORT/REPORTS_DIR, so before this module a `.env.local` line for any flag read
// before the former server.js:963 loadLocalEnvFiles() call — 37 of them — was
// silently ignored on the live server. Now every REPORT_VIEWER_* flag can live in
// .env.local.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_BIN_ENV_KEYS, agentSearchDirs, createCapabilities, isExecutableFile, resolveAgentBinariesWith,
} from "./capabilities.js";
import { API_TOKEN_HEADER_FILE, createApiAuth, resolveApiAuthMode } from "./api-token.js";
import { childEnv, installChildEnvLayers, passEnvDiagnostics, scrubNpmPath } from "./config/child-env.js";
import {
  captureRawEnv, installRawFlags, installResolved, launchedEnv, rawEnv, readRow, scrubProcessEnv,
} from "./config/env.js";
import { resolveBudgetPreset, stateDirListing } from "./config/budgets.js";
import { envView, parseEnvText, resolveConfig } from "./config/load.js";
import { REPO_ROOT, resolveDefaultStateDir } from "./config/paths.js";
import { SCHEMA, mirrorDemandHoldMs } from "./config/schema.js";
import { createSecretStore, credentialRows, credentialSpellings } from "./config/secrets.js";
import { createSettingsStore, RAW_RULE_ROWS } from "./config/settings.js";
import { isLoopbackUrl, upstreamAllowedFor } from "./config/upstream.js";
import { createLogger } from "./src/server/core/logger.js";

// This module's own lines are protocol lines (src/server/core/logger.js raw):
// probes read the [config] warnings from stderr at column 0.
const CONFIG_LOG = createLogger("config");

// Windows is not a supported platform (phase 3 increment 3.1): say so in one
// line before anything loads, instead of a boot that half-works.
if (process.platform === "win32") {
  CONFIG_LOG.rawWarn("scriptorium: Windows is not supported (use macOS, Linux or WSL2)");
  process.exit(1);
}

// The checkout root, found by config/paths.js's walk-up (phase 4 increment 4.1).
// ROOT_DIR is its alias, so every path below derives from it.
export { REPO_ROOT };
export const ROOT_DIR = REPO_ROOT;

// --- The SCRIPTORIUM_ env alias layer (phase 1 increment 1.1, decision D1) ------
// SCRIPTORIUM_<X> is the canonical spelling of every knob; REPORT_VIEWER_<X> keeps
// working as its deprecated alias. The loader (config/load.js) resolves the two
// per schema row (the canonical one wins; an isolation row's differing
// spellings throw), so since 2.12 nothing folds them: process.env keeps both as
// launched, and no root module reads it but the exempt restart-preflight.js (the
// eslint rule; in config/, env.js and file-lock.js's `ps` PATH). The internal REPORT_VIEWER_ name survives as the key of the
// loader's env view (ENV below), the wire names terminal-host.js exports and
// each env-file line's FILE_ENV key in loadLocalEnvFiles.
const CANONICAL_ENV_PREFIX = "SCRIPTORIUM_";
const LEGACY_ENV_PREFIX = "REPORT_VIEWER_";
// The keys that wall an isolated instance off the live one (its state dir, a
// dev instance's upstream opt-in, the leak sweep, the real WhatsApp store, the
// instance mode and its test seam, the worktrees root, the generated bin dir,
// the env files). Two spellings that
// disagree on one of these fail closed: guessing which one the launcher meant
// could point a probe at the live state, or the live server at a probe's.
// Connect writes STATE_DIR/secrets.json (2.6b), which STATE_DIR already walls.
export const ENV_ALIAS_ISOLATION_KEYS = Object.freeze([
  "STATE_DIR",
  "DEV_ALLOW_UPSTREAM",
  "LEAK_SWEEP",
  "WHATSAPP",
  "MODE",
  "WORKTREES_ROOT",
  "BIN_DIR_OVERRIDE",
  "ENV_FILES",
  "TEST_ASSUME_CLONE",
]);
const ENV_ALIAS_ISOLATION_SET = new Set(ENV_ALIAS_ISOLATION_KEYS);

// A key's two spellings: `internal` is the name the app stores it under (the
// REPORT_VIEWER_ one for a prefixed key, the key itself otherwise) and `canonical`
// its SCRIPTORIUM_ twin (null for an unprefixed key). A bare prefix with no
// suffix ("SCRIPTORIUM_") is an ordinary key, never an alias.
function envAliasNames(key) {
  for (const prefix of [CANONICAL_ENV_PREFIX, LEGACY_ENV_PREFIX]) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      const suffix = key.slice(prefix.length);
      return { suffix, internal: LEGACY_ENV_PREFIX + suffix, canonical: CANONICAL_ENV_PREFIX + suffix };
    }
  }
  return { suffix: null, internal: key, canonical: null };
}

// Sorts differing spelling pairs into the isolation conflicts (fatal) and the
// rest (canonical wins). Names only, never a value: these land in launchd's log.
function splitAliasConflicts(suffixes) {
  const label = (suffix) => `${CANONICAL_ENV_PREFIX}${suffix} vs ${LEGACY_ENV_PREFIX}${suffix}`;
  return {
    fatal: suffixes.filter((suffix) => ENV_ALIAS_ISOLATION_SET.has(suffix)).map(label),
    overridden: suffixes.filter((suffix) => !ENV_ALIAS_ISOLATION_SET.has(suffix)).map(label),
  };
}

// A prefixed knob's text in a launched env (`name` without its prefix): the
// canonical SCRIPTORIUM_ spelling's when set (even ""), else the REPORT_VIEWER_
// one's, the loader's precedence. For the raw text a typed row would refuse
// (INSTANCE_ENV.MODE warns on it) and the service scripts' plist env.
export function launchedText(env, name) {
  return env[CANONICAL_ENV_PREFIX + name] ?? env[LEGACY_ENV_PREFIX + name];
}

// The loader's process layer (phase 2 increment 2.3b): the env as launched,
// both spellings as set, so a diagnostic names the spelling that was set.
const PROCESS_LAYER = launchedEnv();

// No credential stays in process.env (phase 2 increment 2.6a): PROCESS_LAYER
// keeps the launched values for the SecretStore (SECRETS, below), and every
// spelling of every credential row leaves process.env here, before any other
// module reads it or anything spawns, so no child of any kind inherits one. No
// env-file value ever enters process.env (2.12). The server reads credentials
// through SECRETS only.
const CREDENTIAL_SPELLINGS = credentialSpellings(SCHEMA);
scrubProcessEnv(CREDENTIAL_SPELLINGS);
const CREDENTIAL_KEYS = new Set(credentialRows(SCHEMA).map((row) => row.key));

// The env as launched, less the credentials (no env-file value ever enters
// process.env), snapshotted once (config/env.js rawEnv()). From here config.js
// reads config only through the loader (config/).
captureRawEnv();
const RAW_ENV = rawEnv();

// The env files to load, highest-priority first. SCRIPTORIUM_ENV_FILES (a
// path.delimiter-separated list) is a PROBE-ONLY override, shell env only (it
// names the files, so no file can set it), so a probe can inject a temp env file
// without mutating the checkout's real .env.local (which the Hard rules forbid).
// Default: the checkout's .env.local, then .env. ENV_FILES_NAMED says the
// process env named them (server.js raises a probe's config card only then).
const NAMED_ENV_FILES = readRow("instance.envFiles");
export const ENV_FILES_NAMED = NAMED_ENV_FILES != null;
export const ENV_FILES = [
  ...(NAMED_ENV_FILES ?? [path.join(ROOT_DIR, ".env.local"), path.join(ROOT_DIR, ".env")]),
];

// Fill only UNSET keys in `env` — an already-set value (even "") always wins.
// scripts/dev.sh and the probe harness depend on that precedence to neutralize
// outbound integrations (they export SLACK_APP_TOKEN="" etc.). Moved from the
// former server.js loadLocalEnvFiles with `process.env` -> `env` and `console` ->
// `log` so it is unit-testable with an injected env object.
// The alias layer (1.1): a SCRIPTORIUM_<X> line fills REPORT_VIEWER_<X>, and a
// key is skipped when `env` already has EITHER spelling (a shell value in either
// spelling beats a file value in either). Each file is parsed
// whole first: one spelling's first line wins (as before), and a file that sets
// both spellings follows the loader's rule (equal: fine; an isolation key that
// differs throws, naming the file and both keys, before anything from that file
// is filled; elsewhere the canonical line wins, with one warning per file).
// Earlier files still fill first.
// Returns the Set of INTERNAL keys it filled (config.js fills FILE_ENV, which
// only RAW_FLAG_ENV below reads; nothing reaches process.env). `asWritten`,
// when given, also gets each filled key in the spelling(s) its file wrote: the
// loader's file layer.
export function loadLocalEnvFiles(files, env, log = console, asWritten = null) {
  const filled = new Set();
  for (const file of files) {
    let content;
    try {
      content = fsSync.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        log.warn(`Unable to read ${path.basename(file)}:`, error.message);
      }
      continue;
    }

    // internal key -> { names, canonicalValue, internalValue }, in first-line order.
    // Each line parses with config/load.js parseEnvText (phase 0 increment 0.13's
    // quoting and comment rules).
    const entries = new Map();
    for (const [key, value] of parseEnvText(content)) {
      const names = envAliasNames(key);
      let entry = entries.get(names.internal);
      if (!entry) entries.set(names.internal, (entry = { names }));
      const slot = key === names.canonical ? "canonicalValue" : "internalValue";
      if (entry[slot] === undefined) entry[slot] = value;
    }

    const differing = [...entries.values()]
      .filter((e) => e.canonicalValue !== undefined && e.internalValue !== undefined && e.canonicalValue !== e.internalValue)
      .map((e) => e.names.suffix);
    const { fatal, overridden } = splitAliasConflicts(differing);
    if (fatal.length) {
      throw new Error(
        `[config] ${path.basename(file)} sets two different spellings of an isolation key (keep one): ${fatal.join(", ")}`,
      );
    }
    if (overridden.length) {
      log.warn(`[config] ${path.basename(file)}: the canonical spelling wins over a different legacy value: ${overridden.join(", ")}`);
    }

    for (const [internal, entry] of entries) {
      if (env[internal] != null || (entry.names.canonical && env[entry.names.canonical] != null)) continue;
      env[internal] = entry.canonicalValue ?? entry.internalValue;
      filled.add(internal);
      if (asWritten && entry.canonicalValue !== undefined) asWritten[entry.names.canonical] = entry.canonicalValue;
      if (asWritten && entry.internalValue !== undefined) asWritten[internal] = entry.internalValue;
    }
  }
  return filled;
}

// THE point of this module: load the env files as a module-evaluation side effect,
// before any other server.js import evaluates. Every env file is parsed with
// 1.1's per-file spelling rules (earlier files win) into FILE_ENV, under the
// internal spellings, and into FILE_LAYER, as written: the loader resolves
// FILE_LAYER below. Neither ever reaches process.env (2.12).
const FILE_ENV = {};
const FILE_LAYER = {};
loadLocalEnvFiles(ENV_FILES, FILE_ENV, console, FILE_LAYER);
// The loader's first pass, with no mode yet (a row limited to some instance
// modes reads no file here): the instance's identity below (the port, the
// state dir, the mode) comes from it. Diagnostics come from the final pass.
const PRE_ENV = envView(SCHEMA, resolveConfig({ processEnv: PROCESS_LAYER, fileEnv: FILE_LAYER, settings: {}, schema: SCHEMA }));

// --- Instance keys (phase 1 increment 1.3) --------------------------------------
// The keys that describe THIS instance (its mode, its service label, its
// default project dir) are read ONCE, here, into a frozen snapshot. MODE comes
// from the process layer only (2.3b: it is shell-env only, so an env file's
// MODE is a file-forbidden diagnostic and never counts);
// SERVICE_LABEL (1.5) and DEFAULT_PROJECT_DIR (1.6) from the shell or an env
// file (the loader's first pass: process > file). Then both spellings leave
// process.env (an env file's never enters it), before any other module
// evaluates or anything spawns: no spawned child (childEnv's spawning purposes
// strip every prefixed name; an execFile that inherits process.env implicitly)
// can inherit a key that describes this instance and so claim to be it.
// rawEnv() keeps them: childEnv's `self` purpose (the Restart preflight's
// checks) must resolve config as this server does.
// Consumers read INSTANCE_ENV, never process.env.
export const INSTANCE_ENV = Object.freeze({
  MODE: launchedText(RAW_ENV, "MODE"),
  SERVICE_LABEL: PRE_ENV.REPORT_VIEWER_SERVICE_LABEL,
  DEFAULT_PROJECT_DIR: PRE_ENV.REPORT_VIEWER_DEFAULT_PROJECT_DIR,
});
// Both spellings of each instance key.
export function instanceEnvSpellings(keys = Object.keys(INSTANCE_ENV)) {
  return keys.flatMap((key) => [LEGACY_ENV_PREFIX + key, CANONICAL_ENV_PREFIX + key]);
}
// Deletes both spellings of each instance key from `env`.
export function dropInstanceEnvKeys(env, keys = Object.keys(INSTANCE_ENV)) {
  for (const name of instanceEnvSpellings(keys)) delete env[name];
}
scrubProcessEnv(instanceEnvSpellings());

// The launchd label the service scripts and the Restart button manage (phase 1
// increment 1.5): SCRIPTORIUM_SERVICE_LABEL, else local.scriptorium. A value
// launchctl and a plist file name can't both carry is a warning and the default.
export const DEFAULT_SERVICE_LABEL = "local.scriptorium";
export function parseServiceLabel(raw, warn = (message) => CONFIG_LOG.rawWarn(message)) {
  const value = String(raw ?? "").trim();
  if (!value) return DEFAULT_SERVICE_LABEL;
  if (/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(value)) return value;
  warn(`[config] SCRIPTORIUM_SERVICE_LABEL ${JSON.stringify(value.slice(0, 80))} is not a launchd label (letters, digits, "." and "-"); using ${DEFAULT_SERVICE_LABEL}`);
  return DEFAULT_SERVICE_LABEL;
}
export const SERVICE_LABEL = parseServiceLabel(INSTANCE_ENV.SERVICE_LABEL);

// --- The child-process env (phase 2 increment 2.4a) -----------------------------
// Every spawn that passes an env builds it with config/child-env.js childEnv(
// overrides, {purpose}): the env as launched (rawEnv(), above: no credential, no
// env-file value) minus every app-owned row, every REPORT_VIEWER_*/SCRIPTORIUM_*
// name and (under `npm start`) npm's lifecycle env, plus terminal.passEnv, the
// purpose's passTo rows and the caller's overrides. The env-file layer is
// installed there below, once the loader has resolved it.

// The leak-monitor safety gate, pure so its default arm is unit-testable
// (probe-runaway-kill forces REPORT_VIEWER_LEAK_SWEEP=1 and so only ever exercises
// the "1" arm). "0" forces off; "1" forces on; otherwise `defaultOn`
// (LEAK_SWEEP_DEFAULT below: the primary instance) — which is what stops a
// dev/probe server from carding or killing the live server's daemons
// (docs/agents/process-hygiene.md: "default-on only for the primary instance").
export function leakSweepEnabled(leakSweepEnv, defaultOn) {
  return leakSweepEnv !== "0" && (leakSweepEnv === "1" || defaultOn === true);
}
// The sweep's default (phase 1 increment 1.3): on iff primary, explicit or
// (since 2.11, when an unset MODE follows the checkout) inferred; with MODE
// invalid, the legacy arm: on iff the default state dir. A bare boot in a
// linked worktree is dev, so its sweep stays off.
export function leakSweepDefault({ mode, source, isDefaultStateDir }) {
  return source === "invalid" ? isDefaultStateDir === true : mode === "primary";
}

// --- Foundation constants (moved from server.js in the 2026-09 refactor) -------
// Paths/flags/trust-wall values read before the old server.js:963 env load. They
// live here so the extracted modules import them from one place instead of
// receiving a dozen DI params or reaching into a 23k-line server.js. `__dirname`
// became ROOT_DIR (the checkout root, REPO_ROOT). NOTE: assertPathAllowed, resolveWorkspaceHomeDir and
// NOTIF_DND_POLICY_EPOCH stay in server.js (the wall, not config; a per-boot
// identity that would drag node:crypto in for nothing).

export const PORT = Number(PRE_ENV.PORT || 3777);
// Where pickers and new terminals start, the repo ticket worktrees are looked up
// in and a file root (phase 1 increment 1.6): SCRIPTORIUM_DEFAULT_PROJECT_DIR,
// else the home dir. DEFAULT_PROJECT_DIR_SET says the owner named one.
export const DEFAULT_PROJECT_DIR_SET = Boolean(INSTANCE_ENV.DEFAULT_PROJECT_DIR);
export const DEFAULT_PROJECT_DIR = DEFAULT_PROJECT_DIR_SET ? path.resolve(INSTANCE_ENV.DEFAULT_PROJECT_DIR) : os.homedir();
// --- The state dir (phase 1 increment 1.4) ---------------------------------------
// resolveDefaultStateDir (config/paths.js, re-exported here) picks where a boot
// that names no SCRIPTORIUM_STATE_DIR keeps its state: the checkout's `.logs`
// when it already holds state or is a linked worktree, else the per-user dir.
// No mkdir here: the lock creates the dir.
export { resolveDefaultStateDir };
const DEFAULT_STATE = resolveDefaultStateDir({
  rootDir: ROOT_DIR,
  platform: process.platform,
  home: os.homedir(),
  env: PRE_ENV,
  readdir: (dir) => fsSync.readdirSync(dir),
  isFile: (file) => fsSync.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
});
export const DEFAULT_STATE_DIR = DEFAULT_STATE.dir;
const STATE_DIR_ENV = PRE_ENV.REPORT_VIEWER_STATE_DIR;
export const STATE_DIR = path.resolve(STATE_DIR_ENV || DEFAULT_STATE_DIR);
// env | legacy-state | worktree | default (the boot line names it).
export const STATE_DIR_REASON = STATE_DIR_ENV ? "env" : DEFAULT_STATE.reason;
export const IS_DEFAULT_STATE_DIR = STATE_DIR === DEFAULT_STATE_DIR;
// How long a boot waits for a live instance lock's holder to exit (a
// `launchctl kickstart -k` overlap) before refusing: SCRIPTORIUM_LOCK_WAIT_MS, a
// whole number of ms (default 15000; probes pin 0, so a held lock refuses at
// once). Anything else keeps the default.
export const DEFAULT_LOCK_WAIT_MS = 15000;
export function parseLockWaitMs(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^\d+$/.test(text) ? Number(text) : DEFAULT_LOCK_WAIT_MS;
}
export const LOCK_WAIT_MS = parseLockWaitMs(PRE_ENV.REPORT_VIEWER_LOCK_WAIT_MS);
// The boot line (server.js, once the lock is held): `[boot] state dir=<d>
// (<reason>) env files=<the env files present, or none>`.
export function stateDirLogLine({ dir = STATE_DIR, reason = STATE_DIR_REASON, envFiles = ENV_FILES, exists = fsSync.existsSync } = {}) {
  const present = envFiles.filter((file) => exists(file));
  return `[boot] state dir=${dir} (${reason}) env files=${present.length ? present.join(",") : "none"}`;
}

// --- Instance mode (phase 1 increment 1.3; structural since phase 2 increment 2.11) ---
// primary | dev | probe. Only the primary instance reaches live state: its env
// files' credential and integration lines, real upstreams (the upstream guard
// below), the =1 host side effects, the leak sweep by default, the Requests
// console's Restart and boot reconcile. SCRIPTORIUM_MODE (dev.sh pins dev,
// probe-lib probe) says which; unset (or "") it follows the checkout: a linked
// git worktree (ROOT_DIR/.git is a file) is dev, anything else primary. A bare
// `PORT=4000 node server.js` in the root checkout is therefore primary on the
// root's state dir, and Phase 1's instance lock refuses it while the live
// server holds server.lock. Any other value runs as dev with source "invalid"
// and one warning: fail closed (never primary by accident) without
// crash-looping under KeepAlive. MODE is shell-env only: the checkout's
// .env.local is symlinked into every worktree and read by every probe, so a
// line there would make each boot the primary. `fromEnvFile` stays as a guard
// for a caller that passes a file's value: `primary` from it fails closed, a
// file's dev or probe stands. `reason` is stable across boots (/api/config
// serves it) and names a key, never a free-form value. Pure (`gitIsFile` is the
// injected fact): probe-config-schema pins the table.
// SCRIPTORIUM_TEST_ASSUME_CLONE=1 (a test row, shell only) reads the checkout
// as a plain clone: probes run inside worktrees and still need an unset-MODE
// primary.
export const INSTANCE_MODES = Object.freeze(["primary", "dev", "probe"]);
export function resolveInstanceMode({ modeEnv, rootDir, gitIsFile, fromEnvFile = false } = {}) {
  if (modeEnv === undefined || modeEnv === null || modeEnv === "") {
    const worktree = typeof gitIsFile === "function" && typeof rootDir === "string" && gitIsFile(path.join(rootDir, ".git")) === true;
    return worktree
      ? { mode: "dev", source: "inferred", reason: "SCRIPTORIUM_MODE unset, a linked git worktree", warning: null }
      : { mode: "primary", source: "inferred", reason: "SCRIPTORIUM_MODE unset, not a linked git worktree", warning: null };
  }
  const invalid = (reason) => ({
    mode: "dev",
    source: "invalid",
    reason,
    warning: `[config] ${reason}: this instance runs as dev (not primary). Correct it in the service env ` +
      "(the launchd plist or the shell, never .env.local).",
  });
  if (modeEnv === "primary" && fromEnvFile === true) return invalid("SCRIPTORIUM_MODE=primary is set in an env file");
  if (INSTANCE_MODES.includes(modeEnv)) {
    return { mode: modeEnv, source: "env", reason: `SCRIPTORIUM_MODE=${modeEnv}`, warning: null };
  }
  return invalid("SCRIPTORIUM_MODE is not primary, dev or probe");
}
const ASSUME_CLONE = PRE_ENV.REPORT_VIEWER_TEST_ASSUME_CLONE === "1";
const INSTANCE = resolveInstanceMode({
  modeEnv: INSTANCE_ENV.MODE,
  rootDir: ROOT_DIR,
  gitIsFile: ASSUME_CLONE ? () => false : (file) => fsSync.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
});
if (INSTANCE.warning) CONFIG_LOG.rawWarn(INSTANCE.warning);
export const INSTANCE_MODE = INSTANCE.mode;
export const INSTANCE_MODE_SOURCE = INSTANCE.source;
export const INSTANCE_MODE_REASON = INSTANCE.reason;
export const IS_PRIMARY_INSTANCE = INSTANCE_MODE === "primary";

// --- The resolved config (phase 2 increment 2.3b) ---------------------------------
// The loader's final pass, now that the mode is known: process > file > default
// per config/schema.js row, typed, with value-free diagnostics (server.js logs
// them after the import check and cards the file-sourced ones). ENV is the
// result as canonical env strings (config/load.js envView): every constant below
// is computed from it, so a value the grammar refuses, a shell-only name in an
// env file or an unknown spelling never reaches one.
// Credentials resolve here only for their diagnostics: neither readRow() nor ENV
// carries one (SECRETS serves them).
// The settings layer (2.9b) is settings.json as this load finds it, read-only
// (SETTINGS.bootLayer below): a setting applies to every constant here when no
// env line decides its row, from the restart after a PATCH (restartRequired).
// The credential-backed integrations' enabled rows are left out of it: their
// gates read live() at call time. A missing or corrupt file is {}: the
// creation commitBoot writes resolves every other row as the env alone does.

// --- The settings store (config/settings.js, phase 2 increments 2.9a and 2.9b) ---
// STATE_DIR/settings.json, read lazily and read-only like secrets.json: building
// it reads and writes nothing, and bootLayer() only reads. server.js calls
// SETTINGS.commitBoot() once, after config.js's commitBoot and its live-Slack
// wall (a walled Slack token reads unconfigured), to create a missing file:
// adopt-current when workspaces.json existed when SETTINGS was built here,
// else first-run. Built before RESOLVED, whose settings layer it supplies;
// `configured` (SECRETS) and `rawEnv` (RAW_FLAG_ENV) are only called from its
// creation, after this module has loaded.
export const SETTINGS = createSettingsStore({
  file: path.join(STATE_DIR, "settings.json"),
  schema: SCHEMA,
  workspacesFile: path.join(STATE_DIR, "workspaces.json"),
  resolveWith: (settings) => resolveConfig({
    processEnv: PROCESS_LAYER, fileEnv: FILE_LAYER, settings, schema: SCHEMA, mode: INSTANCE_MODE, preset: BUDGETS.preset,
  }),
  configured: (id) => integrationConfigured(id),
  rawEnv: (name) => RAW_FLAG_ENV[name],
  envFiles: ENV_FILES,
  budgets: () => BUDGETS,
});
// --- The budget preset (config/budgets.js, phase 5 increment 5.13, D16) ---------
// Which default each budget row resolves to: `default` (a new install's smaller
// budgets) or `legacy` (each row's legacyDefault: every install from before
// 5.13 keeps its old ones). Resolved once, here, read-only, from settings.json's
// budgets.preset, else from the state dir as this boot found it (before the
// lock or a store wrote anything): settings.json or state files there, a dir
// that cannot be listed, or the checkout's own .logs, mean legacy.
// SETTINGS.commitBoot (server.js, after the import check) records it in
// settings.json when missing; server.js logs it as the `budgets` boot mark
// (`[boot] budgets t+<n>ms wall=<ms> preset=<p> rule=<r> transcriptTailBytes=<n>`).
export const BUDGETS = Object.freeze(resolveBudgetPreset({
  settings: SETTINGS.bootLayer(),
  settingsExists: SETTINGS.fileStatus() !== "missing",
  listing: stateDirListing(STATE_DIR, { readdir: (dir) => fsSync.readdirSync(dir) }),
  isLegacyStateDir: STATE_DIR === path.join(ROOT_DIR, ".logs"),
}));
const RESOLVED = resolveConfig({
  processEnv: PROCESS_LAYER, fileEnv: FILE_LAYER, settings: SETTINGS.bootLayer(), schema: SCHEMA, mode: INSTANCE_MODE,
  preset: BUDGETS.preset,
});
const withoutCredentials = (table) => Object.fromEntries(Object.entries(table).filter(([key]) => !CREDENTIAL_KEYS.has(key)));
installResolved(withoutCredentials(RESOLVED.values), {
  sources: withoutCredentials(RESOLVED.sources), spellings: withoutCredentials(RESOLVED.spellings),
});
// A name terminal.passEnv may not keep (a credential or an instance name) is
// skipped by childEnv and reported here.
export const CONFIG_DIAGNOSTICS = Object.freeze([
  ...RESOLVED.diagnostics,
  ...passEnvDiagnostics(RESOLVED.values["terminal.passEnv"], {
    env: RESOLVED.spellings["terminal.passEnv"]?.name ?? null, source: RESOLVED.sources["terminal.passEnv"],
  }),
]);
installChildEnvLayers({ fileEnv: FILE_LAYER });
const ENV = envView(SCHEMA.filter((row) => !CREDENTIAL_KEYS.has(row.key)), RESOLVED);

// The SecretStore (config/secrets.js, phase 2 increment 2.6a), built from the
// layers captured above: the launched env, the env files (the primary only, by
// the credential rows' fileModes) and, read lazily and read-only,
// STATE_DIR/secrets.json. Building it writes and reads nothing; server.js calls
// commitBoot() once, after its instance lock, for the quarantine, the one-time
// import and the `[secrets] sources` line. A linked worktree (its `.git` is a
// file) never imports into a state dir inside itself: its bare boot is dev
// since 2.11, but an explicit SCRIPTORIUM_MODE=primary there would copy the
// owner's .env.local credentials in.
export const SECRETS = createSecretStore({
  file: path.join(STATE_DIR, "secrets.json"),
  schema: SCHEMA,
  processEnv: PROCESS_LAYER,
  fileEnv: FILE_LAYER,
  mode: INSTANCE_MODE,
  stateDir: STATE_DIR,
  envFiles: ENV_FILES,
  worktreeRoot: fsSync.statSync(path.join(ROOT_DIR, ".git"), { throwIfNoEntry: false })?.isFile() ? ROOT_DIR : null,
});
// The boot line (server.js, after the import check): `[boot] instance
// mode=<m> source=<s> port=<p>`. An info line, not a boot-timing mark.
export function instanceModeLogLine({ mode = INSTANCE_MODE, source = INSTANCE_MODE_SOURCE, port = PORT } = {}) {
  return `[boot] instance mode=${mode} source=${source} port=${port}`;
}
// --- The upstream guard (phase 2 increment 2.11) -----------------------------------
// May this instance send a request (and the credential with it) to `url`? The
// primary: always. A dev instance: only with the shell-env-only
// SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 (dev.sh's DEV_SLACK_SOCKET=1 sets it: a
// deliberate competing connection), else loopback only. A probe: loopback only,
// whatever its env. Loopback is an http(s) or ws(s) URL on 127.0.0.1, localhost
// or [::1] with no userinfo or fragment; anything else, unset included (an
// integration's default upstream), is not. It covers each integration's
// upstream: the Slack REST base, Socket Mode open URL and socket, events relay
// and MCP endpoint; Linear's GraphQL URL; the Gmail and Calendar bases; the
// Anthropic cost base. server.js suppresses a refused integration's held keys
// at boot and its Connect answers 403 upstream-refused. The rule is
// config/upstream.js's (pure: probe-config-schema pins the table), bound here
// to this boot's mode.
export const DEV_ALLOW_UPSTREAM = readRow("instance.devAllowUpstream") === true;
export { isLoopbackUrl };
export function upstreamAllowed(url, { mode = INSTANCE_MODE, devAllowUpstream = DEV_ALLOW_UPSTREAM } = {}) {
  return upstreamAllowedFor(url, { mode, devAllowUpstream });
}
// The fix a refusal names: none for a probe (it ignores the opt-in).
function upstreamFix(mode) {
  return mode === "probe"
    ? "A probe instance only reaches loopback fakes."
    : "If this is your main server, set SCRIPTORIUM_MODE=primary in its service env (the launchd plist or the " +
      "shell, never .env.local); on a dev instance, set SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 in the shell and Connect in that instance.";
}
// The one boot warning per integration whose upstream the guard refused: what
// it disabled, why (the mode and its reason, never a value or URL) and the fix.
export function upstreamRefusedWarning(integration, what, { mode = INSTANCE_MODE, reason = INSTANCE_MODE_REASON } = {}) {
  return `${integration} ${what.join(" and ")} disabled for isolated state (this instance is ${mode}: ${reason}). ` +
    upstreamFix(mode);
}
// A Connect's 403 message when the guard refuses its upstream (code
// upstream-refused): `what` ("Slack Connect", "Linear Connect", ...), with the
// boot warning's mode, reason and fix.
export function upstreamRefusal(what, { mode = INSTANCE_MODE, reason = INSTANCE_MODE_REASON } = {}) {
  return `${what} is disabled for isolated state (this instance is ${mode}: ${reason}). ${upstreamFix(mode)}`;
}

// --- Default-off integrations and host side effects (phase 0 increment 0.8) ----
// A flag that reaches state outside this app (another app's store or window,
// an account, the Keychain, an outbound read, other processes, the Mac's
// sleep) is `=1` opt-in on EVERY instance: `{}` is off, the live one included
// (the owner's launchd plist carries the =1 lines). The live-instance check
// (IS_PRIMARY_INSTANCE: SCRIPTORIUM_MODE=primary, or with MODE unset a
// checkout that is not a linked worktree) is a one-way OFF wall: it may add a
// requirement, never turn a flag on. An isolated instance's =1 also needs its
// probe seam (a fixture, a fake binary, a loopback URL); a host side effect
// (the desktop opens, the sleep inhibitor) has no isolated arm at all. Each
// rule is a pure function of (env, liveInstance, injected facts) and
// probe-config-env pins every truth table. `env` is the loader's view (ENV):
// SCRIPTORIUM_X and REPORT_VIEWER_X both land under REPORT_VIEWER_X. Here: Linear's desktop open,
// Reviews and the usage reads (WhatsApp's, WeChat's and the Slack and Notion
// desktop opens are their plugins' manifests since phase 3 increments 3.6, 3.7,
// 3.20b and 3.8); further down, the leak kill, the sleep inhibitor and ticket
// worktrees (cswap routing's and window descriptions' are their plugins'
// manifest guards since 3.18 and 3.14).
// (The Cursor hooks rule lives in cursor-hooks.js, which scripts load without
// this module.)
//
// (A Slack link's `open slack://…` is the slack plugin's desktopOpen feature
// since phase 3 increment 3.20b, a Notion page link's `open notion://…` the
// notion plugin's since 3.8, and a linear.app link's `open linear://…` the
// linear plugin's desktopOpen feature since 3.11: their manifest guards and
// server/index.js keep these rules.)
// The Linear workspace slug the links pin (phase 1 increment 1.6); unset, the
// server learns its org's urlKey from the API (server.js linearWorkspaceSlug).
export const LINEAR_WORKSPACE = ENV.LINEAR_WORKSPACE || "";

// (Reviews' enable rule and paths are the pr-reviews plugin's since phase 3
// increment 3.15: its manifest guard is the old prReviewsEnabled wall and
// server/index.js reads the rows.)
// A suffix the Reviews page strips from GitHub logins (an org's managed-user
// suffix); served as /api/config.githubLoginSuffix, default none (phase 1 1.6).
export const GITHUB_LOGIN_SUFFIX = ENV.REPORT_VIEWER_GITHUB_LOGIN_SUFFIX || "";

// The usage widget's account reads are the usage plugin's features since 3.9
// (plugins/usage/manifest.js holds their guards: the old claudeUsageEnabled,
// cursorUsageEnabled and codexLiveUsageEnabled rules).

// Codex defaults (phase 0 increment 0.7c): the app no longer forces one user's
// Codex preferences on everyone. Unset, the user's own Codex config wins.
// - REPORT_VIEWER_CODEX_EFFORT (e.g. ultra): the model_reasoning_effort the
//   terminal wrapper and the Reviews settings read pin.
// - REPORT_VIEWER_CODEX_LEGACY_OVERRIDES=1: the wrapper also renders
//   tui.status_line, tui.terminal_title=[] and notify=[].
// - REPORT_VIEWER_CODEX_MODEL: --model for the app-internal runs (Ask Slack,
//   window descriptions); unset, the CLI's built-in default.
// The owner's plist pins all three; bootProbeServer blanks them.
export function codexDefaults(env) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  return {
    effort: text(env.REPORT_VIEWER_CODEX_EFFORT) || null,
    legacyOverrides: env.REPORT_VIEWER_CODEX_LEGACY_OVERRIDES === "1",
    model: text(env.REPORT_VIEWER_CODEX_MODEL) || null,
  };
}
export const CODEX_DEFAULTS = Object.freeze(codexDefaults(ENV));

// Workspaces (server-authoritative, design docs/designs/WORKSPACES-DESIGN.md). The store +
// transport + FE projection are unconditional (the REPORT_VIEWER_WORKSPACES kill
// switch was removed 2026-09 — it had gated only a since-deleted legacy path).
// The root new workspace dirs and home folders go under (phase 0 increment
// 0.12): REPORT_VIEWER_WORKSPACES_DIR (the owner's plist pins ~/src/workspaces),
// else defaultWorkspacesRoot. A state dir OUTSIDE the checkout (a probe's temp
// dir, Phase 1's new installs) holds them; one inside it (the default
// <checkout>/.logs) would put agent cwds inside the app's git repo, where they
// would load its CLAUDE.md and run git against it, so those fall back to
// ~/scriptorium-workspaces. The inside test compares canonical forms (ROOT_DIR
// is already a realpath; a state dir reached through a symlink is not), while
// the root it returns keeps the lexical state dir.
export function defaultWorkspacesRoot({ stateDir, rootDir, home, canonical = path.resolve }) {
  const fromRoot = path.relative(canonical(rootDir), canonical(stateDir));
  const insideCheckout = fromRoot !== ".." && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot);
  return insideCheckout ? path.join(home, "scriptorium-workspaces") : path.join(stateDir, "workspaces");
}

// Read-only realpath of `abs`, or of its nearest existing ancestor with the
// missing tail re-joined (a dir that is created later still gets its /private
// form on macOS). Any other failure (a loop, no permission) answers the
// lexical path; it never throws and never creates anything, so it is safe at
// load. server.js's file wall takes its root forms through it too.
export function realpathNearestSync(abs) {
  const resolved = path.resolve(abs);
  const tail = [];
  let probe = resolved;
  for (;;) {
    try {
      return path.join(fsSync.realpathSync(probe), ...tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return resolved;
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

export const WORKSPACES_ROOT = path.resolve(
  ENV.REPORT_VIEWER_WORKSPACES_DIR ||
    defaultWorkspacesRoot({ stateDir: STATE_DIR, rootDir: ROOT_DIR, home: os.homedir(), canonical: realpathNearestSync }),
);

// Allowed roots for arbitrary file access (workspace `file` items can reference
// any path the user owns). Defaults to $HOME + DEFAULT_PROJECT_DIR when one is
// set and exists + WORKSPACES_ROOT (so a workspaces root outside $HOME, e.g. a
// probe's, passes the wall);
// override with a path.delimiter-separated REPORT_VIEWER_FILE_ROOTS. Every file ref
// resolves through assertPathAllowed() — anything outside the set is 403. This
// wall is load-bearing: the server reads files on behalf of the
// (unauthenticated) FE, and we bind loopback-only, so the roots set bounds what
// could ever be exfiltrated.
export const FILE_ROOTS = (
  ENV.REPORT_VIEWER_FILE_ROOTS
    ? ENV.REPORT_VIEWER_FILE_ROOTS.split(path.delimiter)
    : [os.homedir(), ...(DEFAULT_PROJECT_DIR_SET && fsSync.existsSync(DEFAULT_PROJECT_DIR) ? [DEFAULT_PROJECT_DIR] : []), WORKSPACES_ROOT]
)
  .filter(Boolean)
  .map((p) => path.resolve(p));

// Per-ticket report dirs the auto-open watcher scans: only REPORTS_DIR names
// one (the owner's plist pins ~/src/reports); unset or "" means no root and
// no watcher (phase 0 increment 0.12, D2). REPORT_VIEWER_REPORTS_WATCH=0 still
// turns a configured watcher off. Since phase 3 increment 3.13 the switch is
// the report-watcher plugin's (its REPORTS_DIR alias, settingsKey and guard);
// nothing reads `watch` now, which states only the env rule: settings.json
// differs (an env REPORTS_DIR beats a stored false, and a root only settings
// names needs a stored true; docs/agents/workspaces.md).
export function reportsConfig(env) {
  const root = env.REPORTS_DIR ? path.resolve(env.REPORTS_DIR) : null;
  return { root, watch: root !== null && env.REPORT_VIEWER_REPORTS_WATCH !== "0" };
}
export const REPORTS_ROOT = reportsConfig(ENV).root;
export const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
export const WORKSPACES_REGISTRY_PATH = path.join(STATE_DIR, "workspaces.json");

// --- Integrations and the settings store's helpers (2.9a) -------------------------
// SETTINGS itself is built above, before RESOLVED.

// The Gmail and Calendar OAuth scopes (one Google consent grants both): the
// Gmail routes request them, and a refresh token whose scope lacks the
// calendar one leaves Calendar unconfigured.
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

// The credential each credential-backed integration's status names (Gmail and
// Calendar share the refresh token; integrationConfigured reads all three).
export const INTEGRATION_CREDENTIAL_KEYS = Object.freeze({
  slack: "slack.userToken",
  linear: "linear.apiKey",
  gmail: "google.refreshToken",
  gcal: "google.refreshToken",
});

// Does the credential behind `id` resolve (SecretStore source not none and not
// suppressed)? Gmail needs its client and a refresh token; Calendar also needs
// that token to carry GCAL_SCOPE. Any other id: false.
export function integrationConfigured(id) {
  const ok = (key) => !["none", "suppressed"].includes(SECRETS.source(key));
  const google = () => ok("google.clientId") && ok("google.clientSecret") && ok("google.refreshToken");
  switch (id) {
    case "slack":
      return ok("slack.userToken");
    case "linear":
      return ok("linear.apiKey");
    case "gmail":
      return google();
    case "gcal":
      return google() && String(SECRETS.meta("google.refreshToken")?.scope || "").split(/\s+/).includes(GCAL_SCOPE);
    default:
      return false;
  }
}

// The raw strings the RAW_RULE_ROWS readers see (CURSOR_HOOKS since 2.9b): the
// shell's (either spelling), else an env file's line unless the loader refused
// it (a row closed to env files in this mode, an invalid value), as process.env
// held them before 2.12 deleted the fold and the env-file fill. Adopt-current
// stores what that flag does today (CURSOR_HOOKS=yes is off). SETTINGS (above)
// reads it only from its creation, after this module has loaded.
const FILE_INVALID = new Set(
  RESOLVED.diagnostics.filter((d) => d.source === "file" && d.code === "invalid").map((d) => envAliasNames(d.env).internal),
);
function rawFlagText(key, name) {
  const shell = launchedText(PROCESS_LAYER, name);
  if (shell != null) return shell;
  const row = SCHEMA.find((candidate) => candidate.key === key);
  const fileOpen = row.sources.includes("file") && (!Array.isArray(row.fileModes) || row.fileModes.includes(INSTANCE_MODE));
  const internal = LEGACY_ENV_PREFIX + name;
  return fileOpen && !FILE_INVALID.has(internal) ? FILE_ENV[internal] : undefined;
}
const RAW_FLAG_ENV = Object.freeze(
  Object.fromEntries(Object.entries(RAW_RULE_ROWS).map(([key, { name }]) => [name, rawFlagText(key, name)])),
);
// cursor-hooks.js's opt-in reads CURSOR_HOOKS through it (config/env.js readRawFlag).
installRawFlags(RAW_FLAG_ENV);

// The live value of an input row (the plan's config.live): process > file >
// settings.json's current value > default, at call time. server.js's
// integration gates (2.9b) read it for the credential-backed four.
export function live(key) {
  return SETTINGS.live(key);
}
// Raw copies of older-version state files, taken before a migration
// (state-files.js loadStateFile). Created on the first backup, never at load.
export const STATE_BACKUP_DIR = path.join(STATE_DIR, "backups");
export const TERMINAL_REGISTRY_PATH = path.join(STATE_DIR, "terminals.json");
export const TERMINAL_TRANSCRIPT_DIR = path.join(STATE_DIR, "transcripts");
// Where a legacy dtach session's master named its socket (phase 4 4.13/4.14:
// dtach hosting was removed). Read only by terminal-host.js's liveness check: a
// master that still runs keeps its terminal read-only, a dead one migrates to
// ptyhost. A wrong path would read as "dead" and respawn a second shell over a
// live master, so it stays the old <state>/dtach.
export const LEGACY_DTACH_SOCKET_DIR = path.join(STATE_DIR, "dtach");
// Every terminal is hosted by a detached per-terminal node daemon (ptyhost.js).
export const PTYHOST_DIR = path.join(STATE_DIR, "ptyhost");
// Where the daemons' unix sockets are named. macOS caps sun_path at 104 bytes
// (Node's listen gives EINVAL from 105 on, the NUL included), so a socket path
// may be at most 103 bytes; ptyhost.js refuses a longer --sock with exit 12.
// When `<ptyhostDir>/<13-char id>.sock` fits, the sockets live there, exactly
// as before (the owner's ~65-byte live path: running daemons are untouched).
// Otherwise (a deep clone, a probe's /var/folders temp dir) they are named
// through a short alias, `/tmp/ptysock-<uid>-<sha256(stateDir) first 12
// hex>/ptyhost`, a symlink to ptyhostDir (terminal-host.js ensureSockAlias): the
// bind follows the link, so the socket inode still lands in the state dir. A
// pure function of the state dir, so an install never switches forms. The
// prefix is deliberately not `rv-`: leak-monitor's Clean up treats `rv-` temp
// dirs as probe residue.
export const PTYHOST_SOCK_PATH_MAX_BYTES = 103;
export function ptyhostSockDir(ptyhostDir, { uid, stateDir }) {
  const longest = path.join(ptyhostDir, `${"x".repeat(13)}.sock`);
  if (Buffer.byteLength(longest) <= PTYHOST_SOCK_PATH_MAX_BYTES) return ptyhostDir;
  const hash = createHash("sha256").update(String(stateDir)).digest("hex").slice(0, 12);
  return path.join("/tmp", `ptysock-${uid}-${hash}`, "ptyhost");
}
export const PTYHOST_SOCK_DIR = ptyhostSockDir(PTYHOST_DIR, {
  uid: typeof process.getuid === "function" ? process.getuid() : 0,
  stateDir: STATE_DIR,
});
export const PTYHOST_BIN = path.join(ROOT_DIR, "ptyhost.js");
// The transcript tail cap kept for replay (terminal.transcriptTailBytes; trimmed
// at 1.5x): the server's own trims and reads, the parked-mirror bound, and each
// new ptyhost daemon's --tail-bytes (transcript-lib.js reads no env). Unset: 10
// MiB, or under the legacy budget preset 30 MiB (BUDGETS above, 5.13).
export const TRANSCRIPT_TAIL_BYTES = readRow("terminal.transcriptTailBytes");
// probe-ptyhost's seam: new daemons use the pre-queue input writer (argv).
export const PTYHOST_TEST_LEGACY_INPUT_WRITER = readRow("ptyhost.testLegacyInputWriter") === true;
export const PTYHOST_BUFFER_BYTES =
  Number(ENV.REPORT_VIEWER_PTYHOST_BUFFER_BYTES) || 8 * 1024 * 1024;
export const PTYHOST_HANDSHAKE_IDLE_MS = Math.max(
  50,
  Number(ENV.REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS) || 5000,
);
export const PTYHOST_PENDING_INPUT_BYTES = Math.max(
  64 * 1024,
  Number(ENV.REPORT_VIEWER_PTYHOST_PENDING_INPUT_BYTES) || 1024 * 1024,
);
// A deploy may re-adopt dozens of live daemons, each with a tail-sized HISTORY;
// bound the simultaneous handshakes so boot never materializes every replay at once.
export const PTYHOST_RESTORE_ATTACH_CONCURRENCY = Math.max(
  1,
  Math.min(16, Number(ENV.REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY) || 4),
);
// Item 10: dead/exited/version-blocked mirrors stay unseeded until a viewer or a
// decision read needs them. =0 seeds every restored mirror at boot and disables
// the background parse bound (pre-item-10 behavior).
export const MIRROR_LAZY_SEED = ENV.REPORT_VIEWER_LAZY_SEED !== "0";
// Concurrent BACKGROUND mirror parses (pool HISTORY splices; eager dtach seeds
// and decision reads count but never wait). Demand parses never wait and pause
// new grants. 0 = unbounded.
export const MIRROR_SEED_CONCURRENCY =
  ENV.REPORT_VIEWER_MIRROR_SEED_CONCURRENCY === "0"
    ? 0
    : Math.max(1, Math.min(16, Number(ENV.REPORT_VIEWER_MIRROR_SEED_CONCURRENCY) || 2));
// How long a pending-done confirmation waits for its session's HISTORY splice
// before reading "unknown" (the pre-item behavior). Derived, not a knob.
export const MIRROR_READ_WAIT_MS = Math.max(5000, PTYHOST_HANDSHAKE_IDLE_MS * 3);
// Item 10b: a viewer's first replay parses ahead of all other mirror work
// (FIFO across viewers). A mirror keeps the head for at most this long; the
// boot hold (background parked until the first viewer reconnects) is capped
// at min(1500, this). 0 = off (no parking, no boot hold, no budget hold). The
// 20s clamp keeps one tenure under the parse budget's 30s stuck watchdog.
// Any number <= 0 ("0", "0.0", " 0", "-1") is off; unset, empty or not a
// number is the default. Only the first word counts, so `0 # off` is off even
// from the shell env (the env-file loader cuts a ` #` comment itself since
// phase 0 increment 0.13). The parse is the schema row's (config/schema.js);
// probe-config-env pins the table.
export { mirrorDemandHoldMs };
export const MIRROR_DEMAND_HOLD_MS = mirrorDemandHoldMs(ENV.REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS);
export const MIRROR_DEMAND_BOOT_HOLD_MS = Math.min(1500, MIRROR_DEMAND_HOLD_MS);
// Probe seams (probe-lazy-seed): the next disk seed of this id throws; hold this
// id's splice after HISTORY (TASKS_TEST only).
export const MIRROR_TEST_SEED_THROW_ID = ENV.REPORT_VIEWER_TEST_SEED_THROW_ID || "";
export const SPLICE_TEST_HOLD_ID = ENV.REPORT_VIEWER_TEST_SPLICE_HOLD_ID || "";
export const SPLICE_TEST_HOLD_MS = Math.max(
  0,
  Number(ENV.REPORT_VIEWER_TEST_SPLICE_HOLD_MS) || 0,
);

// --- Unified notification core paths/flags (design: docs/designs/NOTIFICATIONS-DESIGN.md) ---
// Kill switch REPORT_VIEWER_NOTIF=0. Test seam REPORT_VIEWER_NOTIF_TEST=1.
export const NOTIF_ENABLED = ENV.REPORT_VIEWER_NOTIF !== "0";
export const NOTIF_TEST = ENV.REPORT_VIEWER_NOTIF_TEST === "1";
export const NOTIF_CONFIG_PATH = path.join(STATE_DIR, "notifications-config.json");
// The Calendar DND occurrence ledger's path is the google plugin's (3.10).

// Leak monitor: default-on ONLY for the primary instance (leakSweepDefault
// above: an explicit or inferred primary, or with MODE invalid the default
// state dir). REPORT_VIEWER_LEAK_SWEEP=1 forces on, =0 forces off.
export const LEAK_SWEEP_ENV = ENV.REPORT_VIEWER_LEAK_SWEEP || "";
export const LEAK_SWEEP_DEFAULT = leakSweepDefault({
  mode: INSTANCE_MODE,
  source: INSTANCE_MODE_SOURCE,
  isDefaultStateDir: IS_DEFAULT_STATE_DIR,
});
// The sweep only observes (cards) unless REPORT_VIEWER_LEAK_KILL=1, which lets
// it SIGKILL the obviously-wrong runaway tier (leak-monitor.js autoKill) on any
// instance whose sweep runs (before phase 0 increment 0.8 it killed unless =0).
export function leakKillEnabled(env) {
  return env.REPORT_VIEWER_LEAK_KILL === "1";
}
export const LEAK_KILL_ENABLED = leakKillEnabled(ENV);
// The agent sleep inhibitor (agent-activity.js): a `caffeinate` child keeps the
// Mac awake while an agent works. SCRIPTORIUM_SLEEP_INHIBITOR=1 (or ac, the
// schema's value for it) is "ac" (`caffeinate -i`, on AC power only), =display
// is "display" (the pre-0.8 `-d -i`: the display stays on too); any other value,
// and every isolated instance, is "off" (a probe or dev boot never holds the
// host awake).
export function sleepInhibitorMode(env, liveInstance) {
  if (liveInstance !== true) return "off";
  const value = env.REPORT_VIEWER_SLEEP_INHIBITOR;
  if (value === "1" || value === "ac") return "ac";
  if (value === "display") return "display";
  return "off";
}
export const SLEEP_INHIBITOR_MODE = sleepInhibitorMode(ENV, IS_PRIMARY_INSTANCE);
// Ticket worktrees' =1 is the ticket-worktrees plugin's enable alias since
// phase 3 increment 3.12 (plugins/ticket-worktrees/manifest.js).
// The English stop-text classifier (agent-activity-lib.js stopTextRequestsInput
// and stopTextIndicatesBackgroundWork): an agent Stop whose final message asks
// the user something is "waiting", one that says it is parked on background
// agents is "running". English-only. SCRIPTORIUM_AGENT_STOP_CLASSIFIER=off (an
// agent that answers in another language) reads no final text: a Stop is a
// completion unless its payload shows work, and the hooks, the screen and the
// process exit decide the rest. Unset, empty or any other value is "english"
// (phase 3 increment 3.23; config/schema.js row agents.stopClassifier, which
// warns on any other value). No isolated requirement.
export function agentStopClassifier(env) {
  return String(env.REPORT_VIEWER_AGENT_STOP_CLASSIFIER ?? "").trim().toLowerCase() === "off" ? "off" : "english";
}
export const AGENT_STOP_CLASSIFIER = agentStopClassifier(ENV);
// A resumed agent whose permission mode was never recorded (or is one its CLI
// cannot replay) resumes in bypass mode only with
// REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO=1 (the owner's plist line; the
// SCRIPTORIUM_ spelling lands there too in ENV); otherwise it resumes in ask mode
// (agent-resume.js buildAgentResumeLaunch `assumeYolo`, phase 0 increment
// 0.11). No isolated requirement. Shell env only, never .env.local.
export function agentResumeAssumeYolo(env) {
  return env.REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO === "1";
}
export const AGENT_RESUME_ASSUME_YOLO = agentResumeAssumeYolo(ENV);
// A Reviews launch runs Codex with approvals and the sandbox off
// (--dangerously-bypass-approvals-and-sandbox) only with
// REPORT_VIEWER_REVIEWS_CODEX_BYPASS=1 (the owner's plist line; the
// SCRIPTORIUM_ spelling lands there too in ENV); otherwise in the workspace-write
// sandbox with on-request approvals. The server decides and writes it into the
// launch descriptor (pr-review-service.js `codexPermission`, agent-launch.js;
// phase 0 increment 0.10): the terminal's claim helper never reads env. No
// isolated requirement. Shell env only, never .env.local.
export function reviewsCodexBypass(env) {
  return env.REPORT_VIEWER_REVIEWS_CODEX_BYPASS === "1";
}
export const REVIEWS_CODEX_BYPASS = reviewsCodexBypass(ENV);
// The sibling dir where request-run worktrees live (same derivation as setupRequests
// and scripts/wt.sh): `<checkout dir name>-worktrees` beside the checkout.
export const WORKTREES_ROOT =
  ENV.REPORT_VIEWER_WORKTREES_ROOT ||
  path.join(path.dirname(ROOT_DIR), `${path.basename(ROOT_DIR)}-worktrees`);

// Generated shims/hooks dir (gitignored). Env-overridable so an isolated dev/test
// server (or a worktree) can generate its own copy without clobbering the live one;
// every dependent path below is derived from it.
export const VIEWER_BIN_DIR =
  ENV.REPORT_VIEWER_BIN_DIR_OVERRIDE || path.join(ROOT_DIR, ".viewer-bin");
export const VIEWER_ZDOTDIR = path.join(VIEWER_BIN_DIR, "zdotdir");
export const VIEWER_CODEX_WRAPPER = path.join(VIEWER_BIN_DIR, "codex");
// Exact agent-completion plumbing: tiny scripts the agents' own hooks call to
// report their real turn state, plus the Claude settings file.
export const VIEWER_AGENT_SIGNAL = path.join(VIEWER_BIN_DIR, "agent-signal");
export const VIEWER_AGENT_STOP = path.join(VIEWER_BIN_DIR, "agent-stop");
export const VIEWER_CLAUDE_STOP_FENCE = path.join(
  VIEWER_BIN_DIR,
  // Force CommonJS regardless of the generated directory's nearest package.json:
  // the live .viewer-bin sits below this repo's `type: module` package.
  "claude-stop-fence.cjs",
);
export const VIEWER_CLAUDE_NOTIFICATION = path.join(VIEWER_BIN_DIR, "claude-notification");
export const VIEWER_AGENT_SESSION = path.join(VIEWER_BIN_DIR, "agent-session");
export const VIEWER_CODEX_STOP = path.join(VIEWER_BIN_DIR, "codex-stop");
// Shared delivery helper for the outcome hooks (Stop/notify/Notification).
export const VIEWER_SIGNAL_POST = path.join(VIEWER_BIN_DIR, "rv-signal-post");
export const VIEWER_CLAUDE_SETTINGS = path.join(VIEWER_BIN_DIR, "claude-hooks.json");
// Where the outcome hooks journal an in-flight signal (under STATE_DIR so an
// isolated dev/probe server keeps its own spool).
export const SIGNAL_SPOOL_DIR = path.join(STATE_DIR, "signal-spool");

// --- The API token (api-token.js, phase 2 increments 2.13 and 2.14) -----------
// SCRIPTORIUM_API_AUTH (process, or an env file outside probe mode): unset is
// enforce, off in probe mode. The header file every shell is told about
// (SCRIPTORIUM_API_TOKEN_HEADER) and the notification clicks pass to curl.
export const API_AUTH = resolveApiAuthMode(readRow("server.apiAuth"), INSTANCE_MODE);

// --- The app shell's CSP (http-trust.js appShellCsp, phase 0 increment 0.15) ---
// Enforced. SCRIPTORIUM_CSP=report-only (shell or env file) is the escape hatch:
// the same policy goes out Report-Only, so a violation is logged, not blocked.
// bootProbeServer blanks it, so probes test the enforcing policy.
export const APP_CSP_REPORT_ONLY = readRow("server.csp") === "report-only";
export const API_TOKEN_HEADER_PATH = path.join(STATE_DIR, API_TOKEN_HEADER_FILE);

// The post-lock boot hook: server.js calls it once, after the instance lock (no
// write happens at config load: the restart preflight imports this module). The
// SecretStore's step first (2.6a: the quarantine, the one-time import, the
// `[secrets] sources` line), then the boot's API token and its files (2.13).
// `reporter` is the state-problem reporter (state-files.js) for secrets.json and
// api-token.json; `oldPeer` is the token's old-peer check (2.14: server.js's,
// called per request, so it may read state built after this call); `every` is
// the lifecycle registry's every() (5.26: server.js's), which runs the token's
// log flush as api-auth.log-flush (without it, a bare interval). Once per
// process: a later call returns the first result.
let committedBoot = null;
export function commitBoot({ reporter, oldPeer, every, log = console } = {}) {
  if (committedBoot) return committedBoot;
  const secrets = SECRETS.commitBoot({ reporter, log });
  if (API_AUTH.warning) log.warn(API_AUTH.warning);
  const apiAuth = createApiAuth({
    stateDir: STATE_DIR,
    port: PORT,
    mode: API_AUTH.mode,
    requested: API_AUTH.requested,
    onProblem: reporter?.onProblem,
    log,
    ...(oldPeer ? { oldPeer } : {}),
    ...(every ? { every } : {}),
  });
  apiAuth.commit();
  committedBoot = { secrets, apiAuth };
  return committedBoot;
}

// --- Agent binaries (phase 0 increment 0.7a) -----------------------------------
// claude, codex and the Cursor CLI resolve ONCE, here, so every consumer and
// every shell (terminal-host.js exports them as REPORT_VIEWER_REAL_*) agrees.
// Stat-only: no spawn and no write (the restart preflight imports this module).
// "" means not installed, and every consumer treats it that way.
//
// The resolution itself lives in capabilities.js (phase 3 increment 3.1), which
// keeps 0.7a's order exactly: the env overrides (each existing alias keeps
// working), then each dir of the server's PATH, then the known install dirs. A
// GENERATED bin dir (any rendered .viewer-bin, this instance's or another's,
// holds an executable rv-signal-post) is skipped, so a server started from
// another instance's terminal (a dev.sh or probe server) never resolves to that
// instance's shims. These names stay exported here for their callers.
export { AGENT_BIN_ENV_KEYS, agentSearchDirs, isExecutableFile };
export { isGeneratedBinDir, resolveExecutable } from "./capabilities.js";

// {claude, codex, cursor} as paths ("" = not installed): a thin call into
// capabilities.js resolveAgentBinariesWith, the same function the boot's
// capabilities use, so /api/config.agents and caps.tool() always agree.
export function resolveAgentBinaries(env, {
  liveInstance, home = os.homedir(), pathValue = env.PATH || "", isExecutable = isExecutableFile,
} = {}) {
  const pathDirs = String(pathValue || "").split(path.delimiter);
  const found = resolveAgentBinariesWith({ env, liveInstance, home, pathDirs, isExecutable });
  return { claude: found.claude.path, codex: found.codex.path, cursor: found.cursor.path };
}

// The server's PATH minus what `npm run` prepended (scrubNpmPath): what the
// agents resolve against and what TERMINAL_PATH ends with.
const SERVER_PATH = scrubNpmPath(ENV.PATH || "", { npmLifecycle: Boolean(RAW_ENV.npm_lifecycle_event) });
const AGENT_SEARCH = agentSearchDirs(ENV, IS_PRIMARY_INSTANCE);
// This boot's capabilities (capabilities.js): the static pass runs here, at
// load, stat-only, before any spawn. CAPS.refine() runs after listen.
export const CAPS = createCapabilities({
  env: ENV, platform: process.platform, liveInstance: IS_PRIMARY_INSTANCE, pathValue: SERVER_PATH,
  shellEnv: childEnv({}, { purpose: "tool" }),
});
export const AGENT_BINARIES = Object.freeze({
  claude: CAPS.tool("claude").path,
  codex: CAPS.tool("codex").path,
  cursor: CAPS.tool("cursor-agent").path,
});
export const REAL_CODEX_PATH = AGENT_BINARIES.codex;
export const REAL_CLAUDE_PATH = AGENT_BINARIES.claude;
export const REAL_AGENT_PATH = AGENT_BINARIES.cursor;
// The boot log line: `[agents] claude=<path|missing> codex=… cursor=…`.
export function agentBinariesLogLine(agents = AGENT_BINARIES) {
  const shown = (value) => (value ? (/^[^\s()]+$/.test(value) ? value : JSON.stringify(value)) : "missing");
  return `[agents] claude=${shown(agents.claude)} codex=${shown(agents.codex)} cursor=${shown(agents.cursor)}`;
}
// The cswap-accounts plugin's root entries (M8): terminal-host.js puts their
// paths in every shell's env; a tree without the plugin has neither file, and
// the shims check `[ -r ]`.
export const CLAUDE_SESSION_RUNNER = path.join(ROOT_DIR, "claude-session-runner.js");
export const CLAUDE_SESSION_HOOK = path.join(ROOT_DIR, "claude-session-hook.js");
export const VIEWER_AGENT_WRAPPER = path.join(VIEWER_BIN_DIR, "agent");
export const VIEWER_CURSOR_AGENT_WRAPPER = path.join(VIEWER_BIN_DIR, "cursor-agent");
export const VIEWER_CURSOR_STOP = path.join(VIEWER_BIN_DIR, "rv-cursor-stop");
export const VIEWER_CURSOR_SUBMIT = path.join(VIEWER_BIN_DIR, "rv-cursor-submit");
// ALWAYS derived from VIEWER_BIN_DIR — never from REPORT_VIEWER_CURSOR_PLUGIN.
// That env var is a TERMINAL-runtime value the server EXPORTS into every shell
// (terminal-host.js) for the agent wrapper's `--plugin-dir`; reading it back as a
// server input let a bare `node server.js` / probe boot from a worktree — which
// inherits the live terminal's env — write ITS paths into the SHARED live
// .viewer-bin/cursor-plugin/hooks.json and break live Cursor stop-hooks until the
// next clean restart. Tying it to the bin dir keeps each checkout's plugin isolated
// (VIEWER_BIN_DIR is per-checkout — `<ROOT_DIR>/.viewer-bin` — unless
// REPORT_VIEWER_BIN_DIR_OVERRIDE moves it: probe-lib gives every probe server one
// under its own temp dir unless the probe passes its own (the shim probes do).
// dev.sh sets no override, so a dev boot from the ROOT checkout writes the live
// bin dir: an unchanged render is a no-op there, but different bytes still
// overwrite).
export const VIEWER_CURSOR_PLUGIN_DIR = path.join(VIEWER_BIN_DIR, "cursor-plugin");
// The server's own PATH rides at the end, minus what `npm run` prepended when npm
// started the server (scrubNpmPath): an app terminal must resolve the user's
// tools, never <checkout>/node_modules/.bin. The prefix between is
// /opt/homebrew/bin:/usr/local/bin, or the REPORT_VIEWER_AGENT_SEARCH_DIRS seam's
// dirs on an isolated instance (agentSearchDirs).
export const TERMINAL_PATH = [
  VIEWER_BIN_DIR,
  ...AGENT_SEARCH.terminalPrefix,
  SERVER_PATH,
].filter(Boolean).join(path.delimiter);
// The shells' LANG/LC_CTYPE (terminal-host.js; the zsh shims' fallback), phase
// 1 increment 1.7: SCRIPTORIUM_TERMINAL_LOCALE when set non-blank, else the
// server's launched LC_ALL, then LANG, the first that ends in UTF-8 (UTF-8 or
// utf8, any case; an env file's LANG never counts), else en_US.UTF-8. launchd
// sets no LANG, so a plist that names neither gets en_US.UTF-8;
// scripts/service.sh install writes the installer's UTF-8 LANG as the row.
// Pure: probe-config-env pins its precedence.
export const DEFAULT_TERMINAL_LOCALE = "en_US.UTF-8";
const UTF8_LOCALE_TAIL = /utf-?8$/i;
export function resolveTerminalLocale(configured, env = {}) {
  const set = typeof configured === "string" ? configured.trim() : "";
  if (set) return set;
  for (const value of [env.LC_ALL, env.LANG]) {
    const text = typeof value === "string" ? value.trim() : "";
    if (UTF8_LOCALE_TAIL.test(text)) return text;
  }
  return DEFAULT_TERMINAL_LOCALE;
}
export const TERMINAL_LOCALE = resolveTerminalLocale(readRow("terminal.locale"), RAW_ENV);
// The hour a WAKE "day" starts (shared/wake-when.js: a bare `d` lands on it),
// 0-23, default 0 (midnight); served as /api/config.dayStartHour (1.7).
export const DAY_START_HOUR = readRow("tasks.dayStartHour");
