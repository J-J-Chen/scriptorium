import { EventEmitter } from "node:events";
import { createClock } from "./clock.js";

export function createBus() {
  return new EventEmitter();
}

export function busClock() {
  return createClock();
}
