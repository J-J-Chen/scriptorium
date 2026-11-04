import { mountAgentRoutes } from "./agents/routes.js";
import { createClock } from "./core/clock.js";

export function createApp({ terminals = new Map() } = {}) {
  const routes = [];
  let started = false;
  routes.push(() => (started = true));
  const app = {
    post: (path, handler) => routes.push(["post", path, handler]),
    get: (path, handler) => routes.push(["get", path, handler]),
  };
  mountAgentRoutes(app, terminals);
  return { app, routes, clock: createClock() };
}
