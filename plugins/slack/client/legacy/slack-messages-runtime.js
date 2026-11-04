// slack-messages-runtime.js — leaf: the api client + reaction picker instances,
// announce(), error-message/retry helpers, identity keys, error-code sets
// (errorNeedsIdentityReset reads the identity set).

import { liveEl } from "./slack-messages-dom.js";
import { slackMessagesState } from "./slack-messages-state.js";
import { createSlackMessagesApi } from "./slack-messages-api.js";
import { createSlackEmojiPicker } from "/js/slack-emoji-picker.js";

export const api = createSlackMessagesApi();

export const slackReactionPicker = createSlackEmojiPicker();

const IDENTITY_ERROR_CODES = new Set([
  "slack_identity_changed",
  "slack_credentials_changed",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "not_configured",
]);

export function errorNeedsIdentityReset(error) {
  return IDENTITY_ERROR_CODES.has(error?.code);
}

export const DEFINITELY_AMBIGUOUS_CODES = new Set([
  "command_outcome_unknown",
  "network_error",
  "slack_unavailable",
  "invalid_response",
]);

export const AUTHORITATIVE_ABSENCE_CODES = new Set([
  "channel_not_found",
  "channel_is_limited_access",
  "message_not_found",
  "not_in_channel",
  "thread_not_found",
]);

export function announce(message) {
  liveEl.textContent = "";
  window.requestAnimationFrame(() => {
    liveEl.textContent = message;
  });
}

// A retryable rate-limit signal: a real Slack 429 (`ratelimited`) OR the
// server's proactive pacer holding a read back (`slack_paced`) to stay under
// the limit. Both mean "the copy you're seeing may not be fresh yet."
export function isRetryableSlackReadError(error) {
  const code = error?.code;
  return (
    Number(error?.status) === 429 ||
    code === "slack_paced" ||
    code === "ratelimited" ||
    code === "rate_limited"
  );
}

// `stale` — a cached copy is on screen and a quiet retry is scheduled.
// `selfHealing` — no cached copy, but this surface (a timeline view) auto-retries.
// Neither — a one-shot surface (nav list, roster, a failed write) that does NOT
// auto-retry, so we must not promise a retry that will not happen.
export function publicErrorMessage(
  error,
  fallback = "Slack request failed.",
  { stale = false, selfHealing = false } = {},
) {
  const code = error?.code;
  const retrySeconds = Number.isFinite(error?.retryAfterMs)
    ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
    : null;
  // Keep the user informed that a rate limit is in play (so they know the copy
  // may be stale — an explicit ask) while reading as transient, not a failure.
  if (isRetryableSlackReadError(error)) {
    if (stale) {
      return `Rate-limited — showing the cached copy${
        retrySeconds ? `, refreshing in ${retrySeconds}s` : ", refreshing"
      }…`;
    }
    if (selfHealing) {
      return `Rate-limited${retrySeconds ? ` — retrying in ${retrySeconds}s` : " — retrying"}…`;
    }
    return "Slack is rate-limited — try again shortly.";
  }
  const message = error?.message || fallback;
  const explicitCodes = new Set([
    "missing_scope",
    "not_configured",
    "slack_identity_changed",
    "command_outcome_unknown",
  ]);
  const retry = retrySeconds ? ` Retry after ${retrySeconds}s.` : "";
  return `${message}${explicitCodes.has(code) ? ` (${code})` : ""}${retry}`;
}

export function identityKey(status) {
  const workspaceId = typeof status?.workspace?.id === "string"
    ? status.workspace.id.trim()
    : "";
  const viewerId = typeof status?.viewer?.id === "string"
    ? status.viewer.id.trim()
    : "";
  if (!status?.configured || !workspaceId || !viewerId) return null;
  return `${workspaceId}:${viewerId}`;
}

export function browserCacheIdentityKey(status = slackMessagesState.status) {
  const identity = identityKey(status);
  const mediaKey = typeof status?.mediaKey === "string" ? status.mediaKey.trim() : "";
  return identity && mediaKey ? JSON.stringify([identity, mediaKey]) : null;
}
