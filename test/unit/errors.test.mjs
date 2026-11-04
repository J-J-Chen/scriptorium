// The error policy (phase 4 increment 4.10, decision D14): swallow(), the
// counters and installProcessHandlers' rules, on a fake process so nothing
// here touches the test runner's own handlers.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { beforeEach, test } from "node:test";
import {
  InvariantError, errorCounters, installProcessHandlers, resetErrorCounters, swallow,
} from "../../src/server/core/errors.js";

function recorder() {
  const lines = [];
  const at = (level) => (line) => lines.push([level, line]);
  return { lines, logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } };
}

function harness({ listening = true, shuttingDown = () => false, shutdownThrows = false } = {}) {
  const proc = new EventEmitter();
  const rec = recorder();
  const calls = { shutdown: [], exit: [], flush: 0 };
  const handlers = installProcessHandlers({
    logger: rec.logger,
    proc,
    isListening: () => listening,
    isShuttingDown: shuttingDown,
    flushAll: () => {
      calls.flush += 1;
    },
    exit: (code) => calls.exit.push(code),
    shutdown: (name, options) => {
      calls.shutdown.push([name, options]);
      if (shutdownThrows) throw new Error("shutdown blew up");
    },
  });
  return { proc, rec, calls, handlers };
}

beforeEach(() => resetErrorCounters());

test("swallow counts by tag, logs at its level (debug by default) and never throws", () => {
  const rec = recorder();
  swallow("alpha", new Error("first"), { logger: rec.logger });
  swallow("alpha", new Error("second"), { logger: rec.logger, level: "warn", context: "run r1 log write" });
  swallow("beta", "not an error", { logger: rec.logger, level: "bogus" });
  assert.deepEqual(rec.lines.map(([level]) => level), ["debug", "warn", "debug"]);
  assert.match(rec.lines[0][1], /^swallowed: Error: first/);
  assert.match(rec.lines[1][1], /^swallowed \(run r1 log write\): Error: second/);
  assert.equal(rec.lines[2][1], "swallowed: not an error");
  const throwing = { debug: () => { throw new Error("sink down"); } };
  assert.doesNotThrow(() => swallow("gamma", new Error("x"), { logger: throwing }));
  assert.deepEqual(errorCounters(), {
    unhandledRejections: 0, uncaughtExceptions: 0, invariants: 0, swallowed: { alpha: 2, beta: 1, gamma: 1 },
  });
});

test("an unhandledRejection after listen is logged and counted, and the server continues", () => {
  const h = harness();
  h.proc.emit("unhandledRejection", new Error("lost promise"));
  assert.deepEqual(h.calls.shutdown, []);
  assert.deepEqual(h.calls.exit, []);
  assert.equal(h.rec.lines.length, 1);
  assert.equal(h.rec.lines[0][0], "error");
  assert.match(h.rec.lines[0][1], /^unhandledRejection \(the server continues\): Error: lost promise/);
  assert.equal(errorCounters().unhandledRejections, 1);
  h.handlers.uninstall();
});

test("an unhandledRejection before listen ends the boot through the drained shutdown", () => {
  const h = harness({ listening: false });
  h.proc.emit("unhandledRejection", new Error("restore failed"));
  assert.deepEqual(h.calls.shutdown, [["boot-rejection", { reason: "boot-rejection", exitCode: 1 }]]);
  assert.deepEqual(h.calls.exit, []);
  assert.match(h.rec.lines[0][1], /^boot-rejection: Error: restore failed[\s\S]*; shutting down \(reason=boot-rejection\)$/);
  assert.equal(errorCounters().unhandledRejections, 1);
  h.handlers.uninstall();
});

test("an uncaughtException is fatal: shutdown(uncaughtException, reason uncaught-exception)", () => {
  const h = harness();
  h.proc.emit("uncaughtException", new TypeError("x is not a function"));
  assert.deepEqual(h.calls.shutdown, [["uncaughtException", { reason: "uncaught-exception", exitCode: 1 }]]);
  assert.equal(errorCounters().uncaughtExceptions, 1);
  h.handlers.uninstall();
});

test("an InvariantError is fatal on either channel, before or after listen", () => {
  for (const channel of ["uncaughtException", "unhandledRejection"]) {
    for (const listening of [true, false]) {
      resetErrorCounters();
      const h = harness({ listening });
      h.proc.emit(channel, new InvariantError("two owners for one pty"));
      assert.deepEqual(h.calls.shutdown, [["invariant", { reason: "invariant", exitCode: 1 }]], `${channel} listening=${listening}`);
      assert.deepEqual(errorCounters(), { unhandledRejections: 0, uncaughtExceptions: 0, invariants: 1, swallowed: {} });
      h.handlers.uninstall();
    }
  }
  assert.equal(new InvariantError("x").name, "InvariantError");
  assert.ok(new InvariantError("x") instanceof Error);
});

test("a second fatal error flushes the stores and exits 1 at once", () => {
  const h = harness();
  h.proc.emit("uncaughtException", new Error("first"));
  h.proc.emit("uncaughtException", new Error("second"));
  assert.equal(h.calls.shutdown.length, 1);
  assert.equal(h.calls.flush, 1);
  assert.deepEqual(h.calls.exit, [1]);
  assert.match(h.rec.lines.at(-1)[1], /while shutting down: flushing the stores and exiting now$/);
  h.handlers.uninstall();
});

test("a fatal error during a signal's drain hard-exits instead of starting a second shutdown", () => {
  const h = harness({ shuttingDown: () => true });
  h.proc.emit("unhandledRejection", new InvariantError("drain broke an invariant"));
  assert.deepEqual(h.calls.shutdown, []);
  assert.equal(h.calls.flush, 1);
  assert.deepEqual(h.calls.exit, [1]);
  h.handlers.uninstall();
});

test("isShuttingDown that throws (a binding not yet initialized) counts as not shutting down", () => {
  const h = harness({ shuttingDown: () => { throw new ReferenceError("Cannot access 'shuttingDown' before initialization"); } });
  h.proc.emit("uncaughtException", new Error("early"));
  assert.equal(h.calls.shutdown.length, 1);
  assert.deepEqual(h.calls.exit, []);
  h.handlers.uninstall();
});

test("a shutdown that throws flushes and exits 1", () => {
  const h = harness({ shutdownThrows: true });
  h.proc.emit("uncaughtException", new Error("boom"));
  assert.equal(h.calls.shutdown.length, 1);
  assert.equal(h.calls.flush, 1);
  assert.deepEqual(h.calls.exit, [1]);
  assert.match(h.rec.lines.at(-1)[1], /^shutdown threw \(Error: shutdown blew up/);
  h.handlers.uninstall();
});

test("uninstall removes both listeners; shutdown is required", () => {
  const h = harness();
  assert.equal(h.proc.listenerCount("unhandledRejection"), 1);
  assert.equal(h.proc.listenerCount("uncaughtException"), 1);
  h.handlers.uninstall();
  assert.equal(h.proc.listenerCount("unhandledRejection"), 0);
  assert.equal(h.proc.listenerCount("uncaughtException"), 0);
  assert.throws(() => installProcessHandlers({ proc: new EventEmitter() }), /shutdown is a function/);
});
