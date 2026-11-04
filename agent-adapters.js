// The agent adapter registry (phase 3 increment 3.23): one adapter per agent
// CLI the app drives (claude, codex, cursor), the SUPPORTED version matrix, the
// support level a CLI's version and stores earn, the cached `--version` reader
// and the boot store probe.
//
// An adapter is `{id, label, executables, detect, version(), capabilities(version),
// stores, nativePath, launchArgv, resumeArgv, hookConfig, footerGrammar,
// stateRules, structuredState(session), screenState(view, ctx)}`. Its facts
// (identity, version grammar, capability floors, store paths, hook files, the
// hooks-first state rules) live in the leaf agent-adapter-<kind>.js modules,
// which the modules that resolve a store or the native Codex binary import
// directly; this module adds the delegations, never a rewrite: launch argv is
// agent-launch.js buildAgentLaunchArgv, resume argv agent-resume.js
// buildAgentResumeLaunch, the hook config viewer-bin.js renderViewerBinFiles,
// the footer grammar agent-activity-lib.js classifyAgentFooter (its regexes
// stay there), the state readers (4.26) agent-activity-lib.js
// structuredStateFor and readAgentScreen bound to the leaf's stateRules.
//
// Levels: "ok" (inside the tested range), "untested" (outside it, or the
// version is unknown: never degraded because `--version` failed) and
// "degraded" (below a known-broken floor, a needed capability missing, or a
// store whose shape recovery cannot read). Pure at import: no spawn, no fs
// write; every reader takes its platform, fs, env and homedir as seams.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyAgentFooter, classifyAiCommand, readAgentScreen, structuredStateFor } from "./agent-activity-lib.js";
import { rawEnv } from "./config/env.js";
import { buildAgentLaunchArgv } from "./agent-launch.js";
import { buildAgentResumeLaunch } from "./agent-resume.js";
import { CLAUDE_ADAPTER_BASE, CLAUDE_PID_MAP_FIELDS, claudeSessionsDir } from "./agent-adapter-claude.js";
import { CODEX_ADAPTER_BASE, CODEX_THREAD_COLUMNS, codexNewerStateDbs, codexStateDb } from "./agent-adapter-codex.js";
import { CURSOR_ADAPTER_BASE } from "./agent-adapter-cursor.js";
import { defaultPlatform } from "./platform.js";
import { renderViewerBinFiles } from "./viewer-bin.js";

export const AGENT_KINDS = Object.freeze(["claude", "codex", "cursor"]);
export const SUPPORT_LEVELS = Object.freeze(["ok", "untested", "degraded"]);
const LEVEL_RANK = { ok: 0, untested: 1, degraded: 2 };
export const VERSION_TIMEOUT_MS = 2000;

// The versions the app is tested against, per kind: {testedMin, testedMax,
// degradedBelow?}. Seeded on 2026-10-29 from the version pins in comments and
// the CLIs installed on the dev machine. Claude Code: 2.1.288 (agent-signal.js,
// agent-activity-lib.js, agent-stops.md), also installed. Codex: 0.161.0
// (viewer-bin.js, agent-resume.js) to 0.164.0 (agent-resume.js, installed).
// Cursor Agent: 2026.10.14-941492e, installed (no pin in comments). No
// known-broken floor yet. Compared on the numeric core only (a Cursor build's
// commit suffix, a pre-release tag are ignored). A CLI auto-update past
// testedMax is "untested" until its row here moves.
export const SUPPORTED = Object.freeze({
  claude: Object.freeze({ testedMin: "2.1.288", testedMax: "2.1.288" }),
  codex: Object.freeze({ testedMin: "0.161.0", testedMax: "0.164.0" }),
  cursor: Object.freeze({ testedMin: "2026.10.14-941492e", testedMax: "2026.10.14-941492e" }),
});

// ---------------------------------------------------------------- versions

function versionCore(version) {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(String(version ?? "").trim());
  return match ? match[1].split(".").map(Number) : null;
}

// -1 | 0 | 1 over the numeric cores (missing parts are 0), or null when either
// has none.
export function compareAgentVersions(a, b) {
  const left = versionCore(a);
  const right = versionCore(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}

// A capability table ({name: {since, needed}}) at `version`: true (since null,
// or the version reaches `since`), false (since false, or below `since`) or
// null (a floor exists and the version is unknown).
export function agentCapabilities(table, version) {
  const known = versionCore(version) !== null;
  const out = {};
  for (const [name, { since }] of Object.entries(table || {})) {
    if (since === false) out[name] = false;
    else if (since == null) out[name] = true;
    else out[name] = known ? compareAgentVersions(version, since) >= 0 : null;
  }
  return out;
}

function worse(result, store) {
  if (!store?.level || !(store.level in LEVEL_RANK) || LEVEL_RANK[store.level] === 0) return result;
  const level = LEVEL_RANK[store.level] > LEVEL_RANK[result.level] ? store.level : result.level;
  return { level, reason: [result.reason, store.reason].filter(Boolean).join("; ") };
}

// {level, reason} for `kind` at `version` (a string, or null when unknown).
// `store` is that kind's probeAgentStores() entry (a degraded store degrades
// the kind whatever its version), `versionReason` why the version is unknown
// (readAgentVersion's reason), `matrix`/`capabilityTable` the probe's seams.
export function supportLevel(kind, version, { store = null, versionReason = null, matrix = SUPPORTED, capabilityTable } = {}) {
  const adapter = adapterFor(kind);
  if (!adapter) return { level: "untested", reason: `unknown agent kind ${JSON.stringify(String(kind).slice(0, 40))}` };
  const { label } = adapter;
  const range = matrix?.[kind] || {};
  let result;
  if (versionCore(version) === null) {
    result = { level: "untested", reason: versionReason || `${label} version unknown` };
  } else {
    const table = capabilityTable ?? adapter.capabilityTable;
    const capabilities = agentCapabilities(table, version);
    const missing = Object.entries(table).filter(([name, entry]) => entry.needed && capabilities[name] === false);
    if (missing.length) {
      const detail = missing.map(([name, entry]) => (entry.since ? `${name} (since ${entry.since})` : name));
      result = { level: "degraded", reason: `${label} ${version} lacks ${detail.join(", ")}` };
    } else if (range.degradedBelow && compareAgentVersions(version, range.degradedBelow) < 0) {
      result = { level: "degraded", reason: `${label} ${version} is below the known-broken floor ${range.degradedBelow}` };
    } else if (!range.testedMin || !range.testedMax) {
      result = { level: "untested", reason: `no tested range for ${label}` };
    } else if (compareAgentVersions(version, range.testedMax) > 0) {
      result = { level: "untested", reason: `${label} ${version} is newer than the tested ${range.testedMax}` };
    } else if (compareAgentVersions(version, range.testedMin) < 0) {
      result = { level: "untested", reason: `${label} ${version} is older than the tested ${range.testedMin}` };
    } else {
      const tested = range.testedMin === range.testedMax ? range.testedMin : `${range.testedMin} to ${range.testedMax}`;
      result = { level: "ok", reason: `${label} ${version} is tested (${tested})` };
    }
  }
  return worse(result, store);
}

// The `/api/agents/support` entry for one kind: {version, level, reason}.
export function describeAgentSupport(kind, { versionResult = cachedAgentVersion(kind), store = null, matrix = SUPPORTED } = {}) {
  const version = versionResult?.version ?? null;
  return { version, ...supportLevel(kind, version, { store, versionReason: versionResult?.reason ?? null, matrix }) };
}

// `--version` reads, cached by the binary's realpath and stamp (mtime, plus
// inode and size, so a reinstall that keeps the mtime still misses). A parsed
// version and a deterministic failure (an exit status, unrecognised output) are
// cached; a timeout, a failed spawn and an exit 126 or 127 (the CLI's
// interpreter or a command it runs not found or not executable: a PATH or
// install problem, not the CLI's answer) are not (the next read retries).
const versionCache = new Map();
const versionPending = new Map();
const lastVersions = new Map();

// Only what a CLI needs to print its version: no app secret, REPORT_VIEWER_*
// key or agent session state reaches it. PATH leads with `leadDirs` (the CLI's
// realpath dir and node's, readAgentVersion), then the server's: under
// launchd's short PATH a node-script CLI (`#!/usr/bin/env node`) would exit 127
// before printing anything.
const VERSION_ENV_KEYS = ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"];
const UNCACHED_EXIT_CODES = new Set([126, 127]);
function versionEnv(env, leadDirs = []) {
  const clean = {};
  for (const key of VERSION_ENV_KEYS) if (typeof env?.[key] === "string") clean[key] = env[key];
  const dirs = [...leadDirs, ...String(clean.PATH ?? "").split(path.delimiter)].filter(Boolean);
  if (dirs.length) clean.PATH = [...new Set(dirs)].join(path.delimiter);
  return clean;
}

function firstLine(text) {
  const line = String(text ?? "").split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  return line ? line.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) : null;
}

async function runVersion(adapter, target, { platform, env, leadDirs, timeoutMs }) {
  const { label } = adapter;
  const seconds = `${Math.round(timeoutMs / 100) / 10} s`;
  let timer;
  // execFile's own timeout kills the CLI; this bounds a child whose stdio a
  // grandchild still holds open.
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs + 500);
    timer.unref?.();
  });
  const run = Promise.resolve()
    .then(() => platform.execAsync(target, ["--version"], {
      timeout: timeoutMs, encoding: "utf8", maxBuffer: 64 * 1024, env: versionEnv(env, leadDirs),
    }))
    .then(({ stdout, stderr }) => ({ stdout, stderr }), (error) => ({ error }));
  const outcome = await Promise.race([run, deadline]);
  clearTimeout(timer);
  if (outcome.timedOut || outcome.error?.killed || outcome.error?.code === "ETIMEDOUT") {
    return { reason: `${label} --version timed out after ${seconds}`, cacheable: false };
  }
  if (outcome.error) {
    const { code, signal, stdout, stderr } = outcome.error;
    if (Number.isInteger(code)) {
      return {
        raw: firstLine(stdout) || firstLine(stderr), reason: `${label} --version exited ${code}`,
        cacheable: !UNCACHED_EXIT_CODES.has(code),
      };
    }
    return { reason: `${label} --version did not run (${signal || code || "error"})`, cacheable: false };
  }
  const raw = firstLine(outcome.stdout) || firstLine(outcome.stderr);
  const version = adapter.parseVersion(outcome.stdout) ?? adapter.parseVersion(outcome.stderr);
  if (!version) return { raw, reason: `unrecognised ${label} --version output`, cacheable: true };
  return { version, raw, reason: null, cacheable: true };
}

// -> {kind, binary, path, version, raw, reason, cached, checkedAt}. `binary` is
// the CLI the shims resolve (config.js AGENT_BINARIES[kind]); Codex's npm
// launcher is read through its native binary (nativePath: no Node start).
// Never throws; version null comes with a reason.
export async function readAgentVersion(kind, {
  binary, platform = defaultPlatform(), fs = fsSync, env = rawEnv(), timeoutMs = VERSION_TIMEOUT_MS,
} = {}) {
  const adapter = adapterFor(kind);
  const base = {
    kind, binary: typeof binary === "string" && binary ? binary : null, path: null,
    version: null, raw: null, reason: null, cached: false, checkedAt: Date.now(),
  };
  if (!adapter) return { ...base, reason: "unknown agent kind" };
  const remember = (result) => {
    lastVersions.set(kind, result);
    return result;
  };
  const { label } = adapter;
  if (!base.binary) return remember({ ...base, reason: `${label} is not installed` });
  if (!path.isAbsolute(binary)) return remember({ ...base, reason: `${label} path is not absolute` });
  let target = binary;
  let real;
  let stamp;
  try {
    target = adapter.nativePath(binary);
    real = fs.realpathSync(target);
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error("not a file");
    stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return remember({ ...base, path: target, reason: `${label} not found at ${target}` });
  }
  const key = `${kind}\0${real}`;
  const hit = versionCache.get(key);
  if (hit?.stamp === stamp) return remember({ ...hit.result, binary, cached: true });
  const pendingKey = `${key}\0${stamp}`;
  let pending = versionPending.get(pendingKey);
  if (!pending) {
    const leadDirs = [path.dirname(real), path.dirname(process.execPath)];
    pending = runVersion(adapter, target, { platform, env, leadDirs, timeoutMs });
    versionPending.set(pendingKey, pending);
    pending.finally(() => versionPending.delete(pendingKey)).catch(() => {});
  }
  const { cacheable, ...outcome } = await pending;
  const result = { ...base, path: target, ...outcome, checkedAt: Date.now() };
  if (cacheable) versionCache.set(key, { stamp, result });
  return remember(result);
}

// The last readAgentVersion result for `kind` (any binary), or null: what a
// synchronous summary (terminalSummary's agentSupport) shows.
export function cachedAgentVersion(kind) {
  return lastVersions.get(kind) ?? null;
}

export function clearAgentVersionCache() {
  versionCache.clear();
  versionPending.clear();
  lastVersions.clear();
}

// ---------------------------------------------------------------- store probe

// Codex: the threads columns recovery SELECTs, by `PRAGMA table_info(threads)`
// on codexStateDb() (read-only, through the platform's sqlite). No db, or one
// that cannot be read, is no evidence (level null); a db without the table or a
// column is degraded. A newer state_N.sqlite beside it is reported (untested),
// and recovery still reads codexStateDb(). An omitted `env` takes the
// store-path readers' own default (their rows as config.js resolved them).
export async function probeCodexStore({ platform = defaultPlatform(), env, homedir = os.homedir, fs = fsSync } = {}) {
  const db = codexStateDb({ env, homedir });
  const newerStateDbs = codexNewerStateDbs(db, { fs });
  const result = { kind: "codex", db, level: null, reason: null, missing: [], newerStateDbs };
  const newer = newerStateDbs.length
    ? `${newerStateDbs.join(", ")} sits beside it (recovery still reads ${path.basename(db)})`
    : "";
  const note = (reason) => [reason, newer].filter(Boolean).join("; ");
  try {
    if (!fs.statSync(db).isFile()) throw new Error("not a file");
  } catch {
    return { ...result, reason: note(`no Codex state db at ${db}`) };
  }
  let rows;
  try {
    rows = JSON.parse(await platform.sqliteQuery(db, "PRAGMA table_info(threads);", {
      readonly: true, json: true, args: ["-cmd", ".timeout 1000", "-cmd", "PRAGMA query_only=ON;"], timeout: 2000,
    }) || "[]");
  } catch {
    rows = null;
  }
  if (!Array.isArray(rows)) return { ...result, reason: note(`the Codex state db ${db} could not be read`) };
  const columns = new Set(rows.map((row) => row?.name));
  const missing = CODEX_THREAD_COLUMNS.filter((column) => !columns.has(column));
  if (!columns.size) {
    return { ...result, level: "degraded", missing, reason: note(`the Codex state db ${path.basename(db)} has no threads table`) };
  }
  if (missing.length) {
    return { ...result, level: "degraded", missing, reason: note(`the Codex state db's threads table lacks ${missing.join(", ")}`) };
  }
  if (newerStateDbs.length) return { ...result, level: "untested", reason: `a newer Codex state db ${newer}` };
  return { ...result, level: "ok", reason: `the Codex state db has the threads columns recovery reads` };
}

function pidMapProblems(record) {
  const problems = [];
  for (const [field, shape] of Object.entries(CLAUDE_PID_MAP_FIELDS.required)) {
    const value = record[field];
    const ok = shape === "numeric"
      ? value != null && value !== "" && Number.isFinite(Number(value))
      : typeof value === "string" && value.trim() !== "";
    if (!ok) problems.push(field);
  }
  for (const [field, shape] of Object.entries(CLAUDE_PID_MAP_FIELDS.ifPresent)) {
    if (Object.hasOwn(record, field) && !(typeof record[field] === shape && Number.isFinite(record[field]))) {
      problems.push(field);
    }
  }
  return problems;
}

// Claude: the newest `limit` readable PID maps (sessions/<pid>.json) in
// `sessionsDirs` (default: the shared claudeSessionsDir(); the server may add
// its account profiles') against the fields restart discovery reads. A shape
// change shows in every map Claude writes, so the kind is degraded only when a
// field is missing or mistyped in EVERY map read, and at least two were read; a
// gap in some is no evidence (Claude 2.1.288 leaves procStart out of a map
// whenever its own ps lookup fails), and a gap in a lone map is "untested".
// None to read is no evidence (level null); a map still being written is
// skipped.
export function probeClaudeStore({ env, homedir = os.homedir, fs = fsSync, sessionsDirs = null, limit = 8 } = {}) {
  const dirs = (sessionsDirs ?? [claudeSessionsDir(undefined, { env, homedir })]).filter(Boolean);
  const result = { kind: "claude", dirs, level: null, reason: null, map: null, maps: [], missing: [] };
  const maps = [];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        if (stat.isFile()) maps.push({ file, mtimeMs: stat.mtimeMs });
      } catch {
        // gone since the listing
      }
    }
  }
  maps.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const read = [];
  const gaps = new Map(); // field -> how many of the maps read lack it
  for (const { file } of maps) {
    if (read.length >= limit) break;
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    read.push(file);
    for (const field of pidMapProblems(record)) gaps.set(field, (gaps.get(field) ?? 0) + 1);
  }
  if (!read.length) {
    return { ...result, reason: maps.length ? "no readable Claude session map" : "no Claude session map to check" };
  }
  const judged = { ...result, map: read[0], maps: read };
  const everywhere = [...gaps].filter(([, count]) => count === read.length).map(([field]) => field);
  if (everywhere.length && read.length === 1) {
    return {
      ...judged, level: "untested", missing: everywhere,
      reason: `Claude's one readable session map ${path.basename(read[0])} lacks ${everywhere.join(", ")}; one map is no proof of a shape change`,
    };
  }
  if (everywhere.length) {
    return {
      ...judged, level: "degraded", missing: everywhere,
      reason: `all ${read.length} of Claude's newest session maps lack ${everywhere.join(", ")}`,
    };
  }
  const partial = [...gaps].map(([field, count]) => `${field} (${count} of ${read.length})`);
  const note = partial.length ? `; some lack ${partial.join(", ")}, not a shape change` : "";
  return { ...judged, level: "ok", reason: `Claude's session maps have the fields recovery reads${note}` };
}

// The boot store probe, one entry per kind (supportLevel's `store`).
export async function probeAgentStores({ platform, env, homedir = os.homedir, fs = fsSync, claudeSessionsDirs = null } = {}) {
  const [claude, codex] = await Promise.all([
    Promise.resolve().then(() => probeClaudeStore({ env, homedir, fs, sessionsDirs: claudeSessionsDirs })),
    probeCodexStore({ platform: platform ?? defaultPlatform(), env, homedir, fs }),
  ]);
  return { claude, codex, cursor: { kind: "cursor", level: null, reason: "no store probe for Cursor" } };
}

// ---------------------------------------------------------------- adapters

// The kind's hook files as viewer-bin.js renders them for `paths` (its
// viewerPaths shape) and the hook events its registration file names.
function hookConfigFor(base, { paths, codexEffort = null, codexLegacyOverrides = false } = {}) {
  const rendered = renderViewerBinFiles({ paths, codexEffort, codexLegacyOverrides });
  const rel = (file) => path.relative(paths.binDir, file);
  const files = new Map();
  for (const file of base.hookFiles(paths)) {
    const entry = rendered.get(rel(file));
    if (entry) files.set(rel(file), entry);
  }
  const registration = rendered.get(rel(base.hookRegistration(paths)));
  return { events: registration ? base.hookEvents(registration.text) : [], files };
}

function assemble(base) {
  return Object.freeze({
    ...base,
    // Does this command line (or executable path) run this agent?
    detect: (command) => classifyAiCommand(command) === base.id,
    version: (options = {}) => readAgentVersion(base.id, options),
    capabilities: (version) => agentCapabilities(base.capabilityTable, version),
    launchArgv: (input = {}) => buildAgentLaunchArgv({ ...input, provider: base.id }),
    resumeArgv: (value, options) => buildAgentResumeLaunch(value, options),
    hookConfig: (options) => hookConfigFor(base, options),
    footerGrammar: (footerText) => classifyAgentFooter(footerText),
    // The hooks-first readers: the session's structured verdict (its last hook
    // record) and one mirror read's screen sample.
    structuredState: (session) => structuredStateFor(base.stateRules, session),
    screenState: (view, ctx) => readAgentScreen(view, ctx, base.stateRules),
  });
}

export const ADAPTERS = Object.freeze({
  claude: assemble(CLAUDE_ADAPTER_BASE),
  codex: assemble(CODEX_ADAPTER_BASE),
  cursor: assemble(CURSOR_ADAPTER_BASE),
});

export function adapterFor(kind) {
  return Object.hasOwn(ADAPTERS, kind) ? ADAPTERS[kind] : null;
}
