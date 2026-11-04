#!/usr/bin/env node
// Pure transport probe: credits represent output parsed by xterm, not bytes
// merely accepted by a WebSocket. No server, browser or live terminal required.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTerminalOutputFlow } from "../terminal-output-flow.js";
import { check, finish } from "./probe-lib.mjs";

function runCheck(name, test) {
  try {
    test();
    check(name, true);
  } catch (error) {
    check(name, false, error.message);
  }
}

function capture(options = {}) {
  const frames = [];
  const closes = [];
  const flow = createTerminalOutputFlow({
    send: (message) => frames.push(message),
    close: (...args) => closes.push(args),
    ...options,
  });
  return { flow, frames, closes };
}

runCheck("oversized replay is chunked and never exceeds parser credits", () => {
  const { flow, frames, closes } = capture({ windowChars: 10, chunkChars: 4, maxQueuedChars: 3 });
  const replay = "abcdefghijklmnopqrstuvwxyz";
  assert.equal(flow.send({ type: "ready" }), true);
  assert.equal(flow.send({ type: "data", data: replay }), true);
  assert.deepEqual(frames.map((frame) => frame.type), ["ready", "data", "data", "data"]);
  assert.equal(frames.slice(1).reduce((sum, frame) => sum + frame.data.length, 0), 10);
  assert.ok(frames.slice(1).every((frame) => frame.more));
  let index = 1;
  while (index < frames.length) {
    assert.equal(flow.ack(frames[index++].data.length), true);
  }
  assert.equal(frames.slice(1).map((frame) => frame.data).join(""), replay);
  assert.ok(frames.slice(1).every((frame) => frame.data.length <= 4));
  assert.equal(frames.at(-1).more, false);
  assert.deepEqual(closes, []);
});

runCheck("60 MiB is delivered losslessly with bounded chunks and synchronous acknowledgments", () => {
  const input = createHash("sha256");
  const output = createHash("sha256");
  let chars = 0;
  let maxFrame = 0;
  let flow;
  flow = createTerminalOutputFlow({
    windowChars: 128 * 1024,
    chunkChars: 32 * 1024,
    send(message) {
      if (message.type !== "data") return;
      output.update(message.data);
      chars += message.data.length;
      maxFrame = Math.max(maxFrame, message.data.length);
      assert.equal(flow.ack(message.data.length), true);
    },
    close() { assert.fail("responsive viewer must not close"); },
  });
  const width = 64 * 1024;
  for (let i = 0; i < 960; i += 1) {
    const data = `${i}:`.padEnd(width, String.fromCharCode(33 + (i % 90)));
    input.update(data);
    assert.equal(flow.send({ type: "data", data }), true);
  }
  assert.equal(chars, 60 * 1024 * 1024);
  assert.ok(maxFrame <= 32 * 1024);
  assert.equal(output.digest("hex"), input.digest("hex"));
});

runCheck("stalled live flood closes only its viewer once and rejects stale work", () => {
  const { flow, frames, closes } = capture({ windowChars: 4, chunkChars: 2, maxQueuedChars: 6 });
  flow.send({ type: "data", data: "seed" });
  assert.equal(flow.send({ type: "data", data: "123456" }), true);
  assert.equal(flow.send({ type: "data", data: "7" }), false);
  assert.deepEqual(closes, [[4001, "terminal output backlog exceeded"]]);
  assert.equal(flow.ack(4), false);
  assert.equal(flow.send({ type: "data", data: "late" }), false);
  flow.dispose();
  assert.deepEqual(frames.map((frame) => frame.data), ["se", "ed"]);
  assert.equal(closes.length, 1);
});

runCheck("control frames and exit remain behind earlier unsent output", () => {
  const { flow, frames } = capture({ windowChars: 4, chunkChars: 4 });
  flow.send({ type: "ready" });
  flow.send({ type: "data", data: "abcdef" });
  flow.send({ type: "geometry", cols: 80, rows: 24 });
  flow.send({ type: "data", data: "ghij" });
  flow.send({ type: "exit", exitCode: 0 });
  assert.deepEqual(frames.map((frame) => frame.type), ["ready", "data"]);
  flow.ack(4);
  assert.deepEqual(frames.map((frame) => frame.type), ["ready", "data", "data", "geometry", "data"]);
  assert.equal(frames.at(-1).data, "gh");
  flow.ack(2);
  assert.deepEqual(frames.slice(-2), [
    { type: "data", data: "ij", more: false },
    { type: "exit", exitCode: 0 },
  ]);
  assert.equal(frames.filter((frame) => frame.type === "data").map((frame) => frame.data).join(""), "abcdefghij");
});

runCheck("invalid credits cannot enlarge the window", () => {
  const { flow, frames } = capture({ windowChars: 4, chunkChars: 4 });
  flow.send({ type: "data", data: "abcdefgh" });
  for (const invalid of [undefined, null, "4", 0, -1, 1.5, NaN, Infinity, 5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(flow.ack(invalid), false);
  }
  assert.equal(frames.length, 1);
  assert.equal(flow.ack(4), true);
  assert.equal(frames.length, 2);
  assert.equal(flow.ack(4), true);
  assert.equal(flow.ack(1), false);
});

runCheck("control message count is bounded while output is stalled", () => {
  const { flow, frames, closes } = capture({ windowChars: 2, chunkChars: 2, maxQueuedMessages: 3 });
  flow.send({ type: "data", data: "replay" });
  flow.send({ type: "state", activity: 1 });
  flow.send({ type: "state", activity: 2 });
  assert.equal(flow.send({ type: "exit" }), false);
  assert.equal(frames.length, 1);
  assert.deepEqual(closes, [[4001, "terminal output backlog exceeded"]]);
});

runCheck("dispose releases queued work without closing or delivering it", () => {
  const { flow, frames, closes } = capture({ windowChars: 2, chunkChars: 2 });
  flow.send({ type: "data", data: "replay" });
  flow.send({ type: "exit" });
  flow.dispose();
  flow.dispose();
  assert.equal(flow.ack(2), false);
  assert.equal(flow.send({ type: "ready" }), false);
  assert.equal(frames.length, 1);
  assert.deepEqual(closes, []);
});

runCheck("Unicode code points survive partial-credit boundaries", () => {
  const { flow, frames } = capture({ windowChars: 4, chunkChars: 3 });
  const data = "a😀😀z";
  flow.send({ type: "data", data });
  assert.deepEqual(frames.map((frame) => frame.data), ["a😀"]);
  flow.ack(3);
  assert.deepEqual(frames.map((frame) => frame.data), ["a😀", "😀z"]);
  assert.equal(frames.map((frame) => frame.data).join(""), data);
});

runCheck("empty replay establishes the replay boundary without consuming credits", () => {
  const { flow, frames, closes } = capture({ windowChars: 2, maxQueuedChars: 2 });
  flow.send({ type: "data", data: "" });
  assert.deepEqual(frames, [{ type: "data", data: "", more: false }]);
  assert.equal(flow.send({ type: "data", data: "abc" }), false);
  assert.equal(closes.length, 1);
});

runCheck("a disposed connection cannot grant credits to a replacement flow", () => {
  const old = capture({ windowChars: 2, chunkChars: 2 });
  const next = capture({ windowChars: 2, chunkChars: 2 });
  old.flow.send({ type: "data", data: "old snapshot" });
  old.flow.dispose();
  next.flow.send({ type: "data", data: "new snapshot" });
  assert.equal(old.flow.ack(2), false);
  assert.equal(next.frames.length, 1);
  assert.equal(next.frames[0].data, "ne");
  assert.deepEqual(next.closes, []);
});

finish("probe-terminal-output-flow");
