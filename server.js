// FIRST import: loads .env.local/.env as a module-evaluation side effect so every
// REPORT_VIEWER_* flag is visible to every sibling module's module-level env
// read. Must stay ahead of every other import.
import "./config.js";
import {
  CONFIG_DIAGNOSTICS,
  ENV_FILES_NAMED,
  leakSweepEnabled,
  PORT,
  DEFAULT_PROJECT_DIR,
  STATE_DIR,
  LOCK_WAIT_MS,
  stateDirLogLine,
  INSTANCE_MODE,
  IS_DEFAULT_STATE_DIR,
  MIRROR_LAZY_SEED,
  INSTANCE_MODE_SOURCE,
  INSTANCE_MODE_REASON,
  IS_PRIMARY_INSTANCE,
  SERVICE_LABEL,
  SECRETS,
  commitBoot,
  instanceModeLogLine,
  upstreamAllowed,
  upstreamRefusal,
  upstreamRefusedWarning,
  LINEAR_WORKSPACE,
  LEAK_KILL_ENABLED,
  SLEEP_INHIBITOR_MODE,
  AGENT_RESUME_ASSUME_YOLO,
  REVIEWS_CODEX_BYPASS,
  GITHUB_LOGIN_SUFFIX,
  REAL_CLAUDE_PATH,
  FILE_ROOTS,
  realpathNearestSync,
  WORKSPACES_ROOT,
  REPORTS_ROOT,
  MARKDOWN_EXTENSIONS,
  WORKSPACES_REGISTRY_PATH,
  STATE_BACKUP_DIR,
  TERMINAL_REGISTRY_PATH,
  NOTIF_ENABLED,
  NOTIF_TEST,
  NOTIF_CONFIG_PATH,
  LEAK_SWEEP_ENV,
  LEAK_SWEEP_DEFAULT,
  WORKTREES_ROOT,
  VIEWER_BIN_DIR,
  VIEWER_ZDOTDIR,
  VIEWER_CLAUDE_SETTINGS,
  REAL_CODEX_PATH,
  REAL_AGENT_PATH,
  agentBinariesLogLine,
  CAPS,
  VIEWER_CURSOR_PLUGIN_DIR,
  TERMINAL_PATH,
  TERMINAL_LOCALE,
  DAY_START_HOUR,
  MIRROR_READ_WAIT_MS,
  TERMINAL_TRANSCRIPT_DIR,
  PTYHOST_DIR,
  REPO_ROOT,
  CODEX_DEFAULTS,
  API_TOKEN_HEADER_PATH,
  APP_CSP_REPORT_ONLY,
  AGENT_BINARIES,
  AGENT_STOP_CLASSIFIER,
  GMAIL_SCOPE,
  GCAL_SCOPE,
  SETTINGS,
  BUDGETS,
  TRANSCRIPT_TAIL_BYTES,
  integrationConfigured,
  INTEGRATION_CREDENTIAL_KEYS,
} from "./config.js";
import { diagnosticLines, fileDiagnosticsCard, settingsValue, spellingIndex } from "./config/load.js";
import { readRow, readRowOrigin, readRowSource, readRowText } from "./config/env.js";
import { childEnv } from "./config/child-env.js";
import { AUTH_REQUIRED_BODY } from "./api-token.js";
import { SCHEMA } from "./config/schema.js";
import { credentialOverriddenMessage, disconnectPlan } from "./config/secrets.js";
import { credentialIntegrationOf, settingOverriddenMessage } from "./config/settings.js";
import { refusedUpstreams } from "./config/upstream.js";
import { writeAtomicJson, quarantineCorruptFile, createDebouncedSaver, flushPendingSavers } from "./atomic-json.js";
import { createLifecycle } from "./src/server/core/lifecycle.js";
import { registerDiagnostics } from "./src/server/core/diagnostics.js";
import { buildMarkFields, readBuildInfo } from "./src/server/core/build-info.js";
import { createRetention } from "./src/server/core/retention.js";
import { createStateRetentionProviders } from "./src/server/core/state-retention.js";
import { createLogRotation } from "./src/server/core/log-rotate.js";
import { errorCounters, installProcessHandlers, InvariantError } from "./src/server/core/errors.js";
import { registerTestSeams as registerProcessTestSeams } from "./src/server/test-seams/process.js";
import { configureLogging, createLogger, describeError } from "./src/server/core/logger.js";
import { createEventsSocket } from "./src/server/http/events-socket.js";
import { createUpgradeRouter } from "./src/server/http/upgrade-router.js";
import { createCommandCache, HttpError, jsonOnly, sendError } from "./src/server/http/route.js";
import { createRouteTable, registerRouteTableSeam } from "./src/server/http/route-table.js";
import { revalidateHeaders, vendorStatic } from "./src/server/http/static.js";
import { attachStoreChannel } from "./src/server/http/ws-channel.js";
import {
  STATE_FILES, createStateProblemReporter, isPlainObject, listBackups, loadStateFile, stateFileRow, toFiniteNumber,
} from "./state-files.js";
import {
  acquireInstanceLock,
  markInstanceLockReleasing,
  releaseInstanceLock,
  INSTANCE_LOCK_REFUSED,
} from "./instance-lock.js";
import { capabilitiesLogLine, capabilitiesRefinedLogLine } from "./capabilities.js";
import { createPlatform, defaultPlatform, isNoTty, useDefaultPlatform } from "./platform.js";
import { createPluginHost, PLUGIN_ERROR_CODES } from "./plugin-host.js";
import { createPluginCore } from "./plugin-core.js";
import { PLUGINS } from "./plugins/index.js";
import { createNotifDndConfig } from "./notification-dnd-config.js";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { SCREEN_STATE_ENABLED, createTerminalScreen, screenDemandStats } from "./terminal-screen.js";
import {
  agentHookRecord,
  agentSignalHealth,
  isOneShotAgentCommand,
  stopTextIndicatesBackgroundWork,
  stopTextRequestsInput,
} from "./agent-activity-lib.js";
import {
  AGENT_KINDS,
  SUPPORTED as AGENT_SUPPORTED,
  adapterFor,
  cachedAgentVersion,
  describeAgentSupport,
  probeAgentStores,
  readAgentVersion,
} from "./agent-adapters.js";
import { claudeSessionsDir } from "./agent-adapter-claude.js";
import { createAgentStateShadowStore } from "./agent-adapter-state.js";
import { buildAgentResumeLaunch, normalizeAgentResume } from "./agent-resume.js";
import { listProcessTree, psTreeAgentDetails } from "./agent-process.js";
import { ensureViewerTerminalFiles, viewerPaths } from "./viewer-bin.js";
import { cursorHooksEnv, cursorUserHooksEnabled } from "./cursor-hooks.js";
import { createNotificationStore } from "./notification-store.js";
import { createLeakMonitor } from "./leak-monitor.js";
import { appShellCsp, createTrustWall, cspViolations, inlineScriptBodies } from "./http-trust.js";
import { setClickTokenHeaderFile } from "./notification-os.js";
import { mapTaskWake } from "./notification-sources.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { createTaskStore } from "./task-store.js";
import { createTaskAdapters } from "./task-adapters.js";
import { createTerminalRegistry, cleanAgentInvocationToken, cleanAgentSignalSpoolKey, terminalShellIntegration, readOnlyNotice } from "./terminal-registry.js";
import { createTerminalHost } from "./terminal-host.js";
import { createTerminalRetentionProvider } from "./src/server/terminals/retention.js";
import { countsTowardCap, createIdleHibernation, createTerminalCaps } from "./src/server/terminals/hibernation.js";
import { createMirrorEviction } from "./src/server/terminals/mirror-budget.js";
import { createHostBlockedCard } from "./src/server/terminals/host-protocol.js";
import { createTerminalOutputFlow } from "./terminal-output-flow.js";
import {
  isCursorStopHookEvent,
  isClaudeStopFailureHookEvent,
  isCursorSubmitHookEvent,
} from "./agent-signal.js";
import { createAgentRecovery } from "./agent-recovery.js";
import { createAgentActivity } from "./agent-activity.js";
import { createDoneConfirmation } from "./agent-done-confirmation.js";
import { createAgentContinue, parseContinueStoppedItems } from "./agent-continue.js";
import { agentForkFeature, agentForkProviders, createAgentFork, parseForkRequest } from "./agent-fork.js";
import { bootMark, watchBootSettle } from "./boot-timing.js";
import { createRestartRoute, isServiceSupervised, serviceBootLine } from "./restart-preflight.js";
import { FE_VENDOR_MOUNTS, computeAssetVersion } from "./asset-fingerprint.js";

// Restart preflight (restart-preflight.js): `node server.js --import-check` has
// now parsed this file and linked + evaluated its whole import graph, so a
// syntax, link or load-time error would already have failed it. Exit before the
// body: no shim rewrite, no store restore, no listen. Keep this the FIRST
// statement after the imports, and keep the line verbatim: the preflight runs
// this file only after finding it (IMPORT_CHECK_EXIT), since without it the check
// would be a full boot. An argv flag, never an env var, so no spawned child or
// .env.local line can inherit it.
if (process.argv[2] === "--import-check") process.exit(0);

// The server's log level (src/server/core/logger.js, phase 4 increment 4.9):
// logging.level, from the shell or settings.json, never an env file. Lines the
// import graph logged before this ran were at the default, info.
configureLogging({ level: readRow("logging.level") });
// This file's loggers, one per area; a line that opens with its own [tag] keeps
// it. serverLog.raw/rawWarn write the lines a probe or tool parses from column
// 0 exactly as given: the listen line, the [boot] instance, state dir and
// service lines, [config], [api-auth] mode=, [trust], [csp], [features],
// [agents], [caps] and [plugins] on=. The Reviews modules keep console: their
// lines already carry a timestamp.
const serverLog = createLogger("server");
const stateLog = createLogger("state");
const settingsLog = createLogger("settings");
const secretsLog = createLogger("secrets");
const integrationsLog = createLogger("integrations");
const notifLog = createLogger("notifications");
const terminalsLog = createLogger("terminals");
const eventsLog = createLogger("events");
const agentsLog = createLogger("agents");
const lifecycleLog = createLogger("lifecycle");
const shutdownLog = createLogger("shutdown");

// Restart timing (boot-timing.js): the whole import graph has evaluated here;
// "listening" below adds this module's own store construction.
bootMark("modules loaded");
// Which instance this is (config.js, phase 1 increment 1.3), before any wall
// below acts on it: `[boot] instance mode=<m> source=<s> port=<p>`.
serverLog.raw(instanceModeLogLine());
// The loader's diagnostics (config.js, phase 2 increment 2.3b), once per boot:
// `[config] <level> <code> <key> source=<s>`, names only, the deprecated
// spellings aggregated into one info line. The file-sourced ones also raise the
// config-diagnostics card (below, through the state-problem reporter).
for (const line of diagnosticLines(CONFIG_DIAGNOSTICS)) (line.startsWith("[config] warn") ? serverLog.rawWarn : serverLog.raw)(line);

// The platform adapter (platform.js, phase 3 increment 3.2), built from this
// boot's capabilities and installed as every module's defaultPlatform() before
// anything below spawns. Built here, not in config.js: both halves import
// notification-os.js, which reads its env at import, and config.js's own
// imports evaluate before its body loads the env files.
// Its env (ps/lsof, under its own locale rule) is childEnv's `tool` purpose.
const PLATFORM = createPlatform({ caps: CAPS, env: childEnv({}, { purpose: "tool" }) });
// This checkout's build identity (src/server/core/build-info.js, 5.8): read ONCE,
// here (after the import check, so the preflight never runs git), and reused as
// /api/config `build`, /api/diagnostics' `build` and the `[boot] build` mark.
// Two synchronous git reads (2 s cap each, only when REPO_ROOT has a .git),
// through the platform adapter (Homebrew's git under launchd, spawn counts) under
// childEnv's `git` purpose.
const BUILD_INFO = readBuildInfo({ rootDir: REPO_ROOT, execFileSync: PLATFORM.execSync, env: childEnv({}, { purpose: "git" }) });
bootMark("build", buildMarkFields(BUILD_INFO));
// The lifecycle registry (src/server/core/lifecycle.js): its register() table
// sits beside the listen callback below; created here so /api/diagnostics can
// list its every() timers. A timer's InvariantError is rethrown to the error
// policy below (fatal, as under a bare setInterval); any other failure is
// logged with its stack and counted.
const lifecycle = createLifecycle({ logger: lifecycleLog, isFatal: (error) => error instanceof InvariantError, describeError });
// The `every` option handed to each module that owns a named interval (5.26):
// each registers its `<area>.<name>` timers through it, so /api/diagnostics
// lists them and stopAll() clears them before the stop steps run.
const lifecycleEvery = (name, ms, fn, options) => lifecycle.every(name, ms, fn, options);
useDefaultPlatform(PLATFORM);

// The error policy (src/server/core/errors.js, phase 4 increment 4.10): an
// unhandledRejection once the boot is listening (serverListening, set one
// macrotask after the listen callback) is logged and the server continues; one
// before it, an uncaughtException or an InvariantError ends the
// process through shutdown() with exit code 1 (launchd's KeepAlive restarts
// it), and a fatal error during a shutdown flushes the stores and exits at once.
// Installed this early so a boot rejection is caught; a handler reaching a
// binding that is not initialized yet (TDZ) takes the hard exit.
let serverListening = false;
installProcessHandlers({
  logger: createLogger("process"),
  shutdown: (name, options) => shutdown(name, options),
  isListening: () => serverListening,
  isShuttingDown: () => shuttingDown,
  flushAll: () => flushStoresForExit(),
});

// One identity per server process, minted at module load and served on
// /api/config, so a caller can tell THIS boot apart from another instance (or a
// later restart) answering the same port. The requests boot reconcile uses it
// to recognize its own answer to its live-port probe. An unauthenticated
// loopback field: an identity, never an auth/capability token.
const BOOT_ID = randomUUID();

// One server per state dir (instance-lock.js, phase 1 increment 1.4), taken
// before any store below loads: a holder of this same instance already shutting
// down (a restart's overlap) is waited for (LOCK_WAIT_MS); any other refuses
// this boot with one line and exit 1. The
// drained shutdown() releases it after its final flush; the "exit" listener
// covers every other exit (a stale lock left by a SIGKILL self-heals).
let instanceLock = null;
try {
  instanceLock = acquireInstanceLock({
    dir: STATE_DIR,
    waitMs: LOCK_WAIT_MS,
    info: { port: PORT, root: REPO_ROOT, mode: INSTANCE_MODE, bootId: BOOT_ID },
  });
} catch (error) {
  if (error?.code !== INSTANCE_LOCK_REFUSED) throw error;
  try {
    fsSync.writeSync(process.stderr.fd, `${error.message}\n`); // sync: a piped stderr is async on macOS
  } catch {
    serverLog.error(error.message);
  }
  process.exit(1);
}
process.on("exit", () => releaseInstanceLock(instanceLock));
serverLog.raw(stateDirLogLine());

// Foundation paths/flags/trust-wall values (PORT, STATE_DIR, FILE_ROOTS, …) now
// live in config.js and are imported above. assertPathAllowed stays here (it is
// the wall, not config) and closes over the imported FILE_ROOTS.
function assertPathAllowed(absPath) {
  if (typeof absPath !== "string" || !absPath) {
    throw Object.assign(new Error("Invalid path"), { status: 400 });
  }
  const resolved = path.resolve(absPath);
  for (const root of FILE_ROOTS) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
  }
  throw Object.assign(new Error("Path outside allowed roots"), { status: 403 });
}

// The file routes' wall (/api/files/list and /content). assertPathAllowed stays
// lexical because the workspace dirs and terminal cwds it guards may not exist
// yet; this one also follows symlinks, so a link under a root cannot reach
// outside it, and refuses the private files a root still holds (keys, tokens,
// transcripts, project dotenv files). Roots and private paths are taken in both
// their lexical and realpath forms, once at boot; a missing one (a fresh
// workspaces root) takes its nearest existing ancestor's realpath, so a dir
// created later under /var or /tmp still matches its /private form.
const bothPathForms = (p) => [...new Set([p, realpathNearestSync(p)])];
const isPathWithin = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const FILE_ROOT_FORMS = [...new Set(FILE_ROOTS.flatMap(bothPathForms))];
const STATE_DIR_FORMS = bothPathForms(STATE_DIR);
const privateUnder = (base, rels) =>
  bothPathForms(base).flatMap((dir) => rels.flatMap((rel) => bothPathForms(path.join(dir, rel))));
const PRIVATE_FILE_PATHS = [...new Set([
  ...privateUnder(os.homedir(), [
    ".ssh", ".gnupg", ".aws", ".config/gh", "Library/Keychains", ".netrc",
    ".codex/auth.json", ".claude.json", ".claude/.credentials.json",
  ]),
  ...privateUnder(REPO_ROOT, [".env.local", ".env"]),
  ...privateUnder(STATE_DIR, [
    "transcripts", "ptyhost", "gmail-oauth.json", "claude-accounts.json",
    "slack-message-media-salt", "secrets.json",
    // The API token (api-token.js) and 2.14's launch nonces.
    "api-token.json", "api-token.header", "api-launch.json",
    // Raw copies of state files (state-files.js): pre-migration backups.
    "backups",
  ]),
])];
// Inside a STATE_DIR/claude-logins/<profile>/, only the credential entries: the
// memory and plan .md files agents link to stay readable.
const CLAUDE_LOGIN_PRIVATE = new Set([".claude.json", "backups", "session-env", "shell-snapshots"]);
// .env, .env.local and .env.<anything>.local; .env.example/.sample/.template stay readable.
const PROJECT_DOTENV = /^\.env(?:\.local|\.[^/]+\.local)?$/;

function isPrivateFilePath(p) {
  if (PRIVATE_FILE_PATHS.some((entry) => isPathWithin(p, entry))) return true;
  if (PROJECT_DOTENV.test(path.basename(p))) return true;
  for (const stateDir of STATE_DIR_FORMS) {
    if (!isPathWithin(p, stateDir)) continue;
    if (path.basename(p).endsWith(".env.local")) return true;
    // A quarantined state file (`<file>.corrupt-<ts>`) is a raw copy of a
    // possibly private one.
    if (path.basename(p).includes(".corrupt-")) return true;
    // secrets.json's siblings (2.6b): its lock, the plaintext temp file of a
    // Connect's write, any copy of it.
    if (path.basename(p).startsWith("secrets.json.")) return true;
    const [top, , entry] = path.relative(stateDir, p).split(path.sep);
    if (top === "claude-logins" && entry && (CLAUDE_LOGIN_PRIVATE.has(entry) || entry.startsWith(".credentials"))) {
      return true;
    }
  }
  return false;
}

// realpath of `abs`, or of its nearest existing ancestor with the missing tail
// re-joined. Anything but a missing segment (a loop, no permission) throws.
async function realpathNearest(abs) {
  const tail = [];
  let probe = abs;
  for (;;) {
    try {
      return path.join(await fs.realpath(probe), ...tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      const parent = path.dirname(probe);
      if (parent === probe) return abs;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

// Returns the lexical absolute path (what the routes read and answer with).
async function assertFilePathAllowed(requested) {
  if (typeof requested !== "string" || !path.isAbsolute(requested)) {
    throw Object.assign(new Error("Path must be absolute."), { status: 400 });
  }
  const lexical = assertPathAllowed(requested);
  let real;
  try {
    real = await realpathNearest(lexical);
  } catch {
    throw Object.assign(new Error("Path outside allowed roots"), { status: 403 });
  }
  if (!FILE_ROOT_FORMS.some((root) => isPathWithin(real, root))) {
    throw Object.assign(new Error("Path outside allowed roots"), { status: 403 });
  }
  if (isPrivateFilePath(lexical) || isPrivateFilePath(real)) {
    throw Object.assign(new Error("This file is private."), { status: 403 });
  }
  return lexical;
}

// A Content-Disposition attachment for any file name: an ASCII fallback plus
// the RFC 5987 UTF-8 form (a raw non-Latin-1 name would make setHeader throw).
function attachmentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(String(name)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// A workspace's OWN dedicated folder — unique BY CONSTRUCTION because it is keyed
// on the opaque workspace id, so it never collides even when several workspaces
// share the same `dir` (the project/context binding, which is often a shared
// repo). It is the per-workspace "place to point to": distinct from `dir`,
// created lazily (only when create:true), and — living under WORKSPACES_ROOT, one
// of the default FILE_ROOTS — inside the wall, so terminals and the file API can
// reach it. The id is `ws_<hex>` (no path separators), safe as a single path segment.
function resolveWorkspaceHomeDir(ws, { create = false } = {}) {
  const dir = path.join(WORKSPACES_ROOT, ws.id);
  if (create) fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}
// --- Unified notification core (design: docs/designs/NOTIFICATIONS-DESIGN.md) ---
// Server-authoritative store + per-tab WS channel + native OS push. Strangler
// migration (§11): the store stands up beside the legacy per-source widgets and
// takes over one source at a time. Step 0 ships the core + the `system` source
// (health + FE-error intake) + the FE watchdog; sources follow. Kill switch:
// REPORT_VIEWER_NOTIF=0. Test seam (probes): REPORT_VIEWER_NOTIF_TEST=1 wires a
// manually-driven `test` connector behind /api/notifications/_test/*.
// NOTIF_ENABLED / NOTIF_TEST / NOTIF_CONFIG_PATH now live in config.js
// (imported above). NOTIF_DND_POLICY_EPOCH is a per-boot identity and stays here
// (see below).
// The DND-config machinery moved to ./notification-dnd-config.js.
// NOTIF_DND_POLICY_EPOCH is a per-boot identity (passed in as `epoch`); the 36h
// retention window is SHARED with the google plugin's Calendar occurrence ledger
// (core.google, 3.10), so both stay here.
const NOTIF_DND_INTERVAL_RETENTION_MS = 36 * 60 * 60 * 1000;
const NOTIF_DND_POLICY_EPOCH = randomUUID();

// State-file problems (state-files.js: a corrupt file quarantined, a newer
// version's file served read-only) become `system` cards. The DND config below
// and the notification store load inside their factories, before the store can
// carry a card, so problems queue here until the attach after the notification
// store; attach(null) (REPORT_VIEWER_NOTIF=0) sends them to the log only.
const stateProblems = createStateProblemReporter({ log: stateLog });

// --- Core extension points (plugin-core.js, phase 3 increment 3.5) ------------
// docs/agents/plugins.md "Core facades". The registries core's integration
// knowledge goes through, so a plugin's move is a cut and paste and core never
// imports a plugin. Built first: the DND list below is read from it. server.js
// registers nothing through it as owner "core" since 3.10 (the DND bells and
// WAKE readers are the google, linear and slack plugins'; the cswap spawn env,
// summary field and account router the cswap-accounts plugin's since 3.18);
// bind() hands it the stores and terminal functions right before registerAll;
// the plugin host gets it as core.extensions.
const pluginCore = createPluginCore({ manifests: PLUGINS, logger: createLogger("plugins") });
// gmail, gcal, linear, slack and reviews are the google (3.10), linear (3.11),
// slack (3.20a) and pr-reviews (3.15) plugins' manifest sources; dndSourceIds
// lists them in manifest order (google 85, linear 90, pr-reviews 95, slack 100).

// The late-bound publisher (`setPublish`) is wired once the notification store
// exists; `read()` is stat-gated so the alerting hot path doesn't re-parse a
// static config on every widget poll / alert decision. `sources` is the DND
// list: core's bells, then every manifest's, enabled or not (dndSourceIds).
// The file loads through state-files.js once, here (row notifications-config,
// roundTrip): its problems queue on stateProblems; in-session reads fail open
// and repair.
const notifDndConfig = createNotifDndConfig({
  configPath: NOTIF_CONFIG_PATH,
  epoch: NOTIF_DND_POLICY_EPOCH,
  sources: [...pluginCore.dndSourceIds()],
  intervalRetentionMs: NOTIF_DND_INTERVAL_RETENTION_MS,
  log: (...args) => notifLog.warn(...args),
  stateLog,
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: stateProblems.onProblem,
});

// Server-authoritative ack-upstream policy: a dumb FE must be physically unable
// to trigger a destructive upstream write, so the propagate decision is read
// from the persisted config keyed by widgetId — never from what the tab declared
// over the WS. v1 default: local-only (all false).
function notifWidgetPolicy(widgetId) {
  const p = notifDndConfig.read()?.widgets?.[widgetId]?.ackUpstreamPolicy || {};
  return { read: Boolean(p.read), dismiss: Boolean(p.dismiss), bulk: Boolean(p.bulk) };
}
// Grace before a degraded source mints a watchdog card (anti-spam on sleep/wake).
// Probes set this to 0 to keep their immediate-card assertions; unset = default.
const NOTIF_DEGRADED_GRACE_MS = readRow("notifications.degradedGraceMs");
// Post-wake/boot evidence quarantine (see notification-store.js wakeSettleMs).
// 0 disarms the sleep/wake machinery entirely; probes run with 0.
const NOTIF_WAKE_SETTLE_MS = readRow("notifications.wakeSettleMs");
// Machine-online check for the store's offline gate: a failed source read while
// the laptop has no external network says nothing about the source. Memoized a
// few seconds — it runs on the 5s health sweep. Link-local-only (169.254/fe80)
// does not count: that's an interface still waiting for DHCP/association.
let machineOnlineCache = { at: 0, value: true };
function machineIsOnline() {
  const t = Date.now();
  if (t - machineOnlineCache.at < 3000) return machineOnlineCache.value;
  let value = false;
  try {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if (a.internal) continue;
        if (a.family === "IPv4" && !a.address.startsWith("169.254.")) value = true;
        else if (a.family === "IPv6" && !/^fe80/i.test(a.address)) value = true;
        if (value) break;
      }
      if (value) break;
    }
  } catch {
    value = true; // fail-open: unknown = online, so real degradations stay loud
  }
  machineOnlineCache = { at: t, value };
  return value;
}
// =0 pins the store's online check to "always online" — probes assert degrade
// cards and must stay deterministic when the probe machine itself is offline.
const NOTIF_ONLINE_CHECK = readRow("notifications.onlineCheck");
// The SecretStore's boot step (config.js commitBoot, phase 2 increment 2.6a),
// after the instance lock and before any credential is read: a corrupt
// secrets.json is moved aside, the one-time import runs (the primary only), and
// `[secrets] sources ...` is logged; its cards queue on this reporter.
// Credentials are read through SECRETS from here on, never process.env:
// credentialEnv is its env-named view for the leaf helpers (slack-common.js,
// slack-events-relay.js; Linear's are the linear plugin's, 3.11).
// The same step mints this boot's API token and its files (api-token.js, 2.13):
// `[api-auth] mode=<m>` once per boot; notification clicks send the header file
// (its path is stable, so a click from before a restart still works). The
// old-peer check (2.14) runs per request, after the terminals are restored.
const { apiAuth } = commitBoot({ reporter: stateProblems, oldPeer: (shim) => apiAuthOldPeer(shim), every: lifecycleEvery });
serverLog.raw(apiAuth.modeLine());
setClickTokenHeaderFile(API_TOKEN_HEADER_PATH);
const credentialEnv = SECRETS.view();
// A probe server reads the checkout's .env.local only because every worktree
// symlinks it: those lines are the owner's, and a card for them would sit in
// every probe's notification store. It raises the card only for env files it
// named (REPORT_VIEWER_ENV_FILES); the [config] lines above are logged anyway.
const configCard = INSTANCE_MODE === "probe" && !ENV_FILES_NAMED ? null : fileDiagnosticsCard(CONFIG_DIAGNOSTICS);
if (configCard) {
  stateProblems.onProblem({ name: "config", code: "diagnostics", type: "config-diagnostics", cardKey: "config-diagnostics", ...configCard });
}
const notificationStore = NOTIF_ENABLED
  ? createNotificationStore({
      stateDir: STATE_DIR,
      backupDir: STATE_BACKUP_DIR,
      onStateProblem: stateProblems.onProblem,
      bootId: BOOT_ID,
      // The platform adapter's notifier (darwin: notification-os.js verbatim;
      // linux: notify-send; none: {ok:false, reason:"unavailable"}, no card).
      osNotify: (notification) => PLATFORM.notify(notification),
      osRemove: (target) => PLATFORM.removeNotification(target),
      getWidgetPolicy: notifWidgetPolicy,
      alertPolicyEpoch: NOTIF_DND_POLICY_EPOCH,
      getAlertPolicy: (entity) => {
        const dnd = notifDndConfig.sourceDndState(notifAlertPolicySource(entity));
        return {
          suppressed: dnd.enabled,
          epoch: dnd.epoch,
          revision: dnd.revision,
          suppressedThrough: dnd.suppressedThrough,
        };
      },
      isOnline: NOTIF_ONLINE_CHECK ? machineIsOnline : () => true,
      // Unset rows (no default) leave the store's own defaults.
      config: {
        ...(NOTIF_DEGRADED_GRACE_MS != null ? { degradedGraceMs: NOTIF_DEGRADED_GRACE_MS } : {}),
        ...(NOTIF_WAKE_SETTLE_MS != null ? { wakeSettleMs: NOTIF_WAKE_SETTLE_MS } : {}),
      },
      every: lifecycleEvery,
    })
  : null;

stateProblems.attach(notificationStore);
// A clean boot resolves the config-diagnostics card an earlier boot raised.
if (!configCard) notificationStore?.clearSystem("config-diagnostics");

if (notificationStore) {
  notifDndConfig.setPublish((policy) => notificationStore.broadcastPolicy(policy));
}

// Successful runaway kills are now deliberately silent: the original warning
// resolves, with no follow-up "killed" card. Retire records written by older
// versions at boot as well, so a lost in-memory expiry timer cannot leave one
// stuck in the watchdog forever.
if (notificationStore) {
  for (const notification of notificationStore.list({ source: "system" })) {
    if (notification.type === "runaway-killed") {
      notificationStore.resolve(notification.id, "retired");
    }
  }
}

// Leak monitor: ptyhost daemons stranded by probe/dev harnesses + launchd-
// orphaned CPU burners (the 2026-07-06 battery/pty-exhaustion incident),
// surfaced as `system` cards (watchdog pill + in-app toast, never OS push).
// Observe-only unless REPORT_VIEWER_LEAK_KILL=1 (config.js leakKillEnabled),
// which lets it auto-kill ONLY the obviously-wrong tier (≥90% CPU sustained,
// tty-less orphan, cwd rooted in the request-worktrees/tmp dirs, never
// claude/codex/ptyhost/server.js). The sweep is default-on ONLY for the
// primary instance (config.js leakSweepDefault): a dev/probe server scanning
// the global process table would see the LIVE server's daemons as foreign.
// REPORT_VIEWER_LEAK_SWEEP=1 forces on, =0 forces off; cadence and
// thresholds tune via REPORT_VIEWER_LEAK_{SWEEP_MS,CPU_PCT,KILL_CPU_PCT,MIN_AGE_SEC}.
const leakMonitor =
  notificationStore && leakSweepEnabled(LEAK_SWEEP_ENV, LEAK_SWEEP_DEFAULT)
    ? createLeakMonitor({
        reportSystem: (card) => notificationStore.reportSystem(card),
        clearSystem: (key) => notificationStore.clearSystem(key),
        listSystemCards: () => notificationStore.list({ source: "system" }),
        livePtyhostDir: path.join(STATE_DIR, "ptyhost"),
        // Unset rows (undefined) take the monitor's own defaults.
        intervalMs: readRow("leak.sweepMs"),
        cpuThreshold: readRow("leak.cpuPct"),
        minDaemonAgeSec: readRow("leak.minAgeSec"),
        // Probe seam: the monitor only ever looks at terminal hosts under this root.
        scopeRoot: readRow("leak.scopeRoot") || null,
        autoKill: LEAK_KILL_ENABLED,
        killCpuThreshold: readRow("leak.killCpuPct"),
        worktreesRoot: WORKTREES_ROOT,
        // Attribute a carded runaway to the workspace / request / system daemon
        // it came from (defined below; hoisted). Fail-open by contract.
        describeCwd: (cwd, command) => describeCwd(cwd, command),
        // Untagged: each leak-monitor line already opens with "leak-monitor:".
        log: createLogger(),
        every: lifecycleEvery,
      })
    : null;

const notifTestState = {
  returns: [],
  throws: false,
  health: "connected",
  probe: null,
  probeAdvance: null, // partials ingested DURING a probe await (simulates a race)
};
if (notificationStore && NOTIF_TEST) {
  notificationStore.registerConnector({
    source: "test",
    reconcileIntervalMs: 0, // manual — driven by bump() via the _test endpoint
    reconcile: async () => {
      if (notifTestState.throws) throw new Error("test reconcile failure");
      return notifTestState.returns;
    },
    probe: async (ids) => {
      // Deterministically simulate a concurrent ingest landing mid-probe-await,
      // so the seq-guard (don't resolve an entity that advanced during the await)
      // is testable.
      if (notifTestState.probeAdvance) {
        notificationStore.ingest("test", notifTestState.probeAdvance);
        notifTestState.probeAdvance = null;
      }
      const verdicts = new Map();
      if (notifTestState.probe) {
        for (const id of ids) {
          if (id in notifTestState.probe) verdicts.set(id, notifTestState.probe[id]);
        }
      }
      return verdicts;
    },
    health: () => ({ state: notifTestState.health }),
  });
}

// --- Workspaces (server-authoritative; design: docs/designs/WORKSPACES-DESIGN.md) ---
// The store owns composition truth (name/icon/color/dir + an ordered list of
// typed-reference items); the FE is a projection. The store + transport are
// unconditional. Test seam REPORT_VIEWER_WORKSPACES_TEST=1 exposes
// /api/workspaces/_test/*.
const WORKSPACES_TEST = readRow("test.workspaces");

// Move a path into ~/.Trash (timestamped) rather than rm -rf — deleteWithDir is
// the ONLY thing that ever touches a workspace's on-disk dir, and only when the
// user explicitly opts in, so it must be recoverable. (Workspace dirs live under
// $HOME, same volume as ~/.Trash, so a plain rename suffices.)
async function movePathToTrash(target) {
  const trash = path.join(os.homedir(), ".Trash");
  await fs.mkdir(trash, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await fs.rename(target, path.join(trash, `${path.basename(target)}-${stamp}`));
}

const workspaceStore = createWorkspaceStore({
  stateDir: STATE_DIR,
  bootId: BOOT_ID,
  registryPath: WORKSPACES_REGISTRY_PATH,
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: stateProblems.onProblem,
  workspacesRoot: WORKSPACES_ROOT,
  assertPathAllowed,
  // terminal-ref liveness for the health sweep. `terminals` is defined below;
  // this closure only runs at sweep time (post-load), so no TDZ hazard.
  terminalExists: (id) => terminals.has(id) && !terminals.get(id)?.closed,
  moveToTrash: movePathToTrash,
  every: lifecycleEvery,
});

// Transcript tail-cap semantics live in transcript-lib.js — shared with the
// daemon, which trims its own transcript with identical prelude semantics.

// The upstream guard's boot step (phase 2 increment 2.11; config.js
// upstreamAllowed over config/upstream.js's guard table). An instance that is
// not the primary reaches only loopback fakes, unless a dev instance's shell
// sets SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1: credentials reach a dev or probe
// instance only through its own store, and an integration whose upstream the
// guard refuses (an unset row is the real upstream) has each key it holds
// suppressed in the SecretStore (source suppressed, reason upstream-refused;
// an unheld key stays none), one warning naming what, never a value. A second
// Socket Mode connection for the same Slack app COMPETES with the live one
// (Slack load-balances envelopes between them), and the events relay keeps ONE
// consumer whose ACK deletes the buffered event: an abandoned ad-hoc probe once
// consumed a live DM-thread event into its throwaway state. Each Connect
// refuses the same way (refuseUpstream, 403 upstream-refused), and the socket
// supervisor and the Slack MCP research keep checking at runtime.
const UPSTREAM_REFUSED = "upstream-refused";
function suppressRefusedUpstreams() {
  // Read before suppressing (SecretStore suppress: an in-memory block). The
  // store is read once per boot, and a later Connect or sign-in is refused by
  // its route, so an unheld key needs no block.
  const refused = refusedUpstreams({ value: (key) => readRow(key), secret: (key) => SECRETS.get(key), allowed: upstreamAllowed });
  const disabled = new Map(); // integration -> [what]
  for (const { integration, what, held } of refused) {
    disabled.set(integration, [...(disabled.get(integration) || []), what]);
    SECRETS.suppress(held, UPSTREAM_REFUSED);
  }
  for (const [integration, what] of disabled) serverLog.warn(upstreamRefusedWarning(integration, what));
}
suppressRefusedUpstreams();

// A Connect's refusal when the guard refuses any of its upstreams: 403
// {ok:false, code:"upstream-refused", error} naming the mode, its reason and
// the fix. Before any upstream call or write; true when it answered.
function refuseUpstream(res, what, urls) {
  if (urls.every((url) => upstreamAllowed(url))) return false;
  res.status(403).json({ ok: false, code: UPSTREAM_REFUSED, error: upstreamRefusal(what) });
  return true;
}
// The settings store's boot step (config/settings.js, phase 2 increment 2.9a):
// after the Slack wall above, so a walled Slack token reads unconfigured, and
// after config.js's commitBoot (the secrets import ran). A missing
// settings.json is created here (adopt-current when workspaces.json existed
// as config.js loaded, before the workspace store's restore could move a
// corrupt one aside; else first-run); its cards queue on stateProblems, and a
// later write clears its write-failed card. Nothing reads a setting
// for behaviour here: config.js's RESOLVED took its boot layer at load, and
// the integration gates (2.9b, integrationEnabled) read SETTINGS.live.
SETTINGS.commitBoot({ reporter: stateProblems });
// The budget preset (config.js BUDGETS, phase 5 increment 5.13, D16) this boot
// resolved its budget rows under, and the transcript tail it gives new
// daemons. commitBoot above recorded the preset in settings.json when missing.
bootMark("budgets", { preset: BUDGETS.preset, rule: BUDGETS.rule, transcriptTailBytes: TRANSCRIPT_TAIL_BYTES });
// Hooks-first agent state (phase 4 increment 4.26; agent-activity.js): a
// restart-required settings row, read once here through SETTINGS.live (process
// > settings.json > the default, shadow; at boot the same answer as the
// loader's boot layer), so a change takes effect at the next restart. Logged
// once, with the mode only.
const AGENT_STATE_MODE = SETTINGS.live("agents.stateMode");
agentsLog.info(`[agent-state] mode=${AGENT_STATE_MODE}`);

// --- The server plugin host (plugin-host.js, phase 3 increment 3.3) ------------
// docs/agents/plugins.md. Each plugins/<id>/ manifest's state is decided ONCE,
// here (after the settings store's boot step, so settings.json is the one this
// boot keeps): on, off, unavailable, or failed later by a throw in its
// register() or a boot hook. The host is wired in at fixed slots, each marked
// "plugin host": the dispatcher right after express.json, the error handler's
// first question, registerAll() beside registerNotificationConnectors(), the
// four boot phases and the stop/flush step in the lifecycle table, the upgrade
// router's plugin stage, the shutdown's socket sweep and SSE end loop, and
// /api/config's `plugins` and GET /api/plugins. With no plugin each one passes
// through, so the server behaves as it did before the host.
//
// Its `config` input: config.js's installed resolution per config/schema.js
// row (process > env file > settings.json's boot layer (2.9b) > default),
// read through config/env.js: readRow gives a row's value, readRowOrigin the
// layer it came from and the env name read there (a reason names it). The
// host reads settings.json itself, through `settings`, and takes a "settings"
// source as that layer. No credential is in either view (config.js keeps them
// out).
let pluginEnvSpellings = null;
// runShutdown's ref'd hard cap. Declared here, ahead of the other shutdown
// timing constants (below runShutdown), because the host bounds each plugin's
// async onStop by it.
const SHUTDOWN_CAP_MS = 1500;
// The events socket (src/server/http/events-socket.js, 5.18; its transport is
// wired with the other sockets below). Built here, ahead of the host: core owns
// it and hands the host only its publisher (5.19), through which each plugin
// whose manifest says `events: true` publishes its push topic (requests and
// slack: what their SSE streams carry). Building it starts nothing.
const eventsSocket = createEventsSocket({
  bootId: BOOT_ID,
  terminalSummaries,
  every: (name, ms, fn) => lifecycle.every(name, ms, fn),
  log: eventsLog,
});
// Storage and retention (src/server/core/retention.js, phase 5 increment 5.14):
// bytes per category of the state dir, what the providers would remove or trim
// (src/server/terminals/retention.js: orphan, idle and budget transcripts; 5.15:
// the state files' quarantine and backups, the requests' run logs and Reviews'
// launch receipts), and when that happens. Built here, ahead of the plugin
// host: core owns it and hands the host only register/unregister (5.15), as it
// hands it the events publisher. retention.mode resolves `report` on an
// install from before 5.13 (the legacy preset; idle days, the budget, the
// run-log cap and days resolve 0, off there): the passes only compute, and
// only Apply now acts. Never a notification or a system card. The pass starts
// from the lifecycle entry `retention` once the terminal restore settles, then
// runs every 24 h (lifecycle.every).
const retentionLog = createLogger("retention");
// Only a line that names the mode arms enforce (retentionPolicy's "env"): a
// blank one (`SCRIPTORIUM_RETENTION=`) or an invalid one resolves the preset's
// default, so it counts as the default here too.
const RETENTION_MODE_SOURCE = (() => {
  const source = readRowSource("retention.mode");
  if (source !== "process" && source !== "file") return source;
  if (readRowText("retention.mode") === "") return "default";
  return CONFIG_DIAGNOSTICS.some((d) => d.key === "retention.mode" && d.code === "invalid") ? "default" : source;
})();
const retention = createRetention({
  stateDir: STATE_DIR,
  config: {
    mode: readRow("retention.mode"),
    modeSource: RETENTION_MODE_SOURCE,
    preset: BUDGETS.preset,
    presetRule: BUDGETS.rule,
    storedBudgets: () => SETTINGS.current()?.budgets ?? null,
    arm: (at) => SETTINGS.armBudgetEnforce(at),
  },
  log: retentionLog,
  lifecycle,
  whenReady: () => host.whenRestoreSettled(),
  // Probe seam: hold before each act, so a probe can connect a viewer mid-pass.
  holdMs: INSTANCE_MODE === "probe" ? readRow("test.retentionHoldMs") : 0,
});
// Every HTTP route and middleware as it registers (4.5a): app's below, each
// plugin router's in the host. A probe instance serves it at GET
// /api/_test/routes.
const routeTable = createRouteTable();
// The one upgrade listener (assigned with the routes below); the route-table
// seam lists its paths at request time.
let upgradeRouter = null;
const pluginHost = createPluginHost({
  manifests: PLUGINS,
  caps: CAPS,
  config: {
    value: (key) => readRow(key),
    source: (key) => readRowOrigin(key).source,
    spelling: (key) => readRowOrigin(key).spelling ?? undefined,
    keyOf: (env) => (pluginEnvSpellings ??= spellingIndex(SCHEMA)).get(env)?.key ?? null,
    // config.js live(key): process > file > settings.json now > default.
    live: (key) => SETTINGS.live(key),
  },
  settings: { value: (key) => settingsValue(SETTINGS.current(), key) },
  platform: PLATFORM,
  mode: INSTANCE_MODE,
  core: {
    stateDir: STATE_DIR,
    secrets: SECRETS,
    logger: createLogger("plugins"),
    createLogger,
    shutdownCapMs: SHUTDOWN_CAP_MS,
    isShuttingDown: () => shuttingDown,
    routeTable,
    // The core facades each ctx carries (3.5).
    extensions: pluginCore,
    // ctx.events.publish's way onto the events socket (5.19).
    events: eventsSocket.publisher,
    // ctx.retention.register's way onto the retention core (5.15).
    retention: { register: (provider) => retention.register(provider), unregister: (id) => retention.unregister(id) },
    // ctx.timers.every's way onto the lifecycle registry (5.26): named
    // "<plugin id>.<name>", listed in /api/diagnostics; guarded() owns its
    // errors, so isFatal never sees one.
    every: lifecycleEvery,
    // ctx.services.get(name) for every plugin: this boot's id as /api/config
    // serves it, the checkout, the state dir and the listen port (the requests
    // plugin, 3.17); the state-file problem card and the terminals' PATH (the
    // usage plugin, 3.9); the viewer's Claude hook settings file (--settings)
    // and config.js AGENT_RESUME_ASSUME_YOLO (the cswap-accounts plugin, 3.18,
    // which provides claude.inferenceGateway and claude.backgroundLease itself).
    services: {
      "core.bootId": BOOT_ID, "core.repoRoot": REPO_ROOT, "core.stateDir": STATE_DIR, "core.port": PORT,
      "core.stateProblems": stateProblems.onProblem, "core.terminalPath": TERMINAL_PATH,
      // The pr-reviews plugin's checkout and launch wall (3.15).
      "core.assertPathAllowed": assertPathAllowed,
      "core.claudeSettings": VIEWER_CLAUDE_SETTINGS, "core.resumeAssumeYolo": AGENT_RESUME_ASSUME_YOLO,
      // The slack, linear and google plugins' core handles (3.20a, 3.11,
      // 3.10): functions, read in their register().
      "core.slack": slackCoreDeps,
      "core.linear": linearCoreDeps,
      "core.google": googleCoreDeps,
    },
  },
});

// --- WAKE task system (server-authoritative; design: docs/designs/TASKS-DESIGN.md) ---
// The cool + hot lanes: task-store.js (canonical entity, surfacing engine, both
// lanes), task-adapters.js (activity-cursor wake signal), the WS/HTTP transport +
// hot-lane subscriber below, and the FE popup (public/js/wake.js). OPT-IN, default
// OFF (REPORT_VIEWER_TASKS=1) — off means no store, no sweep, no tasks.json, and
// the endpoints/FE surfaces are safe no-ops. Test seam
// REPORT_VIEWER_TASKS_TEST=1 exposes /api/tasks/_test/*.
const TASKS_ENABLED = readRow("features.tasks");
const TASKS_TEST = readRow("test.tasks");
// Crash seams (TASKS_TEST only): SIGKILL at one step of the /signal
// write-ahead protocol, or after the boot spool replay persists a task.
const TEST_CRASH_SIGNAL_BEFORE_COMMIT = readRow("test.crashSignalBeforeCommit");
const TEST_CRASH_SIGNAL_AFTER_SEMANTIC = readRow("test.crashSignalAfterSemantic");
const TEST_CRASH_SIGNAL_AFTER_COMMIT = readRow("test.crashSignalAfterCommit");
const TEST_CRASH_AFTER_SPOOL_TASK = readRow("test.crashAfterSpoolTask");
let taskStoreTestSaveFailuresRemaining = 0;
let taskStoreTestSavePassesBeforeFailure = 0;
// Source adapters (activity-cursor reads) are built later, once the warm caches
// they read are declared; the store references them through this hoisted binding
// so getActivityTs is resolved at SWEEP time (post-boot), never at construction.
let taskAdapters = null;

// --- WAKE wake notifications (docs/designs/TASKS-DESIGN.md 2026-10-08) --------
// Sleep is the user's notification system, so every dormant->awake return
// notifies like an agent "Work completed": one `wake:<taskId>` card in the
// notification store (in-app toast + list card + OS push when away; the card
// click routes to the source — mapTaskWake in notification-sources.js). One
// alert per wake episode (ts = lastWake.at). The coupling is one-way: a task
// disposition resolves its card; reading/dismissing the card never touches the
// task. Not a NOTIF_DND_SOURCES member: a date/backstop/parole wake is a
// self-set alarm, like agent alerts (the global OS switch still applies); an
// ACTIVITY wake (the source itself moved) answers to that source's own DND bell
// (notifAlertPolicySource).
// A card is born and stays live only while its task sits where the wake put it
// (tray, or open for a hot loop). Any verdict the user takes (pick into
// Today, sleep, wait, park, done, drop, a hot clear) ends the episode and
// resolves the card (recalling its push); the floor never births one for a
// task already handled during the boot quiet window.
const WAKE_CARD_LIVE_STATES = new Set(["tray", "open"]);
// Boot policy. Wakes that came due while the server was down surface in
// taskStore.start()'s first sweep, before any tab reconnects, and the Slack
// wake manager sweeps again seconds later — a push then would be an OS-only
// buzz into an app nobody has reopened yet. So from boot until this long after
// taskStore.start(), onWake does not push. The episode's alert stays OWED on
// the task (lastWake.notified false, persisted) until a push delivers it, so
// the `wake` floor right after the window delivers it as a push — after a
// second restart inside the window, or a suspend that outlasts it, too.
// Probe seam (TASKS_TEST only): REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS.
const WAKE_NOTIFY_BOOT_QUIET_MS = TASKS_TEST ? readRow("tasks.wakeNotifyQuietMs") : 30000;
let wakeNotifyQuietUntil = Infinity; // set from the listen callback

function wakeTaskOnReviewTerminal(task) {
  const ref = task?.sourceRef;
  if (ref?.source !== "agent" || typeof ref.key !== "string") return false;
  return isReviewTerminal(terminals.get(ref.key));
}

// An ACTIVITY return: the task's source moved (not a timer, not the user).
function wakeIsActivityReturn(reason) {
  return reason === "watermark" || reason === "signal" || reason === "resurface";
}

function wakeNotifyEligible(task) {
  const wake = task?.lastWake;
  if (!wake || !Number.isFinite(wake.at)) return false;
  // The user's own wake/pick, and the evidence-confirm surface, are not alarms.
  if (wake.reason === "manual" || wake.reason === "confirm") return false;
  // Any activity return of an agent-terminal task (a typed hot reopen, and the
  // dropped resurface the store still allows): the agent:<terminal> card owns
  // agent events, so a wake card would alert twice for one (or, for the user's
  // own typing, alert them for nothing). The store already returns
  // asleep/waiting/parked agent tasks by date only; this is the second wall.
  if (task.sourceRef?.source === "agent" && wakeIsActivityReturn(wake.reason)) return false;
  // A typed hot reopen; `from` keeps this true after a pick bridges the loop to
  // the cool lane (a cool wait's signal is from waiting).
  if (wake.reason === "signal" && (task.lane === "hot" || wake.from === "asleep")) return false;
  if (!WAKE_CARD_LIVE_STATES.has(task.state)) return false;
  // Review terminals stay out of OS push and WAKE (pr-reviews invariant).
  return !wakeTaskOnReviewTerminal(task);
}

// The notification-store alert policy source for an entity: its own, except a
// `wake` card for an ACTIVITY return answers to its task's source bell (Slack,
// Linear, Gmail...: the source's own card for that same event is under that
// DND too). A date/backstop/parole wake has none (null: never DND'd).
function notifAlertPolicySource(entity) {
  if (entity?.source !== "wake") return entity?.source;
  return wakeIsActivityReturn(entity.raw?.reason) ? entity.raw?.source || null : null;
}

// Deliver an episode's alert as a PUSH ingest (never fromReconcile, so the
// notification store's boot-backlog rule cannot silence an owed alert), then
// record it delivered. A repeat for a card already on this ts is a no-op ingest.
function pushTaskWake(task) {
  const partial = mapTaskWake(task);
  if (!partial) return;
  notificationStore.ingest("wake", [partial]);
  taskStore?.markWakeNotified(task.id, task.lastWake.at);
}

function notifyTaskWake(task) {
  if (!notificationStore || !wakeNotifyEligible(task)) return;
  if (Date.now() < wakeNotifyQuietUntil) return; // boot: owed; the floor delivers it
  pushTaskWake(task);
}

function resolveTaskWakeCard(taskId) {
  if (!notificationStore) return;
  const id = `wake:${taskId}`;
  const card = notificationStore.get(id);
  // resolve() re-recalls the OS alert even on a resolved card; skip the repeat.
  if (card && card.state !== "resolved-upstream") notificationStore.resolve(id, "cleared");
}

// The `wake` connector's floor (30s). Delivers, as a push, every eligible
// episode whose alert is still OWED (lastWake.notified false: the boot quiet
// window held it, whatever its age and however many restarts since), and
// resolves a live card whose task is gone, no longer awake, or on a different
// episode — a server-owned resolve on authoritative task state, like the agent
// orphan self-heal. A delivered episode is never offered again, so the floor
// never re-alerts one; it returns no reconcile offers of its own.
function reconcileWakeCards() {
  if (!notificationStore) return [];
  if (taskStore && Date.now() < wakeNotifyQuietUntil) return [];
  for (const task of taskStore?.list() || []) {
    if (task.lastWake?.notified === false && wakeNotifyEligible(task)) pushTaskWake(task);
  }
  for (const card of notificationStore.list({ source: "wake" })) {
    if (card.state === "resolved-upstream") continue;
    const task = taskStore?.get(card.raw?.taskId || card.id.slice("wake:".length));
    if (task && wakeNotifyEligible(task) && task.lastWake.at === card.ts) continue;
    notificationStore.resolve(card.id, "cleared");
  }
  return [];
}

const taskStore =
  TASKS_ENABLED || TASKS_TEST
    ? createTaskStore({
        stateDir: STATE_DIR,
        bootId: BOOT_ID,
        logger: createLogger("tasks"),
        // Wake notifications (above): push on a return, resolve on a disposition.
        // A disposition also ends an episode whose alert the quiet window still
        // owed: the user already handled it, so no floor may deliver it later.
        onWake: (task) => notifyTaskWake(task),
        onDelta: (task, { removed } = {}) => {
          if (!removed && WAKE_CARD_LIVE_STATES.has(task.state)) return;
          resolveTaskWakeCard(task.id);
          if (!removed && task.lastWake?.notified === false) {
            taskStore?.markWakeNotified(task.id, task.lastWake.at);
          }
        },
        // tasks.json / tasks-history.json load through loadStateFile. A corrupt
        // one is quarantined aside (the only copy, for hand recovery) and that
        // half boots empty, under a FRESH `tasks-state-corrupt:<file>` system
        // card per quarantine (the reporter clears before it reports, so a
        // dismissed card cannot swallow a later corruption). A newer version's
        // is served read-only (neither file is saved this session) under a
        // `state-file:tasks[-history]:newer` card. NOTE: the Slack wake manager
        // then prunes registry entries whose watch task is gone (an emptied
        // half); a hand recovery re-baselines them.
        backupDir: STATE_BACKUP_DIR,
        onStateProblem: stateProblems.onProblem,
        // The universal wake signal (design §Ingestion): a deferred task with a
        // sourceRef wakes early when its source's activity cursor passes the
        // captured watermark. Fail-open — null keeps the date backstop.
        getActivityTs: (ref) => (taskAdapters ? taskAdapters.getActivityTs(ref) : null),
        // A slept waiting-for-input loop its date or the user's wake reopens
        // keeps auto-on-resume only while its terminal is still blocked on a
        // prompt (task-store reopenHot). `terminals` is defined below; only a
        // sweep or a verb reads this, after boot.
        isHotWaiting: (terminalId) => {
          const session = terminalId ? terminals.get(terminalId) : null;
          return Boolean(session && !session.closed && session.activity?.state === "waiting");
        },
        // probe (evidence-resolution) is intentionally unwired in v1 — see
        // task-adapters.js: the passive caches can't cheaply prove the user's
        // OWN action (reading != doing). The store's date/watermark wakes stand.
        shouldFailSave: () => {
          if (!TASKS_TEST || taskStoreTestSaveFailuresRemaining <= 0) {
            return false;
          }
          if (taskStoreTestSavePassesBeforeFailure > 0) {
            taskStoreTestSavePassesBeforeFailure -= 1;
            return false;
          }
          taskStoreTestSaveFailuresRemaining -= 1;
          return true;
        },
        every: lifecycleEvery,
      })
    : null;

// FE terminal renderer: WebGL addon (opt-in). Draws to a canvas — sidesteps
// the DOM-renderer damage-tracking staleness under the UI-scale zoom pair and
// cuts main-thread repaint cost ~3x. The FE falls back to the DOM renderer
// per terminal on context-creation failure or context loss.
const WEBGL_TERMINALS = readRow("terminal.webgl");
// Scrollback rows of every browser xterm (5.20a): an int row, so always a
// number in 1000..200000 (5.20: 20000 by default, 50000 under the legacy
// budget preset); the FE reads it with `?? 50000` for an older server.
const BROWSER_SCROLLBACK = readRow("terminal.browserScrollback");
// 5.9: /api/config autoReload (the stale-FE banner's hidden-tab reload).
const FE_AUTO_RELOAD = readRow("fe.autoReload") === true;

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".avif",
]);

const MIME_BY_EXTENSION = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".avif", "image/avif"],
]);

// File-picker / arbitrary-file viewing (design: file-picker-feature). The picker
// lists directories and the file windows fetch content through the FILE_ROOTS
// wall — categorise so the FE picks a renderer (md -> marked, pdf -> <embed>,
// image -> <img>, text/code -> <pre>, else download placeholder).
const PDF_EXTENSIONS = new Set([".pdf"]);
const TEXT_EXTENSIONS = new Set([
  ".txt", ".text", ".log", ".json", ".jsonc", ".ndjson", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".css", ".scss", ".less", ".html", ".htm", ".xml",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".sh", ".bash", ".zsh",
  ".fish", ".py", ".rb", ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".java", ".kt", ".swift", ".php", ".lua", ".vim", ".sql", ".graphql", ".gql",
  ".env", ".diff", ".patch", ".csv", ".tsv", ".r", ".pl", ".tex", ".rst",
]);
// Directories never worth walking for the recursive fuzzy index.
const FUZZY_IGNORE_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", ".next", ".cache",
  ".turbo", "vendor", "target", ".venv", "venv", "__pycache__", ".DS_Store",
]);
const MAX_TEXT_BYTES = 5 * 1024 * 1024; // text/markdown read-into-memory cap
const MAX_DIR_ENTRIES = 5000; // single-level listing cap
const MAX_FUZZY_ENTRIES = 8000; // recursive fuzzy-index cap

function fileExtensionOf(name) {
  // path.extname(".env") === "" — treat a leading-dot name as its own extension
  // so dotfiles still categorise as text.
  const ext = path.extname(name).toLowerCase();
  if (ext) return ext;
  if (name.startsWith(".") && !name.includes(".", 1)) return name.toLowerCase();
  return "";
}

function fileCategory(name) {
  const ext = fileExtensionOf(name);
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (PDF_EXTENSIONS.has(ext)) return "pdf";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  // Extensionless files in dev trees are usually text (Makefile, Dockerfile,
  // LICENSE, README, .env…). Render them as text; the content endpoint sniffs
  // for NUL bytes and 422s genuinely-binary payloads so the FE can fall back.
  if (!ext) return "text";
  return "binary";
}

// The terminal registry (terminals Map + atomic serialize/save/read) is a DI
// factory now (terminal-registry.js). Its boot load (restoreTerminalSessions, in
// the listen callback) goes through loadStateFile, and its corrupt/newer problems
// become system cards through stateProblems (the corrupt one under the legacy key
// terminal-registry-corrupt); writeAtomicJson/quarantineCorruptFile come from
// ./atomic-json.js and TERMINAL_REGISTRY_PATH from config.js. A terminals.json
// problem (corrupt, newer, a failed backup; at boot or at runtime) also latches
// the retention orphan rule off for this boot (5.14,
// src/server/terminals/retention.js): the registry may not name every terminal
// then.
let terminalRegistryProblem = null;
const registry = createTerminalRegistry({
  registryPath: TERMINAL_REGISTRY_PATH,
  writeAtomicJson,
  quarantineCorruptFile,
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: (problem) => {
    if (problem?.name === "terminals") terminalRegistryProblem ||= String(problem.code || "problem");
    return stateProblems.onProblem(problem);
  },
});
const {
  terminals,
  saveTerminalRegistry,
} = registry;

// The terminal HOST layer (geometry, deliver queue, ptyhost spawn+attach,
// close, restore) is a DI factory now (terminal-host.js). Its host->activity/
// recovery calls are late-bound via host.setHooks(...) further below, once those
// still-inline functions exist. existingDirOr/assertPathAllowed are hoisted
// server.js helpers; the destructured methods keep every existing call site intact.
const host = createTerminalHost({
  registry,
  existingDirOr,
  assertPathAllowed,
  isShuttingDown: () => shuttingDown,
});
const {
  createTerminalSession,
  closeTerminalSession,
  hibernateTerminalSession,
  wakeTerminalSession,
  restoreTerminalSessions,
  startRestoredTerminalAttach,
  needsPtyhostAttach,
  composeSessionReplay,
  deliverTerminalMessage,
  sendTerminalMessage,
  broadcastTerminalMessage,
  sendTerminalKey,
  terminalGeometryMessage,
  applyTerminalGeometry,
  broadcastTerminalGeometry,
  attachTerminalPty,
  isEphemeralTerminalInput,
  runViewerSnapshot,
  sessionSocketPath,
  // Lazy mirror seeding (item 10): every grid read goes through mirrorForRead
  // (null while unseeded or version-blocked); a connect promotes first.
  mirrorForRead,
  mirrorPendingSplice,
  promoteMirrorForViewer,
  mirrorSeedStats,
  // Item 10b: a viewer's first replay parses ahead of other mirror work.
  beginViewerDemand,
  endViewerDemand,
  markFirstViewerReplay,
  releaseMirrorDemands,
} = host;

// --- Reviews host wiring -------------------------------------------------------
// Review agent sessions are ordinary terminals kept OFF the hot path: no agent
// cards or OS pushes, no WAKE hot items, no workspace activity. They surface only
// through the Reviews service's own 'reviews' notification source. The durable
// marker is the registry purpose flag; a reviewOwners owner (the pr-reviews
// plugin's ownsTerminal, 3.15) covers a session not stamped yet (a rediscovered
// daemon, a legacy session before the boot migration).
function isReviewTerminal(session) {
  if (!session) return false;
  return session.purpose === "review" || pluginCore.isReviewOwned(session.id);
}

// The service's own input path (phrase paste, Enter, a resume command). It
// mirrors the WS input write but deliberately skips observeAiInput: the app's
// typing guess must never fake a "running" turn, so a send is confirmed only by
// the agent's own busy output or hook signal (session.busyEvidenceAt).
function writeTerminalInput(session, data) {
  if (!session || session.closed || session.exitedAt || session.hibernatedAt || session.readOnly || !session.ptyProcess) return false;
  if (typeof data !== "string" || !data) return false;
  const ephemeral = session.host === "ptyhost" && isEphemeralTerminalInput(data);
  if (session.ptyProcess.write(data, { ephemeral }) === false) return false;
  if (!ephemeral) {
    session.shellInputAt = Date.now();
    // Intervening input invalidates an earlier Up-history submit candidate,
    // exactly like a named FE key.
    session.aiInputHistoryRecall = null;
  }
  return true;
}

// One async `ps` shared by every review projection. A GET only schedules a
// refresh (it never awaits one, and the /signal path never touches it); a
// sample older than REVIEW_PS_TRUST_MS is not used at all. A sample is dated
// when its `ps` started, so it never post-dates the process state it saw.
// There is deliberately no background timer (a full `ps` every few seconds for
// as long as a review session lives costs battery): past the trust window
// terminalReviewState falls back to the activity machine's synchronous view,
// which agrees with ps once Codex has exited.
const REVIEW_PS_REFRESH_MS = 2000;
const REVIEW_PS_TRUST_MS = 10_000;
let reviewPsMemo = { at: 0, output: null, bySocket: new Map() };
let reviewPsRefresh = null;
let reviewPsHold = false; // test seam (_test/review-ps): no new sample while held
function refreshReviewProcessTree() {
  if (!reviewPsRefresh && !reviewPsHold) {
    const startedAt = Date.now();
    reviewPsRefresh = listProcessTree({ execFile: PLATFORM.exec })
      .then((output) => {
        reviewPsMemo = { at: startedAt, output, bySocket: new Map() };
      })
      .catch(() => {
        /* keep the previous sample; its age decides whether it is trusted */
      })
      .finally(() => {
        reviewPsRefresh = null;
      });
  }
  return reviewPsRefresh || Promise.resolve();
}

// The interactive shell is the host's direct tty child; it owns the terminal's
// foreground process group exactly when no job (an agent or any command) runs.
function psShellForeground(output, socketPath) {
  const rows = [];
  const hostPids = new Set();
  for (const line of String(output || "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    rows.push(match);
    if (match[6].includes(socketPath)) hostPids.add(match[1]);
  }
  for (const [, , ppid, pgid, tpgid, tty] of rows) {
    if (!hostPids.has(ppid) || isNoTty(tty)) continue;
    return Number(tpgid) > 0 && Number(pgid) === Number(tpgid);
  }
  return null;
}

// {at, codexForeground, shellForeground} for one session from a trusted sample,
// or null. Parsed once per sample and socket.
function reviewProcessState(session, { maxAgeMs = REVIEW_PS_TRUST_MS, refresh = true } = {}) {
  if (refresh && Date.now() - reviewPsMemo.at >= REVIEW_PS_REFRESH_MS) void refreshReviewProcessTree();
  if (reviewPsMemo.output == null || Date.now() - reviewPsMemo.at > maxAgeMs) return null;
  const socketPath = sessionSocketPath(session);
  if (!reviewPsMemo.bySocket.has(socketPath)) {
    reviewPsMemo.bySocket.set(socketPath, {
      at: reviewPsMemo.at,
      codexForeground:
        psTreeAgentDetails(reviewPsMemo.output, [socketPath]).get(socketPath)?.provider === "codex",
      shellForeground: psShellForeground(reviewPsMemo.output, socketPath),
    });
  }
  return reviewPsMemo.bySocket.get(socketPath);
}

// Shell-at-prompt proof (resume safety): the rc's hooks are live, the last
// precmd answered the last preexec, nothing was typed since that prompt, no
// agent holds the line, and ps shows the shell owning the tty foreground. The
// marker stamps are memory-only, so after a server restart this stays false
// until the shell draws its next prompt.
function reviewShellAtPrompt(session, processState) {
  if (!session || session.closed || session.exitedAt || !session.hooksReady || session.aiSession) {
    return false;
  }
  const precmdAt = Number(session.shellPrecmdAt) || 0;
  if (!(precmdAt > (Number(session.shellPreexecAt) || 0))) return false;
  if ((Number(session.shellInputAt) || 0) > precmdAt) return false;
  return processState?.shellForeground === true;
}

// Synchronous proof that no agent holds the line: the activity machine cleared
// aiSession, and either the provider's exit was recorded or zsh drew a prompt
// after the last command started. Returns the time that proof dates from (a ps
// sample older than it predates the exit), or null without proof.
function reviewAgentLeftForegroundAt(session) {
  if (session.aiSession) return null;
  const preexecAt = Number(session.shellPreexecAt) || 0;
  const precmdAt = Number(session.shellPrecmdAt) || 0;
  const resume = normalizeAgentResume(session.agentResume);
  const exited = resume?.foregroundActive === false;
  if (!exited && !(precmdAt > preexecAt)) return null;
  return Math.max(preexecAt, precmdAt, exited ? Date.parse(resume.updatedAt) || 0 : 0);
}

// The Reviews projection's per-terminal view: cached fields only (activity
// state, evidence stamps, agentResume, the ps memo), never a mirror read.
function terminalReviewState(session) {
  if (!session) {
    return {
      alive: false, exited: true, hibernated: false, activityState: null, codexForeground: false,
      shellAtPrompt: false, agentSessionId: null, busyEvidenceAt: null,
      idleEvidenceAt: null, waitingAt: null, inputAt: null, canResume: false, sendInFlight: false,
    };
  }
  // A hibernated session has no process: not alive, not exited (it wakes).
  const hibernated = !session.closed && !session.exitedAt && Boolean(session.hibernatedAt);
  const alive = !session.closed && !session.exitedAt && !hibernated;
  const resume = normalizeAgentResume(session.agentResume);
  const agentSessionId = resume?.provider === "codex" ? resume.sessionId || null : null;
  const processState = alive ? reviewProcessState(session) : null;
  const leftForegroundAt = alive ? reviewAgentLeftForegroundAt(session) : null;
  // A recorded exit or a fresh prompt beats ps; only a sample taken after that
  // proof can still show Codex. Without a trusted sample, fall back to the
  // activity machine's preexec/precmd view (aiSession); with no agent there
  // either, Codex is absent once the boot process-table reconcile settled.
  let codexForeground;
  if (!alive) codexForeground = false;
  else if (leftForegroundAt != null) {
    codexForeground = processState?.codexForeground === true && processState.at > leftForegroundAt;
  } else if (processState) codexForeground = processState.codexForeground;
  else if (session.aiSession?.kind === "codex") codexForeground = true;
  else codexForeground = session.aiSession || session.agentBootReconcilePromise ? null : false;
  const shellAtPrompt = alive && reviewShellAtPrompt(session, processState);
  return {
    alive,
    exited: Boolean(session.exitedAt),
    hibernated,
    activityState: session.activity?.state || null,
    codexForeground,
    shellAtPrompt,
    agentSessionId,
    busyEvidenceAt: session.busyEvidenceAt ?? null,
    idleEvidenceAt: session.idleEvidenceAt ?? null,
    waitingAt: session.waitingAt ?? null,
    inputAt: Number.isFinite(session.shellInputAt) ? session.shellInputAt : null, // the last typed input (ms)
    canResume: alive && Boolean(agentSessionId) && codexForeground === false && shellAtPrompt,
    // The send mutex is the service's own; the host has nothing in flight.
    sendInFlight: false,
  };
}

function realpathOr(dir) {
  try {
    return fsSync.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

// Type the exact recorded `codex resume <uuid> …` command into a review
// terminal whose Codex exited. Reuses agent recovery's command builder and
// resume claim; refuses unless a fresh ps sample, the shell markers and (when
// available) the mirror all show an idle prompt, so a resume command can never
// be typed into a busy shell or onto a half-typed line.
async function resumeAgentInTerminal(session) {
  if (!session || session.closed || session.exitedAt || session.hibernatedAt || !session.ptyProcess) {
    return { ok: false, code: "not-resumable", detail: "terminal-gone" };
  }
  const resume = normalizeAgentResume(session.agentResume);
  if (resume?.provider !== "codex" || !resume.sessionId) {
    return { ok: false, code: "not-resumable", detail: "missing-session-id" };
  }
  await refreshReviewProcessTree();
  const screen = mirrorForRead(session);
  if (session.screen && !session.screen.broken && !screen) {
    return { ok: false, code: "shell-not-ready" }; // unseeded/frozen grid reads as an empty prompt
  }
  const view = screen ? await screen.readViewport() : null;
  if (view) {
    const after = String(view.lines[view.cursorRow] || "").slice(view.cursorCol);
    if (view.alt || after.trim()) return { ok: false, code: "shell-not-ready" };
  }
  // A read parked behind a viewer's first replay (item 10b) can outlast the
  // sample's 3s trust below: take a fresh one rather than refuse.
  if (Date.now() - reviewPsMemo.at > REVIEW_PS_REFRESH_MS) await refreshReviewProcessTree();
  // Re-check synchronously right before the write (the awaits above yield; any
  // input typed meanwhile is newer than the last precmd and fails the proof).
  const processState = reviewProcessState(session, { maxAgeMs: 3000, refresh: false });
  if (!reviewShellAtPrompt(session, processState) || processState.codexForeground) {
    return { ok: false, code: "shell-not-ready" };
  }
  // The built command carries its own `-C <cwd>`, so the shell's cwd is moot.
  const launch = buildAgentResumeLaunch(
    { ...session.agentResume, foregroundActive: true },
    {
      codexThreadState: recovery.readCodexThreadState(resume.sessionId),
      assumeYolo: AGENT_RESUME_ASSUME_YOLO,
    },
  );
  if (!launch.ok) return { ok: false, code: "not-resumable", detail: launch.errorCode || "blocked" };
  if (!recovery.claimAgentResume(session, launch.spec)) {
    return { ok: false, code: "not-resumable", detail: "duplicate-session" };
  }
  if (!writeTerminalInput(session, `${launch.command}\r`)) {
    releaseAgentResumeClaim(session);
    return { ok: false, code: "input-rejected" };
  }
  return { ok: true };
}

// Hibernate a review terminal whose PR is done (the Reviews sweep): the daemon,
// shell, Codex and its tool servers end; the registry entry, transcript and
// Codex session id stay, so a Restore resumes the same conversation.
async function hibernateReviewTerminal(id) {
  const session = terminals.get(id);
  if (!isReviewTerminal(session)) return false;
  return hibernateTerminalSession(id);
}

// Whether the sweep may hibernate it at all: a ptyhost daemon, and a fresh ps
// sample showing the shell or Codex holding the tty. Any other foreground job
// (a test run, a dev server) is use the activity machine never sees; no
// trusted sample is a no.
async function reviewTerminalHibernatable(id) {
  const ready = (session) =>
    isReviewTerminal(session) && !session.closed && !session.exitedAt && !session.hibernatedAt && !session.readOnly &&
    session.host === "ptyhost";
  if (!ready(terminals.get(id))) return false;
  if (Date.now() - reviewPsMemo.at > REVIEW_PS_REFRESH_MS) await refreshReviewProcessTree();
  const session = terminals.get(id);
  if (!ready(session)) return false;
  const state = reviewProcessState(session, { refresh: false });
  return state?.shellForeground === true || state?.codexForeground === true;
}

// Restore a hibernated review terminal: a fresh shell over the kept history
// that resumes the recorded Codex session (agent recovery types nothing; the
// shell's rc runs the resume command, the post-reboot path). A hibernation
// still ending the old daemon (session.hibernating) is a no, as in
// wakeTerminalSession (Reviews serialize the two per PR anyway).
function restoreReviewTerminal(id) {
  const session = terminals.get(id);
  if (!isReviewTerminal(session) || session.closed || session.exitedAt || !session.hibernatedAt || session.hibernating) return false;
  const resume = normalizeAgentResume(session.agentResume);
  if (resume?.provider === "codex" && resume.sessionId && !resume.foregroundActive) {
    session.agentResume = normalizeAgentResume({ ...resume, foregroundActive: true, updatedAt: new Date().toISOString() });
  }
  return wakeTerminalSession(id);
}

// Every non-closed terminal's cwd (and recorded agent cwd), as realpath →
// terminal id: the old-checkout cleanup never removes a folder a session still
// sits in, and names that session in its in-use list.
function listLiveCwds() {
  const cwds = new Map();
  for (const session of terminals.values()) {
    if (session.closed) continue;
    for (const dir of [session.cwd, normalizeAgentResume(session.agentResume)?.cwd]) {
      if (typeof dir !== "string" || !dir) continue;
      const real = realpathOr(dir);
      if (!cwds.has(real)) cwds.set(real, session.id);
    }
  }
  return cwds;
}

// The host -> activity/recovery hooks are late-bound below, after the
// createAgentRecovery/createAgentActivity factories exist (they need the timing
// constants declared further down, so the wiring block sits past them). See the
// "agent recovery + activity DI wiring" block.

// How often to re-check for sleep-preventing work. Event-driven updates cover
// the common cases (capture stays attached even for hidden workspaces); this
// poll is the ground-truth backstop for agents the markers missed — e.g. one
// that was already mid-run across a server restart.
const SLEEP_INHIBITOR_RESCAN_MS = 30000;
let shuttingDown = false;
const TERMINAL_MARKER_PREFIX = "\x1b]777;rv;";
const TERMINAL_MARKER_END = "\x07";
const AI_FINISH_QUIET_MS = 6000;
// Once a session is known to emit EXACT completion signals (Claude Stop / Codex
// root Stop / Cursor stop, via /api/terminals/:id/signal), we stop trusting the 6s quiet timer —
// which false-fires "finished" on any >6s mid-turn pause — and keep only this
// long window as a safety net against a missed signal (and to self-heal if the
// agent's hooks never fire). Env-tunable.
const AI_FINISH_FALLBACK_MS = readRow("agents.activity.finishFallbackMs");
// The agent TUI owns its editable line, so recalling the prior turn with Up does
// not replay that text through the pty input stream. Remember a completed plain
// Up key briefly so the immediately-following Enter can still be recognized as a
// semantic non-empty submit. Probe-tunable; production keeps the window short so
// an old navigation key cannot reinterpret a much later blank Enter.
// Below 100 ms (or unset) is the default 1000 (the row's parse).
const AI_HISTORY_RECALL_MS = readRow("agents.activity.historyRecallMs");
// Coalesce rapid finishes: hold a "work-complete" notification this long before
// firing it; a new turn (running) or idle within the window CANCELS it. So a
// multi-phase / multi-workflow run — finish a phase, start the next — pings ONCE
// when it has actually settled, not at every phase boundary. "waiting" (a live
// permission prompt) is never debounced. 0 disables (immediate). Env-tunable.
// "" and 0 are 0; a negative is the default 8000 (the row's parse).
const AGENT_FINISH_NOTIFY_DEBOUNCE_MS = readRow("agents.activity.finishNotifyDebounceMs");
// Cursor's `stop` hook fires at every turn boundary — user chat turns AND
// auto-injected Task/follow-up turns (the abc session retriggered attention
// every ~10s). That is not conversation completion. The first Stop still uses
// the short TUI-repaint fence so a genuinely idle turn (especially a fast one)
// can publish finished/notif/hot immediately. This window is only the coalesce
// for a confirmation that still sees a busy footer — the next auto-turn already
// painted, so wait it out rather than cancelling the completion. Same-conversation
// later Stops stay quiet once the first finish has surfaced. 0 disables the
// busy-footer coalesce (probe seam; fence only). Env-tunable.
// "" and 0 are 0; a negative is the default 60000 (the row's parse).
const CURSOR_TURN_SETTLE_MS = readRow("agents.activity.cursorTurnSettleMs");
// Reliable "actively working" markers: Claude Code and Codex both render a live
// "esc to interrupt" status line for the whole duration of a turn. Seeing one
// means the agent is genuinely busy, so it overrides a stale waiting/finished
// state and re-arms the quiet timer — the single strongest defence against a
// tab going blue/yellow while work is still in progress.
// Agent busy/waiting output heuristics live in agent-activity-lib.js (pure +
// unit-tested by scripts/probe-ai-activity.mjs). isAgentBusyOutput now also
// covers subagent/workflow progress lines ("N/M agents done", "waiting for N
// dynamic workflow"), which a long fan-out turn shows INSTEAD of "esc to
// interrupt" — without that, such turns were never detected as running.

// Regenerate the .viewer-bin shim set on boot (agent-completion hooks, the
// codex/agent wrappers, the zdotdir rc, the Cursor plugin); only files whose
// bytes or mode changed are rewritten, by temp+rename. The renderer +
// writer live in viewer-bin.js; the codex
// trusted_hash pinning rationale is documented there. Paths are derived from
// config's VIEWER_* values so the live layout is unchanged.
// The env the Cursor user-hooks merge runs on (cursor-hooks.js cursorHooksEnv:
// the raw REPORT_VIEWER_CURSOR_HOOKS, "1" only, or the setting when
// settings.json decides host.cursorHooks, 2.9b, as config.js's ENV holds it).
// The isolated-boot wall (STATE_DIR or BIN_DIR_OVERRIDE without _PATH) is untouched.
const CURSOR_HOOKS_ENV = cursorHooksEnv();
ensureViewerTerminalFiles({
  paths: viewerPaths(VIEWER_BIN_DIR, {
    realAgent: REAL_AGENT_PATH,
    nodeExecPath: process.execPath,
    locale: TERMINAL_LOCALE,
    cursorPluginDir: VIEWER_CURSOR_PLUGIN_DIR,
    zdotdir: VIEWER_ZDOTDIR,
  }),
  codexEffort: CODEX_DEFAULTS.effort,
  codexLegacyOverrides: CODEX_DEFAULTS.legacyOverrides,
  cursorHooksEnv: CURSOR_HOOKS_ENV,
});

function existingDirOr(candidate, fallback) {
  try {
    if (candidate && fsSync.statSync(candidate).isDirectory()) return candidate;
  } catch {
    /* missing / not a dir — fall through */
  }
  return fallback;
}

// Agent CLI support (agent-adapters.js, phase 3 increment 3.23): each agent
// CLI's `--version` against the SUPPORTED matrix plus the shape of the stores
// recovery reads, as {version, level: ok|untested|degraded, reason}. Read after
// listen (checkAgentSupport) and again the first time a kind appears in a
// terminal this boot (a CLI updated since), never inside a request: GET
// /api/agents/support and terminalSummary's agentSupport report the last read.
// A probe instance reads neither (its agents are fixture scripts that log
// every run), so there each kind stays "untested".
const AGENT_SUPPORT_CHECKED = INSTANCE_MODE !== "probe";
let agentStores = null;
let agentSupportCheck = null;
const agentKindsSeen = new Set();

function readAgentCliVersion(kind) {
  return readAgentVersion(kind, { binary: AGENT_BINARIES[kind] }).catch(() => null);
}

// activity's onAgentKindSeen: synchronous, it only starts the read.
function noteAgentKindSeen(kind) {
  if (!AGENT_SUPPORT_CHECKED || !adapterFor(kind) || agentKindsSeen.has(kind)) return;
  agentKindsSeen.add(kind);
  void readAgentCliVersion(kind);
}

function agentSupportFor(kind) {
  const versionResult = AGENT_SUPPORT_CHECKED
    ? cachedAgentVersion(kind) ?? { version: null, reason: `${adapterFor(kind).label} version not read yet` }
    : { version: null, reason: "agent versions are not read on a probe instance" };
  return describeAgentSupport(kind, { versionResult, store: agentStores?.[kind] ?? null });
}

// GET /api/agents/support: per kind the level, plus what it was derived from.
function agentSupportReport() {
  const agents = {};
  for (const kind of AGENT_KINDS) {
    const read = cachedAgentVersion(kind);
    const store = agentStores?.[kind] ?? null;
    agents[kind] = {
      ...agentSupportFor(kind),
      diagnostics: {
        binary: AGENT_BINARIES[kind] || null,
        path: read?.path ?? null,
        output: read?.raw ?? null,
        checkedAt: Number.isFinite(read?.checkedAt) ? new Date(read.checkedAt).toISOString() : null,
        tested: AGENT_SUPPORTED[kind] ?? null,
        store: store && {
          level: store.level,
          reason: store.reason,
          ...(store.missing?.length ? { missing: store.missing } : {}),
          // A newer state_N.sqlite beside state_5.sqlite: reported only;
          // recovery still reads codexStateDb().
          ...(store.newerStateDbs?.length ? { newerStateDbs: store.newerStateDbs } : {}),
        },
      },
    };
  }
  return { checked: AGENT_SUPPORT_CHECKED, checking: Boolean(agentSupportCheck), agents };
}

// The boot read: every kind's version and the store probe (the shared Claude
// sessions dir plus the account profile of each restored terminal, the dirs
// recovery reads PID maps from). Logs one line, and a warning per degraded kind.
async function checkAgentSupport() {
  try {
    const claudeSessionsDirs = new Set([claudeSessionsDir()]);
    for (const session of terminals.values()) {
      const profile = pluginCore.agents.configDirForSession(session);
      if (typeof profile === "string") claudeSessionsDirs.add(claudeSessionsDir(profile));
    }
    const [stores] = await Promise.all([
      probeAgentStores({ claudeSessionsDirs: [...claudeSessionsDirs].filter(Boolean) }),
      ...AGENT_KINDS.map(readAgentCliVersion),
    ]);
    agentStores = stores;
    const { agents } = agentSupportReport();
    agentsLog.info(`[agents] support ${AGENT_KINDS.map((kind) =>
      `${kind}=${agents[kind].level}${agents[kind].version ? `@${agents[kind].version}` : ""}`).join(" ")}`);
    for (const kind of AGENT_KINDS) {
      if (agents[kind].level === "degraded") agentsLog.warn(`[agents] ${kind} degraded: ${agents[kind].reason}`);
    }
  } catch (error) {
    agentsLog.warn("[agents] support check failed:", error?.message || error);
  }
}

// Agent activity edges (non-review only, synchronous: agent-activity.js
// onAgentActivity -> pluginCore.emitActivity) reach only plugins since 3.14
// (window-descriptions). The cswap account in a terminal's summary and its
// route in a new shell's env are the cswap-accounts plugin's hooks (3.18).
function terminalSummary(session) {
  const resume = normalizeAgentResume(session.agentResume);
  // The agent in the foreground: the live preexec's kind, else (a restored
  // terminal before recovery re-arms it) the tracked resume's provider.
  const agentKind = session.aiSession?.kind || (resume?.foregroundActive ? resume.provider : null);
  const signalHealth = agentSignalHealth(session);
  const permission =
    resume?.provider === "codex"
      ? resume.permissionProfileType === "disabled" ||
        (resume.approvalPolicy === "never" &&
          resume.sandboxMode === "danger-full-access")
        ? "yolo"
        : resume.permissionMode || resume.approvalPolicy || null
      : resume?.permissionMode === "bypassPermissions"
        ? "dangerously-skip-permissions"
        : resume?.permissionMode || null;
  const head = {
    id: session.id,
    cwd: session.cwd,
    shell: session.shell,
    // {shell, state: active | pending | unsupported} (terminal-registry.js).
    shellIntegration: terminalShellIntegration(session),
    createdAt: session.createdAt,
    exitedAt: session.exitedAt,
    exitCode: session.exitCode,
    signal: session.signal,
    alive: !session.exitedAt,
    activity: session.activity,
    cols: session.cols,
    rows: session.rows,
    // A foreign entry reports the newer version's host as written (4.13).
    host: session.readOnly && typeof session.foreignEntry?.host === "string" ? session.foreignEntry.host : session.host,
    hostPid: session.hostPid || null,
    // A read-only terminal (a newer version's host, 4.13; a live legacy dtach
    // master, 4.14): input and close refused with readOnlyNotice. No key otherwise.
    ...(session.readOnly ? { readOnly: true } : {}),
    // A version-blocked terminal (5.12): the protocol its daemon speaks (null:
    // its HELLO named none). Running and capturing; input refused, close works.
    // No key otherwise.
    ...(session.hostVersionBlocked ? { hostProtocol: session.hostProtocol ?? null } : {}),
  };
  return {
    ...head,
    // claudeAccount (the summaryFields hook above; null without one) and any
    // plugin's fields, in this spot; none may replace a key above, and a
    // plugin's never sets a key below (plugin-core.js CORE_SUMMARY_KEYS: a new
    // key here joins that list).
    ...pluginCore.summaryFields(session, head),
    // A Reviews session: the FE keeps it out of workspace activity coloring and
    // the legacy completion toast (it surfaces only on the Reviews page).
    ...(isReviewTerminal(session) ? { review: true } : {}),
    // A hibernated workspace terminal (5.22): {at, idleSince, by} (ISO, ISO or
    // null, "idle" | "user" | null); the FE shows the banner and wakes it
    // through POST /wake. Never on a review terminal (Reviews show their own).
    ...(session.hibernatedAt && !session.closed && !session.exitedAt && !isReviewTerminal(session)
      ? {
          hibernated: {
            at: session.hibernatedAt,
            idleSince: session.hibernation?.idleSince ?? null,
            by: session.hibernation?.by ?? null,
          },
        }
      : {}),
    // Safe recovery status for diagnostics/future retry UI. The provider's
    // private transcript path and reconstructed argv remain server-only.
    agentRecovery: resume
      ? {
          provider: resume.provider,
          sessionId: resume.sessionId || null,
          foregroundActive: Boolean(resume.foregroundActive),
          model: resume.model || null,
          effort: resume.effort || null,
          permission,
          state:
            session.agentRecoveryState !== "none"
              ? session.agentRecoveryState
              : resume.foregroundActive
                ? "tracked"
                : "inactive",
          errorCode: session.agentRecoveryError || null,
        }
      : null,
    // That agent's CLI support {version, level, reason} (agentSupportFor); no
    // key without an agent. The FE badges "degraded" only.
    ...(adapterFor(agentKind) ? { agentSupport: agentSupportFor(agentKind) } : {}),
    // Its hook signals: seen | awaiting | missing (the 120 s fallback ran out
    // with none); no key without a hook-capable agent in the foreground.
    ...(signalHealth ? { signalHealth } : {}),
  };
}

// The inventory GET /api/terminals answers and the events socket's terminals
// topic pushes (5.18): one mapping, so both carry identical objects.
function terminalSummaries() {
  return [...terminals.values()].map(terminalSummary);
}

// The tail-cut/mode-prelude machinery (the 2026-06-10 replay-modes invariant: a tail-capped
// replay must re-assert still-active DEC modes whose set-point fell in the
// discarded prefix) lives in transcript-lib.js, shared with ptyhost.js — the
// daemon trims its own transcript with EXACTLY the semantics replayed here.

// Ground-truth poll (arm the interval in activity.start(), post-listen, so the
// first tick lands after boot rather than at module eval).

// The hot-lane RECONCILE FLOOR — the missing sibling of the notification store's agent
// reconcile ("so a missed event self-heals", the reconcile at registerConnector below).
// emitHotLaneSignal fires ONLY on the LIVE setTerminalActivity transition, so a finish
// the server never saw live (a restart's mid-turn running/waiting→idle downgrade, a
// race) self-healed a notif CARD via that floor but produced NO wake — the terminal sat
// finished with a card and no loop (the 2026-08-18 friction report). This periodic sweep
// surfaces the wake to MATCH the card, watermarked per terminal (session.hotLastFinishTs,
// persisted) so a wake the user already cleared is never resurrected while the terminal
// still sits finished. Idempotent: hotSignal re-fires an existing loop in place, and the
// watermark blocks a same-episode re-create. Returns the terminalIds it surfaced.
const HOT_LANE_FLOOR_INTERVAL_MS = 30000; // mirrors the notif agent reconcile cadence
// The floor is a RECENT-amnesia net: it self-heals a finish missed in the last poll/
// restart window, not an ancient one. A steady-state miss is caught within one sweep,
// so this only stops the first post-deploy boot (all watermarks null) and long-downtime
// boots from surfacing a pile of stale (or since-cleared) finishes.
const HOT_LANE_FLOOR_MAX_AGE_MS = 15 * 60 * 1000;

// Boot-time recovery for a typed hot-lane completion/waiting lost to a restart.
// Its normal birth path is a live setTerminalActivity transition
// (emitHotLaneSignal above), driven by the agent's Stop/notify/Notification hook
// POST. (The explicit terminal `s` shortcut can also create a completion-shaped
// loop directly asleep.) That POST is
// unacknowledged while the server is restarting, and restore deliberately
// downgrades a mid-turn running/waiting to idle (so no stale boot buzz) — so a turn
// that ended during the down-window is otherwise lost forever. rv-signal-post spools
// the journaled signal; here we replay each DIRECTLY into the hot lane, reusing the
// /signal endpoint's PURE resolvers for the type decision and touching neither
// setTerminalActivity nor the notification store. A replayed hotSignal never
// fires OS push (a typed hot reopen of a slept loop is a `signal` wake, which the
// wake card skips — the agent card owns that event), so
// recovery is a silent passive strip entry — exactly what boot-silent requires (the
// FE badge pulse is delta-only, and these arrive via the boot snapshot). One-shot
// (deleted after processing), bounded by live terminals + the same-invocation guard
// the endpoint uses, and fail-open per entry.
// Ordinary records expire after a day. An exactly transcript-proven stale Claude
// Stop remains until its provider/footer evidence becomes conclusive (the count
// cap below still bounds retained journals).
const SIGNAL_SPOOL_TTL_MS = 24 * 60 * 60 * 1000;
// The rows' min clamps (1, 3000 ms, 250 ms) are the old Math.max floors.
const SIGNAL_SPOOL_MAX = readRow("signal.spoolMax"); // backstop against an unbounded pile after a long outage
const SIGNAL_SPOOL_PENDING_GRACE_MS = readRow("signal.pendingGraceMs");
const SIGNAL_SPOOL_REPLAY_INTERVAL_MS = readRow("signal.replayMs");

// Screen-state-aware agent activity (the robust path). Rather than scan raw
// output chunks for busy/waiting text — which collides with scrollback prose
// (an agent narrating "3/4 agents done" pinned a tab green) and splits across
// writes — we read the live xterm MIRROR's footer on a throttle and classify
// it (agent-activity-lib.classifyAgentFooter). Position-scoping to the bottom
// non-blank rows (agentViewFooterLines) makes it immune to history. We drive the
// SAME transitions the raw path did, so every downstream invariant
// (notification dedupe, sleep inhibitor, restart silence) is untouched. When
// the mirror is off/broken we fall back to the raw observeAiOutput scan.
// The rows' min clamps (50 ms, 4 rows) are the old Math.max floors.
const SCREEN_SAMPLE_THROTTLE_MS = readRow("screen.sampleMs");
const SCREEN_FOOTER_ROWS = readRow("terminal.footerRows");

// A busy sample must not overrule an exact hook signal that landed while the
// sample was in flight: readViewport's barrier covers only bytes fed BEFORE
// the (throttled ~300ms) call, so right after a Stop "done" the mirror can
// still show the spinner. Within this window a stale "busy" would flip a
// just-finished tab back to running and cancel its debounced completion ping.
const AI_SIGNAL_FENCE_MS = 2500;
const CLAUDE_STALE_STOP_PROVIDER_SKEW_MS = AI_SIGNAL_FENCE_MS;

// --- agent done-confirmation + recovery + activity DI wiring -----------------
// done-confirmation is a DI factory now
// (agent-done-confirmation.js), created FIRST with its timing constants; recovery
// and activity receive it, and it late-binds them back via setActivity/setRecovery
// after both exist (no ESM cycle — the server analogue of recovery.setActivity).
// recovery and activity are DI factories too (agent-recovery.js / agent-activity.js):
// recovery is created first, activity receives it, recovery.setActivity(activity)
// closes their own cycle. All three receive the constants below; their returned fns
// are destructured back into server.js scope so every existing bare-name call site
// (routes, boot, terminalWss) keeps working. host.setHooks wires the host ->
// activity/recovery/done-confirmation direction.
const agentModuleConstants = {
  TERMINAL_MARKER_PREFIX, TERMINAL_MARKER_END, SIGNAL_SPOOL_MAX, SIGNAL_SPOOL_TTL_MS,
  SIGNAL_SPOOL_PENDING_GRACE_MS, AGENT_FINISH_NOTIFY_DEBOUNCE_MS, AI_SIGNAL_FENCE_MS,
  AI_HISTORY_RECALL_MS, AI_FINISH_QUIET_MS, AI_FINISH_FALLBACK_MS, CURSOR_TURN_SETTLE_MS,
  CLAUDE_STALE_STOP_PROVIDER_SKEW_MS, HOT_LANE_FLOOR_MAX_AGE_MS, SCREEN_SAMPLE_THROTTLE_MS,
  SCREEN_FOOTER_ROWS, SLEEP_INHIBITOR_RESCAN_MS, SIGNAL_SPOOL_REPLAY_INTERVAL_MS,
  HOT_LANE_FLOOR_INTERVAL_MS,
};
const doneConfirmation = createDoneConfirmation({
  registry, constants: agentModuleConstants, taskStore,
  screenStateEnabled: SCREEN_STATE_ENABLED,
  mirrorForRead, mirrorPendingSplice, mirrorReadWaitMs: MIRROR_READ_WAIT_MS,
});
const { scheduleAgentDoneConfirmation, clearPendingAgentDone, resumePersistedAgentDoneConfirmation } =
  doneConfirmation;
const recovery = createAgentRecovery({
  registry, host, doneConfirmation, constants: agentModuleConstants,
  assertPathAllowed, terminalSummary, isShuttingDown: () => shuttingDown,
  taskStore, notificationStore, workspaceStore,
  claudeConfigDirForSession: (session) => pluginCore.agents.configDirForSession(session),
  resumeAssumeYolo: AGENT_RESUME_ASSUME_YOLO,
});
// The shadow's evidence (agent-adapter-state.js): counted only in shadow mode,
// but loaded in every mode, so a corrupt or newer file raises its card
// whatever the mode (its debounced save and hourly summary line are in the
// lifecycle table).
const agentStateShadow = createAgentStateShadowStore({
  file: path.join(STATE_DIR, stateFileRow("agent-state-shadow").file),
  recording: AGENT_STATE_MODE === "shadow",
  writeAtomicJson, createDebouncedSaver,
  backupDir: STATE_BACKUP_DIR,
  onStateProblem: stateProblems.onProblem,
  log: agentsLog,
  every: lifecycleEvery,
});
agentStateShadow.load();
const activity = createAgentActivity({
  registry, host, recovery, doneConfirmation, constants: agentModuleConstants,
  assertPathAllowed, terminalSummary, isShuttingDown: () => shuttingDown,
  taskStore, notificationStore, workspaceStore,
  isReviewTerminal,
  onReviewActivity: (session, state, previousState) => pluginCore.emitReviewActivity(session, state, previousState),
  onAgentActivity: (session, state, previousState, options) =>
    pluginCore.emitActivity(session, state, previousState, options),
  onAgentKindSeen: noteAgentKindSeen,
  stateMode: AGENT_STATE_MODE,
  shadowStore: agentStateShadow,
  every: lifecycleEvery,
});
recovery.setActivity(activity);
// checkAgentSupport's and recovery's profile dir and Continue's routing status
// go through pluginCore.agents, the account router the cswap-accounts plugin
// registers (3.18); without one, its fallbacks are a disabled service's answers.
doneConfirmation.setActivity(activity);
doneConfirmation.setRecovery(recovery);
const {
  releaseAgentResumeClaim, markAgentForegroundExited, isJustExitedAgentInvocation,
} = recovery;

// The API token's old-peer grace (api-token.js, 2.14): a header-less signal or
// account-broker call passes in enforce mode only for a live terminal whose
// shell predates the header env (its registry entry has no tokenEnv), and a
// signal's `invocation=` must be the terminal's current (or just-exited)
// agent invocation when it has one. The account broker carries its
// invocation in the body, which its own route checks on every action
// (claude-session-service.js). api-token.js bounds the grace in time, and
// asks after it too: each old peer seen is noted for the card below.
const apiAuthOldPeersSeen = new Set();
function apiAuthOldPeer({ terminalId, kind, invocation }) {
  const session = terminals.get(terminalId);
  if (!session || session.closed || session.exitedAt || session.tokenEnv === 1) return false;
  const old = kind !== "signal" || !session.agentInvocationToken ||
    invocation === session.agentInvocationToken || isJustExitedAgentInvocation(session, invocation);
  if (old && !apiAuthOldPeersSeen.has(terminalId)) {
    apiAuthOldPeersSeen.add(terminalId);
    setImmediate(refreshApiAuthOldPeersCard);
  }
  return old;
}

// The api-auth-old-peers system card (enforce only): the live terminals seen
// sending a header-less shim request this boot, to close and reopen before
// the grace ends (after it those requests are refused). An old shell whose
// regenerated shims find the header file beside its spool dir never sends
// one, so it is never named. It clears once none is left, and at once in
// another mode.
const API_AUTH_OLD_PEERS_CARD = "api-auth-old-peers";
const OLD_PEERS_NAMED_MAX = 8;
function refreshApiAuthOldPeersCard() {
  if (!notificationStore) return;
  for (const id of apiAuthOldPeersSeen) {
    const session = terminals.get(id);
    if (!session || session.closed || session.exitedAt || session.hibernatedAt || session.tokenEnv === 1) {
      apiAuthOldPeersSeen.delete(id);
    }
  }
  const old = apiAuth.mode !== "enforce" ? [] : [...apiAuthOldPeersSeen].map((id) => terminals.get(id));
  if (!old.length) {
    notificationStore.clearSystem(API_AUTH_OLD_PEERS_CARD);
    return;
  }
  const endsAt = apiAuth.graceEndsAt();
  const names = old.slice(0, OLD_PEERS_NAMED_MAX).map((session) => agentLabel(session));
  if (old.length > OLD_PEERS_NAMED_MAX) names.push(`${old.length - OLD_PEERS_NAMED_MAX} more`);
  // The machine's own clock and zone (a local server): YYYY-MM-DD HH:MM.
  const end = new Date(endsAt);
  const pad = (n) => String(n).padStart(2, "0");
  const until = `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())} ${pad(end.getHours())}:${pad(end.getMinutes())}`;
  const when = Date.now() < endsAt
    ? `Their agents' signals pass without the API token until ${until}; close and reopen them before then.`
    : "The grace has ended: their agents' signals are refused until each is closed and reopened.";
  notificationStore.reportSystem({
    type: API_AUTH_OLD_PEERS_CARD,
    key: API_AUTH_OLD_PEERS_CARD,
    priority: "fyi",
    title: `${old.length} ${old.length === 1 ? "terminal predates" : "terminals predate"} the API token`,
    body: `${when} ${names.join(", ")}.`,
  });
}
const {
  setTerminalActivity, observeAiInput, applyAgentSignal, classifyStopPayloadWork,
  recordAgentResumeHook, reconcileHotLaneFloor, replaySignalSpool,
  primeSignalSpoolBootCohort, currentSignalSpoolEntries, describeCwd, agentLabel,
  updateSleepInhibitor, durableHotTerminalGone, durableHotResume,
  durableHotInput, clearHotAttentionForUserSubmit, claudeSubmitVerdict,
  consumeClaudeSubmitEnter, resolveSpooledHotOutcome,
  commitAgentSignalEpisode, isCursorActivity, cursorConversationAlreadySurfaced,
  agentCardPartial, markAiWorkStarted, scheduleAiWorkFinished,
  noteAgentStopFailure, dropAgentStopOnExit,
  persistHotTaskWatermark, durableSignalEpisodeState, durableHotSignal,
  currentTerminalHotEpisodeTs, stopSleepInhibitor, signalSpoolEntryIdentity,
  allocateSignalSpoolEpisodeTokens,
  acceptedSignalIdentityForSession,
} = activity;
// The stops chip's one-click Continue (POST /api/agents/continue-stopped): the
// one place the app types into a Claude session on its own, on the user's click
// only, never retried (agent-continue.js).
const agentContinue = createAgentContinue({
  terminals, isReviewTerminal, isShuttingDown: () => shuttingDown,
  writeTerminalInput, mirrorForRead, sessionSocketPath,
  listProcessTree: () => listProcessTree({ execFile: PLATFORM.exec }),
  currentClaudeProviderStatus: recovery.currentClaudeProviderStatus,
  claudeRoutingStatus: (id) => pluginCore.agents.routingStatus(id),
  workflowLiveRemainingMs: activity.workflowLiveRemainingMs,
  clearHotAttentionForUserSubmit, markAiWorkStarted, scheduleAiWorkFinished,
  footerRows: SCREEN_FOOTER_ROWS,
});
// Fork (POST /api/terminals/:id/fork): a new window continuing a window's
// agent conversation under a new session id, on the user's click only, never
// retried (agent-fork.js). Its one-shot launch descriptors live in their own
// private dir, apart from the Reviews launches.
// agentForkProviders takes the knob as "1"/"0" ("0" turns Fork off).
const AGENT_FORK_PROVIDERS = agentForkProviders(readRow("agents.fork.enabled") ? "1" : "0");
const agentFork = createAgentFork({
  terminals, isReviewTerminal, isShuttingDown: () => shuttingDown,
  providers: AGENT_FORK_PROVIDERS,
  workspaceStore, createTerminalSession, closeTerminalSession, terminalSummary, assertPathAllowed,
  launchDirectory: path.join(STATE_DIR, "agent-launches"),
  readCodexThreadState: recovery.readCodexThreadState,
  currentClaudeIdentity: recovery.currentClaudeIdentity,
  agentResumeClaimOwner: recovery.agentResumeClaimOwner,
  resumeAssumeYolo: AGENT_RESUME_ASSUME_YOLO,
});
host.setHooks({
  processTerminalData: activity.processTerminalData,
  settleActivityOnSessionExit: activity.settleActivityOnSessionExit,
  updateSleepInhibitor: activity.updateSleepInhibitor,
  clearAiFinishTimer: activity.clearAiFinishTimer,
  clearAgentNotifyTimer: activity.clearAgentNotifyTimer,
  clearPendingAgentDone,
  consumePendingAgentDoneOnProviderExit: activity.consumePendingAgentDoneOnProviderExit,
  resumePersistedAgentDoneConfirmation,
  rederiveRestoredAgentSessions: recovery.rederiveRestoredAgentSessions,
  latestAgentStateFromMarkerText: recovery.latestAgentStateFromMarkerText,
  agentRecoverySpawnEnv: recovery.agentRecoverySpawnEnv,
  // The onSpawnEnv hooks (3.5): server.js's cswap route, then any plugin's.
  spawnEnv: (session) => pluginCore.spawnEnv(session),
  markAgentForegroundExited: recovery.markAgentForegroundExited,
  armAgentRecoveryForFreshHost: recovery.armAgentRecoveryForFreshHost,
  releaseAgentResumeClaim: recovery.releaseAgentResumeClaim,
  onSessionClosed: (session) => {
    notificationStore?.resolve(`agent:${session.id}`, "cleared");
    activity.durableHotTerminalGone(session.id);
    recovery.releaseAgentResumeClaim(session);
    // Plugins' terminals.onClose (window-descriptions drops the window's entry).
    pluginCore.emitClose(session);
    // The soft cap's side (5.22; a no-op at cap 0): closed is already set.
    terminalCaps.recount();
    // A closed version-blocked session leaves the card (5.12).
    if (session.hostVersionBlocked) hostBlockedCard.sync();
  },
  onHostBlocked: () => hostBlockedCard.sync(),
});
// NOTE deliberately ABSENT: detach-on-last-viewer. The server's host link stays
// up for the session's whole life, viewers or not. Under the old dtach host,
// detaching while a workspace was hidden punched a permanent hole in the
// transcript (its master discarded unobserved output; "text drawn not in the
// correct location", root-caused 2026-06-09). Capture stays decoupled from
// viewing, which also keeps marker-driven activity/notifications live for
// hidden agents.

// ===== Ptyhost orchestration (P5) ============================================
// The daemon (ptyhost.js) owns the pty and the transcript; the server is a
// reconnecting CLIENT. Losing the link costs nothing: the daemon keeps
// appending, and the next splice (HELLO → HISTORY → contiguous OUTPUT
// offsets) rebuilds the mirror losslessly: capture is decoupled from the
// server's LIFETIME, not just from viewing.

// One directory level for the file picker's tree. `absDir` MUST already be
// assertPathAllowed()'d by the caller. Dirs sort before files, then by name
// (numeric, case-insensitive) to mirror neo-tree. Dotfiles hidden unless asked.
async function listDirectoryLevel(absDir, { showHidden = false } = {}) {
  const dirents = await fs.readdir(absDir, { withFileTypes: true });
  const entries = [];
  let truncated = false;
  for (const dirent of dirents) {
    if (!showHidden && dirent.name.startsWith(".")) continue;
    if (entries.length >= MAX_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    // Resolve symlinks to a kind so the tree can expand link-to-dir, but never
    // follow them for walking (loop-safe); stat failures fall back to the lstat.
    let isDir = dirent.isDirectory();
    let isFile = dirent.isFile();
    if (dirent.isSymbolicLink()) {
      try {
        const st = await fs.stat(path.join(absDir, dirent.name));
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        isDir = false;
        isFile = false;
      }
    }
    if (!isDir && !isFile) continue;
    const abs = path.join(absDir, dirent.name);
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = await fs.stat(abs);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      /* unreadable entry — still listable, just without stats */
    }
    entries.push({
      name: dirent.name,
      path: abs,
      type: isDir ? "dir" : "file",
      ext: isDir ? "" : fileExtensionOf(dirent.name),
      category: isDir ? "dir" : fileCategory(dirent.name),
      size,
      mtimeMs,
    });
  }
  entries.sort(
    (a, b) =>
      (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
  );
  return { entries, truncated };
}

// Bounded recursive file index under `absRoot` (already assertPathAllowed()'d)
// for the picker's `/` fuzzy mode. Files only; heavy/VCS dirs skipped; capped
// at MAX_FUZZY_ENTRIES so even $HOME stays responsive. `rel` is POSIX-relative
// to the root for display + matching.
async function walkForFuzzy(absRoot, { showHidden = false } = {}) {
  const out = [];
  let truncated = false;
  async function recurse(dir, rel) {
    if (out.length >= MAX_FUZZY_ENTRIES) {
      truncated = true;
      return;
    }
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (out.length >= MAX_FUZZY_ENTRIES) {
        truncated = true;
        return;
      }
      const name = dirent.name;
      if (!showHidden && name.startsWith(".")) continue;
      const abs = path.join(dir, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (dirent.isDirectory()) {
        if (FUZZY_IGNORE_DIRS.has(name)) continue;
        await recurse(abs, childRel);
      } else if (dirent.isFile()) {
        out.push({
          name,
          path: abs,
          rel: childRel,
          type: "file",
          ext: fileExtensionOf(name),
          category: fileCategory(name),
        });
      }
    }
  }
  await recurse(absRoot, "");
  out.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: "base" }));
  return { entries: out, truncated };
}

// Is `absPath`'s parent still inside the FILE_ROOTS wall? Drives whether the
// picker shows an "up" affordance (never walk above the wall).
function parentAllowed(absPath) {
  const parent = path.dirname(absPath);
  if (parent === absPath) return false;
  try {
    assertPathAllowed(parent);
    return true;
  } catch {
    return false;
  }
}

const app = express();
routeTable.recordApp(app);

// Restart fence + drain bookkeeping, BEFORE express.json so a request that
// still reaches us after SIGTERM (most never do: see the exemption note below)
// is answered without reading its body. Exactly 503: the agent hooks'
// rv-signal-post spools any non-2xx for boot replay, and the Claude account
// broker treats 503, like a refused connection, as transient
// (claude-session-runner.js). An EventSource reconnect gets a dropped
// connection instead, because a non-200 response fails it permanently while a
// network error keeps its native retry.
// Non-GET requests already in flight are tracked so shutdown() lets them finish
// (within its hard cap): a Slack post or a Linear commentCreate (resilient:false)
// whose upstream write landed must not lose its response and be retried.
//
// Exempt from the fence, best effort: the workspace store commands. They apply
// synchronously (the store keeps applying after its shutdown()) and the exit's
// final flush persists them, so one that reaches us is applied, not refused.
// Few do: shutdown() calls server.close() at once, which refuses new
// connections and destroys every idle kept-alive socket; only a connection
// opened but still unused (a browser preconnect) can carry a new request after
// SIGTERM. Nothing relies on the exemption: POST /api/terminals attaches its
// own workspace item before its 201. Only the idempotent ones: not create or
// duplicate (each call mints a new id and mkdirs a new dir, so a retry after a
// lost response would double it), delete (withDir moves a dir to Trash, async)
// or home-dir (mkdir, not a store command).
const SHUTDOWN_DRAIN_ROUTES = new Set(
  ["update", "add-item", "remove-item", "rename-item", "reorder-items", "reorder"].map(
    (command) => `/api/workspaces/${command}`,
  ),
);
const inflightMutations = new Set();
let onInflightMutationsDrained = null;
// The trust wall (http-trust.js) runs FIRST, before the fence: Host on every
// request, Sec-Fetch-Site on every /api method, Origin on non-GET /api. A
// rejection never reflects Host or Origin; the first of each kind per boot is
// logged (stdout, so launchd.out.log after the [boot] marks) and every one is
// counted.
// http-trust.js reads an env-shaped object (its probe passes literals): the
// two typed rows, the host list re-joined with its ",".
const trustWall = createTrustWall({
  port: PORT,
  env: { REPORT_VIEWER_ALLOWED_HOSTS: readRow("server.allowedHosts").join(","), REPORT_VIEWER_BASE_URL: readRow("server.baseUrl") },
});
for (const host of trustWall.weakHosts) {
  serverLog.raw(`[trust] ${host} is plain http and not a loopback or *.localhost name: browsers send it no Sec-Fetch-Site, so cross-site GETs to it are not refused (Host and Origin still are)`);
}
const trustRejections = { host: 0, origin: 0, "fetch-site": 0 };
function noteTrustRejection(kind, where) {
  trustRejections[kind] = (trustRejections[kind] || 0) + 1;
  if (trustRejections[kind] === 1) {
    serverLog.raw(`[trust] rejected ${kind} (${where}; later ones this boot are only counted)`);
  }
}
// The wall's refusal body, for a request and an upgrade alike: the envelope
// (ok:false added in 4.5b; its text and code as they were).
function trustRefusalBody(status) {
  return {
    ok: false,
    error: status === 421
      ? "This server answers only its own host names."
      : "Cross-origin requests to the local Scriptorium are refused.",
    code: "cross_origin_request",
  };
}
app.use((req, res, next) => {
  const verdict = trustWall.checkHttp(req);
  if (verdict.ok) {
    next();
    return;
  }
  noteTrustRejection(verdict.kind, "http");
  res.status(verdict.status).set("Cache-Control", "no-store").json(trustRefusalBody(verdict.status));
});
// The API token (api-token.js), right behind the wall: report mode classifies
// each /api request, counts the misses for the per-minute `[api-auth]` lines
// and hands out or upgrades the cookie, refusing nothing; enforce answers a
// request without the token 401 (no Set-Cookie): {ok: false, error: {code:
// "auth-required", message}} with the same code and message top-level (4.5b).
app.use((req, res, next) => {
  if (apiAuth.checkHttp(req, res)?.refused) {
    res.status(401).set("Cache-Control", "no-store").json(AUTH_REQUIRED_BODY);
    return;
  }
  next();
});
app.use((req, res, next) => {
  if (shuttingDown) {
    if (String(req.headers.accept || "").includes("text/event-stream")) {
      req.socket.destroy();
      return;
    }
    if (!(req.method === "POST" && SHUTDOWN_DRAIN_ROUTES.has(req.path))) {
      // The envelope (4.5b: ok and code added, the text kept); `restarting`
      // is the fork route's code for the same 503. Restart's own POST keeps
      // the old shape, code added but no `ok`: every Restart button (an
      // unreloaded tab's too) reads `ok: false` under any status as a
      // preflight refusal, while this one is a restart already underway.
      const body = { code: "restarting", error: "Server is restarting." };
      res.status(503).set("Connection", "close").json(req.path === "/api/server/restart" ? body : { ok: false, ...body });
      return;
    }
    res.set("Connection", "close"); // tracked as an in-flight mutation below
  }
  // During shutdown, close each connection as soon as its response finishes,
  // so server.close() never waits on (and a browser never reuses) a keep-alive
  // socket from the dying process.
  res.once("finish", () => {
    if (shuttingDown) setImmediate(() => server.closeIdleConnections());
  });
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    next();
    return;
  }
  inflightMutations.add(res);
  const settle = () => {
    if (!inflightMutations.delete(res)) return;
    if (!inflightMutations.size) onInflightMutationsDrained?.();
  };
  res.once("finish", settle);
  res.once("close", settle);
  next();
});
app.use(express.json({ limit: "1mb" }));
// Express 5 leaves req.body undefined for a non-JSON body; routes read
// req.body.x, so a text/plain POST would 500 with a stack instead of a 400.
app.use((req, _res, next) => {
  req.body ??= {};
  next();
});
// The plugin host's dispatcher (plugin host): behind the trust wall, the API
// token, the shutdown fence and the body parse (so a plugin route reads
// req.body as a core one does), ahead of every core route and the error
// handler. A path no plugin owns goes straight on; one a plugin that is on
// owns goes to its router (registerAll fills it, before listen), and on when
// nothing there matches; one a plugin that is not on owns gets its stub.
app.use(pluginHost.middleware);
// The app shell's HTML (index.html) gets X-Frame-Options and the app CSP
// (http-trust.js appShellCsp), enforced since 0.15 unless config.js
// APP_CSP_REPORT_ONLY (the escape hatch) sends it Report-Only. The inline-script hashes
// are read per response, cached by mtime: public/ goes live on a reload without
// a restart, so a boot-time hash would go stale.
const inlineScriptHashCache = new Map();
function inlineScriptHashes(filePath, stat) {
  const cached = inlineScriptHashCache.get(filePath);
  if (cached && cached.mtimeMs === stat?.mtimeMs && cached.size === stat?.size) return cached.hashes;
  let hashes = [];
  try {
    hashes = inlineScriptBodies(fsSync.readFileSync(filePath, "utf8"))
      .map((body) => `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  } catch {
    // Unreadable now: no hash, so the report names the inline script.
  }
  inlineScriptHashCache.set(filePath, { mtimeMs: stat?.mtimeMs, size: stat?.size, hashes });
  return hashes;
}
// The app shell's gate (enforce; api-token.js shellGate): `?launch=<nonce>`
// from npm run open sets the cookie and redirects to `/`, a ring cookie goes
// on to the shell, anything else gets the locked page.
app.use((req, res, next) => {
  if (apiAuth.shellGate(req, res) === "serve") next();
});
// The static mounts revalidate (no-cache + ETag: a 304 when unchanged, live on
// the next reload; src/server/http/static.js).
app.use(express.static(path.join(REPO_ROOT, "public"), {
  setHeaders(res, filePath, stat) {
    revalidateHeaders(res);
    if (!filePath.toLowerCase().endsWith(".html")) return;
    // Every app-shell load sets (and so refreshes) the API token cookie (in
    // enforce mode only for a request that carried a ring cookie).
    apiAuth.pageCookie(res);
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader(APP_CSP_REPORT_ONLY ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy",
      appShellCsp({ host: res.req?.headers?.host, scriptHashes: inlineScriptHashes(filePath, stat) }));
  },
}));
// The browser's CSP violation reports (report-uri and the Reporting API), which
// the trust wall lets through on Host alone. Log-only, no state file: one line
// per (directive, blocked origin) per boot, capped, never a path or query. It
// always answers 204, a malformed or oversized body included.
const CSP_REPORT_LOG_CAP = 100;
// The escape hatch is on: say so once, since nothing is blocked (0.15).
if (APP_CSP_REPORT_ONLY) serverLog.raw("[csp] mode=report-only: violations are logged, not blocked (SCRIPTORIUM_CSP)");
const cspReportsSeen = new Set();
const cspReportBody = express.json({ type: ["application/csp-report", "application/reports+json"], limit: "8kb" });
app.post("/api/csp-report", (req, res) => {
  cspReportBody(req, res, (error) => {
    if (!error) {
      for (const { directive, blocked } of cspViolations(req.body)) {
        const key = `${directive} ${blocked}`;
        if (cspReportsSeen.has(key) || cspReportsSeen.size >= CSP_REPORT_LOG_CAP) continue;
        cspReportsSeen.add(key);
        serverLog.raw(`[csp] violation ${directive} blocked=${blocked}`);
        if (cspReportsSeen.size === CSP_REPORT_LOG_CAP) {
          serverLog.raw(`[csp] ${CSP_REPORT_LOG_CAP} distinct violations logged; later ones this boot are dropped`);
        }
      }
    }
    res.status(204).end();
  });
});
// Pure isomorphic models imported by BOTH server.js and public/js; the browser
// resolves a public/js module's `../../shared/x.js` to this /shared/ mount (the
// same specifier resolves to repo-root shared/ in Node, so probes load it too).
app.use("/shared", express.static(path.join(REPO_ROOT, "shared"), { setHeaders: revalidateHeaders }));
// The browser's half of the plugins that are on (plugin host, 3.4):
// /plugins/<id>/client/** and the manifest's styles file, revalidated like
// public/; any other plugin's files, and anything else under /plugins, 404.
app.use("/plugins", pluginHost.assetRouter({ rootDir: REPO_ROOT, setHeaders: revalidateHeaders }));
// The browser's vendored packages (/vendor/marked, /vendor/xterm, …). One table
// in asset-fingerprint.js drives both these mounts and the assetVersion below,
// so a newly mounted package can never be missing from the fingerprint. Each
// mount serves only its row's `files` (and their .map siblings); the rest 404.
for (const { mount, pkg, subdir, files } of FE_VENDOR_MOUNTS) {
  app.use(mount, vendorStatic({ root: path.join(REPO_ROOT, "node_modules", pkg, subdir), files }));
}

// The browser-code fingerprint (asset-fingerprint.js), taken once here, before
// listen (~2ms), so no page this process serves can have loaded files older than
// it: a later merge only ever makes the restart reload. Never throws. Probe
// seam (5.9): SCRIPTORIUM_TEST_ASSET_SALT (shell env only) is mixed in on a
// probe instance off the default state dir only, so probe-update-banner-browser
// restarts into "new page code"; anywhere else it is never read.
const ASSET_SALT_PROBE = INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR;
const ASSET_VERSION = computeAssetVersion({
  rootDir: REPO_ROOT,
  salt: ASSET_SALT_PROBE ? readRow("test.assetSalt") ?? "" : "",
});

// --- Feature report ------------------------------------------------------------
// Every opt-in, kill switch and owner default in ONE place: /api/config serves it
// as `features`, and boot logs it once as `[features] key=value(reason) …`, so a
// restart that changes a default shows which flag moved and why. A change to a
// flag changes how its value is computed here, never the key set. Reasons:
// default, live (the primary instance, config.js IS_PRIMARY_INSTANCE), isolated
// (it is not that instance), env=1 / env=0 / env (an explicit env line), settings
// (settings.json decided it: config.js's boot layer, 2.9b), no-fixture (an isolated
// =1 without its fixture), platform (macOS only), missing (no cswap binary),
// plugin-<state> (a plugin's =1 that its host left failed or unavailable).
// Computed once, after module evaluation (the route and the listen callback
// call it), since several inputs are declared further down this file.
let featureReportCache = null;
function featureReport() {
  if (featureReportCache) return featureReportCache;
  const live = IS_PRIMARY_INSTANCE;
  // How a flag was set, read as config.js's ENV holds the row (readRowText:
  // a bool as "1"/"0", undefined when unset), the same input its value was
  // computed from, so a reason never contradicts its value whatever spelling
  // (true/yes/on, " 0 ") set it. A value the loader refused (its [config]
  // invalid line) reads as unset: the value is the row's default.
  const refused = new Set(CONFIG_DIAGNOSTICS.filter((d) => d.code === "invalid").map((d) => d.key));
  const setText = (key) => (refused.has(key) ? undefined : readRowText(key));
  // settings.json decided the row (no env line sets it): its value, either way,
  // is the setting's, so the reason is "settings" (2.9b).
  const fromSettings = (key) => !refused.has(key) && readRowSource(key) === "settings";
  const reason = (key) => {
    if (fromSettings(key)) return "settings";
    const text = setText(key);
    if (text === "0") return "env=0";
    if (text === "1") return "env=1";
    return "default";
  };
  // The =1 opt-ins (config.js, phase 0 increment 0.8): "env=1" when on. Off,
  // a =1 names the wall that kept it off (`wall`: "no-fixture" = an isolated
  // =1 without its probe seam, "isolated" = a host side effect with no
  // isolated arm, "platform" = not macOS, "missing" = no cswap file), and
  // anything else is "env=0" or "default" (unset). `text` is the flag as set;
  // `settings`: settings.json set it (on, or off with no wall, reads "settings").
  const optInReasonOf = (text, on, wall = "no-fixture", settings = false) => {
    if (on) return settings ? "settings" : "env=1";
    if (text === "1") return wall;
    if (settings) return "settings";
    return text === "0" ? "env=0" : "default";
  };
  const optInReason = (key, on, wall) => optInReasonOf(setText(key), on, wall, fromSettings(key));
  const desktopOpenWall = process.platform === "darwin" ? "isolated" : "platform";
  // The notion plugin (3.8) launches the app on the primary only; off it, its
  // _LOG seam can turn it on, which never opens anything, so the flag stays off.
  const notionDesktopOpenOn = live && pluginHost.isOn("notion");
  // The linear plugin's desktopOpen feature (3.11; its guard: =1, macOS, the
  // primary). A =1 kept off by the plugin itself names the plugin's state.
  const linearDesktopOpenOn = live && pluginHost.isOn("linear", "desktopOpen");
  const linearDesktopOpenWall = pluginHost.isOn("linear")
    ? desktopOpenWall
    : `plugin-${pluginHost.publicList().find((plugin) => plugin.id === "linear")?.state ?? "missing"}`;
  // The slack plugin's desktopOpen feature (3.20b): its guard is config.js's old
  // rule (the flag, macOS, the primary). A =1 kept off names the wall, or the
  // plugin's state when the plugin is not on.
  const slackDesktopOpenOn = pluginHost.isOn("slack", "desktopOpen");
  const slackDesktopOpenWall = pluginHost.isOn("slack")
    ? desktopOpenWall
    : `plugin-${pluginHost.publicList().find((plugin) => plugin.id === "slack")?.state ?? "missing"}`;
  // The usage plugin's features (3.9): a =1 kept off names the plugin's state
  // when the plugin is not on, else its guard's no-fixture.
  const usageOn = (feature) => pluginHost.isOn("usage", feature);
  const usageWall = pluginHost.isOn("usage")
    ? "no-fixture"
    : `plugin-${pluginHost.publicList().find((plugin) => plugin.id === "usage")?.state ?? "missing"}`;
  // The whatsapp plugin (3.6): a =1 an isolated instance keeps off (no fixture
  // pair, the manifest's liveData: state off) still reads "no-fixture", as
  // before the move; otherwise the plugin's state (plugin-unavailable/-failed).
  const whatsappOn = pluginHost.isOn("whatsapp");
  const whatsappState = pluginHost.publicList().find((plugin) => plugin.id === "whatsapp")?.state ?? "missing";
  const whatsappWall = whatsappState === "off" ? "no-fixture" : `plugin-${whatsappState}`;
  // The wechat plugin (3.7), the same way: an isolated =1 without its fixture
  // (liveData: state off) reads "no-fixture"; unavailable (not macOS, or no
  // lsappinfo) or failed names the plugin's state.
  const wechatOn = pluginHost.isOn("wechat");
  const wechatState = pluginHost.publicList().find((plugin) => plugin.id === "wechat")?.state ?? "missing";
  const wechatWall = wechatState === "off" ? "no-fixture" : `plugin-${wechatState}`;
  // The window-descriptions plugin (3.14): a =1 kept off is its guard's
  // no-fixture (an isolated =1 without REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX),
  // or the plugin's state when its host left it failed or unavailable.
  const windowDescriptionsOn = pluginHost.isOn("window-descriptions");
  const windowDescriptionsState = pluginHost.publicList().find((plugin) => plugin.id === "window-descriptions")?.state ?? "missing";
  const windowDescriptionsWall = windowDescriptionsState === "off" ? "no-fixture" : `plugin-${windowDescriptionsState}`;
  // The pr-reviews plugin (3.15): on and registered. A =1 the host left off is
  // its guard's no-fixture (an isolated =1 without REPORT_VIEWER_PR_REVIEWS_GH),
  // or the plugin's state when its host left it failed or unavailable.
  const prReviewsOn = pluginHost.isOn("pr-reviews");
  const prReviewsState = pluginHost.publicList().find((plugin) => plugin.id === "pr-reviews")?.state ?? "missing";
  const prReviewsWall = prReviewsState === "off" ? "no-fixture" : `plugin-${prReviewsState}`;

  // The report-watcher plugin (3.13): on with a reports root (REPORTS_DIR)
  // unless =0 turns it off, the reasons as before. An env REPORTS_DIR (its
  // alias) beats a stored value, so then the reason is "env", never the
  // "settings" that asked otherwise; a plugin its host left failed or
  // unavailable names that state.
  // The ticket-worktrees plugin (3.12): its =1 alias or setting, as before; a
  // plugin its host left failed or unavailable names that state.
  const ticketWorktreesOn = pluginHost.isOn("ticket-worktrees");
  const ticketWorktreesState = pluginHost.publicList().find((plugin) => plugin.id === "ticket-worktrees")?.state ?? "missing";
  const ticketWorktreesWall = `plugin-${ticketWorktreesState}`;
  const reportWatchOn = pluginHost.isOn("report-watcher");
  const reportWatchStatus = pluginHost.status().find((plugin) => plugin.id === "report-watcher");
  const reportWatchState = reportWatchStatus?.state ?? "missing";
  const reportWatchReason = reportWatchState === "failed" || reportWatchState === "unavailable"
    ? `plugin-${reportWatchState}`
    : reportWatchStatus?.reason === "env REPORTS_DIR" && fromSettings("integrations.reportWatch.enabled")
      ? "env"
      : reason("integrations.reportWatch.enabled");
  // off | ac (=1) | display (=display), live only (config.js sleepInhibitorMode).
  const sleepInhibitorReason = () => {
    const value = setText("host.sleepInhibitor");
    const settings = fromSettings("host.sleepInhibitor");
    if (SLEEP_INHIBITOR_MODE !== "off") return settings ? "settings" : `env=${value}`;
    if (value === "ac" || value === "display") return "isolated";
    if (settings) return "settings";
    return value === "off" ? "env=0" : "default";
  };
  // The Cursor merge (cursor-hooks.js cursorUserHooksEnabled): =1 and an
  // existing ~/.cursor; an isolated boot's =1 also needs an explicit _PATH
  // ("isolated"), and a missing ~/.cursor (or _PATH parent) is "missing".
  // Its value, wall and reason read CURSOR_HOOKS_ENV, the env that merge runs
  // on (cursor-hooks.js cursorHooksEnv: its rows as config.js resolved them,
  // CURSOR_HOOKS as written, or the setting when settings.json decides the
  // row), so the report states what the merge decided.
  const env = CURSOR_HOOKS_ENV;
  const cursorHooksOn = cursorUserHooksEnabled(env);
  const cursorHooksWall = !env.REPORT_VIEWER_CURSOR_HOOKS_PATH &&
    (env.REPORT_VIEWER_STATE_DIR || env.REPORT_VIEWER_BIN_DIR_OVERRIDE) ? "isolated" : "missing";
  // An isolated =1 needs an explicit cswap path; past that, the file must exist.
  const claudeAccountsWall = !live && !readRow("integrations.claudeAccounts.cswapPath") ? "no-fixture" : "missing";
  // The cswap-accounts plugin (3.18): a =1 its guard kept off reads as before
  // the move (the two walls above), otherwise the plugin's state
  // (plugin-unavailable, -failed, or -missing in a tree without it: Q-CSWAP).
  const claudeAccountsOn = pluginHost.isOn("cswap-accounts");
  const claudeAccountsState = pluginHost.publicList().find((plugin) => plugin.id === "cswap-accounts")?.state ?? "missing";
  const leakSweepReason = () => {
    const why = reason("host.leakSweep");
    if (why !== "default") return why;
    return LEAK_SWEEP_DEFAULT ? "default" : "isolated";
  };
  const entries = [
    // The Requests console, the owner's opt-in (phase 0 increment 0.9): the
    // requests plugin's state since 3.17 (on and registered); a =1 the host
    // left off names its state (plugin-failed, plugin-unavailable).
    ["requests", pluginHost.isOn("requests"), optInReason("integrations.requests.enabled", pluginHost.isOn("requests"),
      `plugin-${pluginHost.publicList().find((plugin) => plugin.id === "requests")?.state ?? "missing"}`)],
    ["prReviews", prReviewsOn, optInReason("integrations.prReviews.enabled", prReviewsOn, prReviewsWall)],
    // A Reviews launch runs Codex with approvals and the sandbox off only with
    // the owner's =1 (config.js reviewsCodexBypass), else sandboxed.
    ["reviewsCodexBypass", REVIEWS_CODEX_BYPASS, optInReason("agents.reviewsCodexBypass", REVIEWS_CODEX_BYPASS)],
    // An unrecorded permission mode resumes in bypass mode only with the
    // owner's =1 (config.js agentResumeAssumeYolo), else in ask mode.
    ["resumeAssumeYolo", AGENT_RESUME_ASSUME_YOLO, optInReason("agents.resumeAssumeYolo", AGENT_RESUME_ASSUME_YOLO)],
    // The providers whose windows show the Fork button ("off" when none).
    ["agentFork", agentForkFeature(AGENT_FORK_PROVIDERS), reason("agents.fork.enabled")],
    ["whatsapp", whatsappOn, optInReason("integrations.whatsapp.enabled", whatsappOn, whatsappWall)],
    ["wechat", wechatOn, optInReason("integrations.wechat.enabled", wechatOn, wechatWall)],
    ["tasks", TASKS_ENABLED, reason("features.tasks")],
    ["windowDescriptions", windowDescriptionsOn,
      optInReason("integrations.windowDescriptions.enabled", windowDescriptionsOn, windowDescriptionsWall)],
    ["slackDesktopOpen", slackDesktopOpenOn,
      optInReason("integrations.slackDesktopOpen.enabled", slackDesktopOpenOn, slackDesktopOpenWall)],
    ["notionDesktopOpen", notionDesktopOpenOn,
      optInReason("integrations.notionDesktopOpen.enabled", notionDesktopOpenOn, desktopOpenWall)],
    ["linearDesktopOpen", linearDesktopOpenOn,
      optInReason("integrations.linearDesktopOpen.enabled", linearDesktopOpenOn, linearDesktopOpenWall)],
    ["claudeAccounts", claudeAccountsOn, optInReason("integrations.claudeAccounts.enabled", claudeAccountsOn,
      claudeAccountsState === "off" ? claudeAccountsWall : `plugin-${claudeAccountsState}`)],
    ["cursorHooks", cursorHooksOn,
      optInReasonOf(env.REPORT_VIEWER_CURSOR_HOOKS, cursorHooksOn, cursorHooksWall, fromSettings("host.cursorHooks"))],
    ["claudeUsage", usageOn("claudeOauth"), optInReason("integrations.claudeUsage.enabled", usageOn("claudeOauth"), usageWall)],
    ["cursorUsage", usageOn("cursor"), optInReason("integrations.cursorUsage.enabled", usageOn("cursor"), usageWall)],
    ["codexLiveUsage", usageOn("codexLive"),
      optInReason("integrations.codexLiveUsage.enabled", usageOn("codexLive"), usageWall)],
    ["leakSweep", leakSweepEnabled(LEAK_SWEEP_ENV, LEAK_SWEEP_DEFAULT), leakSweepReason()],
    ["leakKill", LEAK_KILL_ENABLED, optInReason("host.leakKill", LEAK_KILL_ENABLED)],
    ["sleepInhibitor", SLEEP_INHIBITOR_MODE, sleepInhibitorReason()],
    ["ticketWorktrees", ticketWorktreesOn,
      optInReason("integrations.ticketWorktrees.enabled", ticketWorktreesOn, ticketWorktreesWall)],
    ["reportWatch", reportWatchOn, reportWatchReason],
    // config.js CODEX_DEFAULTS (phase 0 increment 0.7c): null/off means the
    // user's own Codex config (or, for codexModel, the CLI default) decides.
    ["codexEffort", CODEX_DEFAULTS.effort, CODEX_DEFAULTS.effort ? (fromSettings("agents.codexEffort") ? "settings" : "env") : "default"],
    ["codexLegacyOverrides", CODEX_DEFAULTS.legacyOverrides, reason("agents.codexLegacyOverrides")],
    ["codexModel", CODEX_DEFAULTS.model, CODEX_DEFAULTS.model ? (fromSettings("agents.codexModel") ? "settings" : "env") : "default"],
    ["workspacesRoot", WORKSPACES_ROOT, readRow("paths.workspacesDir") ? (fromSettings("paths.workspacesDir") ? "settings" : "env") : "default"],
    ["reportsRoot", REPORTS_ROOT, readRow("paths.reportsDir") ? (fromSettings("paths.reportsDir") ? "settings" : "env") : "default"],
  ];
  const shown = (value) => {
    if (typeof value === "boolean") return value ? "on" : "off";
    return /^[^\s()]+$/.test(String(value)) ? String(value) : JSON.stringify(String(value));
  };
  featureReportCache = {
    features: Object.fromEntries(entries.map(([key, value]) => [key, value])),
    logLine: `[features] ${entries.map(([key, value, why]) => `${key}=${shown(value)}(${why})`).join(" ")}`,
  };
  return featureReportCache;
}

// Every field except the per-boot (reload-neutral) bootId and build also forms
// the Restart button's reload decision (public/js/core/restart-reload.js): a
// page whose load-time copy differs from the restarted server's reloads. A new
// field that changes on every boot must join that module's per-boot exemption,
// or every restart reloads the page.
// `features` is stable across boots (the report above), so it reloads a page
// only when a flag actually changed.
// SCRIPTORIUM_DEFAULT_PROJECT_DIR when it existed at boot, else the home dir:
// checked once, like its FILE_ROOTS element, so the picker never opens at a
// dir the file wall refuses.
const DEFAULT_DIR_SERVED = fsSync.existsSync(DEFAULT_PROJECT_DIR) ? DEFAULT_PROJECT_DIR : os.homedir();
app.get("/api/config", (_req, res) => {
  res.json({
    // Default directory for the file picker (it opens here).
    homeDir: os.homedir(),
    // Where pickers and new terminals start (shown as the workspace-config
    // placeholder).
    defaultDir: DEFAULT_DIR_SERVED,
    // The suffix the Reviews page strips from GitHub logins (default none).
    githubLoginSuffix: GITHUB_LOGIN_SUFFIX,
    // FE feature flag for the WAKE task system (opt-in; section hidden when off).
    tasks: TASKS_ENABLED,
    // The hour a WAKE "day" starts (SCRIPTORIUM_DAY_START_HOUR, 0-23, default
    // 0): the FE's parseWhen rounds a bare `d` down to it (1.7). Config, not
    // per-boot; a missing field means an older server (the FE keeps 4).
    dayStartHour: DAY_START_HOUR,
    // FE flag for the WhatsApp unread chip: the whatsapp plugin is on (3.6).
    whatsapp: pluginHost.isOn("whatsapp"),
    // FE flag for the WeChat unread chip: the wechat plugin is on (3.7).
    wechat: pluginHost.isOn("wechat"),
    // FE terminal renderer flag: load the WebGL addon (opt-in; DOM otherwise).
    webglTerminals: WEBGL_TERMINALS,
    // Rows each browser xterm keeps (SCRIPTORIUM_BROWSER_SCROLLBACK, 5.20a).
    // Read when a view is built, so a change reloads a Restart-clicking page:
    // NOT per-boot. A missing field means an older server (50000).
    terminalScrollback: BROWSER_SCROLLBACK,
    // Whether a hidden tab whose code is out of date after a restart reloads
    // itself (SCRIPTORIUM_FE_AUTO_RELOAD, 5.9: public/js/update-banner.js;
    // true, false under the legacy budget preset). Not per-boot: a change
    // reloads a Restart-clicking page. A missing field means an older server
    // (banner only).
    autoReload: FE_AUTO_RELOAD,
    // Fingerprint of public/, shared/ and the vendored package versions.
    assetVersion: ASSET_VERSION,
    // This process's boot identity (BOOT_ID above); changes on every restart.
    bootId: BOOT_ID,
    // The checkout's build identity (BUILD_INFO above, 5.8): package.json's
    // version, the 12-hex HEAD and whether tracked files differ from it (sha and
    // dirty null outside a git checkout). PER-BOOT (reload-neutral): a
    // server-only commit changes sha without changing the FE. A missing field
    // means an older server ("unknown version").
    build: { version: BUILD_INFO.version, sha: BUILD_INFO.sha, dirty: BUILD_INFO.dirty },
    // Every feature flag and owner default (featureReport above). The four FE
    // flags above stay top-level for tabs loaded before this field existed.
    features: featureReport().features,
    // The agent binaries config.js resolved ("" = not installed). Stable across
    // boots of one machine, so it is NOT a per-boot field.
    agents: { claude: REAL_CLAUDE_PATH, codex: REAL_CODEX_PATH, cursor: REAL_AGENT_PATH },
    // Which instance this is (config.js, phase 1 increment 1.3): mode
    // primary|dev|probe, source env|inferred|invalid, and the reason. A function
    // of the env, state dir and port, so stable across boots: NOT per-boot.
    instance: { mode: INSTANCE_MODE, source: INSTANCE_MODE_SOURCE, reason: INSTANCE_MODE_REASON },
    // process.platform ("darwin" | "linux"; phase 3 increment 3.1). Stable, so
    // NOT per-boot. The capabilities themselves stay out of /api/config.
    platform: CAPS.static.platform,
    // Each integration's live on/off ({<id>: {enabled}}, settings.json under the
    // env: the credential-backed four's gates read it at once, 2.9b; the rest
    // apply from a restart, as `features` then shows) and whether onboarding
    // is still owed (a boolean, never its timestamp). Both stable across boots
    // of one settings.json, so NOT per-boot; a PATCH that flips one reloads
    // the Restart-clicking page.
    integrations: settingsIntegrations(),
    firstRun: SETTINGS.firstRun(),
    // Each plugin's boot state (plugin host, phase 3 increment 3.3): [{id,
    // state, client, styles, features}], [] with none. Decided once per boot
    // from the env, settings.json and the capabilities, and carrying no
    // status, health, pending or time, so stable across boots: NOT per-boot.
    // A missing field means an older server.
    plugins: pluginHost.publicList(),
    // The terminal target types POST /api/terminals resolves (3.5): base and
    // home (core), then each registered resolver's (ticket: core today). Fixed
    // by the code and the plugins that are on, so NOT per-boot.
    terminalTargets: pluginCore.targetTypes(),
    // /api/events/socket exists (5.18): the FE subscribes to its terminals
    // topic instead of polling GET /api/terminals. Fixed by the code, so NOT
    // per-boot; a missing field means an older server (keep polling).
    eventsSocket: true,
  });
});

// --- Settings (config/settings.js, phase 2 increment 2.9a) --------------------
// GET /api/settings: every settings row (value, stored, source, the env
// spelling that overrides it); PATCH: {key: value, ...} all or nothing (null
// unsets), refused 409 while an env line decides a key; GET
// /api/settings/status: integrations, agent binaries, paths, instance and
// config/state-file diagnostics. Names and sources only, never a credential
// value. The integration ids, in schema order: integrations.<id>.enabled.
const SETTINGS_INTEGRATION_IDS = Object.freeze(
  SETTINGS.keys.map((key) => /^integrations\.([^.]+)\.enabled$/.exec(key)?.[1]).filter(Boolean),
);
const SETTINGS_PATCH_MAX_KEYS = 64;

function settingsIntegrations() {
  return Object.fromEntries(
    SETTINGS_INTEGRATION_IDS.map((id) => [id, { enabled: SETTINGS.live(`integrations.${id}.enabled`) }]),
  );
}

// One status row: the credential-backed four (INTEGRATION_CREDENTIAL_KEYS) add
// whether their credential resolves, its SecretStore source and the
// notification connector's latched health() (a pure read, never a fetch; null
// with notifications off); the rest carry null there.
function settingsIntegrationStatus(id) {
  const credentialKey = Object.hasOwn(INTEGRATION_CREDENTIAL_KEYS, id) ? INTEGRATION_CREDENTIAL_KEYS[id] : null;
  return {
    id,
    enabled: SETTINGS.live(`integrations.${id}.enabled`),
    configured: credentialKey ? integrationConfigured(id) : null,
    credentialSource: credentialKey ? SECRETS.source(credentialKey) : null,
    health: credentialKey ? notificationStore?.connectorHealth(id) ?? null : null,
  };
}

// A malformed or oversized JSON body on these routes answers JSON 400, not
// Express's HTML page (the pr-review-routes.js handler's shape).
app.use("/api/settings", (error, _req, res, next) => {
  if (!error || !(error.type === "entity.parse.failed" || error.type === "entity.too.large" || error instanceof SyntaxError)) {
    next(error);
    return;
  }
  res.set("Cache-Control", "no-store");
  res.status(400).json({
    ok: false,
    error: error.type === "entity.too.large" ? "The request is too large." : "The request body is not valid JSON.",
    code: "invalid-request",
  });
});

app.get("/api/settings", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const meta = SETTINGS.meta();
  res.json({
    version: stateFileRow("settings").version,
    migratedFrom: meta.migratedFrom,
    onboarding: { completedAt: meta.completedAt },
    firstRun: SETTINGS.firstRun(),
    newer: meta.newer,
    rows: SETTINGS.rows(),
  });
});

app.patch("/api/settings", jsonOnly({ message: "Send the settings change as a JSON body." }), (req, res) => {
  res.set("Cache-Control", "no-store");
  const body = req.body;
  const count = isPlainObject(body) ? Object.keys(body).length : 0;
  if (!count || count > SETTINGS_PATCH_MAX_KEYS) {
    res.status(400).json({
      ok: false,
      error: `A settings change is a JSON object of 1 to ${SETTINGS_PATCH_MAX_KEYS} "key": value pairs.`,
      code: "invalid-request",
    });
    return;
  }
  let result;
  try {
    result = SETTINGS.patch(body);
  } catch (error) {
    if (!error?.code || !error?.status) {
      settingsLog.warn("[settings] patch failed:", error?.message || error);
      res.status(500).json({ ok: false, error: "The settings change failed (see the server log).", code: "settings-error" });
      return;
    }
    res.status(error.status).json({
      ok: false,
      error: error.message,
      code: error.code,
      ...(error.keys && { keys: error.keys }),
      ...(error.source && { source: error.source, name: error.name }),
    });
    return;
  }
  settingsLog.info(`[settings] patched ${result.changed.length ? result.changed.join(",") : "(no change)"}`);
  // The credential-backed integrations' keys apply at once (2.9b): start or
  // stop what each runs. Every other key waits for a restart (restartRequired).
  applyIntegrationToggles(result.changed, "settings");
  res.json({
    ok: true,
    changed: result.changed,
    restartRequired: result.restartRequired,
    values: result.values,
  });
});

app.get("/api/settings/status", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const meta = SETTINGS.meta();
  res.json({
    integrations: SETTINGS_INTEGRATION_IDS.map(settingsIntegrationStatus),
    agents: { claude: REAL_CLAUDE_PATH, codex: REAL_CODEX_PATH, cursor: REAL_AGENT_PATH },
    paths: {
      root: REPO_ROOT,
      stateDir: STATE_DIR,
      workspacesDir: WORKSPACES_ROOT,
      backupsDir: STATE_BACKUP_DIR,
      reportsDir: REPORTS_ROOT,
    },
    instance: { mode: INSTANCE_MODE, source: INSTANCE_MODE_SOURCE, reason: INSTANCE_MODE_REASON, port: PORT },
    settings: { migratedFrom: meta.migratedFrom, firstRun: SETTINGS.firstRun(), newer: meta.newer, status: meta.status },
    // config/load.js diagnostics: level, code, key, env, source, reason (names only).
    diagnostics: CONFIG_DIAGNOSTICS,
    // The state-file problems of this boot (state-files.js reporter: last 50, names only).
    stateFiles: stateProblems.problems(),
  });
});

// What this machine has (capabilities.js): the boot's static pass (tools with
// path/source/reason, apps, facilities, missing) plus what the login-shell
// refine pass found since. Read-only. `adapter` is this boot's platform adapter
// (platform.js): its half, whether it is the one every module's
// defaultPlatform() answers (installed), and its spawn counts by command. It
// changes with every spawn, so it stays out of /api/config.
app.get("/api/capabilities", (_req, res) => {
  res.json({
    ...CAPS.summary(),
    adapter: { name: PLATFORM.name, installed: defaultPlatform() === PLATFORM, spawnCounts: PLATFORM.spawnCounts() },
  });
});

// GET /api/diagnostics (src/server/core/diagnostics.js, phase 5 increment
// 5.17): memory, ELU, every() timers, spawns, budgets and, from the terminals
// section below, each terminal's cost. The process table is taken on request
// only (10 s memo). BUDGET_KEYS are the resource budgets it lists with their
// sources, under the budget preset (BUDGETS, 5.13).
// `build` until 5.8's build info.
const BUDGET_KEYS = [
  "terminal.transcriptTailBytes",
  "screen.scrollback",
  // Retention (5.14): the mode and the transcript sweep's three budgets.
  "retention.mode",
  "terminal.transcriptIdleDays",
  "terminal.transcriptIdleTailBytes",
  "terminal.transcriptBudgetBytes",
  // Idle hibernation and the terminal caps (5.22): all three 0 (off) on an
  // install from before 5.13 unless set.
  "terminal.idleHibernateHours",
  "terminal.softCap",
  "terminal.hardCap",
  // 5.15: the Requests run-log cap and expiry (schema rows, so listed with
  // the plugin off too).
  "requests.runLogMaxBytes",
  "requests.runLogDays",
  // 5.20: the browser xterms' scrollback (50000 on an install from before
  // 5.13) and mirror eviction's two triggers (0, off, there).
  "terminal.browserScrollback",
  "mirror.idleEvictMin",
  "mirror.budgetMb",
];
const diagnostics = registerDiagnostics({
  app,
  lifecycle,
  listProcesses: (fields) => PLATFORM.processes.list(fields),
  spawnCounts: () => PLATFORM.spawnCounts(),
  build: { version: BUILD_INFO.version, sha: BUILD_INFO.sha, dirty: BUILD_INFO.dirty, assetVersion: ASSET_VERSION, bootId: BOOT_ID },
  budgetKeys: BUDGET_KEYS,
  budgetPreset: BUDGETS,
  readRow,
  readRowSource,
  rowEnv: (key) => SCHEMA.find((row) => row.key === key)?.env ?? null,
});
// The error policy's counters (errors.js): unhandled rejections survived,
// uncaught exceptions and invariants, and each swallow() tag's count.
diagnostics.section("errors", () => ({ errors: errorCounters() }));
// The error policy's probe seams (src/server/test-seams/process.js): POST
// /api/_test/process/reject and /invariant, mounted only on a probe instance
// started with SCRIPTORIUM_TEST_PROCESS_SEAMS=1 (a process-env-only row);
// SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT=1 also leaves a rejection unhandled here,
// during module load (the boot-rejection path).
if (INSTANCE_MODE === "probe" && readRow("test.processSeams")) {
  registerProcessTestSeams(app, {
    InvariantError,
    logger: createLogger("test-seams"),
    rejectAtBoot: readRow("test.processBootReject"),
  });
}
// The route table seam (4.5a), probe instances only; it answers at request
// time, so the plugin routes registerAll adds below show.
if (INSTANCE_MODE === "probe") {
  registerRouteTableSeam(app, routeTable, { plugins: () => pluginHost.ownedPaths(), upgrades: () => upgradeRouter?.paths() ?? [] });
}
diagnostics.section("terminals", async ({ processTable }) => {
  let table = null;
  let processError = null;
  try {
    // Keyed on the sessions and their hosts: a terminal or host newer than the memoized table
    // reads a fresh one instead of a blank cost.
    table = await processTable(
      [...terminals.values()].map((s) => `${s.id}:${s.hostPid ?? ""}:${s.ptyProcess?.pid ?? ""}`).join(","),
    );
  } catch (error) {
    processError = String(error?.message || error);
  }
  const workspaceOf = new Map();
  for (const workspace of workspaceStore.list()) {
    for (const item of workspace.items || []) {
      if (item?.type === "terminal" && item.ref?.terminalId) workspaceOf.set(item.ref.terminalId, workspace.id);
    }
  }
  const rows = await host.terminalDiagnostics({ table, workspaceOf: (id) => workspaceOf.get(id) });
  const sum = (field) => rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
  // Without a process table the process-derived totals are unknown, not 0.
  const processSum = (field) => (table ? sum(field) : null);
  return {
    terminals: rows,
    terminalTotals: {
      count: rows.length,
      hostRssKb: processSum("hostRssKb"),
      descendants: processSum("descendants"),
      descendantsRssKb: processSum("descendantsRssKb"),
      mirrorEstBytes: rows.reduce((total, row) => total + row.mirror.estBytes, 0),
      transcriptBytes: sum("transcriptBytes"),
      viewers: sum("viewers"),
    },
    ...(processError ? { processError } : {}),
  };
});

// The retention core (built ahead of the plugin host, above) and its core
// providers: the terminals' transcripts, then the state files' quarantined
// copies and backups (src/server/core/state-retention.js, 5.15). The requests
// and pr-reviews plugins add theirs through ctx.retention (registerAll).
retention.register(createTerminalRetentionProvider({
  stateDir: STATE_DIR,
  transcriptDir: TERMINAL_TRANSCRIPT_DIR,
  ptyhostDir: PTYHOST_DIR,
  terminals,
  host: host.retentionFacts,
  registryProblem: () => terminalRegistryProblem,
  keepIds: () => {
    const ids = [];
    for (const workspace of workspaceStore.list()) {
      for (const item of workspace.items || []) {
        if (item?.type === "terminal" && typeof item.ref?.terminalId === "string") ids.push(item.ref.terminalId);
      }
    }
    return ids;
  },
  policy: {
    idleDays: readRow("terminal.transcriptIdleDays"),
    idleTailBytes: readRow("terminal.transcriptIdleTailBytes"),
    budgetBytes: readRow("terminal.transcriptBudgetBytes"),
  },
  ps: () => PLATFORM.processes.ps(["-axww", "-o", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 }),
}));
for (const provider of createStateRetentionProviders({
  stateDir: STATE_DIR, backupDir: STATE_BACKUP_DIR, rows: STATE_FILES, listBackups,
})) retention.register(provider);

// Idle hibernation, the Hibernate/Wake routes and the terminal caps
// (src/server/terminals/hibernation.js, phase 5 increment 5.22). The idle sweep
// runs only when terminal.idleHibernateHours > 0 (0: no timer, no ps); the soft
// cap's system card and the hard cap's 429 only when their cap is > 0 (the
// legacy preset resolves both 0). The routes refuse review terminals: Reviews
// keep their own sweep and Restore.
const hibernateLog = createLogger("hibernate");
let terminalCreatesInFlight = 0;
const openTerminalCount = () => {
  let count = 0;
  for (const session of terminals.values()) if (countsTowardCap(session, { isReviewTerminal })) count += 1;
  return count;
};
const terminalCaps = createTerminalCaps({
  softCap: readRow("terminal.softCap"),
  hardCap: readRow("terminal.hardCap"),
  count: () => openTerminalCount() + terminalCreatesInFlight,
  reportSystem: (card) => notificationStore?.reportSystem(card),
  clearSystem: (key) => notificationStore?.clearSystem(key),
});
// The version-blocked terminals' one fyi system card (5.12,
// src/server/terminals/host-protocol.js): posted once the boot restore settles
// (the "host protocol card" lifecycle step), then re-synced as a session blocks
// (hooks.onHostBlocked) or closes; resolved when none remain.
function hostBlockedRows() {
  const titled = new Map();
  for (const workspace of workspaceStore.list()) {
    for (const item of workspace.items || []) {
      if (item?.type !== "terminal" || !item.ref?.terminalId) continue;
      titled.set(item.ref.terminalId, `${workspace.name || "Untitled"} › ${item.title || "terminal"}`);
    }
  }
  return [...terminals.values()]
    .filter((session) => session.hostVersionBlocked && !session.closed)
    .map((session) => ({
      id: session.id,
      hostProtocol: session.hostProtocol ?? null,
      label: titled.get(session.id) ||
        `${isReviewTerminal(session) ? "Reviews session" : path.basename(session.cwd || "") || "terminal"} ${session.id.slice(0, 8)}`,
    }));
}
const hostBlockedCard = createHostBlockedCard({
  list: hostBlockedRows,
  supported: host.supportedHostProtocols(),
  reportSystem: (card) => notificationStore?.reportSystem(card),
  clearSystem: (key) => notificationStore?.clearSystem(key),
});
const idleHibernation = createIdleHibernation({
  hours: readRow("terminal.idleHibernateHours"),
  // Probe seam: the quiet window in ms, probe mode only.
  testMs: INSTANCE_MODE === "probe" ? readRow("test.idleHibernateMs") : undefined,
  probe: INSTANCE_MODE === "probe",
  terminals,
  host,
  isReviewTerminal,
  isShuttingDown: () => shuttingDown,
  resumeSpec: (session) => normalizeAgentResume(session.agentResume),
  // The launch a wake's recovery would build (agent-recovery.js
  // armAgentRecoveryForFreshHost): an agent that could not resume never
  // hibernates.
  resumeOk: (session) => {
    const spec = normalizeAgentResume(session.agentResume);
    if (!spec?.foregroundActive || !spec.sessionId) return false;
    const launch = buildAgentResumeLaunch(spec, {
      codexThreadState: spec.provider === "codex" ? recovery.readCodexThreadState(spec.sessionId) : null,
      assumeYolo: AGENT_RESUME_ASSUME_YOLO,
    });
    return launch.ok === true;
  },
  // A wake re-arms the agent the hibernation recorded, when the resume spec
  // still names it (restoreReviewTerminal's step).
  armResume: (session, agent) => {
    const resume = normalizeAgentResume(session.agentResume);
    if (resume?.provider === agent.provider && resume.sessionId === agent.sessionId && !resume.foregroundActive) {
      session.agentResume = normalizeAgentResume({ ...resume, foregroundActive: true, updatedAt: new Date().toISOString() });
    }
  },
  sampleProcesses: () => listProcessTree({ execFile: PLATFORM.exec }),
  onChange: (session) => {
    if (!session.closed) broadcastTerminalMessage(session, { type: "terminal", terminal: terminalSummary(session) });
    terminalCaps.recount();
  },
  lifecycle,
  whenReady: () => host.whenRestoreSettled(),
  log: hibernateLog,
});
// Mirror eviction (src/server/terminals/mirror-budget.js, phase 5 increment
// 5.20): frees the server mirror of an exited, hibernated or dead terminal
// nobody views, idle past mirror.idleEvictMin or least recently viewed first
// while all mirrors are over mirror.budgetMb; the next view or decision read
// reseeds it. Both 0 (the legacy preset): no timer, nothing read.
const MIRROR_EVICT_PROBE = INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR;
const mirrorEviction = createMirrorEviction({
  idleMin: readRow("mirror.idleEvictMin"),
  budgetMb: readRow("mirror.budgetMb"),
  // Probe seam: the idle window in ms, probe mode off the default state dir only.
  testMs: MIRROR_EVICT_PROBE ? readRow("test.mirrorEvictMs") : undefined,
  probe: MIRROR_EVICT_PROBE,
  lazySeed: MIRROR_LAZY_SEED,
  terminals,
  createScreen: createTerminalScreen,
  estBytesOf: (session) => host.mirrorStatsFor(session).estBytes,
  isShuttingDown: () => shuttingDown,
  bootHeld: () => screenDemandStats().bootHold === "held",
  spawningIds: () => host.retentionFacts.spawningIds(),
  deadCertain: (id) => host.retentionFacts.deadCertain(id),
  lifecycle,
  whenReady: () => host.whenRestoreSettled(),
  log: createLogger("mirror-evict"),
});

app.get("/api/storage", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json(await retention.status());
  } catch (error) {
    retentionLog.warn("storage status failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "Storage could not be read (see the server log).", code: "storage-error" });
  }
});

// Apply now: acts once on the fresh plan (the user's consent), in either mode;
// in enforce mode while unarmed it also arms the daily pass. Body
// {providers?: string[], scanId?: string}: a scanId other than the fresh plan's
// answers 409 scan-changed with that plan.
app.post("/api/storage/apply", jsonOnly({ message: "Send the apply request as a JSON body." }), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const body = isPlainObject(req.body) ? req.body : null;
  if (!body) {
    res.status(400).json({ ok: false, error: "The apply request is a JSON object.", code: "invalid-request" });
    return;
  }
  try {
    const { status, body: answer } = await retention.apply({ providers: body.providers, scanId: body.scanId });
    res.status(status).json(answer);
  } catch (error) {
    if (error?.status && error?.code) {
      res.status(error.status).json({ ok: false, error: error.message, code: error.code, ...(error.providers ? { providers: error.providers } : {}) });
      return;
    }
    retentionLog.warn("storage apply failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "Apply failed (see the server log).", code: "storage-error" });
  }
});

// Every plugin's state and runtime view (plugin host, phase 3 increment 3.3):
// /api/config's plugins plus title, reason, source, registered, status
// (inactive|booting|running|failed|stopped), health, timers, streams and
// pending (settings.json now asks for another on/off than this boot decided:
// a restart applies it). Read-only; {plugins: []} with none.
app.get("/api/plugins", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ plugins: pluginHost.status() });
});

// --- Unified notification core: HTTP commands (design §6, §7) ----------------
// WS (one per tab) is the push channel; these idempotent POSTs are the command
// channel. The FE renders only from server-pushed state and treats a command as
// an optimistic overlay that rolls back if it isn't acked here.
// Every refusal is the envelope {ok:false, code, error} (4.5b): sendError.
if (notificationStore) {
  const criteriaFromQuery = (q) => {
    const c = {};
    if (q.source) c.source = q.source;
    if (q.type) c.type = q.type;
    if (q.priority) c.priority = q.priority;
    if (q.groupKey) c.groupKey = q.groupKey;
    return c;
  };

  // HTTP snapshot fallback (the WS channel is primary).
  app.get("/api/notifications", (req, res) => {
    res.json({
      notifications: notificationStore.list(criteriaFromQuery(req.query)),
      stats: notificationStore.stats(),
    });
  });

  app.get("/api/notifications/history", (_req, res) => {
    res.json({ history: notificationStore.historyList() });
  });

  app.post("/api/notifications/ack", async (req, res) => {
    const { id, command, widgetId } = req.body || {};
    if (!id || !["read", "dismiss"].includes(command)) {
      sendError(req, res, new HttpError(400, "invalid_request", "id and command (read|dismiss) required"));
      return;
    }
    try {
      res.json(await notificationStore.applyCommand({ id, command, widgetId }));
    } catch (error) {
      sendError(req, res, new HttpError(500, "internal", error?.message));
    }
  });

  app.post("/api/notifications/bulk", async (req, res) => {
    const { action, ids, widgetId } = req.body || {};
    if (!["read", "dismiss"].includes(action)) {
      sendError(req, res, new HttpError(400, "invalid_request", "action (read|dismiss) required"));
      return;
    }
    try {
      res.json(await notificationStore.applyBulk({ action, ids, widgetId }));
    } catch (error) {
      sendError(req, res, new HttpError(500, "internal", error?.message));
    }
  });

  // The central notifier's fail-loud intake: window.onerror / unhandledrejection
  // and per-widget guard() throws POST here so no FE failure is ever silent.
  app.post("/api/notifications/report-error", (req, res) => {
    notificationStore.reportFeError(req.body || {});
    res.json({ ok: true });
  });

  app.get("/api/notifications/config", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(notifDndConfig.read());
  });

  app.post("/api/notifications/config", (req, res) => {
    const current = notifDndConfig.read();
    const next = notifDndConfig.merge(current, req.body);
    notifDndConfig.write(next);
    res.json(notifDndConfig.read());
  });

  // A leak-monitor refusal {ok:false, reason, error?, ...} as the envelope: its
  // reason in snake_case is the code, and the reason and the rest stay for old
  // tabs. `error` keeps the text it always had: the monitor's message, else the
  // reason (`fallback` for a result without one).
  const leakRefusal = (status, result, fallback = { reason: "request-failed", message: "request failed" }) => {
    const reason = typeof result.reason === "string" && result.reason ? result.reason : fallback.reason;
    return new HttpError(status, reason.replace(/-/g, "_"), result.error || result.reason || fallback.message, { extras: result });
  };
  const leakMonitorOff = () => new HttpError(409, "leak_monitor_not_running", "leak monitor not running");

  // Kill a runaway process the leak-monitor flagged (the watchdog Kill button).
  // The monitor is the authorizer: only a pid that currently carries a
  // runaway-process card is killable, and it re-verifies the pid is still that
  // same tty-less orphan before signalling (never a recycled pid). The loopback
  // bind is the trust wall — there is no other auth on these commands.
  app.post("/api/notifications/kill-process", async (req, res) => {
    const pid = Number(req.body?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      sendError(req, res, new HttpError(400, "bad_pid", "pid (positive integer) required"));
      return;
    }
    if (!leakMonitor) {
      sendError(req, res, leakMonitorOff());
      return;
    }
    try {
      const result = await leakMonitor.killRunaway(pid);
      if (!result.ok) {
        const status =
          result.reason === "not-flagged" || result.reason === "pid-reused" ? 403 : 400;
        sendError(req, res, leakRefusal(status, result, { reason: "kill-failed", message: "kill failed" }));
        return;
      }
      res.json(result);
    } catch (error) {
      sendError(req, res, new HttpError(500, "internal", error?.message));
    }
  });

  // Clean up leaked terminal daemons (the watchdog Clean up button). The
  // monitor computes the kill set itself, never from the request: only hosts
  // in probe-harness temp dirs whose server is provably gone (no client on any
  // socket in their state dir, seen twice at least 15s apart). Refused unless
  // the leaked-daemons card is live. Same loopback trust wall as kill-process,
  // plus a JSON body (jsonOnly: 415 json-required): a JSON POST always
  // preflights, so another website can't fire it with a simple cross-origin
  // request.
  app.post("/api/notifications/clean-leaked-daemons", jsonOnly({ message: "application/json body required" }), async (req, res) => {
    if (!leakMonitor) {
      sendError(req, res, leakMonitorOff());
      return;
    }
    try {
      const result = await leakMonitor.cleanLeakedDaemons();
      if (!result.ok) {
        const status = result.reason === "not-flagged" ? 403 : result.reason === "scan-failed" ? 500 : 409;
        sendError(req, res, leakRefusal(status, result));
        return;
      }
      res.json(result);
    } catch (error) {
      sendError(req, res, new HttpError(500, "internal", error?.message));
    }
  });

  // Test-only seam (REPORT_VIEWER_NOTIF_TEST=1) — lets probes drive the store
  // without a real source. Never registered in production.
  if (NOTIF_TEST) {
    app.post("/api/notifications/_test/emit", (req, res) => {
      const partials = Array.isArray(req.body?.partials) ? req.body.partials : [];
      const ingest = () =>
        res.json({ changed: notificationStore.ingest("test", partials).map((e) => e.id) });
      // delayMs: ingest later inside this same request — probe-shutdown-fast's
      // mutation that lands during the shutdown drain, after the first flush.
      const delayMs = Math.min(5000, Math.max(0, Number(req.body?.delayMs) || 0));
      if (delayMs) setTimeout(ingest, delayMs);
      else ingest();
    });
    app.post("/api/notifications/_test/connector", (req, res) => {
      const b = req.body || {};
      if (Array.isArray(b.returns)) notifTestState.returns = b.returns;
      if (typeof b.throws === "boolean") notifTestState.throws = b.throws;
      if (typeof b.health === "string") notifTestState.health = b.health;
      if (b.probe && typeof b.probe === "object") notifTestState.probe = b.probe;
      if (Array.isArray(b.probeAdvance)) notifTestState.probeAdvance = b.probeAdvance;
      if (b.bump) notificationStore.bump("test");
      res.json({ ok: true });
    });
    app.post("/api/notifications/_test/rule", (req, res) => {
      const { type, rule } = req.body || {};
      if (type) notificationStore.registerTypeRule(type, rule || {});
      res.json({ ok: true });
    });
    // Seed an external source's cache with mock data + reconcile it, so the
    // external connectors' cache-read -> map -> ingest path is probeable without
    // live tokens.
    app.post("/api/notifications/_test/source-cache", (req, res) => {
      const { source, data } = req.body || {};
      if (source === "slack") {
        // The slack plugin's production publication helper (its immediate
        // connector bump is what the Slack integration probes pin); nothing while
        // the plugin is off.
        pluginHost.service("slack.core")?.seedNotificationCache(data);
      }
      // The linear plugin's (3.11); nothing while it is off.
      else if (source === "linear") pluginHost.service("linear.core")?.seedNotificationCache(data);
      // The google plugin's (3.10); nothing while it is off.
      else if (source === "gmail" || source === "gcal") {
        pluginHost.service("google.core")?.seedNotificationCache(source, data);
      } else {
        res.status(400).json({ error: "unknown source" });
        return;
      }
      if (source !== "slack") notificationStore.bump(source);
      res.json({ ok: true });
    });
    // Drive a terminal's activity state directly (bypasses aiSession) so the
    // agent connector's ingest/resolve can be probed without a live agent.
    app.post("/api/notifications/_test/agent-activity", (req, res) => {
      const { id, state, evidence } = req.body || {};
      const session = terminals.get(id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      // evidence:true stands in for the agent's own busy output / hook: the
      // non-input proof a Reviews turn needs before its finish counts.
      if (evidence === true) {
        session.aiRunEvidence = true;
        if (state !== "finished") activity.noteBusyEvidence(session);
      }
      setTerminalActivity(session, state);
      res.json({ ok: true });
    });
    // Drive the Reviews notify adapter (the service's only notification path)
    // so the 'reviews' source's alert/DND/recall behavior is probeable alone.
    // Mirrors plugins/pr-reviews/server/host-adapter.js notify (the plugin may
    // be off on a notif probe server); change both together.
    const upsertReview = (partial) => (notificationStore && partial && typeof partial === "object"
      ? notificationStore.ingest("reviews", [{ ...partial, priority: "action" }]) : []);
    const resolveReview = (id, reason) => {
      const entityId = String(id || "");
      if (entityId) notificationStore?.resolve(entityId.startsWith("reviews:") ? entityId : `reviews:${entityId}`, reason);
    };
    app.post("/api/notifications/_test/reviews", (req, res) => {
      const { upsert, resolve, reason } = req.body || {};
      if (upsert && typeof upsert === "object") {
        res.json({ changed: upsertReview(upsert).map((e) => e.id) });
        return;
      }
      if (typeof resolve === "string") resolveReview(resolve, reason);
      res.json({ ok: true });
    });
    app.post("/api/notifications/_test/system", (req, res) => {
      notificationStore.reportSystem(req.body || {});
      res.json({ ok: true });
    });
    app.post("/api/notifications/_test/sweep", (_req, res) => {
      notificationStore._sweep();
      res.json({ ok: true, stats: notificationStore.stats() });
    });
    // Drive one reconcile for a source (the warmer path) so a probe can assert
    // tab-closed discovery without issuing the widget GET.
    app.post("/api/notifications/_test/reconcile", (req, res) => {
      notificationStore.bump(req.body?.source);
      res.json({ ok: true });
    });
    app.get("/api/notifications/_test/stats", (_req, res) => {
      res.json(notificationStore.stats());
    });
  }
}

// --- Surface the EXISTING report-viewer tab on a notification click ----------
// An OS notification's click pings this endpoint (terminal-notifier -execute —
// see notification-os.js) INSTEAD of `-open <url>`, which always spawns a NEW
// tab for a changed #hash. We steer the default Chrome-family browser to the
// already-open dashboard tab, navigate it to the deep link (a #hash change the
// FE picks up through hashchange — no reload), and focus it. Falls back to a
// plain open (a new tab: the platform adapter's openUrl, `open` on macOS,
// xdg-open on Linux) for a non-Chrome default browser, when Automation
// permission isn't granted, or off macOS (the adapter has no tab steer there).
// Only ever our OWN loopback dashboard, never an arbitrary URL. Lives here
// beside /api/notifications/ack but OUTSIDE `if (notificationStore)` so it
// still works with NOTIF=0.
function isOwnDashboardUrl(url) {
  // By origin, never by prefix (http://localhost:<port>@evil, :<port>0).
  return trustWall.isOwnUrl(url);
}

app.post("/api/notifications/open", (req, res) => {
  const target = typeof req.body?.target === "string" ? req.body.target.trim() : "";
  if (!isOwnDashboardUrl(target)) {
    sendError(req, res, new HttpError(400, "invalid_target", "target must be the local dashboard URL."));
    return;
  }
  // {ok, method} (plus `reason` when the adapter has no opener) and any extra.
  // A failed open stays a 200 {ok:false} and gains a code (`unavailable`: no
  // opener; `open_failed`) and an `error` unless the steer's is there.
  const openFailure = (result, extra) => ({
    code: result.reason ? result.reason.replace(/-/g, "_") : "open_failed",
    error: extra.error || (result.reason ? "No URL opener is available here." : "Opening the dashboard URL failed."),
  });
  const fallbackOpen = (method, extra = {}) =>
    PLATFORM.openUrl(target).then((result) =>
      res.json({
        ok: result.ok, method, ...extra, ...(result.reason ? { reason: result.reason } : {}),
        ...(result.ok ? {} : openFailure(result, extra)),
      }),
    );
  const steer = PLATFORM.steerBrowserTab; // null off macOS
  if (!steer) {
    fallbackOpen("open");
    return;
  }
  // Navigate our loopback tab to the deep link (navigate:true). Fallback: a
  // plain openUrl (a new tab). (The google plugin's /api/gmail/open answers
  // {ok:false} for a client window.open instead — a new tab is wrong for Gmail.)
  steer(
    {
      url: target,
      match: [
        { kind: "contains", value: `localhost:${PORT}` },
        { kind: "contains", value: `127.0.0.1:${PORT}` },
      ],
      navigate: true,
      dryRunEnv: "REPORT_VIEWER_NOTIF_OPEN_DRYRUN",
    },
    (result) => {
      if (result.dryRun) {
        res.json({ ok: true, dryRun: true, method: "steer", bundleId: result.bundleId, target });
        return;
      }
      if (!result.chromeFamily) {
        fallbackOpen("open");
        return;
      }
      if (!result.ok) {
        fallbackOpen("open-fallback", { error: result.error });
        return;
      }
      res.json({ ok: true, method: "steer" });
    },
  );
});

// --- Workspaces: HTTP command channel (design §6) ----------------------------
// WS (one per tab) is the push channel; these idempotent POSTs are the command
// channel. The FE renders only from pushed state and treats each command as an
// optimistic overlay that rolls back if it isn't acked here.
if (workspaceStore) {
  const ok = (res, extra = {}) => res.json({ ok: true, ...extra, stats: workspaceStore.stats() });
  // A refusal is the HTTP kit's envelope {ok: false, code, error} (4.5b): the
  // status and the `error` text are the ones these routes always answered, the
  // code is new. A store throw is the FILE_ROOTS wall's (assertPathAllowed:
  // 400 invalid_path, 403 path_not_allowed) or unexpected (500 internal, its
  // own message, as before).
  const refuse = (res, status, code, error) => res.status(status).json({ ok: false, code, error });
  const WALL_CODES = { 400: "invalid_path", 403: "path_not_allowed" };
  const fail = (res, error) => {
    const status = error?.status || 500;
    const message = typeof error?.message === "string" && error.message ? error.message : "Unexpected server error.";
    refuse(res, status, WALL_CODES[status] || (status >= 500 ? "internal" : "request_failed"), message);
  };
  // The refusals whose text names a workspace or an item tell which one.
  const missingCode = (id, itemCode) => (workspaceStore.get(id) ? itemCode : "workspace_not_found");
  // HTTP snapshot fallback (the WS channel is primary).
  app.get("/api/workspaces", (_req, res) => {
    res.json({ workspaces: workspaceStore.list(), stats: workspaceStore.stats() });
  });

  app.post("/api/workspaces/create", (req, res) => {
    try {
      const workspace = workspaceStore.create(req.body || {});
      ok(res, { workspace });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/workspaces/update", (req, res) => {
    try {
      const ws = workspaceStore.update((req.body || {}).id, req.body || {});
      if (!ws) {
        refuse(res, 404, "workspace_not_found", "no such workspace");
        return;
      }
      ok(res, { workspace: ws });
    } catch (error) {
      // baseTerminalDir outside FILE_ROOTS throws {status:403}; fail maps it.
      fail(res, error);
    }
  });

  app.post("/api/workspaces/add-item", (req, res) => {
    try {
      const item = workspaceStore.addItem((req.body || {}).id, req.body || {});
      if (!item) {
        refuse(res, 400, missingCode((req.body || {}).id, "invalid_item"), "no such workspace or invalid item");
        return;
      }
      ok(res, { item });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/workspaces/remove-item", (req, res) => {
    const { id, itemId } = req.body || {};
    workspaceStore.removeItem(id, itemId); // idempotent
    ok(res);
  });

  // Manual window rename. `title:""` clears back to the derived name.
  app.post("/api/workspaces/rename-item", (req, res) => {
    const { id, itemId, title } = req.body || {};
    const item = workspaceStore.renameItem(id, itemId, title);
    if (!item) {
      refuse(res, 404, missingCode(id, "item_not_found"), "no such workspace or item");
      return;
    }
    ok(res, { item });
  });

  app.post("/api/workspaces/reorder-items", (req, res) => {
    const { id, itemIds } = req.body || {};
    workspaceStore.reorderItems(id, itemIds);
    ok(res);
  });

  // The workspace's own dedicated folder (see resolveWorkspaceHomeDir): the path is
  // derived SERVER-side from the opaque id — the FE never builds it — and the folder
  // is created only when create:true (so merely viewing settings doesn't litter the
  // disk). Used by the settings popup to display + copy the path; the terminal
  // "home" target creates+opens it. Unknown id => 404 (safe no-op).
  app.post("/api/workspaces/home-dir", (req, res) => {
    const { id, create } = req.body || {};
    const ws = typeof id === "string" ? workspaceStore.get(id) : null;
    if (!ws) {
      refuse(res, 404, "workspace_not_found", "no such workspace");
      return;
    }
    const dir = resolveWorkspaceHomeDir(ws, { create: create === true });
    ok(res, { path: dir, exists: fsSync.existsSync(dir) });
  });

  app.post("/api/workspaces/reorder", (req, res) => {
    workspaceStore.reorderWorkspaces((req.body || {}).order);
    ok(res);
  });

  app.post("/api/workspaces/duplicate", (req, res) => {
    try {
      const ws = workspaceStore.duplicate((req.body || {}).id);
      if (!ws) {
        refuse(res, 404, "workspace_not_found", "no such workspace");
        return;
      }
      ok(res, { workspace: ws });
    } catch (error) {
      fail(res, error);
    }
  });

  // delete = composition only. withDir:true is the explicit, confirmed variant
  // that ALSO moves the dir to Trash (never rm -rf).
  app.post("/api/workspaces/delete", async (req, res) => {
    const { id, withDir } = req.body || {};
    try {
      if (withDir) await workspaceStore.deleteWithDir(id);
      else workspaceStore.delete(id);
      ok(res);
    } catch (error) {
      fail(res, error);
    }
  });

  // Test-only seam (REPORT_VIEWER_WORKSPACES_TEST=1) — never registered in prod.
  if (WORKSPACES_TEST) {
    app.post("/api/workspaces/_test/sweep", (_req, res) => {
      workspaceStore._sweep();
      res.json({ ok: true, stats: workspaceStore.stats() });
    });
    app.get("/api/workspaces/_test/stats", (_req, res) => {
      res.json(workspaceStore.stats());
    });
    app.post("/api/workspaces/_test/reset", (_req, res) => {
      // composition-only wipe for a clean probe run (dirs are left on disk).
      for (const w of workspaceStore.list()) workspaceStore.delete(w.id);
      res.json({ ok: true, stats: workspaceStore.stats() });
    });
  }
}

// --- WAKE tasks: HTTP command channel (design §6 shape) ----------------------
// WS (one per tab) is the push channel; these POSTs are the command channel —
// one per keystroke verb. The apply-by-id verbs (pick/sleep/wait/park/done/drop/
// confirm/dismiss on a given id) are naturally idempotent, but `capture` (mints a
// new id) and `nudge` (advances a ladder) are NOT retry-safe on their own — so a
// caller supplies an idempotency `commandId` and a retry with the same id returns
// the CACHED response without re-applying (the standard idempotency-key pattern).
// The store pushes the resulting delta(s) over the WS; the FE treats a command as
// an optimistic overlay that rolls back if it isn't acked here.
if (taskStore) {
  // commandId -> { at, response }. Short TTL; bounded. In-memory (a retry outlives
  // one dropped response, not a restart — a post-restart retry is vanishingly rare
  // and degrades to at-most-once-more, never silent corruption).
  // 2 min, at most 2000 (expired first, then oldest): the kit's command cache.
  const taskCmdCache = createCommandCache({ ttlMs: 2 * 60 * 1000, max: 2000 });
  // The verb table: request body -> store call. `capture`/`ingest` create;
  // the rest act on an existing id. A rejected command (e.g. a bare re-sleep on a
  // smoldering item) returns { ok:false, reason } — NOT an HTTP error — so the FE
  // can show the bounded menu rather than treat it as a transport failure.
  const TASK_COMMANDS = {
    capture: (b) => taskStore.capture(b),
    ingest: (b) => taskStore.ingest(b.source, b.items || b.partials),
    pick: (b) => taskStore.pick(b.id),
    wake: (b) => taskStore.wake(b.id),
    sleep: (b) => taskStore.sleep(b.id, b),
    // Temporary design exception: normal-mode `s` may create a completion-shaped
    // hot event directly asleep for a REAL terminal. The FE supplies only the
    // terminal identity + date; provenance, label, stable id, type, and clear
    // policy stay server/store-owned. Atomic hotSleep avoids an open->asleep
    // flicker/pulse and safely handles a real hot event winning the editor race.
    "sleep-terminal": (b) => {
      const terminalId =
        typeof b.terminalId === "string" ? b.terminalId.trim() : "";
      const session = terminalId ? terminals.get(terminalId) : null;
      if (!session || session.closed) {
        return { ok: false, reason: "terminal-not-found" };
      }
      // A Reviews session never enters the WAKE hot lane, not even asleep.
      if (isReviewTerminal(session)) return { ok: false, reason: "review-session" };
      return taskStore.hotSleep({
        terminalId,
        title: agentLabel(session),
        date: b.date,
        episodeTs: currentTerminalHotEpisodeTs(session),
      });
    },
    wait: (b) => taskStore.wait(b.id, b),
    park: (b) => taskStore.park(b.id, b),
    nudge: (b) => taskStore.nudge(b.id),
    done: (b) => taskStore.done(b.id),
    drop: (b) => taskStore.drop(b.id),
    confirm: (b) => taskStore.confirmResolution(b.id),
    dismiss: (b) => taskStore.dismissResolution(b.id),
    // Hot-lane: hotSignal/hotResume/hotInput/hotTerminalGone remain SERVER-driven
    // only (activity machine + input parser). `sleep-terminal` above is the narrow
    // exception and validates/derives the terminal event server-side; it does not
    // expose the general typed-event ingress. touch is dim-on-visit.
    touch: (b) => taskStore.touchHot(b.id),
  };
  // A rejected command's envelope fields (4.5b): its code is the reason in
  // snake_case and its error a short message. `reason` stays beside them, the
  // field old tabs (wake.js reasonText, linear-plan) read.
  const TASK_REJECTION_MESSAGES = {
    "backstop-required": "Waiting needs a backstop date.",
    "invalid-date": "That date is not in the future.",
    "invalid-source-ref": "That source reference is not valid.",
    "no-proposal": "The task has no proposed resolution.",
    "no-terminal": "No terminal was named.",
    "not-waiting": "Only a waiting task can be nudged.",
    "nudge-exhausted": "The nudge ladder is exhausted.",
    "owned-cool": "That terminal event already has a cool-lane disposition.",
    "parole-required": "Parking needs a parole date.",
    "review-session": "A Reviews session never enters WAKE.",
    "smolder-bare-resleep-blocked": "A smoldering task needs an anchored sleep, not a bare re-sleep.",
    "terminal-not-found": "That terminal is no longer open.",
  };
  const taskRejection = (command, reason) => {
    const code = typeof reason === "string" ? reason.replace(/-/g, "_") : "";
    return {
      ok: false,
      code: /^[a-z][a-z0-9_]*$/.test(code) ? code : "task_command_rejected",
      error: TASK_REJECTION_MESSAGES[reason] || `The ${command} command was refused.`,
    };
  };
  // A 503 refusal: the change is not acknowledged until it is on disk.
  const taskPersistFailure = (command, reason, what) => ({
    ok: false,
    code: reason.replace(/-/g, "_"),
    error: `${command} failed: ${what} could not be saved; retry.`,
    reason,
  });

  // HTTP snapshot fallback (the WS channel is primary).
  app.get("/api/tasks", (_req, res) => {
    res.json({ tasks: taskStore.list(), stats: taskStore.stats() });
  });

  app.post("/api/tasks/:command", (req, res) => {
    // Own keys only: /api/tasks/constructor is an unknown command, not Object.
    const fn = Object.hasOwn(TASK_COMMANDS, req.params.command) ? TASK_COMMANDS[req.params.command] : null;
    if (!fn) {
      res.status(404).json({
        ok: false,
        code: "unknown_task_command",
        error: `unknown task command: ${req.params.command}`,
      });
      return;
    }
    const body = req.body || {};
    // Retry-idempotency: a repeat with the same commandId returns the cached
    // response WITHOUT re-applying (so a retried capture doesn't duplicate, a
    // retried nudge doesn't double-advance/double-send). Distinct commandIds are
    // distinct intents (two deliberate nudges still count twice — correct).
    const cid = typeof body.commandId === "string" ? body.commandId : null;
    const cached = taskCmdCache.recall(cid);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const sleepTerminalId =
        req.params.command === "sleep-terminal" &&
        typeof body.terminalId === "string"
          ? body.terminalId.trim()
          : "";
      const referencedHotId =
        typeof body.id === "string" && body.id.startsWith("hot:")
          ? body.id
          : sleepTerminalId
            ? `hot:${sleepTerminalId}`
          : null;
      const referencedHot = referencedHotId
        ? taskStore.get(referencedHotId)
        : null;
      const sleepTerminalSession =
        req.params.command === "sleep-terminal" && referencedHotId
          ? terminals.get(referencedHotId.slice("hot:".length))
          : null;
      // The command itself rejects a Reviews session; skip its watermark write.
      const reviewSleep = isReviewTerminal(sleepTerminalSession);
      // A direct terminal sleep can mint the hot identity from scratch. Capture
      // the terminal's current episode here; an existing task uses the usual
      // watermark-first disposition order, while a new task commits first and
      // then writes this watermark below.
      const sleepTerminalEpisodeTs =
        (!referencedHot || referencedHot.lane === "hot") &&
        Number(body.date) > Date.now()
          ? currentTerminalHotEpisodeTs(sleepTerminalSession)
          : null;
      if (
        referencedHotId &&
        referencedHot &&
        !reviewSleep &&
        !persistHotTaskWatermark(
          referencedHotId.slice("hot:".length),
          sleepTerminalEpisodeTs,
        )
      ) {
        // Never let a browser-visible disposition outrun the terminal-side
        // no-resurrect watermark. A retry is safe and idempotent.
        res.status(503).json(
          taskPersistFailure(req.params.command, "watermark-persist-failed", "the terminal's wake watermark"),
        );
        return;
      }
      const result = fn(body) || { ok: true };
      const hotId =
        typeof result.id === "string" && result.id.startsWith("hot:")
          ? result.id
          : typeof body.id === "string" && body.id.startsWith("hot:")
            ? body.id
            : null;
      if (hotId && result.ok !== false && !taskStore.flush().ok) {
        // Do not acknowledge/cache a disposition which only exists in memory.
        // A retry re-applies the idempotent command and gets another flush.
        res.status(503).json(taskPersistFailure(req.params.command, "persist-failed", "the task change"));
        return;
      }
      if (
        TASKS_TEST &&
        req.params.command === "sleep-terminal" &&
        !referencedHot &&
        Number.isFinite(sleepTerminalEpisodeTs) &&
        body.crashAfterTaskPersist === true
      ) {
        process.kill(process.pid, "SIGKILL");
        return;
      }
      if (
        req.params.command === "sleep-terminal" &&
        !referencedHot &&
        result.ok !== false &&
        Number.isFinite(sleepTerminalEpisodeTs) &&
        !persistHotTaskWatermark(
          referencedHotId.slice("hot:".length),
          sleepTerminalEpisodeTs,
        )
      ) {
        // For a newly-minted sleep, tasks.json is the commit record and must
        // land first. A crash here is safe: the floor recognizes the durable
        // asleep episode above and repairs this watermark without reopening it.
        res.status(503).json(
          taskPersistFailure(req.params.command, "watermark-persist-failed", "the terminal's wake watermark"),
        );
        return;
      }
      // A rejected command stays a 200 (the FE shows its bounded menu, not a
      // transport error) and gains the envelope's code and error; the store's
      // own fields win.
      const rejection =
        result.ok === false ? taskRejection(req.params.command, result.reason) : null;
      const response = { ...rejection, ...result, stats: taskStore.stats() };
      taskCmdCache.remember(cid, response);
      res.json(response);
    } catch (error) {
      res.status(400).json({
        ok: false,
        code: "invalid_request",
        error:
          typeof error?.message === "string" && error.message
            ? error.message
            : "The task command failed.",
      });
    }
  });

  // Test-only seam (REPORT_VIEWER_TASKS_TEST=1) — never registered in prod.
  if (TASKS_TEST) {
    app.post("/api/tasks/_test/sweep", async (_req, res) => {
      await taskStore.sweep(); // await the async evidence pass so probes are deterministic
      res.json({ ok: true, stats: taskStore.stats() });
    });
    app.get("/api/tasks/_test/stats", (_req, res) => {
      res.json(taskStore.stats());
    });
    app.get("/api/tasks/_test/invariants", (_req, res) => {
      res.json({ violations: taskStore.assertInvariants() });
    });
    app.post("/api/tasks/_test/fail-saves", (req, res) => {
      const count = Number(req.body?.count);
      const after = Number(req.body?.after);
      taskStoreTestSaveFailuresRemaining =
        Number.isSafeInteger(count) && count > 0 ? count : 0;
      taskStoreTestSavePassesBeforeFailure =
        taskStoreTestSaveFailuresRemaining > 0 &&
        Number.isSafeInteger(after) &&
        after > 0
          ? after
          : 0;
      res.json({
        ok: true,
        remaining: taskStoreTestSaveFailuresRemaining,
        passesBeforeFailure: taskStoreTestSavePassesBeforeFailure,
      });
    });
    app.post("/api/tasks/_test/forget-signal-cursor", (req, res) => {
      const session = terminals.get(req.body?.id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      session.agentLastSignalEpisodeTs = null;
      session.agentLastSignalSpoolKey = null;
      session.agentLastSignalSpoolMtimeMs = null;
      saveTerminalRegistry();
      res.json({ ok: true });
    });
    // Drive the hot lane without a real terminal (the activity machine's
    // transitions are normally the only producer). Mirrors the classifier in
    // emitHotLaneSignal so a probe can inject completion/waiting/resume/gone.
    app.post("/api/tasks/_test/hot-signal", (req, res) => {
      res.json({ ok: true, result: taskStore.hotSignal(req.body || {}), stats: taskStore.stats() });
    });
    app.post("/api/tasks/_test/hot-resume", (req, res) => {
      res.json({ ok: true, result: durableHotResume((req.body || {}).terminalId), stats: taskStore.stats() });
    });
    app.post("/api/tasks/_test/hot-input", (req, res) => {
      res.json({ ok: true, result: durableHotInput((req.body || {}).terminalId), stats: taskStore.stats() });
    });
    app.post("/api/tasks/_test/hot-gone", (req, res) => {
      res.json({ ok: true, result: durableHotTerminalGone((req.body || {}).terminalId), stats: taskStore.stats() });
    });
    // Seed an activity episode WITHOUT its normal hot ingress. This models the
    // exact missed-transition floor premise without first creating/clearing a
    // task (whose history episode token correctly proves it was already handled).
    app.post("/api/tasks/_test/missed-hot-activity", (req, res) => {
      const session = terminals.get(req.body?.id);
      const state = req.body?.state;
      if (!session || !["finished", "waiting"].includes(state)) {
        res.status(400).json({ error: "terminal + finished/waiting required" });
        return;
      }
      session.activity = {
        ...session.activity,
        state,
        updatedAt: new Date().toISOString(),
      };
      session.hotLastFinishTs = null;
      saveTerminalRegistry();
      res.json({ ok: true, activity: session.activity });
    });
    // The Reviews composer read behind a send (plugin-core.js readFrameOf), on
    // any terminal: pins its read-start check against a read parked behind a
    // viewer's first replay (probe-demand-first E13). The composer classifier
    // is the pr-reviews plugin's since 3.15: "text" when typed since the read
    // began, else "unclassified".
    app.post("/api/tasks/_test/review-screen-read", async (req, res) => {
      const session = terminals.get(req.body?.id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      const read = await pluginCore.core.terminals.readFrame(session.id);
      res.json({
        ok: true,
        result: read ? {
          bracketedPaste: read.modes?.bracketedPaste,
          typedSinceRead: read.typedSinceRead === true,
          composer: read.typedSinceRead === true ? "text" : "unclassified",
        } : null,
      });
    });
    // Hold the Reviews ps sample (none starts while held) and report its age:
    // pins a projection against a sample taken before a Codex exit, and one
    // read past the trust window.
    app.post("/api/tasks/_test/review-ps", (req, res) => {
      if (typeof req.body?.hold === "boolean") reviewPsHold = req.body.hold;
      res.json({
        ok: true,
        hold: reviewPsHold,
        sampleAgeMs: reviewPsMemo.output == null ? null : Date.now() - reviewPsMemo.at,
      });
    });
    app.post("/api/tasks/_test/arm-agent", (req, res) => {
      const session = terminals.get(req.body?.id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      const kind = ["codex", "cursor"].includes(req.body?.kind) ? req.body.kind : "claude";
      session.aiSession = {
        command: kind,
        kind,
        startedAt: new Date().toISOString(),
      };
      session.activity = {
        ...session.activity,
        state: "running",
        command: kind,
        kind,
        updatedAt: new Date().toISOString(),
      };
      saveTerminalRegistry();
      res.json({ ok: true });
    });
    // One terminal's hooks-first state (agent-activity.js, 4.26): the boot's
    // agents.stateMode, its last hook record (`current`: of its agent run and
    // lifecycle generation now, the record structuredStateFor reads) and its
    // shadow episode, plus the store's own stats.
    app.get("/api/tasks/_test/agent-state", (req, res) => {
      const session = terminals.get(req.query.id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      const hook = session.agentHook;
      const episode = session.agentShadow;
      res.json({
        mode: AGENT_STATE_MODE,
        agentHook: hook
          ? {
              state: hook.state,
              origin: hook.origin,
              at: hook.at,
              current:
                hook.aiSession === session.aiSession &&
                (hook.generation ?? null) === (session.agentLifecycleGeneration ?? null),
            }
          : null,
        agentShadow: episode ? { key: episode.key, recorded: episode.recorded, fromHooks: episode.fromHooks } : null,
        store: agentStateShadow.stats(),
      });
    });
    app.post("/api/tasks/_test/drop-ptyhost-link", (req, res) => {
      const session = terminals.get(req.body?.id);
      if (!session || session.host !== "ptyhost" || !session.hostLink) {
        res.status(409).json({ ok: false, error: "live ptyhost link required" });
        return;
      }
      session.hostLink.destroy();
      res.json({ ok: true });
    });
    // Lazy mirror seeding (item 10): the seed/budget counters and per-session
    // states, and a grid read through the one accessor (`seed` = a decision
    // read; `delayMs` runs it later and logs the outcome, for a read that lands
    // mid-shutdown).
    app.get("/api/tasks/_test/mirror-stats", (req, res) => {
      res.json(mirrorSeedStats());
    });
    app.post("/api/tasks/_test/mirror-read", async (req, res) => {
      const session = terminals.get(req.body?.id);
      if (!session) {
        res.status(404).json({ error: "no such terminal" });
        return;
      }
      const seed = req.body?.seed === true;
      const delayMs = Number(req.body?.delayMs) || 0;
      if (delayMs > 0) {
        setTimeout(() => {
          const screen = mirrorForRead(session, { seed });
          terminalsLog.info(
            `[test] mirror-read state=${session.mirrorSeed} available=${screen ? 1 : 0} shutting=${shuttingDown ? 1 : 0}`,
          );
        }, delayMs);
        res.json({ scheduled: true });
        return;
      }
      const screen = mirrorForRead(session, { seed });
      if (!screen) {
        res.json({ available: false, state: session.mirrorSeed });
        return;
      }
      const view = await screen.readViewport();
      const modes = view ? screen.readFrame()?.modes : null;
      res.json({
        available: true,
        state: session.mirrorSeed,
        lines: view?.lines || [],
        alt: Boolean(view?.alt),
        bracketedPaste: modes?.bracketedPaste,
        mouse: modes?.mouse,
      });
    });
    // Drive the reconcile floor on demand (its live cadence is 30s).
    // `forgetWatermark` models the task-first half of a split commit; it does
    // NOT erase the task/history episode token, which remains authoritative.
    app.post("/api/tasks/_test/hot-floor", (req, res) => {
      let forgotWatermark = false;
      for (const id of Array.isArray(req.body?.forgetWatermark) ? req.body.forgetWatermark : []) {
        const s = terminals.get(id);
        if (s) {
          s.hotLastFinishTs = null;
          forgotWatermark = true;
        }
      }
      // Make the test premise durable before driving the floor. This allows a
      // crash seam to exercise the real task-written/watermark-missing state.
      if (forgotWatermark) saveTerminalRegistry();
      const crashAfterTaskPersist = req.body?.crashAfterTaskPersist === true;
      res.json({
        ok: true,
        surfaced: reconcileHotLaneFloor({
          afterTaskPersist: crashAfterTaskPersist
            ? () => process.kill(process.pid, "SIGKILL")
            : undefined,
        }),
        stats: taskStore.stats(),
      });
    });
  }
}

// --- Shared widget-dismiss ledger + routes ------------------------------------
// The Linear and Gmail "× dismissed here" ledgers, and their /dismiss + /clear
// route pairs, were copy-pasted; these are the one copy. A ledger is a durable,
// capped id list persisted atomically (writeAtomicJson) — a LOCAL birth/serve
// filter, never an upstream mutation; onChange invalidates the source cache and
// bridges the × into the unified store.
// A corrupt ledger is quarantined with a card (state-files.js) and the widget
// starts with nothing dismissed; a newer version's ledger is read, never
// written this session.
function loadDismissedIds(statePath, name) {
  const loaded = loadStateFile(statePath, {
    name,
    version: stateFileRow(name).version,
    validate: (json) => {
      if (!isPlainObject(json)) return "is not an object";
      if (json.dismissed !== undefined && !Array.isArray(json.dismissed)) return "dismissed is not a list";
      return true;
    },
    defaults: () => null,
    backupDir: STATE_BACKUP_DIR,
    onProblem: stateProblems.onProblem,
    log: stateLog,
  });
  const ids = Array.isArray(loaded.data?.dismissed)
    ? loaded.data.dismissed.filter((id) => typeof id === "string")
    : [];
  return { ids, readOnly: loaded.status === "newer" };
}

function makeDismissLedger({ statePath, name, cap, onChange }) {
  const loaded = loadDismissedIds(statePath, name);
  const dismissed = loaded.ids;
  let readOnly = loaded.readOnly;
  const set = new Set(dismissed);
  function save() {
    if (readOnly) return;
    try {
      fsSync.mkdirSync(STATE_DIR, { recursive: true });
      writeAtomicJson(statePath, { version: stateFileRow(name).version, dismissed });
    } catch (error) {
      notifLog.warn(`Unable to persist ${statePath}:`, error.message);
    }
  }
  function dismiss(ids) {
    let changed = false;
    for (const id of ids) {
      if (typeof id !== "string" || !id || set.has(id)) continue;
      set.add(id);
      dismissed.push(id);
      changed = true;
    }
    if (dismissed.length > cap) {
      const removed = dismissed.splice(0, dismissed.length - cap);
      for (const id of removed) set.delete(id);
    }
    if (changed) {
      save();
      onChange?.(ids);
    }
    return changed;
  }
  // Disconnect (2.7): forget every hide and remove the file (a newer
  // version's included: the integration's data goes whole). False when the
  // file stays (the removal failed).
  function reset() {
    dismissed.length = 0;
    set.clear();
    readOnly = false;
    try {
      fsSync.rmSync(statePath, { force: true });
      return true;
    } catch (error) {
      notifLog.warn(`Unable to remove ${statePath}:`, error.message);
      return false;
    }
  }
  return { has: (id) => set.has(id), dismiss, reset };
}

// The /dismiss (explicit ids) + /clear (ids, or everything `read` reports unread)
// route pair, identical between Linear and Gmail (the linear and google plugins
// pass their own routers, 3.11 and 3.10).
function registerWidgetDismissRoutes(base, dismiss, read, router = app) {
  router.post(`${base}/dismiss`, (req, res) => {
    const ids = Array.isArray(req.body?.ids)
      ? req.body.ids
      : req.body?.id != null
        ? [req.body.id]
        : [];
    if (!ids.length) {
      res.status(400).json({ ok: false, code: "invalid_request", error: "Provide a notification id to dismiss." });
      return;
    }
    dismiss(ids);
    res.json({ ok: true });
  });
  router.post(`${base}/clear`, async (req, res) => {
    const ids = Array.isArray(req.body?.ids)
      ? req.body.ids.filter((id) => typeof id === "string")
      : null;
    if (ids && ids.length) {
      dismiss(ids);
      res.json({ ok: true });
      return;
    }
    // No ids supplied: dismiss everything the source currently reports unread.
    const result = await read();
    dismiss((result.notifications || []).map((n) => n.id));
    res.json({ ok: true });
  });
}

// A Connect stores what it was given in STATE_DIR/secrets.json (SECRETS, 2.6b),
// which takes effect at once and on every later boot. An env line for that
// credential (the launch env, or .env.local on the primary) answers before the
// store, so a different non-blank value there would hide the Connect: the route
// refuses first, before any upstream call or write, with 409. `error` stays the
// sentence (every Connect widget shows data.error as text, an old tab too); it
// names every env name to remove, never a value, so one edit and restart
// clears a two-key Connect. `source`/`name` are the first hit's, `names` all.
// The envelope since 4.5b (ok:false added).
function credentialOverriddenBody(hits) {
  return {
    ok: false,
    error: overriddenSentence(hits),
    code: "credential-overridden",
    source: hits[0].source,
    name: hits[0].name,
    names: hits.map((hit) => hit.name),
  };
}

// The store's own 409 sentence for one hit; for more, the names grouped by
// where each is set (the launch env, or one env file).
function overriddenSentence(hits) {
  if (hits.length === 1) return credentialOverriddenMessage(hits[0]);
  const groups = new Map();
  for (const { source, name, file } of hits) {
    const where = source === "file" ? file || "an env file" : "the server's launch environment (the launchd plist or the shell)";
    const group = groups.get(`${source}:${where}`) || { where, names: [] };
    group.names.push(name);
    groups.set(`${source}:${where}`, group);
  }
  const sets = [...groups.values()].map(({ where, names }) => `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} set in ${where}`);
  if (sets.length > 1) return `${sets.join(" and ")}; they override a Connect: remove each and restart, then Connect again.`;
  const fix = hits[0].source === "file" ? "remove those lines" : "remove them there";
  return `${sets[0]} and override a Connect: ${fix} and restart, then Connect again.`;
}

// --- Integration gates (phase 2 increment 2.9b) -------------------------------
// The credential-backed four (slack, linear, gmail, gcal) run only while
// integrations.<id>.enabled is on: SETTINGS.live, read at call time (an env
// line, else settings.json), so a PATCH applies at once (their rows are not
// restartRequired). Off, nothing reaches upstream: the credential accessors
// (slackUserToken, slackRealtimeCredential, linearToken, getGmailAccessToken)
// answer none, the boot starters skip it, the notification connectors and the
// WAKE adapters read nothing (health "not configured": no degraded card), the
// status and list routes answer 200 {configured: false, disabled: true}
// (Google's keep `setup`, which the widgets branch on), and the routes that
// write upstream answer 409 integration-disabled. Cards already in the store
// stay (reconcile is discover-only); only Disconnect purges them. An old FE
// reads such a body as "not configured".
const GATED_INTEGRATION_NAMES = Object.freeze({ slack: "Slack", linear: "Linear", gmail: "Gmail", gcal: "Google Calendar" });

function integrationEnabled(id) {
  return SETTINGS.live(`integrations.${id}.enabled`) === true;
}

function integrationDisabledMessage(id) {
  return `${GATED_INTEGRATION_NAMES[id]} is turned off in Settings.`;
}

// A route that writes upstream: answers 409 and returns true while `id` is off.
function refuseDisabledIntegration(res, id) {
  if (integrationEnabled(id)) return false;
  res.status(409).json({ ok: false, error: integrationDisabledMessage(id), code: "integration-disabled", configured: false, disabled: true });
  return true;
}

// Connect turns its integration on. An env line that decides the key and
// keeps it off would leave the credential stored and unused, so Connect
// refuses first (before any upstream call or write) with the PATCH route's
// setting-overridden body, naming that line.
function integrationForcedOff(id) {
  return Boolean(SETTINGS.overriddenBy(`integrations.${id}.enabled`)) && !integrationEnabled(id);
}

function settingOverriddenBody(id) {
  const hit = SETTINGS.overriddenBy(`integrations.${id}.enabled`);
  return { ok: false, error: settingOverriddenMessage(hit), code: "setting-overridden", keys: [hit.key], source: hit.source, name: hit.name };
}

// Connect's enable, after its upstream check and before its credential write
// (one synchronous turn): only the ids that are off and not decided by an env
// line, so an env line forcing one on never refuses. Throws the store's coded
// errors (409 settings-newer, 503 settings-not-ready) with nothing changed;
// returns the ids it turned on, carrying `restore` (each key's prior stored
// value, or null to unset one that was missing or invalid) for
// undoConnectEnable.
function enableIntegrations(ids, why) {
  const turnOn = ids.filter((id) => !integrationEnabled(id) && !SETTINGS.overriddenBy(`integrations.${id}.enabled`));
  if (!turnOn.length) return [];
  const keys = turnOn.map((id) => `integrations.${id}.enabled`);
  const stored = new Map(SETTINGS.rows().filter((row) => keys.includes(row.key)).map((row) => [row.key, row.stored]));
  const restore = Object.fromEntries(keys.map((key) => [key, typeof stored.get(key) === "boolean" ? stored.get(key) : null]));
  SETTINGS.patch(Object.fromEntries(keys.map((key) => [key, true])));
  settingsLog.info(`[settings] patched ${keys.join(",")} (${why})`);
  return Object.assign(turnOn, { restore });
}

// A Connect whose credential write failed after enableIntegrations turned ids
// on puts them back (same turn: no worker started in between), so "on" never
// runs on an older stored credential with its workers down. Best effort,
// logged; never throws.
function undoConnectEnable(enabled, what) {
  if (!enabled?.length || !enabled.restore) return;
  try {
    SETTINGS.patch(enabled.restore);
    settingsLog.info(`[settings] patched ${Object.keys(enabled.restore).join(",")} (connect failed: ${what} not saved, rolled back)`);
  } catch (error) {
    settingsLog.warn(`[settings] could not roll back ${Object.keys(enabled.restore).join(",")} after a failed Connect: ${error?.message || error}`);
  }
}

// enableIntegrations for a JSON Connect route: a refusal answers here (the
// PATCH route's body shape) and returns null, with no credential stored.
function enableIntegrationsForConnect(res, ids, what) {
  try {
    return enableIntegrations(ids, "connect");
  } catch (error) {
    settingsLog.warn(`[settings] Connect could not turn ${what} on: ${error?.message || error}`);
    res.status(error?.status || 500).json({
      ok: false,
      error: error?.code ? error.message : `Could not turn ${what} on in Settings.`,
      code: error?.code || "settings-error",
      ...(error?.keys && { keys: error.keys }),
    });
    return null;
  }
}

// Turning an integration on or off at runtime (a PATCH of its key; Connect and
// Disconnect run their own steps). Slack's workers are real; Linear's, Gmail's
// and Calendar's connectors read through warm caches (their plugins' runtime),
// so a toggle drops those caches and re-runs the connector at once (off: it
// latches "not configured", which clears a degraded card; on: it reads again,
// with the backlog floor at now so what piled up while off does not alert, as
// after a Connect).
const INTEGRATION_RUNTIME = Object.freeze({
  // The slack plugin's (plugins/slack, 3.20a). Its manifest's liveSetting keeps
  // it registered whatever settings.json says, so this toggle is live as in
  // 2.9b; it is off only when an env line pins the key to 0, which no PATCH
  // or Connect can change (409 setting-overridden).
  slack: {
    start: () => pluginHost.service("slack.core")?.runtime.start(),
    stop: () => pluginHost.service("slack.core")?.runtime.stop(),
  },
  // The linear plugin's (plugins/linear, 3.11): its manifest's liveSetting
  // keeps it registered whatever settings.json says, as slack's.
  linear: {
    start: () => pluginHost.service("linear.core")?.runtime.start(),
    stop: () => pluginHost.service("linear.core")?.runtime.stop(),
  },
  // The google plugin's (plugins/google, 3.10): its manifest's liveSetting
  // keeps it registered, and Gmail and Calendar each toggle on their own row.
  gmail: {
    start: () => pluginHost.service("google.core")?.runtime.gmail.start(),
    stop: () => pluginHost.service("google.core")?.runtime.gmail.stop(),
  },
  gcal: {
    start: () => pluginHost.service("google.core")?.runtime.gcal.start(),
    stop: () => pluginHost.service("google.core")?.runtime.gcal.stop(),
  },
});

// After a settings change (PATCH /api/settings): each credential-backed
// integration whose key changed starts (on and configured) or stops (off).
function applyIntegrationToggles(changedKeys, why) {
  for (const key of changedKeys) {
    const id = credentialIntegrationOf(key);
    if (!id) continue;
    const on = integrationEnabled(id);
    try {
      if (!on) INTEGRATION_RUNTIME[id].stop();
      else if (integrationConfigured(id)) INTEGRATION_RUNTIME[id].start();
    } catch (error) {
      integrationsLog.warn(`[integrations] turning ${id} ${on ? "on" : "off"} failed: ${error?.message || error}`);
    }
    integrationsLog.info(`[integrations] ${id} ${on ? "on" : "off"} (${why})`);
  }
}

// Answers 409 and returns true when an env value overrides any of
// `entries` ([key, value]): every key of a two-key Connect is checked before
// either is written, and the 409 names each one that is.
function refuseOverriddenConnect(res, entries) {
  const hits = entries.map(([key, value]) => SECRETS.overriddenBy(key, value)).filter(Boolean);
  if (!hits.length) return false;
  res.status(409).json(credentialOverriddenBody(hits));
  return true;
}

// A secrets-store throw's envelope code: the store's own (secrets-locked,
// secrets-newer, ...), else "error", never a raw errno (EACCES) or ERR_*.
const storeErrorCode = (error) => (typeof error?.code === "string" && /^[a-z][a-z0-9_-]*$/.test(error.code) ? error.code : "error");

// One locked write of every entry ([key, value]), so a pair lands whole or not
// at all. A failure answers here and returns false with nothing applied: the
// store's status (400 a value, 409 an override or a newer secrets.json, 503 the
// lock held) or 500. Synchronous, so a route's capture-write-apply stays one
// turn of the event loop.
function storeConnectValues(res, entries, what) {
  try {
    SECRETS.setMany(entries.map(([key, value]) => ({ key, value })), { source: "connect" });
    return true;
  } catch (error) {
    secretsLog.warn(`[secrets] Connect could not save ${what}: ${error?.message || error}`);
    if (error?.code === "credential-overridden") res.status(409).json(credentialOverriddenBody([error]));
    // The envelope (4.5b), as Disconnect's store error: the store's code, else
    // "error", the sentence unchanged.
    else res.status(error?.status || 500).json({ ok: false, error: `Could not save ${what}: ${error?.code || "error"}`, code: storeErrorCode(error) });
    return false;
  }
}

// --- Gmail and Calendar --------------------------------------------------------
// The google plugin's since 3.10 (plugins/google/server/index.js): every
// /api/gmail and /api/gcal route, the shared OAuth client's Connect and consent.

// --- Disconnect (phase 2 increment 2.7) ----------------------------------------
// POST /api/integrations/:id/disconnect for slack, linear, google and anthropic
// (any other id answers 404); JSON only (415). In order:
//   1. unset the integration's store keys (disconnectPlan in config/secrets.js;
//      google's OAuth client only with {"forgetClient": true}). An env line
//      holding any of them (process or file layer) would keep the integration
//      connected: 409 credential-overridden first, nothing changed. A store
//      error answers its status, nothing purged;
//   2. scrub them from secrets.json's backups and corrupt copies
//      (SECRETS.scrubCopies); a copy that does not parse is listed in
//      `unscrubbed`, and a card names it;
//   3. stop the integration's workers: Slack's socket, relay inbox, recovery
//      loop and Wake manager (stopSlackWorkers). The pollers stop on their
//      own: their configured check fails from now on;
//   4. purge what this machine holds for it (purgeIntegration);
//   5. notificationStore.purgeSource for each of its sources: its cards go,
//      with no tombstone and one snapshot to every tab;
//   6. integrations.<id>.enabled = false (2.9b; google: gmail and gcal,
//      anthropic has no such setting), each key patched on its own. A key an
//      env line decides is left as that line says: the purge stands, the
//      answer's `settings.kept` names it and, when the line keeps it on,
//      `kept` (so the disconnect-kept card) does too, as does a key the store
//      refused (a newer settings.json);
// Upstream is never revoked (no upstream mutation on the way out; the
// never-retry stance): {ok, revokedUpstream: false, removed, scrubbed, purged,
// kept, unscrubbed}. `purged` lists only what left memory or disk; what stayed
// on disk is in `kept`, with why, and a card names it; `settings` is
// {disabled, kept} (step 6). Each source's backlog
// floor moves to now, and every Connect moves it again, so the first read
// after a reconnect alerts on nothing older.
const DISCONNECT_SOURCES = Object.freeze({ slack: ["slack"], linear: ["linear"], google: ["gmail", "gcal"], anthropic: [] });
// Step 6's integrations.<id>.enabled keys.
const DISCONNECT_SETTING_IDS = Object.freeze({ slack: ["slack"], linear: ["linear"], google: ["gmail", "gcal"], anthropic: [] });
const DISCONNECT_NAMES = Object.freeze({ slack: "Slack", linear: "Linear", google: "Google", anthropic: "Anthropic" });

// The 409 sentence: every env name that would keep the integration connected
// and where it is set, never a value.
function disconnectOverriddenSentence(name, hits) {
  const where = (hit) => (hit.source === "file"
    ? hit.file || "an env file"
    : "the server's launch environment (the launchd plist or the shell)");
  const lines = hits.map((hit) => `${hit.name} (set in ${where(hit)})`);
  const list = lines.length > 1 ? `${lines.slice(0, -1).join(", ")} and ${lines.at(-1)}` : lines[0];
  return `${list} ${hits.length > 1 ? "keep" : "keeps"} ${name} connected, so nothing was disconnected: ` +
    `remove ${hits.length > 1 ? "them" : "it"} and restart, then Disconnect again.`;
}

// Step 3 and 4 for `id`: synchronous but for the Wake registry, whose purge
// awaits an in-flight refresh (`pending`: the route lists it once it settles).
// `purged` names what went, state files by their path under STATE_DIR and
// memory by a short label; `kept` names a state file that still holds the
// integration's data, with why (a removal or write that failed, a newer
// version's file this one only reads), so the answer never claims a removal
// that did not happen.
function purgeIntegration(id) {
  const purged = [];
  const kept = [];
  let pending = null;
  const rel = (file) => path.relative(STATE_DIR, file);
  // One state file's removal or rewrite: `step` answers false (or throws)
  // when the file stays.
  const fileStep = (name, step, why = "could not be removed") => {
    try {
      if (step() !== false) {
        purged.push(name);
        return;
      }
    } catch (error) {
      why = `${why}: ${error?.code || "error"}`;
    }
    kept.push(`${name} (${why})`);
  };
  // A state file removed when present (a symlink itself, never its target).
  const removeFile = (file) => {
    if (fsSync.lstatSync(file, { throwIfNoEntry: false })) fileStep(rel(file), () => fsSync.rmSync(file, { force: true }));
  };
  if (id === "slack") {
    // The slack plugin's steps 3 and 4 (plugins/slack).
    const slack = pluginHost.service("slack.core");
    if (slack) pending = slack.purge({ fileStep, rel, purged });
    else {
      // Off (an env line pins integrations.slack.enabled to 0): nothing of
      // Slack's runs or sits in memory, so its purge is the files'. Learned
      // names and search history go; the notification state (levels, follows,
      // watermarks) goes too, and the next load starts from its defaults, as
      // purge()'s emptied rewrite would. The Wake registry and the media salt
      // stay, as they did for a Slack turned off before the move (the Wake
      // manager purges its registry only while it runs).
      for (const name of ["slack-user-names.json", "slack-search-history.json", "slack-notifications.json"]) {
        removeFile(path.join(STATE_DIR, name));
      }
      purged.push("slack caches");
    }
  } else if (id === "linear") {
    // The linear plugin's steps 3 and 4 (plugins/linear, 3.11).
    const linear = pluginHost.service("linear.core");
    if (linear) linear.purge({ fileStep, rel, purged });
    else {
      // Off (an env line pins integrations.linear.enabled to 0): nothing of
      // Linear's runs or sits in memory, so its purge is the dismiss ledger's file.
      removeFile(path.join(STATE_DIR, "linear-notifications.json"));
      purged.push("linear caches");
    }
  } else if (id === "google") {
    // The google plugin's steps 3 and 4 (plugins/google, 3.10).
    const google = pluginHost.service("google.core");
    if (google) google.purge({ fileStep, rel, removeFile });
    else {
      // Off (SCRIPTORIUM_PLUGIN_GOOGLE=0): nothing of Google's runs or sits in
      // memory, so its purge is the files': the dismiss ledger (removed, as
      // purge()'s reset() does) and the Calendar DND occurrence ledger.
      for (const name of ["gmail-notifications.json", "notifications-gcal-dnd-occurrences.json"]) {
        removeFile(path.join(STATE_DIR, name));
      }
    }
    // Core's either way: the pre-2.6b refresh token file (the import's rollback
    // copy) and any corrupt copy of it.
    removeFile(path.join(STATE_DIR, "gmail-oauth.json"));
    for (const name of fsSync.readdirSync(STATE_DIR).filter((entry) => entry.startsWith("gmail-oauth.json.corrupt-"))) {
      removeFile(path.join(STATE_DIR, name));
    }
    purged.push("gmail caches", "calendar caches");
  } else if (id === "anthropic") {
    // The usage plugin holds the cost line (3.9): it drops a read in flight,
    // the line and its cache. usage.json also holds the Claude, Codex and
    // Cursor numbers, so a newer version's copy is never removed whole: its
    // cost figure stays.
    const claudeCost = pluginHost.service("usage.claudeCost");
    if (claudeCost) {
      fileStep("usage.json claudeCost", () => claudeCost.forget(),
        claudeCost.readOnly() ? "usage.json is a newer version's, read-only" : "usage.json could not be written");
      purged.push("usage cache");
    } else {
      // Not serving, the plugin holds nothing in memory: its file's cost line
      // is dropped here (a missing, unreadable or cost-less file is left alone).
      const usagePath = path.join(STATE_DIR, "usage.json");
      let stored = null;
      try {
        stored = JSON.parse(fsSync.readFileSync(usagePath, "utf8"));
      } catch {
        /* missing or unreadable: left alone (above) */
      }
      if (isPlainObject(stored) && stored.claudeCost != null) {
        const newer = toFiniteNumber(stored.version) > stateFileRow("usage").version;
        fileStep("usage.json claudeCost", () => {
          if (newer) return false;
          writeAtomicJson(usagePath, { ...stored, claudeCost: null });
          return true;
        }, newer ? "usage.json is a newer version's, read-only" : "usage.json could not be written");
      }
    }
  }
  return { purged, kept, pending };
}

app.post("/api/integrations/:id/disconnect", jsonOnly({ message: "Send JSON (Content-Type: application/json)." }), async (req, res) => {
  const id = req.params.id;
  const plan = Object.hasOwn(DISCONNECT_SOURCES, id)
    ? disconnectPlan(SECRETS, id, { forgetClient: req.body?.forgetClient === true })
    : null;
  if (!plan) {
    res.status(404).json({
      ok: false, error: `No integration ${JSON.stringify(String(id).slice(0, 40))} to disconnect.`, code: "integration_not_found",
    });
    return;
  }
  const name = DISCONNECT_NAMES[id];
  if (plan.overridden.length) {
    res.status(409).json({
      ok: false,
      error: disconnectOverriddenSentence(name, plan.overridden),
      code: "credential-overridden",
      source: plan.overridden[0].source,
      name: plan.overridden[0].name,
      names: plan.overridden.map((hit) => hit.name),
    });
    return;
  }
  let removed;
  try {
    ({ removed } = SECRETS.unset(plan.keys));
  } catch (error) {
    secretsLog.warn(`[secrets] Disconnect ${id} could not remove its keys: ${error?.message || error}`);
    res.status(error?.status || 500).json({
      ok: false, error: `Could not disconnect ${name}: ${error?.code || "error"}`, code: storeErrorCode(error),
    });
    return;
  }
  let scrub;
  try {
    scrub = SECRETS.scrubCopies(plan.keys);
  } catch (error) {
    secretsLog.warn(`[secrets] Disconnect ${id} could not scrub secrets.json's copies: ${error?.message || error}`);
    scrub = { scrubbed: [], unscrubbed: [`secrets.json's backups and corrupt copies (${error?.code || "error"})`] };
  }
  if (scrub.unscrubbed.length) {
    notificationStore?.reportSystem({
      type: "secrets-unscrubbed",
      key: `secrets-unscrubbed:${id}`,
      title: `${name} credentials remain in ${scrub.unscrubbed.length} unreadable cop${scrub.unscrubbed.length === 1 ? "y" : "ies"} of secrets.json`,
      body: `Disconnect could not read these to remove ${plan.keys.join(", ")}: ${scrub.unscrubbed.join(", ")} ` +
        `(under ${STATE_DIR}). Delete them if you do not need them.`,
      priority: "action",
    });
  }
  const { purged, kept, pending } = purgeIntegration(id);
  const sources = DISCONNECT_SOURCES[id];
  const now = Date.now();
  for (const source of sources) notificationStore?.setBacklogFloor(source, now);
  if (sources.length && notificationStore) {
    // One snapshot for all of them. A newer version's notifications.json is
    // served read-only: the cards leave memory but stay on disk.
    const { persisted, readOnlyNewer } = notificationStore.purgeSource(sources);
    const why = readOnlyNewer ? "notifications.json is a newer version's, read-only" : "the write failed; it retries";
    for (const source of sources) {
      if (persisted) purged.push(`notifications:${source}`);
      else kept.push(`notifications:${source} (${why})`);
    }
  }
  // Step 6: integrations.<id>.enabled = false, one key at a time (a patch is
  // all or nothing). A key an env line decides stays as it says.
  const settingsDisabled = [];
  const settingsKept = [];
  for (const sid of DISCONNECT_SETTING_IDS[id]) {
    const key = `integrations.${sid}.enabled`;
    const hit = SETTINGS.overriddenBy(key);
    if (hit) {
      settingsKept.push({ key, name: hit.name, source: hit.source });
      if (integrationEnabled(sid)) {
        const where = hit.source === "file" ? hit.file || "an env file" : "the launch environment";
        kept.push(`setting ${key} (${hit.name} in ${where} keeps it on)`);
      }
      continue;
    }
    if (!integrationEnabled(sid)) continue;
    try {
      SETTINGS.patch({ [key]: false });
      settingsDisabled.push(key);
    } catch (error) {
      settingsKept.push({ key, code: error?.code || "error" });
      kept.push(`setting ${key} (could not be turned off: ${error?.code || "error"})`);
    }
  }
  if (settingsDisabled.length) settingsLog.info(`[settings] patched ${settingsDisabled.join(",")} (disconnect)`);
  if (pending) {
    try {
      await pending.promise;
      purged.push(pending.name);
    } catch (error) {
      integrationsLog.warn(`Disconnect ${id}: the Slack Wake registry could not be removed: ${error?.message || error}`);
      kept.push(`${pending.name} (could not be removed: ${error?.code || "error"})`);
    }
  }
  if (kept.length) {
    notificationStore?.reportSystem({
      type: "disconnect-kept",
      key: `disconnect-kept:${id}`,
      title: `${name} data remains in ${kept.length} place${kept.length === 1 ? "" : "s"} after Disconnect`,
      body: `Disconnect removed ${name}'s credentials but could not remove: ${kept.join("; ")} (under ${STATE_DIR}).`,
      priority: "action",
    });
  }
  integrationsLog.info(`[integrations] disconnected ${id}: removed ${removed.join(" ") || "nothing"}; scrubbed ${scrub.scrubbed.length} cop${
    scrub.scrubbed.length === 1 ? "y" : "ies"}; unscrubbed ${scrub.unscrubbed.length}; kept ${kept.length}`);
  res.json({
    ok: true, revokedUpstream: false, removed, scrubbed: scrub.scrubbed, purged, kept, unscrubbed: scrub.unscrubbed,
    settings: { disabled: settingsDisabled, kept: settingsKept },
  });
});

app.get("/api/terminals", (_req, res) => {
  const sessions = terminalSummaries();
  res.json({ terminals: sessions });
});

app.post("/api/terminals", async (req, res, next) => {
  // The hard cap (5.22; off at 0, everyone's default): nothing spawns past it.
  const capped = terminalCaps.refuseCreate();
  if (capped) {
    res.status(capped.status).json(capped.body);
    return;
  }
  if (terminalCaps.hardCap) terminalCreatesInFlight += 1;
  let created = false;
  try {
    // If the spawn names a workspace, the SERVER (not the FE) resolves the cwd,
    // so the FE can't dictate an arbitrary working directory. terminalTarget
    // picks WHICH dir: "base" -> the workspace's baseTerminalDir (default
    // DEFAULT_PROJECT_DIR); "home" -> the workspace's OWN dedicated folder
    // (<workspaces root>/<id>), unique per workspace and mkdir'd on demand; any
    // other type -> its registered resolver (plugin-core.js resolveTarget;
    // "ticket" is the ticket-worktrees plugin's, 3.12), the base dir when it answers
    // null or a dir outside the allowed roots (checked here, so a refusal
    // lands in the base dir, not $HOME). createTerminalSession checks the
    // dir against the roots again.
    const wsId = typeof req.body.workspaceId === "string" ? req.body.workspaceId : "";
    const ws = wsId ? workspaceStore?.get(wsId) : null;
    const target =
      req.body.terminalTarget && typeof req.body.terminalTarget === "object"
        ? req.body.terminalTarget
        : {};
    let workspaceDir = "";
    if (ws) {
      const baseDir = ws.baseTerminalDir || DEFAULT_PROJECT_DIR;
      if (target.type === "home") {
        workspaceDir = resolveWorkspaceHomeDir(ws, { create: true });
      } else if (target.type === "base") {
        workspaceDir = baseDir;
      } else {
        const resolved = pluginCore.resolveTarget(target.type, ws, target);
        let allowed = false;
        try {
          allowed = Boolean(resolved && assertPathAllowed(resolved));
        } catch {
          allowed = false;
        }
        workspaceDir = allowed ? resolved : baseDir;
      }
    }
    const session = await createTerminalSession({
      cwd: workspaceDir,
      cols: req.body.cols,
      rows: req.body.rows,
    });
    // Attach the workspace item HERE, before the 201 and with no event-loop turn
    // after the registration (createTerminalSession's last step), so a SIGTERM
    // cannot land between the two. The FE's own add-item after the 201 is then a
    // dedupe no-op; a restart in that gap closes the listener and destroys the
    // tab's kept-alive socket, so that add-item would never arrive and the
    // running terminal would be hidden after the restart. A workspace deleted
    // mid-spawn leaves the terminal unattached, as the FE's add-item would.
    // Best effort: a throw must not 500 a create whose shell is already running.
    if (ws) {
      try {
        workspaceStore.addItem(ws.id, { type: "terminal", ref: { terminalId: session.id } });
      } catch (error) {
        terminalsLog.warn(`terminal ${session.id}: workspace item not attached:`, error?.message || error);
      }
    }

    created = true;
    res.status(201).json({ terminal: terminalSummary(session) });
  } catch (error) {
    // The one create failure the user fixes themselves: a ptyhost socket path
    // past sun_path (ptyhost-client.js maps the connect EINVAL/ENAMETOOLONG).
    // Answer its remedy, not the shared handler's generic 500 text.
    if (error?.code === "PTYHOST_SOCKET_PATH_TOO_LONG") {
      terminalsLog.error(`[terminals] create failed: ${error.message}`);
      res.status(500).json({ ok: false, code: "ptyhost_socket_path_too_long", error: error.message });
      return;
    }
    next(error);
  } finally {
    if (terminalCaps.hardCap) terminalCreatesInFlight -= 1;
    // The soft cap's card, once per crossing (a no-op at cap 0).
    if (created) terminalCaps.recount();
  }
});

app.delete("/api/terminals/:id", async (req, res, next) => {
  try {
    if (!(await closeTerminalSession(req.params.id))) {
      res.status(404).json({ ok: false, code: "terminal_not_found", error: "Terminal not found." });
      return;
    }

    res.status(204).end();
  } catch (error) {
    // A read-only terminal (a newer version's host, 4.13; a legacy dtach
    // entry, 4.14) is never closed here.
    if (error?.code === "read-only") {
      res.status(409).json({ ok: false, code: "read-only", error: error.message });
      return;
    }
    next(error);
  }
});

// The claude shim's session runner's account broker (claude-session-runner.js).
// Its URL is baked into live shells (REPORT_VIEWER_CLAUDE_ACCOUNTS_URL), and a
// plugin's routes are literal paths, so this /:id/ URL stays core's (as
// /describe, 3.14) and asks the cswap-accounts plugin's request service (3.18).
// Not serving, it answers the host stub's 503 {ok:false, error:{code, plugin,
// reason}}: the runner runs plain claude only on plugin_disabled or
// plugin_unavailable; plugin_failed, the restart fence's 503 and no answer stay
// transient.
app.post("/api/terminals/:id/claude-accounts", async (req, res) => {
  // Gateway token leases are private, ephemeral responses to the authenticated
  // supervisor. Never permit browser origins or intermediary caching.
  res.set("Cache-Control", "no-store");
  if (req.headers.origin) {
    res.status(403).json({ ok: false, code: "local_process_only", error: "Claude account routing is local-process only." });
    return;
  }
  const request = pluginHost.service("cswap-accounts.request");
  if (typeof request !== "function") {
    const plugin = pluginHost.status().find((row) => row.id === "cswap-accounts");
    // As plugin-host.js stub(): off, unavailable or failed by its state. On but
    // not serving reads failed (transient: never a fallback mid-boot), and no
    // plugin at all (a tree without it) unavailable.
    const code = !plugin ? PLUGIN_ERROR_CODES.unavailable : PLUGIN_ERROR_CODES[plugin.state] ?? PLUGIN_ERROR_CODES.failed;
    // The object error stays for the runners in live shells (they read
    // error.code); the top-level code and message are additive (4.5b), worded
    // as the runner words them: off when it runs plain claude, else unavailable.
    const off = code !== PLUGIN_ERROR_CODES.failed;
    res.status(503).json({
      ok: false, error: { code, plugin: "cswap-accounts", reason: plugin?.reason || "not installed" },
      code, message: `Claude account routing is ${off ? "off" : "unavailable"} on this server (${code}).`,
    });
    return;
  }
  try {
    const result = await request(req.params.id, req.body);
    // A soft 200 refusal {ok: false, reason} gains its code, the reason in
    // snake_case (4.5b), and no `error`: a runner shows a claim's `error` in
    // place of its own "Unable to assign a Claude account.".
    res.json(result?.ok === false && typeof result.reason === "string" && result.code === undefined
      ? { ...result, code: result.reason.replace(/-/g, "_") }
      : result);
  } catch (error) {
    const transient = error.transient === true;
    res.status(transient ? 503 : 409).json({
      ok: false, code: transient ? "account_routing_unavailable" : "account_routing_refused",
      error: error.message || "Claude account routing failed.",
    });
  }
});

// The hover card asks for a description of an idle agent window that has
// none yet. JSON only: it spends model quota (a JSON POST always preflights).
// The window-descriptions plugin's request service answers it (3.14): a
// plugin's routes are literal paths, so this /:id/ URL stays core's, and it
// answers "disabled" while the plugin is off, as it always did.
app.post("/api/terminals/:id/describe", jsonOnly(), (req, res) => {
  const request = pluginHost.service("window-descriptions.request");
  const result = (typeof request === "function" ? request(req.params.id) : null) || "disabled";
  const ok = result === "queued" || result === "pending";
  // A soft 200: not asked now (disabled, missing, not-agent, running,
  // described) carries the result as a snake_case code too (4.5b).
  res.json(ok ? { ok, result } : { ok, code: String(result).replace(/-/g, "_"), result });
});

// Fork a window's agent conversation into a new window (agent-fork.js). It
// launches an agent, so JSON only (a JSON POST always preflights). 201 with
// the new terminal, its workspace item already attached; 409 names why not.
app.post("/api/terminals/:id/fork", jsonOnly(), async (req, res) => {
  const parsed = parseForkRequest(req.body);
  if (!parsed.ok) {
    res.status(400).json({ ok: false, code: "invalid_request", error: parsed.error });
    return;
  }
  if (!terminals.has(req.params.id)) {
    res.status(404).json({ ok: false, code: "terminal_not_found", result: "not-found", error: "Terminal not found." });
    return;
  }
  const { status, body } = await agentFork.forkTerminal(req.params.id, parsed);
  res.status(status).json(body);
  // A fork is counted, never capped (5.22; a no-op at soft cap 0).
  if (status === 201) terminalCaps.recount();
});

// Hibernate a terminal now (Settings › Resources, phase 5 increment 5.22): its
// daemon, shell and agent end; the entry and history stay until a wake. The
// state rule and one fresh ps (a job, a busy or unresumable agent, a review
// terminal: 409 with a code), no idle rule; works with idle hibernation off.
// It ends processes, so JSON only (the kit's gate: 415 json-required; a JSON
// POST always preflights). The codes: http-envelope-contract.mjs.
app.post("/api/terminals/:id/hibernate", jsonOnly(), async (req, res) => {
  const result = await idleHibernation.hibernateByUser(req.params.id);
  if (result.status !== 200) {
    res.status(result.status).json({ ok: false, code: result.code, error: result.error });
    return;
  }
  res.json({ ok: true, terminal: terminalSummary(result.session) });
});

// Wake a hibernated workspace terminal (5.22): a fresh shell over the kept
// history, the recorded agent's resume armed (the shell's rc runs it; nothing
// is typed). Only this route wakes one: the FE's Restore, or the Enter it
// consumes (never a connect or a workspace switch). A review terminal is 409
// (Restore it from Reviews). One that is still ending its old daemon is woken
// once that ends (a few seconds at most). It launches an agent, so JSON only.
app.post("/api/terminals/:id/wake", jsonOnly(), async (req, res) => {
  const result = await idleHibernation.wake(req.params.id);
  if (result.status !== 200) {
    res.status(result.status).json({ ok: false, code: result.code, error: result.error });
    return;
  }
  res.json({ ok: true, terminal: terminalSummary(result.session) });
});

// Continue the Claude sessions an API error stopped, exactly the ones the stops
// chip showed ({ items: [{ terminalId, stopAt }] }); each answers its own
// result (continued, or why not). It types into sessions, so JSON only.
app.post("/api/agents/continue-stopped", jsonOnly({ message: "Send the request as JSON." }), async (req, res) => {
  const parsed = parseContinueStoppedItems(req.body);
  if (!parsed.ok) {
    res.status(400).json({ ok: false, error: parsed.error, code: "invalid_request" });
    return;
  }
  res.json({ ok: true, results: await agentContinue.continueStopped(parsed.items) });
});

// Agent CLI support (agent-adapters.js): per kind {version, level, reason,
// diagnostics} from the last reads (agentSupportReport). Read-only and never
// spawns: the reads run after listen and when a kind first appears.
app.get("/api/agents/support", (_req, res) => {
  res.json(agentSupportReport());
});

app.post("/api/terminals/:id/signal", (req, res) => {
  const session = terminals.get(req.params.id);
  if (!session) {
    res.status(404).json({ ok: false, code: "terminal_not_found", error: "Terminal not found." });
    return;
  }
  // A read-only terminal's shell (a newer version's host, or a live legacy dtach
  // master) reports to no host of this version's: refused at once, so its shim
  // keeps the write-ahead record (4.13; the spool replay skips it too).
  if (session.readOnly) {
    res.status(409).json({ ok: false, code: "read-only", error: readOnlyNotice(session) });
    return;
  }
  if (
    TASKS_TEST &&
    TEST_CRASH_SIGNAL_BEFORE_COMMIT &&
    req.body?._report_viewer_test_crash_before_commit === true
  ) {
    // Crash seam for the hook write-ahead protocol: the body parser and route
    // accepted the request, but no pending/activity/task/registry mutation won.
    process.kill(process.pid, "SIGKILL");
    return;
  }
  let type = String(req.query.type || "done");
  // Which kind of "waiting" this is, for the activity machine's prompt-dismissed
  // exit: only a Notification(permission_prompt) is a DIALOG whose on-screen
  // disappearance can end the wait. Every other waiting (a Stop/notify whose
  // final message asks a question, an explicit legacy "waiting") is a turn that
  // ended on a question — its input box is the answer field, never a dismissal.
  let waitOrigin = "message";
  let confirmDoneAgainstScreen = false;
  let doneConfirmationMode = "default";
  const invocationParamPresent = req.query.invocation != null;
  const invocationToken = cleanAgentInvocationToken(req.query.invocation);
  const replaySpoolHeaderPresent =
    req.get("x-report-viewer-signal-spool") != null;
  const replaySpoolKey = cleanAgentSignalSpoolKey(
    req.get("x-report-viewer-signal-spool"),
  );
  let signalSpoolMtimeMs = null;
  let signalEpisodeTs = null;
  // The hooks-first structured verdict (agent-activity.js noteAgentHook,
  // 4.26): the outcome this hook decided (agentHookRecord), stamped with the
  // hook's own time. Memory only: it changes no response and no dispatch.
  const noteHook = (record) => activity.noteAgentHook(session, record, signalSpoolMtimeMs);
  if (
    type === "codex-session-start" ||
    type === "claude-session-start" ||
    type === "cursor-session-start"
  ) {
    const provider = type.startsWith("codex")
      ? "codex"
      : type.startsWith("claude")
        ? "claude"
        : "cursor";
    const hookEventName = req.body?.hook_event_name;
    const payload = {
      ...(req.body && typeof req.body === "object" ? req.body : {}),
      hook_event_name: "SessionStart",
      session_id: req.body?.session_id || req.body?.conversation_id,
    };
    if (
      (hookEventName !== "SessionStart" && hookEventName !== "sessionStart") ||
      req.body?.agent_id != null ||
      req.body?.is_background_agent === true ||
      !recordAgentResumeHook(session, provider, payload, {
        invocationToken,
      })
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    res.json({ ok: true });
    return;
  }
  if (type === "resume-exited") {
    if (
      !invocationToken ||
      invocationToken !== session.agentRecoveryToken ||
      session.agentRecoveryTokenGeneration !==
        session.agentLifecycleGeneration
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const failedBeforeStart =
      session.agentRecoveryState === "launching" &&
      !session.agentRecoveryConfirmed;
    markAgentForegroundExited(session);
    releaseAgentResumeClaim(session);
    session.aiSession = null;
    dropAgentStopOnExit(session);
    session.agentRecoveryEnv = null;
    session.agentRecoveryState = failedBeforeStart ? "failed" : "none";
    session.agentRecoveryError = failedBeforeStart ? "launch-exited" : null;
    saveTerminalRegistry();
    broadcastTerminalMessage(session, {
      type: "terminal",
      terminal: terminalSummary(session),
    });
    updateSleepInhibitor();
    res.json({ ok: true });
    return;
  }
  const invalidScopedInvocation =
    invocationParamPresent &&
    (!invocationToken ||
      (invocationToken !== session.agentInvocationToken &&
        !isJustExitedAgentInvocation(session, invocationToken)));
  if (invalidScopedInvocation) {
    res.status(202).json({ ok: true, ignored: true });
    return;
  }
  if (replaySpoolHeaderPresent && !replaySpoolKey) {
    res.status(400).json({ ok: false, code: "invalid_signal_journal_key", error: "Invalid signal journal key." });
    return;
  }
  if (replaySpoolKey) {
    // The generated helper writes the canonical journal before its first POST.
    // Stat and order that same file for first delivery, retries, boot, and live
    // pumping; a caller-supplied episode header is never an ordering authority.
    const entries = currentSignalSpoolEntries();
    const ownEntry = entries
      .map(signalSpoolEntryIdentity)
      .find(
        (entry) =>
          entry.spoolKey === replaySpoolKey &&
          entry.terminalId === session.id,
      );
    if (!ownEntry) {
      res.status(503).json({ ok: false, code: "signal_journal_unavailable", error: "Signal journal is unavailable." });
      return;
    }
    signalSpoolMtimeMs = ownEntry.spoolMtimeMs;
    const episodeTokens = allocateSignalSpoolEpisodeTokens(entries);
    if (!episodeTokens.ok) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    const acceptedIdentity = acceptedSignalIdentityForSession(
      session,
      replaySpoolKey,
    );
    if (acceptedIdentity) {
      if (
        !commitAgentSignalEpisode(session, {
          ...acceptedIdentity,
          spoolMtimeMs:
            acceptedIdentity.spoolMtimeMs ?? signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.status(202).json({ ok: true, ignored: true, alreadyAccepted: true });
      return;
    }
    signalEpisodeTs = episodeTokens.get(replaySpoolKey);
    const durableFloor =
      durableSignalEpisodeState().get(session.id)?.floor || 0;
    if (!Number.isFinite(signalEpisodeTs)) {
      res.status(503).json({ ok: false, code: "signal_ordering_failed", error: "Signal ordering failed." });
      return;
    }
    if (signalEpisodeTs <= durableFloor) {
      res.status(202).json({ ok: true, ignored: true, alreadyAccepted: true });
      return;
    }
  } else {
    // Legacy unjournaled hooks have no stable raw identity. They still allocate
    // above every durable task/pending/watermark/cursor token so a same-ms
    // heuristic event cannot suppress the exact outcome.
    const durableFloor =
      durableSignalEpisodeState().get(session.id)?.floor || 0;
    signalSpoolMtimeMs = Date.now();
    signalEpisodeTs = Math.max(signalSpoolMtimeMs, durableFloor + 1);
  }
  if (
    Number.isFinite(session.agentLastSignalEpisodeTs) &&
    signalEpisodeTs <= session.agentLastSignalEpisodeTs
  ) {
    if (
      !commitAgentSignalEpisode(session, {
        episodeTs: signalEpisodeTs,
        spoolKey: replaySpoolKey,
        spoolMtimeMs: signalSpoolMtimeMs,
      })
    ) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    res.status(202).json({ ok: true, ignored: true, alreadyAccepted: true });
    return;
  }
  if (session.agentBootReconcilePromise) {
    // Restored sessions begin with aiSession=null until the process-table proof
    // identifies the surviving provider (or proves it exited). A Stop accepted
    // in that window would otherwise no-op and return 2xx, causing the hook's
    // write-ahead record to be deleted. 503 is deliberately retryable: the
    // generated helper retains its WAL and the live spool pump re-delivers it
    // through this same endpoint once reconciliation has settled.
    res.status(503).json({ ok: false, code: "terminal_restoring", error: "Terminal is still restoring." });
    return;
  }
  if (type === "cursor-submit") {
    if (!isCursorActivity(session) || !isCursorSubmitHookEvent(req.body)) {
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const result = clearHotAttentionForUserSubmit(session, {
      submittedAtMs: signalSpoolMtimeMs,
    });
    if (result?.ok === false) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    if (session.aiSession) {
      noteHook(agentHookRecord("cursor-submit", { accepted: true }));
      markAiWorkStarted(session, { source: "input" });
      scheduleAiWorkFinished(session);
    }
    if (
      !commitAgentSignalEpisode(session, {
        episodeTs: signalEpisodeTs,
        spoolKey: replaySpoolKey,
        spoolMtimeMs: signalSpoolMtimeMs,
      })
    ) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    res.json({ ok: true });
    return;
  }
  if (type === "claude-submit") {
    // Claude's root UserPromptSubmit (claude-session-event): the exact submit
    // that observeAiInput cannot see once a restart wiped its draft buffer (the
    // 2026-10-06 incident: a pre-restart draft submitted with a "blank" Enter).
    // claudeSubmitVerdict refuses automatic turns, nested `claude` runs and
    // foreign invocations; aiSession null after reconcile is a permanent ignore
    // (never "Agent state is unavailable": a submit is not an outcome the
    // activity machine must consume, so its WAL must not be retried).
    const verdict = claudeSubmitVerdict(session, req.body, {
      invocationToken,
      hookAtMs: signalSpoolMtimeMs,
    });
    if (!verdict.ok) {
      // No commitAgentSignalEpisode: a foreign or automatic submit must never
      // advance the root's signal frontier past an older pending root Stop WAL
      // (which would then be discarded as stale). An automatic one is still
      // the root's own turn starting (its hooks-first record only).
      noteHook(agentHookRecord("claude-submit", {
        automatic: activity.isClaudeAutomaticSubmit(session, req.body, { invocationToken }),
      }));
      res.status(202).json({ ok: true, ignored: true, reason: verdict.reason });
      return;
    }
    // Fenced at the vouching Enter rather than the hook's own time: a loop
    // born after that keystroke survives (claudeSubmitVerdict.submittedAtMs).
    const result = clearHotAttentionForUserSubmit(session, {
      submittedAtMs: verdict.submittedAtMs,
    });
    if (result?.ok === false) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    noteHook(agentHookRecord("claude-submit", { accepted: true }));
    // Parity with observeAiInput's submit and cursor-submit: a submit is a
    // guess that a turn started, so the dead-man settle is armed with it.
    markAiWorkStarted(session, { source: "input" });
    scheduleAiWorkFinished(session);
    if (
      !commitAgentSignalEpisode(session, {
        episodeTs: signalEpisodeTs,
        spoolKey: replaySpoolKey,
        spoolMtimeMs: signalSpoolMtimeMs,
      })
    ) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
    // Consumed only once accepted durably: a 503 retry of this same record
    // (judged by its unchanged mtime) still finds its Enter.
    consumeClaudeSubmitEnter(verdict.enter);
    res.json({ ok: true, cleared: Boolean(result?.cleared) });
    return;
  }
  if (!session.aiSession) {
    const resume = normalizeAgentResume(session.agentResume);
    if (resume?.foregroundActive !== false) {
      // No process-table exit proof yet. Never acknowledge an outcome that the
      // activity machine cannot consume; keeping 5xx retains rv-signal-post's
      // WAL for a later live retry or restart recovery.
      res.status(503).json({ ok: false, code: "agent_state_unavailable", error: "Agent state is unavailable." });
      return;
    }
    // A one-shot `claude -p` exits with the turn an API error ended: nothing
    // completed, and its exit's precmd already settled it, so a StopFailure
    // landing after the exit settles nothing (see "claude-stop-failure").
    if (
      type === "claude-stop-failure" &&
      isOneShotAgentCommand(session.activity?.command, session.activity?.kind)
    ) {
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const outcome = resolveSpooledHotOutcome(type, req.body, session);
    if (outcome === "completion") {
      const alreadyAccounted =
        !Number.isFinite(session.agentLastSignalEpisodeTs) &&
        Number.isFinite(session.hotLastFinishTs) &&
        session.hotLastFinishTs >= signalEpisodeTs;
      if (!alreadyAccounted) {
        const provider = resume.provider;
        if (session.activity?.state !== "finished") {
          // Boot proved the provider exited after this hook was journaled. That
          // proof outranks a stale restored footer, so publish the normal live
          // activity/notification/hot transition without fabricating aiSession.
          const hotResult = setTerminalActivity(
            session,
            "finished",
            {
              command: session.activity?.command || provider,
              kind: session.activity?.kind || provider,
              source: "signal",
            },
            {
              hotEpisodeTs: signalEpisodeTs,
              hotSignalKey: replaySpoolKey,
              hotSignalMtimeMs: signalSpoolMtimeMs,
            },
          );
          if (hotResult?.durable === false) {
            res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
            return;
          }
        } else {
          // The prior visible state can already be `finished` (for example an
          // entire newer one-shot ran while the server was down). Same-state
          // setTerminalActivity deliberately emits no hot event, so commit this
          // strictly-newer journal episode directly and advance its watermark.
          const { durable } = durableHotSignal({
            terminalId: session.id,
            type: "completion",
            title: agentLabel(session),
            episodeTs: signalEpisodeTs,
            signalKey: replaySpoolKey,
            signalMtimeMs: signalSpoolMtimeMs,
            quiet: cursorConversationAlreadySurfaced(session),
          });
          if (!durable) {
            res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
            return;
          }
          session.hotLastFinishTs =
            Date.parse(session.activity?.updatedAt) || Date.now();
          saveTerminalRegistry();
        }
      }
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.json({ ok: true, recoveredAfterExit: true });
      return;
    }
    if (outcome === "running") {
      const result = durableHotResume(
        session.id,
        signalEpisodeTs,
        replaySpoolKey,
        signalSpoolMtimeMs,
      );
      if (result?.ok === false) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
    } else if (outcome === "input") {
      const result = clearHotAttentionForUserSubmit(session);
      if (result?.ok === false) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.json({ ok: true, recoveredAfterExit: true });
      return;
    } else if (outcome === "waiting") {
      // The provider exit proof makes the old prompt non-actionable, but it is
      // still a valid later outcome boundary for ordering older WAL retries.
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
    }
    // A prompt cannot remain actionable after its owning provider exited;
    // malformed/child/unknown outcomes are permanent ignores as on boot replay.
    res.status(202).json({ ok: true, ignored: true });
    return;
  }
  if (type === "legacy-done") {
    // Existing ptyhost sessions keep the hook command they launched with, but
    // invoke today's regenerated helper. Upgrade both old shapes into the same
    // provenance-aware paths as new sessions instead of trusting a bare done.
    if (req.body?.hook_event_name != null) {
      type = "stop"; // old Claude Stop: full hook JSON arrived on stdin
    } else if (req.body?.type === "agent-turn-complete") {
      type = "codex-legacy-notify"; // old Codex notify: JSON arrived as argv[2]
    } else {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
  }
  if (type === "claude-notification") {
    // Claude Code (verified on 2.1.288) builds every Notification payload from
    // the ROOT session context — it never carries agent_id — so a permission
    // dialog raised by a subagent or a dynamic-workflow agent (and drawn in the
    // root TUI) arrives here as an ordinary root permission_prompt, and its
    // lifetime is independent of the root turn: the root can sit idle (held
    // "running" on its background work) before and after it. The agent_id
    // guard stays as fail-closed forward compatibility should a future build
    // start tagging child notifications; nothing relies on it today. No hook
    // fires when the dialog is answered, so the screen's prompt-dismissed exit
    // in agent-activity.js is what ends such a wait (the 2026-10-05 stuck
    // waiting-for-input incident). The distinct JSON-forwarding helper keeps
    // the raw payload so this check can fail closed.
    if (req.body?.hook_event_name !== "Notification" || req.body?.agent_id != null) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    type = "waiting";
    waitOrigin = "prompt";
  }
  // A Reviews session's agent turn ends READY even when its final text merely
  // asks a question (it stays visible in the session); only a real prompt — a
  // Notification hook or a screen-confirmed wait — is ASKING. Spool replay
  // matches this through classifyAgentSignal's review flag. Both read the final
  // text only with the English classifier on (AGENT_STOP_CLASSIFIER, as the
  // replay does): off, a Stop's text never makes it waiting or running.
  const textRequestsInput = (message) =>
    !isReviewTerminal(session) && stopTextRequestsInput(message, AGENT_STOP_CLASSIFIER);
  const textIndicatesWork = (message) =>
    stopTextIndicatesBackgroundWork(message, AGENT_STOP_CLASSIFIER);
  // "stop" carries the Claude Stop-hook JSON payload as the body. The Stop hook
  // fires once per turn even when the turn merely pauses to wait for a still-
  // running background task / Workflow / cron, so a bare "done" there is
  // premature (false "Work completed"). Resolve it here: ongoing background work
  // => "running" (tab stays working); an explicit request in the final assistant
  // message => "waiting"; otherwise the turn is genuinely "done".
  if (type === "stop") {
    // Claude converts inherited child Stop hooks to SubagentStop and includes
    // `agent_id`. Those are child lifecycle events, never terminal-wide state.
    if (req.body?.hook_event_name !== "Stop" || req.body?.agent_id != null) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const resumeHookRecorded = recordAgentResumeHook(session, "claude", req.body, {
      requireForeground: true,
      invocationToken,
    });
    if (
      !resumeHookRecorded &&
      session.agentBoundGeneration === session.agentLifecycleGeneration &&
      session.agentBoundSessionId
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    // A root turn that ended normally is no API-error stop, whatever the
    // screen showed before it.
    session.aiPendingStop = null;
    const payloadWork = classifyStopPayloadWork(req.body, session);
    const messageIndicatesWork = textIndicatesWork(
      req.body?.last_assistant_message,
    );
    const requestsInput = textRequestsInput(req.body?.last_assistant_message);
    type = requestsInput
      ? "waiting"
      : payloadWork.indicatesWork || messageIndicatesWork
        ? "running"
        : "done";
    if (payloadWork.runningTaskCount > 0 || payloadWork.scheduledCronCount > 0) {
      agentsLog.info(
        `Terminal ${session.id}: classified Claude Stop work metadata ` +
          JSON.stringify({
            taskCount: payloadWork.runningTaskCount,
            disprovedTaskIds: payloadWork.disprovedTaskIds,
            launchProvenTaskIds: payloadWork.launchProvenTaskIds,
            orphanTaskIds: payloadWork.orphanTaskIds,
            unresolvedTaskIds: payloadWork.unresolvedTaskIds,
            malformedTaskCount: payloadWork.malformedTaskCount,
            launchEvidenceComplete: payloadWork.launchEvidenceComplete,
            cronCount: payloadWork.scheduledCronCount,
            messageIndicatesWork,
            requestsInput,
            decision: type,
          }),
      );
    }
    if (payloadWork.staleTaskMetadata) {
      if (type === "done") doneConfirmationMode = "stale-background";
    }
    confirmDoneAgainstScreen =
      type === "done" &&
      !isOneShotAgentCommand(
        session.aiSession?.command || session.activity?.command,
        session.aiSession?.kind || session.activity?.kind,
      );
  }
  // "claude-stop-failure" carries Claude's root StopFailure hook JSON
  // (claude-session-event): Claude fires it INSTEAD of Stop when an API error
  // ends the turn (a sleep cut-off, the gateway's 503/502, a lost connection, a
  // usage limit), never for a subagent. The turn is over all the same, so it
  // ends like a Stop's "done", confirmed against the screen; the error rides
  // along as the stop marker the agent card and the stops chip show
  // (noteAgentStopFailure). A Reviews session's turn just ends. The child
  // guards fail closed like Stop's; an ignore never commits the episode.
  if (type === "claude-stop-failure") {
    if (!isClaudeStopFailureHookEvent(req.body)) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    // Bound like a Stop: the root's own end of turn refreshes its identity.
    const resumeHookRecorded = recordAgentResumeHook(
      session,
      "claude",
      { ...req.body, hook_event_name: "Stop" },
      {
        requireForeground: true,
        invocationToken,
      },
    );
    if (
      !resumeHookRecorded &&
      session.agentBoundGeneration === session.agentLifecycleGeneration &&
      session.agentBoundSessionId
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const oneShot = isOneShotAgentCommand(
      session.aiSession?.command || session.activity?.command,
      session.aiSession?.kind || session.activity?.kind,
    );
    // A one-shot run exits with the turn the error ended: nothing completed
    // and nothing is left to continue, so its exit's precmd settles it idle,
    // as it did before StopFailure reached the server. The episode is spent.
    if (oneShot) {
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs: signalEpisodeTs,
          spoolKey: replaySpoolKey,
          spoolMtimeMs: signalSpoolMtimeMs,
        })
      ) {
        res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
        return;
      }
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    noteAgentStopFailure(session, {
      error: req.body?.error,
      message: req.body?.last_assistant_message,
      atMs: signalSpoolMtimeMs,
    });
    type = "done";
    confirmDoneAgainstScreen = true;
  }
  if (type === "codex-legacy-notify") {
    const codexForeground =
      session.aiSession?.kind === "codex" ||
      session.activity?.kind === "codex" ||
      session.agentResume?.provider === "codex";
    const payloadThreadId = String(
      req.body?.["thread-id"] || req.body?.thread_id || req.body?.threadId || "",
    ).toLowerCase();
    const rootThreadId = String(
      session.agentBoundSessionId || session.agentResume?.sessionId || "",
    ).toLowerCase();
    // Codex's old notify callback also ran for child threads. A payload without
    // a provable match to this terminal's bound root is unsafe and ignored.
    if (!codexForeground || !payloadThreadId || payloadThreadId !== rootThreadId) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const lastMessage =
      req.body?.["last-assistant-message"] ||
      req.body?.last_assistant_message ||
      req.body?.lastAssistantMessage;
    type = textRequestsInput(lastMessage)
      ? "waiting"
      : textIndicatesWork(lastMessage)
        ? "running"
        : "done";
    confirmDoneAgainstScreen =
      type === "done" &&
      !isOneShotAgentCommand(
        session.aiSession?.command || session.activity?.command,
        session.aiSession?.kind || session.activity?.kind,
      );
  }
  // Codex's legacy notify callback is an AfterAgent event, so it fires when a
  // child agent completes too. Its lifecycle API deliberately splits those
  // cases: the root runs Stop and a spawned child runs SubagentStop. Be strict
  // here as a second line of defence: an accidental/malformed child payload
  // must never turn a terminal-wide state into "finished".
  if (type === "codex-stop") {
    const codexForeground =
      session.aiSession?.kind === "codex" ||
      session.activity?.kind === "codex" ||
      session.agentResume?.provider === "codex";
    if (
      !codexForeground ||
      req.body?.hook_event_name !== "Stop" ||
      req.body?.agent_id != null
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const resumeHookRecorded = recordAgentResumeHook(
      session,
      "codex",
      req.body,
      {
        requireForeground: true,
        invocationToken,
      },
    );
    if (
      !resumeHookRecorded &&
      session.agentBoundGeneration === session.agentLifecycleGeneration &&
      session.agentBoundSessionId
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    session.aiPendingStop = null; // a normal end of turn (see "stop")
    type = textRequestsInput(req.body?.last_assistant_message)
      ? "waiting"
      : textIndicatesWork(req.body?.last_assistant_message)
        ? "running"
        : "done";
    confirmDoneAgainstScreen =
      type === "done" &&
      !isOneShotAgentCommand(
        session.aiSession?.command || session.activity?.command,
        session.aiSession?.kind || session.activity?.kind,
      );
  }
  if (type === "cursor-stop") {
    const cursorForeground =
      session.aiSession?.kind === "cursor" ||
      session.activity?.kind === "cursor" ||
      session.agentResume?.provider === "cursor";
    if (!cursorForeground || !isCursorStopHookEvent(req.body)) {
      // A root stop the user aborted (opt-in hooks) stays ignored, but it is
      // the turn's structured end (its hooks-first record only), once it
      // passes the provenance the completed path below demands: the current
      // invocation and the conversation bound in this lifecycle
      // (isCursorAbortedRootStop never throws). A nested run's abort leaves
      // no record.
      if (cursorForeground && activity.isCursorAbortedRootStop(session, req.body, { invocationToken })) {
        noteHook(agentHookRecord("cursor-stop", { aborted: true }));
      }
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    const cursorPayload = {
      ...(req.body && typeof req.body === "object" ? req.body : {}),
      hook_event_name: "Stop",
      session_id: req.body?.session_id || req.body?.conversation_id,
    };
    const resumeHookRecorded = recordAgentResumeHook(
      session,
      "cursor",
      cursorPayload,
      {
        requireForeground: true,
        invocationToken,
      },
    );
    if (
      !resumeHookRecorded &&
      session.agentBoundGeneration === session.agentLifecycleGeneration &&
      session.agentBoundSessionId
    ) {
      res.status(202).json({ ok: true, ignored: true });
      return;
    }
    type = textRequestsInput(req.body?.last_assistant_message)
      ? "waiting"
      : textIndicatesWork(req.body?.last_assistant_message)
        ? "running"
        : "done";
    confirmDoneAgainstScreen =
      type === "done" &&
      !isOneShotAgentCommand(
        session.aiSession?.command || session.activity?.command,
        session.aiSession?.kind || session.activity?.kind,
      );
    // Stay on the short TUI fence. A still-busy confirmation upgrades into
    // cursor-turn-settle so only an already-started auto-turn waits out the
    // long window — a fast idle finish must not.
  }
  if (!["done", "waiting", "running"].includes(type)) {
    res.status(400).json({ ok: false, code: "unknown_signal_type", error: "Unknown signal type." });
    return;
  }
  noteHook(agentHookRecord(type, {
    waitOrigin,
    stopFailure: String(req.query.type || "") === "claude-stop-failure",
  }));
  if (confirmDoneAgainstScreen) {
    // The hook itself is non-input proof of a turn (applyAgentSignal stamps it
    // on the other branch); the Reviews projection confirms a send with it.
    activity.noteBusyEvidence(session);
    scheduleAgentDoneConfirmation(session, {
      confirmationMode: doneConfirmationMode,
      delayMs:
        doneConfirmationMode === "cursor-turn-settle"
          ? Math.max(AI_SIGNAL_FENCE_MS, CURSOR_TURN_SETTLE_MS)
          : undefined,
      hotEpisodeTs: signalEpisodeTs,
      hotSignalKey: replaySpoolKey,
      hotSignalMtimeMs: signalSpoolMtimeMs,
    });
  } else {
    const durable = applyAgentSignal(session, type, {
      hotEpisodeTs: signalEpisodeTs,
      hotSignalKey: replaySpoolKey,
      hotSignalMtimeMs: signalSpoolMtimeMs,
      waitOrigin,
    });
    if (durable === false) {
      res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
      return;
    }
  }
  if (
    TASKS_TEST &&
    TEST_CRASH_SIGNAL_AFTER_SEMANTIC &&
    req.body?._report_viewer_test_crash_after_semantic === true
  ) {
    // Semantic state (task/history or pending confirmation) is durable, but the
    // terminal cursor has not committed yet. The surviving WAL must repair only
    // that cursor after restart, never replay an older journal above this event.
    process.kill(process.pid, "SIGKILL");
    return;
  }
  if (
    !commitAgentSignalEpisode(session, {
      episodeTs: signalEpisodeTs,
      spoolKey: replaySpoolKey,
      spoolMtimeMs: signalSpoolMtimeMs,
    })
  ) {
    res.status(503).json({ ok: false, code: "signal_persistence_failed", error: "Signal persistence failed." });
    return;
  }
  if (
    TASKS_TEST &&
    TEST_CRASH_SIGNAL_AFTER_COMMIT &&
    req.body?._report_viewer_test_crash_after_commit === true
  ) {
    // Mirror seam for commit-before-ACK ambiguity: pending/activity/task state is
    // durable, but curl never receives the success that would delete its WAL.
    process.kill(process.pid, "SIGKILL");
    return;
  }
  res.json({ ok: true });
});

// --- File picker: directory listing + arbitrary-file content (FILE_ROOTS wall).
// Both gate every path through assertFilePathAllowed() (absolute only, symlinks
// resolved, private files refused) so the picker can browse the user's allowed
// roots while the loopback bind + roots set bound what the unauthenticated FE
// can ever read. Every answer is nosniff; what the browser would render from
// the app's origin carries a CSP sandbox, so a file can never run script there.
const FILE_SANDBOX_CSP = "sandbox; default-src 'none'";
app.use("/api/files", (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

// GET /api/files/list?path=<abs>&fuzzy=1&hidden=1
//   path  : directory to list (defaults to the user's home); a file resolves to
//           its parent dir. fuzzy=1 returns a bounded recursive file index.
app.get("/api/files/list", async (req, res, next) => {
  try {
    const requested = String(req.query.path || "") || os.homedir();
    let absPath = await assertFilePathAllowed(requested);
    const showHidden = req.query.hidden === "1";
    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      res.status(404).json({ ok: false, code: "path_not_found", error: "Path not found." });
      return;
    }
    // A file resolves to its containing directory (so opening the picker on a
    // file lands you next to it).
    if (!stat.isDirectory()) absPath = await assertFilePathAllowed(path.dirname(absPath));

    if (req.query.fuzzy === "1") {
      const { entries, truncated } = await walkForFuzzy(absPath, { showHidden });
      res.setHeader("Cache-Control", "no-store");
      res.json({ path: absPath, fuzzy: true, entries, truncated });
      return;
    }

    const { entries, truncated } = await listDirectoryLevel(absPath, { showHidden });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      path: absPath,
      parent: path.dirname(absPath),
      parentAllowed: parentAllowed(absPath),
      entries,
      truncated,
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/files/content?path=<abs>&download=1
//   Serves a single file's bytes (gated). markdown/text -> utf8 body the FE
//   fetch()es; pdf/image/binary -> sendFile so <iframe>/<img src> work directly.
//   A binary file is always an attachment (download=1 is kept for old links).
app.get("/api/files/content", async (req, res, next) => {
  try {
    const absPath = await assertFilePathAllowed(String(req.query.path || ""));
    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      res.status(404).json({ ok: false, code: "file_not_found", error: "File not found." });
      return;
    }
    if (stat.isDirectory()) {
      res.status(400).json({ ok: false, code: "path_is_directory", error: "Path is a directory." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const name = path.basename(absPath);
    const ext = fileExtensionOf(name);
    const category = fileCategory(name);

    if (category === "markdown" || category === "text") {
      if (stat.size > MAX_TEXT_BYTES) {
        res.status(413).json({ ok: false, code: "file_too_large", error: "File too large to display as text." });
        return;
      }
      const buf = await fs.readFile(absPath);
      // NUL byte => actually binary (mis-categorised extensionless file).
      if (buf.includes(0)) {
        res.status(422).json({ ok: false, code: "binary_file", error: "Binary file.", category: "binary" });
        return;
      }
      res.type(category === "markdown" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8");
      res.setHeader("Content-Security-Policy", FILE_SANDBOX_CSP);
      res.send(buf.toString("utf8"));
      return;
    }

    if (category === "image") {
      res.type(MIME_BY_EXTENSION.get(ext) || "application/octet-stream");
      // An SVG is a document that can carry script: inline only as an image
      // (<img>, CSS), always sandboxed; opened any other way it downloads.
      if (ext === ".svg") {
        res.setHeader("Content-Security-Policy", `${FILE_SANDBOX_CSP}; style-src 'unsafe-inline'`);
        if (req.get("sec-fetch-dest") !== "image") res.setHeader("Content-Disposition", attachmentDisposition(name));
      }
      // assertFilePathAllowed() above is the authorization boundary. Express's
      // default sendFile policy silently ignores any dot-directory, which
      // breaks legitimate picker paths such as ~/.codex/generated_images.
      res.sendFile(absPath, { dotfiles: "allow" });
      return;
    }
    if (category === "pdf") {
      res.type("application/pdf");
      // No sandbox: Chrome's PDF viewer breaks under one. Framed by the app only.
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
      res.sendFile(absPath, { dotfiles: "allow" });
      return;
    }

    // Binary: always a download (the FE shows a placeholder + a download link).
    res.type("application/octet-stream");
    res.setHeader("Content-Security-Policy", FILE_SANDBOX_CSP);
    res.setHeader("Content-Disposition", attachmentDisposition(name));
    res.sendFile(absPath, { dotfiles: "allow" });
  } catch (error) {
    next(error);
  }
});

// The "Restart server" button (the requests plugin's console; core since
// 3.17, so it answers whatever that plugin's state): preflight the checkout
// first (a refusal is an { ok:false } answer and no restart), then kickstart
// SERVICE_LABEL after the response, which carries BOOT_ID for the button to
// wait out. Only the primary restarts, and only as that label's running job;
// any other instance answers skipped (`instance` words why). Its checks run
// under childEnv's `self` purpose, the env as launched, so the import check
// resolves config as the restarted server will (restart-preflight.js stays a
// node-built-ins-only leaf and takes it as `env`).
app.post("/api/server/restart", createRestartRoute({
  isPrimary: IS_PRIMARY_INSTANCE,
  instance: { mode: INSTANCE_MODE, reason: INSTANCE_MODE_REASON },
  rootDir: REPO_ROOT,
  bootId: BOOT_ID,
  launchdLabel: SERVICE_LABEL,
  env: childEnv({}, { purpose: "self" }),
  // The running ptyhost sessions' protocols (5.12): a blocked one's recorded v,
  // a linked one's HELLO v. The preflight warns for any the target tree's range
  // leaves out; it never connects to a daemon.
  hostProtocols: () => [...terminals.values()]
    .filter((session) => session.host === "ptyhost" && !session.closed && !session.exitedAt)
    .flatMap((session) => {
      if (session.hostVersionBlocked) return [{ id: session.id, hostProtocol: session.hostProtocol ?? null }];
      const v = session.hostLink?.hello?.v;
      return typeof v === "number" ? [{ id: session.id, hostProtocol: v }] : [];
    }),
}));

app.use((error, req, res, next) => {
  // A response already under way can only be cut: Express's own handler
  // destroys the socket.
  if (res.headersSent) {
    next(error);
    return;
  }
  // The plugin host first (plugin host): a plugin's body-error mapper for its
  // own paths, or the stub for a path of a plugin that is not on.
  if (pluginHost.handleBodyError(error, req, res)) return;
  // The envelope (src/server/http/route.js): {ok:false, code, error}, a 4xx's
  // own message but fixed text for a body-parser error (its message quotes
  // the body), "Unexpected server error." for a 500, logged with the request
  // and describeError's stack and causes, never the whole object.
  sendError(req, res, error, { logger: serverLog });
});

const server = createServer(app);
const terminalWss = new WebSocketServer({ noServer: true });
const notificationWss = NOTIF_ENABLED ? new WebSocketServer({ noServer: true }) : null;
const workspaceWss = new WebSocketServer({ noServer: true });
const taskWss = taskStore ? new WebSocketServer({ noServer: true }) : null;

// One WS per browser tab per store (design §7): notifications (carrying its
// subscriptions), workspaces and WAKE tasks. Each store owns its protocol
// (hello -> snapshot -> seq-ordered deltas); attachStoreChannel is the thin
// transport: register the connection, pump messages, keepalive.
if (notificationWss && notificationStore) {
  attachStoreChannel(notificationWss, notificationStore, {
    // Pre-serialized frames (the store's cached snapshot string) go as-is, so a
    // reconnect storm reuses one JSON.stringify of the full set.
    raw: true,
    connectionOptions: () => ({ policy: notifDndConfig.policySnapshot(notifDndConfig.read().dnd) }),
    every: lifecycleEvery,
    name: "notifications.ws-ping",
  });
}
attachStoreChannel(workspaceWss, workspaceStore, { every: lifecycleEvery, name: "workspaces.ws-ping" });
if (taskWss && taskStore) attachStoreChannel(taskWss, taskStore, { every: lifecycleEvery, name: "tasks.ws-ping" });

// The events socket (src/server/http/events-socket.js, 5.18): one WS per tab
// that pushes the terminal inventory (GET /api/terminals' summaries, diffed on a
// 1 s lifecycle.every tick only while a subscribed tab is visible) in place of
// the FE's poll, and (5.19) the plugins' push topics in place of their SSE
// streams. Same transport and keepalive as the stores; frames go
// pre-serialized, one JSON.stringify per frame for every tab. The socket itself
// is built above the plugin host, which publishes through it.
const eventsWss = new WebSocketServer({ noServer: true });
const eventsChannel = attachStoreChannel(eventsWss, eventsSocket, { raw: true, every: lifecycleEvery, name: "events.ws-ping" });
// /api/diagnostics `events`: the sockets held, how many want terminals frames
// (subscribed and visible), whether the tick runs, each topic's seq and each
// push topic's subscribers.
diagnostics.section("events", () => ({ events: eventsSocket.stats() }));

// Geometry trail in launchd.out.log: claims, rejected fits and FE self-heals
// (never routine fits: a divider drag streams them). `[geom]` is the grep.
function geometryPair(pair) {
  return Array.isArray(pair) && pair.length === 2 && pair.every(Number.isInteger) ? `${pair[0]}x${pair[1]}` : "-";
}

function logTerminalGeometry(session, detail) {
  terminalsLog.info(`[geom] terminal ${session.id.slice(0, 8)}: ${detail} wall=${Date.now()}`);
}

terminalWss.on("connection", (ws, request, session) => {
  ws.connectedAtMs = performance.now(); // boot timing: first-replay latency
  // New viewers return credit only after xterm has parsed the output. Older
  // tabs keep the original wire contract until reloaded.
  if (new URL(request.url, "http://localhost").searchParams.get("outputAck") === "1") {
    ws.outputFlow = createTerminalOutputFlow({
      send: (message) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      },
      close: (code, reason) => ws.close(code, reason),
    });
  }
  // The pty is live for created/surviving sessions (eager attach at create /
  // boot restore); this lazy attach covers sessions whose host is gone
  // (reboot, exited shell — both hosts respawn a fresh shell in the saved cwd
  // with history intact) and boot-time attach failures.
  // A hibernated terminal (Reviews) shows its history and stays down until
  // its owner wakes it (wakeTerminalSession). A foreign one (a newer version's
  // host, 4.13) is never attached: the promotion below seeds it from disk.
  const shouldAttachPty =
    !session.closed &&
    !session.exitedAt &&
    !session.hibernatedAt &&
    !session.readOnly &&
    (session.host === "ptyhost" ? needsPtyhostAttach(session) : !session.ptyProcess);
  // Lazy seeding (item 10): a dormant mirror (dead daemon, exited,
  // version-blocked, foreign, a legacy entry) seeds NOW, before this ws joins, so the
  // snapshot queue armed below forks after the seed (joining first would let
  // the seed's waiter release refresh this not-yet-armed ws). A pending splice
  // stays unseeded; a pool link holding for a parse token is expedited.
  const promotion = promoteMirrorForViewer(session, { willAttach: shouldAttachPty });
  session.clients.add(ws);
  // /api/diagnostics' idle clock (5.17): a viewer attached.
  session.lastViewedAt = Date.now();
  // Sole viewer ≡ controller, unconditionally. A second connector never gets
  // control on connect — it follows until an explicit claim.
  if (session.clients.size === 1) {
    session.controller = ws;
  }

  sendTerminalMessage(ws, {
    type: "ready",
    terminal: terminalSummary(session),
    // Geometry role MUST ride `ready` (the only message guaranteed to precede
    // the RIS snapshot): a follower pins its grid BEFORE the first data write
    // so the snapshot paints at the authoritative size on first paint.
    control: ws === session.controller,
    viewers: session.clients.size,
    geometrySeq: session.geometrySeq,
    // The browser's restart detector refreshes its baseline from every ready.
    bootId: BOOT_ID,
    // A version-blocked session (5.12): {daemonVersion, supported}, the
    // host-blocked frame's fields, for every connect after the block.
    ...(session.hostVersionBlocked ? { hostBlocked: host.hostBlockedState(session) } : {}),
  });

  // Initial content. Preferred: a point-in-time SNAPSHOT from the screen
  // mirror — bounded payload, always-correct screen/modes, no dependence on
  // mode-set sequences surviving the transcript tail cap. Fallback (mirror
  // disabled/broken or compose failure): the raw tail-capped transcript.
  // Either way the first data message is RIS-prefixed so the replay is
  // IDEMPOTENT: a reconnecting client that kept its populated xterm (the
  // socket drops on every server restart, i.e. every merged request) renders
  // exactly what a fresh connect would. Always sent — an empty history still
  // must wipe a stale buffer.
  //
  // SPLICE INVARIANT (see terminal-screen.js): arming the pending queue and
  // forking the snapshot happen in THIS synchronous block. A pty chunk
  // arriving later queues on this ws AND chains after the snapshot barrier
  // (excluded from it); a chunk from before is in the snapshot and was never
  // queued — exactly-once either way. All messages (data/state/exit) queue
  // behind the snapshot so the client-visible order stays ready → data →
  // state → exit exactly as the synchronous path produces.
  const screen = promotion.screen;
  const useSnapshot = Boolean(screen && !screen.broken);
  if (useSnapshot) {
    ws.pendingScreenMessages = [];
    if (session.mirrorSeed !== "seeded") {
      // pending-splice: its attach seeds and releases (I3). Still dormant only
      // when shutdown refused the promotion; the 1012 sweep or exit ends this ws.
      ws.waitingForHistory = true;
      if (session.mirrorSeed === "pending-splice") session.mirrorWaited = true;
    }
    // Item 10b: a mirror that is behind (pending splice, a seed the promotion
    // just fed, a parse in progress) parses ahead of other mirror work until
    // this viewer's first replay is sent.
    beginViewerDemand(session, ws);
  } else {
    // Raw fallback sends its data FIRST so a same-block attach-failure exit
    // notice follows it (parity with the snapshot path's queued ordering —
    // an exit delivered before the RIS replay would be wiped client-side).
    // Safe ahead of the attach: this block is synchronous, and attach output
    // reaches this ws via broadcast only after being appended to the very
    // transcript just read.
    if (session.host === "ptyhost" && session.hostLink) {
      // EXCEPT with a live out-of-process writer: an ad-hoc file read is not
      // synchronized with the frame stream (bytes already on disk may still
      // arrive as live frames — double delivery). Bounce the link instead:
      // the reconnect's splice broadcasts an exact HISTORY-based replay to
      // every viewer (this one included) and live frames continue
      // contiguously from its end offset. Costs ~300ms of blank pane on a
      // kill-switch-only path; never loses or duplicates a byte.
      session.hostLink.destroy();
    } else {
      // A promotion's own replay carries a pending dead-verdict reset (built
      // before any respawn); the generic tail never does: after a respawn it can
      // already hold new-incarnation bytes, and a reset there would turn off
      // zle's bracketed paste (the 2026-06-10 replay-modes incident).
      sendTerminalMessage(ws, {
        type: "data",
        data: promotion.rawReplay ?? `\x1bc${composeSessionReplay(session)}`,
      });
      markFirstViewerReplay(ws, "raw"); // also ends item 10b's boot hold
    }
  }

  if (shouldAttachPty) {
    // After a reboot the attach respawns a fresh shell in the saved cwd; the
    // snapshot/replay already restored the scrollback.
    try {
      attachTerminalPty(session, { cols: session.cols, rows: session.rows });
    } catch (error) {
      // Resource trouble (fork/EMFILE/openpt). Keep the server alive: tell
      // this viewer the terminal isn't running; exitedAt stays unset so the
      // next connect retries the attach once the condition clears.
      terminalsLog.warn(`Unable to attach terminal ${session.id} on connect:`, error.message);
      deliverTerminalMessage(ws, {
        type: "exit",
        transient: true,
        exitCode: null,
        signal: null,
        exitedAt: new Date().toISOString(),
      });
    }
  }

  if (useSnapshot && !ws.waitingForHistory) {
    beginViewerDemand(session, ws); // the attach above may have fed the mirror (idempotent)
    runViewerSnapshot(session, ws);
  }

  deliverTerminalMessage(ws, {
    type: "state",
    activity: session.activity,
  });
  // A read-only terminal says why it takes no input (an older tab ignores the
  // unknown type); its first refused input or claim says it once more.
  if (session.readOnly) deliverTerminalMessage(ws, { type: "notice", code: "read-only", message: readOnlyNotice(session) });
  if (session.exitedAt) {
    deliverTerminalMessage(ws, {
      type: "exit",
      exitCode: session.exitCode,
      signal: session.signal,
      exitedAt: session.exitedAt,
    });
  }
  // Multi-viewer connect: tell the existing controller its viewer count rose
  // (arming its focus gate). The new ws's copy queues behind its pending
  // snapshot — a harmless duplicate of its ready fields, ordering-safe. The
  // sole-connect message stream stays identical to before P3. Exited
  // terminals get no geometry traffic at all (nothing left to control).
  if (!session.exitedAt && session.clients.size > 1) {
    broadcastTerminalGeometry(session);
  }

  ws.on("message", (rawMessage) => {
    let message;
    try {
      message = JSON.parse(String(rawMessage));
    } catch {
      return;
    }

    // Exited sessions still have replay/output to drain before their exit
    // banner. Acknowledgments must work even when there is no live pty.
    if (message.type === "output-ack") {
      ws.outputFlow?.ack(message.chars);
      return;
    }
    // Restart fence. shutdown() is synchronous, yet ws keeps emitting frames
    // that arrive while a socket is CLOSING: input sent before the browser saw
    // the 1012 would land in a detached link's pendingHostInput (lost at exit).
    // Drop it (and resize/key). This
    // narrows the restart's input-loss window to about one round trip; it
    // does not deliver those keys.
    if (shuttingDown) {
      if (message.type === "input" || message.type === "key") shutdownDroppedInputFrames += 1;
      return;
    }
    // Read-only (foreign, 4.13; a live legacy dtach master, 4.14): no input,
    // key or geometry ever applies. Typing or a control claim gets the notice
    // once per viewer; every resize is dropped.
    if (session.readOnly) {
      const refused = message.type === "input" || message.type === "key" || (message.type === "resize" && !message.fit);
      if (refused && !ws.readOnlyNoticed) {
        ws.readOnlyNoticed = true;
        deliverTerminalMessage(ws, { type: "notice", code: "read-only", message: readOnlyNotice(session) });
      }
      return;
    }
    // Version-blocked (5.12): its daemon speaks a protocol this server does
    // not, so input and keys are refused at once, each answered with
    // input-refused: never queued for a link that never comes back, never the
    // 1013 close (that one means "retry once the host reconnects", and it
    // stays for a host that is genuinely reconnecting). Geometry still applies.
    if (session.hostVersionBlocked && (message.type === "input" || message.type === "key")) {
      sendTerminalMessage(ws, { type: "input-refused", reason: "host-blocked" });
      return;
    }
    if (session.exitedAt || !session.ptyProcess) return;
    // Hibernated: no shell to type into (a resize still records geometry).
    if (session.hibernatedAt && message.type !== "resize") return;

    const closeRejectedInputProducer = () => {
      try {
        ws.close(1013, "terminal input paused while host reconnects");
      } catch {
        /* already closing */
      }
    };

    if (message.type === "input" && typeof message.data === "string") {
      const ptyhost = session.host === "ptyhost";
      const ephemeral = ptyhost && isEphemeralTerminalInput(message.data);
      const accepted = session.ptyProcess.write(message.data, { ephemeral });
      if (accepted === false) {
        closeRejectedInputProducer();
      } else if (!ephemeral) {
        // Reviews resume proof: typing since the last prompt means the line
        // may not be empty.
        session.shellInputAt = Date.now();
        observeAiInput(session, message.data);
      }
    } else if (message.type === "resize") {
      if (message.fit) {
        // Fit-driven resize from the new client: applies only from the
        // CURRENT controller. A demoted controller's already-queued fit is
        // rejected here by ws identity — the stomp-after-claim race killer.
        if (ws !== session.controller) {
          logTerminalGeometry(session, `fit ${geometryPair([message.cols, message.rows])} from a non-controller rejected (viewers ${session.clients.size})`);
          deliverTerminalMessage(ws, terminalGeometryMessage(session, ws));
          return;
        }
        const before = geometryPair([session.cols, session.rows]);
        const changed = applyTerminalGeometry(session, message.cols, message.rows);
        if (message.heal && typeof message.heal === "object") {
          // The FE self-heal (healTerminalGeometry) found its grid out of step
          // with the pty for two sweeps: the trace of a desync worth keeping.
          const { sent, auth, grid } = message.heal;
          logTerminalGeometry(session,
            `heal: pty ${before} -> ${geometryPair([session.cols, session.rows])}${changed ? "" : " (already)"}; view grid ${geometryPair(grid)}, last sent ${geometryPair(sent)}, believed pty ${geometryPair(auth)}`);
        }
        if (changed) {
          session.geometrySeq += 1;
          broadcastTerminalGeometry(session);
        }
      } else {
        // Legacy bare resize (old tabs, probes) AND explicit claim:1 — both
        // claim + apply: byte-for-byte the pre-P3 last-writer-wins for stale
        // clients, an explicit control grab for new ones.
        const controlChanged = session.controller !== ws;
        session.controller = ws;
        if (controlChanged) {
          logTerminalGeometry(session, `${message.claim ? "claim" : "legacy resize"} ${geometryPair([message.cols, message.rows])} takes control (viewers ${session.clients.size})`);
        }
        const dimsChanged = applyTerminalGeometry(session, message.cols, message.rows);
        if (dimsChanged || controlChanged) {
          session.geometrySeq += 1;
          broadcastTerminalGeometry(session);
        }
      }
    } else if (message.type === "key" && typeof message.key === "string") {
      // Named FE keys bypass observeAiInput. They are still intervening semantic
      // input, so they must invalidate an earlier Up-history candidate before
      // their encoded bytes reach the TUI (currently Shift+Enter).
      session.aiInputHistoryRecall = null;
      if (sendTerminalKey(session, message.key) === false) {
        closeRejectedInputProducer();
      } else {
        session.shellInputAt = Date.now();
      }
    }
    // `scroll`, `scroll-cancel`, and `mouse-mode` are now client-side / no-ops:
    // scrollback is native xterm over the replayed transcript.
  });

  ws.on("close", () => {
    // The host link stays up when the last viewer leaves (the NOTE at
    // detach-on-last-viewer above: a hole in capture exactly while an agent
    // works unseen was "text drawn in the wrong location on return").
    ws.outputFlow?.dispose();
    session.clients.delete(ws);
    // The last viewer left: the idle clock starts from now (5.17).
    if (session.clients.size === 0) session.lastViewedAt = Date.now();
    ws.pendingScreenMessages = null;
    endViewerDemand(ws, "closed");
    // Restart teardown closes every viewer: no promotion or geometry churn.
    if (shuttingDown) return;
    let controlChanged = false;
    if (session.controller === ws) {
      session.controller = null;
      controlChanged = true;
    }
    // Sole survivor auto-promotes (restores sole ≡ controller; it refits
    // naturally) — INCLUDING when the closing ws wasn't the controller but
    // the session was ownerless (controller left 3+ viewers earlier, then
    // they dwindled to one). With 2+ remaining nobody owns geometry until an
    // explicit claim — an unfocused window's resize storm can never inherit
    // control.
    if (!session.controller && session.clients.size === 1) {
      session.controller = [...session.clients][0];
      controlChanged = true;
    }
    if (controlChanged) session.geometrySeq += 1;
    if (session.clients.size > 0) {
      broadcastTerminalGeometry(session); // viewers and/or control changed
    }
  });
});

const UPGRADE_REJECT_REASONS = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 421: "Misdirected Request" };
// The status line, then the socket goes. A `body` goes as JSON, no-store (the
// wall's and the token's refusals carry the bodies their /api answers do; a
// browser's WebSocket never sees it, a ws client's unexpected-response can).
function rejectUpgrade(socket, status, body = null) {
  socket.on("error", () => {});
  socket.once("finish", () => socket.destroy());
  const head = `HTTP/1.1 ${status} ${UPGRADE_REJECT_REASONS[status] || "Bad Request"}\r\nConnection: close\r\n`;
  if (!body) {
    socket.end(`${head}\r\n`);
    return;
  }
  const text = JSON.stringify(body);
  socket.end(`${head}Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n` +
    `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
}

// Every upgrade goes through the one router (src/server/http/upgrade-router.js):
// the trust wall, the token, the shutdown check, then the core sockets (the
// stores' and the events socket), the plugin host's and a terminal's, in that
// order.
upgradeRouter = createUpgradeRouter({
  trust: (request) => trustWall.checkUpgrade(request),
  // Classified and counted like an /api request (no Set-Cookie on a 101).
  // Report mode never refuses; enforce answers the /api 401's body and closes.
  token: (request) => apiAuth.checkUpgrade(request),
  isShuttingDown: () => shuttingDown,
  // The wall's and the token's refusals carry their /api bodies; a check that
  // threw (400) stays a bare status line.
  reject: (socket, status, { stage, verdict }) => {
    if (stage === "trust") noteTrustRejection(verdict.kind, "upgrade");
    const body = stage === "trust" ? trustRefusalBody(status) : stage === "token" ? AUTH_REQUIRED_BODY : null;
    rejectUpgrade(socket, status, body);
  },
  routes: [
    notificationWss && { path: "/api/notifications/socket", wss: notificationWss },
    { path: "/api/workspaces/socket", wss: workspaceWss },
    taskWss && { path: "/api/tasks/socket", wss: taskWss },
    { path: "/api/events/socket", wss: eventsWss },
  ].filter(Boolean),
  // A path a plugin that is on registered goes to its WebSocketServer, one a
  // plugin that is not on owns gets a 503 and closes; anything else falls through.
  pluginUpgrade: (request, socket, head) => pluginHost.upgrade(request, socket, head),
  terminals: { wss: terminalWss, get: (id) => terminals.get(id) },
});
upgradeRouter.listen(server);

// --- Notification source connectors (design §5/§11) --------------------------
// Each wraps an existing source adapter, mapping its output into canonical
// entities for the unified store. The store owns dedupe/watermark/state/OS; the
// connector is a thin protocol adapter. reconcile() is the reliability floor;
// onPush/markReadUpstream are sugar/egress. Registered here (before boot);
// timers start in store.start() (the server.listen callback).
function registerNotificationConnectors() {
  if (!notificationStore) return;

  // AGENT — ingestion is event-driven (ingestAgentNotification, from the state
  // machine). reconcile() re-syncs any terminal sitting in finished/waiting
  // (idempotent: same transition ts => no re-alert), so a missed event self-heals.
  notificationStore.registerConnector({
    source: "agent",
    reconcileIntervalMs: 30000,
    reconcile: async () => {
      const out = [];
      const live = new Set();
      for (const session of terminals.values()) {
        // A Reviews session is neither a source of agent cards nor "live" here,
        // so a legacy agent card left on one resolves on this floor.
        if (session.closed || isReviewTerminal(session)) continue;
        live.add(session.id);
        const st = session.activity?.state;
        if (st === "waiting") {
          out.push(agentCardPartial(session, "waiting"));
        } else if (st === "finished") {
          // Respect the coalesce window: don't surface a finish the event path is
          // still holding (or that hasn't settled). Once it's older than the
          // window, the floor emits it (idempotent if the event path already did).
          const age = Date.now() - (Date.parse(session.activity?.updatedAt) || 0);
          if (age >= AGENT_FINISH_NOTIFY_DEBOUNCE_MS) out.push(agentCardPartial(session, "finished"));
        }
      }
      // Self-heal orphaned agent cards: a notification whose terminal is no
      // longer live (closed, pruned, or gone across a restart) can never resolve
      // via a new turn or a clean exit, so it would sit unread forever. Resolve
      // it here — discover-only: we resolve ONLY cards whose terminal vanished,
      // never one whose session is still live (those stay actionable).
      for (const entity of notificationStore.list({ source: "agent" })) {
        if (entity.state === "resolved-upstream" || entity.state === "dismissed") continue;
        const termId = entity.raw?.terminalId || entity.id.slice("agent:".length);
        if (!live.has(termId)) notificationStore.resolve(entity.id, "cleared");
      }
      return out;
    },
    health: () => ({ state: "connected" }),
  });

  // WAKE — a slept task came back. Ingestion is event-driven (the task store's
  // onWake -> notifyTaskWake); this floor pushes every alert still owed (held by
  // a boot quiet window) and resolves cards whose episode ended
  // (reconcileWakeCards, WAKE block).
  // Registered even with WAKE off, so a card left by an earlier run resolves.
  notificationStore.registerConnector({
    source: "wake",
    reconcileIntervalMs: 30000,
    reconcile: async () => reconcileWakeCards(),
    health: () => ({ state: "connected" }),
  });

  // SLACK / LINEAR / GMAIL / GCAL — passive cache readers (design §11 Steps
  // 2-5), their plugins' (slack 3.20a, linear 3.11, google 3.10). They ingest
  // from the SAME source caches and add ZERO duplicate API load; the store
  // applies its own watermark/state/alerting.
  // gcal's reminder type rule stays core's (3.10): stored reminders keep sticky
  // + expiry with the google plugin off; its connector is the plugin's.
  notificationStore.registerTypeRule("event-reminder", { sticky: true, expiry: true });
}
registerNotificationConnectors();
// The WAKE activity readers (3.5, plugin-core.js tasks.registerActivitySource)
// are all their plugins' since 3.10: slack (3.20a), linear (3.11) and google's
// gmail (3.10).
// The core handles the facades reach (3.5). The hibernate/restore trio is the
// Reviews deps' (review terminals only); resumeAgent and write need a click's
// userAction from a plugin. newId and claimReview: the pr-reviews plugin's
// launch reservation and boot migration (3.15).
pluginCore.bind({
  notificationStore,
  notifDndConfig,
  workspaceStore,
  terminals: {
    get: (id) => terminals.get(id),
    ids: () => terminals.keys(),
    isReview: isReviewTerminal,
    create: (opts) => createTerminalSession(opts),
    close: (id) => closeTerminalSession(id),
    mirrorForRead,
    writeInput: writeTerminalInput,
    hibernate: hibernateReviewTerminal,
    canHibernate: reviewTerminalHibernatable,
    restore: restoreReviewTerminal,
    resumeAgent: resumeAgentInTerminal,
    processState: terminalReviewState,
    liveCwds: listLiveCwds,
    summary: terminalSummary,
    saveRegistry: saveTerminalRegistry,
    newId: () => randomUUID(),
    claimReview: claimReviewTerminals,
  },
});
// The slack plugin's core handles (plugins/slack, 3.20a; the core.slack
// service): what its moved block read from server.js's scope. A function, so
// the plugin reads them in register(), once every one of them exists.
function slackCoreDeps() {
  return Object.freeze({
    credentialEnv, notificationStore, taskStore, trustWall, stateProblems,
    // The upstream guard (2.11): config.js's rule and core's Connect refusal.
    upstreamAllowed, refuseUpstream,
    integrationEnabled, integrationDisabledMessage, refuseDisabledIntegration, integrationForcedOff,
    settingOverriddenBody, undoConnectEnable, enableIntegrationsForConnect, refuseOverriddenConnect, storeConnectValues,
    // config.js's, which a plugin never imports. The codex path and the
    // desktop-open rule are the plugin's (3.20b: its askSlack feature's
    // requires and its desktopOpen guard).
    CODEX_DEFAULTS, NOTIF_TEST, STATE_BACKUP_DIR,
  });
}
// The linear plugin's core handles (plugins/linear, 3.11; the core.linear
// service): what its moved block read from server.js's scope, as slackCoreDeps.
function linearCoreDeps() {
  return Object.freeze({
    notificationStore, taskStore, workspaceStore, LINEAR_WORKSPACE,
    integrationEnabled, integrationDisabledMessage, refuseDisabledIntegration, integrationForcedOff,
    settingOverriddenBody, undoConnectEnable, enableIntegrationsForConnect, refuseOverriddenConnect, storeConnectValues,
    makeDismissLedger, registerWidgetDismissRoutes, refuseUpstream,
  });
}
// The google plugin's core handles (plugins/google, 3.10; the core.google
// service): what its moved blocks read from server.js's scope, as
// linearCoreDeps. enableIntegrations is the throwing form the consent
// callback's HTML answer catches.
function googleCoreDeps() {
  return Object.freeze({
    notificationStore, taskStore, stateProblems, STATE_BACKUP_DIR,
    integrationEnabled, refuseDisabledIntegration, integrationForcedOff, settingOverriddenBody,
    enableIntegrations, undoConnectEnable, refuseOverriddenConnect, storeConnectValues,
    makeDismissLedger, registerWidgetDismissRoutes, upstreamAllowed, upstreamRefusal, refuseUpstream,
    GMAIL_SCOPE, GCAL_SCOPE, NOTIF_DND_INTERVAL_RETENTION_MS,
  });
}
// Every plugin that is on registers here (plugin host), synchronously and
// before listen, once the stores exist: its routes, sockets and stops, and
// (3.5) its connectors, sources and facade registrations. A throw fails that
// plugin alone, and its registrations are withdrawn.
pluginHost.registerAll();
// Registration is over: the route table puts Express's own methods back, so no
// recording wrapper runs per request.
routeTable.seal();

// WAKE task adapters over the registered activity sources (read at each
// call, so a failed plugin's source is gone), assigned into the hoisted
// binding the store's getActivityTs closure resolves at sweep time; agent
// activity (core) reads the live terminal registry.
if (taskStore) {
  taskAdapters = createTaskAdapters({
    sources: () => pluginCore.activitySources(),
    getTerminal: (id) => terminals.get(id),
  });
}

// Membership, not timestamp, defines the down-window cohort. APFS mtimeMs is
// fractional while Date.now is integer, so a post-listen WAL can otherwise land
// in the cutoff's same millisecond and be misrouted through boot-only recovery.
// Canonical stems survive the helper's `.pending` -> `.spool` rename.
primeSignalSpoolBootCohort();

// Loopback-only: this server reads arbitrary files within FILE_ROOTS on behalf
// of an unauthenticated FE, so it must never be reachable off-host. localhost
// still resolves to 127.0.0.1, so the launchd service and OAuth callbacks are
// unaffected. (The user confirmed no LAN access is needed.)
//
// Listen BEFORE the expensive restore attach (HISTORY / disk seeds). The
// cheap registry load still happens first in this callback so /api/terminals
// and the hot-lane reconcile see the live map.
// Boot, after listen: tighten what older builds created world-readable. The
// state dir and its transcripts/ptyhost dirs go 0700, each existing transcript
// 0600 (a metadata change; the ptyhost daemon stays the file's sole writer), and,
// on the primary only, the real file behind the checkout's .env.local 0600: it
// still holds credentials until they move to secrets.json (a worktree's
// .env.local is a symlink to that shared file, which a dev or probe boot leaves
// alone).
// Deliberately no recursive chmod (pr-reviews/checkouts and claude-logins hold
// trees git and Claude own) and no process.umask (shells and agents would
// inherit it). Best effort, never throws.
function tightenStatePermissions() {
  const chmod = (file, mode) => {
    try {
      fsSync.chmodSync(file, mode);
    } catch (error) {
      if (error.code !== "ENOENT") serverLog.warn(`[perms] chmod ${file}:`, error.message);
    }
  };
  for (const dir of [STATE_DIR, TERMINAL_TRANSCRIPT_DIR, PTYHOST_DIR]) chmod(dir, 0o700);
  let transcripts = [];
  try {
    transcripts = fsSync.readdirSync(TERMINAL_TRANSCRIPT_DIR, { withFileTypes: true });
  } catch {
    /* no transcripts yet */
  }
  for (const entry of transcripts) {
    if (entry.isFile() && entry.name.endsWith(".log")) chmod(path.join(TERMINAL_TRANSCRIPT_DIR, entry.name), 0o600);
  }
  if (!IS_PRIMARY_INSTANCE) return;
  try {
    const real = fsSync.realpathSync(path.join(REPO_ROOT, ".env.local"));
    if (fsSync.statSync(real).isFile()) chmod(real, 0o600);
  } catch {
    /* no env file */
  }
}

// The lifecycle table (phase 4 increment 4.7): every subsystem's start, stop
// and flush, numbered so startAll (ascending), stopAll and flushAll
// (descending) replay the order the listen callback, runShutdown and
// flushStoresForExit used to spell out by hand:
//   start  5 plugins afterTerminalsRestored (pr-reviews' start and migration first) · 30 sleep inhibitor ·
//          40 restored terminal attach · 55 agent support check ·
//          75 plugins beforeNotificationsStart · 80 notification store ·
//          90 leak monitor · 100 workspace store ·
//          120 task store (its recovery first) · 130 wake notify quiet ·
//          140 agent activity · 145 agent-state shadow store ·
//          155 plugins afterTasksStart · 165 plugins late ·
//          170 capabilities refine · 175 diagnostics · 180 retention ·
//          190 log rotation
//   stop   220 log rotation · 210 retention · 200 plugins ·
//          140 agent activity · 135 agent-state shadow store ·
//          110 sleep inhibitor ·
//          70 terminal registry · 50 notification store ·
//          45 settings · 40 workspace store · 20 task store
//   flush  80 plugins · 70 notification store · 60 task store · 50 workspace
//          store · 45 settings · 25 agent-state shadow store ·
//          10 terminal registry
// The plugin host (phase 3 increment 3.3) runs its four boot phases at the
// slots their names give, and stops and flushes every plugin first; the
// capabilities refine runs after its late phase. Slack's socket, reader, Wake
// manager, search, answer runner and debounced stores are the slack plugin's
// (plugins/slack, 3.20a): its boot hooks, onStops and onFlushes.
// A new debounced store registers both steps here: a `stop` that flushes
// (shutdown's first pass) and a `flush` (again right before exit); stopAll runs
// only `stop` steps. A stop whose result the drain awaits is read back by name
// in runShutdown. (`lifecycle` itself is created beside PLATFORM, so a route
// can list its every() timers.)
// The sessions restoreTerminalSessions re-adopted (the listen callback), for the
// deferred attach.
let restoredAtBoot = [];
// The plugin host (plugin host): stopped and flushed before every core
// subsystem. Its stop clears each plugin's timers and runs its onStops (in
// reverse plugin order, stopBefore first) and returns the async ones' promises
// (each bounded by SHUTDOWN_CAP_MS, never rejecting), which the drain awaits;
// the first-pass flush follows it.
lifecycle.register({
  name: "plugins",
  order: { stop: 200, flush: 80 },
  stop: () => {
    const pending = pluginHost.stopAll();
    pluginHost.flushAll();
    return pending;
  },
  flush: () => pluginHost.flushAll(),
});
lifecycle.register({
  name: "plugins afterTerminalsRestored",
  order: 5,
  // Right after the restore, before the spool replay: pr-reviews runs the
  // Reviews start and its boot migration here, then window-descriptions its
  // prune.
  start: () => pluginHost.runBootPhase("afterTerminalsRestored"),
});
lifecycle.register({
  name: "sleep inhibitor",
  order: { start: 30, stop: 110 },
  // If an agent was mid-run across the restart (it survives in its daemon), get
  // caffeinate back up right away rather than waiting for the first rescan.
  start: () => updateSleepInhibitor(),
  stop: () => stopSleepInhibitor(),
});
lifecycle.register({
  name: "restored terminal attach",
  order: 40,
  start: () => setImmediate(() => startRestoredTerminalAttach(restoredAtBoot)),
});
lifecycle.register({
  name: "agent support check",
  order: 55,
  // Each agent CLI's version and the agent stores' shape (agent-adapters.js),
  // in the background: GET /api/agents/support and terminalSummary's
  // agentSupport report it. After the restore, so a restored terminal's
  // account profile joins the Claude store probe.
  start: () => {
    if (AGENT_SUPPORT_CHECKED) {
      agentSupportCheck = checkAgentSupport().finally(() => {
        agentSupportCheck = null;
      });
    }
  },
});
lifecycle.register({
  name: "plugins beforeNotificationsStart",
  order: 75,
  // The slack plugin's socket and recovery start here, before notificationStore.start().
  start: () => pluginHost.runBootPhase("beforeNotificationsStart"),
});
lifecycle.register({
  name: "notification store",
  order: { start: 80, stop: 50, flush: 70 },
  // Start the connector timers (notifications.reconcile.<source>) + the
  // lifecycle sweep and heartbeat (notifications.sweep, .heartbeat). State was
  // already restored (silently) at construction, so boot fires no alerts.
  start: () => notificationStore?.start(),
  stop: () => notificationStore?.shutdown(),
  flush: () => notificationStore?.flush(),
});
lifecycle.register({
  name: "leak monitor",
  order: 90,
  // Its periodic sweep, leak.sweep (stopAll clears it).
  start: () => leakMonitor?.start(),
});
// The API token's old-peers card (2.14), after the restore: now, then each minute.
lifecycle.register({
  name: "api-auth old peers",
  order: 95,
  start: () => {
    refreshApiAuthOldPeersCard();
    lifecycle.every("api-auth-old-peers", 60_000, refreshApiAuthOldPeersCard);
  },
});
lifecycle.register({
  name: "workspace store",
  order: { start: 100, stop: 40, flush: 50 },
  // Workspace store: start the reference-health sweep + ws keepalive
  // (workspaces.sweep, .heartbeat). State was
  // already restored (silently) at construction, so boot pushes no deltas.
  start: () => workspaceStore?.start(),
  stop: () => workspaceStore?.shutdown(),
  flush: () => workspaceStore?.flush(),
});
// Boot recovery of the WAKE hot lane, run by the "task store" entry right before
// its start: a throw here skips taskStore.start(), whose first sweep would
// otherwise act on items this never reconciled.
function recoverHotTasksAtBoot() {
  // Before the WAKE store's first return sweep, reconcile restored hot items
  // against the LIVE terminal registry. Ordering is load-bearing: if a hot sleep
  // became due while the server was down, sweeping first would reopen it and then
  // clear it as an orphan; reconciling first cools it so the guaranteed obligation
  // survives and the same first sweep can return it to the tray.
  //
  // A hot loop whose
  // terminal was closed while the server was down references an anchor that no
  // longer exists — clear it (the lane is bounded by live terminals). Terminals
  // that survived (ptyhost daemons outlive a restart; re-adopted by
  // restoreTerminalSessions above) keep their loops. Sleeping hot loops are
  // reconciled too: a missing terminal cools the sleeper while preserving its
  // guaranteed date; ordinary cool agent items remain unaffected.
  // A surviving loop keeps the title it was BORN with, which may name a workspace
  // or window since renamed — and the label is what tells two agents in the same
  // workspace apart, so re-derive it here while we already hold the live session.
  if (taskStore) {
    // FIRST recover any hot loop whose journaled signal was not acknowledged
    // while the server was down (a completion that finished during this restart) —
    // then the reconcile below prunes/retitles the full set (recovered loops
    // included) against the live registry. Ordering: recover before reconcile so a
    // just-recovered loop for a live terminal is retitled, not treated as orphaned.
    void replaySignalSpool({
      afterTaskPersist:
        TASKS_TEST && TEST_CRASH_AFTER_SPOOL_TASK ? () => process.kill(process.pid, "SIGKILL") : undefined,
    });
    let reviewHotDropped = false;
    for (const t of taskStore.list({ lane: "hot" })) {
      const key = t.sourceRef?.key;
      if (!key) continue;
      const session = terminals.get(key);
      if (!session) durableHotTerminalGone(key);
      else if (isReviewTerminal(session)) reviewHotDropped = retireReviewHotItem(key) || reviewHotDropped;
      else taskStore.hotRetitle(key, agentLabel(session));
    }
    if (reviewHotDropped) taskStore.flush();
  }
}
lifecycle.register({
  name: "task store",
  order: { start: 120, stop: 20, flush: 60 },
  // WAKE task store: start the surfacing/evidence sweep + ws heartbeat
  // (tasks.sweep, tasks.heartbeat).
  // Restored silently at construction; the first sweep returns every due cool
  // item to the tray (no daily cap) and due hot sleeps directly to hot.
  start: () => {
    recoverHotTasksAtBoot();
    taskStore?.start();
  },
  stop: () => taskStore?.shutdown(),
  flush: () => taskStore?.flush(),
});
lifecycle.register({
  name: "wake notify quiet",
  order: 130,
  start: () => {
    // Wake notifications stay quiet until this window ends (boot policy, WAKE
    // block), then the `wake` floor runs at once: every alert still owed (woke
    // during the down-time, this window, or an earlier boot's) is delivered then,
    // exactly once, as a push.
    if (taskStore && notificationStore) {
      wakeNotifyQuietUntil = Date.now() + WAKE_NOTIFY_BOOT_QUIET_MS;
      setTimeout(() => notificationStore.bump("wake"), WAKE_NOTIFY_BOOT_QUIET_MS + 50).unref?.();
    } else {
      wakeNotifyQuietUntil = 0;
    }
  },
});
lifecycle.register({
  name: "agent activity",
  order: 140,
  // Arm the activity timers: the sleep-inhibitor
  // rescan (agents.sleep-inhibitor-rescan, first tick after listen), and — behind
  // `if (taskStore)` inside start() — the spool replay/redeliver interval
  // (agents.signal-spool-replay; retries a helper's just-finalized WAL record
  // through the live signal endpoint) and the hot-lane reconcile floor
  // (agents.hot-lane-floor; self-heals a missed wake; first tick ~30s in so it lands as a live
  // delta, not a silent boot-snapshot entry; watermarked so it never resurrects one).
  start: () => activity.start(),
  stop: () => activity.stop(),
});
// The hooks-first shadow's evidence (agent-adapter-state.js, 4.26): its hourly
// summary line while recording (agents.state-shadow-summary), and its debounced (30s) save, flushed once
// agent activity has stopped so the last episodes counted are kept.
lifecycle.register({
  name: "agent-state shadow store",
  order: { start: 145, stop: 135, flush: 25 },
  start: () => agentStateShadow.start(),
  stop: () => agentStateShadow.stop(),
  flush: () => agentStateShadow.flush(),
});
lifecycle.register({
  name: "plugins afterTasksStart",
  order: 155,
  // The slack plugin's Wake manager starts here: the task store and agent activity are up.
  start: () => pluginHost.runBootPhase("afterTasksStart"),
});
lifecycle.register({
  name: "plugins late",
  order: 165,
  // The default phase: everything core starts is up.
  start: () => pluginHost.runBootPhase("late"),
});
lifecycle.register({
  name: "capabilities refine",
  order: 170,
  // Ask the login shell about the tools the static pass missed (capabilities.js;
  // no spawn when nothing is missing). Report-only: never changes this boot,
  // a plugin's state included (its reason in /api/plugins names a tool found
  // here: restart to enable). Last, after the plugins' late phase.
  start: () =>
    CAPS.refine().then(() => {
      const line = capabilitiesRefinedLogLine(CAPS);
      if (line) serverLog.raw(line);
    }),
});
// settings.json (config/settings.js, 2.9a): a PATCH's debounced (250ms) save
// lands before exit.
lifecycle.register({
  name: "settings",
  order: { stop: 45, flush: 45 },
  stop: () => SETTINGS.flush(),
  flush: () => SETTINGS.flush(),
});
// Flush a pending debounced registry save so a just-resized terminal
// re-attaches at its real geometry after the restart.
lifecycle.register({
  name: "terminal registry",
  order: { stop: 70, flush: 10 },
  stop: () => registry.stop(),
  flush: () => registry.stop(),
});
// The events socket (5.18): stopAll has already cleared its terminals tick;
// this ends the keepalive and sends each tab {type:"shutdown"} ahead of the
// 1012 sweep.
lifecycle.register({
  name: "events socket",
  order: { stop: 30 },
  stop: () => {
    eventsChannel.stop();
    eventsSocket.stop();
  },
});
// /api/diagnostics' ELU sampler, a lifecycle.every timer (stopAll clears it).
lifecycle.register({
  name: "diagnostics",
  order: { start: 175 },
  start: () => diagnostics.start(),
});
// Retention (5.14): the boot pass once the terminal restore settles, then
// daily; stop halts a pass between two files (first: each act is one
// synchronous step).
lifecycle.register({
  name: "retention",
  order: { start: 180, stop: 210 },
  start: () => retention.start(),
  stop: () => retention.stop(),
});
// The terminal caps (5.22): boot records the soft cap's side, never alerts;
// nothing at all when the cap is 0. Idle hibernation registers its 5-minute
// sweep once the restore settles, and nothing when its hours are 0.
lifecycle.register({
  name: "terminal caps",
  order: { start: 184 },
  start: () => terminalCaps.boot(),
});
// The version-blocked terminals' card (5.12): once the restore settled, so a
// restart that re-blocks the same sessions leaves the earlier card as it was.
lifecycle.register({
  name: "host protocol card",
  order: { start: 186 },
  start: () => {
    void host.whenRestoreSettled().then(() => hostBlockedCard.boot());
  },
});
lifecycle.register({
  name: "idle hibernation",
  order: { start: 185, stop: 215 },
  start: () => idleHibernation.start(),
  stop: () => idleHibernation.stop(),
});
// Mirror eviction (5.20): its sweep once the restore settles, nothing at all
// when both triggers are 0 (the legacy preset).
lifecycle.register({
  name: "mirror eviction",
  order: { start: 187, stop: 216 },
  start: () => mirrorEviction.start(),
  stop: () => mirrorEviction.stop(),
});
// Log rotation (src/server/core/log-rotate.js, phase 4 increment 4.11): fd 1/2's
// file when it is one of the state dir's service logs (launchd.{out,err}.log,
// logs/server.log, logs/service.{out,err}.log) opened O_APPEND, copied to .1
// and truncated past logging.maxBytes; its boot pass, then every 10 minutes
// (logs.rotate). Under a pipe or a TTY (probe, dev) nothing matches: no lsof,
// no timer. Its lsof goes through the platform adapter (counted).
const logRotation = createLogRotation({
  stateDir: STATE_DIR,
  maxBytes: readRow("logging.maxBytes"),
  platform: process.platform,
  logger: createLogger("log-rotate"),
  every: lifecycleEvery,
  execFile: (...args) => PLATFORM.exec(...args),
});
lifecycle.register({
  name: "log rotation",
  order: { start: 190, stop: 220 },
  start: () => logRotation.start(),
  stop: () => logRotation.stop(),
});

server.listen(PORT, "127.0.0.1", () => {
  serverLog.raw(`Scriptorium: http://localhost:${PORT}`);
  serverLog.raw(featureReport().logLine);
  serverLog.raw(agentBinariesLogLine());
  serverLog.raw(capabilitiesLogLine(CAPS));
  // `[plugins] on=… off=… unavailable=… failed=…` (plugin host); none with no plugin.
  const pluginsLine = pluginHost.summaryLine();
  if (pluginsLine) serverLog.raw(pluginsLine);
  // Is this process its service label's running launchd job (restart-preflight.js
  // isServiceSupervised, the Restart route's own check; phase 1 increment 1.5)?
  // One `launchctl print` in the background, never blocking or failing the boot:
  // `[boot] service label=<L> supervised=<yes|no>`.
  isServiceSupervised(SERVICE_LABEL)
    .then((supervised) => serverLog.raw(serviceBootLine(SERVICE_LABEL, supervised)))
    .catch(() => {});
  tightenStatePermissions();
  // Restart timing (log-only, boot-timing.js): processStart = this process's
  // wall-clock start, so the launchd relaunch gap is computable from the log.
  bootMark("listening", { processStart: Math.round(performance.timeOrigin) });
  watchBootSettle();
  restoredAtBoot = restoreTerminalSessions();
  bootMark("terminals restored", { sessions: restoredAtBoot.length });
  lifecycle.startAll();
  bootMark("listen callback done");
  // From the next macrotask an unhandledRejection is logged and survived
  // (errors.js), not a failed boot. Not earlier: Node delivers rejections only
  // after the tick queue drains, and the listen callback is itself a tick, so a
  // flag set in it would make every rejection from module load and from this
  // callback's synchronous boot work (the restore, the start steps) arrive as
  // "after listen".
  setImmediate(() => {
    serverListening = true;
  });
});

// A legacy WAKE hot item on a Reviews session (made before isolation existed)
// leaves the lane: watermark first, so an older server's floor (rollback) sees
// the episode as handled, then a plain drop to history. Returns whether a hot
// item was dropped; the caller flushes once.
function retireReviewHotItem(terminalId) {
  if (!taskStore || taskStore.get(`hot:${terminalId}`)?.lane !== "hot") return false;
  persistHotTaskWatermark(terminalId);
  return taskStore.drop(`hot:${terminalId}`)?.ok !== false;
}

// The pr-reviews plugin's boot migration (3.15; was applyPrReviewMigration),
// reached through plugin-core.js reviewOwners.claim for the ids the plugin's
// own reviewOwners fn claims: stamp the durable purpose flag, resolve any
// agent card and retire any hot item they collected before isolation existed.
// Idempotent across boots; one registry save and one task flush at most. It
// types nothing.
function claimReviewTerminals(ids) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id) : [];
  if (!list.length) return { stamped: 0, hotDropped: false };
  const activeAgentCards = new Set(
    (notificationStore?.list({ source: "agent" }) || [])
      .filter((entity) => entity.state !== "resolved-upstream" && entity.state !== "dismissed")
      .map((entity) => entity.id),
  );
  let stamped = 0;
  let hotDropped = false;
  for (const id of list) {
    const session = terminals.get(id);
    if (session && !session.closed && session.purpose !== "review") {
      session.purpose = "review";
      stamped += 1;
    }
    if (activeAgentCards.has(`agent:${id}`)) notificationStore.resolve(`agent:${id}`, "cleared");
    if (session) hotDropped = retireReviewHotItem(id) || hotDropped;
  }
  if (hotDropped) taskStore.flush();
  if (stamped) saveTerminalRegistry();
  return { stamped, hotDropped };
}

// Graceful-exit timing. The hard cap stays REF'D: the Slack pacer's waits are
// unref'd, so with every socket closed the event loop could otherwise drain
// and exit before the exit chain's final flush runs (well under launchd's
// ExitTimeOut either way). The straggler sweep cuts a peer that has not
// answered its 1012 plus idle/GET connections; in-flight non-GET requests keep
// draining to the cap. terminal-notifier fire/recall children die with
// launchd's process-group reap, so queued ones get a short bounded window.
// SHUTDOWN_CAP_MS (1500) is declared with the plugin host, which bounds each
// plugin's async stop by it.
const SHUTDOWN_STRAGGLER_MS = 250;
const SHUTDOWN_OS_DRAIN_MS = 300;
// Probe seam (probe-shutdown-fast): hold this long after the signal with only
// the fences up (shuttingDown set; input/upgrade/503 refused), before the
// teardown below runs. Never set in production.
const SHUTDOWN_TEST_HOLD_MS = readRow("test.shutdownHoldMs");
let shutdownDroppedInputFrames = 0;

// `options` ({reason, exitCode}) come from the error policy's fatal path
// (errors.js); a signal passes none.
function shutdown(signal, options = {}) {
  // SIGINT and SIGTERM are each registered once, so a second signal reaches
  // here mid-drain: it must not start a second server.close()/exit chain (that
  // close callback fires at once with ERR_SERVER_NOT_RUNNING and would exit
  // before the first chain's drain and final flush).
  if (shuttingDown) return;
  shuttingDown = true;
  const signalAt = Date.now();
  // A restart of this instance booting during the drain waits for the release
  // below; one that finds it still running is refused.
  markInstanceLockReleasing(instanceLock);
  if (SHUTDOWN_TEST_HOLD_MS) {
    setTimeout(() => runShutdown(signal, signalAt, options), SHUTDOWN_TEST_HOLD_MS);
    return;
  }
  runShutdown(signal, signalAt, options);
}

// Every debounced store save, synchronously. Runs in shutdown's first pass AND
// again right before process.exit: work that finishes after the first pass
// (an in-flight request inside the drain, a reconcile or probe verdict, the
// Slack Wake refresh's task sweep) schedules a 0.5-1s debounced save the old
// 2s exit window used to outlive — this fast exit must not drop it.
// The lifecycle's flushes, then the backstop for any debounced saver still
// pending (a store that never registered its flush), each logged.
function flushStoresForExit() {
  lifecycle.flushAll();
  flushPendingSavers(lifecycleLog);
}

// One best-effort teardown step: a throw is logged and swallowed. A stop() that
// threw out of the signal handler would reach the error policy's handler
// mid-shutdown (errors.js), whose hard exit flushes and exits at once — before
// the drain, the straggler sweep, the `[shutdown] exit=` line and the lock
// release could run.
function shutdownStep(label, step) {
  try {
    return step();
  } catch (error) {
    shutdownLog.warn(`[shutdown] ${label} failed:`, error?.message || error);
    return undefined;
  }
}

// `exitCode` is the process's exit status (0 for a signal; the error policy's
// fatal path passes 1 with its `reason`, errors.js). The `[shutdown] exit=`
// line gains ` reason=<code>` only when a reason is set.
function runShutdown(signal, signalAt, { reason, exitCode = 0 } = {}) {
  let exited = false;
  let stragglers = 0;
  let spawnsAborted = 0;
  const exit = (via) => {
    if (exited) return;
    exited = true;
    flushStoresForExit();
    // A create still mid-attach (it outlived the drain) is reaped again; the
    // daemon it was killing may have rewritten its files since.
    try {
      host.abortPendingSpawns();
    } catch {
      /* best effort on the way down */
    }
    // The API-auth counts since the last minute's flush (api-token.js).
    try {
      apiAuth.flush((authLine) => fsSync.writeSync(process.stdout.fd, `${authLine}\n`));
    } catch {
      /* best effort on the way down */
    }
    // Wall-clock `at` so a restart's gap can be measured across processes.
    const line =
      `[shutdown] exit=${via} signal=${signal} at=${Date.now()} elapsedMs=${Date.now() - signalAt}` +
      ` stragglers=${stragglers} spawnsAborted=${spawnsAborted} inputDropped=${shutdownDroppedInputFrames}` +
      `${reason ? ` reason=${reason}` : ""}\n`;
    try {
      fsSync.writeSync(process.stdout.fd, line); // sync: process.exit follows
    } catch {
      process.stdout.write(line);
    }
    // After the final flush: the next instance (waiting on the lock through a
    // kickstart) loads only what this one wrote.
    releaseInstanceLock(instanceLock);
    process.exit(exitCode);
  };
  // Armed first, and every step below is best-effort (shutdownStep or its own
  // try), so a throw in any one of them still ends in a flushed exit: through
  // "closed" when the rest drains, or this cap.
  setTimeout(() => exit("cap"), SHUTDOWN_CAP_MS);

  // Every subsystem's stop, in the lifecycle table's order, the plugins first;
  // the drain below awaits the two that settle asynchronously (each captured
  // once) and every plugin's async onStop (the slack plugin's answer runner and
  // Wake manager among them).
  const stopped = lifecycle.stopAll();
  const pluginsStopped = stopped.get("plugins") ?? [];

  // Announce the restart on every socket: 1012 (Service Restart). Never 1013
  // (terminals.js and pr-review-terminal.js read it as "input not sent") or
  // 4001 (the output backlog close). The stores' {type:"shutdown"} frames above
  // are already queued ahead of these close frames. The reason carries this
  // process's boot id so the browser can tell the dying generation from the
  // next one (public/js/core/server-restart.js); 51 bytes, under the 123 cap.
  // A plugin's WebSocketServers (plugin host) get the same 1012 and straggler
  // terminate.
  const socketServers = [
    terminalWss, notificationWss, workspaceWss, taskWss, eventsWss, ...pluginHost.socketServers(),
  ];
  for (const wss of socketServers) {
    for (const ws of [...(wss?.clients || [])]) {
      try {
        ws.close(1012, `server restart ${BOOT_ID}`);
      } catch {
        /* already closing */
      }
    }
  }
  // End the SSE streams: a plugin's (ctx.streams.sse; plugin host), the slack
  // notifications stream and the requests change stream among them; otherwise
  // exit waits for the straggler sweep. EventSource reconnects natively (retry:).
  for (const res of pluginHost.sseClients()) {
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }
  // Item 10b: a 1012-closed socket's close event fires only after the close
  // handshake, and the boot hold has no socket. Release every demand now so
  // parked parses resume and a drain-awaited mirror read (Reviews, resume,
  // the probe read route) answers inside the drain cap.
  shutdownStep("mirror demands", () => releaseMirrorDemands("shutdown"));

  // A ptyhost create still between spawn and registration would otherwise
  // leave a live shell the next boot re-adopts with no workspace item.
  spawnsAborted = shutdownStep("spawn abort", () => host.abortPendingSpawns()) ?? 0;
  for (const session of terminals.values()) {
    session.detaching = true;
    shutdownStep("pty kill", () => session.ptyProcess?.kill());
  }

  // In-flight non-GET requests keep their connection until they answer (each
  // response gets Connection: close so its socket ends with it); every other
  // connection closes at the straggler sweep.
  for (const res of inflightMutations) {
    if (!res.headersSent) res.setHeader("Connection", "close");
  }
  const serverClosed = new Promise((resolve) => server.close(() => resolve()));
  setTimeout(() => {
    for (const wss of socketServers) {
      for (const ws of [...(wss?.clients || [])]) {
        stragglers += 1;
        try {
          ws.terminate();
        } catch {
          /* already gone */
        }
      }
    }
    if (!inflightMutations.size) {
      server.closeAllConnections();
      return;
    }
    server.closeIdleConnections();
    onInflightMutationsDrained = () => setImmediate(() => server.closeAllConnections());
  }, SHUTDOWN_STRAGGLER_MS);

  const osDrained = Promise.race([
    shutdownStep("os drain", () => notificationStore?.pendingOsOperations()),
    new Promise((resolve) => setTimeout(resolve, SHUTDOWN_OS_DRAIN_MS)),
  ]);
  void Promise.all([
    serverClosed,
    Promise.allSettled([
      ...pluginsStopped, osDrained,
    ]),
  ]).then(() => exit("closed"));
}

process.once("SIGINT", (signal) => shutdown(signal));
process.once("SIGTERM", (signal) => shutdown(signal));
