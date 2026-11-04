// The HTTP kit (phase 4 increment 4.5a): one error envelope for every route.
//
// An error body is `{ok: false, code, error: "<human message>"}`, plus an
// optional `retryAfterMs` (also sent as Retry-After, in whole seconds),
// `details` and a route's own extras. `error` stays a string because every FE
// reader treats body.error as one, and a restart reconnects unreloaded tabs to
// the new server (the cross-version invariant). A route that already answers
// a code keeps it byte for byte (kebab or snake); a code new in Phase 4 is
// snake_case.
//
// - HttpError(status, code, message, {details, retryAfterMs, extras}): a
//   route's deliberate refusal.
// - toEnvelope(error, {unknown}) -> {status, body, retryAfterMs}, for any thrown
//   value:
//   - an HttpError as given;
//   - an error with an integer 4xx/5xx `status` or `statusCode` (body-parser's,
//     and the `Object.assign(new Error(m), {status, code})` producers): that
//     status, its `code` when it reads as one (never ENOENT or ERR_*), and its
//     message, but never a duck-typed error's other fields (a secrets error
//     carries a path). A body-parser error gets fixed text, because its own
//     message quotes the body it could not parse. A 500 is always
//     "Unexpected server error.";
//   - anything else: `unknown` when given, else 500 `internal`.
// - sendError(req, res, error, {logger, unknown, log}): writes that envelope
//   (no-store), logging a 500 that was not an HttpError with its stack. The
//   global error middleware uses it.
// - route(handler, {log, unknown, logger}): an async route.
//   - handler(req, {signal}) returns a body (200) or {status, body}.
//   - The signal aborts when the client goes (req "aborted", or res "close"
//     before the response ended), and nothing is written after that or once
//     res is destroyed.
//   - Responses are no-store.
// - syncRoute(handler, {logger}): the same for a handler that must answer in
//   the tick it runs in (/signal, 4.19). It never awaits; a handler that
//   returns a promise is a 500.
// - jsonOnly({code, message}): 415 unless the body is JSON, default
//   `{ok: false, error: "Send the request as JSON.", code: "json-required"}`,
//   the code core's settings/storage checks and the host's postJson answer; a
//   route with another 415 code passes it (pr-reviews' unsupported-media-type).
//   The plugin host's postJson gate is the same check. Both carry JSON_GATE, so the route table
//   can tell a JSON-gated route.
// - createCommandCache({ttlMs, max}) and commandRoute(handler, {cache, idOf}):
//   the commandId idempotency the tasks route uses. A repeat of an id within
//   the TTL answers the first response (200) without calling the handler. Only
//   a 2xx outcome is kept: a refusal or a throw is re-applied on retry.
//
// Imports core/logger.js only (layering rule S3: npm, http/, core/, shared/);
// nothing runs at load.
import { createLogger, describeError } from "../core/logger.js";

// Symbol.for, so a module that must not import this one (the plugin host)
// can tag its own JSON gate.
export const JSON_GATE = Symbol.for("scriptorium.http.jsonGate");
const CODE_RE = /^[a-z][a-z0-9_-]*$/;
const INTERNAL_MESSAGE = "Unexpected server error.";
// body-parser's error types: fixed text, never its message.
const BODY_ERRORS = Object.freeze({
  "entity.parse.failed": ["invalid_request", "Invalid JSON request body."],
  "entity.too.large": ["request_too_large", "The request body is too large."],
  "entity.verify.failed": ["invalid_request", "The request body was refused."],
  "request.aborted": ["request_aborted", "The request was aborted."],
  "request.size.invalid": ["invalid_request", "The request body did not match its length."],
  "charset.unsupported": ["unsupported_media_type", "The request body's charset is not supported."],
  "encoding.unsupported": ["unsupported_media_type", "The request body's encoding is not supported."],
  "parameters.too.many": ["invalid_request", "The request has too many parameters."],
});
// The code for a status whose error names none (new in Phase 4: snake_case).
const STATUS_CODES = Object.freeze({
  400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed",
  409: "conflict", 410: "gone", 413: "request_too_large", 415: "unsupported_media_type", 422: "unprocessable",
  429: "rate_limited", 500: "internal", 501: "not_implemented", 502: "upstream_error", 503: "unavailable",
  504: "upstream_timeout",
});
// Keys a route's extras never replace.
const RESERVED = new Set(["ok", "code", "error", "details", "retryAfterMs"]);
const defaultLogger = createLogger("http");

export class HttpError extends Error {
  constructor(status, code, message, { details, retryAfterMs, extras, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HttpError";
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
    this.extras = extras;
  }
}

function statusOf(error) {
  const status = error?.status ?? error?.statusCode;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
}

function retryOf(error) {
  const ms = error?.retryAfterMs;
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : null;
}

function envelopeBody(code, message, { details, retryAfterMs, extras } = {}) {
  const body = { ok: false, code, error: message };
  if (details !== undefined) body.details = details;
  if (retryAfterMs) body.retryAfterMs = retryAfterMs;
  if (extras && typeof extras === "object") {
    for (const [key, value] of Object.entries(extras)) if (!RESERVED.has(key) && value !== undefined) body[key] = value;
  }
  return body;
}

function internal(unknown) {
  if (unknown) {
    const status = statusOf(unknown) ?? 500;
    return { status, retryAfterMs: null, body: envelopeBody(unknown.code || "internal", unknown.message || INTERNAL_MESSAGE) };
  }
  return { status: 500, retryAfterMs: null, body: envelopeBody("internal", INTERNAL_MESSAGE) };
}

export function toEnvelope(error, { unknown = null } = {}) {
  const status = statusOf(error);
  if (status === null) return internal(unknown);
  const retryAfterMs = retryOf(error);
  if (error instanceof HttpError) {
    const message = typeof error.message === "string" && error.message ? error.message : INTERNAL_MESSAGE;
    const code = typeof error.code === "string" && error.code ? error.code : STATUS_CODES[status] || "request_failed";
    return { status, retryAfterMs, body: envelopeBody(code, message, { details: error.details, retryAfterMs, extras: error.extras }) };
  }
  const parser = typeof error.type === "string" ? BODY_ERRORS[error.type] : null;
  if (parser) return { status, retryAfterMs: null, body: envelopeBody(parser[0], parser[1]) };
  if (status === 500) return { status, retryAfterMs: null, body: envelopeBody("internal", INTERNAL_MESSAGE) };
  const code = typeof error.code === "string" && CODE_RE.test(error.code)
    ? error.code
    : STATUS_CODES[status] || (status >= 500 ? "internal" : "request_failed");
  const message = typeof error.message === "string" && error.message ? error.message : `Request failed (${status}).`;
  return { status, retryAfterMs, body: envelopeBody(code, message, { retryAfterMs }) };
}

function writeJson(res, status, body) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    res.status(status).json(body);
    return;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function pathOf(req) {
  return req?.path ?? String(req?.url || "").split("?")[0];
}

export function sendError(req, res, error, { logger = defaultLogger, unknown = null, log = true } = {}) {
  const { status, body, retryAfterMs } = toEnvelope(error, { unknown });
  if (log && status === 500 && !(error instanceof HttpError)) {
    logger.error?.(`${req?.method} ${pathOf(req)} failed:`, describeError(error));
  }
  res.setHeader("Cache-Control", "no-store");
  if (retryAfterMs) res.setHeader("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
  writeJson(res, status, body);
}

// A handler's result: {status, body} (pr-reviews' convention) or a plain body.
function resultOf(result) {
  if (result && typeof result === "object" && Number.isInteger(result.status) && Object.hasOwn(result, "body")) {
    return { status: result.status, body: result.body };
  }
  return { status: 200, body: result };
}

export function route(handler, { log = true, unknown = null, logger = defaultLogger } = {}) {
  return async function route(req, res) {
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", abort);
    req.once("aborted", abort);
    res.setHeader("Cache-Control", "no-store");
    const gone = () => controller.signal.aborted || res.destroyed || res.headersSent;
    try {
      const result = await handler(req, { signal: controller.signal });
      if (gone()) return;
      const { status, body } = resultOf(result);
      writeJson(res, status, body);
    } catch (error) {
      if (gone()) return;
      sendError(req, res, error, { logger, unknown, log });
    } finally {
      res.removeListener("close", abort);
      req.removeListener("aborted", abort);
    }
  };
}

export function syncRoute(handler, { logger = defaultLogger } = {}) {
  return function syncRoute(req, res) {
    let result;
    try {
      result = handler(req);
      if (typeof result?.then === "function") {
        // Answered as a 500 below; its own settling is nobody's.
        Promise.resolve(result).catch(() => {});
        throw new TypeError("a syncRoute handler returned a promise");
      }
    } catch (error) {
      if (!res.headersSent) sendError(req, res, error, { logger });
      return;
    }
    if (res.headersSent) return;
    res.setHeader("Cache-Control", "no-store");
    const { status, body } = resultOf(result);
    writeJson(res, status, body);
  };
}

export function isJsonRequest(req) {
  if (typeof req.is === "function") return Boolean(req.is("application/json"));
  return /^application\/json\b/i.test(String(req.headers?.["content-type"] || ""));
}

// Plain node response calls, so it answers the same under express or not.
export function jsonOnly({ code = "json-required", message = "Send the request as JSON." } = {}) {
  const gate = function jsonOnly(req, res, next) {
    if (isJsonRequest(req)) {
      next();
      return;
    }
    res.statusCode = 415;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: message, code }));
  };
  gate[JSON_GATE] = true;
  return gate;
}

// commandId -> {at, response}, pruned once it passes `max`: expired entries
// first, then the oldest. A read past the TTL drops the entry.
export function createCommandCache({ ttlMs = 2 * 60 * 1000, max = 2000, now = Date.now } = {}) {
  const entries = new Map();
  return {
    recall(id) {
      if (!id) return null;
      const hit = entries.get(id);
      if (!hit) return null;
      if (now() - hit.at > ttlMs) {
        entries.delete(id);
        return null;
      }
      return hit.response;
    },
    remember(id, response) {
      if (!id) return;
      entries.set(id, { at: now(), response });
      if (entries.size <= max) return;
      const cutoff = now() - ttlMs;
      for (const [key, value] of entries) if (value.at < cutoff) entries.delete(key);
      while (entries.size > max) entries.delete(entries.keys().next().value);
    },
    get size() {
      return entries.size;
    },
  };
}

const bodyCommandId = (req) => (typeof req.body?.commandId === "string" ? req.body.commandId : null);

export function commandRoute(handler, { cache = createCommandCache(), idOf = bodyCommandId, logger = defaultLogger } = {}) {
  return syncRoute((req) => {
    const id = idOf(req);
    const cached = cache.recall(id);
    if (cached) return cached;
    const result = handler(req);
    const { status, body } = resultOf(result);
    if (status >= 200 && status < 300) cache.remember(id, body);
    return result;
  }, { logger });
}
