// The name passed is the inner async one, not the top-level function: a name
// bound twice is never resolved.
import { reply } from "../http/reply.js";

function handleSignal(_req, res) {
  res.end();
}

export function mountAgentRoutes(app) {
  const handleSignal = async (req, res) => {
    reply(res, await Promise.resolve(req.body));
  };
  app.post("/api/terminals/:id/signal", handleSignal);
}

export { handleSignal as legacySignal };
