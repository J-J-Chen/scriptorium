// Focused, server-free regression probe for slack-message-service.js.
// No token, network, server process, or browser is involved: Slack Web API
// responses are injected as fixtures through createSlackMessageService({ api }).
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import {
  createSlackMessageService,
  isSlackConversationId,
  isSlackTimestamp,
  normalizeSlackMessage,
  SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES,
} from "../server/slack-message-service.js";
import {
  slackDisplayContent,
  slackDisplayText,
  slackEmojiForName,
  slackReferencesBroadcast,
  slackReferencedUserGroupIds,
  slackReferencedUserIds,
  slackUnicodeToEmoji,
} from "../server/slack-display.js";
import {
  isSlackFileId,
  normalizeSlackFileId,
  normalizeSlackMessageFiles,
  selectSlackFilePrivatePreviewUrl,
  SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES,
} from "../server/slack-message-files.js";
// Keep this unit-style probe server-free. It imports only `check`/`finish` from
// probe-lib.mjs (probe-lib's `ws` import is inert here — this probe boots no
// server and has no transport needs), and still exercises the installed Unicode
// emoji catalog used by the service.
import { check, finish } from "../../../scripts/probe-lib.mjs";

let clock = 1_700_000_000_000;
const calls = [];
const writeCalls = [];
const uploadCalls = [];

const api = async (method, params) => {
  calls.push({ method, params });
  if (method === "users.conversations") {
    return {
      ok: true,
      channels: [
        {
          id: "C123",
          name: "eng",
          is_member: true,
          updated: 1_700_000_000_000,
          latest: { ts: "1700000002.000003" },
        },
        {
          id: "D456",
          is_im: true,
          user: "U99",
          unread_count_display: 2,
          last_read: "1700000000.000000",
        },
      ],
      response_metadata: { next_cursor: "next-page" },
    };
  }
  if (method === "conversations.history") {
    return {
      ok: true,
      // Slack history is newest-first; the service makes its public timeline
      // chronological so a UI can append it directly.
      messages: [
        {
          ts: "1700000002.000003",
          user: "U2",
          text: "second <@U4> <!subteam^S1> :wave: &amp; done",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "text", text: "second " },
                    { type: "user", user_id: "U4" },
                    { type: "text", text: " " },
                    { type: "usergroup", usergroup_id: "S1" },
                    { type: "text", text: " " },
                    { type: "emoji", name: "wave", unicode: "1f44b" },
                    { type: "text", text: " & done" },
                  ],
                },
              ],
            },
          ],
          reactions: [{ name: "thumbsup", count: 2, users: ["U1", "U2"] }],
          files: [rawImageFile, rawImageFile],
        },
        { ts: "1700000001.000002", user: "U3", text: "first" },
      ],
      response_metadata: { next_cursor: "older-history" },
    };
  }
  if (method === "conversations.replies") {
    return {
      ok: true,
      // Replies may arrive in an arbitrary order in fixtures; normalize/sort
      // must still make root then chronological replies deterministic.
      messages: [
        { ts: "1700000004.000004", thread_ts: "1700000001.000002", user: "U4", text: "reply two" },
        {
          ts: "1700000001.000002",
          user: "U3",
          text: "root",
          reply_count: 2,
          subscribed: true,
          latest_reply: "1700000004.000004",
        },
        { ts: "1700000003.000003", thread_ts: "1700000001.000002", user: "U2", text: "reply one" },
      ],
      response_metadata: { next_cursor: "older-thread" },
    };
  }
  if (method === "conversations.info") {
    return {
      ok: true,
      channel: {
        id: params.channel,
        name: "eng",
        is_member: true,
        last_read: "1700000000.000000",
        latest: { ts: "1700000002.000003" },
      },
    };
  }
  if (method === "users.info") {
    const profiles = {
      U99: { display_name: "Ada", real_name: "Ada Lovelace", image_72: "https://example.test/ada.png" },
      U2: { display_name: "Lin", real_name: "Lin Two" },
      U3: { display_name: "Grace", real_name: "Grace Three" },
      U4: { display_name: "Mina", real_name: "Mina Four" },
    };
    return { ok: true, user: { id: params.user, profile: profiles[params.user] || {} } };
  }
  if (method === "users.list") {
    if (!params.cursor) {
      return {
        ok: true,
        members: [
          {
            id: "U5",
            name: "zed",
            profile: {
              display_name: "Zed",
              real_name: "Zed Five",
              image_72: "https://example.test/zed.png",
            },
          },
          {
            id: "U6",
            name: "alpha",
            profile: { display_name: "", real_name: "Alpha Six" },
          },
          { id: "U7", name: "former", deleted: true, profile: { display_name: "Former" } },
        ],
        response_metadata: { next_cursor: "directory-page-2" },
      };
    }
    if (params.cursor === "directory-page-2") {
      return {
        ok: true,
        members: [
          { id: "U5", name: "duplicate", profile: { display_name: "Duplicate" } },
          {
            id: "U8",
            name: "buildbot",
            is_bot: true,
            profile: {
              display_name: "Build Bot",
              real_name: "Build Bot",
              image_72: "javascript:alert(1)",
              image_48: "https://example.test/buildbot.png",
              api_app_id: "A0BUILDBOT",
            },
          },
        ],
        response_metadata: { next_cursor: "" },
      };
    }
    return { ok: false, error: "invalid_cursor" };
  }
  if (method === "usergroups.list") {
    return {
      ok: true,
      usergroups: [
        { id: "S1", handle: "platform", name: "Platform" },
        { id: "S2", handle: "admins", name: "Admins" },
        { id: "S3", handle: "former-team", name: "Former Team", date_delete: 1700000000 },
      ],
    };
  }
  if (method === "emoji.list") {
    return {
      ok: true,
      emoji: {
        party_parrot: "https://emoji.example.test/party_parrot.gif",
        parrot_chain: "alias:party_parrot",
        chain_two: "alias:parrot_chain",
        loop_a: "alias:loop_b",
        loop_b: "alias:loop_a",
        unsafe_file: "file:///tmp/emoji.png",
        unsafe_data: "data:image/png;base64,AAAA",
      },
    };
  }
  throw new Error(`unexpected method ${method}`);
};

const writeApi = async (method, params) => {
  writeCalls.push({ method, params });
  if (method === "chat.postMessage") {
    return {
      ok: true,
      channel: params.channel,
      ts: "1700000005.000005",
      message: {
        ts: "1700000005.000005",
        thread_ts: params.thread_ts,
        user: "U1",
        text: params.text,
      },
    };
  }
  if (method === "files.getUploadURLExternal") {
    return {
      ok: true,
      upload_url: "https://files.slack.com/upload/v1/service-probe-secret",
      file_id: "F123UPLOAD",
    };
  }
  if (method === "files.completeUploadExternal") {
    return {
      ok: true,
      files: [{
        id: "F123UPLOAD",
        title: params.files[0]?.title,
      }],
    };
  }
  if (method === "conversations.mark") return { ok: true };
  if (method === "subscriptions.thread.mark") {
    if (params.read !== true) return { ok: false, error: "invalid_arguments" };
    // A thread the viewer never subscribed to has no cursor to move.
    if (params.thread_ts === "1700000009.000009") {
      return { ok: false, error: "message_not_found" };
    }
    return { ok: true };
  }
  if (method === "reactions.add" || method === "reactions.remove") return { ok: true };
  if (method === "reactions.add-already") return { ok: false, error: "already_reacted" };
  throw new Error(`unexpected write method ${method}`);
};

const service = createSlackMessageService({
  api,
  writeApi,
  uploadApi: async (url, bytes, transportContext) => {
    uploadCalls.push({ url, bytes: Buffer.from(bytes), transportContext });
    return { ok: true };
  },
  now: () => clock,
  viewerId: "U1",
  config: {
    directoryTtlMs: 100,
    conversationTtlMs: 100,
    historyTtlMs: 100,
    threadTtlMs: 100,
    timelineStaleGraceMs: 500,
  },
});

// --- cheap pure guards / normalizers --------------------------------------
check("conversation id validator accepts Slack channel ids", isSlackConversationId("C123"));
check("conversation id validator rejects URL-shaped input", !isSlackConversationId("C123/../../etc"));
check("timestamp validator accepts Slack decimal timestamps", isSlackTimestamp("1700000001.000002"));
check("timestamp validator rejects numeric/scientific input", !isSlackTimestamp("1e9"));
check(
  "file id helpers accept only exact Slack F ids",
  isSlackFileId("F012IMAGE") &&
    normalizeSlackFileId("F012IMAGE") === "F012IMAGE" &&
    normalizeSlackFileId(" F012IMAGE ") === null &&
    !isSlackFileId("https://files.slack.com/F012IMAGE"),
);
const rawImageFile = {
  id: "F012IMAGE",
  name: "probe.png",
  title: "Probe image",
  mimetype: "image/png",
  filetype: "png",
  pretty_type: "PNG image",
  size: 12_345,
  mode: "hosted",
  is_external: false,
  original_w: 640,
  original_h: 480,
  alt_txt: "A probe image",
  preview: "A small plain-text preview",
  permalink: "https://probe.slack.test/files/U1/F012IMAGE/probe.png",
  thumb_720: "https://files.slack.test/thumbs/F012IMAGE-720.png",
  url_private: "https://files.slack.test/private/F012IMAGE.png",
  url_private_download: "https://files.slack.test/private/F012IMAGE-download.png",
  external_url: "http://169.254.169.254/latest/meta-data",
};
const normalizedImageResult = normalizeSlackMessageFiles([rawImageFile]);
const normalizedImageFile = normalizedImageResult.files[0];
const expectedPublicFileKeys = [
  "altText",
  "filetype",
  "height",
  "id",
  "isExternal",
  "isImage",
  "mimeType",
  "mode",
  "name",
  "permalink",
  "prettyType",
  "previewAvailable",
  "previewText",
  "previewTextTruncated",
  "sizeBytes",
  "title",
  "width",
];
check(
  "file normalizer exposes the exact bounded public contract",
  JSON.stringify(Object.keys(normalizedImageFile || {}).sort()) ===
    JSON.stringify(expectedPublicFileKeys) &&
    normalizedImageFile?.id === rawImageFile.id &&
    normalizedImageFile?.mimeType === "image/png" &&
    normalizedImageFile?.sizeBytes === 12_345 &&
    normalizedImageFile?.width === 640 &&
    normalizedImageFile?.height === 480 &&
    normalizedImageFile?.isImage === true &&
    normalizedImageFile?.previewAvailable === true &&
    normalizedImageResult.filesTruncated === false,
  JSON.stringify(normalizedImageFile),
);
check(
  "public file normalization strips every private, thumbnail, and external URL",
  !JSON.stringify(normalizedImageFile).includes("files.slack.test") &&
    !JSON.stringify(normalizedImageFile).includes("169.254.169.254") &&
    !Object.hasOwn(normalizedImageFile || {}, "url_private") &&
    !Object.hasOwn(normalizedImageFile || {}, "external_url"),
  JSON.stringify(normalizedImageFile),
);
const placeholderFile = {
  id: "F012PLACE",
  mode: "file_access",
  file_access: "check_file_info",
};
const filteredFileResult = normalizeSlackMessageFiles([
  { id: "F012GONE", mode: "tombstone" },
  { id: "F012GONE2", tombstone: true },
  { id: "not-a-file", name: "invalid" },
  placeholderFile,
]);
check(
  "file normalizer skips deleted/invalid entries but preserves Slack Connect placeholders",
    filteredFileResult.files.length === 1 &&
    filteredFileResult.files[0]?.id === placeholderFile.id &&
    filteredFileResult.files[0]?.mode === "file_access" &&
    filteredFileResult.files[0]?.previewAvailable === true,
  JSON.stringify(filteredFileResult),
);
const boundedFiles = Array.from({ length: 12 }, (_, index) => ({
  ...rawImageFile,
  id: `FBOUND${String(index).padStart(2, "0")}`,
}));
const boundedFileResult = normalizeSlackMessageFiles([
  placeholderFile,
  rawImageFile,
  rawImageFile,
  ...boundedFiles,
]);
check(
  "file lists de-duplicate by id, cap at ten, and report truncation",
  boundedFileResult.files.length === 10 &&
    new Set(boundedFileResult.files.map((file) => file.id)).size === 10 &&
    boundedFileResult.filesTruncated === true,
  JSON.stringify(boundedFileResult.files.map((file) => file.id)),
);
const boundedFileStrings = normalizeSlackMessageFiles([
  {
    ...rawImageFile,
    id: "F012BOUNDS",
    name: "n".repeat(600),
    title: "t".repeat(600),
    alt_txt: "a".repeat(2_100),
    preview_plain_text: "p".repeat(2_100),
    permalink: "javascript:alert(1)",
  },
]).files[0];
const upstreamTruncatedFile = normalizeSlackMessageFiles([
  {
    ...rawImageFile,
    id: "F012UPSTREAM",
    preview: "Slack already shortened this preview",
    preview_is_truncated: true,
  },
]).files[0];
check(
  "file strings and plain-text previews are bounded and preserve Slack truncation",
  boundedFileStrings?.name.length === 512 &&
    boundedFileStrings?.title.length === 512 &&
    boundedFileStrings?.altText.length === 2_000 &&
    boundedFileStrings?.previewText.length === 2_000 &&
    boundedFileStrings?.previewTextTruncated === true &&
    boundedFileStrings?.permalink === null &&
    upstreamTruncatedFile?.previewTextTruncated === true,
);
check(
  "private preview selection prefers safe raster originals over Slack thumbnails",
  selectSlackFilePrivatePreviewUrl(rawImageFile) === rawImageFile.url_private &&
    selectSlackFilePrivatePreviewUrl({
      id: "F012WEBP",
      mimetype: "image/webp",
      url_private: "https://files.slack.test/private/image.webp",
    }) === "https://files.slack.test/private/image.webp" &&
    selectSlackFilePrivatePreviewUrl({
      id: "F012PDF",
      mimetype: "application/pdf",
      thumb_pdf: "https://files.slack.test/thumbs/F012PDF.png",
      url_private: "https://files.slack.test/private/file.pdf",
    }) === "https://files.slack.test/thumbs/F012PDF.png" &&
    selectSlackFilePrivatePreviewUrl({
      ...rawImageFile,
      size: SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES + 1,
    }) === rawImageFile.thumb_720 &&
    selectSlackFilePrivatePreviewUrl({
      ...rawImageFile,
      size: SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES + 1,
      thumb_720: undefined,
      thumb_1600: "https://files.slack.test/thumbs/F012IMAGE-1600.png",
    }) === "https://files.slack.test/thumbs/F012IMAGE-1600.png" &&
    selectSlackFilePrivatePreviewUrl({
      id: "F012SVG",
      mimetype: "image/svg+xml",
      url_private: "https://files.slack.test/private/image.svg",
    }) === null &&
    selectSlackFilePrivatePreviewUrl({ ...rawImageFile, is_external: true }) === null &&
    selectSlackFilePrivatePreviewUrl({
      ...rawImageFile,
      thumb_720: "file:///tmp/private.png",
      url_private: "data:image/png;base64,AAAA",
    }) === null,
);
const formattedMessage = normalizeSlackMessage(
  {
    ts: "1700000001.000050",
    user: "U1",
    text: "hi *bold* gone > quoted code()",
    blocks: [{
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [
          { type: "text", text: "hi " },
          { type: "text", text: "bold", style: { bold: true } },
          { type: "text", text: " " },
          { type: "text", text: "gone", style: { strike: true } },
        ] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "quoted" }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: "code()" }] },
      ],
    }],
  },
  { conversationId: "C123", viewerId: "U1" },
);
check(
  "rich_text formatting yields clean display text without a > prefix",
  formattedMessage?.displayText === "hi bold gone\nquoted\ncode()",
  JSON.stringify(formattedMessage?.displayText),
);
check(
  "rich_text inline styles map to exact display ranges",
  JSON.stringify(formattedMessage?.displayStyles) === JSON.stringify([
    { start: 3, end: 7, bold: true },
    { start: 8, end: 12, strike: true },
  ]) &&
    formattedMessage.displayText.slice(3, 7) === "bold" &&
    formattedMessage.displayText.slice(8, 12) === "gone",
  JSON.stringify(formattedMessage?.displayStyles),
);
check(
  "rich_text quote and preformatted become non-overlapping block segments",
  JSON.stringify(formattedMessage?.displaySegments) === JSON.stringify([
    { start: 13, end: 19, type: "quote" },
    { start: 20, end: 26, type: "pre" },
  ]) &&
    formattedMessage.displayText.slice(13, 19) === "quoted" &&
    formattedMessage.displayText.slice(20, 26) === "code()",
  JSON.stringify(formattedMessage?.displaySegments),
);
const plainMrkdwnMessage = normalizeSlackMessage(
  { ts: "1700000001.000051", user: "U1", text: "plain *keep* > literal" },
  { conversationId: "C123" },
);
check(
  "plain-mrkdwn path stays literal and emits no style/segment ranges",
  plainMrkdwnMessage?.displayText === "plain *keep* > literal" &&
    plainMrkdwnMessage.displayStyles.length === 0 &&
    plainMrkdwnMessage.displaySegments.length === 0,
  JSON.stringify(plainMrkdwnMessage?.displayText),
);
const message = normalizeSlackMessage(
  {
    ts: "1700000001.000002",
    user: "U1",
    text: "hello",
    reactions: [
      { name: "wave", count: 4, users: ["U1", "U2", "U2", "not-a-user", null] },
    ],
  },
  { conversationId: "C123", viewerId: "U1" },
);
check("message normalizer carries stable composite identity", message?.id === "C123:1700000001.000002");
check(
  "message normalizer always supplies an empty file collection by default",
  Array.isArray(message?.files) && message.files.length === 0 && message.filesTruncated === false,
);
check(
  "message normalizer always supplies an empty display-link collection by default",
  Array.isArray(message?.displayLinks) && message.displayLinks.length === 0,
);
check(
  "message normalizer always supplies an empty display-mention collection by default",
  Array.isArray(message?.displayMentions) && message.displayMentions.length === 0,
);
check(
  "message normalizer always supplies an empty shared-message collection by default",
  Array.isArray(message?.sharedMessages) &&
    message.sharedMessages.length === 0 &&
    message.sharedMessagesTruncated === false,
);
const sharedPrivateMessage = normalizeSlackMessage(
  {
    ts: "1700000001.000030",
    user: "USHARER",
    text: "",
    attachments: [
      {
        ts: "1700000000.000030",
        author_id: "UORIGINAL",
        author_name: "Original Person",
        author_icon: "https://probe.slack.test/original.png",
        channel_id: "DPRIVATE",
        channel_team: "TTEAM",
        is_msg_unfurl: true,
        blocks: [{
          type: "rich_text",
          elements: [{
            type: "rich_text_section",
            elements: [
              { type: "text", text: "Private plan " },
              { type: "user", user_id: "UMENTION" },
              { type: "text", text: " " },
              { type: "emoji", name: "eyes", unicode: "1f440" },
              { type: "text", text: " — " },
              {
                type: "link",
                text: "details",
                url: "https://example.test/private-plan",
              },
            ],
          }],
        }],
        text: "Private plan <@UMENTION> :eyes:",
        fallback: "[date] Original Person: Private plan",
        from_url: "https://probe.slack.test/archives/DPRIVATE/p1700000000000030",
        footer: "Slack Conversation",
      },
      {
        is_msg_unfurl: true,
        is_share: false,
        text: "ordinary link unfurl",
      },
      {
        is_msg_unfurl: true,
        is_app_unfurl: true,
        text: "app unfurl",
      },
    ],
  },
  {
    conversationId: "DDESTINATION",
    userProfiles: new Map([
      ["UMENTION", { display_name: "Ada", real_name: "", image_72: null }],
    ]),
  },
);
const normalizedSharedPrivateMessage = sharedPrivateMessage?.sharedMessages?.[0];
check(
  "Slack-owned private message shares retain a distinct bounded nested contract",
  sharedPrivateMessage?.displayText === "" &&
    sharedPrivateMessage.sharedMessages.length === 1 &&
    sharedPrivateMessage.sharedMessagesTruncated === false &&
    normalizedSharedPrivateMessage?.author?.id === "UORIGINAL" &&
    normalizedSharedPrivateMessage.author.name === "Original Person" &&
    normalizedSharedPrivateMessage.author.avatarUrl ===
      "https://probe.slack.test/original.png" &&
    normalizedSharedPrivateMessage.channelId === "DPRIVATE" &&
    normalizedSharedPrivateMessage.ts === "1700000000.000030" &&
    normalizedSharedPrivateMessage.createdAt === "2023-11-14T22:13:20.000Z" &&
    normalizedSharedPrivateMessage.displayText === "Private plan @Ada 👀 — details" &&
    normalizedSharedPrivateMessage.sourceLabel === "Slack Conversation" &&
    normalizedSharedPrivateMessage.isPrivate === true &&
    !JSON.stringify(normalizedSharedPrivateMessage).includes("archives/DPRIVATE") &&
    JSON.stringify(normalizedSharedPrivateMessage.displayLinks) === JSON.stringify([{
      start: normalizedSharedPrivateMessage.displayText.indexOf("details"),
      end: normalizedSharedPrivateMessage.displayText.indexOf("details") + 7,
      url: "https://example.test/private-plan",
    }]) &&
    JSON.stringify(normalizedSharedPrivateMessage.displayMentions) === JSON.stringify([{
      start: normalizedSharedPrivateMessage.displayText.indexOf("@Ada"),
      end: normalizedSharedPrivateMessage.displayText.indexOf("@Ada") + 4,
      kind: "user",
      id: "UMENTION",
    }]) &&
    JSON.stringify(Object.keys(normalizedSharedPrivateMessage).sort()) === JSON.stringify([
      "author",
      "channelId",
      "createdAt",
      "displayLinks",
      "displayMentions",
      "displaySegments",
      "displayStyles",
      "displayText",
      "isPrivate",
      "sourceLabel",
      "text",
      "textTruncated",
      "ts",
    ]),
  JSON.stringify(sharedPrivateMessage),
);
const legacySharedMessage = normalizeSlackMessage(
  {
    ts: "1700000002.000030",
    attachments: [{
      is_msg_unfurl: true,
      is_share: true,
      author_id: "UORIGINAL",
      message_blocks: [{
        message: {
          ts: "1700000000.000031",
          blocks: [{
            type: "rich_text",
            elements: [{
              type: "rich_text_section",
              elements: [{ type: "text", text: "Nested legacy share" }],
            }],
          }],
        },
      }],
      from_url: "javascript:alert(1)",
    }],
  },
  { conversationId: "DDESTINATION" },
)?.sharedMessages?.[0];
check(
  "older nested message-share blocks render without exposing raw source links",
  legacySharedMessage?.displayText === "Nested legacy share" &&
    legacySharedMessage.ts === "1700000000.000031" &&
    !Object.hasOwn(legacySharedMessage, "sourceUrl") &&
    !JSON.stringify(legacySharedMessage).includes("javascript:"),
  JSON.stringify(legacySharedMessage),
);
const unpromptedDirectShare = normalizeSlackMessage(
  {
    ts: "1700000002.000032",
    attachments: [{
      is_msg_unfurl: true,
      channel_id: "DPRIVATE",
      channel_name: "Direct Message",
      ts: "1700000000.000032",
      text: "Direct share",
    }],
  },
  { conversationId: "DDESTINATION" },
)?.sharedMessages?.[0];
check(
  "D-prefixed shares infer private direct-message presentation without a prompt flag",
  unpromptedDirectShare?.isPrivate === true &&
    unpromptedDirectShare.channelId === "DPRIVATE" &&
    unpromptedDirectShare.sourceLabel === "Direct Message",
  JSON.stringify(unpromptedDirectShare),
);
const cappedSharedMessages = normalizeSlackMessage(
  {
    ts: "1700000003.000030",
    attachments: Array.from({ length: 11 }, (_, index) => ({
      is_msg_unfurl: true,
      is_share: true,
      text: `Shared ${index}`,
    })),
  },
  { conversationId: "DDESTINATION" },
);
check(
  "message-share collections are capped and report omitted entries",
  cappedSharedMessages?.sharedMessages?.length === 10 &&
    cappedSharedMessages.sharedMessagesTruncated === true,
);
const embeddedRootTs = "1700000001.000020";
const threadBroadcast = normalizeSlackMessage(
  {
    ts: "1700000002.000020",
    thread_ts: embeddedRootTs,
    subtype: "thread_broadcast",
    user: "UREPLY",
    text: "reply also sent to the channel",
    root: {
      ts: embeddedRootTs,
      thread_ts: embeddedRootTs,
      subtype: "thread_broadcast",
      user: "UROOT",
      text: "Parent <@UMENTION> <!subteam^SGROUP|@fallback> :eyes:",
      // A hostile nested root must not make parent context recursive.
      root: { ts: embeddedRootTs, thread_ts: embeddedRootTs, text: "nested" },
    },
  },
  {
    conversationId: "C123",
    userProfiles: new Map([
      ["UROOT", { display_name: "Root author", real_name: "", image_72: null }],
      ["UMENTION", { display_name: "Ada", real_name: "", image_72: null }],
    ]),
    userGroupNames: new Map([["SGROUP", { handle: "platform" }]]),
  },
);
check(
  "thread-broadcast normalization preserves one bounded embedded parent root",
  threadBroadcast?.threadTs === embeddedRootTs &&
    threadBroadcast.subtype === "thread_broadcast" &&
    threadBroadcast.threadRoot?.id === `C123:${embeddedRootTs}` &&
    threadBroadcast.threadRoot?.threadTs === embeddedRootTs &&
    threadBroadcast.threadRoot?.isThreadRoot === true &&
    threadBroadcast.threadRoot?.author?.name === "Root author" &&
    threadBroadcast.threadRoot?.displayText === "Parent @Ada @platform 👀" &&
    threadBroadcast.threadRoot?.threadRoot === null,
  JSON.stringify(threadBroadcast),
);
const mismatchedThreadBroadcast = normalizeSlackMessage(
  {
    ts: "1700000002.000021",
    thread_ts: embeddedRootTs,
    subtype: "thread_broadcast",
    root: { ts: "1700000001.000021", text: "wrong parent" },
  },
  { conversationId: "C123" },
);
const conflictingThreadBroadcast = normalizeSlackMessage(
  {
    ts: "1700000002.000022",
    thread_ts: embeddedRootTs,
    subtype: "thread_broadcast",
    root: {
      ts: embeddedRootTs,
      thread_ts: "1700000001.000099",
      text: "conflicting parent",
    },
  },
  { conversationId: "C123" },
);
check(
  "thread-broadcast normalization rejects mismatched embedded parent identities",
  mismatchedThreadBroadcast?.threadRoot === null &&
    conflictingThreadBroadcast?.threadRoot === null,
  JSON.stringify({ mismatchedThreadBroadcast, conflictingThreadBroadcast }),
);
const embeddedHistoryProfileCalls = [];
const embeddedHistoryService = createSlackMessageService({
  api: async (method, params) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [
          {
            ts: "1700000002.000022",
            thread_ts: embeddedRootTs,
            subtype: "thread_broadcast",
            user: "UREPLY",
            text: "channel reply",
            root: {
              ts: embeddedRootTs,
              user: "UROOT",
              text: "Parent <@UMENTION>",
            },
          },
          {
            ts: "1700000003.000022",
            thread_ts: embeddedRootTs,
            subtype: "thread_broadcast",
            text: "malformed channel reply",
            root: {
              ts: "1700000001.000099",
              user: "UHOSTILE",
              text: "Wrong parent <@UHOSTILEMENTION>",
            },
          },
        ],
      };
    }
    if (method === "users.info") {
      embeddedHistoryProfileCalls.push(params.user);
      const names = {
        UREPLY: "Reply author",
        UROOT: "Root author",
        UMENTION: "Ada",
      };
      return {
        ok: true,
        user: {
          id: params.user,
          profile: { display_name: names[params.user] || params.user },
        },
      };
    }
    throw new Error(`unexpected embedded-root method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 1_000 },
});
const embeddedHistory = await embeddedHistoryService.getHistory("C123", { fresh: true });
check(
  "history enriches authors and mentions inside an embedded parent root",
  embeddedHistory.messages[0]?.threadRoot?.author?.name === "Root author" &&
    embeddedHistory.messages[0]?.threadRoot?.displayText === "Parent @Ada" &&
    embeddedHistory.messages[1]?.threadRoot === null &&
    JSON.stringify([...embeddedHistoryProfileCalls].sort()) ===
      JSON.stringify(["UMENTION", "UREPLY", "UROOT"]),
  JSON.stringify({
    calls: embeddedHistoryProfileCalls,
    root: embeddedHistory.messages[0]?.threadRoot,
  }),
);
const sharedHistoryProfileCalls = [];
const sharedHistoryService = createSlackMessageService({
  api: async (method, params) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{
          ts: "1700000004.000030",
          user: "USHARER",
          text: "",
          attachments: [{
            ts: "1700000003.000030",
            author_id: "UORIGINAL",
            is_msg_unfurl: true,
            is_share: true,
            blocks: [{
              type: "rich_text",
              elements: [{
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Shared with " },
                  { type: "user", user_id: "UMENTION" },
                ],
              }],
            }],
          }],
        }],
      };
    }
    if (method === "users.info") {
      sharedHistoryProfileCalls.push(params.user);
      const names = {
        USHARER: "Sharer",
        UORIGINAL: "Original author",
        UMENTION: "Ada",
      };
      return {
        ok: true,
        user: {
          id: params.user,
          profile: { display_name: names[params.user] || params.user },
        },
      };
    }
    throw new Error(`unexpected shared-message method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 1_000 },
});
const sharedHistory = await sharedHistoryService.getHistory("DDESTINATION", { fresh: true });
check(
  "history enriches original authors and mentions inside shared-message attachments",
  sharedHistory.messages[0]?.author?.name === "Sharer" &&
    sharedHistory.messages[0]?.sharedMessages?.[0]?.author?.name === "Original author" &&
    sharedHistory.messages[0]?.sharedMessages?.[0]?.displayText === "Shared with @Ada" &&
    JSON.stringify([...sharedHistoryProfileCalls].sort()) ===
      JSON.stringify(["UMENTION", "UORIGINAL", "USHARER"]),
  JSON.stringify({
    calls: sharedHistoryProfileCalls,
    message: sharedHistory.messages[0],
  }),
);
const truncatedLinkMessage = normalizeSlackMessage(
  {
    ts: "1700000001.000011",
    text: "<https://example.test/request|abcdefghij>",
  },
  {
    conversationId: "C123",
    maxMessageTextChars: 5,
  },
);
check(
  "message text bounds clip link labels and their clickable display range together",
  truncatedLinkMessage?.displayText === "abcde" &&
    truncatedLinkMessage.textTruncated === true &&
    JSON.stringify(truncatedLinkMessage.displayLinks) === JSON.stringify([{
      start: 0,
      end: 5,
      url: "https://example.test/request",
    }]),
  JSON.stringify(truncatedLinkMessage),
);
const truncatedMentionMessage = normalizeSlackMessage(
  {
    ts: "1700000001.000013",
    text: "<@U1>",
  },
  {
    conversationId: "C123",
    maxMessageTextChars: 3,
    userProfiles: new Map([["U1", { display_name: "Alice" }]]),
  },
);
check(
  "message text bounds never expose a partial semantic mention range",
  truncatedMentionMessage?.displayText === "@Al" &&
    truncatedMentionMessage.textTruncated === true &&
    truncatedMentionMessage.displayMentions.length === 0,
  JSON.stringify(truncatedMentionMessage),
);
const linkedEmojiRaw = {
  ts: "1700000001.000012",
  text: "emoji fallback",
  blocks: [{
    type: "rich_text",
    elements: [{
      type: "rich_text_section",
      elements: [{
        type: "link",
        url: "https://example.test/emoji",
        text: "😀x",
      }],
    }],
  }],
};
const splitEmojiMessage = normalizeSlackMessage(linkedEmojiRaw, {
  conversationId: "C123",
  maxMessageTextChars: 1,
});
const wholeEmojiMessage = normalizeSlackMessage(linkedEmojiRaw, {
  conversationId: "C123",
  maxMessageTextChars: 2,
});
check(
  "message bounds never split a surrogate pair or expose a partial link range",
  splitEmojiMessage?.displayText === "" &&
    splitEmojiMessage.displayLinks.length === 0 &&
    wholeEmojiMessage?.displayText === "😀" &&
    JSON.stringify(wholeEmojiMessage.displayLinks) === JSON.stringify([{
      start: 0,
      end: 2,
      url: "https://example.test/emoji",
    }]),
  JSON.stringify({ splitEmojiMessage, wholeEmojiMessage }),
);
const messageWithFiles = normalizeSlackMessage(
  { ts: "1700000001.000003", files: [rawImageFile, rawImageFile, placeholderFile] },
  { conversationId: "C123" },
);
check(
  "message normalizer carries only deduplicated raw.files metadata",
  messageWithFiles?.files?.map((file) => file.id).join(",") === "F012IMAGE,F012PLACE" &&
    messageWithFiles.filesTruncated === false,
  JSON.stringify(messageWithFiles?.files),
);
const messageWithSingularFile = normalizeSlackMessage(
  { ts: "1700000001.000013", file: rawImageFile, subtype: "file_share" },
  { conversationId: "C123" },
);
check(
  "message normalizer accepts Slack's singular file_share file field",
  messageWithSingularFile?.files?.map((file) => file.id).join(",") === "F012IMAGE",
  JSON.stringify(messageWithSingularFile?.files),
);
check("message normalizer marks the viewer's reaction", message?.reactions?.[0]?.mine === true);
check("message normalizer gives standard reactions a Unicode display", message?.reactions?.[0]?.display === "👋");
check(
  "message normalizer carries only valid deduplicated reactor IDs",
  JSON.stringify(message?.reactions?.[0]?.userIds) === JSON.stringify(["U1", "U2"]),
  JSON.stringify(message?.reactions?.[0]),
);
const boundedReaction = normalizeSlackMessage(
  {
    ts: "1700000001.000009",
    reactions: [
      {
        name: "eyes",
        count: 60,
        users: [
          ...Array.from({ length: 55 }, (_, index) => `U${String(index).padStart(3, "0")}`),
          "WVIEWER",
        ],
      },
    ],
  },
  { viewerId: "WVIEWER" },
)?.reactions?.[0];
check(
  "reaction IDs stay capped while retaining a viewer beyond the cap",
  boundedReaction?.mine === true &&
    boundedReaction.userIds.length === 50 &&
    new Set(boundedReaction.userIds).size === 50 &&
    boundedReaction.userIds.at(-1) === "WVIEWER",
  JSON.stringify(boundedReaction),
);
const looseReaction = normalizeSlackMessage(
  {
    ts: "1700000001.000010",
    reactions: [{ name: "eyes", count: 1, users: ["U1", "U2"] }],
  },
  { viewerId: "U2" },
)?.reactions?.[0];
check(
  "loose reaction payloads keep reactor IDs within their authoritative count",
  looseReaction?.mine === true && JSON.stringify(looseReaction.userIds) === JSON.stringify(["U2"]),
  JSON.stringify(looseReaction),
);
check(
  "message normalizer preserves Slack's subscribed=true thread signal",
  normalizeSlackMessage({ ts: "1700000002.000003", subscribed: true })?.threadSubscribed === true &&
    normalizeSlackMessage({ ts: "1700000002.000003", subscribed: true })
      ?.threadSubscriptionKnown === true,
);
check(
  "message normalizer preserves Slack's subscribed=false thread signal",
  normalizeSlackMessage({ ts: "1700000003.000004", subscribed: false })?.threadSubscribed === false &&
    normalizeSlackMessage({ ts: "1700000003.000004", subscribed: false })
      ?.threadSubscriptionKnown === true,
);
check(
  "message normalizer defaults a missing subscribed signal to false",
  normalizeSlackMessage({ ts: "1700000004.000005" })?.threadSubscribed === false &&
    normalizeSlackMessage({ ts: "1700000004.000005" })?.threadSubscriptionKnown === false,
);
check(
  "message normalizer derives viewer thread participation from reply users and mentions",
  normalizeSlackMessage(
    { ts: "1700000005.000006", user: "U2", reply_users: ["U1"] },
    { viewerId: "U1" },
  )?.threadParticipantHint === true &&
    normalizeSlackMessage(
      { ts: "1700000006.000007", user: "U2", text: "ping <@U1>" },
      { viewerId: "U1" },
    )?.threadParticipantHint === true,
);
check(
  "Slack and Unicode emoji names cover aliases, sports, and valid skin-tone order",
  slackEmojiForName("basketball") === "🏀" &&
    slackEmojiForName("man-shrugging") === "🤷‍♂️" &&
    slackEmojiForName("woman-shrugging") === "🤷‍♀️" &&
    slackEmojiForName("male-doctor") === "👨‍⚕️" &&
    slackEmojiForName("face_palm") === "🤦" &&
    slackEmojiForName("bow") === "🙇" &&
    slackEmojiForName("no_good") === "🙅" &&
    slackEmojiForName("raising_hand") === "🙋" &&
    slackEmojiForName("information_desk_person") === "💁" &&
    slackEmojiForName("melting_face") === "🫠" &&
    slackEmojiForName("flag-ca") === "🇨🇦" &&
    slackEmojiForName("point_up::skin-tone-2") === "☝🏻" &&
    slackEmojiForName("writing_hand::skin-tone-4") === "✍🏽" &&
    slackEmojiForName("woman-shrugging::skin-tone-2") === "🤷🏻‍♀️",
);
const emojiCatalog = createRequire(import.meta.url)("emoji-datasource/emoji.json");
const missingCatalogNames = [];
const mismatchedCatalogTones = [];
const catalogToneNames = {
  "1F3FB": "skin-tone-2",
  "1F3FC": "skin-tone-3",
  "1F3FD": "skin-tone-4",
  "1F3FE": "skin-tone-5",
  "1F3FF": "skin-tone-6",
};
for (const entry of emojiCatalog) {
  for (const name of entry.short_names || []) {
    if (slackEmojiForName(name) !== slackUnicodeToEmoji(entry.unified)) {
      missingCatalogNames.push(name);
    }
    for (const [modifier, variation] of Object.entries(entry.skin_variations || {})) {
      const toneName = catalogToneNames[modifier];
      if (
        toneName &&
        slackEmojiForName(`${name}::${toneName}`) !== slackUnicodeToEmoji(variation.unified)
      ) {
        mismatchedCatalogTones.push(`${name}::${toneName}`);
      }
    }
  }
}
check(
  "the complete Slack-style shortcode catalog resolves",
  missingCatalogNames.length === 0,
  missingCatalogNames.slice(0, 5).join(", "),
);
check(
  "catalog skin-tone aliases use exact RGI sequences and reject invalid tones",
  mismatchedCatalogTones.length === 0 && slackEmojiForName("basketball::skin-tone-2") === null,
  mismatchedCatalogTones.slice(0, 5).join(", "),
);
check("unknown custom emoji remain honest shortcodes", slackEmojiForName("probe_custom_emoji") === null);
check(
  "unlabeled channel mentions retain their Slack id",
  slackDisplayText({ text: "See <#C123>" }) === "See #C123",
);
const blockOnlyMrkdwn = {
  text: "",
  blocks: [{
    type: "section",
    text: {
      type: "mrkdwn",
      text: "Block-only hello <@U123ABC>, <!subteam^S123TEAM>, and <!channel>",
    },
  }],
};
check(
  "Block Kit mrkdwn supplies people/group references and a nonblank display fallback",
  JSON.stringify(slackReferencedUserIds(blockOnlyMrkdwn)) ===
      JSON.stringify(["U123ABC"]) &&
    JSON.stringify(slackReferencedUserGroupIds(blockOnlyMrkdwn)) ===
      JSON.stringify(["S123TEAM"]) &&
    slackDisplayText(blockOnlyMrkdwn) ===
      "Block-only hello @member, @group, and @channel",
  JSON.stringify({
    users: slackReferencedUserIds(blockOnlyMrkdwn),
    userGroups: slackReferencedUserGroupIds(blockOnlyMrkdwn),
    display: slackDisplayText(blockOnlyMrkdwn),
  }),
);
check(
  "broadcast detection covers top-level, nested mrkdwn, and rich-text leaves but not literal plain_text",
  slackReferencesBroadcast({ text: "Heads up <!here>" }) &&
    slackReferencesBroadcast(blockOnlyMrkdwn) &&
    slackReferencesBroadcast({
      blocks: [{
        type: "context",
        elements: [{ type: "mrkdwn", text: "Ping <!everyone|everyone>" }],
      }],
    }) &&
    ["here", "channel", "everyone"].every((range) =>
      slackReferencesBroadcast({
        text: "",
        blocks: [{
          type: "rich_text",
          elements: [{
            type: "rich_text_section",
            elements: [{ type: "broadcast", range }],
          }],
        }],
      })
    ) &&
    !slackReferencesBroadcast({
      blocks: [{ type: "section", text: { type: "plain_text", text: "<!channel>" } }],
    }) &&
    !slackReferencesBroadcast({ text: "<!subteam^S123ABC>" }),
);
const mrkdwnLinkContent = slackDisplayContent({
  text:
    "Read <https://example.test/docs?a=1&amp;b=2|the docs> or " +
    "<mailto:ada@example.test|email Ada>; keep <javascript:alert(1)|unsafe> inert",
});
check(
  "mrkdwn web and email links retain safe destinations and display offsets",
  mrkdwnLinkContent.text ===
    "Read the docs or email Ada; keep <javascript:alert(1)|unsafe> inert" &&
    JSON.stringify(mrkdwnLinkContent.links) === JSON.stringify([
      { start: 5, end: 13, url: "https://example.test/docs?a=1&b=2" },
      { start: 17, end: 26, url: "mailto:ada@example.test" },
    ]),
  JSON.stringify(mrkdwnLinkContent),
);
const mrkdwnMentionContent = slackDisplayContent(
  {
    text: "fallback",
    blocks: [{
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Ping <@U1|Me> <!subteam^S1|@platform> <!here>; literal @Ada",
      },
    }],
  },
  {
    userNames: new Map([["U1", { display_name: "Me" }]]),
    userGroupNames: new Map([["S1", { handle: "platform" }]]),
  },
);
check(
  "mrkdwn preserves exact semantic ranges for people, groups, and broadcasts",
  mrkdwnMentionContent.text === "Ping @Me @platform @here; literal @Ada" &&
    JSON.stringify(mrkdwnMentionContent.mentions) === JSON.stringify([
      { start: 5, end: 8, kind: "user", id: "U1" },
      { start: 9, end: 18, kind: "usergroup", id: "S1" },
      { start: 19, end: 24, kind: "broadcast", id: "here" },
    ]),
  JSON.stringify(mrkdwnMentionContent),
);
const mrkdwnDateContent = slackDisplayContent({
  text:
    "Due <!date^1710000000^{date_short}^https://example.test/calendar|" +
    "tomorrow>",
});
const richDateContent = slackDisplayContent({
  text: "Tuesday",
  blocks: [{
    type: "rich_text",
    elements: [{
      type: "rich_text_section",
      elements: [{
        type: "date",
        timestamp: 1710000000,
        format: "{date_long}",
        fallback: "Tuesday",
        url: "https://example.test/date",
      }],
    }],
  }],
});
check(
  "linked dates retain safe destinations in mrkdwn and rich-text forms",
  mrkdwnDateContent.text === "Due tomorrow" &&
    JSON.stringify(mrkdwnDateContent.links) === JSON.stringify([{
      start: 4,
      end: 12,
      url: "https://example.test/calendar",
    }]) &&
    richDateContent.text === "Tuesday" &&
    JSON.stringify(richDateContent.links) === JSON.stringify([{
      start: 0,
      end: 7,
      url: "https://example.test/date",
    }]),
  JSON.stringify({ mrkdwnDateContent, richDateContent }),
);
const expandingUrlContent = slackDisplayContent({
  text: `<https://example.test/${"é".repeat(1000)}|oversized canonical URL>`,
});
check(
  "URL validation applies the length cap after canonical percent-encoding",
  expandingUrlContent.text === "oversized canonical URL" &&
    expandingUrlContent.links.length === 0,
  JSON.stringify(expandingUrlContent),
);
const richLinkContent = slackDisplayContent({
  text: "fallback",
  blocks: [
    {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_list",
          style: "bullet",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "Open " },
                {
                  type: "link",
                  url: "https://example.test/rich",
                  text: "request <details>",
                },
                { type: "text", text: " and " },
                { type: "link", url: "data:text/html,bad", text: "unsafe" },
                { type: "text", text: ", " },
                {
                  type: "link",
                  url: "https://example.test/flagged",
                  text: "flagged",
                  unsafe: true,
                },
                { type: "text", text: ", and " },
                {
                  type: "link",
                  url: "https://example.test/unlinked",
                  text: "unlinked",
                  style: { unlink: true },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});
check(
  "rich-text links preserve list offsets while explicit unlink stays inert",
  richLinkContent.text ===
    "• Open request <details> and unsafe, flagged, and unlinked" &&
    JSON.stringify(richLinkContent.links) === JSON.stringify([
      {
        start: 7,
        end: 24,
        url: "https://example.test/rich",
      },
      {
        start: 37,
        end: 44,
        url: "https://example.test/flagged",
      },
    ]),
  JSON.stringify(richLinkContent),
);
check(
  "rich bullet sub-lists retain Slack indentation and depth-specific points",
  slackDisplayText({
    text: "fallback",
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            elements: [
              { type: "rich_text_section", elements: [{ type: "text", text: "Parent" }] },
            ],
          },
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 1,
            elements: [
              { type: "rich_text_section", elements: [{ type: "text", text: "Child" }] },
            ],
          },
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 2,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "Grandchild\ncontinued" }],
              },
            ],
          },
          {
            type: "rich_text_list",
            style: "bullet",
            elements: [
              { type: "rich_text_section", elements: [{ type: "text", text: "Sibling" }] },
            ],
          },
        ],
      },
    ],
  }) === "• Parent\n  ◦ Child\n    ▪ Grandchild\n      continued\n• Sibling",
);
check(
  "rich ordered lists honor indentation, offsets, and continuation alignment",
  slackDisplayText({
    text: "fallback",
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "ordered",
            indent: 1,
            offset: 3,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "Fourth\ncontinued" }],
              },
              { type: "rich_text_section", elements: [{ type: "text", text: "Fifth" }] },
            ],
          },
        ],
      },
    ],
  }) === "  4. Fourth\n     continued\n  5. Fifth",
);
check(
  "rich-list indentation is clamped to Slack's bounded range",
  slackDisplayText({
    text: "fallback",
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 999_999,
            elements: [
              { type: "rich_text_section", elements: [{ type: "text", text: "Bounded" }] },
            ],
          },
        ],
      },
    ],
  }) === `${"  ".repeat(8)}▪ Bounded`,
);
let deeplyNestedRichText = { type: "text", text: "bottom" };
for (let depth = 0; depth < 12_000; depth += 1) {
  deeplyNestedRichText = { type: "rich_text_section", elements: [deeplyNestedRichText] };
}
check(
  "pathological rich text falls back without overflowing the stack",
  slackDisplayText({
    text: "safe :basketball: fallback",
    blocks: [{ type: "rich_text", elements: [deeplyNestedRichText] }],
  }) === "safe 🏀 fallback",
);

// --- conversations: normalize, paginate, cache, clone ---------------------
const listed = await service.listConversations();
check("conversation list normalizes channel title", listed.conversations[0]?.title === "#eng");
check("conversation list resolves DM peer title/unread count", listed.conversations[1]?.title === "@Ada" && listed.conversations[1]?.unreadCount === 2);
check("conversation list exposes DM peer avatar (the icon is the pfp)", listed.conversations[1]?.avatarUrl === "https://example.test/ada.png");
check("conversation list gives a channel no avatar (# glyph, not a pfp)", listed.conversations[0]?.avatarUrl === null);
check("conversation list passes the Slack continuation cursor through", listed.nextCursor === "next-page");
check("conversation list calls bounded users.conversations", calls[0]?.method === "users.conversations" && calls[0]?.params?.limit === 100);
await service.listConversations();
check("identical conversation list is served from TTL cache", calls.filter((c) => c.method === "users.conversations").length === 1);
listed.conversations[0].title = "mutated by caller";
const listedAgain = await service.listConversations();
check("cache results are cloned before return", listedAgain.conversations[0]?.title === "#eng");
clock += 101;
await service.listConversations();
check("expired conversation cache refreshes", calls.filter((c) => c.method === "users.conversations").length === 2);

// --- exact metadata: an opened notification need not be on a listed page ---
{
  let metadataClock = 0;
  let name = "abc-roadmaps";
  const metadataCalls = [];
  const metadataService = createSlackMessageService({
    now: () => metadataClock,
    config: { conversationTtlMs: 100, maxConversationIndex: 2 },
    api: async (method, params) => {
      metadataCalls.push({ method, params });
      if (method === "users.conversations") {
        return { ok: true, channels: [{ id: "CFIRST", name: "first" }], response_metadata: { next_cursor: "next" } };
      }
      if (method === "conversations.info") {
        return { ok: true, channel: { id: params.channel, name, is_private: true } };
      }
      if (method === "conversations.history" || method === "conversations.replies") return { ok: true, messages: [] };
      throw new Error(`unexpected ${method}`);
    },
  });
  await metadataService.listConversations();
  const exact = await metadataService.getConversation("CROADMAPS");
  check("exact metadata resolves an off-page destination without paging the workspace",
    exact.id === "CROADMAPS" && exact.title === "#abc-roadmaps" && exact.isPrivate &&
      metadataCalls.filter((call) => call.method === "users.conversations").length === 1 &&
      metadataCalls.filter((call) => call.method === "conversations.info").length === 1);
  exact.title = "caller mutation";
  const hit = await metadataService.getConversation("CROADMAPS");
  check("exact metadata is cloned and reuses the conversation cache",
    hit.title === "#abc-roadmaps" && metadataCalls.length === 2);
  name = "renamed-roadmaps";
  const fresh = await metadataService.getConversation("CROADMAPS", { fresh: true });
  check("fresh exact metadata updates a renamed channel", fresh.title === "#renamed-roadmaps");
  metadataClock += 101;
  const afterExpiry = await metadataService.getHistory("CROADMAPS");
  const threadAfterExpiry = await metadataService.getThread("CROADMAPS", "1700000001.000002");
  check("timeline metadata keeps the learned channel name after conversation TTL expiry",
    afterExpiry.conversation.title === "#renamed-roadmaps" &&
      threadAfterExpiry.conversation.title === "#renamed-roadmaps" &&
      metadataCalls.filter((call) => call.method === "conversations.info").length === 2);
  await metadataService.getConversation("CROADMAPS");
  check("expired exact metadata refreshes from Slack",
    metadataCalls.filter((call) => call.method === "conversations.info").length === 3);
  await metadataService.getConversation("CSECOND");
  await metadataService.getConversation("CTHIRD");
  check("exact metadata shares the bounded conversation index", metadataService.stats().conversations === 2);
  const beforeInvalid = metadataCalls.length;
  const invalid = await metadataService.getConversation("invalid-id").catch((error) => error);
  check("exact metadata validates IDs before Slack",
    invalid.status === 400 && metadataCalls.length === beforeInvalid);
}

{
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let metadataCalls = 0;
  const metadataService = createSlackMessageService({
    viewerId: "UOLD",
    api: async (_method, params, transportContext) => {
      metadataCalls += 1;
      if (transportContext?.token === "old") await gate;
      return { ok: true, channel: { id: params.channel, name: transportContext?.token || "unknown" } };
    },
  });
  const first = metadataService.getConversation("CROADMAPS", {}, { token: "old" }).catch((error) => error);
  const joined = metadataService.getConversation("CROADMAPS", {}, { token: "old" }).catch((error) => error);
  check("concurrent exact metadata reads share one conversations.info", metadataCalls === 1);
  metadataService.setViewerId("UNEW");
  const current = await metadataService.getConversation("CROADMAPS", {}, { token: "new" });
  release();
  const oldResults = await Promise.all([first, joined]);
  const cached = await metadataService.getConversation("CROADMAPS", {}, { token: "new" });
  check("late exact metadata cannot repopulate or escape into the next identity",
    oldResults.every((result) => result.code === "slack_identity_changed") &&
      current.title === "#new" && cached.title === "#new" && metadataCalls === 2);
}

{
  const wrong = createSlackMessageService({ api: async () => ({ ok: true, channel: { id: "COTHER", name: "wrong" } }) });
  const result = await wrong.getConversation("CROADMAPS").catch((error) => error);
  check("exact metadata rejects a mismatched Slack response without caching it",
    result.code === "invalid_slack_response" && wrong.stats().conversations === 0);
}

// --- channel history: chronological messages, cache, activity cursor -------
const history = await service.getHistory("C123", { limit: 50 });
const latestHistoryCall = calls.filter((call) => call.method === "conversations.history").at(-1);
check("history calls conversations.history with the selected channel", latestHistoryCall?.params?.channel === "C123");
check(
  "history messages are chronological",
  history.messages.map((m) => m.ts).join(",") === "1700000001.000002,1700000002.000003",
);
check("history hydrates author names from bounded users.info lookups", history.messages[0]?.author?.name === "Grace" && history.messages[1]?.author?.name === "Lin");
check(
  "history resolves rich mentions, user groups, entities, and standard emoji",
  history.messages[1]?.text === "second <@U4> <!subteam^S1> :wave: &amp; done" &&
    history.messages[1]?.displayText === "second @Mina @platform 👋 & done" &&
    JSON.stringify(history.messages[1]?.displayMentions) === JSON.stringify([
      { start: 7, end: 12, kind: "user", id: "U4" },
      { start: 13, end: 22, kind: "usergroup", id: "S1" },
    ]),
);
check(
  "history resolves a bare Slack user-group id through one bounded directory read",
  calls.filter((call) => call.method === "usergroups.list").length === 1,
);

let missingUserGroupScopeCalls = 0;
const missingUserGroupScopeService = createSlackMessageService({
  now: () => clock,
  api: async (method) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000090.000001", text: "Hello <!subteam^S404>" }],
      };
    }
    if (method === "usergroups.list") {
      missingUserGroupScopeCalls += 1;
      return { ok: false, error: "missing_scope" };
    }
    throw new Error(`unexpected method ${method}`);
  },
});
const missingScopeFirst = await missingUserGroupScopeService.getHistory("C123", { fresh: true });
const missingScopeSecond = await missingUserGroupScopeService.getHistory("C123", { fresh: true });
check(
  "missing usergroups:read degrades to @group and backs off the optional lookup",
  missingScopeFirst.messages[0]?.displayText === "Hello @group" &&
    missingScopeSecond.messages[0]?.displayText === "Hello @group" &&
    missingUserGroupScopeCalls === 1,
);

let markSlowUserGroupStarted;
let markSlowUserGroupAborted;
const slowUserGroupStarted = new Promise((resolve) => {
  markSlowUserGroupStarted = resolve;
});
const slowUserGroupAborted = new Promise((resolve) => {
  markSlowUserGroupAborted = resolve;
});
let slowUserGroupCalls = 0;
let slowUserGroupSignal = null;
const boundedUserGroupService = createSlackMessageService({
  api: async (method, _params, transportContext) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000091.000001", text: "History <!subteam^SSLOW>" }],
      };
    }
    if (method === "conversations.replies") {
      return {
        ok: true,
        messages: [{ ts: "1700000092.000001", text: "Thread <!subteam^SSLOW>" }],
      };
    }
    if (method === "usergroups.list") {
      slowUserGroupCalls += 1;
      slowUserGroupSignal = transportContext?.signal || null;
      markSlowUserGroupStarted();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          markSlowUserGroupAborted();
          reject(slowUserGroupSignal?.reason || new Error("user-group lookup aborted"));
        };
        if (slowUserGroupSignal?.aborted) onAbort();
        else slowUserGroupSignal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: {
    userGroupEnrichmentBudgetMs: 5,
    userGroupLookupTimeoutMs: 25,
  },
});
const boundedUserGroupReads = Promise.all([
  boundedUserGroupService.getHistory("C124"),
  boundedUserGroupService.getThread("C125", "1700000092.000001"),
]);
await slowUserGroupStarted;
let boundedUserGroupGuard;
const boundedUserGroupOutcome = await Promise.race([
  boundedUserGroupReads.then((pages) => ({ pages })),
  new Promise((resolve) => {
    boundedUserGroupGuard = setTimeout(() => resolve({ timedOut: true }), 250);
  }),
]);
clearTimeout(boundedUserGroupGuard);
let slowUserGroupAbortGuard;
const slowUserGroupAbortOutcome = await Promise.race([
  slowUserGroupAborted.then(() => "aborted"),
  new Promise((resolve) => {
    slowUserGroupAbortGuard = setTimeout(() => resolve("timed-out"), 250);
  }),
]);
clearTimeout(slowUserGroupAbortGuard);
await new Promise((resolve) => setImmediate(resolve));
check(
  "slow user-group enrichment is shared, fail-open, and transport-bounded for history and thread",
  !boundedUserGroupOutcome.timedOut &&
    boundedUserGroupOutcome.pages?.[0]?.messages[0]?.displayText === "History @group" &&
    boundedUserGroupOutcome.pages?.[1]?.root?.displayText === "Thread @group" &&
    slowUserGroupCalls === 1 &&
    slowUserGroupSignal instanceof AbortSignal &&
    slowUserGroupAbortOutcome === "aborted" &&
    boundedUserGroupService.stats().userGroupInFlight === 0,
  JSON.stringify({
    timedOut: boundedUserGroupOutcome.timedOut,
    calls: slowUserGroupCalls,
    abort: slowUserGroupAbortOutcome,
    stats: boundedUserGroupService.stats(),
  }),
);
const postTimeoutUserGroupPage = await boundedUserGroupService.getHistory(
  "C127",
  { fresh: true },
);
check(
  "a late user-group timeout backs off later timelines instead of restarting the workspace lookup",
  postTimeoutUserGroupPage.messages[0]?.displayText === "History @group" &&
    slowUserGroupCalls === 1 &&
    boundedUserGroupService.stats().userGroupInFlight === 0,
  JSON.stringify({
    text: postTimeoutUserGroupPage.messages[0]?.displayText,
    calls: slowUserGroupCalls,
    stats: boundedUserGroupService.stats(),
  }),
);

let releaseDirectoryTimelineGroups;
let markDirectoryTimelineGroupsStarted;
const directoryTimelineGroupsStarted = new Promise((resolve) => {
  markDirectoryTimelineGroupsStarted = resolve;
});
const directoryTimelineGroupsGate = new Promise((resolve) => {
  releaseDirectoryTimelineGroups = resolve;
});
let directoryTimelineGroupCalls = 0;
const sharedDirectoryTimelineService = createSlackMessageService({
  api: async (method) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000093.000001", text: "Shared <!subteam^SSHARED>" }],
      };
    }
    if (method === "users.list") return { ok: true, members: [] };
    if (method === "emoji.list") return { ok: true, emoji: {} };
    if (method === "usergroups.list") {
      directoryTimelineGroupCalls += 1;
      markDirectoryTimelineGroupsStarted();
      await directoryTimelineGroupsGate;
      return {
        ok: true,
        usergroups: [{ id: "SSHARED", handle: "shared", name: "Shared team" }],
      };
    }
    throw new Error(`unexpected method ${method}`);
  },
});
const directoryTimelineReads = Promise.all([
  sharedDirectoryTimelineService.getDirectory({ fresh: true }),
  sharedDirectoryTimelineService.getHistory("C126", { fresh: true }),
]);
await directoryTimelineGroupsStarted;
await new Promise((resolve) => setImmediate(resolve));
const callsBeforeDirectoryTimelineRelease = directoryTimelineGroupCalls;
releaseDirectoryTimelineGroups();
const [sharedDirectory, sharedTimeline] = await directoryTimelineReads;
check(
  "a cold directory and timeline share one whole-workspace user-group lookup",
  callsBeforeDirectoryTimelineRelease === 1 &&
    directoryTimelineGroupCalls === 1 &&
    sharedDirectory.userGroups[0]?.handle === "shared" &&
    sharedTimeline.messages[0]?.displayText === "Shared @shared",
  JSON.stringify({
    callsBeforeRelease: callsBeforeDirectoryTimelineRelease,
    calls: directoryTimelineGroupCalls,
    directory: sharedDirectory.userGroups,
    timeline: sharedTimeline.messages[0]?.displayText,
  }),
);
check("history carries reaction count and viewer membership", history.messages[1]?.reactions?.[0]?.count === 2 && history.messages[1]?.reactions?.[0]?.mine === true);
check("history carries the reaction's Unicode display without changing its Slack name", history.messages[1]?.reactions?.[0]?.display === "👍" && history.messages[1]?.reactions?.[0]?.name === "thumbsup");
check(
  "history carries reactor IDs for display-name resolution",
  JSON.stringify(history.messages[1]?.reactions?.[0]?.userIds) === JSON.stringify(["U1", "U2"]),
  JSON.stringify(history.messages[1]?.reactions?.[0]),
);
check(
  "history carries the bounded public file contract without authenticated URLs",
  history.messages[1]?.files?.length === 1 &&
    history.messages[1].files[0]?.id === rawImageFile.id &&
    history.messages[1]?.filesTruncated === false &&
    !JSON.stringify(history.messages[1].files).includes("files.slack.test"),
  JSON.stringify(history.messages[1]?.files),
);
check("history carries Slack cursor", history.nextCursor === "older-history");
check("history exposes selected conversation metadata from the list cache", history.conversation?.title === "#eng");
check("history updates a bounded cached activity cursor", service.getCachedActivityTs("C123") === 1_700_000_002_000);
await service.getHistory("C123", { limit: 50 });
check("identical history is served from TTL cache", calls.filter((c) => c.method === "conversations.history").length === 1);
clock += 101;
const historyCallsBeforeStalePeek = calls.filter((c) => c.method === "conversations.history").length;
const staleHistory = service.peekHistory("C123", { limit: 50 });
check(
  "expired history remains available to a bounded cache-only peek without calling Slack",
  staleHistory?.messages?.[0]?.text === "first" &&
    calls.filter((c) => c.method === "conversations.history").length === historyCallsBeforeStalePeek,
);
staleHistory.messages[0].text = "caller mutation";
check(
  "cache-only history pages are cloned and keyed by the exact page shape",
  service.peekHistory("C123", { limit: 50 })?.messages?.[0]?.text === "first" &&
    service.peekHistory("C123", { limit: 49 }) === null &&
    service.peekHistory("C999", { limit: 50 }) === null,
);
await service.getHistory("C123", { limit: 50, fresh: true });
check(
  "an authoritative history read replaces the stale page",
  calls.filter((c) => c.method === "conversations.history").length === historyCallsBeforeStalePeek + 1,
);

// --- read cursor: monotonic Slack sync without invalidating message bodies --
const markWritesBefore = writeCalls.filter((call) => call.method === "conversations.mark").length;
const markedRead = await service.markConversationRead({
  conversationId: "C123",
  ts: "1700000002.000003",
});
const markInfoCall = calls.filter((call) => call.method === "conversations.info").at(-1);
const markWriteCall = writeCalls.filter((call) => call.method === "conversations.mark").at(-1);
check(
  "mark read verifies Slack's cursor then writes the exact visible timestamp",
  markedRead.changed === true &&
    markInfoCall?.params?.channel === "C123" &&
    markWriteCall?.params?.channel === "C123" &&
    markWriteCall?.params?.ts === "1700000002.000003",
);
check(
  "mark read retains the authoritative timeline cache",
  service.peekHistory("C123", { limit: 50 })?.messages?.at(-1)?.ts === "1700000002.000003",
);
const olderRead = await service.markConversationRead({
  conversationId: "C123",
  ts: "1700000001.000002",
});
check(
  "an older read receipt never moves Slack's cursor backwards",
  olderRead.changed === false &&
    writeCalls.filter((call) => call.method === "conversations.mark").length === markWritesBefore + 1,
);

// --- thread read cursor: subscriptions.thread.mark, never the channel cursor --
const channelMarksBeforeThread = writeCalls.filter((c) => c.method === "conversations.mark").length;
const threadMarked = await service.markThreadRead({
  conversationId: "C123",
  threadTs: "1700000001.000001",
  ts: "1700000002.000003",
});
const threadMarkCall = writeCalls.filter((c) => c.method === "subscriptions.thread.mark").at(-1);
check(
  "thread read writes the thread's own cursor and never touches the channel cursor",
  threadMarked.ok === true &&
    threadMarked.changed === true &&
    threadMarkCall?.params?.channel === "C123" &&
    threadMarkCall?.params?.thread_ts === "1700000001.000001" &&
    threadMarkCall?.params?.ts === "1700000002.000003" &&
    threadMarkCall?.params?.read === true &&
    writeCalls.filter((c) => c.method === "conversations.mark").length === channelMarksBeforeThread,
);
const threadWritesBeforeOlder = writeCalls.filter(
  (c) => c.method === "subscriptions.thread.mark",
).length;
const olderThreadRead = await service.markThreadRead({
  conversationId: "C123",
  threadTs: "1700000001.000001",
  ts: "1700000001.000002",
});
check(
  "an older thread receipt never moves the thread cursor backwards or re-writes Slack",
  olderThreadRead.changed === false &&
    olderThreadRead.ts === "1700000002.000003" &&
    writeCalls.filter((c) => c.method === "subscriptions.thread.mark").length ===
      threadWritesBeforeOlder,
);
const unsubThreadMarked = await service.markThreadRead({
  conversationId: "C123",
  threadTs: "1700000009.000009",
  ts: "1700000009.000010",
});
check(
  "an unsubscribed thread (message_not_found) is a benign no-op, not a failure",
  unsubThreadMarked.ok === true &&
    unsubThreadMarked.changed === false &&
    unsubThreadMarked.noSubscription === true,
);
let productionShapeThreadParams = null;
const productionShapeThreadService = createSlackMessageService({
  viewerId: "U1",
  api: async (method) => {
    throw new Error(`unexpected read method ${method}`);
  },
  writeApi: async (method, params) => {
    productionShapeThreadParams = params;
    const error = new Error(`Slack ${method} rejected a missing subscription.`);
    error.code = "message_not_found";
    throw error;
  },
});
const productionShapeNoSubscription = await productionShapeThreadService.markThreadRead({
  conversationId: "C123",
  threadTs: "1700000010.000010",
  ts: "1700000010.000011",
});
check(
  "a production-shaped message_not_found is the same benign thread no-op",
  productionShapeNoSubscription.ok === true &&
    productionShapeNoSubscription.changed === false &&
    productionShapeNoSubscription.noSubscription === true &&
    productionShapeThreadParams?.read === true,
);
const badThreadRead = await service
  .markThreadRead({ conversationId: "C123", threadTs: "nope", ts: "1700000002.000003" })
  .then(() => null)
  .catch((error) => error);
check(
  "thread read rejects an invalid thread timestamp before any Slack write",
  badThreadRead?.code === "invalid_thread_ts",
);

// --- thread cursor seeded from a subscribed root's last_read (getThread) ----
// conversations.replies carries the viewer's own thread cursor as the ROOT's
// `last_read` on a subscribed thread. A receipt for a reply opened mid-thread
// (a search hit, a notification) must never move Slack's cursor back over
// replies already read in another client, so getThread seeds markThreadRead's
// backstop with max(recorded, last_read) — only from a current read.
{
  const seedChannel = "C700";
  const replyTs = (rootTs, n) => `${rootTs.split(".")[0]}.00000${n}`;
  const threadFixture = (rootTs, rootExtra = {}, replyExtra = {}) => [
    {
      ts: rootTs,
      thread_ts: rootTs,
      user: "U3",
      text: "root",
      reply_count: 3,
      subscribed: true,
      latest_reply: replyTs(rootTs, 7),
      ...rootExtra,
    },
    { ts: replyTs(rootTs, 3), thread_ts: rootTs, user: "U4", text: "reply three", ...replyExtra },
    { ts: replyTs(rootTs, 5), thread_ts: rootTs, user: "U4", text: "reply five" },
    { ts: replyTs(rootTs, 7), thread_ts: rootTs, user: "U4", text: "reply seven" },
  ];
  const seedPayloads = new Map();
  const seedWrites = [];
  let seedRepliesGate = null;
  const seedService = createSlackMessageService({
    viewerId: "U1",
    api: async (method, params) => {
      if (method === "conversations.replies") {
        if (seedRepliesGate && params.ts === seedRepliesGate.threadTs) {
          seedRepliesGate.signal();
          await seedRepliesGate.gate;
        }
        return { ok: true, messages: seedPayloads.get(params.ts) || [] };
      }
      if (method === "users.info") {
        return { ok: true, user: { id: params.user, profile: { display_name: params.user } } };
      }
      throw new Error(`unexpected read method ${method}`);
    },
    writeApi: async (method, params) => {
      if (method !== "subscriptions.thread.mark") throw new Error(`unexpected write ${method}`);
      seedWrites.push(params);
      return { ok: true };
    },
  });
  const seedMarks = (threadTs) => seedWrites.filter((write) => write.thread_ts === threadTs);
  const markSeedThread = (threadTs, ts) =>
    seedService.markThreadRead({ conversationId: seedChannel, threadTs, ts });

  const seededRoot = "1700000100.000001";
  const seededLastRead = replyTs(seededRoot, 5);
  seedPayloads.set(seededRoot, threadFixture(seededRoot, { last_read: seededLastRead }));
  const seededThread = await seedService.getThread(seedChannel, seededRoot, { fresh: true });
  const belowSeed = await markSeedThread(seededRoot, replyTs(seededRoot, 3));
  check(
    "a subscribed root's last_read seeds the thread cursor: an older receipt makes no subscriptions.thread.mark",
    seededThread.replies?.length === 3 &&
      belowSeed.ok === true &&
      belowSeed.changed === false &&
      belowSeed.ts === seededLastRead &&
      seedMarks(seededRoot).length === 0,
    JSON.stringify({ belowSeed, writes: seedMarks(seededRoot) }),
  );
  const atSeed = await markSeedThread(seededRoot, seededLastRead);
  check(
    "a receipt AT the seeded last_read is the same no-op and reports that cursor",
    atSeed.ok === true &&
      atSeed.changed === false &&
      atSeed.ts === seededLastRead &&
      seedMarks(seededRoot).length === 0,
    JSON.stringify({ atSeed, writes: seedMarks(seededRoot) }),
  );
  const aboveSeed = await markSeedThread(seededRoot, replyTs(seededRoot, 7));
  check(
    "a receipt past the seeded last_read still marks the thread through that reply",
    aboveSeed.ok === true &&
      aboveSeed.changed === true &&
      aboveSeed.ts === replyTs(seededRoot, 7) &&
      seedMarks(seededRoot).length === 1 &&
      seedMarks(seededRoot)[0].ts === replyTs(seededRoot, 7) &&
      seedMarks(seededRoot)[0].read === true,
    JSON.stringify({ aboveSeed, writes: seedMarks(seededRoot) }),
  );

  const unseededRoot = "1700000200.000001";
  seedPayloads.set(unseededRoot, threadFixture(unseededRoot));
  await seedService.getThread(seedChannel, unseededRoot, { fresh: true });
  const unseededMark = await markSeedThread(unseededRoot, replyTs(unseededRoot, 3));
  check(
    "a root without last_read seeds nothing: the first receipt marks exactly as before",
    unseededMark.changed === true &&
      unseededMark.ts === replyTs(unseededRoot, 3) &&
      seedMarks(unseededRoot).length === 1,
    JSON.stringify({ unseededMark, writes: seedMarks(unseededRoot) }),
  );

  const invalidSeedRoot = "1700000300.000001";
  seedPayloads.set(invalidSeedRoot, threadFixture(invalidSeedRoot, { last_read: "not-a-timestamp" }));
  await seedService.getThread(seedChannel, invalidSeedRoot, { fresh: true });
  const invalidSeedMark = await markSeedThread(invalidSeedRoot, replyTs(invalidSeedRoot, 3));
  const replyOnlyRoot = "1700000400.000001";
  // Only the root carries the viewer's thread cursor; a last_read on a reply
  // (never sent by Slack) is not one.
  seedPayloads.set(
    replyOnlyRoot,
    threadFixture(replyOnlyRoot, {}, { last_read: replyTs(replyOnlyRoot, 7) }),
  );
  await seedService.getThread(seedChannel, replyOnlyRoot, { fresh: true });
  const replyOnlyMark = await markSeedThread(replyOnlyRoot, replyTs(replyOnlyRoot, 5));
  check(
    "an invalid root last_read, or one carried only by a reply, seeds nothing",
    invalidSeedMark.changed === true &&
      seedMarks(invalidSeedRoot).length === 1 &&
      replyOnlyMark.changed === true &&
      seedMarks(replyOnlyRoot).length === 1,
    JSON.stringify({ invalidSeedMark, replyOnlyMark }),
  );

  const loweringRoot = "1700000500.000001";
  await markSeedThread(loweringRoot, replyTs(loweringRoot, 9));
  seedPayloads.set(loweringRoot, threadFixture(loweringRoot, { last_read: replyTs(loweringRoot, 5) }));
  await seedService.getThread(seedChannel, loweringRoot, { fresh: true });
  const belowRecorded = await markSeedThread(loweringRoot, replyTs(loweringRoot, 7));
  check(
    "an older upstream last_read never lowers a newer recorded thread cursor",
    belowRecorded.changed === false &&
      belowRecorded.ts === replyTs(loweringRoot, 9) &&
      seedMarks(loweringRoot).length === 1,
    JSON.stringify({ belowRecorded, writes: seedMarks(loweringRoot) }),
  );

  const raisingRoot = "1700000550.000001";
  await markSeedThread(raisingRoot, replyTs(raisingRoot, 3));
  seedPayloads.set(raisingRoot, threadFixture(raisingRoot, { last_read: replyTs(raisingRoot, 7) }));
  await seedService.getThread(seedChannel, raisingRoot, { fresh: true });
  const belowRaised = await markSeedThread(raisingRoot, replyTs(raisingRoot, 5));
  check(
    "a newer upstream last_read raises a lower recorded thread cursor (max of the two)",
    belowRaised.changed === false &&
      belowRaised.ts === replyTs(raisingRoot, 7) &&
      seedMarks(raisingRoot).length === 1,
    JSON.stringify({ belowRaised, writes: seedMarks(raisingRoot) }),
  );

  // A read that straddles an identity change must not seed the NEXT Slack
  // user's cursor with the previous user's last_read.
  const staleRoot = "1700000600.000001";
  seedPayloads.set(staleRoot, threadFixture(staleRoot, { last_read: replyTs(staleRoot, 7) }));
  let signalStaleReplies;
  let releaseStaleReplies;
  const staleRepliesStarted = new Promise((resolve) => {
    signalStaleReplies = resolve;
  });
  seedRepliesGate = {
    threadTs: staleRoot,
    signal: () => signalStaleReplies(),
    gate: new Promise((resolve) => {
      releaseStaleReplies = resolve;
    }),
  };
  const staleThreadRead = seedService
    .getThread(seedChannel, staleRoot, { fresh: true })
    .then(() => null, (error) => error);
  await staleRepliesStarted;
  seedService.setViewerId("U2");
  releaseStaleReplies();
  const staleThreadError = await staleThreadRead;
  seedRepliesGate = null;
  const cursorsAfterStaleRead = seedService.stats().threadReadCursors;
  const afterIdentityMark = await markSeedThread(staleRoot, replyTs(staleRoot, 3));
  check(
    "a thread read that straddles an identity change seeds nothing for the next Slack user",
    staleThreadError?.code === "slack_identity_changed" &&
      cursorsAfterStaleRead === 0 &&
      afterIdentityMark.changed === true &&
      afterIdentityMark.ts === replyTs(staleRoot, 3) &&
      seedMarks(staleRoot).length === 1,
    JSON.stringify({
      staleThreadError: staleThreadError?.code,
      cursorsAfterStaleRead,
      afterIdentityMark,
    }),
  );
}

// --- conversations.mark on a channel the viewer never joined ---------------
// Message search reaches public channels the viewer is not in. Their
// conversations.info has no last_read and conversations.mark answers
// not_in_channel: a benign no-op that records no cursor. Every other mark
// error still rejects.
{
  const notMemberTs = "1700000800.000005";
  const notMemberInfoCalls = [];
  const notMemberWrites = [];
  let notMemberMarkError = "not_in_channel";
  // A rejection becomes a failed check, not a crash that skips the rest.
  const settleMark = (promise) =>
    promise.catch((error) => ({ rejected: error?.slackError || error?.code || String(error) }));
  const notMemberService = createSlackMessageService({
    viewerId: "U1",
    api: async (method, params) => {
      if (method !== "conversations.info") throw new Error(`unexpected read method ${method}`);
      notMemberInfoCalls.push(params.channel);
      return {
        ok: true,
        channel: {
          id: params.channel,
          name: "public-elsewhere",
          is_channel: true,
          is_member: false,
          latest: { ts: "1700000800.000009" },
        },
      };
    },
    writeApi: async (method, params) => {
      if (method !== "conversations.mark") throw new Error(`unexpected write ${method}`);
      notMemberWrites.push(params);
      return notMemberMarkError ? { ok: false, error: notMemberMarkError } : { ok: true };
    },
  });
  const notMemberRead = await settleMark(
    notMemberService.markConversationRead({ conversationId: "C800", ts: notMemberTs }),
  );
  check(
    "conversations.mark not_in_channel (a public channel never joined) resolves as a benign no-op",
    isDeepStrictEqual(notMemberRead, {
      ok: true,
      conversationId: "C800",
      ts: notMemberTs,
      changed: false,
      notMember: true,
    }) &&
      notMemberWrites.length === 1 &&
      notMemberWrites[0].channel === "C800" &&
      notMemberWrites[0].ts === notMemberTs &&
      notMemberService.stats().readCursors === 0,
    JSON.stringify({ notMemberRead, readCursors: notMemberService.stats().readCursors }),
  );
  const olderAfterNotMember = await settleMark(
    notMemberService.markConversationRead({ conversationId: "C800", ts: "1700000800.000003" }),
  );
  check(
    "a not_in_channel receipt records no cursor: a later, even older, receipt verifies and writes again",
    olderAfterNotMember.notMember === true &&
      olderAfterNotMember.changed === false &&
      notMemberInfoCalls.filter((channel) => channel === "C800").length === 2 &&
      notMemberWrites.length === 2 &&
      notMemberWrites[1].ts === "1700000800.000003",
    JSON.stringify({ olderAfterNotMember, notMemberWrites }),
  );
  notMemberMarkError = null;
  const joinedRead = await settleMark(
    notMemberService.markConversationRead({ conversationId: "C800", ts: "1700000800.000004" }),
  );
  check(
    "once conversations.mark succeeds (channel joined) the receipt writes and records the cursor",
    joinedRead.changed === true &&
      joinedRead.ts === "1700000800.000004" &&
      !("notMember" in joinedRead) &&
      notMemberWrites.length === 3 &&
      notMemberService.stats().readCursors === 1,
    JSON.stringify({ joinedRead, readCursors: notMemberService.stats().readCursors }),
  );
  for (const [channel, otherError] of [
    ["C801", "channel_not_found"],
    ["C802", "ratelimited"],
  ]) {
    notMemberMarkError = otherError;
    const otherMarkError = await notMemberService
      .markConversationRead({ conversationId: channel, ts: notMemberTs })
      .then(
        (value) => ({ resolved: value }),
        (error) => error,
      );
    check(
      `conversations.mark ${otherError} still rejects (only not_in_channel is benign)`,
      otherMarkError instanceof Error &&
        otherMarkError.slackError === otherError &&
        notMemberWrites.at(-1)?.channel === channel,
      JSON.stringify(otherMarkError?.resolved ?? { code: otherMarkError?.code, slackError: otherMarkError?.slackError }),
    );
  }

  // The production transport throws (SlackApiError carries the Slack error as
  // `code`) rather than resolving {ok:false}; both shapes classify the same.
  let thrownMarkCode = "not_in_channel";
  const thrownShapeService = createSlackMessageService({
    viewerId: "U1",
    api: async (method, params) => {
      if (method !== "conversations.info") throw new Error(`unexpected read method ${method}`);
      return { ok: true, channel: { id: params.channel, is_member: false } };
    },
    writeApi: async (method) => {
      const error = new Error(`Slack ${method} failed: ${thrownMarkCode}`);
      error.code = thrownMarkCode;
      throw error;
    },
  });
  const thrownNotMember = await settleMark(
    thrownShapeService.markConversationRead({ conversationId: "C803", ts: notMemberTs }),
  );
  thrownMarkCode = "ratelimited";
  const thrownOther = await thrownShapeService
    .markConversationRead({ conversationId: "C803", ts: notMemberTs })
    .then(
      (value) => ({ resolved: value }),
      (error) => error,
    );
  check(
    "a production-shaped thrown not_in_channel is the same no-op; a thrown ratelimited still rejects",
    thrownNotMember.ok === true &&
      thrownNotMember.changed === false &&
      thrownNotMember.notMember === true &&
      thrownShapeService.stats().readCursors === 0 &&
      thrownOther instanceof Error &&
      thrownOther.code === "ratelimited",
    JSON.stringify({ thrownNotMember, thrownOther: thrownOther?.resolved ?? thrownOther?.code }),
  );

  // An identity change while that not_in_channel write is in flight signals a
  // refresh, never a stale no-op answer for the previous Slack user.
  let signalGatedMark;
  let releaseGatedMark;
  const gatedMarkStarted = new Promise((resolve) => {
    signalGatedMark = resolve;
  });
  const gatedMark = new Promise((resolve) => {
    releaseGatedMark = resolve;
  });
  const gatedNotMemberService = createSlackMessageService({
    viewerId: "UA",
    api: async (method, params) => {
      if (method !== "conversations.info") throw new Error(`unexpected read method ${method}`);
      return { ok: true, channel: { id: params.channel, is_member: false } };
    },
    writeApi: async () => {
      signalGatedMark();
      await gatedMark;
      return { ok: false, error: "not_in_channel" };
    },
  });
  const straddledNotMember = gatedNotMemberService
    .markConversationRead({ conversationId: "C804", ts: notMemberTs })
    .then(
      (value) => ({ resolved: value }),
      (error) => error,
    );
  await gatedMarkStarted;
  gatedNotMemberService.setViewerId("UB");
  releaseGatedMark();
  const straddledNotMemberResult = await straddledNotMember;
  check(
    "a not_in_channel answer that straddles an identity change rejects slack_identity_changed",
    straddledNotMemberResult?.code === "slack_identity_changed",
    JSON.stringify(straddledNotMemberResult?.resolved ?? straddledNotMemberResult?.code),
  );
}

let concurrentReadCursor = "1700000000.000000";
let concurrentInfoCalls = 0;
const concurrentReadWrites = [];
let releaseOlderReadWrite;
let signalOlderReadWrite;
const olderReadWriteStarted = new Promise((resolve) => {
  signalOlderReadWrite = resolve;
});
const olderReadWriteGate = new Promise((resolve) => {
  releaseOlderReadWrite = resolve;
});
const concurrentReadService = createSlackMessageService({
  api: async (method, params) => {
    if (method !== "conversations.info") throw new Error(`unexpected method ${method}`);
    concurrentInfoCalls += 1;
    return {
      ok: true,
      channel: { id: params.channel, last_read: concurrentReadCursor },
    };
  },
  writeApi: async (method, params) => {
    if (method !== "conversations.mark") throw new Error(`unexpected method ${method}`);
    if (params.ts === "1700000001.000001") {
      signalOlderReadWrite();
      await olderReadWriteGate;
    }
    concurrentReadCursor = params.ts;
    concurrentReadWrites.push(params.ts);
    return { ok: true };
  },
});
const concurrentOlderRead = concurrentReadService.markConversationRead({
  conversationId: "C123",
  ts: "1700000001.000001",
});
await olderReadWriteStarted;
concurrentReadService.refreshConnection();
const concurrentNewerRead = concurrentReadService.markConversationRead({
  conversationId: "C123",
  ts: "1700000002.000002",
});
await Promise.resolve();
const newerWaitedForOlder = concurrentInfoCalls === 1;
releaseOlderReadWrite();
await Promise.all([concurrentOlderRead, concurrentNewerRead]);
check(
  "concurrent read receipts stay serialized across a same-identity reconnect",
  newerWaitedForOlder &&
    concurrentReadCursor === "1700000002.000002" &&
    concurrentReadWrites.join(",") === "1700000001.000001,1700000002.000002",
  JSON.stringify({ concurrentInfoCalls, concurrentReadCursor, concurrentReadWrites }),
);
const infoCallsBeforeInvalidRead = calls.filter((call) => call.method === "conversations.info").length;
let invalidReadError = null;
try {
  await service.markConversationRead({ conversationId: "C123", ts: "not-a-timestamp" });
} catch (error) {
  invalidReadError = error;
}
check(
  "invalid read timestamps fail before a Slack request",
  invalidReadError?.code === "invalid_message_ts" &&
    calls.filter((call) => call.method === "conversations.info").length === infoCallsBeforeInvalidRead,
);

let boundedStaleClock = 0;
let boundedStaleReads = 0;
const boundedStaleService = createSlackMessageService({
  now: () => boundedStaleClock,
  config: { historyTtlMs: 10, timelineStaleGraceMs: 20 },
  api: async (method) => {
    if (method === "conversations.history") {
      boundedStaleReads += 1;
      return { ok: true, messages: [] };
    }
    throw new Error(`unexpected bounded-stale method ${method}`);
  },
});
await boundedStaleService.getHistory("C123");
boundedStaleClock = 29;
const withinStaleGrace = boundedStaleService.peekHistory("C123");
boundedStaleClock = 30;
check(
  "cache-only history expires at the bounded stale grace",
  withinStaleGrace?.messages?.length === 0 &&
    boundedStaleService.peekHistory("C123") === null &&
    boundedStaleReads === 1,
);

// --- directory: users, groups, custom emoji, bounds, cache/coalescing ------
const directory = await service.getDirectory({}, { token: "directory-token-a" });
check(
  "directory paginates, filters, de-duplicates, and sorts active users",
  directory.users.map((user) => user.displayName).join(",") === "Alpha Six,Build Bot,Zed" &&
    directory.users.every((user) => user.id !== "U7") &&
    calls.filter((call) => call.method === "users.list").length === 2,
  JSON.stringify(directory.users),
);
const directoryBot = directory.users.find((user) => user.id === "U8");
check(
  "directory normalizes bot identity and admits only an http(s) profile image",
  directoryBot?.isBot === true && directoryBot?.avatarUrl === "https://example.test/buildbot.png",
  JSON.stringify(directoryBot),
);
check(
  "directory carries a bot user's app id (how the browser names a via-app chip) and none for people",
  directoryBot?.appId === "A0BUILDBOT" &&
    directory.users.filter((user) => user.id !== "U8").every((user) => user.appId === null),
  JSON.stringify(directory.users.map((user) => [user.id, user.appId])),
);
check(
  "directory returns only active user groups in stable handle order",
  directory.userGroups.map((group) => group.handle).join(",") === "admins,platform",
  JSON.stringify(directory.userGroups),
);
const chainEmoji = directory.customEmojis.find((emoji) => emoji.name === "chain_two");
check(
  "directory resolves safe custom-emoji alias chains to one canonical URL",
  chainEmoji?.aliasFor === "party_parrot" &&
    chainEmoji?.url === "https://emoji.example.test/party_parrot.gif" &&
    directory.customEmojis.some((emoji) => emoji.name === "parrot_chain") &&
    directory.customEmojis.some((emoji) => emoji.name === "party_parrot"),
  JSON.stringify(directory.customEmojis),
);
check(
  "directory drops cyclic aliases and non-http(s) custom emoji URLs",
  !directory.customEmojis.some((emoji) =>
    ["loop_a", "loop_b", "unsafe_file", "unsafe_data"].includes(emoji.name)
  ) && directory.truncated === false,
);
const directoryCallCounts = Object.fromEntries(
  ["users.list", "usergroups.list", "emoji.list"].map((method) => [
    method,
    calls.filter((call) => call.method === method).length,
  ]),
);
directory.users[0].displayName = "mutated by caller";
const cachedDirectory = await service.getDirectory();
check(
  "directory cache clones results and avoids repeat Slack calls",
  cachedDirectory.users[0]?.displayName === "Alpha Six" &&
    Object.entries(directoryCallCounts).every(
      ([method, count]) => calls.filter((call) => call.method === method).length === count,
    ),
);
const beforeCoalescedDirectoryPages = calls.filter((call) => call.method === "users.list").length;
await Promise.all([
  service.getDirectory({ fresh: true }, { token: "directory-token-a" }),
  service.getDirectory({ fresh: true }, { token: "directory-token-a" }),
]);
check(
  "concurrent fresh directory reads coalesce into one bounded pagination sweep",
  calls.filter((call) => call.method === "users.list").length === beforeCoalescedDirectoryPages + 2,
);
clock += 101;
const beforeExpiredDirectoryPages = calls.filter((call) => call.method === "users.list").length;
await service.getDirectory();
check(
  "expired directory cache refreshes",
  calls.filter((call) => call.method === "users.list").length === beforeExpiredDirectoryPages + 2,
);

const cappedDirectoryCalls = [];
const cappedDirectoryService = createSlackMessageService({
  api: async (method, params) => {
    cappedDirectoryCalls.push({ method, params });
    if (method === "users.list") {
      return {
        ok: true,
        members: [
          { id: "U12", name: "zulu", profile: { display_name: "Zulu" } },
          { id: "U11", name: "alpha", profile: { display_name: "Alpha" } },
        ],
        response_metadata: { next_cursor: "more-users" },
      };
    }
    if (method === "usergroups.list") {
      return {
        ok: true,
        usergroups: [
          { id: "S12", handle: "zulu", name: "Zulu" },
          { id: "S11", handle: "alpha", name: "Alpha" },
        ],
      };
    }
    if (method === "emoji.list") {
      return {
        ok: true,
        emoji: {
          zulu: "https://emoji.example.test/zulu.png",
          alpha: "https://emoji.example.test/alpha.png",
        },
      };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: {
    maxDirectoryUsers: 2,
    maxDirectoryUserPages: 1,
    maxDirectoryUserPageSize: 2,
    maxDirectoryUserGroups: 1,
    maxDirectoryCustomEmojis: 1,
  },
});
const cappedDirectory = await cappedDirectoryService.getDirectory();
check(
  "directory enforces explicit page, user, group, and emoji caps",
  cappedDirectory.users.length === 2 &&
    cappedDirectory.userGroups.length === 1 &&
    cappedDirectory.customEmojis.length === 1 &&
    cappedDirectory.truncated === true &&
    cappedDirectoryCalls.filter((call) => call.method === "users.list").length === 1 &&
    cappedDirectoryCalls.find((call) => call.method === "users.list")?.params?.limit === 2,
  JSON.stringify(cappedDirectory),
);

const partialDirectoryService = createSlackMessageService({
  api: async (method) => {
    if (method === "users.list") {
      return {
        ok: true,
        members: [{ id: "U20", name: "only", profile: { display_name: "Only User" } }],
      };
    }
    return { ok: false, error: "missing_scope" };
  },
});
const partialDirectory = await partialDirectoryService.getDirectory();
check(
  "one missing optional scope degrades only its directory collection",
  partialDirectory.users[0]?.id === "U20" &&
    partialDirectory.userGroups.length === 0 &&
    partialDirectory.customEmojis.length === 0,
);
const transientGroupDirectoryService = createSlackMessageService({
  api: async (method) => {
    if (method === "users.list") {
      return {
        ok: true,
        members: [{ id: "U21", name: "available", profile: { display_name: "Available User" } }],
      };
    }
    if (method === "usergroups.list") throw new Error("temporary group directory failure");
    if (method === "emoji.list") {
      return { ok: true, emoji: { available: "https://emoji.example.test/available.png" } };
    }
    throw new Error(`unexpected method ${method}`);
  },
});
const transientGroupDirectory = await transientGroupDirectoryService.getDirectory();
check(
  "a transient optional user-group failure preserves users and custom emoji",
  transientGroupDirectory.users[0]?.id === "U21" &&
    transientGroupDirectory.userGroups.length === 0 &&
    transientGroupDirectory.customEmojis[0]?.name === "available",
  JSON.stringify(transientGroupDirectory),
);
const unauthorizedDirectoryService = createSlackMessageService({
  api: async () => ({ ok: false, error: "missing_scope" }),
});
let unauthorizedDirectoryError = null;
try {
  await unauthorizedDirectoryService.getDirectory();
} catch (error) {
  unauthorizedDirectoryError = error;
}
check(
  "directory does not hide a total collection authorization failure",
  unauthorizedDirectoryError?.slackError === "missing_scope",
);

// A directory snapshot is identity-scoped data we already paid to fetch. Keep
// all of its default-size user set reusable by normal reads instead of evicting
// the first 1,500 profiles at the old 500-entry cap and calling users.info again.
const largeDirectoryMembers = Array.from({ length: 2_000 }, (_, index) => ({
  id: `U${String(index).padStart(4, "0")}`,
  name: `user-${index}`,
  profile: {
    display_name: `Directory User ${index}`,
    real_name: `Directory Real ${index}`,
  },
}));
let directoryReuseProfileCalls = 0;
const directoryReuseService = createSlackMessageService({
  api: async (method) => {
    if (method === "users.list") return { ok: true, members: largeDirectoryMembers };
    if (method === "usergroups.list") return { ok: true, usergroups: [] };
    if (method === "emoji.list") return { ok: true, emoji: {} };
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000100.000001", user: "U0000", text: "from directory" }],
      };
    }
    if (method === "users.info") {
      directoryReuseProfileCalls += 1;
      return { ok: true, user: { id: "U0000", profile: { display_name: "Unexpected lookup" } } };
    }
    throw new Error(`unexpected method ${method}`);
  },
});
await directoryReuseService.getDirectory();
const directoryBackedHistory = await directoryReuseService.getHistory("C123");
check(
  "the full default-sized directory profile cache is reusable by normal reads",
  directoryReuseService.stats().userProfiles === 2_000 &&
    directoryBackedHistory.messages[0]?.author?.name === "Directory User 0" &&
    directoryReuseProfileCalls === 0,
  JSON.stringify({ stats: directoryReuseService.stats(), directoryReuseProfileCalls }),
);

// Page-level read coalescing cannot help two different conversations. The
// narrower user flight must still collapse their shared profile lookup.
let releaseCoalescedProfile;
let markCoalescedProfileStarted;
const coalescedProfileGate = new Promise((resolve) => {
  releaseCoalescedProfile = resolve;
});
const coalescedProfileStarted = new Promise((resolve) => {
  markCoalescedProfileStarted = resolve;
});
let coalescedProfileCalls = 0;
const coalescedProfileService = createSlackMessageService({
  api: async (method) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000101.000001", user: "UCOAL", text: "shared author" }],
      };
    }
    if (method === "users.info") {
      coalescedProfileCalls += 1;
      markCoalescedProfileStarted();
      await coalescedProfileGate;
      return { ok: true, user: { id: "UCOAL", profile: { display_name: "One Lookup" } } };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 1_000 },
});
const coalescedHistoryA = coalescedProfileService.getHistory("C111");
const coalescedHistoryB = coalescedProfileService.getHistory("C222");
await coalescedProfileStarted;
releaseCoalescedProfile();
const [coalescedA, coalescedB] = await Promise.all([coalescedHistoryA, coalescedHistoryB]);
check(
  "different concurrent pages coalesce the same users.info lookup",
  coalescedProfileCalls === 1 &&
    coalescedA.messages[0]?.author?.name === "One Lookup" &&
    coalescedB.messages[0]?.author?.name === "One Lookup",
  String(coalescedProfileCalls),
);

let profileFailureClock = 20_000;
let failedProfileCalls = 0;
const profileFailureService = createSlackMessageService({
  now: () => profileFailureClock,
  api: async (method) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000102.000001", user: "UFAIL", text: "fallback author" }],
      };
    }
    if (method === "users.info") {
      failedProfileCalls += 1;
      return { ok: false, error: "user_not_found" };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userProfileFailureTtlMs: 100 },
});
const failedProfileA = await profileFailureService.getHistory("C311", { fresh: true });
await profileFailureService.getHistory("C322", { fresh: true });
profileFailureClock += 101;
await profileFailureService.getHistory("C333", { fresh: true });
check(
  "failed profile enrichment falls back and backs off before a bounded retry",
  failedProfileA.messages[0]?.author?.name === "UFAIL" && failedProfileCalls === 2,
  String(failedProfileCalls),
);

// List, history, and thread all share this enrichment seam. Slow profile calls
// may keep warming the cache, but none may hold primary Slack content hostage.
let releaseSlowProfiles;
const slowProfilesGate = new Promise((resolve) => {
  releaseSlowProfiles = resolve;
});
let slowProfileCalls = 0;
const boundedEnrichmentService = createSlackMessageService({
  api: async (method) => {
    if (method === "users.conversations") {
      return { ok: true, channels: [{ id: "D401", is_im: true, user: "USLOWLIST" }] };
    }
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000103.000001", user: "USLOWHIST", text: "history" }],
      };
    }
    if (method === "conversations.replies") {
      return {
        ok: true,
        messages: [{ ts: "1700000104.000001", user: "USLOWTHREAD", text: "root" }],
      };
    }
    if (method === "users.info") {
      slowProfileCalls += 1;
      await slowProfilesGate;
      return { ok: true, user: { id: "USLOW", profile: { display_name: "Eventually" } } };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 10 },
});
const boundedPrimaryReads = Promise.all([
  boundedEnrichmentService.listConversations(),
  boundedEnrichmentService.getHistory("C411"),
  boundedEnrichmentService.getThread("C422", "1700000104.000001"),
]);
let boundedGuardTimer;
const boundedOutcome = await Promise.race([
  boundedPrimaryReads.then((value) => ({ value })),
  new Promise((resolve) => {
    boundedGuardTimer = setTimeout(() => resolve({ timedOut: true }), 250);
  }),
]);
clearTimeout(boundedGuardTimer);
check(
  "slow users.info enrichment cannot delay list, history, or thread content",
  !boundedOutcome.timedOut &&
    boundedOutcome.value?.[0]?.conversations[0]?.title === "@USLOWLIST" &&
    boundedOutcome.value?.[1]?.messages[0]?.author?.name === "USLOWHIST" &&
    boundedOutcome.value?.[2]?.root?.author?.name === "USLOWTHREAD" &&
    slowProfileCalls === 3,
  JSON.stringify({ timedOut: boundedOutcome.timedOut, slowProfileCalls }),
);
releaseSlowProfiles();
await new Promise((resolve) => setImmediate(resolve));

// A slow peer lookup must improve already-cached DM destinations as soon as it
// settles. Reading cached pages must not need another Slack request or TTL wait.
{
  let releasePeer;
  const peerGate = new Promise((resolve) => { releasePeer = resolve; });
  const calls = [];
  const rootTs = "1700000110.000001";
  const avatarUrl = "https://avatars.slack-edge.test/zephyr-72.png";
  let currentIdentity = "old";
  let embeddedProfile = null;
  const dmService = createSlackMessageService({
    viewerId: "UOLD",
    config: { userEnrichmentBudgetMs: 5 },
    api: async (method) => {
      calls.push(method);
      const channel = { id: "DZEPHYR", is_im: true, user: "UZEPHYR", user_profile: embeddedProfile };
      if (method === "users.conversations") return { ok: true, channels: [channel] };
      if (method === "conversations.info") return { ok: true, channel };
      if (method === "conversations.history") return { ok: true, messages: [] };
      if (method === "conversations.replies") {
        return { ok: true, messages: [{ ts: rootTs, text: "Thread root" }] };
      }
      if (method === "users.info") {
        if (currentIdentity === "new") return { ok: false, error: "user_not_found" };
        await peerGate;
        return { ok: true, user: {
          id: "UZEPHYR", profile: { display_name: "Zephyr Ng", image_72: avatarUrl },
        } };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  const initial = await dmService.listConversations();
  await dmService.getHistory("DZEPHYR");
  await dmService.getThread("DZEPHYR", rootTs);
  check("an unresolved DM returns its primary page before peer enrichment", initial.conversations[0].title === "@UZEPHYR");
  const callsBeforeWarmReads = calls.length;
  releasePeer();
  await new Promise((resolve) => setImmediate(resolve));
  const cachedList = await dmService.listConversations();
  const cachedExact = await dmService.getConversation("DZEPHYR");
  const cachedHistory = await dmService.getHistory("DZEPHYR");
  const cachedThread = await dmService.getThread("DZEPHYR", rootTs);
  const cachedDestinations = [
    cachedList.conversations[0], cachedExact, cachedHistory.conversation, cachedThread.conversation,
    dmService.peekHistory("DZEPHYR").conversation,
    dmService.peekThread("DZEPHYR", rootTs).conversation,
  ];
  check(
    "a settled peer lookup upgrades cached DM list, exact, history, thread and peek titles without Slack reads",
    cachedDestinations.every((item) => item.title === "@Zephyr Ng" && item.avatarUrl === avatarUrl) &&
      calls.length === callsBeforeWarmReads && initial.conversations[0].title === "@UZEPHYR",
    JSON.stringify({ cachedDestinations, calls }),
  );
  cachedExact.title = "Caller mutation";
  check(
    "DM response enrichment preserves independent response objects",
    (await dmService.getConversation("DZEPHYR")).title === "@Zephyr Ng",
  );
  embeddedProfile = {
    display_name: "New Zephyr Name", image_72: "https://avatars.slack-edge.test/new-zephyr.png",
  };
  const renamed = await dmService.getConversation("DZEPHYR", { fresh: true });
  check(
    "cached peer enrichment preserves a newer embedded DM name and avatar",
    renamed.title === "@New Zephyr Name" && renamed.avatarUrl === embeddedProfile.image_72,
    JSON.stringify(renamed),
  );
  embeddedProfile = null;
  currentIdentity = "new";
  dmService.setViewerId("UNEW");
  const resetList = await dmService.listConversations();
  const resetExact = await dmService.getConversation("DZEPHYR");
  check(
    "identity reset cannot reuse the previous viewer's enriched DM title or avatar",
    resetList.conversations[0].title === "@UZEPHYR" && resetExact.title === "@UZEPHYR" &&
      resetExact.avatarUrl === null && dmService.peekHistory("DZEPHYR") === null,
    JSON.stringify({ resetList, resetExact }),
  );
}

let releaseProfileTail;
const profileTailGate = new Promise((resolve) => {
  releaseProfileTail = resolve;
});
let profileTailCalls = 0;
const profileTailService = createSlackMessageService({
  api: async (method) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{
          ts: "1700000106.000001",
          text: Array.from({ length: 50 }, (_, index) =>
            `<@U${String(index).padStart(3, "0")}>`
          ).join(" "),
        }],
      };
    }
    if (method === "users.info") {
      profileTailCalls += 1;
      await profileTailGate;
      return { ok: true, user: { id: "UTAIL", profile: { display_name: "Tail" } } };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 10 },
});
await profileTailService.getHistory("C433");
const profileCallsAtBudget = profileTailCalls;
releaseProfileTail();
await new Promise((resolve) => setImmediate(resolve));
check(
  "an expired enrichment budget never drains the old fifty-profile background tail",
  profileCallsAtBudget === 4 && profileTailCalls === profileCallsAtBudget,
  JSON.stringify({ profileCallsAtBudget, profileTailCalls }),
);

let markTimedProfileStarted;
let markTimedProfileAborted;
const timedProfileStarted = new Promise((resolve) => {
  markTimedProfileStarted = resolve;
});
const timedProfileAborted = new Promise((resolve) => {
  markTimedProfileAborted = resolve;
});
let timedProfileSignal = null;
let timedProfileAbortCount = 0;
const timedProfileService = createSlackMessageService({
  api: async (method, _params, transportContext) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000107.000001", user: "UTIMED", text: "primary content" }],
      };
    }
    if (method === "users.info") {
      timedProfileSignal = transportContext?.signal || null;
      markTimedProfileStarted();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          timedProfileAbortCount += 1;
          markTimedProfileAborted();
          reject(timedProfileSignal?.reason || new Error("profile lookup aborted"));
        };
        if (timedProfileSignal?.aborted) onAbort();
        else timedProfileSignal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 5, userProfileLookupTimeoutMs: 25 },
});
const timedProfilePage = await timedProfileService.getHistory("C434");
await timedProfileStarted;
let timedProfileGuard;
const timedProfileOutcome = await Promise.race([
  timedProfileAborted.then(() => "aborted"),
  new Promise((resolve) => {
    timedProfileGuard = setTimeout(() => resolve("timed-out"), 250);
  }),
]);
clearTimeout(timedProfileGuard);
await new Promise((resolve) => setImmediate(resolve));
check(
  "fail-open profile warming has its own abortable transport deadline",
  timedProfilePage.messages[0]?.author?.name === "UTIMED" &&
    timedProfileSignal instanceof AbortSignal &&
    timedProfileOutcome === "aborted" &&
    timedProfileAbortCount === 1 &&
    timedProfileService.stats().userProfileInFlight === 0,
  JSON.stringify({ timedProfileOutcome, timedProfileAbortCount, stats: timedProfileService.stats() }),
);

let markClearedProfileStarted;
let markClearedProfileAborted;
const clearedProfileStarted = new Promise((resolve) => {
  markClearedProfileStarted = resolve;
});
const clearedProfileAborted = new Promise((resolve) => {
  markClearedProfileAborted = resolve;
});
let clearedProfileAbortCount = 0;
const clearedProfileService = createSlackMessageService({
  api: async (method, _params, transportContext) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000108.000001", user: "UCLEAR", text: "primary content" }],
      };
    }
    if (method === "users.info") {
      const signal = transportContext?.signal;
      markClearedProfileStarted();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          clearedProfileAbortCount += 1;
          markClearedProfileAborted();
          reject(signal?.reason || new Error("profile lookup aborted"));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 5, userProfileLookupTimeoutMs: 1_000 },
});
const clearedProfilePage = await clearedProfileService.getHistory("C435");
await clearedProfileStarted;
clearedProfileService.refreshConnection();
let clearedProfileGuard;
const clearedProfileOutcome = await Promise.race([
  clearedProfileAborted.then(() => "aborted"),
  new Promise((resolve) => {
    clearedProfileGuard = setTimeout(() => resolve("timed-out"), 250);
  }),
]);
clearTimeout(clearedProfileGuard);
await new Promise((resolve) => setImmediate(resolve));
check(
  "refreshing the Slack identity aborts already-started profile work",
  clearedProfilePage.messages[0]?.author?.name === "UCLEAR" &&
    clearedProfileOutcome === "aborted" &&
    clearedProfileAbortCount === 1 &&
    clearedProfileService.stats().userProfileInFlight === 0,
  JSON.stringify({ clearedProfileOutcome, clearedProfileAbortCount, stats: clearedProfileService.stats() }),
);

// --- reactions: write transport, invalidate stale cache, command id --------
const addedReaction = await service.changeReaction({
  conversationId: "C123",
  ts: "1700000002.000003",
  name: "wave",
  action: "add",
  commandId: "react-1",
});
check("reaction add uses injected writeApi", writeCalls.at(-1)?.method === "reactions.add" && writeCalls.at(-1)?.params?.timestamp === "1700000002.000003");
check(
  "reaction add returns a refresh-required local result",
  addedReaction.message === null && addedReaction.reaction?.name === "wave" && addedReaction.reaction?.count === null && addedReaction.reaction?.mine,
);
const conversationCallsBeforeReactionRefresh = calls.filter((c) => c.method === "users.conversations").length;
await service.listConversations();
check(
  "a mutation clears conversation pages because Slack can reorder them",
  calls.filter((c) => c.method === "users.conversations").length === conversationCallsBeforeReactionRefresh + 1,
);
const historyCallsBeforeReactionRefresh = calls.filter((c) => c.method === "conversations.history").length;
check(
  "reaction invalidation removes stale cache-only history too",
  service.peekHistory("C123", { limit: 50 }) === null,
);
const cachedAfterAdd = await service.getHistory("C123", { limit: 50 });
check(
  "reaction add invalidates the cached history page instead of guessing aggregate counts",
  calls.filter((c) => c.method === "conversations.history").length === historyCallsBeforeReactionRefresh + 1 &&
    !cachedAfterAdd.messages[1]?.reactions?.some((reaction) => reaction.name === "wave"),
);
await service.changeReaction({
  conversationId: "C123",
  ts: "1700000002.000003",
  name: "wave",
  action: "add",
  commandId: "react-1",
});
check("completed reaction command id is replayed locally without a second write", writeCalls.filter((call) => call.method === "reactions.add").length === 1);
let commandConflict = null;
try {
  await service.changeReaction({
    conversationId: "C123",
    ts: "1700000002.000003",
    name: "thumbsup",
    action: "add",
    commandId: "react-1",
  });
} catch (error) {
  commandConflict = error;
}
check("reusing a command id for a different mutation is rejected", commandConflict?.code === "command_id_conflict" && commandConflict?.status === 409);
let crossOperationCommandConflict = null;
try {
  await service.postMessage({
    conversationId: "C123",
    text: "This must not reuse a reaction gesture.",
    commandId: "react-1",
  });
} catch (error) {
  crossOperationCommandConflict = error;
}
check(
  "a command id cannot be reused across mutation endpoints",
  crossOperationCommandConflict?.code === "command_id_conflict" && crossOperationCommandConflict?.status === 409,
);
const removedReaction = await service.changeReaction({
  conversationId: "C123",
  ts: "1700000002.000003",
  name: "wave",
  action: "remove",
});
const historyCallsBeforeRemoveRefresh = calls.filter((c) => c.method === "conversations.history").length;
await service.getHistory("C123", { limit: 50 });
check(
  "reaction remove also forces a source-of-truth refresh",
  removedReaction.message === null &&
    removedReaction.reaction?.mine === false &&
    calls.filter((c) => c.method === "conversations.history").length === historyCallsBeforeRemoveRefresh + 1,
);

// --- post: exact response normalization, no transport retry, cache invalidation
const posted = await service.postMessage({
  conversationId: "C123",
  threadTs: "1700000001.000002",
  text: "  posted reply  ",
  replyBroadcast: false,
  commandId: "post-1",
});
check("post uses chat.postMessage through writeApi", writeCalls.at(-1)?.method === "chat.postMessage" && writeCalls.at(-1)?.params?.thread_ts === "1700000001.000002");
check("post preserves text and normalizes the reply identity", posted.message?.text === "  posted reply  " && posted.message?.id === "C123:1700000005.000005");
await service.postMessage({
  conversationId: "C123",
  threadTs: "1700000001.000002",
  text: "  posted reply  ",
  replyBroadcast: false,
  commandId: "post-1",
});
check("completed post command id is replayed locally without a second write", writeCalls.filter((call) => call.method === "chat.postMessage").length === 1);
const historyCallsBeforePostRefresh = calls.filter((c) => c.method === "conversations.history").length;
await service.getHistory("C123", { limit: 50 });
check(
  "post invalidates the affected history cache",
  calls.filter((c) => c.method === "conversations.history").length === historyCallsBeforePostRefresh + 1,
);

// --- file upload: exact three-stage flow, safe result, and command identity --
const uploadBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const uploadWriteStart = writeCalls.length;
const uploaded = await service.uploadFile({
  conversationId: "C123",
  filename: "../report.png",
  bytes: uploadBytes,
  text: "  attached report  ",
  threadTs: "1700000001.000002",
  commandId: "file-upload-1",
});
const uploadWrites = writeCalls.slice(uploadWriteStart);
check(
  "file upload requests a ticket, sends exact bytes, then completes into the exact thread",
  uploadWrites.length === 2 &&
    uploadWrites[0]?.method === "files.getUploadURLExternal" &&
    JSON.stringify(uploadWrites[0]?.params) === JSON.stringify({ filename: "report.png", length: 4 }) &&
    uploadCalls.length === 1 &&
    uploadCalls[0]?.url === "https://files.slack.com/upload/v1/service-probe-secret" &&
    uploadCalls[0]?.bytes.equals(uploadBytes) &&
    uploadWrites[1]?.method === "files.completeUploadExternal" &&
    JSON.stringify(uploadWrites[1]?.params) === JSON.stringify({
      files: [{ id: "F123UPLOAD", title: "report.png" }],
      channel_id: "C123",
      initial_comment: "  attached report  ",
      thread_ts: "1700000001.000002",
    }),
  JSON.stringify(uploadWrites),
);
check(
  "file upload enriches Slack's documented minimal completion with normalized public metadata",
  uploaded.ok === true &&
    uploaded.files?.[0]?.id === "F123UPLOAD" &&
    uploaded.files?.[0]?.name === "report.png" &&
    uploaded.files?.[0]?.title === "report.png" &&
    !JSON.stringify(uploaded).includes("upload/v1") &&
    !JSON.stringify(uploaded).includes("url_private"),
  JSON.stringify(uploaded),
);
await service.uploadFile({
  conversationId: "C123",
  filename: "../report.png",
  bytes: Buffer.from(uploadBytes),
  text: "  attached report  ",
  threadTs: "1700000001.000002",
  commandId: "file-upload-1",
});
check(
  "a confirmed file command replays locally without allocating or uploading again",
  writeCalls.length === uploadWriteStart + 2 && uploadCalls.length === 1,
);
const invalidDestinationWriteCount = writeCalls.length;
const invalidDestinationUploadCount = uploadCalls.length;
let invalidFileDestination = null;
try {
  await service.uploadFile({
    conversationId: "U123SENDER",
    filename: "report.png",
    bytes: Buffer.from(uploadBytes),
    text: "attached report",
    threadTs: "1700000001.000002",
    commandId: "file-upload-user-destination",
  });
} catch (error) {
  invalidFileDestination = error;
}
check(
  "file upload rejects a user id before allocating an external upload ticket",
  invalidFileDestination?.code === "invalid_file_destination" &&
    invalidFileDestination?.status === 400 &&
    /shareable Slack conversation/i.test(invalidFileDestination?.message || "") &&
    writeCalls.length === invalidDestinationWriteCount &&
    uploadCalls.length === invalidDestinationUploadCount,
  JSON.stringify({
    code: invalidFileDestination?.code,
    status: invalidFileDestination?.status,
    message: invalidFileDestination?.message,
  }),
);
let changedUploadCommand = null;
try {
  await service.uploadFile({
    conversationId: "C123",
    filename: "report.png",
    bytes: Buffer.from([0x89, 0x50, 0x4e, 0x48]),
    text: "  attached report  ",
    threadTs: "1700000001.000002",
    commandId: "file-upload-1",
  });
} catch (error) {
  changedUploadCommand = error;
}
check(
  "file command fingerprint includes a hash of the selected bytes",
  changedUploadCommand?.code === "command_id_conflict" && uploadCalls.length === 1,
);

const fileOnlyWriteStart = writeCalls.length;
await service.uploadFile({
  conversationId: "C123",
  filename: "notes.txt",
  bytes: Buffer.from("notes"),
  text: "   ",
  commandId: "file-upload-only",
});
check(
  "file-only root upload omits initial_comment and thread_ts",
  JSON.stringify(writeCalls.slice(fileOnlyWriteStart).at(-1)?.params) === JSON.stringify({
    files: [{ id: "F123UPLOAD", title: "notes.txt" }],
    channel_id: "C123",
  }),
  JSON.stringify(writeCalls.slice(fileOnlyWriteStart).at(-1)),
);

// Slack's completeUploadExternal returns before shares exist. Poll files.info
// until the destination appears; a stub/missing adapter must not stall.
let delayedShareInfoCalls = 0;
const delayedShareSleeps = [];
const delayedShareService = createSlackMessageService({
  sleep: async (ms) => {
    delayedShareSleeps.push(ms);
  },
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      return {
        ok: true,
        upload_url: "https://files.slack.com/upload/v1/delayed-share",
        file_id: "FDELAY01",
      };
    }
    if (method === "files.completeUploadExternal") {
      return { ok: true, files: [{ id: "FDELAY01", title: params.files[0]?.title }] };
    }
    throw new Error(`unexpected write method ${method}`);
  },
  uploadApi: async () => ({ ok: true }),
  api: async (method, params) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    delayedShareInfoCalls += 1;
    return {
      ok: true,
      file: {
        id: params.file,
        title: "delayed.png",
        shares:
          delayedShareInfoCalls >= 2
            ? {
                public: {
                  C123: [{ ts: "1700000009.000009", thread_ts: "1700000001.000002" }],
                },
              }
            : {},
      },
    };
  },
});
const delayedShare = await delayedShareService.uploadFile({
  conversationId: "C123",
  filename: "delayed.png",
  bytes: Buffer.from("delayed"),
  text: "Caption after the image",
  threadTs: "1700000001.000002",
  commandId: "delayed-share",
});
check(
  "file upload waits until files.info shares name the exact thread",
  delayedShare.ok === true &&
    delayedShare.files?.[0]?.id === "FDELAY01" &&
    delayedShareInfoCalls === 2 &&
    delayedShareSleeps.length === 1,
  JSON.stringify({
    infoCalls: delayedShareInfoCalls,
    sleeps: delayedShareSleeps,
    file: delayedShare.files?.[0],
  }),
);

let channelShareInfoCalls = 0;
const channelShareService = createSlackMessageService({
  sleep: async () => {
    throw new Error("channel share should not sleep once shares exist");
  },
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      return {
        ok: true,
        upload_url: "https://files.slack.com/upload/v1/channel-share",
        file_id: "FCHAN001",
      };
    }
    if (method === "files.completeUploadExternal") {
      return { ok: true, files: [{ id: "FCHAN001", title: params.files[0]?.title }] };
    }
    throw new Error(`unexpected write method ${method}`);
  },
  uploadApi: async () => ({ ok: true }),
  api: async (method, params) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    channelShareInfoCalls += 1;
    return {
      ok: true,
      file: {
        id: params.file,
        title: "channel.png",
        shares: { public: { C123: [{ ts: "1700000010.000010" }] } },
      },
    };
  },
});
const channelShare = await channelShareService.uploadFile({
  conversationId: "C123",
  filename: "channel.png",
  bytes: Buffer.from("channel"),
  commandId: "channel-share-visible",
});
check(
  "file upload treats a same-channel files.info share as visible without sleeping",
  channelShare.ok === true && channelShareInfoCalls === 1,
  JSON.stringify({ infoCalls: channelShareInfoCalls }),
);

let wrongThreadInfoCalls = 0;
const wrongThreadSleeps = [];
const wrongThreadService = createSlackMessageService({
  config: { fileSharePollDelaysMs: [0, 0] },
  sleep: async (ms) => {
    wrongThreadSleeps.push(ms);
  },
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      return {
        ok: true,
        upload_url: "https://files.slack.com/upload/v1/wrong-thread",
        file_id: "FWRONG01",
      };
    }
    if (method === "files.completeUploadExternal") {
      return { ok: true, files: [{ id: "FWRONG01", title: params.files[0]?.title }] };
    }
    throw new Error(`unexpected write method ${method}`);
  },
  uploadApi: async () => ({ ok: true }),
  api: async (method, params) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    wrongThreadInfoCalls += 1;
    return {
      ok: true,
      file: {
        id: params.file,
        title: "wrong-thread.png",
        shares: { public: { C123: [{ ts: "1700000011.000011", thread_ts: "1700000002.000002" }] } },
      },
    };
  },
});
const wrongThreadShare = await wrongThreadService.uploadFile({
  conversationId: "C123",
  filename: "wrong-thread.png",
  bytes: Buffer.from("wrong thread"),
  threadTs: "1700000001.000002",
  commandId: "wrong-thread-share",
});
check(
  "thread file upload does not treat a different thread's share as visibility",
  wrongThreadShare.ok === true &&
    wrongThreadInfoCalls === 3 &&
    wrongThreadSleeps.length === 2,
  JSON.stringify({ infoCalls: wrongThreadInfoCalls, sleeps: wrongThreadSleeps }),
);

let stubInfoCalls = 0;
const stubShareService = createSlackMessageService({
  sleep: async () => {
    throw new Error("unusable files.info must not poll");
  },
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      return {
        ok: true,
        upload_url: "https://files.slack.com/upload/v1/stub-info",
        file_id: "FSTUB001",
      };
    }
    if (method === "files.completeUploadExternal") {
      return { ok: true, files: [{ id: "FSTUB001", title: params.files[0]?.title }] };
    }
    throw new Error(`unexpected write method ${method}`);
  },
  uploadApi: async () => ({ ok: true }),
  api: async () => {
    stubInfoCalls += 1;
    return { ok: true, channels: [] };
  },
});
const stubShare = await stubShareService.uploadFile({
  conversationId: "C123",
  filename: "stub.png",
  bytes: Buffer.from("stub"),
  commandId: "stub-info-share",
});
check(
  "file upload fails open immediately when files.info is not a file payload",
  stubShare.ok === true && stubInfoCalls === 1,
  JSON.stringify({ infoCalls: stubInfoCalls }),
);

const invalidUploadWrites = writeCalls.length;
const invalidUploads = [];
for (const input of [
  { conversationId: "C123", filename: "empty.txt", bytes: Buffer.alloc(0), commandId: "invalid-empty" },
  {
    conversationId: "C123",
    filename: "large.bin",
    bytes: Buffer.alloc(SLACK_MESSAGE_FILE_UPLOAD_MAX_BYTES + 1),
    commandId: "invalid-large",
  },
  { conversationId: "C123", filename: "bad\nname.txt", bytes: Buffer.from("x"), commandId: "invalid-name" },
  { conversationId: "C123", filename: "missing-command.txt", bytes: Buffer.from("x") },
]) {
  try {
    await service.uploadFile(input);
  } catch (error) {
    invalidUploads.push(error);
  }
}
check(
  "empty, oversized, unsafe-name, and commandless uploads fail before Slack",
  invalidUploads.map((error) => error.status).join(",") === "400,413,400,400" &&
    writeCalls.length === invalidUploadWrites,
  invalidUploads.map((error) => `${error.code}:${error.status}`).join(","),
);

// Ticket allocation, ticket validation, and raw transfer happen before Slack
// can share a file. Even transport-shaped failures in these stages are
// definite and must release the command id for an exact retry.
let ticketRetryAttempts = 0;
let ticketRetryRawCalls = 0;
let ticketRetryCompleteCalls = 0;
const ticketRetryService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      ticketRetryAttempts += 1;
      if (ticketRetryAttempts === 1) {
        const error = new Error("ticket response disappeared");
        error.status = 502;
        throw error;
      }
      return { ok: true, upload_url: "https://files.slack.com/upload/v1/ticket-retry", file_id: "FTICKET01" };
    }
    ticketRetryCompleteCalls += 1;
    return { ok: true, files: [{ id: "FTICKET01", title: params.files[0]?.title }] };
  },
  uploadApi: async () => {
    ticketRetryRawCalls += 1;
    return { ok: true };
  },
});
const ticketRetryInput = {
  conversationId: "C123",
  filename: "ticket-retry.txt",
  bytes: Buffer.from("ticket retry"),
  commandId: "ticket-retry",
};
await ticketRetryService.uploadFile(ticketRetryInput).catch(() => {});
const ticketRetryResult = await ticketRetryService.uploadFile(ticketRetryInput);
check(
  "ticket allocation transport failure releases the same command id for an exact retry",
  ticketRetryResult.ok === true && ticketRetryAttempts === 2 &&
    ticketRetryRawCalls === 1 && ticketRetryCompleteCalls === 1,
);

let validationRetryAttempts = 0;
let validationRetryRawCalls = 0;
let validationRetryCompleteCalls = 0;
const validationRetryService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      validationRetryAttempts += 1;
      return validationRetryAttempts === 1
        ? { ok: true, upload_url: "javascript:bad-ticket", file_id: "FVALID001" }
        : { ok: true, upload_url: "https://files.slack.com/upload/v1/validation-retry", file_id: "FVALID001" };
    }
    validationRetryCompleteCalls += 1;
    return { ok: true, files: [{ id: "FVALID001", title: params.files[0]?.title }] };
  },
  uploadApi: async () => {
    validationRetryRawCalls += 1;
    return { ok: true };
  },
});
const validationRetryInput = {
  conversationId: "C123",
  filename: "validation-retry.txt",
  bytes: Buffer.from("validation retry"),
  commandId: "validation-retry",
};
await validationRetryService.uploadFile(validationRetryInput).catch(() => {});
const validationRetryResult = await validationRetryService.uploadFile(validationRetryInput);
check(
  "invalid ticket response releases the same command id for an exact retry",
  validationRetryResult.ok === true && validationRetryAttempts === 2 &&
    validationRetryRawCalls === 1 && validationRetryCompleteCalls === 1,
);

let rawRetryTickets = 0;
let rawRetryCalls = 0;
let rawRetryCompleteCalls = 0;
let currentRawRetryFileId = null;
const rawRetryService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async (method, params) => {
    if (method === "files.getUploadURLExternal") {
      rawRetryTickets += 1;
      currentRawRetryFileId = rawRetryTickets === 1 ? "FRAW0001" : "FRAW0002";
      return {
        ok: true,
        upload_url: `https://files.slack.com/upload/v1/raw-retry-${rawRetryTickets}`,
        file_id: currentRawRetryFileId,
      };
    }
    rawRetryCompleteCalls += 1;
    return { ok: true, files: [{ id: currentRawRetryFileId, title: params.files[0]?.title }] };
  },
  uploadApi: async () => {
    rawRetryCalls += 1;
    if (rawRetryCalls === 1) {
      const error = new Error("raw upload response disappeared");
      error.status = 502;
      throw error;
    }
    return { ok: true };
  },
});
const rawRetryInput = {
  conversationId: "C123",
  filename: "raw-retry.txt",
  bytes: Buffer.from("raw retry"),
  commandId: "raw-retry",
};
await rawRetryService.uploadFile(rawRetryInput).catch(() => {});
const rawRetryResult = await rawRetryService.uploadFile(rawRetryInput);
check(
  "raw transfer failure releases the same command id and allocates a fresh ticket on retry",
  rawRetryResult.ok === true && rawRetryTickets === 2 &&
    rawRetryCalls === 2 && rawRetryCompleteCalls === 1 &&
    rawRetryResult.files?.[0]?.id === "FRAW0002",
);

let ambiguousUploadCompletes = 0;
let ambiguousUploadBytes = 0;
const ambiguousUploadService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async (method) => {
    if (method === "files.getUploadURLExternal") {
      return { ok: true, upload_url: "https://files.slack.com/upload/v1/ambiguous", file_id: "FAMBIGUOUS" };
    }
    ambiguousUploadCompletes += 1;
    const error = new Error("completion response disappeared");
    error.status = 502;
    throw error;
  },
  uploadApi: async () => {
    ambiguousUploadBytes += 1;
    return { ok: true };
  },
});
for (let attempt = 0; attempt < 2; attempt += 1) {
  try {
    await ambiguousUploadService.uploadFile({
      conversationId: "C123",
      filename: "ambiguous.txt",
      bytes: Buffer.from("maybe"),
      commandId: "ambiguous-file",
    });
  } catch (error) {
    if (attempt === 1) {
      check(
        "ambiguous file completion retains the command and blocks all three stages on replay",
        error?.code === "command_outcome_unknown" &&
          ambiguousUploadCompletes === 1 &&
          ambiguousUploadBytes === 1,
      );
    }
  }
}

let fatalCompletionCalls = 0;
const fatalCompletionService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async (method) => {
    if (method === "files.getUploadURLExternal") {
      return { ok: true, upload_url: "https://files.slack.com/upload/v1/fatal", file_id: "FFATAL123" };
    }
    fatalCompletionCalls += 1;
    return { ok: false, error: "fatal_error" };
  },
  uploadApi: async () => ({ ok: true }),
});
let repeatedFatalCompletion = null;
for (let attempt = 0; attempt < 2; attempt += 1) {
  try {
    await fatalCompletionService.uploadFile({
      conversationId: "C123",
      filename: "fatal.txt",
      bytes: Buffer.from("fatal"),
      commandId: "fatal-completion",
    });
  } catch (error) {
    if (attempt === 1) repeatedFatalCompletion = error;
  }
}
check(
  "Slack fatal_error completion is treated as potentially applied and never replayed",
  fatalCompletionCalls === 1 && repeatedFatalCompletion?.code === "command_outcome_unknown",
);

// A post can finish while a prior history request is still waiting on Slack.
// The immediate `fresh` reload must start a newer generation rather than
// coalescing onto that old request, and the old caller must never receive the
// pre-write page once it finally resolves.
let releasePreWriteHistory;
let postWriteHistoryReads = 0;
const preWriteHistoryGate = new Promise((resolve) => {
  releasePreWriteHistory = resolve;
});
const postWriteRaceService = createSlackMessageService({
  api: async (method) => {
    if (method !== "conversations.history") return { ok: true, channels: [] };
    postWriteHistoryReads += 1;
    if (postWriteHistoryReads === 1) {
      await preWriteHistoryGate;
      return { ok: true, messages: [{ ts: "1700000050.000001", text: "before post" }] };
    }
    return { ok: true, messages: [{ ts: "1700000051.000001", text: "after post" }] };
  },
  writeApi: async () => ({
    ok: true,
    ts: "1700000051.000001",
    message: { ts: "1700000051.000001", text: "posted while loading" },
  }),
});
const preWriteHistory = postWriteRaceService.getHistory("C123");
await Promise.resolve();
await postWriteRaceService.postMessage({
  conversationId: "C123",
  text: "posted while loading",
  commandId: "post-vs-read",
});
const freshAfterPost = postWriteRaceService.getHistory("C123", { fresh: true });
await Promise.resolve();
releasePreWriteHistory();
const [preWriteHistoryResult, freshAfterPostResult] = await Promise.all([preWriteHistory, freshAfterPost]);
check(
  "post-write fresh history starts a new read and never returns the stale in-flight page",
  postWriteHistoryReads === 2 &&
    preWriteHistoryResult.messages[0]?.text === "after post" &&
    freshAfterPostResult.messages[0]?.text === "after post",
);

// The converse matters too: activity in a different conversation must not
// force an unrelated timeline to reload or fail its bounded retry budget.
let releaseUnrelatedHistory;
let unrelatedHistoryReads = 0;
const unrelatedHistoryGate = new Promise((resolve) => {
  releaseUnrelatedHistory = resolve;
});
const unrelatedWriteRaceService = createSlackMessageService({
  api: async (method) => {
    if (method !== "conversations.history") return { ok: true, channels: [] };
    unrelatedHistoryReads += 1;
    await unrelatedHistoryGate;
    return { ok: true, messages: [{ ts: "1700000052.000001", text: "unrelated timeline" }] };
  },
  writeApi: async (_method, params) => ({
    ok: true,
    ts: "1700000053.000001",
    message: { ts: "1700000053.000001", text: params.text },
  }),
});
const unrelatedHistory = unrelatedWriteRaceService.getHistory("C123");
await Promise.resolve();
await unrelatedWriteRaceService.postMessage({
  conversationId: "C456",
  text: "different conversation one",
  commandId: "other-conversation-1",
});
await unrelatedWriteRaceService.postMessage({
  conversationId: "C789",
  text: "different conversation two",
  commandId: "other-conversation-2",
});
releaseUnrelatedHistory();
const unrelatedHistoryResult = await unrelatedHistory;
check(
  "unrelated mutations do not retry or fail an in-flight conversation history",
  unrelatedHistoryReads === 1 && unrelatedHistoryResult.messages[0]?.text === "unrelated timeline",
);

let invalidWrite = null;
try {
  await service.postMessage({ conversationId: "C123", text: "   " });
} catch (error) {
  invalidWrite = error;
}
check("blank post is rejected before write transport", invalidWrite?.code === "invalid_text" && invalidWrite?.status === 400);
let invalidBroadcast = null;
try {
  await service.postMessage({ conversationId: "C123", text: "hello", replyBroadcast: true });
} catch (error) {
  invalidBroadcast = error;
}
check("replyBroadcast without a thread is rejected", invalidBroadcast?.code === "invalid_reply_broadcast");

// The fallback form is useful for a tiny server adapter: the third argument
// tells one injected function that this is a write, rather than a GET.
const writeModes = [];
const modeService = createSlackMessageService({
  api: async (method, params, mode) => {
    writeModes.push({ method, params, mode });
    return {
      ok: true,
      ts: "1700000006.000006",
      message: { ts: "1700000006.000006", user: "U1", text: params.text },
    };
  },
});
await modeService.postMessage({ conversationId: "C123", text: "fallback write" });
check("write fallback passes an explicit third {write:true} mode", writeModes[0]?.mode?.write === true);

// The server binds a token once per route operation. That opaque context must
// follow every API call in a multi-step read (including users.info enrichment)
// and a write, so a mid-flight Connect cannot switch only the later calls.
const capturedTransport = { token: "captured-transport-token" };
const capturedTransportCalls = [];
const transportService = createSlackMessageService({
  api: async (method, params, transportContext) => {
    capturedTransportCalls.push({ method, transportContext });
    if (method === "conversations.history") {
      return { ok: true, messages: [{ ts: "1700000008.000008", user: "U2", text: "bound read" }] };
    }
    if (method === "users.info") {
      return { ok: true, user: { id: params.user, profile: { display_name: "Bound user" } } };
    }
    return { ok: true, channels: [] };
  },
  writeApi: async (_method, _params, transportContext) => {
    capturedTransportCalls.push({ method: "chat.postMessage", transportContext });
    return { ok: true, ts: "1700000009.000009", message: { ts: "1700000009.000009", text: "bound write" } };
  },
});
await transportService.getHistory("C123", {}, capturedTransport);
await transportService.postMessage({ conversationId: "C123", text: "bound write" }, capturedTransport);
const capturedHistoryCall = capturedTransportCalls.find((call) => call.method === "conversations.history");
const capturedProfileCall = capturedTransportCalls.find((call) => call.method === "users.info");
const capturedWriteCall = capturedTransportCalls.find((call) => call.method === "chat.postMessage");
check(
  "a captured transport identity stays bound while enrichment adds only its abort signal",
  capturedTransportCalls.length === 3 &&
    capturedHistoryCall?.transportContext === capturedTransport &&
    capturedWriteCall?.transportContext === capturedTransport &&
    capturedProfileCall?.transportContext !== capturedTransport &&
    capturedProfileCall?.transportContext?.token === capturedTransport.token &&
    capturedProfileCall?.transportContext?.signal instanceof AbortSignal &&
    !("signal" in capturedTransport),
);

// Command ids coalesce live writes too, not only a completed response.
let releaseSlowWrite;
let slowWriteCalls = 0;
const slowWrite = new Promise((resolve) => {
  releaseSlowWrite = resolve;
});
const slowService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    slowWriteCalls += 1;
    await slowWrite;
    return { ok: true, ts: "1700000007.000007", message: { ts: "1700000007.000007", text: "slow" } };
  },
});
const slowOne = slowService.postMessage({ conversationId: "C123", text: "slow", commandId: "in-flight" });
const slowTwo = slowService.postMessage({ conversationId: "C123", text: "slow", commandId: "in-flight" });
await Promise.resolve();
await Promise.resolve();
check("matching in-flight command ids coalesce to one write", slowWriteCalls === 1);
releaseSlowWrite();
const [slowResultOne, slowResultTwo] = await Promise.all([slowOne, slowTwo]);
check("coalesced in-flight callers receive the same normalized post result", slowResultOne.message?.ts === slowResultTwo.message?.ts);

// Unknown outcomes are intentionally held so a click/retry cannot duplicate a
// post that might have reached Slack. Slack's parsed rejections remain retryable.
let ambiguousCalls = 0;
const ambiguousService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    ambiguousCalls += 1;
    const error = new Error("gateway failed after send");
    error.status = 502;
    throw error;
  },
});
let ambiguousFirst = null;
let ambiguousSecond = null;
try {
  await ambiguousService.postMessage({ conversationId: "C123", text: "uncertain", commandId: "unknown-1" });
} catch (error) {
  ambiguousFirst = error;
}
try {
  await ambiguousService.postMessage({ conversationId: "C123", text: "uncertain", commandId: "unknown-1" });
} catch (error) {
  ambiguousSecond = error;
}
check("ambiguous write returns its original failure", ambiguousFirst?.status === 502);
check("ambiguous command id is retained and blocks replay", ambiguousCalls === 1 && ambiguousSecond?.code === "command_outcome_unknown" && ambiguousSecond?.status === 409);

// A damaged 2xx response is also ambiguous: Slack may have accepted the post
// before a proxy returned unusable data. It has no parsed Slack error code, so
// retain the command rather than treating it like a clean semantic rejection.
let malformedCalls = 0;
const malformedResponseService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    malformedCalls += 1;
    const error = new Error("invalid JSON from upstream");
    error.status = 200;
    throw error;
  },
});
try {
  await malformedResponseService.postMessage({ conversationId: "C123", text: "malformed", commandId: "unknown-2" });
} catch {
  // expected
}
let malformedRepeat = null;
try {
  await malformedResponseService.postMessage({ conversationId: "C123", text: "malformed", commandId: "unknown-2" });
} catch (error) {
  malformedRepeat = error;
}
check(
  "malformed 2xx response is retained as an unknown outcome",
  malformedCalls === 1 && malformedRepeat?.code === "command_outcome_unknown",
);

// An unknown post must also evict the old view: the only safe next step for a
// caller is a real Slack read, never the cached pre-write timeline.
let unknownRefreshReads = 0;
const unknownRefreshService = createSlackMessageService({
  api: async (method) => {
    if (method === "conversations.history") {
      unknownRefreshReads += 1;
      return { ok: true, messages: [{ ts: `170000001${unknownRefreshReads}.000001`, text: "fresh" }] };
    }
    return { ok: true, channels: [] };
  },
  writeApi: async () => {
    const error = new Error("connection closed after send");
    error.status = 502;
    throw error;
  },
});
await unknownRefreshService.getHistory("C123");
try {
  await unknownRefreshService.postMessage({ conversationId: "C123", text: "maybe sent", commandId: "unknown-refresh" });
} catch {
  // expected
}
await unknownRefreshService.getHistory("C123");
check("ambiguous post invalidates cached history before the required refresh", unknownRefreshReads === 2);

let semanticCalls = 0;
const semanticService = createSlackMessageService({
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    semanticCalls += 1;
    return { ok: false, error: "missing_scope" };
  },
});
for (let attempt = 0; attempt < 2; attempt += 1) {
  try {
    await semanticService.postMessage({ conversationId: "C123", text: "scope", commandId: "semantic-1" });
  } catch {
    // expected: Slack parsed and rejected this request before applying a post
  }
}
check("parsed Slack rejection is safe to retry with the same command id", semanticCalls === 2);

// --- thread: root/reply shape and exact-thread activity --------------------
const thread = await service.getThread("C123", "1700000001.000002");
check(
  "thread exposes its subscribed root separately",
  thread.root?.text === "root" &&
    thread.root?.isThreadRoot === true &&
    thread.root?.threadSubscribed === true,
);
check("thread replies are chronological", thread.replies.map((m) => m.text).join(",") === "reply one,reply two");
check("thread offers a uniform root-plus-replies messages list", thread.messages.map((m) => m.text).join(",") === "root,reply one,reply two");
check("thread carries Slack cursor", thread.nextCursor === "older-thread");
check(
  "thread fetch never regresses a newer posted activity cursor",
  service.getCachedActivityTs({ conversationId: "C123", threadTs: "1700000001.000002" }) === 1_700_000_005_000,
);
const threadCallsBeforeStalePeek = calls.filter((c) => c.method === "conversations.replies").length;
clock += 101;
const staleThread = service.peekThread("C123", "1700000001.000002");
check(
  "expired thread pages are available cache-only without a Slack read",
  staleThread?.messages?.map((message) => message.text).join(",") ===
      "root,reply one,reply two" &&
    calls.filter((c) => c.method === "conversations.replies").length === threadCallsBeforeStalePeek,
);
check(
  "cache-only thread misses never fall through to Slack",
  service.peekThread("C123", "1700000099.000099") === null &&
    calls.filter((c) => c.method === "conversations.replies").length === threadCallsBeforeStalePeek,
);

// A fresh replies page may omit the root (for example when Slack is serving a
// later cursor page). It must not silently renew a cached, potentially changed
// root just to make the response shape look complete.
let freshThreadReads = 0;
const freshThreadService = createSlackMessageService({
  api: async (method) => {
    if (method !== "conversations.replies") return { ok: true, channels: [] };
    freshThreadReads += 1;
    if (freshThreadReads === 1) {
      return {
        ok: true,
        messages: [{ ts: "1700000040.000001", text: "old cached root", reply_count: 1 }],
      };
    }
    return {
      ok: true,
      messages: [{ ts: "1700000041.000001", thread_ts: "1700000040.000001", text: "fresh reply only" }],
    };
  },
});
await freshThreadService.getThread("C123", "1700000040.000001");
const freshThreadPage = await freshThreadService.getThread("C123", "1700000040.000001", { fresh: true });
check(
  "fresh thread pages do not resurrect a cached root omitted by Slack",
  freshThreadReads === 2 &&
    freshThreadPage.root === null &&
    freshThreadPage.messages.map((message) => message.text).join(",") === "fresh reply only",
);

// Switching Slack users must drop every user-scoped cache. In particular, a
// later replies page can omit its root; it must never fall back to user A's
// cached root while serving user B.
let identityThreadReads = 0;
const identityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method) => {
    if (method !== "conversations.replies") return { ok: true, channels: [] };
    identityThreadReads += 1;
    return identityThreadReads === 1
      ? { ok: true, messages: [{ ts: "1700000020.000001", user: "UA", text: "user A root", reply_count: 1 }] }
      : { ok: true, messages: [{ ts: "1700000021.000001", thread_ts: "1700000020.000001", user: "UB", text: "user B reply" }] };
  },
});
await identityService.getThread("C123", "1700000020.000001");
identityService.setViewerId("UB");
const userBThread = await identityService.getThread("C123", "1700000020.000001");
check(
  "switching viewer clears cached roots from the previous user",
  identityThreadReads === 2 && userBThread.root === null && userBThread.messages[0]?.text === "user B reply",
);

let releaseOldDirectory;
let markOldDirectoryStarted;
const oldDirectoryGate = new Promise((resolve) => {
  releaseOldDirectory = resolve;
});
const oldDirectoryStarted = new Promise((resolve) => {
  markOldDirectoryStarted = resolve;
});
const directoryTransportTokens = [];
const inFlightDirectoryIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method, _params, transportContext) => {
    const token = transportContext?.token || "";
    directoryTransportTokens.push(`${method}:${token}`);
    if (method === "users.list") {
      if (token === "old-token") {
        markOldDirectoryStarted();
        await oldDirectoryGate;
      }
      return {
        ok: true,
        members: [
          {
            id: token === "old-token" ? "UA" : "UB",
            name: token === "old-token" ? "old" : "new",
            profile: { display_name: token === "old-token" ? "Old User" : "New User" },
          },
        ],
      };
    }
    if (method === "usergroups.list") return { ok: true, usergroups: [] };
    if (method === "emoji.list") return { ok: true, emoji: {} };
    throw new Error(`unexpected method ${method}`);
  },
});
const oldIdentityDirectory = inFlightDirectoryIdentityService.getDirectory({}, { token: "old-token" });
await oldDirectoryStarted;
inFlightDirectoryIdentityService.setViewerId("UB");
const newIdentityDirectory = await inFlightDirectoryIdentityService.getDirectory({}, { token: "new-token" });
releaseOldDirectory();
let oldIdentityDirectoryError = null;
try {
  await oldIdentityDirectory;
} catch (error) {
  oldIdentityDirectoryError = error;
}
const directoryTransportCallsBeforeCache = directoryTransportTokens.length;
const cachedNewIdentityDirectory = await inFlightDirectoryIdentityService.getDirectory(
  {},
  { token: "new-token" },
);
check(
  "directory transport and cache stay bound to the active token identity",
  oldIdentityDirectoryError?.code === "slack_identity_changed" &&
    newIdentityDirectory.users[0]?.displayName === "New User" &&
    cachedNewIdentityDirectory.users[0]?.displayName === "New User" &&
    directoryTransportTokens.length === directoryTransportCallsBeforeCache &&
    directoryTransportTokens.includes("users.list:old-token") &&
    directoryTransportTokens.includes("users.list:new-token"),
  JSON.stringify({ oldIdentityDirectoryError: oldIdentityDirectoryError?.code, directoryTransportTokens }),
);

// A slow users.info may outlive the primary page and a complete connection
// reset. Its late completion must neither overwrite the refreshed credential's
// profile nor remove that generation's same-user in-flight record.
let releaseOldProfile;
let releaseNewProfile;
let markOldProfileStarted;
let markNewProfileStarted;
let markOldProfileReturned;
const oldProfileGate = new Promise((resolve) => {
  releaseOldProfile = resolve;
});
const newProfileGate = new Promise((resolve) => {
  releaseNewProfile = resolve;
});
const oldProfileStarted = new Promise((resolve) => {
  markOldProfileStarted = resolve;
});
const newProfileStarted = new Promise((resolve) => {
  markNewProfileStarted = resolve;
});
const oldProfileReturned = new Promise((resolve) => {
  markOldProfileReturned = resolve;
});
const profileIdentityTokens = [];
const lateProfileIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method, params, transportContext) => {
    if (method === "conversations.history") {
      return {
        ok: true,
        messages: [{ ts: "1700000105.000001", user: "ULATE", text: params.channel }],
      };
    }
    if (method === "users.info") {
      const token = transportContext?.token || "";
      profileIdentityTokens.push(token);
      if (token === "old-token") {
        markOldProfileStarted();
        await oldProfileGate;
        markOldProfileReturned();
        return { ok: true, user: { id: params.user, profile: { display_name: "Old Profile" } } };
      }
      markNewProfileStarted();
      await newProfileGate;
      return { ok: true, user: { id: params.user, profile: { display_name: "New Profile" } } };
    }
    throw new Error(`unexpected method ${method}`);
  },
  config: { userEnrichmentBudgetMs: 5 },
});
const oldProfileHistory = lateProfileIdentityService.getHistory(
  "C511",
  {},
  { token: "old-token" },
);
await oldProfileStarted;
const oldProfilePage = await oldProfileHistory;
lateProfileIdentityService.refreshConnection();
const newProfileHistory = lateProfileIdentityService.getHistory(
  "C522",
  {},
  { token: "new-token" },
);
await newProfileStarted;
releaseNewProfile();
const newProfilePage = await newProfileHistory;
releaseOldProfile();
await oldProfileReturned;
await new Promise((resolve) => setImmediate(resolve));
const cachedCurrentProfilePage = await lateProfileIdentityService.getHistory(
  "C533",
  {},
  { token: "new-token" },
);
check(
  "late profile enrichment cannot write into or disrupt a refreshed connection's cache",
  oldProfilePage.messages[0]?.author?.name === "ULATE" &&
    newProfilePage.messages[0]?.author?.name === "New Profile" &&
    cachedCurrentProfilePage.messages[0]?.author?.name === "New Profile" &&
    profileIdentityTokens.join(",") === "old-token,new-token",
  JSON.stringify({ profileIdentityTokens, cachedName: cachedCurrentProfilePage.messages[0]?.author?.name }),
);

// A read that began for user A must not be shared with user B after a token
// switch, nor may its late completion overwrite B's newly fetched cache.
let releaseOldHistory;
let identityHistoryReads = 0;
const oldHistoryGate = new Promise((resolve) => {
  releaseOldHistory = resolve;
});
const inFlightIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method) => {
    if (method !== "conversations.history") return { ok: true, channels: [] };
    identityHistoryReads += 1;
    if (identityHistoryReads === 1) {
      await oldHistoryGate;
      return { ok: true, messages: [{ ts: "1700000030.000001", user: "UA", text: "user A history" }] };
    }
    return { ok: true, messages: [{ ts: "1700000031.000001", user: "UB", text: "user B history" }] };
  },
});
const oldIdentityHistory = inFlightIdentityService.getHistory("C123");
await Promise.resolve();
inFlightIdentityService.setViewerId("UB");
const newIdentityHistory = await inFlightIdentityService.getHistory("C123");
releaseOldHistory();
let oldIdentityHistoryError = null;
try {
  await oldIdentityHistory;
} catch (error) {
  oldIdentityHistoryError = error;
}
const cachedNewIdentityHistory = await inFlightIdentityService.getHistory("C123");
check(
  "switching viewer rejects an old in-flight history and preserves the new cache",
  identityHistoryReads === 2 &&
    oldIdentityHistoryError?.code === "slack_identity_changed" &&
    newIdentityHistory.messages[0]?.text === "user B history" &&
    cachedNewIdentityHistory.messages[0]?.text === "user B history",
);

// runCommand schedules a mutation on a microtask. If the identity changes in
// that tiny window, neither post nor reaction may reach the old token.
let preflightMutationWrites = 0;
const preflightIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    preflightMutationWrites += 1;
    return { ok: true, ts: "1700000032.000000", message: { ts: "1700000032.000000", text: "must not send" } };
  },
});
const queuedOldPost = preflightIdentityService.postMessage({
  conversationId: "C123",
  text: "old queued post",
  commandId: "queued-identity-post",
});
preflightIdentityService.setViewerId("UB");
let queuedOldPostError = null;
try {
  await queuedOldPost;
} catch (error) {
  queuedOldPostError = error;
}
const queuedOldReaction = preflightIdentityService.changeReaction({
  conversationId: "C123",
  ts: "1700000002.000003",
  name: "wave",
  action: "add",
  commandId: "queued-identity-reaction",
});
preflightIdentityService.setViewerId("UC");
let queuedOldReactionError = null;
try {
  await queuedOldReaction;
} catch (error) {
  queuedOldReactionError = error;
}
check(
  "identity reset before a queued mutation prevents both old-token writes",
  preflightMutationWrites === 0 &&
    queuedOldPostError?.code === "slack_identity_changed" &&
    queuedOldReactionError?.code === "slack_identity_changed",
);

// A mutation that began under the old identity may have completed in Slack,
// but its late response must not seed activity/cache state for the new one.
let releaseOldPost;
let oldPostWrites = 0;
const oldPostGate = new Promise((resolve) => {
  releaseOldPost = resolve;
});
const inFlightPostIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async () => ({ ok: true, channels: [] }),
  writeApi: async () => {
    oldPostWrites += 1;
    await oldPostGate;
    return { ok: true, ts: "1700000032.000001", message: { ts: "1700000032.000001", user: "UA", text: "old post" } };
  },
});
const oldIdentityPost = inFlightPostIdentityService.postMessage({
  conversationId: "C123",
  text: "old post",
  commandId: "identity-race-post",
});
await Promise.resolve();
await Promise.resolve();
inFlightPostIdentityService.setViewerId("UB");
releaseOldPost();
let oldIdentityPostError = null;
try {
  await oldIdentityPost;
} catch (error) {
  oldIdentityPostError = error;
}
check(
  "switching viewer rejects an old in-flight post without caching its activity",
  oldPostWrites === 1 &&
    oldIdentityPostError?.code === "slack_identity_changed" &&
    inFlightPostIdentityService.getCachedActivityTs("C123") === null,
);

let releaseOldReadInfo;
let signalOldReadInfo;
let oldReadWrites = 0;
const oldReadInfoStarted = new Promise((resolve) => {
  signalOldReadInfo = resolve;
});
const oldReadInfoGate = new Promise((resolve) => {
  releaseOldReadInfo = resolve;
});
const readIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method, params) => {
    if (method !== "conversations.info") throw new Error(`unexpected method ${method}`);
    signalOldReadInfo();
    await oldReadInfoGate;
    return {
      ok: true,
      channel: { id: params.channel, last_read: "1700000000.000000" },
    };
  },
  writeApi: async () => {
    oldReadWrites += 1;
    return { ok: true };
  },
});
const oldIdentityRead = readIdentityService.markConversationRead({
  conversationId: "C123",
  ts: "1700000002.000003",
});
await oldReadInfoStarted;
readIdentityService.setViewerId("UB");
releaseOldReadInfo();
let oldIdentityReadError = null;
try {
  await oldIdentityRead;
} catch (error) {
  oldIdentityReadError = error;
}
check(
  "an identity change between cursor verification and write cannot mark the old Slack user",
  oldIdentityReadError?.code === "slack_identity_changed" && oldReadWrites === 0,
);

// The thread cursor gets the same protection: an identity rotation while the
// thread mark is in flight signals a refresh rather than trusting the write.
let releaseThreadMarkWrite;
let signalThreadMarkWrite;
const threadMarkStarted = new Promise((resolve) => {
  signalThreadMarkWrite = resolve;
});
const threadMarkGate = new Promise((resolve) => {
  releaseThreadMarkWrite = resolve;
});
const threadIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method) => {
    throw new Error(`unexpected read method ${method}`);
  },
  writeApi: async (method) => {
    if (method !== "subscriptions.thread.mark") throw new Error(`unexpected write ${method}`);
    signalThreadMarkWrite();
    await threadMarkGate;
    return { ok: true };
  },
});
const oldIdentityThreadRead = threadIdentityService.markThreadRead({
  conversationId: "C123",
  threadTs: "1700000001.000001",
  ts: "1700000002.000003",
});
await threadMarkStarted;
threadIdentityService.setViewerId("UB");
releaseThreadMarkWrite();
let oldIdentityThreadError = null;
try {
  await oldIdentityThreadRead;
} catch (error) {
  oldIdentityThreadError = error;
}
check(
  "an identity change while a thread mark is in flight signals a refresh, not a stale success",
  oldIdentityThreadError?.code === "slack_identity_changed",
);

// --- validation + Slack API errors stay route-mappable ---------------------
let invalidError = null;
try {
  await service.getHistory("../../not-a-channel");
} catch (error) {
  invalidError = error;
}
check(
  "invalid conversation id fails before a Slack request with a client-error status",
  invalidError?.code === "invalid_conversation_id" && invalidError?.status === 400,
);

// --- file metadata: bounded cache, cloning, and identity isolation ----------
let fileInfoClock = 10_000;
let fileInfoCalls = 0;
const fileInfoContexts = [];
const fileInfoService = createSlackMessageService({
  viewerId: "UA",
  now: () => fileInfoClock,
  config: { fileInfoTtlMs: 100 },
  api: async (method, params, transportContext) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    fileInfoCalls += 1;
    fileInfoContexts.push(transportContext);
    return {
      ok: true,
      file: {
        ...rawImageFile,
        id: params.file,
        title: `file for ${transportContext?.token || "no-token"}`,
      },
    };
  },
});
let invalidFileError = null;
try {
  await fileInfoService.getFileInfo("../../not-a-file");
} catch (error) {
  invalidFileError = error;
}
check(
  "invalid file ids fail locally before files.info",
  invalidFileError?.code === "invalid_file_id" &&
    invalidFileError?.status === 400 &&
    fileInfoCalls === 0,
);
const firstFileInfo = await fileInfoService.getFileInfo(
  "F012CACHE",
  {},
  { token: "token-a" },
);
firstFileInfo.file.title = "mutated by caller";
const cachedFileInfo = await fileInfoService.getFileInfo(
  "F012CACHE",
  {},
  { token: "token-a" },
);
check(
  "files.info returns public metadata plus one private server-only preview URL",
  firstFileInfo.previewUrl === rawImageFile.url_private &&
    cachedFileInfo.file.id === "F012CACHE" &&
    cachedFileInfo.file.title === "file for token-a" &&
    !JSON.stringify(cachedFileInfo.file).includes("files.slack.test") &&
    fileInfoContexts[0]?.token === "token-a",
  JSON.stringify(cachedFileInfo),
);
check(
  "identical file info reads clone and reuse the five-minute cache",
  fileInfoCalls === 1 && fileInfoService.stats().fileInfo === 1,
);
await fileInfoService.getFileInfo("F012CACHE", { fresh: true }, { token: "token-a" });
check("fresh file info bypasses the cache", fileInfoCalls === 2);
fileInfoClock += 101;
await fileInfoService.getFileInfo("F012CACHE", {}, { token: "token-a" });
check("expired file info refreshes from Slack", fileInfoCalls === 3);
fileInfoService.setViewerId("UB");
check("viewer changes clear the identity-scoped file info cache", fileInfoService.stats().fileInfo === 0);
const switchedFileInfo = await fileInfoService.getFileInfo(
  "F012CACHE",
  {},
  { token: "token-b" },
);
check(
  "the new identity cannot reuse old file metadata",
  fileInfoCalls === 4 && switchedFileInfo.file.title === "file for token-b",
  JSON.stringify(switchedFileInfo),
);

let releaseOldFileInfo;
let signalOldFileInfoStarted;
const oldFileInfoStarted = new Promise((resolve) => {
  signalOldFileInfoStarted = resolve;
});
const oldFileInfoGate = new Promise((resolve) => {
  releaseOldFileInfo = resolve;
});
const fileInfoIdentityService = createSlackMessageService({
  viewerId: "UA",
  api: async (method, params, transportContext) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    if (transportContext?.token === "old-token") {
      signalOldFileInfoStarted();
      await oldFileInfoGate;
    }
    return {
      ok: true,
      file: { ...rawImageFile, id: params.file, title: transportContext?.token },
    };
  },
});
const oldFileInfoRead = fileInfoIdentityService.getFileInfo(
  "F012RACE",
  {},
  { token: "old-token" },
);
await oldFileInfoStarted;
fileInfoIdentityService.setViewerId("UB");
releaseOldFileInfo();
let oldFileInfoError = null;
try {
  await oldFileInfoRead;
} catch (error) {
  oldFileInfoError = error;
}
check(
  "an old identity's in-flight files.info result is rejected and cannot repopulate cache",
  oldFileInfoError?.code === "slack_identity_changed" &&
    fileInfoIdentityService.stats().fileInfo === 0,
);
const currentFileInfo = await fileInfoIdentityService.getFileInfo(
  "F012RACE",
  {},
  { token: "new-token" },
);
check(
  "file info reads resume under the current identity after a reset",
  currentFileInfo.file.title === "new-token" && fileInfoIdentityService.stats().fileInfo === 1,
);

const boundedFileInfoService = createSlackMessageService({
  config: { maxFileInfoEntries: 500 },
  api: async (method, params) => {
    if (method !== "files.info") throw new Error(`unexpected method ${method}`);
    return { ok: true, file: { ...rawImageFile, id: params.file } };
  },
});
await Promise.all(
  Array.from({ length: 205 }, (_, index) =>
    boundedFileInfoService.getFileInfo(`FINFO${String(index).padStart(3, "0")}`),
  ),
);
check(
  "file info cache remains capped at two hundred entries",
  boundedFileInfoService.stats().fileInfo === 200,
  `size ${boundedFileInfoService.stats().fileInfo}`,
);

const rejected = createSlackMessageService({ api: async () => ({ ok: false, error: "missing_scope" }) });
let slackError = null;
try {
  await rejected.listConversations();
} catch (error) {
  slackError = error;
}
check("Slack {ok:false} carries raw slackError for existing server mapper", slackError?.slackError === "missing_scope");

const missingMarkScope = createSlackMessageService({
  api: async (method, params) => {
    if (method !== "conversations.info") throw new Error(`unexpected method ${method}`);
    return { ok: true, channel: { id: params.channel, last_read: "1700000000.000000" } };
  },
  writeApi: async () => ({ ok: false, error: "missing_scope" }),
});
let missingMarkScopeError = null;
try {
  await missingMarkScope.markConversationRead({
    conversationId: "C123",
    ts: "1700000002.000003",
  });
} catch (error) {
  missingMarkScopeError = error;
}
check(
  "mark-read scope failures remain classifiable for local-success route handling",
  missingMarkScopeError?.slackError === "missing_scope",
);

// --- Message edits: sparse acknowledgements, cache fencing, no write retry ---
const editTs = "1700000002.000003";
const editInput = { conversationId: "C123", ts: editTs, text: "  edited :wave:  ", commandId: "edit-one" };
const editTransport = { token: "fixture-token" };
const editCalls = [];
let editText = "before edit";
let releaseEdit;
const editGate = new Promise((resolve) => { releaseEdit = resolve; });
const editService = createSlackMessageService({
  viewerId: "U1",
  api: async (method, params) => {
    if (method === "conversations.history") {
      return { ok: true, messages: [{ ts: editTs, text: editText, user: "U1" }] };
    }
    return api(method, params);
  },
  writeApi: async (method, params, transportContext) => {
    editCalls.push({ method, params, transportContext });
    await editGate;
    editText = params.text;
    return { ok: true, channel: params.channel, ts: params.ts, message: { text: params.text } };
  },
});
for (const invalid of [
  { ...editInput, conversationId: "bad/channel" },
  { ...editInput, ts: "bad timestamp" },
  { ...editInput, text: "  " },
  { ...editInput, text: "x".repeat(40_001) },
  { ...editInput, commandId: "bad command" },
]) {
  let error;
  try { await editService.updateMessage(invalid); } catch (caught) { error = caught; }
  check("edit rejects malformed input before transport", error?.status === 400 && editCalls.length === 0);
}
await editService.getHistory("C123");
await editService.getThread("C123", "1700000001.000002");
const editActivityBefore = editService.getCachedActivityTs("C123");
const firstEdit = editService.updateMessage(editInput, editTransport);
const duplicateEdit = editService.updateMessage(editInput, editTransport);
await Promise.resolve();
releaseEdit();
const [edited, sameEdit] = await Promise.all([firstEdit, duplicateEdit]);
check("concurrent edits share one exact write and captured identity context",
  editCalls.length === 1 && editCalls[0].method === "chat.update" &&
    JSON.stringify(editCalls[0].params) === JSON.stringify({ channel: "C123", ts: editTs, text: editInput.text }) &&
    editCalls[0].transportContext === editTransport);
check("edit normalizes top-level ts and returns only changed content",
  edited.ok && edited.refreshRequired && edited.message.ts === editTs &&
    edited.message.text === editInput.text && edited.message.displayText === "  edited 👋  " &&
    !Object.hasOwn(edited.message, "threadTs") && !Object.hasOwn(edited.message, "files") &&
    !Object.hasOwn(edited.message, "reactions") && !Object.hasOwn(edited.message, "author") &&
    JSON.stringify(edited) === JSON.stringify(sameEdit));
await editService.updateMessage(editInput, editTransport);
check("confirmed edit replay stays local", editCalls.length === 1);
check("edit invalidates both history and thread snapshots without advancing activity",
  editService.peekHistory("C123") === null && editService.peekThread("C123", "1700000001.000002") === null &&
    editService.getCachedActivityTs("C123") === editActivityBefore);
check("next history read sees the confirmed edit", (await editService.getHistory("C123")).messages[0]?.text === editInput.text);
for (const operation of [
  () => editService.updateMessage({ ...editInput, text: "different" }),
  () => editService.postMessage({ conversationId: "C123", text: editInput.text, commandId: editInput.commandId }),
]) {
  let error;
  try { await operation(); } catch (caught) { error = caught; }
  check("edit command ids cannot change content or operation", error?.code === "command_id_conflict" && editCalls.length === 1);
}

for (const outcome of ["transport", "invalid-response", "wrong-target"]) {
  let attempted = 0;
  const uncertainEdit = createSlackMessageService({
    api,
    writeApi: async () => {
      attempted += 1;
      if (outcome === "transport") throw new Error("connection dropped after write");
      return { ok: true, ts: outcome === "wrong-target" ? "1700000099.000099" : undefined };
    },
  });
  await uncertainEdit.getHistory("C123");
  let initialError;
  try { await uncertainEdit.updateMessage(editInput); } catch (error) { initialError = error; }
  check(`ambiguous edit (${outcome}) invalidates stale history`, Boolean(initialError) && uncertainEdit.peekHistory("C123") === null);
  let replayError;
  try { await uncertainEdit.updateMessage(editInput); } catch (error) { replayError = error; }
  check(`ambiguous edit (${outcome}) never retries the mutation`, attempted === 1 && replayError?.code === "command_outcome_unknown");
}

let rejectedEditWrites = 0;
const rejectedEdit = createSlackMessageService({
  api,
  writeApi: async () => { rejectedEditWrites += 1; return { ok: false, error: "cant_update_message" }; },
});
for (let attempt = 0; attempt < 2; attempt += 1) {
  let error;
  try { await rejectedEdit.updateMessage(editInput); } catch (caught) { error = caught; }
  check("definite edit rejection remains classifiable and explicitly retryable",
    error?.slackError === "cant_update_message" && rejectedEditWrites === attempt + 1);
}

let identityEditWrites = 0;
let releaseIdentityEdit;
const identityEditGate = new Promise((resolve) => { releaseIdentityEdit = resolve; });
const identityEditService = createSlackMessageService({
  viewerId: "U1",
  api,
  writeApi: async (_method, params) => {
    identityEditWrites += 1;
    await identityEditGate;
    return { ok: true, ts: params.ts, text: params.text };
  },
});
const queuedEdit = identityEditService.updateMessage(editInput);
identityEditService.setViewerId("U2");
let queuedEditError;
try { await queuedEdit; } catch (error) { queuedEditError = error; }
check("identity changes fence edits before transport", identityEditWrites === 0 && queuedEditError?.code === "slack_identity_changed");
const inFlightEdit = identityEditService.updateMessage({ ...editInput, commandId: "in-flight-edit" });
await Promise.resolve();
identityEditService.setViewerId("U3");
releaseIdentityEdit();
let inFlightEditError;
try { await inFlightEdit; } catch (error) { inFlightEditError = error; }
check("identity changes reject late edit results", identityEditWrites === 1 && inFlightEditError?.code === "slack_identity_changed");

// clear() is the reconnect/token-swap seam: no stale cache survives it.
service.clear();
check("clear resets every message cache", Object.values(service.stats()).every((n) => n === 0));

// --- sticky names: an expired name is served at once while its refresh runs ---
{
  let clock = 50_000_000;
  let holdProfiles = false;
  let releaseProfiles;
  let profileCalls = 0;
  const staleService = createSlackMessageService({
    now: () => clock,
    config: { userEnrichmentBudgetMs: 10, userProfileTtlMs: 1_000 },
    api: async (method, params) => {
      if (method === "conversations.history") {
        return { ok: true, messages: [{ ts: "1700000200.000001", user: "USTICKY", text: "hello" }] };
      }
      if (method === "users.info") {
        profileCalls += 1;
        if (holdProfiles) await new Promise((resolve) => { releaseProfiles = resolve; });
        return { ok: true, user: { id: params.user, profile: { display_name: holdProfiles ? "Renamed Sticky" : "Sticky" } } };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  const warm = await staleService.getHistory("C601", { fresh: true });
  clock += 1_001; // past the profile TTL
  holdProfiles = true;
  const stale = await staleService.getHistory("C601", { fresh: true });
  check(
    "an expired name is served immediately while users.info is held, and a refresh is attempted",
    warm.messages[0]?.author?.name === "Sticky" && stale.messages[0]?.author?.name === "Sticky" &&
      profileCalls === 2,
    JSON.stringify({ stale: stale.messages[0]?.author, profileCalls }),
  );
  releaseProfiles();
  await new Promise((resolve) => setImmediate(resolve));
  const refreshed = await staleService.getHistory("C601", { fresh: true });
  check(
    "the held refresh replaces the stale name without another lookup",
    refreshed.messages[0]?.author?.name === "Renamed Sticky" && profileCalls === 2,
    JSON.stringify({ refreshed: refreshed.messages[0]?.author, profileCalls }),
  );
  holdProfiles = true;
  staleService.refreshConnection();
  const afterRefresh = await staleService.getHistory("C601", { fresh: true });
  check(
    "a same-identity connection refresh keeps names displayable (stale) and re-fetches them",
    afterRefresh.messages[0]?.author?.name === "Renamed Sticky" && profileCalls === 3,
    JSON.stringify({ afterRefresh: afterRefresh.messages[0]?.author, profileCalls }),
  );
  releaseProfiles();
  await new Promise((resolve) => setImmediate(resolve));
}

// --- a cached cold page heals its authors once the name is learned ---
{
  let releaseProfile;
  const calls = [];
  const healAvatar = "https://avatars.slack-edge.test/healed-72.png";
  const healService = createSlackMessageService({
    config: { userEnrichmentBudgetMs: 5 },
    api: async (method, params) => {
      calls.push(method);
      if (method === "conversations.history") {
        return {
          ok: true,
          messages: [
            {
              ts: "1700000210.000001",
              user: "UHEAL",
              text: "top level",
              attachments: [{
                is_msg_unfurl: true,
                author_id: "UHEAL",
                ts: "1700000100.000001",
                text: "shared text",
                channel_id: "C602",
              }],
            },
            {
              ts: "1700000211.000001",
              user: "UNOBODY",
              subtype: "thread_broadcast",
              thread_ts: "1700000209.000001",
              text: "broadcast",
              root: { ts: "1700000209.000001", user: "UHEAL", text: "root" },
            },
          ],
        };
      }
      if (method === "conversations.replies") {
        return {
          ok: true,
          messages: [
            { ts: "1700000209.000001", user: "UHEAL", text: "root", reply_count: 1 },
            { ts: "1700000212.000001", thread_ts: "1700000209.000001", user: "UHEAL", text: "reply" },
          ],
        };
      }
      if (method === "users.info") {
        if (params.user !== "UHEAL") return { ok: false, error: "user_not_found" };
        await new Promise((resolve) => { releaseProfile = resolve; });
        return { ok: true, user: { id: "UHEAL", profile: { display_name: "Healed Name", image_72: healAvatar } } };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  const coldHistory = await healService.getHistory("C602");
  const coldThread = await healService.getThread("C602", "1700000209.000001");
  check(
    "a page whose enrichment budget ran out still returns raw-id authors first",
    coldHistory.messages[0]?.author?.name === "UHEAL" && coldThread.root?.author?.name === "UHEAL",
  );
  releaseProfile();
  await new Promise((resolve) => setImmediate(resolve));
  const callsBeforeWarm = calls.length;
  const warmHistory = await healService.getHistory("C602");
  const warmThread = await healService.getThread("C602", "1700000209.000001");
  const peeked = healService.peekHistory("C602");
  const healedAuthors = [
    warmHistory.messages[0]?.author,
    warmHistory.messages[0]?.sharedMessages?.[0]?.author,
    warmHistory.messages[1]?.threadRoot?.author,
    warmThread.root?.author,
    warmThread.replies[0]?.author,
    warmThread.messages[0]?.author,
    peeked.messages[0]?.author,
  ];
  check(
    "cached history, thread and peek responses heal every author slot without a Slack read",
    healedAuthors.every((author) => author?.name === "Healed Name" && author?.avatarUrl === healAvatar) &&
      calls.length === callsBeforeWarm,
    JSON.stringify({ healedAuthors, calls }),
  );
  check(
    "a truly unknown author keeps its id (the browser can still resolve it)",
    warmHistory.messages[1]?.author?.name === "UNOBODY",
    JSON.stringify(warmHistory.messages[1]?.author),
  );
  warmHistory.messages[0].author.name = "Caller mutation";
  check(
    "healing works on the response copy, never the cached page",
    (await healService.getHistory("C602")).messages[0]?.author?.name === "Healed Name" &&
      coldHistory.messages[0]?.author?.name === "UHEAL",
  );
}

// --- a cached page hands the browser known labels for mentions and reactors ---
// The browser's users.list snapshot never holds Slack Connect guests (or anyone
// past its cap), so a "@member" placeholder or a reactor id it cannot name gets
// the server's known label on the response copy. displayText is never rewritten.
{
  let releaseProfile;
  const calls = [];
  const labelService = createSlackMessageService({
    viewerId: "ULABELSELF",
    config: { userEnrichmentBudgetMs: 5 },
    api: async (method, params) => {
      calls.push(method);
      if (method === "conversations.history") {
        return {
          ok: true,
          messages: [{
            ts: "1700000240.000001",
            user: "UEXTERNAL",
            text: "hi <@UEXTERNAL>",
            reactions: [{ name: "eyes", count: 3, users: ["UEXTERNAL", "ULABELSELF", "UNOBODYTWO"] }],
          }],
        };
      }
      if (method === "users.info") {
        if (params.user !== "UEXTERNAL") return { ok: false, error: "user_not_found" };
        await new Promise((resolve) => { releaseProfile = resolve; });
        return { ok: true, user: { id: "UEXTERNAL", profile: { display_name: "", real_name: "Ext Person" } } };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  const cold = await labelService.getHistory("C605");
  const coldMention = cold.messages[0]?.displayMentions?.find((mention) => mention.kind === "user");
  check(
    "a page whose enrichment budget ran out carries a placeholder mention and no labels",
    cold.messages[0]?.displayText === "hi @member" && coldMention?.id === "UEXTERNAL" &&
      coldMention.label === undefined && cold.messages[0]?.reactions?.[0]?.userLabels === undefined,
    JSON.stringify(cold.messages[0]),
  );
  releaseProfile();
  await new Promise((resolve) => setImmediate(resolve));
  const callsBeforeWarm = calls.length;
  const warm = await labelService.getHistory("C605");
  const warmMessage = warm.messages[0];
  const warmMention = warmMessage?.displayMentions?.find((mention) => mention.kind === "user");
  check(
    "the cached page's placeholder mention carries the learned label, offsets untouched",
    warmMessage?.displayText === "hi @member" && warmMention?.label === "Ext Person" &&
      warmMention.start === coldMention?.start && warmMention.end === coldMention?.end &&
      calls.length === callsBeforeWarm,
    JSON.stringify({ warmMention, calls }),
  );
  check(
    "reactions name the known reactors only (never the viewer or an unknown id)",
    JSON.stringify(warmMessage?.reactions?.[0]?.userLabels) === JSON.stringify({ UEXTERNAL: "Ext Person" }) &&
      JSON.stringify(warmMessage?.reactions?.[0]?.userIds) === JSON.stringify(["UEXTERNAL", "ULABELSELF", "UNOBODYTWO"]),
    JSON.stringify(warmMessage?.reactions),
  );
  check(
    "labels ride the response copy, never the cached page",
    coldMention.label === undefined && cold.messages[0]?.reactions?.[0]?.userLabels === undefined &&
      labelService.peekHistory("C605")?.messages?.[0]?.reactions?.[0]?.userLabels?.UEXTERNAL === "Ext Person",
  );
}

// --- the first viewer keeps names learned under this token; a real change wipes ---
{
  let profileCalls = 0;
  const viewerService = createSlackMessageService({
    config: { userEnrichmentBudgetMs: 50 },
    api: async (method, params) => {
      if (method === "conversations.history") {
        return { ok: true, messages: [{ ts: "1700000220.000001", user: "UVIEW", text: "hello" }] };
      }
      if (method === "users.info") {
        profileCalls += 1;
        return profileCalls === 1
          ? { ok: true, user: { id: params.user, profile: { display_name: "Viewer Known" } } }
          : { ok: false, error: "user_not_found" };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  await viewerService.getHistory("C603");
  viewerService.setViewerId("UFIRST");
  const peekAfterFirst = viewerService.peekHistory("C603");
  const firstViewerRead = await viewerService.getHistory("C603");
  check(
    "the first viewer since construction resets caches but keeps known names (stale)",
    peekAfterFirst === null && firstViewerRead.messages[0]?.author?.name === "Viewer Known" &&
      profileCalls === 2,
    JSON.stringify({ author: firstViewerRead.messages[0]?.author, profileCalls }),
  );
  viewerService.setViewerId("USECOND");
  const secondViewerRead = await viewerService.getHistory("C603");
  check(
    "a real viewer change still hard-wipes the shared names",
    secondViewerRead.messages[0]?.author?.name === "UVIEW" && profileCalls === 3,
    JSON.stringify({ author: secondViewerRead.messages[0]?.author, profileCalls }),
  );
}

// --- the viewer's own post/edit echo is named from known profiles, cache only ---
{
  let profileCalls = 0;
  const echoService = createSlackMessageService({
    viewerId: "UPOSTER",
    config: { userEnrichmentBudgetMs: 50 },
    api: async (method, params) => {
      if (method === "conversations.history") {
        return { ok: true, messages: [{ ts: "1700000230.000001", user: "UPOSTER", text: "<@UMATE> hi" }] };
      }
      if (method === "users.info") {
        profileCalls += 1;
        return { ok: true, user: { id: params.user, profile: { display_name: params.user === "UPOSTER" ? "Poster" : "Mate" } } };
      }
      throw new Error(`unexpected method ${method}`);
    },
    writeApi: async (method, params) => method === "chat.update"
      ? { ok: true, channel: params.channel, ts: params.ts, message: { text: params.text } }
      : { ok: true, channel: params.channel, ts: "1700000231.000001",
        message: { ts: "1700000231.000001", user: "UPOSTER", text: params.text } },
  });
  await echoService.getHistory("C604");
  const callsBeforeWrites = profileCalls;
  const posted = await echoService.postMessage({ conversationId: "C604", text: "ping <@UMATE>" });
  const edited = await echoService.updateMessage({ conversationId: "C604", ts: "1700000231.000001", text: "pong <@UMATE>" });
  check(
    "a posted message names its author and mentions from known profiles without users.info",
    posted.message?.author?.name === "Poster" && posted.message?.displayText === "ping @Mate" &&
      edited.message?.displayText === "pong @Mate" && profileCalls === callsBeforeWrites,
    JSON.stringify({ author: posted.message?.author, text: posted.message?.displayText, edited: edited.message }),
  );
}

// --- app marks: a person's agent-sent message vs an app posting as itself ---
// The fixture shapes are the live ones (2026-10-16 history): a person through
// a connector (Claude/Cursor) carries ONLY app_id; this server's own app also
// stamps bot_id + a bot_profile with no user_id; an app's bot user posting as
// itself has a bot_profile naming that very user.
{
  const appMessages = [
    { ts: "1700000240.000001", user: "UADA", app_id: "A0CLAUDE", text: "via a connector" },
    {
      ts: "1700000240.000002", user: "UADA", app_id: "A0OWNAPP", bot_id: "B0OWN",
      bot_profile: { id: "B0OWN", app_id: "A0OWNAPP", name: "Report Viewer Notifications",
        icons: { image_72: "https://example.test/app.png" } },
      text: "Ada through our app",
    },
    {
      ts: "1700000240.000003", user: "UVIEWER", app_id: "A0OWNAPP", bot_id: "B0OWN",
      bot_profile: { id: "B0OWN", app_id: "A0OWNAPP", name: "Report Viewer Notifications" },
      text: "sent from here",
    },
    { ts: "1700000240.000004", user: "UVIEWER", app_id: "A0CLAUDE", text: "my agent" },
    {
      ts: "1700000240.000005", user: "UONCALL", app_id: "A0ONCALL", bot_id: "B0ONCALL",
      bot_profile: { id: "B0ONCALL", app_id: "A0ONCALL", user_id: "UONCALL", name: "Oncall Bot",
        icons: { image_72: "https://example.test/oncall.png" } },
      text: "SEV3",
    },
    { ts: "1700000240.000006", subtype: "bot_message", bot_id: "B0HOOK", username: "Deploy hook", text: "deployed" },
    { ts: "1700000240.000007", user: "UADA", text: "typed by hand" },
    {
      ts: "1700000240.000008", user: "UADA", app_id: "A0CLAUDE",
      bot_profile: { app_id: "A0SOMEOTHER", name: "Wrong App" }, text: "mismatched profile",
    },
  ];
  let ownApp = "A0OWNAPP";
  const threadTs = appMessages[0].ts;
  const appService = createSlackMessageService({
    viewerId: "UVIEWER",
    ownAppId: () => ownApp,
    config: { userEnrichmentBudgetMs: 50 },
    writeApi: async (method, params) => ({
      ok: true, channel: params.channel, ts: "1700000241.000001",
      message: {
        ts: "1700000241.000001", user: "UVIEWER", app_id: "A0OWNAPP", bot_id: "B0OWN",
        bot_profile: { id: "B0OWN", app_id: "A0OWNAPP", name: "Report Viewer Notifications" }, text: params.text,
      },
    }),
    api: async (method, params) => {
      if (method === "conversations.history") return { ok: true, messages: appMessages };
      if (method === "conversations.replies") {
        return { ok: true, messages: appMessages.map((message) => ({ ...message, thread_ts: threadTs })) };
      }
      if (method === "users.info") {
        // Ada's profile never resolves: her app-posted message must still not
        // borrow the app's bot_profile as her name or avatar.
        if (params.user === "UADA") return { ok: false, error: "user_not_found" };
        return { ok: true, user: { id: params.user, profile: { display_name: params.user === "UVIEWER" ? "Viewer" : "Oncall Bot" } } };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });
  const page = await appService.getHistory("C605");
  const byText = new Map(page.messages.map((message) => [message.text, message]));
  const marks = (text) => {
    const message = byText.get(text);
    return { sentVia: message?.sentVia, isApp: message?.author?.isApp, name: message?.author?.name, avatarUrl: message?.author?.avatarUrl };
  };
  check(
    "a person's connector post names the app id only (the browser names it from the directory)",
    isDeepStrictEqual(marks("via a connector"), { sentVia: { appId: "A0CLAUDE", name: null }, isApp: false, name: "UADA", avatarUrl: null }),
    JSON.stringify(marks("via a connector")),
  );
  check(
    "another person's post through our app is labeled with Slack's bot_profile name, never authored by it",
    isDeepStrictEqual(marks("Ada through our app"), {
      sentVia: { appId: "A0OWNAPP", name: "Report Viewer Notifications" }, isApp: false, name: "UADA", avatarUrl: null,
    }),
    JSON.stringify(marks("Ada through our app")),
  );
  check(
    "the viewer's own sends through this server's app carry no via label; their agent's posts do",
    marks("sent from here").sentVia === null && marks("sent from here").isApp === false &&
      marks("sent from here").name === "Viewer" &&
      isDeepStrictEqual(marks("my agent").sentVia, { appId: "A0CLAUDE", name: null }),
    JSON.stringify([marks("sent from here"), marks("my agent")]),
  );
  check(
    "an app's bot user posting as itself is the app (isApp, its icon), not a via label",
    isDeepStrictEqual(marks("SEV3"), { sentVia: null, isApp: true, name: "Oncall Bot", avatarUrl: "https://example.test/oncall.png" }),
    JSON.stringify(marks("SEV3")),
  );
  check(
    "a legacy bot_message is the app; a hand-typed message has no app marks at all",
    marks("deployed").isApp === true && marks("deployed").sentVia === null && marks("deployed").name === "Deploy hook" &&
      marks("typed by hand").isApp === false && marks("typed by hand").sentVia === null,
    JSON.stringify([marks("deployed"), marks("typed by hand")]),
  );
  check(
    "a bot_profile for a different app never names the message's app",
    isDeepStrictEqual(marks("mismatched profile").sentVia, { appId: "A0CLAUDE", name: null }),
    JSON.stringify(marks("mismatched profile")),
  );
  const thread = await appService.getThread("C605", threadTs);
  const threadVia = (text) => thread.messages.find((message) => message.text === text)?.sentVia;
  const posted = await appService.postMessage({ conversationId: "C605", text: "echo", threadTs });
  check(
    "thread replies and the post echo apply the own-app rule too (a reply is redrawn from the thread read)",
    threadVia("sent from here") === null &&
      isDeepStrictEqual(threadVia("Ada through our app"), { appId: "A0OWNAPP", name: "Report Viewer Notifications" }) &&
      isDeepStrictEqual(threadVia("my agent"), { appId: "A0CLAUDE", name: null }) &&
      posted.message?.sentVia === null && posted.message?.author?.isApp === false,
    JSON.stringify({ thread: thread.messages.map((message) => [message.text, message.sentVia]), posted: posted.message?.sentVia }),
  );
  // The own app is read on every page, not captured once: a token saved later
  // (Connect) or blanked counts on the next fresh read.
  ownApp = null;
  const withoutOwnApp = await appService.getHistory("C605", { fresh: true });
  ownApp = "A0OWNAPP";
  const withOwnAppAgain = await appService.getHistory("C605", { fresh: true });
  const ownSend = (read) => read.messages.find((message) => message.text === "sent from here")?.sentVia;
  check(
    "the own app id is read live on each page",
    isDeepStrictEqual(ownSend(withoutOwnApp), { appId: "A0OWNAPP", name: "Report Viewer Notifications" }) &&
      ownSend(withOwnAppAgain) === null,
    JSON.stringify([ownSend(withoutOwnApp), ownSend(withOwnAppAgain)]),
  );
  const unconfigured = normalizeSlackMessage(appMessages[2], { conversationId: "C605", viewerId: "UVIEWER" });
  check(
    "without a known own app the viewer's app-posted send stays labeled (the truthful default)",
    isDeepStrictEqual(unconfigured?.sentVia, { appId: "A0OWNAPP", name: "Report Viewer Notifications" }),
    JSON.stringify(unconfigured?.sentVia),
  );
}

// --- the stored "Sent using" line: footer, not body ---
// Slack's MCP server writes it INTO the message (2026-10-16 live shapes): a
// trailing context block with only `*Sent using* <@BOT>`, plus the same words on
// the end of `text` (all of it for a file upload). A message with a sentVia
// sheds both, so the body is the person's words and the browser's footer is
// the one place the label reads; every other shape stays exactly as Slack sent it.
// Bodies here are often a Block Kit section, not rich_text: display content
// prefers rich_text and would hide whether a context block survived.
{
  const line = (bot = "UCLAUDEBOT") => ({
    type: "context", block_id: "ctx", elements: [{ type: "mrkdwn", text: `*Sent using* <@${bot}>`, verbatim: false }],
  });
  const richText = (text) => ({
    type: "rich_text", block_id: "rt",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }],
  });
  const section = (text) => ({ type: "section", text: { type: "mrkdwn", text } });
  const viaClaude = (ts, overrides) => ({ ts, user: "UADA", app_id: "A0CLAUDE", ...overrides });
  const normalize = (raw, opts = {}) =>
    normalizeSlackMessage(raw, { conversationId: "C606", viewerId: "UVIEWER", ownAppId: "A0OWNAPP", ...opts });
  const body = (message) => ({ text: message?.text, displayText: message?.displayText, sentVia: message?.sentVia });
  const claudeVia = { appId: "A0CLAUDE", name: null, statedName: null };

  const typed = normalize(viaClaude("1700000250.000001", {
    text: "Deployed! *Sent using* <@UCLAUDEBOT>", blocks: [richText("Deployed!"), line()],
  }));
  check(
    "an agent's message keeps only the person's words; its sentVia is the label",
    isDeepStrictEqual(body(typed), { text: "Deployed!", displayText: "Deployed!", sentVia: claudeVia }),
    JSON.stringify(body(typed)),
  );
  const upload = normalize(viaClaude("1700000250.000002", {
    text: "*Sent using* <@UCLAUDEBOT>", blocks: [line()], subtype: "file_share",
    files: [{ id: "F0UPLOAD", name: "chart.png", mimetype: "image/png" }],
  }));
  check(
    "an agent's file upload has no body text left (the line was all of it)",
    upload?.text === "" && upload?.displayText === "" && upload?.sentVia?.appId === "A0CLAUDE" &&
      upload?.files?.length === 1,
    JSON.stringify({ ...body(upload), files: upload?.files?.length }),
  );
  const labeled = normalize(viaClaude("1700000250.000003", {
    text: "Shipped\n\n*Sent using* <@UCLAUDEBOT|claude>  ",
    blocks: [section("Shipped"),
      { type: "context", elements: [{ type: "mrkdwn", text: " *Sent using* <@UCLAUDEBOT|claude> " }] }],
  }));
  check(
    "a labeled mention and stray whitespace still match; a Block Kit body loses the line too",
    labeled?.text === "Shipped" && labeled?.displayText === "Shipped",
    JSON.stringify(body(labeled)),
  );
  const twice = normalize(viaClaude("1700000250.000004", {
    text: "quote: *Sent using* <@UOTHER> was here *Sent using* <@UCLAUDEBOT>",
    blocks: [richText("quote: *Sent using* <@UOTHER> was here"), line()],
  }));
  check(
    "only the trailing line goes; the same words earlier in the text stay",
    twice?.text === "quote: *Sent using* <@UOTHER> was here",
    JSON.stringify(body(twice)),
  );
  const blockAlone = normalize(viaClaude("1700000250.000005", { text: "Different fallback text", blocks: [line()] }));
  const blockAloneSection = normalize(viaClaude("1700000250.000006", {
    text: "Different fallback text", blocks: [section("Body"), line()],
  }));
  check(
    "the block alone is enough; text without the suffix is left as it was",
    isDeepStrictEqual(body(blockAlone), { text: "Different fallback text", displayText: "Different fallback text", sentVia: claudeVia }) &&
      blockAloneSection?.text === "Different fallback text" && blockAloneSection?.displayText === "Body",
    JSON.stringify([body(blockAlone), body(blockAloneSection)]),
  );
  const named = normalize(viaClaude("1700000250.000007", {
    text: "Named *Sent using* <@UCLAUDEBOT>", blocks: [richText("Named"), line()],
  }), { userProfiles: new Map([["UCLAUDEBOT", { display_name: "Claude", real_name: "Claude Bot", name: "claude" }]]) });
  const namedByProfile = normalize(viaClaude("1700000250.000008", {
    bot_profile: { app_id: "A0CLAUDE", name: "Claude App" },
    text: "Profile *Sent using* <@UCLAUDEBOT>", blocks: [richText("Profile"), line()],
  }), { userProfiles: new Map([["UCLAUDEBOT", { display_name: "Claude" }]]) });
  check(
    "the line's mention names the app as statedName, beside (never instead of) Slack's bot_profile name",
    isDeepStrictEqual(named?.sentVia, { appId: "A0CLAUDE", name: null, statedName: "Claude" }) &&
      isDeepStrictEqual(namedByProfile?.sentVia, { appId: "A0CLAUDE", name: "Claude App", statedName: "Claude" }),
    JSON.stringify([named?.sentVia, namedByProfile?.sentVia]),
  );

  // Shapes that are not Slack's stored label, or have no sentVia to carry it:
  // text AND display stay what the same message with no app at all gives.
  const untouched = [
    ["a hand-typed message (no app)", { ts: "1700000251.000001", user: "UADA",
      text: "*Sent using* <@UCLAUDEBOT>", blocks: [line()] }],
    ["the viewer's own send through this server's app", { ts: "1700000251.000002", user: "UVIEWER",
      app_id: "A0OWNAPP", bot_id: "B0OWN", bot_profile: { app_id: "A0OWNAPP", name: "Report Viewer" },
      text: "Hi *Sent using* <@UCLAUDEBOT>", blocks: [section("Hi"), line()] }],
    ["an app posting as itself", { ts: "1700000251.000003", user: "UONCALL", app_id: "A0ONCALL", bot_id: "B0ONCALL",
      bot_profile: { app_id: "A0ONCALL", user_id: "UONCALL", name: "Oncall" },
      text: "Hi *Sent using* <@UCLAUDEBOT>", blocks: [section("Hi"), line()] }],
    ["a line that is not the last block", viaClaude("1700000251.000004", {
      text: "*Sent using* <@UCLAUDEBOT> then more", blocks: [line(), section("then more")] })],
    ["a context block that says more", viaClaude("1700000251.000005", {
      text: "Hi *Sent using* <@UCLAUDEBOT> today",
      blocks: [section("Hi"), { type: "context", elements: [{ type: "mrkdwn", text: "*Sent using* <@UCLAUDEBOT> today" }] }] })],
    ["a context block with two elements", viaClaude("1700000251.000006", {
      text: "Hi *Sent using* <@UCLAUDEBOT>",
      blocks: [section("Hi"), { type: "context", elements: [{ type: "mrkdwn", text: "*Sent using* <@UCLAUDEBOT>" },
        { type: "mrkdwn", text: "and more" }] }] })],
    // Display never draws a plain_text context element; its kept text says it all.
    ["a plain-text context element", viaClaude("1700000251.000007", {
      text: "Hi *Sent using* <@UCLAUDEBOT>",
      blocks: [section("Hi"), { type: "context", elements: [{ type: "plain_text", text: "*Sent using* <@UCLAUDEBOT>" }] }] }),
    false],
    ["a channel, not a bot user", viaClaude("1700000251.000008", {
      text: "Hi *Sent using* <#C123>",
      blocks: [section("Hi"), { type: "context", elements: [{ type: "mrkdwn", text: "*Sent using* <#C123>" }] }] })],
  ];
  const kept = untouched.map(([label, raw, drawsLine = true]) => {
    const actual = normalize(raw);
    const { app_id: _appId, bot_id: _botId, bot_profile: _profile, ...noApp } = raw;
    const expected = normalize(noApp);
    return [label, actual?.text === raw.text && actual?.displayText === expected?.displayText &&
      /Sent using/.test(actual?.displayText || "") === drawsLine, actual?.displayText];
  });
  check(
    "every other shape keeps Slack's text and display exactly (the line still reads in the body)",
    kept.every(([, same]) => same),
    JSON.stringify(kept),
  );

  const broadcast = normalize(viaClaude("1700000252.000001", {
    subtype: "thread_broadcast", thread_ts: "1700000250.000001", text: "Also here *Sent using* <@UCLAUDEBOT>",
    blocks: [richText("Also here"), line()],
    root: viaClaude("1700000250.000001", { text: "Root *Sent using* <@UCLAUDEBOT>", blocks: [richText("Root"), line()] }),
  }));
  check(
    "a thread broadcast and its embedded root both shed the line",
    broadcast?.text === "Also here" && broadcast?.threadRoot?.text === "Root" &&
      broadcast?.threadRoot?.sentVia?.appId === "A0CLAUDE",
    JSON.stringify({ text: broadcast?.text, root: body(broadcast?.threadRoot) }),
  );

  // Linear on hostile input: a long whitespace run the suffix test must fail
  // after (a `\s*…$` regex backtracks quadratically here: seconds, not ms).
  const spaces = " ".repeat(100_000);
  const timed = (text) => {
    const started = process.hrtime.bigint();
    const message = normalize(viaClaude("1700000253.000001", { text, blocks: [richText("x"), line()] }));
    return { text: message?.text, tookMs: Number(process.hrtime.bigint() - started) / 1e6 };
  };
  const hostile = [
    timed(`x${spaces}*Sent using* <@UCLAUDEBOT> z`),
    timed(`x${spaces}y`),
    timed(`x${spaces}*Sent using* <@UCLAUDEBOT>`),
  ];
  check(
    "stripping stays linear on a long whitespace run, matched or not",
    hostile[0].text === `x${spaces}*Sent using* <@UCLAUDEBOT> z`.slice(0, 40_000) &&
      hostile[1].text === `x${spaces}y`.slice(0, 40_000) && hostile[2].text === "x" &&
      hostile.every((run) => run.tookMs < 250),
    JSON.stringify(hostile.map((run) => ({ text: run.text?.slice(0, 4), length: run.text?.length, tookMs: run.tookMs }))),
  );
}

finish("probe-slack-message-service");
