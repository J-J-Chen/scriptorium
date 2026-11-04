// probe-agent-fork.mjs — POST /api/terminals/:id/fork end to end (agent-fork.js)
// against a real isolated server, real ptys and FAKE claude/codex CLIs that
// record their argv: no provider account or API call. The fakes run through
// the generated zsh wrappers (REPORT_VIEWER_REAL_CLAUDE/CODEX), publish what
// the real CLIs publish (Claude's PID map and SessionStart, Codex's open
// rollout), and a forked Codex holds its PARENT's rollout open next to its own
// (the parent newest), the worst case for the identity bootstrap.
//   - the route: 415 for a non-JSON body, 400 for a bad one, 404 for an
//     unknown terminal, each with its envelope code (4.5b); every 409
//     (another workspace, a plain shell, a Claude whose PID map names another
//     session) spawns nothing and writes no launch;
//   - Claude, mid-turn: 201 with the item and its title already attached; the
//     exact `--resume SRC --fork-session --session-id NEW` argv reached Claude;
//     the source's registry record, summary and transcript are byte-identical;
//     the fork's pane (its history ends in "Interrupted") stays idle with no
//     card or hot item; before the bind, hooks reporting SRC or a foreign id
//     (one the fork's PID map does not name) are refused; a Stop with NEW
//     binds NEW; after it, a Stop reporting SRC while the fork's own PID map
//     names SRC (an in-TUI `/resume SRC`, which the identity proof alone
//     would accept) is refused by the guard;
//   - a second Claude fork is titled "(fork 2)" and, after an in-TUI /clear
//     before its first turn (its PID map names a new id), binds that id;
//   - Codex, right after a Stop: 201; `-c`s before `fork`, `--no-daemon SRC`
//     last; the fork binds the id Codex minted through the bootstrap although
//     its process holds SRC open too; a Stop reporting SRC is refused (the
//     forked_from_id filter drops SRC from its root proof);
//   - a server restart's re-seed leaves all five windows on their own ids,
//     none duplicate-session.
// Teardown: harness.shutdown() (pkill of its state dir) plus pkill of the
// fixture root (the fakes' argv names it), a reaped tmpDir.
// Run: node scripts/probe-agent-fork.mjs (DUAL in probe-all.sh).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir } from "./probe-lib.mjs";

const root = tmpDir("agent-fork", { reap: true });
const realRoot = fs.realpathSync(root);
const checkout = path.join(root, "checkout");
const realCheckout = path.join(realRoot, "checkout");
const viewerBin = path.join(root, "viewer-bin");
const fakeBin = path.join(root, "fake-bin");
const claudeConfig = path.join(root, "claude-config");
const claudeRoot = path.join(root, "claude-projects");
const claudeProject = path.join(claudeRoot, "fixture");
const codexRoot = path.join(root, "codex-sessions");
const codexDay = path.join(codexRoot, "2026", "10", "27");
const codexStateDb = path.join(root, "state_5.sqlite");
const invocationLog = path.join(root, "invocations.jsonl");

// Fictional ids.
const CLAUDE_SRC = "f0f0f0f0-1111-4222-8333-444455556666";
const CODEX_SRC = "c0dec0de-1111-4222-8333-444455556666";
const CODEX_NEW = "c0dec0de-7777-4888-9999-aaaabbbbcccc";
const DRIFT_ID = "d0d0d0d0-1111-4222-8333-444455556666";
const FOREIGN_ID = "e0e0e0e0-1111-4222-8333-444455556666";
const CLEARED_ID = "c1ea4ed0-1111-4222-8333-444455556666";
const CLAUDE_MODEL = "claude-opus-4-8";
const CODEX_MODEL = "gpt-5.4";
const claudeSrcTranscript = path.join(claudeProject, `${CLAUDE_SRC}.jsonl`);
const codexSrcTranscript = path.join(codexDay, `rollout-2026-10-27T09-00-00-${CODEX_SRC}.jsonl`);
const codexNewTranscript = path.join(codexDay, `rollout-2026-10-27T09-30-00-${CODEX_NEW}.jsonl`);

for (const dir of [checkout, viewerBin, fakeBin, path.join(claudeConfig, "sessions"), claudeProject, codexDay,
  path.join(root, "reports"), path.join(root, "workspaces")]) {
  fs.mkdirSync(dir, { recursive: true });
}
// .viewer-bin inherits report-viewer's `"type": "module"` in a checkout.
fs.writeFileSync(path.join(viewerBin, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
fs.writeFileSync(invocationLog, "");

const writeJsonl = (file, records) =>
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
writeJsonl(claudeSrcTranscript, [
  { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: CLAUDE_SRC },
  { type: "user", sessionId: CLAUDE_SRC, message: { content: "Summarize the weekly audit." } },
  { type: "assistant", effort: "xhigh", message: { model: CLAUDE_MODEL }, sessionId: CLAUDE_SRC },
]);
const codexTurnContext = {
  type: "turn_context",
  payload: {
    model: CODEX_MODEL,
    effort: "high",
    approval_policy: "never",
    sandbox_policy: { type: "danger-full-access" },
    permission_profile: { type: "disabled" },
    cwd: realCheckout,
    workspace_roots: [],
  },
};
writeJsonl(codexSrcTranscript, [
  { type: "session_meta", payload: { id: CODEX_SRC, cwd: realCheckout, source: "cli" } },
  codexTurnContext,
]);
// What a TUI `codex fork` writes at startup: its own first session_meta names
// the parent; the copied history comes later, with the first turn.
writeJsonl(codexNewTranscript, [
  {
    type: "session_meta",
    payload: { id: CODEX_NEW, session_id: CODEX_NEW, forked_from_id: CODEX_SRC, cwd: realCheckout, source: "cli", history_mode: "paginated" },
  },
  { type: "event_msg", payload: { type: "thread_settings_applied" } },
]);
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;
const threadRow = (id, rollout) =>
  [id, rollout, "openai", realCheckout, JSON.stringify({ type: "disabled" }), "never", CODEX_MODEL, "high"]
    .map(sql)
    .concat([String(Math.floor(Date.now() / 1000)), String(Date.now())])
    .join(",");
execFileSync("sqlite3", [
  codexStateDb,
  [
    "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model_provider TEXT NOT NULL,",
    "cwd TEXT NOT NULL, sandbox_policy TEXT NOT NULL, approval_mode TEXT NOT NULL, model TEXT,",
    "reasoning_effort TEXT, updated_at INTEGER NOT NULL, updated_at_ms INTEGER);",
    `INSERT INTO threads VALUES (${threadRow(CODEX_SRC, codexSrcTranscript)}), (${threadRow(CODEX_NEW, codexNewTranscript)});`,
  ].join(" "),
]);

// One fake for both providers (its basename picks the provider). A fork is
// told apart by its argv alone, exactly as the server built it.
fs.writeFileSync(
  path.join(fakeBin, "claude"),
  `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const provider = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const env = process.env;
const signalUrl = env.REPORT_VIEWER_SIGNAL_URL || "";
const terminalId = (signalUrl.match(/\\/terminals\\/([^/]+)\\/signal/) || [])[1] || "";
const token = env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "";
const valueAfter = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const forking = provider === "codex" ? args.includes("fork") : args.includes("--fork-session");
let sessionId;
let transcript;
if (provider === "claude") {
  sessionId = forking ? valueAfter("--session-id") : env.FAKE_CLAUDE_SESSION_ID;
  transcript = path.join(env.FAKE_CLAUDE_PROJECT, sessionId + ".jsonl");
} else {
  sessionId = forking ? env.FAKE_CODEX_FORK_SESSION_ID : env.FAKE_CODEX_SESSION_ID;
  transcript = forking ? env.FAKE_CODEX_FORK_TRANSCRIPT : env.FAKE_CODEX_TRANSCRIPT;
}
fs.appendFileSync(env.FAKE_AGENT_INVOCATION_LOG, JSON.stringify({
  provider, args, forking, pid: process.pid, terminalId, sessionId, invocationToken: token, cwd: process.cwd(),
}) + "\\n");
const held = [];
if (provider === "claude") {
  // Claude's own PID -> session map (bound to this process's start).
  const local = execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).trim();
  const startedAt = Date.parse(local);
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, "sessions", process.pid + ".json"), JSON.stringify({
    pid: process.pid, sessionId, cwd: process.cwd(), startedAt: startedAt + 10,
    procStart: new Date(startedAt).toUTCString().replace(/ GMT$/, ""),
  }));
} else {
  held.push(fs.openSync(transcript, "r"));
  if (forking) {
    // The worst case: the parent rollout open too, and the newer of the two.
    held.push(fs.openSync(env.FAKE_CODEX_TRANSCRIPT, "r"));
    const older = new Date(Date.now() - 60000);
    fs.utimesSync(transcript, older, older);
  }
}
const post = (type, body) => fetch(signalUrl + (signalUrl.includes("?") ? "&" : "?") + "type=" + type +
  (token ? "&invocation=" + encodeURIComponent(token) : ""), {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
(async () => {
  // Codex fires SessionStart only at a fork's first user turn.
  if (!(provider === "codex" && forking)) {
    const response = await post(provider + "-session-start", {
      hook_event_name: "SessionStart", session_id: sessionId, transcript_path: transcript, cwd: process.cwd(),
      source: forking ? "fork" : "startup", model: valueAfter("--model") || env["FAKE_MODEL_" + provider],
      permission_mode: "bypassPermissions",
    });
    if (!response.ok && response.status !== 202) throw new Error("SessionStart POST failed: " + response.status);
  }
  if (forking && provider === "claude") {
    // A mid-turn source's history, as the forked TUI repaints it.
    process.stdout.write("> Summarize the weekly audit.\\r\\n  \\u23bf  Interrupted \\u00b7 What should Claude do instead?\\r\\n");
  }
  process.stdout.write("FAKE-" + provider + "-" + (forking ? "fork" : "startup") + "-READY\\r\\n");
  setInterval(() => {}, 1000);
})().catch((error) => {
  process.stderr.write("fake " + provider + ": " + error.message + "\\n");
  process.exit(70);
});
`,
  { mode: 0o755 },
);
fs.copyFileSync(path.join(fakeBin, "claude"), path.join(fakeBin, "codex"));
fs.chmodSync(path.join(fakeBin, "codex"), 0o755);

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_NOTIF_TEST: "1",
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS: "0",
    REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS: "0",
    REPORT_VIEWER_NOTIF_ONLINE_CHECK: "0",
    REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
    REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
    REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0",
    REPORT_VIEWER_AGENT_PS_TTL_MS: "0",
    REPORT_VIEWER_BIN_DIR_OVERRIDE: viewerBin,
    REPORT_VIEWER_REAL_CLAUDE: path.join(fakeBin, "claude"),
    REPORT_VIEWER_REAL_CODEX: path.join(fakeBin, "codex"),
    REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: claudeRoot,
    REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT: codexRoot,
    REPORT_VIEWER_CODEX_STATE_DB: codexStateDb,
    CLAUDE_CONFIG_DIR: claudeConfig,
    // Both forms: the fakes report the realpath (/private/var/...) as cwd.
    REPORT_VIEWER_FILE_ROOTS: [...new Set([root, realRoot])].join(":"),
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: checkout,
    REPORTS_DIR: path.join(root, "reports"),
    REPORT_VIEWER_WORKSPACES_DIR: path.join(root, "workspaces"),
    FAKE_AGENT_INVOCATION_LOG: invocationLog,
    FAKE_CLAUDE_SESSION_ID: CLAUDE_SRC,
    FAKE_CLAUDE_PROJECT: claudeProject,
    FAKE_MODEL_claude: CLAUDE_MODEL,
    FAKE_MODEL_codex: CODEX_MODEL,
    FAKE_CODEX_SESSION_ID: CODEX_SRC,
    FAKE_CODEX_TRANSCRIPT: codexSrcTranscript,
    FAKE_CODEX_FORK_SESSION_ID: CODEX_NEW,
    FAKE_CODEX_FORK_TRANSCRIPT: codexNewTranscript,
  },
});
const base = `http://127.0.0.1:${harness.port}`;
const launchDir = path.join(harness.stateDir, "agent-launches");

const getJson = async (route) => (await fetch(`${base}${route}`)).json();
async function postJson(route, body, contentType = "application/json") {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": contentType },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const postFork = (id, body, contentType) => postJson(`/api/terminals/${id}/fork`, body, contentType);
const terminalsList = async () => (await getJson("/api/terminals")).terminals;
const summary = async (id) => (await terminalsList()).find((entry) => entry.id === id) || null;
const workspace = async (id) => (await getJson("/api/workspaces")).workspaces.find((entry) => entry.id === id) || null;
const agentCard = async (id) =>
  (await getJson("/api/notifications")).notifications.find((entity) => entity.id === `agent:${id}`) || null;
const hotItem = async (id) => (await getJson("/api/tasks")).tasks.find((task) => task.id === `hot:${id}`) || null;
const invocations = () => fs.readFileSync(invocationLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const invocationFor = (terminalId) => invocations().find((entry) => entry.terminalId === terminalId) || null;
const launchFiles = () => { try { return fs.readdirSync(launchDir).sort(); } catch { return []; } };
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function registryEntry(id) {
  const registry = JSON.parse(fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"));
  return registry.terminals.find((entry) => entry.id === id) || null;
}
async function until(predicate, timeoutMs = 10000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${String(last?.message || "")}`);
    await sleep(75);
  }
}
async function signal(id, token, type, body) {
  const response = await fetch(
    `${base}/api/terminals/${id}/signal?type=${type}&invocation=${encodeURIComponent(token)}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  return { status: response.status, body: await response.json().catch(() => null) };
}
const claudeHook = (event, sessionId, transcriptPath = path.join(claudeProject, `${sessionId}.jsonl`)) => ({
  hook_event_name: event,
  session_id: sessionId,
  transcript_path: transcriptPath,
  cwd: realCheckout,
  model: CLAUDE_MODEL,
  permission_mode: "bypassPermissions",
  ...(event === "SessionStart" ? { source: "resume" } : {}),
});
const codexHook = (event, sessionId, transcriptPath) => ({
  hook_event_name: event,
  session_id: sessionId,
  transcript_path: transcriptPath,
  cwd: realCheckout,
  model: CODEX_MODEL,
});
const recoveryOf = async (id) => (await summary(id))?.agentRecovery || null;

const viewers = [];
async function openTerminal(workspaceId) {
  const created = await postJson("/api/terminals", { workspaceId, cols: 100, rows: 28 });
  if (created.status !== 201) throw new Error(`create terminal: ${created.status} ${JSON.stringify(created.body)}`);
  const viewer = await connectTerminal(harness.port, created.body.terminal.id);
  viewers.push(viewer);
  await viewer.settle(300, 5000);
  return { id: created.body.terminal.id, viewer };
}

try {
  const config = await getJson("/api/config");
  check("/api/config features.agentFork names the shipped providers", config.features?.agentFork === "claude,codex",
    JSON.stringify(config.features?.agentFork));

  const made = await postJson("/api/workspaces/create", { name: "Fork probe" });
  const other = await postJson("/api/workspaces/create", { name: "Elsewhere" });
  const W = made.body?.workspace?.id;
  const W2 = other.body?.workspace?.id;
  if (!W || !W2) throw new Error(`workspace create failed: ${JSON.stringify({ made, other })}`);

  // --- the Claude source: bound, titled, mid-turn ------------------------------------
  const claudeSrc = await openTerminal(W);
  const srcItem = (await workspace(W)).items.find((item) => item.ref?.terminalId === claudeSrc.id);
  await postJson("/api/workspaces/rename-item", { id: W, itemId: srcItem.id, title: "Audit" });
  claudeSrc.viewer.send("claude\r");
  await claudeSrc.viewer.waitFor(/FAKE-claude-startup-READY/, 10000);
  await until(async () => (await recoveryOf(claudeSrc.id))?.sessionId === CLAUDE_SRC, 10000, "the Claude source bound");
  const srcPid = invocationFor(claudeSrc.id).pid;
  const plain = await openTerminal(W);

  // --- the route's shape and every refusal spawn nothing ----------------------------
  {
    const terminalsBefore = (await terminalsList()).length;
    const invocationsBefore = invocations().length;
    const text = await postFork(claudeSrc.id, JSON.stringify({ workspaceId: W }), "text/plain");
    const form = await postFork(claudeSrc.id, `workspaceId=${W}`, "application/x-www-form-urlencoded");
    check("route: a non-JSON body -> 415 json-required",
      text.status === 415 && text.body?.ok === false && text.body?.code === "json-required" && form.status === 415,
      JSON.stringify({ text, form }));
    const bad = [
      await postFork(claudeSrc.id, {}),
      await postFork(claudeSrc.id, { workspaceId: 7 }),
      await postFork(claudeSrc.id, { workspaceId: "" }),
      await postFork(claudeSrc.id, { workspaceId: W, cols: "wide" }),
      await postFork(claudeSrc.id, "{"),
    ];
    check("route: a bad body -> 400 invalid_request", bad.every((answer) => answer.status === 400 && answer.body?.code === "invalid_request"),
      JSON.stringify(bad.map((a) => [a.status, a.body?.code])));
    const unknown = await postFork("00000000-0000-4000-8000-000000000000", { workspaceId: W });
    check("route: an unknown terminal -> 404 not-found (code terminal_not_found)",
      unknown.status === 404 && unknown.body?.result === "not-found" && unknown.body?.code === "terminal_not_found",
      JSON.stringify(unknown));

    const elsewhere = await postFork(claudeSrc.id, { workspaceId: W2 });
    check("409 source-not-in-workspace: the window is not in the named workspace",
      // The title lives on the item, which is not in W2: the folder names it.
      elsewhere.status === 409 && elsewhere.body?.result === "source-not-in-workspace" && elsewhere.body?.code === "source_not_in_workspace" &&
        /^checkout /.test(elsewhere.body?.error || ""),
      JSON.stringify(elsewhere));
    const shell = await postFork(plain.id, { workspaceId: W });
    check("409 no-session: a plain shell", shell.status === 409 && shell.body?.result === "no-session" && shell.body?.code === "no_session",
      JSON.stringify(shell));

    const mapPath = path.join(claudeConfig, "sessions", `${srcPid}.json`);
    const mapText = fs.readFileSync(mapPath, "utf8");
    fs.writeFileSync(mapPath, JSON.stringify({ ...JSON.parse(mapText), sessionId: DRIFT_ID }));
    const drift = await postFork(claudeSrc.id, { workspaceId: W });
    fs.writeFileSync(mapPath, mapText);
    check("409 identity-drift: Claude's PID map names another conversation",
      drift.status === 409 && drift.body?.result === "identity-drift" && drift.body?.code === "identity_drift", JSON.stringify(drift));

    check(
      "every refusal spawned nothing: no terminal, no agent invocation, no launch descriptor",
      (await terminalsList()).length === terminalsBefore && invocations().length === invocationsBefore && launchFiles().length === 0,
      JSON.stringify({ terminals: (await terminalsList()).length, terminalsBefore, launches: launchFiles() }),
    );
  }

  // --- Claude, mid-turn ---------------------------------------------------------------
  claudeSrc.viewer.send("Summarize the weekly audit.\r");
  const running = await until(async () => ((await summary(claudeSrc.id))?.activity?.state === "running" ? true : null), 8000,
    "the Claude source running").catch(() => false);
  check("setup: the Claude source is mid-turn (running)", running === true, JSON.stringify((await summary(claudeSrc.id))?.activity));
  await sleep(1200); // the registry's debounced save
  const srcRegistryBefore = JSON.stringify(registryEntry(claudeSrc.id)?.agentResume);
  const srcRecoveryBefore = JSON.stringify(await recoveryOf(claudeSrc.id));
  const srcTranscriptBefore = sha(claudeSrcTranscript);

  const forked = await postFork(claudeSrc.id, { workspaceId: W, cols: 100, rows: 28 });
  const claudeForkId = forked.body?.terminal?.id;
  const itemsRightAfter = (await workspace(W))?.items || [];
  check(
    "Claude mid-turn: 201 {ok, terminal, provider, title, assumedPermission}",
    forked.status === 201 && forked.body?.ok === true && typeof claudeForkId === "string" && forked.body.provider === "claude" &&
      forked.body.title === "Audit (fork)" && forked.body.assumedPermission === false,
    JSON.stringify(forked),
  );
  check(
    "the fork's item and title were attached before the 201",
    itemsRightAfter.some((item) => item.type === "terminal" && item.ref?.terminalId === claudeForkId && item.title === "Audit (fork)"),
    JSON.stringify(itemsRightAfter),
  );
  const claudeForkViewer = await connectTerminal(harness.port, claudeForkId);
  viewers.push(claudeForkViewer);
  const claudeFork = await until(() => invocationFor(claudeForkId), 10000, "the Claude fork invocation");
  const NEW = claudeFork.args[claudeFork.args.indexOf("--session-id") + 1];
  check(
    "the exact fork argv reached Claude (--resume SRC --fork-session --session-id NEW, the source's settings)",
    JSON.stringify(claudeFork.args.slice(claudeFork.args.indexOf("--resume"))) === JSON.stringify([
      "--resume", CLAUDE_SRC, "--fork-session", "--session-id", NEW, "--model", CLAUDE_MODEL, "--effort", "xhigh",
      "--dangerously-skip-permissions",
    ]) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(NEW) && NEW !== CLAUDE_SRC &&
      !claudeFork.args.includes("-n") && fs.realpathSync(claudeFork.cwd) === realCheckout,
    JSON.stringify(claudeFork),
  );
  check("the fork ran in the source's folder", (await summary(claudeForkId))?.cwd && fs.realpathSync((await summary(claudeForkId)).cwd) === realCheckout,
    JSON.stringify((await summary(claudeForkId))?.cwd));
  check("the one-shot launch was claimed (receipt only)",
    launchFiles().includes(`${claudeForkId}.json.claimed`) && !launchFiles().includes(`${claudeForkId}.json`), JSON.stringify(launchFiles()));
  await claudeForkViewer.waitFor(/FAKE-claude-fork-READY/, 10000);
  await claudeForkViewer.waitFor(/report-viewer: forking Claude session f0f0f0f0\.\.\./, 3000).then(() => true, () => false)
    .then((seen) => check("the pane shows the fork notice", seen, JSON.stringify(claudeForkViewer.bytes.slice(-400))));
  const forkToken = claudeFork.invocationToken;

  // The guard, before the bind: SRC and a foreign id are refused.
  await signal(claudeForkId, forkToken, "claude-session-start", claudeHook("SessionStart", CLAUDE_SRC, claudeSrcTranscript));
  await signal(claudeForkId, forkToken, "stop", claudeHook("Stop", CLAUDE_SRC, claudeSrcTranscript));
  fs.writeFileSync(path.join(claudeProject, `${FOREIGN_ID}.jsonl`), fs.readFileSync(claudeSrcTranscript, "utf8").replaceAll(CLAUDE_SRC, FOREIGN_ID));
  await signal(claudeForkId, forkToken, "claude-session-start", claudeHook("SessionStart", FOREIGN_ID));
  await sleep(1500);
  const forkBeforeBind = await summary(claudeForkId);
  const srcAfterGuard = await recoveryOf(claudeSrc.id);
  check(
    "guard: hooks reporting SRC or a foreign id never bind the fork",
    forkBeforeBind?.agentRecovery?.sessionId !== CLAUDE_SRC && forkBeforeBind?.agentRecovery?.sessionId !== FOREIGN_ID &&
      !forkBeforeBind?.agentRecovery?.errorCode,
    JSON.stringify(forkBeforeBind?.agentRecovery),
  );
  check("guard: the source keeps SRC, never duplicate-session",
    srcAfterGuard?.sessionId === CLAUDE_SRC && !srcAfterGuard?.errorCode, JSON.stringify(srcAfterGuard));
  check("guard: the refusals are logged",
    harness.logs().includes(`[agent-fork] ${claudeForkId.slice(0, 8)} refused claude id ${CLAUDE_SRC.slice(0, 8)} (the source's`) &&
      harness.logs().includes(`[agent-fork] ${claudeForkId.slice(0, 8)} refused claude id ${FOREIGN_ID.slice(0, 8)} (not the fork's`),
    harness.logs().split("\n").filter((line) => line.includes("[agent-fork]")).join("\n"));
  check(
    "the fork's pane (history ending in Interrupted) stays idle: no running state, no card, no hot item",
    forkBeforeBind?.activity?.state !== "running" && forkBeforeBind?.activity?.state !== "finished" &&
      !(await agentCard(claudeForkId)) && !(await hotItem(claudeForkId)),
    JSON.stringify({ activity: forkBeforeBind?.activity, card: await agentCard(claudeForkId), hot: await hotItem(claudeForkId) }),
  );

  // Claude writes <NEW>.jsonl at the first turn (metadata only: no model yet).
  writeJsonl(path.join(claudeProject, `${NEW}.jsonl`), [
    { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: NEW },
    { type: "user", sessionId: NEW, message: { content: "Now draft the summary." } },
  ]);
  await signal(claudeForkId, forkToken, "stop", claudeHook("Stop", NEW));
  const boundNew = await until(async () => {
    const recovery = await recoveryOf(claudeForkId);
    return recovery?.sessionId === NEW ? recovery : null;
  }, 8000, "the Claude fork bound NEW").catch(() => null);
  check("a Stop with NEW binds the fork to NEW", Boolean(boundNew) && !boundNew.errorCode, JSON.stringify(await recoveryOf(claudeForkId)));
  // After the bind, a Stop reporting SRC that the fork's PID map does not name:
  // the identity-mismatch proof (root refresh) already refuses it.
  await signal(claudeForkId, forkToken, "stop", claudeHook("Stop", CLAUDE_SRC, claudeSrcTranscript));
  await sleep(500);
  check("identity proof: a Stop reporting SRC after the bind, unproven by the fork's PID map, changes nothing",
    (await recoveryOf(claudeForkId))?.sessionId === NEW && (await recoveryOf(claudeSrc.id))?.sessionId === CLAUDE_SRC &&
      !(await recoveryOf(claudeSrc.id))?.errorCode,
    JSON.stringify({ fork: await recoveryOf(claudeForkId), source: await recoveryOf(claudeSrc.id) }));
  // The guard's own case: the fork's PID map names SRC (an in-TUI `/resume
  // SRC`), so the root proof WOULD accept the switch; binding it would fail the
  // claim (the source owns SRC) and turn the fork duplicate-session.
  {
    const forkMapPath = path.join(claudeConfig, "sessions", `${claudeFork.pid}.json`);
    const forkMapText = fs.readFileSync(forkMapPath, "utf8");
    fs.writeFileSync(forkMapPath, JSON.stringify({ ...JSON.parse(forkMapText), sessionId: CLAUDE_SRC }));
    await signal(claudeForkId, forkToken, "stop", claudeHook("Stop", CLAUDE_SRC, claudeSrcTranscript));
    await sleep(500);
    const forkAfter = await recoveryOf(claudeForkId);
    const srcAfter = await recoveryOf(claudeSrc.id);
    fs.writeFileSync(forkMapPath, forkMapText);
    check("guard: after the bind, a Stop reporting SRC that the fork's own PID map names is still refused",
      forkAfter?.sessionId === NEW && !forkAfter?.errorCode && srcAfter?.sessionId === CLAUDE_SRC && !srcAfter?.errorCode,
      JSON.stringify({ fork: forkAfter, source: srcAfter }));
  }
  await sleep(1200); // the registry's debounced save
  check(
    "the source is byte-identical: registry agentResume, summary agentRecovery, transcript",
    JSON.stringify(registryEntry(claudeSrc.id)?.agentResume) === srcRegistryBefore &&
      JSON.stringify(await recoveryOf(claudeSrc.id)) === srcRecoveryBefore && sha(claudeSrcTranscript) === srcTranscriptBefore,
    JSON.stringify({ before: srcRegistryBefore, after: registryEntry(claudeSrc.id)?.agentResume }),
  );

  // --- a second Claude fork: an in-TUI /clear before its first turn ----------------------
  let clearedForkId = null;
  {
    const forked2 = await postFork(claudeSrc.id, { workspaceId: W, cols: 100, rows: 28 });
    clearedForkId = forked2.body?.terminal?.id || null;
    check("a second fork of the same window is titled \"Audit (fork 2)\"",
      forked2.status === 201 && forked2.body?.title === "Audit (fork 2)", JSON.stringify(forked2));
    const fork2 = await until(() => invocationFor(clearedForkId), 10000, "the second Claude fork invocation");
    const NEW2 = fork2.args[fork2.args.indexOf("--session-id") + 1];
    // Its SessionStart (NEW2, no transcript yet) bound nothing. The user runs
    // /clear: Claude's PID map now names a fresh id, whose first turn writes it
    // (after the launch's bootstrap passes, so its Stop is what binds).
    await sleep(2600);
    const fork2MapPath = path.join(claudeConfig, "sessions", `${fork2.pid}.json`);
    const fork2Map = JSON.parse(fs.readFileSync(fork2MapPath, "utf8"));
    fs.writeFileSync(fork2MapPath, JSON.stringify({ ...fork2Map, sessionId: CLEARED_ID }));
    writeJsonl(path.join(claudeProject, `${CLEARED_ID}.jsonl`), [
      { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: CLEARED_ID },
      { type: "user", sessionId: CLEARED_ID, message: { content: "Start over with the quarterly numbers." } },
      { type: "assistant", effort: "xhigh", message: { model: CLAUDE_MODEL }, sessionId: CLEARED_ID },
    ]);
    const unboundBefore = (await recoveryOf(clearedForkId))?.sessionId || null;
    await signal(clearedForkId, fork2.invocationToken, "stop", claudeHook("Stop", CLEARED_ID));
    const cleared = await until(async () => {
      const recovery = await recoveryOf(clearedForkId);
      return recovery?.sessionId === CLEARED_ID ? recovery : null;
    }, 8000, "the cleared fork bound").catch(() => null);
    check("guard: an id the fork's own PID map names (an in-TUI /clear before the first turn) binds",
      unboundBefore !== NEW2 && unboundBefore !== CLAUDE_SRC && Boolean(cleared) && !cleared.errorCode,
      JSON.stringify({ unboundBefore, now: await recoveryOf(clearedForkId) }));
  }

  // --- Codex, right after a Stop --------------------------------------------------------
  const codexSrc = await openTerminal(W);
  codexSrc.viewer.send("codex\r");
  await codexSrc.viewer.waitFor(/FAKE-codex-startup-READY/, 10000);
  await until(async () => (await recoveryOf(codexSrc.id))?.sessionId === CODEX_SRC, 10000, "the Codex source bound");
  const codexSrcToken = invocationFor(codexSrc.id).invocationToken;
  await signal(codexSrc.id, codexSrcToken, "codex-stop", codexHook("Stop", CODEX_SRC, codexSrcTranscript));
  const codexForked = await postFork(codexSrc.id, { workspaceId: W, cols: 100, rows: 28 });
  const codexForkId = codexForked.body?.terminal?.id;
  check(
    "Codex right after a Stop: 201, the untitled source's folder names the fork",
    codexForked.status === 201 && codexForked.body?.provider === "codex" && codexForked.body.title === "checkout (fork)" &&
      ((await workspace(W))?.items || []).some((item) => item.ref?.terminalId === codexForkId && item.title === "checkout (fork)"),
    JSON.stringify(codexForked),
  );
  const codexFork = await until(() => invocationFor(codexForkId), 10000, "the Codex fork invocation");
  const forkAt = codexFork.args.indexOf("fork");
  check(
    "the exact fork argv reached Codex: root -c's before `fork`, --no-daemon SRC last",
    forkAt > 0 &&
      JSON.stringify(codexFork.args.slice(forkAt)) === JSON.stringify([
        "fork", "--model", CODEX_MODEL, "-C", realCheckout, "--dangerously-bypass-approvals-and-sandbox", "--no-daemon", CODEX_SRC,
      ]) &&
      codexFork.args.slice(0, forkAt).includes('model_reasoning_effort="high"') &&
      codexFork.args.slice(0, forkAt).includes('model_provider="openai"') &&
      codexFork.args.slice(0, forkAt).some((arg) => arg.startsWith("hooks.")),
    JSON.stringify(codexFork.args),
  );
  const codexBound = await until(async () => {
    const recovery = await recoveryOf(codexForkId);
    return recovery?.sessionId === CODEX_NEW ? recovery : null;
  }, 20000, "the Codex fork bound").catch(() => null);
  check(
    "the Codex fork binds the id Codex minted, though its process holds SRC open (and newer)",
    Boolean(codexBound) && !codexBound.errorCode,
    JSON.stringify(await recoveryOf(codexForkId)),
  );
  await signal(codexForkId, codexFork.invocationToken, "codex-stop", codexHook("Stop", CODEX_SRC, codexSrcTranscript));
  await sleep(500);
  check(
    "a Codex Stop reporting SRC on the fork changes nothing (the forked_from_id filter drops SRC from the root proof)",
    (await recoveryOf(codexForkId))?.sessionId === CODEX_NEW && (await recoveryOf(codexSrc.id))?.sessionId === CODEX_SRC &&
      !(await recoveryOf(codexSrc.id))?.errorCode && !(await recoveryOf(codexForkId))?.errorCode,
    JSON.stringify({ fork: await recoveryOf(codexForkId), source: await recoveryOf(codexSrc.id) }),
  );

  // --- a restart's re-seed (no in-memory guard) -----------------------------------------
  for (const viewer of viewers.splice(0)) viewer.close();
  await sleep(1200); // the registry's debounced save
  await harness.restart();
  const expected = [
    [claudeSrc.id, CLAUDE_SRC, "Claude source"],
    [claudeForkId, NEW, "Claude fork"],
    [clearedForkId, CLEARED_ID, "cleared Claude fork"],
    [codexSrc.id, CODEX_SRC, "Codex source"],
    [codexForkId, CODEX_NEW, "Codex fork"],
  ];
  // Let the boot reconcile and its bootstrap passes run.
  await until(async () => {
    const list = await terminalsList();
    return expected.every(([id]) => list.find((entry) => entry.id === id)?.agentRecovery?.state === "tracked");
  }, 15000, "every window tracked again").catch(() => {});
  await sleep(4000);
  const after = await terminalsList();
  for (const [id, sessionId, label] of expected) {
    const recovery = after.find((entry) => entry.id === id)?.agentRecovery;
    check(`restart re-seed: the ${label} keeps its own id, never duplicate-session`,
      recovery?.sessionId === sessionId && !recovery?.errorCode && recovery?.foregroundActive === true, JSON.stringify(recovery));
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  for (const viewer of viewers) viewer.close();
  await harness.shutdown();
  // The fakes' argv names the fixture root, not the state dir.
  try {
    execFileSync("pkill", ["-f", root], { stdio: "ignore" });
  } catch {
    /* nothing left to end */
  }
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-agent-fork");
