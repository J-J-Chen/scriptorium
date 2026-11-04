// Unit/integration probe: ptyhost-client handshake timeout semantics.
// A large HISTORY making steady progress may take longer than the idle timeout
// (especially while many daemons are re-adopted after a deploy) and must not be
// destroyed/retransmitted. A genuinely idle handshake must still time out.
// A socket path past sun_path rejects with the "too long" remedy message.
import fsSync from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { SOCKET_PATH_TOO_LONG, openPtyhostLink, socketPathTooLongError } from "../ptyhost-client.js";
import { Deframer, FRAME, encodeFrame, encodeJsonFrame, encodeU64 } from "../ptyhost-protocol.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("ptyhost-client");

// A fake server's socket can see EPIPE or ECONNRESET once the client under
// test gives up on it (Linux reports both): that is the client's verdict, not
// a probe failure.
async function listenAt(sockPath, onConnection) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, resolve);
  });
  return server;
}

const progressSock = path.join(tmp, "progress.sock");
const history = Buffer.allocUnsafe(48 * 1024);
for (let i = 0; i < history.length; i += 1) history[i] = i & 0xff;
const historyFrame = encodeFrame(
  FRAME.HISTORY,
  Buffer.concat([encodeU64(history.length), history]),
);
const receivedInputFrames = [];
const progressServer = await listenAt(progressSock, (socket) => {
  const inputDeframer = new Deframer((type, payload) => {
    if (type === FRAME.INPUT) receivedInputFrames.push(Buffer.from(payload));
  });
  socket.on("data", (chunk) => inputDeframer.push(chunk));
  socket.write(
    encodeJsonFrame(FRAME.HELLO, {
      v: 1,
      pid: process.pid,
      shellPid: process.pid,
      cols: 80,
      rows: 24,
      totalWritten: history.length,
      trimGen: 0,
      startedAt: new Date().toISOString(),
      exited: null,
    }),
  );
  let offset = 0;
  const timer = setInterval(() => {
    const end = Math.min(historyFrame.length, offset + 2048);
    socket.write(historyFrame.subarray(offset, end));
    offset = end;
    if (offset >= historyFrame.length) clearInterval(timer);
  }, 20);
});

try {
  const startedAt = Date.now();
  // Leave generous scheduler jitter headroom: the proof is that the complete
  // transfer takes longer than the idle budget, not that a loaded CI host can
  // always service a 60ms timer window.
  const link = await openPtyhostLink(progressSock, { timeoutMs: 200 });
  const elapsed = Date.now() - startedAt;
  check(
    "a progressing HISTORY may outlive the idle timeout",
    elapsed > 300 && link.history.equals(history),
    `${elapsed}ms, ${link.history.length} bytes`,
  );
  check(
    "progressing handshake preserves its cumulative end offset",
    link.endOffset === history.length,
    `endOffset=${link.endOffset}`,
  );
  link.start({});
  check(
    "starting the live link releases its one-shot HISTORY buffer",
    link.history === null,
  );
  const largeUnicodeInput = `${"a".repeat(16 * 1024 - 1)}🙂${"z".repeat(20 * 1024)}`;
  link.sendInput(largeUnicodeInput);
  const inputDeadline = Date.now() + 1000;
  while (
    Buffer.concat(receivedInputFrames).length < Buffer.byteLength(largeUnicodeInput) &&
    Date.now() < inputDeadline
  ) {
    await sleep(10);
  }
  check(
    "large Unicode input is chunked on UTF-8 boundaries",
    receivedInputFrames.length > 1 &&
      receivedInputFrames.every((frame) =>
        Buffer.from(frame.toString("utf8"), "utf8").equals(frame),
      ) &&
      Buffer.concat(receivedInputFrames).equals(Buffer.from(largeUnicodeInput)),
    `${receivedInputFrames.length} frames`,
  );
  link.destroy();
} finally {
  await new Promise((resolve) => progressServer.close(resolve));
}

const trickleSock = path.join(tmp, "trickle.sock");
const trickleServer = await listenAt(trickleSock, (socket) => {
  socket.write(
    encodeJsonFrame(FRAME.HELLO, {
      v: 1,
      pid: process.pid,
      shellPid: process.pid,
      cols: 80,
      rows: 24,
      totalWritten: 0,
      trimGen: 0,
      startedAt: new Date().toISOString(),
      exited: null,
    }),
  );
  const timer = setInterval(() => socket.write(Buffer.from([FRAME.HISTORY])), 30);
  socket.once("close", () => clearInterval(timer));
  socket.once("error", () => clearInterval(timer));
});

try {
  const startedAt = Date.now();
  let error = null;
  try {
    await openPtyhostLink(trickleSock, { timeoutMs: 80, absoluteTimeoutMs: 260 });
  } catch (caught) {
    error = caught;
  }
  const elapsed = Date.now() - startedAt;
  check(
    "an endless byte trickle cannot hold a restore slot forever",
    /absolute timeout/.test(error?.message || "") && elapsed >= 220 && elapsed < 1000,
    `${elapsed}ms, ${error?.message || "no error"}`,
  );
} finally {
  await new Promise((resolve) => trickleServer.close(resolve));
}

const idleSock = path.join(tmp, "idle.sock");
const idleServer = await listenAt(idleSock, (socket) => {
  socket.write(
    encodeJsonFrame(FRAME.HELLO, {
      v: 1,
      pid: process.pid,
      shellPid: process.pid,
      cols: 80,
      rows: 24,
      totalWritten: 0,
      trimGen: 0,
      startedAt: new Date().toISOString(),
      exited: null,
    }),
  );
  // Never send HISTORY: this is the actual wedged-handshake case.
});

try {
  const startedAt = Date.now();
  let error = null;
  try {
    await openPtyhostLink(idleSock, { timeoutMs: 200 });
  } catch (caught) {
    error = caught;
  }
  const elapsed = Date.now() - startedAt;
  check(
    "an idle partial handshake still times out",
    /handshake timed out/.test(error?.message || "") && elapsed >= 150 && elapsed < 1500,
    `${elapsed}ms, ${error?.message || "no error"}`,
  );
} finally {
  await new Promise((resolve) => idleServer.close(resolve));
  await sleep(10);
  fsSync.rmSync(tmp, { recursive: true, force: true });
}

// A socket path past sun_path fails the connect with EINVAL: the link names the
// cause and the fix (POST /api/terminals answers this message), while an
// ordinary connect failure keeps its own error.
async function connectError(sockPath) {
  try {
    await openPtyhostLink(sockPath, { timeoutMs: 200 });
    return null;
  } catch (error) {
    return error;
  }
}
const longSock = path.join(os.tmpdir(), `rv-ptyhost-client-${"x".repeat(120)}.sock`);
const longBytes = Buffer.byteLength(longSock);
const longError = await connectError(longSock);
check(
  "a too-long socket path names its length and the fix",
  longError?.code === SOCKET_PATH_TOO_LONG &&
    longError.message ===
      `The terminal host socket path is too long (${longBytes} bytes, max 103). ` +
        "Move the checkout or set REPORT_VIEWER_STATE_DIR to a shorter path." &&
    ["EINVAL", "ENAMETOOLONG", "ENOENT"].includes(longError.cause?.code),
  `${longError?.code}: ${longError?.message}`,
);
const missingError = await connectError(path.join(os.tmpdir(), "rv-ptyhost-client-missing.sock"));
check(
  "a short missing socket keeps its own connect error",
  missingError?.code === "ENOENT",
  `${missingError?.code}: ${missingError?.message}`,
);
check(
  "ENAMETOOLONG and ENOENT (a libuv that truncates the path) map too; EINVAL or ENOENT on a short path and other codes do not",
  socketPathTooLongError({ code: "ENAMETOOLONG" }, longSock)?.code === SOCKET_PATH_TOO_LONG &&
    socketPathTooLongError({ code: "ENOENT" }, longSock)?.code === SOCKET_PATH_TOO_LONG &&
    socketPathTooLongError({ code: "EINVAL" }, "/tmp/short.sock") === null &&
    socketPathTooLongError({ code: "ENOENT" }, "/tmp/short.sock") === null &&
    socketPathTooLongError({ code: "ECONNREFUSED" }, longSock) === null,
);

finish("probe-ptyhost-client");
