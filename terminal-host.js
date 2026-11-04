// terminal-host.js — the terminal HOST layer: server-authoritative geometry,
// the deliver/broadcast queue, transcript read, the legacy dtach liveness check, ptyhost
// spawn/facade/attach/splice/link-down/exit, close, restore + attach pool,
// sendTerminalKey, waitForAgentBootReconcile, and the shared spawn env. A DI
// factory (createTerminalHost) whose host -> activity/recovery direction is a
// LATE-BOUND `hooks` object set by server.js via setHooks after both factories
// exist — the server-side analogue of the FE's intentional
// workspace<->terminals<->window cycle (runtime-only calls, no ESM import
// cycle): activity/recovery calls go through `hooks.X(`, and
// closeTerminalSession's tail is hooks.onSessionClosed(session).
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
import { randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  PORT,
  INSTANCE_MODE,
  IS_DEFAULT_STATE_DIR,
  TERMINAL_PATH,
  TERMINAL_LOCALE,
  VIEWER_ZDOTDIR,
  VIEWER_BIN_DIR,
  VIEWER_CLAUDE_SETTINGS,
  VIEWER_CURSOR_PLUGIN_DIR,
  REAL_CODEX_PATH,
  REAL_CLAUDE_PATH,
  CLAUDE_SESSION_RUNNER,
  CLAUDE_SESSION_HOOK,
  REAL_AGENT_PATH,
  PTYHOST_BUFFER_BYTES,
  SIGNAL_SPOOL_DIR,
  API_TOKEN_HEADER_PATH,
  PTYHOST_BIN,
  PTYHOST_DIR,
  PTYHOST_SOCK_DIR,
  PTYHOST_HANDSHAKE_IDLE_MS,
  PTYHOST_PENDING_INPUT_BYTES,
  PTYHOST_RESTORE_ATTACH_CONCURRENCY,
  MIRROR_LAZY_SEED,
  MIRROR_SEED_CONCURRENCY,
  MIRROR_DEMAND_HOLD_MS,
  MIRROR_DEMAND_BOOT_HOLD_MS,
  MIRROR_TEST_SEED_THROW_ID,
  SPLICE_TEST_HOLD_ID,
  SPLICE_TEST_HOLD_MS,
  LEGACY_DTACH_SOCKET_DIR,
  TERMINAL_TRANSCRIPT_DIR,
  REPO_ROOT,
  CAPS,
  TRANSCRIPT_TAIL_BYTES,
  PTYHOST_TEST_LEGACY_INPUT_WRITER,
} from "./config.js";
import { readRow } from "./config/env.js";
import { childEnv } from "./config/child-env.js";
import { isExecutableFile } from "./capabilities.js";
import {
  createTerminalScreen,
  terminalScreenParseStats,
  configureScreenDemand,
  screenDemandHeld,
  onScreenDemandIdle,
  screenDemandStats,
  beginBootHold,
  rearmBootHoldCap,
  releaseBootHold,
  releaseAllScreenDemands,
} from "./terminal-screen.js";
import { createMirrorSeedBudget } from "./mirror-seed-budget.js";
import { SOCKET_PATH_TOO_LONG, spawnPtyhostDaemon, openPtyhostLink } from "./ptyhost-client.js";
import { PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION } from "./ptyhost-protocol.js";
import { helloProtocol, hostBlockedInfo, hostProtocolSupported } from "./src/server/terminals/host-protocol.js";
import {
  composeTailReplay,
  normalizeFreshShellReplay,
  FRESH_SHELL_TERMINAL_RESET,
} from "./transcript-lib.js";
import { normalizeAgentResume } from "./agent-resume.js";
import { prepareAgentLaunch, readyAgentLaunch } from "./agent-launch.js";
import {
  LEGACY_DTACH_PENDING_NOTICE,
  cleanAgentInvocationToken,
  cleanAgentSignalSpoolKey,
  cleanHibernationRecord,
  cleanTerminalPurpose,
  defaultTerminalActivity,
  readOnlyNotice,
  registryRawEntry,
  restoredHostKind,
} from "./terminal-registry.js";
import { bootMark, bootMarkOnce } from "./boot-timing.js";
import { defaultPlatform } from "./platform.js";
import { createLogger } from "./src/server/core/logger.js";

// This layer's log lines (src/server/core/logger.js); a line that opens with
// its own tag ("[ptyhost] …", "[hibernate] …", "[test] …") keeps it.
const log = createLogger("terminals");

// TASKS_TEST mirrors server.js's flag (the test.tasks row).
const TASKS_TEST = readRow("test.tasks");
// Probe seam (probe-shutdown-fast): hold a ptyhost create this long between its
// attach and its registration, logging when the hold starts, so a SIGTERM lands
// in the spawn-abort window deterministically. Never set in production.
const CREATE_TEST_HOLD_MS = readRow("test.terminalCreateHoldMs");
// Probe seam (probe-lazy-seed): hold this id's attach after HISTORY, so live
// frames pile into the link's pending buffer. Honored only under TASKS_TEST.
const SPLICE_HOLD_MS = TASKS_TEST ? SPLICE_TEST_HOLD_MS : 0;
// Probe seam (probe-dtach-migrate): hold a legacy dtach liveness probe's result
// this long, so a viewer provably races it. Probe mode only, never production.
const DTACH_PROBE_TEST_DELAY_MS = INSTANCE_MODE === "probe" ? readRow("test.dtachProbeDelayMs") : 0;
// Probe seam (probe-ptyhost-version, 5.12): the protocol version each NEW
// daemon reports in HELLO, passed as its --test-hello-v argv flag. Probe mode
// off the default state dir only: a live spawn never gets the flag, so its
// daemon reports PTYHOST_PROTOCOL_VERSION exactly as before.
const PTYHOST_TEST_HELLO_V = INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR ? readRow("test.ptyhostHelloV") ?? null : null;
// Probe seam (probe-bighistory, 5.21): how long each NEW daemon keeps its
// cached HISTORY frame after its last send, passed as --history-cache-ttl-ms.
// Probe mode off the default state dir only, like the HELLO-v seam: a live
// spawn never gets the flag, so its daemon keeps the 30 s default.
const PTYHOST_TEST_HISTORY_CACHE_TTL_MS =
  INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR ? readRow("test.historyCacheTtlMs") ?? null : null;

// The HELLO versions this server accepts (5.12): MIN..CURRENT, never a literal.
// Additive HELLO capabilities are the evolution path (ptyhost-protocol.js).
const SUPPORTED_HOST_PROTOCOLS = Object.freeze([PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION]);

// A create refused because shutdown began: 503 like the server's restart fence
// (a transient refusal, retried after the restart), not a 500.
function serverRestartingError() {
  return Object.assign(new Error("Server is restarting."), { status: 503 });
}

// The shell an agent launch, and a restored entry with none recorded, runs
// (phase 3 increment 3.24): this boot's zsh (capabilities.js: /bin/zsh on
// darwin, else REPORT_VIEWER_ZSH or PATH), never $SHELL, since the generated rc
// that claims a launch is zsh's. "" when none is executable.
function agentShell() {
  const zsh = CAPS.tool("zsh").path;
  return zsh && isExecutableFile(zsh) ? zsh : "";
}

// The generated rc's OSC 777 markers (server.js TERMINAL_MARKER_PREFIX).
const RC_MARKER_PREFIX = "\x1b]777;rv;";

// No zsh for an agent launch: the Reviews and Fork routes answer 409 zsh-missing.
function zshMissingError() {
  return Object.assign(new Error("zsh is not installed, and agent sessions run in zsh."), {
    status: 409,
    code: "zsh-missing",
  });
}

// A plain terminal's shell: the server's $SHELL (the os.shell row), else zsh,
// else sh.
function userShell() {
  const shell = readRow("os.shell");
  return shell || agentShell() || "/bin/sh";
}

export function createTerminalHost(opts = {}) {
const { registry, existingDirOr, assertPathAllowed, isShuttingDown } = opts;
  const {
    terminals,
    newSession,
    saveTerminalRegistry,
    saveTerminalRegistrySoon,
    loadTerminalRegistry,
    quarantineTerminalRegistry,
  } = registry;
  // Late-bound host -> activity/recovery calls, wired by server.js via setHooks
  // after both factories exist (no import cycle; runtime-only).
  let hooks = {};
  function setHooks(h) {
    hooks = h;
  }
  // Ptyhost creates between spawn and registration (createTerminalSession's
  // awaited attach). The detached daemon outlives the server, and the next
  // boot's rediscoverPtyhostSessions would re-adopt an unregistered one as a
  // hidden terminal no workspace item points at — so shutdown reaps these
  // synchronously (abortPendingSpawns) instead of racing the attach.
  const spawningPtyhostIds = new Set();
  // Bounded background mirror parsing (item 10, mirror-seed-budget.js). The
  // kill switch (LAZY_SEED=0) also unbounds it: pre-item behavior. Item 10b:
  // while a viewer demand holds the mirrors (terminal-screen.js's gate) no new
  // background token is granted; the hold's end pokes the grant loop. A parked
  // mirror queues at most one tail-capped seed plus 16 MiB of live output;
  // past that it parses on (a flood can't grow the server without bound).
  configureScreenDemand({
    holdMs: MIRROR_DEMAND_HOLD_MS,
    parkMaxChars: TRANSCRIPT_TAIL_BYTES + 16 * 1024 * 1024,
  });
  const seedBudget = createMirrorSeedBudget({
    limit: MIRROR_LAZY_SEED ? MIRROR_SEED_CONCURRENCY : 0,
    onSettle: () => maybeMarkSeedChainDrained(),
    held: () => screenDemandHeld(),
  });
  onScreenDemandIdle(() => seedBudget.poke());
  // Seed counters for the boot marks and the probe stats (log/diagnostic only).
  const mirrorStats = {
    order: 0,
    poolOrder: 0,
    seeds: {},
    chars: {},
    backgroundChars: 0,
    droppedQueuedData: 0,
    drainedAtStart: 0,
    maxHeldBytes: 0, // most OUTPUT bytes one link buffered un-started (start() drained them)
    tokenWaitMs: 0,
    seedParsing: 0,
    maxSeedParsing: 0,
    maxSyncMs: 0,
    idleSplices: 0,
    idleChars: 0,
  };
  let restorePoolDrained = false;
  // The pool's drain as a promise, and the boot restore's registry counts
  // (5.14: the retention pass starts after the drain and skips its orphan rule
  // when the restore found the registry short). Never rejects.
  let resolveRestorePoolDrained = () => {};
  const restorePoolDrainedPromise = new Promise((resolve) => {
    resolveRestorePoolDrained = resolve;
  });
  let restoreHealthFacts = null; // {fileEntries, failedEntries, rediscovered}

async function waitForAgentBootReconcile(session) {
  const pending = session.agentBootReconcilePromise;
  if (pending) await pending;
}

// Translate a named client key into the raw bytes to write to the pty. Only
// shift-enter is special-cased today (CSI-u modified Enter).
function sendTerminalKey(session, key) {
  if (session.exitedAt || !session.ptyProcess) return true;
  if (key === "shift-enter") {
    return session.ptyProcess.write("\x1b[13;2u");
  }
  return true;
}

// node-pty's own _sanitizeEnv list.
const TERMINAL_CONFUSING_ENV = ["TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID", "TERMCAP", "COLUMNS", "LINES"];

// A shell's env is config/child-env.js childEnv's `terminal` purpose, handed to
// the ptyhost daemon (which runs its shell in its own env):
// the env as launched minus every app-owned row, credential, REPORT_VIEWER_*/
// SCRIPTORIUM_* name and npm lifecycle residue, plus terminal.passEnv. Everything
// a shell, shim or agent hook needs from us arrives in `overrides`
// (terminalHostEnv below).
function terminalEnv(overrides = {}) {
  const env = childEnv(overrides, { purpose: "terminal" });
  // node-pty drops these only when handed process.env itself, which the ptyhost
  // daemon used to pass: a server started inside tmux/screen must not hand them on.
  for (const name of TERMINAL_CONFUSING_ENV) delete env[name];
  delete env.NO_COLOR;
  env.LANG = env.LANG || TERMINAL_LOCALE;
  env.LC_CTYPE = env.LC_CTYPE || TERMINAL_LOCALE;
  return env;
}

// The host env of a ptyhost spawn (it was once duplicated verbatim across two
// spawn paths and drifted: the spool dir was wired into only one). The caller
// wraps it in terminalEnv(...) and passes its `replayed` flag. The onSpawnEnv hooks
// (hooks.spawnEnv, plugin-core.js; 3.5) land where REPORT_VIEWER_CLAUDE_ACCOUNTS_URL
// sat, so the order is unchanged; a key this env sets itself is dropped.
function terminalHostEnv(session, { replayed } = {}) {
  const head = {
    PATH: TERMINAL_PATH,
    ZDOTDIR: VIEWER_ZDOTDIR,
    REPORT_VIEWER_BIN_DIR: VIEWER_BIN_DIR,
    REPORT_VIEWER_REAL_CODEX: REAL_CODEX_PATH,
    REPORT_VIEWER_REAL_CLAUDE: REAL_CLAUDE_PATH,
    REPORT_VIEWER_REAL_AGENT: REAL_AGENT_PATH,
    REPORT_VIEWER_CLAUDE_SETTINGS: VIEWER_CLAUDE_SETTINGS,
    REPORT_VIEWER_NODE: process.execPath,
    REPORT_VIEWER_CLAUDE_SESSION_RUNNER: CLAUDE_SESSION_RUNNER,
    REPORT_VIEWER_CLAUDE_SESSION_HOOK: CLAUDE_SESSION_HOOK,
  };
  const tail = {
    REPORT_VIEWER_CURSOR_PLUGIN: VIEWER_CURSOR_PLUGIN_DIR,
    // Where the agents' hooks POST their exact turn state (localhost only).
    REPORT_VIEWER_SIGNAL_URL: `http://127.0.0.1:${PORT}/api/terminals/${session.id}/signal`,
    // Without the spool dir the restart-lost hot-wake recovery is inert on the
    // live server.
    REPORT_VIEWER_SIGNAL_SPOOL_DIR: SIGNAL_SPOOL_DIR,
    // The API token header file (api-token.js): the shims pass it to curl as
    // `-H @<file>`. A shell from before 2.13 finds it beside its spool dir.
    SCRIPTORIUM_API_TOKEN_HEADER: API_TOKEN_HEADER_PATH,
    REPORT_VIEWER_REPLAYED: replayed ? "1" : "0",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: TERMINAL_LOCALE,
    LC_CTYPE: TERMINAL_LOCALE,
  };
  return {
    ...head,
    ...hookSpawnEnv(session, (key) => !Object.hasOwn(head, key) && !Object.hasOwn(tail, key)),
    ...tail,
    ...hooks.agentRecoverySpawnEnv(session),
    ...session.initialAgentLaunchEnv,
  };
}

// The onSpawnEnv hooks' merged env (server.js: plugin-core.js spawnEnv), minus
// any key core's own host env sets (logged once per key). A throw reads as none.
const refusedSpawnEnvKeys = new Set();
function hookSpawnEnv(session, allowed) {
  let env;
  try {
    env = hooks.spawnEnv?.(session);
  } catch (error) {
    log.warn("spawn env hooks failed:", error?.message || error);
    return {};
  }
  if (!env || typeof env !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (allowed(key)) {
      out[key] = value;
    } else if (!refusedSpawnEnvKeys.has(key)) {
      refusedSpawnEnvKeys.add(key);
      log.warn(`an onSpawnEnv hook set ${key}, which the host env sets itself: dropped`);
    }
  }
  return out;
}

function transcriptPathForId(id) {
  return path.join(TERMINAL_TRANSCRIPT_DIR, `${id}.log`);
}

// Read the on-disk transcript (the full captured output stream) for replay on
// connect. Returns a tail-capped string, mode-prelude included so the tail
// renders in the terminal state the program is actually in.
function readTerminalTranscript(session) {
  const filePath = transcriptPathForId(session.id);
  try {
    const buffer = fsSync.readFileSync(filePath);
    const { prelude, kept } = composeTailReplay(buffer, TRANSCRIPT_TAIL_BYTES);
    return prelude + kept.toString("utf8");
  } catch (error) {
    if (error.code !== "ENOENT") {
      log.warn(`Unable to read terminal transcript ${session.id}:`, error.message);
    }
    return "";
  }
}

// The replay string for a session's transcript: transcripts are RAW pty bytes
// (the daemon is deliberately dumb), so apply the display normalization, and
// seal with
// a string terminator — the file may end mid-escape-sequence while its daemon
// is down (SIGKILL/reboot), and an unsealed read would swallow everything
// after the seam (kill-switch raw replays have no mirror to save them).
function composeSessionReplay(session) {
  // Old fresh-shell resets disabled input modes but kept the dead process's
  // alternate screen. Upgrade those exact viewer-owned boundaries in memory so
  // already-recorded sessions heal without violating the daemon's sole-writer
  // transcript invariant.
  const transcript = normalizeFreshShellReplay(readTerminalTranscript(session));
  // Any transcript may have a live writer this server never seals on disk: a
  // ptyhost daemon, a newer version's host, or a legacy dtach master (4.14).
  return `${normalizeTerminalOutput(transcript)}\x1b\\`;
}

function removeTerminalTranscript(id) {
  try {
    fsSync.rmSync(transcriptPathForId(id), { force: true });
  } catch (error) {
    log.warn(`Unable to remove terminal transcript ${id}:`, error.message);
  }
}

// A legacy entry's dtach socket, read only by its liveness check (4.14). A
// wrong path would read as ENOENT, "dead", and respawn a second shell over a
// live master.
function dtachSocketForId(id) {
  return path.join(LEGACY_DTACH_SOCKET_DIR, `${id.slice(0, 13)}.sock`);
}

// Ptyhost file layout. The short id slice keeps the socket under the
// ~104-char sun_path limit (same scheme as dtach); the daemon's argv embeds
// these paths, which is load-bearing: ps triage, psTreeAgentSockets matching,
// pkill-by-socket-path teardown, and the probes' pkill backstop all key off
// the unique state-dir paths in the visible command line.
//
// The socket is named in PTYHOST_SOCK_DIR (config.js ptyhostSockDir): the state
// dir's own ptyhost/ when the path fits the 103-byte budget (the owner's live
// path, unchanged), else the /tmp alias whose `ptyhost` symlink points back at
// PTYHOST_DIR (ensureSockAlias). Either way the socket inode, and every other
// file below, stays in PTYHOST_DIR, and the daemon's --transcript and
// --pidfile still name the state dir, so `pkill -f <stateDir>` matches it.
function ptyhostSocketForId(id) {
  return path.join(PTYHOST_SOCK_DIR, `${id.slice(0, 13)}.sock`);
}

// The socket inode's own path (no alias): the unlink fallback for a socket
// whose alias was cleaned out of /tmp. The same path as ptyhostSocketForId in
// the direct form.
function ptyhostSocketInodePath(id) {
  return path.join(PTYHOST_DIR, `${id.slice(0, 13)}.sock`);
}

// Every socket path a daemon for `id` may carry in its argv: the configured
// form, plus the `sock` its own pid record names when that differs. Liveness,
// rediscovery and kill accept either, so a daemon is found by the record it
// wrote itself. A record's path counts only when it is absolute and ends in
// this id's socket name (it is used as a pkill pattern).
function ptyhostSocketForms(id, record = readPtyhostRecord(id)) {
  const forms = [ptyhostSocketForId(id)];
  const recorded = record?.sock;
  if (
    typeof recorded === "string" &&
    path.isAbsolute(recorded) &&
    path.basename(recorded) === `${id.slice(0, 13)}.sock` &&
    !forms.includes(recorded)
  ) {
    forms.push(recorded);
  }
  return forms;
}

// Those forms for a caller outside the host: idle hibernation's ps verdict
// (5.22) finds the daemon by them.
function hostSocketForms(id) {
  return ptyhostSocketForms(id);
}

const PTYHOST_SOCK_ALIAS = PTYHOST_SOCK_DIR !== PTYHOST_DIR;
let sockAliasRefusal = "";

// The alias half of the socket layout (a no-op in the direct form). Run at boot
// (restoreTerminalSessions), before each spawn and before each reconnect, so a
// /tmp cleanup is healed. Creates the alias dir 0700, then lstats it and
// refuses loudly (throws, logged once per reason) unless it is a real directory
// owned by this uid with mode 0700 (the name is predictable, so another user
// may have planted it), then points its `ptyhost` symlink at PTYHOST_DIR.
// Binding through the link puts the socket inode in PTYHOST_DIR; connecting
// through it works where the long direct path gives EINVAL.
function ensureSockAlias() {
  if (!PTYHOST_SOCK_ALIAS) return;
  const aliasDir = path.dirname(PTYHOST_SOCK_DIR);
  const refuse = (reason) => {
    const message = `[ptyhost] refusing socket alias dir ${aliasDir}: ${reason}`;
    if (sockAliasRefusal !== message) log.error(message);
    sockAliasRefusal = message;
    throw new Error(message);
  };
  fsSync.mkdirSync(PTYHOST_DIR, { recursive: true, mode: 0o700 });
  let created = false;
  try {
    fsSync.mkdirSync(aliasDir, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (error.code !== "EEXIST") refuse(error.message);
  }
  if (created) fsSync.chmodSync(aliasDir, 0o700); // mkdir's mode is masked by umask
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const stat = fsSync.lstatSync(aliasDir);
  if (!stat.isDirectory()) refuse("not a real directory");
  if (stat.uid !== uid) refuse(`owned by uid ${stat.uid}, not ${uid}`);
  if ((stat.mode & 0o777) !== 0o700) refuse(`mode ${(stat.mode & 0o777).toString(8)}, not 700`);
  let target = null;
  try {
    target = fsSync.readlinkSync(PTYHOST_SOCK_DIR);
  } catch (error) {
    if (error.code === "EINVAL") refuse(`${PTYHOST_SOCK_DIR} is not a symlink`);
    if (error.code !== "ENOENT") refuse(error.message);
  }
  sockAliasRefusal = "";
  if (target === PTYHOST_DIR) return;
  // Missing (a /tmp cleanup) or stale: swap a fresh link in atomically.
  const tmp = `${PTYHOST_SOCK_DIR}.${process.pid}.tmp`;
  fsSync.rmSync(tmp, { force: true });
  fsSync.symlinkSync(PTYHOST_DIR, tmp);
  fsSync.renameSync(tmp, PTYHOST_SOCK_DIR);
  if (target !== null) log.warn(`[ptyhost] socket alias ${PTYHOST_SOCK_DIR} pointed at ${target}; re-pointed at ${PTYHOST_DIR}`);
}

// The boot check: where sockets are named, how long one is, and which form.
function logPtyhostSockDir() {
  const bytes = Buffer.byteLength(ptyhostSocketForId("x".repeat(13)));
  log.info(`[ptyhost] socket dir ${PTYHOST_SOCK_DIR} (${bytes} bytes; ${PTYHOST_SOCK_ALIAS ? "alias" : "direct"})`);
}

function ptyhostPidPath(id) {
  return path.join(PTYHOST_DIR, `${id}.pid.json`);
}

function ptyhostExitPath(id) {
  return path.join(PTYHOST_DIR, `${id}.exit.json`);
}

function ptyhostLogPath(id) {
  return path.join(PTYHOST_DIR, `${id}.log`);
}

// The socket a session's host process names in its argv (ps attribution).
// A legacy dtach entry keeps its master's socket (4.14): read-only attribution,
// so the boot rederive and the resume-claim seed still see an agent running in
// a live master (never marked exited, its provider session never resumed
// twice), exactly as 4.13 did.
function sessionSocketPath(session) {
  return session.host === "dtach" ? dtachSocketForId(session.id) : ptyhostSocketForId(session.id);
}

function readPtyhostExitRecord(id) {
  try {
    const record = JSON.parse(fsSync.readFileSync(ptyhostExitPath(id), "utf8"));
    return record && typeof record === "object" ? record : null;
  } catch {
    return null;
  }
}

// The daemon's own pid record ({v, pid, shellPid, startedAt, sock}), or null.
function readPtyhostRecord(id) {
  try {
    const record = JSON.parse(fsSync.readFileSync(ptyhostPidPath(id), "utf8"));
    return record && typeof record === "object" ? record : null;
  } catch {
    return null;
  }
}

function readPtyhostPid(id) {
  return Number(readPtyhostRecord(id)?.pid) || 0;
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Synchronous and conservative: true only for an exit record or a recorded pid
// that is gone. A live pid (possibly recycled) is NOT dead-certain: the async
// argv check decides. The restore pool ranks by it; retention (5.14) reads it.
function ptyhostDeadCertain(id) {
  return Boolean(readPtyhostExitRecord(id)) || !processAlive(readPtyhostPid(id));
}

// What src/server/terminals/retention.js reads (phase 5 increment 5.14), all synchronous:
// the creates in flight, the dead-certain verdict, whether the recorded pid
// runs, and the boot restore's registry counts (null before the restore).
const retentionFacts = Object.freeze({
  spawningIds: () => [...spawningPtyhostIds],
  deadCertain: (id) => ptyhostDeadCertain(id),
  pidAlive: (id) => processAlive(readPtyhostPid(id)),
  restoreHealth: () => restoreHealthFacts,
});

// Resolves once the boot restore pool has drained and no viewer demand holds
// the mirrors (item 10b's boot hold included). Never rejects.
function whenRestoreSettled() {
  return restorePoolDrainedPromise.then(() => {
    if (!screenDemandHeld()) return undefined;
    return new Promise((resolve) => {
      const off = onScreenDemandIdle(() => {
        off();
        resolve();
      });
    });
  });
}

// Liveness must be argv-verified: a recycled pid would otherwise wedge the
// reconnect loop forever against a process that isn't our daemon.
function ptyhostDaemonAlive(id) {
  const record = readPtyhostRecord(id);
  const pid = Number(record?.pid) || 0;
  if (!processAlive(pid)) return Promise.resolve(false);
  const sockPaths = ptyhostSocketForms(id, record);
  return new Promise((resolve) => {
    // Through the platform adapter: ps with C time/number formats, counted.
    defaultPlatform().exec("ps", ["-p", String(pid), "-o", "command="], (error, stdout) => {
      // kill(0) already proved the pid exists, so a ps FAILURE here is a
      // transient exec problem, not evidence of death — err on "alive"
      // (the connect attempt decides) rather than crash-marking a live
      // session. Only an argv MISMATCH (recycled pid) means dead.
      resolve(error ? true : sockPaths.some((sockPath) => String(stdout).includes(sockPath)));
    });
  });
}

// pkill -f takes an extended regular expression: each path escaped, joined as
// alternatives, so one pattern matches any of them literally.
function argvPathPattern(paths) {
  return paths.map((value) => String(value).replace(/[\\.^$|?*+()[\]{}]/g, "\\$&")).join("|");
}

// End a ptyhost daemon for good. Match by the unique socket path in its argv:
// never signal a possibly-recycled raw pid. Every socket form goes in ONE pkill
// (4.12): each call scans the whole process table (~25-40 ms, past 100 ms under
// load), so a record whose socket moved (two forms) cost 60-80 ms as two calls. This synchronous kill
// is the create's (its stale-id kill precedes the spawn; its failure path) and
// shutdown's (abortPendingSpawns: the signal must be out before the exit);
// closeTerminalSession uses killPtyhostDaemonForClose, off the loop.
function killPtyhostDaemon(id) {
  try {
    execFileSync("pkill", ["-f", argvPathPattern(ptyhostSocketForms(id))]);
  } catch {
    /* nothing matched — daemon already gone */
  }
  removePtyhostFiles(id);
}

// The close's kill (4.12): the same one pkill, off the loop, and what the close
// relied on still holds. The record's forms are read and the pkill spawned
// before the files are unlinked (synchronously: once the close returned, a
// boot's rediscovery never finds this pid file). The pkill runs detached (its
// own process group), so a service exit right after the close cannot take it
// down with the server's job. The promise settles once pkill exited (5 s at
// most), so a caller awaiting the close still sees the signal sent; a daemon
// that ran on until then may have re-created its exit record (its shell ended
// first) or the transcript (a trim), so both are removed again. Neither the
// child nor the cap is unref'd: the close awaits them, and outside a server
// (a probe's host worker) nothing else would keep the loop alive to settle it;
// the server's own exit is an explicit process.exit, which never waits on them.
function killPtyhostDaemonForClose(id) {
  const pattern = argvPathPattern(ptyhostSocketForms(id));
  const signalled = new Promise((resolve) => {
    const cap = setTimeout(resolve, 5000);
    const done = () => {
      clearTimeout(cap);
      resolve();
    };
    try {
      const child = spawn("pkill", ["-f", pattern], { detached: true, stdio: "ignore" });
      child.once("error", done); // no pkill to run: as the sync kill's catch
      child.once("exit", done);
    } catch {
      done();
    }
  });
  removePtyhostFiles(id);
  return signalled.then(() => {
    removePtyhostFiles(id);
    removeTerminalTranscript(id);
  });
}

// Unlink only our own layout (the configured name and the inode itself, the
// same path in the direct form), never a path a record merely names.
function removePtyhostFiles(id) {
  for (const file of [
    ...new Set([ptyhostSocketForId(id), ptyhostSocketInodePath(id)]),
    ptyhostPidPath(id),
    ptyhostExitPath(id),
    ptyhostLogPath(id),
    `${ptyhostLogPath(id)}.old`,
  ]) {
    try {
      fsSync.unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
}

function sendTerminalMessage(ws, message) {
  if (ws.readyState === 1) {
    if (ws.outputFlow) ws.outputFlow.send(message);
    else ws.send(JSON.stringify(message));
  }
}

// Deliver respecting the connect-time snapshot splice: while a client awaits
// its snapshot, EVERY message (data, state, exit) is queued and flushed after
// the snapshot lands, preserving today's ready → data → state → exit order —
// an exit sent ahead of the snapshot would be wiped by the snapshot's reset.
function deliverTerminalMessage(ws, message) {
  if (ws.pendingScreenMessages) {
    ws.pendingScreenMessages.push(message);
    return;
  }
  sendTerminalMessage(ws, message);
}

function broadcastTerminalMessage(session, message) {
  for (const ws of session.clients) {
    deliverTerminalMessage(ws, message);
  }
}

// --- Server-authoritative geometry (P3) ---------------------------------------
// One controller ws per session: its fits drive the pty exactly as before;
// every other viewer follows the broadcast geometry (pinned grid + letterbox
// client-side). `seq` is informational only — stale fits are rejected by ws
// IDENTITY, not serial; never build epoch machinery on it.
function terminalGeometryMessage(session, ws) {
  return {
    type: "geometry",
    cols: session.cols,
    rows: session.rows,
    seq: session.geometrySeq,
    control: ws === session.controller,
    viewers: session.clients.size,
  };
}

// MUST deliver via deliverTerminalMessage: a geometry racing a pending
// connect-snapshot queues behind it (ready → data → … ordering invariant).
// Per-recipient objects: `control` differs per ws.
function broadcastTerminalGeometry(session) {
  for (const ws of session.clients) {
    deliverTerminalMessage(ws, terminalGeometryMessage(session, ws));
  }
}

function applyTerminalGeometry(session, rawCols, rawRows) {
  const cols = Math.max(2, Number(rawCols) || 100);
  const rows = Math.max(1, Number(rawRows) || 28);
  const changed = cols !== session.cols || rows !== session.rows;
  if (changed) {
    session.cols = cols;
    session.rows = rows;
    // Geometry is part of the persisted session: a restart must re-attach
    // at the real size, not a default (debounced — drags stream resizes).
    saveTerminalRegistrySoon();
    session.ptyProcess.resize(cols, rows);
    // The mirror resize rides the write chain: bytes the pty emitted at the
    // OLD geometry (still queued) must parse at the old geometry first.
    session.screen?.resize(cols, rows);
  }
  return changed;
}

function normalizeTerminalOutput(data) {
  return String(data)
    .replace(/\x1b\[[0-9;]*7m%\x1b\[[0-9;]*27m/g, "")
    .replace(/\x1b\[[0-9;]*7m%\x1b\[m/g, "");
}

async function createTerminalSession({
  id: reservedId = "",
  cwd: explicitCwd = "",
  cols = 100,
  rows = 28,
  initialAgentLaunch = null,
  purpose = null,
} = {}) {
  // A workspace passes its own dir as the explicit cwd (validated against the
  // allowed roots) — the project/context binding: a workspace's terminals spawn
  // in its directory. Falls back to $HOME.
  let cwd;
  if (initialAgentLaunch) {
    // An automated review must never silently start in HOME or another repo.
    cwd = assertPathAllowed(explicitCwd);
    if (!explicitCwd || !fsSync.statSync(cwd).isDirectory()) throw new Error("Review checkout is unavailable.");
    cwd = fsSync.realpathSync(cwd);
  } else if (explicitCwd) {
    let resolved = "";
    try {
      resolved = assertPathAllowed(explicitCwd);
    } catch {
      resolved = "";
    }
    cwd = existingDirOr(resolved, os.homedir());
  } else {
    cwd = os.homedir();
  }
  if (isShuttingDown()) throw serverRestartingError();
  const shell = initialAgentLaunch ? agentShell() : userShell();
  if (!shell) throw zshMissingError();
  const id = reservedId || randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("Invalid terminal ID.");
  }
  if (terminals.has(id) || (reservedId && (fsSync.existsSync(transcriptPathForId(id)) || fsSync.existsSync(ptyhostPidPath(id))))) {
    throw new Error("This terminal already exists.");
  }
  const launch = initialAgentLaunch
    ? prepareAgentLaunch({ ...initialAgentLaunch, terminalId: id, cwd })
    : null;
  const createdAt = new Date().toISOString();
  // The full default shape lives in registry.newSession; a fresh terminal only
  // overrides identity/geometry/host (always ptyhost since 4.14).
  // purpose is set before the spawn so the very first activity edge of a
  // Reviews session is already isolated from agent cards and the hot lane.
  const session = newSession({
    id,
    cwd,
    shell,
    createdAt,
    cols,
    rows,
    host: "ptyhost",
    purpose: cleanTerminalPurpose(purpose),
    // Its shell gets SCRIPTORIUM_API_TOKEN_HEADER (terminalHostEnv).
    tokenEnv: 1,
  });
  session.screen = createTerminalScreen({ cols: session.cols, rows: session.rows });
  if (launch) session.initialAgentLaunchEnv = launch.env;

  // Fresh terminal: start with an empty transcript on disk.
  fsSync.mkdirSync(TERMINAL_TRANSCRIPT_DIR, { recursive: true, mode: 0o700 });
  removeTerminalTranscript(id);

  if (session.host === "ptyhost") {
    // A daemon spawn + handshake puts ~200-500ms on this POST (node boot +
    // node-pty load). Deliberate: the route awaits so a terminal is never
    // half-registered — on failure the caller gets the error and nothing
    // lingers.
    killPtyhostDaemon(id); // stale files from a recycled id (paranoia)
    spawningPtyhostIds.add(id);
    try {
      spawnPtyhostForSession(session);
      await attachPtyhost(session, { respawn: false, deadlineMs: 8000 });
      if (CREATE_TEST_HOLD_MS) {
        log.info("[test] terminal create held before registration");
        await new Promise((resolve) => setTimeout(resolve, CREATE_TEST_HOLD_MS));
      }
      // Shutdown began mid-attach and reaped this daemon: never register it.
      if (isShuttingDown()) throw serverRestartingError();
      if (!session.hostLink) {
        throw new Error(session.exitedAt ? "shell exited at spawn" : "ptyhost attach failed");
      }
    } catch (error) {
      spawningPtyhostIds.delete(id);
      killPtyhostDaemon(id);
      removeTerminalTranscript(id);
      throw error;
    }
    spawningPtyhostIds.delete(id);
  } else {
    attachTerminalPty(session, { cols: session.cols, rows: session.rows });
  }

  terminals.set(id, session);
  try {
    saveTerminalRegistry();
    // The rc helper waits for this durable registration before claiming its
    // initial prompt. Reboots restore only trusted agentResume, never this env.
    if (launch) readyAgentLaunch(launch.file);
  } finally {
    delete session.initialAgentLaunchEnv;
  }
  return session;
}

// Server shutdown: reap every ptyhost create still between spawn and
// registration (spawningPtyhostIds). Synchronous and idempotent with the
// create's own catch, which also removes the id; returns how many it reaped.
function abortPendingSpawns() {
  for (const id of spawningPtyhostIds) {
    killPtyhostDaemon(id);
    removeTerminalTranscript(id);
  }
  return spawningPtyhostIds.size;
}

// The (re)attach used by the WS lazy path: a ptyhost session kicks the async
// attach state machine, which respawns a dead daemon over the existing
// transcript (reboot parity) and reports failures by broadcasting an
// exit-shaped notice itself. A legacy dtach entry waits for its liveness
// verdict (attachLegacyAfterProbe).
function attachTerminalPty(session) {
  // A read-only terminal (a newer version's host, 4.13; a live legacy dtach
  // master, 4.14) is never attached or respawned here: its mirror seeds from
  // the transcript on view.
  if (session.readOnly) return session;
  if (session.host === "ptyhost") {
    attachPtyhost(session, { respawn: true }).catch((error) => {
      log.warn(`ptyhost attach failed for ${session.id}:`, error.message);
    });
    return session;
  }
  attachLegacyAfterProbe(session).catch((error) => {
    log.warn(`legacy dtach attach failed for ${session.id}:`, error.message);
    for (const ws of session.clients) {
      deliverTerminalMessage(ws, {
        type: "exit",
        transient: true,
        exitCode: null,
        signal: null,
        exitedAt: new Date().toISOString(),
      });
    }
  });
  return session;
}

// A legacy entry is tri-state until its non-invasive liveness probe resolves.
// Proven dead, it migrates and ONE ptyhost daemon respawns over the same
// transcript; alive, it is read-only (markLegacyDtachReadOnly: this version
// never attaches to or ends a dtach master); unknown is NOT proof of reboot, so
// nothing spawns (no risk of duplicating a still-running agent) and the next
// view probes again. Viewers already waiting share one run.
async function attachLegacyAfterProbe(session) {
  if (session.legacyAttachPending) return session.legacyAttachPending;
  const run = async () => {
    if (!session.dtachRestoreProbe) startDtachLivenessProbe(session, "view");
    const alive = await session.dtachRestoreProbe;
    if (session.closed || session.exitedAt) return session;
    if (alive === null) {
      session.dtachRestoreProbe = null;
      session.dtachRestoreAlive = null;
      throw new Error("dtach liveness probe was inconclusive");
    }
    if (alive === false) {
      // The probe's own callback already re-tagged the session ptyhost (a no-op
      // here once done). attachPtyhost waits for the boot reconcile, arms
      // recovery and puts the fresh-shell reset in place before it spawns.
      migrateDeadDtachSession(session, "view");
      return attachPtyhost(session, { respawn: true });
    }
    return session; // alive: read-only (the probe's callback marked it)
  };
  const promise = run().finally(() => {
    if (session.legacyAttachPending === promise) session.legacyAttachPending = null;
  });
  session.legacyAttachPending = promise;
  return promise;
}

// Probe a legacy session's dtach master (dtachMasterAlive) and record the
// verdict. The callback runs before any awaiter of the probe resumes, so a dead
// master is re-tagged ptyhost (migrateDeadDtachSession) and a live one marked
// read-only exactly once, before anyone acts on the verdict. Never rejects.
function startDtachLivenessProbe(session, why) {
  session.dtachRestoreProbe = dtachMasterAlive(dtachSocketForId(session.id)).then((alive) => {
    session.dtachRestoreAlive = alive;
    if (alive === false) migrateDeadDtachSession(session, why);
    else if (alive === true) markLegacyDtachReadOnly(session, why);
    return alive;
  });
  return session.dtachRestoreProbe;
}

// A legacy entry whose dtach master still runs (4.14): this version no longer
// hosts dtach, so the terminal is read-only, like a foreign one. Nothing
// attaches, spawns, writes its transcript or ends the master; its entry keeps
// host "dtach" (the registry writes it back as read), so a rollback to 4.13
// re-attaches it. A restart after the master ends migrates it. Never throws.
function markLegacyDtachReadOnly(session, why) {
  if (!session || session.closed || session.host !== "dtach" || session.readOnly) return false;
  session.readOnly = "dtach";
  if (session.mirrorSeed === "dormant") session.mirrorDormantReason = "foreign";
  const message = readOnlyNotice(session);
  for (const ws of session.clients) deliverTerminalMessage(ws, { type: "notice", code: "read-only", message });
  log.info(`[terminals] legacy dtach master alive id=${session.id} reason=${why}: read-only (4.14 no longer hosts dtach)`);
  return true;
}

// Migrate a legacy dtach session whose master is proven dead (or that has
// exited) to the ptyhost host (phase 4 increment 4.13). Idempotent: a no-op
// unless the session is still a live-in-memory dtach one. It takes the
// registry's once-per-boot backup, re-tags the session, neutralizes the dead
// process's terminal modes for the fresh shell a viewer will start (the same
// order rules as attachPtyhost's dead branch: an unseeded mirror defers the
// reset to its seed), saves soon and logs one line. Nothing spawns here: the
// respawn waits for a viewer (attachTerminalPty -> attachPtyhost), like any
// dead ptyhost daemon. Never throws (it runs in the probe's callback).
function migrateDeadDtachSession(session, why) {
  if (!session || session.closed || session.host !== "dtach" || session.readOnly) return false;
  try {
    registry.backupBeforeDtachMigration();
    session.host = "ptyhost";
    session.migratedFrom = "dtach";
    session.dtachMigratedAt = Date.now(); // this boot: no daemon to re-adopt
    session.dtachRestoreProbe = null;
    session.dtachRestoreAlive = undefined;
    if (!session.exitedAt) {
      if (session.mirrorSeed === "seeded") {
        if (!session.freshShellResetApplied && session.screen && !session.screen.broken) {
          session.screen.feed(FRESH_SHELL_TERMINAL_RESET);
          session.freshShellResetApplied = true;
          for (const ws of session.clients) refreshViewerSnapshot(session, ws);
        }
      } else {
        session.freshShellResetPending = true;
        if (session.mirrorSeed === "dormant") session.mirrorDormantReason = "dead";
      }
    }
    saveTerminalRegistrySoon();
    log.info(`[terminals] migrated dtach→ptyhost id=${session.id} reason=${why}`);
    return true;
  } catch (error) {
    log.error(`[terminals] dtach migration of ${session.id} failed:`, error?.message || error);
    return false;
  }
}


function spawnPtyhostForSession(session) {
  fsSync.mkdirSync(PTYHOST_DIR, { recursive: true, mode: 0o700 });
  // A new daemon is a new shell, with this version's env (the API token header
  // file): a restored entry from before 2.13 stops being an old peer here.
  session.tokenEnv = 1;
  ensureSockAlias(); // throws (logged) on a refused alias: the create fails loudly
  fsSync.mkdirSync(TERMINAL_TRANSCRIPT_DIR, { recursive: true, mode: 0o700 });
  let transcriptBytes = 0;
  try {
    transcriptBytes = fsSync.statSync(transcriptPathForId(session.id)).size;
  } catch {
    transcriptBytes = 0;
  }
  // A stale exit record would mask this fresh incarnation (paranoia: the
  // normal flows never reach here with one present).
  try {
    fsSync.unlinkSync(ptyhostExitPath(session.id));
  } catch {
    /* none */
  }
  return spawnPtyhostDaemon({
    nodeBin: process.execPath,
    ptyhostBin: PTYHOST_BIN,
    repoRoot: REPO_ROOT,
    id: session.id,
    sockPath: ptyhostSocketForId(session.id),
    transcriptPath: transcriptPathForId(session.id),
    pidPath: ptyhostPidPath(session.id),
    exitPath: ptyhostExitPath(session.id),
    logPath: ptyhostLogPath(session.id),
    shell: session.shell,
    // cwd only matters when the daemon CREATES the shell; a missing dir would
    // kill it instantly, so fall back to the home dir.
    cwd: existingDirOr(session.cwd, os.homedir()),
    cols: session.cols,
    rows: session.rows,
    tailBytes: TRANSCRIPT_TAIL_BYTES,
    bufferBytes: PTYHOST_BUFFER_BYTES,
    // The daemon's probe seams ride on argv (probe-ptyhost, probe-ptyhost-version, probe-bighistory), never in the env.
    testLegacyInputWriter: PTYHOST_TEST_LEGACY_INPUT_WRITER,
    testHelloV: PTYHOST_TEST_HELLO_V,
    testHistoryCacheTtlMs: PTYHOST_TEST_HISTORY_CACHE_TTL_MS,
    // The shell-env contract (the daemon runs its shell in its own env).
    env: terminalEnv(terminalHostEnv(session, { replayed: transcriptBytes > 0 })),
  });
}

// The facade keeps every existing session.ptyProcess call site (input write,
// resize, kill on close/shutdown, truthiness guards) working unmodified:
// write/resize ride the link when it's up and buffer while it reconnects;
// kill() drops the LINK only — the daemon and its shell live on, which is the
// entire point (shutdown() leaves capture running).
function installPtyhostFacade(session) {
  if (session.ptyProcess?.isPtyhostFacade) return;
  session.detaching = false;
  session.ptyProcess = {
    isPtyhostFacade: true,
    write(data, { ephemeral = false } = {}) {
      // Version-blocked (5.12): this server never links to the daemon again,
      // so nothing is queued for it (the connect handler answers input-refused).
      if (session.hostVersionBlocked) return false;
      const link = session.hostLink;
      if (link && !link.isClosed()) {
        // Daemon code is immutable for the lifetime of its shell. Existing
        // pre-fix daemons do not advertise the yielding fd writer, so suppress
        // hover-only traffic for them during rollout. Buttons, wheel, drag,
        // keys and paste still pass; newly spawned daemons retain coalesced
        // hover behavior through the nonblocking pump.
        if (ephemeral && link.hello?.inputWriter !== "nonblocking-v1") return true;
        link.sendInput(data, { ephemeral });
        return true;
      }
      if (link) session.hostLink = null;
      // Hover-only motion samples describe a moment that has already passed;
      // replaying them after a link outage is wrong and caused the 2026-08-12
      // bidirectional PTY write livelock. Real input remains queued in order.
      if (ephemeral) return true;
      const bytes = Buffer.byteLength(data);
      if (session.pendingHostInputBytes + bytes > PTYHOST_PENDING_INPUT_BYTES) {
        // There is no INPUT acknowledgement in protocol v1, so an unavailable
        // daemon link cannot promise unbounded lossless buffering. Refuse the
        // producer explicitly instead of silently trimming keystrokes/paste or
        // growing server heap forever. The already-buffered prefix remains and
        // will flush on the next valid splice.
        return false;
      }
      session.pendingHostInput.push(data);
      session.pendingHostInputBytes += bytes;
      return true;
    },
    resize(cols, rows) {
      const link = session.hostLink;
      if (link && !link.isClosed()) {
        link.sendResize(cols, rows);
        return;
      }
      if (link) session.hostLink = null;
      session.pendingHostResize = { cols, rows }; // latest wins at splice
    },
    kill() {
      session.hostGeneration += 1; // stale close handlers compare and bail
      const link = session.hostLink;
      session.hostLink = null;
      link?.sendDetach();
      link?.destroy();
    },
  };
}

// Hover-only pointer positions are safe to discard when their route is
// unavailable: a later position supersedes them. Classify again on
// the server (even though the current FE marks mouse motion) so already-open
// tabs from before a deploy cannot refill the reconnect queue with ?1003 hover
// traffic. Ordered mouse buttons/wheel, keys, paste and protocol replies are
// not ephemeral.
function isEphemeralTerminalInput(data) {
  const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
  if (sgr) {
    const code = Number(sgr[1]);
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  if (data.startsWith("\x1b[M") && data.length === 6) {
    const code = data.charCodeAt(3) - 32;
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  return false;
}

function needsPtyhostAttach(session) {
  return !session.hostLink && !session.hostVersionBlocked;
}

// The attach state machine. Single-flighted per session. Each attempt re-runs
// the FULL decision tree (a daemon can die during backoff): exit record →
// mark exited with the real code; daemon dead → respawn fresh over the
// existing transcript (lazy view, reboot parity) / crash-mark (mid-session
// drop: the shell died with its pty master — unrecoverable by construction) /
// stay dormant (boot eager pass); alive → connect, handshake, splice.
async function attachPtyhost(
  session,
  {
    respawn = false,
    crashMarkOnDead = false,
    deadlineMs = 0,
    attemptLimit = 0,
    // Restore pool only ({ priority }): take a background parse token after
    // HISTORY arrives, holding the link un-started until it is granted.
    spliceBudget = null,
  } = {},
) {
  if (session.closed || session.exitedAt || isShuttingDown()) return;
  if (session.hostVersionBlocked || session.hostLink) return;
  // Hibernated: down until wakeTerminalSession clears the mark (this also
  // stops a respawn chained behind an attach that was in flight).
  if (session.hibernatedAt) return;
  // Read-only (a newer version's host, 4.13; a live legacy dtach master, 4.14):
  // never spawned or attached here.
  if (session.readOnly) return;
  if (session.hostConnecting) {
    if (!respawn) return session.hostConnecting;
    // The in-flight attach may be a conservative (no-respawn) pass that
    // settles dormant — e.g. the boot pass racing a viewer connect. Chain a
    // respawn-capable retry behind it; it no-ops if the first one spliced.
    const pending = session.hostConnecting;
    const retry = () =>
      attachPtyhost(session, {
        respawn,
        crashMarkOnDead,
        deadlineMs,
        attemptLimit,
      });
    return pending.then(retry, retry);
  }
  installPtyhostFacade(session);
  session.hostSuperseded = false; // an explicit attach may steal back
  const generation = session.hostGeneration;

  const run = async () => {
    const deadline = deadlineMs ? Date.now() + deadlineMs : 0;
    let attempt = 0;
    let spawnedFresh = false;
    let spawnGrace = 0; // freshly spawned daemons get a bind window
    for (;;) {
      if (session.closed || session.exitedAt || isShuttingDown()) return;
      if (generation !== session.hostGeneration) return;
      const record = readPtyhostExitRecord(session.id);
      if (record) {
        markPtyhostExited(session, record);
        return;
      }
      const alive = await ptyhostDaemonAlive(session.id);
      if (
        session.closed ||
        session.exitedAt ||
        generation !== session.hostGeneration ||
        isShuttingDown()
      ) {
        return;
      }
      if (!alive && !spawnedFresh && !deadline) {
        // (With a deadline, the CALLER just spawned the daemon — its pidfile
        // may lag the socket bind, so fall through and let the connect
        // attempt be the probe.)
        if (crashMarkOnDead) {
          log.error(
            `ptyhost for ${session.id} died mid-session without an exit record — see ${ptyhostLogPath(session.id)}`,
          );
          markPtyhostExited(session, {
            exitCode: null,
            signal: null,
            exitedAt: new Date().toISOString(),
          });
          return;
        }
        // The daemon is dead and a FRESH shell is coming (the lazy view path
        // respawns, or the spawn below does), so no live process owns the DEC
        // terminal modes the mirror replayed from the transcript — neutralize
        // them NOW, before a snapshot can arm mouse/focus reporting or strand
        // the fresh shell on the no-scrollback alternate buffer (the rc's
        // REPLAYED branch writes the durable copy into that shell's output; a
        // live daemon discovered later re-seeds the mirror from HISTORY
        // regardless). Deliberately
        // NOT on the crashMarkOnDead path above: that marks the session
        // exited, and markPtyhostExited's re-seed would wipe the feed anyway.
        //
        // The reset must land AFTER the transcript: an unseeded mirror's
        // RIS-prefixed disk seed wipes anything fed before it. So a
        // pending-splice or dormant mirror defers it to its seed
        // (seedMirrorNow), which feeds it right after the RIS. With respawn
        // (a viewer waiting, or a dormant mirror the connect did not promote)
        // the seed, the reset and the waiters' release happen NOW, before the
        // spawn: the reset must never follow the new incarnation's HISTORY,
        // where zle may already own ?2004h (2026-06-10 replay-modes class). Without respawn
        // the mirror stays dormant(dead), reset pending, until a viewer or a
        // decision read seeds it. An already seeded mirror (a connect
        // promotion or a decision read applied the reset) is fed only once.
        if (session.mirrorSeed !== "seeded") {
          session.freshShellResetPending = true;
          if (respawn) seedMirrorNow(session, "respawn"); // seed + reset + release BEFORE the spawn
          else settlePendingMirror(session, "view", "dead");
        } else if (!session.freshShellResetApplied) {
          session.screen?.feed(FRESH_SHELL_TERMINAL_RESET);
          session.freshShellResetApplied = true;
        }
        if (!respawn) return; // dormant: the lazy view path respawns later
        await waitForAgentBootReconcile(session);
        if (
          session.closed ||
          session.exitedAt ||
          generation !== session.hostGeneration ||
          isShuttingDown()
        ) {
          return;
        }
        const shouldSpawn = await hooks.armAgentRecoveryForFreshHost(session, {
          isCurrent: () =>
            !isShuttingDown() &&
            !session.closed &&
            !session.exitedAt &&
            generation === session.hostGeneration &&
            !session.hostLink,
        });
        if (!shouldSpawn) return;
        spawnPtyhostForSession(session);
        spawnedFresh = true;
        spawnGrace = Date.now() + 8000;
      }
      try {
        const agentLifecycleGeneration =
          session.agentLifecycleGeneration;
        ensureSockAlias(); // a refusal is a failed attempt (logged once)
        const link = await openPtyhostLink(ptyhostSocketForId(session.id), {
          timeoutMs: PTYHOST_HANDSHAKE_IDLE_MS,
        });
        const lost = () =>
          session.closed ||
          session.exitedAt ||
          generation !== session.hostGeneration ||
          isShuttingDown();
        const abandon = (token) => {
          if (token) seedBudget.release(token);
          link.sendDetach();
          link.destroy();
        };
        if (lost()) return abandon(null);
        if (SPLICE_HOLD_MS && SPLICE_TEST_HOLD_ID === session.id) {
          // TASKS_TEST seam (probe-lazy-seed): live frames pile into the
          // link's pending buffer so start() provably drains some.
          await new Promise((resolve) => setTimeout(resolve, SPLICE_HOLD_MS));
          if (lost()) return abandon(null);
        }
        let token = null;
        if (spliceBudget && hostProtocolSupported(link.hello?.v, SUPPORTED_HOST_PROTOCOLS) && !link.hello.exited) {
          // Parse capacity is taken only now, with HISTORY in hand: a wedged
          // daemon occupies a handshake slot, never a parse token. The link
          // stays un-started (frames buffer in its pending list) until a
          // token is granted.
          const waitStartedAt = performance.now();
          token = await acquireSpliceToken(session, spliceBudget);
          mirrorStats.tokenWaitMs += performance.now() - waitStartedAt;
          if (lost() || !token) return abandon(token);
        }
        try {
          completePtyhostSplice(
            session,
            link,
            generation,
            agentLifecycleGeneration,
            token,
          );
        } finally {
          if (token) seedBudget.release(token); // no-op once the splice attached it to the parse
        }
        // The restore pool classifies by this: start() can drain an EXIT or a
        // close that clears hostLink before the pool looks at the session.
        // splicedAt is set only once the splice itself ran, so a HELLO that
        // reported an exit or a foreign protocol falls through to its own
        // verdict (exited, blocked) instead.
        return link.splicedAt ? "spliced" : undefined;
      } catch (error) {
        attempt += 1;
        // A create (the only caller with a deadline) also fails at once on a
        // socket path past sun_path: every connect fails identically, so it
        // answers the remedy now, not after the 8s deadline.
        if (deadline && (Date.now() > deadline || error?.code === SOCKET_PATH_TOO_LONG)) {
          notifyPtyhostAttachFailure(session);
          throw error;
        }
        // Boot restore uses a fair scheduler: one failed handshake releases
        // its worker slot, then the scheduler requeues this session behind the
        // rest. Interactive and reconnect attaches keep the default unbounded
        // retry loop.
        if (attemptLimit && attempt >= attemptLimit) throw error;
        if (spawnGrace && Date.now() > spawnGrace) {
          // Our fresh spawn never came up (and left no exit record — the
          // next loop iteration would have found one).
          notifyPtyhostAttachFailure(session);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(4000, 250 * attempt)));
      }
    }
  };

  const promise = run().finally(() => {
    if (session.hostConnecting === promise) session.hostConnecting = null;
  });
  session.hostConnecting = promise;
  return promise;
}

// A daemon speaking a protocol outside MIN..CURRENT (5.12): leave it ALONE (it
// keeps capturing to disk; viewers get the seeded snapshot) and latch so viewer
// connects don't churn the handshake forever. Its viewers learn why at once
// (host-blocked; input-refused for each keystroke), and the one system card
// lists it (server.js, hooks.onHostBlocked).
function blockHostProtocol(session, link) {
  const [min, max] = SUPPORTED_HOST_PROTOCOLS;
  log.error(
    `ptyhost ${session.id} speaks protocol v${link.hello?.v}, this server supports v${min}..v${max} — capture continues on disk, live link disabled`,
  );
  session.hostVersionBlocked = true;
  session.hostProtocol = helloProtocol(link.hello);
  // Nothing was ever going to reach it: drop what queued while it connected.
  session.pendingHostInput = [];
  session.pendingHostInputBytes = 0;
  link.sendDetach();
  link.destroy();
  if (session.mirrorSeed !== "seeded") settlePendingMirror(session, "blocked", "blocked");
  broadcastTerminalMessage(session, { type: "host-blocked", ...hostBlockedInfo(session, SUPPORTED_HOST_PROTOCOLS) });
  hooks.onHostBlocked?.(session);
}

// A viewer already waiting (or a priority rank) must not queue behind
// background parses: a waiter expedites to a forced token at once.
function acquireSpliceToken(session, { priority = false }) {
  if (hasHistoryWaiters(session)) return Promise.resolve(seedBudget.reserveForced());
  const waiter = seedBudget.acquire({ priority });
  session.spliceTokenWaiter = waiter;
  return waiter.promise.finally(() => {
    if (session.spliceTokenWaiter === waiter) session.spliceTokenWaiter = null;
  });
}

function completePtyhostSplice(
  session,
  link,
  generation,
  agentLifecycleGeneration,
  token = null,
) {
  // A HELLO answers the liveness question itself: a live daemon owns its modes
  // (HISTORY re-seeds them below) and an exited one re-seeds through
  // markPtyhostExited. A dead verdict's deferred reset must not outlive it,
  // and any HELLO ends the dead-to-fresh boundary the applied flag marks.
  session.freshShellResetPending = false;
  session.freshShellResetApplied = false;
  const hello = link.hello;
  if (!hostProtocolSupported(hello?.v, SUPPORTED_HOST_PROTOCOLS)) {
    blockHostProtocol(session, link);
    return;
  }
  if (hello.exited) {
    link.destroy();
    markPtyhostExited(session, hello.exited);
    return;
  }
  session.hostPid = hello.pid || null;

  // Geometry reconciliation. A resize issued while the link was down WINS
  // over the daemon's stale size (the user acted later); otherwise the pty is
  // ground truth (server restart: adopt + broadcast so viewers re-pin).
  // Nothing ever imposes a default on the running pty.
  const pendingResize = session.pendingHostResize;
  if (!pendingResize && (hello.cols !== session.cols || hello.rows !== session.rows)) {
    session.cols = Math.max(2, Number(hello.cols) || session.cols);
    session.rows = Math.max(1, Number(hello.rows) || session.rows);
    saveTerminalRegistrySoon();
    session.screen?.resize(session.cols, session.rows);
    session.geometrySeq += 1;
    broadcastTerminalGeometry(session);
  }

  // The splice. Everything here is one synchronous block: seed the mirror
  // from HISTORY, set the offset cursor, release or refresh every connected
  // viewer (their RIS-idempotent snapshot rides the same pending-queue dance
  // as a connect), mark the link live, then start() — which drains any
  // OUTPUT frames that coalesced behind the handshake.
  session.hostDecoder = new StringDecoder("utf8");
  // The marker scanner's held bytes are covered by HISTORY exactly like the
  // partial UTF-8 bytes the fresh decoder re-covers — a stale fragment would
  // swallow or duplicate post-splice output.
  session.markerBuffer = "";
  session.hostExpectedOffset = link.endOffset;
  const historyText = link.history.toString("utf8");
  // HISTORY skips the live marker handler, and a fresh spawn's rc says
  // `ready` before this splice: any rc marker here shows the rc runs
  // (shellIntegration "active", phase 3 increment 3.24).
  if (historyText.includes(RC_MARKER_PREFIX)) session.shellMarkersSeen = true;
  const historyAgentState = hooks.latestAgentStateFromMarkerText(historyText);
  if (
    historyAgentState === null &&
    agentLifecycleGeneration === session.agentLifecycleGeneration &&
    normalizeAgentResume(session.agentResume)?.foregroundActive
  ) {
    // A precmd may have landed while this server's daemon link was down.
    // HISTORY is the synchronized, lossless splice prefix, so reconcile it
    // before live frames start and before a later reboot can revive a process
    // that already returned to zsh.
    const consumedPendingDone = hooks.consumePendingAgentDoneOnProviderExit(session);
    hooks.markAgentForegroundExited(session, {
      preservePendingDone:
        !consumedPendingDone && Number.isFinite(session.aiPendingDoneAt),
    });
    hooks.releaseAgentResumeClaim(session);
    session.aiSession = null;
    // During boot, the restore barrier's finally block rehydrates a persisted
    // confirmation after every competing HISTORY/process proof settles. A live
    // resplice has no such callback, so resume it here after converting the old
    // in-memory timer to the same provider-exit-proven synthetic confirmation.
    if (!consumedPendingDone && !session.agentBootReconcilePromise) {
      hooks.resumePersistedAgentDoneConfirmation(session);
    }
    hooks.updateSleepInhibitor();
  }
  // Replay-upgrade the exact input-only reset emitted by pre-2026-07-30 fresh
  // shells. This is display-only normalization: HISTORY offsets and the
  // daemon-owned transcript remain byte-for-byte untouched.
  const replayText =
    `\x1bc${normalizeTerminalOutput(normalizeFreshShellReplay(historyText))}`;
  const startedAt = performance.now();
  if (session.screen && !session.screen.broken) {
    session.screen.seed(replayText);
  }
  const syncMs = performance.now() - startedAt;
  session.mirrorSeed = "seeded";
  session.mirrorDormantReason = null;
  session.mirrorSeedTrigger = "splice";
  noteSpliceSeed(session, token, replayText.length, syncMs); // own try/catch, never throws
  // Release BEFORE start(): each waiting viewer's snapshot forks at the end of
  // the HISTORY seed, so frames start() drains synchronously queue behind it
  // and arrive exactly once. (The old after-start release snapshotted those
  // frames AND flushed them from the queue: delivered twice. And the early
  // returns below skipped the release entirely: an EXIT or SUPERSEDED drained
  // inside start() stranded the viewer on a blank pane.) Raw-mode viewers
  // (kill switch / broken mirror) get the HISTORY-based replay directly — the
  // one read of a daemon-owned transcript that is SYNCHRONIZED with the frame
  // stream (live frames continue exactly at its end offset); an ad-hoc file
  // read here could double- or under-deliver.
  releaseHistoryWaiters(session, replayText);
  session.hostLink = link;
  link.splicedAt = Date.now(); // for onPtyhostLinkDown's re-splice-storm backoff
  let draining = true; // test stat: frames start() drains synchronously
  let drainedBytes = 0; // what the link buffered while held (token wait, test hold)
  link.start({
    onOutput(startOffset, payload) {
      if (draining) {
        mirrorStats.drainedAtStart += 1;
        session.mirrorDrainedAtStart = (session.mirrorDrainedAtStart || 0) + 1;
        drainedBytes += payload.length;
      }
      if (session.hostLink !== link || session.closed) return;
      if (startOffset !== session.hostExpectedOffset) {
        // Should be impossible (append-before-frame in one daemon turn);
        // never render a hole — drop the link and re-splice losslessly.
        log.error(
          `ptyhost ${session.id}: OUTPUT at ${startOffset}, expected ${session.hostExpectedOffset} — re-splicing`,
        );
        link.destroy();
        return;
      }
      session.hostExpectedOffset += payload.length;
      session.lastOutputAt = Date.now();
      const text = session.hostDecoder.write(payload);
      if (text) hooks.processTerminalData(session, text);
    },
    onExit(record) {
      if (session.hostLink === link) markPtyhostExited(session, record);
    },
    onTrimmed() {
      /* diagnostics only; offsets are trim-immune (cumulative) */
    },
    onSuperseded() {
      if (session.hostLink !== link) return;
      log.error(
        `ptyhost ${session.id}: superseded by another server instance — standing down`,
      );
      session.hostLink = null;
      session.hostSuperseded = true;
    },
    onProtocolError(error) {
      log.error(`ptyhost ${session.id}: protocol error: ${error.message}`);
    },
    onClose() {
      onPtyhostLinkDown(session, link, generation);
    },
  });
  draining = false;
  if (drainedBytes > mirrorStats.maxHeldBytes) mirrorStats.maxHeldBytes = drainedBytes;
  // start() synchronously drains frames that raced behind HISTORY. A buffered
  // SUPERSEDED/close can invalidate this link before we flush reconnect-era
  // state; retain every queue in that case for a later successful splice.
  if (session.hostLink !== link || link.isClosed()) {
    if (session.hostLink === link) {
      session.hostLink = null;
      onPtyhostLinkDown(session, link, generation);
    }
    return;
  }
  session.pendingHostResize = null;
  if (pendingResize && (pendingResize.cols !== hello.cols || pendingResize.rows !== hello.rows)) {
    link.sendResize(pendingResize.cols, pendingResize.rows);
  }
  const queuedInput = session.pendingHostInput;
  session.pendingHostInput = [];
  session.pendingHostInputBytes = 0;
  for (const piece of queuedInput) link.sendInput(piece);
  // A socket close can be delivered in a microtask just after the synchronous
  // pending-frame drain. Restore the queued state if the write target died
  // during this splice turn; protocol v1 has no input ACK, so this is the
  // strongest safe boundary before handing control back to the event loop.
  if (link.isClosed()) {
    session.pendingHostInput = queuedInput.concat(session.pendingHostInput);
    session.pendingHostInputBytes += queuedInput.reduce(
      (total, piece) => total + Buffer.byteLength(piece),
      0,
    );
    if (pendingResize && !session.pendingHostResize) session.pendingHostResize = pendingResize;
    if (session.hostLink === link) {
      session.hostLink = null;
      onPtyhostLinkDown(session, link, generation);
    }
    return;
  }
}

function onPtyhostLinkDown(session, link, generation) {
  if (session.hostLink === link) session.hostLink = null;
  if (isShuttingDown() || session.closed || session.exitedAt) return;
  if (generation !== session.hostGeneration) return; // deliberate detach
  if (session.hostSuperseded) return; // another server owns it now
  // Transient drop (overflow eviction, daemon restart-by-hand) or daemon
  // death. The attach loop's decision tree sorts it out; the short delay lets
  // a racing exit record reach disk first.
  //
  // Backstop against a splice-then-immediate-redrop loop: a large transcript
  // re-dropping the instant it splices (the 2026-06-23 overflow storm — fixed
  // now at the daemon, but cheap insurance against any future re-splice churn)
  // would otherwise reconnect at the fixed 200ms forever. If the link lived
  // only briefly, count it; after a few consecutive instant redrops, escalate
  // with a capped backoff. A link that survives normally (≥1s) resets the
  // streak. This NEVER latches (the session keeps retrying) and never touches
  // the pty/transcript — it only paces the server's own reconnects.
  const lifetimeMs = link.splicedAt ? Date.now() - link.splicedAt : Infinity;
  session.hostRespliceStreak = lifetimeMs < 1000 ? (session.hostRespliceStreak || 0) + 1 : 0;
  const streak = session.hostRespliceStreak;
  const delay = streak > 2 ? Math.min(4000, 200 * 2 ** (streak - 2)) : 200;
  const timer = setTimeout(() => {
    attachPtyhost(session, { respawn: false, crashMarkOnDead: true }).catch(() => {});
  }, delay);
  timer.unref?.();
}

// A shell's exit, fed from an exit record/frame.
function markPtyhostExited(session, record) {
  if (session.closed || session.exitedAt) return;
  hooks.clearAiFinishTimer(session);
  hooks.settleActivityOnSessionExit(session);
  session.hostGeneration += 1;
  const link = session.hostLink;
  session.hostLink = null;
  link?.destroy();
  session.exitedAt =
    typeof record.exitedAt === "string" ? record.exitedAt : new Date().toISOString();
  session.exitCode = Number.isInteger(record.exitCode) ? record.exitCode : null;
  session.signal = Number.isInteger(record.signal) ? record.signal : null;
  // Exit discovered while the link was down (record found on attach/restore):
  // the daemon wrote final bytes the server never streamed. The file is FINAL
  // now (writer dead), so a read is synchronized — re-seed and refresh so
  // viewers see the true last frame instead of a stale one. The exit
  // broadcast below queues behind each refresh's pending dance per-ws.
  const missedBytes =
    !link || (Number(record.totalWritten) || 0) > session.hostExpectedOffset;
  // No fresh shell is coming for an exited session: its transcript's last
  // frame (modes included) is the truth, so drop any deferred reset. An
  // unseeded mirror seeds now only for a waiting viewer (else it stays
  // dormant(exited) until a view or a decision read asks).
  session.freshShellResetPending = false;
  session.freshShellResetApplied = false;
  if (session.mirrorSeed !== "seeded") {
    settlePendingMirror(session, "exit", "exited");
  } else if (missedBytes && session.clients.size > 0) {
    const replay = `\x1bc${composeSessionReplay(session)}`;
    if (session.screen && !session.screen.broken) {
      session.screen.seed(replay);
      for (const ws of session.clients) refreshViewerSnapshot(session, ws);
    } else {
      for (const ws of session.clients) refreshViewerSnapshot(session, ws, replay);
    }
  }
  saveTerminalRegistry();
  hooks.updateSleepInhibitor();
  broadcastTerminalMessage(session, {
    type: "exit",
    exitCode: session.exitCode,
    signal: session.signal,
    exitedAt: session.exitedAt,
  });
}

// An attach failure (resource trouble): tell viewers the terminal isn't running, but leave exitedAt UNSET so the next connect
// retries once the condition clears. `transient` lets new clients show
// "not running" without latching their exited-terminal handling onto a
// session that may yet recover (old clients ignore the field).
function notifyPtyhostAttachFailure(session) {
  broadcastTerminalMessage(session, {
    type: "exit",
    transient: true,
    exitCode: null,
    signal: null,
    exitedAt: new Date().toISOString(),
  });
}

// Re-run the connect-time snapshot dance for an already-connected viewer
// (after a splice re-seeded the mirror). RIS-idempotent, ordering-safe: the
// queue arming and snapshot fork happen in THIS synchronous call, exactly
// like the connect block, so the seal/queue machinery gives exactly-once at
// the seam. If a dance is already pending for this ws, flag it for a re-run
// when the in-flight one flushes.
function refreshViewerSnapshot(session, ws, rawReplay = null) {
  const screen = session.screen;
  if (!screen || screen.broken) {
    // Raw mode: deliver the caller-supplied synchronized replay (a splice's
    // HISTORY, or a final read after exit). RIS-idempotence makes it safe.
    if (rawReplay != null) {
      sendTerminalMessage(ws, { type: "data", data: rawReplay });
      markFirstViewerReplay(ws, "raw");
    }
    return;
  }
  if (ws.pendingScreenMessages) {
    ws.resnapshotRequested = true;
    return;
  }
  ws.pendingScreenMessages = [];
  // A no-op once this ws has had its first replay: a displayed viewer's
  // refresh (re-splice, exit re-seed, respawn HISTORY) waits like any other
  // mirror work, behind every queued first replay (item 10b, residual R12).
  beginViewerDemand(session, ws);
  runViewerSnapshot(session, ws, rawReplay);
}

async function closeTerminalSession(id) {
  const session = terminals.get(id);
  if (!session) return false;
  // A foreign terminal (4.13) belongs to the newer version that made it, and a
  // legacy dtach master (4.14) to no host of this version's: this version never
  // ends either host or drops its entry (the DELETE route's 409). A legacy entry
  // whose liveness is not known yet is refused too: its master may run.
  if (session.readOnly) {
    throw Object.assign(new Error(readOnlyNotice(session)), { status: 409, code: "read-only" });
  }
  if (session.host === "dtach") {
    throw Object.assign(new Error(LEGACY_DTACH_PENDING_NOTICE), { status: 409, code: "read-only" });
  }

  session.closed = true;
  // A pool link held for a parse token is abandoned at once (frees its slot).
  session.spliceTokenWaiter?.cancel();
  for (const ws of session.clients) {
    ws.close(1000, "terminal closed");
  }
  session.clients.clear();
  hooks.clearAiFinishTimer(session);
  hooks.clearPendingAgentDone(session);
  hooks.clearAgentNotifyTimer(session); // drop any pending (debounced) finish ping
  if (session.screenSampleTimer) {
    clearTimeout(session.screenSampleTimer);
    session.screenSampleTimer = null;
  }
  // Explicit terminal REMOVAL side effects, wired in server.js as onSessionClosed
  // so the host doesn't reach into the notification store / hot lane / recovery
  // maps: clear the outstanding agent card (it can never resolve via a new turn),
  // cool the WAKE hot-lane loop, and release the resume claim.
  // DELIBERATE (do not "fix" to clear on process exit): this fires ONLY on explicit
  // removal. A hot loop PERSISTS across a mere process exit — the session's
  // transcript stays viewable, and the design REJECTS hot items that vanish on an
  // automatic event ("a lost loop must persist until addressed"). Clear paths: this
  // removal, a manual done/drop, or (waiting-for-input only) a proven resume.
  hooks.onSessionClosed(session);
  session.detaching = true;
  session.ptyProcess?.kill();
  session.ptyProcess = null;
  session.screen?.dispose();
  session.screen = null;
  // Killing our link only detaches; the daemon would keep running. End it for
  // real so a closed terminal doesn't linger (or come back later).
  const signalled = session.host === "ptyhost" ? killPtyhostDaemonForClose(id) : null;
  terminals.delete(id);
  removeTerminalTranscript(id);
  saveTerminalRegistry();
  hooks.updateSleepInhibitor();
  // Everything above runs in one turn, as before 4.12; only the daemon's
  // pkill is awaited, off the loop (killPtyhostDaemonForClose).
  await signalled;
  return true;
}

// Hibernate a ptyhost terminal: end its daemon (and with it the shell and the
// agent) but keep the registry entry and the transcript, the state a reboot
// leaves. The facade's kill() is a deliberate detach (the link-down handler
// bails), and SIGTERM makes the daemon exit WITHOUT an exit record (reboot
// parity), so the session is never marked exited. The old daemon unlinks its
// socket as it exits (up to 2 s after SIGTERM), so this waits for that pid to
// die before a wake could bind the same path. While hibernatedAt is set a
// viewer never respawns it (server.js); wakeTerminalSession does. Every
// process scan and signal here is async: it runs on the loop every live
// terminal shares. Idle hibernation and the Hibernate route (5.22,
// src/server/terminals/hibernation.js) pass `guard(session)`, re-checked
// synchronously after the scan, right before the stamp (a viewer, a keystroke
// or output in between refuses), and `mark(session)`, the session.hibernation
// record ({by, idleSince, agent}) taken with the stamp, before the exit settle
// clears the agent's foreground flag. The Reviews sweep passes neither. From
// the stamp until the old daemon is gone and its files unlinked,
// `session.hibernating` (memory only) is a promise of that end:
// wakeTerminalSession refuses meanwhile (an attach then would join the dying
// daemon and the session would read exited when it goes), and POST /wake awaits
// it.
async function hibernateTerminalSession(id, { waitMs = 5000, guard = null, mark = null } = {}) {
  // Only a daemon this server owns (not version-blocked, not superseded).
  const hibernatable = (session) =>
    Boolean(session) && !session.closed && !session.exitedAt && session.host === "ptyhost" && !session.readOnly &&
    !session.hibernatedAt && !session.hostVersionBlocked && !session.hostSuperseded;
  if (!hibernatable(terminals.get(id))) return false;
  const before = await processTable();
  const session = terminals.get(id);
  if (!hibernatable(session)) return false;
  if (guard && !guard(session)) return false;
  // The pid file can outlive its daemon (a reboot): a pid whose argv does not
  // name this socket (either form) is someone else's and is neither waited on
  // nor walked.
  const record = readPtyhostRecord(id);
  const socketPaths = ptyhostSocketForms(id, record);
  let pid = Number(record?.pid) || 0;
  const command = before?.get(pid)?.command;
  if (before && !socketPaths.some((socketPath) => command?.includes(socketPath))) pid = 0;
  const descendants = pid && before ? descendantsOf(before, pid) : [];
  session.hibernation = mark ? cleanHibernationRecord(mark(session)) : null;
  session.hibernatedAt = new Date().toISOString();
  let ended = () => {};
  session.hibernating = new Promise((resolve) => {
    ended = resolve;
  });
  try {
    return await endHibernatedDaemon(session, { id, waitMs, pid, socketPaths, descendants });
  } finally {
    session.hibernating = null;
    ended();
  }
}

// hibernateTerminalSession past the stamp: end the daemon and wait for it.
async function endHibernatedDaemon(session, { id, waitMs, pid, socketPaths, descendants }) {
  session.spliceTokenWaiter?.cancel();
  session.hostGeneration += 1; // an attach in flight (even before a facade exists) bails
  session.ptyProcess?.kill();
  const termed = Promise.all(socketPaths.map((socketPath) => pkillSocket(socketPath, "TERM")));
  // Nothing typed now may reach the shell a wake starts.
  session.pendingHostInput = [];
  session.pendingHostInputBytes = 0;
  // No process owns the replayed terminal modes any more and a wake brings a
  // fresh shell: neutralize them now (I4), so a viewer that is still attached
  // (or connects while hibernated) never keeps mouse/focus reporting or the
  // alternate screen. An unseeded mirror settles dormant with the reset
  // deferred to its seed.
  if (session.mirrorSeed === "seeded") {
    if (!session.freshShellResetApplied && session.screen && !session.screen.broken) {
      session.screen.feed(FRESH_SHELL_TERMINAL_RESET);
      session.freshShellResetApplied = true;
      for (const ws of session.clients) refreshViewerSnapshot(session, ws);
    }
  } else {
    session.freshShellResetPending = true;
    settlePendingMirror(session, "hibernate", "hibernated");
  }
  hooks.clearAiFinishTimer(session);
  hooks.settleActivityOnSessionExit(session);
  saveTerminalRegistry();
  await termed;
  const deadline = Date.now() + waitMs;
  while (processAlive(pid) && Date.now() < deadline && !isShuttingDown()) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (processAlive(pid)) await Promise.all(socketPaths.map((socketPath) => pkillSocket(socketPath, "KILL")));
  const sockFiles = new Set([ptyhostSocketForId(id), ptyhostSocketInodePath(id)]);
  for (const file of [...sockFiles, ptyhostPidPath(id), ptyhostExitPath(id), ptyhostLogPath(id), `${ptyhostLogPath(id)}.old`]) {
    try {
      fsSync.unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
  // The shell's SIGHUP normally takes the agent and its tool servers with it;
  // anything that outlived the daemon and was re-parented to launchd (or, on
  // Linux, to a systemd subreaper; same pid, same argv) is ended.
  let stragglers = 0;
  const after = descendants.length ? await processTable() : null;
  const { processes } = defaultPlatform();
  for (const child of descendants) {
    const row = after?.get(child.pid);
    if (!row || !processes.isOrphan(row.ppid) || row.command !== child.command) continue;
    try {
      process.kill(child.pid, "SIGTERM");
      stragglers += 1;
    } catch {
      /* gone meanwhile */
    }
  }
  if (stragglers) log.warn(`[hibernate] ${id}: ended ${stragglers} process(es) that outlived the daemon`);
  return true;
}

// pkill by a daemon's socket path (argv-matched, never a raw pid), async.
function pkillSocket(socketPath, signal) {
  return new Promise((resolve) => {
    execFile("pkill", [`-${signal}`, "-f", socketPath], () => resolve());
  });
}

// pid -> {ppid, command} from one async ps (the platform adapter's: C time and
// number formats, counted), or null when ps failed.
function processTable() {
  return new Promise((resolve) => {
    defaultPlatform().exec("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null);
      const table = new Map();
      for (const line of String(stdout).split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (match) table.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] });
      }
      resolve(table);
    });
  });
}

// Every process under pid in one process table ({pid, command}), capped.
function descendantsOf(table, pid) {
  const children = new Map();
  for (const [childPid, row] of table) {
    const list = children.get(row.ppid) || [];
    list.push({ pid: childPid, command: row.command });
    children.set(row.ppid, list);
  }
  const found = [];
  const queue = [pid];
  while (queue.length && found.length < 500) {
    for (const child of children.get(queue.shift()) || []) {
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

// Wake a hibernated terminal: clear the mark and respawn a fresh shell over
// the kept history, exactly the post-reboot view path (agent recovery resumes
// the agent if its resume spec is foreground; the caller sets that first).
function wakeTerminalSession(id) {
  const session = terminals.get(id);
  if (!session || session.closed || session.exitedAt || !session.hibernatedAt || session.hibernating) return false;
  session.hibernatedAt = null;
  session.hibernation = null;
  saveTerminalRegistry();
  attachTerminalPty(session, { cols: session.cols, rows: session.rows });
  return true;
}

// Re-adopt surviving ptyhost daemons without letting one bad daemon monopolize
// a boot slot. A worker owns exactly ONE handshake attempt: failures go to the
// tail after a capped backoff, while dead daemons settle dormant. Viewer-demand
// attaches do not enter this queue, so opening a not-yet-visited terminal starts
// its own attach immediately. If that demand attach is already in flight when a
// queued item comes due, the item yields instead of occupying a restore slot.
function sessionAwaitsHistorySplice(session) {
  return (
    session.host === "ptyhost" &&
    !session.closed &&
    !session.exitedAt &&
    !session.hibernatedAt
  );
}

// --- Lazy mirror seeding (item 10) ----------------------------------------------
// session.mirrorSeed: "pending-splice" (ptyhost, verdict unknown or live: a
// HISTORY splice or a dead/exit/blocked verdict will settle it), "dormant"
// (verdict known, no splice will ever seed it: stays unseeded until a viewer
// or a decision read asks) or "seeded" (a seed was ENQUEUED; parse progress
// belongs to the mirror's barriers). An unseeded TerminalScreen answers
// barriers at once with a BLANK grid, so:
// - I1: while unseeded nobody reads the grid (mirrorForRead is null; a
//   connect promotes a dormant mirror or waits on a pending splice);
// - I2: the transition to seeded and the release of every waiting viewer are
//   ONE synchronous call (seedMirrorNow / the HISTORY splice, the only writers
//   of "seeded" after allocation);
// - I3: a ws waits only while pending-splice (its attach resolves it) or while
//   shutdown left a promotion undone (the 1012 sweep ends it);
// - I4: the fresh-shell reset follows a dead verdict, after the seed's RIS and
//   before any byte of the new incarnation;
// - I5: seeding never awaits (parse completion: whenParsed(), budget/stats);
// - I6: nothing seeds while shutting down.

// The ONE disk seed. Synchronous: transcript read, RIS seed, the deferred
// fresh-shell reset (dead verdict only) and the release of every waiting viewer
// all happen in this call (I2, I4). Never throws. Returns the raw replay a caller
// must serve when the mirror is unusable (wantRaw), else null.
function seedMirrorNow(session, trigger, { wantRaw = false } = {}) {
  if (session.closed || session.mirrorSeed === "seeded") return null;
  if (isShuttingDown()) return null; // I6: the 1012 sweep owns every viewer now
  if (session.hostLink) {
    // A live writer: only the HISTORY splice may seed it. Unreachable by construction.
    log.error(`terminal ${session.id}: disk seed refused with a live host link`);
    return null;
  }
  const reset = session.freshShellResetPending && !session.exitedAt;
  session.freshShellResetPending = false;
  session.mirrorSeed = "seeded";
  session.mirrorDormantReason = null;
  session.mirrorSeedTrigger = trigger;
  const screen = session.screen;
  let seeded = null;
  if (screen && !screen.broken && !screen.disposed) {
    const startedAt = performance.now();
    try {
      if (MIRROR_TEST_SEED_THROW_ID && MIRROR_TEST_SEED_THROW_ID === session.id) {
        throw new Error("test seed throw");
      }
      // Always re-read: transcriptBytes is a stale boot stat for ptyhost sessions.
      const replay = `\x1bc${composeSessionReplay(session)}`;
      screen.seed(replay);
      if (reset) {
        screen.feed(FRESH_SHELL_TERMINAL_RESET);
        session.freshShellResetApplied = true;
      }
      seeded = { chars: replay.length, parsed: screen.whenParsed(), syncMs: performance.now() - startedAt };
    } catch (error) {
      log.warn(`terminal ${session.id}: mirror seed failed, raw replay from now on:`, error.message);
      screen.fail(error);
    }
  }
  // Bookkeeping OUTSIDE the seed's try: a stats/budget bug must never mark a
  // correctly seeded mirror failed or skip the release below.
  if (seeded) noteMirrorSeed(session, trigger, seeded); // own try/catch, never throws
  let rawReplay = null;
  if ((!session.screen || session.screen.broken) && (wantRaw || hasHistoryWaiters(session))) {
    // Every disk-seed path runs with the writer dead or detached, so a disk read
    // is synchronized; and no new incarnation exists yet (seedMirrorNow runs
    // before any respawn spawn), so the deferred reset may follow the tail.
    rawReplay = `\x1bc${composeSessionReplay(session)}${reset ? FRESH_SHELL_TERMINAL_RESET : ""}`;
    if (reset) session.freshShellResetApplied = true;
  }
  releaseHistoryWaiters(session, rawReplay);
  return rawReplay;
}

function hasHistoryWaiters(session) {
  for (const ws of session.clients) if (ws.waitingForHistory) return true;
  return false;
}

// Release every viewer waiting on this session's first seed (and refresh the
// others) right after a seed, in the seeding call itself (I2).
function releaseHistoryWaiters(session, rawReplay = null) {
  for (const ws of session.clients) {
    if (ws.waitingForHistory) {
      ws.waitingForHistory = false;
      // Everything queued while waiting predates the seed, and the seed is a
      // superset of it. Keep control messages only. Defensive: no path should
      // leave data here (counted; probes assert 0).
      const queued = ws.pendingScreenMessages || [];
      const kept = queued.filter((message) => message.type !== "data");
      mirrorStats.droppedQueuedData += queued.length - kept.length;
      ws.pendingScreenMessages = kept;
      runViewerSnapshot(session, ws, rawReplay);
    } else {
      refreshViewerSnapshot(session, ws, rawReplay);
    }
  }
}

// A verdict that rules out a HISTORY splice (dead, exited, version-blocked).
// Seed only for a viewer already waiting; otherwise dormant until a view or a
// decision read asks. The kill switch keeps the pre-item eager seed.
function settlePendingMirror(session, trigger, reason) {
  if (session.closed || session.mirrorSeed === "seeded") return;
  if (hasHistoryWaiters(session)) return void seedMirrorNow(session, trigger);
  if (!MIRROR_LAZY_SEED) return void seedMirrorNow(session, "restore");
  session.mirrorSeed = "dormant";
  session.mirrorDormantReason = reason;
}

// Connect handler, BEFORE session.clients.add(ws). Seeds a dormant mirror now
// (dead daemon, exited, version-blocked, foreign, a legacy entry), so the snapshot
// queue armed next forks after the seed. A pending-splice mirror stays unseeded
// (its attach resolves it, I3); a pool link holding for a token is expedited
// (the grant runs in a microtask, after this ws has joined and is waiting).
function promoteMirrorForViewer(session, { willAttach = false } = {}) {
  let rawReplay = null;
  if (!session.closed && session.screen) {
    if (session.mirrorSeed === "dormant") {
      rawReplay = seedMirrorNow(session, "view", { wantRaw: true });
    } else if (session.mirrorSeed === "pending-splice") {
      if (willAttach) session.spliceTokenWaiter?.expedite();
      else {
        log.error(`terminal ${session.id}: pending splice with no attach on connect, seeding from disk`);
        rawReplay = seedMirrorNow(session, "view", { wantRaw: true }); // unreachable by I3
      }
    }
  }
  return { screen: session.screen, rawReplay };
}

// Item 10b: a viewer whose FIRST snapshot dance is armed on a mirror that is
// behind (a pending splice, or ops fed but not parsed) joins the back of the
// demand FIFO. At most one demand per ws; it ends where the dance ends (sent,
// raw, ws close, dispose/broken screen-side, cap, shutdown). Later refreshes of
// a displayed viewer (re-splice, exit) never jump the queue. Idempotent, so
// the connect handler calls it again right before its runViewerSnapshot.
function beginViewerDemand(session, ws) {
  if (ws.mirrorDemand || ws.replayed || isShuttingDown() || session.closed) return;
  const screen = session.screen;
  if (!screen || screen.broken || screen.disposed || !ws.pendingScreenMessages) return;
  const { fed, parsed } = screen.progress;
  if (!ws.waitingForHistory && parsed >= fed) return; // the snapshot resolves at once
  ws.mirrorDemand = screen.beginDemand();
}

function endViewerDemand(ws, reason) {
  const demand = ws.mirrorDemand;
  if (!demand) return;
  ws.mirrorDemand = null;
  demand.release(reason);
}

// Shutdown, after the 1012 sweep: parked parses resume so drain-awaited reads
// (Reviews, resume, the probe read route) answer, and no demand can begin.
function releaseMirrorDemands(reason = "shutdown") {
  releaseAllScreenDemands(reason);
}

// The ONLY way to get a mirror for a grid read. An unseeded TerminalScreen
// answers barriers at once with a BLANK grid ("unknown" footer, paste-mode off,
// empty prompt); a version-blocked one never advances. Neither is handed out.
// seed:true promotes a dormant mirror (decision reads), never during shutdown.
function mirrorForRead(session, { seed = false } = {}) {
  const screen = session?.screen;
  if (!screen || session.closed || screen.broken || screen.disposed) return null;
  if (session.hostVersionBlocked) return null;
  if (session.mirrorSeed === "seeded") return screen;
  if (seed && session.mirrorSeed === "dormant" && !isShuttingDown()) {
    seedMirrorNow(session, "read");
    const seeded = session.screen;
    return seeded && !seeded.broken && session.mirrorSeed === "seeded" ? seeded : null;
  }
  return null;
}

// True while a HISTORY splice or a dead/exit/blocked verdict is still coming.
function mirrorPendingSplice(session) {
  return Boolean(session?.screen && !session.closed && session.mirrorSeed === "pending-splice");
}

// A mirror's cost for /api/diagnostics (5.17): its state and sizes, never a
// grid read, so it bypasses mirrorForRead on purpose (that can seed). A cell is
// 3 Uint32s in xterm's buffer, hence estBytes = bufferRows x cols x 12. A
// dormant one also says why (5.20, additive): boot, exited, hibernated, dead,
// blocked, foreign or evicted (src/server/terminals/mirror-budget.js).
const MIRROR_CELL_BYTES = 12;
function mirrorStatsFor(session) {
  const screen = session?.screen ?? null;
  const state = !screen
    ? "none"
    : screen.disposed
      ? "disposed"
      : screen.broken
        ? "broken"
        : session.hostVersionBlocked
          ? "blocked"
          : session.mirrorSeed;
  const stats = screen && !screen.disposed ? screen.stats() : null;
  const rows = stats?.rows ?? 0;
  const cols = stats?.cols ?? 0;
  const bufferRows = stats?.bufferRows ?? 0;
  return {
    state,
    rows,
    cols,
    bufferRows,
    estBytes: bufferRows * cols * MIRROR_CELL_BYTES,
    ...(state === "dormant" ? { dormantReason: session.mirrorDormantReason ?? null } : {}),
  };
}

// /api/diagnostics' terminals section (5.17): one row per session from what the
// host holds, its cost from one process table taken on request (core's
// diagnostics.js: rows pid -> {ppid, rssKb, command} and childrenOf; null when
// ps failed: the cost fields are then null), the transcript's size from a stat.
// The host process is the one whose argv names the session's socket (a
// candidate that is another's parent drops out, then the largest subtree
// wins), else the HELLO pid while that daemon should be alive (an exited or
// hibernated session keeps a dead pid the OS may have handed on).
async function terminalDiagnostics({ table = null, workspaceOf = () => null } = {}) {
  const live = (session) => !session.closed && !session.exitedAt && !session.hibernatedAt;
  const subtree = (pid) => {
    let descendants = 0;
    let rssKb = 0;
    const seen = new Set([pid]);
    const queue = [...(table?.childrenOf.get(pid) || [])];
    while (queue.length && descendants < 5000) {
      const next = queue.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      descendants += 1;
      rssKb += table.rows.get(next)?.rssKb || 0;
      queue.push(...(table.childrenOf.get(next) || []));
    }
    return { descendants, rssKb };
  };
  const hostOf = (session) => {
    // A foreign host's process is not this version's to attribute (4.13).
    if (!table || session.readOnly) return null;
    const socket = sessionSocketPath(session);
    const candidates = [];
    for (const [pid, row] of table.rows) if (row.command.includes(socket)) candidates.push(pid);
    const parents = new Set(candidates.map((pid) => table.rows.get(pid).ppid));
    const hosts = candidates.filter((pid) => !parents.has(pid));
    let best = null;
    for (const pid of hosts.length ? hosts : candidates) {
      const size = subtree(pid).descendants;
      if (!best || size > best.size) best = { pid, size };
    }
    if (best) return best.pid;
    return live(session) && session.hostPid && table.rows.has(session.hostPid) ? session.hostPid : null;
  };
  const sessions = [...terminals.values()];
  const transcripts = await Promise.all(
    sessions.map((session) =>
      fsSync.promises.stat(transcriptPathForId(session.id)).then((stat) => stat.size, () => null),
    ),
  );
  return sessions.map((session, index) => {
    const pid = hostOf(session);
    const cost = pid ? subtree(pid) : null;
    return {
      id: session.id,
      workspace: workspaceOf(session.id) ?? null,
      host: session.host,
      hostPid: pid ?? (live(session) ? (session.hostPid ?? null) : null),
      hostRssKb: pid ? (table.rows.get(pid)?.rssKb ?? null) : null,
      descendants: cost ? cost.descendants : null,
      descendantsRssKb: cost ? cost.rssKb : null,
      mirror: mirrorStatsFor(session),
      transcriptBytes: transcripts[index],
      viewers: session.clients?.size ?? 0,
      lastViewedAt: session.lastViewedAt ?? null,
      lastOutputAt: session.lastOutputAt ?? null,
      hibernatedAt: session.hibernatedAt ?? null,
      // A version-blocked session only (5.12): the protocol its daemon speaks.
      ...(session.hostVersionBlocked ? { hostProtocol: session.hostProtocol ?? null } : {}),
    };
  });
}

// `ready`'s hostBlocked {daemonVersion, supported} for a version-blocked
// session (5.12), else null.
function hostBlockedState(session) {
  return session?.hostVersionBlocked ? hostBlockedInfo(session, SUPPORTED_HOST_PROTOCOLS) : null;
}

// The HELLO versions this server accepts, [min, max] (a copy).
function supportedHostProtocols() {
  return [...SUPPORTED_HOST_PROTOCOLS];
}

function trackSeedParse(parsed) {
  mirrorStats.seedParsing += 1;
  mirrorStats.maxSeedParsing = Math.max(mirrorStats.maxSeedParsing, mirrorStats.seedParsing);
  parsed.then(() => {
    mirrorStats.seedParsing -= 1;
  });
}

// Disk-seed accounting: boot/restore seeds and decision reads are forced
// budget jobs (counted, never refused, never pause restore); every other
// trigger has a viewer waiting (demand: pauses new background grants).
function noteMirrorSeed(session, trigger, { chars, parsed, syncMs }) {
  try {
    mirrorStats.seeds[trigger] = (mirrorStats.seeds[trigger] || 0) + 1;
    mirrorStats.chars[trigger] = (mirrorStats.chars[trigger] || 0) + chars;
    mirrorStats.maxSyncMs = Math.max(mirrorStats.maxSyncMs, syncMs);
    session.mirrorSeedOrder = ++mirrorStats.order;
    trackSeedParse(parsed);
    if (trigger === "boot" || trigger === "restore" || trigger === "read") {
      seedBudget.trackForced(parsed);
      mirrorStats.backgroundChars += chars;
    } else {
      seedBudget.trackDemand(parsed); // view / respawn / exit / blocked: a viewer is waiting
    }
    if (trigger === "read") {
      log.info(`terminal ${session.id}: dormant mirror seeded for a decision read (${chars} chars)`);
    }
    if (trigger !== "boot" && trigger !== "restore") {
      bootMarkOnce("first-lazy-seed", "first lazy seed", { trigger, chars, syncMs: Math.round(syncMs) });
    }
  } catch (error) {
    log.error(`terminal ${session.id}: mirror seed bookkeeping failed:`, error.message);
  }
}

// HISTORY-splice accounting: a pool token rides this parse until it settles;
// a watched session is a demand parse; anything else (a link-down re-splice,
// a create's own splice) is a forced job.
function noteSpliceSeed(session, token, chars, syncMs) {
  try {
    const screen = session.screen;
    const parsed = screen && !screen.broken ? screen.whenParsed() : Promise.resolve(false);
    mirrorStats.seeds.splice = (mirrorStats.seeds.splice || 0) + 1;
    mirrorStats.chars.splice = (mirrorStats.chars.splice || 0) + chars;
    mirrorStats.maxSyncMs = Math.max(mirrorStats.maxSyncMs, syncMs);
    session.mirrorSeedOrder = ++mirrorStats.order;
    trackSeedParse(parsed);
    if (token) seedBudget.attach(token, parsed);
    if (session.clients.size > 0) {
      seedBudget.trackDemand(parsed); // a viewer waits on or watches it
    } else {
      if (!token) seedBudget.trackForced(parsed); // link-down re-splice, a create's own splice
      mirrorStats.backgroundChars += chars;
    }
    if (
      token &&
      session.purpose !== "review" &&
      !Number.isFinite(session.aiPendingDoneAt) &&
      !session.aiSession &&
      !normalizeAgentResume(session.agentResume)?.foregroundActive
    ) {
      // What deferring agent-free live hosts until view would save (item 10b).
      mirrorStats.idleSplices += 1;
      mirrorStats.idleChars += chars;
    }
  } catch (error) {
    log.error(`terminal ${session.id}: splice seed bookkeeping failed:`, error.message);
  }
}

// Restart timing (log-only, once per boot): the restore pool has drained AND
// no background parse still holds capacity. Checked from the pool's drained
// mark and from every budget settle.
function maybeMarkSeedChainDrained() {
  if (!restorePoolDrained) return;
  const budget = seedBudget.stats();
  if (budget.active !== 0) return;
  bootMarkOnce("seed-chain-drained", "seed chain drained", {
    seeds: budget.settledBackground,
    demandSeeds: budget.settledDemand,
    readSeeds: mirrorStats.seeds.read || 0,
    chars: mirrorStats.backgroundChars,
    maxActive: budget.maxActive, // total pressure: forced eager and read seeds count too
    maxGranted: budget.maxGranted, // background tokens only: the K bound
    maxSeedParsing: mirrorStats.maxSeedParsing,
    maxSyncMs: Math.round(mirrorStats.maxSyncMs),
    waitMs: Math.round(mirrorStats.tokenWaitMs),
    stuck: budget.stuckReleases,
    idleSplices: mirrorStats.idleSplices,
    idleChars: mirrorStats.idleChars,
    heldBytes: mirrorStats.maxHeldBytes,
    ...demandMarkFields(),
  });
}

// Item 10b's fields on the drained mark: counts, a duration, a fixed label.
function demandMarkFields() {
  const demand = screenDemandStats();
  return {
    demands: demand.demands,
    capped: demand.capped,
    maxHoldMs: Math.round(demand.maxHoldMs),
    bootHold: demand.bootHold,
  };
}

// Diagnostics for the probes (TASKS_TEST mirror-stats route). Ids only, never
// content.
function mirrorSeedStats() {
  const budget = seedBudget.stats();
  return {
    lazy: MIRROR_LAZY_SEED,
    limit: budget.limit,
    budget,
    demand: screenDemandStats(),
    parse: terminalScreenParseStats(),
    seeds: { ...mirrorStats.seeds },
    chars: { ...mirrorStats.chars },
    droppedQueuedData: mirrorStats.droppedQueuedData,
    drainedAtStart: mirrorStats.drainedAtStart,
    maxHeldBytes: mirrorStats.maxHeldBytes,
    tokenWaitMs: mirrorStats.tokenWaitMs,
    maxSeedParsing: mirrorStats.maxSeedParsing,
    maxSyncMs: mirrorStats.maxSyncMs,
    idleSplices: mirrorStats.idleSplices,
    idleChars: mirrorStats.idleChars,
    sessions: [...terminals.values()].map((s) => ({
      id: s.id,
      host: s.host,
      state: s.mirrorSeed,
      reason: s.mirrorDormantReason,
      trigger: s.mirrorSeedTrigger,
      order: s.mirrorSeedOrder,
      poolOrder: s.mirrorPoolOrder,
      waited: s.mirrorWaited,
      resetApplied: s.freshShellResetApplied,
      broken: Boolean(s.screen?.broken),
      parsing: Boolean(s.screen?.parsing),
      drainedAtStart: s.mirrorDrainedAtStart || 0,
      pendingWaits: s.aiPendingDone?.mirrorWaits || 0,
      // A pending-done confirmation holds (5.20: it keeps the mirror from eviction).
      pendingDone: Boolean(s.aiPendingDone) || Number.isFinite(s.aiPendingDoneAt),
      waiting: [...s.clients].filter((ws) => ws.waitingForHistory).length,
      progress: s.screen?.progress ?? null,
      demand: s.screen?.demandState ?? null,
      // Queued entries only: a refused (no-op) or already-released handle
      // stays on the ws until its dance ends, but is not a demand.
      demands: [...s.clients].filter((ws) => ws.mirrorDemand?.active).length,
    })),
  };
}

// Every replay a viewer receives, whichever path sent it. The first one after
// boot is the restart-timing mark, and any replay ends item 10b's boot hold
// (a first viewer that needed no demand: caught-up or raw). Marks the ws as
// replayed, so its later refreshes never take demand priority. Always called
// AFTER the queued-message drain — never between the data send and
// `pendingScreenMessages = null` — and nothing here throws, so it can't divert
// a .then into the raw-replay .catch.
function markFirstViewerReplay(ws, replay) {
  releaseBootHold("replay");
  ws.replayed = true;
  bootMarkOnce("first-viewer-replay", "first viewer replay", {
    replay,
    sinceConnectMs: Math.round(performance.now() - ws.connectedAtMs),
  });
}

function runViewerSnapshot(session, ws, rawReplay = null) {
  const screen = session.screen;
  if (!screen || screen.broken) {
    endViewerDemand(ws, "raw");
    if (rawReplay != null) {
      sendTerminalMessage(ws, { type: "data", data: rawReplay });
    }
    const queued = ws.pendingScreenMessages;
    ws.pendingScreenMessages = null;
    if (queued) {
      for (const message of queued) {
        if (rawReplay == null || message.type !== "data") {
          sendTerminalMessage(ws, message);
        }
      }
    }
    if (rawReplay != null) markFirstViewerReplay(ws, "raw");
    return;
  }
  if (!ws.pendingScreenMessages) return;
  screen
    .snapshot()
    .then((data) => {
      // Before the guard: a demand never outlives its dance, even when the ws left.
      endViewerDemand(ws, "sent");
      if (!session.clients.has(ws) || !ws.pendingScreenMessages) return;
      sendTerminalMessage(ws, { type: "data", data });
      const queued = ws.pendingScreenMessages;
      ws.pendingScreenMessages = null;
      for (const message of queued) sendTerminalMessage(ws, message);
      markFirstViewerReplay(ws, "snapshot");
      if (ws.resnapshotRequested) {
        ws.resnapshotRequested = false;
        refreshViewerSnapshot(session, ws);
      }
    })
    .catch((error) => {
      endViewerDemand(ws, "raw");
      if (!session.clients.has(ws) || !ws.pendingScreenMessages) return;
      log.warn(`Snapshot failed for terminal ${session.id}; raw replay:`, error.message);
      sendTerminalMessage(ws, { type: "data", data: `\x1bc${composeSessionReplay(session)}` });
      const queued = ws.pendingScreenMessages;
      ws.pendingScreenMessages = null;
      for (const message of queued) {
        if (message.type !== "data") sendTerminalMessage(ws, message);
      }
      markFirstViewerReplay(ws, "raw");
    });
}

function startPtyhostRestoreAttachPool(sessions) {
  // A live pid (possibly recycled) is not dead-certain, so the session stays in
  // the live ranks.
  const rank = (session) =>
    ptyhostDeadCertain(session.id) ? 0 // verdict in microtasks, parses nothing
    : Number.isFinite(session.aiPendingDoneAt) ? 1 // a confirmation waits on its splice
    : session.purpose === "review" ? 2 // Reviews gating reads it
    : 3;
  const queue = sessions
    .map((session, index) => ({ session, failures: 0, rank: rank(session), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  let active = 0;
  // Restart timing (log-only): pending requeue timers count as outstanding
  // work, so "drained" can't log while a retry is still due. Each mark logs at
  // most once: "first pass" when the queue first empties with retries pending
  // (a daemon that keeps failing can't hide the counts), "drained" when
  // nothing is left at all.
  let pendingRequeues = 0;
  let failedAttempts = 0;
  let firstPassLogged = false;
  let drainedLogged = false;
  // Every item is decided exactly once. With nothing retrying:
  // attached + demandAttached + deadDormant + deadSeeded + exited + blocked +
  // dropped === sessions.
  const outcome = {
    attached: 0,
    demandAttached: 0,
    deadDormant: 0,
    deadSeeded: 0,
    exited: 0,
    blocked: 0,
    dropped: 0,
  };
  const classify = (session, result) => {
    // Our attach decided it. A completed splice is ours even when start()
    // drained an EXIT or a close that already cleared hostLink.
    if (result === "spliced" || session.hostLink) outcome.attached += 1;
    else if (session.exitedAt) outcome.exited += 1;
    else if (session.hostVersionBlocked) outcome.blocked += 1;
    else if (session.closed || isShuttingDown()) outcome.dropped += 1;
    else if (session.mirrorSeed === "dormant") outcome.deadDormant += 1;
    else outcome.deadSeeded += 1; // dead verdict seeded for a waiter, or LAZY_SEED=0
  };
  const drop = (session) => {
    // It left the queue without our attach deciding it.
    if (session.hostLink) outcome.demandAttached += 1;
    else if (session.exitedAt) outcome.exited += 1;
    else if (session.hostVersionBlocked) outcome.blocked += 1;
    else outcome.dropped += 1;
  };

  const noteIdle = () => {
    if (drainedLogged || isShuttingDown() || active || queue.length) return;
    const fields = {
      sessions: sessions.length,
      attached: outcome.attached,
      deadSeeded: outcome.deadSeeded,
      failedAttempts,
      retrying: pendingRequeues,
      deadDormant: outcome.deadDormant,
      demandAttached: outcome.demandAttached,
      exited: outcome.exited,
      blocked: outcome.blocked,
      dropped: outcome.dropped,
      waitMs: Math.round(mirrorStats.tokenWaitMs),
    };
    if (!pendingRequeues) {
      drainedLogged = true;
      bootMark("restore pool drained", fields);
      restorePoolDrained = true;
      resolveRestorePoolDrained();
      maybeMarkSeedChainDrained();
    } else if (!firstPassLogged) {
      firstPassLogged = true;
      bootMark("restore pool first pass", fields);
    }
  };

  const stillNeedsRestore = (session) =>
    !isShuttingDown() &&
    !session.closed &&
    !session.exitedAt &&
    !session.hostVersionBlocked &&
    !session.hostLink;

  const requeue = (item, delayMs) => {
    pendingRequeues += 1;
    const timer = setTimeout(() => {
      pendingRequeues -= 1;
      if (!stillNeedsRestore(item.session)) {
        drop(item.session);
        noteIdle();
        return;
      }
      queue.push(item);
      pump();
    }, delayMs);
    timer.unref?.();
  };

  const pump = () => {
    if (isShuttingDown()) return;
    while (active < PTYHOST_RESTORE_ATTACH_CONCURRENCY && queue.length) {
      const item = queue.shift();
      const { session } = item;
      if (!stillNeedsRestore(session)) {
        drop(session);
        continue;
      }
      if (session.hostConnecting) {
        // Usually a viewer-demand attach or the normal link-down recovery.
        // Observe it later without consuming one of the bounded boot slots.
        requeue(item, 250);
        continue;
      }
      active += 1;
      if (!session.mirrorPoolOrder) session.mirrorPoolOrder = ++mirrorStats.poolOrder;
      // A slot stays occupied through the parse-token wait (after HISTORY), so
      // at most PTYHOST_RESTORE_ATTACH_CONCURRENCY HISTORY buffers are held
      // while the budget's K parse. Rank 1 waits with priority, not forced, so
      // the K bound stays exact.
      attachPtyhost(session, {
        respawn: false,
        attemptLimit: 1,
        spliceBudget: { priority: item.rank === 1 },
      })
        .then((result) => {
          // Only COUNTS (the verdict owners seed); a counting bug must never
          // route into the failure branch below and requeue forever.
          try {
            classify(session, result);
          } catch (error) {
            log.error(`restore pool: counting ${session.id} failed:`, error.message);
          }
        })
        .catch(() => {
          failedAttempts += 1;
          if (!stillNeedsRestore(session)) {
            drop(session);
            return;
          }
          const failures = item.failures + 1;
          const delayMs = Math.min(4000, 250 * 2 ** Math.min(failures - 1, 4));
          requeue({ ...item, failures }, delayMs);
        })
        .finally(() => {
          active -= 1;
          pump();
        });
    }
    noteIdle();
  };

  pump();
}

// Rebuild registered terminals. On a server restart each ptyhost daemon is
// still running, and the restore pool re-adopts it eagerly, so live streaming
// and activity markers resume the moment we boot, before any viewer connects.
// After a reboot the next viewer lazily recreates a fresh shell in the saved
// cwd. If the registry proves a tracked agent was still in the foreground, that
// one fresh host receives an exact provider resume command; an ordinary server
// restart only re-attaches the still-running process.
// Parse a ptyhost daemon's own command line (`ps -o command=`) back into the
// spawn fields we need to rebuild its session. The daemon is launched with a
// fixed arg order (`--id --sock --transcript --cwd <cwd> --cols N --rows N`), and
// a cwd may contain spaces, so anchor `--cwd`'s value up to the following `--cols`.
function parsePtyhostArgv(command) {
  // The shell the daemon runs (ptyhost-client.js passes `--shell <path> --cwd`),
  // so a re-adopted bash pane is not relabelled zsh by the restore default.
  const shell = command.match(/--shell\s+(.+?)\s+--cwd\s/)?.[1] || "";
  const anchored = command.match(/--cwd\s+(.+?)\s+--cols\s+(\d+)\s+--rows\s+(\d+)/);
  if (anchored) {
    return { shell, cwd: anchored[1], cols: Number(anchored[2]), rows: Number(anchored[3]) };
  }
  const cols = command.match(/--cols\s+(\d+)/);
  const rows = command.match(/--rows\s+(\d+)/);
  return {
    shell,
    cwd: "",
    cols: cols ? Number(cols[1]) : undefined,
    rows: rows ? Number(rows[1]) : undefined,
  };
}

// Corrupt-registry recovery. A ptyhost
// daemon OUTLIVES the server and owns its transcript, so a lost/quarantined
// terminals.json would otherwise strand every live session even though its daemon
// is still capturing. Scan PTYHOST_DIR for each daemon's `<id>.pid.json` and
// rebuild a minimal registry item for any LIVE daemon whose id the registry no
// longer knows. Strictly a reconcile of ORPHANS: a healthy boot (every daemon
// already in terminals.json) finds nothing and does no work, so this is a no-op on
// the normal path. Each rebuilt item carries only id/host/cwd/geometry —
// restoreTerminalSessions' normal path then allocates the mirror, the HELLO splice
// replays the on-disk transcript gaplessly, and rederiveRestoredAgentSessions
// re-derives agent state from the live process table, exactly as for a persisted
// entry. Pid-reuse safe: the pid is argv-verified against the socket path (same
// guard as ptyhostDaemonAlive) before adoption.
function rediscoverPtyhostSessions(knownIds) {
  let names;
  try {
    names = fsSync.readdirSync(PTYHOST_DIR);
  } catch {
    return []; // no ptyhost dir yet (fresh state) — nothing to recover
  }
  const recovered = [];
  for (const name of names) {
    if (!name.endsWith(".pid.json")) continue;
    const id = name.slice(0, -".pid.json".length);
    if (!id || knownIds.has(id)) continue; // already restored from the registry
    const record = readPtyhostRecord(id);
    const pid = Number(record?.pid) || 0;
    if (!processAlive(pid)) continue; // daemon gone — nothing live to recover
    if (readPtyhostExitRecord(id)) continue; // shell already exited under it
    let command = "";
    try {
      // Stays sync (restoreTerminalSessions is one sync pass); the adapter
      // pins ps's time and number formats to C.
      command = String(defaultPlatform().execSync("ps", ["-p", String(pid), "-o", "command="]));
    } catch {
      continue; // cannot verify argv — do not adopt a possibly-recycled pid
    }
    // pid-reuse guard: the argv names this id's socket (either form)
    if (!ptyhostSocketForms(id, record).some((sockPath) => command.includes(sockPath))) continue;
    const { shell, cwd, cols, rows } = parsePtyhostArgv(command);
    recovered.push({
      id,
      host: "ptyhost",
      ...(shell ? { shell } : {}),
      cwd: cwd || os.homedir(),
      cols,
      rows,
      createdAt: new Date().toISOString(),
    });
  }
  if (recovered.length) {
    log.warn(
      `Terminal registry recovery: re-adopted ${recovered.length} live ptyhost daemon session(s) absent from terminals.json`,
    );
  }
  return recovered;
}

function restoreTerminalSessions() {
  const restored = [];
  // /api/diagnostics' idle clocks restart at restore (5.17): lastViewedAt is
  // this boot, lastOutputAt the transcript's mtime.
  const restoredAt = Date.now();

  // Boot (after listen): name the socket dir, and heal a /tmp-cleaned alias
  // before any restored daemon is reconnected through it.
  logPtyhostSockDir();
  try {
    ensureSockAlias();
  } catch {
    /* logged; every spawn and reconnect retries it */
  }

  // One registry (or rediscovered) item -> its restored session: the per-field
  // normalization, with no side effect but the transcript stat. A hand-edited
  // entry can still throw here; the caller drops it.
  function restoredSessionFromItem(item, { fromFile }) {
    const hostKind = restoredHostKind(item);
    const createdAt = item.createdAt || new Date().toISOString();
    const lastRetiredInvocationToken = cleanAgentInvocationToken(
      item.agentLastRetiredInvocationToken,
    );
    let transcriptBytes = 0;
    let transcriptMtimeMs = null;
    try {
      const stat = fsSync.statSync(transcriptPathForId(item.id));
      transcriptBytes = stat.size;
      transcriptMtimeMs = Math.floor(stat.mtimeMs);
    } catch {
      transcriptBytes = 0;
    }

    if (hostKind === "foreign") {
      // A newer version's host (4.13): read-only here. Its mirror seeds from
      // the transcript on view; this version's agent state stays inert (no
      // resume, tokens, pending done or hot lane) and its entry is written
      // back verbatim (foreignEntry). Throw-free normalizers only.
      return newSession({
        id: item.id,
        cwd: typeof item.cwd === "string" ? item.cwd : os.homedir(),
        shell: typeof item.shell === "string" ? item.shell : agentShell() || userShell(),
        createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
        exitedAt: typeof item.exitedAt === "string" ? item.exitedAt : null,
        exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
        signal: Number.isInteger(item.signal) ? item.signal : null,
        cols: item.cols,
        rows: item.rows,
        transcriptBytes,
        lastViewedAt: restoredAt,
        lastOutputAt: transcriptMtimeMs,
        hooksReady: true,
        host: "foreign",
        readOnly: "foreign",
        purpose: cleanTerminalPurpose(item.purpose),
        foreignEntry: structuredClone(item),
      });
    }

    // The full default shape lives in registry.newSession; restore passes the
    // per-field NORMALIZED subset (the normalizers stay here, the shape does not).
    // hooksReady:true and the persisted agent*/hot/activity fields are the only
    // divergences from a fresh session.
    return newSession({
      id: item.id,
      cwd: typeof item.cwd === "string" ? item.cwd : os.homedir(),
      shell: typeof item.shell === "string" ? item.shell : agentShell() || userShell(),
      createdAt,
      exitedAt: typeof item.exitedAt === "string" ? item.exitedAt : null,
      exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
      signal: Number.isInteger(item.signal) ? item.signal : null,
      cols: item.cols,
      rows: item.rows,
      transcriptBytes,
      lastViewedAt: restoredAt,
      lastOutputAt: transcriptMtimeMs,
      hooksReady: true,
      agentResume: normalizeAgentResume(item.agentResume),
      agentInvocationToken: cleanAgentInvocationToken(item.agentInvocationToken),
      agentRetiredInvocationTokens: new Set(
        lastRetiredInvocationToken ? [lastRetiredInvocationToken] : [],
      ),
      agentLastSignalEpisodeTs:
        typeof item.agentLastSignalEpisodeTs === "number" &&
        Number.isFinite(item.agentLastSignalEpisodeTs)
          ? item.agentLastSignalEpisodeTs
          : null,
      agentLastSignalSpoolKey: cleanAgentSignalSpoolKey(item.agentLastSignalSpoolKey),
      agentLastSignalSpoolMtimeMs:
        typeof item.agentLastSignalSpoolMtimeMs === "number" &&
        Number.isFinite(item.agentLastSignalSpoolMtimeMs)
          ? item.agentLastSignalSpoolMtimeMs
          : null,
      aiPendingDoneAt:
        typeof item.agentDonePendingAt === "number" &&
        Number.isFinite(item.agentDonePendingAt)
          ? item.agentDonePendingAt
          : null,
      aiPendingDoneEpisodeTs:
        typeof item.agentDonePendingEpisodeTs === "number" &&
        Number.isFinite(item.agentDonePendingEpisodeTs)
          ? item.agentDonePendingEpisodeTs
          : null,
      aiPendingDoneSpoolKey: cleanAgentSignalSpoolKey(item.agentDonePendingSpoolKey),
      aiPendingDoneSpoolMtimeMs:
        typeof item.agentDonePendingSpoolMtimeMs === "number" &&
        Number.isFinite(item.agentDonePendingSpoolMtimeMs)
          ? item.agentDonePendingSpoolMtimeMs
          : null,
      aiPendingDoneMode:
        ["stale-background", "stale-background-fallback", "cursor-turn-settle"].includes(
          item.agentDonePendingMode,
        )
          ? item.agentDonePendingMode
          : null,
      hotLastFinishTs:
        typeof item.hotLastFinishTs === "number" && Number.isFinite(item.hotLastFinishTs)
          ? item.hotLastFinishTs
          : null,
      hotWaitOrigin: ["prompt", "message"].includes(item.hotWaitOrigin) ? item.hotWaitOrigin : null,
      activity:
        item.activity && typeof item.activity === "object"
          ? { ...defaultTerminalActivity(createdAt), ...item.activity, pulseUntil: null }
          : defaultTerminalActivity(createdAt),
      // A missing or "dtach" host is legacy: read-only while its master lives
      // (markLegacyDtachReadOnly), migrated on proof of death
      // (migrateDeadDtachSession), its host kept as read until a verdict.
      host: hostKind === "ptyhost" ? "ptyhost" : "dtach",
      migratedFrom: item.migratedFrom === "dtach" ? "dtach" : null,
      purpose: cleanTerminalPurpose(item.purpose),
      tokenEnv: item.tokenEnv === 1 ? 1 : null,
      hibernatedAt:
        item.host === "ptyhost" && typeof item.hibernatedAt === "string" && Number.isFinite(Date.parse(item.hibernatedAt))
          ? item.hibernatedAt
          : null,
      // Its record (5.22), kept only beside a kept hibernatedAt.
      hibernation:
        item.host === "ptyhost" && typeof item.hibernatedAt === "string" && Number.isFinite(Date.parse(item.hibernatedAt))
          ? cleanHibernationRecord(item.hibernation)
          : null,
      // The entry as read, so a save keeps the keys this version does not know.
      registryRaw: fromFile ? registryRawEntry(item) : null,
    });
  }

  // Merge the persisted registry with any LIVE ptyhost daemons it no longer knows
  // about (a torn/quarantined terminals.json). rediscover is a no-op when the
  // registry already covers every daemon, so the normal boot path is unchanged.
  // Every entry is normalized BEFORE rediscovery runs: one that throws is
  // dropped, so its id stays out of knownIds and a live daemon behind it is
  // still re-adopted, and the file is moved aside once (legacy card key), so
  // the save below writes the entries that did restore without destroying the
  // only copy of the one that did not.
  const prepared = [];
  let failedEntries = 0;
  let failedError = "";
  let fileEntries = 0;
  for (const item of loadTerminalRegistry()) {
    if (!item || typeof item.id !== "string") continue;
    fileEntries += 1;
    try {
      prepared.push(restoredSessionFromItem(item, { fromFile: true }));
    } catch (error) {
      failedEntries += 1;
      failedError ||= error?.name || "Error";
    }
  }
  if (failedEntries) {
    quarantineTerminalRegistry(
      `had ${failedEntries} ${failedEntries === 1 ? "entry" : "entries"} that could not be restored (${failedError})`,
    );
  }
  const knownIds = new Set(prepared.map((session) => session.id));
  const rediscovered = rediscoverPtyhostSessions(knownIds);
  for (const item of rediscovered) {
    prepared.push(restoredSessionFromItem(item, { fromFile: false }));
  }
  restoreHealthFacts = Object.freeze({ fileEntries, failedEntries, rediscovered: rediscovered.length });
  for (const session of prepared) {
    // An exited legacy entry needs no probe: no master can exist and nothing
    // respawns, so it is re-tagged ptyhost now (its pane shows the exit). Here,
    // not in restoredSessionFromItem (no side effects there), and before the
    // boot save below, so the backup holds the file as read.
    if (session.host === "dtach" && session.exitedAt) migrateDeadDtachSession(session, "exited");

    // A ptyhost shell may have exited while the server was down: the daemon
    // left a durable exit record with the REAL exit code.
    if (session.host === "ptyhost" && !session.exitedAt) {
      const record = readPtyhostExitRecord(session.id);
      if (record) {
        session.exitedAt =
          typeof record.exitedAt === "string" ? record.exitedAt : new Date().toISOString();
        session.exitCode = Number.isInteger(record.exitCode) ? record.exitCode : null;
        session.signal = Number.isInteger(record.signal) ? record.signal : null;
      }
    }

    // The server never writes a transcript (4.14 removed the last writer, the
    // dtach capture): a ptyhost daemon seals its own file at incarnation start,
    // and composeSessionReplay seals every READ in memory, so a live legacy
    // master's transcript stays as its master wrote it.

    // Allocate the mirror at the persisted geometry so a boot-window viewer
    // can wait on it. Do not seed here: listen() must return first. Non-exited
    // ptyhost sessions are pending-splice: a live daemon's HISTORY seeds them
    // (seeding ~1GB of tails twice was the restart stall), a dead one leaves
    // them dormant. Everything else is dormant: a non-exited legacy entry seeds
    // from disk after listen; exited sessions (a ptyhost exit record was read
    // above) seed on first view or decision read.
    session.screen = createTerminalScreen({ cols: session.cols, rows: session.rows });
    session.mirrorSeed = !session.screen
      ? "seeded"
      : sessionAwaitsHistorySplice(session)
        ? "pending-splice"
        : "dormant";
    session.mirrorDormantReason =
      session.mirrorSeed === "dormant"
        ? session.readOnly
          ? "foreign"
          : session.exitedAt
            ? "exited"
            : session.hibernatedAt
              ? "hibernated"
              : "boot"
        : null;
    // A hibernated session's daemon is gone by construction and a wake brings
    // a fresh shell: its seed carries the fresh-shell reset (I4).
    if (session.hibernatedAt && !session.exitedAt) session.freshShellResetPending = true;

    // A legacy session's master: alive makes it read-only, dead migrates it to
    // ptyhost (no spawn: the next view respawns it), both in the probe's own
    // callback; unknown (a timeout or a connect error that proves nothing)
    // stays legacy and is probed again on view.
    if (session.host === "dtach" && !session.exitedAt) startDtachLivenessProbe(session, "boot");

    // Markers stopped at the restart, so live state can't be trusted yet:
    // downgrade running/waiting to idle (keeping kind/command) and let
    // rederiveRestoredAgentSessions re-arm observation for agents still alive
    // in their daemon: their busy output re-promotes to "running" (and later
    // "finished") without firing a stale completion notification at boot.
    if (["running", "waiting"].includes(session.activity.state)) {
      session.activity.state = "idle";
    }
    // An API-error stop (activity.stop) lives only on the finish it was
    // attached to: one an older server carried into a later state or finish
    // (it keeps unknown keys) is stale, and Continue must never type into it.
    const restoredStop = session.activity.stop;
    if (
      restoredStop !== undefined &&
      (session.activity.state !== "finished" ||
        restoredStop?.finishedAt !== session.activity.updatedAt)
    ) {
      delete session.activity.stop;
    }
    terminals.set(session.id, session);
    restored.push(session);
  }

  saveTerminalRegistry();
  // The migration backup copies the boot's bytes only for this boot's own
  // verdicts (the exited re-tags above, the boot probes' callbacks, which run
  // before this settles); then the registry drops them, and a later view-time
  // migration backs up the file as it is then. The probes never reject.
  Promise.allSettled(restored.map((session) => session.dtachRestoreProbe).filter(Boolean)).then(() =>
    registry.releaseDtachBootBytes(),
  );
  // Start process-table reconciliation immediately. A fast viewer is allowed to wait on this promise,
  // but never to respawn a dead host from stale persisted foreground state.
  const rawAgentBootReconcilePromise = hooks.rederiveRestoredAgentSessions(restored);
  const testAgentBootReconcileDelayMs = TASKS_TEST ? readRow("test.agentBootReconcileDelayMs") : 0;
  // Test-only hold: keep the externally-visible restore barrier pending after
  // the real process scan settles. This makes the narrow signal/WAL regression
  // deterministic without slowing or replacing the process-table proof itself.
  const agentBootReconcilePromise = testAgentBootReconcileDelayMs
    ? Promise.all([
        rawAgentBootReconcilePromise,
        new Promise((resolve) =>
          setTimeout(resolve, testAgentBootReconcileDelayMs),
        ),
      ]).then(() => undefined)
    : rawAgentBootReconcilePromise;
  for (const session of restored) {
    session.agentBootReconcilePromise = agentBootReconcilePromise;
  }
  agentBootReconcilePromise.finally(() => {
    for (const session of restored) {
      if (session.agentBootReconcilePromise === agentBootReconcilePromise) {
        session.agentBootReconcilePromise = null;
      }
      hooks.resumePersistedAgentDoneConfirmation(session);
    }
  });

  // Eagerly re-attach ONLY to sessions whose host survived (server restart):
  // the daemon keeps capturing regardless; the eager attach just resumes live
  // streaming and activity markers. Sessions whose host is gone (reboot, or the shell
  // exited) have no output to lose — they attach lazily on the next view, so
  // a reboot doesn't thunder-herd N fresh shells nobody asked for
  // (attachPtyhost with respawn:false stays dormant on a dead daemon).
  return restored;
}

function startRestoredTerminalAttach(restored) {
  // Restart timing (log-only): the immediate below fires after this synchronous
  // block and every microtask it chains — a dead daemon's pool attach settles
  // dormant (no seed) without I/O, so those run first while slots are free. It is
  // "first free", not "all restored" (the pool's drained mark) nor "all parsed"
  // (mirrors parse their seeds later in write callbacks; the settle mark).
  bootMark("restore attach start", { sessions: restored.length });
  setImmediate(() => bootMark("event loop first free"));
  // Item 10b: background parsing waits for the viewer that is about to
  // reconnect (the browser probes every 100 ms). Armed BEFORE the eager seeds
  // below, so their first ops park before entering xterm and the WebSocket
  // upgrade sees an idle loop; the pool's splices get no token meanwhile.
  // Released by the first viewer demand (a hand-off), the first replay, the
  // cap (re-armed at `restore attach queued`) or shutdown.
  if (MIRROR_DEMAND_BOOT_HOLD_MS > 0 && restored.some((s) => s.screen && !s.closed)) {
    beginBootHold(MIRROR_DEMAND_BOOT_HOLD_MS);
  }
  // A non-exited legacy entry's mirror seeds eagerly from disk, synchronously
  // (forced budget jobs). Exited, hibernated and read-only sessions stay
  // dormant until a view or a decision read.
  let diskSeeded = 0;
  let exitedDormant = 0;
  for (const session of restored) {
    if (session.mirrorSeed !== "dormant") continue; // pending-splice → the pool; promoted already
    if ((session.exitedAt || session.hibernatedAt || session.readOnly) && MIRROR_LAZY_SEED) {
      exitedDormant += 1;
      continue;
    }
    seedMirrorNow(session, "boot");
    diskSeeded += 1;
  }
  // A legacy session migrated this boot (its boot probe proved the master
  // dead before this ran) has no daemon to re-adopt: its first view spawns one.
  const restoredPtyhostSessions = restored.filter(
    (session) =>
      !session.closed &&
      !session.exitedAt &&
      !session.hibernatedAt &&
      !session.dtachMigratedAt &&
      session.host === "ptyhost",
  );
  // Capture is already safe in each daemon, so these re-adoptions can queue;
  // the fair scheduler bounds peak replay memory without letting an early
  // wedged daemon starve the rest of the inventory. Started AFTER listen()
  // so HTTP comes up before the HISTORY herd.
  startPtyhostRestoreAttachPool(restoredPtyhostSessions);
  bootMark("restore attach queued", {
    diskSeeded,
    poolSessions: restoredPtyhostSessions.length,
    dormant: exitedDormant,
    lazy: MIRROR_LAZY_SEED ? 1 : 0,
    seedConcurrency: seedBudget.stats().limit,
    demandHoldMs: MIRROR_DEMAND_HOLD_MS,
  });
  // The cap counts from when the server can answer a viewer, not from before
  // the synchronous seed loop above.
  rearmBootHoldCap();

  if (restored.length) {
    log.info(
      `Restored ${restored.length} terminal session${restored.length === 1 ? "" : "s"} (live sessions re-attach eagerly; dead and exited mirrors seed on first view).`,
    );
  }
}

// A legacy dtach master that still runs accepts connections on its socket;
// after a reboot the socket file is stale (connection refused) or gone. The probe never sends an attach packet, so the master treats it as a
// client that left immediately — no WINCH poke, no redraw. Tri-state result:
// true = alive, false = PROVABLY dead (`deadCodes`: no socket there, or
// nothing listening on it), null = unknown: a timeout (a boot-busy event loop
// can starve the connect callback past the inactivity window) or any other
// connect error (EACCES, EMFILE, EAGAIN: this process's trouble, not the
// master's). Only false migrates the session and lets a view start a shell;
// true makes it read-only.
function dtachMasterAlive(socketPath) {
  const deadCodes = new Set(["ENOENT", "ENOTDIR", "ENOTSOCK", "ECONNREFUSED"]);
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      // Probe seam (probe-dtach-migrate): the verdict, not the connect, is held.
      if (DTACH_PROBE_TEST_DELAY_MS) setTimeout(() => resolve(alive), DTACH_PROBE_TEST_DELAY_MS);
      else resolve(alive);
    };
    const probe = net.createConnection(socketPath);
    probe.once("connect", () => done(true));
    probe.once("error", (error) => done(deadCodes.has(error?.code) ? false : null));
    // A loop that was blocked past the window runs timers before the pending
    // connect callback that already holds the answer: give that one turn
    // (setImmediate runs after it) before calling the result unknown.
    probe.setTimeout(1000, () => setImmediate(() => done(null)));
  });
}

return { abortPendingSpawns, hostBlockedState, supportedHostProtocols, applyTerminalGeometry, attachTerminalPty, beginViewerDemand, broadcastTerminalGeometry, broadcastTerminalMessage, closeTerminalSession, hibernateTerminalSession, wakeTerminalSession, hostSocketForms, composeSessionReplay, createTerminalSession, deliverTerminalMessage, endViewerDemand, isEphemeralTerminalInput, markFirstViewerReplay, mirrorForRead, mirrorPendingSplice, mirrorSeedStats, mirrorStatsFor, terminalDiagnostics, needsPtyhostAttach, normalizeTerminalOutput, promoteMirrorForViewer, ptyhostDaemonAlive, releaseMirrorDemands, restoreTerminalSessions, retentionFacts, runViewerSnapshot, sendTerminalKey, sendTerminalMessage, sessionSocketPath, startRestoredTerminalAttach, terminalGeometryMessage, transcriptPathForId, waitForAgentBootReconcile, whenRestoreSettled, setHooks };
}
