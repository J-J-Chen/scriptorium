// Unit probe for mirror-seed-budget.js (item 10: bounded background mirror
// parsing) and the TerminalScreen primitives it rides on: whenParsed(), fail()
// and the process-wide parse-activity counter (terminalScreenParseStats).
//
// The budget is driven with fake timers and hand-made promises, so every grant,
// release and settle is deterministic: tokens granted FIFO with priority first,
// the demand gate, forced jobs over the limit, unbounded mode, expedite/cancel/
// stop settling each waiter exactly once, the stuck watchdog, and the held()
// predicate item 10b's demand gate drives (U14). The screen
// half seeds real headless mirrors (3 MB, ~65ms each), because whenParsed() and
// the parse counter are only meaningful against xterm's async write pump.
// No server boot; in probe-unit.sh. The live wiring (pool tokens after HISTORY,
// demand seeds, the boot marks) is pinned by probe-lazy-seed.
import { createMirrorSeedBudget } from "../mirror-seed-budget.js";
import { createTerminalScreen, terminalScreenParseStats } from "../terminal-screen.js";
import { check, finish } from "./probe-lib.mjs";

// setImmediate runs after every queued microtask: the budget's grant loop and
// any promise reactions have all run by then.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const handles = [];
  return {
    setTimer(fn, ms) {
      const id = ++nextId;
      timers.set(id, { at: now + ms, fn });
      const handle = { id, unrefd: false, unref() { this.unrefd = true; } };
      handles.push(handle);
      return handle;
    },
    clearTimer(handle) {
      timers.delete(handle?.id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    pending: () => timers.size,
    handles,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// Records when (and with what) a waiter's promise settled, without awaiting it.
function observe(waiter, order = null, label = "") {
  const box = { done: false, value: undefined, rejected: false };
  waiter.promise.then(
    (value) => {
      box.done = true;
      box.value = value;
      if (order) order.push(label);
    },
    () => {
      box.rejected = true;
    },
  );
  return box;
}

function budget(options = {}) {
  const timers = fakeTimers();
  const b = createMirrorSeedBudget({ setTimer: timers.setTimer, clearTimer: timers.clearTimer, ...options });
  return { b, timers };
}

const isGranted = (token) => token?.kind === "granted" && token.state === "reserved";

// ~3 MB of numbered lines ending in a marker line, as a seed would carry.
function bigSeed(tag) {
  const lines = [];
  for (let n = 1; n <= 210_000; n += 1) lines.push(`${tag}-${String(n).padStart(7, "0")}`);
  lines.push(`${tag}-LAST-MARKER`);
  return `\x1bc${lines.join("\r\n")}`;
}

function newScreen() {
  return createTerminalScreen({ cols: 80, rows: 24 });
}

// Silences the mirror's own "mirror broken" warning for the deliberate fail() cases.
function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

async function budgetChecks() {
  // --- U1: limit 2, the third waiter waits for a settled parse ----------------
  {
    const { b } = budget({ limit: 2 });
    const w1 = observe(b.acquire());
    const w2 = observe(b.acquire());
    const w3 = observe(b.acquire());
    check("U1: nothing is granted synchronously", !w1.done && !w2.done && !w3.done);
    await flush();
    check("U1: two acquires are granted reserved tokens", isGranted(w1.value) && isGranted(w2.value));
    check("U1: the third waits", !w3.done && b.stats().waiting === 1 && b.stats().active === 2, JSON.stringify(b.stats()));
    const parse = deferred();
    b.attach(w1.value, parse.promise);
    await flush();
    check("U1: attaching does not free capacity", !w3.done && w1.value.state === "attached");
    parse.resolve(true);
    await flush();
    check("U1: the third is granted once an attached parse settles", isGranted(w3.value));
    const s = b.stats();
    check("U1: accounting after the hand-off", s.active === 2 && s.waiting === 0 && s.granted === 3 && s.settledBackground === 1, JSON.stringify(s));
  }

  // --- U2: attach releases on resolve/reject/false; release is a safe no-op ----
  {
    let minActive = Infinity;
    let settles = 0;
    const { b } = budget({ limit: 3, onSettle: () => { settles += 1; } });
    const sample = () => { minActive = Math.min(minActive, b.stats().active); };
    const tokens = await Promise.all([b.acquire().promise, b.acquire().promise, b.acquire().promise]);
    check("U2: three tokens granted", tokens.every(isGranted) && b.stats().active === 3);
    const parses = [deferred(), deferred(), deferred()];
    tokens.forEach((token, i) => b.attach(token, parses[i].promise));
    parses[0].resolve(true);
    await flush();
    sample();
    check("U2: a resolved parse releases its token", b.stats().active === 2);
    parses[1].reject(new Error("parse threw"));
    await flush();
    sample();
    check("U2: a rejected parse releases its token", b.stats().active === 1);
    parses[2].resolve(false);
    await flush();
    sample();
    let s = b.stats();
    check("U2: a lost parse (false) releases and counts settledLost", s.active === 0 && s.settledLost === 1 && s.settledBackground === 3, JSON.stringify(s));
    check("U2: onSettle ran after every settle", settles === 3, `settles=${settles}`);
    b.release(tokens[0]);
    b.release(null);
    b.release(undefined);
    sample();
    check("U2: release after attach and release(null) are no-ops", b.stats().active === 0 && tokens[0].state === "attached");
    const spare = await b.acquire().promise;
    b.release(spare);
    b.release(spare);
    sample();
    check("U2: a double release frees once", b.stats().active === 0 && spare.state === "released");
    b.attach(spare, new Promise(() => {}));
    sample();
    check("U2: attaching a released token is a no-op", b.stats().active === 0 && spare.state === "released");
    const twice = await b.acquire().promise;
    const first = deferred();
    b.attach(twice, first.promise);
    b.attach(twice, Promise.resolve(true));
    first.resolve(true);
    await flush();
    sample();
    s = b.stats();
    check("U2: a second attach of the same token is ignored", s.active === 0 && s.settledBackground === 4, JSON.stringify(s));
    check("U2: active never went negative", minActive >= 0, `min=${minActive}`);
  }

  // --- U3: the demand gate -----------------------------------------------------
  {
    const { b } = budget({ limit: 2 });
    const demand = deferred();
    b.trackDemand(demand.promise);
    const w = [observe(b.acquire()), observe(b.acquire()), observe(b.acquire())];
    await flush();
    let s = b.stats();
    check("U3: a pending demand parse holds every waiter despite free capacity",
      w.every((x) => !x.done) && s.waiting === 3 && s.active === 0 && s.demandActive === 1, JSON.stringify(s));
    demand.resolve(true);
    await flush();
    s = b.stats();
    check("U3: settling it grants exactly one per free slot",
      isGranted(w[0].value) && isGranted(w[1].value) && !w[2].done && s.active === 2, JSON.stringify(s));
    check("U3: demand is counted apart from active", s.demandActive === 0 && s.demand === 1 && s.settledDemand === 1, JSON.stringify(s));
  }

  // --- U4: forced jobs count, may exceed the limit, and hold waiters -----------
  {
    const { b } = budget({ limit: 1 });
    const forced = b.reserveForced();
    check("U4: reserveForced returns a reserved forced token", forced.kind === "forced" && forced.state === "reserved" && b.stats().active === 1);
    const job = deferred();
    b.trackForced(job.promise);
    check("U4: forced jobs exceed the limit", b.stats().active === 2 && b.stats().maxActive === 2);
    const w = observe(b.acquire());
    await flush();
    check("U4: a waiter waits while active >= limit", !w.done);
    b.release(forced);
    await flush();
    check("U4: still waiting at active === limit", !w.done && b.stats().active === 1);
    job.resolve(true);
    await flush();
    const s = b.stats();
    check("U4: granted once forced work drops below the limit", isGranted(w.value) && s.active === 1 && s.forced === 2, JSON.stringify(s));
  }

  // --- U5: limit 0 = unbounded, no demand gate ---------------------------------
  {
    const { b } = budget({ limit: 0 });
    b.trackDemand(new Promise(() => {}));
    const w = [observe(b.acquire()), observe(b.acquire()), observe(b.acquire({ priority: true }))];
    await flush();
    const s = b.stats();
    check("U5: every acquire is granted despite a pending demand parse", w.every((x) => isGranted(x.value)));
    check("U5: limit 0 reported, maxActive tracks", s.limit === 0 && s.active === 3 && s.maxActive === 3, JSON.stringify(s));
  }

  // --- U6: priority waiters first, FIFO among each class -----------------------
  {
    const { b } = budget({ limit: 1 });
    const order = [];
    const hold = await b.acquire().promise;
    const n1 = observe(b.acquire(), order, "n1");
    const n2 = observe(b.acquire(), order, "n2");
    const p1 = observe(b.acquire({ priority: true }), order, "p1");
    const p2 = observe(b.acquire({ priority: true }), order, "p2");
    let current = hold;
    for (const next of [p1, p2, n1, n2]) {
      b.release(current);
      await flush();
      current = next.value;
    }
    b.release(current);
    check("U6: a later priority waiter is granted first; FIFO among each class", order.join(",") === "p1,p2,n1,n2", order.join(","));
  }

  // --- U7: expedite, cancel, settle once ---------------------------------------
  {
    const { b } = budget({ limit: 1 });
    const hold = await b.acquire().promise;
    const wa = b.acquire();
    const wb = b.acquire();
    const wc = b.acquire();
    const oa = observe(wa);
    const ob = observe(wb);
    const oc = observe(wc);
    wa.expedite();
    await flush();
    check("U7: expedite resolves a pending waiter at once with a forced token",
      oa.value?.kind === "forced" && oa.value.state === "reserved" && b.stats().active === 2 && b.stats().expedited === 1);
    wb.cancel();
    wb.cancel();
    await flush();
    check("U7: cancel resolves null and frees its queue position", ob.done && ob.value === null && b.stats().waiting === 1);
    wb.expedite();
    check("U7: expedite after cancel is a no-op", b.stats().expedited === 1 && b.stats().active === 2);
    b.release(hold);
    b.release(oa.value);
    await flush();
    check("U7: the remaining waiter is granted next", isGranted(oc.value) && b.stats().active === 1);
    const before = b.stats();
    wc.expedite();
    wc.cancel();
    wa.expedite();
    await flush();
    const after = b.stats();
    check("U7: expedite/cancel after a grant are no-ops",
      after.expedited === before.expedited && after.active === before.active && oc.value.state === "reserved");
    check("U7: no waiter rejected", !oa.rejected && !ob.rejected && !oc.rejected);
  }

  // --- U8: stop resolves every waiter null, forever ----------------------------
  {
    const { b } = budget({ limit: 1 });
    const hold = await b.acquire().promise;
    const o1 = observe(b.acquire());
    const o2 = observe(b.acquire({ priority: true }));
    b.stop();
    await flush();
    check("U8: stop resolves every waiter null", o1.done && o1.value === null && o2.done && o2.value === null && b.stats().waiting === 0);
    const o3 = observe(b.acquire());
    b.release(hold);
    await flush();
    check("U8: a later acquire resolves null", o3.done && o3.value === null && b.stats().granted === 1);
  }

  // --- U9: stuck watchdog ------------------------------------------------------
  {
    let settles = 0;
    const { b, timers } = budget({ limit: 1, stuckMs: 1000, onSettle: () => { settles += 1; } });
    const token = await b.acquire().promise;
    b.attach(token, new Promise(() => {}));
    const w = observe(b.acquire());
    await flush();
    check("U9: a never-settling parse holds capacity", !w.done && timers.pending() === 1);
    check("U9: the watchdog timer is unref'd", timers.handles.length === 1 && timers.handles[0].unrefd);
    timers.advance(999);
    await flush();
    check("U9: not released before stuckMs", !w.done);
    timers.advance(1);
    await flush();
    let s = b.stats();
    check("U9: released after stuckMs; the next waiter is granted", isGranted(w.value) && s.stuckReleases === 1 && s.active === 1, JSON.stringify(s));
    check("U9: a stuck release is not counted as a settled parse", s.settledBackground === 0 && settles === 1, `settles=${settles}`);
    const parse = deferred();
    b.attach(w.value, parse.promise);
    parse.resolve(true);
    await flush();
    s = b.stats();
    check("U9: a settled parse clears its watchdog", timers.pending() === 0 && s.active === 0 && s.settledBackground === 1, JSON.stringify(s));
  }

  // --- U13: maxGranted counts background tokens only; maxWaiting held-back waiters
  {
    const { b } = budget({ limit: 2, stuckMs: 1000 });
    b.trackForced(new Promise(() => {}));
    b.reserveForced();
    let s = b.stats();
    check("U13: forced jobs raise maxActive, never maxGranted", s.maxActive === 2 && s.maxGranted === 0 && s.grantedActive === 0, JSON.stringify(s));
    const fresh = budget({ limit: 2, stuckMs: 1000 });
    const f = fresh.b;
    const w1 = observe(f.acquire());
    const w2 = observe(f.acquire());
    await flush();
    s = f.stats();
    check("U13: waiters granted in the same pass never count as held back", s.maxWaiting === 0 && s.maxGranted === 2, JSON.stringify(s));
    const w3 = observe(f.acquire());
    const w4 = observe(f.acquire({ priority: true }));
    await flush();
    s = f.stats();
    check("U13: waiters left queued by a full pass raise maxWaiting", !w3.done && !w4.done && s.maxWaiting === 2, JSON.stringify(s));
    const expedited = f.acquire();
    expedited.expedite();
    const forcedToken = await expedited.promise;
    s = f.stats();
    check("U13: an expedited (forced) token is not a granted one", forcedToken.kind === "forced" && s.grantedActive === 2 && s.maxGranted === 2 && s.active === 3, JSON.stringify(s));
    f.release(forcedToken);
    f.release(w1.value);
    await flush();
    s = f.stats();
    check("U13: a released granted token frees its grant, and the next waiter takes it", w4.value?.kind === "granted" && s.grantedActive === 2 && s.maxGranted === 2, JSON.stringify(s));
    const parse = deferred();
    f.attach(w2.value, parse.promise);
    parse.resolve(true);
    await flush();
    s = f.stats();
    check("U13: an attached granted token's settle frees its grant", isGranted(w3.value) && s.grantedActive === 2 && s.maxGranted === 2, JSON.stringify(s));
    f.attach(w3.value, new Promise(() => {}));
    f.release(w4.value);
    await flush();
    s = f.stats();
    check("U13: one granted token left after a release", s.grantedActive === 1, JSON.stringify(s));
    fresh.timers.advance(1000);
    await flush();
    s = f.stats();
    check("U13: a stuck release frees its grant too", s.grantedActive === 0 && s.stuckReleases === 1 && s.maxGranted === 2, JSON.stringify(s));
  }

  // --- U14: held() withholds new grants (item 10b's demand hold) ----------------
  {
    let holding = true;
    const { b } = budget({ limit: 2, held: () => holding });
    const w1 = observe(b.acquire());
    await flush();
    let s = b.stats();
    check("U14: a held budget grants nothing despite free capacity", !w1.done && s.waiting === 1 && s.active === 0, JSON.stringify(s));
    holding = false;
    await flush();
    check("U14: turning held() false grants nothing until poke()", !w1.done);
    b.poke();
    await flush();
    check("U14: poke() runs the grant loop", isGranted(w1.value), JSON.stringify(b.stats()));
    holding = true;
    const w2 = b.acquire();
    const o2 = observe(w2);
    await flush();
    check("U14: held again: the next waiter waits", !o2.done);
    w2.expedite();
    await flush();
    check("U14: expedite settles a held waiter with a forced token", o2.value?.kind === "forced");
    b.trackDemand(Promise.resolve(true));
    b.trackForced(Promise.resolve(true));
    await flush();
    s = b.stats();
    check("U14: demand tracking and forced jobs are unaffected by held()", s.demand === 1 && s.settledDemand === 1 && s.forced === 2, JSON.stringify(s));

    const unbounded = budget({ limit: 0, held: () => true }).b;
    const u = observe(unbounded.acquire());
    await flush();
    check("U14: an unbounded budget ignores held()", isGranted(u.value));

    const throwing = budget({ limit: 1, held: () => { throw new Error("predicate bug"); } }).b;
    const t = observe(throwing.acquire());
    await flush();
    check("U14: a throwing held() counts as not held", isGranted(t.value));
  }

  // --- never throws: a throwing onSettle, odd arguments --------------------------
  {
    const { b } = budget({ limit: 1, onSettle: () => { throw new Error("hook bug"); } });
    let threw = false;
    try {
      const token = await b.acquire(null).promise;
      b.attach(token, Promise.resolve(true));
      await flush();
      b.release(42);
      b.attach(null, Promise.resolve(true));
      b.trackForced(undefined);
      await flush();
    } catch {
      threw = true;
    }
    const s = b.stats();
    check("a throwing onSettle and odd arguments never throw or skew accounting", !threw && s.active === 0 && s.settledBackground === 2, JSON.stringify(s));
  }
}

async function screenChecks() {
  // --- U12: the parse-activity counter (first, while the high-water mark is 0) --
  {
    const start = terminalScreenParseStats();
    check("U12: starts idle", start.now === 0 && start.max === 0, JSON.stringify(start));
    const a = newScreen();
    const b = newScreen();
    check("U12: headless mirrors are available", Boolean(a && b));
    a.resize(100, 30);
    check("U12: a resize on an idle mirror never raises now", terminalScreenParseStats().now === 0);
    await a.whenParsed();
    check("U12: ...nor the high-water mark", terminalScreenParseStats().max === 0);
    check("U12: an idle mirror reports parsing=false", a.parsing === false);
    a.seed(bigSeed("A"));
    b.seed(bigSeed("B"));
    a.resize(90, 30); // rides the same queue: one mirror, still counted once
    check("U12: two mirrors seeded together count two", terminalScreenParseStats().now === 2, JSON.stringify(terminalScreenParseStats()));
    check("U12: each seeding mirror reports parsing=true", a.parsing === true && b.parsing === true);
    const parsed = await Promise.all([a.whenParsed(), b.whenParsed()]);
    let stats = terminalScreenParseStats();
    check("U12: max >= 2, and now returns to 0 after both parse", parsed.every((v) => v === true) && stats.max >= 2 && stats.now === 0, JSON.stringify(stats));
    check("U12: parsing=false once caught up", a.parsing === false && b.parsing === false);
    const c = newScreen();
    c.seed(bigSeed("C"));
    check("U12: a seeding mirror counts", terminalScreenParseStats().now === 1);
    c.dispose();
    check("U12: dispose mid-parse decrements", terminalScreenParseStats().now === 0);
    a.dispose();
    b.dispose();
    a.dispose(); // idempotent
    stats = terminalScreenParseStats();
    check("U12: disposing idle mirrors leaves the counter alone", stats.now === 0, JSON.stringify(stats));
  }

  // --- U10: whenParsed() --------------------------------------------------------
  {
    const idle = newScreen();
    let rejected = false;
    const guard = (promise) => promise.catch(() => { rejected = true; return "rejected"; });
    check("U10: an idle mirror is already parsed", (await guard(idle.whenParsed())) === true);

    const screen = newScreen();
    screen.seed(bigSeed("SEED"));
    const box = { done: false };
    const parsedPromise = guard(screen.whenParsed()).then((value) => { box.done = true; return value; });
    await Promise.resolve();
    await Promise.resolve();
    check("U10: a 3 MB seed is not parsed synchronously", !box.done);
    check("U10: resolves true after the seed parses", (await parsedPromise) === true);
    const view = await screen.readViewport();
    check("U10: a readViewport() issued after it sees the seed's last line",
      Boolean(view?.lines.some((line) => line.includes("SEED-LAST-MARKER"))), view?.lines.slice(-2).join(" | "));

    const disposed = newScreen();
    disposed.seed(bigSeed("DISPOSED"));
    const disposedParsed = guard(disposed.whenParsed());
    disposed.dispose();
    check("U10: resolves false on dispose() mid-parse", (await disposedParsed) === false);
    check("U10: false at once on a disposed mirror", (await guard(disposed.whenParsed())) === false);

    const failed = newScreen();
    failed.seed(bigSeed("FAILED"));
    const failedParsed = guard(failed.whenParsed());
    quietly(() => failed.fail(new Error("seed threw")));
    check("U10: resolves false on fail()", (await failedParsed) === false);
    check("U10: false at once on a broken mirror", (await guard(failed.whenParsed())) === false);
    check("U10: never rejects", !rejected);
    check("U10: failed/disposed mirrors left the parse counter", terminalScreenParseStats().now === 0, JSON.stringify(terminalScreenParseStats()));
    idle.dispose();
    screen.dispose();
  }

  // --- U11: fail() marks the mirror broken --------------------------------------
  {
    const screen = newScreen();
    screen.feed("hello");
    await screen.whenParsed();
    screen.feed("more output");
    const pendingSnapshot = screen.snapshot().then(() => "resolved", () => "rejected");
    quietly(() => screen.fail("seed threw")); // a non-Error is wrapped
    check("U11: fail() marks the mirror broken", screen.broken === true);
    check("U11: a pending snapshot rejects", (await pendingSnapshot) === "rejected");
    const later = await screen.snapshot().then(() => "resolved", () => "rejected");
    check("U11: snapshot() rejects afterwards", later === "rejected");
    check("U11: readViewport() resolves null", (await screen.readViewport()) === null);
    screen.feed("ignored");
    check("U11: a broken mirror takes no more data", terminalScreenParseStats().now === 0);
    screen.dispose();
  }
}

await budgetChecks();
await screenChecks();
finish("probe-mirror-seed-budget");
