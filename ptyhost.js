// ptyhost.js — per-terminal detached pty host (P5).
//
// Spawned by server.js with detached:true (setsid — experimentally proven to
// survive `launchctl kickstart -k` AND `launchctl bootout` of the server's
// launchd job with zero output gap). It owns the terminal completely:
//   - hosts node-pty directly (no dtach: no attach-clear, no [detached]
//     death-rattle, no output discard — ever),
//   - is the SOLE writer and trimmer of the transcript file, so capture is
//     decoupled from the server's LIFETIME, not just from viewing — output
//     produced while the server is down (deploys, crashes) is on disk when
//     the server comes back,
//   - serves one unix socket; the server attaches as a client and splices
//     history + live stream via cumulative byte offsets (see
//     ptyhost-protocol.js).
//
// Deliberately dumb: raw bytes in, raw bytes out. No marker parsing, no
// normalization, no activity logic — everything that churns stays in the
// server. A running daemon keeps executing the code it was spawned with until
// its shell exits, so behavior changes here also require a rollout plan for
// already-live daemons; prefer server-side mitigations when possible.
//
// NOTE: no process.title — pkill/ps matching by the unique --sock argv path
// is load-bearing (server close, agent rederivation, probe cleanup), and on
// darwin process.title REPLACES the visible argv.
import fsSync from "node:fs";
import net from "node:net";
import path from "node:path";
import * as pty from "@homebridge/node-pty-prebuilt-multiarch";
import {
  Deframer,
  FRAME,
  PTYHOST_PROTOCOL_VERSION,
  encodeFrame,
  encodeJsonFrame,
  encodeU64,
} from "./ptyhost-protocol.js";
import {
  composeTailReplay,
  readTailReplay,
  transcriptTrimHighWater,
  DEFAULT_TRANSCRIPT_TAIL_BYTES,
} from "./transcript-lib.js";
import { rawEnv } from "./config/env.js";

// Restart preflight (restart-preflight.js): `node ptyhost.js --import-check`
// links and evaluates this daemon's import graph (node-pty included), then exits
// here, before it parses argv or opens a socket, transcript or pty. Keep it the
// first statement after the imports, verbatim (the preflight looks for it).
if (process.argv[2] === "--import-check") process.exit(0);

function parseArgv(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--")) usageExit(`unexpected argument: ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  return args;
}

function usageExit(message) {
  console.error(`ptyhost: ${message}`);
  process.exit(2);
}

const args = parseArgv(process.argv.slice(2));
for (const required of [
  "id",
  "sock",
  "transcript",
  "pidfile",
  "exitfile",
  "shell",
  "cwd",
  "cols",
  "rows",
]) {
  if (!args[required]) usageExit(`missing --${required}`);
}

const ID = args.id;
const SOCK = args.sock;
const TRANSCRIPT = args.transcript;
const PIDFILE = args.pidfile;
const EXITFILE = args.exitfile;
const COLS = Math.max(2, Number(args.cols) || 0);
const ROWS = Math.max(1, Number(args.rows) || 0);
const TAIL_BYTES = Math.max(1 << 20, Number(args["tail-bytes"]) || DEFAULT_TRANSCRIPT_TAIL_BYTES);
const TRIM_HIGH_WATER = transcriptTrimHighWater(TAIL_BYTES);
const BUFFER_BYTES = Math.max(64 * 1024, Number(args["buffer-bytes"]) || 8 * 1024 * 1024);
const OUTPUT_CHUNK = 256 * 1024;
// node-pty's public write() funnels into a tty.ReadStream. On macOS that path
// can busy-loop inside libuv when the nonblocking pty input queue returns
// EAGAIN: a TUI that temporarily stops reading (Claude's mouse-any mode can
// fill the ~1KB queue with hover reports) then pegs this daemon at 100% and
// prevents it from servicing output or its control socket. Write the exposed
// pty fd ourselves so EAGAIN returns to JS, and bound each pump turn so even a
// writable pty cannot monopolize the daemon.
const PTY_INPUT_WRITE_CHUNK = 512;
const PTY_INPUT_TURN_BYTES = 16 * 1024;
const PTY_INPUT_TURN_WRITES = 64;
const PTY_INPUT_RETRY_MS = 4;
// probe-ptyhost's seam, on argv (the server passes it for
// SCRIPTORIUM_PTYHOST_TEST_LEGACY_INPUT_WRITER=1): this daemon reads no env.
const ADVERTISE_NONBLOCKING_INPUT_WRITER = args["test-legacy-input-writer"] !== "1";
// probe-ptyhost-version's seam (5.12), on argv: the protocol version this
// daemon reports in HELLO. The server passes --test-hello-v only on a probe
// instance off the default state dir (SCRIPTORIUM_TEST_PTYHOST_HELLO_V); without
// it (every live spawn) HELLO says PTYHOST_PROTOCOL_VERSION, as before.
const HELLO_VERSION = /^\d+$/.test(args["test-hello-v"] ?? "") ? Number(args["test-hello-v"]) : PTYHOST_PROTOCOL_VERSION;
// How long the cached HISTORY frame outlives its last send (5.21, getHistoryFrame).
// probe-bighistory's seam, on argv: the server passes --history-cache-ttl-ms
// only on a probe instance off the default state dir
// (SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS). Absent or malformed (not a whole
// number of ms in 1..2^31-1, setTimeout's range) is the default, 30 s.
const HISTORY_CACHE_TTL_DEFAULT_MS = 30_000;
const HISTORY_CACHE_TTL_MS = (() => {
  const raw = args["history-cache-ttl-ms"] ?? "";
  const ms = /^\d{1,10}$/.test(raw) ? Number(raw) : 0;
  return ms >= 1 && ms <= 2 ** 31 - 1 ? ms : HISTORY_CACHE_TTL_DEFAULT_MS;
})();

const log = (line) => console.log(`${new Date().toISOString()} [${ID.slice(0, 8)}] ${line}`);

// macOS caps sun_path at 104 bytes (NUL included), so listen() fails with
// EINVAL on a longer --sock. Refuse it here, before the pty exists, so the
// failure is one clear line and never an orphan shell. The server names
// long-path sockets through a short /tmp alias (config.js ptyhostSockDir, the
// same 103-byte budget), so only a stale or hand-built argv lands here.
const SOCK_PATH_MAX_BYTES = 103;
if (Buffer.byteLength(SOCK) > SOCK_PATH_MAX_BYTES) {
  console.error(
    `ptyhost: --sock is ${Buffer.byteLength(SOCK)} bytes, over the ${SOCK_PATH_MAX_BYTES}-byte unix socket path limit: ${SOCK}`,
  );
  process.exit(12);
}

// The pid file and the trimmed transcript: both private (0600), and the mode is
// set on the tmp before the rename so a trim never reopens the transcript wider.
function writeFileAtomic(filePath, contents) {
  const tmp = `${filePath}.tmp`;
  fsSync.writeFileSync(tmp, contents, { mode: 0o600 });
  fsSync.chmodSync(tmp, 0o600); // a leftover tmp keeps its old mode through writeFileSync
  fsSync.renameSync(tmp, filePath);
}

// --- Singleton bind -----------------------------------------------------------
// If another live daemon owns this session's socket, defer to it (exit 11 —
// the server attaches instead). A refused/missing socket is stale: take over.
function socketAlive(sockPath) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(alive);
    };
    const probe = net.createConnection(sockPath);
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(1000, () => done(false));
  });
}

if (await socketAlive(SOCK)) {
  log(`another ptyhost owns ${SOCK}; deferring`);
  process.exit(11);
}
try {
  fsSync.unlinkSync(SOCK);
} catch {
  /* no stale socket */
}

// --- Transcript ----------------------------------------------------------------
// totalWritten is the cumulative offset space: initialized to the existing
// file size, advanced by every append, NEVER rewound by trims — so the splice
// contract (HISTORY.endOffset → first OUTPUT.startOffset) needs no trim math.
fsSync.mkdirSync(path.dirname(TRANSCRIPT), { recursive: true, mode: 0o700 });
let fileLen = 0;
try {
  fileLen = fsSync.statSync(TRANSCRIPT).size;
} catch {
  fileLen = 0;
}
// 0600: a transcript holds everything the terminal showed. The mode applies only
// when this open creates the file; the server's boot chmod tightens older ones.
let fd = fsSync.openSync(TRANSCRIPT, "a", 0o600);
if (fileLen > 0) {
  // A previous incarnation may have died mid-escape-sequence (SIGKILL,
  // reboot): a string terminator seals any dangling OSC/DCS ON DISK so every
  // later read — history splice, raw kill-switch replay — can't swallow what
  // this incarnation appends after the tear. A bare ST is a no-op otherwise.
  fsSync.writeSync(fd, "\x1b\\");
  fileLen += 2;
}
let totalWritten = fileLen;
let trimGen = 0;
let transcriptErrorLogged = false;

function trimTranscript() {
  try {
    const buffer = fsSync.readFileSync(TRANSCRIPT);
    if (buffer.length <= TAIL_BYTES) {
      fileLen = buffer.length;
      return;
    }
    const { prelude, kept } = composeTailReplay(buffer, TAIL_BYTES);
    const next = Buffer.concat([Buffer.from(prelude, "latin1"), kept]);
    writeFileAtomic(TRANSCRIPT, next);
    // The old fd points at the unlinked inode — reopen on the new file.
    fsSync.closeSync(fd);
    fd = fsSync.openSync(TRANSCRIPT, "a", 0o600);
    fileLen = next.length;
    trimGen += 1;
    log(`trimmed transcript to ${fileLen} bytes (gen ${trimGen})`);
    if (client) {
      clientWrite(encodeJsonFrame(FRAME.TRIMMED, { trimGen, keptBytes: fileLen }));
    }
  } catch (error) {
    log(`trim failed: ${error.message}`);
  }
}

// The framed HISTORY is byte-identical for every client until the next append
// or trim, so cache it. A reconnect (even a storm) then costs ONE socket.write
// of a shared buffer instead of re-reading the file + re-composing the tail
// per connect — the GC thrash under the daemon's 64MB heap cap that was the
// other half of the 2026-06-23 spin (back-to-back mark-compact GC). Keyed on
// (totalWritten, trimGen): an append advances totalWritten and a trim
// advances trimGen (content changes without totalWritten moving), so a stale
// tail can never be served. The cached frame embeds totalWritten as its
// endOffset, which equals the HELLO written in the same synchronous connect
// turn — the gapless-splice contract is preserved.
//
// The cache is released once no send of it has been queued for
// HISTORY_CACHE_TTL_MS (5.21): kept for a daemon's whole life, a
// tail-cap-sized frame stayed referenced in every daemon that ever served a
// HISTORY. Each send counts itself in the entry's `sending` and settles once,
// on whichever comes first of the write callback (drained, or failed: a
// destroyed socket calls it with an error) and the socket's close (a
// backstop). The TTL runs from the last settle and the frame goes only with no
// send pending, never at the write itself: a frame still queued on a socket
// is pinned by that socket, so releasing it then would free nothing and make
// the next connect compose a second copy. A reconnect inside the TTL still
// hits the cache (a storm costs one compose, the 2026-06-23 reason above); one
// after it recomposes from disk, correct either way, only slower. Releasing
// drops the reference only: V8 frees the Buffer at its next major GC. A 30 MiB
// compose sets one off itself; one of the default 10 MiB tail may not, and an
// idle daemon then keeps the released frame allocated until something brings a
// GC (a later compose does, a line of output does not). A forced gc() here
// frees it, but macOS keeps most of a freed block that size in the footprint
// until the system reclaims it minutes later, so it is not done (measured:
// docs/reference/ptyhost-history-cache.md#memory).
//
// One timer for the whole daemon: each settle restarts it, so a storm never
// piles timers up. A settle for a frame no longer cached (a newer one
// replaced it, or it was released) changes nothing, so a superseded link's
// late settle can't count against the newer frame's sends. The timer is
// unref'd (never keeps the daemon alive) and holds nothing: whatever it finds
// cached is the frame whose settle armed it or a newer one whose own send is
// still counted (that send's settle restarts the timer), so `sending` alone
// decides.
let historyFrameCache = null; // { totalWritten, trimGen, frame, serial, sending }
let historyFrameSerial = 0;
let historyReleaseTimer = null;

function settleHistorySend(serial) {
  const entry = historyFrameCache;
  if (entry?.serial !== serial) return;
  entry.sending -= 1;
  if (historyReleaseTimer) clearTimeout(historyReleaseTimer);
  historyReleaseTimer = setTimeout(releaseHistoryCache, HISTORY_CACHE_TTL_MS);
  historyReleaseTimer.unref();
}

function releaseHistoryCache() {
  historyReleaseTimer = null;
  const entry = historyFrameCache;
  // A send still pending holds the frame (it is pinned by its socket anyway);
  // its settle restarts the TTL.
  if (!entry || entry.sending > 0) return;
  historyFrameCache = null;
  try {
    log(`history cache released (${entry.frame.length - HISTORY_HEAD_BYTES} bytes, unused ${HISTORY_CACHE_TTL_MS} ms)`);
  } catch {
    /* a log write must never throw out of a timer (uncaught = the shell dies) */
  }
}

// The HISTORY frame: encodeFrame's header (the type byte, the u32 payload
// length) and the u64 endOffset, then the replay tail, which readTailReplay
// reads into the frame's own buffer, so a compose allocates it once.
const HISTORY_HEAD_BYTES = 5 + 8;
function composeHistoryFrame() {
  let frame;
  try {
    // Clamp below MAX_FRAME_PAYLOAD (64MB): an operator-raised tail cap must
    // degrade to a shorter history, never to a handshake that can't frame.
    frame = readTailReplay(TRANSCRIPT, Math.min(TAIL_BYTES, 48 * 1024 * 1024), HISTORY_HEAD_BYTES);
  } catch {
    frame = Buffer.allocUnsafe(HISTORY_HEAD_BYTES);
  }
  frame[0] = FRAME.HISTORY;
  frame.writeUInt32LE(frame.length - 5, 1);
  frame.writeBigUInt64LE(BigInt(totalWritten), 5);
  return frame;
}

// Returns the cache entry and whether it was a hit.
function getHistoryFrame() {
  if (
    historyFrameCache &&
    historyFrameCache.totalWritten === totalWritten &&
    historyFrameCache.trimGen === trimGen
  ) {
    return { entry: historyFrameCache, hit: true };
  }
  historyFrameSerial += 1;
  historyFrameCache = { totalWritten, trimGen, frame: composeHistoryFrame(), serial: historyFrameSerial, sending: 0 };
  return { entry: historyFrameCache, hit: false };
}

// Queue the HISTORY on a fresh connection, counted in the entry's `sending`
// until it settles, once (settleHistorySend). The write callback's error is
// ignored here: the socket's own error listener (the connect handler) handles
// it. Its own function so that no closure in the connect handler's scope
// (they live as long as the socket) can capture the frame. Returns what the
// attach log line reports.
function sendHistory(socket) {
  const { entry, hit } = getHistoryFrame();
  const serial = entry.serial;
  entry.sending += 1;
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    socket.off("close", settle);
    settleHistorySend(serial);
  };
  socket.once("close", settle);
  socket.write(entry.frame, settle);
  return { bytes: entry.frame.length - HISTORY_HEAD_BYTES, hit };
}

// --- The pty --------------------------------------------------------------------
let tearingDown = false;
let exitInfo = null; // set at shell exit; HELLOs in the drain window carry it
const startedAt = new Date().toISOString();

const ptyProcess = pty.spawn(args.shell, [], {
  name: "xterm-256color",
  cols: COLS,
  rows: ROWS,
  cwd: args.cwd,
  // The server prepared the full shell env at spawn (childEnv's `terminal`
  // purpose); rawEnv() is that env, read through config/env.js, which loads no
  // file (probe-child-env: no config.js in this module's import graph).
  env: rawEnv(),
});

// Byte-preserving input FIFO for this daemon's lifetime. Deframer payloads are stable Buffer
// views (it never mutates received chunks), so retaining them does not require
// a copy. Partial writes advance only the head offset; EAGAIN retains every
// byte and retries later. There is deliberately no silent drop cap here:
// ordinary input and paste contents are user data and must stay ordered. A
// future credit/ACK protocol can bound connected producers across takeovers.
const ptyInputQueue = [];
let ptyInputHeadIndex = 0;
let ptyInputHeadOffset = 0;
let ptyInputQueuedBytes = 0;
let ptyInputPumpScheduled = false;
let ptyInputClosed = false;

function hasPendingPtyInput() {
  return ptyInputHeadIndex < ptyInputQueue.length;
}

function schedulePtyInputPump(delayMs = 0) {
  if (
    ptyInputPumpScheduled ||
    !hasPendingPtyInput() ||
    ptyInputClosed ||
    tearingDown ||
    exitInfo
  ) {
    return;
  }
  ptyInputPumpScheduled = true;
  const run = () => {
    ptyInputPumpScheduled = false;
    pumpPtyInput();
  };
  if (delayMs > 0) {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
  } else {
    setImmediate(run);
  }
}

function pumpPtyInput() {
  // A retry may already be scheduled when the shell exits or teardown starts.
  // Never touch the stale master fd from that callback.
  if (ptyInputClosed || tearingDown || exitInfo) return;
  let turnBytes = 0;
  let turnWrites = 0;
  while (
    hasPendingPtyInput() &&
    turnBytes < PTY_INPUT_TURN_BYTES &&
    turnWrites < PTY_INPUT_TURN_WRITES
  ) {
    const head = ptyInputQueue[ptyInputHeadIndex];
    const remaining = head.length - ptyInputHeadOffset;
    const length = Math.min(
      remaining,
      PTY_INPUT_WRITE_CHUNK,
      PTY_INPUT_TURN_BYTES - turnBytes,
    );
    let written;
    try {
      written = fsSync.writeSync(
        ptyProcess.fd,
        head,
        ptyInputHeadOffset,
        length,
      );
    } catch (error) {
      if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") {
        schedulePtyInputPump(PTY_INPUT_RETRY_MS);
        return;
      }
      if (error?.code === "EIO" || error?.code === "EBADF") {
        // The slave side has closed. node-pty's onExit normally follows, but it
        // may race this write. Retain the queue until daemon teardown,
        // stop touching the stale fd while node-pty delivers the exit event.
        ptyInputClosed = true;
        log(
          `pty input closed (${error.code}) with ${ptyInputQueuedBytes} queued bytes; awaiting shell exit`,
        );
        return;
      }
      throw error;
    }
    // A zero-byte nonblocking write made no progress. Treat it like EAGAIN so
    // a surprising platform behavior cannot turn this pump into a spin loop.
    if (written <= 0) {
      schedulePtyInputPump(PTY_INPUT_RETRY_MS);
      return;
    }
    ptyInputHeadOffset += written;
    turnBytes += written;
    turnWrites += 1;
    ptyInputQueuedBytes -= written;
    if (ptyInputHeadOffset === head.length) {
      ptyInputHeadIndex += 1;
      ptyInputHeadOffset = 0;
      if (ptyInputHeadIndex === ptyInputQueue.length) {
        ptyInputQueue.length = 0;
        ptyInputHeadIndex = 0;
      } else if (
        ptyInputHeadIndex >= 1024 &&
        ptyInputHeadIndex * 2 >= ptyInputQueue.length
      ) {
        // Amortized compaction: never shift once per tiny mouse/key frame.
        ptyInputQueue.splice(0, ptyInputHeadIndex);
        ptyInputHeadIndex = 0;
      }
    }
  }
  if (hasPendingPtyInput()) schedulePtyInputPump();
}

function enqueuePtyInput(payload) {
  if (!payload.length) return;
  ptyInputQueue.push(payload);
  ptyInputQueuedBytes += payload.length;
  schedulePtyInputPump();
}

writeFileAtomic(
  PIDFILE,
  JSON.stringify({ v: 1, pid: process.pid, shellPid: ptyProcess.pid, startedAt, sock: SOCK }),
);
log(`hosting ${args.shell} (shell pid ${ptyProcess.pid}) at ${COLS}x${ROWS}`);

// --- Client (the server) ---------------------------------------------------------
let client = null;

function clientWrite(frame) {
  if (!client) return;
  // The one-time HISTORY burst (the whole tail cap — up to ~48MB) is written
  // straight to the socket at connect and dwarfs BUFFER_BYTES. It is NOT
  // viewer backlog, so it must NOT count toward the overflow drop: otherwise
  // the first live byte after a big HISTORY drops the client mid-handshake and
  // the server reconnects into the same wall forever — the 2026-06-23
  // reconnect storm that pegged the daemon at 99% CPU (any transcript larger
  // than the 8MB buffer could never complete a splice). `historyFloor` is that
  // burst's residue in the send queue; it only DECAYS as the server drains
  // (never rises), so a client that builds NEW backlog past BUFFER_BYTES is
  // still dropped — LOSSLESS, it reconnects and re-splices from its offset.
  // Never pause the pty: that would flow-control the user's live agent for a
  // viewer-side problem.
  if (client.historyFloor > client.writableLength) client.historyFloor = client.writableLength;
  if (client.writableLength - (client.historyFloor || 0) > BUFFER_BYTES) {
    log(
      `client overflow (${client.writableLength} buffered, history floor ${client.historyFloor | 0}); dropping client`,
    );
    dropClient();
    return;
  }
  client.write(frame);
}

function dropClient() {
  const socket = client;
  client = null;
  socket?.destroy();
}

ptyProcess.onData((str) => {
  const bytes = Buffer.from(str, "utf8");
  // (a) DURABLE FIRST: the transcript append precedes the frame, in one
  // synchronous turn — a frame naming bytes [start, start+len) cannot exist
  // before those bytes are on disk. This ordering is the no-loss anchor.
  try {
    fsSync.writeSync(fd, bytes);
    fileLen += bytes.length;
  } catch (error) {
    if (!transcriptErrorLogged) {
      transcriptErrorLogged = true;
      log(`transcript write failed (continuing): ${error.message}`);
    }
  }
  const startOffset = totalWritten;
  totalWritten += bytes.length;
  // (b) frame strictly after the append, re-chunked so one giant write can't
  // monopolize the socket buffer check.
  if (client) {
    for (let at = 0; at < bytes.length && client; at += OUTPUT_CHUNK) {
      const slice = bytes.subarray(at, at + OUTPUT_CHUNK);
      clientWrite(encodeFrame(FRAME.OUTPUT, Buffer.concat([encodeU64(startOffset + at), slice])));
    }
  }
  // (c) trim, possibly notifying the client.
  if (fileLen > TRIM_HIGH_WATER) trimTranscript();
});

ptyProcess.onExit(({ exitCode, signal }) => {
  if (tearingDown) return;
  ptyInputClosed = true;
  const exitedAt = new Date().toISOString();
  exitInfo = { exitCode, signal, exitedAt };
  log(`shell exited (code ${exitCode}, signal ${signal})`);
  // The exit record is the durable tombstone — written BEFORE any frame, so
  // a server that was down at exit time finds the real exit code on disk.
  try {
    writeFileAtomic(EXITFILE, JSON.stringify({ exitCode, signal, exitedAt, totalWritten }));
  } catch (error) {
    log(`exit record write failed: ${error.message}`);
  }
  if (client) {
    clientWrite(encodeJsonFrame(FRAME.EXIT, { exitCode, signal, exitedAt, totalWritten }));
    try {
      client.end();
    } catch {
      /* gone */
    }
  }
  // Drain, then leave. pid/sock are removed; the exit record and transcript
  // stay for the server (closeTerminalSession cleans them up for good).
  setTimeout(() => shutdownDaemon(0), client ? 3000 : 50).unref();
  client?.once("close", () => shutdownDaemon(0));
});

function shutdownDaemon(code) {
  try {
    fsSync.unlinkSync(SOCK);
  } catch {
    /* already gone */
  }
  try {
    fsSync.unlinkSync(PIDFILE);
  } catch {
    /* already gone */
  }
  process.exit(code);
}

// --- Socket server ----------------------------------------------------------------
const server = net.createServer((socket) => {
  if (client) {
    // Newest wins: a fresh server instance replaces a lingering old one.
    log("new connection supersedes the old client");
    try {
      client.write(encodeFrame(FRAME.SUPERSEDED));
    } catch {
      /* old client is already broken */
    }
    dropClient();
  }
  client = socket;
  socket.setNoDelay(true);
  socket.historyFloor = 0;

  // Handshake, in one synchronous turn: HELLO, then HISTORY stamped with
  // endOffset = totalWritten NOW. Any later onData appends first and frames
  // with startOffset = pre-append totalWritten, so the first OUTPUT continues
  // HISTORY exactly — no gap, no overlap, by construction.
  socket.write(
    encodeJsonFrame(FRAME.HELLO, {
      v: HELLO_VERSION,
      pid: process.pid,
      shellPid: ptyProcess.pid,
      cols: ptyProcess.cols,
      rows: ptyProcess.rows,
      totalWritten,
      trimGen,
      startedAt,
      exited: exitInfo,
      // Forward-compatible capability hint. A newly restarted server may
      // re-adopt an older, immutable daemon; it suppresses hover-only motion
      // for those daemons until their shell naturally exits rather than
      // exposing the old node-pty EAGAIN livelock again.
      ...(ADVERTISE_NONBLOCKING_INPUT_WRITER
        ? { inputWriter: "nonblocking-v1" }
        : {}),
    }),
  );
  const history = sendHistory(socket);
  // The HISTORY burst just queued is the handshake, not viewer backlog — mark
  // its residue so clientWrite's overflow drop measures only NEW output piled
  // on top of it (see clientWrite).
  socket.historyFloor = socket.writableLength;
  log(
    `client attached (history ${history.bytes} bytes, offset ${totalWritten}, cache ${history.hit ? "hit" : "miss"})`,
  );

  const deframer = new Deframer(
    (type, payload) => {
      if (client !== socket) return;
      if (type === FRAME.INPUT) {
        enqueuePtyInput(payload);
      } else if (type === FRAME.RESIZE && payload.length >= 4) {
        const cols = Math.max(2, payload.readUInt16LE(0));
        const rows = Math.max(1, payload.readUInt16LE(2));
        try {
          ptyProcess.resize(cols, rows);
        } catch (error) {
          log(`resize failed: ${error.message}`);
        }
      } else if (type === FRAME.KILL) {
        log("kill requested by server");
        ptyProcess.kill();
      } else if (type === FRAME.DETACH) {
        log("client detached cleanly");
        dropClient();
      }
      // Unknown types are ignored (forward compatibility).
    },
    (error) => {
      log(`protocol violation from client: ${error.message}`);
      if (client === socket) dropClient();
    },
  );
  socket.on("data", (chunk) => deframer.push(chunk));
  socket.on("error", () => {
    if (client === socket) client = null;
  });
  socket.on("close", () => {
    if (client === socket) client = null;
  });
});
server.on("error", (error) => {
  log(`socket server error: ${error.message}`);
  // The pty was spawned before listen, and nobody can ever reach this shell
  // now: end it before leaving. SIGKILL, because the daemon exits at once and
  // a shell that ignores SIGHUP (the master's own hangup) would outlive it.
  tearingDown = true;
  ptyInputClosed = true;
  try {
    ptyProcess.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  shutdownDaemon(1);
});
server.listen(SOCK);

// --- Signals -----------------------------------------------------------------------
// SIGTERM = deliberate teardown (closeTerminalSession, machine shutdown):
// kill the shell and exit WITHOUT an exit record — a record here would render
// every post-reboot pane "exited" instead of a lazy respawn with history.
process.on("SIGTERM", () => {
  log("SIGTERM: tearing down");
  tearingDown = true;
  ptyInputClosed = true;
  try {
    ptyProcess.kill();
  } catch {
    /* already gone */
  }
  setTimeout(() => shutdownDaemon(0), 2000).unref();
});
process.on("SIGINT", () => {});
process.on("SIGHUP", () => {});
process.on("uncaughtException", (error) => {
  log(`uncaught: ${error.stack || error.message}`);
  // Best-effort tombstone so the server can tell "daemon bug" from SIGKILL —
  // but a REAL exit record (exitInfo set) and SIGTERM's deliberate
  // no-record state (reboot parity) must always win over it.
  if (!exitInfo && !tearingDown) {
    try {
      writeFileAtomic(
        EXITFILE,
        JSON.stringify({
          exitCode: null,
          signal: null,
          exitedAt: new Date().toISOString(),
          totalWritten,
          hostError: error.message,
        }),
      );
    } catch {
      /* nothing more we can do */
    }
  }
  try {
    ptyProcess.kill();
  } catch {
    /* already gone */
  }
  shutdownDaemon(1);
});
