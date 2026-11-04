// Platform smoke (phase 3 increment 3.2): the least the app must do on a
// platform, meant for a Linux CI step as well as macOS. ONE isolated server
// (bootProbeServer): GET /api/capabilities answers with this platform, its
// tools and the boot's platform adapter (its half, installed as every module's
// defaultPlatform(), its spawn counts); POST /api/terminals spawns a shell,
// which cds into a fixture dir and echoes a marker with its pid, read back
// through the probe read route (/api/tasks/_test/mirror-read, the server's own
// headless grid); then the platform adapter's process readers (lsof on darwin,
// /proc on linux, ps under its locale rule) see that shell's cwd, its tty and
// its open pty.
// Teardown: harness.shutdown() in finally (its state dir's pkill), and the
// fixture dir a reaped tmpDir.
// Run: node scripts/probe-platform-smoke.mjs
import fs from "node:fs";
import { createPlatform } from "../platform.js";
import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir } from "./probe-lib.mjs";

const root = tmpDir("platform-smoke", { reap: true });
// A caps-less adapter (PATH decides), as a lib outside the server gets it.
const platform = createPlatform();
const show = (value) => JSON.stringify(value);

async function mirrorRead(port, id) {
  const res = await fetch(`http://127.0.0.1:${port}/api/tasks/_test/mirror-read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, seed: true }),
  });
  return res.ok ? res.json() : { available: false, status: res.status };
}

let harness = null;
try {
  harness = await bootProbeServer({ env: { REPORT_VIEWER_TASKS_TEST: "1" } });
  const base = `http://127.0.0.1:${harness.port}`;

  const capsRes = await fetch(`${base}/api/capabilities`);
  const caps = capsRes.ok ? await capsRes.json() : null;
  check("GET /api/capabilities answers with this platform", caps?.platform === process.platform,
    show({ status: capsRes.status, platform: caps?.platform }));
  check("... and its tools (zsh and ps found)",
    Boolean(caps?.tools?.zsh?.path) && Boolean(caps?.tools?.ps?.path),
    show({ zsh: caps?.tools?.zsh, ps: caps?.tools?.ps, missing: caps?.missing }));
  const adapter = caps?.adapter;
  check("... and its platform adapter: this platform's half, installed as defaultPlatform(), counting spawns",
    adapter?.installed === true && adapter.name === (process.platform === "darwin" ? "darwin" : "linux")
      && Boolean(adapter.spawnCounts) && typeof adapter.spawnCounts === "object",
    show(adapter));

  const terminal = await harness.createTerminal({ cols: 120, rows: 30 });
  check("POST /api/terminals spawns a terminal", Boolean(terminal?.id), show(terminal));
  const viewer = await connectTerminal(harness.port, terminal.id);
  await viewer.settle(600, 10000);
  // The '' splits the typed command, so only the echo's output matches.
  viewer.send(`cd '${root}' && echo PLATFORM''-SMOKE pid=$$\r`);
  let pid = 0;
  let lines = [];
  for (const deadline = Date.now() + 15000; !pid && Date.now() < deadline;) {
    const read = await mirrorRead(harness.port, terminal.id);
    lines = read.lines || [];
    const match = lines.join("\n").match(/PLATFORM-SMOKE pid=(\d+)/);
    if (match) pid = Number(match[1]);
    else await sleep(150);
  }
  viewer.close();
  check("the shell's echoed marker reaches the probe read route", pid > 0,
    pid ? `pid ${pid}` : show({ mirror: lines.filter(Boolean).slice(-6), stream: viewer.bytes.slice(-300) }));

  if (pid > 0) {
    const realRoot = fs.realpathSync(root);
    const cwd = platform.processes.cwdSync(pid);
    check("processes.cwdSync sees the shell's cwd (lsof on darwin, /proc on linux)", cwd === realRoot,
      show({ cwd, realRoot }));
    check("processes.cwd (async) agrees", (await platform.processes.cwd(pid)) === realRoot);
    const row = platform.processes.listSync("pid=,tty=").split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find(([rowPid]) => Number(rowPid) === pid);
    check("processes.listSync (ps under the adapter's locale) lists the shell with a tty", Boolean(row) && !platform.processes.isNoTty(row[1]),
      show(row));
    const files = platform.processes.openFilesSync(pid);
    check("processes.openFilesSync lists the shell's open pty", files.some((file) => /^\/dev\/(?:ttys\d+|pts\/\d+)$/.test(file)),
      show(files.slice(0, 12)));
  }
} finally {
  await harness?.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-platform-smoke");
