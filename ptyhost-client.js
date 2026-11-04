// ptyhost-client.js — the server-side transport for ptyhost daemons: spawn a
// detached daemon, open a link (connect + HELLO/HISTORY handshake), pump
// post-handshake frames. Orchestration (splice into the session, reconnect
// policy, exit handling) lives in terminal-host.js, its only production
// importer (probe-ptyhost-client and probe-ptyhost import it too) — this module
// knows nothing about sessions.
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import net from "node:net";
import { Deframer, FRAME, encodeFrame, readU64 } from "./ptyhost-protocol.js";
import { createLogger } from "./src/server/core/logger.js";

// The server-side spawn's log lines (src/server/core/logger.js); the daemon
// itself logs to its own file in its own format (ptyhost.js).
const log = createLogger("ptyhost");

const LOG_ROTATE_BYTES = 1 << 20;
const INPUT_FRAME_BYTES = 16 * 1024;

// A unix socket path must fit sockaddr_un.sun_path (104 bytes on macOS, 108
// on Linux, NUL included where the kernel wants one). Past it, connect and
// listen fail with EINVAL (ENAMETOOLONG on some libuv builds, and ENOENT where
// libuv truncates the path, as Node 22's does). A long checkout path does that
// to every ptyhost socket, so name the cause and the fix.
const SOCKET_PATH_MAX_BYTES = 103;
export const SOCKET_PATH_TOO_LONG = "PTYHOST_SOCKET_PATH_TOO_LONG";

export function socketPathTooLongError(error, sockPath) {
  const bytes = Buffer.byteLength(String(sockPath || ""));
  if (bytes <= SOCKET_PATH_MAX_BYTES) return null;
  if (!["EINVAL", "ENAMETOOLONG", "ENOENT"].includes(error?.code)) return null;
  const mapped = new Error(
    `The terminal host socket path is too long (${bytes} bytes, max ${SOCKET_PATH_MAX_BYTES}). ` +
      "Move the checkout or set REPORT_VIEWER_STATE_DIR to a shorter path.",
    { cause: error },
  );
  mapped.code = SOCKET_PATH_TOO_LONG;
  return mapped;
}

// Spawn the daemon detached (setsid) so it survives server restarts. Returns
// the child pid. Throws on spawn failure. The caller provides the fully
// prepared shell env (terminalEnv).
export function spawnPtyhostDaemon({
  nodeBin,
  ptyhostBin,
  repoRoot,
  id,
  sockPath,
  transcriptPath,
  pidPath,
  exitPath,
  logPath,
  shell,
  cwd,
  cols,
  rows,
  tailBytes,
  bufferBytes,
  testLegacyInputWriter = false,
  // probe-ptyhost-version's seam (5.12): the HELLO v this daemon reports;
  // null (every live spawn) passes no flag.
  testHelloV = null,
  // probe-bighistory's seam (5.21): the daemon's HISTORY cache TTL in ms;
  // null (every live spawn) passes no flag, so the daemon keeps its 30 s.
  testHistoryCacheTtlMs = null,
  env,
}) {
  // Rotate the daemon log HERE (not in the daemon): its stdio fd is opened
  // below and would follow a renamed inode, sending all diagnostics to .old.
  try {
    if (fsSync.statSync(logPath).size > LOG_ROTATE_BYTES) {
      fsSync.renameSync(logPath, `${logPath}.old`);
    }
  } catch {
    /* no log yet */
  }
  const logFd = fsSync.openSync(logPath, "a");
  try {
    const child = spawn(
      nodeBin,
      [
        "--max-old-space-size=64",
        ptyhostBin,
        "--id",
        id,
        "--sock",
        sockPath,
        "--transcript",
        transcriptPath,
        "--pidfile",
        pidPath,
        "--exitfile",
        exitPath,
        "--shell",
        shell,
        "--cwd",
        cwd,
        "--cols",
        String(cols),
        "--rows",
        String(rows),
        "--tail-bytes",
        String(tailBytes),
        "--buffer-bytes",
        String(bufferBytes),
        // probe-ptyhost's seam (config.js PTYHOST_TEST_LEGACY_INPUT_WRITER).
        ...(testLegacyInputWriter ? ["--test-legacy-input-writer", "1"] : []),
        // probe-ptyhost-version's seam (terminal-host.js PTYHOST_TEST_HELLO_V).
        ...(Number.isInteger(testHelloV) ? ["--test-hello-v", String(testHelloV)] : []),
        // probe-bighistory's seam (terminal-host.js PTYHOST_TEST_HISTORY_CACHE_TTL_MS).
        ...(Number.isInteger(testHistoryCacheTtlMs) && testHistoryCacheTtlMs > 0
          ? ["--history-cache-ttl-ms", String(testHistoryCacheTtlMs)]
          : []),
      ],
      {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        cwd: repoRoot, // node-pty resolution anchor
        env,
      },
    );
    // Without a listener, an ASYNC spawn failure (ENOENT/EAGAIN after the
    // call returns) is an unhandled 'error' event — it would crash the whole
    // server. The attach loop notices the daemon never came up regardless.
    child.on("error", (error) => {
      log.error(`ptyhost spawn failed for ${id}:`, error.message);
    });
    child.unref();
    return child.pid;
  } finally {
    fsSync.closeSync(logFd);
  }
}

// Connect to a daemon socket and complete the handshake. Resolves with a link
// object once HELLO and HISTORY have both arrived:
//   { hello, history, endOffset, sendInput, sendResize, sendKill, sendDetach,
//     start(handlers), destroy() }
//
// Frames that arrive after HISTORY (they routinely coalesce into the same TCP
// read) are BUFFERED inside the link until the caller finishes its splice and
// calls start(handlers) — start drains them synchronously through the
// handlers, then goes live. Without that, an OUTPUT coalesced behind HISTORY
// would be processed before the caller has seeded the mirror and set its
// expected offset.
export function openPtyhostLink(
  sockPath,
  { timeoutMs = 5000, absoluteTimeoutMs = Math.max(30000, timeoutMs * 12) } = {},
) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    socket.setNoDelay(true);
    let hello = null;
    let settled = false;
    let live = null; // handlers after start()
    let closedEarly = false; // socket closed between handshake and start()
    const pending = []; // frames between HISTORY and start()
    const link = {
      hello: null,
      history: null,
      endOffset: 0,
      socket,
      isClosed() {
        return socket.destroyed || closedEarly;
      },
      sendInput(data, { ephemeral = false } = {}) {
        // Motion samples are obsolete as soon as a newer pointer position
        // exists. Never add one behind already-buffered input on the daemon
        // link; ordered input (keys/buttons/wheel/paste) is always written.
        if (ephemeral && socket.writableLength > 0) return false;
        const bytes = Buffer.from(data, "utf8");
        let accepted = true;
        for (let at = 0; at < bytes.length; ) {
          let end = Math.min(bytes.length, at + INPUT_FRAME_BYTES);
          // Old daemons decode each INPUT frame independently with
          // payload.toString("utf8"). Keep every boundary on a code-point
          // boundary so chunking a large paste stays byte-exact across rollout.
          while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
          accepted =
            socket.write(encodeFrame(FRAME.INPUT, bytes.subarray(at, end))) &&
            accepted;
          at = end;
        }
        return accepted;
      },
      sendResize(cols, rows) {
        const payload = Buffer.allocUnsafe(4);
        payload.writeUInt16LE(Math.max(2, cols), 0);
        payload.writeUInt16LE(Math.max(1, rows), 2);
        socket.write(encodeFrame(FRAME.RESIZE, payload));
      },
      sendKill() {
        socket.write(encodeFrame(FRAME.KILL));
      },
      sendDetach() {
        try {
          socket.write(encodeFrame(FRAME.DETACH));
        } catch {
          /* already down */
        }
      },
      start(handlers) {
        live = handlers;
        // HISTORY is a one-shot handoff. The caller has consumed it before
        // start(); retaining the tail-sized Buffer on every live link pins
        // hundreds of MiB across a large restored terminal inventory.
        link.history = null;
        // Drain frames that raced the handshake — synchronously, so nothing
        // can interleave before the caller's state is consistent.
        while (pending.length) {
          const frame = pending.shift();
          dispatch(frame.type, frame.payload);
        }
        if (closedEarly) live.onClose?.();
      },
      destroy() {
        socket.destroy();
      },
    };

    function dispatch(type, payload) {
      if (type === FRAME.OUTPUT) {
        live?.onOutput?.(readU64(payload), payload.subarray(8));
      } else if (type === FRAME.EXIT) {
        live?.onExit?.(JSON.parse(payload.toString("utf8")));
      } else if (type === FRAME.TRIMMED) {
        live?.onTrimmed?.(JSON.parse(payload.toString("utf8")));
      } else if (type === FRAME.SUPERSEDED) {
        live?.onSuperseded?.();
      }
      // Unknown types ignored (forward compatibility).
    }

    let timeout = null;
    const absoluteTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("ptyhost handshake exceeded absolute timeout"));
    }, absoluteTimeoutMs);
    absoluteTimeout.unref?.();
    const armHandshakeTimeout = () => {
      if (settled) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("ptyhost handshake timed out"));
      }, timeoutMs);
      timeout.unref?.();
    };
    // The short deadline is an IDLE timeout. A separate generous absolute
    // ceiling prevents a malformed byte-trickling daemon from occupying one
    // fair-restore slot forever.
    armHandshakeTimeout();

    const deframer = new Deframer(
      (type, payload) => {
        if (!settled) {
          if (type === FRAME.HELLO) {
            try {
              hello = JSON.parse(payload.toString("utf8"));
            } catch (error) {
              settled = true;
              clearTimeout(timeout);
              clearTimeout(absoluteTimeout);
              socket.destroy();
              reject(new Error(`bad HELLO: ${error.message}`));
            }
            return;
          }
          if (type === FRAME.HISTORY && hello) {
            settled = true;
            clearTimeout(timeout);
            clearTimeout(absoluteTimeout);
            link.hello = hello;
            link.endOffset = readU64(payload);
            link.history = payload.subarray(8);
            resolve(link);
            return;
          }
          // Anything else pre-handshake is a protocol violation.
          settled = true;
          clearTimeout(timeout);
          clearTimeout(absoluteTimeout);
          socket.destroy();
          reject(new Error(`unexpected pre-handshake frame type ${type}`));
          return;
        }
        if (live) dispatch(type, payload);
        else pending.push({ type, payload });
      },
      (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          clearTimeout(absoluteTimeout);
          socket.destroy();
          reject(error);
        } else {
          live?.onProtocolError?.(error);
          socket.destroy();
        }
      },
    );
    socket.on("data", (chunk) => {
      armHandshakeTimeout();
      deframer.push(chunk);
    });
    socket.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        clearTimeout(absoluteTimeout);
        reject(socketPathTooLongError(error, sockPath) || error);
      }
    });
    socket.on("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        clearTimeout(absoluteTimeout);
        reject(new Error("ptyhost socket closed during handshake"));
      } else if (live) {
        live.onClose?.();
      } else {
        closedEarly = true; // start() will deliver it
      }
    });
  });
}
