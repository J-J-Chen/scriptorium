// @ts-check
// linear-api.js — ONE Linear GraphQL transport for every server-side caller.
// Folds the 9 pasted call sites, 7 duplicated token reads and 6 copies of the
// `Linear returned …` formatter into a single `linearGraphql()`. Reads
// (notifications, inbox, plan, issue detail, the GitHub attachments batch, the
// pasted-key viewer probe) go through the shared resilient fetch
// (`./http-resilient.js`); the two MUTATIONS (`notificationUpdate`,
// `commentCreate`) pass `resilient: false` so a timed-out write is NOT re-issued
// — `fetchResilient`'s retry is for idempotent reads only, and a retried
// `commentCreate` can double-post.
import { fetchResilient, readResilientJson } from "../../../plugin-sdk.js";

export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

// The one place the personal API key is read, from `env` (server.js passes the
// SecretStore's credentialEnv; no process.env default since 2.6a, so this leaf
// stays import-free and a probe passes a fixture). `SLACK_API_KEY`-style legacy
// alias: LINEAR_API_TOKEN stays a fallback for LINEAR_API_KEY.
export function linearToken(env) {
  return env.LINEAR_API_KEY || env.LINEAR_API_TOKEN;
}

// Returns { ok, status, payload, error }. `ok` is HTTP-ok AND no GraphQL errors;
// `error` is the shared `payload.errors[0].message || "Linear returned <status>
// <statusText>"` formatter (empty when ok). `opts.token` is required (server.js's
// wrapper fills the stored key); an empty one short-circuits with
// `{ ok: false, error: "not configured" }` and never fetches. Transport failures
// (timeout / "fetch failed") THROW, exactly as the raw sites did — the callers
// keep their own try/catch (or let it propagate to a route handler that has one).
//
// `fetchImpl` is a DI seam for the raw (resilient:false) path only; the resilient
// path is the shared fetchResilient, which has its own unit probe. `url` (both
// paths; default LINEAR_GRAPHQL_URL) is the endpoint: server.js's wrapper fills
// the loopback-only SCRIPTORIUM_LINEAR_API_URL probe seam when one is set.
export async function linearGraphql(query, variables, opts = {}) {
  const {
    token,
    timeoutMs = 12000,
    retries = 1,
    resilient = true,
    fetchImpl,
    url = LINEAR_GRAPHQL_URL,
  } = opts;
  if (typeof token !== "string") throw new TypeError('linearGraphql: opts.token must be a string ("" when Linear is not configured)');
  if (!token) return { ok: false, status: 0, payload: null, error: "not configured" };
  const init = {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify(variables === undefined ? { query } : { query, variables }),
  };
  let response;
  let payload;
  if (resilient) {
    response = await fetchResilient(url, init, { timeoutMs, retries });
    payload = await readResilientJson(response);
  } else {
    const doFetch = fetchImpl || fetch;
    response = await doFetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    payload = await response.json().catch(() => ({}));
  }
  const status = response.status;
  const ok = response.ok && !payload?.errors?.length;
  const error = ok
    ? ""
    : payload?.errors?.[0]?.message || `Linear returned ${status} ${response.statusText}`.trim();
  return { ok, status, payload, error };
}
