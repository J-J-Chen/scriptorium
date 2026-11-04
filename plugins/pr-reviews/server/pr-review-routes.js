// @ts-check
// HTTP adapters for the Reviews service (contract: scripts/fixtures/
// pr-reviews-contract.mjs ROUTES/ERROR_CODES). Thin by design: parse, call the
// service, map a PrReviewError to the HTTP kit's envelope (4.5b): {ok: false,
// code, error, ...extra}, its status, kebab code and message as before. No
// route writes to GitHub. GET /api/pr-reviews answers 200 from the cached
// snapshot while the plugin is on; off, the host's 503 stub answers every
// route. The four click routes that launch or type (runs, send, restart,
// resume) are postJson: the 415 json-required, then the click's
// req.userAction (plugin-host.js).
import { PrReviewError } from "./pr-review-service.js";
import { createLogger, HttpError, jsonOnly, route, sendError } from "../../../plugin-sdk.js";

const BODY_LIMIT_BYTES = 32 * 1024;
// The extra fields each error code carries (contract ERROR_EXTRAS).
const ERROR_EXTRAS = { "invalid-settings": ["field"], "concurrency-limit": ["limit"] };
const INTERNAL_MESSAGE = "Unexpected server error.";
const FAILED_MESSAGE = "The review request failed.";
// A route's unexpected (non-PrReviewError) failure.
const log = createLogger("pr-reviews");

// A PrReviewError as the kit's HttpError: its status, code and message (at
// most 1000 characters), and the extra fields its code carries.
function httpErrorOf(error) {
  const message = String(error.message || FAILED_MESSAGE).slice(0, 1000) || FAILED_MESSAGE;
  const extras = {};
  for (const field of ERROR_EXTRAS[error.code] || []) {
    if (error.extra?.[field] !== undefined) extras[field] = error.extra[field];
  }
  return new HttpError(error.status || 500, error.code, message, { extras });
}

function invalidRequest(message) {
  return new PrReviewError(400, "invalid-request", { message });
}

// The global express.json() admits 1 MB; Reviews requests are small.
function bodyOf(req) {
  const declared = Number(req.get?.("content-length"));
  if (Number.isFinite(declared) && declared > BODY_LIMIT_BYTES) throw invalidRequest("The request is too large.");
  const body = req.body;
  if (body === undefined || body === null) return {};
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(body)); } catch { throw invalidRequest(); }
  if (size > BODY_LIMIT_BYTES) throw invalidRequest("The request is too large.");
  return body;
}

// An action as the kit's route() (no-store; a body or {status, body}). Any
// throw that is not a PrReviewError is logged here and answered 500 internal,
// whatever status it carried, as before the kit.
function handle(action) {
  return route(async (req) => {
    try {
      return await action(req);
    } catch (error) {
      if (error instanceof PrReviewError) throw httpErrorOf(error);
      log.error(`[pr-reviews] ${req.method} ${req.path} failed: ${error?.stack || error}`);
      throw new HttpError(500, "internal", INTERNAL_MESSAGE);
    }
  });
}

export function registerPrReviewRoutes(router, { service, bodyErrors }) {
  // A malformed or oversized JSON body is the caller's error, not the server's
  // (the host's body-error mapper; any other error is left to core): 400
  // invalid-request in the envelope, its own text (not the global handler's).
  bodyErrors.register("/api/pr-reviews", (error, req, res) => {
    if (!error || !(error.type === "entity.parse.failed" || error.type === "entity.too.large" || error instanceof SyntaxError)) return;
    const message = error.type === "entity.too.large" ? "The request is too large." : "The request body is not valid JSON.";
    sendError(req, res, new HttpError(400, "invalid-request", message), { log: false });
  });
  // The click's token: a send types on it (each write), a resume checks it as
  // it starts; a launch spawns with the terminal id the click reserves with it
  // (pr-review-service.js startRun).
  const click = (req) => ({ userAction: req.userAction });

  router.get("/api/pr-reviews", handle(() => service.snapshot()));
  router.post("/api/pr-reviews/refresh", handle(() => service.refresh({ force: true })));
  router.patch("/api/pr-reviews/settings", handle((req) => service.updateSettings(bodyOf(req))));
  router.postJson("/api/pr-reviews/runs", handle((req) => service.startRun(bodyOf(req), click(req))));
  router.get("/api/pr-reviews/runs/:id", handle((req) => service.getRun(req.params.id)));
  router.postJson("/api/pr-reviews/runs/:id/send", handle((req) => service.sendRun(req.params.id, bodyOf(req), click(req))));
  router.postJson("/api/pr-reviews/runs/:id/restart", handle((req) => service.restartRun(req.params.id, bodyOf(req), click(req))));
  router.postJson("/api/pr-reviews/runs/:id/resume", handle((req) => service.resumeRun(req.params.id, bodyOf(req), click(req))));
  // Starts a shell and Codex: JSON only, so a cross-site form can never trigger
  // it (a JSON POST always preflights). It types nothing (core arms the Codex
  // resume in the shell's rc), so it takes no token and keeps its own 415 code.
  router.post(
    "/api/pr-reviews/runs/:id/restore",
    jsonOnly({ code: "unsupported-media-type", message: "Send the request as JSON." }),
    handle((req) => service.restoreRun(req.params.id, bodyOf(req))),
  );
  router.post("/api/pr-reviews/runs/:id/close", handle((req) => service.closeRun(req.params.id, bodyOf(req))));
  router.post("/api/pr-reviews/runs/:id/ack", handle((req) => service.ackRun(req.params.id, bodyOf(req))));
  router.post("/api/pr-reviews/skip", handle((req) => service.skip(bodyOf(req))));
  router.post("/api/pr-reviews/ignore", handle((req) => service.ignore(bodyOf(req))));
  router.get("/api/pr-reviews/cleanup-checkouts", handle(() => service.listCleanup()));
  router.post("/api/pr-reviews/cleanup-checkouts", handle((req) => service.runCleanup(bodyOf(req))));
}
