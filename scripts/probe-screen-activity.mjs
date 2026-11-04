// Integration probe for screen-state-aware agent activity detection.
// Feeds real xterm byte sequences into an actual TerminalScreen mirror, reads
// the viewport (terminal-screen.readViewport), takes the bottom rows as the
// server does, and classifies (agent-activity-lib.classifyAgentFooter). This is
// the end-to-end proof of the robust path: the live FOOTER drives the verdict,
// and prose that scrolled up into history is excluded BY CONSTRUCTION (the very
// false-positive — an agent narrating "3/4 agents done" pinning a tab green —
// that the raw-output scan could not avoid).
import { createTerminalScreen, SCREEN_STATE_ENABLED } from "../terminal-screen.js";
import {
  agentFooterLines,
  classifyAgentFooter,
  agentFooterHasInputChrome,
  agentFooterShowsPendingDialog,
} from "../agent-activity-lib.js";
import { check, finish } from "./probe-lib.mjs";

const ROWS = 24;
const COLS = 100;
const FOOTER_ROWS = 12; // must match server.js SCREEN_FOOTER_ROWS default

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping)");
  finish("probe-screen-activity");
}

// Render a screen from a full byte string, then classify its footer the way the
// server does: the bottom FOOTER_ROWS non-blank rows, joined.
async function verdictFor(bytes) {
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(bytes);
  const view = await screen.readViewport();
  screen.dispose();
  if (!view) return { verdict: "unknown", footer: "" };
  const footer = agentFooterLines(view.lines, FOOTER_ROWS).join("\n");
  return { verdict: classifyAgentFooter(footer), footer, alt: view.alt };
}

const CLEAR = "\x1b[2J\x1b[H";
const at = (row, col = 1) => `\x1b[${row};${col}H`;
// A spinner glyph the way Claude paints it (✻ U+273B).
const SPIN = "✻";

// Push N blank lines so subsequent writes land near the bottom / scroll old
// content up into history.
const scroll = (n) => "\r\n".repeat(n);

const PROSE = "Earlier I noted 3/4 agents done · 35m 50s and esc to interrupt"; // the collidable narration

// 1. Live busy footer: spinner + gerund near the bottom → busy.
{
  const { verdict, footer } = await verdictFor(`${CLEAR}some agent output above\r\n${scroll(18)}${at(22)}${SPIN} Thinking… (12s)`);
  check("busy: spinner + 'Thinking…' footer → busy", verdict === "busy", footer.trim().slice(-40));
}

// 2. Live subagent status footer → busy.
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(18)}${at(22)}${SPIN} 3/4 agents done · 1h 5m 10 · ↓ 215.5k tokens`);
  check("busy: subagent status footer → busy", verdict === "busy");
}

// 3. THE REGRESSION GUARD: the collidable prose is in SCROLLBACK (scrolled off
//    the top), the live footer is the idle input box → idle, NOT busy. The raw
//    scan got this wrong.
{
  const { verdict, footer } = await verdictFor(
    `${CLEAR}${PROSE}\r\n${scroll(30)}${at(23)}new task? · /clear to save 648.4k tokens`,
  );
  check(
    "idle: collidable prose in scrollback + idle input box → idle (NOT busy)",
    verdict === "idle",
    `footerHasProse=${footer.includes("agents done")}`,
  );
}

// 3b. Blank rows are skipped, so prose still ON screen above a fullscreen gap
//     is read like prose just above the box (Claude 2.1.288 leaves the gap in
//     a short conversation). A finished turn's own completion row sits below
//     its last message and vetoes it; Claude draws it even for a 0s turn
//     ("✻ Baked for 0s").
{
  const { verdict, footer } = await verdictFor(
    `${CLEAR}⏺ ${PROSE}\r\n\r\n✻ Worked for 2m 10s${scroll(18)}${at(23)}new task? · /clear to save 648.4k tokens`,
  );
  check(
    "idle: collidable prose above a gap, then the turn's completion row → idle (NOT busy)",
    verdict === "idle" && footer.includes("agents done"),
    `footerHasProse=${footer.includes("agents done")}`,
  );
}

// Explicit child-agent wait is a busy HOLD, not a completed root turn.
{
  const { verdict } = await verdictFor(
    `${CLEAR}${scroll(18)}${at(22)}${SPIN} Waiting for 2 background agents to finish`,
  );
  check("background: parent parked on child agents → hold", verdict === "background");
}

// 4. Idle input box (bypass-permissions hint) → idle.
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(20)}${at(23)}⏵⏵ bypass permissions on (shift+tab to cycle)`);
  check("idle: bypass-permissions input box → idle", verdict === "idle");
}

// 5. Completion transient ("✻ Worked for…") has a spinner but is DONE → idle.
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(20)}${at(23)}${SPIN} Worked for 13m 23s`);
  check("idle: '✻ Worked for 13m 23s' completion → idle (not busy)", verdict === "idle");
}

// 6. Interactive selection menu at the bottom → waiting.
{
  const { verdict } = await verdictFor(
    `${CLEAR}${scroll(16)}${at(20)}Do you want to proceed?\r\n${at(21)}❯ 1. Yes\r\n${at(22)}  2. No\r\n${at(23)}Enter to select · ↑/↓ to navigate · Esc to cancel`,
  );
  check("waiting: decision menu footer → waiting", verdict === "waiting");
}

// 7. Codex working footer ("• Working (… esc to interrupt)") → busy.
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(20)}${at(23)}• Working (24s · esc to interrupt)`);
  check("busy: codex '• Working (… esc to interrupt)' → busy", verdict === "busy");
}

// 8. Codex completion ("─ Worked for …") → idle.
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(20)}${at(23)}─ Worked for 11m 25s ────────`);
  check("idle: codex '─ Worked for …' → idle", verdict === "idle");
}

// 9. Plain streaming output (no TUI footer) → unknown (preserves run-liveness).
{
  const { verdict } = await verdictFor(`${CLEAR}${scroll(18)}${at(22)}Compiled successfully in 2.3s; 0 errors`);
  check("unknown: plain streaming output → unknown", verdict === "unknown");
}

// 10. ROW-POSITIONAL veto (2026-07-01): the previous turn's completion line
//     lingering in the footer window must NOT veto the NEW turn's live busy
//     status below it. The old anywhere-in-footer completed check classified
//     the whole thinking phase idle, so an input-promoted "running" never saw
//     busy evidence and the workspace pinned green.
{
  const { verdict, footer } = await verdictFor(
    `${CLEAR}${scroll(14)}${at(18)}${SPIN} Brewed for 1m 54s\r\n${at(20)}> fix the flaky test\r\n${at(22)}${SPIN} Brewing… (esc to interrupt · 5s)`,
  );
  check(
    "busy: stale completion above a live busy status → busy",
    verdict === "busy",
    footer.split("\n").filter((l) => l.trim()).join(" | ").slice(0, 120),
  );
}

// 11. The resumed-conversation repaint (the pinned-workspace incident): a
//     completed transient + idle input box, NO live busy row → idle.
{
  const { verdict } = await verdictFor(
    `${CLEAR}${scroll(12)}${at(17)}If I had to rank: 1 and 4 decide whether the program works\r\n${at(18)}${SPIN} Brewed for 1m 54s\r\n${at(21)}❯\r\n${at(23)}⏵⏵ bypass permissions on (shift+tab to cycle)`,
  );
  check("idle: resumed-conversation repaint (completion + input box) → idle", verdict === "idle");
}

// 12. readViewport is point-in-time: the bottom row reflects the LAST write.
{
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(`${CLEAR}${scroll(20)}${at(23)}${SPIN} Thinking…`);
  let v = await screen.readViewport();
  const wasBusy = classifyAgentFooter(agentFooterLines(v.lines, FOOTER_ROWS).join("\n")) === "busy";
  screen.feed(`${at(23)}\x1b[2Knew task? · to save 12k tokens`); // overwrite footer
  v = await screen.readViewport();
  const nowIdle = classifyAgentFooter(agentFooterLines(v.lines, FOOTER_ROWS).join("\n")) === "idle";
  screen.dispose();
  check("readViewport tracks live footer changes (busy → idle)", wasBusy && nowIdle);
}

// 13. The prompt-dismissed exit's evidence (2026-10-05 stuck waiting-for-input
//     incident): agentFooterHasInputChrome is POSITIVE proof Claude's input
//     box is back — its rule / "❯" row / rule structure with chrome below the
//     closing rule, stricter than "idle". Frames are the incident's shapes
//     (Claude 2.1.288 drawing a workflow agent's Bash permission dialog in the
//     root TUI), rendered at the incident's 153x26 and read exactly as
//     runAgentScreenSample reads them: the box over the whole viewport, the
//     verdict and the vetoes over the footer rows.
{
  async function frameAt(bytes, cols, rows) {
    const screen = createTerminalScreen({ cols, rows });
    screen.feed(bytes);
    const view = await screen.readViewport();
    screen.dispose();
    const footer = agentFooterLines(view.lines, FOOTER_ROWS).join("\n");
    return {
      verdict: classifyAgentFooter(footer),
      chrome: agentFooterHasInputChrome(view.lines.join("\n"), { footerRows: FOOTER_ROWS }),
      pending: agentFooterShowsPendingDialog(footer),
    };
  }
  const W = 153;
  const RULE = "─".repeat(W);
  const DIALOG =
    `${CLEAR}${at(5)}${RULE}${at(6)} Bash command · from the "wave2-minor-fixes" workflow` +
    `${at(9)} │ for v in revC revD; do rm -rf $SP/$v; done` +
    `${at(18)} ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking progress on an unattended session` +
    `${at(21)} Do you want to proceed?${at(22)} ❯ 1. Yes${at(23)}   2. No${at(25)} Esc to cancel · Tab to amend`;
  const INPUT_BOX =
    `${at(19)}${RULE}${at(20)}❯ after wave 2 lands, do the lazy seeding one too${at(21)}${RULE}` +
    `${at(22)}  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 report-viewer` +
    `${at(23)}  ⏵⏵ bypass permissions on · 2 shells, 1 monitor · ← for agents`;

  const dialog = await frameAt(DIALOG, W, 26);
  check("dismissed-exit: permission dialog → waiting, no input chrome", dialog.verdict === "waiting" && !dialog.chrome);

  // "Tab to amend" turns option 1 into an inline input INSIDE the dialog; the
  // question row stays and the main input box stays hidden (Claude renders the
  // prompt input only when no dialog is shown).
  const amend = await frameAt(
    `${CLEAR}${at(5)}${RULE}${at(6)} Bash command${at(21)} Do you want to proceed?` +
      `${at(22)} ❯ 1. Yes, tell Claude what to do next${at(23)}   2. No${at(25)} Esc to cancel`,
    W,
    26,
  );
  check(
    "dismissed-exit: 'Tab to amend' sub-state → still a prompt, no input chrome",
    amend.verdict === "waiting" && !amend.chrome,
  );

  const answered = await frameAt(
    `${CLEAR}${at(10)}⏺ The two fix agents are still running.${INPUT_BOX}${at(25)} Esc to cancel · Tab to amend`,
    W,
    26,
  );
  check(
    "dismissed-exit: answered (input box back, stale 'Tab to amend' residue below) → idle WITH chrome",
    answered.verdict === "idle" && answered.chrome && !answered.pending,
  );

  // Mid-redraw: only the previous turn's completion transient is painted.
  const workedOnly = await frameAt(`${CLEAR}${at(18)}⏺ Done.${at(20)}✻ Worked for 3s`, W, 26);
  check(
    "dismissed-exit: bare '✻ Worked for' transient → idle but NOT chrome",
    workedOnly.verdict === "idle" && !workedOnly.chrome,
  );

  // The same dialog bytes in a mirror shorter than the pty (153x18): its rows
  // clamp onto the last line and the footer has neither prompt nor input box.
  const clipped = await frameAt(DIALOG, W, 18);
  check(
    "dismissed-exit: dialog clipped by a short pane → unknown, no chrome",
    clipped.verdict === "unknown" && !clipped.chrome,
  );

  // Still pending with the dialog off screen: the ctrl+o transcript view's
  // footer and a typing-deferred dialog's row both sit beside idle chrome.
  const transcript = await frameAt(
    `${CLEAR}${at(10)}⏺ The two fix agents are still running.` +
      `${at(24)}  dialog waiting · Showing detailed transcript · ctrl+o to toggle · ↑↓ scroll · v to open in editor · ? for shortcuts`,
    W,
    26,
  );
  check(
    "dismissed-exit: transcript view 'dialog waiting' → idle verdict, NOT chrome, pending",
    transcript.verdict === "idle" && !transcript.chrome && transcript.pending,
  );
  const deferred = await frameAt(`${CLEAR}${at(18)}  Waiting for permission…${INPUT_BOX}`, W, 26);
  check(
    "dismissed-exit: typing-deferred 'Waiting for permission…' → NOT chrome, pending",
    !deferred.chrome && deferred.pending,
  );

  // Chrome WORDS are not the box: the dialog's own command naming them (its
  // prompt rows clipped below the window), history prose naming them mid-
  // redraw, and Codex's status row all classify "idle" yet are never proof.
  const commandWords = await frameAt(
    `${CLEAR}${at(5)}${RULE}${at(6)} Bash command · from the "wave2-minor-fixes" workflow` +
      `${at(15)} │ rg -n "bypass permissions|accept edits|plan mode" agent-activity-lib.js` +
      `${at(16)} │ grep -n '86% left · ? for shortcuts · shift+tab to cycle' probe.log` +
      `${at(18)} ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking` +
      `${at(20)} Esc to cancel · Tab to amend`,
    W,
    26,
  );
  check(
    "dismissed-exit: dialog command text naming the chrome → NOT chrome",
    commandWords.verdict === "idle" && !commandWords.chrome,
  );
  const prose = await frameAt(
    `${CLEAR}${at(14)}⏺ I'll switch to plan mode first, then accept edits — bypass permissions stays on.` +
      `${at(16)}✻ Worked for 3m 2s${at(18)}❯ next thing please${at(20)}  Context 86% left · ? for shortcuts`,
    W,
    26,
  );
  check(
    "dismissed-exit: history prose + echoed prompt naming the chrome → NOT chrome",
    prose.verdict === "idle" && !prose.chrome,
  );
  const codex = await frameAt(
    `${CLEAR}${at(18)}• Ran npm test${at(22)}› Ask Codex to do anything${at(24)}  gpt-5.5 xhigh fast · Context 68% left`,
    W,
    26,
  );
  check("dismissed-exit: Codex composer + status row → idle but NOT chrome", codex.verdict === "idle" && !codex.chrome);

  // A long draft restored into the box pushes its opening rule and "❯" row
  // above the footer window: still the box.
  const tallDraft = await frameAt(
    `${CLEAR}${at(9)}${RULE}${at(10)}❯ after wave 2 lands, do the lazy seeding one too,` +
      Array.from({ length: 10 }, (_, k) => `${at(11 + k)}  then follow-up item ${k + 1},`).join("") +
      `${at(21)}${RULE}${at(22)}  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 report-viewer` +
      `${at(23)}  ⏵⏵ bypass permissions on · 2 shells, 1 monitor · ← for agents`,
    W,
    26,
  );
  check(
    "dismissed-exit: answered with a tall draft (box above the footer window) → idle WITH chrome",
    tallDraft.verdict === "idle" && tallDraft.chrome && !tallDraft.pending,
  );
}

finish("probe-screen-activity");
