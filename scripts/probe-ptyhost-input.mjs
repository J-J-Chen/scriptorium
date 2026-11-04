// Regression probe: PTY input backpressure must not wedge the ptyhost daemon.
//
// macOS ptys have a small input queue. node-pty's public write() routes through
// a tty.ReadStream whose synchronous-looking libuv write path can busy-loop on
// EAGAIN when the child temporarily stops reading. That freezes output and the
// control socket, and pegs the daemon at 100% CPU. This probe makes the child
// pause its input, floods framed input until that queue is full, and requires
// timer output plus a resize signal to pass through BEFORE the child resumes.
// The child then hashes every queued byte to pin lossless, in-order delivery.
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Deframer, FRAME, encodeFrame } from "../ptyhost-protocol.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESPONSIVENESS_BYTES = 256 * 1024;
const INPUT_BYTES = 2 * 1024 * 1024;
const CHILD_RESUME_MS = 2500;

function deterministicInput(length) {
  const input = Buffer.allocUnsafe(length);
  for (let i = 0; i < input.length; i += 1) input[i] = (i * 31 + 7) & 0xff;
  return input;
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

const tmp = tmpDir("pty-input", { reap: true });
const socketPath = path.join(tmp, "host.sock");
const transcriptPath = path.join(tmp, "transcript.log");
const pidfilePath = path.join(tmp, "host.json");
const exitfilePath = path.join(tmp, "exit.json");
const fixturePath = path.join(tmp, "paused-reader.mjs");
const fixture = `#!/usr/bin/env node
import { createHash } from "node:crypto";

const expected = Number(process.env.RV_PROBE_INPUT_BYTES);
const arm = Buffer.from("ARM!", "ascii");
let armBytes = Buffer.alloc(0);

process.stdin.setRawMode(true);
process.stdin.resume();
let winches = 0;
process.on("SIGWINCH", () => {
  winches += 1;
  process.stdout.write(\`FIXTURE-WINCH-\${winches}\\r\\n\`);
});

function fail(message) {
  process.stdout.write(\`FIXTURE-ERROR:\${message}\\r\\n\`);
  process.exit(2);
}

function receiveInput() {
  const hash = createHash("sha256");
  let received = 0;
  process.stdin.on("data", (chunk) => {
    if (received + chunk.length > expected) fail("too-many-bytes");
    hash.update(chunk);
    received += chunk.length;
    if (received === expected) {
      process.stdout.write(
        \`FIXTURE-RESULT:\${received}:\${hash.digest("hex")}\\r\\n\`,
        () => process.exit(0),
      );
    }
  });
  process.stdin.resume();
}

function readArm(chunk) {
  armBytes = Buffer.concat([armBytes, chunk]);
  if (armBytes.length < arm.length) return;
  process.stdin.off("data", readArm);
  process.stdin.pause();
  if (!armBytes.equals(arm)) fail("bad-arm");
  process.stdout.write("FIXTURE-ARMED\\r\\n");
  setTimeout(() => process.stdout.write("FIXTURE-ALIVE\\r\\n"), 300);
  setTimeout(receiveInput, ${CHILD_RESUME_MS});
}

process.stdin.on("data", readArm);
process.stdout.write("FIXTURE-READY\\r\\n");
setTimeout(() => fail("timeout"), 30000).unref();
`;
fsSync.writeFileSync(fixturePath, fixture, { mode: 0o755 });

let daemon = null;
let daemonExit = null;
let socket = null;
let daemonLog = "";
let output = "";
let protocolError = null;
let hello = null;

try {
  daemon = spawn(
    process.execPath,
    [
      path.join(ROOT_DIR, "ptyhost.js"),
      "--id",
      `input-probe-${process.pid}`,
      "--sock",
      socketPath,
      "--transcript",
      transcriptPath,
      "--pidfile",
      pidfilePath,
      "--exitfile",
      exitfilePath,
      "--shell",
      fixturePath,
      "--cwd",
      tmp,
      "--cols",
      "80",
      "--rows",
      "24",
    ],
    {
      cwd: ROOT_DIR,
      env: { ...process.env, RV_PROBE_INPUT_BYTES: String(INPUT_BYTES) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  daemonExit = new Promise((resolve) => daemon.once("exit", resolve));
  daemon.stdout.on("data", (chunk) => (daemonLog += chunk));
  daemon.stderr.on("data", (chunk) => (daemonLog += chunk));

  const socketReady = await waitFor(
    () => fsSync.existsSync(socketPath) || daemon.exitCode !== null,
    8000,
  );
  if (!socketReady || daemon.exitCode !== null) {
    throw new Error(`ptyhost failed to start (exit ${daemon.exitCode})\n${daemonLog}`);
  }

  socket = net.createConnection(socketPath);
  const connected = new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const deframer = new Deframer(
    (type, payload) => {
      if (type === FRAME.HELLO) {
        hello = JSON.parse(payload.toString("utf8"));
      } else if (type === FRAME.HISTORY || type === FRAME.OUTPUT) {
        output += payload.subarray(8).toString("utf8");
      }
    },
    (error) => {
      protocolError = error;
    },
  );
  socket.on("data", (chunk) => deframer.push(chunk));
  await connected;

  const ready = await waitFor(() => output.includes("FIXTURE-READY"), 5000);
  check("fixture entered raw input mode", ready, daemonLog.trim());
  check(
    "daemon advertises the rollout-safe nonblocking input writer",
    hello?.inputWriter === "nonblocking-v1",
    `inputWriter=${hello?.inputWriter || "missing"}`,
  );

  socket.write(encodeFrame(FRAME.INPUT, Buffer.from("ARM!", "ascii")));
  const armed = await waitFor(() => output.includes("FIXTURE-ARMED"), 3000);
  check("fixture paused PTY input before the flood", armed, output.trim());

  const input = deterministicInput(INPUT_BYTES);
  const expectedHash = createHash("sha256").update(input).digest("hex");
  const frames = [];
  for (let at = 0; at < RESPONSIVENESS_BYTES; at += 17) {
    frames.push(
      encodeFrame(
        FRAME.INPUT,
        input.subarray(at, Math.min(RESPONSIVENESS_BYTES, at + 17)),
      ),
    );
  }
  const resize = Buffer.allocUnsafe(4);
  resize.writeUInt16LE(97, 0);
  resize.writeUInt16LE(31, 2);
  frames.push(encodeFrame(FRAME.RESIZE, resize));
  socket.write(Buffer.concat(frames));

  // Both deadlines expire well before CHILD_RESUME_MS. The child cannot drain
  // the full input queue yet, so these prove EAGAIN yielded to the event loop.
  const aliveWhileBlocked = await waitFor(
    () => output.includes("FIXTURE-ALIVE"),
    1100,
  );
  check(
    "daemon relays child output while PTY input is backpressured",
    aliveWhileBlocked,
    output.trim(),
  );
  const resizedWhileBlocked = await waitFor(
    () => output.includes("FIXTURE-WINCH-1"),
    200,
  );
  check(
    "daemon services a later resize while PTY input is backpressured",
    resizedWhileBlocked,
    output.trim(),
  );

  // Send the rest as one legal, large INPUT frame: the daemon must retain it
  // without monopolizing the event loop, and the child must later receive the
  // exact bytes. This catches a single large bracketed paste, not only floods
  // assembled from conveniently small frames.
  const backlogFrames = [];
  backlogFrames.push(encodeFrame(FRAME.INPUT, input.subarray(RESPONSIVENESS_BYTES)));
  const resizeBehindInput = Buffer.allocUnsafe(4);
  resizeBehindInput.writeUInt16LE(98, 0);
  resizeBehindInput.writeUInt16LE(32, 2);
  backlogFrames.push(encodeFrame(FRAME.RESIZE, resizeBehindInput));
  socket.write(Buffer.concat(backlogFrames));
  const controlBehindInput = await waitFor(
    () => output.includes("FIXTURE-WINCH-2"),
    700,
  );
  check(
    "daemon services control behind one large blocked input frame",
    controlBehindInput,
    output.trim(),
  );

  const gotResult = await waitFor(() => output.includes("FIXTURE-RESULT:"), 25000);
  const result = output.match(/FIXTURE-RESULT:(\d+):([0-9a-f]{64})/);
  check(
    "queued input drains after the child resumes",
    gotResult && Boolean(result),
    output.trim(),
  );
  check(
    "every input byte arrives exactly once and in order",
    Number(result?.[1]) === INPUT_BYTES && result?.[2] === expectedHash,
    result ? `${result[1]} bytes ${result[2]}` : "no result",
  );
  check(
    "daemon protocol remained healthy",
    !protocolError,
    protocolError?.message || daemonLog.trim(),
  );
} finally {
  socket?.destroy();
  if (daemon && alive(daemon.pid)) {
    daemon.kill("SIGTERM");
    await Promise.race([daemonExit, sleep(2500)]);
    if (alive(daemon.pid)) daemon.kill("SIGKILL");
  }
  // A ptyhost deliberately outlives its parent. Scope the teardown backstop to
  // this probe's unique temp dir so neither failures nor future fixture changes
  // can strand a daemon/child or touch a real terminal.
  try {
    execFileSync("pkill", ["-9", "-f", tmp], { stdio: "ignore" });
  } catch {
    /* no matching process */
  }
  fsSync.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-ptyhost-input");
