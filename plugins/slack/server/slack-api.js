// Thin Slack Web API client used by the message backend. It deliberately keeps
// reads and mutations separate: a timed-out mutation is ambiguous, so callers
// must never replay it automatically.

export class SlackApiError extends Error {
  constructor(
    message,
    {
      code = null,
      status = null,
      retryAfterMs = null,
      argumentPointers = [],
      method = null,
      cause = null,
    } = {},
  ) {
    super(message);
    this.name = "SlackApiError";
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    // A Web API method name is non-sensitive provenance. Retain only the
    // narrow Slack identifier shape so higher layers can distinguish upload
    // ticket allocation from final sharing without logging request values.
    this.method = typeof method === "string" && /^[a-z][A-Za-z0-9.]{1,127}$/.test(method)
      ? method
      : null;
    // Slack's response_metadata.messages can contain useful schema locations,
    // but it is otherwise upstream diagnostic text. Keep only a tiny,
    // allowlisted set of field pointers so callers can give a useful recovery
    // message without retaining or returning arbitrary Slack response content.
    this.argumentPointers = Array.isArray(argumentPointers)
      ? [...new Set(argumentPointers.filter(isSafeArgumentPointer))].slice(0, 8)
      : [];
    if (cause) this.cause = cause;
  }

  // Transitional aliases. The notification lane historically
  // read `.slackError`/`.slackMethod` off thrown errors; both Slack surfaces now
  // throw SlackApiError, so expose the same names over `.code`/`.method` until
  // every consumer reads the canonical fields — then these getters are removed.
  get slackError() {
    return this.code;
  }

  get slackMethod() {
    return this.method;
  }
}

function retryAfterMs(response) {
  const header = response.headers.get("retry-after");
  if (header == null || header.trim() === "") return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

const SAFE_ARGUMENT_POINTER_RE = /\[json-pointer:(\/[A-Za-z0-9_/-]+)\]/g;

function isSafeArgumentPointer(pointer) {
  return [
    "/channel_id",
    "/thread_ts",
    "/initial_comment",
    "/filename",
    "/length",
    "/files",
  ].includes(pointer) || /^\/files\/\d+(?:\/(?:id|title))?$/.test(pointer);
}

function slackArgumentPointers(payload) {
  const messages = payload?.response_metadata?.messages;
  if (!Array.isArray(messages)) return [];
  const pointers = [];
  const seen = new Set();
  for (const message of messages) {
    if (typeof message !== "string" || message.length > 4_096) continue;
    for (const match of message.matchAll(SAFE_ARGUMENT_POINTER_RE)) {
      const pointer = match[1];
      if (!isSafeArgumentPointer(pointer) || seen.has(pointer)) continue;
      seen.add(pointer);
      pointers.push(pointer);
      if (pointers.length >= 8) return pointers;
    }
  }
  return pointers;
}

function endpointUrl(baseUrl, method, params) {
  const url = new URL(`/api/${method}`, baseUrl);
  for (const [key, value] of Object.entries(params || {})) {
    if (value != null) url.searchParams.set(key, String(value));
  }
  return url;
}

function formBody(params) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value == null) continue;
    // Slack's canonical form transport JSON-encodes structured arguments.
    // This is load-bearing for files.completeUploadExternal: String(files)
    // becomes "[object Object]", which Slack rejects as invalid arguments.
    const serialized = ["string", "number", "boolean"].includes(typeof value)
      ? String(value)
      : JSON.stringify(value);
    if (serialized != null) form.set(key, serialized);
  }
  return form.toString();
}

const DEFAULT_RAW_MAX_REDIRECTS = 3;
const MAX_RAW_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_EXTERNAL_UPLOAD_TIMEOUT_MS = 120_000;

function rawConditionalEntityTag(value) {
  if (typeof value !== "string" || value.length > 1_024) return null;
  const tag = value.trim();
  return /^(?:\*|(?:W\/)?"[!#-~]*")$/.test(tag) ? tag : null;
}

function rawRedirectLimit(value) {
  if (value == null) return DEFAULT_RAW_MAX_REDIRECTS;
  if (!Number.isInteger(value) || value < 0) {
    throw new SlackApiError("Provide a valid Slack file redirect limit.", {
      code: "invalid_file_redirect_limit",
      status: 500,
    });
  }
  return Math.min(value, MAX_RAW_REDIRECTS);
}

async function allowedRawUrl(value, isAllowedUrl) {
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch (error) {
    throw new SlackApiError("Slack returned an invalid file URL.", {
      code: "invalid_file_url",
      status: 502,
      cause: error,
    });
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    typeof isAllowedUrl !== "function"
  ) {
    throw new SlackApiError("Slack returned an unsafe file URL.", {
      code: "unsafe_file_url",
      status: 502,
    });
  }
  let allowed = false;
  try {
    allowed = (await isAllowedUrl(url)) === true;
  } catch (error) {
    throw new SlackApiError("Slack file URL validation failed.", {
      code: "unsafe_file_url",
      status: 502,
      cause: error,
    });
  }
  if (!allowed) {
    throw new SlackApiError("Slack returned an unsafe file URL.", {
      code: "unsafe_file_url",
      status: 502,
    });
  }
  return url;
}

async function discardResponse(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The response is already unusable to the caller. Cancellation is only a
    // connection-reuse cleanup and must not replace the useful transport error.
  }
}

// AbortSignal.any() is newer than the project's Node >=20 floor. Keep every
// transport path compatible with every supported Node 20 release while still
// stopping promptly for either the caller lifecycle or one OVERALL operation
// deadline. In particular, a retried GET must not receive a fresh timeout and
// turn the nominal 12s request bound into ~24s.
function boundedRequestAbort(timeoutMs, callerSignal, timeoutMessage = "Slack request timed out.") {
  const controller = new AbortController();
  const timeoutError = new Error(timeoutMessage);
  timeoutError.name = "TimeoutError";
  let disposed = false;
  let timer = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", forwardCallerAbort);
  };
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
    dispose();
  };
  const forwardCallerAbort = () => abort(callerSignal?.reason);
  timer = setTimeout(() => abort(timeoutError), timeoutMs);
  timer.unref?.();
  if (callerSignal?.aborted) {
    forwardCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", forwardCallerAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose,
  };
}

// `fetchImpl` is injectable (direct module probes, and the server passes the
// resilient fetch with retries:0 so the loop below is the ONLY retry layer). A
// GET retry covers a transport failure only; Slack returns semantic errors in a
// 200 body, and all HTTP responses are surfaced to the caller without replaying.
export function createSlackApiClient({ baseUrl = "https://slack.com", fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
  async function request(
    method,
    token,
    {
      requestMethod = "GET",
      params,
      body,
      bodyEncoding = "json",
      retries = 0,
      okFalseAsPayload = false,
      includeOauthScopes = false,
      requestTimeoutMs = timeoutMs,
      signal,
    } = {},
  ) {
    const url = endpointUrl(baseUrl, method, requestMethod === "GET" ? params : null);
    const formEncoded = requestMethod === "POST" && bodyEncoding === "form";
    let transportError = null;
    const requestAbort = boundedRequestAbort(requestTimeoutMs, signal);
    let response = null;

    try {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        response = null;
        try {
          response = await fetchImpl(url, {
            method: requestMethod,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(requestMethod === "POST"
                ? {
                    "Content-Type": formEncoded
                      ? "application/x-www-form-urlencoded; charset=utf-8"
                      : "application/json; charset=utf-8",
                  }
                : {}),
            },
            ...(requestMethod === "POST"
              ? { body: formEncoded ? formBody(body) : JSON.stringify(body || {}) }
              : {}),
            signal: requestAbort.signal,
          });
        } catch (error) {
          transportError = error;
          // A quick connection reset can use the remaining operation budget for
          // one safe GET retry. A caller abort or expired deadline cannot.
          if (attempt < retries && !requestAbort.signal.aborted) continue;
          throw new SlackApiError("Unable to reach Slack.", { cause: error, method });
        }

        let payload;
        try {
          payload = await response.json();
        } catch (error) {
          throw new SlackApiError("Slack returned an invalid response.", {
            status: response.status,
            retryAfterMs: retryAfterMs(response),
            method,
            cause: error,
          });
        }

        if (!response.ok) {
          throw new SlackApiError(`Slack returned HTTP ${response.status}.`, {
            code: payload?.error || null,
            status: response.status,
            retryAfterMs: retryAfterMs(response),
            argumentPointers: slackArgumentPointers(payload),
            method,
          });
        }
        if (!payload?.ok) {
          // The notification lane branches on an `ok:false` 200 body itself
          // (e.g. `if (!resp.ok)` in slackListConversations) and needs the body,
          // not a throw. `okFalseAsPayload` returns it; the transport envelope
          // then decorates it. A non-2xx / transport failure still threw above.
          if (okFalseAsPayload) {
            return includeOauthScopes
              ? { payload, oauthScopesHeader: response.headers.get("x-oauth-scopes") }
              : payload;
          }
          throw new SlackApiError("Slack rejected the request.", {
            code: payload?.error || null,
            status: response.status,
            retryAfterMs: retryAfterMs(response),
            argumentPointers: slackArgumentPointers(payload),
            method,
          });
        }
        return includeOauthScopes
          ? {
              payload,
              // Select only Slack's documented scope signal. Callers never receive
              // the Response or its raw header collection, which could grow to
              // include unrelated upstream metadata in a future fetch change.
              oauthScopesHeader: response.headers.get("x-oauth-scopes"),
            }
          : payload;
      }

      // The loop either returns or throws. Keep a defensive throw so a future
      // change cannot accidentally turn an exhausted request into `undefined`.
      throw new SlackApiError("Unable to reach Slack.", { cause: transportError, method });
    } finally {
      // fetchImpl may be the resilient fetch, which keeps its own timeout timer
      // armed until the body is consumed and disposed. The body is fully read
      // above before any return/throw, so release it here (a no-op for a plain
      // fetch or a null response). getRaw/uploadExternal do not use request().
      response?.disposeResilientAbort?.();
      requestAbort.dispose();
    }
  }

  return {
    // Read-only GET. `retries` is the ONE retry layer (fetchImpl is passed the
    // resilient fetch with retries:0 by the server) — an interactive read
    // defaults to one transport retry, while the notification lane passes
    // retries:0 because its refresh/target schedulers already own safe retries
    // and a second attempt could make one method occupy its lane for ~25s.
    // `okFalseAsPayload` returns an `ok:false` 200 body instead of throwing.
    get(
      method,
      token,
      params = {},
      { signal, timeoutMs: requestTimeoutMs, retries = 1, okFalseAsPayload = false } = {},
    ) {
      return request(method, token, {
        requestMethod: "GET",
        params,
        retries,
        okFalseAsPayload,
        signal,
        ...(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
          ? { requestTimeoutMs }
          : {}),
      });
    },
    // auth.test is also the cheapest place to observe the scopes Slack says the
    // current token has. Keep this read-only and return only the one selected
    // header alongside the already-validated JSON payload.
    getAuthTest(token, { signal, timeoutMs: requestTimeoutMs } = {}) {
      return request("auth.test", token, {
        requestMethod: "GET",
        params: {},
        retries: 1,
        includeOauthScopes: true,
        signal,
        ...(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
          ? { requestTimeoutMs }
          : {}),
      });
    },
    // No automatic retry: a message/reaction/file mutation could have reached Slack before a
    // network failure is observed locally. Higher layers use command IDs to
    // dedupe known completed commands and otherwise require a refresh.
    post(method, token, body = {}, { timeoutMs: requestTimeoutMs, signal } = {}) {
      return request(method, token, {
        requestMethod: "POST",
        body,
        retries: 0,
        signal,
        ...(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
          ? { requestTimeoutMs }
          : {}),
      });
    },
    // A few Slack mutations use the canonical form wire contract. Structured
    // values are JSON-encoded into their individual form fields above.
    postForm(method, token, body = {}, { timeoutMs: requestTimeoutMs, signal } = {}) {
      return request(method, token, {
        requestMethod: "POST",
        body,
        bodyEncoding: "form",
        retries: 0,
        signal,
        ...(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
          ? { requestTimeoutMs }
          : {}),
      });
    },
    // The external upload URL is a short-lived bearer capability of its own.
    // Send only the selected bytes: never attach the Slack OAuth token, never
    // follow a redirect, and validate the destination through the same
    // Slack-owned-host wall used by private previews.
    async uploadExternal(
      url,
      bytes,
      {
        isAllowedUrl,
        signal,
        timeoutMs: uploadTimeoutMs = DEFAULT_EXTERNAL_UPLOAD_TIMEOUT_MS,
      } = {},
    ) {
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        throw new SlackApiError("Provide non-empty Slack file bytes.", {
          code: "invalid_file_bytes",
          status: 500,
        });
      }
      const target = await allowedRawUrl(url, isAllowedUrl);
      const requestAbort = boundedRequestAbort(
        uploadTimeoutMs,
        signal,
        "Slack file upload timed out.",
      );
      try {
        let response;
        try {
          response = await fetchImpl(target, {
            method: "POST",
            headers: {
              "Content-Length": String(bytes.length),
              "Content-Type": "application/octet-stream",
            },
            body: bytes,
            redirect: "manual",
            signal: requestAbort.signal,
          });
        } catch (error) {
          throw new SlackApiError("Unable to upload the Slack file.", { cause: error });
        }

        if (REDIRECT_STATUSES.has(response.status)) {
          await discardResponse(response);
          throw new SlackApiError("Slack returned an unsafe file upload redirect.", {
            code: "unsafe_file_redirect",
            status: 502,
          });
        }
        if (response.status !== 200) {
          const status = response.status;
          const retryAfter = retryAfterMs(response);
          await discardResponse(response);
          throw new SlackApiError(`Slack file upload returned HTTP ${status}.`, {
            status,
            retryAfterMs: retryAfter,
          });
        }
        await discardResponse(response);
        return { ok: true };
      } finally {
        requestAbort.dispose();
      }
    },
    // Private Slack file and thumbnail URLs are ordinary byte responses, not
    // Web API JSON. Follow redirects manually so the bearer token is attached
    // only after every destination has passed the caller's Slack-host wall.
    async getRaw(url, token, { isAllowedUrl, signal, maxRedirects, ifNoneMatch } = {}) {
      const redirectLimit = rawRedirectLimit(maxRedirects);
      const conditionalEntityTag = rawConditionalEntityTag(ifNoneMatch);
      const requestAbort = boundedRequestAbort(
        timeoutMs,
        signal,
        "Slack file request timed out.",
      );
      let responseReturned = false;
      try {
        let target = await allowedRawUrl(url, isAllowedUrl);

        for (let redirects = 0; ; redirects += 1) {
          let response;
          try {
            response = await fetchImpl(target, {
              method: "GET",
              headers: {
                Authorization: `Bearer ${token}`,
                ...(conditionalEntityTag
                  ? { "If-None-Match": conditionalEntityTag }
                  : {}),
              },
              redirect: "manual",
              signal: requestAbort.signal,
            });
          } catch (error) {
            throw new SlackApiError("Unable to retrieve the Slack file.", { cause: error });
          }

          if (REDIRECT_STATUSES.has(response.status)) {
            const location = response.headers.get("location");
            await discardResponse(response);
            if (!location) {
              throw new SlackApiError("Slack returned an invalid file redirect.", {
                code: "invalid_file_redirect",
                status: 502,
              });
            }
            if (redirects >= redirectLimit) {
              throw new SlackApiError("Slack returned too many file redirects.", {
                code: "too_many_file_redirects",
                status: 502,
              });
            }
            let redirected;
            try {
              redirected = new URL(location, target);
            } catch (error) {
              throw new SlackApiError("Slack returned an invalid file redirect.", {
                code: "invalid_file_redirect",
                status: 502,
                cause: error,
              });
            }
            // Validate before the next fetch call constructs an Authorization
            // header. This is the token-exfiltration boundary for redirects.
            target = await allowedRawUrl(redirected, isAllowedUrl);
            continue;
          }

          if (response.status === 304 && !conditionalEntityTag) {
            await discardResponse(response);
            throw new SlackApiError(
              "Slack file request returned an unexpected not-modified response.",
              {
                code: "unexpected_file_not_modified",
                status: 502,
              },
            );
          }
          if (response.status !== 304 && !response.ok) {
            const status = response.status;
            const retryAfter = retryAfterMs(response);
            await discardResponse(response);
            throw new SlackApiError(`Slack file request returned HTTP ${status}.`, {
              status,
              retryAfterMs: retryAfter,
            });
          }
          // Keep the signal alive for the response body. Fetch resolves when
          // headers arrive, but the caller still needs disconnect/timeout
          // aborts while it consumes the private byte stream.
          if (response.status === 304) requestAbort.dispose();
          responseReturned = true;
          return response;
        }
      } finally {
        if (!responseReturned) requestAbort.dispose();
      }
    },
  };
}
