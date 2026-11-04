// Regression probe: H1/H2 divergence — Ink-style relative redraws across a
// hide/show cycle, plus stream-hygiene checks at the reattach seam.
//
// The workload mimics how Claude Code (Ink/log-update) paints: a 3-line block
// rewritten in place via cursor-up + erase-line, with a persistent LOG line
// inserted above every 10th frame (net +1 row — exactly the cursor drift that
// turned the detach gap into "text drawn in the wrong location").
//
// A correct backend gives a returning viewer a byte stream with:
//   - every frame present exactly once (no gap, no double-replay duplication),
//   - live continuing exactly where the replay ends,
//   - no screen-clear at the seam.
import fsSync from "node:fs";
import path from "node:path";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  missingFromRange,
  numbersIn,
  renderThrough,
  sleep,
} from "./probe-lib.mjs";

const INK_LOOP =
  "f=0; l=0; printf '\\r\\n\\r\\n\\r\\n'; while true; do f=$((f+1)); printf '\\033[3A'; " +
  "if [ $((f % 10)) -eq 0 ]; then l=$((l+1)); printf '\\033[2KLOG-%03d\\r\\n' $l; fi; " +
  "printf '\\033[2K#==========#\\r\\n\\033[2K# FRAME %04d #\\r\\n\\033[2K#==========#\\r\\n' $f; " +
  "sleep 0.15; done\r";

const harness = await bootProbeServer({ graceMs: 500 });
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });

  const viewerA = await connectTerminal(harness.port, terminal.id);
  await viewerA.settle(800, 10000);
  viewerA.send(INK_LOOP);
  await viewerA.waitFor(/FRAME 00\d\d/, 8000);
  await sleep(2500);
  const framesAttached = numbersIn(viewerA.bytes, "# FRAME ");
  const maxAttached = Math.max(...framesAttached);
  check("ink-style loop paints while attached", maxAttached >= 5, `max frame ${maxAttached}`);

  // Hide; the renderer keeps painting (and drifting: LOG lines keep inserting)
  // while nobody watches. 6.5s deliberately EXCEEDS the historical 4s detach
  // grace so a revert of the detach-on-hide removal fails deterministically.
  viewerA.close();
  await sleep(6500);

  // Return: fresh client, replay + live.
  const viewerB = await connectTerminal(harness.port, terminal.id);
  const { replay, ris } = await captureReplay(viewerB);
  check("replay to the returning viewer is RIS-prefixed", ris);
  await sleep(2500);
  viewerB.send("\x03");
  await viewerB.settle(800, 5000);

  const replayFrames = numbersIn(replay, "# FRAME ");
  const maxReplayFrame = Math.max(...replayFrames);

  // The replay may be a serialized GRID (P4): in-place block rewrites keep
  // only the LATEST frame, so per-frame continuity is asserted on the on-disk
  // transcript (the capture), and viewer-level continuity on the persistent
  // LOG lines (one per 10 frames — a capture hole of ≥10 frames loses one).
  const transcriptBytes = fsSync.readFileSync(
    path.join(harness.stateDir, "transcripts", `${terminal.id}.log`),
    "latin1",
  );
  const capturedFrames = numbersIn(transcriptBytes, "# FRAME ");
  const maxCaptured = Math.max(...capturedFrames);
  const missingCaptured = missingFromRange(capturedFrames, 1, maxCaptured);
  check(
    "no frames lost from the capture across hide/show",
    missingCaptured.length === 0,
    missingCaptured.length
      ? `missing ${missingCaptured.length}: ${missingCaptured.slice(0, 12).join(",")}…`
      : `1..${maxCaptured} all captured`,
  );
  const logsSeen = numbersIn(viewerB.bytes, "LOG-");
  const maxLog = logsSeen.size ? Math.max(...logsSeen) : 0;
  const missingLogs = missingFromRange(logsSeen, 1, maxLog);
  check(
    "persistent LOG lines reach the returning viewer gaplessly",
    maxLog > 0 && missingLogs.length === 0,
    `LOG 1..${maxLog}${missingLogs.length ? `, missing ${missingLogs.join(",")}` : ""}`,
  );
  // Byte-level presence isn't viewer truth: render the full stream through
  // the emulator and assert the SCREEN the user would see shows every LOG
  // line (catches e.g. a stray clear after the replay).
  const renderedB = await renderThrough(viewerB.bytes);
  const renderedLogs = numbersIn(renderedB.text, "LOG-");
  const missingRendered = missingFromRange(renderedLogs, 1, maxLog);
  check(
    "rendered screen shows every LOG line",
    maxLog > 0 && missingRendered.length === 0,
    missingRendered.length ? `missing ${missingRendered.join(",")}` : `LOG 1..${maxLog} rendered`,
  );
  check(
    "renderer was captured WHILE hidden",
    maxReplayFrame >= maxAttached + 5,
    `last frame before hide: ${maxAttached}; replay reaches: ${maxReplayFrame}`,
  );

  // Live must continue the replay exactly — no overlap (double-replay would
  // re-deliver old frames), no hole at the seam.
  const liveBytes = viewerB.dataMessages.slice(1).join("");
  const liveFrames = [...numbersIn(liveBytes, "# FRAME ")];
  check(
    "live output flows to the returning viewer",
    liveFrames.length > 0,
    `${liveFrames.length} live frames`,
  );
  if (liveFrames.length) {
    const minLive = Math.min(...liveFrames);
    check(
      "live stream splices exactly after the replay (no dup, no hole)",
      minLive === maxReplayFrame + 1,
      `replay ends at frame ${maxReplayFrame}, live starts at ${minLive}`,
    );
  }
  const frameCounts = new Map();
  for (const match of viewerB.bytes.matchAll(/# FRAME (\d{4}) #/g)) {
    frameCounts.set(match[1], (frameCounts.get(match[1]) || 0) + 1);
  }
  const duplicated = [...frameCounts.entries()].filter(([, n]) => n > 1);
  check(
    "no duplicate delivery within one connection (transcript captured once, replay sent once)",
    duplicated.length === 0,
    duplicated.length ? `duplicated: ${duplicated.slice(0, 6).map(([f, n]) => `${f}x${n}`).join(",")}` : "",
  );
  // Stream/transcript hygiene lives in the capture, not the (possibly
  // serialized) replay: no attach-clear and no death-rattle is asserted on the
  // on-disk transcript.
  check("transcript contains no attach-clear", !transcriptBytes.includes("\x1b[H\x1b[J"));
  check("transcript contains no [detached] rattle", !transcriptBytes.includes("[detached]"));

  // A brand-new viewer after the dust settles still gets a RIS-prefixed replay.
  const viewerC = await connectTerminal(harness.port, terminal.id);
  const { ris: finalRis } = await captureReplay(viewerC);
  check("fresh-viewer replay is RIS-prefixed", finalRis);
  viewerB.close();
  viewerC.close();
} finally {
  await harness.shutdown();
}
finish("probe-div");
