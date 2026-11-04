// Real SQLite and Claude profile fixtures for the recovery trust boundary, the
// ask-mode success path's NOTICE env (phase 0 increment 0.11), and (4.12) the
// claim seeding against a live duplicate plus the timer-driven bootstrap
// retry's async reads, on a fake process table and the real activity machine.
// No server boot or access to the user's provider state or terminal registry.
import { execFile as realExecFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fsSync from "node:fs";
import path from "node:path";
import { createAgentRecovery } from "../agent-recovery.js";
import { PS_TREE_ARGS } from "../agent-process.js";
import { buildAgentResumeLaunch } from "../agent-resume.js";
import { createPlatform, useDefaultPlatform } from "../platform.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const root = tmpDir("agent-recovery", { reap: true });
const previousDb = process.env.REPORT_VIEWER_CODEX_STATE_DB;
const previousClaudeConfig = process.env.CLAUDE_CONFIG_DIR;
const previousClaudeTranscripts = process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT;
const previousCodexTranscripts = process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT;
const sessionId = "11111111-2222-4333-8444-555555555555";
const otherId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const transcriptRoot = path.join(root, "sessions");
const transcriptPath = path.join(transcriptRoot, `rollout-${sessionId}.jsonl`);
const now = Date.now();
const { readCodexThreadState } = createAgentRecovery({
  registry: { terminals: new Map(), saveTerminalRegistry() {} },
  host: {},
});
let writer = null;

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlite(database, sql) {
  return execFileSync("sqlite3", [database, sql], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function seedDatabase(database) {
  sqlite(database, [
    "PRAGMA journal_mode=WAL;",
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, model_provider TEXT,",
    "cwd TEXT, sandbox_policy TEXT, approval_mode TEXT, model TEXT,",
    "reasoning_effort TEXT, updated_at INTEGER, updated_at_ms INTEGER);",
    "INSERT INTO threads VALUES (",
    [
      sessionId, transcriptPath, "openai", root,
      JSON.stringify({ type: "disabled" }), "never", "gpt-6-sol", "high",
    ].map(sqlString).join(","),
    `,${Math.floor(now / 1000)},${now});`,
    "PRAGMA wal_checkpoint(TRUNCATE);",
  ].join(" "));
}

function removeCheckpointedSidecars(database) {
  // Only our closed fixture, after TRUNCATE checkpoint: committed data is
  // already in the main database, so removing these cannot discard a write.
  const wal = `${database}-wal`;
  if (fsSync.existsSync(wal) && fsSync.statSync(wal).size !== 0) {
    throw new Error("Fixture WAL was not checkpointed");
  }
  fsSync.rmSync(wal, { force: true });
  fsSync.rmSync(`${database}-shm`, { force: true });
}

function read(database, id = sessionId) {
  process.env.REPORT_VIEWER_CODEX_STATE_DB = database;
  return readCodexThreadState(id);
}

async function openWalWriter(database) {
  const child = spawn("sqlite3", [database], { stdio: ["pipe", "pipe", "pipe"] });
  writer = child;
  await new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error("Fixture writer timed out")), 2000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture writer exited early (${code}): ${errors}`));
    });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("WAL_READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stdin.write([
      ".bail on",
      "PRAGMA wal_autocheckpoint=0;",
      "UPDATE threads SET model='gpt-6-astra', reasoning_effort='ultra';",
      ".print WAL_READY",
      "",
    ].join("\n"));
  });
  return child;
}

async function stopWriter() {
  if (!writer) return;
  const child = writer;
  writer = null;
  if (child.exitCode == null && child.signalCode == null) {
    const stopped = once(child, "exit");
    child.kill("SIGKILL");
    await stopped;
  }
}

function probeClaudeProfiles() {
  const sharedHome = path.join(root, "claude-shared");
  const assignedHome = path.join(root, "claude-profile");
  const absentHome = path.join(root, "claude-absent");
  const projectsRoot = path.join(sharedHome, "projects");
  const project = path.join(projectsRoot, "fixture-project");
  const procStart = execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
    encoding: "utf8",
  }).trim();
  const pidMap = { pid: process.pid, sessionId, cwd: root, procStart, status: "idle" };
  fsSync.mkdirSync(path.join(sharedHome, "sessions"), { recursive: true });
  fsSync.mkdirSync(path.join(assignedHome, "sessions"), { recursive: true });
  fsSync.mkdirSync(project, { recursive: true });
  const sharedTranscript = path.join(project, `${sessionId}.jsonl`);
  fsSync.writeFileSync(sharedTranscript, "{}\n");
  fsSync.writeFileSync(path.join(sharedHome, "sessions", `${process.pid}.json`),
    JSON.stringify({ ...pidMap, sessionId: otherId }));
  const assignedMap = path.join(assignedHome, "sessions", `${process.pid}.json`);
  fsSync.writeFileSync(assignedMap, JSON.stringify(pidMap));
  process.env.CLAUDE_CONFIG_DIR = sharedHome;
  delete process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT;

  const recovery = createAgentRecovery({
    registry: { terminals: new Map(), saveTerminalRegistry() {} }, host: {},
    claudeConfigDirForSession(session) {
      if (session?.id === "managed") return assignedHome;
      if (session?.id === "absent") return absentHome;
      if (session?.id === "denied") return false;
      if (session?.id === "null-profile") return null;
      if (session?.id === "relative") return "../claude-profile";
      if (session?.id === "throws") throw new Error("Assignment unavailable");
      return undefined;
    },
  });
  check("unmanaged Claude terminals retain the shared PID-map lookup",
    recovery.readTrustedClaudePidMap(process.pid, { id: "unmanaged" })?.sessionId === otherId);
  check("managed Claude terminals read only their assigned profile's PID map",
    recovery.readTrustedClaudePidMap(process.pid, { id: "managed" })?.sessionId === sessionId);
  check("terminal-supplied profile fields cannot override the trusted broker",
    recovery.readTrustedClaudePidMap(process.pid,
      { id: "unmanaged", claudeConfigDir: assignedHome })?.sessionId === otherId);
  for (const id of ["absent", "denied", "null-profile", "relative", "throws"]) {
    check(`Claude profile ${id} fails closed without shared-account fallback`,
      recovery.readTrustedClaudePidMap(process.pid, { id }) === null);
  }
  const discovered = recovery.discoverClaudeResume({ id: "managed" }, process.pid);
  check("profile PID discovery keeps transcripts inside the canonical shared history",
    discovered?.session_id === sessionId && discovered.transcript_path === sharedTranscript);
  fsSync.writeFileSync(assignedMap, JSON.stringify({ ...pidMap, procStart: "Jan 1 2000 00:00:00" }));
  check("assigned profiles retain the PID-incarnation identity check",
    recovery.readTrustedClaudePidMap(process.pid, { id: "managed" }) === null);
}

// Phase 0 increment 0.11: the successful recovery of a Claude session whose
// permission mode was never recorded. Without the owner's assumeYolo it
// resumes in ask mode and carries the NOTICE env next to the command (the
// shell prints it first); with it, the pre-0.11 env exactly (no notice). An
// empty terminal map keeps the live-claim seed off the real process table.
async function probeAskModeRecovery() {
  const ASK_NOTICE = "resumed in ask mode: the original permission mode was not recorded";
  const arm = async ({ resumeAssumeYolo, permissionMode = null }) => {
    const recovery = createAgentRecovery({
      registry: { terminals: new Map(), saveTerminalRegistry() {} },
      host: { broadcastTerminalMessage() {} },
      doneConfirmation: { clearPendingAgentDone() {} },
      ...(resumeAssumeYolo === undefined ? {} : { resumeAssumeYolo }),
    });
    const session = {
      id: "fixture-terminal",
      agentResume: {
        version: 1, provider: "claude", sessionId: otherId, foregroundActive: true,
        cwd: root, model: "claude-opus-4-8", effort: "high", permissionMode,
      },
    };
    const armed = await recovery.armAgentRecoveryForFreshHost(session, { isCurrent: () => true });
    return { armed, session, env: session.agentRecoveryEnv || {} };
  };
  for (const [label, options] of [
    ["the default (no resumeAssumeYolo)", {}],
    ["resumeAssumeYolo false", { resumeAssumeYolo: false }],
  ]) {
    const { armed, session, env } = await arm(options);
    check(`ask-mode recovery (${label}): launches with the NOTICE env beside the command`,
      armed === true && session.agentRecoveryState === "launching" &&
        env.REPORT_VIEWER_AGENT_RESUME_NOTICE === ASK_NOTICE &&
        env.REPORT_VIEWER_AGENT_RESUME_COMMAND?.includes(`'--resume' '${otherId}'`) &&
        !env.REPORT_VIEWER_AGENT_RESUME_COMMAND.includes("--dangerously-skip-permissions") &&
        !env.REPORT_VIEWER_AGENT_RESUME_COMMAND.includes("--permission-mode") &&
        env.REPORT_VIEWER_AGENT_RESUME_CWD === root &&
        /^rv_/.test(env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "") &&
        session.agentResume?.settingsSource === "assumed-ask",
      JSON.stringify({ armed, state: session.agentRecoveryState, env, source: session.agentResume?.settingsSource }));
  }
  {
    const { armed, session, env } = await arm({ resumeAssumeYolo: true });
    check("yolo recovery (resumeAssumeYolo true): the pre-0.11 env exactly, no notice, assumed-yolo",
      armed === true && session.agentRecoveryState === "launching" &&
        JSON.stringify(Object.keys(env)) === JSON.stringify([
          "REPORT_VIEWER_AGENT_RESUME_COMMAND", "REPORT_VIEWER_AGENT_RESUME_CWD", "REPORT_VIEWER_AGENT_INVOCATION_TOKEN",
        ]) &&
        env.REPORT_VIEWER_AGENT_RESUME_COMMAND.endsWith("'--dangerously-skip-permissions'") &&
        session.agentResume?.settingsSource === "assumed-yolo",
      JSON.stringify({ armed, env, source: session.agentResume?.settingsSource }));
  }
  {
    const { armed, env } = await arm({ resumeAssumeYolo: false, permissionMode: "acceptEdits" });
    check("a recorded permission mode recovers with no notice (ask default or not)",
      armed === true && !("REPORT_VIEWER_AGENT_RESUME_NOTICE" in env) &&
        env.REPORT_VIEWER_AGENT_RESUME_COMMAND?.endsWith("'--permission-mode' 'acceptEdits'"),
      JSON.stringify(env));
  }
}

// Phase 4 increment 4.12. Two restored terminals hold one fictional Codex
// UUID; LIVE's daemon still runs that Codex (the fake process table), DORMANT's
// daemon is gone. DORMANT's viewer connects (its fresh-host arm) while the boot
// rederivation's async ps is still out: the arm's synchronous claim seeding
// must bind LIVE first, so DORMANT is blocked duplicate-session and nothing
// launches; only once LIVE's agent and terminal are gone does DORMANT resume,
// once. Then the timer-driven bootstrap retry (the one async-variant caller):
// it binds a live root through async ps + lsof, binds nothing when the
// agent lifecycle moves on while its lsof is out (the read is aborted), and
// binds nothing over a hook that bound a new id while its lsof was out.
// Recovery and the activity machine are the real ones; the platform is a
// darwin adapter whose ps/lsof answer from fixtures (sqlite3 runs for real).
const DUP_ID = "5d0c1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const BOOT_ID = "6e1d2f30-4b5c-4d6e-9f70-8b9c0d1e2f30";

// The case's dir, env, rollouts and Codex state DB, and agent-activity.js.
async function dupCaseFixture() {
  const caseDir = fsSync.realpathSync(fsSync.mkdtempSync(path.join(root, "dup-")));
  const sessionsRoot = path.join(caseDir, "sessions");
  const db = path.join(caseDir, "state_5.sqlite");
  // config.js (agent-activity.js imports it) on a state dir of its own and no
  // env file: the checkout's .env.local never reaches the probe. Once it has
  // loaded, the env rows are its snapshot: the Codex paths are set first.
  for (const spelling of ["SCRIPTORIUM_", "REPORT_VIEWER_"]) {
    process.env[`${spelling}STATE_DIR`] = path.join(caseDir, "state");
    process.env[`${spelling}ENV_FILES`] = path.join(caseDir, "no.env");
  }
  process.env.REPORT_VIEWER_CODEX_STATE_DB = db;
  process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT = sessionsRoot;
  const { createAgentActivity } = await import("../agent-activity.js");
  fsSync.mkdirSync(sessionsRoot);
  const rollout = (id) => {
    const file = path.join(sessionsRoot, `rollout-${id}.jsonl`);
    fsSync.writeFileSync(file, [
      { type: "session_meta", payload: { id, cwd: caseDir } },
      {
        timestamp: new Date(now).toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6-sol", effort: "high", cwd: caseDir, model_provider: "openai", approval_policy: "never",
          sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" },
        },
      },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    return file;
  };
  const dupRollout = rollout(DUP_ID);
  const bootRollout = rollout(BOOT_ID);
  sqlite(db, [
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, model_provider TEXT,",
    "cwd TEXT, sandbox_policy TEXT, approval_mode TEXT, model TEXT,",
    "reasoning_effort TEXT, updated_at INTEGER, updated_at_ms INTEGER);",
    ...[[DUP_ID, dupRollout], [BOOT_ID, bootRollout]].map(([id, file]) => [
      "INSERT INTO threads VALUES (",
      [id, file, "openai", caseDir, JSON.stringify({ type: "disabled" }), "never", "gpt-6-sol", "high"].map(sqlString).join(","),
      `,${Math.floor(now / 1000)},${now});`,
    ].join(" ")),
  ].join(" "));
  return { caseDir, dupRollout, bootRollout, createAgentActivity };
}

// The fake process table behind a darwin adapter: `table` maps a daemon's
// socket to the Codex pid it runs, `openFiles` a pid to its rollout. ctl
// holds the async ps (heldPs answers it) or the async lsof (ctl.holdLsof:
// {done, answer}, answered only by its AbortSignal or the release).
function fakeProcessTable(caseDir) {
  const table = new Map();
  const openFiles = new Map();
  const counts = { psSync: 0, psAsync: 0, lsofSync: 0, lsofAsync: 0, lsofAborted: 0 };
  const ctl = { holdPs: false, heldPs: null, holdLsof: null };
  const treeText = () => [...table].map(([socket, pid], i) => [
    `  ${pid - 20}     1   ${pid - 20}    -1 ??       node ptyhost.js --sock ${socket}`,
    `  ${pid - 10}   ${pid - 20}   ${pid - 10}   ${pid} ttys00${i}  -zsh`,
    `  ${pid}   ${pid - 10}   ${pid}   ${pid} ttys00${i}  node /fx/bin/codex`,
  ].join("\n")).join("\n") + "\n";
  const lsofText = (pid) => `p${pid}\nfcwd\nn${caseDir}\nf5\nn${openFiles.get(pid)}\n`;
  const isTreePs = (cmd, args) => cmd === "ps" && JSON.stringify(args) === JSON.stringify(PS_TREE_ARGS);
  const lsofPid = (args) => (args[0] === "-Fn" && args[1] === "-p" ? Number(args[2]) : null);
  const noProcess = (field) => Object.assign(new Error("lsof: no such process"), { [field]: 1 });
  const fakeSync = (cmd, args, opts) => {
    if (isTreePs(cmd, args)) {
      counts.psSync += 1;
      return treeText();
    }
    if (cmd !== "lsof") return execFileSync(cmd, args, opts);
    if (!openFiles.has(lsofPid(args))) throw noProcess("status");
    counts.lsofSync += 1;
    return lsofText(lsofPid(args));
  };
  const asyncPs = (callback) => {
    counts.psAsync += 1;
    const answer = () => callback(null, treeText(), "");
    if (ctl.holdPs) ctl.heldPs = answer;
    else setImmediate(answer);
  };
  const asyncLsof = (args, opts, callback) => {
    counts.lsofAsync += 1;
    const pid = lsofPid(args);
    const answer = () => (openFiles.has(pid) ? callback(null, lsofText(pid), "") : callback(noProcess("code"), "", ""));
    const held = ctl.holdLsof;
    if (!held) {
      setImmediate(answer);
      return undefined;
    }
    held.answer = answer;
    opts?.signal?.addEventListener("abort", () => {
      counts.lsofAborted += 1;
      callback(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }), "", "");
      held.done();
    }, { once: true });
    return undefined;
  };
  const fakeAsync = (cmd, args, opts, callback) => {
    if (isTreePs(cmd, args)) return asyncPs(callback);
    if (cmd === "lsof") return asyncLsof(args, opts, callback);
    return realExecFile(cmd, args, opts, callback);
  };
  useDefaultPlatform(createPlatform({ platform: "darwin", execFile: fakeAsync, execFileSync: fakeSync, env: { ...process.env } }));
  return { table, openFiles, counts, ctl, socketOf: (session) => path.join(caseDir, `${session.id}.sock`) };
}

// The real recovery and activity machine over two restored terminals that
// both hold DUP_ID; LIVE's daemon is up and runs it.
function dupCaseRecovery(fx, procs) {
  const { caseDir, dupRollout, createAgentActivity } = fx;
  const restored = (id) => ({
    id, host: "ptyhost", cwd: caseDir, createdAt: new Date(now).toISOString(), activity: { state: "idle" }, aiSession: null,
    agentResume: {
      version: 1, provider: "codex", sessionId: DUP_ID, transcriptPath: dupRollout, foregroundActive: true, cwd: caseDir,
      model: "gpt-6-sol", effort: "high", modelProvider: "openai",
    },
    agentLifecycleGeneration: 0, agentRetiredInvocationTokens: new Set(), agentRecoveryState: "none",
  });
  const live = restored("dup-live");
  const dormant = restored("dup-dormant");
  const terminals = new Map([[live.id, live], [dormant.id, dormant]]);
  const daemonsAlive = new Set([live.id]);
  procs.table.set(procs.socketOf(live), 4230);
  procs.openFiles.set(4230, dupRollout);
  const noop = () => {};
  const terminalSummary = (session) => ({ id: session.id });
  const recovery = createAgentRecovery({
    registry: { terminals, saveTerminalRegistry: noop },
    host: {
      sessionSocketPath: procs.socketOf,
      transcriptPathForId: (id) => path.join(caseDir, `${id}.transcript`),
      broadcastTerminalMessage: noop,
      ptyhostDaemonAlive: async (id) => daemonsAlive.has(id),
    },
    doneConfirmation: { clearPendingAgentDone: noop },
    constants: { TERMINAL_MARKER_PREFIX: "\x1b]777;rv;", TERMINAL_MARKER_END: "\x07" },
    terminalSummary,
  });
  const activity = createAgentActivity({
    registry: { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] },
    host: {
      sessionSocketPath: procs.socketOf, broadcastTerminalMessage: noop,
      normalizeTerminalOutput: (d) => d, waitForAgentBootReconcile: async () => {},
    },
    recovery,
    doneConfirmation: {
      clearPendingAgentDone: noop, commitPendingAgentDone: noop, rearmStaleBackgroundFallback: noop,
      rearmCursorTurnSettle: noop, resumePersistedAgentDoneConfirmation: noop,
    },
    constants: { AI_SIGNAL_FENCE_MS: 300, SCREEN_SAMPLE_THROTTLE_MS: 200, SCREEN_FOOTER_ROWS: 12 },
    terminalSummary,
    isShuttingDown: () => true,
    sleepInhibitor: { mode: "off" },
    taskStore: null,
    notificationStore: null,
    workspaceStore: null,
  });
  recovery.setActivity(activity);
  return { recovery, activity, terminals, live, dormant, daemonsAlive, restored };
}

async function checkDormantDuplicateBeforeRederive(procs, wired) {
  const { recovery, live, dormant, daemonsAlive } = wired;
  const { counts, ctl } = procs;
  let launches = 0;
  const arm = async (session) => {
    const armed = await recovery.armAgentRecoveryForFreshHost(session, { isCurrent: () => !session.closed && !session.exitedAt });
    if (session.agentRecoveryState === "launching") launches += 1;
    return armed;
  };
  const owner = () => recovery.agentResumeClaimOwner({ provider: "codex", sessionId: DUP_ID });
  // The boot rederivation starts first, but its async ps is held: the
  // dormant viewer's arm runs to its claim before the rederivation can bind.
  ctl.holdPs = true;
  const rederived = recovery.rederiveRestoredAgentSessions([live, dormant]);
  ctl.holdPs = false;
  const armed = await arm(dormant);
  check("4.12: a dormant duplicate's viewer before the boot rederivation is blocked duplicate-session",
    armed === true && dormant.agentRecoveryState === "blocked" && dormant.agentRecoveryError === "duplicate-session" &&
      !dormant.agentRecoveryEnv?.REPORT_VIEWER_AGENT_RESUME_COMMAND,
    JSON.stringify({ armed, state: dormant.agentRecoveryState, error: dormant.agentRecoveryError, env: dormant.agentRecoveryEnv }));
  const held = typeof ctl.heldPs === "function";
  check("  ...because its arm's claim seeding bound the live terminal synchronously (one sync ps and lsof, the rederivation's ps still out)",
    owner() === live.id && counts.psSync === 1 && counts.lsofSync === 1 && held &&
      live.agentResume?.foregroundActive === true && live.aiSession?.kind === "codex",
    JSON.stringify({ owner: owner(), counts, held }));
  if (held) ctl.heldPs();
  await rederived;
  check("  the late rederivation keeps the live claim and launches nothing",
    owner() === live.id && launches === 0 && dormant.agentRecoveryError === "duplicate-session",
    JSON.stringify({ owner: owner(), launches }));
  // The live Codex and its terminal go; the dormant viewer's next arm resumes.
  procs.table.delete(procs.socketOf(live));
  daemonsAlive.delete(live.id);
  live.closed = true;
  recovery.releaseAgentResumeClaim(live);
  await arm(dormant);
  const command = String(dormant.agentRecoveryEnv?.REPORT_VIEWER_AGENT_RESUME_COMMAND || "");
  check("  once the live run is gone, the dormant terminal resumes it: exactly one resume launch in all",
    launches === 1 && dormant.agentRecoveryState === "launching" && owner() === dormant.id && command.includes(DUP_ID),
    JSON.stringify({ launches, state: dormant.agentRecoveryState, error: dormant.agentRecoveryError }));
}

// The timer-driven retry: scheduleAgentResumeBootstrap.
async function settle(predicate, ms = 5000) {
  const end = Date.now() + ms;
  while (!predicate() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  return predicate();
}

async function checkAsyncBootstrapRetry(fx, procs, wired) {
  const { recovery, terminals, restored } = wired;
  const { counts, ctl } = procs;
  const fresh = (id, pid) => {
    const session = { ...restored(id), agentResume: null, aiSession: { command: "codex", kind: "codex" }, agentLifecycleGeneration: 3 };
    terminals.set(id, session);
    procs.table.set(procs.socketOf(session), pid);
    procs.openFiles.set(pid, fx.bootRollout);
    return session;
  };
  const owner = () => recovery.agentResumeClaimOwner({ provider: "codex", sessionId: BOOT_ID });
  const root1 = fresh("boot-bound", 5230);
  const before = { ...counts };
  recovery.scheduleAgentResumeBootstrap(root1, root1.agentLifecycleGeneration);
  const bound = await settle(() => owner() === root1.id);
  const asyncOnly = counts.psAsync > before.psAsync && counts.lsofAsync > before.lsofAsync &&
    counts.psSync === before.psSync && counts.lsofSync === before.lsofSync;
  check("4.12: the bootstrap retry binds a live root through async ps + lsof (no sync read)",
    bound && root1.agentResume?.sessionId === BOOT_ID && asyncOnly, JSON.stringify({ bound, counts, before }));

  recovery.releaseAgentResumeClaim(root1);
  procs.table.delete(procs.socketOf(root1));
  const root2 = fresh("boot-moved-on", 6230);
  const abortedOut = new Promise((resolve) => {
    ctl.holdLsof = { done: resolve };
  });
  const generation = root2.agentLifecycleGeneration;
  recovery.scheduleAgentResumeBootstrap(root2, generation);
  const held = await settle(() => typeof ctl.holdLsof.answer === "function");
  // A marker (precmd, another command) advances the lifecycle mid-read.
  recovery.advanceAgentLifecycle(root2);
  const aborted = await Promise.race([abortedOut.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 3000))]);
  ctl.holdLsof = null;
  await new Promise((resolve) => setTimeout(resolve, 1000)); // a stale retry would have fired by now
  check("  a lifecycle that moves on during its lsof aborts the read and binds nothing",
    held && aborted && counts.lsofAborted === 1 && root2.agentLifecycleGeneration === generation + 1 &&
      owner() === null && root2.agentResume === null,
    JSON.stringify({ held, aborted, counts, owner: owner(), resume: root2.agentResume }));
}

// A SessionStart hook binds a new id (DUP_ID) within the same lifecycle while
// the retry's lsof is out; that lsof then answers with the rollout the process
// had open before the switch (BOOT_ID). The answer is stale: the retry binds
// nothing over the hook (no lifecycle advance, no BOOT_ID claim) and reads
// again, and the reread (the process now holds DUP_ID's rollout) keeps it.
// Before the binding joined the post-await re-check, the stale id replaced
// the hook's as a trusted "bootstrap" switch (4.12 review).
async function checkStaleBootstrapAfterHookSwitch(fx, procs, wired) {
  const { recovery, activity, terminals, restored, dormant } = wired;
  const { counts, ctl } = procs;
  // The duplicate case is over: its terminals and DORMANT's DUP_ID claim go.
  dormant.closed = true;
  recovery.releaseAgentResumeClaim(dormant);
  procs.table.clear();
  const pid = 7230;
  const session = {
    ...restored("boot-switched"), agentResume: null, aiSession: { command: "codex", kind: "codex" }, agentLifecycleGeneration: 3,
  };
  terminals.set(session.id, session);
  procs.table.set(procs.socketOf(session), pid);
  procs.openFiles.set(pid, fx.bootRollout);
  const claims = () => ({
    boot: recovery.agentResumeClaimOwner({ provider: "codex", sessionId: BOOT_ID }),
    dup: recovery.agentResumeClaimOwner({ provider: "codex", sessionId: DUP_ID }),
  });
  const state = () => ({
    id: session.agentResume?.sessionId, gen: session.agentLifecycleGeneration, bound: session.agentBoundSessionId,
    attempts: session.agentBootstrapAttempts, ...claims(),
  });
  const keptHook = (s) => s.id === DUP_ID && s.gen === 3 && s.bound === DUP_ID && s.dup === session.id && s.boot === null;
  const holder = { done() {} };
  ctl.holdLsof = holder;
  recovery.scheduleAgentResumeBootstrap(session, session.agentLifecycleGeneration);
  const held = await settle(() => typeof holder.answer === "function");
  ctl.holdLsof = null;
  const hookBound = activity.recordAgentResumeHook(session, "codex", {
    hook_event_name: "SessionStart", source: "new", session_id: DUP_ID, transcript_path: fx.dupRollout, cwd: fx.caseDir,
  });
  const lsofBefore = counts.lsofAsync;
  if (held) holder.answer(); // the stale answer: BOOT_ID's rollout
  procs.openFiles.set(pid, fx.dupRollout); // the process has moved on
  await settle(() => session.agentBootstrapAttempts === 1 || session.agentLifecycleGeneration !== 3, 3000);
  const afterStale = state();
  check("4.12: a hook that binds a new id during the retry's lsof keeps it: the stale answer binds nothing and the retry reads again",
    held && hookBound === true && keptHook(afterStale) && afterStale.attempts === 1, JSON.stringify({ held, hookBound, afterStale }));
  const reread = await settle(() => counts.lsofAsync > lsofBefore, 3000);
  await new Promise((resolve) => setTimeout(resolve, 300)); // its bind, or a further retry
  const final = state();
  check("  the reread (the process now holds the new rollout) keeps the hook's binding and stops retrying",
    reread && keptHook(final) && final.attempts === 1 && session.agentBootstrapTimer === null,
    JSON.stringify({ reread, final, timer: Boolean(session.agentBootstrapTimer) }));
  session.closed = true;
}

async function probeLiveDuplicateAndAsyncBootstrap() {
  const fx = await dupCaseFixture();
  const procs = fakeProcessTable(fx.caseDir);
  const wired = dupCaseRecovery(fx, procs);
  try {
    await checkDormantDuplicateBeforeRederive(procs, wired);
    await checkAsyncBootstrapRetry(fx, procs, wired);
    await checkStaleBootstrapAfterHookSwitch(fx, procs, wired);
  } finally {
    for (const session of wired.terminals.values()) session.closed = true;
  }
}

try {
  probeClaudeProfiles();
  await probeAskModeRecovery();
  fsSync.mkdirSync(transcriptRoot);
  fsSync.writeFileSync(transcriptPath, `${JSON.stringify({
    timestamp: new Date(now).toISOString(),
    type: "turn_context",
    payload: {
      model: "gpt-6-sol", effort: "high", cwd: root,
      model_provider: "openai", approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`);

  // URI metacharacters must remain part of the filename when the cold reader
  // retries through mode=rw; '?' must not become a second query string.
  const database = path.join(root, "state space's #?% ü.sqlite");
  seedDatabase(database);
  removeCheckpointedSidecars(database);
  const coldBytes = fsSync.readFileSync(database);
  const coldRow = read(database);
  check("cold WAL without sidecars yields the exact Codex settings row",
    coldRow?.id === sessionId && coldRow.model === "gpt-6-sol" &&
      coldRow.reasoningEffort === "high" && coldRow.approvalMode === "never" &&
      coldRow.rolloutPath === transcriptPath);
  check("cold WAL recovery leaves the main database bytes unchanged",
    coldBytes.equals(fsSync.readFileSync(database)));
  check("URI-special database filename remains the only SQLite main file",
    fsSync.readdirSync(root).filter((name) => name.endsWith(".sqlite")).length === 1);

  const coldLaunch = buildAgentResumeLaunch({
    version: 1, provider: "codex", sessionId, transcriptPath,
    foregroundActive: true, cwd: root,
  }, { transcriptRoot, codexThreadState: coldRow });
  check("a verified cold WAL row builds the exact resume command",
    coldLaunch.ok && coldLaunch.argv.includes("gpt-6-sol") &&
      coldLaunch.argv.includes('model_reasoning_effort="high"') &&
      coldLaunch.argv.at(-1) === sessionId);

  // A recorded non-bypass mode in a cold-WAL thread DB replays exactly, and the
  // owner's assumeYolo (phase 0 increment 0.11: unknown modes only) never
  // widens it.
  const recordedDb = path.join(root, "recorded-mode.sqlite");
  seedDatabase(recordedDb);
  sqlite(recordedDb, `UPDATE threads SET sandbox_policy='{"type":"workspace-write"}', approval_mode='on-request'; PRAGMA wal_checkpoint(TRUNCATE);`);
  removeCheckpointedSidecars(recordedDb);
  const recordedRow = read(recordedDb);
  const recordedLaunch = (assumeYolo) => buildAgentResumeLaunch({
    version: 1, provider: "codex", sessionId, transcriptPath,
    foregroundActive: true, cwd: root,
  }, { transcriptRoot, codexThreadState: recordedRow, assumeYolo });
  const exactMode = (launch) => launch.ok && launch.assumedMode === null &&
    !launch.argv.includes("--dangerously-bypass-approvals-and-sandbox") &&
    launch.argv.join(" ").includes("--ask-for-approval on-request --sandbox workspace-write");
  const askLaunch = recordedLaunch(false);
  const yoloLaunch = recordedLaunch(true);
  check("a recorded Codex sandbox/approval read from a cold-WAL thread DB replays as a known mode",
    recordedRow?.approvalMode === "on-request" && exactMode(askLaunch), JSON.stringify(askLaunch.argv));
  check("...and assumeYolo (it applies only to unknown modes) does not override the recorded mode",
    exactMode(yoloLaunch) && JSON.stringify(yoloLaunch.argv) === JSON.stringify(askLaunch.argv), JSON.stringify(yoloLaunch.argv));

  await openWalWriter(database);
  const walRow = read(database);
  check("recovery reads newly committed WAL settings while the writer is live",
    fsSync.statSync(`${database}-wal`).size > 0 &&
      coldBytes.equals(fsSync.readFileSync(database)) &&
      walRow?.model === "gpt-6-astra" && walRow.reasoningEffort === "ultra");
  await stopWriter();
  const crashedRow = read(database);
  check("an abruptly stopped writer's committed WAL settings survive recovery",
    crashedRow?.model === "gpt-6-astra" && crashedRow.reasoningEffort === "ultra");

  const missing = path.join(root, "missing #? database.sqlite");
  check("an unavailable database fails closed", read(missing) === null);
  check("recovery never creates a missing database or its sidecars",
    !fsSync.existsSync(missing) && !fsSync.existsSync(`${missing}-wal`) &&
      !fsSync.existsSync(`${missing}-shm`));
  check("malformed session IDs cannot reach the SQL lookup",
    read(database, `${sessionId}' OR 1=1 --`) === null);
  check("a different session cannot borrow the available row", read(database, otherId) === null);

  sqlite(database, "UPDATE threads SET model=X'616263';");
  check("non-text model storage fails closed", read(database) === null);
  sqlite(database, "UPDATE threads SET model='gpt-6-sol', updated_at_ms='invalid';");
  check("non-integer settings timestamps fail closed", read(database) === null);
  sqlite(database, `UPDATE threads SET updated_at_ms=${now}; INSERT INTO threads SELECT * FROM threads;`);
  check("duplicate identity rows fail closed", read(database) === null);
  sqlite(database, "DELETE FROM threads WHERE rowid=(SELECT max(rowid) FROM threads);");

  const foreignPath = path.join(transcriptRoot, `other-${sessionId}.jsonl`);
  fsSync.copyFileSync(transcriptPath, foreignPath);
  sqlite(database, `UPDATE threads SET rollout_path=${sqlString(foreignPath)};`);
  const mismatchedLaunch = buildAgentResumeLaunch(coldLaunch.spec, {
    transcriptRoot, codexThreadState: read(database),
  });
  check("cold WAL compatibility retains exact transcript identity verification",
    !mismatchedLaunch.ok && mismatchedLaunch.errorCode === "codex-state-unavailable");

  // Phase 0 increment 0.7c: a Codex run with no configured effort leaves the
  // row's reasoning_effort NULL and the rollout an explicit null collaboration
  // effort. The row reads back with a null effort, and the session resumes
  // with no effort override (the CLI's config decides again).
  {
    const defaultId = "33333333-4444-4555-8666-777777777777";
    const defaultPath = path.join(transcriptRoot, `rollout-${defaultId}.jsonl`);
    fsSync.writeFileSync(defaultPath, `${JSON.stringify({
      timestamp: new Date(now).toISOString(),
      type: "turn_context",
      payload: {
        model: "gpt-6-sol", cwd: root, model_provider: "openai", approval_policy: "never",
        sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" },
        collaboration_mode: { mode: "default", settings: { model: "gpt-6-sol", reasoning_effort: null } },
      },
    })}\n`);
    const defaultDb = path.join(root, "config-default.sqlite");
    sqlite(defaultDb, [
      "CREATE TABLE threads (id TEXT, rollout_path TEXT, model_provider TEXT,",
      "cwd TEXT, sandbox_policy TEXT, approval_mode TEXT, model TEXT,",
      "reasoning_effort TEXT, updated_at INTEGER, updated_at_ms INTEGER);",
      "INSERT INTO threads VALUES (",
      [defaultId, defaultPath, "openai", root, JSON.stringify({ type: "disabled" }), "never", "gpt-6-sol"].map(sqlString).join(","),
      `,NULL,${Math.floor(now / 1000)},${now});`,
    ].join(" "));
    const defaultRow = read(defaultDb, defaultId);
    const defaultLaunch = buildAgentResumeLaunch({
      version: 1, provider: "codex", sessionId: defaultId, transcriptPath: defaultPath, foregroundActive: true, cwd: root,
    }, { transcriptRoot, codexThreadState: defaultRow });
    check("a NULL reasoning_effort row reads back, and the session resumes with no effort override (0.7c)",
      defaultRow?.id === defaultId && defaultRow.reasoningEffort === null && defaultLaunch.ok === true &&
        !defaultLaunch.argv.some((arg) => arg.startsWith("model_reasoning_effort=")) && defaultLaunch.argv.at(-1) === defaultId,
      JSON.stringify(defaultLaunch.errorCode || defaultLaunch.argv));
  }

  const unrelated = path.join(root, "unrelated.sqlite");
  sqlite(unrelated, "CREATE TABLE unrelated (value TEXT);");
  check("an existing database without thread state fails closed", read(unrelated) === null);

  // Last: it installs a fake process table as the default platform and loads
  // config.js on an isolated state dir.
  await probeLiveDuplicateAndAsyncBootstrap();
} finally {
  await stopWriter();
  if (previousDb == null) delete process.env.REPORT_VIEWER_CODEX_STATE_DB;
  else process.env.REPORT_VIEWER_CODEX_STATE_DB = previousDb;
  if (previousClaudeConfig == null) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfig;
  if (previousClaudeTranscripts == null) delete process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT;
  else process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT = previousClaudeTranscripts;
  if (previousCodexTranscripts == null) delete process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT;
  else process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT = previousCodexTranscripts;
  useDefaultPlatform(null);
  fsSync.rmSync(root, { recursive: true, force: true });
}

finish("probe-agent-recovery");
