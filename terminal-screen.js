// terminal-screen.js — per-terminal canonical screen state (P4).
//
// Every visible pty byte is fed through a server-side headless xterm
// (@xterm/headless, pinned to the exact release train of the vendored client)
// so the server always KNOWS the true screen: grid, scrollback, cursor, modes.
// On connect, instead of replaying megabytes of raw transcript, the server
// sends one bounded snapshot: RIS + SerializeAddon output + re-assertions for
// the few states serialize misses + the dangling tail of any escape sequence
// the stream is currently mid-way through. The wire format stays a plain
// {type:"data"} message, so clients (even stale tabs) need no protocol change.
//
// Concurrency model (adversarially reviewed, then load-fixed):
// - feed() never writes straight to the emulator. Bytes coalesce in an op
//   queue and a single pump hands one BATCH per write-callback round trip to
//   xterm. A flooding pty delivers tens of thousands of tiny chunks per
//   second; one chain link per chunk pays a ~1ms callback round trip each and
//   falls behind by ~60x (observed live: barrier 12k links deep, receding).
//   Coalescing keeps the queue depth at ~1 regardless of input rate. Batches
//   cap at 1MB so one batch never parses as a single long atomic action.
// - snapshot() is a sequence barrier: it resolves once every byte fed BEFORE
//   the call has parsed (write callbacks are strictly FIFO; pinned by
//   probe-snapshot/probe-geometry, verified on 6.1.0-beta.285, 2026-09), and
//   compose() runs synchronously in the completion path — before the pump
//   hands the next batch to the emulator — so serialize() is an exact
//   point-in-time view.
// - The dangling tail (bytes of an unterminated escape sequence) is computed
//   at feed time but COMMITTED only when its batch finishes parsing, so a
//   snapshot never appends the tail of bytes it didn't serialize.
// - resize() rides the op queue. xterm 6.1's resize synchronously flushes its
//   write buffer, so the next op must wait until the current write callback
//   RETURNS and xterm retires that chunk. Resizing inside the callback parses
//   the completed chunk again and corrupts the screen/snapshot.
// - Any emulator failure sets `broken`: pending and future snapshots reject
//   and the server serves the raw-transcript fallback.
// - whenParsed() is a barrier that reads nothing (the restore parse budget
//   waits on it); terminalScreenParseStats() counts mirrors with unparsed
//   data, process-wide, so a probe can bound concurrent parsing directly.
// - Viewer demand priority (item 10b, bottom of this file): while a viewer's
//   first replay waits on a mirror, every OTHER mirror parks at its next op
//   boundary. Off until the host calls configureScreenDemand().
//
// Kill switch: REPORT_VIEWER_SCREEN_STATE=0 (or failed dependency load) makes
// createTerminalScreen return null and the server uses raw replay everywhere.

import { readRow } from "./config/env.js";
import { createLogger } from "./src/server/core/logger.js";

// The mirror's log lines (src/server/core/logger.js); declared before the
// dependency load below, whose catch may log while the module evaluates.
const log = createLogger("terminals");

let Terminal = null;
let SerializeAddon = null;
try {
  const headless = await import("@xterm/headless");
  const serialize = await import("@xterm/addon-serialize");
  Terminal = (headless.default ?? headless).Terminal;
  SerializeAddon = (serialize.default ?? serialize).SerializeAddon;
} catch (error) {
  log.warn("terminal-screen: headless xterm unavailable, raw replay only:", error.message);
}

export const SCREEN_STATE_ENABLED = readRow("screen.enabled") && Boolean(Terminal && SerializeAddon);

// This mirror is kept for every persistent terminal so reconnects can receive
// an exact snapshot. Keep the default meaningfully below the browser's 50k-row
// buffer: wide, fully populated rows are memory-expensive in headless xterm.
// The screen.scrollback row (default 20000, 0 = default, floor 1000) is read
// when a screen is constructed, not at module evaluation time.
function screenScrollback() {
  return readRow("screen.scrollback");
}

// Coalesced batches are capped so a single write never parses as one long
// atomic action (the 12ms slicer only yields BETWEEN buffered chunks).
const BATCH_CAP_BYTES = 1 << 20;

// Cap on the tracked dangling sequence. On overflow we keep the INTRODUCER
// (so the client's parser still enters the right string state and the genuine
// terminator in the live stream closes it) and the most recent bytes.
const TAIL_CAP = 8192;
const TAIL_KEEP_HEAD = 64;

// --- Incomplete-escape-sequence tracker -------------------------------------
// A tiny VT-parser-shaped state machine over the visible stream. It only has
// to answer one question: "if the stream stopped right now, which trailing raw
// bytes belong to an unterminated sequence?" — so a snapshot spliced at this
// point can replant the client's parser into the same mid-sequence state.
const GROUND = 0;
const SAW_ESC = 1;
const IN_CSI = 2;
const IN_STRING = 3; // OSC / DCS / SOS / PM / APC — terminated by BEL (OSC) or ST
const IN_STRING_ESC = 4; // saw ESC inside a string state (possible ST)
const ESC_INTERMEDIATE = 5; // ESC + intermediates (0x20–0x2F): final byte follows

const CAN = "\x18";
const SUB = "\x1a";

// IN_STRING stop sets, found in ONE pass: the earliest ESC / CAN / SUB (+ BEL
// for OSC). A per-candidate indexOf scanned the whole slice for CAN and SUB —
// which real output never contains — on every string entry: quadratic in
// strings per 1MB slice, synchronous on every seed/splice/re-seed. Global `g`
// with lastIndex set right before every exec; NEVER sticky `y` (it tests only
// position i, so the tracker appends the rest of the chunk and sticks
// IN_STRING) and never `u` (code-unit matching, exactly like indexOf, so a
// chunk split inside a surrogate pair scans identically). Shared by every
// tracker, which is safe only because push() is synchronous: no await or
// reentrancy may sit between the lastIndex write and the exec.
// probe-screen-tracker pins byte-identity with the old scan.
const STRING_STOP_BEL = /[\x1b\x18\x1a\x07]/g;
const STRING_STOP = /[\x1b\x18\x1a]/g;

export class SequenceTailTracker {
  constructor() {
    this.state = GROUND;
    this.pending = "";
    this.bellTerminates = false; // true for OSC
  }

  // Process a chunk; returns the dangling tail AFTER this chunk ("" if the
  // stream ends in ground state). Termination semantics mirror xterm 6.1.0-beta.285:
  // strings end at ST/BEL but ALSO abort on CAN/SUB and terminate on ESC +
  // any non-ST byte (which then starts a new escape) — a tracker that only
  // honors ST/BEL gets stuck IN_STRING forever after an abandoned OSC and
  // poisons every later snapshot.
  push(chunk) {
    let i = 0;
    const length = chunk.length;
    while (i < length) {
      const ch = chunk[i];
      switch (this.state) {
        case GROUND: {
          const esc = chunk.indexOf("\x1b", i);
          if (esc < 0) {
            i = length;
          } else {
            this.state = SAW_ESC;
            this.pending = "\x1b";
            i = esc + 1;
          }
          break;
        }
        case SAW_ESC: {
          if (ch === CAN || ch === SUB) {
            this.state = GROUND;
            this.pending = "";
            i += 1;
            break;
          }
          if (ch === "\x1b") {
            // Escape restart: the new ESC supersedes the dangling one.
            this.pending = "\x1b";
            i += 1;
            break;
          }
          this.pending += ch;
          i += 1;
          const code = ch.charCodeAt(0);
          if (ch === "[") {
            this.state = IN_CSI;
          } else if (ch === "]") {
            this.state = IN_STRING;
            this.bellTerminates = true;
          } else if (ch === "P" || ch === "X" || ch === "^" || ch === "_") {
            this.state = IN_STRING;
            this.bellTerminates = false;
          } else if (code >= 0x20 && code <= 0x2f) {
            // Intermediate (SP ( ) * + , - . /): a final byte follows.
            this.state = ESC_INTERMEDIATE;
          } else {
            // Single-byte final (ESC c, ESC =, ESC 7, ...): sequence complete.
            this.state = GROUND;
            this.pending = "";
          }
          break;
        }
        case ESC_INTERMEDIATE: {
          const code = ch.charCodeAt(0);
          if (code >= 0x20 && code <= 0x2f) {
            // Further intermediates are legal — keep collecting.
            this._append(ch);
            i += 1;
            break;
          }
          // Final byte (or CAN/SUB abort): sequence over either way.
          this.state = GROUND;
          this.pending = "";
          i += 1;
          break;
        }
        case IN_CSI: {
          if (ch === CAN || ch === SUB) {
            this.state = GROUND;
            this.pending = "";
            i += 1;
            break;
          }
          this._append(ch);
          i += 1;
          const code = ch.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) {
            this.state = GROUND;
            this.pending = "";
          }
          break;
        }
        case IN_STRING: {
          // Earliest of ESC / CAN / SUB (and BEL for OSC) decides.
          const stopRe = this.bellTerminates ? STRING_STOP_BEL : STRING_STOP;
          stopRe.lastIndex = i;
          const match = stopRe.exec(chunk);
          const stop = match ? match.index : -1;
          const stopCh = match ? match[0] : "";
          if (stop < 0) {
            this._append(chunk.slice(i));
            i = length;
          } else if (stopCh === "\x1b") {
            this._append(chunk.slice(i, stop + 1));
            this.state = IN_STRING_ESC;
            i = stop + 1;
          } else {
            // BEL (OSC) terminates; CAN/SUB abort. Either way: ground.
            this.pending = "";
            this.state = GROUND;
            i = stop + 1;
          }
          break;
        }
        case IN_STRING_ESC: {
          if (ch === "\\") {
            // ST — string terminated.
            this.pending = "";
            this.state = GROUND;
            i += 1;
          } else {
            // xterm 6.1.0-beta.285 ends the string on ESC + ANY non-ST byte, and that
            // byte begins a NEW escape sequence: reprocess it under SAW_ESC.
            this.pending = "\x1b";
            this.state = SAW_ESC;
          }
          break;
        }
        default: {
          this.state = GROUND;
          this.pending = "";
          break;
        }
      }
    }
    return this.state === GROUND ? "" : this.pending;
  }

  _append(text) {
    this.pending += text;
    if (this.pending.length > TAIL_CAP) {
      // Never drop the introducer: the client parser must still enter the
      // string state so the real terminator (still ahead in the live stream)
      // closes it. Mid-payload loss only degrades e.g. a window title.
      this.pending =
        this.pending.slice(0, TAIL_KEEP_HEAD) + this.pending.slice(-TAIL_KEEP_HEAD);
    }
  }
}

// --- Screen ------------------------------------------------------------------

class TerminalScreen {
  constructor({ cols, rows }) {
    this._term = new Terminal({
      cols: Math.max(2, Number(cols) || 100),
      rows: Math.max(1, Number(rows) || 28),
      scrollback: screenScrollback(),
      // The client renders with convertEol:false (public/app.js); the mirror
      // must parse identically. allowProposedApi is required for the buffer
      // getter SerializeAddon uses.
      convertEol: false,
      allowProposedApi: true,
      // The mirror parses untrusted/garbage transcript bytes: a U+FFFD mid-CSI
      // (a binary byte, or a multibyte char an unrestored agent left dangling)
      // makes xterm's parser error-handler dump the FULL parser state — a ~KB
      // object — to the server err log via console.error, once per malformed
      // byte and once per re-seed. logLevel:"off" gates that out (verified:
      // serialize output is byte-identical, only the console.error is silenced).
      logLevel: "off",
    });
    this._serialize = new SerializeAddon();
    this._term.loadAddon(this._serialize);
    this._tracker = new SequenceTailTracker();
    this._committedTail = "";
    this._ops = []; // {type:"data", data, tailAfter, seq} | {type:"resize", cols, rows, seq}
    this._queuedChars = 0; // data characters in _ops (item 10b's park bound)
    this._seq = 0;
    this._parsedSeq = 0;
    this._inFlight = false;
    this._barriers = []; // {seq, resolve, reject}
    this._parsing = false; // counted in parseActivity.now (unparsed DATA queued)
    this.broken = false;
    this.disposed = false;
    this._demandBarredAt = null; // _parsedSeq at a tenure cap: no demand until it moves
  }

  feed(chunk) {
    if (this.broken || this.disposed || !chunk) return;
    // Oversized chunks (a 5MB boot seed) are sliced to the cap here — the
    // coalescing limit alone never splits a single chunk, and one giant write
    // parses as one long block.
    for (let offset = 0; offset < chunk.length; offset += BATCH_CAP_BYTES) {
      this._enqueue(chunk.slice(offset, offset + BATCH_CAP_BYTES));
    }
  }

  _enqueue(slice) {
    const tailAfter = this._tracker.push(slice);
    this._seq += 1;
    this._queuedChars += slice.length;
    this._markParsing(); // data ops only: a resize never marks parsing
    const last = this._ops[this._ops.length - 1];
    // Never coalesce across a snapshot barrier (`sealed`): a chunk arriving
    // after the fork would ride a pre-fork batch into the serialize AND sit
    // in the pending client's queue — double delivery at the seam.
    if (last && last.type === "data" && !last.sealed && last.data.length < BATCH_CAP_BYTES) {
      last.data += slice;
      last.tailAfter = tailAfter;
      last.seq = this._seq;
    } else {
      this._ops.push({ type: "data", data: slice, tailAfter, seq: this._seq });
    }
    this._pump();
  }

  // Seed history (boot rebuild): identical to feed — slicing in feed() bounds
  // per-batch parse time.
  seed(history) {
    this.feed(history);
  }

  resize(cols, rows) {
    if (this.broken || this.disposed) return;
    this._seq += 1;
    this._ops.push({
      type: "resize",
      cols: Math.max(2, Number(cols) || 2),
      rows: Math.max(1, Number(rows) || 1),
      seq: this._seq,
    });
    this._pump();
  }

  _pump() {
    if (this._inFlight || this.broken || this.disposed) return;
    while (this._ops.length) {
      // Item 10b: only the head demand's mirror starts a new op. Checked at op
      // boundaries only (an op already in xterm finishes), so parked ops keep
      // their order and parse exactly once; a release wakes this in a microtask.
      // A mirror whose queued output passes parkMaxChars (a flood while it
      // waits) keeps parsing down to the bound instead: memory stays bounded.
      const head = demandGate.queue[0];
      if (head && head.screen !== this) {
        if (demandGate.holdMs > 0) {
          const overBound = demandGate.parkMaxChars > 0 && this._queuedChars > demandGate.parkMaxChars;
          if (!overBound) {
            demandGate.parked.add(this);
            return;
          }
          demandGate.parked.delete(this);
          if (this._ops[0].type === "data") demandGate.counts.backlogStarts += 1;
        } else {
          demandGate.counts.startsWhileHeld += 1; // gate off: the negative self-test's oracle
        }
      }
      const op = this._ops.shift();
      if (op.type === "data") this._queuedChars -= op.data.length;
      if (op.type === "resize") {
        try {
          this._term.resize(op.cols, op.rows);
        } catch (error) {
          this._fail(error);
          return;
        }
        this._parsedSeq = op.seq;
        this._markIdleIfCaughtUp();
        this._drainBarriers();
        continue;
      }
      this._inFlight = true;
      try {
        this._term.write(op.data, () => {
          if (this.disposed) return;
          this._committedTail = op.tailAfter;
          this._parsedSeq = op.seq;
          // Idle BEFORE barriers resolve, so a parse budget token released by a
          // whenParsed() consumer never overlaps its successor in parseActivity.
          this._markIdleIfCaughtUp();
          // Satisfy barriers NOW — before the next batch reaches the
          // emulator — so serialize() is an exact point-in-time view.
          this._drainBarriers();
          // xterm advances its write offset AFTER invoking this callback.
          // Keep the gate closed until then, including for feeds/resizes
          // issued by a snapshot consumer. No timer round trip is needed.
          queueMicrotask(() => {
            this._inFlight = false;
            this._pump();
          });
        });
      } catch (error) {
        this._inFlight = false;
        this._fail(error); // 50MB watermark — mirror is lost
      }
      return;
    }
  }

  _drainBarriers() {
    if (!this._barriers.length) return;
    const due = [];
    this._barriers = this._barriers.filter((barrier) => {
      if (barrier.seq <= this._parsedSeq) {
        due.push(barrier);
        return false;
      }
      return true;
    });
    for (const barrier of due) {
      try {
        barrier.resolve((barrier.produce || (() => this._compose()))());
      } catch (error) {
        barrier.reject(error);
      }
    }
  }

  _markParsing() {
    if (this._parsing) return;
    this._parsing = true;
    parseActivity.now += 1;
    if (parseActivity.now > parseActivity.max) parseActivity.max = parseActivity.now;
  }

  _markIdleIfCaughtUp() {
    if (!this._parsing || this._parsedSeq < this._seq) return;
    this._parsing = false;
    parseActivity.now -= 1;
  }

  // A broken or disposed mirror never parses again: stop counting it.
  _clearParsing() {
    if (!this._parsing) return;
    this._parsing = false;
    parseActivity.now -= 1;
  }

  _fail(error) {
    if (!this.broken && !this.disposed) {
      this.broken = true;
      log.warn("terminal-screen: mirror broken, falling back to raw replay:", error.message);
    }
    releaseScreen(this, "broken");
    this._clearParsing();
    const pending = this._barriers;
    this._barriers = [];
    this._ops = [];
    this._queuedChars = 0;
    for (const barrier of pending) {
      barrier.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  // Point-in-time snapshot: resolves once everything fed before this call has
  // parsed. Rejects if the mirror is (or becomes) broken.
  snapshot() {
    if (this.broken || this.disposed) {
      return Promise.reject(new Error("screen mirror unavailable"));
    }
    if (this._parsedSeq >= this._seq) {
      try {
        return Promise.resolve(this._compose());
      } catch (error) {
        return Promise.reject(error);
      }
    }
    // Seal the queue tail: chunks fed after this fork must start a fresh
    // batch, or they'd be serialized into this snapshot while also queued
    // for the connecting client.
    const last = this._ops[this._ops.length - 1];
    if (last) last.sealed = true;
    return new Promise((resolve, reject) => {
      this._barriers.push({ seq: this._seq, resolve, reject });
    });
  }

  _compose() {
    const body = this._serialize.serialize();
    let extra = "";
    // Re-assert the states serialize verifiably missed at 0.14.0 (0.15.0-beta.285 now emits the scroll region and cursor visibility itself; the doubles below are idempotent belt-and-braces) (each verified
    // against the installed build; guarded so an internals change degrades to
    // a slightly-imperfect snapshot rather than a failure). Cursor-moving
    // re-assertions come first; the REAL cursor is replanted last.
    try {
      const core = this._term._core;
      const buffer = core._bufferService.buffer;
      // Scroll region (homes the cursor — replanted below).
      if (buffer.scrollTop !== 0 || buffer.scrollBottom !== this._term.rows - 1) {
        extra += `\x1b[${buffer.scrollTop + 1};${buffer.scrollBottom + 1}r`;
      }
      // DECSC saved-cursor slot: serialize omits it, and a connect splicing
      // between an app's ESC 7 and ESC 8 would otherwise restore to the wrong
      // position — the exact misplaced-text class P4 exists to kill. savedY
      // is ybase-absolute (verified on 6.1.0-beta.285, 2026-09; pinned by probe-snapshot).
      const savedRow = Math.min(
        Math.max((buffer.savedY ?? 0) - buffer.ybase, 0),
        this._term.rows - 1,
      );
      extra += `\x1b[${savedRow + 1};${(buffer.savedX ?? 0) + 1}H\x1b7`;
      // Charset designations (DEC special graphics is the only one in real
      // use; anything else degrades to ASCII, today's behavior).
      const charsetService = core._inputHandler?._charsetService;
      if (charsetService) {
        for (const [slot, intro] of [[0, "("], [1, ")"]]) {
          const charset = charsetService._charsets?.[slot];
          if (charset) extra += charset["l"] === "┌" ? `\x1b${intro}0` : `\x1b${intro}B`;
        }
        if (charsetService.glevel === 1) extra += "\x0e";
      }
      // Mouse encoding (protocol is serialized; the encoding is not).
      // (coreMouseService was renamed mouseStateService in xterm 6.1.0-beta —
      // public name, NO underscore, same trap as coreMouseService before it.)
      const encoding = (core.coreMouseService || core.mouseStateService)?.activeEncoding;
      if (encoding === "SGR") extra += "\x1b[?1006h";
      else if (encoding === "SGR_PIXELS") extra += "\x1b[?1016h";
      // Cursor visibility — asserted BOTH ways: RIS does not reset a stale
      // ?25l on the client, so a visible cursor must be said out loud.
      extra += core.coreService?.isCursorHidden ? "\x1b[?25l" : "\x1b[?25h";
      // Real cursor LAST (origin-relative when DECOM is on: serialize emits
      // ?6h after its own cursor restore and DECSET-6 homes the cursor).
      if (core.coreService?.decPrivateModes?.origin) {
        const row = buffer.y - buffer.scrollTop + 1;
        extra += `\x1b[${Math.max(1, row)};${Math.max(1, buffer.x + 1)}H`;
      } else {
        extra += `\x1b[${buffer.y + 1};${buffer.x + 1}H`;
      }
    } catch {
      /* internals moved — snapshot remains structurally valid */
    }
    return `\x1bc${body}${extra}${this._committedTail}`;
  }

  // Plain-text read of the CURRENT visible viewport (the on-screen grid, NOT
  // scrollback): each visible row top→bottom as the user sees it, plus the
  // cursor position and whether we're on the alternate buffer. Used by the
  // server to classify the live agent footer (busy/waiting/idle) from the
  // bottom non-blank rows (agent-activity-lib agentViewFooterLines) —
  // position-aware, so prose that scrolled up into history can't be mistaken
  // for the live status line. `syncOutput`: the read landed inside an open DEC
  // 2026 synchronized update, a frame the app is still repainting. Returns null
  // if the emulator internals are unavailable (degrade — the caller treats that
  // as "unknown").
  _readViewport() {
    try {
      const buffer = this._term.buffer.active;
      const rows = this._term.rows;
      const base = buffer.baseY; // first visible row (0 on the alt buffer)
      const lines = [];
      for (let r = 0; r < rows; r += 1) {
        const line = buffer.getLine(base + r);
        lines.push(line ? line.translateToString(true) : "");
      }
      return {
        lines,
        rows,
        cursorRow: buffer.cursorY,
        cursorCol: buffer.cursorX,
        alt: buffer.type === "alternate",
        syncOutput: this._term.modes?.synchronizedOutputMode === true,
      };
    } catch {
      return null;
    }
  }

  // One consistent read for a decision, from ONE synchronous pass over the
  // buffer (a later parse can never split it): `view` (the _readViewport
  // shape), `frame` (each visible row's cells, text and dim bit; a blank cell
  // reads " ", a wide character's spacer "") and `modes` (bracketedPaste,
  // mouse). Take it right after readViewport() resolves, the barrier. Null when
  // the mirror is unusable or the internals moved (bracketed paste unreadable):
  // every caller treats that as a refusal.
  readFrame() {
    if (this.broken || this.disposed) return null;
    try {
      const term = this._term;
      const buffer = term.buffer.active;
      const bracketedPaste = term.modes?.bracketedPasteMode;
      if (typeof bracketedPaste !== "boolean") return null;
      const lines = [];
      const rows = [];
      for (let r = 0; r < term.rows; r += 1) {
        const line = buffer.getLine(buffer.baseY + r);
        const cells = [];
        for (let x = 0; line && x < line.length; x += 1) {
          const cell = line.getCell(x);
          if (!cell) break;
          cells.push({ chars: cell.getWidth() === 0 ? "" : cell.getChars() || " ", dim: Boolean(cell.isDim()) });
        }
        lines.push(line ? line.translateToString(true) : "");
        rows.push({ cells });
      }
      const cursorRow = buffer.cursorY;
      const cursorCol = buffer.cursorX;
      return {
        view: {
          lines,
          rows: term.rows,
          cursorRow,
          cursorCol,
          alt: buffer.type === "alternate",
          syncOutput: term.modes?.synchronizedOutputMode === true,
        },
        frame: { rows, cursorRow, cursorCol },
        modes: { bracketedPaste, mouse: term.modes?.mouseTrackingMode ?? null },
      };
    } catch {
      return null;
    }
  }

  // Async point-in-time viewport read: resolves once everything fed BEFORE this
  // call has parsed (the same barrier discipline as snapshot(), so the footer
  // reflects the latest output), then reads the grid synchronously in the
  // completion path. Resolves null (never rejects) when the mirror is
  // unavailable/broken — activity sampling must fail soft.
  readViewport() {
    if (this.broken || this.disposed) return Promise.resolve(null);
    if (this._parsedSeq >= this._seq) {
      return Promise.resolve(this._readViewport());
    }
    return new Promise((resolve) => {
      this._barriers.push({
        seq: this._seq,
        produce: () => this._readViewport(),
        resolve,
        reject: () => resolve(null),
      });
    });
  }

  // True while data fed to this mirror is still unparsed (its share of the
  // parse-activity counter; diagnostics only).
  get parsing() {
    return this._parsing;
  }

  // Ops fed vs ops parsed (data and resize). parsed < fed means a barrier
  // taken now would wait: the host's "is this mirror behind" test, and the
  // probes' implementation-free oracle for which mirror moved.
  get progress() {
    return { fed: this._seq, parsed: this._parsedSeq };
  }

  // Sizes only (5.17's /api/diagnostics, through terminal-host's
  // mirrorStatsFor): never a grid read, so it needs no seeded mirror and parses
  // nothing. bufferRows is the normal buffer's allocated lines (scrollback +
  // rows), the one that holds the cost; the alternate buffer is rows alone.
  stats() {
    if (this.disposed) return { rows: 0, cols: 0, bufferRows: 0, disposed: true };
    try {
      const term = this._term;
      return { rows: term.rows, cols: term.cols, bufferRows: term.buffer.normal.length, disposed: false };
    } catch {
      return { rows: 0, cols: 0, bufferRows: 0, disposed: this.disposed };
    }
  }

  // Item 10b: put this mirror's viewer demand at the back of the FIFO. Returns
  // a handle whose release(reason) is idempotent. A no-op handle when the
  // mirror is unusable, after shutdown, or while a tenure cap bars it (until
  // it parses anything again). A boot hold at the head is handed over without
  // ending the hold.
  beginDemand() {
    if (this.broken || this.disposed || demandGate.closed) return NO_DEMAND;
    if (this._demandBarredAt !== null && this._parsedSeq <= this._demandBarredAt) {
      demandGate.counts.refusedBarred += 1;
      return NO_DEMAND;
    }
    const queue = demandGate.queue;
    const boot = demandGate.bootHold;
    if (boot && queue[0] === boot) {
      boot.done = true;
      clearTenure(boot);
      queue.shift();
      demandGate.counts.released.demand += 1;
      demandGate.bootHold = null;
      demandGate.bootHoldState = "demand";
    }
    const head = queue[0]?.screen;
    if (head && head !== this && head._parsedSeq < head._seq) demandGate.counts.queuedBehindBusy += 1;
    const entry = { screen: this, capMs: null, timer: null, done: false };
    queue.push(entry);
    demandGate.counts.demands += 1;
    if (queue.length > demandGate.counts.maxQueue) demandGate.counts.maxQueue = queue.length;
    if (queue[0] === entry) becameHead(entry);
    return {
      // False once released by any path (sent, cap, dispose, shutdown, …).
      get active() {
        return !entry.done;
      },
      release: (reason = "sent") => removeEntries([entry], reason),
    };
  }

  // Diagnostics: head | parked | queued | free.
  get demandState() {
    const queue = demandGate.queue;
    if (queue[0]?.screen === this) return "head";
    if (demandGate.parked.has(this)) return "parked";
    return queue.some((entry) => entry.screen === this) ? "queued" : "free";
  }

  // Resolves true once everything fed before this call has parsed; false at
  // once (or later) if the mirror is/becomes broken or disposed. Never rejects.
  // No seal: it reads nothing. The parse budget (mirror-seed-budget.js) holds a
  // token until a seed's whenParsed() settles.
  whenParsed() {
    if (this.broken || this.disposed) return Promise.resolve(false);
    if (this._parsedSeq >= this._seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      this._barriers.push({ seq: this._seq, produce: () => true, resolve, reject: () => resolve(false) });
    });
  }

  // Declare the mirror lost (a seed that threw): same path as a parse failure,
  // so pending barriers reject and every later reader takes the raw fallback.
  fail(error) {
    this._fail(error instanceof Error ? error : new Error(String(error)));
  }

  dispose() {
    this.disposed = true;
    releaseScreen(this, "disposed");
    this._clearParsing();
    const pending = this._barriers;
    this._barriers = [];
    this._ops = [];
    this._queuedChars = 0;
    for (const barrier of pending) {
      barrier.reject(new Error("screen disposed"));
    }
    try {
      this._term.dispose();
    } catch {
      /* already disposed */
    }
  }
}

// Probe/diagnostic oracle for "how many mirrors had unparsed DATA at once",
// independent of the parse budget: a mirror counts from its first queued data
// op until its parsed sequence catches up (or it breaks / is disposed).
const parseActivity = { now: 0, max: 0 };

export function terminalScreenParseStats() {
  return { now: parseActivity.now, max: parseActivity.max };
}

// --- Viewer demand priority (item 10b) ---------------------------------------
// One FIFO of demands across every mirror. While it is non-empty only the HEAD
// demand's mirror starts new ops; every other mirror parks at its next op
// boundary (an op already in xterm finishes: each chunk still parses exactly
// once, in order). Resumes run in a microtask, never inside a write callback,
// a barrier or a release. A screen keeps the head for at most holdMs in a row
// (its tenure, shared by all of its entries); at the cap every entry of that
// screen is released and the screen is barred from new demands until it
// parses something. The boot hold is a screenless head entry: background
// mirrors park until the first viewer demand takes it over, the first replay,
// its cap or shutdown. holdMs 0 = off: nothing parks, no timers, counts only.
// parkMaxChars (0 = unbounded) caps what a parked mirror may queue: past it
// the mirror parses on (counted in backlogStarts) until back under it.
const demandGate = {
  holdMs: 0,
  parkMaxChars: 0,
  setTimer: setTimeout,
  clearTimer: clearTimeout,
  now: () => performance.now(),
  closed: false, // shutdown: beginDemand returns the no-op handle
  queue: [], // {screen|null, capMs, timer, done}; queue[0] is the head
  parked: new Set(),
  idleListeners: [],
  holdStartedAt: null, // a hold = the queue non-empty with holdMs > 0
  headScreen: null, // the screen whose tenure runs, and since when
  headSince: 0,
  bootHold: null,
  bootHoldState: "off", // off | held | demand | replay | cap | shutdown
  counts: freshDemandCounts(),
};
const NO_DEMAND = Object.freeze({ active: false, release() {} });

function freshDemandCounts() {
  return {
    demands: 0,
    released: { sent: 0, raw: 0, closed: 0, disposed: 0, broken: 0, cap: 0, shutdown: 0, demand: 0, replay: 0 },
    capped: 0, // tenure caps of a viewer demand (events; released.cap counts entries)
    refusedBarred: 0,
    queuedBehindBusy: 0, // a demand queued behind a head mirror with unparsed ops
    maxQueue: 0,
    holds: 0,
    maxHoldMs: 0,
    startsWhileHeld: 0, // ops started by a non-head mirror (gate off only)
    backlogStarts: 0, // ops a non-head mirror started past parkMaxChars (gate on)
  };
}

function clearTenure(entry) {
  if (entry.timer == null) return;
  try {
    demandGate.clearTimer(entry.timer);
  } catch {
    // An already-fired or foreign handle: nothing to clear.
  }
  entry.timer = null;
}

function armTenure(entry, ms) {
  clearTenure(entry);
  if (demandGate.holdMs <= 0) return;
  try {
    entry.timer = demandGate.setTimer(() => {
      entry.timer = null;
      capEntry(entry);
    }, Math.max(0, ms));
    entry.timer?.unref?.();
  } catch {
    entry.timer = null;
  }
}

function wake(screen) {
  if (!demandGate.parked.delete(screen)) return;
  queueMicrotask(() => screen._pump());
}

function wakeAll() {
  for (const screen of [...demandGate.parked]) wake(screen);
}

function becameHead(entry) {
  const now = demandGate.now();
  if (demandGate.holdMs > 0 && demandGate.holdStartedAt === null) {
    demandGate.holdStartedAt = now;
    demandGate.counts.holds += 1;
  }
  // Tenure is per screen: a second entry of the head screen inherits the clock.
  if (!entry.screen || entry.screen !== demandGate.headScreen) {
    demandGate.headScreen = entry.screen;
    demandGate.headSince = now;
  }
  const capMs = entry.capMs ?? demandGate.holdMs;
  armTenure(entry, capMs - (now - demandGate.headSince));
  if (entry.screen) wake(entry.screen);
}

function endHold() {
  const startedAt = demandGate.holdStartedAt;
  demandGate.holdStartedAt = null;
  demandGate.headScreen = null;
  wakeAll();
  if (startedAt === null) return;
  const heldMs = demandGate.now() - startedAt;
  if (heldMs > demandGate.counts.maxHoldMs) demandGate.counts.maxHoldMs = heldMs;
  for (const listener of [...demandGate.idleListeners]) {
    try {
      listener();
    } catch {
      // One listener's failure never stops the others or the gate.
    }
  }
}

// Removes entries (idempotent per entry); a removed head passes the head on,
// and an emptied queue ends the hold.
function removeEntries(entries, reason) {
  const queue = demandGate.queue;
  const head = queue[0];
  let removedHead = false;
  for (const entry of entries) {
    if (!entry || entry.done) continue;
    entry.done = true;
    clearTenure(entry);
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    const released = demandGate.counts.released;
    released[reason] = (released[reason] || 0) + 1;
    if (entry === demandGate.bootHold) {
      demandGate.bootHold = null;
      demandGate.bootHoldState = reason;
    }
    if (entry === head) removedHead = true;
  }
  if (!removedHead) return;
  if (queue.length) becameHead(queue[0]);
  else endHold();
}

function releaseScreen(screen, reason) {
  demandGate.parked.delete(screen);
  const entries = demandGate.queue.filter((entry) => entry.screen === screen);
  if (entries.length) removeEntries(entries, reason);
}

function capEntry(entry) {
  if (entry.done) return;
  const screen = entry.screen;
  if (!screen) return void removeEntries([entry], "cap");
  demandGate.counts.capped += 1;
  screen._demandBarredAt = screen._parsedSeq;
  releaseScreen(screen, "cap");
}

// The host configures the gate once; probes reconfigure between cases. Resets
// the counters and drops any entries (without idle callbacks).
export function configureScreenDemand({ holdMs = 0, parkMaxChars = 0, setTimer, clearTimer, now } = {}) {
  for (const entry of demandGate.queue) {
    entry.done = true;
    clearTenure(entry);
  }
  demandGate.queue = [];
  demandGate.holdMs = Math.max(0, Math.floor(Number(holdMs) || 0));
  demandGate.parkMaxChars = Math.max(0, Math.floor(Number(parkMaxChars) || 0));
  demandGate.setTimer = setTimer || setTimeout;
  demandGate.clearTimer = clearTimer || clearTimeout;
  demandGate.now = now || (() => performance.now());
  demandGate.closed = false;
  demandGate.holdStartedAt = null;
  demandGate.headScreen = null;
  demandGate.bootHold = null;
  demandGate.bootHoldState = "off";
  demandGate.counts = freshDemandCounts();
  wakeAll();
}

// Background parsing waits for the first viewer: a screenless head entry,
// capped at capMs. A no-op when off, after shutdown, or with a queue already.
export function beginBootHold(capMs) {
  if (demandGate.holdMs <= 0 || demandGate.closed || demandGate.bootHold || demandGate.queue.length) {
    return false;
  }
  const entry = { screen: null, capMs: Number(capMs) > 0 ? Number(capMs) : demandGate.holdMs, timer: null, done: false };
  demandGate.queue.push(entry);
  demandGate.bootHold = entry;
  demandGate.bootHoldState = "held";
  becameHead(entry);
  return true;
}

// Restarts the boot hold's cap clock (the server can answer viewers only
// after its synchronous boot work; the cap is measured from then).
export function rearmBootHoldCap() {
  const entry = demandGate.bootHold;
  if (!entry || demandGate.queue[0] !== entry) return;
  demandGate.headSince = demandGate.now();
  armTenure(entry, entry.capMs);
}

export function releaseBootHold(reason = "replay") {
  if (demandGate.bootHold) removeEntries([demandGate.bootHold], reason);
}

// Shutdown: release everything and refuse new demands. Parked mirrors resume.
export function releaseAllScreenDemands(reason = "shutdown") {
  demandGate.closed = true;
  removeEntries([...demandGate.queue], reason);
  wakeAll();
}

export function screenDemandHeld() {
  return demandGate.holdMs > 0 && demandGate.queue.length > 0;
}

export function onScreenDemandIdle(listener) {
  if (typeof listener !== "function") return () => {};
  demandGate.idleListeners.push(listener);
  return () => {
    const index = demandGate.idleListeners.indexOf(listener);
    if (index >= 0) demandGate.idleListeners.splice(index, 1);
  };
}

// Counts and labels only.
export function screenDemandStats() {
  const counts = demandGate.counts;
  return {
    holdMs: demandGate.holdMs,
    parkMaxChars: demandGate.parkMaxChars,
    held: screenDemandHeld(),
    queue: demandGate.queue.length,
    parked: demandGate.parked.size,
    bootHold: demandGate.bootHoldState,
    ...counts,
    released: { ...counts.released },
  };
}

export function createTerminalScreen({ cols, rows } = {}) {
  if (!SCREEN_STATE_ENABLED) return null;
  try {
    return new TerminalScreen({ cols, rows });
  } catch (error) {
    log.warn("terminal-screen: unable to create mirror:", error.message);
    return null;
  }
}
