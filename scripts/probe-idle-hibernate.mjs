// Real-server probe for opt-in idle hibernation and the terminal caps (phase 5
// increment 5.22; src/server/terminals/hibernation.js). One isolated server
// (bootProbeServer) with a fake Codex under this probe's own temp dir, three
// boots on the same state dir:
//
// A. SCRIPTORIUM_IDLE_HIBERNATE_HOURS=1 with the probe seam
//    SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS=1500 (sweep every 375 ms):
//    - an idle shell nobody views hibernates: no daemon, no shell, the registry
//      keeps hibernatedAt with hibernation.by "idle" and the transcript, the
//      summary carries `hibernated`;
//    - over at least four quiet windows a `sleep 600` foreground job, a
//      `sleep 600 &` background job, a connected viewer and a busy fake Codex
//      (a typed turn, inside the 6 s heuristic; the user's Hibernate is 409
//      agent-busy then) never hibernate, and each job lives; the viewer's
//      terminal hibernates once it closes, the Codex one only after its turn
//      settled on its own (its activity changed last before the stamp, so the
//      exit settle never ended a running turn), its record naming the session;
//      its fake MCP server (a child on its tty) did not keep it and ended with
//      it;
//    - wake: a viewer of the hibernated Codex terminal gets the history and no
//      respawn; its Enter goes nowhere; a text/plain POST /wake is 415 and wakes
//      nothing; the JSON POST is 200 with a fresh daemon, the record cleared,
//      exactly one `codex resume <uuid>` launched (recovery launching or live)
//      and its output on the SAME socket, while the resumed Codex's stdin log
//      stays empty (the waking Enter reached nothing). A woken plain shell runs
//      `echo woke-$((6*7))` over its kept history; wake on a live terminal is
//      409 not-hibernated, on an unknown id 404;
//    - agent background work: the resumed Codex starts a detached
//      fake-dev-server (setsid, no tty, as a Claude Code background command
//      runs); the idle terminal is never hibernated while it runs, it lives,
//      and the user's Hibernate is 409 busy naming it; once it ends the
//      terminal hibernates;
//    - a restart keeps a hibernated terminal down with its record; a review
//      terminal (the registry's purpose) is 409 review on wake, and a live one
//      is never swept.
// C. hours off, SCRIPTORIUM_TERMINAL_SOFT_CAP=2, SCRIPTORIUM_TERMINAL_HARD_CAP=4:
//    exactly one system:terminal-soft-cap card on crossing 2 (a further create
//    does not re-alert), the exact 429 at 4 with no spawn, a create after a
//    Hibernate succeeds, falling back to 2 resolves the card and the next
//    crossing posts it again.
// B. The owner's shape (settings budgets.preset "legacy", hours and caps
//    unset, the seam still set): the three budget items are 0 from the default,
//    no "idle hibernation" timer, an idle shell is never hibernated, no 429 and
//    no card; the user's Hibernate still works on an idle shell (200) and is
//    409 busy on a `sleep 600` one, whose sleep lives, and on one whose
//    `( tail -f <probe dir>/... & )` was re-parented to launchd but still
//    holds its tty (it lives; once it ends, the Hibernate is 200; it names the
//    probe dir so teardown's pkill reaps it, as a bare sleep would not). A
//    wake sent right after
//    a Hibernate's stamp, while the old daemon still exits, waits for it: both
//    answer 200, a fresh daemon runs a shell that answers, and a restart
//    re-adopts that same daemon.
// Teardown: harness.shutdown() (pkill -f of the state dir) and pkill -f of
// this probe's own dir (the fake bins and their logs), a reaped tmpDir.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROBE_DEFAULT_SETTINGS,
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";

const CODEX = {
  sessionId: "5a22aaaa-1111-4222-8333-444455556666",
  model: "gpt-5.4",
  effort: "high",
};
const QUIET_MS = 1500;
const outerRoot = tmpDir("idle-hibernate", { reap: true });
const fakeBin = path.join(outerRoot, "fake-bin");
const stdinDir = path.join(outerRoot, "stdin");
const codexRoot = path.join(outerRoot, "codex-sessions");
const codexStateDb = path.join(outerRoot, "state_5.sqlite");
const invocationLog = path.join(outerRoot, "invocations.jsonl");
const codexTranscript = path.join(codexRoot, "2026", "10", "30", `rollout-probe-${CODEX.sessionId}.jsonl`);

// A fake Codex: starts a fake MCP server on its tty (a child in its group, as
// Codex and Claude Code run a stdio server), records each invocation with that
// server's pid, holds its rollout open, posts the SessionStart hook, prints
// FAKE-codex-<startup|resume>-READY and logs every byte its stdin receives to
// stdin/<pid>.log.
const fakeCodexSource = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const signalUrl = process.env.REPORT_VIEWER_SIGNAL_URL || "";
const terminalId = (signalUrl.match(/\\/terminals\\/([^/]+)\\/signal/) || [])[1] || "";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isResume = args.includes("resume");
const sessionId = args.find((arg) => uuid.test(arg)) || process.env.FAKE_CODEX_SESSION_ID;
const transcriptPath = process.env.FAKE_CODEX_TRANSCRIPT;
try { fs.openSync(transcriptPath, "r"); } catch {}
const source = isResume ? "resume" : "startup";
const mcp = require("node:child_process").spawn(process.execPath, [path.join(__dirname, "fake-mcp-server")],
  { stdio: ["pipe", "pipe", "ignore"], argv0: "fake-mcp-server" });
fs.appendFileSync(process.env.FAKE_AGENT_INVOCATION_LOG, JSON.stringify({ args, pid: process.pid, mcpPid: mcp.pid, terminalId, source, sessionId }) + "\\n");
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(path.join(process.env.FAKE_AGENT_STDIN_DIR, process.pid + ".log"), chunk);
  // Background work the agent starts off its tty (setsid), as a Claude Code
  // background command runs; argv0 names it, its argv keeps the probe dir.
  if (String(chunk).includes("bg")) {
    const child = require("node:child_process").spawn(process.execPath, [path.join(__dirname, "fake-dev-server")],
      { detached: true, stdio: "ignore", argv0: "fake-dev-server" });
    child.unref();
    process.stdout.write("FAKE-codex-bg-STARTED " + child.pid + "\\r\\n");
  }
});
(async () => {
  const token = process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "";
  const url = signalUrl + (signalUrl.includes("?") ? "&" : "?") + "type=codex-session-start" +
    (token ? "&invocation=" + encodeURIComponent(token) : "");
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "SessionStart", session_id: sessionId, transcript_path: transcriptPath,
      cwd: process.cwd(), source, model: process.env.FAKE_CODEX_MODEL, permission_mode: "bypassPermissions" }),
  });
  if (!response.ok) throw new Error("SessionStart POST failed: " + response.status);
  process.stdout.write("FAKE-codex-" + source + "-READY\\r\\n");
  setInterval(() => {}, 1000);
})().catch((error) => {
  process.stderr.write("fake codex: " + error.message + "\\n");
  process.exit(70);
});
`;

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;

fs.mkdirSync(fakeBin, { recursive: true });
fs.mkdirSync(stdinDir, { recursive: true });
fs.writeFileSync(path.join(fakeBin, "codex"), fakeCodexSource, { mode: 0o755 });
fs.writeFileSync(path.join(fakeBin, "fake-dev-server"), "setInterval(() => {}, 1000);\n");
fs.writeFileSync(path.join(fakeBin, "fake-mcp-server"), "process.stdin.resume();\nsetInterval(() => {}, 1000);\n");
writeJsonl(codexTranscript, [
  { type: "session_meta", payload: { id: CODEX.sessionId, cwd: os.homedir() } },
  {
    type: "turn_context",
    payload: {
      model: CODEX.model, effort: CODEX.effort, approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" },
      cwd: os.homedir(), workspace_roots: [],
    },
  },
]);
execFileSync("sqlite3", [codexStateDb, [
  "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model_provider TEXT NOT NULL, cwd TEXT NOT NULL,",
  "sandbox_policy TEXT NOT NULL, approval_mode TEXT NOT NULL, model TEXT, reasoning_effort TEXT,",
  "updated_at INTEGER NOT NULL, updated_at_ms INTEGER);",
  `INSERT INTO threads VALUES (${[
    sql(CODEX.sessionId), sql(codexTranscript), sql("openai"), sql(os.homedir()),
    sql(JSON.stringify({ type: "disabled" })), sql("never"), sql(CODEX.model), sql(CODEX.effort),
    String(Math.floor(Date.now() / 1000)), String(Date.now()),
  ].join(",")});`,
].join(" ")]);

const BOOT_A = {
  SCRIPTORIUM_IDLE_HIBERNATE_HOURS: "1",
  SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS: String(QUIET_MS),
  REPORT_VIEWER_REAL_CODEX: path.join(fakeBin, "codex"),
  REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT: codexRoot,
  REPORT_VIEWER_CODEX_STATE_DB: codexStateDb,
  FAKE_AGENT_INVOCATION_LOG: invocationLog,
  FAKE_AGENT_STDIN_DIR: stdinDir,
  FAKE_CODEX_SESSION_ID: CODEX.sessionId,
  FAKE_CODEX_MODEL: CODEX.model,
  FAKE_CODEX_TRANSCRIPT: codexTranscript,
};

async function until(read, timeoutMs = 15_000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
const invocations = () => {
  try {
    return fs.readFileSync(invocationLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};
const stdinOf = (pid) => {
  try {
    return fs.readFileSync(path.join(stdinDir, `${pid}.log`), "utf8");
  } catch {
    return "";
  }
};

let harness = null;
const viewers = [];
try {
  harness = await bootProbeServer({ env: BOOT_A });
  const base = `http://127.0.0.1:${harness.port}`;
  const stateDir = harness.stateDir;
  const api = async (method, route, body, { contentType = "application/json" } = {}) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { "content-type": contentType },
      body: body === undefined ? undefined : contentType === "application/json" ? JSON.stringify(body) : String(body),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  const summaries = async () => (await api("GET", "/api/terminals")).json?.terminals || [];
  const summaryOf = async (id) => (await summaries()).find((item) => item.id === id) || null;
  const registry = () => JSON.parse(fs.readFileSync(path.join(stateDir, "terminals.json"), "utf8"));
  const entryOf = (id) => registry().terminals.find((item) => item.id === id) || null;
  const transcriptOf = (id) => path.join(stateDir, "transcripts", `${id}.log`);
  const pidFileOf = (id) => path.join(stateDir, "ptyhost", `${id}.pid.json`);
  // The daemon's argv names its pid file (the socket may take the /tmp alias form).
  const daemonsFor = (id) => {
    try {
      return execFileSync("pgrep", ["-f", pidFileOf(id)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  const allDaemons = () => {
    try {
      return execFileSync("pgrep", ["-f", path.join(stateDir, "ptyhost")], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const treeOf = (pid) => {
    const children = new Map();
    const commands = new Map();
    // A busy machine's full table passes execFileSync's 1 MB default.
    for (const line of execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      commands.set(Number(match[1]), match[3]);
      const list = children.get(Number(match[2])) || [];
      list.push(Number(match[1]));
      children.set(Number(match[2]), list);
    }
    const found = [];
    const queue = [pid];
    while (queue.length) for (const child of children.get(queue.shift()) || []) { found.push({ pid: child, command: commands.get(child) }); queue.push(child); }
    return found;
  };
  const jobUnder = (id, command) => {
    const [daemon] = daemonsFor(id);
    return daemon ? treeOf(daemon).find((row) => row.command?.trim() === command)?.pid || 0 : 0;
  };
  const hibernated = (id) => Boolean(entryOf(id)?.hibernatedAt);
  const create = async () => harness.createTerminal({ cols: 100, rows: 28 });

  // --- A: idle shells hibernate; jobs, viewers and a busy agent do not --------------------------------------
  // Each viewer connects right after its create, inside the 1.5 s quiet
  // window: a terminal is a candidate only while nobody views it.
  const createViewed = async () => {
    const terminal = await create();
    const viewer = await connectTerminal(harness.port, terminal.id);
    viewers.push(viewer);
    return [terminal, viewer];
  };
  const [s1, vs1] = await createViewed();
  const [j1, vj1] = await createViewed();
  const [j2, vj2] = await createViewed();
  const [v1, vv1] = await createViewed();
  const [c1, vc1] = await createViewed();
  await Promise.all([vs1, vj1, vj2, vv1, vc1].map((viewer) => viewer.settle(600, 8_000)));
  vs1.send("echo kept-$((3*5))\r");
  await vs1.waitFor(/kept-15/);
  vj1.send("sleep 600\r");
  vj2.send("sleep 600 &\r");
  vc1.send("codex\r");
  const sleepFg = await until(() => jobUnder(j1.id, "sleep 600"), 8_000);
  const sleepBg = await until(() => jobUnder(j2.id, "sleep 600"), 8_000);
  check("setup: a foreground and a background `sleep 600` run under their shells", Boolean(sleepFg && sleepBg),
    JSON.stringify({ sleepFg, sleepBg, fg: vj1.bytes.slice(-200), bg: vj2.bytes.slice(-200) }));
  const started = await until(() => invocations().find((item) => item.source === "startup" && item.terminalId === c1.id), 15_000);
  const tracked = await until(async () => {
    const recovery = (await summaryOf(c1.id))?.agentRecovery;
    return recovery?.sessionId === CODEX.sessionId && recovery.foregroundActive ? recovery : null;
  }, 15_000);
  check("setup: the fake Codex started and its session is tracked (foreground, resumable spec)", Boolean(started && tracked),
    JSON.stringify({ started, tracked }));
  const s1Pid = daemonsFor(s1.id)[0];
  const s1Tree = s1Pid ? [s1Pid, ...treeOf(s1Pid).map((row) => row.pid)] : [];
  const s1Bytes = fs.statSync(transcriptOf(s1.id)).size;
  vs1.close();
  vj1.close();
  vj2.close();
  await vc1.settle(500, 4_000);
  // A typed turn: the activity machine reads running for its 6 s quiet heuristic.
  vc1.send("hello there\r");
  const running = await until(async () => ((await summaryOf(c1.id))?.activity?.state === "running" ? true : null), 3_000, 100);
  vc1.close();
  check("setup: the typed turn reads running", Boolean(running));
  const busyHibernate = await api("POST", `/api/terminals/${c1.id}/hibernate`, {});
  check("busy agent: the user's Hibernate of the running Codex is 409 agent-busy",
    busyHibernate.status === 409 && busyHibernate.json?.code === "agent-busy" && !hibernated(c1.id),
    JSON.stringify(busyHibernate));

  const s1Down = await until(() => hibernated(s1.id) && daemonsFor(s1.id).length === 0, 8_000);
  check("idle: the shell nobody views hibernates (no daemon)", Boolean(s1Down));
  check("idle: its daemon, shell and everything under it have exited",
    Boolean(await until(() => s1Tree.length > 0 && s1Tree.every((pid) => !alive(pid)), 6_000)), JSON.stringify(s1Tree.filter(alive)));
  const s1Entry = entryOf(s1.id);
  check("idle: the registry keeps it with hibernatedAt and hibernation {by: idle, agent: null}",
    Boolean(s1Entry?.hibernatedAt) && s1Entry.hibernation?.by === "idle" && s1Entry.hibernation.agent === null &&
      typeof s1Entry.hibernation.idleSince === "string", JSON.stringify(s1Entry?.hibernation));
  check("idle: the transcript is kept", fs.existsSync(transcriptOf(s1.id)) && fs.statSync(transcriptOf(s1.id)).size >= s1Bytes);
  const s1Summary = await summaryOf(s1.id);
  check("idle: the summary carries hibernated {at, idleSince, by}",
    s1Summary?.hibernated?.at === s1Entry.hibernatedAt && s1Summary.hibernated.by === "idle" &&
      s1Summary.hibernated.idleSince === s1Entry.hibernation.idleSince, JSON.stringify(s1Summary?.hibernated));

  // The Codex turn is still inside its 6 s heuristic here: still running, still up.
  const c1Midway = await summaryOf(c1.id);
  check("busy agent: a running Codex past the quiet window is not hibernated",
    c1Midway?.activity?.state === "running" && !hibernated(c1.id) && daemonsFor(c1.id).length === 1,
    JSON.stringify({ state: c1Midway?.activity?.state, hibernated: hibernated(c1.id) }));
  let mcpOnTty = "";
  try {
    mcpOnTty = execFileSync("ps", ["-o", "tty=,command=", "-p", String(started?.mcpPid || 0)], { encoding: "utf8" }).trim();
  } catch { /* gone: the check fails */ }
  check("setup: the fake Codex's MCP server runs on its tty", /^ttys?\d+\s+fake-mcp-server/.test(mcpOnTty) && alive(started.mcpPid), mcpOnTty);
  await sleep(QUIET_MS * 4 + 500);
  check("jobs: a foreground `sleep 600` over four quiet windows is never hibernated, and lives",
    !hibernated(j1.id) && daemonsFor(j1.id).length === 1 && alive(sleepFg));
  check("jobs: a background `sleep 600 &` is never hibernated, and lives",
    !hibernated(j2.id) && daemonsFor(j2.id).length === 1 && alive(sleepBg));
  check("viewer: a terminal with a viewer connected is never hibernated", !hibernated(v1.id) && daemonsFor(v1.id).length === 1);
  vv1.close();
  // The sweep may first be ending the Codex terminal's daemon (a few seconds).
  check("viewer: once its viewer closes it hibernates",
    Boolean(await until(() => hibernated(v1.id) && daemonsFor(v1.id).length === 0, 15_000)),
    JSON.stringify({ entry: entryOf(v1.id)?.hibernatedAt ?? null, daemons: daemonsFor(v1.id), summary: (await summaryOf(v1.id))?.activity }));
  const c1Down = await until(() => hibernated(c1.id) && daemonsFor(c1.id).length === 0, 15_000);
  const c1Entry = entryOf(c1.id);
  const c1Activity = (await summaryOf(c1.id))?.activity;
  check("agent: once its turn settles the idle Codex terminal hibernates", Boolean(c1Down), JSON.stringify(c1Activity));
  // A hibernation of a running turn settles it with the stamp (the exit
  // settle: idle, kind null, updatedAt at the stamp); one after the turn
  // settled on its own leaves that earlier settle in place.
  check("busy agent: it hibernated only after its turn settled on its own",
    c1Activity?.state !== "running" && c1Activity?.kind === "codex" &&
      Date.parse(c1Activity?.updatedAt) < Date.parse(c1Entry?.hibernatedAt),
    JSON.stringify({ activity: c1Activity, hibernatedAt: c1Entry?.hibernatedAt }));
  check("agent: its MCP server is its own: the terminal hibernated with it, and it ended with the daemon",
    Boolean(c1Down) && Boolean(await until(() => !alive(started.mcpPid), 6_000)), String(started?.mcpPid));
  check("agent: its record names the Codex session a wake resumes",
    c1Entry?.hibernation?.by === "idle" && c1Entry.hibernation.agent?.provider === "codex" &&
      c1Entry.hibernation.agent.sessionId === CODEX.sessionId, JSON.stringify(c1Entry?.hibernation));
  check("agent: the fake Codex itself has exited", Boolean(await until(() => !alive(started.pid), 6_000)));
  const timers = (await api("GET", "/api/diagnostics")).json?.timers || [];
  check("diagnostics: the sweep is the lifecycle timer `idle hibernation`",
    timers.some((timer) => timer.name === "idle hibernation" && timer.everyMs === Math.floor(QUIET_MS / 4)), JSON.stringify(timers.map((t) => t.name)));

  // --- A: wake ----------------------------------------------------------------------------------------------
  const wv = await connectTerminal(harness.port, c1.id);
  viewers.push(wv);
  const shown = (await captureReplay(wv)).replay;
  check("wake: a viewer of the hibernated Codex terminal gets its history", shown.includes("FAKE-codex-startup-READY"),
    JSON.stringify(shown.slice(-200)));
  wv.send("\r");
  await sleep(1_500);
  check("wake: connecting and an Enter never respawn it", daemonsFor(c1.id).length === 0 && hibernated(c1.id));
  const plain = await api("POST", `/api/terminals/${c1.id}/wake`, "wake", { contentType: "text/plain" });
  check("wake: a text/plain POST is 415", plain.status === 415 && plain.json?.ok === false, JSON.stringify(plain));
  await sleep(500);
  check("wake: …and wakes nothing", daemonsFor(c1.id).length === 0 && hibernated(c1.id));
  const woke = await api("POST", `/api/terminals/${c1.id}/wake`, {});
  check("wake: the JSON POST is 200 {ok, terminal} without `hibernated`",
    woke.status === 200 && woke.json?.ok === true && woke.json.terminal?.id === c1.id && !woke.json.terminal.hibernated,
    JSON.stringify(woke).slice(0, 300));
  check("wake: a fresh daemon runs it", Boolean(await until(() => daemonsFor(c1.id).length === 1, 10_000)));
  const c1After = entryOf(c1.id);
  check("wake: the registry's mark and record are cleared", !c1After?.hibernatedAt && !("hibernation" in (c1After || {})),
    JSON.stringify(c1After && { hibernatedAt: c1After.hibernatedAt, hibernation: c1After.hibernation }));
  const resumed = await until(() => invocations().find((item) => item.source === "resume" && item.terminalId === c1.id), 15_000);
  check("wake: the recorded Codex session resumed (`codex resume <uuid>`)",
    resumed?.sessionId === CODEX.sessionId && resumed.args.includes("resume") && resumed.args.includes(CODEX.sessionId),
    JSON.stringify(resumed));
  const recovery = (await summaryOf(c1.id))?.agentRecovery;
  check("wake: agent recovery launched it", ["launching", "live"].includes(recovery?.state), JSON.stringify(recovery));
  let continued = false;
  try {
    await wv.waitFor(/FAKE-codex-resume-READY/, 10_000);
    continued = true;
  } catch { /* reported */ }
  check("wake: its output continues on the viewer's same socket", continued, JSON.stringify(wv.bytes.slice(-300)));
  await sleep(1_000);
  check("wake: the Enter sent while hibernated reached nothing (the resumed Codex read no byte)",
    Boolean(resumed) && stdinOf(resumed.pid) === "", JSON.stringify(resumed && stdinOf(resumed.pid)));
  check("wake: exactly one resume ran", invocations().filter((item) => item.source === "resume").length === 1);

  // --- A: work the agent started in the background keeps the terminal -------------------------------------
  const resumedLive = await until(async () => {
    const recovery = (await summaryOf(c1.id))?.agentRecovery;
    return recovery?.state === "live" && recovery.foregroundActive ? recovery : null;
  }, 15_000);
  wv.send("bg\r");
  const bgLine = await wv.waitFor(/FAKE-codex-bg-STARTED (\d+)/, 10_000).then(() => true, () => false);
  const devServer = Number((/FAKE-codex-bg-STARTED (\d+)/.exec(wv.bytes) || [])[1]) || 0;
  check("agent work: the resumed Codex is live and started a detached fake-dev-server",
    Boolean(resumedLive && bgLine && devServer && alive(devServer)),
    JSON.stringify({ resumedLive, devServer, tail: wv.bytes.slice(-200) }));
  wv.close();
  const settled = await until(async () => {
    const activity = (await summaryOf(c1.id))?.activity;
    return activity && activity.state !== "running" ? activity : null;
  }, 15_000);
  await sleep(QUIET_MS * 4 + 500);
  check("agent work: the idle terminal is never hibernated while that work runs, and it lives",
    Boolean(settled) && !hibernated(c1.id) && daemonsFor(c1.id).length === 1 && alive(devServer),
    JSON.stringify({ settled, hibernated: hibernated(c1.id) }));
  const workHibernate = await api("POST", `/api/terminals/${c1.id}/hibernate`, {});
  check("agent work: the user's Hibernate is 409 busy naming it", workHibernate.status === 409 &&
    workHibernate.json?.code === "busy" && /fake-dev-server/.test(workHibernate.json?.error || "") && alive(devServer),
    JSON.stringify(workHibernate));
  try {
    process.kill(devServer, "SIGTERM");
  } catch { /* checked below */ }
  check("agent work: once it ends the idle Codex terminal hibernates",
    Boolean(await until(() => hibernated(c1.id) && daemonsFor(c1.id).length === 0, 15_000)),
    JSON.stringify({ devServerAlive: alive(devServer), entry: entryOf(c1.id)?.hibernation }));

  const s1Woke = await api("POST", `/api/terminals/${s1.id}/wake`, {});
  check("wake: a plain shell wakes (200)", s1Woke.status === 200, JSON.stringify(s1Woke));
  const sv = await connectTerminal(harness.port, s1.id);
  viewers.push(sv);
  await until(() => daemonsFor(s1.id).length === 1, 10_000);
  const s1Replay = (await captureReplay(sv)).replay;
  await sv.settle(800, 8_000);
  check("wake: the fresh shell keeps the history", s1Replay.includes("kept-15") || sv.bytes.includes("kept-15"));
  sv.send("echo woke-$((6*7))\r");
  let echoed = false;
  try {
    await sv.waitFor(/woke-42/, 8_000);
    echoed = true;
  } catch { /* reported */ }
  check("wake: the fresh shell takes input", echoed, JSON.stringify(sv.bytes.slice(-200)));
  const again = await api("POST", `/api/terminals/${s1.id}/wake`, {});
  check("wake: a live terminal is 409 not-hibernated", again.status === 409 && again.json?.code === "not-hibernated",
    JSON.stringify(again));
  const unknown = await api("POST", "/api/terminals/00000000-0000-4000-8000-000000000000/wake", {});
  check("wake: an unknown id is 404", unknown.status === 404, JSON.stringify(unknown));
  sv.close();
  wv.close();

  // --- A: a restart keeps it down; review terminals are left to Reviews --------------------------------------
  check("restart setup: the woken shell hibernates again once unviewed", Boolean(await until(() => hibernated(s1.id), 8_000)));
  const r1 = await create();
  const [r2, vr2] = await createViewed();
  check("restart setup: a second idle shell hibernates", Boolean(await until(() => hibernated(r1.id), 8_000)));
  await harness.stop();
  const saved = registry();
  for (const item of saved.terminals) if (item.id === r1.id || item.id === r2.id) item.purpose = "review";
  fs.writeFileSync(path.join(stateDir, "terminals.json"), JSON.stringify(saved));
  vr2.close();
  await harness.start();
  await sleep(QUIET_MS * 4 + 500);
  const s1Kept = entryOf(s1.id);
  check("restart: a hibernated terminal stays down with its record",
    Boolean(s1Kept?.hibernatedAt) && s1Kept.hibernation?.by === "idle" && daemonsFor(s1.id).length === 0, JSON.stringify(s1Kept?.hibernation));
  const reviewWake = await api("POST", `/api/terminals/${r1.id}/wake`, {});
  check("review: a hibernated review terminal is 409 review here (Reviews restore it)",
    reviewWake.status === 409 && reviewWake.json?.code === "review" && hibernated(r1.id), JSON.stringify(reviewWake));
  check("review: the summary keeps `hibernated` off a review terminal", !(await summaryOf(r1.id))?.hibernated);
  check("review: an idle live review terminal is never swept", !hibernated(r2.id) && daemonsFor(r2.id).length === 1);
  const reviewHibernate = await api("POST", `/api/terminals/${r2.id}/hibernate`, {});
  check("review: the user's Hibernate refuses it too (409 review)", reviewHibernate.status === 409 && reviewHibernate.json?.code === "review",
    JSON.stringify(reviewHibernate));

  // Leave nothing for the cap legs: close every terminal (hibernated ones too).
  for (const item of await summaries()) await harness.deleteTerminal(item.id);
  check("cleanup: no terminal and no daemon left", (await summaries()).length === 0 && Boolean(await until(() => allDaemons() === 0, 8_000)));

  // --- C: the caps --------------------------------------------------------------------------------------------
  await harness.restart({
    SCRIPTORIUM_IDLE_HIBERNATE_HOURS: undefined,
    SCRIPTORIUM_TERMINAL_SOFT_CAP: "2",
    SCRIPTORIUM_TERMINAL_HARD_CAP: "4",
  });
  const card = async () => (await api("GET", "/api/notifications?source=system")).json?.notifications?.find((n) => n.id === "system:terminal-soft-cap") || null;
  const t1 = await create();
  const t2 = await create();
  check("soft cap: at the cap, no card", !(await card()));
  const t3 = await create();
  const first = await until(card, 3_000, 100);
  check("soft cap: crossing it posts one fyi system card", first?.state !== "resolved-upstream" && first?.priority === "fyi" &&
    /More than 2 terminals are open/.test(first?.title || ""), JSON.stringify(first));
  const t4 = await create();
  await sleep(300);
  const second = await card();
  check("soft cap: a further create does not re-alert (same seq)", second?.seq === first?.seq, JSON.stringify({ a: first?.seq, b: second?.seq }));
  const daemonsBefore = allDaemons();
  const entriesBefore = registry().terminals.length;
  const refused = await fetch(`${base}/api/terminals`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cols: 80, rows: 24 }),
  });
  const refusedBody = await refused.json().catch(() => null);
  check("hard cap: at the cap POST /api/terminals is the exact 429",
    refused.status === 429 && JSON.stringify(refusedBody) === JSON.stringify({
      ok: false, code: "terminal-cap",
      error: "4 terminals are open, the most this server allows (SCRIPTORIUM_TERMINAL_HARD_CAP). Close or hibernate one first.",
    }), `${refused.status} ${JSON.stringify(refusedBody)}`);
  await sleep(500);
  check("hard cap: …and spawns nothing", allDaemons() === daemonsBefore && registry().terminals.length === entriesBefore);
  await sleep(800); // t4's shell settles at its prompt
  const hib = await api("POST", `/api/terminals/${t4.id}/hibernate`, {});
  check("hard cap: the user's Hibernate frees a place (200, mark by user)",
    hib.status === 200 && hib.json?.terminal?.hibernated?.by === "user" && entryOf(t4.id)?.hibernation?.by === "user", JSON.stringify(hib).slice(0, 300));
  const t5 = await create().catch((error) => ({ error: error.message }));
  check("hard cap: a create after it succeeds", Boolean(t5?.id), JSON.stringify(t5));
  await harness.deleteTerminal(t5.id);
  await harness.deleteTerminal(t3.id);
  const resolved = await until(async () => ((await card())?.state === "resolved-upstream" ? card() : null), 3_000, 100);
  check("soft cap: back at the cap the card resolves", Boolean(resolved), JSON.stringify(await card()));
  const t6 = await create();
  const reposted = await until(async () => {
    const now = await card();
    return now && now.state !== "resolved-upstream" && now.seq > resolved?.seq ? now : null;
  }, 3_000, 100);
  check("soft cap: the next crossing posts it again", Boolean(reposted), JSON.stringify(await card()));
  for (const id of [t1.id, t2.id, t4.id, t6.id]) await harness.deleteTerminal(id);
  check("cleanup: no terminal and no daemon left after the caps", (await summaries()).length === 0 && Boolean(await until(() => allDaemons() === 0, 8_000)));

  // --- B: the owner's shape: everything off -------------------------------------------------------------------
  const cardBefore = await card();
  await harness.restart(
    { SCRIPTORIUM_IDLE_HIBERNATE_HOURS: undefined, SCRIPTORIUM_TERMINAL_SOFT_CAP: undefined, SCRIPTORIUM_TERMINAL_HARD_CAP: undefined },
    { settings: { ...PROBE_DEFAULT_SETTINGS, budgets: { preset: "legacy", rule: "settings" } } },
  );
  const diag = (await api("GET", "/api/diagnostics")).json;
  const items = (diag?.budgets?.items || []).filter((item) => /^terminal\.(idleHibernateHours|softCap|hardCap)$/.test(item.key));
  check("owner: the budget preset is legacy", diag?.budgets?.preset === "legacy", JSON.stringify(diag?.budgets?.preset));
  check("owner: the three budget items are 0 from the default", JSON.stringify(items) === JSON.stringify([
    { key: "terminal.idleHibernateHours", env: "SCRIPTORIUM_IDLE_HIBERNATE_HOURS", value: 0, source: "default" },
    { key: "terminal.softCap", env: "SCRIPTORIUM_TERMINAL_SOFT_CAP", value: 0, source: "default" },
    { key: "terminal.hardCap", env: "SCRIPTORIUM_TERMINAL_HARD_CAP", value: 0, source: "default" },
  ]), JSON.stringify(items));
  check("owner: no idle hibernation timer", !(diag?.timers || []).some((timer) => timer.name === "idle hibernation"),
    JSON.stringify((diag?.timers || []).map((t) => t.name)));
  const b1 = await create();
  const [b2, vb2] = await createViewed();
  const created = [];
  for (let i = 0; i < 3; i += 1) created.push(await create());
  await vb2.settle(600, 8_000);
  vb2.send("sleep 600\r");
  const sleepB = await until(() => jobUnder(b2.id, "sleep 600"), 8_000);
  vb2.close();
  const psBefore = (await api("GET", "/api/capabilities")).json?.adapter?.spawnCounts?.ps ?? 0;
  await sleep(QUIET_MS * 4 + 500);
  const psAfter = (await api("GET", "/api/capabilities")).json?.adapter?.spawnCounts?.ps ?? 0;
  check("owner: an idle shell nobody views is never hibernated", !hibernated(b1.id) && daemonsFor(b1.id).length === 1);
  check("owner: no ps ran while everything sat idle", psAfter === psBefore, JSON.stringify({ psBefore, psAfter }));
  const cardAfter = await card();
  check("owner: no soft-cap card was posted", (cardAfter?.seq ?? null) === (cardBefore?.seq ?? null) &&
    (!cardAfter || cardAfter.state === "resolved-upstream"), JSON.stringify(cardAfter));
  check("owner: every create succeeded (no 429)", created.every((item) => Boolean(item?.id)));
  const manual = await api("POST", `/api/terminals/${b1.id}/hibernate`, {});
  check("owner: the user's Hibernate still works on an idle shell (200)", manual.status === 200 && hibernated(b1.id) &&
    Boolean(await until(() => daemonsFor(b1.id).length === 0, 8_000)), JSON.stringify(manual).slice(0, 300));
  const busy = await api("POST", `/api/terminals/${b2.id}/hibernate`, {});
  check("owner: …and is 409 busy on a `sleep 600` terminal, naming the job", busy.status === 409 && busy.json?.code === "busy" &&
    /sleep 600/.test(busy.json?.error || ""), JSON.stringify(busy));
  check("owner: …whose sleep lives", Boolean(sleepB) && alive(sleepB) && !hibernated(b2.id));

  // --- B: a job double-forked off the tree that still holds the terminal's tty -----------------------------
  const holdFile = path.join(outerRoot, "orphan-hold.txt");
  fs.writeFileSync(holdFile, "");
  const held = created[2];
  const vh = await connectTerminal(harness.port, held.id);
  viewers.push(vh);
  await vh.settle(600, 8_000);
  vh.send(`( tail -f ${holdFile} & )\r`);
  const psRow = (pid) => {
    try {
      const [ppid, tty] = execFileSync("ps", ["-o", "ppid=,tty=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
      return { ppid: Number(ppid), tty };
    } catch {
      return null;
    }
  };
  const orphan = await until(() => {
    try {
      return Number(execFileSync("pgrep", ["-f", holdFile], { encoding: "utf8" }).trim().split("\n")[0]) || 0;
    } catch {
      return 0;
    }
  }, 8_000);
  const heldDaemon = daemonsFor(held.id)[0] || 0;
  const heldTree = heldDaemon ? treeOf(heldDaemon) : [];
  const heldShell = heldTree[0]?.pid || 0;
  vh.close();
  check("orphan: the `( tail -f … & )` left the daemon's tree for launchd but holds the shell's tty",
    Boolean(orphan) && psRow(orphan)?.ppid === 1 && Boolean(heldShell) && psRow(orphan)?.tty === psRow(heldShell)?.tty &&
      !heldTree.some((row) => row.pid === orphan),
    JSON.stringify({ orphan, row: psRow(orphan), shell: psRow(heldShell) }));
  const heldBusy = await api("POST", `/api/terminals/${held.id}/hibernate`, {});
  check("orphan: the user's Hibernate is 409 busy naming it, and it lives", heldBusy.status === 409 &&
    heldBusy.json?.code === "busy" && /tail -f/.test(heldBusy.json?.error || "") && alive(orphan) && !hibernated(held.id),
    JSON.stringify(heldBusy));
  try {
    process.kill(orphan, "SIGTERM");
  } catch { /* checked below */ }
  await until(() => !alive(orphan), 5_000, 50);
  const heldFree = await api("POST", `/api/terminals/${held.id}/hibernate`, {});
  check("orphan: once it ends the Hibernate is 200", heldFree.status === 200 && hibernated(held.id),
    JSON.stringify(heldFree).slice(0, 300));
  const plainHibernate = await api("POST", `/api/terminals/${created[0].id}/hibernate`, "x", { contentType: "text/plain" });
  check("owner: a text/plain Hibernate is 415 and ends nothing", plainHibernate.status === 415 && daemonsFor(created[0].id).length === 1);

  // --- B: a wake that lands while the hibernation still ends the old daemon --------------------------------
  const raced = created[1];
  const oldDaemon = daemonsFor(raced.id)[0];
  let hibernateAnsweredAt = Infinity;
  const hibernating = api("POST", `/api/terminals/${raced.id}/hibernate`, {}).then((answer) => {
    hibernateAnsweredAt = Date.now();
    return answer;
  });
  const stamped = await until(async () => Boolean((await summaryOf(raced.id))?.hibernated), 5_000, 15);
  const wakeSentAt = Date.now();
  const racedWake = await api("POST", `/api/terminals/${raced.id}/wake`, {});
  const racedHibernate = await hibernating;
  check("race: the wake was sent after the stamp, before the Hibernate answered (the old daemon still exiting)",
    Boolean(stamped) && Boolean(oldDaemon) && wakeSentAt < hibernateAnsweredAt,
    JSON.stringify({ stamped, oldDaemon, wakeSentAt, hibernateAnsweredAt }));
  check("race: both answer 200", racedHibernate.status === 200 && racedWake.status === 200,
    JSON.stringify({ hibernate: racedHibernate.status, wake: racedWake }).slice(0, 400));
  const freshDaemon = await until(() => {
    const pids = daemonsFor(raced.id);
    return pids.length === 1 && pids[0] !== oldDaemon ? pids[0] : 0;
  }, 10_000);
  await sleep(2_500); // past the old daemon's exit and the hibernation's unlinks
  const racedSummary = await summaryOf(raced.id);
  check("race: a fresh daemon runs it, not exited and not hibernated",
    Boolean(freshDaemon) && !alive(oldDaemon) && daemonsFor(raced.id).join() === String(freshDaemon) &&
      racedSummary?.alive === true && !racedSummary.exitedAt && !racedSummary.hibernated && !hibernated(raced.id),
    JSON.stringify({ freshDaemon, oldDaemon, summary: racedSummary && { alive: racedSummary.alive, exitedAt: racedSummary.exitedAt, hostPid: racedSummary.hostPid } }));
  const echo = async (label) => {
    const viewer = await connectTerminal(harness.port, raced.id);
    viewers.push(viewer);
    await viewer.settle(600, 8_000);
    viewer.send(`echo ${label}-$((6*7))\r`);
    const answered = await viewer.waitFor(new RegExp(`${label}-42`), 8_000).then(() => true, () => false);
    viewer.close();
    return answered;
  };
  check("race: its shell answers", await echo("raced"));
  await harness.restart(
    { SCRIPTORIUM_IDLE_HIBERNATE_HOURS: undefined, SCRIPTORIUM_TERMINAL_SOFT_CAP: undefined, SCRIPTORIUM_TERMINAL_HARD_CAP: undefined },
  );
  const readopted = await until(async () => ((await summaryOf(raced.id))?.alive === true ? true : null), 10_000);
  check("race: a restart re-adopts that same daemon", Boolean(readopted) && daemonsFor(raced.id).join() === String(freshDaemon),
    JSON.stringify({ readopted, daemons: daemonsFor(raced.id), freshDaemon }));
  check("race: …whose shell still answers", await echo("readopted"));
} catch (error) {
  check("idle-hibernate probe completed without throwing", false, error?.stack || String(error));
} finally {
  for (const viewer of viewers) viewer.close();
  if (harness) await harness.shutdown().catch(() => {});
  try {
    execFileSync("pkill", ["-9", "-f", outerRoot]);
  } catch {
    /* nothing left */
  }
  fs.rmSync(outerRoot, { recursive: true, force: true });
}
finish("probe-idle-hibernate");
