// @ts-check
// http-resilient.js — the shared resilient-fetch primitive. `fetchResilient`
// wraps the global `fetch` with a longer timeout + one retry for idempotent
// reads; every JSON caller pairs it with `readResilientJson`, which consumes the
// body and fires the response's private abort disposer. Import-free leaf (only
// globals: fetch, AbortController, timers).
// Moved from server.js in the 2026-09 refactor (refactor-history.md).

// Notification-source reads sometimes stall for a few seconds — wifi drops into
// power-save during the Mac's frequent dark/maintenance wakes — and a plain 8s
// AbortSignal.timeout would flip the connector to `degraded` on that blip alone
// (the 2026-07-06 "notifications keep degrading" diagnosis: every failure was an
// "aborted due to timeout" / "fetch failed", never a refusal or auth error).
// Give each read a slightly longer window and one retry so a momentary stall is
// ridden through instead of surfaced. Idempotent reads only — all callers are
// GETs or read-only queries; the retry simply re-issues the request. Preserves
// the `fetch` contract (returns the Response, or throws the last transport
// error); HTTP 4xx/5xx come back as a response and stay the caller's to handle.
// The returned Response carries a private disposer that must be called after
// body consumption. `fetch` resolves at headers, so clearing the timer there
// would leave a stalled response body unsupervised. All JSON callers below use
// `readResilientJson`; the Slack notification transport's outer disposer is an
// intentional, harmless idempotent backstop.
export async function fetchResilient(input, init = {}, opts = {}) {
  const { timeoutMs = 12000, retries = 1, retryDelayMs = 700 } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const timeoutController = new AbortController();
    let timer = null;
    let dispose = () => {};
    let responseReturned = false;
    const forwardAbort = () => timeoutController.abort(init.signal?.reason);
    try {
      timer = setTimeout(() => {
        const error = new Error("Notification request timed out.");
        error.name = "TimeoutError";
        timeoutController.abort(error);
      }, timeoutMs);
      timer.unref?.();
      if (init.signal?.aborted) forwardAbort();
      else init.signal?.addEventListener("abort", forwardAbort, { once: true });
      const response = await fetch(input, { ...init, signal: timeoutController.signal });
      let disposed = false;
      dispose = () => {
        if (disposed) return;
        disposed = true;
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", forwardAbort);
      };
      // Keep the composed abort live through response-body consumption. `fetch`
      // resolves at headers, while response.json() may still stall indefinitely.
      Object.defineProperty(response, "disposeResilientAbort", {
        configurable: true,
        enumerable: false,
        value: dispose,
      });
      responseReturned = true;
      return response;
    } catch (error) {
      // Only transport-level failures (timeout / "fetch failed") land here — a
      // retry only helps that transient case, so that's all we cover.
      lastErr = error;
      if (attempt < retries && !init.signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      if (init.signal?.aborted) break;
    } finally {
      // A returned response owns this cleanup until its body is consumed. Every
      // thrown/failed attempt releases immediately.
      if (!responseReturned) {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", forwardAbort);
      }
    }
  }
  throw lastErr;
}

export async function readResilientJson(response) {
  try {
    return await response.json().catch(() => ({}));
  } finally {
    response?.disposeResilientAbort?.();
  }
}
