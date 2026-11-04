// A "probe" for scripts/probe-harness-lifecycle.mjs to kill. It boots a real
// probe-lib harness (or an inline spawnProbeServer server), opens one terminal
// so a session host (a ptyhost daemon) exists, gets into the
// requested state, prints `READY <json>` and idles until the driver kills it
// or tells it (a line on stdin) to throw / exit. The launchd-guard/-hook/-group
// modes boot nothing: they register a temp dir holding a .launchd-labels file
// (-group adds a killGroupOnExit racer that would bootstrap it again); the
// launchd-shutdown/-bootfail modes run a harness's own teardown (shutdown(), a
// failed boot) over a labels file and exit by themselves; the browser-* modes
// launch a Chrome through launchBrowser. Never run on its own:
// it leaves its teardown to probe-lib's hooks and orphan guard, which is the
// point.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bootProbeServer,
  freePort,
  killGroupOnExit,
  launchBrowser,
  probeSockBudget,
  reapOnExit,
  sleep,
  spawnProbeServer,
  tmpDir,
  waitForProbeServer,
} from "../probe-lib.mjs";

const mode = process.argv[2];
const report = (info) => process.stdout.write(`READY ${JSON.stringify(info)}\n`);
// For the modes that end by themselves: exit once the line is flushed (a pipe
// write is asynchronous here, and process.exit would drop it).
const reportAndExit = (info) => process.stdout.write(`READY ${JSON.stringify(info)}\n`, () => process.exit(0));
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

async function createTerminal(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 80, rows: 24, workspaceKey: "probe" }),
  });
  if (!res.ok) throw new Error(`create terminal failed: ${res.status} ${await res.text()}`);
  return (await res.json()).terminal;
}

if (mode === "inline") {
  // The shape of probe-fe-smoke & co: the probe's own mkdtemp dir, server.js
  // spawned through spawnProbeServer (not bootProbeServer).
  // Short prefix: <dir>/state/ptyhost/<id>.sock must fit macOS's 104-byte
  // unix socket path limit.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-lci-"));
  fs.mkdirSync(path.join(dir, "state"), { recursive: true });
  const port = await freePort();
  const server = spawnProbeServer({
    dir,
    env: {
      ...process.env,
      PORT: String(port),
      REPORT_VIEWER_STATE_DIR: path.join(dir, "state"),
      REPORT_VIEWER_WORKTREES_ROOT: path.join(dir, "state", "wt"),
      REPORT_VIEWER_CURSOR_PLUGIN: "",
      REPORT_VIEWER_WHATSAPP: "",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_LEAK_SWEEP: "0",
      // A spawn pin (inert today) set in its legacy spelling: spawnProbeServer
      // must leave it alone and add no SCRIPTORIUM_ twin (the driver reads the
      // server's initial env).
      REPORT_VIEWER_DAY_START_HOUR: "5",
      // No shims dir in either spelling (even if the shell exports one):
      // spawnProbeServer pins <dir>/viewer-bin.
      REPORT_VIEWER_BIN_DIR_OVERRIDE: undefined,
      SCRIPTORIUM_BIN_DIR_OVERRIDE: undefined,
      SLACK_APP_TOKEN: "",
      SLACK_RELAY_URL: "",
      SLACK_RELAY_TOKEN: "",
      SLACK_API_TOKEN: "",
      SLACK_API_KEY: "",
      LINEAR_API_KEY: "",
      LINEAR_API_TOKEN: "",
    },
  });
  await waitForProbeServer(server);
  const terminal = await createTerminal(port);
  await sleep(300);
  report({ dir, owned: false, serverPid: server.pid, host: terminal.host });
} else if (mode === "browser-guard" || mode === "browser-hook") {
  // 5.2: a headless Chrome from launchBrowser, its profile under a reaped dir
  // (only the profile names the dir: no server). The driver SIGKILLs this
  // process (the orphan guard must end Chrome) or SIGTERMs it with the guard
  // gone (the signal hook must).
  const dir = tmpDir("lcb", { reap: true });
  const browser = await launchBrowser({ dir });
  report({ dir, owned: true, chromePid: browser.process()?.pid ?? null });
} else if (mode === "launchd-guard" || mode === "launchd-hook") {
  // No server: a reapOnExit dir whose .launchd-labels names one probe-shaped
  // label and lines that must never reach launchctl. The driver put a stub
  // launchctl first on PATH (the orphan guard inherits PATH) and reads its
  // call log after the guard (SIGKILL) or the exit hook (SIGTERM) tore down.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-lcl-"));
  const label = `local.scriptorium-probe-lc${process.pid}`;
  fs.writeFileSync(
    path.join(dir, ".launchd-labels"),
    [`${label}  `, "com.example.real-service", "local.scriptorium-probe-x; echo hi", "../evil", "LOCAL.SCRIPTORIUM-PROBE-UPPER", ""].join("\n"),
  );
  reapOnExit(dir);
  report({ dir, owned: true, label });
} else if (mode === "launchd-group") {
  // A reapOnExit dir labelling the driver's label, and a detached racer
  // registered with killGroupOnExit that does what `service.sh reload` would:
  // polls `launchctl print` (the driver's stub) until the label is gone, then,
  // 0.6 s on (past the whole teardown), bootstraps it again. Neither its argv
  // nor its env names the dir, so only the group kill can stop it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-lcg-"));
  const label = process.env.RV_TEST_LAUNCHD_LABEL;
  fs.writeFileSync(path.join(dir, ".launchd-labels"), `${label}\n`);
  reapOnExit(dir);
  const racer = spawn(
    "/bin/sh",
    [
      "-c",
      'while launchctl print "$1" >/dev/null 2>&1; do sleep 0.05; done; sleep 0.6; launchctl bootstrap "${1%/*}" "/fixture/racer/$2.plist"',
      "racer",
      `gui/${process.getuid()}/${label}`,
      label,
    ],
    { detached: true, stdio: "ignore" },
  );
  killGroupOnExit(racer);
  report({ dir, owned: true, label, racerPid: racer.pid });
} else if (mode === "launchd-shutdown") {
  // harness.shutdown() over a base dir whose .launchd-labels names one label:
  // its dir-wide reap boots that job out (the driver's stub on PATH logs it)
  // before the pkill/sweep.
  const h = await bootProbeServer();
  const label = `local.scriptorium-probe-sd${process.pid}`;
  fs.writeFileSync(path.join(h.baseDir, ".launchd-labels"), `${label}\n`);
  await h.shutdown();
  reportAndExit({ dir: h.baseDir, label });
} else if (mode === "launchd-bootfail") {
  // A boot that fails: the server's preload (NODE_OPTIONS, server.js untouched)
  // writes the label into its state dir (the unspaced base dir), prints that
  // dir, and dies by SIGKILL before listening; bootProbeServer's failure path
  // must boot the label out before it reaps the dir.
  const label = `local.scriptorium-probe-bf${process.pid}`;
  const preload = [
    'import fs from "node:fs";',
    'fs.writeFileSync(process.env.SCRIPTORIUM_STATE_DIR + "/.launchd-labels", process.env.RV_TEST_LAUNCHD_LABEL + "\\n");',
    'fs.writeSync(1, "RV_TEST_BASE_DIR=" + process.env.SCRIPTORIUM_STATE_DIR + "\\n");',
    'process.kill(process.pid, "SIGKILL");',
  ].join("\n");
  const nodeOptions = `--import=data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;
  let error = null;
  try {
    await bootProbeServer({ env: { NODE_OPTIONS: nodeOptions, RV_TEST_LAUNCHD_LABEL: label } });
  } catch (e) {
    error = e;
  }
  const dir = /RV_TEST_BASE_DIR=(\S+)/.exec(error?.message || "")?.[1] || null;
  reportAndExit({ dir, label, threw: Boolean(error) });
} else {
  // "spaced": the state dir is <rv-probe-x>/App Support/scriptorium; the dir the
  // guard and the hook sweep (and the driver scans) is the rv-probe-x base, and
  // the long nested path binds its sockets through a /tmp alias dir.
  const h = await bootProbeServer({ spacedStateDir: mode === "spaced" });
  const terminal = await h.createTerminal();
  await sleep(300);
  const info = {
    dir: h.baseDir,
    owned: true,
    serverPid: h.proc.pid,
    host: terminal.host,
    stateDir: h.stateDir,
    aliasDir: probeSockBudget(h.stateDir).aliasDir,
  };
  if (mode === "after-kill9") {
    await h.kill9();
  } else if (mode === "after-stop") {
    await h.stop();
    await sleep(300);
  } else if (mode === "sigstop") {
    h.proc.kill("SIGSTOP");
  } else if (mode === "restart-race") {
    // Die by SIGKILL the instant restart()'s new server is spawned: a server
    // that is not even loaded yet must not matter to the cleanup.
    await h.stop();
    report(info);
    h.start().catch(() => {});
    while (!h.proc) await nextTick();
    process.kill(process.pid, "SIGKILL");
  }
  report(info);
  // Dies only when the driver says so (one line on stdin), after the driver
  // has had the chance to take the orphan guard out of the picture.
  if (mode === "throw") process.stdin.once("data", () => {
    throw new Error("injected uncaught throw mid-probe");
  });
  if (mode === "exit-code") process.stdin.once("data", () => process.exit(3));
  // An orderly teardown, then a failure (a failed check after finally { shutdown() }).
  if (mode === "shutdown-exit") process.stdin.once("data", () => h.shutdown().then(() => process.exit(4)));
}
setInterval(() => {}, 1000);
