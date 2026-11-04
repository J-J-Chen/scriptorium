// @ts-check
// transcript-lib.js — tail-cap semantics shared by server.js and ptyhost.js.
//
// The ptyhost daemon owns its terminal's transcript (append + trim) so capture
// survives server restarts; the server still READS transcripts (boot mirror
// seed, raw-replay fallback). Both sides must agree byte-for-byte on the trim
// cut and on the DEC-private-mode prelude, or a tail-capped replay loses the
// alt-screen/mouse modes set in the discarded prefix — the 2026-06-10
// replay-modes incident class. This module is that single source of truth.
//
// Imports only node built-ins: the daemon loads this file from disk at spawn,
// so a change here reaches daemons started between a merge and the restart.
import fsSync from "node:fs";

// The daemon's fallback tail cap, for a daemon spawned without --tail-bytes.
// The configured cap is the server's terminal.transcriptTailBytes row
// (config.js TRANSCRIPT_TAIL_BYTES: 10 MiB, 30 MiB under the legacy budget
// preset since phase 5 increment 5.13), passed to each ptyhost daemon as
// --tail-bytes; this module reads no env (phase 2 increment 2.4a), so the
// daemon's import graph never resolves config. Kept at 30 MiB: a daemon
// spawned between a merge and the restart imports this file with the old
// server's argv.
export const DEFAULT_TRANSCRIPT_TAIL_BYTES = 30 * 1024 * 1024;
// The trim high-water is the tail cap times this factor. Shared so the server
// mirror and the ptyhost daemon (which has its own TAIL_BYTES) can't drift.
export const TRANSCRIPT_TRIM_FACTOR = 1.5;
// A tail cap's trim high-water: the size past which a transcript is trimmed
// back to its tail (the daemon's).
export function transcriptTrimHighWater(tailBytes) {
  return Math.round(tailBytes * TRANSCRIPT_TRIM_FACTOR);
}

// Nudge a tail-cut forward so the kept bytes don't begin mid-UTF-8-sequence or
// mid-escape-sequence: skip continuation bytes, then cut just past the next
// newline (escape sequences and shell lines both end at or before one). Capped
// so a pathological newline-free stream still trims.
//
// Ptyhost transcripts additionally contain raw OSC-777 activity markers
// (`\x1b]777;rv;…\x07` — newline-free); a cut landing inside one would leak
// the marker payload into the replay as visible text, so a mid-marker cut
// advances past the marker's BEL.
const MARKER_INTRODUCER = Buffer.from("\x1b]777;rv;", "latin1");
// How far past its offset a cut may move (it also looks 256 bytes back), so
// readTailReplay needs only the bytes up to offset + this to place it.
const CUT_SEARCH_BYTES = 4096;
export function alignTranscriptCut(buffer, offset) {
  const cap = Math.min(buffer.length, offset + CUT_SEARCH_BYTES);
  let cut = offset;
  while (cut < cap && (buffer[cut] & 0xc0) === 0x80) cut += 1;
  const newline = buffer.indexOf(0x0a, cut);
  if (newline >= 0 && newline < cap) cut = newline + 1;
  const lookbackStart = Math.max(0, cut - 256);
  const lookback = buffer.subarray(lookbackStart, cut);
  const markerAt = lookback.lastIndexOf(MARKER_INTRODUCER);
  if (markerAt >= 0 && lookback.indexOf(0x07, markerAt) < 0) {
    const bel = buffer.indexOf(0x07, cut);
    if (bel >= 0 && bel < cap) return bel + 1;
  }
  return cut;
}

// DEC private modes whose set-point can fall in the DISCARDED prefix of a
// tail-capped transcript while still governing the kept tail. The worst case
// is claude's alt screen (?1049h once at session start): without re-asserting
// it, the replayed damage-rects render onto the NORMAL buffer — frame soup in
// scrollback, half-blank screen, and the wheel stops forwarding to the agent.
export const TRANSCRIPT_PRELUDE_MODES = new Set([
  1, 7, 9, 25, 47, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1047, 1049, 2004,
]);
// Modes that are ON by default in a reset terminal (deviation = `l`).
export const TRANSCRIPT_DEFAULT_ON_MODES = new Set([7, 25]);

// Terminal modes a dead process leaves asserted in its transcript. A FRESH
// shell respawned over kept history owns none of them:
// - input-generating mouse/focus/paste/cursor/keypad modes would encode user
//   input for a process that no longer exists, then type the reports into zsh
//   as garbage (the 2026-07-01 post-reboot mouse-paste bug);
// - alternate-screen selectors would strand the fresh shell on a buffer with
//   NO scrollback. Once mouse tracking is neutralized, that combination is
//   completely unscrollable (the 2026-07-30 review-workspace incident).
//
// The reset is written into the output stream once per fresh-shell-over-history
// (the zsh rc's REPLAYED branch), and fed to the screen mirror when a dead host
// is discovered, so snapshots, raw replays, and future preludes converge on a
// normal, non-input-reporting terminal. Ordinary reconnects to a LIVE process
// do not run this reset and must preserve every mode that process still owns.
// EMBEDDING CONSTRAINT: the rc inlines this inside printf '<...>' (ESC
// mapped to \e) — it must never contain %, single quotes, or backslash
// escapes other than ESC, or the generated rc breaks silently.
const LEGACY_FRESH_SHELL_INPUT_MODE_RESET =
  "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l" + // mouse tracking protocols
  "\x1b[?1005l\x1b[?1015l\x1b[?1006l\x1b[?1016l" + // mouse encodings
  "\x1b[?1004l" + // focus in/out reporting
  "\x1b[?2004l" + // bracketed paste
  "\x1b[?1l" + // DECCKM: cursor keys back to ANSI
  "\x1b[?66l\x1b>"; // application keypad off

// DECRST 1049 restores the normal buffer's saved cursor even when the parser is
// ALREADY on that normal buffer. Preserve the current cursor around the exits:
// on normal this prevents a jump to 0,0; on alt, DECRC runs after the switch and
// restores the normal buffer's own saved cursor (the one ?1049h saved).
const FRESH_SHELL_DISPLAY_MODE_RESET = "\x1b7\x1b[?47;1047;1049l\x1b8";

export const FRESH_SHELL_TERMINAL_RESET =
  LEGACY_FRESH_SHELL_INPUT_MODE_RESET + FRESH_SHELL_DISPLAY_MODE_RESET;

// Sessions respawned by code before 2026-07-30 already have the old input-only
// reset durably recorded in their transcript. Upgrade that exact viewer-owned
// boundary IN MEMORY while reconstructing history: the daemon remains the sole
// transcript writer, while a server restart immediately heals those sessions.
// Idempotence matters because current transcripts already contain the new reset.
export function normalizeFreshShellReplay(text) {
  text = String(text);
  if (!text.includes(LEGACY_FRESH_SHELL_INPUT_MODE_RESET)) return text;
  return text.replaceAll(
    LEGACY_FRESH_SHELL_INPUT_MODE_RESET,
    (reset, offset, source) =>
      source.startsWith(FRESH_SHELL_DISPLAY_MODE_RESET, offset + reset.length)
        ? reset
        : reset + FRESH_SHELL_DISPLAY_MODE_RESET,
  );
}

export function transcriptModePrelude(prefix) {
  // latin1 maps bytes 1:1, so escape-sequence regexes are exact on raw bytes.
  // Normalize legacy fresh-shell boundaries here too: if a later transcript
  // trim discards that boundary, its baked prelude must not resurrect the dead
  // process's alternate screen.
  const text = normalizeFreshShellReplay(prefix.toString("latin1"));
  const state = new Map();
  const pattern = /\x1bc|\x1b\[\?([0-9;]+)([hl])/g;
  let match;
  while ((match = pattern.exec(text))) {
    if (!match[1]) {
      state.clear(); // RIS from the program: back to defaults
      continue;
    }
    for (const param of match[1].split(";")) {
      const mode = Number(param);
      if (TRANSCRIPT_PRELUDE_MODES.has(mode)) state.set(mode, match[2]);
    }
  }
  let prelude = "";
  // Screen-buffer switches first (47, 1047, 1049).
  for (const mode of [47, 1047, 1049]) {
    if (state.get(mode) === "h") prelude += `\x1b[?${mode}h`;
  }
  for (const [mode, value] of state) {
    if (mode === 47 || mode === 1047 || mode === 1049) continue;
    const deviates = TRANSCRIPT_DEFAULT_ON_MODES.has(mode) ? value === "l" : value === "h";
    if (deviates) prelude += `\x1b[?${mode}${value}`;
  }
  return prelude;
}

// The shared core of trim (rewrite the file to a self-contained tail) and read
// (serve a self-contained tail): cut at a safe boundary, bake the still-active
// modes from the discarded prefix into a prelude.
export function composeTailReplay(buffer, tailBytes = DEFAULT_TRANSCRIPT_TAIL_BYTES) {
  if (buffer.length <= tailBytes) {
    return { cut: 0, prelude: "", kept: buffer };
  }
  const cut = alignTranscriptCut(buffer, buffer.length - tailBytes);
  return {
    cut,
    prelude: transcriptModePrelude(buffer.subarray(0, cut)),
    kept: buffer.subarray(cut),
  };
}

// composeTailReplay read from disk, for the daemon's HISTORY (ptyhost.js):
// returns one buffer of `headBytes` (left for the caller to fill) + the
// prelude + the kept tail, byte for byte what Buffer.concat([prelude, kept])
// of composeTailReplay(readFileSync(file)) holds after them. The tail is read
// straight into that buffer and only the discarded prefix (with the cut's
// search window) goes through a scratch read, so a compose allocates the tail
// once instead of four times (the file, the concat, the offset concat, the
// frame; phase 5 increment 5.21's review). Synchronous; throws when the file
// can't be read or ends before its size (the daemon is its only writer).
export function readTailReplay(filePath, tailBytes, headBytes = 0) {
  const fd = fsSync.openSync(filePath, "r");
  try {
    const size = fsSync.fstatSync(fd).size;
    if (size <= tailBytes) {
      const out = Buffer.allocUnsafe(headBytes + size);
      readExactly(fd, out, headBytes, size, 0);
      return out;
    }
    // alignTranscriptCut never looks past offset + CUT_SEARCH_BYTES, so on this
    // prefix it lands where it would on the whole file.
    const offset = size - tailBytes;
    const windowEnd = Math.min(size, offset + CUT_SEARCH_BYTES);
    const prefix = Buffer.allocUnsafe(windowEnd);
    readExactly(fd, prefix, 0, windowEnd, 0);
    const cut = alignTranscriptCut(prefix, offset);
    const prelude = Buffer.from(transcriptModePrelude(prefix.subarray(0, cut)), "latin1");
    const out = Buffer.allocUnsafe(headBytes + prelude.length + (size - cut));
    let at = headBytes + prelude.copy(out, headBytes);
    at += prefix.copy(out, at, cut);
    readExactly(fd, out, at, size - windowEnd, windowEnd);
    return out;
  } finally {
    fsSync.closeSync(fd);
  }
}

function readExactly(fd, buffer, offset, length, position) {
  for (let done = 0; done < length; ) {
    const read = fsSync.readSync(fd, buffer, offset + done, length - done, position + done);
    if (read === 0) throw new Error(`transcript ended ${length - done} bytes early`);
    done += read;
  }
}

// Rewrite a transcript AT REST to its tail: the daemon's own trim (the same
// composeTailReplay cut and mode prelude, so the result is byte-identical to
// what trimTranscript in ptyhost.js would write), for a transcript no daemon
// writes any more (phase 5 increment 5.14's retention sweep; the server calls
// it, the daemon never does). Synchronous, so the caller re-checks that no
// writer can appear and trims in the same tick. Written 0600 to a fresh temp
// file (O_EXCL: never through a planted link), its mtime kept (the file's age
// is its last output, which retention and /api/diagnostics read), then renamed
// over the original: a new inode, never a partial file. A file at or under
// tailBytes is left as it is (same inode, nothing written); a symlink or any
// non-regular file throws ENOTFILE. Returns {trimmed, before, after} in bytes.
export function trimTranscriptAtRest(filePath, tailBytes) {
  const stat = fsSync.lstatSync(filePath);
  if (!stat.isFile()) throw Object.assign(new Error(`not a regular file: ${filePath}`), { code: "ENOTFILE" });
  if (!(tailBytes > 0) || stat.size <= tailBytes) return { trimmed: false, before: stat.size, after: stat.size };
  const buffer = fsSync.readFileSync(filePath);
  if (buffer.length <= tailBytes) return { trimmed: false, before: buffer.length, after: buffer.length };
  const { prelude, kept } = composeTailReplay(buffer, tailBytes);
  const next = Buffer.concat([Buffer.from(prelude, "latin1"), kept]);
  const tmp = `${filePath}.rest-trim.tmp`;
  try {
    fsSync.rmSync(tmp, { force: true });
    fsSync.writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
    fsSync.chmodSync(tmp, 0o600);
    fsSync.utimesSync(tmp, stat.atime, stat.mtime);
    fsSync.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fsSync.rmSync(tmp, { force: true });
    } catch {
      /* the rename's own error is the one to report */
    }
    throw error;
  }
  return { trimmed: true, before: buffer.length, after: next.length };
}
