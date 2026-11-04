import { createApp } from "./app.js";
import { mountAgentRoutes } from "./agents/routes.js";

const DEFAULT_PORT = 3000;

export function main({ port = DEFAULT_PORT } = {}) {
  const { app } = createApp();
  mountAgentRoutes(app, new Map());
  return { app, port };
}
