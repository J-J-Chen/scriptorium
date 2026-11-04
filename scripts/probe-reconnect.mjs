// Regression probe: H3/H4 — reconnect, server-restart, and reboot correctness.
//
//  - Every replay must be RIS-prefixed (\x1bc): a reconnecting client that kept
//    its populated xterm (app.js after a server kickstart) gets a buffer
//    identical to a fresh connect instead of a doubled transcript.
//  - Replay content is delivered exactly once per connect; live output reaches
//    ALL simultaneous viewers.
//  - Across a server restart (launchd kickstart equivalent): geometry persists
//    (including a resize made <1s before SIGTERM — the shutdown registry
//    flush), capture resumes EAGERLY at boot with zero viewers connected, and
//    no [detached] death-rattle or attach-clear is baked into the transcript.
//  - Across a reboot (ptyhost daemons dead, state dir intact): the next view
//    respawns a fresh shell whose rc must NOT clear the replayed history
//    (REPORT_VIEWER_REPLAYED gating).
import fsSync from "node:fs";
import path from "node:path";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  numbersIn,
  sleep,
} from "./probe-lib.mjs";

const TICK_LOOP =
  "i=0; while true; do i=$((i+1)); printf 'TICK-%04d\\r\\n' $i; sleep 0.1; done\r";

const harness = await bootProbeServer({ graceMs: 500 });
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const transcriptPath = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);
  const maxTickOnDisk = () => {
    try {
      const ticks = numbersIn(fsSync.readFileSync(transcriptPath, "latin1"), "TICK-");
      return ticks.size ? Math.max(...ticks) : 0;
    } catch {
      return 0;
    }
  };

  const viewer1 = await connectTerminal(harness.port, terminal.id);
  await viewer1.settle(800, 10000);
  viewer1.send("for i in {1..50}; do echo SENTINEL-$i; done\r");
  await viewer1.waitFor(/SENTINEL-50(?!\d)/, 8000);
  viewer1.resize(100, 30);
  await sleep(400);

  // A second simultaneous viewer (second tab / reconnect-with-live-view): its
  // replay must be RIS-prefixed and contain the history exactly once.
  const viewer2 = await connectTerminal(harness.port, terminal.id);
  const second = await captureReplay(viewer2);
  check("replay to a second viewer is RIS-prefixed", second.ris);
  const sentinelCount = (second.replay.match(/SENTINEL-50(?!\d)/g) || []).length;
  check("history appears exactly once in the replay", sentinelCount === 1, `count=${sentinelCount}`);

  // Start continuous output; BOTH viewers must receive it live.
  viewer1.send(TICK_LOOP);
  await viewer1.waitFor(/TICK-\d{4}/, 8000);
  await viewer2.waitFor(/TICK-\d{4}/, 8000);
  check("live output is broadcast to all simultaneous viewers", true);
  await sleep(1500);
  const preRestartMax = Math.max(...numbersIn(viewer1.bytes, "TICK-"));
  check("ticks flowing before restart", preRestartMax >= 5, `max tick ${preRestartMax}`);

  // Resize <1s before SIGTERM with all viewers closed: only the shutdown()
  // registry flush can persist it (the 1s debounce can't fire — the server
  // exits first once no sockets hold it open).
  viewer1.resize(102, 31);
  await sleep(150);
  viewer1.close();
  viewer2.close();
  await sleep(100);

  await harness.restart();
  // No viewer connects: a correct backend re-attaches at boot and the on-disk
  // transcript keeps growing on its own. (Output printed during the
  // down-window itself is a known residual gap until the ptyhost phase.)
  const ticksAtBoot = maxTickOnDisk();
  await sleep(2000);
  const ticksAfterIdle = maxTickOnDisk();
  check(
    "capture resumed eagerly at boot (transcript grows with zero viewers)",
    ticksAfterIdle > ticksAtBoot,
    `on-disk max tick ${ticksAtBoot} → ${ticksAfterIdle}`,
  );

  const viewer3 = await connectTerminal(harness.port, terminal.id);
  const third = await captureReplay(viewer3);
  check("replay after restart is RIS-prefixed", third.ris);
  const sentinelCount3 = (third.replay.match(/SENTINEL-50(?!\d)/g) || []).length;
  check("history survives the restart exactly once", sentinelCount3 === 1, `count=${sentinelCount3}`);
  // Hygiene is a property of the CAPTURE (the replay may be a serialized
  // grid): assert on the on-disk transcript.
  const transcriptAfterRestart = fsSync.readFileSync(transcriptPath, "latin1");
  check("no [detached] death-rattle in the transcript", !transcriptAfterRestart.includes("[detached]"));
  check("no attach-clear in the transcript", !transcriptAfterRestart.includes("\x1b[H\x1b[J"));

  // Geometry must survive the restart: the pty stays 102x31, not a default
  // silently imposed on the running program.
  viewer3.send("\x03");
  await viewer3.settle(800, 5000);
  viewer3.send("stty size\r");
  await viewer3.waitFor(/\d+ \d+/, 5000);
  await viewer3.settle(500, 3000);
  const sttyMatch = viewer3.bytes.match(/(?:^|\n)\s*(\d+) (\d+)\r?\n/g);
  const lastStty = sttyMatch ? sttyMatch[sttyMatch.length - 1].trim() : "none";
  check(
    "pty geometry persisted across restart incl. shutdown flush (rows cols = 31 102)",
    lastStty === "31 102",
    `stty size → ${lastStty}`,
  );
  viewer3.close();

  // Reboot: session hosts (ptyhost daemons) die with the
  // machine, the state dir survives. The next view lazily respawns a fresh
  // shell over the existing transcript — its rc must see
  // REPORT_VIEWER_REPLAYED=1 and skip its screen-clear, or the restored
  // history would blank.
  await harness.stop();
  await harness.killSessionHosts();
  await harness.start();
  const viewer4 = await connectTerminal(harness.port, terminal.id);
  const fourth = await captureReplay(viewer4);
  check("history survives a reboot (replay intact over a fresh shell)", /SENTINEL-50(?!\d)/.test(fourth.replay));
  // The rc-clear gate is asserted on the CAPTURE: any \x1b[2J after the
  // sentinels in the transcript could only be the respawned shell's rc
  // clearing the restored history (the birth clear precedes the sentinels).
  const transcriptAfterReboot = fsSync.readFileSync(transcriptPath, "latin1");
  const afterFirstSentinel = transcriptAfterReboot.slice(transcriptAfterReboot.indexOf("SENTINEL-1"));
  check(
    "respawned shell did not clear the restored history (REPLAYED rc-guard)",
    !afterFirstSentinel.includes("\x1b[2J"),
  );
  await viewer4.settle(800, 10000);
  viewer4.send("echo REBORN-$((40+2))\r");
  await viewer4.waitFor(/REBORN-42(?!\d)/, 8000);
  check("fresh shell after reboot is interactive", true);
  viewer4.close();
} finally {
  await harness.shutdown();
}
finish("probe-reconnect");
