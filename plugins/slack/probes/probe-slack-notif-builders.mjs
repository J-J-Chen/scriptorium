// Unit probe for the extracted Slack notification card builders + helpers
// (slack-notifications.js). The builders were inline
// slackMapLimited closures; now they are pure over (item|t, ctx), so their card
// DECISIONS are checkable here without a server, a token, or the reader loop:
//   * a group-DM (mpim) card's cleaned title;
//   * a channel card gated by each of the four notify levels via
//     slackChannelCardPassesLevel;
//   * a thread card that surfaces ONLY via `followed` in a muted channel;
//   * the caught-up thread-ownership proof requires the owning thread to have an
//     observed thread card id (ctx.observedThreadCardIds);
//   * rankScanCandidates prefers the activity index over c.updated (the 2026-07-28
//     missed-@here / flicker fix);
//   * the pure url / target-key / shape helpers.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { slackMpimTitle } from "../server/slack-display.js";
import {
  buildSlackConversationCard,
  buildSlackSocketEventCards,
  buildSlackThreadCard,
  latestSlackMessageTs,
  normalizeSlackNotificationTargets,
  rankScanCandidates,
  rememberSlackDirectThreadReads,
  selectSlackThreadCandidates,
  slackAppUrl,
  slackConversationUrl,
  slackDirectThreadReadThrough,
  slackMessageIsConversationVisible,
  slackMessageIsNotificationActivity,
  slackNotificationTargetKey,
  slackThreadUrl,
} from "../server/slack-notifications.js";

const NOOP = () => {};
const IDENTITY = { token: "xoxp-test" };

function makeSlice(overrides = {}) {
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

function makeConvCtx(overrides = {}) {
  const { slice, channelLevel = "all", ...rest } = overrides;
  return {
    unreadSlices: new Map(slice ? [[rest.__id || "C1", slice]] : []),
    unreadSliceSocketEventSeqs: new Map(),
    targeted: false,
    targetByConversation: new Map(),
    observedThreadCardIds: new Set(),
    threadOwnershipProofs: [],
    provedTargetKeys: new Set(),
    completedTargetKeys: new Set(),
    identity: IDENTITY,
    myId: "Ume",
    teamId: "T1",
    teamUrl: "https://acme.slack.com/",
    priority: "background",
    signal: undefined,
    observeConversationActivity: NOOP,
    slackConversationLatestReadInThread: () => false,
    dismissSlackNotifThrough: NOOP,
    slackChannelNotifyLevel: () => channelLevel,
    slackResolveUserName: async () => "alice",
    slackDecodeText: async (_identity, text) => text,
    ...rest,
  };
}

const item = (info, { latestTs = "100.0001", display = 0, base = {} } = {}) => ({
  info,
  latestTs,
  display,
  base,
});

// --- 1. group-DM (mpim) card uses the cleaned slackMpimTitle -----------------
{
  const ctx = makeConvCtx({
    __id: "G1",
    slice: makeSlice({ unreadCount: 2, observedNewestTs: "100.0001", newestTs: "100.0001", newestText: "hey" }),
  });
  const card = await buildSlackConversationCard(
    item({ id: "G1", is_mpim: true, name: "mpdm-alice--bob-1", latest: { text: "hey", ts: "100.0001" } }, { display: 2 }),
    ctx,
  );
  check("mpim card is built with type=mpim", card && card.type === "mpim", JSON.stringify(card?.type));
  check(
    "mpim card title is the cleaned slackMpimTitle form",
    card?.title === slackMpimTitle("mpdm-alice--bob-1"),
    `${card?.title} vs ${slackMpimTitle("mpdm-alice--bob-1")}`,
  );
}

// --- 2. channel card gated by each of the four notify levels -----------------
async function channelCard(level, sliceOverrides, display = 0) {
  const ctx = makeConvCtx({ __id: "C1", channelLevel: level, slice: makeSlice(sliceOverrides) });
  return buildSlackConversationCard(
    item({ id: "C1", name: "general", latest: { text: "hi", ts: "100.0001" } }, { display }),
    ctx,
  );
}
{
  const card = await buildSlackConversationCard(
    item({ id: "C1" }, { base: { id: "C1", name: "general" } }),
    makeConvCtx({ slice: makeSlice({ unreadCount: 1, newestTs: "100.0001" }) }),
  );
  check(
    "channel title retains the list name when conversations.info omits it",
    card?.title === "#general" && card?.name === "general",
    JSON.stringify(card),
  );
}
// plain unread (no mention/broadcast): only `all` surfaces it.
for (const level of ["all", "mentions-broadcasts", "mentions", "muted"]) {
  const card = await channelCard(level, { unreadCount: 3, newestTs: "100.0001" }, 3);
  const expect = level === "all";
  check(
    `channel plain-unread card ${expect ? "built" : "suppressed"} at level "${level}"`,
    Boolean(card) === expect,
    `card=${Boolean(card)} expect=${expect}`,
  );
}
// a direct mention: surfaces at every level except muted.
for (const level of ["all", "mentions-broadcasts", "mentions", "muted"]) {
  const card = await channelCard(
    level,
    { unreadCount: 1, mentionCount: 1, newestMentionTs: "100.0001", newestMentionText: "@you" },
    1,
  );
  const expect = level !== "muted";
  check(
    `channel mention card ${expect ? "built" : "suppressed"} at level "${level}"`,
    Boolean(card) === expect,
    `card=${Boolean(card)} expect=${expect}`,
  );
}

// A viewer can read an explicitly-authorized Socket DM before its target REST
// request completes. The cursor is positive no-card evidence and completes the
// target so the provisional card can be retracted.
{
  const ctx = makeConvCtx({
    __id: "D1",
    slice: makeSlice(),
    targeted: true,
    targetByConversation: new Map([["D1", {
      includeConversation: true,
      conversationActivityTs: "100.0001",
    }]]),
  });
  const card = await buildSlackConversationCard(
    item({
      id: "D1",
      is_im: true,
      user: "Ualice",
      last_read: "100.0001",
      latest: { text: "already read", ts: "100.0001" },
    }),
    ctx,
  );
  check(
    "a DM target already covered by last_read builds no card",
    card === null,
    JSON.stringify(card),
  );
  check(
    "the read-through DM cursor completes the exact Socket target",
    ctx.completedTargetKeys.has("D1:conversation"),
    JSON.stringify([...ctx.completedTargetKeys]),
  );
}

// --- 4. caught-up thread-ownership proof requires an observed thread card id --
async function ownershipCase(observed) {
  const ctx = makeConvCtx({
    __id: "C9",
    slice: makeSlice({
      unreadCount: 1,
      threadReplies: [{ ts: "71.0001", thread_ts: "70.0001" }],
    }),
  });
  if (observed) ctx.observedThreadCardIds.add("C9:70.0001");
  const card = await buildSlackConversationCard(
    item({ id: "C9", name: "proj", latest: { text: "x", ts: "71.0001" } }, { latestTs: "71.0001", display: 0 }),
    ctx,
  );
  return { card, proofs: ctx.threadOwnershipProofs };
}
{
  const owned = await ownershipCase(true);
  check(
    "complete slice whose only unread is an OBSERVED owned thread reply builds no conversation card",
    owned.card === null,
    JSON.stringify(owned.card?.id),
  );
  check(
    "…and records a thread-ownership proof instead",
    owned.proofs.length === 1 && owned.proofs[0].id === "C9",
    JSON.stringify(owned.proofs),
  );
  const unowned = await ownershipCase(false);
  check(
    "an UNOBSERVED thread reply is not treated as owned (no proof shortcut)",
    unowned.proofs.length === 0,
    JSON.stringify(unowned.proofs),
  );
}

// --- 3. thread card surfaces ONLY via followed in a muted channel ------------
function makeThreadCtx(overrides = {}) {
  const { channelLevel = "muted", followed = true, head, tail, ...rest } = overrides;
  const defaultHead = {
    ok: true,
    messages: [{ ts: "50.0001", latest_reply: "60.0002", last_read: "0", reply_count: 2, subscribed: false, user: "Uroot" }],
  };
  const defaultTail = {
    ok: true,
    messages: [
      { ts: "50.0001", user: "Uroot", text: "root" },
      { ts: "60.0002", user: "Uother", text: "a reply", blocks: null },
    ],
    response_metadata: {},
  };
  return {
    slackNotif: { durable: { dismissed: {}, threads: {} } },
    identity: IDENTITY,
    myId: "Ume",
    teamId: "T1",
    teamUrl: "https://acme.slack.com/",
    priority: "background",
    signal: undefined,
    token: "xoxp-test",
    exactTargets: false,
    priorityByKey: new Map(),
    unsubscribedProbeKeys: new Set(),
    infoById: new Map([["C1", { id: "C1", name: "general", is_im: false, is_mpim: false }]]),
    onReadFailure: NOOP,
    onTargetProof: NOOP,
    onTargetCompletion: NOOP,
    slackApiGet: async (_method, _token, params) =>
      (params.limit === 1 ? (head || defaultHead) : (tail || defaultTail)),
    slackNotificationIdentityIsCurrent: () => true,
    slackNotificationIsTerminallyAbsent: () => false,
    retireSlackTrackedThreadIfUnfollowed: NOOP,
    registerSlackThread: NOOP,
    slackReferencedUserIds: () => [],
    isSlackThreadFollowed: () => followed,
    slackResolveUserName: async () => "alice",
    slackDecodeText: async (_identity, text) => text,
    slackChannelNotifyLevel: () => channelLevel,
    updateSlackThreadMentionScan: NOOP,
    ...rest,
  };
}
const trackedThread = { channel: "C1", threadTs: "50.0001", lastActivityTs: "60.0002" };
{
  const followedCard = await buildSlackThreadCard(trackedThread, makeThreadCtx({ channelLevel: "muted", followed: true }));
  check(
    "followed thread in a MUTED channel still builds a thread card",
    followedCard && followedCard.type === "thread" && followedCard.followed === true,
    JSON.stringify({ type: followedCard?.type, followed: followedCard?.followed }),
  );
  const mutedCard = await buildSlackThreadCard(trackedThread, makeThreadCtx({ channelLevel: "muted", followed: false }));
  check(
    "an unfollowed, non-mention thread in a MUTED channel builds no card",
    mutedCard === null,
    JSON.stringify(mutedCard?.id),
  );
}

// --- 5. rankScanCandidates prefers the activity index over c.updated ---------
{
  const conversations = [
    { id: "C_stale_settings", updated: 9_000_000, is_im: false, is_mpim: false, is_private: false },
    { id: "C_recent_activity", updated: 1_000, is_im: false, is_mpim: false, is_private: false },
  ];
  const knownActivity = (id) => (id === "C_recent_activity" ? "9999999999.000000" : null);
  const ranked = rankScanCandidates(conversations, knownActivity);
  check(
    "a channel with a fresh activity index outranks one with only a newer c.updated",
    ranked[0].id === "C_recent_activity",
    ranked.map((c) => c.id).join(","),
  );
  // DMs/mpims still rank ahead of channels regardless of activity.
  const mixed = rankScanCandidates(
    [
      { id: "C1", is_im: false, is_mpim: false, is_private: false, updated: 5_000_000 },
      { id: "D1", is_im: true, updated: 1 },
    ],
    () => null,
  );
  check("DMs rank ahead of channels", mixed[0].id === "D1", mixed.map((c) => c.id).join(","));
}

// --- selectSlackThreadCandidates: bounded, deps-injected --------------------
{
  const threads = {};
  for (let i = 0; i < 5; i += 1) threads[`C1:${i}.0001`] = { channel: "C1", threadTs: `${i}.0001` };
  const deps = {
    slackNotif: { durable: { threads }, offsets: { threadWeakProbe: 0, followedProbe: 0, threadPreferredProbe: 0 } },
    isSlackThreadFollowed: () => false,
    compareSlackTrackedThreads: () => 0,
    slackTrackedThreadPriority: () => 1,
    SLACK_THREAD_PROBE_CAP: 30,
  };
  const picked = selectSlackThreadCandidates(2, new Set(), deps);
  check(
    "selectSlackThreadCandidates honours the limit with injected deps",
    Array.isArray(picked) && picked.length === 2,
    `len=${picked?.length}`,
  );
  const excluded = selectSlackThreadCandidates(5, new Set(["C1:0.0001"]), deps);
  check(
    "selectSlackThreadCandidates honours excludeKeys",
    !excluded.some((t) => `${t.channel}:${t.threadTs}` === "C1:0.0001"),
    excluded.map((t) => `${t.channel}:${t.threadTs}`).join(","),
  );
}

// --- pure url / target-key / shape helpers ----------------------------------
check(
  "slackConversationUrl builds the web client url from teamId",
  slackConversationUrl("T1", null, "C1") === "https://app.slack.com/client/T1/C1",
);
check(
  "slackAppUrl builds the desktop deep link",
  slackAppUrl("T1", "C1") === "slack://channel?team=T1&id=C1",
);
check(
  "slackThreadUrl focuses the reply and carries thread_ts",
  slackThreadUrl("https://acme.slack.com/", "C1", "50.0001", "60.0002") ===
    "https://acme.slack.com/archives/C1/p600002?thread_ts=50.0001&cid=C1",
);
check(
  "slackNotificationTargetKey distinguishes conversation vs thread",
  slackNotificationTargetKey("C1") === "C1:conversation" &&
    slackNotificationTargetKey("C1", "50.0001") === "C1:50.0001",
);
check(
  "latestSlackMessageTs returns the newest valid ts",
  latestSlackMessageTs("10.0001", "30.0002", "20.0001") === "30.0002" &&
    latestSlackMessageTs(null, "bad") === null,
);
check(
  "slackMessageIsConversationVisible: top-level yes, plain reply no, broadcast yes",
  slackMessageIsConversationVisible({ ts: "1.1" }) === true &&
    slackMessageIsConversationVisible({ ts: "2.2", thread_ts: "1.1" }) === false &&
    slackMessageIsConversationVisible({ ts: "2.2", thread_ts: "1.1", subtype: "thread_broadcast" }) === true,
);
check(
  "slackMessageIsNotificationActivity rejects structural noise, accepts real posts",
  slackMessageIsNotificationActivity({ text: "hi" }) === true &&
    slackMessageIsNotificationActivity({ subtype: "channel_join" }) === false &&
    slackMessageIsNotificationActivity({ subtype: "message_changed" }) === false,
);
check(
  "normalizeSlackNotificationTargets keeps valid ids, drops malformed",
  (() => {
    const out = normalizeSlackNotificationTargets([
      { conversationId: "C1", activityTs: "100.0001" },
      { conversationId: "not a valid id!", activityTs: "1.1" },
    ]);
    return Array.isArray(out) && out.length === 1 && out[0].conversationId === "C1";
  })(),
);

// --- Socket fast path: only locally-decidable viewer-owned cards ------------
function socketCards(eventOverrides = {}, ctxOverrides = {}) {
  return buildSlackSocketEventCards(
    {
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "Uother",
      ts: "100.0001",
      text: "hello",
      ...eventOverrides,
    },
    {
      viewerId: "Ume",
      teamId: "T1",
      teamUrl: "https://acme.slack.com/",
      conversationName: "general",
      channelLevel: "all",
      referencedUserIds: [],
      referencesBroadcast: false,
      threadFollowed: false,
      threadSubscribed: false,
      existingById: new Map(),
      ...ctxOverrides,
    },
  );
}

{
  const userNames = new Map([
    ["UALICE", { display_name: "Alice", real_name: "Alice Example" }],
    ["UBOB", "Bob"],
  ]);
  for (const [kind, event] of [
    ["conversation", {}],
    ["thread", { thread_ts: "50.0001" }],
  ]) {
    const cards = socketCards({ ...event, text: "<@UALICE> asked <@UBOB>" }, {
      userNames, threadSubscribed: true,
    });
    check(
      `Socket ${kind} summary uses cached profile and string mention names`,
      cards[0]?.summary === "@Alice asked @Bob" && cards[0]?.socketProvisional === true,
      JSON.stringify(cards),
    );
    const richCards = socketCards({
      ...event,
      text: "",
      blocks: [{
        type: "rich_text",
        elements: [{
          type: "rich_text_section",
          elements: [
            { type: "user", user_id: "UALICE" },
            { type: "text", text: " asked " },
            { type: "user", user_id: "UBOB" },
          ],
        }],
      }],
    }, { userNames, threadSubscribed: true });
    check(
      `Socket ${kind} block-only summary uses cached mention names`,
      richCards[0]?.summary === "@Alice asked @Bob",
      JSON.stringify(richCards),
    );
  }
}

{
  for (const previousTitle of ["C1", "#old-name"]) {
    const cards = socketCards({}, {
      existingById: new Map([["C1", {
        id: "C1", type: "channel", title: previousTitle, latestTs: "99.0001",
      }]]),
    });
    check(
      `Socket channel name replaces the previous title ${previousTitle}`,
      cards[0]?.title === "#general" && cards[0]?.name === "general",
      JSON.stringify(cards),
    );
  }
  const namedEvent = socketCards({ channel_name: "announcements" }, { conversationName: "" });
  check(
    "Socket event channel name supplies both the title and retained name",
    namedEvent[0]?.title === "#announcements" && namedEvent[0]?.name === "announcements",
    JSON.stringify(namedEvent),
  );
  const unknown = socketCards({}, { conversationName: "" });
  check(
    "a cold Socket channel retains its distinct id until its name is known",
    unknown[0]?.title === "C1" && unknown[0]?.name === "",
    JSON.stringify(unknown),
  );
  const knownDm = socketCards({ channel: "D1", channel_type: "im" }, {
    existingById: new Map([["D1", {
      id: "D1", type: "im", title: "@alice", latestTs: "99.0001",
    }]]),
  });
  check(
    "Socket DM preserves its resolved user title",
    knownDm[0]?.title === "@alice",
    JSON.stringify(knownDm),
  );
  // A DM whose peer profile is already cached is born as "@name" so the card
  // never flashes "Direct message" and then switches once REST resolves it.
  const cachedPeerDm = socketCards(
    { channel: "D1", channel_type: "im", user: "UALICE" },
    { dmPeerName: "Alice" },
  );
  check(
    "Socket DM with a cached peer name is born as @name (no placeholder flicker)",
    cachedPeerDm[0]?.title === "@Alice",
    JSON.stringify(cachedPeerDm),
  );
  const coldPeerDm = socketCards({ channel: "D1", channel_type: "im", user: "UALICE" });
  check(
    "a cold Socket DM without a cached peer name falls back to the placeholder",
    coldPeerDm[0]?.title === "Direct message",
    JSON.stringify(coldPeerDm),
  );
}

{
  const dm = socketCards({ channel: "D1", channel_type: "im" });
  check(
    "viewer-authorized Socket DM builds a provisional direct card",
    dm.length === 1 && dm[0].type === "im" && dm[0].socketProvisional === true,
    JSON.stringify(dm[0]),
  );
  const mention = socketCards(
    { text: "hi <@Ume>" },
    { channelLevel: "mentions", referencedUserIds: ["Ume"] },
  );
  check(
    "Socket channel mention passes mentions-only policy",
    mention.length === 1 && mention[0].direct === true && mention[0].mentionCount === 1,
    JSON.stringify(mention[0]),
  );
  const broadcast = socketCards(
    { text: "<!channel> deploy" },
    { channelLevel: "mentions-broadcasts", referencesBroadcast: true },
  );
  check(
    "Socket channel broadcast passes mentions+broadcasts policy",
    broadcast.length === 1 && broadcast[0].broadcastCount === 1,
    JSON.stringify(broadcast[0]),
  );
  check(
    "plain Socket channel activity remains suppressed by mentions-only policy",
    socketCards({}, { channelLevel: "mentions" }).length === 0,
  );
  check(
    "Socket self messages and structural noise build no card",
    socketCards({ user: "Ume" }).length === 0 &&
      socketCards({ subtype: "channel_join" }).length === 0,
  );
}

{
  // A channel the viewer never joined only earns a fast-lane card for a direct
  // ping. The caller flags membership via ctx.nonMemberChannel; the pure builder
  // honors it (the partner-acme class: "notified for a channel I'm not in").
  check(
    "non-member channel activity builds no Socket card",
    socketCards({}, { nonMemberChannel: true }).length === 0,
  );
  check(
    "non-member channel keeps an @-mention card",
    socketCards(
      { text: "hi <@Ume>" },
      { nonMemberChannel: true, referencedUserIds: ["Ume"] },
    ).length === 1,
  );
  check(
    "non-member channel keeps an @channel/@here broadcast card",
    socketCards(
      { text: "<!here> ship it" },
      { nonMemberChannel: true, referencesBroadcast: true },
    ).length === 1,
  );
  check(
    "member channel activity is unaffected by the membership gate",
    socketCards({}, { nonMemberChannel: false }).length === 1,
  );
  check(
    "a DM is never gated by channel membership",
    socketCards(
      { channel: "D1", channel_type: "im" },
      { nonMemberChannel: true },
    ).length === 1,
  );
}

{
  const reply = { thread_ts: "50.0001", ts: "100.0001" };
  for (const previousTitle of ["C1", "#old-name"]) {
    const namedThread = socketCards(reply, {
      threadSubscribed: true,
      existingById: new Map([
        ["C1", { id: "C1", type: "channel", title: previousTitle, latestTs: "99.0001" }],
        ["C1:50.0001", {
          id: "C1:50.0001", type: "thread", title: `${previousTitle} · thread`,
          latestTs: "99.0001", subscribed: true,
        }],
      ]),
    });
    check(
      `Socket thread name replaces the previous channel title ${previousTitle}`,
      namedThread[0]?.title === "#general · thread",
      JSON.stringify(namedThread),
    );
  }
  const namedThreadEvent = socketCards({ ...reply, channel_name: "announcements" }, {
    conversationName: "", threadSubscribed: true,
    existingById: new Map([["C1:50.0001", {
      id: "C1:50.0001", type: "thread", title: "C1 · thread", latestTs: "99.0001",
    }]]),
  });
  check(
    "Socket thread takes a newly supplied event channel name",
    namedThreadEvent[0]?.title === "#announcements · thread",
    JSON.stringify(namedThreadEvent),
  );
  check(
    "ordinary Socket reply with unknown eligibility stays REST-gated",
    socketCards(reply).length === 0,
  );
  const subscribed = socketCards(reply, { threadSubscribed: true });
  check(
    "known-subscribed Socket reply builds a provisional thread card",
    subscribed.length === 1 && subscribed[0].type === "thread",
    JSON.stringify(subscribed[0]),
  );
  const unknownBroadcast = socketCards({
    ...reply,
    subtype: "thread_broadcast",
  });
  check(
    "unknown thread-broadcast ownership at the all level stays REST-gated",
    unknownBroadcast.length === 0,
    JSON.stringify(unknownBroadcast),
  );
  const subscribedBroadcast = socketCards(
    { ...reply, subtype: "thread_broadcast" },
    { threadSubscribed: true },
  );
  check(
    "known-subscribed thread broadcast builds exactly one thread card",
    subscribedBroadcast.length === 1 && subscribedBroadcast[0].type === "thread",
    JSON.stringify(subscribedBroadcast),
  );
  const demotedBroadcast = socketCards(
    {
      ...reply,
      subtype: "thread_broadcast",
      text: "<!channel> deploy",
    },
    {
      channelLevel: "mentions-broadcasts",
      referencesBroadcast: true,
    },
  );
  check(
    "mentions+broadcasts thread broadcast builds exactly one parent card",
    demotedBroadcast.length === 1 && demotedBroadcast[0].type === "channel",
    JSON.stringify(demotedBroadcast),
  );
  const followed = socketCards(reply, {
    channelLevel: "muted",
    threadFollowed: true,
  });
  check(
    "locally-followed Socket reply overrides a muted channel",
    followed.length === 1 && followed[0].followed === true,
    JSON.stringify(followed[0]),
  );
  check(
    "direct thread mention does not override a muted channel",
    socketCards(reply, {
      channelLevel: "muted",
      referencedUserIds: ["Ume"],
    }).length === 0,
  );
  check(
    "replayed Socket activity does not rebuild the same card",
    socketCards(
      { channel: "D1", channel_type: "im" },
      {
        existingById: new Map([["D1", { id: "D1", type: "im", latestTs: "100.0001" }]]),
      },
    ).length === 0,
  );
}

// --- 6. a DM thread reply read elsewhere: Slack's thread cursor is the proof --
// Reading a DM thread on the phone moves only the thread cursor; the DM badge
// stays lit. The thread pass records the read (never a card) and the
// conversation pass suppresses the DM card for the owning thread only.
{
  let completed = 0;
  const readUpstream = new Map();
  const ctx = makeThreadCtx({
    followed: false,
    channelLevel: "all",
    infoById: new Map([
      ["C1", { id: "C1", is_im: true, user: "Ualice", latest: { text: "hi there", ts: "60.0002", thread_ts: "50.0001" } }],
    ]),
    head: {
      ok: true,
      messages: [{ ts: "50.0001", latest_reply: "60.0002", last_read: "60.0002", reply_count: 2, subscribed: true, user: "Ume" }],
    },
    directThreadsReadUpstream: readUpstream,
    onTargetCompletion: () => {
      completed += 1;
    },
  });
  const card = await buildSlackThreadCard(
    { channel: "C1", threadTs: "50.0001", lastActivityTs: "60.0002" },
    ctx,
  );
  check("a DM thread whose Slack cursor reaches its latest reply builds no card", card === null, JSON.stringify(card));
  check(
    "…and records Slack's read proof for that thread's latest reply",
    readUpstream.get("C1:50.0001") === "60.0002" && readUpstream.size === 1,
    JSON.stringify([...readUpstream]),
  );
  check("…and marks the Socket target complete", completed === 1, `completed=${completed}`);

  const unreadReads = new Map();
  await buildSlackThreadCard(
    { channel: "C1", threadTs: "50.0001", lastActivityTs: "60.0002" },
    makeThreadCtx({
      followed: false,
      channelLevel: "all",
      infoById: ctx.infoById,
      head: {
        ok: true,
        messages: [{ ts: "50.0001", latest_reply: "60.0002", last_read: "50.0001", reply_count: 2, subscribed: true, user: "Ume" }],
      },
      directThreadsReadUpstream: unreadReads,
    }),
  );
  check(
    "a DM thread still unread in Slack records null (ends a remembered proof)",
    unreadReads.has("C1:50.0001") && unreadReads.get("C1:50.0001") === null,
    JSON.stringify([...unreadReads]),
  );

  const channelReads = new Map();
  await buildSlackThreadCard(
    { channel: "C1", threadTs: "50.0001", lastActivityTs: "60.0002" },
    makeThreadCtx({
      followed: false,
      channelLevel: "all",
      head: {
        ok: true,
        messages: [{ ts: "50.0001", latest_reply: "60.0002", last_read: "60.0002", reply_count: 2, subscribed: true, user: "Ume" }],
      },
      directThreadsReadUpstream: channelReads,
    }),
  );
  check("a caught-up CHANNEL thread records no DM read proof", channelReads.size === 0, JSON.stringify([...channelReads]));
}

async function readElsewhereCase({ proofTs = "71.0001", display = 1, slice = makeSlice({}) } = {}) {
  const dismissed = [];
  const proofs = new Map(proofTs ? [["D9:70.0001", proofTs]] : []);
  const ctx = makeConvCtx({
    __id: "D9",
    slice,
    directThreadReadThrough: (key) => proofs.get(key) || null,
    dismissSlackNotifThrough: (id, ts) => dismissed.push([id, ts]),
  });
  const card = await buildSlackConversationCard(
    item(
      { id: "D9", is_im: true, user: "Ualice", last_read: "70.0001", latest: { text: "x", ts: "71.0001", thread_ts: "70.0001" } },
      { latestTs: "71.0001", display },
    ),
    ctx,
  );
  return { card, dismissed, proofs: ctx.threadOwnershipProofs };
}
{
  const read = await readElsewhereCase();
  check(
    "a DM whose only unread is a thread reply Slack shows read builds no DM card",
    read.card === null,
    JSON.stringify(read.card?.id),
  );
  check(
    "…writes no durable watermark: every read re-decides from Slack",
    read.dismissed.length === 0,
    JSON.stringify(read.dismissed),
  );
  check(
    "…and records the owning thread's proof (retires a live DM card; a read here marks the DM)",
    read.proofs.length === 1 &&
      read.proofs[0].id === "D9" &&
      read.proofs[0].threadTs === "70.0001" &&
      read.proofs[0].throughTs === "71.0001",
    JSON.stringify(read.proofs),
  );
  const older = await readElsewhereCase({ proofTs: "70.5001" });
  check(
    "a read proof for an OLDER reply never suppresses a newer one",
    older.card !== null && older.dismissed.length === 0 && older.proofs.length === 0,
    JSON.stringify({ card: older.card?.id, dismissed: older.dismissed, proofs: older.proofs }),
  );
  const topLevel = await readElsewhereCase({
    slice: makeSlice({ unreadCount: 1, observedNewestTs: "71.0001", newestTs: "71.0001", newestText: "x" }),
  });
  check(
    "a top-level unread beside a thread read elsewhere keeps its DM card",
    topLevel.card !== null && topLevel.dismissed.length === 0,
    JSON.stringify({ card: topLevel.card?.id, dismissed: topLevel.dismissed }),
  );
  const quiet = await readElsewhereCase({ display: 0 });
  check(
    "the proof is recorded even when Slack's display count is 0",
    quiet.card === null && quiet.proofs.length === 1,
    JSON.stringify({ card: quiet.card?.id, proofs: quiet.proofs }),
  );
  const none = await readElsewhereCase({ proofTs: null });
  check(
    "without a read proof the DM card still fails open",
    none.card !== null && none.dismissed.length === 0,
    JSON.stringify({ card: none.card?.id, dismissed: none.dismissed }),
  );
}

// Remembered between reads: a routine read probes only 4 threads.
{
  const memory = new Map([["D1:10.0001", "11.0001"], ["D2:20.0001", "21.0001"]]);
  const pass = new Map([["D1:10.0001", null], ["D3:30.0001", "31.0001"]]);
  rememberSlackDirectThreadReads(memory, pass);
  check(
    "a pass's proofs are remembered and a probe that found the thread unread ends one",
    !memory.has("D1:10.0001") && memory.get("D2:20.0001") === "21.0001" && memory.get("D3:30.0001") === "31.0001",
    JSON.stringify([...memory]),
  );
  check(
    "this pass's answer wins over the memory, including an unread null",
    slackDirectThreadReadThrough(new Map([["D1:1", "2"]]), new Map([["D1:1", null]]), "D1:1") === null &&
      slackDirectThreadReadThrough(new Map([["D1:1", "2"]]), new Map(), "D1:1") === "2" &&
      slackDirectThreadReadThrough(new Map(), new Map(), "D1:1") === null,
  );
  const big = new Map(Array.from({ length: 505 }, (_, i) => [`D:${i}`, "1.0001"]));
  rememberSlackDirectThreadReads(big, new Map([["D:new", "2.0001"]]));
  check(
    "the memory stays bounded, dropping the oldest proofs first",
    big.size === 500 && !big.has("D:0") && big.get("D:new") === "2.0001",
    String(big.size),
  );
}

// --- 7. mention-pagination cursor persistence --------------------------------
// An unsubscribed >50-reply thread whose first page has no direct mention must
// persist the next_cursor (fetchThreadUnreadTail) and defer the no-card decision
// (decideThreadReplies) until the oldest-first cursor is exhausted.
{
  const scanCalls = [];
  const ctx = makeThreadCtx({
    followed: false,
    channelLevel: "all",
    unsubscribedProbeKeys: new Set(["C1:50.0001"]),
    head: {
      ok: true,
      messages: [{ ts: "50.0001", latest_reply: "61.0001", last_read: "0", reply_count: 60, subscribed: false, user: "Uroot" }],
    },
    tail: {
      ok: true,
      messages: [
        { ts: "50.0001", user: "Uroot", text: "root" },
        { ts: "61.0001", user: "Uother", text: "ordinary reply" },
      ],
      response_metadata: { next_cursor: "PAGE2CURSOR" },
    },
    slackReferencedUserIds: () => [], // no @-mention on this page
    updateSlackThreadMentionScan: (channel, threadTs, oldest, cursor) => {
      scanCalls.push({ channel, threadTs, oldest, cursor });
    },
  });
  const t = { channel: "C1", threadTs: "50.0001", lastActivityTs: "61.0001" };
  const card = await buildSlackThreadCard(t, ctx);
  check(
    "unsubscribed thread with no first-page mention builds no card yet",
    card === null,
    JSON.stringify(card?.id),
  );
  check(
    "…and persists the mention-scan cursor for the next page",
    scanCalls.length === 1 && scanCalls[0].cursor === "PAGE2CURSOR",
    JSON.stringify(scanCalls),
  );
}

// --- 8. target-window merge reaches a >50-reply target ----------------------
// (mergeThreadTargetWindows) — the oldest-first first page stops short of the
// target reply; an event-centered window is fetched and merged so the card's
// latest activity is the target, not the stale first-page tail.
{
  const headMsg = { ts: "50.0001", latest_reply: "90.0009", last_read: "0", reply_count: 60, subscribed: true, user: "Uroot" };
  const ctx = makeThreadCtx({
    followed: true,
    channelLevel: "all",
    slackApiGet: async (_method, _token, params) => {
      if (params.limit === 1) return { ok: true, messages: [headMsg] };
      if (params.oldest === "90.0009") {
        // the event-centered target window
        return { ok: true, messages: [{ ts: "90.0009", user: "Uother", text: "the target reply" }], response_metadata: {} };
      }
      // the oldest-first first page — stops short of the 90.0009 target
      return {
        ok: true,
        messages: [
          { ts: "50.0001", user: "Uroot", text: "root" },
          { ts: "61.0001", user: "Uother", text: "early reply" },
        ],
        response_metadata: {},
      };
    },
  });
  const t = { channel: "C1", threadTs: "50.0001", lastActivityTs: "90.0009" };
  const card = await buildSlackThreadCard(t, ctx);
  check(
    "a >50-reply thread merges an event-centered window to reach the target",
    card && card.type === "thread",
    JSON.stringify({ type: card?.type, latest: card?.latestTs }),
  );
  check(
    "…so the merged card's latest activity is the target reply",
    card?.latestTs === "90.0009",
    JSON.stringify(card?.latestTs),
  );
}

finish("probe-slack-notif-builders");
