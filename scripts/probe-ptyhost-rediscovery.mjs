// Regression probe: corrupt/lost-registry recovery via ptyhost socket rediscovery.
// A ptyhost daemon outlives the server and owns its transcript, so a torn
// terminals.json must NOT strand its live session. On a boot
// whose registry quarantined to [], the server scans PTYHOST_DIR for live daemons
// and re-adopts them from their sockets (transcript on disk → gapless splice).
// The server runs with SHELL=/bin/bash, so the daemons run bash: a re-adopted
// pane keeps the shell its daemon's argv names (phase 3 increment 3.24), not
// the restore default (zsh).
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  sleep,
} from "./probe-lib.mjs";
import fsSync from "node:fs";
import path from "node:path";

async function terminalMap(harness) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`);
  const body = await response.json();
  return new Map((body.terminals || []).map((terminal) => [terminal.id, terminal]));
}

async function waitFor(harness, predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = new Map();
  while (Date.now() < deadline) {
    snapshot = await terminalMap(harness);
    if (predicate(snapshot)) return snapshot;
    await sleep(50);
  }
  return snapshot;
}

const harness = await bootProbeServer({ env: { SHELL: "/bin/bash" } });
const terminals = [];
let viewer = null;

try {
  for (let i = 0; i < 2; i += 1) {
    terminals.push(await harness.createTerminal({ cols: 80, rows: 24 }));
  }
  check(
    "fixture created two live ptyhost sessions",
    terminals.every((terminal) => terminal.host === "ptyhost" && terminal.hostPid),
  );

  // Server down; the detached daemons survive (a deploy, not a reboot).
  await harness.stop();

  // Simulate a torn/corrupt registry: garbage terminals.json → readTerminalRegistry
  // quarantines it and boots on []. The live daemons are now orphaned from the
  // registry — only socket rediscovery can bring them back.
  const registryPath = path.join(harness.stateDir, "terminals.json");
  fsSync.writeFileSync(registryPath, "{ this is not valid json ");

  await harness.start();

  // Both live daemons must be re-adopted from their sockets, with their real pids.
  const recovered = await waitFor(
    harness,
    (snapshot) => terminals.every((terminal) => snapshot.get(terminal.id)?.hostPid),
    8000,
  );
  check(
    "corrupt-registry boot re-adopts live ptyhost daemons from their sockets",
    terminals.every((terminal) => recovered.get(terminal.id)?.hostPid),
    `ids=${terminals.map((t) => `${t.id.slice(0, 6)}:${recovered.get(t.id)?.hostPid || "unset"}`).join(",")}`,
  );
  check(
    "re-adopted sessions kept host=ptyhost and their original ids",
    terminals.every((terminal) => recovered.get(terminal.id)?.host === "ptyhost"),
  );
  check(
    "re-adopted sessions keep their daemon's shell (bash: shellIntegration unsupported)",
    terminals.every((terminal) => {
      const integration = recovered.get(terminal.id)?.shellIntegration;
      return integration?.shell === "bash" && integration.state === "unsupported";
    }),
    JSON.stringify(terminals.map((t) => recovered.get(t.id)?.shellIntegration)),
  );
  check(
    "re-adopted daemon pid matches the surviving daemon (not a fresh spawn)",
    terminals.every((terminal) => recovered.get(terminal.id)?.hostPid === terminal.hostPid),
    `pids=${terminals.map((t) => `${t.hostPid}->${recovered.get(t.id)?.hostPid}`).join(",")}`,
  );

  // A re-adopted session must be LIVE end-to-end: input reaches the surviving
  // daemon's pty and its output streams back (proves a real attach, not a stub).
  viewer = await connectTerminal(harness.port, terminals[0].id);
  await captureReplay(viewer, 1000);
  viewer.send("echo REDISCOVER-LIVE-OK\r");
  await viewer.waitFor(/REDISCOVER-LIVE-OK/, 5000);
  check("a re-adopted session is live (input->pty->output round-trips)", true);
} finally {
  viewer?.close();
  await harness.shutdown();
}

finish("probe-ptyhost-rediscovery");
