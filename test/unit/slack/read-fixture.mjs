// A fake reader ctx for the notification-read phase tests (phase 4 increment
// 4.22b): every collaborator the phases take, recording each call in `calls`,
// over a fictional workspace (T0ACME, viewer U0VIEWER). `api` answers
// slackApiGet by method; any other method throws, so a phase that reaches
// Slack unexpectedly fails its test by name.

export const TEAM = "T0ACME";
export const ME = "U0VIEWER";
export const IDENTITY = Object.freeze({ token: "fictional-user-token" });

export function slice(overrides = {}) {
  return {
    unreadCount: 0,
    mentionCount: 0,
    broadcastCount: 0,
    observedNewestTs: null,
    newestText: "",
    newestBlocks: null,
    newestTs: null,
    newestMentionText: "",
    newestMentionBlocks: null,
    newestMentionTs: null,
    threadReplies: [],
    threadRoots: [],
    truncated: false,
    readFailure: false,
    ...overrides,
  };
}

// A probed conversation as discover leaves it in read.capped / read.probed.
export function probedItem(info, { lastRead = null, display = 0, recency = 0, base = { id: info.id } } = {}) {
  return { info, lastRead, latestTs: info.latest?.ts || null, display, recency, base };
}

export function fakeCtx({ api = {}, slices = {}, ...overrides } = {}) {
  const calls = [];
  const note = (...entry) => calls.push(entry);
  const ctx = {
    calls,
    slackApiGet: async (method, token, params, opts) => {
      note("api", method, params, opts?.priority);
      if (!api[method]) throw new Error(`unexpected Slack call ${method}`);
      return api[method](params);
    },
    slackErrorMessage: (code) => `Slack said ${code}`,
    currentSlackSocketObservation: () => ({ ready: false, replaying: false, readyAt: 0, generation: 3 }),
    slackSocketObservationCoversActivity: () => false,
    slackNotificationSocketActivityGeneration: ({ id }) => {
      note("generation", id);
      return `gen:${id}`;
    },
    slackSocketThreadParticipantHint: (latest, myId) => `hint:${latest.user || "?"}:${myId}`,
    slackNotificationIdentityIsCurrent: () => true,
    slackActivityIdentityKey: (teamId, myId) => `${teamId}:${myId}`,
    reconcileSlackNotificationOwner: (teamId, myId) => note("owner", teamId, myId),
    setSlackConversationActivityIdentity: (teamId, myId) => note("activity-identity", teamId, myId),
    adoptSlackUserNameIdentity: (key) => note("names", key),
    slackResolveUserName: async (_identity, id) => `name-of-${id}`,
    slackDecodeText: async (_identity, text) => text,
    slackNotif: {
      members: null,
      directThreadReads: new Map(),
      pendingChannelThreads: new Map(),
      durable: { threads: {}, dismissed: {} },
    },
    registerSlackThread: (channel, threadTs, lastActivityTs, hints) => note("register", channel, threadTs, lastActivityTs, hints),
    isSlackThreadFollowed: () => false,
    dismissSlackNotifThrough: () => {},
    registerSlackConversationActivity: (id, ts) => note("activity", id, ts),
    knownSlackConversationActivity: () => null,
    slackTrackedThreadPriority: () => 0,
    slackChannelNotifyLevel: () => "all",
    slackListConversations: async () => {
      throw new Error("unexpected users.conversations");
    },
    slackUnreadSlice: async (token, id, lastRead, myId) => {
      note("slice", id, lastRead, myId);
      return slices[id] ?? slice();
    },
    slackHistoryThreadRoots: (messages) =>
      messages.filter((m) => m.latest_reply).map((m) => ({ threadTs: m.ts, latestReplyTs: m.latest_reply, participantHint: "root" })),
    slackConversationLatestReadInThread: () => false,
    selectSlackConversationProbeCandidates: (conversations, cap) => conversations.slice(0, cap),
    selectSlackConversationEnrichCandidates: (unread, cap) => unread.slice(0, cap),
    rotateSlackCandidates: (items, cap) => items.slice(0, cap),
    slackTagNotificationReadMeta: (result, meta) => ({ ...result, meta }),
    slackThreadNotifications: async (...args) => {
      note("threads", ...args);
      return [];
    },
    SLACK_NOTIF_CONCURRENCY: 4,
    SLACK_NOTIF_SCAN_CAP: 80,
    SLACK_NOTIF_ENRICH_CAP: 25,
    SLACK_THREAD_PROBE_CAP: 12,
    SLACK_DIRECT_ROOT_RECOVERY_CAP: 5,
    ...overrides,
  };
  return ctx;
}

// The record discover hands the later phases, as a broad read leaves it.
export function discoveredRead(overrides = {}) {
  const partialFailures = [];
  return {
    identity: IDENTITY,
    token: IDENTITY.token,
    priority: "background",
    signal: undefined,
    enrichCap: 25,
    threadProbeCap: 12,
    limited: false,
    targeted: false,
    targetByConversation: new Map(),
    provedTargetKeys: new Set(),
    completedTargetKeys: new Set(),
    partialFailures,
    noteFailure: (failure) => {
      if (failure) partialFailures.push(failure);
    },
    socketObservation: { ready: false, replaying: false, readyAt: 0, generation: 3 },
    missedRealtimeActivity: false,
    missedRealtimeActivities: [],
    observeConversationActivity: () => {},
    teamUrl: "https://acme.example.slack.com/",
    teamId: TEAM,
    myId: ME,
    base: { configured: true, workspaceUrl: "https://acme.example.slack.com/", appUrl: "slack://team" },
    probed: [],
    capped: [],
    ...overrides,
  };
}
