// @ts-check
// The Codex adapter's own facts (phase 3 increment 3.23): its executable, its
// `--version` grammar, the capabilities the app relies on, the hook files
// viewer-bin.js renders for it, its store paths and the npm launcher's native
// binary. A leaf (node: imports only, nothing runs at import): agent-launch.js
// runs as a standalone claim helper and codex-runner.js, agent-resume.js and
// agent-recovery.js import from here, so the registry (agent-adapters.js), not
// this module, wires the delegations and version().
//
// Each store function keeps EXACTLY the precedence of the sites it replaces,
// reads its env at call time and takes an injectable `env` and `homedir`. They
// do not share semantics and are never merged: the server's Codex home, a
// spawned child's Codex home (its own HOME), the transcript root (its own
// override), the state db (CODEX_SQLITE_HOME first, a fixed state_5.sqlite) and
// the usage reader's sessions dir (no CODEX_HOME at all, as today).
import fsSync from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { envWithRows } from "./config/env.js";

// The rows the store-path readers below take off an injectable `env` (default:
// the env as config.js resolved them, process > file; HOME as launched).
const CODEX_ENV_ROWS = Object.freeze([
  "tools.codexHome", "tools.codexSqliteHome", "agents.codexTranscriptRoot", "agents.codexStateDb",
]);

export const CODEX_ID = "codex";
export const CODEX_LABEL = "Codex";
export const CODEX_EXECUTABLES = Object.freeze(["codex"]);

// `codex --version` prints "codex-cli 0.164.0".
const VERSION_LINE = /^\s*codex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/;
export function parseCodexVersion(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = VERSION_LINE.exec(line);
    if (match) return match[1];
  }
  return null;
}

// What the app relies on (see agent-adapter-claude.js for the shape). No floor
// is known: the hooks, resume and fork shapes were verified on 0.161.0-0.164.0.
export const CODEX_CAPABILITIES = Object.freeze({
  // SessionStart/Stop through `-c hooks.*` with their trusted hashes.
  hooks: Object.freeze({ since: null, needed: true }),
  stopSignal: Object.freeze({ since: null, needed: true }),
  // `codex resume <uuid>` with the `-c` set before `resume` (viewer-bin.js).
  resume: Object.freeze({ since: null, needed: true }),
  // `codex fork … --no-daemon SRC` (agent-fork.js).
  fork: Object.freeze({ since: null, needed: false }),
  // The state db's threads row, read before a recovery (codexStateDb below).
  threadState: Object.freeze({ since: null, needed: false }),
});

// viewer-bin.js's files for Codex's hooks; the wrapper carries the `-c hooks.*`
// set (the zsh function in the rc carries the same set).
export function codexHookFiles(paths) {
  return [paths.codexWrapper, paths.codexStop, paths.agentSession];
}
export function codexHookRegistration(paths) {
  return paths.codexWrapper;
}
export function codexHookEvents(text) {
  return [...new Set([...String(text).matchAll(/\bhooks\.([A-Za-z]+)=\[/g)].map((match) => match[1]))];
}

// ---------------------------------------------------------------- stores

// The server's Codex home: $CODEX_HOME, else ~/.codex (empty counts as unset).
// Was window-description-digest.js defaultCodexIndexPath (+ session_index.jsonl),
// codex-credit-usage.js readCodexMonthlyCreditUsage's default and server.js's
// usage poll (its readCodexMonthlyCreditUsage call).
export function codexHome({ env = envWithRows(CODEX_ENV_ROWS), homedir = os.homedir } = {}) {
  return env.CODEX_HOME || path.join(homedir(), ".codex");
}

// The Codex home a codex child spawned with `env` uses: $CODEX_HOME, else
// $HOME/.codex from THAT env, else the server's home dir. Was codex-runner.js
// createCodexStructuredRunner's login file (+ auth.json).
export function codexChildHome({ env = envWithRows(CODEX_ENV_ROWS), homedir = os.homedir } = {}) {
  return env.CODEX_HOME || path.join(env.HOME || homedir(), ".codex");
}

// The root Codex rollouts are trusted under: $REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT,
// else <codex home>/sessions, path.resolve'd, not realpath'd. Was
// agent-recovery.js discoverCodexResume (which realpaths it) and agent-resume.js
// defaultTranscriptRoot("codex").
export function codexTranscriptRoot({ env = envWithRows(CODEX_ENV_ROWS), homedir = os.homedir } = {}) {
  return path.resolve(
    env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT || path.join(codexHome({ env, homedir }), "sessions"),
  );
}

// The Codex state db exact recovery reads (its threads row): the
// $REPORT_VIEWER_CODEX_STATE_DB file, else state_5.sqlite in $CODEX_SQLITE_HOME,
// else in the Codex home; path.resolve'd. The file name is fixed: a newer
// state_N.sqlite beside it is only reported (codexNewerStateDbs), never read.
// Was agent-recovery.js readCodexThreadState.
export const CODEX_STATE_DB_FILE = "state_5.sqlite";
export function codexStateDb({ env = envWithRows(CODEX_ENV_ROWS), homedir = os.homedir } = {}) {
  return path.resolve(
    env.REPORT_VIEWER_CODEX_STATE_DB ||
      path.join(env.CODEX_SQLITE_HOME || codexHome({ env, homedir }), CODEX_STATE_DB_FILE),
  );
}

// The rollouts dir the usage reader walks for rate limits: ~/.codex/sessions,
// ignoring CODEX_HOME and the transcript-root override (today's behaviour,
// kept byte-identical). Was server.js listCodexRollouts.
export function codexDefaultSessionsDir({ homedir = os.homedir } = {}) {
  return path.join(homedir(), ".codex", "sessions");
}

// Diagnostics only: the state_N.sqlite files with N past 5 beside `db` (a Codex
// that moved to a newer schema). Never changes which db recovery reads.
export function codexNewerStateDbs(db, { fs: fsImpl = fsSync } = {}) {
  if (path.basename(db) !== CODEX_STATE_DB_FILE) return [];
  let names;
  try {
    names = fsImpl.readdirSync(path.dirname(db));
  } catch {
    return [];
  }
  return names
    .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
    .filter((match) => match && Number(match[1]) > 5)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map((match) => match[0]);
}

export const CODEX_STORES = Object.freeze({
  home: codexHome,
  childHome: codexChildHome,
  transcriptRoot: codexTranscriptRoot,
  stateDb: codexStateDb,
  defaultSessionsDir: codexDefaultSessionsDir,
});

// The threads columns agent-recovery.js readCodexThreadState SELECTs.
export const CODEX_THREAD_COLUMNS = Object.freeze([
  "id", "rollout_path", "model_provider", "cwd", "sandbox_policy",
  "approval_mode", "model", "reasoning_effort", "updated_at", "updated_at_ms",
]);

// ---------------------------------------------------------------- native binary

// `${process.platform}-${process.arch}` → the vendor triple the npm Codex
// launcher spawns (its PLATFORM_PACKAGE_BY_TARGET, minus Windows).
export const CODEX_NATIVE_TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
};

// The npm-installed `codex` is a Node launcher (@openai/codex bin/codex.js) that
// only finds and spawns its platform binary. Spawning that binary directly
// skips a Node start on every call (0.3-1s on a busy machine). Anything else
// (a native install, a shell wrapper, a test fixture) or an unknown layout
// keeps the given path. Resolved once by the caller, at boot; the launcher's
// only other work is two update-hint env names, which exec never reads.
// Was codex-runner.js nativeCodexPath (moved verbatim).
export function nativeCodexPath(codexPath, { platform = process.platform, arch = process.arch } = {}) {
  try {
    const target = CODEX_NATIVE_TARGETS[`${platform}-${arch}`];
    const launcher = fsSync.realpathSync(codexPath);
    if (!target || path.basename(launcher) !== "codex.js") return codexPath;
    const root = path.dirname(path.dirname(launcher));
    if (JSON.parse(fsSync.readFileSync(path.join(root, "package.json"), "utf8"))?.name !== "@openai/codex") return codexPath;
    const platformPackage = `codex-${platform}-${arch}`;
    for (const vendor of [
      path.join(root, "node_modules", "@openai", platformPackage, "vendor"),
      path.join(path.dirname(root), platformPackage, "vendor"),
      path.join(root, "vendor"),
    ]) {
      const binary = path.join(vendor, target, "bin", "codex");
      try {
        fsSync.accessSync(binary, fsSync.constants.X_OK);
        if (fsSync.statSync(binary).isFile()) return binary;
      } catch {
        // not this layout
      }
    }
  } catch {
    // unreadable launcher or package.json: keep the given path
  }
  return codexPath;
}

// The npm Codex launcher (`@openai/codex/bin/codex.js`, `#!/usr/bin/env node`)
// is a script, and endpoint security on the owner's Mac SIGKILLs an interpreter
// started by name or through env (`node x.mjs …`, `env node|sh`) before it runs
// once one argv element reaches 914 bytes (2026-10-15: the default review
// prompt grew past it, so every review died as "zsh: killed" → DIDN'T START).
// The native binary takes the same argv fine, so a launch resolves the binary
// that launcher would spawn and the env it would give it. pnpm, bun and
// vite-plus installs set a different package-manager env; they keep the
// launcher, as does anything this cannot prove (null).
// Was agent-launch.js resolveNativeCodex (moved verbatim).
export function resolveNativeCodex(launcher, { platform = process.platform, arch = process.arch } = {}) {
  const target = CODEX_NATIVE_TARGETS[`${platform}-${arch}`];
  if (!target || typeof launcher !== "string" || !path.isAbsolute(launcher)) return null;
  try {
    const entry = fsSync.realpathSync(launcher);
    if (path.basename(entry) !== "codex.js" || path.basename(path.dirname(entry)) !== "bin") return null;
    const root = path.dirname(path.dirname(entry));
    if (/[\\/](?:\.pnpm|\.bun[\\/]install|packages[\\/]@openai[\\/]codex)(?:[\\/#]|$)/.test(root)) return null;
    if (JSON.parse(fsSync.readFileSync(path.join(root, "package.json"), "utf8")).name !== "@openai/codex") return null;
    let vendor = path.join(root, "vendor");
    try {
      const manifest = createRequire(entry).resolve(`@openai/codex-${platform}-${arch}/package.json`);
      vendor = path.join(path.dirname(manifest), "vendor");
    } catch { /* the launcher falls back to its own vendor dir too */ }
    const binary = path.join(vendor, target, "bin", "codex");
    if (!fsSync.statSync(binary).isFile()) return null;
    fsSync.accessSync(binary, fsSync.constants.X_OK);
    return { binary, env: { CODEX_MANAGED_PACKAGE_ROOT: root, CODEX_MANAGED_BY_NPM: "1" } };
  } catch {
    return null;
  }
}

// The hooks-first state rules (phase 4 increment 4.26; data only, read by
// agent-activity-lib.js, see agent-adapter-claude.js). Codex runs only the
// SessionStart and Stop hooks: an interrupt and an approval wait reach the
// app through the screen alone, and so does its MCP startup row. No hook
// reports a turn's start: a prompt queued while Codex works runs on right
// after its Stop, so a busy screen after a Stop is a turn of its own (it wins
// over the Stop's record) and hooks mode keeps the done confirmation's veto.
export const CODEX_STATE_RULES = Object.freeze({
  screenOnly: Object.freeze(["interrupted", "waiting"]),
  mcpStartupRow: true,
  apiErrorStop: false,
  deferDoneModes: Object.freeze([]),
  doneVetoScreenOnly: true,
  turnStartHook: false,
});

export const CODEX_ADAPTER_BASE = Object.freeze({
  id: CODEX_ID,
  label: CODEX_LABEL,
  executables: CODEX_EXECUTABLES,
  parseVersion: parseCodexVersion,
  capabilityTable: CODEX_CAPABILITIES,
  stores: CODEX_STORES,
  // The binary an npm launcher spawns (path -> path; the launch helper's
  // {binary, env} form is resolveNativeCodex).
  nativePath: nativeCodexPath,
  hookFiles: codexHookFiles,
  hookRegistration: codexHookRegistration,
  hookEvents: codexHookEvents,
  stateRules: CODEX_STATE_RULES,
});
