// The error policy (phase 4 increment 4.10, decision D14).
//
// - swallow(tag, err, {level = "debug", context}) is a deliberate catch: it
//   logs the error through the tag's logger at that level (debug is hidden at
//   the default info), prefixed by `context` when given, and counts it by tag,
//   so a swallowed failure still shows in errorCounters() and
//   /api/diagnostics' `errors` section.
// - InvariantError marks a state the code must never reach. One that reaches
//   the process handlers (thrown or rejected) ends the process through the
//   drained shutdown with exit code 1; launchd's KeepAlive restarts it.
// - installProcessHandlers({logger, shutdown, isListening, isShuttingDown,
//   flushAll, exit}) is the process-level policy:
//   - an unhandledRejection once isListening() (server.js: one macrotask after
//     the listen callback) is logged with its stack and counted, and the
//     server continues (Node's default would kill it without a shutdown,
//     dropping the debounced saves);
//   - one before that ends the boot: shutdown("boot-rejection",
//     {reason: "boot-rejection", exitCode: 1}), so a half-restored server never
//     keeps running silently;
//   - an uncaughtException, or an InvariantError on either channel, is fatal:
//     shutdown(<name>, {reason, exitCode: 1});
//   - a fatal error while a shutdown is already running (a second fatal, or
//     one during a signal's drain), or a shutdown that throws, runs flushAll()
//     synchronously and exits 1 at once.
//   `[shutdown] exit=… reason=<code>` names the reason (server.js runShutdown).
// - errorCounters() -> {unhandledRejections, uncaughtExceptions, invariants,
//   swallowed: {[tag]: n}}.
// Imports node built-ins and logger.js only (layering rule S2).
import { createLogger, describeError } from "./logger.js";

export class InvariantError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "InvariantError";
  }
}

const SWALLOW_LEVELS = Object.freeze(["debug", "info", "warn", "error"]);
const counts = { unhandledRejections: 0, uncaughtExceptions: 0, invariants: 0 };
const swallowed = new Map();
const swallowLoggers = new Map();

function loggerFor(tag) {
  let logger = swallowLoggers.get(tag);
  if (!logger) {
    logger = createLogger(tag);
    swallowLoggers.set(tag, logger);
  }
  return logger;
}

// Never throws: it runs inside catch blocks and promise handlers.
export function swallow(tag, err, { level = "debug", logger, context } = {}) {
  try {
    const name = typeof tag === "string" && tag ? tag : "unknown";
    swallowed.set(name, (swallowed.get(name) ?? 0) + 1);
    const sink = logger ?? loggerFor(name);
    const what = typeof context === "string" && context ? ` (${context})` : "";
    sink[SWALLOW_LEVELS.includes(level) ? level : "debug"](`swallowed${what}: ${describeError(err)}`);
  } catch {
    /* a log line never throws out of a catch block */
  }
}

export function errorCounters() {
  return { ...counts, swallowed: Object.fromEntries([...swallowed].sort(([a], [b]) => a.localeCompare(b))) };
}

// Unit tests only: a fresh tally.
export function resetErrorCounters() {
  counts.unhandledRejections = 0;
  counts.uncaughtExceptions = 0;
  counts.invariants = 0;
  swallowed.clear();
}

export function installProcessHandlers({
  logger = createLogger("process"),
  shutdown,
  isListening = () => true,
  isShuttingDown = () => false,
  flushAll = () => {},
  exit = (code) => process.exit(code),
  proc = process,
} = {}) {
  if (typeof shutdown !== "function") throw new Error("installProcessHandlers: shutdown is a function");
  let fatalStarted = false;

  const shuttingDown = () => {
    try {
      return Boolean(isShuttingDown());
    } catch {
      return false;
    }
  };

  // The drain cannot be trusted any more: write what the stores hold, then go.
  const hardExit = (what) => {
    logger.error(`${what} while shutting down: flushing the stores and exiting now`);
    try {
      flushAll();
    } catch (error) {
      logger.error(`the final flush failed: ${describeError(error)}`);
    }
    exit(1);
  };

  const fatal = (name, reason, error) => {
    if (fatalStarted || shuttingDown()) {
      hardExit(`${name}: ${describeError(error)}`);
      return;
    }
    fatalStarted = true;
    logger.error(`${name}: ${describeError(error)}; shutting down (reason=${reason})`);
    try {
      shutdown(name, { reason, exitCode: 1 });
    } catch (shutdownError) {
      hardExit(`shutdown threw (${describeError(shutdownError)})`);
    }
  };

  const onRejection = (error) => {
    if (error instanceof InvariantError) {
      counts.invariants += 1;
      fatal("invariant", "invariant", error);
      return;
    }
    counts.unhandledRejections += 1;
    if (!isListening()) {
      fatal("boot-rejection", "boot-rejection", error);
      return;
    }
    logger.error(`unhandledRejection (the server continues): ${describeError(error)}`);
  };

  const onException = (error) => {
    if (error instanceof InvariantError) {
      counts.invariants += 1;
      fatal("invariant", "invariant", error);
      return;
    }
    counts.uncaughtExceptions += 1;
    fatal("uncaughtException", "uncaught-exception", error);
  };

  proc.on("unhandledRejection", onRejection);
  proc.on("uncaughtException", onException);
  return {
    uninstall() {
      proc.off("unhandledRejection", onRejection);
      proc.off("uncaughtException", onException);
    },
  };
}
