// core/api.js — the FE's one way to call the server (phase 4 increment 4.5a).
// Imports nothing and touches no DOM at load, so Node probes can import the
// wrappers built on it (slack-messages-api.js).
//
// apiFetch(path, {method, json, body, headers, signal, cache, keepalive,
// expect, fetchImpl}):
//   - Resolves to the parsed body of any 2xx, an `ok:false` body included
//     (the restart route answers its refusals with 200). A 204 with no body
//     resolves to null, except under `expect: "object"`, where anything but a
//     plain object is `invalid_response`. Any other 2xx that is not JSON is
//     `invalid_response`.
//   - Throws ApiError for a status that is not 2xx, a transport failure
//     (status 0, code "network", or "aborted" once `signal` aborted; the
//     message is the transport's own) or an unreadable 2xx.
//   - The request: headers start as {accept: "application/json"}; `method` is
//     set only for a verb other than GET; a non-GET sends `json` (or {} when
//     there is none) as a JSON body, so a side-effect POST is never body-less,
//     unless `body` is given, which goes as is (FormData: fetch sets its
//     boundary). `cache`, `keepalive` and `signal` are passed on only when set.
//   - The global fetch is looked up at each call (probes stub window.fetch after
//     load); `fetchImpl` replaces it.
// ApiError {status, code, message, body, retryAfterMs}: code is body.code, else
// a legacy object error's error.code (the plugin stubs'), else null. The message
// is a string error, else message, error.message, reason, then "Request failed
// (<status>).". retryAfterMs is body.retryAfterMs, else the Retry-After header.
// `body` stays for a wrapper's own extras (field, limit, check, remedy).

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, body = null, retryAfterMs = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value) => (typeof value === "string" && value ? value : null);

function codeOf(body) {
  if (!isPlainObject(body)) return null;
  if (typeof body.code === "string") return body.code;
  return isPlainObject(body.error) && typeof body.error.code === "string" ? body.error.code : null;
}

function messageOf(body, status) {
  const nested = isPlainObject(body) && isPlainObject(body.error) ? body.error : null;
  return (isPlainObject(body) && (text(body.error) || text(body.message) || text(nested?.message) || text(body.reason)))
    || `Request failed (${status}).`;
}

function retryAfterOf(body, response) {
  if (isPlainObject(body) && Number.isFinite(body.retryAfterMs)) return body.retryAfterMs;
  const header = response.headers?.get?.("retry-after");
  const seconds = header == null || header === "" ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function requestInit(verb, { json, body, headers, signal, cache, keepalive }) {
  const init = { headers: { accept: "application/json", ...headers } };
  if (verb !== "GET") init.method = verb;
  if (body !== undefined) init.body = body;
  else if (verb !== "GET" && verb !== "HEAD") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(json ?? {});
  }
  if (signal) init.signal = signal;
  if (cache) init.cache = cache;
  if (keepalive) init.keepalive = true;
  return init;
}

export async function apiFetch(path, options = {}) {
  const { method = "GET", signal, expect, fetchImpl } = options;
  const init = requestInit(String(method).toUpperCase(), options);
  let response;
  try {
    response = await (fetchImpl ?? fetch)(path, init);
  } catch (error) {
    throw new ApiError(error?.message || "Couldn't reach the server.", { code: signal?.aborted ? "aborted" : "network", cause: error });
  }
  let data = null;
  let readable = true;
  try {
    data = await response.json();
  } catch (error) {
    if (signal?.aborted) throw new ApiError(error?.message || "The request was aborted.", { code: "aborted", cause: error });
    readable = false;
  }
  const status = response.status;
  if (!response.ok) {
    const parsed = readable ? data : null;
    throw new ApiError(messageOf(parsed, status), { status, code: codeOf(parsed), body: parsed, retryAfterMs: retryAfterOf(parsed, response) });
  }
  const empty = !readable && status === 204;
  if ((!readable && !empty) || (expect === "object" && !isPlainObject(data))) {
    throw new ApiError("The server returned an unreadable response.", { status, code: "invalid_response" });
  }
  return readable ? data : null;
}
