// Regression probe for the hot-lane RESTART recovery (FIX A):
//   An agent turn that finishes while the server is mid-restart loses its
//   Stop/notify/Notification POST (connection-refused). The ONLY birth path for a
//   hot completion/waiting loop is that live signal, and restore downgrades a
//   mid-turn running/waiting to idle — so without recovery the wake is lost forever.
//   rv-signal-post journals before HTTP and keeps any unacknowledged signal; the
//   server drains it at boot or redelivers it through the live endpoint.
//
// Covers: the generated helper is valid shell and the outcome shims route through it;
// rv-signal-post retains failed/reset delivery but not an acknowledged one; boot replay creates
// the right hot loop per outcome; running/child/foreign/stale/TTL entries are dropped
// without surfacing; the replay is idempotent across a second restart; and it fires no
// OS push (REPORT_VIEWER_NOTIF_OS=0 log stays empty — boot-silent).
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, connectTerminal, freePort, sleep, check, finish, tmpDir } from "./probe-lib.mjs";

const osLogDir = tmpDir("spool-oslog", { reap: true });
const osLogPath = path.join(osLogDir, "os-fire.log");
const binDir = tmpDir("spool-bin", { reap: true });
// rv-signal-post's standalone spool for the section-2 unit checks. Created up
// here and removed in the finally with the other temp dirs: it used to be
// removed only at the end of the try, so every crashed run leaked one (64 of
// them in $TMPDIR on 2026-10-05).
const unitSpool = tmpDir("spool-unit", { reap: true });
const fakeAgentDir = tmpDir("spool-agent", { reap: true });
const fakeClaude = path.join(fakeAgentDir, "claude");
fsSync.writeFileSync(
  fakeClaude,
  [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    `const fixtureRoot = ${JSON.stringify(fakeAgentDir)};`,
    'const mode = process.argv.slice(2).find((arg) =>',
    '  ["idle", "working", "busy", "unavailable", "launched", "holding", "shell"].includes(arg),',
    ') || "default";',
    'fs.writeFileSync(path.join(fixtureRoot, `${mode}.pid`), String(process.pid));',
    'if (mode === "default") {',
    '  process.stdout.write("BOOT-RECONCILE-CLAUDE\\n");',
    '} else {',
    '  process.stdout.write(`\\x1b[2J\\x1b[HBOOT-STRICT-${mode}`);',
    '  if (mode === "busy") {',
    '    process.stdout.write("\\x1b[23;1H\\x1b[2K✻ Thinking… (2s)");',
    '  } else if (mode !== "unavailable") {',
    '    process.stdout.write(',
    '      "\\x1b[22;1H\\x1b[2KOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left\\n" +',
    '      "\\x1b[2K⏵⏵ bypass permissions on (shift+tab to cycle)",',
    '    );',
    '  }',
    '}',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    '  if (chunk.includes("EXIT-DURING-BOOT")) {',
    "    setTimeout(() => process.exit(0), 1500);",
    "  }",
    "});",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
const claudeTranscriptRoot = tmpDir("spool-claude", { reap: true });
const claudeConfig = path.join(claudeTranscriptRoot, "config");
fsSync.mkdirSync(path.join(claudeConfig, "sessions"), { recursive: true });
const CLAUDE_SESSION_ID = "76543210-4321-4321-8321-cba987654321";
const taskNotification = (id, status) =>
  `<task-notification><task-id>${id}</task-id>` +
  `<tool-use-id>toolu_${id}</tool-use-id>` +
  `<output-file>/tmp/claude/${CLAUDE_SESSION_ID}/tasks/${id}.output</output-file>` +
  `<status>${status}</status><summary>${id} ${status}</summary>` +
  `</task-notification>`;
const claudeProjectDir = path.join(claudeTranscriptRoot, "fixture");
const claudeTranscript = path.join(
  claudeProjectDir,
  `${CLAUDE_SESSION_ID}.jsonl`,
);
fsSync.mkdirSync(claudeProjectDir, { recursive: true });
fsSync.writeFileSync(
  claudeTranscript,
  [
    JSON.stringify({
      type: "permission-mode",
      permissionMode: "bypassPermissions",
      sessionId: CLAUDE_SESSION_ID,
    }),
    JSON.stringify({
      type: "assistant",
      effort: "xhigh",
      message: { model: "claude-opus-4-8" },
      sessionId: CLAUDE_SESSION_ID,
    }),
  ].join("\n") + "\n",
);

const createClaudeTranscript = (
  sessionId,
  taskId,
  { includeTerminalEvidence = true } = {},
) => {
  const transcript = path.join(claudeProjectDir, `${sessionId}.jsonl`);
  const records = [
    {
      type: "permission-mode",
      permissionMode: "bypassPermissions",
      sessionId,
    },
    {
      type: "assistant",
      effort: "xhigh",
      message: { model: "claude-opus-4-8" },
      sessionId,
    },
  ];
  if (includeTerminalEvidence) {
    records.push({
      type: "queue-operation",
      operation: "enqueue",
      sessionId,
      content:
        `<task-notification><task-id>${taskId}</task-id>` +
        `<tool-use-id>toolu_${taskId}</tool-use-id>` +
        `<output-file>/tmp/claude/${sessionId}/tasks/${taskId}.output</output-file>` +
        `<status>completed</status><summary>${taskId} completed</summary>` +
        `</task-notification>`,
    });
  }
  fsSync.writeFileSync(
    transcript,
    records.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  return transcript;
};

const writeClaudePidMap = (
  mode,
  status,
  sessionId,
  statusUpdatedAt = Date.now(),
) => {
  const pid = Number(
    fsSync.readFileSync(path.join(fakeAgentDir, `${mode}.pid`), "utf8"),
  );
  const localStart = execFileSync(
    "ps",
    ["-p", String(pid), "-o", "lstart="],
    { encoding: "utf8" },
  ).trim();
  const processStartedAt = Date.parse(localStart);
  const procStart = new Date(processStartedAt)
    .toUTCString()
    .replace(/ GMT$/, "");
  fsSync.writeFileSync(
    path.join(claudeConfig, "sessions", `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      cwd: os.homedir(),
      startedAt: processStartedAt + 10,
      procStart,
      status,
      updatedAt: statusUpdatedAt,
      statusUpdatedAt,
    }),
  );
  return pid;
};

const shOk = (file) =>
  new Promise((resolve) => {
    const p = spawn("sh", ["-n", file], { stdio: "ignore" });
    p.on("exit", (code) => resolve(code === 0));
    p.on("error", () => resolve(false));
  });

// Run the generated rv-signal-post helper directly, as a hook would.
const runSignalPost = (url, body, spoolDir) =>
  new Promise((resolve) => {
    const p = spawn(path.join(binDir, "rv-signal-post"), [url], {
      env: { ...process.env, REPORT_VIEWER_SIGNAL_SPOOL_DIR: spoolDir },
      stdio: ["pipe", "ignore", "ignore"],
    });
    p.on("exit", (code) => resolve(code));
    p.on("error", () => resolve(-1));
    p.stdin.end(body || "");
  });

const listTasks = async (port) => (await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json()).tasks || [];
const hotById = (tasks, id) => tasks.find((t) => t.id === `hot:${id}`);
const spoolFiles = (dir) => {
  try {
    return fsSync
      .readdirSync(dir)
      .filter((n) => n.endsWith(".spool") || n.endsWith(".pending"));
  } catch {
    return [];
  }
};

// The helper's in-flight grace for a `.pending` record, shortened for the probe.
const PENDING_GRACE_MS = 3000;
const h = await bootProbeServer({
  env: {
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1", // exposes /api/tasks/_test/hot-floor
    REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0", // no coalesce hold: the floor guard under test is the WATERMARK, not the debounce
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_NOTIF_TEST: "1", // exposes /api/notifications/_test/agent-activity
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_NOTIF_OS_LOG: osLogPath,
    REPORT_VIEWER_BIN_DIR_OVERRIDE: binDir,
    REPORT_VIEWER_REAL_CLAUDE: fakeClaude,
    REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: claudeTranscriptRoot,
    CLAUDE_CONFIG_DIR: claudeConfig,
    REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS: "250",
    REPORT_VIEWER_SIGNAL_SPOOL_PENDING_GRACE_MS: String(PENDING_GRACE_MS),
  },
});

try {
  const spoolDir = path.join(h.stateDir, "signal-spool");
  const writeSpool = (name, url, body) => {
    fsSync.mkdirSync(spoolDir, { recursive: true });
    const f = path.join(spoolDir, `${name}.spool`);
    fsSync.writeFileSync(f, `${url}\n${body || ""}`);
    return f;
  };
  const sigUrl = (id, type, invocation) =>
    `http://127.0.0.1:${h.port}/api/terminals/${id}/signal?type=${type}` +
    (invocation ? `&invocation=${invocation}` : "");
  const registryTerminal = (id) =>
    JSON.parse(
      fsSync.readFileSync(path.join(h.stateDir, "terminals.json"), "utf8"),
    ).terminals?.find((entry) => entry.id === id);
  const historyTask = (id) => {
    try {
      return JSON.parse(
        fsSync.readFileSync(
          path.join(h.stateDir, "tasks-history.json"),
          "utf8",
        ),
      ).history?.find((entry) => entry.id === `hot:${id}`);
    } catch {
      return null;
    }
  };
  const postTaskTest = (route, body) =>
    fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {}),
    });

  // A restart's agent-state barrier is ASYNCHRONOUS. restoreTerminalSessions
  // starts ONE process-table scan (`ps` over every process on the machine)
  // and every session restored by that boot shares its promise. Until it
  // settles, /signal answers a deliberate retryable 503 "Terminal is still
  // restoring." and boot replay holds every WAL. Its duration belongs to the
  // host, not the probe. The slow part is the `tty=` column of PS_TREE_ARGS:
  // with ~1,050 processes on this machine, `ps -axo pid=,ppid=,pgid=,tpgid=,
  // tty=,command=` took 0.18-0.26s against 0.04s without `tty=`, and the
  // in-server barrier ~350-400ms unloaded (2026-10-05). The old fixed 300/400ms
  // sleeps after a restart therefore lost the race on every run. The live hook
  // then got the 503 instead of reaching its crash seam, the seam server
  // survived, the next start() was answered by that survivor, and the run
  // cascaded into ECONNREFUSED. Wait for the barrier itself (the same probe
  // the Reviews isolation probe uses). An unknown signal type on an agent-less
  // restored shell has no side effect on either side of the barrier; any other
  // answer throws, so this wait can never mutate the state under test.
  //
  // "Settled" is also a boot-replay fence. The barrier promise's own
  // `.finally` (which clears the field this route reads, then resumes any
  // persisted pending confirmation) was registered at restore, before boot
  // replay awaited the same promise, and the whole reaction chain runs in one
  // microtask checkpoint, before the event loop serves another request. So
  // once /signal reports the barrier settled, every replay continuation that
  // was waiting on it has already run up to its next await.
  const bootReconciled = async (terminalId, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await fetch(sigUrl(terminalId, "probe-boot-barrier"), {
        method: "POST",
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 503 && body.error === "Agent state is unavailable.") {
        return;
      }
      if (!(res.status === 503 && body.error === "Terminal is still restoring.")) {
        throw new Error(
          `boot barrier probe on ${terminalId}: unexpected ${res.status} ${JSON.stringify(body)}`,
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`boot barrier on ${terminalId} still pending after ${timeoutMs}ms`);
      }
      await sleep(50);
    }
  };
  // Poll a condition with a deadline (an upper bound only — green runs return
  // as soon as it holds). Returns the wait in ms so a check's detail records
  // how long the outcome took: no design text pins a boot-replay latency, but
  // a regression of several seconds should still be visible in the output.
  const until = async (predicate, timeoutMs = 10_000) => {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    for (;;) {
      if (await predicate()) return Date.now() - startedAt;
      if (Date.now() > deadline) return Date.now() - startedAt;
      await sleep(50);
    }
  };
  // The fixed reads these waits replaced came 300-400ms after start(). On a
  // host whose barrier settles sooner (~175ms with a fast `ps`), a NEGATIVE
  // check could now read earlier than it used to. Keep the old delay as a
  // floor under such reads, so they never observe less of the boot than before
  // on any host. This is a minimum observation window, not a race fix: the
  // condition wait beside it is what orders the read.
  const atLeast = (floorMs, wait) =>
    Promise.all([wait, sleep(floorMs)]).then(([result]) => result);
  const exitOf = (proc) =>
    proc.exitCode !== null || proc.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => proc.once("exit", resolve));
  // A crash seam must END the server that armed it. Every seam dies by
  // `process.kill(process.pid, "SIGKILL")` (the signal route's before-commit,
  // after-semantic and after-commit seams, boot replay's afterTaskPersist, and
  // the hot-floor/sleep-terminal crashAfterTaskPersist), so "fired" means
  // exactly a SIGKILL death, sampled before this helper's own SIGKILL below.
  // Any other exit (an uncaught exception, exit 1) is NOT the seam. Then make
  // sure that server is gone either way: a seam that did not fire is a failed
  // check, never a survivor that answers the next start() while still
  // carrying the seam env.
  const settleCrashSeam = async (proc, timeoutMs = 10_000) => {
    if (!proc) return false;
    await Promise.race([exitOf(proc), sleep(timeoutMs)]);
    const fired = proc.signalCode === "SIGKILL";
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = exitOf(proc);
      proc.kill("SIGKILL");
      await exited;
    }
    if (h.proc === proc) h.proc = null;
    return fired;
  };
  // probe-lib's kill9() resolves once the server is reaped, and start() accepts
  // only its own child's listen line (2026-10-05), so the fresh boot can never
  // be answered by, or race, the dying server.
  const kill9AndStart = async (extraEnv) => {
    await h.kill9();
    await h.start(extraEnv);
  };

  // ---- 1) generated helper + shims -----------------------------------------
  const rvPost = path.join(binDir, "rv-signal-post");
  check("rv-signal-post generated", fsSync.existsSync(rvPost));
  check("rv-signal-post is valid shell", await shOk(rvPost));
  check(
    "rv-signal-post sends its stable WAL identity on the first delivery",
    fsSync
      .readFileSync(rvPost, "utf8")
      .includes("x-report-viewer-signal-spool: $spool_key"),
  );
  for (const shim of ["agent-stop", "codex-stop", "claude-notification", "agent-signal", "rv-cursor-stop", "rv-cursor-submit"]) {
    const p = path.join(binDir, shim);
    const src = fsSync.existsSync(p) ? fsSync.readFileSync(p, "utf8") : "";
    check(`${shim} is valid shell`, await shOk(p));
    check(`${shim} routes through rv-signal-post`, src.includes("rv-signal-post"));
    if (shim === "agent-signal") {
      check(
        "legacy explicit running signal uses the write-ahead helper",
        src.includes('if [ "${1:-done}" = "running" ]') &&
          src.includes('url="$REPORT_VIEWER_SIGNAL_URL?type=running"'),
      );
    }
  }

  // ---- 2) rv-signal-post write-ahead journal -------------------------------
  const deadPort = await freePort(); // nothing will listen here → curl exit 7
  const rcDead = await runSignalPost(
    `http://127.0.0.1:${deadPort}/api/terminals/x/signal?type=stop`,
    '{"hook_event_name":"Stop"}',
    unitSpool,
  );
  check("rv-signal-post exits 0 even when refused", rcDead === 0);
  const spooled = spoolFiles(unitSpool);
  check("connection-refused signal is spooled", spooled.length === 1);
  if (spooled.length === 1) {
    const raw = fsSync.readFileSync(path.join(unitSpool, spooled[0]), "utf8");
    const [line1, ...rest] = raw.split("\n");
    check("spool line 1 is the url", line1.includes("/api/terminals/x/signal?type=stop"));
    check("spool body preserved", rest.join("\n") === '{"hook_event_name":"Stop"}');
  }
  // The API token header (phase 2 increment 2.13): rv-signal-post passes a
  // header file to curl as -H @<file>: SCRIPTORIUM_API_TOKEN_HEADER, else
  // api-token.header beside its spool dir; with no file it sends none and the
  // signal is still delivered. A capture server answers 200 (so nothing spools).
  {
    const seen = [];
    const capture = http.createServer((req, res) => {
      seen.push(req.headers["x-scriptorium-token"] ?? null);
      req.resume();
      req.on("end", () => res.end("{}"));
    });
    const capturePort = await freePort();
    await new Promise((resolve) => capture.listen(capturePort, "127.0.0.1", resolve));
    const hdrState = tmpDir("spool-hdr", { reap: true });
    const hdrSpool = path.join(hdrState, "signal-spool");
    try {
      fsSync.writeFileSync(path.join(hdrState, "api-token.header"), `x-scriptorium-token: ${"b".repeat(64)}\n`);
      const own = path.join(hdrState, "own.header");
      fsSync.writeFileSync(own, `x-scriptorium-token: ${"c".repeat(64)}\n`);
      const post = (env) =>
        new Promise((resolve) => {
          const p = spawn(path.join(binDir, "rv-signal-post"), [`http://127.0.0.1:${capturePort}/api/terminals/x/signal?type=stop`], {
            env: { ...process.env, SCRIPTORIUM_API_TOKEN_HEADER: "", REPORT_VIEWER_SIGNAL_SPOOL_DIR: hdrSpool, ...env },
            stdio: ["pipe", "ignore", "ignore"],
          });
          p.on("exit", resolve);
          p.on("error", () => resolve(-1));
          p.stdin.end('{"hook_event_name":"Stop"}');
        });
      await post({});
      await post({ SCRIPTORIUM_API_TOKEN_HEADER: own });
      fsSync.rmSync(path.join(hdrState, "api-token.header"));
      await post({});
      check(
        "rv-signal-post sends the API token header (beside its spool dir; its own variable first; none without a file, still delivered)",
        JSON.stringify(seen) === JSON.stringify(["b".repeat(64), "c".repeat(64), null]) && spoolFiles(hdrSpool).length === 0,
        JSON.stringify({ seen: seen.map((v) => v && v[0]), spooled: spoolFiles(hdrSpool) }),
      );
    } finally {
      capture.close();
      fsSync.rmSync(hdrState, { recursive: true, force: true });
    }
  }
  // claude-session-event journals UserPromptSubmit (as claude-submit) and
  // StopFailure (as claude-stop-failure), each with the invocation token,
  // through the same helper, and stays silent with exit 0 when the delivery is
  // refused. Any other event never reaches the signal route. The managed-runner
  // forward is blanked: this shell may itself run inside one.
  const sessionEvent = path.join(binDir, "claude-session-event");
  check("claude-session-event is valid shell", await shOk(sessionEvent));
  const sessionEventSpool = path.join(unitSpool, "claude-session-event");
  const runSessionEvent = (event, body) =>
    execFileSync(sessionEvent, [event], {
      input: body,
      env: {
        ...process.env,
        REPORT_VIEWER_SIGNAL_URL: `http://127.0.0.1:${deadPort}/api/terminals/x/signal`,
        REPORT_VIEWER_AGENT_INVOCATION_TOKEN: "probe-invocation",
        REPORT_VIEWER_SIGNAL_SPOOL_DIR: sessionEventSpool,
        REPORT_VIEWER_CLAUDE_SESSION_SOCKET: "",
        REPORT_VIEWER_CLAUDE_SESSION_HOOK: "",
      },
      encoding: "utf8",
    });
  const promptBody = '{"hook_event_name":"UserPromptSubmit","prompt":"hi"}';
  const promptStdout = runSessionEvent("UserPromptSubmit", promptBody);
  const promptRecords = spoolFiles(sessionEventSpool);
  const promptRecord = promptRecords.length === 1
    ? fsSync.readFileSync(path.join(sessionEventSpool, promptRecords[0]), "utf8").split("\n")
    : [];
  check(
    "claude-session-event journals a refused UserPromptSubmit as claude-submit, silently",
    promptStdout === "" &&
      promptRecords.length === 1 &&
      promptRecord[0]?.endsWith("/signal?type=claude-submit&invocation=probe-invocation") &&
      promptRecord.slice(1).join("\n") === promptBody,
    JSON.stringify({ promptStdout, promptRecords, promptRecord }),
  );
  fsSync.rmSync(sessionEventSpool, { recursive: true, force: true });
  const stopFailureBody =
    '{"hook_event_name":"StopFailure","error":"server_error","last_assistant_message":"API Error: Your computer went to sleep mid-response."}';
  const stopFailureStdout = runSessionEvent("StopFailure", stopFailureBody);
  const stopFailureRecords = spoolFiles(sessionEventSpool);
  const stopFailureRecord = stopFailureRecords.length === 1
    ? fsSync.readFileSync(path.join(sessionEventSpool, stopFailureRecords[0]), "utf8").split("\n")
    : [];
  check(
    "claude-session-event journals a refused StopFailure as claude-stop-failure, silently",
    stopFailureStdout === "" &&
      stopFailureRecords.length === 1 &&
      stopFailureRecord[0]?.endsWith("/signal?type=claude-stop-failure&invocation=probe-invocation") &&
      stopFailureRecord.slice(1).join("\n") === stopFailureBody,
    JSON.stringify({ stopFailureStdout, stopFailureRecords, stopFailureRecord }),
  );
  fsSync.rmSync(sessionEventSpool, { recursive: true, force: true });
  const sessionStartStdout = runSessionEvent("SessionStart", '{"hook_event_name":"SessionStart"}');
  check(
    "claude-session-event never posts another event to the signal route",
    sessionStartStdout === "" && spoolFiles(sessionEventSpool).length === 0,
    JSON.stringify({ sessionStartStdout, files: spoolFiles(sessionEventSpool) }),
  );
  // A live endpoint accepts it → nothing spooled.
  const liveTerm = await h.createTerminal();
  // Let the fresh shell's initial precmd marker land before installing the
  // synthetic agent. Otherwise that older marker can race the test-only arm,
  // correctly prove the synthetic provider absent, and make /signal return a
  // retryable 503 (which the helper must journal).
  const liveViewer = await connectTerminal(h.port, liveTerm.id);
  await liveViewer.settle(300, 5000);
  liveViewer.close();
  await sleep(100);
  const liveArmRes = await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: liveTerm.id, kind: "claude" }),
  });
  const liveSpoolBefore = spoolFiles(spoolDir);
  await runSignalPost(sigUrl(liveTerm.id, "running"), "", spoolDir);
  check(
    "delivered signal is NOT spooled",
    JSON.stringify(spoolFiles(spoolDir)) === JSON.stringify(liveSpoolBefore),
    JSON.stringify({
      armStatus: liveArmRes.status,
      terminal: registryTerminal(liveTerm.id),
      files: spoolFiles(spoolDir),
      logs: h.logs(),
    }),
  );

  // Accept the TCP/HTTP request, then kill the server before it mutates pending,
  // activity, tasks, or the registry. curl reports an ambiguous reset (52/56),
  // not connection-refused; the PRE-written journal must survive and recover.
  const precommitTerm = await h.createTerminal();
  await h.restart({ REPORT_VIEWER_TEST_CRASH_SIGNAL_BEFORE_COMMIT: "1" });
  const crashingServer = h.proc;
  const resetRc = await runSignalPost(
    sigUrl(precommitTerm.id, "done"),
    JSON.stringify({ _report_viewer_test_crash_before_commit: true }),
    spoolDir,
  );
  const precommitSeamFired = await settleCrashSeam(crashingServer);
  check(
    "write-ahead helper survives an accepted-then-reset delivery",
    resetRc === 0 &&
      precommitSeamFired &&
      spoolFiles(spoolDir).length === 1,
    JSON.stringify({
      resetRc,
      exitCode: crashingServer?.exitCode,
      signalCode: crashingServer?.signalCode,
      files: spoolFiles(spoolDir),
    }),
  );
  // The helper's journal key is the record's file stem; the replayed task must
  // carry exactly this identity.
  const precommitWalKey = spoolFiles(spoolDir)[0]?.replace(
    /\.(?:pending|spool)$/,
    "",
  );
  await h.start();
  // Boot replay holds this WAL behind the restore barrier (a process-table
  // scan of host-dependent length), then commits the task before it unlinks
  // the record. Wait for that last step instead of a fixed sleep.
  let precommitTasks = [];
  const precommitReplayMs = await until(async () => {
    precommitTasks = await listTasks(h.port);
    return (
      hotById(precommitTasks, precommitTerm.id) &&
      spoolFiles(spoolDir).length === 0
    );
  });
  // Tasks are keyed by terminal, so counting `hot:<id>` rows can never see a
  // second one. "Exactly one" is pinned where a double replay WOULD show: the
  // task came from this WAL, and its log holds one birth and no re-fire (a
  // second replay of the record under a newer episode token re-fires the open
  // loop in place and logs "hot-refire"; an identical or older one is a store
  // no-op by design).
  const precommitTask = hotById(precommitTasks, precommitTerm.id);
  const precommitHotEvents = (precommitTask?.log || [])
    .map((entry) => entry.event)
    .filter((event) => /^hot-(?:open|refire|quiet)$/.test(event));
  check(
    "accepted-before-commit crash replays exactly one hot completion",
    precommitTask?.hotType === "completion" &&
      typeof precommitWalKey === "string" &&
      precommitTask?.hotSignalKey === precommitWalKey &&
      JSON.stringify(precommitHotEvents) === JSON.stringify(["hot-open"]) &&
      spoolFiles(spoolDir).length === 0,
    JSON.stringify({
      replayMs: precommitReplayMs,
      walKey: precommitWalKey,
      hotEvents: precommitHotEvents,
      task: precommitTask,
      files: spoolFiles(spoolDir),
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${precommitTerm.id}` }),
  });

  // The inverse ambiguous window matters too: the Stop's pending confirmation
  // is durable, then the server dies before curl sees 2xx. On reboot the WAL
  // must recognize that durable pending instead of bypassing its footer fence.
  const postcommitTerm = await h.createTerminal();
  await h.restart({ REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_COMMIT: "1" });
  // The terminal was restored, so let its ordinary process-table reconcile
  // settle before the test-only arm creates the synthetic live agent (and
  // before the Stop, which the barrier would otherwise answer with a 503).
  await bootReconciled(postcommitTerm.id);
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: postcommitTerm.id, kind: "codex" }),
  });
  const postcommitServer = h.proc;
  const postcommitRc = await runSignalPost(
    sigUrl(postcommitTerm.id, "codex-stop"),
    JSON.stringify({
      hook_event_name: "Stop",
      turn_id: "write-ahead-postcommit",
      last_assistant_message: "Finished and verified.",
      _report_viewer_test_crash_after_commit: true,
    }),
    spoolDir,
  );
  const postcommitSeamFired = await settleCrashSeam(postcommitServer);
  const postcommitRegistry = JSON.parse(
    fsSync.readFileSync(path.join(h.stateDir, "terminals.json"), "utf8"),
  ).terminals?.find((entry) => entry.id === postcommitTerm.id);
  const [postcommitWalName] = spoolFiles(spoolDir);
  if (postcommitWalName && Number.isFinite(postcommitRegistry?.agentDonePendingAt)) {
    const fractionalSeconds =
      (postcommitRegistry.agentDonePendingAt + 0.75) / 1000;
    fsSync.utimesSync(
      path.join(spoolDir, postcommitWalName),
      fractionalSeconds,
      fractionalSeconds,
    );
  }
  const postcommitWalMtime = postcommitWalName
    ? fsSync.statSync(path.join(spoolDir, postcommitWalName)).mtimeMs
    : Number.NaN;
  check(
    "ambiguity fixture pins a fractional WAL mtime in the pending millisecond",
    Math.floor(postcommitWalMtime) === postcommitRegistry?.agentDonePendingAt &&
      postcommitWalMtime > postcommitRegistry.agentDonePendingAt,
    JSON.stringify({
      pendingAt: postcommitRegistry?.agentDonePendingAt,
      mtimeMs: postcommitWalMtime,
    }),
  );
  check(
    "write-ahead record survives a commit-then-reset response",
    postcommitRc === 0 &&
      postcommitSeamFired &&
      Number.isFinite(postcommitRegistry?.agentDonePendingAt) &&
      spoolFiles(spoolDir).length === 1,
    JSON.stringify({ postcommitRegistry, files: spoolFiles(spoolDir) }),
  );
  await h.start();
  // Two boot paths settle this episode after the restore barrier: the durable
  // pending confirmation births the task, and the WAL replay recognizes it and
  // unlinks the record. Wait for both rather than only the first to land.
  let postcommitTasks = [];
  const postcommitReplayMs = await until(async () => {
    postcommitTasks = await listTasks(h.port);
    return (
      hotById(postcommitTasks, postcommitTerm.id) &&
      spoolFiles(spoolDir).length === 0
    );
  });
  check(
    "commit-before-ACK replay preserves one pending confirmation and one completion",
    hotById(postcommitTasks, postcommitTerm.id)?.hotType === "completion" &&
      hotById(postcommitTasks, postcommitTerm.id)?.hotEpisodeTs ===
        postcommitRegistry?.agentDonePendingEpisodeTs &&
      hotById(postcommitTasks, postcommitTerm.id)?.hotSignalKey ===
        postcommitRegistry?.agentDonePendingSpoolKey &&
      postcommitTasks.filter((task) => task.id === `hot:${postcommitTerm.id}`).length === 1 &&
      spoolFiles(spoolDir).length === 0,
    JSON.stringify({ replayMs: postcommitReplayMs, tasks: postcommitTasks }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${postcommitTerm.id}` }),
  });

  // If the helper itself dies after the prewrite but before curl can rename the
  // record, boot sees a young `.pending`. It must wait past the in-flight grace,
  // then retain DOWN-WINDOW store recovery semantics (the provider may be gone).
  const orphanPendingTerm = await h.createTerminal();
  await h.stop();
  const orphanPendingFile = path.join(spoolDir, "orphan-helper.pending");
  fsSync.writeFileSync(
    orphanPendingFile,
    `${sigUrl(orphanPendingTerm.id, "done")}\n`,
  );
  const orphanPendingMtime = fsSync.statSync(orphanPendingFile).mtimeMs;
  await h.start();
  // Read only after the boot pass has had its chance to act on this record. A
  // grace-respecting pass skips the young `.pending` synchronously in the
  // listen callback. A pass that ignored the grace would instead hold it
  // behind the restore barrier and recover it the moment the barrier settles,
  // so a read before the barrier proves nothing (it passed against exactly
  // that regression, 2026-10-05). Past the barrier (see bootReconciled) the
  // record is still well inside its 3s grace, so it must still be on disk with
  // no task. The old 300ms read stays as a floor.
  await atLeast(300, bootReconciled(orphanPendingTerm.id));
  const orphanYoungAgeMs = Date.now() - orphanPendingMtime;
  check(
    "young pre-boot pending record waits for the helper in-flight grace",
    fsSync.existsSync(orphanPendingFile) &&
      !hotById(await listTasks(h.port), orphanPendingTerm.id),
    JSON.stringify({ ageMs: orphanYoungAgeMs, files: spoolFiles(spoolDir) }),
  );
  // Poll for the recovery instead of sleeping past the grace, and pin WHEN it
  // happened from the store's own birth record: the task's "hot-open" log time
  // must not precede the record's mtime plus the grace. The replay judges the
  // age against that same mtime with the same clock, so this bound is exact
  // and catches any early recovery, including one that lands after the young
  // check above (the old fixed 3.1s sleep could not).
  let orphanPendingTasks = [];
  const orphanRecoveryWaitMs = await until(async () => {
    orphanPendingTasks = await listTasks(h.port);
    return (
      hotById(orphanPendingTasks, orphanPendingTerm.id) &&
      !fsSync.existsSync(orphanPendingFile)
    );
  }, PENDING_GRACE_MS + 10_000);
  const orphanPendingTask = hotById(orphanPendingTasks, orphanPendingTerm.id);
  const orphanBirthAt = (orphanPendingTask?.log || []).find(
    (entry) => entry.event === "hot-open",
  )?.at;
  const orphanRecoveredAgeMs = orphanBirthAt - orphanPendingMtime;
  check(
    "aged pre-boot pending record recovers store-only after the grace",
    orphanPendingTask?.hotType === "completion" &&
      !fsSync.existsSync(orphanPendingFile) &&
      Number.isFinite(orphanRecoveredAgeMs) &&
      orphanRecoveredAgeMs >= PENDING_GRACE_MS,
    JSON.stringify({
      recoveredAtAgeMs: orphanRecoveredAgeMs,
      waitMs: orphanRecoveryWaitMs,
      task: orphanPendingTask,
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${orphanPendingTerm.id}` }),
  });

  const liveRetryTerm = await h.createTerminal();
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: liveRetryTerm.id, kind: "claude" }),
  });
  writeSpool(
    "live-retry-normal-endpoint",
    sigUrl(liveRetryTerm.id, "running"),
    "",
  );
  const liveRetryDeadline = Date.now() + 3000;
  while (spoolFiles(spoolDir).length && Date.now() < liveRetryDeadline) {
    await sleep(50);
  }
  check(
    "post-boot journal retry uses the normal signal endpoint, not store-only replay",
    spoolFiles(spoolDir).length === 0 &&
      !hotById(await listTasks(h.port), liveRetryTerm.id),
  );

  // The barrier is itself a contract, and every bootReconciled() wait in this
  // probe depends on it: /signal must refuse with the retryable "still
  // restoring" 503 BEFORE its agent-state check, and boot replay must hold a
  // down-window WAL until the barrier settles. Neither was pinned directly.
  // With the barrier 503 removed, "Agent state is unavailable." still kept the
  // WAL in the hook race below; with replay no longer awaiting the barrier,
  // every replay above still produced the same task, only sooner (mutation
  // runs, 2026-10-05). Hold the barrier with the test-only delay and observe
  // both sides while it is pending.
  const barrierHoldTerm = await h.createTerminal();
  await h.stop();
  const barrierHoldWal = writeSpool(
    "barrier-hold-done",
    sigUrl(barrierHoldTerm.id, "done"),
    "",
  );
  await h.start({ REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS: "1800" });
  // Read the replay's side first, then ask the barrier. A settled barrier never
  // re-arms, so a "still restoring" answer AFTER the reads proves both reads
  // happened while it held.
  const heldWalPresent = fsSync.existsSync(barrierHoldWal);
  const heldTask = hotById(await listTasks(h.port), barrierHoldTerm.id);
  const heldProbe = await fetch(
    sigUrl(barrierHoldTerm.id, "probe-boot-barrier"),
    { method: "POST" },
  );
  const heldProbeBody = await heldProbe.json().catch(() => ({}));
  const barrierHeld =
    heldProbe.status === 503 &&
    heldProbeBody.error === "Terminal is still restoring.";
  check(
    "restore barrier answers /signal with the retryable still-restoring 503",
    barrierHeld,
    JSON.stringify({ status: heldProbe.status, body: heldProbeBody }),
  );
  check(
    "boot replay holds a down-window WAL behind the restore barrier",
    barrierHeld && heldWalPresent && !heldTask,
    JSON.stringify({ heldWalPresent, heldTask, files: spoolFiles(spoolDir) }),
  );
  await bootReconciled(barrierHoldTerm.id);
  let barrierHoldTasks = [];
  const barrierHoldReplayMs = await until(async () => {
    barrierHoldTasks = await listTasks(h.port);
    return (
      hotById(barrierHoldTasks, barrierHoldTerm.id) &&
      !fsSync.existsSync(barrierHoldWal)
    );
  });
  const barrierHoldTask = hotById(barrierHoldTasks, barrierHoldTerm.id);
  check(
    "held down-window WAL replays to its completion once the barrier settles",
    barrierHoldTask?.hotType === "completion" &&
      barrierHoldTask?.hotSignalKey === "barrier-hold-done" &&
      !fsSync.existsSync(barrierHoldWal),
    JSON.stringify({
      replayMs: barrierHoldReplayMs,
      task: barrierHoldTask,
      files: spoolFiles(spoolDir),
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${barrierHoldTerm.id}` }),
  });

  // A restored terminal has an explicit async reconciliation barrier: aiSession
  // begins null until the process scan re-identifies its surviving provider. A
  // hook arriving after listen but before that barrier settles must receive a
  // retryable failure, or rv-signal-post would delete the WAL for a signal the
  // activity machine silently ignored.
  const bootRaceTerm = await h.createTerminal();
  const bootRaceViewer = await connectTerminal(h.port, bootRaceTerm.id);
  await bootRaceViewer.settle(300, 4000);
  bootRaceViewer.send("claude\r");
  await bootRaceViewer.waitFor(/BOOT-RECONCILE-CLAUDE/, 6000);
  const bootRaceInvocation = registryTerminal(
    bootRaceTerm.id,
  )?.agentInvocationToken;
  const bootRaceOldServer = h.proc;
  await h.restart({
    REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS: "1800",
  });
  await Promise.race([bootRaceViewer.closed, sleep(1000)]);
  const bootRaceRc = await runSignalPost(
    sigUrl(bootRaceTerm.id, "done", bootRaceInvocation),
    "",
    spoolDir,
  );
  check(
    "outcome during boot reconciliation keeps its write-ahead record",
    bootRaceRc === 0 &&
      bootRaceOldServer !== h.proc &&
      spoolFiles(spoolDir).length === 1 &&
      !hotById(await listTasks(h.port), bootRaceTerm.id),
    JSON.stringify({ rc: bootRaceRc, files: spoolFiles(spoolDir) }),
  );
  const bootRaceDeadline = Date.now() + 5000;
  let bootRaceTasks = await listTasks(h.port);
  while (
    (!hotById(bootRaceTasks, bootRaceTerm.id) || spoolFiles(spoolDir).length) &&
    Date.now() < bootRaceDeadline
  ) {
    await sleep(50);
    bootRaceTasks = await listTasks(h.port);
  }
  check(
    "boot-reconcile WAL retry produces exactly one live completion",
    hotById(bootRaceTasks, bootRaceTerm.id)?.hotType === "completion" &&
      bootRaceTasks.filter((task) => task.id === `hot:${bootRaceTerm.id}`).length === 1 &&
      spoolFiles(spoolDir).length === 0,
    JSON.stringify(bootRaceTasks),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${bootRaceTerm.id}` }),
  });

  // Harder half of the same race: the provider can return to zsh while the
  // barrier is holding the WAL. Reconciliation then leaves aiSession null and
  // retires the invocation token; redelivery must consume that just-exited
  // episode from provider-exit proof, not 2xx a no-op or reject it as stale.
  const bootExitTerm = await h.createTerminal();
  const bootExitViewer = await connectTerminal(h.port, bootExitTerm.id);
  await bootExitViewer.settle(300, 4000);
  bootExitViewer.send("claude\r");
  await bootExitViewer.waitFor(/BOOT-RECONCILE-CLAUDE/, 6000);
  const bootExitInvocation = registryTerminal(
    bootExitTerm.id,
  )?.agentInvocationToken;
  bootExitViewer.send("EXIT-DURING-BOOT\r");
  await h.restart({
    REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS: "3000",
    // Hold live redelivery after the first boot proof so we can restart once
    // more with only the registry's persisted retired-token boundary.
    REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS: "60000",
  });
  await Promise.race([bootExitViewer.closed, sleep(1000)]);
  const bootExitRc = await runSignalPost(
    sigUrl(bootExitTerm.id, "done", bootExitInvocation),
    "",
    spoolDir,
  );
  check(
    "provider-exit race first retains the WAL behind the boot barrier",
    bootExitRc === 0 &&
      spoolFiles(spoolDir).length === 1 &&
      !hotById(await listTasks(h.port), bootExitTerm.id),
    JSON.stringify({ rc: bootExitRc, files: spoolFiles(spoolDir) }),
  );
  const bootExitProofDeadline = Date.now() + 7000;
  let bootExitBeforeSecondRestart = registryTerminal(bootExitTerm.id);
  while (
    bootExitBeforeSecondRestart?.agentResume?.foregroundActive !== false &&
    Date.now() < bootExitProofDeadline
  ) {
    await sleep(50);
    bootExitBeforeSecondRestart = registryTerminal(bootExitTerm.id);
  }
  check(
    "provider-exit proof durably retains its newest invocation boundary",
    bootExitBeforeSecondRestart?.agentResume?.foregroundActive === false &&
      bootExitBeforeSecondRestart?.agentInvocationToken == null &&
      bootExitBeforeSecondRestart?.agentLastRetiredInvocationToken ===
        bootExitInvocation &&
      spoolFiles(spoolDir).length === 1 &&
      !hotById(await listTasks(h.port), bootExitTerm.id),
    JSON.stringify({
      invocation: bootExitInvocation,
      registry: bootExitBeforeSecondRestart,
      files: spoolFiles(spoolDir),
    }),
  );
  await h.restart();
  const bootExitDeadline = Date.now() + 7000;
  let bootExitTasks = await listTasks(h.port);
  while (
    (!hotById(bootExitTasks, bootExitTerm.id) || spoolFiles(spoolDir).length) &&
    Date.now() < bootExitDeadline
  ) {
    await sleep(50);
    bootExitTasks = await listTasks(h.port);
  }
  const bootExitRegistry = registryTerminal(bootExitTerm.id);
  check(
    "just-exited WAL survives another restart and becomes exactly one completion",
    bootExitRegistry?.agentResume?.foregroundActive === false &&
      hotById(bootExitTasks, bootExitTerm.id)?.hotType === "completion" &&
      bootExitTasks.filter((task) => task.id === `hot:${bootExitTerm.id}`).length === 1 &&
      spoolFiles(spoolDir).length === 0,
    JSON.stringify({ registry: bootExitRegistry, tasks: bootExitTasks }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${bootExitTerm.id}` }),
  });
  const bootExitCursorBeforeUnknown = registryTerminal(
    bootExitTerm.id,
  )?.agentLastSignalEpisodeTs;
  const unknownExitedInvocation = await fetch(
    sigUrl(bootExitTerm.id, "done", "rv_unknown_foreign_invocation"),
    { method: "POST" },
  );
  const malformedExitedInvocation = await fetch(
    sigUrl(bootExitTerm.id, "done", "not-a-valid-token"),
    { method: "POST" },
  );
  await sleep(100);
  check(
    "a foreign scoped invocation cannot mint a completion after provider exit",
    unknownExitedInvocation.status === 202 &&
      malformedExitedInvocation.status === 202 &&
      !hotById(await listTasks(h.port), bootExitTerm.id) &&
      registryTerminal(bootExitTerm.id)?.agentLastSignalEpisodeTs ===
        bootExitCursorBeforeUnknown,
    JSON.stringify({
      statuses: [
        unknownExitedInvocation.status,
        malformedExitedInvocation.status,
      ],
      terminal: registryTerminal(bootExitTerm.id),
    }),
  );

  // A transcript-proven stale/orphan Stop is the one boot replay that still
  // needs CURRENT-work corroboration. Exercise the full surviving-provider matrix:
  // only provider-idle + footer-idle completes immediately; either observer
  // seeing definite work keeps running, while shell/unavailable provider
  // evidence retains the WAL. Provider exit is covered immediately above and
  // by tStaleStop below.
  const strictBootSpecs = [
    {
      name: "idle",
      sessionId: "11111111-1111-4111-8111-111111111111",
      taskId: "bgtask003",
      providerStatus: "idle",
      phantom: true,
    },
    {
      name: "working",
      sessionId: "22222222-2222-4222-8222-222222222222",
      taskId: "strict-working-task",
      providerStatus: "working",
    },
    {
      name: "busy",
      sessionId: "33333333-3333-4333-8333-333333333333",
      taskId: "strict-busy-task",
      providerStatus: "idle",
    },
    {
      name: "unavailable",
      sessionId: "44444444-4444-4444-8444-444444444444",
      taskId: "strict-unavailable-task",
      providerStatus: null,
    },
    {
      name: "launched",
      sessionId: "55555555-5555-4555-8555-555555555555",
      taskId: "strict-launched-task",
      providerStatus: "idle",
      liveLaunch: true,
    },
    {
      name: "holding",
      sessionId: "66666666-6666-4666-8666-666666666666",
      taskId: "bgtask003",
      providerStatus: "idle",
      phantom: true,
      holding: true,
    },
    {
      name: "shell",
      sessionId: "77777777-7777-4777-8777-777777777777",
      taskId: "bgtask003",
      providerStatus: "shell",
      phantom: true,
    },
  ];
  for (const spec of strictBootSpecs) {
    spec.transcript = createClaudeTranscript(spec.sessionId, spec.taskId, {
      includeTerminalEvidence: !spec.phantom && !spec.liveLaunch,
    });
    spec.terminal = await h.createTerminal({ cols: 100, rows: 24 });
    spec.viewer = await connectTerminal(h.port, spec.terminal.id);
    await spec.viewer.settle(300, 4000);
    spec.viewer.send(`claude ${spec.name}\r`);
    await spec.viewer.waitFor(
      new RegExp(`BOOT-STRICT-${spec.name}`),
      8000,
    );
    const tokenDeadline = Date.now() + 3000;
    while (
      !registryTerminal(spec.terminal.id)?.agentInvocationToken &&
      Date.now() < tokenDeadline
    ) {
      await sleep(50);
    }
    spec.invocation = registryTerminal(
      spec.terminal.id,
    )?.agentInvocationToken;
    spec.sessionStart = await fetch(
      sigUrl(
        spec.terminal.id,
        "claude-session-start",
        spec.invocation,
      ),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: spec.sessionId,
          transcript_path: spec.transcript,
          cwd: os.homedir(),
          source: "startup",
          model: "claude-opus-4-8",
          permission_mode: "bypassPermissions",
        }),
      },
    );
    if (spec.liveLaunch) {
      fsSync.appendFileSync(
        spec.transcript,
        JSON.stringify({
          type: "user",
          sessionId: spec.sessionId,
          timestamp: new Date().toISOString(),
          toolUseResult: { backgroundTaskId: spec.taskId },
        }) + "\n",
      );
    }
  }
  check(
    "strict boot fixtures bind seven live Claude root sessions",
    strictBootSpecs.every(
      (spec) => spec.invocation && spec.sessionStart.ok,
    ),
  );

  await h.stop();
  for (const spec of strictBootSpecs) {
    spec.spool = writeSpool(
      `strict-${spec.name}`,
      sigUrl(spec.terminal.id, "stop", spec.invocation),
      JSON.stringify({
        hook_event_name: "Stop",
        session_id: spec.sessionId,
        transcript_path: spec.transcript,
        cwd: os.homedir(),
        background_tasks: [{ id: spec.taskId, status: "running" }],
        session_crons: [],
        _report_viewer_transcript_bytes: fsSync.statSync(spec.transcript).size,
        last_assistant_message: spec.holding
          ? "No further action needed from me here; I'm holding on your call for the two open items."
          : "Implemented and verified the requested change.",
      }),
    );
  }
  for (const spec of strictBootSpecs) {
    if (spec.providerStatus) {
      writeClaudePidMap(
        spec.name,
        spec.providerStatus,
        spec.sessionId,
      );
    }
  }
  await h.start();
  const strictDeadline = Date.now() + 6000;
  while (
    strictBootSpecs.some(
      (spec) =>
        !["unavailable", "shell"].includes(spec.name) &&
        fsSync.existsSync(spec.spool),
    ) &&
    Date.now() < strictDeadline
  ) {
    await sleep(50);
  }
  const strictTasks = await listTasks(h.port);
  check(
    "boot phantom Stop: provider-idle + footer-idle yields one completion",
    hotById(strictTasks, strictBootSpecs[0].terminal.id)?.hotType ===
      "completion" &&
      !fsSync.existsSync(strictBootSpecs[0].spool),
    JSON.stringify({
      task: hotById(strictTasks, strictBootSpecs[0].terminal.id),
      files: spoolFiles(spoolDir),
      logs: h.logs().slice(-2500),
    }),
  );
  check(
    "boot stale Stop: fresh provider work wins over an idle footer",
    !hotById(strictTasks, strictBootSpecs[1].terminal.id) &&
      !fsSync.existsSync(strictBootSpecs[1].spool),
    JSON.stringify({ files: spoolFiles(spoolDir) }),
  );
  check(
    "boot stale Stop: busy footer wins over an idle provider",
    !hotById(strictTasks, strictBootSpecs[2].terminal.id) &&
      !fsSync.existsSync(strictBootSpecs[2].spool),
    JSON.stringify({ files: spoolFiles(spoolDir) }),
  );
  check(
    "boot stale Stop: unavailable provider evidence fails closed and retains WAL",
    !hotById(strictTasks, strictBootSpecs[3].terminal.id) &&
      fsSync.existsSync(strictBootSpecs[3].spool),
    JSON.stringify({ files: spoolFiles(spoolDir) }),
  );
  check(
    "boot launch-proven Stop stays running despite idle provider and footer",
    !hotById(strictTasks, strictBootSpecs[4].terminal.id) &&
      !fsSync.existsSync(strictBootSpecs[4].spool),
    JSON.stringify({
      task: hotById(strictTasks, strictBootSpecs[4].terminal.id),
      files: spoolFiles(spoolDir),
    }),
  );
  check(
    "boot phantom Stop with exact user dependency recovers waiting-for-input",
    hotById(strictTasks, strictBootSpecs[5].terminal.id)?.hotType ===
      "waiting-for-input" &&
      hotById(strictTasks, strictBootSpecs[5].terminal.id)?.recoveredPulse ===
        true &&
      !fsSync.existsSync(strictBootSpecs[5].spool),
    JSON.stringify({
      task: hotById(strictTasks, strictBootSpecs[5].terminal.id),
      files: spoolFiles(spoolDir),
    }),
  );
  const shellSpec = strictBootSpecs[6];
  check(
    "boot stale Stop: shell status is ambiguous and retains the completion WAL",
    !hotById(strictTasks, shellSpec.terminal.id) &&
      fsSync.existsSync(shellSpec.spool) &&
      registryTerminal(shellSpec.terminal.id)?.activity?.state !== "running",
    JSON.stringify({
      terminal: registryTerminal(shellSpec.terminal.id),
      files: spoolFiles(spoolDir),
    }),
  );
  writeClaudePidMap(shellSpec.name, "idle", shellSpec.sessionId);
  const shellDeadline = Date.now() + 6000;
  let shellTasks = await listTasks(h.port);
  while (
    (fsSync.existsSync(shellSpec.spool) ||
      !hotById(shellTasks, shellSpec.terminal.id)) &&
    Date.now() < shellDeadline
  ) {
    await sleep(50);
    shellTasks = await listTasks(h.port);
  }
  check(
    "boot stale Stop: later idle proof recovers the retained completion exactly once",
    !fsSync.existsSync(shellSpec.spool) &&
      hotById(shellTasks, shellSpec.terminal.id)?.hotType === "completion" &&
      hotById(shellTasks, shellSpec.terminal.id)?.recoveredPulse === true &&
      shellTasks.filter(
        (task) => task.id === `hot:${shellSpec.terminal.id}`,
      ).length === 1,
    JSON.stringify({
      task: hotById(shellTasks, shellSpec.terminal.id),
      files: spoolFiles(spoolDir),
    }),
  );

  // Ordinary WALs expire after one day, but an exact transcript-proven stale
  // or orphan Stop with inconclusive provider/footer evidence is the sole
  // completion record. It must remain retryable past that age (the global file cap is its
  // bound) instead of disappearing before corroboration becomes available.
  const unavailableOldMs = Date.now() - 48 * 60 * 60 * 1000;
  fsSync.utimesSync(
    strictBootSpecs[3].spool,
    unavailableOldMs / 1000,
    unavailableOldMs / 1000,
  );
  await h.restart();
  // Start the retention window only once boot replay can actually judge the
  // record (it waits behind the restore barrier); before that, "still there"
  // proves nothing. Any restored agent-less shell observes the shared barrier.
  await bootReconciled(precommitTerm.id);
  await sleep(1500);
  check(
    "old inconclusive stale-background Stop remains retained past the ordinary TTL",
    fsSync.existsSync(strictBootSpecs[3].spool) &&
      !hotById(await listTasks(h.port), strictBootSpecs[3].terminal.id),
    JSON.stringify({
      files: spoolFiles(spoolDir),
      terminal: registryTerminal(strictBootSpecs[3].terminal.id),
    }),
  );
  const refreshedUnavailableMs = Date.now();
  fsSync.utimesSync(
    strictBootSpecs[3].spool,
    refreshedUnavailableMs / 1000,
    refreshedUnavailableMs / 1000,
  );

  // Membership, not an mtime cutoff, owns the boot cohort. Create a WAL only
  // after listen, then force it to the exact same APFS millisecond as the
  // retained pre-boot record. It must hit the live endpoint (503 while unarmed),
  // then drain once the activity machine is armed; store-only boot replay would
  // have surfaced it immediately.
  const unavailableMtime = fsSync.statSync(
    strictBootSpecs[3].spool,
  ).mtimeMs;
  const sameMsLiveTerm = await h.createTerminal();
  const sameMsLiveSpool = writeSpool(
    "same-ms-post-listen",
    sigUrl(sameMsLiveTerm.id, "waiting"),
    "",
  );
  fsSync.utimesSync(
    sameMsLiveSpool,
    unavailableMtime / 1000,
    unavailableMtime / 1000,
  );
  await sleep(700);
  check(
    "same-ms post-listen WAL is excluded from the basename boot cohort",
    Math.floor(fsSync.statSync(sameMsLiveSpool).mtimeMs) ===
        Math.floor(unavailableMtime) &&
      fsSync.existsSync(sameMsLiveSpool) &&
      !hotById(await listTasks(h.port), sameMsLiveTerm.id),
    JSON.stringify({ files: spoolFiles(spoolDir) }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: sameMsLiveTerm.id, kind: "claude" }),
  });
  const sameMsDeadline = Date.now() + 4000;
  let sameMsTasks = await listTasks(h.port);
  while (
    (fsSync.existsSync(sameMsLiveSpool) ||
      !hotById(sameMsTasks, sameMsLiveTerm.id)) &&
    Date.now() < sameMsDeadline
  ) {
    await sleep(50);
    sameMsTasks = await listTasks(h.port);
  }
  check(
    "same-ms post-listen WAL drains through live redelivery after arming",
    !fsSync.existsSync(sameMsLiveSpool) &&
      hotById(sameMsTasks, sameMsLiveTerm.id)?.hotType ===
        "waiting-for-input" &&
      fsSync.existsSync(strictBootSpecs[3].spool),
    JSON.stringify({
      task: hotById(sameMsTasks, sameMsLiveTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );

  for (const id of [
    strictBootSpecs[0].terminal.id,
    strictBootSpecs[5].terminal.id,
    strictBootSpecs[6].terminal.id,
    sameMsLiveTerm.id,
  ]) {
    await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: `hot:${id}` }),
    });
  }
  fsSync.rmSync(strictBootSpecs[3].spool, { force: true });

  // An old running WAL may trail a newer waiting episode from the same
  // terminal. Replay it for ordering/idempotence, but fence the auto-clear by
  // episode timestamp so the newer actionable wait survives.
  const orderedTerm = await h.createTerminal();
  const newerWaitingEpisode = Date.now();
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/hot-signal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      terminalId: orderedTerm.id,
      type: "waiting-for-input",
      title: "ordered wait",
      episodeTs: newerWaitingEpisode,
    }),
  });
  await sleep(1100); // commit the fixture before the restart under test
  await h.stop();
  const oldRunningSpool = writeSpool(
    "old-running-before-new-wait",
    sigUrl(orderedTerm.id, "running"),
    "",
  );
  const oldRunningEpisode = newerWaitingEpisode - 1000;
  fsSync.utimesSync(
    oldRunningSpool,
    oldRunningEpisode / 1000,
    oldRunningEpisode / 1000,
  );
  await h.start();
  const orderDeadline = Date.now() + 3000;
  while (fsSync.existsSync(oldRunningSpool) && Date.now() < orderDeadline) {
    await sleep(50);
  }
  const orderedTask = hotById(await listTasks(h.port), orderedTerm.id);
  check(
    "older running WAL cannot clear a newer waiting episode",
    !fsSync.existsSync(oldRunningSpool) &&
      orderedTask?.hotType === "waiting-for-input" &&
      orderedTask?.hotEpisodeTs === newerWaitingEpisode,
    JSON.stringify({ task: orderedTask, files: spoolFiles(spoolDir) }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${orderedTerm.id}` }),
  });

  // Claude's root UserPromptSubmit (claude-submit) is live-only: its user-origin
  // proof is an Enter the RUNNING server saw, which no restart carries (and no
  // keystroke reaches Claude while the server is down). A boot-cohort record is
  // dropped unreplayed: it never clears a loop or commits an episode, even when
  // it is newer than the loop. A Cursor beforeSubmitPrompt record still replays
  // its input clear, fenced at its own raw time: a loop born after the submit
  // survives it, an older loop clears.
  const claudeSubmitTerm = await h.createTerminal();
  const cursorBeforeLoopTerm = await h.createTerminal();
  const cursorAfterLoopTerm = await h.createTerminal();
  const submitLoopEpisode = Date.now();
  for (const term of [claudeSubmitTerm, cursorBeforeLoopTerm, cursorAfterLoopTerm]) {
    await postTaskTest("hot-signal", {
      terminalId: term.id,
      type: "completion",
      title: "submit replay fixture",
      episodeTs: submitLoopEpisode,
      signalMtimeMs: submitLoopEpisode,
    });
  }
  await sleep(1100); // commit the fixture before the restart under test
  await h.stop();
  const setSpoolMtime = (file, ms) => fsSync.utimesSync(file, ms / 1000, ms / 1000);
  const claudeSubmitBody = JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    session_id: CLAUDE_SESSION_ID,
    prompt: "submitted while the server was down",
  });
  const claudeSubmitSpool = writeSpool(
    "claude-submit-boot-cohort",
    sigUrl(claudeSubmitTerm.id, "claude-submit"),
    claudeSubmitBody,
  );
  setSpoolMtime(claudeSubmitSpool, submitLoopEpisode + 600);
  const cursorSubmitBody = JSON.stringify({
    hook_event_name: "beforeSubmitPrompt",
    prompt: "please also update the tests",
  });
  const cursorBeforeLoopSpool = writeSpool(
    "cursor-submit-before-loop",
    sigUrl(cursorBeforeLoopTerm.id, "cursor-submit"),
    cursorSubmitBody,
  );
  setSpoolMtime(cursorBeforeLoopSpool, submitLoopEpisode - 1000);
  const cursorAfterLoopSpool = writeSpool(
    "cursor-submit-after-loop",
    sigUrl(cursorAfterLoopTerm.id, "cursor-submit"),
    cursorSubmitBody,
  );
  setSpoolMtime(cursorAfterLoopSpool, submitLoopEpisode + 600);
  const claudeSubmitEpisodeBefore =
    registryTerminal(claudeSubmitTerm.id)?.agentLastSignalEpisodeTs ?? null;
  await h.start();
  const submitReplayFiles = [claudeSubmitSpool, cursorBeforeLoopSpool, cursorAfterLoopSpool];
  const submitReplayMs = await until(
    () => !submitReplayFiles.some((file) => fsSync.existsSync(file)),
  );
  const submitReplayTasks = await listTasks(h.port);
  const claudeSubmitHot = hotById(submitReplayTasks, claudeSubmitTerm.id);
  check(
    "a boot-cohort claude-submit record is dropped and never clears the open completion",
    !fsSync.existsSync(claudeSubmitSpool) &&
      claudeSubmitHot?.state === "open" &&
      (registryTerminal(claudeSubmitTerm.id)?.agentLastSignalEpisodeTs ?? null) ===
        claudeSubmitEpisodeBefore,
    JSON.stringify({
      waitMs: submitReplayMs,
      task: claudeSubmitHot,
      terminal: registryTerminal(claudeSubmitTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  check(
    "a boot-replayed cursor-submit older than the open completion leaves it open",
    !fsSync.existsSync(cursorBeforeLoopSpool) &&
      hotById(submitReplayTasks, cursorBeforeLoopTerm.id)?.state === "open",
    JSON.stringify({
      task: hotById(submitReplayTasks, cursorBeforeLoopTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  check(
    "a boot-replayed cursor-submit newer than the open completion clears it",
    !fsSync.existsSync(cursorAfterLoopSpool) &&
      hotById(submitReplayTasks, cursorAfterLoopTerm.id)?.state !== "open",
    JSON.stringify({
      task: hotById(submitReplayTasks, cursorAfterLoopTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  // A claude-submit journaled AFTER boot (a refused or reset first delivery) is
  // redelivered live. With no agent on the restored terminal, and no viewer
  // Enter, the route ignores it with a 2xx, so the record is acknowledged at
  // once instead of retrying a 503 until its 24h TTL; the loop stays.
  await bootReconciled(claudeSubmitTerm.id);
  const liveClaudeSubmitSpool = writeSpool(
    "claude-submit-live-redelivery",
    sigUrl(claudeSubmitTerm.id, "claude-submit"),
    claudeSubmitBody,
  );
  const liveClaudeSubmitMs = await until(() => !fsSync.existsSync(liveClaudeSubmitSpool));
  check(
    "a live-redelivered claude-submit with no agent or Enter is acknowledged and clears nothing",
    !fsSync.existsSync(liveClaudeSubmitSpool) &&
      hotById(await listTasks(h.port), claudeSubmitTerm.id)?.state === "open",
    JSON.stringify({
      waitMs: liveClaudeSubmitMs,
      task: hotById(await listTasks(h.port), claudeSubmitTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  for (const term of [claudeSubmitTerm, cursorBeforeLoopTerm, cursorAfterLoopTerm]) {
    await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: `hot:${term.id}` }),
    });
  }

  // A submit typed while a hot loop SLEPT and spooled during a restart must not
  // clear the loop its date reopens at boot (only the user ends a sleep):
  // taskStore.start()'s first sweep reopens the due sleep before the
  // replay reaches the WAL (it awaits the agent boot reconcile), and the WAL's
  // submit time is newer than the loop's own episode, so only the reopen fence
  // (lastWake.at) tells it was typed while the loop slept.
  const sleptSubmitTerm = await h.createTerminal();
  const sleptEpisode = Date.now();
  await postTaskTest("hot-signal", {
    terminalId: sleptSubmitTerm.id,
    type: "completion",
    title: "slept submit fixture",
    episodeTs: sleptEpisode,
    signalMtimeMs: sleptEpisode,
  });
  const sleptDue = Date.now() + 1500;
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/sleep`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${sleptSubmitTerm.id}`, date: sleptDue }),
  });
  check(
    "slept-submit fixture: the hot loop is asleep before the restart",
    hotById(await listTasks(h.port), sleptSubmitTerm.id)?.state === "asleep",
  );
  await sleep(1100); // commit the fixture before the restart under test
  await h.stop();
  const sleptSubmitSpool = writeSpool(
    "cursor-submit-while-asleep",
    sigUrl(sleptSubmitTerm.id, "cursor-submit"),
    cursorSubmitBody,
  );
  const typedWhileAsleep = Date.now();
  setSpoolMtime(sleptSubmitSpool, typedWhileAsleep);
  await sleep(Math.max(0, sleptDue - Date.now()) + 300); // the date passes while down
  await h.start();
  const sleptSubmitMs = await until(() => !fsSync.existsSync(sleptSubmitSpool));
  const sleptSubmitHot = hotById(await listTasks(h.port), sleptSubmitTerm.id);
  check(
    "a boot-replayed submit typed during a sleep leaves the loop its date reopened OPEN",
    !fsSync.existsSync(sleptSubmitSpool) &&
      sleptSubmitHot?.state === "open" &&
      sleptSubmitHot?.lastWake?.reason === "date" &&
      sleptSubmitHot.lastWake.at >= typedWhileAsleep,
    JSON.stringify({
      waitMs: sleptSubmitMs,
      task: sleptSubmitHot,
      history: historyTask(sleptSubmitTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${sleptSubmitTerm.id}` }),
  });

  // Live redelivery uses the WAL's causal token for both births and resumes.
  // A later running record must therefore clear the waiting record it follows,
  // even though both HTTP deliveries occur well after their file mtimes.
  const liveOrderedTerm = await h.createTerminal();
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: liveOrderedTerm.id, kind: "claude" }),
  });
  const liveOrderedBase = Date.now() - 50;
  const liveOrderedWait = writeSpool(
    "live-ordered-wait",
    sigUrl(liveOrderedTerm.id, "waiting"),
    "",
  );
  fsSync.utimesSync(
    liveOrderedWait,
    liveOrderedBase / 1000,
    liveOrderedBase / 1000,
  );
  const liveWaitDeadline = Date.now() + 3000;
  while (
    !hotById(await listTasks(h.port), liveOrderedTerm.id) &&
    Date.now() < liveWaitDeadline
  ) {
    await sleep(50);
  }
  const liveOrderedRunning = writeSpool(
    "live-ordered-running",
    sigUrl(liveOrderedTerm.id, "running"),
    "",
  );
  fsSync.utimesSync(
    liveOrderedRunning,
    (liveOrderedBase + 10) / 1000,
    (liveOrderedBase + 10) / 1000,
  );
  const liveRunningDeadline = Date.now() + 3000;
  while (
    (fsSync.existsSync(liveOrderedRunning) ||
      hotById(await listTasks(h.port), liveOrderedTerm.id)) &&
    Date.now() < liveRunningDeadline
  ) {
    await sleep(50);
  }
  check(
    "live waiting then running WALs preserve order and clear the prompt",
    !fsSync.existsSync(liveOrderedWait) &&
      !fsSync.existsSync(liveOrderedRunning) &&
      !hotById(await listTasks(h.port), liveOrderedTerm.id) &&
      registryTerminal(liveOrderedTerm.id)?.activity?.state === "running",
    JSON.stringify({
      terminal: registryTerminal(liveOrderedTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );

  // A retryable older record may coexist with a later hook's successful first
  // POST. The later accepted cursor must make the retained prefix stale, rather
  // than letting its retry overwrite the newer state.
  const overtakenTerm = await h.createTerminal();
  const overtakenWait = writeSpool(
    "retryable-wait-before-running",
    sigUrl(overtakenTerm.id, "waiting"),
    "",
  );
  const overtakenMtime = fsSync.statSync(overtakenWait).mtimeMs;
  const overtakenFirstResponse = await fetch(
    sigUrl(overtakenTerm.id, "waiting"),
    {
      method: "POST",
      headers: {
        "x-report-viewer-signal-episode": String(
          Math.floor(overtakenMtime),
        ),
        "x-report-viewer-signal-spool": "retryable-wait-before-running",
        "x-report-viewer-signal-spool-mtime": String(overtakenMtime),
      },
    },
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: overtakenTerm.id, kind: "claude" }),
  });
  const overtakenRunningRc = await runSignalPost(
    sigUrl(overtakenTerm.id, "running"),
    "",
    spoolDir,
  );
  const overtakenDeadline = Date.now() + 3000;
  while (fsSync.existsSync(overtakenWait) && Date.now() < overtakenDeadline) {
    await sleep(50);
  }
  check(
    "a later direct running hook supersedes an older retryable waiting WAL",
    overtakenFirstResponse.status === 503 &&
      overtakenRunningRc === 0 &&
      !fsSync.existsSync(overtakenWait) &&
      !hotById(await listTasks(h.port), overtakenTerm.id) &&
      registryTerminal(overtakenTerm.id)?.activity?.state === "running",
    JSON.stringify({
      firstStatus: overtakenFirstResponse.status,
      terminal: registryTerminal(overtakenTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );

  // A helper's FIRST POST carries only its stable WAL key. Reuse accepted
  // task/history identity before allocating, and allocate a genuinely-new key
  // above every durable floor even when that floor is ahead of wall time.
  const keyOnlyTerm = await h.createTerminal();
  await postTaskTest("arm-agent", { id: keyOnlyTerm.id, kind: "claude" });
  const acceptedKey = "key-only-accepted-history";
  const acceptedMtime = Date.now();
  const acceptedEpisode = acceptedMtime + 60_000;
  await postTaskTest("hot-signal", {
    terminalId: keyOnlyTerm.id,
    type: "waiting-for-input",
    title: "accepted history",
    episodeTs: acceptedEpisode,
    signalKey: acceptedKey,
    signalMtimeMs: acceptedMtime,
  });
  await postTaskTest("hot-resume", { terminalId: keyOnlyTerm.id });
  const acceptedPending = path.join(spoolDir, `${acceptedKey}.pending`);
  fsSync.writeFileSync(
    acceptedPending,
    `${sigUrl(keyOnlyTerm.id, "waiting")}\n`,
  );
  fsSync.utimesSync(
    acceptedPending,
    acceptedMtime / 1000,
    acceptedMtime / 1000,
  );
  const acceptedKeyResponse = await fetch(sigUrl(keyOnlyTerm.id, "waiting"), {
    method: "POST",
    headers: { "x-report-viewer-signal-spool": acceptedKey },
  });
  const acceptedKeyRegistry = registryTerminal(keyOnlyTerm.id);
  check(
    "key-only first POST reuses an accepted history identity without reopening it",
    acceptedKeyResponse.status === 202 &&
      !hotById(await listTasks(h.port), keyOnlyTerm.id) &&
      acceptedKeyRegistry?.agentLastSignalEpisodeTs === acceptedEpisode &&
      acceptedKeyRegistry?.agentLastSignalSpoolKey === acceptedKey,
    JSON.stringify({
      status: acceptedKeyResponse.status,
      terminal: acceptedKeyRegistry,
      history: historyTask(keyOnlyTerm.id),
    }),
  );
  try {
    fsSync.unlinkSync(acceptedPending);
  } catch {
    /* live pump may already have acknowledged it */
  }
  await postTaskTest("forget-signal-cursor", { id: keyOnlyTerm.id });
  const aboveFloorKey = "key-only-above-full-floor";
  const aboveFloorPending = path.join(spoolDir, `${aboveFloorKey}.pending`);
  fsSync.writeFileSync(
    aboveFloorPending,
    `${sigUrl(keyOnlyTerm.id, "waiting")}\n`,
  );
  fsSync.utimesSync(
    aboveFloorPending,
    (acceptedMtime + 1) / 1000,
    (acceptedMtime + 1) / 1000,
  );
  const aboveFloorResponse = await fetch(sigUrl(keyOnlyTerm.id, "waiting"), {
    method: "POST",
    headers: { "x-report-viewer-signal-spool": aboveFloorKey },
  });
  const aboveFloorTask = hotById(await listTasks(h.port), keyOnlyTerm.id);
  check(
    "new key-only first POST allocates above the complete durable episode floor",
    aboveFloorResponse.status === 200 &&
      aboveFloorTask?.hotSignalKey === aboveFloorKey &&
      aboveFloorTask?.hotEpisodeTs > acceptedEpisode &&
      registryTerminal(keyOnlyTerm.id)?.agentLastSignalEpisodeTs ===
        aboveFloorTask.hotEpisodeTs,
    JSON.stringify({
      status: aboveFloorResponse.status,
      task: aboveFloorTask,
      terminal: registryTerminal(keyOnlyTerm.id),
    }),
  );
  try {
    fsSync.unlinkSync(aboveFloorPending);
  } catch {
    /* live pump may already have acknowledged it */
  }
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${keyOnlyTerm.id}` }),
  });

  // Kill after the NEWER live semantic task commits but before its terminal
  // cursor. On restart the retained older WAL must stay below that task's raw
  // frontier; it cannot be promoted above the event that already won.
  const semanticTerm = await h.createTerminal();
  await h.restart({
    REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_SEMANTIC: "1",
    REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS: "10000",
  });
  // Arm and POST only past the restore barrier: a hook inside it gets the
  // retryable 503 and never reaches the crash seam under test.
  await bootReconciled(semanticTerm.id);
  await postTaskTest("arm-agent", { id: semanticTerm.id, kind: "claude" });
  const semanticBase = Date.now() - 20;
  const semanticOlder = writeSpool(
    "semantic-older-wait",
    sigUrl(semanticTerm.id, "waiting"),
    "",
  );
  const semanticNewer = writeSpool(
    "semantic-newer-wait",
    sigUrl(semanticTerm.id, "waiting"),
    JSON.stringify({ _report_viewer_test_crash_after_semantic: true }),
  );
  fsSync.utimesSync(
    semanticOlder,
    (semanticBase + 0.25) / 1000,
    (semanticBase + 0.25) / 1000,
  );
  fsSync.utimesSync(
    semanticNewer,
    (semanticBase + 0.75) / 1000,
    (semanticBase + 0.75) / 1000,
  );
  const semanticServer = h.proc;
  await fetch(sigUrl(semanticTerm.id, "waiting"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-report-viewer-signal-spool": "semantic-newer-wait",
    },
    body: JSON.stringify({ _report_viewer_test_crash_after_semantic: true }),
  }).catch(() => null);
  const semanticSeamFired = await settleCrashSeam(semanticServer);
  const semanticSplitRegistry = registryTerminal(semanticTerm.id);
  check(
    "live split seam leaves newer semantic identity durable before its cursor",
    semanticSeamFired &&
      semanticSplitRegistry?.agentLastSignalSpoolKey !==
        "semantic-newer-wait" &&
      JSON.parse(
        fsSync.readFileSync(path.join(h.stateDir, "tasks.json"), "utf8"),
      ).items?.some(
        (item) =>
          item.id === `hot:${semanticTerm.id}` &&
          item.hotSignalKey === "semantic-newer-wait",
      ),
    JSON.stringify({
      terminal: semanticSplitRegistry,
      files: spoolFiles(spoolDir),
    }),
  );
  await h.start();
  const semanticReplayDeadline = Date.now() + 4000;
  while (
    (fsSync.existsSync(semanticOlder) || fsSync.existsSync(semanticNewer)) &&
    Date.now() < semanticReplayDeadline
  ) {
    await sleep(50);
  }
  const semanticTask = hotById(await listTasks(h.port), semanticTerm.id);
  check(
    "older WAL cannot overtake a newer task committed before the cursor",
    !fsSync.existsSync(semanticOlder) &&
      !fsSync.existsSync(semanticNewer) &&
      semanticTask?.hotSignalKey === "semantic-newer-wait" &&
      registryTerminal(semanticTerm.id)?.agentLastSignalSpoolKey ===
        "semantic-newer-wait",
    JSON.stringify({
      task: semanticTask,
      terminal: registryTerminal(semanticTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${semanticTerm.id}` }),
  });

  const semanticPendingTerm = await h.createTerminal();
  await h.restart({
    REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_SEMANTIC: "1",
    REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS: "10000",
  });
  await bootReconciled(semanticPendingTerm.id);
  await postTaskTest("arm-agent", {
    id: semanticPendingTerm.id,
    kind: "codex",
  });
  const semanticPendingBase = Date.now() - 20;
  const semanticPendingOlder = writeSpool(
    "semantic-pending-older",
    sigUrl(semanticPendingTerm.id, "waiting"),
    "",
  );
  const semanticPendingBody = JSON.stringify({
    hook_event_name: "Stop",
    turn_id: "semantic-pending-newer",
    last_assistant_message: "Finished and verified.",
    _report_viewer_test_crash_after_semantic: true,
  });
  const semanticPendingNewer = writeSpool(
    "semantic-pending-newer",
    sigUrl(semanticPendingTerm.id, "codex-stop"),
    semanticPendingBody,
  );
  fsSync.utimesSync(
    semanticPendingOlder,
    (semanticPendingBase + 0.25) / 1000,
    (semanticPendingBase + 0.25) / 1000,
  );
  fsSync.utimesSync(
    semanticPendingNewer,
    (semanticPendingBase + 0.75) / 1000,
    (semanticPendingBase + 0.75) / 1000,
  );
  const semanticPendingServer = h.proc;
  await fetch(sigUrl(semanticPendingTerm.id, "codex-stop"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-report-viewer-signal-spool": "semantic-pending-newer",
    },
    body: semanticPendingBody,
  }).catch(() => null);
  const semanticPendingSeamFired = await settleCrashSeam(semanticPendingServer);
  const semanticPendingRegistry = registryTerminal(semanticPendingTerm.id);
  check(
    "pending confirmation is the durable semantic record before cursor commit",
    semanticPendingSeamFired &&
      semanticPendingRegistry?.agentDonePendingSpoolKey ===
        "semantic-pending-newer" &&
      semanticPendingRegistry?.agentLastSignalSpoolKey !==
        "semantic-pending-newer",
    JSON.stringify({
      terminal: semanticPendingRegistry,
      files: spoolFiles(spoolDir),
    }),
  );
  await h.start();
  const semanticPendingDeadline = Date.now() + 7000;
  let semanticPendingTask = hotById(
    await listTasks(h.port),
    semanticPendingTerm.id,
  );
  while (
    (!semanticPendingTask ||
      fsSync.existsSync(semanticPendingOlder) ||
      fsSync.existsSync(semanticPendingNewer)) &&
    Date.now() < semanticPendingDeadline
  ) {
    await sleep(50);
    semanticPendingTask = hotById(
      await listTasks(h.port),
      semanticPendingTerm.id,
    );
  }
  check(
    "older WAL cannot overtake a newer pending commit after restart",
    !fsSync.existsSync(semanticPendingOlder) &&
      !fsSync.existsSync(semanticPendingNewer) &&
      semanticPendingTask?.hotSignalKey === "semantic-pending-newer" &&
      registryTerminal(semanticPendingTerm.id)?.agentLastSignalSpoolKey ===
        "semantic-pending-newer",
    JSON.stringify({
      task: semanticPendingTask,
      terminal: registryTerminal(semanticPendingTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${semanticPendingTerm.id}` }),
  });

  // A failed task flush leaves mutated memory behind. Keyed retries must force
  // that generation to disk before treating its key as accepted or advancing
  // the terminal cursor.
  const failedBirthTerm = await h.createTerminal();
  await postTaskTest("arm-agent", { id: failedBirthTerm.id, kind: "claude" });
  await postTaskTest("fail-saves", { count: 100, after: 1 });
  const failedBirthKey = "flush-fail-birth";
  const failedBirthWal = writeSpool(
    failedBirthKey,
    sigUrl(failedBirthTerm.id, "waiting"),
    "",
  );
  const failedBirthHeaders = {
    "x-report-viewer-signal-spool": failedBirthKey,
  };
  const failedBirthFirst = await fetch(sigUrl(failedBirthTerm.id, "waiting"), {
    method: "POST",
    headers: failedBirthHeaders,
  });
  const failedBirthRetry = await fetch(sigUrl(failedBirthTerm.id, "waiting"), {
    method: "POST",
    headers: failedBirthHeaders,
  });
  check(
    "failed task birth and immediate retry stay retryable with cursor untouched",
    failedBirthFirst.status === 503 &&
      failedBirthRetry.status === 503 &&
      fsSync.existsSync(failedBirthWal) &&
      registryTerminal(failedBirthTerm.id)?.agentLastSignalSpoolKey !==
        failedBirthKey,
    JSON.stringify({
      statuses: [failedBirthFirst.status, failedBirthRetry.status],
      terminal: registryTerminal(failedBirthTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );
  await postTaskTest("fail-saves", { count: 0 });
  const failedBirthDrainDeadline = Date.now() + 4000;
  while (
    fsSync.existsSync(failedBirthWal) &&
    Date.now() < failedBirthDrainDeadline
  ) {
    await sleep(50);
  }
  const failedBirthTask = hotById(await listTasks(h.port), failedBirthTerm.id);
  check(
    "retry flushes the prior in-memory birth before cursor repair and ACK",
    !fsSync.existsSync(failedBirthWal) &&
      failedBirthTask?.hotSignalKey === failedBirthKey &&
      registryTerminal(failedBirthTerm.id)?.agentLastSignalSpoolKey ===
        failedBirthKey,
    JSON.stringify({
      task: failedBirthTask,
      terminal: registryTerminal(failedBirthTerm.id),
    }),
  );
  await h.restart();
  // "Across restart" means the settled boot: read past the restore barrier,
  // whose `.finally` resumes persisted pending confirmations and releases
  // held boot replay. A read inside it would miss anything that changes the
  // task afterwards. (precommitTerm is a restored agent-less shell; the
  // barrier is shared by every session the boot restored.)
  await bootReconciled(precommitTerm.id);
  check(
    "successfully retried task birth remains durable across restart",
    hotById(await listTasks(h.port), failedBirthTerm.id)?.hotSignalKey ===
      failedBirthKey,
    JSON.stringify(await listTasks(h.port)),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${failedBirthTerm.id}` }),
  });

  const failedClearTerm = await h.createTerminal();
  await postTaskTest("arm-agent", { id: failedClearTerm.id, kind: "claude" });
  await runSignalPost(sigUrl(failedClearTerm.id, "waiting"), "", spoolDir);
  const failedClearWaitDeadline = Date.now() + 3000;
  while (
    !hotById(await listTasks(h.port), failedClearTerm.id) &&
    Date.now() < failedClearWaitDeadline
  ) {
    await sleep(50);
  }
  await postTaskTest("fail-saves", { count: 100, after: 1 });
  const failedClearKey = "flush-fail-running-clear";
  const failedClearWal = writeSpool(
    failedClearKey,
    sigUrl(failedClearTerm.id, "running"),
    "",
  );
  const failedClearHeaders = {
    "x-report-viewer-signal-spool": failedClearKey,
  };
  const failedClearFirst = await fetch(sigUrl(failedClearTerm.id, "running"), {
    method: "POST",
    headers: failedClearHeaders,
  });
  const failedClearRetry = await fetch(sigUrl(failedClearTerm.id, "running"), {
    method: "POST",
    headers: failedClearHeaders,
  });
  check(
    "failed running clear retries remain 503 without advancing the cursor",
    failedClearFirst.status === 503 &&
      failedClearRetry.status === 503 &&
      fsSync.existsSync(failedClearWal) &&
      registryTerminal(failedClearTerm.id)?.agentLastSignalSpoolKey !==
        failedClearKey,
    JSON.stringify({
      statuses: [failedClearFirst.status, failedClearRetry.status],
      terminal: registryTerminal(failedClearTerm.id),
      history: historyTask(failedClearTerm.id),
    }),
  );
  await postTaskTest("fail-saves", { count: 0 });
  const failedClearDrainDeadline = Date.now() + 4000;
  while (
    fsSync.existsSync(failedClearWal) &&
    Date.now() < failedClearDrainDeadline
  ) {
    await sleep(50);
  }
  const failedClearHistory = historyTask(failedClearTerm.id);
  check(
    "running retry durably archives its full WAL identity before ACK",
    !fsSync.existsSync(failedClearWal) &&
      !hotById(await listTasks(h.port), failedClearTerm.id) &&
      failedClearHistory?.hotSignalKey === failedClearKey &&
      Number.isFinite(failedClearHistory?.hotSignalMtimeMs) &&
      registryTerminal(failedClearTerm.id)?.agentLastSignalSpoolKey ===
        failedClearKey,
    JSON.stringify({
      history: failedClearHistory,
      terminal: registryTerminal(failedClearTerm.id),
    }),
  );
  await h.restart();
  // A resurrection could only come from boot work that runs past the barrier
  // (resumed pending confirmations, held replay); read after it.
  await bootReconciled(precommitTerm.id);
  check(
    "running clear stays cleared after retry and restart",
    !hotById(await listTasks(h.port), failedClearTerm.id) &&
      historyTask(failedClearTerm.id)?.hotSignalKey === failedClearKey,
    JSON.stringify({
      task: hotById(await listTasks(h.port), failedClearTerm.id),
      history: historyTask(failedClearTerm.id),
    }),
  );

  // The WAL is ACKed once the exact Stop's pending confirmation is durable.
  // If the later confirmation cannot flush its HOT task, that pending marker
  // must remain the retry source instead of being cleared and losing the event.
  const failedFinalizeTerm = await h.createTerminal();
  await postTaskTest("arm-agent", {
    id: failedFinalizeTerm.id,
    kind: "codex",
  });
  await runSignalPost(
    sigUrl(failedFinalizeTerm.id, "codex-stop"),
    JSON.stringify({
      hook_event_name: "Stop",
      turn_id: "flush-fail-pending-finalize",
      last_assistant_message: "Finished and verified.",
    }),
    spoolDir,
  );
  const failedFinalizePending = registryTerminal(failedFinalizeTerm.id);
  await postTaskTest("fail-saves", { count: 100 });
  await sleep(3100);
  const failedFinalizeHeld = registryTerminal(failedFinalizeTerm.id);
  let failedFinalizeDiskTask = null;
  try {
    failedFinalizeDiskTask = JSON.parse(
      fsSync.readFileSync(path.join(h.stateDir, "tasks.json"), "utf8"),
    ).items?.find((item) => item.id === `hot:${failedFinalizeTerm.id}`);
  } catch {
    /* an absent task file is also a non-durable completion */
  }
  check(
    "failed pending finalization keeps its durable confirmation marker",
    failedFinalizePending?.agentDonePendingSpoolKey &&
      failedFinalizeHeld?.agentDonePendingSpoolKey ===
        failedFinalizePending.agentDonePendingSpoolKey &&
      !failedFinalizeDiskTask,
    JSON.stringify({
      before: failedFinalizePending,
      held: failedFinalizeHeld,
      diskTask: failedFinalizeDiskTask,
    }),
  );
  await postTaskTest("fail-saves", { count: 0 });
  const failedFinalizeDeadline = Date.now() + 4000;
  let failedFinalizeTask = hotById(
    await listTasks(h.port),
    failedFinalizeTerm.id,
  );
  while (
    (registryTerminal(failedFinalizeTerm.id)?.agentDonePendingSpoolKey ||
      !failedFinalizeTask) &&
    Date.now() < failedFinalizeDeadline
  ) {
    await sleep(50);
    failedFinalizeTask = hotById(
      await listTasks(h.port),
      failedFinalizeTerm.id,
    );
  }
  check(
    "pending confirmation retries task persistence and completes exactly once",
    failedFinalizeTask?.hotSignalKey ===
      failedFinalizePending?.agentDonePendingSpoolKey &&
      Number.isFinite(failedFinalizeTask?.hotSignalMtimeMs) &&
      registryTerminal(failedFinalizeTerm.id)?.agentDonePendingSpoolKey == null,
    JSON.stringify({
      task: failedFinalizeTask,
      terminal: registryTerminal(failedFinalizeTerm.id),
    }),
  );
  await h.restart();
  await bootReconciled(precommitTerm.id);
  check(
    "retried pending completion remains durable after restart",
    hotById(await listTasks(h.port), failedFinalizeTerm.id)?.hotSignalKey ===
      failedFinalizePending?.agentDonePendingSpoolKey,
    JSON.stringify(await listTasks(h.port)),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${failedFinalizeTerm.id}` }),
  });

  // Boot and live recovery agree that a prompt owned by an exited provider is
  // no longer actionable. Leave a Notification WAL while the fake Claude exits
  // in the down-window; boot must consume it without creating a yellow loop.
  const exitedWaitTerm = await h.createTerminal();
  const exitedWaitViewer = await connectTerminal(h.port, exitedWaitTerm.id);
  await exitedWaitViewer.settle(300, 4000);
  exitedWaitViewer.send("claude\r");
  await exitedWaitViewer.waitFor(/BOOT-RECONCILE-CLAUDE/, 6000);
  const exitedWaitInvocation = registryTerminal(
    exitedWaitTerm.id,
  )?.agentInvocationToken;
  const exitedWaitPid = Number(
    fsSync.readFileSync(path.join(fakeAgentDir, "default.pid"), "utf8"),
  );
  exitedWaitViewer.send("EXIT-DURING-BOOT\r");
  await h.stop();
  const exitedWaitSpool = writeSpool(
    "waiting-after-provider-exit",
    sigUrl(
      exitedWaitTerm.id,
      "claude-notification",
      exitedWaitInvocation,
    ),
    '{"hook_event_name":"Notification"}',
  );
  const exitedWaitDeadline = Date.now() + 4000;
  while (Date.now() < exitedWaitDeadline) {
    try {
      process.kill(exitedWaitPid, 0);
      await sleep(50);
    } catch {
      break;
    }
  }
  await h.start();
  const exitedWaitReplayDeadline = Date.now() + 3000;
  while (
    fsSync.existsSync(exitedWaitSpool) &&
    Date.now() < exitedWaitReplayDeadline
  ) {
    await sleep(50);
  }
  check(
    "boot waiting WAL is consumed without a stale prompt after provider exit",
    !fsSync.existsSync(exitedWaitSpool) &&
      !hotById(await listTasks(h.port), exitedWaitTerm.id),
    JSON.stringify({
      terminal: registryTerminal(exitedWaitTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );

  // Fractional APFS mtimes can order two outcomes inside one integer
  // millisecond. The durable task token stays integer, but the boot cohort
  // assigns a stable +1 sequence so the later waiting outcome supersedes done.
  const fractionalTerm = await h.createTerminal();
  await h.stop();
  const fractionalDone = writeSpool(
    "fractional-done",
    sigUrl(fractionalTerm.id, "done"),
    "",
  );
  const fractionalWait = writeSpool(
    "fractional-wait",
    sigUrl(fractionalTerm.id, "waiting"),
    "",
  );
  const fractionalBase = Date.now() - 100;
  fsSync.utimesSync(
    fractionalDone,
    (fractionalBase + 0.25) / 1000,
    (fractionalBase + 0.25) / 1000,
  );
  fsSync.utimesSync(
    fractionalWait,
    (fractionalBase + 0.75) / 1000,
    (fractionalBase + 0.75) / 1000,
  );
  await h
    .start({ REPORT_VIEWER_TEST_CRASH_AFTER_SPOOL_TASK: "1" })
    .catch(() => {});
  const fractionalCrashServer = h.proc;
  // The seam fires inside boot replay, i.e. only after the restore barrier.
  const fractionalSeamFired = await settleCrashSeam(fractionalCrashServer);
  check(
    "same-ms replay crashes after only the first task-side commit",
    fractionalSeamFired &&
      fsSync.existsSync(fractionalDone) &&
      fsSync.existsSync(fractionalWait),
    JSON.stringify({
      exitCode: fractionalCrashServer?.exitCode,
      signalCode: fractionalCrashServer?.signalCode,
      files: spoolFiles(spoolDir),
    }),
  );
  await h.start();
  const fractionalDeadline = Date.now() + 3000;
  while (
    (fsSync.existsSync(fractionalDone) ||
      fsSync.existsSync(fractionalWait)) &&
    Date.now() < fractionalDeadline
  ) {
    await sleep(50);
  }
  const fractionalTask = hotById(
    await listTasks(h.port),
    fractionalTerm.id,
  );
  check(
    "same-millisecond boot ordering survives a crash between cohort records",
    !fsSync.existsSync(fractionalDone) &&
      !fsSync.existsSync(fractionalWait) &&
      fractionalTask?.hotType === "waiting-for-input" &&
      fractionalTask?.hotEpisodeTs === fractionalBase + 1,
    JSON.stringify({ task: fractionalTask, files: spoolFiles(spoolDir) }),
  );
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${fractionalTerm.id}` }),
  });

  // A replacement Claude SessionStart can arrive while strict replay awaits the
  // boot barrier. Revalidate after the await so the old Stop cannot complete
  // from the replacement session's idle footer/provider evidence.
  const replacedTerm = await h.createTerminal({ cols: 100, rows: 24 });
  const replacedViewer = await connectTerminal(h.port, replacedTerm.id);
  await replacedViewer.settle(300, 4000);
  replacedViewer.send("claude unavailable\r");
  await replacedViewer.waitFor(/BOOT-STRICT-unavailable/, 6000);
  const replacedInvocation = registryTerminal(
    replacedTerm.id,
  )?.agentInvocationToken;
  const replacedOldSession = "55555555-5555-4555-8555-555555555555";
  const replacedNewSession = "66666666-6666-4666-8666-666666666666";
  const replacedOldTask = "replaced-old-task";
  const replacedOldTranscript = createClaudeTranscript(
    replacedOldSession,
    replacedOldTask,
  );
  const replacedNewTranscript = createClaudeTranscript(
    replacedNewSession,
    "replaced-new-task",
  );
  await fetch(
    sigUrl(replacedTerm.id, "claude-session-start", replacedInvocation),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: replacedOldSession,
        transcript_path: replacedOldTranscript,
        cwd: os.homedir(),
        source: "startup",
      }),
    },
  );
  await h.stop();
  const replacedSpool = writeSpool(
    "old-stop-before-replacement",
    sigUrl(replacedTerm.id, "stop", replacedInvocation),
    JSON.stringify({
      hook_event_name: "Stop",
      session_id: replacedOldSession,
      transcript_path: replacedOldTranscript,
      background_tasks: [{ id: replacedOldTask, status: "running" }],
      session_crons: [],
      _report_viewer_transcript_bytes:
        fsSync.statSync(replacedOldTranscript).size,
      last_assistant_message: "Implemented and verified the requested change.",
    }),
  );
  await h.start({
    REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS: "1800",
  });
  const replacementResponse = await fetch(
    sigUrl(replacedTerm.id, "claude-session-start", replacedInvocation),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: replacedNewSession,
        transcript_path: replacedNewTranscript,
        cwd: os.homedir(),
        source: "resume",
      }),
    },
  );
  const replacedDeadline = Date.now() + 4000;
  while (
    fsSync.existsSync(replacedSpool) &&
    Date.now() < replacedDeadline
  ) {
    await sleep(50);
  }
  check(
    "boot replay drops an old Stop after replacement-session identity wins the await",
    replacementResponse.ok &&
      !fsSync.existsSync(replacedSpool) &&
      !hotById(await listTasks(h.port), replacedTerm.id) &&
      registryTerminal(replacedTerm.id)?.agentResume?.sessionId ===
        replacedNewSession,
    JSON.stringify({
      replacementStatus: replacementResponse.status,
      terminal: registryTerminal(replacedTerm.id),
      files: spoolFiles(spoolDir),
    }),
  );

  // Pin the live-queue cap with a small test-only bound. Five retryable 503s
  // must not starve the sixth, newest actionable record forever.
  await h.restart({ REPORT_VIEWER_SIGNAL_SPOOL_MAX: "5" });
  const blockedLiveTerm = await h.createTerminal();
  const newestLiveTerm = await h.createTerminal();
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/arm-agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: newestLiveTerm.id, kind: "claude" }),
  });
  const liveOverflowBase = Date.now() - 100;
  const blockedLiveFiles = [];
  for (let i = 0; i < 5; i += 1) {
    const file = writeSpool(
      `live-overflow-blocked-${i}`,
      sigUrl(blockedLiveTerm.id, "done"),
      "",
    );
    fsSync.utimesSync(
      file,
      (liveOverflowBase + i) / 1000,
      (liveOverflowBase + i) / 1000,
    );
    blockedLiveFiles.push(file);
  }
  const newestLiveSpool = writeSpool(
    "live-overflow-newest",
    sigUrl(newestLiveTerm.id, "waiting"),
    "",
  );
  fsSync.utimesSync(
    newestLiveSpool,
    (liveOverflowBase + 10) / 1000,
    (liveOverflowBase + 10) / 1000,
  );
  const liveOverflowDeadline = Date.now() + 5000;
  let liveOverflowTasks = await listTasks(h.port);
  while (
    (fsSync.existsSync(newestLiveSpool) ||
      !hotById(liveOverflowTasks, newestLiveTerm.id)) &&
    Date.now() < liveOverflowDeadline
  ) {
    await sleep(50);
    liveOverflowTasks = await listTasks(h.port);
  }
  check(
    "bounded live WAL retry prunes overflow instead of starving the newest record",
    !fsSync.existsSync(newestLiveSpool) &&
      hotById(liveOverflowTasks, newestLiveTerm.id)?.hotType ===
        "waiting-for-input" &&
      blockedLiveFiles.filter((file) => fsSync.existsSync(file)).length === 4,
    JSON.stringify({
      files: spoolFiles(spoolDir),
      task: hotById(liveOverflowTasks, newestLiveTerm.id),
    }),
  );
  for (const file of blockedLiveFiles) fsSync.rmSync(file, { force: true });
  await fetch(`http://127.0.0.1:${h.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${newestLiveTerm.id}` }),
  });
  await h.restart();

  // The spool is INERT unless the spawned shell actually inherits the spool dir.
  // The original probe passed the env explicitly to rv-signal-post and so could not
  // catch a missing spawn-env wire (which was in fact missing on the ptyhost path).
  // Prove it end-to-end: ask a real (default ptyhost) shell to echo the var.
  const wsc = await connectTerminal(h.port, liveTerm.id);
  await wsc.settle(700, 4000);
  wsc.send('printf "SPOOLENVOUT<%s>\\n" "$REPORT_VIEWER_SIGNAL_SPOOL_DIR"\r');
  await wsc.waitFor(/SPOOLENVOUT<[^>]*signal-spool[^>]*>/, 6000).catch(() => {});
  check(
    "spawned shell inherits REPORT_VIEWER_SIGNAL_SPOOL_DIR (spawn-env wired)",
    /SPOOLENVOUT<[^>]*signal-spool[^>]*>/.test(wsc.bytes),
    wsc.bytes.slice(-140),
  );
  wsc.close();

  // ---- 3) boot replay end-to-end --------------------------------------------
  // Terminals that will still exist after the restart (registry-persisted).
  const tDone = await h.createTerminal();
  const tWait = await h.createTerminal();
  const tStaleStop = await h.createTerminal();
  const tWaitResume = await h.createTerminal();
  const tRun = await h.createTerminal();
  const tChild = await h.createTerminal();
  const tTtl = await h.createTerminal();
  const tNl = await h.createTerminal(); // a Stop body with raw newlines (first-newline slice)
  const tNotifChild = await h.createTerminal(); // Notification with agent_id → child, drop
  const tCodexChild = await h.createTerminal(); // legacy codex notify, child thread → drop
  const ghostId = "00000000-0000-4000-8000-000000000000"; // never created

  const staleSessionStart = await fetch(
    sigUrl(tStaleStop.id, "claude-session-start"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: CLAUDE_SESSION_ID,
        transcript_path: claudeTranscript,
        cwd: os.homedir(),
        source: "startup",
        model: "claude-opus-4-8",
        permission_mode: "bypassPermissions",
      }),
    },
  );
  check(
    "spool fixture binds a trusted Claude transcript before the outage",
    staleSessionStart.ok,
  );
  await sleep(300); // let prior live-delivery OS helper writes drain
  fsSync.writeFileSync(osLogPath, "");
  let osLogBeforeBootRecovery = "";
  try {
    osLogBeforeBootRecovery = fsSync.readFileSync(osLogPath, "utf8");
  } catch {
    /* absent = empty baseline */
  }

  // Simulate the down-window: server off, then a pile of spooled signals lands.
  await h.stop();
  // The terminal evidence itself can be written while the server is down, so
  // terminals.json still carries the older transcriptBytes snapshot. The fenced
  // Stop must validate against the current trusted file size while reading only
  // through this exact hook-time boundary.
  fsSync.appendFileSync(
    claudeTranscript,
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      sessionId: CLAUDE_SESSION_ID,
      content: taskNotification("stale-spooled-task", "completed"),
    }) + "\n",
  );
  const downWindowStopOffset = fsSync.statSync(claudeTranscript).size;
  fsSync.appendFileSync(
    claudeTranscript,
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      sessionId: CLAUDE_SESSION_ID,
      content: taskNotification("post-fence-task", "completed"),
    }) + "\n",
  );
  writeSpool("done", sigUrl(tDone.id, "stop"), '{"hook_event_name":"Stop","background_tasks":[],"session_crons":[]}');
  writeSpool("wait", sigUrl(tWait.id, "claude-notification"), '{"hook_event_name":"Notification"}');
  writeSpool(
    "stale-stop",
    sigUrl(tStaleStop.id, "stop"),
    JSON.stringify({
      hook_event_name: "Stop",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      background_tasks: [{ id: "stale-spooled-task", status: "pending" }],
      session_crons: [],
      last_assistant_message: "Implemented and verified the requested change.",
      _report_viewer_transcript_bytes: downWindowStopOffset,
    }),
  );
  const waitResumeStart = writeSpool(
    "wait-resume-1",
    sigUrl(tWaitResume.id, "claude-notification"),
    '{"hook_event_name":"Notification"}',
  );
  const waitResumeEnd = writeSpool(
    "wait-resume-2",
    sigUrl(tWaitResume.id, "stop"),
    '{"hook_event_name":"Stop","background_tasks":[{"status":"running"}]}',
  );
  const replayOrderBase = Date.now() - 2000;
  fsSync.utimesSync(waitResumeStart, replayOrderBase / 1000, replayOrderBase / 1000);
  fsSync.utimesSync(waitResumeEnd, (replayOrderBase + 1000) / 1000, (replayOrderBase + 1000) / 1000);
  writeSpool("run", sigUrl(tRun.id, "stop"), '{"hook_event_name":"Stop","background_tasks":[{"status":"running"}]}');
  writeSpool("child", sigUrl(tChild.id, "stop"), '{"hook_event_name":"Stop","agent_id":"child-1"}');
  writeSpool("ghost", sigUrl(ghostId, "stop"), '{"hook_event_name":"Stop"}');
  // A PRETTY-PRINTED Stop body (structural newlines) — the spool splits on the
  // FIRST newline only (that boundary is the url), so a multi-line body must survive
  // as valid JSON. (Raw newlines INSIDE a JSON string would be invalid JSON.)
  writeSpool("nl", sigUrl(tNl.id, "stop"), '{\n  "hook_event_name": "Stop",\n  "last_assistant_message": "recovered ok"\n}');
  // A Notification carrying agent_id is a CHILD permission prompt — must not surface.
  writeSpool("notifchild", sigUrl(tNotifChild.id, "claude-notification"), '{"hook_event_name":"Notification","agent_id":"kid"}');
  // A legacy codex notify for a non-owned/child thread — the provenance guard drops it.
  writeSpool("codexchild", sigUrl(tCodexChild.id, "legacy-done"), '{"type":"agent-turn-complete","thread-id":"some-child-thread","last-assistant-message":"child done"}');
  const ttlFile = writeSpool("ttl", sigUrl(tTtl.id, "stop"), '{"hook_event_name":"Stop"}');
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  fsSync.utimesSync(ttlFile, old, old); // older than the 24h TTL → dropped
  check("spool has 12 pending before boot", spoolFiles(spoolDir).length === 12);

  await h.start();
  // Boot replay works through the cohort only after the restore barrier and
  // unlinks each record last, after its task/cursor commit (or its drop). An
  // empty spool is therefore the replay's own completion signal: every check
  // below, the negative ones included, reads the settled outcome rather than
  // whatever a fixed 400ms sleep happened to catch. That 400ms stays as a floor
  // (atLeast), so the "did NOT surface" and boot-silent reads never come
  // earlier than they used to on a host whose barrier settles sooner.
  const cohortReplayMs = await atLeast(
    400,
    until(() => spoolFiles(spoolDir).length === 0, 15_000),
  );
  let tasks = await listTasks(h.port);

  const done = hotById(tasks, tDone.id);
  check("completion recovered as an open hot loop", !!done && done.state === "open" && done.hotType === "completion");
  check("recovered completion carries recoveredPulse (FE fires the arrival pulse the boot snapshot else swallows)", done?.recoveredPulse === true);
  const wait = hotById(tasks, tWait.id);
  check("waiting recovered as waiting-for-input loop", !!wait && wait.state === "open" && wait.hotType === "waiting-for-input");
  check("recovered waiting carries recoveredPulse", wait?.recoveredPulse === true);
  check(
    "down-window transcript proof recovers a fenced stale-background Stop across restart",
    hotById(tasks, tStaleStop.id)?.hotType === "completion" &&
      hotById(tasks, tStaleStop.id)?.recoveredPulse === true,
    JSON.stringify(hotById(tasks, tStaleStop.id)),
  );
  check(
    "a later spooled running outcome clears an earlier recovered waiting loop",
    !hotById(tasks, tWaitResume.id),
  );
  const nl = hotById(tasks, tNl.id);
  check("multi-line Stop body still resolves (first-newline slice)", !!nl && nl.hotType === "completion");
  check("running payload did NOT surface a loop", !hotById(tasks, tRun.id));
  check("child agent_id payload did NOT surface a loop", !hotById(tasks, tChild.id));
  check("Notification with agent_id did NOT surface a loop", !hotById(tasks, tNotifChild.id));
  check("legacy codex notify for a non-owned thread did NOT surface a loop", !hotById(tasks, tCodexChild.id));
  check("foreign terminal did NOT surface a loop", !hotById(tasks, ghostId));
  check("TTL-expired spool did NOT surface a loop", !hotById(tasks, tTtl.id));
  check(
    "spool fully drained after boot",
    spoolFiles(spoolDir).length === 0,
    JSON.stringify({ replayMs: cohortReplayMs, files: spoolFiles(spoolDir) }),
  );
  const hotCount = tasks.filter((t) => t.lane === "hot").length;
  check("exactly four loops recovered", hotCount === 4);

  // ---- 4) boot-silent: no OS push fired for the recovery --------------------
  let osLog = "";
  try {
    osLog = fsSync.readFileSync(osLogPath, "utf8");
  } catch {
    /* absent = definitely silent */
  }
  check(
    "recovery fired no additional OS push (boot-silent)",
    osLog === osLogBeforeBootRecovery,
  );

  // ---- 5) idempotent across a SECOND restart (no dup, no re-buzz) -----------
  await h.restart();
  // Read after everything boot can do before the 30s floor tick: the restore
  // barrier settles and the (empty) cohort replay runs behind it. The old
  // 400ms read stays as a floor under these no-resurrection checks.
  await atLeast(400, bootReconciled(tDone.id));
  tasks = await listTasks(h.port);
  check("second restart keeps exactly four loops (no resurrection)", tasks.filter((t) => t.lane === "hot").length === 4);
  check("second restart adds no spool", spoolFiles(spoolDir).length === 0);
  // Keep the recovery-origin marker durable: a crash after spool unlink but
  // before any browser snapshot must not erase the only signal that the badge
  // should pulse. The FE's id@createdAt localStorage ledger suppresses a repeat
  // for browsers that already observed this same loop.
  check(
    "recoveredPulse survives a plain reload until the recovered loop is disposed",
    hotById(tasks, tDone.id)?.recoveredPulse === true,
  );

  // Crash after the recovered task commit but before the spool unlink. The next
  // boot restores the task and replays the still-present spool. That replay is
  // idempotent and keeps recoveredPulse on the existing loop.
  const tPulseCrash = await h.createTerminal();
  await h.stop();
  writeSpool(
    "pulse-crash",
    sigUrl(tPulseCrash.id, "stop"),
    '{"hook_event_name":"Stop","background_tasks":[],"session_crons":[]}',
  );
  await h
    .start({ REPORT_VIEWER_TEST_CRASH_AFTER_SPOOL_TASK: "1" })
    .catch(() => {});
  const pulseCrashServer = h.proc;
  const pulseSeamFired = await settleCrashSeam(pulseCrashServer);
  check(
    "spool crash seam leaves the committed task and unlinked recovery record",
    pulseSeamFired &&
      spoolFiles(spoolDir).length === 1,
  );
  await h.start();
  const pulseReplayDeadline = Date.now() + 3000;
  while (
    spoolFiles(spoolDir).length &&
    Date.now() < pulseReplayDeadline
  ) {
    await sleep(50);
  }
  tasks = await listTasks(h.port);
  check(
    "replayed existing task regains recoveredPulse after pre-client crash",
    hotById(tasks, tPulseCrash.id)?.recoveredPulse === true &&
      spoolFiles(spoolDir).length === 0,
    JSON.stringify(hotById(tasks, tPulseCrash.id)),
  );

  // ---- 6) the hot-lane RECONCILE FLOOR (self-heal + no-resurrect) -----------
  // The notif store re-creates a finished terminal's card via its reconcile floor,
  // but the hot lane had no equal — so a finish the live transition missed left a
  // card and NO wake (the 2026-08-18 friction report). The floor now surfaces the wake to match,
  // watermarked so a cleared wake is never resurrected while the terminal sits finished.
  {
    const post = (p, body) =>
      fetch(`http://127.0.0.1:${h.port}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then((r) => r.json());
    const ft = await h.createTerminal();
    const hotOf = async () => hotById(await listTasks(h.port), ft.id);

    // Drive a live finish through the state machine — the live path creates the wake
    // AND sets the watermark.
    await post("/api/notifications/_test/agent-activity", { id: ft.id, state: "finished" });
    check("floor: live finish creates a wake (baseline)", (await hotOf())?.state === "open");

    // The user clears it (submitted a line / done). The terminal still sits finished.
    await post("/api/tasks/done", { id: `hot:${ft.id}` });
    check("floor: cleared wake is gone", !(await hotOf()));

    // FLOOR with the watermark intact: the episode was already surfaced → NO resurrect.
    const noop = await post("/api/tasks/_test/hot-floor", {});
    check("floor: NO-RESURRECT — floor does not re-create a cleared wake (watermark)",
      Array.isArray(noop.surfaced) && !noop.surfaced.includes(ft.id) && !(await hotOf()));

    const duplicateWait = await h.createTerminal();
    await post("/api/notifications/_test/agent-activity", {
      id: duplicateWait.id,
      state: "waiting",
    });
    const firstWaitTask = hotById(
      await listTasks(h.port),
      duplicateWait.id,
    );
    await post("/api/notifications/_test/agent-activity", {
      id: duplicateWait.id,
      state: "waiting",
    });
    const duplicateWaitActivityTs = Date.parse(
      registryTerminal(duplicateWait.id)?.activity?.updatedAt,
    );
    await post("/api/tasks/done", { id: `hot:${duplicateWait.id}` });
    const afterDuplicateWaitClear = await post(
      "/api/tasks/_test/hot-floor",
      {},
    );
    check(
      "floor: a duplicate same-state wait timestamp cannot resurrect its cleared episode",
      duplicateWaitActivityTs > firstWaitTask?.hotEpisodeTs &&
        !hotById(await listTasks(h.port), duplicateWait.id) &&
        !afterDuplicateWaitClear.surfaced.includes(duplicateWait.id),
      JSON.stringify({
        firstEpisode: firstWaitTask?.hotEpisodeTs,
        duplicateWaitActivityTs,
        floor: afterDuplicateWaitClear,
      }),
    );

    // SELF-HEAL: a fresh terminal is persisted finished while the hot ingress is
    // deliberately omitted — no task, history tombstone, or watermark exists.
    const missed = await h.createTerminal();
    await post("/api/tasks/_test/missed-hot-activity", {
      id: missed.id,
      state: "finished",
    });
    const heal = await post("/api/tasks/_test/hot-floor", {});
    check("floor: SELF-HEAL — a finish with no watermark surfaces a wake",
      heal.surfaced.includes(missed.id) &&
        hotById(await listTasks(h.port), missed.id)?.state === "open");

    // And immediately idempotent: the watermark it just set blocks a second create.
    const again = await post("/api/tasks/_test/hot-floor", {});
    check("floor: self-healed wake is not re-surfaced on the next sweep",
      !again.surfaced.includes(missed.id));

    const cooled = await h.createTerminal();
    await post("/api/notifications/_test/agent-activity", {
      id: cooled.id,
      state: "finished",
    });
    await post("/api/tasks/pick", { id: `hot:${cooled.id}` });
    const accountedCool = await post("/api/tasks/_test/hot-floor", {
      forgetWatermark: [cooled.id],
    });
    const cooledTask = hotById(await listTasks(h.port), cooled.id);
    check(
      "floor: a cool-owned episode is accounted without falsely reporting a hot surface",
      cooledTask?.lane === "cool" &&
        !accountedCool.surfaced.includes(cooled.id),
      JSON.stringify({ task: cooledTask, floor: accountedCool }),
    );
    await post("/api/tasks/done", { id: `hot:${cooled.id}` });
    await kill9AndStart();
    const afterCoolClear = await post("/api/tasks/_test/hot-floor", {});
    check(
      "floor: clearing that cool owner cannot resurrect its accounted episode",
      !hotById(await listTasks(h.port), cooled.id) &&
        !afterCoolClear.surfaced.includes(cooled.id),
    );
  }

  // ---- 7) crash durability: task first, watermark second ------------------
  // tasks.json is debounced while terminals.json is synchronous. The old order
  // could persist the watermark, lose the task on SIGKILL, and then make the
  // floor permanently refuse to heal it. Exercise both birth paths with an
  // immediate hard kill, plus the inverse no-resurrect clear ordering.
  {
    const post = (p, body) =>
      fetch(`http://127.0.0.1:${h.port}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then((r) => r.json());

    const liveCrash = await h.createTerminal();
    await post("/api/notifications/_test/agent-activity", {
      id: liveCrash.id,
      state: "finished",
    });
    check(
      "durability: live finish is visible before SIGKILL",
      hotById(await listTasks(h.port), liveCrash.id)?.state === "open",
    );
    await kill9AndStart();
    check(
      "durability: live finish survives immediate SIGKILL + restart",
      hotById(await listTasks(h.port), liveCrash.id)?.state === "open",
    );

    const floorCrash = await h.createTerminal();
    await post("/api/tasks/_test/missed-hot-activity", {
      id: floorCrash.id,
      state: "finished",
    });
    const floorBirth = await post("/api/tasks/_test/hot-floor", {});
    check(
      "durability: floor self-heal is visible before SIGKILL",
      floorBirth.surfaced.includes(floorCrash.id) &&
        hotById(await listTasks(h.port), floorCrash.id)?.state === "open",
    );
    await kill9AndStart();
    check(
      "durability: floor self-heal survives immediate SIGKILL + restart",
      hotById(await listTasks(h.port), floorCrash.id)?.state === "open",
    );

    await post("/api/tasks/done", { id: `hot:${floorCrash.id}` });
    await kill9AndStart();
    const afterClearFloor = await post("/api/tasks/_test/hot-floor", {});
    check(
      "durability: acknowledged clear survives SIGKILL and floor does not resurrect it",
      !hotById(await listTasks(h.port), floorCrash.id) &&
        !afterClearFloor.surfaced.includes(floorCrash.id),
      JSON.stringify(afterClearFloor),
    );

    // Harder inverse ordering: crash the floor after tasks.json contains the
    // repaired loop but before terminals.json receives its watermark. On the
    // next boot the user can see and clear that task immediately. The clear
    // must first commit the task's exact episode watermark, or another crash +
    // floor would resurrect the acknowledged loop.
    const splitCommit = await h.createTerminal();
    await post("/api/tasks/_test/missed-hot-activity", {
      id: splitCommit.id,
      state: "finished",
    });
    const splitCommitServer = h.proc;
    await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/hot-floor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        crashAfterTaskPersist: true,
      }),
    }).catch(() => null);
    const splitCommitSeamFired = await settleCrashSeam(splitCommitServer);
    await h.start();
    check(
      "durability: split floor commit restores the already-durable task",
      splitCommitSeamFired &&
        hotById(await listTasks(h.port), splitCommit.id)?.state === "open",
    );
    await post("/api/tasks/done", { id: `hot:${splitCommit.id}` });
    await kill9AndStart();
    const afterSplitClearFloor = await post("/api/tasks/_test/hot-floor", {});
    check(
      "durability: clear after a split commit persists watermark first and never resurrects",
      !hotById(await listTasks(h.port), splitCommit.id) &&
        !afterSplitClearFloor.surfaced.includes(splitCommit.id),
      JSON.stringify(afterSplitClearFloor),
    );

    const splitSleep = await h.createTerminal();
    await post("/api/tasks/_test/missed-hot-activity", {
      id: splitSleep.id,
      state: "finished",
    });
    const splitSleepServer = h.proc;
    await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/hot-floor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        crashAfterTaskPersist: true,
      }),
    }).catch(() => null);
    const splitSleepSeamFired = await settleCrashSeam(splitSleepServer);
    await h.start();
    await post("/api/tasks/sleep-terminal", {
      terminalId: splitSleep.id,
      date: Date.now() + 60 * 60 * 1000,
    });
    await kill9AndStart();
    const afterSplitSleepFloor = await post("/api/tasks/_test/hot-floor", {});
    const sleptAfterSplit = hotById(await listTasks(h.port), splitSleep.id);
    check(
      "durability: sleep after a split commit stays asleep and floor does not reopen it",
      splitSleepSeamFired &&
        sleptAfterSplit?.state === "asleep" &&
        !afterSplitSleepFloor.surfaced.includes(splitSleep.id),
      JSON.stringify({ task: sleptAfterSplit, floor: afterSplitSleepFloor }),
    );

    // First post-rollout/manual sleep can also mint the hot task from scratch
    // while the terminal is already finished and its episode watermark is
    // absent. Bind that episode before creating the asleep task; otherwise the
    // very next floor treats the same finish as missed and wakes it immediately.
    const directSleep = await h.createTerminal();
    await post("/api/notifications/_test/agent-activity", {
      id: directSleep.id,
      state: "finished",
    });
    await post("/api/tasks/done", { id: `hot:${directSleep.id}` });
    await h.stop();
    const registryPath = path.join(h.stateDir, "terminals.json");
    const registry = JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
    const directSleepRegistry = registry.terminals?.find(
      (entry) => entry.id === directSleep.id,
    );
    if (directSleepRegistry) directSleepRegistry.hotLastFinishTs = null;
    fsSync.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    await h.start();
    const directSleepServer = h.proc;
    await fetch(`http://127.0.0.1:${h.port}/api/tasks/sleep-terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        terminalId: directSleep.id,
        date: Date.now() + 60 * 60 * 1000,
        crashAfterTaskPersist: true,
      }),
    }).catch(() => null);
    const directSleepSeamFired = await settleCrashSeam(directSleepServer);
    await h.start();
    const afterDirectSleepFloor = await post("/api/tasks/_test/hot-floor", {});
    const directSleepTask = hotById(await listTasks(h.port), directSleep.id);
    check(
      "durability: a direct sleep survives its split commit and the floor repairs without waking it",
      directSleepSeamFired &&
        directSleepTask?.state === "asleep" &&
        Number.isFinite(directSleepTask?.hotEpisodeTs) &&
        !afterDirectSleepFloor.surfaced.includes(directSleep.id),
      JSON.stringify({ task: directSleepTask, floor: afterDirectSleepFloor }),
    );
  }
} finally {
  await h.shutdown();
  fsSync.rmSync(unitSpool, { recursive: true, force: true });
  fsSync.rmSync(osLogDir, { recursive: true, force: true });
  fsSync.rmSync(binDir, { recursive: true, force: true });
  fsSync.rmSync(fakeAgentDir, { recursive: true, force: true });
  fsSync.rmSync(claudeTranscriptRoot, { recursive: true, force: true });
}

finish("probe-signal-spool");
