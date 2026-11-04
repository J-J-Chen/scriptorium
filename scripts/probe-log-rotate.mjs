// probe-log-rotate.mjs — log rotation end to end (src/server/core/log-rotate.js,
// phase 4 increment 4.11). Standalone: `node scripts/probe-log-rotate.mjs`.
//
// A real server whose stdout and stderr are files the way launchd opens the
// plist's StandardOutPath/StandardErrorPath: spawnProbeServer with stdio
// ["ignore", outFd, errFd], both opened O_APPEND on <tmp>/launchd.{out,err}.log,
// SCRIPTORIUM_STATE_DIR=<tmp>, SCRIPTORIUM_LOG_MAX_BYTES=1048576. stdout is no
// pipe, so the probe polls the out file for the listen line itself.
//  - Boot A: a 2 MiB err log (mode 0644) is rotated at boot: .1 holds it from
//    its first byte, the live file drops below the cap with no NUL byte, both
//    0600; the small out log is only made 0600 (no .1). One info line names the
//    file, its old size and .1; no [log-rotate] warning; /api/diagnostics lists
//    the logs.rotate timer (10 min) and, on macOS, exactly one lsof (the boot's
//    O_APPEND check).
//  - Boot B, on the same files after A's drained exit, with the out log grown
//    past the cap: the out log is rotated, and the server's own next lines
//    (the info line first) start the live file at offset 0, so its fd kept
//    O_APPEND; the err log (under the cap) is left alone. The readers changed
//    for it read across that rotation: a pre-boot byte offset past the live
//    size reads .1 from the offset, then the live file (start.sh's rule; its
//    own case is probe-service-plist's), and api-auth-report.mjs counts both
//    boots from .1 and the live file.
//  - Boot D: the same, with stderr on the err log through a fd opened without
//    O_APPEND (2 MiB written through it): one warn line says so, and the file
//    is neither copied nor truncated (a truncate would leave a NUL hole).
//  - Boot C: bootProbeServer (stdout and stderr piped, as every probe and a
//    dev server under a pipe or TTY) over a state dir holding 2 MiB
//    launchd.{out,err}.log at 0644: nothing is rotated or chmodded, no
//    [log-rotate] line, no logs.rotate timer, no lsof.
//  - server.js's wiring, read from its source: the rotation is registered
//    with the lifecycle with both its start and its stop step (no boot can
//    show the stop: stopAll clears the timer first, and only a pass copying
//    at that moment would truncate after it).
// Each boot is stopped before the next one starts, also one that never
// listened (else its server could still hold the state dir's instance lock).
// Teardown: reapOnExit(tmp) (tmpDir's reap) and pkill -f <tmp>; boot C's
// harness shuts itself down.
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LISTEN_LINE, bootProbeServer, check as record, finish, freePort, mergeEnv, spawnProbeServer, tmpDir, waitFor } from "./probe-lib.mjs";

// A pass is one line; the detail prints only for a failure.
const check = (name, ok, detail = "") => record(name, ok, ok ? "" : detail);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIB = 1_048_576;
const tmp = fsSync.realpathSync(tmpDir("log-rotate", { reap: true }));
const outLog = path.join(tmp, "launchd.out.log");
const errLog = path.join(tmp, "launchd.err.log");
const modeOf = (file) => fsSync.statSync(file).mode & 0o777;
const sizeOf = (file) => fsSync.statSync(file).size;
const read = (file) => (fsSync.existsSync(file) ? fsSync.readFileSync(file) : Buffer.alloc(0));
const text = (file) => read(file).toString("utf8");
const nuls = (buffer) => buffer.filter((byte) => byte === 0).length;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isDarwin = process.platform === "darwin";

// `bytes` of fixture lines (`<tag> <n> ...`), exactly.
function filler(tag, bytes) {
  const lines = [];
  let size = 0;
  for (let i = 0; size < bytes; i += 1) {
    const line = `${tag} ${i} ${"f".repeat(80)}\n`;
    lines.push(line);
    size += line.length;
  }
  return lines.join("").slice(0, bytes - 1) + "\n";
}

// bootProbeServer's isolation env for a server this probe spawns itself.
function probeEnv(port, stateDir) {
  return mergeEnv(
    process.env,
    { SCRIPTORIUM_STATE_DIR: undefined, SCRIPTORIUM_WORKTREES_ROOT: undefined, SCRIPTORIUM_MODE: undefined },
    {
      SCRIPTORIUM_CURSOR_PLUGIN: "", SCRIPTORIUM_WHATSAPP: "", SCRIPTORIUM_REQUESTS: "", SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "",
      SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: "", SCRIPTORIUM_LOG_LEVEL: "", SCRIPTORIUM_AGENT_STATE: "",
      SCRIPTORIUM_CODEX_LIVE_USAGE: "", SCRIPTORIUM_NOTIF_OS: "0",
    },
    {
      PORT: String(port),
      SCRIPTORIUM_STATE_DIR: stateDir,
      SCRIPTORIUM_WORKTREES_ROOT: path.join(stateDir, "worktrees"),
      SCRIPTORIUM_MODE: "probe",
      SCRIPTORIUM_LOG_MAX_BYTES: String(MIB),
      SLACK_APP_TOKEN: "", SLACK_RELAY_URL: "", SLACK_RELAY_TOKEN: "", SLACK_API_TOKEN: "", SLACK_API_KEY: "",
      LINEAR_API_KEY: "", LINEAR_API_TOKEN: "",
    },
  );
}

// One server on <tmp> with stdout/stderr on the two files (O_APPEND unless
// `errFd` is given), listening.
async function bootOnFiles(label, { errFd = fsSync.openSync(errLog, "a") } = {}) {
  const port = await freePort();
  const outFd = fsSync.openSync(outLog, "a");
  let child;
  try {
    child = spawnProbeServer({ dir: tmp, env: probeEnv(port, tmp), stdio: ["ignore", outFd, errFd] });
  } finally {
    fsSync.closeSync(outFd);
    fsSync.closeSync(errFd);
  }
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  // This boot's own listen line (probe-lib's LISTEN_LINE, on this port), in
  // the out log or, once a rotation moved it, its .1.
  const listen = { test: (all) => all.split("\n").some((line) => LISTEN_LINE.test(line) && line.includes(`localhost:${port}`)) };
  let dead = null;
  void exited.then((how) => {
    dead = how;
  });
  try {
    await waitFor(() => dead || listen.test(`${text(`${outLog}.1`)}${text(outLog)}`), { timeoutMs: 30_000, label: `${label} listen line` });
  } catch {
    /* reported below */
  }
  const listening = !dead && listen.test(`${text(`${outLog}.1`)}${text(outLog)}`);
  check(`${label}: the server listened with stdout on launchd.out.log (polled from the file)`, listening,
    `${JSON.stringify(dead)} err tail: ${text(errLog).slice(-1500)}`);
  return { child, port, exited, listening };
}

// SIGTERM, then SIGKILL after 10 s: the server is gone before the next boot.
async function stop(server) {
  const within = (ms) => Promise.race([server.exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref())]);
  server.child.kill("SIGTERM");
  const how = await within(10_000);
  if (how !== "timeout") return how;
  server.child.kill("SIGKILL");
  await within(5000);
  return how;
}

async function getJson(port, route) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const rotatedLine = (file) => new RegExp(`INFO \\[log-rotate\\] rotated ${escape(file)} \\((\\d+) bytes\\) to ${escape(file)}\\.1$`, "gm");

async function bootA() {
  const errFill = filler("fixture-err", 2 * MIB);
  fsSync.writeFileSync(outLog, "fixture-out: an earlier boot's line\n");
  fsSync.writeFileSync(errLog, errFill);
  fsSync.chmodSync(outLog, 0o644);
  fsSync.chmodSync(errLog, 0o644);
  const server = await bootOnFiles("boot A");
  if (!server.listening) {
    await stop(server);
    return server;
  }
  await waitFor(() => rotatedLine(errLog).test(text(outLog)), { timeoutMs: 15_000, label: "boot A rotation line" }).catch(() => {});

  const old = read(`${errLog}.1`);
  check("boot A: the 2 MiB err log is rotated: .1 holds it from its first byte",
    old.length >= errFill.length && old.subarray(0, errFill.length).equals(Buffer.from(errFill)), `.1 ${old.length} bytes`);
  const live = read(errLog);
  check("boot A: the live err log dropped below the cap, with no NUL byte", live.length < MIB && nuls(live) === 0,
    `${live.length} bytes, ${nuls(live)} NUL`);
  check("boot A: no partial copy is left beside .1", !fsSync.existsSync(`${errLog}.1.tmp`));
  check("boot A: launchd.err.log, its .1 and launchd.out.log are 0600",
    modeOf(errLog) === 0o600 && modeOf(`${errLog}.1`) === 0o600 && modeOf(outLog) === 0o600,
    [errLog, `${errLog}.1`, outLog].map((f) => modeOf(f).toString(8)).join(" "));
  check("boot A: the out log (under the cap) is not rotated", !fsSync.existsSync(`${outLog}.1`) &&
    text(outLog).startsWith("fixture-out: an earlier boot's line\n"));
  const lines = [...text(outLog).matchAll(rotatedLine(errLog))];
  check("boot A: one info line names the file, its old size and .1", lines.length === 1 && Number(lines[0][1]) === old.length,
    lines.map((m) => m[0]).join(" | ") || text(outLog).split("\n").filter((l) => l.includes("log-rotate")).join(" | "));
  const warned = `${text(errLog)}${text(outLog)}`.split("\n").filter((l) => /WARN \[log-rotate\]/.test(l));
  check("boot A: no [log-rotate] warning", warned.length === 0, warned.join(" | "));
  const diag = await getJson(server.port, "/api/diagnostics");
  const timer = (diag?.timers || []).find((t) => t.name === "logs.rotate");
  check("boot A: /api/diagnostics lists the logs.rotate timer every 10 minutes", timer?.everyMs === 600_000, JSON.stringify(diag?.timers));
  if (isDarwin) {
    check("boot A: one lsof (the boot's O_APPEND check) through the platform adapter", diag?.spawns?.byCommand?.lsof === 1,
      JSON.stringify(diag?.spawns?.byCommand));
  }
  const how = await stop(server);
  check("boot A: a drained exit, its [shutdown] exit= line in the live out log", how?.code === 0 && /^\[shutdown\] exit=closed /m.test(text(outLog)),
    JSON.stringify(how));
  return server;
}

async function bootB(since) {
  const errRotated = sizeOf(`${errLog}.1`);
  fsSync.appendFileSync(outLog, filler("fixture-out-grow", 1.5 * MIB));
  fsSync.chmodSync(outLog, 0o644);
  fsSync.chmodSync(errLog, 0o644);
  const offset = sizeOf(outLog);
  const server = await bootOnFiles("boot B");
  if (!server.listening) {
    await stop(server);
    return;
  }
  await waitFor(() => rotatedLine(outLog).test(text(outLog)), { timeoutMs: 15_000, label: "boot B rotation line" }).catch(() => {});

  const live = read(outLog);
  const head = live.toString("utf8").split("\n")[0];
  check("boot B: the out log is rotated and the server's own next line starts the live file (its fd kept O_APPEND)",
    rotatedLine(outLog).test(head) && nuls(live) === 0 && live.length < MIB, `head ${JSON.stringify(head.slice(0, 160))}, ${nuls(live)} NUL`);
  const old = text(`${outLog}.1`);
  check("boot B: .1 holds boot A's [shutdown] exit= line, the grown filler and boot B's listen line",
    /^\[shutdown\] exit=closed /m.test(old) && old.includes("fixture-out-grow 0 ") && old.includes(`Scriptorium: http://localhost:${server.port}`));
  check("boot B: the err log (under the cap) is left alone, .1 unchanged, both made 0600 again",
    sizeOf(`${errLog}.1`) === errRotated && sizeOf(errLog) < MIB && modeOf(errLog) === 0o600 && modeOf(outLog) === 0o600 &&
      modeOf(`${outLog}.1`) === 0o600);

  // A reader holding a pre-boot offset: the live file is now shorter, so this
  // boot's output is .1 from the offset on, then the live file.
  const thisBoot = `${read(`${outLog}.1`).subarray(offset).toString("utf8")}${live.toString("utf8")}`;
  check("boot B: the offset rule reads this boot's output whole: .1 from the pre-boot offset, then the live file",
    sizeOf(outLog) < offset && /^\[boot\] modules loaded /m.test(thisBoot) && thisBoot.includes(`Scriptorium: http://localhost:${server.port}`) &&
      rotatedLine(outLog).test(thisBoot) && !thisBoot.includes("fixture-out-grow") && !thisBoot.includes("[shutdown] exit="),
    thisBoot.slice(0, 300));
  const report = JSON.parse(execFileSync(process.execPath, [path.join(HERE, "api-auth-report.mjs"), "--log", outLog, "--since", String(since), "--json"],
    { encoding: "utf8" }));
  check("boot B: api-auth-report reads .1 first: both boots are in the window", report.rotated === true && report.boots === 2,
    JSON.stringify({ rotated: report.rotated, boots: report.boots }));
  await stop(server);
}

async function bootD() {
  const errRotated = sizeOf(`${errLog}.1`);
  const errFd = fsSync.openSync(errLog, "w");
  fsSync.writeSync(errFd, filler("fixture-plain", 2 * MIB));
  const server = await bootOnFiles("boot D", { errFd });
  if (!server.listening) {
    await stop(server);
    return;
  }
  const refused = new RegExp(`WARN \\[log-rotate\\] not rotating ${escape(errLog)} \\(fd 2 is not O_APPEND`);
  await waitFor(() => refused.test(text(errLog)), { timeoutMs: 15_000, label: "boot D warning" }).catch(() => null);
  const warnings = text(errLog).split("\n").filter((line) => /\[log-rotate\]/.test(line));
  check("boot D: a stderr fd without O_APPEND: one warn line, the err log neither copied nor truncated",
    warnings.length === 1 && refused.test(warnings[0]) && sizeOf(errLog) > 2 * MIB - 1 && sizeOf(`${errLog}.1`) === errRotated &&
      text(errLog).startsWith("fixture-plain 0 "),
    warnings.join(" | "));
  await stop(server);
}

async function bootC() {
  const harness = await bootProbeServer({ env: { SCRIPTORIUM_LOG_MAX_BYTES: String(MIB) } });
  try {
    const files = ["launchd.out.log", "launchd.err.log"].map((name) => path.join(harness.stateDir, name));
    for (const file of files) {
      fsSync.writeFileSync(file, filler("fixture-piped", 2 * MIB));
      fsSync.chmodSync(file, 0o644);
    }
    const before = files.map((file) => `${sizeOf(file)}:${modeOf(file)}`).join();
    await harness.restart({ SCRIPTORIUM_LOG_MAX_BYTES: String(MIB) });
    const diag = await getJson(harness.port, "/api/diagnostics");
    check("boot C (piped, as every probe and dev server): nothing rotated or chmodded, no .1",
      files.map((file) => `${sizeOf(file)}:${modeOf(file)}`).join() === before && files.every((file) => !fsSync.existsSync(`${file}.1`)), before);
    check("boot C: no [log-rotate] line, no logs.rotate timer, no lsof",
      !harness.logs().includes("[log-rotate]") && Array.isArray(diag?.timers) && !diag.timers.some((t) => t.name === "logs.rotate") &&
        !diag?.spawns?.byCommand?.lsof,
      JSON.stringify({ timers: diag?.timers?.map((t) => t.name), spawns: diag?.spawns?.byCommand }));
  } finally {
    await harness.shutdown();
  }
}

// The lifecycle entry, read from server.js (see the header).
function wiringChecks() {
  const server = fsSync.readFileSync(path.join(HERE, "..", "server.js"), "utf8");
  const at = server.indexOf('  name: "log rotation",');
  const entry = at < 0 ? "" : server.slice(server.lastIndexOf("lifecycle.register({", at), server.indexOf("\n});", at));
  check("server.js registers the log rotation with the lifecycle: its start and its stop step",
    /^\s*start: \(\) => logRotation\.start\(\),$/m.test(entry) && /^\s*stop: \(\) => logRotation\.stop\(\),$/m.test(entry) &&
      /^\s*every: lifecycleEvery,$/m.test(server.slice(server.indexOf("createLogRotation({"), at)), entry || "no entry");
}

try {
  wiringChecks();
  const since = Date.now();
  const a = await bootA();
  if (a.listening) await bootB(since);
  if (a.listening) await bootD();
  await bootC();
} catch (error) {
  check("probe ran without throwing", false, error?.stack || String(error));
} finally {
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", tmp], { stdio: "ignore" });
    pkill.once("exit", resolve);
    pkill.once("error", resolve);
  });
}
finish("log-rotate");
