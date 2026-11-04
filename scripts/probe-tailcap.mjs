// Regression probe: tail-cap mode prelude.
//
// A program (claude) enters the alt screen ONCE at session start, then writes
// megabytes of damage-rects. When the transcript outgrows the tail cap, the
// ?1049h falls into the discarded prefix — without a prelude, the RIS replay
// renders the tail onto the NORMAL buffer: half-blank screen, frame soup in
// scrollback, wheel no longer forwarded to the agent (live incident:
// 2026-06-10 replay-modes). The server must re-assert still-active DEC private modes from
// the discarded prefix, both in the replay and in the trimmed on-disk file.
//
// Runs with the 1MB tail-cap floor so the cap is exercised in seconds.
import fsSync from "node:fs";
import path from "node:path";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  sleep,
} from "./probe-lib.mjs";

const TAIL_BYTES = 1 << 20;
const harness = await bootProbeServer({
  graceMs: 500,
  env: { REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: String(TAIL_BYTES) },
});
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const transcriptPath = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);

  const viewer1 = await connectTerminal(harness.port, terminal.id);
  await viewer1.settle(800, 10000);
  // Enter the alt screen + mouse modes once (claude's startup shape), then
  // push ~2MB of output so the set-sequences fall well past the tail cap and
  // the 1.5x high-water trim fires at least once.
  viewer1.send(
    "printf '\\033[?1049h\\033[?1000h\\033[?1006h\\033[2J\\033[H'; echo ALT-MARK; " +
      "seq -f 'FILLER-%07.0f' 1 130000; echo FILLER-DONE\r",
  );
  await viewer1.waitFor(/FILLER-DONE/, 60000);
  await viewer1.settle(800, 5000);

  const onDisk = fsSync.readFileSync(transcriptPath, "latin1");
  check(
    "transcript outgrew the tail cap (test premise)",
    onDisk.length > TAIL_BYTES || onDisk.includes("\x1b[?1049h"),
    `${onDisk.length} bytes on disk`,
  );

  // A fresh viewer's replay: the tail is pure filler, so any ?1049h in it must
  // be the server's prelude — and it must come BEFORE the tail content.
  const viewer2 = await connectTerminal(harness.port, terminal.id);
  const { replay, ris } = await captureReplay(viewer2);
  check("replay is RIS-prefixed", ris);
  // A serialized snapshot emits the normal grid (which contains the ECHOED
  // command text, including the word FILLER-) before the alt section, so the
  // robust ordering assertion is: the LAST filler content sits in the alt
  // part, after the ?1049h.
  const altAt = replay.indexOf("\x1b[?1049h");
  const lastFillerAt = replay.lastIndexOf("FILLER-");
  check(
    "replay re-asserts the alt screen ahead of the tail content",
    altAt >= 0 && lastFillerAt > altAt,
    `?1049h at ${altAt}, last FILLER at ${lastFillerAt}`,
  );
  check("replay re-asserts mouse tracking", replay.indexOf("\x1b[?1006h") >= 0);

  // The trimmed on-disk file must be self-contained the same way.
  const altOnDisk = onDisk.indexOf("\x1b[?1049h");
  const fillerOnDisk = onDisk.indexOf("FILLER-");
  check(
    "trimmed transcript bakes the prelude in",
    altOnDisk >= 0 && fillerOnDisk > altOnDisk,
    `?1049h at ${altOnDisk}, first FILLER at ${fillerOnDisk}`,
  );

  // Leaving the alt screen must drop it from future preludes: the deviation
  // tracking honors `l` resets, not just `h` sets.
  viewer1.send("printf '\\033[?1049l\\033[?1000l\\033[?1006l'; echo BACK-ON-MAIN\r");
  await viewer1.waitFor(/BACK-ON-MAIN/, 8000);
  await sleep(300);
  const viewer3 = await connectTerminal(harness.port, terminal.id);
  const { replay: replay3 } = await captureReplay(viewer3);
  // A snapshot of a main-screen terminal contains no ?1049h at all; a raw
  // replay contains the enter AND the later exit. Either way the client must
  // NOT be left on the alt screen.
  const lastEnter = replay3.lastIndexOf("\x1b[?1049h");
  const lastExit = replay3.lastIndexOf("\x1b[?1049l");
  check(
    "after the program leaves the alt screen, the replay ends on the main screen",
    lastEnter === -1 || lastExit > lastEnter,
    `last ?1049h at ${lastEnter}, last ?1049l at ${lastExit}`,
  );

  viewer1.close();
  viewer2.close();
  viewer3.close();
} finally {
  await harness.shutdown();
}

// --- Raw-replay path (kill-switched): the connect-time mode prelude ----------
// With snapshots on by default, the wire assertions above exercise the
// snapshot composer; the 2026-06-10 replay-modes fix proper (transcriptModePrelude on the
// tail-capped RAW replay) only runs on the fallback path — pin it explicitly.
const rawHarness = await bootProbeServer({
  graceMs: 500,
  env: {
    REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: String(TAIL_BYTES),
    REPORT_VIEWER_SCREEN_STATE: "0",
  },
});
try {
  const terminal = await rawHarness.createTerminal({ cols: 80, rows: 24 });
  const viewer1 = await connectTerminal(rawHarness.port, terminal.id);
  await viewer1.settle(800, 10000);
  viewer1.send(
    "printf '\\033[?1049h\\033[?1000h\\033[?1006h\\033[2J\\033[H'; echo ALT-MARK; " +
      "seq -f 'FILLER-%07.0f' 1 130000; echo FILLER-DONE\r",
  );
  await viewer1.waitFor(/FILLER-DONE/, 60000);
  await viewer1.settle(800, 5000);

  const viewer2 = await connectTerminal(rawHarness.port, terminal.id);
  const raw = await captureReplay(viewer2);
  check("raw path: replay is RIS-prefixed", raw.ris);
  const rawAltAt = raw.replay.indexOf("\x1b[?1049h");
  const rawLastFiller = raw.replay.lastIndexOf("FILLER-");
  check(
    "raw path: prelude re-asserts the alt screen ahead of the tail",
    rawAltAt >= 0 && rawLastFiller > rawAltAt,
    `?1049h at ${rawAltAt}, last FILLER at ${rawLastFiller}`,
  );
  check("raw path: prelude re-asserts mouse encoding", raw.replay.includes("\x1b[?1006h"));
  viewer1.close();
  viewer2.close();
} finally {
  await rawHarness.shutdown();
}
finish("probe-tailcap");
