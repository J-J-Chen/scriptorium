// @ts-check
// plugins/linear/client/open-target.js — the `linear` notification opener's two
// halves (notifications/transport.js held them for app.js's legacy opener until
// phase 3 increment 3.11): a `#open=linear:<id>` target's notification id, and
// the cancelable `linear:notification-open` event linear-inbox.js answers by
// opening the Inbox on that row.
export function linearIdFromOpenTarget(target) {
  const raw = String(target || "");
  const hashed = raw.match(/^#open=(linear:.+)$/);
  const value = hashed ? hashed[1].slice("linear:".length) : raw.startsWith("linear:") ? raw.slice("linear:".length) : "";
  if (!value) return "";
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

export function dispatchLinearNotificationOpen(id) {
  if (!id) return false;
  const routeEvent = new CustomEvent("linear:notification-open", {
    cancelable: true,
    detail: { id },
  });
  return !window.dispatchEvent(routeEvent);
}
