// Regression probe: H1 — the detach-on-hide transcript gap.
//
// A terminal printing TICK-NNNN every 100ms is "hidden" (last WS viewer leaves,
// past the detach grace) for ~4s, then "re-shown" (fresh WS client, as app.js
// does on workspace return). A correct backend captures output continuously:
// the reconnect replay must contain every tick — including the ones printed
// while nobody was watching — with no holes.
//
// Pre-fix (detach-on-hide): ~25 ticks are irrecoverably lost → FAIL.
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  missingFromRange,
  numbersIn,
  sleep,
} from "./probe-lib.mjs";

const TICK_LOOP =
  "i=0; while true; do i=$((i+1)); printf 'TICK-%04d\\r\\n' $i; sleep 0.1; done\r";

const harness = await bootProbeServer({ graceMs: 500 });
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });

  // Phase 1: attached viewer watches the tick loop start.
  const viewerA = await connectTerminal(harness.port, terminal.id);
  await viewerA.settle(800, 10000); // let the shell rc finish
  viewerA.send(TICK_LOOP);
  await viewerA.waitFor(/TICK-\d{4}/, 8000);
  await sleep(2000);
  const seenWhileAttached = numbersIn(viewerA.bytes, "TICK-");
  const maxAttached = Math.max(...seenWhileAttached);
  check("tick loop runs while attached", maxAttached >= 5, `max tick ${maxAttached}`);

  // Phase 2: hide — last viewer leaves; the loop keeps printing unobserved.
  // 6.5s deliberately EXCEEDS the historical 4s detach grace: a revert of the
  // detach-on-hide removal must land us past its detach, not inside the grace.
  viewerA.close();
  await sleep(6500);

  // Phase 3: re-show — fresh client, replay + live.
  const viewerB = await connectTerminal(harness.port, terminal.id);
  const { replay, ris } = await captureReplay(viewerB);
  await sleep(2000);
  const replayTicks = numbersIn(replay, "TICK-");
  const liveTicks = numbersIn(viewerB.dataMessages.slice(1).join(""), "TICK-");
  const allTicks = numbersIn(viewerB.bytes, "TICK-");
  const maxAll = Math.max(...allTicks);
  const missing = missingFromRange(allTicks, 1, maxAll);
  const maxReplay = Math.max(...replayTicks);

  check("replay to the returning viewer is RIS-prefixed", ris);
  check("live ticks flow to the returning viewer after the replay", liveTicks.size > 0, `${liveTicks.size} live ticks`);
  check(
    "no ticks lost across hide/show (gapless capture)",
    missing.length === 0,
    missing.length ? `missing ${missing.length} ticks: ${missing.slice(0, 12).join(",")}…` : `1..${maxAll} all present`,
  );
  check(
    "output was captured WHILE hidden (replay advanced past the hide point)",
    maxReplay >= maxAttached + 10,
    `last tick seen before hide: ${maxAttached}; replay reaches: ${maxReplay}`,
  );

  viewerB.send("\x03");
  await sleep(300);
  viewerB.close();
} finally {
  await harness.shutdown();
}
finish("probe-gap");
