// Fixture tables for the hooks-first agent state readers (phase 4 increment
// 4.26), one per agent CLI: STRUCTURED[kind], sessions and the structured
// verdict ADAPTERS[kind].structuredState must give each, and SCREEN[kind], mirror
// views and the sample ADAPTERS[kind].screenState must give each.
// test/unit/agent-state.test.mjs runs them; Phase 5's recorded corpus extends
// them. Data only (no import, no clock: times are fixed epoch ms), and fictional
// throughout: the agent runs, prompts, workflow names and agent rows are made up.

export const KINDS = Object.freeze(["claude", "codex", "cursor"]);

// The per-kind rules the tables expect (agent-adapter-<kind>.js *_STATE_RULES):
// the done-confirmation modes that void a structured verdict, the screen
// verdicts no hook reports, and whether a hook reports every turn's start
// (Claude's UserPromptSubmit; Codex and Cursor have none, so their busy
// screen is the only news of a turn no prompt of the user's started).
export const DEFER_DONE_MODES = Object.freeze({
  claude: Object.freeze(["stale-background", "stale-background-fallback"]),
  codex: Object.freeze([]),
  cursor: Object.freeze(["cursor-turn-settle"]),
});
export const SCREEN_ONLY_VERDICTS = Object.freeze({
  claude: Object.freeze(["interrupted"]),
  codex: Object.freeze(["interrupted", "waiting"]),
  cursor: Object.freeze(["interrupted", "waiting"]),
});
export const TURN_START_HOOK = Object.freeze({ claude: true, codex: false, cursor: false });

const HOOK_AT = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z
const GENERATION = 3;

// One structured-reader case per row: `hook` is the session's agentHook
// (without its aiSession, which the row picks; stamped with the session's
// lifecycle generation unless the row says otherwise), `want` null or the
// verdict's state/origin (source "hook", confidence "high" and `at` follow).
function structuredCases(kind) {
  const run = { kind, command: kind, startedAt: "2026-01-01T00:00:00.000Z" };
  const otherRun = { ...run };
  const hook = (state, origin) => ({ state, origin, at: HOOK_AT, aiSession: run, generation: GENERATION });
  const session = (fields) => ({ id: `term-fixture-${kind}`, aiSession: run, agentLifecycleGeneration: GENERATION, ...fields });
  const verdict = (state, origin) => ({ state, source: "hook", confidence: "high", at: HOOK_AT, origin });
  const enter = (at, fields = {}) => ({ at, generation: GENERATION, consumed: false, ...fields });
  const cases = [
    { name: "no hook record", session: session({}), want: null },
    { name: "no agent run", session: session({ aiSession: null, agentHook: hook("finished", "stop") }), want: null },
    { name: "another agent run's record", session: session({ agentHook: { ...hook("finished", "stop"), aiSession: otherRun } }), want: null },
    { name: "a state outside the vocabulary", session: session({ agentHook: hook("paused", "stop") }), want: null },
    // An in-TUI conversation switch (/clear, /resume, /new) advances the
    // lifecycle generation and keeps the agent run: the record it left is the
    // previous conversation's.
    {
      name: "a record from an older lifecycle of this run",
      session: session({ agentHook: { ...hook("waiting", "message"), generation: GENERATION - 1 } }),
      want: null,
    },
    {
      name: "a record with no lifecycle generation",
      session: session({ agentHook: { ...hook("running", "work"), generation: undefined } }),
      want: null,
    },
    // Each origin agentHookRecord gives.
    { name: "an accepted submit", session: session({ agentHook: hook("running", "submit") }), want: verdict("running", "submit") },
    { name: "an automatic submit", session: session({ agentHook: hook("running", "automatic") }), want: verdict("running", "automatic") },
    { name: "a permission prompt", session: session({ agentHook: hook("waiting", "prompt") }), want: verdict("waiting", "prompt") },
    { name: "a turn that ended on a question", session: session({ agentHook: hook("waiting", "message") }), want: verdict("waiting", "message") },
    { name: "a Stop held for its work", session: session({ agentHook: hook("running", "work") }), want: verdict("running", "work") },
    { name: "a Stop", session: session({ agentHook: hook("finished", "stop") }), want: verdict("finished", "stop") },
    { name: "a StopFailure", session: session({ agentHook: hook("finished", "stop-failure") }), want: verdict("finished", "stop-failure") },
    { name: "an aborted stop", session: session({ agentHook: hook("idle", "aborted") }), want: verdict("idle", "aborted") },
    // A viewer Enter newer than the record: the user answered or submitted since.
    {
      name: "a newer Enter of this lifecycle",
      session: session({ agentHook: hook("waiting", "prompt"), aiSubmitEnters: [enter(HOOK_AT - 5_000), enter(HOOK_AT + 1)] }),
      want: null,
    },
    {
      name: "a newer Enter of an older lifecycle",
      session: session({ agentHook: hook("waiting", "prompt"), aiSubmitEnters: [enter(HOOK_AT + 1, { generation: GENERATION - 1 })] }),
      want: verdict("waiting", "prompt"),
    },
    {
      name: "a newer Enter a claude-submit consumed",
      session: session({ agentHook: hook("running", "submit"), aiSubmitEnters: [enter(HOOK_AT + 400, { consumed: true })] }),
      want: verdict("running", "submit"),
    },
    {
      name: "an Enter at or before the record",
      session: session({ agentHook: hook("finished", "stop"), aiSubmitEnters: [enter(HOOK_AT - 1), enter(HOOK_AT)] }),
      want: verdict("finished", "stop"),
    },
    {
      name: "a default done confirmation",
      session: session({ agentHook: hook("finished", "stop"), aiPendingDoneMode: "default" }),
      want: verdict("finished", "stop"),
    },
  ];
  // Each deferred done mode voids the record only for the kind that defers it.
  for (const mode of ["stale-background", "stale-background-fallback", "cursor-turn-settle"]) {
    cases.push({
      name: `a ${mode} done confirmation`,
      session: session({ agentHook: hook("finished", "stop"), aiPendingDoneMode: mode }),
      want: DEFER_DONE_MODES[kind].includes(mode) ? null : verdict("finished", "stop"),
    });
  }
  return Object.freeze(cases);
}

export const STRUCTURED = Object.freeze(Object.fromEntries(KINDS.map((kind) => [kind, structuredCases(kind)])));

// Screen views: `view` is a terminal-screen.js readViewport() result,
// `previousRows` the workflow rows of the agent run's last whole sample. `want`
// is the verdict and its activity state; screenOnly and confidence follow from
// the kind (SCREEN_ONLY_VERDICTS, plus Codex's MCP startup row), unless the row
// overrides them, and turnStartScreenOnly from TURN_START_HOOK and the state. `evidence` lists the evidence fields that must be set (the
// rest are false/null), `midFrame` a frame mid-repaint (workflowRows null),
// `holdEnded` a sample that ends the workflow hold.
const RULE = "─".repeat(40);
const box = (...below) => [RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)", ...below];
const workflowRow = (done, elapsed) =>
  `  ◯ fixture-audit  ${"▰".repeat(done)}${"▱".repeat(12 - done)}  ${done}/12 · ${elapsed} · ↓ 2.3m tokens`;
const workflowRows = (done, elapsed) => [
  { name: "fixture-audit", barWidth: 12, fill: done, agents: `${done}/12`, elapsed, tokens: "↓ 2.3m tokens" },
];
const API_ERROR = "API Error: Your computer went to sleep mid-response. The response was cut short.";

const SCREEN_VIEWS = Object.freeze([
  { name: "an empty viewport", view: { lines: [] }, want: { verdict: "unknown", state: null } },
  {
    name: "a spinner over the input box",
    view: { lines: ["⏺ Reading the fixture.", "", "✻ Thinking… (esc to interrupt)", ...box("  ? for shortcuts")] },
    want: { verdict: "busy", state: "running" },
    evidence: ["inputChrome"],
  },
  {
    name: "the input box",
    view: { lines: ["⏺ Done.", "", ...box("  ? for shortcuts")] },
    want: { verdict: "idle", state: "idle" },
    evidence: ["inputChrome"],
  },
  {
    name: "a permission dialog",
    view: { lines: ["Do you want to proceed?", "❯ 1. Yes", "  2. No"] },
    want: { verdict: "waiting", state: "waiting" },
  },
  {
    name: "the user's abort under the input box",
    view: { lines: ["⏺ Reading the fixture.", "  ⎿  Interrupted · What should Claude do instead?", ...box("  ? for shortcuts")] },
    want: { verdict: "interrupted", state: "idle" },
    evidence: ["inputChrome"],
  },
  {
    name: "a conversation interrupted",
    view: { lines: ["› fix the fixture", "", "■ Conversation interrupted - tell the model what to do differently."] },
    want: { verdict: "interrupted", state: "idle" },
  },
  {
    name: "the MCP startup row",
    view: { lines: ["• Starting MCP servers (2/6): fixture-a, fixture-b (0s • esc to interrupt)", "", "› Ask Codex to do anything"] },
    want: { verdict: "unknown", state: null },
    mcpStartup: true,
  },
  {
    name: "a follow-up composer while working",
    view: { lines: ["  add a follow-up", "  ctrl+c to stop"] },
    want: { verdict: "busy", state: "running" },
  },
  {
    name: "a root parked on its workflow",
    view: { lines: ["✻ Waiting for 1 dynamic workflow to finish", "", ...box(workflowRow(5, "41m15s"))] },
    want: { verdict: "busy", state: "running" },
    evidence: ["inputChrome", "parked"],
  },
  {
    name: "a root parked on background agents",
    view: { lines: ["✻ Waiting for 2 background agents to finish"] },
    want: { verdict: "background", state: "running" },
    evidence: ["parked"],
  },
  {
    name: "workflow rows that moved",
    view: { lines: box(workflowRow(6, "41m16s")) },
    previousRows: workflowRows(5, "41m15s"),
    want: { verdict: "idle", state: "idle" },
    evidence: ["inputChrome", "workflowAdvanced"],
  },
  {
    name: "workflow rows finished twice in a row",
    view: { lines: box(workflowRow(12, "41m20s")) },
    previousRows: workflowRows(12, "41m20s"),
    want: { verdict: "idle", state: "idle" },
    evidence: ["inputChrome"],
    holdEnded: true,
  },
  {
    name: "a frame mid-repaint (synchronized output)",
    view: { lines: box(workflowRow(6, "41m16s")), syncOutput: true },
    previousRows: workflowRows(5, "41m15s"),
    want: { verdict: "idle", state: "idle" },
    evidence: ["inputChrome"],
    midFrame: true,
  },
  {
    name: "a frame mid-repaint (cursor under the last painted row)",
    view: { lines: ["✻ Thinking… (esc to interrupt)", "", ""], alt: true, cursorRow: 2, cursorCol: 0 },
    want: { verdict: "busy", state: "running" },
    midFrame: true,
  },
  {
    name: "an API error that ended the turn",
    view: {
      lines: [
        "⏺ API Error: Your computer went to sleep mid-response. The response was cut",
        "  short.",
        "✻ Cogitated for 8h 54m 57s",
        ...box("  ? for shortcuts"),
      ],
    },
    want: { verdict: "idle", state: "idle" },
    evidence: ["inputChrome"],
    // Claude reads the row (CLAUDE_STATE_RULES.apiErrorStop); the others never.
    apiErrorStop: { claude: { message: API_ERROR } },
  },
  {
    name: "a dialog waiting behind the transcript view",
    view: { lines: ["dialog waiting · Showing detailed transcript · ? for shortcuts"] },
    want: { verdict: "idle", state: "idle" },
    evidence: ["pendingDialog"],
  },
]);

function screenCases(kind) {
  return Object.freeze(
    SCREEN_VIEWS.map((row) => {
      const screenOnly = SCREEN_ONLY_VERDICTS[kind].includes(row.want.verdict) || (kind === "codex" && row.mcpStartup === true);
      // A running screen of a kind no hook reports a turn start for.
      const turnStartScreenOnly = !TURN_START_HOOK[kind] && row.want.state === "running";
      return {
        name: row.name,
        view: row.view,
        previousRows: row.previousRows ?? null,
        want: { ...row.want, screenOnly, confidence: screenOnly ? "low" : "medium", turnStartScreenOnly },
        evidence: row.evidence ?? [],
        apiErrorStop: row.apiErrorStop?.[kind] ?? null,
        midFrame: row.midFrame === true,
        holdEnded: row.holdEnded === true,
      };
    }),
  );
}

export const SCREEN = Object.freeze(Object.fromEntries(KINDS.map((kind) => [kind, screenCases(kind)])));
