// scripts/fixtures/agent-tui-seed.mjs — writes seed (a) of the agent-TUI fixture
// corpus (phase 5 increment 5.7a): synthetic asciicast v2 screens converted from
// the inline rows the screen probes already assert, so probe-agent-tui-corpus can
// replay them through the real mirror. The .cast and .expect.json files it writes
// are committed, and they are the corpus; the probe imports seedFiles() only to
// fail a seed file that is no longer exactly what this writes.
//
// Layout: test/fixtures/agent-tui/<agent>/<version>/<scenario>.cast (a header line
// {version: 2, width, height, env}, then one [t, "o", data] event per line) beside
// <scenario>.expect.json ({agent, version, scenario, recorded, synthetic, source,
// timeline: [{event, state, footer?}]}). <agent> is the adapter kind (claude, codex,
// cursor; agent-adapters.js AGENT_KINDS), <version> the SUPPORTED version the rows
// describe (Codex: no row names one, so its testedMax). `event` indexes the events:
// the state holds once events 0..event are on screen. `footer` pins the exact footer
// verdict where the state alone does not (background, interrupted, the idle box of
// a busy point its moving workflow row holds). A step with no `state` is fed but
// never checked.
//
// Sources (fictional throughout: the prose, prompts, workflow names and the folder
// in Claude's status line were rewritten to acme / ada fictions where the rows held
// a real-looking one):
//   - scripts/probe-ai-activity.mjs: the classifyAgentFooter rows (spinners, the
//     completion transients, the Codex and Cursor composers), the input-chrome and
//     parked rows (the 60-column box), the 2026-10-13 `ci` tall pane and its
//     workflow row, the Codex MCP startup screens, the mid-repaint reads;
//   - scripts/probe-agent-activity-waiting.mjs: the 153x26 frames (the input box
//     with its labelled rule, status line and workflow row);
//   - test/fixtures/agent-state-fixtures.mjs: Claude's box and the API-error turn.
// Claude and Codex draw fullscreen (the alternate buffer) and park the cursor in
// their input box or composer (agent-activity-lib.js agentViewMidFrame); Cursor's
// screens stay on the main buffer, which no row shows otherwise. Every frame is a
// whole repaint but two mid-repaint reads, one per rule agentViewMidFrame has:
// Claude's abort painted top-down with no synchronized update (the cursor right
// after the last row painted), and Codex's inside an open DEC 2026 update (the
// frame all there, the cursor in the composer: only the open update marks it).
// Both land inside a running turn, where the machine's answer to "unknown"
// (unchanged) differs from the whole frame's ("interrupted": idle).
//
// Run: node scripts/fixtures/agent-tui-seed.mjs          (writes the seed files)
//      node scripts/fixtures/agent-tui-seed.mjs --check  (exit 1 when one differs)
// Only the files listed here are written or checked: a recorded fixture (5.7c)
// beside them is never touched, and neither is a seed path a recording took over
// (recordingAt: scripts/record-agent-fixture.mjs recorded that agent, version and
// scenario, so its .expect.json is synthetic false and names its cast's sha256).
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CORPUS_DIR = path.join(ROOT, "test", "fixtures", "agent-tui");

// The corpus's scenario vocabulary (phase 5 5.7): the core four, then the
// extended ones. probe-agent-tui-corpus and the recorder read it from here.
export const SCENARIO_NAMES = Object.freeze([
  "idle-prompt", "turn-running", "turn-finished", "permission-dialog",
  "background-task", "mcp-startup", "api-error-stop", "custom-statusline", "light-theme", "narrow-60col", "non-english",
]);

// A cast's sha256 as a recorded .expect.json names it (castSha256): the file's bytes.
export const castSha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// True when the fixture at `file` (its .cast or .expect.json) is a recording: the
// .expect.json beside it says synthetic false and names the sha256 of the .cast
// beside it. A seed file merely relabelled as recorded names no such hash, so it
// still counts as a changed seed file. Never throws.
export function recordingAt(file) {
  const base = String(file).replace(/\.(?:cast|expect\.json)$/, "");
  try {
    const expect = JSON.parse(fsSync.readFileSync(`${base}.expect.json`, "utf8"));
    if (expect?.synthetic !== false || typeof expect.castSha256 !== "string") return false;
    return castSha256(fsSync.readFileSync(`${base}.cast`)) === expect.castSha256;
  } catch {
    return false;
  }
}

const VERSIONS = { claude: "2.1.288", codex: "0.164.0", cursor: "2026.10.14-941492e" };
const ENV = { TERM: "xterm-256color", LANG: "en_US.UTF-8" };

// --- terminal bytes ------------------------------------------------------------
const ESC = "\x1b";
const CLEAR = `${ESC}[H${ESC}[2J`;
const ALT_SCREEN = `${ESC}[?1049h`;
const SYNC_BEGIN = `${ESC}[?2026h`;
const SYNC_END = `${ESC}[?2026l`;
const DIM = (text) => `${ESC}[2m${text}${ESC}[22m`;
const at = (row, col = 1) => `${ESC}[${row};${col}H`;
// A row's width on screen: its characters, not its SGR attributes.
const columns = (text) => [...text.replace(/\x1b\[[0-9;]*m/g, "")].length;

// One whole repaint of a `width`x`height` screen: `top` rows from row 1 down,
// `bottom` rows ending on the last row (where a fullscreen TUI pins its input
// box), `rows` at their own 1-based row. `park` leaves the cursor on the
// bottom-most row that starts with `marker`, at `col` (default: after the row's
// text); without it the cursor stays where the last row painted ends. A row
// wider than the screen would wrap into the next one: refused.
function frame([width, height], { top = [], bottom = [], rows = {}, park = null }) {
  const lines = new Map(Object.entries(rows).map(([row, text]) => [Number(row), text]));
  top.forEach((text, i) => lines.set(i + 1, text));
  bottom.forEach((text, i) => lines.set(height - bottom.length + 1 + i, text));
  const ordered = [...lines].sort((a, b) => a[0] - b[0]);
  const over = ordered.find(([row, text]) => row < 1 || row > height || columns(text) > width);
  if (over) throw new Error(`agent-tui-seed: row ${over[0]} does not fit ${width}x${height}: ${over[1]}`);
  let out = CLEAR;
  for (const [row, text] of ordered) if (text) out += at(row) + text;
  if (park) {
    const hit = ordered.filter(([, text]) => text.startsWith(park.marker)).at(-1);
    if (!hit) throw new Error(`agent-tui-seed: no row starts with ${JSON.stringify(park.marker)}`);
    out += at(hit[0], park.col ?? columns(hit[1]) + 1);
  }
  return out;
}

// --- Claude Code 2.1.288 -----------------------------------------------------------
// The input box (agent-state-fixtures' box, probe-ai-activity's input-chrome rows):
// a rule (optionally carrying its mode label), the "❯" row (an empty one ends in a
// no-break space), a rule, then the status/mode rows and what is drawn under them.
const CORE = [100, 30];
const API = [80, 24];
const EMPTY_DRAFT = "❯\u00a0";
const CLAUDE_MODE = "  ⏵⏵ bypass permissions on (shift+tab to cycle)";
const CLAUDE_HINT = "  ? for shortcuts";
function claudeBox(width, { draft = EMPTY_DRAFT, label = null, chrome = [CLAUDE_MODE, CLAUDE_HINT], under = [] } = {}) {
  const rule = "─".repeat(width);
  return [label ? `${"─".repeat(width - label.length - 3)} ${label} ─` : rule, draft, rule, ...chrome, ...under];
}
// The conversation from the top, the box pinned to the bottom, the cursor after the draft.
const claude = (size, conversation, box = {}) =>
  frame(size, { top: conversation, bottom: claudeBox(size[0], box), park: { marker: box.draft ?? EMPTY_DRAFT } });
// The turn the user aborted with Esc: Claude's transient under the last tool row.
const CLAUDE_ABORTED = ["❯ fix the flaky test", "⏺ Launched 4 agents to bisect the flake.", "  ⎿  Interrupted · What should Claude do instead?"];
// A dialog drawn in the box's place (2.1.288 hides the box while one is up), the
// cursor on its "❯" option.
const claudeDialog = (size, conversation, dialog) =>
  frame(size, { top: conversation, bottom: dialog, park: { marker: " ❯", col: 2 } });

// The 153x26 frames of probe-agent-activity-waiting (its INPUT_BOX rows 19-25: the
// labelled rule, a draft, the status line, the mode row and a workflow row). The
// workflow is running ("The two fix agents are still running", 1/3), so its row's
// elapsed ticks a second per frame, as the CLI's does: a running row moves between
// two samples (claudeWorkflowRows), and that alone holds the tab running under an
// idle box (agent-activity.js applyLiveWorkflowSample).
const WIDE = 153;
const WIDE_DRAFT = "❯ after wave 2 lands, do the lazy seeding one too";
const WIDE_PROSE = "⏺ The two fix agents are still running. Each will do one repair round if its reviewer finds a real problem.";
const WIDE_BOX = {
  19: `${"─".repeat(WIDE - 12)} ultracode ─`,
  20: WIDE_DRAFT,
  21: "─".repeat(WIDE),
  22: "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 acme-app",
  23: "  ⏵⏵ bypass permissions on · 2 shells, 1 monitor · ← for agents",
};
const WIDE_SIZE = [WIDE, 26];
const wideRow = (elapsed) => `  ◯ wave2-minor-fixes  ▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱  1/3 · ${elapsed} · ↓ 596.2k tokens`;
const wide = (elapsed, rows) =>
  frame(WIDE_SIZE, { rows: { 10: WIDE_PROSE, ...rows, ...WIDE_BOX, 25: wideRow(elapsed) }, park: { marker: WIDE_DRAFT } });

// The `ci` tall pane (probe-ai-activity, 2026-10-13): the parked root's row far
// above the box, its workflow row under the box.
const CI = [120, 64];
const CI_CHROME = [
  "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 89% left · 📁 acme-app",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
];
// Its bar (20 cells) as the rows draw it: 16 filled at 10/12, one more at 11/12, full at 12/12.
const PILL_FILL = { 10: 16, 11: 17, 12: 20 };
const pill = (done, elapsed) =>
  `  ◯ lessons-brainstorm  ${"▰".repeat(PILL_FILL[done])}${"▱".repeat(20 - PILL_FILL[done])}  ${done}/12 · ${elapsed} · ↓ 2.3m tokens`;
const CI_TURN = [
  "❯ map the lessons from the article onto our CI",
  "",
  "⏺ Workflow(Map lessons from the article onto our CI/CD, adversarially check each idea)",
  "  ⎿  Running in background · /workflows to monitor and save · medium size (/config)",
  "",
];
const ci = (conversation, under) =>
  claude(CI, [...CI_TURN, ...conversation], { chrome: CI_CHROME, under: under ? ["", under] : [] });

// The 60-column box of probe-ai-activity's input-chrome and parked rows. Once the
// root has agents, its mode row adds "← for agents" (the parked rows' MODE). That
// row, "(shift+tab to cycle)" included, is 62 columns: it cannot fit the box it
// sits in, so here the hint gives way, as it does in the 153-column frame's mode
// row ("· 2 shells, 1 monitor · ← for agents").
const NARROW = [60, 20];
const NARROW_STATUS = "  Opus 5.5 (1M context) (1M) · xhigh · 77% left";
const NARROW_CHROME = [NARROW_STATUS, CLAUDE_MODE];
const NARROW_AGENTS_CHROME = [NARROW_STATUS, "  ⏵⏵ bypass permissions on · ← for agents"];
const narrow = (conversation, box = {}) =>
  claude(NARROW, conversation, { label: "ultracode", chrome: NARROW_CHROME, ...box });

// --- Codex -----------------------------------------------------------------------------
// The composer follows the history, blank rows under it, the cursor parked in it:
// at the start of its placeholder (probe-ai-activity's alternate-buffer read: row
// 2, col 2), else after what is typed. The empty composer's placeholder is dim, the
// marker is not (probe-pr-review-service's composer rows): Reviews'
// reviewComposerState reads a plain placeholder as typed text.
const CODEX = [100, 24];
function codex(rows) {
  const composer = rows.findLast((row) => /^[›»] /.test(row));
  return frame(CODEX, { top: rows, park: { marker: composer, col: /Ask Codex/.test(composer) ? 3 : undefined } });
}
const PLACEHOLDER = DIM("Ask Codex to do anything");
const CODEX_IDLE = [`› ${PLACEHOLDER}`, "", "  gpt-5.5 xhigh fast · Context 68% left"];
const CODEX_ULTRA = (left) => [`» ${PLACEHOLDER}`, "", `  gpt-5.6-sol ultra · Context ${left}% left`];
const CODEX_ASK = "› trace the retry timeout";
const CODEX_INTERRUPTED = "■ Conversation interrupted - tell the model what to do differently.";
const mcp = (elapsed) => `• Starting MCP servers (4/6): linear, notion (${elapsed} • esc to interrupt)`;
const REVIEW_ASK = "› Please review this pr: https://github.com/acme/app/pull/14724";

// --- Cursor Agent ----------------------------------------------------------------------
const CURSOR = [80, 24];
const cursor = (rows) => frame(CURSOR, { top: rows });
const CURSOR_FRESH = ["Plan, search, build anything", "Composer 2.5 Fast"];
const CURSOR_WORKING = ["Add a follow-up                  ctrl+c to stop", "Composer 2.5 Fast"];

// --- the scenarios -------------------------------------------------------------------
// Each step is one event (`data`, or a whole `frame`); a step with `state` is a
// timeline point after it.
const SCENARIOS = [
  {
    agent: "claude",
    scenario: "idle-prompt",
    size: CORE,
    source: "agent-state-fixtures.mjs's box; probe-ai-activity.mjs's prompt-above-the-box rows and the idle hint row",
    steps: [
      { frame: claude(CORE, []), state: "idle" },
      { frame: claude(CORE, ["⏺ Do you want to proceed with the migration?", "", "✻ Worked for 1m 2s"]), state: "idle" },
      {
        frame: claude(CORE, ["⏺ The 4 release-review steps are still waiting for approval.", "", "✻ Baked for 5m 10s"], {
          chrome: [CLAUDE_MODE, "  new task? · /clear to save 648.4k tokens"],
        }),
        state: "idle",
      },
    ],
  },
  {
    agent: "claude",
    scenario: "turn-running",
    size: CORE,
    source:
      "probe-ai-activity.mjs: the stale completion above a live spinner (its '> ' echo written as 2.1.288's '❯ '), the thinking spinner, the subagent status row, the Esc transient; agent-state-fixtures.mjs's abort under the input box",
    steps: [
      { frame: claude(CORE, ["⏺ The retry test is flaky: it races its timer.", "", "✻ Brewed for 1m 54s"]), state: "idle" },
      {
        frame: claude(CORE, ["⏺ The retry test is flaky: it races its timer.", "", "✻ Brewed for 1m 54s", "❯ fix the flaky test", "✻ Brewing… (esc to interrupt · 5s)"]),
        state: "busy",
      },
      {
        frame: claude(CORE, ["✻ Brewed for 1m 54s", "❯ fix the flaky test", "⏺ Reading the test and the timer it races.", "", "✻ Thinking… (12s)"]),
        state: "busy",
      },
      {
        frame: claude(CORE, ["❯ fix the flaky test", "⏺ Launched 4 agents to bisect the flake.", "", "✻ 3/4 agents done · 1h 5m 10 · ↓ 215.5k tokens"]),
        state: "busy",
      },
      // Esc. The abort's repaint, with no synchronized update (agentViewMidFrame:
      // a third of the 2026-10 launches), read mid-frame: painted top-down to the
      // transient, the cursor right after it, the box not drawn yet.
      { frame: frame(CORE, { top: CLAUDE_ABORTED }), state: "unknown" },
      { frame: claude(CORE, CLAUDE_ABORTED), state: "idle", footer: "interrupted" },
    ],
  },
  {
    agent: "claude",
    scenario: "turn-finished",
    size: CORE,
    source: "probe-ai-activity.mjs: the classic foreground spinner, a finished summary line, the completion transient",
    steps: [
      { frame: claude(CORE, ["❯ run the unit tests and fix what fails", "", "✻ Cogitating… (12s · esc to interrupt)"]), state: "busy" },
      {
        frame: claude(CORE, ["❯ run the unit tests and fix what fails", "", "⏺ Done. 3 files changed, 42 insertions.", "", "✻ Worked for 13m 23s"]),
        state: "finished",
      },
    ],
  },
  {
    agent: "claude",
    scenario: "permission-dialog",
    size: CORE,
    source: "probe-ai-activity.mjs's dialog rows (Bash(rm -rf build), Do you want to proceed?); probe-agent-activity-waiting.mjs's busy frame",
    steps: [
      { frame: claude(CORE, ["❯ clean the build and rebuild", "", "✻ Cogitating… (esc to interrupt · 3s)"]), state: "busy" },
      {
        frame: claudeDialog(CORE, ["❯ clean the build and rebuild"], ["⏺ Bash(rm -rf build)", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"]),
        state: "waiting",
      },
      {
        frame: claude(CORE, ["❯ clean the build and rebuild", "", "⏺ Bash(rm -rf build)", "  ⎿  Ran 1 command", "", "✻ Cogitating… (esc to interrupt · 5s)"]),
        state: "busy",
      },
      {
        frame: claude(CORE, ["❯ clean the build and rebuild", "", "⏺ Bash(rm -rf build)", "  ⎿  Ran 1 command", "", "⏺ Removed build/ and rebuilt it cleanly.", "", "✻ Worked for 9s"]),
        state: "finished",
      },
    ],
  },
  {
    agent: "claude",
    scenario: "background-task",
    size: CI,
    source: "probe-ai-activity.mjs: the 2026-10-13 ci tall pane (parked workflow row 50 rows above the box, its workflow row), the background-agents row",
    // The parked row holds every frame busy until the root resumes, so its
    // workflow row moving (10/12, then 11/12) decides nothing here; the row alone
    // holding an idle box is custom-statusline's.
    steps: [
      { frame: ci(["  I'll post the ranked list once it finishes.", "", "✻ Waiting for 1 dynamic workflow to finish"], pill(10, "41m15s")), state: "busy", footer: "busy" },
      { frame: ci(["  I'll post the ranked list once it finishes.", "", "✻ Waiting for 1 dynamic workflow to finish"], pill(11, "41m16s")), state: "busy" },
      {
        frame: ci(["⏺ The workflow finished; two agents are checking the top three ideas.", "", "✻ Waiting for 2 background agents to finish"], pill(12, "47m29s")),
        state: "busy",
        footer: "background",
      },
      { frame: ci(["⏺ The workflow finished; two agents are checking the top three ideas.", "", "✻ Cogitating… (esc to interrupt · 3s)"]), state: "busy" },
      { frame: ci(["⏺ Here is the ranked list.", "", "✻ Worked for 2m 10s"]), state: "finished" },
    ],
  },
  {
    agent: "claude",
    scenario: "api-error-stop",
    size: API,
    source: "agent-state-fixtures.mjs's API-error turn (the error row wrapped, then the completion transient)",
    steps: [
      { frame: claude(API, ["❯ summarize the overnight run", "", "✻ Cogitating… (esc to interrupt · 3s)"]), state: "busy" },
      {
        frame: claude(API, [
          "❯ summarize the overnight run",
          "",
          "⏺ API Error: Your computer went to sleep mid-response. The response was cut",
          "  short.",
          "✻ Cogitated for 8h 54m 57s",
        ]),
        state: "finished",
      },
    ],
  },
  {
    agent: "claude",
    scenario: "custom-statusline",
    size: WIDE_SIZE,
    source:
      "probe-agent-activity-waiting.mjs's 153x26 frames (status line with a context bar and folder, its running workflow's row ticking); probe-ai-activity.mjs's '·' spinner frame",
    // The workflow runs throughout. One read cannot show its row moving (a
    // failed workflow's row freezes short of 3/3 and reads the same), so the
    // first is idle both ways; from the second on the moving row is live work,
    // under the idle box before the root's turn and after it ("Worked for 3s":
    // the root is done, its workflow is not). Unlike mcp-startup's dropped
    // point, the first stays: it is the sample the second's rows are measured
    // against (only timeline points are sampled).
    steps: [
      { frame: wide("16m26s", {}), state: "idle" },
      { frame: wide("16m27s", {}), state: "busy", footer: "idle" },
      { frame: wide("16m28s", { 17: "· Nucleating… (2s · ↓ 1.1k tokens)" }), state: "busy", footer: "busy" },
      { frame: wide("16m29s", { 17: "✻ Cogitating… (esc to interrupt · 3s)" }), state: "busy", footer: "busy" },
      { frame: wide("16m30s", { 15: "⏺ Done.", 17: "✻ Worked for 3s" }), state: "busy", footer: "idle" },
    ],
  },
  {
    agent: "claude",
    scenario: "narrow-60col",
    size: NARROW,
    source: "probe-ai-activity.mjs's 60-column box and parked rows (numbered draft, the agent list's select hint)",
    steps: [
      { frame: narrow([]), state: "idle" },
      { frame: narrow(["❯ audit the retry path", "", "✻ Cogitating… (esc to interrupt · 3s)"]), state: "busy" },
      {
        frame: narrow(["❯ audit the retry path", "", "⏺ Three agents are auditing it.", "", "✻ Waiting for 3 background agents to finish"], {
          draft: "❯ 1. also check the retry path",
          chrome: NARROW_AGENTS_CHROME,
        }),
        state: "busy",
        footer: "background",
      },
      {
        frame: narrow(["❯ audit the retry path", "", "⏺ Three agents are auditing it.", "", "✻ Waiting for 3 background agents to finish"], {
          chrome: [NARROW_STATUS, "  ↑/↓ to select · Enter to view · x to stop"],
          under: ["❯ ⏺ main", "  ◯ general-purpose  Reading worker.py"],
        }),
        state: "busy",
        footer: "background",
      },
      {
        frame: narrow(["❯ audit the retry path", "", "⏺ Three agents are auditing it.", "", "✻ Cogitating… (esc to interrupt · 4s)"], { chrome: NARROW_AGENTS_CHROME }),
        state: "busy",
      },
      {
        frame: narrow(["❯ audit the retry path", "", "⏺ The retry path is covered; no change needed.", "", "✻ Worked for 4m 2s"], { chrome: NARROW_AGENTS_CHROME }),
        state: "finished",
      },
    ],
  },
  {
    agent: "codex",
    scenario: "idle-prompt",
    size: CODEX,
    source: "probe-ai-activity.mjs: the Codex composer and status row, the shortcuts row of its alternate-buffer read",
    steps: [
      { frame: codex(CODEX_IDLE), state: "idle" },
      { frame: codex([...CODEX_IDLE, "  ? for shortcuts"]), state: "idle" },
    ],
  },
  {
    agent: "codex",
    scenario: "turn-running",
    size: CODEX,
    source: "probe-ai-activity.mjs: the Working rows, the ctrl-c transient, a read inside a synchronized update (raw bottom rows)",
    steps: [
      { frame: codex([CODEX_ASK, "", "• Working (4s • esc to interrupt)", "", ...CODEX_IDLE]), state: "busy" },
      // ctrl-c. The abort's repaint inside a DEC 2026 synchronized update, read
      // before it closes: the frame is all there and the cursor is back in the
      // composer, so only the open update marks the read mid-frame.
      { data: SYNC_BEGIN + codex([CODEX_ASK, "", CODEX_INTERRUPTED, "", ...CODEX_IDLE]), state: "unknown" },
      { data: SYNC_END, state: "idle", footer: "interrupted" },
      { frame: codex([CODEX_ASK, "", CODEX_INTERRUPTED, "› continue", "", "• Working (1m 29s • esc to interrupt)", "", ...CODEX_IDLE]), state: "busy" },
    ],
  },
  {
    agent: "codex",
    scenario: "turn-finished",
    size: CODEX,
    source: "probe-ai-activity.mjs: codex working, codex completion",
    steps: [
      { frame: codex(["› fix the failing lint", "", "• Working (24s · esc to interrupt)", "", ...CODEX_IDLE]), state: "busy" },
      {
        frame: codex(["› fix the failing lint", "", "─ Worked for 11m 25s ─────────", "", "• Fixed the two lint errors in the retry module.", "", ...CODEX_IDLE]),
        state: "finished",
      },
    ],
  },
  {
    agent: "codex",
    scenario: "mcp-startup",
    size: CODEX,
    source:
      "probe-ai-activity.mjs's MCP startup screens (launch, slash popup, a review turn's start, an idle restart after a turn) and Working row; the turn's start has no point: Codex is mid-turn there, and the reader reads it as a launch (idle), a blind spot it accepts",
    steps: [
      { frame: codex(["╰───────────────────────────────────────────────────╯", "  Tip: Try the Desktop app.", mcp("0s"), CODEX_ULTRA(100)[0], CODEX_ULTRA(100)[2]]), state: "idle" },
      {
        frame: codex(["  Tip: Use /fast.", mcp("1s"), "› /", "  /model  choose what model and reasoning effort to use", "  /resume resume a saved chat"]),
        state: "unknown",
      },
      // The review turn has started under the MCP row: Codex is busy, yet the
      // reader takes the row for a launch's and reads idle, a blind spot it
      // accepts (agent-activity-lib.js CODEX_MCP_STARTUP_ROW: reading it busy
      // promoted idle launches; probe-ai-activity asserts only "not busy"). No
      // point: "idle" would pin the blind spot as Codex's state, "busy" fails
      // today's reader. The event is fed, never checked.
      { frame: codex([REVIEW_ASK, "• I’ll review PR #14724.", mcp("9s"), CODEX_ULTRA(100)[0], CODEX_ULTRA(100)[2]]) },
      { frame: codex([REVIEW_ASK, "• I’ll review PR #14724.", "", "• Working (1m 29s • esc to interrupt)", "", ...CODEX_ULTRA(56)]), state: "busy" },
      {
        frame: codex([REVIEW_ASK, "", "─ Worked for 2m 4s ─────────", "", "• No blocking issues in PR #14724; two nits left as comments.", "", ...CODEX_ULTRA(51)]),
        state: "finished",
      },
      {
        frame: codex(["─ Worked for 2m 4s ─────────", "• No blocking issues in PR #14724; two nits left as comments.", mcp("0s"), CODEX_ULTRA(51)[0], CODEX_ULTRA(51)[2]]),
        state: "finished",
      },
    ],
  },
  {
    agent: "cursor",
    scenario: "idle-prompt",
    size: CURSOR,
    source: "probe-ai-activity.mjs: the Cursor fresh-launch composer",
    steps: [{ frame: cursor(CURSOR_FRESH), state: "idle" }],
  },
  {
    agent: "cursor",
    scenario: "turn-running",
    size: CURSOR,
    source: "probe-ai-activity.mjs: the fresh-launch composer, the follow-up placeholder with ctrl+c on its line",
    steps: [
      { frame: cursor(CURSOR_FRESH), state: "idle" },
      { frame: cursor(CURSOR_WORKING), state: "busy" },
      { frame: cursor(["Reading the retry module.", "", ...CURSOR_WORKING]), state: "busy" },
    ],
  },
  {
    agent: "cursor",
    scenario: "turn-finished",
    size: CURSOR,
    source: "probe-ai-activity.mjs: the follow-up placeholder with ctrl+c, a leftover Working row above Add a follow-up, the composer with its Tip row",
    steps: [
      { frame: cursor(CURSOR_WORKING), state: "busy" },
      { frame: cursor(["short answer", "• Working (1s · esc to interrupt)", "Add a follow-up", "Composer 2.5 Fast"]), state: "finished" },
      { frame: cursor(["short answer", "", "→ Add a follow-up", "  Composer 2.5 Fast · Tip: shift+tab for Plan Mode"]), state: "finished" },
    ],
  },
];

// --- files -------------------------------------------------------------------------
// The alternate buffer (Claude, Codex) is entered with the first event.
const ALT_AGENTS = new Set(["claude", "codex"]);
const STEP_SECONDS = 0.8;

function castText({ agent, size: [width, height], steps }) {
  const header = { version: 2, width, height, env: ENV };
  const events = steps.map((step, i) => {
    const data = step.data ?? step.frame;
    return [Number((i * STEP_SECONDS).toFixed(3)), "o", i === 0 && ALT_AGENTS.has(agent) ? ALT_SCREEN + data : data];
  });
  return `${[header, ...events].map((line) => JSON.stringify(line)).join("\n")}\n`;
}

const inline = (object) => `{${Object.entries(object).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(", ")}}`;
// Pretty-printed, one timeline point per line.
function expectText({ agent, scenario, source, steps }) {
  const timeline = steps.flatMap((step, event) =>
    step.state ? [inline({ event, state: step.state, ...(step.footer ? { footer: step.footer } : {}) })] : [],
  );
  const head = { agent, version: VERSIONS[agent], scenario, recorded: null, synthetic: true, source };
  const fields = Object.entries(head).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`);
  return `{\n${fields.join("\n")}\n  "timeline": [\n${timeline.map((p) => `    ${p}`).join(",\n")}\n  ]\n}\n`;
}

export function seedFiles() {
  const files = new Map();
  for (const spec of SCENARIOS) {
    const dir = path.join(CORPUS_DIR, spec.agent, VERSIONS[spec.agent]);
    files.set(path.join(dir, `${spec.scenario}.cast`), castText(spec));
    files.set(path.join(dir, `${spec.scenario}.expect.json`), expectText(spec));
  }
  return files;
}

function main(argv) {
  const checkOnly = argv.includes("--check");
  const stale = [];
  const superseded = [];
  for (const [file, text] of seedFiles()) {
    if (recordingAt(file)) {
      superseded.push(path.relative(ROOT, file));
      continue;
    }
    const current = fsSync.existsSync(file) ? fsSync.readFileSync(file, "utf8") : null;
    if (current === text) continue;
    stale.push(path.relative(ROOT, file));
    if (!checkOnly) {
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      fsSync.writeFileSync(file, text);
    }
  }
  if (checkOnly && stale.length) {
    console.error(`agent-tui-seed: ${stale.length} seed file(s) differ from the generator:\n  ${stale.join("\n  ")}`);
    process.exit(1);
  }
  if (superseded.length) console.log(`agent-tui-seed: ${superseded.length} seed file(s) left to the recordings that took them over:\n  ${superseded.join("\n  ")}`);
  console.log(checkOnly ? "agent-tui-seed: seed files match" : `agent-tui-seed: wrote ${stale.length} file(s)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
