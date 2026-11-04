// Before 4.19a an imported handler cannot be read here: S8 fails closed.
import { handleSignal } from "./signal-handler.js";

export function mountAgentRoutes(app) {
  app.post("/api/terminals/:id/signal", handleSignal);
}
