// The lifecycle registry (phase 4 increment 4.7): each subsystem registers its
// start, stop and flush steps once, with their place in the boot and shutdown
// sequences, instead of being named in three hand-maintained lists.
//
// - startAll() runs every `start` in ascending order (the listen callback).
// - stopAll() runs every `stop` in descending order (shutdown's first pass) and
//   returns each step's result by name, so the caller can await a drain.
// - flushAll() runs every `flush` in descending order, synchronously (the final
//   flush right before process.exit).
// Every step is best effort: a throw is logged and swallowed, so one failing
// subsystem never stops the rest (a throw out of the signal handler would reach
// the error policy mid-shutdown, src/server/core/errors.js, whose hard exit
// skips the drain).
//
// `order` is one number for all three sequences, or `{ start, stop, flush }`
// when a subsystem's places differ (the shutdown order is not the reverse of
// the boot order). Orders are unique within a sequence, so no tie decides one.
//
// every(name, ms, fn, {unref}) (phase 5 increment 5.17) is a named interval:
// unref'd by default, cleared by stopAll() before its stop steps, and counted
// ({runs, lastMs, maxMs, failures}; an async fn is timed until it settles). A
// throw or rejection is logged with its stack (the `describeError` option;
// server.js: logger.js's, which never prints the error's other own
// properties) and counted in `failures`, and
// the interval keeps running, unless the `isFatal(error)` option accepts it
// (server.js: an InvariantError): that one is rethrown, out of the interval
// callback or as an unhandled rejection, so the error policy
// (src/server/core/errors.js) ends the process as under a bare setInterval
// (5.26). timers() lists them for /api/diagnostics; a timer started any other
// way is not listed. It returns a cancel function; after stopAll() it starts
// nothing and returns null.
// intervalEvery(name, ms, fn, {unref}) is the bare fallback of a module built
// without a registry (a probe constructs one directly): a plain setInterval,
// unref'd the same way and never listed; it returns a cancel function too.
// Imports nothing: config arrives through the parameters (layering rule S2).

const PHASES = ["start", "stop", "flush"];

export function createLifecycle({
  logger = console,
  setInterval: startInterval = setInterval,
  clearInterval: endInterval = clearInterval,
  now = () => performance.now(),
  isFatal = () => false,
  describeError = (error) => (error instanceof Error ? error.stack || `${error.name}: ${error.message}` : String(error)),
} = {}) {
  const entries = new Map();
  const timers = new Map();
  let stopped = false;
  // A throwing predicate reads as "not fatal": the failure is logged instead.
  const fatal = (error) => {
    try {
      return Boolean(isFatal(error));
    } catch {
      return false;
    }
  };

  function every(name, ms, fn, { unref = true } = {}) {
    if (typeof name !== "string" || !name) throw new Error("lifecycle: a timer needs a name");
    if (timers.has(name)) throw new Error(`lifecycle: timer ${name} is already registered`);
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`lifecycle: timer ${name} needs a positive interval`);
    if (typeof fn !== "function") throw new Error(`lifecycle: timer ${name}'s step is not a function`);
    if (stopped) return null;
    const timer = { name, everyMs: ms, runs: 0, lastMs: null, maxMs: null, failures: 0, handle: null };
    const settle = (startedAt) => {
      const took = Math.max(0, now() - startedAt);
      timer.lastMs = took;
      timer.maxMs = timer.maxMs === null ? took : Math.max(timer.maxMs, took);
    };
    // A fatal error leaves as it came; anything else is logged and counted.
    const failed = (error) => {
      if (fatal(error)) throw error;
      timer.failures += 1;
      let text;
      try {
        text = describeError(error);
      } catch {
        text = String(error?.message ?? error);
      }
      logger.warn?.(`[lifecycle] every ${name} failed:`, text);
    };
    // Returns the settle promise of an async step: setInterval drops it, so a
    // fatal rejection stays unhandled (a test awaits it).
    timer.handle = startInterval(() => {
      timer.runs += 1;
      const startedAt = now();
      let result;
      try {
        result = fn();
      } catch (error) {
        settle(startedAt);
        failed(error);
        return undefined;
      }
      if (result && typeof result.then === "function") {
        return Promise.resolve(result).then(() => settle(startedAt), (error) => {
          settle(startedAt);
          failed(error);
        });
      }
      settle(startedAt);
      return undefined;
    }, ms);
    if (unref) timer.handle?.unref?.();
    timers.set(name, timer);
    return () => {
      if (timers.get(name) !== timer) return;
      endInterval(timer.handle);
      timers.delete(name);
    };
  }

  function clearTimers() {
    stopped = true;
    for (const timer of timers.values()) endInterval(timer.handle);
    timers.clear();
  }

  function orderOf(name, order, phase) {
    const value = typeof order === "object" && order !== null ? order[phase] : order;
    if (!Number.isFinite(value)) throw new Error(`lifecycle: ${name} has a ${phase} step but no ${phase} order`);
    return value;
  }

  function register({ name, order, start, stop, flush }) {
    if (typeof name !== "string" || !name) throw new Error("lifecycle: an entry needs a name");
    if (entries.has(name)) throw new Error(`lifecycle: ${name} is already registered`);
    const steps = { start, stop, flush };
    const entry = { name };
    for (const phase of PHASES) {
      if (steps[phase] === undefined) continue;
      if (typeof steps[phase] !== "function") throw new Error(`lifecycle: ${name}'s ${phase} is not a function`);
      const at = orderOf(name, order, phase);
      for (const other of entries.values()) {
        if (other[phase]?.order === at) {
          throw new Error(`lifecycle: ${name} and ${other.name} share ${phase} order ${at}`);
        }
      }
      entry[phase] = { order: at, run: steps[phase] };
    }
    entries.set(name, entry);
  }

  // The entries with a `phase` step, in that sequence's order.
  function sequence(phase, direction) {
    return [...entries.values()]
      .filter((entry) => entry[phase])
      .sort((a, b) => direction * (a[phase].order - b[phase].order));
  }

  function run(phase, direction, failed) {
    const results = new Map();
    for (const entry of sequence(phase, direction)) {
      try {
        results.set(entry.name, entry[phase].run());
      } catch (error) {
        logger.warn?.(failed(entry.name), error?.message || error);
        results.set(entry.name, undefined);
      }
    }
    return results;
  }

  return {
    register,
    every,
    // The every() timers, in registration order, for /api/diagnostics.
    timers: () => [...timers.values()].map(({ name, everyMs, runs, lastMs, maxMs, failures }) => ({ name, everyMs, runs, lastMs, maxMs, failures })),
    // The names in each sequence's order (the table the commit carries; a probe
    // can pin it).
    order: (phase) => sequence(phase, phase === "start" ? 1 : -1).map((entry) => entry.name),
    startAll: () => run("start", 1, (name) => `[lifecycle] start ${name} failed:`),
    // The same log line runShutdown's own steps write.
    stopAll: () => {
      clearTimers();
      return run("stop", -1, (name) => `[shutdown] ${name} failed:`);
    },
    flushAll: () => {
      run("flush", -1, (name) => `[lifecycle] flush ${name} failed:`);
    },
  };
}

// every()'s bare fallback (see the header): `name` is ignored.
export function intervalEvery(_name, ms, fn, { unref = true } = {}) {
  const handle = setInterval(fn, ms);
  if (unref) handle?.unref?.();
  return () => clearInterval(handle);
}
