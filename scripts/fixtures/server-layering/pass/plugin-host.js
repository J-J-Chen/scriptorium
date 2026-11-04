import { PLUGINS } from "./plugins/index.js";

export function createPluginHost() {
  return { plugins: PLUGINS };
}
