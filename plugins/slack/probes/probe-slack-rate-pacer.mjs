// Unit probe for the shared Slack rate pacer (slack-rate-pacer.js). Pure logic
// with an injected clock + fake timers, so every property is deterministic and
// runs in milliseconds with no server or token.
//
// The load-bearing properties this pins (the 2026-08 thread-429 incident):
//   - a lone interactive open is instant (within burst) but a sustained stream
//     is spaced under the Tier-3 ceiling;
//   - UI INTERACTIVE calls preempt REALTIME event proofs, which preempt queued
//     BACKGROUND sweeps;
//   - a real 429's Retry-After (penalize) makes BOTH surfaces wait, with no
//     over-burst the instant it lifts;
//   - an interactive call that can't be served in its bounded wait fails over
//     with a retryable SlackPacedError (caller shows its cached copy) instead of
//     hanging;
//   - background maintenance also has a deadline, and canceled callers are
//     removed without consuming a later token;
//   - fast mode (mock Slack base in probes) is a transparent pass-through.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { getEventListeners } from "node:events";
import { createSlackRatePacer, SlackPacedError } from "../server/slack-rate-pacer.js";

// --- deterministic clock + fake timers ---
function harness() {
  let clock = 0;
  let seq = 1;
  const timers = new Map();
  const now = () => clock;
  const setTimer = (fn, ms) => {
    const id = seq++;
    timers.set(id, { fire: clock + Math.max(0, ms), fn });
    return id;
  };
  const clearTimer = (id) => timers.delete(id);
  async function flush() {
    // Let queued microtasks (promise .then continuations) run.
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  }
  async function advance(ms) {
    const target = clock + ms;
    for (;;) {
      let nextId = null;
      let nextFire = Infinity;
      for (const [id, t] of timers) {
        if (t.fire <= target && t.fire < nextFire) {
          nextFire = t.fire;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = timers.get(nextId);
      timers.delete(nextId);
      clock = t.fire;
      t.fn();
      await flush();
    }
    clock = target;
    await flush();
  }
  function suspend(ms) {
    // Laptop sleep advances wall time without letting Node dispatch timers.
    clock += ms;
  }
  async function runNextDueTimer() {
    const next = [...timers.entries()]
      .filter(([, timer]) => timer.fire <= clock)
      .sort((a, b) => a[1].fire - b[1].fire)[0];
    if (!next) return;
    timers.delete(next[0]);
    next[1].fn();
    await flush();
  }
  return {
    now, setTimer, clearTimer, advance, flush, suspend, runNextDueTimer,
    timerCount: () => timers.size,
  };
}

// Track resolution/rejection of an acquire() without awaiting (it may be pending).
function track(promise) {
  const state = { settled: false, ok: null, error: null };
  promise.then(
    () => {
      state.settled = true;
      state.ok = true;
    },
    (error) => {
      state.settled = true;
      state.ok = false;
      state.error = error;
    },
  );
  return state;
}

const REPLIES = "conversations.replies";
const KEY = "fp:conversations.replies";

// The probe pins the pacer's BEHAVIOR with its OWN small, explicit limits rather
// than the production DEFAULT_METHOD_LIMITS. Re-tuning a production burst (e.g.
// raising it to cover a notification read's fan-out) must not silently break
// this unit's coverage — a probe bound to the production numbers passes vacuously
// after such a change, which is exactly how the 2026-08-07 30s-read regression
// slipped through. Here the test method is pinned to 40/min => 1500ms interval,
// burst 5, so every assertion below (drain at 5, over-burst at the 6th, one
// 1500ms interval per token) is deterministic and tuning-independent.
const TEST_LIMITS = {
  "conversations.replies": { ratePerMin: 40, burst: 5 },
};
const makePacer = (h, extra = {}) =>
  createSlackRatePacer({
    now: h.now,
    setTimer: h.setTimer,
    clearTimer: h.clearTimer,
    methodLimits: TEST_LIMITS,
    ...extra,
  });

async function run() {
  // --- 1. burst is instant, then paced ---
  {
    const h = harness();
    const pacer = makePacer(h);
    const first = [];
    for (let i = 0; i < 5; i += 1) first.push(track(pacer.acquire(KEY, REPLIES, { priority: "background" })));
    await h.flush();
    check("burst of 5 resolves immediately", first.every((s) => s.settled && s.ok));
    const sixth = track(pacer.acquire(KEY, REPLIES, { priority: "background" }));
    await h.flush();
    check("6th (over burst) is paced/pending", !sixth.settled);
    await h.advance(1499);
    check("still pending just before the interval", !sixth.settled);
    await h.advance(2);
    check("resolves once one interval (1500ms) has elapsed", sixth.settled && sixth.ok);
  }

  // --- 2. UI gestures > realtime proofs > background sweeps ---
  {
    const h = harness();
    const pacer = makePacer(h);
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES, { priority: "background" }); // drain burst
    const bg = track(pacer.acquire(KEY, REPLIES, { priority: "background" }));
    const realtime = track(pacer.acquire(KEY, REPLIES, { priority: "realtime" }));
    const interactive = track(pacer.acquire(KEY, REPLIES, { priority: "interactive" }));
    await h.flush();
    check(
      "all three priority lanes queue while drained",
      !bg.settled && !realtime.settled && !interactive.settled,
    );
    await h.advance(1500); // exactly one token frees
    check(
      "interactive UI served first despite queuing later",
      interactive.settled && interactive.ok && !realtime.settled && !bg.settled,
    );
    await h.advance(1500);
    check(
      "realtime event proof served before background",
      realtime.settled && realtime.ok && !bg.settled,
    );
    await h.advance(1500);
    check("background served after higher-priority work", bg.settled && bg.ok);
  }

  // --- 3. a real 429 penalty makes callers wait, no over-burst after ---
  {
    const h = harness();
    const pacer = makePacer(h);
    const until = pacer.penalize(KEY, 5000, REPLIES);
    check("penalize returns a future penaltyUntil", until >= 5000);
    const a = track(pacer.acquire(KEY, REPLIES, { priority: "background" }));
    await h.advance(4999);
    check("held for the full Retry-After window", !a.settled);
    await h.advance(2); // penalty lifts at 5000; a token has just started accruing
    // tokens restart from 0 at penalize; at 5001ms only ~0 tokens, so it needs
    // one more interval before the first post-penalty call goes out.
    check("does not fire the instant the penalty lifts (ramp, not burst)", !a.settled);
    await h.advance(1500);
    check("first paced call goes out after the ramp", a.settled && a.ok);
  }

  // --- 4. interactive bounded wait -> retryable SlackPacedError ---
  {
    const h = harness();
    const pacer = makePacer(h, { interactiveTimeoutMs: 2000 });
    pacer.penalize(KEY, 20000, REPLIES);
    const a = track(pacer.acquire(KEY, REPLIES, { priority: "interactive" }));
    await h.advance(1999);
    check("interactive still waiting before its timeout", !a.settled);
    await h.advance(2);
    check("interactive times out rather than hanging under a long penalty", a.settled && a.ok === false);
    check("times out with a retryable SlackPacedError", a.error instanceof SlackPacedError && a.error.status === 429);
    check(
      "SlackPacedError carries a retryAfterMs hint",
      Number.isFinite(a.error?.retryAfterMs) && a.error.retryAfterMs > 0,
    );
  }

  // --- 5. background maintenance has a bounded queue lifetime ---
  {
    const h = harness();
    const pacer = makePacer(h, {
      interactiveTimeoutMs: 2000,
      backgroundTimeoutMs: 5000,
    });
    pacer.penalize(KEY, 8000, REPLIES);
    const bg = track(pacer.acquire(KEY, REPLIES, { priority: "background" }));
    await h.advance(4999);
    check("background can wait longer than the interactive timeout", !bg.settled);
    await h.advance(2);
    check("background fails over at its own maintenance deadline", bg.settled && bg.ok === false);
    check("background deadline is retryable", bg.error instanceof SlackPacedError);
    check("timed-out background waiter leaves the queue", pacer.stats(KEY)?.waiting.every((n) => n === 0));
  }

  // --- 6. fast mode is a transparent pass-through ---
  {
    const h = harness();
    const pacer = makePacer(h, { fast: true });
    const many = [];
    for (let i = 0; i < 50; i += 1) many.push(track(pacer.acquire(KEY, REPLIES, { priority: "background" })));
    await h.flush();
    check("fast mode resolves everything immediately", many.every((s) => s.settled && s.ok));
    check("fast mode penalize is a no-op", pacer.penalize(KEY, 9999) === 0);
  }

  // --- 7. distinct methods are independent buckets ---
  {
    const h = harness();
    const pacer = makePacer(h);
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES, { priority: "background" }); // drain replies
    const history = track(pacer.acquire("fp:conversations.history", "conversations.history", { priority: "background" }));
    await h.flush();
    check("a different method's bucket is unaffected by replies being drained", history.settled && history.ok);
  }

  // --- 8. queue cap: excess waiters fail fast instead of growing unbounded ---
  {
    const h = harness();
    const pacer = makePacer(h, { maxWaiters: 3 });
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES, { priority: "background" }); // drain burst
    const queued = [];
    for (let i = 0; i < 3; i += 1) {
      queued.push(track(pacer.acquire(KEY, REPLIES, { priority: "background" })));
    }
    await h.flush();
    check("waiters up to the cap queue", queued.every((s) => !s.settled) && queued.length === 3);
    const overflow = track(pacer.acquire(KEY, REPLIES, { priority: "background" }));
    await h.flush();
    check("a waiter past the cap fails fast (backpressure, no unbounded queue)", overflow.settled && overflow.ok === false);
    check("the overflow rejection is a retryable SlackPacedError", overflow.error instanceof SlackPacedError);
  }

  // --- 9. caller cancellation removes a queued waiter immediately ---
  {
    const h = harness();
    const pacer = makePacer(h);
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES, { priority: "background" });
    const controller = new AbortController();
    const reason = new Error("browser request ended");
    const canceled = track(
      pacer.acquire(KEY, REPLIES, {
        priority: "background",
        signal: controller.signal,
      }),
    );
    await h.flush();
    check("abortable waiter starts queued", !canceled.settled);
    controller.abort(reason);
    await h.flush();
    check("caller abort rejects with its original reason", canceled.settled && canceled.error === reason);
    check("caller abort removes the waiter", pacer.stats(KEY)?.waiting.every((n) => n === 0));
    await h.advance(1500);
    const next = track(pacer.acquire(KEY, REPLIES, { priority: "interactive" }));
    await h.flush();
    check("canceled waiter did not consume the next token", next.settled && next.ok);
  }

  // --- 10. an overdue token-pump callback must not revive pre-sleep work ---
  {
    const h = harness();
    const pacer = makePacer(h);
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES);
    const controller = new AbortController();
    const stale = track(pacer.acquire(KEY, REPLIES, {
      priority: "background",
      signal: controller.signal,
    }));
    h.suspend(960_638);
    // The token callback was scheduled for 1.5s, before the 12s deadline.
    // On wake it can run first even though BOTH are now overdue.
    await h.runNextDueTimer();
    check(
      "wake rejects an expired waiter before the earlier token timer can grant it",
      stale.settled && stale.error instanceof SlackPacedError,
    );
    check(
      "expired wake work releases its timer and abort listener",
      h.timerCount() === 0 && getEventListeners(controller.signal, "abort").length === 0,
    );
    const fresh = Array.from({ length: 5 }, () => track(pacer.acquire(KEY, REPLIES)));
    await h.flush();
    check("expired wake work spends none of the refilled burst", fresh.every((call) => call.ok));
    pacer.clear();
  }

  // --- 11. a new caller can arrive on wake before ANY overdue timer ---
  {
    const h = harness();
    const pacer = makePacer(h, { maxWaiters: 3 });
    for (let i = 0; i < 5; i += 1) await pacer.acquire(KEY, REPLIES);
    const controllers = Array.from({ length: 3 }, () => new AbortController());
    const stale = ["interactive", "realtime", "background"].map((priority, index) =>
      track(pacer.acquire(KEY, REPLIES, { priority, signal: controllers[index].signal })),
    );
    h.suspend(960_638);
    const fresh = track(pacer.acquire(KEY, REPLIES));
    await h.flush();
    check(
      "new work on wake expires every lane before checking queue backpressure",
      fresh.ok && stale.every((call) => call.error instanceof SlackPacedError),
    );
    check(
      "pruning expired lanes releases all timers and listeners",
      h.timerCount() === 0 && controllers.every((controller) =>
        getEventListeners(controller.signal, "abort").length === 0),
    );
    check(
      "new work on wake consumes exactly one token",
      pacer.stats(KEY)?.tokens === 4 && pacer.stats(KEY)?.waiting.every((count) => count === 0),
    );
    pacer.clear();
  }

  finish("probe-slack-rate-pacer");
}

run();
