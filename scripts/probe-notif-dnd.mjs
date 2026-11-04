// Source-scoped DND contract: Slack, Linear, Gmail, GCal, and Reviews can be silenced
// independently without filtering their unread entities out of the store. Config patches
// deep-merge, suppressed activity still reaches subscribers/counts, disabling
// DND does not replay old activity, and the persisted policy survives restart.
// The DND list itself comes from the server (3.5): the policy frame's
// dndSourceIds (plugin-core.js: core's bells, then every manifest's), which
// must equal, as a set, the five the FE falls back to for an old server
// (public/js/notifications/dnd.js NOTIFICATION_DND_SOURCES, read from source:
// no third copy here). dnd.js itself is imported in-process (its DOM-bound
// toasts.js import stubbed, `window` an EventTarget) to prove it applies the
// served list: a sixth id, and its fallback for a missing or malformed one.
import {
  bootNotifServer,
  connectNotif,
  getConfig,
  listNotifs,
  setConfig,
  sourceCache,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { createNotificationStore } from "../notification-store.js";
import fsSync from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";

// The FE's old-server fallback list, parsed from dnd.js (not exported).
const FE_DND_SOURCE = fsSync.readFileSync(
  new URL("../public/js/notifications/dnd.js", import.meta.url),
  "utf8",
);
const FE_FALLBACK_MATCH = FE_DND_SOURCE.match(
  /const NOTIFICATION_DND_SOURCES = Object\.freeze\(\[([^\]]*)\]\)/,
);
const FE_FALLBACK_SOURCES = new Set(
  [...(FE_FALLBACK_MATCH?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]),
);
check(
  "dnd.js keeps its old-server fallback list (five sources)",
  FE_FALLBACK_SOURCES.size === 5,
  JSON.stringify([...FE_FALLBACK_SOURCES]),
);

// dnd.js in Node: toasts.js (DOM-bound) becomes a no-op, `window` an EventTarget.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./toasts.js" && context.parentURL?.endsWith("/public/js/notifications/dnd.js")) {
      return { url: "data:text/javascript,export function dismissNotificationsForSource() {}", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
globalThis.window ??= new EventTarget();
const feDnd = await import("../public/js/notifications/dnd.js");
{
  const FIVE = [...FE_FALLBACK_SOURCES];
  const sources = Object.fromEntries([...FIVE, "acme-feed"].map((id) => [id, true]));
  const applied = (epoch, extra) => feDnd.applyNotificationDndPolicy({ epoch, revision: 1, sources, ...extra });
  const on = (id) => feDnd.notificationSourceDndState(id).enabled === true;
  applied("fe-served", { dndSourceIds: [...FIVE, "acme-feed"] });
  check("dnd.js applies the served dndSourceIds (a sixth id's DND is set)",
    on("acme-feed") && FIVE.every(on), JSON.stringify(feDnd.notificationSourceDndState("acme-feed")));
  for (const [name, extra] of [["missing", {}], ["malformed", { dndSourceIds: ["slack", 7] }], ["non-array", { dndSourceIds: "slack" }]]) {
    applied(`fe-${name.replace(/ /g, "-")}`, extra);
    check(`dnd.js falls back to its five for a ${name} dndSourceIds (the sixth stays off)`,
      !on("acme-feed") && FIVE.every(on), JSON.stringify(feDnd.notificationSourceDndState("acme-feed")));
  }
}

// Both set from the first policy frame's dndSourceIds (below), before hello.
let DND_SOURCES = [];
let SUBS = [];

const dndEnabled = (config, source) => config?.dnd?.sources?.[source] === true;

const samePolicyToken = (left, right) =>
  left?.epoch === right?.epoch && left?.revision === right?.revision;

const policyMatchesConfig = (policy, config) =>
  Array.isArray(policy?.dndSourceIds) &&
  policy.dndSourceIds.length === DND_SOURCES.length &&
  DND_SOURCES.every((source) => policy.dndSourceIds.includes(source)) &&
  policy?.epoch === config?.dnd?.epoch &&
  policy?.revision === config?.dnd?.revision &&
  DND_SOURCES.every((source) =>
    policy?.sources?.[source] === dndEnabled(config, source)) &&
  DND_SOURCES.every((source) => {
    const expected = config?.dnd?.suppressedThrough?.[source];
    const actual = policy?.suppressedThrough?.[source];
    return expected == null ? actual == null : samePolicyToken(actual, expected);
  });

// A native fire can be queued behind an earlier operation for the same id.
// A DND interval before that queue advances must retire the waiting fire even
// if DND has already been disabled again when the operation starts.
const queuedDir = tmpDir("notif-dnd-queued");
let releaseFirstFire;
const firstFireGate = new Promise((resolve) => { releaseFirstFire = resolve; });
let nativeFireCount = 0;
let queuedPolicy = {
  suppressed: false,
  epoch: "queued-policy",
  revision: 1,
  suppressedThrough: null,
};
const queuedStore = createNotificationStore({
  stateDir: queuedDir,
  now: () => 10_000,
  getAlertPolicy: () => queuedPolicy,
  osNotify: async () => {
    nativeFireCount += 1;
    if (nativeFireCount === 1) await firstFireGate;
    return { ok: true };
  },
  osRemove: async () => ({ ok: true }),
});
try {
  queuedStore.ingest("slack", [{ localId: "queued", priority: "action", ts: 1000 }]);
  await sleep(0);
  queuedStore.ingest("slack", [{ localId: "queued", priority: "action", ts: 2000 }]);
  await sleep(0);
  queuedPolicy = {
    suppressed: false,
    epoch: "queued-policy",
    revision: 3,
    suppressedThrough: { epoch: "queued-policy", revision: 2 },
  };
  releaseFirstFire();
  await sleep(20);
  check(
    "DND recheck retires a native alert that was waiting in the per-id queue",
    nativeFireCount === 1,
    `native fires=${nativeFireCount}`,
  );
  queuedPolicy = {
    suppressed: false,
    epoch: "replacement-policy",
    revision: 0,
    suppressedThrough: { epoch: "queued-policy", revision: Number.MAX_SAFE_INTEGER },
  };
  queuedStore.ingest("slack", [{ localId: "queued", priority: "action", ts: 3000 }]);
  await sleep(20);
  check(
    "an older epoch's watermark cannot suppress a newly-authorized native alert",
    nativeFireCount === 2,
    `native fires=${nativeFireCount}`,
  );
} finally {
  releaseFirstFire();
  queuedStore.shutdown();
  fsSync.rmSync(queuedDir, { recursive: true, force: true });
}

function slackCard(id, latestTs, title) {
  return {
    id,
    type: "im",
    direct: true,
    title,
    summary: `${title} body`,
    latestTs,
    ref: { conversationId: id, threadTs: null, ts: latestTs },
  };
}

function linearCard(id, createdAt, title) {
  return {
    id,
    type: "issueAssignedToYou",
    label: "Assigned to you",
    title,
    url: `https://linear.app/probe/${id}`,
    createdAt,
  };
}

function gmailCard(id, createdAt, title) {
  return {
    id,
    subject: title,
    title,
    actor: "mail@example.com",
    createdAt,
    url: `https://mail.google.com/mail/u/0/#inbox/${id}`,
  };
}

function gcalCard(id, startMs, title, reminders = [5], version = {}) {
  return {
    id,
    ...version,
    title,
    calendar: "Probe calendar",
    allDay: false,
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 60 * 60 * 1000).toISOString(),
    reminders,
    url: `https://calendar.google.com/calendar/event?eid=${id}`,
  };
}

async function patchDnd(port, sources) {
  const result = await setConfig(port, { dnd: { sources } });
  check(
    `DND config patch accepted (${Object.entries(sources)
      .map(([source, enabled]) => `${source}=${enabled}`)
      .join(", ")})`,
    result.ok && result.json?.version === 1,
    JSON.stringify(result),
  );
  return result.json;
}

async function publishAndWait(client, port, source, card) {
  const id = `${source}:${card.id}`;
  const start = client.messages.length;
  const delta = client.waitFor(
    (message, index) =>
      index >= start &&
      message.type === "delta" &&
      message.notification?.id === id &&
      message.notification?.title === card.title,
    4000,
  );
  const result = await sourceCache(
    port,
    source,
    source === "gcal"
      ? { configured: true, events: [card] }
      : { configured: true, notifications: [card] },
  );
  check(`${source} source-cache update accepted`, result.ok, JSON.stringify(result));
  return delta;
}

// Reviews has no source cache or widget endpoint: the service upserts its
// partials straight into the store, which the NOTIF_TEST seam mirrors.
function reviewPartial(runId, ts, title) {
  return {
    localId: runId,
    type: "review-ready",
    priority: "action",
    title,
    body: `${title} body`,
    groupKey: `reviews:${runId}`,
    ts,
    deepLink: `#open=reviews:${runId}`,
    raw: { runId, prKey: "acme/app#12794", number: 12794, terminalId: null },
  };
}

async function publishReviewAndWait(client, port, partial) {
  const id = `reviews:${partial.localId}`;
  const start = client.messages.length;
  const delta = client.waitFor(
    (message, index) =>
      index >= start &&
      message.type === "delta" &&
      message.notification?.id === id &&
      message.notification?.ts === partial.ts,
    4000,
  );
  const response = await fetch(`http://127.0.0.1:${port}/api/notifications/_test/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ upsert: partial }),
  });
  const json = await response.json();
  check(
    "reviews upsert accepted",
    response.ok && json.changed?.includes(id),
    JSON.stringify(json),
  );
  return delta;
}

async function unreadCount(port, source) {
  const result = await listNotifs(port, `source=${source}`);
  return (result.notifications || []).filter((notification) => notification.state === "unread")
    .length;
}

async function widgetSnapshot(port, source) {
  const endpoint = source === "gcal" ? "/api/gcal/events" : `/api/${source}/notifications`;
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`);
  return { ok: response.ok, status: response.status, json: await response.json() };
}

const harness = await bootNotifServer();
try {
  const configPath = path.join(harness.stateDir, "notifications-config.json");
  const client = await connectNotif(harness.port);
  // The store sends ready, then the policy frame, on attach (before hello).
  const initialPolicyFrame = await client.waitFor((message) => message.type === "policy");
  const servedIds = initialPolicyFrame.policy?.dndSourceIds;
  check(
    "the policy frame carries the DND list (dndSourceIds), equal as a set to dnd.js's fallback",
    Array.isArray(servedIds) && servedIds.length === FE_FALLBACK_SOURCES.size &&
      new Set(servedIds).size === servedIds.length && servedIds.every((id) => FE_FALLBACK_SOURCES.has(id)),
    JSON.stringify(servedIds),
  );
  DND_SOURCES = Array.isArray(servedIds) ? [...servedIds] : [...FE_FALLBACK_SOURCES];
  SUBS = [{ widgetId: "products", criteria: { source: [...DND_SOURCES] }, toast: true }];
  await client.hello({ subscriptions: SUBS, focused: false });

  const initialConfig = await getConfig(harness.port);
  check(
    "every served DND source defaults off",
    DND_SOURCES.every((source) => !dndEnabled(initialConfig, source)) &&
      typeof initialConfig.dnd?.epoch === "string",
    JSON.stringify(initialConfig.dnd),
  );
  check(
    "notification socket ready identifies the active DND policy epoch",
    client.messages.find((message) => message.type === "ready")?.policyEpoch ===
      initialConfig.dnd.epoch,
    JSON.stringify(client.messages.find((message) => message.type === "ready")),
  );
  const initialReadyIndex = client.messages.findIndex((message) => message.type === "ready");
  const initialPolicyIndex = client.messages.indexOf(initialPolicyFrame);
  check(
    "notification socket sends a full authoritative policy immediately after ready",
    initialPolicyIndex === initialReadyIndex + 1 &&
      policyMatchesConfig(initialPolicyFrame.policy, initialConfig),
    JSON.stringify({ messages: client.messages.slice(0, initialPolicyIndex + 1), initialConfig }),
  );

  const scopedConfig = await patchDnd(harness.port, {
    agent: true,
    system: true,
    email: true,
    calendar: true,
  });
  check(
    "DND config accepts only the served DND source keys",
    scopedConfig.dnd.sources?.agent == null &&
      scopedConfig.dnd.sources?.system == null &&
      scopedConfig.dnd.sources?.email == null &&
      scopedConfig.dnd.sources?.calendar == null,
    JSON.stringify(scopedConfig.dnd),
  );
  const forgedConfig = await setConfig(harness.port, {
    dnd: {
      epoch: "client-forged",
      revision: Number.MAX_SAFE_INTEGER,
      suppressedThrough: {
        slack: { epoch: "client-forged", revision: Number.MAX_SAFE_INTEGER },
      },
      suppressedIntervals: {
        gcal: [{ startedAt: 0, endedAt: Number.MAX_SAFE_INTEGER }],
      },
    },
  });
  check(
    "DND policy epoch, revision, and watermarks remain server-authoritative",
    forgedConfig.ok &&
      forgedConfig.json?.dnd?.epoch === scopedConfig.dnd.epoch &&
      forgedConfig.json?.dnd?.revision >= scopedConfig.dnd.revision &&
      forgedConfig.json?.dnd?.revision < Number.MAX_SAFE_INTEGER &&
      forgedConfig.json?.dnd?.suppressedThrough?.slack == null &&
      forgedConfig.json?.dnd?.suppressedIntervals?.gcal == null,
    JSON.stringify(forgedConfig),
  );

  // Slack on, Linear off: both action cards remain unread and delivered as
  // data, but only Linear carries alert intent / fires the singular OS push.
  const slackPolicyStart = client.messages.length;
  const slackOnly = await patchDnd(harness.port, { slack: true });
  const slackPolicyFrame = await client.waitFor(
    (message, index) =>
      index >= slackPolicyStart &&
      message.type === "policy" &&
      message.policy?.epoch === slackOnly.dnd.epoch &&
      message.policy?.revision === slackOnly.dnd.revision,
  );
  check(
    "enabling Slack DND leaves Linear enabled",
    dndEnabled(slackOnly, "slack") &&
      !dndEnabled(slackOnly, "linear") &&
      slackOnly.dnd.revision > scopedConfig.dnd.revision &&
      samePolicyToken(slackOnly.dnd.suppressedThrough?.slack, {
        epoch: slackOnly.dnd.epoch,
        revision: slackOnly.dnd.revision,
      }),
    JSON.stringify(slackOnly.dnd),
  );
  check(
    "Slack DND transition broadcasts the full authoritative policy",
    policyMatchesConfig(slackPolicyFrame.policy, slackOnly),
    JSON.stringify(slackPolicyFrame),
  );
  const [slackWidget, linearWidget, gmailWidget, gcalWidget] = await Promise.all([
    widgetSnapshot(harness.port, "slack"),
    widgetSnapshot(harness.port, "linear"),
    widgetSnapshot(harness.port, "gmail"),
    widgetSnapshot(harness.port, "gcal"),
  ]);
  check(
    "real Slack widget endpoint projects DND and its policy revision",
    slackWidget.ok &&
      slackWidget.json?.dnd === true &&
      slackWidget.json?.dndEpoch === slackOnly.dnd.epoch &&
      slackWidget.json?.dndRevision === slackOnly.dnd.revision &&
      samePolicyToken(
        slackWidget.json?.dndSuppressedThrough,
        slackOnly.dnd.suppressedThrough?.slack,
      ),
    JSON.stringify(slackWidget),
  );
  check(
    "real Linear widget endpoint projects its independent DND state",
    linearWidget.ok &&
      linearWidget.json?.dnd === false &&
      linearWidget.json?.dndEpoch === slackOnly.dnd.epoch &&
      linearWidget.json?.dndRevision === slackOnly.dnd.revision,
    JSON.stringify(linearWidget),
  );
  check(
    "real Gmail widget endpoint projects its independent DND state",
    gmailWidget.ok &&
      gmailWidget.json?.dnd === false &&
      gmailWidget.json?.dndEpoch === slackOnly.dnd.epoch &&
      gmailWidget.json?.dndRevision === slackOnly.dnd.revision,
    JSON.stringify(gmailWidget),
  );
  check(
    "real Calendar widget endpoint projects its independent DND state",
    gcalWidget.ok &&
      gcalWidget.json?.dnd === false &&
      gcalWidget.json?.dndEpoch === slackOnly.dnd.epoch &&
      gcalWidget.json?.dndRevision === slackOnly.dnd.revision,
    JSON.stringify(gcalWidget),
  );

  const baseMs = Date.now() + 5000;
  const slackOne = slackCard("DDND1", (baseMs / 1000).toFixed(6), "Slack DND one");
  const linearOne = linearCard("LDND1", new Date(baseMs + 1000).toISOString(), "Linear live one");
  const slackOneDelta = await publishAndWait(client, harness.port, "slack", slackOne);
  const linearOneDelta = await publishAndWait(client, harness.port, "linear", linearOne);
  await sleep(200);

  check(
    "Slack DND keeps an unread delta but strips alert intent",
    slackOneDelta.notification?.state === "unread" && slackOneDelta.alert == null,
    JSON.stringify(slackOneDelta),
  );
  check(
    "independently-enabled Linear still alerts normally",
    linearOneDelta.notification?.state === "unread" &&
      linearOneDelta.alert?.toast === true &&
      linearOneDelta.alert?.os === true &&
      linearOneDelta.alert?.policyEpoch === slackOnly.dnd.epoch &&
      linearOneDelta.alert?.policyRevision === slackOnly.dnd.revision,
    JSON.stringify(linearOneDelta),
  );
  check(
    "only the non-DND Linear card fired an OS notification",
    harness.osFires().length === 1 && harness.osFires()[0]?.id === "linear:LDND1",
    JSON.stringify(harness.osFires()),
  );
  check(
    "DND retains both sources for unread counts",
    (await unreadCount(harness.port, "slack")) === 1 &&
      (await unreadCount(harness.port, "linear")) === 1,
  );

  // Gmail and Calendar use the same policy despite their different legacy
  // endpoints and connector payloads. Both are FYI sources: unsilenced means a
  // toast, never a native OS fire.
  const gmailGcalOn = await patchDnd(harness.port, { gmail: true, gcal: true });
  check(
    "Gmail and Calendar DND deep-merge without changing Slack or Linear",
    dndEnabled(gmailGcalOn, "slack") &&
      !dndEnabled(gmailGcalOn, "linear") &&
      dndEnabled(gmailGcalOn, "gmail") &&
      dndEnabled(gmailGcalOn, "gcal"),
    JSON.stringify(gmailGcalOn.dnd),
  );
  const [gmailDndWidget, gcalDndWidget] = await Promise.all([
    widgetSnapshot(harness.port, "gmail"),
    widgetSnapshot(harness.port, "gcal"),
  ]);
  check(
    "Gmail and Calendar widget endpoints project enabled DND and watermarks",
    gmailDndWidget.json?.dnd === true &&
      gcalDndWidget.json?.dnd === true &&
      samePolicyToken(
        gmailDndWidget.json?.dndSuppressedThrough,
        gmailGcalOn.dnd.suppressedThrough?.gmail,
      ) &&
      samePolicyToken(
        gcalDndWidget.json?.dndSuppressedThrough,
        gmailGcalOn.dnd.suppressedThrough?.gcal,
      ),
    JSON.stringify({ gmailDndWidget, gcalDndWidget }),
  );
  const gmailOne = gmailCard("GDND1", baseMs + 4000, "Gmail DND one");
  const gcalOne = gcalCard("CDND1", baseMs + 5000, "Calendar DND one");
  const gmailOneDelta = await publishAndWait(client, harness.port, "gmail", gmailOne);
  const gcalOneDelta = await publishAndWait(client, harness.port, "gcal", gcalOne);
  await sleep(200);
  check(
    "Gmail and Calendar DND retain unread deltas but strip alert intent",
    gmailOneDelta.notification?.state === "unread" &&
      gmailOneDelta.alert == null &&
      gcalOneDelta.notification?.state === "unread" &&
      gcalOneDelta.alert == null,
    JSON.stringify({ gmail: gmailOneDelta, gcal: gcalOneDelta }),
  );
  check(
    "Gmail and Calendar DND keep their unread counts without native alerts",
    (await unreadCount(harness.port, "gmail")) === 1 &&
      (await unreadCount(harness.port, "gcal")) === 1 &&
      harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );

  const gmailOff = await patchDnd(harness.port, { gmail: false });
  check(
    "disabling Gmail DND preserves Calendar DND and both existing watermarks",
    !dndEnabled(gmailOff, "gmail") &&
      dndEnabled(gmailOff, "gcal") &&
      samePolicyToken(
        gmailOff.dnd.suppressedThrough?.gmail,
        gmailGcalOn.dnd.suppressedThrough?.gmail,
      ) &&
      samePolicyToken(
        gmailOff.dnd.suppressedThrough?.gcal,
        gmailGcalOn.dnd.suppressedThrough?.gcal,
      ),
    JSON.stringify(gmailOff.dnd),
  );
  const gmailReplayDeltas = client.messages.filter(
    (message) => message.type === "delta" && message.notification?.id === "gmail:GDND1",
  ).length;
  const gmailReplayAlerts = client.alerts.length;
  await sourceCache(harness.port, "gmail", {
    configured: true,
    notifications: [gmailOne],
  });
  await sleep(300);
  check(
    "disabling Gmail DND does not replay unchanged unread email",
    client.messages.filter(
      (message) => message.type === "delta" && message.notification?.id === "gmail:GDND1",
    ).length === gmailReplayDeltas && client.alerts.length === gmailReplayAlerts,
  );
  const gmailNew = gmailCard("GDND2", baseMs + 14_000, "Gmail active new");
  const gmailNewDelta = await publishAndWait(
    client,
    harness.port,
    "gmail",
    gmailNew,
  );
  check(
    "a genuinely new Gmail message alerts in-app after Gmail DND is disabled",
    gmailNewDelta.alert?.toast === true && gmailNewDelta.alert?.os === false,
    JSON.stringify(gmailNewDelta),
  );

  const gcalOff = await patchDnd(harness.port, { gcal: false });
  const gcalOffDisk = JSON.parse(fsSync.readFileSync(configPath, "utf8"));
  const gcalCoveredWidget = await widgetSnapshot(harness.port, "gcal");
  check(
    "disabling Calendar DND preserves both cutoffs and marks its covered reminder",
    !dndEnabled(gcalOff, "gmail") &&
      !dndEnabled(gcalOff, "gcal") &&
      samePolicyToken(
        gcalOff.dnd.suppressedThrough?.gmail,
        gmailGcalOn.dnd.suppressedThrough?.gmail,
      ) &&
      samePolicyToken(
        gcalOff.dnd.suppressedThrough?.gcal,
        gmailGcalOn.dnd.suppressedThrough?.gcal,
      ) &&
      gcalOff.dnd.suppressedIntervals?.gcal?.at(-1)?.endedAt ===
        gcalOffDisk.dnd?.suppressedIntervals?.gcal?.at(-1)?.endedAt &&
      gcalCoveredWidget.json?.events?.find((event) => event.id === "CDND1")
        ?.dndSuppressed === true,
    JSON.stringify({ dnd: gcalOff.dnd, widget: gcalCoveredWidget.json }),
  );
  const occurrenceEvidencePath = path.join(
    harness.stateDir,
    "notifications-gcal-dnd-occurrences.json",
  );
  const gcalOneOccurrenceKey = JSON.stringify([
    gcalOne.id,
    gcalOne.start,
    Date.parse(gcalOne.start) - 5 * 60_000,
  ]);
  const persistedOccurrenceEvidence = JSON.parse(
    fsSync.readFileSync(occurrenceEvidencePath, "utf8"),
  );
  check(
    "Calendar persists first-seen evidence for an occurrence observed during DND",
    persistedOccurrenceEvidence.entries?.some(
      (entry) =>
        entry.key === gcalOneOccurrenceKey &&
        entry.eventId === gcalOne.id &&
        Number.isFinite(entry.firstSeenAt),
    ),
    JSON.stringify(persistedOccurrenceEvidence),
  );

  // A new invitation can be created while DND is active but first arrive in
  // the next poll after it ends. Its creation time is definitive evidence that
  // the interval covered it; the later first-seen timestamp must not replay it.
  const gcalClosedInterval = gcalOff.dnd.suppressedIntervals.gcal.at(-1);
  const gcalCreatedDuring = gcalCard(
    "CDNDNEW",
    baseMs + 15_500,
    "Calendar invited during DND, fetched after",
    [5],
    {
      created: new Date(
        Math.floor((gcalClosedInterval.startedAt + gcalClosedInterval.endedAt) / 2),
      ).toISOString(),
    },
  );
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [gcalCreatedDuring],
  });
  const gcalCreatedDuringWidget = await widgetSnapshot(harness.port, "gcal");
  const gcalCreatedDuringKey = JSON.stringify([
    gcalCreatedDuring.id,
    gcalCreatedDuring.start,
    Date.parse(gcalCreatedDuring.start) - 5 * 60_000,
  ]);
  const createdDuringEvidence = JSON.parse(
    fsSync.readFileSync(occurrenceEvidencePath, "utf8"),
  ).entries?.find((entry) => entry.key === gcalCreatedDuringKey);
  check(
    "an invite created during DND stays suppressed when first fetched after DND",
    createdDuringEvidence?.firstSeenAt > gcalClosedInterval.endedAt &&
      gcalCreatedDuringWidget.json?.events?.find(
        (event) => event.id === gcalCreatedDuring.id,
      )?.dndSuppressed === true,
    JSON.stringify({
      interval: gcalClosedInterval,
      evidence: createdDuringEvidence,
      widget: gcalCreatedDuringWidget.json,
    }),
  );

  // Google's generic `updated` moves for unrelated edits, but the occurrence
  // fingerprint does not. Such an edit must not replay a reminder first seen
  // during DND.
  const postDndVersion = new Date().toISOString();
  const gcalEdited = {
    ...gcalOne,
    title: "Calendar DND occurrence edited later",
    updated: postDndVersion,
  };
  await sourceCache(harness.port, "gcal", { configured: true, events: [gcalEdited] });
  const gcalEditedWidget = await widgetSnapshot(harness.port, "gcal");
  check(
    "an unrelated post-DND event edit does not replay the covered occurrence",
    gcalEditedWidget.json?.events?.find((event) => event.id === gcalEdited.id)
      ?.dndSuppressed === true,
    JSON.stringify(gcalEditedWidget),
  );

  // Conversely, reminder changes do not advance Google's `updated`. A new
  // [id,start,fireAt] first observed after the interval is fresh when the
  // during-DND fingerprint proves this old event's occurrence changed.
  await sleep(5);
  const gcalReminderChanged = {
    ...gcalEdited,
    title: "Calendar reminder changed after DND",
    reminders: [10],
  };
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [gcalReminderChanged],
  });
  const gcalReminderChangedWidget = await widgetSnapshot(harness.port, "gcal");
  check(
    "a reminder-only occurrence first observed after DND remains eligible",
    gcalReminderChangedWidget.json?.events?.find(
      (event) => event.id === gcalReminderChanged.id,
    )?.dndSuppressed === false,
    JSON.stringify(gcalReminderChangedWidget),
  );

  const preDndCreated = new Date(baseMs - 60 * 60_000).toISOString();
  const gcalNewer = gcalCard(
    "CDND1",
    baseMs + 15_000,
    "Calendar active newer",
    [5],
    { created: preDndCreated, updated: postDndVersion },
  );
  const gcalNewerDelta = await publishAndWait(
    client,
    harness.port,
    "gcal",
    gcalNewer,
  );
  const gcalNewerWidget = await widgetSnapshot(harness.port, "gcal");
  check(
    "a rescheduled occurrence first observed after DND alerts despite an overlapping window",
    gcalNewerDelta.alert?.toast === true &&
      gcalNewerDelta.alert?.os === false &&
      gcalNewerWidget.json?.events?.find((event) => event.id === "CDND1")
        ?.dndSuppressed === false,
    JSON.stringify({ delta: gcalNewerDelta, widget: gcalNewerWidget.json }),
  );
  const gcalNewInvite = gcalCard(
    "CDNDNEW",
    baseMs + 16_000,
    "Calendar invited after DND",
    [5],
    { created: postDndVersion },
  );
  const gcalNewInviteDelta = await publishAndWait(
    client,
    harness.port,
    "gcal",
    gcalNewInvite,
  );
  const gcalNewInviteWidget = await widgetSnapshot(harness.port, "gcal");
  check(
    "a new post-DND invite is not silenced when its nominal reminder window overlaps DND",
    gcalNewInviteDelta.alert?.toast === true &&
      gcalNewInviteWidget.json?.events?.find((event) => event.id === "CDNDNEW")
        ?.dndSuppressed === false,
    JSON.stringify({ delta: gcalNewInviteDelta, widget: gcalNewInviteWidget.json }),
  );
  check(
    "Gmail and Calendar FYI alerts never add native OS notifications",
    harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );

  // Patch only Linear. The nested source map must retain Slack=true rather than
  // replacing the whole object, and both newly-discovered cards stay silent.
  const bothOn = await patchDnd(harness.port, { linear: true });
  check(
    "a Linear DND patch deep-merges and preserves Slack DND",
    dndEnabled(bothOn, "slack") &&
      dndEnabled(bothOn, "linear") &&
      bothOn.dnd.revision > slackOnly.dnd.revision,
    JSON.stringify(bothOn.dnd),
  );

  // This socket deliberately disconnects while Slack is enabled. After the
  // policy changes while it is away, reconnect must receive the full current
  // snapshot even though ready's boot epoch itself has not changed.
  const missedPolicyClient = await connectNotif(harness.port);
  const missedInitialPolicy = await missedPolicyClient.waitFor(
    (message) => message.type === "policy",
  );
  check(
    "a newly-connected socket receives the current enabled policy",
    policyMatchesConfig(missedInitialPolicy.policy, bothOn),
    JSON.stringify(missedInitialPolicy),
  );
  await missedPolicyClient.close();

  const slackTwo = slackCard(
    "DDND2",
    ((baseMs + 2000) / 1000).toFixed(6),
    "Slack DND two",
  );
  const linearTwo = linearCard(
    "LDND2",
    new Date(baseMs + 3000).toISOString(),
    "Linear DND two",
  );
  const slackTwoDelta = await publishAndWait(client, harness.port, "slack", slackTwo);
  const linearTwoDelta = await publishAndWait(client, harness.port, "linear", linearTwo);
  await sleep(200);

  check(
    "both DND sources still broadcast silent unread deltas",
    slackTwoDelta.notification?.state === "unread" &&
      slackTwoDelta.alert == null &&
      linearTwoDelta.notification?.state === "unread" &&
      linearTwoDelta.alert == null,
    JSON.stringify({ slack: slackTwoDelta, linear: linearTwoDelta }),
  );
  check(
    "silent DND cards still increase both unread counts",
    client.entities.get("slack:DDND2")?.state === "unread" &&
      client.entities.get("linear:LDND2")?.state === "unread" &&
      (await unreadCount(harness.port, "slack")) === 2 &&
      (await unreadCount(harness.port, "linear")) === 2,
  );
  check(
    "enabling Linear DND added no OS notifications",
    harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );

  // Turning Slack back on must not replay an already-ingested unread card.
  // The identical cache report is idempotent; only genuinely newer activity
  // gets the normal action alert. Linear remains independently silenced.
  const slackOffPolicyStart = client.messages.length;
  const slackOff = await patchDnd(harness.port, { slack: false });
  const slackOffPolicyFrame = await client.waitFor(
    (message, index) =>
      index >= slackOffPolicyStart &&
      message.type === "policy" &&
      message.policy?.epoch === slackOff.dnd.epoch &&
      message.policy?.revision === slackOff.dnd.revision,
  );
  check(
    "disabling Slack DND preserves Linear DND",
    !dndEnabled(slackOff, "slack") &&
      dndEnabled(slackOff, "linear") &&
      samePolicyToken(
        slackOff.dnd.suppressedThrough?.slack,
        slackOnly.dnd.suppressedThrough?.slack,
      ),
    JSON.stringify(slackOff.dnd),
  );
  check(
    "Slack DND disable broadcasts the full authoritative policy",
    policyMatchesConfig(slackOffPolicyFrame.policy, slackOff),
    JSON.stringify(slackOffPolicyFrame),
  );

  const resumedPolicyClient = await connectNotif(harness.port);
  const resumedReady = await resumedPolicyClient.waitFor(
    (message) => message.type === "ready",
  );
  const resumedPolicyFrame = await resumedPolicyClient.waitFor(
    (message) => message.type === "policy",
  );
  const resumedReadyIndex = resumedPolicyClient.messages.indexOf(resumedReady);
  const resumedPolicyIndex = resumedPolicyClient.messages.indexOf(resumedPolicyFrame);
  check(
    "reconnect after a missed on-to-off interval receives authoritative off state",
    resumedPolicyIndex === resumedReadyIndex + 1 &&
      policyMatchesConfig(resumedPolicyFrame.policy, slackOff),
    JSON.stringify(resumedPolicyClient.messages),
  );
  await resumedPolicyClient.close();

  const deltasBeforeReplay = client.messages.filter(
    (message) =>
      message.type === "delta" && message.notification?.id === "slack:DDND2",
  ).length;
  const alertsBeforeReplay = client.alerts.length;
  await sourceCache(harness.port, "slack", {
    configured: true,
    notifications: [slackTwo],
  });
  await sleep(300);
  const deltasAfterReplay = client.messages.filter(
    (message) =>
      message.type === "delta" && message.notification?.id === "slack:DDND2",
  ).length;
  check(
    "disabling DND does not replay an unchanged unread Slack card",
    deltasAfterReplay === deltasBeforeReplay &&
      client.alerts.length === alertsBeforeReplay &&
      harness.osFires().length === 1,
    JSON.stringify({
      deltas: `${deltasBeforeReplay}->${deltasAfterReplay}`,
      alerts: `${alertsBeforeReplay}->${client.alerts.length}`,
      osFires: harness.osFires().length,
    }),
  );

  const slackTwoNewer = slackCard(
    "DDND2",
    ((baseMs + 12_000) / 1000).toFixed(6),
    "Slack active newer",
  );
  const linearTwoNewer = linearCard(
    "LDND2",
    new Date(baseMs + 13_000).toISOString(),
    "Linear DND newer",
  );
  const slackNewerDelta = await publishAndWait(
    client,
    harness.port,
    "slack",
    slackTwoNewer,
  );
  const linearNewerDelta = await publishAndWait(
    client,
    harness.port,
    "linear",
    linearTwoNewer,
  );
  await sleep(200);
  check(
    "newer Slack activity alerts after Slack DND is disabled",
    slackNewerDelta.alert?.toast === true &&
      slackNewerDelta.alert?.os === true &&
      slackNewerDelta.alert?.policyEpoch === slackOff.dnd.epoch &&
      slackNewerDelta.alert?.policyRevision === slackOff.dnd.revision,
    JSON.stringify(slackNewerDelta),
  );
  check(
    "newer Linear activity remains silent while Linear DND stays enabled",
    linearNewerDelta.notification?.state === "unread" && linearNewerDelta.alert == null,
    JSON.stringify(linearNewerDelta),
  );
  check(
    "only re-enabled Slack added an OS notification",
    harness.osFires().length === 2 && harness.osFires().at(-1)?.id === "slack:DDND2",
    JSON.stringify(harness.osFires()),
  );

  // Exercise the inverse transition as well: disabling Linear keeps Slack's
  // value and allows only later Linear activity to alert.
  const bothOff = await patchDnd(harness.port, { linear: false });
  check(
    "disabling Linear DND preserves Slack's disabled value",
    !dndEnabled(bothOff, "slack") && !dndEnabled(bothOff, "linear"),
    JSON.stringify(bothOff.dnd),
  );
  const linearTwoNewest = linearCard(
    "LDND2",
    new Date(baseMs + 23_000).toISOString(),
    "Linear active newer",
  );
  const linearNewestDelta = await publishAndWait(
    client,
    harness.port,
    "linear",
    linearTwoNewest,
  );
  await sleep(200);
  check(
    "newer Linear activity alerts after Linear DND is disabled",
    linearNewestDelta.alert?.toast === true && linearNewestDelta.alert?.os === true,
    JSON.stringify(linearNewestDelta),
  );
  check(
    "re-enabled Linear adds exactly one OS notification",
    harness.osFires().length === 3 && harness.osFires().at(-1)?.id === "linear:LDND2",
    JSON.stringify(harness.osFires()),
  );

  // Persist a mixed policy, restart against the same isolated state directory,
  // then prove the behavior (not merely the JSON) on fresh source activity.
  const persisted = await patchDnd(harness.port, {
    slack: true,
    gmail: true,
    gcal: true,
    reviews: true,
  });
  check(
    "mixed Slack/Gmail/Calendar/Reviews-on and Linear-off policy prepared for restart",
    dndEnabled(persisted, "slack") &&
      !dndEnabled(persisted, "linear") &&
      dndEnabled(persisted, "gmail") &&
      dndEnabled(persisted, "gcal") &&
      dndEnabled(persisted, "reviews"),
    JSON.stringify(persisted.dnd),
  );
  await client.close();
  const firesBeforeRestart = harness.osFires().length;
  await harness.restart();

  const restoredConfig = await getConfig(harness.port);
  check(
    "source-scoped DND config and suppression watermark survive server restart",
    dndEnabled(restoredConfig, "slack") &&
      !dndEnabled(restoredConfig, "linear") &&
      dndEnabled(restoredConfig, "gmail") &&
      dndEnabled(restoredConfig, "gcal") &&
      dndEnabled(restoredConfig, "reviews") &&
      restoredConfig.dnd.epoch !== persisted.dnd.epoch &&
      restoredConfig.dnd.revision === persisted.dnd.revision &&
      samePolicyToken(
        restoredConfig.dnd.suppressedThrough?.slack,
        persisted.dnd.suppressedThrough?.slack,
      ) &&
      samePolicyToken(
        restoredConfig.dnd.suppressedThrough?.gmail,
        persisted.dnd.suppressedThrough?.gmail,
      ) &&
      samePolicyToken(
        restoredConfig.dnd.suppressedThrough?.gcal,
        persisted.dnd.suppressedThrough?.gcal,
      ) &&
      samePolicyToken(
        restoredConfig.dnd.suppressedThrough?.reviews,
        persisted.dnd.suppressedThrough?.reviews,
      ) &&
      restoredConfig.dnd.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt == null,
      ),
    JSON.stringify(restoredConfig.dnd),
  );

  let afterRestart = await connectNotif(harness.port);
  const snapshot = await afterRestart.hello({ subscriptions: SUBS, focused: false });
  check(
    "restart snapshot retains unread count data without replaying alerts",
    (snapshot.notifications || []).filter((notification) => notification.state === "unread")
      .length === 8 && afterRestart.alerts.length === 0,
    JSON.stringify({ count: snapshot.notifications?.length, alerts: afterRestart.alerts.length }),
  );

  const restartMs = Date.now() + 5000;
  const slackThree = slackCard(
    "DDND3",
    (restartMs / 1000).toFixed(6),
    "Slack persisted DND",
  );
  const linearThree = linearCard(
    "LDND3",
    new Date(restartMs + 1000).toISOString(),
    "Linear persisted active",
  );
  const gmailThree = gmailCard("GDND3", restartMs + 2000, "Gmail persisted DND");
  const gcalThree = gcalCard("CDND3", restartMs + 3000, "Calendar persisted DND");
  const slackRestartDelta = await publishAndWait(
    afterRestart,
    harness.port,
    "slack",
    slackThree,
  );
  const linearRestartDelta = await publishAndWait(
    afterRestart,
    harness.port,
    "linear",
    linearThree,
  );
  const gmailRestartDelta = await publishAndWait(
    afterRestart,
    harness.port,
    "gmail",
    gmailThree,
  );
  const gcalRestartDelta = await publishAndWait(
    afterRestart,
    harness.port,
    "gcal",
    gcalThree,
  );
  const reviewsRestartDelta = await publishReviewAndWait(
    afterRestart,
    harness.port,
    reviewPartial("rvdnd3", restartMs + 4000, "Review ready · #12794"),
  );
  await sleep(200);
  check(
    "persisted Reviews DND keeps the card unread but strips its alert intent",
    reviewsRestartDelta.notification?.state === "unread" && reviewsRestartDelta.alert == null,
    JSON.stringify(reviewsRestartDelta),
  );
  check(
    "persisted Slack DND suppresses fresh post-restart activity",
    slackRestartDelta.notification?.state === "unread" && slackRestartDelta.alert == null,
    JSON.stringify(slackRestartDelta),
  );
  check(
    "persisted Linear non-DND state still alerts after restart",
    linearRestartDelta.alert?.toast === true && linearRestartDelta.alert?.os === true,
    JSON.stringify(linearRestartDelta),
  );
  check(
    "persisted Gmail and Calendar DND suppress fresh post-restart activity",
    gmailRestartDelta.notification?.state === "unread" &&
      gmailRestartDelta.alert == null &&
      gcalRestartDelta.notification?.state === "unread" &&
      gcalRestartDelta.alert == null,
    JSON.stringify({ gmail: gmailRestartDelta, gcal: gcalRestartDelta }),
  );
  check(
    "post-restart DND keeps all source counts while only Linear OS-alerts",
    (await unreadCount(harness.port, "slack")) === 3 &&
      (await unreadCount(harness.port, "linear")) === 3 &&
      (await unreadCount(harness.port, "gmail")) === 3 &&
      (await unreadCount(harness.port, "gcal")) === 3 &&
      (await unreadCount(harness.port, "reviews")) === 1 &&
      harness.osFires().length === firesBeforeRestart + 1 &&
      harness.osFires().at(-1)?.id === "linear:LDND3",
    JSON.stringify(harness.osFires()),
  );

  // A live tab may retain an enabled policy while the backing config is lost
  // or malformed. The server must advance to a newer fail-open revision so its
  // first newly-authorized alert cannot be mistaken for an old pre-DND frame.
  const recoverySentinel = {
    ackUpstreamPolicy: { read: true, dismiss: false, bulk: false },
  };
  await setConfig(harness.port, {
    widgets: { dndRecoveryProbe: recoverySentinel },
  });
  const restorableConfigText = fsSync.readFileSync(configPath, "utf8");
  const beforeResetRevision = (await getConfig(harness.port)).dnd.revision;
  const resetPolicyStart = afterRestart.messages.length;
  fsSync.writeFileSync(configPath, "{");
  const resetConfig = await getConfig(harness.port);
  const resetPolicyFrame = await afterRestart.waitFor(
    (message, index) =>
      index >= resetPolicyStart &&
      message.type === "policy" &&
      message.policy?.epoch === resetConfig.dnd.epoch &&
      message.policy?.revision === resetConfig.dnd.revision,
  );
  check(
    "malformed config advances to a newer DND-off fail-open revision",
    DND_SOURCES.every((source) => !dndEnabled(resetConfig, source)) &&
      resetConfig.dnd.epoch === restoredConfig.dnd.epoch &&
      resetConfig.dnd.revision > beforeResetRevision &&
      DND_SOURCES.every(
        (source) =>
          restoredConfig.dnd.suppressedThrough?.[source] != null &&
          samePolicyToken(
            resetConfig.dnd.suppressedThrough?.[source],
            restoredConfig.dnd.suppressedThrough[source],
          ),
      ),
    JSON.stringify(resetConfig.dnd),
  );
  check(
    "malformed-config fail-open broadcasts its authoritative policy",
    policyMatchesConfig(resetPolicyFrame.policy, resetConfig),
    JSON.stringify(resetPolicyFrame),
  );
  const coveredDuringMalformed = await widgetSnapshot(harness.port, "gcal");
  const repairedMalformedConfig = JSON.parse(fsSync.readFileSync(configPath, "utf8"));
  check(
    "malformed-config fail-open retains closed Calendar suppression evidence",
    resetConfig.dnd.suppressedIntervals?.gcal?.some((interval) => interval.endedAt != null) &&
      repairedMalformedConfig.dnd?.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt != null,
      ) &&
      repairedMalformedConfig.widgets?.dndRecoveryProbe?.ackUpstreamPolicy?.read === true &&
      coveredDuringMalformed.json?.events?.find((event) => event.id === "CDND3")
        ?.dndSuppressed === true,
    JSON.stringify({
      dnd: resetConfig.dnd,
      disk: repairedMalformedConfig.dnd,
      widget: coveredDuringMalformed.json,
    }),
  );
  await afterRestart.close();
  await harness.restart();
  const durableFailOpen = await getConfig(harness.port);
  afterRestart = await connectNotif(harness.port);
  await afterRestart.hello({ subscriptions: SUBS, focused: false });
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [gcalThree],
  });
  const coveredAfterRecoveryRestart = await widgetSnapshot(harness.port, "gcal");
  check(
    "the repaired fail-open interval survives a server restart",
    !dndEnabled(durableFailOpen, "gcal") &&
      durableFailOpen.dnd.epoch !== resetConfig.dnd.epoch &&
      durableFailOpen.dnd.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt != null,
      ) &&
      durableFailOpen.widgets?.dndRecoveryProbe?.ackUpstreamPolicy?.read === true &&
      coveredAfterRecoveryRestart.json?.events?.find((event) => event.id === "CDND3")
        ?.dndSuppressed === true,
    JSON.stringify({ dnd: durableFailOpen.dnd, widget: coveredAfterRecoveryRestart.json }),
  );
  const resetMs = Date.now() + 7000;
  const slackAfterReset = slackCard(
    "DDNDRESET",
    (resetMs / 1000).toFixed(6),
    "Slack fail-open after config reset",
  );
  const resetDelta = await publishAndWait(
    afterRestart,
    harness.port,
    "slack",
    slackAfterReset,
  );
  await sleep(200);
  check(
    "new Slack activity alerts after a malformed-config fail-open reset",
      resetDelta.alert?.toast === true &&
      resetDelta.alert?.os === true &&
      resetDelta.alert?.policyEpoch === durableFailOpen.dnd.epoch &&
      resetDelta.alert?.policyRevision === durableFailOpen.dnd.revision,
    JSON.stringify(resetDelta),
  );

  // A write made while the backing file is malformed starts from the runtime's
  // reconciled config. It must persist trusted closed interval history rather
  // than cementing the malformed file's empty ledger onto disk.
  const healedFailOpen = (await setConfig(harness.port, { os: { enabled: true } })).json;
  const coveredAfterHealWrite = await widgetSnapshot(harness.port, "gcal");
  check(
    "an unrelated config write during fail-open preserves Calendar suppression history",
    !dndEnabled(healedFailOpen, "gcal") &&
      healedFailOpen.dnd.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt != null,
      ) &&
      coveredAfterHealWrite.json?.events?.find((event) => event.id === "CDND3")
        ?.dndSuppressed === true,
    JSON.stringify({ dnd: healedFailOpen?.dnd, widget: coveredAfterHealWrite.json }),
  );

  // Restoring the last valid, enabled file is another same-epoch off→on
  // transition even though its persisted revision moved backwards. The
  // runtime must promote every re-enabled source's watermark to the effective
  // revision, then retain those cutoffs when Slack is immediately disabled.
  // Otherwise an alert minted during the malformed fail-open interval could
  // escape late.
  const restorePolicyStart = afterRestart.messages.length;
  fsSync.writeFileSync(configPath, restorableConfigText);
  const restoredEnabled = await getConfig(harness.port);
  const restoredEnabledDisk = JSON.parse(fsSync.readFileSync(configPath, "utf8"));
  const restoredEnabledFrame = await afterRestart.waitFor(
    (message, index) =>
      index >= restorePolicyStart &&
      message.type === "policy" &&
      message.policy?.epoch === restoredEnabled.dnd.epoch &&
      message.policy?.revision === restoredEnabled.dnd.revision,
  );
  check(
    "restoring enabled DND after malformed fail-open promotes the current-epoch cutoff",
    ["slack", "gmail", "gcal", "reviews"].every(
      (source) =>
        dndEnabled(restoredEnabled, source) &&
        samePolicyToken(restoredEnabled.dnd.suppressedThrough?.[source], {
          epoch: restoredEnabled.dnd.epoch,
          revision: restoredEnabled.dnd.revision,
        }),
    ) &&
      !dndEnabled(restoredEnabled, "linear") &&
      restoredEnabled.dnd.epoch === healedFailOpen.dnd.epoch &&
      restoredEnabled.dnd.revision > healedFailOpen.dnd.revision &&
      samePolicyToken(
        restoredEnabled.dnd.suppressedThrough?.linear,
        healedFailOpen.dnd.suppressedThrough?.linear,
      ) &&
      restoredEnabled.dnd.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt != null,
      ) &&
      restoredEnabled.dnd.suppressedIntervals?.gcal?.some(
        (interval) => interval.endedAt == null,
      ) &&
      JSON.stringify(restoredEnabledDisk.dnd?.suppressedIntervals?.gcal) ===
        JSON.stringify(restoredEnabled.dnd.suppressedIntervals?.gcal),
    JSON.stringify(restoredEnabled.dnd),
  );
  check(
    "restored-enabled policy is broadcast with the promoted cutoff",
    policyMatchesConfig(restoredEnabledFrame.policy, restoredEnabled),
    JSON.stringify(restoredEnabledFrame),
  );

  const restoredOffPolicyStart = afterRestart.messages.length;
  const restoredOff = await patchDnd(harness.port, { slack: false });
  const restoredOffFrame = await afterRestart.waitFor(
    (message, index) =>
      index >= restoredOffPolicyStart &&
      message.type === "policy" &&
      message.policy?.epoch === restoredOff.dnd.epoch &&
      message.policy?.revision === restoredOff.dnd.revision,
  );
  check(
    "disabling restored DND retains its promoted current-epoch cutoff",
    !dndEnabled(restoredOff, "slack") &&
      samePolicyToken(
        restoredOff.dnd.suppressedThrough?.slack,
        restoredEnabled.dnd.suppressedThrough?.slack,
      ),
    JSON.stringify(restoredOff.dnd),
  );
  check(
    "restored DND disable broadcasts the retained cutoff",
    policyMatchesConfig(restoredOffFrame.policy, restoredOff),
    JSON.stringify(restoredOffFrame),
  );

  const recoveryQueueDir = tmpDir("notif-dnd-recovery-queued");
  let releaseRecoveryFire;
  const recoveryFireGate = new Promise((resolve) => { releaseRecoveryFire = resolve; });
  let recoveryNativeFireCount = 0;
  let recoveryPolicy = {
    suppressed: false,
    epoch: healedFailOpen.dnd.epoch,
    revision: healedFailOpen.dnd.revision,
    suppressedThrough: healedFailOpen.dnd.suppressedThrough?.slack,
  };
  const recoveryQueueStore = createNotificationStore({
    stateDir: recoveryQueueDir,
    now: () => 20_000,
    getAlertPolicy: () => recoveryPolicy,
    osNotify: async () => {
      recoveryNativeFireCount += 1;
      if (recoveryNativeFireCount === 1) await recoveryFireGate;
      return { ok: true };
    },
    osRemove: async () => ({ ok: true }),
  });
  try {
    recoveryQueueStore.ingest("slack", [
      { localId: "recovery-queued", priority: "action", ts: 1000 },
    ]);
    await sleep(0);
    recoveryQueueStore.ingest("slack", [
      { localId: "recovery-queued", priority: "action", ts: 2000 },
    ]);
    await sleep(0);
    recoveryPolicy = {
      suppressed: true,
      epoch: restoredEnabled.dnd.epoch,
      revision: restoredEnabled.dnd.revision,
      suppressedThrough: restoredEnabled.dnd.suppressedThrough?.slack,
    };
    recoveryPolicy = {
      suppressed: false,
      epoch: restoredOff.dnd.epoch,
      revision: restoredOff.dnd.revision,
      suppressedThrough: restoredOff.dnd.suppressedThrough?.slack,
    };
    releaseRecoveryFire();
    await sleep(20);
    check(
      "restored-enabled then disabled DND retires queued OS work minted during recovery",
      recoveryNativeFireCount === 1,
      `native fires=${recoveryNativeFireCount}`,
    );
  } finally {
    releaseRecoveryFire();
    recoveryQueueStore.shutdown();
    fsSync.rmSync(recoveryQueueDir, { recursive: true, force: true });
  }

  await afterRestart.close();

  // A config written before the Reviews bell existed has no `reviews` key at
  // all. It must load as a valid file (a fail-open load would clear every
  // bell), keep the other sources' persisted values, and leave Reviews
  // alerting by default.
  const legacyConfig = JSON.parse(restorableConfigText);
  for (const field of ["sources", "suppressedThrough", "suppressedIntervals"]) {
    if (legacyConfig.dnd?.[field]) delete legacyConfig.dnd[field].reviews;
  }
  fsSync.writeFileSync(configPath, JSON.stringify(legacyConfig, null, 2));
  await harness.restart();
  const legacyLoaded = await getConfig(harness.port);
  check(
    "a pre-Reviews config without a reviews key loads with Reviews DND off",
    !dndEnabled(legacyLoaded, "reviews") &&
      legacyLoaded.dnd.suppressedThrough?.reviews == null &&
      ["slack", "gmail", "gcal"].every((source) => dndEnabled(legacyLoaded, source)) &&
      !dndEnabled(legacyLoaded, "linear") &&
      legacyLoaded.widgets?.dndRecoveryProbe?.ackUpstreamPolicy?.read === true,
    JSON.stringify(legacyLoaded.dnd),
  );
  const legacyClient = await connectNotif(harness.port);
  await legacyClient.hello({ subscriptions: SUBS, focused: false });
  const legacyPolicy = await legacyClient.waitFor((message) => message.type === "policy");
  check(
    "the pre-Reviews config's policy frame reports Reviews as not silenced",
    legacyPolicy.policy?.sources?.reviews === false &&
      policyMatchesConfig(legacyPolicy.policy, legacyLoaded),
    JSON.stringify(legacyPolicy),
  );
  const firesBeforeLegacyReview = harness.osFires().length;
  const legacyReviewDelta = await publishReviewAndWait(
    legacyClient,
    harness.port,
    reviewPartial("rvdndlegacy", Date.now() + 9000, "Review ready · #12794"),
  );
  await sleep(200);
  check(
    "Reviews alerts (toast + one OS push) under a config that never mentioned it",
    legacyReviewDelta.alert?.toast === true &&
      legacyReviewDelta.alert?.os === true &&
      harness.osFires().length === firesBeforeLegacyReview + 1 &&
      harness.osFires().at(-1)?.id === "reviews:rvdndlegacy",
    JSON.stringify({ delta: legacyReviewDelta, fires: harness.osFires().slice(-2) }),
  );
  await legacyClient.close();
} finally {
  await harness.shutdown();
}

finish("probe-notif-dnd");
