import { WebSocketServer } from "ws";
import { mountAgentRoutes } from "./agents/routes.js";
import { createClock } from "./core/clock.js";
import { createUpgradeRouter } from "./http/upgrade-router.js";

export function createApp({ terminals = new Map() } = {}) {
  const routes = [];
  const app = {
    post: (path, handler) => routes.push(["post", path, handler]),
    get: (path, handler) => routes.push(["get", path, handler]),
  };
  mountAgentRoutes(app, terminals);
  const feedSockets = new WebSocketServer({ noServer: true });
  const upgrades = createUpgradeRouter({ routes: [{ path: "/api/feed/socket", wss: feedSockets }] });
  return { app, routes, clock: createClock(), listen: (server) => upgrades.listen(server) };
}
