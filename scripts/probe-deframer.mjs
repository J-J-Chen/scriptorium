// Unit probe: the streaming Deframer (ptyhost-protocol.js).
//
// The framing is otherwise only exercised end-to-end; this pins the four
// dispatch semantics the splice contract depends on — partial-frame retention,
// in-order dispatch, the oversized-frame dead-latch, and the post-onFrame dead
// re-check — plus the property the O(n) rewrite turns on: a payload handed to
// onFrame is safe to RETAIN (the server keeps link.history / OUTPUT payloads
// across an async splice), so reassembly must never write into a chunk a
// retained view still points at.
import { Deframer, FRAME, MAX_FRAME_PAYLOAD, encodeFrame } from "../ptyhost-protocol.js";
import { check, finish } from "./probe-lib.mjs";

// Collect (type, payload-copy) plus a reference to the exact buffer handed in,
// so we can later prove it wasn't clobbered.
function collector() {
  const frames = [];
  const onError = (e) => frames.push({ error: e });
  const df = new Deframer((type, payload) => {
    frames.push({ type, payload, copy: Buffer.from(payload) });
  }, onError);
  return { df, frames };
}

function frame(type, payloadStr) {
  return encodeFrame(type, Buffer.from(payloadStr, "utf8"));
}

// 1. One complete frame in one push.
{
  const { df, frames } = collector();
  df.push(frame(FRAME.OUTPUT, "hello"));
  check(
    "single frame: one dispatch, correct type+payload",
    frames.length === 1 && frames[0].type === FRAME.OUTPUT && frames[0].copy.toString() === "hello",
    JSON.stringify(frames.map((f) => f.copy?.toString())),
  );
}

// 2. Multiple frames in one push, dispatched in arrival order.
{
  const { df, frames } = collector();
  df.push(Buffer.concat([frame(FRAME.OUTPUT, "A"), frame(FRAME.OUTPUT, "BB"), frame(FRAME.EXIT, "C")]));
  check(
    "multi-frame in one push: in-order dispatch",
    frames.length === 3 &&
      frames[0].copy.toString() === "A" &&
      frames[1].copy.toString() === "BB" &&
      frames[2].type === FRAME.EXIT &&
      frames[2].copy.toString() === "C",
    frames.map((f) => f.copy?.toString()).join("|"),
  );
}

// 3. A frame split across many 1-byte chunks (covers header-split AND
//    payload-split): nothing dispatched until the last byte, then exactly one.
{
  const { df, frames } = collector();
  const buf = frame(FRAME.OUTPUT, "split-across-bytes");
  let dispatchedEarly = false;
  for (let i = 0; i < buf.length; i += 1) {
    df.push(buf.subarray(i, i + 1));
    if (i < buf.length - 1 && frames.length) dispatchedEarly = true;
  }
  check(
    "byte-at-a-time: header+payload reassemble, no early dispatch",
    !dispatchedEarly && frames.length === 1 && frames[0].copy.toString() === "split-across-bytes",
    `early=${dispatchedEarly} n=${frames.length}`,
  );
}

// 4. Header split across two chunks (3 bytes, then the rest).
{
  const { df, frames } = collector();
  const buf = frame(FRAME.RESIZE, "hdr");
  df.push(buf.subarray(0, 3));
  check("header-split: nothing dispatched on the partial header", frames.length === 0);
  df.push(buf.subarray(3));
  check(
    "header-split: completes on the rest",
    frames.length === 1 && frames[0].type === FRAME.RESIZE && frames[0].copy.toString() === "hdr",
  );
}

// 5. Partial frame retained across pushes, then completed; trailing bytes of
//    the NEXT frame are kept (not lost).
{
  const { df, frames } = collector();
  const a = frame(FRAME.OUTPUT, "first");
  const b = frame(FRAME.OUTPUT, "second");
  const combined = Buffer.concat([a, b]);
  const cut = a.length + 3; // mid-way into frame b
  df.push(combined.subarray(0, cut));
  check("partial: only the first frame dispatched so far", frames.length === 1 && frames[0].copy.toString() === "first");
  df.push(combined.subarray(cut));
  check(
    "partial: second frame completes from retained bytes",
    frames.length === 2 && frames[1].copy.toString() === "second",
  );
}

// 6. Oversized frame: onError once, dead-latched, no onFrame, later push ignored.
{
  const { df, frames } = collector();
  const bad = Buffer.allocUnsafe(5);
  bad[0] = FRAME.OUTPUT;
  bad.writeUInt32LE(MAX_FRAME_PAYLOAD + 1, 1);
  df.push(bad);
  const errs = frames.filter((f) => f.error);
  check(
    "oversized: exactly one onError, no frame dispatched, dead latched",
    errs.length === 1 && frames.length === 1 && df.dead === true,
    `errs=${errs.length} frames=${frames.length} dead=${df.dead}`,
  );
  df.push(frame(FRAME.OUTPUT, "ignored"));
  check("oversized: dead deframer ignores subsequent pushes", frames.length === 1);
}

// 7. dead re-check: a handler that latches dead mid-push stops the loop, and
//    later frames in the SAME push are not dispatched.
{
  let count = 0;
  const df = new Deframer((/* type, payload */) => {
    count += 1;
    df.dead = true; // simulate an owner reacting to an error by killing the link
  });
  df.push(Buffer.concat([frame(FRAME.OUTPUT, "one"), frame(FRAME.OUTPUT, "two")]));
  check("dead re-check: loop stops after the handler latches dead", count === 1, `count=${count}`);
}

// 8. Retained-payload stability: a chunk holding frame A fully PLUS the head of
//    B exercises the single-chunk subarray-with-leftover path; A's payload is a
//    view into that chunk. After parsing B (from the same backing buffer) and
//    pushing more frames, A's captured payload must be intact.
{
  const { df, frames } = collector();
  const a = frame(FRAME.OUTPUT, "RETAIN-A");
  const b = frame(FRAME.OUTPUT, "RETAIN-B-longer-payload");
  const head = Buffer.concat([a, b]);
  const split = a.length + 4; // A complete + part of B in one chunk
  df.push(head.subarray(0, split)); // dispatches A as a subarray view, keeps B's head
  df.push(head.subarray(split)); // completes B
  df.push(frame(FRAME.OUTPUT, "RETAIN-C")); // a fresh chunk after
  const a0 = frames[0];
  check(
    "retained payload A survives later parsing of the same backing buffer",
    a0.payload.toString() === "RETAIN-A" && a0.payload.equals(a0.copy),
    a0.payload.toString(),
  );
  check(
    "frames B and C dispatched correctly after A",
    frames.length === 3 && frames[1].copy.toString() === "RETAIN-B-longer-payload" && frames[2].copy.toString() === "RETAIN-C",
    frames.map((f) => f.copy?.toString()).join("|"),
  );
}

// 9. A large frame (2MB) arriving in 64KB chunks reassembles byte-exact — the
//    O(n) reassembly path (the 28MB HISTORY case, scaled down).
{
  const { df, frames } = collector();
  const payload = Buffer.allocUnsafe(2 * 1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
  const big = encodeFrame(FRAME.HISTORY, payload);
  for (let off = 0; off < big.length; off += 64 * 1024) {
    df.push(big.subarray(off, off + 64 * 1024));
  }
  check(
    "2MB frame across 64KB chunks reassembles byte-exact",
    frames.length === 1 && frames[0].type === FRAME.HISTORY && frames[0].payload.equals(payload),
    `n=${frames.length} len=${frames[0]?.payload?.length}`,
  );
}

finish("probe-deframer");
