// Shared, PROACTIVE Slack Web API pacer — the one choke point both Slack API
// surfaces (the notification widget and the message browser) acquire through
// before a paced Web API call, so they stop starving each other of the same
// per-(credential, method) Slack rate bucket.
//
// Bucket keys MUST be `${credentialFingerprint}:${method}` (createSlackTransport
// keys them so; the reactive cooldown map uses the same key). A bucket's method
// therefore never changes across its lifetime.
//
// Four outbound calls are deliberate exceptions (see createSlackTransport):
//   * auth.test (Messages status / Connect) — PACED as interactive, but it is in
//     Slack's own special tier so the slot is effectively free;
//   * getRaw (private file/thumbnail bytes from files.slack.com) — NOT a Web API
//     method, so unpaced;
//   * uploadExternal (a PUT to a one-use capability URL, no xoxp token) — NOT a
//     Web API method, so unpaced;
//   * apps.connections.open (Socket Mode URL) — uses the `xapp-` app token, a
//     different credential that never shares the xoxp bucket, so unpaced.
//
// Why this exists (the 2026-08 "threads keep hitting a rate limit" incident):
// the app had TWO clients sharing one Slack bucket with no coordination — the
// notification pipeline (`slackApiGet`) self-throttled via a REACTIVE per-method
// cooldown that fired only AFTER a 429, while interactive thread/channel opens
// (and the wake manager, and Messages-nav thread seeding) went through a wholly
// separate client that never consulted or registered that cooldown and never
// retried a 429 — it threw the raw "Retry after 10s" straight to the user. On
// top of that, background sweeps could burst ~60 conversations.replies at once
// against a ~50/min Tier-3 budget. The fix is to PACE proactively (a token
// bucket per (credential, method)) rather than react, and to give INTERACTIVE
// reads priority so a user's open jumps ahead of background probes instead of
// waiting behind dozens of them.
//
// This is a rate limiter, not a concurrency semaphore: acquire() consumes one
// token (refilled over time) and there is nothing to release. Three priority
// lanes: "interactive" (user gestures) drains before "realtime" (Socket event
// proofs), which drains before "background" (sweep, wake, nav seeding). A real
// 429's Retry-After is fed back via penalize() so all surfaces back off in
// lockstep — the interactive path honors it through the
// bucket's penalty window even though it never touches the legacy cooldown map.
//
// Sizing: BURST must cover a single notification read's whole fan-out, or one
// legitimate read gets serialized into tens of seconds. The read (server.js
// readSlackNotificationsForIdentity) scans up to SLACK_NOTIF_SCAN_CAP=80
// `conversations.info` and enriches up to SLACK_NOTIF_ENRICH_CAP=25
// `conversations.history` (+ `conversations.replies` for threads) — ALL at
// `background` priority through these per-method buckets. The original burst of
// 5-8 was FAR below that fan-out, so after the burst every extra call waited a
// full refill interval: 25 histories at 40/min (1.5s each) = ~30s per read,
// which exceeds the FE's request timeout — the read times out and no cards ever
// render (the 2026-08-07 "Slack notifications broken, refresh doesn't help"
// incident, made acute by a network dropping Socket Mode so REST catch-up ran the
// full read every 10s). The probes run the pacer in `fast` pass-through mode, so
// the real math never met the real fan-out and it slipped through.
//
// So the token bucket now does what its shape intends: BURST = one read's
// fan-out (a single read bursts through, network-bound ~5s) while ratePerMin
// throttles the SUSTAINED cadence (back-to-back reads still pace out) and
// interactive still PREEMPTS background. The signed-in `xoxp` token is exempt
// from the May-2025 Tier-3 marketplace throttle, so these higher ceilings do not
// 429 in practice; a real 429 still feeds back through penalize() to back both
// surfaces off in lockstep.

// method -> { ratePerMin, burst }. Only the methods that matter (the Tier-3
// reads the incident was about) are pinned; everything else uses the fallback.
// Burst is sized to one notification read's fan-out (SCAN_CAP / ENRICH_CAP).
const DEFAULT_METHOD_LIMITS = {
  "conversations.replies": { ratePerMin: 90, burst: 30 },
  "conversations.history": { ratePerMin: 90, burst: 30 },
  "conversations.info": { ratePerMin: 120, burst: 80 },
  "users.conversations": { ratePerMin: 60, burst: 10 },
};

// Tier-4 methods (users.info), cheap reads, and low-volume writes. Generous so
// user-driven writes (postMessage/reactions/mark) never feel paced.
const DEFAULT_FALLBACK = { ratePerMin: 90, burst: 10 };

const LANE_INTERACTIVE = 0;
const LANE_REALTIME = 1;
const LANE_BACKGROUND = 2;

function laneFor(priority) {
  if (priority === "background") return LANE_BACKGROUND;
  if (priority === "realtime") return LANE_REALTIME;
  return LANE_INTERACTIVE;
}

// A soft, PACED rate-limit signal (distinct from a real Slack 429): raised when
// an interactive acquire cannot be served before its bounded wait elapses. It
// reuses the same retryable/retryAfterMs plumbing as a real 429 so the caller's
// cache-first fallback + quiet retry kick in — the user keeps seeing their
// cached copy and is told it may not be fresh, exactly as requested.
export class SlackPacedError extends Error {
  constructor(retryAfterMs) {
    super("Slack request paced to stay under the rate limit; showing cached copy.");
    this.name = "SlackPacedError";
    this.code = "slack_paced";
    this.slackError = "ratelimited";
    this.status = 429;
    this.retryAfterMs = Math.max(1, Math.round(retryAfterMs) || 1);
    this.paced = true;
  }
}

export function createSlackRatePacer({
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
  methodLimits = DEFAULT_METHOD_LIMITS,
  fallback = DEFAULT_FALLBACK,
  // Probe/mock mode (a mock Slack base is configured): behave as a transparent
  // pass-through so the offline probe suites are not slowed by real pacing. The
  // dedicated unit probe exercises the real math with an injected clock instead.
  fast = false,
  // Interactive reads wait at most this long for a token before failing over to
  // the caller's cached copy. Cache-first rendering means the user already sees
  // content; this only bounds a cold open that lands during a real 429 penalty.
  interactiveTimeoutMs = 3500,
  // Background work is correctness maintenance, not an unbounded durable job.
  // If a sweep cannot enter its Slack method bucket promptly, let its existing
  // recovery loop retry later instead of retaining a stale waiter that competes
  // with the next sweep (and can outlive the browser request that triggered it).
  backgroundTimeoutMs = 12_000,
  maxKeys = 256,
  // Hard backpressure: never let one bucket's waiter queue grow without bound.
  // With the server's cooldown fast-fail a penalty no longer piles waiters up,
  // so this only trips under pathological non-penalty overload — the excess
  // acquire fails fast (retryable) rather than growing memory forever.
  maxWaiters = 256,
} = {}) {
  const buckets = new Map();

  function limitFor(method) {
    const raw = (method && methodLimits[method]) || fallback;
    const ratePerMin = Math.max(1, Number(raw.ratePerMin) || fallback.ratePerMin);
    const burst = Math.max(1, Number(raw.burst) || fallback.burst);
    return { intervalMs: 60000 / ratePerMin, burst };
  }

  function touchLru(key) {
    // Re-insert so iteration order is least-recently-used first for the cap below.
    const bucket = buckets.get(key);
    buckets.delete(key);
    buckets.set(key, bucket);
    while (buckets.size > maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === key) break;
      const oldest = buckets.get(oldestKey);
      if (oldest?.lanes.some((lane) => lane.length)) break; // never evict a bucket with waiters
      if (oldest?.timer != null) clearTimer(oldest.timer);
      buckets.delete(oldestKey);
    }
  }

  function bucketFor(key, method) {
    let bucket = buckets.get(key);
    if (!bucket) {
      const { burst } = limitFor(method);
      bucket = {
        method,
        tokens: burst,
        lastRefill: now(),
        penaltyUntil: 0,
        lanes: [[], [], []],
        timer: null,
      };
      buckets.set(key, bucket);
    }
    // Every caller keys the bucket `${credentialFingerprint}:${method}`, so a
    // bucket's method never changes across its lifetime — there is no fallback
    // name to adopt later.
    touchLru(key);
    return bucket;
  }

  function refill(bucket) {
    const { intervalMs, burst } = limitFor(bucket.method);
    const at = now();
    const elapsed = at - bucket.lastRefill;
    if (elapsed <= 0) return;
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed / intervalMs);
    bucket.lastRefill = at;
  }

  // Time (ms) until the bucket can serve one token: the later of the penalty
  // window clearing and one full token refilling.
  function msUntilServable(bucket) {
    const { intervalMs } = limitFor(bucket.method);
    const at = now();
    const penaltyWait = Math.max(0, bucket.penaltyUntil - at);
    const tokenWait = bucket.tokens >= 1 ? 0 : Math.ceil((1 - bucket.tokens) * intervalMs);
    return Math.max(penaltyWait, tokenWait);
  }

  function nextWaiter(bucket) {
    for (const lane of bucket.lanes) {
      if (lane.length) return lane;
    }
    return null;
  }

  function disposeWaiter(waiter) {
    if (waiter.timeoutHandle != null) clearTimer(waiter.timeoutHandle);
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
  }

  function expireWaiters(bucket) {
    const at = now();
    // Sleep can make the token-pump timer and waiter deadlines overdue together.
    // The earlier token timer (or a new caller) may run first after wake. Check
    // wall-clock expiry before granting tokens or applying queue backpressure;
    // clearing a waiter's overdue timeout must never revive expired work.
    for (const lane of bucket.lanes) {
      for (let index = lane.length - 1; index >= 0; index -= 1) {
        const waiter = lane[index];
        if (!waiter.signal?.aborted && (waiter.expiresAt == null || at < waiter.expiresAt)) continue;
        lane.splice(index, 1);
        disposeWaiter(waiter);
        waiter.reject(waiter.signal?.aborted
          ? slackPacerAbortError(waiter.signal.reason)
          : new SlackPacedError(msUntilServable(bucket) || waiter.retryAfterMs));
      }
    }
    if (!nextWaiter(bucket) && bucket.timer != null) {
      clearTimer(bucket.timer);
      bucket.timer = null;
    }
  }

  function schedule(bucket, key) {
    if (bucket.timer != null) {
      clearTimer(bucket.timer);
      bucket.timer = null;
    }
    if (!nextWaiter(bucket)) return;
    const wait = Math.max(1, msUntilServable(bucket));
    bucket.timer = setTimer(() => {
      bucket.timer = null;
      pump(bucket, key);
    }, wait);
  }

  function pump(bucket, key) {
    refill(bucket);
    expireWaiters(bucket);
    while (nextWaiter(bucket)) {
      if (msUntilServable(bucket) > 0) break;
      const lane = nextWaiter(bucket);
      const waiter = lane.shift();
      disposeWaiter(waiter);
      bucket.tokens -= 1;
      waiter.resolve();
    }
    if (nextWaiter(bucket)) schedule(bucket, key);
    else touchLru(key);
  }

  function acquire(key, method, { priority = "interactive", timeoutMs, signal } = {}) {
    if (fast || !key) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(slackPacerAbortError(signal.reason));
    const bucket = bucketFor(key, method);
    refill(bucket);
    expireWaiters(bucket);
    const lane = laneFor(priority);
    // Fast path: nothing queued and a token is available right now.
    if (!nextWaiter(bucket) && msUntilServable(bucket) === 0) {
      bucket.tokens -= 1;
      return Promise.resolve();
    }
    // Backpressure: refuse to grow the queue past the cap.
    if (
      bucket.lanes[LANE_INTERACTIVE].length +
        bucket.lanes[LANE_REALTIME].length +
        bucket.lanes[LANE_BACKGROUND].length >=
      maxWaiters
    ) {
      return Promise.reject(new SlackPacedError(msUntilServable(bucket)));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timeoutHandle: null,
        expiresAt: null,
        retryAfterMs: 0,
        signal,
        onAbort: null,
      };
      bucket.lanes[lane].push(waiter);
      const bound =
        lane !== LANE_BACKGROUND
          ? Number.isFinite(timeoutMs) && timeoutMs >= 0
            ? timeoutMs
            : interactiveTimeoutMs
          : Number.isFinite(timeoutMs) && timeoutMs >= 0
            ? timeoutMs
            : Number.isFinite(backgroundTimeoutMs) && backgroundTimeoutMs >= 0
              ? backgroundTimeoutMs
              : null;
      const removeWaiter = () => {
        const idx = bucket.lanes[lane].indexOf(waiter);
        if (idx >= 0) bucket.lanes[lane].splice(idx, 1);
        disposeWaiter(waiter);
        schedule(bucket, key);
        return idx >= 0;
      };
      if (bound != null) {
        waiter.expiresAt = now() + bound;
        waiter.retryAfterMs = Math.max(bound, msUntilServable(bucket));
        waiter.timeoutHandle = setTimer(() => {
          if (!removeWaiter()) return;
          reject(new SlackPacedError(msUntilServable(bucket) || waiter.retryAfterMs));
        }, bound);
      }
      if (signal) {
        waiter.onAbort = () => {
          if (!removeWaiter()) return;
          reject(slackPacerAbortError(signal.reason));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      pump(bucket, key);
    });
  }

  // Fold a Slack Retry-After (from a real 429) into the bucket so every later
  // acquire on this (credential, method) — on EITHER surface — waits it out.
  // The bucket usually already exists (penalize follows a 429 on a prior
  // acquire); create it if not so a penalty is never silently dropped.
  function penalize(key, retryAfterMs, method = null) {
    if (fast || !key) return 0;
    const wait = Number(retryAfterMs);
    if (!Number.isFinite(wait) || wait <= 0) return 0;
    const bucket = bucketFor(key, method);
    bucket.penaltyUntil = Math.max(bucket.penaltyUntil, now() + wait);
    // Drain the bucket AND freeze accrual until the penalty lifts (lastRefill is
    // pushed to penaltyUntil), so the instant Slack's Retry-After window ends we
    // resume with a SINGLE paced call — never a pre-earned burst that would
    // immediately re-trip the 429. One extra interval after a penalty is cheap
    // insurance against a penalty↔burst oscillation.
    bucket.tokens = 0;
    bucket.lastRefill = Math.max(bucket.lastRefill, bucket.penaltyUntil);
    schedule(bucket, key);
    return bucket.penaltyUntil;
  }

  function clear() {
    for (const bucket of buckets.values()) {
      if (bucket.timer != null) clearTimer(bucket.timer);
      for (const lane of bucket.lanes) {
        for (const waiter of lane) {
          disposeWaiter(waiter);
          waiter.reject(slackPacerAbortError());
        }
      }
    }
    buckets.clear();
  }

  function stats(key) {
    const bucket = buckets.get(key);
    if (!bucket) return null;
    refill(bucket);
    return {
      method: bucket.method,
      tokens: bucket.tokens,
      penaltyUntil: bucket.penaltyUntil,
      waiting: bucket.lanes.map((lane) => lane.length),
    };
  }

  return { acquire, penalize, clear, stats };
}

function slackPacerAbortError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error("Slack request canceled.");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export { DEFAULT_METHOD_LIMITS, DEFAULT_FALLBACK };
