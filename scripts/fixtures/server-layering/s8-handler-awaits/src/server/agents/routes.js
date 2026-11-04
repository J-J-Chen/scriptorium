import { reply } from "../http/reply.js";
import { hooks } from "./recovery.js";

export function mountAgentRoutes(app, terminals) {
  app.post("/api/terminals/:id/signal", async (req, res) => {
    const session = terminals.get(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Terminal not found." });
      return;
    }
    const recorded = await Promise.resolve(hooks.recordAgentResumeHook(session, req.body ?? {}));
    reply(res, { recorded });
  });
  // Only the /signal handler is held to S8: another route may await.
  app.get("/api/agents/list", async (_req, res) => {
    res.json(await Promise.resolve([...terminals.keys()]));
  });
}
