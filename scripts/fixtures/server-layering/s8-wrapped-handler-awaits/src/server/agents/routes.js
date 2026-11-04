import { reply } from "../http/reply.js";
import { hooks } from "./recovery.js";

const syncRoute = (handler) => handler;

export function mountAgentRoutes(app, terminals) {
  app.post("/api/terminals/:id/signal", syncRoute(async (req, res) => {
    const session = terminals.get(req.params.id);
    reply(res, { recorded: await Promise.resolve(hooks.recordAgentResumeHook(session, req.body ?? {})) });
  }));
}
