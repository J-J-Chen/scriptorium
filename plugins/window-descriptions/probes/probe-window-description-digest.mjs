#!/usr/bin/env node
// probe-window-description-digest.mjs — PURE unit (a plugin unit probe since
// 3.14) for the window-descriptions plugin's server/window-description-digest.js
// (the bounded transcript digest behind window hover descriptions, incl. the
// compaction-summary seed for a window with no history yet) and
// agent-resume's trustedAgentTranscriptPath and trustedCursorDescribeFiles (the
// re-trust before every read).
// Every fixture is SYNTHETIC, written to a throwaway os.tmpdir() dir and removed
// at the end: never a real transcript. fs.promises.open is wrapped to count the
// bytes the digest reads, so the head/tail bounds are pinned by measurement.
// Run: bash scripts/run-probe.sh probe-window-description-digest
import fsp from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { trustedAgentTranscriptPath, trustedCursorDescribeFiles } from "../../../plugin-sdk.js";
import {
  buildWindowDigest, DIGEST_CAP, readAgentTitle, transcriptStatKey,
} from "../server/window-description-digest.js";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";

const KiB = 1024;
const MiB = 1024 * KiB;
const CLAUDE_HEAD = 128 * KiB;
const CODEX_HEAD = 512 * KiB;
const TAIL = MiB;
const INDEX_TAIL = 64 * KiB;
const NOW = Date.parse("2026-10-01T12:00:00Z");

// ---- read accounting: every fs.promises.open the digest makes ----------------
const io = { opens: [], bytes: new Map() };
const realOpen = fsp.open;
fsp.open = async (...args) => {
  const fh = await realOpen(...args);
  const file = String(args[0]);
  io.opens.push(file);
  const realRead = fh.read.bind(fh);
  fh.read = async (...a) => {
    const r = await realRead(...a);
    io.bytes.set(file, (io.bytes.get(file) || 0) + r.bytesRead);
    return r;
  };
  return fh;
};
// Every path read or opened, sync or async (the Cursor chat's store.db and
// prompt_history.json must never be), and every directory listed (the Cursor
// resolver's fallback scan).
const touched = [];
const listed = [];
for (const [obj, name, log] of [[fsSync, "readFileSync", touched], [fsSync, "openSync", touched], [fsp, "readFile", touched], [fsSync, "readdirSync", listed]]) {
  const orig = obj[name];
  obj[name] = function (file, ...rest) {
    log.push(String(file));
    return orig.call(this, file, ...rest);
  };
}
const realOpenForTouch = fsp.open;
fsp.open = async (...args) => {
  touched.push(String(args[0]));
  return realOpenForTouch(...args);
};
const resetIo = () => {
  io.opens = [];
  io.bytes = new Map();
};
const bytesRead = (file) => io.bytes.get(file) || 0;

// ---- helpers -----------------------------------------------------------------
const LABEL_RE = /^(WINDOW|STARTED|TOPIC|STATE|OPENING ASK|CLAUDE'S OWN RECAP|EARLIER IN SESSION|LATER ASKS|LAST TURNS)\b/;
function section(text, label) {
  const lines = String(text || "").split("\n");
  const i = lines.findIndex((l) => l.startsWith(label));
  if (i < 0) return "";
  const out = [];
  for (let j = i + 1; j < lines.length && !LABEL_RE.test(lines[j]); j += 1) out.push(lines[j]);
  return out.join("\n");
}
const lineOf = (text, prefix) => String(text || "").split("\n").find((l) => l.startsWith(prefix)) || "";
const turnCount = (text) => String(text || "").split("\n").filter((l) => l.startsWith("* Turn")).length;
// Every turn line names its trigger as "the user", a background task, or a
// parenthesized gap; never a person's name.
const turnLabelsGeneric = (text) => String(text || "").split("\n").filter((l) => l.startsWith("* Turn"))
  .every((l) => /^\* Turn \[[^\]]*\] (the user[: ]|background task finished|\()/.test(l));
// Needles that must never reach the model; returns the ones found.
const leaks = (text, needles) => needles.filter((n) => String(text || "").includes(n));
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const isCont = (byte) => byte >= 0x80 && byte <= 0xbf;
const jsonl = (recs) => recs.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";

const TMP = tmpDir("window-digest");
const claudeRoot = path.join(TMP, "claude-projects");
const claudeProject = path.join(claudeRoot, "-work-app");
const codexHome = path.join(TMP, "codex-home");
const codexSessions = path.join(codexHome, "sessions", "2026", "10", "01");
fsSync.mkdirSync(claudeProject, { recursive: true });
fsSync.mkdirSync(codexSessions, { recursive: true });

function claudeFile(sessionId, content) {
  const file = path.join(claudeProject, `${sessionId}.jsonl`);
  fsSync.writeFileSync(file, content);
  return file;
}
function codexFile(sessionId, content) {
  const file = path.join(codexSessions, `rollout-2026-10-01T10-00-00-${sessionId}.jsonl`);
  fsSync.writeFileSync(file, content);
  return file;
}
const entryFor = (provider, sessionId, transcriptPath, extra = {}) => ({
  provider,
  sessionId,
  transcriptPath,
  cwd: "/work/app",
  createdAt: "2026-10-01T09:00:00.000Z",
  activity: { state: "finished", updatedAt: "2026-10-01T11:59:00.000Z" },
  ...extra,
});

function claudeWriter(sessionId) {
  let clock = Date.parse("2026-10-01T10:00:00Z");
  let n = 0;
  const meta = () => ({
    parentUuid: null,
    isSidechain: false,
    uuid: `${sessionId.slice(0, 8)}-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`,
    timestamp: new Date((clock += 1000)).toISOString(),
    sessionId,
    cwd: "/work/app",
    gitBranch: "feature/window-cards",
    version: "2.1.287",
    userType: "external",
    entrypoint: "cli",
  });
  return {
    human: (text, promptIndex) => ({
      ...meta(), type: "user", message: { role: "user", content: text }, origin: { kind: "human" },
      promptSource: "typed", turnOrigin: "human",
      ...(promptIndex ? { turnPosition: { promptIndex, turnIndex: promptIndex } } : {}),
    }),
    userRaw: (content, extra = {}) => ({ ...meta(), type: "user", message: { role: "user", content }, ...extra }),
    toolUse: (name, input, id) => ({
      ...meta(), type: "assistant",
      message: { role: "assistant", model: "claude-x", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" },
    }),
    toolResult: (id, content) => ({
      ...meta(), type: "user",
      message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content, is_error: false }] },
      toolUseResult: {},
    }),
    text: (text) => ({ ...meta(), type: "assistant", message: { role: "assistant", model: "claude-x", content: [{ type: "text", text }] } }),
    thinking: () => ({ ...meta(), type: "assistant", message: { role: "assistant", model: "claude-x", content: [{ type: "thinking", thinking: "", signature: "sig" }] } }),
    apiError: (text) => ({
      ...meta(), type: "assistant", isApiErrorMessage: true, error: "server_error",
      message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] },
    }),
    stop: () => ({ ...meta(), type: "system", subtype: "stop_hook_summary", hookInfos: [], preventedContinuation: false }),
    duration: (extra = {}) => ({ ...meta(), type: "system", subtype: "turn_duration", durationMs: 4000, messageCount: 5, ...extra }),
    away: (content) => ({ ...meta(), type: "system", subtype: "away_summary", content }),
    title: (aiTitle) => ({ type: "ai-title", aiTitle, sessionId }),
    agentName: (agentName) => ({ type: "agent-name", agentName, sessionId }),
    lastPrompt: (lastPrompt) => ({ type: "last-prompt", lastPrompt, leafUuid: "leaf", sessionId }),
    mode: () => ({ type: "mode", mode: "normal", sessionId }),
    cost: (pad = "") => ({ type: "cost-state", sessionId, costUSD: 1.25, pad }),
  };
}

function codexWriter(sessionId) {
  let clock = Date.parse("2026-10-01T10:00:00Z");
  const startedAt = new Map();
  const at = () => new Date((clock += 1000)).toISOString();
  const secs = () => Math.floor(clock / 1000);
  const rec = (type, payload) => ({ timestamp: at(), type, payload });
  const pass = (turnId, extra = {}) => ({ internal_chat_message_metadata_passthrough: { turn_id: turnId, ...extra } });
  return {
    meta: (branch) => rec("session_meta", {
      id: sessionId, session_id: sessionId, cwd: "/work/app", originator: "codex-tui", cli_version: "0.162.1",
      source: "cli", model_provider: "openai", git: { branch }, base_instructions: "You are Codex. ".repeat(1400),
    }),
    context: (turnId, cwd = "/work/app") => rec("turn_context", { turn_id: turnId, root_turn_id: turnId, cwd, model: "gpt-x" }),
    started: (turnId) => {
      const r = rec("event_msg", {
        type: "task_started", turn_id: turnId, root_turn_id: turnId,
        turn_attribution: { turn_trigger: "user", parent_turn_id: null }, started_at: secs(),
      });
      startedAt.set(turnId, secs());
      return r;
    },
    complete: (turnId, last, error = null) => rec("event_msg", {
      type: "task_complete", turn_id: turnId, root_turn_id: turnId, last_agent_message: last,
      started_at: startedAt.get(turnId), completed_at: secs(), duration_ms: 1000, error,
    }),
    aborted: (turnId) => rec("event_msg", { type: "turn_aborted", turn_id: turnId, reason: "interrupted", completed_at: secs() }),
    user: (turnId, text, kinds = ["user.text"]) => rec("response_item", {
      type: "message", role: "user", content: [{ type: "input_text", text }],
      ...(turnId ? pass(turnId, kinds ? { content_item_kinds: kinds } : {}) : {}),
    }),
    developer: (text) => rec("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text }] }),
    assistant: (turnId, text, phase = "final_answer") => rec("response_item", {
      type: "message", role: "assistant", phase, content: [{ type: "output_text", text }], ...pass(turnId),
    }),
    item: (turnId, item) => rec("event_msg", { type: "item_completed", turn_id: turnId, item }),
    fn: (turnId, name, args) => rec("response_item", {
      type: "function_call", name, namespace: "collaboration", arguments: JSON.stringify(args), call_id: "call", ...pass(turnId),
    }),
    patch: (turnId, input) => rec("response_item", { type: "custom_tool_call", name: "apply_patch", input, call_id: "patch", ...pass(turnId) }),
    tokens: (pad = "") => rec("event_msg", { type: "token_count", info: null, pad }),
  };
}

const SID = {
  a: "aaaaaaaa-0000-4000-8000-00000000000a",
  b: "bbbbbbbb-0000-4000-8000-00000000000b",
  c1: "cccccccc-0000-4000-8000-0000000000c1",
  c2: "cccccccc-0000-4000-8000-0000000000c2",
  d: "dddddddd-0000-4000-8000-00000000000d",
  e: "eeeeeeee-0000-4000-8000-00000000000e",
  f: "ffffffff-0000-4000-8000-00000000000f",
  empty: "00000000-0000-4000-8000-0000000000e0",
  cx: "01a13676-0000-4000-8000-0000000000c0",
  cxErr: "01a13676-0000-4000-8000-0000000000c1",
  cxLegacy: "01a13676-0000-4000-8000-0000000000c2",
  cxHuge: "01a13676-0000-4000-8000-0000000000c3",
  cxCap: "01a13676-0000-4000-8000-0000000000c4",
  cxBare: "01a13676-0000-4000-8000-0000000000c5",
};

// ---- Claude: asks, noise, turns, steps, topic, state --------------------------
async function claudeMainChecks() {
  const c = claudeWriter(SID.a);
  const recs = [
    c.human("OPEN-ASK please refactor the terminal window header", 1),
    c.thinking(),
    c.toolUse("Read", { file_path: "/work/app/public/js/terminals.js" }, "t1"),
    c.toolResult("t1", "NOISE-TOOLRESULT file body"),
    c.text("Read it, here is the plan."),
    c.stop(),
    c.duration(),
    c.userRaw("<local-command-caveat>Caveat: NOISE-CAVEAT</local-command-caveat>", { isMeta: true }),
    c.userRaw("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>NOISE-SLASH</command-args>"),
    c.userRaw("<local-command-stdout>NOISE-LOCAL Compacted</local-command-stdout>"),
    c.userRaw("This session is being continued from a previous conversation NOISE-COMPACT", { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    c.userRaw("/compact NOISE-BARE"),
    c.human("ASK-1 add a hover card", 2),
    c.text("Added."),
    c.stop(),
    c.userRaw("<command-message>fixture-cmd</command-message>\n<command-name>/fixture-cmd</command-name>\n<command-args>OPS-42</command-args>"),
    c.text("Reviewed."),
    c.stop(),
    c.userRaw("<bash-input>export DB_PASSWORD=plainpw789 && psql -h db.internal -c 'select 1'</bash-input>"),
    c.userRaw("<bash-stdout>NOISE-BASHOUT</bash-stdout><bash-stderr></bash-stderr>", { turnOrigin: "human" }),
    c.human("ASK-2 wire it to the store", 3),
    c.toolUse("Edit", { file_path: "/work/app/public/js/header.js", old_string: "a", new_string: "b" }, "t2"),
    c.toolResult("t2", "ok"),
    c.toolUse("Bash", { command: "curl -u admin:plainpass456 https://status.internal", description: "Check the status page" }, "t3"),
    c.toolResult("t3", "NOISE-TOOLRESULT-2"),
    c.toolUse("Bash", { command: "rm -rf /tmp/plainrm999" }, "t4"),
    c.toolResult("t4", ""),
    c.toolUse("Agent", { description: "Survey callers", prompt: "NOISE-SUBAGENT-PROMPT" }, "t5"),
    c.toolResult("t5", "done"),
    c.toolUse("mcp__linear__list_issues", { query: "NOISE-MCP-ARGS" }, "t6"),
    c.toolResult("t6", "[]"),
    c.text("Wired."),
    c.stop(),
    c.userRaw([{ type: "text", text: "Base directory for this skill: NOISE-META" }], { isMeta: true, turnCompanion: true }),
    c.userRaw("Another Claude session sent a message: NOISE-PEER", { isMeta: true, origin: { kind: "peer", name: "x" } }),
    c.userRaw("<task-notification>\n<task-id>abc</task-id>\n<summary>Background build TASKSUM finished</summary>\n</task-notification>", {
      origin: { kind: "task-notification" }, promptSource: "system", turnOrigin: "task_notification",
    }),
    c.text("Build finished; all good."),
    c.stop(),
    c.human("ASK-3 ship it after the probes pass", 4),
    c.toolUse("Skill", { skill: "simplify" }, "t7"),
    c.toolResult("t7", "ok"),
    c.text("Done. Want me to merge it into main?"),
    c.stop(),
    c.duration(),
    c.title("Window header hover TITLE-X"),
    c.lastPrompt("ASK-3 ship it after the probes pass"),
    c.cost(),
  ];
  const file = claudeFile(SID.a, jsonl(recs));
  const entry = entryFor("claude", SID.a, file);
  resetIo();
  const r = await buildWindowDigest(entry, { now: NOW });
  const text = r?.text || "";
  check("claude: digest built with text/statKey/semanticKey", typeof r?.text === "string" && typeof r.statKey === "string" && typeof r.semanticKey === "string");
  check("claude: semanticKey is 16 hex chars (a hash, never raw titles/prompts)", /^[0-9a-f]{16}$/.test(r?.semanticKey || ""), r?.semanticKey);
  check("claude: statKey is provider:session:size:mtime", r?.statKey?.startsWith(`claude:${SID.a}:${fsSync.statSync(file).size}:`), r?.statKey);
  check("claude: opening ask from the head", lineOf(text, "OPENING ASK").includes("OPEN-ASK please refactor"), lineOf(text, "OPENING ASK"));
  const asks = section(text, "LATER ASKS");
  check(
    "claude: later asks = last 5 human/slash/shell asks, oldest first",
    ["ASK-1", "/fixture-cmd OPS-42", "!psql", "ASK-2", "ASK-3"].every((s) => asks.includes(s)) &&
      asks.indexOf("ASK-1") < asks.indexOf("ASK-3") && !asks.includes("OPEN-ASK"),
    asks,
  );
  check("claude: a task wake starts a turn but is not an ask", !asks.includes("TASKSUM") && section(text, "LAST TURNS").includes("background task finished: Background build TASKSUM finished"));
  check(
    "claude: compact summary / slash noise / local-command / bash-stdout / isMeta / peer never counted",
    leaks(text, ["NOISE-COMPACT", "NOISE-SLASH", "NOISE-BARE", "NOISE-LOCAL", "NOISE-CAVEAT", "NOISE-BASHOUT", "NOISE-META", "NOISE-PEER"]).length === 0,
    leaks(text, ["NOISE-COMPACT", "NOISE-SLASH", "NOISE-BARE", "NOISE-LOCAL", "NOISE-CAVEAT", "NOISE-BASHOUT", "NOISE-META", "NOISE-PEER"]).join(","),
  );
  check("claude: tool_result content and tool inputs never appear", leaks(text, ["NOISE-TOOLRESULT", "NOISE-SUBAGENT-PROMPT", "NOISE-MCP-ARGS"]).length === 0);
  const turns = section(text, "LAST TURNS");
  check("claude: exactly the last 3 turns", turnCount(text) === 3 && turns.includes("the user: ASK-2") && turns.includes("the user: ASK-3") && !turns.includes("ASK-1"), turns);
  check(
    "claude: steps = Bash description / file basenames / Agent / mcp / Skill",
    ["Edit header.js", "Check the status page", "; Bash;", "Agent: Survey callers", "mcp linear/list_issues", "Skill simplify"].every((s) => turns.includes(s)),
    turns,
  );
  check(
    "claude: no raw shell command line (tool or ! shell) reaches the digest",
    leaks(text, ["plainpass456", "plainrm999", "plainpw789", "DB_PASSWORD", "curl", "db.internal", "rm -rf"]).length === 0,
    leaks(text, ["plainpass456", "plainrm999", "plainpw789", "DB_PASSWORD", "curl", "db.internal", "rm -rf"]).join(","),
  );
  check("claude: ai-title is the topic", lineOf(text, "TOPIC").includes("TITLE-X"));
  check("claude: ask count from turnPosition.promptIndex", lineOf(text, "STARTED").includes("4 asks from the user so far"), lineOf(text, "STARTED"));
  check(
    "claude: ended turn that asks a question = waiting on the user",
    lineOf(text, "STATE").includes('waiting on the user, finished') && lineOf(text, "STATE").includes('assistant asked: "Want me to merge it into main?"') && lineOf(text, "STATE").includes("[app: finished]"),
    lineOf(text, "STATE"),
  );
  check("claude: window line = cwd basename + branch", lineOf(text, "WINDOW") === "WINDOW: Claude Code session in app (branch feature/window-cards)", lineOf(text, "WINDOW"));
  check("claude: labels say 'the user', never a name", turnLabelsGeneric(text) && text.includes("the user"));
  check("claude: no transcript path or file name in the digest", leaks(text, [TMP, claudeProject, ".jsonl", SID.a]).length === 0);
  check("claude: one bounded open of the transcript only", io.opens.length === 1 && io.opens[0] === file, io.opens.join(","));

  // statKey match: skip without opening the file.
  resetIo();
  const same = await buildWindowDigest(entry, { now: NOW, prev: r });
  check(
    "skip: statKey match -> unchanged without reading content",
    same?.skip === "unchanged" && same.statKey === r.statKey && same.semanticKey === r.semanticKey && !("text" in same) && io.opens.length === 0,
    JSON.stringify(same),
  );
  // Idle metadata regroup (Claude re-appends title/last-prompt/mode/cost while idle).
  fsSync.appendFileSync(file, jsonl([c.title("Window header hover TITLE-X"), c.lastPrompt("ASK-3 ship it after the probes pass"), c.mode(), c.cost()]));
  resetIo();
  const idle = await buildWindowDigest(entry, { now: NOW, prev: r });
  check(
    "skip: metadata-only append -> new statKey, same semanticKey, skip unchanged after the read",
    idle?.skip === "unchanged" && idle.statKey !== r.statKey && idle.semanticKey === r.semanticKey && bytesRead(file) > 0,
    JSON.stringify(idle),
  );
  fsSync.appendFileSync(file, jsonl([c.title("Window header hover RETITLED")]));
  const retitled = await buildWindowDigest(entry, { now: NOW, prev: r });
  check("skip: a new ai-title changes the semanticKey", typeof retitled?.text === "string" && retitled.semanticKey !== r.semanticKey);
  fsSync.appendFileSync(file, jsonl([c.human("ASK-4 one more thing", 5), c.text("Sure."), c.stop()]));
  const next = await buildWindowDigest(entry, { now: NOW, prev: retitled });
  check(
    "skip: a new turn yields a fresh digest with a new semanticKey",
    typeof next?.text === "string" && next.semanticKey !== retitled.semanticKey && section(next.text, "LAST TURNS").includes("ASK-4"),
  );

  // A home-dir cwd's basename is the account name: never handed to the model.
  const home = await buildWindowDigest({ ...entry, cwd: os.homedir() }, { now: NOW });
  check(
    "claude: a home-dir cwd is labelled 'the home directory'",
    lineOf(home?.text, "WINDOW") === "WINDOW: Claude Code session in the home directory (branch feature/window-cards); agent last worked in app",
    lineOf(home?.text, "WINDOW"),
  );
}

async function claudeStateChecks() {
  // agent-name over ai-title, synthetic API error as the outcome, Claude's recap.
  const b = claudeWriter(SID.b);
  const fileB = claudeFile(SID.b, jsonl([
    b.human("B-OPEN investigate the flaky probe", 1),
    b.text("Looking."),
    b.stop(),
    b.human("B-ASK-2 retry with more logging", 2),
    b.toolUse("Bash", { command: "node scripts/probe-x.mjs", description: "Run the flaky probe" }, "b1"),
    b.toolResult("b1", "fail"),
    b.apiError("API Error: 503 No authenticated Claude account is available B-APIERR"),
    b.away("B-RECAP the probe flakes under load"),
    b.title("Old title B-TITLE"),
    b.agentName("B-AGENT-NAME"),
  ]) + '{"type":"user","message":{"role":"user","content":"B-PARTIAL-MARKER');
  const rb = await buildWindowDigest(entryFor("claude", SID.b, fileB), { now: NOW });
  const tb = rb?.text || "";
  check("claude: agent-name overrides ai-title", lineOf(tb, "TOPIC").includes("B-AGENT-NAME") && !tb.includes("B-TITLE"), lineOf(tb, "TOPIC"));
  check("claude: synthetic API error = 'turn ended with an error'", lineOf(tb, "STATE").startsWith("STATE: turn ended with an error"), lineOf(tb, "STATE"));
  check("claude: synthetic API error is the turn's error, never its reply", tb.includes("  error: API Error: 503") && !tb.includes("reply: API Error"));
  check("claude: away_summary becomes Claude's own recap", lineOf(tb, "CLAUDE'S OWN RECAP").includes("B-RECAP"));
  check("claude: partial (unterminated) last line ignored", !tb.includes("B-PARTIAL-MARKER"));

  const c1 = claudeWriter(SID.c1);
  const fileC1 = claudeFile(SID.c1, jsonl([
    c1.human("C-ASK running task", 1),
    c1.toolUse("Bash", { command: "make all", description: "Long build" }, "r1"),
  ]));
  const rc1 = await buildWindowDigest(entryFor("claude", SID.c1, fileC1, { activity: { state: "running" } }), { now: NOW });
  check("claude: a pending tool_use = turn running", lineOf(rc1?.text, "STATE").startsWith("STATE: turn running for") && lineOf(rc1?.text, "STATE").includes("[app: running]"), lineOf(rc1?.text, "STATE"));

  const c2 = claudeWriter(SID.c2);
  const fileC2 = claudeFile(SID.c2, jsonl([
    c2.human("C-ASK interrupted one", 1),
    c2.toolUse("Bash", { command: "sleep 100", description: "Wait" }, "x1"),
    c2.toolResult("x1", "[Request interrupted by user for tool use]"),
    c2.userRaw([{ type: "text", text: "[Request interrupted by user for tool use]" }]),
  ]));
  const rc2 = await buildWindowDigest(entryFor("claude", SID.c2, fileC2), { now: NOW });
  check(
    "claude: an interrupt ends the turn and is labelled",
    lineOf(rc2?.text, "STATE").includes("the user interrupted it") && rc2.text.includes("(the user interrupted it)") && turnCount(rc2.text) === 1,
    rc2?.text,
  );
}

async function nullChecks() {
  const d = claudeWriter(SID.d);
  const metaOnly = claudeFile(SID.d, jsonl([d.cost(), d.mode(), { type: "permission-mode", permissionMode: "default", sessionId: SID.d }]));
  check("null: metadata-only transcript (nothing to describe)", (await buildWindowDigest(entryFor("claude", SID.d, metaOnly))) === null);
  const empty = claudeFile(SID.empty, "");
  check("null: empty transcript", (await buildWindowDigest(entryFor("claude", SID.empty, empty))) === null);
  check("null: missing file", (await buildWindowDigest(entryFor("claude", SID.a, path.join(claudeProject, "missing.jsonl")))) === null);
  check("null: an unknown provider", (await buildWindowDigest(entryFor("gemini", SID.a, path.join(claudeProject, `${SID.a}.jsonl`)))) === null);
  check("null: no entry", (await buildWindowDigest(null)) === null && (await buildWindowDigest(undefined)) === null);
  check("null: relative transcript path", (await buildWindowDigest(entryFor("claude", SID.a, `claude-projects/${SID.a}.jsonl`))) === null);
  check("null: a directory is not a transcript", (await buildWindowDigest(entryFor("claude", SID.a, claudeProject))) === null);
  const x = codexWriter(SID.cxBare);
  const bare = codexFile(SID.cxBare, jsonl([x.meta("main"), x.tokens()]));
  check("null: codex rollout with no ask, no thread name, no turn", (await buildWindowDigest(entryFor("codex", SID.cxBare, bare), { codexIndexPath: path.join(TMP, "no-index.jsonl") })) === null);
}

// ---- redaction, cut points, multibyte -----------------------------------------
async function redactionChecks() {
  const e = claudeWriter(SID.e);
  const boundaryAsk = `${"x".repeat(340)} sk-ant-api03-${"Q".repeat(30)} tail`;
  const emojiAsk = `a${"😀".repeat(300)}`;
  const secrets = "SECRETS sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA Bearer abcdefghijklmnopqrstuvwxyz123456 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 mail jane.doe@example.com password=hunter22 AKIAABCDEFGHIJKLMNOP";
  const envSecrets = 'ENV DATABASE_PASSWORD=Summer2024! DB_PASS=correcthorse {"password": "hunter2hunter", "api_key": "abcd1234efgh"} POSTGRES_PASSWORD: devpass123 MY_SECRET=shh-its-secret redis://:s3cretRedisPw@localhost:6379 mysql -u root -pMyR00tPass OPENAI_API_KEY=plainkeyvalue1';
  const keep = "KEEP /Users/dev/projects/report-viewer-worktrees/window-descriptions/public/js/terminals.js 019fbb49-0000-7000-8000-000000000001";
  const file = claudeFile(SID.e, jsonl([
    e.human(boundaryAsk, 1),
    e.text("ok"),
    e.stop(),
    e.human(secrets, 2),
    e.text("noted"),
    e.stop(),
    e.human(envSecrets, 2),
    e.text("set"),
    e.stop(),
    e.human(keep, 3),
    e.text("kept"),
    e.stop(),
    e.human("UNI 日本語のテスト ✓ é 😀 END", 4),
    e.toolUse("Bash", { command: "true", description: "Export token=ghp_ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210" }, "e1"),
    e.toolResult("e1", ""),
    e.text("Set the header Authorization: Bearer zyxwvutsrqponmlkjihgfedcba654321 then retry"),
    e.stop(),
    e.human(emojiAsk, 5),
    e.text("ok"),
    e.stop(),
  ]));
  // Negative self-tests: the fixtures really straddle the cuts they target.
  check("self-test: a trim-first 350-char cut would expose the sk-ant prefix", boundaryAsk.slice(0, 350).endsWith(" sk-ant-ap"));
  check("self-test: a naive 250-char cut of the emoji ask leaves a lone surrogate", LONE_SURROGATE.test(emojiAsk.slice(0, 250)));
  check("self-test: the leak detector flags a planted secret", leaks("x sk-ant-api03-ZZZZ", ["sk-ant"]).length === 1);

  const r = await buildWindowDigest(entryFor("claude", SID.e, file), { now: NOW });
  const text = r?.text || "";
  const SECRETS = ["sk-ant", "abcdefghijklmnopqrstuvwxyz123456", "ghp_", "jane.doe@example.com", "hunter22", "AKIAABCDEFGHIJKLMNOP", "zyxwvutsrqponmlkjihgfedcba654321", "QQQQQQQQ"];
  check("redact: sk-ant / Bearer / ghp_ / email / password= / AKIA never appear", leaks(text, SECRETS).length === 0, leaks(text, SECRETS).join(","));
  const ENV_SECRETS = ["Summer2024", "correcthorse", "hunter2hunter", "abcd1234efgh", "devpass123", "shh-its-secret", "s3cretRedisPw", "MyR00tPass", "plainkeyvalue1"];
  check("redact: env-style, JSON-quoted, empty-user URL and mysql -p secrets never appear", leaks(text, ENV_SECRETS).length === 0, leaks(text, ENV_SECRETS).join(","));
  check("redact: the keys around those secrets survive (the model still sees what was set)", text.includes("DATABASE_PASSWORD=[redacted]") && text.includes('"api_key": [redacted]'), lineOf(text, "ENV"));
  check("redact: redacted markers present", text.includes("[redacted]") && text.includes("[email]"));
  check("redact: a secret straddling the opening-ask cut leaks no prefix", lineOf(text, "OPENING ASK").length > 0 && !lineOf(text, "OPENING ASK").includes("sk-ant"), lineOf(text, "OPENING ASK").slice(-40));
  check("redact: long file paths and UUIDs survive", text.includes("/Users/dev/projects/report-viewer-worktrees/window-descriptions/public/js/terminals.js") && text.includes("019fbb49-0000-7000-8000-000000000001"));
  check("redact: step descriptions and replies are redacted too", !text.includes("ZYXWVUTSRQ") && text.includes("Export token=[redacted]"), section(text, "LAST TURNS"));
  check("utf8: multibyte ask survives intact", text.includes("UNI 日本語のテスト ✓ é 😀 END"));
  check("utf8: no lone surrogate at any trim point", !LONE_SURROGATE.test(text));
  check("utf8: digest round-trips through UTF-8 unchanged", Buffer.from(text, "utf8").toString("utf8") === text && !text.includes("�"));
}

// ---- bounded reads on a huge transcript ---------------------------------------
// A pad line of pure multibyte text: any cut inside it splits a character.
const padLine = (type, chars) => JSON.stringify({ type, pad: "é😀日本".repeat(chars) });

// Shift a cut so it lands on a UTF-8 continuation byte: `byteAt(shim)` returns
// the byte at the cut when `shim` ASCII bytes are inserted before/after it.
function pickShim(byteAt) {
  for (let shim = 0; shim < 64; shim += 1) if (isCont(byteAt(shim))) return shim;
  return -1;
}

async function hugeClaudeChecks() {
  const f = claudeWriter(SID.f);
  const pad = Buffer.from(jsonl(Array.from({ length: 1500 }, () => padLine("file-history-snapshot", 300))));
  const middle = Buffer.from(jsonl([f.human("MIDDLE-ASK-MARKER should never be read", 2), f.agentName("MIDDLE-AGENT")]));
  const tailBody = jsonl([
    f.human("TAIL-ASK-1 first", 3), f.text("one"), f.stop(),
    f.human("TAIL-ASK-2 second", 4), f.text("two"), f.stop(),
    f.human("TAIL-ASK-3 third 日本語", 5), f.text("three"), f.stop(),
    f.title("TAIL-TITLE"),
  ]);
  const partial = '{"type":"user","message":{"role":"user","content":"PARTIAL-MARKER';
  const headFor = (shim) => Buffer.from(jsonl([f.human("HUGE-OPEN-ASK 日本語 opening", 1), f.text(`ok${"x".repeat(shim)}`), f.stop()]));
  const head0 = headFor(0);
  const headShim = pickShim((s) => pad[CLAUDE_HEAD - (head0.length + s)]);
  const head = headFor(headShim);
  const tailFor = (shim) => Buffer.from(jsonl([f.cost("y".repeat(shim))]) + tailBody + partial);
  // The tail read starts one byte before the 1 MiB window: that byte must be mid-character.
  const fixed = head.length + pad.length + middle.length + pad.length;
  const tail0 = tailFor(0);
  const cutAt = (s) => fixed + tail0.length + s - TAIL - 1;
  const tailShim = pickShim((s) => pad[cutAt(s) - (head.length + pad.length + middle.length)]);
  const buf = Buffer.concat([head, pad, middle, pad, tailFor(tailShim)]);
  const file = claudeFile(SID.f, buf);
  const middleAt = head.length + pad.length;
  check("self-test: huge fixture is far larger than head + tail", buf.length > 4 * (CLAUDE_HEAD + TAIL), String(buf.length));
  check("self-test: the middle ask lies outside both read windows", middleAt > CLAUDE_HEAD && middleAt + middle.length < buf.length - TAIL - 1);
  check("self-test: the head cut lands mid-character", headShim >= 0 && isCont(buf[CLAUDE_HEAD]));
  check("self-test: the tail cut lands mid-character", tailShim >= 0 && isCont(buf[buf.length - TAIL - 1]));

  resetIo();
  const t0 = performance.now();
  const r = await buildWindowDigest(entryFor("claude", SID.f, file), { now: NOW });
  const ms = performance.now() - t0;
  const text = r?.text || "";
  check("huge claude: opening ask from the 128 KiB head", lineOf(text, "OPENING ASK").includes("HUGE-OPEN-ASK 日本語 opening"));
  check("huge claude: last turns from the 1 MiB tail", section(text, "LAST TURNS").includes("TAIL-ASK-3 third 日本語") && lineOf(text, "TOPIC").includes("TAIL-TITLE"));
  check("huge claude: nothing between the windows is read", !text.includes("MIDDLE-ASK-MARKER") && !text.includes("MIDDLE-AGENT"));
  check("huge claude: partial last line ignored", !text.includes("PARTIAL-MARKER"));
  check("huge claude: read-window note present", text.includes("(read window: last 1 MB of transcript)"));
  check(
    "huge claude: bytes read <= 128 KiB head + 1 MiB tail (+1 boundary byte)",
    bytesRead(file) <= CLAUDE_HEAD + TAIL + 1 && io.opens.length === 1,
    `${bytesRead(file)} of ${buf.length}`,
  );
  check("huge claude: no U+FFFD from the cut points", !text.includes("�") && !LONE_SURROGATE.test(text));
  check("huge claude: fast (bounded parse)", ms < 2000, `${ms.toFixed(1)}ms`);
}

// ---- Codex ----------------------------------------------------------------------
function writeIndex(file, rows, padRows = 0) {
  const filler = Array.from({ length: padRows }, (_, i) => ({ id: `filler-${i}`, thread_name: `Filler thread ${i} ${"z".repeat(80)}`, updated_at: "2026-10-01T00:00:00Z" }));
  fsSync.writeFileSync(file, jsonl([rows[0], ...filler, ...rows.slice(1)]));
}

async function codexMainChecks() {
  const x = codexWriter(SID.cx);
  const T1 = "01a13693-0000-4000-8000-000000000001";
  const T2 = "01a13693-0000-4000-8000-000000000002";
  const T3 = "01a13693-0000-4000-8000-000000000003";
  const recs = [
    x.meta("feature-x"),
    x.developer("NOISE-DEV developer instructions"),
    x.user(T1, "# AGENTS.md NOISE-AGENTS\n<environment_context>NOISE-ENV</environment_context>", ["agents_md.instructions", "environments.environment_context"]),
    x.started(T1),
    x.context(T1),
    x.user(T1, "CX-OPEN review the window header change"),
    x.item(T1, { type: "UserMessage", content: [{ type: "text", text: "CX-OPEN review the window header change" }] }),
    x.item(T1, { type: "CommandExecution", command: ["/bin/zsh", "-lc", "cat docs/notes.md"], cwd: "file:///work/app", parsed_cmd: [{ type: "read", cmd: "cat docs/notes.md", name: "notes.md", path: "docs/notes.md" }] }),
    x.assistant(T1, "First pass done."),
    x.complete(T1, "First pass done."),
    x.tokens(),
    x.started(T2),
    x.context(T2),
    x.user(T2, "CX-ASK-2 now call the status API"),
    x.item(T2, {
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", "curl -H 'Authorization: Bearer RAWSECRETTOKEN0000000' https://api.example.test && export MY_TOKEN=plainsecret123"],
      cwd: "file:///work/app",
      parsed_cmd: [{ type: "unknown", cmd: "curl -H 'Authorization: Bearer RAWSECRETTOKEN0000000' https://api.example.test && export MY_TOKEN=plainsecret123" }],
    }),
    x.item(T2, { type: "CommandExecution", command: ["/bin/zsh", "-lc", "FOO=plainenv777 ./deploy.sh --token plainarg888"], cwd: "file:///work/app", parsed_cmd: [{ type: "unknown", cmd: "FOO=plainenv777 ./deploy.sh --token plainarg888" }] }),
    x.item(T2, { type: "CommandExecution", command: ["/bin/zsh", "-lc", "rg SEARCHQ-secret"], cwd: "file:///work/app", parsed_cmd: [{ type: "search", cmd: "rg SEARCHQ-secret", query: "SEARCHQ-secret" }] }),
    x.item(T2, { type: "FileChange", changes: { "/work/app/src/status.js": { type: "update" } } }),
    x.item(T2, { type: "McpToolCall", server: "linear", tool: "list_issues", arguments: { query: "NOISE-MCP" } }),
    x.fn(T2, "spawn_agent", { target: "/root/reviewer", message: "NOISE-SPAWN-MESSAGE" }),
    x.user(T2, "CX-STEER-1 use the v2 endpoint"),
    x.patch(T2, "*** Begin Patch\n*** Update File: src/app.js\n@@\n-NOISE-PATCH-BODY\n*** End Patch"),
    x.assistant(T2, "Calling the endpoint now", "commentary"),
    x.aborted(T2),
    x.started(T3),
    x.context(T3),
    x.user(T3, "CX-ASK-3 run the tests"),
    x.item(T3, { type: "CommandExecution", command: ["/bin/zsh", "-lc", "cd /work/other && npm test"], cwd: "file:///work/app-wt", parsed_cmd: [{ type: "unknown", cmd: "cd /work/other && npm test" }] }),
    x.assistant(T3, "All tests pass. Should I open the PR?"),
    x.complete(T3, "All tests pass. Should I open the PR?"),
    x.tokens(),
  ];
  const file = codexFile(SID.cx, jsonl(recs));
  const indexPath = path.join(codexHome, "session_index.jsonl");
  // > 64 KiB: the bounded tail must still find the LAST row for this id.
  writeIndex(indexPath, [
    { id: SID.cx, thread_name: "CX-OLD-INDEX-NAME", updated_at: "2026-09-01T00:00:00Z" },
    { id: "other-thread", thread_name: "OTHER-THREAD", updated_at: "2026-10-01T00:00:00Z" },
    { id: SID.cx, thread_name: "CX-THREAD-NAME", updated_at: "2026-10-01T10:00:00Z" },
  ], 700);
  fsSync.writeFileSync(path.join(codexHome, "history.jsonl"), jsonl([{ session_id: SID.cx, ts: 1, text: "HISTORY-DECOY" }]));
  check("self-test: the session index is larger than its 64 KiB read window", fsSync.statSync(indexPath).size > INDEX_TAIL);

  const entry = entryFor("codex", SID.cx, file);
  resetIo();
  const r = await buildWindowDigest(entry, { now: NOW }); // default index: $CODEX_HOME/session_index.jsonl
  const text = r?.text || "";
  check("codex: digest built, semanticKey 16 hex", typeof r?.text === "string" && /^[0-9a-f]{16}$/.test(r.semanticKey || ""));
  check("codex: opening ask = first user.text message", lineOf(text, "OPENING ASK").includes("CX-OPEN review the window header change"));
  check("codex: developer / AGENTS / environment messages are not asks", leaks(text, ["NOISE-DEV", "NOISE-AGENTS", "NOISE-ENV"]).length === 0);
  check("codex: thread name = last index row for the session (bounded tail)", lineOf(text, "TOPIC").includes("CX-THREAD-NAME") && !text.includes("CX-OLD-INDEX-NAME"), lineOf(text, "TOPIC"));
  check("codex: index read bounded to 64 KiB", bytesRead(indexPath) <= INDEX_TAIL + 1, String(bytesRead(indexPath)));
  check("codex: history.jsonl is never opened", !io.opens.some((p) => p.endsWith("history.jsonl")) && !text.includes("HISTORY-DECOY"));
  check("codex: branch from session_meta + other command cwds", lineOf(text, "WINDOW") === "WINDOW: Codex session in app (branch feature-x at session start; commands also ran in app-wt)", lineOf(text, "WINDOW"));
  const turns = section(text, "LAST TURNS");
  check("codex: three turns from task_started/task_complete/turn_aborted", turnCount(text) === 3 && turns.includes("the user: CX-OPEN") && turns.includes("the user: CX-ASK-3"), turns);
  check("codex: turn_aborted marks the turn interrupted", turns.split("\n").some((l) => l.includes("CX-ASK-2") && l.endsWith("(interrupted)")));
  check("codex: a user.text inside a running turn is a mid-turn steer", turns.includes("the user steered mid-turn") && turns.includes("CX-STEER-1"));
  check(
    "codex: steps = read file / run program / search / edits / mcp / spawn",
    ["read notes.md", "run curl", "run deploy.sh", "search", "edit status.js", "mcp linear/list_issues", "spawn_agent reviewer", "edit app.js", "run npm test"].every((s) => turns.includes(s)),
    turns,
  );
  const RAW = ["RAWSECRETTOKEN", "plainsecret123", "MY_TOKEN", "api.example.test", "curl -H", "plainenv777", "plainarg888", "SEARCHQ", "/work/other", "NOISE-MCP", "NOISE-SPAWN-MESSAGE", "NOISE-PATCH-BODY"];
  check("codex: raw command lines and tool arguments never appear", leaks(text, RAW).length === 0, leaks(text, RAW).join(","));
  check("codex: later asks include steers, exclude the opening", section(text, "LATER ASKS").includes("CX-ASK-2") && section(text, "LATER ASKS").includes("CX-STEER-1") && !section(text, "LATER ASKS").includes("CX-OPEN"));
  check("codex: ended turn asking a question = waiting on the user", lineOf(text, "STATE").includes('assistant asked: "All tests pass. Should I open the PR?"') || lineOf(text, "STATE").includes('assistant asked: "Should I open the PR?"'), lineOf(text, "STATE"));
  check("codex: labels say 'the user', no transcript path", turnLabelsGeneric(text) && leaks(text, [TMP, ".jsonl", SID.cx]).length === 0);

  // Injected index path wins over $CODEX_HOME.
  const injected = path.join(TMP, "injected-index.jsonl");
  writeIndex(injected, [{ id: SID.cx, thread_name: "CX-INJECTED-NAME" }]);
  const ri = await buildWindowDigest(entry, { now: NOW, codexIndexPath: injected });
  check("codex: codexIndexPath option points the thread-name read at a fixture", lineOf(ri?.text, "TOPIC").includes("CX-INJECTED-NAME"));

  // Skips: stat match, then a token_count append (same turn) -> unchanged.
  resetIo();
  const same = await buildWindowDigest(entry, { now: NOW, prev: r });
  check("codex skip: statKey match -> unchanged, no open", same?.skip === "unchanged" && io.opens.length === 0);
  fsSync.appendFileSync(file, jsonl([x.tokens()]));
  const tok = await buildWindowDigest(entry, { now: NOW, prev: r });
  check("codex skip: token_count append -> unchanged after the read", tok?.skip === "unchanged" && tok.statKey !== r.statKey && tok.semanticKey === r.semanticKey);
  const T4 = "01a13693-0000-4000-8000-000000000004";
  fsSync.appendFileSync(file, jsonl([x.started(T4), x.user(T4, "CX-ASK-4 next"), x.complete(T4, "Done.")]));
  const fresh = await buildWindowDigest(entry, { now: NOW, prev: r });
  check("codex skip: a new turn -> fresh digest", typeof fresh?.text === "string" && fresh.semanticKey !== r.semanticKey && fresh.text.includes("CX-ASK-4"));
}

async function codexStateChecks() {
  const x = codexWriter(SID.cxErr);
  const T = "01a13693-0000-4000-8000-0000000000e1";
  const file = codexFile(SID.cxErr, jsonl([
    x.meta("main"), x.started(T), x.user(T, "CX-ERR-ASK do it"),
    x.complete(T, null, { message: "Selected model is at capacity CX-CAPACITY" }),
  ]));
  const r = await buildWindowDigest(entryFor("codex", SID.cxErr, file), { now: NOW, codexIndexPath: path.join(TMP, "no-index.jsonl") });
  check("codex: task_complete.error = 'turn ended with an error'", lineOf(r?.text, "STATE").startsWith("STATE: turn ended with an error") && r.text.includes("CX-CAPACITY"), lineOf(r?.text, "STATE"));

  // Pre-content_item_kinds rollouts: prompts told apart by prefix.
  const l = codexWriter(SID.cxLegacy);
  const legacy = codexFile(SID.cxLegacy, jsonl([
    l.meta("main"),
    l.user(null, "<environment_context>LEGACY-ENV</environment_context>", null),
    l.user(null, "# AGENTS.md LEGACY-AGENTS", null),
    l.user(null, "LEGACY-ASK please fix the build", null),
  ]));
  const rl = await buildWindowDigest(entryFor("codex", SID.cxLegacy, legacy), { now: NOW, codexIndexPath: path.join(TMP, "no-index.jsonl") });
  check("codex legacy: first non-wrapper user text is the opening ask", lineOf(rl?.text, "OPENING ASK").includes("LEGACY-ASK") && !rl.text.includes("LEGACY-ENV") && !rl.text.includes("LEGACY-AGENTS"));
}

async function hugeCodexChecks() {
  const x = codexWriter(SID.cxHuge);
  const T0 = "01a13693-0000-4000-8000-0000000000f0";
  const TM = "01a13693-0000-4000-8000-0000000000f1";
  // World state + AGENTS.md before the first prompt: the opening ask sits past
  // 128 KiB but inside the 512 KiB Codex head.
  const head = Buffer.from(jsonl([
    x.meta("main"),
    x.user(T0, `# AGENTS.md ${"A".repeat(150 * KiB)}`, ["agents_md.instructions"]),
    { timestamp: "2026-10-01T10:00:01Z", type: "world_state", payload: { agents_md: "W".repeat(150 * KiB) } },
    x.started(T0),
    x.user(T0, "CX-HUGE-OPEN migrate the store"),
    x.complete(T0, "Migrated."),
  ]));
  const pad = Buffer.from(jsonl(Array.from({ length: 900 }, () => padLine("token_count", 300))));
  const middle = Buffer.from(jsonl([x.started(TM), x.user(TM, "CX-MIDDLE-MARKER never read"), x.complete(TM, "mid")]));
  const tailTurns = [1, 2, 3].flatMap((i) => {
    const T = `01a13693-0000-4000-8000-0000000000a${i}`;
    return [x.started(T), x.user(T, `CX-TAIL-ASK-${i}`), x.complete(T, `tail ${i}`)];
  });
  const buf = Buffer.concat([head, pad, middle, pad, Buffer.from(jsonl(tailTurns) + '{"timestamp":"x","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"CX-PARTIAL-MARKER')]);
  const file = codexFile(SID.cxHuge, buf);
  const openAt = head.indexOf("CX-HUGE-OPEN");
  check("self-test: the codex opening ask sits past 128 KiB, inside 512 KiB", openAt > CLAUDE_HEAD && openAt < CODEX_HEAD, String(openAt));
  check("self-test: the codex middle turn lies outside both read windows", head.length + pad.length > CODEX_HEAD && head.length + pad.length + middle.length < buf.length - TAIL - 1);

  resetIo();
  const t0 = performance.now();
  const r = await buildWindowDigest(entryFor("codex", SID.cxHuge, file), { now: NOW, codexIndexPath: path.join(TMP, "no-index.jsonl") });
  const ms = performance.now() - t0;
  const text = r?.text || "";
  check("huge codex: opening ask from the 512 KiB head", lineOf(text, "OPENING ASK").includes("CX-HUGE-OPEN"));
  check("huge codex: tail turns present, middle + partial line absent", text.includes("CX-TAIL-ASK-3") && !text.includes("CX-MIDDLE-MARKER") && !text.includes("CX-PARTIAL-MARKER"));
  check("huge codex: bytes read <= 512 KiB head + 1 MiB tail (+1)", bytesRead(file) <= CODEX_HEAD + TAIL + 1, `${bytesRead(file)} of ${buf.length}`);
  check("huge codex: AGENTS.md / world_state never reach the digest", !text.includes("AAAAAAAAAA") && !text.includes("WWWWWWWWWW"));
  check("huge codex: fast (bounded parse)", ms < 2000, `${ms.toFixed(1)}ms`);
}

async function capChecks() {
  const x = codexWriter(SID.cxCap);
  const long = (tag, n) => `${tag} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27))}`.slice(0, n);
  const recs = [x.meta("main")];
  for (let i = 1; i <= 4; i += 1) {
    const T = `01a13693-0000-4000-8000-0000000000b${i}`;
    recs.push(x.started(T), x.user(T, long(i === 4 ? "CAP-LAST" : `CAP-TURN-${i}`, 300)));
    for (let s = 0; s < 6; s += 1) recs.push(x.user(T, long(`CAP-STEER-${i}-${s}`, 300)));
    for (let k = 0; k < 10; k += 1) {
      recs.push(x.item(T, { type: "CommandExecution", command: ["/bin/zsh", "-lc", "cat f"], parsed_cmd: [{ type: "read", name: `file-${i}-${k}-with-a-rather-long-descriptive-name.md` }] }));
    }
    recs.push(x.complete(T, long(`CAP-REPLY-${i}`, 2000)));
  }
  const file = codexFile(SID.cxCap, jsonl(recs));
  const r = await buildWindowDigest(entryFor("codex", SID.cxCap, file), { now: NOW, codexIndexPath: path.join(TMP, "no-index.jsonl") });
  const text = r?.text || "";
  check("cap: digest never exceeds DIGEST_CAP", DIGEST_CAP === 6000 && text.length > 0 && text.length <= DIGEST_CAP, String(text.length));
  check("cap: oldest turns are dropped first, the latest turn is kept", text.includes("omitted to fit") && text.includes("the user: CAP-LAST") && lineOf(text, "STATE").length > 0);
  const steers = section(text, "LAST TURNS").split("\n").filter((l) => l.startsWith("  the user steered mid-turn") && l.includes("CAP-STEER-4-"));
  check("cap: mid-turn steers are bounded per turn", steers.length === 3 && text.includes("(+3 earlier mid-turn messages from the user)"), String(steers.length));
}

// ---- the compaction seed (EARLIER IN SESSION) ------------------------------------
// A synthetic summary in Claude's shape: numbered sections, bold or plain, the
// user's messages as a "- " list, everything else noise that must stay out.
function seedSummary(asks, { request = "SEED-REQUEST rebuild the widget pipeline and keep the probes green.", bold = true } = {}) {
  const heading = (n, title) => (bold ? `${n}. **${title}:**` : `${n}. ${title}:`);
  return [
    "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
    "",
    "Analysis:",
    "SEED-NOISE-ANALYSIS the assistant walked through the work.",
    "",
    "Summary:",
    ...(request ? [heading(1, "Primary Request and Intent"), `   ${request}`, ""] : []),
    heading(2, "Key Technical Concepts"),
    "   - SEED-NOISE-CONCEPT",
    "",
    ...(asks ? [heading(6, "All user messages"), ...asks.map((ask) => `   - "${ask}"`), ""] : []),
    heading(7, "Pending Tasks"),
    "   - SEED-NOISE-PENDING",
    "",
    heading(8, "Current Work"),
    "   SEED-NOISE-CURRENT",
  ].join("\n");
}

// Section shapes real summaries use beyond a plain "   - " list. Only a heading
// of the section heading's own shape ends the section; numbered lines are list
// items; a label inside the list splits it into groups, and a group that quotes
// no message (the summarizer's notes) is dropped when another group quotes.
async function seedShapeChecks(compacted) {
  let n = 0;
  const seedFor = async (sectionLines, { md = false } = {}) => {
    const sessionId = `5eed0001-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`;
    const h = (num, title) => (md ? `## ${num}. ${title}` : `${num}. ${title}:`);
    const summary = [
      "This session is being continued from a previous conversation that ran out of context.",
      "", "Summary:", h(1, "Primary Request and Intent"), "   SHAPE-REQUEST only when there is no message list", "",
      ...sectionLines, "",
      h(7, "Pending Tasks"), md ? "1. SHAPE-NOISE-PENDING" : "   - SHAPE-NOISE-PENDING", "",
      h(8, "Current Work"), "   SHAPE-NOISE-CURRENT",
    ].join("\n");
    const w = claudeWriter(sessionId);
    const file = claudeFile(sessionId, jsonl([compacted(w, summary), w.human("SHAPE go on", 1), w.text("ok"), w.stop()]));
    const text = (await buildWindowDigest(entryFor("claude", sessionId, file), { now: NOW, seedHistory: true }))?.text || "";
    return section(text, "EARLIER IN SESSION").split("\n").filter((line) => line.startsWith("- "));
  };
  const clean = (items) => items.length > 0 && !items.some((line) => /SHAPE-(NOISE|REQUEST)|Primary request|Note on scope|rules/.test(line));
  const tags = (items) => items.map((line) => line.slice(0, 30)).join(" | ");

  const mdList = await seedFor(["## 6. All user messages", '1. "SHAPE-A Build the gamma exporter"',
    '2. "SHAPE-A Add CSV output"', '3. "SHAPE-A Now ship it"'], { md: true });
  check("seed shape: a numbered list under a markdown heading is the list (not the primary request)",
    mdList.length === 3 && mdList[0].includes("Build the gamma exporter") && mdList[2].includes("Now ship it") && clean(mdList), tags(mdList));
  const colZero = await seedFor(["6. All user messages:",
    ...["one", "two", "three", "four", "five", "six", "seventh", "eighth"].map((word, i) => `${i + 1}. "SHAPE-N ${word}"`)]);
  check("seed shape: a column-0 numbered list under a numbered heading; a quoted 7. stays an item, 7. Pending Tasks ends it",
    colZero.length === 8 && colZero[0].includes("SHAPE-N one") && colZero[7].includes("SHAPE-N eighth") && clean(colZero), tags(colZero));
  const indented = await seedFor(["6. **All user messages:**", '   1. "SHAPE-I first"', '   2. "SHAPE-I second"', '   3. "SHAPE-I third"']);
  check("seed shape: an indented numbered list under a bold numbered heading",
    indented.length === 3 && indented[2].includes("SHAPE-I third") && clean(indented), tags(indented));
  const noted = await seedFor(["6. All user messages:", '   - "SHAPE-B Build the gamma exporter"', "   **Note on scope:**",
    '   - "SHAPE-B Add CSV output"', '   - "SHAPE-B Now ship it"']);
  check("seed shape: a bold label inside the list neither ends it nor joins an item (newest kept)",
    noted.length === 3 && noted[0].includes("Build the gamma exporter") && noted[2].includes("Now ship it") && clean(noted), tags(noted));
  const grouped = await seedFor(["6. **All user messages**", "", "SHAPE-NOISE-PROSE the user wrote these, verbatim, in order", "",
    "Earlier asks (first pass):", '- "SHAPE-G one"', '- "SHAPE-G two"', "", "Latest asks (second pass):", '- "SHAPE-G three"',
    '- "SHAPE-G four"', "", "Key feedback:", "- SHAPE-NOISE-FEEDBACK keep it short"]);
  check("seed shape: column-0 'Title:' groups all count; the group that quotes no message is dropped",
    grouped.length === 4 && grouped[0].includes("SHAPE-G one") && grouped[3].includes("SHAPE-G four") && clean(grouped), tags(grouped));
  const ruled = await seedFor(["6. All user messages:", '   - "SHAPE-R first"', '   - "SHAPE-R second"', "",
    "   **Standing rules (from the project guide):**", "   - SHAPE-NOISE-RULE work in a worktree", "   - SHAPE-NOISE-RULE never force-push"]);
  check("seed shape: an unquoted notes group after a bold label never displaces the messages",
    ruled.length === 2 && ruled[1].includes("SHAPE-R second") && clean(ruled), tags(ruled));
  const subList = await seedFor(["6. All user messages:", '   - "SHAPE-C Do these:', "   1. export the report", '   2. import the fixtures"',
    '   - "SHAPE-C then ship it"']);
  check("seed shape: a message's own numbered sub-list at the item indent joins it",
    subList.length === 2 && subList[0].includes("Do these: 1. export the report 2. import the fixtures") &&
      subList[1].includes("then ship it") && clean(subList), tags(subList));
  const ownLine = await seedFor(["6. All user messages:", '   - "SHAPE-D steps: 1. build it', '2. test it"', '   - "SHAPE-D last ask"']);
  check("seed shape: a message's own column-0 '2.' line joins it",
    ownLine.length === 2 && ownLine[0].includes("1. build it 2. test it") && ownLine[1].includes("SHAPE-D last ask") && clean(ownLine), tags(ownLine));
  const fenced = await seedFor(["6. All user messages:", '   - "SHAPE-E run this:', "     ```", "# SHAPE-E a shell comment",
    "7. SHAPE-E still the message", '     ```"', '   - "SHAPE-E after the block"']);
  check("seed shape: '#' and '7.' lines inside a ``` fence stay in the message (shown as [code])",
    fenced.length === 2 && fenced[0].includes("SHAPE-E run this: [code]") && fenced[1].includes("SHAPE-E after the block") && clean(fenced), tags(fenced));
}

async function compactionSeedChecks() {
  const sid = (n) => `5eed0000-0000-4000-8000-00000000000${n}`;
  const compacted = (w, summary) => w.userRaw(summary, { isCompactSummary: true, isVisibleInTranscriptOnly: true });
  const asks = Array.from({ length: 14 }, (_, i) => `SEED-ASK-${String(i + 1).padStart(2, "0")} change part ${i + 1} of the pipeline`);
  asks[9] = `SEED-ASK-10 ${"y".repeat(76)} ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 tail`; // the token straddles the 100-char cut
  asks[11] = "SEED-ASK-12 ship it:\n     - SEED-SUB after the probes\n     - and the docs";
  asks[12] = `SEED-ASK-13 ${"word ".repeat(40)}`;
  const w = claudeWriter(sid(1));
  const file = claudeFile(sid(1), jsonl([
    compacted(w, seedSummary(asks)),
    w.human("SEED-OPEN continue where we left off", 1),
    w.text("Picking it back up."),
    w.stop(),
    w.human("SEED-LATER check the probes", 2),
    w.text("Green."),
    w.stop(),
  ]));
  const entry = entryFor("claude", sid(1), file);
  const plain = await buildWindowDigest(entry, { now: NOW });
  const seeded = await buildWindowDigest(entry, { now: NOW, seedHistory: true });
  const text = seeded?.text || "";
  const seed = section(text, "EARLIER IN SESSION");
  const items = seed.split("\n").filter((line) => line.startsWith("- "));
  check("seed: off by default (no seedHistory), as before",
    typeof plain?.text === "string" && !plain.text.includes("EARLIER IN SESSION") && !plain.text.includes("SEED-ASK"));
  check("seed: labelled with its source and age",
    /^EARLIER IN SESSION \(from Claude's compaction summary, \d/.test(lineOf(text, "EARLIER IN SESSION")), lineOf(text, "EARLIER IN SESSION"));
  check("seed: the newest user messages (at most 12), oldest first",
    items.length === 12 && items[0].includes("SEED-ASK-03") && items[11].includes("SEED-ASK-14") &&
      !seed.includes("SEED-ASK-01") && !seed.includes("SEED-ASK-02"), items.map((line) => line.slice(0, 14)).join(","));
  check("seed: placed after the opening ask, before the later asks",
    text.indexOf("OPENING ASK") < text.indexOf("EARLIER IN SESSION") && text.indexOf("EARLIER IN SESSION") < text.indexOf("LATER ASKS"));
  check("seed: only the message list (no analysis, concepts, pending tasks or current work)", !/SEED-NOISE/.test(text));
  check("seed: a message's sub-points join it on one line",
    items.some((line) => line.includes("SEED-ASK-12 ship it: SEED-SUB after the probes and the docs")), items[9]);
  check("seed: each item is one line of at most ~100 chars",
    items.every((line) => line.length <= 103) && items.some((line) => line.startsWith("- \"SEED-ASK-13") && line.endsWith("…")));
  check("self-test: a cut-first item would expose the token's prefix", `"${asks[9]}`.slice(0, 100).includes("ghp_AB"));
  check("seed: redacted before the cut (no token prefix survives)",
    !text.includes("ghp_") && items.some((line) => line.startsWith('- "SEED-ASK-10') && line.includes("[redacted]")), items[7]);
  check("seed: the section stays within ~1,200 chars", [lineOf(text, "EARLIER IN SESSION"), ...items].join("\n").length <= 1200);
  check("seed: never in the change keys (same semanticKey; a seedless key skips a seeded build)",
    seeded?.semanticKey === plain.semanticKey &&
      (await buildWindowDigest(entry, { now: NOW, seedHistory: true, prev: { statKey: "older", semanticKey: plain.semanticKey } }))?.skip === "unchanged");
  check("seed: the digest still skips on its stat key (DIGEST_VERSION bump)",
    (await buildWindowDigest(entry, { now: NOW, seedHistory: true, prev: seeded }))?.skip === "unchanged");

  // The newest summary wins; plain headings work too.
  const w2 = claudeWriter(sid(2));
  const file2 = claudeFile(sid(2), jsonl([
    compacted(w2, seedSummary(["SEED-OLD-SUMMARY first pass"])),
    w2.human("SEED2-OPEN go on", 1), w2.text("ok"), w2.stop(),
    compacted(w2, seedSummary(["SEED-NEW-SUMMARY second pass", "SEED-NEW-SUMMARY third ask"], { bold: false })),
    w2.human("SEED2-LATER go on again", 2), w2.text("ok"), w2.stop(),
  ]));
  const newest = (await buildWindowDigest(entryFor("claude", sid(2), file2), { now: NOW, seedHistory: true }))?.text || "";
  check("seed: the newest compaction summary wins (plain headings too)",
    section(newest, "EARLIER IN SESSION").includes("SEED-NEW-SUMMARY third ask") && !newest.includes("SEED-OLD-SUMMARY"), section(newest, "EARLIER IN SESSION"));

  await seedShapeChecks(compacted);

  // No message list: the primary request, trimmed; neither: no section.
  const w3 = claudeWriter(sid(3));
  const request = `SEED-REQUEST-ONLY ${"migrate the store ".repeat(40)}`;
  const file3 = claudeFile(sid(3), jsonl([compacted(w3, seedSummary(null, { request })), w3.human("SEED3 go", 1), w3.text("ok"), w3.stop()]));
  const fallback = section((await buildWindowDigest(entryFor("claude", sid(3), file3), { now: NOW, seedHistory: true }))?.text, "EARLIER IN SESSION");
  check("seed fallback: the primary request, trimmed to ~400 chars",
    fallback.startsWith("- Primary request: SEED-REQUEST-ONLY migrate the store") && fallback.length <= 420 && !/SEED-NOISE/.test(fallback), fallback.slice(0, 80));
  const w4 = claudeWriter(sid(4));
  const file4 = claudeFile(sid(4), jsonl([compacted(w4, seedSummary(null, { request: null })), w4.human("SEED4 go", 1), w4.text("ok"), w4.stop()]));
  const neither = (await buildWindowDigest(entryFor("claude", sid(4), file4), { now: NOW, seedHistory: true }))?.text || "";
  check("seed: none when the summary has neither section", neither.length > 0 && !neither.includes("EARLIER IN SESSION"));
  const w5 = claudeWriter(sid(5));
  const file5 = claudeFile(sid(5), jsonl([w5.human("SEED5 a plain session", 1), w5.text("ok"), w5.stop()]));
  const none = (await buildWindowDigest(entryFor("claude", sid(5), file5), { now: NOW, seedHistory: true }))?.text || "";
  check("seed: none without a compaction summary", none.length > 0 && !none.includes("EARLIER IN SESSION"));
  const codex = (await buildWindowDigest(entryFor("codex", SID.cx, path.join(codexSessions, `rollout-2026-10-01T10-00-00-${SID.cx}.jsonl`)),
    { now: NOW, seedHistory: true, codexIndexPath: path.join(TMP, "no-index.jsonl") }))?.text || "";
  check("seed: a Codex digest never carries one", codex.length > 0 && !codex.includes("EARLIER IN SESSION"));

  // Over the cap, the seed is the first thing dropped: the turns, asks and
  // recap of a digest that fits without it all stay.
  const w6 = claudeWriter(sid(6));
  const long = (tag, n) => `${tag} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27))}`.slice(0, n);
  const recs = [compacted(w6, seedSummary(Array.from({ length: 12 }, (_, i) => long(`SEED-CAP-ASK-${i}`, 120)))), w6.human(long("SEED-CAP-OPEN", 400), 1)];
  for (let i = 1; i <= 6; i += 1) {
    recs.push(w6.human(long(`SEED-CAP-TURN-${i}`, 300), i + 1));
    for (let k = 0; k < 6; k += 1) {
      recs.push(w6.toolUse("Bash", { command: "true", description: long(`step ${i}.${k}`, 70) }, `c${i}${k}`), w6.toolResult(`c${i}${k}`, ""));
    }
    recs.push(w6.text(long(`SEED-CAP-REPLY-${i}`, 700)), w6.stop());
  }
  recs.push(w6.away(long("SEED-CAP-RECAP", 400)));
  const file6 = claudeFile(sid(6), jsonl(recs));
  const capPlain = (await buildWindowDigest(entryFor("claude", sid(6), file6), { now: NOW }))?.text || "";
  const capSeeded = (await buildWindowDigest(entryFor("claude", sid(6), file6), { now: NOW, seedHistory: true }))?.text || "";
  const seedLength = [lineOf(text, "EARLIER IN SESSION"), ...items].join("\n").length;
  check("self-test: the cap fixture fits without a seed but not with one",
    capPlain.length <= DIGEST_CAP && !capPlain.includes("omitted to fit") && capPlain.length + seedLength > DIGEST_CAP, `${capPlain.length} + ${seedLength}`);
  check("seed: dropped first over the cap (turns, asks and recap all kept)",
    capSeeded === capPlain && turnCount(capSeeded) === 3 && capSeeded.includes("CLAUDE'S OWN RECAP") && !capSeeded.includes("EARLIER IN SESSION"));
}

// ---- Cursor: the CLI's agent-transcripts JSONL + the chat's meta.json -----------
// Synthetic files in Cursor's layout: <projects>/<slug(workspace)>/agent-transcripts/
// <id>/<id>.jsonl and <chats>/<md5(workspace)>/<id>/{meta.json,store.db,
// prompt_history.json}. The store.db is a real cold WAL-mode SQLite store (any
// open, even read-only, leaves -wal/-shm beside it) holding a sentinel, and
// prompt_history.json a sentinel too: nothing may ever open either.
const STORE_SENTINEL = "DECOY-STORE-SENTINEL";
const HISTORY_SENTINEL = "DECOY-PROMPT-HISTORY";
function coldWalStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`pragma journal_mode=wal; create table meta(key text primary key, value text); insert into meta values ('blobEncryptionKey', '${STORE_SENTINEL}');`);
  db.close();
}
const chatDirs = new Set();
const cursorProjects = path.join(TMP, "cursor-projects");
const cursorChats = path.join(TMP, "cursor-chats");
const CURSOR_WS = "/work/app";
const cursorChatDir = (id, ws = CURSOR_WS) => path.join(cursorChats, createHash("md5").update(ws).digest("hex"), id);
const cursorJsonlPath = (id, slug = "work-app") => path.join(cursorProjects, slug, "agent-transcripts", id, `${id}.jsonl`);
function cursorChat(id, records, { meta = { title: "Review And Merge" }, slug, ws = CURSOR_WS } = {}) {
  const file = cursorJsonlPath(id, slug);
  fsSync.mkdirSync(path.dirname(file), { recursive: true });
  fsSync.writeFileSync(file, jsonl(records));
  // The last write a minute before NOW: the file's mtime is the turn's end.
  fsSync.utimesSync(file, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
  const chat = cursorChatDir(id, ws);
  fsSync.mkdirSync(chat, { recursive: true });
  if (meta) fsSync.writeFileSync(path.join(chat, "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: 1, hasConversation: true, cwd: ws, updatedAtMs: 2, ...meta }));
  if (!fsSync.existsSync(path.join(chat, "store.db"))) coldWalStore(path.join(chat, "store.db"));
  fsSync.writeFileSync(path.join(chat, "prompt_history.json"), JSON.stringify([HISTORY_SENTINEL]));
  chatDirs.add(chat);
  return { file, meta: path.join(chat, "meta.json"), store: path.join(chat, "store.db") };
}
// "Thursday, Oct 1, 2026, 4:00 AM (UTC-7)" is 11:00Z, an hour before NOW.
const cursorAsk = (text, ts = "Thursday, Oct 1, 2026, 4:00 AM (UTC-7)") =>
  ({ role: "user", message: { content: [{ type: "text", text: `<timestamp>${ts}</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
const cursorWake = (ts = "Thursday, Oct 1, 2026, 4:30 AM (UTC-7)") =>
  ({ role: "user", message: { content: [{ type: "text", text: `<timestamp>${ts}</timestamp>` }] } });
const cursorCatalog = { role: "user", message: { content: [{ type: "text", text: "<available_subagent_types>\nexplore: CATALOG-MARKER\n</available_subagent_types>" }] } };
const cursorSays = (text, tools = []) => ({ role: "assistant", message: { content: [
  ...(text == null ? [] : [{ type: "text", text }]),
  ...tools.map(([name, input]) => ({ type: "tool_use", name, input })),
] } });
const cursorEnded = (status = "success", error) => ({ type: "turn_ended", status, ...(error ? { error } : {}) });
const cursorEntry = (id, files, extra = {}) =>
  entryFor("cursor", id, files.file, { metaPath: files.meta, ...extra });

async function cursorChecks() {
  const id = "c0c0c0c0-0000-4000-8000-0000000000a1";
  const chat = cursorChat(id, [
    cursorCatalog,
    cursorAsk("please review PR 9171 and get it ready to merge", "Thursday, Oct 1, 2026, 2:00 AM (UTC-7)"),
    cursorSays("Looking at the PR now.", [
      ["Shell", { command: "gh pr view 9171 --token SECRET-CMD-ARG-77", description: "Inspect PR 9171 checks", working_directory: "/work/app-wt" }],
      ["Shell", { command: "git status --porcelain SECRET-NODESC-ARG" }],
      ["Read", { path: "/work/app/src/actualCost.ts" }],
      ["Grep", { pattern: "SECRET-GREP-PATTERN", path: "/work/app" }],
      ["Glob", { glob_pattern: "**/*.ts" }],
    ]),
    cursorSays("Fixed the cost total. Ready for review."),
    cursorWake("Thursday, Oct 1, 2026, 4:00 AM (UTC-7)"),
    cursorWake("Thursday, Oct 1, 2026, 4:00 AM (UTC-7)"),
    cursorAsk("ok push it, token is ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
    cursorSays(null, [
      ["StrReplace", { path: "/work/app/src/cost.ts", old_string: "SECRET-OLD-STRING", new_string: "SECRET-NEW-STRING" }],
      ["Write", { path: "/work/app/src/new.ts", contents: "SECRET-FILE-CONTENTS" }],
      ["ApplyPatch", "*** Begin Patch\n*** Update File: /work/app/src/patched.ts\n@@ SECRET-PATCH-BODY\n*** End Patch"],
      ["Task", { description: "Explore billing code", prompt: "SECRET-TASK-PROMPT", subagent_type: "explore" }],
      ["CallDynamicTool", { namespace: "linear", toolName: "get_issue", arguments: { q: "SECRET-MCP-ARGS" } }],
      ["WebFetch", { url: "https://example.com/?key=SECRET-URL-QUERY" }],
    ]),
    cursorSays("**Pushed.** The PR is up.\n\n[REDACTED]"),
    cursorEnded(),
  ]);
  resetIo();
  const d = await buildWindowDigest(cursorEntry(id, chat), { now: NOW });
  const text = d?.text || "";
  check("cursor: digest built from the agent-transcripts JSONL", typeof d?.text === "string" && /^[0-9a-f]{16}$/.test(d.semanticKey), text);
  check("cursor: never opens the chat's store.db", !io.opens.some((f) => f.endsWith("store.db")) && io.opens.includes(chat.file), JSON.stringify(io.opens));
  check("cursor: WINDOW line names Cursor, the dir and other working dirs",
    lineOf(text, "WINDOW:") === "WINDOW: Cursor agent session in app (branch ?; commands also ran in app-wt)", lineOf(text, "WINDOW:"));
  check("cursor: TOPIC is the chat's title from meta.json", lineOf(text, "TOPIC") === "TOPIC (Cursor's auto title): Review And Merge");
  check("cursor: the opening ask, its <timestamp> parsed with the UTC offset",
    lineOf(text, "OPENING ASK") === "OPENING ASK (3.0h ago): please review PR 9171 and get it ready to merge", lineOf(text, "OPENING ASK"));
  check("cursor: catalogs are not asks, and the background-task notices delivered with an ask are no turns",
    !text.includes("CATALOG-MARKER") && !text.includes("background task") &&
      /\* Turn \[3\.0h ago\] the user: please review PR 9171/.test(text), section(text, "LAST TURNS"));
  check("cursor: steps are descriptions, programs and basenames",
    text.includes("Inspect PR 9171 checks") && text.includes("run git status") && text.includes("read actualCost.ts") &&
      text.includes("search") && text.includes("list files") && text.includes("StrReplace cost.ts") && text.includes("Write new.ts") &&
      text.includes("edit patched.ts") && text.includes("Task: Explore billing code") && text.includes("mcp linear/get_issue") &&
      text.includes("web fetch"), section(text, "LAST TURNS"));
  const secrets = ["SECRET-CMD-ARG", "SECRET-NODESC-ARG", "SECRET-GREP-PATTERN", "SECRET-OLD-STRING", "SECRET-NEW-STRING",
    "SECRET-FILE-CONTENTS", "SECRET-PATCH-BODY", "SECRET-TASK-PROMPT", "SECRET-MCP-ARGS", "SECRET-URL-QUERY", "ghp_abcdefghij"];
  check("cursor: no raw tool argument or token reaches the digest", leaks(text, secrets).length === 0, JSON.stringify(leaks(text, secrets)));
  check("cursor: the reply drops [REDACTED] markers and markdown",
    text.includes("reply: Pushed. The PR is up.") && !text.includes("[REDACTED]"), section(text, "LAST TURNS"));
  check("cursor: a turn_ended success reads as finished, timed from the ask to the last write",
    lineOf(text, "STATE:") === "STATE: finished 60s ago (turn took 59m), waiting for next ask [app: finished]", lineOf(text, "STATE:"));
  const again = await buildWindowDigest(cursorEntry(id, chat), { now: NOW, prev: { statKey: d.statKey, semanticKey: d.semanticKey } });
  check("cursor: an unchanged file skips on its stat key", again?.skip === "unchanged" && again.statKey === d.statKey);
  check("cursor: stat key = provider, session, the JSONL's size and mtime",
    d.statKey === transcriptStatKey("cursor", id, fsSync.statSync(chat.file)));

  // States: error, aborted, still running (no turn_ended), settled without one.
  const state = async (tailRecs, activity = "finished") => {
    const sid = `c0c0c0c0-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
    const files = cursorChat(sid, [cursorAsk("do the thing"), ...tailRecs]);
    const out = await buildWindowDigest(cursorEntry(sid, files, { activity: { state: activity, updatedAt: "2026-10-01T11:59:00.000Z" } }), { now: NOW });
    return out?.text || "";
  };
  const errText = await state([cursorSays(null, [["Read", { path: "/a/b.ts" }]]), cursorEnded("error", "Usage limit reached for grok")]);
  check("cursor: turn_ended error -> 'turn ended with an error' and the error line",
    /^STATE: turn ended with an error .*Usage limit reached for grok/.test(lineOf(errText, "STATE:")) && errText.includes("  error: Usage limit reached"), errText);
  const abortText = await state([cursorSays("Starting."), cursorEnded("aborted")]);
  check("cursor: turn_ended aborted -> interrupted", lineOf(abortText, "STATE:").includes("the user interrupted it") && abortText.includes("(interrupted)"), abortText);
  const runText = await state([cursorSays("Working on it.", [["Shell", { command: "npm test", description: "Run tests" }]])], "running");
  check("cursor: no turn_ended while the app says running -> turn running", /^STATE: turn running for /.test(lineOf(runText, "STATE:")), lineOf(runText, "STATE:"));
  const settledText = await state([cursorSays("Done, it works.")], "finished");
  check("cursor: no turn_ended once the app settled -> finished", /^STATE: finished /.test(lineOf(settledText, "STATE:")), lineOf(settledText, "STATE:"));
  const waitText = await state([cursorSays("Working on it.", [["Shell", { command: "rm -rf dist", description: "Clean dist" }]])], "waiting");
  check("cursor: no turn_ended while a prompt waits mid-turn -> turn running", /^STATE: turn running for .*\[app: waiting\]$/.test(lineOf(waitText, "STATE:")), lineOf(waitText, "STATE:"));
  const idleText = await state([cursorSays("Working on it.", [["Shell", { command: "npm test", description: "Run tests" }]])], "idle");
  check("cursor: no turn_ended once the CLI exited (idle) -> finished", /^STATE: finished /.test(lineOf(idleText, "STATE:")), lineOf(idleText, "STATE:"));

  // A notice the agent answers on its own (no ask in between) is a turn.
  const alone = await state([cursorSays("Started the build."), cursorEnded(), cursorWake(), cursorSays("The background build passed."), cursorEnded()]);
  check("cursor: a background-task notice answered on its own is a turn, timed by its <timestamp>",
    /\* Turn \[30m ago\] background task finished/.test(alone) && alone.includes("reply: The background build passed."), section(alone, "LAST TURNS"));
  const trailing = await state([cursorSays("All done."), cursorEnded(), cursorWake()]);
  check("cursor: a notice nobody answered yet is no turn", !trailing.includes("background task") && /^STATE: finished /.test(lineOf(trailing, "STATE:")), trailing);

  // Reasoning a GPT-family model appends after its reply is cut off; a reply
  // whose own last paragraph asks still reads as a question.
  const musing = await state([cursorSays("Pushed the fix.\n\n**Summarizing report needs**\n\nI need to keep the report concise. Should I mention the REASONING-TAIL flaky test?"), cursorEnded()]);
  check("cursor: an appended '**Heading**' + first-person reasoning tail never reaches the reply or STATE",
    musing.includes("reply: Pushed the fix.") && !musing.includes("REASONING-TAIL") && !musing.includes("Summarizing") &&
      !lineOf(musing, "STATE:").includes("asked"), musing);
  const asks = await state([cursorSays("Fixed the totals.\n\nThe tests pass now.\n\nWant me to open the PR now?"), cursorEnded()]);
  check("cursor: a multi-paragraph reply ending in a question still reads as asked",
    lineOf(asks, "STATE:").includes('assistant asked: "Want me to open the PR now?"'), lineOf(asks, "STATE:"));
  const url = await state([cursorSays("Linked the monitor: https://console.cloud.google.com/sql/instances/sample-db/monitoring?project=sample-proj"), cursorEnded()]);
  check("cursor: a URL's '?' query is no question", !lineOf(url, "STATE:").includes("asked"), lineOf(url, "STATE:"));
  const heading = await state([cursorSays("Done.\n\n**Anything else**\n\n- The flaky VISIBLE-LIST test is unrelated."), cursorEnded()]);
  check("cursor: a visible bold section heading is kept", heading.includes("VISIBLE-LIST"), section(heading, "LAST TURNS"));
  const planning = await state([
    cursorSays("**Planning the rename**\n\nI need to check the old path. The user probably wants a PLANNING-ONLY re-export?", [["Grep", { pattern: "x" }]]),
    cursorEnded("aborted"),
  ]);
  check("cursor: a reasoning-only text item is never the reply or a question",
    !planning.includes("PLANNING-ONLY") && planning.includes("reply: (none: interrupted)") && !lineOf(planning, "STATE:").includes("asked"), planning);

  // <timestamp> is 12-hour local time with its UTC offset (NOW = 12:00Z Oct 1).
  for (const [ts, age] of [
    ["Wednesday, Sep 30, 2026, 11:00 PM (UTC-7)", "6.0h ago"],
    ["Thursday, Oct 1, 2026, 12:30 AM (UTC-7)", "4.5h ago"],
    ["Thursday, Oct 1, 2026, 12:30 PM (UTC+5:30)", "5.0h ago"],
  ]) {
    const sid = `c0c0c0c0-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
    const files = cursorChat(sid, [cursorAsk("timed ask", ts), cursorSays("ok"), cursorEnded()]);
    const out = (await buildWindowDigest(cursorEntry(sid, files), { now: NOW }))?.text || "";
    check(`cursor: '${ts}' is ${age}`, lineOf(out, "OPENING ASK") === `OPENING ASK (${age}): timed ask`, lineOf(out, "OPENING ASK"));
  }

  // No title yet ("New Agent"), no meta.json at all, nothing to describe.
  const unnamed = "c0c0c0c0-0000-4000-8000-0000000000a2";
  const u = cursorChat(unnamed, [cursorAsk("hello")], { meta: { title: "New Agent" } });
  check("cursor: 'New Agent' is no title", lineOf((await buildWindowDigest(cursorEntry(unnamed, u), { now: NOW }))?.text, "TOPIC") === "TOPIC (Cursor's auto title): (none)");
  check("cursor: no meta.json is no title, still described",
    lineOf((await buildWindowDigest(cursorEntry(unnamed, u, { metaPath: null }), { now: NOW }))?.text, "TOPIC") === "TOPIC (Cursor's auto title): (none)");
  const blank = "c0c0c0c0-0000-4000-8000-0000000000a3";
  const b = cursorChat(blank, [cursorCatalog, cursorEnded()], { meta: null });
  check("cursor: only catalogs and no title -> nothing to describe (null)", (await buildWindowDigest(cursorEntry(blank, b, { metaPath: null }), { now: NOW })) === null);

  // Bounded reads: the head and a 1 MiB tail only, never the middle.
  const huge = "c0c0c0c0-0000-4000-8000-0000000000a4";
  const pad = Array.from({ length: 1500 }, () => cursorSays(null, [["Read", { path: `/pad/${"x".repeat(900)}` }]]));
  const h = cursorChat(huge, [
    cursorAsk("HEAD-ASK opening"), ...pad, cursorAsk("MIDDLE-ASK never read"), ...pad,
    cursorAsk("TAIL-ASK latest"), cursorSays("tail reply"), cursorEnded(),
  ]);
  resetIo();
  const hd = await buildWindowDigest(cursorEntry(huge, h), { now: NOW });
  const size = fsSync.statSync(h.file).size;
  check("cursor: a huge JSONL reads its head and a 1 MiB tail only",
    size > 2 * MiB + CLAUDE_HEAD && bytesRead(h.file) <= CLAUDE_HEAD + TAIL + 1 && hd.text.includes("HEAD-ASK opening") &&
      hd.text.includes("TAIL-ASK latest") && !hd.text.includes("MIDDLE-ASK") && hd.text.includes("(read window: last 1 MB of transcript)"),
    `${size} bytes, read ${bytesRead(h.file)}`);

  // The semantic key moves with new work, not with a rewrite of the same turns.
  const sem = "c0c0c0c0-0000-4000-8000-0000000000a5";
  const recs = [cursorAsk("first ask"), cursorSays("first reply"), cursorEnded()];
  const s1 = cursorChat(sem, recs);
  const k1 = await buildWindowDigest(cursorEntry(sem, s1), { now: NOW });
  fsSync.writeFileSync(s1.file, `${jsonl(recs)}`); // rewritten in place, same content
  fsSync.utimesSync(s1.file, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
  const k2 = await buildWindowDigest(cursorEntry(sem, s1), { now: NOW, prev: { statKey: "other", semanticKey: k1.semanticKey } });
  check("cursor: a same-content rewrite is a semantic skip (no model call)", k2?.skip === "unchanged");
  fsSync.writeFileSync(s1.file, jsonl([...recs.slice(0, 2), cursorAsk("second ask"), cursorSays("second reply"), cursorEnded()]));
  const k3 = await buildWindowDigest(cursorEntry(sem, s1), { now: NOW, prev: { statKey: "other", semanticKey: k1.semanticKey } });
  check("cursor: a new turn is new work", typeof k3?.text === "string" && k3.semanticKey !== k1.semanticKey);

  // readAgentTitle: meta.json's title, redacted, keyed by its stat.
  const t1 = await readAgentTitle({ provider: "cursor", sessionId: id, metaPath: chat.meta });
  check("title: Cursor's chat title from meta.json", t1?.title === "Review And Merge" && typeof t1.key === "string", JSON.stringify(t1));
  check("title: an unchanged meta.json resolves without a read",
    (await readAgentTitle({ provider: "cursor", sessionId: id, metaPath: chat.meta }, { prevKey: t1.key }))?.unchanged === true);
  check("title: 'New Agent' is no title yet", (await readAgentTitle({ provider: "cursor", sessionId: unnamed, metaPath: u.meta }))?.title === null);
  const secretTitle = "c0c0c0c0-0000-4000-8000-0000000000a6";
  const st = cursorChat(secretTitle, [cursorAsk("x")], { meta: { title: "Rotate sk-ant-abcdefghijklmnopqrstuvwxyz012345" } });
  check("title: redacted", (await readAgentTitle({ provider: "cursor", sessionId: secretTitle, metaPath: st.meta }))?.title === "Rotate [redacted]");
  check("title: a Cursor session with no meta.json resolves to null",
    (await readAgentTitle({ provider: "cursor", sessionId: blank, metaPath: path.join(cursorChatDir(blank), "meta.json") })) === null &&
      (await readAgentTitle({ provider: "cursor", sessionId: blank })) === null);
}

// trustedCursorDescribeFiles: either bound form finds the JSONL and meta.json,
// each re-trusted (realpath under its root, exact name, parent = the session id).
function cursorTrustChecks() {
  const real = (p) => fsSync.realpathSync(p);
  const id = "c0c0c0c0-0000-4000-8000-0000000000b1";
  const chat = cursorChat(id, [cursorAsk("x")]);
  // The direct paths (md5 of the workspace, its slug, the store's sibling)
  // never list a directory; only a miss falls back to the scan.
  const scans = (fn) => {
    const before = listed.length;
    const out = fn();
    return { out, scans: listed.length - before };
  };
  const viaStore = scans(() => trustedCursorDescribeFiles({ provider: "cursor", sessionId: id, transcriptPath: chat.store }));
  check("cursor trust: a store.db binding finds its JSONL (workspace from meta.json) and meta.json, without a scan",
    viaStore.out?.transcriptPath === real(chat.file) && viaStore.out.metaPath === real(chat.meta) && viaStore.scans === 0, JSON.stringify(viaStore));
  const viaWal = scans(() => trustedCursorDescribeFiles({ provider: "cursor", sessionId: id, transcriptPath: `${chat.store}-wal` }));
  check("cursor trust: a -wal binding maps to the same chat, without a scan", viaWal.out?.transcriptPath === real(chat.file) && viaWal.scans === 0, JSON.stringify(viaWal));
  const viaJsonl = scans(() => trustedCursorDescribeFiles({ provider: "cursor", sessionId: id, transcriptPath: chat.file }, { cwd: CURSOR_WS }));
  check("cursor trust: a JSONL binding is used as is, meta.json found from the terminal's cwd, without a scan",
    viaJsonl.out?.transcriptPath === real(chat.file) && viaJsonl.out.metaPath === real(chat.meta) && viaJsonl.scans === 0, JSON.stringify(viaJsonl));
  const viaScan = scans(() => trustedCursorDescribeFiles({ provider: "cursor", sessionId: id, transcriptPath: chat.file }, { cwd: "/elsewhere" }));
  check("cursor trust: ... or by a scan when the terminal sits elsewhere", viaScan.out?.metaPath === real(chat.meta) && viaScan.scans > 0);
  // The workspace's slug misses (a --workspace the terminal never saw): scan.
  const odd = "c0c0c0c0-0000-4000-8000-0000000000b2";
  const oddChat = cursorChat(odd, [cursorAsk("x")], { slug: "renamed-project-dir" });
  const viaOdd = scans(() => trustedCursorDescribeFiles({ provider: "cursor", sessionId: odd, transcriptPath: oddChat.store }));
  check("cursor trust: a JSONL under another project dir is found by the scan", viaOdd.out?.transcriptPath === real(oddChat.file) && viaOdd.scans > 0);
  // Old flat layout: agent-transcripts/<id>.jsonl.
  const flat = "c0c0c0c0-0000-4000-8000-0000000000b3";
  const flatFile = path.join(cursorProjects, "work-app", "agent-transcripts", `${flat}.jsonl`);
  fsSync.writeFileSync(flatFile, jsonl([cursorAsk("x")]));
  check("cursor trust: the flat legacy layout is accepted",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: flat, transcriptPath: flatFile })?.transcriptPath === real(flatFile));
  // Refusals.
  const outside = path.join(TMP, "outside", id);
  fsSync.mkdirSync(outside, { recursive: true });
  fsSync.writeFileSync(path.join(outside, `${id}.jsonl`), "{}\n");
  const lone = "c0c0c0c0-0000-4000-8000-0000000000b4";
  check("cursor trust: another session's JSONL outside the root is refused (exact <id>.jsonl)",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(outside, `${id}.jsonl`) })?.transcriptPath === null);
  // The session's own, correctly named files outside the roots: only root
  // containment (realpath under the root) can refuse these.
  const own = path.join(TMP, "outside-own", lone);
  fsSync.mkdirSync(own, { recursive: true });
  fsSync.writeFileSync(path.join(own, `${lone}.jsonl`), jsonl([cursorAsk("OUTSIDE-ROOT")]));
  check("cursor trust: the session's own JSONL outside the projects root is refused",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(own, `${lone}.jsonl`) })?.transcriptPath === null);
  const linkDir = path.join(cursorProjects, "escape", "agent-transcripts", lone);
  fsSync.mkdirSync(linkDir, { recursive: true });
  fsSync.symlinkSync(path.join(own, `${lone}.jsonl`), path.join(linkDir, `${lone}.jsonl`));
  check("cursor trust: a symlink escaping the projects root is refused",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(linkDir, `${lone}.jsonl`) })?.transcriptPath === null);
  const ownChat = path.join(TMP, "outside-chats", "feedface", lone);
  fsSync.mkdirSync(ownChat, { recursive: true });
  fsSync.writeFileSync(path.join(ownChat, "meta.json"), JSON.stringify({ cwd: CURSOR_WS, title: "OUTSIDE-META" }));
  fsSync.writeFileSync(path.join(ownChat, "store.db"), "");
  check("cursor trust: the session's own meta.json beside a store.db outside the chats root is refused",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(ownChat, "store.db") })?.metaPath === null);
  fsSync.symlinkSync(path.join(TMP, "outside-chats", "feedface"), path.join(cursorChats, "feedface-link"));
  check("cursor trust: a chats dir symlinked outside the root is refused",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(cursorChats, "feedface-link", lone, "store.db") })?.metaPath === null);
  const wrongDir = path.join(cursorChats, "deadbeef", "not-the-id");
  fsSync.mkdirSync(wrongDir, { recursive: true });
  fsSync.writeFileSync(path.join(wrongDir, "meta.json"), "{}");
  fsSync.writeFileSync(path.join(wrongDir, "store.db"), "x");
  check("cursor trust: a meta.json whose dir is not the session id is refused",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: path.join(wrongDir, "store.db") })?.metaPath === null);
  check("cursor trust: another session's JSONL is refused (exact <id>.jsonl)",
    trustedCursorDescribeFiles({ provider: "cursor", sessionId: lone, transcriptPath: chat.file })?.transcriptPath === null);
  check("cursor trust: never the store.db, and nothing for other providers or junk",
    !JSON.stringify(viaStore.out).includes("store.db") &&
      trustedCursorDescribeFiles({ provider: "claude", sessionId: id, transcriptPath: chat.file }) === null &&
      trustedCursorDescribeFiles({ provider: "cursor", transcriptPath: chat.file }) === null &&
      trustedCursorDescribeFiles(null) === null && trustedCursorDescribeFiles("x") === null);
}

// After every Cursor resolve, digest and name look: no chat's store.db or
// prompt_history.json was read or opened, and no SQLite open left -wal/-shm.
function cursorStoreChecks() {
  const forbidden = touched.filter((f) => /store\.db(-wal|-shm)?$|prompt_history\.json$/.test(f));
  check("cursor: no store.db or prompt_history.json was ever read or opened", forbidden.length === 0, JSON.stringify(forbidden));
  const dirty = [...chatDirs].filter((dir) => fsSync.readdirSync(dir).sort().join() !== "meta.json,prompt_history.json,store.db" &&
    fsSync.readdirSync(dir).sort().join() !== "prompt_history.json,store.db");
  check(`cursor: every chat dir (${chatDirs.size}) still holds only its own files (no -wal/-shm)`, chatDirs.size > 5 && dirty.length === 0, JSON.stringify(dirty));
  const probe = path.join(TMP, "sqlite-self-test");
  fsSync.mkdirSync(probe, { recursive: true });
  coldWalStore(path.join(probe, "store.db"));
  const before = fsSync.readdirSync(probe).sort().join();
  const db = new DatabaseSync(path.join(probe, "store.db"), { readOnly: true });
  db.prepare("select value from meta").get();
  const during = fsSync.readdirSync(probe).sort().join();
  db.close();
  check("self-test: a read-only SQLite open of the decoy leaves -wal/-shm (so the check above can fail)",
    before === "store.db" && during.includes("store.db-shm"), `${before} -> ${during}`);
}

// ---- agent-resume: re-trust before every read ---------------------------------
function trustChecks() {
  const realProject = fsSync.realpathSync(claudeProject);
  const realCodex = fsSync.realpathSync(codexSessions);
  const claudePath = path.join(claudeProject, `${SID.a}.jsonl`);
  const codexPath = path.join(codexSessions, `rollout-2026-10-01T10-00-00-${SID.cx}.jsonl`);
  check("trust: claude transcript under its root", trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.a, transcriptPath: claudePath }) === path.join(realProject, `${SID.a}.jsonl`));
  check("trust: session id is matched case-insensitively", trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.a.toUpperCase(), transcriptPath: claudePath }) === path.join(realProject, `${SID.a}.jsonl`));
  check("trust: codex rollout under its root", trustedAgentTranscriptPath({ provider: "codex", sessionId: SID.cx, transcriptPath: codexPath }) === path.join(realCodex, path.basename(codexPath)));
  check("trust: claude basename must be <sessionId>.jsonl", trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.b, transcriptPath: claudePath }) === null);
  const outside = path.join(TMP, `${SID.a}.jsonl`);
  fsSync.writeFileSync(outside, "{}\n");
  check("trust: a transcript outside the root is refused", trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.a, transcriptPath: outside }) === null);
  const link = path.join(claudeProject, "escape");
  fsSync.mkdirSync(link);
  fsSync.symlinkSync(outside, path.join(link, `${SID.a}.jsonl`));
  check("trust: a symlink escaping the root is refused", trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.a, transcriptPath: path.join(link, `${SID.a}.jsonl`) }) === null);
  check("trust: trustedAgentTranscriptPath leaves Cursor to trustedCursorDescribeFiles", trustedAgentTranscriptPath({ provider: "cursor", sessionId: SID.a, transcriptPath: claudePath }) === null);
  check(
    "trust: missing session id / missing file / junk values are refused",
    trustedAgentTranscriptPath({ provider: "claude", transcriptPath: claudePath }) === null &&
      trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.d.replace("d", "9"), transcriptPath: path.join(claudeProject, "nope.jsonl") }) === null &&
      trustedAgentTranscriptPath(null) === null && trustedAgentTranscriptPath("x") === null &&
      trustedAgentTranscriptPath({ provider: "claude", sessionId: SID.a, transcriptPath: "relative.jsonl" }) === null,
  );
}

// readAgentTitle: the agent's own session name (the title headline before the
// first description). Claude's ai-title / agent-name from a bounded head + tail,
// Codex's thread name from its index, redacted, keyed by the source's stat.
async function agentTitleChecks() {
  const sid = "7171aaaa-1111-4111-8111-111111111111";
  const w = claudeWriter(sid);
  const small = claudeFile(sid, jsonl([
    w.human("fix the alpha widget please", 1),
    { type: "ai-title", aiTitle: "Old title", sessionId: sid },
    { type: "ai-title", aiTitle: "  Alpha widget fix  ", sessionId: sid },
  ]));
  const got = await readAgentTitle({ provider: "claude", sessionId: sid, transcriptPath: small });
  check("title: Claude's last ai-title, trimmed", got?.title === "Alpha widget fix" && typeof got.key === "string", JSON.stringify(got));
  const again = await readAgentTitle({ provider: "claude", sessionId: sid, transcriptPath: small }, { prevKey: got.key });
  check("title: an unchanged source resolves without a read", again?.unchanged === true && again.title === null && again.key === got.key);
  fsSync.appendFileSync(small, jsonl([{ type: "agent-name", agentName: "release-train", sessionId: sid }]));
  const named = await readAgentTitle({ provider: "claude", sessionId: sid, transcriptPath: small }, { prevKey: got.key });
  check("title: a launch-time agent-name wins over ai-title (Claude's own order)", named?.title === "release-train" && named.key !== got.key);
  const bare = claudeFile("7171bbbb-1111-4111-8111-111111111111", jsonl([w.human("hello there friend", 1)]));
  const none = await readAgentTitle({ provider: "claude", sessionId: "7171bbbb-1111-4111-8111-111111111111", transcriptPath: bare });
  check("title: no title record yet -> title null with a key", none?.title === null && typeof none.key === "string" && !none.unchanged);

  // Big file: the title only in the first 128 KiB (mid-turn, the re-appended
  // copy can be MBs back) — found in the head; the middle is never read.
  const bigSid = "7171cccc-1111-4111-8111-111111111111";
  const filler = "x".repeat(2000);
  const big = claudeFile(bigSid, jsonl([
    w.human("a long session", 1),
    { type: "ai-title", aiTitle: "Head-only title", sessionId: bigSid },
    ...Array.from({ length: 1500 }, () => w.userRaw(filler)),
  ]));
  resetIo();
  const fromHead = await readAgentTitle({ provider: "claude", sessionId: bigSid, transcriptPath: big });
  check("title: a big transcript's title is found in its head", fromHead?.title === "Head-only title", JSON.stringify(fromHead));
  check("title: reads stay within head + tail (128 + 256 KiB)", bytesRead(big) <= (128 + 256 + 1) * KiB, String(bytesRead(big)));

  const secretSid = "7171dddd-1111-4111-8111-111111111111";
  const secret = claudeFile(secretSid, jsonl([{ type: "ai-title", aiTitle: "Rotate ghp_abcdefghijklmnopqrstuvwxyz0123456789 token", sessionId: secretSid }]));
  const red = await readAgentTitle({ provider: "claude", sessionId: secretSid, transcriptPath: secret });
  check("title: redacted like the digest (a token never reaches the title bar)",
    red?.title && !red.title.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), red?.title);
  const long = claudeFile("7171eeee-1111-4111-8111-111111111111", jsonl([{ type: "ai-title", aiTitle: "word ".repeat(40) }]));
  const clipped = await readAgentTitle({ provider: "claude", sessionId: "7171eeee-1111-4111-8111-111111111111", transcriptPath: long });
  check("title: one line, at most 80 characters", clipped?.title?.length <= 80 && !clipped.title.includes("\n"));

  const index = path.join(TMP, "title-index.jsonl");
  fsSync.writeFileSync(index, jsonl([
    { id: "c1", thread_name: "Old name", updated_at: "2026-10-01T10:00:00Z" },
    { id: "c2", thread_name: "Someone else", updated_at: "2026-10-01T10:00:01Z" },
    { id: "c1", thread_name: "Rebase and push PR 6435", updated_at: "2026-10-01T10:00:02Z" },
  ]));
  const cx = await readAgentTitle({ provider: "codex", sessionId: "c1" }, { codexIndexPath: index });
  check("title: Codex's last thread name for the session", cx?.title === "Rebase and push PR 6435", JSON.stringify(cx));
  const cxNone = await readAgentTitle({ provider: "codex", sessionId: "c9" }, { codexIndexPath: index });
  check("title: a Codex session not in the index has none", cxNone?.title === null);
  check("title: unreadable or unusable sources resolve to null",
    (await readAgentTitle({ provider: "claude", sessionId: sid, transcriptPath: path.join(TMP, "missing.jsonl") })) === null &&
      (await readAgentTitle({ provider: "claude", sessionId: sid, transcriptPath: "relative.jsonl" })) === null &&
      (await readAgentTitle({ provider: "cursor", sessionId: sid, transcriptPath: small })) === null && // Cursor reads metaPath only
      (await readAgentTitle({ provider: "claude", sessionId: "", transcriptPath: small })) === null &&
      (await readAgentTitle({ provider: "codex", sessionId: "c1" }, { codexIndexPath: path.join(TMP, "no-index.jsonl") })) === null);
  const st = fsSync.statSync(small);
  check("transcriptStatKey: provider, session, size, whole-ms mtime",
    transcriptStatKey("claude", sid, st) === `claude:${sid}:${st.size}:${Math.trunc(st.mtimeMs)}`);
}

// The env names agent-resume / the digest read at call time, pointed at fixtures.
process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT = claudeRoot;
process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT = path.join(codexHome, "sessions");
process.env.CODEX_HOME = codexHome;
process.env.REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT = cursorProjects;
process.env.REPORT_VIEWER_CURSOR_CHAT_ROOT = cursorChats;

try {
  await claudeMainChecks();
  await claudeStateChecks();
  await nullChecks();
  await redactionChecks();
  await hugeClaudeChecks();
  await codexMainChecks();
  await codexStateChecks();
  await hugeCodexChecks();
  await capChecks();
  await compactionSeedChecks();
  await agentTitleChecks();
  await cursorChecks();
  trustChecks();
  cursorTrustChecks();
  cursorStoreChecks();
} catch (err) {
  check("probe ran without throwing", false, err?.stack || String(err));
} finally {
  fsp.open = realOpen;
  fsSync.rmSync(TMP, { recursive: true, force: true });
}
finish("probe-window-description-digest");
