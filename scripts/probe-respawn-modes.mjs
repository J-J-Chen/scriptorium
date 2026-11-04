// Regression probe: input-generating DEC private modes (mouse tracking,
// focus reporting) left asserted by a DEAD process must NOT survive onto the
// fresh shell respawned over its kept history after a reboot — or every
// viewer's xterm re-arms mouse/focus reporting and hovers/clicks type escape
// garbage into the new zsh (the 2026-07-01 post-reboot mouse-paste bug).
// Counter-invariant (2026-06-10 replay-modes class): a plain reconnect to a LIVE session must
// keep re-asserting those same modes — the running agent still owns them.
// It also pins both ways a dead daemon's mirror gets its first viewer after a
// boot: viewer-first (unverdicted: the respawn path seeds it) and dormant
// (item 10: the pool verdicted it and left it unseeded; the connect promotion
// seeds it). Either way the reset must follow the
// RIS-prefixed disk seed, which wiped it before (16/21 on main until R4a).
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import {
  MODE_SET,
  bootProbeServer,
  captureReplay,
  check,
  checkCleanFirstSnapshot,
  connectTerminal,
  finish,
  inputModes,
  primeDeadTuiSession,
  renderThrough,
  sleep,
} from "./probe-lib.mjs";
import {
  FRESH_SHELL_TERMINAL_RESET,
  normalizeFreshShellReplay,
  transcriptModePrelude,
} from "../transcript-lib.js";

// Byte-for-byte reset emitted by report-viewer before 2026-07-30. Keep this as
// an explicit migration fixture: changing the current reset must not erase our
// ability to heal already-recorded transcripts.
const LEGACY_FRESH_SHELL_INPUT_MODE_RESET =
  "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l" +
  "\x1b[?1005l\x1b[?1015l\x1b[?1006l\x1b[?1016l" +
  "\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b[?66l\x1b>";

async function mirrorSession(harness, id) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/tasks/_test/mirror-stats`);
  const body = await response.json();
  return (body.sessions || []).find((session) => session.id === id) || null;
}

async function waitForMirror(harness, id, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let mirror = null;
  while (Date.now() < deadline) {
    mirror = await mirrorSession(harness, id);
    if (mirror && predicate(mirror)) return mirror;
    await sleep(50);
  }
  return mirror;
}

async function waitForReady(client, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!client.ready) {
    if (Date.now() > deadline) throw new Error("no ready message received");
    await sleep(10);
  }
}

// A history-bearing fresh shell is not necessarily stuck on alt. ?1049l alone
// restores xterm's old/default saved cursor even on the normal buffer, jumping
// to 0,0 so the new prompt overwrites retained history. The reset's DECSC/DECRC
// wrapper must make it display-transparent when there is no stale alt to exit.
const alreadyNormal = await renderThrough(
  "\x1bcNORMAL-ROW-ONE\r\nNORMAL-ROW-TWO\r\ncursor-here",
);
const normalBuffer = alreadyNormal.term.buffer.active;
const normalBefore = {
  type: normalBuffer.type,
  cursorX: normalBuffer.cursorX,
  cursorY: normalBuffer.cursorY,
  rows: Array.from(
    { length: alreadyNormal.term.rows },
    (_, row) =>
      normalBuffer
        .getLine(normalBuffer.baseY + row)
        ?.translateToString(true) || "",
  ),
};
await new Promise((resolve) =>
  alreadyNormal.term.write(FRESH_SHELL_TERMINAL_RESET, resolve),
);
const normalAfterBuffer = alreadyNormal.term.buffer.active;
const normalAfter = {
  type: normalAfterBuffer.type,
  cursorX: normalAfterBuffer.cursorX,
  cursorY: normalAfterBuffer.cursorY,
  rows: Array.from(
    { length: alreadyNormal.term.rows },
    (_, row) =>
      normalAfterBuffer
        .getLine(normalAfterBuffer.baseY + row)
        ?.translateToString(true) || "",
  ),
};
check(
  "fresh-shell reset preserves an already-normal buffer's cursor and rows",
  JSON.stringify(normalAfter) === JSON.stringify(normalBefore),
  `${JSON.stringify(normalBefore)} → ${JSON.stringify(normalAfter)}`,
);

// --- Legacy replay migration: heal sessions that already crossed the old
// fresh-shell boundary before this fix shipped. The observed failure shape was
// an old ?1049h, then the input-only reset, then megabytes of inline Codex
// output: all of that new output landed on an alternate buffer with no history.
const legacyLines = Array.from(
  { length: 80 },
  (_, index) => `LEGACY-POST-RESPAWN-${String(index).padStart(3, "0")}`,
).join("\r\n");
const legacyReplay =
  "\x1b[?1049hOLD-AGENT-FRAME" +
  LEGACY_FRESH_SHELL_INPUT_MODE_RESET +
  `\r\n${legacyLines}\r\n`;
const normalizedLegacyReplay = normalizeFreshShellReplay(legacyReplay);
const migrated = await renderThrough(`\x1bc${normalizedLegacyReplay}`);
check(
  "legacy fresh-shell replay exits the stale alternate screen",
  migrated.term.buffer.active.type === "normal",
  `buffer → ${migrated.term.buffer.active.type}`,
);
check(
  "legacy post-respawn output builds native scrollback",
  migrated.term.buffer.active.baseY > 0,
  `baseY → ${migrated.term.buffer.active.baseY}`,
);
const migratedBeforeScroll = migrated.term.buffer.active.viewportY;
migrated.term.scrollLines(-3);
check(
  "legacy post-respawn history is scrollable",
  migrated.term.buffer.active.viewportY < migratedBeforeScroll,
  `viewportY ${migratedBeforeScroll} → ${migrated.term.buffer.active.viewportY}`,
);
check(
  "legacy replay normalization is idempotent",
  normalizeFreshShellReplay(normalizedLegacyReplay) === normalizedLegacyReplay,
);
check(
  "a future tail prelude does not resurrect legacy alternate-screen state",
  !transcriptModePrelude(
    Buffer.from(
      `\x1b[?47h\x1b[?1047h\x1b[?1049h${LEGACY_FRESH_SHELL_INPUT_MODE_RESET}`,
      "latin1",
    ),
  ).includes("h"),
);

const harness = await bootProbeServer({ graceMs: 500 });
const stoppedPids = new Set();
const helperPids = new Set();
try {
  // --- Reboot: fresh shell over kept history must come up with input modes off
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewer1 = await connectTerminal(harness.port, terminal.id);
  await viewer1.settle(800, 10000);
  viewer1.send("echo MAIN-HISTORY-BEFORE-DEAD-TUI\r");
  await viewer1.waitFor(/MAIN-HISTORY-BEFORE-DEAD-TUI/, 8000);
  viewer1.send(MODE_SET);
  await viewer1.waitFor(/MODE-MARK/, 8000);
  await viewer1.settle(500, 5000);
  viewer1.close();
  await sleep(300);

  await harness.stop();
  await harness.killSessionHosts();
  await harness.start();

  const viewer2 = await connectTerminal(harness.port, terminal.id);
  const { replay, ris } = await captureReplay(viewer2);
  check("post-reboot replay is RIS-prefixed", ris);
  const first = await renderThrough(`\x1bc${replay}`);
  const firstModes = inputModes(first.term);
  check(
    "first snapshot after reboot has mouse tracking neutralized",
    firstModes.mouse === "none",
    `mouseTrackingMode → ${firstModes.mouse}`,
  );
  check(
    "first snapshot after reboot has focus reporting neutralized",
    !firstModes.focus,
    `sendFocusMode → ${firstModes.focus}`,
  );
  // Bracketed paste / DECCKM are only assertable on the FIRST snapshot: once
  // the fresh zsh's prompt is up, its own zle legitimately re-asserts them.
  check(
    "first snapshot after reboot has bracketed paste + DECCKM neutralized",
    !first.term.modes.bracketedPasteMode && !first.term.modes.applicationCursorKeysMode,
    `bracketedPaste → ${first.term.modes.bracketedPasteMode}, appCursorKeys → ${first.term.modes.applicationCursorKeysMode}`,
  );
  check(
    "main-buffer history survives the respawn",
    first.text.includes("MAIN-HISTORY-BEFORE-DEAD-TUI"),
  );
  check(
    "fresh shell exits the dead process's alternate screen",
    first.term.buffer.active.type === "normal",
    `buffer → ${first.term.buffer.active.type}`,
  );

  // Interact: proves the fresh shell is up, flushes its rc output (the durable
  // REPLAYED-branch reset), and writes enough post-respawn output to prove it
  // now lands in native main-buffer scrollback.
  await viewer2.settle(800, 10000);
  viewer2.send("seq -f 'REBORN-LINE-%03.0f' 1 120; echo REB''ORN-742\r");
  await viewer2.waitFor(/REBORN-742(?!\d)/, 8000);
  await viewer2.settle(500, 5000);
  const converged = await renderThrough(viewer2.dataMessages.join(""));
  const convergedModes = inputModes(converged.term);
  check(
    "viewer stays out of mouse tracking after interacting with the fresh shell",
    convergedModes.mouse === "none",
    `mouseTrackingMode → ${convergedModes.mouse}`,
  );
  check(
    "viewer stays out of focus reporting after interacting with the fresh shell",
    !convergedModes.focus,
    `sendFocusMode → ${convergedModes.focus}`,
  );
  check(
    "fresh shell output builds native scrollback on the normal buffer",
    converged.term.buffer.active.type === "normal" &&
      converged.term.buffer.active.baseY > 0,
    `buffer → ${converged.term.buffer.active.type}, baseY → ${converged.term.buffer.active.baseY}`,
  );
  const beforeScroll = converged.term.buffer.active.viewportY;
  converged.term.scrollLines(-3);
  check(
    "fresh shell post-respawn history is scrollable",
    converged.term.buffer.active.viewportY < beforeScroll,
    `viewportY ${beforeScroll} → ${converged.term.buffer.active.viewportY}`,
  );
  const transcriptPath = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);
  const transcript = fsSync.readFileSync(transcriptPath, "latin1");
  check(
    "fresh shell wrote the durable mode reset into the transcript (rc REPLAYED branch)",
    transcript.lastIndexOf("\x1b[?1003l") > transcript.lastIndexOf("\x1b[?1003h"),
  );
  check(
    "fresh shell durably exited every alternate-screen selector",
    transcript.lastIndexOf("\x1b[?47;1047;1049l") >
      transcript.lastIndexOf("\x1b[?1049h"),
  );
  viewer2.close();
  await harness.deleteTerminal(terminal.id);

  // --- Counter-invariant: a LIVE session's modes must keep replaying on
  // reconnect (the running program still owns them — 2026-06-10 replay-modes class).
  const liveTerminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewer3 = await connectTerminal(harness.port, liveTerminal.id);
  await viewer3.settle(800, 10000);
  viewer3.send(MODE_SET);
  await viewer3.waitFor(/MODE-MARK/, 8000);
  await viewer3.settle(500, 5000);
  viewer3.close();
  await sleep(300);

  const viewer4 = await connectTerminal(harness.port, liveTerminal.id);
  const liveCapture = await captureReplay(viewer4);
  const live = await renderThrough(`\x1bc${liveCapture.replay}`);
  const liveModes = inputModes(live.term);
  check(
    "live-session reconnect still re-asserts mouse tracking",
    liveModes.mouse === "any",
    `mouseTrackingMode → ${liveModes.mouse}`,
  );
  check(
    "live-session reconnect still re-asserts focus reporting",
    liveModes.focus === true,
    `sendFocusMode → ${liveModes.focus}`,
  );
  check(
    "live-session reconnect still re-asserts SGR mouse encoding",
    liveModes.encoding === null || liveModes.encoding === "SGR",
    `encoding → ${liveModes.encoding}`,
  );
  viewer4.close();
  await harness.deleteTerminal(liveTerminal.id);

  // --- Both orderings of a dead daemon's boot mirror seed vs. its first
  // viewer. One restore slot; the pool runs dead-certain sessions first, then
  // registry (creation) order:
  //   pooled (dead) → sentinel (live) → blocker (live, SIGSTOPped) → viewerFirst
  // - viewerFirst: its pidfile is forged to a live foreign process, so it is
  //   not dead-certain (the async argv check decides) and queues behind the
  //   stopped blocker, which parks the only slot for its whole handshake-idle
  //   window; connecting now takes the respawn path while its mirror is still
  //   unseeded and unverdicted.
  // - pooled: dead-certain, so the pool verdicts it first and leaves its
  //   mirror dormant (item 10). Connect once mirror-stats says so (polled,
  //   never slept): the connect promotion seeds it and feeds the reset.
  {
    const handshakeIdleMs = 20000;
    const pooled = await harness.createTerminal({ cols: 80, rows: 24 });
    const sentinel = await harness.createTerminal({ cols: 80, rows: 24 });
    const blocker = await harness.createTerminal({ cols: 80, rows: 24 });
    const viewerFirst = await harness.createTerminal({ cols: 80, rows: 24 });
    const fixture = [pooled, sentinel, blocker, viewerFirst];
    check(
      "ordering fixture: four live ptyhost sessions",
      fixture.every((t) => t.host === "ptyhost" && t.hostPid),
    );
    await primeDeadTuiSession(harness, pooled.id, "POOLED-HISTORY");
    await primeDeadTuiSession(harness, viewerFirst.id, "VIEWER-FIRST-HISTORY");
    await sleep(300);

    await harness.stop();
    process.kill(pooled.hostPid, "SIGKILL"); // SIGKILL: no exit record, like a reboot
    process.kill(viewerFirst.hostPid, "SIGKILL");
    process.kill(blocker.hostPid, "SIGSTOP");
    stoppedPids.add(blocker.hostPid);
    // A live pid whose argv lacks the daemon socket (it carries the state dir,
    // so shutdown's pkill backstop reaps it).
    const helper = spawn(process.execPath, ["-e", "setInterval(()=>{},1e9)", harness.stateDir], {
      stdio: "ignore",
    });
    helperPids.add(helper.pid);
    fsSync.writeFileSync(
      path.join(harness.stateDir, "ptyhost", `${viewerFirst.id}.pid.json`),
      JSON.stringify({ pid: helper.pid }),
    );
    await sleep(300);
    const bootAt = Date.now();
    await harness.start({
      REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY: "1",
      REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS: String(handshakeIdleMs),
      REPORT_VIEWER_TASKS_TEST: "1",
    });

    const firstViewer = await connectTerminal(harness.port, viewerFirst.id);
    const connectedAfterMs = Date.now() - bootAt;
    check(
      "viewer-first precondition: connected while the pool was parked on the blocker",
      connectedAfterMs < handshakeIdleMs,
      `${connectedAfterMs}ms after boot`,
    );
    await checkCleanFirstSnapshot("viewer-first respawn", firstViewer, "VIEWER-FIRST-HISTORY");
    await firstViewer.settle(800, 10000);
    firstViewer.send("echo VIEWER''-FIRST-OK\r");
    await firstViewer.waitFor(/VIEWER-FIRST-OK/, 8000);
    await firstViewer.settle(500, 5000);
    const firstConverged = await renderThrough(firstViewer.dataMessages.join(""));
    const firstConvergedModes = inputModes(firstConverged.term);
    check(
      "viewer-first respawn: the fresh shell answers with mouse/focus reporting off on the normal buffer",
      firstConvergedModes.mouse === "none" &&
        !firstConvergedModes.focus &&
        firstConverged.term.buffer.active.type === "normal",
      `mouseTrackingMode → ${firstConvergedModes.mouse}, sendFocusMode → ${firstConvergedModes.focus}, buffer → ${firstConverged.term.buffer.active.type}`,
    );
    firstViewer.close();

    const dormant = await waitForMirror(
      harness,
      pooled.id,
      (m) => m.state === "dormant" && m.reason === "dead",
    );
    check(
      "dormant precondition: the pool left the dead session's mirror dormant",
      dormant?.state === "dormant" && dormant?.reason === "dead",
      `state → ${dormant?.state}, reason → ${dormant?.reason}`,
    );
    const pooledViewer = await connectTerminal(harness.port, pooled.id);
    // Sampled at `ready`: the respawned daemon's HISTORY splice (≥250ms later)
    // re-seeds the mirror and clears resetApplied.
    await waitForReady(pooledViewer);
    const promoted = await mirrorSession(harness, pooled.id);
    await checkCleanFirstSnapshot("dormant connect", pooledViewer, "POOLED-HISTORY");
    check(
      "dormant connect: the connect promotion seeded the mirror and fed the reset",
      promoted?.state === "seeded" && promoted?.trigger === "view" && promoted?.resetApplied === true,
      JSON.stringify(promoted && { state: promoted.state, trigger: promoted.trigger, resetApplied: promoted.resetApplied }),
    );
    pooledViewer.close();

    process.kill(blocker.hostPid, "SIGCONT");
    stoppedPids.delete(blocker.hostPid);
    for (const t of fixture) await harness.deleteTerminal(t.id);
  }
} finally {
  for (const pid of stoppedPids) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      /* daemon already exited */
    }
  }
  for (const pid of helperPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  await harness.shutdown();
}
finish("probe-respawn-modes");
