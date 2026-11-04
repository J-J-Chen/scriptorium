// @ts-check
// The plugin SDK (phase 3 increment 3.3, docs/agents/plugins.md): the one core
// module a plugin's server side may import (probe-plugin-layering). A stable
// re-export of what the modules slated to move import from core today
// (grep-verified 2026-10-30), so a faithful move changes an import path, never
// a name. A move that needs another core name adds it here first.
//
// Re-exports only. Importing this module evaluates every module it names, as
// server.js already does; some of them import config.js, so a plugin's unit
// probe that imports it loads the env files (as importing config.js always
// has). probe-plugin-layering checks each name against the module it names.
// Not here (it does not exist today): viewer-bin's CODEX_TERMINAL_REASONING_EFFORT
// (phase 0 0.7c removed the effort pin).

// src/server/core/logger.js and redact.js (phase 4 increment 4.9): the server's
// logger and the secret redaction it applies (the window-descriptions digest
// redacts with redactSecrets).
export { createLogger, describeError } from "./src/server/core/logger.js";
// src/server/core/errors.js (phase 4 increment 4.10): a deliberate catch logs
// and counts through swallow(tag, err, {level}); /api/diagnostics' `errors`.
export { swallow } from "./src/server/core/errors.js";
export { redactLog, redactSecrets } from "./src/server/core/redact.js";

// atomic-json.js: temp+rename writes, the quarantine, the debounced saver.
export {
  chmodPrivate, createDebouncedSaver, quarantineCorruptFile, writeAtomicJson, writeAtomicText,
} from "./atomic-json.js";

// state-files.js (3.19, slack-wake-manager.js; 2.2b, the Slack stores; 3.9,
// usage; 3.14, window descriptions): the one state-file load path, its
// quarantine of a file that cannot be used, a STATE_FILES row by name, its
// plain-object test and its finite-number coercion. Loads only; writes stay in
// atomic-json.js.
export {
  isPlainObject, loadStateFile, quarantineStateFile, stateFileRow, toFiniteNumber,
} from "./state-files.js";

// http-resilient.js: idempotent reads only (an upstream mutation is never retried).
export { fetchResilient, readResilientJson } from "./http-resilient.js";

// agent-launch.js: a root entry live shells run by path (M8); it never moves.
export { validateAgentLaunchSettings } from "./agent-launch.js";

// agent-resume.js
export {
  buildAgentResumeLaunch, normalizeAgentResume, trustedAgentTranscriptPath, trustedCursorDescribeFiles,
} from "./agent-resume.js";

// terminal-registry.js
export { cleanAgentInvocationToken } from "./terminal-registry.js";

// leak-monitor.js
export { sweepStrayProcesses } from "./leak-monitor.js";

// api-token.js (3.17, the requests boot reconcile's self-probe): the state
// dir's curl header file and its reader. The token itself never leaves core.
export { API_TOKEN_HEADER_FILE, readTokenHeaderFile } from "./api-token.js";

// source-cache.js
export { createCachedRead } from "./source-cache.js";

// notification-sources.js (stays core, M3): the slack plugin's connector.js
// maps with slackTs and reads health with healthFromResult (3.20a; the linear
// and google connectors read health with it too).
export { healthFromResult, slackTs } from "./notification-sources.js";

// task-adapters.js: the slack (3.20a), linear (3.11) and google (3.10) WAKE
// activity readers' cursors.
export { gmailActivityTs, linearActivityTs, slackActivityTs } from "./task-adapters.js";

// src/server/core/emoji-names.js (3.20a): the standard emoji catalog by colon
// name, core's since Linear's reactions read it too (slack-display.js re-exports).
export { slackEmojiForName, slackUnicodeToEmoji } from "./src/server/core/emoji-names.js";

// codex-runner.js (3.5b): the shared Codex exec, process pool and structured runner.
export {
  ERRORS, MAX_ANSWER_CHARS, MAX_PROMPT_BYTES, createCodexProcesses, createCodexStructuredRunner, execStructured, failure,
  nativeCodexPath,
} from "./codex-runner.js";

// The agent adapters (3.23): the registry, and the Codex store paths the usage
// and window-description modules resolve (agent-adapter-codex.js); Claude's
// config dir, where the usage plugin finds its Linux credentials file (3.9).
export { ADAPTERS, AGENT_KINDS, adapterFor } from "./agent-adapters.js";
export { codexDefaultSessionsDir, codexHome } from "./agent-adapter-codex.js";
export { claudeConfigDir } from "./agent-adapter-claude.js";

// config/child-env.js: the child-process env builder, childEnv(overrides,
// {purpose}) (2.4a's, which replaced 0.4's builder in config.js). Plugins may
// not import config.js or config/ themselves.
export { childEnv } from "./config/child-env.js";

// src/server/core/async.js and shell.js (phase 4 increment 4.8): the one
// bounded-concurrency mapLimit (pr-reviews, the Slack notification reader and
// its Wake manager) and the one POSIX shellQuote.
export { mapLimit } from "./src/server/core/async.js";
export { shellQuote } from "./src/server/core/shell.js";

// src/server/http/route.js (phase 4 increment 4.5b): the HTTP kit a plugin's
// routes answer through: the error envelope {ok: false, code, error}
// (HttpError, sendError), the async route wrapper and the JSON gate.
export { HttpError, jsonOnly, route, sendError } from "./src/server/http/route.js";
