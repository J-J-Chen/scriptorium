// @ts-check
// Secret redaction (phase 4 increment 4.9): one home for the shapes a secret
// leaves in text, for two kinds of text.
//
// - redactLog(text): the logger's pass over every formatted message and stack
//   (src/server/core/logger.js). Value-shaped secrets only: a token's own shape
//   (xoxp-…, ghp_…, lin_api_…, sk-ant-…, a JWT, a Bearer/Basic value) or a
//   value in a slot that carries one (the x-scriptorium-token header, the
//   scriptorium_token_<port> cookie, a token=/launch=/ticket= query parameter).
//   Ordinary log text is left alone: git SHAs, emails and `name=value` report
//   pairs (the [features] and [secrets] sources lines name keys like
//   appToken= and reviewsCodexBypass=), and the pass stays linear in the
//   text's length (the JWT rule included), so no input bound is needed.
// - redactSecrets(text): window-description-digest.js's pass over transcript
//   text bound for a model: the same rules plus heuristics that would mangle a
//   log line (emails, a secret-word key's `key=value`, `password is …`,
//   `mysql -p…`, 40+ hex runs, high-entropy runs). The email rule is quadratic
//   on a long run with no "@", so callers bound the text first (the digest's
//   bounded()).
// Imports nothing (layering rule S2).

const KEY_BLOCK = [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted key]"];
const URL_CREDENTIAL = [/\b[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/[^\s/:@]*:[^\s/@]+@/g, "[redacted-cred]@"]; // scheme://[user]:pass@
const EMAIL = [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"];

// A secret recognizable by its own shape.
const TOKEN_SHAPES = [
  [/\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "[redacted]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "[redacted]"], // xoxb/xoxp/xoxa/xoxc/xoxd/xoxe…
  [/\bxapp-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\bhooks\.slack\.com\/services\/[A-Za-z0-9/]+/g, "hooks.slack.com/[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
  [/\bnpm_[A-Za-z0-9]{30,}/g, "[redacted]"],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted]"],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, "[redacted]"],
  [/\bGOCSPX-[0-9A-Za-z_-]{10,}/g, "[redacted]"], // a Google OAuth client secret
  [/\b1\/\/0[0-9A-Za-z_-]{20,}/g, "[redacted]"], // a Google refresh token
  [/\b4\/0A[0-9A-Za-z_-]{20,}/g, "[redacted]"], // a Google auth code
  // A JWT. The lookbehind skips an `eyJ` that an earlier `eyJ` in the same
  // dash-joined run already tried (that start covers this one), so a long
  // `eyJ-eyJ-…` run is scanned once instead of once per `eyJ`.
  [/\b(?=eyJ)(?<!\beyJ[A-Za-z0-9_-]*?-)eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[redacted jwt]"],
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "$1 [redacted]"],
];

// A value in a slot that carries a secret, whatever its shape.
const SECRET_SLOTS = [
  // The per-boot API token (api-token.js): its header and its per-port cookie.
  [/\b(x-scriptorium-token["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[redacted]"],
  [/\b(scriptorium_token_\d+=)[^\s;,]+/g, "$1[redacted]"],
  // A URL query parameter that carries a credential: OAuth tokens and codes,
  // Slack's Socket Mode ticket, the `npm run open` launch nonce.
  [/([?&](?:access_token|refresh_token|id_token|token|code|ticket|launch|client_secret|secret|key|password)=)[^&#\s"']+/gi, "$1[redacted]"],
];

// Heuristics for prose and transcripts (redactSecrets only).
const TEXT_HEURISTICS = [
  // A key that is or ENDS in a secret word, assigned: DB_PASSWORD=, MY_SECRET:,
  // "api_key": "…" (the closing quote sits between key and colon), --password=.
  [/\b([A-Za-z0-9_-]*?(?:password|passwd|pwd|passphrase|pass|secret|(?:api|access|secret|private|signing)[_-]?key|auth[_-]?token|token|client[_-]?secret))(["']?\s*[:=]\s*)("[^"]+"|'[^']+'|\S+)/gi, "$1$2[redacted]"],
  [/\b(password|passwd|pwd|passphrase|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token|client[_-]?secret|private[_-]?key)(\s+is\s+)("[^"]+"|'[^']+'|\S+)/gi, "$1$2[redacted]"],
  [/(\bmysql\w*\b[^\n]*?\s-p)\S+/g, "$1[redacted]"], // mysql -pPASS
  [/\b[A-Fa-f0-9]{40,}\b/g, "[hex]"],
];

export const LOG_RES = Object.freeze([KEY_BLOCK, URL_CREDENTIAL, ...TOKEN_SHAPES, ...SECRET_SLOTS]);
export const SECRET_RES = Object.freeze([KEY_BLOCK, URL_CREDENTIAL, EMAIL, ...TOKEN_SHAPES, ...SECRET_SLOTS, ...TEXT_HEURISTICS]);

// High-entropy token: 32+ chars of a token alphabet with no '/' or '.' (paths
// survive), upper+lower+digit AND one unbroken run of 20+ chars (slugs like
// ABC-1234_fix_the_login_redirect_... and UUIDs survive).
const ENTROPY_RE = /(?<![\w./-])[A-Za-z0-9+=_-]{32,}(?![\w./-])/g;
const looksLikeSecret = (t) =>
  /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t) &&
  Math.max(...t.split(/[-_]/).map((x) => x.length)) >= 20;

function applyAll(text, rules) {
  let out = String(text ?? "");
  for (const [re, rep] of rules) out = out.replace(re, rep);
  return out;
}

export function redactLog(text) {
  return applyAll(text, LOG_RES);
}

export function redactSecrets(text) {
  return applyAll(text, SECRET_RES).replace(ENTROPY_RE, (t) => (looksLikeSecret(t) ? "[redacted]" : t));
}
