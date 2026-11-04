// Before 4.21 there is no app.js: main.js is the composition root, so it
// imports the routes, and main() may still hold state in a let (S11 sleeps).
import { mountAgentRoutes } from "./agents/routes.js";
import { createClock } from "./core/clock.js";

export function main({ terminals = new Map() } = {}) {
  let served = 0;
  const app = { post: () => (served += 1), get: () => (served += 1) };
  mountAgentRoutes(app, terminals);
  return { app, clock: createClock(), served: () => served };
}
