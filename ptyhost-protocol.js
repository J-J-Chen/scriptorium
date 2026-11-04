// @ts-check
// ptyhost-protocol.js — the wire protocol between server.js (client) and
// ptyhost.js (daemon), over a per-terminal unix socket.
//
// Length-prefixed binary framing (NDJSON+base64 rejected: a claude session
// bursts MBs, and base64 is +33% plus a JSON parse on the hot path):
//
//   offset 0   : u8     type
//   offset 1-4 : u32le  payloadLen   (capped; violation = destroy + re-splice)
//   offset 5…  : payload
//
// Offsets are u64le, CUMULATIVE bytes the daemon has appended to the
// transcript in this incarnation's offset space (initialized to the file size
// at daemon boot, never rewound by trims) — so splice math never crosses a
// trim. The splice contract: HISTORY carries endOffset = totalWritten at
// compose time, and the first OUTPUT after it starts at exactly that offset
// (the daemon appends to the file BEFORE framing, in one synchronous turn —
// gap and overlap are impossible by construction, and the server asserts
// contiguity on every frame).
//
// Versions (phase 5 increment 5.12). A daemon outlives the server that spawned
// it, so a server re-adopts daemons of other versions after every restart. It
// accepts a HELLO whose v is in PTYHOST_MIN_COMPATIBLE..PTYHOST_PROTOCOL_VERSION
// (terminal-host.js) and blocks any other: that session stays running and
// capturing to disk, read-only here. The evolution path is additive HELLO
// capabilities (inputWriter is one): a new field an old peer ignores, never a
// bump. Bump PTYHOST_PROTOCOL_VERSION only for a change an old server cannot
// read, and raise PTYHOST_MIN_COMPATIBLE only when this server can no longer
// talk to daemons that old. restart-preflight.js reads both by regex: keep each
// an integer literal on a line of its own.

export const PTYHOST_PROTOCOL_VERSION = 1;
export const PTYHOST_MIN_COMPATIBLE = 1;

export const FRAME = {
  // host → server
  HELLO: 0x01, // JSON {v, pid, shellPid, cols, rows, totalWritten, trimGen, startedAt, exited}
  HISTORY: 0x02, // u64le endOffset ‖ composed replay bytes (prelude + tail)
  OUTPUT: 0x03, // u64le startOffset ‖ raw pty bytes
  EXIT: 0x04, // JSON {exitCode, signal, exitedAt, totalWritten}
  TRIMMED: 0x05, // JSON {trimGen, keptBytes} — diagnostics only
  SUPERSEDED: 0x07, // empty; sent on the OLD connection when a new one attaches
  // server → host
  INPUT: 0x81, // raw utf8 keystrokes → pty.write
  RESIZE: 0x82, // u16le cols ‖ u16le rows → pty.resize
  KILL: 0x83, // empty — pty.kill() (SIGHUPs the shell); normal exit path follows
  DETACH: 0x85, // empty — clean goodbye; capture continues
};

// Sized for the largest legal frame: a HISTORY replay, which the daemon clamps
// to 48MB (a raised tail cap degrades to a shorter history, never to a frame
// the peer rejects). Old daemons clamp at 12MB, safely under both limits.
export const MAX_FRAME_PAYLOAD = 64 * 1024 * 1024;

const EMPTY = Buffer.alloc(0);

export function encodeFrame(type, payload = EMPTY) {
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = type;
  frame.writeUInt32LE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

export function encodeJsonFrame(type, value) {
  return encodeFrame(type, Buffer.from(JSON.stringify(value), "utf8"));
}

export function encodeU64(value) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
}

export function readU64(buffer, offset = 0) {
  // Values are file offsets, far below 2^53 — Number is exact.
  return Number(buffer.readBigUInt64LE(offset));
}

// Streaming deframer. push() dispatches every complete frame in arrival order
// (synchronously); a partial frame is kept until the next chunk. onError is
// called once on a protocol violation (oversized frame) — the owner should
// destroy the socket and re-splice.
//
// Chunks are accumulated as a LIST and a complete frame is coalesced exactly
// once (via _take), so reassembling one N-byte frame copies ~N bytes — not the
// O(N²) of `Buffer.concat([acc, chunk])` per TCP read. That quadratic cost was
// real: a 28MB HISTORY arriving in 64KB reads copied ~6GB (~0.7s of pure
// memcpy) on the receiving side, amplifying every (re)connect (2026-06-23).
export class Deframer {
  constructor(onFrame, onError) {
    this._chunks = [];
    this._len = 0;
    this.onFrame = onFrame;
    this.onError = onError;
    this.dead = false;
  }

  push(chunk) {
    if (this.dead || !chunk.length) return;
    this._chunks.push(chunk);
    this._len += chunk.length;
    while (this._len >= 5) {
      const header = this._peek(5);
      const type = header[0];
      const length = header.readUInt32LE(1);
      if (length > MAX_FRAME_PAYLOAD) {
        this.dead = true;
        this.onError?.(new Error(`frame too large: type ${type}, ${length} bytes`));
        return;
      }
      const need = 5 + length;
      if (this._len < need) return; // partial frame: wait for the next chunk
      const frame = this._take(need);
      this.onFrame(type, frame.subarray(5, need));
      if (this.dead) return; // a handler may have latched dead via an error path
    }
  }

  // First n bytes without consuming them. n is always the 5-byte header, so the
  // (rare) cross-chunk copy is trivial.
  _peek(n) {
    const head = this._chunks[0];
    if (head.length >= n) return head;
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    for (const chunk of this._chunks) {
      off += chunk.copy(out, off, 0, Math.min(n - off, chunk.length));
      if (off >= n) break;
    }
    return out;
  }

  // Consume and return the first n bytes as ONE buffer. Returns a stable
  // subarray when the head chunk already holds the whole frame (the head is
  // then advanced past it, so the returned view's bytes are never rewritten),
  // else a freshly-allocated copy spanning chunks. Either way the result is
  // safe for onFrame to RETAIN — the server keeps link.history and OUTPUT
  // payloads across an async splice. This deframer NEVER writes into a chunk in
  // place, so no retained view can be clobbered underneath the caller.
  _take(n) {
    const head = this._chunks[0];
    if (head.length >= n) {
      const out = head.subarray(0, n);
      if (head.length === n) this._chunks.shift();
      else this._chunks[0] = head.subarray(n);
      this._len -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const chunk = this._chunks[0];
      const take = Math.min(n - off, chunk.length);
      chunk.copy(out, off, 0, take);
      off += take;
      if (take === chunk.length) this._chunks.shift();
      else this._chunks[0] = chunk.subarray(take);
    }
    this._len -= n;
    return out;
  }
}
