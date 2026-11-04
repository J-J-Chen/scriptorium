// Regression probe: P3 server-authoritative geometry.
//
// One controller per terminal: its resizes drive the pty; everyone else
// follows the broadcast geometry. The bug class under test: a second viewer
// (another browser window) silently reshaping the pty under the window the
// user is watching — and the in-flight race where a just-demoted controller's
// queued fit stomps the new controller's claim.
//
// Wire contract pinned here:
//   - bare {type:"resize"}        → legacy claim-by-resizing (old tabs, byte-
//                                   exact pre-P3 behavior; the 59 existing
//                                   probe checks ride this shape)
//   - {type:"resize", fit:1}      → applies iff sender IS the controller;
//                                   otherwise rejected + unicast re-sync
//   - {type:"resize", claim:1}    → claim + apply + broadcast
//   - ready carries control/viewers/geometrySeq; geometry broadcasts carry
//     per-recipient control and queue behind pending snapshots (ordering
//     invariant: ready → data → everything else).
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

// pty truth via the shell itself; unique tag per call so stale output can't
// satisfy a later wait.
let sttySerial = 0;
async function ptySize(client) {
  sttySerial += 1;
  const tag = `GEOSZ${sttySerial}`;
  client.send(`echo ${tag}-$(stty size | tr ' ' 'x')\r`);
  await client.waitFor(new RegExp(`${tag}-\\d+x\\d+`), 8000);
  const matches = [...client.bytes.matchAll(new RegExp(`${tag}-(\\d+)x(\\d+)`, "g"))];
  const last = matches[matches.length - 1];
  return { rows: Number(last[1]), cols: Number(last[2]) };
}

function registryEntry(stateDir, id) {
  const payload = JSON.parse(fsSync.readFileSync(path.join(stateDir, "terminals.json"), "utf8"));
  return payload.terminals.find((t) => t.id === id);
}

const harness = await bootProbeServer({ graceMs: 500 });
try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });

  // --- 1. Sole legacy viewer behaves exactly like pre-P3 --------------------
  const viewerA = await connectTerminal(harness.port, terminal.id);
  await viewerA.settle(800, 10000);
  check(
    "sole connect: ready grants control with viewers=1 seq=0",
    viewerA.ready?.control === true &&
      viewerA.ready?.viewers === 1 &&
      viewerA.ready?.geometrySeq === 0,
    JSON.stringify({
      control: viewerA.ready?.control,
      viewers: viewerA.ready?.viewers,
      seq: viewerA.ready?.geometrySeq,
    }),
  );
  check(
    "ready carries the authoritative geometry",
    viewerA.ready?.terminal?.cols === 80 && viewerA.ready?.terminal?.rows === 24,
    `${viewerA.ready?.terminal?.cols}x${viewerA.ready?.terminal?.rows}`,
  );
  viewerA.resize(120, 32); // legacy bare shape
  await viewerA.waitForGeometry((g) => g.cols === 120 && g.rows === 32 && g.control === true);
  const size1 = await ptySize(viewerA);
  check(
    "legacy bare resize from the sole viewer reshapes the pty (pre-P3 parity)",
    size1.cols === 120 && size1.rows === 32,
    `stty → ${size1.rows} ${size1.cols}`,
  );

  // --- 2. Second viewer connects: must NOT stomp -----------------------------
  const viewerB = await connectTerminal(harness.port, terminal.id);
  const replayB = await captureReplay(viewerB);
  check("second viewer's first data message is RIS-prefixed", replayB.ris);
  check(
    "second viewer is a follower at the authoritative geometry",
    viewerB.ready?.control === false &&
      viewerB.ready?.viewers === 2 &&
      viewerB.ready?.terminal?.cols === 120,
    JSON.stringify({
      control: viewerB.ready?.control,
      viewers: viewerB.ready?.viewers,
      cols: viewerB.ready?.terminal?.cols,
    }),
  );
  await viewerA.waitForGeometry((g) => g.viewers === 2 && g.control === true && g.cols === 120);
  const size2 = await ptySize(viewerA);
  check(
    "second connect leaves the pty untouched",
    size2.cols === 120 && size2.rows === 32,
    `stty → ${size2.rows} ${size2.cols}`,
  );

  // --- 3. fit:1 from a non-controller: rejected + private re-sync ------------
  const aGeomCountBefore = viewerA.geometryMessages.length;
  const bGeomCountBefore = viewerB.geometryMessages.length;
  viewerB.fitResize(80, 24);
  await viewerB.waitForGeometry(
    (g, index) => viewerB.geometryMessages.indexOf(g) >= bGeomCountBefore && g.cols === 120,
  );
  const resync = viewerB.geometryMessages[viewerB.geometryMessages.length - 1];
  check(
    "non-controller fit is rejected with a unicast re-sync",
    resync.cols === 120 && resync.rows === 32 && resync.control === false,
    JSON.stringify(resync),
  );
  await sleep(500);
  check(
    "rejected fit broadcasts nothing to the controller",
    viewerA.geometryMessages.length === aGeomCountBefore,
    `controller saw ${viewerA.geometryMessages.length - aGeomCountBefore} extra`,
  );
  const size3 = await ptySize(viewerA);
  check(
    "rejected fit leaves the pty untouched",
    size3.cols === 120 && size3.rows === 32,
    `stty → ${size3.rows} ${size3.cols}`,
  );

  // --- 4. Claim applies, broadcasts both roles, and demotion is sticky -------
  const seqBeforeClaim = resync.seq;
  viewerB.claim(90, 30);
  const aDemote = await viewerA.waitForGeometry((g) => g.cols === 90 && g.control === false);
  await viewerB.waitForGeometry((g) => g.cols === 90 && g.control === true);
  check("claim broadcasts demotion to the old controller", aDemote.rows === 30);
  check("claim bumps the geometry seq", aDemote.seq > seqBeforeClaim, `seq ${aDemote.seq}`);
  const size4 = await ptySize(viewerB);
  check(
    "claim reshapes the pty",
    size4.cols === 90 && size4.rows === 30,
    `stty → ${size4.rows} ${size4.cols}`,
  );
  // THE in-flight race: the demoted controller's fit must be rejected by ws
  // identity even though it believed it was in control when it sent.
  viewerA.fitResize(120, 32);
  await viewerA.waitForGeometry(
    (g) => viewerA.geometryMessages.indexOf(g) > viewerA.geometryMessages.indexOf(aDemote) && g.cols === 90,
  );
  const size5 = await ptySize(viewerB);
  check(
    "demoted controller's in-flight fit is rejected (stomp-after-claim killed)",
    size5.cols === 90 && size5.rows === 30,
    `stty → ${size5.rows} ${size5.cols}`,
  );

  // --- 5. Legacy bare resize claims control (stale-tab compat) ---------------
  viewerA.resize(110, 31);
  await viewerA.waitForGeometry((g) => g.cols === 110 && g.control === true);
  await viewerB.waitForGeometry((g) => g.cols === 110 && g.control === false);
  const size6 = await ptySize(viewerA);
  check(
    "legacy bare resize claims + applies (old tabs keep working)",
    size6.cols === 110 && size6.rows === 31,
    `stty → ${size6.rows} ${size6.cols}`,
  );
  await sleep(1300); // debounced registry save
  const persisted = registryEntry(harness.stateDir, terminal.id);
  check(
    "applied geometry persists to the registry (debounce flushed)",
    persisted?.cols === 110 && persisted?.rows === 31,
    `registry ${persisted?.cols}x${persisted?.rows}`,
  );

  // --- 6. Same-dims claim still broadcasts the control change ----------------
  const bCountBefore6 = viewerB.geometryMessages.length;
  viewerB.claim(110, 31);
  const bGrant = await viewerB.waitForGeometry(
    (g) => viewerB.geometryMessages.indexOf(g) >= bCountBefore6 && g.control === true,
  );
  check(
    "same-dims claim broadcasts control without a dims change",
    bGrant.cols === 110 && bGrant.rows === 31,
    JSON.stringify(bGrant),
  );

  // --- 7. Ordering: geometry never jumps the connect snapshot ----------------
  viewerB.send("i=0; while true; do i=$((i+1)); printf 'TICK-%04d\\r\\n' $i; sleep 0.05; done\r");
  await viewerB.waitFor(/TICK-\d{4}/, 8000);
  let orderingViolations = 0;
  for (let round = 0; round < 10; round += 1) {
    const viewerC = await connectTerminal(harness.port, terminal.id);
    // Race a broadcast against C's pending snapshot (dims change so it fires).
    viewerB.claim(100 + round, 30);
    await captureReplay(viewerC);
    await sleep(150); // let queued post-snapshot frames land before judging order
    const types = viewerC.allMessages.map((m) => m.type);
    const firstData = types.indexOf("data");
    const firstGeometry = types.indexOf("geometry");
    const ok =
      types[0] === "ready" &&
      viewerC.dataMessages[0].startsWith("\x1bc") &&
      (firstGeometry === -1 || firstGeometry > firstData);
    if (!ok) orderingViolations += 1;
    viewerC.close();
    await sleep(100);
  }
  check(
    "geometry queues behind a pending connect snapshot (10 raced connects)",
    orderingViolations === 0,
    orderingViolations ? `${orderingViolations}/10 violated ready → data → geometry` : "10/10 ordered",
  );
  viewerB.send("\x03");
  await viewerB.settle(800, 8000);

  // --- 8a. Controller disconnect: sole survivor auto-promotes ----------------
  // Make A the controller first — otherwise closing it never exercises the
  // promotion path (B held control since scenario 6).
  viewerA.claim(72, 22);
  await viewerA.waitForGeometry((g) => g.cols === 72 && g.control === true);
  viewerA.close();
  const bPromo = await viewerB.waitForGeometry(
    (g) => g.control === true && g.viewers === 1 && g.cols === 72,
  );
  check("sole survivor auto-promotes on controller disconnect", Boolean(bPromo));
  viewerB.fitResize(70, 20);
  await viewerB.waitForGeometry((g) => g.cols === 70 && g.rows === 20 && g.control === true);
  const size7 = await ptySize(viewerB);
  check(
    "promoted survivor's fit applies",
    size7.cols === 70 && size7.rows === 20,
    `stty → ${size7.rows} ${size7.cols}`,
  );

  // --- 8b. Controller leaves 2+ survivors: nobody inherits control -----------
  const viewerX = await connectTerminal(harness.port, terminal.id);
  const viewerY = await connectTerminal(harness.port, terminal.id);
  await captureReplay(viewerX);
  await captureReplay(viewerY);
  viewerX.claim(91, 29);
  await viewerX.waitForGeometry((g) => g.cols === 91 && g.control === true);
  viewerX.close();
  await viewerB.waitForGeometry((g) => g.viewers === 2 && g.control === false && g.cols === 91);
  await viewerY.waitForGeometry((g) => g.viewers === 2 && g.control === false && g.cols === 91);
  check("with 2+ survivors nobody inherits control", true, "both demoted, viewers=2");
  const yCountBefore = viewerY.geometryMessages.length;
  viewerY.fitResize(75, 21);
  await viewerY.waitForGeometry(
    (g) => viewerY.geometryMessages.indexOf(g) >= yCountBefore && g.cols === 91,
  );
  const size8 = await ptySize(viewerY);
  check(
    "ownerless fits are rejected until an explicit claim",
    size8.cols === 91 && size8.rows === 29,
    `stty → ${size8.rows} ${size8.cols}`,
  );
  viewerB.claim(95, 25);
  await viewerB.waitForGeometry((g) => g.cols === 95 && g.control === true);
  const size9 = await ptySize(viewerB);
  check(
    "explicit claim re-establishes ownership",
    size9.cols === 95 && size9.rows === 25,
    `stty → ${size9.rows} ${size9.cols}`,
  );

  // --- 9. Geometry persists across a server restart --------------------------
  viewerB.claim(97, 29);
  await viewerB.waitForGeometry((g) => g.cols === 97 && g.control === true);
  viewerB.close();
  viewerY.close();
  await harness.restart(); // shutdown() flushes the debounced registry save
  const viewerD = await connectTerminal(harness.port, terminal.id);
  await captureReplay(viewerD);
  check(
    "restart restores the persisted geometry; first connector is controller",
    viewerD.ready?.control === true &&
      viewerD.ready?.terminal?.cols === 97 &&
      viewerD.ready?.terminal?.rows === 29 &&
      viewerD.ready?.geometrySeq === 0,
    JSON.stringify({
      control: viewerD.ready?.control,
      dims: `${viewerD.ready?.terminal?.cols}x${viewerD.ready?.terminal?.rows}`,
      seq: viewerD.ready?.geometrySeq,
    }),
  );
  await viewerD.settle(800, 10000);
  const size10 = await ptySize(viewerD);
  check(
    "re-attach imposed no default on the running pty (persisted size held)",
    size10.cols === 97 && size10.rows === 29,
    `stty → ${size10.rows} ${size10.cols}`,
  );
  viewerD.close();

  // --- 10. Exited terminals accept no geometry -------------------------------
  const exitTerminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewerE = await connectTerminal(harness.port, exitTerminal.id);
  await viewerE.settle(800, 10000);
  viewerE.send("exit\r");
  const exitDeadline = Date.now() + 8000;
  while (!viewerE.allMessages.some((m) => m.type === "exit") && Date.now() < exitDeadline) {
    await sleep(100);
  }
  check(
    "exit message received (test premise)",
    viewerE.allMessages.some((m) => m.type === "exit"),
  );
  const eGeomBefore = viewerE.geometryMessages.length;
  viewerE.resize(50, 15);
  viewerE.claim(50, 15);
  viewerE.fitResize(50, 15);
  await sleep(800);
  const exitedEntry = registryEntry(harness.stateDir, exitTerminal.id);
  check(
    "exited terminal accepts no geometry messages",
    viewerE.geometryMessages.length === eGeomBefore && exitedEntry?.cols === 80,
    `geometry msgs +${viewerE.geometryMessages.length - eGeomBefore}, registry ${exitedEntry?.cols}x${exitedEntry?.rows}`,
  );
  viewerE.close();
} finally {
  await harness.shutdown();
}
finish("probe-geometry");
