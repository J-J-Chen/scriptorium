// @ts-check
// window-description-model.js — the pure model behind a terminal window's hover
// card (plugins/window-descriptions/client/window-description.js): which state
// a terminal summary is in, its status line, and every string the card shows.
// Import-free (shared/ rule), so a Node probe loads it standalone and the
// browser serves it from /shared/.
//
// The input is a terminalSummary row. Its `windowDescription` key doubles as
// the feature switch: the server emits it only while the window-descriptions
// plugin is on and the terminal is not a review terminal, so a missing key (an
// old server, or the plugin off) means no card and no describe button.
// `agentTitle` is the agent's own session name (Claude's auto title, Codex's
// thread name, Cursor's chat title), there before the first description; a
// server without it simply never sends one. `windowDescription.history` is the
// short list of earlier work, oldest first (a server without it sends none: no
// list).

const FAILURE_REASONS = {
  // Provider-neutral: Claude may not be in the chain at all (cswap off).
  limits: "your model allowance is used up for now",
  signin: "Codex needs you to sign in (ChatGPT or an OpenAI API key)",
  timeout: "the model took too long",
  invalid: "the model's answer wasn't usable",
  unavailable: "no model was available",
};

const ACTIVITY_STATUS = {
  running: { tone: "running", word: "Working" },
  waiting: { tone: "waiting", word: "Needs you" },
  finished: { tone: "finished", word: "Done" },
  idle: { tone: "hollow", word: "Idle" },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const PROVIDER_LABELS = { claude: "Claude", codex: "Codex", cursor: "Cursor" };
// The history's bounds (the plugin's server/window-description.js
// HISTORY_MAX_ITEMS and HISTORY_ITEM_LIMIT): the newest items, each cut to the
// character limit.
const HISTORY_MAX_ITEMS = 4;
const HISTORY_ITEM_LIMIT = 100;
// The agents whose windows the server describes (server/window-description.js AGENTS).
const DESCRIBED_AGENTS = new Set(["claude", "codex", "cursor"]);

export const WINDOW_DESCRIPTION_COPY = {
  shellText: "Plain shell. There's no agent session here to describe.",
  endedFoot: "Session ended. The description stays until you close the window.",
  endedText: "Session ended.",
  updatingNote: "Updating the description…",
  updatingHeadline: "Describing this session…",
  workingNote: "Working on your next ask. This updates when the turn ends.",
  newHeadline: "Not described yet",
  newUnknownAgentText: "A description appears once this window's agent reports its session.",
  otherAgentText: "Only Claude, Codex and Cursor sessions get descriptions.",
};

export function windowDescriptionAvailable(session) {
  return Boolean(session) && typeof session === "object" && session.review !== true &&
    Object.hasOwn(session, "windowDescription");
}

// Whether opening the card should ask the server to (re)describe this window: a
// live, bound Claude/Codex/Cursor session that isn't being described right now. The
// server decides from one stat whether anything changed (and answers "running"
// for a turn in progress), so the card asks at most once per activity state.
export function windowDescriptionWanted(session) {
  if (!windowDescriptionAvailable(session) || session.alive === false) return false;
  const provider = session.agentRecovery?.provider;
  if (!DESCRIBED_AGENTS.has(provider) || !session.agentRecovery?.sessionId) return false;
  return session.windowDescription?.status !== "updating";
}

// The headline after the window's title in its header ("CUSTOM | headline"):
// the model's headline once the window is described, else the agent's own
// session name. Null for a plain shell, a review terminal, an old server or
// the feature off.
export function windowDescriptionTitleHeadline(session) {
  if (!windowDescriptionAvailable(session)) return null;
  return cleanText(session.windowDescription?.headline) || cleanText(session.agentTitle);
}

// "just now" / "4m" / "1.7h" / "14h" / "3d": a compact elapsed span.
export function compactElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = ms / 3_600_000;
  if (hours < 10) return `${hours.toFixed(1).replace(/\.0$/, "")}h`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

export function windowDescriptionFailureText(error) {
  const reason = Object.hasOwn(FAILURE_REASONS, error ?? "") ? FAILURE_REASONS[error] : null;
  // An unknown code (a newer server) still says what happens next.
  return reason
    ? `Couldn't update this: ${reason}. It tries again after the next turn.`
    : "Couldn't update this. It tries again after the next turn.";
}

function cleanText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(cleanText).filter(Boolean).slice(-HISTORY_MAX_ITEMS)
    .map((item) => (item.length > HISTORY_ITEM_LIMIT ? `${item.slice(0, HISTORY_ITEM_LIMIT - 1).trimEnd()}…` : item));
}

function cleanDescription(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    status: raw.status,
    headline: cleanText(raw.headline),
    description: cleanText(raw.description),
    history: cleanHistory(raw.history),
    error: typeof raw.error === "string" ? raw.error : null,
  };
}

function shellName(shell) {
  const parts = typeof shell === "string" ? shell.split("/").filter(Boolean) : [];
  return parts.at(-1) || "shell";
}

// "14:02" today, "Oct 12" before today (local time).
function clockLabel(ms, nowMs) {
  const at = new Date(ms);
  const now = new Date(nowMs);
  const sameDay = at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  if (!sameDay) return `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// The mono footer: macOS/Linux home dirs read as "~".
function displayPath(cwd) {
  const path = cleanText(cwd);
  return path ? path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~") : null;
}

function activityStatus(state, elapsedMs, provider) {
  const { tone, word } = ACTIVITY_STATUS[state];
  if (!Number.isFinite(elapsedMs)) return { tone, label: word, provider };
  // "Working · just now" reads oddly for a turn in progress.
  const span = state === "running" && elapsedMs < 60_000 ? "<1m" : compactElapsed(elapsedMs);
  return { tone, label: `${word} · ${span}`, provider };
}

// One card per state, checked in this order: (no card) review or old peer,
// ended, shell, updating, working, failed, ready, new. `stateSinceMs` is when
// activity.state last changed (the FE tracks it: the server re-stamps
// activity.updatedAt on same-state calls), falling back to updatedAt.
export function windowDescriptionCardModel(session, { nowMs = Date.now(), stateSinceMs = null } = {}) {
  if (!windowDescriptionAvailable(session)) return null;
  const description = cleanDescription(session.windowDescription);
  const hasText = Boolean(description?.headline || description?.description);
  const providerId = session.agentRecovery?.provider || session.activity?.kind || null;
  const provider = PROVIDER_LABELS[providerId] || null;
  const state = Object.hasOwn(ACTIVITY_STATUS, session.activity?.state ?? "") ? session.activity.state : "idle";
  const since = Number.isFinite(stateSinceMs) ? stateSinceMs : Date.parse(session.activity?.updatedAt || "");
  const elapsed = Number.isFinite(since) ? Math.max(0, nowMs - since) : NaN;
  const card = (name, status, fields = {}) => ({
    state: name,
    status,
    headline: null,
    headlineMuted: false,
    text: null,
    history: [],
    dimmed: false,
    note: null,
    foot: null,
    ...fields,
  });
  // The previous text travels with its history (earlier work, oldest first).
  const previous = hasText
    ? { headline: description.headline, text: description.description, history: description.history }
    : {};

  if (session.alive === false) {
    const exitedAt = Date.parse(session.exitedAt || "");
    const ago = Number.isFinite(exitedAt) ? compactElapsed(Math.max(0, nowMs - exitedAt)) : "just now";
    const status = { tone: "exited", label: `Exited · ${ago === "just now" ? ago : `${ago} ago`}`, provider };
    return hasText
      ? card("ended", status, { ...previous, dimmed: true, foot: { text: WINDOW_DESCRIPTION_COPY.endedFoot, mono: false } })
      : card("ended", status, { text: WINDOW_DESCRIPTION_COPY.endedText });
  }

  if (!session.agentRecovery && !session.activity?.kind && !hasText) {
    const name = shellName(session.shell);
    const label = Number.isFinite(since) ? `${name} · idle since ${clockLabel(since, nowMs)}` : `${name} · idle`;
    const cwd = displayPath(session.cwd);
    return card("shell", { tone: "hollow", label, provider: null }, {
      text: WINDOW_DESCRIPTION_COPY.shellText,
      foot: cwd ? { text: cwd, mono: true } : null,
    });
  }

  const status = activityStatus(state, elapsed, provider);

  if (description?.status === "updating") {
    return card("updating", status, {
      ...(hasText
        ? { ...previous, dimmed: true }
        : { headline: WINDOW_DESCRIPTION_COPY.updatingHeadline, headlineMuted: true }),
      note: { tone: "updating", text: WINDOW_DESCRIPTION_COPY.updatingNote, spinner: true },
    });
  }

  if (state === "running" && hasText) {
    return card("working", status, {
      ...previous,
      note: { tone: "running", text: WINDOW_DESCRIPTION_COPY.workingNote, spinner: true },
    });
  }

  if (description?.status === "failed") {
    return card("failed", status, {
      ...previous,
      note: { tone: "failed", text: windowDescriptionFailureText(description.error), spinner: false },
    });
  }

  if (hasText) return card("ready", status, previous);

  // Only Claude, Codex and Cursor sessions get described, and only once the
  // server has bound the session (agentRecovery); anything else gets the
  // generic line.
  const describable = session.agentRecovery && DESCRIBED_AGENTS.has(providerId);
  const newStatus = state === "idle"
    ? { tone: "hollow", label: Number.isFinite(elapsed) ? `New session · ${compactElapsed(elapsed)}` : "New session", provider }
    : status;
  // The agent's own name for the session, when it has one, is the headline the
  // title bar already shows.
  const named = cleanText(session.agentTitle);
  return card("new", newStatus, {
    headline: named || WINDOW_DESCRIPTION_COPY.newHeadline,
    headlineMuted: !named,
    text: describable
      ? `A description appears after ${provider}'s first reply.`
      : session.agentRecovery && providerId
        ? WINDOW_DESCRIPTION_COPY.otherAgentText
        : WINDOW_DESCRIPTION_COPY.newUnknownAgentText,
  });
}
