#!/usr/bin/env node
// Browser-level regression probe for the custom Slack Messages surface.
//
// The app boots on an isolated port with throwaway state and every Slack token
// blanked. Puppeteer intercepts only /api/slack/messages/*, so the normal app
// boot still exercises the real server/static modules while no live Slack
// credentials or workspace are involved.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchBrowser, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCREENSHOT = "/tmp/slack-messages-browser-probe.png";
const VERBOSE = process.argv.includes("--verbose");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A list that repaints on a poll can replace the element puppeteer just found
// ("Node is detached" / "not clickable"); click the fresh one, a few times at most.
async function clickRepainted(page, selector) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await page.click(selector);
    } catch (error) {
      if (attempt >= 5 || !/detached|not clickable/i.test(error?.message || "")) throw error;
      await sleep(50);
    }
  }
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`server did not become ready at ${url}`);
}

function makeTempDirs() {
  const base = tmpDir("slack-browser", { reap: true });
  const result = { base };
  for (const name of ["state", "workspaces", "worktrees", "reports", "app"]) {
    result[name] = path.join(base, name);
    fs.mkdirSync(result[name], { recursive: true });
  }
  return result;
}

function message(channelId, offset, overrides = {}) {
  const seconds = 1710000000 + offset;
  const ts = `${seconds}.000100`;
  const text = `Message ${offset} in ${channelId}: enough text to give each timeline row stable height.`;
  const result = {
    id: `${channelId}:${ts}`,
    channelId,
    ts,
    threadTs: null,
    isThreadRoot: false,
    author: { id: `U${offset}`, name: `Person ${offset}`, avatarUrl: null, isBot: false },
    text,
    displayText: text,
    displayLinks: [],
    displayMentions: [],
    textTruncated: false,
    createdAt: new Date((seconds - 120) * 1000).toISOString(),
    editedAt: null,
    replyCount: 0,
    replyUsersCount: 0,
    latestReplyTs: null,
    reactions: [],
    files: [],
    filesTruncated: false,
    sharedMessages: [],
    sharedMessagesTruncated: false,
    ...overrides,
  };
  if (!Object.hasOwn(overrides, "displayText")) result.displayText = result.text;
  return result;
}

function messages(channelId, start, count) {
  return Array.from({ length: count }, (_, index) => message(channelId, start + index));
}

const UNSAFE_TEXT =
  'Literal <img id="slackProbeXss" src=x onerror="window.__slackProbeXss=1"> & <script>window.__slackProbeXss=2</script>';
const LINK_URL = "https://example.test/request?a=1&b=2";
const LINK_LABEL =
  'request <img id="slackLinkProbeXss" src=x onerror="window.__slackLinkProbeXss=1">';
const LINK_DISPLAY = `Open ${LINK_LABEL}; keep unsafe inert`;
const REACTION_TARGET_ID = "C2:1710000105.000100";
const OLDER_REACTION_TARGET_ID = "C1:1710000004.000100";
const OLDEST_EXACT_TARGET_ID = "C1:1709999995.000100";
const THREAD_ROOT_ID = "C1:1710000022.000100";
const THREAD_BROADCAST_TS = "1710000027.000100";
const EMBEDDED_THREAD_ROOT_TS = "1710000016.500100";
const EMBEDDED_THREAD_PREVIEW = `${"x".repeat(149)}👩🏽‍💻tail`;
const EMBEDDED_THREAD_DESCRIPTION = `Parent — ${"x".repeat(149)}👩🏽‍💻…`;
const NEW_THREAD_ROOT_TS = "1710000020.000100";
const OLDER_THREAD_ROOT_TS = "1710000008.000100";
const UNSUBSCRIBED_THREAD_ROOT_TS = "1710000023.000100";
const UNKNOWN_SUBSCRIPTION_THREAD_ROOT_TS = "1710000024.000100";
const TRACKED_FOLLOWED_THREAD_ROOT_TS = "1710000030.000100";
const NOTIFICATION_FIRST_TS = "1710000300.000100";
const NOTIFICATION_SECOND_TS = "1710000301.000100";
const MEDIA_KEY = "browser-media-key<&";
const IMAGE_FILE_ID = "FIMAGE123";
const FAILED_IMAGE_FILE_ID = "FIMAGE404";
const PDF_FILE_ID = "FPDF123";
const SNIPPET_FILE_ID = "FSNIP123";
const FILE_UNSAFE_TITLE =
  'Architecture <img id="slackFileProbeXss" src=x onerror="window.__slackFileProbeXss=1">.png';
const FILE_SNIPPET_TEXT = '<button id="slackFileSnippetXss" onclick="window.__slackFileProbeXss=2">deploy</button>\necho safe';
const SHARED_PRIVATE_MESSAGE_TS = "1710000026.000100";
const SHARED_PRIVATE_MESSAGE_TEXT =
  'Private plan @Ada 👀 <img id="slackSharedProbeXss" src=x onerror="window.__slackSharedProbeXss=1">';
const SHARED_PRIVATE_SOURCE =
  'Slack Conversation <b id="slackSharedSourceXss">private</b>';
const SHARED_PRIVATE_URL =
  "https://browser-probe.slack.com/archives/DPRIVATE/p1710000000000100";
const CACHED_OPEN_TEXT = "Cached opening snapshot";
const FRESH_OPEN_TEXT = "Fresh opening snapshot";
const PREVIEW_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAECAYAAACk7+45AAAALUlEQVR4nAXBgQAAMAwDweBUaAYhKUkNahCSuvzuVD4qh57DS1B76AxaN5vmA3CjFVVqsEhzAAAAAElFTkSuQmCC",
  "base64",
);

function parseMultipartRequest(postData, contentType) {
  const boundaryMatch = String(contentType || "").match(
    /boundary=(?:"([^"]+)"|([^;\s]+))/i,
  );
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary || typeof postData !== "string") return null;
  let multipartBody = postData;
  // CDP returns text-only multipart bodies verbatim, but base64-encodes the
  // entire request when a file contains arbitrary binary bytes.
  if (!multipartBody.includes(`--${boundary}`)) {
    const decoded = Buffer.from(multipartBody, "base64").toString("latin1");
    if (decoded.includes(`--${boundary}`)) multipartBody = decoded;
  }
  const result = { fields: {}, file: null };
  for (let part of multipartBody.split(`--${boundary}`)) {
    part = part.replace(/^\r\n/, "").replace(/\r\n$/, "");
    if (!part || part === "--") continue;
    const separator = part.indexOf("\r\n\r\n");
    if (separator < 0) continue;
    const rawHeaders = part.slice(0, separator);
    let value = part.slice(separator + 4).replace(/\r\n$/, "");
    const disposition = rawHeaders.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1] || "";
    const name = disposition.match(/(?:^|;)\s*name="([^"]+)"/i)?.[1];
    if (!name) continue;
    const filename = disposition.match(/(?:^|;)\s*filename="([^"]*)"/i)?.[1];
    if (filename !== undefined) {
      const type = rawHeaders.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() || "";
      result.file = { field: name, name: filename, type, body: value };
    } else {
      result.fields[name] = value;
    }
  }
  return result;
}

function createMockSlack() {
  const directory = {
    users: [
      { id: "U42", name: "ada", displayName: "Ada", realName: "Ada Lovelace", avatarUrl: null, isBot: false },
      { id: "U77", name: "grace", displayName: "Grace", realName: "Grace Hopper", avatarUrl: null, isBot: false },
      { id: "U88", name: "alex-one", displayName: "Alex", realName: "Alex One", avatarUrl: null, isBot: false },
      { id: "U89", name: "alex-two", displayName: "Alex", realName: "Alex Two", avatarUrl: null, isBot: false },
      { id: "U90", name: "jose", displayName: "José", realName: "José Alvarez", avatarUrl: null, isBot: false },
      { id: "U91", name: "zhang", displayName: "张伟", realName: "张伟", avatarUrl: null, isBot: false },
    ],
    userGroups: [{ id: "S1", handle: "platform", name: "Platform Team" }],
    customEmojis: [
      { name: "party_parrot", url: "https://emoji.test/party-parrot.gif", aliasFor: null },
      { name: "parrot_alias", url: null, aliasFor: "party_parrot" },
    ],
    truncated: false,
  };
  const conversations = [
    {
      id: "C1",
      type: "public_channel",
      title: "alpha",
      topic: "Frontend",
      unreadCount: 2,
      knownActivityTs: "1710000040.000100",
    },
    { id: "C2", type: "private_channel", title: "beta", topic: "Backend", unreadCount: 0 },
    { id: "C3", type: "im", title: "Casey", topic: "Direct message", isIm: true, unreadCount: 1, peerUserId: "U3", avatarUrl: "https://avatars.slack-edge.test/casey-72.png" },
    { id: "C4", type: "public_channel", title: "scope-check", topic: "Error fixture", unreadCount: 0 },
    ...Array.from({ length: 26 }, (_, index) => ({
      id: `C${index + 5}`,
      type: "public_channel",
      title: `channel-${String(index + 5).padStart(2, "0")}`,
      topic: "Additional workspace conversation",
      unreadCount: 0,
    })),
  ];
  const oldestC1 = messages("C1", -10, 10);
  let conversationPages = null;
  const exactConversations = new Map();
  const historyConversations = new Map();
  // conversationId -> pager(cursor) -> { messages, nextCursor }: a scripted
  // history (e.g. one that never ends) in place of the fixed `histories`.
  const historyPagers = new Map();
  const olderC1 = messages("C1", 0, 15);
  const histories = {
    C1: messages("C1", 15, 26),
    C2: messages("C2", 100, 18),
    C3: messages("C3", 200, 11),
    C5: [message("C5", 300, {
      reactions: [
        {
          name: "+1",
          display: "👍",
          count: 2,
          mine: true,
          userIds: ["U42", "UBROWSER"],
        },
      ],
    })],
  };
  const recentThreadRoots = [
    message("C2", 30, {
      isThreadRoot: true,
      threadSubscribed: true,
      replyCount: 2,
      replyUsersCount: 2,
      latestReplyTs: "1710000035.000200",
      text: "Followed thread discovered outside the initially opened channel",
      displayText: "Followed thread discovered outside the initially opened channel",
    }),
    message("C3", 31, {
      isThreadRoot: true,
      threadSubscribed: false,
      replyCount: 1,
      replyUsersCount: 1,
      latestReplyTs: "1710000036.000200",
      text: "Unfollowed tracked thread",
      displayText: "Unfollowed tracked thread",
    }),
  ];
  histories.C1.at(-1).text = UNSAFE_TEXT;
  histories.C1.at(-1).displayText = UNSAFE_TEXT;
  // Overlay a height-neutral inline bold style on the XSS message so the rich
  // renderer's <strong> wrapper is exercised in the browser while the payload
  // stays inert. Block segments (quote/pre) are deliberately not used here — they
  // add vertical space and would perturb the timeline scroll-anchor geometry other
  // checks assert. The quote/pre part decomposition is covered by the pure
  // slackLinkedTextParts checks in probe-slack-message-text.mjs.
  histories.C1.at(-1).displayStyles = [{ start: 0, end: 7, bold: true }];
  Object.assign(histories.C1[6], {
    text: "Custom :party_parrot: :parrot_alias: :unknown: <@U42>",
    displayText: "Custom :party_parrot: :parrot_alias: :unknown: <@U42>",
    reactions: [
      {
        name: "parrot_alias",
        display: ":parrot_alias:",
        count: 3,
        mine: false,
        userIds: ["U42", "U77"],
      },
    ],
  });
  Object.assign(histories.C1[7], {
    isThreadRoot: true,
    threadSubscribed: true,
    replyCount: 2,
    replyUsersCount: 2,
    latestReplyTs: "1710000023.000300",
    text: "Thread root <@U42> <!subteam^S1|@platform> :eyes:",
    displayText: "Thread root @Ada @platform 👀",
    reactions: [
      {
        name: "eyes",
        display: "👀",
        count: 4,
        mine: false,
        userIds: ["U42", "U77", "U90"],
      },
    ],
  });
  Object.assign(histories.C1[8], {
    isThreadRoot: true,
    threadSubscribed: false,
    replyCount: 1,
    replyUsersCount: 1,
    latestReplyTs: "1710000025.000200",
    text: "Thread root the viewer did not participate in",
    displayText: "Thread root the viewer did not participate in",
    filesTruncated: true,
    files: [
      {
        id: IMAGE_FILE_ID,
        name: "architecture.png",
        title: FILE_UNSAFE_TITLE,
        mimeType: "image/png",
        filetype: "png",
        prettyType: "PNG image",
        sizeBytes: 2 * 1024 * 1024,
        mode: "hosted",
        isExternal: false,
        isImage: true,
        width: 640,
        height: 360,
        altText: "Architecture <script>diagram</script>",
        previewText: null,
        previewTextTruncated: false,
        permalink: `https://browser-probe.slack.com/files/UBROWSER/${IMAGE_FILE_ID}/architecture.png`,
        previewAvailable: true,
        urlPrivate: "https://files.slack.com/files-pri/private-image.png",
      },
      {
        id: PDF_FILE_ID,
        name: "quarterly-report.pdf",
        title: "Quarterly report",
        mimeType: "application/pdf",
        filetype: "pdf",
        prettyType: "PDF",
        sizeBytes: 1536,
        mode: "hosted",
        isExternal: false,
        isImage: false,
        width: null,
        height: null,
        altText: null,
        previewText: null,
        previewTextTruncated: false,
        permalink: `https://browser-probe.slack.com/files/UBROWSER/${PDF_FILE_ID}/quarterly-report.pdf`,
        previewAvailable: true,
      },
      {
        id: SNIPPET_FILE_ID,
        name: "deploy.sh",
        title: "Deploy snippet",
        mimeType: "text/plain",
        filetype: "shell",
        prettyType: "Shell",
        sizeBytes: 48,
        mode: "snippet",
        isExternal: false,
        isImage: false,
        width: null,
        height: null,
        altText: null,
        previewText: FILE_SNIPPET_TEXT,
        previewTextTruncated: true,
        permalink: "javascript:window.__slackFileProbeXss=3",
        previewAvailable: false,
      },
      {
        id: FAILED_IMAGE_FILE_ID,
        name: "missing-preview.jpg",
        title: "Missing preview",
        mimeType: "image/jpeg",
        filetype: "jpg",
        prettyType: "JPEG image",
        sizeBytes: 4096,
        mode: "hosted",
        isExternal: false,
        isImage: true,
        width: 800,
        height: 600,
        altText: "Missing image preview",
        previewText: null,
        previewTextTruncated: false,
        permalink: `https://browser-probe.slack.com/files/UBROWSER/${FAILED_IMAGE_FILE_ID}/missing-preview.jpg`,
        previewAvailable: true,
      },
    ],
  });
  Object.assign(histories.C1[9], {
    isThreadRoot: true,
    replyCount: 1,
    replyUsersCount: 1,
    latestReplyTs: "1710000026.000200",
    text: "Thread root with no subscription signal",
    displayText: "Thread root with no subscription signal",
  });
  Object.assign(histories.C1[10], {
    text: `<${LINK_URL}|${LINK_LABEL}>; keep unsafe inert`,
    displayText: LINK_DISPLAY,
    displayLinks: [
      {
        start: LINK_DISPLAY.indexOf(LINK_LABEL),
        end: LINK_DISPLAY.indexOf(LINK_LABEL) + LINK_LABEL.length,
        url: LINK_URL,
      },
      {
        start: LINK_DISPLAY.indexOf("unsafe"),
        end: LINK_DISPLAY.indexOf("unsafe") + "unsafe".length,
        url: "javascript:window.__slackLinkProbeXss=2",
      },
    ],
  });
  Object.assign(histories.C1[11], {
    text: "",
    displayText: "",
    sharedMessages: [{
      author: {
        id: "U42",
        name: 'Original <b id="slackSharedAuthorXss">Person</b>',
        avatarUrl: null,
        isBot: false,
      },
      channelId: "DPRIVATE",
      ts: "1710000000.000100",
      createdAt: new Date(1710000000 * 1000).toISOString(),
      text: SHARED_PRIVATE_MESSAGE_TEXT,
      displayText: SHARED_PRIVATE_MESSAGE_TEXT,
      displayLinks: [],
      displayMentions: [{
        start: SHARED_PRIVATE_MESSAGE_TEXT.indexOf("@Ada"),
        end: SHARED_PRIVATE_MESSAGE_TEXT.indexOf("@Ada") + "@Ada".length,
        kind: "user",
        id: "U42",
      }],
      textTruncated: false,
      sourceLabel: SHARED_PRIVATE_SOURCE,
      // A stale/hostile browser snapshot cannot override the verified Slack
      // workspace origin used to derive the source permalink.
      sourceUrl: "http://evil.example/phish",
      isPrivate: true,
    }],
  });
  Object.assign(histories.C1[12], {
    subtype: "thread_broadcast",
    threadTs: THREAD_ROOT_ID.split(":")[1],
    text: "Broadcast reply shown in channel history",
    displayText: "Broadcast reply shown in channel history",
  });
  const mentionHighlightText = "Ping @Probe User, cc @Ada; literal @Ada";
  Object.assign(histories.C1[13], {
    text: "Ping <@UBROWSER>, cc <@U42>; literal @Ada",
    displayText: mentionHighlightText,
    displayMentions: [
      {
        start: mentionHighlightText.indexOf("@Probe User"),
        end: mentionHighlightText.indexOf("@Probe User") + "@Probe User".length,
        kind: "user",
        id: "UBROWSER",
      },
      {
        start: mentionHighlightText.indexOf("@Ada"),
        end: mentionHighlightText.indexOf("@Ada") + "@Ada".length,
        kind: "user",
        id: "U42",
      },
    ],
  });
  const emojiMentionText = "Emoji mention @Ada :party_parrot:";
  Object.assign(histories.C1[14], {
    text: emojiMentionText,
    displayText: emojiMentionText,
    displayMentions: [{
      start: emojiMentionText.indexOf("@Ada"),
      end: emojiMentionText.length,
      kind: "user",
      id: "U42",
    }],
  });
  histories.C2[5].reactions = [
    { name: "eyes", display: "👀", count: 2, mine: false, userIds: ["U42", "U77"] },
  ];
  olderC1[4].reactions = [
    { name: "eyes", display: "👀", count: 3, mine: false, userIds: ["U42", "U77"] },
  ];
  Object.assign(olderC1[8], {
    isThreadRoot: true,
    threadSubscribed: true,
    replyCount: 1,
    replyUsersCount: 1,
    latestReplyTs: "1710000014.000200",
    text: "Thread root discovered on an older page",
    displayText: "Thread root discovered on an older page",
  });

  const requests = [];
  const cachedViews = new Map();
  const threadRootsByRef = new Map();
  const threadRepliesByRef = new Map();
  let wakes = [];
  let wakesEnabled = true;
  let wakeSequence = 0;
  const wakeMutationGates = new Map();
  const reactionStateById = new Map([
    [REACTION_TARGET_ID, { count: 2, mine: false, userIds: ["U42", "U77"] }],
    [OLDER_REACTION_TARGET_ID, { count: 3, mine: false, userIds: ["U42", "U77"] }],
    [THREAD_ROOT_ID, { count: 4, mine: false, userIds: ["U42", "U77", "U90"] }],
  ]);
  let postSequence = 0;
  let nextPostFailure = null;
  let nextUpdateFailure = null;
  let nextReadFailure = null;
  let nextUploadFailure = null;
  const freshGates = [];
  const historyGates = [];
  let nextStatusGate = null;
  let nextPostGate = null;
  let nextReadGate = null;
  let nextUploadGate = null;
  let nextReactionGate = null;
  let nextHistoryFailure = null;
  let persistentHistoryFailure = null;
  let nextThreadFailure = null;
  let nextDirectoryFailure = null;
  let directoryFailureCount = 0;
  let filesCapability = true;
  let fileUploadsCapability = true;
  let mediaKey = MEDIA_KEY;
  let mediaPartitionSequence = 0;
  let statusIdentity = { workspaceId: "TBROWSER", viewerId: "UBROWSER" };
  let legacyNotificationSource = [];
  let legacyNotificationCache = [];
  let legacyNotificationCacheAvailable = true;
  let nextLegacyNotificationGate = null;
  // Per-channel notification levels, the server's own shape: conversationId ->
  // { name, level }, with `all` stored as absence.
  const NOTIFY_LEVELS = ["all", "mentions-broadcasts", "mentions", "muted"];
  const notifyLevels = new Map();
  const notifyLevelRoster = () =>
    [...notifyLevels.entries()].map(([id, entry]) => ({
      id,
      name: entry.name,
      level: entry.level,
    }));
  // GET /api/slack/notifications/channel-directory: every joined channel for the
  // widget's "Mute channels…" picker, or a scripted failure.
  let channelDirectory = { status: 200, channels: [], complete: true };
  const conversationGates = [];
  const metadataGates = {
    directory: [],
    threads: [],
  };
  const previewGates = [];
  // POST /api/slack/messages/search, the "/" overlay's message search. Every
  // call is recorded ({ query, cursor, at, respondedAt }); a check scripts
  // replies with setSearchReply(fn) (fn(call) -> { status, payload } or null
  // for the default empty page) and holds one with createSearchGate(query).
  const searchCalls = [];
  let searchReply = null;
  const searchGates = [];
  const searchIdentityKey = () => `${statusIdentity.workspaceId}:${statusIdentity.viewerId}`;

  function createSearchGate(query = null) {
    let markSeen;
    let release;
    let markAnswered;
    const gate = {
      query,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      // Settles once the held request has been answered (or the answer was
      // dropped because the page had already aborted it).
      answered: new Promise((resolve) => { markAnswered = resolve; }),
      markSeen,
      release,
      markAnswered,
    };
    searchGates.push(gate);
    return gate;
  }

  async function maybeBlockSearch(call) {
    const gate = searchGates.find((candidate) =>
      !candidate.used && (candidate.query === null || candidate.query === call.query)
    );
    if (!gate) return null;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    const index = searchGates.indexOf(gate);
    if (index >= 0) searchGates.splice(index, 1);
    return gate;
  }

  function createMetadataGate(kind) {
    if (!Object.hasOwn(metadataGates, kind)) {
      throw new TypeError(`Unsupported Slack metadata gate: ${kind}`);
    }
    let markSeen;
    let release;
    const gate = {
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    metadataGates[kind].push(gate);
    return gate;
  }

  async function consumeMetadataGate(kind, payload) {
    const queue = metadataGates[kind];
    const gate = queue?.find((candidate) => !candidate.used);
    if (!gate) return structuredClone(payload);
    gate.used = true;
    const snapshot = structuredClone(payload);
    gate.markSeen();
    await gate.blocked;
    const index = queue.indexOf(gate);
    if (index >= 0) queue.splice(index, 1);
    return snapshot;
  }

  function createLegacyNotificationGate({ snapshotAtRelease = false } = {}) {
    let markSeen;
    let release;
    const gate = {
      used: false,
      snapshotAtRelease,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextLegacyNotificationGate = gate;
    return gate;
  }

  async function legacyNotificationSnapshot(url) {
    // The real cached endpoint is the Socket-push fast path. Only an ordinary
    // read can be trapped behind the broad reconstruction this probe models.
    if (url.searchParams.get("cached") === "1") {
      if (!legacyNotificationCacheAvailable) return null;
      return structuredClone(legacyNotificationCache);
    }
    const gate = nextLegacyNotificationGate;
    if (!gate || gate.used) return structuredClone(legacyNotificationSource);
    gate.used = true;
    const earlySnapshot = gate.snapshotAtRelease
      ? null
      : structuredClone(legacyNotificationSource);
    gate.markSeen();
    await gate.blocked;
    const snapshot = gate.snapshotAtRelease
      ? structuredClone(legacyNotificationSource)
      : earlySnapshot;
    if (nextLegacyNotificationGate === gate) nextLegacyNotificationGate = null;
    return snapshot;
  }

  function createFreshGate(conversationId) {
    let markSeen;
    let release;
    const gate = {
      conversationId,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    freshGates.push(gate);
    return gate;
  }

  async function maybeBlockFresh(conversationId, url) {
    const gate = freshGates.find((candidate) =>
      !candidate.used && candidate.conversationId === conversationId,
    );
    if (!gate) return;
    if (url.searchParams.get("fresh") !== "1") return;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    const index = freshGates.indexOf(gate);
    if (index >= 0) freshGates.splice(index, 1);
  }

  function createHistoryGate(conversationId, cursor) {
    let markSeen;
    let release;
    const gate = {
      conversationId,
      cursor,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    historyGates.push(gate);
    return gate;
  }

  async function maybeBlockHistory(conversationId, cursor) {
    const gate = historyGates.find((candidate) =>
      !candidate.used && candidate.conversationId === conversationId && candidate.cursor === cursor
    );
    if (!gate) return;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    historyGates.splice(historyGates.indexOf(gate), 1);
  }

  function createStatusGate() {
    let markSeen;
    let release;
    const gate = {
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextStatusGate = gate;
    return gate;
  }

  async function maybeBlockStatus() {
    const gate = nextStatusGate;
    if (!gate || gate.used) return;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    if (nextStatusGate === gate) nextStatusGate = null;
  }

  function createPostGate({ failure = null } = {}) {
    let markSeen;
    let release;
    const gate = {
      failure,
      used: false,
      wasSeen: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextPostGate = gate;
    return gate;
  }

  async function consumePostGate() {
    const gate = nextPostGate;
    if (!gate || gate.used) return null;
    gate.used = true;
    gate.wasSeen = true;
    gate.markSeen();
    await gate.blocked;
    if (nextPostGate === gate) nextPostGate = null;
    return gate.failure;
  }

  function createReadGate({ failure = null } = {}) {
    let markSeen;
    let release;
    const gate = {
      failure,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextReadGate = gate;
    return gate;
  }

  async function consumeReadGate() {
    const gate = nextReadGate;
    if (!gate || gate.used) return null;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    if (nextReadGate === gate) nextReadGate = null;
    return gate.failure;
  }

  function createUploadGate({ failure = null } = {}) {
    let markSeen;
    let release;
    const gate = {
      failure,
      used: false,
      wasSeen: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextUploadGate = gate;
    return gate;
  }

  async function consumeUploadGate() {
    const gate = nextUploadGate;
    if (!gate || gate.used) return null;
    gate.used = true;
    gate.wasSeen = true;
    gate.markSeen();
    await gate.blocked;
    if (nextUploadGate === gate) nextUploadGate = null;
    return gate.failure;
  }

  function createReactionGate() {
    let markSeen;
    let release;
    const gate = {
      used: false,
      wasSeen: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    nextReactionGate = gate;
    return gate;
  }

  async function maybeBlockReaction() {
    const gate = nextReactionGate;
    if (!gate || gate.used) return;
    gate.used = true;
    gate.wasSeen = true;
    gate.markSeen();
    await gate.blocked;
    if (nextReactionGate === gate) nextReactionGate = null;
  }

  function createWakeMutationGate(method, { status = 200, payload = null } = {}) {
    const normalizedMethod = String(method || "").toUpperCase();
    if (!["GET", "POST", "DELETE"].includes(normalizedMethod)) {
      throw new TypeError(`Unsupported Wake mutation gate method: ${method}`);
    }
    let markSeen;
    let release;
    const gate = {
      method: normalizedMethod,
      status,
      payload,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    wakeMutationGates.set(normalizedMethod, gate);
    return gate;
  }

  async function consumeWakeMutationGate(method) {
    const gate = wakeMutationGates.get(method);
    if (!gate || gate.used) return null;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    if (wakeMutationGates.get(method) === gate) wakeMutationGates.delete(method);
    return gate;
  }

  function createConversationGate() {
    let markSeen;
    let release;
    const gate = {
      used: false,
      wasSeen: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    conversationGates.push(gate);
    return gate;
  }

  async function maybeBlockConversations(url) {
    if (url.searchParams.get("fresh") !== "1" || !conversationGates.length) return;
    const gate = conversationGates.shift();
    gate.used = true;
    gate.wasSeen = true;
    gate.markSeen();
    await gate.blocked;
  }

  function createPreviewGate(fileId) {
    let markSeen;
    let release;
    const gate = {
      fileId,
      used: false,
      seen: new Promise((resolve) => { markSeen = resolve; }),
      blocked: new Promise((resolve) => { release = resolve; }),
      markSeen,
      release,
    };
    previewGates.push(gate);
    return gate;
  }

  async function maybeBlockPreview(fileId) {
    const gate = previewGates.find((candidate) =>
      !candidate.used && candidate.fileId === fileId
    );
    if (!gate) return;
    gate.used = true;
    gate.markSeen();
    await gate.blocked;
    const index = previewGates.indexOf(gate);
    if (index >= 0) previewGates.splice(index, 1);
  }

  function withReactionState(rows) {
    return rows.map((item) => {
      const state = reactionStateById.get(item.id);
      return state
        ? {
            ...item,
            reactions: [
              {
                name: "eyes",
                display: "👀",
                count: state.count,
                mine: state.mine,
                userIds: state.userIds,
              },
            ],
          }
        : item;
    });
  }

  function failNextThreadRead(code = "thread_not_found") {
    nextThreadFailure = {
      status: 404,
      payload: {
        error: "The Slack thread no longer exists.",
        code,
      },
    };
  }

  function viewPayload(conversationId, cursor) {
    const pager = historyPagers.get(conversationId);
    if (pager) return { ...pager(cursor), conversation: historyConversations.get(conversationId) };
    if (conversationId === "C1" && cursor === "oldest-c1") {
      return { messages: withReactionState(oldestC1), nextCursor: null };
    }
    if (conversationId === "C1" && cursor === "older-c1") {
      return { messages: withReactionState(olderC1), nextCursor: "oldest-c1" };
    }
    const rows = withReactionState(histories[conversationId] || []);
    return {
      messages: rows,
      conversation: historyConversations.get(conversationId),
      nextCursor: conversationId === "C1" ? "older-c1" : null,
    };
  }

  function cachedViewKey(conversationId, threadTs = null, cursor = null) {
    return JSON.stringify([conversationId, threadTs, cursor]);
  }

  function invalidateCachedConversation(conversationId) {
    for (const key of cachedViews.keys()) {
      if (JSON.parse(key)[0] === conversationId) cachedViews.delete(key);
    }
  }

  const initialCachedHistory = structuredClone(viewPayload("C1", null));
  initialCachedHistory.messages[0].text = CACHED_OPEN_TEXT;
  initialCachedHistory.messages[0].displayText = CACHED_OPEN_TEXT;
  cachedViews.set(cachedViewKey("C1"), initialCachedHistory);
  histories.C1[0].text = FRESH_OPEN_TEXT;
  histories.C1[0].displayText = FRESH_OPEN_TEXT;

  async function respond(request) {
    const url = new URL(request.url());
    const headers = request.headers();
    const contentType = headers["content-type"] || "";
    // puppeteer-core ≥ 25.16 decodes postData() as UTF-8 (lossy for a binary
    // upload) and exposes the raw bytes as content(). Read bytes when it can:
    // a multipart body as latin1, so parseMultipartRequest keeps every byte; any
    // other body as UTF-8, as postData() returned it before.
    const bytes = request.method() !== "GET" && typeof request.content === "function"
      ? await request.content()
      : undefined;
    let postData = bytes
      ? Buffer.from(bytes).toString(/multipart\/form-data/i.test(contentType) ? "latin1" : "utf8")
      : request.postData();
    if (request.method() !== "GET" && postData === undefined) {
      postData = await request.fetchPostData();
    }
    let body = null;
    if (postData && /application\/json/i.test(contentType)) {
      body = JSON.parse(postData);
    } else if (postData && /multipart\/form-data/i.test(contentType)) {
      const multipart = parseMultipartRequest(postData, contentType);
      if (multipart) body = { ...multipart.fields, file: multipart.file };
    }
    requests.push({
      method: request.method(),
      pathname: url.pathname,
      search: url.search,
      body,
      contentType,
      authorization: headers.authorization || null,
    });
    const json = (status, payload) => request.respond({
      status,
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
      body: JSON.stringify(payload),
    });

    if (request.method() === "GET" && url.pathname === "/api/slack/notifications") {
      const notifications = await legacyNotificationSnapshot(url);
      if (url.searchParams.get("cached") === "1" && notifications === null) {
        await json(409, {
          error: "Legacy notification cache unavailable.",
          code: "slack_cache_unavailable",
        });
        return;
      }
      await json(200, {
        configured: true,
        realtime: false,
        workspaceUrl: "https://browser-probe.slack.com/",
        appUrl: "slack://open",
        directCount: notifications.filter((notification) => notification.direct).length,
        notifications,
        channels: notifyLevelRoster(),
      });
      return;
    }

    // Per-channel notification levels. Server-authoritative in the real app, so
    // the mock keeps the same shape: a read of local state and an idempotent write.
    if (request.method() === "GET" && url.pathname === "/api/slack/notifications/channels") {
      await json(200, { channels: notifyLevelRoster() });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/slack/notifications/channel-directory") {
      if (channelDirectory.status !== 200) {
        await json(channelDirectory.status, { error: channelDirectory.error, code: "slack_unavailable" });
        return;
      }
      await json(200, { channels: channelDirectory.channels, complete: channelDirectory.complete });
      return;
    }
    if (request.method() === "POST" && url.pathname === "/api/slack/notifications/mode") {
      const id = typeof body?.id === "string" ? body.id : "";
      const level = typeof body?.level === "string" ? body.level : body?.mode;
      if (!id || !NOTIFY_LEVELS.includes(level)) {
        await json(400, { error: "Provide a conversation id and a level." });
        return;
      }
      if (level === "all") notifyLevels.delete(id);
      else notifyLevels.set(id, { name: typeof body.name === "string" ? body.name : "", level });
      await json(200, { ok: true, level });
      return;
    }

    if (request.method() === "GET" && url.pathname === "/api/slack/messages/status") {
      await maybeBlockStatus();
      await json(200, {
        configured: true,
        realtime: false,
        socketMode: false,
        mediaKey,
        capabilities: {
          history: true,
          post: true,
          reactions: true,
          files: filesCapability,
          fileUploads: fileUploadsCapability,
        },
        limits: { fileUploadMaxBytes: 25 * 1024 * 1024 },
        workspace: {
          id: statusIdentity.workspaceId,
          name: "Browser Probe",
          url: "https://browser-probe.slack.com/",
        },
        viewer: { id: statusIdentity.viewerId, name: "Probe User" },
      });
      return;
    }
    const previewMatch = url.pathname.match(
      /^\/api\/slack\/messages\/files\/([^/]+)\/preview$/,
    );
    if (request.method() === "GET" && previewMatch) {
      const fileId = decodeURIComponent(previewMatch[1]);
      await maybeBlockPreview(fileId);
      if (url.searchParams.get("key") !== mediaKey) {
        await json(403, { error: "Invalid media key.", code: "invalid_media_key" });
      } else if (fileId === FAILED_IMAGE_FILE_ID) {
        await json(404, { error: "Preview unavailable.", code: "file_not_found" });
      } else if (fileId === IMAGE_FILE_ID || fileId === PDF_FILE_ID) {
        await request.respond({
          status: 200,
          contentType: "image/png",
          headers: {
            "cache-control": "private, max-age=300",
            "x-content-type-options": "nosniff",
          },
          body: PREVIEW_PNG,
        });
      } else {
        await json(404, { error: "Unknown file.", code: "file_not_found" });
      }
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/slack/messages/directory") {
      if (nextDirectoryFailure) {
        const failure = nextDirectoryFailure;
        nextDirectoryFailure = null;
        directoryFailureCount += 1;
        await json(failure.status, failure.payload);
        return;
      }
      await json(200, await consumeMetadataGate("directory", directory));
      return;
    }
    if (url.pathname === "/api/slack/messages/wakes") {
      if (request.method() === "GET") {
        const gate = await consumeWakeMutationGate("GET");
        if (gate?.payload) {
          await json(gate.status, gate.payload);
          return;
        }
        await json(200, { enabled: wakesEnabled, wakes: wakesEnabled ? wakes : [] });
        return;
      }
      if (request.method() === "POST") {
        if (!wakesEnabled) {
          await json(409, {
            error: "Wake tasks are disabled.",
            code: "wake_disabled",
          });
          return;
        }
        const gate = await consumeWakeMutationGate("POST");
        if (gate?.payload) {
          await json(gate.status, gate.payload);
          return;
        }
        const ref = structuredClone(body?.ref || {});
        const existing = wakes.find((item) =>
          JSON.stringify(item.ref) === JSON.stringify(ref)
        );
        const wake = existing || {
          id: `slack:wake-browser-${++wakeSequence}`,
          ref,
          state: "dropped",
          createdAt: new Date().toISOString(),
        };
        wake.title = String(body?.title || "");
        if (Number.isFinite(Number(body?.sleepAt))) wake.state = "asleep";
        wake.updatedAt = new Date().toISOString();
        if (!existing) wakes = [...wakes, wake];
        await json(existing ? 200 : 201, { ok: true, wake, wakes });
        return;
      }
      if (request.method() === "DELETE") {
        if (!wakesEnabled) {
          await json(409, {
            error: "Wake tasks are disabled.",
            code: "wake_disabled",
          });
          return;
        }
        const gate = await consumeWakeMutationGate("DELETE");
        if (gate?.payload) {
          await json(gate.status, gate.payload);
          return;
        }
        wakes = wakes.filter((item) => item.id !== body?.id);
        await json(200, { ok: true, wakes });
        return;
      }
    }
    if (request.method() === "GET" && url.pathname === "/api/slack/messages/threads") {
      const threads = recentThreadRoots.map((root) => ({
        conversationId: root.channelId,
        threadTs: root.ts,
        root,
        latestActivityTs: root.latestReplyTs || root.ts,
      }));
      await json(200, {
        threads: (await consumeMetadataGate("threads", { threads })).threads,
      });
      return;
    }
    if (request.method() === "GET" && url.pathname === "/api/slack/messages/conversations") {
      await maybeBlockConversations(url);
      const pageIndex = Number(url.searchParams.get("cursor") || 0);
      await json(200, {
        conversations: conversationPages ? conversationPages[pageIndex] || [] : conversations,
        nextCursor: conversationPages && pageIndex + 1 < conversationPages.length ? String(pageIndex + 1) : null,
      });
      return;
    }
    const conversationMatch = url.pathname.match(/^\/api\/slack\/messages\/conversations\/([^/]+)$/);
    if (request.method() === "GET" && conversationMatch) {
      const id = decodeURIComponent(conversationMatch[1]);
      const conversation = exactConversations.get(id) || conversations.find((item) => item.id === id);
      if (conversation?.error) {
        await json(429, { error: "Slack is rate limited", code: "ratelimited" });
        return;
      }
      await json(conversation ? 200 : 404, conversation
        ? { conversation }
        : { error: "Channel not found", code: "channel_not_found" });
      return;
    }

    const historyMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/history$/,
    );
    if (request.method() === "GET" && historyMatch) {
      const conversationId = decodeURIComponent(historyMatch[1]);
      const cursor = url.searchParams.get("cursor");
      const cacheKey = cachedViewKey(conversationId, null, cursor);
      if (url.searchParams.get("cached") === "1") {
        const cached = cachedViews.get(cacheKey);
        await json(200, cached
          ? { ...structuredClone(cached), cached: true }
          : { conversationId, cached: false });
        return;
      }
      await maybeBlockFresh(conversationId, url);
      await maybeBlockHistory(conversationId, cursor);
      if (nextHistoryFailure?.conversationId === conversationId) {
        const failure = nextHistoryFailure;
        nextHistoryFailure = null;
        await json(failure.status, failure.payload);
      } else if (
        persistentHistoryFailure?.conversationId === conversationId &&
        url.searchParams.get("fresh") === "1"
      ) {
        await json(persistentHistoryFailure.status, persistentHistoryFailure.payload);
      } else if (conversationId === "C4") {
        await json(403, {
          error: "Slack app is missing channels:history for this conversation.",
          code: "missing_scope",
        });
      } else {
        const payload = viewPayload(conversationId, cursor);
        cachedViews.set(cacheKey, structuredClone(payload));
        await json(200, payload);
      }
      return;
    }

    const threadMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/threads\/([^/]+)$/,
    );
    if (request.method() === "GET" && threadMatch) {
      const conversationId = decodeURIComponent(threadMatch[1]);
      const threadTs = decodeURIComponent(threadMatch[2]);
      const cursor = url.searchParams.get("cursor");
      const cacheKey = cachedViewKey(conversationId, threadTs, cursor);
      if (url.searchParams.get("cached") === "1") {
        const cached = cachedViews.get(cacheKey);
        await json(200, cached
          ? { ...structuredClone(cached), cached: true }
          : { conversationId, threadTs, cached: false });
        return;
      }
      await maybeBlockFresh(conversationId, url);
      if (nextThreadFailure) {
        const failure = nextThreadFailure;
        nextThreadFailure = null;
        await json(failure.status, failure.payload);
        return;
      }
      const rawRoot =
        threadRootsByRef.get(`${conversationId}:${threadTs}`) ||
        histories[conversationId]?.find((item) => item.ts === threadTs) ||
        recentThreadRoots.find(
          (item) => item.channelId === conversationId && item.ts === threadTs,
        ) ||
        null;
      const root = rawRoot ? withReactionState([rawRoot])[0] : null;
      const replies = threadRepliesByRef.get(`${conversationId}:${threadTs}`) || [];
      const payload = {
        root,
        replies,
        messages: root ? [root, ...replies] : replies,
        nextCursor: null,
      };
      cachedViews.set(cacheKey, structuredClone(payload));
      await json(200, payload);
      return;
    }

    const readMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/read$/,
    );
    if (request.method() === "POST" && readMatch) {
      const conversationId = decodeURIComponent(readMatch[1]);
      const gatedFailure = await consumeReadGate();
      if (gatedFailure) {
        await json(gatedFailure.status, gatedFailure.payload);
        return;
      }
      if (nextReadFailure) {
        const failure = nextReadFailure;
        nextReadFailure = null;
        await json(failure.status, failure.payload);
        return;
      }
      const notificationId = body?.threadTs
        ? `${conversationId}:${body.threadTs}`
        : conversationId;
      await json(200, {
        ok: true,
        notificationId,
        // Threads now sync upstream via subscriptions.thread.mark, so both
        // channel and thread reads report success.
        local: { ok: true, changed: true },
        slack: { ok: true, supported: true, changed: true, ts: body?.throughTs },
      });
      return;
    }

    const postMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/post$/,
    );
    if (request.method() === "POST" && postMatch) {
      const conversationId = decodeURIComponent(postMatch[1]);
      const gatedFailure = await consumePostGate();
      if (gatedFailure) {
        await json(gatedFailure.status, gatedFailure.payload);
        return;
      }
      if (nextPostFailure) {
        const failure = nextPostFailure;
        nextPostFailure = null;
        await json(failure.status, failure.payload);
        return;
      }
      postSequence += 1;
      const posted = message(conversationId, 900 + postSequence, {
        author: { id: "UBROWSER", name: "Probe User", avatarUrl: null, isBot: false },
        text: body.text,
        threadTs: body.threadTs || null,
      });
      if (body.threadTs) {
        const key = `${conversationId}:${body.threadTs}`;
        threadRepliesByRef.set(key, [...(threadRepliesByRef.get(key) || []), posted]);
        const root =
          histories[conversationId]?.find((item) => item.ts === body.threadTs) ||
          recentThreadRoots.find(
            (item) => item.channelId === conversationId && item.ts === body.threadTs,
          );
        if (root) {
          root.isThreadRoot = true;
          root.threadSubscribed = true;
          root.replyCount = Number(root.replyCount || 0) + 1;
          root.replyUsersCount = Math.max(1, Number(root.replyUsersCount || 0));
          root.latestReplyTs = posted.ts;
        }
      } else {
        histories[conversationId] = [...(histories[conversationId] || []), posted];
      }
      invalidateCachedConversation(conversationId);
      await json(200, { ok: true, message: posted, duplicate: false });
      return;
    }

    const updateMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/update$/,
    );
    if (request.method() === "POST" && updateMatch) {
      const conversationId = decodeURIComponent(updateMatch[1]);
      if (nextUpdateFailure) {
        const failure = nextUpdateFailure;
        nextUpdateFailure = null;
        await json(failure.status, failure.payload);
        return;
      }
      const candidates = [
        ...(histories[conversationId] || []),
        ...[...threadRepliesByRef.entries()]
          .filter(([key]) => key.startsWith(`${conversationId}:`))
          .flatMap(([, replies]) => replies),
      ];
      const updated = candidates.find((item) => item.ts === body?.ts);
      if (!updated) {
        await json(404, { error: "Message not found", code: "message_not_found" });
        return;
      }
      Object.assign(updated, {
        text: body.text,
        displayText: body.text,
        editedAt: new Date().toISOString(),
      });
      invalidateCachedConversation(conversationId);
      await json(200, { ok: true, message: updated });
      return;
    }

    const uploadMatch = url.pathname.match(
      /^\/api\/slack\/messages\/conversations\/([^/]+)\/files$/,
    );
    if (request.method() === "POST" && uploadMatch) {
      const conversationId = decodeURIComponent(uploadMatch[1]);
      const gatedFailure = await consumeUploadGate();
      if (gatedFailure) {
        await json(gatedFailure.status, gatedFailure.payload);
        return;
      }
      if (nextUploadFailure) {
        const failure = nextUploadFailure;
        nextUploadFailure = null;
        await json(failure.status, failure.payload);
        return;
      }
      postSequence += 1;
      const threadTs = body?.threadTs || null;
      const fileId = `FUPLOAD${postSequence}`;
      const filename = body?.file?.name || "upload.bin";
      const posted = message(conversationId, 900 + postSequence, {
        author: { id: "UBROWSER", name: "Probe User", avatarUrl: null, isBot: false },
        text: body?.text || "",
        threadTs,
        subtype: "file_share",
        files: [{
          id: fileId,
          name: filename,
          title: filename,
          mimeType: body?.file?.type || "application/octet-stream",
          filetype: filename.split(".").pop()?.toLowerCase() || "",
          prettyType: body?.file?.type || "File",
          sizeBytes: body?.file?.body?.length || 1,
          mode: "hosted",
          isExternal: false,
          isImage: false,
          width: null,
          height: null,
          altText: null,
          previewText: null,
          previewTextTruncated: false,
          permalink: `https://browser-probe.slack.com/files/UBROWSER/${fileId}/${encodeURIComponent(filename)}`,
          previewAvailable: false,
        }],
      });
      if (threadTs) {
        const key = `${conversationId}:${threadTs}`;
        threadRepliesByRef.set(key, [...(threadRepliesByRef.get(key) || []), posted]);
        const root =
          histories[conversationId]?.find((item) => item.ts === threadTs) ||
          recentThreadRoots.find(
            (item) => item.channelId === conversationId && item.ts === threadTs,
          );
        if (root) {
          root.isThreadRoot = true;
          root.threadSubscribed = true;
          root.replyCount = Number(root.replyCount || 0) + 1;
          root.replyUsersCount = Math.max(1, Number(root.replyUsersCount || 0));
          root.latestReplyTs = posted.ts;
        }
      } else {
        histories[conversationId] = [...(histories[conversationId] || []), posted];
      }
      invalidateCachedConversation(conversationId);
      // Mirror the production endpoint: completeUploadExternal guarantees a
      // file id but does not guarantee the file-share message timestamp.
      await json(201, { ok: true, files: posted.files, duplicate: false });
      return;
    }

    if (request.method() === "POST" && url.pathname === "/api/slack/messages/reaction") {
      await maybeBlockReaction();
      const targetId = `${body.conversationId}:${body.ts}`;
      const previousUserIds = reactionStateById.get(targetId)?.userIds || [];
      reactionStateById.set(targetId, {
        count: targetId === OLDER_REACTION_TARGET_ID ? 9 : 7,
        mine: body.action === "add",
        userIds:
          body.action === "add"
            ? [...new Set([...previousUserIds, "UBROWSER"])]
            : previousUserIds.filter((id) => id !== "UBROWSER"),
      });
      invalidateCachedConversation(body.conversationId);
      await json(200, { ok: true, reaction: { name: body.name, count: null, mine: null } });
      return;
    }

    if (request.method() === "POST" && url.pathname === "/api/slack/messages/search") {
      const call = {
        query: typeof body?.query === "string" ? body.query : null,
        cursor: typeof body?.cursor === "string" ? body.cursor : null,
        hasCursor: Boolean(body) && Object.hasOwn(body, "cursor"),
        at: Date.now(),
        respondedAt: null,
      };
      searchCalls.push(call);
      const gate = await maybeBlockSearch(call);
      try {
        const reply = searchReply ? await searchReply(call) : null;
        await json(reply?.status ?? 200, reply?.payload ?? {
          ok: true,
          identityKey: searchIdentityKey(),
          matches: [],
          nextCursor: null,
        });
      } finally {
        call.respondedAt = Date.now();
        gate?.markAnswered();
      }
      return;
    }

    await json(404, { error: `Unhandled browser-probe route: ${url.pathname}`, code: "not_found" });
  }

  return {
    requests,
    setConversationPages(pages) { conversationPages = structuredClone(pages); },
    setExactConversation(conversation) { exactConversations.set(conversation.id, structuredClone(conversation)); },
    setHistoryConversation(conversation) { historyConversations.set(conversation.id, structuredClone(conversation)); },
    setHistoryPager(conversationId, pager) {
      if (typeof pager === "function") historyPagers.set(conversationId, pager);
      else historyPagers.delete(conversationId);
      invalidateCachedConversation(conversationId);
    },
    respond,
    histories,
    createConversationGate,
    createFreshGate,
    createHistoryGate,
    createMetadataGate,
    createLegacyNotificationGate,
    createPostGate,
    createReadGate,
    createUploadGate,
    createReactionGate,
    createWakeMutationGate,
    createStatusGate,
    createPreviewGate,
    searchCalls,
    searchIdentityKey,
    createSearchGate,
    setSearchReply(fn) {
      searchReply = typeof fn === "function" ? fn : null;
    },
    setWakesEnabled(value) {
      wakesEnabled = value === true;
      if (!wakesEnabled) wakes = [];
    },
    setWakes(value) {
      wakes = structuredClone(Array.isArray(value) ? value : []);
    },
    // Server-truth per-channel level, mirroring the POST /notifications/mode store.
    // Lets a test persist a level so a subsequent channelLevels.reload (a real GET
    // of the level map, as the widget's poll does) reads it back instead of the
    // test having to mutate the client projection directly.
    setChannelNotifyLevel(id, name, level) {
      if (!id || level === "all") notifyLevels.delete(id);
      else notifyLevels.set(id, { name: typeof name === "string" ? name : "", level });
    },
    setChannelDirectory({ status = 200, channels = [], complete = true, error = "" } = {}) {
      channelDirectory = { status, channels: structuredClone(channels), complete, error };
    },
    setLegacyNotifications(value) {
      const notifications = structuredClone(Array.isArray(value) ? value : []);
      legacyNotificationSource = notifications;
      legacyNotificationCache = structuredClone(notifications);
    },
    setLegacyNotificationSource(value) {
      legacyNotificationSource = structuredClone(Array.isArray(value) ? value : []);
    },
    setLegacyNotificationCache(value) {
      legacyNotificationCache = structuredClone(Array.isArray(value) ? value : []);
    },
    setLegacyNotificationCacheAvailable(value) {
      legacyNotificationCacheAvailable = value !== false;
    },
    setDirectoryUserDisplay(userId, displayName) {
      const user = directory.users.find((candidate) => candidate.id === userId);
      if (user) user.displayName = displayName;
    },
    setDirectoryUsers(users) { directory.users = structuredClone(users); },
    setStatusIdentity(identity) { statusIdentity = { ...identity }; },
    setRecentThreadText(conversationId, threadTs, text) {
      const root = recentThreadRoots.find((candidate) =>
        candidate.channelId === conversationId && candidate.ts === threadTs
      );
      if (root) {
        root.text = text;
        root.displayText = text;
      }
    },
    setThreadRoot(conversationId, threadTs, root) {
      const key = `${conversationId}:${threadTs}`;
      if (root) threadRootsByRef.set(key, structuredClone(root));
      else threadRootsByRef.delete(key);
      invalidateCachedConversation(conversationId);
    },
    appendHistoryMessage(conversationId, value) {
      histories[conversationId] = [...(histories[conversationId] || []), structuredClone(value)];
      invalidateCachedConversation(conversationId);
    },
    takeThreadReplyByFileName(conversationId, threadTs, filename) {
      const key = `${conversationId}:${threadTs}`;
      const replies = threadRepliesByRef.get(key) || [];
      const index = replies.findIndex((item) =>
        item.files?.some((file) => file.name === filename)
      );
      if (index < 0) return null;
      const [removed] = replies.splice(index, 1);
      threadRepliesByRef.set(key, replies);
      invalidateCachedConversation(conversationId);
      return removed;
    },
    appendThreadReply(conversationId, threadTs, value) {
      const key = `${conversationId}:${threadTs}`;
      threadRepliesByRef.set(key, [
        ...(threadRepliesByRef.get(key) || []),
        structuredClone(value),
      ]);
      invalidateCachedConversation(conversationId);
    },
    setFilesCapability(value) {
      filesCapability = value === true;
    },
    setFileUploadsCapability(value) {
      fileUploadsCapability = value === true;
    },
    failNextDirectoryRead(
      status = 503,
      payload = { error: "Forced fresh directory failure.", code: "slack_unavailable" },
    ) {
      nextDirectoryFailure = { status, payload };
    },
    directoryFailureCount() {
      return directoryFailureCount;
    },
    evictCachedConversation(conversationId) {
      invalidateCachedConversation(conversationId);
    },
    rotateMediaPartition() {
      mediaPartitionSequence += 1;
      mediaKey = `${MEDIA_KEY}-rotated-${mediaPartitionSequence}`;
      cachedViews.clear();
    },
    restartSameIdentity() {
      cachedViews.clear();
    },
    failNextHistoryRead(
      conversationId,
      status = 503,
      payload = { error: "Unable to reach Slack.", code: "slack_unavailable" },
    ) {
      nextHistoryFailure = { conversationId, status, payload };
    },
    failNextThreadRead,
    failHistoryReads(
      conversationId,
      status = 503,
      payload = { error: "Unable to reach Slack.", code: "slack_unavailable" },
    ) {
      persistentHistoryFailure = { conversationId, status, payload };
    },
    clearHistoryFailures() {
      persistentHistoryFailure = null;
    },
    failNextPost(status, payload) {
      nextPostFailure = { status, payload };
    },
    failNextUpdate(status, payload) {
      nextUpdateFailure = { status, payload };
    },
    failNextRead(
      status = 503,
      payload = { error: "Unable to persist the read receipt.", code: "slack_unavailable" },
    ) {
      nextReadFailure = { status, payload };
    },
    failNextUpload(status, payload) {
      nextUploadFailure = { status, payload };
    },
  };
}

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  process.stdout.write(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}\n`);
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function probeCancelledMessageTargets(browser, baseUrl, pageErrors) {
  for (const [label, targetTs, input] of [
    ["missing", "1709999900.000100", "wheel"],
    ["arriving at 150% zoom", OLDER_REACTION_TARGET_ID.split(":")[1], "wheel"],
    ["missing", "1709999900.000100", "plain channel reopen"],
  ]) {
    // Each case starts at page one in its own browser storage partition. A
    // retained view or saved resume must not satisfy the target before the race.
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const mock = createMockSlack();
    mock.setWakesEnabled(false);
    const openingGate = mock.createFreshGate("C1");
    const olderGate = mock.createFreshGate("C1");
    try {
      await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin === baseUrl && (
          url.pathname.startsWith("/api/slack/messages/") ||
          (url.pathname.startsWith("/api/slack/notifications") &&
            url.pathname !== "/api/slack/notifications/stream")
        )) {
          mock.respond(request).catch((error) => {
            pageErrors.push(`cancelled-target mock failed: ${error.message}`);
            request.abort().catch(() => {});
          });
        } else if (url.origin !== baseUrl) {
          request.abort().catch(() => {});
        } else {
          request.continue().catch(() => {});
        }
      });
      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
      if (label.includes("zoom")) {
        await page.evaluate(() => {
          const toggle = document.querySelector("#uiScaleToggle");
          toggle.click();
          for (let attempt = 0; attempt < 8 && !toggle.title.includes("150%"); attempt += 1) {
            document.querySelector('#uiScaleDropdown [data-scale-step="1"]').click();
          }
          toggle.click();
        });
      }
      await page.evaluate((ts) => {
        window.__cancelledTargetReads = [];
        window.addEventListener("slack:message-read", (event) => {
          window.__cancelledTargetReads.push(event.detail);
        });
        void window.__slackMessages.openAt(
          { conversationId: "C1", threadTs: null, ts },
          { notificationId: "C1", coverThroughTs: ts },
        );
      }, targetTs);
      await withTimeout(openingGate.seen, 5000, `${label} target opening history`);
      openingGate.release();
      await withTimeout(olderGate.seen, 5000, `${label} target older history`);
      // Let the request-start frame run before the reader moves. The response
      // must preserve the position reached during the blocked network request.
      await page.evaluate(() => new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      ));
      const before = await page.evaluate(async (gesture) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.activeId];
        const timeline = view.timelineEl;
        if (gesture === "wheel") {
          timeline.dispatchEvent(new WheelEvent("wheel", {
            deltaY: 620, bubbles: true,
          }));
        } else {
          window.__slackMessages.openMaster({ conversationId: "C1" });
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
        const previousScrollBehavior = timeline.style.scrollBehavior;
        timeline.style.scrollBehavior = "auto";
        timeline.scrollTop = Math.max(0,
          timeline.scrollHeight - timeline.clientHeight - 180,
        );
        timeline.style.scrollBehavior = previousScrollBehavior;
        timeline.dispatchEvent(new Event("scroll"));
        const top = timeline.getBoundingClientRect().top;
        const row = [...timeline.querySelectorAll(".slack-message-row")]
          .find((candidate) => candidate.getBoundingClientRect().bottom > top + 2);
        return {
          id: view.id,
          anchorId: row?.dataset.messageId,
          anchorOffset: row?.getBoundingClientRect().top - top,
          scrollTop: timeline.scrollTop,
          distanceFromBottom:
            timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
          pendingTargetTs: view.pendingTargetTs,
          pendingAck: view.pendingNotificationAck,
          zoom: getComputedStyle(document.documentElement).zoom,
        };
      }, input);
      olderGate.release();
      await page.waitForFunction((viewId) => {
        const view = window.__slackMessages.state.viewsById[viewId];
        return view && !view.loading && !view.openingRefreshPending;
      }, { timeout: 10000 }, before.id);
      // Include the target-restoration frame and read-visibility debounce; both
      // used to run after the cursor response and override the wheel gesture.
      await sleep(400);
      const after = await page.evaluate(({ viewId, anchorId, ts }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[viewId];
        const timeline = view.timelineEl;
        const row = [...timeline.querySelectorAll(".slack-message-row")]
          .find((candidate) => candidate.dataset.messageId === anchorId);
        return {
          anchorOffset: row?.getBoundingClientRect().top - timeline.getBoundingClientRect().top,
          distanceFromBottom:
            timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
          loadedPageCount: view.loadedPageCount,
          nextCursor: view.nextCursor,
          pendingTargetTs: view.pendingTargetTs,
          pendingAck: view.pendingNotificationAck,
          selectedMessageId: view.selectedMessageId,
          targetAcknowledged: window.__cancelledTargetReads.some((read) => read.throughTs === ts),
        };
      }, { viewId: before.id, anchorId: before.anchorId, ts: targetTs });
      const olderReads = mock.requests.filter((request) =>
        request.pathname.endsWith("/conversations/C1/history") &&
        request.search.includes("cursor=")
      );
      const targetReadPosted = mock.requests.some((request) =>
        request.pathname.endsWith("/conversations/C1/read") &&
        request.body?.throughTs === targetTs
      );
      record(
        `${input} cancels an exact target (${label}) without further paging, selection, or target acknowledgement`,
        before.scrollTop > 0 && before.pendingTargetTs === null && before.pendingAck === null &&
          (!label.includes("zoom") || before.zoom === "1.5") &&
          after.pendingTargetTs === null && after.pendingAck === null &&
          after.loadedPageCount === 2 && after.nextCursor === "oldest-c1" &&
          olderReads.length === 1 &&
          after.selectedMessageId !== `C1:${targetTs}` &&
          !after.targetAcknowledged && !targetReadPosted &&
          Math.abs(after.anchorOffset - before.anchorOffset) <= 2,
        JSON.stringify({ before, after, reads: olderReads.map((request) => request.search), targetReadPosted }),
      );
    } finally {
      openingGate.release();
      olderGate.release();
      await context.close();
    }
  }
}

async function probeReopenedMessagePositions(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  // Plain rows keep the geometry independent of lazy file previews. Two peers
  // make a master swap change both the timeline width and its available height.
  mock.histories.C1 = messages("C1", 15, 40).map((row, index) => ({
    ...row, text: `Short message ${index}`, displayText: `Short message ${index}`,
  }));
  mock.evictCachedConversation("C1");
  const settle = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  const waitForMaster = async () => {
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "C1" && view.hasLoaded &&
        !view.loading && !view.openingRefreshPending && !view.pendingResume;
    }, { timeout: 10000 });
    await settle();
  };
  const snapshot = (anchorTs = null) => page.evaluate((ts) => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById)
      .find((candidate) => candidate.ref.conversationId === "C1");
    const timeline = view.timelineEl;
    const top = timeline.getBoundingClientRect().top;
    const rows = [...timeline.querySelectorAll(".slack-message-row")];
    const row = ts
      ? rows.find((candidate) => candidate.dataset.messageTs === ts)
      : rows.find((candidate) => candidate.getBoundingClientRect().bottom > top);
    return {
      id: view.id,
      anchorTs: row?.dataset.messageTs,
      anchorOffset: row ? row.getBoundingClientRect().top - top : null,
      tailTs: view.messages.at(-1)?.ts,
      pageCount: view.loadedPageCount,
      clientHeight: timeline.clientHeight,
      distanceFromBottom: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    };
  }, anchorTs);
  const position = async (messageId = null) => {
    await page.evaluate((id) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      const previous = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      if (id) {
        const row = [...timeline.querySelectorAll(".slack-message-row")]
          .find((candidate) => candidate.dataset.messageId === id);
        timeline.scrollTop += row.getBoundingClientRect().top -
          timeline.getBoundingClientRect().top + 21;
      } else {
        timeline.scrollTop = timeline.scrollHeight;
      }
      timeline.style.scrollBehavior = previous;
      timeline.dispatchEvent(new Event("scroll"));
    }, messageId);
    await settle();
    return snapshot();
  };
  const closeMaster = async () => {
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].closeButtonEl.click();
    });
    await page.waitForFunction(() => !Object.values(window.__slackMessages.state.viewsById)
      .some((view) => view.ref.conversationId === "C1"));
  };
  const reopen = async () => {
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C1" }); });
    await waitForMaster();
  };
  try {
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") ||
        (url.pathname.startsWith("/api/slack/notifications") &&
          url.pathname !== "/api/slack/notifications/stream")
      )) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`reopened-position mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    await page.evaluate(() => { void window.__slackMessages.openAt({ conversationId: "C1" }); });
    await waitForMaster();
    await page.evaluate(() => {
      window.__slackMessages.insertPeer({ conversationId: "C2" });
      window.__slackMessages.insertPeer({ conversationId: "C3" });
    });
    await page.waitForFunction(() => {
      const views = Object.values(window.__slackMessages.state.viewsById);
      return views.length === 3 && views.every((view) =>
        view.hasLoaded && !view.loading && !view.openingRefreshPending);
    });
    const beforeSwap = await position();
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C2" }); });
    await settle();
    const peer = await snapshot();
    await reopen();
    const afterSwap = await snapshot();
    record(
      "a last-read bottom survives reopening across master and two-peer layouts",
      beforeSwap.distanceFromBottom <= 2 && peer.distanceFromBottom <= 2 &&
        afterSwap.distanceFromBottom <= 2 &&
        beforeSwap.clientHeight > peer.clientHeight && beforeSwap.id === afterSwap.id,
      JSON.stringify({ before: beforeSwap, peer, after: afterSwap }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].timelineEl
        .querySelector(".slack-message-load-older").click();
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view.loadedPageCount === 2 && !view.loading;
    });
    const beforeClose = await position(OLDER_REACTION_TARGET_ID);
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C2" }); });
    await settle();
    const olderPeer = await snapshot(beforeClose.anchorTs);
    await reopen();
    const olderMaster = await snapshot(beforeClose.anchorTs);
    record(
      "an older reading anchor survives master and peer layout changes",
      beforeClose.distanceFromBottom > 24 &&
        Math.abs(olderPeer.anchorOffset - beforeClose.anchorOffset) <= 2 &&
        Math.abs(olderMaster.anchorOffset - beforeClose.anchorOffset) <= 2,
      JSON.stringify({ before: beforeClose, peer: olderPeer, after: olderMaster }),
    );
    await closeMaster();
    const olderReadStart = mock.requests.length;
    await reopen();
    const afterClose = await snapshot(beforeClose.anchorTs);
    record(
      "closing and reopening restores an older-history reading anchor in the same session",
      beforeClose.distanceFromBottom > 24 && afterClose.id !== beforeClose.id &&
        afterClose.anchorTs === beforeClose.anchorTs && afterClose.pageCount >= 2 &&
        Math.abs(afterClose.anchorOffset - beforeClose.anchorOffset) <= 2 &&
        mock.requests.slice(olderReadStart).some((request) =>
          request.pathname.endsWith("/conversations/C1/history") &&
          request.search.includes("cursor=older-c1")),
      JSON.stringify({ before: beforeClose, after: afterClose }),
    );

    const beforeBottomClose = await position();
    await closeMaster();
    await reopen();
    const afterBottomClose = await snapshot();
    record(
      "closing and reopening a fully read conversation restores its bottom",
      beforeBottomClose.distanceFromBottom <= 2 && afterBottomClose.distanceFromBottom <= 2 &&
        afterBottomClose.id !== beforeBottomClose.id &&
        afterBottomClose.tailTs === beforeBottomClose.tailTs,
      JSON.stringify({ before: beforeBottomClose, after: afterBottomClose }),
    );

    const beforeArrival = await position();
    await closeMaster();
    for (const row of messages("C1", 1000, 8)) mock.appendHistoryMessage("C1", row);
    await reopen();
    const afterArrival = await snapshot(beforeArrival.anchorTs);
    record(
      "new messages received while closed stay after the saved last-read viewport",
      beforeArrival.distanceFromBottom <= 2 && afterArrival.distanceFromBottom > 24 &&
        afterArrival.tailTs === message("C1", 1007).ts &&
        afterArrival.anchorTs === beforeArrival.anchorTs &&
        Math.abs(afterArrival.anchorOffset - beforeArrival.anchorOffset) <= 2,
      JSON.stringify({ before: beforeArrival, after: afterArrival }),
    );
  } finally {
    await context.close();
  }
}

async function probeReadMessageCursors(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  // Match a caught-up channel whose history/list metadata has no lastRead.
  // The keyboard cursor must be asserted independently of viewport position.
  const conversation = { id: "C2", type: "public_channel", title: "gym", unreadCount: 0 };
  mock.setConversationPages([[conversation]]);
  mock.setExactConversation(conversation);
  mock.setHistoryConversation(conversation);
  mock.histories.C2 = messages("C2", 100, 50).map((row, index) => ({
    ...row, text: `Gym message ${index}`, displayText: `Gym message ${index}`,
  }));
  mock.evictCachedConversation("C2");
  const settle = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  const waitForMaster = async () => {
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "C2" && view.hasLoaded &&
        !view.loading && !view.openingRefreshPending && !view.pendingResume;
    }, { timeout: 10000 });
    await settle();
  };
  const snapshot = (anchorTs = null) => page.evaluate((ts) => {
    const state = window.__slackMessages.state;
    const view = state.viewsById[state.windows.masterId];
    const timeline = view.timelineEl;
    const rect = timeline.getBoundingClientRect();
    const rows = [...timeline.querySelectorAll(".slack-message-row")];
    const selected = rows.filter((row) => row.classList.contains("is-selected"));
    const cursor = rows.find((row) => row.dataset.messageId === view.selectedMessageId);
    const anchor = ts
      ? rows.find((row) => row.dataset.messageTs === ts)
      : rows.find((row) => row.getBoundingClientRect().bottom > rect.top + 2);
    return {
      id: view.id,
      selectedMessageId: view.selectedMessageId,
      selectedCount: selected.length,
      selectedTs: cursor?.dataset.messageTs || null,
      ariaCurrent: cursor?.getAttribute("aria-current") || null,
      selectedVisible: Boolean(cursor && cursor.getBoundingClientRect().bottom > rect.top &&
        cursor.getBoundingClientRect().top < rect.bottom),
      anchorTs: anchor?.dataset.messageTs,
      anchorOffset: anchor ? anchor.getBoundingClientRect().top - rect.top : null,
      tailTs: view.messages.at(-1)?.ts,
      distanceFromBottom: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    };
  }, anchorTs);
  const hasCursor = (state, ts) => state.selectedTs === ts &&
    state.selectedMessageId === `C2:${ts}` && state.selectedCount === 1 &&
    state.ariaCurrent === "true" && state.selectedVisible;
  const selectRow = async (id) => {
    await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const row = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((candidate) => candidate.dataset.messageId === messageId);
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      view.element.focus({ preventScroll: true });
    }, id);
    await settle();
  };
  const scrollToBottom = async () => {
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const timeline = state.viewsById[state.windows.masterId].timelineEl;
      timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: 5000, bubbles: true }));
      const previous = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      timeline.scrollTop = timeline.scrollHeight;
      timeline.style.scrollBehavior = previous;
      timeline.dispatchEvent(new Event("scroll"));
    });
    await settle();
  };
  const closeMaster = async () => {
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].closeButtonEl.click();
    });
    await page.waitForFunction(() => !Object.values(window.__slackMessages.state.viewsById)
      .some((view) => view.ref.conversationId === "C2"));
  };
  const reopen = async () => {
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C2" }); });
    await waitForMaster();
  };
  let freshGate;
  try {
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") ||
        (url.pathname.startsWith("/api/slack/notifications") &&
          url.pathname !== "/api/slack/notifications/stream")
      )) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`read-cursor mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    await page.evaluate(() => { void window.__slackMessages.openAt({ conversationId: "C2" }); });
    await waitForMaster();
    const opened = await snapshot();
    record(
      "a caught-up channel without provider lastRead opens with its latest message cursor at the bottom",
      hasCursor(opened, message("C2", 149).ts) && opened.distanceFromBottom <= 2,
      JSON.stringify(opened),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      view.element.focus({ preventScroll: true });
    });
    await page.keyboard.press("k");
    await settle();
    const firstUp = await snapshot();
    record(
      "the first k in a caught-up channel selects the penultimate message",
      hasCursor(firstUp, message("C2", 148).ts),
      JSON.stringify(firstUp),
    );

    await selectRow(message("C2", 120).id);
    const historical = await snapshot();
    await closeMaster();
    await reopen();
    const restoredHistorical = await snapshot(historical.anchorTs);
    record(
      "reopening restores an intentionally selected historical message and its viewport",
      hasCursor(historical, message("C2", 120).ts) && historical.distanceFromBottom > 24 &&
        hasCursor(restoredHistorical, historical.selectedTs) &&
        restoredHistorical.id !== historical.id &&
        Math.abs(restoredHistorical.anchorOffset - historical.anchorOffset) <= 2,
      JSON.stringify({ before: historical, after: restoredHistorical }),
    );

    await selectRow(message("C2", 120).id);
    await scrollToBottom();
    const bottomWithOldCursor = await snapshot();
    await closeMaster();
    await reopen();
    const restoredBottom = await snapshot();
    record(
      "closing at the bottom with an older offscreen cursor reopens on the latest message",
      bottomWithOldCursor.distanceFromBottom <= 2 && !bottomWithOldCursor.selectedVisible &&
        hasCursor(restoredBottom, message("C2", 149).ts) && restoredBottom.distanceFromBottom <= 2,
      JSON.stringify({ before: bottomWithOldCursor, after: restoredBottom }),
    );

    await selectRow(message("C2", 144).id);
    await scrollToBottom();
    const bottomWithVisibleCursor = await snapshot();
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C3" }); });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "C3" && view.hasLoaded &&
        !view.loading && !view.openingRefreshPending;
    });
    await reopen();
    const afterSwitch = await snapshot();
    record(
      "reopening an existing caught-up channel replaces a visible middle cursor with its latest message",
      hasCursor(bottomWithVisibleCursor, message("C2", 144).ts) &&
        bottomWithVisibleCursor.distanceFromBottom <= 2 &&
        afterSwitch.id === bottomWithVisibleCursor.id &&
        hasCursor(afterSwitch, message("C2", 149).ts) && afterSwitch.distanceFromBottom <= 2,
      JSON.stringify({ before: bottomWithVisibleCursor, after: afterSwitch }),
    );
    await selectRow(message("C2", 144).id);
    await scrollToBottom();
    await closeMaster();
    await reopen();
    const afterVisibleCursorClose = await snapshot();
    record(
      "closing a caught-up channel with a visible middle cursor restores the latest message cursor",
      afterVisibleCursorClose.id !== afterSwitch.id &&
        hasCursor(afterVisibleCursorClose, message("C2", 149).ts) &&
        afterVisibleCursorClose.distanceFromBottom <= 2,
      JSON.stringify(afterVisibleCursorClose),
    );

    await closeMaster();
    for (const row of messages("C2", 200, 8)) mock.appendHistoryMessage("C2", {
      ...row, text: "New gym message", displayText: "New gym message",
    });
    await reopen();
    const withNewMessages = await snapshot(afterVisibleCursorClose.anchorTs);
    record(
      "messages arriving while closed retain the previous read-tail cursor and viewport",
      hasCursor(withNewMessages, message("C2", 149).ts) &&
        withNewMessages.tailTs === message("C2", 207).ts &&
        withNewMessages.distanceFromBottom > 24 &&
        Math.abs(withNewMessages.anchorOffset - afterVisibleCursorClose.anchorOffset) <= 2,
      JSON.stringify({ before: afterVisibleCursorClose, after: withNewMessages }),
    );

    await closeMaster();
    freshGate = mock.createFreshGate("C2");
    await page.evaluate(() => { window.__slackMessages.openMaster({ conversationId: "C2" }); });
    await withTimeout(freshGate.seen, 5000, "read-cursor delayed fresh refresh");
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.messages.length === 58;
    });
    await settle();
    await selectRow(message("C2", 110).id);
    const duringRefresh = await snapshot();
    freshGate.release();
    await waitForMaster();
    const afterRefresh = await snapshot(duringRefresh.anchorTs);
    record(
      "a delayed fresh refresh preserves a newer user cursor and scroll position",
      hasCursor(duringRefresh, message("C2", 110).ts) &&
        hasCursor(afterRefresh, duringRefresh.selectedTs) &&
        Math.abs(afterRefresh.anchorOffset - duringRefresh.anchorOffset) <= 2,
      JSON.stringify({ before: duringRefresh, after: afterRefresh }),
    );
  } finally {
    freshGate?.release();
    await context.close();
  }
}

async function probeMessageEditing(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  const ownAuthor = { id: "UBROWSER", name: "Probe User", avatarUrl: null, isBot: false };
  const original = "Hello <@U42> *original* &amp; <https://example.test|link>";
  const root = message("C2", 400, {
    author: ownAuthor, text: original, displayText: "Hello @Ada original & link",
    isThreadRoot: true, replyCount: 1,
  });
  const appPosted = [
    message("C2", 405, { author: { ...ownAuthor, isBot: true }, subtype: null }),
    message("C2", 410, { author: { ...ownAuthor, isBot: true }, subtype: "bot_message" }),
  ];
  const eligible = [root, ...appPosted, ...["me_message", "thread_broadcast", "file_share"]
    .map((subtype, index) => message("C2", 401 + index, { author: ownAuthor, subtype }))];
  const ineligible = [
    message("C2", 404),
    message("C2", 411, { author: { ...ownAuthor, id: "UOTHERAPP", isBot: true }, subtype: "bot_message" }),
    message("C2", 406, { author: ownAuthor, textTruncated: true }),
    message("C2", 407, { author: ownAuthor, subtype: "channel_join" }),
    message("C2", 408, { author: ownAuthor, text: "", subtype: "file_share" }),
  ];
  mock.histories.C2 = [...eligible, ...ineligible];
  const reply = message("C2", 409, {
    author: ownAuthor, text: "Original thread reply", threadTs: root.ts,
  });
  mock.appendThreadReply("C2", root.ts, reply);
  const rowSelector = (value) => `.slack-message-row[data-message-id="${value.id}"]`;
  const form = `${rowSelector(root)} .slack-message-edit-form`;
  const textarea = `${form} textarea`;
  const updates = () => mock.requests.filter((request) =>
    request.method === "POST" && request.pathname.endsWith("/update"));
  const setDraft = async (selector, text) => page.$eval(selector, (input, value) => {
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);

  try {
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") ||
        (url.pathname.startsWith("/api/slack/notifications") &&
          url.pathname !== "/api/slack/notifications/stream")
      )) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`message-edit mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) request.abort().catch(() => {});
      else request.continue().catch(() => {});
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    await page.evaluate(() => window.__slackMessages.openAt({ conversationId: "C2" }));
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "C2" && !view.loading && !view.openingRefreshPending;
    }, { timeout: 10000 });
    const editActions = await page.evaluate(() =>
      [...document.querySelectorAll(".slack-message-row")].map((row) => ({
        id: row.dataset.messageId, editable: Boolean(row.querySelector(".slack-message-edit")),
      })));
    record(
      "Edit is offered for the viewer's complete text including app-posted messages, and excludes other authors",
      eligible.every((item) => editActions.some((row) => row.id === item.id && row.editable)) &&
        ineligible.every((item) => editActions.some((row) => row.id === item.id && !row.editable)),
      JSON.stringify(editActions),
    );

    const composerDraft = "Keep this unsent composer draft";
    await page.evaluate((value) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = value;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.element.focus();
    }, composerDraft);
    await page.keyboard.press("i");
    const beganInComposerMode = await page.evaluate(() => window.__slackMessages.state.mode === "insert");
    await page.click(`${rowSelector(root)} .slack-message-edit`);
    await page.waitForSelector(textarea);
    record(
      "the message editor opens the original Slack markup instead of display text",
      await page.$eval(textarea, (input, expected) =>
        input.value === expected && document.activeElement === input, original),
    );
    await setDraft(textarea, "Canceled with Escape");
    await page.keyboard.press("Escape");
    await page.waitForSelector(form, { hidden: true });
    await page.click(`${rowSelector(root)} .slack-message-edit`);
    await setDraft(textarea, "Canceled with the button");
    await page.click(`${form} .slack-message-edit-cancel`);
    await page.waitForSelector(form, { hidden: true });
    const afterCancel = await page.evaluate(() => ({
      open: window.__slackMessages.state.open,
      mode: window.__slackMessages.state.mode,
      focusGroup: window.__slackMessages.state.focusGroup,
    }));
    record(
      "Escape and Cancel preserve the original message and return composer insert mode to timeline navigation",
      updates().length === 0 && mock.histories.C2[0].text === original &&
        beganInComposerMode && afterCancel.open && afterCancel.mode === "normal" &&
        afterCancel.focusGroup === "windows",
      JSON.stringify({ beganInComposerMode, afterCancel }),
    );

    await page.click(`${rowSelector(root)} .slack-message-edit`);
    await setDraft(textarea, "Updated <@U42> *text*");
    await page.keyboard.press("End");
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type("second line");
    const editedText = "Updated <@U42> *text*\nsecond line";
    record(
      "Shift+Enter adds a line to the edit without posting a message",
      updates().length === 0 && await page.$eval(textarea, (input, expected) =>
        input.value === expected, editedText),
    );
    await page.$eval(textarea, (input) => {
      input.setSelectionRange(2, 7);
      window.__editRowBeforeRepaint = input.closest(".slack-message-row");
    });
    await page.evaluate(() => window.__slackMessages.refreshDirectory());
    const repainted = await page.$eval(textarea, (input) => ({
      value: input.value,
      focused: document.activeElement === input,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
      replaced: window.__editRowBeforeRepaint !== input.closest(".slack-message-row") &&
        !window.__editRowBeforeRepaint.isConnected,
    }));
    record(
      "a background timeline repaint preserves the edit draft, focus, and selection",
      repainted.replaced && repainted.value === editedText && repainted.focused &&
        repainted.selectionStart === 2 && repainted.selectionEnd === 7,
      JSON.stringify(repainted),
    );
    await page.screenshot({ path: "/tmp/slack-message-edit.png" });

    mock.failNextUpdate(403, {
      error: "The time limit for editing this message has passed.", code: "edit_window_closed",
    });
    const rejectedResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith("/C2/update"));
    await page.click(`${form} .slack-message-edit-save`);
    await rejectedResponse;
    await page.waitForFunction((selector) => {
      const save = document.querySelector(`${selector} .slack-message-edit-save`);
      return save && !save.disabled && !window.__slackMessages.state.pendingConversationWrites.has("C2");
    }, { timeout: 5000 }, form);
    const rejectedDraft = await page.$eval(textarea, (input) => input.value);
    const rejectionVisible = await page.$eval(`${form} .slack-message-edit-error`, (error) =>
      !error.hidden && Boolean(error.textContent.trim()));
    record(
      "a rejected edit retains the draft and leaves the saved message unchanged",
      updates().length === 1 && rejectedDraft === editedText && rejectionVisible &&
        mock.histories.C2[0].text === original,
      JSON.stringify({ updates: updates().length, draft: rejectedDraft, rejectionVisible }),
    );
    await page.focus(textarea);
    await page.keyboard.press("Enter");
    await page.waitForSelector(form, { hidden: true });
    await page.waitForFunction(({ id, expected }) => {
      const row = document.querySelector(`.slack-message-row[data-message-id="${id}"]`);
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const displayed = row?.querySelector(".slack-message-text")?.textContent || "";
      return displayed.includes("Updated") && displayed.includes("second line") &&
        view.messages.find((item) => item.id === id)?.text === expected &&
        Boolean(row.querySelector(".slack-message-edited"));
    }, { timeout: 10000 }, { id: root.id, expected: editedText });
    const channelUpdate = updates().at(-1);
    const afterSave = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return { draft: view.draft, composer: view.composerEl.value };
    });
    record(
      "Enter saves the edited message with its exact timestamp while preserving the composer draft",
      updates().length === 2 && channelUpdate.body.ts === root.ts &&
        channelUpdate.body.text === editedText && Boolean(channelUpdate.body.commandId) &&
        afterSave.draft === composerDraft && afterSave.composer === composerDraft &&
        !mock.requests.some((request) => request.method === "POST" && request.pathname.endsWith("/post")),
      JSON.stringify({ update: channelUpdate?.body, composer: afterSave }),
    );

    await page.evaluate((threadTs) =>
      window.__slackMessages.openAt({ conversationId: "C2", threadTs }), root.ts);
    const replyForm = `${rowSelector(reply)} .slack-message-edit-form`;
    await page.waitForSelector(`${rowSelector(reply)} .slack-message-edit`);
    await page.click(`${rowSelector(reply)} .slack-message-edit`);
    await setDraft(`${replyForm} textarea`, "Updated thread reply");
    await page.click(`${replyForm} .slack-message-edit-save`);
    await page.waitForSelector(replyForm, { hidden: true });
    await page.waitForFunction((id) => {
      const row = document.querySelector(`.slack-message-row[data-message-id="${id}"]`);
      return row?.querySelector(".slack-message-text")?.textContent === "Updated thread reply";
    }, { timeout: 10000 }, reply.id);
    const threadUpdate = updates().at(-1);
    record(
      "a thread edit updates the selected reply rather than its parent message",
      updates().length === 3 && threadUpdate.body.ts === reply.ts &&
        threadUpdate.body.text === "Updated thread reply" && Boolean(threadUpdate.body.commandId) &&
        mock.histories.C2[0].text === editedText,
      JSON.stringify(threadUpdate?.body),
    );

    // An incoming channel page can omit an older message while it is being
    // edited. Its draft must remain reachable so the reader can save or cancel.
    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C2" }));
    await page.click(`${rowSelector(root)} .slack-message-edit`);
    await setDraft(textarea, "Keep this edit when the live page advances");
    mock.histories.C2 = mock.histories.C2.filter((item) => item.id !== root.id);
    mock.evictCachedConversation("C2");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    await page.waitForFunction((id) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return !view.loading && !view.messages.some((item) => item.id === id);
    }, { timeout: 10000 }, root.id);
    const omittedTargetDraft = await page.$eval(".slack-message-edit-form textarea", (input) =>
      input.value);
    await page.click(".slack-message-edit-form .slack-message-edit-cancel");
    await page.waitForSelector(".slack-message-edit-form", { hidden: true });
    record(
      "an edit remains accessible and cancelable after a fresh page omits its target",
      omittedTargetDraft === "Keep this edit when the live page advances" && updates().length === 3,
      JSON.stringify({ draft: omittedTargetDraft, updates: updates().length }),
    );
    for (const item of appPosted) {
      const appForm = `${rowSelector(item)} .slack-message-edit-form`;
      const updatedText = `Updated own app-posted ${item.subtype || "ordinary"} message`;
      const previousUpdates = updates().length;
      await page.click(`${rowSelector(item)} .slack-message-edit`);
      await setDraft(`${appForm} textarea`, updatedText);
      await page.click(`${appForm} .slack-message-edit-save`);
      await page.waitForSelector(appForm, { hidden: true });
      await page.waitForFunction(({ id, text }) => {
        const row = document.querySelector(`.slack-message-row[data-message-id="${id}"]`);
        return row?.querySelector(".slack-message-text")?.textContent === text &&
          Boolean(row.querySelector(".slack-message-edited"));
      }, { timeout: 10000 }, { id: item.id, text: updatedText });
      const saved = updates().at(-1);
      record(
        `the viewer can save an app-posted ${item.subtype || "ordinary"} message flagged isBot`,
        updates().length === previousUpdates + 1 && saved.body.ts === item.ts &&
          saved.body.text === updatedText && mock.histories.C2.some((value) =>
            value.id === item.id && value.author.isBot && value.text === updatedText),
        JSON.stringify(saved.body),
      );
    }
  } finally {
    await context.close();
  }
}

async function probeDirectMessageTitles(page, mock) {
  const rawDm = {
    id: "DZEPHYR", type: "im", isIm: true, peerUserId: "UZEPHYR",
    name: "UZEPHYR", title: "@UZEPHYR", avatarUrl: null,
  };
  const peer = {
    id: "UZEPHYR", name: "zephyr.ng", displayName: "Zephyr Ng",
    realName: "Zephyr Ng", avatarUrl: "https://avatars.slack-edge.test/zephyr-72.png",
    isBot: false,
  };
  const namedDm = { ...rawDm, title: "@Zephyr Ng", avatarUrl: peer.avatarUrl };
  const snapshot = () => page.evaluate(() => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) => item.ref.conversationId === "DZEPHYR");
    const row = [...document.querySelectorAll('[data-message-list="all"] .slack-messages-nav-row')]
      .find((item) => item.dataset.refKey === JSON.stringify(["DZEPHYR", null]));
    return {
      header: view?.headerTitleEl.textContent,
      nav: row?.querySelector(".slack-messages-destination-title")?.textContent,
      headerAvatar: view?.element.querySelector(".slack-message-window-glyph img")?.src || null,
      navAvatar: row?.querySelector(".slack-messages-destination-glyph img")?.src || null,
    };
  });
  const hasPeer = (value, title = namedDm.title) =>
    value.header === title && value.nav === title &&
    value.headerAvatar === peer.avatarUrl && value.navAvatar === peer.avatarUrl;
  const loadExact = () => page.evaluate(async () => {
    const { loadConversationMetadata } = await import("/plugins/slack/client/legacy/slack-messages-metadata.js");
    await loadConversationMetadata("DZEPHYR");
  });
  mock.setConversationPages([[rawDm]]);
  mock.setExactConversation(rawDm);
  await page.evaluate(() => window.__slackMessages.refresh());
  mock.setDirectoryUsers([peer]);
  const directoryGate = mock.createMetadataGate("directory");
  await page.evaluate(() => {
    window.__dmTitleDirectoryRefresh = window.__slackMessages.refreshDirectory();
    window.__slackMessages.openMaster({ conversationId: "DZEPHYR" });
  });
  await withTimeout(directoryGate.seen, 5000, "delayed DM peer directory");
  await page.waitForFunction(() => {
    const state = window.__slackMessages.state;
    const view = state.viewsById[state.windows.masterId];
    return view?.ref.conversationId === "DZEPHYR" && view.hasLoaded && !view.loading &&
      view.headerTitleEl.textContent === "@UZEPHYR";
  }, { timeout: 5000 });
  const historyReads = () => mock.requests.filter((request) =>
    request.pathname === "/api/slack/messages/conversations/DZEPHYR/history").length;
  const historyReadsBeforeDirectory = historyReads();
  await page.evaluate(() => {
    const state = window.__slackMessages.state;
    state.viewsById[state.windows.masterId].element.focus();
  });
  await page.keyboard.press("/");
  await page.waitForFunction(() => !document.querySelector("#slackMessagesSearchOverlay").hidden);
  await page.$eval("#slackMessagesSearchInput", (input) => {
    input.value = "Zephyr Ng";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const searchInitiallyEmpty = await page.evaluate(() =>
    window.__slackMessages.state.searchResults.every((item) => item.ref.conversationId !== "DZEPHYR"));
  directoryGate.release();
  await page.evaluate(() => window.__dmTitleDirectoryRefresh);
  const healed = await snapshot();
  record(
    "a delayed peer directory heals a raw DM title and avatar in both header and navigation without reloading history",
    hasPeer(healed) && historyReads() === historyReadsBeforeDirectory,
    JSON.stringify({ ...healed, historyReadsBeforeDirectory, historyReads: historyReads() }),
  );
  record(
    "an open name search finds a DM when its delayed peer directory arrives without another keystroke",
    searchInitiallyEmpty && await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return state.searchResults.some((item) => item.ref.conversationId === "DZEPHYR" &&
        item.meta.title === "@Zephyr Ng") &&
        document.querySelector("#slackMessagesSearchResults")?.textContent.includes("@Zephyr Ng");
    }),
  );
  await page.keyboard.press("Escape");

  // Seed an authoritative usable observation as well, so the degradation checks
  // independently catch either merge path even if directory healing regresses.
  mock.setExactConversation(namedDm);
  await loadExact();
  mock.setDirectoryUsers([]);
  await page.evaluate(() => window.__slackMessages.refreshDirectory());
  await page.evaluate(() => window.__slackMessages.refresh());
  const afterRawList = await snapshot();
  record(
    "a fallback DM list refresh preserves a known peer title and avatar when the directory is unavailable",
    hasPeer(afterRawList),
    JSON.stringify(afterRawList),
  );
  mock.setExactConversation(namedDm);
  await loadExact();
  mock.setExactConversation(rawDm);
  await loadExact();
  const afterRawExact = await snapshot();
  record(
    "fallback exact DM metadata preserves a known peer title and avatar without a directory entry",
    hasPeer(afterRawExact),
    JSON.stringify(afterRawExact),
  );

  mock.setExactConversation({ ...namedDm, title: "@Wally Ng" });
  await loadExact();
  const renamed = await snapshot();
  record(
    "new exact DM metadata still applies a genuine peer rename",
    hasPeer(renamed, "@Wally Ng"),
    JSON.stringify(renamed),
  );

  // Reuse IDs under a different account to make cross-identity name retention
  // visible; fresh metadata and directory cannot legitimately supply the name.
  mock.setExactConversation(rawDm);
  mock.setStatusIdentity({ workspaceId: "TOTHER", viewerId: "UOTHER" });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("slack:identity-changed")));
  await page.waitForFunction(() => {
    const state = window.__slackMessages.state;
    return state.identityKey === "TOTHER:UOTHER" && !state.identityChanging &&
      Object.values(state.viewsById).some((view) =>
        view.ref.conversationId === "DZEPHYR" && view.hasLoaded && !view.loading);
  }, { timeout: 10000 });
  const switched = await snapshot();
  record(
    "a different Slack account cannot inherit a previous account's retained DM title or avatar",
    switched.header === rawDm.title && switched.nav === rawDm.title &&
      switched.headerAvatar === null && switched.navAvatar === null,
    JSON.stringify(switched),
  );
}

// The server sends a raw user id as the author name (and "@member" for a mention)
// when it has not learned that profile yet. The shared directory usually knows
// the person already: names resolve at render time, heal when a directory
// arrives later, never cross an identity switch, and never touch browser storage.
// "Mute channels…": a channel that never produced a card can still take a level
// from the top-bar widget, through the same pointer-only portal menu. The picker's
// filter must survive the dropdown's constant re-renders, and no key typed in the
// picker or its menu may reach the page's key router underneath it.
async function probeWidgetChannelPicker(page, mock) {
  const modeWrites = () =>
    mock.requests.filter((request) => request.pathname === "/api/slack/notifications/mode");
  const directoryReads = () =>
    mock.requests.filter((request) =>
      request.pathname === "/api/slack/notifications/channel-directory").length;
  const refreshWidget = () =>
    page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
  const dropdownOpen = () =>
    page.evaluate(() => !document.querySelector("#slackDropdown")?.hidden);
  const waitMenu = () =>
    page.waitForFunction(() => {
      const menu = document.querySelector("#slackLevelMenu");
      return menu && !menu.hidden && menu.querySelectorAll(".slack-level-option").length === 4;
    }, { timeout: 3000 });
  const pickerState = () =>
    page.evaluate(() => {
      const dropdown = document.querySelector("#slackDropdown");
      const input = dropdown.querySelector(".slack-channel-picker-filter");
      const rows = [...dropdown.querySelectorAll(".slack-channel-picker-row")];
      return {
        open: !dropdown.hidden,
        picker: Boolean(dropdown.querySelector(".slack-channel-picker")),
        filter: input?.value ?? null,
        inputFocused: Boolean(input) && document.activeElement === input,
        focusedKey: document.activeElement?.dataset?.levelMenu || null,
        status: dropdown.querySelector(".slack-channel-picker-status")?.textContent || "",
        rows: rows.map((row) => ({
          id: row.dataset.levelId,
          name: row.querySelector(".slack-channel-picker-name")?.textContent,
          level: row.dataset.level,
          muted: row.classList.contains("is-muted"),
          label: row.querySelector(".slack-channel-picker-level")?.textContent,
        })),
        messagesOpen: window.__slackMessages.state.open,
        menuOpen: !document.querySelector("#slackLevelMenu")?.hidden,
      };
    });
  // Server order is alphabetical; "a-alpha-legacy" sorts before "alpha-quiet" but
  // only CONTAINS "alpha", so a prefix-first ranking is observable.
  const directory = [
    { id: "CPICKD", name: "a-alpha-legacy", isPrivate: false },
    { id: "CPICKA", name: "alpha-quiet", isPrivate: false },
    { id: "CPICKB", name: "beta-ops", isPrivate: true },
    { id: "CPICKC", name: "release-alpha", isPrivate: false },
  ];
  // Every keydown that bubbles to document is one the page's router would see.
  // Escape is exempt: it is meant to reach the dropdown closer.
  await page.evaluate(() => {
    window.__pickerKeyLeaks = [];
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") return;
      if (event.target?.closest?.(".slack-channel-picker, #slackLevelMenu")) {
        window.__pickerKeyLeaks.push(event.key);
      }
    });
  });
  const keyLeaks = () => page.evaluate(() => window.__pickerKeyLeaks.splice(0));
  // The dropdown repaints by innerHTML whenever a poll, a level write or a read
  // lands, so a handle puppeteer found a moment earlier can be detached before
  // it measures it ("Node is detached" / "not clickable"). Find and click the
  // element in one page task, so the click always reaches the live element.
  const clickInDropdown = (selector) => page.waitForFunction((target) => {
    const element = document.querySelector(target);
    if (!element) return false;
    element.click();
    return true;
  }, { timeout: 3000 }, selector);

  // A DM card keeps #slackToggle visible; DMs carry no level control.
  mock.setLegacyNotifications([{
    id: "DPICKER",
    name: "",
    direct: true,
    type: "dm",
    label: "Direct message",
    title: "Picker keep-alive DM",
    summary: "Keeps the widget toggle visible for the picker checks.",
    latestTs: "1710000501.000100",
    createdAt: new Date(1710000501 * 1000).toISOString(),
    url: "https://browser-probe.slack.com/archives/DPICKER",
    appUrl: "slack://channel?team=TBROWSER&id=DPICKER",
    ref: { conversationId: "DPICKER", threadTs: null, ts: "1710000501.000100" },
  }]);
  // First a failing directory read: the picker says so and offers a retry.
  mock.setChannelDirectory({ status: 502, error: "Unable to reach Slack." });
  await refreshWidget();
  if (await dropdownOpen()) await page.click("#slackToggle");
  const messagesOpenBefore = await page.evaluate(() => window.__slackMessages.state.open);
  await page.click("#slackToggle");
  await clickInDropdown('#slackDropdown [data-slack-action="mute-channels"]');
  await page.waitForSelector("#slackDropdown .slack-channel-picker-retry", { timeout: 3000 });
  const failed = await pickerState();
  record(
    "widget channel picker: a failed channel read is reported with a retry, not an empty list",
    failed.picker && failed.inputFocused && failed.rows.length === 0 &&
      failed.status.includes("Unable to reach Slack.") && directoryReads() >= 1,
    JSON.stringify(failed),
  );

  mock.setChannelDirectory({ channels: directory });
  await page.click("#slackDropdown .slack-channel-picker-retry");
  await page.waitForFunction(
    () => document.querySelectorAll("#slackDropdown .slack-channel-picker-row").length === 4,
    { timeout: 3000 },
  );
  const listed = await pickerState();
  record(
    "widget channel picker: lists every joined channel, cardless ones included, at its current level",
    listed.open && listed.picker && listed.status === "" &&
      JSON.stringify(listed.rows.map((row) => row.id)) ===
        JSON.stringify(["CPICKD", "CPICKA", "CPICKB", "CPICKC"]) &&
      listed.rows.every((row) => row.level === "all" && row.label.endsWith("All")),
    JSON.stringify(listed),
  );
  record(
    "widget channel picker: Retry, which repaints away its own button, leaves focus in the filter",
    listed.inputFocused,
    JSON.stringify({ inputFocused: listed.inputFocused, focusedKey: listed.focusedKey }),
  );

  // Type into the filter: letters stay in the input (Messages' `m` toggle and its
  // j/k/s/p shortcuts never fire), name-prefix matches rank first.
  await page.focus("#slackDropdown .slack-channel-picker-filter");
  await page.keyboard.type("alpham");
  await page.keyboard.press("Backspace");
  await page.waitForFunction(
    () => document.querySelectorAll("#slackDropdown .slack-channel-picker-row").length === 3,
    { timeout: 3000 },
  );
  const filtered = await pickerState();
  const typingLeaks = await keyLeaks();
  record(
    "widget channel picker: typing filters (prefix first) and never reaches the page's bare-key shortcuts",
    filtered.filter === "alpha" && filtered.inputFocused &&
      JSON.stringify(filtered.rows.map((row) => row.id)) ===
        JSON.stringify(["CPICKA", "CPICKD", "CPICKC"]) &&
      filtered.messagesOpen === messagesOpenBefore && typingLeaks.length === 0,
    JSON.stringify({ filtered, messagesOpenBefore, typingLeaks }),
  );

  // Polls rebuild the dropdown constantly; the half-typed filter keeps its text and focus.
  await refreshWidget();
  await refreshWidget();
  const afterPoll = await pickerState();
  record(
    "widget channel picker: a widget re-render keeps the filter text, its focus and the rows",
    afterPoll.picker && afterPoll.filter === "alpha" && afterPoll.inputFocused &&
      afterPoll.rows.length === 3,
    JSON.stringify(afterPoll),
  );

  // Enter in the filter opens the first match's menu; the keyboard cannot mute.
  const writesBeforeKeyboard = modeWrites().length;
  await page.keyboard.press("Enter");
  await waitMenu();
  await page.keyboard.press("ArrowUp"); // all -> wraps to muted
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await sleep(150);
  const keyboardMute = await pickerState();
  const menuLeaks = await keyLeaks();
  record(
    "widget channel picker: Enter opens the first match's menu, and keyboard activation of Muted writes nothing",
    keyboardMute.menuOpen && keyboardMute.open && keyboardMute.picker &&
      modeWrites().length === writesBeforeKeyboard &&
      (await page.evaluate(() => document.querySelector("#slackLevelMenu")?.dataset.conversationId)) === "CPICKA",
    JSON.stringify({ keyboardMute, writes: modeWrites().length - writesBeforeKeyboard }),
  );
  // The menu is a <body> portal, outside the picker's shield: it must keep its
  // own keys, or the workspace router's bare Enter (pop-out + preventDefault)
  // would swallow the option's activation.
  record(
    "widget channel picker: no key pressed in the filter or the portal menu reaches the page router",
    menuLeaks.length === 0,
    JSON.stringify(menuLeaks),
  );

  // A real pointer click mutes: one policy write, and the dropdown, the picker and
  // its filter all stay put so the next channel can be set straight away.
  mock.setChannelNotifyLevel("CPICKA", "alpha-quiet", "muted"); // server truth follows the write
  await page.click('#slackLevelMenu .slack-level-option[data-level="muted"]');
  await page.waitForFunction(
    () => document.querySelector('#slackDropdown [data-level-id="CPICKA"]')?.classList.contains("is-muted"),
    { timeout: 3000 },
  );
  await sleep(150);
  const muted = await pickerState();
  const muteWrites = modeWrites().slice(writesBeforeKeyboard);
  record(
    "widget channel picker: a pointer pick mutes a cardless channel with one write and keeps the picker open",
    muteWrites.length === 1 &&
      muteWrites[0].body?.id === "CPICKA" && muteWrites[0].body?.level === "muted" &&
      muteWrites[0].body?.name === "alpha-quiet" &&
      muted.open && muted.picker && muted.filter === "alpha" && !muted.menuOpen &&
      muted.rows.find((row) => row.id === "CPICKA")?.muted === true &&
      muted.rows.find((row) => row.id === "CPICKA")?.label.endsWith("Muted") &&
      muted.focusedKey === "pick:CPICKA" &&
      (await page.evaluate(() => window.__slackMessages.state.channelLevels.get("CPICKA")?.level)) === "muted",
    JSON.stringify({ muted, writes: muteWrites.map((write) => write.body) }),
  );

  // The keyboard reaches every level but Muted: from the focused row, Enter opens
  // the menu on the current level, ArrowUp moves to "Mentions", Enter picks it.
  const writesBeforeKeyboardPick = modeWrites().length;
  mock.setChannelNotifyLevel("CPICKA", "alpha-quiet", "mentions");
  await page.keyboard.press("Enter");
  await waitMenu();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.querySelector('#slackDropdown [data-level-id="CPICKA"]')?.dataset.level === "mentions",
    { timeout: 3000 },
  );
  const keyboardPick = await pickerState();
  const keyboardPickWrites = modeWrites().slice(writesBeforeKeyboardPick);
  const keyboardPickLeaks = await keyLeaks();
  record(
    "widget channel picker: a non-muted level is keyboard-pickable and focus returns to its row",
    keyboardPickWrites.length === 1 && keyboardPickWrites[0].body?.level === "mentions" &&
      keyboardPick.open && keyboardPick.picker && !keyboardPick.menuOpen &&
      keyboardPick.focusedKey === "pick:CPICKA" &&
      keyboardPick.rows.find((row) => row.id === "CPICKA")?.label.endsWith("Mentions") &&
      keyboardPickLeaks.length === 0,
    JSON.stringify({ keyboardPick, writes: keyboardPickWrites.map((write) => write.body), keyboardPickLeaks }),
  );

  // Escape clears a non-empty filter first, then closes the dropdown — one layer each.
  await page.focus("#slackDropdown .slack-channel-picker-filter");
  await page.keyboard.press("Escape");
  const cleared = await pickerState();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector("#slackDropdown")?.hidden, { timeout: 3000 });
  record(
    "widget channel picker: Escape clears the filter, then a second Escape closes the dropdown",
    cleared.open && cleared.picker && cleared.filter === "" && cleared.rows.length === 4 &&
      (await page.evaluate(() => window.__slackMessages.state.open)) === messagesOpenBefore,
    JSON.stringify(cleared),
  );

  // Reopening starts on the notifications view; the back button returns there too.
  await page.click("#slackToggle");
  await clickInDropdown('#slackDropdown [data-slack-action="mute-channels"]');
  await page.waitForSelector('#slackDropdown [data-level-menu="pick:CPICKA"]', { timeout: 3000 });
  // Restore: a non-destructive level is keyboard-reachable from the row.
  await page.click('#slackDropdown [data-level-menu="pick:CPICKA"]');
  await waitMenu();
  mock.setChannelNotifyLevel("CPICKA", "alpha-quiet", "all");
  await page.click('#slackLevelMenu .slack-level-option[data-level="all"]');
  await page.waitForFunction(
    () => document.querySelector('#slackDropdown [data-level-id="CPICKA"]')?.dataset.level === "all",
    { timeout: 3000 },
  );
  await page.click('#slackDropdown [data-slack-action="picker-back"]');
  await page.waitForSelector('#slackDropdown [data-slack-action="mute-channels"]', { timeout: 3000 });
  const back = await page.evaluate(() => ({
    picker: Boolean(document.querySelector("#slackDropdown .slack-channel-picker")),
    focused: document.activeElement?.dataset?.slackAction || null,
    level: window.__slackMessages.state.channelLevels.get("CPICKA")?.level || "all",
  }));
  record(
    "widget channel picker: restoring a level works from the picker, and Back returns to the notifications view",
    !back.picker && back.focused === "mute-channels" && back.level === "all" &&
      modeWrites().at(-1)?.body?.id === "CPICKA" && modeWrites().at(-1)?.body?.level === "all",
    JSON.stringify(back),
  );
  await page.click("#slackToggle");
  await page.waitForFunction(() => document.querySelector("#slackDropdown")?.hidden, { timeout: 3000 });
  mock.setLegacyNotifications([]);
  await refreshWidget();
}

async function probeKnownAuthorNames(page, mock) {
  const nina = {
    id: "UNAMENINA", name: "nina.h", displayName: "", realName: "Nina Hart",
    avatarUrl: "https://avatars.slack-edge.test/nina-72.png", isBot: false,
  };
  const omar = {
    id: "UNAMEOMAR", name: "omar.k", displayName: "Omar", realName: "Omar Khan",
    avatarUrl: null, isBot: false,
  };
  const memberMessage = (conversationId, offset, user) => {
    const displayText = "Ping @member about names";
    return message(conversationId, offset, {
      author: { id: user.id, name: user.id, avatarUrl: null, isBot: false },
      text: `Ping <@${user.id}> about names`,
      displayText,
      displayMentions: [{ start: 5, end: 12, kind: "user", id: user.id }],
    });
  };
  for (const [id, title] of [["CNAMESA", "names-first-paint"], ["CNAMESB", "names-delayed"]]) {
    mock.setExactConversation({ id, type: "public_channel", title, name: title, topic: "Names", unreadCount: 0 });
  }
  mock.histories.CNAMESA = [memberMessage("CNAMESA", 600, nina)];
  mock.histories.CNAMESB = [memberMessage("CNAMESB", 601, omar)];
  const directoryReads = () => mock.requests.filter((request) =>
    request.pathname === "/api/slack/messages/directory").length;
  const historyReads = (conversationId) => mock.requests.filter((request) =>
    request.pathname === `/api/slack/messages/conversations/${conversationId}/history`).length;
  const waitLoaded = (conversationId) => page.waitForFunction((id) => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) =>
      item.ref.conversationId === id && !item.ref.threadTs);
    return Boolean(view?.hasLoaded && !view.loading && !view.openingRefreshPending &&
      view.timelineEl.querySelector(".slack-message-row"));
  }, { timeout: 10000 }, conversationId);
  const rowNames = (conversationId) => page.evaluate((id) => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) =>
      item.ref.conversationId === id && !item.ref.threadTs);
    const row = view?.timelineEl.querySelector(".slack-message-row");
    return {
      author: row?.querySelector(".slack-message-author")?.textContent ?? null,
      avatar: row?.querySelector(".slack-message-avatar img")?.getAttribute("src") ?? null,
      mention: row?.querySelector(".slack-message-mention")?.textContent ?? null,
      text: row?.querySelector(".slack-message-text")?.textContent ?? null,
      payloadName: view?.messages?.[0]?.author?.name ?? null,
      payloadText: view?.messages?.[0]?.displayText ?? null,
    };
  }, conversationId);

  // First paint: the directory is already loaded, so the row never shows the id.
  mock.setDirectoryUsers([nina]);
  await page.evaluate(() => window.__slackMessages.refreshDirectory());
  await page.evaluate(() => {
    window.__knownNamePaints = [];
    window.__knownNameObserver = new MutationObserver(() => {
      for (const element of document.querySelectorAll(
        '.slack-message-row[data-message-id^="CNAMESA:"] .slack-message-author',
      )) {
        window.__knownNamePaints.push(element.textContent);
      }
    });
    window.__knownNameObserver.observe(document.body, { childList: true, subtree: true });
  });
  const directoryReadsBeforeFirstPaint = directoryReads();
  await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CNAMESA" }));
  await waitLoaded("CNAMESA");
  const firstPaint = await rowNames("CNAMESA");
  const paints = await page.evaluate(() => {
    window.__knownNameObserver.disconnect();
    return window.__knownNamePaints;
  });
  record(
    "a raw-id history author renders the loaded directory's name and avatar on first paint",
    firstPaint.author === "Nina Hart" && firstPaint.avatar === nina.avatarUrl &&
      firstPaint.payloadName === nina.id && paints.length > 0 &&
      paints.every((value) => value === "Nina Hart") &&
      directoryReads() === directoryReadsBeforeFirstPaint,
    JSON.stringify({ ...firstPaint, paints }),
  );
  record(
    "a server @member mention placeholder renders the directory label without rewriting the payload",
    firstPaint.mention === "@Nina Hart" && firstPaint.text === "Ping @Nina Hart about names" &&
      firstPaint.payloadText === "Ping @member about names",
    JSON.stringify(firstPaint),
  );

  // Delayed directory: a row painted with the raw id heals in place when the
  // directory arrives, with no further history read.
  mock.setDirectoryUsers([nina, omar]);
  const delayedGate = mock.createMetadataGate("directory");
  await page.evaluate(() => {
    window.__knownNameDirectoryRefresh = window.__slackMessages.refreshDirectory();
  });
  await withTimeout(delayedGate.seen, 5000, "delayed author-name directory");
  await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CNAMESB" }));
  await waitLoaded("CNAMESB");
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const unhealed = await rowNames("CNAMESB");
  const historyReadsBeforeHeal = historyReads("CNAMESB");
  delayedGate.release();
  const refreshAdopted = await page.evaluate(() => window.__knownNameDirectoryRefresh);
  const healed = await rowNames("CNAMESB");
  record(
    "a delayed directory heals a painted raw-id author and @member mention without another history read",
    refreshAdopted === true && unhealed.author === omar.id && unhealed.mention === "@member" &&
      healed.author === "Omar" && healed.mention === "@Omar" && healed.payloadName === omar.id &&
      historyReads("CNAMESB") === historyReadsBeforeHeal,
    JSON.stringify({ unhealed, healed, historyReadsBeforeHeal, historyReads: historyReads("CNAMESB") }),
  );
  const stored = await page.evaluate(() => {
    const values = [];
    for (const storage of [localStorage, sessionStorage]) {
      for (let index = 0; index < storage.length; index += 1) {
        values.push(storage.getItem(storage.key(index)) || "");
      }
    }
    return values.join("\n");
  });
  record(
    "learned Slack names are never written to browser storage",
    !stored.includes("Nina Hart") && !stored.includes("Omar"),
  );

  // A different account starts from its own (here empty) directory: the names
  // the previous account knew for the same ids do not carry over.
  mock.setDirectoryUsers([]);
  mock.setStatusIdentity({ workspaceId: "TNAMES", viewerId: "UNAMESVIEWER" });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("slack:identity-changed")));
  await page.waitForFunction(() => {
    const state = window.__slackMessages.state;
    return state.identityKey === "TNAMES:UNAMESVIEWER" && !state.identityChanging;
  }, { timeout: 10000 });
  await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CNAMESB" }));
  await waitLoaded("CNAMESB");
  const switched = await rowNames("CNAMESB");
  record(
    "a different Slack account does not inherit the previous account's directory names",
    switched.author === omar.id && switched.mention === "@member" &&
      await page.evaluate(() => !window.__slackMessages.state.directory.users
        .some((user) => user.id === "UNAMEOMAR" || user.id === "UNAMENINA")),
    JSON.stringify(switched),
  );

  // The widget can start the shared directory load while Messages has no
  // identity yet; Messages then learns its first identity and joins that load.
  // It must adopt the result instead of fencing it out and fetching again.
  await page.evaluate(() => window.__slackMessages.close());
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("slack:identity-changed")));
  mock.setDirectoryUsers([omar]);
  const widgetGate = mock.createMetadataGate("directory");
  const identityAtWidgetLoad = await page.evaluate(async () => {
    const { loadSlackDirectory } = await import("/plugins/slack/client/legacy/slack-directory.js");
    const identity = window.__slackMessages.state.identityKey;
    window.__widgetDirectoryLoad = loadSlackDirectory();
    return identity;
  });
  await withTimeout(widgetGate.seen, 5000, "widget-started directory load");
  const directoryReadsAtWidgetLoad = directoryReads();
  await page.evaluate(() => {
    void window.__slackMessages.openAt({ conversationId: "CNAMESB" });
  });
  await page.waitForFunction(() =>
    window.__slackMessages.state.identityKey === "TNAMES:UNAMESVIEWER", { timeout: 10000 });
  await waitLoaded("CNAMESB");
  const beforeWidgetDirectory = await rowNames("CNAMESB");
  widgetGate.release();
  const widgetAdopted = await page.evaluate(() => window.__widgetDirectoryLoad);
  await page.waitForFunction(() => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) => item.ref.conversationId === "CNAMESB");
    return view?.timelineEl.querySelector(".slack-message-author")?.textContent === "Omar";
  }, { timeout: 5000 }).catch(() => {});
  await sleep(400);
  const afterWidgetDirectory = await rowNames("CNAMESB");
  record(
    "a widget-started directory load is adopted by Messages once it learns its first identity",
    identityAtWidgetLoad === null && widgetAdopted === true &&
      beforeWidgetDirectory.author === omar.id && afterWidgetDirectory.author === "Omar" &&
      directoryReads() === directoryReadsAtWidgetLoad,
    JSON.stringify({
      identityAtWidgetLoad, widgetAdopted, before: beforeWidgetDirectory.author,
      after: afterWidgetDirectory.author, directoryReadsAtWidgetLoad, directoryReads: directoryReads(),
    }),
  );
  // The widget's poll re-adopts the SAME cached directory object every minute;
  // that must not repaint (and so rebuild) the open timelines.
  const sameDirectoryRepaint = await page.evaluate(async () => {
    const { loadSlackDirectory } = await import("/plugins/slack/client/legacy/slack-directory.js");
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) => item.ref.conversationId === "CNAMESB");
    const row = view?.timelineEl.querySelector(".slack-message-row");
    const directory = state.directory;
    const adopted = await loadSlackDirectory();
    return {
      adopted,
      sameDirectory: state.directory === directory,
      sameRow: Boolean(row) && view.timelineEl.querySelector(".slack-message-row") === row,
    };
  });
  record(
    "re-adopting the same cached directory does not repaint open timelines",
    sameDirectoryRepaint.adopted === true && sameDirectoryRepaint.sameDirectory &&
      sameDirectoryRepaint.sameRow,
    JSON.stringify(sameDirectoryRepaint),
  );

  // Someone the browser's users.list snapshot never holds (a Slack Connect
  // guest, a member past its cap): the server's known label names the "@member"
  // placeholder and the reactor in the tooltip. The directory still wins where
  // it knows the person, and a reactor nobody knows keeps the id.
  mock.setExactConversation({
    id: "CNAMESC", type: "public_channel", title: "names-guest", name: "names-guest",
    topic: "Names", unreadCount: 0,
  });
  mock.histories.CNAMESC = [message("CNAMESC", 602, {
    author: { id: "UNAMEGUEST", name: "Guest Person", avatarUrl: null, isBot: false },
    text: "Ping <@UNAMEGUEST> about guests",
    displayText: "Ping @member about guests",
    displayMentions: [{ start: 5, end: 12, kind: "user", id: "UNAMEGUEST", label: "Guest Person" }],
    reactions: [{
      name: "eyes", display: "👀", count: 3, mine: false,
      userIds: ["UNAMEGUEST", "UNAMEOMAR", "UNAMEUNKNOWN"],
      userLabels: { UNAMEGUEST: "Guest Person", UNAMEOMAR: "Server Omar" },
    }],
  })];
  await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CNAMESC" }));
  await waitLoaded("CNAMESC");
  const guest = await page.evaluate(() => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) =>
      item.ref.conversationId === "CNAMESC" && !item.ref.threadTs);
    const row = view?.timelineEl.querySelector(".slack-message-row");
    return {
      directoryKnowsGuest: state.directory.users.some((user) => user.id === "UNAMEGUEST"),
      mention: row?.querySelector(".slack-message-mention")?.textContent ?? null,
      payloadText: view?.messages?.[0]?.displayText ?? null,
      details: row?.querySelector('.slack-message-reaction[data-reaction-name="eyes"]')
        ?.dataset.reactionDetails ?? null,
    };
  });
  record(
    "server labels name a directory-less mention placeholder and reactor; the directory still wins",
    guest.directoryKnowsGuest === false && guest.mention === "@Guest Person" &&
      guest.payloadText === "Ping @member about guests" &&
      guest.details === "Guest Person, Omar, and UNAMEUNKNOWN reacted with :eyes:",
    JSON.stringify(guest),
  );
}

// Slack's app marks: a "Sent using <app>" footer under a person's message an
// agent sent for them, APP beside an app's own name in the meta row. The app
// name comes from the server (Slack's bot_profile) or, for the connectors that
// send only app_id, from the directory's bot user for that app, and heals in
// place when the directory arrives, like author names do.
async function probeAppMarks(page, mock) {
  const ada = {
    id: "UAPPADA", name: "ada", displayName: "Ada", realName: "Ada Lovelace", avatarUrl: null, isBot: false,
  };
  const claudeBot = {
    id: "UAPPCLAUDE", name: "claude", displayName: "Claude", realName: "Claude", avatarUrl: null,
    isBot: true, appId: "A0APPCLAUDE",
  };
  const person = { id: ada.id, name: "Ada Lovelace", avatarUrl: null, isBot: false, isApp: false };
  const rows = {
    connector: message("CAPPMARKS", 700, { author: person, sentVia: { appId: "A0APPCLAUDE", name: null } }),
    named: message("CAPPMARKS", 701, { author: person, sentVia: { appId: "A0APPCURSOR", name: "Cursor" } }),
    unknown: message("CAPPMARKS", 702, { author: person, sentVia: { appId: "A0APPUNKNOWN", name: null } }),
    app: message("CAPPMARKS", 703, {
      author: { id: "UAPPONCALL", name: "Oncall Bot", avatarUrl: null, isBot: true, isApp: true }, sentVia: null,
    }),
    // An app's bot user whose post the server could not tell apart (app_id
    // only): the directory knows it is that app's bot, so it reads as the app.
    botUser: message("CAPPMARKS", 704, {
      author: { id: claudeBot.id, name: "Claude", avatarUrl: null, isBot: false, isApp: false },
      sentVia: { appId: "A0APPCLAUDE", name: null },
    }),
    plain: message("CAPPMARKS", 705, { author: person, sentVia: null }),
    // An older server: no sentVia/isApp, and the legacy isBot (any bot_id) on
    // a person's own app-posted message must not turn into an APP badge.
    legacy: message("CAPPMARKS", 706, { author: { ...person, isBot: true, isApp: undefined } }),
    // A file an agent uploaded for a person: the server shed Slack's stored
    // "Sent using" line, its only text, so the footer follows the file.
    upload: message("CAPPMARKS", 707, {
      author: person,
      sentVia: { appId: "A0APPCURSOR", name: "Cursor" },
      text: "",
      subtype: "file_share",
      files: [{
        id: "FAPPMARKS", name: "chart.pdf", title: "chart.pdf", mimeType: "application/pdf", filetype: "pdf",
        prettyType: "PDF", sizeBytes: 1, mode: "hosted", isExternal: false, isImage: false, width: null,
        height: null, altText: null, previewText: null, previewTextTruncated: false,
        permalink: "https://browser-probe.slack.com/files/UAPPADA/FAPPMARKS/chart.pdf", previewAvailable: false,
      }],
    }),
    // The name Slack's stored line stated (statedName) is the last resort: it
    // names the app until the directory's bot user for that app id arrives.
    stated: message("CAPPMARKS", 708, {
      author: person, sentVia: { appId: "A0APPCLAUDE", name: null, statedName: "Claude (stated)" },
    }),
    // A thread root: the label belongs to the message, so it sits above the
    // replies summary, never under it.
    replied: message("CAPPMARKS", 709, {
      author: person, sentVia: { appId: "A0APPCURSOR", name: "Cursor" },
      isThreadRoot: true, replyCount: 2, replyUsersCount: 1, latestReplyTs: "1710000709.000200",
    }),
  };
  mock.setExactConversation({
    id: "CAPPMARKS", type: "public_channel", title: "app-marks", name: "app-marks", topic: "Apps", unreadCount: 0,
  });
  mock.histories.CAPPMARKS = Object.values(rows);
  const historyReads = () => mock.requests.filter((request) =>
    request.pathname === "/api/slack/messages/conversations/CAPPMARKS/history").length;
  const readMarks = () => page.evaluate((ids) => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) =>
      item.ref.conversationId === "CAPPMARKS" && !item.ref.threadTs);
    return Object.fromEntries(Object.entries(ids).map(([key, id]) => {
      const row = view?.timelineEl.querySelector(`.slack-message-row[data-message-id="${id}"]`);
      const meta = row?.querySelector(".slack-message-meta");
      const body = row?.querySelector(".slack-message-body");
      const via = row?.querySelector(".slack-message-sent-via");
      const badge = meta?.querySelector(".slack-message-app-badge");
      return [key, {
        found: Boolean(row),
        via: via?.textContent ?? null,
        viaApp: via?.querySelector(".slack-message-sent-via-app")?.textContent ?? null,
        viaTitle: via?.title ?? null,
        viaInBody: Boolean(via && via.parentElement === body),
        badge: badge?.textContent ?? null,
        bodyText: row?.querySelector(".slack-message-text")?.textContent ?? null,
        // Any body element but the footer that says "Sent using".
        bodyLeak: [...(body?.children || [])].some((child) => child !== via && /Sent using/.test(child.textContent)),
        order: [...(meta?.children || [])].map((child) => child.className || child.tagName.toLowerCase()),
        bodyOrder: [...(body?.children || [])].map((child) => child.className.split(" ")[0]),
      }];
    }));
  }, Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.id])));

  // First paint before the directory knows Claude's bot user.
  mock.setDirectoryUsers([ada]);
  await page.evaluate(() => window.__slackMessages.refreshDirectory());
  await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CAPPMARKS" }));
  await page.waitForFunction(() => {
    const state = window.__slackMessages.state;
    const view = Object.values(state.viewsById).find((item) =>
      item.ref.conversationId === "CAPPMARKS" && !item.ref.threadTs);
    return Boolean(view?.hasLoaded && !view.loading && !view.openingRefreshPending &&
      view.timelineEl.querySelectorAll(".slack-message-row").length >= 10);
  }, { timeout: 10000 });
  const cold = await readMarks();
  record(
    "a person's agent-sent message ends in a \"Sent using <app>\" footer, below the text and above the actions, not in the meta row",
    cold.named.via === "Sent using Cursor" && cold.named.viaApp === "Cursor" && cold.named.viaTitle === "" &&
      cold.named.viaInBody && cold.named.badge === null &&
      cold.named.order.join(",") === "slack-message-author,time" &&
      cold.named.bodyOrder.join(",") ===
        "slack-message-meta,slack-message-text,slack-message-sent-via,slack-message-actions",
    JSON.stringify(cold.named),
  );
  record(
    "the footer says it once: no other part of an agent-sent row reads \"Sent using\"",
    cold.named.bodyText === rows.named.displayText && !cold.named.bodyLeak && !cold.connector.bodyLeak,
    JSON.stringify({ named: cold.named, connector: cold.connector }),
  );
  // The server's stripping is pinned by probe-slack-message-service; this pins
  // how the browser draws what it sends for an agent's file upload.
  record(
    "an agent's file upload (empty text from the server) draws only the file, then its footer",
    cold.upload.via === "Sent using Cursor" && cold.upload.viaInBody && cold.upload.bodyText === "" &&
      !cold.upload.bodyLeak &&
      cold.upload.bodyOrder.join(",") ===
        "slack-message-meta,slack-message-text,slack-message-files,slack-message-sent-via,slack-message-actions",
    JSON.stringify(cold.upload),
  );
  record(
    "a thread root's footer sits above its replies summary",
    cold.replied.via === "Sent using Cursor" &&
      cold.replied.bodyOrder.join(",") ===
        "slack-message-meta,slack-message-text,slack-message-sent-via,slack-message-thread-summary,slack-message-actions",
    JSON.stringify(cold.replied),
  );
  record(
    "the name the stored line stated names an app nothing else can",
    cold.stated.via === "Sent using Claude (stated)" && cold.stated.viaTitle === "",
    JSON.stringify(cold.stated),
  );
  record(
    "an app the directory cannot name still reads as an app, its id in the tooltip",
    cold.connector.via === "Sent using an app" && cold.unknown.via === "Sent using an app" &&
      cold.unknown.viaTitle === "Sent using an app (A0APPUNKNOWN)",
    JSON.stringify({ connector: cold.connector, unknown: cold.unknown }),
  );
  record(
    "an app posting as itself shows APP and no footer; plain and older-server rows show neither",
    cold.app.badge === "APP" && cold.app.via === null &&
      cold.app.order.join(",") === "slack-message-author,slack-message-app-badge,time" &&
      cold.plain.found && cold.plain.badge === null && cold.plain.via === null &&
      cold.legacy.found && cold.legacy.badge === null && cold.legacy.via === null,
    JSON.stringify({ app: cold.app, plain: cold.plain, legacy: cold.legacy }),
  );

  // The directory learns Claude's bot user: the connector chip names it and the
  // bot user's own row turns into APP, with no further history read. It also
  // learns a differently-labeled bot user for Cursor, which must not override
  // the name Slack itself sent.
  const cursorBot = {
    id: "UAPPCURSOR", name: "cursor", displayName: "Cursor Directory", realName: "Cursor Directory",
    avatarUrl: null, isBot: true, appId: "A0APPCURSOR",
  };
  const readsBeforeHeal = historyReads();
  mock.setDirectoryUsers([ada, claudeBot, cursorBot]);
  const adopted = await page.evaluate(() => window.__slackMessages.refreshDirectory());
  await page.waitForFunction((id) => {
    const row = document.querySelector(`.slack-message-row[data-message-id="${id}"]`);
    return row?.querySelector(".slack-message-sent-via")?.textContent === "Sent using Claude";
  }, { timeout: 5000 }, rows.connector.id).catch(() => {});
  const healed = await readMarks();
  record(
    "the directory's bot user names a connector's app id in place, without another history read",
    adopted === true && healed.connector.via === "Sent using Claude" &&
      healed.connector.viaTitle === "" && historyReads() === readsBeforeHeal,
    JSON.stringify({ adopted, connector: healed.connector, readsBeforeHeal, reads: historyReads() }),
  );
  record(
    "a directory bot user's own message is the app (APP), not a person via it",
    healed.botUser.badge === "APP" && healed.botUser.via === null,
    JSON.stringify(healed.botUser),
  );
  record(
    "Slack's own app name wins over the directory's label for that app",
    healed.named.via === "Sent using Cursor",
    JSON.stringify(healed.named),
  );
  record(
    "the directory's bot user for the app id outranks the name the stored line stated",
    healed.stated.via === "Sent using Claude",
    JSON.stringify(healed.stated),
  );
  const footerLayout = await page.evaluate((id) => {
    const row = document.querySelector(`.slack-message-row[data-message-id="${id}"]`);
    const rect = (selector) => {
      const box = row?.querySelector(selector)?.getBoundingClientRect();
      return box ? { top: box.top, bottom: box.bottom, left: box.left, height: box.height } : null;
    };
    const footer = row?.querySelector(".slack-message-sent-via");
    const text = row?.querySelector(".slack-message-text");
    const style = (node) => (node ? getComputedStyle(node) : null);
    return {
      footer: rect(".slack-message-sent-via"),
      text: rect(".slack-message-text"),
      actions: rect(".slack-message-actions"),
      footerFont: style(footer)?.fontFamily ?? null,
      textFont: style(text)?.fontFamily ?? null,
      footerSize: parseFloat(style(footer)?.fontSize ?? "NaN"),
      textSize: parseFloat(style(text)?.fontSize ?? "NaN"),
      lineHeight: parseFloat(style(footer)?.lineHeight ?? "NaN"),
    };
  }, rows.named.id);
  record(
    "the footer is one small line in the UI font, under the text and over the actions",
    Boolean(footerLayout.footer && footerLayout.text && footerLayout.actions &&
      footerLayout.footer.top >= footerLayout.text.bottom - 0.5 &&
      footerLayout.footer.bottom <= footerLayout.actions.top + 0.5 &&
      footerLayout.footer.left === footerLayout.text.left &&
      footerLayout.footer.height <= footerLayout.lineHeight + 1 &&
      footerLayout.footerSize < footerLayout.textSize &&
      footerLayout.footerFont !== footerLayout.textFont),
    JSON.stringify(footerLayout),
  );
  // Opt-in visual check (the probe's own screenshot is a different state).
  if (process.env.SLACK_APP_MARKS_SHOT) {
    const windowElement = await page.evaluateHandle(() => {
      const state = window.__slackMessages.state;
      return Object.values(state.viewsById).find((item) =>
        item.ref.conversationId === "CAPPMARKS" && !item.ref.threadTs)?.element || null;
    });
    await windowElement.asElement()?.screenshot({ path: process.env.SLACK_APP_MARKS_SHOT });
  }
}

async function probeServiceNavigation(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  const now = Date.now();
  const resetsAt = new Date(now + 86400000).toISOString();
  mock.setWakesEnabled(false);
  try {
    await page.setViewport({ width: 1440, height: 1000 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      const respond = (payload) => request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(payload) }).catch(() => {});
      if (url.origin === baseUrl && url.pathname === "/api/usage") {
        void respond({ codex: { fiveHour: { pct: 4, resetsAt }, weekly: { pct: 19, resetsAt }, credits: { used: 13200.5, limit: 40000, pct: 33 } },
          claude: { fiveHour: { pct: 7, resetsAt }, weekly: { pct: 41, resetsAt }, credits: { used: 1234.5, limit: 5000, pct: 25, currency: "USD" }, cost: { total: 2000, workspace: 100 } },
          cursor: { included: { used: 300, limit: 1250, pct: 24, currency: "USD" }, extra: { used: 30, limit: 1000, pct: 3, currency: "USD" }, cap: { used: 600, limit: 1000, pct: 60, currency: "USD" } } });
      } else if (url.origin === baseUrl && url.pathname === "/api/linear/notifications") {
        void respond({ configured: true, notifications: [{ id: "navigation-linear", title: "Ticket updated", identifier: "ENG-123" }] });
      } else if (url.origin === baseUrl && url.pathname === "/api/gmail/notifications") {
        void respond({ configured: true, notifications: [{ id: "navigation-mail", title: "Engineering weekly notes and action items" }] });
      } else if (url.origin === baseUrl && url.pathname === "/api/gcal/events") {
        void respond({ configured: true, date: new Date(now).toISOString().slice(0, 10), events: [{ id: "navigation-calendar", summary: "Planning session", title: "Planning session",
          start: new Date(now + 3600000).toISOString(), end: new Date(now + 7200000).toISOString(), myStatus: "accepted" }] });
      } else if (url.origin === baseUrl && url.pathname === "/api/slack/search/status") {
        void respond({ ok: true, configured: true, identityKey: "TBROWSER:UBROWSER", teamName: "Browser Probe", searchable: true,
          semanticEnabled: true, coverage: "Public channels", channelTypes: ["public_channel"], capabilitiesKnown: true,
          codex: { configured: true, authenticated: true } });
      } else if (url.origin === baseUrl && url.pathname === "/api/slack/search/history") {
        void respond({ ok: true, identityKey: "TBROWSER:UBROWSER", entries: [] });
      } else if (url.origin === baseUrl && (url.pathname.startsWith("/api/slack/messages/") ||
          (url.pathname.startsWith("/api/slack/notifications") && url.pathname !== "/api/slack/notifications/stream"))) {
        mock.respond(request).catch((error) => { pageErrors.push(`service-navigation mock failed: ${error.message}`); request.abort().catch(() => {}); });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__slackMessages));
    await page.click("#slackServiceToggle");
    await page.waitForFunction(() => window.__slackMessages.state.open && Object.values(window.__slackMessages.state.viewsById).some((view) => view.hasLoaded && !view.loading));
    await page.evaluate(() => {
      window.__slackMessages.insertPeer({ conversationId: "C2" });
      window.__slackMessages.insertPeer({ conversationId: "C3" });
    });
    await page.waitForFunction(() => {
      const views = Object.values(window.__slackMessages.state.viewsById);
      return views.length === 3 && views.every((view) => view.hasLoaded && !view.loading);
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "Keep this unsent message through navigation";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const snapshot = () => page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const state = window.__slackMessages.state;
      const rect = (node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height];
      };
      return {
        masterId: state.windows.masterId,
        peerIds: state.windows.orderedPeerIds,
        navigation: state.navigation,
        windows: Object.values(state.viewsById).map((view) => ({ id: view.id, ref: view.ref, rect: rect(view.element), draft: view.draft, input: view.composerEl.value })),
        boxes: [...document.querySelectorAll(".slack-messages-nav-box")].map((node) => ({ box: node.dataset.messageBox, rect: rect(node) })),
      };
    });
    const before = await snapshot();
    await page.click("#slackMessagesToggle");
    record("clicking the selected Messages tab keeps its windows open", await page.$eval("#slackMessagesView", (view) => !view.hidden));
    await page.focus("#slackMessagesToggle");
    await page.keyboard.press("Tab");
    record("Tab moves naturally between the local Slack buttons", await page.evaluate(() => document.activeElement === document.querySelector("#slackSearchToggle")));
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#slackSearchView")?.hidden === false && !document.querySelector("#slackSearchSubmit")?.disabled);
    record("Enter activates the focused Ask Slack tab", true);
    await page.click("#slackSearchToggle");
    record("clicking the selected Ask Slack tab keeps it open", await page.$eval("#slackSearchView", (view) => !view.hidden));
    for (const service of ["slack", "linear"]) {
      const selector = `#${service}Dnd`;
      await page.waitForFunction((id) => document.querySelector(id)?.getAttribute("aria-disabled") === "false", {}, selector);
      const original = await page.$eval(selector, (button) => button.getAttribute("aria-pressed"));
      await page.click(selector);
      await page.waitForFunction((id, before) => {
        const button = document.querySelector(id);
        return button?.getAttribute("aria-disabled") === "false" && button.getAttribute("aria-pressed") !== before;
      }, {}, selector, original);
      record(`${service} mute stays on the global bar without leaving Ask Slack`, await page.$eval("#slackSearchView", (view) => !view.hidden));
      await page.click(selector);
      await page.waitForFunction((id, before) => document.querySelector(id)?.getAttribute("aria-disabled") === "false" &&
        document.querySelector(id)?.getAttribute("aria-pressed") === before, {}, selector, original);
    }
    await page.click("#slackUpdatesToggle");
    await page.waitForFunction(() => document.querySelector("#slackDropdown")?.hidden === false);
    record("Slack Updates remain available with no notifications while Ask Slack stays open", await page.evaluate(() =>
      document.querySelector("#slackSearchView")?.hidden === false &&
      document.querySelector("#slackDropdown")?.getClientRects().length > 0 &&
      !document.querySelector("#slackWidget")?.closest("[inert]")));
    await page.click("#slackUpdatesToggle");
    await page.click("#linearServiceToggle");
    await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden === false);
    record("Linear global entry first opens its Inbox", true);
    await page.click("#slackServiceToggle");
    await page.waitForFunction(() => document.querySelector("#slackSearchView")?.hidden === false);
    record("Slack global entry restores its last child view", true);
    await page.focus("#slackMessagesToggle");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__slackMessages.state.open && !document.querySelector("#slackMessagesView")?.inert &&
      Object.values(window.__slackMessages.state.viewsById).every((view) => view.hasLoaded && !view.loading));
    const after = await snapshot();
    record("service navigation preserves the exact Slack window geometry, sidebar selection, and draft", JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));
    await page.screenshot({ path: "/tmp/report-viewer-unified-slack.png" });
    await page.waitForFunction(() => document.querySelector("#usageBar")?.children.length === 3 &&
      document.querySelector("#gmailCount")?.textContent === "1" && document.querySelector("#gcalNext")?.textContent.includes("Planning session"));
    for (const width of [1440, 1100, 960]) {
      await page.setViewport({ width, height: 1000 });
      const header = await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const navigation = document.querySelector("#serviceNavigation").getBoundingClientRect();
        const toolbar = document.querySelector(".top-bar-right").getBoundingClientRect();
        return {
          navigationRight: navigation.right,
          toolbarLeft: toolbar.left,
          widgetsContained: ["slack", "linear"].every((service) => {
            const widget = document.getElementById(`${service}Widget`).getBoundingClientRect();
            const toggle = document.getElementById(`${service}Toggle`).getBoundingClientRect();
            const mute = document.getElementById(`${service}Dnd`).getBoundingClientRect();
            return (!toggle.width || toggle.right <= mute.left) && mute.right <= widget.right &&
              [...document.getElementById(`${service}Toggle`).children].every((child) => {
                const rect = child.getBoundingClientRect();
                return !rect.width || rect.right <= toggle.right;
              });
          }),
          controls: ["slackMessagesToggle", "slackSearchToggle", "slackUpdatesToggle", "slackServiceToggle", "linearServiceToggle", "slackDnd", "linearDnd", "linearCount", "linearLatest", "linearClear"].map((id) => {
            const button = document.getElementById(id);
            const rect = button.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return { id, reachable: rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && button.contains(hit) };
          }),
        };
      });
      record(`service header remains reachable with populated widgets at ${width}px`, header.navigationRight <= header.toolbarLeft + 1 && header.widgetsContained && header.controls.every((control) => control.reachable), JSON.stringify(header));
    }
    await page.setViewport({ width: 1440, height: 1000 });
    await page.click("#serviceBack");
    record("Back returns from Slack to the workspace", await page.evaluate(() => document.querySelector("#slackMessagesView")?.hidden && !document.querySelector("#tabs")?.hidden));
  } catch (error) {
    record("unified service navigation", false, error.message);
  } finally {
    await context.close();
  }
}

// The "/" overlay's full-text message search (POST /api/slack/messages/search,
// scripted on the mock): one request per typing pause, the Messages section
// below destinations, keyboard selection while the input keeps DOM focus,
// opening a hit at its exact message, superseded and Escaped requests aborted,
// paging, and the 403/404/429 degradations. Each case owns one overlay open.
async function probeMessageSearch(browser, baseUrl, pageErrors) {
  const SEARCH_PATH = "/api/slack/messages/search";
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  const threadRootTs = THREAD_ROOT_ID.split(":")[1];
  const olderTs = OLDER_REACTION_TARGET_ID.split(":")[1];
  const replyTs = "1710000022.000300";
  // Replies on both sides of the hit, so only an exact target selects it.
  for (const ts of ["1710000022.000200", replyTs, "1710000022.000400"]) {
    mock.appendThreadReply("C1", threadRootTs, message("C1", 22, {
      id: `C1:${ts}`,
      ts,
      threadTs: threadRootTs,
      text: `Thread reply ${ts}`,
      displayText: `Thread reply ${ts}`,
    }));
  }
  const hit = (id, ref, text, {
    userId = "U42",
    userName = "Ada Lovelace",
    conversationName = "",
    conversationType = "public_channel",
  } = {}) => ({
    id,
    conversationId: ref.conversationId,
    conversationType,
    conversationName,
    ts: ref.ts,
    threadTs: ref.threadTs || null,
    userId,
    userName,
    text,
    permalink: `https://browser-probe.slack.com/archives/${ref.conversationId}/p${ref.ts.replace(".", "")}`,
  });
  const searchPage = (matches, nextCursor = null, extra = {}) => ({
    status: 200,
    payload: { ok: true, identityKey: mock.searchIdentityKey(), matches, nextCursor, ...extra },
  });
  // Histories that never reach an old search hit: every page has an older
  // cursor, so only the page budget ends the walk toward it. Pages never
  // overlap (a stride of at least 10 seconds per page).
  const endlessHistory = (conversationId, perPage) => (cursor) => {
    const pageIndex = cursor ? Number(cursor.slice(cursor.lastIndexOf("-") + 1)) : 0;
    const stride = Math.max(10, perPage);
    return {
      messages: Array.from({ length: perPage }, (_, index) =>
        message(conversationId, -1000 - pageIndex * stride - (perPage - 1 - index), {
          author: { id: "U42", name: "Ada Lovelace", avatarUrl: null, isBot: false },
        })),
      nextCursor: `endless-${conversationId}-${pageIndex + 1}`,
    };
  };
  mock.setHistoryPager("C6", endlessHistory("C6", 3));
  mock.setHistoryPager("C7", endlessHistory("C7", 1));
  const betaHit = (id, ts, text) =>
    hit(id, { conversationId: "C2", ts }, text, { conversationName: "beta", conversationType: "private_channel" });
  const alphaHits = [
    hit("hit-reply", { conversationId: "C1", threadTs: threadRootTs, ts: replyTs },
      "Alpha reply inside the release thread", { userId: "U77", userName: "Grace Hopper", conversationName: "alpha" }),
    hit("hit-older", { conversationId: "C1", ts: olderTs },
      "Alpha rollout notes from an older history page", { conversationName: "alpha" }),
    hit("hit-unsafe", { conversationId: "C2", ts: "1710000101.000100" },
      'Alpha check <img id="slackSearchProbeXss" src=x onerror="window.__slackSearchProbeXss=1"> stays text',
      { userId: "U90", userName: "José Alvarez", conversationName: "beta", conversationType: "private_channel" }),
  ];
  // Search requests the page canceled (supersession, Escape); a held reply to
  // one of them can no longer be delivered and is not a mock failure.
  const failedSearches = [];
  const failedRequests = new Set();

  const settle = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  const waitFor = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await sleep(25);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const waitForCalls = (count, start, label) =>
    waitFor(() => mock.searchCalls.length - start >= count, 4000, label);
  const waitForResultsText = (text) => page.waitForFunction(
    (value) => document.querySelector("#slackMessagesSearchResults")?.textContent.includes(value),
    { timeout: 4000 },
    text,
  );
  const openOverlay = async () => {
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId]?.element.focus();
    });
    await page.keyboard.press("/");
    await page.waitForFunction(() =>
      !document.querySelector("#slackMessagesSearchOverlay").hidden &&
      document.activeElement?.id === "slackMessagesSearchInput", { timeout: 3000 });
  };
  const closeOverlay = async () => {
    if (await page.$eval("#slackMessagesSearchOverlay", (overlay) => overlay.hidden)) return;
    await page.focus("#slackMessagesSearchInput");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector("#slackMessagesSearchOverlay").hidden, { timeout: 3000 });
  };
  const setQuery = (value) => page.$eval("#slackMessagesSearchInput", (input, text) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  const overlaySnapshot = () => page.evaluate(() => {
    const list = document.querySelector("#slackMessagesSearchResults");
    const children = [...list.children];
    const text = (element, selector) => element.querySelector(selector)?.textContent ?? null;
    const isMessage = (element) => element.classList.contains("slack-messages-search-message");
    const isMore = (element) => element.classList.contains("slack-messages-search-more-messages");
    const search = window.__slackMessages.state.searchMessages;
    return {
      hidden: document.querySelector("#slackMessagesSearchOverlay").hidden,
      input: document.querySelector("#slackMessagesSearchInput").value,
      active: document.activeElement?.id || document.activeElement?.tagName || null,
      sections: children
        .filter((child) => child.classList.contains("slack-messages-search-section"))
        .map((child) => ({
          index: children.indexOf(child),
          label: child.firstElementChild?.textContent || "",
          status: text(child, ".slack-messages-search-status") || "",
        })),
      destinations: children
        .filter((child) => child.classList.contains("search-result") && !isMessage(child) && !isMore(child))
        .map((child) => ({ index: children.indexOf(child), title: text(child, ".search-result-title") })),
      messages: children.filter(isMessage).map((child) => ({
        index: children.indexOf(child),
        title: text(child, ".search-result-title"),
        path: text(child, ".search-result-path"),
        excerpt: text(child, ".slack-messages-search-excerpt"),
        marks: [...child.querySelectorAll(".slack-messages-search-excerpt mark")]
          .map((mark) => mark.textContent),
        tabIndex: child.tabIndex,
      })),
      more: children.filter(isMore).map((child) => ({
        index: children.indexOf(child),
        text: child.textContent,
      })),
      images: list.querySelectorAll("img").length,
      xss: window.__slackSearchProbeXss ?? null,
      retries: list.querySelectorAll(".slack-messages-search-retry").length,
      loadingMore: search?.loadingMore ?? null,
      status: search?.status ?? null,
      query: search?.query ?? null,
      matchIds: (search?.matches || []).map((match) => match.id),
      allText: list.textContent,
    };
  });
  const messagesNotice = (snapshot) =>
    snapshot.sections.find((section) => section.label === "Messages")?.status || "";
  const selection = () => page.evaluate(() => {
    const selected = document.querySelector("#slackMessagesSearchResults .search-result.selected");
    return {
      kind: !selected
        ? null
        : selected.classList.contains("slack-messages-search-message")
          ? "message"
          : selected.classList.contains("slack-messages-search-more-messages") ? "more" : "destination",
      excerpt: selected?.querySelector(".slack-messages-search-excerpt")?.textContent || "",
      selectedCount: document.querySelectorAll("#slackMessagesSearchResults .selected").length,
      active: document.activeElement?.id || document.activeElement?.tagName || null,
    };
  });
  // ArrowDown from the top until the hit whose excerpt holds `fragment` is
  // selected (destination rows above it vary with the open windows).
  const selectMessage = async (fragment) => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const current = await selection();
      if (current.kind === "message" && current.excerpt.includes(fragment)) return current;
      await page.keyboard.press("ArrowDown");
    }
    throw new Error(`no search hit selected for "${fragment}"`);
  };
  const typeAlphaAndWaitForHits = async () => {
    mock.setSearchReply((call) => (call.query === "alpha" ? searchPage(alphaHits) : null));
    await openOverlay();
    const start = mock.searchCalls.length;
    await page.keyboard.type("alpha", { delay: 40 });
    const typedAt = Date.now();
    const callsWhileTyping = mock.searchCalls.length - start;
    await waitForCalls(1, start, "the debounced alpha search");
    await page.waitForFunction(() => document.querySelectorAll(
      "#slackMessagesSearchResults .slack-messages-search-message",
    ).length === 3, { timeout: 4000 });
    return { start, typedAt, callsWhileTyping };
  };
  // A case that throws records each of its not-yet-recorded checks as failed,
  // then the next case starts from a closed overlay with the default reply.
  const searchCase = async (names, run) => {
    try {
      await run();
    } catch (error) {
      for (const name of names) {
        if (!results.some((result) => result.name === name)) record(name, false, error.message);
      }
    } finally {
      mock.setSearchReply(null);
      await closeOverlay().catch(() => {});
    }
  };

  try {
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("requestfailed", (request) => {
      if (new URL(request.url()).pathname !== SEARCH_PATH) return;
      let query = null;
      try {
        query = JSON.parse(request.postData() || "{}").query ?? null;
      } catch {}
      failedRequests.add(request);
      failedSearches.push({ query, errorText: request.failure()?.errorText || "" });
    });
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") ||
        (url.pathname.startsWith("/api/slack/notifications") &&
          url.pathname !== "/api/slack/notifications/stream")
      )) {
        mock.respond(request).catch((error) => {
          if (failedRequests.has(request)) return;
          pageErrors.push(`message-search mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    await page.evaluate(() => window.__slackMessages.openAt({ conversationId: "C2" }));
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "C2" && view.hasLoaded && !view.loading &&
        !view.openingRefreshPending;
    }, { timeout: 10000 });

    const debounceCheck =
      "message search sends one request after typing pauses and lists author, conversation, and marked words below destinations";
    const inertCheck = "message search hit text renders HTML as inert text";
    const selectionCheck = "ArrowDown and Tab move the search selection into message hits while the input keeps focus";
    const threadCheck = "Enter on a thread-reply hit closes search and opens its thread with that reply selected";
    await searchCase([debounceCheck, inertCheck, selectionCheck, threadCheck], async () => {
      const { start, typedAt, callsWhileTyping } = await typeAlphaAndWaitForHits();
      await sleep(1000); // a second debounced request would have been sent by now
      const calls = mock.searchCalls.slice(start);
      const shown = await overlaySnapshot();
      const header = shown.sections.find((section) => section.label === "Messages");
      const reply = shown.messages.find((row) => row.excerpt?.includes("reply inside"));
      const older = shown.messages.find((row) => row.excerpt?.includes("older history page"));
      const unsafe = shown.messages.find((row) => row.excerpt?.includes("stays text"));
      record(
        debounceCheck,
        callsWhileTyping === 0 && calls.length === 1 && calls[0].query === "alpha" &&
          !calls[0].hasCursor && calls[0].at - typedAt >= 450 &&
          Boolean(header) && /found/.test(header.status) &&
          shown.destinations.some((row) => row.title === "# alpha" && row.index < header.index) &&
          shown.messages.length === 3 && shown.messages.every((row) => row.index > header.index) &&
          reply?.title === "↳ alpha" && reply.path.startsWith("Grace Hopper · ") &&
          reply.path.includes("2024") && reply.marks.join("|") === "Alpha" &&
          older?.title === "# alpha" && older.path.startsWith("Ada Lovelace · ") &&
          older.marks.join("|") === "Alpha" &&
          unsafe?.title === "# beta" && unsafe.path.startsWith("José Alvarez · "),
        JSON.stringify({ callsWhileTyping, calls, typedAt, shown: { ...shown, allText: undefined } }),
      );
      record(
        inertCheck,
        Boolean(unsafe?.excerpt.includes('<img id="slackSearchProbeXss" src=x')) &&
          shown.images === 0 && shown.xss === null && !(await page.$("#slackSearchProbeXss")),
        JSON.stringify({ unsafe, images: shown.images, xss: shown.xss }),
      );

      const steps = [await selection()];
      for (let attempt = 0; attempt < 8 && steps.at(-1).kind !== "message"; attempt += 1) {
        await page.keyboard.press("ArrowDown");
        steps.push(await selection());
      }
      const arrowed = steps.at(-1);
      await page.keyboard.press("Tab");
      const tabbed = await selection();
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      const backTabbed = await selection();
      const all = [...steps, tabbed, backTabbed];
      record(
        selectionCheck,
        steps[0].kind === "destination" &&
          arrowed.kind === "message" && arrowed.excerpt.includes("reply inside") &&
          tabbed.kind === "message" && tabbed.excerpt.includes("older history page") &&
          backTabbed.kind === "message" && backTabbed.excerpt.includes("reply inside") &&
          all.every((step) => step.selectedCount === 1 && step.active === "slackMessagesSearchInput") &&
          shown.messages.every((row) => row.tabIndex === -1),
        JSON.stringify(all),
      );

      const targetId = `C1:${replyTs}`;
      const requestStart = mock.requests.length;
      await page.keyboard.press("Enter");
      await page.waitForFunction(({ threadTs, id }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return document.querySelector("#slackMessagesSearchOverlay").hidden &&
          view?.ref.conversationId === "C1" && view.ref.threadTs === threadTs &&
          !view.loading && view.pendingTargetTs === null && view.selectedMessageId === id &&
          view.timelineEl.querySelector(
            `.slack-message-row[data-message-id="${id}"].is-selected[aria-current="true"]`,
          );
      }, { timeout: 10000 }, { threadTs: threadRootTs, id: targetId });
      const opened = await page.evaluate((id) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return {
          overlayHidden: document.querySelector("#slackMessagesSearchOverlay").hidden,
          ref: view.ref,
          selectedMessageId: view.selectedMessageId,
          selectedRows: view.timelineEl.querySelectorAll(".slack-message-row.is-selected").length,
          targetRows: view.timelineEl.querySelectorAll(`.slack-message-row[data-message-id="${id}"]`).length,
          searchStatus: state.searchMessages?.status,
        };
      }, targetId);
      const threadReads = mock.requests.slice(requestStart).filter((request) =>
        request.method === "GET" &&
        request.pathname === `/api/slack/messages/conversations/C1/threads/${threadRootTs}`);
      record(
        threadCheck,
        opened.overlayHidden && opened.ref.conversationId === "C1" &&
          opened.ref.threadTs === threadRootTs && opened.selectedMessageId === targetId &&
          opened.selectedRows === 1 && opened.targetRows === 1 && opened.searchStatus === "idle" &&
          threadReads.length >= 1,
        JSON.stringify({ opened, threadReads: threadReads.map((request) => request.search) }),
      );
    });

    const olderCheck =
      "Enter on an older channel hit walks history to it and selects it with no read naming it before it is visible";
    await searchCase([olderCheck], async () => {
      await typeAlphaAndWaitForHits();
      await selectMessage("older history page");
      const olderGate = mock.createHistoryGate("C1", "older-c1");
      const requestStart = mock.requests.length;
      try {
        await page.keyboard.press("Enter");
        await withTimeout(olderGate.seen, 8000, "the older C1 page that holds the hit");
        await settle();
        await sleep(200);
        const walking = await page.evaluate(({ id, ts }) => {
          const state = window.__slackMessages.state;
          const view = state.viewsById[state.windows.masterId];
          return {
            overlayHidden: document.querySelector("#slackMessagesSearchOverlay").hidden,
            ref: view?.ref,
            pendingTargetTs: view?.pendingTargetTs,
            targetLoaded: Boolean(view?.messages.some((item) => item.ts === ts)),
            targetRendered: Boolean(view?.timelineEl.querySelector(`.slack-message-row[data-message-id="${id}"]`)),
            selectedMessageId: view?.selectedMessageId ?? null,
          };
        }, { id: OLDER_REACTION_TARGET_ID, ts: olderTs });
        const namesHit = (request) => request.method === "POST" &&
          request.pathname.endsWith("/read") && JSON.stringify(request.body || {}).includes(olderTs);
        const earlyReads = mock.requests.slice(requestStart).filter(namesHit);
        olderGate.release();
        await page.waitForFunction((id) => {
          const state = window.__slackMessages.state;
          const view = state.viewsById[state.windows.masterId];
          return view?.ref.conversationId === "C1" && !view.ref.threadTs && !view.loading &&
            view.pendingTargetTs === null && view.selectedMessageId === id &&
            view.timelineEl.querySelector(
              `.slack-message-row[data-message-id="${id}"].is-selected[aria-current="true"]`,
            );
        }, { timeout: 10000 }, OLDER_REACTION_TARGET_ID);
        await settle();
        const landed = await page.evaluate((id) => {
          const state = window.__slackMessages.state;
          const view = state.viewsById[state.windows.masterId];
          const timeline = view.timelineEl.getBoundingClientRect();
          const row = view.timelineEl.querySelector(`.slack-message-row[data-message-id="${id}"]`)
            .getBoundingClientRect();
          return {
            loadedPageCount: view.loadedPageCount,
            nextCursor: view.nextCursor,
            selectedMessageId: view.selectedMessageId,
            selectedRows: view.timelineEl.querySelectorAll(".slack-message-row.is-selected").length,
            visible: row.bottom > timeline.top && row.top < timeline.bottom,
          };
        }, OLDER_REACTION_TARGET_ID);
        const olderReads = mock.requests.slice(requestStart).filter((request) =>
          request.method === "GET" && request.pathname === "/api/slack/messages/conversations/C1/history" &&
          request.search.includes("cursor=older-c1") && request.search.includes("fresh=1"));
        record(
          olderCheck,
          walking.overlayHidden && walking.ref?.conversationId === "C1" && !walking.ref?.threadTs &&
            walking.pendingTargetTs === olderTs && !walking.targetLoaded && !walking.targetRendered &&
            walking.selectedMessageId !== OLDER_REACTION_TARGET_ID && earlyReads.length === 0 &&
            landed.selectedMessageId === OLDER_REACTION_TARGET_ID && landed.selectedRows === 1 &&
            landed.visible && landed.loadedPageCount === 2 && landed.nextCursor === "oldest-c1" &&
            olderReads.length === 1,
          JSON.stringify({
            walking,
            landed,
            earlyReads: earlyReads.map((request) => request.body),
            olderReads: olderReads.map((request) => request.search),
          }),
        );
      } finally {
        olderGate.release();
      }
    });

    const supersededCheck = "a superseded message search is aborted and its late reply never renders";
    await searchCase([supersededCheck], async () => {
      const slowGate = mock.createSearchGate("slow");
      mock.setSearchReply((call) => {
        if (call.query === "slow") return searchPage([betaHit("hit-stale", "1710000102.000100", "STALE slow result")]);
        if (call.query === "fast") return searchPage([betaHit("hit-fast", "1710000103.000100", "fast result replaced the slow one")]);
        return null;
      });
      try {
        await openOverlay();
        const start = mock.searchCalls.length;
        await page.keyboard.type("slow", { delay: 30 });
        await withTimeout(slowGate.seen, 4000, "the held slow search");
        const heldStatus = await page.evaluate(() => window.__slackMessages.state.searchMessages?.status);
        await setQuery("fast");
        await waitFor(() => failedSearches.some((failed) => failed.query === "slow"), 3000,
          "the superseded slow search to abort");
        await waitForCalls(2, start, "the fast search");
        await waitForResultsText("fast result replaced");
        slowGate.release();
        await withTimeout(slowGate.answered, 4000, "the late slow reply");
        await sleep(250);
        await settle();
        const shown = await overlaySnapshot();
        const calls = mock.searchCalls.slice(start);
        record(
          supersededCheck,
          heldStatus === "loading" && calls.length === 2 && calls[0].query === "slow" &&
            calls[1].query === "fast" &&
            failedSearches.filter((failed) => failed.query === "slow").length === 1 &&
            !shown.allText.includes("STALE") && shown.query === "fast" &&
            shown.matchIds.join() === "hit-fast" && shown.messages.length === 1,
          JSON.stringify({ heldStatus, calls, failedSearches, shown: { ...shown, allText: undefined } }),
        );
      } finally {
        slowGate.release();
      }
    });

    const deniedCheck =
      "a 403 message search shows the permission notice, keeps destination search, and stops searching for the open";
    await searchCase([deniedCheck], async () => {
      mock.setSearchReply(() => ({
        status: 403,
        payload: { error: "Slack search is not allowed for this connection.", code: "slack_search_access" },
      }));
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("denied", { delay: 30 });
      await waitForCalls(1, start, "the denied search");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "unavailable", { timeout: 4000 });
      const denied = await overlaySnapshot();
      await setQuery("beta");
      await settle();
      const destinations = await overlaySnapshot();
      await page.keyboard.type(" zzqx", { delay: 30 });
      const beforeEnter = await overlaySnapshot();
      // Enter with nothing listed searches at once on an allowed connection.
      if (!beforeEnter.destinations.length && !beforeEnter.messages.length) await page.keyboard.press("Enter");
      await sleep(1100);
      const after = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      record(
        deniedCheck,
        calls.length === 1 && calls[0].query === "denied" &&
          /search permission/i.test(messagesNotice(denied)) && denied.messages.length === 0 &&
          destinations.destinations.some((row) => row.title === "# beta") &&
          /search permission/i.test(messagesNotice(destinations)) &&
          beforeEnter.destinations.length === 0 && !after.hidden &&
          after.status === "unavailable" && /search permission/i.test(messagesNotice(after)),
        JSON.stringify({
          calls,
          denied: denied.sections,
          destinations: destinations.destinations,
          after: { status: after.status, sections: after.sections, hidden: after.hidden },
        }),
      );
    });

    const rateLimitCheck =
      "a 429 message search shows its wait, sends nothing early, then retries the typed text once";
    await searchCase([rateLimitCheck], async () => {
      let start = mock.searchCalls.length;
      mock.setSearchReply((call) => {
        if (call.query !== "limited") return null;
        return mock.searchCalls.slice(start).filter((item) => item.query === "limited").length === 1
          ? {
              status: 429,
              payload: { error: "Slack search is rate limited.", code: "rate_limited", retryAfterMs: 1500 },
            }
          : searchPage([betaHit("hit-limited", "1710000104.000100", "Limited search answered after the retry")]);
      });
      await openOverlay();
      start = mock.searchCalls.length;
      await page.keyboard.type("limited", { delay: 30 });
      await waitForCalls(1, start, "the rate-limited search");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "rate_limited", { timeout: 4000 });
      const limited = await overlaySnapshot();
      const first = mock.searchCalls[start];
      await waitFor(() => first.respondedAt !== null, 2000, "the 429 reply");
      await sleep(Math.max(0, first.respondedAt + 1000 - Date.now()));
      const callsBeforeRetry = mock.searchCalls.length - start;
      await waitForCalls(2, start, "the automatic retry");
      await waitForResultsText("answered after the retry");
      await sleep(2000); // a second automatic retry would have been sent by now
      const retried = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      record(
        rateLimitCheck,
        limited.status === "rate_limited" && /rate-limited/i.test(messagesNotice(limited)) &&
          callsBeforeRetry === 1 && calls.length === 2 &&
          calls.every((call) => call.query === "limited" && !call.hasCursor) &&
          calls[1].at - first.respondedAt >= 1300 &&
          retried.status === "ready" && retried.matchIds.join() === "hit-limited" &&
          retried.messages.length === 1,
        JSON.stringify({
          notice: messagesNotice(limited),
          callsBeforeRetry,
          calls,
          retryGapMs: calls[1] ? calls[1].at - first.respondedAt : null,
          retried: { status: retried.status, matchIds: retried.matchIds },
        }),
      );
    });

    const unsupportedCheck =
      "a 404 message search hides the Messages section for the open and the next open tries again";
    await searchCase([unsupportedCheck], async () => {
      mock.setSearchReply(() => ({ status: 404, payload: { error: "Unhandled route", code: "not_found" } }));
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("missing", { delay: 30 });
      await waitForCalls(1, start, "the unsupported search");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "idle" &&
        !document.querySelector("#slackMessagesSearchResults .slack-messages-search-section"), { timeout: 4000 });
      const hidden = await overlaySnapshot();
      await page.keyboard.type(" route", { delay: 30 });
      const beforeEnter = await overlaySnapshot();
      if (!beforeEnter.destinations.length) await page.keyboard.press("Enter");
      await sleep(1100);
      const stillHidden = await overlaySnapshot();
      const callsThisOpen = mock.searchCalls.length - start;
      await closeOverlay();
      mock.setSearchReply((call) => (call.query === "missing"
        ? searchPage([betaHit("hit-missing", "1710000105.000100", "missing piece found after reopening")])
        : null));
      await openOverlay();
      const reopenStart = mock.searchCalls.length;
      await page.keyboard.type("missing", { delay: 30 });
      await waitForCalls(1, reopenStart, "the search after reopening");
      await waitForResultsText("found after reopening");
      const reopened = await overlaySnapshot();
      record(
        unsupportedCheck,
        callsThisOpen === 1 && hidden.status === "idle" && hidden.sections.length === 0 &&
          hidden.messages.length === 0 && stillHidden.sections.length === 0 &&
          stillHidden.status === "idle" && !stillHidden.hidden &&
          mock.searchCalls.slice(reopenStart).length === 1 &&
          reopened.sections.some((section) => section.label === "Messages") &&
          reopened.matchIds.join() === "hit-missing",
        JSON.stringify({
          callsThisOpen,
          hidden: { status: hidden.status, sections: hidden.sections },
          stillHidden: { status: stillHidden.status, sections: stillHidden.sections },
          reopened: { sections: reopened.sections, matchIds: reopened.matchIds },
        }),
      );
    });

    const pagingCheck =
      "clicking More messages sends the cursor, appends page two without duplicates, and keeps input focus";
    await searchCase([pagingCheck], async () => {
      const cursor = "5f0c3a52-8d1e-4c47-9a3b-6f2d1c0e9b71";
      const pagedHit = (n) => betaHit(`hit-paged-${n}`, `17100002${10 + n}.000100`, `Paged result number ${n}`);
      mock.setSearchReply((call) => {
        if (call.query !== "paged") return null;
        return call.cursor === cursor
          ? searchPage([pagedHit(3), pagedHit(4), pagedHit(5)])
          : searchPage([pagedHit(1), pagedHit(2), pagedHit(3)], cursor);
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("paged", { delay: 30 });
      await waitForCalls(1, start, "the first paged search");
      await page.waitForSelector("#slackMessagesSearchResults .slack-messages-search-more-messages", { timeout: 4000 });
      const firstPage = await overlaySnapshot();
      await page.click("#slackMessagesSearchResults .slack-messages-search-more-messages");
      const activeAfterClick = await page.evaluate(() => document.activeElement?.id || null);
      await waitForCalls(2, start, "the second page");
      await page.waitForFunction(() =>
        document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-message").length === 5 &&
        !document.querySelector("#slackMessagesSearchResults .slack-messages-search-more-messages"),
      { timeout: 4000 });
      await sleep(200);
      const secondPage = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      record(
        pagingCheck,
        firstPage.messages.length === 3 && firstPage.more.length === 1 &&
          firstPage.more[0].text === "More messages" && /3\+ found/.test(messagesNotice(firstPage)) &&
          activeAfterClick === "slackMessagesSearchInput" && secondPage.active === "slackMessagesSearchInput" &&
          !secondPage.hidden && calls.length === 2 &&
          calls[0].query === "paged" && !calls[0].hasCursor &&
          calls[1].query === "paged" && calls[1].cursor === cursor &&
          secondPage.matchIds.join() === [1, 2, 3, 4, 5].map((n) => `hit-paged-${n}`).join() &&
          new Set(secondPage.messages.map((row) => row.excerpt)).size === 5 &&
          secondPage.more.length === 0,
        JSON.stringify({
          activeAfterClick,
          calls,
          first: { matchIds: firstPage.matchIds, more: firstPage.more, sections: firstPage.sections },
          second: { matchIds: secondPage.matchIds, more: secondPage.more, active: secondPage.active },
        }),
      );
    });

    const escapeCheck = "Escape aborts an in-flight message search and reopening shows no stale hits";
    await searchCase([escapeCheck], async () => {
      const escapeGate = mock.createSearchGate("escaped");
      mock.setSearchReply((call) => (call.query === "escaped"
        ? searchPage([betaHit("hit-late", "1710000106.000100", "LATE escaped result")])
        : null));
      try {
        await openOverlay();
        const start = mock.searchCalls.length;
        await page.keyboard.type("escaped", { delay: 30 });
        await withTimeout(escapeGate.seen, 4000, "the held escaped search");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() =>
          document.querySelector("#slackMessagesSearchOverlay").hidden, { timeout: 3000 });
        await waitFor(() => failedSearches.some((failed) => failed.query === "escaped"), 3000,
          "the escaped search to abort");
        escapeGate.release();
        await withTimeout(escapeGate.answered, 4000, "the late escaped reply");
        await sleep(250);
        await openOverlay();
        await sleep(900); // past the debounce: an empty input never searches
        const reopened = await overlaySnapshot();
        record(
          escapeCheck,
          reopened.input === "" && reopened.status === "idle" && reopened.matchIds.length === 0 &&
            reopened.messages.length === 0 && reopened.sections.length === 0 &&
            !reopened.allText.includes("LATE") && mock.searchCalls.length - start === 1,
          JSON.stringify({
            calls: mock.searchCalls.slice(start),
            failed: failedSearches.filter((failed) => failed.query === "escaped"),
            reopened: { ...reopened, allText: undefined },
          }),
        );
      } finally {
        escapeGate.release();
      }
    });

    const moreFailureCheck =
      "a failed More messages keeps page one with an error and Retry, and Retry asks for that same page again and appends it";
    await searchCase([moreFailureCheck], async () => {
      const cursor = "c0ffee00-0000-4000-8000-000000000502";
      const failingHit = (n) => betaHit(`hit-failing-${n}`, `17100003${10 + n}.000100`, `Failing page result ${n}`);
      let pageTwoCalls = 0;
      mock.setSearchReply((call) => {
        if (call.query !== "failing") return null;
        if (call.cursor !== cursor) return searchPage([failingHit(1), failingHit(2), failingHit(3)], cursor);
        pageTwoCalls += 1;
        // Only the first ask for page two fails; the cursor itself stays good.
        return pageTwoCalls === 1
          ? { status: 502, payload: { error: "Slack search failed upstream.", code: "slack_error" } }
          : searchPage([failingHit(3), failingHit(4), failingHit(5)]);
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("failing", { delay: 30 });
      await waitForCalls(1, start, "the first failing search");
      await page.waitForSelector("#slackMessagesSearchResults .slack-messages-search-more-messages", { timeout: 4000 });
      const moreGate = mock.createSearchGate("failing");
      try {
        await page.click("#slackMessagesSearchResults .slack-messages-search-more-messages");
        await withTimeout(moreGate.seen, 4000, "the held page-two request");
        await settle();
        const loadingMore = await overlaySnapshot();
        moreGate.release();
        await page.waitForFunction(() =>
          window.__slackMessages.state.searchMessages?.status === "error" &&
          document.querySelector("#slackMessagesSearchResults .slack-messages-search-retry"), { timeout: 4000 });
        const failed = await overlaySnapshot();
        const callsBeforeRetry = mock.searchCalls.length - start;
        await page.click("#slackMessagesSearchResults .slack-messages-search-retry");
        // Retry asks for page two again; restoring page one from the cache
        // would send nothing and leave the "+" with no way past it.
        await waitForCalls(3, start, "page two again after Retry");
        await page.waitForFunction(() =>
          window.__slackMessages.state.searchMessages?.status === "ready" &&
          !document.querySelector("#slackMessagesSearchResults .slack-messages-search-retry") &&
          document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-message").length === 5,
        { timeout: 4000 });
        await sleep(200);
        await settle();
        const retried = await overlaySnapshot();
        const calls = mock.searchCalls.slice(start);
        const pageOne = [1, 2, 3].map((n) => `hit-failing-${n}`).join();
        record(
          moreFailureCheck,
          loadingMore.status === "ready" && loadingMore.loadingMore === true &&
            messagesNotice(loadingMore) === "3+ found" && loadingMore.retries === 0 &&
            loadingMore.more[0]?.text === "Loading more messages…" &&
            failed.status === "error" && messagesNotice(failed) === "Slack search failed upstream." &&
            failed.retries === 1 && failed.matchIds.join() === pageOne && failed.messages.length === 3 &&
            callsBeforeRetry === 2 && calls[1].cursor === cursor &&
            calls.length === 3 && calls[2].query === "failing" && calls[2].cursor === cursor &&
            retried.status === "ready" && retried.retries === 0 && messagesNotice(retried) === "5 found" &&
            !retried.allText.includes("failed upstream") &&
            retried.matchIds.join() === [1, 2, 3, 4, 5].map((n) => `hit-failing-${n}`).join() &&
            retried.messages.length === 5 && retried.more.length === 0 &&
            retried.active === "slackMessagesSearchInput",
          JSON.stringify({
            loadingMore: { status: loadingMore.status, notice: messagesNotice(loadingMore), more: loadingMore.more, retries: loadingMore.retries },
            failed: { status: failed.status, notice: messagesNotice(failed), retries: failed.retries, matchIds: failed.matchIds },
            retried: { status: retried.status, notice: messagesNotice(retried), retries: retried.retries, matchIds: retried.matchIds, more: retried.more, active: retried.active },
            calls,
          }),
        );
      } finally {
        moreGate.release();
      }
    });

    const rateWaitCheck =
      "a 429 countdown ticks down on its own, and text typed during the wait keeps it and sends nothing before it ends";
    await searchCase([rateWaitCheck], async () => {
      mock.setSearchReply((call) => {
        if (call.query === "throttled") {
          return {
            status: 429,
            payload: { error: "Slack search is rate limited.", code: "rate_limited", retryAfterMs: 3000 },
          };
        }
        if (call.query === "throttled again") {
          return searchPage([betaHit("hit-throttled", "1710000107.000100", "Throttled text searched once the wait ended")]);
        }
        return null;
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("throttled", { delay: 30 });
      await waitForCalls(1, start, "the throttled search");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "rate_limited", { timeout: 4000 });
      const seconds = (notice) => Number(/searching again in (\d+)s/.exec(notice)?.[1] ?? Number.NaN);
      const firstNotice = messagesNotice(await overlaySnapshot());
      const firstAt = Date.now();
      let tickedNotice = firstNotice;
      while (Date.now() - firstAt < 1600 && !(seconds(tickedNotice) < seconds(firstNotice))) {
        await sleep(50);
        tickedNotice = messagesNotice(await overlaySnapshot());
      }
      const tickMs = Date.now() - firstAt;
      const retryAt = await page.evaluate(() => window.__slackMessages.state.searchMessages.retryAt);
      await page.keyboard.type(" again", { delay: 30 });
      await settle();
      const typed = await overlaySnapshot();
      const typedAt = Date.now();
      await waitFor(() => mock.searchCalls.length - start >= 2, Math.max(0, retryAt - Date.now()) + 4000,
        "the search after the wait");
      await waitForResultsText("searched once the wait ended");
      await sleep(300);
      const calls = mock.searchCalls.slice(start);
      record(
        rateWaitCheck,
        /rate-limited/.test(firstNotice) && seconds(firstNotice) >= 2 &&
          /rate-limited/.test(tickedNotice) && seconds(tickedNotice) < seconds(firstNotice) &&
          typedAt < retryAt && typed.input === "throttled again" && typed.status === "pending" &&
          /rate-limited/.test(messagesNotice(typed)) && !/Searching/.test(messagesNotice(typed)) &&
          calls.length === 2 && calls[1].query === "throttled again" && !calls[1].hasCursor &&
          calls[1].at >= retryAt - 50,
        JSON.stringify({
          firstNotice,
          tickedNotice,
          tickMs,
          retryAt,
          typedAt,
          typed: { input: typed.input, status: typed.status, notice: messagesNotice(typed) },
          calls,
        }),
      );
    });

    const pressFocusCheck = "pressing a Messages section header or its status keeps focus in the search input";
    await searchCase([pressFocusCheck], async () => {
      mock.setSearchReply((call) => (call.query === "focused"
        ? searchPage([betaHit("hit-focused", "1710000108.000100", "Focused hit stays under the input")])
        : null));
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("focused", { delay: 30 });
      await waitForCalls(1, start, "the focused search");
      await waitForResultsText("stays under the input");
      await settle();
      const press = async (kind) => {
        const point = await page.evaluate((which) => {
          const sections = [...document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-section")];
          const header = sections.find((section) => section.firstElementChild?.textContent === "Messages");
          const element = which === "section" ? header : header?.querySelector(".slack-messages-search-status");
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          // The header's own padding (no child there); the status at its center.
          const x = which === "section" ? rect.left + 3 : rect.left + rect.width / 2;
          const y = which === "section" ? rect.top + 2 : rect.top + rect.height / 2;
          const hit = document.elementFromPoint(x, y);
          return { x, y, onTarget: hit === element, hitClass: hit?.className || hit?.tagName || null };
        }, kind);
        if (!point) return { kind, missing: true };
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();
        const afterDown = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || null);
        await page.mouse.up();
        await settle();
        const afterClick = await page.evaluate(() => ({
          active: document.activeElement?.id || document.activeElement?.tagName || null,
          overlayHidden: document.querySelector("#slackMessagesSearchOverlay").hidden,
        }));
        return { kind, ...point, afterDown, ...afterClick };
      };
      const pressed = [await press("section"), await press("status")];
      record(
        pressFocusCheck,
        pressed.every((step) => !step.missing && step.onTarget && step.afterDown === "slackMessagesSearchInput" &&
          step.active === "slackMessagesSearchInput" && !step.overlayHidden),
        JSON.stringify(pressed),
      );
    });

    const expiredCheck =
      "a More messages answered search_expired shows the expiry with Retry, and Retry searches page one again";
    await searchCase([expiredCheck], async () => {
      const cursor = "c0ffee00-0000-4000-8000-000000000410";
      const expiringHit = (n) => betaHit(`hit-expiring-${n}`, `17100004${10 + n}.000100`, `Expiring page result ${n}`);
      mock.setSearchReply((call) => {
        if (call.query !== "expiring") return null;
        return call.cursor === cursor
          ? { status: 410, payload: { error: "This message search expired.", code: "search_expired" } }
          : searchPage([expiringHit(1), expiringHit(2), expiringHit(3)], cursor);
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("expiring", { delay: 30 });
      await waitForCalls(1, start, "the first expiring search");
      await page.waitForSelector("#slackMessagesSearchResults .slack-messages-search-more-messages", { timeout: 4000 });
      await page.click("#slackMessagesSearchResults .slack-messages-search-more-messages");
      await waitForCalls(2, start, "the expired page two");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "error" &&
        document.querySelector("#slackMessagesSearchResults .slack-messages-search-retry"), { timeout: 4000 });
      const expired = await overlaySnapshot();
      await page.click("#slackMessagesSearchResults .slack-messages-search-retry");
      await waitForCalls(3, start, "page one again after Retry");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "ready" &&
        document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-message").length === 3,
      { timeout: 4000 });
      await sleep(200);
      const again = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      record(
        expiredCheck,
        expired.status === "error" && /^These results expired/.test(messagesNotice(expired)) &&
          expired.retries === 1 && expired.more.length === 0 &&
          calls.length === 3 && calls[1].cursor === cursor &&
          calls[2].query === "expiring" && !calls[2].hasCursor &&
          again.status === "ready" && again.retries === 0 && messagesNotice(again) === "3+ found" &&
          again.messages.length === 3 && again.more.length === 1,
        JSON.stringify({
          expired: { status: expired.status, notice: messagesNotice(expired), retries: expired.retries, more: expired.more },
          again: { status: again.status, notice: messagesNotice(again), retries: again.retries, matchIds: again.matchIds },
          calls,
        }),
      );
    });

    const interruptedCheck =
      "a search answered slack_identity_changed reads Search was interrupted with Retry, and Retry searches again";
    await searchCase([interruptedCheck], async () => {
      let interruptedCalls = 0;
      mock.setSearchReply((call) => {
        if (call.query !== "interrupted") return null;
        interruptedCalls += 1;
        return interruptedCalls === 1
          ? {
              status: 409,
              payload: { error: "The Slack connection changed during this search.", code: "slack_identity_changed" },
            }
          : searchPage([betaHit("hit-interrupted", "1710000109.000100", "Interrupted search answered on Retry")]);
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("interrupted", { delay: 30 });
      await waitForCalls(1, start, "the interrupted search");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "error" &&
        document.querySelector("#slackMessagesSearchResults .slack-messages-search-retry"), { timeout: 4000 });
      const interrupted = await overlaySnapshot();
      await page.click("#slackMessagesSearchResults .slack-messages-search-retry");
      await waitForCalls(2, start, "the search after Retry");
      await waitForResultsText("answered on Retry");
      await sleep(200);
      const again = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      record(
        interruptedCheck,
        interrupted.status === "error" && messagesNotice(interrupted) === "Search was interrupted." &&
          interrupted.retries === 1 && !interrupted.hidden &&
          calls.length === 2 && calls.every((call) => call.query === "interrupted" && !call.hasCursor) &&
          again.status === "ready" && again.retries === 0 && again.matchIds.join() === "hit-interrupted",
        JSON.stringify({
          interrupted: { status: interrupted.status, notice: messagesNotice(interrupted), retries: interrupted.retries },
          again: { status: again.status, notice: messagesNotice(again), matchIds: again.matchIds },
          calls,
        }),
      );
    });

    const interruptedMoreCheck =
      "a More messages answered slack_identity_changed drops its dead cursor: Retry searches page one with no cursor, and the next More pages on";
    await searchCase([interruptedMoreCheck], async () => {
      // The server forgot every cursor it issued before the 409: any later use
      // of the old one answers 410, and a fresh page one issues a new cursor.
      const deadCursor = "c0ffee00-0000-4000-8000-000000000409";
      const freshCursor = "c0ffee00-0000-4000-8000-000000000201";
      const rebootHit = (n) => betaHit(`hit-reboot-${n}`, `17100006${10 + n}.000100`, `Rebooted search result ${n}`);
      let pageOneCalls = 0;
      let deadCursorCalls = 0;
      mock.setSearchReply((call) => {
        if (call.query !== "rebooted") return null;
        if (!call.cursor) {
          pageOneCalls += 1;
          return searchPage([rebootHit(1), rebootHit(2), rebootHit(3)], pageOneCalls === 1 ? deadCursor : freshCursor);
        }
        if (call.cursor === deadCursor) {
          deadCursorCalls += 1;
          return deadCursorCalls === 1
            ? {
                status: 409,
                payload: { error: "The Slack connection changed during this search.", code: "slack_identity_changed" },
              }
            : { status: 410, payload: { error: "This message search expired.", code: "search_expired" } };
        }
        return call.cursor === freshCursor ? searchPage([rebootHit(3), rebootHit(4), rebootHit(5)]) : null;
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("rebooted", { delay: 30 });
      await waitForCalls(1, start, "the first rebooted search");
      await page.waitForSelector("#slackMessagesSearchResults .slack-messages-search-more-messages", { timeout: 4000 });
      await page.click("#slackMessagesSearchResults .slack-messages-search-more-messages");
      await waitForCalls(2, start, "the interrupted page two");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "error" &&
        document.querySelector("#slackMessagesSearchResults .slack-messages-search-retry"), { timeout: 4000 });
      const interrupted = await overlaySnapshot();
      await page.click("#slackMessagesSearchResults .slack-messages-search-retry");
      // A cached page one (with the dead cursor) would send nothing here.
      await waitForCalls(3, start, "page one again after Retry");
      await page.waitForFunction(() =>
        window.__slackMessages.state.searchMessages?.status === "ready" &&
        document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-message").length === 3 &&
        document.querySelector("#slackMessagesSearchResults .slack-messages-search-more-messages"),
      { timeout: 4000 });
      await settle();
      const again = await overlaySnapshot();
      await page.click("#slackMessagesSearchResults .slack-messages-search-more-messages");
      await waitForCalls(4, start, "page two with the fresh cursor");
      await page.waitForFunction(() =>
        document.querySelectorAll("#slackMessagesSearchResults .slack-messages-search-message").length === 5 &&
        !document.querySelector("#slackMessagesSearchResults .slack-messages-search-more-messages"),
      { timeout: 4000 });
      await sleep(200);
      await settle();
      const paged = await overlaySnapshot();
      const calls = mock.searchCalls.slice(start);
      const pageOne = [1, 2, 3].map((n) => `hit-reboot-${n}`).join();
      record(
        interruptedMoreCheck,
        interrupted.status === "error" && messagesNotice(interrupted) === "Search was interrupted." &&
          interrupted.retries === 1 && interrupted.more.length === 0 &&
          interrupted.matchIds.join() === pageOne &&
          calls.length === 4 && calls.every((call) => call.query === "rebooted") &&
          !calls[0].hasCursor && calls[1].cursor === deadCursor &&
          !calls[2].hasCursor && calls[3].cursor === freshCursor &&
          deadCursorCalls === 1 &&
          again.status === "ready" && again.retries === 0 && messagesNotice(again) === "3+ found" &&
          again.matchIds.join() === pageOne && again.more.length === 1 &&
          paged.status === "ready" && paged.retries === 0 && messagesNotice(paged) === "5 found" &&
          paged.matchIds.join() === [1, 2, 3, 4, 5].map((n) => `hit-reboot-${n}`).join() &&
          paged.more.length === 0 && paged.active === "slackMessagesSearchInput",
        JSON.stringify({
          interrupted: {
            status: interrupted.status,
            notice: messagesNotice(interrupted),
            retries: interrupted.retries,
            more: interrupted.more,
            matchIds: interrupted.matchIds,
          },
          again: { status: again.status, notice: messagesNotice(again), matchIds: again.matchIds, more: again.more },
          paged: { status: paged.status, notice: messagesNotice(paged), matchIds: paged.matchIds, more: paged.more },
          deadCursorCalls,
          calls,
        }),
      );
    });

    const scrollKeepCheck =
      "a data-only re-render keeps a hand-scrolled hit list in place, and ArrowDown brings the selection back";
    await searchCase([scrollKeepCheck], async () => {
      const plentyHits = Array.from({ length: 30 }, (_, n) =>
        betaHit(`hit-plenty-${n}`, `17100005${String(10 + n).padStart(2, "0")}.000100`, `Plenty of results, number ${n}`));
      mock.setSearchReply((call) => (call.query === "plenty" ? searchPage(plentyHits) : null));
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("plenty", { delay: 30 });
      await waitForCalls(1, start, "the plenty search");
      await page.waitForFunction(() => document.querySelectorAll(
        "#slackMessagesSearchResults .slack-messages-search-message",
      ).length === 30, { timeout: 4000 });
      await sleep(400); // any reveal of the first selection has finished
      const listState = () => page.evaluate(() => {
        const list = document.querySelector("#slackMessagesSearchResults");
        const selected = list.querySelector(".search-result.selected");
        const listRect = list.getBoundingClientRect();
        const rowRect = selected?.getBoundingClientRect();
        return {
          scrollTop: list.scrollTop,
          maxScroll: list.scrollHeight - list.clientHeight,
          selectedVisible: Boolean(rowRect && rowRect.top >= listRect.top - 1 && rowRect.bottom <= listRect.bottom + 1),
          selectedIndex: selected ? [...list.children].indexOf(selected) : -1,
          rebuilt: !list.firstElementChild?.dataset.probeStale,
          active: document.activeElement?.id || null,
        };
      });
      await page.evaluate(() => {
        const list = document.querySelector("#slackMessagesSearchResults");
        list.scrollTo({ top: list.scrollHeight, behavior: "instant" });
      });
      await sleep(150);
      const scrolled = await listState();
      await page.evaluate(() => {
        const list = document.querySelector("#slackMessagesSearchResults");
        list.firstElementChild.dataset.probeStale = "1";
        window.dispatchEvent(new CustomEvent("slack:conversations-changed"));
      });
      await sleep(700); // a smooth scrollIntoView back to the selection would have run by now
      const rerendered = await listState();
      await page.keyboard.press("ArrowDown");
      let arrowed = await listState();
      const arrowAt = Date.now();
      while (!arrowed.selectedVisible && Date.now() - arrowAt < 2000) {
        await sleep(50);
        arrowed = await listState();
      }
      record(
        scrollKeepCheck,
        scrolled.maxScroll > 300 && scrolled.scrollTop > 300 && !scrolled.selectedVisible &&
          rerendered.rebuilt && Math.abs(rerendered.scrollTop - scrolled.scrollTop) <= 2 &&
          !rerendered.selectedVisible && rerendered.selectedIndex === scrolled.selectedIndex &&
          arrowed.selectedVisible && arrowed.selectedIndex !== scrolled.selectedIndex &&
          arrowed.scrollTop < scrolled.scrollTop && arrowed.active === "slackMessagesSearchInput",
        JSON.stringify({ scrolled, rerendered, arrowed }),
      );
    });

    const coverageCheck =
      "partial search coverage reads public channels only beside the count; full coverage reads the bare count";
    const coverageCaseCheck =
      "partial search coverage lowercases only its first letter, so DMs keeps its capitals mid-sentence";
    await searchCase([coverageCheck, coverageCaseCheck], async () => {
      const partial = {
        coverage: "Public channels",
        missingScopes: ["search:read.private", "search:read.im", "search:read.mpim"],
        channelTypes: ["public_channel"],
      };
      const full = {
        coverage: "Public channels, private channels, DMs, group DMs",
        missingScopes: [],
        channelTypes: ["public_channel", "private_channel", "im", "mpim"],
      };
      const noGroupDms = {
        coverage: "Public channels, private channels, DMs",
        missingScopes: ["search:read.mpim"],
        channelTypes: ["public_channel", "private_channel", "im"],
      };
      mock.setSearchReply((call) => {
        if (call.query === "publiconly") return searchPage([], null, partial);
        if (call.query === "nogroupdms") return searchPage([], null, noGroupDms);
        if (call.query === "publichit") {
          return searchPage([hit("hit-public", { conversationId: "C1", ts: "1710000110.000100" },
            "Publichit from a public channel", { conversationName: "alpha" })], null, partial);
        }
        if (call.query === "fullcover") return searchPage([], null, full);
        return null;
      });
      await openOverlay();
      const notices = {};
      for (const query of ["publiconly", "publichit", "fullcover", "nogroupdms"]) {
        const start = mock.searchCalls.length;
        await setQuery(query);
        await waitForCalls(1, start, `the ${query} search`);
        await page.waitForFunction((value) => {
          const search = window.__slackMessages.state.searchMessages;
          return search?.query === value && search.status === "ready";
        }, { timeout: 4000 }, query);
        await settle();
        notices[query] = messagesNotice(await overlaySnapshot());
      }
      record(
        coverageCheck,
        notices.publiconly === "No messages match · public channels only" &&
          notices.publichit === "1 found · public channels only" &&
          notices.fullcover === "No messages match",
        JSON.stringify(notices),
      );
      record(
        coverageCaseCheck,
        notices.nogroupdms === "No messages match · public channels, private channels, DMs only",
        JSON.stringify({ nogroupdms: notices.nogroupdms }),
      );
    });

    const ancientCheck =
      "Enter on a channel hit past 20 history pages stops at 20 and shows a visible notice that opens it in Slack";
    await searchCase([ancientCheck], async () => {
      const ancientTs = "1709990000.000100";
      const ancientHit = hit("hit-ancient", { conversationId: "C6", ts: ancientTs },
        "Ancient decision recorded long ago", { conversationName: "channel-06" });
      mock.setSearchReply((call) => (call.query === "ancient" ? searchPage([ancientHit]) : null));
      await page.evaluate(() => {
        window.__probeOpened = [];
        window.open = (...args) => {
          window.__probeOpened.push(args.map((arg) => String(arg)));
          return null;
        };
        // The notice asks for the desktop app first; answered "no app" here,
        // so the permalink fallback is what opens.
        window.__probeSlackOpenPosts = [];
        if (!window.__probeSlackOpenStubbed) {
          window.__probeSlackOpenStubbed = true;
          const fetchBeforeStub = window.fetch;
          window.fetch = (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            const method = String(init?.method || input?.method || "GET").toUpperCase();
            if (method === "POST" && new URL(raw, window.location.href).pathname === "/api/slack/open") {
              window.__probeSlackOpenPosts.push(typeof init?.body === "string" ? init.body : null);
              return Promise.resolve(new Response(
                JSON.stringify({ ok: false, error: "Slack desktop app isn't available." }),
                { status: 200, headers: { "content-type": "application/json" } },
              ));
            }
            return fetchBeforeStub(input, init);
          };
        }
        window.__probeAnnouncements = [];
        if (!window.__probeLiveObserver) {
          const live = document.querySelector("#slackMessagesLive");
          window.__probeLiveObserver = new MutationObserver(() => {
            if (live.textContent) window.__probeAnnouncements.push(live.textContent);
          });
          window.__probeLiveObserver.observe(live, { childList: true, characterData: true, subtree: true });
        }
      });
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("ancient", { delay: 30 });
      await waitForCalls(1, start, "the ancient search");
      await waitForResultsText("recorded long ago");
      await selectMessage("recorded long ago");
      const requestStart = mock.requests.length;
      const historyReads = () => mock.requests.slice(requestStart).filter((request) =>
        request.method === "GET" && request.pathname === "/api/slack/messages/conversations/C6/history" &&
        !request.search.includes("cached=1"));
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C6" && view.pendingTargetTs === null && !view.loading &&
          view.mutationEl && !view.mutationEl.hidden;
      }, { timeout: 30000 });
      await sleep(500); // a walk past the budget would have read another page by now
      const shown = await page.evaluate((ts) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const notice = view.mutationEl;
        const rect = notice.getBoundingClientRect();
        const style = getComputedStyle(notice);
        const action = notice.querySelector(".slack-message-mutation-action");
        const actionRect = action?.getBoundingClientRect();
        return {
          overlayHidden: document.querySelector("#slackMessagesSearchOverlay").hidden,
          ref: view.ref,
          loadedPageCount: view.loadedPageCount,
          nextCursor: view.nextCursor,
          targetLoaded: view.messages.some((item) => item.ts === ts),
          inWindow: view.element.contains(notice),
          className: notice.className,
          hidden: notice.hidden,
          display: style.display,
          visibility: style.visibility,
          onScreen: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight,
          text: notice.firstElementChild?.textContent ?? null,
          actionText: action?.textContent ?? null,
          actionPoint: actionRect
            ? { x: actionRect.left + actionRect.width / 2, y: actionRect.top + actionRect.height / 2 }
            : null,
          announcements: window.__probeAnnouncements.slice(),
        };
      }, ancientTs);
      const reads = historyReads();
      const olderReads = reads.filter((request) => request.search.includes("cursor="));
      if (shown.actionPoint) await page.mouse.click(shown.actionPoint.x, shown.actionPoint.y);
      await settle();
      await page.waitForFunction(() => window.__probeOpened.length > 0, { timeout: 3000 }).catch(() => {});
      const opened = await page.evaluate(() => window.__probeOpened.slice());
      const appPosts = await page.evaluate(() => window.__probeSlackOpenPosts.slice());
      record(
        ancientCheck,
        shown.overlayHidden && shown.ref.conversationId === "C6" && !shown.ref.threadTs && !shown.targetLoaded &&
          reads.length <= 20 && olderReads.length >= 19 && shown.loadedPageCount === 20 && Boolean(shown.nextCursor) &&
          historyReads().length === reads.length &&
          shown.inWindow && /\bis-unknown\b/.test(shown.className) && !shown.hidden &&
          shown.display !== "none" && shown.visibility !== "hidden" && shown.onScreen &&
          shown.text === "That message is older than the history loaded here." &&
          shown.actionText === "Open in Slack ↗" &&
          appPosts.length === 1 &&
          appPosts[0] === JSON.stringify({ conversationId: "C6", ts: ancientTs }) &&
          opened.length === 1 && opened[0][0] === ancientHit.permalink &&
          !shown.announcements.some((text) => /no longer available/.test(text)),
        JSON.stringify({
          shown: { ...shown, actionPoint: undefined },
          reads: reads.length,
          olderReads: olderReads.length,
          lastRead: reads.at(-1)?.search ?? null,
          appPosts,
          opened,
        }),
      );
    });

    const notificationWalkCheck =
      "a notification open of a message missing from history still walks 100 pages and only announces the miss";
    await searchCase([notificationWalkCheck], async () => {
      const lostTs = "1709990000.000200";
      await page.evaluate(() => {
        window.__probeAnnouncements = [];
      });
      const requestStart = mock.requests.length;
      await page.evaluate((ts) => {
        void window.__slackMessages.openAt({ conversationId: "C7", ts });
        return true;
      }, lostTs);
      await page.waitForFunction((ts) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C7" && view.pendingTargetTs === null && !view.loading &&
          !view.openingRefreshPending && view.loadedPageCount > 1 && !view.messages.some((item) => item.ts === ts);
      }, { timeout: 60000 }, lostTs);
      await sleep(500);
      const walked = await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return {
          loadedPageCount: view.loadedPageCount,
          nextCursor: view.nextCursor,
          noticeShown: Boolean(view.mutationEl && !view.mutationEl.hidden),
          noticeText: view.mutationEl?.textContent || "",
          announcements: window.__probeAnnouncements.slice(),
        };
      });
      const reads = mock.requests.slice(requestStart).filter((request) =>
        request.method === "GET" && request.pathname === "/api/slack/messages/conversations/C7/history" &&
        !request.search.includes("cached=1"));
      record(
        notificationWalkCheck,
        walked.loadedPageCount === 100 && reads.length === 100 && Boolean(walked.nextCursor) &&
          !walked.noticeText.includes("older than the history") &&
          walked.announcements.includes("That Slack message is no longer available in the loaded history"),
        JSON.stringify({ ...walked, reads: reads.length }),
      );
    });

    // The master window gave up on a search hit: its target cleared and the
    // "older than" notice is up.
    const waitForTargetNotice = (conversationId) => page.waitForFunction((id) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.ref.conversationId === id && view.pendingTargetTs === null && !view.loading &&
        view.mutationEl && !view.mutationEl.hidden &&
        view.mutationEl.textContent.includes("older than the history");
    }, { timeout: 30000 }, conversationId);
    const noticeState = () => page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const notice = view.mutationEl;
      return {
        ref: view.ref,
        loadedPageCount: view.loadedPageCount,
        selectedMessageId: view.selectedMessageId ?? null,
        hidden: notice?.hidden ?? null,
        text: notice?.firstElementChild?.textContent ?? "",
        actions: [...(notice?.querySelectorAll(".slack-message-mutation-action") || [])]
          .map((action) => action.textContent),
      };
    });

    const staleNoticeCheck =
      "opening a recent hit in the window that gave up on an older one drops the older one's notice and its Open in Slack";
    await searchCase([staleNoticeCheck], async () => {
      mock.setHistoryPager("C9", endlessHistory("C9", 3));
      const oldHit = hit("hit-revisit-old", { conversationId: "C9", ts: "1709990000.000300" },
        "Revisit the ancient decision", { conversationName: "channel-09" });
      // The newest row of the C9 history's first page, so it is already loaded.
      const recentTs = "1709999000.000100";
      const recentId = `C9:${recentTs}`;
      const recentHit = hit("hit-revisit-recent", { conversationId: "C9", ts: recentTs },
        "Revisit the recent follow-up", { conversationName: "channel-09" });
      mock.setSearchReply((call) => (call.query === "revisit" ? searchPage([oldHit, recentHit]) : null));
      const openRevisitHit = async (fragment) => {
        await openOverlay();
        const start = mock.searchCalls.length;
        await page.keyboard.type("revisit", { delay: 30 });
        await waitForCalls(1, start, "the revisit search");
        await waitForResultsText(fragment);
        await selectMessage(fragment);
        await page.keyboard.press("Enter");
      };
      await openRevisitHit("ancient decision");
      await waitForTargetNotice("C9");
      const before = await noticeState();
      await openRevisitHit("recent follow-up");
      await page.waitForFunction((id) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return document.querySelector("#slackMessagesSearchOverlay").hidden &&
          view?.ref.conversationId === "C9" && view.pendingTargetTs === null && !view.loading &&
          view.selectedMessageId === id &&
          view.timelineEl.querySelector(`.slack-message-row[data-message-id="${id}"].is-selected`);
      }, { timeout: 10000 }, recentId);
      await sleep(300);
      await settle();
      const after = await noticeState();
      record(
        staleNoticeCheck,
        before.ref.conversationId === "C9" && before.loadedPageCount === 20 && before.hidden === false &&
          before.text === "That message is older than the history loaded here." &&
          before.actions.join() === "Open in Slack ↗" &&
          after.ref.conversationId === "C9" && after.selectedMessageId === recentId &&
          after.hidden === true && !after.text.includes("older than") && after.actions.length === 0,
        JSON.stringify({ before, after }),
      );
    });

    const lockedNoticeCheck =
      "an abandoned search hit only announces itself and never covers a write's Retry refresh notice";
    await searchCase([lockedNoticeCheck], async () => {
      mock.setHistoryPager("C10", endlessHistory("C10", 3));
      const recentTs = "1709999000.000100";
      const recentId = `C10:${recentTs}`;
      const recentHit = hit("hit-locked-recent", { conversationId: "C10", ts: recentTs },
        "Locked channel recent note", { conversationName: "channel-10" });
      const oldHit = hit("hit-locked-old", { conversationId: "C10", ts: "1709990000.000500" },
        "Locked channel ancient note", { conversationName: "channel-10" });
      mock.setSearchReply((call) => (call.query === "locked" ? searchPage([recentHit, oldHit]) : null));
      const openLockedHit = async (fragment) => {
        await openOverlay();
        const start = mock.searchCalls.length;
        await page.keyboard.type("locked", { delay: 30 });
        await waitForCalls(1, start, "the locked search");
        await waitForResultsText(fragment);
        await selectMessage(fragment);
        await page.keyboard.press("Enter");
      };
      await openLockedHit("recent note");
      await page.waitForFunction((id) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C10" && view.pendingTargetTs === null && !view.loading &&
          view.selectedMessageId === id;
      }, { timeout: 10000 }, recentId);
      // A send whose outcome is unknown and whose refresh failed: its Retry
      // refresh is the only way to unlock the conversation.
      await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        view.mutation = {
          kind: "unknown",
          message: "Send outcome unknown. Retry refresh before sending again.",
          actionLabel: "Retry refresh",
          onAction: () => {},
          dismissible: false,
          probeLocked: true,
        };
        window.__probeAnnouncements = [];
      });
      await openLockedHit("ancient note");
      await page.waitForFunction(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C10" && view.pendingTargetTs === null && !view.loading &&
          view.loadedPageCount === 20;
      }, { timeout: 30000 });
      await sleep(300);
      await settle();
      const kept = await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const notice = view.mutationEl;
        const result = {
          lockedKept: view.mutation?.probeLocked === true,
          hidden: notice?.hidden ?? null,
          text: notice?.firstElementChild?.textContent ?? "",
          actions: [...(notice?.querySelectorAll(".slack-message-mutation-action") || [])]
            .map((action) => action.textContent),
          announcements: window.__probeAnnouncements.slice(),
        };
        view.mutation = null;
        return result;
      });
      record(
        lockedNoticeCheck,
        kept.lockedKept && kept.hidden === false &&
          kept.text === "Send outcome unknown. Retry refresh before sending again." &&
          kept.actions.join() === "Retry refresh" &&
          kept.announcements.includes("That message is older than the history loaded here."),
        JSON.stringify(kept),
      );
    });

    // Last: the cold open reloads this page.
    const forgetTargetCheck =
      "a search hit the window gave up on is not kept as the last-viewed target, in memory or in saved preferences";
    const coldOpenCheck =
      "the next cold open of Messages after an abandoned search hit opens its conversation without walking history";
    await searchCase([forgetTargetCheck, coldOpenCheck], async () => {
      // Pages taller than the window, so the viewport the reload saves sits in
      // page one: any older read on the cold open is a walk toward a target.
      mock.setHistoryPager("C8", endlessHistory("C8", 20));
      const forgottenHit = hit("hit-forgotten", { conversationId: "C8", ts: "1709990000.000400" },
        "Forgotten milestone from long ago", { conversationName: "channel-08" });
      mock.setSearchReply((call) => (call.query === "forgotten" ? searchPage([forgottenHit]) : null));
      await openOverlay();
      const start = mock.searchCalls.length;
      await page.keyboard.type("forgotten", { delay: 30 });
      await waitForCalls(1, start, "the forgotten search");
      await waitForResultsText("milestone from long ago");
      await selectMessage("milestone from long ago");
      await page.keyboard.press("Enter");
      await waitForTargetNotice("C8");
      const abandoned = await noticeState();
      await sleep(500); // past the 160ms preference save delay
      const remembered = await page.evaluate(() => {
        let preferences = null;
        try {
          preferences = JSON.parse(localStorage.getItem("report-viewer-slack-messages-v1") || "null");
        } catch {}
        const state = window.__slackMessages.state;
        const timeline = state.viewsById[state.windows.masterId].timelineEl;
        return {
          memory: state.lastViewedRef,
          saved: preferences?.lastViewedRef ?? null,
          resume: (preferences?.resumePositions || []).find((position) =>
            position.ref?.conversationId === "C8") || null,
          distanceFromBottom: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
        };
      });
      record(
        forgetTargetCheck,
        abandoned.ref.conversationId === "C8" && abandoned.loadedPageCount === 20 &&
          remembered.memory?.conversationId === "C8" && !remembered.memory.threadTs && !remembered.memory.ts &&
          remembered.saved?.conversationId === "C8" && !remembered.saved.threadTs && !remembered.saved.ts,
        JSON.stringify({ abandoned, remembered }),
      );

      // A cold open (reload, then Messages) starts from the saved preferences;
      // a kept target would walk up to 100 pages back toward it again.
      const requestStart = mock.requests.length;
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
      // What this cold open reads: the preferences the reload's pagehide saved.
      const coldPreferences = await page.evaluate(() => {
        let preferences = null;
        try {
          preferences = JSON.parse(localStorage.getItem("report-viewer-slack-messages-v1") || "null");
        } catch {}
        return {
          lastViewedRef: preferences?.lastViewedRef ?? null,
          resume: (preferences?.resumePositions || []).find((position) =>
            position.ref?.conversationId === "C8") || null,
        };
      });
      await page.evaluate(() => {
        if (!window.__slackMessages.state.open) window.__slackMessages.open();
      });
      // The first sight of the reopened window: a kept target is set
      // synchronously when the window opens, and only a walk clears it.
      const firstSight = await (await page.waitForFunction(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view ? { ref: view.ref, pendingTargetTs: view.pendingTargetTs, pendingResume: Boolean(view.pendingResume) } : null;
      }, { timeout: 15000 })).jsonValue();
      await page.waitForFunction(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return state.open && view?.ref.conversationId === "C8" && view.hasLoaded;
      }, { timeout: 15000 });
      // Settled, or still walking when the wait ends: the reads below tell which.
      await page.waitForFunction(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return !view.loading && !view.openingRefreshPending && view.pendingTargetTs === null;
      }, { timeout: 10000 }).catch(() => {});
      await sleep(1000); // a walk toward a kept target reads its pages back to back
      const reopened = await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return {
          ref: view.ref,
          pendingTargetTs: view.pendingTargetTs,
          loadedPageCount: view.loadedPageCount,
          loading: view.loading,
          lastViewedRef: state.lastViewedRef,
        };
      });
      const reads = mock.requests.slice(requestStart).filter((request) =>
        request.method === "GET" && request.pathname === "/api/slack/messages/conversations/C8/history" &&
        !request.search.includes("cached=1"));
      const olderReads = reads.filter((request) => request.search.includes("cursor="));
      record(
        coldOpenCheck,
        coldPreferences.lastViewedRef?.conversationId === "C8" && !coldPreferences.lastViewedRef.ts &&
          firstSight.ref?.conversationId === "C8" && firstSight.pendingTargetTs === null &&
          reopened.ref.conversationId === "C8" && reopened.pendingTargetTs === null && !reopened.loading &&
          reopened.loadedPageCount === 1 && reads.length >= 1 && olderReads.length === 0,
        JSON.stringify({
          coldPreferences,
          firstSight,
          reopened,
          reads: reads.map((request) => request.search),
        }),
      );
    });
  } catch (error) {
    record("message search probe completed without a harness error", false, error.stack || error.message);
  } finally {
    await context.close();
  }
}

// Every Messages "Open in Slack" goes app-first (plugins/slack/client/legacy/slack-app-open.js):
// an unmodified click POSTs its exact target to /api/slack/open and opens the
// https href only when that answer is not a 2xx { ok: true }. A Notion page
// linked in message text does the same through /api/notion/open (the notion
// plugin's client, which slack-message-render.js reaches through the FE host's
// links registry; macOS only, on here through its _LOG seam, and with its
// client dropped the link is plain again). Both routes are answered IN PAGE
// (window.fetch stub), so no request reaches the server's open routes and
// nothing can launch Slack or Notion; a window-level click listener, the
// last one to run, records whether the app-first handler took the click and
// then cancels the navigation so no tab ever opens.
async function probeSlackAppOpen(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  const threadRootTs = UNSUBSCRIBED_THREAD_ROOT_TS;
  const replyTs = "1710000023.000200";
  mock.appendThreadReply("C1", threadRootTs, message("C1", 23, {
    id: `C1:${replyTs}`,
    ts: replyTs,
    threadTs: threadRootTs,
    text: "Reply opened in the desktop app",
    displayText: "Reply opened in the desktop app",
  }));
  // Same-workspace permalinks in C9's text: a channel message, a thread
  // reply, a channel the reader cannot read (channel-only, no message) and a
  // message older than any page budget; then a lookalike host and a plain link.
  const betaTs = "1710000105.000100";
  const messagePermalink = `https://browser-probe.slack.com/archives/C2/p${betaTs.replace(".", "")}`;
  const threadPermalink =
    `https://browser-probe.slack.com/archives/C1/p${replyTs.replace(".", "")}?thread_ts=${threadRootTs}&cid=C1`;
  const gonePermalink = "https://browser-probe.slack.com/archives/CGONE";
  const ancientTs = "1709990000.000100";
  const ancientPermalink = `https://browser-probe.slack.com/archives/C6/p${ancientTs.replace(".", "")}`;
  const lookalikePermalink = "https://browser-probe.slack.com.evil.test/archives/C2/p1710000105000100";
  // Notion: a page (its id ends the last segment) goes to the app; a help page
  // and a lookalike host stay plain links.
  const notionPageUrl = "https://www.notion.so/acme/Launch-plan-0123456789abcdef0123456789abcdef?pvs=4";
  const notionHelpUrl = "https://www.notion.so/help/guides";
  const notionLookalikeUrl = "https://www.notion.so.evil.test/acme/Plan-0123456789abcdef0123456789abcdef";
  const linkText =
    "See the beta message, the alpha thread, the gone channel, the ancient decision, the lookalike and the outside page" +
    ", then the launch plan, the notion help and the notion lookalike";
  const span = (label, url) => ({
    start: linkText.indexOf(label),
    end: linkText.indexOf(label) + label.length,
    url,
  });
  mock.setHistoryPager("C9", () => ({
    messages: [message("C9", 900, {
      text: linkText,
      displayText: linkText,
      displayLinks: [
        span("beta message", messagePermalink),
        span("alpha thread", threadPermalink),
        span("gone channel", gonePermalink),
        span("ancient decision", ancientPermalink),
        span("lookalike", lookalikePermalink),
        span("outside page", LINK_URL),
        span("launch plan", notionPageUrl),
        span("notion help", notionHelpUrl),
        span("notion lookalike", notionLookalikeUrl),
      ],
    })],
    nextCursor: null,
  }));
  mock.failHistoryReads("CGONE", 404, { error: "Channel not found", code: "channel_not_found" });
  // C6 never reaches the ancient message: every page has an older cursor.
  mock.setHistoryPager("C6", (cursor) => {
    const pageIndex = cursor ? Number(cursor.slice(cursor.lastIndexOf("-") + 1)) : 0;
    return {
      messages: Array.from({ length: 3 }, (_, index) =>
        message("C6", -1000 - pageIndex * 10 - (2 - index))),
      nextCursor: `endless-C6-${pageIndex + 1}`,
    };
  });
  try {
    await page.evaluateOnNewDocument(() => {
      const probe = {
        posts: [],
        notionPosts: [],
        opened: [],
        clicks: [],
        answer: { status: 200, payload: { ok: true } },
      };
      window.__slackAppOpenProbe = probe;
      const realFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const raw = typeof input === "string" ? input : input?.url || "";
        const method = String(init?.method || input?.method || "GET").toUpperCase();
        const url = new URL(raw, window.location.href);
        if (method === "POST" && (url.pathname === "/api/slack/open" || url.pathname === "/api/notion/open")) {
          (url.pathname === "/api/slack/open" ? probe.posts : probe.notionPosts).push({
            body: typeof init?.body === "string" ? init.body : null,
            contentType: new Headers(init?.headers || {}).get("content-type"),
          });
          const { status, payload } = probe.answer;
          return Promise.resolve(new Response(JSON.stringify(payload), {
            status,
            headers: { "content-type": "application/json" },
          }));
        }
        return realFetch(input, init);
      };
      window.open = (...args) => {
        probe.opened.push(args.map((arg) => String(arg)));
        return null;
      };
      window.addEventListener("click", (event) => {
        const link = event.target?.closest?.("a[href]");
        if (!link) return;
        probe.clicks.push({ href: link.href, defaultPrevented: event.defaultPrevented });
        event.preventDefault();
      });
    });
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(`app-open: ${error.message}`));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") ||
        (url.pathname.startsWith("/api/slack/notifications") &&
          url.pathname !== "/api/slack/notifications/stream")
      )) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`app-open mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });

    const viewReady = (ref) => page.waitForFunction((target) => {
      const view = Object.values(window.__slackMessages.state.viewsById).find((item) =>
        item.ref.conversationId === target.conversationId &&
        (item.ref.threadTs || null) === (target.threadTs || null));
      return Boolean(view?.hasLoaded && !view.loading && !view.openingRefreshPending &&
        view.element?.isConnected);
    }, { timeout: 10000 }, ref);
    const reset = (answer = { status: 200, payload: { ok: true } }) => page.evaluate((next) => {
      const probe = window.__slackAppOpenProbe;
      probe.posts.length = 0;
      probe.notionPosts.length = 0;
      probe.opened.length = 0;
      probe.clicks.length = 0;
      probe.answer = next;
    }, answer);
    const snapshot = () => page.evaluate(() => structuredClone({
      posts: window.__slackAppOpenProbe.posts,
      notionPosts: window.__slackAppOpenProbe.notionPosts,
      opened: window.__slackAppOpenProbe.opened,
      clicks: window.__slackAppOpenProbe.clicks,
    }));
    // A synthetic click (modifiers via `init`) on the element `selector` names
    // inside the window showing `ref`; returns the element's link attributes.
    const clickIn = (ref, selector, init = {}) => page.evaluate((target, sel, eventInit) => {
      const view = Object.values(window.__slackMessages.state.viewsById).find((item) =>
        item.ref.conversationId === target.conversationId &&
        (item.ref.threadTs || null) === (target.threadTs || null));
      const element = view?.element?.querySelector(sel);
      if (!element) return null;
      element.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        view: window,
        ...eventInit,
      }));
      return {
        href: element.href || null,
        target: element.getAttribute("target"),
        rel: element.getAttribute("rel"),
      };
    }, ref, selector, init);
    // The POST is async; give a fallback window.open the same beat to land.
    const settleOpen = async (posts) => {
      await page.waitForFunction(
        (count) => window.__slackAppOpenProbe.posts.length >= count,
        { timeout: 3000 },
        posts,
      ).catch(() => {});
      await sleep(150);
      return snapshot();
    };
    const settleNotion = async () => {
      await page.waitForFunction(
        () => window.__slackAppOpenProbe.notionPosts.length >= 1,
        { timeout: 3000 },
      ).catch(() => {});
      await sleep(150);
      return snapshot();
    };
    const exact = (post, body) =>
      post?.body === JSON.stringify(body) && post.contentType === "application/json";
    // Where the window showing `ref` sits, and what it has selected.
    const windowFor = (ref) => page.evaluate((target) => {
      const state = window.__slackMessages.state;
      const entry = Object.entries(state.viewsById).find(([, item]) =>
        item.ref.conversationId === target.conversationId &&
        (item.ref.threadTs || null) === (target.threadTs || null));
      if (!entry) return null;
      const [id, view] = entry;
      return {
        isMaster: state.windows.masterId === id,
        peerIndex: state.windows.orderedPeerIds.indexOf(id),
        active: state.windows.activeId === id,
        selectedMessageId: view.selectedMessageId,
        pendingTargetTs: view.pendingTargetTs,
      };
    }, ref);
    // The window showing `ref` has walked to `messageId` and selected it.
    const targetSelected = (ref, messageId) => page.waitForFunction((target, id) => {
      const view = Object.values(window.__slackMessages.state.viewsById).find((item) =>
        item.ref.conversationId === target.conversationId &&
        (item.ref.threadTs || null) === (target.threadTs || null));
      return Boolean(view && !view.loading && view.pendingTargetTs === null &&
        view.selectedMessageId === id &&
        view.timelineEl?.querySelector(`.slack-message-row[data-message-id="${id}"].is-selected`));
    }, { timeout: 10000 }, ref, messageId).then(() => true, () => false);

    // Self-test: the stub sees a POST, so every "no POST" below is meaningful.
    await reset();
    await page.evaluate(() => fetch("/api/slack/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));
    const selfTest = await snapshot();
    record(
      "app-open stub: a direct POST /api/slack/open is recorded and answered in page",
      selfTest.posts.length === 1 && selfTest.posts[0].body === "{}",
      JSON.stringify(selfTest),
    );

    const c1 = { conversationId: "C1" };
    await page.evaluate(() => window.__slackMessages.openAt({ conversationId: "C1" }));
    await viewReady(c1);
    const plainTs = "1710000018.000100";
    const plainLink = `.slack-message-row[data-message-id="C1:${plainTs}"] .slack-message-open-slack`;
    const plainHref = `https://browser-probe.slack.com/archives/C1/p${plainTs.replace(".", "")}`;

    // A real (trusted) click, the path a reader takes.
    await reset();
    await page.click(`#slackMessagesMaster ${plainLink}`);
    const trusted = await settleOpen(1);
    const plainAttrs = await page.$eval(`#slackMessagesMaster ${plainLink}`, (link) => ({
      href: link.href,
      target: link.getAttribute("target"),
      rel: link.getAttribute("rel"),
    }));
    record(
      "an unmodified click on Open in Slack POSTs its exact message and opens no tab when the app takes it",
      trusted.posts.length === 1 &&
        exact(trusted.posts[0], { conversationId: "C1", ts: plainTs }) &&
        trusted.opened.length === 0 &&
        trusted.clicks.length === 1 && trusted.clicks[0].defaultPrevented === true &&
        plainAttrs.href === plainHref && plainAttrs.target === "_blank" &&
        plainAttrs.rel === "noopener noreferrer",
      JSON.stringify({ trusted, plainAttrs }),
    );

    const fallbacks = {};
    for (const [label, answer] of [
      ["ok:false", { status: 200, payload: { ok: false, error: "Slack desktop app isn't available." } }],
      ["404", { status: 404, payload: { error: "Not found" } }],
      ["500", { status: 500, payload: { ok: true } }],
    ]) {
      await reset(answer);
      await clickIn(c1, plainLink);
      fallbacks[label] = await settleOpen(1);
    }
    record(
      "a non-ok answer (ok:false, an older server's 404, a 5xx) opens the exact https href in a new tab",
      Object.values(fallbacks).every((result) =>
        result.posts.length === 1 &&
          exact(result.posts[0], { conversationId: "C1", ts: plainTs }) &&
          result.opened.length === 1 &&
          JSON.stringify(result.opened[0]) ===
            JSON.stringify([plainHref, "_blank", "noopener,noreferrer"])),
      JSON.stringify(fallbacks),
    );

    await reset();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      await clickIn(c1, plainLink, init);
    }
    const modified = await settleOpen(1);
    record(
      "a meta/ctrl/shift/alt click keeps the browser's own new-tab default and POSTs nothing",
      modified.posts.length === 0 && modified.opened.length === 0 &&
        modified.clicks.length === 4 &&
        modified.clicks.every((click) => click.href === plainHref && click.defaultPrevented === false),
      JSON.stringify(modified),
    );

    await reset();
    await clickIn(c1, `.slack-message-row[data-message-id="C1:${threadRootTs}"] .slack-message-open-slack`);
    const root = await settleOpen(1);
    record(
      "a thread root's Open in Slack names the root as its own thread",
      root.posts.length === 1 &&
        exact(root.posts[0], { conversationId: "C1", ts: threadRootTs, threadTs: threadRootTs }),
      JSON.stringify(root),
    );

    const sharedRowTs = "1710000026.000100";
    await reset();
    const sharedAttrs = await clickIn(
      c1,
      `.slack-message-row[data-message-id="C1:${sharedRowTs}"] .slack-message-shared-source`,
    );
    const shared = await settleOpen(1);
    const sharedWindow = await windowFor({ conversationId: "DPRIVATE" });
    record(
      "a shared message's source link opens the original conversation in Messages and POSTs nothing",
      sharedAttrs?.href === SHARED_PRIVATE_URL && sharedAttrs.target === "_blank" &&
        shared.posts.length === 0 && shared.opened.length === 0 &&
        shared.clicks.length === 1 && shared.clicks[0].defaultPrevented === true &&
        sharedWindow?.peerIndex === 0 && sharedWindow.active === true,
      JSON.stringify({ sharedAttrs, shared, sharedWindow }),
    );

    await reset();
    const fileAttrs = await clickIn(
      c1,
      `.slack-message-file[data-file-id="${PDF_FILE_ID}"] .slack-message-file-card`,
    );
    const file = await settleOpen(1);
    record(
      "a file card POSTs { fileId } and keeps its https permalink",
      fileAttrs?.href === `https://browser-probe.slack.com/files/UBROWSER/${PDF_FILE_ID}/quarterly-report.pdf` &&
        fileAttrs.target === "_blank" &&
        file.posts.length === 1 && exact(file.posts[0], { fileId: PDF_FILE_ID }) &&
        file.opened.length === 0,
      JSON.stringify({ fileAttrs, file }),
    );

    // The fixture's example.test link in C1 is foreign: a plain link.
    await reset();
    await clickIn(c1, `.slack-message-link[href="${LINK_URL}"]`);
    const c1Foreign = await settleOpen(1);

    const c9 = { conversationId: "C9" };
    const c2 = { conversationId: "C2" };
    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C9" }));
    await viewReady(c9);
    const linkIn = (url) => `.slack-message-link[href="${url}"]`;
    await reset();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      await clickIn(c9, linkIn(messagePermalink), init);
    }
    const modifiedInText = await settleOpen(1);
    const modifiedWindow = await windowFor(c2);
    record(
      "a modified click on a same-workspace permalink in message text keeps the browser's new tab: no window, no POST",
      modifiedInText.posts.length === 0 && modifiedInText.opened.length === 0 &&
        modifiedInText.clicks.length === 4 &&
        modifiedInText.clicks.every((click) => click.defaultPrevented === false) &&
        modifiedWindow === null,
      JSON.stringify({ modifiedInText, modifiedWindow }),
    );

    await reset();
    const inTextAttrs = await clickIn(c9, linkIn(messagePermalink));
    const inTextSelected = await targetSelected(c2, `C2:${betaTs}`);
    const inText = await snapshot();
    const inTextWindow = await windowFor(c2);
    record(
      "a same-workspace permalink in message text opens that exact message in Messages, beside the link's window, and POSTs nothing",
      inTextAttrs?.href === messagePermalink && inTextAttrs.target === "_blank" &&
        inTextSelected &&
        inText.posts.length === 0 && inText.opened.length === 0 &&
        inText.clicks.length === 1 && inText.clicks[0].defaultPrevented === true &&
        inTextWindow?.isMaster === false && inTextWindow.peerIndex === 0 && inTextWindow.active === true,
      JSON.stringify({ inTextAttrs, inTextSelected, inText, inTextWindow }),
    );

    const linkedThread = { conversationId: "C1", threadTs: threadRootTs };
    await reset();
    await clickIn(c9, linkIn(threadPermalink));
    const threadSelected = await targetSelected(linkedThread, `C1:${replyTs}`);
    const threadLink = await snapshot();
    const threadWindow = await windowFor(linkedThread);
    const c2After = await windowFor(c2);
    record(
      "a thread reply's permalink opens its thread at that reply, inserted beside the window the link was clicked in",
      threadSelected && threadLink.posts.length === 0 && threadLink.opened.length === 0 &&
        threadLink.clicks[0]?.defaultPrevented === true &&
        threadWindow?.peerIndex === 0 && threadWindow.active === true && c2After?.peerIndex === 1,
      JSON.stringify({ threadSelected, threadLink, threadWindow, c2After }),
    );

    await reset();
    await clickIn(c9, linkIn(lookalikePermalink));
    await clickIn(c9, linkIn(LINK_URL));
    const foreign = await settleOpen(1);
    record(
      "foreign and lookalike links in message text stay plain links",
      c1Foreign.posts.length === 0 && c1Foreign.clicks.length === 1 &&
        c1Foreign.clicks[0].defaultPrevented === false &&
        foreign.posts.length === 0 && foreign.opened.length === 0 &&
        foreign.clicks.length === 2 &&
        foreign.clicks.every((click) => click.defaultPrevented === false),
      JSON.stringify({ c1Foreign, foreign }),
    );

    // The notion plugin's client loaded (it is on here through its _LOG seam:
    // macOS only; elsewhere it is unavailable and a Notion link stays plain).
    const notionClient = await page.evaluate(async () => {
      await window.__plugins.ready();
      return window.__plugins.status().plugins.find((plugin) => plugin.id === "notion") ?? null;
    });
    if (process.platform === "darwin") {
      record("the notion plugin's client loaded (on through its _LOG seam)", notionClient?.state === "active",
        JSON.stringify(notionClient));
      const windowsBeforeNotion = await page.evaluate(() =>
        Object.keys(window.__slackMessages.state.viewsById).length);
      await reset();
      const notionAttrs = await clickIn(c9, linkIn(notionPageUrl));
      const notionApp = await settleNotion();
      const windowsAfterNotion = await page.evaluate(() =>
        Object.keys(window.__slackMessages.state.viewsById).length);
      record(
        "a Notion page in message text POSTs its exact URL to /api/notion/open and opens no tab or window when the app takes it",
        notionAttrs?.href === notionPageUrl && notionAttrs.target === "_blank" &&
          notionAttrs.rel === "noopener noreferrer" &&
          notionApp.notionPosts.length === 1 && exact(notionApp.notionPosts[0], { url: notionPageUrl }) &&
          notionApp.posts.length === 0 && notionApp.opened.length === 0 &&
          notionApp.clicks.length === 1 && notionApp.clicks[0].defaultPrevented === true &&
          windowsAfterNotion === windowsBeforeNotion,
        JSON.stringify({ notionAttrs, notionApp, windowsBeforeNotion, windowsAfterNotion }),
      );

      const notionFallbacks = {};
      for (const [label, answer] of [
        ["ok:false", { status: 200, payload: { ok: false, error: "Notion desktop app isn't available." } }],
        ["404", { status: 404, payload: { error: "Not found" } }],
        ["500", { status: 500, payload: { ok: true } }],
        ["503 (the plugin turned off since this page loaded: the host's stub)",
          { status: 503, payload: { ok: false, error: { code: "plugin_disabled", plugin: "notion", reason: "settings: off" } } }],
      ]) {
        await reset(answer);
        await clickIn(c9, linkIn(notionPageUrl));
        notionFallbacks[label] = await settleNotion();
      }
      record(
        "a non-ok Notion answer (ok:false, an older server's 404, a 5xx, the disabled plugin's 503) opens the exact https URL in a new tab",
        Object.values(notionFallbacks).every((result) =>
          result.notionPosts.length === 1 && exact(result.notionPosts[0], { url: notionPageUrl }) &&
            result.opened.length === 1 &&
            JSON.stringify(result.opened[0]) === JSON.stringify([notionPageUrl, "_blank", "noopener,noreferrer"])),
        JSON.stringify(notionFallbacks),
      );

      await reset();
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
        await clickIn(c9, linkIn(notionPageUrl), init);
      }
      await clickIn(c9, linkIn(notionPageUrl), { button: 1 });
      await clickIn(c9, linkIn(notionHelpUrl));
      await clickIn(c9, linkIn(notionLookalikeUrl));
      await sleep(300);
      const notionPlain = await snapshot();
      record(
        "a modified or middle click on a Notion page, a page-less Notion link and a lookalike host keep the browser's new tab and POST nothing",
        notionPlain.notionPosts.length === 0 && notionPlain.posts.length === 0 && notionPlain.opened.length === 0 &&
          notionPlain.clicks.length === 7 &&
          notionPlain.clicks.every((click) => click.defaultPrevented === false),
        JSON.stringify(notionPlain),
      );

      // The plugin off: its client never loads, so nothing in the links registry
      // takes the URL. Dropping its owner (what the loader does to a client that
      // fails to load) leaves the page in that state.
      const notionDropped = await page.evaluate(async (url) => {
        const { pluginHost } = await import("/js/core/plugin-host.js");
        const before = pluginHost.links.find(url)?.owner ?? null;
        const dropped = pluginHost.dropOwner("notion");
        return { before, dropped, after: pluginHost.links.find(url)?.owner ?? null };
      }, notionPageUrl);
      await reset();
      await clickIn(c9, linkIn(notionPageUrl));
      await sleep(300);
      const notionOff = await snapshot();
      record(
        "with the notion plugin off (no client registered) a Notion page link is a plain link: no POST, the browser's new tab",
        notionDropped.before === "notion" && notionDropped.after === null && notionDropped.dropped?.links === 1 &&
          notionOff.notionPosts.length === 0 && notionOff.opened.length === 0 &&
          notionOff.clicks.length === 1 && notionOff.clicks[0].defaultPrevented === false,
        JSON.stringify({ notionDropped, notionOff }),
      );

    } else {
      await reset();
      await clickIn(c9, linkIn(notionPageUrl));
      await sleep(300);
      const notionUnavailable = await snapshot();
      record(
        `off macOS the notion plugin is unavailable: no client, and a Notion page link keeps the browser's new tab`,
        notionClient === null && notionUnavailable.notionPosts.length === 0 && notionUnavailable.opened.length === 0 &&
          notionUnavailable.clicks.length === 1 && notionUnavailable.clicks[0].defaultPrevented === false,
        JSON.stringify({ notionClient, notionUnavailable }),
      );
    }

    const gone = { conversationId: "CGONE" };
    await reset();
    await clickIn(c9, linkIn(gonePermalink));
    const goneShown = await page.waitForFunction(() => {
      const view = Object.values(window.__slackMessages.state.viewsById)
        .find((item) => item.ref.conversationId === "CGONE");
      return Boolean(view?.absenceMessage &&
        view.timelineEl?.querySelector(".slack-message-state-open-slack"));
    }, { timeout: 10000 }).then(() => true, () => false);
    const goneState = await page.evaluate(() => {
      const view = Object.values(window.__slackMessages.state.viewsById)
        .find((item) => item.ref.conversationId === "CGONE");
      const state = view?.timelineEl?.querySelector(".slack-message-timeline-state");
      return {
        text: state?.firstChild?.textContent ?? null,
        action: state?.querySelector(".slack-message-state-open-slack")?.textContent ?? null,
      };
    });
    await reset();
    await clickIn(gone, ".slack-message-state-open-slack");
    const goneApp = await settleOpen(1);
    await reset({ status: 200, payload: { ok: false, error: "Slack desktop app isn't available." } });
    await clickIn(gone, ".slack-message-state-open-slack");
    const goneWeb = await settleOpen(1);
    record(
      "a link into a conversation the reader cannot read says so, with an Open in Slack ↗ that goes app-first",
      goneShown &&
        goneState.text === "This conversation is no longer available to the connected Slack user." &&
        goneState.action === "Open in Slack ↗" &&
        goneApp.posts.length === 1 && exact(goneApp.posts[0], { conversationId: "CGONE" }) &&
        goneApp.opened.length === 0 &&
        goneWeb.posts.length === 1 && goneWeb.opened.length === 1 &&
        JSON.stringify(goneWeb.opened[0]) ===
          JSON.stringify([gonePermalink, "_blank", "noopener,noreferrer"]),
      JSON.stringify({ goneShown, goneState, goneApp, goneWeb }),
    );

    const c6 = { conversationId: "C6" };
    await reset();
    await clickIn(c9, linkIn(ancientPermalink));
    const ancientShown = await page.waitForFunction(() => {
      const view = Object.values(window.__slackMessages.state.viewsById)
        .find((item) => item.ref.conversationId === "C6" && !item.ref.threadTs);
      return Boolean(view && view.pendingTargetTs === null && !view.loading &&
        view.mutationEl && !view.mutationEl.hidden);
    }, { timeout: 30000 }).then(() => true, () => false);
    const ancientState = await page.evaluate(() => {
      const view = Object.values(window.__slackMessages.state.viewsById)
        .find((item) => item.ref.conversationId === "C6" && !item.ref.threadTs);
      return {
        loadedPageCount: view?.loadedPageCount ?? null,
        nextCursor: view?.nextCursor ?? null,
        text: view?.mutationEl?.firstElementChild?.textContent ?? null,
        action: view?.mutationEl?.querySelector(".slack-message-mutation-action")?.textContent ?? null,
      };
    });
    await reset({ status: 200, payload: { ok: false, error: "Slack desktop app isn't available." } });
    await clickIn(c6, ".slack-message-mutation-action");
    const ancient = await settleOpen(1);
    record(
      "a link to a message past 20 history pages stops at 20 and offers it in Slack, the link's permalink as the web fallback",
      ancientShown && ancientState.loadedPageCount === 20 && Boolean(ancientState.nextCursor) &&
        ancientState.text === "That message is older than the history loaded here." &&
        ancientState.action === "Open in Slack ↗" &&
        ancient.posts.length === 1 && exact(ancient.posts[0], { conversationId: "C6", ts: ancientTs }) &&
        ancient.opened.length === 1 &&
        JSON.stringify(ancient.opened[0]) ===
          JSON.stringify([ancientPermalink, "_blank", "noopener,noreferrer"]),
      JSON.stringify({ ancientShown, ancientState, ancient }),
    );

    const thread = { conversationId: "C1", threadTs: threadRootTs };
    await page.evaluate((ref) => window.__slackMessages.openMaster(ref), thread);
    await viewReady(thread);
    await reset();
    const headerAttrs = await clickIn(thread, ".slack-message-window-open-slack");
    const header = await settleOpen(1);
    await reset();
    await clickIn(thread, `.slack-message-row[data-message-id="C1:${replyTs}"] .slack-message-open-slack`);
    const reply = await settleOpen(1);
    record(
      "a thread window's header Slack ↗ and a reply's Open in Slack POST the thread targets",
      headerAttrs?.href ===
        `https://browser-probe.slack.com/archives/C1/p${threadRootTs.replace(".", "")}?thread_ts=${threadRootTs}&cid=C1` &&
        header.posts.length === 1 &&
        exact(header.posts[0], { conversationId: "C1", ts: threadRootTs, threadTs: threadRootTs }) &&
        reply.posts.length === 1 &&
        exact(reply.posts[0], { conversationId: "C1", ts: replyTs, threadTs: threadRootTs }),
      JSON.stringify({ headerAttrs, header, reply }),
    );
  } finally {
    await context.close().catch(() => {});
  }
}

// The slack plugin's client (3.21) registers the `slack` opener and Messages
// after the core boot, in a fresh tab: a cold #open=slack: (an OS-push click)
// and a cold #open=wake: for a Slack watch wait for plugins:ready (the host's
// pendingOpen) rather than falling through or settling for the WAKE modal; and
// with the notifications feature off the chip stays hidden, while the push
// (since 5.19 the events socket's `slack` topic, never the SSE stream on this
// server) subscribes only for Messages' live hints (messages + realtime).
async function probeColdSlackOpen(browser, baseUrl, pageErrors) {
  const context = await browser.createBrowserContext();
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  const realConfig = await (await fetch(`${baseUrl}/api/config`)).json();
  // A fresh page: the client held `holdMs`, Slack's HTTP mocked, /api/config
  // optionally rewritten; it records the held count, acks and stream opens.
  const freshPage = async ({ holdMs = 0, features = null } = {}) => {
    const page = await context.newPage();
    const seen = { held: 0, acks: [], streams: 0 };
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    // Every topic the page subscribes on its events socket (5.19).
    await page.evaluateOnNewDocument(() => {
      window.__eventsSubscribed = [];
      const nativeSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function send(data) {
        try {
          const message = typeof data === "string" ? JSON.parse(data) : null;
          if (message?.type === "subscribe" && Array.isArray(message.topics)) window.__eventsSubscribed.push(...message.topics);
        } catch {
          /* not JSON */
        }
        return nativeSend.call(this, data);
      };
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === baseUrl && url.pathname === "/plugins/slack/client/index.js" && holdMs) {
        seen.held += 1;
        setTimeout(() => request.continue().catch(() => {}), holdMs);
      } else if (url.origin === baseUrl && url.pathname === "/api/config" && features) {
        const config = structuredClone(realConfig);
        const slack = config.plugins?.find((entry) => entry.id === "slack");
        if (slack) slack.features = { ...slack.features, ...features };
        request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(config) }).catch(() => {});
      } else if (url.origin === baseUrl && url.pathname === "/api/notifications/ack") {
        seen.acks.push(request.postData() || "");
        request.continue().catch(() => {});
      } else if (url.origin === baseUrl && url.pathname === "/api/slack/notifications/stream") {
        seen.streams += 1;
        request.continue().catch(() => {});
      } else if (url.origin === baseUrl && (
        url.pathname.startsWith("/api/slack/messages/") || url.pathname.startsWith("/api/slack/notifications")
      )) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`cold-open mock failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else if (url.origin !== baseUrl) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });
    return { page, seen };
  };
  const early = (page) => page.evaluate(async () => {
    const { pluginHost } = await import("/js/core/plugin-host.js");
    return {
      hash: location.hash,
      opener: Boolean(pluginHost.openers.get("slack")),
      ready: pluginHost.status().ready,
      loaded: Boolean(window.__slackMessages),
      messages: document.querySelector("#slackMessagesView")?.hidden === false,
      wake: document.querySelector("#wakeView")?.hidden === false,
    };
  });
  const landedAt = (page) => page.waitForFunction((targetId) => {
    const state = window.__slackMessages?.state;
    const view = state?.viewsById?.[state?.windows?.activeId];
    return state?.open && location.hash === "" && view?.ref.conversationId === "C5" && view.selectedMessageId === targetId;
  }, { timeout: 10000 }, `C5:${NOTIFICATION_FIRST_TS}`).then(() => true, () => false);
  const ref = { conversationId: "C5", threadTs: null, ts: NOTIFICATION_FIRST_TS };
  try {
    {
      const { page, seen } = await freshPage({ holdMs: 2500 });
      await page.goto(`${baseUrl}/#open=${encodeURIComponent(`slack:${JSON.stringify(ref)}`)}`, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await sleep(1000); // inside the hold
      const before = await early(page);
      const ready = await page.evaluate(() => window.__plugins.ready());
      const landed = await landedAt(page);
      const slack = ready?.plugins?.find((entry) => entry.id === "slack") ?? null;
      record(
        "a cold #open=slack: with the slack plugin's client held waits for plugins:ready, then opens Messages at the target and clears the hash (no fall-through ack)",
        seen.held === 1 && before.hash.startsWith("#open=") && !before.opener && !before.ready && !before.loaded &&
          !before.messages && slack?.state === "active" && landed &&
          !seen.acks.some((body) => body.includes('"command":"read"')),
        JSON.stringify({ held: seen.held, before, slack, landed, acks: seen.acks }),
      );
      await page.close().catch(() => {});
    }
    {
      const { page: helper } = await freshPage();
      await helper.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      const watchKey = JSON.stringify(["slack-message-watch", 1, "T1", "U1", "C5", null, NOTIFICATION_FIRST_TS]);
      const captured = await helper.evaluate(async (key) => {
        const response = await fetch("/api/tasks/capture", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Cold Slack watch", source: "slack", sourceRef: { source: "slack", key } }),
        });
        return response.ok ? response.json() : { ok: false, status: response.status };
      }, watchKey);
      await helper.close().catch(() => {});
      const { page, seen } = await freshPage({ holdMs: 2500 });
      await page.goto(`${baseUrl}/#open=${encodeURIComponent(`wake:${captured?.id}`)}`, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await sleep(1000); // inside the hold
      const before = await early(page);
      await page.evaluate(() => window.__plugins.ready());
      const landed = await landedAt(page);
      const after = await early(page);
      record(
        "a cold #open=wake: for a Slack watch with the slack plugin's client held waits for plugins:ready, then opens Messages at the message (not the WAKE modal)",
        typeof captured?.id === "string" && seen.held === 1 && before.hash.startsWith("#open=") && !before.opener &&
          !before.wake && !before.messages && landed && !after.wake,
        JSON.stringify({ captured, held: seen.held, before, landed, after }),
      );
      await page.close().catch(() => {});
    }
    for (const [label, features, wantStream] of [
      ["notifications off, messages + realtime on: no chip, the push still subscribes (Messages' live hints: the events socket's slack topic, no SSE stream)",
        { notifications: "off" }, true],
      ["notifications and realtime off: no chip and no push (no slack topic, no SSE stream)",
        { notifications: "off", realtime: "off" }, false],
    ]) {
      const { page, seen } = await freshPage({ features });
      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.evaluate(() => window.__plugins.ready());
      await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
      await sleep(1000);
      const state = await page.evaluate(async () => {
        const { pluginHost } = await import("/js/core/plugin-host.js");
        return {
          chip: document.querySelector("#slackWidget")?.hidden === false,
          updates: document.querySelector("#slackUpdatesToggle")?.hidden === false,
          messagesPage: Boolean(pluginHost.pages.get("slack-messages")),
          service: Boolean(pluginHost.services.get("slack.notifications")),
          slackTopic: window.__eventsSubscribed.includes("slack"),
        };
      });
      record(`the slack client with ${label}`,
        !state.chip && !state.updates && state.messagesPage && state.service && state.slackTopic === wantStream && seen.streams === 0,
        JSON.stringify({ ...state, streams: seen.streams }));
      await page.close().catch(() => {});
    }
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const tmp = makeTempDirs();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mock = createMockSlack();
  mock.setWakesEnabled(false);
  const env = {
    ...process.env,
    PORT: String(port),
    REPORT_VIEWER_STATE_DIR: tmp.state,
    REPORT_VIEWER_WORKSPACES_DIR: tmp.workspaces,
    REPORT_VIEWER_WORKTREES_ROOT: tmp.worktrees,
    REPORTS_DIR: tmp.reports,
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: tmp.app,
    REPORT_VIEWER_FILE_ROOTS: `${tmp.base}:${os.tmpdir()}`,
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
    REPORT_VIEWER_NOTIF_OS: "0",
    // The notion plugin (macOS) comes up on an isolated server only through its
    // _LOG seam; probeSlackAppOpen answers /api/notion/open in page, so the
    // seam file stays empty.
    REPORT_VIEWER_NOTION_DESKTOP_OPEN: "1",
    REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG: path.join(tmp.base, "notion-open.log"),
    // The usage plugin (3.9) mounts the bar the page's /api/usage answer fills.
    SCRIPTORIUM_PLUGIN_USAGE: "1",
    // A codex path, so the slack plugin's askSlack is on (3.21) on a machine
    // without one; nothing here runs it.
    REPORT_VIEWER_REAL_CODEX: "/dev/null",
    SLACK_APP_TOKEN: "",
    SLACK_RELAY_URL: "",
    SLACK_RELAY_TOKEN: "",
    SLACK_API_TOKEN: "",
    SLACK_API_KEY: "",
    LINEAR_API_KEY: "",
    LINEAR_API_TOKEN: "",
  };

  process.stdout.write(`\nSlack Messages browser probe (port ${port})\n`);
  // probe-lib spawn: tmp.base in argv (the pkill below matches the server
  // too), plus the exit hook + orphan guard if this probe dies first.
  const server = spawnProbeServer({ dir: tmp.base, cwd: ROOT, env });
  let serverLog = "";
  server.stdout.on("data", (data) => { serverLog += data; });
  server.stderr.on("data", (data) => { serverLog += data; });
  let browser;
  const pageErrors = [];

  try {
    await waitForProbeServer(server); // its OWN listen line, not any 200
    await waitForHttp(`${baseUrl}/api/config`, 15000);
    // Ask Slack (its tab, page and ?) needs the slack plugin's askSlack feature,
    // which needs a codex the capability scan finds (3.21).
    const slackRow = (await (await fetch(`${baseUrl}/api/config`)).json()).plugins?.find((entry) => entry.id === "slack");
    record("the probe server runs the slack plugin with askSlack on (its pinned codex path)",
      slackRow?.state === "on" && slackRow.features?.askSlack === "on", JSON.stringify(slackRow ?? null));
    browser = await launchBrowser({
      // Profile under tmp.base: Chrome's argv names the dir, so the orphan
      // guard / pkill -f <tmp> end it if this probe is SIGKILLed mid-test.
      dir: tmp.base,
      headless: true,
      // No smooth scrolling (a CI runner animates the timeline's `scroll-behavior:
      // smooth`): the read high-water checks set scrollTop and act at once.
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-smooth-scrolling"],
    });
    await probeCancelledMessageTargets(browser, baseUrl, pageErrors);
    await probeReopenedMessagePositions(browser, baseUrl, pageErrors);
    await probeReadMessageCursors(browser, baseUrl, pageErrors);
    await probeMessageEditing(browser, baseUrl, pageErrors);
    await probeServiceNavigation(browser, baseUrl, pageErrors);
    await probeMessageSearch(browser, baseUrl, pageErrors);
    await probeSlackAppOpen(browser, baseUrl, pageErrors);
    await probeColdSlackOpen(browser, baseUrl, pageErrors);
    const page = await browser.newPage();
    // Hold only the WAKE task socket until the startup-race regression releases
    // it. Slack's mocked HTTP surface and the real task command routes remain
    // available, so a selected Wake can become visible before task truth arrives.
    await page.evaluateOnNewDocument(() => {
      const NativeEventSource = window.EventSource;
      const NativeWebSocket = window.WebSocket;
      const pendingTaskSockets = [];
      let released = false;
      try {
        released = sessionStorage.getItem("slack-probe-task-socket-released") === "1";
      } catch {
        // about:blank has no usable storage; the real document gets a fresh run.
      }

      function ProbeEventSource(url, options) {
        const source = options === undefined
          ? new NativeEventSource(url)
          : new NativeEventSource(url, options);
        if (
          new URL(String(url), location.href).pathname ===
          "/api/slack/notifications/stream"
        ) {
          window.__slackProbeEventSource = source;
        }
        return source;
      }
      for (const name of ["CONNECTING", "OPEN", "CLOSED"]) {
        Object.defineProperty(ProbeEventSource, name, {
          value: NativeEventSource[name],
          enumerable: true,
        });
      }
      ProbeEventSource.prototype = NativeEventSource.prototype;
      window.EventSource = ProbeEventSource;
      // The events socket (5.19): the widget's push rides its `slack` topic, so
      // a synthetic slack-changed is a {type:"slack", seq, payload} frame
      // dispatched on the page's /api/events/socket. Its seq is the next one
      // the page expects (the last slack seq it saw + 1, or events.js would
      // take it for a gap and resync); every later server frame of the topic
      // on that socket is renumbered past the synthetic ones, so the page's
      // view of the seq stays gapless.
      const eventsProbe = { socket: null, lastSlackSeq: null, offset: 0 };
      const captureEventsSocket = (socket) => {
        eventsProbe.socket = socket;
        eventsProbe.lastSlackSeq = null;
        eventsProbe.offset = 0;
        // Registered before the app's own listener (ws-reconnect adds its
        // after construction), so a renumbered frame replaces the original.
        socket.addEventListener("message", (event) => {
          if (!event.isTrusted || eventsProbe.socket !== socket) return;
          let frame;
          try {
            frame = JSON.parse(event.data);
          } catch {
            return;
          }
          if (frame?.type !== "slack" || !Number.isInteger(frame.seq)) return;
          if (!eventsProbe.offset) {
            eventsProbe.lastSlackSeq = frame.seq;
            return;
          }
          event.stopImmediatePropagation();
          const renumbered = { ...frame, seq: frame.seq + eventsProbe.offset };
          eventsProbe.lastSlackSeq = renumbered.seq;
          socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(renumbered) }));
        });
      };
      window.__emitSlackChanged = (detail) => {
        const source = window.__slackProbeEventSource;
        // eventsSocket off (or the topic not offered): the EventSource path.
        if (source) {
          return source.dispatchEvent(new MessageEvent("slack-changed", {
            data: JSON.stringify(detail),
          }));
        }
        const socket = eventsProbe.socket;
        if (!socket || socket.readyState !== NativeWebSocket.OPEN || eventsProbe.lastSlackSeq === null) return false;
        eventsProbe.offset += 1;
        eventsProbe.lastSlackSeq += 1;
        return socket.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ type: "slack", seq: eventsProbe.lastSlackSeq, payload: detail }),
        }));
      };
      window.__slackWidgetReadTimeoutMs = 150;

      class DeferredTaskSocket extends EventTarget {
        constructor(url, protocols) {
          super();
          this.url = String(url);
          this.protocols = protocols;
          this.readyState = NativeWebSocket.CONNECTING;
          this.binaryType = "blob";
          this.bufferedAmount = 0;
          this.extensions = "";
          this.protocol = "";
          this.native = null;
          this.closedBeforeStart = false;
        }

        start() {
          if (this.native || this.closedBeforeStart) return;
          const native = this.protocols === undefined
            ? new NativeWebSocket(this.url)
            : new NativeWebSocket(this.url, this.protocols);
          this.native = native;
          native.binaryType = this.binaryType;
          native.addEventListener("open", () => {
            this.readyState = NativeWebSocket.OPEN;
            this.extensions = native.extensions;
            this.protocol = native.protocol;
            this.dispatchEvent(new Event("open"));
          });
          native.addEventListener("message", (event) => {
            this.dispatchEvent(new MessageEvent("message", {
              data: event.data,
              origin: event.origin,
              lastEventId: event.lastEventId,
            }));
          });
          native.addEventListener("error", () => this.dispatchEvent(new Event("error")));
          native.addEventListener("close", (event) => {
            this.readyState = NativeWebSocket.CLOSED;
            this.dispatchEvent(new CloseEvent("close", {
              code: event.code,
              reason: event.reason,
              wasClean: event.wasClean,
            }));
          });
        }

        send(data) {
          if (!this.native) throw new DOMException("WebSocket is not open", "InvalidStateError");
          this.native.send(data);
        }

        close(code, reason) {
          if (this.native) {
            this.native.close(code, reason);
            return;
          }
          this.closedBeforeStart = true;
          this.readyState = NativeWebSocket.CLOSED;
          this.dispatchEvent(new CloseEvent("close"));
        }
      }

      function ProbeWebSocket(url, protocols) {
        const pathname = new URL(String(url), location.href).pathname;
        if (!released && pathname === "/api/tasks/socket") {
          const deferred = new DeferredTaskSocket(url, protocols);
          pendingTaskSockets.push(deferred);
          return deferred;
        }
        const socket = protocols === undefined
          ? new NativeWebSocket(url)
          : new NativeWebSocket(url, protocols);
        if (pathname === "/api/events/socket") captureEventsSocket(socket);
        return socket;
      }
      for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
        Object.defineProperty(ProbeWebSocket, name, {
          value: NativeWebSocket[name],
          enumerable: true,
        });
      }
      window.WebSocket = ProbeWebSocket;
      window.__taskSocketProbePending = () =>
        pendingTaskSockets.filter((socket) => !socket.native).length;
      window.__releaseTaskSocketProbe = () => {
        released = true;
        try {
          sessionStorage.setItem("slack-probe-task-socket-released", "1");
        } catch {}
        for (const socket of pendingTaskSockets.splice(0)) socket.start();
      };
    });
    await page.evaluateOnNewDocument((cachedOpeningText) => {
      window.__slackProbeCreatedObjectUrls = [];
      window.__slackProbeRevokedObjectUrls = [];
      const createObjectURL = URL.createObjectURL.bind(URL);
      const revokeObjectURL = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (value) => {
        const result = createObjectURL(value);
        window.__slackProbeCreatedObjectUrls.push(result);
        return result;
      };
      URL.revokeObjectURL = (value) => {
        window.__slackProbeRevokedObjectUrls.push(value);
        return revokeObjectURL(value);
      };
      const cacheFrameProbe = {
        frame: 0,
        cachedDomFrame: null,
        freshFetchFrame: null,
        cachedVisibleAtFreshFetch: false,
      };
      const cachedVisible = () =>
        [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
          .some((element) => element.textContent === cachedOpeningText);
      const observer = new MutationObserver(() => {
        if (cacheFrameProbe.cachedDomFrame === null && cachedVisible()) {
          cacheFrameProbe.cachedDomFrame = cacheFrameProbe.frame;
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      const tick = () => {
        cacheFrameProbe.frame += 1;
        if (cacheFrameProbe.freshFetchFrame === null) window.requestAnimationFrame(tick);
      };
      window.requestAnimationFrame(tick);
      const originalFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input.url,
          window.location.href,
        );
        if (
          cacheFrameProbe.freshFetchFrame === null &&
          url.pathname.endsWith("/conversations/C1/history") &&
          url.searchParams.get("fresh") === "1"
        ) {
          cacheFrameProbe.freshFetchFrame = cacheFrameProbe.frame;
          cacheFrameProbe.cachedVisibleAtFreshFetch = cachedVisible();
          observer.disconnect();
        }
        return originalFetch(input, init);
      };
      window.__slackCacheFrameProbe = cacheFrameProbe;
    }, CACHED_OPEN_TEXT);
    // The app-first "Open in Slack" this flow triggers (native Enter on a file
    // card or a shared source) is answered here as taken by the desktop app:
    // nothing reaches the server's open route and no fallback tab opens.
    await page.evaluateOnNewDocument(() => {
      window.__slackAppOpenPosts = [];
      const fetchBeforeAppOpen = window.fetch;
      window.fetch = (input, init) => {
        const raw = typeof input === "string" ? input : input?.url || "";
        const method = String(init?.method || input?.method || "GET").toUpperCase();
        if (method === "POST" && new URL(raw, window.location.href).pathname === "/api/slack/open") {
          window.__slackAppOpenPosts.push(typeof init?.body === "string" ? init.body : null);
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }));
        }
        return fetchBeforeAppOpen.call(window, input, init);
      };
    });
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (VERBOSE) process.stdout.write(`    [console.${message.type()}] ${message.text()}\n`);
    });
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.hostname === "emoji.test" || url.hostname === "avatars.slack-edge.test") {
        // Serve emoji and DM-avatar images so the img loads instead of erroring
        // out (a failed load reverts the DM row's pfp back to the @ glyph).
        request.respond({
          status: 200,
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#a6e3a1"/></svg>',
        }).catch(() => {});
      } else if (
        url.origin === baseUrl &&
        (url.pathname.startsWith("/api/slack/messages/") ||
          // The notification-level routes too, or they fall through to the real
          // isolated server: the write would 200 against ITS state file while the
          // follow-up read came back from this mock, and the probe would be
          // silently green while testing nothing.
          (url.pathname.startsWith("/api/slack/notifications") &&
            url.pathname !== "/api/slack/notifications/stream"))
      ) {
        mock.respond(request).catch((error) => {
          pageErrors.push(`mock response failed: ${error.message}`);
          request.abort().catch(() => {});
        });
      } else {
        request.continue().catch(() => {});
      }
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    await page.evaluate(() => {
      window.__slackProbeXss = 0;
      window.__slackFileProbeXss = 0;
      window.__slackLinkProbeXss = 0;
      window.__slackSharedProbeXss = 0;
    });

    // Global widgets retain notifications. Child modes live inside the existing
    // page-title area after entering their service. The Linear chip (and its
    // service toggle) is the linear plugin's since 3.11: it shows once
    // plugins:ready has run the client's poll.
    await page.evaluate(() => window.__plugins.ready());
    await page.waitForFunction(() => Boolean(document.querySelector("#linearServiceToggle")?.getClientRects().length),
      { timeout: 5000 }).catch(() => {});
    const preOpen = await page.evaluate(() => {
      const visible = (selector) => Boolean(document.querySelector(selector)?.getClientRects().length);
      return {
        slackVisible: visible("#slackServiceToggle"),
        linearVisible: visible("#linearServiceToggle"),
        childVisible: ["#slackMessagesToggle", "#slackSearchToggle", "#linearInboxToggle", "#linearPlanToggle"].some(visible),
        viewHidden: document.querySelector("#slackMessagesView")?.hidden,
      };
    });
    record(
      "Slack and Linear are the only global entries for their child panels",
      preOpen.viewHidden && preOpen.slackVisible && preOpen.linearVisible && !preOpen.childVisible,
      JSON.stringify(preOpen),
    );

    const initialFreshGate = mock.createFreshGate("C1");
    const initialDirectoryGate = mock.createMetadataGate("directory");
    const replayDirectoryGate = mock.createMetadataGate("directory");
    const initialThreadsGate = mock.createMetadataGate("threads");
    const replayThreadsGate = mock.createMetadataGate("threads");
    const initialMetadataRequestStart = mock.requests.length;
    await page.click("#slackServiceToggle");
    await withTimeout(Promise.all([
      initialFreshGate.seen,
      initialDirectoryGate.seen,
      initialThreadsGate.seen,
    ]), 5000, "cache-first opening reads");
    const cacheFrameProbe = await page.evaluate(() => {
      const probe = window.__slackCacheFrameProbe;
      return {
        cachedDomFrame: probe.cachedDomFrame,
        freshFetchFrame: probe.freshFetchFrame,
        cachedVisibleAtFreshFetch: probe.cachedVisibleAtFreshFetch,
      };
    });
    record(
      "cached timeline survives an animation frame before the fresh request starts",
      Number.isInteger(cacheFrameProbe.cachedDomFrame) &&
        Number.isInteger(cacheFrameProbe.freshFetchFrame) &&
        cacheFrameProbe.freshFetchFrame > cacheFrameProbe.cachedDomFrame &&
        cacheFrameProbe.cachedVisibleAtFreshFetch,
      JSON.stringify(cacheFrameProbe),
    );
    const cacheFirstOpening = await page.evaluate(({ cachedText, freshText }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const pageView = document.querySelector("#slackMessagesView");
      const timelineText = [...view.timelineEl.querySelectorAll(".slack-message-text")]
        .map((element) => element.textContent);
      return {
        cachedVisible: timelineText.includes(cachedText),
        freshVisible: timelineText.includes(freshText),
        loading: view.loading,
        hasLoaded: view.hasLoaded,
        refreshDisabled: view.refreshButtonEl.disabled,
        olderDisabled: view.timelineEl.querySelector(".slack-message-load-older")?.disabled,
        verifying: pageView.classList.contains("is-verifying"),
        inert: pageView.inert,
      };
    }, { cachedText: CACHED_OPEN_TEXT, freshText: FRESH_OPEN_TEXT });
    record(
      "cached messages paint before the opening fresh read completes",
      cacheFirstOpening.cachedVisible && !cacheFirstOpening.freshVisible &&
        cacheFirstOpening.loading && cacheFirstOpening.hasLoaded &&
        cacheFirstOpening.refreshDisabled && cacheFirstOpening.olderDisabled &&
        !cacheFirstOpening.verifying && !cacheFirstOpening.inert,
      JSON.stringify(cacheFirstOpening),
    );
    const initialLoadRequestCutoff = mock.requests.length;

    // A cold metadata request can still be running when a manual refresh asks
    // for authoritative data. The refresh must trail that request, never race
    // it, and every caller must await the one shared replay (including a caller
    // arriving after the replay itself has started).
    for (const metadataCase of [
      {
        kind: "directory",
        pathname: "/api/slack/messages/directory",
        replayHasFreshQuery: false,
        initialGate: initialDirectoryGate,
        replayGate: replayDirectoryGate,
        mutate: () => mock.setDirectoryUserDisplay("U42", "Ada Fresh"),
        start: () => page.evaluate(() => {
          window.__metadataRaceSettled = [];
          const messages = window.__slackMessages;
          messages.refreshDirectory().then(() => window.__metadataRaceSettled.push("early-1"));
          messages.refreshDirectory().then(() => window.__metadataRaceSettled.push("early-2"));
        }),
        joinReplay: () => page.evaluate(() =>
          window.__slackMessages.refreshDirectory()
            .then(() => window.__metadataRaceSettled.push("late"))
        ),
        applied: () => page.evaluate(() => ({
          displayName: window.__slackMessages.state.directory.users
            .find((user) => user.id === "U42")?.displayName,
          settled: [...window.__metadataRaceSettled],
        })),
        expected: (state) => state.displayName === "Ada Fresh",
      },
      {
        kind: "threads",
        pathname: "/api/slack/messages/threads",
        replayHasFreshQuery: true,
        initialGate: initialThreadsGate,
        replayGate: replayThreadsGate,
        mutate: () => mock.setRecentThreadText("C2", "1710000030.000100", "Fresh followed thread"),
        start: () => page.evaluate(() => {
          window.__metadataRaceSettled = [];
          const messages = window.__slackMessages;
          messages.refreshRecentThreads().then(() => window.__metadataRaceSettled.push("early-1"));
          messages.refreshRecentThreads().then(() => window.__metadataRaceSettled.push("early-2"));
        }),
        joinReplay: () => page.evaluate(() =>
          window.__slackMessages.refreshRecentThreads()
            .then(() => window.__metadataRaceSettled.push("late"))
        ),
        applied: () => page.evaluate(() => {
          const item = [...window.__slackMessages.state.discoveredThreads.values()]
            .find((thread) => thread.ref.conversationId === "C2" &&
              thread.ref.threadTs === "1710000030.000100");
          return {
            preview: item?.preview,
            settled: [...window.__metadataRaceSettled],
          };
        }),
        expected: (state) => state.preview === "Fresh followed thread",
      },
    ]) {
      metadataCase.mutate();
      await metadataCase.start();
      await sleep(150);
      const readsBeforeRelease = mock.requests.slice(initialMetadataRequestStart).filter((request) =>
        request.method === "GET" && request.pathname === metadataCase.pathname
      );
      metadataCase.initialGate.release();
      await withTimeout(
        metadataCase.replayGate.seen,
        5000,
        `${metadataCase.kind} trailing fresh replay`,
      );
      const lateJoin = metadataCase.joinReplay();
      await sleep(150);
      const readsDuringReplay = mock.requests.slice(initialMetadataRequestStart).filter((request) =>
        request.method === "GET" && request.pathname === metadataCase.pathname
      );
      const settledDuringReplay = await page.evaluate(() => [
        ...window.__metadataRaceSettled,
      ]);
      metadataCase.replayGate.release();
      await lateJoin;
      await page.waitForFunction(
        () => window.__metadataRaceSettled?.length === 3,
        { timeout: 5000 },
      );
      const applied = await metadataCase.applied();
      const finalReads = mock.requests.slice(initialMetadataRequestStart).filter((request) =>
        request.method === "GET" && request.pathname === metadataCase.pathname
      );
      record(
        `${metadataCase.kind} serializes and coalesces a fresh metadata replay`,
        readsBeforeRelease.length === 1 &&
          readsDuringReplay.length === 2 &&
          finalReads.length === 2 &&
          !finalReads[0].search.includes("fresh=1") &&
          finalReads[1].search.includes("fresh=1") === metadataCase.replayHasFreshQuery &&
          settledDuringReplay.length === 0 &&
          applied.settled.includes("early-1") &&
          applied.settled.includes("early-2") &&
          applied.settled.includes("late") &&
          metadataCase.expected(applied),
        JSON.stringify({
          readsBeforeRelease,
          readsDuringReplay,
          settledDuringReplay,
          finalReads,
          applied,
        }),
      );
    }
    mock.setDirectoryUserDisplay("U42", "Ada");
    mock.setRecentThreadText(
      "C2",
      "1710000030.000100",
      "Followed thread discovered outside the initially opened channel",
    );
    await page.evaluate(() => Promise.all([
      window.__slackMessages.refreshDirectory(),
      window.__slackMessages.refreshRecentThreads(),
    ]));
    initialFreshGate.release();
    await page.waitForFunction(
      (freshText) => {
        const state = window.__slackMessages?.state;
        const master = state?.viewsById?.[state?.windows?.masterId];
        return state?.initialized && master?.hasLoaded && !master.loading &&
          [...master.timelineEl.querySelectorAll(".slack-message-text")]
            .some((element) => element.textContent === freshText);
      },
      { timeout: 10000 },
      FRESH_OPEN_TEXT,
    );
    await page.waitForFunction(
      () => window.__slackMessages?.state?.wakesEnabled === false,
      { timeout: 5000 },
    );
    await sleep(250);

    const initialVisibleRead = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const viewRect = view.element.getBoundingClientRect();
      const top = Math.max(0, timelineRect.top, viewRect.top);
      const bottom = Math.min(window.innerHeight, timelineRect.bottom, viewRect.bottom);
      return [...view.timelineEl.querySelectorAll(".slack-message-row[data-message-ts]")]
        .filter((row) => {
          const rect = row.getBoundingClientRect();
          const visibleHeight = Math.min(bottom, rect.bottom) - Math.max(top, rect.top);
          return visibleHeight >= Math.min(24, Math.max(1, rect.height / 2));
        })
        .map((row) => row.dataset.messageTs)
        .sort()
        .at(-1) || null;
    });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (mock.requests.some(
        (request) => request.method === "POST" &&
          request.pathname === "/api/slack/messages/conversations/C1/read",
      )) break;
      await sleep(50);
    }
    const initialReadReceipt = mock.requests.find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/conversations/C1/read",
    );
    record(
      "authoritative opening acknowledges only the highest actually-visible message",
      Boolean(initialVisibleRead) &&
        initialReadReceipt?.body?.throughTs === initialVisibleRead &&
        initialReadReceipt?.body?.threadTs === null &&
        initialReadReceipt?.body?.identityKey === "TBROWSER:UBROWSER",
      JSON.stringify({ initialVisibleRead, request: initialReadReceipt }),
    );

    const layout = await page.evaluate(() => {
      const allList = document.querySelector('[data-message-list="all"]');
      const allRows = [...(allList?.querySelectorAll(".slack-messages-nav-row") || [])];
      const rowRefs = allRows.map((row) => JSON.parse(row.dataset.refKey || "null"));
      const threadIndex = rowRefs.findIndex((ref) => ref?.[1] === "1710000022.000100");
      const parentIndex = rowRefs.findIndex(
        (ref) => ref?.[0] === "C1" && ref?.[1] === null,
      );
      const trackedParentIndex = rowRefs.findIndex(
        (ref) => ref?.[0] === "C2" && ref?.[1] === null,
      );
      const trackedThreadIndex = rowRefs.findIndex(
        (ref) => ref?.[1] === "1710000030.000100",
      );
      const threadRow = allRows[threadIndex];
      const listRect = allList?.getBoundingClientRect();
      const threadRect = threadRow?.getBoundingClientRect();
      return {
        viewHidden: document.querySelector("#slackMessagesView")?.hidden,
        serviceNavigationVisible: Boolean(document.querySelector("#slackServiceNavigation")?.getClientRects().length),
        tabsHidden: document.querySelector("#tabs")?.hidden,
        pressed: document.querySelector("#slackMessagesToggle")?.getAttribute("aria-pressed"),
        boxes: [...document.querySelectorAll(".slack-messages-nav-box")].map((box) =>
          box.dataset.messageBox,
        ),
        navOuterHeader: Boolean(document.querySelector("#slackMessagesNavigation > header")),
        windowsOuterHeader: Boolean(document.querySelector(".slack-messages-window-layout > header")),
        channelOpenInSlackHidden:
          document.querySelector(
            "#slackMessagesMaster .slack-message-window-open-slack",
          )?.hidden === true,
        wakeText: document.querySelector('[data-message-list="wake"]')?.textContent.trim(),
        wakesEnabled: window.__slackMessages.state.wakesEnabled,
        masterTitle: document.querySelector("#slackMessagesMaster .slack-message-window-title")?.textContent,
        allRowCount: allRows.length,
        allThreadTimestamps: rowRefs.filter((ref) => ref?.[1]).map((ref) => ref[1]),
        discoveredCount: window.__slackMessages.state.discoveredThreads.size,
        parentIndex,
        threadIndex,
        trackedParentIndex,
        trackedThreadIndex,
        parentTime: allRows[parentIndex]
          ?.querySelector(".slack-messages-destination-trailing > span:last-child")
          ?.textContent.trim() || null,
        threadGlyph: threadRow?.querySelector(".slack-messages-destination-glyph")?.textContent,
        threadContext: threadRow?.querySelector(".slack-messages-destination-context")?.textContent,
        threadVisible: Boolean(
          listRect && threadRect && threadRect.top >= listRect.top && threadRect.bottom <= listRect.bottom,
        ),
      };
    });
    record(
      "Messages local tab is selected and workspace tabs are hidden",
      !layout.viewHidden && layout.serviceNavigationVisible &&
        layout.tabsHidden && layout.pressed === "true",
      JSON.stringify({ serviceNavigationVisible: layout.serviceNavigationVisible, tabsHidden: layout.tabsHidden, pressed: layout.pressed }),
    );
    record(
      "Pinned, Wake, and All are three independent boxes without outer group headers",
      JSON.stringify(layout.boxes) === JSON.stringify(["pinned", "wake", "all"]) &&
        !layout.navOuterHeader && !layout.windowsOuterHeader,
      JSON.stringify(layout.boxes),
    );
    record(
      "channel windows do not show the thread-only Open in Slack control",
      layout.channelOpenInSlackHidden,
    );
    record(
      "Wake explains when server-side tasks are disabled",
      layout.wakesEnabled === false && /Wake tasks are disabled/i.test(layout.wakeText) &&
        /REPORT_VIEWER_TASKS/.test(layout.wakeText),
      layout.wakeText,
    );
    // All is ONE flat list ordered purely by latest activity, so a thread sits
    // wherever its own activity puts it — NOT under its parent channel. With
    // this fixture: C1 (knownActivityTs …040) → C2's followed thread (latest
    // reply …035) → C1's thread (root …022) → C2 itself (no known activity, so
    // it falls to the paginated tail). The thread rows straddling C2's own row
    // is the whole point: grouping would forbid it.
    record(
      "recent followed threads seed All interleaved by activity, while unfollowed candidates stay filtered out",
      layout.allRowCount === 32 && layout.discoveredCount === 5 &&
        JSON.stringify(layout.allThreadTimestamps) ===
          JSON.stringify([TRACKED_FOLLOWED_THREAD_ROOT_TS, "1710000022.000100"]) &&
        layout.parentIndex === 0 && layout.trackedThreadIndex === 1 &&
        layout.threadIndex === 2 && layout.threadGlyph === "↳" &&
        layout.trackedParentIndex === 3 &&
        Boolean(layout.parentTime) &&
        layout.threadVisible && layout.threadContext.includes("@Ada") &&
        layout.threadContext.includes("👀"),
      JSON.stringify({
        rows: layout.allRowCount,
        discovered: layout.discoveredCount,
        allThreadTimestamps: layout.allThreadTimestamps,
        parentIndex: layout.parentIndex,
        threadIndex: layout.threadIndex,
        trackedParentIndex: layout.trackedParentIndex,
        trackedThreadIndex: layout.trackedThreadIndex,
        parentTime: layout.parentTime,
        visible: layout.threadVisible,
        context: layout.threadContext,
      }),
    );

    const initialLoadRequests = mock.requests.slice(0, initialLoadRequestCutoff);
    const initialReads = initialLoadRequests.filter((request) =>
      request.method === "GET" && request.pathname.includes("/conversations/") &&
        /\/(history|threads)\//.test(`${request.pathname}/`),
    );
    const recentThreadReads = initialLoadRequests.filter(
      (request) => request.method === "GET" && request.pathname === "/api/slack/messages/threads",
    );
    record(
      "initial load peeks then refreshes only the selected master timeline",
      initialReads.length === 2 &&
        initialReads.every((request) => request.pathname.endsWith("/C1/history")) &&
        initialReads[0].search.includes("cached=1") &&
        !initialReads[0].search.includes("fresh=1") &&
        initialReads[1].search.includes("fresh=1") &&
        recentThreadReads.length >= 1 &&
        recentThreadReads.length <= 2 &&
        // The nav's recent-threads seed is CACHE-FIRST on open (never a fresh
        // 30-probe conversations.replies fan-out) — the 2026-08 rate-limit fix.
        // Only an explicit manual refresh passes fresh; open/activity do not,
        // and the second cache-first hit is now skipped entirely when the
        // metadata just loaded during initialization is still fresh.
        recentThreadReads.every((request) => !request.search.includes("fresh=1")) &&
        layout.masterTitle === "alpha",
      [...recentThreadReads, ...initialReads]
        .map((request) => `${request.pathname}${request.search}`).join(", "),
    );
    record(
      "browser message API requests contain no OAuth Authorization header",
      mock.requests.every((request) => !request.authorization),
      `${mock.requests.length} local requests inspected`,
    );

    const transientReadStart = mock.requests.length;
    mock.failNextRead();
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.readRetryAt = 0;
      view.readRetryCount = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const attempts = mock.requests.slice(transientReadStart).filter(
        (request) => request.method === "POST" &&
          request.pathname === "/api/slack/messages/conversations/C1/read",
      );
      if (attempts.length >= 2) break;
      await sleep(100);
    }
    const transientReadAttempts = mock.requests.slice(transientReadStart).filter(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/conversations/C1/read",
    );
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view && !view.readAckInFlight && !view.pendingReadTs;
    }, { timeout: 3000 });
    record(
      "a transient local read failure retries the same exact visible high-water",
      transientReadAttempts.length === 2 &&
        transientReadAttempts[0]?.body?.throughTs === transientReadAttempts[1]?.body?.throughTs,
      JSON.stringify(transientReadAttempts),
    );

    const advertisedScopeGate = mock.createReadGate();
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.status.capabilities.readSync = {
        known: true,
        channel: false,
        privateChannel: true,
        im: true,
        mpim: true,
      };
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.readSyncWarning = null;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await withTimeout(advertisedScopeGate.seen, 3000, "advertised missing read scope");
    const advertisedScopeWarning = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        inFlight: Boolean(view.readAckInFlight),
        warningCode: view.readSyncWarning?.code || null,
        warningVisible: view.mutationEl.hidden === false,
        warningText: view.mutationEl.textContent.trim(),
      };
    });
    record(
      "status capability shows a missing read scope before Slack answers the receipt",
      advertisedScopeWarning.inFlight &&
        advertisedScopeWarning.warningCode === "missing_scope" &&
        advertisedScopeWarning.warningVisible &&
        /could not mark it read/i.test(advertisedScopeWarning.warningText),
      JSON.stringify(advertisedScopeWarning),
    );
    advertisedScopeGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return !view?.readAckInFlight && !view?.readSyncWarning;
    }, { timeout: 3000 });
    await page.evaluate(() => {
      window.__slackMessages.state.status.capabilities.readSync.channel = true;
    });

    const missingScopeReadStart = mock.requests.length;
    mock.failNextRead(200, {
      ok: true,
      local: { ok: true, changed: true },
      slack: {
        ok: false,
        supported: true,
        code: "missing_scope",
        retryable: false,
      },
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.readRetryAt = 0;
      view.readRetryCount = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view?.deferredReadTs && !view.readAckInFlight &&
        view.readSyncWarning?.code === "missing_scope";
    }, { timeout: 3000 });
    const missingScopeRead = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        deferredReadTs: view.deferredReadTs,
        lastReadAckTs: view.lastReadAckTs,
        warningCode: view.readSyncWarning?.code || null,
        warningVisible: view.mutationEl.hidden === false,
        warningText: view.mutationEl.textContent.trim(),
      };
    });
    const missingScopeRequest = mock.requests.slice(missingScopeReadStart).find(
      (request) => request.method === "POST" && request.pathname.endsWith("/read"),
    );
    record(
      "missing Slack read scope stays unsynced and shows a visible reconnect warning",
      Boolean(missingScopeRead.deferredReadTs) &&
        missingScopeRead.deferredReadTs === missingScopeRequest?.body?.throughTs &&
        missingScopeRead.lastReadAckTs === null &&
        missingScopeRead.warningCode === "missing_scope" &&
        missingScopeRead.warningVisible &&
        /could not mark it read/i.test(missingScopeRead.warningText) &&
        /update the connection/i.test(missingScopeRead.warningText),
      JSON.stringify(missingScopeRead),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = view.deferredReadTs;
      view.pendingReadIdentityKey = view.deferredReadIdentityKey;
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.lastReadSyncAt = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view?.lastReadAckTs && !view.readAckInFlight &&
        !view.pendingReadTs && !view.readSyncWarning;
    }, { timeout: 3000 });
    const recoveredReadSync = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        lastReadAckTs: view.lastReadAckTs,
        warning: view.readSyncWarning,
        warningHidden: view.mutationEl.hidden,
      };
    });
    record(
      "a later successful Slack receipt clears the retained warning",
      recoveredReadSync.lastReadAckTs === missingScopeRead.deferredReadTs &&
        recoveredReadSync.warning === null && recoveredReadSync.warningHidden,
      JSON.stringify(recoveredReadSync),
    );

    const missingRouteReadStart = mock.requests.length;
    mock.failNextRead(404, { error: "Not found", code: "not_found" });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view?.deferredReadTs && !view.readAckInFlight &&
        view.readSyncWarning?.code === "read_route_unavailable";
    }, { timeout: 3000 });
    const missingRouteRead = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        deferredReadTs: view.deferredReadTs,
        lastReadAckTs: view.lastReadAckTs,
        warningCode: view.readSyncWarning?.code || null,
        warningVisible: view.mutationEl.hidden === false,
        warningText: view.mutationEl.textContent.trim(),
      };
    });
    const missingRouteRequest = mock.requests.slice(missingRouteReadStart).find(
      (request) => request.method === "POST" && request.pathname.endsWith("/read"),
    );
    record(
      "an outdated local server route stays unsynced and shows a restart warning",
      missingRouteRead.deferredReadTs === missingRouteRequest?.body?.throughTs &&
        missingRouteRead.lastReadAckTs === null &&
        missingRouteRead.warningCode === "read_route_unavailable" &&
        missingRouteRead.warningVisible && /server is restarted/i.test(missingRouteRead.warningText),
      JSON.stringify(missingRouteRead),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = view.deferredReadTs;
      view.pendingReadIdentityKey = view.deferredReadIdentityKey;
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.lastReadSyncAt = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view?.lastReadAckTs && !view.readAckInFlight &&
        !view.pendingReadTs && !view.readSyncWarning;
    }, { timeout: 3000 });

    const coveredReadBeforeModal = mock.requests.length;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      document.querySelector("#slackMessagesSearchOverlay").hidden = false;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await sleep(250);
    const modalReadAttempts = mock.requests.slice(coveredReadBeforeModal).filter(
      (request) => request.method === "POST" && request.pathname.endsWith("/read"),
    );
    await page.evaluate(() => {
      document.querySelector("#slackMessagesSearchOverlay").hidden = true;
    });
    record(
      "a modal-covered timeline is not acknowledged as visible",
      modalReadAttempts.length === 0,
      JSON.stringify(modalReadAttempts),
    );

    // Closing a full-screen overlay RE-PROJECTS the still-visible read watermark
    // to local consumers (the widget / notification pill) even when it already
    // equals the last acknowledged one — closeSearch forces the projection, so a
    // consumer that arrived while the overlay covered the timeline still learns
    // the message was seen. Because the watermark is already server-acknowledged,
    // this re-projection issues NO redundant server /read.
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.readRetryAt = 0;
      view.readRetryCount = 0;
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    // Let the initial receipt land and settle so the watermark is server-acked.
    let reprojectBaselineTs = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      reprojectBaselineTs = await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return !view.readAckInFlight && !view.pendingReadTs
          ? view.lastReadAckTs || null
          : null;
      });
      if (reprojectBaselineTs) break;
      await sleep(50);
    }
    // Capture the local read projection the overlay-close re-emits.
    await page.evaluate(() => {
      window.__reprojectReads = [];
      window.__reprojectListener = (event) => {
        window.__reprojectReads.push(event.detail?.throughTs || null);
      };
      window.addEventListener("slack:message-read", window.__reprojectListener);
      window.__slackMessages.state.focusGroup = "navigation";
      document.querySelector(".slack-messages-navigation")?.focus({ preventScroll: true });
    });
    const reprojectReadPostsBefore = mock.requests.filter(
      (request) => request.method === "POST" && request.pathname.endsWith("/read"),
    ).length;
    await page.keyboard.press("/");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );
    let reprojectProjected = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      reprojectProjected = await page.evaluate(
        (baselineTs) => (window.__reprojectReads || []).includes(baselineTs),
        reprojectBaselineTs,
      );
      if (reprojectProjected) break;
      await sleep(50);
    }
    const reprojectReadPosts = mock.requests.filter(
      (request) => request.method === "POST" && request.pathname.endsWith("/read"),
    ).length - reprojectReadPostsBefore;
    await page.evaluate(() => {
      window.removeEventListener("slack:message-read", window.__reprojectListener);
      window.__reprojectListener = null;
    });
    record(
      "returning from a full-screen overlay re-projects the visible read watermark with no redundant server write",
      Boolean(reprojectBaselineTs) && reprojectProjected && reprojectReadPosts === 0,
      JSON.stringify({ reprojectBaselineTs, reprojectProjected, reprojectReadPosts }),
    );

    const closeDrainStart = mock.requests.length;
    const closeDrainGate = mock.createReadGate();
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      clearTimeout(view.readAckTimer);
      view.readAckTimer = null;
      view.pendingReadTs = null;
      view.pendingReadIdentityKey = null;
      view.lastReadAckTs = null;
      view.lastReadProjectedTs = null;
      view.lastReadSyncAt = 0;
      view.readRetryAt = 0;
      view.readRetryCount = 0;
      view.timelineEl.scrollTop = 0;
      view.timelineEl.dispatchEvent(new Event("scroll"));
    });
    await withTimeout(closeDrainGate.seen, 3000, "slow read receipt");
    const closeDrainFirst = mock.requests.slice(closeDrainStart).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/conversations/C1/read",
    );
    const pendingAtClose = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      view.timelineEl.dispatchEvent(new Event("scroll"));
      window.__slackMessages.close({ restoreFocus: false });
      return view.pendingReadTs;
    });
    closeDrainGate.release();
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const attempts = mock.requests.slice(closeDrainStart).filter(
        (request) => request.method === "POST" &&
          request.pathname === "/api/slack/messages/conversations/C1/read",
      );
      if (attempts.length >= 2) break;
      await sleep(100);
    }
    const closeDrainAttempts = mock.requests.slice(closeDrainStart).filter(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/conversations/C1/read",
    );
    const closeDrainSecond = closeDrainAttempts[1];
    record(
      "a quick close captures and drains a newer receipt behind a slow in-flight request",
      Boolean(pendingAtClose) &&
        closeDrainAttempts.length === 2 &&
        closeDrainFirst?.body?.throughTs !== closeDrainSecond?.body?.throughTs &&
        closeDrainSecond?.body?.throughTs === pendingAtClose,
      JSON.stringify({ pendingAtClose, closeDrainAttempts }),
    );
    await sleep(150);
    const deferredRetryStart = mock.requests.length;
    await page.evaluate((throughTs) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.lastReadAckTs = throughTs;
      view.lastReadSyncAt = 0;
      view.deferredReadTs = throughTs;
      view.deferredReadIdentityKey = state.identityKey;
      window.__slackMessages.open();
    }, pendingAtClose);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (mock.requests.slice(deferredRetryStart).some(
        (request) => request.method === "POST" &&
          request.pathname === "/api/slack/messages/conversations/C1/read" &&
          request.body?.throughTs === pendingAtClose,
      )) break;
      await sleep(50);
    }
    const deferredRetry = mock.requests.slice(deferredRetryStart).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/conversations/C1/read" &&
        request.body?.throughTs === pendingAtClose,
    );
    record(
      "reopening retries an upstream-unsynced high-water even after local acknowledgement",
      Boolean(deferredRetry),
      JSON.stringify(deferredRetry),
    );
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.masterId];
        return state?.open && !state?.verifying && view?.readAckAuthoritative;
      },
      { timeout: 10000 },
    );

    const wakeTargetTs = "1710000016.000100";
    const wakeTargetId = `C1:${wakeTargetTs}`;
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    const disabledWakeMutationStart = mock.requests.length;
    await page.keyboard.press("w");
    await page.waitForFunction(() => /Wake tasks are disabled/i.test(
      document.querySelector("#slackMessagesLive")?.textContent || "",
    ), { timeout: 3000 });
    const disabledWakeState = await page.evaluate((messageId) => {
      const row = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="${messageId}"]`,
      );
      return {
        enabled: window.__slackMessages.state.wakesEnabled,
        buttonDisabled: row?.querySelector(".slack-message-wake")?.disabled,
        dialogHidden: document.querySelector("#slackMessageWakeDialog")?.hidden,
        announcement: document.querySelector("#slackMessagesLive")?.textContent.trim(),
      };
    }, wakeTargetId);
    const disabledWakeMutations = mock.requests.slice(disabledWakeMutationStart).filter(
      (request) => ["POST", "DELETE"].includes(request.method) &&
        request.pathname === "/api/slack/messages/wakes",
    );
    record(
      "enabled:false disables Wake controls and w cannot open or mutate a Wake",
      disabledWakeState.enabled === false && disabledWakeState.buttonDisabled === true &&
        disabledWakeState.dialogHidden === true &&
        /Wake tasks are disabled/i.test(disabledWakeState.announcement) &&
        disabledWakeMutations.length === 0,
      JSON.stringify({ state: disabledWakeState, mutations: disabledWakeMutations.length }),
    );

    mock.setWakesEnabled(true);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages?.state;
        const row = document.querySelector(
          '#slackMessagesMaster .slack-message-row[data-message-id="C1:1710000016.000100"]',
        );
        return state?.wakesEnabled === true &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying") &&
          row?.querySelector(".slack-message-wake")?.disabled === false;
      },
      { timeout: 8000 },
    );
    const messageActionLayout = await page.evaluate((messageId) => {
      const row = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="${messageId}"]`,
      );
      const primary = row?.querySelector(".slack-message-primary-actions");
      return {
        labels: [...(primary?.children || [])].map((element) => element.textContent.trim()),
        selected: row?.classList.contains("is-selected"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
        focusGroup: window.__slackMessages.state.focusGroup,
      };
    }, wakeTargetId);
    record(
      "each selected message places Pin and Wake directly after Open in Slack",
      messageActionLayout.selected && messageActionLayout.focusGroup === "windows" &&
        JSON.stringify(messageActionLayout.labels.slice(-3)) ===
          JSON.stringify(["Open in Slack ↗", "Pin", "Wake"]),
      JSON.stringify(messageActionLayout),
    );

    const glyphIcons = await page.evaluate(() => {
      const glyphFor = (refKey) =>
        document
          .querySelector(`[data-message-list="all"] .slack-messages-nav-row[data-ref-key='${refKey}'] .slack-messages-destination-glyph`);
      const dm = glyphFor('["C3",null]');
      const channel = glyphFor('["C1",null]');
      return {
        dmAvatarSrc: dm?.querySelector("img")?.getAttribute("src") || null,
        dmHasAvatarClass: dm?.classList.contains("has-avatar") || false,
        channelHasImg: Boolean(channel?.querySelector("img")),
        channelText: channel?.textContent || null,
      };
    });
    record(
      "a DM nav row shows the peer's Slack pfp instead of the @ glyph",
      glyphIcons.dmAvatarSrc === "https://avatars.slack-edge.test/casey-72.png" &&
        glyphIcons.dmHasAvatarClass,
      JSON.stringify(glyphIcons),
    );
    record(
      "a channel nav row keeps its # text glyph (no pfp)",
      !glyphIcons.channelHasImg && glyphIcons.channelText === "#",
      JSON.stringify(glyphIcons),
    );

    const allPinBaseline = await page.evaluate(() => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
      );
      const glyph = row?.querySelector(".slack-messages-destination-glyph");
      return {
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
        glyphBackground: glyph ? getComputedStyle(glyph).backgroundColor : null,
      };
    });
    await page.evaluate(() => {
      document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]'] .slack-messages-row-pin`,
      )?.click();
    });
    await page.waitForFunction(() => document.querySelector(
      `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
    )?.classList.contains("is-pinned"), { timeout: 3000 });
    const allPinned = await page.evaluate(() => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
      );
      const glyph = row?.querySelector(".slack-messages-destination-glyph");
      return {
        classPinned: row?.classList.contains("is-pinned"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
        glyphBackground: glyph ? getComputedStyle(glyph).backgroundColor : null,
      };
    });
    await page.evaluate(() => {
      document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]'] .slack-messages-row-pin`,
      )?.click();
    });
    await page.waitForFunction(() => !document.querySelector(
      `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
    )?.classList.contains("is-pinned"), { timeout: 3000 });
    const allUnpinned = await page.evaluate(() => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
      );
      const glyph = row?.querySelector(".slack-messages-destination-glyph");
      return {
        classPinned: row?.classList.contains("is-pinned"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
        glyphBackground: glyph ? getComputedStyle(glyph).backgroundColor : null,
      };
    });
    record(
      "a pinned destination is peach-highlighted in All until it is unpinned",
      allPinned.classPinned &&
        allPinned.backgroundImage !== allPinBaseline.backgroundImage &&
        allPinned.glyphBackground !== allPinBaseline.glyphBackground &&
        !allUnpinned.classPinned &&
        allUnpinned.backgroundImage === allPinBaseline.backgroundImage &&
        allUnpinned.glyphBackground === allPinBaseline.glyphBackground,
      JSON.stringify({ baseline: allPinBaseline, pinned: allPinned, unpinned: allUnpinned }),
    );

    await page.keyboard.press("p");
    await page.waitForFunction(
      (ts) => window.__slackMessages.state.pinnedRefs.some((ref) =>
        ref.conversationId === "C1" && ref.threadTs === null && ref.ts === ts
      ),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const exactPin = await page.evaluate((ts) => ({
      state: window.__slackMessages.state.pinnedRefs.some((ref) =>
        ref.conversationId === "C1" && ref.threadTs === null && ref.ts === ts
      ),
      row: Boolean(document.querySelector(
        `[data-message-list="pinned"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]']`,
      )),
      activeButton: Boolean(document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"] .slack-message-pin.is-pinned`,
      )),
      rowPinned: document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
      )?.classList.contains("is-pinned"),
      backgroundImage: getComputedStyle(document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
      )).backgroundImage,
    }), wakeTargetTs);
    await page.keyboard.down("Shift");
    await page.keyboard.press("p");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (ts) => !window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const exactUnpin = await page.evaluate((ts) => ({
      state: window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      row: Boolean(document.querySelector(
        `[data-message-list="pinned"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]']`,
      )),
      rowPinned: document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
      )?.classList.contains("is-pinned"),
      backgroundImage: getComputedStyle(document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
      )).backgroundImage,
    }), wakeTargetTs);
    record(
      "p pins the exact selected message and Shift+P removes it",
      exactPin.state && exactPin.row && exactPin.activeButton && exactPin.rowPinned &&
        exactPin.backgroundImage !== messageActionLayout.backgroundImage &&
        !exactUnpin.state && !exactUnpin.row && !exactUnpin.rowPinned &&
        exactUnpin.backgroundImage === messageActionLayout.backgroundImage,
      JSON.stringify({ exactPin, exactUnpin }),
    );

    await page.keyboard.press("w");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    const wakeDialogState = await page.evaluate(() => {
      const input = document.querySelector("#slackMessageWakeName");
      const overlay = document.querySelector("#slackMessageWakeDialog");
      const messages = document.querySelector("#slackMessagesView");
      const rect = input?.getBoundingClientRect();
      const hitTarget = rect
        ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        : null;
      return {
        value: input?.value || "",
        selected: input?.selectionStart === 0 && input?.selectionEnd === input?.value.length,
        modal: input?.closest('[role="dialog"]')?.getAttribute("aria-modal"),
        hitTargetId: hitTarget?.id || null,
        overlayZIndex: Number.parseInt(getComputedStyle(overlay).zIndex, 10),
        messagesZIndex: Number.parseInt(getComputedStyle(messages).zIndex, 10),
      };
    });
    record(
      "w opens a visible accessible Wake rename box with the message name preselected",
      wakeDialogState.value.startsWith("Message 16 in C1:") &&
        wakeDialogState.selected && wakeDialogState.modal === "true" &&
        wakeDialogState.hitTargetId === "slackMessageWakeName" &&
        wakeDialogState.overlayZIndex > wakeDialogState.messagesZIndex,
      JSON.stringify(wakeDialogState),
    );

    await page.keyboard.type("Browser renamed Wake");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (ts) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts) &&
        document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"] .slack-message-wake`,
        )?.classList.contains("is-wake"),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const createdWake = await page.evaluate((ts) => {
      const wake = window.__slackMessages.state.wakes.find((item) => item.ref.ts === ts);
      const row = document.querySelector(
        `[data-message-list="wake"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]']`,
      );
      return {
        id: wake?.id || null,
        title: wake?.title || null,
        ref: wake?.ref || null,
        navTitle: row?.querySelector(".slack-messages-destination-title")?.textContent || null,
        activeButton: Boolean(document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"] .slack-message-wake.is-wake`,
        )),
        rowWake: document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
        )?.classList.contains("is-wake"),
        backgroundImage: getComputedStyle(document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
        )).backgroundImage,
      };
    }, wakeTargetTs);
    const wakeCreateRequest = mock.requests.find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    record(
      "renaming a Wake subscribes the exact message and projects its title in Wake",
      createdWake.title === "Browser renamed Wake" &&
        createdWake.navTitle === "Browser renamed Wake" && createdWake.activeButton &&
        createdWake.rowWake &&
        createdWake.backgroundImage !== messageActionLayout.backgroundImage &&
        JSON.stringify(createdWake.ref) === JSON.stringify({
          conversationId: "C1",
          threadTs: null,
          ts: wakeTargetTs,
        }) && wakeCreateRequest?.body?.title === "Browser renamed Wake" &&
        JSON.stringify(wakeCreateRequest?.body?.ref) === JSON.stringify(createdWake.ref) &&
        typeof wakeCreateRequest?.body?.commandId === "string",
      JSON.stringify({ createdWake, request: wakeCreateRequest?.body }),
    );

    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (ts) => !window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const removedWake = await page.evaluate((ts) => {
      const row = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
      );
      return {
        rowWake: row?.classList.contains("is-wake"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
      };
    }, wakeTargetTs);
    const wakeDeleteRequest = mock.requests.find(
      (request) => request.method === "DELETE" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    record(
      "Shift+W unsubscribes the selected message by its server-owned Wake ID",
      Boolean(createdWake.id) && wakeDeleteRequest?.body?.id === createdWake.id &&
        typeof wakeDeleteRequest?.body?.commandId === "string" &&
        !removedWake.rowWake &&
        removedWake.backgroundImage === messageActionLayout.backgroundImage,
      JSON.stringify({ request: wakeDeleteRequest?.body, removedWake }),
    );

    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    const sleepWakePosts = mock.requests.length;
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    const sleepWakeDialog = await page.evaluate(() => ({
      heading: document.querySelector("#slackMessageWakeTitle")?.textContent || null,
      name: document.querySelector("#slackMessageWakeName")?.value || null,
      sleepVisible: document.querySelector("#slackMessageWakeSleepField")?.hidden === false,
      sleepRequired: document.querySelector("#slackMessageWakeSleep")?.required === true,
      submit: document.querySelector("#slackMessageWakeSubmit")?.textContent || null,
    }));
    await page.keyboard.type("2h");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (ts) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some((wake) =>
          wake.ref.conversationId === "C1" && wake.ref.threadTs === null && wake.ref.ts === ts &&
            wake.state === "asleep"
        ),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const sleepWakeRequest = mock.requests.slice(sleepWakePosts).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    const sleptWake = await page.evaluate((ts) => window.__slackMessages.state.wakes.find(
      (wake) => wake.ref.conversationId === "C1" && wake.ref.threadTs === null && wake.ref.ts === ts,
    ), wakeTargetTs);
    record(
      "s on an unwatched message creates a sleeping exact Wake with the parsed time",
      sleepWakeDialog.heading === "Sleep this Wake" && sleepWakeDialog.name?.startsWith("Message 16 in C1:") &&
        sleepWakeDialog.sleepVisible && sleepWakeDialog.sleepRequired && sleepWakeDialog.submit === "Sleep" &&
        sleptWake?.state === "asleep" &&
        JSON.stringify(sleepWakeRequest?.body?.ref) === JSON.stringify({
          conversationId: "C1", threadTs: null, ts: wakeTargetTs,
        }) && Number.isFinite(sleepWakeRequest?.body?.sleepAt) &&
        sleepWakeRequest.body.sleepAt > Date.now() + 60 * 60_000,
      JSON.stringify({ dialog: sleepWakeDialog, wake: sleptWake, request: sleepWakeRequest?.body }),
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (ts) => !window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts),
      { timeout: 3000 },
      wakeTargetTs,
    );

    // A server-side expiry can happen after the client parsed a valid relative
    // duration. Retrying the unchanged expression must resolve a fresh future
    // timestamp while retaining its idempotency key.
    const retrySleepPosts = mock.requests.length;
    const retrySleepGate = mock.createWakeMutationGate("POST", {
      status: 400,
      payload: { error: "Choose a future sleep time.", code: "invalid_sleep_at" },
    });
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    await page.keyboard.type("2h");
    await page.keyboard.press("Enter");
    await retrySleepGate.seen;
    const firstRetrySleepRequest = mock.requests.slice(retrySleepPosts).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    retrySleepGate.release();
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.querySelector("#slackMessageWakeSubmit")?.disabled === false,
      { timeout: 3000 },
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (ts) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some(
          (wake) => wake.ref.ts === ts && wake.state === "asleep"
        ),
      { timeout: 3000 },
      wakeTargetTs,
    );
    const retrySleepRequests = mock.requests.slice(retrySleepPosts).filter(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    const secondRetrySleepRequest = retrySleepRequests[1];
    record(
      "retrying a rejected relative sleep refreshes its timestamp but keeps its command id",
      retrySleepRequests.length === 2 &&
        secondRetrySleepRequest?.body?.sleepAt > firstRetrySleepRequest?.body?.sleepAt &&
        secondRetrySleepRequest?.body?.commandId === firstRetrySleepRequest?.body?.commandId,
      JSON.stringify(retrySleepRequests.map((request) => request.body)),
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (ts) => !window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts),
      { timeout: 3000 },
      wakeTargetTs,
    );

    // An active task can win the race after the dialog opened. The server keeps
    // that task visible instead of rescheduling it, and the UI must not report
    // a false "Wake is sleeping" success.
    const racedWake = {
      id: "slack:wake-became-active",
      title: "Wake became active",
      ref: { conversationId: "C1", threadTs: null, ts: wakeTargetTs },
      state: "tray",
    };
    const raceSleepGate = mock.createWakeMutationGate("POST", {
      payload: { ok: true, wake: racedWake, wakes: [racedWake] },
    });
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    await page.keyboard.type("2h");
    await page.keyboard.press("Enter");
    await raceSleepGate.seen;
    raceSleepGate.release();
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some(
          (wake) => wake.id === "slack:wake-became-active" && wake.state === "tray"
        ) && document.querySelector("#slackMessagesLive")?.textContent.includes("already active"),
      { timeout: 3000 },
    );
    const racedSleepState = await page.evaluate(() => ({
      announcement: document.querySelector("#slackMessagesLive")?.textContent || "",
      wake: window.__slackMessages.state.wakes.find(
        (wake) => wake.id === "slack:wake-became-active",
      ) || null,
    }));
    record(
      "a stale sleep create response reports the already-active Wake instead of false success",
      racedSleepState.wake?.state === "tray" && racedSleepState.announcement.includes("already active") &&
        !racedSleepState.announcement.includes("Wake is sleeping"),
      JSON.stringify(racedSleepState),
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      () => !window.__slackMessages.state.wakes.some(
        (wake) => wake.id === "slack:wake-became-active",
      ),
      { timeout: 3000 },
    );

    // Closing a submitted sleep editor does not cancel its fetch. A late
    // response must leave a newly opened editor for another exact message
    // completely alone (especially its inputs and focus).
    const canceledSleepWake = {
      id: "slack:wake-canceled-dialog",
      title: "Canceled sleep still completed",
      ref: { conversationId: "C1", threadTs: null, ts: wakeTargetTs },
      state: "asleep",
    };
    const canceledSleepGate = mock.createWakeMutationGate("POST", {
      payload: { ok: true, wake: canceledSleepWake, wakes: [canceledSleepWake] },
    });
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    await page.keyboard.type("2h");
    await page.keyboard.press("Enter");
    await canceledSleepGate.seen;
    mock.setWakes([canceledSleepWake]);
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden,
      { timeout: 3000 },
    );
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.querySelector("#slackMessagesLive")?.textContent.includes("still syncing"),
      { timeout: 3000 },
    );
    const pendingSameRefState = await page.evaluate(() => ({
      dialogHidden: document.querySelector("#slackMessageWakeDialog")?.hidden,
      announcement: document.querySelector("#slackMessagesLive")?.textContent || "",
    }));
    record(
      "a pending source cannot reopen a second misleading sleep editor",
      pendingSameRefState.dialogHidden === true &&
        pendingSameRefState.announcement.includes("still syncing"),
      JSON.stringify(pendingSameRefState),
    );
    const replacementDialogTs = "1710000017.000100";
    const replacementDialogTitle = "New Wake editor remains open";
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${replacementDialogTs}"] .slack-message-text`,
    );
    await page.keyboard.press("w");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    await page.keyboard.type(replacementDialogTitle);
    canceledSleepGate.release();
    await page.waitForFunction(
      ({ wakeId, title }) => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.querySelector("#slackMessageWakeName")?.value === title &&
        document.activeElement === document.querySelector("#slackMessageWakeName") &&
        window.__slackMessages.state.wakes.some((wake) => wake.id === wakeId),
      { timeout: 3000 },
      { wakeId: canceledSleepWake.id, title: replacementDialogTitle },
    );
    const canceledSleepDialogState = await page.evaluate(() => ({
      hidden: document.querySelector("#slackMessageWakeDialog")?.hidden,
      value: document.querySelector("#slackMessageWakeName")?.value || "",
      focused: document.activeElement === document.querySelector("#slackMessageWakeName"),
    }));
    record(
      "a late canceled sleep response cannot close or reset a newer Wake editor",
      canceledSleepDialogState.hidden === false &&
        canceledSleepDialogState.value === replacementDialogTitle &&
        canceledSleepDialogState.focused,
      JSON.stringify(canceledSleepDialogState),
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden,
      { timeout: 3000 },
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (wakeId) => !window.__slackMessages.state.wakes.some((wake) => wake.id === wakeId),
      { timeout: 3000 },
      canceledSleepWake.id,
    );

    // POST responses contain a full collection, but request-start order is not
    // commit order. A delayed old response must compose its exact Wake with a
    // newer mutation, and the idle GET must reconcile the final server list.
    const staleMutationOldWake = {
      id: "slack:wake-late-snapshot",
      title: "Late snapshot Wake",
      ref: { conversationId: "C1", threadTs: null, ts: "1710000018.000100" },
      state: "dropped",
    };
    const staleMutationNewTs = "1710000019.000100";
    const staleMutationGate = mock.createWakeMutationGate("POST", {
      payload: { ok: true, wake: staleMutationOldWake, wakes: [staleMutationOldWake] },
    });
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${staleMutationOldWake.ref.ts}"] .slack-message-text`,
    );
    await page.keyboard.press("w");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    await page.keyboard.type(staleMutationOldWake.title);
    await page.keyboard.press("Enter");
    await staleMutationGate.seen;
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden,
      { timeout: 3000 },
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${staleMutationNewTs}"] .slack-message-text`,
    );
    await page.keyboard.press("w");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    await page.keyboard.type("Newest mutation Wake");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (ts) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts),
      { timeout: 3000 },
      staleMutationNewTs,
    );
    const staleMutationNewWake = await page.evaluate((ts) => window.__slackMessages.state.wakes.find(
      (wake) => wake.ref.ts === ts,
    ), staleMutationNewTs);
    mock.setWakes([staleMutationNewWake, staleMutationOldWake]);
    const staleMutationReconcileGate = mock.createWakeMutationGate("GET", {
      payload: { enabled: true, wakes: [staleMutationNewWake, staleMutationOldWake] },
    });
    staleMutationGate.release();
    await staleMutationReconcileGate.seen;
    staleMutationReconcileGate.release();
    await page.waitForFunction(
      ({ oldId, newId }) => {
        const wakes = window.__slackMessages.state.wakes;
        return wakes.length === 2 && wakes.some((wake) => wake.id === oldId) &&
          wakes.some((wake) => wake.id === newId);
      },
      { timeout: 3000 },
      { oldId: staleMutationOldWake.id, newId: staleMutationNewWake.id },
    );
    const staleMutationState = await page.evaluate(() => window.__slackMessages.state.wakes.map(
      (wake) => ({ id: wake.id, title: wake.title, ref: wake.ref }),
    ));
    record(
      "late same-identity Wake responses compose and reconcile after mutations drain",
      staleMutationState.some((wake) => wake.id === staleMutationOldWake.id) &&
        staleMutationState.some((wake) => wake.id === staleMutationNewWake.id),
      JSON.stringify(staleMutationState),
    );
    for (const targetTs of [staleMutationOldWake.ref.ts, staleMutationNewTs]) {
      await page.click(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${targetTs}"] .slack-message-text`,
      );
      await page.keyboard.down("Shift");
      await page.keyboard.press("w");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        (ts) => !window.__slackMessages.state.wakes.some((wake) => wake.ref.ts === ts),
        { timeout: 3000 },
        targetTs,
      );
    }

    // A channel row gets a Wake button beside pin (the gap the user hit: "I can
    // pin a channel but not wake it"). It creates a whole-conversation wake with
    // NEITHER ts nor threadTs — the coarse "tell me when something new lands here".
    const channelWakePosts = mock.requests.length;
    await page.evaluate(() => {
      document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]'] .slack-messages-row-wake`,
      )?.click();
    });
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    const channelWakeDialogValue = await page.evaluate(
      () => document.querySelector("#slackMessageWakeName")?.value || "",
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => window.__slackMessages.state.wakes.some(
        (wake) => wake.ref.conversationId === "C1" &&
          wake.ref.threadTs === null && wake.ref.ts === null,
      ) && document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
      )?.classList.contains("is-wake"),
      { timeout: 3000 },
    );
    const channelWakeCreate = await page.evaluate(() => {
      const wake = window.__slackMessages.state.wakes.find(
        (item) => item.ref.conversationId === "C1" &&
          item.ref.threadTs === null && item.ref.ts === null,
      );
      return {
        ref: wake?.ref || null,
        rowWake: document.querySelector(
          `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
        )?.classList.contains("is-wake"),
        wakeBoxRow: Boolean(document.querySelector(
          `[data-message-list="wake"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
        )),
        buttonPressed: document.querySelector(
          `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]'] .slack-messages-row-wake`,
        )?.getAttribute("aria-pressed"),
      };
    });
    const channelWakeRequest = mock.requests.slice(channelWakePosts).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes" &&
        request.body?.ref?.conversationId === "C1" &&
        request.body?.ref?.threadTs == null && request.body?.ref?.ts == null,
    );
    record(
      "a channel row's Wake button creates a whole-conversation wake (no ts/threadTs)",
      channelWakeDialogValue.length > 0 &&
        channelWakeCreate.rowWake && channelWakeCreate.wakeBoxRow &&
        channelWakeCreate.buttonPressed === "true" &&
        JSON.stringify(channelWakeCreate.ref) === JSON.stringify({
          conversationId: "C1", threadTs: null, ts: null,
        }) && Boolean(channelWakeRequest),
      JSON.stringify({
        value: channelWakeDialogValue,
        create: channelWakeCreate,
        request: channelWakeRequest?.body,
      }),
    );
    // Toggle it back off with the same row button so later assertions start clean.
    // A C1 channel wake keys as ["C1",null] — the exact key hiddenByMute checks —
    // so leaving even a server-side remnant would keep a later muted C1 visible.
    // Wait for BOTH the optimistic FE removal AND the server DELETE to land, so a
    // later loadWakes cannot re-pull it from a still-dirty mock.
    const channelDeletePosts = mock.requests.length;
    await page.evaluate(() => {
      document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]'] .slack-messages-row-wake`,
      )?.click();
    });
    // Wakes are task-socket-backed, so removal is async: the optimistic FE drop
    // and the server DELETE both land before the task-delta arrives, and a stale
    // wake-task snapshot can transiently re-add the C1 channel wake — whose key
    // ["C1",null] is exactly what hiddenByMute checks, silently un-hiding a muted
    // C1 in a LATER assertion. So wait for the DELETE to land AND for the wake to
    // be STABLY absent (several consecutive ticks) before moving on.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        mock.requests.slice(channelDeletePosts).some(
          (request) => request.method === "DELETE" &&
            request.pathname === "/api/slack/messages/wakes",
        )
      ) {
        break;
      }
      await sleep(50);
    }
    let stableAbsences = 0;
    for (let attempt = 0; attempt < 80 && stableAbsences < 6; attempt += 1) {
      const present = await page.evaluate(() =>
        window.__slackMessages.state.wakes.some(
          (wake) => wake.ref.conversationId === "C1" &&
            wake.ref.threadTs === null && wake.ref.ts === null,
        ),
      );
      stableAbsences = present ? 0 : stableAbsences + 1;
      if (stableAbsences < 6) await sleep(50);
    }

    // Startup ordering is not a correctness signal: the Slack Wake GET can paint
    // before the task socket's first authoritative snapshot. Hold that one socket,
    // press raw d on a real task-backed Wake, and prove the key is consumed without
    // closing the message window, then replayed once the snapshot arrives.
    const startupContextTask = await page.evaluate(async () => {
      const response = await fetch("/api/tasks/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Slack startup deferred target" }),
      });
      if (!response.ok) throw new Error(`startup task capture failed (${response.status})`);
      return response.json();
    });
    mock.setWakes([{
      id: startupContextTask.id,
      title: "Slack startup deferred target",
      ref: { conversationId: "C1", threadTs: null, ts: wakeTargetTs },
      state: "tray",
    }]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (id) => window.__slackMessages?.state?.wakes.some((wake) => wake.id === id),
      { timeout: 8000 },
      startupContextTask.id,
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    const startupWindowBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    });
    await page.keyboard.press("d");
    const startupDeferredState = await page.evaluate(async (id) => {
      const state = window.__slackMessages.state;
      const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
        response.json()
      );
      return {
        taskPresent: payload.tasks.some((task) => task.id === id),
        wakePresent: state.wakes.some((wake) => wake.id === id),
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
        status: document.querySelector("#status")?.textContent || "",
        pendingTaskSockets: window.__taskSocketProbePending?.() ?? -1,
      };
    }, startupContextTask.id);
    await page.evaluate(() => window.__releaseTaskSocketProbe());
    await page.waitForFunction(
      async (id) => {
        const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
          response.json()
        );
        return !payload.tasks.some((task) => task.id === id) &&
          !window.__slackMessages.state.wakes.some((wake) => wake.id === id);
      },
      { timeout: 20000 },
      startupContextTask.id,
    );
    const startupReplayState = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    });
    record(
      "Slack Normal d defers safely until the first task snapshot, then replays",
      startupDeferredState.taskPresent &&
        startupDeferredState.wakePresent &&
        startupDeferredState.pendingTaskSockets > 0 &&
        startupDeferredState.status.includes("syncing selected event") &&
        startupDeferredState.masterId === startupWindowBefore.masterId &&
        startupDeferredState.activeId === startupWindowBefore.activeId &&
        JSON.stringify(startupDeferredState.ids) === JSON.stringify(startupWindowBefore.ids) &&
        startupReplayState.masterId === startupWindowBefore.masterId &&
        startupReplayState.activeId === startupWindowBefore.activeId &&
        JSON.stringify(startupReplayState.ids) === JSON.stringify(startupWindowBefore.ids),
      JSON.stringify({
        before: startupWindowBefore,
        deferred: startupDeferredState,
        replayed: startupReplayState,
      }),
    );

    // A source-selected Wake event owns raw d/s/q in Normal mode. Use a real
    // task-store id behind the mocked Slack reference so this exercises the
    // complete Slack router -> WAKE projection -> task command path. The decoy
    // makes an accidental positional "first row" selection fail loudly.
    const contextWakeTasks = await page.evaluate(async () => {
      const capture = async (title) => {
        const response = await fetch("/api/tasks/capture", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title }),
        });
        if (!response.ok) throw new Error(`task capture failed (${response.status})`);
        return response.json();
      };
      return {
        decoy: await capture("Slack context decoy"),
        target: await capture("Slack exact context target"),
      };
    });
    mock.setWakes([{
      id: contextWakeTasks.target.id,
      title: "Slack exact context target",
      ref: { conversationId: "C1", threadTs: null, ts: wakeTargetTs },
      state: "tray",
    }]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (id) => {
        const state = window.__slackMessages?.state;
        return state?.wakes.some((wake) => wake.id === id) &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying");
      },
      { timeout: 8000 },
      contextWakeTasks.target.id,
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    const contextWindowBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    });

    await page.keyboard.press("q");
    await page.waitForFunction(
      (title) =>
        document.querySelector("#wakeView")?.hidden === false &&
        document.querySelector("#wakeDaySurface .wake-row.selected .nm")
          ?.textContent.includes(title),
      { timeout: 5000 },
      "Slack exact context target",
    );
    const exactQState = await page.evaluate(() => ({
      selected: document.querySelector("#wakeDaySurface .wake-row.selected .nm")
        ?.textContent.trim() || null,
      duration: Boolean(document.querySelector("#wakeDurInput")),
    }));
    record(
      "Slack Normal q opens WAKE on the exact selected message task",
      exactQState.selected?.includes("Slack exact context target") && !exactQState.duration,
      JSON.stringify(exactQState),
    );
    await page.click("#wakeClose");
    await page.waitForFunction(
      () => document.querySelector("#wakeView")?.hidden === true,
      { timeout: 3000 },
    );

    await page.keyboard.press("s");
    await page.waitForFunction(
      (title) =>
        document.querySelector("#wakeView")?.hidden === false &&
        document.querySelector("#wakeDaySurface .wake-row.selected .nm")
          ?.textContent.includes(title) &&
        document.activeElement === document.querySelector("#wakeDurInput"),
      { timeout: 5000 },
      "Slack exact context target",
    );
    await page.keyboard.type("2h");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (title) =>
        document.querySelector(".wake-ledger")?.classList.contains("focused") &&
        document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
          ?.textContent.includes(title),
      { timeout: 5000 },
      "Slack exact context target",
    );
    const exactSState = await page.evaluate(async (id) => {
      const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
        response.json()
      );
      return {
        state: payload.tasks.find((task) => task.id === id)?.state || null,
        selected: document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
          ?.textContent.trim() || null,
        focused: document.querySelector(".wake-ledger")?.classList.contains("focused"),
      };
    }, contextWakeTasks.target.id);
    record(
      "Slack Normal s opens the selected sleep editor and keeps the task selected in the ledger",
      exactSState.state === "asleep" && exactSState.focused &&
        exactSState.selected?.includes("Slack exact context target"),
      JSON.stringify(exactSState),
    );
    await page.click("#wakeClose");
    await page.waitForFunction(
      () => document.querySelector("#wakeView")?.hidden === true,
      { timeout: 3000 },
    );

    // A sleeping task is never finished from its source (2026-10-08: a DM slept
    // until the next morning was completed by a `d` meant to close its window,
    // and never woke). `d` on the now-asleep exact task must leave it asleep and
    // run Messages' own `d`, closing the window.
    const asleepDonePosts = [];
    const recordAsleepDonePost = (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks/done") {
        asleepDonePosts.push(request.postData() || "");
      }
    };
    page.on("request", recordAsleepDonePost);
    await page.keyboard.press("d");
    await page.waitForFunction(
      (activeId) => !window.__slackMessages.state.viewsById[activeId],
      { timeout: 5000 },
      contextWindowBefore.activeId,
    );
    const asleepDState = await page.evaluate(async (id) => {
      const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
        response.json()
      );
      return {
        state: payload.tasks.find((task) => task.id === id)?.state || null,
        wakePresent: window.__slackMessages.state.wakes.some((wake) => wake.id === id),
        status: document.querySelector("#status")?.textContent || "",
      };
    }, contextWakeTasks.target.id);
    page.off("request", recordAsleepDonePost);
    record(
      "Slack Normal d leaves a sleeping exact Wake task asleep and closes its window",
      asleepDState.state === "asleep" && asleepDState.wakePresent &&
        asleepDonePosts.length === 0 && asleepDState.status.includes("still asleep"),
      JSON.stringify({ ...asleepDState, donePosts: asleepDonePosts }),
    );

    // Reopen the channel on the target, then wake the task into Today: a
    // surfaced exact task is what Normal d completes.
    await page.click(
      `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
    );
    // The reopened window paints the row from the cached read first; the
    // opening fresh read then rebuilds the timeline (loadViewCacheFirst). Click
    // only once that refresh has settled, or page.click's handle can be the
    // cached row the rebuild just replaced ("Node is detached from document").
    await page.waitForFunction(
      (messageId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.ref.threadTs &&
          view.hasLoaded && !view.loading && !view.openingRefreshPending &&
          Boolean(document.querySelector(
            `#slackMessagesMaster .slack-message-row[data-message-id="${messageId}"]`,
          ));
      },
      { timeout: 8000 },
      wakeTargetId,
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${wakeTargetId}"] .slack-message-text`,
    );
    const contextWindowReopened = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    });
    await page.evaluate(async (id) => {
      const response = await fetch("/api/tasks/wake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) throw new Error(`task wake failed (${response.status})`);
    }, contextWakeTasks.target.id);
    await page.waitForFunction(
      (id) => [...document.querySelectorAll(".wake-strip-task-row")]
        .some((row) => row.dataset.taskId === id),
      { timeout: 5000 },
      contextWakeTasks.target.id,
    );

    // Freeze an older Wake GET before d. The task delta must remove the local
    // projection immediately, and its tombstone must keep the delayed response
    // from resurrecting the completed event afterward.
    const staleWakeGate = mock.createWakeMutationGate("GET", {
      payload: {
        enabled: true,
        wakes: [{
          id: contextWakeTasks.target.id,
          title: "Slack exact context target",
          ref: { conversationId: "C1", threadTs: null, ts: wakeTargetTs },
          state: "asleep",
        }],
      },
    });
    await page.click("#slackMessagesConversationsRefresh");
    await withTimeout(staleWakeGate.seen, 5000, "stale Wake GET");
    await page.keyboard.press("d");
    await page.waitForFunction(
      (id) => !window.__slackMessages.state.wakes.some((wake) => wake.id === id),
      { timeout: 5000 },
      contextWakeTasks.target.id,
    );
    mock.setWakes([]);
    staleWakeGate.release();
    await page.waitForFunction(
      (id) =>
        window.__slackMessages.state.wakesLoading === false &&
        !window.__slackMessages.state.wakes.some((wake) => wake.id === id),
      { timeout: 5000 },
      contextWakeTasks.target.id,
    );
    const exactDState = await page.evaluate(async ({ targetId, decoyId }) => {
      const state = window.__slackMessages.state;
      const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
        response.json()
      );
      return {
        targetPresent: payload.tasks.some((task) => task.id === targetId),
        decoyPresent: payload.tasks.some((task) => task.id === decoyId),
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
        wakePresent: state.wakes.some((wake) => wake.id === targetId),
      };
    }, {
      targetId: contextWakeTasks.target.id,
      decoyId: contextWakeTasks.decoy.id,
    });
    record(
      "Slack Normal d completes the exact Wake task without closing its message window",
      !exactDState.targetPresent && !exactDState.wakePresent && exactDState.decoyPresent &&
        exactDState.masterId === contextWindowReopened.masterId &&
        exactDState.activeId === contextWindowReopened.activeId &&
        JSON.stringify(exactDState.ids) === JSON.stringify(contextWindowReopened.ids),
      JSON.stringify({ before: contextWindowReopened, after: exactDState }),
    );
    record(
      "a delayed stale Wake GET cannot resurrect the task removed by Normal d",
      staleWakeGate.used && !exactDState.targetPresent && !exactDState.wakePresent,
      JSON.stringify({ gateUsed: staleWakeGate.used, state: exactDState }),
    );
    await page.evaluate(async (id) => {
      await fetch("/api/tasks/done", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
    }, contextWakeTasks.decoy.id);

    const followedThreadRef = {
      conversationId: "C1",
      threadTs: THREAD_ROOT_ID.split(":")[1],
      ts: null,
    };
    const allWakeBaseline = await page.evaluate((threadTs) => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${threadTs}"]']`,
      );
      return row ? getComputedStyle(row).backgroundImage : null;
    }, followedThreadRef.threadTs);
    const threadContextTask = await page.evaluate(async () => {
      const response = await fetch("/api/tasks/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Slack whole-thread context target" }),
      });
      if (!response.ok) throw new Error(`thread task capture failed (${response.status})`);
      return response.json();
    });
    mock.setWakes([
      {
        // A quiet exact-root watch must not mask d/q's active whole-thread
        // event, but s must rearm this exact source before the container.
        id: "slack:wake-quiet-exact-root",
        title: "Quiet exact root watch",
        ref: {
          conversationId: "C1",
          threadTs: null,
          ts: followedThreadRef.threadTs,
        },
        state: "dropped",
      },
      {
        id: threadContextTask.id,
        title: "Slack whole-thread context target",
        ref: followedThreadRef,
        state: "tray",
      },
    ]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (threadTs) => {
        const row = document.querySelector(
          `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${threadTs}"]']`,
        );
        return !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying") &&
          row?.classList.contains("is-wake");
      },
      { timeout: 8000 },
      followedThreadRef.threadTs,
    );
    const allWoken = await page.evaluate((threadTs) => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${threadTs}"]']`,
      );
      const glyph = row?.querySelector(".slack-messages-destination-glyph");
      return {
        classWake: row?.classList.contains("is-wake"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
        glyphBackground: glyph ? getComputedStyle(glyph).backgroundColor : null,
      };
    }, followedThreadRef.threadTs);

    // The selected root is an exact-message target, but only the containing
    // whole thread is watched. q/d must fall back to that thread event while
    // preserving exact-message precedence when both watches exist.
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${THREAD_ROOT_ID}"] .slack-message-text`,
    );
    const exactSleepPosts = mock.requests.length;
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    await page.keyboard.type("4h");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (threadTs) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some(
          (wake) => wake.id === "slack:wake-quiet-exact-root" && wake.state === "asleep"
        ) && window.__slackMessages.state.wakes.some(
          (wake) => wake.ref.threadTs === threadTs && wake.ref.ts === null && wake.state === "tray"
        ),
      { timeout: 3000 },
      followedThreadRef.threadTs,
    );
    const exactSleepRequest = mock.requests.slice(exactSleepPosts).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    record(
      "Slack Normal s rearms a quiet exact message before its active containing thread",
      JSON.stringify(exactSleepRequest?.body?.ref) === JSON.stringify({
        conversationId: "C1", threadTs: null, ts: followedThreadRef.threadTs,
      }) && Number.isFinite(exactSleepRequest?.body?.sleepAt),
      JSON.stringify(exactSleepRequest?.body),
    );
    // Restore the separate d/q fixture: after a real s rearm, the now-asleep
    // exact task owns the context (q opens it; d leaves it asleep without
    // falling through), so it cannot demonstrate the quiet-exact fallthrough
    // this next block is meant to pin.
    mock.setWakes([
      {
        id: "slack:wake-quiet-exact-root",
        title: "Quiet exact root watch",
        ref: {
          conversationId: "C1",
          threadTs: null,
          ts: followedThreadRef.threadTs,
        },
        state: "dropped",
      },
      {
        id: threadContextTask.id,
        title: "Slack whole-thread context target",
        ref: followedThreadRef,
        state: "tray",
      },
    ]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (threadTs) => window.__slackMessages.state.wakes.some(
        (wake) => wake.id === "slack:wake-quiet-exact-root" && wake.state === "dropped"
      ) && window.__slackMessages.state.wakes.some(
        (wake) => wake.ref.threadTs === threadTs && wake.ref.ts === null && wake.state === "tray"
      ),
      { timeout: 8000 },
      followedThreadRef.threadTs,
    );
    const threadWindowBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    });
    await page.keyboard.press("q");
    await page.waitForFunction(
      (title) =>
        document.querySelector("#wakeView")?.hidden === false &&
        document.querySelector("#wakeDaySurface .wake-row.selected .nm")
          ?.textContent.includes(title),
      { timeout: 5000 },
      "Slack whole-thread context target",
    );
    const threadQSelected = await page.evaluate(
      () => document.querySelector("#wakeDaySurface .wake-row.selected .nm")
        ?.textContent.trim() || null,
    );
    await page.click("#wakeClose");
    await page.waitForFunction(
      () => document.querySelector("#wakeView")?.hidden === true,
      { timeout: 3000 },
    );
    await page.keyboard.press("d");
    await page.waitForFunction(
      (id) => !window.__slackMessages.state.wakes.some((wake) => wake.id === id),
      { timeout: 5000 },
      threadContextTask.id,
    );
    const threadDState = await page.evaluate(async (id) => {
      const state = window.__slackMessages.state;
      const payload = await fetch("/api/tasks", { cache: "no-store" }).then((response) =>
        response.json()
      );
      return {
        taskPresent: payload.tasks.some((task) => task.id === id),
        masterId: state.windows.masterId,
        activeId: state.windows.activeId,
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
      };
    }, threadContextTask.id);
    record(
      "Slack Normal q/d fall through a quiet exact watch to the active whole thread",
      threadQSelected?.includes("Slack whole-thread context target") &&
        !threadDState.taskPresent &&
        threadDState.masterId === threadWindowBefore.masterId &&
        threadDState.activeId === threadWindowBefore.activeId &&
        JSON.stringify(threadDState.ids) === JSON.stringify(threadWindowBefore.ids),
      JSON.stringify({
        selected: threadQSelected,
        before: threadWindowBefore,
        after: threadDState,
      }),
    );

    mock.setWakes([]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (threadTs) => {
        const row = document.querySelector(
          `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${threadTs}"]']`,
        );
        return !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying") &&
          window.__slackMessages.state.wakes.length === 0 &&
          !row?.classList.contains("is-wake");
      },
      { timeout: 8000 },
      followedThreadRef.threadTs,
    );
    const allUnwoken = await page.evaluate((threadTs) => {
      const row = document.querySelector(
        `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${threadTs}"]']`,
      );
      return {
        classWake: row?.classList.contains("is-wake"),
        backgroundImage: row ? getComputedStyle(row).backgroundImage : null,
      };
    }, followedThreadRef.threadTs);
    record(
      "a Wake destination is mauve-highlighted in All while it is watched",
      allWoken.classWake && allWoken.backgroundImage !== allWakeBaseline &&
        allWoken.glyphBackground && !allUnwoken.classWake &&
        allUnwoken.backgroundImage === allWakeBaseline,
      JSON.stringify({ baseline: allWakeBaseline, woken: allWoken, unwoken: allUnwoken }),
    );

    // `s` from a whole-thread navigation row intentionally keeps the thread
    // identity (rather than turning the thread root into an exact-message
    // watch). This is the source-side counterpart to the fresh-message case.
    await page.click(
      `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1","${followedThreadRef.threadTs}"]']`,
    );
    const threadSleepPosts = mock.requests.length;
    await page.keyboard.press("s");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageWakeDialog")?.hidden &&
        document.activeElement === document.querySelector("#slackMessageWakeSleep"),
      { timeout: 3000 },
    );
    await page.keyboard.type("3h");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (threadTs) => document.querySelector("#slackMessageWakeDialog")?.hidden &&
        window.__slackMessages.state.wakes.some((wake) =>
          wake.ref.conversationId === "C1" && wake.ref.threadTs === threadTs &&
            wake.ref.ts === null && wake.state === "asleep"
        ),
      { timeout: 3000 },
      followedThreadRef.threadTs,
    );
    const threadSleepRequest = mock.requests.slice(threadSleepPosts).find(
      (request) => request.method === "POST" &&
        request.pathname === "/api/slack/messages/wakes",
    );
    record(
      "s on an unwatched whole thread creates a sleeping thread Wake",
      JSON.stringify(threadSleepRequest?.body?.ref) === JSON.stringify(followedThreadRef) &&
        Number.isFinite(threadSleepRequest?.body?.sleepAt),
      JSON.stringify(threadSleepRequest?.body),
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("w");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (threadTs) => !window.__slackMessages.state.wakes.some(
        (wake) => wake.ref.conversationId === "C1" && wake.ref.threadTs === threadTs && wake.ref.ts === null,
      ),
      { timeout: 3000 },
      followedThreadRef.threadTs,
    );
    // The remaining assertions intentionally inspect the channel master, not
    // the thread we just opened from the navigation row.
    await page.click(
      `[data-message-list="all"] .slack-messages-nav-row[data-ref-key='["C1",null]']`,
    );
    await page.waitForFunction(
      (broadcastTs) => Boolean(document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${broadcastTs}"]`,
      )),
      { timeout: 8000 },
      THREAD_BROADCAST_TS,
    );

    const broadcastThreadContext = await page.evaluate(({ broadcastTs, rootId }) => {
      const broadcastRow = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${broadcastTs}"]`,
      );
      const rootRow = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="${rootId}"]`,
      );
      const body = broadcastRow?.querySelector(".slack-message-body");
      const meta = body?.querySelector(":scope > .slack-message-meta");
      const context = body?.querySelector(":scope > .slack-message-thread-reply-context");
      const copy = context?.querySelector(":scope > .slack-message-thread-reply-copy");
      const text = body?.querySelector(":scope > .slack-message-text");
      const copyStyle = copy ? getComputedStyle(copy) : null;
      return {
        tag: context?.tagName || null,
        type: context?.getAttribute("type") || null,
        label: context?.textContent.trim() || null,
        title: context?.title || null,
        ariaLabel: context?.getAttribute("aria-label") || null,
        copy: copy?.textContent || null,
        copyOverflow: copyStyle?.overflow || null,
        copyTextOverflow: copyStyle?.textOverflow || null,
        copyWhiteSpace: copyStyle?.whiteSpace || null,
        afterMeta: meta?.nextElementSibling === context,
        beforeText: context?.nextElementSibling === text,
        visible: Boolean(context?.getClientRects().length),
        rootHasContext: Boolean(
          rootRow?.querySelector(".slack-message-thread-reply-context"),
        ),
      };
    }, { broadcastTs: THREAD_BROADCAST_TS, rootId: THREAD_ROOT_ID });
    record(
      "a channel-visible thread broadcast identifies and previews its parent thread",
      broadcastThreadContext.tag === "BUTTON" &&
        broadcastThreadContext.type === "button" &&
        broadcastThreadContext.label ===
          "Replied to a thread: Person 22 — Thread root @Ada @platform 👀" &&
        broadcastThreadContext.copy === broadcastThreadContext.label &&
        broadcastThreadContext.title ===
          "View thread: Person 22 — Thread root @Ada @platform 👀" &&
        broadcastThreadContext.ariaLabel === broadcastThreadContext.label &&
        broadcastThreadContext.copyOverflow === "hidden" &&
        broadcastThreadContext.copyTextOverflow === "ellipsis" &&
        broadcastThreadContext.copyWhiteSpace === "nowrap" &&
        broadcastThreadContext.afterMeta && broadcastThreadContext.beforeText &&
        broadcastThreadContext.visible && !broadcastThreadContext.rootHasContext,
      JSON.stringify(broadcastThreadContext),
    );

    const broadcastFixture = mock.histories.C1.find(
      (item) => item.ts === THREAD_BROADCAST_TS,
    );
    broadcastFixture.threadTs = EMBEDDED_THREAD_ROOT_TS;
    broadcastFixture.threadRoot = message("C1", 16, {
      id: `C1:${EMBEDDED_THREAD_ROOT_TS}`,
      ts: EMBEDDED_THREAD_ROOT_TS,
      isThreadRoot: true,
      author: { id: "UEMBED", name: "Parent", avatarUrl: null, isBot: false },
      text: EMBEDDED_THREAD_PREVIEW,
      displayText: EMBEDDED_THREAD_PREVIEW,
    });
    mock.evictCachedConversation("C1");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    const embeddedThreadLabel = `Replied to a thread: ${EMBEDDED_THREAD_DESCRIPTION}`;
    await page.waitForFunction(
      ({ broadcastTs, label }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const context = view?.timelineEl.querySelector(
          `.slack-message-row[data-message-id="C1:${broadcastTs}"] ` +
            ".slack-message-thread-reply-context",
        );
        return !view?.loading && context?.textContent.trim() === label;
      },
      { timeout: 8000 },
      { broadcastTs: THREAD_BROADCAST_TS, label: embeddedThreadLabel },
    );
    const embeddedThreadContext = await page.evaluate(({ broadcastTs, rootTs }) => {
      const row = document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${broadcastTs}"]`,
      );
      const context = row?.querySelector(".slack-message-thread-reply-context");
      const copy = context?.querySelector(".slack-message-thread-reply-copy");
      return {
        label: context?.textContent.trim() || null,
        title: context?.title || null,
        ariaLabel: context?.getAttribute("aria-label") || null,
        rootPresent: Boolean(document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${rootTs}"]`,
        )),
        copyClipped: Boolean(copy && copy.scrollWidth > copy.clientWidth),
      };
    }, {
      broadcastTs: THREAD_BROADCAST_TS,
      rootTs: EMBEDDED_THREAD_ROOT_TS,
    });
    record(
      "an embedded parent previews a root outside history without splitting its emoji",
      embeddedThreadContext.label === embeddedThreadLabel &&
        embeddedThreadContext.title === `View thread: ${EMBEDDED_THREAD_DESCRIPTION}` &&
        embeddedThreadContext.ariaLabel === embeddedThreadLabel &&
        !embeddedThreadContext.rootPresent && embeddedThreadContext.copyClipped,
      JSON.stringify(embeddedThreadContext),
    );

    delete broadcastFixture.threadRoot;
    mock.setThreadRoot("C1", EMBEDDED_THREAD_ROOT_TS, message("C1", 16, {
      id: `C1:${EMBEDDED_THREAD_ROOT_TS}`,
      ts: EMBEDDED_THREAD_ROOT_TS,
      isThreadRoot: true,
      author: { id: "UEMBED", name: "Parent", avatarUrl: null, isBot: false },
      text: EMBEDDED_THREAD_PREVIEW,
      displayText: EMBEDDED_THREAD_PREVIEW,
    }));
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    await page.waitForFunction(
      (broadcastTs) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const context = view?.timelineEl.querySelector(
          `.slack-message-row[data-message-id="C1:${broadcastTs}"] ` +
            ".slack-message-thread-reply-context",
        );
        return !view?.loading && context?.textContent.trim() === "Replied to a thread";
      },
      { timeout: 8000 },
      THREAD_BROADCAST_TS,
    );
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${THREAD_BROADCAST_TS}"] .slack-message-thread-reply-context`,
    );
    await page.waitForFunction(
      ({ broadcastTs, threadTs, label }) => {
        const state = window.__slackMessages.state;
        const threadView = Object.values(state.viewsById).find((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
        );
        const channelView = state.viewsById[state.windows.masterId];
        const context = channelView?.timelineEl.querySelector(
          `.slack-message-row[data-message-id="C1:${broadcastTs}"] ` +
            ".slack-message-thread-reply-context",
        );
        return threadView?.hasLoaded && !threadView.loading &&
          context?.textContent.trim() === label;
      },
      { timeout: 8000 },
      {
        broadcastTs: THREAD_BROADCAST_TS,
        threadTs: EMBEDDED_THREAD_ROOT_TS,
        label: embeddedThreadLabel,
      },
    );
    const discoveredThreadContext = await page.evaluate(({ broadcastTs, threadTs, label }) => {
      const state = window.__slackMessages.state;
      const threadViews = Object.values(state.viewsById).filter((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const channelView = state.viewsById[state.windows.masterId];
      const context = channelView.timelineEl.querySelector(
        `.slack-message-row[data-message-id="C1:${broadcastTs}"] ` +
          ".slack-message-thread-reply-context",
      );
      const copy = context?.querySelector(".slack-message-thread-reply-copy");
      return {
        label: context?.textContent.trim() || null,
        title: context?.title || null,
        ariaLabel: context?.getAttribute("aria-label") || null,
        copyClipped: Boolean(copy && copy.scrollWidth > copy.clientWidth),
        rootAbsentFromChannel: !channelView.messages.some((message) => message.ts === threadTs),
        matchingThreadViews: threadViews.length,
        threadLoaded: Boolean(threadViews[0]?.hasLoaded && !threadViews[0]?.loading),
        activeThread: state.windows.activeId === threadViews[0]?.id,
        expectedLabel: label,
      };
    }, {
      broadcastTs: THREAD_BROADCAST_TS,
      threadTs: EMBEDDED_THREAD_ROOT_TS,
      label: embeddedThreadLabel,
    });
    record(
      "a generic reply cue repaints when opening the thread discovers its parent",
      discoveredThreadContext.label === embeddedThreadLabel &&
        discoveredThreadContext.title === `View thread: ${EMBEDDED_THREAD_DESCRIPTION}` &&
        discoveredThreadContext.ariaLabel === embeddedThreadLabel &&
        discoveredThreadContext.copyClipped &&
        discoveredThreadContext.rootAbsentFromChannel &&
        discoveredThreadContext.matchingThreadViews === 1 &&
        discoveredThreadContext.threadLoaded && discoveredThreadContext.activeThread,
      JSON.stringify(discoveredThreadContext),
    );
    await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      threadView?.closeButtonEl.click();
      state.discoveredThreads.delete(JSON.stringify(["C1", threadTs]));
    }, EMBEDDED_THREAD_ROOT_TS);
    mock.setThreadRoot("C1", EMBEDDED_THREAD_ROOT_TS, null);

    broadcastFixture.threadTs = THREAD_ROOT_ID.split(":")[1];
    mock.evictCachedConversation("C1");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    await page.waitForFunction(
      ({ broadcastTs, label }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const context = view?.timelineEl.querySelector(
          `.slack-message-row[data-message-id="C1:${broadcastTs}"] ` +
            ".slack-message-thread-reply-context",
        );
        return !view?.loading && context?.textContent.trim() === label;
      },
      { timeout: 8000 },
      { broadcastTs: THREAD_BROADCAST_TS, label: broadcastThreadContext.label },
    );

    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${THREAD_BROADCAST_TS}"] .slack-message-thread-reply-context`,
    );
    const parentThreadTs = THREAD_ROOT_ID.split(":")[1];
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find((candidate) =>
          candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
        );
        return view?.hasLoaded && !view.loading && state.windows.activeId === view.id;
      },
      { timeout: 8000 },
      parentThreadTs,
    );
    const broadcastThreadOpen = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const matches = Object.values(state.viewsById).filter((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const view = matches[0];
      return {
        ref: view?.ref || null,
        matchingViews: matches.length,
        active: state.windows.activeId === view?.id,
        peer: state.windows.masterId !== view?.id &&
          state.windows.orderedPeerIds.includes(view?.id),
        focused: document.activeElement === view?.element,
        mode: state.mode,
      };
    }, parentThreadTs);
    record(
      "the thread-reply cue opens and focuses its one parent-thread peer",
      broadcastThreadOpen.ref?.conversationId === "C1" &&
        broadcastThreadOpen.ref.threadTs === parentThreadTs &&
        broadcastThreadOpen.matchingViews === 1 && broadcastThreadOpen.active &&
        broadcastThreadOpen.peer && broadcastThreadOpen.focused &&
        broadcastThreadOpen.mode === "normal",
      JSON.stringify(broadcastThreadOpen),
    );

    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${THREAD_BROADCAST_TS}"] .slack-message-text`,
    );
    await page.keyboard.press("p");
    await page.waitForFunction(
      (ts) => window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      { timeout: 3000 },
      THREAD_BROADCAST_TS,
    );
    const broadcastReplyRef = await page.evaluate((ts) =>
      window.__slackMessages.state.pinnedRefs.find((ref) => ref.ts === ts) || null,
    THREAD_BROADCAST_TS);
    await page.keyboard.down("Shift");
    await page.keyboard.press("p");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (ts) => !window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      { timeout: 3000 },
      THREAD_BROADCAST_TS,
    );

    const rootTs = parentThreadTs;
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="${THREAD_ROOT_ID}"] .slack-message-text`,
    );
    await page.keyboard.press("p");
    await page.waitForFunction(
      (ts) => window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      { timeout: 3000 },
      rootTs,
    );
    const historyRootRef = await page.evaluate((ts) =>
      window.__slackMessages.state.pinnedRefs.find((ref) => ref.ts === ts) || null,
    rootTs);
    const threadEnterStart = await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      return {
        channelMasterId: state.windows.masterId,
        activeIsMaster: state.windows.activeId === state.windows.masterId,
        focusGroup: state.focusGroup,
        selectedMessageId: view?.selectedMessageId || null,
        selectedRow: Boolean(view?.timelineEl.querySelector(
          `.slack-message-row[data-message-id="${messageId}"].is-selected`,
        )),
        timelineFocused: document.activeElement === view?.timelineEl,
        activeTag: document.activeElement?.tagName || null,
        activeClass: document.activeElement?.className || null,
      };
    }, THREAD_ROOT_ID);
    record(
      "selected threaded message is ready for Enter dispatch",
      threadEnterStart.activeIsMaster && threadEnterStart.focusGroup === "windows" &&
        threadEnterStart.selectedMessageId === THREAD_ROOT_ID &&
        threadEnterStart.selectedRow && threadEnterStart.timelineFocused,
      JSON.stringify(threadEnterStart),
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (ts) => {
        const state = window.__slackMessages.state;
        return Object.values(state.viewsById).some((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === ts &&
            view.hasLoaded && !view.loading
        );
      },
      { timeout: 8000 },
      rootTs,
    );
    const threadRootState = await page.evaluate(({ channelMasterId, ts }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.threadTs === ts
      );
      const rootRow = view?.timelineEl.querySelector(
        `.slack-message-row[data-message-id="C1:${ts}"]`,
      );
      const pin = rootRow?.querySelector(".slack-message-pin");
      return {
        ref: state.pinnedRefs.find((item) => item.ts === ts) || null,
        buttonPinned: pin?.classList.contains("is-pinned"),
        buttonPressed: pin?.getAttribute("aria-pressed"),
        viewId: view?.id || null,
        matchingViews: Object.values(state.viewsById).filter((candidate) =>
          candidate.ref.conversationId === "C1" && candidate.ref.threadTs === ts
        ).length,
        isMaster: state.windows.masterId === view?.id,
        active: state.windows.activeId === view?.id,
        focused: document.activeElement === view?.element,
        formerMasterFirstPeer: state.windows.orderedPeerIds[0] === channelMasterId,
      };
    }, { channelMasterId: threadEnterStart.channelMasterId, ts: rootTs });
    record(
      "Enter on a selected threaded message promotes its thread to master",
      threadRootState.matchingViews === 1 && threadRootState.isMaster &&
        threadRootState.active && threadRootState.focused &&
        threadRootState.formerMasterFirstPeer,
      JSON.stringify(threadRootState),
    );
    record(
      "exact refs preserve a thread_broadcast parent while roots normalize across history and thread views",
      broadcastReplyRef?.conversationId === "C1" &&
        broadcastReplyRef.threadTs === rootTs &&
        broadcastReplyRef.ts === THREAD_BROADCAST_TS &&
        historyRootRef?.conversationId === "C1" && historyRootRef.threadTs === null &&
        historyRootRef.ts === rootTs &&
        JSON.stringify(threadRootState.ref) === JSON.stringify(historyRootRef) &&
        threadRootState.buttonPinned === true && threadRootState.buttonPressed === "true",
      JSON.stringify({ broadcastReplyRef, historyRootRef, threadRootState }),
    );
    await page.evaluate(({ viewId, ts }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[viewId];
      view?.timelineEl.querySelector(
        `.slack-message-row[data-message-id="C1:${ts}"] .slack-message-pin`,
      )?.click();
      view?.closeButtonEl.click();
    }, { viewId: threadRootState.viewId, ts: rootTs });
    await page.waitForFunction(
      ({ viewId, ts }) => !window.__slackMessages.state.viewsById[viewId] &&
        !window.__slackMessages.state.pinnedRefs.some((ref) => ref.ts === ts),
      { timeout: 3000 },
      { viewId: threadRootState.viewId, ts: rootTs },
    );
    // Keep the feature scenario isolated from later cursor-motion assertions.
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      if (master) master.selectedMessageId = null;
      for (const row of document.querySelectorAll(".slack-message-row.is-selected")) {
        row.classList.remove("is-selected");
        row.removeAttribute("aria-current");
      }
    });

    const safeRender = await page.evaluate((unsafeText) => {
      const texts = [...document.querySelectorAll(".slack-message-text")];
      const target = texts.find((element) => element.textContent === unsafeText);
      return {
        exactText: Boolean(target),
        injectedNode: Boolean(document.querySelector("#slackProbeXss")),
        marker: window.__slackProbeXss,
        boldText: target?.querySelector("strong")?.textContent ?? null,
      };
    }, UNSAFE_TEXT);
    record(
      "Slack-controlled text renders literally without creating markup",
      safeRender.exactText && !safeRender.injectedNode && safeRender.marker === 0,
      JSON.stringify(safeRender),
    );
    record(
      "an inline mrkdwn bold range renders as an inert <strong> without new markup",
      safeRender.boldText === "Literal" && !safeRender.injectedNode && safeRender.marker === 0,
      JSON.stringify(safeRender),
    );
    const sharedMessageRender = await page.evaluate(
      ({ sourceLabel, sourceUrl, text, ts }) => {
        const row = document.querySelector(
          `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"]`,
        );
        const body = row?.querySelector(".slack-message-body");
        const outerText = row?.querySelector(":scope .slack-message-text");
        const list = row?.querySelector(".slack-message-shared-list");
        const card = row?.querySelector(".slack-message-shared");
        const source = row?.querySelector("a.slack-message-shared-source");
        const mention = card?.querySelector(".slack-message-shared-text .slack-message-mention");
        const cardRect = card?.getBoundingClientRect();
        const bodyRect = body?.getBoundingClientRect();
        return {
          outerAuthor: row?.querySelector(":scope .slack-message-author")?.textContent,
          outerText: outerText?.textContent,
          outerTextDisplay: outerText ? getComputedStyle(outerText).display : null,
          listLabel: list?.getAttribute("aria-label"),
          privateCard: card?.classList.contains("is-private"),
          author: card?.querySelector(".slack-message-shared-author")?.textContent,
          sourceText: source?.textContent,
          sourceHref: source?.href || null,
          sourceTarget: source?.target || null,
          sourceRel: source?.rel || null,
          bodyText: card?.querySelector(".slack-message-shared-text")?.textContent,
          mentionCount: card?.querySelectorAll(
            ".slack-message-shared-text .slack-message-mention",
          ).length,
          mentionText: mention?.textContent,
          mentionId: mention?.dataset.mentionId,
          mentionMine: mention?.classList.contains("is-mine"),
          timestamp: card?.querySelector(".slack-message-shared-time")?.textContent,
          dateTime: card?.querySelector(".slack-message-shared-time")?.dateTime,
          rowNonblank: Boolean(row?.textContent.trim()),
          cardVisible: Boolean(cardRect && cardRect.width > 0 && cardRect.height > 0),
          cardFits: Boolean(
            cardRect &&
              bodyRect &&
              cardRect.left >= bodyRect.left - 1 &&
              cardRect.right <= bodyRect.right + 1
          ),
          injectedBody: Boolean(document.querySelector("#slackSharedProbeXss")),
          injectedAuthor: Boolean(document.querySelector("#slackSharedAuthorXss")),
          injectedSource: Boolean(document.querySelector("#slackSharedSourceXss")),
          marker: window.__slackSharedProbeXss,
          expected: { sourceLabel, sourceUrl, text },
        };
      },
      {
        sourceLabel: SHARED_PRIVATE_SOURCE,
        sourceUrl: SHARED_PRIVATE_URL,
        text: SHARED_PRIVATE_MESSAGE_TEXT,
        ts: SHARED_PRIVATE_MESSAGE_TS,
      },
    );
    record(
      "attachment-only private message shares render as a safe Slack-style nested card",
      sharedMessageRender.outerAuthor === "Person 26" &&
        sharedMessageRender.outerText === "" &&
        sharedMessageRender.outerTextDisplay === "none" &&
        sharedMessageRender.listLabel === "1 shared message" &&
        sharedMessageRender.privateCard &&
        sharedMessageRender.author ===
          'Original <b id="slackSharedAuthorXss">Person</b>' &&
        sharedMessageRender.sourceText === SHARED_PRIVATE_SOURCE &&
        sharedMessageRender.sourceHref === SHARED_PRIVATE_URL &&
        sharedMessageRender.sourceTarget === "_blank" &&
        sharedMessageRender.sourceRel.split(/\s+/).includes("noopener") &&
        sharedMessageRender.sourceRel.split(/\s+/).includes("noreferrer") &&
        sharedMessageRender.bodyText === SHARED_PRIVATE_MESSAGE_TEXT &&
        sharedMessageRender.mentionCount === 1 &&
        sharedMessageRender.mentionText === "@Ada" &&
        sharedMessageRender.mentionId === "U42" &&
        sharedMessageRender.mentionMine === false &&
        Boolean(sharedMessageRender.timestamp) &&
        sharedMessageRender.dateTime === "2024-03-09T16:00:00.000Z" &&
        sharedMessageRender.rowNonblank &&
        sharedMessageRender.cardVisible &&
        sharedMessageRender.cardFits &&
        !sharedMessageRender.injectedBody &&
        !sharedMessageRender.injectedAuthor &&
        !sharedMessageRender.injectedSource &&
        sharedMessageRender.marker === 0,
      JSON.stringify(sharedMessageRender),
    );
    await page.evaluate((ts) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const row = view.timelineEl.querySelector(
        `.slack-message-row[data-message-id="C1:${ts}"]`,
      );
      for (const selected of view.timelineEl.querySelectorAll(".slack-message-row.is-selected")) {
        selected.classList.remove("is-selected");
        selected.removeAttribute("aria-current");
      }
      view.selectedMessageId = row.dataset.messageId;
      row.classList.add("is-selected");
      row.setAttribute("aria-current", "true");
      window.__slackSharedSourceClicks = 0;
      row.querySelector(".slack-message-shared-source").addEventListener("click", (event) => {
        event.preventDefault();
        window.__slackSharedSourceClicks += 1;
      });
      view.element.focus({ preventScroll: true });
    }, SHARED_PRIVATE_MESSAGE_TS);
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    const sharedSourceKeyboardFocus = await page.evaluate(() => ({
      focused: document.activeElement?.classList.contains("slack-message-shared-source"),
      href: document.activeElement?.href || null,
    }));
    await page.keyboard.press("Enter");
    const sharedSourceKeyboardActivation = await page.evaluate(() => ({
      clicks: window.__slackSharedSourceClicks,
      stillFocused: document.activeElement?.classList.contains("slack-message-shared-source"),
    }));
    await page.keyboard.press("j");
    const sharedSourceKeyboardMotion = await page.evaluate((ts) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        moved: view.selectedMessageId !== `C1:${ts}`,
        windowFocused: document.activeElement === view.element,
        clicks: window.__slackSharedSourceClicks,
      };
    }, SHARED_PRIVATE_MESSAGE_TS);
    record(
      "Control+Enter reaches a shared-message source and motion restores window focus",
      sharedSourceKeyboardFocus.focused &&
        sharedSourceKeyboardFocus.href === SHARED_PRIVATE_URL &&
        sharedSourceKeyboardActivation.clicks === 1 &&
        sharedSourceKeyboardActivation.stillFocused &&
        sharedSourceKeyboardMotion.moved &&
        sharedSourceKeyboardMotion.windowFocused &&
        sharedSourceKeyboardMotion.clicks === 1,
      JSON.stringify({
        sharedSourceKeyboardFocus,
        sharedSourceKeyboardActivation,
        sharedSourceKeyboardMotion,
      }),
    );
    const linkedRender = await page.evaluate(({ displayText }) => {
      const text = [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
        .find((element) => element.textContent.includes("keep unsafe inert"));
      const links = [...(text?.querySelectorAll("a.slack-message-link") || [])];
      const link = links[0];
      let clicks = 0;
      link?.addEventListener("click", (event) => {
        event.preventDefault();
        clicks += 1;
      });
      link?.click();
      return {
        exactDisplay: text?.textContent === displayText,
        linkCount: links.length,
        href: link?.href || null,
        target: link?.target || null,
        rel: link?.rel || null,
        injectedNode: Boolean(document.querySelector("#slackLinkProbeXss")),
        marker: window.__slackLinkProbeXss,
        clicks,
      };
    }, { displayText: LINK_DISPLAY });
    record(
      "safe Slack links are clickable while labels stay literal and unsafe schemes stay inert",
      linkedRender.exactDisplay &&
        linkedRender.linkCount === 1 &&
        linkedRender.href === LINK_URL &&
        linkedRender.target === "_blank" &&
        linkedRender.rel.split(/\s+/).includes("noopener") &&
        linkedRender.rel.split(/\s+/).includes("noreferrer") &&
        !linkedRender.injectedNode &&
        linkedRender.marker === 0 &&
        linkedRender.clicks === 1,
      JSON.stringify(linkedRender),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const row = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((element) =>
          element.querySelector(".slack-message-text")?.textContent.includes("keep unsafe inert")
        );
      window.__slackLinkKeyboardRestore = {
        viewId: view.id,
        selectedMessageId: view.selectedMessageId,
        messageId: row.dataset.messageId,
        replyCount: view.messages.find((message) => message.id === row.dataset.messageId)
          ?.replyCount,
      };
      const linkedMessage = view.messages.find(
        (message) => message.id === row.dataset.messageId,
      );
      linkedMessage.replyCount = 1;
      for (const selected of view.timelineEl.querySelectorAll(".slack-message-row.is-selected")) {
        selected.classList.remove("is-selected");
        selected.removeAttribute("aria-current");
      }
      view.selectedMessageId = row.dataset.messageId;
      row.classList.add("is-selected");
      row.setAttribute("aria-current", "true");
      window.__slackLinkKeyboardClicks = 0;
      row.querySelector(".slack-message-link").addEventListener("click", (event) => {
        event.preventDefault();
        window.__slackLinkKeyboardClicks += 1;
      });
      view.element.focus({ preventScroll: true });
    });
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    const linkedKeyboardFocus = await page.evaluate(() => ({
      focused: document.activeElement?.classList.contains("slack-message-link"),
      href: document.activeElement?.href || null,
    }));
    await page.keyboard.press("Enter");
    const linkedKeyboardActivation = await page.evaluate(() => {
      const restore = window.__slackLinkKeyboardRestore;
      const state = window.__slackMessages.state;
      const view = state.viewsById[restore.viewId];
      const clicks = window.__slackLinkKeyboardClicks;
      view.element.focus({ preventScroll: true });
      return { clicks, focusRestored: document.activeElement === view.element };
    });
    record(
      "Control+Enter reaches a selected threaded message link and native Enter activates it",
      linkedKeyboardFocus.focused &&
        linkedKeyboardFocus.href === LINK_URL &&
        linkedKeyboardActivation.clicks === 1 &&
        linkedKeyboardActivation.focusRestored,
      JSON.stringify({ linkedKeyboardFocus, linkedKeyboardActivation }),
    );
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.keyboard.press("k");
    const linkedMotion = await page.evaluate((threadTs) => {
      const restore = window.__slackLinkKeyboardRestore;
      const state = window.__slackMessages.state;
      const view = state.viewsById[restore.viewId];
      return {
        selectedMessageId: view.selectedMessageId,
        expectedMessageId: `C1:${threadTs}`,
        windowFocused: document.activeElement === view.element,
        linkClicks: window.__slackLinkKeyboardClicks,
      };
    }, UNKNOWN_SUBSCRIPTION_THREAD_ROOT_TS);
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        return Object.values(state.viewsById).some((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === threadTs &&
            state.windows.masterId === view.id && state.windows.activeId === view.id
        );
      },
      { timeout: 8000 },
      UNKNOWN_SUBSCRIPTION_THREAD_ROOT_TS,
    );
    const linkedMotionThread = await page.evaluate((threadTs) => {
      const restore = window.__slackLinkKeyboardRestore;
      const state = window.__slackMessages.state;
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const result = {
        threadOpened: Boolean(threadView),
        threadIsMaster: state.windows.masterId === threadView?.id,
        threadActive: state.windows.activeId === threadView?.id,
        threadFocused: document.activeElement === threadView?.element,
        linkClicks: window.__slackLinkKeyboardClicks,
      };
      threadView?.closeButtonEl.click();
      const view = state.viewsById[restore.viewId];
      for (const selected of view.timelineEl.querySelectorAll(".slack-message-row.is-selected")) {
        selected.classList.remove("is-selected");
        selected.removeAttribute("aria-current");
      }
      view.selectedMessageId = restore.selectedMessageId;
      const linkedMessage = view.messages.find((message) => message.id === restore.messageId);
      if (linkedMessage) linkedMessage.replyCount = restore.replyCount;
      const previous = restore.selectedMessageId
        ? view.timelineEl.querySelector(
            `.slack-message-row[data-message-id="${CSS.escape(restore.selectedMessageId)}"]`,
          )
        : null;
      previous?.classList.add("is-selected");
      if (previous) previous.setAttribute("aria-current", "true");
      view.element.focus({ preventScroll: true });
      result.channelRestored =
        state.windows.masterId === view.id && document.activeElement === view.element;
      delete window.__slackLinkKeyboardRestore;
      return result;
    }, UNKNOWN_SUBSCRIPTION_THREAD_ROOT_TS);
    record(
      "message motion leaves inline-link focus so Return opens the newly selected thread",
      linkedMotion.selectedMessageId === linkedMotion.expectedMessageId &&
        linkedMotion.windowFocused &&
        linkedMotion.linkClicks === 1 &&
        linkedMotionThread.threadOpened &&
        linkedMotionThread.threadIsMaster &&
        linkedMotionThread.threadActive &&
        linkedMotionThread.threadFocused &&
        linkedMotionThread.linkClicks === 1 &&
        linkedMotionThread.channelRestored,
      JSON.stringify({ motion: linkedMotion, thread: linkedMotionThread }),
    );
    const richDisplay = await page.evaluate(() =>
      [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
        .some((element) => element.textContent === "Thread root @Ada @platform 👀"),
    );
    record("resolved mentions and standard emoji use display text in the timeline", richDisplay);
    const mentionHighlight = await page.evaluate(() => {
      const expected = "Ping @Probe User, cc @Ada; literal @Ada";
      const text = [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
        .find((element) => element.textContent === expected);
      const mentions = [...(text?.querySelectorAll(".slack-message-mention") || [])]
        .map((element) => {
          const style = getComputedStyle(element);
          return {
            text: element.textContent,
            id: element.dataset.mentionId,
            kind: element.dataset.mentionKind,
            mine: element.classList.contains("is-mine"),
            background: style.backgroundColor,
            fontWeight: style.fontWeight,
            boxShadow: style.boxShadow,
          };
        });
      return {
        text: text?.textContent || "",
        adaCount: text?.textContent.match(/@Ada/g)?.length || 0,
        mentions,
      };
    });
    const selfMention = mentionHighlight.mentions[0];
    const otherMention = mentionHighlight.mentions[1];
    const backgroundAlpha = (value) => {
      if (!value || value === "transparent") return 0;
      const modern = value.match(/\/\s*([\d.]+)\s*\)$/);
      if (modern) return Number(modern[1]);
      const legacy = value.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/);
      return legacy ? Number(legacy[1]) : 1;
    };
    record(
      "personal and other semantic mentions get distinct highlights while literal @ text stays plain",
      mentionHighlight.text === "Ping @Probe User, cc @Ada; literal @Ada" &&
        mentionHighlight.adaCount === 2 &&
        mentionHighlight.mentions.length === 2 &&
        selfMention?.text === "@Probe User" &&
        selfMention.id === "UBROWSER" &&
        selfMention.kind === "user" &&
        selfMention.mine === true &&
        otherMention?.text === "@Ada" &&
        otherMention.id === "U42" &&
        otherMention.kind === "user" &&
        otherMention.mine === false &&
        backgroundAlpha(otherMention.background) > 0 &&
        backgroundAlpha(selfMention.background) > backgroundAlpha(otherMention.background) &&
        Number(selfMention.fontWeight) > Number(otherMention.fontWeight) &&
        selfMention.boxShadow !== "none" &&
        otherMention.boxShadow === "none",
      JSON.stringify(mentionHighlight),
    );
    const emojiMention = await page.evaluate(() => {
      const text = [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
        .find((element) => element.textContent.startsWith("Emoji mention"));
      const mentions = [...(text?.querySelectorAll(".slack-message-mention") || [])];
      const image = mentions[0]?.querySelector("img.slack-inline-emoji");
      return {
        mentionCount: mentions.length,
        mentionText: mentions[0]?.textContent || "",
        mentionId: mentions[0]?.dataset.mentionId || null,
        imageCount: mentions[0]?.querySelectorAll("img.slack-inline-emoji").length || 0,
        imageAlt: image?.alt || null,
      };
    });
    record(
      "one semantic mention keeps text and custom emoji inside a single highlight pill",
      emojiMention.mentionCount === 1 &&
        emojiMention.mentionText === "@Ada " &&
        emojiMention.mentionId === "U42" &&
        emojiMention.imageCount === 1 &&
        emojiMention.imageAlt === ":party_parrot:",
      JSON.stringify(emojiMention),
    );
    const customDisplay = await page.evaluate(() => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((element) => element.querySelector(".slack-message-text")?.textContent.includes("Custom"));
      const text = row?.querySelector(".slack-message-text");
      const textImages = [...(text?.querySelectorAll("img.slack-inline-emoji") || [])];
      const reactionImage = row?.querySelector(
        ".slack-message-reaction img.slack-inline-emoji",
      );
      return {
        text: text?.textContent || "",
        imageCount: textImages.length,
        imageSources: textImages.map((image) => image.src),
        imageAlts: textImages.map((image) => image.alt),
        reactionSource: reactionImage?.src || null,
        reactionAlt: reactionImage?.alt || null,
        reactionNativeTitle: reactionImage?.getAttribute("title"),
      };
    });
    record(
      "known custom emoji and aliases render as safe images in text and reactions",
      customDisplay.imageCount === 2 &&
        customDisplay.imageSources.every((source) => source === "https://emoji.test/party-parrot.gif") &&
        JSON.stringify(customDisplay.imageAlts) ===
          JSON.stringify([":party_parrot:", ":parrot_alias:"]) &&
        customDisplay.reactionSource === "https://emoji.test/party-parrot.gif" &&
        customDisplay.reactionAlt === ":parrot_alias:" &&
        customDisplay.reactionNativeTitle === null,
      JSON.stringify(customDisplay),
    );
    record(
      "directory mention names render while unknown emoji remain literal text",
      customDisplay.text.includes("@Ada") && customDisplay.text.includes(":unknown:"),
      customDisplay.text,
    );

    const reactionTooltipSelector =
      '.slack-message-reaction[data-reaction-name="parrot_alias"]';
    await page.hover(reactionTooltipSelector);
    await page.waitForFunction(() => {
      const tooltip = document.querySelector(".slack-message-reaction-tooltip");
      return tooltip && !tooltip.hidden;
    });
    const hoveredReaction = await page.evaluate((selector) => {
      const chip = document.querySelector(selector);
      const tooltip = document.querySelector(".slack-message-reaction-tooltip");
      const rect = tooltip?.getBoundingClientRect();
      return {
        details: chip?.dataset.reactionDetails || null,
        tooltipText: tooltip?.textContent || null,
        role: tooltip?.getAttribute("role") || null,
        describedBy: chip?.getAttribute("aria-describedby") || null,
        tooltipId: tooltip?.id || null,
        title: chip?.getAttribute("title"),
        ariaLabel: chip?.getAttribute("aria-label") || null,
        insideViewport: Boolean(
          rect &&
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight
        ),
      };
    }, reactionTooltipSelector);
    const expectedReactionDetails =
      "Ada, Grace, and 1 other reacted with :parrot_alias:";
    record(
      "reaction hover shows known reactors and an honest unnamed remainder",
      hoveredReaction.details === expectedReactionDetails &&
        hoveredReaction.tooltipText === expectedReactionDetails &&
        hoveredReaction.insideViewport,
      JSON.stringify(hoveredReaction),
    );
    record(
      "reaction tooltip keeps click semantics as its accessible name",
      hoveredReaction.role === "tooltip" &&
        hoveredReaction.describedBy === hoveredReaction.tooltipId &&
        hoveredReaction.title === null &&
        hoveredReaction.ariaLabel === "Add :parrot_alias: reaction",
      JSON.stringify(hoveredReaction),
    );
    await page.evaluate(() => {
      document.documentElement.style.zoom = "1.25";
      document.documentElement.style.setProperty("--ui-scale-inv", "0.8");
    });
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    const zoomedReactionTooltip = await page.evaluate(() => {
      const tooltip = document.querySelector(".slack-message-reaction-tooltip");
      const rect = tooltip?.getBoundingClientRect();
      return {
        hidden: tooltip?.hidden,
        insideViewport: Boolean(
          rect &&
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight
        ),
      };
    });
    record(
      "reaction tooltip remains viewport-bound after app zoom changes",
      zoomedReactionTooltip.hidden === false && zoomedReactionTooltip.insideViewport,
      JSON.stringify(zoomedReactionTooltip),
    );
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("zoom");
      document.documentElement.style.removeProperty("--ui-scale-inv");
    });
    await page.hover(reactionTooltipSelector);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const tooltipPoint = await page.evaluate(() => {
      const rect = document.querySelector(".slack-message-reaction-tooltip")
        ?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
    });
    if (tooltipPoint) await page.mouse.move(tooltipPoint.x, tooltipPoint.y);
    await sleep(220);
    const hoverableReactionTooltip = await page.evaluate(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === false
    );
    record("reaction details remain open when the pointer moves onto them", hoverableReactionTooltip);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === true
    );
    record("Escape dismisses reaction details opened by hover", true);
    await page.mouse.move(2, 2);
    await page.evaluate((selector) => {
      const row = document.querySelector(selector)?.closest(".slack-message-row");
      row?.querySelector(".slack-message-text")?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true }),
      );
    }, reactionTooltipSelector);
    await page.keyboard.press("r");
    await page.waitForFunction((selector) => document.activeElement?.matches(selector), {},
      reactionTooltipSelector);
    await page.waitForFunction(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === false
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === true
    );
    const keyboardReaction = await page.evaluate((selector) => {
      const chip = document.querySelector(selector);
      return {
        focused: document.activeElement === chip,
        describedBy: chip?.getAttribute("aria-describedby") || null,
        outlineStyle: getComputedStyle(chip).outlineStyle,
        outlineWidth: getComputedStyle(chip).outlineWidth,
      };
    }, reactionTooltipSelector);
    record(
      "r reaches selected-message reaction details and Escape dismisses without moving focus",
      keyboardReaction.focused &&
        keyboardReaction.describedBy === null &&
        keyboardReaction.outlineStyle !== "none" &&
        keyboardReaction.outlineWidth !== "0px",
      JSON.stringify(keyboardReaction),
    );
    await page.keyboard.press("r");
    await page.waitForFunction(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === false
    );
    const reactionScrollTop = await page.evaluate((selector) => {
      const timeline = document.querySelector(selector)?.closest(".slack-message-timeline");
      const previous = timeline?.scrollTop || 0;
      if (timeline) timeline.scrollTop = timeline.scrollHeight;
      return previous;
    }, reactionTooltipSelector);
    await page.waitForFunction(() =>
      document.querySelector(".slack-message-reaction-tooltip")?.hidden === true
    );
    const clippedReaction = await page.evaluate((selector) => ({
      describedBy: document.querySelector(selector)?.getAttribute("aria-describedby") || null,
      focused: document.activeElement === document.querySelector(selector),
    }), reactionTooltipSelector);
    record(
      "scrolling a reaction outside its timeline dismisses the portal tooltip",
      clippedReaction.describedBy === null && clippedReaction.focused,
      JSON.stringify(clippedReaction),
    );
    await page.evaluate(({ selector, scrollTop }) => {
      const timeline = document.querySelector(selector)?.closest(".slack-message-timeline");
      if (timeline) timeline.scrollTop = scrollTop;
    }, { selector: reactionTooltipSelector, scrollTop: reactionScrollTop });

    await page.evaluate((threadTs) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === `C1:${threadTs}`);
      row?.scrollIntoView({ block: "center" });
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    await page.waitForFunction(
      (threadTs, imageId, failedImageId) => {
        const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
          .find((item) => item.dataset.messageId === `C1:${threadTs}`);
        const image = row?.querySelector(
          `.slack-message-file[data-file-id="${imageId}"] .slack-message-file-preview img`,
        );
        const failed = row?.querySelector(
          `.slack-message-file[data-file-id="${failedImageId}"]`,
        );
        return image?.complete && image.naturalWidth > 0 &&
          failed?.classList.contains("is-preview-unavailable");
      },
      { timeout: 8000 },
      UNSUBSCRIBED_THREAD_ROOT_TS,
      IMAGE_FILE_ID,
      FAILED_IMAGE_FILE_ID,
    );
    const fileDisplay = await page.evaluate(
      ({ threadTs, imageId, failedImageId, pdfId, snippetId }) => {
        const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
          .find((item) => item.dataset.messageId === `C1:${threadTs}`);
        const body = row?.querySelector(".slack-message-body");
        const files = body?.querySelector(":scope > .slack-message-files");
        const text = body?.querySelector(":scope > .slack-message-text");
        const summary = body?.querySelector(":scope > .slack-message-thread-summary");
        const actions = body?.querySelector(":scope > .slack-message-actions");
        const imageItem = files?.querySelector(`[data-file-id="${imageId}"]`);
        const image = imageItem?.querySelector(".slack-message-file-preview img");
        const imagePreview = imageItem?.querySelector("button.slack-message-file-preview");
        const imageCard = imageItem?.querySelector("a.slack-message-file-card");
        const imageUrl = image?.src ? new URL(image.src) : null;
        const imageRect = image?.getBoundingClientRect();
        const previewRect = imagePreview?.getBoundingClientRect();
        const pdfItem = files?.querySelector(`[data-file-id="${pdfId}"]`);
        const pdfCard = pdfItem?.querySelector(".slack-message-file-card");
        const snippetItem = files?.querySelector(`[data-file-id="${snippetId}"]`);
        const snippetCard = snippetItem?.querySelector(".slack-message-file-card");
        const snippet = snippetItem?.querySelector(".slack-message-file-snippet pre");
        const failedItem = files?.querySelector(`[data-file-id="${failedImageId}"]`);
        const failedFallback = failedItem?.querySelector(
          ".slack-message-file-preview-fallback",
        );
        const failedCard = failedItem?.querySelector(".slack-message-file-card");
        return {
          fileCount: files?.querySelectorAll(":scope > .slack-message-file").length || 0,
          ariaLabel: files?.getAttribute("aria-label") || null,
          image: {
            origin: imageUrl?.origin || null,
            pathname: imageUrl?.pathname || null,
            key: imageUrl?.searchParams.get("key") || null,
            loading: image?.loading || null,
            decoding: image?.decoding || null,
            naturalWidth: image?.naturalWidth || 0,
            naturalHeight: image?.naturalHeight || 0,
            width: image?.getAttribute("width") || null,
            height: image?.getAttribute("height") || null,
            alt: image?.alt || null,
            privateUrlInDom: Boolean(row?.innerHTML.includes("files.slack.com")),
            aspectRatio:
              imagePreview?.style.getPropertyValue("--slack-file-aspect-ratio") || null,
            previewTag: imagePreview?.tagName || null,
            previewHref: imagePreview?.getAttribute("href") || null,
            previewTarget: imagePreview?.getAttribute("target") || null,
            previewHasPopup: imagePreview?.getAttribute("aria-haspopup") || null,
            objectFit: image ? getComputedStyle(image).objectFit : null,
            renderedRatio:
              imageRect?.height > 0 ? imageRect.width / imageRect.height : null,
            fullyVisible: Boolean(
              imageRect && previewRect &&
                imageRect.left >= previewRect.left - 1 &&
                imageRect.right <= previewRect.right + 1 &&
                imageRect.top >= previewRect.top - 1 &&
                imageRect.bottom <= previewRect.bottom + 1 &&
                image.scrollHeight <= image.clientHeight + 1
            ),
            cardTarget: imageCard?.target || null,
            cardRel: imageCard?.rel || null,
            name: imageCard?.querySelector(".slack-message-file-name")?.textContent || null,
            details: imageCard?.querySelector(".slack-message-file-details")?.textContent || null,
          },
          pdf: {
            name: pdfCard?.querySelector(".slack-message-file-name")?.textContent || null,
            details: pdfCard?.querySelector(".slack-message-file-details")?.textContent || null,
            href: pdfCard?.href || null,
            target: pdfCard?.target || null,
            rel: pdfCard?.rel || null,
            imageCount: pdfItem?.querySelectorAll("img").length || 0,
          },
          snippet: {
            text: snippet?.textContent || null,
            cardTag: snippetCard?.tagName || null,
            href: snippetCard?.getAttribute("href") || null,
            truncated: snippetItem?.querySelector(
              ".slack-message-file-snippet-truncated",
            )?.textContent || null,
          },
          failed: {
            unavailable: failedItem?.classList.contains("is-preview-unavailable") || false,
            fallbackVisible: Boolean(failedFallback && !failedFallback.hidden),
            fallbackText: failedFallback?.textContent || null,
            cardName: failedCard?.querySelector(".slack-message-file-name")?.textContent || null,
          },
          truncatedText: files?.querySelector(".slack-message-files-truncated")?.textContent || null,
          filesAfterText: text?.nextElementSibling === files,
          summaryAfterFiles: files?.nextElementSibling === summary,
          actionsAfterSummary: summary?.nextElementSibling === actions,
          filesFitBody: Boolean(
            files && body && files.scrollWidth <= body.clientWidth + 1 &&
              files.getBoundingClientRect().right <= body.getBoundingClientRect().right + 1
          ),
          injectedNode: Boolean(
            document.querySelector("#slackFileProbeXss, #slackFileSnippetXss"),
          ),
          marker: window.__slackFileProbeXss,
        };
      },
      {
        threadTs: UNSUBSCRIBED_THREAD_ROOT_TS,
        imageId: IMAGE_FILE_ID,
        failedImageId: FAILED_IMAGE_FILE_ID,
        pdfId: PDF_FILE_ID,
        snippetId: SNIPPET_FILE_ID,
      },
    );
    record(
      "image files use a keyed same-origin portrait preview with decoded dimensions and no crop",
      fileDisplay.image.origin === baseUrl &&
        fileDisplay.image.pathname ===
          `/api/slack/messages/files/${IMAGE_FILE_ID}/preview` &&
        fileDisplay.image.key === MEDIA_KEY && fileDisplay.image.loading === "lazy" &&
        fileDisplay.image.decoding === "async" && fileDisplay.image.naturalWidth === 2 &&
        fileDisplay.image.naturalHeight === 4 && fileDisplay.image.width === "2" &&
        fileDisplay.image.height === "4" && fileDisplay.image.aspectRatio === "2 / 4" &&
        fileDisplay.image.previewTag === "BUTTON" && fileDisplay.image.previewHref === null &&
        fileDisplay.image.previewTarget === null && fileDisplay.image.previewHasPopup === "dialog" &&
        fileDisplay.image.objectFit === "contain" && fileDisplay.image.fullyVisible &&
        Math.abs(fileDisplay.image.renderedRatio - 0.5) < 0.02 &&
        fileDisplay.image.cardTarget === "_blank" &&
        fileDisplay.image.cardRel === "noopener noreferrer" &&
        fileDisplay.image.alt === "Architecture <script>diagram</script>" &&
        !fileDisplay.image.privateUrlInDom,
      JSON.stringify(fileDisplay.image),
    );

    await page.evaluate((imageId) => {
      const preview = document.querySelector(
        `.slack-message-file[data-file-id="${imageId}"] .slack-message-file-preview`,
      );
      preview?.focus({ preventScroll: true });
      preview?.click();
    }, IMAGE_FILE_ID);
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageImageLightbox")?.hidden,
      { timeout: 3000 },
    );
    const enlargedImage = await page.evaluate(() => {
      const lightbox = document.querySelector("#slackMessageImageLightbox");
      const image = document.querySelector("#slackMessageLightboxImage");
      return {
        hidden: lightbox?.hidden,
        role: lightbox?.getAttribute("role") || null,
        modal: lightbox?.getAttribute("aria-modal") || null,
        src: image?.src || null,
        alt: image?.alt || null,
        naturalWidth: image?.naturalWidth || 0,
        naturalHeight: image?.naturalHeight || 0,
        renderedRatio: image?.clientHeight > 0 ? image.clientWidth / image.clientHeight : null,
        caption: document.querySelector("#slackMessageLightboxCaption")?.textContent || null,
        closeFocused: document.activeElement?.id === "slackMessageLightboxClose",
      };
    });
    record(
      "clicking an image enlarges it locally instead of opening Slack",
      enlargedImage.hidden === false && enlargedImage.role === "dialog" &&
        enlargedImage.modal === "true" && enlargedImage.src.startsWith(baseUrl) &&
        enlargedImage.src.includes(`/api/slack/messages/files/${IMAGE_FILE_ID}/preview`) &&
        enlargedImage.alt === "Architecture <script>diagram</script>" &&
        enlargedImage.naturalWidth === 2 && enlargedImage.naturalHeight === 4 &&
        Math.abs(enlargedImage.renderedRatio - 0.5) < 0.02 &&
        enlargedImage.caption === FILE_UNSAFE_TITLE && enlargedImage.closeFocused,
      JSON.stringify(enlargedImage),
    );
    await page.keyboard.press("Escape");
    const closedEnlargedImage = await page.evaluate((imageId) => ({
      hidden: document.querySelector("#slackMessageImageLightbox")?.hidden,
      hasSrc: document.querySelector("#slackMessageLightboxImage")?.hasAttribute("src"),
      previewFocused: document.activeElement === document.querySelector(
        `.slack-message-file[data-file-id="${imageId}"] .slack-message-file-preview`,
      ),
    }), IMAGE_FILE_ID);
    record(
      "Escape closes the enlarged image, clears private media, and restores preview focus",
      closedEnlargedImage.hidden === true && !closedEnlargedImage.hasSrc &&
        closedEnlargedImage.previewFocused,
      JSON.stringify(closedEnlargedImage),
    );
    record(
      "image and generic file metadata remain compact, literal, and safely linked",
      fileDisplay.fileCount === 4 && fileDisplay.ariaLabel === "4 attached files" &&
        fileDisplay.image.name === FILE_UNSAFE_TITLE &&
        fileDisplay.image.details === "PNG image · 2.0 MB" &&
        fileDisplay.pdf.name === "Quarterly report" &&
        fileDisplay.pdf.details === "PDF · 1.5 KB" &&
        fileDisplay.pdf.href ===
          `https://browser-probe.slack.com/files/UBROWSER/${PDF_FILE_ID}/quarterly-report.pdf` &&
        fileDisplay.pdf.target === "_blank" &&
        fileDisplay.pdf.rel === "noopener noreferrer" &&
        fileDisplay.pdf.imageCount === 1 && !fileDisplay.injectedNode &&
        fileDisplay.marker === 0,
      JSON.stringify({ image: fileDisplay.image, pdf: fileDisplay.pdf }),
    );
    record(
      "plain-text snippets reject unsafe permalinks and expose truncation without creating markup",
      fileDisplay.snippet.text === FILE_SNIPPET_TEXT &&
        fileDisplay.snippet.cardTag === "DIV" && fileDisplay.snippet.href === null &&
        fileDisplay.snippet.truncated === "Preview truncated" &&
        !fileDisplay.injectedNode && fileDisplay.marker === 0,
      JSON.stringify(fileDisplay.snippet),
    );
    record(
      "failed preview loads keep a visible fallback and persistent metadata card",
      fileDisplay.failed.unavailable && fileDisplay.failed.fallbackVisible &&
        fileDisplay.failed.fallbackText === "File preview unavailable" &&
        fileDisplay.failed.cardName === "Missing preview" &&
        /files were omitted/i.test(fileDisplay.truncatedText),
      JSON.stringify({ failed: fileDisplay.failed, truncated: fileDisplay.truncatedText }),
    );
    record(
      "file previews sit between message text and thread controls without overflowing the master",
      fileDisplay.filesAfterText && fileDisplay.summaryAfterFiles &&
        fileDisplay.actionsAfterSummary && fileDisplay.filesFitBody,
      JSON.stringify({
        filesAfterText: fileDisplay.filesAfterText,
        summaryAfterFiles: fileDisplay.summaryAfterFiles,
        actionsAfterSummary: fileDisplay.actionsAfterSummary,
        filesFitBody: fileDisplay.filesFitBody,
      }),
    );
    const mediaRequests = mock.requests.filter((request) =>
      request.method === "GET" &&
        /^\/api\/slack\/messages\/files\/[^/]+\/preview$/.test(request.pathname)
    );
    const requestedMediaIds = new Set(
      mediaRequests.map((request) => request.pathname.split("/").at(-2)),
    );
    record(
      "the browser requests only preview-enabled file endpoints with the status media key and no credentials",
      requestedMediaIds.has(IMAGE_FILE_ID) && requestedMediaIds.has(FAILED_IMAGE_FILE_ID) &&
        requestedMediaIds.has(PDF_FILE_ID) && !requestedMediaIds.has(SNIPPET_FILE_ID) &&
        mediaRequests.every((request) =>
          new URLSearchParams(request.search).get("key") === MEDIA_KEY &&
            !request.authorization
        ),
      mediaRequests.map((request) => `${request.pathname}${request.search}`).join(", "),
    );

    await page.click("#slackMessagesMaster .slack-message-window-identity");
    const fileKeyboardStart = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const linkedRow = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((row) =>
          row.querySelector(".slack-message-text")?.textContent.includes("keep unsafe inert")
        );
      for (const selected of view.timelineEl.querySelectorAll(".slack-message-row.is-selected")) {
        selected.classList.remove("is-selected");
        selected.removeAttribute("aria-current");
      }
      view.selectedMessageId = linkedRow?.dataset.messageId || null;
      linkedRow?.classList.add("is-selected");
      if (linkedRow) linkedRow.setAttribute("aria-current", "true");
      return {
        group: state.focusGroup,
        activeMaster: state.windows.activeId === state.windows.masterId,
        windowFocused: document.activeElement === view.element,
        selectedHasLink: Boolean(linkedRow?.querySelector(".slack-message-link")),
      };
    });
    await page.keyboard.press("Enter");
    const fileKeyboardFocus = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      const active = document.activeElement;
      return {
        group: state.focusGroup,
        activeTag: active?.tagName || null,
        activeClass: active?.className || null,
        fileId: active?.closest(".slack-message-file")?.dataset.fileId || null,
        firstFileControl: active === view.timelineEl.querySelector(
          ".slack-message-file-preview, .slack-message-file-card[href]",
        ),
      };
    });
    record(
      "Enter bridges the focused message window to its first file control",
      fileKeyboardStart.group === "windows" && fileKeyboardStart.activeMaster &&
        fileKeyboardStart.windowFocused && fileKeyboardStart.selectedHasLink &&
        fileKeyboardFocus.group === "windows" &&
        fileKeyboardFocus.activeTag === "BUTTON" &&
        fileKeyboardFocus.activeClass === "slack-message-file-preview" &&
        fileKeyboardFocus.fileId === IMAGE_FILE_ID && fileKeyboardFocus.firstFileControl,
      JSON.stringify({ start: fileKeyboardStart, focus: fileKeyboardFocus }),
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessageImageLightbox")?.hidden,
      {
      timeout: 3000,
      },
    );
    const filePreviewEnter = await page.evaluate(() => ({
      lightboxOpen: !document.querySelector("#slackMessageImageLightbox")?.hidden,
      closeFocused: document.activeElement?.id === "slackMessageLightboxClose",
      group: window.__slackMessages.state.focusGroup,
    }));
    record(
      "Enter on a focused image preview opens the local enlarged view",
      filePreviewEnter.lightboxOpen && filePreviewEnter.closeFocused &&
        filePreviewEnter.group === "windows",
      JSON.stringify(filePreviewEnter),
    );
    await page.keyboard.press("Escape");

    const readActiveFileControl = () => page.evaluate(() => ({
      fileId: document.activeElement?.closest(".slack-message-file")?.dataset.fileId || null,
      className: document.activeElement?.className || null,
      group: window.__slackMessages.state.focusGroup,
    }));
    const rovingFileControls = [];
    await page.keyboard.press("Tab");
    rovingFileControls.push(await readActiveFileControl());
    await page.keyboard.press("Tab");
    rovingFileControls.push(await readActiveFileControl());
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    rovingFileControls.push(await readActiveFileControl());
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    rovingFileControls.push(await readActiveFileControl());
    await page.evaluate(() => {
      window.__slackFileLaterNativeClicks = 0;
      document.activeElement?.addEventListener(
        "click",
        (event) => {
          event.preventDefault();
          window.__slackFileLaterNativeClicks += 1;
        },
        { once: true },
      );
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__slackFileLaterNativeClicks === 1, {
      timeout: 3000,
    });
    const laterFileNativeEnter = await readActiveFileControl();
    await page.keyboard.press("Tab");
    rovingFileControls.push(await readActiveFileControl());
    record(
      "Tab and Shift+Tab rove through every visible file preview and card",
      JSON.stringify(rovingFileControls) === JSON.stringify([
        { fileId: IMAGE_FILE_ID, className: "slack-message-file-card", group: "windows" },
        { fileId: PDF_FILE_ID, className: "slack-message-file-preview", group: "windows" },
        { fileId: IMAGE_FILE_ID, className: "slack-message-file-card", group: "windows" },
        { fileId: PDF_FILE_ID, className: "slack-message-file-card", group: "windows" },
        { fileId: FAILED_IMAGE_FILE_ID, className: "slack-message-file-card", group: "windows" },
      ]) && laterFileNativeEnter.fileId === PDF_FILE_ID &&
        laterFileNativeEnter.className === "slack-message-file-card" &&
        laterFileNativeEnter.group === "windows",
      JSON.stringify({ controls: rovingFileControls, laterNativeEnter: laterFileNativeEnter }),
    );
    const fileCardAppPost = await page.evaluate(() => window.__slackAppOpenPosts.at(-1) ?? null);
    record(
      "native Enter on a focused file card asks the desktop app for that file",
      fileCardAppPost === JSON.stringify({ fileId: PDF_FILE_ID }),
      String(fileCardAppPost),
    );

    await page.keyboard.press("Tab");
    const linkAfterFiles = await page.evaluate(() => ({
      group: window.__slackMessages.state.focusGroup,
      isMessageLink: document.activeElement?.classList.contains("slack-message-link"),
      href: document.activeElement?.href || null,
    }));
    await page.keyboard.press("Tab");
    const sharedSourceAfterLink = await page.evaluate(() => ({
      group: window.__slackMessages.state.focusGroup,
      isSharedSource: document.activeElement?.classList.contains(
        "slack-message-shared-source",
      ),
      href: document.activeElement?.href || null,
    }));
    await page.keyboard.press("Tab");
    const fileForwardBoundary = await page.evaluate(() => ({
      group: window.__slackMessages.state.focusGroup,
      navigationFocused: document.activeElement === document.querySelector(
        "#slackMessagesNavigation",
      ),
    }));
    await page.click("#slackMessagesMaster .slack-message-window-identity");
    await page.keyboard.press("Enter");
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    const fileBackwardBoundary = await page.evaluate(() => ({
      group: window.__slackMessages.state.focusGroup,
      navigationFocused: document.activeElement === document.querySelector(
        "#slackMessagesNavigation",
      ),
    }));
    record(
      "timeline-control roving includes message and shared-source links and returns at either boundary",
      linkAfterFiles.group === "windows" &&
        linkAfterFiles.isMessageLink &&
        linkAfterFiles.href === LINK_URL &&
        sharedSourceAfterLink.group === "windows" &&
        sharedSourceAfterLink.isSharedSource &&
        sharedSourceAfterLink.href === SHARED_PRIVATE_URL &&
        fileForwardBoundary.group === "navigation" &&
        fileForwardBoundary.navigationFocused &&
        fileBackwardBoundary.group === "navigation" &&
        fileBackwardBoundary.navigationFocused,
      JSON.stringify({
        linkAfterFiles,
        sharedSourceAfterLink,
        forward: fileForwardBoundary,
        backward: fileBackwardBoundary,
      }),
    );

    const threadSummaryPlacement = await page.evaluate((threadTs) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === `C1:${threadTs}`);
      const body = row?.querySelector(".slack-message-body");
      const text = body?.querySelector(":scope > .slack-message-text");
      const files = body?.querySelector(":scope > .slack-message-files");
      const summary = body?.querySelector(":scope > .slack-message-thread-summary");
      const actions = body?.querySelector(":scope > .slack-message-actions");
      const threadButton = summary?.querySelector(":scope > .slack-message-thread-open");
      const primaryActions = actions?.querySelector(":scope > .slack-message-primary-actions");
      const replyButton = primaryActions?.querySelector(":scope > .slack-message-reply");
      const openInSlack = primaryActions?.querySelector(":scope > .slack-message-open-slack");
      return {
        label: threadButton?.textContent.trim() || null,
        title: threadButton?.title || null,
        filesAfterText: text?.nextElementSibling === files,
        summaryAfterFiles: files?.nextElementSibling === summary,
        actionsAfterSummary: summary?.nextElementSibling === actions,
        threadInsideActions: Boolean(actions?.querySelector(".slack-message-thread-open")),
        replyInsideActions: Boolean(replyButton),
        openNextToReply:
          replyButton?.parentElement === primaryActions &&
          replyButton?.nextElementSibling === openInSlack,
        openLabel: openInSlack?.textContent.trim() || null,
        openHref: openInSlack?.href || null,
        openTarget: openInSlack?.getAttribute("target") || null,
        openRel: openInSlack?.getAttribute("rel") || null,
        threadHeight: threadButton?.getBoundingClientRect().height || 0,
        replyHeight: replyButton?.getBoundingClientRect().height || 0,
      };
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    record(
      "thread continuation stays compact after the message text and attached files",
      threadSummaryPlacement.label === "1 reply" &&
        /^View replies/.test(threadSummaryPlacement.title || "") &&
        threadSummaryPlacement.filesAfterText &&
        threadSummaryPlacement.summaryAfterFiles &&
        threadSummaryPlacement.actionsAfterSummary &&
        !threadSummaryPlacement.threadInsideActions &&
        threadSummaryPlacement.replyInsideActions &&
        threadSummaryPlacement.openNextToReply &&
        threadSummaryPlacement.openLabel === "Open in Slack ↗" &&
        threadSummaryPlacement.openHref ===
          "https://browser-probe.slack.com/archives/C1/p1710000023000100?thread_ts=1710000023.000100&cid=C1" &&
        threadSummaryPlacement.openTarget === "_blank" &&
        threadSummaryPlacement.openRel === "noopener noreferrer" &&
        threadSummaryPlacement.threadHeight > 0 &&
        threadSummaryPlacement.threadHeight < threadSummaryPlacement.replyHeight,
      JSON.stringify(threadSummaryPlacement),
    );

    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${UNSUBSCRIBED_THREAD_ROOT_TS}"] .slack-message-text`,
    );
    const unsubscribedKeyboardStart = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const row = master?.timelineEl.querySelector(
        `.slack-message-row[data-message-id="C1:${threadTs}"]`,
      );
      return {
        channelMasterId: state.windows.masterId,
        threadControl: Boolean(row?.querySelector(".slack-message-thread-open")),
        selected: row?.classList.contains("is-selected"),
        timelineFocused: document.activeElement === master?.timelineEl,
      };
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        return Object.values(state.viewsById).some((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === threadTs &&
            view.hasLoaded && !view.loading
        );
      },
      { timeout: 8000 },
      UNSUBSCRIBED_THREAD_ROOT_TS,
    );
    const unsubscribedOpenState = await page.evaluate(({ channelMasterId, threadTs }) => {
      const state = window.__slackMessages.state;
      const refKey = JSON.stringify(["C1", threadTs]);
      const allRefs = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].map((row) => row.dataset.refKey);
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      return {
        discovered: state.discoveredThreads.has(refKey),
        rootSubscribed: state.discoveredThreads.get(refKey)?.root?.threadSubscribed,
        open: Boolean(threadView),
        allContains: allRefs.includes(refKey),
        matchingViews: Object.values(state.viewsById).filter((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
        ).length,
        channelRemainsMaster: state.windows.masterId === channelMasterId,
        firstPeer: state.windows.orderedPeerIds[0] === threadView?.id,
        active: state.windows.activeId === threadView?.id,
        focused: document.activeElement === threadView?.element,
      };
    }, {
      channelMasterId: unsubscribedKeyboardStart.channelMasterId,
      threadTs: UNSUBSCRIBED_THREAD_ROOT_TS,
    });
    record(
      "Shift+Enter on a selected threaded message inserts its thread below the remembered master",
      unsubscribedKeyboardStart.threadControl && unsubscribedKeyboardStart.selected &&
        unsubscribedKeyboardStart.timelineFocused &&
        unsubscribedOpenState.matchingViews === 1 &&
        unsubscribedOpenState.channelRemainsMaster && unsubscribedOpenState.firstPeer &&
        unsubscribedOpenState.active && unsubscribedOpenState.focused,
      JSON.stringify({ start: unsubscribedKeyboardStart, open: unsubscribedOpenState }),
    );
    record(
      "an unsubscribed timeline thread remains directly openable without entering All",
      unsubscribedKeyboardStart.threadControl && unsubscribedOpenState.discovered &&
        unsubscribedOpenState.rootSubscribed === false && unsubscribedOpenState.open &&
        !unsubscribedOpenState.allContains,
      JSON.stringify(unsubscribedOpenState),
    );

    const peerMediaLayout = await page.evaluate(({ threadTs, imageId }) => {
      const threadView = Object.values(window.__slackMessages.state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const body = threadView?.element?.querySelector(".slack-message-body");
      const files = body?.querySelector(".slack-message-files");
      const preview = files?.querySelector(".slack-message-file-preview");
      const bodyRect = body?.getBoundingClientRect();
      const filesRect = files?.getBoundingClientRect();
      const image = files?.querySelector(
        `.slack-message-file[data-file-id="${imageId}"] .slack-message-file-preview img`,
      );
      const imageRect = image?.getBoundingClientRect();
      const previewRect = preview?.getBoundingClientRect();
      return {
        count: files?.querySelectorAll(":scope > .slack-message-file").length || 0,
        fit: Boolean(
          body && files && bodyRect && filesRect &&
            files.scrollWidth <= body.clientWidth + 1 &&
            filesRect.left >= bodyRect.left - 1 && filesRect.right <= bodyRect.right + 1
        ),
        previewMaxHeight: preview ? getComputedStyle(preview).maxHeight : null,
        imageMaxHeight: image ? getComputedStyle(image).maxHeight : null,
        portraitFullyVisible: Boolean(
          imageRect && previewRect &&
            imageRect.left >= previewRect.left - 1 &&
            imageRect.right <= previewRect.right + 1 &&
            imageRect.top >= previewRect.top - 1 &&
            imageRect.bottom <= previewRect.bottom + 1 &&
            Math.abs(imageRect.width / imageRect.height - 0.5) < 0.02
        ),
        gridColumns: files ? getComputedStyle(files).gridTemplateColumns : null,
      };
    }, { threadTs: UNSUBSCRIBED_THREAD_ROOT_TS, imageId: IMAGE_FILE_ID });
    record(
      "peer message windows collapse file previews to one bounded responsive column",
      peerMediaLayout.count === 4 && peerMediaLayout.fit &&
        peerMediaLayout.previewMaxHeight === "170px" &&
        peerMediaLayout.imageMaxHeight === "170px" && peerMediaLayout.portraitFullyVisible &&
        !String(peerMediaLayout.gridColumns || "").includes(" "),
      JSON.stringify(peerMediaLayout),
    );

    const unsubscribedOpenInSlack = await page.evaluate((threadTs) => {
      const threadView = Object.values(window.__slackMessages.state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const link = threadView?.element?.querySelector(".slack-message-window-open-slack");
      return {
        hidden: link?.hidden,
        href: link?.href || null,
        target: link?.getAttribute("target") || null,
        rel: link?.getAttribute("rel") || null,
        label: link?.textContent.trim() || null,
      };
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    record(
      "an explicitly opened unsubscribed thread links to its exact Slack thread in a safe new tab",
      unsubscribedOpenInSlack.hidden === false &&
        unsubscribedOpenInSlack.href ===
          "https://browser-probe.slack.com/archives/C1/p1710000023000100?thread_ts=1710000023.000100&cid=C1" &&
        unsubscribedOpenInSlack.target === "_blank" &&
        unsubscribedOpenInSlack.rel === "noopener noreferrer" &&
        unsubscribedOpenInSlack.label === "Slack ↗",
      JSON.stringify(unsubscribedOpenInSlack),
    );

    const unsafeWorkspaceLink = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const link = threadView?.element?.querySelector(".slack-message-window-open-slack");
      const trustedWorkspaceUrl = state.status.workspace.url;
      state.status.workspace.url = "https://browser-probe.slack.com.evil.test/";
      threadView?.pinButtonEl.click();
      const untrusted = { hidden: link?.hidden, href: link?.getAttribute("href") || null };
      state.status.workspace.url = trustedWorkspaceUrl;
      threadView?.pinButtonEl.click();
      return {
        untrusted,
        restored: { hidden: link?.hidden, href: link?.href || null },
        stillPinned: state.pinnedRefs.some((ref) =>
          ref.conversationId === "C1" && ref.threadTs === threadTs
        ),
      };
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    record(
      "thread links reject lookalike non-Slack workspace hosts",
      unsafeWorkspaceLink.untrusted.hidden === true &&
        unsafeWorkspaceLink.untrusted.href === null &&
        unsafeWorkspaceLink.restored.hidden === false &&
        unsafeWorkspaceLink.restored.href === unsubscribedOpenInSlack.href &&
        !unsafeWorkspaceLink.stillPinned,
      JSON.stringify(unsafeWorkspaceLink),
    );

    const pinnedUnsubscribedState = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const refKey = JSON.stringify(["C1", threadTs]);
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      threadView?.pinButtonEl.click();
      const pinnedRefs = [...document.querySelectorAll(
        '[data-message-list="pinned"] .slack-messages-nav-row',
      )].map((row) => row.dataset.refKey);
      const allRefs = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].map((row) => row.dataset.refKey);
      return {
        statePinned: state.pinnedRefs.some((ref) =>
          ref.conversationId === "C1" && ref.threadTs === threadTs
        ),
        pinnedContains: pinnedRefs.includes(refKey),
        allContains: allRefs.includes(refKey),
      };
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    record(
      "an unsubscribed thread stays visible when explicitly pinned but remains absent from All",
      pinnedUnsubscribedState.statePinned && pinnedUnsubscribedState.pinnedContains &&
        !pinnedUnsubscribedState.allContains,
      JSON.stringify(pinnedUnsubscribedState),
    );

    await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      threadView?.pinButtonEl.click();
      threadView?.closeButtonEl.click();
      const master = state.viewsById[state.windows.masterId];
      if (master) master.selectedMessageId = null;
      for (const row of document.querySelectorAll(".slack-message-row.is-selected")) {
        row.classList.remove("is-selected");
        row.removeAttribute("aria-current");
      }
      document.querySelector(
        '[data-message-list="all"] .slack-messages-destination',
      )?.click();
    }, UNSUBSCRIBED_THREAD_ROOT_TS);
    await page.waitForFunction(
      () => Object.keys(window.__slackMessages.state.viewsById).length === 1 &&
        window.__slackMessages.state.pinnedRefs.length === 0 &&
        window.__slackMessages.state.focusGroup === "navigation",
      { timeout: 3000 },
    );

    await page.click("#slackMessagesMaster .slack-message-window-identity");
    // This capability fixture focuses the preview directly below. Enter now
    // legitimately opens the channel's restored selected message when threaded.
    const filesScopeBefore = await page.evaluate((fileId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const item = view?.timelineEl.querySelector(
        `.slack-message-file[data-file-id="${fileId}"]`,
      );
      const preview = item?.querySelector("button.slack-message-file-preview");
      const maxScroll = Math.max(0, view.timelineEl.scrollHeight - view.timelineEl.clientHeight);
      view.timelineEl.scrollTop = Math.min(173, maxScroll);
      preview?.focus({ preventScroll: true });
      return {
        scrollTop: view.timelineEl.scrollTop,
        focusedFileId: document.activeElement?.closest(".slack-message-file")?.dataset.fileId || null,
        focusedClass: document.activeElement?.className || null,
      };
    }, IMAGE_FILE_ID);
    const filesScopeRequestStart = mock.requests.length;
    const directoryFailureStart = mock.directoryFailureCount();
    mock.failNextDirectoryRead();
    mock.setFilesCapability(false);
    await page.evaluate(() => {
      document.querySelector("#slackMessagesConversationsRefresh")?.click();
    });
    await page.waitForFunction(
      ({ fileId, scrollTop }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const item = document.querySelector(
          `.slack-message-file[data-file-id="${fileId}"]`,
        );
        const fallback = item?.querySelector(".slack-message-file-preview-fallback");
        return state.status?.capabilities?.files === false &&
          !state.directoryLoading &&
          fallback && !fallback.hidden &&
          !item.querySelector(".slack-message-file-preview, img") &&
          document.activeElement?.closest(".slack-message-file")?.dataset.fileId === fileId &&
          document.activeElement?.classList.contains("slack-message-file-card") &&
          Math.abs(view.timelineEl.scrollTop - scrollTop) <= 1;
      },
      { timeout: 8000 },
      { fileId: IMAGE_FILE_ID, scrollTop: filesScopeBefore.scrollTop },
    );
    const filesScopeDisplay = await page.evaluate(({ fileId, previewFileIds }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const item = document.querySelector(
        `.slack-message-file[data-file-id="${fileId}"]`,
      );
      const fallback = item?.querySelector(".slack-message-file-preview-fallback");
      const card = item?.querySelector("a.slack-message-file-card");
      const previewItems = [...document.querySelectorAll(".slack-message-file")]
        .filter((candidate) => previewFileIds.includes(candidate.dataset.fileId));
      return {
        capability: state.status?.capabilities?.files,
        directoryError: state.directoryError?.code || null,
        fallbackText: fallback?.textContent || null,
        fallbackRole: fallback?.getAttribute("role") || null,
        fallbackVisible: Boolean(fallback && !fallback.hidden),
        scopeFallbackCount: previewItems.filter((candidate) =>
          candidate.querySelector(".slack-message-file-preview-fallback")?.textContent ===
            "Preview requires files:read — reinstall the Slack app, then reconnect."
        ).length,
        stalePreviewCount: previewItems.reduce(
          (count, candidate) =>
            count + candidate.querySelectorAll(".slack-message-file-preview, img").length,
          0,
        ),
        scrollTop: view?.timelineEl.scrollTop ?? null,
        focusedFileId: document.activeElement?.closest(".slack-message-file")?.dataset.fileId || null,
        focusedClass: document.activeElement?.className || null,
        cardName: card?.querySelector(".slack-message-file-name")?.textContent || null,
        cardHref: card?.href || null,
        cardTarget: card?.target || null,
        cardRel: card?.rel || null,
      };
    }, {
      fileId: IMAGE_FILE_ID,
      previewFileIds: [IMAGE_FILE_ID, PDF_FILE_ID, FAILED_IMAGE_FILE_ID],
    });
    const filesScopePreviewRequests = mock.requests
      .slice(filesScopeRequestStart)
      .filter((request) =>
        request.method === "GET" &&
          /^\/api\/slack\/messages\/files\/[^/]+\/preview$/.test(request.pathname)
      );
    record(
      "files:false rerenders immediately with guidance even when its fresh directory read fails",
      filesScopeBefore.focusedFileId === IMAGE_FILE_ID &&
        filesScopeBefore.focusedClass === "slack-message-file-preview" &&
        mock.directoryFailureCount() === directoryFailureStart + 1 &&
        filesScopeDisplay.capability === false &&
        filesScopeDisplay.directoryError === "slack_unavailable" &&
        filesScopeDisplay.fallbackVisible &&
        filesScopeDisplay.fallbackText ===
          "Preview requires files:read — reinstall the Slack app, then reconnect." &&
        filesScopeDisplay.fallbackRole === "status" &&
        filesScopeDisplay.scopeFallbackCount === 3 &&
        filesScopeDisplay.focusedFileId === IMAGE_FILE_ID &&
        filesScopeDisplay.focusedClass === "slack-message-file-card" &&
        Math.abs(filesScopeDisplay.scrollTop - filesScopeBefore.scrollTop) <= 1,
      JSON.stringify({ before: filesScopeBefore, after: filesScopeDisplay }),
    );
    record(
      "scope-blocked files remove stale preview nodes, make no media request, and retain the safe card",
      filesScopePreviewRequests.length === 0 &&
        filesScopeDisplay.stalePreviewCount === 0 &&
        filesScopeDisplay.cardName === FILE_UNSAFE_TITLE &&
        filesScopeDisplay.cardHref ===
          `https://browser-probe.slack.com/files/UBROWSER/${IMAGE_FILE_ID}/architecture.png` &&
        filesScopeDisplay.cardTarget === "_blank" &&
        filesScopeDisplay.cardRel === "noopener noreferrer",
      JSON.stringify({ display: filesScopeDisplay, requests: filesScopePreviewRequests }),
    );

    mock.setFilesCapability(true);
    await page.evaluate(() => {
      document.querySelector("#slackMessagesConversationsRefresh")?.click();
    });
    await page.waitForFunction(
      ({ imageId, failedImageId }) => {
        const state = window.__slackMessages.state;
        const imageItem = document.querySelector(
          `.slack-message-file[data-file-id="${imageId}"]`,
        );
        const image = imageItem?.querySelector(".slack-message-file-preview img");
        const failedItem = document.querySelector(
          `.slack-message-file[data-file-id="${failedImageId}"]`,
        );
        return state.status?.capabilities?.files === true &&
          !state.directoryLoading && image?.complete && image.naturalWidth > 0 &&
          failedItem?.classList.contains("is-preview-unavailable") &&
          failedItem.querySelector(".slack-message-file-preview-fallback")?.textContent ===
            "File preview unavailable";
      },
      { timeout: 8000 },
      { imageId: IMAGE_FILE_ID, failedImageId: FAILED_IMAGE_FILE_ID },
    );
    const restoredFilesCapability = await page.evaluate(() => ({
      capability: window.__slackMessages.state.status?.capabilities?.files,
      scopeGuidanceCount: [...document.querySelectorAll(
        ".slack-message-file-preview-fallback",
      )].filter((fallback) => fallback.textContent.includes("files:read")).length,
      loadedPreviewCount: [...document.querySelectorAll(
        ".slack-message-file-preview img",
      )].filter((image) => image.complete && image.naturalWidth > 0).length,
    }));
    record(
      "restoring files:true restores ordinary previews and generic decode/network fallback behavior",
      restoredFilesCapability.capability === true &&
        restoredFilesCapability.scopeGuidanceCount === 0 &&
        restoredFilesCapability.loadedPreviewCount >= 2,
      JSON.stringify(restoredFilesCapability),
    );

    mock.histories.C1.find((item) => item.ts === "1710000022.000100").threadSubscribed = false;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        const root = state.discoveredThreads.get(JSON.stringify(["C1", threadTs]))?.root;
        const allRefs = [...document.querySelectorAll(
          '[data-message-list="all"] .slack-messages-nav-row',
        )].map((row) => row.dataset.refKey);
        return !state.viewsById[state.windows.masterId].loading &&
          root?.threadSubscribed === false &&
          !allRefs.includes(JSON.stringify(["C1", threadTs]));
      },
      { timeout: 8000 },
      "1710000022.000100",
    );
    const unsubscribedAfterRefresh = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const allRefs = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].map((row) => row.dataset.refKey);
      return {
        discoveredCount: state.discoveredThreads.size,
        allRowCount: allRefs.length,
        allContains: allRefs.includes(JSON.stringify(["C1", threadTs])),
      };
    }, "1710000022.000100");
    record(
      "a subscribed-to-unsubscribed refresh removes the thread from All without forgetting it",
      unsubscribedAfterRefresh.discoveredCount === 5 &&
        unsubscribedAfterRefresh.allRowCount === 31 &&
        !unsubscribedAfterRefresh.allContains,
      JSON.stringify(unsubscribedAfterRefresh),
    );

    mock.histories.C1.find((item) => item.ts === "1710000022.000100").threadSubscribed = true;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].refreshButtonEl.click();
    });
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        const root = state.discoveredThreads.get(JSON.stringify(["C1", threadTs]))?.root;
        const allRefs = [...document.querySelectorAll(
          '[data-message-list="all"] .slack-messages-nav-row',
        )].map((row) => row.dataset.refKey);
        return !state.viewsById[state.windows.masterId].loading &&
          root?.threadSubscribed === true &&
          allRefs.includes(JSON.stringify(["C1", threadTs]));
      },
      { timeout: 8000 },
      "1710000022.000100",
    );
    await page.evaluate(() => {
      document.querySelector(
        '[data-message-list="all"] .slack-messages-destination',
      )?.click();
    });

    await page.keyboard.press("/");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );
    await page.keyboard.type("definitely-no-slack-destination");
    await page.waitForFunction(
      () => window.__slackMessages.state.searchResults.length === 0,
      { timeout: 3000 },
    );
    await page.keyboard.press("ArrowDown");
    const emptySearchIndex = await page.evaluate(
      () => window.__slackMessages.state.searchSelectedIndex,
    );
    await page.$eval("#slackMessagesSearchInput", (input) => {
      input.value = "beta";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitForFunction(
      () => window.__slackMessages.state.searchResults.length >= 1,
      { timeout: 3000 },
    );
    const matchingSearch = await page.evaluate(() => ({
      index: window.__slackMessages.state.searchSelectedIndex,
      resultCount: window.__slackMessages.state.searchResults.length,
      conversationId: window.__slackMessages.state.searchResults[0]?.ref.conversationId,
      threadTs: window.__slackMessages.state.searchResults[0]?.ref.threadTs,
      selectedRows: document.querySelectorAll(
        "#slackMessagesSearchResults .slack-messages-search-result[aria-selected='true']",
      ).length,
      selectedTitle: document.querySelector(
        "#slackMessagesSearchResults .slack-messages-search-result[aria-selected='true'] .search-result-title",
      )?.textContent.trim(),
    }));
    record(
      "zero-result search ArrowDown keeps a valid index for the next matching query",
      emptySearchIndex === 0 && matchingSearch.index === 0 &&
        matchingSearch.resultCount === 2 && matchingSearch.conversationId === "C2" &&
        matchingSearch.threadTs === null && matchingSearch.selectedRows === 1 &&
        /beta/i.test(matchingSearch.selectedTitle || ""),
      JSON.stringify({ emptySearchIndex, matchingSearch }),
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );

    const upperKey = async (key) => {
      await page.keyboard.down("Shift");
      await page.keyboard.press(key.toLowerCase());
      await page.keyboard.up("Shift");
    };

    await page.keyboard.press("j");
    const discoveredThreadNav = await page.evaluate(() => ({
      conversationId: window.__slackMessages.state.navigation.selectedRefByBox.all?.conversationId,
      threadTs: window.__slackMessages.state.navigation.selectedRefByBox.all?.threadTs,
    }));
    await page.keyboard.press("j");
    const lowerNav = await page.evaluate(() => ({
      box: window.__slackMessages.state.navigation.activeBox,
      selected: window.__slackMessages.state.navigation.selectedRefByBox.all?.conversationId,
    }));
    await upperKey("J");
    const upperNav = await page.evaluate(() => window.__slackMessages.state.navigation.activeBox);
    await upperKey("K");
    // Flat activity order from C1 (row 0): C2's followed thread, then C1's own
    // thread. Both are thread rows — j walks destinations, not groups.
    record(
      "navigation j/k changes rows while J/K changes boxes",
      discoveredThreadNav.conversationId === "C2" &&
        discoveredThreadNav.threadTs === TRACKED_FOLLOWED_THREAD_ROOT_TS &&
        lowerNav.box === "all" && lowerNav.selected === "C1" && upperNav === "pinned" &&
        await page.evaluate(() => window.__slackMessages.state.navigation.activeBox === "all"),
      JSON.stringify({ discoveredThreadNav, lowerNav, upperNav }),
    );

    const navBeforeG = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return JSON.stringify(state.navigation.selectedRefByBox[state.navigation.activeBox]);
    });
    await page.keyboard.press("g");
    const navAfterOneG = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        prefix: state.motionPrefix,
        selected: JSON.stringify(
          state.navigation.selectedRefByBox[state.navigation.activeBox],
        ),
      };
    });
    await upperKey("G");
    const navAfterG = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const box = state.navigation.activeBox;
      const rows = [...document.querySelectorAll(
        `[data-message-list="${box}"] .slack-messages-nav-row`,
      )];
      return {
        prefix: state.motionPrefix,
        selectedIndex: rows.findIndex((row) => row.classList.contains("is-selected")),
        rowCount: rows.length,
      };
    });
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    const navAfterGg = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const box = state.navigation.activeBox;
      const rows = [...document.querySelectorAll(
        `[data-message-list="${box}"] .slack-messages-nav-row`,
      )];
      return {
        prefix: state.motionPrefix,
        selectedIndex: rows.findIndex((row) => row.classList.contains("is-selected")),
      };
    });
    record(
      "navigation G/gg jumps to the last/first loaded destination",
      navAfterOneG.prefix === "g" && navAfterOneG.selected === navBeforeG &&
        navAfterG.prefix === null && navAfterG.rowCount > 1 &&
        navAfterG.selectedIndex === navAfterG.rowCount - 1 &&
        navAfterGg.prefix === null && navAfterGg.selectedIndex === 0,
      JSON.stringify({ navAfterOneG, navAfterG, navAfterGg }),
    );
    // gg parked on row 0 (C1). C2's own row is third down in the flat activity
    // order — the two thread rows at 1 and 2 come first.
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("j");

    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const master = state.viewsById[state.windows.masterId];
        return master?.ref.conversationId === "C2" && master.hasLoaded && !master.loading;
      },
      { timeout: 8000 },
    );
    const enterFocus = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      return {
        master: master?.ref.conversationId || null,
        active: state.viewsById[state.windows.activeId]?.ref.conversationId || null,
        group: state.focusGroup,
        focused: document.activeElement === master?.element,
      };
    });
    record(
      "Enter opens the selected destination as master and focuses its window",
      enterFocus.master === "C2" && enterFocus.active === "C2" &&
        enterFocus.group === "windows" && enterFocus.focused,
      JSON.stringify(enterFocus),
    );
    await page.keyboard.press("d");
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        return Object.keys(state.viewsById).length === 1 &&
          state.viewsById[state.windows.masterId]?.ref.conversationId === "C1";
      },
      { timeout: 3000 },
    );
    await page.keyboard.press("Tab");

    const shiftEnter = async () => {
      await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Shift");
    };
    await shiftEnter();
    await page.waitForFunction(
      () => Object.keys(window.__slackMessages.state.viewsById).length === 2 &&
        Object.values(window.__slackMessages.state.viewsById).every((view) => view.hasLoaded),
      { timeout: 8000 },
    );
    const firstInsert = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const active = state.viewsById[state.windows.activeId];
      return {
        order: [state.windows.masterId, ...state.windows.orderedPeerIds]
          .map((id) => state.viewsById[id].ref.conversationId),
        active: active?.ref.conversationId || null,
        group: state.focusGroup,
        focused: document.activeElement === active?.element,
      };
    });
    record(
      "Shift+Enter inserts below the remembered master and focuses its window",
      JSON.stringify(firstInsert.order) === JSON.stringify(["C1", "C2"]) &&
        firstInsert.active === "C2" && firstInsert.group === "windows" &&
        firstInsert.focused,
      JSON.stringify(firstInsert),
    );

    await page.keyboard.press("Tab");
    await page.evaluate(() => {
      window.__slackMessages.state.navigation.selectedRefByBox.all = {
        conversationId: "C3",
        threadTs: null,
      };
    });
    await shiftEnter();
    await page.waitForFunction(
      () => Object.keys(window.__slackMessages.state.viewsById).length === 3 &&
        Object.values(window.__slackMessages.state.viewsById).every((view) => view.hasLoaded),
      { timeout: 8000 },
    );
    const secondInsert = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return [state.windows.masterId, ...state.windows.orderedPeerIds]
        .map((id) => state.viewsById[id].ref.conversationId);
    });
    record(
      "Shift+Enter inserts directly after a remembered peer",
      JSON.stringify(secondInsert) === JSON.stringify(["C1", "C2", "C3"]),
      secondInsert.join(" → "),
    );

    await page.screenshot({ path: SCREENSHOT, fullPage: true });
    record(
      "full-page populated layout screenshot captured",
      fs.existsSync(SCREENSHOT) && fs.statSync(SCREENSHOT).size > 0,
      SCREENSHOT,
    );

    await page.keyboard.press("Tab");
    await page.evaluate(() => {
      window.__slackMessages.state.navigation.selectedRefByBox.all = {
        conversationId: "C2",
        threadTs: null,
      };
    });
    const beforeDuplicate = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
        count: Object.keys(state.viewsById).length,
      };
    });
    const readsBeforeDuplicate = mock.requests.filter((request) =>
      request.method === "GET" && /\/(history|threads)\//.test(`${request.pathname}/`),
    ).length;
    await shiftEnter();
    await sleep(150);
    const afterDuplicate = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        ids: [state.windows.masterId, ...state.windows.orderedPeerIds],
        count: Object.keys(state.viewsById).length,
        active: state.viewsById[state.windows.activeId]?.ref.conversationId,
      };
    });
    const readsAfterDuplicate = mock.requests.filter((request) =>
      request.method === "GET" && /\/(history|threads)\//.test(`${request.pathname}/`),
    ).length;
    record(
      "opening an existing destination suppresses duplicates and extra reads",
      beforeDuplicate.count === afterDuplicate.count &&
        JSON.stringify(beforeDuplicate.ids) === JSON.stringify(afterDuplicate.ids) &&
        afterDuplicate.active === "C2" && readsBeforeDuplicate === readsAfterDuplicate,
      JSON.stringify(afterDuplicate),
    );

    await upperKey("J");
    const rememberedWindowId = await page.evaluate(() => window.__slackMessages.state.windows.activeId);
    await page.keyboard.press("Tab");
    const restoredNavigation = await page.evaluate(() => ({
      group: window.__slackMessages.state.focusGroup,
      box: window.__slackMessages.state.navigation.activeBox,
      selected: window.__slackMessages.state.navigation.selectedRefByBox.all?.conversationId,
    }));
    await page.keyboard.press("Tab");
    const restoredWindow = await page.evaluate((expectedId) => {
      const state = window.__slackMessages.state;
      const activeWindow = state.viewsById[state.windows.activeId]?.element;
      return {
        group: state.focusGroup,
        expected: state.windows.activeId === expectedId,
        navRemembered: document.querySelector('[data-message-box="all"]')?.classList.contains("is-remembered-focus"),
        windowActive: activeWindow?.classList.contains("is-active-focus"),
      };
    }, rememberedWindowId);
    record(
      "Tab restores both group-local targets with distinct remembered/active outlines",
      restoredNavigation.group === "navigation" && restoredNavigation.box === "all" &&
        restoredNavigation.selected === "C2" && restoredWindow.group === "windows" &&
        restoredWindow.expected && restoredWindow.navRemembered && restoredWindow.windowActive,
      JSON.stringify({ restoredNavigation, restoredWindow }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const maxScroll = Math.max(0, view.timelineEl.scrollHeight - view.timelineEl.clientHeight);
      view.timelineEl.scrollTop = Math.min(300, maxScroll);
    });
    const activeBeforeLowerJ = await page.evaluate(() => window.__slackMessages.state.windows.activeId);
    await page.keyboard.press("j");
    await sleep(450);
    const lowerWindow = await page.evaluate((expected) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[expected];
      const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
      const selectedRows = rows.filter((row) => row.classList.contains("is-selected"));
      const selected = selectedRows[0] || null;
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const selectedRect = selected?.getBoundingClientRect();
      return {
        sameWindow: state.windows.activeId === expected,
        scrollTop: view.timelineEl.scrollTop,
        selectedCount: selectedRows.length,
        selectedId: selected?.dataset.messageId || null,
        selectedIndex: selected ? rows.indexOf(selected) : -1,
        stateSelectedId: view.selectedMessageId,
        ariaCurrent: selected?.getAttribute("aria-current") || null,
        outlineStyle: selected ? getComputedStyle(selected).outlineStyle : null,
        centerDelta: selectedRect
          ? Math.abs(
              selectedRect.top + selectedRect.height / 2 -
              (timelineRect.top + timelineRect.height / 2),
            )
          : null,
      };
    }, activeBeforeLowerJ);
    await page.keyboard.press("k");
    await sleep(450);
    const upperMessage = await page.evaluate((expected) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[expected];
      const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
      const selectedRows = rows.filter((row) => row.classList.contains("is-selected"));
      const selected = selectedRows[0] || null;
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const selectedRect = selected?.getBoundingClientRect();
      return {
        scrollTop: view.timelineEl.scrollTop,
        selectedCount: selectedRows.length,
        selectedId: selected?.dataset.messageId || null,
        selectedIndex: selected ? rows.indexOf(selected) : -1,
        stateSelectedId: view.selectedMessageId,
        centerDelta: selectedRect
          ? Math.abs(
              selectedRect.top + selectedRect.height / 2 -
              (timelineRect.top + timelineRect.height / 2),
            )
          : null,
      };
    }, activeBeforeLowerJ);
    await upperKey("J");
    const upperWindow = await page.evaluate((previous) => {
      const state = window.__slackMessages.state;
      return {
        changedWindow: state.windows.activeId !== previous,
        active: state.viewsById[state.windows.activeId]?.ref.conversationId,
      };
    }, activeBeforeLowerJ);
    record(
      "window j/k selects and centers messages while J/K changes the active window",
      lowerWindow.sameWindow && lowerWindow.scrollTop > 0 &&
        lowerWindow.selectedCount === 1 &&
        lowerWindow.selectedId === lowerWindow.stateSelectedId &&
        lowerWindow.ariaCurrent === "true" && lowerWindow.outlineStyle === "solid" &&
        lowerWindow.centerDelta <= 2 && upperMessage.selectedCount === 1 &&
        upperMessage.selectedId === upperMessage.stateSelectedId &&
        upperMessage.selectedId !== lowerWindow.selectedId &&
        upperMessage.selectedIndex === lowerWindow.selectedIndex - 1 &&
        upperMessage.centerDelta <= 2 &&
        upperWindow.changedWindow && upperWindow.active === "C2",
      JSON.stringify({ lowerWindow, upperMessage, upperWindow }),
    );

    await upperKey("K");
    await upperKey("G");
    const windowAfterG = await page.evaluate((expected) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[expected];
      const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
      const selected = view.timelineEl.querySelector(".slack-message-row.is-selected");
      const style = selected ? getComputedStyle(selected) : null;
      const maxScroll = Math.max(0, view.timelineEl.scrollHeight - view.timelineEl.clientHeight);
      return {
        selectedIndex: selected ? rows.indexOf(selected) : -1,
        rowCount: rows.length,
        selectedId: selected?.dataset.messageId || null,
        stateSelectedId: view.selectedMessageId,
        scrollTop: view.timelineEl.scrollTop,
        maxScroll,
        outlineWidth: style?.outlineWidth || null,
        backgroundColor: style?.backgroundColor || null,
      };
    }, activeBeforeLowerJ);
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    const windowAfterGg = await page.evaluate((expected) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[expected];
      const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
      const selected = view.timelineEl.querySelector(".slack-message-row.is-selected");
      return {
        prefix: state.motionPrefix,
        selectedIndex: selected ? rows.indexOf(selected) : -1,
        selectedId: selected?.dataset.messageId || null,
        stateSelectedId: view.selectedMessageId,
        scrollTop: view.timelineEl.scrollTop,
      };
    }, activeBeforeLowerJ);
    record(
      "window G/gg selects the last/first loaded message with a stronger highlight",
      windowAfterG.rowCount > 1 &&
        windowAfterG.selectedIndex === windowAfterG.rowCount - 1 &&
        windowAfterG.selectedId === windowAfterG.stateSelectedId &&
        Math.abs(windowAfterG.scrollTop - windowAfterG.maxScroll) <= 1 &&
        parseFloat(windowAfterG.outlineWidth) >= 2 &&
        windowAfterG.backgroundColor !== "rgba(0, 0, 0, 0)" &&
        windowAfterGg.prefix === null && windowAfterGg.selectedIndex === 0 &&
        windowAfterGg.selectedId === windowAfterGg.stateSelectedId &&
        windowAfterGg.scrollTop <= 1,
      JSON.stringify({ windowAfterG, windowAfterGg }),
    );
    const navigationAnchorBefore = await page.evaluate(() => {
      const list = document.querySelector('[data-message-list="all"]');
      const target = [...list.querySelectorAll(".slack-messages-nav-row")]
        .find((row) => JSON.parse(row.dataset.refKey || "null")?.[0] === "C15");
      const listRect = list.getBoundingClientRect();
      list.scrollTop += target.getBoundingClientRect().top - listRect.top - 8;
      const targetRect = target.getBoundingClientRect();
      return {
        refKey: target.dataset.refKey,
        relativeTop: targetRect.top - list.getBoundingClientRect().top,
        scrollTop: list.scrollTop,
        rowCount: list.querySelectorAll(".slack-messages-nav-row").length,
        discoveredCount: window.__slackMessages.state.discoveredThreads.size,
      };
    });
    const anchorAtRequest = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const max = Math.max(0, view.timelineEl.scrollHeight - view.timelineEl.clientHeight);
      view.timelineEl.scrollTop = Math.min(420, Math.max(80, max / 2));
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const row = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((item) => item.getBoundingClientRect().bottom > timelineRect.top + 2);
      return {
        id: row?.dataset.messageId,
        relativeTop: row ? row.getBoundingClientRect().top - timelineRect.top : null,
        count: view.timelineEl.querySelectorAll(".slack-message-row").length,
        scrollTop: view.timelineEl.scrollTop,
      };
    });
    const movingOlderGate = mock.createHistoryGate("C1", "older-c1");
    await page.evaluate(() => {
      document.querySelector("#slackMessagesMaster .slack-message-load-older")?.click();
    });
    await withTimeout(movingOlderGate.seen, 5000, "manual older page while reader moves");
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    const anchorBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: 260, bubbles: true }));
      const previousScrollBehavior = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      timeline.scrollTop += 260;
      timeline.style.scrollBehavior = previousScrollBehavior;
      timeline.dispatchEvent(new Event("scroll"));
      const timelineRect = timeline.getBoundingClientRect();
      const row = [...timeline.querySelectorAll(".slack-message-row")]
        .find((item) => item.getBoundingClientRect().bottom > timelineRect.top + 2);
      return {
        id: row?.dataset.messageId,
        relativeTop: row ? row.getBoundingClientRect().top - timelineRect.top : null,
        count: timeline.querySelectorAll(".slack-message-row").length,
        scrollTop: timeline.scrollTop,
      };
    });
    movingOlderGate.release();
    await page.waitForFunction(
      (oldCount) => document.querySelectorAll("#slackMessagesMaster .slack-message-row").length > oldCount,
      { timeout: 8000 },
      anchorBefore.count,
    );
    await page.waitForFunction(
      (threadTs) => window.__slackMessages.state.discoveredThreads.has(
        JSON.stringify(["C1", threadTs]),
      ),
      { timeout: 8000 },
      OLDER_THREAD_ROOT_TS,
    );
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const anchorAfter = await page.evaluate((anchorId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const row = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((item) => item.dataset.messageId === anchorId);
      return {
        id: row?.dataset.messageId,
        relativeTop: row ? row.getBoundingClientRect().top - timelineRect.top : null,
        count: view.timelineEl.querySelectorAll(".slack-message-row").length,
        scrollTop: view.timelineEl.scrollTop,
        firstId: view.timelineEl.querySelector(".slack-message-row")?.dataset.messageId,
      };
    }, anchorBefore.id);
    const olderRequest = mock.requests.find((request) => request.search.includes("cursor=older-c1"));
    record(
      "older pages preserve the reader's latest visible anchor after movement during the request",
      Boolean(olderRequest) && anchorBefore.scrollTop > anchorAtRequest.scrollTop + 200 &&
        anchorAfter.count === anchorBefore.count + 15 &&
        anchorAfter.firstId === "C1:1710000000.000100" &&
        anchorAfter.id === anchorBefore.id && anchorAfter.scrollTop > anchorBefore.scrollTop &&
        Math.abs(anchorAfter.relativeTop - anchorBefore.relativeTop) <= 6,
      JSON.stringify({ anchorAtRequest, anchorBefore, anchorAfter }),
    );
    const navigationAnchorAfter = await page.evaluate(({ refKey, threadTs }) => {
      const list = document.querySelector('[data-message-list="all"]');
      const rows = [...list.querySelectorAll(".slack-messages-nav-row")];
      const target = rows.find((row) => row.dataset.refKey === refKey);
      const refs = rows.map((row) => JSON.parse(row.dataset.refKey || "null"));
      const threadIndex = refs.findIndex((ref) => ref?.[0] === "C1" && ref?.[1] === threadTs);
      // All is one flat list ordered purely by activity, so the invariant is
      // global monotonicity — not "the thread sits inside its parent's block".
      // Rows with no known activity are the unordered tail and must all follow
      // the timed ones. dataset.activityTs is the exact key the sort used.
      const activity = rows.map((row) => row.dataset.activityTs || null);
      const lastTimed = activity.reduce(
        (last, value, index) => (value ? index : last),
        -1,
      );
      const timed = activity.slice(0, lastTimed + 1);
      return {
        refKey: target?.dataset.refKey,
        relativeTop: target
          ? target.getBoundingClientRect().top - list.getBoundingClientRect().top
          : null,
        scrollTop: list.scrollTop,
        rowCount: rows.length,
        discoveredCount: window.__slackMessages.state.discoveredThreads.size,
        threadIndex,
        timedCount: timed.length,
        untimedInsideTimedBlock: timed.filter((value) => !value).length,
        activityDescending: timed.every(
          (value, index) => index === 0 || parseFloat(timed[index - 1]) >= parseFloat(value),
        ),
      };
    }, { refKey: navigationAnchorBefore.refKey, threadTs: OLDER_THREAD_ROOT_TS });
    record(
      "thread insertion above a scrolled navigation viewport preserves its visible row anchor",
      navigationAnchorAfter.refKey === navigationAnchorBefore.refKey &&
        navigationAnchorAfter.rowCount === navigationAnchorBefore.rowCount + 1 &&
        navigationAnchorAfter.discoveredCount === navigationAnchorBefore.discoveredCount + 1 &&
        navigationAnchorAfter.threadIndex >= 0 &&
        navigationAnchorAfter.scrollTop > navigationAnchorBefore.scrollTop &&
        Math.abs(
          navigationAnchorAfter.relativeTop - navigationAnchorBefore.relativeTop,
        ) <= 4,
      JSON.stringify({ navigationAnchorBefore, navigationAnchorAfter }),
    );
    record(
      "All stays globally ordered by activity, newest first, with unknown-activity rows in the tail",
      navigationAnchorAfter.timedCount > 1 &&
        navigationAnchorAfter.untimedInsideTimedBlock === 0 &&
        navigationAnchorAfter.activityDescending,
      JSON.stringify({
        timedCount: navigationAnchorAfter.timedCount,
        untimedInsideTimedBlock: navigationAnchorAfter.untimedInsideTimedBlock,
        activityDescending: navigationAnchorAfter.activityDescending,
      }),
    );

    const olderReactionGate = mock.createReactionGate();
    const olderReactionPageOneGate = mock.createFreshGate("C1");
    const olderReactionReplayGate = mock.createFreshGate("C1");
    const olderReactionStart = mock.requests.length;
    const olderReactionBefore = await page.evaluate((messageId) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === messageId);
      const addReaction = row?.querySelector(".slack-message-reaction-add");
      const chip = [...(row?.querySelectorAll(".slack-message-reaction") || [])]
        .find((button) => button.textContent.includes("👀"));
      const text = chip?.textContent.trim() || null;
      row?.scrollIntoView({ block: "center" });
      addReaction?.click();
      window.__olderReactionPickerTarget = addReaction;
      chip?.click();
      return text;
    }, OLDER_REACTION_TARGET_ID);
    await withTimeout(olderReactionGate.seen, 5000, "pending older-page reaction");
    const pendingControlReadCount = mock.requests.filter((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history"),
    ).length;
    const pendingReactionControls = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const olderButton = view.timelineEl.querySelector(".slack-message-load-older");
      const snapshot = {
        pending: state.pendingConversationWrites.has("C1"),
        refreshDisabled: view.refreshButtonEl.disabled,
        loadOlderPresent: Boolean(olderButton),
        loadOlderDisabled: olderButton?.disabled,
        loadedPageCount: view.loadedPageCount,
        nextCursor: view.nextCursor,
      };
      view.refreshButtonEl.click();
      olderButton?.click();
      return snapshot;
    });
    await sleep(150);
    const readsAfterDisabledControls = mock.requests.filter((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history"),
    ).length;
    record(
      "pending reaction disables header refresh/load-older at gesture-time depth",
      pendingReactionControls.pending && pendingReactionControls.refreshDisabled &&
        pendingReactionControls.loadOlderPresent && pendingReactionControls.loadOlderDisabled &&
        pendingReactionControls.loadedPageCount === 2 &&
        pendingReactionControls.nextCursor === "oldest-c1" &&
        readsAfterDisabledControls === pendingControlReadCount,
      JSON.stringify({
        controls: pendingReactionControls,
        historyReadsBefore: pendingControlReadCount,
        historyReadsAfter: readsAfterDisabledControls,
      }),
    );
    olderReactionGate.release();
    await withTimeout(olderReactionPageOneGate.seen, 5000, "older reaction page one");
    olderReactionPageOneGate.release();
    await withTimeout(olderReactionReplayGate.seen, 5000, "older reaction depth replay");
    const pickerDuringDepthReplay = await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const picker = document.querySelector(".slack-message-reaction-picker");
      return {
        open: Boolean(picker && !picker.hidden),
        focusInside: Boolean(picker?.contains(document.activeElement)),
        oldTargetDisconnected: window.__olderReactionPickerTarget?.isConnected === false,
        targetTemporarilyAbsent: ![...view.timelineEl.querySelectorAll(".slack-message-row")]
          .some((row) => row.dataset.messageId === messageId),
        refreshingLoadedDepth: view.refreshingLoadedDepth,
      };
    }, OLDER_REACTION_TARGET_ID);
    olderReactionReplayGate.release();
    await page.waitForFunction(
      (messageId) => {
        const state = window.__slackMessages.state;
        const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
          .find((item) => item.dataset.messageId === messageId);
        const chip = [...(row?.querySelectorAll(".slack-message-reaction") || [])]
          .find((button) => button.textContent.includes("👀"));
        return !state.pendingConversationWrites.has("C1") &&
          chip?.textContent.trim() === "👀 9";
      },
      { timeout: 8000 },
      OLDER_REACTION_TARGET_ID,
    );
    const olderReactionRequests = mock.requests.slice(olderReactionStart);
    const olderReactionCall = olderReactionRequests.find((request) =>
      request.method === "POST" && request.pathname === "/api/slack/messages/reaction",
    );
    const olderFreshPageOne = olderReactionRequests.find((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history") &&
      request.search.includes("fresh=1") && !request.search.includes("cursor="),
    );
    const olderFreshReplay = olderReactionRequests.find((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history") &&
      request.search.includes("cursor=older-c1") && request.search.includes("fresh=1"),
    );
    const olderConversationRefresh = olderReactionRequests.find((request) =>
      request.method === "GET" && request.pathname === "/api/slack/messages/conversations" &&
      request.search.includes("fresh=1"),
    );
    const olderReactionAfter = await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const matches = view.messages.filter((item) => item.id === messageId);
      return {
        retained: matches.length === 1,
        count: matches[0]?.reactions?.[0]?.count,
        mine: matches[0]?.reactions?.[0]?.mine,
        loadedPageCount: view.loadedPageCount,
        nextCursor: view.nextCursor,
        rowCount: view.timelineEl.querySelectorAll(".slack-message-row").length,
        pickerOpen: !document.querySelector(".slack-message-reaction-picker")?.hidden,
        pickerFocused: document.querySelector(".slack-message-reaction-picker")
          ?.contains(document.activeElement),
        replacementExpanded: [...view.timelineEl.querySelectorAll(".slack-message-row")]
          .find((row) => row.dataset.messageId === messageId)
          ?.querySelector(".slack-message-reaction-add")
          ?.getAttribute("aria-expanded"),
      };
    }, OLDER_REACTION_TARGET_ID);
    record(
      "reaction on an older page refetches that depth and retains the target authoritatively",
      olderReactionBefore === "👀 3" &&
        olderReactionCall?.body?.conversationId === "C1" &&
        olderReactionCall?.body?.ts === "1710000004.000100" &&
        Boolean(olderReactionCall.body.commandId) && Boolean(olderFreshPageOne) &&
        Boolean(olderFreshReplay) && Boolean(olderConversationRefresh) &&
        olderReactionAfter.retained && olderReactionAfter.count === 9 &&
        olderReactionAfter.mine === true && olderReactionAfter.loadedPageCount === 2 &&
        olderReactionAfter.nextCursor === "oldest-c1" &&
        olderReactionAfter.rowCount === 41,
      JSON.stringify({
        before: olderReactionBefore,
        request: olderReactionCall?.body,
        pageOne: olderFreshPageOne?.search,
        replay: olderFreshReplay?.search,
        conversations: olderConversationRefresh?.search,
        after: olderReactionAfter,
      }),
    );
    record(
      "an older-message picker survives the transient page-one render and reanchors after replay",
      pickerDuringDepthReplay.open && pickerDuringDepthReplay.focusInside &&
        pickerDuringDepthReplay.oldTargetDisconnected &&
        pickerDuringDepthReplay.targetTemporarilyAbsent &&
        pickerDuringDepthReplay.refreshingLoadedDepth > 0 &&
        olderReactionAfter.pickerOpen && olderReactionAfter.pickerFocused &&
        olderReactionAfter.replacementExpanded === "true",
      JSON.stringify({ during: pickerDuringDepthReplay, after: olderReactionAfter }),
    );
    await page.keyboard.press("Escape");

    const closedWindowPreviewUrl = await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "close-cleanup.png", { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector("#slackMessagesMaster .slack-message-window-identity")
        ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return view.pendingFilePreviewUrl;
    }, PREVIEW_PNG.toString("base64"));
    await page.keyboard.press("d");
    await page.waitForFunction(
      () => window.__slackMessages.state.viewsById[window.__slackMessages.state.windows.masterId]
        ?.ref.conversationId === "C2",
      { timeout: 5000 },
    );
    const promotion = await page.evaluate((previewUrl) => {
      const state = window.__slackMessages.state;
      return {
        order: [state.windows.masterId, ...state.windows.orderedPeerIds]
          .map((id) => state.viewsById[id].ref.conversationId),
        active: state.viewsById[state.windows.activeId]?.ref.conversationId,
        domMaster: document.querySelector("#slackMessagesMaster .slack-message-window")?.dataset.viewId ===
          state.windows.masterId,
        previewRevoked: window.__slackProbeRevokedObjectUrls.includes(previewUrl),
      };
    }, closedWindowPreviewUrl);
    record(
      "closing the master revokes its file preview, promotes the top peer, and hands it focus",
      JSON.stringify(promotion.order) === JSON.stringify(["C2", "C3"]) &&
        promotion.active === "C2" && promotion.domMaster && Boolean(closedWindowPreviewUrl) &&
        promotion.previewRevoked,
      JSON.stringify(promotion),
    );

    await page.keyboard.press("i");
    await page.keyboard.type("@a");
    await page.waitForSelector(
      "#slackMessagesMaster .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    const completionAria = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        role: view.mentionPopupEl.getAttribute("role"),
        expanded: view.composerEl.getAttribute("aria-expanded"),
        active: view.composerEl.getAttribute("aria-activedescendant"),
        labels: [...view.mentionPopupEl.querySelectorAll(".slack-mention-option-label")]
          .map((element) => element.textContent),
      };
    });
    record(
      "every composer exposes an aria-linked mention listbox with directory matches",
      completionAria.role === "listbox" && completionAria.expanded === "true" &&
        Boolean(completionAria.active) && completionAria.labels.includes("@Ada"),
      JSON.stringify(completionAria),
    );
    await page.keyboard.press("Escape");
    const firstEscape = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        mode: state.mode,
        popupHidden: view.mentionPopupEl.hidden,
        focused: document.activeElement === view.composerEl,
      };
    });
    await page.keyboard.press("Escape");
    const secondEscapeMode = await page.evaluate(() => window.__slackMessages.state.mode);
    record(
      "Escape closes completion first and only a second Escape leaves Insert mode",
      firstEscape.mode === "insert" && firstEscape.popupHidden && firstEscape.focused &&
        secondEscapeMode === "normal",
      JSON.stringify({ firstEscape, secondEscapeMode }),
    );

    await page.click("#slackMessagesPeers .slack-message-composer textarea");
    await page.keyboard.type("@gr");
    await page.waitForSelector(
      "#slackMessagesPeers .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    await page.keyboard.press("Tab");
    const peerCompletion = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      return {
        destination: view.ref.conversationId,
        value: view.composerEl.value,
        bindings: view.mentionBindings.length,
        popupHidden: view.mentionPopupEl.hidden,
        mode: state.mode,
        group: state.focusGroup,
      };
    });
    record(
      "Tab selects completion inside a peer composer without switching focus groups",
      peerCompletion.destination === "C3" && peerCompletion.value === "@Grace " &&
        peerCompletion.bindings === 1 && peerCompletion.popupHidden &&
        peerCompletion.mode === "insert" && peerCompletion.group === "windows",
      JSON.stringify(peerCompletion),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const readActiveComposer = () => page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      return {
        viewId: view.id,
        value: view.composerEl.value,
        selectionStart: view.composerEl.selectionStart,
        selectionEnd: view.composerEl.selectionEnd,
        selectionDirection: view.composerEl.selectionDirection,
        focused: document.activeElement === view.composerEl,
        readOnly: view.composerEl.readOnly,
        mode: state.mode,
        group: state.focusGroup,
        popupHidden: view.mentionPopupEl.hidden,
        maxLength: view.composerEl.maxLength,
        bindings: view.mentionBindings.map((binding) => binding.key),
      };
    });

    await page.keyboard.type("Ping @ad tail");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.setSelectionRange(8, 8);
      view.composerEl.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await page.waitForSelector(
      "#slackMessagesPeers .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    await page.keyboard.press("Enter");
    const middleMentionAccepted = await readActiveComposer();
    const middleMentionUndoApplied = await page.evaluate(() => document.execCommand("undo"));
    const middleMentionUndone = await readActiveComposer();
    const middleMentionRedoApplied = await page.evaluate(() => document.execCommand("redo"));
    const middleMentionRedone = await readActiveComposer();
    record(
      "mention completion reuses suffix whitespace and stays closed after native redo",
      middleMentionAccepted.value === "Ping @Ada tail" &&
        middleMentionAccepted.selectionStart === 9 &&
        middleMentionAccepted.selectionEnd === 9 && middleMentionAccepted.popupHidden &&
        middleMentionAccepted.focused &&
        JSON.stringify(middleMentionAccepted.bindings) === JSON.stringify(["user:U42"]) &&
        middleMentionUndoApplied && middleMentionUndone.value === "Ping @ad tail" &&
        middleMentionUndone.selectionStart === 8 && middleMentionUndone.selectionEnd === 8 &&
        middleMentionUndone.bindings.length === 0 && middleMentionRedoApplied &&
        middleMentionRedone.value === middleMentionAccepted.value &&
        middleMentionRedone.selectionStart === middleMentionAccepted.selectionStart &&
        middleMentionRedone.selectionEnd === middleMentionAccepted.selectionEnd &&
        middleMentionRedone.popupHidden && middleMentionRedone.focused &&
        JSON.stringify(middleMentionRedone.bindings) === JSON.stringify(["user:U42"]),
      JSON.stringify({
        accepted: middleMentionAccepted,
        undoApplied: middleMentionUndoApplied,
        undone: middleMentionUndone,
        redoApplied: middleMentionRedoApplied,
        redone: middleMentionRedone,
      }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("@ad");
    await page.waitForSelector(
      "#slackMessagesPeers .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.maxLength = view.composerEl.value.length;
    });
    const maxlengthMentionBefore = await readActiveComposer();
    await page.keyboard.press("Tab");
    const maxlengthMentionAfterTab = await readActiveComposer();
    await page.keyboard.press("Enter");
    const maxlengthMentionAfterEnter = await readActiveComposer();
    record(
      "mention acceptance keys leave an overflowing completion unchanged",
      maxlengthMentionBefore.value === "@ad" && maxlengthMentionBefore.maxLength === 3 &&
        maxlengthMentionBefore.bindings.length === 0 && !maxlengthMentionBefore.popupHidden &&
        maxlengthMentionAfterTab.value === maxlengthMentionBefore.value &&
        maxlengthMentionAfterTab.value.length <= maxlengthMentionAfterTab.maxLength &&
        maxlengthMentionAfterTab.selectionStart === 3 && maxlengthMentionAfterTab.selectionEnd === 3 &&
        maxlengthMentionAfterTab.bindings.length === 0 && !maxlengthMentionAfterTab.popupHidden &&
        maxlengthMentionAfterTab.focused && maxlengthMentionAfterTab.mode === "insert" &&
        maxlengthMentionAfterTab.group === "windows" &&
        maxlengthMentionAfterEnter.value === maxlengthMentionBefore.value &&
        maxlengthMentionAfterEnter.value.length <= maxlengthMentionAfterEnter.maxLength &&
        maxlengthMentionAfterEnter.selectionStart === 3 &&
        maxlengthMentionAfterEnter.selectionEnd === 3 &&
        maxlengthMentionAfterEnter.bindings.length === 0 &&
        !maxlengthMentionAfterEnter.popupHidden && maxlengthMentionAfterEnter.focused &&
        maxlengthMentionAfterEnter.mode === "insert" &&
        maxlengthMentionAfterEnter.group === "windows",
      JSON.stringify({
        before: maxlengthMentionBefore,
        afterTab: maxlengthMentionAfterTab,
        afterEnter: maxlengthMentionAfterEnter,
      }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.maxLength = 40000;
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await page.keyboard.type("*");
    await page.keyboard.press("Space");
    const bulletStarted = await readActiveComposer();
    await page.keyboard.type("Parent");
    await shiftEnter();
    const bulletContinued = await readActiveComposer();
    record(
      "* then Space starts a Slack bullet and Shift+Enter continues it",
      bulletStarted.value === "• " && bulletStarted.selectionStart === 2 &&
        bulletStarted.selectionEnd === 2 && bulletStarted.focused &&
        bulletContinued.value === "• Parent\n• " && bulletContinued.selectionStart === 11 &&
        bulletContinued.selectionEnd === 11 && bulletContinued.focused,
      JSON.stringify({ bulletStarted, bulletContinued }),
    );

    await page.keyboard.type("Child");
    await page.keyboard.press("Tab");
    const bulletIndented = await readActiveComposer();
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    const bulletOutdented = await readActiveComposer();
    record(
      "Tab indents a bullet to Slack's sub-bullet and Shift+Tab outdents without moving focus",
      bulletIndented.value === "• Parent\n  ◦ Child" && bulletIndented.focused &&
        bulletIndented.mode === "insert" && bulletIndented.group === "windows" &&
        bulletOutdented.value === "• Parent\n• Child" && bulletOutdented.focused &&
        bulletOutdented.mode === "insert" && bulletOutdented.group === "windows",
      JSON.stringify({ bulletIndented, bulletOutdented }),
    );

    await shiftEnter();
    await shiftEnter();
    const emptyRootExited = await readActiveComposer();
    record(
      "Shift+Enter on an empty root bullet exits the list and keeps the composer active",
      emptyRootExited.value === "• Parent\n• Child\n" && emptyRootExited.focused &&
        emptyRootExited.mode === "insert" && emptyRootExited.group === "windows",
      JSON.stringify(emptyRootExited),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.value = "• Full";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.composerEl.maxLength = view.composerEl.value.length;
      view.composerEl.setSelectionRange(view.composerEl.value.length, view.composerEl.value.length);
    });
    await page.keyboard.press("Tab");
    const maxlengthBlockedTab = await readActiveComposer();
    record(
      "a maxlength-blocked list Tab stays focused and leaves the draft unchanged",
      maxlengthBlockedTab.value === "• Full" && maxlengthBlockedTab.selectionStart === 6 &&
        maxlengthBlockedTab.selectionEnd === 6 && maxlengthBlockedTab.focused &&
        maxlengthBlockedTab.mode === "insert" && maxlengthBlockedTab.group === "windows",
      JSON.stringify(maxlengthBlockedTab),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.maxLength = 40000;
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("*");
    await page.keyboard.press("Space");
    await page.keyboard.type("@ad");
    await page.waitForSelector(
      "#slackMessagesPeers .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    const readOnlyGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const readOnlyViewId = await page.evaluate(
      () => window.__slackMessages.state.windows.activeId,
    );
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(readOnlyGate.seen, 5000, "read-only composer post");
    await page.evaluate((viewId) => {
      const view = window.__slackMessages.state.viewsById[viewId];
      // Pending writes normally close completion immediately. Recreate a stale
      // but valid completion to prove the readOnly key guard wins defensively.
      view.mentionCompletion = {
        range: { start: 2, end: 5, query: "ad" },
        candidates: [{ key: "user:U42", label: "@Ada", markup: "<@U42>" }],
        index: 0,
      };
      view.mentionPopupEl.hidden = false;
      view.composerEl.focus();
      view.composerEl.setSelectionRange(view.composerEl.value.length, view.composerEl.value.length);
    }, readOnlyViewId);
    const readOnlyBeforeKeys = await readActiveComposer();
    await page.keyboard.press("Enter");
    const readOnlyAfterMentionKey = await readActiveComposer();
    await page.keyboard.press("Tab");
    const readOnlyAfterListKey = await readActiveComposer();
    record(
      "a readOnly composer ignores mention and list mutation keys during a pending post",
      readOnlyBeforeKeys.readOnly && !readOnlyBeforeKeys.popupHidden &&
        readOnlyBeforeKeys.value === "• @ad" && readOnlyBeforeKeys.bindings.length === 0 &&
        readOnlyAfterMentionKey.readOnly && readOnlyAfterMentionKey.popupHidden &&
        readOnlyAfterMentionKey.value === "• @ad" &&
        readOnlyAfterMentionKey.bindings.length === 0 &&
        readOnlyAfterListKey.value === "• @ad" && readOnlyAfterListKey.bindings.length === 0,
      JSON.stringify({
        before: readOnlyBeforeKeys,
        afterMentionKey: readOnlyAfterMentionKey,
        afterListKey: readOnlyAfterListKey,
      }),
    );
    readOnlyGate.release();
    await page.waitForFunction((viewId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[viewId];
      return !view?.posting && view?.mutation?.kind === "failed";
    }, {}, readOnlyViewId);
    await page.evaluate((viewId) => {
      const view = window.__slackMessages.state.viewsById[viewId];
      view.composerEl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      view.composerEl.focus();
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, readOnlyViewId);

    await page.keyboard.type("*");
    await page.keyboard.press("Space");
    await page.keyboard.type("Parent");
    // Plain Enter sends, so Shift+Enter is the key that continues the list.
    await shiftEnter();
    await page.keyboard.type("@ad");
    await page.waitForSelector(
      "#slackMessagesPeers .slack-mention-popup:not([hidden]) .slack-mention-option",
      { timeout: 3000 },
    );
    await page.keyboard.press("Tab");
    const bulletMention = await readActiveComposer();
    record(
      "mention completion keeps Tab priority over bullet indentation",
      bulletMention.value === "• Parent\n• @Ada " &&
        JSON.stringify(bulletMention.bindings) === JSON.stringify(["user:U42"]) &&
        bulletMention.popupHidden && bulletMention.focused &&
        bulletMention.mode === "insert" && bulletMention.group === "windows",
      JSON.stringify(bulletMention),
    );

    await page.keyboard.type("Child");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.setSelectionRange(0, view.composerEl.value.length, "backward");
    });
    const backwardSelectionBeforeTab = await readActiveComposer();
    await page.keyboard.press("Tab");
    const backwardSelectionAfterTab = await readActiveComposer();
    record(
      "Tab preserves a backward multi-line composer selection",
      backwardSelectionBeforeTab.value === "• Parent\n• @Ada Child" &&
        backwardSelectionBeforeTab.selectionStart === 0 &&
        backwardSelectionBeforeTab.selectionEnd === backwardSelectionBeforeTab.value.length &&
        backwardSelectionBeforeTab.selectionDirection === "backward" &&
        backwardSelectionAfterTab.value === "  ◦ Parent\n  ◦ @Ada Child" &&
        backwardSelectionAfterTab.selectionStart === 0 &&
        backwardSelectionAfterTab.selectionEnd === backwardSelectionAfterTab.value.length &&
        backwardSelectionAfterTab.selectionDirection === "backward" &&
        backwardSelectionAfterTab.focused,
      JSON.stringify({ before: backwardSelectionBeforeTab, after: backwardSelectionAfterTab }),
    );

    const listUndoApplied = await page.evaluate(() => document.execCommand("undo"));
    const listUndone = await readActiveComposer();
    const listRedoApplied = await page.evaluate(() => document.execCommand("redo"));
    const listRedone = await readActiveComposer();
    record(
      "native undo and redo restore list text, selection direction, and bound mention IDs",
      listUndoApplied && listRedoApplied &&
        listUndone.value === backwardSelectionBeforeTab.value &&
        listUndone.selectionStart === backwardSelectionBeforeTab.selectionStart &&
        listUndone.selectionEnd === backwardSelectionBeforeTab.selectionEnd &&
        listUndone.selectionDirection === "backward" &&
        JSON.stringify(listUndone.bindings) === JSON.stringify(["user:U42"]) &&
        listRedone.value === backwardSelectionAfterTab.value &&
        listRedone.selectionStart === backwardSelectionAfterTab.selectionStart &&
        listRedone.selectionEnd === backwardSelectionAfterTab.selectionEnd &&
        listRedone.selectionDirection === "backward" &&
        JSON.stringify(listRedone.bindings) === JSON.stringify(["user:U42"]),
      JSON.stringify({ undoApplied: listUndoApplied, undone: listUndone,
        redoApplied: listRedoApplied, redone: listRedone }),
    );

    await page.evaluate(() => {
      document.execCommand("undo");
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.setSelectionRange(view.composerEl.value.length, view.composerEl.value.length);
    });
    await page.keyboard.press("Tab");
    const nestedBulletDraft = await readActiveComposer();
    const bulletPostGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const bulletPostStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(bulletPostGate.seen, 5000, "nested bullet post");
    const bulletPost = mock.requests.slice(bulletPostStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C3/post"),
    );
    bulletPostGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.activeId]?.mutation?.kind === "failed";
    });
    record(
      "nested bullets and their bound mention are preserved literally in the posted payload",
      nestedBulletDraft.value === "• Parent\n  ◦ @Ada Child" &&
        nestedBulletDraft.focused &&
        bulletPost?.body?.text === "• Parent\n  ◦ <@U42> Child" &&
        bulletPost.body.threadTs === null && Boolean(bulletPost.body.commandId),
      JSON.stringify({ draft: nestedBulletDraft, body: bulletPost?.body }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.press("Escape");
    await page.click("#slackMessagesMaster .slack-message-window-identity");

    await page.keyboard.press("i");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Enter sends and Shift+Enter opens a line, so the composer has to grow with
    // the draft instead of scrolling inside a single row. Every metric is read in
    // CSS pixels from getComputedStyle so the UI-scale zoom pair cannot skew it.
    const composerMetrics = () => page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const el = view.composerEl;
      const style = window.getComputedStyle(el);
      const px = (value) => Number.parseFloat(value) || 0;
      const frame =
        px(style.paddingTop) + px(style.paddingBottom) +
        px(style.borderTopWidth) + px(style.borderBottomWidth);
      return {
        value: el.value,
        height: Math.round(px(style.height) * 10) / 10,
        maxHeight: Math.round(px(style.maxHeight) * 10) / 10,
        rows: Math.round(((px(style.height) - frame) / px(style.lineHeight)) * 10) / 10,
        scrolls: el.scrollHeight > el.clientHeight + 1,
        timelineHeight: view.timelineEl.clientHeight,
        posting: view.posting,
        focused: document.activeElement === el,
      };
    });
    const setMasterDraft = (text) => page.evaluate((value) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = value;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
    const singleRowComposer = await composerMetrics();
    for (const [index, line] of ["one", "two", "three", "four"].entries()) {
      if (index > 0) await shiftEnter();
      await page.keyboard.type(line);
    }
    const grownComposer = await composerMetrics();
    record(
      "Shift+Enter opens a line and grows the composer instead of sending",
      grownComposer.value === "one\ntwo\nthree\nfour" && !grownComposer.posting &&
        grownComposer.focused && !grownComposer.scrolls &&
        grownComposer.rows >= 3.5 && grownComposer.rows <= 4.5 &&
        grownComposer.height > singleRowComposer.height,
      JSON.stringify({ singleRow: singleRowComposer, grown: grownComposer }),
    );

    await setMasterDraft(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
    const cappedComposer = await composerMetrics();
    record(
      "a long draft stops at ten visible rows and scrolls rather than swallowing the timeline",
      cappedComposer.height === cappedComposer.maxHeight && cappedComposer.scrolls &&
        cappedComposer.rows >= 9.5 && cappedComposer.rows <= 10.5 &&
        cappedComposer.timelineHeight > 0,
      JSON.stringify(cappedComposer),
    );

    await setMasterDraft("one\ntwo");
    const enterSendGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const enterSendStart = mock.requests.length;
    const enterSendConversationId = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId].ref.conversationId;
    });
    await page.keyboard.press("Enter");
    await withTimeout(enterSendGate.seen, 5000, "plain Enter post");
    const enterSendRequest = mock.requests.slice(enterSendStart).find((request) =>
      request.method === "POST" &&
        request.pathname.endsWith(`/${enterSendConversationId}/post`),
    );
    enterSendGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.mutation?.kind === "failed";
    });
    record(
      "plain Enter in the composer sends the multi-line draft",
      enterSendRequest?.body?.text === "one\ntwo" &&
        enterSendRequest.body.threadTs === null && Boolean(enterSendRequest.body.commandId),
      JSON.stringify({ body: enterSendRequest?.body }),
    );

    await setMasterDraft("");
    const clearedComposer = await composerMetrics();
    record(
      "sending collapses the composer back to its resting height",
      clearedComposer.height === singleRowComposer.height && !clearedComposer.scrolls &&
        clearedComposer.focused,
      JSON.stringify({ singleRow: singleRowComposer, cleared: clearedComposer }),
    );

    const textPaste = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const transfer = new DataTransfer();
      transfer.setData("text/plain", "ordinary clipboard text");
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      const dispatched = view.composerEl.dispatchEvent(event);
      return {
        defaultPrevented: event.defaultPrevented,
        dispatched,
        pending: Boolean(view.pendingFile),
      };
    });
    record(
      "text-only clipboard paste is not intercepted by the image handler",
      !textPaste.defaultPrevented && textPaste.dispatched && !textPaste.pending,
      JSON.stringify(textPaste),
    );

    const namelessImagePaste = await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "", { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      const name = view.pendingFile?.name || null;
      const previewUrl = view.pendingFilePreviewUrl;
      view.attachmentRemoveEl?.click();
      return {
        defaultPrevented: event.defaultPrevented,
        name,
        cleared: !view.pendingFile,
        previewRevoked: window.__slackProbeRevokedObjectUrls.includes(previewUrl),
      };
    }, PREVIEW_PNG.toString("base64"));
    record(
      "a nameless clipboard image gets an upload-safe MIME-derived filename",
      namelessImagePaste.defaultPrevented &&
        /^pasted-image-\d+\.png$/.test(namelessImagePaste.name || "") &&
        namelessImagePaste.cleared && namelessImagePaste.previewRevoked,
      JSON.stringify(namelessImagePaste),
    );

    const pendingUnsafeName =
      'literal <img id="slackPendingFileXss" src=x onerror="window.__slackFileProbeXss=9">.png';
    await page.evaluate(({ name, png }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.setData("text/plain", "image clipboard fallback text");
      transfer.setData("text/html", "<img src=clipboard-fallback>");
      transfer.items.add(new File([bytes], name, { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      window.__slackProbeImagePastePrevented = event.defaultPrevented;
    }, { name: pendingUnsafeName, png: PREVIEW_PNG.toString("base64") });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const image = view.attachmentEl.querySelector("img");
      return view.pendingFile && image?.complete && image.naturalWidth > 0;
    });
    const pendingPreview = await page.evaluate((name) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const image = view.attachmentEl.querySelector("img");
      return {
        name: view.pendingFile?.name,
        visibleName: view.attachmentEl.querySelector(".slack-message-attachment-name")?.textContent,
        groupLabel: view.attachmentEl.getAttribute("aria-label"),
        imageSource: image?.src || null,
        sendDisabled: view.sendButtonEl.disabled,
        text: view.draft,
        focusedTextarea: document.activeElement === view.composerEl,
        injectedNode: Boolean(document.querySelector("#slackPendingFileXss")),
        marker: window.__slackFileProbeXss,
        createdUrl: window.__slackProbeCreatedObjectUrls.at(-1) || null,
        exactName: view.attachmentEl.textContent.includes(name),
        pastePrevented: window.__slackProbeImagePastePrevented,
        fallbackInserted: view.composerEl.value.includes("image clipboard fallback text"),
      };
    }, pendingUnsafeName);
    record(
      "pasting an image consumes clipboard fallbacks and stages one safe local preview",
      pendingPreview.name === pendingUnsafeName && pendingPreview.visibleName === pendingUnsafeName &&
        pendingPreview.groupLabel === `File ready to send: ${pendingUnsafeName}` &&
        pendingPreview.imageSource?.startsWith("blob:") && !pendingPreview.sendDisabled &&
        pendingPreview.text === "" && pendingPreview.focusedTextarea &&
        pendingPreview.exactName && !pendingPreview.injectedNode && pendingPreview.marker === 0 &&
        pendingPreview.pastePrevented && !pendingPreview.fallbackInserted,
      JSON.stringify(pendingPreview),
    );

    const replacementPaste = await page.evaluate(({ previousUrl, png }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "Keep this caption";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.composerEl.focus();
      view.composerEl.setSelectionRange(5, 9, "forward");
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "replacement-first.png", { type: "image/png" }));
      transfer.items.add(new File([bytes], "ignored-second.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      const result = {
        defaultPrevented: event.defaultPrevented,
        pendingName: view.pendingFile?.name,
        imageCount: view.attachmentEl.querySelectorAll("img").length,
        ignoredAbsent: !view.attachmentEl.textContent.includes("ignored-second.png"),
        previousRevoked: window.__slackProbeRevokedObjectUrls.includes(previousUrl),
        value: view.composerEl.value,
        draft: view.draft,
        selectionStart: view.composerEl.selectionStart,
        selectionEnd: view.composerEl.selectionEnd,
        focused: document.activeElement === view.composerEl,
        createdUrl: view.pendingFilePreviewUrl,
      };
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      return result;
    }, { previousUrl: pendingPreview.createdUrl, png: PREVIEW_PNG.toString("base64") });
    record(
      "pasting images replaces the prior file with the first image and preserves the comment caret",
      replacementPaste.defaultPrevented &&
        replacementPaste.pendingName === "replacement-first.png" &&
        replacementPaste.imageCount === 1 && replacementPaste.ignoredAbsent &&
        replacementPaste.previousRevoked && replacementPaste.value === "Keep this caption" &&
        replacementPaste.draft === "Keep this caption" &&
        replacementPaste.selectionStart === 5 && replacementPaste.selectionEnd === 9 &&
        replacementPaste.focused && replacementPaste.createdUrl !== pendingPreview.createdUrl,
      JSON.stringify(replacementPaste),
    );

    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    const attachFocused = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.activeElement === view.attachButtonEl;
    });
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    const removeFocused = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.activeElement === view.attachmentRemoveEl;
    });
    await page.keyboard.press("Enter");
    const keyboardRemoval = await page.evaluate((createdUrl) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        pending: Boolean(view.pendingFile),
        attachmentHidden: view.attachmentEl.hidden,
        sendDisabled: view.sendButtonEl.disabled,
        focusedTextarea: document.activeElement === view.composerEl,
        revoked: window.__slackProbeRevokedObjectUrls.includes(createdUrl),
      };
    }, replacementPaste.createdUrl);
    record(
      "Shift+Tab reaches Attach and Remove; native Enter removes, revokes, and restores the textarea",
      attachFocused && removeFocused && !keyboardRemoval.pending &&
        keyboardRemoval.attachmentHidden && keyboardRemoval.sendDisabled &&
        keyboardRemoval.focusedTextarea && keyboardRemoval.revoked,
      JSON.stringify({ attachFocused, removeFocused, keyboardRemoval }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const select = (file) => {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        view.fileInputEl.files = transfer.files;
        view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      };
      select(new File(["keep"], "keep.txt", { type: "text/plain" }));
      select(new File([], "empty.txt", { type: "text/plain" }));
      window.__emptyFilePreserved = view.pendingFile?.name === "keep.txt";
      select(new File([new ArrayBuffer(25 * 1024 * 1024 + 1)], "too-large.bin", {
        type: "application/octet-stream",
      }));
    });
    const invalidSelection = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const result = {
        emptyPreserved: window.__emptyFilePreserved,
        pendingName: view.pendingFile?.name,
        mutation: view.mutation?.message,
      };
      view.attachmentRemoveEl.click();
      return result;
    });
    record(
      "empty and over-25-MiB replacements are rejected without discarding a valid pending file",
      invalidSelection.emptyPreserved && invalidSelection.pendingName === "keep.txt" &&
        /upload limit is 25 MB/i.test(invalidSelection.mutation || ""),
      JSON.stringify(invalidSelection),
    );

    await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "scope.png", { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      view.composerEl.value = "This text must not be sent without its file";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, PREVIEW_PNG.toString("base64"));
    mock.setFileUploadsCapability(false);
    await page.evaluate(() => {
      document.querySelector("#slackMessagesConversationsRefresh")?.click();
    });
    await page.waitForFunction(() =>
      window.__slackMessages.state.status?.capabilities?.fileUploads === false &&
      !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying")
    );
    const scopeUploadStart = mock.requests.length;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    const disabledPaste = await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const createdBefore = window.__slackProbeCreatedObjectUrls.length;
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "blocked-paste.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      return {
        defaultPrevented: event.defaultPrevented,
        pendingName: view.pendingFile?.name,
        draft: view.draft,
        createdUrls: window.__slackProbeCreatedObjectUrls.length - createdBefore,
        mutation: view.mutation?.message,
      };
    }, PREVIEW_PNG.toString("base64"));
    const blockedSend = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.mutationEl.querySelector(".slack-message-mutation-dismiss")?.click();
      view.sendButtonEl.click();
      return {
        disabled: view.sendButtonEl.disabled,
        ariaDisabled: view.sendButtonEl.getAttribute("aria-disabled"),
        mutation: view.mutation?.message,
      };
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.attachButtonEl.click();
    });
    const scopeUploadBlocked = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        pendingName: view.pendingFile?.name,
        draft: view.draft,
        sendDisabled: view.sendButtonEl.disabled,
        sendAriaDisabled: view.sendButtonEl.getAttribute("aria-disabled"),
        attachAriaDisabled: view.attachButtonEl.getAttribute("aria-disabled"),
        mutation: view.mutation?.message,
      };
    });
    const blockedUploadRequests = mock.requests.slice(scopeUploadStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/files")
    );
    record(
      "fileUploads:false retains the complete intent and gives actionable files:write guidance",
      disabledPaste.defaultPrevented && disabledPaste.pendingName === "scope.png" &&
        disabledPaste.draft === "This text must not be sent without its file" &&
        disabledPaste.createdUrls === 0 &&
        /files:write.*reinstall.*reconnect/i.test(disabledPaste.mutation || "") &&
        !blockedSend.disabled && blockedSend.ariaDisabled === "true" &&
        /files:write.*reinstall.*reconnect/i.test(blockedSend.mutation || "") &&
        scopeUploadBlocked.pendingName === "scope.png" &&
        scopeUploadBlocked.draft === "This text must not be sent without its file" &&
        !scopeUploadBlocked.sendDisabled && scopeUploadBlocked.sendAriaDisabled === "true" &&
        scopeUploadBlocked.attachAriaDisabled === "true" &&
        /files:write.*reinstall.*reconnect/i.test(scopeUploadBlocked.mutation || "") &&
        blockedUploadRequests.length === 0,
      JSON.stringify({
        paste: disabledPaste,
        send: blockedSend,
        ui: scopeUploadBlocked,
        requests: blockedUploadRequests.length,
      }),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.attachmentRemoveEl.click();
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    mock.setFileUploadsCapability(true);
    await page.evaluate(() => {
      document.querySelector("#slackMessagesConversationsRefresh")?.click();
    });
    await page.waitForFunction(() =>
      window.__slackMessages.state.status?.capabilities?.fileUploads === true &&
      !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying")
    );
    await page.click("#slackMessagesMaster .slack-message-composer textarea");

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "Ship placeholder now";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.composerEl.setSelectionRange(5, 16);
    });
    await page.click("#slackMessagesMaster .slack-message-emoji");
    await page.waitForFunction(() => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      return picker && !picker.hidden &&
        picker.getAttribute("aria-label") === "Choose an emoji for this message";
    });
    await page.type('.slack-message-reaction-picker input[type="search"]', "eyes");
    await page.click('.slack-message-reaction-picker [data-emoji-name="eyes"]');
    const standardComposerEmoji = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const textareaRect = view.composerEl.getBoundingClientRect();
      const buttonRect = view.emojiButtonEl.getBoundingClientRect();
      return {
        value: view.composerEl.value,
        draft: view.draft,
        selectionStart: view.composerEl.selectionStart,
        selectionEnd: view.composerEl.selectionEnd,
        focused: document.activeElement === view.composerEl,
        mode: state.mode,
        readOnly: view.composerEl.readOnly,
        sendDisabled: view.sendButtonEl.disabled,
        pickerHidden: document.querySelector(".slack-message-reaction-picker")?.hidden,
        triggerInsideTextarea:
          buttonRect.left >= textareaRect.left && buttonRect.right <= textareaRect.right &&
          buttonRect.top >= textareaRect.top && buttonRect.bottom <= textareaRect.bottom,
      };
    });
    await page.keyboard.press("Tab");
    const composerEmojiKeyboardFocus = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.activeElement === view.emojiButtonEl;
    });
    await page.keyboard.press("Enter");
    await page.waitForSelector(".slack-message-reaction-picker:not([hidden])");
    await page.keyboard.press("Escape");
    const composerPickerEscape = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        focused: document.activeElement === view.composerEl,
        selectionStart: view.composerEl.selectionStart,
        selectionEnd: view.composerEl.selectionEnd,
        expanded: view.emojiButtonEl.getAttribute("aria-expanded"),
      };
    });
    record(
      "the main-message text box inserts a standard emoji at the selection and keeps keyboard flow",
      standardComposerEmoji.value === "Ship 👀 now" &&
        standardComposerEmoji.draft === "Ship 👀 now" &&
        standardComposerEmoji.selectionStart === 7 && standardComposerEmoji.selectionEnd === 7 &&
        standardComposerEmoji.focused && standardComposerEmoji.mode === "insert" &&
        !standardComposerEmoji.readOnly && !standardComposerEmoji.sendDisabled &&
        standardComposerEmoji.pickerHidden && standardComposerEmoji.triggerInsideTextarea &&
        composerEmojiKeyboardFocus && composerPickerEscape.focused &&
        composerPickerEscape.selectionStart === 7 && composerPickerEscape.selectionEnd === 7 &&
        composerPickerEscape.expanded === "false",
      JSON.stringify({ standardComposerEmoji, composerEmojiKeyboardFocus, composerPickerEscape }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "Custom placeholder";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.composerEl.setSelectionRange(7, 18);
    });
    await page.click("#slackMessagesMaster .slack-message-emoji");
    await page.type(
      '.slack-message-reaction-picker input[type="search"]',
      "party_parrot",
    );
    await page.click(
      '.slack-message-reaction-picker [data-emoji-name="party_parrot"]',
    );
    const customComposerEmoji = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const snapshot = {
        value: view.composerEl.value,
        draft: view.draft,
        selectionStart: view.composerEl.selectionStart,
        selectionEnd: view.composerEl.selectionEnd,
        focused: document.activeElement === view.composerEl,
        mode: state.mode,
        readOnly: view.composerEl.readOnly,
        pickerHidden: document.querySelector(".slack-message-reaction-picker")?.hidden,
      };
      return snapshot;
    });
    record(
      "the main-message text box inserts a custom emoji shortcode at the saved caret range",
      customComposerEmoji.value === "Custom :party_parrot:" &&
        customComposerEmoji.draft === "Custom :party_parrot:" &&
        customComposerEmoji.selectionStart === 21 && customComposerEmoji.selectionEnd === 21 &&
        customComposerEmoji.focused && customComposerEmoji.mode === "insert" &&
        !customComposerEmoji.readOnly && customComposerEmoji.pickerHidden,
      JSON.stringify(customComposerEmoji),
    );

    const composerEmojiPostGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const composerEmojiPostStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(composerEmojiPostGate.seen, 5000, "composer emoji post");
    const composerEmojiPost = mock.requests.slice(composerEmojiPostStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/post")
    );
    composerEmojiPostGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.mutation?.kind === "failed";
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    record(
      "a custom emoji selected in the main composer is preserved in the top-level post payload",
      composerEmojiPost?.body?.text === "Custom :party_parrot:" &&
        composerEmojiPost.body.threadTs === null &&
        Boolean(composerEmojiPost.body.commandId),
      JSON.stringify(composerEmojiPost?.body),
    );

    await page.keyboard.type("@alex");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    await page.keyboard.press("Enter");
    await page.keyboard.type("@alex");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const duplicateBeforeDelete = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.setSelectionRange(0, 6);
      return {
        value: view.composerEl.value,
        bindings: view.mentionBindings.map((binding) => binding.key),
      };
    });
    await page.keyboard.press("Backspace");
    const duplicateAfterDelete = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        value: view.composerEl.value,
        bindings: view.mentionBindings.map((binding) => binding.key),
      };
    });
    const duplicateGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const duplicateStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(duplicateGate.seen, 5000, "duplicate-label mention post");
    const duplicatePost = mock.requests.slice(duplicateStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/post"),
    );
    duplicateGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.mutation?.kind === "failed";
    });
    record(
      "deleting the first duplicate mention preserves only the intended surviving Slack ID",
      duplicateBeforeDelete.value === "@Alex @Alex " &&
        JSON.stringify(duplicateBeforeDelete.bindings) ===
          JSON.stringify(["user:U88", "user:U89"]) &&
        duplicateAfterDelete.value === "@Alex " &&
        JSON.stringify(duplicateAfterDelete.bindings) === JSON.stringify(["user:U89"]) &&
        duplicatePost?.body?.text === "<@U89> " &&
        !duplicatePost?.body?.text?.includes("U88"),
      JSON.stringify({ duplicateBeforeDelete, duplicateAfterDelete, body: duplicatePost?.body }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("@josé");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    const accentedCompletion = await page.$eval(
      "#slackMessagesMaster .slack-mention-option.is-selected .slack-mention-option-label",
      (element) => element.textContent,
    );
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("@张");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    const cjkCompletion = await page.$eval(
      "#slackMessagesMaster .slack-mention-option.is-selected .slack-mention-option-label",
      (element) => element.textContent,
    );
    await page.keyboard.press("Escape");
    record(
      "composer completion accepts accented and CJK display-name queries",
      accentedCompletion === "@José" && cjkCompletion === "@张伟",
      JSON.stringify({ accentedCompletion, cjkCompletion }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("Edited @ad");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("a");
    const invalidatedGate = mock.createPostGate({
      failure: { status: 400, payload: { error: "Probe rejection", code: "invalid_arguments" } },
    });
    const invalidatedStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(invalidatedGate.seen, 5000, "invalidated mention post");
    const invalidatedPost = mock.requests.slice(invalidatedStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/post"),
    );
    invalidatedGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.mutation?.kind === "failed";
    });
    record(
      "editing a selected mention invalidates its binding before submit",
      invalidatedPost?.body?.text === "Edited @Ada",
      JSON.stringify(invalidatedPost?.body),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.type("Posted by @ad");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.keyboard.type("from browser probe");
    const selectedMention = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        value: view.composerEl.value,
        bindings: view.mentionBindings.length,
        popupHidden: view.mentionPopupEl.hidden,
      };
    });
    record(
      "arrow keys and Enter insert a human-readable bound mention",
      selectedMention.value === "Posted by @Ada from browser probe" &&
        selectedMention.bindings === 1 && selectedMention.popupHidden,
      JSON.stringify(selectedMention),
    );

    const postGate = mock.createFreshGate("C2");
    const postRequestStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(postGate.seen, 5000, "post fresh refresh");
    const postRequests = mock.requests.slice(postRequestStart);
    const postCall = postRequests.find((request) => request.method === "POST" && request.pathname.endsWith("/C2/post"));
    const postFresh = postRequests.find((request) => request.method === "GET" &&
      request.pathname.endsWith("/C2/history") && request.search.includes("fresh=1"));
    const postBeforeRefresh = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        localMessage: view.messages.some(
          (item) => item.text === "Posted by <@U42> from browser probe",
        ),
        mutation: view.mutation?.kind,
      };
    });
    record(
      "post sends one command ID and immediately requests a fresh timeline",
      Boolean(postCall?.body?.commandId) &&
        postCall.body.text === "Posted by <@U42> from browser probe" &&
        postCall.body.threadTs === null && Boolean(postFresh),
      JSON.stringify({ body: postCall?.body, fresh: postFresh?.search }),
    );
    record(
      "successful post stays pending and does not invent a message before fresh data arrives",
      !postBeforeRefresh.localMessage && postBeforeRefresh.mutation === "pending",
      JSON.stringify(postBeforeRefresh),
    );
    postGate.release();
    await page.waitForFunction(
      () => [...document.querySelectorAll("#slackMessagesMaster .slack-message-text")]
        .some((element) => element.textContent === "Posted by @Ada from browser probe"),
      { timeout: 5000 },
    );
    record("post appears only after the mocked fresh Slack response", true);

    const pastedUpload = await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "mention-upload.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      return {
        defaultPrevented: event.defaultPrevented,
        pendingName: view.pendingFile?.name,
        pendingType: view.pendingFile?.type,
        attachmentHidden: view.attachmentEl.hidden,
        sendDisabled: view.sendButtonEl.disabled,
      };
    }, PREVIEW_PNG.toString("base64"));
    record(
      "a pasted image is staged as a sendable attachment",
      pastedUpload.defaultPrevented && pastedUpload.pendingName === "mention-upload.png" &&
        pastedUpload.pendingType === "image/png" && !pastedUpload.attachmentHidden &&
        !pastedUpload.sendDisabled,
      JSON.stringify(pastedUpload),
    );
    await page.keyboard.type("Upload for @ad");
    await page.waitForSelector("#slackMessagesMaster .slack-mention-popup:not([hidden])");
    await page.keyboard.press("Enter");
    const uploadCreatedUrl = await page.evaluate(() =>
      window.__slackProbeCreatedObjectUrls.at(-1) || null
    );
    const uploadGate = mock.createUploadGate();
    const uploadFreshGate = mock.createFreshGate("C2");
    const uploadRequestStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(uploadGate.seen, 5000, "pending multipart upload");
    const uploadPending = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        posting: view.posting,
        pendingWrite: state.pendingConversationWrites.has("C2"),
        ariaBusy: view.composerFormEl.getAttribute("aria-busy"),
        readonly: view.composerEl.readOnly,
        attachDisabled: view.attachButtonEl.disabled,
        emojiDisabled: view.emojiButtonEl.disabled,
        removeDisabled: view.attachmentRemoveEl?.disabled,
        sendDisabled: view.sendButtonEl.disabled,
        pendingName: view.pendingFile?.name,
        draft: view.draft,
        mutation: view.mutation?.message,
        locallyInvented: view.messages.some((item) =>
          item.files?.some((file) => file.name === "mention-upload.png")
        ),
      };
    });
    const uploadCall = mock.requests.slice(uploadRequestStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/files")
    );
    record(
      "multipart upload carries the exact file, serialized mention comment, root placement, and command ID",
      uploadCall?.body?.file?.field === "file" &&
        uploadCall.body.file.name === "mention-upload.png" &&
        uploadCall.body.file.type === "image/png" &&
        uploadCall.body.text === "Upload for <@U42> " && uploadCall.body.threadTs === "" &&
        /^upload-/.test(uploadCall.body.commandId || "") &&
        /^multipart\/form-data;.*boundary=/i.test(uploadCall.contentType || ""),
      JSON.stringify({ body: uploadCall?.body, contentType: uploadCall?.contentType }),
    );
    record(
      "a pending upload locks every composer edit/control and does not fabricate a local message",
      uploadPending.posting && uploadPending.pendingWrite && uploadPending.ariaBusy === "true" &&
        uploadPending.readonly && uploadPending.attachDisabled && uploadPending.emojiDisabled &&
        uploadPending.removeDisabled && uploadPending.sendDisabled &&
        uploadPending.pendingName === "mention-upload.png" &&
        uploadPending.draft === "Upload for @Ada " &&
        /Uploading mention-upload\.png/i.test(uploadPending.mutation || "") &&
        !uploadPending.locallyInvented,
      JSON.stringify(uploadPending),
    );
    uploadGate.release();
    await withTimeout(uploadFreshGate.seen, 5000, "post-upload fresh refresh");
    const uploadBeforeRefresh = await page.evaluate(({ filename, createdUrl }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        pending: Boolean(view.pendingFile),
        draft: view.draft,
        revoked: window.__slackProbeRevokedObjectUrls.includes(createdUrl),
        locallyInvented: view.messages.some((item) =>
          item.files?.some((file) => file.name === filename)
        ),
        mutation: view.mutation?.kind,
      };
    }, { filename: "mention-upload.png", createdUrl: uploadCreatedUrl });
    uploadFreshGate.release();
    await page.waitForFunction((filename) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return !state.pendingConversationWrites.has("C2") && !view.posting &&
        view.messages.some((item) => item.files?.some((file) => file.name === filename));
    }, { timeout: 8000 }, "mention-upload.png");
    record(
      "confirmed upload clears/revokes intent, then appears only from the fresh Slack response",
      !uploadBeforeRefresh.pending && uploadBeforeRefresh.draft === "" &&
        uploadBeforeRefresh.revoked && !uploadBeforeRefresh.locallyInvented &&
        uploadBeforeRefresh.mutation === "pending",
      JSON.stringify(uploadBeforeRefresh),
    );

    // Slack can acknowledge completeUploadExternal before the new file-share
    // message is visible to an immediately following history read. Reproduce
    // that exact production race: the write succeeds once, but its first
    // authoritative refresh gets the prior timeline.
    const delayedFilename = "delayed-image.png";
    const delayedCaption = "Caption on a confirmed image";
    const delayedPreviewUrl = await page.evaluate(({ png, filename, caption }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], filename, { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      view.composerEl.value = caption;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      return view.pendingFilePreviewUrl;
    }, {
      png: PREVIEW_PNG.toString("base64"),
      filename: delayedFilename,
      caption: delayedCaption,
    });
    const delayedUploadGate = mock.createUploadGate();
    const staleUploadFreshGate = mock.createFreshGate("C2");
    const delayedUploadStart = mock.requests.length;
    await page.click("#slackMessagesMaster .slack-message-send");
    await withTimeout(delayedUploadGate.seen, 5000, "eventually-visible image upload");
    delayedUploadGate.release();
    await withTimeout(staleUploadFreshGate.seen, 5000, "stale post-upload refresh");
    const delayedMessageIndex = mock.histories.C2.findIndex((item) =>
      item.files?.some((file) => file.name === delayedFilename)
    );
    const [delayedMessage] = delayedMessageIndex >= 0
      ? mock.histories.C2.splice(delayedMessageIndex, 1)
      : [];
    mock.evictCachedConversation("C2");
    staleUploadFreshGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.posting && state.pendingConversationWrites.has("C2") &&
        view.mutation?.kind === "failed";
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.querySelector("#slackMessagesLive")?.textContent === view.mutation?.message;
    });
    const delayedUpload = await page.evaluate(({ filename, previewUrl }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const mutationRect = view.mutationEl.getBoundingClientRect();
      const composerRect = view.composerFormEl.getBoundingClientRect();
      const windowRect = view.element.getBoundingClientRect();
      const style = getComputedStyle(view.mutationEl);
      return {
        pending: Boolean(view.pendingFile),
        draft: view.draft,
        posting: view.posting,
        pendingWrite: state.pendingConversationWrites.has("C2"),
        sendDisabled: view.sendButtonEl.disabled,
        mutation: view.mutation?.message,
        mutationClass: view.mutationEl.className,
        mutationHidden: view.mutationEl.hidden,
        mutationVisible:
          style.display !== "none" && style.visibility !== "hidden" &&
          Number(style.opacity) > 0 && mutationRect.width > 0 && mutationRect.height > 0,
        mutationInsideWindow:
          mutationRect.left >= windowRect.left - 1 && mutationRect.right <= windowRect.right + 1 &&
          mutationRect.top >= windowRect.top - 1 && mutationRect.bottom <= windowRect.bottom + 1,
        mutationAdjacentToComposer: Math.abs(composerRect.top - mutationRect.bottom) <= 1,
        mutationBeforeComposer: view.mutationEl.nextElementSibling === view.composerFormEl,
        announced: document.querySelector("#slackMessagesLive")?.textContent,
        previewRevoked: window.__slackProbeRevokedObjectUrls.includes(previewUrl),
        locallyVisible: view.messages.some((item) =>
          item.files?.some((file) => file.name === filename)
        ),
      };
    }, { filename: delayedFilename, previewUrl: delayedPreviewUrl });
    const delayedUploadCalls = mock.requests.slice(delayedUploadStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/files")
    );
    record(
      "a confirmed image plus caption stays locked when Slack history has not exposed its file id",
      delayedUploadCalls.length === 1 && delayedUploadCalls[0].body?.file?.name === delayedFilename &&
        delayedUploadCalls[0].body?.file?.type === "image/png" &&
        delayedUploadCalls[0].body?.text === delayedCaption && delayedMessage &&
        !delayedUpload.pending && delayedUpload.draft === "" && delayedUpload.posting &&
        delayedUpload.pendingWrite && delayedUpload.sendDisabled && delayedUpload.previewRevoked &&
        !delayedUpload.locallyVisible &&
        /File was shared.*could not finish verifying.*Retry refresh/i.test(
          delayedUpload.mutation || "",
        ),
      JSON.stringify({ call: delayedUploadCalls[0]?.body, ui: delayedUpload }),
    );
    record(
      "confirmed-send reconciliation feedback is visibly adjacent to the composer",
      delayedUpload.mutationClass.includes("is-failed") && !delayedUpload.mutationHidden &&
        delayedUpload.mutationVisible && delayedUpload.mutationInsideWindow &&
        delayedUpload.mutationAdjacentToComposer && delayedUpload.mutationBeforeComposer &&
        delayedUpload.announced === delayedUpload.mutation,
      JSON.stringify(delayedUpload),
    );
    if (delayedMessage) mock.appendHistoryMessage("C2", delayedMessage);
    const delayedRetryStart = mock.requests.length;
    await page.click("#slackMessagesMaster .slack-message-mutation-action");
    await page.waitForFunction(({ filename, caption }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const message = view.messages.find((item) =>
        item.files?.some((file) => file.name === filename)
      );
      return !view?.posting && !state.pendingConversationWrites.has("C2") &&
        message?.text === caption;
    }, { timeout: 8000 }, { filename: delayedFilename, caption: delayedCaption });
    const delayedRetryUploads = mock.requests.slice(delayedRetryStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/files")
    );
    record(
      "Retry refresh reveals the confirmed image with its caption and never repeats the upload",
      delayedMessage && delayedRetryUploads.length === 0,
      JSON.stringify({ delayedMessage: Boolean(delayedMessage), uploads: delayedRetryUploads.length }),
    );

    const rejectedCaption = "Keep this caption after rejection";
    await page.evaluate(({ png, caption }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "retain-after-error.png", { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      view.composerEl.value = caption;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, { png: PREVIEW_PNG.toString("base64"), caption: rejectedCaption });
    const rejectedUploadGate = mock.createUploadGate({
      failure: {
        status: 400,
        payload: { error: "Workspace rejected this file type.", code: "file_type_not_allowed" },
      },
    });
    const rejectedUploadStart = mock.requests.length;
    await page.click("#slackMessagesMaster .slack-message-send");
    await withTimeout(rejectedUploadGate.seen, 5000, "rejected image and caption upload");
    rejectedUploadGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return !view.posting && view.mutation?.kind === "failed";
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.querySelector("#slackMessagesLive")?.textContent === view.mutation?.message;
    });
    const rejectedUpload = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        pendingName: view.pendingFile?.name,
        draft: view.draft,
        sendDisabled: view.sendButtonEl.disabled,
        readonly: view.composerEl.readOnly,
        mutation: view.mutation?.message,
        announced: document.querySelector("#slackMessagesLive")?.textContent,
      };
    });
    const rejectedUploadCalls = mock.requests.slice(rejectedUploadStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/files")
    );
    record(
      "a rejected image plus caption sends once and preserves the complete intent",
      rejectedUploadCalls.length === 1 && rejectedUploadCalls[0].body?.text === rejectedCaption &&
        rejectedUploadCalls[0].body?.file?.type === "image/png" &&
        rejectedUploadCalls[0].body?.threadTs === "" &&
        rejectedUpload.pendingName === "retain-after-error.png" &&
        rejectedUpload.draft === rejectedCaption &&
        !rejectedUpload.sendDisabled && !rejectedUpload.readonly &&
        /Workspace rejected this file type/i.test(rejectedUpload.mutation || "") &&
        rejectedUpload.announced === rejectedUpload.mutation,
      JSON.stringify({ call: rejectedUploadCalls[0]?.body, ui: rejectedUpload }),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = "Ambiguous attachment";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const unknownUploadGate = mock.createUploadGate({
      failure: {
        status: 409,
        payload: {
          error: "Slack may have completed this file upload.",
          code: "command_outcome_unknown",
        },
      },
    });
    const unknownUploadFreshGate = mock.createFreshGate("C2");
    const unknownUploadStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(unknownUploadGate.seen, 5000, "unknown file upload outcome");
    unknownUploadGate.release();
    await withTimeout(unknownUploadFreshGate.seen, 5000, "unknown upload fresh refresh");
    unknownUploadFreshGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return !view.posting && view.mutation?.kind === "unknown";
    });
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return document.querySelector("#slackMessagesLive")?.textContent === view.mutation?.message;
    });
    const unknownUpload = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        pendingName: view.pendingFile?.name,
        draft: view.draft,
        mutation: view.mutation?.message,
        announced: document.querySelector("#slackMessagesLive")?.textContent,
      };
    });
    const unknownUploadCalls = mock.requests.slice(unknownUploadStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/files")
    );
    record(
      "ambiguous upload refreshes without retry and preserves file plus text for deliberate review",
      unknownUploadCalls.length === 1 &&
        unknownUpload.pendingName === "retain-after-error.png" &&
        unknownUpload.draft === "Ambiguous attachment" &&
        /outcome unknown/i.test(unknownUpload.mutation || "") &&
        unknownUpload.announced === unknownUpload.mutation,
      JSON.stringify({ attempts: unknownUploadCalls.length, ui: unknownUpload }),
    );
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.attachmentRemoveEl.click();
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const reactionGate = mock.createFreshGate("C2");
    const reactionRequestStart = mock.requests.length;
    await page.evaluate((messageId) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === messageId);
      [...(row?.querySelectorAll(".slack-message-reaction") || [])]
        .find((button) => button.textContent.includes("👀"))?.click();
    }, REACTION_TARGET_ID);
    await withTimeout(reactionGate.seen, 5000, "reaction fresh refresh");
    const reactionRequests = mock.requests.slice(reactionRequestStart);
    const reactionCall = reactionRequests.find((request) =>
      request.method === "POST" && request.pathname === "/api/slack/messages/reaction",
    );
    const reactionFresh = reactionRequests.find((request) => request.method === "GET" &&
      request.pathname.endsWith("/C2/history") && request.search.includes("fresh=1"));
    const reactionBeforeRefresh = await page.evaluate((messageId) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === messageId);
      const chip = [...(row?.querySelectorAll(".slack-message-reaction") || [])]
        .find((button) => button.textContent.includes("👀"));
      return chip?.textContent.trim();
    }, REACTION_TARGET_ID);
    record(
      "reaction sends one command ID and requests fresh=1",
      Boolean(reactionCall?.body?.commandId) && reactionCall.body.action === "add" &&
        reactionCall.body.name === "eyes" && Boolean(reactionFresh),
      JSON.stringify({ body: reactionCall?.body, fresh: reactionFresh?.search }),
    );
    record(
      "reaction count is not changed locally while the fresh read is blocked",
      reactionBeforeRefresh === "👀 2",
      reactionBeforeRefresh,
    );
    reactionGate.release();
    await page.waitForFunction(
      (messageId) => {
        const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
          .find((item) => item.dataset.messageId === messageId);
        return [...(row?.querySelectorAll(".slack-message-reaction") || [])]
          .some((button) => button.textContent.trim() === "👀 7");
      },
      { timeout: 5000 },
      REACTION_TARGET_ID,
    );
    const reactionAfterRefresh = await page.evaluate((messageId) => {
      const row = [...document.querySelectorAll("#slackMessagesMaster .slack-message-row")]
        .find((item) => item.dataset.messageId === messageId);
      const chip = row?.querySelector('.slack-message-reaction[data-reaction-name="eyes"]');
      return {
        text: chip?.textContent.trim() || null,
        details: chip?.dataset.reactionDetails || null,
      };
    }, REACTION_TARGET_ID);
    record(
      "reaction count and reactor details change only to the fresh response",
      reactionAfterRefresh.text === "👀 7" &&
        reactionAfterRefresh.details === "Ada, Grace, You, and 4 others reacted with :eyes:",
      JSON.stringify(reactionAfterRefresh),
    );

    const firstConversationGate = mock.createConversationGate();
    const secondConversationGate = mock.createConversationGate();
    const parallelWritesStart = mock.requests.length;
    const submitPostInConversation = async (conversationId, text) => {
      await page.evaluate((targetConversationId) => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById)
          .find((candidate) => candidate.ref.conversationId === targetConversationId);
        view.element.querySelector(".slack-message-window-identity")
          .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      }, conversationId);
      await page.keyboard.press("i");
      await page.keyboard.type(text);
      await page.keyboard.down("Control");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Control");
    };
    await submitPostInConversation("C2", "Serialized write in C2");
    await withTimeout(firstConversationGate.seen, 5000, "first serialized conversation refresh");
    await submitPostInConversation("C3", "Serialized write in C3");
    await page.waitForFunction(
      () => {
        const pending = window.__slackMessages.state.pendingConversationWrites;
        return pending.has("C2") && pending.has("C3");
      },
      { timeout: 5000 },
    );
    await sleep(150);
    const beforeFirstConversationRelease = {
      freshConversationCalls: mock.requests.slice(parallelWritesStart).filter((request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/messages/conversations" &&
        request.search.includes("fresh=1"),
      ).length,
      secondGateSeen: secondConversationGate.wasSeen,
      pending: await page.evaluate(
        () => [...window.__slackMessages.state.pendingConversationWrites].sort(),
      ),
    };
    firstConversationGate.release();
    await withTimeout(secondConversationGate.seen, 5000, "second serialized conversation refresh");
    const afterFirstConversationRelease = {
      freshConversationCalls: mock.requests.slice(parallelWritesStart).filter((request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/messages/conversations" &&
        request.search.includes("fresh=1"),
      ).length,
      secondGateSeen: secondConversationGate.wasSeen,
    };
    secondConversationGate.release();
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const byConversation = (conversationId) => Object.values(state.viewsById)
          .find((view) => view.ref.conversationId === conversationId);
        return !state.pendingConversationWrites.has("C2") &&
          !state.pendingConversationWrites.has("C3") &&
          byConversation("C2")?.messages.some((item) => item.text === "Serialized write in C2") &&
          byConversation("C3")?.messages.some((item) => item.text === "Serialized write in C3");
      },
      { timeout: 8000 },
    );
    const parallelWritesAfter = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const viewFor = (conversationId) => Object.values(state.viewsById)
        .find((view) => view.ref.conversationId === conversationId);
      return {
        pending: [...state.pendingConversationWrites],
        c2Posting: viewFor("C2")?.posting,
        c3Posting: viewFor("C3")?.posting,
        c2Mutation: viewFor("C2")?.mutation?.kind,
        c3Mutation: viewFor("C3")?.mutation?.kind,
      };
    });
    const parallelPostCalls = mock.requests.slice(parallelWritesStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/post"),
    );
    record(
      "different-conversation writes serialize conversation refresh and both unlock",
      parallelPostCalls.length === 2 &&
        beforeFirstConversationRelease.freshConversationCalls === 1 &&
        !beforeFirstConversationRelease.secondGateSeen &&
        JSON.stringify(beforeFirstConversationRelease.pending) === JSON.stringify(["C2", "C3"]) &&
        afterFirstConversationRelease.freshConversationCalls === 2 &&
        afterFirstConversationRelease.secondGateSeen &&
        parallelWritesAfter.pending.length === 0 &&
        parallelWritesAfter.c2Posting === false && parallelWritesAfter.c3Posting === false &&
        parallelWritesAfter.c2Mutation === "success" && parallelWritesAfter.c3Mutation === "success",
      JSON.stringify({
        posts: parallelPostCalls.map((request) => request.pathname),
        beforeFirstRelease: beforeFirstConversationRelease,
        afterFirstRelease: afterFirstConversationRelease,
        final: parallelWritesAfter,
      }),
    );

    // The post-write reconciliation reads (history + conversation list) compete
    // for the rate budget the send just spent, so a transient 429 on them is
    // common. It must self-heal with a short bounded retry, not immediately
    // strand the user on the manual "Retry refresh" banner. (Change B)
    const reconConversationId = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.ref.conversationId;
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    await page.keyboard.type("Transient reconcile self-heal");
    mock.failNextHistoryRead(reconConversationId, 429, {
      error: "Rate limited.",
      code: "ratelimited",
    });
    const transientStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.waitForFunction(
      (conversationId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return !state.pendingConversationWrites.has(conversationId) && view?.posting === false &&
          view?.mutation?.kind === "success" &&
          view.messages.some((item) => item.text === "Transient reconcile self-heal");
      },
      { timeout: 8000 },
      reconConversationId,
    );
    const transientRequests = mock.requests.slice(transientStart);
    const transientPosts = transientRequests.filter((request) =>
      request.method === "POST" && request.pathname.endsWith(`/${reconConversationId}/post`));
    const transientFresh = transientRequests.filter((request) =>
      request.method === "GET" && request.pathname.endsWith(`/${reconConversationId}/history`) &&
      request.search.includes("fresh=1"));
    record(
      "a transient post-write reconciliation failure self-heals and unlocks without the manual banner",
      transientPosts.length === 1 && transientFresh.length >= 2,
      JSON.stringify({ posts: transientPosts.length, freshReads: transientFresh.length }),
    );

    // A delivered text write whose reconciliation cannot recover must still
    // release the composer — the message is already in Slack. After the bounded
    // retries exhaust, the window unlocks to a dismissible "sent, view may be
    // stale" warning instead of a permanent "Retry refresh" freeze, and the send
    // is never repeated. (Change C)
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    await page.keyboard.type("Delivered despite refresh outage");
    mock.failHistoryReads(reconConversationId, 429, {
      error: "Rate limited.",
      code: "ratelimited",
    });
    const strandedStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.waitForFunction(
      (conversationId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return !state.pendingConversationWrites.has(conversationId) && view?.posting === false &&
          view?.mutation?.kind === "unknown";
      },
      { timeout: 12000 },
      reconConversationId,
    );
    const strandedState = await page.evaluate((conversationId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      // The composer's own lock is `busy` (posting or a held write) — NOT the
      // send button, which is also disabled whenever the draft is empty, as it is
      // right after a send. `busy===false` is the real "not stranded" signal.
      return {
        busy: view.posting || state.pendingConversationWrites.has(conversationId),
        mutation: view.mutation?.message,
        dismissible: view.mutation?.dismissible,
      };
    }, reconConversationId);
    const strandedPosts = mock.requests.slice(strandedStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith(`/${reconConversationId}/post`));
    record(
      "a delivered text write unlocks the composer when reconciliation cannot recover",
      strandedPosts.length === 1 && strandedState.busy === false &&
        strandedState.dismissible === true &&
        /could not be fully refreshed/i.test(strandedState.mutation || ""),
      JSON.stringify({ posts: strandedPosts.length, ...strandedState }),
    );

    mock.clearHistoryFailures();
    await page.click("#slackMessagesMaster .slack-message-mutation-action");
    await page.waitForFunction(
      (conversationId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === conversationId &&
          view?.mutation?.kind === "success" &&
          view.messages.some((item) => item.text === "Delivered despite refresh outage");
      },
      { timeout: 8000 },
      reconConversationId,
    );
    const recoveredPosts = mock.requests.slice(strandedStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith(`/${reconConversationId}/post`));
    record(
      "Retry refresh after recovery reconciles the delivered write without resending",
      recoveredPosts.length === 1,
      JSON.stringify({ posts: recoveredPosts.length }),
    );

    mock.failNextPost(409, {
      error: "Slack may have accepted this message.",
      code: "command_outcome_unknown",
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    await page.keyboard.type("Ambiguous message probe");
    const unknownStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesMaster .slack-message-mutation")
        ?.classList.contains("is-unknown"),
      { timeout: 5000 },
    );
    await sleep(150);
    const unknownRequests = mock.requests.slice(unknownStart);
    const unknownPosts = unknownRequests.filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C2/post"),
    );
    const unknownFresh = unknownRequests.find((request) => request.method === "GET" &&
      request.pathname.endsWith("/C2/history") && request.search.includes("fresh=1"));
    const unknownUi = await page.$eval(
      "#slackMessagesMaster .slack-message-mutation",
      (element) => element.textContent.trim(),
    );
    record(
      "command_outcome_unknown is not resent, shows unknown state, and refreshes fresh=1",
      unknownPosts.length === 1 && Boolean(unknownFresh) && /outcome unknown/i.test(unknownUi),
      JSON.stringify({ attempts: unknownPosts.length, fresh: unknownFresh?.search, ui: unknownUi }),
    );

    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C4" }));
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C4" && view.error?.code === "missing_scope";
      },
      { timeout: 5000 },
    );
    const missingScope = await page.evaluate(() => ({
      text: document.querySelector("#slackMessagesMaster .slack-message-timeline-state.is-error")
        ?.textContent.trim(),
      peerRows: document.querySelectorAll("#slackMessagesPeers .slack-message-row").length,
    }));
    record(
      "missing_scope is surfaced in its window without blanking loaded peers",
      /missing channels:history/i.test(missingScope.text || "") && missingScope.peerRows > 0,
      JSON.stringify(missingScope),
    );

    // Force exact grid geometry only after the scroll checks: reading the
    // bounds also demonstrates the current clipped-composer bug, and that bad
    // production layout can otherwise cascade into unrelated scroll failures.
    const composerLayout = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const ids = [state.windows.masterId, ...state.windows.orderedPeerIds];
      for (const [index, id] of ids.entries()) {
        const view = state.viewsById[id];
        const transfer = new DataTransfer();
        transfer.items.add(new File([`layout-${index}`], `layout-${index}.txt`, {
          type: "text/plain",
        }));
        view.fileInputEl.files = transfer.files;
        view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return ids.map((id) => {
        const view = state.viewsById[id];
        const windowRect = view.element.getBoundingClientRect();
        const composerRect = view.composerFormEl.getBoundingClientRect();
        const textareaRect = view.composerEl.getBoundingClientRect();
        const attachmentRect = view.attachmentEl.getBoundingClientRect();
        return {
          viewId: id,
          visible: composerRect.height > 0 && composerRect.top < windowRect.bottom &&
            composerRect.bottom <= windowRect.bottom + 1,
          attachmentVisible: attachmentRect.height > 0 && !view.attachmentEl.hidden,
          attachmentFits:
            attachmentRect.left >= composerRect.left - 1 &&
            attachmentRect.right <= composerRect.right + 1,
          windowHeight: Math.round(windowRect.height),
          composerTop: Math.round(composerRect.top),
          composerBottom: Math.round(composerRect.bottom),
          windowBottom: Math.round(windowRect.bottom),
          textareaHeight: Math.round(textareaRect.height),
          gridRows: getComputedStyle(view.element).gridTemplateRows,
        };
      });
    });
    record(
      "every attachment-expanded master/peer composer is laid out within its window bounds",
      composerLayout.length === 3 && composerLayout.every((item) =>
        item.visible && item.attachmentVisible && item.attachmentFits
      ),
      JSON.stringify(composerLayout),
    );
    await page.evaluate(() => {
      for (const view of Object.values(window.__slackMessages.state.viewsById)) {
        view.attachmentRemoveEl?.click();
      }
    });

    const insertModeWindowIds = await page.evaluate(() => {
      const windows = window.__slackMessages.state.windows;
      return [windows.masterId, ...windows.orderedPeerIds];
    });
    const insertModeChecks = [];
    for (const viewId of insertModeWindowIds) {
      await page.evaluate((id) => {
        const view = window.__slackMessages.state.viewsById[id];
        view.element.querySelector(".slack-message-window-identity")
          .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      }, viewId);
      await page.keyboard.press("i");
      const inserted = await page.evaluate((id) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[id];
        return state.mode === "insert" && state.windows.activeId === id &&
          !view.composerEl.readOnly && document.activeElement === view.composerEl &&
          view.element.classList.contains("is-insert");
      }, viewId);
      await page.keyboard.press("Escape");
      const escaped = await page.evaluate((id) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[id];
        return state.mode === "normal" && view.composerEl.readOnly &&
          !view.element.classList.contains("is-insert");
      }, viewId);
      insertModeChecks.push({ viewId, inserted, escaped });
    }
    record(
      "i/Escape enters and leaves Insert mode for every master/peer composer",
      insertModeChecks.length === 3 && insertModeChecks.every((item) => item.inserted && item.escaped),
      JSON.stringify(insertModeChecks),
    );

    const statusCallsBeforeReopen = mock.requests.filter((request) =>
      request.method === "GET" && request.pathname === "/api/slack/messages/status",
    ).length;
    const warmSeedFreshGate = mock.createFreshGate("C1");
    await page.evaluate(() => {
      // This page-one cache fixture must not inherit an older-history reading
      // position from an earlier scenario; same-session resumes are covered above.
      window.__slackMessages.state.resumePositionsByRef.delete(JSON.stringify(["C1", null]));
      window.__slackMessages.openMaster({ conversationId: "C1" });
    });
    await withTimeout(warmSeedFreshGate.seen, 5000, "warm reopen seed refresh");
    warmSeedFreshGate.release();
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && view.hasLoaded && !view.loading;
      },
      { timeout: 8000 },
    );
    const warmReopenMessageTs = mock.histories.C1[0].ts;
    const warmReopenContext = await page.evaluate((messageTs) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const first = view.messages.find((message) => message.ts === messageTs);
      return {
        conversationId: view.ref.conversationId,
        messageTs: first.ts,
        cachedText: first.displayText || first.text,
      };
    }, warmReopenMessageTs);
    const warmReopenFreshText =
      "Fresh snapshot after warm reopen expands this row enough to change the " +
      "timeline height while the authoritative replacement is painted. ".repeat(8);
    const warmReopenSource = mock.histories[warmReopenContext.conversationId]
      ?.find((message) => message.ts === warmReopenContext.messageTs);
    if (warmReopenSource) {
      warmReopenSource.text = warmReopenFreshText;
      warmReopenSource.displayText = warmReopenFreshText;
    }
    await page.keyboard.press("j");
    const warmReopenScrollBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const ids = [state.windows.masterId, ...state.windows.orderedPeerIds];
      return ids.flatMap((id, index) => {
        const timeline = state.viewsById[id]?.timelineEl;
        if (!timeline) return [];
        const maxScrollTop = timeline.scrollHeight - timeline.clientHeight;
        if (maxScrollTop <= 0) return [];
        if (id !== state.windows.activeId) {
          const previousScrollBehavior = timeline.style.scrollBehavior;
          timeline.style.scrollBehavior = "auto";
          timeline.scrollTop = Math.min(maxScrollTop, 137 + (index * 83));
          timeline.style.scrollBehavior = previousScrollBehavior;
        }
        const timelineRect = timeline.getBoundingClientRect();
        const anchor = [...timeline.querySelectorAll(".slack-message-row")]
          .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
        return [{
          id,
          scrollTop: timeline.scrollTop,
          anchorId: anchor?.dataset.messageId || null,
          anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
        }];
      });
    });
    const warmReopenFocusBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      const selected = view?.timelineEl.querySelector(".slack-message-row.is-selected");
      const timelineRect = view?.timelineEl.getBoundingClientRect();
      const selectedRect = selected?.getBoundingClientRect();
      return {
        focusGroup: state.focusGroup,
        activeId: state.windows.activeId,
        windowFocused: document.activeElement === view?.element,
        selectedId: selected?.dataset.messageId || null,
        stateSelectedId: view?.selectedMessageId || null,
        centerDelta: selectedRect && timelineRect
          ? selectedRect.top + selectedRect.height / 2 -
            (timelineRect.top + timelineRect.height / 2)
          : null,
      };
    });
    await page.click("#slackServiceToggle");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesView")?.hidden,
      { timeout: 3000 },
    );
    const reopenStatusGate = mock.createStatusGate();
    const reopenFreshGate = mock.createFreshGate(warmReopenContext.conversationId);
    const warmReopenRequestStart = mock.requests.length;
    await page.click("#slackServiceToggle");
    await withTimeout(reopenStatusGate.seen, 5000, "delayed reopen status verification");
    const verifyingGate = await page.evaluate(() => {
      const view = document.querySelector("#slackMessagesView");
      const state = window.__slackMessages.state;
      const pseudo = getComputedStyle(view, "::after");
      const background = pseudo.backgroundColor;
      const colorParts = background.match(/rgba?\(([^)]+)\)/)?.[1]
        ?.split(",")
        .map((part) => part.trim());
      const alpha = colorParts?.length === 4 ? Number(colorParts[3]) : 1;
      return {
        hidden: view.hidden,
        verifyingClass: view.classList.contains("is-verifying"),
        inert: view.inert,
        ariaBusy: view.getAttribute("aria-busy"),
        content: pseudo.content,
        background,
        opaque: background !== "transparent" && Number.isFinite(alpha) && alpha === 1,
        staleWindowsBehindGate: view.querySelectorAll(".slack-message-window").length,
        scrollPositions: [state.windows.masterId, ...state.windows.orderedPeerIds]
          .flatMap((id) => {
            const timeline = state.viewsById[id]?.timelineEl;
            if (!timeline) return [];
            const timelineRect = timeline.getBoundingClientRect();
            const anchor = [...timeline.querySelectorAll(".slack-message-row")]
              .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
            return [{
              id,
              scrollTop: timeline.scrollTop,
              anchorId: anchor?.dataset.messageId || null,
              anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
            }];
          }),
      };
    });
    const statusCallsWhileBlocked = mock.requests.filter((request) =>
      request.method === "GET" && request.pathname === "/api/slack/messages/status",
    ).length;
    record(
      "reopen shows an opaque inert gate while status verification is delayed",
      !verifyingGate.hidden && verifyingGate.verifyingClass && verifyingGate.inert &&
        verifyingGate.ariaBusy === "true" && verifyingGate.opaque &&
        /Verifying Slack connection/i.test(verifyingGate.content) &&
        verifyingGate.staleWindowsBehindGate > 0 &&
        statusCallsWhileBlocked === statusCallsBeforeReopen + 1,
      JSON.stringify(verifyingGate),
    );
    const warmReopenScrollMatches = (scrollPositions) =>
      warmReopenScrollBefore.length > 0 && warmReopenScrollBefore.every((before) => {
        const after = scrollPositions.find((item) => item.id === before.id);
        return after && Math.abs(after.scrollTop - before.scrollTop) <= 1 &&
          after.anchorId === before.anchorId &&
          Math.abs(after.anchorTop - before.anchorTop) <= 1;
      });
    const gatedScrollRestored = warmReopenScrollMatches(verifyingGate.scrollPositions);
    reopenStatusGate.release();
    await withTimeout(reopenFreshGate.seen, 5000, "warm reopen background refresh");
    const warmReopenFreshConversationReads = mock.requests.slice(warmReopenRequestStart).filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/messages/conversations" &&
        request.search.includes("fresh=1"),
    );
    record(
      "warm reopen makes the cached timeline usable without a duplicate fresh conversation sweep",
      warmReopenFreshConversationReads.length === 0,
      JSON.stringify(warmReopenFreshConversationReads),
    );
    await page.waitForFunction(
      () => {
        const view = document.querySelector("#slackMessagesView");
        return !view.hidden && !view.classList.contains("is-verifying") &&
          !view.inert && view.getAttribute("aria-busy") === "false";
      },
      { timeout: 8000 },
    );
    const verificationReleased = await page.evaluate(({ cachedText, freshText }) => {
      const view = document.querySelector("#slackMessagesView");
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const timelineText = [...master.timelineEl.querySelectorAll(".slack-message-text")]
        .map((element) => element.textContent);
      const active = state.viewsById[state.windows.activeId];
      const selected = active?.timelineEl.querySelector(".slack-message-row.is-selected");
      const activeTimelineRect = active?.timelineEl.getBoundingClientRect();
      const selectedRect = selected?.getBoundingClientRect();
      return {
        verifyingClass: view.classList.contains("is-verifying"),
        inert: view.inert,
        ariaBusy: view.getAttribute("aria-busy"),
        focusedInside: view.contains(document.activeElement),
        cachedVisible: timelineText.includes(cachedText),
        freshVisible: timelineText.includes(freshText),
        loading: master.loading,
        refreshDisabled: master.refreshButtonEl.disabled,
        focusGroup: state.focusGroup,
        activeId: state.windows.activeId,
        activeWindowFocused: document.activeElement === active?.element,
        selectedId: selected?.dataset.messageId || null,
        stateSelectedId: active?.selectedMessageId || null,
        selectedCenterDelta: selectedRect && activeTimelineRect
          ? selectedRect.top + selectedRect.height / 2 -
            (activeTimelineRect.top + activeTimelineRect.height / 2)
          : null,
        scrollPositions: [state.windows.masterId, ...state.windows.orderedPeerIds]
          .flatMap((id) => {
            const timeline = state.viewsById[id]?.timelineEl;
            if (!timeline) return [];
            const timelineRect = timeline.getBoundingClientRect();
            const anchor = [...timeline.querySelectorAll(".slack-message-row")]
              .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
            return [{
              id,
              scrollTop: timeline.scrollTop,
              anchorId: anchor?.dataset.messageId || null,
              anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
            }];
          }),
      };
    }, { cachedText: warmReopenContext.cachedText, freshText: warmReopenFreshText });
    record(
      "verified warm reopen shows cached messages while refreshing in the background",
      !verificationReleased.verifyingClass && !verificationReleased.inert &&
        verificationReleased.ariaBusy === "false" && verificationReleased.focusedInside &&
        verificationReleased.cachedVisible && !verificationReleased.freshVisible &&
        verificationReleased.loading && verificationReleased.refreshDisabled,
      JSON.stringify(verificationReleased),
    );
    record(
      "warm reopen restores the active window and selected message cursor",
      warmReopenFocusBefore.focusGroup === "windows" &&
        warmReopenFocusBefore.windowFocused && warmReopenFocusBefore.selectedId &&
        warmReopenFocusBefore.selectedId === warmReopenFocusBefore.stateSelectedId &&
        verificationReleased.focusGroup === "windows" &&
        verificationReleased.activeId === warmReopenFocusBefore.activeId &&
        verificationReleased.activeWindowFocused &&
        verificationReleased.selectedId === warmReopenFocusBefore.selectedId &&
        verificationReleased.stateSelectedId === warmReopenFocusBefore.stateSelectedId &&
        Math.abs(
          verificationReleased.selectedCenterDelta - warmReopenFocusBefore.centerDelta,
        ) <= 1,
      JSON.stringify({ before: warmReopenFocusBefore, after: verificationReleased }),
    );
    const visibleScrollRestored = warmReopenScrollMatches(
      verificationReleased.scrollPositions,
    );
    record(
      "warm reopen restores every scrollable message window's previous position",
      gatedScrollRestored && visibleScrollRestored,
      JSON.stringify({
        before: warmReopenScrollBefore,
        gated: verifyingGate.scrollPositions,
        visible: verificationReleased.scrollPositions,
      }),
    );
    const warmReopenViewportRace = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      timeline.scrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      timeline.dispatchEvent(new Event("scroll"));
      const stalePendingBottom = view.pendingRefreshViewportBottom;
      const blockQueuedScroll = (event) => event.stopImmediatePropagation();
      timeline.addEventListener("scroll", blockQueuedScroll, true);
      window.__slackProbeReleaseQueuedScroll = () => {
        timeline.removeEventListener("scroll", blockQueuedScroll, true);
        delete window.__slackProbeReleaseQueuedScroll;
      };
      timeline.scrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight - 180);
      return {
        distanceFromBottom:
          timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
        stalePendingBottom,
      };
    });
    reopenFreshGate.release();
    await page.waitForFunction(
      (freshText) => {
        const state = window.__slackMessages.state;
        const master = state.viewsById[state.windows.masterId];
        return !master.loading && master.messages.some(
          (message) => (message.displayText || message.text) === freshText,
        );
      },
      { timeout: 8000 },
      warmReopenFreshText,
    );
    record("warm reopen replaces the cached snapshot after Slack responds", true);
    const warmReopenBottomAfter = await page.evaluate(async () => {
      const state = window.__slackMessages.state;
      const timeline = state.viewsById[state.windows.masterId].timelineEl;
      // loadView publishes the fresh messages/loading state before its queued
      // viewport-restoration frame. Observe only after that frame (plus the
      // following paint), while the synthetic scroll blocker still prevents a
      // queued scroll event from changing the pending restoration intent.
      await new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      ));
      const distanceFromBottom =
        timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop;
      window.__slackProbeReleaseQueuedScroll?.();
      return distanceFromBottom;
    });
    record(
      "background refresh preserves a viewport moved while cached messages are visible",
      warmReopenViewportRace.stalePendingBottom === 0 &&
        Math.abs(
          warmReopenBottomAfter - warmReopenViewportRace.distanceFromBottom,
        ) <= 2,
      JSON.stringify({ before: warmReopenViewportRace, after: warmReopenBottomAfter }),
    );

    const failedWarmRefreshGate = mock.createFreshGate("C1");
    mock.failNextHistoryRead("C1");
    await page.click("#slackServiceToggle");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesView")?.hidden,
      { timeout: 3000 },
    );
    await page.click("#slackServiceToggle");
    await withTimeout(failedWarmRefreshGate.seen, 5000, "failed warm reopen refresh");
    failedWarmRefreshGate.release();
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.loading && Boolean(view.error);
      },
      { timeout: 8000 },
    );
    const failedWarmRefresh = await page.evaluate((cachedText) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const pageView = document.querySelector("#slackMessagesView");
      return {
        cachedVisible: view.messages.some(
          (message) => (message.displayText || message.text) === cachedText,
        ),
        inlineError: Boolean(view.timelineEl.querySelector(".is-error-inline")),
        fullError: Boolean(view.timelineEl.querySelector(".is-error")),
        refreshDisabled: view.refreshButtonEl.disabled,
        verifying: pageView.classList.contains("is-verifying"),
      };
    }, warmReopenFreshText);
    record(
      "a failed opening refresh retains cached messages with an inline retry",
      failedWarmRefresh.cachedVisible && failedWarmRefresh.inlineError &&
        !failedWarmRefresh.fullError && !failedWarmRefresh.refreshDisabled &&
        !failedWarmRefresh.verifying,
      JSON.stringify(failedWarmRefresh),
    );

    mock.evictCachedConversation("C1");
    // The failed opening refresh above ended in a renderWindow() whose scroll
    // restore is deferred to the next animation frame (renderTimeline's
    // restoreTop write). Moving the viewport BEFORE that frame flushes lets the
    // stale restore snap it back to the bottom one frame later — and the close →
    // reopen below then faithfully preserves THAT position, which read as a
    // reopen regression (red on main from 2026-07-27 to 2026-09-17, tracing back
    // to this race, not to the reopen path). Flush the pending frame first, then
    // prove the scrolled-up position holds for a further frame before treating
    // it as the user's pre-close viewport; `held` makes an unprompted move by
    // the app fail loudly here instead of being blamed on reopen.
    const warmCacheMissViewportBefore = await page.evaluate(async () => {
      const state = window.__slackMessages.state;
      const timeline = state.viewsById[state.windows.masterId].timelineEl;
      const settleFrames = () => new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      await settleFrames();
      const previousScrollBehavior = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      const target = Math.min(
        222,
        Math.max(0, timeline.scrollHeight - timeline.clientHeight),
      );
      timeline.scrollTop = target;
      timeline.style.scrollBehavior = previousScrollBehavior;
      await settleFrames();
      const timelineRect = timeline.getBoundingClientRect();
      const anchor = [...timeline.querySelectorAll(".slack-message-row")]
        .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
      return {
        held: Math.abs(timeline.scrollTop - target) <= 1,
        scrollTop: timeline.scrollTop,
        anchorId: anchor?.dataset.messageId || null,
        anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
      };
    });
    const warmCacheMissStart = mock.requests.length;
    const warmCacheMissFreshGate = mock.createFreshGate("C1");
    await page.click("#slackServiceToggle");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesView")?.hidden,
      { timeout: 3000 },
    );
    await page.click("#slackServiceToggle");
    await withTimeout(warmCacheMissFreshGate.seen, 5000, "warm cache-miss refresh");
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const pageView = document.querySelector("#slackMessagesView");
        return view?.ref.conversationId === "C1" && view.loading &&
          !pageView.classList.contains("is-verifying");
      },
      { timeout: 8000 },
    );
    const warmCacheMiss = await page.evaluate((browserSnapshotText) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const olderControl = view.timelineEl.querySelector(".slack-message-load-older");
      const timelineRect = view.timelineEl.getBoundingClientRect();
      const anchor = [...view.timelineEl.querySelectorAll(".slack-message-row")]
        .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
      return {
        loadingStateVisible: Boolean(
          view.timelineEl.querySelector(".slack-message-timeline-state.is-loading"),
        ),
        browserSnapshotVisible: view.messages.some(
          (message) => (message.displayText || message.text) === browserSnapshotText,
        ),
        messageRows: view.timelineEl.querySelectorAll(".slack-message-row").length,
        messagesLength: view.messages.length,
        hasLoaded: view.hasLoaded,
        loading: view.loading,
        openingRefreshPending: view.openingRefreshPending,
        refreshDisabled: view.refreshButtonEl.disabled,
        olderControlPresent: Boolean(olderControl),
        olderControlDisabled: olderControl?.disabled ?? null,
        scrollTop: view.timelineEl.scrollTop,
        anchorId: anchor?.dataset.messageId || null,
        anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
      };
    }, warmReopenFreshText);
    const warmCacheMissReads = mock.requests.slice(warmCacheMissStart).filter(
      (request) => request.method === "GET" &&
        request.pathname.endsWith("/conversations/C1/history"),
    );
    record(
      "an expired server cache keeps the verified browser timeline visible while refreshing",
      warmCacheMissViewportBefore.held &&
        !warmCacheMiss.loadingStateVisible &&
        warmCacheMiss.browserSnapshotVisible && warmCacheMiss.messageRows > 0 &&
        warmCacheMiss.messagesLength > 0 && warmCacheMiss.hasLoaded && warmCacheMiss.loading &&
        warmCacheMiss.openingRefreshPending && warmCacheMiss.refreshDisabled &&
        warmCacheMiss.olderControlPresent && warmCacheMiss.olderControlDisabled &&
        Math.abs(warmCacheMiss.scrollTop - warmCacheMissViewportBefore.scrollTop) <= 1 &&
        warmCacheMiss.anchorId === warmCacheMissViewportBefore.anchorId &&
        Math.abs(warmCacheMiss.anchorTop - warmCacheMissViewportBefore.anchorTop) <= 1 &&
        warmCacheMissReads.length === 2 &&
        warmCacheMissReads[0].search.includes("cached=1") &&
        warmCacheMissReads[1].search.includes("fresh=1"),
      JSON.stringify({
        viewportBefore: warmCacheMissViewportBefore,
        state: warmCacheMiss,
        reads: warmCacheMissReads,
      }),
    );
    warmCacheMissFreshGate.release();
    await page.waitForFunction(
      (freshText) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.loading && view.hasLoaded &&
          view.messages.some((message) =>
            (message.displayText || message.text) === freshText
          );
      },
      { timeout: 8000 },
      warmReopenFreshText,
    );

    await page.click("#slackServiceToggle");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesView")?.hidden,
      { timeout: 3000 },
    );
    mock.rotateMediaPartition();
    const changedPartitionFreshGate = mock.createFreshGate("C1");
    await page.click("#slackServiceToggle");
    await withTimeout(
      changedPartitionFreshGate.seen,
      5000,
      "changed-partition fresh refresh",
    );
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const pageView = document.querySelector("#slackMessagesView");
        return view?.ref.conversationId === "C1" && view.loading && !view.hasLoaded &&
          !pageView.classList.contains("is-verifying");
      },
      { timeout: 8000 },
    );
    const changedPartitionState = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        loadingStateVisible: Boolean(
          view.timelineEl.querySelector(".slack-message-timeline-state.is-loading"),
        ),
        messageRows: view.timelineEl.querySelectorAll(".slack-message-row").length,
        messagesLength: view.messages.length,
        hasLoaded: view.hasLoaded,
        loading: view.loading,
        browserCacheIdentityKey: view.browserCacheIdentityKey,
      };
    });
    record(
      "a browser snapshot from another connection partition is never revealed",
      changedPartitionState.loadingStateVisible &&
        changedPartitionState.messageRows === 0 && changedPartitionState.messagesLength === 0 &&
        !changedPartitionState.hasLoaded && changedPartitionState.loading &&
        changedPartitionState.browserCacheIdentityKey === null,
      JSON.stringify(changedPartitionState),
    );
    changedPartitionFreshGate.release();
    await page.waitForFunction(
      (freshText) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.loading && view.hasLoaded &&
          view.messages.some((message) =>
            (message.displayText || message.text) === freshText
          );
      },
      { timeout: 8000 },
      warmReopenFreshText,
    );

    await sleep(5200);

    const activityFreshGate = mock.createFreshGate("C1");
    const activityConversationGate = mock.createConversationGate();
    const activityWakeGate = mock.createWakeMutationGate("GET");
    const activityStart = mock.requests.length;
    const activityFreshText = "Exact target before metadata";
    mock.histories.C1[0].text = activityFreshText;
    mock.histories.C1[0].displayText = activityFreshText;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      for (const view of Object.values(state.viewsById)) {
        if (!view?.timelineEl) continue;
        view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      }
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
    });
    await withTimeout(activityFreshGate.seen, 5000, "targeted activity refresh");
    const activityBeforeMetadata = {
      conversationGateSeen: activityConversationGate.wasSeen,
      wakeGateUsed: activityWakeGate.used,
      historyReads: mock.requests.slice(activityStart).filter((request) =>
        request.method === "GET" &&
          request.pathname.endsWith("/api/slack/messages/conversations/C1/history") &&
          request.search.includes("fresh=1")
      ).length,
    };
    record(
      "incoming activity starts the exact timeline refresh before broad metadata work",
      activityBeforeMetadata.historyReads === 1 &&
        activityBeforeMetadata.conversationGateSeen === false &&
        activityBeforeMetadata.wakeGateUsed === false,
      JSON.stringify(activityBeforeMetadata),
    );
    activityFreshGate.release();
    await Promise.all([
      withTimeout(activityConversationGate.seen, 5000, "stalled conversation metadata refresh"),
      withTimeout(activityWakeGate.seen, 5000, "stalled Wake metadata refresh"),
    ]);
    const conversationRequestCountBeforeRepeat = mock.requests.filter((request) =>
      request.method === "GET" &&
        request.pathname === "/api/slack/messages/conversations" &&
        request.search.includes("fresh=1")
    ).length;
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
    });
    await sleep(700);
    const conversationRequestCountAfterRepeat = mock.requests.filter((request) =>
      request.method === "GET" &&
        request.pathname === "/api/slack/messages/conversations" &&
        request.search.includes("fresh=1")
    ).length;
    record(
      "repeated activity while metadata is stalled coalesces the fresh conversation index refresh",
      conversationRequestCountAfterRepeat === conversationRequestCountBeforeRepeat,
      JSON.stringify({ conversationRequestCountBeforeRepeat, conversationRequestCountAfterRepeat }),
    );
    const wakeNoopRowBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const row = view.timelineEl.querySelector(".slack-message-row");
      window.__slackWakeNoopRow = row;
      return row?.dataset.messageId || null;
    });
    activityConversationGate.release();
    activityWakeGate.release();
    await page.waitForFunction(
      (freshText) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.loading &&
          view.messages.some((message) => (message.displayText || message.text) === freshText);
      },
      { timeout: 8000 },
      activityFreshText,
    );
    await page.waitForFunction(
      () => window.__slackMessages.state.wakesLoading === false,
      { timeout: 8000 },
    );
    const wakeNoopRowAfter = await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const row = view.timelineEl.querySelector(".slack-message-row");
      const result = {
        id: row?.dataset.messageId || null,
        sameNode: row === window.__slackWakeNoopRow,
      };
      delete window.__slackWakeNoopRow;
      return result;
    });
    record(
      "an unchanged Wake metadata refresh does not rebuild message timelines",
      Boolean(wakeNoopRowBefore) && wakeNoopRowAfter.id === wakeNoopRowBefore &&
        wakeNoopRowAfter.sameNode,
      JSON.stringify({ before: wakeNoopRowBefore, after: wakeNoopRowAfter }),
    );

    const identicalLiveGate = mock.createFreshGate("C1");
    const identicalLiveStart = mock.requests.length;
    const identicalLiveBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      const row = view.timelineEl.querySelector(".slack-message-row");
      window.__slackIdenticalLiveRow = row;
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
      return { id: row?.dataset.messageId || null };
    });
    await withTimeout(identicalLiveGate.seen, 5000, "identical live activity refresh");
    identicalLiveGate.release();
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find(
          (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
        );
        return view && !view.loading;
      },
      { timeout: 8000 },
    );
    const identicalLiveAfter = await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const row = view.timelineEl.querySelector(".slack-message-row");
      const result = {
        id: row?.dataset.messageId || null,
        sameNode: row === window.__slackIdenticalLiveRow,
      };
      delete window.__slackIdenticalLiveRow;
      return result;
    });
    const identicalLiveHistoryReads = mock.requests.slice(identicalLiveStart).filter((request) =>
      request.method === "GET" &&
        request.pathname.endsWith("/api/slack/messages/conversations/C1/history") &&
        request.search.includes("fresh=1")
    ).length;
    record(
      "an identical live refresh leaves the rendered timeline intact",
      Boolean(identicalLiveBefore.id) &&
        identicalLiveAfter.id === identicalLiveBefore.id &&
        identicalLiveAfter.sameNode && identicalLiveHistoryReads === 1,
      JSON.stringify({
        before: identicalLiveBefore,
        after: identicalLiveAfter,
        historyReads: identicalLiveHistoryReads,
      }),
    );

    const liveViewportGate = mock.createFreshGate("C1");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
    });
    await withTimeout(liveViewportGate.seen, 5000, "live viewport activity refresh");
    const liveViewportResponseText = "Changed while the reader leaves the live edge";
    mock.histories.C1[0].text = liveViewportResponseText;
    mock.histories.C1[0].displayText = liveViewportResponseText;
    const liveViewportBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const timeline = view.timelineEl;
      const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      timeline.scrollTop = Math.max(0, maxScrollTop - 180);
      const timelineRect = timeline.getBoundingClientRect();
      const anchor = [...timeline.querySelectorAll(".slack-message-row")]
        .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
      return {
        scrollTop: timeline.scrollTop,
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
        anchorId: anchor?.dataset.messageId || null,
        anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
      };
    });
    liveViewportGate.release();
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find(
          (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
        );
        return view && !view.loading;
      },
      { timeout: 8000 },
    );
    const liveViewportAfter = await page.evaluate(async (responseText) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const timeline = view.timelineEl;
      const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      const timelineRect = timeline.getBoundingClientRect();
      const anchor = [...timeline.querySelectorAll(".slack-message-row")]
        .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
      return {
        scrollTop: timeline.scrollTop,
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
        anchorId: anchor?.dataset.messageId || null,
        anchorTop: anchor ? anchor.getBoundingClientRect().top - timelineRect.top : null,
        responseApplied: view.messages.some((message) =>
          (message.displayText || message.text) === responseText
        ),
      };
    }, liveViewportResponseText);
    mock.histories.C1[0].text = activityFreshText;
    mock.histories.C1[0].displayText = activityFreshText;
    mock.evictCachedConversation("C1");
    record(
      "a live refresh cannot yank a reader who leaves the bottom while Slack responds",
      liveViewportBefore.distanceFromBottom >= 100 &&
        Math.abs(liveViewportAfter.scrollTop - liveViewportBefore.scrollTop) <= 2 &&
        Math.abs(
          liveViewportAfter.distanceFromBottom - liveViewportBefore.distanceFromBottom,
        ) <= 2 &&
        liveViewportAfter.anchorId === liveViewportBefore.anchorId &&
        Math.abs(liveViewportAfter.anchorTop - liveViewportBefore.anchorTop) <= 2 &&
        liveViewportAfter.responseApplied === false,
      JSON.stringify({ before: liveViewportBefore, after: liveViewportAfter }),
    );

    const liveFrameGate = mock.createFreshGate("C1");
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
    });
    await withTimeout(liveFrameGate.seen, 5000, "live response frame refresh");
    const liveFrameResponseText = "Changed before the live response frame";
    mock.histories.C1[0].text = liveFrameResponseText;
    mock.histories.C1[0].displayText = liveFrameResponseText;
    await page.evaluate(() => {
      const nativeRequestAnimationFrame = window.requestAnimationFrame;
      const callbacks = [];
      let syntheticFrameId = -1;
      window.requestAnimationFrame = (callback) => {
        callbacks.push(callback);
        return syntheticFrameId--;
      };
      window.__slackReleaseLiveResponseFrames = () => {
        window.requestAnimationFrame = nativeRequestAnimationFrame;
        delete window.__slackReleaseLiveResponseFrames;
        for (const callback of callbacks) {
          nativeRequestAnimationFrame.call(window, callback);
        }
      };
    });
    liveFrameGate.release();
    await page.waitForFunction(
      (responseText) => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find(
          (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
        );
        return view && !view.loading &&
          view.pendingLiveEdgeScrollGeneration !== null &&
          view.messages.some((message) =>
            (message.displayText || message.text) === responseText
          );
      },
      { timeout: 8000, polling: 20 },
      liveFrameResponseText,
    );
    const liveFrameBeforeRelease = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const timeline = view.timelineEl;
      const pendingBeforeInput = view.pendingLiveEdgeScrollGeneration;
      view.element.focus({ preventScroll: true });
      view.element.dispatchEvent(new KeyboardEvent("keydown", {
        key: "PageUp",
        bubbles: true,
        cancelable: true,
      }));
      const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      const previousScrollBehavior = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      timeline.scrollTop = Math.max(0, maxScrollTop - 180);
      timeline.style.scrollBehavior = previousScrollBehavior;
      return {
        pendingBeforeInput,
        pendingAfterInput: view.pendingLiveEdgeScrollGeneration,
        scrollTop: timeline.scrollTop,
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
      };
    });
    await page.evaluate(() => window.__slackReleaseLiveResponseFrames());
    const liveFrameAfterRelease = await page.evaluate(async (responseText) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const timeline = view.timelineEl;
      const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      return {
        responseApplied: view.messages.some((message) =>
          (message.displayText || message.text) === responseText
        ),
        pending: view.pendingLiveEdgeScrollGeneration,
        scrollTop: timeline.scrollTop,
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
      };
    }, liveFrameResponseText);
    mock.histories.C1[0].text = activityFreshText;
    mock.histories.C1[0].displayText = activityFreshText;
    mock.evictCachedConversation("C1");
    record(
      "keyboard input after a live render cancels its queued follow frame",
      Number.isInteger(liveFrameBeforeRelease.pendingBeforeInput) &&
        liveFrameBeforeRelease.pendingAfterInput === null &&
        liveFrameBeforeRelease.distanceFromBottom >= 100 &&
        liveFrameAfterRelease.responseApplied &&
        liveFrameAfterRelease.pending === null &&
        Math.abs(
          liveFrameAfterRelease.scrollTop - liveFrameBeforeRelease.scrollTop,
        ) <= 2 &&
        Math.abs(
          liveFrameAfterRelease.distanceFromBottom -
            liveFrameBeforeRelease.distanceFromBottom,
        ) <= 2,
      JSON.stringify({ before: liveFrameBeforeRelease, after: liveFrameAfterRelease }),
    );

    const pacedLiveStart = mock.requests.length;
    mock.failNextHistoryRead("C1", 429, {
      error: "Slack is temporarily rate-limited.",
      code: "rate_limited",
      retryAfterMs: 1,
    });
    const pacedLiveRowBefore = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      const row = view.timelineEl.querySelector(".slack-message-row");
      window.__slackPacedLiveRow = row;
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
      return row?.dataset.messageId || null;
    });
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find(
          (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
        );
        return view && !view.loading && Boolean(view.staleRetryTimer);
      },
      { timeout: 8000 },
    );
    const pacedLiveAfterFailure = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
      );
      const row = view.timelineEl.querySelector(".slack-message-row");
      const timeline = view.timelineEl;
      const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      timeline.scrollTop = Math.max(0, maxScrollTop - 180);
      return {
        id: row?.dataset.messageId || null,
        sameNode: row === window.__slackPacedLiveRow,
        inlineError: Boolean(timeline.querySelector(".is-error-inline")),
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
      };
    });
    await sleep(5200);
    const pacedLiveAfterRetry = {
      historyReads: mock.requests.slice(pacedLiveStart).filter((request) =>
        request.method === "GET" &&
          request.pathname.endsWith("/api/slack/messages/conversations/C1/history") &&
          request.search.includes("fresh=1")
      ).length,
      timerCleared: await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find(
          (candidate) => candidate.ref.conversationId === "C1" && !candidate.ref.threadTs,
        );
        delete window.__slackPacedLiveRow;
        return view?.staleRetryTimer === null;
      }),
    };
    record(
      "a paced live refresh keeps its rows and abandons retry after the reader scrolls up",
      Boolean(pacedLiveRowBefore) &&
        pacedLiveAfterFailure.id === pacedLiveRowBefore &&
        pacedLiveAfterFailure.sameNode &&
        !pacedLiveAfterFailure.inlineError &&
        pacedLiveAfterFailure.distanceFromBottom >= 100 &&
        pacedLiveAfterRetry.historyReads === 1 && pacedLiveAfterRetry.timerCleared,
      JSON.stringify({
        before: pacedLiveRowBefore,
        afterFailure: pacedLiveAfterFailure,
        afterRetry: pacedLiveAfterRetry,
      }),
    );

    await page.evaluate(() => {
      window.__slackMessages.openMaster({ conversationId: "C1" });
      window.__slackMessages.insertPeer({ conversationId: "C2" });
      window.__slackMessages.insertPeer({ conversationId: "C3" });
    });
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const targets = ["C1", "C2", "C3"].map((conversationId) =>
          Object.values(state.viewsById).find((view) => view.ref.conversationId === conversationId)
        );
        return targets.every((view) => view && !view.loading && view.hasLoaded);
      },
      { timeout: 10000 },
    );
    const fullRefreshTargets = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const ids = [state.windows.masterId, ...state.windows.orderedPeerIds];
      const refs = [];
      for (const id of ids) {
        const conversationId = state.viewsById[id]?.ref?.conversationId;
        if (conversationId && !refs.includes(conversationId)) refs.push(conversationId);
        if (refs.length === 3) break;
      }
      return refs;
    });
    const [fullConversation1, fullConversation2, fullConversation3] = fullRefreshTargets;
    const fullFreshGate1 = mock.createFreshGate(fullConversation1);
    const fullFreshGate2 = mock.createFreshGate(fullConversation2);
    const fullFreshGate3 = mock.createFreshGate(fullConversation3);
    const fullRefreshStart = mock.requests.length;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      for (const view of Object.values(state.viewsById)) {
        if (!view?.timelineEl) continue;
        view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
      }
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { full: true },
      }));
    });
    const fullFreshGates = [fullFreshGate1, fullFreshGate2, fullFreshGate3];
    await withTimeout((async () => {
      while (fullFreshGates.filter((gate) => gate.used).length < 2) {
        await sleep(25);
      }
    })(), 5000, "first two full refresh gates");
    await sleep(300);
    const queuedFullFreshGate = fullFreshGates.find((gate) => !gate.used);
    const fullRefreshBeforeRelease = {
      queuedConversationId: queuedFullFreshGate?.conversationId || null,
      historyReads: mock.requests.slice(fullRefreshStart).filter((request) =>
        request.method === "GET" &&
          [
            `/api/slack/messages/conversations/${fullConversation1}/history`,
            `/api/slack/messages/conversations/${fullConversation2}/history`,
            `/api/slack/messages/conversations/${fullConversation3}/history`,
          ].includes(request.pathname) &&
          request.search.includes("fresh=1")
      ).length,
    };
    record(
      "a full reconnect refresh limits concurrent live-edge timeline reads",
      fullRefreshBeforeRelease.historyReads === 2 &&
        Boolean(fullRefreshBeforeRelease.queuedConversationId),
      JSON.stringify(fullRefreshBeforeRelease),
    );
    const queuedFullViewport = await page.evaluate((conversationId) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === conversationId,
      );
      const timeline = view.timelineEl;
      let maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      let spacerAdded = false;
      if (maxScrollTop < 140) {
        const spacer = document.createElement("div");
        spacer.dataset.slackProbeLateLayout = "true";
        spacer.style.height = "400px";
        timeline.append(spacer);
        maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
        spacerAdded = true;
      }
      timeline.scrollTop = Math.max(0, maxScrollTop - 140);
      return {
        conversationId,
        distanceFromBottom: maxScrollTop - timeline.scrollTop,
        spacerAdded,
      };
    }, queuedFullFreshGate.conversationId);
    for (const gate of fullFreshGates.filter((gate) => gate.used)) gate.release();
    await sleep(700);
    const fullRefreshAfterRelease = {
      queuedGateUsed: queuedFullFreshGate.used,
      historyReads: mock.requests.slice(fullRefreshStart).filter((request) =>
        request.method === "GET" &&
          [
            `/api/slack/messages/conversations/${fullConversation1}/history`,
            `/api/slack/messages/conversations/${fullConversation2}/history`,
            `/api/slack/messages/conversations/${fullConversation3}/history`,
          ].includes(request.pathname) &&
          request.search.includes("fresh=1")
      ).length,
    };
    record(
      "a queued reconnect refresh rechecks the live edge before starting",
      queuedFullViewport.distanceFromBottom >= 100 &&
        fullRefreshAfterRelease.queuedGateUsed === false &&
        fullRefreshAfterRelease.historyReads === 2,
      JSON.stringify({ viewport: queuedFullViewport, after: fullRefreshAfterRelease }),
    );
    queuedFullFreshGate.release();
    await page.evaluate((conversationId) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find(
        (candidate) => candidate.ref.conversationId === conversationId,
      );
      view.timelineEl.querySelector('[data-slack-probe-late-layout="true"]')?.remove();
      view.timelineEl.scrollTop = view.timelineEl.scrollHeight;
    }, queuedFullFreshGate.conversationId);

    const oldDeleteWake = {
      id: "slack:wake-old-delete",
      title: "Old identity delete target",
      ref: { conversationId: "C1", threadTs: null, ts: "1710000018.000100" },
      state: "dropped",
    };
    const oldCreatedWake = {
      id: "slack:wake-old-created",
      title: "Late old identity creation",
      ref: { conversationId: "C1", threadTs: null, ts: "1710000019.000100" },
      state: "dropped",
    };
    const newIdentityWake = {
      id: "slack:wake-new-identity",
      title: "New identity Wake",
      ref: { conversationId: "C1", threadTs: null, ts: "1710000021.000100" },
      state: "dropped",
    };
    mock.setWakes([oldDeleteWake]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (wakeId) => {
        const state = window.__slackMessages?.state;
        return state?.wakes.some((wake) => wake.id === wakeId) &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying");
      },
      { timeout: 8000 },
      oldDeleteWake.id,
    );

    const lateWakePostGate = mock.createWakeMutationGate("POST", {
      payload: { ok: true, wake: oldCreatedWake },
    });
    const lateWakeDeleteGate = mock.createWakeMutationGate("DELETE", {
      payload: { ok: true, wakes: [oldDeleteWake] },
    });
    await page.click(
      `#slackMessagesMaster .slack-message-row[data-message-id="C1:${oldCreatedWake.ref.ts}"] .slack-message-text`,
    );
    await page.keyboard.press("w");
    await page.waitForFunction(
      () => document.querySelector("#slackMessageWakeDialog")?.hidden === false &&
        document.activeElement === document.querySelector("#slackMessageWakeName"),
      { timeout: 3000 },
    );
    await page.keyboard.type(oldCreatedWake.title);
    await page.keyboard.press("Enter");
    await withTimeout(lateWakePostGate.seen, 5000, "old-identity Wake POST");
    await page.evaluate((ts) => {
      document.querySelector(
        `#slackMessagesMaster .slack-message-row[data-message-id="C1:${ts}"] .slack-message-wake`,
      )?.click();
    }, oldDeleteWake.ref.ts);
    await withTimeout(lateWakeDeleteGate.seen, 5000, "old-identity Wake DELETE");
    const oldWakeContext = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        identityGeneration: state.identityGeneration,
        pendingRefs: [...state.pendingWakeRefs],
        dialogOpen: document.querySelector("#slackMessageWakeDialog")?.hidden === false,
        wakeIds: state.wakes.map((wake) => wake.id),
      };
    });

    mock.setWakes([newIdentityWake]);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("slack:identity-changed"));
    });
    await page.waitForFunction(
      ({ oldGeneration, wakeId }) => {
        const state = window.__slackMessages?.state;
        return state?.identityGeneration > oldGeneration && !state.identityChanging &&
          state.wakes.length === 1 && state.wakes[0]?.id === wakeId &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying");
      },
      { timeout: 10000 },
      { oldGeneration: oldWakeContext.identityGeneration, wakeId: newIdentityWake.id },
    );
    const lateWakePostResponse = page.waitForResponse(
      (response) => response.request().method() === "POST" &&
        response.url().endsWith("/api/slack/messages/wakes"),
      { timeout: 5000 },
    );
    const lateWakeDeleteResponse = page.waitForResponse(
      (response) => response.request().method() === "DELETE" &&
        response.url().endsWith("/api/slack/messages/wakes"),
      { timeout: 5000 },
    );
    lateWakeDeleteGate.release();
    lateWakePostGate.release();
    await Promise.all([lateWakePostResponse, lateWakeDeleteResponse]);
    await sleep(150);
    const rebuiltWakeState = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const rows = [...document.querySelectorAll(
        '[data-message-list="wake"] .slack-messages-nav-row',
      )];
      return {
        identityGeneration: state.identityGeneration,
        pendingRefs: [...state.pendingWakeRefs],
        dialogHidden: document.querySelector("#slackMessageWakeDialog")?.hidden,
        wakes: state.wakes,
        navWakeIds: rows.map((row) => row.dataset.wakeId),
        navTitles: rows.map((row) =>
          row.querySelector(".slack-messages-destination-title")?.textContent
        ),
      };
    });
    record(
      "late old-identity Wake POST and DELETE responses cannot replace rebuilt Wake state",
      oldWakeContext.pendingRefs.length === 2 && oldWakeContext.dialogOpen &&
        oldWakeContext.wakeIds.includes(oldDeleteWake.id) &&
        rebuiltWakeState.identityGeneration > oldWakeContext.identityGeneration &&
        rebuiltWakeState.pendingRefs.length === 0 && rebuiltWakeState.dialogHidden === true &&
        rebuiltWakeState.wakes.length === 1 &&
        rebuiltWakeState.wakes[0]?.id === newIdentityWake.id &&
        rebuiltWakeState.navWakeIds.length === 1 &&
        rebuiltWakeState.navWakeIds[0] === newIdentityWake.id &&
        rebuiltWakeState.navTitles[0] === newIdentityWake.title,
      JSON.stringify({ old: oldWakeContext, rebuilt: rebuiltWakeState }),
    );
    // The next existing identity-reset scenario should rebuild from an empty
    // server projection, independent of this focused stale-response fixture.
    mock.setWakes([]);

    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C2" }));
    const lateFailureGate = mock.createPostGate({
      failure: {
        status: 403,
        payload: { error: "Late failure from the old identity.", code: "missing_scope" },
      },
    });
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.draft = "";
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.press("i");
    await page.keyboard.type("Old identity write that will fail late");
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(lateFailureGate.seen, 5000, "old-identity pending write");
    const identityAttachmentUrl = await page.evaluate((png) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId !== "C2"
      );
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "identity-reset.png", { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return view.pendingFilePreviewUrl;
    }, PREVIEW_PNG.toString("base64"));
    const oldWriteContext = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      return {
        identityGeneration: state.identityGeneration,
        viewId: state.windows.masterId,
        pending: state.pendingConversationWrites.has("C2"),
      };
    });
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("slack:identity-changed"));
    });
    await page.waitForFunction(
      (oldGeneration) => {
        const state = window.__slackMessages.state;
        return state.identityGeneration > oldGeneration && !state.identityChanging &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying");
      },
      { timeout: 8000 },
      oldWriteContext.identityGeneration,
    );
    const identityAttachmentCleanup = await page.evaluate((previewUrl) => ({
      revoked: window.__slackProbeRevokedObjectUrls.includes(previewUrl),
      pendingFiles: Object.values(window.__slackMessages.state.viewsById)
        .filter((view) => Boolean(view.pendingFile)).length,
    }), identityAttachmentUrl);
    record(
      "Slack identity reset revokes local attachment URLs and discards pending file bytes",
      Boolean(identityAttachmentUrl) && identityAttachmentCleanup.revoked &&
        identityAttachmentCleanup.pendingFiles === 0,
      JSON.stringify(identityAttachmentCleanup),
    );
    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C2" }));
    await page.waitForFunction(
      (oldViewId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C2" && view.id !== oldViewId && view.hasLoaded;
      },
      { timeout: 8000 },
      oldWriteContext.viewId,
    );
    const newWriteGate = mock.createPostGate();
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.draft = "";
      view.composerEl.value = "";
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
      view.element.querySelector(".slack-message-window-identity")
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    await page.keyboard.type("New identity write stays pending");
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(newWriteGate.seen, 5000, "new-identity pending write");
    const newWriteBeforeLateFailure = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        identityGeneration: state.identityGeneration,
        viewId: view.id,
        pending: state.pendingConversationWrites.has("C2"),
        posting: view.posting,
        mutation: view.mutation?.kind,
      };
    });
    const lateFailureResponse = page.waitForResponse(
      (response) => response.url().endsWith("/api/slack/messages/conversations/C2/post") &&
        response.status() === 403,
      { timeout: 5000 },
    );
    lateFailureGate.release();
    await lateFailureResponse;
    await sleep(150);
    const newWriteAfterLateFailure = await page.evaluate((newViewId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[newViewId];
      return {
        masterStillNew: state.windows.masterId === newViewId,
        pending: state.pendingConversationWrites.has("C2"),
        posting: view?.posting,
        mutation: view?.mutation?.kind,
        hasLateFailureText: /Late failure/i.test(view?.mutation?.message || ""),
      };
    }, newWriteBeforeLateFailure.viewId);
    const newWriteResponse = page.waitForResponse(
      (response) => response.url().endsWith("/api/slack/messages/conversations/C2/post") &&
        response.status() === 200,
      { timeout: 5000 },
    );
    newWriteGate.release();
    await newWriteResponse;
    await page.waitForFunction(
      (newViewId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[newViewId];
        return !state.pendingConversationWrites.has("C2") && !view?.posting &&
          view?.messages.some((item) => item.text === "New identity write stays pending");
      },
      { timeout: 8000 },
      newWriteBeforeLateFailure.viewId,
    );
    const rebuiltWriteFinal = await page.evaluate((newViewId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[newViewId];
      return {
        pending: [...state.pendingConversationWrites],
        posting: view?.posting,
        mutation: view?.mutation?.kind,
        messagePresent: view?.messages.some(
          (item) => item.text === "New identity write stays pending",
        ),
      };
    }, newWriteBeforeLateFailure.viewId);
    record(
      "late old-identity write failure cannot clear rebuilt identity state",
      oldWriteContext.pending &&
        newWriteBeforeLateFailure.identityGeneration > oldWriteContext.identityGeneration &&
        newWriteBeforeLateFailure.viewId !== oldWriteContext.viewId &&
        newWriteBeforeLateFailure.pending && newWriteBeforeLateFailure.posting &&
        newWriteAfterLateFailure.masterStillNew && newWriteAfterLateFailure.pending &&
        newWriteAfterLateFailure.posting && newWriteAfterLateFailure.mutation === "pending" &&
        !newWriteAfterLateFailure.hasLateFailureText &&
        rebuiltWriteFinal.pending.length === 0 && rebuiltWriteFinal.posting === false &&
        rebuiltWriteFinal.mutation === "success" && rebuiltWriteFinal.messagePresent,
      JSON.stringify({
        old: oldWriteContext,
        rebuiltBeforeLateFailure: newWriteBeforeLateFailure,
        rebuiltAfterLateFailure: newWriteAfterLateFailure,
        final: rebuiltWriteFinal,
      }),
    );

    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C1" }));
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && view.hasLoaded;
      },
      { timeout: 8000 },
    );
    await page.evaluate(() => window.__slackMessages.insertPeer({
      conversationId: "C1",
      threadTs: "1710000022.000100",
    }));
    await page.waitForFunction(
      () => Object.values(window.__slackMessages.state.viewsById).some((view) =>
        view.ref.conversationId === "C1" &&
        view.ref.threadTs === "1710000022.000100" &&
        view.hasLoaded && view.messages.length === 1
      ),
      { timeout: 8000 },
    );
    const staleDiscoveredThreadBefore = await page.evaluate(() =>
      [...document.querySelectorAll('[data-message-list="all"] .slack-messages-nav-row')]
        .some((row) => row.dataset.refKey === JSON.stringify(["C1", "1710000022.000100"])),
    );
    mock.failNextThreadRead("not_in_channel");
    const threadAbsenceStart = mock.requests.length;
    const disappearingThreadReactionBefore = await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const row = [...master.timelineEl.querySelectorAll(".slack-message-row")]
        .find((item) => item.dataset.messageId === messageId);
      const chip = [...(row?.querySelectorAll(".slack-message-reaction") || [])]
        .find((button) => button.textContent.includes("👀"));
      const text = chip?.textContent.trim() || null;
      chip?.click();
      return text;
    }, THREAD_ROOT_ID);
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const threadView = Object.values(state.viewsById).find((view) =>
          view.ref.conversationId === "C1" && view.ref.threadTs === "1710000022.000100"
        );
        return !state.pendingConversationWrites.has("C1") &&
          /no longer available/i.test(threadView?.absenceMessage || "");
      },
      { timeout: 8000 },
    );
    const threadAbsenceRequests = mock.requests.slice(threadAbsenceStart);
    const threadAbsenceReaction = threadAbsenceRequests.find((request) =>
      request.method === "POST" && request.pathname === "/api/slack/messages/reaction",
    );
    const missingThreadRefresh = threadAbsenceRequests.find((request) =>
      request.method === "GET" && request.pathname.includes("/threads/1710000022.000100") &&
      request.search.includes("fresh=1"),
    );
    const threadAbsenceConversationRefresh = threadAbsenceRequests.find((request) =>
      request.method === "GET" && request.pathname === "/api/slack/messages/conversations" &&
      request.search.includes("fresh=1"),
    );
    const authoritativeThreadAbsence = await page.evaluate((messageId) => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === "1710000022.000100"
      );
      const message = master.messages.find((item) => item.id === messageId);
      return {
        pending: [...state.pendingConversationWrites],
        masterMutation: master.mutation?.kind,
        masterReactionCount: message?.reactions?.[0]?.count,
        masterReactionMine: message?.reactions?.[0]?.mine,
        threadStillOpen: Boolean(threadView),
        threadMessages: threadView?.messages.length,
        threadNextCursor: threadView?.nextCursor,
        threadRoot: threadView?.root,
        threadError: threadView?.error?.code || null,
        threadHasLoaded: threadView?.hasLoaded,
        threadLoadedPageCount: threadView?.loadedPageCount,
        absenceMessage: threadView?.absenceMessage,
        timelineText: threadView?.timelineEl.textContent.trim(),
        refreshDisabled: threadView?.refreshButtonEl.disabled,
        navHasThread: [...document.querySelectorAll('[data-message-list="all"] .slack-messages-nav-row')]
          .some((row) => row.dataset.refKey === JSON.stringify(["C1", "1710000022.000100"])),
      };
    }, THREAD_ROOT_ID);
    record(
      "not_in_channel is authoritative absence: it releases the reaction lock and removes the stale discovered thread row",
      staleDiscoveredThreadBefore &&
        disappearingThreadReactionBefore === "👀 4" &&
        threadAbsenceReaction?.body?.conversationId === "C1" &&
        threadAbsenceReaction?.body?.ts === "1710000022.000100" &&
        Boolean(missingThreadRefresh) && Boolean(threadAbsenceConversationRefresh) &&
        authoritativeThreadAbsence.pending.length === 0 &&
        authoritativeThreadAbsence.masterMutation === "success" &&
        authoritativeThreadAbsence.masterReactionCount === 7 &&
        authoritativeThreadAbsence.masterReactionMine === true &&
        authoritativeThreadAbsence.threadStillOpen &&
        authoritativeThreadAbsence.threadMessages === 0 &&
        authoritativeThreadAbsence.threadNextCursor === null &&
        authoritativeThreadAbsence.threadRoot === null &&
        authoritativeThreadAbsence.threadError === null &&
        authoritativeThreadAbsence.threadHasLoaded === true &&
        authoritativeThreadAbsence.threadLoadedPageCount === 1 &&
        /no longer available in Slack/i.test(authoritativeThreadAbsence.absenceMessage || "") &&
        /no longer available in Slack/i.test(authoritativeThreadAbsence.timelineText || "") &&
        authoritativeThreadAbsence.refreshDisabled === false &&
        authoritativeThreadAbsence.navHasThread === false,
      JSON.stringify({
        navBefore: staleDiscoveredThreadBefore,
        before: disappearingThreadReactionBefore,
        reaction: threadAbsenceReaction?.body,
        threadRefresh: missingThreadRefresh?.search,
        conversations: threadAbsenceConversationRefresh?.search,
        after: authoritativeThreadAbsence,
      }),
    );

    const firstReplyRequestStart = mock.requests.length;
    const zeroReplyAction = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const row = [...master.timelineEl.querySelectorAll(".slack-message-row")]
        .find((item) => item.dataset.messageId === `C1:${threadTs}`);
      const reply = row?.querySelector(".slack-message-reply");
      const openInSlack = row?.querySelector(".slack-message-open-slack");
      const result = {
        label: reply?.textContent.trim() || null,
        title: reply?.title || null,
        openNextToReply: reply?.nextElementSibling === openInSlack,
        openHref: openInSlack?.href || null,
        replyCountControl: row?.querySelector(".slack-message-thread-open")?.textContent.trim() || null,
      };
      reply?.click();
      return result;
    }, NEW_THREAD_ROOT_TS);
    await page.waitForFunction(
      (threadTs) => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find((candidate) =>
          candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
        );
        return view?.hasLoaded && view.messages.length === 1 &&
          state.windows.activeId === view.id && state.mode === "insert" &&
          document.activeElement === view.composerEl;
      },
      { timeout: 8000 },
      NEW_THREAD_ROOT_TS,
    );
    const newThreadOpenState = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const views = Object.values(state.viewsById).filter((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const view = views[0];
      return {
        matchingViews: views.length,
        active: state.windows.activeId === view?.id,
        mode: state.mode,
        focused: document.activeElement === view?.composerEl,
        readOnly: view?.composerEl.readOnly,
        placeholder: view?.composerEl.placeholder,
        rootOnly: view?.messages.length === 1 && view.messages[0]?.ts === threadTs,
      };
    }, NEW_THREAD_ROOT_TS);
    const initialThreadRead = mock.requests.slice(firstReplyRequestStart).find((request) =>
      request.method === "GET" &&
      request.pathname.endsWith(`/C1/threads/${NEW_THREAD_ROOT_TS}`),
    );
    record(
      "Reply on a zero-reply message opens its root-only thread composer in Insert mode",
      zeroReplyAction.label === "Reply" &&
        /new thread/i.test(zeroReplyAction.title || "") &&
        zeroReplyAction.openNextToReply &&
        zeroReplyAction.openHref ===
          "https://browser-probe.slack.com/archives/C1/p1710000020000100" &&
        zeroReplyAction.replyCountControl === null &&
        newThreadOpenState.matchingViews === 1 && newThreadOpenState.active &&
        newThreadOpenState.mode === "insert" && newThreadOpenState.focused &&
        newThreadOpenState.readOnly === false && newThreadOpenState.rootOnly &&
        /Reply in alpha thread/i.test(newThreadOpenState.placeholder || "") &&
        Boolean(initialThreadRead),
      JSON.stringify({ action: zeroReplyAction, view: newThreadOpenState, read: initialThreadRead }),
    );

    await page.evaluate((threadTs) => {
      const view = Object.values(window.__slackMessages.state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      view?.emojiButtonEl.click();
    }, NEW_THREAD_ROOT_TS);
    await page.waitForSelector(".slack-message-reaction-picker:not([hidden])");
    await page.type(
      '.slack-message-reaction-picker input[type="search"]',
      "party_parrot",
    );
    await page.click(
      '.slack-message-reaction-picker [data-emoji-name="party_parrot"]',
    );
    const threadComposerEmoji = await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      return {
        draft: view?.draft,
        focused: document.activeElement === view?.composerEl,
        mode: state.mode,
        readOnly: view?.composerEl.readOnly,
      };
    }, NEW_THREAD_ROOT_TS);
    record(
      "the thread text box inserts a custom emoji and returns to editable Insert mode",
      threadComposerEmoji.draft === ":party_parrot:" && threadComposerEmoji.focused &&
        threadComposerEmoji.mode === "insert" && !threadComposerEmoji.readOnly,
      JSON.stringify(threadComposerEmoji),
    );

    const firstReplyText = ":party_parrot: First reply creates a thread";
    await page.keyboard.type(" First reply creates a thread");
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.waitForFunction(
      ({ threadTs, text }) => {
        const state = window.__slackMessages.state;
        const view = Object.values(state.viewsById).find((candidate) =>
          candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
        );
        return !state.pendingConversationWrites.has("C1") && !view?.posting &&
          view?.messages.some((message) => message.text === text);
      },
      { timeout: 10000 },
      { threadTs: NEW_THREAD_ROOT_TS, text: firstReplyText },
    );
    const firstReplyRequests = mock.requests.slice(firstReplyRequestStart);
    const firstReplyPost = firstReplyRequests.find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C1/post") &&
      request.body?.text === firstReplyText,
    );
    const firstReplyThreadRefresh = firstReplyRequests.find((request) =>
      request.method === "GET" &&
      request.pathname.endsWith(`/C1/threads/${NEW_THREAD_ROOT_TS}`) &&
      request.search.includes("fresh=1"),
    );
    const firstReplyHistoryRefresh = firstReplyRequests.find((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history") &&
      request.search.includes("fresh=1"),
    );
    const firstReplyFinal = await page.evaluate(({ threadTs, text }) => {
      const state = window.__slackMessages.state;
      const master = state.viewsById[state.windows.masterId];
      const threadView = Object.values(state.viewsById).find((view) =>
        view.ref.conversationId === "C1" && view.ref.threadTs === threadTs
      );
      const root = master.messages.find((message) => message.ts === threadTs);
      const reply = threadView?.messages.find((message) => message.text === text);
      const rootRow = [...master.timelineEl.querySelectorAll(".slack-message-row")]
        .find((row) => row.dataset.messageId === `C1:${threadTs}`);
      const nestedTarget = [...(threadView?.timelineEl.querySelectorAll(".slack-message-row") || [])]
        .find((row) => row.dataset.messageId === reply?.id);
      const nestedReplyButton = nestedTarget?.querySelector(".slack-message-reply");
      const nestedOpenInSlack = nestedTarget?.querySelector(".slack-message-open-slack");
      const viewsBeforeNestedReply = Object.keys(state.viewsById).length;
      nestedReplyButton?.click();
      const viewsAfterNestedReply = Object.keys(state.viewsById).length;
      const refKey = JSON.stringify(["C1", threadTs]);
      const allRefs = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].map((row) => row.dataset.refKey);
      return {
        threadMessageCount: threadView?.messages.length,
        replyTs: reply?.ts,
        replyThreadTs: reply?.threadTs,
        replyOpenNextToReply: nestedReplyButton?.nextElementSibling === nestedOpenInSlack,
        replyOpenHref: nestedOpenInSlack?.href || null,
        rootReplyCount: root?.replyCount,
        rootLatestReplyTs: root?.latestReplyTs,
        countLabel: rootRow?.querySelector(".slack-message-thread-open")?.textContent.trim(),
        discoveredSubscribed: state.discoveredThreads.get(refKey)?.root?.threadSubscribed,
        allContains: allRefs.includes(refKey),
        nestedReplyReusedView:
          viewsBeforeNestedReply === viewsAfterNestedReply &&
          state.windows.activeId === threadView?.id &&
          threadView?.ref.threadTs === threadTs && state.mode === "insert" &&
          document.activeElement === threadView?.composerEl,
      };
    }, { threadTs: NEW_THREAD_ROOT_TS, text: firstReplyText });
    record(
      "the first reply posts to the root, refreshes both views, and creates one non-nested thread",
      firstReplyPost?.body?.threadTs === NEW_THREAD_ROOT_TS &&
        firstReplyPost?.body?.replyBroadcast === false &&
        Boolean(firstReplyPost?.body?.commandId) &&
        Boolean(firstReplyThreadRefresh) && Boolean(firstReplyHistoryRefresh) &&
        firstReplyFinal.threadMessageCount === 2 &&
        firstReplyFinal.replyThreadTs === NEW_THREAD_ROOT_TS &&
        firstReplyFinal.replyOpenNextToReply &&
        typeof firstReplyFinal.replyTs === "string" &&
        firstReplyFinal.replyOpenHref ===
          `https://browser-probe.slack.com/archives/C1/p${firstReplyFinal.replyTs.replace(".", "")}?thread_ts=${NEW_THREAD_ROOT_TS}&cid=C1` &&
        firstReplyFinal.rootReplyCount === 1 &&
        firstReplyFinal.countLabel === "1 reply" &&
        Boolean(firstReplyFinal.rootLatestReplyTs) &&
        firstReplyFinal.discoveredSubscribed === true && firstReplyFinal.allContains &&
        firstReplyFinal.nestedReplyReusedView,
      JSON.stringify({
        post: firstReplyPost?.body,
        threadRefresh: firstReplyThreadRefresh?.search,
        historyRefresh: firstReplyHistoryRefresh?.search,
        final: firstReplyFinal,
      }),
    );

    await page.evaluate((threadTs) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File(["thread file"], "thread-file-only.txt", {
        type: "text/plain",
      }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
    }, NEW_THREAD_ROOT_TS);
    const threadUploadGate = mock.createUploadGate();
    const threadUploadFreshGate = mock.createFreshGate("C1");
    const threadUploadStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(threadUploadGate.seen, 5000, "thread file-only upload");
    const threadUploadCall = mock.requests.slice(threadUploadStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C1/files")
    );
    threadUploadGate.release();
    await withTimeout(threadUploadFreshGate.seen, 5000, "thread upload fresh refresh");
    threadUploadFreshGate.release();
    await page.waitForFunction(({ threadTs, filename }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      return !state.pendingConversationWrites.has("C1") && !view?.posting &&
        view?.messages.some((item) => item.files?.some((file) => file.name === filename));
    }, { timeout: 10000 }, {
      threadTs: NEW_THREAD_ROOT_TS,
      filename: "thread-file-only.txt",
    });
    const threadUploadRequests = mock.requests.slice(threadUploadStart);
    const threadUploadThreadRefresh = threadUploadRequests.find((request) =>
      request.method === "GET" &&
      request.pathname.endsWith(`/C1/threads/${NEW_THREAD_ROOT_TS}`) &&
      request.search.includes("fresh=1")
    );
    const threadUploadHistoryRefresh = threadUploadRequests.find((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history") &&
      request.search.includes("fresh=1")
    );
    record(
      "file-only thread upload uses the exact root timestamp and refreshes thread plus history",
      threadUploadCall?.body?.text === "" &&
        threadUploadCall.body.threadTs === NEW_THREAD_ROOT_TS &&
        threadUploadCall.body.file?.name === "thread-file-only.txt" &&
        Boolean(threadUploadThreadRefresh) && Boolean(threadUploadHistoryRefresh),
      JSON.stringify({
        upload: threadUploadCall?.body,
        threadRefresh: threadUploadThreadRefresh?.search,
        historyRefresh: threadUploadHistoryRefresh?.search,
      }),
    );

    const pastedThreadStage = await page.evaluate(({ png, threadTs }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      if (!view) return { viewMissing: true };
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "pasted-thread.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      view.composerEl.dispatchEvent(event);
      view.composerEl.focus();
      return {
        defaultPrevented: event.defaultPrevented,
        pendingName: view.pendingFile?.name,
        pendingType: view.pendingFile?.type,
        attachmentHidden: view.attachmentEl.hidden,
        focused: document.activeElement === view.composerEl,
      };
    }, { png: PREVIEW_PNG.toString("base64"), threadTs: NEW_THREAD_ROOT_TS });
    record(
      "a pasted image is staged in a thread composer",
      pastedThreadStage.defaultPrevented &&
        pastedThreadStage.pendingName === "pasted-thread.png" &&
        pastedThreadStage.pendingType === "image/png" &&
        !pastedThreadStage.attachmentHidden && pastedThreadStage.focused,
      JSON.stringify(pastedThreadStage),
    );
    await page.keyboard.type("Pasted thread image caption");
    const pastedThreadUploadGate = mock.createUploadGate();
    const pastedThreadFreshGate = mock.createFreshGate("C1");
    const pastedThreadUploadStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(pastedThreadUploadGate.seen, 5000, "pasted thread image upload");
    const pastedThreadUploadCall = mock.requests.slice(pastedThreadUploadStart).find((request) =>
      request.method === "POST" && request.pathname.endsWith("/C1/files")
    );
    pastedThreadUploadGate.release();
    await withTimeout(pastedThreadFreshGate.seen, 5000, "pasted thread image fresh refresh");
    pastedThreadFreshGate.release();
    await page.waitForFunction(({ threadTs, filename, caption }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      return !state.pendingConversationWrites.has("C1") && !view?.posting &&
        view?.messages.some((item) =>
          item.threadTs === threadTs && item.text === caption &&
          item.files?.some((file) => file.name === filename)
        );
    }, { timeout: 10000 }, {
      threadTs: NEW_THREAD_ROOT_TS,
      filename: "pasted-thread.png",
      caption: "Pasted thread image caption",
    });
    const pastedThreadUploadRequests = mock.requests.slice(pastedThreadUploadStart);
    const pastedThreadThreadRefresh = pastedThreadUploadRequests.find((request) =>
      request.method === "GET" &&
      request.pathname.endsWith(`/C1/threads/${NEW_THREAD_ROOT_TS}`) &&
      request.search.includes("fresh=1")
    );
    const pastedThreadHistoryRefresh = pastedThreadUploadRequests.find((request) =>
      request.method === "GET" && request.pathname.endsWith("/C1/history") &&
      request.search.includes("fresh=1")
    );
    const pastedThreadFileBytes = pastedThreadUploadCall?.body?.file?.body == null
      ? null
      : Buffer.from(pastedThreadUploadCall.body.file.body, "latin1");
    record(
      "pasted thread image upload preserves bytes, caption, root timestamp, and fresh thread/history reads",
      pastedThreadUploadCall?.body?.file?.field === "file" &&
        pastedThreadUploadCall.body.file.name === "pasted-thread.png" &&
        pastedThreadUploadCall.body.file.type === "image/png" &&
        pastedThreadFileBytes?.equals(PREVIEW_PNG) &&
        pastedThreadUploadCall.body.text === "Pasted thread image caption" &&
        pastedThreadUploadCall.body.threadTs === NEW_THREAD_ROOT_TS &&
        /^upload-/.test(pastedThreadUploadCall.body.commandId || "") &&
        Boolean(pastedThreadThreadRefresh) && Boolean(pastedThreadHistoryRefresh),
      JSON.stringify({
        upload: pastedThreadUploadCall?.body,
        threadRefresh: pastedThreadThreadRefresh?.search,
        historyRefresh: pastedThreadHistoryRefresh?.search,
      }),
    );

    // Thread file shares are the worst completeUploadExternal race: the write
    // succeeds and the caption is often already visible, but the first
    // conversations.replies read still omits the file id. The app must retry
    // that refresh itself instead of asking the user to click Retry refresh.
    const delayedThreadFilename = "delayed-thread.png";
    const delayedThreadCaption = "Thread image Slack exposes a moment later";
    await page.evaluate(({ png, threadTs, filename, caption }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], filename, { type: "image/png" }));
      view.fileInputEl.files = transfer.files;
      view.fileInputEl.dispatchEvent(new Event("change", { bubbles: true }));
      view.composerEl.value = caption;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, {
      png: PREVIEW_PNG.toString("base64"),
      threadTs: NEW_THREAD_ROOT_TS,
      filename: delayedThreadFilename,
      caption: delayedThreadCaption,
    });
    const delayedThreadUploadGate = mock.createUploadGate();
    const delayedThreadViewGate = mock.createFreshGate("C1");
    const delayedThreadHistoryGate = mock.createFreshGate("C1");
    const delayedThreadUploadStart = mock.requests.length;
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await withTimeout(delayedThreadUploadGate.seen, 5000, "delayed thread image upload");
    delayedThreadUploadGate.release();
    await withTimeout(delayedThreadViewGate.seen, 5000, "stale thread post-upload refresh");
    await withTimeout(delayedThreadHistoryGate.seen, 5000, "stale history post-upload refresh");
    const delayedThreadMessage = mock.takeThreadReplyByFileName(
      "C1",
      NEW_THREAD_ROOT_TS,
      delayedThreadFilename,
    );
    delayedThreadViewGate.release();
    delayedThreadHistoryGate.release();
    await page.waitForFunction(({ threadTs, filename }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      return view?.posting && state.pendingConversationWrites.has("C1") &&
        view.mutation?.kind === "pending" &&
        !view.messages.some((item) => item.files?.some((file) => file.name === filename));
    }, { timeout: 8000 }, {
      threadTs: NEW_THREAD_ROOT_TS,
      filename: delayedThreadFilename,
    });
    if (delayedThreadMessage) {
      mock.appendThreadReply("C1", NEW_THREAD_ROOT_TS, delayedThreadMessage);
    }
    await page.waitForFunction(({ threadTs, filename, caption }) => {
      const state = window.__slackMessages.state;
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C1" && candidate.ref.threadTs === threadTs
      );
      const message = view?.messages.find((item) =>
        item.files?.some((file) => file.name === filename)
      );
      return !view?.posting && !state.pendingConversationWrites.has("C1") &&
        message?.text === caption &&
        view.mutation?.kind === "success";
    }, { timeout: 8000 }, {
      threadTs: NEW_THREAD_ROOT_TS,
      filename: delayedThreadFilename,
      caption: delayedThreadCaption,
    });
    const delayedThreadUploads = mock.requests.slice(delayedThreadUploadStart).filter((request) =>
      request.method === "POST" && request.pathname.endsWith("/C1/files")
    );
    const delayedThreadRetryClicks = await page.evaluate(() =>
      Boolean(document.querySelector("#slackMessagesMaster .slack-message-mutation-action")) ||
        Boolean(document.querySelector("#slackMessagesPeers .slack-message-mutation-action"))
    );
    record(
      "a late thread image plus caption appears from the automatic verify refresh, never a Retry click",
      delayedThreadUploads.length === 1 &&
        delayedThreadUploads[0].body?.text === delayedThreadCaption &&
        delayedThreadUploads[0].body?.threadTs === NEW_THREAD_ROOT_TS &&
        delayedThreadMessage &&
        delayedThreadRetryClicks === false,
      JSON.stringify({
        uploads: delayedThreadUploads.length,
        restored: Boolean(delayedThreadMessage),
        retryVisible: delayedThreadRetryClicks,
      }),
    );

    const learnedActivityClosure = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const rowState = () => {
        const rows = [...document.querySelectorAll(
          '[data-message-list="all"] .slack-messages-nav-row',
        )];
        const index = rows.findIndex(
          (row) => row.dataset.refKey === JSON.stringify(["C2", null]),
        );
        return {
          index,
          trailing: rows[index]
            ?.querySelector(".slack-messages-destination-trailing")
            ?.textContent.trim() || null,
        };
      };
      const view = Object.values(state.viewsById).find((candidate) =>
        candidate.ref.conversationId === "C2" && !candidate.ref.threadTs
      );
      const before = {
        learned: state.conversationActivityById.get("C2") || null,
        ...rowState(),
      };
      view?.closeButtonEl.click();
      const after = {
        learned: state.conversationActivityById.get("C2") || null,
        stillOpen: Object.values(state.viewsById).some((candidate) =>
          candidate.ref.conversationId === "C2" && !candidate.ref.threadTs
        ),
        ...rowState(),
      };
      return { hadView: Boolean(view), before, after };
    });
    record(
      "learned conversation time and latest-first position survive closing its window",
      learnedActivityClosure.hadView && Boolean(learnedActivityClosure.before.learned) &&
        learnedActivityClosure.before.learned === learnedActivityClosure.after.learned &&
        learnedActivityClosure.after.stillOpen === false &&
        learnedActivityClosure.before.index === learnedActivityClosure.after.index &&
        learnedActivityClosure.before.trailing === learnedActivityClosure.after.trailing,
      JSON.stringify(learnedActivityClosure),
    );

    const socketActivityStart = mock.requests.length;
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("slack:activity-changed", {
        detail: { conversations: ["C1"] },
      }));
    });
    await sleep(600);
    const socketActivityRequests = mock.requests.slice(socketActivityStart);
    const socketConversationRefresh = socketActivityRequests.find((request) =>
      request.method === "GET" &&
      request.pathname === "/api/slack/messages/conversations" &&
      request.search.includes("fresh=1"),
    );
    const socketImmediateConversationRefreshes = socketActivityRequests.filter((request) =>
      request.method === "GET" &&
      request.pathname === "/api/slack/messages/conversations" &&
      request.search.includes("fresh=1")
    ).length;
    // Thread metadata no longer fan-outs upstream on this path: the backend
    // serves metadata-only recent-thread rows, and targeted activity should not
    // provoke a fresh broad metadata sweep while Messages is already open.
    const socketThreadRefresh = socketActivityRequests.find((request) =>
      request.method === "GET" &&
      request.pathname === "/api/slack/messages/threads",
    );
    await sleep(5200);
    const socketDelayedRequests = mock.requests.slice(socketActivityStart);
    const socketDelayedConversationRefreshes = socketDelayedRequests.filter((request) =>
      request.method === "GET" &&
      request.pathname === "/api/slack/messages/conversations" &&
      request.search.includes("fresh=1")
    ).length;
    record(
      "Socket activity defers broad metadata refresh until the freshness floor expires",
      !socketConversationRefresh &&
        socketImmediateConversationRefreshes === 0 &&
        socketDelayedConversationRefreshes === 1 &&
        (!socketThreadRefresh || !socketThreadRefresh.search.includes("fresh=1")),
      JSON.stringify({
        conversations: socketConversationRefresh?.search,
        threads: socketThreadRefresh?.search,
        immediate: socketImmediateConversationRefreshes,
        delayed: socketDelayedConversationRefreshes,
      }),
    );

    await page.evaluate(() => {
      const row = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].find((candidate) =>
        candidate.dataset.refKey === JSON.stringify(["C1", null])
      );
      row?.querySelector(".slack-messages-destination")?.click();
    });
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return view?.ref.conversationId === "C1" && !view.ref.threadTs &&
          view.hasLoaded && !view.loading && !view.openingRefreshPending;
      },
      { timeout: 10000 },
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const anchorLoaded = await page.evaluate((messageId) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        return [...view.timelineEl.querySelectorAll(".slack-message-row")]
          .some((row) => row.dataset.messageId === messageId);
      }, OLDER_REACTION_TARGET_ID);
      if (anchorLoaded) break;
      const previousPageCount = await page.evaluate(() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        view.timelineEl.querySelector(".slack-message-load-older")?.click();
        return view.loadedPageCount;
      });
      await page.waitForFunction(
        (pageCount) => {
          const state = window.__slackMessages.state;
          const view = state.viewsById[state.windows.masterId];
          return !view.loading && view.loadedPageCount > pageCount;
        },
        { timeout: 10000 },
        previousPageCount,
      );
    }
    const persistedResumeBeforeReload = await page.evaluate(async (messageId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      const row = [...timeline.querySelectorAll(".slack-message-row")]
        .find((candidate) => candidate.dataset.messageId === messageId);
      if (!row) return null;
      const desiredOffset = -21;
      const previousScrollBehavior = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      // Lazy preview decode can resize rows while this deep anchor is being
      // positioned. Reconcile over a few frames so pagehide captures the row
      // the probe actually selected instead of whichever row briefly crossed
      // the viewport during that layout shift.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const offset =
          row.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
        if (Math.abs(offset - desiredOffset) <= 1) break;
        timeline.scrollTop += offset - desiredOffset;
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      timeline.style.scrollBehavior = previousScrollBehavior;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        ref: view.ref,
        anchorTs: row.dataset.messageTs,
        anchorOffset:
          row.getBoundingClientRect().top - timeline.getBoundingClientRect().top,
        pageCount: view.loadedPageCount,
        pendingResume: view.pendingResume,
      };
    }, OLDER_REACTION_TARGET_ID);

    mock.restartSameIdentity();
    const restartResumeRequestStart = mock.requests.length;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    const persistedResumeAfterPagehide = await page.evaluate(() => {
      const serialized = localStorage.getItem("report-viewer-slack-messages-v1") || "";
      const preferences = JSON.parse(serialized || "{}");
      const stored = preferences.resumePositions?.find((position) =>
        JSON.stringify([
          position.ref?.conversationId,
          position.ref?.threadTs || null,
        ]) === JSON.stringify(["C1", null])
      ) || null;
      return {
        stored,
        lastViewedRef: preferences.lastViewedRef,
        identityKey: preferences.identityKey,
        version: preferences.version,
        storesMessageContent:
          serialized.includes("displayText") ||
          serialized.includes("Fresh snapshot after warm reopen") ||
          serialized.includes("Message 4 in C1"),
      };
    });
    record(
      "restart resume stores only a bounded identity-scoped message anchor",
      persistedResumeAfterPagehide.version === 2 &&
        persistedResumeAfterPagehide.identityKey === "TBROWSER:UBROWSER" &&
        persistedResumeAfterPagehide.stored?.anchorTs ===
          persistedResumeBeforeReload.anchorTs &&
        Math.abs(
          persistedResumeAfterPagehide.stored.anchorOffset -
            persistedResumeBeforeReload.anchorOffset,
        ) <= 1 &&
        persistedResumeAfterPagehide.stored.pageCount ===
          persistedResumeBeforeReload.pageCount &&
        /^\d{10}\.\d+$/.test(persistedResumeAfterPagehide.stored.tailTs || "") &&
        persistedResumeAfterPagehide.stored.atBottom === false &&
        persistedResumeAfterPagehide.lastViewedRef?.conversationId === "C1" &&
        persistedResumeAfterPagehide.storesMessageContent === false,
      JSON.stringify({
        before: persistedResumeBeforeReload,
        persisted: persistedResumeAfterPagehide,
      }),
    );
    await page.click("#slackServiceToggle");
    await page.waitForFunction(
      (anchorTs) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.masterId];
        return state?.open && view?.ref.conversationId === "C1" && !view.ref.threadTs &&
          view.hasLoaded && !view.loading && !view.openingRefreshPending &&
          view.pendingResume === null &&
          [...view.timelineEl.querySelectorAll(".slack-message-row")]
            .some((row) => row.dataset.messageTs === anchorTs);
      },
      { timeout: 15000 },
      persistedResumeBeforeReload.anchorTs,
    );
    const persistedResumeAfterReload = await page.evaluate((anchorTs) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      const row = [...timeline.querySelectorAll(".slack-message-row")]
        .find((candidate) => candidate.dataset.messageTs === anchorTs);
      return {
        ref: view.ref,
        anchorOffset:
          row.getBoundingClientRect().top - timeline.getBoundingClientRect().top,
        loadedPageCount: view.loadedPageCount,
        scrollTop: timeline.scrollTop,
      };
    }, persistedResumeBeforeReload.anchorTs);
    const restartResumeReads = mock.requests.slice(restartResumeRequestStart).filter(
      (request) => request.method === "GET" &&
        request.pathname.endsWith("/conversations/C1/history"),
    );
    record(
      "page restart reopens the last viewed destination at the persisted message position",
      persistedResumeAfterReload.ref.conversationId === "C1" &&
        !persistedResumeAfterReload.ref.threadTs &&
        Math.abs(
          persistedResumeAfterReload.anchorOffset -
            persistedResumeBeforeReload.anchorOffset,
        ) <= 2 &&
        persistedResumeAfterReload.loadedPageCount >= 2 &&
        restartResumeReads.length === 3 &&
        restartResumeReads[0].search.includes("cached=1") &&
        !restartResumeReads[0].search.includes("cursor=") &&
        restartResumeReads[1].search.includes("fresh=1") &&
        !restartResumeReads[1].search.includes("cursor=") &&
        restartResumeReads[2].search.includes("cursor=older-c1") &&
        restartResumeReads[2].search.includes("fresh=1"),
      JSON.stringify({
        before: persistedResumeBeforeReload,
        persisted: persistedResumeAfterPagehide,
        after: persistedResumeAfterReload,
        reads: restartResumeReads.map((request) => request.search),
      }),
    );

    const bottomResumeBeforeRestart = await page.evaluate(async () => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      const timeline = view.timelineEl;
      const previousScrollBehavior = timeline.style.scrollBehavior;
      timeline.style.scrollBehavior = "auto";
      timeline.scrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      timeline.style.scrollBehavior = previousScrollBehavior;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const timelineRect = timeline.getBoundingClientRect();
      const anchor = [...timeline.querySelectorAll(".slack-message-row")]
        .find((row) => row.getBoundingClientRect().bottom > timelineRect.top);
      return {
        anchorTs: anchor?.dataset.messageTs || null,
        anchorOffset: anchor
          ? anchor.getBoundingClientRect().top - timelineRect.top
          : null,
        tailTs: view.messages.at(-1)?.ts || null,
        distanceFromBottom:
          timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
      };
    });
    const arrivedWhileAway = message("C1", 5000, {
      text: "Arrived while the message viewer was restarting",
      displayText: "Arrived while the message viewer was restarting",
    });
    mock.histories.C1.push(arrivedWhileAway);
    mock.restartSameIdentity();
    const lastReadRestartRequestStart = mock.requests.length;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__slackMessages), { timeout: 15000 });
    const delayedRestartPreviewGate = mock.createPreviewGate(IMAGE_FILE_ID);
    const bottomResumeAfterPagehide = await page.evaluate(() => {
      const preferences = JSON.parse(
        localStorage.getItem("report-viewer-slack-messages-v1") || "{}",
      );
      return preferences.resumePositions?.find((position) =>
        position.ref?.conversationId === "C1" && !position.ref?.threadTs
      ) || null;
    });
    await page.click("#slackServiceToggle");
    await withTimeout(
      delayedRestartPreviewGate.seen,
      5000,
      "delayed restart preview decode",
    );
    await page.waitForFunction(
      ({ anchorTs, arrivedTs }) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.masterId];
        const timestamps = [...(view?.timelineEl?.querySelectorAll(
          ".slack-message-row",
        ) || [])].map((row) => row.dataset.messageTs);
        return state?.open && view?.ref.conversationId === "C1" &&
          view.hasLoaded && !view.loading && !view.openingRefreshPending &&
          view.pendingResume === null && timestamps.includes(anchorTs) &&
          timestamps.includes(arrivedTs);
      },
      { timeout: 15000 },
      {
        anchorTs: bottomResumeBeforeRestart.anchorTs,
        arrivedTs: arrivedWhileAway.ts,
      },
    );
    delayedRestartPreviewGate.release();
    await page.waitForFunction(
      (fileId) => {
        const image = document.querySelector(
          `[data-file-id="${fileId}"] .slack-message-file-preview img`,
        );
        return image?.naturalWidth === 2 &&
          image?.naturalHeight === 4 &&
          image?.width === 2 &&
          image?.height === 4;
      },
      { timeout: 8000 },
      IMAGE_FILE_ID,
    );
    const bottomResumeAfterRestart = await page.evaluate(
      async ({ anchorTs, arrivedTs }) => {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        );
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.masterId];
        const timeline = view.timelineEl;
        const rows = [...timeline.querySelectorAll(".slack-message-row")];
        const anchor = rows.find((row) => row.dataset.messageTs === anchorTs);
        const arrived = rows.find((row) => row.dataset.messageTs === arrivedTs);
        const timelineRect = timeline.getBoundingClientRect();
        return {
          anchorOffset: anchor.getBoundingClientRect().top - timelineRect.top,
          arrivedTop: arrived.getBoundingClientRect().top - timelineRect.top,
          distanceFromBottom:
            timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
          clientHeight: timeline.clientHeight,
          loadedPageCount: view.loadedPageCount,
        };
      },
      {
        anchorTs: bottomResumeBeforeRestart.anchorTs,
        arrivedTs: arrivedWhileAway.ts,
      },
    );
    const lastReadRestartReads = mock.requests.slice(lastReadRestartRequestStart).filter(
      (request) => request.method === "GET" &&
        request.pathname.endsWith("/conversations/C1/history"),
    );
    record(
      "new messages after a restart stay after the saved last-read viewport",
      bottomResumeBeforeRestart.distanceFromBottom <= 1 &&
        bottomResumeAfterPagehide?.atBottom === true &&
        bottomResumeAfterPagehide.tailTs === bottomResumeBeforeRestart.tailTs &&
        Math.abs(bottomResumeAfterRestart.anchorOffset - bottomResumeBeforeRestart.anchorOffset) <=
          2 &&
        bottomResumeAfterRestart.arrivedTop >=
          bottomResumeAfterRestart.clientHeight - 24 &&
        bottomResumeAfterRestart.distanceFromBottom > 24 &&
        bottomResumeAfterRestart.loadedPageCount === 1 &&
        lastReadRestartReads.length === 2 &&
        lastReadRestartReads[0].search.includes("cached=1") &&
        lastReadRestartReads[1].search.includes("fresh=1"),
      JSON.stringify({
        before: bottomResumeBeforeRestart,
        persisted: bottomResumeAfterPagehide,
        after: bottomResumeAfterRestart,
        reads: lastReadRestartReads.map((request) => request.search),
      }),
    );

    const pinnedOlderRef = {
      conversationId: "C1",
      threadTs: null,
      ts: OLDER_REACTION_TARGET_ID.split(":")[1],
    };
    await page.evaluate((ref) => {
      const state = window.__slackMessages.state;
      state.pinnedRefs.push(ref);
      window.__slackMessages.rerender();
    }, pinnedOlderRef);
    await page.waitForFunction(
      (ts) => Boolean(document.querySelector(
        `[data-message-list="pinned"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]']`,
      )),
      { timeout: 5000 },
      pinnedOlderRef.ts,
    );
    const exactTargetInitial = await page.evaluate((targetTs) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        viewId: view.id,
        windowCount: Object.keys(state.viewsById).length,
        loadedPageCount: view.loadedPageCount,
        nextCursor: view.nextCursor,
        targetLoaded: view.messages.some((message) => message.ts === targetTs),
      };
    }, pinnedOlderRef.ts);
    const pinnedTargetRequestStart = mock.requests.length;
    await page.evaluate((ts) => {
      document.querySelector(
        `[data-message-list="pinned"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]'] .slack-messages-destination`,
      )?.click();
    }, pinnedOlderRef.ts);
    await page.waitForFunction(
      ({ viewId, targetId }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[viewId];
        return view && !view.loading && view.pendingTargetTs === null &&
          view.selectedMessageId === targetId &&
          view.timelineEl.querySelector(
            `.slack-message-row[data-message-id="${targetId}"].is-selected[aria-current="true"]`,
          );
      },
      { timeout: 10000 },
      { viewId: exactTargetInitial.viewId, targetId: OLDER_REACTION_TARGET_ID },
    );
    const pinnedTargetFinal = await page.evaluate(({ viewId, targetId }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[viewId];
      return {
        sameMaster: state.windows.masterId === viewId,
        windowCount: Object.keys(state.viewsById).length,
        loadedPageCount: view?.loadedPageCount,
        nextCursor: view?.nextCursor,
        selectedMessageId: view?.selectedMessageId,
        selectedRows: view?.timelineEl.querySelectorAll(
          `.slack-message-row[data-message-id="${targetId}"].is-selected`,
        ).length,
      };
    }, { viewId: exactTargetInitial.viewId, targetId: OLDER_REACTION_TARGET_ID });
    const pinnedTargetReads = mock.requests.slice(pinnedTargetRequestStart).filter(
      (request) => request.method === "GET" &&
        request.pathname.endsWith("/conversations/C1/history"),
    );
    record(
      "an exact pinned target reuses its open destination and pages until selected",
      exactTargetInitial.loadedPageCount === 1 && exactTargetInitial.nextCursor === "older-c1" &&
        !exactTargetInitial.targetLoaded && pinnedTargetFinal.sameMaster &&
        pinnedTargetFinal.windowCount === exactTargetInitial.windowCount &&
        pinnedTargetFinal.loadedPageCount === 2 &&
        pinnedTargetFinal.nextCursor === "oldest-c1" &&
        pinnedTargetFinal.selectedMessageId === OLDER_REACTION_TARGET_ID &&
        pinnedTargetFinal.selectedRows === 1 && pinnedTargetReads.length === 1 &&
        pinnedTargetReads[0].search.includes("cursor=older-c1") &&
        pinnedTargetReads[0].search.includes("fresh=1"),
      JSON.stringify({
        before: exactTargetInitial,
        after: pinnedTargetFinal,
        reads: pinnedTargetReads.map((request) => request.search),
      }),
    );

    const wakeOldestRef = {
      conversationId: "C1",
      threadTs: null,
      ts: OLDEST_EXACT_TARGET_ID.split(":")[1],
    };
    const oldestWake = {
      id: "slack:wake-oldest-exact",
      title: "Oldest exact Wake target",
      ref: wakeOldestRef,
      state: "dropped",
    };
    mock.setWakes([oldestWake]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      (wakeId) => {
        const state = window.__slackMessages?.state;
        return state?.wakes.some((wake) => wake.id === wakeId) &&
          !document.querySelector("#slackMessagesView")?.classList.contains("is-verifying");
      },
      { timeout: 8000 },
      oldestWake.id,
    );
    const wakeTargetRequestStart = mock.requests.length;
    await page.evaluate((ts) => {
      document.querySelector(
        `[data-message-list="wake"] .slack-messages-nav-row[data-ref-key='["C1",null,"${ts}"]'] .slack-messages-destination`,
      )?.click();
    }, wakeOldestRef.ts);
    await page.waitForFunction(
      ({ viewId, targetId }) => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[viewId];
        return view && !view.loading && view.pendingTargetTs === null &&
          view.selectedMessageId === targetId &&
          view.timelineEl.querySelector(
            `.slack-message-row[data-message-id="${targetId}"].is-selected[aria-current="true"]`,
          );
      },
      { timeout: 10000 },
      { viewId: exactTargetInitial.viewId, targetId: OLDEST_EXACT_TARGET_ID },
    );
    const wakeTargetFinal = await page.evaluate(({ viewId, targetId }) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[viewId];
      return {
        sameMaster: state.windows.masterId === viewId,
        windowCount: Object.keys(state.viewsById).length,
        loadedPageCount: view?.loadedPageCount,
        nextCursor: view?.nextCursor,
        selectedMessageId: view?.selectedMessageId,
        selectedRows: view?.timelineEl.querySelectorAll(
          `.slack-message-row[data-message-id="${targetId}"].is-selected`,
        ).length,
      };
    }, { viewId: exactTargetInitial.viewId, targetId: OLDEST_EXACT_TARGET_ID });
    const wakeTargetReads = mock.requests.slice(wakeTargetRequestStart).filter(
      (request) => request.method === "GET" &&
        request.pathname.endsWith("/conversations/C1/history"),
    );
    record(
      "an exact Wake target continues paging the same open destination until selected",
      wakeTargetFinal.sameMaster &&
        wakeTargetFinal.windowCount === exactTargetInitial.windowCount &&
        wakeTargetFinal.loadedPageCount === 3 && wakeTargetFinal.nextCursor === null &&
        wakeTargetFinal.selectedMessageId === OLDEST_EXACT_TARGET_ID &&
        wakeTargetFinal.selectedRows === 1 && wakeTargetReads.length === 1 &&
        wakeTargetReads[0].search.includes("cursor=oldest-c1") &&
        wakeTargetReads[0].search.includes("fresh=1"),
      JSON.stringify({
        after: wakeTargetFinal,
        reads: wakeTargetReads.map((request) => request.search),
      }),
    );

    const pushOldNotification = {
      id: "CPUSH",
      type: "channel",
      label: "Channel message",
      title: "Realtime widget v1",
      summary: "Old widget snapshot",
      latestTs: "1710000298.000100",
      createdAt: new Date(1710000298 * 1000).toISOString(),
      ref: {
        conversationId: "CPUSH",
        threadTs: null,
        ts: "1710000298.000100",
      },
    };
    const pushNewNotification = {
      ...pushOldNotification,
      title: "Realtime widget v2",
      summary: "Targeted Socket snapshot",
      latestTs: "1710000299.000100",
      createdAt: new Date(1710000299 * 1000).toISOString(),
      ref: {
        ...pushOldNotification.ref,
        ts: "1710000299.000100",
      },
    };
    mock.setLegacyNotifications([pushOldNotification]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
    await page.waitForFunction(
      () => document.querySelector("#slackLatest")?.textContent === "Realtime widget v1",
      { timeout: 3000 },
    );

    mock.setLegacyNotificationCacheAvailable(false);
    const timeoutRecoveryStart = mock.requests.length;
    await page.evaluate(() => {
      const originalFetch = window.fetch.bind(window);
      let stalledBody = false;
      window.fetch = async (input, init) => {
        const url = String(typeof input === "string" ? input : input?.url || "");
        if (!stalledBody && /\/api\/slack\/notifications$/.test(url)) {
          stalledBody = true;
          return {
            ok: true,
            status: 200,
            json: () => new Promise(() => {}),
          };
        }
        return originalFetch(input, init);
      };
      window.__timedLegacyRefreshSettled = false;
      void import("/plugins/slack/client/legacy/widgets/slack.js")
        .then((widget) => widget.refreshSlackNotifications())
        .finally(() => { window.__timedLegacyRefreshSettled = true; });
    });
    await page.waitForFunction(
      () => window.__timedLegacyRefreshSettled === true,
      { timeout: 3000 },
    );
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const cachedRecoveryAttempts = mock.requests.slice(timeoutRecoveryStart).filter(
        (request) =>
          request.method === "GET" &&
          request.pathname === "/api/slack/notifications" &&
          request.search === "?cached=1",
      ).length;
      if (cachedRecoveryAttempts >= 1) break;
      await sleep(100);
    }
    mock.setLegacyNotificationCacheAvailable(true);
    mock.setLegacyNotificationCache([pushNewNotification]);
    await sleep(2000);
    const timeoutRecoveryRequests = mock.requests.slice(timeoutRecoveryStart).filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/notifications",
    );
    const timeoutRecoveryState = await page.evaluate(() => ({
      latest: document.querySelector("#slackLatest")?.textContent || null,
      count: document.querySelector("#slackCount")?.textContent || null,
      classes: [...(document.querySelector("#slackWidget")?.classList || [])],
    }));
    record(
      "a stalled ordinary widget read survives a 409 on its first scheduled cache retry and heals without a manual focus poll",
      timeoutRecoveryRequests.filter((request) => request.search === "").length === 0 &&
        timeoutRecoveryRequests.filter((request) => request.search === "?cached=1").length >= 2 &&
        timeoutRecoveryState.latest === "Realtime widget v2" &&
        timeoutRecoveryState.count === "1",
      JSON.stringify({ requests: timeoutRecoveryRequests, state: timeoutRecoveryState }),
    );
    mock.setLegacyNotifications([pushOldNotification]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
    await page.waitForFunction(
      () => document.querySelector("#slackLatest")?.textContent === "Realtime widget v1",
      { timeout: 3000 },
    );

    const legacyNotificationGate = mock.createLegacyNotificationGate();
    const pushRequestStart = mock.requests.length;
    await page.evaluate(() => {
      window.__ordinarySlackRefreshSettled = false;
      void import("/plugins/slack/client/legacy/widgets/slack.js")
        .then((widget) => widget.refreshSlackNotifications())
        .finally(() => { window.__ordinarySlackRefreshSettled = true; });
    });
    await withTimeout(
      legacyNotificationGate.seen,
      3000,
      "ordinary legacy Slack notification request",
    );
    mock.setLegacyNotifications([pushNewNotification]);
    const pushDispatched = await page.evaluate(() =>
      window.__emitSlackChanged?.({ conversations: ["CPUSH"] }) === true,
    );
    await page.waitForFunction(
      () =>
        document.querySelector("#slackLatest")?.textContent === "Realtime widget v2" &&
        document.querySelector("#slackWidget")?.classList.contains("has-notifs"),
      { timeout: 3000 },
    );
    const beforeLegacyRelease = await page.evaluate(() => ({
      title: document.querySelector("#slackLatest")?.textContent,
      count: document.querySelector("#slackCount")?.textContent,
      ordinarySettled: window.__ordinarySlackRefreshSettled,
    }));
    const pushRequests = mock.requests.slice(pushRequestStart).filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/notifications",
    );
    record(
      "a Slack push paints its cached widget snapshot ahead of an older ordinary refresh",
      pushDispatched &&
        beforeLegacyRelease.title === "Realtime widget v2" &&
        beforeLegacyRelease.count === "1" &&
        beforeLegacyRelease.ordinarySettled === false &&
        pushRequests.some((request) => request.search === "?cached=1"),
      JSON.stringify({ beforeLegacyRelease, pushRequests }),
    );

    legacyNotificationGate.release();
    await page.waitForFunction(
      () => window.__ordinarySlackRefreshSettled === true,
      { timeout: 3000 },
    );
    const afterLegacyRelease = await page.evaluate(() => ({
      title: document.querySelector("#slackLatest")?.textContent,
      count: document.querySelector("#slackCount")?.textContent,
    }));
    const postLegacyRequests = mock.requests.slice(pushRequestStart).filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/notifications",
    );
    record(
      "the late ordinary Slack response cannot roll back and does not enqueue a redundant follow-up sweep",
      afterLegacyRelease.title === "Realtime widget v2" &&
        afterLegacyRelease.count === "1" &&
        postLegacyRequests.filter((request) => request.search === "").length === 1,
      JSON.stringify({ afterLegacyRelease, postLegacyRequests }),
    );
    await sleep(100);

    mock.setLegacyNotificationSource([pushOldNotification]);
    mock.setLegacyNotificationCache([pushOldNotification]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
    await page.waitForFunction(
      () => document.querySelector("#slackLatest")?.textContent === "Realtime widget v1",
      { timeout: 3000 },
    );
    const overlapGate = mock.createLegacyNotificationGate({ snapshotAtRelease: true });
    const overlapRefreshStart = mock.requests.length;
    await page.evaluate(() => {
      window.__overlapSlackRefreshSettled = false;
      void import("/plugins/slack/client/legacy/widgets/slack.js")
        .then((widget) => widget.refreshSlackNotifications())
        .finally(() => { window.__overlapSlackRefreshSettled = true; });
    });
    await withTimeout(
      overlapGate.seen,
      3000,
      "overlapping ordinary legacy Slack notification request",
    );
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications({ cached: true });
    });
    mock.setLegacyNotificationSource([pushNewNotification]);
    mock.setLegacyNotificationCache([pushNewNotification]);
    overlapGate.release();
    await page.waitForFunction(
      () => window.__overlapSlackRefreshSettled === true,
      { timeout: 3000 },
    );
    await page.waitForFunction(
      () => document.querySelector("#slackLatest")?.textContent === "Realtime widget v2",
      { timeout: 3000 },
    );
    const overlapRefreshRequests = mock.requests.slice(overlapRefreshStart).filter(
      (request) =>
        request.method === "GET" &&
        request.pathname === "/api/slack/notifications",
    );
    const overlapRefreshState = await page.evaluate(() => ({
      latest: document.querySelector("#slackLatest")?.textContent || null,
      count: document.querySelector("#slackCount")?.textContent || null,
      settled: window.__overlapSlackRefreshSettled === true,
    }));
    record(
      "an overlapping cached widget snapshot cannot strand the fresh ordinary result",
      overlapRefreshRequests.filter((request) => request.search === "").length === 1 &&
        overlapRefreshRequests.filter((request) => request.search === "?cached=1").length >= 2 &&
        overlapRefreshState.latest === "Realtime widget v2" &&
        overlapRefreshState.count === "1" &&
        overlapRefreshState.settled,
      JSON.stringify({ requests: overlapRefreshRequests, state: overlapRefreshState }),
    );

    const relaxedLevelNotification = {
      id: "CLEVEL",
      name: "alpha",
      direct: false,
      type: "channel",
      label: "Channel message",
      title: "#alpha",
      summary: "Unread channel activity hidden by a stricter level.",
      latestTs: "1710000310.000100",
      createdAt: new Date(1710000310 * 1000).toISOString(),
      url: "https://browser-probe.slack.com/archives/CLEVEL",
      appUrl: "slack://channel?team=TBROWSER&id=CLEVEL",
      ref: {
        conversationId: "CLEVEL",
        threadTs: null,
        ts: "1710000310.000100",
      },
    };
    mock.setChannelNotifyLevel("CLEVEL", "alpha", "mentions");
    mock.setLegacyNotificationSource([relaxedLevelNotification]);
    mock.setLegacyNotificationCache([]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications({ cached: true });
    });
    await page.click("#slackUpdatesToggle");
    await page.waitForSelector(
      '#slackDropdown [data-level-set="all"][data-level-id="CLEVEL"]',
      { timeout: 3000 },
    );
    const relaxDiscoveryStart = mock.requests.length;
    await page.click('#slackDropdown [data-level-set="all"][data-level-id="CLEVEL"]');
    await page.waitForFunction(
      () =>
        document.querySelector('#slackDropdown .chip-notif[data-id="CLEVEL"]') &&
        document.querySelector("#slackCount")?.textContent === "1" &&
        !document.querySelector('#slackDropdown [data-level-set="all"][data-level-id="CLEVEL"]'),
      { timeout: 3000 },
    );
    const relaxDiscoveryRequests = mock.requests.slice(relaxDiscoveryStart).filter(
      (request) =>
        request.pathname === "/api/slack/notifications" ||
        request.pathname === "/api/slack/notifications/mode",
    );
    const relaxDiscoveryState = await page.evaluate(() => ({
      latest: document.querySelector("#slackLatest")?.textContent || null,
      count: document.querySelector("#slackCount")?.textContent || null,
      chipPresent: Boolean(
        document.querySelector('#slackDropdown [data-level-set="all"][data-level-id="CLEVEL"]'),
      ),
      cardPresent: Boolean(document.querySelector('#slackDropdown .chip-notif[data-id="CLEVEL"]')),
    }));
    record(
      "relaxing a stricter widget channel level back to all uses an ordinary read to discover unseen unread activity",
      relaxDiscoveryRequests.some(
        (request) =>
          request.pathname === "/api/slack/notifications/mode" &&
          request.method === "POST" &&
          request.body?.id === "CLEVEL" &&
          request.body?.level === "all",
      ) &&
        relaxDiscoveryRequests.some(
          (request) =>
            request.pathname === "/api/slack/notifications" &&
            request.method === "GET" &&
            request.search === "",
        ) &&
        relaxDiscoveryState.latest === "#alpha" &&
        relaxDiscoveryState.count === "1" &&
        !relaxDiscoveryState.chipPresent &&
        relaxDiscoveryState.cardPresent,
      JSON.stringify({ requests: relaxDiscoveryRequests, state: relaxDiscoveryState }),
    );
    await page.click("#slackToggle");

    const firstNotificationMessage = message("C5", 300);
    const firstNotification = {
      id: "C5",
      type: "channel",
      label: "Channel message",
      title: "#channel-05",
      summary: firstNotificationMessage.displayText,
      latestTs: NOTIFICATION_FIRST_TS,
      createdAt: firstNotificationMessage.createdAt,
      url: "https://browser-probe.slack.com/archives/C5",
      appUrl: "slack://channel?team=TBROWSER&id=C5",
      ref: {
        conversationId: "C5",
        threadTs: null,
        ts: NOTIFICATION_FIRST_TS,
      },
    };
    mock.setLegacyNotifications([firstNotification]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
      window.__slackExternalOpenCount = 0;
      window.open = () => {
        window.__slackExternalOpenCount += 1;
        return null;
      };
      // An app-first open (POST /api/slack/open) is an external open too;
      // answered here, so it never reaches the server.
      const fetchBeforeCount = window.fetch;
      window.fetch = (input, init) => {
        const raw = typeof input === "string" ? input : input?.url || "";
        const method = String(init?.method || input?.method || "GET").toUpperCase();
        if (method === "POST" && new URL(raw, window.location.href).pathname === "/api/slack/open") {
          window.__slackExternalOpenCount += 1;
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }));
        }
        return fetchBeforeCount(input, init);
      };
      window.__slackMessages.close();
    });
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesView")?.hidden === true,
      { timeout: 3000 },
    );
    // The populated global notification target remains accessible from Ask
    // Slack while the Messages child is closed.
    await page.click("#slackServiceToggle");
    await page.click("#slackSearchToggle");
    await page.waitForFunction(() => document.querySelector("#slackSearchView")?.hidden === false);
    const closedNotificationBaseline = await page.evaluate(() => ({
      windowCount: Object.keys(window.__slackMessages.state.viewsById).length,
      hasC5: Object.values(window.__slackMessages.state.viewsById)
        .some((view) => view.ref.conversationId === "C5" && !view.ref.threadTs),
    }));
    await page.click("#slackToggle");
    await page.waitForSelector('#slackDropdown .chip-notif[data-id="C5"]');
    await page.click('#slackDropdown .chip-notif[data-id="C5"]');
    await page.waitForFunction(
      (targetId) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.masterId];
        return state?.open && view?.ref.conversationId === "C5" &&
          !view.loading && view.pendingTargetTs === null &&
          view.selectedMessageId === targetId &&
          view.timelineEl.querySelector(
            `.slack-message-row[data-message-id="${targetId}"].is-selected`,
          );
      },
      { timeout: 10000 },
      `C5:${NOTIFICATION_FIRST_TS}`,
    );
    await sleep(850);
    const closedNotificationResult = await page.evaluate((targetId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        viewHidden: document.querySelector("#slackMessagesView")?.hidden,
        tabsHidden: document.querySelector("#tabs")?.hidden,
        dropdownHidden: document.querySelector("#slackDropdown")?.hidden,
        windowCount: Object.keys(state.viewsById).length,
        selectedMessageId: view?.selectedMessageId,
        externalOpenCount: window.__slackExternalOpenCount,
        slackIframeCount: document.querySelectorAll('iframe[src^="slack:"]').length,
        selectedRows: view?.timelineEl.querySelectorAll(
          `.slack-message-row[data-message-id="${targetId}"].is-selected`,
        ).length,
      };
    }, `C5:${NOTIFICATION_FIRST_TS}`);
    record(
      "clicking a Slack card opens Messages at its exact message without opening Slack externally",
      !closedNotificationBaseline.hasC5 &&
        closedNotificationResult.viewHidden === false &&
        closedNotificationResult.tabsHidden === true &&
        closedNotificationResult.dropdownHidden === true &&
        closedNotificationResult.windowCount === closedNotificationBaseline.windowCount + 1 &&
        closedNotificationResult.selectedMessageId === `C5:${NOTIFICATION_FIRST_TS}` &&
        closedNotificationResult.selectedRows === 1 &&
        closedNotificationResult.externalOpenCount === 0 &&
        closedNotificationResult.slackIframeCount === 0,
      JSON.stringify({ before: closedNotificationBaseline, after: closedNotificationResult }),
    );

    await page.evaluate(() => {
      window.__slackMessages.openMaster({ conversationId: "C2" });
    });
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const master = state.viewsById[state.windows.masterId];
        return master?.ref.conversationId === "C2" && master.hasLoaded && !master.loading;
      },
      { timeout: 10000 },
    );
    const manualFocusNotification = await page.evaluate(async (notificationTs) => {
      const { showNotification } = await import("/js/notifications/toasts.js");
      const state = window.__slackMessages.state;
      const c5 = Object.values(state.viewsById)
        .find((view) => view.ref.conversationId === "C5" && !view.ref.threadTs);
      if (!c5) return { error: "C5 view missing" };

      showNotification({
        title: "C5 target",
        body: "Retire this toast when C5 becomes active.",
        notificationId: "slack:C5",
        notificationTs,
      });
      showNotification({
        title: "Unrelated target",
        body: "Keep this toast while C5 becomes active.",
        notificationId: "slack:C4",
      });
      c5.element.scrollIntoView({ block: "nearest" });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const c5Rect = c5.element.getBoundingClientRect();
      c5.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return { c5Id: c5.id, c5Rect: c5Rect.toJSON() };
    }, NOTIFICATION_FIRST_TS);
    await page.waitForFunction(() => !document.querySelector(
      '.toast[data-notification-id="slack:C5"]',
    ), { timeout: 1500 }).catch(() => {});
    const manualFocusNotificationResult = await page.evaluate(() => ({
      activeId: window.__slackMessages.state.windows.activeId,
      targetPresent: Boolean(document.querySelector(
        '.toast[data-notification-id="slack:C5"]',
      )),
      unrelatedPresent: Boolean(document.querySelector(
        '.toast[data-notification-id="slack:C4"]',
      )),
      readState: (() => {
        const state = window.__slackMessages.state;
        const view = state.viewsById[state.windows.activeId];
        return {
          authoritative: view?.readAckAuthoritative,
          pendingTarget: view?.pendingTargetTs,
          projected: view?.lastReadProjectedTs,
          focused: document.hasFocus(),
          dismissing: document.querySelector('.toast[data-notification-id="slack:C5"]')
            ?.classList.contains("dismissing"),
        };
      })(),
    }));
    record(
      "manually focusing an open Slack message window retires only its notification",
      !manualFocusNotification.error &&
        manualFocusNotificationResult.activeId === manualFocusNotification.c5Id &&
        !manualFocusNotificationResult.targetPresent &&
        manualFocusNotificationResult.unrelatedPresent,
      JSON.stringify({ before: manualFocusNotification, after: manualFocusNotificationResult }),
    );
    await page.evaluate(() => {
      document.querySelector(
        '.toast[data-notification-id="slack:C4"]',
      )?.remove();
      const state = window.__slackMessages.state;
      const c2 = Object.values(state.viewsById)
        .find((view) => view.ref.conversationId === "C2" && !view.ref.threadTs);
      c2?.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await sleep(250);
    const secondNotificationMessage = message("C5", 301);
    mock.appendHistoryMessage("C5", secondNotificationMessage);
    mock.setLegacyNotifications([{
      ...firstNotification,
      summary: secondNotificationMessage.displayText,
      latestTs: NOTIFICATION_SECOND_TS,
      createdAt: secondNotificationMessage.createdAt,
      ref: {
        conversationId: "C5",
        threadTs: null,
        ts: NOTIFICATION_SECOND_TS,
      },
    }]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
    const openNotificationBaseline = await page.evaluate((targetTs) => {
      const state = window.__slackMessages.state;
      const c5 = Object.values(state.viewsById)
        .find((view) => view.ref.conversationId === "C5" && !view.ref.threadTs);
      return {
        c5Id: c5?.id,
        masterId: state.windows.masterId,
        peerIds: [...state.windows.orderedPeerIds],
        windowCount: Object.keys(state.viewsById).length,
        hasNewTarget: c5?.messages.some(
          (item) => item.ts === targetTs,
        ),
      };
    }, NOTIFICATION_SECOND_TS);
    await page.click("#slackToggle");
    await page.waitForSelector('#slackDropdown .chip-notif[data-id="C5"]');
    await page.click('#slackDropdown .chip-notif[data-id="C5"]');
    await page.waitForFunction(
      ({ viewId, targetId }) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[viewId];
        return state?.open && state.windows.activeId === viewId &&
          !view?.loading && view?.pendingTargetTs === null &&
          view?.selectedMessageId === targetId;
      },
      { timeout: 10000 },
      {
        viewId: openNotificationBaseline.c5Id,
        targetId: `C5:${NOTIFICATION_SECOND_TS}`,
      },
    );
    const openNotificationResult = await page.evaluate((viewId) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[viewId];
      return {
        activeId: state.windows.activeId,
        masterId: state.windows.masterId,
        peerIds: [...state.windows.orderedPeerIds],
        windowCount: Object.keys(state.viewsById).length,
        selectedMessageId: view?.selectedMessageId,
        externalOpenCount: window.__slackExternalOpenCount,
      };
    }, openNotificationBaseline.c5Id);
    record(
      "a newer Slack card refreshes and focuses an open peer without duplicating or reordering it",
      !openNotificationBaseline.hasNewTarget &&
        openNotificationResult.activeId === openNotificationBaseline.c5Id &&
        openNotificationResult.masterId === openNotificationBaseline.masterId &&
        JSON.stringify(openNotificationResult.peerIds) ===
          JSON.stringify(openNotificationBaseline.peerIds) &&
        openNotificationResult.windowCount === openNotificationBaseline.windowCount &&
        openNotificationResult.selectedMessageId === `C5:${NOTIFICATION_SECOND_TS}` &&
        openNotificationResult.externalOpenCount === 0,
      JSON.stringify({ before: openNotificationBaseline, after: openNotificationResult }),
    );

    const coldSlackTarget = `#open=${encodeURIComponent(
      `slack:${JSON.stringify(firstNotification.ref)}`,
    )}`;
    await page.goto(`${baseUrl}/${coldSlackTarget}`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await page.waitForFunction(
      (targetId) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.activeId];
        return state?.open && location.hash === "" &&
          view?.ref.conversationId === "C5" && view.selectedMessageId === targetId;
      },
      { timeout: 10000 },
      `C5:${NOTIFICATION_FIRST_TS}`,
    );
    const nativeNotificationRoute = await page.evaluate(() => ({
      hash: location.hash,
      messagesOpen: window.__slackMessages.state.open,
      activeConversationId: window.__slackMessages.state.viewsById[
        window.__slackMessages.state.windows.activeId
      ]?.ref.conversationId,
    }));
    record(
      "a Slack OS-notification hash on a loaded page routes into Messages and is consumed",
      nativeNotificationRoute.hash === "" && nativeNotificationRoute.messagesOpen &&
        nativeNotificationRoute.activeConversationId === "C5",
      JSON.stringify(nativeNotificationRoute),
    );

    const missingNotificationTs = "1710000001.000100";
    const liveWalkMessage = message("C7", 400);
    mock.appendHistoryMessage("C7", liveWalkMessage);
    const missingNotification = {
      id: "C6",
      type: "channel",
      label: "Channel message",
      title: "#channel-06",
      summary: "Deleted target",
      latestTs: missingNotificationTs,
      createdAt: new Date(1710000001 * 1000).toISOString(),
      ref: {
        conversationId: "C6",
        threadTs: null,
        ts: missingNotificationTs,
      },
    };
    const nextLiveNotification = {
      id: "C7",
      type: "channel",
      label: "Channel message",
      title: "#channel-07",
      summary: liveWalkMessage.displayText,
      latestTs: liveWalkMessage.ts,
      createdAt: liveWalkMessage.createdAt,
      ref: {
        conversationId: "C7",
        threadTs: null,
        ts: liveWalkMessage.ts,
      },
    };
    mock.setLegacyNotifications([nextLiveNotification, missingNotification]);
    const walkReady = await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
      await widget.refreshSlackNotifications();
      const state = window.__slackMessages.state;
      state.mode = "normal";
      document.activeElement?.blur?.();
      state.viewsById[state.windows.activeId]?.element?.focus({ preventScroll: true });
      return {
        count: document.querySelector("#slackCount")?.textContent,
        classes: [...(document.querySelector("#slackWidget")?.classList || [])],
      };
    });
    if (walkReady.count !== "2") {
      record(
        "u retires a deleted Slack target so the next press opens the following card",
        false,
        JSON.stringify({ ready: walkReady }),
      );
    } else try {
    const firstWalkOpened = await page.evaluate(async () => {
      const { openOldestSlackNotification } = await import("/plugins/slack/client/legacy/widgets/slack.js");
      return openOldestSlackNotification();
    });
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.activeId];
        return document.querySelector("#slackCount")?.textContent === "1" &&
          view?.ref.conversationId === "C6" &&
          !view.loading &&
          view.pendingTargetTs === null;
      },
      { timeout: 10000 },
    );
    const missingTargetWalk = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      return {
        count: document.querySelector("#slackCount")?.textContent,
        conversationId: view?.ref.conversationId,
        pendingTargetTs: view?.pendingTargetTs,
        selectedMessageId: view?.selectedMessageId,
        cardIds: [...document.querySelectorAll("#slackDropdown .chip-notif")]
          .map((el) => el.dataset.id),
      };
    });
    const secondWalkOpened = await page.evaluate(async () => {
      const state = window.__slackMessages.state;
      state.mode = "normal";
      document.activeElement?.blur?.();
      state.viewsById[state.windows.activeId]?.element?.focus({ preventScroll: true });
      const { openOldestSlackNotification } = await import("/plugins/slack/client/legacy/widgets/slack.js");
      return openOldestSlackNotification();
    });
    await page.waitForFunction(
      (targetId) => {
        const state = window.__slackMessages?.state;
        const view = state?.viewsById?.[state?.windows?.activeId];
        const widget = document.querySelector("#slackWidget");
        return widget?.classList.contains("is-empty") &&
          view?.ref.conversationId === "C7" &&
          view?.selectedMessageId === targetId &&
          view?.pendingTargetTs === null;
      },
      { timeout: 10000 },
      liveWalkMessage.id,
    );
    const resilientWalk = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.activeId];
      return {
        empty: document.querySelector("#slackWidget")?.classList.contains("is-empty"),
        conversationId: view?.ref.conversationId,
        selectedMessageId: view?.selectedMessageId,
      };
    });
    record(
      "u retires a deleted Slack target so the next press opens the following card",
      firstWalkOpened === true &&
        secondWalkOpened === true &&
        missingTargetWalk.count === "1" &&
        missingTargetWalk.conversationId === "C6" &&
        missingTargetWalk.pendingTargetTs === null &&
        !missingTargetWalk.cardIds.includes("C6") &&
        resilientWalk.empty &&
        resilientWalk.conversationId === "C7" &&
        resilientWalk.selectedMessageId === liveWalkMessage.id,
      JSON.stringify({
        ready: walkReady,
        firstWalkOpened,
        missing: missingTargetWalk,
        secondWalkOpened,
        next: resilientWalk,
      }),
    );
    } catch (error) {
      record(
        "u retires a deleted Slack target so the next press opens the following card",
        false,
        error.message,
      );
    }

    // --- per-channel notification level -------------------------------------
    // Muting is a NOTIFICATION setting that also hides the channel and its
    // threads from All, so it has to be reachable again afterwards — otherwise a
    // mute is a one-way trip. Every level change goes through the server; the
    // page only projects it.
    const levelBaseline = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )];
      const c1 = rows.find((row) => JSON.parse(row.dataset.refKey || "null")?.[0] === "C1");
      const isThreadRow = (row) => Boolean(JSON.parse(row.dataset.refKey || "null")?.[1]);
      return {
        rowCount: rows.length,
        // Every row fills that column so the wake/pin columns stay aligned: a
        // channel gets the level control, a THREAD gets the Follow toggle, and any
        // other row gets an inert slot.
        slotCount: rows.filter((row) =>
          row.querySelector(
            ".slack-messages-row-level, .slack-messages-row-level-slot, .slack-messages-row-follow",
          ),
        ).length,
        c1HasControl: Boolean(c1?.querySelector(".slack-messages-row-level")),
        // A channel's own row never gets a Follow toggle (follow is thread-only).
        c1HasFollow: Boolean(c1?.querySelector(".slack-messages-row-follow")),
        threadHasControl: rows.some(
          (row) => isThreadRow(row) && row.querySelector(".slack-messages-row-level"),
        ),
        // A thread row gets the Follow toggle in that column instead of a level.
        threadHasFollow: rows.some(
          (row) => isThreadRow(row) && row.querySelector(".slack-messages-row-follow"),
        ),
        mutedToggle: Boolean(document.querySelector(".slack-messages-muted-toggle")),
        listScrollHeight: document.querySelector('[data-message-list="all"]').scrollHeight,
      };
    });
    record(
      "every nav row fills the level column: channels get the level control, threads get Follow",
      levelBaseline.slotCount === levelBaseline.rowCount &&
        levelBaseline.c1HasControl && !levelBaseline.c1HasFollow &&
        !levelBaseline.threadHasControl && levelBaseline.threadHasFollow &&
        !levelBaseline.mutedToggle,
      JSON.stringify(levelBaseline),
    );

    const levelWritesBefore = mock.requests.filter(
      (request) => request.pathname === "/api/slack/notifications/mode",
    ).length;
    await clickRepainted(
      page,
      '[data-message-list="all"] .slack-messages-row-level[data-conversation-id="C1"]',
    );
    await page.waitForFunction(
      () => {
        const menu = document.querySelector("#slackLevelMenu");
        return menu && !menu.hidden && menu.querySelectorAll(".slack-level-option").length === 4;
      },
      { timeout: 3000 },
    );
    const levelMenu = await page.evaluate(() => {
      const menu = document.querySelector("#slackLevelMenu");
      const rect = menu.getBoundingClientRect();
      const list = document.querySelector('[data-message-list="all"]');
      const listRect = list.getBoundingClientRect();
      return {
        // A portal on <body>: the navigation list clips both axes, so an in-list
        // popover would be cut off or add a horizontal scrollbar.
        parentIsBody: menu.parentElement === document.body,
        listScrollsHorizontally: list.scrollWidth > list.clientWidth,
        insideViewport:
          rect.left >= 0 && rect.top >= 0 &&
          rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
        insideList: list.contains(menu),
        listScrollHeight: list.scrollHeight,
        menuHeight: rect.height,
        listBottom: listRect.bottom,
        levels: [...menu.querySelectorAll(".slack-level-option")].map((option) => option.dataset.level),
        checked: [...menu.querySelectorAll('.slack-level-option[aria-checked="true"]')].map(
          (option) => option.dataset.level,
        ),
        focusedLevel: document.activeElement?.dataset?.level || null,
        anchorExpanded: document
          .querySelector('.slack-messages-row-level[data-conversation-id="C1"]')
          ?.getAttribute("aria-expanded"),
      };
    });
    record(
      "the level menu is a viewport-bound portal offering all four levels with the current one checked",
      levelMenu.parentIsBody && levelMenu.insideViewport &&
        // Not inside the list, which clips on both axes: an in-list popover
        // would be cut off, and would grow the list's own scrollable area.
        !levelMenu.insideList && !levelMenu.listScrollsHorizontally &&
        levelMenu.listScrollHeight === levelBaseline.listScrollHeight &&
        levelMenu.menuHeight > 0 &&
        JSON.stringify(levelMenu.levels) ===
          JSON.stringify(["all", "mentions-broadcasts", "mentions", "muted"]) &&
        JSON.stringify(levelMenu.checked) === JSON.stringify(["all"]) &&
        levelMenu.focusedLevel === "all" && levelMenu.anchorExpanded === "true",
      JSON.stringify(levelMenu),
    );

    // The destructive option is pointer-only: Enter/Space on its focused native
    // button must not synthesize a mute write. A real pointer click still works.
    await page.keyboard.press("ArrowUp"); // all -> wraps to muted
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
    const keyboardMuteAttempt = await page.evaluate(() => ({
      menuOpen: document.querySelector("#slackLevelMenu")?.hidden === false,
      level: window.__slackMessages.state.channelLevels.get("C1")?.level || "all",
    }));
    const keyboardMuteWrites = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .slice(levelWritesBefore);
    record(
      "Enter and Space cannot activate the destructive Muted menu option",
      keyboardMuteAttempt.menuOpen && keyboardMuteAttempt.level === "all" &&
        keyboardMuteWrites.length === 0,
      JSON.stringify({ state: keyboardMuteAttempt, writes: keyboardMuteWrites.map((w) => w.body) }),
    );
    await page.click('#slackLevelMenu .slack-level-option[data-level="muted"]');
    await page.waitForFunction(
      () =>
        document.querySelector("#slackLevelMenu")?.hidden === true &&
        window.__slackMessages.state.channelLevels.get("C1")?.level === "muted",
      { timeout: 3000 },
    );
    const readMuteState = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )];
      const refs = rows.map((row) => JSON.parse(row.dataset.refKey || "null"));
      const toggle = document.querySelector(".slack-messages-muted-toggle");
      const c1 = rows.find((row) => JSON.parse(row.dataset.refKey || "null")?.[0] === "C1");
      return {
        rowCount: rows.length,
        hasC1: refs.some((ref) => ref?.[0] === "C1" && ref?.[1] === null),
        hasC1Thread: refs.some((ref) => ref?.[0] === "C1" && ref?.[1]),
        c1Muted: c1?.classList.contains("is-muted") === true,
        selected: window.__slackMessages.state.navigation.selectedRefByBox.all?.conversationId
          || null,
        toggleText: toggle?.textContent || null,
        togglePressed: toggle?.getAttribute("aria-pressed") || null,
      };
    });
    const afterMute = await readMuteState();
    const levelWrite = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .at(-1);
    const hiddenByMute = levelBaseline.rowCount - afterMute.rowCount;
    record(
      "muting from the row hides its threads and persists through the server, keeping the row under the cursor",
      mock.requests.filter((r) => r.pathname === "/api/slack/notifications/mode").length ===
        levelWritesBefore + 1 &&
        levelWrite?.method === "POST" && levelWrite?.body?.id === "C1" &&
        levelWrite?.body?.level === "muted" &&
        // Its threads go immediately...
        !afterMute.hasC1Thread && hiddenByMute >= 1 &&
        // ...but the row the cursor is on stays, dimmed, so the mouse control can
        // undo the change without first revealing it through another surface.
        afterMute.hasC1 && afterMute.c1Muted && afterMute.selected === "C1" &&
        // The count offered for un-hiding matches exactly what was hidden.
        afterMute.toggleText === `${hiddenByMute} muted` &&
        afterMute.togglePressed === "false",
      JSON.stringify({ afterMute, hiddenByMute, write: levelWrite }),
    );

    // Moving off the row lets the mute take full effect.
    await page.evaluate(() => {
      window.__slackMessages.state.focusGroup = "navigation";
      window.__slackMessages.state.navigation.activeBox = "all";
      document.querySelector(".slack-messages-navigation")?.focus({ preventScroll: true });
    });
    await page.keyboard.press("j");
    const afterLeaving = await readMuteState();
    record(
      "the muted channel's own row disappears once the cursor moves off it",
      !afterLeaving.hasC1 && !afterLeaving.hasC1Thread &&
        afterLeaving.rowCount === afterMute.rowCount - 1 &&
        afterLeaving.toggleText === `${levelBaseline.rowCount - afterLeaving.rowCount} muted`,
      JSON.stringify({ afterMute, afterLeaving }),
    );

    await page.evaluate(() => {
      document.querySelector(".slack-messages-muted-toggle")?.click();
    });
    const revealed = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )];
      const refs = rows.map((row) => JSON.parse(row.dataset.refKey || "null"));
      const c1 = rows.find((row) => JSON.parse(row.dataset.refKey || "null")?.[0] === "C1");
      return {
        rowCount: rows.length,
        hasC1: refs.some((ref) => ref?.[0] === "C1" && ref?.[1] === null),
        c1Muted: c1?.classList.contains("is-muted") === true,
        controlMuted: Boolean(c1?.querySelector(".slack-messages-row-level.is-muted")),
        togglePressed: document
          .querySelector(".slack-messages-muted-toggle")
          ?.getAttribute("aria-pressed"),
      };
    });
    record(
      "the muted count reveals the hidden rows, still marked muted, so the level can be changed back",
      revealed.rowCount === levelBaseline.rowCount && revealed.hasC1 &&
        revealed.c1Muted && revealed.controlMuted && revealed.togglePressed === "true",
      JSON.stringify(revealed),
    );

    // Restore the channel through the revealed row's mouse level control, using
    // the same portal as the mute action.
    await page.evaluate(() => {
      window.__slackMessages.state.focusGroup = "navigation";
      window.__slackMessages.state.navigation.activeBox = "all";
      window.__slackMessages.state.navigation.selectedRefByBox.all = {
        conversationId: "C1",
        threadTs: null,
        ts: null,
      };
      document.querySelector(".slack-messages-navigation")?.focus({ preventScroll: true });
    });
    await clickRepainted(
      page,
      '[data-message-list="all"] .slack-messages-row-level[data-conversation-id="C1"]',
    );
    await page.waitForFunction(
      () => {
        const menu = document.querySelector("#slackLevelMenu");
        return menu && !menu.hidden;
      },
      { timeout: 3000 },
    );
    await page.click('#slackLevelMenu .slack-level-option[data-level="all"]');
    await page.waitForFunction(
      () => window.__slackMessages.state.channelLevels.get("C1") === undefined,
      { timeout: 3000 },
    );
    await page.evaluate(() => {
      const toggle = document.querySelector(".slack-messages-muted-toggle");
      if (toggle?.getAttribute("aria-pressed") === "true") toggle.click();
    });
    const afterUnmute = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )];
      const refs = rows.map((row) => JSON.parse(row.dataset.refKey || "null"));
      return {
        rowCount: rows.length,
        hasC1: refs.some((ref) => ref?.[0] === "C1" && ref?.[1] === null),
        hasC1Thread: refs.some((ref) => ref?.[0] === "C1" && ref?.[1]),
        mutedToggle: Boolean(document.querySelector(".slack-messages-muted-toggle")),
        lastWriteLevel: null,
      };
    });
    const unmuteWrite = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .at(-1);
    record(
      "the mouse level control restores a muted channel and its rows return",
      unmuteWrite?.body?.id === "C1" && unmuteWrite?.body?.level === "all" &&
        afterUnmute.hasC1 && afterUnmute.hasC1Thread &&
        afterUnmute.rowCount === levelBaseline.rowCount && !afterUnmute.mutedToggle,
      JSON.stringify({ afterUnmute, write: unmuteWrite }),
    );

    // --- cross-surface level projection --------------------------------------
    // The Messages nav and the top-bar widget share ONE per-channel level
    // projection (slack-channel-levels.js) — a change on one surface reaches the
    // other through that shared module, with no event bus. These assert the
    // OUTCOME on the RECEIVING surface (its DOM, and that it needed no read of its
    // own to learn the level), never the mechanism that carried it.
    const crossSurfaceTs = "1710000400.000100";
    const crossSurfaceCard = {
      id: "C1",
      name: "alpha",
      direct: false,
      type: "channel",
      label: "Channel message",
      title: "#alpha",
      summary: "Unread #alpha activity for the cross-surface level test.",
      level: "all", // a card only carries its level control when a level is set
      latestTs: crossSurfaceTs,
      createdAt: new Date(1710000400 * 1000).toISOString(),
      url: "https://browser-probe.slack.com/archives/C1",
      appUrl: "slack://channel?team=TBROWSER&id=C1",
      ref: { conversationId: "C1", threadTs: null, ts: crossSurfaceTs },
    };
    // A DM keeps the widget dropdown populated (and therefore open) after C1's
    // card is silenced by the mute — DMs carry no level control, so it never
    // interferes with the C1 assertions.
    const crossSurfaceKeepAlive = {
      id: "DKEEP",
      name: "",
      direct: true,
      type: "dm",
      label: "Direct message",
      title: "Keep-alive DM",
      summary: "Keeps the widget dropdown populated across the mute.",
      latestTs: "1710000401.000100",
      createdAt: new Date(1710000401 * 1000).toISOString(),
      url: "https://browser-probe.slack.com/archives/DKEEP",
      appUrl: "slack://channel?team=TBROWSER&id=DKEEP",
      ref: { conversationId: "DKEEP", threadTs: null, ts: "1710000401.000100" },
    };
    mock.setLegacyNotifications([crossSurfaceCard, crossSurfaceKeepAlive]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });
    // Take C1 out from under the Messages cursor so a mute can fully hide it.
    await page.evaluate(() => {
      window.__slackMessages.state.navigation.selectedRefByBox.all = null;
    });
    await page.click("#slackToggle");
    await page.waitForSelector('#slackDropdown [data-level-menu="card:C1"]', { timeout: 3000 });
    const widgetMuteModeWritesBefore = mock.requests.filter(
      (request) => request.pathname === "/api/slack/notifications/mode",
    ).length;
    await page.click('#slackDropdown [data-level-menu="card:C1"]');
    await page.waitForFunction(
      () => {
        const menu = document.querySelector("#slackLevelMenu");
        return menu && !menu.hidden && menu.querySelectorAll(".slack-level-option").length === 4;
      },
      { timeout: 3000 },
    );
    mock.setChannelNotifyLevel("C1", "alpha", "muted"); // server truth follows the widget write
    await page.click('#slackLevelMenu .slack-level-option[data-level="muted"]');
    let widgetToMessages = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      widgetToMessages = await page.evaluate(() => {
        const rows = [...document.querySelectorAll(
          '[data-message-list="all"] .slack-messages-nav-row',
        )];
        const c1 = rows.find((row) => {
          const ref = JSON.parse(row.dataset.refKey || "null");
          return ref?.[0] === "C1" && ref?.[1] === null;
        });
        return {
          messagesLevel: window.__slackMessages.state.channelLevels.get("C1")?.level || "all",
          c1Absent: !c1,
          c1Muted: c1 ? c1.classList.contains("is-muted") : false,
        };
      });
      if (widgetToMessages.messagesLevel === "muted" &&
        (widgetToMessages.c1Absent || widgetToMessages.c1Muted)) break;
      await sleep(50);
    }
    const widgetMuteModeWrites = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .slice(widgetMuteModeWritesBefore);
    record(
      "a channel level chosen in the top-bar widget reaches the Messages nav with one policy write",
      widgetToMessages.messagesLevel === "muted" &&
        (widgetToMessages.c1Absent || widgetToMessages.c1Muted) &&
        // Exactly the widget's own write — the Messages surface mirrored it via the
        // shared projection instead of issuing a second policy write of its own.
        widgetMuteModeWrites.length === 1 &&
        widgetMuteModeWrites[0].method === "POST" &&
        widgetMuteModeWrites[0].body?.id === "C1" &&
        widgetMuteModeWrites[0].body?.level === "muted",
      JSON.stringify({ widgetToMessages, writes: widgetMuteModeWrites.map((w) => w.body) }),
    );
    // The card→menu→mute flow auto-closes the widget dropdown, so its demoted
    // chip is present in the DOM but has no layout box (unclickable). These
    // helpers (re)open/close the dropdown deterministically around each chip
    // click and each cross-surface mute.
    const widgetDropdownOpen = () =>
      page.evaluate(() => {
        const dd = document.querySelector("#slackDropdown");
        return Boolean(dd && !dd.hidden);
      });
    const openWidgetDropdown = async () => {
      if (!(await widgetDropdownOpen())) await page.click("#slackToggle");
      await page.waitForSelector("#slackDropdown:not([hidden])", { timeout: 3000 });
    };
    const closeWidgetDropdown = async () => {
      if (await widgetDropdownOpen()) await page.click("#slackToggle");
      await page.waitForFunction(
        () => {
          const dd = document.querySelector("#slackDropdown");
          return !dd || dd.hidden;
        },
        { timeout: 3000 },
      );
    };
    // The demoted chip's ✕ sits at the bottom of a tall dropdown (DKEEP card +
    // connection actions + muted section); its clickable point can fall below the
    // fold, and puppeteer's geometry is further confused by the UI-scale zoom and
    // the dropdown's own scroll. Click it in-page so the real delegated widget
    // handler fires without the flaky coordinate math.
    const relaxC1Chip = () =>
      page.$eval(
        '#slackDropdown [data-level-set="all"][data-level-id="C1"]',
        (el) => el.click(),
      );

    // Relax C1 back to all through the widget's own demoted chip (which also
    // re-syncs the Messages projection the other way).
    await openWidgetDropdown();
    await page.waitForSelector(
      '#slackDropdown [data-level-set="all"][data-level-id="C1"]',
      { visible: true, timeout: 3000 },
    );
    mock.setChannelNotifyLevel("C1", "alpha", "all");
    await relaxC1Chip();
    await page.waitForFunction(
      () => window.__slackMessages.state.channelLevels.get("C1") === undefined,
      { timeout: 3000 },
    );

    // The reverse direction: a level chosen in the Messages nav reaches the
    // widget in-process, demoting the card to a chip with exactly ONE policy
    // write (the Messages surface's own — the widget must not re-POST what it is
    // merely mirroring).
    await page.waitForSelector('#slackDropdown .chip-notif[data-id="C1"]', { timeout: 3000 });
    // Close the widget dropdown so it can't intercept (or swallow via the global
    // outside-click closer) the Messages-nav level click; the demotion is still
    // observed through the dropdown's rebuilt DOM below.
    await closeWidgetDropdown();
    const messagesMuteModeWritesBefore = mock.requests.filter(
      (request) => request.pathname === "/api/slack/notifications/mode",
    ).length;
    await page.waitForSelector(
      '[data-message-list="all"] .slack-messages-row-level[data-conversation-id="C1"]',
      { visible: true, timeout: 3000 },
    );
    await clickRepainted(
      page,
      '[data-message-list="all"] .slack-messages-row-level[data-conversation-id="C1"]',
    );
    await page.waitForFunction(
      () => {
        const menu = document.querySelector("#slackLevelMenu");
        return menu && !menu.hidden && menu.querySelectorAll(".slack-level-option").length === 4;
      },
      { timeout: 3000 },
    );
    mock.setChannelNotifyLevel("C1", "alpha", "muted");
    // The real server retracts a muted channel from the notifications read; the
    // mock does not gate by level, so each test reflects that retraction in its
    // own fixture (as the CLEVEL case above does). Without this, the widget's
    // post-mute refresh re-adds C1 as a card and it never demotes to a chip.
    mock.setLegacyNotifications([crossSurfaceKeepAlive]);
    await page.click('#slackLevelMenu .slack-level-option[data-level="muted"]');
    // The widget rebuilds its dropdown DOM only while it is open (renderSlackWidget
    // → renderSlackDropdown is gated on slackDropdownOpen). Re-open it so the
    // cross-surface demotion is reflected in the DOM the assertion inspects.
    await openWidgetDropdown();
    let messagesToWidget = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      messagesToWidget = await page.evaluate(() => ({
        messagesLevel: window.__slackMessages.state.channelLevels.get("C1")?.level || "all",
        chipPresent: Boolean(
          document.querySelector('#slackDropdown [data-level-set="all"][data-level-id="C1"]'),
        ),
        cardPresent: Boolean(document.querySelector('#slackDropdown .chip-notif[data-id="C1"]')),
      }));
      if (messagesToWidget.messagesLevel === "muted" &&
        messagesToWidget.chipPresent && !messagesToWidget.cardPresent) break;
      await sleep(50);
    }
    const messagesMuteModeWrites = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .slice(messagesMuteModeWritesBefore);
    record(
      "a channel muted in the Messages nav demotes it to a chip in the top-bar widget with one policy write",
      messagesToWidget.messagesLevel === "muted" &&
        messagesToWidget.chipPresent && !messagesToWidget.cardPresent &&
        messagesMuteModeWrites.length === 1 &&
        messagesMuteModeWrites[0].method === "POST" &&
        messagesMuteModeWrites[0].body?.id === "C1" &&
        messagesMuteModeWrites[0].body?.level === "muted",
      JSON.stringify({ messagesToWidget, writes: messagesMuteModeWrites.map((w) => w.body) }),
    );
    // Restore both surfaces to their pre-test state: C1 back to all, widget
    // dropdown closed, notifications cleared, level projection empty (the
    // keyboard-shortcut checks below assert channelLevels.size === 0).
    mock.setChannelNotifyLevel("C1", "alpha", "all");
    // Relaxing back to all re-admits C1 to the server read, so restore the card.
    mock.setLegacyNotifications([crossSurfaceCard, crossSurfaceKeepAlive]);
    await openWidgetDropdown();
    await page.waitForSelector(
      '#slackDropdown [data-level-set="all"][data-level-id="C1"]',
      { visible: true, timeout: 3000 },
    );
    await relaxC1Chip();
    await page.waitForFunction(
      () => window.__slackMessages.state.channelLevels.get("C1") === undefined,
      { timeout: 3000 },
    );
    await closeWidgetDropdown();
    mock.setLegacyNotifications([]);
    await page.evaluate(async () => {
      const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
      await widget.refreshSlackNotifications();
    });

    // `m` opens Messages globally, so it must retain that meaning while the page
    // is open. Bare/shifted/legacy forms all close the page and must never write
    // notification policy — even with a thread selected, which the retired mute
    // shortcut projected onto its parent channel.
    const keyboardWritesBefore = mock.requests.filter(
      (request) => request.pathname === "/api/slack/notifications/mode",
    ).length;
    const selectThreadForShortcut = () => page.evaluate(() => {
      window.__slackMessages.state.focusGroup = "navigation";
      window.__slackMessages.state.navigation.activeBox = "all";
      window.__slackMessages.state.navigation.selectedRefByBox.all = {
        conversationId: "C1",
        threadTs: "1710000022.000100",
        ts: null,
      };
      document.querySelector(".slack-messages-navigation")?.focus({ preventScroll: true });
    });
    const shortcutResults = [];
    const exerciseMessagesShortcut = async (name, press) => {
      await selectThreadForShortcut();
      await press();
      await page.waitForFunction(
        () => window.__slackMessages.state.open === false,
        { timeout: 3000 },
      );
      const closed = await page.evaluate(() => ({
        open: window.__slackMessages.state.open,
        levelCount: window.__slackMessages.state.channelLevels.size,
        viewHidden: document.querySelector("#slackMessagesView")?.hidden,
      }));
      await page.keyboard.press("m");
      await page.waitForFunction(
        () => window.__slackMessages.state.open === true,
        { timeout: 3000 },
      );
      shortcutResults.push({ name, closed });
    };
    await exerciseMessagesShortcut("m", () => page.keyboard.press("m"));
    await exerciseMessagesShortcut("Shift+M", async () => {
      await page.keyboard.down("Shift");
      await page.keyboard.press("m");
      await page.keyboard.up("Shift");
    });
    await exerciseMessagesShortcut(",m", async () => {
      await page.keyboard.press(",");
      await page.keyboard.press("m");
    });
    const keyboardWrites = mock.requests
      .filter((request) => request.pathname === "/api/slack/notifications/mode")
      .slice(keyboardWritesBefore);
    const afterKeyboardReopen = await page.evaluate(() => ({
      open: window.__slackMessages.state.open,
      levelCount: window.__slackMessages.state.channelLevels.size,
      viewHidden: document.querySelector("#slackMessagesView")?.hidden,
    }));
    record(
      "m, Shift+M, and legacy ,m toggle Messages without muting a selected thread's channel",
      keyboardWrites.length === 0 &&
        shortcutResults.length === 3 &&
        shortcutResults.every(({ closed }) =>
          !closed.open && closed.viewHidden && closed.levelCount === 0) &&
        afterKeyboardReopen.open && !afterKeyboardReopen.viewHidden &&
        afterKeyboardReopen.levelCount === 0,
      JSON.stringify({ writes: keyboardWrites.map((w) => w.body), shortcutResults,
        afterKeyboardReopen }),
    );

    // Muting declutters the list; it must not make a channel unfindable. Search is
    // a jump index, so it spans muted destinations.
    // Persist the mute in server truth first, then pull it into the page's shared
    // level projection the same way the widget's poll does — a real read of the
    // level map (channelLevels.reload), not a client-only mutation, so the
    // assertion reflects production.
    mock.setChannelNotifyLevel("C1", "alpha", "muted");
    await page.evaluate(async () => {
      window.__slackMessages.state.showMutedDestinations = false;
      await window.__slackMessages.channelLevels.reload();
      // A render racing the async load can re-select C1 (the most active channel)
      // while it is briefly still unmuted; the "selected row survives its own mute"
      // rule (slack-messages-nav.js) would then keep it on screen. Clear the
      // selection AFTER the load settles and repaint, matching a user who is not
      // sitting on that row.
      window.__slackMessages.state.navigation.selectedRefByBox.all = null;
      window.__slackMessages.rerender();
    });
    await page.keyboard.press("/");
    await page.waitForFunction(
      () => !document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );
    await page.keyboard.type("alpha");
    await page.waitForFunction(
      () => window.__slackMessages.state.searchResults.length > 0,
      { timeout: 3000 },
    );
    const mutedSearch = await page.evaluate(() => ({
      hasMutedChannel: window.__slackMessages.state.searchResults.some(
        (result) => result.ref.conversationId === "C1" && result.ref.threadTs === null,
      ),
      hiddenFromList: ![...document.querySelectorAll(
        '[data-message-list="all"] .slack-messages-nav-row',
      )].some((row) => JSON.parse(row.dataset.refKey || "null")?.[0] === "C1"),
    }));
    record(
      "a muted channel stays findable by name in search even though it is hidden from the list",
      mutedSearch.hasMutedChannel && mutedSearch.hiddenFromList,
      JSON.stringify(mutedSearch),
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector("#slackMessagesSearchOverlay")?.hidden,
      { timeout: 3000 },
    );
    // Restore the default so the rest of the probe sees an unmuted fixture — in
    // both server truth (mock) and the page's shared level projection (reload).
    mock.setChannelNotifyLevel("C1", "alpha", "all");
    await page.evaluate(async () => {
      window.__slackMessages.state.showMutedDestinations = false;
      await window.__slackMessages.channelLevels.reload();
    });

    await page.waitForFunction(
      () => window.__slackMessages?.state?.directory?.customEmojis?.length > 0,
      { timeout: 5000 },
    );
    const pickerTargetId = `C5:${NOTIFICATION_FIRST_TS}`;
    await page.evaluate((messageId) => {
      window.__slackMessages.state.focusGroup = "navigation";
      document.querySelector(".slack-messages-navigation")?.focus({ preventScroll: true });
      const row = document.querySelector(
        `.slack-message-row[data-message-id="${messageId}"]`,
      );
      row?.querySelector(".slack-message-reaction-add")?.click();
    }, pickerTargetId);
    await page.waitForFunction(
      () => {
        const picker = document.querySelector(".slack-message-reaction-picker");
        return picker && !picker.hidden &&
          picker.querySelector('[data-emoji-name="eyes"]');
      },
      { timeout: 5000 },
    );
    const visualPicker = await page.evaluate(() => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      const rect = picker.getBoundingClientRect();
      const target = document.querySelector(
        '.slack-message-row[data-message-id="C5:1710000300.000100"] ' +
          ".slack-message-reaction-add",
      );
      return {
        role: picker.getAttribute("role"),
        label: picker.getAttribute("aria-label"),
        searchFocused: document.activeElement ===
          picker.querySelector('input[type="search"]'),
        focusGroup: window.__slackMessages.state.focusGroup,
        standardGlyph: picker.querySelector('[data-emoji-name="eyes"]')?.textContent,
        selectedReactionDisabled:
          picker.querySelector('[data-emoji-name="+1"]')?.disabled === true &&
          picker.querySelector('[data-emoji-name="+1"]')?.classList.contains("is-selected"),
        hasCustomCategory: Boolean(picker.querySelector('[data-category="custom"]')),
        oldTextFormPresent: Boolean(document.querySelector(".slack-message-reaction-form")),
        targetExpanded: target?.getAttribute("aria-expanded"),
        insideViewport:
          rect.left >= 0 && rect.top >= 0 &&
          rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      };
    });
    record(
      "the + reaction control opens a focused viewport-bound visual emoji picker",
      visualPicker.role === "dialog" &&
        visualPicker.label === "Choose a reaction" &&
        visualPicker.searchFocused &&
        visualPicker.focusGroup === "windows" &&
        visualPicker.standardGlyph === "👀" &&
        visualPicker.selectedReactionDisabled &&
        visualPicker.hasCustomCategory &&
        !visualPicker.oldTextFormPresent &&
        visualPicker.targetExpanded === "true" &&
        visualPicker.insideViewport,
      JSON.stringify(visualPicker),
    );

    await page.click(".slack-message-reaction-picker-status");
    await page.waitForFunction(() => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      return picker && !picker.hidden && picker.contains(document.activeElement);
    });
    const pickerInteriorClick = await page.evaluate(() => ({
      open: !document.querySelector(".slack-message-reaction-picker")?.hidden,
      focusInside: document.querySelector(".slack-message-reaction-picker")
        ?.contains(document.activeElement),
      activeTag: document.activeElement?.tagName,
    }));
    record(
      "clicking non-focusable picker space keeps the dialog open with keyboard ownership",
      pickerInteriorClick.open && pickerInteriorClick.focusInside,
      JSON.stringify(pickerInteriorClick),
    );

    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    const pickerBackwardTab = await page.evaluate(() => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      return {
        stayedInside: picker.contains(document.activeElement),
        name: document.activeElement?.dataset?.emojiName,
      };
    });
    await page.keyboard.press("Tab");
    const pickerForwardTab = await page.evaluate(() => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      return {
        stayedInside: picker.contains(document.activeElement),
        searchFocused:
          document.activeElement === picker.querySelector('input[type="search"]'),
      };
    });
    record(
      "Tab and Shift+Tab cycle inside the reaction-picker dialog",
      pickerBackwardTab.stayedInside &&
        Boolean(pickerBackwardTab.name) &&
        pickerForwardTab.stayedInside &&
        pickerForwardTab.searchFocused,
      JSON.stringify({ backward: pickerBackwardTab, forward: pickerForwardTab }),
    );

    await page.type(
      '.slack-message-reaction-picker input[type="search"]',
      "melting_face",
    );
    await page.waitForFunction(() =>
      document.querySelector(
        '.slack-message-reaction-picker [data-emoji-name="melting_face"]',
      )?.textContent === "🫠"
    );
    const fullStandardCatalog = await page.evaluate(() => ({
      glyph: document.querySelector(
        '.slack-message-reaction-picker [data-emoji-name="melting_face"]',
      )?.textContent,
      status: document.querySelector(".slack-message-reaction-picker-status")?.textContent,
    }));
    record(
      "the visual picker lazily loads the full local standard emoji catalog",
      fullStandardCatalog.glyph === "🫠" &&
        !fullStandardCatalog.status.includes("unavailable"),
      JSON.stringify(fullStandardCatalog),
    );

    await page.evaluate(() => {
      const input = document.querySelector(
        '.slack-message-reaction-picker input[type="search"]',
      );
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.click('.slack-message-reaction-picker [data-category="custom"]');
    const customCategoryStart = await page.evaluate(() => ({
      selected:
        document.querySelector(
          '.slack-message-reaction-picker [data-category="custom"]',
        )?.getAttribute("aria-selected"),
      names: [...document.querySelectorAll(
        ".slack-message-reaction-picker-grid [data-emoji-name]",
      )].map((option) => option.dataset.emojiName),
      focusedName: document.activeElement?.dataset?.emojiName,
    }));
    await page.keyboard.press("ArrowRight");
    const customCategoryEnd = await page.evaluate(() => ({
      focusedName: document.activeElement?.dataset?.emojiName,
      focusedImage: Boolean(document.activeElement?.querySelector("img")),
    }));
    record(
      "category selection filters the visual grid and arrow keys move its roving focus",
      customCategoryStart.selected === "true" &&
        customCategoryStart.names.length === 2 &&
        customCategoryStart.names.every(
          (name) => name === "party_parrot" || name === "parrot_alias",
        ) &&
        Boolean(customCategoryStart.focusedName) &&
        customCategoryEnd.focusedName !== customCategoryStart.focusedName &&
        customCategoryEnd.focusedImage,
      JSON.stringify({ before: customCategoryStart, after: customCategoryEnd }),
    );

    await page.click('.slack-message-reaction-picker [data-category="flags"]');
    await page.keyboard.press("End");
    const deepCategoryScroll = await page.evaluate(() => {
      const grid = document.querySelector(".slack-message-reaction-picker-grid");
      const active = document.activeElement;
      const gridRect = grid.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      return {
        scrollTop: grid.scrollTop,
        activeName: active.dataset?.emojiName,
        activeVisible:
          activeRect.top >= gridRect.top - 1 &&
          activeRect.bottom <= gridRect.bottom + 1,
      };
    });
    await page.click('.slack-message-reaction-picker [data-category="people"]');
    const resetCategoryScroll = await page.evaluate(() => {
      const grid = document.querySelector(".slack-message-reaction-picker-grid");
      return {
        scrollTop: grid.scrollTop,
        activeName: document.activeElement?.dataset?.emojiName,
      };
    });
    record(
      "deep keyboard navigation stays visible and a new category resets the result viewport",
      deepCategoryScroll.scrollTop > 0 &&
        Boolean(deepCategoryScroll.activeName) &&
        deepCategoryScroll.activeVisible &&
        resetCategoryScroll.scrollTop === 0 &&
        Boolean(resetCategoryScroll.activeName),
      JSON.stringify({ deep: deepCategoryScroll, reset: resetCategoryScroll }),
    );

    await page.click('.slack-message-reaction-picker input[type="search"]');
    await page.type(
      '.slack-message-reaction-picker input[type="search"]',
      "thumbsup",
    );
    const selectedAlias = await page.evaluate(() => {
      const canonical = document.querySelector(
        '.slack-message-reaction-picker [data-emoji-name="+1"]',
      );
      return {
        exactFallback: Boolean(
          document.querySelector(".slack-message-reaction-picker-exact"),
        ),
        canonicalDisabled: canonical?.disabled,
        canonicalSelected: canonical?.classList.contains("is-selected"),
      };
    });
    record(
      "a standard alias resolves to the already-added canonical reaction",
      !selectedAlias.exactFallback &&
        selectedAlias.canonicalDisabled &&
        selectedAlias.canonicalSelected,
      JSON.stringify(selectedAlias),
    );

    await page.evaluate(() => {
      const input = document.querySelector(
        '.slack-message-reaction-picker input[type="search"]',
      );
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.type(
      '.slack-message-reaction-picker input[type="search"]',
      "party",
    );
    await page.waitForSelector(".slack-message-reaction-picker-exact");
    const exactShortcodeFallback = await page.evaluate(() => {
      const option = document.querySelector(".slack-message-reaction-picker-exact");
      return {
        name: option?.dataset.emojiName,
        text: option?.textContent,
        fuzzyOptions: document.querySelectorAll(
          ".slack-message-reaction-picker-option",
        ).length,
        firstResult: document.querySelector(
          ".slack-message-reaction-picker-grid button:not(:disabled)",
        ) === option,
      };
    });
    record(
      "an unavailable custom name keeps an exact fallback alongside fuzzy visual matches",
      exactShortcodeFallback.name === "party" &&
        exactShortcodeFallback.text === "Use :party:" &&
        exactShortcodeFallback.fuzzyOptions > 0 &&
        exactShortcodeFallback.firstResult,
      JSON.stringify(exactShortcodeFallback),
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const exactFallbackNavigation = await page.evaluate(() => ({
      name: document.activeElement?.dataset?.emojiName,
      isVisualOption:
        document.activeElement?.classList.contains("slack-message-reaction-picker-option"),
    }));
    record(
      "keyboard focus can move from an exact shortcode fallback into fuzzy visual matches",
      Boolean(exactFallbackNavigation.name) && exactFallbackNavigation.isVisualOption,
      JSON.stringify(exactFallbackNavigation),
    );
    await page.evaluate(() => {
      const input = document.querySelector(
        '.slack-message-reaction-picker input[type="search"]',
      );
      input.focus();
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.type('.slack-message-reaction-picker input[type="search"]', "party_parrot");
    await page.waitForSelector(
      '.slack-message-reaction-picker [data-emoji-name="party_parrot"] img',
    );
    const customPickerEmoji = await page.evaluate(() => {
      const option = document.querySelector(
        '.slack-message-reaction-picker [data-emoji-name="party_parrot"]',
      );
      return {
        label: option?.getAttribute("aria-label"),
        source: option?.querySelector("img")?.src,
        visibleOptions: document.querySelectorAll(
          ".slack-message-reaction-picker-grid .slack-message-reaction-picker-option",
        ).length,
      };
    });
    record(
      "picker search exposes safe workspace custom emoji as selectable images",
      customPickerEmoji.label === ":party_parrot:" &&
        customPickerEmoji.source === "https://emoji.test/party-parrot.gif" &&
        customPickerEmoji.visibleOptions >= 1,
      JSON.stringify(customPickerEmoji),
    );

    const pickerDirectoryGate = mock.createMetadataGate("directory");
    const pickerDirectoryRefresh = page.evaluate(() =>
      window.__slackMessages.refreshDirectory()
    );
    await withTimeout(pickerDirectoryGate.seen, 5000, "picker directory refresh");
    const pickerBeforeReanchor = await page.evaluate((messageId) => {
      const target = document.querySelector(
        `.slack-message-row[data-message-id="${messageId}"] ` +
          ".slack-message-reaction-add",
      );
      window.__slackPickerOldTarget = target;
      return {
        query: document.querySelector(
          '.slack-message-reaction-picker input[type="search"]',
        )?.value,
        searchFocused: document.activeElement === document.querySelector(
          '.slack-message-reaction-picker input[type="search"]',
        ),
        expanded: target?.getAttribute("aria-expanded"),
      };
    }, pickerTargetId);
    pickerDirectoryGate.release();
    await pickerDirectoryRefresh;
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    const pickerAfterReanchor = await page.evaluate((messageId) => {
      const picker = document.querySelector(".slack-message-reaction-picker");
      const input = picker?.querySelector('input[type="search"]');
      const target = document.querySelector(
        `.slack-message-row[data-message-id="${messageId}"] ` +
          ".slack-message-reaction-add",
      );
      const rect = picker?.getBoundingClientRect();
      return {
        oldTargetDisconnected: window.__slackPickerOldTarget?.isConnected === false,
        replacementTarget: target !== window.__slackPickerOldTarget,
        open: Boolean(picker && !picker.hidden),
        query: input?.value,
        searchFocused: document.activeElement === input,
        expanded: target?.getAttribute("aria-expanded"),
        controls: target?.getAttribute("aria-controls"),
        pickerId: picker?.id,
        insideViewport: Boolean(
          rect && rect.left >= 0 && rect.top >= 0 &&
          rect.right <= window.innerWidth && rect.bottom <= window.innerHeight
        ),
      };
    }, pickerTargetId);
    record(
      "a background timeline repaint re-anchors the open picker without losing its query or focus",
      pickerBeforeReanchor.query === "party_parrot" && pickerBeforeReanchor.searchFocused &&
        pickerBeforeReanchor.expanded === "true" &&
        pickerAfterReanchor.oldTargetDisconnected && pickerAfterReanchor.replacementTarget &&
        pickerAfterReanchor.open && pickerAfterReanchor.query === "party_parrot" &&
        pickerAfterReanchor.searchFocused && pickerAfterReanchor.expanded === "true" &&
        pickerAfterReanchor.controls === pickerAfterReanchor.pickerId &&
        pickerAfterReanchor.insideViewport,
      JSON.stringify({ before: pickerBeforeReanchor, after: pickerAfterReanchor }),
    );
    await page.keyboard.press("Escape");
    const pickerEscape = await page.evaluate((messageId) => {
      const target = document.querySelector(
        `.slack-message-row[data-message-id="${messageId}"] ` +
          ".slack-message-reaction-add",
      );
      return {
        hidden: document.querySelector(".slack-message-reaction-picker")?.hidden,
        focusRestored: document.activeElement === target,
        expanded: target?.getAttribute("aria-expanded"),
      };
    }, pickerTargetId);
    record(
      "Escape closes the emoji picker and restores focus to the + control",
      pickerEscape.hidden && pickerEscape.focusRestored && pickerEscape.expanded === "false",
      JSON.stringify(pickerEscape),
    );

    const pickerReactionStart = mock.requests.length;
    await page.evaluate((messageId) => {
      document.querySelector(
        `.slack-message-row[data-message-id="${messageId}"] ` +
          ".slack-message-reaction-add",
      )?.click();
    }, pickerTargetId);
    await page.type('.slack-message-reaction-picker input[type="search"]', "party_parrot");
    await page.click(
      '.slack-message-reaction-picker [data-emoji-name="party_parrot"]',
    );
    await page.waitForFunction(
      (messageId) => {
        const state = window.__slackMessages?.state;
        const view = Object.values(state?.viewsById || {}).find(
          (candidate) => candidate.ref.conversationId === "C5" && !candidate.ref.threadTs,
        );
        const message = view?.messages.find((candidate) => candidate.id === messageId);
        return !state?.pendingConversationWrites?.has("C5") &&
          message?.reactions?.some((reaction) => reaction.mine);
      },
      { timeout: 10000 },
      pickerTargetId,
    );
    const pickerReactionCall = mock.requests.slice(pickerReactionStart).find(
      (request) =>
        request.method === "POST" &&
        request.pathname === "/api/slack/messages/reaction",
    );
    const pickerAfterSelection = await page.evaluate(() => ({
      hidden: document.querySelector(".slack-message-reaction-picker")?.hidden,
      pending: window.__slackMessages.state.pendingConversationWrites.has("C5"),
      windowFocused: document.activeElement?.classList.contains("slack-message-window"),
    }));
    record(
      "selecting a visual custom emoji sends its shortcode through the authoritative reaction path",
      pickerReactionCall?.body?.conversationId === "C5" &&
        pickerReactionCall.body.ts === NOTIFICATION_FIRST_TS &&
        pickerReactionCall.body.name === "party_parrot" &&
        pickerReactionCall.body.action === "add" &&
        Boolean(pickerReactionCall.body.commandId) &&
        pickerAfterSelection.hidden &&
        !pickerAfterSelection.pending &&
        pickerAfterSelection.windowFocused,
      JSON.stringify({ request: pickerReactionCall?.body, after: pickerAfterSelection }),
    );

    // Closing the final message window is a real layout choice. Keep that
    // empty pool across the global Messages toggle even when the pointer is
    // still resting on a destination in the navigation column.
    for (;;) {
      const windowCount = await page.evaluate(() =>
        Object.keys(window.__slackMessages.state.viewsById).length
      );
      if (windowCount === 0) break;
      await page.click(".slack-message-window .window-close");
      await page.waitForFunction(
        (previousCount) =>
          Object.keys(window.__slackMessages.state.viewsById).length < previousCount,
        { timeout: 3000 },
        windowCount,
      );
    }
    const hoveredDestination =
      '[data-message-list="all"] .slack-messages-nav-row[data-ref-key=\'["C2",null]\'] ' +
      ".slack-messages-destination";
    await page.hover(hoveredDestination);
    const emptyBeforeToggle = await page.evaluate((selector) => ({
      windowCount: Object.keys(window.__slackMessages.state.viewsById).length,
      masterId: window.__slackMessages.state.windows.masterId,
      retainEmpty: window.__slackMessages.state.windows.retainEmpty,
      hovered: document.querySelector(selector)?.matches(":hover") || false,
    }), hoveredDestination);
    await page.keyboard.press("m");
    await page.waitForFunction(
      () => window.__slackMessages.state.open === false,
      { timeout: 3000 },
    );
    await page.keyboard.press("m");
    await page.waitForFunction(
      () => {
        const view = document.querySelector("#slackMessagesView");
        return window.__slackMessages.state.open &&
          !view.classList.contains("is-verifying") && !view.inert;
      },
      { timeout: 8000 },
    );
    // Let the post-open metadata refresh settle too; it also has an initial-
    // destination fallback and must honor the same retained-empty marker.
    await sleep(500);
    const emptyAfterReopen = await page.evaluate(() => ({
      windowCount: Object.keys(window.__slackMessages.state.viewsById).length,
      masterId: window.__slackMessages.state.windows.masterId,
      retainEmpty: window.__slackMessages.state.windows.retainEmpty,
      emptyText: document.querySelector(".slack-message-window-empty")?.textContent.trim(),
    }));

    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const view = document.querySelector("#slackMessagesView");
        return !view.classList.contains("is-verifying") && !view.inert &&
          !state.conversationsLoading && !state.directoryLoading &&
          !state.recentThreadsLoading && !state.wakesLoading;
      },
      { timeout: 8000 },
    );
    const emptyAfterRefresh = await page.evaluate(() => ({
      windowCount: Object.keys(window.__slackMessages.state.viewsById).length,
      masterId: window.__slackMessages.state.windows.masterId,
      retainEmpty: window.__slackMessages.state.windows.retainEmpty,
      emptyText: document.querySelector(".slack-message-window-empty")?.textContent.trim(),
    }));
    record(
      "reopening and refreshing Messages retain an empty pool while a navigation row is hovered",
      emptyBeforeToggle.windowCount === 0 && emptyBeforeToggle.masterId === null &&
        emptyBeforeToggle.retainEmpty && emptyBeforeToggle.hovered &&
        emptyAfterReopen.windowCount === 0 && emptyAfterReopen.masterId === null &&
        emptyAfterReopen.retainEmpty &&
        emptyAfterReopen.emptyText ===
          "Select a channel or discovered thread and press Enter." &&
        emptyAfterRefresh.windowCount === 0 && emptyAfterRefresh.masterId === null &&
        emptyAfterRefresh.retainEmpty &&
        emptyAfterRefresh.emptyText ===
          "Select a channel or discovered thread and press Enter.",
      JSON.stringify({
        before: emptyBeforeToggle,
        afterReopen: emptyAfterReopen,
        afterRefresh: emptyAfterRefresh,
      }),
    );

    await page.evaluate(() =>
      window.__slackMessages.openAt({ conversationId: "C2" })
    );
    await page.waitForFunction(
      () => {
        const state = window.__slackMessages.state;
        const master = state.viewsById[state.windows.masterId];
        return master?.ref.conversationId === "C2" && !master.loading;
      },
      { timeout: 8000 },
    );
    const explicitOpenAfterEmpty = await page.evaluate(() => ({
      windowCount: Object.keys(window.__slackMessages.state.viewsById).length,
      conversationId: window.__slackMessages.state.viewsById[
        window.__slackMessages.state.windows.masterId
      ]?.ref.conversationId,
      retainEmpty: window.__slackMessages.state.windows.retainEmpty,
    }));
    record(
      "an explicit deep link still opens a window after an empty reopen",
      explicitOpenAfterEmpty.windowCount === 1 &&
        explicitOpenAfterEmpty.conversationId === "C2" &&
        !explicitOpenAfterEmpty.retainEmpty,
      JSON.stringify(explicitOpenAfterEmpty),
    );

    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.element.querySelector(".slack-message-window-identity")
        ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await page.keyboard.press("i");
    const savedDraftText = "Keep this composer draft after close";
    await page.evaluate((value) => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      view.composerEl.value = value;
      view.composerEl.dispatchEvent(new Event("input", { bubbles: true }));
    }, savedDraftText);
    await page.keyboard.press("Escape");
    await page.keyboard.press("d");
    await page.waitForFunction(
      () => Object.keys(window.__slackMessages.state.viewsById).length === 0,
      { timeout: 5000 },
    );
    const retainedDraftAfterClose = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const stored = [...(state.draftsByRef?.values?.() || [])].find((draft) =>
        draft.ref?.conversationId === "C2" && !draft.ref?.threadTs
      );
      return {
        stored: stored?.text || null,
        openIds: Object.values(state.viewsById).map((view) => view.ref.conversationId),
      };
    });
    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "C2" }));
    await page.waitForFunction((expected) => {
      const state = window.__slackMessages?.state;
      const view = state?.viewsById?.[state?.windows?.masterId];
      return view?.ref.conversationId === "C2" && !view.ref.threadTs &&
        view.draft === expected && view.composerEl?.value === expected;
    }, { timeout: 10000 }, savedDraftText);
    const restoredClosedDraft = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        draft: view.draft,
        composer: view.composerEl.value,
        conversationId: view.ref.conversationId,
      };
    });
    record(
      "closing a channel keeps its typed draft and restores it when reopened",
      retainedDraftAfterClose.stored === savedDraftText &&
        retainedDraftAfterClose.openIds.length === 0 &&
        restoredClosedDraft.draft === savedDraftText &&
        restoredClosedDraft.composer === savedDraftText &&
        restoredClosedDraft.conversationId === "C2",
      JSON.stringify({ closed: retainedDraftAfterClose, restored: restoredClosedDraft }),
    );

    const offPageConversation = {
      id: "CABCROADMAPS", type: "private_channel", name: "abc-roadmaps",
      title: "abc-roadmaps", topic: "Roadmap discussions", isPrivate: true,
    };
    mock.setExactConversation(offPageConversation);
    const offPageHistoryGate = mock.createFreshGate(offPageConversation.id);
    await page.evaluate((conversationId) => {
      window.dispatchEvent(new CustomEvent("slack:notification-open", {
        detail: { ref: { conversationId } },
      }));
    }, offPageConversation.id);
    await offPageHistoryGate.seen;
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return view?.ref.conversationId === "CABCROADMAPS" &&
        view.headerTitleEl?.textContent === "abc-roadmaps";
    }, { timeout: 5000 });
    const exactTitle = await page.evaluate(() => {
      const state = window.__slackMessages.state;
      const view = state.viewsById[state.windows.masterId];
      return {
        title: view.headerTitleEl.textContent,
        listed: state.conversations.some((item) => item.id === "CABCROADMAPS"),
        loaded: view.hasLoaded,
      };
    });
    record(
      "a notification opens an off-page channel with its exact name before history finishes",
      exactTitle.title === "abc-roadmaps" && !exactTitle.listed && !exactTitle.loaded,
      JSON.stringify(exactTitle),
    );
    offPageHistoryGate.release();

    mock.setConversationPages([
      [{ id: "C1", title: "alpha", type: "channel" }],
      [{ id: "CPAGEONLY", title: "later-page-channel", type: "channel" }],
      [{ id: "CLASTPAGE", title: "last-page-channel", type: "channel" }],
    ]);
    const firstSearchPageGate = mock.createConversationGate();
    await page.click("#slackMessagesConversationsRefresh");
    await firstSearchPageGate.seen;
    record(
      "refreshing the first list page preserves the open off-page channel name",
      await page.evaluate(() => {
        const state = window.__slackMessages.state;
        return state.viewsById[state.windows.masterId]?.headerTitleEl.textContent === "abc-roadmaps";
      }),
    );
    const searchRequestStart = mock.requests.length;
    await page.evaluate(() => {
      const state = window.__slackMessages.state;
      state.viewsById[state.windows.masterId].element.focus();
    });
    await page.keyboard.press("/");
    await page.waitForFunction(() => !document.querySelector("#slackMessagesSearchOverlay").hidden, { timeout: 3000 });
    await page.$eval("#slackMessagesSearchInput", (input) => {
      input.value = "later-page-channel";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    firstSearchPageGate.release();
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return !state.nextConversationCursor && state.searchResults.some((item) =>
        item.ref.conversationId === "CPAGEONLY");
    }, { timeout: 5000 });
    for (const query of ["last-page-channel", "abc-roadmaps", "later-page-channel"]) {
      await page.$eval("#slackMessagesSearchInput", (input, value) => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, query);
    }
    const searchPageReads = mock.requests.slice(searchRequestStart).filter((request) =>
      request.pathname === "/api/slack/messages/conversations");
    record(
      "search opened during a first-page read finds later pages with one request per cursor across keystrokes",
      searchPageReads.length === 2 &&
        searchPageReads[0].search.includes("cursor=1") &&
        searchPageReads[1].search.includes("cursor=2") &&
        await page.evaluate(() => window.__slackMessages.state.searchResults[0]?.ref.conversationId === "CPAGEONLY"),
      JSON.stringify(searchPageReads.map((request) => request.search)),
    );
    await page.keyboard.press("Escape");
    mock.setConversationPages([[{ ...offPageConversation, title: "abc-roadmaps-renamed", name: "abc-roadmaps-renamed" }]]);
    await page.click("#slackMessagesConversationsRefresh");
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.headerTitleEl.textContent === "abc-roadmaps-renamed";
    }, { timeout: 5000 });
    record("a newer list observation updates previously hydrated channel names", true);
    mock.setExactConversation(offPageConversation);
    await page.evaluate(() => window.__slackMessages.openAt({ conversationId: "CABCROADMAPS" }));
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return Object.values(state.viewsById).find((view) => view.ref.conversationId === "CABCROADMAPS")
        ?.headerTitleEl.textContent === "abc-roadmaps";
    }, { timeout: 5000 });
    record("opening a known destination refreshes an outdated human-readable name", true);
    mock.setExactConversation({ id: "CNAMEFALLBACK", error: "ratelimited" });
    mock.setHistoryConversation({ id: "CNAMEFALLBACK", type: "unknown", name: "known-from-notification", title: "known-from-notification" });
    await page.evaluate(() => window.__slackMessages.openMaster({ conversationId: "CNAMEFALLBACK" }));
    await page.waitForFunction(() => {
      const state = window.__slackMessages.state;
      return state.viewsById[state.windows.masterId]?.headerTitleEl.textContent === "known-from-notification";
    }, { timeout: 5000 });
    record(
      "timeline name metadata labels an off-page destination when exact info is rate limited",
      await page.evaluate(() => {
        const metadata = window.__slackMessages.state.conversationMetadataById.get("CNAMEFALLBACK");
        return metadata?.title === "known-from-notification" && !Object.hasOwn(metadata, "type") &&
          !Object.hasOwn(metadata, "isPrivate");
      }),
    );

    await probeDirectMessageTitles(page, mock);
    await probeKnownAuthorNames(page, mock);
    await probeAppMarks(page, mock);
    await probeWidgetChannelPicker(page, mock);

    record(
      "browser runtime produced no uncaught page errors",
      pageErrors.length === 0,
      pageErrors.join(" | "),
    );
  } catch (error) {
    record("probe completed without a fatal harness error", false, error.stack || error.message);
    if (serverLog) process.stdout.write(`\nServer log tail:\n${serverLog.slice(-2000)}\n`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill("SIGKILL");
    await new Promise((resolve) => {
      const pkill = spawn("pkill", ["-f", tmp.base], { stdio: "ignore" });
      pkill.on("exit", resolve);
      pkill.on("error", resolve);
    });
    try { fs.rmSync(tmp.base, { recursive: true, force: true }); } catch {}
  }

  const failures = results.filter((result) => !result.ok);
  process.stdout.write(
    `\n${failures.length ? "FAIL" : "PASS"}: ${results.length - failures.length}/${results.length} checks passed\n`,
  );
  process.stdout.write(`Screenshot: ${SCREENSHOT}\n`);
  if (failures.length) process.exitCode = 1;
}

await main();
