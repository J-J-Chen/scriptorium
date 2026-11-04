// Unit probe for the agent adapters (phase 3 increment 3.23): agent-adapters.js
// (the registry, SUPPORTED, supportLevel, the `--version` reader and its cache,
// the store probe) and the leaf agent-adapter-{claude,codex,cursor}.js.
//   (a) no spawn and no fs write at import;
//   (b) the registry's shape and its delegations (detect, launch/resume argv,
//       hook config, footer grammar, the hooks-first state readers) equal the
//       functions they delegate to; each leaf's stateRules is frozen data, and
//       screenState makes exactly the sample agent-activity.js
//       runAgentScreenSample made inline before 4.26 (a verbatim copy below);
//   (c) `--version` grammar, version order and capability floors;
//   (d) the level derivation table;
//   (e) fake CLIs (temp scripts printing fixture versions): parsing, the cache
//       by path + stamp, in-flight dedupe, the 2 s timeout (never cached, never
//       degraded), deterministic failures (an exit 126/127 is not one), the
//       minimal env and its PATH (the CLI's realpath dir and node's first, so a
//       `#!/usr/bin/env <interp>` CLI runs), Codex's npm launcher read through
//       its native binary;
//   (f) the env-combination table: every store function equals the expression
//       each site it replaced resolved its path with (reference functions below,
//       copied verbatim from the sites before they switched) across
//       CLAUDE_CONFIG_DIR, the account profile, CODEX_HOME, CODEX_SQLITE_HOME,
//       REPORT_VIEWER_/SCRIPTORIUM_CODEX_STATE_DB, the transcript-root overrides
//       and HOME; and the switched root modules keep no resolution of their own;
//   (g) the native Codex resolvers equal agent-launch.js's and codex-runner.js's
//       from before the switch (verbatim copies), and both modules re-export
//       the adapter's;
//   (h) the store probe against fixture sqlite dbs and fixture session maps
//       (Claude's judged across the newest maps: degraded only when a field is
//       gone from every one);
//   (i) describeAgentSupport over store levels, and agentSignalHealth.
// No server, no real agent CLI, no network; temp dirs are removed on exit.
import childProcess from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, finish, tmpDir } from "./probe-lib.mjs";

// ---------------------------------------------------------------- (a) purity
const SPAWN_NAMES = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];
const WRITE_NAMES = [
  "writeFileSync", "appendFileSync", "mkdirSync", "mkdtempSync", "renameSync", "rmSync", "unlinkSync",
  "copyFileSync", "symlinkSync", "linkSync", "chmodSync", "utimesSync", "writeFile", "appendFile", "mkdir", "rename",
];
const realSpawns = Object.fromEntries(SPAWN_NAMES.map((name) => [name, childProcess[name]]));
const realWrites = Object.fromEntries(WRITE_NAMES.map((name) => [name, fs[name]]));
const importCalls = [];
for (const name of SPAWN_NAMES) {
  childProcess[name] = (...args) => {
    importCalls.push(`${name} ${args[0]}`);
    throw new Error(`probe: ${name} at import`);
  };
}
for (const name of WRITE_NAMES) {
  fs[name] = (...args) => {
    importCalls.push(`${name} ${args[0]}`);
    throw new Error(`probe: ${name} at import`);
  };
}
syncBuiltinESMExports();
let registry;
let claudeLeaf;
let codexLeaf;
let cursorLeaf;
let importError = null;
try {
  registry = await import("../agent-adapters.js");
  claudeLeaf = await import("../agent-adapter-claude.js");
  codexLeaf = await import("../agent-adapter-codex.js");
  cursorLeaf = await import("../agent-adapter-cursor.js");
} catch (error) {
  importError = error;
}
Object.assign(childProcess, realSpawns);
Object.assign(fs, realWrites);
syncBuiltinESMExports();
check("the adapter modules import without a spawn or an fs write", !importError && importCalls.length === 0,
  importError ? importError.message : importCalls.join(", "));
if (importError) finish("probe-agent-adapters");

const {
  ADAPTERS, AGENT_KINDS, SUPPORTED, SUPPORT_LEVELS, VERSION_TIMEOUT_MS, adapterFor, agentCapabilities,
  cachedAgentVersion, clearAgentVersionCache, compareAgentVersions, describeAgentSupport, probeAgentStores,
  probeClaudeStore, probeCodexStore, readAgentVersion, supportLevel,
} = registry;
const { claudeConfigDir, claudeSessionsDir, claudeTranscriptTrustRoot, parseClaudeVersion } = claudeLeaf;
const {
  codexChildHome, codexDefaultSessionsDir, codexHome, codexStateDb, codexTranscriptRoot, parseCodexVersion,
  CODEX_THREAD_COLUMNS,
} = codexLeaf;
const { cursorChatRoot, cursorProjectsRoot, parseCursorVersion } = cursorLeaf;
const activityLib = await import("../agent-activity-lib.js");
const { agentKindFromExecutable, classifyAgentFooter } = activityLib;
const agentLaunch = await import("../agent-launch.js");
const { nativeCodexPath: runnerNativeCodexPath } = await import("../codex-runner.js");
const { buildAgentResumeLaunch } = await import("../agent-resume.js");
const { renderViewerBinFiles, viewerPaths } = await import("../viewer-bin.js");
const { createPlatform } = await import("../platform.js");

// Reaped: the fake agent CLIs below run out of it.
const tmp = tmpDir("agent-adapters", { reap: true });

// ---------------------------------------------------------------- (b) registry
const ADAPTER_KEYS = ["id", "executables", "detect", "version", "capabilities", "stores", "nativePath",
  "launchArgv", "resumeArgv", "hookConfig", "footerGrammar", "stateRules", "structuredState", "screenState"];
const FUNCTION_KEYS = ["detect", "version", "capabilities", "nativePath", "launchArgv", "resumeArgv", "hookConfig",
  "footerGrammar", "structuredState", "screenState"];
check("ADAPTERS holds claude, codex and cursor, each under its own id",
  isDeepStrictEqual(Object.keys(ADAPTERS), [...AGENT_KINDS]) && AGENT_KINDS.every((kind) => ADAPTERS[kind].id === kind));
check("every adapter has the spec's fields, the callable ones as functions",
  AGENT_KINDS.every((kind) => ADAPTER_KEYS.every((key) => key in ADAPTERS[kind]) &&
    FUNCTION_KEYS.every((key) => typeof ADAPTERS[kind][key] === "function") && Object.isFrozen(ADAPTERS[kind])));
check("adapterFor: a kind's adapter, null for anything else (no prototype key)",
  adapterFor("codex") === ADAPTERS.codex && [undefined, null, "", "vim", "__proto__", "toString"].every((kind) => adapterFor(kind) === null));
check("each adapter's executables classify to its own kind (agentKindFromExecutable), the Cursor worker does not",
  AGENT_KINDS.every((kind) => ADAPTERS[kind].executables.every((name) => agentKindFromExecutable(name) === kind)) &&
    agentKindFromExecutable("cursor-agent-worker-sea") === null);
const detectCases = [
  ["claude", "claude --resume 0f0e", true], ["claude", "/opt/fixture/bin/claude", true],
  ["codex", "env CODEX_HOME=/x codex resume", true], ["cursor", "cursor-agent --trust", true],
  ["cursor", "agent", true], ["claude", "codex", false], ["codex", "vim notes.md", false], ["cursor", "", false],
];
check("detect: a command line runs this adapter's CLI (classifyAiCommand)",
  detectCases.every(([kind, command, expected]) => ADAPTERS[kind].detect(command) === expected));
const footers = ["", "✻ Thinking… (esc to interrupt)", "❯ ", "✻ Brewed for 1m 54s", "Do you want to proceed?\n❯ 1. Yes"];
check("footerGrammar delegates to classifyAgentFooter",
  AGENT_KINDS.every((kind) => footers.every((text) => ADAPTERS[kind].footerGrammar(text) === classifyAgentFooter(text))));
// The hooks-first state readers (4.26): each leaf's rules are frozen data
// (the leaf stays node:-only), and the two readers are the lib's, bound to them.
const STATE_RULE_KEYS = ["screenOnly", "mcpStartupRow", "apiErrorStop", "deferDoneModes", "doneVetoScreenOnly", "turnStartHook"];
const leafStateRules = { claude: claudeLeaf.CLAUDE_STATE_RULES, codex: codexLeaf.CODEX_STATE_RULES, cursor: cursorLeaf.CURSOR_STATE_RULES };
check("stateRules: each leaf's frozen, data-only *_STATE_RULES, spread onto its adapter",
  AGENT_KINDS.every((kind) => {
    const rules = ADAPTERS[kind].stateRules;
    return rules === leafStateRules[kind] && Object.isFrozen(rules) &&
      isDeepStrictEqual(Object.keys(rules).sort(), [...STATE_RULE_KEYS].sort()) &&
      [rules.screenOnly, rules.deferDoneModes].every((list) => Array.isArray(list) && Object.isFrozen(list) &&
        list.every((item) => typeof item === "string")) &&
      [rules.mcpStartupRow, rules.apiErrorStop, rules.doneVetoScreenOnly, rules.turnStartHook].every((flag) => typeof flag === "boolean");
  }));
check("stateRules: the per-kind table (interrupts are every kind's; Codex and Cursor waits; Codex's MCP row; Claude's API-error row; the deferred done modes; Codex's and Cursor's veto; Claude's turn-start hook)",
  isDeepStrictEqual(Object.fromEntries(AGENT_KINDS.map((kind) => [kind, { ...ADAPTERS[kind].stateRules }])), {
    claude: { screenOnly: ["interrupted"], mcpStartupRow: false, apiErrorStop: true,
      deferDoneModes: ["stale-background", "stale-background-fallback"], doneVetoScreenOnly: false, turnStartHook: true },
    codex: { screenOnly: ["interrupted", "waiting"], mcpStartupRow: true, apiErrorStop: false,
      deferDoneModes: [], doneVetoScreenOnly: true, turnStartHook: false },
    cursor: { screenOnly: ["interrupted", "waiting"], mcpStartupRow: false, apiErrorStop: false,
      deferDoneModes: ["cursor-turn-settle"], doneVetoScreenOnly: true, turnStartHook: false },
  }));
const stateRun = { kind: "claude", command: "claude", startedAt: "2026-01-01T00:00:00.000Z" };
const stateSessions = [
  {},
  { aiSession: stateRun },
  { aiSession: stateRun, agentHook: { state: "running", origin: "submit", at: 1_000, aiSession: stateRun } },
  { aiSession: stateRun, agentHook: { state: "finished", origin: "stop", at: 1_000, aiSession: { ...stateRun } } },
  { aiSession: stateRun, aiPendingDoneMode: "stale-background",
    agentHook: { state: "finished", origin: "stop", at: 1_000, aiSession: stateRun } },
  { aiSession: stateRun, aiPendingDoneMode: "cursor-turn-settle",
    agentHook: { state: "finished", origin: "stop", at: 1_000, aiSession: stateRun } },
  { aiSession: stateRun, agentLifecycleGeneration: 2, aiSubmitEnters: [{ at: 2_000, generation: 2, consumed: false }],
    agentHook: { state: "waiting", origin: "prompt", at: 1_000, aiSession: stateRun, generation: 2 } },
  { aiSession: stateRun, agentLifecycleGeneration: 2, aiSubmitEnters: [{ at: 2_000, generation: 1, consumed: false }],
    agentHook: { state: "waiting", origin: "message", at: 1_000, aiSession: stateRun, generation: 2 } },
  // An in-TUI conversation switch moved the lifecycle on: the record is the previous conversation's.
  { aiSession: stateRun, agentLifecycleGeneration: 3,
    agentHook: { state: "waiting", origin: "message", at: 1_000, aiSession: stateRun, generation: 2 } },
];
check("structuredState delegates to agent-activity-lib.js structuredStateFor with the adapter's stateRules",
  AGENT_KINDS.every((kind) => stateSessions.every((session) => isDeepStrictEqual(
    ADAPTERS[kind].structuredState(session), activityLib.structuredStateFor(leafStateRules[kind], session)))));
check("structuredState: a deferred done mode voids the record only for the kind that defers it",
  ADAPTERS.claude.structuredState(stateSessions[4]) === null && ADAPTERS.codex.structuredState(stateSessions[4])?.state === "finished" &&
    ADAPTERS.cursor.structuredState(stateSessions[5]) === null && ADAPTERS.claude.structuredState(stateSessions[5])?.state === "finished");
check("structuredState: a record from an older lifecycle generation of the same run is no verdict; the current one's is",
  AGENT_KINDS.every((kind) => ADAPTERS[kind].structuredState(stateSessions[8]) === null &&
    ADAPTERS[kind].structuredState(stateSessions[7])?.state === "waiting"));

// The sample runAgentScreenSample computed inline before 4.26, copied verbatim
// (only `session` is a fixture and the footer window a constant), against which
// screenState must make the same verdict, evidence, rows and hold end.
const {
  agentFooterHasInputChrome, agentFooterParked, agentFooterShowsPendingDialog, agentViewFooterLines,
  agentViewMidFrame, claudeFooterApiErrorStop, claudeWorkflowRows, claudeWorkflowRowsAdvanced,
  claudeWorkflowRowsPending,
} = activityLib;
const SCREEN_FOOTER_ROWS = 12;
function referenceScreenSample(view, kind, rows) {
  const session = { aiSession: { kind }, aiWorkflowRows: null, aiWorkflowLive: { fixture: true } };
  if (rows) session.aiWorkflowRows = { aiSession: session.aiSession, rows };
  const footer = agentViewFooterLines(view, SCREEN_FOOTER_ROWS).join("\n");
  const inputChrome = agentFooterHasInputChrome(view.lines.join("\n"), {
    footerRows: SCREEN_FOOTER_ROWS,
  });
  const previousRows =
    session.aiWorkflowRows?.aiSession === session.aiSession ? session.aiWorkflowRows.rows : null;
  let workflowAdvanced = false;
  let apiErrorStop = null;
  if (!agentViewMidFrame(view)) {
    if (session.aiSession.kind === "claude") apiErrorStop = claudeFooterApiErrorStop(view.lines);
    const workflowRows = claudeWorkflowRows(view.lines);
    workflowAdvanced = claudeWorkflowRowsAdvanced(previousRows, workflowRows);
    session.aiWorkflowRows = { aiSession: session.aiSession, rows: workflowRows };
    const finished = (rows) => Array.isArray(rows) && rows.length > 0 && !claudeWorkflowRowsPending(rows);
    if (inputChrome && finished(previousRows) && (finished(workflowRows) || !workflowRows.length)) {
      session.aiWorkflowLive = null;
    }
  }
  return {
    verdict: classifyAgentFooter(footer),
    evidence: {
      inputChrome,
      pendingDialog: agentFooterShowsPendingDialog(footer),
      parked: agentFooterParked(footer),
      workflowAdvanced,
      apiErrorStop,
    },
    rows: session.aiWorkflowRows?.rows ?? null,
    holdEnded: session.aiWorkflowLive === null,
  };
}
const RULE = "─".repeat(40);
const box = (...below) => [RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)", ...below];
const workflowRow = (done, elapsed) => `  ◯ fixture-audit  ${"▰".repeat(done)}${"▱".repeat(12 - done)}  ${done}/12 · ${elapsed} · ↓ 2.3m tokens`;
const rowsOf = (lines) => claudeWorkflowRows(lines);
const screenViews = [
  { lines: [] },
  { lines: ["✻ Thinking… (esc to interrupt)"] },
  { lines: ["Do you want to proceed?", "❯ 1. Yes", "  2. No"] },
  { lines: ["› fix the fixture", "", "■ Conversation interrupted - tell the model what to do differently."] },
  { lines: ["• Starting MCP servers (2/6): fixture-a, fixture-b (0s • esc to interrupt)", "", "› Ask Codex to do anything"] },
  { lines: ["  add a follow-up", "  ctrl+c to stop"] },
  { lines: ["✻ Waiting for 1 dynamic workflow to finish", "", ...box(workflowRow(5, "41m15s"))] },
  { lines: ["dialog waiting · Showing detailed transcript · ? for shortcuts"] },
  { lines: ["⏺ API Error: Your computer went to sleep mid-response. The response was cut", "  short.",
    "✻ Cogitated for 8h 54m 57s", ...box("  ? for shortcuts")] },
  { lines: [...box(workflowRow(6, "41m16s"))] },
  { lines: [...box(workflowRow(12, "41m20s"))] },
  { lines: [...box("  ? for shortcuts")] },
  { lines: [...box(workflowRow(6, "41m16s"))], syncOutput: true },
  { lines: ["✻ Thinking… (esc to interrupt)", "", ""], alt: true, cursorRow: 2, cursorCol: 0 },
  // The box above the footer window (an agents panel under it): found in the whole viewport.
  { lines: [...box("  ? for shortcuts", ...Array.from({ length: 12 }, (_, i) => `  ⎿ fixture agent ${i + 1} · 1m 0${i % 10}s`))] },
];
const previousRowSets = [null, [], rowsOf(box(workflowRow(5, "41m15s"))), rowsOf(box(workflowRow(12, "41m20s")))];
const screenMismatches = [];
const screenCovered = new Set();
for (const kind of AGENT_KINDS) {
  for (const [v, view] of screenViews.entries()) {
    for (const [p, previousRows] of previousRowSets.entries()) {
      const want = referenceScreenSample(view, kind, previousRows);
      for (const [name, value] of Object.entries(want.evidence)) if (value) screenCovered.add(name);
      if (want.holdEnded) screenCovered.add("holdEnded");
      if (agentViewMidFrame(view)) screenCovered.add("midFrame");
      const got = ADAPTERS[kind].screenState(view, { previousRows, footerRows: SCREEN_FOOTER_ROWS });
      const same = got.verdict === want.verdict && isDeepStrictEqual(got.evidence, want.evidence) &&
        isDeepStrictEqual(got.workflowRows === null ? previousRows : got.workflowRows, want.rows) &&
        got.workflowHoldEnded === want.holdEnded && (got.workflowRows === null) === agentViewMidFrame(view) &&
        isDeepStrictEqual(got, activityLib.readAgentScreen(view, { previousRows, footerRows: SCREEN_FOOTER_ROWS }, leafStateRules[kind]));
      if (!same) screenMismatches.push(`${kind} view ${v} previous ${p}`);
    }
  }
}
const screenBranches = ["inputChrome", "pendingDialog", "parked", "workflowAdvanced", "apiErrorStop", "holdEnded", "midFrame"];
check("screenState makes runAgentScreenSample's pre-4.26 sample (verdict, evidence, rows kept on a mid frame, hold end) for every kind",
  screenMismatches.length === 0 && screenBranches.every((name) => screenCovered.has(name)),
  [...screenMismatches, ...screenBranches.filter((name) => !screenCovered.has(name)).map((name) => `no fixture for ${name}`)].join(", "));
const samples = (view) => Object.fromEntries(AGENT_KINDS.map((kind) => [kind, ADAPTERS[kind].screenState(view, { footerRows: SCREEN_FOOTER_ROWS })]));
const interruptedSample = samples(screenViews[3]);
const dialogSample = samples(screenViews[2]);
const mcpSample = samples(screenViews[4]);
const apiErrorSample = samples(screenViews[8]);
check("screenState: screen-only verdicts are low confidence per the kind's rules (an interrupt everywhere, Codex/Cursor waits, Codex's MCP row)",
  AGENT_KINDS.every((kind) => interruptedSample[kind].screenOnly && interruptedSample[kind].confidence === "low") &&
    dialogSample.claude.verdict === "waiting" && !dialogSample.claude.screenOnly && dialogSample.claude.confidence === "medium" &&
    dialogSample.codex.screenOnly && dialogSample.cursor.screenOnly &&
    mcpSample.codex.screenOnly && !mcpSample.claude.screenOnly && !mcpSample.cursor.screenOnly,
  JSON.stringify(Object.fromEntries(AGENT_KINDS.map((kind) =>
    [kind, [interruptedSample, dialogSample, mcpSample].map((sample) => `${sample[kind].verdict}:${sample[kind].confidence}`)]))));
const busySample = samples(screenViews[1]);
const parkedSample = samples(screenViews[6]);
check("screenState: a running screen is turn-start screen-only for Codex and Cursor (no hook reports their turn start), never Claude's",
  ["codex", "cursor"].every((kind) => busySample[kind].turnStartScreenOnly === true && parkedSample[kind].turnStartScreenOnly === true &&
    dialogSample[kind].turnStartScreenOnly === false && interruptedSample[kind].turnStartScreenOnly === false) &&
    [busySample, parkedSample, dialogSample, interruptedSample].every((sample) => sample.claude.turnStartScreenOnly === false),
  JSON.stringify(Object.fromEntries(AGENT_KINDS.map((kind) => [kind, [busySample, parkedSample].map((sample) => sample[kind].turnStartScreenOnly)]))));
check("screenState: only Claude reads the API-error stop row",
  apiErrorSample.claude.evidence.apiErrorStop?.message?.startsWith("API Error:") &&
    apiErrorSample.codex.evidence.apiErrorStop === null && apiErrorSample.cursor.evidence.apiErrorStop === null);
const launchInputs = { claude: { effort: "high" }, codex: { effort: "high", codexPermission: "sandbox" }, cursor: { model: "fixture-model", effort: "high" } };
check("launchArgv delegates to agent-launch.js buildAgentLaunchArgv with the adapter's provider",
  AGENT_KINDS.every((kind) => isDeepStrictEqual(
    ADAPTERS[kind].launchArgv({ ...launchInputs[kind], prompt: "review the fixture" }),
    agentLaunch.buildAgentLaunchArgv({ ...launchInputs[kind], provider: kind, prompt: "review the fixture" }),
  )));
const resumeRoot = path.join(tmp, "resume-root");
fs.mkdirSync(resumeRoot);
const resumeSpecs = [
  { provider: "claude", sessionId: "0a1b2c3d-1111-4222-8333-444455556666", cwd: tmp, effort: "high", permissionMode: "default" },
  { provider: "codex", sessionId: "0a1b2c3d-1111-4222-8333-444455557777", cwd: tmp },
  { provider: "cursor", sessionId: "0a1b2c3d-1111-4222-8333-444455558888", cwd: tmp, permissionMode: "force" },
];
check("resumeArgv delegates to agent-resume.js buildAgentResumeLaunch",
  resumeSpecs.every((spec) => isDeepStrictEqual(
    ADAPTERS[spec.provider].resumeArgv(spec, { transcriptRoot: resumeRoot, assumeYolo: false }),
    buildAgentResumeLaunch(spec, { transcriptRoot: resumeRoot, assumeYolo: false }),
  )));
const binPaths = viewerPaths("/fixture/rv/bin", { realAgent: "/fixture/real/agent", nodeExecPath: "/fixture/node", locale: "en_US.UTF-8" });
const rendered = renderViewerBinFiles({ paths: binPaths, codexEffort: "high" });
const hooks = Object.fromEntries(AGENT_KINDS.map((kind) => [kind, ADAPTERS[kind].hookConfig({ paths: binPaths, codexEffort: "high" })]));
check("hookConfig: the events each kind's registration file names (viewer-bin.js)",
  isDeepStrictEqual(hooks.claude.events, ["SessionStart", "Stop", "UserPromptSubmit", "StopFailure", "Notification"]) &&
    isDeepStrictEqual(hooks.codex.events, ["SessionStart", "Stop"]) &&
    isDeepStrictEqual(hooks.cursor.events, ["sessionStart", "stop", "beforeSubmitPrompt"]),
  JSON.stringify(Object.fromEntries(AGENT_KINDS.map((kind) => [kind, hooks[kind].events]))));
check("hookConfig: each kind's files are renderViewerBinFiles's bytes and modes, its registration among them",
  AGENT_KINDS.every((kind) => hooks[kind].files.size >= 3 && [...hooks[kind].files].every(([rel, entry]) =>
    rendered.get(rel)?.text === entry.text && rendered.get(rel)?.mode === entry.mode)) &&
    hooks.claude.files.has("claude-hooks.json") && hooks.codex.files.has("codex") &&
    hooks.cursor.files.has(path.join("cursor-plugin", "hooks", "hooks.json")));
check("hookConfig passes the Codex config through (the configured effort lands in the wrapper)",
  hooks.codex.files.get("codex").text.includes("model_reasoning_effort") &&
    !ADAPTERS.codex.hookConfig({ paths: binPaths }).files.get("codex").text.includes("model_reasoning_effort"));
check("nativePath: Codex's is the npm-launcher resolver, Claude's and Cursor's are the identity",
  ADAPTERS.codex.nativePath === codexLeaf.nativeCodexPath &&
    ADAPTERS.claude.nativePath("/fixture/bin/claude") === "/fixture/bin/claude" &&
    ADAPTERS.cursor.nativePath("/fixture/bin/agent") === "/fixture/bin/agent");
check("stores: each adapter exposes its own store functions",
  ADAPTERS.claude.stores.sessionsDir === claudeSessionsDir && ADAPTERS.claude.stores.transcriptTrustRoot === claudeTranscriptTrustRoot &&
    ADAPTERS.codex.stores.stateDb === codexStateDb && ADAPTERS.codex.stores.home === codexHome &&
    ADAPTERS.cursor.stores.chatRoot === cursorChatRoot && ADAPTERS.cursor.stores.projectsRoot === cursorProjectsRoot);

// ---------------------------------------------------------------- (c) grammar
const parseCases = [
  [parseClaudeVersion, "2.1.288 (Claude Code)\n", "2.1.288"],
  [parseClaudeVersion, "2.1.300", "2.1.300"],
  [parseClaudeVersion, "notice: update available\n2.2.0-beta.1 (Claude Code)", "2.2.0-beta.1"],
  [parseClaudeVersion, "codex-cli 0.164.0", null],
  [parseClaudeVersion, "", null],
  [parseCodexVersion, "codex-cli 0.164.0\n", "0.164.0"],
  [parseCodexVersion, "codex 0.165.0-alpha.2", "0.165.0-alpha.2"],
  [parseCodexVersion, "0.164.0", null],
  [parseCodexVersion, "2.1.288 (Claude Code)", null],
  [parseCursorVersion, "2026.10.14-941492e\n", "2026.10.14-941492e"],
  [parseCursorVersion, "2026.11.2", "2026.11.2"],
  [parseCursorVersion, "1.2.3", null],
  [parseCursorVersion, undefined, null],
];
const badParse = parseCases.filter(([parse, text, expected]) => parse(text) !== expected);
check("each CLI's --version grammar (its real shape, a banner line, a pre-release; another CLI's shape is not it)",
  badParse.length === 0, badParse.map(([, text]) => JSON.stringify(text)).join(", "));
const compareCases = [
  ["0.164.0", "0.161.0", 1], ["0.161", "0.161.0", 0], ["0.9.0", "0.10.0", -1], ["2.1.288", "2.1.288", 0],
  ["2026.10.14-941492e", "2026.10.14", 0], ["2026.10.15-aaaaaaa", "2026.10.14-bbbbbbb", 1],
  ["0.165.0-alpha.1", "0.164.0", 1], ["v1.2.3", "1.2.3", 0], ["unknown", "1.0.0", null], [null, "1.0.0", null],
];
const badCompare = compareCases.filter(([a, b, expected]) => compareAgentVersions(a, b) !== expected);
check("compareAgentVersions: numeric cores, a build or pre-release suffix ignored, null when either is unknown",
  badCompare.length === 0, badCompare.map(([a, b]) => `${a} vs ${b}`).join(", "));
const table = { always: { since: null }, later: { since: "1.2.0" }, never: { since: false } };
check("agentCapabilities: since null is always, a floor needs the version, false is never, an unknown version is null at a floor",
  isDeepStrictEqual(agentCapabilities(table, "1.1.9"), { always: true, later: false, never: false }) &&
    isDeepStrictEqual(agentCapabilities(table, "1.2.0"), { always: true, later: true, never: false }) &&
    isDeepStrictEqual(agentCapabilities(table, null), { always: true, later: null, never: false }));
check("every adapter's capabilities() at its tested version has every needed capability (no false)",
  AGENT_KINDS.every((kind) => {
    const caps = ADAPTERS[kind].capabilities(SUPPORTED[kind].testedMax);
    return Object.entries(ADAPTERS[kind].capabilityTable).every(([name, entry]) => !entry.needed || caps[name] === true);
  }) && ADAPTERS.cursor.capabilities("2026.10.14").fork === false);

// ---------------------------------------------------------------- (d) levels
check("SUPPORTED: every kind has testedMin <= testedMax, seeded from the pins and the installed CLIs",
  AGENT_KINDS.every((kind) => compareAgentVersions(SUPPORTED[kind].testedMin, SUPPORTED[kind].testedMax) <= 0) &&
    SUPPORTED.claude.testedMax === "2.1.288" && SUPPORTED.codex.testedMin === "0.161.0" && Object.isFrozen(SUPPORTED) &&
    isDeepStrictEqual([...SUPPORT_LEVELS], ["ok", "untested", "degraded"]));
const floorMatrix = { ...SUPPORTED, codex: { testedMin: "0.161.0", testedMax: "0.164.0", degradedBelow: "0.155.0" } };
const capTable = { hooks: { since: "0.160.0", needed: true }, fork: { since: "0.163.0", needed: false } };
const levelCases = [
  // [label, kind, version, options, level, reason fragment]
  ["the tested Claude", "claude", "2.1.288", {}, "ok", "is tested (2.1.288)"],
  ["a Claude auto-update past the tested max", "claude", "2.1.300", {}, "untested", "newer than the tested 2.1.288"],
  ["an older Claude", "claude", "2.1.200", {}, "untested", "older than the tested 2.1.288"],
  ["a Claude whose --version timed out", "claude", null, { versionReason: "Claude Code --version timed out after 2 s" }, "untested", "timed out"],
  ["an unknown version with no reason", "claude", null, {}, "untested", "version unknown"],
  ["an unparsable version", "codex", "garbled", {}, "untested", "version unknown"],
  ["Codex inside the range", "codex", "0.162.5", {}, "ok", "0.161.0 to 0.164.0"],
  ["Codex at the tested min", "codex", "0.161.0", {}, "ok", "is tested"],
  ["Codex at the tested max", "codex", "0.164.0", {}, "ok", "is tested"],
  ["Codex past the tested max", "codex", "0.170.0", {}, "untested", "newer than the tested 0.164.0"],
  ["Codex below the floor", "codex", "0.150.0", { matrix: floorMatrix }, "degraded", "known-broken floor 0.155.0"],
  ["Codex between the floor and the tested min", "codex", "0.158.0", { matrix: floorMatrix }, "untested", "older than"],
  ["an unknown version is never degraded by a floor", "codex", null, { matrix: floorMatrix }, "untested", "version unknown"],
  ["a needed capability missing", "codex", "0.162.0", { capabilityTable: { hooks: { since: "0.163.0", needed: true } } }, "degraded", "lacks hooks (since 0.163.0)"],
  ["an optional capability missing", "codex", "0.162.0", { capabilityTable: capTable }, "ok", "is tested"],
  ["an unknown version is never degraded by a capability floor", "codex", null, { capabilityTable: capTable }, "untested", "version unknown"],
  ["the installed Cursor build", "cursor", "2026.10.14-941492e", {}, "ok", "is tested"],
  ["another build of the same Cursor day", "cursor", "2026.10.14-0c0ffee", {}, "ok", "is tested"],
  ["a newer Cursor", "cursor", "2026.11.02-abc1234", {}, "untested", "newer than"],
  ["a kind with no tested range", "claude", "2.1.288", { matrix: {} }, "untested", "no tested range"],
  ["an unknown kind", "vim", "9.1.0", {}, "untested", "unknown agent kind"],
  ["a degraded store degrades a tested version", "codex", "0.164.0", { store: { level: "degraded", reason: "threads lacks cwd" } }, "degraded", "is tested (0.161.0 to 0.164.0); threads lacks cwd"],
  ["a degraded store degrades an unknown version", "claude", null, { store: { level: "degraded", reason: "map lacks procStart" } }, "degraded", "map lacks procStart"],
  ["an untested store lifts ok to untested", "codex", "0.164.0", { store: { level: "untested", reason: "state_6.sqlite" } }, "untested", "state_6.sqlite"],
  ["a store with no evidence changes nothing", "codex", "0.164.0", { store: { level: null, reason: "no db" } }, "ok", "is tested"],
  ["an ok store changes nothing", "claude", "2.1.300", { store: { level: "ok", reason: "fine" } }, "untested", "newer than"],
];
for (const [label, kind, version, options, level, fragment] of levelCases) {
  const got = supportLevel(kind, version, options);
  check(`supportLevel: ${label} -> ${level}`, got.level === level && String(got.reason).includes(fragment), JSON.stringify(got));
}
check("describeAgentSupport: {version, level, reason} from a version result and a store",
  isDeepStrictEqual(Object.keys(describeAgentSupport("codex", { versionResult: { version: "0.170.0", reason: null } })), ["version", "level", "reason"]) &&
    describeAgentSupport("codex", { versionResult: { version: null, reason: "Codex --version timed out after 2 s" } }).level === "untested" &&
    describeAgentSupport("codex", { versionResult: null }).reason === "Codex version unknown");

// ---------------------------------------------------------------- (e) fake CLIs
const cliDir = path.join(tmp, "cli");
fs.mkdirSync(cliDir);
const calls = (name) => {
  try {
    return fs.readFileSync(path.join(cliDir, `${name}.calls`), "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};
// A fake CLI: counts its runs, then prints `body` (shell).
function fakeCli(name, body) {
  const file = path.join(cliDir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho run >> '${path.join(cliDir, `${name}.calls`)}'\n${body}\n`, { mode: 0o755 });
  return file;
}
const fakeClaude = fakeCli("claude", "echo '2.1.300 (Claude Code)'");
const fakeCodex = fakeCli("codex", "echo 'codex-cli 0.170.0'");
const fakeCursor = fakeCli("agent", "echo '2026.11.02-abc1234'");
const fakeGarbage = fakeCli("garbage", "echo 'hello there'");
const fakeExit = fakeCli("exit3", "echo 'broken install' >&2\nexit 3");
const fakeStderr = fakeCli("stderr", "echo '2.1.288 (Claude Code)' >&2");
const fakeSlow = fakeCli("slow", "exec sleep 5");
const fakeEnv = fakeCli("envdump", `env > '${path.join(cliDir, "env.txt")}'\necho '2.1.288 (Claude Code)'`);

clearAgentVersionCache();
const platform = createPlatform();
const first = await readAgentVersion("claude", { binary: fakeClaude, platform });
check("readAgentVersion: a fake Claude's version, parsed from its output",
  first.version === "2.1.300" && first.raw === "2.1.300 (Claude Code)" && first.reason === null && first.cached === false &&
    first.binary === fakeClaude && first.path === fakeClaude && calls("claude") === 1, JSON.stringify(first));
check("readAgentVersion runs the CLI through the platform adapter (counted by command)",
  platform.spawnCounts().claude === 1, JSON.stringify(platform.spawnCounts()));
const second = await readAgentVersion("claude", { binary: fakeClaude, platform });
check("a second read of the unchanged binary is cached (no spawn)",
  second.cached === true && second.version === "2.1.300" && calls("claude") === 1);
check("cachedAgentVersion: the last read for the kind", cachedAgentVersion("claude")?.version === "2.1.300" && cachedAgentVersion("codex") === null);
const linkDir = path.join(tmp, "links");
fs.mkdirSync(linkDir);
fs.symlinkSync(fakeClaude, path.join(linkDir, "claude"));
const viaLink = await readAgentVersion("claude", { binary: path.join(linkDir, "claude"), platform });
check("a symlink to the same binary hits the same cache entry (keyed by realpath)",
  viaLink.cached === true && viaLink.binary === path.join(linkDir, "claude") && calls("claude") === 1);
const later = new Date(Date.now() + 60_000);
fs.utimesSync(fakeClaude, later, later);
const touched = await readAgentVersion("claude", { binary: fakeClaude, platform });
check("a changed mtime misses the cache and reads again", touched.cached === false && touched.version === "2.1.300" && calls("claude") === 2);
// An installer replaces the file (a new inode), here with the same size and
// the old mtime: the stamp's inode still misses.
fs.writeFileSync(`${fakeClaude}.new`, fs.readFileSync(fakeClaude, "utf8").replace("2.1.300", "2.1.301"), { mode: 0o755 });
fs.utimesSync(`${fakeClaude}.new`, later, later);
fs.renameSync(`${fakeClaude}.new`, fakeClaude);
const rewritten = await readAgentVersion("claude", { binary: fakeClaude, platform });
check("a reinstall that keeps the size and mtime still misses (the inode is in the stamp)",
  rewritten.cached === false && rewritten.version === "2.1.301" && calls("claude") === 3, JSON.stringify(rewritten));
clearAgentVersionCache();
const together = await Promise.all([1, 2, 3].map(() => readAgentVersion("claude", { binary: fakeClaude, platform })));
check("concurrent reads of one binary share one spawn",
  together.every((result) => result.version === "2.1.301") && calls("claude") === 4);
const codexRead = await readAgentVersion("codex", { binary: fakeCodex, platform });
const cursorRead = await readAgentVersion("cursor", { binary: fakeCursor, platform });
check("fake Codex and Cursor versions parse with their own grammar",
  codexRead.version === "0.170.0" && cursorRead.version === "2026.11.02-abc1234" &&
    supportLevel("codex", codexRead.version).level === "untested" && supportLevel("cursor", cursorRead.version).level === "untested");
const garbage = await readAgentVersion("codex", { binary: fakeGarbage, platform });
const garbageAgain = await readAgentVersion("codex", { binary: fakeGarbage, platform });
check("unrecognised output: version null with a reason and the raw line; deterministic, so cached",
  garbage.version === null && /unrecognised Codex --version output/.test(garbage.reason) && garbage.raw === "hello there" &&
    garbageAgain.cached === true && calls("garbage") === 1, JSON.stringify(garbage));
const exited = await readAgentVersion("claude", { binary: fakeExit, platform });
check("a non-zero exit: version null, the status in the reason",
  exited.version === null && exited.reason === "Claude Code --version exited 3" && exited.raw === "broken install", JSON.stringify(exited));
const exitedAgain = await readAgentVersion("claude", { binary: fakeExit, platform });
check("a non-zero exit is the CLI's answer, so cached (no second spawn)", exitedAgain.cached === true && calls("exit3") === 1);
// 126/127: the CLI's interpreter (or a command it runs) was not found or not
// executable, a PATH or install problem the next read may not have.
const fake127 = fakeCli("exit127", "echo 'env: fakeinterp: No such file or directory' >&2\nexit 127");
const fake126 = fakeCli("exit126", "exit 126");
const first127 = await readAgentVersion("claude", { binary: fake127, platform });
const again127 = await readAgentVersion("claude", { binary: fake127, platform });
await readAgentVersion("claude", { binary: fake126, platform });
const again126 = await readAgentVersion("claude", { binary: fake126, platform });
check("an exit 127 or 126 is not cached: the next read spawns again",
  first127.version === null && first127.reason === "Claude Code --version exited 127" && again127.cached === false &&
    calls("exit127") === 2 && again126.cached === false && again126.reason === "Claude Code --version exited 126" && calls("exit126") === 2,
  JSON.stringify(again127));
// A node-script CLI (`#!/usr/bin/env node`) under launchd's short PATH: here a
// `#!/usr/bin/env fakeinterp` CLI whose interpreter lives only beside it, read
// through a symlink from another dir and with a server PATH that lacks both.
const interpDir = path.join(tmp, "interp-cli");
fs.mkdirSync(interpDir);
fs.writeFileSync(path.join(interpDir, "fakeinterp"), "#!/bin/sh\nexec /bin/sh \"$@\"\n", { mode: 0o755 });
fs.writeFileSync(path.join(interpDir, "claude"), "#!/usr/bin/env fakeinterp\necho '2.1.288 (Claude Code)'\n", { mode: 0o755 });
const interpLinkDir = path.join(tmp, "interp-link");
fs.mkdirSync(interpLinkDir);
fs.symlinkSync(path.join(interpDir, "claude"), path.join(interpLinkDir, "claude"));
const bareServerEnv = { HOME: path.join(tmp, "interp-home"), PATH: "/usr/bin:/bin" };
const control = childProcess.spawnSync(path.join(interpLinkDir, "claude"), ["--version"], { env: bareServerEnv, encoding: "utf8" });
check("(control) the fakeinterp CLI exits 127 under the bare server PATH", control.status === 127, `status ${control.status}`);
const viaInterp = await readAgentVersion("claude", { binary: path.join(interpLinkDir, "claude"), platform, env: bareServerEnv });
check("a '#!/usr/bin/env fakeinterp' CLI whose interpreter lives only beside it reads its version (PATH leads with its realpath dir)",
  viaInterp.version === "2.1.288" && viaInterp.reason === null, JSON.stringify(viaInterp));
const fromStderr = await readAgentVersion("claude", { binary: fakeStderr, platform });
check("a version printed on stderr still parses", fromStderr.version === "2.1.288");
const spawnsBefore = JSON.stringify(platform.spawnCounts());
const missing = await readAgentVersion("cursor", { binary: path.join(cliDir, "absent"), platform });
const relative = await readAgentVersion("cursor", { binary: "agent", platform });
const notInstalled = await readAgentVersion("codex", { binary: "", platform });
const unknownKind = await readAgentVersion("vim", { binary: fakeClaude, platform });
check("missing, relative, not installed and unknown kinds: a reason, no spawn",
  /not found at/.test(missing.reason) && /not absolute/.test(relative.reason) && notInstalled.reason === "Codex is not installed" &&
    unknownKind.reason === "unknown agent kind" && [missing, relative, notInstalled, unknownKind].every((result) => result.version === null) &&
    JSON.stringify(platform.spawnCounts()) === spawnsBefore);
check("VERSION_TIMEOUT_MS is 2 s", VERSION_TIMEOUT_MS === 2000);
let started = Date.now();
const slow = await readAgentVersion("claude", { binary: fakeSlow, platform });
const slowMs = Date.now() - started;
check("a CLI that sleeps past the 2 s timeout: version null, a timeout reason, back in about 2 s",
  slow.version === null && slow.reason === "Claude Code --version timed out after 2 s" && slowMs >= 1900 && slowMs < 3500,
  `${slowMs} ms ${JSON.stringify(slow)}`);
started = Date.now();
const slowAgain = await readAgentVersion("claude", { binary: fakeSlow, platform, timeoutMs: 200 });
check("a timeout is never cached (the next read spawns again)",
  slowAgain.cached === false && calls("slow") === 2 && /timed out after 0.2 s/.test(slowAgain.reason) && Date.now() - started < 1500);
check("a timed-out version is untested, never degraded",
  describeAgentSupport("claude", { versionResult: slow }).level === "untested" &&
    describeAgentSupport("claude", { versionResult: slow }).reason === slow.reason);
await readAgentVersion("claude", {
  binary: fakeEnv, platform,
  env: { HOME: "/fixture-home/ada", PATH: "/usr/bin:/bin", REPORT_VIEWER_PROBE_SECRET: "fixture-secret", ANTHROPIC_API_KEY: "fixture-key" },
});
const childEnv = fs.readFileSync(path.join(cliDir, "env.txt"), "utf8");
check("the CLI gets a minimal env (HOME, PATH), no app key or secret",
  childEnv.includes("HOME=/fixture-home/ada") && !childEnv.includes("REPORT_VIEWER_PROBE_SECRET") && !childEnv.includes("ANTHROPIC_API_KEY"));
const wantPath = [...new Set([fs.realpathSync(cliDir), path.dirname(process.execPath), "/usr/bin", "/bin"])].join(path.delimiter);
check("the CLI's PATH: its realpath dir, then node's, then the server's",
  childEnv.split("\n").includes(`PATH=${wantPath}`), childEnv.split("\n").find((line) => line.startsWith("PATH=")));

// An npm-global Codex: the launcher must not run; its native binary answers.
const target = codexLeaf.CODEX_NATIVE_TARGETS[`${process.platform}-${process.arch}`];
function npmCodexLayout(dir, { launcherText, nativeText, hoisted = true }) {
  const root = path.join(dir, "lib", "node_modules", "@openai", "codex");
  const write = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  write(path.join(root, "package.json"), JSON.stringify({ name: "@openai/codex", type: "module" }));
  write(path.join(root, "bin", "codex.js"), launcherText, 0o755);
  const platformRoot = hoisted ? path.join(root, "node_modules", "@openai", `codex-${process.platform}-${process.arch}`) : root;
  if (hoisted) write(path.join(platformRoot, "package.json"), JSON.stringify({ name: `@openai/codex-${process.platform}-${process.arch}` }));
  const native = path.join(platformRoot, "vendor", target, "bin", "codex");
  write(native, nativeText, 0o755);
  const launcher = path.join(dir, "bin", "codex");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.symlinkSync(path.join("..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"), launcher);
  return { launcher, root: fs.realpathSync(root), native: fs.realpathSync(native) };
}
if (target) {
  const marker = path.join(tmp, "npm-version", "launcher-ran");
  const npm = npmCodexLayout(path.join(tmp, "npm-version"), {
    launcherText: `#!/bin/sh\ntouch '${marker}'\necho 'codex-cli 9.9.9'\n`,
    nativeText: "#!/bin/sh\necho 'codex-cli 0.163.0'\n",
  });
  const viaNative = await readAgentVersion("codex", { binary: npm.launcher, platform });
  check("Codex's npm launcher is read through its native binary (no Node start)",
    viaNative.version === "0.163.0" && viaNative.path === npm.native && viaNative.binary === npm.launcher && !fs.existsSync(marker),
    JSON.stringify(viaNative));
}

// ---------------------------------------------------------------- (f) env table
// Reference functions: each site's expression from before it switched to the
// adapter, copied verbatim (they read process.env and os.homedir() as the sites
// did). A switched site must keep producing exactly these. The realpath a site
// takes stays at the site.

// agent-recovery.js readTrustedClaudePidMap: the PID map follows the profile.
function refRecoveryClaudePidMapFile(profile, pid) {
  if (profile !== undefined &&
      (typeof profile !== "string" || !path.isAbsolute(profile))) return null;
  const claudeHome = profile === undefined
    ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")
    : profile;
  return path.join(claudeHome, "sessions", `${pid}.json`);
}
// agent-recovery.js discoverClaudeResume: the projects root, never the profile.
function refRecoveryClaudeProjectsRoot() {
  const claudeHome =
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

  const projectsRoot = path.resolve(
    process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT ||
      path.join(claudeHome, "projects"),
  );
  return projectsRoot;
}
// agent-recovery.js readCodexThreadState.
function refRecoveryCodexStateDb() {
  const codexStateDb = path.resolve(
    process.env.REPORT_VIEWER_CODEX_STATE_DB ||
      path.join(
        process.env.CODEX_SQLITE_HOME ||
          process.env.CODEX_HOME ||
          path.join(os.homedir(), ".codex"),
        "state_5.sqlite",
      ),
  );
  return codexStateDb;
}
// agent-recovery.js discoverCodexResume (before its realpathSync).
function refRecoveryCodexRoot() {
  return path.resolve(
    process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT ||
      path.join(
        process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
        "sessions",
      ),
  );
}
// agent-recovery.js discoverCursorResume (before its realpathSync).
function refRecoveryCursorChatRoot() {
  return path.resolve(
    process.env.REPORT_VIEWER_CURSOR_CHAT_ROOT ||
      path.join(os.homedir(), ".cursor", "chats"),
  );
}
// agent-resume.js defaultCursorChatRoot.
function refResumeDefaultCursorChatRoot() {
  return path.resolve(
    process.env.REPORT_VIEWER_CURSOR_CHAT_ROOT ||
      path.join(os.homedir(), ".cursor", "chats"),
  );
}
// agent-resume.js defaultCursorProjectsRoot.
function refResumeDefaultCursorProjectsRoot() {
  return path.resolve(
    process.env.REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT ||
      path.join(os.homedir(), ".cursor", "projects"),
  );
}
// agent-resume.js defaultTranscriptRoot.
function refResumeDefaultTranscriptRoot(provider) {
  if (provider === "codex") {
    return path.resolve(
      process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT ||
        path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions"),
    );
  }
  if (provider === "cursor") {
    return refResumeDefaultCursorChatRoot();
  }
  return path.resolve(
    process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT ||
      path.join(
        process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
        "projects",
      ),
  );
}
// the window-descriptions plugin's window-description-digest.js defaultCodexIndexPath.
function refDigestDefaultCodexIndexPath() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "session_index.jsonl");
}
// the usage plugin's codex-credit-usage.js readCodexMonthlyCreditUsage `codexHome` default.
function refCreditUsageCodexHome({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
} = {}) {
  return codexHome;
}
// the usage plugin's poll (usage.js): readCodexMonthlyCreditUsage({ codexHome: … }).
function refServerUsageCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}
// the usage plugin's listCodexRollouts (usage.js; ignores CODEX_HOME).
function refServerListCodexRolloutsRoot() {
  const root = path.join(os.homedir(), ".codex", "sessions");
  return root;
}
// codex-runner.js createCodexStructuredRunner's login file (`env` is the
// runner's injected env).
function refRunnerAuthFile(env) {
  const authFile = path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), ".codex"), "auth.json");
  return authFile;
}

// The adapter expression each site switches to, with the defaults (process.env,
// os.homedir) or with `env`/`homedir` injected.
const PROFILES = [undefined, null, "/fixture/profiles/1-ada", "/fixture/profiles/2-ben/", "relative/profile", 42];
const pairs = [
  ["claudeSessionsDir(profile) / sessions/<pid>.json", "agent-recovery.js readTrustedClaudePidMap",
    () => PROFILES.map((profile) => refRecoveryClaudePidMapFile(profile, 4242)),
    (o) => PROFILES.map((profile) => {
      const dir = claudeSessionsDir(profile, o);
      return dir === null ? null : path.join(dir, "4242.json");
    })],
  ["claudeTranscriptTrustRoot()", "agent-recovery.js discoverClaudeResume", refRecoveryClaudeProjectsRoot, (o) => claudeTranscriptTrustRoot(o)],
  ["claudeTranscriptTrustRoot()", "agent-resume.js defaultTranscriptRoot(\"claude\")", () => refResumeDefaultTranscriptRoot("claude"), (o) => claudeTranscriptTrustRoot(o)],
  ["codexStateDb()", "agent-recovery.js readCodexThreadState", refRecoveryCodexStateDb, (o) => codexStateDb(o)],
  ["codexTranscriptRoot()", "agent-recovery.js discoverCodexResume", refRecoveryCodexRoot, (o) => codexTranscriptRoot(o)],
  ["codexTranscriptRoot()", "agent-resume.js defaultTranscriptRoot(\"codex\")", () => refResumeDefaultTranscriptRoot("codex"), (o) => codexTranscriptRoot(o)],
  ["cursorChatRoot()", "agent-recovery.js discoverCursorResume", refRecoveryCursorChatRoot, (o) => cursorChatRoot(o)],
  ["cursorChatRoot()", "agent-resume.js defaultCursorChatRoot", refResumeDefaultCursorChatRoot, (o) => cursorChatRoot(o)],
  ["cursorChatRoot()", "agent-resume.js defaultTranscriptRoot(\"cursor\")", () => refResumeDefaultTranscriptRoot("cursor"), (o) => cursorChatRoot(o)],
  ["cursorProjectsRoot()", "agent-resume.js defaultCursorProjectsRoot", refResumeDefaultCursorProjectsRoot, (o) => cursorProjectsRoot(o)],
  ["codexHome() + session_index.jsonl", "window-description-digest.js defaultCodexIndexPath", refDigestDefaultCodexIndexPath,
    (o) => path.join(codexHome(o), "session_index.jsonl")],
  ["codexHome()", "codex-credit-usage.js readCodexMonthlyCreditUsage default", () => refCreditUsageCodexHome(), (o) => codexHome(o)],
  ["codexHome()", "the usage plugin's poll (readCodexMonthlyCreditUsage call)", refServerUsageCodexHome, (o) => codexHome(o)],
  ["codexDefaultSessionsDir()", "the usage plugin's listCodexRollouts", refServerListCodexRolloutsRoot, (o) => codexDefaultSessionsDir(o)],
];

const ENV_AXES = {
  HOME: ["/fixture-home/ada", "/fixture-home/ben/"],
  CLAUDE_CONFIG_DIR: [undefined, "", "/fixture/claude-config", "relative/claude-config"],
  CODEX_HOME: [undefined, "", "/fixture/codex-home", "/fixture/codex-home-trailing/"],
  CODEX_SQLITE_HOME: [undefined, "", "/fixture/codex-sqlite"],
  REPORT_VIEWER_CODEX_STATE_DB: [undefined, "/fixture/state/override.sqlite", "relative/override.sqlite"],
  SCRIPTORIUM_CODEX_STATE_DB: [undefined, "/fixture/state/canonical.sqlite"],
  REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: [undefined, "/fixture/claude-transcripts"],
  REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT: [undefined, "/fixture/codex-transcripts"],
  REPORT_VIEWER_CURSOR_CHAT_ROOT: [undefined, "/fixture/cursor-chats"],
  REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT: [undefined, "/fixture/cursor-projects"],
};
function* combinations(axes) {
  const names = Object.keys(axes);
  const walk = function* (index, combo) {
    if (index === names.length) {
      yield { ...combo };
      return;
    }
    for (const value of axes[names[index]]) yield* walk(index + 1, { ...combo, [names[index]]: value });
  };
  yield* walk(0, {});
}
// The process.env the reference sites read (pre-2.12 config.js folded it): the
// canonical SCRIPTORIUM_ spelling lands in the REPORT_VIEWER_ one and is
// deleted (the canonical wins). The adapters' defaults read the env as launched
// (envWithRows resolves either spelling), and an injected env carries the
// internal names, as ENV and envWithRows hand them.
function folded(combo) {
  const out = { ...combo };
  if (out.SCRIPTORIUM_CODEX_STATE_DB !== undefined) out.REPORT_VIEWER_CODEX_STATE_DB = out.SCRIPTORIUM_CODEX_STATE_DB;
  delete out.SCRIPTORIUM_CODEX_STATE_DB;
  return out;
}
const savedEnv = Object.fromEntries(Object.keys(ENV_AXES).map((key) => [key, process.env[key]]));
function applyEnv(combo) {
  for (const key of Object.keys(ENV_AXES)) {
    if (combo[key] === undefined) delete process.env[key];
    else process.env[key] = combo[key];
  }
}
const mismatches = new Map(pairs.map((_, index) => [index, []]));
let combos = 0;
let homedirFollowsHome = true;
try {
  for (const combo of combinations(ENV_AXES)) {
    combos += 1;
    const old = folded(combo);
    applyEnv(old);
    if (os.homedir() !== combo.HOME) homedirFollowsHome = false;
    const wants = pairs.map(([, , reference]) => reference());
    applyEnv(combo);
    const env = Object.fromEntries(Object.entries(old).filter(([, value]) => value !== undefined));
    const injected = { env, homedir: () => env.HOME };
    pairs.forEach(([, , , adapter], index) => {
      const want = wants[index];
      const viaDefaults = adapter({});
      const viaInjection = adapter(injected);
      if (!isDeepStrictEqual(want, viaDefaults) || !isDeepStrictEqual(want, viaInjection)) {
        const list = mismatches.get(index);
        if (list.length < 3) list.push(`${JSON.stringify(combo)}: ${JSON.stringify(want)} vs ${JSON.stringify(viaDefaults)} / ${JSON.stringify(viaInjection)}`);
      }
    });
  }
} finally {
  applyEnv(savedEnv);
}
check("os.homedir() follows HOME, so the injected homedir is the same input the sites read", homedirFollowsHome);
pairs.forEach(([name, site], index) => {
  const list = mismatches.get(index);
  check(`env table: ${name} equals ${site} (${combos} env combinations, defaults and injected)`, list.length === 0, list.join(" | "));
});
// The runner's child env: its own HOME, CODEX_HOME, both, neither.
const runnerEnvs = [];
for (const HOME of [undefined, "", "/fixture-home/child"]) {
  for (const CODEX_HOME of [undefined, "", "/fixture/child-codex"]) {
    runnerEnvs.push(Object.fromEntries(Object.entries({ HOME, CODEX_HOME }).filter(([, value]) => value !== undefined)));
  }
}
const runnerMismatch = runnerEnvs.filter((env) =>
  refRunnerAuthFile(env) !== path.join(codexChildHome({ env }), "auth.json"));
check(`env table: codexChildHome({env}) + auth.json equals codex-runner.js createCodexStructuredRunner's login file (${runnerEnvs.length} child envs)`,
  runnerMismatch.length === 0, JSON.stringify(runnerMismatch));
check("the two Claude roots differ: the PID map follows a profile, the transcript trust root never does",
  claudeSessionsDir("/fixture/profiles/1-ada") === "/fixture/profiles/1-ada/sessions" &&
    claudeTranscriptTrustRoot({ env: {}, homedir: () => "/fixture-home/ada" }) === "/fixture-home/ada/.claude/projects" &&
    claudeConfigDir({ env: { CLAUDE_CONFIG_DIR: "/fixture/cfg" } }) === "/fixture/cfg" && claudeSessionsDir(null) === null);
check("the env tables restored the process env",
  Object.keys(ENV_AXES).every((key) => process.env[key] === savedEnv[key]));
// The switched root modules call the adapters: no env read, home-relative agent
// dir, fixed state db name or Codex resolver of their own is left to drift.
const SWITCHED_SITES = [
  "agent-recovery.js", "agent-resume.js", "plugins/window-descriptions/server/window-description-digest.js",
  "plugins/usage/server/codex-credit-usage.js", "plugins/usage/server/usage.js",
  "codex-runner.js", "plugins/slack/server/codex-slack-answer.js", "agent-launch.js",
];
const OWN_RESOLUTION = [
  /\benv\.(?:CODEX_HOME|CLAUDE_CONFIG_DIR|CODEX_SQLITE_HOME|REPORT_VIEWER_CODEX_STATE_DB|REPORT_VIEWER_CURSOR_CHAT_ROOT|REPORT_VIEWER_(?:CLAUDE|CODEX|CURSOR)_TRANSCRIPT_ROOT)\b/,
  /["'`]\.(?:codex|claude|cursor)["'`]/,
  /["'`]state_\d+\.sqlite["'`]/,
  /\bfunction (?:nativeCodexPath|resolveNativeCodex)\b/,
];
const ownResolution = SWITCHED_SITES.flatMap((file) => {
  const lines = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").split("\n");
  return lines.flatMap((line, index) =>
    (OWN_RESOLUTION.some((pattern) => pattern.test(line)) ? [`${file}:${index + 1}: ${line.trim()}`] : []));
});
check(`the switched sites (${SWITCHED_SITES.join(", ")}) resolve no store path or Codex binary of their own`,
  ownResolution.length === 0, ownResolution.join(" | "));

// ---------------------------------------------------------------- (g) native Codex
// The two resolvers as they were before agent-launch.js and codex-runner.js
// re-exported the adapter's, copied verbatim (codex-runner.js's `fsSync` is this
// file's `fs`). The adapter's must keep their answers.
const REF_LAUNCH_CODEX_NATIVE_TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
};
// agent-launch.js resolveNativeCodex.
function refLaunchResolveNativeCodex(launcher, { platform = process.platform, arch = process.arch } = {}) {
  const target = REF_LAUNCH_CODEX_NATIVE_TARGETS[`${platform}-${arch}`];
  if (!target || typeof launcher !== "string" || !path.isAbsolute(launcher)) return null;
  try {
    const entry = fs.realpathSync(launcher);
    if (path.basename(entry) !== "codex.js" || path.basename(path.dirname(entry)) !== "bin") return null;
    const root = path.dirname(path.dirname(entry));
    if (/[\\/](?:\.pnpm|\.bun[\\/]install|packages[\\/]@openai[\\/]codex)(?:[\\/#]|$)/.test(root)) return null;
    if (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name !== "@openai/codex") return null;
    let vendor = path.join(root, "vendor");
    try {
      const manifest = createRequire(entry).resolve(`@openai/codex-${platform}-${arch}/package.json`);
      vendor = path.join(path.dirname(manifest), "vendor");
    } catch { /* the launcher falls back to its own vendor dir too */ }
    const binary = path.join(vendor, target, "bin", "codex");
    if (!fs.statSync(binary).isFile()) return null;
    fs.accessSync(binary, fs.constants.X_OK);
    return { binary, env: { CODEX_MANAGED_PACKAGE_ROOT: root, CODEX_MANAGED_BY_NPM: "1" } };
  } catch {
    return null;
  }
}
// codex-runner.js nativeCodexPath.
const REF_RUNNER_CODEX_TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl", "linux-x64": "x86_64-unknown-linux-musl",
};
function refRunnerNativeCodexPath(codexPath, { platform = process.platform, arch = process.arch } = {}) {
  try {
    const target = REF_RUNNER_CODEX_TARGETS[`${platform}-${arch}`];
    const launcher = fs.realpathSync(codexPath);
    if (!target || path.basename(launcher) !== "codex.js") return codexPath;
    const root = path.dirname(path.dirname(launcher));
    if (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))?.name !== "@openai/codex") return codexPath;
    const platformPackage = `codex-${platform}-${arch}`;
    for (const vendor of [
      path.join(root, "node_modules", "@openai", platformPackage, "vendor"),
      path.join(path.dirname(root), platformPackage, "vendor"),
      path.join(root, "vendor"),
    ]) {
      const binary = path.join(vendor, target, "bin", "codex");
      try {
        fs.accessSync(binary, fs.constants.X_OK);
        if (fs.statSync(binary).isFile()) return binary;
      } catch {
        // not this layout
      }
    }
  } catch {
    // unreadable launcher or package.json: keep the given path
  }
  return codexPath;
}
check("agent-launch.js and codex-runner.js re-export the codex adapter's resolvers and target table (one implementation)",
  agentLaunch.resolveNativeCodex === codexLeaf.resolveNativeCodex && runnerNativeCodexPath === codexLeaf.nativeCodexPath &&
    agentLaunch.CODEX_NATIVE_TARGETS === codexLeaf.CODEX_NATIVE_TARGETS);
check("CODEX_NATIVE_TARGETS equals agent-launch.js's and codex-runner.js's tables from before the switch",
  isDeepStrictEqual(codexLeaf.CODEX_NATIVE_TARGETS, REF_LAUNCH_CODEX_NATIVE_TARGETS) &&
    isDeepStrictEqual(codexLeaf.CODEX_NATIVE_TARGETS, REF_RUNNER_CODEX_TARGETS));
if (target) {
  const nativeRoot = path.join(tmp, "native");
  const shText = "#!/bin/sh\nexit 0\n";
  const hoisted = npmCodexLayout(path.join(nativeRoot, "npm-hoisted"), { launcherText: shText, nativeText: shText });
  const vendored = npmCodexLayout(path.join(nativeRoot, "npm-vendored"), { launcherText: shText, nativeText: shText, hoisted: false });
  const absent = npmCodexLayout(path.join(nativeRoot, "npm-missing"), { launcherText: shText, nativeText: shText });
  fs.rmSync(absent.native);
  const unexecutable = npmCodexLayout(path.join(nativeRoot, "npm-unexecutable"), { launcherText: shText, nativeText: shText });
  fs.chmodSync(unexecutable.native, 0o644);
  const other = npmCodexLayout(path.join(nativeRoot, "npm-other"), { launcherText: shText, nativeText: shText });
  fs.writeFileSync(path.join(other.root, "package.json"), JSON.stringify({ name: "not-codex" }));
  const pnpmDir = path.join(nativeRoot, "pnpm", ".pnpm", "@openai+codex@1", "node_modules", "@openai");
  fs.mkdirSync(pnpmDir, { recursive: true });
  fs.cpSync(path.join(nativeRoot, "npm-hoisted", "lib", "node_modules", "@openai", "codex"), path.join(pnpmDir, "codex"), { recursive: true });
  const wrapper = path.join(nativeRoot, "wrapper");
  fs.writeFileSync(wrapper, shText, { mode: 0o755 });
  const launchers = [hoisted.launcher, vendored.launcher, absent.launcher, unexecutable.launcher, other.launcher,
    path.join(pnpmDir, "codex", "bin", "codex.js"), hoisted.native, wrapper, path.join(nativeRoot, "nope"), "relative/codex", "", undefined];
  const opts = [{}, { platform: "darwin", arch: "arm64" }, { platform: "linux", arch: "x64" }, { platform: "win32", arch: "x64" }];
  const launchDiff = [];
  const runnerDiff = [];
  for (const launcher of launchers) {
    for (const opt of opts) {
      if (!isDeepStrictEqual(codexLeaf.resolveNativeCodex(launcher, opt), refLaunchResolveNativeCodex(launcher, opt))) launchDiff.push(`${launcher} ${JSON.stringify(opt)}`);
      if (typeof launcher === "string" && launcher &&
          codexLeaf.nativeCodexPath(launcher, opt) !== refRunnerNativeCodexPath(launcher, opt)) runnerDiff.push(`${launcher} ${JSON.stringify(opt)}`);
    }
  }
  check("resolveNativeCodex equals agent-launch.js's from before the switch on every fixture layout and platform", launchDiff.length === 0, launchDiff.join(", "));
  check("nativeCodexPath equals codex-runner.js's from before the switch on every fixture layout and platform", runnerDiff.length === 0, runnerDiff.join(", "));
  check("the fixtures exercise both answers (a native binary and the given path)",
    codexLeaf.resolveNativeCodex(hoisted.launcher)?.binary === hoisted.native &&
      codexLeaf.nativeCodexPath(hoisted.launcher) === hoisted.native && codexLeaf.nativeCodexPath(wrapper) === wrapper);
}

// ---------------------------------------------------------------- (h) store probe
const nodeSqlite = process.getBuiltinModule?.("node:sqlite");
function makeDb(file, sql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new nodeSqlite.DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
const THREADS = `CREATE TABLE threads (${CODEX_THREAD_COLUMNS.map((name) => `${name} TEXT`).join(", ")}, title TEXT);`;
const storeHome = () => path.join(tmp, "store-home");
const hasSqliteCli = (process.env.PATH || "").split(path.delimiter).some((dir) => {
  try {
    fs.accessSync(path.join(dir, "sqlite3"), fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
});
const platforms = [];
if (hasSqliteCli) platforms.push(["the sqlite3 CLI", createPlatform()]);
const nodeBackend = createPlatform({ caps: { has: () => false, static: { platform: process.platform, tools: {} } } });
if (nodeSqlite?.DatabaseSync && nodeBackend.sqliteBackend() === "node") platforms.push(["node:sqlite", nodeBackend]);
check("the store probe runs on at least one sqlite backend", platforms.length > 0);
if (nodeSqlite?.DatabaseSync) {
  const full = path.join(tmp, "codex-full");
  makeDb(path.join(full, "state_5.sqlite"), THREADS);
  const lacking = path.join(tmp, "codex-lacking");
  makeDb(path.join(lacking, "state_5.sqlite"),
    `CREATE TABLE threads (${CODEX_THREAD_COLUMNS.filter((name) => name !== "updated_at_ms" && name !== "reasoning_effort").map((name) => `${name} TEXT`).join(", ")});`);
  const noTable = path.join(tmp, "codex-no-table");
  makeDb(path.join(noTable, "state_5.sqlite"), "CREATE TABLE other (id TEXT);");
  const newer = path.join(tmp, "codex-newer");
  makeDb(path.join(newer, "state_5.sqlite"), THREADS);
  makeDb(path.join(newer, "state_6.sqlite"), THREADS);
  makeDb(path.join(newer, "state_4.sqlite"), THREADS);
  const sqliteHome = path.join(tmp, "codex-sqlite-home");
  makeDb(path.join(sqliteHome, "state_5.sqlite"), THREADS);
  const override = path.join(tmp, "codex-override", "fixture-state.sqlite");
  makeDb(override, "CREATE TABLE threads (id TEXT);");
  const corrupt = path.join(tmp, "codex-corrupt");
  fs.mkdirSync(corrupt);
  fs.writeFileSync(path.join(corrupt, "state_5.sqlite"), "this is not a database\n".repeat(200));
  for (const [backend, plat] of platforms) {
    const probe = (env) => probeCodexStore({ platform: plat, env, homedir: storeHome });
    const ok = await probe({ CODEX_HOME: full });
    check(`codex store (${backend}): every column recovery reads -> ok, on codexStateDb()`,
      ok.level === "ok" && ok.db === path.join(full, "state_5.sqlite") && ok.missing.length === 0, JSON.stringify(ok));
    const lack = await probe({ CODEX_HOME: lacking });
    check(`codex store (${backend}): missing columns -> degraded, named`,
      lack.level === "degraded" && isDeepStrictEqual(lack.missing, ["reasoning_effort", "updated_at_ms"]) &&
        /lacks reasoning_effort, updated_at_ms/.test(lack.reason), JSON.stringify(lack));
    const none = await probe({ CODEX_HOME: noTable });
    check(`codex store (${backend}): no threads table -> degraded`,
      none.level === "degraded" && /no threads table/.test(none.reason) && none.missing.length === CODEX_THREAD_COLUMNS.length);
    const newerProbe = await probe({ CODEX_HOME: newer });
    check(`codex store (${backend}): a newer state_6.sqlite is reported (untested); the db read stays state_5.sqlite`,
      newerProbe.level === "untested" && isDeepStrictEqual(newerProbe.newerStateDbs, ["state_6.sqlite"]) &&
        newerProbe.db === path.join(newer, "state_5.sqlite") && codexStateDb({ env: { CODEX_HOME: newer } }) === path.join(newer, "state_5.sqlite"),
      JSON.stringify(newerProbe));
    const viaSqliteHome = await probe({ CODEX_HOME: noTable, CODEX_SQLITE_HOME: sqliteHome });
    check(`codex store (${backend}): CODEX_SQLITE_HOME wins over CODEX_HOME`,
      viaSqliteHome.level === "ok" && viaSqliteHome.db === path.join(sqliteHome, "state_5.sqlite"));
    const viaOverride = await probe({ CODEX_HOME: full, REPORT_VIEWER_CODEX_STATE_DB: override });
    check(`codex store (${backend}): REPORT_VIEWER_CODEX_STATE_DB names the db (no state_*.sqlite glob for it)`,
      viaOverride.db === override && viaOverride.level === "degraded" && viaOverride.newerStateDbs.length === 0);
    const unreadable = await probe({ CODEX_HOME: corrupt });
    check(`codex store (${backend}): an unreadable db is no evidence (level null), never degraded`,
      unreadable.level === null && /could not be read/.test(unreadable.reason), JSON.stringify(unreadable));
  }
  const absentDb = await probeCodexStore({ env: { CODEX_HOME: path.join(tmp, "codex-absent") }, homedir: storeHome });
  check("codex store: no db is no evidence (level null), with its path",
    absentDb.level === null && absentDb.reason === `no Codex state db at ${path.join(tmp, "codex-absent", "state_5.sqlite")}`);
}

const sessions = path.join(tmp, "claude-config", "sessions");
fs.mkdirSync(sessions, { recursive: true });
const claudeEnv = { CLAUDE_CONFIG_DIR: path.join(tmp, "claude-config") };
const emptyProbe = probeClaudeStore({ env: claudeEnv });
check("claude store: no session map is no evidence (level null), on claudeSessionsDir()",
  emptyProbe.level === null && isDeepStrictEqual(emptyProbe.dirs, [sessions]) && emptyProbe.reason === "no Claude session map to check");
const fullMap = {
  pid: 4242, sessionId: "0a1b2c3d-1111-4222-8333-444455556666", cwd: "/fixture/repo", startedAt: 1790000000000,
  procStart: "Tue Oct 27 10:00:00 2026", version: "2.1.288", kind: "interactive", status: "idle", updatedAt: 1790000000000,
};
let mtime = Date.now() / 1000 - 600;
function writeMap(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  mtime += 10;
  fs.utimesSync(file, mtime, mtime);
  return file;
}
writeMap(sessions, "4242.json", fullMap);
writeMap(sessions, "4242.0f0f0f.key", "not a map");
writeMap(sessions, "notes.json", { unrelated: true });
const okProbe = probeClaudeStore({ env: claudeEnv });
check("claude store: a map with every field recovery reads -> ok (keys and stray files ignored)",
  okProbe.level === "ok" && okProbe.map === path.join(sessions, "4242.json") &&
    isDeepStrictEqual(okProbe.maps, [path.join(sessions, "4242.json")]), JSON.stringify(okProbe));
writeMap(sessions, "4300.json", "{\"pid\": 4300, \"sessionId\""); // a map mid-write
const midWrite = probeClaudeStore({ env: claudeEnv });
check("claude store: a map still being written is skipped (not judged)",
  midWrite.map === path.join(sessions, "4242.json") && midWrite.maps.length === 1 && midWrite.level === "ok");
// Claude 2.1.288 leaves procStart out of a map whenever its own ps lookup
// fails: one map short of it is no evidence of a shape change.
const { procStart: _dropped, ...noProcStart } = fullMap;
writeMap(sessions, "4400.json", { ...noProcStart, pid: 4400 });
const gapProbe = probeClaudeStore({ env: claudeEnv });
check("claude store: the newest map lacks procStart but an older one has it -> ok (a per-map gap, not degraded)",
  gapProbe.level === "ok" && gapProbe.missing.length === 0 && gapProbe.map === path.join(sessions, "4400.json") &&
    gapProbe.maps.length === 2 && /some lack procStart \(1 of 2\)/.test(gapProbe.reason), JSON.stringify(gapProbe));
// A shape change shows in every map: each case has its own sessions dir.
const shapeDir = (name) => {
  const dir = path.join(tmp, name, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const allLack = shapeDir("claude-all-lack");
writeMap(allLack, "5000.json", { ...fullMap, pid: 5000 }); // the oldest, outside a 3-map window
for (const pid of [5001, 5002, 5003]) writeMap(allLack, `${pid}.json`, { ...noProcStart, pid });
writeMap(allLack, "5004.json", "{\"pid\": 5004"); // mid-write, newest: skipped
const allLackProbe = probeClaudeStore({ sessionsDirs: [allLack], limit: 3 });
check("claude store: every recent map lacks a required field -> degraded, named (the mid-write map not counted)",
  allLackProbe.level === "degraded" && isDeepStrictEqual(allLackProbe.missing, ["procStart"]) && allLackProbe.maps.length === 3 &&
    allLackProbe.reason === "all 3 of Claude's newest session maps lack procStart", JSON.stringify(allLackProbe));
const widerWindow = probeClaudeStore({ sessionsDirs: [allLack] });
check("claude store: the default window of 8 reaches the older map that has it -> ok",
  widerWindow.level === "ok" && widerWindow.maps.length === 4 && /procStart \(3 of 4\)/.test(widerWindow.reason), JSON.stringify(widerWindow));
const typeDir = shapeDir("claude-wrong-type");
for (const pid of [5100, 5101]) writeMap(typeDir, `${pid}.json`, { ...fullMap, pid: String(pid), startedAt: String(fullMap.startedAt) });
const typeProbe = probeClaudeStore({ sessionsDirs: [typeDir] });
check("claude store: a numeric-string pid passes; a string startedAt in every map fails the identity check -> degraded",
  typeProbe.level === "degraded" && isDeepStrictEqual(typeProbe.missing, ["startedAt"]) &&
    typeProbe.reason === "all 2 of Claude's newest session maps lack startedAt", JSON.stringify(typeProbe));
const mixedDir = shapeDir("claude-mixed-gaps");
const { cwd: _noCwd, ...noCwd } = fullMap;
writeMap(mixedDir, "5200.json", { ...noProcStart, pid: 5200 });
writeMap(mixedDir, "5201.json", { ...noCwd, pid: 5201 });
check("claude store: different fields missing from different maps -> ok (no field gone from all)",
  probeClaudeStore({ sessionsDirs: [mixedDir] }).level === "ok");
const loneDir = shapeDir("claude-lone-map");
writeMap(loneDir, "5300.json", { ...noProcStart, pid: 5300 });
const loneProbe = probeClaudeStore({ sessionsDirs: [loneDir] });
check("claude store: a lone readable map lacking procStart -> untested, never degraded (one map is no proof)",
  loneProbe.level === "untested" && isDeepStrictEqual(loneProbe.missing, ["procStart"]) &&
    loneProbe.reason === "Claude's one readable session map 5300.json lacks procStart; one map is no proof of a shape change", JSON.stringify(loneProbe));
const unreadableDir = shapeDir("claude-unreadable");
writeMap(unreadableDir, "5400.json", "{\"pid\": 5400");
writeMap(unreadableDir, "5401.json", "[1, 2]");
const unreadableProbe = probeClaudeStore({ sessionsDirs: [unreadableDir] });
check("claude store: no readable map is no evidence (level null), never degraded",
  unreadableProbe.level === null && unreadableProbe.reason === "no readable Claude session map" && unreadableProbe.maps.length === 0);
const profileSessions = path.join(tmp, "profiles", "1-ada", "sessions");
fs.mkdirSync(profileSessions, { recursive: true });
writeMap(profileSessions, "4600.json", { ...fullMap, pid: 4600 });
const acrossDirs = probeClaudeStore({ env: claudeEnv, sessionsDirs: [claudeSessionsDir(undefined, { env: claudeEnv }), claudeSessionsDir(path.join(tmp, "profiles", "1-ada"))] });
check("claude store: the newest map across the shared and profile dirs decides",
  acrossDirs.level === "ok" && acrossDirs.map === path.join(profileSessions, "4600.json"));
const all = await probeAgentStores({ env: { ...claudeEnv, CODEX_HOME: path.join(tmp, "codex-absent") }, homedir: storeHome, claudeSessionsDirs: [profileSessions] });
check("probeAgentStores: one entry per kind (Cursor has no store probe)",
  isDeepStrictEqual(Object.keys(all), ["claude", "codex", "cursor"]) && all.claude.level === "ok" && all.codex.level === null &&
    all.cursor.level === null && supportLevel("codex", "0.164.0", { store: all.codex }).level === "ok");

// ---------------------------------------------------------------- (i) exposure
// describeAgentSupport is what GET /api/agents/support and the terminal
// summary's agentSupport carry per kind ({version, level, reason}); the route
// itself (server.js agentSupportReport) needs a booted server, not this probe.
const tested = { version: "2.1.288", reason: null };
const supportCases = [
  // [label, kind, versionResult, store, level, exact reason]
  ["a degraded store degrades a tested version, its reason joined", "claude", tested,
    { level: "degraded", reason: "all 3 of Claude's newest session maps lack procStart" }, "degraded",
    "Claude Code 2.1.288 is tested (2.1.288); all 3 of Claude's newest session maps lack procStart"],
  ["an untested store lifts a tested version to untested", "codex", { version: "0.164.0", reason: null },
    { level: "untested", reason: "a newer Codex state db state_6.sqlite sits beside it" }, "untested",
    "Codex 0.164.0 is tested (0.161.0 to 0.164.0); a newer Codex state db state_6.sqlite sits beside it"],
  ["a store with no evidence (level null) changes nothing", "claude", tested,
    { level: null, reason: "no Claude session map to check" }, "ok", "Claude Code 2.1.288 is tested (2.1.288)"],
  ["a degraded store with an unread version", "claude", { version: null, reason: "Claude Code version not read yet" },
    { level: "degraded", reason: "map lacks sessionId" }, "degraded", "Claude Code version not read yet; map lacks sessionId"],
];
for (const [label, kind, versionResult, store, level, reason] of supportCases) {
  const got = describeAgentSupport(kind, { versionResult, store });
  check(`describeAgentSupport: ${label} -> ${level}`,
    isDeepStrictEqual(got, { version: versionResult.version, level, reason }), JSON.stringify(got));
}
check("describeAgentSupport: every kind answers {version, level, reason}, a probe instance's unread version untested",
  AGENT_KINDS.every((kind) => {
    const got = describeAgentSupport(kind, { versionResult: { version: null, reason: "agent versions are not read on a probe instance" } });
    return isDeepStrictEqual(Object.keys(got), ["version", "level", "reason"]) && got.version === null && got.level === "untested" &&
      got.reason === "agent versions are not read on a probe instance";
  }));

const { agentSignalHealth } = await import("../agent-activity-lib.js");
const missingAt = Date.UTC(2026, 9, 29, 12, 0, 0);
const healthCases = [
  // [label, session, signalHealth]
  ["no session", null, null],
  ["no agent in the foreground", { aiSession: null }, null],
  ["a non-hook kind", { aiSession: { kind: "bash" } }, null],
  ["a kind-less agent session", { aiSession: {} }, null],
  ["a fresh run (hooks expected, none yet)", { aiSession: { kind: "codex" }, aiSignalSeen: false, aiSignalMissingAt: null }, { state: "awaiting" }],
  ["a run never marked", { aiSession: { kind: "cursor" } }, { state: "awaiting" }],
  ["a hook signal arrived", { aiSession: { kind: "claude" }, aiSignalSeen: true }, { state: "seen" }],
  ["seen wins over an earlier missing mark", { aiSession: { kind: "claude" }, aiSignalSeen: true, aiSignalMissingAt: missingAt }, { state: "seen" }],
  ["the 120 s fallback ran out", { aiSession: { kind: "claude" }, aiSignalSeen: false, aiSignalMissingAt: missingAt },
    { state: "missing", since: "2026-10-29T12:00:00.000Z" }],
  ["a non-finite missing mark is not missing", { aiSession: { kind: "codex" }, aiSignalMissingAt: "soon" }, { state: "awaiting" }],
];
for (const [label, session, want] of healthCases) {
  const got = agentSignalHealth(session);
  check(`agentSignalHealth: ${label} -> ${want ? want.state : "null"}`, isDeepStrictEqual(got, want), JSON.stringify(got));
}

finish("probe-agent-adapters");
