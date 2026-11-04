// @ts-check
// Shared Slack leaf — the id/timestamp validators, the ts converters, the URL
// guard, and the single user-token getter that both Slack subsystems (the
// notification widget and the message browser) need.
//
// This module is deliberately IMPORT-FREE so it can be a true leaf: server.js,
// slack-message-service.js, slack-message-files.js, slack-display.js,
// slack-notify-levels.js and slack-wake-manager.js all import from here instead
// of each keeping its own drifted copy of the same regex or converter. It reads
// no environment: slackUserToken() takes the env it reads (server.js passes the
// SecretStore's credentialEnv, phase 2 increment 2.6a).

// A Slack object id as this app validates it in the state file and on its
// routes: 1–128 uppercase-alphanumerics. Intentionally broader than a
// conversation id — it also matches user, usergroup and file ids.
export const SLACK_ID_RE = /^[A-Z0-9]{1,128}$/;

export function isSlackIdShape(value) {
  return typeof value === "string" && SLACK_ID_RE.test(value);
}

// A Slack conversation id specifically: a leading letter (C/D/G/…) then up to
// 63 more uppercase-alphanumerics. Used on read paths that must reject a
// user-shaped id.
export const SLACK_CONVERSATION_ID_RE = /^[A-Z][A-Z0-9]{1,63}$/;

export function isSlackConversationId(value) {
  return typeof value === "string" && SLACK_CONVERSATION_ID_RE.test(value);
}

// A Slack message timestamp: "seconds.fraction". The seconds field is bounded
// to 16 digits so slackTimestampToMs can stay within a safe integer.
export const SLACK_TS_RE = /^\d{1,16}\.\d{1,9}$/;

export function isSlackTimestamp(value) {
  return typeof value === "string" && SLACK_TS_RE.test(value);
}

export function compareSlackTimestamps(a, b) {
  if (a === b) return 0;
  // Slack timestamps are decimal strings. Compare them as strings instead of
  // floats so sub-millisecond ordering never gets rounded away.
  const [aSeconds = "", aFraction = ""] = String(a).split(".");
  const [bSeconds = "", bFraction = ""] = String(b).split(".");
  if (aSeconds.length !== bSeconds.length) return aSeconds.length - bSeconds.length;
  if (aSeconds !== bSeconds) return aSeconds < bSeconds ? -1 : 1;
  const width = Math.max(aFraction.length, bFraction.length);
  const ap = aFraction.padEnd(width, "0");
  const bp = bFraction.padEnd(width, "0");
  if (ap === bp) return 0;
  return ap < bp ? -1 : 1;
}

export function slackTimestampToMs(value) {
  if (!isSlackTimestamp(value)) return null;
  const [seconds, fraction] = value.split(".");
  const wholeMs = Number(seconds) * 1000;
  if (!Number.isSafeInteger(wholeMs)) return null;
  const fractionalMs = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const ms = wholeMs + fractionalMs;
  return Number.isSafeInteger(ms) ? ms : null;
}

export function slackTimestampToIso(value) {
  const ms = slackTimestampToMs(value);
  if (ms == null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// A URL is only safe to surface (as an avatar, a permalink, a file preview) if
// it is a well-formed http(s) URL with no embedded control characters and no
// leading/trailing whitespace. `maxChars` stays a parameter so a caller with a
// tighter budget (slack-message-files.js's MAX_URL_CHARS) can pass its own.
export function safeHttpUrl(value, { maxChars = 4096 } = {}) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    value.length > maxChars ||
    /[\0\r\n]/.test(value)
  ) {
    return null;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

// Cap on how many @-mentions one message renders, shared by the display layer
// and the message service so both truncate at the same point.
export const MAX_DISPLAY_MENTIONS = 500;

// THE label order for a Slack person, wherever a profile becomes text (message
// authors, mentions, DM titles, notification cards, the shared directory):
// display name, then real name, then the @handle — Slack's own convention. One
// order on every path means a name learned on one path never flips to another
// form when a second path re-renders it (the DM-title flicker). Takes the
// compact profile shape ({ display_name, real_name, name }); "" when unnamed.
export function slackProfileLabel(profile) {
  if (!profile || typeof profile !== "object") return "";
  for (const value of [profile.display_name, profile.real_name, profile.name]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

// A Slack app id: the `app_id` Slack stamps on a message an app posted,
// including one an app posted for a person through that person's user token.
export const SLACK_APP_ID_RE = /^A[A-Z0-9]{2,63}$/;

export function isSlackAppId(value) {
  return typeof value === "string" && SLACK_APP_ID_RE.test(value);
}

// The app an app-level (Socket Mode) token belongs to. Slack embeds the app id
// in the token itself — xapp-<version>-<APP_ID>-<…>-<…> — and no Web API method
// answers it for a user token. "" when the token is absent or not that shape.
// Returns only the id; the secret tail never leaves this function.
export function slackAppIdFromAppToken(token) {
  if (typeof token !== "string") return "";
  const match = /^xapp-\d+-(A[A-Z0-9]{2,63})-[^\s]+$/.exec(token);
  return match ? match[1] : "";
}

// The single Slack user token getter. SLACK_API_TOKEN is the current name;
// SLACK_API_KEY is a legacy alias kept only so an old environment still works —
// it is set nowhere in this repo and dev.sh / the probe harnesses scrub it so a
// stray value can never reach a probe or worktree boot. Reads `env` at call time
// (required; credentialEnv's getters), so a Connect or a suppress takes effect.
export function slackUserToken(env) {
  return env.SLACK_API_TOKEN || env.SLACK_API_KEY || "";
}
