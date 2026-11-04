// @ts-check
// The Claude Code adapter's own facts (phase 3 increment 3.23): its executable,
// its `--version` grammar, the capabilities the app relies on, the hook files
// viewer-bin.js renders for it, its store paths and its hooks-first state rules
// (4.26). A leaf (node: imports only, nothing runs at import), so
// agent-resume.js and agent-recovery.js can import a store function without a
// cycle; agent-adapters.js (the registry) wires the delegations (launch and
// resume argv, hook config, footer grammar, state readers) and version() onto
// these.
//
// Each store function keeps EXACTLY the precedence of the sites it replaces,
// reads its env at call time and takes an injectable `env` and `homedir` (the
// probe's seam). Two Claude roots differ on purpose and stay two functions: the
// PID map follows the terminal's cswap account profile, the transcript trust
// root never does.
import os from "node:os";
import path from "node:path";
import { envWithRows } from "./config/env.js";

// The rows the store-path readers below take off an injectable `env` (default:
// the env as config.js resolved them, process > file).
const CLAUDE_ENV_ROWS = Object.freeze(["tools.claudeConfigDir", "agents.claudeTranscriptRoot"]);

export const CLAUDE_ID = "claude";
export const CLAUDE_LABEL = "Claude Code";
// agent-activity-lib.js agentKindFromExecutable's names for this kind.
export const CLAUDE_EXECUTABLES = Object.freeze(["claude"]);

// `claude --version` prints "2.1.288 (Claude Code)".
const VERSION_LINE = /^\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+\(Claude Code\))?\s*$/;
export function parseClaudeVersion(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = VERSION_LINE.exec(line);
    if (match) return match[1];
  }
  return null;
}

// What the app relies on, each with the first version that has it (null: every
// version we know of; false: none). `needed` ones missing make the kind
// degraded. No floor is known yet: every entry was verified on 2.1.288 only.
export const CLAUDE_CAPABILITIES = Object.freeze({
  // SessionStart/Stop/UserPromptSubmit/Notification through `--settings`.
  hooks: Object.freeze({ since: null, needed: true }),
  // The Stop hook's /signal: the exact turn-completion signal.
  stopSignal: Object.freeze({ since: null, needed: true }),
  // StopFailure: an API error ended the turn (agent-stops.md).
  stopFailure: Object.freeze({ since: null, needed: false }),
  // `--resume <uuid>` (agent recovery, Reviews [Resume]).
  resume: Object.freeze({ since: null, needed: true }),
  // `--resume SRC --fork-session --session-id NEW` (agent-fork.js).
  fork: Object.freeze({ since: null, needed: false }),
  // sessions/<pid>.json, restart discovery's PID -> session map.
  sessionMap: Object.freeze({ since: null, needed: false }),
});

// viewer-bin.js's files that register and run Claude's hooks (its viewerPaths
// shape), and the one that names the events: claude-hooks.json, read by
// `claude --settings`.
export function claudeHookFiles(paths) {
  return [
    paths.claudeSettings, paths.claudeWrapper, paths.agentStop, paths.claudeStopFence,
    paths.claudeSessionEvent, paths.claudeNotification, paths.agentSession,
  ];
}
export function claudeHookRegistration(paths) {
  return paths.claudeSettings;
}
export function claudeHookEvents(text) {
  return Object.keys(JSON.parse(text)?.hooks || {});
}

// ---------------------------------------------------------------- stores

// The shared (unprofiled) Claude config dir: $CLAUDE_CONFIG_DIR, else
// ~/.claude. An empty CLAUDE_CONFIG_DIR counts as unset (`||`).
export function claudeConfigDir({ env = envWithRows(CLAUDE_ENV_ROWS), homedir = os.homedir } = {}) {
  return env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
}

// The dir holding Claude's PID -> session map (sessions/<pid>.json). It FOLLOWS
// the terminal's account profile (claude-accounts.js claudeConfigDirForSession):
// `undefined` is an unmanaged terminal (the shared config dir); anything else
// must be an absolute path, or this is null (deny: never borrow the shared
// account's map). Not realpath'd. Was agent-recovery.js readTrustedClaudePidMap.
export function claudeSessionsDir(profile, options = {}) {
  if (profile !== undefined && (typeof profile !== "string" || !path.isAbsolute(profile))) return null;
  return path.join(profile === undefined ? claudeConfigDir(options) : profile, "sessions");
}

// The root Claude transcripts are trusted under (hook capture, exact recovery,
// resume): $REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT, else <config dir>/projects,
// path.resolve'd, not realpath'd (a site that compares realpaths takes its
// own). NEVER profile-aware: account profiles share history with this
// canonical root, and accepting a profile's projects dir would widen the
// transcript trust boundary. Was agent-recovery.js discoverClaudeResume and
// agent-resume.js defaultTranscriptRoot("claude").
export function claudeTranscriptTrustRoot({ env = envWithRows(CLAUDE_ENV_ROWS), homedir = os.homedir } = {}) {
  return path.resolve(
    env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT || path.join(claudeConfigDir({ env, homedir }), "projects"),
  );
}

export const CLAUDE_STORES = Object.freeze({
  configDir: claudeConfigDir,
  sessionsDir: claudeSessionsDir,
  transcriptTrustRoot: claudeTranscriptTrustRoot,
});

// The fields restart discovery reads off a PID map (agent-recovery.js
// readTrustedClaudePidMap and agent-process.js claudePidMapMatchesProcessStart):
// `required` must be there with this shape; `ifPresent` may be absent, but a
// present one of the wrong type fails the identity check.
export const CLAUDE_PID_MAP_FIELDS = Object.freeze({
  required: Object.freeze({ pid: "numeric", sessionId: "string", cwd: "string", procStart: "string" }),
  ifPresent: Object.freeze({ startedAt: "number" }),
});

// The hooks-first state rules (phase 4 increment 4.26). Data only: the
// registry binds agent-activity-lib.js readAgentScreen and structuredStateFor
// to them (the fields are explained there). An interrupt fires no hook, so
// only the screen reports one; a permission dialog raises a Notification, so
// Claude's screen waits are not screen-only. The API-error stop row is read
// off the screen (the fallback for a missing StopFailure). A Stop that left
// background work settles through the stale-background confirmations, which
// read the screen: no structured verdict holds while one runs. Every turn's
// start fires UserPromptSubmit (the user's, accepted, or the agent's own, a
// task notification or a wakeup: automatic), so a busy screen after a Stop is
// a late repaint, and hooks mode lets the Stop skip a busy veto.
export const CLAUDE_STATE_RULES = Object.freeze({
  screenOnly: Object.freeze(["interrupted"]),
  mcpStartupRow: false,
  apiErrorStop: true,
  deferDoneModes: Object.freeze(["stale-background", "stale-background-fallback"]),
  doneVetoScreenOnly: false,
  turnStartHook: true,
});

export const CLAUDE_ADAPTER_BASE = Object.freeze({
  id: CLAUDE_ID,
  label: CLAUDE_LABEL,
  executables: CLAUDE_EXECUTABLES,
  parseVersion: parseClaudeVersion,
  capabilityTable: CLAUDE_CAPABILITIES,
  stores: CLAUDE_STORES,
  // The CLI the shims resolve is the one that runs.
  nativePath: (binary) => binary,
  hookFiles: claudeHookFiles,
  hookRegistration: claudeHookRegistration,
  hookEvents: claudeHookEvents,
  stateRules: CLAUDE_STATE_RULES,
});
