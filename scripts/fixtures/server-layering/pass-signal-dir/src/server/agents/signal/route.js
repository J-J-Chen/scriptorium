import { hooks } from "../recovery.js";

const syncRoute = (handler) => handler;

export function registerSignalRoute(router, { terminals, reply }) {
  router.post("/api/terminals/:id/signal", syncRoute((req, res) => {
    const session = terminals.get(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Terminal not found." });
      return;
    }
    reply(res, { recorded: hooks.recordAgentResumeHook(session, req.body ?? {}) });
  }));
}
