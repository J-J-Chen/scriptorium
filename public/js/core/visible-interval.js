// @ts-check
// core/visible-interval.js — a poll that rests while the tab is hidden (phase 5
// increment 5.27). Import-free, so a unit test loads it in Node over a fake
// document and fake timers.
//
//   const stop = everyWhileVisible(refreshChip, 15000);
//
// everyWhileVisible(fn, ms, { runOnReturn = true, backoffMaxMs = 300000 })
// calls fn every ms while document.visibilityState is not "hidden" and returns
// stop(). Like setInterval it does not call fn at start (the caller's own first
// read does). While the tab is hidden no tick runs: the timer is cleared, not
// skipped. On turning visible it re-arms the period from then and, with
// runOnReturn, calls fn once at once: exactly one call per return, however long
// the tab was hidden. A site whose plugin host entry (host.refreshOnReturn,
// which app.js runs on turning visible, focused or not) already makes that
// same read passes runOnReturn: false, so a return refreshes once (Slack keeps
// runOnReturn for its cached read: its host entry's read is uncached). It
// listens to document "visibilitychange" itself.
//
// A tick whose fn throws, or whose returned promise rejects, doubles the next
// delay (measured from that failure) up to backoffMaxMs, and the next success
// restores ms; the error still reaches the page's error listeners
// (reportError), as a throw inside setInterval did. A call that never settles
// cannot stall the loop: the next tick is armed before fn runs. Most callers
// catch their own errors, so for them the cadence never changes.
//
// The steady state is one setInterval(tick, ms), the cadence the old loops had
// (and what a probe that parks a poll by its period sees); a backed-off delay
// is a one-shot setTimeout. Timers and document are read at call time, so a
// probe that shadows document.visibilityState before load, or replaces
// window.setInterval, is seen exactly as a real hidden tab or timer would be.

export function pageHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function surface(error) {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
  else queueMicrotask(() => { throw error; });
}

export function everyWhileVisible(fn, ms, { runOnReturn = true, backoffMaxMs = 300000 } = {}) {
  if (typeof fn !== "function" || !(ms > 0)) throw new TypeError("everyWhileVisible(fn, ms): fn a function, ms > 0");
  let delay = ms; // ms, or the backed-off delay after failures
  let timer = null; // { once, id }: once = a backed-off setTimeout
  let hidden = pageHidden();
  let stopped = false;
  let started = 0; // the newest call's number
  let settled = 0; // the newest call whose outcome was applied

  const disarm = () => {
    if (!timer) return;
    if (timer.once) clearTimeout(timer.id);
    else clearInterval(timer.id);
    timer = null;
  };
  const arm = () => {
    disarm();
    if (stopped || hidden) return;
    timer = delay === ms ? { once: false, id: setInterval(onTimer, ms) } : { once: true, id: setTimeout(onTimer, delay) };
  };
  // An outcome older than one already applied is dropped (a slow failure never
  // undoes a newer success).
  const settle = (call, ok) => {
    if (stopped || call < settled) return;
    settled = call;
    const next = ok ? ms : Math.max(ms, Math.min(backoffMaxMs, delay * 2));
    if (next === delay) return;
    delay = next;
    arm();
  };
  const call = () => {
    const mine = ++started;
    let result;
    try {
      result = fn();
    } catch (error) {
      settle(mine, false);
      surface(error);
      return;
    }
    if (typeof result?.then !== "function") return settle(mine, true);
    result.then(
      () => settle(mine, true),
      (error) => {
        settle(mine, false);
        surface(error);
      },
    );
  };
  function onTimer() {
    // A one-shot timer fired: the next one goes in before fn runs.
    if (timer?.once) arm();
    call();
  }
  const onVisibility = () => {
    if (stopped || pageHidden() === hidden) return;
    hidden = !hidden;
    if (hidden) return disarm();
    arm();
    if (runOnReturn) call();
  };

  document.addEventListener("visibilitychange", onVisibility);
  arm();
  return function stop() {
    if (stopped) return;
    stopped = true;
    disarm();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
