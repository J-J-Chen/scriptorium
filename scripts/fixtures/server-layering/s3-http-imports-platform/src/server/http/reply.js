import { createBus } from "../core/bus.js";
import { widgetLabel } from "../../../shared/widget-model.js";
import { hostName } from "../platform/host-info.js";

export const replyHost = hostName;

export function reply(res, body) {
  res.json({ ok: true, label: widgetLabel(body), bus: typeof createBus });
}
