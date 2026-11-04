// A file under signal/ that does not register the route leaves S8 strict.
import { handleSignal } from "./signal-handler.js";

export function mountAgentRoutes(app) {
  app.post("/api/terminals/:id/signal", handleSignal);
}
