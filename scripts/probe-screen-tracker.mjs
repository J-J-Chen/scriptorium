// Unit probe: the escape-sequence tail tracker (terminal-screen.js
// SequenceTailTracker) — a DIFFERENTIAL check of its one-pass IN_STRING
// terminator scan against the per-candidate indexOf scan it replaced.
//
// The tracker's dangling tail is what every snapshot appends at the seam (it
// replants the client's parser mid-sequence), so byte-identity IS the contract:
// after EVERY push the returned tail, `state`, `pending` and `bellTerminates`
// must equal the legacy tracker's (a tail-only compare misses a divergence
// that a later chunk would reveal). The streams aim at where the two scans
// could plausibly differ: box-drawing text whose LOW byte collides with a stop
// byte (U+2518/251A/251B/2507 ↔ CAN/SUB/ESC/BEL), BEL inside a DCS (not a
// terminator there), CAN/SUB aborts, ESC + a non-ST byte, ESC and `\` split
// across chunks, surrogate pairs split across chunks, strings longer than
// TAIL_CAP (the head/tail collapse), one-byte and two-byte strings, at feed()'s
// 1MB slices and at random 1–97 character splits. A negative self-test proves
// the harness catches the sticky-`y` mistake, and a same-run speed ratio
// catches a revert to the quadratic scan. Fixed PRNG seed (PROBE_SEED
// overrides); sizes are bounded because the legacy reference is the quadratic
// code (it must fit probe-unit.sh's ~15s budget).
//
// Section 5 checks TerminalScreen.readFrame() (3.22), the one public read of a
// mirror's grid, cells and modes: its shape over a real mirror, its null when
// disposed, and that no source outside terminal-screen.js reads `_term`.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SequenceTailTracker, createTerminalScreen } from "../terminal-screen.js";
import { check, finish } from "./probe-lib.mjs";
import { ROOT, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

// Mirrors terminal-screen.js (the differential compare would flag a drift).
const GROUND = 0;
const SAW_ESC = 1;
const IN_CSI = 2;
const IN_STRING = 3;
const IN_STRING_ESC = 4;
const ESC_INTERMEDIATE = 5;
const CAN = "\x18";
const SUB = "\x1a";
const TAIL_CAP = 8192;
const TAIL_KEEP_HEAD = 64;
const BATCH_CAP_BYTES = 1 << 20; // feed()'s slice size

// The tracker as it was before the one-pass scan — push() verbatim except that
// the IN_STRING stop search is the `_stringStop` hook (body = the old
// per-candidate indexOf loop), so the sticky variant below can swap only that.
class LegacyTracker {
  constructor() {
    this.state = GROUND;
    this.pending = "";
    this.bellTerminates = false;
  }

  _stringStop(chunk, i) {
    let stop = -1;
    let stopCh = "";
    for (const candidate of this.bellTerminates ? ["\x1b", CAN, SUB, "\x07"] : ["\x1b", CAN, SUB]) {
      const at = chunk.indexOf(candidate, i);
      if (at >= 0 && (stop < 0 || at < stop)) {
        stop = at;
        stopCh = candidate;
      }
    }
    return [stop, stopCh];
  }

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
            this.state = ESC_INTERMEDIATE;
          } else {
            this.state = GROUND;
            this.pending = "";
          }
          break;
        }
        case ESC_INTERMEDIATE: {
          const code = ch.charCodeAt(0);
          if (code >= 0x20 && code <= 0x2f) {
            this._append(ch);
            i += 1;
            break;
          }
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
          const [stop, stopCh] = this._stringStop(chunk, i);
          if (stop < 0) {
            this._append(chunk.slice(i));
            i = length;
          } else if (stopCh === "\x1b") {
            this._append(chunk.slice(i, stop + 1));
            this.state = IN_STRING_ESC;
            i = stop + 1;
          } else {
            this.pending = "";
            this.state = GROUND;
            i = stop + 1;
          }
          break;
        }
        case IN_STRING_ESC: {
          if (ch === "\\") {
            this.pending = "";
            this.state = GROUND;
            i += 1;
          } else {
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
      this.pending = this.pending.slice(0, TAIL_KEEP_HEAD) + this.pending.slice(-TAIL_KEEP_HEAD);
    }
  }
}

// The documented wrong turn: a sticky single-character class only tests
// position i, so a string payload never "finds" its terminator.
const STICKY_BEL = /[\x1b\x18\x1a\x07]/y;
const STICKY = /[\x1b\x18\x1a]/y;
class StickyTracker extends LegacyTracker {
  _stringStop(chunk, i) {
    const re = this.bellTerminates ? STICKY_BEL : STICKY;
    re.lastIndex = i;
    const match = re.exec(chunk);
    return match ? [match.index, match[0]] : [-1, ""];
  }
}

// Push the same chunks through a fresh reference and candidate; compare the
// full observable state after every push. Returns the first divergence (or
// null) plus coverage flags read off the reference's state.
const cover = {
  dcsBel: false, // a DCS still open with a BEL in its payload
  boxInString: false, // stop-byte-colliding box drawing inside an open string
  collapsed: false, // TAIL_CAP head/tail collapse of an open string
  stEscSplit: false, // a chunk ended on the ESC of a possible ST
  surrogateSplit: false, // a chunk ended inside a surrogate pair
};
function diff(chunks, Candidate = SequenceTailTracker) {
  const ref = new LegacyTracker();
  const cand = new Candidate();
  for (let n = 0; n < chunks.length; n += 1) {
    const a = ref.push(chunks[n]);
    const b = cand.push(chunks[n]);
    if (a !== b || ref.state !== cand.state || ref.pending !== cand.pending || ref.bellTerminates !== cand.bellTerminates) {
      return {
        at: n,
        detail: JSON.stringify({
          chunk: chunks[n].slice(0, 80),
          ref: [ref.state, ref.pending.slice(0, 80), ref.bellTerminates, a.length],
          cand: [cand.state, cand.pending.slice(0, 80), cand.bellTerminates, b.length],
        }),
      };
    }
    if (ref.state === IN_STRING || ref.state === IN_STRING_ESC) {
      if (!ref.bellTerminates && ref.pending.startsWith("\x1bP") && ref.pending.includes("\x07")) cover.dcsBel = true;
      if (/[┘┚┛┇]/.test(ref.pending)) cover.boxInString = true;
      if (ref.pending.length === 2 * TAIL_KEEP_HEAD) cover.collapsed = true;
      if (ref.state === IN_STRING_ESC) cover.stEscSplit = true;
    }
    const last = chunks[n].charCodeAt(chunks[n].length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cover.surrogateSplit = true;
  }
  return null;
}

// --- 1. Directed cases: the named hazards, with known answers -----------------
// Each is [label, chunks, expected tail after the LAST chunk].
const BOX = "┘┚┛┇"; // low bytes 0x18 0x1a 0x1b 0x07
const directed = [
  ["OSC BEL-terminated", ["\x1b]0;title\x07"], ""],
  ["OSC ST-terminated", ["\x1b]8;;https://e.com\x1b\\"], ""],
  ["empty OSC: terminator at the scan's first index", ["\x1b]\x07after"], ""],
  ["empty DCS: ESC at the scan's first index", ["\x1bP\x1b\\after"], ""],
  ["ESC | \\ split across chunks", ["\x1b]0;t\x1b", "\\"], ""],
  ["ESC split, next chunk not ST", ["\x1b]0;t\x1b", "[31"], "\x1b[31"],
  ["BEL inside DCS does not terminate", ["\x1bPq\x07still dcs"], "\x1bPq\x07still dcs"],
  ["BEL inside DCS, then ST", ["\x1bPq\x07x\x1b\\tail"], ""],
  ["CAN aborts OSC", ["\x1b]0;a\x18b"], ""],
  ["SUB aborts DCS", ["\x1bPdcs\x1arest"], ""],
  ["CAN aborts CSI", ["\x1b[12\x18"], ""],
  ["ESC + non-ST ends string, starts CSI", ["\x1b]0;a\x1b[31"], "\x1b[31"],
  ["ESC + ESC inside string", ["\x1b]0;a\x1b\x1b]2;b"], "\x1b]2;b"],
  ["box drawing in OSC is not a stop", [`\x1b]0;${BOX}`], `\x1b]0;${BOX}`],
  ["box drawing in DCS is not a stop", [`\x1bP${BOX}`, BOX], `\x1bP${BOX}${BOX}`],
  ["box drawing in OSC, then BEL", [`\x1b]0;${BOX}\x07`], ""],
  ["surrogate pair split inside OSC", ["\x1b]0;\ud83d", "\ude00\x07"], ""],
  ["abandoned OSC", ["\x1b]0;abandoned"], "\x1b]0;abandoned"],
  [
    "OSC longer than TAIL_CAP collapses head+tail",
    ["\x1b]1337;" + "x".repeat(TAIL_CAP * 2) + "END"],
    "\x1b]1337;" + "x".repeat(TAIL_KEEP_HEAD - 7) + "x".repeat(TAIL_KEEP_HEAD - 3) + "END",
  ],
  [
    "DCS longer than TAIL_CAP across many chunks, BEL kept",
    ["\x1bP", ...Array.from({ length: 30 }, () => `${BOX}\x07` + "y".repeat(500))],
    null, // tail checked differentially only
  ],
];
{
  const failures = [];
  for (const [label, chunks, want] of directed) {
    const d = diff(chunks);
    if (d) {
      failures.push(`${label}: diverged at chunk ${d.at} ${d.detail}`);
      continue;
    }
    if (want !== null) {
      const t = new SequenceTailTracker();
      let tail = "";
      for (const c of chunks) tail = t.push(c);
      if (tail !== want) failures.push(`${label}: tail ${JSON.stringify(tail.slice(0, 80))} want ${JSON.stringify(want.slice(0, 80))}`);
    }
  }
  check(`directed: ${directed.length} hazard cases match legacy + known tails`, failures.length === 0, failures.join("\n  "));
}

// --- 2. Fuzz -----------------------------------------------------------------
let seed = Number(process.env.PROBE_SEED) || 0x5eed1e55;
const rnd = () => {
  // mulberry32
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const int = (n) => Math.floor(rnd() * n);
const pick = (list) => list[int(list.length)];
const initialSeed = seed;

// Payload text. TWO_BYTE adds the colliding box drawing, CJK and astral
// (surrogate-pair) characters; LATIN1 keeps V8's string one-byte.
const LATIN1_CHARS = "abcxyz 0123;:=/.-_é\t".split("");
const TWO_BYTE_CHARS = [...LATIN1_CHARS, ...BOX, "漢", "字", "─", "│", "😀", "🚀"];
function text(chars, n) {
  let s = "";
  for (let k = 0; k < n; k += 1) s += pick(chars);
  return s;
}

function atoms(chars) {
  const pay = (n) => text(chars, n);
  return [
    () => pay(1 + int(60)),
    () => "\r\n",
    () => "\x07", // BEL in ground: inert
    () => pick([CAN, SUB]), // stray CAN/SUB in ground
    () => "\x1b[" + int(400) + ";" + int(9) + pick(["m", "H", "J", "K"]),
    () => "\x1b[?2026" + pick(["h", "l"]),
    () => "\x1b[" + int(99) + pick([CAN, SUB]), // CSI abort
    () => "\x1b" + pick(["(", ")", "#", " "]) + pick(["B", "0", "8", CAN]), // intermediates (+abort)
    () => "\x1b" + pick(["c", "7", "8", "=", ">"]), // single final
    () => "\x1b]0;" + pay(int(40)) + "\x07", // OSC BEL
    () => "\x1b]8;;" + pay(int(40)) + "\x1b\\", // OSC ST
    () => "\x1b]133;" + pick(["A", "B", "C", "D;0"]) + pick(["\x07", "\x1b\\"]),
    () => "\x1b]1337;" + pay(TAIL_CAP - 50 + int(TAIL_CAP)) + "\x07", // > TAIL_CAP (sometimes)
    () => "\x1bP" + pay(int(30)) + "\x07" + pay(int(30)) + "\x1b\\", // BEL inside DCS
    () => "\x1bP" + pay(TAIL_CAP + int(4000)) + "\x1b\\", // DCS > TAIL_CAP
    () => "\x1b" + pick(["_", "^", "X"]) + pay(int(20)) + "\x1b\\", // APC / PM / SOS
    () => "\x1b" + pick(["]2;", "P"]) + pay(int(20)) + pick([CAN, SUB]) + pay(int(10)), // string abort
    () => "\x1b" + pick(["]0;", "P"]) + pay(int(20)) + "\x1b" + pick(["[31m", "]2;t\x07", "c", "\x1b\\"]), // ESC + non-ST
    () => "\x1b" + pick(["]0;", "P"]) + pay(int(20)), // abandoned string
    () => "\x1b", // lone / restarting ESC
    () => "\x1b\x1b[",
  ];
}
const LATIN1_ATOMS = atoms(LATIN1_CHARS);
const TWO_BYTE_ATOMS = atoms(TWO_BYTE_CHARS);

function stream(pool, n) {
  let s = "";
  while (s.length < n) s += pick(pool)();
  return s;
}
function splitRandom(s) {
  const chunks = [];
  for (let i = 0; i < s.length; ) {
    const k = 1 + int(97);
    chunks.push(s.slice(i, i + k));
    i += k;
  }
  return chunks;
}
function split1MB(s) {
  const chunks = [];
  for (let i = 0; i < s.length; i += BATCH_CAP_BYTES) chunks.push(s.slice(i, i + BATCH_CAP_BYTES));
  return chunks;
}

function fuzz(label, runs, make) {
  let firstFailure = null;
  for (let run = 0; run < runs && !firstFailure; run += 1) {
    const d = diff(make());
    if (d) firstFailure = `run ${run} chunk ${d.at} ${d.detail}`;
  }
  check(
    `${label}: ${runs} runs identical after every push`,
    !firstFailure,
    firstFailure ? `${firstFailure} (PROBE_SEED=${initialSeed})` : "",
  );
}

fuzz("random 1–97 splits, one-byte strings", 150, () => splitRandom(stream(LATIN1_ATOMS, 2_000 + int(60_000))));
fuzz("random 1–97 splits, two-byte strings", 150, () => splitRandom(stream(TWO_BYTE_ATOMS, 2_000 + int(60_000))));
// feed()'s 1MB slicing: each stream crosses at least one slice boundary, so a
// sequence (often a > TAIL_CAP string) straddles it.
fuzz("1MB slices, one-byte strings", 4, () => split1MB(stream(LATIN1_ATOMS, BATCH_CAP_BYTES + 200_000)));
fuzz("1MB slices, two-byte strings", 4, () => split1MB(stream(TWO_BYTE_ATOMS, BATCH_CAP_BYTES + 200_000)));
{
  // Hand-placed seams: an ESC that is the slice's LAST char (its `\` opens the
  // next slice), and a > TAIL_CAP OSC straddling the boundary.
  const bmp = TWO_BYTE_CHARS.filter((c) => c.length === 1); // exact lengths: no astral chars
  const pad = (n) => text(bmp, n);
  const escSeam = split1MB(pad(1000) + "\x1b]0;t" + pad(BATCH_CAP_BYTES - 1000 - 5 - 1) + "\x1b\\" + pad(500));
  const straddle = split1MB(pad(BATCH_CAP_BYTES - 100) + "\x1b]1337;" + pad(TAIL_CAP * 3) + "\x07" + pad(100));
  const seamFails = [escSeam, straddle].map((chunks) => diff(chunks)).filter(Boolean);
  check(
    "1MB slice seams: ESC|\\ and a > TAIL_CAP OSC straddling the boundary",
    escSeam[0].endsWith("\x1b") && escSeam[1].startsWith("\\") && seamFails.length === 0,
    seamFails.length ? JSON.stringify(seamFails) : "",
  );
}

check(
  "fuzz coverage: DCS+BEL, box drawing in strings, TAIL_CAP collapse, ESC|\\ split, surrogate split",
  Object.values(cover).every(Boolean),
  JSON.stringify(cover),
);

// --- 3. Negative self-test: the harness must catch a sticky-`y` scan ----------
{
  const directedHit = directed.some(([, chunks]) => diff(chunks, StickyTracker));
  let fuzzHit = false;
  for (let run = 0; run < 5 && !fuzzHit; run += 1) {
    fuzzHit = Boolean(diff(splitRandom(stream(TWO_BYTE_ATOMS, 5_000)), StickyTracker));
  }
  check("negative self-test: a sticky /y variant diverges (directed AND fuzz)", directedHit && fuzzHit);
}

// --- 4. The one-pass scan stays one pass --------------------------------------
// The differential compare cannot see a revert to the per-candidate indexOf
// loop (it IS the reference). On OSC-dense input with no CAN/SUB, that loop
// rescans to the end of the chunk for CAN and SUB at every string, quadratic in
// the chunk; the one-pass scan stops at each BEL. Measured as a ratio in the
// same run (best of 3 interleaved rounds each), so machine load cancels: ~100x
// here at 256 Ki characters, so the 5x floor leaves wide headroom.
{
  const unit = "text \x1b]0;title\x07";
  const chunk = unit.repeat(Math.ceil((256 * 1024) / unit.length)).slice(0, 256 * 1024);
  const timed = (Tracker) => {
    const tracker = new Tracker();
    const startedAt = performance.now();
    const tail = tracker.push(chunk);
    return { ms: performance.now() - startedAt, tail, state: tracker.state };
  };
  let legacyMs = Infinity;
  let currentMs = Infinity;
  let agree = true;
  for (let round = 0; round < 3; round += 1) {
    const legacy = timed(LegacyTracker);
    const current = timed(SequenceTailTracker);
    legacyMs = Math.min(legacyMs, legacy.ms);
    currentMs = Math.min(currentMs, current.ms);
    agree &&= legacy.tail === current.tail && legacy.state === current.state;
  }
  check(
    "one-pass scan: >= 5x faster than the per-candidate scan on OSC-dense input",
    agree && legacyMs >= 5 * currentMs,
    `legacy ${legacyMs.toFixed(2)}ms, current ${currentMs.toFixed(2)}ms (${(legacyMs / currentMs).toFixed(1)}x)`,
  );
}

// --- 5. readFrame(): one synchronous read of rows, cells, cursor and modes ------
{
  const screen = createTerminalScreen({ cols: 20, rows: 4 });
  // Row 0 plain, row 1 a dim run, row 2 a wide character; bracketed paste and
  // any-motion mouse tracking on; the cursor parked at row 2, column 5.
  screen.feed("ab c\r\n\x1b[2mdim\x1b[22m x\r\n中z\x1b[?2004h\x1b[?1003h\x1b[3;6H");
  const view = await screen.readViewport();
  const read = screen.readFrame();
  const cellsOf = (row) => read?.frame.rows[row].cells.map((cell) => `${cell.chars}${cell.dim ? "~" : ""}`).join("|");
  check(
    "readFrame: { view, frame, modes } and nothing else",
    read && Object.keys(read).join() === "view,frame,modes" && Object.keys(read.frame).join() === "rows,cursorRow,cursorCol" &&
      Object.keys(read.modes).join() === "bracketedPaste,mouse",
    JSON.stringify(read && Object.keys(read)),
  );
  check("readFrame: its view equals the barrier read's view", JSON.stringify(read?.view) === JSON.stringify(view), JSON.stringify(read?.view));
  check(
    "readFrame: one row per visible line, each the full width",
    read?.frame.rows.length === 4 && read.frame.rows.every((row) => row.cells.length === 20),
  );
  check(
    "readFrame: a blank cell reads a space; the dim bit rides each cell; a wide character's spacer reads empty",
    cellsOf(0).startsWith("a|b| |c| |") && cellsOf(1).startsWith("d~|i~|m~| |x| |") && cellsOf(2).startsWith("中||z| |"),
    `${cellsOf(0).slice(0, 12)} / ${cellsOf(1).slice(0, 16)} / ${cellsOf(2).slice(0, 10)}`,
  );
  check(
    "readFrame: the cursor and the modes",
    read?.frame.cursorRow === 2 && read.frame.cursorCol === 5 && read.view.cursorRow === 2 && read.view.cursorCol === 5 &&
      read.modes.bracketedPaste === true && read.modes.mouse === "any",
    JSON.stringify({ cursor: [read?.frame.cursorRow, read?.frame.cursorCol], modes: read?.modes }),
  );
  screen.dispose();
  check("readFrame: a disposed mirror reads null (a refusal, never a blank grid)", screen.readFrame() === null);
}
{
  // The pattern is assembled so this file's own text never matches it.
  const PRIVATE_TERM = new RegExp(`\\.${"_term"}\\b`);
  const readers = listFiles([...SERVER_GLOBS, ...SCRIPT_GLOBS])
    .filter((file) => file !== "terminal-screen.js")
    .filter((file) => PRIVATE_TERM.test(fs.readFileSync(path.join(ROOT, file), "utf8")));
  check("readFrame: no source outside terminal-screen.js reads the private `_term`", readers.length === 0, readers.join(", "));
}

finish("screen-tracker");
