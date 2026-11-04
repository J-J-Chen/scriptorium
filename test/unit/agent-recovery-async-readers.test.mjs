// The agents' off-event-loop readers (phase 4 increment 4.12):
// discoverCodexResumeAsync, discoverCursorResumeAsync,
// readTrustedClaudePidMapAsync and readCodexThreadStateAsync answer null when
// their tool hangs past the timeout or their AbortSignal fires, and end its
// child; with a tool that answers, each equals its sync twin (one parser).
// The tools are fake lsof / ps / sqlite3 shell scripts first on PATH in a temp
// dir (removed at the end, `pkill -f <dir>` first); a darwin adapter, so lsof
// is the open-files reader on any OS. No server, no real process is read.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createPlatform, useDefaultPlatform } from "../../platform.js";
import { createAgentRecovery } from "../../agent-recovery.js";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-async-readers-")));
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);

const LSTART = "Wed Oct 28 17:47:48 2026";
const PID = 4242;
const CODEX_SID = "7a1c0de5-3b2f-4c11-8d00-5e1f2a3b4c5d";
const CURSOR_SID = "8b2d1ef6-4c30-4d22-9e11-6f2a3b4c5d6e";
const CLAUDE_SID = "9c3e2f07-5d41-4e33-8f22-7a3b4c5d6e7f";

// --- fixtures on disk ---------------------------------------------------------
const codexRoot = path.join(tmp, "codex-sessions");
const rollout = path.join(codexRoot, "2026", "11", "02", `rollout-${CODEX_SID}.jsonl`);
fs.mkdirSync(path.dirname(rollout), { recursive: true });
fs.writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: CODEX_SID, cwd: "/fx/work" } })}\n`);
const cursorRoot = path.join(tmp, "cursor-chats");
const cursorStore = path.join(cursorRoot, "f00d", CURSOR_SID, "store.db");
fs.mkdirSync(path.dirname(cursorStore), { recursive: true });
fs.writeFileSync(cursorStore, "");
const claudeProfile = path.join(tmp, "claude-profile");
fs.mkdirSync(path.join(claudeProfile, "sessions"), { recursive: true });
fs.writeFileSync(path.join(claudeProfile, "sessions", `${PID}.json`), JSON.stringify({
  pid: PID, sessionId: CLAUDE_SID, cwd: "/fx/work", procStart: LSTART, status: "idle",
}));
const codexDb = path.join(tmp, "state_5.sqlite");
const threadRow = {
  id: CODEX_SID, rollout_path: rollout, model_provider: "openai", cwd: "/fx/work",
  sandbox_policy: "{\"type\":\"disabled\"}", approval_mode: "never", model: "gpt-fixture", reasoning_effort: "high",
  updated_at: 1793000000, updated_at_ms: 1793000000000,
  id_type: "text", rollout_path_type: "text", model_provider_type: "text", cwd_type: "text",
  sandbox_policy_type: "text", approval_mode_type: "text", model_type: "text", effort_type: "text",
  updated_at_type: "integer", updated_at_ms_type: "integer",
};

// --- the fake tools -------------------------------------------------------------
// Each records its pid, then reads its mode file: `hang` loops until killed;
// `coldwal` (sqlite3 only) fails a -readonly open the way a cold WAL does;
// anything else prints <tool>.out.
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
for (const tool of ["lsof", "ps", "sqlite3"]) {
  fs.writeFileSync(path.join(bin, tool), [
    "#!/bin/sh",
    `dir=${quote(tmp)}`,
    `echo $$ >> "$dir/${tool}.pids"`,
    `mode=$(cat "$dir/${tool}.mode" 2>/dev/null)`,
    'if [ "$mode" = hang ]; then while :; do sleep 1; done; fi',
    'if [ "$mode" = coldwal ] && [ "$1" = -readonly ]; then echo "Error: unable to open database file" >&2; exit 14; fi',
    `cat "$dir/${tool}.out"`,
    "",
  ].join("\n"), { mode: 0o755 });
}
fs.writeFileSync(path.join(tmp, "lsof.out"), `p${PID}\nfcwd\nn/fx/work\nf5\nn${rollout}\nf7\nn${cursorStore}-wal\n`);
fs.writeFileSync(path.join(tmp, "ps.out"), `${LSTART}\n`);
fs.writeFileSync(path.join(tmp, "sqlite3.out"), `${JSON.stringify([threadRow])}\n`);
// Each fake runs once now: a script's FIRST exec can take 40-450 ms on a
// loaded Mac (the endpoint agent scans a new file), longer than the timeout
// below, so a timed-out child would never have recorded its pid. Later execs
// start in ~5 ms.
for (const tool of ["lsof", "ps", "sqlite3"]) execFileSync(path.join(bin, tool), [], { stdio: "ignore" });
const setMode = (tool, mode) => fs.writeFileSync(path.join(tmp, `${tool}.mode`), mode);
const pidsOf = (tool) => {
  try {
    return fs.readFileSync(path.join(tmp, `${tool}.pids`), "utf8").split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
  return !alive(pid);
}

const ENV_KEYS = ["PATH", "REPORT_VIEWER_CODEX_STATE_DB", "REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT", "REPORT_VIEWER_CURSOR_CHAT_ROOT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.REPORT_VIEWER_CODEX_STATE_DB = codexDb;
process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT = codexRoot;
process.env.REPORT_VIEWER_CURSOR_CHAT_ROOT = cursorRoot;
useDefaultPlatform(createPlatform({ platform: "darwin", env: { ...process.env } }));

const recovery = createAgentRecovery({
  registry: { terminals: new Map(), saveTerminalRegistry() {} },
  host: {},
  claudeConfigDirForSession: () => claudeProfile,
});
const codexSession = { id: "fx-codex", cwd: "/fx/work" };
const cursorSession = { id: "fx-cursor", cwd: "/fx" };
const claudeSession = { id: "fx-claude" };

after(() => {
  useDefaultPlatform(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    execFileSync("pkill", ["-f", tmp]);
  } catch {
    /* nothing left: every fake already ended */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

// A reader that dropped its timeout or signal would wait on a hanging fake
// forever, and `node --test` has no default limit: every such wait is raced
// against READ_BOUND_MS, so that regression is a named failure (and after()
// still ends the child), never a stalled test:unit. Each test has a limit too.
const NO_ANSWER = Symbol("no answer");
const READ_BOUND_MS = 10_000;
const TEST_LIMIT = { timeout: 30_000 };
const LOST_BOUND = `no answer within ${READ_BOUND_MS} ms: the reader lost its timeout or signal`;
async function bounded(promise) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve(NO_ANSWER), READ_BOUND_MS);
  });
  try {
    return await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
}

// One reader against a hanging tool: null well before the hang ends, and the
// child it started is gone. With `abort`, the signal fires once the child
// recorded its pid (it is running), never on a clock.
async function honours(tool, read, { abort = false } = {}) {
  setMode(tool, "hang");
  const before = pidsOf(tool).length;
  const controller = new AbortController();
  if (abort) {
    void (async () => {
      const end = Date.now() + 5000;
      while (pidsOf(tool).length === before && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
    })();
  }
  const started = Date.now();
  const result = await bounded(read(abort ? { timeout: 30_000, signal: controller.signal } : { timeout: 500 }));
  const elapsed = Date.now() - started;
  const spawned = pidsOf(tool).slice(before);
  return { result, elapsed, spawned, ended: (await Promise.all(spawned.map((pid) => gone(pid)))).every(Boolean) };
}

const READERS = [
  ["discoverCodexResumeAsync (lsof)", "lsof", (opts) => recovery.discoverCodexResumeAsync(codexSession, PID, opts)],
  ["discoverCursorResumeAsync (lsof)", "lsof", (opts) => recovery.discoverCursorResumeAsync(cursorSession, PID, opts)],
  ["readTrustedClaudePidMapAsync (ps lstart)", "ps", (opts) => recovery.readTrustedClaudePidMapAsync(PID, claudeSession, opts)],
  ["readCodexThreadStateAsync (sqlite3)", "sqlite3", (opts) => recovery.readCodexThreadStateAsync(CODEX_SID, opts)],
];

for (const [label, tool, read] of READERS) {
  test(`${label} honours its timeout: null, and its child ended`, TEST_LIMIT, async () => {
    const run = await honours(tool, read);
    assert.notEqual(run.result, NO_ANSWER, LOST_BOUND);
    assert.equal(run.result, null);
    assert.ok(run.elapsed < 5000, `answered after ${run.elapsed} ms`);
    assert.equal(run.spawned.length, 1, "one child");
    assert.ok(run.ended, "the hanging child was ended");
  });

  test(`${label} honours its AbortSignal: null long before the timeout, and its child ended`, TEST_LIMIT, async () => {
    const run = await honours(tool, read, { abort: true });
    assert.notEqual(run.result, NO_ANSWER, LOST_BOUND);
    assert.equal(run.result, null);
    assert.ok(run.elapsed < 5000, `answered after ${run.elapsed} ms (timeout 30 s)`);
    assert.equal(run.spawned.length, 1, "one child");
    assert.ok(run.ended, "the hanging child was ended");
  });
}

test("an already-aborted signal starts no sqlite3 at all", TEST_LIMIT, async () => {
  setMode("sqlite3", "hang");
  const before = pidsOf("sqlite3").length;
  const controller = new AbortController();
  controller.abort();
  const result = await bounded(recovery.readCodexThreadStateAsync(CODEX_SID, { signal: controller.signal }));
  assert.notEqual(result, NO_ANSWER, LOST_BOUND);
  assert.equal(result, null);
  assert.equal(pidsOf("sqlite3").length, before);
});

test("with tools that answer, each async reader equals its sync twin", TEST_LIMIT, async () => {
  for (const tool of ["lsof", "ps", "sqlite3"]) setMode(tool, "answer");
  const codex = recovery.discoverCodexResume(codexSession, PID);
  assert.equal(codex?.session_id, CODEX_SID);
  assert.deepEqual(await recovery.discoverCodexResumeAsync(codexSession, PID), codex);
  const cursor = recovery.discoverCursorResume(cursorSession, PID);
  assert.equal(cursor?.session_id, CURSOR_SID);
  assert.deepEqual(await recovery.discoverCursorResumeAsync(cursorSession, PID), cursor);
  const claude = recovery.readTrustedClaudePidMap(PID, claudeSession);
  assert.equal(claude?.sessionId, CLAUDE_SID);
  assert.ok(Number.isFinite(claude.processStartedAt));
  assert.deepEqual(await recovery.readTrustedClaudePidMapAsync(PID, claudeSession), claude);
  const thread = recovery.readCodexThreadState(CODEX_SID);
  assert.equal(thread?.model, "gpt-fixture");
  assert.deepEqual(await recovery.readCodexThreadStateAsync(CODEX_SID), thread);
});

test("a cold WAL: both thread-state readers retry through the mode=rw URI and agree", TEST_LIMIT, async () => {
  setMode("sqlite3", "coldwal");
  const before = pidsOf("sqlite3").length;
  const sync = recovery.readCodexThreadState(CODEX_SID);
  const async = await recovery.readCodexThreadStateAsync(CODEX_SID);
  assert.equal(sync?.id, CODEX_SID);
  assert.deepEqual(async, sync);
  assert.equal(pidsOf("sqlite3").length - before, 4, "a -readonly open and its retry, each");
});
