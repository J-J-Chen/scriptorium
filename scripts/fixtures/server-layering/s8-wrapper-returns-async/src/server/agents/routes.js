// A same-file wrapper is read too: what it returns is the handler that runs.
import { reply } from "../http/reply.js";
import { hooks } from "./recovery.js";

const timed = (handler) => async (req, res) => {
  await handler(req, res);
};

export function mountAgentRoutes(app, terminals) {
  app.post("/api/terminals/:id/signal", timed((req, res) => {
    reply(res, { recorded: hooks.recordAgentResumeHook(terminals.get(req.params.id), req.body ?? {}) });
  }));
}
