import { createBus } from "./bus.js";
import { hostName } from "../platform/host-info.js";
import { widgetLabel } from "../../../shared/widget-model.js";
import { processTreeSnapshot } from "../agents/recovery.js";

export function createClock() {
  return { bus: createBus(), host: hostName(), label: widgetLabel(null), ps: processTreeSnapshot };
}
