// terminal-registry.js — the terminals Map + registry serialize/save/read as a
// DI factory (mirrors createNotificationStore / createWorkspaceStore). The write
// is atomic (temp+rename, throws on failure) and the read quarantines a corrupt
// file; both come from ./atomic-json.js, injected so a probe can force a throw.
// Pure token/activity helpers are named exports (defaultTerminalActivity,
// cleanAgentInvocationToken, cleanAgentSignalSpoolKey, cleanTerminalPurpose);
// the fs/timer-touching bodies live inside createTerminalRegistry.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
//
// Two readers (phase 2 increment 2.2a): the boot restore loads through
// state-files.js loadTerminalRegistry (STATE_FILES row "terminals": corrupt
// quarantined under the legacy card key, older backed up, newer written
// through), and agent-activity's durableSignalEpisodeState re-reads the raw
// entries on every /signal through the lightweight readTerminalRegistry (no
// version check, so a newer file is reported once, at boot). Keys this version
// does not know survive a save, at the top level and per entry (registryRaw);
// an entry whose host this version does not know (a foreign entry, phase 4
// increment 4.13) is restored read-only and written back verbatim.
import fsSync from "node:fs";
import path from "node:path";
import { copyToBackups, isPlainObject, loadStateFile, quarantineStateFile, stateFileRow, toFiniteNumber } from "./state-files.js";

// terminals.json's STATE_FILES row: version, newer mode (writeThrough) and the
// corrupt card's legacy key (system:terminal-registry-corrupt).
const STATE_ROW = stateFileRow("terminals");
// The contract that lets a newer version's file be written through: the version
// is never bumped, and a change only ADDS optional keys. A new value of an
// existing key is not additive: this version normalizes it away on its next save
// (`purpose` keeps one by omission), except `host`: an entry with an unknown
// host is foreign and kept whole (restoredHostKind).
const REGISTRY_VERSION = STATE_ROW.version;
// The top-level keys this version writes; any other is written back as read.
const FILE_KEYS = ["version", "terminals"];
// Entry keys never written back from the raw entry. This version owns
// hibernatedAt and its record, hibernation (a wake clears them in memory and
// the serializer then omits them, so a raw copy would bring the hibernation
// back). The aiPendingDone* names are in-memory only, and
// durableSignalEpisodeState reads them as `??` fallbacks of the persisted
// agentDonePending* keys: a raw one would pose as the frontier.
const RAW_ENTRY_OWNED_KEYS = ["hibernatedAt", "hibernation", "aiPendingDoneEpisodeTs", "aiPendingDoneSpoolKey", "aiPendingDoneSpoolMtimeMs"];

function validateRegistry(json) {
  if (!isPlainObject(json)) return "is not an object";
  if (json.terminals !== undefined && !Array.isArray(json.terminals)) return "terminals is not a list";
  return true;
}

// --- pure helpers (no fs / process / timers) ---
export function defaultTerminalActivity(updatedAt = new Date().toISOString()) {
  return {
    state: "idle",
    kind: null,
    command: null,
    updatedAt,
    pulseUntil: null,
  };
}

// A terminal's shell integration (phase 3 increment 3.24; terminalSummary's
// shellIntegration): {shell: the binary's name, state}. Agent status, cwd and
// the hooks live in the generated rc, which only zsh reads (ZDOTDIR), so any
// other shell is "unsupported". zsh is "active" once its rc said ready, live
// (hooksReady; a restored terminal counts as ready) or in a
// ptyhost splice's HISTORY (shellMarkersSeen), else "pending".
export function terminalShellIntegration(session) {
  const shell = typeof session?.shell === "string" ? path.basename(session.shell) : "";
  if (shell !== "zsh") return { shell: shell || null, state: "unsupported" };
  return { shell, state: session.hooksReady || session.shellMarkersSeen ? "active" : "pending" };
}

export function cleanAgentInvocationToken(value) {
  if (typeof value !== "string") return null;
  const token = value.trim();
  return /^rv_[A-Za-z0-9_-]{1,160}$/.test(token) ? token : null;
}

export function cleanAgentSignalSpoolKey(value) {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/.test(key) ? key : null;
}

// A terminal's persisted purpose. Only "review" (a Reviews-page agent session,
// isolated from the agent cards / WAKE hot lane / workspace activity) is
// recognized; anything else, including a missing key, normalizes to null so an
// old or hand-edited registry can never smuggle in an unknown purpose.
export function cleanTerminalPurpose(value) {
  return value === "review" ? "review" : null;
}

// A hibernated terminal's record (5.22, src/server/terminals/hibernation.js):
// {by: "idle" | "user", idleSince: ISO | null, agent: {provider, sessionId} |
// null}, the agent being the one whose resume a wake re-arms. Anything else is
// null (no record: a wake is a plain fresh shell).
export function cleanHibernationRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.by !== "idle" && value.by !== "user") return null;
  const idleSince =
    typeof value.idleSince === "string" && Number.isFinite(Date.parse(value.idleSince)) ? value.idleSince : null;
  const agent = value.agent;
  const cleanAgent =
    agent && typeof agent === "object" && ["claude", "codex", "cursor"].includes(agent.provider) &&
    typeof agent.sessionId === "string" && /^[0-9a-f-]{36}$/i.test(agent.sessionId)
      ? { provider: agent.provider, sessionId: agent.sessionId }
      : null;
  return { by: value.by, idleSince, agent: cleanAgent };
}

// The restore host mapping (phase 4 increment 4.13): "ptyhost" is ptyhost; a
// missing, null or "dtach" host is a legacy dtach entry (read-only while its
// master lives, 4.14, and migrated to ptyhost on proof of death);
// any other value is a newer version's host, "foreign": restored read-only,
// never respawned, killed or closed, and written back verbatim.
export function restoredHostKind(item) {
  const host = isPlainObject(item) ? item.host : undefined;
  if (host === "ptyhost") return "ptyhost";
  if (host === undefined || host === null || host === "dtach") return "legacy";
  return "foreign";
}

// What a viewer, an input, a resize claim and a close of a read-only terminal
// are told (the WS `notice` message, the DELETE route's 409): a foreign one
// (4.13), or a legacy entry whose dtach master still runs (4.14: this version
// no longer hosts dtach). A close of a legacy entry whose liveness is not known
// yet is refused with the pending sentence.
export const READ_ONLY_NOTICE = "This terminal was created by a newer version; it is read-only here";
export const LEGACY_DTACH_NOTICE =
  "This terminal's shell runs in a dtach session from an older version, which this version no longer hosts; it is read-only here";
export const LEGACY_DTACH_PENDING_NOTICE =
  "This terminal is an older version's dtach session that is still being checked; try again in a moment";
export function readOnlyNotice(session) {
  return session?.readOnly === "dtach" ? LEGACY_DTACH_NOTICE : READ_ONLY_NOTICE;
}

// A registry entry as read, kept on the restored session (registryRaw) so a
// save writes back the keys this version does not know. Never sent to the FE.
export function registryRawEntry(item) {
  if (!isPlainObject(item)) return null;
  const raw = { ...item };
  for (const key of RAW_ENTRY_OWNED_KEYS) delete raw[key];
  return raw;
}

export function createTerminalRegistry(opts = {}) {
const {
    registryPath: TERMINAL_REGISTRY_PATH,
    writeAtomicJson,
    quarantineCorruptFile,
    // loadStateFile's backup dir (an older file) and problem sink (corrupt or
    // newer: server.js's state problem reporter turns them into system cards).
    backupDir,
    onStateProblem,
    log = console,
  } = opts;

const terminals = new Map();
// The file's own top level as read at boot, with this version's keys emptied
// (unknown keys keep their values and their place), and its version: a newer
// file is written through at its own version.
let rawTop = {};
let onDiskVersion = REGISTRY_VERSION;
// The dtach migration's backup (4.13): the file's bytes as the boot load read
// them, kept only when an entry is legacy and only until the boot's liveness
// probes settle (releaseDtachBootBytes), copied aside on the first migration of
// this boot (backupBeforeDtachMigration).
let legacyBootBytes = null;
let dtachMigrationBackupTaken = false;

function serializedTerminalSession(session) {
  // A foreign entry (a newer version's host) is written back exactly as read:
  // this version runs nothing in it, so it owns none of its keys.
  if (isPlainObject(session.foreignEntry)) return session.foreignEntry;
  const serialized = {
    id: session.id,
    cwd: session.cwd,
    shell: session.shell,
    createdAt: session.createdAt,
    // Which backend hosts the shell. A registry entry WITHOUT this field is a
    // pre-P5 dtach session: read-only while its master lives (4.14; written
    // back as read) and migrated to ptyhost once the master is proven dead (4.13).
    host: session.host,
    activity: session.activity || defaultTerminalActivity(session.createdAt),
    // Provider session identity + the exact effective launch settings needed
    // after a machine reboot. Raw commands/prompts are never persisted.
    agentResume: session.agentResume || null,
    // Non-secret lifecycle correlation for provider hooks. Persisting the
    // current token lets boot distinguish the same surviving invocation from
    // a different agent command that started while the server was unavailable.
    agentInvocationToken:
      cleanAgentInvocationToken(session.agentInvocationToken) || null,
    // A just-exited provider may leave an unacknowledged outcome WAL behind.
    // Persist only the newest retired invocation (the same strict boundary
    // isJustExitedAgentInvocation trusts in memory), so one more restart does
    // not turn that exact final signal into a foreign/stale delivery.
    agentLastRetiredInvocationToken:
      cleanAgentInvocationToken(
        [...(session.agentRetiredInvocationTokens || [])].at(-1),
      ) || null,
    // Causal boundary for write-ahead outcome hooks. The token orders WALs for
    // one terminal; the key makes an accepted-but-unacknowledged WAL retain the
    // same token after a restart instead of being mistaken for a newer event.
    agentLastSignalEpisodeTs: Number.isFinite(session.agentLastSignalEpisodeTs)
      ? session.agentLastSignalEpisodeTs
      : null,
    agentLastSignalSpoolKey:
      cleanAgentSignalSpoolKey(session.agentLastSignalSpoolKey) || null,
    agentLastSignalSpoolMtimeMs: Number.isFinite(
      session.agentLastSignalSpoolMtimeMs,
    )
      ? session.agentLastSignalSpoolMtimeMs
      : null,
    // A provider Stop is confirmed against the post-repaint footer before it
    // can publish completion. Persist the boundary so a server restart inside
    // that 2.5s fence resumes the confirmation instead of dropping it.
    agentDonePendingAt: Number.isFinite(session.aiPendingDoneAt)
      ? session.aiPendingDoneAt
      : null,
    agentDonePendingEpisodeTs: Number.isFinite(
      session.aiPendingDoneEpisodeTs,
    )
      ? session.aiPendingDoneEpisodeTs
      : null,
    agentDonePendingSpoolKey:
      cleanAgentSignalSpoolKey(session.aiPendingDoneSpoolKey) || null,
    agentDonePendingSpoolMtimeMs: Number.isFinite(
      session.aiPendingDoneSpoolMtimeMs,
    )
      ? session.aiPendingDoneSpoolMtimeMs
      : null,
    // Transcript-disproved task metadata needs a stricter footer + provider
    // confirmation. Its uncorroborated bounded-fallback phase is durable too:
    // a deploy during that wait must resume rather than lose the completion.
    agentDonePendingMode:
      ["stale-background", "stale-background-fallback", "cursor-turn-settle"].includes(
        session.aiPendingDoneMode,
      )
        ? session.aiPendingDoneMode
        : null,
    // The finish/waiting episode (activity.updatedAt ms) the hot lane last surfaced
    // a wake for. Persisted so the post-restart reconcile floor is watermarked: it
    // self-heals a finish the live path missed, but never resurrects a wake the user
    // already cleared while the terminal still sits finished across the restart.
    hotLastFinishTs: Number.isFinite(session.hotLastFinishTs) ? session.hotLastFinishTs : null,
    // The origin of the wait behind a waiting-for-input WAKE item that may
    // still be open ("prompt" = a dialog, "message" = the agent's question).
    // Boot restores "waiting" as idle and keeps the item; this tells the
    // activity machine whether the item is a question (hasOpenQuestion).
    hotWaitOrigin: ["prompt", "message"].includes(session.hotWaitOrigin) ? session.hotWaitOrigin : null,
    // Geometry persists so a restart re-attaches at the real size instead of
    // imposing a default on the running program (dtach unconditionally applies
    // the attaching client's winsize to the hosted pty).
    cols: session.cols,
    rows: session.rows,
    // Exit state persists so a restart doesn't resurrect a terminal whose
    // shell already exited (the pane shows the exit until the user closes it).
    exitedAt: session.exitedAt || null,
    exitCode: session.exitCode ?? null,
    signal: session.signal ?? null,
    // Written only for a Reviews session so every other entry keeps the exact
    // pre-Reviews shape (an older server ignores the key on rollback).
    ...(session.purpose === "review" ? { purpose: "review" } : {}),
    // A hibernated terminal (host.hibernateTerminalSession): daemon ended,
    // history kept, never respawned by a viewer until woken. Written only when
    // set; a server older than Reviews' hibernation reads the entry as an
    // ordinary dead daemon, and one from before 5.22 keeps it down but wakes
    // only a review terminal (docs/operations.md: Restore or close first).
    ...(session.hibernatedAt ? { hibernatedAt: session.hibernatedAt } : {}),
    // Its record (5.22: by idle or user, idle since, the agent a wake resumes),
    // written only beside hibernatedAt.
    ...(session.hibernatedAt && session.hibernation ? { hibernation: session.hibernation } : {}),
    // Its shell was spawned with SCRIPTORIUM_API_TOKEN_HEADER (phase 2 increment
    // 2.13), so its shims send the token. Written only when set (additive):
    // 2.14's old-peer grace covers an entry without it.
    ...(session.tokenEnv === 1 ? { tokenEnv: 1 } : {}),
    // A legacy dtach entry this server migrated to ptyhost (4.13). Written only
    // when set (additive): every post-P5 server reads the entry as ptyhost.
    ...(session.migratedFrom === "dtach" ? { migratedFrom: "dtach" } : {}),
  };
  // A restored entry's keys this version does not know (a newer version's) are
  // written back as read; every key above is this version's.
  const raw = isPlainObject(session.registryRaw) ? session.registryRaw : null;
  if (!raw) return serialized;
  return { ...raw, ...serialized };
}

// Copy terminals.json aside before the first dtach migration of this boot
// (4.13) as backups/terminals.json.v<N>.<ts>, 0600, an identical newest copy
// reused: the bytes the boot load read while the boot probes are pending (the
// restore save has rewritten the file by then), else the file as it is now (a
// view-time migration hours later keeps every terminal created since boot).
// Once per boot; never throws (the migration goes ahead without a copy).
function backupBeforeDtachMigration() {
  if (dtachMigrationBackupTaken) return null;
  dtachMigrationBackupTaken = true;
  const bytes = legacyBootBytes;
  legacyBootBytes = null;
  try {
    const at = copyToBackups(TERMINAL_REGISTRY_PATH, { bytes: bytes ?? undefined, backupDir, version: onDiskVersion });
    log.info?.(`[terminals] backed up ${path.basename(TERMINAL_REGISTRY_PATH)} as backups/${path.basename(at)} before the dtach migration`);
    return at;
  } catch (error) {
    log.warn?.(
      `[terminals] could not back up ${path.basename(TERMINAL_REGISTRY_PATH)} before the dtach migration (${error?.code || error?.message || error}); migrating anyway`,
    );
    return null;
  }
}

// Every boot liveness probe has settled (terminal-host restore): any migration
// they prove has taken its backup, so the boot's bytes are dropped, and a later
// migration's backup reads the file as it is then.
function releaseDtachBootBytes() {
  legacyBootBytes = null;
}

function saveTerminalRegistry() {
  const payload = {
    ...rawTop,
    version: Math.max(onDiskVersion, REGISTRY_VERSION),
    terminals: [...terminals.values()]
      .filter((session) => !session.closed)
      .map(serializedTerminalSession),
  };
  // Atomic temp+rename (throws on failure — the WAL rollback branches at the
  // commitAgentSignalEpisode / scheduleAgentDoneConfirmation call sites rely on
  // the throw). A SIGKILL/power-loss mid-write can no longer truncate the file.
  writeAtomicJson(TERMINAL_REGISTRY_PATH, payload);
}

// Debounced registry save for high-frequency updates (drag-resize streams
// dozens of resize messages per second).
let terminalRegistrySaveTimer = null;

function saveTerminalRegistrySoon() {
  if (terminalRegistrySaveTimer) return;
  terminalRegistrySaveTimer = setTimeout(() => {
    terminalRegistrySaveTimer = null;
    // This save runs from a BARE timer callback. saveTerminalRegistry() rethrows
    // on a write failure (ENOSPC/EPERM/…), and an uncaught throw is fatal under
    // the error policy (src/server/core/errors.js), so an unguarded throw here
    // would restart the whole live server. The 36 SYNCHRONOUS save sites still throw (their WAL
    // rollback branches depend on it) — only this debounced path swallows+logs.
    try {
      saveTerminalRegistry();
    } catch (error) {
      log.error?.("terminal-registry: debounced save failed:", error?.message || error);
    }
  }, 1000);
  terminalRegistrySaveTimer.unref?.();
}

// The boot restore's reader (restoreTerminalSessions, once): the raw entries
// through loadStateFile. A torn/corrupt registry must NOT silently boot to zero
// terminals while every ptyhost daemon keeps running (leak-monitor treats
// live-state-dir daemons as legitimate): the loader preserves the only copy for
// hand recovery (`.corrupt-<ts>`), lights the watchdog pill under the legacy
// card key (system cards never OS-push — docs/agents/notifications.md), and
// the boot proceeds on [] so launchd KeepAlive doesn't crash-loop. A v0/v1 file
// needs no migration step (restore normalizes every field; an entry without a
// host is a pre-P5 dtach session), so it is backed up and read as it is. A newer
// file is written through: its version, top-level keys and entries' unknown
// keys are kept (a newer file that fails validation is quarantined instead).
function loadTerminalRegistry() {
  const loaded = loadStateFile(TERMINAL_REGISTRY_PATH, {
    name: STATE_ROW.name,
    version: REGISTRY_VERSION,
    validate: validateRegistry,
    defaults: () => null,
    backupDir,
    cardKey: STATE_ROW.cardKey,
    newerMode: STATE_ROW.newer,
    log,
    onProblem: onStateProblem,
  });
  const data = loaded.data;
  onDiskVersion = loaded.status === "newer" ? toFiniteNumber(loaded.problem?.version, REGISTRY_VERSION) : REGISTRY_VERSION;
  rawTop = {};
  if (isPlainObject(data)) {
    rawTop = { ...data };
    for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
  }
  const entries = Array.isArray(data?.terminals) ? data.terminals : [];
  // A legacy entry may migrate this boot: keep the bytes as read for its backup
  // (the boot's restore save rewrites the file before any probe resolves).
  legacyBootBytes = null;
  if (entries.some((item) => isPlainObject(item) && restoredHostKind(item) === "legacy")) {
    try {
      legacyBootBytes = fsSync.readFileSync(TERMINAL_REGISTRY_PATH);
    } catch {
      legacyBootBytes = null; // the backup reads the file as it is then
    }
  }
  return entries;
}

// The RUNTIME reader: agent-activity's durableSignalEpisodeState re-reads the
// durable frontier from the file on every /signal and spool replay, so this
// stays a bare parse (no version check, no newer or backup report: those are
// the boot load's, once). A corrupt file is moved aside through the injected
// quarantineCorruptFile and reported under the legacy card key; the quarantine
// renames it, so the other reader hits ENOENT — one card, not two.
function readTerminalRegistry() {
  try {
    const payload = JSON.parse(fsSync.readFileSync(TERMINAL_REGISTRY_PATH, "utf8"));
    return Array.isArray(payload?.terminals) ? payload.terminals : [];
  } catch (error) {
    if (error.code !== "ENOENT") {
      // Never the parse message: it quotes the bytes it choked on.
      const detail = error instanceof SyntaxError ? "is not valid JSON" : `could not be read (${error.code || "error"})`;
      const moved = quarantineCorruptFile(TERMINAL_REGISTRY_PATH);
      const quarantinedTo = typeof moved === "string" ? moved : null;
      const base = path.basename(TERMINAL_REGISTRY_PATH);
      log.warn?.(
        `[state] ${STATE_ROW.name}: ${base} ${detail}; ${quarantinedTo ? `moved aside as ${path.basename(quarantinedTo)}` : "could not be moved aside"}`,
      );
      try {
        onStateProblem?.({
          name: STATE_ROW.name,
          file: TERMINAL_REGISTRY_PATH,
          cardKey: STATE_ROW.cardKey,
          code: "corrupt",
          quarantinedTo,
          detail,
        });
      } catch (reportError) {
        log.warn?.(`[state] ${STATE_ROW.name}: problem reporter failed:`, reportError?.message || reportError);
      }
    }
    return [];
  }
}

// Move terminals.json aside and report it (legacy card key), for a restore whose
// own processing of a parseable entry threw: the restore then writes the entries
// that did restore instead of overwriting the only copy. Never throws.
function quarantineTerminalRegistry(detail) {
  return quarantineStateFile(TERMINAL_REGISTRY_PATH, {
    name: STATE_ROW.name,
    cardKey: STATE_ROW.cardKey,
    log,
    onProblem: onStateProblem,
    detail,
  });
}

function defaultPtyhostSessionFields() {
  return {
    hostLink: null, // live ptyhost connection (null while down/reconnecting)
    hostConnecting: null, // single-flight attach promise
    hostGeneration: 0, // bumped on deliberate detach/close — stale handlers compare
    hostExpectedOffset: 0, // next OUTPUT frame must start exactly here
    hostDecoder: null, // utf8 StringDecoder, fresh per splice
    hostPid: null,
    pendingHostInput: [], // durable input typed while the link is down (flushed at splice)
    pendingHostInputBytes: 0,
    pendingHostResize: null, // latest resize while down — wins over HELLO adoption
    hostVersionBlocked: false, // protocol-mismatch latch (don't churn reconnects)
    hostProtocol: null, // a blocked daemon's HELLO v (5.12); null while not blocked
    hostSuperseded: false, // another server took the daemon (don't fight it)
  };
}

// The ONE default session shape — used by both create and restore. Every key a
// live session ever carries starts here with a safe default, then `overrides`
// (the caller's normalized subset) wins. Consolidates the create literal, the
// restore literal, AND the ad-hoc runtime fields that used to be set implicitly
// (aiExactCapable/aiSignalSeen/…): every read of those uses ||/truthy/
// Number.isFinite, so promoting the implicit `undefined` to these defaults is
// behavior-preserving. dtachRestoreAlive stays `undefined` until a legacy
// entry's liveness probe answers (true/false, or null when inconclusive), and
// cols/rows are normalized AFTER the spread so a caller passes raw values.
function newSession(overrides = {}) {
  const createdAt = overrides.createdAt || new Date().toISOString();
  const session = {
    id: undefined,
    cwd: undefined,
    shell: undefined,
    createdAt,
    exitedAt: null,
    exitCode: null,
    signal: null,
    clients: new Set(),
    cols: 100,
    rows: 28,
    transcriptBytes: 0,
    markerBuffer: "",
    hooksReady: false,
    // The last preexec's {invocationToken, kind}, for the cmd3 behind it, and
    // an rc marker seen in a splice's HISTORY (both memory only).
    shellPreexec: null,
    shellMarkersSeen: false,
    aiSession: null,
    agentResume: null,
    agentResumeClaim: null,
    agentLifecycleGeneration: 0,
    agentInvocationToken: null,
    agentRetiredInvocationTokens: new Set(),
    agentLastSignalEpisodeTs: null,
    agentLastSignalSpoolKey: null,
    agentLastSignalSpoolMtimeMs: null,
    agentBoundGeneration: null,
    agentBoundSessionId: null,
    agentBoundInvocationToken: null,
    agentSessionStartBeforePreexec: false,
    agentRecoveryToken: null,
    agentRecoveryTokenGeneration: null,
    agentBootstrapTimer: null,
    agentBootstrapAttempts: 0,
    agentBootReconcilePromise: null,
    agentRecoveryState: "none",
    agentRecoveryError: null,
    agentRecoveryConfirmed: false,
    // Memory-only bind guard of a Fork window (agent-fork.js): its launch
    // never binds the SOURCE's session id, and a Claude fork binds only the id
    // it was launched with. Cleared when that launch returns to zsh. Never
    // persisted: after a restart the providers' own identity (Claude's PID
    // map, the Codex rollout its pid holds open) is exact.
    agentForkGuard: null,
    aiInputEsc: null,
    aiInputBuffer: "",
    aiInputHistoryRecall: null,
    aiFinishTimer: null,
    aiPendingDone: null,
    aiPendingDoneAt: null,
    aiPendingDoneEpisodeTs: null,
    aiPendingDoneSpoolKey: null,
    aiPendingDoneSpoolMtimeMs: null,
    aiPendingDoneMode: null,
    // Ad-hoc runtime fields, now explicit (formerly set on first write only).
    hotLastFinishTs: null,
    hotWaitOrigin: null,
    aiExactCapable: false,
    aiSignalSeen: false,
    aiRunEvidence: false,
    aiSignalAt: null,
    aiSignalHold: false,
    // Memory-only evidence/prompt stamps (ms) behind the Reviews projection:
    // non-input busy proof, an evidence-backed settle, the last waiting edge,
    // and the shell's preexec/precmd/input order for the resume prompt proof.
    busyEvidenceAt: null,
    idleEvidenceAt: null,
    waitingAt: null,
    // Memory-only state of the prompt-dismissed exit from "waiting"
    // (agent-activity.js applyPromptGoneSample): the open wait's origin,
    // pre-wait state, sighting and opening time, the gone-sample streak and
    // its re-sample timer, the last dialog sighting and when the screen first
    // showed it gone again, and a quietly restored completion's card ts. Never
    // persisted: boot restores "waiting" as idle.
    aiWaitOrigin: null,
    aiPreWait: null,
    aiWaitSighted: false,
    aiWaitOpenedAt: null,
    aiPromptGone: null,
    aiPromptGoneTimer: null,
    aiPromptSeenAt: null,
    aiPromptClearedAt: null,
    aiQuietFinishCardTs: null,
    shellPreexecAt: null,
    shellPrecmdAt: null,
    shellInputAt: null,
    agentNotifyTimer: null,
    screenSampleTimer: null,
    screenSampling: false,
    screenSampleDirty: false,
    // Lazy mirror seeding (item 10, terminal-host.js); runtime-only, never
    // persisted. mirrorSeed: "pending-splice" | "dormant" | "seeded" (a fresh
    // session is seeded; restore sets the real state). The rest is diagnostics.
    mirrorSeed: "seeded",
    mirrorDormantReason: null, // "dead" | "exited" | "blocked" | "boot"
    mirrorSeedTrigger: null, // what seeded it (view/read/respawn/exit/blocked/boot/restore/splice)
    mirrorSeedOrder: 0,
    mirrorPoolOrder: 0, // restore-pool start order (probe ordering)
    mirrorWaited: false, // a viewer ever waited on this session's HISTORY
    spliceTokenWaiter: null, // parse-budget waiter of a pool link held after HISTORY
    freshShellResetPending: false, // dead-daemon reset deferred to the disk seed
    freshShellResetApplied: false, // that reset was fed for the current dead-to-fresh boundary
    hostRespliceStreak: 0,
    activity: defaultTerminalActivity(createdAt),
    purpose: null, // "review" for a Reviews-page session (cleanTerminalPurpose)
    tokenEnv: null, // 1 once its shell was spawned with the API token header env (2.13)
    hibernatedAt: null, // ISO while hibernated (hibernateTerminalSession)
    hibernation: null, // its record while hibernated (cleanHibernationRecord, 5.22)
    hibernating: null, // memory only: a promise while hibernateTerminalSession ends the daemon
    migratedFrom: null, // "dtach" once a legacy entry migrated to ptyhost (persisted, 4.13)
    dtachMigratedAt: null, // ms, memory only: migrated THIS boot (no daemon for the restore pool)
    // A foreign entry (restoredHostKind): readOnly "foreign" refuses input,
    // resize, hibernate and close, and foreignEntry is the entry as read,
    // written back verbatim. A legacy entry whose dtach master runs (4.14):
    // readOnly "dtach" refuses the same, foreignEntry stays null (its host is
    // kept as read). Both null for every other session.
    readOnly: null,
    foreignEntry: null,
    // /api/diagnostics (5.17), runtime-only and never persisted, so a restart
    // restarts every idle clock: lastViewedAt is stamped when a viewer attaches
    // and when the last one detaches (the boot time at restore), lastOutputAt on
    // every chunk of host output (the transcript's mtime at restore).
    lastViewedAt: null,
    lastOutputAt: null,
    // The entry as read at restore, minus the keys this version owns
    // (registryRawEntry): its unknown keys are written back. Never sent to the FE.
    registryRaw: null,
    ptyProcess: null,
    closed: false,
    detaching: false,
    screen: null,
    controller: null, // ws ref; ephemeral — NOT persisted (boot → first connector promotes)
    geometrySeq: 0, // monotonic per boot; informational (probes/logs) — NOT persisted
    host: "ptyhost", // caller supplies the real host ("ptyhost", a legacy "dtach", or the "foreign" sentinel)
    dtachRestoreProbe: null, // a legacy entry's liveness probe (a promise; 4.13)
    dtachRestoreAlive: undefined,
    legacyAttachPending: null, // the shared run of a view waiting on that probe
    ...defaultPtyhostSessionFields(),
    ...overrides,
  };
  // createdAt/activity are derived above from the resolved createdAt; re-pin
  // createdAt in case an override carried `undefined`, and normalize geometry
  // (toFiniteNumber: a restored {"toString": 1} must not throw in the boot).
  session.createdAt = createdAt;
  session.cols = Math.max(2, toFiniteNumber(session.cols, 0) || 100);
  session.rows = Math.max(1, toFiniteNumber(session.rows, 0) || 28);
  return session;
}

// Flush a pending debounced save on the way down. The timer now lives here, so
// the server's shutdown path calls registry.stop() where it used to clear the
// module-level terminalRegistrySaveTimer inline.
function stop() {
  if (terminalRegistrySaveTimer) {
    clearTimeout(terminalRegistrySaveTimer);
    terminalRegistrySaveTimer = null;
    try {
      saveTerminalRegistry();
    } catch {
      /* best effort on the way down */
    }
  }
}

return {
  terminals,
  serializedTerminalSession,
  saveTerminalRegistry,
  saveTerminalRegistrySoon,
  loadTerminalRegistry,
  readTerminalRegistry,
  quarantineTerminalRegistry,
  defaultPtyhostSessionFields,
  newSession,
  backupBeforeDtachMigration,
  releaseDtachBootBytes,
  stop,
};
}
