// DOM-free probe for the window hover card's model
// (shared/window-description-model.js): every card state in its precedence
// order, the status line labels and tones, compact elapsed formatting, the exact
// copy, review/old-peer gating, the title-bar headline (model headline, else
// the agent's own session name), the history ("Earlier": cleaned, capped,
// shown wherever the description is), and that the model never mutates its
// input.
// Pure — no server, no browser.
import {
  compactElapsed,
  windowDescriptionAvailable,
  windowDescriptionCardModel,
  windowDescriptionFailureText,
  windowDescriptionTitleHeadline,
  windowDescriptionWanted,
  WINDOW_DESCRIPTION_COPY,
} from "../shared/window-description-model.js";
import { check, finish } from "./probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";

const SEC = 1e3;
const MIN = 60e3;
const HOUR = 3600e3;
const DAY = 24 * HOUR;

// Tue 2026-10-13 15:30 local; the shell's "idle since" reads local time.
const NOW = new Date(2026, 9, 13, 15, 30, 0, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();

const READY = {
  status: "ready",
  headline: "Redesigning the APP widget exporter",
  description: "You asked for a redesign of the APP widget exporter from the learnings doc.",
  provider: "codex",
  generatedAt: iso(NOW - 2 * MIN),
  error: null,
};

function agent(overrides = {}) {
  return {
    id: "t1",
    cwd: "/Users/you/src/APP",
    shell: "/bin/zsh",
    createdAt: iso(NOW - DAY),
    exitedAt: null,
    alive: true,
    activity: { state: "waiting", kind: "claude", command: "claude", updatedAt: iso(NOW - 1.7 * HOUR), pulseUntil: null },
    agentRecovery: { provider: "claude", sessionId: "s-1", foregroundActive: true },
    windowDescription: READY,
    ...overrides,
  };
}

function shell(overrides = {}) {
  return {
    id: "t2",
    cwd: "/Users/you/src/report-viewer",
    shell: "/bin/zsh",
    createdAt: iso(NOW - DAY),
    exitedAt: null,
    alive: true,
    activity: { state: "idle", kind: null, command: null, updatedAt: iso(new Date(2026, 9, 13, 14, 2).getTime()), pulseUntil: null },
    agentRecovery: null,
    windowDescription: null,
    ...overrides,
  };
}

const model = (session, options = {}) => windowDescriptionCardModel(session, { nowMs: NOW, ...options });
const show = (value) => JSON.stringify(value);

// --- compactElapsed --------------------------------------------------------
const elapsedCases = [
  [0, "just now"],
  [59 * SEC, "just now"],
  [NaN, "just now"],
  [-5 * MIN, "just now"],
  [60 * SEC, "1m"],
  [4 * MIN + 30 * SEC, "4m"],
  [59 * MIN + 59 * SEC, "59m"],
  [60 * MIN, "1h"],
  [1.7 * HOUR, "1.7h"],
  [9.5 * HOUR, "9.5h"],
  [9.97 * HOUR, "10h"],
  [14 * HOUR, "14h"],
  [47.4 * HOUR, "47h"],
  [48 * HOUR, "2d"],
  [3 * DAY + 2 * HOUR, "3d"],
];
for (const [ms, expected] of elapsedCases) {
  check(`compactElapsed(${ms}) = ${expected}`, compactElapsed(ms) === expected, compactElapsed(ms));
}

// --- gating: review terminals and old peers get no card ---------------------
check("no windowDescription key (old server / feature off) -> unavailable",
  !windowDescriptionAvailable((({ windowDescription, ...rest }) => rest)(shell())) &&
    !windowDescriptionAvailable((({ windowDescription, ...rest }) => rest)(agent())));
check("old peer -> no card model", model((({ windowDescription, ...rest }) => rest)(agent())) === null);
check("key present with null -> available", windowDescriptionAvailable(agent({ windowDescription: null })));
check("review:true -> unavailable even with the key", !windowDescriptionAvailable(agent({ review: true })));
check("review:true -> no card model", model(agent({ review: true })) === null);
check("null/garbage session -> no card", model(null) === null && model(undefined) === null && model("x") === null);
// Discriminating pair: the same row flips only on the key (JSON drops an
// undefined value, so "present" means owned, whatever its value).
check("self-test: the key alone turns the card on",
  model(agent({ windowDescription: null })) !== null &&
    model((({ windowDescription, ...rest }) => rest)(agent({ windowDescription: null }))) === null);

// --- ready (SHORT: status line + headline + description, nothing else) ------
{
  const m = model(agent());
  check("ready: state", m?.state === "ready", show(m));
  check("ready: waiting status label + tone + provider",
    m?.status.label === "Needs you · 1.7h" && m.status.tone === "waiting" && m.status.provider === "Claude", show(m?.status));
  check("ready: headline + text verbatim", m?.headline === READY.headline && m.text === READY.description);
  check("ready: nothing else (no note, no foot, not dimmed, not muted)",
    m?.note === null && m.foot === null && m.dimmed === false && m.headlineMuted === false, show(m));
}
{
  const idle = model(agent({ activity: { state: "idle", kind: "claude", updatedAt: iso(NOW - 3 * HOUR) } }));
  check("ready + idle: 'Idle · 3h', hollow", idle?.status.label === "Idle · 3h" && idle.status.tone === "hollow", show(idle?.status));
  const done = model(agent({ activity: { state: "finished", kind: "codex", updatedAt: iso(NOW - 10 * SEC) }, agentRecovery: { provider: "codex", sessionId: "c" } }));
  check("ready + finished: 'Done · just now', blue, Codex",
    done?.status.label === "Done · just now" && done.status.tone === "finished" && done.status.provider === "Codex", show(done?.status));
  const onlyText = model(agent({ windowDescription: { ...READY, headline: null } }));
  check("ready with a description but no headline", onlyText?.state === "ready" && onlyText.headline === null && onlyText.text === READY.description);
  const blank = model(agent({ windowDescription: { ...READY, headline: "  ", description: "" } }));
  check("blank strings are no description (-> new)", blank?.state === "new", show(blank));
}

// --- history: earlier work under the description ------------------------------
{
  const HISTORY = ["Set up the test fixtures", "Fixed the login redirect loop"];
  const withHistory = { ...READY, history: HISTORY };
  const same = (m) => JSON.stringify(m?.history) === JSON.stringify(HISTORY);
  check("ready without a history field (old server): history []", JSON.stringify(model(agent())?.history) === "[]", show(model(agent())));
  check("ready: the history verbatim, oldest first", same(model(agent({ windowDescription: withHistory }))));
  const updating = model(agent({ windowDescription: { ...withHistory, status: "updating" } }));
  check("updating: the history travels with the dimmed description", updating?.state === "updating" && updating.dimmed && same(updating));
  check("working, failed and ended keep it beside the description",
    same(model(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: withHistory }))) &&
      same(model(agent({ windowDescription: { ...withHistory, status: "failed", error: "limits" } }))) &&
      same(model(agent({ alive: false, windowDescription: withHistory }))));
  const nothing = model(agent({ windowDescription: { status: "updating", headline: null, description: null, history: HISTORY } }));
  check("no description text: no history either ('Describing…', new)",
    JSON.stringify(nothing?.history) === "[]" &&
      JSON.stringify(model(agent({ windowDescription: null, agentTitle: "x" }))?.history) === "[]", show(nothing));
  const messy = model(agent({ windowDescription: { ...READY, history: [1, null, "  ", " one ", "two", "three", "four", "five", "x".repeat(140)] } }));
  check("history cleaned: non-strings and blanks dropped, trimmed, the newest 4, a long item cut to 100",
    messy?.history.length === 4 && messy.history[0] === "three" && messy.history[3].length === 100 && messy.history[3].endsWith("…"),
    show(messy?.history));
  check("history: a non-array reads as []", JSON.stringify(model(agent({ windowDescription: { ...READY, history: "not a list" } }))?.history) === "[]");
}

// --- stateSince overrides the re-stamped updatedAt --------------------------
{
  const m = model(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - 2 * SEC) } }), { stateSinceMs: NOW - 4 * MIN });
  check("stateSinceMs wins over activity.updatedAt", m?.status.label === "Working · 4m", show(m?.status));
  const seeded = model(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - 6 * MIN) } }));
  check("no stateSinceMs: seeds from activity.updatedAt", seeded?.status.label === "Working · 6m", show(seeded?.status));
  const noStamp = model(agent({ activity: { state: "waiting", kind: "claude" } }));
  check("no timestamp at all: bare word", noStamp?.status.label === "Needs you", show(noStamp?.status));
}

// --- working (a new turn, previous description kept) ------------------------
{
  const running = { state: "running", kind: "claude", updatedAt: iso(NOW - 4 * MIN) };
  const m = model(agent({ activity: running }));
  check("working: state", m?.state === "working", show(m));
  check("working: 'Working · 4m', green", m?.status.label === "Working · 4m" && m.status.tone === "running", show(m?.status));
  check("working: full-opacity previous description", m?.headline === READY.headline && m.text === READY.description && !m.dimmed);
  check("working: green spinner note, exact copy",
    m?.note?.tone === "running" && m.note.spinner === true &&
      m.note.text === "Working on your next ask. This updates when the turn ends.", show(m?.note));
  const fresh = model(agent({ activity: { ...running, updatedAt: iso(NOW - 20 * SEC) } }));
  check("working under a minute reads '<1m'", fresh?.status.label === "Working · <1m", show(fresh?.status));
  const noDesc = model(agent({ activity: running, windowDescription: null }));
  check("running without a description is 'new', not 'working'", noDesc?.state === "new" && noDesc.status.label === "Working · 4m", show(noDesc));
}

// --- updating ---------------------------------------------------------------
{
  const finished = { state: "finished", kind: "codex", updatedAt: iso(NOW - 5 * SEC) };
  const m = model(agent({ activity: finished, agentRecovery: { provider: "codex", sessionId: "c" }, windowDescription: { ...READY, status: "updating" } }));
  check("updating: state", m?.state === "updating", show(m));
  check("updating: status from activity ('Done · just now', blue)", m?.status.label === "Done · just now" && m.status.tone === "finished");
  check("updating: previous body dimmed", m?.headline === READY.headline && m.text === READY.description && m.dimmed === true);
  check("updating: blue spinner note, exact copy",
    m?.note?.tone === "updating" && m.note.spinner === true && m.note.text === "Updating the description…", show(m?.note));
  const first = model(agent({ windowDescription: { status: "updating", headline: null, description: null, provider: null, generatedAt: null, error: null } }));
  check("updating with no previous: 'Describing this session…' (muted), no text",
    first?.state === "updating" && first.headline === "Describing this session…" && first.headlineMuted === true &&
      first.text === null && first.dimmed === false, show(first));
  const busy = model(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: { ...READY, status: "updating" } }));
  check("updating outranks working", busy?.state === "updating", show(busy));
}

// --- failed -----------------------------------------------------------------
{
  const reasons = {
    limits: "your model allowance is used up for now",
    signin: "Codex needs you to sign in (ChatGPT or an OpenAI API key)",
    timeout: "the model took too long",
    invalid: "the model's answer wasn't usable",
    unavailable: "no model was available",
  };
  for (const [code, reason] of Object.entries(reasons)) {
    const expected = `Couldn't update this: ${reason}. It tries again after the next turn.`;
    const m = model(agent({ windowDescription: { ...READY, status: "failed", error: code } }));
    check(`failed(${code}): exact peach note`,
      m?.state === "failed" && m.note?.tone === "failed" && m.note.spinner === false && m.note.text === expected &&
        windowDescriptionFailureText(code) === expected, show(m?.note));
  }
  const unknown = model(agent({ windowDescription: { ...READY, status: "failed", error: "codex_quota" } }));
  check("failed with an unknown code: no raw code, generic copy",
    unknown?.note?.text === "Couldn't update this. It tries again after the next turn." && !show(unknown).includes("codex_quota"), show(unknown?.note));
  const kept = model(agent({ windowDescription: { ...READY, status: "failed", error: "timeout" } }));
  check("failed keeps the previous description, full opacity", kept?.headline === READY.headline && kept.text === READY.description && !kept.dimmed);
  const bare = model(agent({ windowDescription: { status: "failed", headline: null, description: null, provider: null, generatedAt: null, error: "limits" } }));
  check("failed without a previous description: status + note only", bare?.state === "failed" && bare.headline === null && bare.text === null, show(bare));
  const turn = model(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: { ...READY, status: "failed", error: "limits" } }));
  check("a new turn over a failed update reads 'working'", turn?.state === "working", show(turn));
}

// --- new --------------------------------------------------------------------
{
  const idleClaude = model(agent({ activity: { state: "idle", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: null }));
  check("new (Claude, idle): 'New session · 1m', hollow",
    idleClaude?.state === "new" && idleClaude.status.label === "New session · 1m" && idleClaude.status.tone === "hollow" &&
      idleClaude.status.provider === "Claude", show(idleClaude));
  check("new: muted 'Not described yet'", idleClaude?.headline === "Not described yet" && idleClaude.headlineMuted === true);
  check("new (Claude): exact text", idleClaude?.text === "A description appears after Claude's first reply.", idleClaude?.text);
  const codex = model(agent({ activity: { state: "finished", kind: "codex", updatedAt: iso(NOW - 2 * MIN) }, agentRecovery: { provider: "codex", sessionId: "c" }, windowDescription: null }));
  check("new (Codex, finished): activity status + Codex text",
    codex?.status.label === "Done · 2m" && codex.status.tone === "finished" && codex.text === "A description appears after Codex's first reply.", show(codex));
  const unbound = model(agent({ agentRecovery: null, activity: { state: "running", kind: "codex", updatedAt: iso(NOW - MIN) }, windowDescription: null }));
  check("agent without agentRecovery: generic text, provider from activity.kind",
    unbound?.state === "new" && unbound.text === "A description appears once this window's agent reports its session." &&
      unbound.status.provider === "Codex", show(unbound));
  const named = model(agent({ activity: { state: "idle", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: null, agentTitle: "  Slack message search coverage " }));
  check("new with the agent's own session name: it is the (unmuted) headline, same text below",
    named?.state === "new" && named.headline === "Slack message search coverage" && named.headlineMuted === false &&
      named.text === "A description appears after Claude's first reply.", show(named));
  const blankName = model(agent({ activity: { state: "idle", kind: "claude", updatedAt: iso(NOW - MIN) }, windowDescription: null, agentTitle: "   " }));
  check("a blank session name is no name (muted 'Not described yet')",
    blankName?.headline === "Not described yet" && blankName.headlineMuted === true, show(blankName));
  const cursor = model(agent({ agentRecovery: { provider: "cursor", sessionId: "x" }, activity: { state: "idle", kind: "cursor", updatedAt: iso(NOW - MIN) }, windowDescription: null }));
  check("Cursor session: described like Claude and Codex",
    cursor?.state === "new" && cursor.text === "A description appears after Cursor's first reply." && cursor.status.provider === "Cursor", show(cursor));
  const other = model(agent({ agentRecovery: { provider: "gemini", sessionId: "x" }, activity: { state: "idle", kind: "gemini", updatedAt: iso(NOW - MIN) }, windowDescription: null }));
  check("an unknown agent: says which agents get described (never promises a description)",
    other?.text === WINDOW_DESCRIPTION_COPY.otherAgentText && WINDOW_DESCRIPTION_COPY.otherAgentText.includes("Cursor"), show(other));
  const mixed = model(agent({ agentRecovery: { provider: "codex", sessionId: "c" }, activity: { state: "waiting", kind: "claude", updatedAt: iso(NOW - MIN) } }));
  check("provider label: agentRecovery wins over activity.kind", mixed?.status.provider === "Codex", show(mixed?.status));
}

// --- plain shell --------------------------------------------------------------
{
  const m = model(shell());
  check("shell: state", m?.state === "shell", show(m));
  check("shell: 'zsh · idle since 14:02', hollow, no provider",
    m?.status.label === "zsh · idle since 14:02" && m.status.tone === "hollow" && m.status.provider === null, show(m?.status));
  check("shell: exact text", m?.text === "Plain shell. There's no agent session here to describe." && m.headline === null, m?.text);
  check("shell: foot is the cwd in mono, home as ~", m?.foot?.text === "~/src/report-viewer" && m.foot.mono === true, show(m?.foot));
  const yesterday = model(shell({ activity: { state: "idle", kind: null, updatedAt: iso(new Date(2026, 9, 12, 9, 5).getTime()) } }));
  check("shell idle since an earlier day: 'idle since Oct 12'", yesterday?.status.label === "zsh · idle since Oct 12", yesterday?.status.label);
  const bash = model(shell({ shell: "/opt/homebrew/bin/bash", cwd: "/private/tmp/x" }));
  check("shell: other shells + non-home cwd", bash?.status.label.startsWith("bash · idle since ") && bash.foot?.text === "/private/tmp/x", show(bash));
  const nameless = model(shell({ shell: null, cwd: null, activity: { state: "idle", kind: null } }));
  check("shell with no shell/cwd/timestamp", nameless?.status.label === "shell · idle" && nameless.foot === null, show(nameless));
  const described = model(shell({ windowDescription: READY }));
  check("a described window is never 'shell' (ready wins)", described?.state === "ready", show(described));
  const restoredAgent = model(shell({ agentRecovery: { provider: "claude", sessionId: "s" } }));
  check("agentRecovery present -> not a plain shell", restoredAgent?.state === "new", show(restoredAgent));
}

// --- ended ------------------------------------------------------------------
{
  const m = model(agent({ alive: false, exitedAt: iso(NOW - 2 * HOUR) }));
  check("ended: state", m?.state === "ended", show(m));
  check("ended: 'Exited · 2h ago', hollow red, provider kept",
    m?.status.label === "Exited · 2h ago" && m.status.tone === "exited" && m.status.provider === "Claude", show(m?.status));
  check("ended: last description, dimmed", m?.headline === READY.headline && m.text === READY.description && m.dimmed === true);
  check("ended: exact foot", m?.foot?.text === "Session ended. The description stays until you close the window." && m.foot.mono === false, show(m?.foot));
  check("ended: no note even mid-update", model(agent({ alive: false, windowDescription: { ...READY, status: "updating" } }))?.note === null);
  const now = model(agent({ alive: false, exitedAt: null }));
  check("ended without exitedAt (exit frame before the poll): 'Exited · just now'", now?.status.label === "Exited · just now", show(now?.status));
  const bare = model(shell({ alive: false, exitedAt: iso(NOW - 5 * MIN) }));
  check("ended shell without a description: 'Session ended.' and no foot",
    bare?.state === "ended" && bare.text === "Session ended." && bare.foot === null && bare.headline === null, show(bare));
}

// --- purity -----------------------------------------------------------------
{
  const deepFreeze = (value) => {
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const frozen = deepFreeze(agent({ activity: { state: "running", kind: "claude", updatedAt: iso(NOW - MIN) } }));
  let threw = null;
  let first = null;
  try {
    first = model(frozen);
  } catch (error) {
    threw = error;
  }
  check("never mutates its input (deep-frozen summary)", threw === null && first !== null, threw?.message);
  check("deterministic for the same input + clock", show(model(frozen)) === show(first));
  const every = [
    agent(), agent({ alive: false }), shell(), shell({ alive: false }),
    agent({ windowDescription: null }), agent({ windowDescription: { ...READY, status: "updating" } }),
    agent({ windowDescription: { ...READY, status: "failed", error: "limits" } }),
  ].map((s) => show(model(s)));
  check("no card ever says 'undefined' or 'null'", every.every((s) => !/undefined|"null"|\bnull ·|· null/.test(s)), every.find((s) => /undefined/.test(s)));
}

{
  const base = {
    windowDescription: null, alive: true, review: false,
    agentRecovery: { provider: "claude", sessionId: "s-1" }, activity: { state: "idle", kind: "claude" },
  };
  check("wanted: an idle bound Claude window with nothing described", windowDescriptionWanted(base));
  check("wanted: a Codex one too", windowDescriptionWanted({ ...base, agentRecovery: { provider: "codex", sessionId: "s-2" } }));
  // The server decides from a stat whether a described window changed, and
  // answers "running" for a turn in progress (a held Stop is described).
  check("wanted: also once described, failed, or mid-turn (the server decides)",
    windowDescriptionWanted({ ...base, windowDescription: { status: "ready", headline: "h", description: "d" } }) &&
      windowDescriptionWanted({ ...base, windowDescription: { status: "failed", error: "limits" } }) &&
      windowDescriptionWanted({ ...base, activity: { state: "running" } }));
  check("wanted: a bound Cursor window too", windowDescriptionWanted({ ...base, agentRecovery: { provider: "cursor", sessionId: "s-3" } }));
  check("wanted: never while updating, when ended, on an old server, for an unknown agent, a shell or an unbound agent",
    !windowDescriptionWanted({ ...base, windowDescription: { status: "updating", headline: null, description: null } }) &&
      !windowDescriptionWanted({ ...base, alive: false }) &&
      !windowDescriptionWanted((({ windowDescription, ...rest }) => rest)(base)) &&
      !windowDescriptionWanted({ ...base, agentRecovery: { provider: "gemini", sessionId: "x" } }) &&
      !windowDescriptionWanted({ ...base, agentRecovery: { provider: "cursor" } }) &&
      !windowDescriptionWanted({ ...base, agentRecovery: null, activity: { state: "idle" } }) &&
      !windowDescriptionWanted({ ...base, agentRecovery: { provider: "claude" } }));
}

// --- title-bar headline ------------------------------------------------------
{
  const headline = windowDescriptionTitleHeadline;
  check("title: the model's headline once described",
    headline(agent({ agentTitle: "APP widget exporter redesign" })) === READY.headline);
  check("title: kept while updating, failed or after exit",
    headline(agent({ windowDescription: { ...READY, status: "updating" } })) === READY.headline &&
      headline(agent({ windowDescription: { ...READY, status: "failed", error: "limits" } })) === READY.headline &&
      headline(agent({ alive: false })) === READY.headline);
  check("title: the agent's own session name before the first description (trimmed)",
    headline(agent({ windowDescription: null, agentTitle: " Slack message search coverage " })) === "Slack message search coverage" &&
      headline(agent({ windowDescription: { status: "failed", headline: null, description: null, error: "limits" }, agentTitle: "Fix login" })) === "Fix login");
  check("title: none for a new window with no name, a shell, a review terminal or an old server",
    headline(agent({ windowDescription: null, agentTitle: null })) === null &&
      headline(agent({ windowDescription: null, agentTitle: "   " })) === null &&
      headline(shell()) === null &&
      headline(agent({ review: true })) === null &&
      headline((({ windowDescription, ...rest }) => rest)(agent({ agentTitle: "x" }))) === null);
  check("title: a blank model headline falls back to the session name",
    headline(agent({ windowDescription: { ...READY, headline: "  " }, agentTitle: "Fix login" })) === "Fix login");
}

finish("probe-window-description-model");
