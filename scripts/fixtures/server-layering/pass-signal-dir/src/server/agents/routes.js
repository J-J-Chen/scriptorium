// From 4.19a the /signal route lives under src/server/agents/signal/
// (registerSignalRoute, wrapped in syncRoute): S8 reads that dir whole.
import { reply } from "../http/reply.js";
import { registerSignalRoute } from "./signal/route.js";

export function mountAgentRoutes(app, terminals) {
  registerSignalRoute(app, { terminals, reply });
}
