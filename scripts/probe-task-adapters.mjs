// WAKE task-adapters probe (design §Ingestion) — the activity-cursor layer that
// makes a deferred task wake on real source activity. Two levels, server-free:
//   * pure extractors + dispatch + FAIL-OPEN (a miss/throw/dark source -> null,
//     never a silent drop), health mapping;
//   * integration: a store DRIVEN by createTaskAdapters over a mutable fixture
//     cache — a slept slack task wakes when the cache's cursor advances past its
//     watermark; a delegated-agent wait ignores the terminal's activity and
//     returns on its backstop; the subscription registry dedupes the watch set.
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTaskStore } from "../task-store.js";
import {
  createTaskAdapters,
  slackActivityTs,
  linearActivityTs,
  gmailActivityTs,
  agentActivityTs,
  healthFrom,
} from "../task-adapters.js";
import { check, finish } from "./probe-lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(__dirname, "..", ".probe-adapters-tmp");
fsSync.rmSync(TMP, { recursive: true, force: true });
fsSync.mkdirSync(TMP, { recursive: true });

// ===========================================================================
// pure extractors
// ===========================================================================
{
  const slackCache = { notifications: [{ id: "C1", latestTs: "1500.000000" }, { id: "C2", createdAt: "2026-07-14T09:00:00Z" }] };
  check("slackActivityTs: latestTs (float sec) -> ms", slackActivityTs(slackCache, "C1") === 1_500_000);
  check("slackActivityTs: createdAt fallback", slackActivityTs(slackCache, "C2") === Date.parse("2026-07-14T09:00:00Z"));
  check("slackActivityTs: ref not in cache -> null (fail-open)", slackActivityTs(slackCache, "nope") === null);

  // ENTITY-LEVEL join (the fix): linear keys on issue `identifier`, and a new
  // comment is a NEW notification (new id) with the SAME identifier + a newer ts,
  // so the cursor is the MAX over the issue's notifications. A per-notification-id
  // join would never advance (Codex's P1). Only createdAt is in the cache.
  const linearCache = {
    notifications: [
      { id: "n1", identifier: "ACME-1", createdAt: "2026-07-10T00:00:00Z" },
      { id: "n2", identifier: "ACME-1", createdAt: "2026-07-14T10:00:00Z" }, // newer comment, same issue
      { id: "n3", identifier: "ACME-2", updatedAt: "2026-07-12T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
    ],
  };
  check("linearActivityTs: MAX over an issue's notifications (later comment advances)", linearActivityTs(linearCache, "ACME-1") === Date.parse("2026-07-14T10:00:00Z"));
  check("linearActivityTs: prefers updatedAt when present", linearActivityTs(linearCache, "ACME-2") === Date.parse("2026-07-12T00:00:00Z"));
  check("linearActivityTs: issue not in cache -> null", linearActivityTs(linearCache, "ACME-9") === null);

  // gmail keys on threadId; a later message is a new notification w/ the same
  // threadId + newer createdAt (max = last-message ts). createdAt is an ISO STRING
  // in production (new Date(internalDate).toISOString()) — the numeric fixture
  // that used to be here MASKED that num() returns null for ISO (dead cursor).
  const gmailCache = {
    notifications: [
      { id: "m1", threadId: "T1", createdAt: "2026-07-10T12:00:00.000Z" }, // production ISO shape
      { id: "m2", threadId: "T1", createdAt: "2026-07-11T08:00:00.000Z" }, // later message, same thread
      { id: "m3", threadId: "T2", createdAt: 1_700_000_000_000 }, // defensive numeric fallback
    ],
  };
  check("gmailActivityTs: MAX over a thread's messages, ISO parsed (production shape)", gmailActivityTs(gmailCache, "T1") === Date.parse("2026-07-11T08:00:00.000Z"));
  check("gmailActivityTs: numeric epoch fallback -> ms", gmailActivityTs(gmailCache, "T2") === 1_700_000_000_000);
  check("gmailActivityTs: thread not in cache -> null", gmailActivityTs(gmailCache, "T9") === null);

  check("agentActivityTs: reads session.activity.updatedAt", agentActivityTs({ activity: { updatedAt: "2026-07-14T11:00:00Z" } }) === Date.parse("2026-07-14T11:00:00Z"));
  check("agentActivityTs: no session -> null", agentActivityTs(null) === null);
  check("agentActivityTs: no activity -> null", agentActivityTs({}) === null);
}

// ===========================================================================
// health mapping
// ===========================================================================
{
  check("healthFrom: not configured -> connected", healthFrom({ configured: false }).state === "connected");
  check("healthFrom: clean -> connected", healthFrom({ configured: true, notifications: [] }).state === "connected");
  check("healthFrom: auth error -> auth-expired", healthFrom({ configured: true, error: "token grant expired" }).state === "auth-expired");
  check("healthFrom: other error -> degraded", healthFrom({ configured: true, error: "network reset" }).state === "degraded");
}

// ===========================================================================
// createTaskAdapters — dispatch + fail-open
// ===========================================================================
{
  let slack = { notifications: [{ id: "C1", latestTs: "2000.0" }] };
  const terminals = new Map([["term7", { activity: { updatedAt: "2026-07-14T12:00:00Z" } }]]);
  const adapters = createTaskAdapters({
    readSlack: () => slack,
    readLinear: () => ({ notifications: [] }),
    readGmail: () => ({ notifications: [] }),
    getTerminal: (id) => terminals.get(id),
  });
  check("getActivityTs: dispatches slack", adapters.getActivityTs({ source: "slack", key: "C1" }) === 2_000_000);
  check("getActivityTs: dispatches agent via getTerminal", adapters.getActivityTs({ source: "agent", key: "term7" }) === Date.parse("2026-07-14T12:00:00Z"));
  check("getActivityTs: unknown source -> null", adapters.getActivityTs({ source: "carrier-pigeon", key: "x" }) === null);
  check("getActivityTs: gcal (no cursor) -> null", adapters.getActivityTs({ source: "gcal", key: "e1" }) === null);
  check("getActivityTs: null ref -> null", adapters.getActivityTs(null) === null);
  check("getActivityTs: missing key -> null", adapters.getActivityTs({ source: "slack" }) === null);
  check("getActivityTs: agent with no terminal -> null", adapters.getActivityTs({ source: "agent", key: "gone" }) === null);

  const throwing = createTaskAdapters({ readSlack: () => { throw new Error("cache exploded"); } });
  check("getActivityTs: a throwing reader -> null (fail-open, inv 14)", throwing.getActivityTs({ source: "slack", key: "C1" }) === null);
  check("health: throwing reader -> degraded (never throws)", throwing.health("slack").state === "degraded");
  check("health: agent -> connected", adapters.health("agent").state === "connected");

  const directCalls = [];
  let directMode = "hit";
  const managedStringKey =
    '["slack-message-watch",1,"T1","U1","C1",null,"1700000000.000001"]';
  const structured = createTaskAdapters({
    readSlack: () => slack,
    isSlackActivityRef: (key) => key === managedStringKey,
    getSlackActivityTs: (key) => {
      directCalls.push(key);
      if (directMode === "throw") throw new Error("message cache exploded");
      return directMode === "hit" ? 2_500_000 : null;
    },
  });
  const threadRef = { conversationId: "C1", threadTs: "1700000000.000001" };
  check(
    "structured Slack refs consult the injected exact message/thread cursor first",
    structured.getActivityTs({ source: "slack", key: threadRef }) === 2_500_000 &&
      directCalls.length === 1 && directCalls[0] === threadRef,
  );
  directMode = "miss";
  check(
    "a cold exact Slack cursor stays quiet instead of using unrelated conversation activity",
    structured.getActivityTs({ source: "slack", key: threadRef }) === null,
  );
  directMode = "throw";
  check(
    "a throwing exact Slack cursor fails open to null instead of false-waking",
    structured.getActivityTs({ source: "slack", key: threadRef }) === null,
  );
  directMode = "hit";
  check(
    "a manager-owned scalar Slack key uses the injected exact cursor reader",
    structured.getActivityTs({ source: "slack", key: managedStringKey }) === 2_500_000 &&
      directCalls.at(-1) === managedStringKey,
  );
  // Even a pathological notification-cache id collision cannot make a dark
  // exact watch fall through to conversation-wide activity.
  slack.notifications.push({ id: managedStringKey, latestTs: "9000.0" });
  directMode = "miss";
  check(
    "a dark manager-owned scalar key never falls back to the legacy Slack cache",
    structured.getActivityTs({ source: "slack", key: managedStringKey }) === null,
  );
  directMode = "throw";
  check(
    "a throwing manager-owned scalar cursor fails open without legacy fallback",
    structured.getActivityTs({ source: "slack", key: managedStringKey }) === null,
  );
  const callsBeforeLegacy = directCalls.length;
  check(
    "legacy scalar Slack conversation refs retain their notification-cache path",
    structured.getActivityTs({ source: "slack", key: "C1" }) === 2_000_000 && directCalls.length === callsBeforeLegacy,
  );
}

// ===========================================================================
// 3.5: the registry (plugin-core.js tasks.registerActivitySource) dispatches
// exactly as the old hand-built map did, over the same fixtures and refs
// ===========================================================================
{
  const slack = { notifications: [{ id: "C1", latestTs: "2000.0" }, { id: "C2", createdAt: "2026-07-14T09:00:00Z" }] };
  const linear = { notifications: [{ id: "n1", identifier: "ACME-1", createdAt: "2026-07-10T00:00:00Z" }] };
  const gmail = { notifications: [{ id: "m1", threadId: "T1", createdAt: "2026-07-11T08:00:00.000Z" }] };
  const terminals = new Map([["term7", { activity: { updatedAt: "2026-07-14T12:00:00Z" } }]]);
  const managed = '["slack-message-watch",1,"T1","U1","C1",null,"1700000000.000001"]';
  let exactMode = "hit";
  const exact = (key) => {
    if (exactMode === "throw") throw new Error("exact cache exploded");
    return exactMode === "hit" ? (typeof key === "string" ? 3_000_000 : 2_500_000) : null;
  };
  const isRef = (key) => {
    if (key === "THROW") throw new Error("discriminator exploded");
    return key === managed;
  };
  // The old wiring (server.js before 3.5).
  const legacy = createTaskAdapters({
    readSlack: () => slack, readLinear: () => linear, readGmail: () => gmail,
    getTerminal: (id) => terminals.get(id), isSlackActivityRef: isRef, getSlackActivityTs: exact,
  });
  // server.js's registrations since 3.5, as the registry hands them over.
  const registry = new Map([
    ["slack", { read: () => slack, extract: slackActivityTs, isActivityRef: isRef, getActivityTs: exact }],
    ["linear", { read: () => linear, extract: linearActivityTs }],
    ["gmail", { read: () => gmail, extract: gmailActivityTs }],
  ]);
  const registered = createTaskAdapters({ sources: () => registry, getTerminal: (id) => terminals.get(id) });
  const refs = [
    { source: "slack", key: "C1" }, { source: "slack", key: "C2" }, { source: "slack", key: "nope" },
    { source: "slack", key: managed }, { source: "slack", key: "THROW" },
    { source: "slack", key: { conversationId: "C1", threadTs: "1700000000.000001" } },
    { source: "linear", key: "ACME-1" }, { source: "linear", key: "ACME-9" }, { source: "linear", key: { identifier: "ACME-1" } },
    { source: "gmail", key: "T1" }, { source: "gmail", key: "T9" },
    { source: "agent", key: "term7" }, { source: "agent", key: "gone" },
    { source: "gcal", key: "e1" }, { source: "manual", key: "x" }, { source: "slack" }, null,
  ];
  const mismatches = [];
  for (const mode of ["hit", "miss", "throw"]) {
    exactMode = mode;
    for (const ref of refs) {
      const a = legacy.getActivityTs(ref);
      const b = registered.getActivityTs(ref);
      if (a !== b) mismatches.push({ mode, ref, legacy: a, registered: b });
    }
  }
  check("registry dispatch equals the old map's for every ref and exact-cursor mode (hit, miss, throw)",
    mismatches.length === 0, JSON.stringify(mismatches));
  check("health and the source list are unchanged",
    ["slack", "linear", "gmail", "agent", "gcal"].every((s) => JSON.stringify(legacy.health(s)) === JSON.stringify(registered.health(s)))
      && registered.sources.join() === "slack,linear,gmail,agent" && legacy.sources.join() === "slack,linear,gmail,agent");
  registry.delete("gmail");
  check("the registry is read at each call: a withdrawn source reads null at once",
    registered.getActivityTs({ source: "gmail", key: "T1" }) === null && registered.sources.join() === "slack,linear,agent");
}

// ===========================================================================
// integration — a store DRIVEN by the adapters over a MUTABLE fixture cache
// ===========================================================================
{
  // mutable fixtures the adapters read live
  const slack = { notifications: [{ id: "C1", latestTs: "1500.0" }] }; // -> 1_500_000
  const exactSlack = new Map([["C3:1700000000.000003", 1_700_000_000_003]]);
  const linear = { notifications: [{ id: "ln1", identifier: "ACME-9", createdAt: "2026-07-14T09:00:00.000Z" }] };
  const terminals = new Map([["term7", { activity: { updatedAt: "2026-07-14T09:00:00Z" } }]]);
  const adapters = createTaskAdapters({
    readSlack: () => slack,
    readLinear: () => linear,
    readGmail: () => ({ notifications: [] }),
    getTerminal: (id) => terminals.get(id),
    getSlackActivityTs: (ref) => exactSlack.get(`${ref.conversationId}:${ref.threadTs || ref.ts}`) ?? null,
  });
  let t = new Date(2026, 6, 14, 9, 0, 0).getTime();
  const store = createTaskStore({
    stateDir: path.join(TMP, "integ"),
    now: () => t,
    getActivityTs: adapters.getActivityTs,
    config: { saveDebounceMs: 5 },
  });

  // 1) slack watermark wake: sleep a task referencing C1; its watermark is
  //    captured from the live cursor; advancing the cursor wakes it EARLY.
  const s = store.capture({ title: "reply in #api thread", sourceRef: { source: "slack", key: "C1" } }).id;
  store.sleep(s, { date: t + 30 * 24 * 3600e3 }); // date far out — only the watermark can wake it
  check("watermark captured from the live slack cursor at sleep", store.get(s).trigger.watermark === 1_500_000);
  store.sweep();
  check("no wake while the slack cursor is unchanged", store.get(s).state === "asleep");
  slack.notifications[0].latestTs = "1600.0"; // someone replied -> cursor advances to 1_600_000
  store.sweep();
  check("slack cursor advancing past the watermark WAKES the task (inv: newTs>watermark)", store.get(s).state === "tray" && store.get(s).surfaceReason === "watermark");

  // 1a) an explicitly watched message/thread is not dependent on the unread
  // notification cache: watch() captures the message-service cursor and a later
  // reply resurfaces the dormant watch. Using the root ts as threadTs also covers
  // a zero-reply message that later becomes a thread.
  const threadRef = { conversationId: "C3", threadTs: "1700000000.000003" };
  const watched = store.watch({ title: "single message may become a thread", sourceRef: { source: "slack", key: threadRef } }).id;
  check(
    "a structured Slack watch captures the injected exact message/thread watermark",
    store.get(watched).state === "dropped" && store.get(watched).trigger.watermark === 1_700_000_000_003,
  );
  exactSlack.set("C3:1700000000.000003", 1_700_000_005_000); // first reply / later reply
  store.sweep();
  check(
    "exact structured Slack activity resurfaces a watched single message/thread",
    store.get(watched).state === "tray" && store.get(watched).surfaceReason === "resurface",
  );

  // 1b) linear ENTITY-level wake: a NEW comment is a new notification id with the
  //     SAME issue identifier + a newer createdAt — the max advances past the
  //     watermark and wakes the task (the per-notification-id join never would).
  const ln = store.capture({ title: "respond on ACME-9", sourceRef: { source: "linear", key: "ACME-9" } }).id;
  store.sleep(ln, { date: t + 30 * 24 * 3600e3 }); // far date — only the cursor can wake it
  check("linear watermark captured from the issue's latest notification", store.get(ln).trigger.watermark === Date.parse("2026-07-14T09:00:00.000Z"));
  store.sweep();
  check("no linear wake while the issue is unchanged", store.get(ln).state === "asleep");
  linear.notifications.push({ id: "ln2", identifier: "ACME-9", createdAt: "2026-07-14T15:00:00.000Z" }); // new comment, NEW id
  store.sweep();
  check("a NEW comment (new notif id, same issue) WAKES the linear task (entity-level cursor)", store.get(ln).state === "tray" && store.get(ln).surfaceReason === "watermark");

  // 2) dark source fail-open: a ref not in the cache never wakes early; the date
  //    backstop still fires.
  const d = store.capture({ title: "ping unknown thread", sourceRef: { source: "slack", key: "GONE" } }).id;
  store.sleep(d, { date: t + 1000 });
  store.sweep();
  check("a dark-source (uncached) ref does NOT wake early", store.get(d).state === "asleep");
  t += 2000; // past the date backstop
  store.sweep();
  check("the date backstop still fires for a dark-source ref (fail-open, nothing rots)", store.get(d).state === "tray" && store.get(d).surfaceReason === "date");

  // 3) delegated agent: wait(who=agent) captures the terminal's cursor, but an
  //    agent terminal's activity never wakes it (2026-10-08: the user's own
  //    typing moves that cursor as often as the agent; the agent's "Work
  //    completed" card covers its completion). It returns on its backstop.
  const a = store.capture({ title: "wt-migrate probe sweep", sourceRef: { source: "agent", key: "term7" } }).id;
  const backstopA = t + 30 * 24 * 3600e3;
  store.wait(a, { who: "term7", backstop: backstopA });
  check("wait captured the agent's cursor as watermark", store.get(a).trigger.watermark === Date.parse("2026-07-14T09:00:00Z"));
  store.sweep();
  check("wait stays dormant while the agent is quiet", store.get(a).state === "waiting");
  terminals.get("term7").activity.updatedAt = "2026-07-14T09:30:00Z"; // agent finished / the user typed
  store.sweep();
  check("the agent terminal's activity does NOT wake the wait (date/backstop only)", store.get(a).state === "waiting");
  const savedT = t;
  t = backstopA;
  store.sweep();
  check("the agent wait returns on its backstop", store.get(a).state === "tray" && store.get(a).surfaceReason === "backstop");
  t = savedT;

  // 4) subscription registry: deduped watch set, dormant refs only, pinned by
  //    existence. (s just woke -> tray, so it's no longer watching; d woke too.)
  const another = store.capture({ title: "second task, same C1 thread", sourceRef: { source: "slack", key: "C1" } }).id;
  store.sleep(another, { date: t + 10 * 24 * 3600e3, watermark: 1_600_000 });
  const s2 = store.capture({ title: "third, C1 again", sourceRef: { source: "slack", key: "C1" } }).id;
  store.sleep(s2, { date: t + 10 * 24 * 3600e3, watermark: 1_550_000 });
  const subs = store.subscriptions();
  const c1 = subs.find((x) => x.source === "slack" && x.key === "C1");
  check("subscriptions dedupes many tasks about one ref into a single watch", c1 && c1.count === 2);
  check("subscriptions carries the MIN watermark (earliest waker)", c1.watermark === 1_550_000);
  check("subscriptions excludes AWAKE items (only dormant refs are watching)", !subs.some((x) => x.key === "C1" && x.count > 2));
  void [another, s2];
}

fsSync.rmSync(TMP, { recursive: true, force: true });
finish("probe-task-adapters");
