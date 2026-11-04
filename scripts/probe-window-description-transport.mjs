#!/usr/bin/env node
// probe-window-description-transport.mjs — window hover descriptions end to end
// on an isolated server: a Claude terminal bound to a synthetic transcript
// finishes a turn (the _test agent-activity seam -> setTerminalActivity), the
// server describes it through a FAKE codex binary, and /api/terminals carries
// windowDescription. Pins: the plain shell's null field, the digest reaching
// the describer on stdin only, an allowlisted child env, the 0600 store
// surviving a restart, a used-up allowance reported as a fixed code, and a
// closed window leaving the store; the agent's own session name (agentTitle)
// on the row, the current headline shown to a later call after the <earlier>
// block (previous description + history), the history on the row and across
// the restart, the compaction seed on the first call only, a Stop that leaves
// background work running (signal "running") described while the terminal
// stays running, and an on-demand ask refreshing a grown transcript; a Cursor
// window bound by its Stop hook to a fixture chat described from its
// agent-transcripts JSONL and named from its meta.json, its store.db and
// prompt_history.json never opened, an auto-turn's Stop while the finish is
// still surfaced making no call, and the next Stop after the user's submit
// making one. Never a real model call: the describer binary is a fixture and
// Claude routing is off, so core provides no claude.inferenceGateway service
// and the window-descriptions plugin's chain is Codex-only (3.14): a Codex
// failure never spawns the fake, argv-recording claude binary it is given.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootNotifServer, agentActivity, check, finish, sleep } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

const fixture = fileURLToPath(new URL("./fixtures/window-description-codex-cli.mjs", import.meta.url));
const root = tmpDir("window-desc-e2e", { reap: true });
const transcriptRoot = path.join(root, "claude");
const claudeConfig = path.join(transcriptRoot, "config");
fsSync.mkdirSync(path.join(claudeConfig, "sessions"), { recursive: true });
const SESSION_ID = "a1b2c3d4-1111-4222-8333-944455556666";
const projectDir = path.join(transcriptRoot, "fixture");
fsSync.mkdirSync(projectDir, { recursive: true });
const transcript = path.join(projectDir, `${SESSION_ID}.jsonl`);
const record = (value) => `${JSON.stringify({ sessionId: SESSION_ID, timestamp: new Date().toISOString(), ...value })}\n`;
fsSync.writeFileSync(transcript, [
  record({ type: "permission-mode", permissionMode: "bypassPermissions" }),
  record({
    type: "user", uuid: "u-0", isSidechain: false, isCompactSummary: true, isVisibleInTranscriptOnly: true,
    message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n6. All user messages:\n   - \"SEED-MARKER sketch the alpha widget\"\n\n7. Pending Tasks:\n   - none" },
  }),
  record({
    type: "user", uuid: "u-1", isSidechain: false, origin: { kind: "human" },
    message: { role: "user", content: "Please fix the MARKER-ALPHA widget in widget.js" },
  }),
  record({
    type: "assistant", uuid: "a-1", isSidechain: false,
    message: { role: "assistant", content: [{ type: "text", text: "I fixed the widget. Want me to run the tests?" }] },
  }),
  record({ type: "system", subtype: "turn_duration", durationMs: 4000, uuid: "s-1" }),
  record({ type: "ai-title", aiTitle: "Fix the alpha widget" }),
].join(""));
// A Cursor chat: the CLI's JSONL copy of it, its meta.json, and decoys the
// server must never open: a cold WAL-mode store.db (any SQLite open, even
// read-only, leaves -wal/-shm beside it) and prompt_history.json.
const cursorChats = path.join(root, "cursor-chats");
const cursorProjects = path.join(root, "cursor-projects");
const CURSOR_ID = "d1b2c3d4-1111-4222-8333-944455556669";
const CURSOR_WS = "/work/app";
const cursorChat = path.join(cursorChats, createHash("md5").update(CURSOR_WS).digest("hex"), CURSOR_ID);
const cursorStore = path.join(cursorChat, "store.db");
const cursorJsonl = path.join(cursorProjects, "work-app", "agent-transcripts", CURSOR_ID, `${CURSOR_ID}.jsonl`);
fsSync.mkdirSync(cursorChat, { recursive: true });
fsSync.mkdirSync(path.dirname(cursorJsonl), { recursive: true });
{
  const db = new DatabaseSync(cursorStore);
  db.exec("pragma journal_mode=wal; create table meta(key text primary key, value text); insert into meta values ('blobEncryptionKey', 'DECOY-STORE-NEVER-READ');");
  db.close();
}
fsSync.writeFileSync(path.join(cursorChat, "prompt_history.json"), JSON.stringify(["DECOY-HISTORY-NEVER-READ"]));
fsSync.writeFileSync(path.join(cursorChat, "meta.json"), JSON.stringify({
  schemaVersion: 1, createdAtMs: Date.now() - 60_000, hasConversation: true, title: "Fix cost totals", updatedAtMs: Date.now(), cwd: CURSOR_WS,
}));
const cursorRecord = (value) => `${JSON.stringify(value)}\n`;
fsSync.writeFileSync(cursorJsonl, [
  cursorRecord({ role: "user", message: { content: [{ type: "text", text: "<timestamp>Wednesday, Oct 14, 2026, 9:05 AM (UTC-7)</timestamp>\n<user_query>Fix the CURSOR-MARKER cost totals</user_query>" }] } }),
  cursorRecord({ role: "assistant", message: { content: [{ type: "text", text: "Fixed the cost totals." }, { type: "tool_use", name: "Read", input: { path: "/work/app/src/cost.ts" } }] } }),
  cursorRecord({ type: "turn_ended", status: "success" }),
].join(""));
const log = path.join(root, "codex-calls.jsonl");
const wrapper = path.join(root, "codex");
fsSync.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${log}" "$@"\n`, { mode: 0o755 });
const calls = () => {
  try { return fsSync.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
// The Claude fallback's binary: a fake that records its argv if it ever runs.
const claudeLog = path.join(root, "claude-argv.log");
const claudeFake = path.join(root, "fake-claude");
fsSync.writeFileSync(claudeFake, `#!/bin/sh\necho "$@" >> "${claudeLog}"\nexit 1\n`, { mode: 0o755 });

const h = await bootNotifServer({
  REPORT_VIEWER_TASKS: "1",
  REPORT_VIEWER_TASKS_TEST: "1",
  REPORT_VIEWER_BIN_DIR_OVERRIDE: path.join(root, "bin"),
  REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: transcriptRoot,
  CLAUDE_CONFIG_DIR: claudeConfig,
  REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
  REPORT_VIEWER_CURSOR_CHAT_ROOT: cursorChats,
  REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT: cursorProjects,
  REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1",
  REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: wrapper,
  REPORT_VIEWER_WINDOW_DESCRIPTIONS_CLAUDE: claudeFake,
  REPORT_VIEWER_WINDOW_DESCRIPTIONS_DEBOUNCE_MS: "150",
});
const base = `http://127.0.0.1:${h.port}`;
const rows = async () => (await (await fetch(`${base}/api/terminals`)).json()).terminals;
const row = async (id) => (await rows()).find((terminal) => terminal.id === id);
async function waitFor(fn, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  return null;
}
const post = (route, body) => fetch(`${base}${route}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
async function finishTurn(id) {
  await post("/api/tasks/_test/arm-agent", { id, kind: "claude" });
  await agentActivity(h.port, id, "finished");
}

try {
  const agent = await h.createTerminal();
  const shell = await h.createTerminal();
  const before = await row(agent.id);
  check("before any agent: the field is present and null (feature on)",
    Object.hasOwn(before, "windowDescription") && before.windowDescription === null);

  const bind = await post(`/api/terminals/${agent.id}/signal?type=claude-session-start`, {
    hook_event_name: "SessionStart", session_id: SESSION_ID, transcript_path: transcript,
    cwd: os.homedir(), source: "startup", model: "claude-opus-4-8", permission_mode: "bypassPermissions",
  });
  check("fixture: the Claude transcript binds to the terminal", bind.ok && (await row(agent.id)).agentRecovery?.sessionId === SESSION_ID);
  const named = await waitFor(async () => (await row(agent.id)).agentTitle === "Fix the alpha widget");
  check("the agent's own session name (ai-title) is on the row before any description, at no model cost",
    Boolean(named) && (await row(agent.id)).windowDescription === null && calls().length === 0);

  await finishTurn(agent.id);
  const updating = await waitFor(async () => (await row(agent.id)).windowDescription?.status === "updating");
  check("a finished turn shows 'updating' while the description is pending", Boolean(updating));
  const ready = await waitFor(async () => {
    const value = (await row(agent.id)).windowDescription;
    return value?.status === "ready" ? value : null;
  });
  check("the turn is described through the codex describer",
    ready?.headline === "Fixing the alpha widget" && ready.provider === "codex" && /alpha widget/.test(ready.description));
  check("the row carries the model's history", JSON.stringify(ready?.history) === '["Read the alpha widget code"]', JSON.stringify(ready));
  const agentRow = JSON.stringify(await row(agent.id));
  check("/api/terminals carries no transcript path or digest text",
    !agentRow.includes(transcript) && !agentRow.includes("MARKER-ALPHA") && !agentRow.includes("<session>"));
  const [first] = calls();
  check("the digest reaches the describer on stdin only",
    first?.input.includes("MARKER-ALPHA") && first.input.startsWith("<session>") && !first.args.join(" ").includes("MARKER"));
  check("the first call (no history yet) carries the compaction seed and no <earlier> block",
    first?.input.includes("EARLIER IN SESSION") && first.input.includes("SEED-MARKER") && !first.input.includes("<earlier>"));
  check("the describer runs the locked-down exec (ephemeral, ignore user config, low effort)",
    first?.args[0] === "exec" && first.args.includes("--ephemeral") && first.args.includes("--ignore-user-config") &&
      first.args.includes('model_reasoning_effort="low"'));
  check("the describer's env carries no REPORT_VIEWER_*/token/key names (no hook can fire back)",
    first && !first.envKeys.some((key) => /REPORT_VIEWER|TOKEN|KEY|SECRET|BASE_URL/.test(key)));

  await finishTurn(shell.id);
  await sleep(600);
  check("a plain shell is never described", calls().length === 1 && (await row(shell.id)).windowDescription === null);

  await finishTurn(agent.id);
  await sleep(800);
  check("an unchanged transcript is not described again", calls().length === 1 && (await row(agent.id)).windowDescription?.status === "ready");

  // A used-up allowance: fixed code, previous description kept.
  fsSync.writeFileSync(`${log}.mode`, "quota");
  fsSync.appendFileSync(transcript, [
    record({ type: "user", uuid: "u-2", isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: "Now run the tests" } }),
    record({ type: "assistant", uuid: "a-2", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "Tests pass." }] } }),
    record({ type: "system", subtype: "turn_duration", durationMs: 2000, uuid: "s-2" }),
  ].join(""));
  await finishTurn(agent.id);
  const failed = await waitFor(async () => {
    const value = (await row(agent.id)).windowDescription;
    return value?.status === "failed" ? value : null;
  });
  check("a used-up Codex allowance reports a fixed code and keeps the last description",
    failed?.error === "limits" && failed.headline === "Fixing the alpha widget" && !JSON.stringify(failed).includes("fake-secret"));
  const later = calls().at(-1)?.input || "";
  check("a later call carries the previous description and history, then the current headline as the last line",
    later.endsWith("</session>\n<earlier>\nPREVIOUS DESCRIPTION: You asked to fix the alpha widget. The agent changed it and is waiting for your review.\n" +
      "HISTORY:\n- Read the alpha widget code\n</earlier>\nCURRENT HEADLINE: Fixing the alpha widget") && !calls()[0].input.includes("CURRENT HEADLINE"),
    JSON.stringify(later.slice(-260)));
  check("... and, with a history now, no compaction seed", !later.includes("EARLIER IN SESSION") && !later.includes("SEED-MARKER"));
  check("a failure keeps the history on the row", JSON.stringify(failed?.history) === '["Read the alpha widget code"]');
  check("no gateway service (Claude routing off): the chain is Codex-only, so the failure never spawned the claude binary",
    !fsSync.existsSync(claudeLog), fsSync.existsSync(claudeLog) ? fsSync.readFileSync(claudeLog, "utf8") : "");
  fsSync.rmSync(`${log}.mode`, { force: true });

  // The store survives a restart and holds no digest or path.
  await sleep(1800); // past the store's save debounce
  const storePath = path.join(h.stateDir, "window-descriptions.json");
  const storeText = fsSync.readFileSync(storePath, "utf8");
  check("store: 0600, no transcript path, no digest or prompt text; the history as model text",
    (fsSync.statSync(storePath).mode & 0o777) === 0o600 && !storeText.includes(transcript) && !storeText.includes("MARKER-ALPHA") &&
      !storeText.includes("SEED-MARKER") && !storeText.includes("<earlier>") &&
      JSON.stringify(JSON.parse(storeText).entries[agent.id]?.history) === '["Read the alpha widget code"]');
  await h.restart();
  const restored = await waitFor(async () => {
    try {
      const value = (await row(agent.id))?.windowDescription;
      return value?.headline ? value : null;
    } catch { return null; }
  }, 30_000);
  check("after a restart the description and its history are restored",
    restored?.headline === "Fixing the alpha widget" && JSON.stringify(restored.history) === '["Read the alpha widget code"]', JSON.stringify(restored));

  // Closing the window drops its entry.
  await fetch(`${base}/api/terminals/${agent.id}`, { method: "DELETE" });
  const gone = await waitFor(async () => {
    try { return !JSON.parse(fsSync.readFileSync(storePath, "utf8")).entries[agent.id]; } catch { return false; }
  }, 8_000);
  check("closing the window removes its description from the store", Boolean(gone));

  // On demand: the hover card asks for a window whose turns all ended before
  // the feature (no settle will come). JSON only; refused for a plain shell.
  const fresh = await h.createTerminal();
  const SESSION_2 = "b1b2c3d4-1111-4222-8333-944455556667";
  const transcript2 = path.join(projectDir, `${SESSION_2}.jsonl`);
  const record2 = (value) => `${JSON.stringify({ sessionId: SESSION_2, timestamp: new Date().toISOString(), ...value })}\n`;
  fsSync.writeFileSync(transcript2, [
    record2({ type: "user", uuid: "u-9", isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: "Tidy the README" } }),
    record2({ type: "assistant", uuid: "a-9", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "Tidied it." }] } }),
    record2({ type: "system", subtype: "turn_duration", durationMs: 1000, uuid: "s-9" }),
  ].join(""));
  await post(`/api/terminals/${fresh.id}/signal?type=claude-session-start`, {
    hook_event_name: "SessionStart", session_id: SESSION_2, transcript_path: transcript2,
    cwd: os.homedir(), source: "startup", model: "claude-opus-4-8", permission_mode: "bypassPermissions",
  });
  const askUrl = (id) => `${base}/api/terminals/${id}/describe`;
  const notJson = await fetch(askUrl(fresh.id), { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  check("describe route: a non-JSON POST is refused with 415", notJson.status === 415);
  const callsBefore = calls().length;
  const asked = await (await post(`/api/terminals/${fresh.id}/describe`, {})).json();
  check("describe route: an idle undescribed agent window is queued", asked.ok === true && asked.result === "queued", JSON.stringify(asked));
  const onDemand = await waitFor(async () => {
    const value = (await row(fresh.id))?.windowDescription;
    return value?.status === "ready" ? value : null;
  });
  check("describe route: the window is described without a turn ending", onDemand?.headline === "Fixture session" && calls().length === callsBefore + 1);
  const again = await (await post(`/api/terminals/${fresh.id}/describe`, {})).json();
  check("describe route: asking again costs nothing ('described')", again.result === "described" && calls().length === callsBefore + 1);
  const shellAsk = await (await post(`/api/terminals/${shell.id}/describe`, {})).json();
  check("describe route: a plain shell is refused ('not-agent')", shellAsk.ok === false && shellAsk.result === "not-agent", JSON.stringify(shellAsk));
  fsSync.appendFileSync(transcript2, [
    record2({ type: "user", uuid: "u-10", isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: "Now the CHANGELOG" } }),
    record2({ type: "assistant", uuid: "a-10", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "Updated it." }] } }),
  ].join(""));
  const grown = await (await post(`/api/terminals/${fresh.id}/describe`, {})).json();
  check("describe route: a transcript that grew since is queued again", grown.result === "queued", JSON.stringify(grown));
  check("describe route: ... and re-described", Boolean(await waitFor(async () => calls().length === callsBefore + 2)));

  // A Stop that leaves background work running: the signal's "running" type.
  // The terminal stays running, but the turn so far is described.
  const parked = await h.createTerminal();
  const SESSION_3 = "c1b2c3d4-1111-4222-8333-944455556668";
  const transcript3 = path.join(projectDir, `${SESSION_3}.jsonl`);
  fsSync.writeFileSync(transcript3, [
    JSON.stringify({ sessionId: SESSION_3, type: "user", uuid: "u-20", isSidechain: false, origin: { kind: "human" }, timestamp: new Date().toISOString(), message: { role: "user", content: "Run the release workflow" } }),
    JSON.stringify({ sessionId: SESSION_3, type: "assistant", uuid: "a-20", isSidechain: false, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Started the workflow in the background." }] } }),
    JSON.stringify({ sessionId: SESSION_3, type: "ai-title", aiTitle: "Release workflow run" }),
  ].join("\n") + "\n");
  await post(`/api/terminals/${parked.id}/signal?type=claude-session-start`, {
    hook_event_name: "SessionStart", session_id: SESSION_3, transcript_path: transcript3,
    cwd: os.homedir(), source: "startup", model: "claude-opus-4-8", permission_mode: "bypassPermissions",
  });
  await post("/api/tasks/_test/arm-agent", { id: parked.id, kind: "claude" });
  const parkedCalls = calls().length;
  const heldSignal = await post(`/api/terminals/${parked.id}/signal?type=running`, {});
  const heldReady = await waitFor(async () => {
    const value = await row(parked.id);
    return value?.windowDescription?.status === "ready" ? value : null;
  });
  check("held Stop: described while the terminal stays running",
    heldSignal.ok && heldReady?.activity?.state === "running" && calls().length === parkedCalls + 1, JSON.stringify(heldReady?.activity));
  check("held Stop: the session name is on the row too", heldReady?.agentTitle === "Release workflow run");

  // Cursor: its Stop hook binds the window to the chat's store.db; the
  // description reads the JSONL copy and the name comes from meta.json.
  const cursor = await h.createTerminal();
  await post("/api/tasks/_test/arm-agent", { id: cursor.id, kind: "cursor" });
  const cursorCalls = calls().length;
  // The CLI's first Stop carries no path: the server finds the chat's store.db.
  const stop = await post(`/api/terminals/${cursor.id}/signal?type=cursor-stop`, {
    hook_event_name: "stop", conversation_id: CURSOR_ID, status: "completed",
    last_assistant_message: "Fixed the cost totals.",
  });
  const cursorReady = await waitFor(async () => {
    const value = await row(cursor.id);
    return value?.windowDescription?.status === "ready" ? value : null;
  });
  check("cursor: the Stop hook binds the window to its chat", stop.ok && cursorReady?.agentRecovery?.provider === "cursor" &&
    cursorReady.agentRecovery.sessionId === CURSOR_ID, JSON.stringify(cursorReady?.agentRecovery));
  const cursorInput = calls().at(-1)?.input || "";
  check("cursor: the finished turn is described from the JSONL (one call)",
    calls().length === cursorCalls + 1 && /Cursor agent session/.test(cursorInput) && cursorInput.includes("CURSOR-MARKER") &&
      cursorInput.includes("read cost.ts") && !cursorInput.includes("DECOY"), cursorInput.slice(0, 400));
  check("cursor: the chat's title reaches the digest and the row", /TOPIC \(Cursor's auto title\): Fix cost totals/.test(cursorInput) &&
    Boolean(await waitFor(async () => (await row(cursor.id))?.agentTitle === "Fix cost totals")));
  check("cursor: the row carries no chat path", !JSON.stringify(await row(cursor.id)).includes(cursorChats));

  // An auto-turn (a background task woke the agent) while the finish is still
  // surfaced: its Stop makes no call. Later Stops carry the JSONL's path.
  const cursorStop = (message) => post(`/api/terminals/${cursor.id}/signal?type=cursor-stop`, {
    hook_event_name: "stop", conversation_id: CURSOR_ID, transcript_path: cursorJsonl, status: "completed", last_assistant_message: message,
  });
  const cursorState = async (state) => Boolean(await waitFor(async () => (await row(cursor.id))?.activity?.state === state, 10_000));
  await post("/api/tasks/_test/arm-agent", { id: cursor.id, kind: "cursor" });
  fsSync.writeFileSync(cursorJsonl, fsSync.readFileSync(cursorJsonl, "utf8").replace(/\{"type":"turn_ended"[^\n]*\n$/, "") + [
    cursorRecord({ role: "user", message: { content: [{ type: "text", text: "<timestamp>Wednesday, Oct 14, 2026, 9:20 AM (UTC-7)</timestamp>" }] } }),
    cursorRecord({ role: "assistant", message: { content: [{ type: "text", text: "The background build passed." }] } }),
    cursorRecord({ type: "turn_ended", status: "success" }),
  ].join(""));
  const auto = await cursorStop("The background build passed.");
  const autoSettled = await cursorState("finished");
  await sleep(1200); // well past the 150ms debounce
  check("cursor: an auto-turn's Stop while the finish is still surfaced makes no call",
    auto.ok && autoSettled && calls().length === cursorCalls + 1 && (await row(cursor.id))?.windowDescription?.status === "ready",
    JSON.stringify({ calls: calls().length - cursorCalls, row: (await row(cursor.id))?.windowDescription?.status }));
  // The user's next ask resolves the finish, so its turn describes at once.
  const submit = await post(`/api/terminals/${cursor.id}/signal?type=cursor-submit`, {
    hook_event_name: "beforeSubmitPrompt", conversation_id: CURSOR_ID, prompt: "now add CURSOR-NEXT tests",
  });
  const submitRunning = await cursorState("running");
  fsSync.writeFileSync(cursorJsonl, fsSync.readFileSync(cursorJsonl, "utf8").replace(/\{"type":"turn_ended"[^\n]*\n$/, "") + [
    cursorRecord({ role: "user", message: { content: [{ type: "text", text: "<timestamp>Wednesday, Oct 14, 2026, 9:30 AM (UTC-7)</timestamp>\n<user_query>now add CURSOR-NEXT tests</user_query>" }] } }),
    cursorRecord({ role: "assistant", message: { content: [{ type: "text", text: "Added the tests." }] } }),
    cursorRecord({ type: "turn_ended", status: "success" }),
  ].join(""));
  await sleep(2600); // past the signal fence after the submit
  await cursorStop("Added the tests.");
  const nextCall = await waitFor(async () => calls().length === cursorCalls + 2);
  check("cursor: after the user's submit, the next Stop is described (one call)",
    submit.ok && submitRunning && Boolean(nextCall) && (calls().at(-1)?.input || "").includes("CURSOR-NEXT"),
    JSON.stringify({ submit: submit.status, submitRunning, calls: calls().length - cursorCalls, activity: (await row(cursor.id))?.activity?.state }));
  check("cursor: the bound store.db and prompt_history.json were never opened (no -wal/-shm, no sentinel in any digest)",
    fsSync.readdirSync(cursorChat).sort().join() === "meta.json,prompt_history.json,store.db" &&
      !calls().some((call) => /DECOY-(STORE|HISTORY)/.test(call.input)), fsSync.readdirSync(cursorChat).sort().join());
  check("the claude binary never ran, in any case above (no gateway service, no Claude describer)", !fsSync.existsSync(claudeLog));
  // Negative self-test: the poll helper reports a miss as null.
  check("self-test: waitFor returns null on timeout", (await waitFor(async () => false, 200)) === null);
} finally {
  await h.shutdown();
}
finish("probe-window-description-transport");
