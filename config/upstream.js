// The upstream guard's pure half (phase 2 increment 2.11): which URL an
// instance may reach, and what each integration's refusal covers. config.js
// binds the rule to this boot's mode (upstreamAllowed); server.js suppresses a
// refused integration's held keys at boot, and scripts/settings.mjs mirrors
// that in its offline preview. Imports nothing.

// An http(s) or ws(s) URL on 127.0.0.1, localhost or [::1] with no userinfo or
// fragment (trimmed). Anything else, unset included, is not.
export function isLoopbackUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
  if (url.username || url.password || url.hash) return false;
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

// The primary reaches anything; a dev instance anything only with its shell's
// SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 (exactly true), else loopback; a probe
// loopback only.
export function upstreamAllowedFor(url, { mode, devAllowUpstream } = {}) {
  if (mode === "primary") return true;
  if (mode === "dev" && devAllowUpstream === true) return true;
  return isLoopbackUrl(url);
}

// Each guarded upstream: the rows holding its URLs (an unset row is the real
// upstream), or the credential that is its URL (the events relay), and the
// credential keys a refusal suppresses. Every credential row is in exactly one
// (probe-config-schema pins it). Its Connect routes refuse on the same URLs.
export const UPSTREAM_GUARDS = Object.freeze([
  { integration: "Slack", what: "Web API", urlRows: ["slack.apiBase"], keys: ["slack.userToken"] },
  { integration: "Slack", what: "Socket Mode", urlRows: ["slack.socket.connectionsOpenUrl"], keys: ["slack.appToken"] },
  { integration: "Slack", what: "events relay", urlSecret: "slack.relayUrl", keys: ["slack.relayUrl", "slack.relayToken"] },
  { integration: "Linear", what: "API", urlRows: ["linear.apiUrl"], keys: ["linear.apiKey"] },
  {
    integration: "Google", what: "Gmail and Calendar",
    urlRows: ["google.gmail.apiBase", "google.gmail.tokenBase", "google.gcal.apiBase"],
    keys: ["google.clientId", "google.clientSecret", "google.refreshToken"],
  },
  { integration: "Anthropic", what: "cost report", urlRows: ["usage.costApiBase"], keys: ["anthropic.adminKey", "anthropic.costWorkspaceId"] },
].map((guard) => Object.freeze({ ...guard, keys: Object.freeze(guard.keys), ...(guard.urlRows ? { urlRows: Object.freeze(guard.urlRows) } : {}) })));

// A guard's URLs: `value(key)` reads a config row, `secret(key)` a credential.
export function guardUrls(guard, { value, secret }) {
  return guard.urlRows ? guard.urlRows.map((key) => value(key)) : [secret(guard.urlSecret)];
}

// The boot step both callers run: for each guard whose URLs are not all
// allowed, the keys it holds (`secret(key)` set) are suppressed with reason
// "upstream-refused". Returns [{integration, what}] for the guards that held
// one (each warns once per integration), in table order.
export function refusedUpstreams({ value, secret, allowed }) {
  const refused = [];
  for (const guard of UPSTREAM_GUARDS) {
    if (guardUrls(guard, { value, secret }).every((url) => allowed(url))) continue;
    const held = guard.keys.filter((key) => secret(key));
    if (held.length) refused.push({ integration: guard.integration, what: guard.what, held });
  }
  return refused;
}
