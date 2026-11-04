// Hooks-first agent state (phase 4 increment 4.26): each adapter's two readers
// over the fixture tables (test/fixtures/agent-state-fixtures.mjs), the screen
// reader's faithfulness to the lib calls runAgentScreenSample made inline, the
// resolver in all three modes (and agent-activity.js keeping review terminals
// out of each), the shadow's hooks state, the hook record, the structured
// verdict, the shadow's episode clock, the shadow store (agent-adapter-state.js)
// and its read-only report (scripts/agent-state-shadow-report.mjs). Fictional
// runs and ids throughout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as lib from "../../agent-activity-lib.js";
import { ADAPTERS, AGENT_KINDS } from "../../agent-adapters.js";
import {
  SHADOW_ADAPTERS, SHADOW_KEY_RE, SHADOW_MAX_EXAMPLES, SHADOW_MAX_KEYS, SHADOW_STATES,
  createAgentStateShadowStore, parseShadowKey, shadowKey, summarizeShadow, validateShadowFile,
} from "../../agent-adapter-state.js";
import { writeAtomicJson } from "../../atomic-json.js";
import { DEFER_DONE_MODES, KINDS, SCREEN, SCREEN_ONLY_VERDICTS, STRUCTURED, TURN_START_HOOK } from "../fixtures/agent-state-fixtures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPORT = path.join(ROOT, "scripts", "agent-state-shadow-report.mjs");
const FOOTER_ROWS = 12;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-agent-state-test-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// config.js (agent-activity.js imports it) reads these at evaluation: a temp
// state dir and no env file, so a checkout's .env.local never reaches this test.
process.env.REPORT_VIEWER_STATE_DIR = path.join(tmp, "state");
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");
const { createAgentActivity } = await import("../../agent-activity.js");
const { SCREEN_STATE_ENABLED } = await import("../../terminal-screen.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(pred, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(5);
  return pred();
}
let dirSeq = 0;
function freshDir(label) {
  dirSeq += 1;
  const dir = path.join(tmp, `${label}-${dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function recorder() {
  const lines = [];
  return {
    lines,
    log: { log: (...args) => lines.push(`log ${args.join(" ")}`), warn: (...args) => lines.push(`warn ${args.join(" ")}`) },
  };
}
const T0 = Date.parse("2026-03-02T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const entry = (n, firstMs, lastMs, extra = {}) => ({
  n, first: iso(firstMs), last: iso(lastMs), examples: [iso(lastMs)], fromHooks: 0, ...extra,
});

// ---------------------------------------------------------------- the readers

test("G1: structuredState gives each kind's fixture verdicts", () => {
  assert.deepEqual([...KINDS], [...AGENT_KINDS]);
  for (const kind of KINDS) {
    assert.ok(STRUCTURED[kind].length >= 20, `${kind}: a full table`);
    for (const row of STRUCTURED[kind]) {
      assert.deepEqual(ADAPTERS[kind].structuredState(row.session), row.want, `${kind}: ${row.name}`);
      assert.deepEqual(lib.structuredStateFor(ADAPTERS[kind].stateRules, row.session), row.want, `${kind}: ${row.name} (lib)`);
    }
    assert.deepEqual([...ADAPTERS[kind].stateRules.deferDoneModes], [...DEFER_DONE_MODES[kind]], `${kind}: defer modes`);
    assert.equal(ADAPTERS[kind].stateRules.turnStartHook, TURN_START_HOOK[kind], `${kind}: turn-start hook`);
  }
});

test("G1: screenState gives each kind's fixture samples", () => {
  for (const kind of KINDS) {
    for (const row of SCREEN[kind]) {
      const got = ADAPTERS[kind].screenState(row.view, { previousRows: row.previousRows, footerRows: FOOTER_ROWS });
      const label = `${kind}: ${row.name}`;
      assert.equal(got.source, "screen", label);
      assert.deepEqual(
        { verdict: got.verdict, state: got.state, confidence: got.confidence, screenOnly: got.screenOnly,
          turnStartScreenOnly: got.turnStartScreenOnly },
        { verdict: row.want.verdict, state: row.want.state, confidence: row.want.confidence, screenOnly: row.want.screenOnly,
          turnStartScreenOnly: row.want.turnStartScreenOnly },
        label,
      );
      const set = Object.entries(got.evidence).filter(([name, value]) => name !== "apiErrorStop" && value).map(([name]) => name);
      assert.deepEqual(set.sort(), [...row.evidence].sort(), `${label}: evidence`);
      assert.deepEqual(got.evidence.apiErrorStop, row.apiErrorStop, `${label}: apiErrorStop`);
      assert.equal(got.workflowRows === null, row.midFrame, `${label}: workflowRows null exactly mid-frame`);
      assert.equal(got.workflowHoldEnded, row.holdEnded, `${label}: hold end`);
    }
  }
  // Every evidence branch and both mid-frame shapes have a row.
  const rows = SCREEN.claude;
  for (const name of ["inputChrome", "pendingDialog", "parked", "workflowAdvanced"]) {
    assert.ok(rows.some((row) => row.evidence.includes(name)), `a row sets ${name}`);
  }
  assert.ok(rows.some((row) => row.apiErrorStop) && rows.some((row) => row.holdEnded) && rows.filter((row) => row.midFrame).length >= 2);
});

test("readAgentScreen makes exactly the lib calls runAgentScreenSample made (faithfulness)", () => {
  const views = SCREEN.claude;
  for (const rules of [...KINDS.map((kind) => ADAPTERS[kind].stateRules), null]) {
    for (const row of views) {
      const { view, previousRows } = row;
      const got = lib.readAgentScreen(view, { previousRows, footerRows: FOOTER_ROWS }, rules);
      const footer = lib.agentViewFooterLines(view, FOOTER_ROWS).join("\n");
      const mid = lib.agentViewMidFrame(view);
      const rows = mid ? null : lib.claudeWorkflowRows(view.lines);
      const verdict = lib.classifyAgentFooter(footer);
      const label = `${row.name} (${rules ? "rules" : "no rules"})`;
      assert.equal(got.verdict, verdict, label);
      assert.equal(got.state, lib.SCREEN_VERDICT_STATE[verdict], label);
      assert.deepEqual(got.evidence, {
        inputChrome: lib.agentFooterHasInputChrome(view.lines.join("\n"), { footerRows: FOOTER_ROWS }),
        pendingDialog: lib.agentFooterShowsPendingDialog(footer),
        parked: lib.agentFooterParked(footer),
        workflowAdvanced: mid ? false : lib.claudeWorkflowRowsAdvanced(previousRows, rows),
        apiErrorStop: mid || !rules?.apiErrorStop ? null : lib.claudeFooterApiErrorStop(view.lines),
      }, label);
      assert.deepEqual(got.workflowRows, rows, `${label}: rows`);
      const screenOnly = Boolean(rules?.screenOnly.includes(verdict) || (rules?.mcpStartupRow && lib.agentFooterShowsMcpStartup(footer)));
      assert.equal(got.screenOnly, screenOnly, label);
      assert.equal(got.confidence, screenOnly ? "low" : "medium", label);
      // No rules (a kind with no adapter): no per-kind rule applies, this one included.
      assert.equal(got.turnStartScreenOnly, rules?.turnStartHook === false && (verdict === "busy" || verdict === "background"), label);
    }
  }
  // A view with no lines (or none at all) reads as an empty screen, never a throw.
  for (const view of [null, undefined, {}, { lines: "not rows" }]) {
    const got = lib.readAgentScreen(view, {}, ADAPTERS.claude.stateRules);
    assert.equal(got.verdict, "unknown");
    assert.deepEqual(got.workflowRows, []);
  }
});

test("agentFooterShowsMcpStartup and SCREEN_VERDICT_STATE", () => {
  assert.equal(lib.agentFooterShowsMcpStartup("• Starting MCP servers (2/6): fixture-a (0s • esc to interrupt)"), true);
  assert.equal(lib.agentFooterShowsMcpStartup("› Ask Codex to do anything\n• Starting MCP servers (1/2)"), true);
  for (const text of ["", null, undefined, "starting mcp servers", "› Ask Codex to do anything", "Started MCP servers"]) {
    assert.equal(lib.agentFooterShowsMcpStartup(text), false, String(text));
  }
  assert.ok(Object.isFrozen(lib.SCREEN_VERDICT_STATE));
  assert.deepEqual({ ...lib.SCREEN_VERDICT_STATE }, {
    busy: "running", background: "running", waiting: "waiting", interrupted: "idle", idle: "idle", unknown: null,
  });
  assert.deepEqual(SCREEN_ONLY_VERDICTS.codex, ADAPTERS.codex.stateRules.screenOnly);
});

// ---------------------------------------------------------------- the resolver

// The design's rules, restated here as the oracle (final design sections 1-2).
const VERDICT_STATE = { busy: "running", background: "running", waiting: "waiting", interrupted: "idle", idle: "idle", unknown: null };
function oraclePromptGone(structured, screen) {
  const state = VERDICT_STATE[screen?.verdict] ?? null;
  return structured?.state === "waiting" && structured.origin === "prompt" && state !== null && state !== "waiting";
}
// A running screen of a kind whose turn starts no hook reports (Codex, Cursor:
// turnStartScreenOnly) over a Stop's verdict (settled, or a question's wait):
// a turn of its own.
function oracleTurnStart(structured, screen) {
  return Boolean(screen?.turnStartScreenOnly) && VERDICT_STATE[screen.verdict] === "running" &&
    ["finished", "idle", "waiting"].includes(structured?.state);
}
function oracleScreenWins(structured, screen) {
  if (!screen) return false;
  const e = screen.evidence || {};
  return Boolean(screen.screenOnly || e.workflowAdvanced || e.parked || e.apiErrorStop || oraclePromptGone(structured, screen) ||
    oracleTurnStart(structured, screen));
}
function oracleContradicts(state, verdict) {
  const screenState = VERDICT_STATE[verdict] ?? null;
  if (screenState === null) return false;
  if (screenState === "idle") return state === "running" || state === "waiting";
  return screenState !== state;
}
function oracleResolve(structured, screen, mode) {
  const verdict = screen?.verdict ?? "unknown";
  if ((mode !== "shadow" && mode !== "hooks") || !structured || !screen) {
    return { verdict, masked: false, source: "screen", confidence: screen?.confidence ?? null };
  }
  const masked = !oracleScreenWins(structured, screen) && oracleContradicts(structured.state, verdict);
  return {
    verdict: mode === "hooks" && masked ? "unknown" : verdict,
    masked,
    source: masked ? "hook" : "screen",
    confidence: masked ? "high" : oraclePromptGone(structured, screen) ? "low" : screen.confidence,
  };
}
const STRUCTURED_VARIANTS = [
  null,
  ...[["running", "submit"], ["running", "automatic"], ["running", "work"], ["waiting", "prompt"], ["waiting", "message"],
    ["finished", "stop"], ["finished", "stop-failure"], ["idle", "aborted"]]
    .map(([state, origin]) => ({ state, origin, source: "hook", confidence: "high", at: T0 })),
];
const FLAGS = ["screenOnly", "workflowAdvanced", "parked", "apiErrorStop", "turnStartScreenOnly"];
function screenVariants() {
  const out = [null];
  for (const verdict of Object.keys(VERDICT_STATE)) {
    for (let bits = 0; bits < 2 ** FLAGS.length; bits += 1) {
      const on = (flag) => Boolean(bits & (1 << FLAGS.indexOf(flag)));
      out.push({
        verdict, state: VERDICT_STATE[verdict], source: "screen", screenOnly: on("screenOnly"),
        // Set on every verdict here (a reader sets it only on a running one),
        // so the resolver's own state check is exercised too.
        turnStartScreenOnly: on("turnStartScreenOnly"),
        confidence: on("screenOnly") ? "low" : "medium",
        evidence: {
          inputChrome: true, pendingDialog: false, parked: on("parked"), workflowAdvanced: on("workflowAdvanced"),
          apiErrorStop: on("apiErrorStop") ? { message: "API Error: fixture" } : null,
        },
      });
    }
  }
  return out;
}

test("resolveAgentState over structured x verdict x evidence, in legacy, shadow and hooks", () => {
  const screens = screenVariants();
  let masked = 0;
  for (const structured of STRUCTURED_VARIANTS) {
    for (const screen of screens) {
      for (const mode of ["legacy", "shadow", "hooks", "bogus"]) {
        const want = oracleResolve(structured, screen, mode);
        assert.deepEqual(lib.resolveAgentState(structured, screen, mode), want,
          `${mode}: ${JSON.stringify(structured && [structured.state, structured.origin])} ${screen?.verdict} ${JSON.stringify(screen?.evidence)} ${screen?.screenOnly}`);
        if (mode === "hooks" && want.masked) masked += 1;
      }
      // Legacy passes the screen verdict through; shadow too, with masked
      // computed; hooks swaps it for "unknown" exactly when masked.
      const shadow = lib.resolveAgentState(structured, screen, "shadow");
      const hooks = lib.resolveAgentState(structured, screen, "hooks");
      assert.equal(lib.resolveAgentState(structured, screen, "legacy").masked, false);
      assert.equal(shadow.verdict, screen?.verdict ?? "unknown");
      assert.equal(hooks.masked, shadow.masked);
      assert.equal(hooks.verdict, shadow.masked ? "unknown" : shadow.verdict);
    }
  }
  assert.ok(masked > 20, "the table masks something");
  // The default mode is legacy.
  const stop = STRUCTURED_VARIANTS[6];
  const busy = screens.find((s) => s?.verdict === "busy" && !s.screenOnly && !s.evidence.parked && !s.evidence.workflowAdvanced && !s.evidence.apiErrorStop);
  assert.deepEqual(lib.resolveAgentState(stop, busy), { verdict: "busy", masked: false, source: "screen", confidence: "medium" });
});

test("resolveAgentState on the readers' own samples: the cases 4.26 names", () => {
  const sample = (kind, name, previousRows = null) => {
    const row = SCREEN[kind].find((r) => r.name === name);
    return ADAPTERS[kind].screenState(row.view, { previousRows: previousRows ?? row.previousRows, footerRows: FOOTER_ROWS });
  };
  const hook = (state, origin) => ({ state, origin, source: "hook", confidence: "high", at: T0 });
  // A busy repaint after a Stop: masked (hooks: no transition).
  assert.deepEqual(lib.resolveAgentState(hook("finished", "stop"), sample("claude", "a spinner over the input box"), "hooks"),
    { verdict: "unknown", masked: true, source: "hook", confidence: "high" });
  // A Claude dialog while a submit holds running: masked; the same Codex
  // approval (screen-only) never is, at low confidence.
  assert.equal(lib.resolveAgentState(hook("running", "submit"), sample("claude", "a permission dialog"), "hooks").verdict, "unknown");
  assert.deepEqual(lib.resolveAgentState(hook("running", "submit"), sample("codex", "a permission dialog"), "hooks"),
    { verdict: "waiting", masked: false, source: "screen", confidence: "low" });
  // A dialog answered on screen (prompt-gone): the screen's, low confidence.
  assert.deepEqual(lib.resolveAgentState(hook("waiting", "prompt"), sample("claude", "the input box"), "hooks"),
    { verdict: "idle", masked: false, source: "screen", confidence: "low" });
  // A question's wait ("message") is held against the input box.
  assert.equal(lib.resolveAgentState(hook("waiting", "message"), sample("claude", "the input box"), "hooks").masked, true);
  // An interrupt, moving workflow rows, a parked root and an API-error stop
  // always win over a structured verdict.
  for (const [kind, name, structured] of [
    ["claude", "the user's abort under the input box", hook("running", "submit")],
    ["claude", "workflow rows that moved", hook("finished", "stop")],
    ["claude", "a root parked on its workflow", hook("finished", "stop")],
    ["claude", "an API error that ended the turn", hook("running", "work")],
    ["codex", "the MCP startup row", hook("finished", "stop")],
  ]) {
    assert.equal(lib.resolveAgentState(structured, sample(kind, name), "hooks").masked, false, `${kind}: ${name}`);
  }
  // The same API-error frame for Codex (no apiErrorStop rule) is masked.
  assert.equal(lib.resolveAgentState(hook("running", "work"), sample("codex", "an API error that ended the turn"), "hooks").masked, true);
  // A busy screen over a Stop: Claude's UserPromptSubmit reports every turn
  // start, so it is a late repaint (masked); Codex and Cursor report none, so
  // it is a turn of theirs (a queued prompt, an auto-turn), never masked, over
  // a Stop's verdict (settled or a question); over a running one it is masked
  // for no kind (busy agrees with running).
  for (const kind of KINDS) {
    for (const structured of [hook("finished", "stop"), hook("idle", "aborted"), hook("waiting", "message")]) {
      assert.equal(lib.resolveAgentState(structured, sample(kind, "a spinner over the input box"), "hooks").masked, kind === "claude",
        `${kind}: busy over ${structured.state}`);
    }
    assert.equal(lib.resolveAgentState(hook("running", "submit"), sample(kind, "a spinner over the input box"), "hooks").masked, false,
      `${kind}: busy over running`);
  }
  assert.deepEqual(lib.shadowHooksState("running", hook("finished", "stop"), sample("codex", "a spinner over the input box")),
    { hooksState: "running", fromHooks: false });
  // "unknown" never contradicts.
  assert.equal(lib.resolveAgentState(hook("running", "submit"), sample("claude", "an empty viewport"), "hooks").masked, false);
});

test("shadowHooksState: the hooks-first state beside the legacy one", () => {
  const settled = (state) => state === "finished" || state === "idle";
  const oracle = (legacyState, structured, screen) => {
    if (!structured || !SHADOW_STATES.includes(structured.state) || oracleScreenWins(structured, screen)) {
      return { hooksState: legacyState, fromHooks: false };
    }
    return { hooksState: settled(structured.state) && settled(legacyState) ? legacyState : structured.state, fromHooks: true };
  };
  const screens = screenVariants();
  for (const legacyState of SHADOW_STATES) {
    for (const structured of [...STRUCTURED_VARIANTS, { state: "paused", origin: "stop", at: T0 }]) {
      for (const screen of screens) {
        assert.deepEqual(lib.shadowHooksState(legacyState, structured, screen), oracle(legacyState, structured, screen),
          `${legacyState} ${JSON.stringify(structured && [structured.state, structured.origin])} ${screen?.verdict}`);
      }
    }
  }
  const hook = (state, origin) => ({ state, origin, source: "hook", confidence: "high", at: T0 });
  const dialog = { verdict: "waiting", screenOnly: false, evidence: {} };
  // The key 4.27 watches: a Claude dialog with no Notification while a submit holds running.
  assert.deepEqual(lib.shadowHooksState("waiting", hook("running", "submit"), dialog), { hooksState: "running", fromHooks: true });
  // A Codex approval (screen-only): the screen's, so it agrees.
  assert.deepEqual(lib.shadowHooksState("waiting", hook("running", "submit"), { ...dialog, screenOnly: true }), { hooksState: "waiting", fromHooks: false });
  // A Stop while legacy still runs; a settled legacy keeps its own settled state.
  assert.deepEqual(lib.shadowHooksState("running", hook("finished", "stop"), null), { hooksState: "finished", fromHooks: true });
  assert.deepEqual(lib.shadowHooksState("idle", hook("finished", "stop"), null), { hooksState: "idle", fromHooks: true });
  assert.deepEqual(lib.shadowHooksState("finished", hook("idle", "aborted"), null), { hooksState: "finished", fromHooks: true });
  assert.deepEqual(lib.shadowHooksState("running", null, dialog), { hooksState: "running", fromHooks: false });
});

test("agentHookRecord: the record each /signal outcome leaves", () => {
  const table = [
    [["claude-submit", { accepted: true }], { state: "running", origin: "submit" }],
    [["cursor-submit", { accepted: true }], { state: "running", origin: "submit" }],
    [["claude-submit", { automatic: true }], { state: "running", origin: "automatic" }],
    [["claude-submit", {}], null],
    [["cursor-submit", { automatic: true }], null],
    [["cursor-submit", {}], null],
    [["cursor-stop", { aborted: true }], { state: "idle", origin: "aborted" }],
    [["cursor-stop", {}], null],
    [["waiting", { waitOrigin: "prompt" }], { state: "waiting", origin: "prompt" }],
    [["waiting", { waitOrigin: "message" }], { state: "waiting", origin: "message" }],
    [["waiting", {}], { state: "waiting", origin: "message" }],
    [["waiting", { waitOrigin: "dialog" }], { state: "waiting", origin: "message" }],
    [["running", { waitOrigin: "message" }], { state: "running", origin: "work" }],
    [["done", { waitOrigin: "message" }], { state: "finished", origin: "stop" }],
    [["done", { stopFailure: true }], { state: "finished", origin: "stop-failure" }],
    [["claude-stop-failure", {}], { state: "finished", origin: "stop-failure" }],
    [["claude-session-start", {}], null],
    [["codex-session-start", {}], null],
    [["cursor-session-start", {}], null],
    [["resume-exited", {}], null],
    [["stop", {}], null],
    [[undefined, undefined], null],
  ];
  for (const [[type, options], want] of table) {
    assert.deepEqual(lib.agentHookRecord(type, options), want, `${type} ${JSON.stringify(options)}`);
  }
  assert.deepEqual(lib.agentHookRecord("done"), { state: "finished", origin: "stop" });
});

test("structuredStateFor: null rules defer nothing; a missing session is no verdict", () => {
  const run = { kind: "claude" };
  const hook = { state: "finished", origin: "stop", at: T0, aiSession: run };
  assert.equal(lib.structuredStateFor(null, null), null);
  assert.equal(lib.structuredStateFor(null, undefined), null);
  assert.deepEqual(lib.structuredStateFor(null, { aiSession: run, agentHook: hook, aiPendingDoneMode: "stale-background" }),
    { state: "finished", source: "hook", confidence: "high", at: T0, origin: "stop" });
  // A newer viewer Enter of this lifecycle voids a record of the same
  // generation (the record matches it, so only the Enter decides).
  const atOne = { ...hook, generation: 1 };
  assert.equal(lib.structuredStateFor(null, { aiSession: run, agentHook: atOne, agentLifecycleGeneration: 1 })?.state, "finished");
  assert.equal(lib.structuredStateFor(null, { aiSession: run, agentHook: atOne, agentLifecycleGeneration: 1,
    aiSubmitEnters: [null, { at: T0 + 1, generation: 1 }] }), null);
  // The lifecycle generation: a record from generation G is the previous
  // conversation's once an in-TUI switch moved the session to G+1 (same run).
  const atG = { ...hook, generation: 4 };
  assert.deepEqual(lib.structuredStateFor(null, { aiSession: run, agentHook: atG, agentLifecycleGeneration: 4 }),
    { state: "finished", source: "hook", confidence: "high", at: T0, origin: "stop" });
  assert.equal(lib.structuredStateFor(null, { aiSession: run, agentHook: atG, agentLifecycleGeneration: 5 }), null);
  assert.equal(lib.structuredStateFor(null, { aiSession: run, agentHook: atG }), null, "a session with no generation");
  assert.equal(lib.structuredStateFor(null, { aiSession: run, agentHook: hook, agentLifecycleGeneration: 4 }), null, "a record with none");
});

// ------------------------------------- agent-activity.js: modes and Reviews

function activityRig(stateMode, extra = {}) {
  const terminals = new Map();
  const reviews = new Set();
  const store = createAgentStateShadowStore({ file: null, recording: stateMode === "shadow" });
  const noop = () => {};
  const activity = createAgentActivity({
    registry: { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] },
    host: {
      sessionSocketPath: () => path.join(tmp, "none.sock"), broadcastTerminalMessage: noop,
      normalizeTerminalOutput: (d) => d, waitForAgentBootReconcile: async () => {},
    },
    recovery: {},
    doneConfirmation: {
      clearPendingAgentDone: (s) => { s.aiPendingDone = null; s.aiPendingDoneMode = null; },
      commitPendingAgentDone: noop, rearmStaleBackgroundFallback: noop, rearmCursorTurnSettle: noop,
      resumePersistedAgentDoneConfirmation: noop,
    },
    constants: {
      AI_SIGNAL_FENCE_MS: 50, AI_FINISH_QUIET_MS: 60_000, AI_FINISH_FALLBACK_MS: 120_000,
      AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0, SCREEN_FOOTER_ROWS: FOOTER_ROWS, SCREEN_SAMPLE_THROTTLE_MS: 5,
      HOT_LANE_FLOOR_MAX_AGE_MS: 900_000, AI_HISTORY_RECALL_MS: 1000,
    },
    isShuttingDown: () => true,
    taskStore: null,
    notificationStore: null,
    workspaceStore: null,
    isReviewTerminal: (s) => reviews.has(s.id),
    sleepInhibitor: { mode: "off" },
    stateMode,
    shadowStore: store,
    shadowGraceMs: 30,
    ...extra,
  });
  let seq = 0;
  const busy = SCREEN.claude.find((row) => row.name === "a spinner over the input box").view;
  function session(kind, { review = false, state = "finished" } = {}) {
    seq += 1;
    const s = {
      id: `term-fixture-${seq}`, cwd: tmp, activity: { state }, aiSession: { command: kind, kind },
      agentLifecycleGeneration: 1, agentBoundGeneration: 1, agentBoundSessionId: "0a1b2c3d-0000-4000-8000-00000000000a",
      reads: 0,
    };
    s.screen = { broken: false, disposed: false, readViewport: async () => { s.reads += 1; return busy; } };
    terminals.set(s.id, s);
    if (review) reviews.add(s.id);
    return s;
  }
  async function sampleBusy(s) {
    const before = s.reads;
    activity.observeAgentActivity(s, "\x1b[0m");
    assert.ok(await until(() => s.reads > before && !s.screenSampling && !s.screenSampleTimer), "the sample ran");
  }
  function dispose() {
    for (const s of terminals.values()) {
      activity.clearAiFinishTimer(s);
      if (s.agentShadow?.timer) clearTimeout(s.agentShadow.timer);
    }
  }
  return { activity, store, session, sampleBusy, dispose };
}

test("agent-activity.js: a review terminal stays out of every mode; the others follow theirs", async () => {
  for (const mode of ["legacy", "shadow", "hooks"]) {
    const rig = activityRig(mode);
    try {
      const plain = rig.session("claude");
      const review = rig.session("claude", { review: true });
      const cursor = rig.session("cursor");
      const codex = rig.session("codex");
      const stop = lib.agentHookRecord("done");
      // The hook record: kept outside legacy, never for a review terminal.
      assert.equal(rig.activity.noteAgentHook(plain, stop, Date.now()), mode !== "legacy", mode);
      assert.equal(rig.activity.noteAgentHook(review, stop, Date.now()), false, mode);
      assert.equal(rig.activity.noteAgentHook(cursor, stop, Date.now()), mode !== "legacy", mode);
      assert.equal(rig.activity.noteAgentHook(codex, stop, Date.now()), mode !== "legacy", mode);
      assert.equal(review.agentHook, undefined, mode);
      assert.equal(plain.agentHook === undefined, mode === "legacy", mode);
      // The record carries the lifecycle generation it was made in.
      if (mode !== "legacy") assert.equal(plain.agentHook.generation, plain.agentLifecycleGeneration, mode);
      // An older record never replaces a newer one of the same run.
      if (mode !== "legacy") {
        assert.equal(rig.activity.noteAgentHook(plain, lib.agentHookRecord("running"), plain.agentHook.at - 1), false);
        assert.equal(plain.agentHook.state, "finished");
      }
      // The done confirmation's busy veto: skipped only in hooks mode, only
      // for Claude (Cursor's auto-turns and Codex's queued prompts fire no
      // hook), never on a parked read or for a review terminal.
      for (const verdict of ["busy", "background"]) {
        assert.equal(rig.activity.hooksMasksDoneVerdict(plain, verdict), mode === "hooks", `${mode} ${verdict}`);
        assert.equal(rig.activity.hooksMasksDoneVerdict(plain, verdict, { parked: false }), mode === "hooks", `${mode} ${verdict}`);
        assert.equal(rig.activity.hooksMasksDoneVerdict(plain, verdict, { parked: true }), false, `${mode} ${verdict} parked`);
        assert.equal(rig.activity.hooksMasksDoneVerdict(review, verdict), false, mode);
        assert.equal(rig.activity.hooksMasksDoneVerdict(cursor, verdict), false, mode);
        assert.equal(rig.activity.hooksMasksDoneVerdict(codex, verdict), false, mode);
      }
      assert.equal(rig.activity.hooksMasksDoneVerdict(plain, "idle"), false, mode);
      // A refused root UserPromptSubmit the agent made itself, any mode.
      const body = { hook_event_name: "UserPromptSubmit", session_id: "0A1B2C3D-0000-4000-8000-00000000000A", prompt: "summarize the fixture" };
      assert.equal(rig.activity.isClaudeAutomaticSubmit(plain, body), true, mode);
      assert.equal(rig.activity.isClaudeAutomaticSubmit(review, body), false, mode);
      assert.equal(rig.activity.isClaudeAutomaticSubmit(plain, { ...body, agent_id: "fixture-agent" }), false, mode);
      assert.equal(rig.activity.isClaudeAutomaticSubmit(plain, { ...body, session_id: "0a1b2c3d-0000-4000-8000-00000000000b" }), false, mode);
      assert.equal(rig.activity.isClaudeAutomaticSubmit(plain, { ...body, hook_event_name: "Stop" }), false, mode);
      assert.equal(rig.activity.isClaudeAutomaticSubmit(cursor, body), false, mode);
      // The screen sample: a busy repaint over a Stop's record is masked only
      // in hooks mode, and never for a review terminal.
      if (SCREEN_STATE_ENABLED) {
        await rig.sampleBusy(plain);
        await rig.sampleBusy(review);
        await rig.sampleBusy(codex);
        assert.equal(plain.activity.state, mode === "hooks" ? "finished" : "running", `${mode}: plain`);
        assert.equal(review.activity.state, "running", `${mode}: review`);
        // Codex reports no turn start: its busy screen over a Stop is a turn
        // of its own (a queued prompt), never masked.
        assert.equal(codex.activity.state, "running", `${mode}: codex`);
      }
      await sleep(0);
      // The shadow: episodes for the plain terminal in shadow mode only, none
      // for the review terminal in any mode.
      assert.equal(review.agentShadow ?? null, null, mode);
      assert.equal(Boolean(plain.agentShadow), mode === "shadow", mode);
      const snapshot = rig.store.snapshot();
      if (mode !== "shadow") assert.deepEqual(snapshot.counts, {}, mode);
    } finally {
      rig.dispose();
    }
  }
});

test("agent-activity.js isCursorAbortedRootStop: an aborted stop's record needs the route's provenance, and never throws", () => {
  const rig = activityRig("shadow");
  const warnings = [];
  const realWarn = console.warn;
  try {
    const cursor = rig.session("cursor");
    const review = rig.session("cursor", { review: true });
    const bound = "0a1b2c3d-0000-4000-8000-00000000000a";
    const other = "0a1b2c3d-0000-4000-8000-00000000000b";
    const body = { hook_event_name: "stop", status: "aborted", conversation_id: bound.toUpperCase() };
    const check = (session, payload, options) => rig.activity.isCursorAbortedRootStop(session, payload, options);
    // Bound in this lifecycle: only that conversation (session_id or conversation_id, any case).
    assert.equal(check(cursor, body), true);
    assert.equal(check(cursor, { hook_event_name: "Stop", status: "ABORTED", session_id: bound }), true);
    assert.equal(check(cursor, { ...body, conversation_id: other }), false, "another conversation (a nested run)");
    assert.equal(check(cursor, { ...body, conversation_id: undefined }), false, "no conversation while one is bound");
    // Only a root stop the user aborted.
    for (const payload of [{ ...body, status: "completed" }, { ...body, status: undefined }, { ...body, agent_id: "fixture-agent" },
      { ...body, is_background_agent: true }, { ...body, hook_event_name: "beforeSubmitPrompt" }, null, undefined]) {
      assert.equal(check(cursor, payload), false, JSON.stringify(payload));
    }
    assert.equal(check(review, body), false, "a review terminal");
    // The current invocation's token, once the session has one.
    cursor.agentInvocationToken = "rv_fixture-current";
    assert.equal(check(cursor, body, { invocationToken: "rv_fixture-current" }), true);
    assert.equal(check(cursor, body), false, "no invocation");
    assert.equal(check(cursor, body, { invocationToken: "rv_fixture-nested" }), false, "another invocation");
    // Nothing bound in this lifecycle (a bind of an older one is stale): any conversation of the invocation.
    cursor.agentBoundGeneration = 0;
    assert.equal(check(cursor, { ...body, conversation_id: other }, { invocationToken: "rv_fixture-current" }), true);
    // A status that cannot be read never throws into the /signal route: no record, one log line.
    console.warn = (...args) => warnings.push(args.join(" "));
    const hostile = { ...body, status: { toString: null, valueOf: null } };
    assert.equal(check(cursor, hostile, { invocationToken: "rv_fixture-current" }), false);
    assert.equal(check(cursor, hostile, { invocationToken: "rv_fixture-current" }), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], / WARN \[agent-state\] shadow error: /);
  } finally {
    console.warn = realWarn;
    rig.dispose();
  }
});

test("agent-activity.js: an episode's length is measured on the loop clock, never the wall clock", async () => {
  // shadowMonoNow is the injectable monotonic clock (performance.now() live);
  // a long grace keeps the episode's own timer out of the way.
  let mono = 1_000;
  const rig = activityRig("shadow", { shadowGraceMs: 5_000, shadowMonoNow: () => mono });
  const realNow = Date.now;
  const settle = (s) => rig.activity.setTerminalActivity(s, "finished", { command: "claude", kind: "claude", source: "signal" });
  const disagree = async (s) => {
    assert.equal(rig.activity.noteAgentHook(s, lib.agentHookRecord("done"), realNow()), true);
    await sleep(0);
    assert.deepEqual([s.agentShadow?.key, s.agentShadow?.recorded], ["claude|running|finished", false]);
  };
  const key = "claude|running|finished";
  try {
    // The wall clock steps 60 s inside a short disagreement (a wake from sleep,
    // an NTP step) while the loop clock does not: it ended inside the grace.
    const jumped = rig.session("claude", { state: "running" });
    await disagree(jumped);
    const wall = realNow() + 60_000;
    Date.now = () => wall;
    // The same key evaluated again (another hook's record): not past the grace.
    assert.equal(rig.activity.noteAgentHook(jumped, lib.agentHookRecord("done"), wall), true);
    await sleep(0);
    assert.equal(jumped.agentShadow?.recorded, false, "the same key after a wall-clock jump is still inside the grace");
    settle(jumped);
    Date.now = realNow;
    let snap = rig.store.snapshot();
    assert.equal(snap.transient[key], 1, "a wall-clock jump inside the disagreement leaves it transient");
    assert.equal(snap.counts[key], undefined);
    // The loop clock past the grace with the wall clock still (a late timer):
    // the end counts it.
    const late = rig.session("claude", { state: "running" });
    await disagree(late);
    mono += 5_000;
    settle(late);
    snap = rig.store.snapshot();
    assert.equal(snap.counts[key]?.n, 1, "past the grace on the loop clock: counted at its end");
    assert.equal(snap.transient[key], 1);
    // ... and so does the same key evaluated again (seam C's microtask).
    const held = rig.session("claude", { state: "running" });
    await disagree(held);
    mono += 5_000;
    assert.equal(rig.activity.noteAgentHook(held, lib.agentHookRecord("done"), realNow()), true);
    await sleep(0);
    assert.equal(held.agentShadow?.recorded, true, "the same key past the grace on the loop clock is counted");
    assert.equal(rig.store.snapshot().counts[key]?.n, 2);
  } finally {
    Date.now = realNow;
    rig.dispose();
  }
});

// ---------------------------------------------------------------- the store

test("SHADOW_ADAPTERS is AGENT_KINDS; keys come from a closed vocabulary", () => {
  assert.deepEqual([...SHADOW_ADAPTERS], [...AGENT_KINDS]);
  assert.deepEqual([...SHADOW_STATES], ["idle", "running", "waiting", "finished"]);
  assert.ok(Object.isFrozen(SHADOW_ADAPTERS) && Object.isFrozen(SHADOW_STATES));
  assert.equal(shadowKey("claude", "waiting", "running"), "claude|waiting|running");
  for (const args of [["gemini", "idle", "idle"], ["claude", "busy", "idle"], ["claude", "idle", "unknown"], ["Claude", "idle", "idle"], []]) {
    assert.equal(shadowKey(...args), null, JSON.stringify(args));
  }
  assert.deepEqual(parseShadowKey("codex|running|finished"),
    { adapter: "codex", legacyState: "running", hooksState: "finished", agree: false, known: true });
  assert.deepEqual(parseShadowKey("fixture-cli|idle|paused"),
    { adapter: "fixture-cli", legacyState: "idle", hooksState: "paused", agree: false, known: false });
  for (const key of ["claude|idle", "claude|idle|idle@hook", "Claude|idle|idle", "claude|idle|idle|x", "", null, 7]) {
    assert.equal(parseShadowKey(key), null, String(key));
  }
  // The vocabulary is 3 x 4 x 4 keys, all well shaped, inside the cap.
  const all = SHADOW_ADAPTERS.flatMap((a) => SHADOW_STATES.flatMap((l) => SHADOW_STATES.map((h) => shadowKey(a, l, h))));
  assert.equal(new Set(all).size, 48);
  assert.ok(all.every((key) => SHADOW_KEY_RE.test(key)) && all.length <= SHADOW_MAX_KEYS);
});

test("validateShadowFile checks shapes, never vocabulary membership", () => {
  const good = {
    version: 1, since: iso(T0),
    counts: { "claude|waiting|running": entry(2, T0, T0 + 5_000, { fromHooks: 2 }), "fixture-cli|idle|paused": entry(1, T0, T0) },
    transient: { "codex|running|finished": 3 },
  };
  assert.equal(validateShadowFile(good), true);
  assert.equal(validateShadowFile({ counts: {} }), true);
  assert.equal(validateShadowFile({ since: null, counts: {}, transient: {} }), true);
  const bad = [
    null, [], "x", {}, { counts: [] },
    { since: "yesterday", counts: {} },
    { counts: { "Claude Running": entry(1, T0, T0) } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), n: 0 } } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), n: 1.5 } } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), first: "2026-03-02" } } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), examples: [iso(T0), iso(T0), iso(T0), iso(T0)] } } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), examples: ["not a time"] } } },
    { counts: { "claude|idle|idle": { ...entry(1, T0, T0), fromHooks: -1 } } },
    { counts: { "claude|idle|idle": "n=1" } },
    { counts: {}, transient: [] },
    { counts: {}, transient: { "claude|idle|busy!": 1 } },
    { counts: {}, transient: { "claude|idle|running": 0 } },
    { counts: Object.fromEntries(Array.from({ length: SHADOW_MAX_KEYS + 1 }, (_, i) => [`fixture-${i}|idle|idle`, entry(1, T0, T0)])) },
  ];
  for (const doc of bad) assert.equal(typeof validateShadowFile(doc), "string", JSON.stringify(doc)?.slice(0, 120));
});

test("summarizeShadow totals a document", () => {
  const doc = {
    version: 1, since: iso(T0),
    counts: {
      "claude|running|running": entry(5, T0, T0 + 9_000, { fromHooks: 4 }),
      "claude|waiting|running": entry(2, T0 + 1_000, T0 + 20_000, { fromHooks: 2 }),
      "codex|running|finished": entry(1, T0 + 2_000, T0 + 2_000),
      "broken key": entry(9, T0, T0 + 99_000),
    },
    transient: { "claude|waiting|running": 3, "codex|running|finished": 1 },
  };
  assert.deepEqual(summarizeShadow(doc), {
    keys: 3, episodes: 8, disagreeingKeys: 2, disagreeingEpisodes: 3, fromHooks: 6, transientKeys: 2, transientEpisodes: 4,
    since: iso(T0), newest: iso(T0 + 20_000),
  });
  assert.deepEqual(summarizeShadow(null), {
    keys: 0, episodes: 0, disagreeingKeys: 0, disagreeingEpisodes: 0, fromHooks: 0, transientKeys: 0, transientEpisodes: 0,
    since: null, newest: null,
  });
});

function storeIn(dir, options = {}) {
  const problems = [];
  const { lines, log } = recorder();
  const file = path.join(dir, "agent-state-shadow.json");
  const store = createAgentStateShadowStore({
    file, backupDir: path.join(dir, "backups"), onStateProblem: (problem) => problems.push(problem), log,
    saveDebounceMs: 60_000, ...options,
  });
  return { store, file, problems, lines };
}
const writeDoc = (file, doc) => fs.writeFileSync(file, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
const readDoc = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("store: a memory-only store (file null) touches no file", () => {
  const forbid = () => { throw new Error("no fs for a memory-only store"); };
  const store = createAgentStateShadowStore({ file: null, writeAtomicJson: forbid, createDebouncedSaver: forbid, now: () => T0 });
  assert.equal(store.load().status, "memory");
  assert.equal(store.record("claude|running|running", { at: T0 }), true);
  assert.equal(store.noteTransient("claude|running|finished"), true);
  assert.deepEqual(store.flush(), { ok: true });
  assert.deepEqual(store.stop(), { ok: true });
  assert.deepEqual(store.snapshot(), {
    version: 1, since: iso(T0), counts: { "claude|running|running": { n: 1, first: iso(T0), last: iso(T0), examples: [iso(T0)], fromHooks: 0 } },
    transient: { "claude|running|finished": 1 },
  });
  assert.deepEqual(store.stats(), {
    file: false, status: "memory", recording: true, readOnly: false, disabled: false, keys: 1, transientKeys: 1, pendingSave: false,
  });
});

test("store load: missing, ok, corrupt (quarantined, a card), version-less, newer (served, never written)", () => {
  // Missing: empty, and load writes nothing.
  {
    const { store, file, problems } = storeIn(freshDir("missing"));
    assert.equal(store.load().status, "missing");
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(problems, []);
  }
  // Current version: served as written.
  {
    const { store, file, problems } = storeIn(freshDir("ok"));
    const doc = { version: 1, since: iso(T0), counts: { "codex|idle|idle": entry(3, T0, T0 + 1_000) }, transient: { "codex|running|finished": 2 } };
    writeDoc(file, doc);
    assert.equal(store.load().status, "ok");
    assert.deepEqual(store.snapshot(), doc);
    assert.deepEqual(problems, []);
  }
  // Corrupt: not JSON, a bad shape, no version (minVersion 1) or not a file:
  // moved aside, one corrupt card, an empty store that still records.
  for (const [label, seed] of [
    ["not JSON", (file) => fs.writeFileSync(file, "{\"version\": 1, \"counts\": ")],
    ["a bad key", (file) => writeDoc(file, { version: 1, since: null, counts: { "Claude Running": entry(1, T0, T0) } })],
    ["no version", (file) => writeDoc(file, { since: null, counts: {} })],
    ["a directory", (file) => fs.mkdirSync(file)],
  ]) {
    const dir = freshDir("corrupt");
    const { store, file, problems } = storeIn(dir);
    seed(file);
    assert.equal(store.load().status, "quarantined", label);
    assert.equal(fs.existsSync(file), false, `${label}: moved aside`);
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("agent-state-shadow.json.corrupt-")).length, 1, label);
    assert.deepEqual(problems.map((p) => [p.code, p.name]), [["corrupt", "agent-state-shadow"]], label);
    assert.deepEqual(store.snapshot().counts, {}, label);
    assert.equal(store.record("claude|idle|idle", { at: T0 }), true, label);
  }
  // Newer: served read-only, counted in memory, the file never written.
  {
    const { store, file, problems } = storeIn(freshDir("newer"), { saveDebounceMs: 5 });
    writeDoc(file, { version: 2, since: iso(T0), counts: { "claude|idle|idle": entry(1, T0, T0) }, transient: {}, v2Field: { a: 1 } });
    const before = sha(file);
    const stat = fs.statSync(file);
    assert.equal(store.load().status, "newer");
    assert.equal(store.stats().readOnly, true);
    assert.deepEqual(problems.map((p) => [p.code, p.version, p.supported, p.mode]), [["newer", 2, 1, "readOnly"]]);
    assert.equal(store.record("claude|idle|idle", { at: T0 + 1_000 }), true);
    assert.equal(store.snapshot().counts["claude|idle|idle"].n, 2);
    assert.deepEqual(store.flush(), { ok: true });
    assert.equal(sha(file), before);
    assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  }
});

test("store load: a file over 1 MiB stays where it is and the store keeps memory only", () => {
  const { store, file, problems, lines } = storeIn(freshDir("big"));
  writeDoc(file, { version: 1, since: null, counts: {}, padding: "x".repeat(1024 * 1024) });
  const before = sha(file);
  const stats = store.load();
  assert.equal(stats.status, "disabled");
  assert.equal(stats.disabled, true);
  assert.ok(lines.some((line) => line.startsWith("warn ") && line.includes("over the 1 MiB read limit")));
  assert.deepEqual(problems, []);
  assert.equal(store.record("claude|idle|idle", { at: T0 }), true);
  assert.deepEqual(store.flush(), { ok: true });
  assert.equal(sha(file), before);
});

test("store: unknown top-level keys, unknown well-shaped keys and extra entry fields are written back", () => {
  const { store, file } = storeIn(freshDir("raw"));
  const doc = {
    version: 1, since: iso(T0),
    counts: {
      "claude|running|running": entry(1, T0, T0, { fromHooks: 1 }),
      "fixture-cli|busy|paused": entry(4, T0, T0 + 3_000, { durationMs: 1234 }),
    },
    transient: { "fixture-cli|idle|busy": 2 },
    futureField: { kept: true },
  };
  writeDoc(file, doc);
  assert.equal(store.load().status, "ok");
  assert.equal(store.record("claude|running|running", { at: T0 + 2_000, fromHooks: true }), true);
  assert.equal(store.record("fixture-cli|busy|paused", { at: T0 + 2_000 }), false, "never a key outside the vocabulary");
  assert.equal(store.noteTransient("fixture-cli|idle|busy"), false);
  assert.deepEqual(store.flush(), { ok: true });
  const written = readDoc(file);
  assert.deepEqual(Object.keys(written), ["version", "since", "counts", "transient", "futureField"]);
  assert.deepEqual(written.futureField, { kept: true });
  assert.deepEqual(written.counts["fixture-cli|busy|paused"], doc.counts["fixture-cli|busy|paused"]);
  assert.deepEqual(written.transient, { "fixture-cli|idle|busy": 2 });
  assert.deepEqual(written.counts["claude|running|running"], {
    n: 2, first: iso(T0), last: iso(T0 + 2_000), examples: [iso(T0), iso(T0 + 2_000)], fromHooks: 2,
  });
  assert.equal(written.since, iso(T0));
});

test("store record: vocabulary keys only, the 3 newest examples, first/last/since, fromHooks, transient", () => {
  const store = createAgentStateShadowStore({ file: null, now: () => T0 + 60_000 });
  const key = "claude|waiting|running";
  for (const [offset, fromHooks] of [[3_000, true], [1_000, true], [4_000, false], [2_000, false]]) {
    assert.equal(store.record(key, { at: T0 + offset, fromHooks }), true);
  }
  // A Date and an ISO start are taken as given; anything else is now().
  assert.equal(store.record("codex|idle|idle", { at: new Date(T0 + 500) }), true);
  assert.equal(store.record("codex|idle|idle", { at: iso(T0 + 700) }), true);
  assert.equal(store.record("cursor|finished|finished", { at: "not a time" }), true);
  assert.equal(store.record("cursor|finished|finished"), true);
  for (const bad of ["gemini|idle|idle", "claude|busy|idle", "claude|idle", "claude|idle|idle@hook", "", undefined]) {
    assert.equal(store.record(bad, { at: T0 }), false, String(bad));
  }
  assert.equal(store.noteTransient("claude|running|finished"), true);
  assert.equal(store.noteTransient("claude|running|finished"), true);
  assert.equal(store.noteTransient("claude|idle|idle"), false, "an agreement is never transient");
  assert.equal(store.noteTransient("fixture-cli|idle|busy"), false);
  const snap = store.snapshot();
  assert.deepEqual(snap.counts[key], {
    n: 4, first: iso(T0 + 1_000), last: iso(T0 + 4_000),
    examples: [iso(T0 + 2_000), iso(T0 + 3_000), iso(T0 + 4_000)], fromHooks: 2,
  });
  assert.equal(snap.counts[key].examples.length, SHADOW_MAX_EXAMPLES);
  assert.deepEqual(snap.counts["codex|idle|idle"], {
    n: 2, first: iso(T0 + 500), last: iso(T0 + 700), examples: [iso(T0 + 500), iso(T0 + 700)], fromHooks: 0,
  });
  assert.deepEqual(snap.counts["cursor|finished|finished"].examples, [iso(T0 + 60_000), iso(T0 + 60_000)]);
  assert.equal(snap.since, iso(T0 + 500), "since: the earliest episode start counted");
  assert.deepEqual(snap.transient, { "claude|running|finished": 2 });
  assert.deepEqual(Object.keys(snap.counts).sort(), ["claude|waiting|running", "codex|idle|idle", "cursor|finished|finished"]);
  // Not recording (legacy and hooks mode): nothing counts.
  const off = createAgentStateShadowStore({ file: null, recording: false });
  assert.equal(off.record(key, { at: T0 }), false);
  assert.equal(off.noteTransient(key), false);
  assert.deepEqual(off.snapshot(), { version: 1, since: null, counts: {}, transient: {} });
});

test("store noteFromHooks: a recorded episode the structured verdict decided later; at most n, known keys only", async () => {
  const key = "claude|running|running";
  const store = createAgentStateShadowStore({ file: null, now: () => T0 });
  store.record(key, { at: T0 });
  store.record(key, { at: T0 + 1_000, fromHooks: true });
  assert.deepEqual([store.snapshot().counts[key].n, store.snapshot().counts[key].fromHooks], [2, 1]);
  assert.equal(store.noteFromHooks(key), true);
  assert.deepEqual(store.snapshot().counts[key], {
    n: 2, first: iso(T0), last: iso(T0 + 1_000), examples: [iso(T0), iso(T0 + 1_000)], fromHooks: 2,
  }, "fromHooks only: n, first, last and the examples as they were");
  assert.equal(store.noteFromHooks(key), false, "never above n");
  assert.equal(store.snapshot().counts[key].fromHooks, 2);
  // A key with no entry, one outside the vocabulary, a malformed one: no-ops.
  for (const bad of ["codex|running|running", "fixture-cli|idle|idle", "claude|idle", "", undefined]) {
    assert.equal(store.noteFromHooks(bad), false, String(bad));
  }
  assert.deepEqual(Object.keys(store.snapshot().counts), [key]);
  // An entry an older version wrote without fromHooks counts from 0.
  const { store: loaded, file } = storeIn(freshDir("fromhooks"), { saveDebounceMs: 5 });
  writeDoc(file, { version: 1, since: iso(T0), counts: { [key]: { n: 1, first: iso(T0), last: iso(T0), examples: [iso(T0)] } } });
  assert.equal(loaded.load().status, "ok");
  assert.equal(loaded.noteFromHooks(key), true);
  assert.equal(loaded.snapshot().counts[key].fromHooks, 1);
  // It schedules the save.
  assert.equal(loaded.stats().pendingSave, true);
  assert.ok(await until(() => fs.existsSync(file) && readDoc(file).counts[key].fromHooks === 1), "saved");
  // Not recording (legacy and hooks mode): a no-op.
  const off = createAgentStateShadowStore({ file: null, recording: false });
  assert.equal(off.noteFromHooks(key), false);
});

test("store record: at most SHADOW_MAX_KEYS keys, unknown ones included", () => {
  const { store, file } = storeIn(freshDir("cap"));
  const counts = Object.fromEntries(Array.from({ length: SHADOW_MAX_KEYS - 1 }, (_, i) => [`fixture-${i}|idle|idle`, entry(1, T0, T0)]));
  writeDoc(file, { version: 1, since: iso(T0), counts });
  assert.equal(store.load().status, "ok");
  assert.equal(store.record("claude|idle|idle", { at: T0 }), true, "the 128th key");
  assert.equal(store.record("codex|idle|idle", { at: T0 }), false, "past the cap");
  assert.equal(store.record("claude|idle|idle", { at: T0 + 1 }), true, "an existing key still counts");
  assert.deepEqual(store.flush(), { ok: true });
  const written = readDoc(file);
  assert.equal(Object.keys(written.counts).length, SHADOW_MAX_KEYS);
  assert.equal(validateShadowFile(written), true);
});

test("store save: a failed write answers false and the saver retries; flush reports it", async () => {
  // The save function itself: false while the writer throws, true after.
  let save = null;
  let failing = 2;
  const writes = [];
  const writer = (file, payload, options) => {
    if (failing > 0) {
      failing -= 1;
      throw Object.assign(new Error("fixture write refused"), { code: "EACCES" });
    }
    writes.push({ payload, options });
    writeAtomicJson(file, payload, options);
  };
  {
    const dir = freshDir("save");
    const { store, lines } = storeIn(dir, {
      writeAtomicJson: writer,
      createDebouncedSaver: (opts) => {
        save = opts.save;
        return { saveSoon() {}, flush: () => ({ ok: opts.save() }), get pending() { return true; } };
      },
    });
    store.load();
    store.record("claude|idle|idle", { at: T0 });
    assert.equal(save(), false);
    assert.equal(save(), false);
    assert.equal(save(), true);
    assert.deepEqual(writes.map((w) => w.options), [{ mode: 0o600, pretty: false }]);
    // The first failure warns (no file text, the code only); the next within a
    // minute does not; the recovery says how many failed.
    assert.deepEqual(lines, [
      "warn [agent-state] shadow save failed: EACCES",
      "log [agent-state] agent-state-shadow.json written after 2 failed saves",
    ]);
  }
  // Through the real debounced saver: the timer retries until the write lands.
  {
    failing = 2;
    const { store, file } = storeIn(freshDir("retry"), { writeAtomicJson: writer, saveDebounceMs: 5 });
    store.load();
    store.record("codex|running|finished", { at: T0 });
    assert.ok(await until(() => fs.existsSync(file)), "the retry wrote the file");
    assert.equal(failing, 0);
    assert.equal(readDoc(file).counts["codex|running|finished"].n, 1);
  }
  // A flush whose write fails answers {ok: false} and stays pending.
  {
    failing = 1;
    const { store, file } = storeIn(freshDir("flushfail"), { writeAtomicJson: writer });
    store.load();
    store.record("cursor|idle|idle", { at: T0 });
    assert.deepEqual(store.flush(), { ok: false });
    assert.equal(store.stats().pendingSave, true);
    assert.deepEqual(store.flush(), { ok: true });
    assert.equal(fs.existsSync(file), true);
    assert.equal(store.stats().pendingSave, false);
  }
});

test("store flush, stop and a round trip: since kept, counts carried, the file only vocabulary keys, integers and ISO times", () => {
  const dir = freshDir("roundtrip");
  const a = storeIn(dir);
  a.store.load();
  assert.deepEqual(a.store.flush(), { ok: true }, "nothing pending: nothing to write");
  assert.equal(fs.existsSync(a.file), false);
  a.store.record("claude|running|running", { at: T0, fromHooks: true });
  a.store.record("claude|waiting|running", { at: T0 + 1_000, fromHooks: true });
  a.store.record("codex|waiting|waiting", { at: T0 + 2_000 });
  a.store.noteTransient("cursor|running|finished");
  assert.equal(a.store.stats().pendingSave, true);
  assert.deepEqual(a.store.stop(), { ok: true });
  assert.equal(a.store.stats().pendingSave, false);
  const written = readDoc(a.file);
  assert.equal(fs.statSync(a.file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(written), ["version", "since", "counts", "transient"]);
  assert.equal(written.version, 1);
  const isIso = (value) => typeof value === "string" && iso(Date.parse(value)) === value;
  assert.ok(isIso(written.since));
  for (const [key, value] of Object.entries(written.counts)) {
    assert.ok(parseShadowKey(key)?.known, key);
    assert.deepEqual(Object.keys(value).sort(), ["examples", "first", "fromHooks", "last", "n"]);
    assert.ok(Number.isSafeInteger(value.n) && Number.isSafeInteger(value.fromHooks));
    assert.ok([value.first, value.last, ...value.examples].every(isIso));
  }
  for (const [key, n] of Object.entries(written.transient)) assert.ok(parseShadowKey(key)?.known && Number.isSafeInteger(n));
  assert.ok(!JSON.stringify(written).includes("term-fixture"), "no terminal id");

  // A second boot reads it back exactly and keeps counting from it.
  const b = storeIn(dir);
  assert.equal(b.store.load().status, "ok");
  assert.deepEqual(b.store.snapshot(), written);
  b.store.record("claude|running|running", { at: T0 + 10_000 });
  assert.deepEqual(b.store.flush(), { ok: true });
  const again = readDoc(b.file);
  assert.equal(again.since, written.since);
  assert.equal(again.counts["claude|running|running"].n, 2);
  assert.equal(again.counts["claude|running|running"].fromHooks, 1);
  assert.deepEqual(again.transient, written.transient);
});

test("store summary: at most one line per interval, counts only, none when nothing is new", async () => {
  const { lines, log } = recorder();
  const store = createAgentStateShadowStore({ file: null, summaryMs: 25, log });
  store.start();
  store.start(); // idempotent
  try {
    await sleep(80);
    assert.deepEqual(lines, [], "nothing recorded: no line");
    store.record("claude|running|running", { at: T0 });
    store.record("claude|waiting|running", { at: T0 + 1 });
    store.record("claude|waiting|running", { at: T0 + 2 });
    await sleep(120);
    assert.deepEqual(lines, ["log [agent-state] shadow summary keys=2 disagreements=2"]);
    store.noteTransient("codex|running|finished");
    await sleep(120);
    assert.deepEqual(lines.slice(1), ["log [agent-state] shadow summary keys=2 disagreements=2"], "a transient is news too");
  } finally {
    store.stop();
  }
  store.record("codex|idle|idle", { at: T0 });
  await sleep(80);
  assert.equal(lines.length, 2, "stopped: no more lines");
  // A store that does not record never ticks.
  const quiet = recorder();
  const off = createAgentStateShadowStore({ file: null, recording: false, summaryMs: 10, log: quiet.log });
  off.start();
  await sleep(40);
  off.stop();
  assert.deepEqual(quiet.lines, []);
});

test("store summary: one every() timer agents.state-shadow-summary (5.26), cancelled by stop(), cleared by stopAll()", async () => {
  const calls = [];
  const cancelled = [];
  const every = (name, ms, fn, { unref = true } = {}) => {
    calls.push({ name, ms, fn, unref });
    return () => cancelled.push(name);
  };
  const { lines, log } = recorder();
  const store = createAgentStateShadowStore({ file: null, summaryMs: 3_600_000, log, every });
  store.start();
  store.start(); // idempotent: one registration
  assert.deepEqual(calls.map(({ name, ms, unref }) => [name, ms, unref]), [["agents.state-shadow-summary", 3_600_000, true]]);
  store.record("claude|waiting|running", { at: T0 });
  assert.equal(calls[0].fn(), undefined, "the step is the summary tick (synchronous)");
  assert.deepEqual(lines, ["log [agent-state] shadow summary keys=1 disagreements=1"]);
  assert.deepEqual(store.stop(), { ok: true });
  assert.deepEqual(cancelled, ["agents.state-shadow-summary"]);
  store.start();
  assert.equal(calls.length, 2, "a start() after stop() registers again");
  store.stop();
  // A store that does not record never registers one.
  const off = createAgentStateShadowStore({ file: null, recording: false, log, every });
  off.start();
  off.stop();
  assert.equal(calls.length, 2);
  // Under the real registry: listed at its period, stop() unregisters it, a
  // re-start registers it again and stopAll() clears it (stop() after: a no-op).
  const { createLifecycle } = await import("../../src/server/core/lifecycle.js");
  const lifecycle = createLifecycle({ logger: { log() {}, warn() {} } });
  const live = createAgentStateShadowStore({ file: null, summaryMs: 3_600_000, log, every: lifecycle.every });
  live.start();
  assert.deepEqual(lifecycle.timers().map(({ name, everyMs }) => [name, everyMs]), [["agents.state-shadow-summary", 3_600_000]]);
  live.stop();
  assert.deepEqual(lifecycle.timers(), []);
  live.start();
  assert.equal(lifecycle.timers().length, 1);
  lifecycle.stopAll();
  assert.deepEqual(lifecycle.timers(), []);
  assert.deepEqual(live.stop(), { ok: true });
});

// ---------------------------------------------------------------- the report

function runReport(...args) {
  const result = spawnSync(process.execPath, [REPORT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 20_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("report: text and --json over a file it never changes; exit 0", () => {
  const dir = freshDir("report");
  const file = path.join(dir, "agent-state-shadow.json");
  writeDoc(file, {
    version: 1, since: iso(T0),
    counts: {
      "claude|running|running": { n: 6, first: iso(T0), last: iso(T0 + 86_400_000), examples: [iso(T0 + 86_400_000)], fromHooks: 5 },
      "claude|waiting|running": { n: 2, first: iso(T0 + 3_600_000), last: iso(T0 + 2 * 86_400_000), examples: [iso(T0 + 3_600_000), iso(T0 + 2 * 86_400_000)], fromHooks: 2 },
      "codex|waiting|waiting": { n: 3, first: iso(T0), last: iso(T0 + 1_000), examples: [iso(T0 + 1_000)], fromHooks: 0 },
    },
    transient: { "claude|waiting|running": 4, "cursor|running|finished": 1 },
  });
  const before = { sha: sha(file), stat: fs.statSync(file) };

  const text = runReport(file);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stderr, "");
  const out = text.stdout.split("\n");
  assert.equal(out[0], `agent-state shadow: ${file}`);
  assert.equal(out[1], `span: ${iso(T0)} -> ${iso(T0 + 2 * 86_400_000)} (2 days)`);
  assert.equal(out[2], "keys=3 episodes=11 disagreeing keys=1 episodes=2 fromHooks=7 transient keys=2 episodes=5");
  assert.match(out[3], /^adapter\s+legacy\s+hooks\s+agree\s+n\s+fromHooks\s+transient\s+first\s+last\s+examples$/);
  // Disagreements first; a key only `transient` holds has n 0 and no times.
  assert.match(out[4], /^claude\s+waiting\s+running\s+NO\s+2\s+2\s+4\s/);
  assert.match(out[5], /^cursor\s+running\s+finished\s+NO\s+0\s+0\s+1\s+-\s+-\s+-$/);
  assert.match(out[6], /^claude\s+running\s+running\s+yes\s+6\s+5\s+0\s/);
  assert.match(out[7], /^codex\s+waiting\s+waiting\s+yes\s+3\s+0\s+0\s/);
  assert.equal(out[8], "fromHooks/episodes: claude 7/8 (88%), codex 0/3 (0%), cursor 0/0");

  const json = runReport(file, "--json");
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(report), ["file", "version", "since", "newest", "spanDays", "keys", "totals"]);
  assert.equal(report.file, file);
  assert.equal(report.spanDays, 2);
  assert.deepEqual(report.totals, {
    keys: 3, episodes: 11, disagreeingKeys: 1, disagreeingEpisodes: 2, fromHooks: 7, transientKeys: 2, transientEpisodes: 5,
  });
  assert.deepEqual(report.keys.map((k) => k.key),
    ["claude|waiting|running", "cursor|running|finished", "claude|running|running", "codex|waiting|waiting"]);
  assert.deepEqual(report.keys[1], {
    key: "cursor|running|finished", adapter: "cursor", legacyState: "running", hooksState: "finished", agree: false,
    n: 0, fromHooks: 0, transient: 1, first: null, last: null, examples: [],
  });
  assert.deepEqual(Object.keys(report.keys[0]),
    ["key", "adapter", "legacyState", "hooksState", "agree", "n", "fromHooks", "transient", "first", "last", "examples"]);

  // Read-only: the same bytes, inode and mtime, nothing beside it.
  const after = fs.statSync(file);
  assert.equal(sha(file), before.sha);
  assert.equal(after.ino, before.stat.ino);
  assert.equal(after.mtimeMs, before.stat.mtimeMs);
  assert.deepEqual(fs.readdirSync(dir), ["agent-state-shadow.json"]);
});

test("report: an empty file, a newer version (a warning, exit 0) and every refusal (exit 2)", () => {
  const dir = freshDir("report-edge");
  const file = (name, body) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, typeof body === "string" ? body : `${JSON.stringify(body)}\n`);
    return target;
  };
  const empty = runReport(file("empty.json", { version: 1, since: null, counts: {} }));
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /^agent-state shadow: .*\nspan: empty \(nothing recorded yet\)\nkeys=0 episodes=0 /);
  assert.match(empty.stdout, /fromHooks\/episodes: claude 0\/0, codex 0\/0, cursor 0\/0\n$/);

  const newerFile = file("newer.json", { version: 2, since: iso(T0), counts: { "claude|idle|idle": entry(1, T0, T0) }, v2Field: 1 });
  const newerBefore = sha(newerFile);
  const newer = runReport(newerFile, "--json");
  assert.equal(newer.status, 0, newer.stderr);
  assert.match(newer.stderr, /is v2, written by a newer version \(this one reads v1\); reporting the fields it knows/);
  assert.equal(JSON.parse(newer.stdout).version, 2);
  assert.equal(sha(newerFile), newerBefore);

  const secret = "fixture-bytes-never-echoed";
  for (const [label, args, pattern] of [
    ["no file", [], /usage: agent-state-shadow-report\.mjs/],
    ["an unknown flag", ["--csv"], /unknown argument --csv/],
    ["two files", ["a.json", "b.json"], /one file only/],
    ["a missing file", [path.join(dir, "absent.json")], /cannot read .*absent\.json \(ENOENT\)/],
    ["not JSON", [file("broken.json", `{"version": 1, "counts": {"${secret}`)], /cannot read .*broken\.json \(not valid JSON\)/],
    ["no version", [file("unversioned.json", { counts: {} })], /has no version this report reads/],
    ["a bad shape", [file("badkey.json", { version: 1, counts: { "Claude Running": entry(1, T0, T0) } })], /has a counts key that is not/],
  ]) {
    const result = runReport(...args);
    assert.equal(result.status, 2, label);
    assert.equal(result.stdout, "", label);
    assert.match(result.stderr, pattern, label);
    assert.ok(!result.stderr.includes(secret), `${label}: never echoes the file's bytes`);
  }
});
