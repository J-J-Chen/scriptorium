import { mountAgentRoutes } from "./agents/routes.js";

export const strayMount = (app) => mountAgentRoutes(app, new Map());
