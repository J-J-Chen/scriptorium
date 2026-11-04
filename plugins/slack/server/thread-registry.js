// @ts-check
// plugins/slack/server/thread-registry.js — the Slack thread registry (phase 3
// increment 3.20a; server.js declared it until then): the bounded registry of
// recent thread roots in slackNotif.durable.threads, its priority order, the
// sweep caps and the Messages recent-threads index. The declarations are
// server.js's, verbatim, inside a factory over the three names they read from
// the plugin's register() scope; probe-slack-thread-selection runs this module.
// Imports and declares only: no top-level work.
import { compareSlackTimestamps, isSlackIdShape, isSlackTimestamp } from "./slack-common.js";
import { latestSlackMessageTs, selectSlackThreadCandidates } from "./slack-notifications.js";

export function createSlackThreadRegistry({ slackNotif, isSlackThreadFollowed, scheduleSlackNotifStateSave }) {
function normalizeSlackThreadActivityTs(value, fallbackTs = null) {
  if (isSlackTimestamp(value)) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric.toFixed(6);
  return isSlackTimestamp(fallbackTs) ? fallbackTs : null;
}

function slackTrackedThreadPriority(thread) {
  // A followed thread is the app's own, strongest signal — above Slack's
  // auto-subscribe. It sorts first so the cap slice in pruneSlackThreads keeps it.
  if (isSlackThreadFollowed(thread?.channel, thread?.threadTs)) return -1;
  if (thread?.subscribedHint === true) return 0;
  if (thread?.participantHint === true && thread?.subscribedHint !== false) return 1;
  if (thread?.participantHint === true) return 2;
  if (thread?.subscribedHint === false) return 4;
  return 3;
}

function compareSlackTrackedThreads(left, right) {
  const priority = slackTrackedThreadPriority(left) - slackTrackedThreadPriority(right);
  if (priority) return priority;
  const activity = compareSlackTimestamps(right?.lastActivityTs, left?.lastActivityTs);
  if (activity) return activity;
  return String(left?.threadTs || "").localeCompare(String(right?.threadTs || ""));
}

// Pick roots fairly across conversations. A single firehose channel may own
// most of the 100-entry registry, but it gets only one candidate per round.
// Within each channel, known-followed and likely-participant roots go first.

// Slack exposes no supported "list my threads" method. Socket Mode, explicit
// follows, notification sweeps, and authoritative timeline reads already keep a
// small persisted registry of recent roots. Return that metadata directly: this
// route seeds navigation, so synchronously hydrating 30 roots through
// conversations.replies delayed first paint and created a needless request
// burst. The selected-thread route remains authoritative and updates these
// hints when it reads Slack.
function readRecentSlackMessageThreads(options) {
  pruneSlackThreads();
  return selectSlackThreadCandidates(options.limit, undefined, {
        slackNotif,
        offsets: slackNotif.offsets.messagesThreadIndex,
        isSlackThreadFollowed,
        compareSlackTrackedThreads,
        slackTrackedThreadPriority,
        SLACK_THREAD_PROBE_CAP,
      })
    .map((item) => {
      const followed = isSlackThreadFollowed(item.channel, item.threadTs);
      const subscribed = followed || item.subscribedHint === true;
      const latestActivityTs = normalizeSlackThreadActivityTs(
        item.lastActivityTs,
        item.threadTs,
      );
      return {
        conversationId: item.channel,
        threadTs: item.threadTs,
        latestActivityTs,
        metadataOnly: true,
        followed,
        participantHint: item.participantHint === true,
        subscribedHint:
          typeof item.subscribedHint === "boolean" ? item.subscribedHint : null,
        // Keep the old envelope usable by a tab running pre-cutover frontend
        // code. This is deliberately a metadata stub, never represented as a
        // fetched message: text/author content loads only when the thread opens.
        root: {
          ts: item.threadTs,
          latestReplyTs:
            compareSlackTimestamps(latestActivityTs, item.threadTs) > 0
              ? latestActivityTs
              : null,
          threadSubscribed: subscribed,
          threadSubscriptionKnown:
            followed || typeof item.subscribedHint === "boolean",
          threadParticipantHint: item.participantHint === true,
          metadataOnly: true,
        },
      };
    });
}

// The Messages recent-threads index runs the same selector with its OWN
// rotation state: it reloads on every slack-changed while the page is open,
// and sharing the sweeps' offsets reset them to 0 each time (every 4-slot read
// then probed the same few followed/subscribed roots).
function slackMessagesThreadIndexOffsets() {
  return { followedProbe: 0, threadPreferredProbe: 0, threadWeakProbe: 0 };
}

const SLACK_THREAD_TRACK_CAP = 100; // registry size (priority, then newest activity)
const SLACK_THREAD_PROBE_CAP = 30; // probed per sweep
const SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP = 4; // bounded mention recovery per full sweep
const SLACK_THREAD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function registerSlackThread(channel, threadTs, activityTs, hints = {}) {
  if (
    !slackNotif.durable.activityIdentityKey ||
    !isSlackIdShape(channel || "") ||
    !isSlackTimestamp(threadTs)
  ) {
    return false;
  }
  const key = `${channel}:${threadTs}`;
  const at = normalizeSlackThreadActivityTs(activityTs, threadTs);
  const prev = slackNotif.durable.threads[key];
  const latestActivityTs = latestSlackMessageTs(prev?.lastActivityTs, at);
  const next = {
    channel,
    threadTs,
    lastActivityTs: latestActivityTs,
    ...(prev?.participantHint === true || hints.participantHint === true
      ? { participantHint: true }
      : {}),
    ...(typeof hints.subscribedHint === "boolean"
      ? { subscribedHint: hints.subscribedHint }
      : typeof prev?.subscribedHint === "boolean"
        ? { subscribedHint: prev.subscribedHint }
        : {}),
    ...(prev?.mentionScanCursor && prev?.mentionScanOldest
      ? {
          mentionScanCursor: prev.mentionScanCursor,
          mentionScanOldest: prev.mentionScanOldest,
        }
      : {}),
  };
  if (
    prev &&
    prev.lastActivityTs === next.lastActivityTs &&
    prev.participantHint === next.participantHint &&
    prev.subscribedHint === next.subscribedHint &&
    prev.mentionScanCursor === next.mentionScanCursor &&
    prev.mentionScanOldest === next.mentionScanOldest
  ) {
    return false;
  }
  slackNotif.durable.threads[key] = next;
  pruneSlackThreads();
  scheduleSlackNotifStateSave();
  return true;
}

function pruneSlackThreads() {
  const cutoff = (Date.now() - SLACK_THREAD_MAX_AGE_MS) / 1000;
  const entries = Object.entries(slackNotif.durable.threads)
    // A followed thread is never aged out: the user asked to keep hearing about
    // it, and a long-quiet followed thread must survive to notify on its next
    // reply. Priority -1 also keeps it inside the cap slice below.
    .filter(
      ([, t]) => isSlackThreadFollowed(t.channel, t.threadTs) || Number(t.lastActivityTs || 0) >= cutoff,
    )
    .sort((a, b) => compareSlackTrackedThreads(a[1], b[1]));
  slackNotif.durable.threads = Object.fromEntries(entries.slice(0, SLACK_THREAD_TRACK_CAP));
}

  return {
    SLACK_THREAD_TRACK_CAP,
    SLACK_THREAD_PROBE_CAP,
    SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
    SLACK_THREAD_MAX_AGE_MS,
    normalizeSlackThreadActivityTs,
    slackTrackedThreadPriority,
    compareSlackTrackedThreads,
    registerSlackThread,
    pruneSlackThreads,
    slackMessagesThreadIndexOffsets,
    readRecentSlackMessageThreads,
  };
}
