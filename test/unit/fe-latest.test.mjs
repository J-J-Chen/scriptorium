// createLatestResource (phase 4 increment 4.30, public/js/core/latest.js): a
// newer load aborts the one in flight and the superseded result or error is
// dropped; cancel() fences without starting a load; a current load's value
// resolves and its error rejects. probe:linear-fresh and the workspace probes
// are the oracle for its callers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLatestResource } from "../../public/js/core/latest.js";

// A fetcher whose loads the test settles by hand, recording each signal.
function manualFetcher() {
  const loads = [];
  const fetcher = (signal, ...args) =>
    new Promise((resolve, reject) => {
      const entry = { signal, args, resolve, reject };
      loads.push(entry);
      signal.addEventListener("abort", () => {
        entry.aborted = true;
      });
    });
  return { loads, fetcher };
}

test("a load resolves its value with superseded false and passes its args", async () => {
  const { loads, fetcher } = manualFetcher();
  const resource = createLatestResource(fetcher);
  const pending = resource.load("acme", 2);
  assert.deepEqual(loads[0].args, ["acme", 2]);
  assert.equal(loads[0].signal.aborted, false);
  loads[0].resolve({ items: 3 });
  assert.deepEqual(await pending, { superseded: false, value: { items: 3 } });
});

test("a newer load aborts the one in flight; the old value is dropped even if it arrives", async () => {
  const { loads, fetcher } = manualFetcher();
  const resource = createLatestResource(fetcher);
  const first = resource.load();
  const second = resource.load();
  assert.equal(loads[0].signal.aborted, true);
  assert.equal(loads[1].signal.aborted, false);
  loads[1].resolve("new");
  loads[0].resolve("old (a fetcher that ignored its signal)");
  assert.deepEqual(await first, { superseded: true });
  assert.deepEqual(await second, { superseded: false, value: "new" });
});

test("a superseded load's error is dropped; a current load's error rejects", async () => {
  const { loads, fetcher } = manualFetcher();
  const resource = createLatestResource(fetcher);
  const first = resource.load();
  const second = resource.load();
  loads[0].reject(new DOMException("The operation was aborted.", "AbortError"));
  assert.deepEqual(await first, { superseded: true });
  loads[1].reject(new Error("upstream 502"));
  await assert.rejects(second, /upstream 502/);
});

test("cancel() aborts the load in flight and drops its answer without starting one", async () => {
  const { loads, fetcher } = manualFetcher();
  const resource = createLatestResource(fetcher);
  const pending = resource.load();
  resource.cancel();
  assert.equal(loads[0].signal.aborted, true);
  assert.equal(loads.length, 1);
  loads[0].resolve("stale snapshot");
  assert.deepEqual(await pending, { superseded: true });
  resource.cancel();
  const next = resource.load();
  loads[1].resolve("fresh");
  assert.deepEqual(await next, { superseded: false, value: "fresh" });
});

test("a load that finished first is not aborted by a later one, and a sync throw rejects", async () => {
  const { loads, fetcher } = manualFetcher();
  const resource = createLatestResource(fetcher);
  const first = resource.load();
  loads[0].resolve("done");
  assert.deepEqual(await first, { superseded: false, value: "done" });
  resource.load();
  assert.equal(loads[0].aborted, undefined, "a settled load's signal is never aborted");
  const throwing = createLatestResource(() => {
    throw new Error("bad args");
  });
  await assert.rejects(throwing.load(), /bad args/);
});
