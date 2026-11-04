import path from "node:path";

export function widgetLabel(widget) {
  return widget?.title || path.basename("untitled");
}
