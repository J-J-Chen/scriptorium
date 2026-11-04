// @ts-check
// mirror-seed-budget.js — bounded background mirror parsing (item 10).
// Import-free leaf: createMirrorSeedBudget({limit, stuckMs, onSettle, held}) ->
// acquire({priority}) (a waiter with expedite/cancel), reserveForced, attach,
// release, trackForced, trackDemand, stop, stats, poke. A token is one unit of
// background parse capacity. A pool
// attach acquires one only after its HISTORY arrives and attaches it to that
// HISTORY's parse; eager disk seeds, decision reads and viewer-less re-splices
// are forced (counted, never refused). Demand parses (a viewer, including a
// watched re-splice) never wait, and while any is in flight no NEW token is
// granted.
//
// Two high-water marks: `maxActive` is total pressure (granted tokens plus
// forced jobs, which may exceed the limit); `maxGranted` counts granted tokens
// only, so it is the oracle for the bound (never above `limit` when bounded).
// `maxWaiting` is the most waiters a grant pass left queued: above 0 when
// capacity, a demand parse in flight or held() kept someone waiting (so with
// item 10b's boot hold armed, any restore leaves it >= 1 by itself; the
// bound's oracle is `maxGranted`).
//
// held() (item 10b) withholds NEW grants while a viewer demand holds the
// mirrors (terminal-screen.js's gate): forced and expedited tokens and demand
// tracking are unaffected, and an unbounded budget ignores it. The caller
// pokes the grant loop when held() turns false.
//
// Every waiter is a one-shot promise the grant loop resolves (a token, or null
// on cancel/stop), so no refusal can leave a caller without a wake-up: there is
// no "waiting for budget" flag anywhere. Grants are evaluated in a microtask
// after every acquire, release and settle, so a release inside a parse callback
// never reenters its caller. Every settle path (resolve, reject, the stuck
// watchdog) goes through one once-guard. No method throws.
export function createMirrorSeedBudget({
  limit = 2, // 0 = unbounded: grants at once, no demand gate
  stuckMs = 30_000, // a parse that never settles stops holding capacity
  onSettle = () => {},
  held = () => false, // true = no new grants (call poke() when it turns false)
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  const stuckAfterMs = Number(stuckMs) > 0 ? Number(stuckMs) : 0;
  const priorityWaiters = [];
  const normalWaiters = [];
  let active = 0; // reserved/attached tokens + forced jobs (may exceed max)
  let grantedActive = 0; // granted tokens still held (a subset of active)
  let demandActive = 0; // viewer parses: never counted in active, gate new grants
  let stopped = false;
  let grantQueued = false;
  let nextId = 0;
  const counts = {
    maxActive: 0,
    maxGranted: 0,
    maxWaiting: 0,
    granted: 0,
    expedited: 0,
    forced: 0,
    demand: 0,
    settledBackground: 0,
    settledDemand: 0,
    settledLost: 0,
    stuckReleases: 0,
  };

  function takeCapacity() {
    active += 1;
    if (active > counts.maxActive) counts.maxActive = active;
  }

  function newToken(kind) {
    takeCapacity();
    if (kind === "granted") {
      grantedActive += 1;
      if (grantedActive > counts.maxGranted) counts.maxGranted = grantedActive;
    }
    return { id: ++nextId, kind, state: "reserved" };
  }

  function dropGranted(token) {
    if (token?.kind === "granted") grantedActive = Math.max(0, grantedActive - 1);
  }

  function safeHeld() {
    try {
      return Boolean(held());
    } catch {
      return false; // a broken predicate never wedges the pool
    }
  }

  function canGrant() {
    return max === 0 || (active < max && demandActive === 0 && !safeHeld());
  }

  function runGrants() {
    grantQueued = false;
    while (!stopped && canGrant()) {
      const waiter = priorityWaiters[0] || normalWaiters[0];
      if (!waiter) return;
      counts.granted += 1;
      waiter.settle(newToken("granted"));
    }
    if (stopped) return;
    const held = priorityWaiters.length + normalWaiters.length;
    if (held > counts.maxWaiting) counts.maxWaiting = held;
  }

  function scheduleGrants() {
    if (grantQueued) return;
    grantQueued = true;
    queueMicrotask(runGrants);
  }

  function notifySettle() {
    try {
      onSettle();
    } catch {
      // A diagnostic hook (boot marks): never let it break the accounting.
    }
  }

  // Frees one unit of capacity exactly once: when `parsed` settles (resolve or
  // reject) or after stuckMs, whichever comes first. The capacity was taken by
  // the caller (a token, trackForced or trackDemand).
  function watch(parsed, demand, token = null) {
    let done = false;
    let timer = null;
    const finish = (stuck, value) => {
      if (done) return;
      done = true;
      if (timer !== null) {
        try {
          clearTimer(timer);
        } catch {
          // An already-fired or foreign handle: nothing to clear.
        }
      }
      if (demand) demandActive = Math.max(0, demandActive - 1);
      else active = Math.max(0, active - 1);
      dropGranted(token);
      if (stuck) {
        counts.stuckReleases += 1;
      } else {
        if (demand) counts.settledDemand += 1;
        else counts.settledBackground += 1;
        // whenParsed() resolves false when the mirror was disposed or broke.
        if (value === false) counts.settledLost += 1;
      }
      scheduleGrants();
      notifySettle();
    };
    if (stuckAfterMs > 0) {
      try {
        timer = setTimer(() => finish(true), stuckAfterMs);
        timer?.unref?.();
      } catch {
        timer = null;
      }
    }
    Promise.resolve(parsed).then(
      (value) => finish(false, value),
      () => finish(false, undefined),
    );
  }

  // A waiter for one background token: priority waiters are granted ahead of
  // normal ones, FIFO within each. expedite() resolves it at once with a forced
  // token (a viewer is waiting on this parse); cancel() resolves it null.
  function acquire(options = {}) {
    const priority = Boolean(options?.priority);
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    const queue = priority ? priorityWaiters : normalWaiters;
    const entry = { settled: false };
    entry.settle = (token) => {
      if (entry.settled) return;
      entry.settled = true;
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
      resolve(token);
    };
    if (stopped) {
      entry.settle(null);
    } else {
      queue.push(entry);
      scheduleGrants();
    }
    return {
      promise,
      expedite() {
        if (entry.settled) return;
        counts.expedited += 1;
        counts.forced += 1;
        entry.settle(newToken("forced"));
      },
      cancel() {
        entry.settle(null);
      },
    };
  }

  function reserveForced() {
    counts.forced += 1;
    return newToken("forced");
  }

  // Hands a reserved token's capacity to a parse; released when it settles.
  function attach(token, parsed) {
    if (!token || token.state !== "reserved") return;
    token.state = "attached";
    watch(parsed, false, token);
  }

  // Releases a token that never reached a parse. A no-op for null, attached or
  // already released tokens, so callers can always call it in `finally`.
  function release(token) {
    if (!token || token.state !== "reserved") return;
    token.state = "released";
    active = Math.max(0, active - 1);
    dropGranted(token);
    scheduleGrants();
    notifySettle();
  }

  function trackForced(parsed) {
    counts.forced += 1;
    takeCapacity();
    watch(parsed, false);
  }

  function trackDemand(parsed) {
    counts.demand += 1;
    demandActive += 1;
    watch(parsed, true);
  }

  function stop() {
    stopped = true;
    for (const entry of [...priorityWaiters, ...normalWaiters]) entry.settle(null);
  }

  function stats() {
    return {
      limit: max,
      active,
      demandActive,
      maxActive: counts.maxActive,
      grantedActive,
      maxGranted: counts.maxGranted,
      waiting: priorityWaiters.length + normalWaiters.length,
      maxWaiting: counts.maxWaiting,
      granted: counts.granted,
      expedited: counts.expedited,
      forced: counts.forced,
      demand: counts.demand,
      settledBackground: counts.settledBackground,
      settledDemand: counts.settledDemand,
      settledLost: counts.settledLost,
      stuckReleases: counts.stuckReleases,
    };
  }

  return {
    acquire,
    reserveForced,
    attach,
    release,
    trackForced,
    trackDemand,
    stop,
    stats,
    poke: scheduleGrants,
  };
}
