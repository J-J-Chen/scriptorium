// Unit probe for the external-source mappers (notification-sources.js and the
// slack, linear and google plugins' connector.js). These
// are pure functions (source notification shape -> canonical partial), so they
// can be verified deterministically without live tokens. Guards the §10 source
// invariants that survive into the canonical entity (Slack watermark ts, Linear
// url-for-every-type, Gmail born-once id, GCal expiry=end + lead window), plus
// the WAKE wake card (mapTaskWake: identity, episode ts, in-app deep link, raw).
import { check, finish } from "./notif-probe-lib.mjs";
import { mapTaskWake, slackTs } from "../notification-sources.js";
// Slack's mapper and connector are the slack plugin's (3.20a, M3): a core probe
// that spans core may import a plugin's server/** (probe-plugin-layering (e)).
import { mapSlack, registerSlackConnector, slackNotificationRef } from "../plugins/slack/server/connector.js";
// Linear's is the linear plugin's (3.11).
import { mapLinear } from "../plugins/linear/server/connector.js";
// Gmail's and Calendar's are the google plugin's (3.10).
import { mapGcalReminder, mapGmail } from "../plugins/google/server/connector.js";

// --- Slack ---
const dmRef = { conversationId: "D123", threadTs: null, ts: "1700000000.000200" };
const dm = mapSlack({ id: "D123", ref: dmRef, direct: true, title: "Ada", summary: "ping", url: "https://slack.test/dm", latestTs: "1700000000.000200", createdAt: "2026-06-17T00:00:00Z" });
check("slack DM -> type dm, priority action", dm.type === "dm" && dm.priority === "action");
check("slack DM watermark ts from latestTs (seconds->ms)", dm.ts === 1700000000000, `ts=${dm.ts}`);
const dmOpenTarget = decodeURIComponent(dm.deepLink.slice("#open=".length));
check(
  "slack DM deep-links to the exact Messages target and retains raw Slack URLs",
  dmOpenTarget.startsWith("slack:") &&
    JSON.stringify(JSON.parse(dmOpenTarget.slice("slack:".length))) === JSON.stringify(dmRef) &&
    dm.raw?.url === "https://slack.test/dm",
);
check("slack groupKey is conversation id", dm.groupKey === "D123");

const legacyThreadRef = slackNotificationRef({
  id: "C9:1700000001.000100",
  type: "thread",
  latestTs: "1700000002.000200",
});
check(
  "legacy Slack thread cards retain a destination fallback",
  legacyThreadRef?.conversationId === "C9" &&
    legacyThreadRef.threadTs === "1700000001.000100" &&
    legacyThreadRef.ts === "1700000002.000200",
);

const chanAll = mapSlack({ id: "C9", direct: false, mode: "all", title: "#general", createdAt: "2026-06-17T00:00:00Z" });
check("slack channel in 'all' mode -> fyi", chanAll.priority === "fyi");
const chanMentions = mapSlack({ id: "C9", direct: false, mode: "mentions", title: "#general" });
check("slack channel in 'mentions' mode -> action", chanMentions.priority === "action");

// Per-channel levels. `level` is the current field, `mode` the legacy 2-value
// alias; a card from a DEMOTED channel only exists because something was
// addressed to you, so it stays `action`.
const levelAll = mapSlack({ id: "C9", direct: false, level: "all", mode: "all", title: "#general" });
check("slack channel at level 'all' -> fyi", levelAll.priority === "fyi");
for (const level of ["mentions-broadcasts", "mentions", "muted"]) {
  const card = mapSlack({ id: "C9", direct: false, level, mode: "mentions", title: "#general" });
  check(`slack channel at level '${level}' -> action`, card.priority === "action", card.priority);
}
check(
  "an explicit level wins over a stale legacy mode",
  mapSlack({ id: "C9", direct: false, level: "all", mode: "mentions" }).priority === "fyi" &&
    mapSlack({ id: "C9", direct: false, level: "muted", mode: "all" }).priority === "action",
);
// Thread cards carry no channel level and stay action — a subscribed thread's
// replies are individually meaningful. Pinned so the level rewrite cannot quietly
// demote every thread reply out of OS push.
check(
  "thread cards (no level, no mode) stay action",
  mapSlack({ id: "C9:1700000001.000100", type: "thread", direct: false, title: "#general · thread" })
    .priority === "action",
);
check("slackTs falls back to createdAt when no latestTs", slackTs({ createdAt: "2026-06-17T00:00:00Z" }) === Date.parse("2026-06-17T00:00:00Z"));

// Realtime transport health is a secondary signal: it should surface while the
// upstream read is healthy, but must never hide a more actionable auth/API error.
let slackReadResult = { configured: true, notifications: [] };
let slackConnector;
registerSlackConnector(
  {
    registerConnector(connector) {
      if (connector.source === "slack") slackConnector = connector;
    },
  },
  {
    readSlack: async () => slackReadResult,
    slackHealth: () => ({
      state: "degraded",
      detail: "Slack realtime connection is down.",
    }),
  },
);
await slackConnector.reconcile();
check(
  "slack health reports realtime degradation after a healthy upstream read",
  slackConnector.health().state === "degraded" &&
    slackConnector.health().detail === "Slack realtime connection is down.",
);
slackReadResult = {
  configured: true,
  notifications: [],
  error: "Slack token authentication failed.",
  checkedAt: 1234,
};
await slackConnector.reconcile();
const slackAuthHealth = slackConnector.health();
check(
  "slack upstream auth health takes precedence over realtime degradation",
  slackAuthHealth.state === "auth-expired" &&
    slackAuthHealth.detail === slackReadResult.error &&
    slackAuthHealth.checkedAt === 1234,
);
slackReadResult = {
  configured: true,
  notifications: [],
  error: "Slack API unavailable.",
  checkedAt: 5678,
};
await slackConnector.reconcile();
const slackApiHealth = slackConnector.health();
check(
  "slack upstream API health takes precedence over realtime degradation",
  slackApiHealth.state === "degraded" &&
    slackApiHealth.detail === slackReadResult.error &&
    slackApiHealth.checkedAt === 5678,
);

// --- Linear ---
const assigned = mapLinear({ id: "L1", type: "issueAssignedToYou", label: "Assigned", actor: "Bo", title: "ENG-1 Fix", url: "https://linear.app/x/issue/ENG-1", createdAt: "2026-06-17T00:00:00Z" });
check("linear assignment -> action", assigned.priority === "action");
check("linear clicks route into Inbox", assigned.deepLink === "#open=linear:L1");
const pr = mapLinear({ id: "L2", type: "", label: "PR review requested", title: "PR #5", url: "https://linear.app/x/pr" });
check("linear PR-review (no type) still action via label", pr.priority === "action" && pr.deepLink === "#open=linear:L2");
const prComment = mapLinear({
  id: "L4",
  type: "pullRequestCommented",
  label: "PR comment",
  actor: "Zeb",
  title: "PR #5",
  summary: "Please fix the silent path.",
});
check("linear PR comment body is the comment", prComment.body === "Please fix the silent path." && prComment.priority === "action");
const statusChange = mapLinear({ id: "L3", type: "issueStatusChanged", label: "Status changed", title: "ENG-9" });
check("linear status-change -> fyi", statusChange.priority === "fyi");

// --- Gmail ---
const mail = mapGmail({ id: "m1", subject: "Invoice", actor: "billing@x.com", url: "https://mail/m1", createdAt: 1700000000000 });
check("gmail -> type email, priority fyi", mail.type === "email" && mail.priority === "fyi");
check("gmail ts is internalDate ms as-is", mail.ts === 1700000000000);
check("gmail groups by sender", mail.groupKey === "billing@x.com");

// --- GCal reminder lead window + expiry ---
const start = 1700000000000;
const end = start + 30 * 60 * 1000;
const ev = { id: "e1", title: "Standup", start: new Date(start).toISOString(), end: new Date(end).toISOString(), allDay: false, calendar: "Work" };
const lead = 5 * 60 * 1000;
check("gcal: before the lead window -> no reminder", mapGcalReminder(ev, start - lead - 1, lead) === null);
const due = mapGcalReminder(ev, start - lead + 1, lead);
check("gcal: inside the lead window -> reminder", due && due.type === "event-reminder");
check("gcal: expiry === event end", due && due.expiry === end);
check("gcal: ts === event start", due && due.ts === start);
check("gcal: after the event ends -> no reminder (expiry handles it)", mapGcalReminder(ev, end + 1, lead) === null);
check("gcal: all-day events are not reminders", mapGcalReminder({ ...ev, allDay: true }, start, lead) === null);

// --- WAKE (a slept task returned) ---
const DAY_MS = 24 * 60 * 60 * 1000;
const wakeAt = new Date(2026, 9, 8, 16, 0, 0).getTime();
const coolTask = {
  id: "manual:m1-1",
  source: "manual",
  lane: "cool",
  state: "tray",
  title: "vendor followup",
  deepLink: "https://linear.app/x/issue/ENG-1",
  sourceRef: null,
  trigger: { date: wakeAt, watermark: null, who: null, anchored: false },
  lastWake: { at: wakeAt + 2000, reason: "date", from: "asleep" },
};
const wakeCard = mapTaskWake(coolTask);
check("wake: id is wake:<taskId> (localId = task id)", wakeCard.localId === "manual:m1-1");
check("wake: type task-woke, priority action", wakeCard.type === "task-woke" && wakeCard.priority === "action");
check("wake: ts is lastWake.at (the episode identity)", wakeCard.ts === wakeAt + 2000);
check("wake: title is the task title", wakeCard.title === "vendor followup");
check(
  "wake: deepLink is the in-app #open=wake:<id> hash, NEVER the task's http link",
  wakeCard.deepLink === `#open=${encodeURIComponent("wake:manual:m1-1")}` && !/^https?:/.test(wakeCard.deepLink),
);
check("wake: a date wake says the sleep is up and names its time", /^Your sleep is up · \d{1,2}:\d{2}/.test(wakeCard.body), wakeCard.body);
check(
  "wake: raw carries the routing facts",
  wakeCard.raw.taskId === "manual:m1-1" && wakeCard.raw.source === "manual" && wakeCard.raw.lane === "cool" &&
    wakeCard.raw.reason === "date" && wakeCard.raw.wokeFrom === "asleep" && wakeCard.raw.terminalId === null &&
    wakeCard.raw.slackRef === null && wakeCard.raw.url === "https://linear.app/x/issue/ENG-1",
);
check(
  "wake: title/body are byte-stable for one episode",
  JSON.stringify([mapTaskWake(coolTask).title, mapTaskWake(coolTask).body]) === JSON.stringify([wakeCard.title, wakeCard.body]),
);
const nextEpisode = mapTaskWake({ ...coolTask, lastWake: { ...coolTask.lastWake, at: wakeAt + DAY_MS } });
check("wake: a later episode advances ts (re-alerts)", nextEpisode.ts > wakeCard.ts);
check("wake: a task with no lastWake maps to null", mapTaskWake({ ...coolTask, lastWake: null }) === null);
const tomorrow = mapTaskWake({ ...coolTask, lastWake: { at: wakeAt + DAY_MS, reason: "date", from: "asleep" } });
check("wake: a wake on another day than its due date names the day", /^Your sleep is up · [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2} \d/.test(tomorrow.body), tomorrow.body);
const bodies = Object.fromEntries(
  ["watermark", "resurface", "backstop", "parole", "signal"].map((reason) => [
    reason,
    mapTaskWake({ ...coolTask, trigger: { ...coolTask.trigger, who: "Quinn" }, lastWake: { at: wakeAt, reason, from: "waiting" } }).body,
  ]),
);
check("wake: watermark/resurface say New activity", bodies.watermark === "New activity" && bodies.resurface === "New activity");
check("wake: backstop names who and the backstop time", /^No word from Quinn · backstop /.test(bodies.backstop), bodies.backstop);
check("wake: parole names the parole time", /^Parked until .* · it's back$/.test(bodies.parole), bodies.parole);
check("wake: a cool waiting signal is new activity", bodies.signal === "New activity while you waited");
check(
  "wake: an agent signal says Agent update",
  mapTaskWake({ ...coolTask, sourceRef: { source: "agent", key: "T1" }, lastWake: { at: wakeAt, reason: "signal", from: "waiting" } }).body === "Agent update",
);
const hotWake = mapTaskWake({
  id: "hot:T9",
  source: "agent",
  lane: "hot",
  state: "open",
  title: "claude · APP › 1265",
  deepLink: "",
  sourceRef: { source: "agent", key: "T9" },
  trigger: { date: null, watermark: null, who: null, anchored: false },
  lastWake: { at: wakeAt, reason: "date", from: "asleep" },
});
check(
  "wake: a hot loop carries its terminal id, no url, and names the wake time",
  hotWake.raw.lane === "hot" && hotWake.raw.terminalId === "T9" && hotWake.raw.url === null &&
    /^Your sleep is up · \d/.test(hotWake.body),
);
const slackKey = JSON.stringify(["slack-message-watch", 1, "T1", "U1", "C42", "1700000000.000100", null]);
const slackWake = mapTaskWake({ ...coolTask, id: "slack:w1-1", source: "slack", sourceRef: { source: "slack", key: slackKey } });
check(
  "wake: a Slack watch's tuple key parses into the Messages ref",
  JSON.stringify(slackWake.raw.slackRef) === JSON.stringify({ conversationId: "C42", threadTs: "1700000000.000100", ts: null }),
);
const structuredSlack = mapTaskWake({ ...coolTask, sourceRef: { source: "slack", key: { conversationId: "C7", ts: "1.2" } } });
check(
  "wake: a structured Slack key maps too",
  JSON.stringify(structuredSlack.raw.slackRef) === JSON.stringify({ conversationId: "C7", threadTs: null, ts: "1.2" }),
);
check(
  "wake: a non-watch Slack key carries no slackRef",
  mapTaskWake({ ...coolTask, sourceRef: { source: "slack", key: "plain" } }).raw.slackRef === null,
);

finish("probe-notif-sources");
