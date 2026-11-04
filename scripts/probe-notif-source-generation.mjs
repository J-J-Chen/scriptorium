#!/usr/bin/env node
// A source identity teardown must fence asynchronous work launched by the old
// owner. In particular, an external connector yields while reconciling; without
// the generation check it can resume after forgetSource() and repopulate the
// namespace with the previous viewer's cards.

import fsSync from "node:fs";

import { createNotificationStore } from "../notification-store.js";
import { check, finish, sleep } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate, label) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`${label} timed out`);
}

const stateDir = tmpDir("notif-source-generation");
const store = createNotificationStore({
  stateDir,
  osNotify: async () => ({ ok: true }),
  config: { degradedGraceMs: 0, wakeSettleMs: 0 },
});

try {
  const oldStarted = deferred();
  const releaseOld = deferred();
  const response = [{ localId: "same", ts: 1_000, raw: { viewer: "new" } }];
  let first = true;

  store.ingest("slack", [
    { localId: "same", ts: 1_000, raw: { viewer: "old-live" } },
  ]);
  store.ingest("linear", [{ localId: "keep", ts: 1_000 }]);
  store.registerConnector({
    source: "slack",
    reconcile: async () => {
      if (first) {
        first = false;
        oldStarted.resolve();
        await releaseOld.promise;
        return [{ localId: "same", ts: 1_000, raw: { viewer: "old-captured" } }];
      }
      return response;
    },
  });

  store.bump("slack");
  await oldStarted.promise;
  const forgotten = store.forgetSource("slack", "identity-changed");
  releaseOld.resolve();
  await sleep(20);

  check(
    "forgetSource fences an old-owner reconcile already in flight",
    forgotten.live === 1 &&
      store.list({ source: "slack" }).length === 0 &&
      store.get("linear:keep")?.state === "unread",
    JSON.stringify({
      forgotten,
      slack: store.list({ source: "slack" }).map((entity) => entity.raw),
      linear: store.get("linear:keep")?.state || null,
    }),
  );

  store.bump("slack");
  const reborn = await waitUntil(
    () => store.get("slack:same"),
    "new-owner reconcile",
  );
  check(
    "a reconcile launched after the identity fence may repopulate the source",
    reborn.state === "unread" && reborn.raw?.viewer === "new",
    JSON.stringify({ state: reborn.state, raw: reborn.raw }),
  );

  // The same fence applies to the failure path: an old owner's delayed error
  // must not mark the newly-reset source degraded.
  const failureStarted = deferred();
  const releaseFailure = deferred();
  store.registerConnector({
    source: "gmail",
    reconcile: async () => {
      failureStarted.resolve();
      await releaseFailure.promise;
      throw new Error("old-owner failure");
    },
  });
  store.bump("gmail");
  await failureStarted.promise;
  store.forgetSource("gmail", "identity-changed");
  releaseFailure.resolve();
  await sleep(20);
  check(
    "a fenced old-owner failure cannot degrade the reset source",
    store.get("system:degraded:gmail") == null,
    JSON.stringify(
      store.list({ source: "system" }).map((entity) => entity.id),
    ),
  );
} finally {
  store.shutdown();
  fsSync.rmSync(stateDir, { recursive: true, force: true });
}

finish("probe-notif-source-generation");
