import os from "node:os";
import { createBus } from "../core/bus.js";
import { reply } from "../http/reply.js";

export const hostReply = reply;

export function hostName() {
  return os.hostname();
}

export function hostBus() {
  return createBus();
}
