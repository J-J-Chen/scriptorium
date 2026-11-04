// Regression probe: the P4 snapshot splice (canonical screen state).
//
// Exercises the seams the snapshot protocol newly creates, which no other
// probe can reach:
//   - connect WHILE a high-rate writer floods the pty: the first data message
//     must be a RIS-prefixed snapshot, live must never re-deliver snapshot
//     content, and the RENDERED splice must be gapless and duplicate-free
//     (the seal can land mid-line, so raw string equality is too strict);
//   - connect while the stream is parked MID-OSC: the snapshot must replant
//     the client parser into the same mid-sequence state (dangling tail) —
//     and once later output terminates the abandoned OSC (xterm ends strings
//     at ESC + non-ST), the tracker must follow or every later snapshot
//     replants a stale string state and duplicates content;
//   - alt-screen/mouse/cursor fidelity: a snapshot of a fullscreen app must
//     land a fresh client on the ALTERNATE buffer with SGR mouse encoding and
//     explicit cursor visibility (the 2026-06-10 replay-modes class, asserted end-to-end
//     through a real emulator);
//   - payload bound: overdraw-heavy history must snapshot to a fraction of
//     the raw transcript — proven snapshot-path-active via an erased marker
//     that only the raw transcript would retain;
//   - kill switch: REPORT_VIEWER_SCREEN_STATE=0 serves the RAW transcript,
//     discriminated by that same erased marker.
import fsSync from "node:fs";
import path from "node:path";
import { createTerminalScreen } from "../terminal-screen.js";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  maxOf,
  minOf,
  missingFromRange,
  numbersIn,
  renderThrough,
  sleep,
} from "./probe-lib.mjs";

// A resize queued behind an in-flight write used to run INSIDE its callback.
// xterm's resize flush then parsed the completed chunk a second time. Assert
// the public snapshot result, including a barrier before the first resize.
{
  const screen = createTerminalScreen({ cols: 80, rows: 24 });
  try {
    screen.feed("ONE\r\n");
    const beforeResize = screen.snapshot();
    screen.resize(100, 30);
    screen.feed("TWO\r\n");
    screen.resize(60, 20);
    screen.feed("THREE\r\n");
    const afterResize = screen.snapshot();
    const before = await renderThrough(await beforeResize);
    const after = await renderThrough(await afterResize, 60, 20);
    try {
      check("queued resize: earlier snapshot barrier stays exact", before.text.trim() === "ONE", before.text.trim());
      check("queued resize: output parses exactly once in order", after.text.trim() === "ONE\nTWO\nTHREE", after.text.trim());
      check("queued resize: cursor follows the three original lines", after.term.buffer.active.cursorY === 3);
      screen.feed("FOUR\r\n");
      const continued = await screen.readViewport();
      check("queued resize: later writes continue normally", continued.lines.slice(0, 4).join("\n") === "ONE\nTWO\nTHREE\nFOUR");
    } finally {
      before.term.dispose();
      after.term.dispose();
    }
  } finally {
    screen.dispose();
  }
}

// Pin the default-policy regression independently of a developer's intentional
// REPORT_VIEWER_SCREEN_SCROLLBACK override. Other probes can cover custom caps.
const harness = await bootProbeServer({
  graceMs: 500,
  env: { REPORT_VIEWER_SCREEN_SCROLLBACK: "20000" },
});
try {
  // --- 1. Splice under a full-rate flood -----------------------------------
  const burst = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerA = await connectTerminal(harness.port, burst.id);
  await viewerA.settle(800, 10000);
  viewerA.send("i=0; while true; do i=$((i+1)); printf 'BURST-%05d\\r\\n' $i; done\r");
  await viewerA.waitFor(/BURST-\d{5}/, 8000);
  await sleep(400); // let the flood build real backlog

  const viewerB = await connectTerminal(harness.port, burst.id);
  const burstReplay = await captureReplay(viewerB);
  await sleep(800);
  viewerB.send("\x03");
  await viewerB.settle(800, 8000);

  check("flood: replay is RIS-prefixed", burstReplay.ris);
  const liveRaw = viewerB.dataMessages.slice(1).join("");
  const replayBursts = numbersIn(burstReplay.replay, "BURST-");
  const liveBursts = numbersIn(liveRaw, "BURST-");
  const maxReplayBurst = maxOf(replayBursts);
  const minLiveBurst = liveBursts.size ? minOf(liveBursts) : -1;
  check("flood: live data flows after the snapshot", liveBursts.size > 0, `${liveBursts.size} live lines`);
  check(
    "flood: live never re-delivers snapshot content (no dup)",
    minLiveBurst > maxReplayBurst,
    `snapshot ends at ${maxReplayBurst}, live starts at ${minLiveBurst}`,
  );
  // The seal can land mid-line: the boundary line is split across snapshot
  // grid and live bytes, so splice correctness is asserted on the RENDERED
  // result (the emulator reassembles the split line at the cursor). Only the
  // seam NEIGHBORHOOD is rendered — the full live capture is hundreds of
  // thousands of lines and would scroll the seam out of any render buffer.
  const spliced = await renderThrough(`\x1bc${burstReplay.replay}${liveRaw.slice(0, 100000)}`);
  const splicedBursts = numbersIn(spliced.text, "BURST-");
  const seamHole = missingFromRange(
    splicedBursts,
    Math.max(1, maxReplayBurst - 200),
    Math.min(maxOf(splicedBursts), minLiveBurst + 200),
  );
  check(
    "flood: rendered splice is gapless across the seam",
    seamHole.length === 0,
    seamHole.length ? `missing ${seamHole.slice(0, 8).join(",")}` : "seam window contiguous",
  );
  let seamDup = "";
  for (let n = maxReplayBurst; n <= minLiveBurst; n += 1) {
    const token = `BURST-${String(n).padStart(5, "0")}`;
    const count = spliced.text.split(token).length - 1;
    if (count !== 1) seamDup = `${token} x${count}`;
  }
  check("flood: every seam line renders exactly once", seamDup === "", seamDup);
  await harness.deleteTerminal(burst.id);

  // --- 2. Connect while parked mid-OSC --------------------------------------
  const parked = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerP = await connectTerminal(harness.port, parked.id);
  await viewerP.settle(800, 10000);
  // The '' split keeps the literal out of the command echo, so any PARKED in
  // a rendered grid can only come from mis-parsed OSC payload. The trailing
  // `sleep` keeps the shell from printing its prompt — the prompt's ESC would
  // legitimately terminate the OSC (xterm ends strings at ESC + non-ST) and
  // un-park the stream.
  viewerP.send("printf '\\033]0;PAR''KED'; sleep 4\r");
  await sleep(1000); // stream now ends inside an unterminated OSC

  const viewerQ = await connectTerminal(harness.port, parked.id);
  const parkedReplay = await captureReplay(viewerQ);
  check(
    "mid-OSC: snapshot carries the dangling tail",
    parkedReplay.replay.includes("\x1b]0;PARKED"),
  );

  // Later output terminates the abandoned OSC (the prompt's first ESC); the
  // tracker must return to ground — a stuck IN_STRING would make this next
  // snapshot replant a stale string state and duplicate content.
  await sleep(4000); // sleep ends; the prompt's ESC terminates the OSC
  viewerP.send("echo AFTER''-PARK\r");
  await viewerP.waitFor(/AFTER-PARK/, 8000);
  await sleep(300);
  const viewerQ2 = await connectTerminal(harness.port, parked.id);
  const after = await captureReplay(viewerQ2);
  const afterRender = await renderThrough(`\x1bc${after.replay}`);
  const afterCount = afterRender.text.split("AFTER-PARK").length - 1;
  check("mid-OSC: post-park snapshot renders new output exactly once", afterCount === 1, `count=${afterCount}`);
  check("mid-OSC: abandoned OSC payload never renders as text", !afterRender.text.includes("PARKED"));
  check(
    "mid-OSC: post-park snapshot carries no stale dangling tail",
    !after.replay.endsWith("\x1b]0;PARKED"),
  );

  viewerP.send("printf '\\007'; echo TITLE-CLOSED\r");
  await viewerQ.waitFor(/TITLE-CLOSED/, 8000);
  const qRender = await renderThrough(viewerQ.dataMessages.join(""));
  check("mid-OSC: parked viewer's payload never renders as text", !qRender.text.includes("PARKED"));
  check("mid-OSC: stream continues normally after the terminator", qRender.text.includes("TITLE-CLOSED"));
  await harness.deleteTerminal(parked.id);

  // --- 3. Alt-screen + mouse + cursor-visibility fidelity -------------------
  const alt = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerR = await connectTerminal(harness.port, alt.id);
  await viewerR.settle(800, 10000);
  // The trailing newline puts the prompt on row 2: zsh's PROMPT_CR redraw
  // (the generated rc unsets prompt_sp) clears the row it starts on.
  viewerR.send(
    "printf '\\033[?1049h\\033[?1002h\\033[?1006h\\033[?25l\\033[?25h\\033[2J\\033[HALT''SCREEN-UP\\n'\r",
  );
  await sleep(600);
  const viewerS = await connectTerminal(harness.port, alt.id);
  const altReplay = await captureReplay(viewerS);
  const altRender = await renderThrough(`\x1bc${altReplay.replay}`);
  check("alt: fresh client lands on the alternate buffer", altRender.term.buffer.active.type === "alternate");
  check("alt: screen content present", altRender.text.includes("ALTSCREEN-UP"));
  let encoding = "";
  try {
    // coreMouseService was renamed mouseStateService in xterm 6.1.0-beta.
    const core = altRender.term._core;
    encoding = (core.coreMouseService || core.mouseStateService).activeEncoding;
  } catch {
    encoding = "unreadable";
  }
  check("alt: SGR mouse encoding re-asserted (?1006h)", encoding === "SGR", `encoding=${encoding}`);
  check(
    "alt: cursor visibility asserted explicitly (stale ?25l on a client must heal)",
    altReplay.replay.includes("\x1b[?25h"),
  );
  await harness.deleteTerminal(alt.id);

  // --- 4. Payload bound under overdraw --------------------------------------
  const over = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerT = await connectTerminal(harness.port, over.id);
  await viewerT.settle(800, 10000);
  // The erased marker survives only in the raw transcript — its absence from
  // the replay proves the snapshot path served this connect.
  viewerT.send("printf 'RAW-ONLY''-MARK\\033[2K\\r'\r");
  await sleep(300);
  viewerT.send(
    "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); printf '\\rOVER-%05d' $i; done; echo; echo OVER-D''ONE\r",
  );
  await viewerT.waitFor(/OVER-DONE/, 60000);
  await viewerT.settle(800, 5000);
  const transcriptSize = fsSync.statSync(
    path.join(harness.stateDir, "transcripts", `${over.id}.log`),
  ).size;
  const viewerU = await connectTerminal(harness.port, over.id);
  const overReplay = await captureReplay(viewerU);
  check("overdraw premise: transcript exceeds 200KB", transcriptSize > 200000, `${transcriptSize}B`);
  check(
    "overdraw: snapshot is a fraction of the raw transcript",
    overReplay.replay.length < transcriptSize / 5,
    `transcript ${transcriptSize}B → snapshot ${overReplay.replay.length}B`,
  );
  check(
    "overdraw: snapshot path active (erased marker absent from the replay)",
    !overReplay.replay.includes("RAW-ONLY-MARK"),
  );
  await harness.deleteTerminal(over.id);

  // --- 5. Deep scrollback survives a fresh viewer --------------------------
  // The browser keeps 50k rows, but a fresh/reconnected viewer starts from the
  // server mirror snapshot. Retain materially more than the old 10k default so
  // long agent output is not silently cut off on a reconnect.
  const history = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerHistory = await connectTerminal(harness.port, history.id);
  await viewerHistory.settle(800, 10000);
  viewerHistory.send(
    "i=1; while [ $i -le 15000 ]; do printf 'SCROLLBACK-%05d\\r\\n' $i; i=$((i+1)); done; echo SCROLLBACK-D''ONE\r",
  );
  await viewerHistory.waitFor(/SCROLLBACK-DONE/, 60000);
  const viewerHistoryReconnect = await connectTerminal(harness.port, history.id);
  const historyReplay = await captureReplay(viewerHistoryReconnect, 30000);
  check(
    "scrollback: a fresh viewer retains history beyond the former 10k mirror cap",
    historyReplay.replay.includes("SCROLLBACK-00001") &&
      historyReplay.replay.includes("SCROLLBACK-15000"),
  );
  await harness.deleteTerminal(history.id);
} finally {
  await harness.shutdown();
}

// --- 6. Kill switch: raw replay path ----------------------------------------
const rawHarness = await bootProbeServer({
  graceMs: 500,
  env: { REPORT_VIEWER_SCREEN_STATE: "0" },
});
try {
  const plain = await rawHarness.createTerminal({ cols: 80, rows: 24 });
  const viewer1 = await connectTerminal(rawHarness.port, plain.id);
  await viewer1.settle(800, 10000);
  // Erased-marker discriminator: only the append-only RAW transcript retains
  // bytes the program erased from the grid; a serialized snapshot cannot.
  viewer1.send("printf 'RAW-ONLY''-MARK\\033[2K\\rREPLACED\\r\\n'\r");
  await viewer1.waitFor(/REPLACED/, 8000);
  const viewer2 = await connectTerminal(rawHarness.port, plain.id);
  const rawReplay = await captureReplay(viewer2);
  check("kill switch: raw replay is RIS-prefixed", rawReplay.ris);
  check(
    "kill switch: replay is the RAW transcript (erased bytes retained)",
    rawReplay.replay.includes("RAW-ONLY-MARK"),
  );
} finally {
  await rawHarness.shutdown();
}
finish("probe-snapshot");
