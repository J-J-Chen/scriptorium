import { HttpError, route } from "../../../plugin-sdk.js";
import { createSlackSearchService } from "./slack-search-service.js";
import { SlackSearchError } from "./slack-search-model.js";

// All request bodies and upstream messages stay out of diagnostics. These
// endpoints never enter Messages history/read-sync or notification mutations.
// The routers (3.20b; default `app`; server/index.js passes its feature
// routers, the host's stub while a feature is off): an answer (`/ask`, the only
// route that runs Codex) on `askRouter`, the Ask Slack page's search, status,
// release and history on `searchRouter` (no Codex needed), Messages' "/" search
// on `messagesRouter`. With falsy `dependencies` no service is built (messages
// and askSlack off: every route a stub) and the result is null.
//
// Each route is the HTTP kit's route() (4.5b): no-store on every answer (as
// this module's own wrapper always set), its abort signal fires when the client
// goes and nothing is written after that. A failure answers the envelope
// {ok: false, code, error} with its status, Retry-After + retryAfterMs and the
// failed operation's identityKey kept: a SlackSearchError as itself, anything
// else 500 search_unavailable. Every failure becomes an HttpError here, so the
// kit never logs one (nothing of a body or an upstream message reaches a log).
const UNAVAILABLE = Object.freeze(["search_unavailable", "Search is unavailable. Try again.", 500]);

function slackSearchHttpError(error) {
  const [code, message, status] = error instanceof SlackSearchError
    ? [error.code, error.message, error.status]
    : UNAVAILABLE;
  return new HttpError(status, code, message, {
    retryAfterMs: error instanceof SlackSearchError ? error.retryAfterMs : undefined,
    extras: error instanceof SlackSearchError && error.identityKey ? { identityKey: error.identityKey } : undefined,
  });
}

export function registerSlackSearchRoutes(app, dependencies, { askRouter = app, searchRouter = app, messagesRouter = app } = {}) {
  const service = dependencies ? createSlackSearchService(dependencies) : null;

  const searchRoute = (action) => route(async (req, { signal }) => {
    try {
      return await action(req.body, { signal });
    } catch (error) {
      throw slackSearchHttpError(error);
    }
  }, { log: false });

  searchRouter.get("/api/slack/search/status", searchRoute((_body, options) => service.status(options)));
  searchRouter.post("/api/slack/search", searchRoute((body, options) => service.search(body, options)));
  askRouter.post("/api/slack/ask", searchRoute((body, options) => service.ask(body, options)));
  // The Messages "/" overlay's message search. It lives under Messages' path
  // (its FE client and probes) but shares this service's per-user RTS budget.
  messagesRouter.post("/api/slack/messages/search", searchRoute((body, options) => service.quickSearch(body, options)));
  searchRouter.post("/api/slack/search/release", searchRoute((body, options) => service.release(body, options)));
  searchRouter.get("/api/slack/search/history", searchRoute((_body, options) => service.history(options)));
  searchRouter.post("/api/slack/search/history/open", searchRoute((body, options) => service.openHistory(body, options)));
  searchRouter.post("/api/slack/search/history/remove", searchRoute((body, options) => service.removeHistory(body, options)));
  searchRouter.post("/api/slack/search/history/clear", searchRoute((_body, options) => service.clearHistory(options)));
  return service;
}
