import { createBus } from "../core/bus.js";
import { widgetLabel } from "../../../shared/widget-model.js";

export function reply(res, body) {
  res.json({ ok: true, label: widgetLabel(body), bus: typeof createBus });
}
