// agent-recovery.js — the agent-resume claim machinery + provider-resume
// discovery layer. A DI factory (createAgentRecovery) owning the claim maps; its
// recovery -> activity direction is a LATE-BOUND `activity` handle set by
// server.js via setActivity after createAgentActivity exists (no ESM cycle;
// runtime-only). The prelude destructures injected deps into the names they use.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).

import { randomUUID } from "node:crypto";
import { default as fsSync } from "node:fs";
import { default as path } from "node:path";
import { pathToFileURL } from "node:url";
import { claudePidMapMatchesProcessStart, psTreeAgentDetails, PS_TREE_ARGS } from "./agent-process.js";
import { claudeSessionsDir, claudeTranscriptTrustRoot } from "./agent-adapter-claude.js";
import { codexStateDb as resolveCodexStateDb, codexTranscriptRoot } from "./agent-adapter-codex.js";
import { cursorChatRoot } from "./agent-adapter-cursor.js";
import { buildAgentResumeLaunch, normalizeAgentResume } from "./agent-resume.js";
import { isHookCapableAgentKind, classifyAiCommand, cmd3AgentKind } from "./agent-activity-lib.js";
import { cleanAgentInvocationToken } from "./terminal-registry.js";
import { defaultPlatform } from "./platform.js";
import { readRow } from "./config/env.js";
import { createLogger } from "./src/server/core/logger.js";
import { swallow } from "./src/server/core/errors.js";

// This module's log lines (src/server/core/logger.js).
const log = createLogger("agents");

// The timer-driven bootstrap retry's async reads (lsof, ps, phase 4 increment
// 4.12): each child is ended after this long, or when the retry's lifecycle
// moves on (its AbortSignal). The sync readers keep their own bounds.
const AGENT_BOOTSTRAP_READ_TIMEOUT_MS = 5_000;

export function createAgentRecovery(opts = {}) {
  const {
    registry, host, doneConfirmation = {}, constants = {},
    terminalSummary, isShuttingDown = () => false,
    claudeConfigDirForSession = () => undefined,
    // config.js AGENT_RESUME_ASSUME_YOLO (server.js): an unrecorded permission
    // mode resumes in bypass mode only when true, else in ask mode.
    resumeAssumeYolo = false,
  } = opts;
  const { terminals, saveTerminalRegistry } = registry;
  const {
    sessionSocketPath, transcriptPathForId, broadcastTerminalMessage, ptyhostDaemonAlive,
  } = host;
  const { clearPendingAgentDone } = doneConfirmation;
  const { TERMINAL_MARKER_PREFIX, TERMINAL_MARKER_END } = constants;
  // Late-bound recovery -> activity handle, wired by server.js via setActivity
  // after createAgentActivity exists (no import cycle; runtime-only). The moved
  // recovery bodies call these activity fns by their bare names; the thunks resolve
  // through the late-bound handle so the bodies stay byte-faithful.
  let activity = {};
  function setActivity(a) { activity = a || {}; }
  const recordAgentResumeHook = (...a) => activity.recordAgentResumeHook(...a);
  const updateSleepInhibitor = (...a) => activity.updateSleepInhibitor(...a);
  const parseAgentPreexecMarker = (...a) => activity.parseAgentPreexecMarker(...a);
  const parseAgentCmd3Marker = (...a) => activity.parseAgentCmd3Marker(...a);

// One conversation must never be resumed concurrently in two panes: both
// providers append to the same session transcript, and concurrent writers can
// interleave/corrupt it. Claims live for this server process and are released
// when the resumed foreground agent returns to zsh or the terminal closes.
const agentResumeClaims = new Map();

// A freshly-started provider can be in the process table before its
// SessionStart hook or native transcript becomes available. Recovery must stay
// fail-closed during that uncertainty, but treating the first snapshot as a
// permanent failure strands otherwise-independent saved sessions. Share one
// cancellation-aware verifier per provider so a restore wave does not fan out
// ps/lsof polling for every terminal it is reopening.
const agentResumeClaimWaits = new Map();

// The bootstrap retry's async read in flight per session (4.12): its
// AbortController, aborted when the session's agent lifecycle advances.
const bootstrapReads = new WeakMap();

// Memoized full-process-tree snapshot. currentClaudeProviderStatus,
// currentRootAgentResumePayload and seedLiveAgentResumeClaims each shell out to a
// full `ps` (PS_TREE_ARGS). With a large process table (100s of agent/subagent
// procs) one `ps` costs ~60ms, and the activity classifier runs several of them
// SYNCHRONOUSLY in a single pass — once per live agent, per functon — so N agents
// froze the event loop for N×~60ms every activity cycle (the residual ~250ms/2s
// typing stutter). The snapshot is only a read-only socket→pid→provider map; the
// provider STATUS still comes from a fresh pid-map file read afterward, so a
// sub-second-stale tree is correct. Memoize it for a short TTL so every ps call
// in one pass shares a single exec. Stays fully synchronous — the /signal route's
// atomicity vs the pty activity machine forbids an async ps on this path. TTL is
// env-tunable (REPORT_VIEWER_AGENT_PS_TTL_MS; 0 disables the memo, e.g. probes),
// read once at import through its row.
const PS_SNAPSHOT_TTL_MS = readRow("agents.psSnapshotTtlMs");
let psTreeSnapshotCache = { at: -Infinity, output: null };
function processTreeSnapshot() {
  const t = Date.now();
  if (
    psTreeSnapshotCache.output !== null &&
    t - psTreeSnapshotCache.at < PS_SNAPSHOT_TTL_MS
  ) {
    return psTreeSnapshotCache.output;
  }
  // Rethrows on failure so each call site's own catch behaves exactly as before;
  // a throw never poisons the cache (only a successful read is memoized). The
  // platform's psSync is execFileSync underneath (C time and number formats, caps-resolved ps).
  const output = defaultPlatform().processes.psSync(PS_TREE_ARGS, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  psTreeSnapshotCache = { at: t, output };
  return output;
}

function isJustExitedAgentInvocation(session, invocationToken) {
  if (
    !invocationToken ||
    session?.agentInvocationToken ||
    normalizeAgentResume(session?.agentResume)?.foregroundActive !== false
  ) {
    return false;
  }
  const retired = [...(session.agentRetiredInvocationTokens || [])];
  return retired.at(-1) === invocationToken;
}

function agentResumeClaimKey(spec) {
  return spec?.provider && spec?.sessionId
    ? `${spec.provider}:${spec.sessionId}`
    : null;
}

function claimAgentResume(session, spec) {
  const key = agentResumeClaimKey(spec);
  if (!key) return false;
  const owner = agentResumeClaims.get(key);
  if (owner && owner !== session.id) return false;

  const previousKey = session.agentResumeClaim || null;
  if (
    previousKey &&
    previousKey !== key &&
    agentResumeClaims.get(previousKey) === session.id
  ) {
    agentResumeClaims.delete(previousKey);
  }
  agentResumeClaims.set(key, session.id);
  session.agentResumeClaim = key;
  return true;
}

function releaseAgentResumeClaim(session) {
  // Keep the claimed key independently of mutable hook metadata. A malformed
  // or mismatched SessionStart must not strand the old UUID claim merely by
  // replacing session.agentResume before release.
  const key = session.agentResumeClaim || null;
  if (key && agentResumeClaims.get(key) === session.id) {
    agentResumeClaims.delete(key);
  }
  session.agentResumeClaim = null;
}

function advanceAgentLifecycle(session, { preservePendingDone = false } = {}) {
  session.aiInputHistoryRecall = null;
  if (!preservePendingDone) clearPendingAgentDone(session);
  if (session.agentBootstrapTimer) {
    clearTimeout(session.agentBootstrapTimer);
    session.agentBootstrapTimer = null;
  }
  // A retry's async read in flight belongs to the lifecycle ending here: end
  // its lsof/ps child (its result would fail the generation re-check anyway).
  bootstrapReads.get(session)?.abort();
  bootstrapReads.delete(session);
  session.agentBootstrapAttempts = 0;
  const retiredToken = cleanAgentInvocationToken(
    session.agentInvocationToken,
  );
  if (retiredToken) {
    session.agentRetiredInvocationTokens ??= new Set();
    session.agentRetiredInvocationTokens.add(retiredToken);
    while (session.agentRetiredInvocationTokens.size > 8) {
      session.agentRetiredInvocationTokens.delete(
        session.agentRetiredInvocationTokens.values().next().value,
      );
    }
  }
  session.agentLifecycleGeneration =
    (Number(session.agentLifecycleGeneration) || 0) + 1;
  session.agentInvocationToken = null;
  session.agentBoundGeneration = null;
  session.agentBoundSessionId = null;
  session.agentBoundInvocationToken = null;
  session.agentSessionStartBeforePreexec = false;
  session.agentRecoveryToken = null;
  session.agentRecoveryTokenGeneration = null;
}

// A shell preexec is ground truth for foreground lifetime, separate from the
// visual activity state (which intentionally keeps the last provider after a
// completion). A genuinely new provider launch clears the old conversation
// identity; a generated reboot recovery keeps it until SessionStart confirms
// the resumed thread.
function markAgentForegroundStarted(
  session,
  provider,
  {
    preserveIdentity = false,
    preservePendingDone = false,
    invocationToken = null,
  } = {},
) {
  const previous = normalizeAgentResume(session.agentResume);
  const normalizedInvocationToken = cleanAgentInvocationToken(invocationToken);
  const pairedSessionStart =
    session.agentSessionStartBeforePreexec &&
    session.agentBoundGeneration === session.agentLifecycleGeneration &&
    session.agentBoundSessionId &&
    (!normalizedInvocationToken ||
      session.agentBoundInvocationToken === normalizedInvocationToken) &&
    previous?.provider === provider;
  const keepIdentity =
    previous?.provider === provider &&
    (pairedSessionStart ||
      preserveIdentity ||
      session.agentRecoveryState === "launching");
  if (pairedSessionStart) {
    // The HTTP SessionStart hook won the race with the pty's preexec marker;
    // they describe one invocation, so consume the marker without starting a
    // second generation or erasing the identity it just bound.
    session.agentSessionStartBeforePreexec = false;
  } else {
    advanceAgentLifecycle(session, { preservePendingDone });
    session.agentInvocationToken = normalizedInvocationToken;
    if (keepIdentity && previous?.sessionId) {
      session.agentBoundGeneration = session.agentLifecycleGeneration;
      session.agentBoundSessionId = previous.sessionId;
      session.agentBoundInvocationToken = normalizedInvocationToken;
    }
  }
  if (!keepIdentity) releaseAgentResumeClaim(session);
  const now = new Date().toISOString();
  session.agentResume = normalizeAgentResume({
    ...(keepIdentity ? previous : {}),
    version: 1,
    provider,
    foregroundActive: true,
    capturedAt: keepIdentity ? previous?.capturedAt || now : now,
    updatedAt: now,
  });
  saveTerminalRegistry();
}

function markAgentForegroundExited(session, { preservePendingDone = false } = {}) {
  const previous = normalizeAgentResume(session.agentResume);
  if (!previous?.foregroundActive) return;
  advanceAgentLifecycle(session, { preservePendingDone });
  session.agentResume = normalizeAgentResume({
    ...previous,
    foregroundActive: false,
    updatedAt: new Date().toISOString(),
  });
  session.agentRecoveryEnv = null;
  saveTerminalRegistry();
}

function recoveryNotice(provider, errorCode) {
  const label =
    provider === "claude" ? "Claude" : provider === "cursor" ? "Cursor" : "Codex";
  if (errorCode === "missing-session-id") {
    return `${label} was running before the reboot, but its session id was not captured yet; start or resume it manually once.`;
  }
  if (errorCode === "missing-model" || errorCode === "missing-effort") {
    return `${label} session recovery was blocked because the exact ${errorCode.slice("missing-".length)} could not be verified.`;
  }
  if (errorCode === "codex-state-unavailable") {
    return "Codex recovery was blocked because its saved settings database could not be read or its session row did not match.";
  }
  if (errorCode === "codex-state-stale") {
    return "Codex recovery was blocked because its saved settings database is older than its latest transcript settings.";
  }
  if (errorCode === "codex-transcript-settings-unknown") {
    return "Codex recovery was blocked because its latest transcript settings could not be fully read.";
  }
  if (errorCode === "missing-model-provider") {
    return "Codex recovery was blocked because its exact model provider could not be verified.";
  }
  if (errorCode === "unsupported-approval") {
    return 'Codex recovery was blocked because Codex no longer accepts this session\'s "untrusted" approval mode; resume it by hand with on-request or never approvals.';
  }
  if (errorCode === "duplicate-session") {
    return `${label} session recovery is already owned by another terminal.`;
  }
  if (errorCode === "live-session-unresolved") {
    return `${label} recovery was blocked because another live terminal's session identity could not be verified.`;
  }
  return `${label} session recovery could not be started (${errorCode || "invalid settings"}).`;
}

// The successful recovery's one notice (phase 0 increment 0.11): without the
// owner's assumeYolo, an unrecorded permission mode resumes in ask mode.
const ASSUMED_ASK_RESUME_NOTICE =
  "resumed in ask mode: the original permission mode was not recorded";

// The server may accept a viewer before its asynchronous boot rederivation has
// rebuilt process-local claims. Before any recovery launch, synchronously seed
// ownership from already-live host trees so a dormant duplicate cannot race an
// ordinary server restart and resume a UUID that is still running elsewhere.
function seedLiveAgentResumeClaims() {
  const candidates = [...terminals.values()].filter((candidate) => {
    const spec = normalizeAgentResume(candidate.agentResume);
    return (
      !candidate.closed &&
      !candidate.exitedAt &&
      (spec?.foregroundActive ||
        ["codex", "claude", "cursor"].includes(candidate.aiSession?.kind))
    );
  });
  if (!candidates.length) return new Set();
  let output;
  try {
    output = processTreeSnapshot();
  } catch {
    return new Set(["codex", "claude", "cursor"]);
  }
  const details = psTreeAgentDetails(
    output,
    candidates.map((candidate) => sessionSocketPath(candidate)),
  );
  const unresolvedProviders = new Set();
  for (const candidate of candidates) {
    const detail = details.get(sessionSocketPath(candidate));
    if (!detail) continue;

    // A hook-bound claim is already exact for this server incarnation. A
    // restored process has no process-local claim, so verify its provider
    // state synchronously before allowing a dead pane to resume anything.
    let spec = normalizeAgentResume(candidate.agentResume);
    const existingKey = agentResumeClaimKey(spec);
    const alreadyClaimed =
      existingKey && agentResumeClaims.get(existingKey) === candidate.id;
    const bootstrapped =
      alreadyClaimed || bootstrapExistingAgentResume(candidate, detail);
    spec = normalizeAgentResume(candidate.agentResume);
    if (
      (bootstrapped || alreadyClaimed) &&
      spec?.provider === detail.provider &&
      spec.sessionId &&
      claimAgentResume(candidate, spec)
    ) {
      continue;
    }
    unresolvedProviders.add(detail.provider);
  }
  return unresolvedProviders;
}

function waitForLiveAgentResumeClaims(provider) {
  const pending = agentResumeClaimWaits.get(provider);
  if (pending) return pending;

  const run = (async () => {
    const startedAt = Date.now();
    for (;;) {
      if (isShuttingDown()) return false;
      const hasWaitingRecovery = [...terminals.values()].some((session) => {
        const spec = normalizeAgentResume(session.agentResume);
        return (
          !session.closed &&
          !session.exitedAt &&
          session.agentRecoveryState === "waiting" &&
          spec?.provider === provider
        );
      });
      if (!hasWaitingRecovery) return false;
      const unresolvedProviders = seedLiveAgentResumeClaims();
      if (!unresolvedProviders.has(provider)) return true;
      const elapsed = Date.now() - startedAt;
      const delayMs = elapsed < 5_000 ? 250 : elapsed < 30_000 ? 1_000 : 2_000;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
      });
    }
  })();
  agentResumeClaimWaits.set(provider, run);
  const clear = () => {
    if (agentResumeClaimWaits.get(provider) === run) {
      agentResumeClaimWaits.delete(provider);
    }
  };
  void run.then(clear, clear);
  return run;
}

// Called ONLY after backend-specific proof that the old host is gone:
// ptyhost's argv-verified liveness check, or a legacy dtach master's
// proven-dead verdict (the entry then migrates to ptyhost). The returned command is already shell-quoted token-by-token by the
// provider-neutral library. It rides only the new host's environment.
async function armAgentRecoveryForFreshHost(
  session,
  { isCurrent = () => !session.closed && !session.exitedAt && !isShuttingDown() } = {},
) {
  session.agentRecoveryEnv = null;
  const spec = normalizeAgentResume(session.agentResume);
  if (!spec?.foregroundActive) {
    session.agentRecoveryState = "none";
    session.agentRecoveryError = null;
    return true;
  }

  // The pre-claim read goes off the loop (4.12): it decides an early block or
  // the wait for live claims, never a claim, and the claim boundary below
  // re-reads synchronously. A Codex read awaits, so the session is checked
  // again after it, and a spec a hook or marker rewrote meanwhile starts the
  // arm over on the new one.
  const resumeBeforeRead = session.agentResume;
  const codexThreadState =
    spec.provider === "codex"
      ? await readCodexThreadStateAsync(spec.sessionId)
      : null;
  if (spec.provider === "codex") {
    if (!isCurrent()) return false;
    if (session.agentResume !== resumeBeforeRead) {
      return armAgentRecoveryForFreshHost(session, { isCurrent });
    }
  }
  let launch = buildAgentResumeLaunch(spec, {
    codexThreadState,
    assumeYolo: resumeAssumeYolo,
  });
  if (launch.spec) session.agentResume = launch.spec;
  if (!launch.ok) {
    session.agentRecoveryState = "blocked";
    session.agentRecoveryError = launch.errorCode;
    session.agentRecoveryEnv = {
      REPORT_VIEWER_AGENT_RESUME_NOTICE: recoveryNotice(
        spec.provider,
        launch.errorCode,
      ),
    };
    saveTerminalRegistry();
    return true;
  }

  session.agentResume = launch.spec;
  const recoveryProvider = launch.spec.provider;
  while (seedLiveAgentResumeClaims().has(recoveryProvider)) {
    if (session.agentRecoveryState !== "waiting") {
      session.agentRecoveryState = "waiting";
      session.agentRecoveryError = null;
      saveTerminalRegistry();
      broadcastTerminalMessage(session, {
        type: "terminal",
        terminal: terminalSummary(session),
      });
    }
    const verified = await waitForLiveAgentResumeClaims(recoveryProvider);
    if (!isCurrent() || !verified) return false;
  }
  if (!isCurrent()) return false;

  // The wait can span a provider's slow startup/authentication. Re-read Codex's
  // authoritative thread row at the actual claim boundary so a model, effort,
  // permission, cwd, or provider change made during that window cannot ride a
  // stale pre-wait command into the replacement host.
  const currentSpec = normalizeAgentResume(session.agentResume);
  launch = buildAgentResumeLaunch(currentSpec, {
    codexThreadState:
      currentSpec?.provider === "codex"
        ? readCodexThreadState(currentSpec.sessionId)
        : null,
    assumeYolo: resumeAssumeYolo,
  });
  if (launch.spec) session.agentResume = launch.spec;
  if (!launch.ok) {
    session.agentRecoveryState = "blocked";
    session.agentRecoveryError = launch.errorCode;
    session.agentRecoveryEnv = {
      REPORT_VIEWER_AGENT_RESUME_NOTICE: recoveryNotice(
        recoveryProvider,
        launch.errorCode,
      ),
    };
    saveTerminalRegistry();
    return true;
  }
  const launchSpec = launch.spec;
  if (!claimAgentResume(session, launchSpec)) {
    session.agentRecoveryState = "blocked";
    session.agentRecoveryError = "duplicate-session";
    session.agentRecoveryEnv = {
      REPORT_VIEWER_AGENT_RESUME_NOTICE: recoveryNotice(
        launchSpec.provider,
        "duplicate-session",
      ),
    };
    saveTerminalRegistry();
    return true;
  }

  session.agentRecoveryState = "launching";
  session.agentRecoveryError = null;
  session.agentRecoveryConfirmed = false;
  advanceAgentLifecycle(session);
  const invocationToken = `rv_${randomUUID()}`;
  session.agentInvocationToken = invocationToken;
  session.agentRecoveryToken = invocationToken;
  session.agentRecoveryTokenGeneration = session.agentLifecycleGeneration;
  session.agentRecoveryEnv = {
    REPORT_VIEWER_AGENT_RESUME_COMMAND: launch.command,
    REPORT_VIEWER_AGENT_RESUME_CWD: launch.cwd || "",
    REPORT_VIEWER_AGENT_INVOCATION_TOKEN: invocationToken,
    // An unrecorded permission mode resumed in ask mode (settingsSource
    // "assumed-ask"); zshrc.sh prints it before it runs the command.
    ...(launch.assumedMode === "ask"
      ? { REPORT_VIEWER_AGENT_RESUME_NOTICE: ASSUMED_ASK_RESUME_NOTICE }
      : {}),
  };
  session.agentBoundGeneration = session.agentLifecycleGeneration;
  session.agentBoundSessionId = launchSpec.sessionId;
  session.agentBoundInvocationToken = invocationToken;
  session.aiSession = {
    command: `${launchSpec.provider} resume`,
    kind: launchSpec.provider,
    startedAt: new Date().toISOString(),
  };
  saveTerminalRegistry();
  return true;
}

function agentRecoverySpawnEnv(session) {
  return session.agentRecoveryEnv && typeof session.agentRecoveryEnv === "object"
    ? session.agentRecoveryEnv
    : {};
}

// The JSONL turn_context can lag an idle picker change. Codex persists the
// current thread settings in state_5.sqlite, so read that row at every hook and
// again immediately before recovery. agent-resume.js independently validates
// that both the UUID and rollout path match the trusted transcript before it
// accepts any setting. readCodexThreadState (sync: /signal, the claim boundary,
// the Reviews resume) and readCodexThreadStateAsync (only the pre-claim read in
// armAgentRecoveryForFreshHost; 4.12) share the query, the cold-WAL rule and
// the row parser below.
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `sqlite3 [-readonly] -json <args> db sql`, 2 s, through the platform adapter.
const CODEX_THREAD_READ = Object.freeze({
  json: true,
  args: ["-cmd", ".timeout 1000", "-cmd", "PRAGMA query_only=ON;"],
  maxBuffer: 1024 * 1024,
  timeout: 2000,
});

// {db, sql} for a well-formed session id, else null (no SQL is built).
function codexThreadStateQuery(sessionId) {
  const normalizedId =
    typeof sessionId === "string" && CODEX_THREAD_ID.test(sessionId.trim())
      ? sessionId.trim().toLowerCase()
      : null;
  if (!normalizedId) return null;
  // A newer state_N.sqlite beside it is only reported (the boot store probe).
  const db = resolveCodexStateDb();
  const sql = [
    "SELECT id, rollout_path, model_provider, cwd, sandbox_policy,",
    "approval_mode, model, reasoning_effort, updated_at, updated_at_ms,",
    "typeof(id) AS id_type, typeof(rollout_path) AS rollout_path_type,",
    "typeof(model_provider) AS model_provider_type, typeof(cwd) AS cwd_type,",
    "typeof(sandbox_policy) AS sandbox_policy_type,",
    "typeof(approval_mode) AS approval_mode_type,",
    "typeof(model) AS model_type, typeof(reasoning_effort) AS effort_type,",
    "typeof(updated_at) AS updated_at_type,",
    "typeof(updated_at_ms) AS updated_at_ms_type",
    `FROM threads WHERE id = '${normalizedId}' COLLATE BINARY LIMIT 2;`,
  ].join(" ");
  return { db, sql };
}

// A -readonly open that failed on a cold WAL (retry through mode=rw), as
// opposed to a real SQL error (rethrown). sqlite3 3.54+ exits 1 instead of
// 14/8 for the same open; only its message tells a cold WAL apart. The exit
// status is execFileSync's `status`, or async execFile's numeric `code`.
function isCodexColdWalError(error) {
  const status = Number.isInteger(error?.status) ? error.status : error?.code;
  return status === 14 || status === 8 || (status === 1 &&
    /unable to open database|readonly database|attempt to write a readonly/i.test(String(error.stderr ?? "")));
}

// macOS SQLite cannot open a cold WAL database read-only when its sidecars
// are absent (SQLITE_CANTOPEN), or need recovery (SQLITE_READONLY). Let SQLite
// initialize them under its own locks. mode=rw requires an EXISTING database;
// query_only still forbids changes to its SQL data. Never use immutable=1:
// that would ignore committed settings in the WAL.
function codexColdWalUri(db) {
  const database = pathToFileURL(db);
  database.searchParams.set("mode", "rw");
  return database.href;
}

// sqlite3 -json's stdout -> the one verified thread row, or null. Throws on
// unparsable output (the readers' catch answers null).
function parseCodexThreadState(output) {
  const rows = JSON.parse(output || "[]");
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const row = rows[0];
  if (
    row.id_type !== "text" ||
    row.rollout_path_type !== "text" ||
    row.model_provider_type !== "text" ||
    row.cwd_type !== "text" ||
    row.sandbox_policy_type !== "text" ||
    row.approval_mode_type !== "text" ||
    !["text", "null"].includes(row.model_type) ||
    !["text", "null"].includes(row.effort_type) ||
    row.updated_at_type !== "integer" ||
    !["integer", "null"].includes(row.updated_at_ms_type)
  ) {
    return null;
  }
  return {
    id: row.id,
    rolloutPath: row.rollout_path,
    modelProvider: row.model_provider,
    cwd: row.cwd,
    sandboxPolicy: row.sandbox_policy,
    approvalMode: row.approval_mode,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    updatedAt: row.updated_at,
    updatedAtMs: row.updated_at_ms,
  };
}

function readCodexThreadState(sessionId) {
  const query = codexThreadStateQuery(sessionId);
  if (!query) return null;
  try {
    // The platform's sqliteQuerySync runs `sqlite3 [-readonly] -json <args> db
    // sql` (execFileSync underneath, so a failure still carries the CLI's exit
    // `status` and `stderr` for the cold-WAL retry below).
    const read = (database, readonly = false) => defaultPlatform().sqliteQuerySync(
      database,
      query.sql,
      { ...CODEX_THREAD_READ, readonly, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output;
    try {
      output = read(query.db, true);
    } catch (error) {
      if (!isCodexColdWalError(error)) throw error;
      output = read(codexColdWalUri(query.db));
    }
    return parseCodexThreadState(output);
  } catch {
    return null;
  }
}

// The same read off the event loop (platform.sqliteQuery: async execFile, the
// 2 s timeout, `signal` ends the child). Null on any failure, a timeout or an
// abort included. Only the pre-claim read awaits it; never a claim boundary.
async function readCodexThreadStateAsync(sessionId, { signal, timeout = CODEX_THREAD_READ.timeout } = {}) {
  const query = codexThreadStateQuery(sessionId);
  if (!query) return null;
  try {
    const read = (database, readonly = false) => defaultPlatform().sqliteQuery(
      database,
      query.sql,
      { ...CODEX_THREAD_READ, timeout, readonly, ...(signal ? { signal } : {}) },
    );
    let output;
    try {
      output = await read(query.db, true);
    } catch (error) {
      if (!isCodexColdWalError(error) || signal?.aborted) throw error;
      output = await read(codexColdWalUri(query.db));
    }
    return parseCodexThreadState(output);
  } catch {
    return null;
  }
}

function firstJsonlRecords(filePath, maxBytes = 256 * 1024) {
  let fd;
  try {
    fd = fsSync.openSync(filePath, "r");
    const size = fsSync.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    const read = fsSync.readSync(fd, buffer, 0, length, 0);
    const records = [];
    for (const line of buffer.subarray(0, read).toString("utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === "object") records.push(record);
      } catch {
        /* ignore a partial final line in the bounded prefix */
      }
    }
    return records;
  } catch {
    return [];
  } finally {
    if (fd != null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Ptyhost transcripts are daemon-owned RAW output, so they retain the private
// shell lifecycle markers that the live server strips before rendering. Read a
// small tail to reconcile an agent that returned to zsh while the server was
// disconnected. A completed agent's final precmd marker is necessarily near
// the tail; if an active agent emitted more than this bound after preexec, the
// result stays unknown and the process-table pass below decides.
function latestAgentStateFromMarkerText(text) {
  let cursor = 0;
  let state;
  // The last preexec, for the cmd3 behind it (agent-activity-lib.js cmd3AgentKind).
  let preexecSeen = null;
  while (cursor < text.length) {
    const start = text.indexOf(TERMINAL_MARKER_PREFIX, cursor);
    if (start < 0) break;
    const end = text.indexOf(
      TERMINAL_MARKER_END,
      start + TERMINAL_MARKER_PREFIX.length,
    );
    if (end < 0) break;
    const marker = text.slice(start + TERMINAL_MARKER_PREFIX.length, end);
    const preexec = parseAgentPreexecMarker(marker);
    const cmd3 = preexec ? null : parseAgentCmd3Marker(marker);
    if (preexec) {
      const provider = classifyAiCommand(preexec.command);
      preexecSeen = { invocationToken: preexec.invocationToken, kind: provider };
      state = provider
        ? {
            provider,
            invocationToken: preexec.invocationToken,
          }
        : null;
    } else if (cmd3) {
      const provider = cmd3AgentKind(preexecSeen, cmd3);
      preexecSeen = null;
      if (provider) state = { provider, invocationToken: cmd3.invocationToken };
    } else if (marker.startsWith("precmd;")) {
      preexecSeen = null;
      state = null;
    }
    cursor = end + TERMINAL_MARKER_END.length;
  }
  return state;
}

function latestPtyhostTranscriptAgentState(session, maxBytes = 512 * 1024) {
  if (session.host !== "ptyhost") return undefined;
  let fd;
  try {
    fd = fsSync.openSync(transcriptPathForId(session.id), "r");
    const size = fsSync.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    const read = fsSync.readSync(
      fd,
      buffer,
      0,
      length,
      Math.max(0, size - length),
    );
    const text = buffer.subarray(0, read).toString("utf8");
    return latestAgentStateFromMarkerText(text);
  } catch {
    return undefined;
  } finally {
    if (fd != null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Existing agents launched before this deployment never ran our new
// SessionStart hook. Codex's native process keeps its rollout files open, so
// its open files (lsof on macOS, /proc/<pid>/fd on Linux; platform.js) give an
// exact process→rollout association (unlike "newest in cwd", which is
// ambiguous with subagents). Select only a root session_meta.
// discoverCodexResume reads them synchronously (the claim seeding);
// discoverCodexResumeAsync off the loop (the timer-driven bootstrap retry
// only, 4.12); both pick through codexResumeFromOpenFiles.
function discoverCodexResume(session, pid) {
  let openFiles;
  try {
    openFiles = defaultPlatform().processes.openFilesSync(pid);
  } catch {
    return null;
  }
  return codexResumeFromOpenFiles(session, openFiles);
}

async function discoverCodexResumeAsync(session, pid, readOptions = {}) {
  let openFiles;
  try {
    openFiles = await defaultPlatform().processes.openFiles(pid, bootstrapReadOptions(readOptions));
  } catch {
    return null;
  }
  return codexResumeFromOpenFiles(session, openFiles);
}

// execFile's options for one async bootstrap read: the timeout, and the
// retry's AbortSignal when it has one.
function bootstrapReadOptions({ signal, timeout = AGENT_BOOTSTRAP_READ_TIMEOUT_MS } = {}) {
  return { timeout, ...(signal ? { signal } : {}) };
}

// The root rollout among a Codex process's open files, as a bootstrap payload.
function codexResumeFromOpenFiles(session, openFiles) {
  let codexRoot;
  try {
    codexRoot = fsSync.realpathSync(codexTranscriptRoot());
  } catch {
    return null;
  }
  const candidates = [];
  for (const candidate of openFiles) {
    if (!candidate.endsWith(".jsonl")) continue;
    let realPath;
    try {
      realPath = fsSync.realpathSync(candidate);
    } catch {
      continue;
    }
    if (realPath !== codexRoot && !realPath.startsWith(`${codexRoot}${path.sep}`)) {
      continue;
    }
    const meta = firstJsonlRecords(realPath).find(
      (record) => record?.type === "session_meta" && record.payload?.id,
    )?.payload;
    if (!meta) continue;
    const source = meta.source;
    if (
      source &&
      typeof source === "object" &&
      (source.subagent || source.thread_spawn || source.parent_thread_id)
    ) {
      continue;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = fsSync.statSync(realPath).mtimeMs;
    } catch {
      /* use zero */
    }
    candidates.push({
      id: meta.id,
      cwd: meta.cwd,
      transcriptPath: realPath,
      // A TUI `codex fork` rollout's own (first) session_meta names its
      // parent. Codex 0.164 never holds the parent open from the fork's pid,
      // but if one ever did, the live source (appending) would win on mtime.
      forkedFrom:
        typeof meta.forked_from_id === "string"
          ? meta.forked_from_id.trim().toLowerCase()
          : null,
      score: (meta.cwd === session.cwd ? 1e15 : 0) + mtimeMs,
    });
  }
  // A rollout another open candidate was forked from is that fork's history,
  // not this process's conversation (the restart re-seed has no fork guard).
  const forkParents = new Set(candidates.map((candidate) => candidate.forkedFrom).filter(Boolean));
  const ownCandidates = candidates.filter(
    (candidate) => !forkParents.has(String(candidate.id).trim().toLowerCase()),
  );
  ownCandidates.sort((a, b) => b.score - a.score);
  const rootSession = ownCandidates[0];
  if (!rootSession) return null;
  return {
    session_id: rootSession.id,
    transcript_path: rootSession.transcriptPath,
    cwd: rootSession.cwd || session.cwd,
    source: "bootstrap",
  };
}

// Claude publishes a PID→session map of its own. Bind its recorded process
// start to the current PID incarnation before trusting any identity or status
// from it. Shared by restart discovery and the strict stale-Stop confirmation.
// readTrustedClaudePidMap reads the start synchronously (the claim seeding,
// the stale-Stop confirmation, Fork's identity proof);
// readTrustedClaudePidMapAsync off the loop (the timer-driven bootstrap retry
// only, 4.12). Both read the small PID-map file in place and share
// claudePidMapRecord and trustedClaudePidMapRecord.
function readTrustedClaudePidMap(pid, session) {
  const record = claudePidMapRecord(pid, session);
  if (!record) return null;
  try {
    // LC_TIME=C (platform.js), so Date.parse reads it whatever the locale.
    const localStart = defaultPlatform().processes.psSync(
      ["-p", String(pid), "-o", "lstart="],
      { encoding: "utf8" },
    );
    return trustedClaudePidMapRecord(record, localStart);
  } catch {
    return null;
  }
}

async function readTrustedClaudePidMapAsync(pid, session, readOptions = {}) {
  const record = claudePidMapRecord(pid, session);
  if (!record) return null;
  try {
    const localStart = await defaultPlatform().processes.ps(
      ["-p", String(pid), "-o", "lstart="],
      { encoding: "utf8", ...bootstrapReadOptions(readOptions) },
    );
    return trustedClaudePidMapRecord(record, localStart);
  } catch {
    return null;
  }
}

// The PID map Claude wrote for `pid` in the session's assigned profile, when it
// names that pid, a session and a cwd; else null.
function claudePidMapRecord(pid, session) {
  let record;
  try {
    // The account broker owns this lookup, including its durable terminal
    // assignment. Never accept a config path from hook or registry payloads.
    // Undefined means unmanaged; any other unavailable/invalid result denies
    // discovery rather than borrowing the shared account's PID map.
    const sessionsDir = claudeSessionsDir(claudeConfigDirForSession(session));
    if (sessionsDir === null) return null;
    record = JSON.parse(
      fsSync.readFileSync(path.join(sessionsDir, `${pid}.json`), "utf8"),
    );
  } catch {
    return null;
  }
  if (Number(record?.pid) !== Number(pid) || !record.sessionId || !record.cwd) {
    return null;
  }
  return record;
}

// The record bound to this pid incarnation by its `ps -o lstart=` text, with
// processStartedAt; null when the start does not match.
function trustedClaudePidMapRecord(record, lstartOutput) {
  const localStart = String(lstartOutput).trim();
  if (!claudePidMapMatchesProcessStart(record, localStart)) {
    return null;
  }
  const processStartedAt = Date.parse(localStart);
  if (!Number.isFinite(processStartedAt)) return null;
  return { ...record, processStartedAt };
}

// Resolve the canonical root JSONL deterministically from cwd + UUID after the
// PID-map identity check above.
function discoverClaudeResume(session, pid) {
  return claudeResumeFromRecord(readTrustedClaudePidMap(pid, session));
}

async function discoverClaudeResumeAsync(session, pid, readOptions = {}) {
  return claudeResumeFromRecord(await readTrustedClaudePidMapAsync(pid, session, readOptions));
}

// A trusted PID-map record -> its root transcript as a bootstrap payload.
function claudeResumeFromRecord(record) {
  if (!record) return null;
  // Account profiles share history with this canonical root. Only PID maps
  // follow the assigned profile; accepting its projects path here would widen
  // the transcript trust boundary used by hook capture and exact recovery.
  const projectsRoot = claudeTranscriptTrustRoot();
  // `/cd` updates Claude's PID map cwd, but the root transcript remains in the
  // project directory chosen at session creation. UUIDs are globally unique;
  // search only one level below the trusted projects root (never subagents).
  let transcriptPath = null;
  try {
    for (const entry of fsSync.readdirSync(projectsRoot, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(
        projectsRoot,
        entry.name,
        `${record.sessionId}.jsonl`,
      );
      try {
        if (fsSync.statSync(candidate).isFile()) {
          transcriptPath = candidate;
          break;
        }
      } catch {
        /* not this project */
      }
    }
  } catch {
    return null;
  }
  if (!transcriptPath) return null;
  return {
    session_id: record.sessionId,
    transcript_path: transcriptPath,
    cwd: record.cwd,
    source: "bootstrap",
  };
}

function currentClaudeProviderStatus(session) {
  if (!session?.id) return null;
  let output;
  try {
    output = processTreeSnapshot();
  } catch {
    return null;
  }
  const detail = psTreeAgentDetails(output, [sessionSocketPath(session)]).get(
    sessionSocketPath(session),
  );
  if (detail?.provider !== "claude") return null;
  const record = readTrustedClaudePidMap(detail.pid, session);
  const expectedSessionId = normalizeAgentResume(session.agentResume)?.sessionId;
  if (!record || !expectedSessionId || record.sessionId !== expectedSessionId) {
    return null;
  }
  return {
    pid: detail.pid,
    status: typeof record.status === "string" ? record.status.toLowerCase() : null,
    processStartedAt: Number(record.processStartedAt),
    statusUpdatedAt: Number(record.statusUpdatedAt),
  };
}

// A Fork's identity proof (agent-fork.js) for a live Claude source: does the
// pane's foreground Claude still run the session RV has bound? Unlike
// currentClaudeProviderStatus it says WHY not, so an unreadable map (a ps
// failure, a PID map not written yet or from another start) is never mistaken
// for a switched conversation. -> { state: "match" | "mismatch" |
// "no-process" | "other-provider" | "unreadable", detail?, pid?, sessionId? }.
function currentClaudeIdentity(session) {
  if (!session?.id) return { state: "unreadable", detail: "no-terminal" };
  let output;
  try {
    output = processTreeSnapshot();
  } catch {
    return { state: "unreadable", detail: "ps" };
  }
  const socketPath = sessionSocketPath(session);
  const detail = psTreeAgentDetails(output, [socketPath]).get(socketPath);
  if (!detail) return { state: "no-process" };
  if (detail.provider !== "claude") {
    return { state: "other-provider", detail: detail.provider, pid: detail.pid };
  }
  const record = readTrustedClaudePidMap(detail.pid, session);
  if (!record) return { state: "unreadable", detail: "pid-map", pid: detail.pid };
  const expected = normalizeAgentResume(session.agentResume)?.sessionId || null;
  const actual = String(record.sessionId || "").trim().toLowerCase() || null;
  if (!expected) return { state: "unreadable", detail: "no-bound-id", pid: detail.pid };
  return actual === expected
    ? { state: "match", pid: detail.pid, sessionId: actual }
    : { state: "mismatch", pid: detail.pid, sessionId: actual };
}

// Which terminal holds a conversation's recovery claim (agent-fork.js'
// not-owner check), or null.
function agentResumeClaimOwner(spec) {
  const key = agentResumeClaimKey(normalizeAgentResume(spec));
  return key ? agentResumeClaims.get(key) || null : null;
}

function claudeProviderStatusProvesWork(provider) {
  const status = provider?.status;
  // Claude can leave `shell` current while the root picker is idle, including
  // after an old/background shell child survives a reboot. It is useful
  // evidence, but not strong enough by itself to defeat an exact Stop forever;
  // the persisted bounded fallback still gives new screen/provider work time
  // to win. Unknown non-idle states remain fail-safe and count as work.
  return Boolean(status && status !== "idle" && status !== "shell");
}

// Cursor keeps the conversation SQLite open (`~/.cursor/chats/<hash>/<uuid>/store.db`),
// not the optional agent-transcripts JSONL. That open file is the exact
// process→UUID association, the same role Codex's rollout descriptor plays.
// discoverCursorResume is sync (the claim seeding), discoverCursorResumeAsync
// the timer-driven retry's (4.12); both pick through cursorResumeFromOpenFiles.
function discoverCursorResume(session, pid) {
  let openFiles;
  try {
    // lsof -Fn -p <pid> on macOS, /proc/<pid>/fd on Linux.
    openFiles = defaultPlatform().processes.openFilesSync(pid);
  } catch {
    return null;
  }
  return cursorResumeFromOpenFiles(session, openFiles);
}

async function discoverCursorResumeAsync(session, pid, readOptions = {}) {
  let openFiles;
  try {
    openFiles = await defaultPlatform().processes.openFiles(pid, bootstrapReadOptions(readOptions));
  } catch {
    return null;
  }
  return cursorResumeFromOpenFiles(session, openFiles);
}

// The one chat store among a Cursor process's open files, as a bootstrap payload.
function cursorResumeFromOpenFiles(session, openFiles) {
  let chatRoot;
  try {
    chatRoot = fsSync.realpathSync(cursorChatRoot());
  } catch {
    return null;
  }
  const bySessionId = new Map();
  for (let candidate of openFiles) {
    const base = path.basename(candidate);
    if (base === "store.db-wal" || base === "store.db-shm") {
      candidate = path.join(path.dirname(candidate), "store.db");
    }
    if (path.basename(candidate) !== "store.db") continue;
    let realPath;
    try {
      realPath = fsSync.realpathSync(candidate);
    } catch {
      continue;
    }
    if (
      realPath !== chatRoot &&
      !realPath.startsWith(`${chatRoot}${path.sep}`)
    ) {
      continue;
    }
    const sessionId = path.basename(path.dirname(realPath));
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        sessionId,
      )
    ) {
      continue;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = fsSync.statSync(realPath).mtimeMs;
    } catch {
      /* use zero */
    }
    const current = bySessionId.get(sessionId.toLowerCase());
    if (!current || mtimeMs > current.mtimeMs) {
      bySessionId.set(sessionId.toLowerCase(), {
        id: sessionId.toLowerCase(),
        transcriptPath: realPath,
        mtimeMs,
      });
    }
  }
  if (bySessionId.size !== 1) return null;
  const rootSession = [...bySessionId.values()][0];
  let cwd = session.cwd;
  try {
    const meta = JSON.parse(
      fsSync.readFileSync(
        path.join(path.dirname(rootSession.transcriptPath), "meta.json"),
        "utf8",
      ),
    );
    if (typeof meta?.cwd === "string" && path.isAbsolute(meta.cwd)) {
      cwd = meta.cwd;
    }
  } catch {
    /* session cwd is an acceptable fallback */
  }
  return {
    session_id: rootSession.id,
    transcript_path: rootSession.transcriptPath,
    cwd,
    source: "bootstrap",
  };
}

function discoverExistingAgentResume(session, detail) {
  if (!detail?.pid) return null;
  if (detail.provider === "codex") {
    return discoverCodexResume(session, detail.pid);
  }
  if (detail.provider === "claude") {
    return discoverClaudeResume(session, detail.pid);
  }
  if (detail.provider === "cursor") {
    return discoverCursorResume(session, detail.pid);
  }
  return null;
}

// The same discovery off the event loop (4.12): only
// bootstrapExistingAgentResumeAsync, the timer-driven retry's, awaits it.
async function discoverExistingAgentResumeAsync(session, detail, readOptions = {}) {
  if (!detail?.pid) return null;
  if (detail.provider === "codex") {
    return discoverCodexResumeAsync(session, detail.pid, readOptions);
  }
  if (detail.provider === "claude") {
    return discoverClaudeResumeAsync(session, detail.pid, readOptions);
  }
  if (detail.provider === "cursor") {
    return discoverCursorResumeAsync(session, detail.pid, readOptions);
  }
  return null;
}

// Synchronous: seedLiveAgentResumeClaims reads `bootstrapped` on its next
// statement (a Promise would be truthy: a live UUID resumed twice).
function bootstrapExistingAgentResume(session, detail) {
  const payload = discoverExistingAgentResume(session, detail);
  if (!payload) return false;
  return recordAgentResumeHook(session, detail.provider, payload, {
    allowUnscoped: true,
  });
}

// scheduleAgentResumeBootstrap's retry only (a timer, never a claim seed): the
// discovery's lsof/ps run off the loop, then everything the retry checked
// before it is checked again (the terminal still open and not exited, the same
// agent lifecycle, the same foreground provider, no abort) and the hook
// records and claims exactly as bootstrapExistingAgentResume does
// (recordAgentResumeHook -> claimAgentResume), synchronously: no await between
// that re-check and the claim. A hook that bound or rewrote the identity
// during the await (a SessionStart for a new id, within the same generation)
// makes the answer stale: the open files it read may be the old rollout, and
// a "bootstrap" source is trusted to replace a bound id. So the spec and the
// binding must also be unchanged; otherwise this attempt binds nothing and the
// retry reads again.
async function bootstrapExistingAgentResumeAsync(session, detail, expectedGeneration, readOptions = {}) {
  const resumeBeforeRead = session.agentResume;
  const boundGenerationBeforeRead = session.agentBoundGeneration;
  const boundSessionIdBeforeRead = session.agentBoundSessionId;
  const payload = await discoverExistingAgentResumeAsync(session, detail, readOptions);
  if (
    !payload ||
    readOptions.signal?.aborted ||
    session.closed ||
    session.exitedAt ||
    session.agentLifecycleGeneration !== expectedGeneration ||
    detail.provider !== session.aiSession?.kind ||
    session.agentResume !== resumeBeforeRead ||
    session.agentBoundGeneration !== boundGenerationBeforeRead ||
    session.agentBoundSessionId !== boundSessionIdBeforeRead
  ) {
    return false;
  }
  return recordAgentResumeHook(session, detail.provider, payload, {
    allowUnscoped: true,
  });
}

function currentRootAgentResumePayload(session, provider) {
  let output;
  try {
    output = processTreeSnapshot();
  } catch {
    return null;
  }
  const detail = psTreeAgentDetails(
    output,
    [sessionSocketPath(session)],
  ).get(sessionSocketPath(session));
  if (detail?.provider !== provider) return null;
  return discoverExistingAgentResume(session, detail);
}

// SessionStart is normally synchronous, but a provider hook can be disabled or
// lose its one-shot localhost request during a server transition. Backfill the
// still-foreground root process a few times within the same lifecycle. The
// generation fence makes every delayed callback inert after precmd, another
// command, an in-TUI session switch, or recovery launch.
function scheduleAgentResumeBootstrap(
  session,
  expectedGeneration,
  attempt = 0,
) {
  if (
    session.closed ||
    session.exitedAt ||
    session.agentLifecycleGeneration !== expectedGeneration
  ) {
    return;
  }
  // A Codex Fork window keeps looking longer: its rollout opens 1-2s after
  // spawn, but 9-14s when Codex's startup model/account fetch is slow, and a
  // fork fires no SessionStart before its first turn (2026-10-27 smoke).
  const forkGuard = session.agentForkGuard;
  const delays =
    forkGuard?.provider === "codex" && !forkGuard.bound
      ? [250, 750, 1500, 2500, 5000, 10000]
      : [250, 750, 1500];
  if (attempt >= delays.length) return;
  if (session.agentBootstrapTimer) {
    clearTimeout(session.agentBootstrapTimer);
  }
  session.agentBootstrapAttempts = attempt;
  const timer = setTimeout(() => {
    if (session.agentBootstrapTimer === timer) {
      session.agentBootstrapTimer = null;
    }
    if (
      session.closed ||
      session.exitedAt ||
      session.agentLifecycleGeneration !== expectedGeneration
    ) {
      return;
    }
    defaultPlatform().exec(
      "ps",
      PS_TREE_ARGS,
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (
          session.closed ||
          session.exitedAt ||
          session.agentLifecycleGeneration !== expectedGeneration
        ) {
          return;
        }
        const detail = error
          ? null
          : psTreeAgentDetails(stdout, [sessionSocketPath(session)]).get(
              sessionSocketPath(session),
            );
        const retry = () => scheduleAgentResumeBootstrap(
          session,
          expectedGeneration,
          attempt + 1,
        );
        if (detail?.provider !== session.aiSession?.kind) {
          retry();
          return;
        }
        // The discovery's lsof/ps go off the loop (4.12); the claim after it
        // stays synchronous (bootstrapExistingAgentResumeAsync).
        const controller = new AbortController();
        bootstrapReads.get(session)?.abort();
        bootstrapReads.set(session, controller);
        void bootstrapExistingAgentResumeAsync(session, detail, expectedGeneration, {
          signal: controller.signal,
        })
          .catch((bootstrapError) => {
            swallow("agents", bootstrapError, { level: "warn", context: `agent resume bootstrap ${session.id}` });
            return false;
          })
          .then((bound) => {
            if (bootstrapReads.get(session) === controller) bootstrapReads.delete(session);
            if (!bound) retry();
          });
      },
    );
  }, delays[attempt]);
  timer.unref?.();
  session.agentBootstrapTimer = timer;
}

async function restoredTerminalHostSurvived(session) {
  if (session.host === "ptyhost") {
    if (session.hostLink) return true;
    return ptyhostDaemonAlive(session.id);
  }
  // A legacy dtach entry (4.14): its master's liveness verdict. Alive, it is
  // read-only and its agent is not this version's to resume.
  if (session.dtachRestoreAlive === true) return true;
  if (session.dtachRestoreProbe) {
    return (await session.dtachRestoreProbe) === true;
  }
  return false;
}

// After a restart every session restores with aiSession null even when its
// agent is literally still running in its daemon (we never saw that preexec).
// Ground-truth it once from the process table: sessions whose host tree contains
// claude/codex/cursor get aiSession re-armed so output observation, sleep inhibition,
// completion signals, and pre-feature session identity all pick back up.
function rederiveRestoredAgentSessions(sessions) {
  for (const session of sessions) {
    if (!session.agentResume?.foregroundActive) continue;
    const transcriptState = latestPtyhostTranscriptAgentState(session);
    if (transcriptState === null) {
      // A ptyhost transcript can prove the provider reached precmd while the
      // server was down. Preserve an ACKed Stop's durable confirmation marker:
      // it is the only commit record after rv-signal-post deleted its WAL, and
      // resumePersistedAgentDoneConfirmation will consume it after boot proof.
      markAgentForegroundExited(session, {
        preservePendingDone: Number.isFinite(session.aiPendingDoneAt),
      });
      releaseAgentResumeClaim(session);
    } else if (
      transcriptState?.provider &&
      transcriptState.invocationToken &&
      session.agentInvocationToken &&
      transcriptState.invocationToken !== session.agentInvocationToken
    ) {
      // The daemon transcript proves a different foreground command started
      // while the server was away. Invalidate the old UUID immediately; the
      // process-table bootstrap below binds the new provider transcript.
      session.aiSession = {
        command: transcriptState.provider,
        kind: transcriptState.provider,
        startedAt: new Date().toISOString(),
      };
      markAgentForegroundStarted(session, transcriptState.provider, {
        invocationToken: transcriptState.invocationToken,
      });
    }
  }

  // Scan every non-exited host, not just entries whose old activity snapshot
  // happened to retain a provider. The process tree is authoritative and this
  // also backfills pre-feature terminals whose markers never recorded a kind.
  // A foreign terminal (a newer version's host, 4.13) is never re-armed here.
  const candidates = sessions.filter(
    (session) => !session.closed && !session.exitedAt && !session.readOnly,
  );
  if (!candidates.length) return Promise.resolve();
  const lifecycleGenerations = new Map(
    candidates.map((session) => [
      session.id,
      session.agentLifecycleGeneration,
    ]),
  );
  return new Promise((resolve) => {
    defaultPlatform().exec(
      "ps",
      PS_TREE_ARGS,
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        void (async () => {
          try {
            if (error) return;
            const details = psTreeAgentDetails(
              stdout,
              candidates.map((session) => sessionSocketPath(session)),
            );
            for (const session of candidates) {
              // The ps snapshot and its callback are asynchronous. Any marker,
              // hook, recovery arm, or host-exit transition observed meanwhile
              // belongs to a newer lifecycle and must win.
              const expectedGeneration = lifecycleGenerations.get(session.id);
              if (
                session.agentLifecycleGeneration !== expectedGeneration
              ) {
                continue;
              }
              const detail = details.get(sessionSocketPath(session));
              if (!detail) {
                // A surviving shell host with no agent descendant proves that
                // the persisted foreground agent returned to zsh while the
                // server was unavailable. Await the non-invasive host proof;
                // checking only the not-yet-attached client reintroduced the
                // server-down-exit resurrection race.
                const survived = await restoredTerminalHostSurvived(session);
                if (
                  session.agentLifecycleGeneration === expectedGeneration &&
                  survived &&
                  session.agentResume?.foregroundActive
                ) {
                  markAgentForegroundExited(session, {
                    preservePendingDone: Number.isFinite(session.aiPendingDoneAt),
                  });
                  releaseAgentResumeClaim(session);
                }
                continue;
              }
              session.aiSession = {
                command: session.activity.command || detail.provider,
                kind: detail.provider,
                startedAt: session.activity.updatedAt || session.createdAt,
              };
              // The persisted live provider and process-table root provider agree
              // across a server-only restart. Keep the invocation token inherited
              // at preexec so later SessionStart/Stop hooks remain current. Without
              // this, markAgentForegroundStarted retires the persisted token and
              // the surviving host can only settle through the 120s fallback.
              // An untracked/different provider must bootstrap unscoped instead of
              // inheriting an older invocation's authority.
              const persistedResume = normalizeAgentResume(
                session.agentResume,
              );
              const survivingInvocationToken =
                persistedResume?.foregroundActive === true &&
                persistedResume.provider === detail.provider
                  ? session.agentInvocationToken
                  : null;
              markAgentForegroundStarted(session, detail.provider, {
                preserveIdentity: true,
                preservePendingDone: Number.isFinite(session.aiPendingDoneAt),
                invocationToken: survivingInvocationToken,
              });
              // Claude/Codex/Cursor hooks are injected for every shell we spawn,
              // so a rederived hook-capable agent is exact-capable too — these
              // flags aren't persisted, and losing them reverted restored
              // sessions to the 6s quiet heuristic. aiSignalSeen stays false so
              // the fallback self-heal still downgrades if hooks genuinely
              // never fire.
              session.aiExactCapable = isHookCapableAgentKind(detail.provider);
              session.aiSignalSeen = false;
              const discoveredResume = discoverExistingAgentResume(
                session,
                detail,
              );
              const bootstrapped = discoveredResume
                ? recordAgentResumeHook(
                    session,
                    detail.provider,
                    discoveredResume,
                    { allowUnscoped: true },
                  )
                : false;
              if (!bootstrapped) {
                const preserveUnavailableIdentity =
                  discoveredResume == null &&
                  persistedResume?.provider === detail.provider &&
                  persistedResume.sessionId &&
                  persistedResume.transcriptPath &&
                  claimAgentResume(session, persistedResume);
                if (!preserveUnavailableIdentity) {
                  releaseAgentResumeClaim(session);
                }
                const now = new Date().toISOString();
                session.agentResume = normalizeAgentResume({
                  ...(preserveUnavailableIdentity ? persistedResume : {}),
                  version: 1,
                  provider: detail.provider,
                  foregroundActive: true,
                  capturedAt:
                    preserveUnavailableIdentity
                      ? persistedResume.capturedAt || now
                      : now,
                  updatedAt: now,
                });
                session.agentRecoveryState = "blocked";
                session.agentRecoveryError = "live-session-unresolved";
                saveTerminalRegistry();
              }
            }
            updateSleepInhibitor();
          } finally {
            resolve();
          }
        })().catch((reconcileError) => {
          log.warn(
            "Unable to reconcile restored agent sessions:",
            reconcileError.message,
          );
        });
      },
    );
  });
}

return { setActivity, claimAgentResume, agentResumeClaimOwner, currentClaudeIdentity, releaseAgentResumeClaim, advanceAgentLifecycle, markAgentForegroundStarted, markAgentForegroundExited, recoveryNotice, isJustExitedAgentInvocation, seedLiveAgentResumeClaims, waitForLiveAgentResumeClaims, armAgentRecoveryForFreshHost, agentRecoverySpawnEnv, discoverCodexResume, discoverClaudeResume, discoverCursorResume, discoverExistingAgentResume, bootstrapExistingAgentResume, currentClaudeProviderStatus, claudeProviderStatusProvesWork, currentRootAgentResumePayload, readTrustedClaudePidMap, readCodexThreadState, scheduleAgentResumeBootstrap, rederiveRestoredAgentSessions, restoredTerminalHostSurvived, latestAgentStateFromMarkerText,
  // The timer-driven retry's async variants (4.12): never a /signal, claim-seeding or claim-boundary read.
  discoverCodexResumeAsync, discoverClaudeResumeAsync, discoverCursorResumeAsync, discoverExistingAgentResumeAsync, bootstrapExistingAgentResumeAsync, readTrustedClaudePidMapAsync, readCodexThreadStateAsync };
}
