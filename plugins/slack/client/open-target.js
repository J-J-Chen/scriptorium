// @ts-check
// plugins/slack/client/open-target.js — the `slack` notification opener's
// halves (notifications/transport.js held two of them for app.js's legacy
// opener until phase 3 increment 3.21): a `#open=slack:<ref>` target's message
// ref, the cancelable `slack:notification-open` event slack-messages.js answers
// by opening Messages on that message, and a toast click's entity (its deepLink
// is such a target).
export function slackRefFromOpenTarget(target) {
  if (!target.startsWith("slack:")) return null;
  const payload = target.slice("slack:".length);
  let ref;
  try {
    ref = JSON.parse(payload);
  } catch {
    // Compatibility with a source/id-only target. Exact targets emitted by the
    // current mapper use JSON so the message timestamp is never ambiguous.
    const separator = payload.indexOf(":");
    ref = {
      conversationId: separator > 0 ? payload.slice(0, separator) : payload,
      threadTs: separator > 0 ? payload.slice(separator + 1) : null,
      ts: null,
    };
  }
  const conversationId =
    typeof ref?.conversationId === "string" ? ref.conversationId.trim() : "";
  const threadTs = typeof ref?.threadTs === "string" && ref.threadTs.trim()
    ? ref.threadTs.trim()
    : null;
  const ts = typeof ref?.ts === "string" && ref.ts.trim() ? ref.ts.trim() : null;
  if (!/^[A-Z0-9]{1,128}$/.test(conversationId)) return null;
  if (threadTs && !/^\d{1,13}\.\d{1,9}$/.test(threadTs)) return null;
  if (ts && !/^\d{1,13}\.\d{1,9}$/.test(ts)) return null;
  return { conversationId, threadTs, ts };
}

export function dispatchSlackNotificationOpen(ref) {
  if (!ref) return false;
  const routeEvent = new CustomEvent("slack:notification-open", {
    cancelable: true,
    detail: { ref },
  });
  return !window.dispatchEvent(routeEvent);
}

export function openSlackNotificationEntity(entity) {
  const match = String(entity?.deepLink || "").match(/^#open=(.+)$/);
  if (!match) return false;
  try {
    return dispatchSlackNotificationOpen(slackRefFromOpenTarget(decodeURIComponent(match[1])));
  } catch {
    return false; // the shared acknowledgement fallback marks it read
  }
}
