// Unit probe for the prompt-dismissed exit from "waiting" (agent-activity.js
// applyPromptGoneSample; the 2026-10-05 stuck waiting-for-input incident).
//
// The incident: a dynamic-workflow agent raised a Bash permission dialog, drawn
// in the ROOT Claude TUI while the root sat idle-but-held "running" on that
// workflow. The screen sampler opened the wait, a root Notification
// (permission_prompt — Claude never tags it with agent_id) re-confirmed it 6s
// later, the user pressed "1", the dialog vanished and the input box came back
// — and nothing ended the wait: from "waiting" only a busy/background verdict
// exited, no hook fires on an answer, and the held root painted no spinner. The
// tab stayed yellow and the WAKE waiting-for-input item open for 20+ minutes.
//
// Drives the REAL createAgentActivity (test/helpers/activity-harness.mjs: fake
// registry/host/notification store, the REAL task store on a temp dir) with
// incident-shaped frames rendered by the REAL headless mirror (terminal-screen.js)
// and sampled through the same observeAgentActivity → runAgentScreenSample path
// the server uses. Timings are scaled down (live: fence 2500ms > span 1000ms >
// throttle 300ms, late-signal window 3000ms; here 600 > 200 > 10, late window
// 300 — the fence well clear of the span so a fence-less build resolves long
// before the fence check looks) and the cases run concurrently. No server boot,
// no network; the temp dir is removed before finish().

import fs from "node:fs";
import { check, finish, sleep } from "./probe-lib.mjs";
import { createActivityHarness, isolatedStateDir, until } from "../test/helpers/activity-harness.mjs";

// Before any server module loads: config.js reads the state dir at evaluation.
const tmp = isolatedStateDir("rv-probe-waiting-");

const { createTerminalScreen, SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { agentFooterLines, classifyAgentFooter, agentFooterHasInputChrome, agentFooterShowsPendingDialog } =
  await import("../agent-activity-lib.js");

function done(label) {
  fs.rmSync(tmp, { recursive: true, force: true });
  finish(label);
}

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping)");
  done("probe-agent-activity-waiting");
}

const FENCE_MS = 600;
const SPAN_MS = 200;
const THROTTLE_MS = 10;
const LATE_SIGNAL_MS = 300;
const FOOTER_ROWS = 12;
const COLS = 153;
const ROWS = 26;
// Positive outcomes are polled (until); negative ones wait a fixed window past
// the debounce span.
const PAST_SPAN_MS = SPAN_MS + 150;

// --- frames (shapes copied from the incident transcript, 153x26) -------------
const CLEAR = "\x1b[2J\x1b[H";
const at = (row) => `\x1b[${row};1H`;
const rows = (map) => CLEAR + Object.entries(map).map(([r, text]) => at(r) + text).join("");
const RULE = "─".repeat(COLS);
const DASH = "╌".repeat(COLS);
const PROSE = "⏺ The two fix agents are still running. Each will do one repair round if its reviewer finds a real problem.";
const DIALOG_TOP = {
  5: RULE,
  6: ' Bash command · from the "wave2-minor-fixes" workflow',
  7: " Make scratch copies with each fix reverted",
  8: DASH,
  9: " │ SP=/private/tmp/scratchpad; for v in revC revD; do mkdir -p $SP/$v; cp -R . $SP/$v; done",
  16: DASH,
  17: " │ Command writes to a possibly-empty variable path: $SP/$v",
};
// Claude 2.1.288's input box: rule (carrying its mode label), the "❯" row,
// rule, then the status and mode lines and the workflow row.
const INPUT_BOX = {
  19: `${"─".repeat(COLS - 13)} ultracode ─`,
  20: "❯ after wave 2 lands, do the lazy seeding one too",
  21: RULE,
  22: "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 report-viewer",
  23: "  ⏵⏵ bypass permissions on · 2 shells, 1 monitor · ← for agents",
  25: "  ◯ wave2-minor-fixes  ▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱  1/3 · 16m26s · ↓ 596.2k tokens",
};
const FRAMES = {
  // The workflow agent's dialog, fully painted (the countdown ticks each second).
  dialog: rows({
    1: PROSE,
    ...DIALOG_TOP,
    18: " ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking progress on an unattended session",
    21: " Do you want to proceed?",
    22: " ❯ 1. Yes",
    23: "   2. No",
    25: " Esc to cancel · Tab to amend",
  }),
  // The dialog's first paint (incident offset 5034250): the warning half drawn,
  // the OLD input box still below, no prompt row yet — one sample of "gone".
  firstPaint: rows({ 1: PROSE, ...DIALOG_TOP, 18: " ⚠ Claude Code will automatically deny t", ...INPUT_BOX }),
  // Answered: the input box is back. The dialog's last row lingers under it for
  // a few frames (incident offset 5053150) — residue, not a pending dialog.
  answeredResidue: rows({ 10: PROSE, ...INPUT_BOX, 25: " Esc to cancel · Tab to amend" }),
  answered: rows({ 10: PROSE, ...INPUT_BOX }),
  // Answered with a long draft restored into the box: its opening rule and "❯"
  // row sit ABOVE the 12-row footer window; only the draft tail, the closing
  // rule and the chrome are inside it.
  answeredTallDraft: rows({
    5: PROSE,
    9: INPUT_BOX[19],
    10: "❯ after wave 2 lands, do the lazy seeding one too,",
    ...Object.fromEntries(Array.from({ length: 10 }, (_, k) => [11 + k, `  then follow-up item ${k + 1},`])),
    21: RULE,
    22: INPUT_BOX[22],
    23: INPUT_BOX[23],
    25: INPUT_BOX[25],
  }),
  // A short pane clipping the dialog's prompt rows (the incident replayed at
  // 153x18 reads "unknown"): neither a prompt nor the input box. Never proof —
  // not even when the dialog's own command names the box's chrome words.
  clipped: rows({ 1: PROSE, ...DIALOG_TOP, 18: " ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking" }),
  clippedChromeText: rows({
    1: PROSE,
    ...DIALOG_TOP,
    15: ' │ rg -n "bypass permissions|accept edits|plan mode" agent-activity-lib.js',
    16: " │ grep -n '86% left · ? for shortcuts · shift+tab to cycle' probe.log",
    18: " ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking",
    20: " Esc to cancel · Tab to amend",
  }),
  // A history redraw caught mid-paint: an echoed prompt and prose naming the
  // box's chrome words, but no input box.
  historyRedraw: rows({
    14: "⏺ I'll switch to plan mode first, then accept edits — bypass permissions stays on.",
    16: "✻ Worked for 3m 2s",
    18: "❯ next thing please",
    20: "  Context 86% left · ? for shortcuts",
  }),
  // A ruled block holding an echoed "❯" line with NO status/mode chrome under
  // its closing rule (quoted output, a redraw before the chrome rows paint).
  ruledEcho: rows({
    12: RULE,
    13: "❯ continue",
    14: RULE,
    15: "⏺ Picking up where the two fix agents left off.",
    18: "✻ Worked for 3s",
  }),
  // Mid-redraw: only the previous turn's completion transient is painted.
  workedOnly: rows({ 18: "⏺ Done.", 20: "✻ Worked for 3s" }),
  // Still pending, dialog off screen (Claude 2.1.288 bundle shapes): the ctrl+o
  // transcript view's footer row, and a typing-deferred dialog's row above the
  // still-visible input box. Both sit with idle chrome and no prompt row.
  transcriptView: rows({
    10: PROSE,
    24: "  dialog waiting · Showing detailed transcript · ctrl+o to toggle · ↑↓ scroll · v to open in editor · ? for shortcuts",
  }),
  typingDeferred: rows({
    10: PROSE,
    18: "  Waiting for permission…",
    ...INPUT_BOX,
    20: "❯ also check the lazy seed",
  }),
  // An AskUserQuestion dialog deferred while a draft is being typed.
  draftDeferred: rows({
    10: PROSE,
    18: "  Claude has a question for you — it shows once you send or clear what you're typing.",
    ...INPUT_BOX,
    20: "❯ also check the lazy seed",
  }),
  // The same under a six-row draft and a second workflow row: the box's
  // opening rule and the deferred row above it sit OUTSIDE the footer window
  // (its 12 non-blank rows).
  typingDeferredTall: rows({
    10: PROSE,
    13: "  Waiting for permission…",
    14: RULE,
    15: "❯ also check the lazy seed,",
    16: "  then the restart probe,",
    17: "  then the reload probe,",
    18: "  then the boot marks,",
    19: "  then the shutdown line,",
    20: "  and land it.",
    21: RULE,
    22: INPUT_BOX[22],
    23: INPUT_BOX[23],
    25: INPUT_BOX[25],
    26: "  ◯ lazy-seed-review  ▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱  1/4 · 2m03s · ↓ 88.1k tokens",
  }),
  // The user's own `!npm test` running (Claude 2.1.288: the echo, the output
  // tail and its elapsed time, NO spinner). While it runs Claude keeps any new
  // permission request HIDDEN — input box and chrome on screen, no veto row —
  // yet the hidden dialog still sends its Notification.
  bashProgress: rows({
    8: PROSE,
    10: "! npm test",
    11: "  ⎿  PASS scripts/a.test.js",
    12: "     PASS scripts/b.test.js",
    13: "     +214 lines (14s)",
    ...INPUT_BOX,
  }),
  // Esc on the dialog: Claude's abort transient above the input box.
  interrupted: rows({ 10: PROSE, 16: "  ⎿  Interrupted · What should Claude do instead?", ...INPUT_BOX }),
  // An abort transient beside a typing-deferred dialog's row: still pending.
  interruptedPending: rows({
    10: PROSE,
    15: "  ⎿  Interrupted · What should Claude do instead?",
    18: "  Waiting for permission…",
    ...INPUT_BOX,
  }),
  // The root resumed working.
  busy: rows({ 10: PROSE, 17: "✻ Cogitating… (esc to interrupt · 3s)", ...INPUT_BOX }),
};
const LINES = {};
for (const [name, bytes] of Object.entries(FRAMES)) {
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(bytes);
  LINES[name] = (await screen.readViewport()).lines;
  screen.dispose();
}
const footerOf = (name) => agentFooterLines(LINES[name], FOOTER_ROWS).join("\n");
// Exactly what runAgentScreenSample computes.
const sampleOf = (name) => ({
  verdict: classifyAgentFooter(footerOf(name)),
  chrome: agentFooterHasInputChrome(LINES[name].join("\n"), { footerRows: FOOTER_ROWS }),
  pending: agentFooterShowsPendingDialog(footerOf(name)),
});
const fixture = (name, verdict, chrome, pending = false) => {
  const got = sampleOf(name);
  check(
    `fixture: ${name} → ${verdict}${chrome ? " WITH" : ", no"} input box${pending ? ", pending dialog" : ""}`,
    got.verdict === verdict && got.chrome === chrome && got.pending === pending,
    JSON.stringify(got),
  );
};

// Fixture sanity: the frames classify the way the incident capture did.
fixture("dialog", "waiting", false);
fixture("firstPaint", "idle", true); // the transient the debounce absorbs
fixture("answeredResidue", "idle", true);
fixture("answered", "idle", true);
fixture("answeredTallDraft", "idle", true); // the box found above the footer window
fixture("clipped", "unknown", false);
fixture("clippedChromeText", "idle", false); // chrome words, no box
fixture("historyRedraw", "idle", false); // echo + prose, no box
fixture("ruledEcho", "idle", false); // a box shape without its chrome
fixture("workedOnly", "idle", false);
fixture("transcriptView", "idle", false, true);
fixture("typingDeferred", "idle", false, true);
fixture("draftDeferred", "idle", false, true);
fixture("typingDeferredTall", "idle", false); // vetoed above the box, outside the footer
fixture("bashProgress", "idle", true); // indistinguishable from an answer by itself
fixture("interrupted", "interrupted", true);
fixture("interruptedPending", "interrupted", false, true);
fixture("busy", "busy", true);

// --- the activity machine under test ------------------------------------------
const {
  activity, cardEntities, newSession, show, parkedRead, state, ageSignal, notification,
  hotItem, hotOpen, hotCleared, cardOps, lastCardOp, cardMark, neverResolvedSince, dispose,
} = await createActivityHarness({
  tmp,
  constants: {
    AI_SIGNAL_FENCE_MS: FENCE_MS,
    SCREEN_FOOTER_ROWS: FOOTER_ROWS,
    SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
    AI_PROMPT_GONE_MIN_SPAN_MS: SPAN_MS,
    AI_PROMPT_LATE_SIGNAL_MS: LATE_SIGNAL_MS,
  },
  frames: LINES,
  initialFrame: "answered",
  idPrefix: "probe-waiting",
});

// The same frame repainted `n` times, half a span apart (a countdown tick, a
// spinner-less status update): enough samples to clear if they were proof.
async function hold(session, frame, n = 3) {
  for (let i = 0; i < n; i += 1) {
    await show(session, frame);
    await sleep(SPAN_MS / 2);
  }
  await sleep(PAST_SPAN_MS);
}

// The incident's lead-in: a root Stop that reported a still-running workflow
// (held "running"), minutes of quiet, then the workflow agent's dialog.
async function heldRunningThenDialog(kind = "claude") {
  const session = newSession("idle", kind);
  activity.applyAgentSignal(session, "running");
  ageSignal(session);
  await show(session, "dialog");
  return session;
}

// Each case drives its own terminal, so the cases run CONCURRENTLY (the probe
// is mostly timer waits); every case records into its own list, reported in
// case order afterwards.
const cases = [];

// A. THE INCIDENT: screen-opened wait, root Notification 6s later, user picks
//    "1", the dialog vanishes and the screen goes quiet on the input box.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  check("A: held root + dialog on screen → waiting, WAKE item open, card ingested",
    state(session) === "waiting" && hotOpen(session) && lastCardOp(session)?.type === "waiting",
    `${state(session)} ${JSON.stringify(hotItem(session)?.state)}`);
  notification(session); // Notification(permission_prompt)
  ageSignal(session); // the user answers later
  activity.observeAiInput(session, "1"); // the menu pick (no Enter)
  await show(session, "answeredResidue");
  check("A: one gone sample is not enough (debounced)", state(session) === "waiting");
  // NO further output: the re-sample timer alone must finish it.
  check("A: dialog answered → back to running, wait over",
    await until(() => state(session) !== "waiting") && state(session) === "running", state(session));
  check("A: the pre-wait signal-hold is restored (no fabricated Work-completed timer)",
    session.aiSignalHold === true && !session.aiFinishTimer);
  check("A: WAKE waiting-for-input item cleared", hotCleared(session), JSON.stringify(hotItem(session)));
  check("A: agent card resolved as superseded",
    lastCardOp(session)?.op === "resolve" && lastCardOp(session)?.reason === "superseded",
    JSON.stringify(lastCardOp(session)));
  // The held root's eventual exact completion still lands.
  activity.applyAgentSignal(session, "done");
  check("A: the workflow's own Stop later still completes the turn", state(session) === "finished");
});

// B. A single transient gone sample (the dialog's first paint), alternating
//    gone/dialog samples, and two gone samples closer together than the span
//    never clear — not even for a moment.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  const mark = cardMark(session);
  await show(session, "firstPaint");
  await sleep(SPAN_MS / 2);
  await show(session, "dialog");
  await sleep(PAST_SPAN_MS);
  check("B: one transient gone sample, then the dialog again → still waiting", state(session) === "waiting");
  for (let i = 0; i < 4; i += 1) {
    await show(session, "firstPaint");
    await sleep(SPAN_MS / 2);
    await show(session, "dialog");
  }
  await sleep(PAST_SPAN_MS);
  check("B: alternating gone/dialog samples → still waiting, item open, never resolved",
    state(session) === "waiting" && hotOpen(session) && neverResolvedSince(session, mark),
    JSON.stringify(cardOps(session).slice(mark)));

  const quick = await heldRunningThenDialog();
  const quickMark = cardMark(quick);
  await show(quick, "firstPaint");
  await show(quick, "firstPaint"); // a second gone sample ~40ms later: inside the span
  await show(quick, "dialog");
  await sleep(PAST_SPAN_MS);
  check("B: two gone samples closer than the span, then the dialog → never resolved",
    state(quick) === "waiting" && neverResolvedSince(quick, quickMark),
    JSON.stringify(cardOps(quick).slice(quickMark)));
});

// C. Gone samples inside the post-signal fence don't count — then the fence's
//    end re-samples on its own and the quiet answered screen completes it.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  const mark = cardMark(session);
  notification(session); // a fresh Notification: the fence starts now
  await show(session, "answered");
  await show(session, "answered");
  await sleep(PAST_SPAN_MS); // ~0.43s: past the span, well inside the 0.6s fence
  check("C: gone samples inside the fence → still waiting, never resolved",
    state(session) === "waiting" && neverResolvedSince(session, mark),
    JSON.stringify(cardOps(session).slice(mark)));
  await until(() => state(session) !== "waiting");
  check("C: after the fence, the quiet answered screen ends the wait",
    state(session) === "running" && session.aiSignalHold === true && hotCleared(session),
    state(session));
});

// D. A wait whose turn ENDED on a question (Stop/notify "message") keeps its
//    input box as the answer field: never cleared by the screen — even when a
//    dialog was seen during it. A dialog wait joined by such a Stop is a
//    message wait from then on.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.markAiWorkStarted(session, { source: "signal" });
  activity.applyAgentSignal(session, "waiting"); // Stop: final message asks a question
  ageSignal(session);
  await show(session, "dialog"); // a dialog seen during the wait
  await hold(session, "answered");
  check("D: message-origin wait (dialog seen, then the input box) → stays waiting",
    state(session) === "waiting" && hotOpen(session));

  const downgraded = await heldRunningThenDialog();
  activity.applyAgentSignal(downgraded, "waiting"); // a question Stop lands on the dialog wait
  ageSignal(downgraded);
  await hold(downgraded, "answered");
  check("D: a dialog wait joined by a question Stop → stays waiting", state(downgraded) === "waiting");
});

// E. Footers with no input box are never proof, whatever chrome WORDS they
//    show: dialog rows with no prompt row in the window (incl. a command that
//    names the chrome), a history redraw caught mid-paint, and a ruled echo
//    with no chrome under it.
cases.push(async (check) => {
  await Promise.all(["clipped", "clippedChromeText", "historyRedraw", "ruledEcho"].map(async (frame) => {
    const session = await heldRunningThenDialog();
    ageSignal(session);
    await hold(session, frame, 4);
    check(`E: ${frame} → stays waiting`, state(session) === "waiting" && hotOpen(session));
  }));
});

// F. Nobody at the keyboard: the countdown ticks, Claude auto-denies, the dialog
//    goes away on its own — the wait ends without any input.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  for (let i = 0; i < 3; i += 1) await show(session, "dialog"); // countdown repaints
  await show(session, "answered");
  await until(() => state(session) !== "waiting");
  check("F: auto-denied dialog gone, no keystroke → wait ends (running, held)",
    state(session) === "running" && session.aiSignalHold === true && hotCleared(session));
});

// G. A Notification that opens the wait itself (the screen saw the dialog while
//    the tab was settled, so the screen alone didn't): needs a sighting of THIS
//    dialog — one the screen has not yet seen go away, or saw go away less than
//    the late-signal window ago (the hook's transit after a quick answer).
cases.push(async (check) => {
  const sighted = newSession("idle");
  await show(sighted, "dialog"); // seen, but idle tabs never turn yellow from the screen
  check("G: dialog seen on an idle tab → not waiting by itself", state(sighted) === "idle");
  sighted.aiPromptSeenAt -= 6000; // the Notification fires ~6s after the dialog mounted
  notification(sighted);
  ageSignal(sighted);
  await show(sighted, "answered");
  await until(() => state(sighted) !== "waiting");
  check("G: Notification for the dialog on screen → dismissed → back to idle",
    state(sighted) === "idle" && hotCleared(sighted) && lastCardOp(sighted)?.reason === "cleared",
    `${state(sighted)} ${JSON.stringify(lastCardOp(sighted))}`);

  const late = newSession("idle");
  await show(late, "dialog");
  await show(late, "answered"); // answered a moment before its Notification landed
  notification(late);
  ageSignal(late);
  await show(late, "answered");
  await until(() => state(late) !== "waiting");
  check("G: Notification landing just after a quick answer → ends at idle",
    state(late) === "idle" && hotCleared(late), state(late));

  const unseen = newSession("idle");
  notification(unseen);
  ageSignal(unseen);
  await hold(unseen, "answered");
  check("G: Notification whose dialog the screen never showed → stays waiting",
    state(unseen) === "waiting" && hotOpen(unseen));

  const stale = newSession("idle");
  await show(stale, "dialog");
  stale.aiPromptSeenAt -= 20_000; // an OLD dialog (no samples since)
  notification(stale);
  ageSignal(stale);
  await hold(stale, "answered");
  check("G: sighting older than the lookback → stays waiting", state(stale) === "waiting");
});

// H. Esc on the dialog: the abort transient over the input box ends the wait at
//    idle (the run was interrupted — never back to running). Beside a deferred
//    dialog's "Waiting for permission…" row it is no proof.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  ageSignal(session);
  await show(session, "interrupted");
  await until(() => state(session) !== "waiting");
  check("H: interrupted → idle, item cleared, card cleared",
    state(session) === "idle" && hotCleared(session) && lastCardOp(session)?.reason === "cleared",
    state(session));

  const pending = await heldRunningThenDialog();
  ageSignal(pending);
  await hold(pending, "interruptedPending");
  check("H: interrupted beside 'Waiting for permission…' → stays waiting",
    state(pending) === "waiting" && hotOpen(pending));
});

// P. The answer restores a long draft into the box: its "❯" row sits above the
//    classifier's footer window, and the wait must still end.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  ageSignal(session);
  await show(session, "answeredTallDraft");
  await until(() => state(session) !== "waiting");
  check("P: answered, tall draft restored → wait ends (running, held)",
    state(session) === "running" && session.aiSignalHold === true && hotCleared(session), state(session));
});

// I. The existing exit is unchanged: a trusted busy sample resumes at once.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  ageSignal(session);
  await show(session, "busy");
  await until(() => state(session) !== "waiting", 500);
  check("I: busy sample → running immediately, item cleared",
    state(session) === "running" && hotCleared(session));
});

// J. A wait raised from a FINISHED tab returns to finished QUIETLY when the
//    dialog goes away (answered or aborted): the un-reviewed completion's WAKE
//    item reverts to a manual-clear completion (never cleared), the card back
//    to "Work completed" with no new activity (no toast/OS push, now or from
//    the reconcile floor), and no breathe.
cases.push(async (check) => {
  await Promise.all(["answered", "interrupted"].map(async (frame) => {
    const session = newSession("idle");
    activity.markAiWorkStarted(session, { source: "signal" });
    activity.applyAgentSignal(session, "done");
    const finishedAt = session.idleEvidenceAt; // when the turn ended (Reviews reads it)
    await show(session, "dialog");
    notification(session);
    ageSignal(session);
    const waitingCard = cardEntities.get(`agent:${session.id}`);
    const waitingTs = waitingCard?.ts;
    check(`J(${frame}): finished → dialog Notification → waiting, WAKE item now waiting-for-input`,
      state(session) === "waiting" && hotOpen(session) && waitingCard?.type === "waiting",
      JSON.stringify(waitingCard));
    const mark = cardMark(session);
    await show(session, frame);
    await until(() => state(session) !== "waiting");
    const item = hotItem(session);
    const card = cardEntities.get(`agent:${session.id}`);
    check(`J(${frame}): dismissed → finished again, no breathe`,
      state(session) === "finished" && !session.activity.pulseUntil,
      JSON.stringify(session.activity));
    check(`J(${frame}): WAKE item stays open as a manual-clear completion, quietly`,
      item?.state === "open" && item?.hotType === "completion" && item?.hotClear === "manual" &&
        item?.log?.at(-1)?.event === "hot-quiet",
      JSON.stringify(item && { state: item.state, hotType: item.hotType, hotClear: item.hotClear, last: item.log?.at(-1) }));
    // Not the restore time: the first finish, ordered after the Notification's
    // busy evidence (Reviews reads idle >= busy).
    check(`J(${frame}): the turn still ended when it first finished`,
      Number.isFinite(finishedAt) &&
        session.idleEvidenceAt === Math.max(finishedAt, session.busyEvidenceAt + 1),
      `${finishedAt} busy ${session.busyEvidenceAt} → ${session.idleEvidenceAt}`);
    check(`J(${frame}): card silently back to "Work completed" (no new activity)`,
      card?.type === "work-complete" && card?.ts === waitingTs &&
        cardOps(session).length > mark &&
        cardOps(session).slice(mark).every((c) => c.op === "ingest" && !c.advanced),
      JSON.stringify(cardOps(session).slice(mark)));
    check(`J(${frame}): the reconcile floor's card carries the same ts (no re-alert)`,
      activity.agentCardPartial(session, "finished").ts === card?.ts);
    // The next real turn is ordinary again.
    activity.markAiWorkStarted(session, { source: "signal" });
    check(`J(${frame}): the next turn drops the quiet-restore card ts`,
      !Number.isFinite(session.aiQuietFinishCardTs));
  }));
});

// K. Still pending with the dialog OFF screen: the transcript view (ctrl+o),
//    a typing-deferred dialog (also under a draft too tall for the footer
//    window) and a draft-deferred question show idle chrome — none is an
//    answer.
cases.push(async (check) => {
  await Promise.all(["transcriptView", "typingDeferred", "draftDeferred", "typingDeferredTall"].map(async (frame) => {
    const session = await heldRunningThenDialog();
    ageSignal(session);
    await hold(session, frame);
    check(`K: ${frame} frame → stays waiting`, state(session) === "waiting" && hotOpen(session));
  }));
});

// L. A Notification for a dialog Claude keeps HIDDEN while the user's own `!cmd`
//    runs (input box + chrome on screen, no veto row): an earlier dialog's
//    sighting — answered and seen gone — must not vouch for it.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  await show(session, "answered");
  await until(() => state(session) !== "waiting");
  check("L: dialog A answered → its wait ends (running, held)", state(session) === "running");
  await show(session, "bashProgress"); // the user runs `!npm test`
  await sleep(LATE_SIGNAL_MS + 100); // B's Notification: >= 6s after a keystroke
  notification(session);
  const mark = cardMark(session);
  check("L: hidden dialog B's Notification opens a wait + WAKE item",
    state(session) === "waiting" && hotOpen(session));
  ageSignal(session);
  await hold(session, "bashProgress", 4);
  check("L: B stays waiting under the running `!cmd` (A's sighting is spent)",
    state(session) === "waiting" && hotOpen(session) && neverResolvedSince(session, mark),
    `${state(session)} ${JSON.stringify(cardOps(session).slice(mark))}`);
  // B finally draws once the command ends: sighted now, and its answer clears.
  await show(session, "dialog");
  await show(session, "answered");
  await until(() => state(session) !== "waiting");
  check("L: B drawn and answered → the wait ends", state(session) === "running" && hotCleared(session));

  // The same with no earlier wait: dialog A seen and answered on an idle tab.
  const unwaited = newSession("idle");
  await show(unwaited, "dialog");
  await show(unwaited, "answered");
  await show(unwaited, "bashProgress");
  await sleep(LATE_SIGNAL_MS + 100);
  notification(unwaited);
  ageSignal(unwaited);
  await hold(unwaited, "bashProgress", 4);
  check("L: no earlier wait, A seen gone → B's Notification stays waiting",
    state(unwaited) === "waiting" && hotOpen(unwaited));
});

// M. The machine needs the input BOX, not just an "idle" verdict: a bare
//    completion transient repeated past the span is no proof.
cases.push(async (check) => {
  const session = await heldRunningThenDialog();
  ageSignal(session);
  await hold(session, "workedOnly", 4);
  check("M: '✻ Worked for' transient only → stays waiting", state(session) === "waiting" && hotOpen(session));
});

// N. An UNHELD run (busy work, not parked on background work) resumes with its
//    dead-man settle re-armed, and no hold is invented.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.markAiWorkStarted(session, { source: "signal" });
  ageSignal(session);
  await show(session, "dialog");
  check("N: unheld run + dialog → waiting", state(session) === "waiting");
  await show(session, "answered");
  await until(() => state(session) !== "waiting");
  check("N: dismissed → running, no hold, settle timer armed",
    state(session) === "running" && !session.aiSignalHold && Boolean(session.aiFinishTimer),
    JSON.stringify({ state: state(session), hold: session.aiSignalHold, timer: Boolean(session.aiFinishTimer) }));
});

// O. Never while an exact completion is pending (its own confirmation read
//    decides), and never for Cursor (no box this exit can recognise; a Cursor
//    "running" keeps its card).
cases.push(async (check) => {
  const pendingDone = await heldRunningThenDialog();
  ageSignal(pendingDone);
  pendingDone.aiPendingDone = { at: Date.now() };
  await hold(pendingDone, "answered");
  check("O: pending exact completion → stays waiting", state(pendingDone) === "waiting");
  pendingDone.aiPendingDone = null;

  const cursor = newSession("idle", "cursor");
  activity.markAiWorkStarted(cursor, { source: "signal" });
  ageSignal(cursor);
  await show(cursor, "dialog");
  check("O: Cursor run + prompt on screen → waiting", state(cursor) === "waiting");
  await hold(cursor, "answered");
  check("O: a Cursor wait is never screen-dismissed", state(cursor) === "waiting" && hotOpen(cursor));
});

// Q. A screen read that waits (parked behind a viewer's first replay, item
//    10b) shows the screen as of when it BEGAN: a busy spinner read just
//    before a Notification, resolving after the fence has passed, must not
//    end the wait the Notification opened. A read that begins after the fence
//    is still trusted.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.markAiWorkStarted(session, { source: "signal" });
  ageSignal(session);
  const releaseRead = parkedRead(session, "busy");
  await show(session, "busy"); // the sample starts its read on the spinner
  session.frame = "dialog";
  notification(session); // Notification(permission_prompt) while the read waits
  check("Q: the Notification opens the wait", state(session) === "waiting" && hotOpen(session));
  const mark = cardMark(session);
  await sleep(FENCE_MS + 150);
  releaseRead(); // resolves "busy", past the fence
  await sleep(THROTTLE_MS + 30);
  check("Q: a busy read begun before the Notification does not end the wait",
    state(session) === "waiting" && hotOpen(session) && neverResolvedSince(session, mark),
    `${state(session)} ${JSON.stringify(cardOps(session).slice(mark))}`);

  ageSignal(session);
  const releaseLate = parkedRead(session, "busy");
  await show(session, "busy"); // a read begun well past the fence
  await sleep(FENCE_MS + 150);
  releaseLate();
  check("Q: a busy read begun past the fence is trusted (the wait ends)",
    await until(() => state(session) === "running") && hotCleared(session), state(session));
});

// R. Dialog sightings are stamped when the READ began, not when its verdict
//    landed: a read parked longer than the late-signal window that saw the
//    dialog answered must not let a later Notification (a NEW dialog, kept
//    hidden under the user's `!cmd`) borrow the answered one's sighting —
//    whether the Notification lands after the read (a) or while it waits (b).
//    A Notification right behind the answer (inside the window) is still the
//    answered dialog's own, late (c).
cases.push(async (check) => {
  const after = newSession("idle");
  await show(after, "dialog"); // dialog A seen on an idle tab
  const releaseAfter = parkedRead(after, "answered");
  await show(after, "answered"); // the read that sees A answered begins, and waits
  after.frame = "bashProgress"; // the user runs `!npm test`
  await sleep(LATE_SIGNAL_MS + 150);
  check("R(a): the answered read was waiting", releaseAfter());
  await sleep(THROTTLE_MS + 30);
  notification(after); // hidden dialog B's Notification, just after the read landed
  check("R(a): B's Notification opens a wait", state(after) === "waiting" && hotOpen(after));
  const afterMark = cardMark(after);
  ageSignal(after);
  await hold(after, "bashProgress", 4);
  check("R(a): A seen gone by a read begun well before B → B stays waiting",
    state(after) === "waiting" && hotOpen(after) && neverResolvedSince(after, afterMark),
    `${state(after)} ${JSON.stringify(cardOps(after).slice(afterMark))}`);

  const during = newSession("idle");
  await show(during, "dialog");
  const releaseDuring = parkedRead(during, "answered");
  await show(during, "answered");
  during.frame = "bashProgress";
  await sleep(LATE_SIGNAL_MS + 100);
  notification(during); // B's Notification while the read still waits
  check("R(b): B's Notification opens a wait (A's gone-read not landed yet)",
    state(during) === "waiting" && hotOpen(during));
  const duringMark = cardMark(during);
  await sleep(50);
  check("R(b): the answered read was waiting", releaseDuring());
  ageSignal(during);
  await hold(during, "bashProgress", 4);
  check("R(b): the late-landing read withdraws the borrowed sighting → B stays waiting",
    state(during) === "waiting" && hotOpen(during) && neverResolvedSince(during, duringMark),
    `${state(during)} ${JSON.stringify(cardOps(during).slice(duringMark))}`);

  const quick = newSession("idle");
  await show(quick, "dialog");
  const releaseQuick = parkedRead(quick, "answered");
  await show(quick, "answered"); // A answered; the read that sees it waits
  notification(quick); // A's own Notification, a moment behind the answer
  check("R(c): A's late Notification opens a wait", state(quick) === "waiting");
  await sleep(LATE_SIGNAL_MS + 150);
  check("R(c): the answered read was waiting", releaseQuick());
  ageSignal(quick);
  await until(() => state(quick) !== "waiting");
  check("R(c): a Notification inside the late window after the answer → ends at idle",
    state(quick) === "idle" && hotCleared(quick), state(quick));
});

// S. The gone-sample span runs from the first sample's landing to the next
//    sample's read START: a second look at the dialog's first paint that began
//    ~40ms after the first and landed past the span (its read waited behind a
//    viewer's replay) is not a held dismissal. A second read that BEGAN past
//    the span still counts, however long it waited.
cases.push(async (check) => {
  const transient = await heldRunningThenDialog();
  ageSignal(transient);
  const mark = cardMark(transient);
  await show(transient, "firstPaint"); // gone sample 1 (the transient) lands
  const releaseTransient = parkedRead(transient, "firstPaint");
  await show(transient, "firstPaint"); // sample 2 begins ~40ms later, and waits
  transient.frame = "dialog"; // the dialog finishes painting
  await sleep(PAST_SPAN_MS);
  check("S: the second first-paint read was waiting", releaseTransient());
  await sleep(PAST_SPAN_MS);
  check("S: two first-paint looks ~40ms apart, the second landing late → never resolved",
    state(transient) === "waiting" && hotOpen(transient) && neverResolvedSince(transient, mark),
    `${state(transient)} ${JSON.stringify(cardOps(transient).slice(mark))}`);

  const held = await heldRunningThenDialog();
  ageSignal(held);
  await show(held, "answered"); // gone sample 1 lands
  const releaseHeld = parkedRead(held, "answered");
  // The streak's own re-sample begins its read at ~the span, then waits.
  check("S: the re-sample read starts on its own", await until(() => held.screenSampling === true));
  await sleep(PAST_SPAN_MS + 200);
  check("S: it was still waiting", state(held) === "waiting" && releaseHeld());
  check("S: a second read begun past the span ends the wait when it lands",
    await until(() => state(held) !== "waiting") && state(held) === "running" && hotCleared(held), state(held));
});

const results = await Promise.all(
  cases.map(async (run) => {
    const recorded = [];
    await run((name, ok, detail = "") => recorded.push([name, ok, detail]));
    return recorded;
  }),
);
for (const recorded of results) for (const [name, ok, detail] of recorded) check(name, ok, detail);

dispose();
done("probe-agent-activity-waiting");
