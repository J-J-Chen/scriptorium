// Regression probe: P5 ptyhost — capture decoupled from the server's LIFETIME.
//
// The acceptance test this whole phase exists for: a program keeps printing,
// the server is SIGKILLed (no shutdown handler, no flush — harsher than any
// deploy), seconds pass, the server boots again — and every byte printed
// during the down-window is in the replay, gaplessly spliced. Impossible with
// dtach (the transcript writer lived in the server). Plus: the daemon's exit
// record (real exit codes across down-windows), the reboot analog, daemon
// crash-marking and backpressure overflow recovery (daemon drops a slow
// client; reconnect + re-splice is lossless). Mixed registries with legacy
// dtach entries are probe-dtach-migrate's.
//
// The main harness boots with a small ptyhost client buffer so the overflow
// path is reachable with a fast flood.
import fsSync from "node:fs";
import path from "node:path";
import { openPtyhostLink } from "../ptyhost-client.js";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  maxOf,
  missingFromRange,
  numbersIn,
  renderThrough,
  sleep,
} from "./probe-lib.mjs";

let sttySerial = 0;
async function ptySize(client) {
  sttySerial += 1;
  const tag = `PHSZ${sttySerial}`;
  client.send(`echo ${tag}-$(stty size | tr ' ' 'x')\r`);
  await client.waitFor(new RegExp(`${tag}-\\d+x\\d+`), 8000);
  const matches = [...client.bytes.matchAll(new RegExp(`${tag}-(\\d+)x(\\d+)`, "g"))];
  const last = matches[matches.length - 1];
  return { rows: Number(last[1]), cols: Number(last[2]) };
}

async function listTerminals(harness) {
  const res = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`);
  return (await res.json()).terminals || [];
}

const harness = await bootProbeServer({
  graceMs: 500,
  env: {
    REPORT_VIEWER_PTYHOST_BUFFER_BYTES: "65536",
    REPORT_VIEWER_PTYHOST_PENDING_INPUT_BYTES: "65536",
    // A live daemon cannot be code-reloaded. Model window 155's pre-fix daemon
    // by omitting the additive writer capability from HELLO while retaining
    // the safe implementation underneath so this regression cannot wedge.
    // The server reads it (config.js PTYHOST_TEST_LEGACY_INPUT_WRITER) and
    // hands each new daemon --test-legacy-input-writer 1: the daemon reads no
    // env, and no REPORT_VIEWER_* name reaches its shell (2.4a).
    REPORT_VIEWER_PTYHOST_TEST_LEGACY_INPUT_WRITER: "1",
  },
});
try {
  // --- 1. THE acceptance: output through a server SIGKILL --------------------
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  check("new terminals are ptyhost-hosted", terminal.host === "ptyhost", `host=${terminal.host}`);
  const transcriptPath = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);

  const viewerA = await connectTerminal(harness.port, terminal.id);
  await viewerA.settle(800, 10000);
  viewerA.send("i=0; while true; do i=$((i+1)); printf 'TICK-%05d\\r\\n' $i; sleep 0.2; done\r");
  await viewerA.waitFor(/TICK-000(1[0-9])/, 15000);

  const ticksBeforeKill = maxOf(numbersIn(viewerA.bytes, "TICK-"));
  const bytesBeforeKill = fsSync.statSync(transcriptPath).size;
  harness.kill9(); // no shutdown handler runs — harsher than any deploy
  await sleep(4000); // ~20 ticks with NO server process alive
  const bytesWhileDown = fsSync.statSync(transcriptPath).size;
  check(
    "transcript keeps growing while the server is DEAD (daemon-owned capture)",
    bytesWhileDown > bytesBeforeKill + 100, // ≥ ~10 ticks of the 4s down-window
    `${bytesBeforeKill}B → ${bytesWhileDown}B across the down-window`,
  );

  await harness.start();
  const viewerB = await connectTerminal(harness.port, terminal.id);
  const replayB = await captureReplay(viewerB);
  check("post-crash replay is RIS-prefixed", replayB.ris);
  const rendered = await renderThrough(`\x1bc${replayB.replay}`);
  const renderedTicks = numbersIn(rendered.text, "TICK-");
  const maxRendered = maxOf(renderedTicks);
  check(
    "down-window output is IN the replay (the P5 acceptance)",
    maxRendered >= ticksBeforeKill + 10,
    `last tick before kill ${ticksBeforeKill}; replay reaches ${maxRendered} (≥ +10 ⇒ spans the down-window)`,
  );
  const holes = missingFromRange(renderedTicks, Math.max(1, ticksBeforeKill - 20), maxRendered);
  check(
    "splice across the crash is gapless",
    holes.length === 0,
    holes.length ? `missing ${holes.slice(0, 8).join(",")}` : "contiguous through the seam",
  );
  // Live continues after the snapshot, no dup at the seam.
  await sleep(1500);
  const liveTicks = numbersIn(viewerB.dataMessages.slice(1).join(""), "TICK-");
  check("live stream resumes after the crash-restart", liveTicks.size > 0, `${liveTicks.size} live ticks`);
  viewerB.send("\x03");
  await viewerB.settle(800, 8000);

  // --- 2. Input/resize round-trip + geometry across a graceful restart -------
  viewerB.send("echo PO''NG\r");
  await viewerB.waitFor(/PONG/, 8000);
  check("input round-trips through the daemon", true);
  viewerB.resize(100, 30);
  await sleep(300);
  const size1 = await ptySize(viewerB);
  check("resize reaches the daemon's pty", size1.cols === 100 && size1.rows === 30, `stty → ${size1.rows} ${size1.cols}`);
  viewerB.close();
  await harness.restart();
  const viewerC = await connectTerminal(harness.port, terminal.id);
  await captureReplay(viewerC);
  await viewerC.settle(800, 10000);
  const size2 = await ptySize(viewerC);
  check(
    "geometry persists across restart with no resize sent (HELLO is truth)",
    size2.cols === 100 && size2.rows === 30,
    `stty → ${size2.rows} ${size2.cols}`,
  );
  check(
    "ready carries the daemon-persisted geometry",
    viewerC.ready?.terminal?.cols === 100 && viewerC.ready?.terminal?.rows === 30,
    `${viewerC.ready?.terminal?.cols}x${viewerC.ready?.terminal?.rows}`,
  );

  // --- 3. Reconnect input routing: stale motion drops, real input survives --
  // A rival daemon client simulates the server's ptyhost link being down while
  // the browser-facing WS stays alive. This was the exact deploy window where
  // ?1003 any-motion hover reports piled up ahead of the authoritative resize.
  const inputLog = path.join(harness.stateDir, "input-routing.bin");
  const inputFixture = path.join(harness.stateDir, "input-routing.cjs");
  fsSync.writeFileSync(
    inputFixture,
    [
      "const fs = require('fs');",
      "process.stdin.setRawMode?.(true); process.stdin.resume();",
      "process.stdout.write('INPUT-ROUTING-READY\\r\\n');",
      "process.stdin.on('data', (chunk) => {",
      "  if (chunk.includes(3)) process.exit(0);",
      "  fs.appendFileSync(process.argv[2], chunk);",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  viewerC.send(`node ${inputFixture} ${inputLog}\r`);
  await viewerC.waitFor(/INPUT-ROUTING-READY/, 8000);
  viewerC.send("\x1b[<35;9;9M");
  viewerC.send("LIVE");
  const liveInputDeadline = Date.now() + 2000;
  while (!fsSync.existsSync(inputLog) && Date.now() < liveInputDeadline) await sleep(20);
  await sleep(100);
  check(
    "legacy daemons suppress hover even while their link is writable",
    fsSync.readFileSync(inputLog, "latin1") === "LIVE",
  );
  const keyOverflowViewer = await connectTerminal(harness.port, terminal.id);
  await captureReplay(keyOverflowViewer);
  const rival = await openPtyhostLink(
    path.join(harness.stateDir, "ptyhost", `${terminal.id.slice(0, 13)}.sock`),
  );
  rival.start({});
  await sleep(300); // let the server consume SUPERSEDED and clear hostLink
  viewerC.ws.send(
    // Omit the new ephemeral flag deliberately: the server must protect old
    // tabs whose pre-deploy JS still sends unannotated ?1003 motion reports.
    JSON.stringify({ type: "input", data: "\x1b[<35;10;10M" }),
  );
  // Focus is stateful rather than disposable: preserve its ordered transitions
  // instead of treating either report like stale pointer motion.
  viewerC.ws.send(JSON.stringify({ type: "input", data: "\x1b[I" }));
  viewerC.ws.send(JSON.stringify({ type: "input", data: "\x1b[O" }));
  // Drag, button and wheel reports are user actions, not hover samples. They
  // must remain ordered and survive the same reconnect window.
  const durableMouse = "\x1b[<32;11;10M\x1b[<0;11;10M\x1b[<64;11;10M";
  for (const report of durableMouse.match(/\x1b\[<\d+;\d+;\d+[Mm]/g)) {
    viewerC.ws.send(JSON.stringify({ type: "input", data: report }));
  }
  viewerC.send("KEEP");
  await sleep(250);
  check(
    "ordered input waits while the daemon link is unavailable",
    fsSync.readFileSync(inputLog, "latin1") === "LIVE",
  );
  // Fill the outage queue to one byte below its cap. Both ordinary input and
  // the named Shift-Enter path must reject explicitly with 1013, retain the
  // accepted prefix, and never claim the rejected bytes reached the agent.
  const routedPrefix = `\x1b[I\x1b[O${durableMouse}KEEP`;
  const filler = "X".repeat(65535 - Buffer.byteLength(routedPrefix));
  viewerC.send(filler);
  await sleep(100);
  viewerC.send("NOPE");
  keyOverflowViewer.ws.send(JSON.stringify({ type: "key", key: "shift-enter" }));
  const [overflowCode, keyOverflowCode] = await Promise.all([
    Promise.race([viewerC.closed, sleep(3000).then(() => 0)]),
    Promise.race([keyOverflowViewer.closed, sleep(3000).then(() => 0)]),
  ]);
  check(
    "host-outage input is bounded with an explicit 1013 client close",
    overflowCode === 1013,
    `code=${overflowCode}`,
  );
  check(
    "named-key input propagates the same bounded-buffer rejection",
    keyOverflowCode === 1013,
    `code=${keyOverflowCode}`,
  );
  rival.destroy();
  const viewerInputRecovery = await connectTerminal(harness.port, terminal.id);
  await captureReplay(viewerInputRecovery);
  const expectedInputBytes = Buffer.byteLength(`LIVE${routedPrefix}${filler}`);
  const inputDeadline = Date.now() + 8000;
  while (
    (!fsSync.existsSync(inputLog) || fsSync.statSync(inputLog).size < expectedInputBytes) &&
    Date.now() < inputDeadline
  ) {
    await sleep(50);
  }
  const routedInput = fsSync.existsSync(inputLog) ? fsSync.readFileSync(inputLog) : Buffer.alloc(0);
  check(
    "reconnect drops stale hover but preserves focus/actions byte-exact",
    routedInput.toString("latin1") === `LIVE${routedPrefix}${filler}`,
    `${routedInput.length} bytes`,
  );
  viewerInputRecovery.send("\x03");
  await viewerInputRecovery.settle(500, 5000);

  // --- 4. Backpressure overflow: daemon drops a slow client, losslessly ------
  // 5-digit padding: probe-lib's numbersIn matches at most 6 digits.
  harness.proc.kill("SIGSTOP"); // wedge the server mid-stream
  viewerInputRecovery.send("seq -f 'BP-%05.0f' 1 9000; echo BP-DONE\r"); // won't reach the pty until CONT
  await sleep(500);
  harness.proc.kill("SIGCONT");
  await viewerInputRecovery.waitFor(/BP-DONE/, 30000);
  await viewerInputRecovery.settle(1000, 10000);
  const renderedC = await renderThrough(viewerInputRecovery.dataMessages.join(""));
  const bpSeen = numbersIn(renderedC.text, "BP-");
  const bpHoles = missingFromRange(bpSeen, 8500, 9000);
  check(
    "flood output is complete after any overflow/re-splice (tail window)",
    bpSeen.has(9000) && bpHoles.length === 0,
    bpHoles.length ? `missing ${bpHoles.slice(0, 8).join(",")}` : "BP-8500..9000 contiguous",
  );
  viewerInputRecovery.close();

  // --- 5. Exit code recorded while the server is DOWN ------------------------
  const exitTerminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerD = await connectTerminal(harness.port, exitTerminal.id);
  await viewerD.settle(800, 10000);
  viewerD.send("sleep 1; exit 7\r");
  await sleep(200);
  harness.kill9();
  await sleep(3000); // shell exits while nothing is listening
  await harness.start();
  const listed = await listTerminals(harness);
  const exited = listed.find((t) => t.id === exitTerminal.id);
  check(
    "exit while server-down is adopted from the daemon's exit record (real code)",
    Boolean(exited?.exitedAt) && exited?.exitCode === 7,
    `exitedAt=${exited?.exitedAt ? "set" : "unset"} exitCode=${exited?.exitCode}`,
  );
  const viewerE = await connectTerminal(harness.port, exitTerminal.id);
  await captureReplay(viewerE);
  const exitDeadline = Date.now() + 5000;
  while (!viewerE.allMessages.some((m) => m.type === "exit") && Date.now() < exitDeadline) {
    await sleep(100);
  }
  check(
    "viewer of the exited terminal gets exit AFTER the replay",
    viewerE.allMessages.some((m) => m.type === "exit" && m.exitCode === 7),
  );
  viewerE.close();
  await harness.deleteTerminal(exitTerminal.id);

  // --- 6. Daemon crash mid-session (server up): crash-marked loudly ----------
  const crashTerminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerF = await connectTerminal(harness.port, crashTerminal.id);
  await viewerF.settle(800, 10000);
  const crashListed = (await listTerminals(harness)).find((t) => t.id === crashTerminal.id);
  check("summary exposes the daemon pid", Number.isInteger(crashListed?.hostPid), `hostPid=${crashListed?.hostPid}`);
  process.kill(crashListed.hostPid, "SIGKILL"); // daemon dies; shell dies with its pty
  const crashDeadline = Date.now() + 8000;
  while (!viewerF.allMessages.some((m) => m.type === "exit") && Date.now() < crashDeadline) {
    await sleep(100);
  }
  check(
    "daemon crash is detected and the terminal exit-marked (no exit record)",
    viewerF.allMessages.some((m) => m.type === "exit"),
  );
  viewerF.close();
  await harness.deleteTerminal(crashTerminal.id);

  // --- 7. Reboot analog: daemon dead, no record → dormant, lazy fresh shell --
  await harness.stop();
  await harness.killPtyhostDaemons(); // SIGKILL: no exit records, like a reboot
  await harness.start();
  const rebootListed = (await listTerminals(harness)).find((t) => t.id === terminal.id);
  check(
    "after the reboot analog the terminal is NOT exited (reboot parity)",
    rebootListed && !rebootListed.exitedAt,
    rebootListed?.exitedAt ? `unexpectedly exited at ${rebootListed.exitedAt}` : "alive/dormant",
  );
  const viewerG = await connectTerminal(harness.port, terminal.id);
  const replayG = await captureReplay(viewerG);
  check(
    "history survives the reboot analog (replay over a fresh shell)",
    /TICK-\d{5}/.test(replayG.replay) || /PONG/.test(replayG.replay),
  );
  await viewerG.settle(800, 15000);
  viewerG.send("echo REBORN-$((40+2))\r");
  await viewerG.waitFor(/REBORN-42(?!\d)/, 10000);
  check("fresh shell after the reboot analog is interactive", true);
  viewerG.close();
  await harness.deleteTerminal(terminal.id);
} finally {
  await harness.shutdown();
}

finish("probe-ptyhost");
