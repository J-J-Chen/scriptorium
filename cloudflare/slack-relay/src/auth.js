// @ts-check
// Request authentication for the relay: Slack's request signature on
// POST /slack/events and the laptop's bearer token on /relay/*.
//
// Pure WebCrypto (crypto.subtle), so the same module runs in workerd and in
// plain Node (scripts/probe-slack-relay-worker.mjs). Never log what passes
// through here: bodies, headers and secrets stay out of every log.

const encoder = new TextEncoder();

// Slack's replay window: a signed request older (or newer) than this is refused.
export const SLACK_TIMESTAMP_TOLERANCE_S = 300;
// A shorter RELAY_TOKEN counts as unset (every request refused): the setup
// script generates 64 hex characters.
export const MIN_RELAY_TOKEN_LENGTH = 32;

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

// Constant-time string equality. Both sides are hashed first, so the compare
// runs over two 32-byte digests and leaks neither content nor length.
export async function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

function toHex(bytes) {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// Slack's v0 signature: 'v0=' + hex(HMAC-SHA256(secret, 'v0:' + ts + ':' + rawBody)),
// computed over the RAW body bytes. `nowMs` is injectable for the probe.
export async function verifySlackSignature({ secret, timestamp, signature, body, nowMs }) {
  if (typeof secret !== "string" || !secret) return false;
  if (typeof signature !== "string" || !signature.startsWith("v0=")) return false;
  if (typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SLACK_TIMESTAMP_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const prefix = encoder.encode(`v0:${timestamp}:`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  return timingSafeEqualStrings(`v0=${toHex(mac)}`, signature);
}

// `Authorization: Bearer <RELAY_TOKEN>` only (the scheme is case-insensitive):
// a token in the URL would land in access logs and shell history, so the query
// string is never consulted.
export async function bearerAuthorized(request, env) {
  const expected = env.RELAY_TOKEN;
  if (typeof expected !== "string" || expected.length < MIN_RELAY_TOKEN_LENGTH) return false;
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer +(\S+)$/i.exec(header);
  if (!match) return false;
  return timingSafeEqualStrings(match[1], expected);
}
