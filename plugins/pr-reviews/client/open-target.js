// @ts-check
// plugins/pr-reviews/client/open-target.js — the `reviews` notification
// opener's halves (app.js held the target parse and notifications/transport.js
// the other two for app.js's legacy opener until phase 3 increment 3.16): a
// `#open=reviews:<runId>` target's run id, a toast entity's run id, and the
// cancelable `reviews:notification-open` event reviews-page.js answers by
// opening that session (accepted by preventDefault, like Slack's and Linear's).
export function reviewsRunIdFromOpenTarget(target) {
  let runId = target.slice("reviews:".length).trim();
  try {
    runId = decodeURIComponent(runId);
  } catch {
    /* already decoded by the hash parse */
  }
  return runId || null;
}

export function reviewsRunIdFromEntity(entity) {
  const raw = typeof entity?.raw?.runId === "string" ? entity.raw.runId : "";
  return raw || String(entity?.id || "").slice("reviews:".length);
}

export function dispatchReviewsNotificationOpen(runId) {
  if (!runId) return false;
  const routeEvent = new CustomEvent("reviews:notification-open", {
    cancelable: true,
    detail: { runId },
  });
  return !window.dispatchEvent(routeEvent);
}
