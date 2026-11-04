import { createApp } from "./app.js";

const DEFAULT_PORT = 3000;

export function main({ port = DEFAULT_PORT } = {}) {
  const { app } = createApp();
  return { app, port };
}

main();
