// probe-agent-fork-lib.mjs — PURE unit for agent-fork.js (no server, no pty,
// no provider): the route body parser, the fork title, the refusal copy and
// envelope code (4.5b), and the createAgentFork state machine over fake
// terminals, a fake workspace store and a fake spawn.
//   - the gate matrix: gone (missing/closed/exited/hibernated/no pty),
//     review, restarting (503), restoring (boot reconcile, launching,
//     waiting), no-session, unsupported-provider (Cursor; a provider turned
//     off), not-owner (a live window whose conversation another window
//     claims; an exited duplicate is allowed), source-not-in-workspace,
//     in-flight, changed (the source moved on during an await);
//   - a MID-TURN source is ALLOWED: running, a pending done, a signal hold, a
//     dialog open (owner decision, 2026-10-27);
//   - the settle after a fresh hook signal is waited out, then re-gated;
//   - the Claude identity proof: a PID map naming another id or another
//     provider -> identity-drift; an unreadable map or no process forks and
//     logs; Codex is not asked;
//   - a missing source transcript -> no-session; a build blocked on the
//     model/effort is retried once; untrusted / Cursor build codes map to
//     their top-level codes; the folder must be allowed and a directory;
//   - success: the spawn gets the version-2 fork launch, the guard and the
//     titled workspace item are set before the answer, and the source's
//     agentResume, claim and activity are byte-identical afterwards;
//   - a spawn error maps to 503 restarting / cwd-unavailable / 500; the spawn
//     runs under a reserved id, and a failure AFTER the host registered the
//     terminal closes it again and drops its launch file (always 500, never
//     cwd-unavailable); an fs error naming the launch directory is the
//     server's (500), not the folder's;
//   - two concurrent forks of windows sharing a title stem get distinct
//     titles (numbered in the continuation that attaches the item).
// Run: node scripts/probe-agent-fork-lib.mjs (registered in probe-unit.sh).
import {
  AGENT_FORK_PROVIDERS,
  agentForkFeature,
  agentForkProviders,
  createAgentFork,
  forkRefusalCode,
  forkRefusalMessage,
  forkTitleBase,
  nextForkTitle,
  parseForkRequest,
} from "../agent-fork.js";
import { check, finish } from "./probe-lib.mjs";

const SRC_CLAUDE = "aaaaaaaa-1111-4222-8333-444455556666";
const SRC_CODEX = "01a1bbbb-0000-7000-8000-000000000001";
const NEW = "cccccccc-1111-4222-8333-444455556666";
const CWD = "/work/atlas-api";

// --- the body parser ---------------------------------------------------------------
{
  const good = parseForkRequest({ workspaceId: "ws_0a1b2c", cols: 120.4, rows: 9999, extra: true });
  check("body: workspaceId plus clamped cols/rows; unknown keys ignored",
    good.ok && good.workspaceId === "ws_0a1b2c" && good.cols === 120 && good.rows === 1000, JSON.stringify(good));
  const bare = parseForkRequest({ workspaceId: "ws_0a1b2c" });
  check("body: cols/rows optional", bare.ok && bare.cols === undefined && bare.rows === undefined);
  check("body: malformed -> error", [
    null, [], "ws", {}, { workspaceId: "" }, { workspaceId: 7 }, { workspaceId: "x".repeat(201) },
    { workspaceId: "ws\n1" }, { workspaceId: "ws", cols: "80" }, { workspaceId: "ws", rows: Number.NaN },
  ].every((body) => parseForkRequest(body).ok === false));
}

// --- titles, copy, the flag ------------------------------------------------------------
check("title: the item's title, minus an earlier fork suffix",
  forkTitleBase("atlas (fork 3)", CWD) === "atlas" && forkTitleBase(" atlas (fork) ", CWD) === "atlas" &&
  forkTitleBase("atlas", CWD) === "atlas");
check("title: no item title (or only a suffix) -> the folder's name",
  forkTitleBase("", CWD) === "atlas-api" && forkTitleBase("(fork)", CWD) === "atlas-api" &&
  forkTitleBase(null, null) === "terminal");
check("title: (fork), then (fork 2), (fork 3) unique in the workspace",
  nextForkTitle("atlas", ["atlas"]) === "atlas (fork)" &&
  nextForkTitle("atlas", ["atlas", "atlas (fork)"]) === "atlas (fork 2)" &&
  nextForkTitle("atlas", ["atlas (fork)", "atlas (fork 2)", ""]) === "atlas (fork 3)");
check("copy: every refusal names the window", [
  "gone", "review", "restoring", "no-session", "not-owner", "identity-drift", "changed", "in-flight",
  "cwd-unavailable", "source-not-in-workspace", "unsupported-approval", "blocked:missing-model", "blocked:codex-state-stale",
  "zsh-missing",
].every((code) => forkRefusalMessage(code, "atlas").includes("atlas")) &&
  forkRefusalMessage("unsupported-provider", "atlas", { provider: "cursor" }).includes("Cursor") &&
  /send it one message/i.test(forkRefusalMessage("blocked:missing-effort", "atlas")));
check("code: a refusal's envelope code is its result in snake_case (zsh-missing kept, every blocked:* is blocked)",
  forkRefusalCode("gone") === "gone" && forkRefusalCode("no-session") === "no_session" &&
  forkRefusalCode("source-not-in-workspace") === "source_not_in_workspace" && forkRefusalCode("zsh-missing") === "zsh-missing" &&
  forkRefusalCode("blocked:missing-model") === "blocked" && forkRefusalCode("blocked:codex-state-stale") === "blocked");
check("flag: claude,codex by default; =0 turns it off",
  JSON.stringify(agentForkProviders(undefined)) === JSON.stringify(["claude", "codex"]) &&
  JSON.stringify(agentForkProviders("1")) === JSON.stringify(["claude", "codex"]) &&
  agentForkProviders("0").length === 0 &&
  agentForkFeature(agentForkProviders(undefined)) === "claude,codex" && agentForkFeature([]) === "off" &&
  JSON.stringify(AGENT_FORK_PROVIDERS) === JSON.stringify(["claude", "codex"]));

// --- the state machine -------------------------------------------------------------------
function makeWorld({ provider = "claude", foregroundActive = true, title = "atlas", providers, resumeAssumeYolo } = {}) {
  const sourceId = "11111111-2222-4333-8444-555555555555";
  const sessionId = provider === "codex" ? SRC_CODEX : SRC_CLAUDE;
  const source = {
    id: sourceId,
    cwd: CWD,
    ptyProcess: {},
    closed: false,
    exitedAt: null,
    hibernatedAt: null,
    aiSession: foregroundActive ? { kind: provider, command: provider } : null,
    agentLifecycleGeneration: 4,
    agentRecoveryState: "none",
    agentBootReconcilePromise: null,
    agentResumeClaim: foregroundActive ? `${provider}:${sessionId}` : null,
    aiSignalAt: null,
    activity: { state: "idle", kind: provider },
    agentResume: {
      version: 1, provider, sessionId, transcriptPath: `/transcripts/${sessionId}.jsonl`, cwd: CWD,
      model: "m-1", effort: "high", foregroundActive,
    },
  };
  const terminals = new Map([[sourceId, source]]);
  const workspace = { id: "ws_1", items: [{ id: "it_1", type: "terminal", ref: { terminalId: sourceId }, title }] };
  const calls = { spawn: [], build: [], delays: [], logs: [], addItem: [], closed: [], removedLaunches: [] };
  let spawnSeq = 0;
  const state = {
    shuttingDown: false,
    review: false,
    identity: { state: "match" },
    claimOwner: null,
    transcript: true,
    buildResults: [],
    spawnError: null,
    // Throw only after registering the terminal (readyAgentLaunch failing).
    spawnErrorAfterRegister: false,
    spawnWait: null,
    allowed: true,
    directory: true,
    onDelay: null,
    now: 1_000_000,
  };
  const world = {
    source, terminals, workspace, calls, state, sourceId,
    workspaceStore: {
      get: (id) => (id === workspace.id && !world.deleted ? workspace : null),
      addItem: (id, item) => {
        calls.addItem.push({ id, item, answered: world.answered });
        const added = { id: `it_${workspace.items.length + 1}`, ...item };
        workspace.items.push(added);
        return added;
      },
    },
  };
  world.fork = createAgentFork({
    terminals,
    providers: providers || AGENT_FORK_PROVIDERS,
    ...(resumeAssumeYolo === undefined ? {} : { resumeAssumeYolo }),
    isReviewTerminal: () => state.review,
    isShuttingDown: () => state.shuttingDown,
    workspaceStore: world.workspaceStore,
    terminalSummary: (session) => ({ id: session.id, cwd: session.cwd }),
    assertPathAllowed: (dir) => {
      if (!state.allowed) throw Object.assign(new Error("Path outside allowed roots"), { status: 403 });
      return dir;
    },
    isDirectory: () => state.directory,
    launchDirectory: "/state/agent-launches",
    readCodexThreadState: (id) => ({ id, fixture: true }),
    currentClaudeIdentity: () => state.identity,
    agentResumeClaimOwner: () => state.claimOwner,
    trustedTranscriptPath: () => (state.transcript ? "/transcripts/x.jsonl" : null),
    buildLaunch: (value, options) => {
      calls.build.push({ value, options });
      const queued = state.buildResults.shift();
      if (queued) return queued;
      return {
        ok: true,
        argv: value.provider === "claude"
          ? ["claude", "--resume", value.sessionId, "--fork-session", "--session-id", options.fork.sessionId, "--model", "m-1"]
          : ["codex", "-c", 'model_reasoning_effort="high"', "fork", "--model", "m-1", "--no-daemon", value.sessionId],
        cwd: CWD,
        assumedPermission: false,
        forkSessionId: value.provider === "claude" ? options.fork.sessionId : null,
      };
    },
    createTerminalSession: async (options) => {
      calls.spawn.push(options);
      await state.spawnWait;
      if (state.spawnError && !state.spawnErrorAfterRegister) throw state.spawnError;
      const fork = { id: options.id, cwd: options.cwd, agentForkGuard: null };
      terminals.set(fork.id, fork);
      if (state.spawnError) throw state.spawnError;
      return fork;
    },
    closeTerminalSession: async (id) => {
      calls.closed.push(id);
      return terminals.delete(id);
    },
    removeLaunch: (directory, id) => calls.removedLaunches.push(`${directory}/${id}.json`),
    newSessionId: () => NEW,
    newTerminalId: () => {
      spawnSeq += 1;
      return `99999999-0000-4000-8000-00000000000${spawnSeq}`;
    },
    now: () => state.now,
    delay: async (ms) => {
      calls.delays.push(ms);
      state.now += ms;
      await state.onDelay?.();
    },
    log: (line) => calls.logs.push(line),
  });
  world.run = async (body = { workspaceId: "ws_1", cols: 100, rows: 30 }) => {
    world.answered = false;
    const answer = await world.fork.forkTerminal(sourceId, body);
    world.answered = true;
    return answer;
  };
  return world;
}

const snapshot = (session) => JSON.stringify({
  agentResume: session.agentResume, claim: session.agentResumeClaim, activity: session.activity,
  aiSession: session.aiSession, generation: session.agentLifecycleGeneration, guard: session.agentForkGuard,
});

async function expectRefusal(name, setup, want, { status = 409, spawned = 0 } = {}) {
  const world = makeWorld(setup.world);
  setup.before?.(world);
  const answer = await world.run();
  check(`${name} -> ${want}, nothing spawned`,
    answer.status === status && answer.body.ok === false && answer.body.result === want &&
      answer.body.code === forkRefusalCode(want) && /^[a-z][a-z0-9_-]*$/.test(answer.body.code) &&
      typeof answer.body.error === "string" && answer.body.error.length > 0 && world.calls.spawn.length === spawned,
    JSON.stringify({ answer, spawns: world.calls.spawn.length }));
  return { world, answer };
}

// gone in all its forms
for (const [label, mutate] of [
  ["a closed window", (w) => { w.source.closed = true; }],
  ["an exited shell", (w) => { w.source.exitedAt = "2026-10-27T10:00:00.000Z"; }],
  ["a hibernated window", (w) => { w.source.hibernatedAt = "2026-10-27T10:00:00.000Z"; }],
  ["no pty", (w) => { w.source.ptyProcess = null; }],
]) {
  await expectRefusal(`gate: ${label}`, { before: mutate }, "gone");
}
await expectRefusal("gate: a review terminal", { before: (w) => { w.state.review = true; } }, "review");
await expectRefusal("gate: shutting down", { before: (w) => { w.state.shuttingDown = true; } }, "restarting", { status: 503 });
for (const [label, mutate] of [
  ["a boot reconcile", (w) => { w.source.agentBootReconcilePromise = Promise.resolve(); }],
  ["a recovery launching", (w) => { w.source.agentRecoveryState = "launching"; }],
  ["a recovery waiting", (w) => { w.source.agentRecoveryState = "waiting"; }],
]) {
  await expectRefusal(`gate: ${label}`, { before: mutate }, "restoring");
}
await expectRefusal("gate: no bound session id", { before: (w) => { w.source.agentResume.sessionId = null; } }, "no-session");
await expectRefusal("gate: no agentResume at all", { before: (w) => { w.source.agentResume = null; } }, "no-session");
{
  const { answer } = await expectRefusal("gate: Cursor", { before: (w) => {
    w.source.agentResume = { ...w.source.agentResume, provider: "cursor", sessionId: "9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a" };
  } }, "unsupported-provider");
  check("copy: Cursor's refusal says why", /Cursor can't fork/.test(answer.body.error), answer.body.error);
}
await expectRefusal("gate: Codex with Codex turned off", { world: { provider: "codex", providers: ["claude"] } }, "unsupported-provider");
await expectRefusal("gate: a live window whose conversation another window owns",
  { before: (w) => { w.state.claimOwner = "77777777-0000-4000-8000-000000000000"; } }, "not-owner");
await expectRefusal("gate: the window left the workspace", { before: (w) => { w.workspace.items = []; } }, "source-not-in-workspace");
await expectRefusal("gate: an unknown workspace", { before: (w) => { w.deleted = true; } }, "source-not-in-workspace");

// identity
await expectRefusal("identity: Claude's PID map names another conversation",
  { before: (w) => { w.state.identity = { state: "mismatch", sessionId: NEW }; } }, "identity-drift");
await expectRefusal("identity: another provider holds the window's foreground",
  { before: (w) => { w.state.identity = { state: "other-provider", detail: "codex" }; } }, "identity-drift");
{
  const world = makeWorld();
  world.state.identity = { state: "unreadable", detail: "ps" };
  const answer = await world.run();
  check("identity: an unreadable PID map forks the bound session and logs it",
    answer.status === 201 && world.calls.logs.some((line) => /identity unverified \(ps\)/.test(line)), JSON.stringify(world.calls.logs));
}
{
  const world = makeWorld();
  world.state.identity = { state: "no-process" };
  check("identity: no Claude process (just exited) forks", (await world.run()).status === 201);
}
{
  const world = makeWorld({ provider: "codex" });
  let asked = false;
  world.state.identity = { get state() { asked = true; return "mismatch"; } };
  const answer = await world.run();
  check("identity: Codex is never asked for a PID map", answer.status === 201 && !asked, JSON.stringify(answer));
}

// mid-turn is allowed
for (const [label, mutate] of [
  ["a running turn", (w) => { w.source.activity = { state: "running", kind: "claude" }; }],
  ["a pending done confirmation", (w) => { w.source.aiPendingDone = { at: 1 }; w.source.aiPendingDoneAt = 1; }],
  ["a held Stop", (w) => { w.source.aiSignalHold = true; }],
  ["a dialog open", (w) => { w.source.activity = { state: "waiting", kind: "claude" }; w.source.aiWaitOrigin = "prompt"; }],
  ["Claude's own status busy", (w) => { w.state.identity = { state: "match", status: "busy" }; }],
]) {
  const world = makeWorld();
  mutate(world);
  const answer = await world.run();
  check(`mid-turn: ${label} is ALLOWED`, answer.status === 201 && world.calls.spawn.length === 1, JSON.stringify(answer.body));
}

// the settle
{
  const world = makeWorld();
  world.source.aiSignalAt = world.state.now - 100;
  const answer = await world.run();
  check("settle: a Stop 100ms ago waits the remaining 200ms, then forks",
    answer.status === 201 && JSON.stringify(world.calls.delays) === "[200]", JSON.stringify(world.calls.delays));
}
{
  const world = makeWorld();
  world.source.aiSignalAt = world.state.now - 5000;
  await world.run();
  check("settle: an old signal waits nothing", world.calls.delays.length === 0, JSON.stringify(world.calls.delays));
}
{
  const world = makeWorld();
  world.source.aiSignalAt = world.state.now - 50;
  world.state.onDelay = () => { world.source.agentLifecycleGeneration += 1; };
  const answer = await world.run();
  check("settle: the source moved on during the wait -> changed, nothing spawned",
    answer.status === 409 && answer.body.result === "changed" && world.calls.spawn.length === 0, JSON.stringify(answer.body));
}
{
  const world = makeWorld();
  world.source.aiSignalAt = world.state.now - 50;
  world.state.onDelay = () => { world.source.closed = true; };
  const answer = await world.run();
  check("settle: the source closed during the wait -> gone", answer.body.result === "gone" && world.calls.spawn.length === 0);
}

// transcript, build, folder
await expectRefusal("transcript: the source's saved conversation is gone",
  { before: (w) => { w.state.transcript = false; } }, "no-session");
{
  const world = makeWorld();
  world.state.buildResults = [{ ok: false, errorCode: "missing-model" }];
  const answer = await world.run();
  check("build: a missing model is retried once after 300ms and then forks",
    answer.status === 201 && world.calls.build.length === 2 && world.calls.delays.includes(300), JSON.stringify(world.calls.delays));
}
{
  const world = makeWorld();
  world.state.buildResults = [{ ok: false, errorCode: "missing-effort" }, { ok: false, errorCode: "missing-effort" }];
  const answer = await world.run();
  check("build: still missing after the retry -> blocked:missing-effort",
    answer.status === 409 && answer.body.result === "blocked:missing-effort" && world.calls.build.length === 2 &&
      /send it one message/i.test(answer.body.error) && world.calls.spawn.length === 0, JSON.stringify(answer.body));
}
await expectRefusal("build: Codex 'untrusted' approval",
  { world: { provider: "codex" }, before: (w) => { w.state.buildResults = [{ ok: false, errorCode: "unsupported-approval" }]; } },
  "unsupported-approval");
await expectRefusal("build: another block code",
  { before: (w) => { w.state.buildResults = [{ ok: false, errorCode: "codex-state-stale" }]; } }, "blocked:codex-state-stale");
await expectRefusal("folder: outside the allowed roots", { before: (w) => { w.state.allowed = false; } }, "cwd-unavailable");
await expectRefusal("folder: not a directory", { before: (w) => { w.state.directory = false; } }, "cwd-unavailable");

// in-flight
{
  const world = makeWorld();
  world.source.aiSignalAt = world.state.now - 10;
  let release;
  const gateOpen = new Promise((resolve) => { release = resolve; });
  world.state.onDelay = () => gateOpen;
  const firstRun = world.fork.forkTerminal(world.sourceId, { workspaceId: "ws_1" });
  const second = await world.fork.forkTerminal(world.sourceId, { workspaceId: "ws_1" });
  release();
  const first = await firstRun;
  check("in-flight: a second click while the first forks -> in-flight; the first still forks",
    second.status === 409 && second.body.result === "in-flight" && first.status === 201 && world.calls.spawn.length === 1,
    JSON.stringify({ first: first.status, second: second.body }));
}

// success (Claude)
{
  const world = makeWorld({ title: "atlas (fork)" });
  world.workspace.items.push({ id: "it_x", type: "file", ref: { path: "/x" }, title: "atlas (fork)" });
  const before = snapshot(world.source);
  const answer = await world.run();
  const spawn = world.calls.spawn[0];
  const build = world.calls.build[0];
  const fork = world.terminals.get(answer.body.terminal?.id);
  check("success: 201 with the terminal summary, provider, title and assumedPermission",
    answer.status === 201 && answer.body.ok === true && answer.body.provider === "claude" &&
      answer.body.title === "atlas (fork 2)" && answer.body.assumedPermission === false &&
      answer.body.terminal.id === fork?.id && !JSON.stringify(answer.body).includes("--fork-session"),
    JSON.stringify(answer.body));
  check("success: the build is the source's spec, live, with the pre-minted Claude id",
    build.value.foregroundActive === true && build.value.sessionId === SRC_CLAUDE &&
      build.options.fork?.sessionId === NEW && build.options.codexThreadState === null &&
      build.options.assumeYolo === false, JSON.stringify(build.options));
  check("success: the spawn gets the version-2 fork launch in the source's folder, under a reserved id",
    spawn.id === fork?.id && /^99999999-/.test(spawn.id) && world.calls.closed.length === 0 && world.calls.removedLaunches.length === 0 &&
      spawn.cwd === CWD && spawn.cols === 100 && spawn.rows === 30 && spawn.initialAgentLaunch.kind === "fork" &&
      spawn.initialAgentLaunch.directory === "/state/agent-launches" && spawn.initialAgentLaunch.provider === "claude" &&
      spawn.initialAgentLaunch.sourceSessionId === SRC_CLAUDE && spawn.initialAgentLaunch.argv.includes(NEW),
    JSON.stringify(spawn));
  check("success: the fork's bind guard refuses SRC and expects NEW",
    JSON.stringify(fork?.agentForkGuard) === JSON.stringify({
      provider: "claude", sourceSessionId: SRC_CLAUDE, expectSessionId: NEW, bound: false,
    }), JSON.stringify(fork?.agentForkGuard));
  check("success: the titled workspace item was attached before the answer",
    world.calls.addItem.length === 1 && world.calls.addItem[0].answered === false &&
      world.calls.addItem[0].item.ref.terminalId === fork?.id && world.calls.addItem[0].item.title === "atlas (fork 2)",
    JSON.stringify(world.calls.addItem));
  check("success: the source's agentResume, claim, activity and guard are byte-identical", snapshot(world.source) === before);
  check("success: one log line names src, dst, provider and result",
    world.calls.logs.some((line) => line.startsWith(`[agent-fork] src=${world.sourceId.slice(0, 8)} dst=${fork.id.slice(0, 8)} provider=claude result=forked`)),
    JSON.stringify(world.calls.logs));
}
// The owner's resumeAssumeYolo reaches the build (phase 0 increment 0.11): a
// source with an unrecorded permission mode forks in ask mode without it.
{
  const world = makeWorld({ resumeAssumeYolo: true });
  const answer = await world.run();
  check("success: resumeAssumeYolo reaches the build as assumeYolo",
    answer.status === 201 && world.calls.build[0]?.options.assumeYolo === true, JSON.stringify(world.calls.build[0]?.options));
}
// success (Codex, exited source)
{
  const world = makeWorld({ provider: "codex", foregroundActive: false });
  world.state.identity = { state: "mismatch" }; // never consulted for an exited source
  world.source.aiSignalAt = world.state.now - 10; // nor is the settle
  const answer = await world.run();
  const fork = world.terminals.get(answer.body.terminal?.id);
  check("exited Codex source: forks as live, with its thread row, no settle, guard expects no id",
    answer.status === 201 && world.calls.delays.length === 0 &&
      world.calls.build[0].value.foregroundActive === true && world.calls.build[0].options.codexThreadState?.id === SRC_CODEX &&
      JSON.stringify(world.calls.build[0].options.fork) === "{}" &&
      JSON.stringify(fork?.agentForkGuard) === JSON.stringify({ provider: "codex", sourceSessionId: SRC_CODEX, expectSessionId: null, bound: false }),
    JSON.stringify({ answer: answer.body, guard: fork?.agentForkGuard }));
}
{
  const world = makeWorld({ foregroundActive: false });
  world.state.claimOwner = "77777777-0000-4000-8000-000000000000";
  check("an exited window marked duplicate (another owns the claim) still forks", (await world.run()).status === 201);
}
{
  const world = makeWorld({ title: "" });
  const answer = await world.run();
  check("an untitled source item: the fork is named after the folder", answer.body.title === "atlas-api (fork)", answer.body.title);
}

// spawn errors
for (const [label, error, status, want] of [
  ["the server began restarting mid-spawn", Object.assign(new Error("Server is restarting."), { status: 503 }), 503, "restarting"],
  ["the strict launch folder check", new Error("Review checkout is unavailable."), 409, "cwd-unavailable"],
  ["a missing folder", Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }), 409, "cwd-unavailable"],
  ["a ptyhost attach failure", new Error("ptyhost attach failed"), 500, "spawn-failed"],
  // terminal-host.js's agent launch with no zsh (phase 3 increment 3.24).
  ["no zsh for the launch", Object.assign(new Error("zsh is not installed, and agent sessions run in zsh."),
    { status: 409, code: "zsh-missing" }), 409, "zsh-missing"],
]) {
  const world = makeWorld();
  world.state.spawnError = error;
  const answer = await world.run();
  check(`spawn: ${label} -> ${status} ${want}, no item, its launch file dropped`,
    answer.status === status && answer.body.result === want && answer.body.code === forkRefusalCode(want) &&
      world.calls.addItem.length === 0 && world.calls.closed.length === 0 && world.calls.removedLaunches.length === 1,
    JSON.stringify(answer));
}
{
  const world = makeWorld();
  world.state.spawnError = Object.assign(new Error("EACCES: permission denied, mkdir '/state/agent-launches'"), {
    code: "EACCES", path: "/state/agent-launches",
  });
  const answer = await world.run();
  check("spawn: an fs error naming the launch directory is the server's -> 500 spawn-failed, not cwd-unavailable",
    answer.status === 500 && answer.body.result === "spawn-failed", JSON.stringify(answer));
}
for (const [label, error] of [
  ["the descriptor's ready write failed (EACCES)", Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" })],
  ["the descriptor's deadline passed during the spawn", new Error("The fork launch expired before starting; fork again.")],
]) {
  const world = makeWorld();
  world.state.spawnError = error;
  world.state.spawnErrorAfterRegister = true;
  const forkId = "99999999-0000-4000-8000-000000000001";
  const answer = await world.run();
  check(`spawn: ${label} after the host registered the terminal -> 500, the terminal closed, its launch dropped, no item`,
    answer.status === 500 && answer.body.result === "spawn-failed" && JSON.stringify(world.calls.closed) === JSON.stringify([forkId]) &&
      !world.terminals.has(forkId) && JSON.stringify(world.calls.removedLaunches) === JSON.stringify([`/state/agent-launches/${forkId}.json`]) &&
      world.calls.addItem.length === 0,
    JSON.stringify({ answer, closed: world.calls.closed, removed: world.calls.removedLaunches }));
}

// two windows sharing a title stem, forked concurrently
{
  const world = makeWorld({ title: "atlas" });
  const otherId = "22222222-2222-4333-8444-555555555555";
  const otherSession = "dddddddd-1111-4222-8333-444455556666";
  world.terminals.set(otherId, {
    ...world.source,
    id: otherId,
    agentResumeClaim: `claude:${otherSession}`,
    agentResume: { ...world.source.agentResume, sessionId: otherSession, transcriptPath: `/transcripts/${otherSession}.jsonl` },
  });
  world.workspace.items.push({ id: "it_2", type: "terminal", ref: { terminalId: otherId }, title: "atlas (fork)" });
  let release;
  world.state.spawnWait = new Promise((resolve) => { release = resolve; });
  const first = world.fork.forkTerminal(world.sourceId, { workspaceId: "ws_1" });
  const second = world.fork.forkTerminal(otherId, { workspaceId: "ws_1" });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const answers = await Promise.all([first, second]);
  const titles = answers.map((answer) => answer.body.title).sort();
  check("concurrent forks of two windows sharing a title stem get distinct titles",
    answers.every((answer) => answer.status === 201) && JSON.stringify(titles) === JSON.stringify(["atlas (fork 2)", "atlas (fork 3)"]) &&
      JSON.stringify(world.workspace.items.slice(2).map((item) => item.title).sort()) === JSON.stringify(titles),
    JSON.stringify({ titles, items: world.workspace.items.map((item) => item.title) }));
}
{
  const world = makeWorld();
  world.state.spawnError = null;
  const realSpawn = world.workspaceStore.get;
  world.workspaceStore.get = (id) => (world.calls.spawn.length ? null : realSpawn(id));
  const answer = await world.run();
  check("a workspace deleted mid-spawn: 201 for the running fork, logged, no item",
    answer.status === 201 && world.calls.addItem.length === 0 && world.calls.logs.some((line) => /is gone; the fork is not attached/.test(line)),
    JSON.stringify(world.calls.logs));
}

finish("probe-agent-fork-lib");
