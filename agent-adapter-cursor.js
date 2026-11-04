// @ts-check
// The Cursor Agent adapter's own facts (phase 3 increment 3.23): its
// executables, its `--version` grammar, the capabilities the app relies on, the
// hook files viewer-bin.js renders for it (the Cursor plugin) and its store
// paths. A leaf like agent-adapter-claude.js: the registry (agent-adapters.js)
// wires the delegations and version().
//
// Its two roots keep exactly the precedence of the sites they replace (env at
// call time, injectable `env` and `homedir`). The user-level hooks file
// (cursor-hooks.js cursorUserHooksPath) and the usage plugin's state db
// (plugins/usage/server/cursor-usage.js defaultCursorStateDb) keep their own functions.
import os from "node:os";
import path from "node:path";
import { envWithRows } from "./config/env.js";

// The rows the store-path readers below take off an injectable `env` (default:
// the env as config.js resolved them, process > file).
const CURSOR_ENV_ROWS = Object.freeze(["agents.cursorChatRoot", "agents.cursorTranscriptRoot"]);

export const CURSOR_ID = "cursor";
export const CURSOR_LABEL = "Cursor Agent";
// agent-activity-lib.js agentKindFromExecutable's names for this kind (the
// `-worker-sea` child is not one).
export const CURSOR_EXECUTABLES = Object.freeze(["agent", "cursor-agent", "cursor-agent-sea"]);

// `agent --version` prints the build: "2026.10.14-941492e" (date, commit).
const VERSION_LINE = /^\s*(\d{4}\.\d{1,2}\.\d{1,2}(?:-[0-9A-Za-z]+)?)\s*$/;
export function parseCursorVersion(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = VERSION_LINE.exec(line);
    if (match) return match[1];
  }
  return null;
}

// What the app relies on (see agent-adapter-claude.js for the shape). No floor
// is known: the plugin hooks and resume were verified on 2026.10.14 only.
export const CURSOR_CAPABILITIES = Object.freeze({
  // sessionStart/stop/beforeSubmitPrompt through the generated Cursor plugin.
  hooks: Object.freeze({ since: null, needed: true }),
  stopSignal: Object.freeze({ since: null, needed: true }),
  // `agent --resume <uuid>`.
  resume: Object.freeze({ since: null, needed: true }),
  // The CLI has no fork.
  fork: Object.freeze({ since: false, needed: false }),
});

// viewer-bin.js's files for Cursor's hooks: the wrappers that load the plugin,
// the hook helpers and the plugin itself (hooks/hooks.json names the events).
export function cursorHookFiles(paths) {
  return [
    paths.agentWrapper, paths.cursorAgentWrapper, paths.cursorStop, paths.cursorSubmit, paths.agentSession,
    path.join(paths.cursorPluginDir, ".cursor-plugin", "plugin.json"),
    cursorHookRegistration(paths),
  ];
}
export function cursorHookRegistration(paths) {
  return path.join(paths.cursorPluginDir, "hooks", "hooks.json");
}
export function cursorHookEvents(text) {
  return Object.keys(JSON.parse(text)?.hooks || {});
}

// ---------------------------------------------------------------- stores

// The chat-store root (`<root>/<hash>/<uuid>/store.db`) trusted for recovery,
// resume and window descriptions: $REPORT_VIEWER_CURSOR_CHAT_ROOT, else
// ~/.cursor/chats, path.resolve'd, not realpath'd. Was agent-resume.js
// defaultCursorChatRoot and agent-recovery.js discoverCursorResume (which
// realpaths it).
export function cursorChatRoot({ env = envWithRows(CURSOR_ENV_ROWS), homedir = os.homedir } = {}) {
  return path.resolve(env.REPORT_VIEWER_CURSOR_CHAT_ROOT || path.join(homedir(), ".cursor", "chats"));
}

// The projects root trusted after the chat root (agent transcripts):
// $REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT, else ~/.cursor/projects,
// path.resolve'd. Was agent-resume.js defaultCursorProjectsRoot.
export function cursorProjectsRoot({ env = envWithRows(CURSOR_ENV_ROWS), homedir = os.homedir } = {}) {
  return path.resolve(env.REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT || path.join(homedir(), ".cursor", "projects"));
}

export const CURSOR_STORES = Object.freeze({
  chatRoot: cursorChatRoot,
  projectsRoot: cursorProjectsRoot,
});

// The hooks-first state rules (phase 4 increment 4.26; data only, read by
// agent-activity-lib.js, see agent-adapter-claude.js). Cursor has no
// interrupt or approval hook, so those stay the screen's. A done confirmation
// a busy screen upgraded to cursor-turn-settle waits out an auto-turn no hook
// reports, and hooks mode keeps the confirmation's screen veto for the same
// reason. beforeSubmitPrompt reports only the user's own prompts, never an
// auto-turn's start: a busy screen after a Stop is a turn of its own.
export const CURSOR_STATE_RULES = Object.freeze({
  screenOnly: Object.freeze(["interrupted", "waiting"]),
  mcpStartupRow: false,
  apiErrorStop: false,
  deferDoneModes: Object.freeze(["cursor-turn-settle"]),
  doneVetoScreenOnly: true,
  turnStartHook: false,
});

export const CURSOR_ADAPTER_BASE = Object.freeze({
  id: CURSOR_ID,
  label: CURSOR_LABEL,
  executables: CURSOR_EXECUTABLES,
  parseVersion: parseCursorVersion,
  capabilityTable: CURSOR_CAPABILITIES,
  stores: CURSOR_STORES,
  nativePath: (binary) => binary,
  hookFiles: cursorHookFiles,
  hookRegistration: cursorHookRegistration,
  hookEvents: cursorHookEvents,
  stateRules: CURSOR_STATE_RULES,
});
