// agent-stop-model.js — the pure model of a Claude turn that an API error
// ended: which kind of stop it was, the short label every surface shows, and
// whether one click may type "continue" into it. Import-free (shared/ rule), so
// server.js / agent-activity.js and the FE stops chip read the same answers.
//
// The input is what Claude Code hands its StopFailure hook (the `error` code
// and `last_assistant_message`, the "API Error: …" line) or, for a session
// launched before that hook was wired, the same line read off the screen
// (error null). Claude 2.1.288 tags sleep cut-offs, the gateway's 503/502 and
// every network failure `server_error` alike, so the message decides first and
// the error code only after it. Claude tags the gateway's own 429 (every cswap
// account cooling down at once) `rate_limit`, like a real usage limit, so that
// too is told apart by its message: it clears when a hold ends or an account is
// added, and "continue" resumes it.

export const AGENT_STOP_CONTINUE_TEXT = "continue";

const MESSAGE_MAX = 240;

const REASONS = {
  sleep: { label: "Computer slept", continuable: true },
  "no-account": { label: "No Claude account (503)", continuable: true },
  cooldown: { label: "All Claude accounts on hold (429)", continuable: true },
  gateway: { label: "Gateway error", continuable: true },
  network: { label: "Connection lost", continuable: true },
  server: { label: "API error", continuable: true },
  overloaded: { label: "API overloaded", continuable: true },
  "rate-limit": { label: "Usage limit", continuable: false },
  auth: { label: "Login / account problem", continuable: false },
  request: { label: "Request rejected", continuable: false },
  other: { label: "API error", continuable: false },
};

const MESSAGE_RULES = [
  ["sleep", /went to sleep (mid-response|before a response)/i],
  ["no-account", /No authenticated Claude account/i],
  // claude-inference-gateway.js's 429 when every account is on a hold.
  ["cooldown", /Claude accounts are temporarily rate limited/i],
  ["gateway", /Inference connection failed|inference gateway|Inference routing has stopped/i],
  [
    "network",
    /Request timed out|Can't reach the API server|Connection refused|Connection dropped|No internet route|Connection lost|Unable to connect to API|ECONNREFUSED|ENOTFOUND|FailedToOpenSocket|stopped arriving|never arrived|stalled before a response/i,
  ],
];

const ERROR_REASONS = {
  server_error: "server",
  overloaded: "overloaded",
  rate_limit: "rate-limit",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  account_on_hold: "auth",
  verification_required: "auth",
  billing_error: "auth",
  cloud_credential_error: "auth",
  invalid_request: "request",
  model_not_found: "request",
  max_output_tokens: "request",
};

function reasonFromStatus(message) {
  const match = /API Error: (\d{3})\b/.exec(message);
  if (!match) return null;
  const status = Number(match[1]);
  if (status >= 500) return "server";
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 403) return "auth";
  if (status >= 400) return "request";
  return null;
}

// -> { reason, label, continuable }. Never throws. A pure function of the
// evidence a stop stores (`error`, `message`); see currentAgentStop.
export function classifyAgentStop({ error = null, message = "" } = {}) {
  const text = typeof message === "string" ? message : "";
  let reason = null;
  for (const [candidate, pattern] of MESSAGE_RULES) {
    if (pattern.test(text)) {
      reason = candidate;
      break;
    }
  }
  if (!reason && typeof error === "string") reason = ERROR_REASONS[error] || null;
  if (!reason) reason = reasonFromStatus(text);
  if (!reason) reason = "other";
  return { reason, ...REASONS[reason] };
}

// Strip ANSI/control characters, collapse whitespace, cap the length. The
// result is display text only (it is never typed or matched against again).
export function sanitizeAgentStopMessage(text) {
  if (typeof text !== "string") return "";
  const plain = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > MESSAGE_MAX ? `${plain.slice(0, MESSAGE_MAX - 1)}…` : plain;
}

// The wire object (`terminalSummary().activity.stop`). A missing or malformed
// value means "not stopped" (an old server, or junk), never an error.
export function isAgentStopShape(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.reason === "string" &&
      Object.prototype.hasOwnProperty.call(REASONS, value.reason) &&
      typeof value.label === "string" &&
      typeof value.continuable === "boolean" &&
      typeof value.message === "string" &&
      typeof value.at === "string" &&
      Number.isFinite(Date.parse(value.at)) &&
      (value.source === "hook" || value.source === "screen") &&
      (value.error === null || typeof value.error === "string"),
  );
}

// A stored stop judged by today's rules: its reason, label and continuable
// re-derived from its own `error` and `message`, everything else (`at` above
// all) kept. A stop recorded before a rule changed (the gateway's
// all-accounts-on-hold 429, filed as a usage limit until 2026-10-29) is then
// shown and continued as what it is. The chip and agent-continue.js both read
// stops through this, so they agree. Pass only an isAgentStopShape value.
export function currentAgentStop(stop) {
  return { ...stop, ...classifyAgentStop({ error: stop.error, message: stop.message }) };
}

// Build the wire object from raw evidence. `at` is the observation time in ms.
export function buildAgentStop({ error = null, message = "", at = Date.now(), source = "hook" } = {}) {
  const clean = sanitizeAgentStopMessage(message);
  const { reason, label, continuable } = classifyAgentStop({ error, message: clean });
  return {
    reason,
    label,
    continuable,
    error: typeof error === "string" && error ? error.slice(0, 64) : null,
    message: clean,
    at: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
    source: source === "screen" ? "screen" : "hook",
  };
}
