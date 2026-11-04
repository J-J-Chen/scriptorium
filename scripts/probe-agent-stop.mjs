// probe-agent-stop.mjs — PURE unit probe for a Claude turn that an API error
// ended (the "stopped" marker, activity.stop). No server boot, no network: the
// temp dir is removed before finish().
//   1. The shared model (shared/agent-stop-model.js): classifyAgentStop over the
//      real Claude 2.1.288 error texts, sanitizeAgentStopMessage,
//      isAgentStopShape, buildAgentStop.
//   2. claudeFooterApiErrorStop (agent-activity-lib.js) over real-shape frames
//      drawn through the REAL headless mirror (terminal-screen.js): the sleep
//      and 503 stops of the 2026-10 transcripts fire; a root parked on its
//      workflow, a turn that went on, prose quoting an error and live work do
//      not.
//   3. classifyAgentSignal("claude-stop-failure") for spool replay.
//   4. The marker's lifecycle through the REAL createAgentActivity: the screen
//      fallback finishes a turn as a stop, the next turn drops it, a normal
//      finish never carries one, the hook marker's turn fence and in-place
//      attach (no alert), the Reviews/Cursor exclusions and the agent's exit.
//   5. readClaudeComposer (agent-activity-lib.js) over frames drawn through the
//      REAL headless mirror with Claude's real SGR (dim placeholder, suggestion
//      and queued hint; non-dim drafts; the reverse-video cursor cell; the
//      runner notice over either rule; selections, dialogs, vim NORMAL).
//   6. The one-click Continue (agent-continue.js) over fake sessions on real
//      mirrors: every refusal code with nothing written, the paste-then-verify
//      write (no Enter unless the box shows exactly "continue"), the lock, the
//      disposition at the Enter, and the route's body parser.

import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("probe-agent-stop");
// config.js reads these at module evaluation: point it at the temp dir and at
// no env file, so a checkout's .env.local can never reach this probe.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");

const {
  AGENT_STOP_CONTINUE_TEXT,
  classifyAgentStop,
  sanitizeAgentStopMessage,
  isAgentStopShape,
  buildAgentStop,
  currentAgentStop,
} = await import("../shared/agent-stop-model.js");
const { claudeFooterApiErrorStop, classifyAgentFooter, agentFooterLines } = await import(
  "../agent-activity-lib.js"
);
const { classifyAgentSignal, isClaudeStopFailureHookEvent } = await import("../agent-signal.js");
const { readClaudeComposer, claudeComposerState, claudeWorkflowRows, claudeWorkflowRowsPending } = await import(
  "../agent-activity-lib.js"
);
const { createAgentContinue, parseContinueStoppedItems, AGENT_CONTINUE_MAX_ITEMS } = await import(
  "../agent-continue.js"
);
const { createTerminalScreen, SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { createAgentActivity } = await import("../agent-activity.js");
const { createTaskStore } = await import("../task-store.js");

function done(label) {
  fs.rmSync(tmp, { recursive: true, force: true });
  finish(label);
}

// --- 1. the shared model -------------------------------------------------------
const SLEEP_MID = "API Error: Your computer went to sleep mid-response. The response above may be incomplete.";
const SLEEP_BEFORE = "API Error: Your computer went to sleep before a response was produced. Try again.";
const NO_ACCOUNT =
  "API Error: 503 No authenticated Claude account is available. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:59227).";
const GATEWAY_502 = "API Error: 502 Inference connection failed. The inference gateway could not reach Anthropic.";
// The gateway's all-accounts-on-hold 429 as Claude 2.1.288 renders it (tagged rate_limit).
const POOL_COOLDOWN =
  "API Error: Server is temporarily limiting requests (not your usage limit) · Claude accounts are temporarily rate limited; retry after the cooldown";
check("model: continue text is the word continue", AGENT_STOP_CONTINUE_TEXT === "continue");
for (const [error, message, reason, continuable] of [
  ["server_error", SLEEP_MID, "sleep", true],
  ["server_error", SLEEP_BEFORE, "sleep", true],
  ["server_error", NO_ACCOUNT, "no-account", true],
  ["server_error", GATEWAY_502, "gateway", true],
  ["server_error", "API Error: Request timed out.", "network", true],
  ["server_error", "API Error: Connection refused — a firewall or proxy may be blocking it", "network", true],
  ["server_error", "API Error: Can't reach the API server — check your internet or DNS", "network", true],
  ["server_error", "API Error: Connection dropped (ECONNRESET)", "network", true],
  ["server_error", "API Error: The response stopped arriving", "network", true],
  ["server_error", "API Error: Server error mid-response", "server", true],
  ["overloaded", "API Error: Overloaded", "overloaded", true],
  ["rate_limit", "API Error: You've hit your usage limit", "rate-limit", false],
  ["rate_limit", POOL_COOLDOWN, "cooldown", true],
  [null, POOL_COOLDOWN, "cooldown", true],
  ["rate_limit", "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited", "rate-limit", false],
  ["authentication_failed", "API Error: 401 Invalid authentication", "auth", false],
  ["billing_error", "API Error: Credit balance is too low", "auth", false],
  ["max_output_tokens", "API Error: Claude's response exceeded the output token maximum", "request", false],
  [null, "API Error: 529 Overloaded", "server", true],
  [null, "API Error: 429 Too many requests", "rate-limit", false],
  [null, "API Error: 403 Forbidden", "auth", false],
  [null, "API Error: 400 Bad request", "request", false],
  ["unknown", "API Error: something odd", "other", false],
  [null, "", "other", false],
]) {
  const got = classifyAgentStop({ error, message });
  check(
    `model: ${error ?? "screen"} "${message.slice(0, 48)}" -> ${reason}`,
    got.reason === reason && got.continuable === continuable && typeof got.label === "string" && got.label,
    JSON.stringify(got),
  );
}
check("model: the sleep label", classifyAgentStop({ message: SLEEP_MID }).label === "Computer slept");
// POOL_COOLDOWN quotes the gateway: its 429 must still say what the rule matches,
// or a reworded gateway sends these stops back to "Usage limit".
// The gateway is the cswap-accounts plugin's (3.18): a tree without it skips this.
const GATEWAY = new URL("../plugins/cswap-accounts/server/claude-inference-gateway.js", import.meta.url);
if (!fs.existsSync(GATEWAY)) console.log("note: no plugins/cswap-accounts in this tree: the gateway's 429 text is not checked");
else {
  const gateway = fs.readFileSync(GATEWAY, "utf8");
  const said = /errorResponse\(response, 429, "([^"]+)"/.exec(gateway)?.[1] || "";
  check(
    "model: the gateway's own all-accounts-on-hold 429 text classifies as cooldown",
    Boolean(said) && POOL_COOLDOWN.endsWith(said) && classifyAgentStop({ error: "rate_limit", message: `API Error: ${said}` }).reason === "cooldown",
    said,
  );
}
// currentAgentStop: a stop stored under older rules is re-judged; `at` and the
// rest of the evidence are kept.
{
  const fresh = buildAgentStop({ error: "rate_limit", message: POOL_COOLDOWN, at: Date.parse("2026-10-29T21:27:24.557Z") });
  const legacy = { ...fresh, reason: "rate-limit", label: "Usage limit", continuable: false, finishedAt: "2026-10-29T21:27:25.000Z" };
  const now = currentAgentStop(legacy);
  check(
    "model: currentAgentStop re-judges a legacy pool-cooldown stop, keeping at/finishedAt/message",
    now.reason === "cooldown" && now.continuable === true && now.label === fresh.label &&
      now.at === legacy.at && now.finishedAt === legacy.finishedAt && now.message === legacy.message &&
      isAgentStopShape(now) && legacy.continuable === false,
    JSON.stringify(now),
  );
  const usage = { ...buildAgentStop({ error: "rate_limit", message: "API Error: You've hit your usage limit" }), continuable: true };
  check("model: currentAgentStop never trusts a stored continuable flag", currentAgentStop(usage).continuable === false);
}
check("model: never throws on junk", classifyAgentStop(undefined).reason === "other" && classifyAgentStop({ message: 7 }).reason === "other");
check(
  "sanitize: ANSI/control stripped, whitespace collapsed",
  sanitizeAgentStopMessage("\x1b[31mAPI Error:\x1b[0m  503\n\tdown\x07") === "API Error: 503 down",
  JSON.stringify(sanitizeAgentStopMessage("\x1b[31mAPI Error:\x1b[0m  503\n\tdown\x07")),
);
{
  const long = sanitizeAgentStopMessage(`API Error: ${"x".repeat(400)}`);
  check("sanitize: capped at 240 with an ellipsis", long.length === 240 && long.endsWith("…"), String(long.length));
  check("sanitize: a non-string is empty", sanitizeAgentStopMessage(null) === "");
}
{
  const at = Date.parse("2026-10-16T05:39:08.076Z");
  const stop = buildAgentStop({ error: "server_error", message: `\x1b[1m${SLEEP_MID}`, at, source: "hook" });
  check(
    "build: the wire object",
    stop.reason === "sleep" &&
      stop.label === "Computer slept" &&
      stop.continuable === true &&
      stop.error === "server_error" &&
      stop.message === SLEEP_MID &&
      stop.at === "2026-10-16T05:39:08.076Z" &&
      stop.source === "hook",
    JSON.stringify(stop),
  );
  check("shape: a built stop is valid", isAgentStopShape(stop));
  const screen = buildAgentStop({ message: NO_ACCOUNT, at, source: "screen" });
  check("build: a screen stop has error null", screen.error === null && screen.source === "screen" && isAgentStopShape(screen));
  check("build: error capped at 64", buildAgentStop({ error: "e".repeat(90) }).error.length === 64);
  check("build: an unknown source is hook", buildAgentStop({ source: "bogus" }).source === "hook");
  for (const [label, junk] of [
    ["null", null],
    ["a string", "sleep"],
    ["an unknown reason", { ...stop, reason: "nap" }],
    ["a bad at", { ...stop, at: "yesterday" }],
    ["a bad source", { ...stop, source: "guess" }],
    ["a numeric error", { ...stop, error: 503 }],
    ["no continuable", { ...stop, continuable: undefined }],
  ]) {
    check(`shape: ${label} is not a stop`, !isAgentStopShape(junk));
  }
}

// --- 2. the screen detector over real-shape frames ------------------------------
if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping the screen cases)");
  done("probe-agent-stop");
}
const COLS = 136;
const ROWS = 41;
const CLEAR = "\x1b[2J\x1b[H";
const at = (row) => `\x1b[${row};1H`;
const rows = (map) => CLEAR + Object.entries(map).map(([r, text]) => at(r) + text).join("");
const RULE = "─".repeat(COLS);
const NOTICE = "report-viewer: Claude inference connection failed; the request was not replayed.";
// Claude's box pinned to the bottom (the fullscreen gap above it is blank).
const box = ({ open = `${"─".repeat(COLS - 13)} ultracode ─`, input = "❯ ", mode = "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents", below = {} } = {}) => ({
  35: open,
  36: input,
  37: RULE,
  38: "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 83% left · 📁 acme-app-fixture-worktree-1",
  39: mode,
  ...below,
});
const BEFORE = { 1: "⏺ The workflow stalled: four of the six areas never finished. I'll recover what did complete." };
const SLEEP_ROWS = { 3: `⏺ ${SLEEP_MID}`, 4: "✻ Cogitated for 8h 54m 57s · done 6:43 AM" };
const WRAPPED_503 = {
  3: "⏺ API Error: 503 No authenticated Claude account is available. This is a server-side issue, usually temporary — try again in a",
  4: "  moment. If it persists, check your inference gateway (127.0.0.1:59227).",
};
const FRAMES = {
  sleep: rows({ ...BEFORE, ...SLEEP_ROWS, ...box() }),
  wrapped503: rows({ ...BEFORE, ...WRAPPED_503, 5: "✻ Baked for 2h 28m 20s · done 9:32 AM", ...box() }),
  // The runner's notice painted over the box's opening rule, a stale cell
  // after the bullet and the right-aligned "new task?" hint above the box.
  noticeOverRule: rows({
    ...BEFORE,
    3: `⏺e${SLEEP_MID}`,
    4: "✻ Cogitated for 8h 54m 57s · done 6:43 AM",
    6: `${" ".repeat(98)}new task? /clear to save 173k tokens`,
    ...box({ open: `${NOTICE}${" ".repeat(COLS - NOTICE.length - 11)}ultracode ` }),
  }),
  // Claude's session survey and the auto-compact hint over the box, a draft
  // in it and the notice on its CLOSING rule.
  survey: rows({
    ...BEFORE,
    ...WRAPPED_503,
    5: "✻ Crunched for 3h 25m 29s · done 9:16 PM",
    7: "● How is Claude doing this session? (optional)",
    8: "  1: Bad    2: Fine   3: Good   0: Dismiss",
    10: `${" ".repeat(113)}2% until auto-compact`,
    ...box({ input: "❯ ok let me know when the cut is done", below: { 37: `${NOTICE}${"─".repeat(COLS - NOTICE.length)}` } }),
  }),
  // The only non-ASCII completion verb Claude draws (~10% of its rows).
  sauteed: rows({ ...BEFORE, 3: `⏺ ${SLEEP_MID}`, 4: "✻ Sautéed for 13h 56m 29s · done 10:55 AM", ...box() }),
  // The 2026-10-15 503 frame: a stale runner notice painted over the error's
  // wrapped row, between it and the completion row, and over the box's rule.
  noticeBetween: rows({
    ...BEFORE,
    3: WRAPPED_503[3],
    4: `${NOTICE}s.${"─".repeat(20)}`,
    5: "✻ Crunched for 5h 2m 53s · done 6:42 PM",
    ...box({ open: `${NOTICE}${"─".repeat(19)}` }),
  }),
  // No completion row at all.
  bare: rows({ ...BEFORE, 3: `⏺ ${SLEEP_MID}`, ...box() }),
  // A finished workflow's row lingers at N/N under the box.
  workflowDone: rows({ ...BEFORE, ...SLEEP_ROWS, ...box({ below: { 40: "  ◯ audit  ▰▰▰▰▰▰▰▰▰▰  12/12 · 47m29s · ↓ 2.5m tokens" } }) }),
  // --- never a stop ---
  parked: rows({ ...BEFORE, ...WRAPPED_503, 5: "✻ Waiting for 1 dynamic workflow to finish", ...box() }),
  laterEvent: rows({
    ...SLEEP_ROWS,
    6: '⏺ Background command "Measure raw snapshot sizes for key fixtures" completed (exit code 0)',
    7: "  Made 1 scratchpad edit +12, read 1 file, ran 5 shell commands",
    ...box(),
  }),
  proseQuoted: rows({
    1: "⏺ The run failed with this error:",
    2: "  API Error: 503 No authenticated Claude account is available.",
    3: "✻ Worked for 12s",
    ...box(),
  }),
  // An error quoted in a reply, indented (3+ spaces, or 2 at the wrap cap).
  indentedQuoteLast: rows({ 1: "⏺ Yes. It now fires on the row Claude prints when the turn dies:", 3: `    ⏺ ${SLEEP_MID}`, 5: "✻ Worked for 4m 2s", ...box() }),
  indentedQuoteThenProse: rows({
    1: "⏺ For the record, the overnight session printed this before I continued it:",
    2: `   ⏺ ${SLEEP_MID}`,
    3: "  It picked up after the continue and every area finished.",
    4: "✻ Worked for 31s",
    ...box(),
  }),
  twoSpaceQuoteAtCap: rows({
    1: "⏺ Here is the tail of the transcript you asked about:",
    2: `  ⏺ ${SLEEP_MID}`,
    ...Object.fromEntries([...Array(8)].map((_, i) => [3 + i, `  line ${i + 1} of the quoted log`])),
    11: "✻ Worked for 9s",
    ...box(),
  }),
  proseInline: rows({ 1: "⏺ I saw API Error: 503 earlier; it is fixed now.", 2: "✻ Worked for 4s", ...box() }),
  spinnerBetween: rows({ ...BEFORE, 3: `⏺ ${SLEEP_MID}`, 5: "✻ Thinking… (esc to interrupt · 3s)", ...box() }),
  busyBelow: rows({ ...BEFORE, ...SLEEP_ROWS, ...box({ below: { 40: "  ✻ Cogitating… 2/3 agents done · 4m 10s" } }) }),
  stillRunning: rows({ ...BEFORE, 3: `⏺ ${NO_ACCOUNT.slice(0, 120)}`, 4: "✻ Cogitated for 3h 22m 21s · done 8:47 PM · 1 shell still running", ...box() }),
  shellBelow: rows({ ...BEFORE, ...SLEEP_ROWS, ...box({ mode: "  ⏵⏵ bypass permissions on · 1 shell · ← for agents" }) }),
  workflowPending: rows({ ...BEFORE, ...SLEEP_ROWS, ...box({ below: { 40: "  ◯ audit  ▰▰▰▰▰▰▱▱▱▱  10/12 · 41m15s · ↓ 2.3m tokens" } }) }),
  dialog: rows({
    ...BEFORE,
    ...SLEEP_ROWS,
    30: RULE,
    31: " Bash command",
    33: " Do you want to proceed?",
    34: " ❯ 1. Yes",
    35: "   2. No",
  }),
  normal: rows({ 1: "⏺ Done: the cut landed and every test passes.", 2: "✻ Worked for 13m 23s", ...box() }),
};
const LINES = {};
for (const [name, bytes] of Object.entries(FRAMES)) {
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(bytes);
  LINES[name] = (await screen.readViewport()).lines;
  screen.dispose();
}
const footerOf = (name) => agentFooterLines(LINES[name], 12).join("\n");
for (const [name, wantReason] of [
  ["sleep", "sleep"],
  ["wrapped503", "no-account"],
  ["noticeOverRule", "sleep"],
  ["survey", "no-account"],
  ["bare", "sleep"],
  ["workflowDone", "sleep"],
  ["sauteed", "sleep"],
  ["noticeBetween", "no-account"],
]) {
  const got = claudeFooterApiErrorStop(LINES[name]);
  check(
    `detector: ${name} fires (${wantReason}) on an idle footer`,
    got && classifyAgentStop({ message: got.message }).reason === wantReason && classifyAgentFooter(footerOf(name)) === "idle",
    JSON.stringify({ got, verdict: classifyAgentFooter(footerOf(name)) }),
  );
}
check(
  "detector: the 503 message is joined across its wrap",
  claudeFooterApiErrorStop(LINES.wrapped503)?.message === NO_ACCOUNT,
  claudeFooterApiErrorStop(LINES.wrapped503)?.message,
);
check(
  "detector: a stale cell after the bullet is not part of the message",
  claudeFooterApiErrorStop(LINES.noticeOverRule)?.message === SLEEP_MID,
  claudeFooterApiErrorStop(LINES.noticeOverRule)?.message,
);
check("detector: the footer text form works too", claudeFooterApiErrorStop(LINES.sleep.join("\n"))?.message === SLEEP_MID);
for (const name of [
  "parked",
  "laterEvent",
  "proseQuoted",
  "proseInline",
  "indentedQuoteLast",
  "indentedQuoteThenProse",
  "twoSpaceQuoteAtCap",
  "spinnerBetween",
  "busyBelow",
  "stillRunning",
  "shellBelow",
  "workflowPending",
  "dialog",
  "normal",
]) {
  const got = claudeFooterApiErrorStop(LINES[name]);
  check(`detector: ${name} -> null`, got === null, JSON.stringify(got));
}
check("detector: the parked root reads busy", classifyAgentFooter(footerOf("parked")) === "busy");
check("detector: empty input", claudeFooterApiErrorStop("") === null && claudeFooterApiErrorStop(undefined) === null);

// --- 3. spool replay classification ---------------------------------------------
const ROOT = { hook_event_name: "StopFailure", session_id: "s1", error: "server_error", last_assistant_message: SLEEP_MID };
check("signal: a root StopFailure is a completion", classifyAgentSignal("claude-stop-failure", ROOT, {})?.outcome === "completion");
check("signal: a Reviews root StopFailure is a completion", classifyAgentSignal("claude-stop-failure", ROOT, { review: true })?.outcome === "completion");
check("signal: a question-shaped error text is still a completion", classifyAgentSignal("claude-stop-failure", { ...ROOT, last_assistant_message: "API Error: retry? (y/n)" }, {})?.outcome === "completion");
for (const [label, body] of [
  ["a child (agent_id)", { ...ROOT, agent_id: "child" }],
  ["a background agent", { ...ROOT, is_background_agent: true }],
  ["a Stop body", { ...ROOT, hook_event_name: "Stop" }],
  ["no body", null],
]) {
  check(`signal: ${label} is ignored`, classifyAgentSignal("claude-stop-failure", body, {}) === null && !isClaudeStopFailureHookEvent(body));
}

// --- 4. the marker's lifecycle through the real activity machine ----------------
const FENCE_MS = 300;
const THROTTLE_MS = 10;
const QUIET_MS = 80;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(pred, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(10);
  return pred();
}
const terminals = new Map();
const taskStore = createTaskStore({
  stateDir: path.join(tmp, "tasks"),
  config: { saveDebounceMs: 5 },
  logger: { log() {}, warn() {}, error() {} },
});
// A notification store that keeps one card per id and logs each ingest.
const cardsById = new Map();
const ingests = [];
const notificationStore = {
  ingest: (source, partials) =>
    partials.forEach((p) => {
      const id = `${source}:${p.localId}`;
      ingests.push({ id, ...p });
      const existing = cardsById.get(id);
      const advanced = !existing || Number(p.ts) > existing.ts;
      cardsById.set(id, {
        type: p.type,
        title: p.title,
        ts: advanced ? Number(p.ts) : existing.ts,
        raw: advanced ? p.raw : existing.raw,
        alerts: (existing?.alerts || 0) + (advanced ? 1 : 0),
      });
    }),
  resolve: (id) => cardsById.delete(id),
  get: (id) => cardsById.get(id) || null,
};
const broadcasts = [];
function noop() {}
const activity = createAgentActivity({
  registry: { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] },
  host: {
    sessionSocketPath: () => path.join(tmp, "none.sock"),
    broadcastTerminalMessage: (session, message) => broadcasts.push({ id: session.id, ...message }),
    normalizeTerminalOutput: (d) => d,
    waitForAgentBootReconcile: async () => {},
  },
  recovery: {
    markAgentForegroundExited: noop,
    advanceAgentLifecycle: noop,
    releaseAgentResumeClaim: noop,
    isJustExitedAgentInvocation: () => false,
  },
  doneConfirmation: {
    clearPendingAgentDone: (s) => { s.aiPendingDone = null; s.aiPendingDoneMode = null; },
    commitPendingAgentDone: noop,
    rearmStaleBackgroundFallback: noop,
    rearmCursorTurnSettle: noop,
    resumePersistedAgentDoneConfirmation: noop,
  },
  constants: {
    AI_SIGNAL_FENCE_MS: FENCE_MS,
    AI_FINISH_QUIET_MS: QUIET_MS,
    AI_FINISH_FALLBACK_MS: QUIET_MS,
    AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
    SCREEN_FOOTER_ROWS: 12,
    SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
    HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
    AI_HISTORY_RECALL_MS: 1000,
  },
  isShuttingDown: () => true, // keeps updateSleepInhibitor from spawning caffeinate
  isReviewTerminal: (session) => session.reviewProbe === true,
  taskStore,
  notificationStore,
  workspaceStore: null,
});

let seq = 0;
function newSession({ kind = "claude", frame = "normal", review = false } = {}) {
  seq += 1;
  const session = {
    id: `probe-stop-${seq}`,
    cwd: tmp,
    activity: { state: "idle" },
    aiSession: { command: kind === "claude" ? "claude --dangerously-skip-permissions" : kind, kind },
    frame,
    reviewProbe: review,
  };
  session.screen = {
    broken: false,
    disposed: false,
    readViewport: async () => ({ lines: LINES[session.frame], syncOutput: false, alt: false, cursorRow: 0, cursorCol: 2 }),
  };
  terminals.set(session.id, session);
  return session;
}
async function show(session, frame) {
  session.frame = frame;
  activity.observeAgentActivity(session, "\x1b[0m");
  await sleep(THROTTLE_MS + 30);
}
// A turn that showed work (a trusted busy sample), then whatever `frame` is.
async function runTurn(session, frame) {
  activity.markAiWorkStarted(session, { source: "command" });
  session.aiSignalAt = 0;
  await show(session, "spinnerBetween");
  await show(session, frame);
}
const card = (session) => cardsById.get(`agent:${session.id}`) || null;
const hasStopKey = (session) => Object.prototype.hasOwnProperty.call(session.activity, "stop");

// The screen fallback: a sleep stop finishes as a stop, with its card.
{
  const session = newSession();
  await runTurn(session, "sleep");
  check("screen: the trusted idle sample arms a screen marker", session.aiPendingStop?.source === "screen" && session.aiPendingStop.reason === "sleep", JSON.stringify(session.aiPendingStop));
  check("screen: still running until the settle", session.activity.state === "running" && !hasStopKey(session));
  await until(() => session.activity.state === "finished");
  const stop = session.activity.stop;
  check(
    "screen: the settle finishes it as a stop",
    session.activity.state === "finished" && isAgentStopShape(stop) && stop.reason === "sleep" && stop.source === "screen" && stop.error === null && stop.message === SLEEP_MID,
    JSON.stringify(session.activity),
  );
  check("screen: the marker is spent with the finish", session.aiPendingStop === null);
  const c = card(session);
  check(
    "card: agent-stopped, titled with the reason, raw.stopReason",
    c?.type === "agent-stopped" && c.title === "Claude stopped — Computer slept" && c.raw?.stopReason === "sleep" && c.raw?.terminalId === session.id,
    JSON.stringify(c),
  );
  check("card: the floor's partial is the same card", activity.agentCardPartial(session, "finished").type === "agent-stopped");
  check("state frame: the finished broadcast carries the stop", broadcasts.some((b) => b.id === session.id && b.type === "state" && b.activity?.stop?.reason === "sleep"));
  // The next turn drops it, and its own normal finish carries none.
  activity.markAiWorkStarted(session, { source: "input" });
  check("next turn: running drops the stop key", session.activity.state === "running" && !hasStopKey(session), JSON.stringify(session.activity));
  check("next turn: the card partial is no longer a stop", activity.agentCardPartial(session, "waiting").type === "waiting");
  activity.applyAgentSignal(session, "done");
  check("normal finish: no stop key", session.activity.state === "finished" && !hasStopKey(session), JSON.stringify(session.activity));
  check("normal finish: work-complete card", card(session)?.type === "work-complete" && card(session)?.title === "Work completed");
}

// Never a screen marker: a parked root, a normal end, a fenced sample, a turn
// without work evidence, a Reviews session, a Cursor session.
{
  const parked = newSession();
  await runTurn(parked, "parked");
  check("screen: a root parked on its workflow stays running, no marker", parked.activity.state === "running" && !parked.aiPendingStop);
  activity.clearAiFinishTimer(parked);

  const normal = newSession();
  await runTurn(normal, "normal");
  await until(() => normal.activity.state === "finished");
  check("screen: a normal end finishes without a stop", normal.activity.state === "finished" && !hasStopKey(normal), JSON.stringify(normal.activity));

  const fenced = newSession();
  activity.markAiWorkStarted(fenced, { source: "command" });
  fenced.aiRunEvidence = true;
  fenced.aiSignalAt = Date.now();
  await show(fenced, "sleep");
  check("screen: a sample inside the signal fence arms nothing", !fenced.aiPendingStop);
  activity.clearAiFinishTimer(fenced);

  const guess = newSession();
  activity.markAiWorkStarted(guess, { source: "input" });
  guess.aiSignalAt = 0;
  await show(guess, "sleep");
  check("screen: an input guess without work evidence arms nothing", !guess.aiPendingStop);
  activity.clearAiFinishTimer(guess);

  const review = newSession({ review: true });
  await runTurn(review, "sleep");
  check("screen: a Reviews session never carries a marker", !review.aiPendingStop);
  activity.clearAiFinishTimer(review);

  const cursor = newSession({ kind: "cursor" });
  await runTurn(cursor, "sleep");
  check("screen: a Cursor session never carries a marker", !cursor.aiPendingStop);
  activity.clearAiFinishTimer(cursor);
}

// A trusted busy sample after the error drops the screen marker (the root went on).
{
  const session = newSession();
  await runTurn(session, "sleep");
  check("busy: the marker was armed", session.aiPendingStop?.source === "screen");
  await show(session, "spinnerBetween");
  check("busy: a trusted busy sample drops it", session.aiPendingStop === null && session.activity.state === "running");
  activity.clearAiFinishTimer(session);
}

// The hook marker: outranks the screen, fenced to the current turn, attached
// in place to a turn that already finished.
{
  const session = newSession();
  await runTurn(session, "sleep");
  activity.noteAgentStopFailure(session, { error: "server_error", message: NO_ACCOUNT, atMs: Date.now() });
  check("hook: outranks a waiting screen marker", session.aiPendingStop?.source === "hook" && session.aiPendingStop.reason === "no-account" && session.aiPendingStop.error === "server_error");
  activity.applyAgentSignal(session, "done");
  check("hook: the finish carries the hook stop", session.activity.stop?.source === "hook" && session.activity.stop.reason === "no-account", JSON.stringify(session.activity));
  check("hook: the stop is bound to its finish (finishedAt = updatedAt)", session.activity.stop?.finishedAt === session.activity.updatedAt, JSON.stringify(session.activity));

  const stale = newSession();
  activity.markAiWorkStarted(stale, { source: "command" });
  const turnStart = stale.aiRunStartedAt;
  check("hook: a run start is stamped on the way into running", Number.isFinite(turnStart));
  check("hook: a record older than the run start marks nothing", activity.noteAgentStopFailure(stale, { error: "server_error", message: SLEEP_MID, atMs: turnStart - 1 }) === false && !stale.aiPendingStop);
  activity.clearAiFinishTimer(stale);

  // A turn that finished first (no marker), then its StopFailure lands.
  const late = newSession();
  activity.markAiWorkStarted(late, { source: "command" });
  activity.applyAgentSignal(late, "done");
  const finishedAt = late.activity.updatedAt;
  const before = card(late);
  const ingestCount = ingests.length;
  const attached = activity.noteAgentStopFailure(late, { error: "server_error", message: SLEEP_MID, atMs: Date.now() });
  const after = card(late);
  check(
    "in place: a finished turn gets the stop without a new epoch",
    attached === true && late.activity.state === "finished" && late.activity.stop?.reason === "sleep" && late.activity.updatedAt === finishedAt,
    JSON.stringify(late.activity),
  );
  check(
    "in place: the card is repurposed at its own ts, no alert",
    after?.type === "agent-stopped" && after.ts === before.ts && after.alerts === before.alerts && ingests.length === ingestCount + 1,
    JSON.stringify({ before, after }),
  );
  check("in place: the state frame carries it", broadcasts.at(-1)?.id === late.id && broadcasts.at(-1)?.activity?.stop?.reason === "sleep");
  const firstAt = late.activity.stop.at;
  activity.noteAgentStopFailure(late, { error: "server_error", message: NO_ACCOUNT, atMs: Date.now() + 5 });
  check("in place: a later hook for the same turn keeps the stop's identity", late.activity.stop.at === firstAt && late.activity.stop.reason === "no-account");

  // After a restart the run start is unknown: a finished terminal is left alone.
  const restored = newSession();
  restored.activity = { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString() };
  check("in place: no run start (a restart) attaches nothing", activity.noteAgentStopFailure(restored, { error: "server_error", message: SLEEP_MID, atMs: Date.now() }) === false && !hasStopKey(restored));

  const review = newSession({ review: true });
  activity.markAiWorkStarted(review, { source: "command" });
  check("hook: a Reviews session gets no marker", activity.noteAgentStopFailure(review, { error: "server_error", message: SLEEP_MID, atMs: Date.now() }) === false && !review.aiPendingStop);
  activity.clearAiFinishTimer(review);
}

// The transitions: only finished keeps the key; waiting/idle drop it.
{
  const session = newSession();
  activity.markAiWorkStarted(session, { source: "command" });
  activity.noteAgentStopFailure(session, { error: "server_error", message: SLEEP_MID, atMs: Date.now() });
  activity.setTerminalActivity(session, "waiting", { command: "claude", kind: "claude" });
  check("waiting: drops the pending marker", session.aiPendingStop === null && !hasStopKey(session));
  activity.markAiWorkStarted(session, { source: "command" });
  activity.noteAgentStopFailure(session, { error: "server_error", message: SLEEP_MID, atMs: Date.now() });
  activity.applyAgentSignal(session, "done");
  activity.setTerminalActivity(session, "finished", { command: "claude", kind: "claude" });
  check("finished->finished: the refresh keeps the stop", session.activity.stop?.reason === "sleep");
  check("finished->finished: the kept stop is rebound to the new finish", session.activity.stop?.finishedAt === session.activity.updatedAt);
  activity.setTerminalActivity(session, "idle", { command: "claude", kind: "claude" });
  check("idle: drops the stop key (no stop: null)", !hasStopKey(session), JSON.stringify(session.activity));
}

// The agent exits back to the shell: a stopped finish loses its stop in place.
{
  const session = newSession();
  activity.markAiWorkStarted(session, { source: "command" });
  activity.noteAgentStopFailure(session, { error: "server_error", message: SLEEP_MID, atMs: Date.now() });
  activity.applyAgentSignal(session, "done");
  const finishedAt = session.activity.updatedAt;
  check("exit: stopped before the exit", session.activity.stop?.reason === "sleep");
  activity.handleTerminalMarker(session, "precmd;0");
  check(
    "exit: precmd keeps finished but drops the stop",
    session.activity.state === "finished" && !hasStopKey(session) && session.activity.updatedAt === finishedAt,
    JSON.stringify(session.activity),
  );
  check("exit: the card returns to work-complete without an alert", card(session)?.type === "work-complete" && card(session)?.alerts === 1, JSON.stringify(card(session)));
}


// --- 5. Claude's composer, cell by cell --------------------------------------------
// The stop frame with Claude's box at rows 35-37 and the terminal cursor at
// `cursor` ([row, col], 1-based: Claude parks it right after "❯" + NBSP), in
// Claude's own SGR: its placeholder, suggestion and queued hint are dim (SGR 2),
// a typed draft is not; a history echo of an earlier prompt sits far above.
const DIM = (text) => `\x1b[2m${text}\x1b[22m`;
const STATUS = "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 83% left · 📁 acme-app-fixture-worktree-1";
const MODE = "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents";
const OPEN = `${"─".repeat(COLS - 13)} ultracode ─`;
const PENDING_WORKFLOW = "  ◯ audit  ▰▰▰▰▰▰▱▱▱▱  10/12 · 41m15s · ↓ 2.3m tokens";
function composerBytes({ open = OPEN, input = "", close = RULE, below = {}, cursor = [36, 3], paste = true, extra = {} } = {}) {
  return (
    (paste ? "\x1b[?2004h" : "") +
    rows({
      ...BEFORE,
      2: "\x1b[48;2;55;55;55m❯ so it will run on monday?\x1b[49m",
      ...SLEEP_ROWS,
      ...extra,
      35: open,
      // eslint-disable-next-line no-irregular-whitespace -- Claude's input row: its glyph and a no-break space, verbatim
      36: `❯ ${input}`,
      37: close,
      38: STATUS,
      39: MODE,
      ...below,
    }) +
    `\x1b[${cursor[0]};${cursor[1]}H`
  );
}
const DIALOG_BYTES =
  rows({ ...BEFORE, ...SLEEP_ROWS, 30: RULE, 31: " Bash command", 33: " Do you want to proceed?", 34: " ❯ 1. Yes", 35: "   2. No", 37: " Esc to cancel · Tab to amend" }) +
  "\x1b[34;2H";
async function frameOf(bytes) {
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(bytes);
  await screen.readViewport();
  const read = screen.readFrame();
  screen.dispose();
  return read;
}
for (const [name, bytes, want, wantText] of [
  ["an empty box (NBSP, the cursor after it)", composerBytes(), "empty", ""],
  ["the dim placeholder", composerBytes({ input: DIM('Try "fix lint errors"') }), "empty", ""],
  ["a dim suggested next prompt", composerBytes({ input: DIM("yes, build the fork with the retile fix too") }), "empty", ""],
  ["the reverse-video cursor cell", composerBytes({ input: "\x1b[7m \x1b[27m" }), "empty", ""],
  ["the runner notice over the OPENING rule", composerBytes({ open: `${NOTICE}${"─".repeat(19)}` }), "empty", ""],
  ["the runner notice over the closing rule", composerBytes({ close: `${NOTICE}${"─".repeat(COLS - NOTICE.length)}` }), "empty", ""],
  ["the queued-prompt hint", composerBytes({ input: DIM("Press up to edit queued messages") }), "queued", ""],
  ["a typed draft", composerBytes({ input: "ok let me know when the cut is done", cursor: [36, 38] }), "text", "ok let me know when the cut is done"],
  ["a draft with the cursor mid-text", composerBytes({ input: "once it lan\x1b[7m \x1b[27m", cursor: [36, 14] }), "text", "once it lan"],
  [
    "a two-row draft",
    composerBytes({ input: "first line", close: "  second line", below: { 38: RULE, 39: STATUS, 40: MODE }, cursor: [37, 14] }),
    "text",
    "first line\n  second line",
  ],
  ["the pasted word", composerBytes({ input: "continue", cursor: [36, 11] }), "text", "continue"],
  ["the paste behind a draft", composerBytes({ input: "xcontinue", cursor: [36, 12] }), "text", "xcontinue"],
  ["the cursor outside the box", composerBytes({ cursor: [41, 1] }), "unknown", null],
  ["no opening rule", composerBytes({ open: "  plain prose right above it" }), "unknown", null],
  ["no closing rule", composerBytes({ close: STATUS, below: { 38: MODE, 39: "" } }), "unknown", null],
  ["a selected workflow row under the box", composerBytes({ below: { 40: `❯ ◯ audit  ▰▰▰▰▰▰▱▱▱▱  10/12 · 41m15s` } }), "unknown", null],
  ["a dialog's selection (no box)", DIALOG_BYTES, "unknown", null],
  ["vim NORMAL mode", composerBytes({ below: { 39: "  -- NORMAL -- ⏵⏵ bypass permissions on" } }), "unknown", null],
]) {
  const read = await frameOf(bytes);
  const got = readClaudeComposer(read?.frame);
  check(
    `composer: ${name} -> ${want}`,
    got.state === want && got.text === wantText && claudeComposerState(read?.frame) === want,
    JSON.stringify({ got, cursor: [read?.frame.cursorRow, read?.frame.cursorCol] }),
  );
}
{
  const placeholder = await frameOf(composerBytes({ input: DIM('Try "fix lint errors"') }));
  const draft = await frameOf(composerBytes({ input: 'Try "fix lint errors"', cursor: [36, 24] }));
  check(
    "composer: the same characters read empty dim and text plain (the real SGR dim bit decides)",
    readClaudeComposer(placeholder.frame).state === "empty" && readClaudeComposer(draft.frame).state === "text",
  );
  const pendingRead = await frameOf(composerBytes({ open: `${NOTICE}${"─".repeat(19)}`, below: { 40: PENDING_WORKFLOW } }));
  const pending = readClaudeComposer(pendingRead.frame);
  const finished = readClaudeComposer((await frameOf(composerBytes({ below: { 40: "  ◯ audit  ▰▰▰▰▰▰▰▰▰▰  12/12 · 47m29s · ↓ 2.5m tokens" } }))).frame);
  check(
    "composer: a pending workflow row under a notice-opened box is reported (claudeWorkflowRows sees no box there)",
    pending.state === "empty" && claudeWorkflowRowsPending(pending.workflowRows) === true &&
      claudeWorkflowRows(pendingRead.view.lines).length === 0,
    JSON.stringify(pending),
  );
  check(
    "composer: a finished workflow row is not pending",
    finished.state === "empty" && finished.workflowRows.length === 1 && claudeWorkflowRowsPending(finished.workflowRows) === false,
    JSON.stringify(finished),
  );
  check("composer: junk input is unknown", readClaudeComposer(null).state === "unknown" && readClaudeComposer({ rows: [] }).state === "unknown");
}

// --- 6. the one-click Continue over fake sessions on real mirrors ---------------
{
  const PASTE = "\x1b[200~continue\x1b[201~";
  const contTerminals = new Map();
  const dispositions = [];
  const logs = [];
  let contShuttingDown = false;
  let psThrows = false;
  let psHook = null;
  let gapHook = null;
  const sockOf = (session) => `/tmp/rv-continue-probe/${session.id}.sock`;
  // ps rows: the ptyhost host (its argv names the socket), its zsh, and Claude
  // (`node …/claude`, holding the tty's foreground), per session.psMode.
  function psText() {
    let pid = 1000;
    const out = [];
    for (const session of contTerminals.values()) {
      const host = (pid += 10);
      const shell = host + 1;
      const agent = host + 2;
      const fg = session.psMode === "shell" ? shell : agent;
      out.push(`${host} 1 ${host} -1 ?? node ptyhost.js --sock ${sockOf(session)}`);
      out.push(`${shell} ${host} ${shell} ${fg} ttys0${host % 100} -zsh`);
      if (session.psMode === "claude") out.push(`${agent} ${shell} ${agent} ${fg} ttys0${host % 100} node /tmp/fake/claude --settings x`);
      if (session.psMode === "codex") out.push(`${agent} ${shell} ${agent} ${fg} ttys0${host % 100} codex --yolo`);
    }
    return out.join("\n");
  }
  const cont = createAgentContinue({
    terminals: contTerminals,
    isReviewTerminal: (session) => session.review === true,
    isShuttingDown: () => contShuttingDown,
    writeTerminalInput(session, data) {
      if (session.rejectWrites) return false;
      session.writes.push(data);
      session.shellInputAt = Date.now();
      // Claude echoes a paste into its box (`echo`: what it shows).
      if (data === PASTE && session.echo) session.mirror.feed(`\x1b[36;3H${session.echo}`);
      return true;
    },
    mirrorForRead: (session, options) => {
      session.seedRead = options?.seed === true;
      return session.noMirror ? null : session.mirror;
    },
    listProcessTree: async () => {
      if (psThrows) throw new Error("ps failed");
      await psHook?.();
      return psText();
    },
    sessionSocketPath: sockOf,
    currentClaudeProviderStatus: (session) => (session.providerStatus ? { status: session.providerStatus } : null),
    claudeRoutingStatus: (id) => contTerminals.get(id)?.routing ?? null,
    workflowLiveRemainingMs: (session) => session.workflowLiveMs || 0,
    clearHotAttentionForUserSubmit: (session, options) => dispositions.push(["clear", session.id, options?.submittedAtMs]),
    markAiWorkStarted: (session, extra) => dispositions.push(["start", session.id, extra?.source]),
    scheduleAiWorkFinished: (session) => dispositions.push(["schedule", session.id]),
    pasteGapMs: 5,
    delay: async (ms) => {
      await gapHook?.();
      await sleep(ms);
    },
    log: (line) => logs.push(line),
  });
  let contSeq = 0;
  function stopped({ bytes = composerBytes(), stop = null, ...fields } = {}) {
    contSeq += 1;
    const id = `cont${String(contSeq).padStart(3, "0")}-0000-4000-8000-000000000000`;
    const mirror = createTerminalScreen({ cols: COLS, rows: ROWS });
    mirror.feed(bytes);
    const now = Date.now();
    const session = {
      id,
      host: "ptyhost",
      hostLink: { isClosed: () => false },
      pendingHostInput: [],
      ptyProcess: {},
      activity: {
        state: "finished",
        kind: "claude",
        updatedAt: new Date(now - 60_000).toISOString(),
        stop: stop || buildAgentStop({ error: "server_error", message: SLEEP_MID, at: now - 60_000 }),
      },
      aiSession: { kind: "claude", command: "claude" },
      agentResume: { provider: "claude", sessionId: "5ab3c0de-5555-4666-8777-888899990000", foregroundActive: true },
      agentLifecycleGeneration: 3,
      shellPreexecAt: now - 100_000,
      shellPrecmdAt: now - 200_000,
      shellInputAt: now - 60_000,
      mirror,
      psMode: "claude",
      echo: "continue",
      writes: [],
      ...fields,
    };
    contTerminals.set(id, session);
    return session;
  }
  const one = async (session, stopAt = session.activity.stop?.at) =>
    (await cont.continueStopped([{ terminalId: session.id, stopAt }]))[0];
  const disposed = (session) => dispositions.filter((entry) => entry[1] === session.id);

  // The happy path: paste, the box shows it, Enter, the disposition at the Enter.
  {
    const session = stopped();
    const before = Date.now();
    const got = await one(session);
    const steps = disposed(session);
    check(
      "continue: an empty box under a continuable stop is continued",
      got.result === "continued" && got.terminalId === session.id && !("detail" in got),
      JSON.stringify(got),
    );
    check(
      "continue: exactly the bracketed paste, then Enter as its own write",
      JSON.stringify(session.writes) === JSON.stringify([PASTE, "\r"]),
      JSON.stringify(session.writes),
    );
    check(
      "continue: the Enter is the user's submit (hot item cleared at it, the turn started from input, the settle armed)",
      steps.length === 3 && steps[0][0] === "clear" && steps[0][2] >= before && steps[1][2] === "input" && steps[2][0] === "schedule",
      JSON.stringify(steps),
    );
    check("continue: the mirror read seeds a dormant mirror (a decision read)", session.seedRead === true);
    check("continue: the verified submit counts as run evidence", session.aiRunEvidence === true);
    check(
      "continue: one log line per item",
      logs.at(-1) === `[agent-continue] ${session.id.slice(0, 8)} continued`,
      logs.at(-1),
    );
  }
  // A pool-cooldown stop stored before 2026-10-29 (reason rate-limit,
  // continuable false) is judged by today's rules and continued.
  {
    const legacy = { ...buildAgentStop({ error: "rate_limit", message: POOL_COOLDOWN, at: Date.now() - 60_000 }), reason: "rate-limit", label: "Usage limit", continuable: false };
    const session = stopped({ stop: legacy });
    const got = await one(session);
    check(
      "continue: a pool-cooldown stop stored as a usage limit is continued by today's rules",
      got.result === "continued" && JSON.stringify(session.writes) === JSON.stringify([PASTE, "\r"]),
      JSON.stringify(got),
    );
  }
  // The notice over the opening rule (the real post-sleep frame) still continues.
  {
    const session = stopped({ bytes: composerBytes({ open: `${NOTICE}${"─".repeat(19)}` }) });
    const got = await one(session);
    check("continue: the runner notice over the opening rule", got.result === "continued", JSON.stringify(got));
  }
  // Every refusal before the paste writes nothing and disposes of nothing.
  const refusals = [
    ["a stale stopAt", () => [stopped(), "2026-10-16T00:00:00.000Z"], "stale"],
    ["a terminal that went running", () => { const s = stopped(); s.activity = { state: "running", kind: "claude" }; return [s]; }, "stale"],
    ["a finished terminal without a stop", () => { const s = stopped(); delete s.activity.stop; return [s, "2026-10-16T00:00:00.000Z"]; }, "stale"],
    ["a usage-limit stop", () => [stopped({ stop: buildAgentStop({ error: "rate_limit", message: "API Error: You've hit your usage limit" }) })], "not-continuable"],
    ["a usage-limit stop whose stored flag says continuable", () => [stopped({ stop: { ...buildAgentStop({ error: "rate_limit", message: "API Error: You've hit your usage limit" }), continuable: true } })], "not-continuable"],
    ["a closed terminal", () => [stopped({ closed: true })], "gone"],
    ["an exited terminal", () => [stopped({ exitedAt: Date.now() })], "gone"],
    ["a hibernated terminal", () => [stopped({ hibernatedAt: Date.now() })], "gone"],
    ["a review terminal", () => [stopped({ review: true })], "review"],
    ["a restoring terminal", () => [stopped({ agentBootReconcilePromise: Promise.resolve() })], "restoring"],
    ["no agent in the foreground (aiSession gone)", () => [stopped({ aiSession: null })], "exited"],
    ["the bound Claude root exited", () => [stopped({ agentResume: { provider: "claude", foregroundActive: false } })], "exited"],
    ["zsh drew a prompt after Claude started", () => [stopped({ shellPrecmdAt: Date.now() - 1000 })], "exited"],
    ["a Codex session", () => [stopped({ aiSession: { kind: "codex", command: "codex" } })], "not-claude"],
    ["another provider bound live", () => [stopped({ agentResume: { provider: "codex", foregroundActive: true } })], "not-claude"],
    ["a pending done confirmation", () => [stopped({ aiPendingDone: { timer: null } })], "busy"],
    ["a root held on its child work", () => [stopped({ aiSignalHold: true })], "busy"],
    ["a live workflow hold", () => [stopped({ workflowLiveMs: 5000 })], "busy"],
    ["a ptyhost link down", () => [stopped({ hostLink: null })], "link-down"],
    ["a closed ptyhost link", () => [stopped({ hostLink: { isClosed: () => true } })], "link-down"],
    ["input still queued for a splice", () => [stopped({ pendingHostInput: ["x"] })], "link-down"],
    ["the runner's tracker sees a draft", () => [stopped({ routing: { phase: "active", input: { clean: false, reason: "draft-input" } } })], "draft"],
    ["the runner moving Claude to another account", () => [stopped({ routing: { phase: "planning", input: { clean: true } } })], "busy"],
    ["ps shows the shell in the foreground", () => [stopped({ psMode: "shell" })], "exited"],
    ["ps shows Codex in the foreground", () => [stopped({ psMode: "codex" })], "not-claude"],
    ["Claude's own status is busy", () => [stopped({ providerStatus: "busy" })], "busy"],
    ["Claude's own status is waiting (a dialog)", () => [stopped({ providerStatus: "waiting" })], "dialog"],
    ["no mirror", () => [stopped({ noMirror: true })], "screen-unknown"],
    ["a frame mid-repaint", () => [stopped({ bytes: `${composerBytes()}\x1b[?2026h` })], "screen-unknown"],
    ["a typed draft", () => [stopped({ bytes: composerBytes({ input: "half typed", cursor: [36, 13] }) })], "draft"],
    ["a queued prompt", () => [stopped({ bytes: composerBytes({ input: DIM("Press up to edit queued messages") }) })], "queued"],
    ["a dialog on screen", () => [stopped({ bytes: DIALOG_BYTES })], "dialog"],
    ["a live spinner", () => [stopped({ bytes: composerBytes({ extra: { 5: "✻ Thinking… (esc to interrupt · 3s)" } }) })], "busy"],
    ["bracketed paste off", () => [stopped({ bytes: composerBytes({ paste: false }) })], "no-paste"],
    ["a pending workflow row under a notice-opened box", () => [stopped({ bytes: composerBytes({ open: `${NOTICE}${"─".repeat(19)}`, below: { 40: PENDING_WORKFLOW } }) })], "busy"],
    ["the cursor outside the box", () => [stopped({ bytes: composerBytes({ cursor: [41, 1] }) })], "screen-unknown"],
  ];
  for (const [name, make, want] of refusals) {
    const [session, stopAt] = make();
    const got = await one(session, stopAt ?? session.activity.stop?.at);
    check(
      `continue: ${name} -> ${want}, nothing written`,
      got.result === want && session.writes.length === 0 && disposed(session).length === 0,
      JSON.stringify({ got, writes: session.writes }),
    );
  }
  {
    const got = await cont.continueStopped([{ terminalId: "nope-0000", stopAt: "2026-10-16T00:00:00.000Z" }]);
    check("continue: an unknown terminal is gone", got[0]?.result === "gone", JSON.stringify(got));
  }
  {
    contShuttingDown = true;
    const session = stopped();
    const got = await one(session);
    contShuttingDown = false;
    check("continue: a restarting server types nothing", got.result === "failed" && got.detail === "restarting" && !session.writes.length, JSON.stringify(got));
  }
  {
    psThrows = true;
    const session = stopped();
    const got = await one(session);
    psThrows = false;
    check("continue: no process sample, no typing", got.result === "failed" && got.detail === "no-process-sample" && !session.writes.length, JSON.stringify(got));
  }
  // The runner's tracker refuses only on text it saw typed: its other unclean
  // reasons stick after a mouse report or an unmatched prompt until the next
  // manual Enter, and the screen decides those.
  for (const reason of ["awaiting-prompt-confirmation", "input-after-prompt", "unacknowledged-input", "unrecognized-prompt-edit", "incomplete-terminal-input"]) {
    const session = stopped({ routing: { phase: "active", input: { clean: false, reason } } });
    const got = await one(session);
    check(`continue: the tracker's ${reason} over an empty box is no draft`, got.result === "continued", JSON.stringify(got));
  }
  {
    const session = stopped({ routing: { phase: "active", input: { clean: false, reason: "unrecognized-prompt-edit" } }, bytes: composerBytes({ input: "half typed", cursor: [36, 13] }) });
    const got = await one(session);
    check("continue: a real draft under an opaque tracker reason is still refused (the screen)", got.result === "draft" && !session.writes.length, JSON.stringify(got));
  }
  {
    const session = stopped({ host: "dtach", hostLink: null });
    const got = await one(session);
    check("continue: a legacy dtach entry has no link to be down", got.result === "continued", JSON.stringify(got));
  }
  // Input since the attempt began, before the paste: nothing is written.
  {
    const session = stopped();
    psHook = () => {
      session.shellInputAt = Date.now() + 1;
    };
    const got = await one(session);
    psHook = null;
    check("continue: a keystroke during the checks -> input-raced, nothing written", got.result === "input-raced" && !session.writes.length, JSON.stringify(got));
  }
  // After the paste: no Enter unless the box shows exactly the paste.
  const afterPaste = [
    ["Claude never echoed the paste", () => stopped({ echo: "" }), null, "input-raced"],
    ["a draft the read missed is in front of it", () => stopped({ echo: "xcontinue" }), null, "input-raced"],
    ["Claude exited in the gap", () => stopped(), (s) => { s.aiSession = null; }, "exited"],
    ["a new Claude invocation in the gap", () => stopped(), (s) => { s.aiSession = { kind: "claude", command: "claude" }; }, "exited"],
    ["a keystroke in the gap", () => stopped(), (s) => { s.shellInputAt = Date.now() + 5; }, "input-raced"],
    ["the stop went away in the gap", () => stopped(), (s) => { s.activity = { state: "running", kind: "claude" }; }, "stale"],
    ["the link dropped in the gap", () => stopped(), (s) => { s.hostLink = null; }, "link-down"],
    ["a turn started on its own in the gap", () => stopped(), (s) => { s.mirror.feed("\x1b[5;1H✻ Thinking… (esc to interrupt · 3s)\x1b[36;11H"); }, "busy"],
  ];
  for (const [name, make, inGap, want] of afterPaste) {
    const session = make();
    gapHook = inGap ? () => inGap(session) : null;
    const got = await one(session);
    gapHook = null;
    check(
      `continue: ${name} -> ${want}, the paste left unsent (no Enter)`,
      got.result === want && JSON.stringify(session.writes) === JSON.stringify([PASTE]) && disposed(session).length === 0,
      JSON.stringify({ got, writes: session.writes }),
    );
  }
  {
    // The runner's tracker counts the paste itself as a draft: only before the paste.
    const session = stopped({ routing: { phase: "active", input: { clean: true, reason: null } } });
    gapHook = () => {
      session.routing = { phase: "active", input: { clean: false, reason: "draft-input" } };
    };
    const got = await one(session);
    gapHook = null;
    check("continue: the tracker seeing the paste as a draft never withholds its Enter", got.result === "continued", JSON.stringify(got));
  }
  {
    const session = stopped({ rejectWrites: true });
    const got = await one(session);
    check("continue: a refused write -> failed", got.result === "failed" && got.detail === "paste-rejected", JSON.stringify(got));
  }
  // The lock: a second click on the same terminal while one is in flight.
  {
    const session = stopped();
    let release;
    psHook = () => new Promise((resolve) => (release = resolve));
    const first = cont.continueStopped([{ terminalId: session.id, stopAt: session.activity.stop.at }]);
    await sleep(5);
    const second = await cont.continueStopped([{ terminalId: session.id, stopAt: session.activity.stop.at }]);
    psHook = null;
    release();
    const firstResult = await first;
    check(
      "continue: a second click mid-attempt -> in-flight; the first finishes once",
      second[0].result === "in-flight" && firstResult[0].result === "continued" &&
        JSON.stringify(session.writes) === JSON.stringify([PASTE, "\r"]),
      JSON.stringify({ first: firstResult, second, writes: session.writes }),
    );
    // (The fake activity machine stays finished: the box still shows the word.)
    const again = await one(session);
    check(
      "continue: a re-click while the word is still in the box types nothing more",
      again.result === "draft" && session.writes.length === 2,
      JSON.stringify(again),
    );
  }
  // Several terminals in one click, each its own answer, in order.
  {
    const a = stopped();
    const b = stopped({ bytes: composerBytes({ input: "half typed", cursor: [36, 13] }) });
    const c = stopped();
    const got = await cont.continueStopped([a, b, c].map((s) => ({ terminalId: s.id, stopAt: s.activity.stop.at })));
    check(
      "continue: a batch answers per terminal in order",
      got.map((r) => r.result).join() === "continued,draft,continued" && got.map((r) => r.terminalId).join() === [a, b, c].map((s) => s.id).join(),
      JSON.stringify(got),
    );
  }
  for (const s of contTerminals.values()) s.mirror?.dispose();
}

// The route's body.
{
  const at = "2026-10-16T05:39:08.076Z";
  const item = (terminalId, stopAt = at) => ({ terminalId, stopAt });
  for (const [name, body] of [
    ["no body", null],
    ["an array body", [item("a")]],
    ["no items", {}],
    ["an empty list", { items: [] }],
    ["items not a list", { items: "a" }],
    [`more than ${AGENT_CONTINUE_MAX_ITEMS} items`, { items: Array.from({ length: AGENT_CONTINUE_MAX_ITEMS + 1 }, (_, i) => item(`t${i}`)) }],
    ["a missing terminalId", { items: [{ stopAt: at }] }],
    ["a terminalId with a slash", { items: [item("../x")] }],
    ["a missing stopAt", { items: [{ terminalId: "a" }] }],
    ["a stopAt that is no time", { items: [item("a", "soon")] }],
  ]) {
    const got = parseContinueStoppedItems(body);
    check(`route body: ${name} is malformed`, got.ok === false && typeof got.error === "string", JSON.stringify(got));
  }
  const got = parseContinueStoppedItems({ items: [item("a"), item("b"), item("a", "2026-10-16T06:00:00.000Z")], extra: 1 });
  check(
    "route body: deduplicated by terminal, the first wins",
    got.ok && JSON.stringify(got.items) === JSON.stringify([item("a"), item("b")]),
    JSON.stringify(got),
  );
  check(
    `route body: ${AGENT_CONTINUE_MAX_ITEMS} items are fine`,
    parseContinueStoppedItems({ items: Array.from({ length: AGENT_CONTINUE_MAX_ITEMS }, (_, i) => item(`t${i}`)) }).ok === true,
  );
}

done("probe-agent-stop");
