// Regression probe: a HISTORY larger than the client buffer must not trigger
// the overflow-drop reconnect storm (the 2026-06-23 incident).
//
// Root cause: the daemon writes the whole composed HISTORY (up to the tail
// cap) straight to the socket at connect, so client.writableLength spikes far
// above BUFFER_BYTES. The OLD overflow guard then dropped the client the
// instant the live shell emitted ONE byte after the handshake — before the
// client finished draining HISTORY. The server reconnected into the same wall
// ~5x/sec for hours, re-reading + re-framing the whole transcript each time =
// 99% daemon CPU, frozen capture, an unusable terminal. Any session whose
// transcript exceeded BUFFER_BYTES could never complete a splice if even one
// live byte arrived mid-handshake.
//
// The fix: the one-time HISTORY burst is excluded from the overflow budget via
// a decaying per-connection floor, so a big cold transcript splices while a
// genuinely slow LIVE consumer is still dropped (lossless).
//
// To make this DETERMINISTIC (a real server drains a small HISTORY faster than
// any trickle, hiding the bug), the test stops the server — the detached
// daemon survives — and connects a RAW client that never drains. A multi-MB
// HISTORY then genuinely sits in the daemon's send queue (writableLength >>
// BUFFER_BYTES); a live trickle byte exercises the exact guard. Old code drops
// the raw client; the fix holds it.
//
// The cached HISTORY frame's release (phase 5 increment 5.21): the daemon keeps
// the framed HISTORY only for SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS (200 ms
// here, passed to it as --history-cache-ttl-ms; 30 s live) after its last
// pending send settled (drained, or failed on a destroyed socket), then logs
// "history cache released". Pinned, each against the daemon log (its attach
// line says "cache hit"/"cache miss"):
//   - pure, before any boot: the daemon's one-copy compose (transcript-lib.js
//     readTailReplay) is byte for byte composeTailReplay's tail + prelude, over
//     edge cases and a seeded fuzz; source tripwires for the 30 s default (the
//     parse verbatim), for settleHistorySend returning before the count and the
//     timer on a frame no longer cached (the timer half is pinned only so: such
//     a settle lands in the loop turn of the connect that superseded it, so a
//     restart there could postpone a release by that turn, which nothing can
//     observe), and for terminal-host.js reading the seam only on a probe
//     instance off the default state dir; a daemon spawned without the flag
//     still hits its cache 1.5 s after a drained send, then (checked last, it
//     idles beside the rest with that client attached and reading) releases
//     once, "unused 30000 ms", 30 to 30.75 s after that attach, the client
//     still attached (a frame that small never fills the socket, so only the
//     write callback, never a 'drain' event, can settle it); and a bare daemon
//     queuing a 16 MiB frame on three clients that never read (a miss, two
//     hits) grows its RSS by about one frame, never one per send (a copy per
//     send or at the compose shows as 1.85x);
//   - the server's own attach releases it after the TTL;
//   - a raw client that never reads holds the HISTORY undrained: no release
//     while it stays (the release is never armed at the write itself), and
//     destroying it mid-HISTORY still releases the cache (its failed write
//     settles the send; the socket's close listener is a backstop Node never
//     reaches first, which no check can tell apart);
//   - a raw client that drains and stays attached: released after the TTL
//     while it is still attached (drain-armed);
//   - a reconnect after the release: its recomposed HISTORY ends at HELLO's
//     totalWritten, the first OUTPUT continues it exactly, the OUTPUT runs are
//     contiguous, and HISTORY + OUTPUT is byte-identical to the transcript;
//   - with the shell quiet, a reconnect half a TTL after a drained send is a
//     cache hit serving the same bytes, and that frame is released once
//     (retried when a loaded machine let the timer fire first);
//   - a cache hit still queued on a client that never reads holds the frame
//     past the earlier drained send's TTL; output, then a newer client (a
//     miss, also never reading) supersedes it, with no release while its
//     HISTORY stays queued; a third client (a hit on that frame, never
//     reading) supersedes the newer one, whose send then settles and restarts
//     the timer: no release past the TTL while the third stays, so the first
//     client's late settle did not count against the newer frame; destroying
//     the third releases it;
//   - a restarted server splices the released daemon and its viewer runs a
//     command, and its drained attach releases the cache again;
//   - over the whole daemon log: every release comes at least the TTL after
//     the attach before it, and the first attach after every release is a
//     cache miss (the release drops the frame, not just the log line).
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Deframer, FRAME, encodeFrame, readU64 } from "../ptyhost-protocol.js";
import { composeTailReplay, readTailReplay } from "../transcript-lib.js";
import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir, waitFor } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUFFER_BYTES = 65536;
const HISTORY_CACHE_TTL_MS = 200;
// The release timer runs on the daemon's loop clock, which can lag its log
// stamps by the turn in flight: a release this much short of the TTL after an
// attach still counts as on time.
const CLOCK_SLACK_MS = 20;

function readDaemonLog(stateDir, id) {
  try {
    return fsSync.readFileSync(path.join(stateDir, "ptyhost", `${id}.log`), "utf8");
  } catch {
    return "";
  }
}
const countDrops = (log) => (log.match(/dropping client/g) || []).length;
function lastHistoryBytes(log) {
  const m = [...log.matchAll(/client attached \(history (\d+) bytes/g)];
  return m.length ? Number(m[m.length - 1][1]) : 0;
}
function daemonSockPath(stateDir) {
  const dir = path.join(stateDir, "ptyhost");
  const sock = fsSync.readdirSync(dir).find((f) => f.endsWith(".sock"));
  return sock ? path.join(dir, sock) : null;
}
const RELEASED = /history cache released/;
const countReleases = (log) => log.split("\n").filter((line) => RELEASED.test(line)).length;
const attachLines = (log) => log.split("\n").filter((line) => line.includes("client attached (history"));

// A raw daemon client that reads everything: HELLO, HISTORY (endOffset +
// bytes), each OUTPUT run, SUPERSEDED. `onHistory` runs in the very turn the
// HISTORY frame is deframed (the cache-hit check connects its second link from
// there, inside the TTL).
function rawLink(sockPath, { onHistory } = {}) {
  const socket = net.createConnection(sockPath);
  const link = { socket, hello: null, endOffset: null, history: null, outputs: [], superseded: false, closed: false, error: null };
  const deframer = new Deframer(
    (type, payload) => {
      if (type === FRAME.HELLO) link.hello = JSON.parse(payload.toString("utf8"));
      else if (type === FRAME.HISTORY) {
        link.endOffset = readU64(payload, 0);
        link.history = Buffer.from(payload.subarray(8));
        onHistory?.(link);
      } else if (type === FRAME.OUTPUT) {
        link.outputs.push({ start: readU64(payload, 0), bytes: Buffer.from(payload.subarray(8)) });
      } else if (type === FRAME.SUPERSEDED) link.superseded = true;
    },
    (error) => (link.error = error.message),
  );
  socket.on("data", (chunk) => deframer.push(chunk));
  socket.on("close", () => (link.closed = true));
  socket.on("error", (error) => (link.error ??= error.message));
  return link;
}
const outputBytes = (link) => link.outputs.reduce((sum, run) => sum + run.bytes.length, 0);
// The offsets of a link's OUTPUT runs, each against the one before it: null
// when the first starts at HISTORY's endOffset and each next one at the end of
// the last, else the first break.
function outputGap(link) {
  let at = link.endOffset;
  for (const [index, run] of link.outputs.entries()) {
    if (run.start !== at) return `run ${index} starts at ${run.start}, expected ${at}`;
    at += run.bytes.length;
  }
  return null;
}
const ticksIn = (bytes) => [...bytes.toString("latin1").matchAll(/TICK-(\d{5})/g)].map((m) => Number(m[1]));
const logStamp = (line) => Date.parse(line.slice(0, line.indexOf(" ")));
const attachTag = (line = "") => (/cache hit\)/.test(line) ? "hit" : /cache miss\)/.test(line) ? "miss" : "untagged");
const attachOffset = (line = "") => Number(/offset (\d+)/.exec(line)?.[1] ?? NaN);
// A raw daemon client that never reads (paused, no 'data' listener): its
// HISTORY stays in the daemon's send queue, undrained, for as long as it stays.
function pausedLink(sockPath) {
  const socket = net.createConnection(sockPath);
  socket.pause();
  const link = { socket, closed: false };
  socket.on("close", () => (link.closed = true));
  socket.on("error", () => (link.closed = true));
  return link;
}

// --- Pure: the one-copy compose (5.21's review) ----------------------------
// readTailReplay(file, tail, head) must hold, after its `head` bytes, exactly
// what the daemon composed before: composeTailReplay(readFileSync(file)) as
// prelude + kept. Edge cases around the cut (UTF-8 continuation bytes, the
// newline search window, an OSC-777 marker open across the cut, modes and a
// legacy fresh-shell reset in the discarded prefix, a file at and around the
// tail) plus a seeded fuzz over an escape-heavy alphabet.
{
  const dir = tmpDir("bh-compose");
  let cases = 0;
  const mismatches = [];
  const compare = (label, bytes, tail) => {
    const file = path.join(dir, "t.log");
    fsSync.writeFileSync(file, bytes);
    const { prelude, kept } = composeTailReplay(bytes, tail);
    const want = Buffer.concat([Buffer.from(prelude, "latin1"), kept]);
    const got = readTailReplay(file, tail, 13);
    cases += 1;
    if (got.length !== 13 + want.length || !got.subarray(13).equals(want)) mismatches.push(`${label} tail=${tail}`);
  };
  const filler = (n, c = "x") => Buffer.alloc(n, c);
  const lines = (n) => Buffer.from(Array.from({ length: n }, (_, i) => `LINE-${i} ${"y".repeat(i % 90)}\r\n`).join(""));
  const modes = Buffer.from("\x1b[?1049h\x1b[?1000;1006h\x1b[?25l");
  const legacyReset = Buffer.from("\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1015l\x1b[?1006l\x1b[?1016l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b[?66l\x1b>");
  const marker = (body) => Buffer.from(`\x1b]777;rv;${body}`);
  const big = Buffer.concat([modes, lines(3000)]);
  for (const tail of [1, 100, big.length - 1, big.length, big.length + 1, 50000, 4096]) compare("lines", big, tail);
  // the cut lands on UTF-8 continuation bytes
  const utf8 = Buffer.concat([modes, Buffer.from("\u00e9\u4e2d".repeat(4000)), lines(10)]);
  for (const tail of [1000, 1001, 1002, 1003, 5000]) compare("utf8", utf8, tail);
  // a newline only inside, at the edge of, and past the 4096-byte window
  for (const gap of [0, 1, 4094, 4095, 4096, 4097, 9000]) {
    const bytes = Buffer.concat([modes, filler(20000), filler(gap, "z"), Buffer.from("\n"), filler(3000, "k")]);
    compare(`newline+${gap}`, bytes, 3000 + 1 + gap);
  }
  // an OSC-777 marker open across the cut, its BEL inside / past the window
  for (const belAt of [10, 4000, 4095, 4096, 5000]) {
    const bytes = Buffer.concat([lines(200), marker("abc".padEnd(100, "q")), filler(belAt, "m"), Buffer.from("\x07"), lines(50)]);
    compare(`marker-bel+${belAt}`, bytes, bytes.length - lines(200).length - 50);
  }
  // modes and a legacy fresh-shell reset in the prefix, RIS clearing modes
  compare("legacy-reset", Buffer.concat([modes, lines(100), legacyReset, lines(2000)]), 40000);
  compare("ris", Buffer.concat([modes, Buffer.from("\x1bc"), lines(2000)]), 30000);
  compare("empty", Buffer.alloc(0), 100);
  // seeded fuzz (mulberry32) over newlines, escapes, BEL, marker bytes and
  // UTF-8 lead/continuation bytes, with tails across the whole file
  let seed = 0x5eed2215;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = Buffer.from("\n\r\x1b\x07]7;rv?[hl1049a ");
  for (let i = 0; i < 300; i += 1) {
    const size = 1 + Math.floor(rand() * 20000);
    const bytes = Buffer.alloc(size);
    for (let j = 0; j < size; j += 1) {
      const r = rand();
      if (r < 0.04) bytes[j] = 0x80 + Math.floor(rand() * 64);
      else if (r < 0.06) bytes[j] = 0xc3;
      else if (r < 0.08 && j + 10 < size) j += marker("").copy(bytes, j) - 1;
      else bytes[j] = alphabet[Math.floor(rand() * alphabet.length)];
    }
    compare(`fuzz${i}`, bytes, 1 + Math.floor(rand() * size * 1.2));
  }
  let missingThrows = false;
  try {
    readTailReplay(path.join(dir, "absent.log"), 100, 13);
  } catch {
    missingThrows = true;
  }
  check(
    "the daemon's one-copy compose (readTailReplay) is byte for byte composeTailReplay's prelude + tail after the frame head",
    mismatches.length === 0 && cases > 300 && missingThrows,
    `${cases} cases, ${mismatches.length} mismatches${mismatches.length ? `: ${mismatches.slice(0, 4).join(", ")}` : ""}, absent file throws=${missingThrows}`,
  );
}

// --- Source tripwires: the live default, the stale settle, the seam's guard --
{
  const daemon = fsSync.readFileSync(path.join(ROOT_DIR, "ptyhost.js"), "utf8");
  // The whole parse, verbatim: no flag reads "" (no default of its own), and
  // anything outside 1..2^31-1 falls back to the 30 s constant. The no-flag
  // daemon below pins the same 30 s by behavior ("unused 30000 ms").
  const ttlParse = [
    "const HISTORY_CACHE_TTL_DEFAULT_MS = 30_000;",
    "const HISTORY_CACHE_TTL_MS = (() => {",
    '  const raw = args["history-cache-ttl-ms"] ?? "";',
    "  const ms = /^\\d{1,10}$/.test(raw) ? Number(raw) : 0;",
    "  return ms >= 1 && ms <= 2 ** 31 - 1 ? ms : HISTORY_CACHE_TTL_DEFAULT_MS;",
    "})();",
  ].join("\n");
  check(
    "tripwire: the daemon's cache TTL is 30 s without --history-cache-ttl-ms (and for a malformed one), its parse verbatim",
    daemon.includes(ttlParse) && /setTimeout\(releaseHistoryCache, HISTORY_CACHE_TTL_MS\)/.test(daemon),
  );
  // A settle for a frame no longer cached returns before it touches the count
  // or the timer. The count half is pinned by behavior below (the third client
  // after a supersede); the timer half only here: a superseded client's settle
  // lands in the loop turn of the connect that superseded it, so restarting the
  // timer there could postpone the newer frame's release by that turn at most,
  // which no probe can see.
  const settleHead = [
    "function settleHistorySend(serial) {",
    "  const entry = historyFrameCache;",
    "  if (entry?.serial !== serial) return;",
    "  entry.sending -= 1;",
    "  if (historyReleaseTimer) clearTimeout(historyReleaseTimer);",
    "  historyReleaseTimer = setTimeout(releaseHistoryCache, HISTORY_CACHE_TTL_MS);",
  ].join("\n");
  check(
    "tripwire: a settle for a frame no longer cached returns before the count and the timer (settleHistorySend verbatim)",
    daemon.includes(settleHead),
  );
  const host = fsSync.readFileSync(path.join(ROOT_DIR, "terminal-host.js"), "utf8");
  check(
    "tripwire: terminal-host.js passes the TTL seam only on a probe instance off the default state dir",
    /PTYHOST_TEST_HISTORY_CACHE_TTL_MS =\s+INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR \? readRow\("test\.historyCacheTtlMs"\) \?\? null : null;/.test(host) &&
      /testHistoryCacheTtlMs: PTYHOST_TEST_HISTORY_CACHE_TTL_MS,/.test(host),
  );
}

// A bare daemon straight from this tree (no server) as `id`, over
// `transcript` and a shell that prints nothing (output would move the cache
// key), with the live argv's heap cap and `extra` flags; it logs to
// <dir>/daemon.log. Killed by its caller, or by this probe's teardown (the dir
// is reaped).
function spawnBareDaemon(kind, id, transcript, extra = []) {
  const dir = tmpDir(kind, { reap: true });
  const sock = path.join(dir, "s.sock");
  const logFile = path.join(dir, "daemon.log");
  const quietShell = path.join(dir, "quiet.sh");
  fsSync.writeFileSync(quietShell, "#!/bin/sh\nexec /bin/sleep 600\n", { mode: 0o755 });
  fsSync.writeFileSync(path.join(dir, "t.log"), transcript);
  const logFd = fsSync.openSync(logFile, "a");
  const daemon = spawn(
    process.execPath,
    [
      "--max-old-space-size=64",
      path.join(ROOT_DIR, "ptyhost.js"),
      "--id", id,
      "--sock", sock,
      "--transcript", path.join(dir, "t.log"),
      "--pidfile", path.join(dir, "pid.json"),
      "--exitfile", path.join(dir, "exit.json"),
      "--shell", quietShell,
      "--cwd", dir,
      "--cols", "80",
      "--rows", "24",
      ...extra,
    ],
    { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir, TERM: "xterm-256color" }, stdio: ["ignore", logFd, logFd] },
  );
  fsSync.closeSync(logFd);
  const daemonLog = () => {
    try {
      return fsSync.readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  };
  const listening = () =>
    waitFor(() => fsSync.existsSync(sock) || daemon.exitCode !== null, { timeoutMs: 10000, label: `the ${id} daemon's socket` });
  return { sock, daemon, daemonLog, listening };
}

// --- A daemon spawned without the seam keeps its frame 30 s ----------------
// No --history-cache-ttl-ms (as every live spawn), over a small transcript. A
// drained attach, 1.5 s, then a second attach must still hit the cache, and
// nothing is released. The daemon then idles beside the rest of this probe
// with that second client still attached and reading; the last check (after
// the server's) waits for its one release: "unused 30000 ms", 30 s to 30 s +
// LATE_SLACK_MS after that attach. A frame this small never fills the socket,
// so only the write callback can settle its send while the client stays (no
// 'drain' event ever fires for it).
const DEFAULT_TTL_MS = 30_000;
// How late past the TTL an idle daemon's release still counts as on time
// (measured: 1-2 ms after the TTL); a settle or a release postponed by a
// second is late.
const LATE_SLACK_MS = 750;
let defaultTtl = null;
{
  const bare = spawnBareDaemon("bh-ttl", "bh-ttl-default", "DEFAULT-TTL-HISTORY\r\n".repeat(200));
  const { daemon, daemonLog } = bare;
  let tags;
  let kept = null;
  try {
    await bare.listening();
    for (const wait of [0, 1500]) {
      await sleep(wait);
      const link = rawLink(bare.sock);
      await waitFor(() => link.history, { timeoutMs: 10000, label: "the no-flag daemon's HISTORY" }).catch(() => null);
      await sleep(50);
      if (wait === 0) link.socket.destroy();
      else kept = link;
    }
    await sleep(100);
    tags = attachLines(daemonLog()).map((line) => attachTag(line));
  } catch (error) {
    tags = [`(${error.message})`];
  }
  const ok = tags.join(",") === "miss,hit" && countReleases(daemonLog()) === 0 && Boolean(kept?.history) && !kept.closed;
  check(
    "a daemon spawned without --history-cache-ttl-ms still hits its cache 1.5 s after a drained send (no release)",
    ok,
    `attaches ${tags.join(",") || "none"}, releases ${countReleases(daemonLog())}, second client attached=${Boolean(kept && !kept.closed)}`,
  );
  if (ok) defaultTtl = { daemon, daemonLog, link: kept, lastAttach: attachLines(daemonLog())[1] };
  else {
    kept?.socket.destroy();
    daemon.kill("SIGKILL");
  }
}

// --- One frame, however many sends (5.21's review) -------------------------
// A bare daemon over a 16 MiB transcript (a 32 MiB tail cap, so the frame is
// all of it). A client that never reads pins whatever its HISTORY write was
// handed, so the daemon's RSS, sampled before any attach and after each of
// three such clients (a miss, then two hits, each superseding the one
// before), grows by about one frame: the compose reads the tail into the
// frame's own buffer and every send queues that buffer itself. A copy per
// send, per hit or at the compose holds a second frame (1.85x the frame here;
// pre-5.21's four-copy compose, 3.8x).
{
  const MEM_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
  const line = "ONE-FRAME-HISTORY 0123456789 abcdefghijklmnopqrstuvwxyz\r\n";
  const bare = spawnBareDaemon("bh-mem", "bh-one-frame", line.repeat(Math.ceil(MEM_TRANSCRIPT_BYTES / line.length)), [
    "--tail-bytes",
    String(2 * MEM_TRANSCRIPT_BYTES),
  ]);
  const rssKb = () => {
    try {
      return Number(execFileSync("ps", ["-o", "rss=", "-p", String(bare.daemon.pid)], { encoding: "utf8" }).trim()) || null;
    } catch {
      return null;
    }
  };
  const held = [];
  const samples = [];
  let tags;
  try {
    await bare.listening();
    await sleep(500);
    samples.push(rssKb());
    for (let n = 1; n <= 3; n += 1) {
      held.push(pausedLink(bare.sock));
      await waitFor(() => attachLines(bare.daemonLog()).length >= n, { timeoutMs: 10000, label: `attach ${n}` }).catch(() => null);
      await sleep(150);
      samples.push(rssKb());
    }
    tags = attachLines(bare.daemonLog()).map((entry) => attachTag(entry));
  } catch (error) {
    tags = [`(${error.message})`];
  } finally {
    for (const link of held) link.socket.destroy();
    bare.daemon.kill("SIGKILL");
  }
  const frameBytes = lastHistoryBytes(bare.daemonLog());
  const growth = samples.slice(1).map((kb) => ((kb - samples[0]) * 1024) / frameBytes);
  check(
    "a daemon holds one HISTORY frame however many clients it queues it on: RSS grows by 0.5-1.4x the frame over a miss and two hits that never read",
    tags.join(",") === "miss,hit,hit" && frameBytes >= MEM_TRANSCRIPT_BYTES && samples.length === 4 &&
      samples.every((kb) => Number.isFinite(kb)) && growth[0] >= 0.5 && growth.every((x) => x < 1.4),
    `attaches ${tags.join(",") || "none"}, frame ${frameBytes} bytes, RSS ${samples.map((kb) => (kb / 1024).toFixed(1)).join(" -> ")} MB, ` +
      `growth ${growth.map((x) => x.toFixed(2)).join("/")}x the frame`,
  );
}

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_PTYHOST_BUFFER_BYTES: String(BUFFER_BYTES),
    SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS: String(HISTORY_CACHE_TTL_MS),
  },
});
const links = [];
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  check("terminal is ptyhost-hosted", terminal.host === "ptyhost", `host=${terminal.host}`);
  const transcriptPath = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);

  const viewerA = await connectTerminal(harness.port, terminal.id);
  await viewerA.settle(800, 10000);
  // Build a transcript several MB > BUFFER_BYTES (so HISTORY can't fit a socket
  // send buffer), then start a slow live trickle.
  // Keep transcript generation and the live trickle in one accepted PTY write.
  // With the intentionally tiny daemon buffer, the HISTORY-producing burst may
  // drop/re-splice the server link; a second input can otherwise land on that
  // doomed link before its close handler clears it and be lost. The command echo
  // contains only TICK-%05d, so this wait proves that the loop actually started.
  viewerA.send(
    "seq 1 400000; echo SEQ-DONE; n=0; while true; do n=$((n+1)); printf 'TICK-%05d\\r\\n' $n; sleep 0.3; done\r",
  );
  await viewerA.waitFor(/TICK-0000[1-9]/, 45000);
  await sleep(400);
  viewerA.close();

  const transcriptBytes = fsSync.statSync(transcriptPath).size;
  check(
    "transcript is multiple MB, well above the client buffer",
    transcriptBytes > 2 * 1024 * 1024,
    `${transcriptBytes} bytes`,
  );

  // Drop the server (SIGKILL) so the detached daemon is orphaned-but-alive and
  // free for a raw client; the trickle keeps appending to the transcript.
  const dropsBefore = countDrops(readDaemonLog(harness.stateDir, terminal.id));
  harness.kill9();
  await sleep(600);

  // The server's links settled their HISTORY long ago (the create, and any
  // re-splice of the seq burst; the kill closes the last), so the cache is gone.
  const logAtKill = readDaemonLog(harness.stateDir, terminal.id);
  const releasesBeforeRaw = countReleases(logAtKill);
  check(
    "the server's attach released the HISTORY cache after the TTL (\"history cache released\" in the daemon log)",
    releasesBeforeRaw >= 1,
    `releases=${releasesBeforeRaw} attaches=${attachLines(logAtKill).length}`,
  );

  // Raw connect, NEVER drain (no 'data' listener, paused): the daemon writes
  // HELLO + the multi-MB HISTORY into its send queue, so writableLength >>
  // BUFFER_BYTES. Then a trickle byte fires clientWrite's overflow guard.
  const sockPath = daemonSockPath(harness.stateDir);
  check("daemon socket present after server kill (daemon survived)", Boolean(sockPath), `${sockPath}`);
  const raw = net.createConnection(sockPath);
  raw.pause();
  let closed = false;
  raw.on("close", () => (closed = true));
  raw.on("end", () => (closed = true));
  raw.on("error", () => (closed = true));
  await new Promise((resolve, reject) => {
    raw.once("connect", resolve);
    raw.once("error", reject);
  });
  // Window covering several trickle bytes (0.3s apart): old code drops on the
  // first one; the fix holds (the trickle adds only ~150 bytes vs the 64KB
  // budget over the HISTORY floor).
  await sleep(1800);

  const log = readDaemonLog(harness.stateDir, terminal.id);
  check(
    "the raw client was served a HISTORY larger than BUFFER_BYTES (storm precondition)",
    lastHistoryBytes(log) > BUFFER_BYTES,
    `history=${lastHistoryBytes(log)} buffer=${BUFFER_BYTES}`,
  );
  check(
    "a live byte does NOT drop a client whose only backlog is the HISTORY burst",
    !closed && countDrops(log) - dropsBefore === 0,
    `closed=${closed} drops added=${countDrops(log) - dropsBefore}`,
  );
  // --- 5.21: the cached frame's release -------------------------------------
  // The paused client still holds the multi-MB HISTORY undrained (1.8 s, 9x
  // the TTL): its send has not settled, so nothing armed the release.
  const releasesWhilePaused = countReleases(log);
  check(
    "no release while a client holds the HISTORY undrained (never armed at the write itself)",
    releasesWhilePaused === releasesBeforeRaw && !closed,
    `releases ${releasesBeforeRaw} -> ${releasesWhilePaused}`,
  );
  raw.destroy();
  const releasedAfterDestroy = await waitFor(
    () => countReleases(readDaemonLog(harness.stateDir, terminal.id)) > releasesWhilePaused,
    { timeoutMs: 5000, label: "a release after the destroy" },
  ).catch(() => false);
  check(
    "a client destroyed mid-HISTORY still releases the cache after the TTL (its failed write settles the send)",
    releasedAfterDestroy === true,
    `releases ${releasesWhilePaused} -> ${countReleases(readDaemonLog(harness.stateDir, terminal.id))}`,
  );

  // A client that drains and stays attached: the write callback arms it. The
  // count is taken before it connects (the destroyed client's release has
  // landed), so a release that beats this probe's poll still counts.
  const releasesAtDrain = countReleases(readDaemonLog(harness.stateDir, terminal.id));
  const drained = rawLink(sockPath);
  links.push(drained);
  await waitFor(() => drained.history, { timeoutMs: 15000, label: "the drained link's HISTORY" }).catch(() => null);
  const releasedWhileAttached = await waitFor(
    () => countReleases(readDaemonLog(harness.stateDir, terminal.id)) > releasesAtDrain,
    { timeoutMs: 5000, label: "a release while the drained link stays" },
  ).catch(() => false);
  check(
    "a drained HISTORY is released after the TTL while its client stays attached (drain-armed)",
    drained.history !== null && releasedWhileAttached === true && !drained.closed && !drained.superseded,
    `history=${drained.history?.length ?? null} releases ${releasesAtDrain} -> ` +
      `${countReleases(readDaemonLog(harness.stateDir, terminal.id))} closed=${drained.closed}`,
  );

  // Reconnect after the release: the recomposed HISTORY must still splice
  // gaplessly (the trickle keeps the OUTPUT runs coming).
  const after = rawLink(sockPath);
  links.push(after);
  await waitFor(() => after.history && ticksIn(Buffer.concat(after.outputs.map((run) => run.bytes))).length >= 2, {
    timeoutMs: 15000,
    label: "the reconnect's HISTORY and two live TICKs",
  }).catch(() => null);
  const seen = Buffer.concat([after.history ?? Buffer.alloc(0), ...after.outputs.map((run) => run.bytes)]);
  const onDisk = fsSync.readFileSync(transcriptPath);
  const liveTicks = ticksIn(Buffer.concat(after.outputs.map((run) => run.bytes)));
  check(
    "after the release, a reconnect's HISTORY ends at HELLO's totalWritten (the splice contract)",
    after.history !== null && after.hello?.totalWritten === after.endOffset && after.endOffset === after.history.length,
    `hello.totalWritten=${after.hello?.totalWritten} endOffset=${after.endOffset} history=${after.history?.length}`,
  );
  check(
    "after the release, the first OUTPUT continues HISTORY exactly and every run is contiguous (gapless, no overlap)",
    after.outputs.length >= 2 && outputGap(after) === null,
    `${after.outputs.length} runs, ${outputBytes(after)} bytes: ${outputGap(after) ?? "contiguous"}`,
  );
  check(
    "after the release, HISTORY + OUTPUT is byte-identical to the transcript (the whole file, under the tail cap)",
    after.history !== null && seen.length <= onDisk.length && onDisk.subarray(0, seen.length).equals(seen) &&
      drained.history !== null && onDisk.subarray(0, drained.history.length).equals(drained.history) &&
      /SEQ-DONE/.test(after.history.toString("latin1")),
    `seen ${seen.length} bytes, transcript ${onDisk.length}, first live ticks ${liveTicks.slice(0, 3).join(",")}`,
  );
  check(
    "the live TICKs after the reconnect count up by one",
    liveTicks.length >= 2 && liveTicks.every((n, i) => i === 0 || n === liveTicks[i - 1] + 1),
    liveTicks.slice(0, 6).join(","),
  );

  // Quiet the shell (Ctrl-C ends the trickle) so no append moves the cache
  // key between two connects, then wait until the transcript stops growing.
  after.socket.write(encodeFrame(FRAME.INPUT, Buffer.from("\x03")));
  async function waitQuiet() {
    let lastSize = -1;
    let stableSince = Date.now();
    await waitFor(
      () => {
        const size = fsSync.statSync(transcriptPath).size;
        if (size !== lastSize) {
          lastSize = size;
          stableSince = Date.now();
        }
        return Date.now() - stableSince >= 1000;
      },
      { timeoutMs: 15000, intervalMs: 100, label: "a quiet shell" },
    ).catch(() => null);
  }
  await waitQuiet();

  // A reconnect inside the TTL hits the cache: link A drains, and link B
  // connects half a TTL after A's HISTORY arrived (a draining client here, one
  // that never reads below). Inconclusive (retried) only when the log explains
  // a miss: the timer fired between the two attaches no sooner than the TTL
  // after A's (a loaded machine stretched the wait), or output moved the
  // offset. A miss with neither ends the attempts: a broken cache, or a
  // release sooner than the TTL.
  const daemonLines = () => readDaemonLog(harness.stateDir, terminal.id).split("\n");
  async function secondInsideTtl({ paused }) {
    const attempts = [];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const from = daemonLines().length - 1;
      const first = rawLink(sockPath);
      links.push(first);
      await waitFor(() => first.history, { timeoutMs: 15000, label: "the first link's HISTORY" }).catch(() => null);
      await sleep(HISTORY_CACHE_TTL_MS / 2);
      const second = paused ? pausedLink(sockPath) : rawLink(sockPath);
      links.push(second);
      await waitFor(() => attachLines(daemonLines().slice(from).join("\n")).length >= 2 && (paused || second.history), {
        timeoutMs: 15000,
        label: "the second link's attach",
      }).catch(() => null);
      const lines = daemonLines().slice(from);
      const attachAt = lines.map((line, i) => (line.includes("client attached (history") ? i : -1)).filter((i) => i >= 0);
      const [firstLine, secondLine] = [lines[attachAt[0]], lines[attachAt[1]]];
      const releasedBetween = attachAt.length >= 2 ? lines.slice(attachAt[0], attachAt[1]).filter((line) => RELEASED.test(line)) : [];
      const record = {
        attempt,
        second: attachTag(secondLine),
        sameOffset: attachOffset(firstLine) === attachOffset(secondLine),
        releasedAfterMs: releasedBetween.length ? logStamp(releasedBetween[0]) - logStamp(firstLine) : null,
      };
      attempts.push(record);
      if (record.second === "hit") return { attempts, first, second, from: from + attachAt[1] + 1 };
      const late = record.releasedAfterMs !== null && record.releasedAfterMs >= HISTORY_CACHE_TTL_MS - CLOCK_SLACK_MS;
      if (record.sameOffset && !late) return { attempts };
      first.socket.destroy();
      second.socket.destroy();
      await sleep(HISTORY_CACHE_TTL_MS * 3);
    }
    return { attempts };
  }
  const releasesSince = (from) => countReleases(daemonLines().slice(from).join("\n"));

  const shared = await secondInsideTtl({ paused: false });
  check(
    "a reconnect half a TTL after a drained send is a cache hit serving the same HISTORY bytes",
    Boolean(shared.second) && Boolean(shared.first.history?.equals(shared.second.history)) &&
      shared.first.endOffset === shared.second.endOffset,
    JSON.stringify(shared.attempts),
  );
  if (shared.second) {
    const releasedOnce = await waitFor(() => releasesSince(shared.from) >= 1, {
      timeoutMs: 5000,
      label: "the shared frame's release",
    }).catch(() => false);
    await sleep(HISTORY_CACHE_TTL_MS * 3);
    check(
      "the frame both links were sent is released once (one timer, re-armed; its timing: the log-wide check below)",
      releasedOnce === true && releasesSince(shared.from) === 1,
      `releases after the hit: ${releasesSince(shared.from)}`,
    );
  }
  for (const link of links) link.socket.destroy();

  // A hit still queued holds the frame: link A drains, link P connects half a
  // TTL later and never reads, so its multi-MB send of the same frame stays
  // queued. A's drained send armed the timer, but P's send is still pending,
  // so nothing is released past A's TTL while P stays.
  const queued = await secondInsideTtl({ paused: true });
  check(
    "precondition: a client that never reads, connected half a TTL after a drained send, is a cache hit",
    Boolean(queued.second),
    JSON.stringify(queued.attempts),
  );
  if (queued.second) {
    await sleep(HISTORY_CACHE_TTL_MS * 3);
    check(
      "a cache hit still queued holds the frame: no release past the earlier drained send's TTL while its client stays",
      releasesSince(queued.from) === 0 && !queued.second.closed,
      `releases since P's attach: ${releasesSince(queued.from)}, closed=${queued.second.closed}`,
    );
    // Output, then (the shell quiet again) a newer client Q, a miss (the offset
    // moved) that never reads either, supersedes P. P's send settles against a
    // frame no longer cached: Q's send is still pending, so no release.
    queued.second.socket.write(encodeFrame(FRAME.INPUT, Buffer.from("echo MARK-$((6*7))\r")));
    const marked = await waitFor(() => fsSync.readFileSync(transcriptPath, "latin1").includes("MARK-42"), {
      timeoutMs: 10000,
      label: "the shell's MARK-42",
    }).catch(() => false);
    await waitQuiet();
    const from = daemonLines().length - 1;
    const newer = pausedLink(sockPath);
    links.push(newer);
    await waitFor(() => attachLines(daemonLines().slice(from).join("\n")).length >= 1, {
      timeoutMs: 15000,
      label: "the newer client's attach",
    }).catch(() => null);
    const newerLine = attachLines(daemonLines().slice(from).join("\n"))[0] ?? "";
    await sleep(HISTORY_CACHE_TTL_MS * 3);
    check(
      "a newer client (a miss) supersedes the queued one: no release while the newer HISTORY stays queued",
      marked === true && attachTag(newerLine) === "miss" && /supersedes the old client/.test(daemonLines().slice(from).join("\n")) &&
        releasesSince(from) === 0,
      `marked=${marked} newer attach: ${attachTag(newerLine)}, releases since: ${releasesSince(from)}`,
    );
    // A third client R, a hit on Q's frame (no output since) that never reads,
    // supersedes Q: Q's send settles and restarts the timer while R's is still
    // pending, so nothing may go while R stays. Had P's stale settle counted
    // against Q's frame, that frame's pending count would read 0 here and the
    // timer would drop it under R.
    const fromHit = daemonLines().length - 1;
    const third = pausedLink(sockPath);
    links.push(third);
    await waitFor(() => attachLines(daemonLines().slice(fromHit).join("\n")).length >= 1, {
      timeoutMs: 15000,
      label: "the third client's attach",
    }).catch(() => null);
    const thirdLine = attachLines(daemonLines().slice(fromHit).join("\n"))[0] ?? "";
    await sleep(Math.max(HISTORY_CACHE_TTL_MS * 5, 1000));
    check(
      "a superseded client's late settle does not count against the newer frame: once that frame's own send settles, a queued hit on it holds it past the TTL",
      attachTag(thirdLine) === "hit" && attachOffset(thirdLine) === attachOffset(newerLine) && releasesSince(fromHit) === 0 && !third.closed,
      `third attach: ${attachTag(thirdLine)} at offset ${attachOffset(thirdLine)} (newer ${attachOffset(newerLine)}), ` +
        `releases since: ${releasesSince(fromHit)}, closed=${third.closed}`,
    );
    third.socket.destroy();
    const releasedNewer = await waitFor(() => releasesSince(from) >= 1, {
      timeoutMs: 5000,
      label: "the newer frame's release",
    }).catch(() => false);
    check(
      "destroying the third client releases that frame after the TTL",
      releasedNewer === true && releasesSince(from) === 1,
      `releases since: ${releasesSince(from)}`,
    );
  }
  for (const link of links) link.socket.destroy();

  // End to end: a restarted server splices the released daemon, its viewer
  // runs a command, and the server's drained attach releases the cache again.
  const releasesBeforeBoot = countReleases(readDaemonLog(harness.stateDir, terminal.id));
  await harness.start();
  const viewerB = await connectTerminal(harness.port, terminal.id);
  viewerB.send("echo RELEASED-$((40+2))\r");
  const echoed = await viewerB
    .waitFor(/RELEASED-42/, 15000)
    .then(() => true)
    .catch(() => false);
  viewerB.close();
  const releasedAgain = await waitFor(
    () => countReleases(readDaemonLog(harness.stateDir, terminal.id)) > releasesBeforeBoot,
    { timeoutMs: 5000, label: "the restarted server's release" },
  ).catch(() => false);
  check(
    "a restarted server splices the released daemon (its viewer runs a command) and its attach releases the cache",
    echoed && releasedAgain === true,
    `echoed=${echoed} releases ${releasesBeforeBoot} -> ${countReleases(readDaemonLog(harness.stateDir, terminal.id))}`,
  );

  // Over the whole daemon log (the server's attaches, every raw link above, the
  // restarted server's): a release comes no sooner than the TTL after the
  // attach before it (the TTL runs from the last pending send's settle, which
  // follows its attach), and the first attach after a release is a miss.
  const timeline = daemonLines().filter((line) => line.includes("client attached (history") || RELEASED.test(line));
  let lastAttach = null;
  let afterRelease = false;
  const early = [];
  const reused = [];
  let minGap = Infinity;
  let releases = 0;
  let postRelease = 0;
  for (const line of timeline) {
    if (RELEASED.test(line)) {
      releases += 1;
      const gap = lastAttach ? logStamp(line) - logStamp(lastAttach) : -1;
      minGap = Math.min(minGap, gap);
      if (gap < HISTORY_CACHE_TTL_MS - CLOCK_SLACK_MS) early.push(gap);
      afterRelease = true;
    } else {
      if (afterRelease) {
        postRelease += 1;
        if (attachTag(line) !== "miss") reused.push(attachTag(line));
      }
      afterRelease = false;
      lastAttach = line;
    }
  }
  check(
    "every release comes at least the TTL after the attach before it",
    releases >= 5 && early.length === 0,
    `${releases} releases, shortest gap ${minGap} ms (TTL ${HISTORY_CACHE_TTL_MS})${early.length ? `, early: ${early.join(",")}` : ""}`,
  );
  check(
    "the first attach after every release is a cache miss (the release dropped the frame)",
    postRelease >= 4 && reused.length === 0,
    `${postRelease} attaches after a release${reused.length ? `, not a miss: ${reused.join(",")}` : ""}`,
  );
} finally {
  for (const link of links) link.socket.destroy();
  await harness.shutdown();
}

// The no-flag daemon (before the server) idled all along, its second client
// still attached and reading: its one release is the live default's, logged
// as such, 30 s (to LATE_SLACK_MS past it) after its last attach, whose
// drained send armed the timer, and that client is still attached when it
// lands (the write callback settled the send, not a close).
if (defaultTtl) {
  const { daemon, daemonLog, link, lastAttach } = defaultTtl;
  const due = logStamp(lastAttach) + DEFAULT_TTL_MS;
  const releaseLine = () => daemonLog().split("\n").find((line) => RELEASED.test(line));
  await waitFor(releaseLine, {
    timeoutMs: Math.max(0, due - Date.now()) + 15000,
    intervalMs: 200,
    label: "the no-flag daemon's release",
  }).catch(() => null);
  const line = releaseLine() ?? "";
  const attached = !link.closed && !link.superseded;
  link.socket.destroy();
  daemon.kill("SIGKILL");
  const gap = line ? logStamp(line) - logStamp(lastAttach) : null;
  check(
    `a daemon spawned without --history-cache-ttl-ms releases its frame once, "unused ${DEFAULT_TTL_MS} ms", ` +
      `${DEFAULT_TTL_MS / 1000} s to ${(DEFAULT_TTL_MS + LATE_SLACK_MS) / 1000} s after its last attach, whose client is still attached (the live default, drain-armed)`,
    line.includes(`unused ${DEFAULT_TTL_MS} ms)`) && gap >= DEFAULT_TTL_MS - CLOCK_SLACK_MS && gap <= DEFAULT_TTL_MS + LATE_SLACK_MS &&
      countReleases(daemonLog()) === 1 && attached,
    `${line ? line.slice(line.indexOf("history cache")) : "no release"}, ${gap ?? "-"} ms after the attach, ` +
      `releases ${countReleases(daemonLog())}, client attached=${attached}`,
  );
}

finish("probe-bighistory");
