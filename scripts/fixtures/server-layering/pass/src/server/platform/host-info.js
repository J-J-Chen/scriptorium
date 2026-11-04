import os from "node:os";
import { createBus } from "../core/bus.js";

export function hostName() {
  return os.hostname();
}

export function hostBus() {
  return createBus();
}
