#!/usr/bin/env node
// Slack message-backend contract probe. It boots an isolated report-viewer
// process and points its Slack Web API calls at a local mock — never Slack.
//
// Covers the first read/write slice:
//   GET /api/slack/messages/status
//   GET /api/slack/messages/directory
//   GET /api/slack/messages/conversations
//   GET /api/slack/messages/conversations/:channelId
//   GET /api/slack/messages/conversations/:channelId/history
//   GET /api/slack/messages/conversations/:channelId/threads/:threadTs
//   GET /api/slack/messages/files/:fileId/preview
//   POST /api/slack/messages/conversations/:channelId/post
//   POST /api/slack/messages/conversations/:channelId/update
//   POST /api/slack/messages/conversations/:channelId/files
//   POST /api/slack/messages/reaction
//
// The server starts once with no token, then restarts with a probe-only token.
// That makes both the unconfigured state and the normal authenticated path
// deterministic, while proving the token stays server-side.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { spawnSync } from "node:child_process";
import {
  bootProbeServer, check, finish, freePort, sleep, spawnProbeServer, stateTokenHeaders, tmpDir, waitForProbeServer,
} from "./probe-lib.mjs";

const TOKEN = "xoxp-slack-message-probe-token-not-a-secret";
// The real xapp-<n>-<APP_ID>-… shape: the server reads its own app id off it
// (ownAppId), so the viewer's sends through that app carry no "via" label.
const SOCKET_APP_TOKEN = "xapp-1-A0PROBEAPP-1-slackmessageprobenotasecret";
const SECOND_TOKEN = "xoxp-slack-message-probe-second-token-not-a-secret";
const ROTATED_TOKEN = "xoxp-slack-message-probe-rotated-token-not-a-secret";
const TOKEN_OAUTH_SCOPES =
  "channels:history, channels:read, channels:write, groups:write, im:write, mpim:write, chat:write, files:read, files:write, reactions:read";
const SECOND_TOKEN_OAUTH_SCOPES =
  "channels:history,channels:read,chat:write,reactions:read";
const CHANNEL = "C0123ABCD";
const PRIVATE_CHANNEL = "G0123PRIV";
const OFF_PAGE_CHANNEL = "C0123ROADMAPS";
const DIRECT_MESSAGE = "D0123ALIC";
const DIRECT_THREAD_ROOT_TS = "1712345688.000300";
const DIRECT_THREAD_REPLY_TS = "1712345690.000400";
const DIRECT_MESSAGE_TS = "1712345692.000500";
const ROOT_TS = "1712345678.000100";
const TRACKED_CHANNEL = "C0999TRACK";
const TRACKED_ROOT_TS = `${Math.floor(Date.now() / 1000) - 120}.000100`;
const TRACKED_UNFOLLOWED_ROOT_TS = `${Math.floor(Date.now() / 1000) - 240}.000100`;
const TRACKED_STALE_ROOT_TS = `${Math.floor(Date.now() / 1000) - 360}.000100`;
const TRACKED_INACCESSIBLE_ROOT_TS = `${Math.floor(Date.now() / 1000) - 420}.000100`;
const HARVEST_ROOT_TS = `${Math.floor(Date.now() / 1000) - 600}.000910`;
const DIRECT_ONLY_ROOT_TS = `${Math.floor(Date.now() / 1000) - 500}.000920`;
const FAIR_NOISY_CHANNEL = "C0999NOISY";
const FAIR_TARGET_CHANNEL = "C0999TARGET";
const FAIR_PARTICIPANT_ROOT_TS = `${Math.floor(Date.now() / 1000) - 5_000}.000901`;
const FAIR_TARGET_OTHER_ROOT_TS = `${Math.floor(Date.now() / 1000) - 4_900}.000902`;
const HISTORY_CURSOR = "history-page-2";
const CONVERSATION_CURSOR = "conversations-page-2";
const DIRECTORY_CURSOR = "directory-page-2";
const ROOT_POST_TEXT = "A root post from the Slack message probe";
const THREAD_POST_TEXT = "A thread reply from the Slack message probe";
const HTTP_FAILURE_POST_TEXT = "__probe_slack_write_http_failure__";
const TRANSPORT_FAILURE_POST_TEXT = "__probe_slack_write_transport_failure__";
const IMAGE_FILE_ID = "F0123IMAGE";
const GENERIC_FILE_ID = "F0123ARCHIVE";
const SNIPPET_FILE_ID = "F0123SNIPPET";
const MISSING_SCOPE_FILE_ID = "F0123NOSCOPE";
const UNSAFE_REDIRECT_FILE_ID = "F0123REDIRECT";
const CHUNKED_FILE_ID = "F0123CHUNKED";
const DELAYED_FILE_ID = "F0123DELAYED";
const IMAGE_ORIGINAL_PATH = "/files-pri/T0123PROBE-F0123IMAGE/quarterly-chart.png";
const IMAGE_THUMB_PATH = "/files-pri/T0123PROBE-F0123IMAGE/chart_360.png";
const UNSAFE_ORIGINAL_PATH = "/files-pri/T0123PROBE-F0123REDIRECT/unsafe.png";
const UNSAFE_REDIRECT_PATH = "/files-pri/T0123PROBE-F0123REDIRECT/unsafe_360.png";
const CHUNKED_ORIGINAL_PATH = "/files-pri/T0123PROBE-F0123CHUNKED/chunked.png";
const CHUNKED_THUMB_PATH = "/files-pri/T0123PROBE-F0123CHUNKED/chunked_360.png";
const DELAYED_ORIGINAL_PATH = "/files-pri/T0123PROBE-F0123DELAYED/delayed.png";
const DELAYED_THUMB_PATH = "/files-pri/T0123PROBE-F0123DELAYED/delayed_360.png";

function privateFileKind(pathname) {
  if (pathname === IMAGE_ORIGINAL_PATH || pathname === IMAGE_THUMB_PATH) return "image";
  if (pathname === UNSAFE_ORIGINAL_PATH || pathname === UNSAFE_REDIRECT_PATH) return "unsafe";
  if (pathname === CHUNKED_ORIGINAL_PATH || pathname === CHUNKED_THUMB_PATH) return "chunked";
  if (pathname === DELAYED_ORIGINAL_PATH || pathname === DELAYED_THUMB_PATH) return "delayed";
  return null;
}
const IMAGE_FILE_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const IMAGE_FILE_BYTES_REVISION_2 = Buffer.concat([
  IMAGE_FILE_BYTES,
  Buffer.from("probe-image-revision-2", "utf8"),
]);
const DELAYED_FILE_EARLY_BYTES = Buffer.from("old-identity-early|", "utf8");
const DELAYED_FILE_LATE_BYTES = Buffer.from("old-identity-late", "utf8");
const UPLOAD_FILE_BYTES = Buffer.from("\0binary\xffupload\r\nbytes", "latin1");
const UPLOAD_PATH_PREFIX = "/upload/v1/";
const UPLOAD_MAX_REQUEST_BYTES = 25 * 1024 * 1024 + 128 * 1024;

const base = (port) => `http://127.0.0.1:${port}`;

function sameOriginUploadHeaders(port, overrides = {}) {
  return {
    origin: base(port),
    "sec-fetch-site": "same-origin",
    ...overrides,
  };
}

function sendJson(res, payload, status = 200, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function sendBytes(res, payload, headers = {}, status = 200) {
  res.writeHead(status, {
    "content-length": String(payload.length),
    ...headers,
  });
  res.end(payload);
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(Buffer.alloc(0)));
  });
}

function probeSlackFiles(mockBaseUrl) {
  return [
    {
      id: IMAGE_FILE_ID,
      name: "quarterly-chart.png",
      title: "Quarterly chart",
      mimetype: "image/png",
      filetype: "png",
      pretty_type: "PNG",
      size: IMAGE_FILE_BYTES.length,
      mode: "hosted",
      is_external: false,
      original_w: 640,
      original_h: 360,
      alt_txt: "Quarterly revenue chart",
      permalink: "https://probe.slack.test/files/U0123ALIC/F0123IMAGE/quarterly-chart.png",
      thumb_360: `${mockBaseUrl}${IMAGE_THUMB_PATH}`,
      thumb_360_w: 360,
      thumb_360_h: 203,
      // This value is deliberately present in Slack's raw object. The public
      // message contract must never expose it to the credential-free browser.
      url_private: `${mockBaseUrl}${IMAGE_ORIGINAL_PATH}`,
    },
    {
      id: GENERIC_FILE_ID,
      name: "probe-archive.zip",
      title: "Probe archive",
      mimetype: "application/zip",
      filetype: "zip",
      pretty_type: "ZIP",
      size: 4096,
      mode: "hosted",
      is_external: false,
      permalink: "https://probe.slack.test/files/U0123ALIC/F0123ARCHIVE/probe-archive.zip",
      url_private: `${mockBaseUrl}/files-pri/T0123PROBE-F0123ARCHIVE/probe-archive.zip`,
    },
    {
      id: SNIPPET_FILE_ID,
      name: "deploy.log",
      title: "Deploy output",
      mimetype: "text/plain",
      filetype: "text",
      pretty_type: "Plain Text",
      size: 321,
      mode: "snippet",
      is_external: false,
      preview: "build ok\ndeploy pending",
      preview_is_truncated: true,
      permalink: "https://probe.slack.test/files/U0123ALIC/F0123SNIPPET/deploy.log",
      url_private: `${mockBaseUrl}/files-pri/T0123PROBE-F0123SNIPPET/deploy.log`,
    },
  ];
}

function imageFileInfo(mockBaseUrl, overrides = {}) {
  return {
    id: IMAGE_FILE_ID,
    name: "quarterly-chart.png",
    title: "Quarterly chart",
    mimetype: "image/png",
    filetype: "png",
    pretty_type: "PNG",
    size: IMAGE_FILE_BYTES.length,
    mode: "hosted",
    is_external: false,
    original_w: 640,
    original_h: 360,
    alt_txt: "Quarterly revenue chart",
    permalink: "https://probe.slack.test/files/U0123ALIC/F0123IMAGE/quarterly-chart.png",
    thumb_360: `${mockBaseUrl}${IMAGE_THUMB_PATH}`,
    thumb_360_w: 360,
    thumb_360_h: 203,
    url_private: `${mockBaseUrl}${IMAGE_ORIGINAL_PATH}`,
    ...overrides,
  };
}

function conversationPageOne() {
  return {
    ok: true,
    channels: [
      {
        id: CHANNEL,
        name: "general",
        is_channel: true,
        is_private: false,
        is_im: false,
        is_mpim: false,
        is_archived: false,
        topic: { value: "Probe discussions" },
        last_read: "1712345600.000001",
      },
      {
        id: DIRECT_MESSAGE,
        is_channel: false,
        is_private: true,
        is_im: true,
        is_mpim: false,
        is_archived: false,
        user: "U0123ALIC",
        last_read: "1712345600.000002",
      },
    ],
    response_metadata: { next_cursor: CONVERSATION_CURSOR },
  };
}

function conversationPageTwo() {
  return {
    ok: true,
    channels: [
      {
        id: PRIVATE_CHANNEL,
        name: "private-probe",
        is_channel: true,
        is_private: true,
        is_im: false,
        is_mpim: false,
        is_archived: false,
        last_read: "1712345600.000003",
      },
    ],
    response_metadata: { next_cursor: "" },
  };
}

const ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  ts: ROOT_TS,
  text: "Root <@U0123SELF> <!subteam^S0123TEAM> :eyes: &amp; ready",
  blocks: [
    {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_section",
          elements: [
            { type: "text", text: "Root " },
            { type: "user", user_id: "U0123SELF" },
            { type: "text", text: " " },
            { type: "usergroup", usergroup_id: "S0123TEAM" },
            { type: "text", text: " " },
            { type: "emoji", name: "eyes", unicode: "1f440" },
            { type: "text", text: " & ready" },
          ],
        },
      ],
    },
  ],
  reply_count: 2,
  reply_users: ["U0123SELF", "U0123ALIC"],
  subscribed: true,
  latest_reply: "1712345681.000300",
  reactions: [{ name: "eyes", count: 2, users: ["U0123SELF", "U0123ALIC"] }],
};

const HARVEST_ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  // Alice posted through the same app the probe's app token names: another
  // person's app post is labeled even when it is this server's own app.
  app_id: "A0PROBEAPP",
  ts: HARVEST_ROOT_TS,
  text: "Recent history root with viewer participation",
  reply_count: 2,
  reply_users: ["U0123SELF", "U0123ALIC"],
  subscribed: true,
  latest_reply: `${Math.floor(Date.now() / 1000) - 300}.000911`,
};

const DIRECT_ONLY_ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  ts: DIRECT_ONLY_ROOT_TS,
  text: "Direct-only root without root participation metadata",
  reply_count: 1,
  latest_reply: `${Math.floor(Date.now() / 1000) - 200}.000921`,
};

const DIRECT_ONLY_REPLY_MESSAGE = {
  type: "message",
  user: "U0123SELF",
  username: "probe-user",
  ts: `${Math.floor(Date.now() / 1000) - 200}.000921`,
  thread_ts: DIRECT_ONLY_ROOT_TS,
  text: "Viewer reply proves direct-thread participation",
};

const NEWER_HISTORY_MESSAGE = {
  type: "message",
  user: "U0123SELF",
  username: "probe-user",
  // The viewer's send through the app SOCKET_APP_TOKEN names (this server's).
  app_id: "A0PROBEAPP",
  ts: "1712345690.000400",
  text: "A later <https://example.test/review?a=1&amp;b=2|channel link>",
  subscribed: false,
};

const OLDER_HISTORY_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  ts: "1712345500.000050",
  text: "An older page of history",
};

const THREAD_REPLY_ONE = {
  type: "message",
  user: "U0123SELF",
  username: "probe-user",
  ts: "1712345680.000200",
  thread_ts: ROOT_TS,
  text: "First thread reply",
};

const THREAD_REPLY_TWO = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  ts: "1712345681.000300",
  thread_ts: ROOT_TS,
  text: "Second thread reply",
  reactions: [{ name: "thumbsup", count: 1, users: ["U0123SELF"] }],
};

const TRACKED_ROOT_MESSAGE = {
  type: "message",
  user: "U0123SELF",
  username: "probe-user",
  ts: TRACKED_ROOT_TS,
  thread_ts: TRACKED_ROOT_TS,
  text: "A followed tracked thread",
  reply_count: 1,
  subscribed: true,
  latest_reply: `${Math.floor(Date.now() / 1000) - 30}.000200`,
};

const TRACKED_UNFOLLOWED_ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  username: "alice",
  ts: TRACKED_UNFOLLOWED_ROOT_TS,
  thread_ts: TRACKED_UNFOLLOWED_ROOT_TS,
  text: "An unfollowed tracked thread",
  reply_count: 1,
  subscribed: false,
  latest_reply: `${Math.floor(Date.now() / 1000) - 60}.000200`,
};

const FAIR_PARTICIPANT_ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  ts: FAIR_PARTICIPANT_ROOT_TS,
  thread_ts: FAIR_PARTICIPANT_ROOT_TS,
  text: "Older followed root that must survive a noisy channel",
  reply_count: 1,
  reply_users: ["U0123SELF"],
  subscribed: true,
  latest_reply: `${Math.floor(Date.now() / 1000) - 4_800}.000903`,
};

const FAIR_TARGET_OTHER_ROOT_MESSAGE = {
  type: "message",
  user: "U0123ALIC",
  ts: FAIR_TARGET_OTHER_ROOT_TS,
  thread_ts: FAIR_TARGET_OTHER_ROOT_TS,
  text: "Second target-channel root",
  reply_count: 1,
  subscribed: false,
  latest_reply: `${Math.floor(Date.now() / 1000) - 4_700}.000904`,
};

const FAIR_NOISY_ROOT_MESSAGES = Array.from({ length: 42 }, (_, index) => {
  const rootSeconds = Math.floor(Date.now() / 1000) - 100 - index;
  const replySeconds = Math.floor(Date.now() / 1000) - 10 - index;
  const fraction = String(index + 1).padStart(6, "0");
  const ts = `${rootSeconds}.${fraction}`;
  return {
    type: "message",
    user: index === 41 ? "U0123SELF" : "U0123ALIC",
    ts,
    thread_ts: ts,
    text: `Noisy root ${index + 1}`,
    reply_count: 1,
    subscribed: false,
    latest_reply: `${replySeconds}.${fraction}`,
  };
});

const FAIR_ROOT_MESSAGES_BY_KEY = new Map([
  [`${FAIR_TARGET_CHANNEL}:${FAIR_PARTICIPANT_ROOT_TS}`, FAIR_PARTICIPANT_ROOT_MESSAGE],
  [`${FAIR_TARGET_CHANNEL}:${FAIR_TARGET_OTHER_ROOT_TS}`, FAIR_TARGET_OTHER_ROOT_MESSAGE],
  ...FAIR_NOISY_ROOT_MESSAGES.map((root) => [
    `${FAIR_NOISY_CHANNEL}:${root.ts}`,
    root,
  ]),
]);

const USERS = {
  U0123ALIC: {
    id: "U0123ALIC",
    profile: { display_name: "Alice", real_name: "Alice Probe", image_72: "https://probe.slack.test/alice.png" },
  },
  U0123SELF: {
    id: "U0123SELF",
    profile: { display_name: "Probe User", real_name: "Probe User", image_72: "https://probe.slack.test/probe-user.png" },
  },
};

function secondTokenEmoji(token) {
  if (token === SECOND_TOKEN) {
    return {
      second_party: "https://emoji.probe.slack.test/second-party.gif",
    };
  }
  return {
    party_parrot: "https://emoji.probe.slack.test/party-parrot.gif",
    parrot_alias: "alias:party_parrot",
    nested_alias: "alias:parrot_alias",
    loop_a: "alias:loop_b",
    loop_b: "alias:loop_a",
    unsafe_file: "file:///tmp/emoji.png",
  };
}

async function bootMockSlack() {
  const calls = [];
  let oauthScopesHeaders = new Map([
    [TOKEN, TOKEN_OAUTH_SCOPES],
    [SECOND_TOKEN, SECOND_TOKEN_OAUTH_SCOPES],
    [ROTATED_TOKEN, TOKEN_OAUTH_SCOPES],
  ]);
  let mockBaseUrl = "";
  let postedMessageCount = 0;
  let heldAuth = null;
  let heldHistory = null;
  let heldUserInfo = null;
  let heldDelayedPreview = null;
  let heldUploadTicket = null;
  let heldUploadCompletion = null;
  let nextMarkFailure = null;
  let nextUploadTicket = 0;
  let imageByteRevision = 1;
  let imagePreviewBytesServed = 0;
  let directThreadReplyOnly = false;
  let socketOpenTarget = null;
  const readCursors = new Map();
  const uploadTickets = new Map();
  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    const method = requestUrl.pathname.replace(/^\/api\//, "");
    const bodyBytes = await readRequestBody(req);
    const body = bodyBytes.toString("utf8");
    const contentType = req.headers["content-type"] || "";
    let bodyJson = null;
    try {
      bodyJson = body ? JSON.parse(body) : null;
    } catch {
      // Leave this null: the method handler below returns Slack's normal bad
      // argument response, while the probe can still show the raw request.
    }
    const bodyForm = contentType.includes("application/x-www-form-urlencoded")
      ? Object.fromEntries(new URLSearchParams(body))
      : null;
    const call = {
      method,
      requestMethod: req.method,
      authorization: req.headers.authorization || "",
      contentType,
      ifNoneMatch: req.headers["if-none-match"] || "",
      query: Object.fromEntries(requestUrl.searchParams),
      body,
      bodyBytes,
      bodyJson,
      bodyForm,
    };
    calls.push(call);

    const isApiRequest = requestUrl.pathname.startsWith("/api/");
    const fileKind = privateFileKind(requestUrl.pathname);
    const isPrivateFileRequest = fileKind != null;
    const isCredentialLeakTarget = requestUrl.pathname === "/token-steal";
    const isExternalUploadRequest = requestUrl.pathname.startsWith(UPLOAD_PATH_PREFIX);
    if (!isApiRequest && !isPrivateFileRequest && !isCredentialLeakTarget && !isExternalUploadRequest) {
      sendJson(res, { ok: false, error: "unknown_method" }, 404);
      return;
    }

    if (method === "apps.connections.open") {
      if (call.authorization !== `Bearer ${SOCKET_APP_TOKEN}`) {
        sendJson(res, { ok: false, error: "invalid_auth" });
        return;
      }
      sendJson(
        res,
        socketOpenTarget
          ? { ok: true, url: socketOpenTarget }
          : { ok: false, error: "mock_socket_not_armed" },
      );
      return;
    }

    if (isExternalUploadRequest) {
      const ticket = uploadTickets.get(requestUrl.pathname);
      if (req.headers.authorization) {
        sendJson(res, { ok: false, error: "oauth_header_leaked" }, 418);
        return;
      }
      if (!ticket || req.method !== "POST") {
        sendJson(res, { ok: false, error: "invalid_upload_ticket" }, 404);
        return;
      }
      if (ticket.filename === "redirect-upload.txt") {
        res.writeHead(307, { location: `http://localhost:${new URL(mockBaseUrl).port}/token-steal` });
        res.end();
        return;
      }
      if (ticket.filename === "non-200-success.txt") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (
        req.headers["content-type"] !== "application/octet-stream" ||
        req.headers["content-length"] !== String(bodyBytes.length)
      ) {
        sendJson(res, { ok: false, error: "invalid_raw_upload" }, 400);
        return;
      }
      ticket.uploadedBytes = Buffer.from(bodyBytes);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(`OK - ${bodyBytes.length}`);
      return;
    }
    const token = call.authorization.replace(/^Bearer\s+/, "");
    if (token !== TOKEN && token !== SECOND_TOKEN && token !== ROTATED_TOKEN) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }

    if (isCredentialLeakTarget) {
      // A correct raw transport rejects the cross-origin redirect before this
      // request can be made. Keep a loud response in case a regression sends
      // the Slack bearer credential to the untrusted destination.
      sendJson(res, { ok: false, error: "credential_leaked" }, 418);
      return;
    }

    if (isPrivateFileRequest) {
      if (req.method !== "GET") {
        sendJson(res, { ok: false, error: "method_not_allowed" }, 405);
        return;
      }
      if (fileKind === "unsafe") {
        const port = new URL(mockBaseUrl).port;
        res.writeHead(302, { location: `http://localhost:${port}/token-steal` });
        res.end();
        return;
      }
      if (fileKind === "chunked") {
        // Deliberately omit Content-Length. Node uses chunked transfer
        // encoding, exercising the proxy's absent-header path rather than a
        // misleading Number(null) === 0 conversion.
        res.writeHead(200, { "content-type": "image/png" });
        const midpoint = Math.floor(IMAGE_FILE_BYTES.length / 2);
        res.write(IMAGE_FILE_BYTES.subarray(0, midpoint));
        res.end(IMAGE_FILE_BYTES.subarray(midpoint));
        return;
      }
      if (fileKind === "delayed") {
        const gate = heldDelayedPreview;
        if (gate && !gate.used) {
          gate.used = true;
          res.writeHead(200, { "content-type": "image/png" });
          res.write(DELAYED_FILE_EARLY_BYTES);
          gate.started();
          await Promise.race([gate.released, sleep(5_000)]);
          try {
            res.end(DELAYED_FILE_LATE_BYTES);
          } catch {
            // The identity-safe local relay is expected to close this old
            // upstream after rejecting the late chunk.
          }
          return;
        }
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.concat([DELAYED_FILE_EARLY_BYTES, DELAYED_FILE_LATE_BYTES]));
        return;
      }
      if (fileKind === "image") {
        const entityTag = `"probe-image-v${imageByteRevision}"`;
        if (req.headers["if-none-match"] === entityTag) {
          res.writeHead(304, {
            etag: entityTag,
            "x-probe-upstream-only": "must-not-be-forwarded",
          });
          res.end();
          return;
        }
        const imageBytes = imageByteRevision === 1
          ? IMAGE_FILE_BYTES
          : IMAGE_FILE_BYTES_REVISION_2;
        imagePreviewBytesServed += imageBytes.length;
        sendBytes(
          res,
          imageBytes,
          {
            "content-type": "image/png",
            etag: entityTag,
            // The local preview route must select its own response headers,
            // not copy arbitrary private-file headers from Slack.
            "x-probe-upstream-only": "must-not-be-forwarded",
          },
        );
        return;
      }
      sendBytes(
        res,
        IMAGE_FILE_BYTES,
        {
          "content-type": "image/png",
          // The local preview route must select its own response headers, not
          // copy arbitrary private-file headers from Slack.
          "x-probe-upstream-only": "must-not-be-forwarded",
        },
      );
      return;
    }

    if (req.method === "POST") {
      if (
        ![
          "subscriptions.thread.mark",
          "files.getUploadURLExternal",
          "files.completeUploadExternal",
        ].includes(method) &&
        (!call.bodyJson || typeof call.bodyJson !== "object" || Array.isArray(call.bodyJson))
      ) {
        sendJson(res, { ok: false, error: "invalid_arguments" });
        return;
      }

      if (method === "conversations.mark") {
        if (nextMarkFailure) {
          const failure = nextMarkFailure;
          nextMarkFailure = null;
          sendJson(res, { ok: false, error: failure.error }, failure.status);
          return;
        }
        const channel = call.bodyJson.channel;
        const ts = call.bodyJson.ts;
        const requiredScope = channel === DIRECT_MESSAGE
          ? "im:write"
          : channel === PRIVATE_CHANNEL
            ? "groups:write"
            : "channels:write";
        const scopes = new Set(
          (oauthScopesHeaders.get(token) || "").split(",").map((scope) => scope.trim()),
        );
        if (!scopes.has(requiredScope)) {
          sendJson(res, { ok: false, error: "missing_scope" });
          return;
        }
        if (
          ![CHANNEL, PRIVATE_CHANNEL, DIRECT_MESSAGE].includes(channel) ||
          typeof ts !== "string" ||
          !/^\d{1,13}\.\d{1,9}$/.test(ts)
        ) {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        readCursors.set(`${token}:${channel}`, ts);
        sendJson(res, { ok: true });
        return;
      }

      if (method === "subscriptions.thread.mark") {
        // Undocumented per-thread read cursor. Reachable without the channel
        // write scopes conversations.mark needs, but its legacy wire contract is
        // form-only and requires an explicit read intent.
        const channel = call.bodyForm?.channel;
        const threadTs = call.bodyForm?.thread_ts;
        const ts = call.bodyForm?.ts;
        if (
          !call.contentType.startsWith("application/x-www-form-urlencoded") ||
          ![CHANNEL, PRIVATE_CHANNEL, DIRECT_MESSAGE].includes(channel) ||
          typeof threadTs !== "string" ||
          !/^\d{1,13}\.\d{1,9}$/.test(threadTs) ||
          typeof ts !== "string" ||
          !/^\d{1,13}\.\d{1,9}$/.test(ts) ||
          call.bodyForm?.read !== "true"
        ) {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        readCursors.set(`${token}:${channel}:${threadTs}`, ts);
        sendJson(res, { ok: true });
        return;
      }

      if (method === "files.getUploadURLExternal") {
        const filename = call.bodyForm?.filename;
        const length = Number(call.bodyForm?.length);
        if (
          !call.contentType.startsWith("application/x-www-form-urlencoded") ||
          typeof filename !== "string" ||
          !Number.isSafeInteger(length) ||
          length <= 0
        ) {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        if (!(oauthScopesHeaders.get(token) || "").split(",").some((scope) => scope.trim() === "files:write")) {
          sendJson(res, { ok: false, error: "missing_scope" });
          return;
        }
        if (filename === "missing-scope.txt") {
          sendJson(res, { ok: false, error: "missing_scope" });
          return;
        }
        if (filename === "too-large.txt") {
          sendJson(res, { ok: false, error: "file_upload_size_restricted" });
          return;
        }
        if (filename === "generic-argument-ticket.png") {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        const policyError = new Map([
          ["forbidden-type.exe", "file_type_not_allowed"],
          ["uploads-disabled.txt", "file_uploads_disabled"],
          ["images-only.txt", "file_uploads_except_images_disabled"],
          ["storage-full.txt", "storage_limit_reached"],
          ["posting-denied.txt", "posting_to_channel_denied"],
        ]).get(filename);
        if (policyError) {
          sendJson(res, { ok: false, error: policyError });
          return;
        }
        if (heldUploadTicket?.token === token && !heldUploadTicket.used) {
          heldUploadTicket.used = true;
          heldUploadTicket.started();
          await heldUploadTicket.released;
        }
        nextUploadTicket += 1;
        const fileId = `FUPLOAD${String(nextUploadTicket).padStart(6, "0")}`;
        const uploadPath = `${UPLOAD_PATH_PREFIX}${fileId}`;
        uploadTickets.set(uploadPath, {
          fileId,
          filename,
          length,
          token,
          uploadedBytes: null,
        });
        sendJson(res, {
          ok: true,
          upload_url: filename === "unsafe-upload.txt"
            ? `http://localhost:${new URL(mockBaseUrl).port}${uploadPath}`
            : `${mockBaseUrl}${uploadPath}`,
          file_id: fileId,
        });
        return;
      }

      if (method === "files.completeUploadExternal") {
        let completedFiles = null;
        try {
          completedFiles = JSON.parse(call.bodyForm?.files || "");
        } catch {
          // The production method's canonical form wire shape requires the
          // structured files argument to be JSON inside its own field.
        }
        const completedFile = Array.isArray(completedFiles) ? completedFiles[0] : null;
        const ticket = [...uploadTickets.values()].find((candidate) => candidate.fileId === completedFile?.id);
        if (
          !call.contentType.startsWith("application/x-www-form-urlencoded") ||
          completedFiles?.length !== 1 ||
          !isDeepStrictEqual(Object.keys(completedFile || {}).sort(), ["id", "title"]) ||
          !ticket ||
          ticket.token !== token ||
          call.bodyForm?.channel_id !== CHANNEL ||
          ticket.uploadedBytes?.length !== ticket.length
        ) {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        if (heldUploadCompletion?.token === token && !heldUploadCompletion.used) {
          heldUploadCompletion.used = true;
          heldUploadCompletion.started();
          await heldUploadCompletion.released;
        }
        if (ticket.filename === "ambiguous-complete.txt") {
          // Completion may have reached Slack even though the response did not
          // reach the report viewer. The command id must block any replay.
          res.destroy();
          return;
        }
        const completionPolicyError = new Map([
          ["invalid-channel-complete.txt", "invalid_channel"],
          ["workspace-access-complete.txt", "team_access_not_granted"],
          ["ekm-denied-complete.txt", "ekm_access_denied"],
        ]).get(ticket.filename);
        if (completionPolicyError) {
          sendJson(res, { ok: false, error: completionPolicyError });
          return;
        }
        if (ticket.filename === "thread-argument-error.txt") {
          sendJson(res, {
            ok: false,
            error: "invalid_arguments",
            response_metadata: {
              messages: [
                "[ERROR] expected a thread root [json-pointer:/thread_ts]",
                "private upstream diagnostic that must not reach the browser",
              ],
            },
          });
          return;
        }
        if (ticket.filename === "caption-argument-error.png") {
          sendJson(res, {
            ok: false,
            error: "invalid_arguments",
            response_metadata: {
              messages: [
                "[ERROR] rejected caption [json-pointer:/initial_comment]",
                "private caption diagnostic that must not reach the browser",
              ],
            },
          });
          return;
        }
        if (ticket.filename === "generic-argument-complete.png") {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        sendJson(res, {
          ok: true,
          files: [{
            id: ticket.fileId,
            title: completedFile.title,
          }],
        });
        return;
      }

      if (method === "chat.postMessage") {
        if (call.bodyJson.text === TRANSPORT_FAILURE_POST_TEXT) {
          // A dropped connection after the mock received a mutation is the
          // ambiguity writes must never auto-retry through.
          res.destroy();
          return;
        }
        if (call.bodyJson.text === HTTP_FAILURE_POST_TEXT) {
          sendJson(res, { ok: false, error: "fatal_error" }, 503);
          return;
        }
        if (call.bodyJson.channel !== CHANNEL || typeof call.bodyJson.text !== "string") {
          sendJson(res, { ok: false, error: "channel_not_found" });
          return;
        }
        postedMessageCount += 1;
        const ts = `${Math.floor(Date.now() / 1000) + postedMessageCount}.${String(
          postedMessageCount,
        ).padStart(6, "0")}`;
        const message = {
          type: "message",
          user: "U0123SELF",
          username: "probe-user",
          ts,
          text: call.bodyJson.text,
          ...(typeof call.bodyJson.thread_ts === "string" ? { thread_ts: call.bodyJson.thread_ts } : {}),
        };
        sendJson(res, { ok: true, channel: CHANNEL, ts, message });
        return;
      }

      if (method === "chat.update") {
        if (call.bodyJson.text === TRANSPORT_FAILURE_POST_TEXT) {
          res.destroy();
          return;
        }
        if (call.bodyJson.ts === ROOT_TS) {
          sendJson(res, { ok: false, error: "cant_update_message" });
          return;
        }
        if (call.bodyJson.text === "__edit_window_closed__") {
          sendJson(res, { ok: false, error: "edit_window_closed" });
          return;
        }
        sendJson(res, {
          ok: true,
          channel: call.bodyJson.channel,
          ts: call.bodyJson.ts,
          message: { text: call.bodyJson.text },
        });
        return;
      }

      if (method === "reactions.add" || method === "reactions.remove") {
        if (
          call.bodyJson.channel !== CHANNEL ||
          typeof call.bodyJson.timestamp !== "string" ||
          typeof call.bodyJson.name !== "string"
        ) {
          sendJson(res, { ok: false, error: "invalid_arguments" });
          return;
        }
        sendJson(res, { ok: true });
        return;
      }

      sendJson(res, { ok: false, error: "unknown_method" }, 404);
      return;
    }

    if (req.method !== "GET") {
      sendJson(res, { ok: false, error: "method_not_allowed" }, 405);
      return;
    }

    if (method === "auth.test") {
      if (heldAuth?.token === token && !heldAuth.used) {
        heldAuth.used = true;
        heldAuth.started();
        await heldAuth.released;
      }
      sendJson(
        res,
        {
          ok: true,
          url: token === SECOND_TOKEN ? "https://second-probe.slack.test/" : "https://probe.slack.test/",
          team: token === SECOND_TOKEN ? "Second Probe Workspace" : "Probe Workspace",
          team_id: token === SECOND_TOKEN ? "T0123SECOND" : "T0123PROBE",
          user: token === SECOND_TOKEN ? "Second Probe User" : "Probe User",
          user_id: token === SECOND_TOKEN ? "U0123OTHER" : "U0123SELF",
        },
        200,
        typeof oauthScopesHeaders.get(token) === "string"
          ? {
              // Slack returns the token's full grant list on Web API responses.
              // The second identity represents an install that predates the
              // file preview/upload scope additions.
              "x-oauth-scopes": oauthScopesHeaders.get(token),
            }
          : {},
      );
      return;
    }

    if (method === "files.info") {
      const fileId = requestUrl.searchParams.get("file") || "";
      if (fileId === MISSING_SCOPE_FILE_ID) {
        sendJson(res, { ok: false, error: "missing_scope" });
        return;
      }
      if (fileId === UNSAFE_REDIRECT_FILE_ID) {
        sendJson(res, {
          ok: true,
          file: imageFileInfo(mockBaseUrl, {
            id: UNSAFE_REDIRECT_FILE_ID,
            name: "unsafe.png",
            title: "Unsafe redirect",
            permalink: "https://probe.slack.test/files/U0123ALIC/F0123REDIRECT/unsafe.png",
            thumb_360: `${mockBaseUrl}${UNSAFE_REDIRECT_PATH}`,
            url_private: `${mockBaseUrl}${UNSAFE_ORIGINAL_PATH}`,
          }),
        });
        return;
      }
      if (fileId === CHUNKED_FILE_ID) {
        sendJson(res, {
          ok: true,
          file: imageFileInfo(mockBaseUrl, {
            id: CHUNKED_FILE_ID,
            name: "chunked.png",
            title: "Chunked image",
            permalink: "https://probe.slack.test/files/U0123ALIC/F0123CHUNKED/chunked.png",
            thumb_360: `${mockBaseUrl}${CHUNKED_THUMB_PATH}`,
            url_private: `${mockBaseUrl}${CHUNKED_ORIGINAL_PATH}`,
          }),
        });
        return;
      }
      if (fileId === DELAYED_FILE_ID) {
        sendJson(res, {
          ok: true,
          file: imageFileInfo(mockBaseUrl, {
            id: DELAYED_FILE_ID,
            name: "delayed.png",
            title: "Delayed image",
            size: DELAYED_FILE_EARLY_BYTES.length + DELAYED_FILE_LATE_BYTES.length,
            permalink: "https://probe.slack.test/files/U0123ALIC/F0123DELAYED/delayed.png",
            thumb_360: `${mockBaseUrl}${DELAYED_THUMB_PATH}`,
            url_private: `${mockBaseUrl}${DELAYED_ORIGINAL_PATH}`,
          }),
        });
        return;
      }
      const file = fileId === IMAGE_FILE_ID
        ? imageFileInfo(mockBaseUrl)
        : probeSlackFiles(mockBaseUrl).find((candidate) => candidate.id === fileId);
      sendJson(
        res,
        file ? { ok: true, file } : { ok: false, error: "file_not_found" },
      );
      return;
    }

    if (method === "users.info") {
      const userId = requestUrl.searchParams.get("user") || "";
      if (
        heldUserInfo?.token === token &&
        heldUserInfo?.userId === userId &&
        !heldUserInfo.used
      ) {
        heldUserInfo.used = true;
        heldUserInfo.started();
        await heldUserInfo.released;
      }
      const user = USERS[userId];
      if (!user) {
        sendJson(res, { ok: false, error: "user_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        user: token === SECOND_TOKEN && userId === "U0123ALIC"
          ? {
              ...user,
              profile: { ...user.profile, display_name: "Second Alice" },
            }
          : user,
      });
      return;
    }

    if (method === "users.list") {
      const cursor = requestUrl.searchParams.get("cursor") || "";
      const second = token === SECOND_TOKEN;
      if (!cursor) {
        sendJson(res, {
          ok: true,
          members: [
            {
              id: second ? "U0123OTHER" : "U0123SELF",
              name: second ? "second-probe-user" : "probe-user",
              profile: {
                display_name: second ? "Second Directory User" : "Probe User",
                real_name: second ? "Second Directory User" : "Probe User",
                image_72: "https://probe.slack.test/probe-user.png",
              },
            },
            {
              id: "U0123BOT",
              name: "buildbot",
              is_bot: true,
              profile: {
                display_name: second ? "Second Build Bot" : "Build Bot",
                real_name: "Build Bot",
                image_72: "javascript:alert(1)",
                image_48: "https://probe.slack.test/buildbot.png",
              },
            },
            {
              id: "U0123GONE",
              name: "deactivated",
              deleted: true,
              profile: { display_name: "Deactivated" },
            },
          ],
          response_metadata: { next_cursor: DIRECTORY_CURSOR },
        });
        return;
      }
      if (cursor === DIRECTORY_CURSOR) {
        sendJson(res, {
          ok: true,
          members: [
            {
              id: "U0123ALIC",
              name: "alice",
              profile: {
                display_name: second ? "Second Alice" : "Alice",
                real_name: "Alice Probe",
                image_72: "https://probe.slack.test/alice.png",
              },
            },
          ],
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      sendJson(res, { ok: false, error: "invalid_cursor" });
      return;
    }

    if (method === "usergroups.list") {
      sendJson(res, {
        ok: true,
        usergroups: [
          { id: "S0123TEAM", handle: "platform", name: "Platform" },
          { id: "S0123ADMIN", handle: "admins", name: "Admins" },
          { id: "S0123GONE", handle: "former", name: "Former", date_delete: 1712345000 },
        ],
      });
      return;
    }

    if (method === "emoji.list") {
      sendJson(res, {
        ok: true,
        emoji: secondTokenEmoji(token),
      });
      return;
    }

    if (method === "users.conversations") {
      const cursor = requestUrl.searchParams.get("cursor") || "";
      if (!cursor) {
        sendJson(res, conversationPageOne());
        return;
      }
      if (cursor === CONVERSATION_CURSOR) {
        sendJson(res, conversationPageTwo());
        return;
      }
      sendJson(res, { ok: false, error: "invalid_cursor" });
      return;
    }

    if (method === "conversations.info") {
      const channel = requestUrl.searchParams.get("channel");
      if (channel === DIRECT_MESSAGE) {
        sendJson(res, {
          ok: true,
          channel: {
            id: DIRECT_MESSAGE,
            is_im: true,
            user: "U0123ALIC",
            unread_count_display: 1,
            last_read:
              readCursors.get(`${token}:${DIRECT_MESSAGE}`) || "1712345600.000002",
            latest: {
              ts: directThreadReplyOnly ? DIRECT_THREAD_REPLY_TS : DIRECT_MESSAGE_TS,
              text: directThreadReplyOnly
                ? "One ordinary reply belongs to its thread"
                : "Hello <@U0123ALIC>",
              ...(directThreadReplyOnly ? { thread_ts: DIRECT_THREAD_ROOT_TS } : {}),
            },
          },
        });
        return;
      }
      const known = [CHANNEL, PRIVATE_CHANNEL, OFF_PAGE_CHANNEL].includes(channel);
      sendJson(res, known
        ? {
            ok: true,
            channel: {
              id: channel,
              name: channel === OFF_PAGE_CHANNEL ? "abc-roadmaps" : channel === CHANNEL ? "general" : "private-probe",
              is_private: channel === PRIVATE_CHANNEL,
              last_read:
                readCursors.get(`${token}:${channel}`) || "1712345600.000001",
            },
          }
        : { ok: false, error: "channel_not_found" });
      return;
    }

    if (method === "conversations.history") {
      if (heldHistory?.token === token && !heldHistory.used) {
        heldHistory.used = true;
        heldHistory.started();
        await heldHistory.released;
      }
      const channel = requestUrl.searchParams.get("channel");
      const cursor = requestUrl.searchParams.get("cursor") || "";
      if (channel === DIRECT_MESSAGE && directThreadReplyOnly) {
        sendJson(res, {
          ok: true,
          // Slack may omit an ordinary reply from the top-level timeline. The
          // notification correctness floor must still recover it from
          // conversations.info.latest.thread_ts + conversations.replies.
          messages: [],
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      if (channel !== CHANNEL) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      if (!cursor) {
        // Slack supplies history newest-first. The backend contract presents it
        // oldest-first so a caller can render the timeline without reversing.
        sendJson(res, {
          ok: true,
          messages: [
            HARVEST_ROOT_MESSAGE,
            NEWER_HISTORY_MESSAGE,
            { ...ROOT_MESSAGE, files: probeSlackFiles(mockBaseUrl) },
          ],
          has_more: true,
          response_metadata: { next_cursor: HISTORY_CURSOR },
        });
        return;
      }
      if (cursor === HISTORY_CURSOR) {
        sendJson(res, {
          ok: true,
          messages: [OLDER_HISTORY_MESSAGE],
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      sendJson(res, { ok: false, error: "invalid_cursor" });
      return;
    }

    if (method === "conversations.replies") {
      const channel = requestUrl.searchParams.get("channel");
      const ts = requestUrl.searchParams.get("ts");
      if (
        directThreadReplyOnly &&
        channel === DIRECT_MESSAGE &&
        ts === DIRECT_THREAD_ROOT_TS
      ) {
        const root = {
          type: "message",
          user: "U0123ALIC",
          ts: DIRECT_THREAD_ROOT_TS,
          text: "Direct-message thread root",
          reply_count: 1,
          subscribed: true,
          last_read: DIRECT_THREAD_ROOT_TS,
          latest_reply: DIRECT_THREAD_REPLY_TS,
        };
        const reply = {
          type: "message",
          user: "U0123ALIC",
          ts: DIRECT_THREAD_REPLY_TS,
          thread_ts: DIRECT_THREAD_ROOT_TS,
          text: "One ordinary reply belongs to its thread",
        };
        sendJson(res, {
          ok: true,
          messages: requestUrl.searchParams.get("limit") === "1"
            ? [root]
            : [root, reply],
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      const fairRoot = FAIR_ROOT_MESSAGES_BY_KEY.get(`${channel}:${ts}`);
      if (fairRoot) {
        sendJson(res, { ok: true, messages: [fairRoot] });
        return;
      }
      if (channel === TRACKED_CHANNEL) {
        if (ts === TRACKED_INACCESSIBLE_ROOT_TS) {
          sendJson(res, { ok: false, error: "channel_not_found" });
          return;
        }
        if (ts === TRACKED_ROOT_TS) {
          sendJson(res, { ok: true, messages: [TRACKED_ROOT_MESSAGE] });
          return;
        }
        if (ts === TRACKED_UNFOLLOWED_ROOT_TS) {
          sendJson(res, { ok: true, messages: [TRACKED_UNFOLLOWED_ROOT_MESSAGE] });
          return;
        }
        sendJson(res, { ok: false, error: "thread_not_found" });
        return;
      }
      if (channel === CHANNEL && ts === DIRECT_ONLY_ROOT_TS) {
        sendJson(res, {
          ok: true,
          messages: [DIRECT_ONLY_ROOT_MESSAGE, DIRECT_ONLY_REPLY_MESSAGE],
        });
        return;
      }
      if (channel !== CHANNEL || ts !== ROOT_TS) {
        sendJson(res, { ok: false, error: "thread_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        // Slack's thread response includes its root. The API contract separates
        // it into `root` and `replies`, retaining `messages` as a convenience.
        messages: [
          { ...ROOT_MESSAGE, files: probeSlackFiles(mockBaseUrl) },
          THREAD_REPLY_ONE,
          THREAD_REPLY_TWO,
        ],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock Slack did not bind a TCP port");
  mockBaseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl: mockBaseUrl,
    calls,
    count(method) {
      return calls.filter((call) => call.method === method).length;
    },
    last(method) {
      return [...calls].reverse().find((call) => call.method === method) || null;
    },
    setOauthScopesHeader(token, value) {
      oauthScopesHeaders.set(token, value);
    },
    failNextMark(status = 503, error = "internal_error") {
      nextMarkFailure = { status, error };
    },
    setImageByteRevision(value) {
      imageByteRevision = Number.isInteger(value) && value > 0 ? value : 1;
    },
    setDirectThreadReplyOnly(value) {
      directThreadReplyOnly = value === true;
    },
    setSocketOpenTarget(value) {
      socketOpenTarget = typeof value === "string" && value ? value : null;
    },
    imagePreviewBytesServed() {
      return imagePreviewBytesServed;
    },
    resetOauthScopesHeaders() {
      oauthScopesHeaders = new Map([
        [TOKEN, TOKEN_OAUTH_SCOPES],
        [SECOND_TOKEN, SECOND_TOKEN_OAUTH_SCOPES],
        [ROTATED_TOKEN, TOKEN_OAUTH_SCOPES],
      ]);
    },
    holdNextAuth(token) {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldAuth = { token, used: false, started, released };
      return { started: startedPromise, release };
    },
    holdNextHistory(token) {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldHistory = { token, used: false, started, released };
      return { started: startedPromise, release };
    },
    holdNextUserInfo(token, userId) {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldUserInfo = { token, userId, used: false, started, released };
      return { started: startedPromise, release };
    },
    holdNextUploadTicket(token) {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldUploadTicket = { token, used: false, started, released };
      return { started: startedPromise, release };
    },
    holdNextUploadCompletion(token) {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldUploadCompletion = { token, used: false, started, released };
      return { started: startedPromise, release };
    },
    holdNextDelayedPreview() {
      let started;
      let release;
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      heldDelayedPreview = { used: false, started, released };
      return { started: startedPromise, release };
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function request(port, route, { method = "GET", body = undefined } = {}) {
  const response = await fetch(`${base(port)}${route}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // A non-JSON body is useful diagnostics for a missing route, but never a
    // valid result for this JSON API.
  }
  return {
    status: response.status,
    json,
    text,
    headers: Object.fromEntries(response.headers),
  };
}

const get = (port, route) => request(port, route);
const post = (port, route, body) => request(port, route, { method: "POST", body });
const remove = (port, route, body) =>
  request(port, route, { method: "DELETE", body });

async function multipartFilePost(
  port,
  route,
  {
    bytes = UPLOAD_FILE_BYTES,
    filename = "probe-upload.png",
    text,
    threadTs,
    commandId,
    includeFile = true,
    extraEntries = [],
    headers = {},
  } = {},
) {
  const form = new FormData();
  if (includeFile) form.append("file", new Blob([bytes]), filename);
  if (text !== undefined) form.append("text", text);
  if (threadTs !== undefined) form.append("threadTs", threadTs);
  if (commandId !== undefined) form.append("commandId", commandId);
  for (const [name, value] of extraEntries) form.append(name, value);
  const response = await fetch(`${base(port)}${route}`, {
    method: "POST",
    headers: sameOriginUploadHeaders(port, headers),
    body: form,
  });
  const responseText = await response.text();
  let json = null;
  try {
    json = JSON.parse(responseText);
  } catch {
    // diagnostics only
  }
  return {
    status: response.status,
    json,
    text: responseText,
    headers: Object.fromEntries(response.headers),
  };
}

async function rawGet(port, route, headers = {}) {
  const response = await fetch(`${base(port)}${route}`, { headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Binary success bodies are expected; JSON is only for public errors.
  }
  return {
    status: response.status,
    bytes,
    json,
    text,
    headers: Object.fromEntries(response.headers),
  };
}

function streamingGet(port, route) {
  let resolveFirstData;
  const firstData = new Promise((resolve) => {
    resolveFirstData = resolve;
  });
  let requestHandle = null;
  const done = new Promise((resolve) => {
    let settled = false;
    let response = null;
    const chunks = [];
    const finish = (event, error = null) => {
      if (settled) return;
      settled = true;
      resolve({
        status: response?.statusCode || 0,
        headers: response?.headers || {},
        bytes: Buffer.concat(chunks),
        event,
        error: error?.message || null,
      });
    };
    requestHandle = http.get(`${base(port)}${route}`, (incoming) => {
      response = incoming;
      incoming.on("data", (chunk) => {
        const bytes = Buffer.from(chunk);
        chunks.push(bytes);
        resolveFirstData(bytes);
      });
      incoming.once("end", () => finish("end"));
      incoming.once("aborted", () => finish("aborted"));
      incoming.once("error", (error) => finish("response-error", error));
      incoming.once("close", () => finish("close"));
    });
    requestHandle.once("error", (error) => finish("request-error", error));
  });
  return {
    firstData,
    done,
    abort() {
      requestHandle?.destroy();
    },
  };
}

async function rawPost(port, route, body, headers = {}) {
  const response = await fetch(`${base(port)}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // diagnostics only
  }
  return { status: response.status, json, text, headers: Object.fromEntries(response.headers) };
}

function declaredMultipartPost(port, route, contentLength) {
  return new Promise((resolve, reject) => {
    const requestHandle = http.request({
      host: "127.0.0.1",
      port,
      path: route,
      method: "POST",
      headers: {
        ...sameOriginUploadHeaders(port),
        "content-type": "multipart/form-data; boundary=probe-declared-length",
        "content-length": String(contentLength),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // diagnostics only
        }
        resolve({
          status: response.statusCode || 0,
          json,
          text,
          headers: response.headers,
        });
      });
    });
    requestHandle.setTimeout(3_000, () => {
      requestHandle.destroy(new Error("declared multipart request timed out"));
    });
    requestHandle.once("error", reject);
    // Deliberately send no bytes. A server that starts multipart parsing before
    // rejecting Content-Length will hang waiting for the declared body.
    requestHandle.end();
  });
}

function overflowingChunkedMultipartPost(port, route) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const chunks = [];
    let settled = false;
    let response = null;
    let requestHandle = null;
    const finish = (event, error = null) => {
      if (settled) return;
      settled = true;
      requestHandle?.destroy();
      const text = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // A prompt connection reset is an expected hard-cap result.
      }
      resolve({
        status: response?.statusCode || 0,
        json,
        text,
        headers: response?.headers || {},
        event,
        error: error?.message || null,
        elapsedMs: Date.now() - startedAt,
      });
    };
    requestHandle = http.request({
      host: "127.0.0.1",
      port,
      path: route,
      method: "POST",
      headers: {
        ...sameOriginUploadHeaders(port),
        "content-type": "multipart/form-data; boundary=probe-chunked-overflow",
      },
    });
    requestHandle.once("response", (incoming) => {
      response = incoming;
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.once("end", () => finish("response-end"));
      incoming.once("aborted", () => finish("response-aborted"));
      incoming.once("error", (error) => finish("response-error", error));
      incoming.once("close", () => finish("response-close"));
    });
    requestHandle.once("error", (error) => finish("request-error", error));
    requestHandle.setTimeout(5_000, () => finish("timeout"));
    requestHandle.flushHeaders();
    requestHandle.write(Buffer.alloc(UPLOAD_MAX_REQUEST_BYTES + 1));
    // Keep the chunked request open. The route must terminate it as soon as the
    // cap is crossed instead of waiting for an attacker-controlled end event.
  });
}

function hasNoToken(response) {
  const serialized = JSON.stringify({ text: response.text, headers: response.headers });
  return ![TOKEN, SECOND_TOKEN, ROTATED_TOKEN].some((token) => serialized.includes(token));
}

// The HTTP kit's envelope (4.5b): {ok: false, code, error} plus the route's
// own extras (configured/disabled, retryAfterMs).
function hasError(response, status) {
  return (
    response.status === status &&
    response.json?.ok === false &&
    typeof response.json?.error === "string" &&
    typeof response.json?.code === "string"
  );
}

function isCursor(value) {
  return typeof value === "string" && value.length > 0;
}

function isNormalizedMessage(message, channelId) {
  return (
    message &&
    message.id === `${channelId}:${message.ts}` &&
    message.channelId === channelId &&
    typeof message.ts === "string" &&
    typeof message.text === "string" &&
    typeof message.displayText === "string" &&
    Array.isArray(message.displayLinks) &&
    message.displayLinks.every(
      (link) =>
        Number.isInteger(link?.start) &&
        Number.isInteger(link?.end) &&
        link.start >= 0 &&
        link.end > link.start &&
        link.end <= message.displayText.length &&
        typeof link.url === "string" &&
        /^(?:https?|mailto):/.test(link.url),
    ) &&
    Array.isArray(message.displayMentions) &&
    message.displayMentions.every(
      (mention) =>
        Number.isInteger(mention?.start) &&
        Number.isInteger(mention?.end) &&
        mention.start >= 0 &&
        mention.end > mention.start &&
        mention.end <= message.displayText.length &&
        (
          (mention.kind === "user" && /^[UW][A-Z0-9]{1,63}$/.test(mention.id)) ||
          (mention.kind === "usergroup" && /^S[A-Z0-9]{1,63}$/.test(mention.id)) ||
          (mention.kind === "broadcast" &&
            ["channel", "here", "everyone"].includes(mention.id))
        ),
    ) &&
    typeof message.threadSubscribed === "boolean" &&
    message.author &&
    typeof message.author.id === "string" &&
    Array.isArray(message.reactions) &&
    message.reactions.every(
      (reaction) =>
        typeof reaction?.name === "string" &&
        Number.isFinite(reaction?.count) &&
        typeof reaction?.mine === "boolean" &&
        Array.isArray(reaction?.userIds) &&
        reaction.userIds.every((id) => typeof id === "string" && /^[UW][A-Z0-9]{1,63}$/.test(id)),
    )
  );
}

function messagesAreChronological(messages) {
  let previous = -Infinity;
  for (const message of messages || []) {
    const current = Number(message?.ts);
    if (!Number.isFinite(current) || current < previous) return false;
    previous = current;
  }
  return true;
}

function isExactSlackWrite(call, method, body) {
  const expectForm = [
    "subscriptions.thread.mark",
    "files.getUploadURLExternal",
    "files.completeUploadExternal",
  ].includes(method);
  const expectedBody = expectForm
    ? Object.fromEntries(
        Object.entries(body || {})
          .filter(([, value]) => value != null)
          .map(([key, value]) => [
            key,
            ["string", "number", "boolean"].includes(typeof value)
              ? String(value)
              : JSON.stringify(value),
          ]),
      )
    : body;
  return (
    call?.method === method &&
    call?.requestMethod === "POST" &&
    String(call?.contentType || "").includes(
      expectForm ? "application/x-www-form-urlencoded" : "application/json",
    ) &&
    isDeepStrictEqual(expectForm ? call?.bodyForm : call?.bodyJson, expectedBody)
  );
}

const mock = await bootMockSlack();
const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    // The existing notification connector performs broad unread reconstruction.
    // This probe is only about the message backend and needs deterministic call
    // counts for its bounded cache assertion.
    REPORT_VIEWER_NOTIF: "0",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
    REPORT_VIEWER_TASKS: "1",
  },
});
const slackStatePath = path.join(harness.stateDir, "slack-notifications.json");

async function readPersistedSlackState() {
  await sleep(650);
  return JSON.parse(fs.readFileSync(slackStatePath, "utf8"));
}

// The slack.* keys secrets.json holds (a Connect stores its tokens there):
// a refused Connect must leave none.
function storedSlackKeys() {
  try {
    const secrets = JSON.parse(fs.readFileSync(harness.secretsFile, "utf8")).secrets || {};
    return Object.keys(secrets).filter((key) => key.startsWith("slack."));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

try {
  // The initial harness boot intentionally blanks SLACK_API_TOKEN. Status must
  // remain useful in that state and must not try to authenticate against Slack.
  const beforeUnconfiguredStatus = mock.calls.length;
  const unconfigured = await get(harness.port, "/api/slack/messages/status");

  if (unconfigured.status === 404) {
    check(
      "Slack message routes are wired",
      false,
      "status returned 404 (expected while the backend slice is not yet installed)",
    );
  } else {
    check("status: unconfigured is 200", unconfigured.status === 200, `status ${unconfigured.status}`);
    check("status: unconfigured is explicit", unconfigured.json?.configured === false, JSON.stringify(unconfigured.json));
    check(
      "status: unconfigured advertises the fixed upload limit but no upload capability",
      unconfigured.json?.capabilities?.fileUploads === false &&
        unconfigured.json?.limits?.fileUploadMaxBytes === 25 * 1024 * 1024,
      JSON.stringify(unconfigured.json),
    );
    check(
      "status: unconfigured explicitly disables every Slack read-sync type",
      isDeepStrictEqual(unconfigured.json?.capabilities?.readSync, {
        known: true,
        channel: false,
        privateChannel: false,
        im: false,
        mpim: false,
      }),
      JSON.stringify(unconfigured.json?.capabilities?.readSync),
    );
    check("status: unconfigured does not call Slack", mock.calls.length === beforeUnconfiguredStatus);
    check("status: unconfigured never leaks the token", hasNoToken(unconfigured));
    const unconfiguredDirectory = await get(harness.port, "/api/slack/messages/directory");
    check(
      "directory: unconfigured is a public 401 without calling Slack",
      hasError(unconfiguredDirectory, 401) && mock.calls.length === beforeUnconfiguredStatus,
      JSON.stringify(unconfiguredDirectory.json),
    );
    check("directory: unconfigured never leaks the token", hasNoToken(unconfiguredDirectory));
    const unconfiguredChannelDirectory = await get(
      harness.port,
      "/api/slack/notifications/channel-directory",
    );
    check(
      "channel directory: unconfigured is a public 401 without calling Slack",
      hasError(unconfiguredChannelDirectory, 401) &&
        unconfiguredChannelDirectory.json?.code === "not_configured" &&
        mock.calls.length === beforeUnconfiguredStatus,
      JSON.stringify(unconfiguredChannelDirectory.json),
    );
    const unconfiguredUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "unconfigured.txt", commandId: "unconfigured-file" },
    );
    check(
      "file upload: unconfigured is a public 401 without calling Slack",
      hasError(unconfiguredUpload, 401) && mock.calls.length === beforeUnconfiguredStatus,
      JSON.stringify(unconfiguredUpload.json),
    );

    // Isolation is the mode (2.11): a probe instance reaches only loopback
    // fakes. A leaked ad-hoc browser repro once stole one Socket Mode DM-thread
    // event from :3777, so even explicitly supplied credentials stay suppressed
    // (upstream-refused) when the endpoints are not loopback mocks, and Connect
    // answers 403.
    const isolatedCanaryBase = mock.baseUrl.replace("127.0.0.1", "0.0.0.0");
    const isolatedCanaryCallsBefore = mock.calls.length;
    await harness.restart({
      // 0.0.0.0 reaches this local canary on macOS but is deliberately outside
      // the guard's exact loopback allowlist. If the guard ever regresses, the
      // mock call count below catches the outbound attempt.
      REPORT_VIEWER_SLACK_API_BASE: isolatedCanaryBase,
      SLACK_CONNECTIONS_OPEN_URL: `${isolatedCanaryBase}/api/apps.connections.open`,
      SLACK_API_TOKEN: TOKEN,
      SLACK_APP_TOKEN: SOCKET_APP_TOKEN,
    });
    const isolatedStatus = await get(harness.port, "/api/slack/messages/status");
    check(
      "isolation: a probe instance's credentials with non-loopback endpoints are suppressed (upstream-refused, one warning)",
      isolatedStatus.status === 200 &&
        isolatedStatus.json?.configured === false &&
        isolatedStatus.json?.realtime === false &&
        harness.logs().includes("Slack Web API and Socket Mode disabled for isolated state " +
          "(this instance is probe: SCRIPTORIUM_MODE=probe). A probe instance only reaches loopback fakes."),
      JSON.stringify({ status: isolatedStatus.json, logs: harness.logs().slice(-500) }),
    );
    check(
      "isolation: suppressed credentials never reach the non-allowlisted canary",
      mock.calls.length === isolatedCanaryCallsBefore,
      `calls ${isolatedCanaryCallsBefore} -> ${mock.calls.length}`,
    );
    const isolatedConnect = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { key: TOKEN, appToken: "xapp-probe-must-not-persist" },
    );
    check(
      "isolation: Connect to a non-loopback upstream is refused (403 upstream-refused, \"disabled for isolated state\")",
      hasError(isolatedConnect, 403) && isolatedConnect.json.code === "upstream-refused" &&
        isolatedConnect.json?.error === "Slack Connect is disabled for isolated state " +
          "(this instance is probe: SCRIPTORIUM_MODE=probe). A probe instance only reaches loopback fakes." &&
        storedSlackKeys().length === 0,
      JSON.stringify({ response: isolatedConnect.json, stored: storedSlackKeys() }),
    );

    // A dev instance (a worktree's dev.sh) with its own stored credential: the
    // loopback fake works, a non-loopback base is refused the same way. Its own
    // server, since bootProbeServer pins probe mode.
    {
      const devDir = tmpDir("slack-dev", { reap: true });
      fs.mkdirSync(path.join(devDir, "home"));
      const emptyEnvFile = path.join(devDir, "empty.env");
      fs.writeFileSync(emptyEnvFile, "");
      const devBoot = async (name, apiBase) => {
        const stateDir = path.join(devDir, name);
        const port = await freePort();
        const child = spawnProbeServer({
          dir: devDir,
          secrets: { "slack.userToken": TOKEN },
          env: {
            HOME: path.join(devDir, "home"), PATH: process.env.PATH || "", TMPDIR: process.env.TMPDIR || "/tmp",
            PORT: String(port), SCRIPTORIUM_STATE_DIR: stateDir, SCRIPTORIUM_WORKTREES_ROOT: path.join(stateDir, "worktrees"),
            SCRIPTORIUM_ENV_FILES: emptyEnvFile, SCRIPTORIUM_MODE: "dev", SCRIPTORIUM_LEAK_SWEEP: "0",
            REPORT_VIEWER_SLACK_API_BASE: apiBase, REPORT_VIEWER_NOTIF: "0", REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
          },
        });
        const logs = [];
        child.stdout.on("data", (data) => logs.push(String(data)));
        child.stderr.on("data", (data) => logs.push(String(data)));
        try {
          await waitForProbeServer(child, { timeoutMs: 30000 });
          const response = await fetch(`${base(port)}/api/slack/messages/status`, { headers: stateTokenHeaders(stateDir) });
          return { status: response.status, json: await response.json().catch(() => null), logs: logs.join("") };
        } finally {
          const exited = new Promise((resolve) => child.once("exit", resolve));
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          await Promise.race([exited, sleep(8000)]);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          spawnSync("pkill", ["-f", stateDir], { stdio: "ignore" });
        }
      };
      const devAuthBefore = mock.count("auth.test");
      const devLoopback = await devBoot("dev-loopback", mock.baseUrl);
      check(
        "isolation: a dev instance with a stored credential and the loopback fake works (configured, auth.test reached the fake)",
        devLoopback.status === 200 && devLoopback.json?.configured === true && mock.count("auth.test") > devAuthBefore &&
          !devLoopback.logs.includes("disabled for isolated state"),
        JSON.stringify({ status: devLoopback.json, authCalls: mock.count("auth.test") - devAuthBefore }),
      );
      const devCanaryBefore = mock.calls.length;
      const devRefused = await devBoot("dev-refused", isolatedCanaryBase);
      check(
        "isolation: a dev instance with a non-loopback base is refused (unconfigured, warned with the opt-in, the canary untouched)",
        devRefused.status === 200 && devRefused.json?.configured === false && mock.calls.length === devCanaryBefore &&
          devRefused.logs.includes("Slack Web API disabled for isolated state (this instance is dev: SCRIPTORIUM_MODE=dev). ") &&
          devRefused.logs.includes("SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1"),
        JSON.stringify({ status: devRefused.json, calls: mock.calls.length - devCanaryBefore }),
      );
    }

    // A loopback connections.open mock is safe only if the WebSocket endpoint
    // it returns is loopback too. Otherwise a proxy could bounce an isolated
    // server back onto Slack's real Socket Mode service after the boot wall.
    mock.setSocketOpenTarget("wss://wss-primary.slack.com/link/?ticket=probe");
    const unsafeSocketOpenCallsBefore = mock.count("apps.connections.open");
    await harness.restart({
      REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
      SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
      SLACK_API_TOKEN: TOKEN,
      SLACK_APP_TOKEN: SOCKET_APP_TOKEN,
    });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (mock.count("apps.connections.open") > unsafeSocketOpenCallsBefore) break;
      await sleep(20);
    }
    const unsafeSocketStatus = await get(harness.port, "/api/slack/messages/status");
    check(
      "isolation: a loopback open proxy cannot redirect Socket Mode off-machine",
      mock.count("apps.connections.open") === unsafeSocketOpenCallsBefore + 1 &&
        unsafeSocketStatus.status === 200 &&
        unsafeSocketStatus.json?.configured === true &&
        unsafeSocketStatus.json?.realtime === false &&
        unsafeSocketStatus.json?.socketMode === false &&
        harness.logs().includes("refused a non-loopback Slack Socket Mode target"),
      JSON.stringify({
        opens: `${unsafeSocketOpenCallsBefore}->${mock.count("apps.connections.open")}`,
        status: unsafeSocketStatus.json,
        logs: harness.logs().slice(-500),
      }),
    );
    const unsafeSocketConnect = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { appToken: SOCKET_APP_TOKEN },
    );
    check(
      "isolation: Connect also rejects a non-loopback WebSocket target (400 non_loopback_socket)",
      hasError(unsafeSocketConnect, 400) && unsafeSocketConnect.json.code === "non_loopback_socket" &&
        /non-loopback WebSocket target/i.test(unsafeSocketConnect.json?.error || "") &&
        storedSlackKeys().length === 0,
      JSON.stringify({
        response: unsafeSocketConnect.json,
        stored: storedSlackKeys(),
      }),
    );
    mock.setSocketOpenTarget(null);

    // bootProbeServer's initial start holds no credential. restart() seeds
    // this probe-only token into secrets.json: the Connects below switch it,
    // and a Connect over a token in the launched env would answer 409 (the env
    // would hide the stored one).
    fs.writeFileSync(
      slackStatePath,
      `${JSON.stringify({
        version: 4,
        dismissed: {},
        mentionsOnly: {},
        threads: {
          [`${TRACKED_CHANNEL}:${TRACKED_ROOT_TS}`]: {
            channel: TRACKED_CHANNEL,
            threadTs: TRACKED_ROOT_TS,
            lastActivityTs: Number(TRACKED_ROOT_MESSAGE.latest_reply),
          },
          [`${TRACKED_CHANNEL}:${TRACKED_UNFOLLOWED_ROOT_TS}`]: {
            channel: TRACKED_CHANNEL,
            threadTs: TRACKED_UNFOLLOWED_ROOT_TS,
            lastActivityTs: Number(TRACKED_UNFOLLOWED_ROOT_MESSAGE.latest_reply),
          },
          [`${TRACKED_CHANNEL}:${TRACKED_STALE_ROOT_TS}`]: {
            channel: TRACKED_CHANNEL,
            threadTs: TRACKED_STALE_ROOT_TS,
            lastActivityTs: Number(TRACKED_STALE_ROOT_TS),
          },
          [`${TRACKED_CHANNEL}:${TRACKED_INACCESSIBLE_ROOT_TS}`]: {
            channel: TRACKED_CHANNEL,
            threadTs: TRACKED_INACCESSIBLE_ROOT_TS,
            lastActivityTs: Number(TRACKED_INACCESSIBLE_ROOT_TS),
          },
        },
        activity: {
          identityKey: "T0123PROBE:U0123SELF",
          conversations: {
            [PRIVATE_CHANNEL]: "1712345750.000500",
          },
        },
      }, null, 2)}\n`,
    );
    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });

    // The status/auth cache is cold immediately after restart. Local request
    // validation must still reject malformed writes before it makes auth.test
    // (or any other Slack call).
    const coldInvalidCalls = mock.calls.length;
    const coldInvalidPost = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: "locally invalid because it lacks a command id" },
    );
    check("post: cold-cache invalid input is a public 400", hasError(coldInvalidPost, 400), JSON.stringify(coldInvalidPost.json));
    check("post: cold-cache invalid input makes no Slack call", mock.calls.length === coldInvalidCalls);

    // Hold the first cold auth.test while a second status request completes.
    // Both requests started without a cache entry, so they must share the
    // token-scoped media partition even though each builds its own envelope.
    const coldAuthCallsBefore = mock.count("auth.test");
    const heldColdStatus = mock.holdNextAuth(TOKEN);
    const firstColdStatusPromise = get(harness.port, "/api/slack/messages/status");
    await heldColdStatus.started;
    const secondColdStatus = await get(harness.port, "/api/slack/messages/status");
    heldColdStatus.release();
    const status = await firstColdStatusPromise;
    check(
      "status: concurrent cold reads receive the same media key",
      status.status === 200 &&
        secondColdStatus.status === 200 &&
        typeof status.json?.mediaKey === "string" &&
        status.json.mediaKey === secondColdStatus.json?.mediaKey &&
        mock.count("auth.test") === coldAuthCallsBefore + 2,
      JSON.stringify({
        first: status.json?.mediaKey,
        second: secondColdStatus.json?.mediaKey,
        authCalls: mock.count("auth.test") - coldAuthCallsBefore,
      }),
    );
    check("status: configured is 200", status.status === 200, `status ${status.status}`);
    check("status: configured=true", status.json?.configured === true, JSON.stringify(status.json));
    check(
      "status: normalizes viewer + workspace",
      status.json?.viewer?.id === "U0123SELF" &&
        status.json?.viewer?.name === "Probe User" &&
        status.json?.workspace?.id === "T0123PROBE" &&
        status.json?.workspace?.name === "Probe Workspace",
      JSON.stringify(status.json),
    );
    check(
      "status: exposes read capability without credentials",
      typeof status.json?.capabilities?.history === "boolean" &&
        Object.hasOwn(status.json || {}, "realtime"),
      JSON.stringify(status.json),
    );
    check(
      "status: exposes exact per-conversation read-sync capability without raw grants",
      isDeepStrictEqual(status.json?.capabilities?.readSync, {
        known: true,
        channel: true,
        privateChannel: true,
        im: true,
        mpim: true,
      }),
      JSON.stringify(status.json?.capabilities?.readSync),
    );
    check(
      "status: exposes file capability with an opaque credential-scoped media key",
      status.json?.capabilities?.files === true &&
        typeof status.json?.mediaKey === "string" &&
        /^[A-Za-z0-9_-]{43}$/.test(status.json.mediaKey) &&
        !status.json.mediaKey.includes(TOKEN),
      JSON.stringify({
        files: status.json?.capabilities?.files,
        mediaKeyType: typeof status.json?.mediaKey,
      }),
    );
    const mediaSaltStat = fs.lstatSync(
      path.join(harness.stateDir, "slack-message-media-salt"),
    );
    check(
      "status: media partition salt is a private fixed-size regular state file",
      mediaSaltStat.isFile() &&
        mediaSaltStat.size === 32 &&
        (mediaSaltStat.mode & 0o077) === 0,
      JSON.stringify({
        isFile: mediaSaltStat.isFile(),
        size: mediaSaltStat.size,
        mode: (mediaSaltStat.mode & 0o777).toString(8),
      }),
    );
    check(
      "status: files:write independently advertises one bounded file upload",
      status.json?.capabilities?.fileUploads === true &&
        status.json?.limits?.fileUploadMaxBytes === 25 * 1024 * 1024,
      JSON.stringify({
        fileUploads: status.json?.capabilities?.fileUploads,
        limit: status.json?.limits?.fileUploadMaxBytes,
      }),
    );
    check(
      "status: granted file capability exposes neither scope header nor grant list",
      !JSON.stringify(status.json).includes("x-oauth-scopes") &&
        !JSON.stringify(status.json).includes("files:read") &&
        !JSON.stringify(status.json).includes("files:write"),
      JSON.stringify(status.json),
    );
    check("status: no token leakage", hasNoToken(status));

    const recentThreadCallsBefore = mock.count("conversations.replies");
    const recentThreads = await get(harness.port, "/api/slack/messages/threads?limit=30&fresh=1");
    const recentRoots = recentThreads.json?.threads || [];
    check("recent threads: bounded tracked-root feed is 200", recentThreads.status === 200);
    check(
      "recent threads: returns persisted metadata immediately without hydrating roots",
      recentRoots.length === 4 &&
        recentRoots[0]?.threadTs === TRACKED_ROOT_TS &&
        recentRoots[0]?.metadataOnly === true &&
        recentRoots[0]?.root?.metadataOnly === true &&
        recentRoots[0]?.root?.threadSubscribed === false &&
        recentRoots[1]?.threadTs === TRACKED_UNFOLLOWED_ROOT_TS &&
        recentRoots[1]?.root?.threadSubscribed === false &&
        recentRoots.some((item) => item.threadTs === TRACKED_STALE_ROOT_TS) &&
        recentRoots.some((item) => item.threadTs === TRACKED_INACCESSIBLE_ROOT_TS) &&
        mock.count("conversations.replies") === recentThreadCallsBefore,
      JSON.stringify(recentRoots),
    );
    const deletedTrackedThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${TRACKED_CHANNEL}/threads/${TRACKED_STALE_ROOT_TS}`,
    );
    const recentThreadsAfterDeletedOpen = await get(
      harness.port,
      "/api/slack/messages/threads?limit=30&fresh=1",
    );
    check(
      "recent threads: authoritative terminal absence retires an unfollowed metadata row",
      hasError(deletedTrackedThread, 404) &&
        !recentThreadsAfterDeletedOpen.json?.threads?.some(
          (item) => item.threadTs === TRACKED_STALE_ROOT_TS,
        ) &&
        mock.count("conversations.replies") === recentThreadCallsBefore + 1,
      JSON.stringify({
        open: deletedTrackedThread.json,
        after: recentThreadsAfterDeletedOpen.json?.threads,
        replies: `${recentThreadCallsBefore}->${mock.count("conversations.replies")}`,
      }),
    );
    const repliesBeforeInaccessibleOpen = mock.count("conversations.replies");
    const inaccessibleTrackedThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${TRACKED_CHANNEL}/threads/${TRACKED_INACCESSIBLE_ROOT_TS}`,
    );
    const recentThreadsAfterInaccessibleOpen = await get(
      harness.port,
      "/api/slack/messages/threads?limit=30&fresh=1",
    );
    check(
      "recent threads: channel_not_found also retires an unfollowed metadata row",
      hasError(inaccessibleTrackedThread, 404) &&
        !recentThreadsAfterInaccessibleOpen.json?.threads?.some(
          (item) => item.threadTs === TRACKED_INACCESSIBLE_ROOT_TS,
        ) &&
        mock.count("conversations.replies") === repliesBeforeInaccessibleOpen + 1,
      JSON.stringify({
        open: inaccessibleTrackedThread.json,
        after: recentThreadsAfterInaccessibleOpen.json?.threads,
        replies: `${repliesBeforeInaccessibleOpen}->${mock.count("conversations.replies")}`,
      }),
    );
    const migratedThreadState = await readPersistedSlackState();
    const migratedFollowed =
      migratedThreadState.threads?.[`${TRACKED_CHANNEL}:${TRACKED_ROOT_TS}`];
    const migratedUnfollowed =
      migratedThreadState.threads?.[`${TRACKED_CHANNEL}:${TRACKED_UNFOLLOWED_ROOT_TS}`];
    check(
      "recent threads: v4 registry migrates without an eager Slack hydration write",
      migratedThreadState.version === 6 &&
        migratedThreadState.activity?.identityKey === "T0123PROBE:U0123SELF" &&
        migratedFollowed?.lastActivityTs === TRACKED_ROOT_MESSAGE.latest_reply &&
        migratedFollowed?.participantHint == null &&
        migratedFollowed?.subscribedHint == null &&
        migratedUnfollowed?.subscribedHint == null,
      JSON.stringify({
        version: migratedThreadState.version,
        identity: migratedThreadState.activity?.identityKey,
        followed: migratedFollowed,
        unfollowed: migratedUnfollowed,
      }),
    );
    check("recent threads: no token leakage", hasNoToken(recentThreads));

    const firstConversations = await get(harness.port, "/api/slack/messages/conversations");
    check("conversations: 200", firstConversations.status === 200, `status ${firstConversations.status}`);
    check(
      "conversations: paged normalized envelope",
      Array.isArray(firstConversations.json?.conversations) && isCursor(firstConversations.json?.nextCursor),
      JSON.stringify(firstConversations.json),
    );
    const publicConversation = firstConversations.json?.conversations?.find((item) => item.id === CHANNEL);
    check(
      "conversations: normalizes a public channel",
      publicConversation?.type === "channel" &&
        publicConversation?.title === "#general" &&
        publicConversation?.isPrivate === false &&
        publicConversation?.isIm === false,
      JSON.stringify(publicConversation),
    );
    const directConversation = firstConversations.json?.conversations?.find((item) => item.id === DIRECT_MESSAGE);
    check(
      "conversations: resolves a direct-message peer through users.info",
      directConversation?.title === "@Alice" && mock.count("users.info") >= 1,
      JSON.stringify(directConversation),
    );
    check("conversations: no token leakage", hasNoToken(firstConversations));

    const listsBeforeExact = mock.count("users.conversations");
    const exactConversation = await get(harness.port, `/api/slack/messages/conversations/${OFF_PAGE_CHANNEL}`);
    check("conversation: exact lookup resolves a channel absent from the loaded page",
      exactConversation.status === 200 && exactConversation.json?.conversation?.id === OFF_PAGE_CHANNEL &&
        exactConversation.json?.conversation?.title === "#abc-roadmaps" &&
        mock.count("users.conversations") === listsBeforeExact,
      JSON.stringify(exactConversation.json));
    check("conversation: no token leakage", hasNoToken(exactConversation));
    const infoBeforeInvalid = mock.count("conversations.info");
    const invalidConversation = await get(harness.port, "/api/slack/messages/conversations/invalid-id");
    check("conversation: invalid ID is rejected before Slack",
      hasError(invalidConversation, 400) && mock.count("conversations.info") === infoBeforeInvalid);

    const secondConversations = await get(
      harness.port,
      `/api/slack/messages/conversations?cursor=${encodeURIComponent(firstConversations.json?.nextCursor || "")}`,
    );
    check("conversations: cursor page is 200", secondConversations.status === 200, `status ${secondConversations.status}`);
    check(
      "conversations: cursor reaches the next Slack page",
      secondConversations.json?.conversations?.some((item) => item.id === PRIVATE_CHANNEL) &&
        mock.last("users.conversations")?.query?.cursor === CONVERSATION_CURSOR,
      JSON.stringify(secondConversations.json),
    );
    check(
      "conversations: overlays identity-scoped activity learned before this process",
      secondConversations.json?.conversations?.find((item) => item.id === PRIVATE_CHANNEL)
        ?.knownActivityTs === "1712345750.000500",
      JSON.stringify(secondConversations.json),
    );
    check("conversations: terminal cursor is empty or null", !secondConversations.json?.nextCursor);
    check("conversations cursor: no token leakage", hasNoToken(secondConversations));

    const historyBeforeInvalid = mock.count("conversations.history");
    const invalidChannel = await get(
      harness.port,
      "/api/slack/messages/conversations/not-a-slack-channel/history",
    );
    check("history: malformed channel is 400 with public error code", hasError(invalidChannel, 400), JSON.stringify(invalidChannel.json));
    check("history: malformed channel is rejected before Slack", mock.count("conversations.history") === historyBeforeInvalid);

    const invalidThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/threads/not-a-slack-timestamp`,
    );
    check("thread: malformed timestamp is 400 with public error code", hasError(invalidThread, 400), JSON.stringify(invalidThread.json));
    check("thread validation: no token leakage", hasNoToken(invalidThread));

    const cachedHistoryMiss = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?cached=1`,
    );
    check(
      "history: cache-only miss is explicit and never fabricates an empty timeline",
      cachedHistoryMiss.status === 200 && cachedHistoryMiss.json?.cached === false &&
        !Object.hasOwn(cachedHistoryMiss.json || {}, "messages") &&
        mock.count("conversations.history") === historyBeforeInvalid,
      JSON.stringify(cachedHistoryMiss.json),
    );
    const conflictingHistoryRead = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?cached=1&fresh=1`,
    );
    check(
      "history: cached and fresh modes are mutually exclusive",
      hasError(conflictingHistoryRead, 400) &&
        mock.count("conversations.history") === historyBeforeInvalid,
      JSON.stringify(conflictingHistoryRead.json),
    );

    const malformedJsonWrites = mock.count("chat.postMessage");
    const malformedJson = await rawPost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      "{not valid JSON",
    );
    check("post: malformed JSON uses the public Slack-message error envelope", hasError(malformedJson, 400), JSON.stringify(malformedJson.json));
    check("post: malformed JSON makes no Slack write", mock.count("chat.postMessage") === malformedJsonWrites);

    // The server-owned notification recovery loop may independently resolve a
    // Slack team mention while this Messages probe is running. Measure this
    // selected history read's own lookup rather than asserting a process-global
    // absolute count.
    const userGroupCallsBeforeHistory = mock.count("usergroups.list");
    const firstHistory = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history`,
    );
    const historyCallsAfterFirst = mock.count("conversations.history");
    check("history: 200", firstHistory.status === 200, `status ${firstHistory.status}`);
    check(
      "history: with no app token the viewer's app-posted send keeps its via label (the truthful default)",
      firstHistory.json?.messages?.find((message) => message.ts === NEWER_HISTORY_MESSAGE.ts)
        ?.sentVia?.appId === "A0PROBEAPP",
      JSON.stringify(firstHistory.json?.messages?.map((message) => [message.ts, message.sentVia])),
    );
    check(
      "history: first page makes one selected Slack read",
      historyCallsAfterFirst === historyBeforeInvalid + 1,
      `history calls ${historyBeforeInvalid} → ${historyCallsAfterFirst}`,
    );
    check(
      "history: normalized paged envelope",
      firstHistory.json?.conversationId === CHANNEL &&
        firstHistory.json?.conversation?.id === CHANNEL &&
        firstHistory.json?.conversation?.title === "#general" &&
        Array.isArray(firstHistory.json?.messages) &&
        isCursor(firstHistory.json?.nextCursor),
      JSON.stringify(firstHistory.json),
    );
    check(
      "history: messages are chronological normalized entities",
      firstHistory.json?.messages?.every((message) => isNormalizedMessage(message, CHANNEL)) &&
        messagesAreChronological(firstHistory.json?.messages),
      JSON.stringify(firstHistory.json?.messages),
    );
    const historyRoot = firstHistory.json?.messages?.find((message) => message.ts === ROOT_TS);
    const explicitlyUnsubscribedMessage = firstHistory.json?.messages?.find(
      (message) => message.ts === NEWER_HISTORY_MESSAGE.ts,
    );
    check(
      "history: safe Slack links retain their display spans and destinations",
      explicitlyUnsubscribedMessage?.displayText === "A later channel link" &&
        JSON.stringify(explicitlyUnsubscribedMessage.displayLinks) === JSON.stringify([{
          start: 8,
          end: 20,
          url: "https://example.test/review?a=1&b=2",
        }]),
      JSON.stringify(explicitlyUnsubscribedMessage),
    );
    check(
      "history: preserves explicit true and false Slack thread subscriptions",
      historyRoot?.threadSubscribed === true &&
        explicitlyUnsubscribedMessage?.threadSubscribed === false,
      JSON.stringify({ historyRoot, explicitlyUnsubscribedMessage }),
    );
    check(
      "history: reaction shape includes mine",
      historyRoot?.reactions?.[0]?.name === "eyes" &&
        historyRoot?.reactions?.[0]?.display === "👀" &&
        historyRoot?.reactions?.[0]?.count === 2 &&
        historyRoot?.reactions?.[0]?.mine === true &&
        JSON.stringify(historyRoot?.reactions?.[0]?.userIds) ===
          JSON.stringify(["U0123SELF", "U0123ALIC"]),
      JSON.stringify(historyRoot),
    );
    check(
      "history: display text resolves personal/team mentions and standard emoji",
      historyRoot?.text.includes("<@U0123SELF>") &&
        historyRoot?.displayText === "Root @Probe User @platform 👀 & ready",
      JSON.stringify({ text: historyRoot?.text, displayText: historyRoot?.displayText }),
    );
    const normalizedFileKeys = [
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
    const imageFile = historyRoot?.files?.find((file) => file.id === IMAGE_FILE_ID);
    const genericFile = historyRoot?.files?.find((file) => file.id === GENERIC_FILE_ID);
    const snippetFile = historyRoot?.files?.find((file) => file.id === SNIPPET_FILE_ID);
    check(
      "history: image, generic, and snippet files use the bounded public shape",
      historyRoot?.filesTruncated === false &&
        historyRoot?.files?.length === 3 &&
        historyRoot.files.every(
          (file) => isDeepStrictEqual(Object.keys(file).sort(), normalizedFileKeys),
        ) &&
        imageFile?.name === "quarterly-chart.png" &&
        imageFile?.mimeType === "image/png" &&
        imageFile?.sizeBytes === IMAGE_FILE_BYTES.length &&
        imageFile?.isImage === true &&
        imageFile?.width === 640 &&
        imageFile?.height === 360 &&
        imageFile?.altText === "Quarterly revenue chart" &&
        imageFile?.previewAvailable === true &&
        genericFile?.prettyType === "ZIP" &&
        genericFile?.isImage === false &&
        genericFile?.previewAvailable === false &&
        snippetFile?.mode === "snippet" &&
        snippetFile?.previewText === "build ok\ndeploy pending" &&
        snippetFile?.previewTextTruncated === true,
      JSON.stringify(historyRoot?.files),
    );
    const publicFileJson = JSON.stringify(historyRoot?.files || []);
    check(
      "history: private Slack file and thumbnail URLs never reach the browser contract",
      !publicFileJson.includes("files-pri") &&
        !publicFileJson.includes("url_private") &&
        !publicFileJson.includes("thumb_") &&
        !publicFileJson.includes(mock.baseUrl),
      publicFileJson,
    );
    check(
      "history: bare user-group ids use one scoped directory lookup",
      mock.count("usergroups.list") === userGroupCallsBeforeHistory + 1,
      `usergroups.list calls ${userGroupCallsBeforeHistory}->${mock.count("usergroups.list")}`,
    );
    check("history: no token leakage", hasNoToken(firstHistory));
    const cachedHistoryHit = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?cached=1`,
    );
    check(
      "history: cache-only hit returns the normalized page without another Slack read",
      cachedHistoryHit.status === 200 && cachedHistoryHit.json?.cached === true &&
        JSON.stringify(cachedHistoryHit.json?.messages) === JSON.stringify(firstHistory.json?.messages) &&
        cachedHistoryHit.json?.nextCursor === firstHistory.json?.nextCursor &&
        mock.count("conversations.history") === historyCallsAfterFirst,
      JSON.stringify(cachedHistoryHit.json),
    );

    const readRoute = `/api/slack/messages/conversations/${CHANNEL}/read`;
    const readCallsBeforeInvalid = mock.count("conversations.info");
    const invalidRead = await post(harness.port, readRoute, {
      throughTs: "not-a-timestamp",
      identityKey: "T0123PROBE:U0123SELF",
    });
    check(
      "read receipt: malformed timestamps are rejected before Slack",
      hasError(invalidRead, 400) &&
        mock.count("conversations.info") === readCallsBeforeInvalid,
      JSON.stringify(invalidRead.json),
    );

    const markCallsBefore = mock.count("conversations.mark");
    const visibleThroughTs = NEWER_HISTORY_MESSAGE.ts;
    const markedChannelRead = await post(harness.port, readRoute, {
      throughTs: visibleThroughTs,
      identityKey: "T0123PROBE:U0123SELF",
    });
    check(
      "read receipt: channel view clears locally and marks the same cursor in Slack",
      markedChannelRead.status === 200 &&
        markedChannelRead.json?.notificationId === CHANNEL &&
        markedChannelRead.json?.local?.ok === true &&
        markedChannelRead.json?.slack?.ok === true &&
        mock.count("conversations.mark") === markCallsBefore + 1 &&
        isExactSlackWrite(mock.last("conversations.mark"), "conversations.mark", {
          channel: CHANNEL,
          ts: visibleThroughTs,
        }),
      JSON.stringify(markedChannelRead.json),
    );
    const channelReadState = await readPersistedSlackState();
    check(
      "read receipt: local dismissal persists the exact visible watermark",
      channelReadState.dismissed?.[CHANNEL] === Number.parseFloat(visibleThroughTs),
      JSON.stringify(channelReadState.dismissed),
    );

    const olderChannelRead = await post(harness.port, readRoute, {
      throughTs: ROOT_TS,
      identityKey: "T0123PROBE:U0123SELF",
    });
    check(
      "read receipt: an older gesture neither regresses Slack nor the local watermark",
      olderChannelRead.status === 200 &&
        olderChannelRead.json?.slack?.changed === false &&
        mock.count("conversations.mark") === markCallsBefore + 1 &&
        (await readPersistedSlackState()).dismissed?.[CHANNEL] ===
          Number.parseFloat(visibleThroughTs),
      JSON.stringify(olderChannelRead.json),
    );

    const threadChannelMarkBefore = mock.count("conversations.mark");
    const threadCursorMarkBefore = mock.count("subscriptions.thread.mark");
    const threadRead = await post(harness.port, readRoute, {
      throughTs: THREAD_REPLY_TWO.ts,
      threadTs: ROOT_TS,
      identityKey: "T0123PROBE:U0123SELF",
    });
    check(
      "read receipt: a thread syncs its own cursor upstream without over-marking the channel",
      threadRead.status === 200 &&
        threadRead.json?.notificationId === `${CHANNEL}:${ROOT_TS}` &&
        threadRead.json?.slack?.ok === true &&
        threadRead.json?.slack?.changed === true &&
        mock.count("conversations.mark") === threadChannelMarkBefore &&
        mock.count("subscriptions.thread.mark") === threadCursorMarkBefore + 1 &&
        isExactSlackWrite(mock.last("subscriptions.thread.mark"), "subscriptions.thread.mark", {
          channel: CHANNEL,
          thread_ts: ROOT_TS,
          ts: THREAD_REPLY_TWO.ts,
          read: true,
        }) &&
        (await readPersistedSlackState()).dismissed?.[`${CHANNEL}:${ROOT_TS}`] ===
          Number.parseFloat(THREAD_REPLY_TWO.ts),
      JSON.stringify(threadRead.json),
    );

    mock.setOauthScopesHeader(
      TOKEN,
      TOKEN_OAUTH_SCOPES.split(",").filter((scope) => scope.trim() !== "groups:write").join(","),
    );
    const privateRead = await post(
      harness.port,
      `/api/slack/messages/conversations/${PRIVATE_CHANNEL}/read`,
      {
        throughTs: visibleThroughTs,
        identityKey: "T0123PROBE:U0123SELF",
      },
    );
    mock.setOauthScopesHeader(TOKEN, TOKEN_OAUTH_SCOPES);
    check(
      "read receipt: a Slack scope failure keeps the successful local dismissal",
      privateRead.status === 200 &&
        privateRead.json?.local?.ok === true &&
        privateRead.json?.slack?.ok === false &&
        privateRead.json?.slack?.code === "missing_scope" &&
        privateRead.json?.slack?.retryable === false &&
        (await readPersistedSlackState()).dismissed?.[PRIVATE_CHANNEL] ===
          Number.parseFloat(visibleThroughTs),
      JSON.stringify(privateRead.json),
    );

    mock.failNextMark();
    const transientReadThroughTs = "1712345700.000200";
    const transientSlackRead = await post(
      harness.port,
      `/api/slack/messages/conversations/${PRIVATE_CHANNEL}/read`,
      {
        throughTs: transientReadThroughTs,
        identityKey: "T0123PROBE:U0123SELF",
      },
    );
    check(
      "read receipt: transient Slack failures are labeled for an idempotent browser retry",
      transientSlackRead.status === 200 &&
        transientSlackRead.json?.local?.ok === true &&
        transientSlackRead.json?.slack?.ok === false &&
        transientSlackRead.json?.slack?.code === "internal_error" &&
        transientSlackRead.json?.slack?.retryable === true &&
        (await readPersistedSlackState()).dismissed?.[PRIVATE_CHANNEL] ===
          Number.parseFloat(transientReadThroughTs),
      JSON.stringify(transientSlackRead.json),
    );

    const mediaKey = status.json?.mediaKey || "";
    const imagePreviewRoute =
      `/api/slack/messages/files/${IMAGE_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`;
    const imagePreview = await rawGet(harness.port, imagePreviewRoute);
    const imageInfoCall = mock.last("files.info");
    const privateImageCall = mock.calls.findLast(
      (call) => call.method === IMAGE_ORIGINAL_PATH,
    );
    check(
      "file preview: authenticated Slack original image bytes are proxied exactly",
      imagePreview.status === 200 &&
        imagePreview.bytes.equals(IMAGE_FILE_BYTES) &&
        imageInfoCall?.query?.file === IMAGE_FILE_ID &&
        imageInfoCall?.authorization === `Bearer ${TOKEN}` &&
        privateImageCall?.requestMethod === "GET" &&
        privateImageCall?.authorization === `Bearer ${TOKEN}`,
      JSON.stringify({
        status: imagePreview.status,
        bytes: imagePreview.bytes.length,
        info: imageInfoCall,
        privateImageCall,
      }),
    );
    check(
      "file preview: response type, isolation, and private-cache headers are fixed locally",
      imagePreview.headers["content-type"]?.startsWith("image/png") &&
        imagePreview.headers["cache-control"] === "private, max-age=300" &&
        imagePreview.headers.etag === '"probe-image-v1"' &&
        imagePreview.headers["content-disposition"] === "inline" &&
        imagePreview.headers["x-content-type-options"] === "nosniff" &&
        imagePreview.headers["cross-origin-resource-policy"] === "same-origin" &&
        !Object.hasOwn(imagePreview.headers, "x-probe-upstream-only"),
      JSON.stringify(imagePreview.headers),
    );
    const imageReadsBeforeRevalidation = mock.count(IMAGE_ORIGINAL_PATH);
    const imageBytesBeforeRevalidation = mock.imagePreviewBytesServed();
    const revalidatedImagePreview = await rawGet(
      harness.port,
      imagePreviewRoute,
      { "if-none-match": imagePreview.headers.etag },
    );
    check(
      "file preview: an unchanged upstream validator returns 304 without transferring image bytes",
      revalidatedImagePreview.status === 304 &&
        revalidatedImagePreview.bytes.length === 0 &&
        revalidatedImagePreview.headers.etag === imagePreview.headers.etag &&
        revalidatedImagePreview.headers["cache-control"] === "private, max-age=300" &&
        mock.count(IMAGE_ORIGINAL_PATH) === imageReadsBeforeRevalidation + 1 &&
        mock.imagePreviewBytesServed() === imageBytesBeforeRevalidation &&
        mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch === imagePreview.headers.etag,
      JSON.stringify({
        status: revalidatedImagePreview.status,
        headers: revalidatedImagePreview.headers,
        bytes: revalidatedImagePreview.bytes.length,
        rawReads: mock.count(IMAGE_ORIGINAL_PATH) - imageReadsBeforeRevalidation,
        upstreamBytes:
          mock.imagePreviewBytesServed() - imageBytesBeforeRevalidation,
        upstreamIfNoneMatch: mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch,
      }),
    );
    check(
      "file preview: local request needs no client Authorization and exposes no Slack credential",
      !imagePreviewRoute.includes(TOKEN) &&
        !imagePreviewRoute.includes(SECOND_TOKEN) &&
        hasNoToken(imagePreview),
      imagePreviewRoute,
    );

    const chunkedPreviewRoute =
      `/api/slack/messages/files/${CHUNKED_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`;
    const chunkedPreview = await rawGet(harness.port, chunkedPreviewRoute);
    const chunkedThumbnailCall = mock.calls.findLast(
      (call) => call.method === CHUNKED_ORIGINAL_PATH,
    );
    check(
      "file preview: chunked upstream relays its body without claiming Content-Length zero",
      chunkedPreview.status === 200 &&
        chunkedPreview.bytes.equals(IMAGE_FILE_BYTES) &&
        !Object.hasOwn(chunkedPreview.headers, "content-length") &&
        chunkedThumbnailCall?.authorization === `Bearer ${TOKEN}`,
      JSON.stringify({
        status: chunkedPreview.status,
        bytes: chunkedPreview.bytes.length,
        contentLength: chunkedPreview.headers["content-length"] ?? null,
        transferEncoding: chunkedPreview.headers["transfer-encoding"] ?? null,
      }),
    );
    const chunkedReadsBeforeRevalidation = mock.count(CHUNKED_ORIGINAL_PATH);
    const chunkedPreviewWithoutValidator = await rawGet(
      harness.port,
      chunkedPreviewRoute,
      { "if-none-match": '"browser-stale-validator"' },
    );
    check(
      "file preview: an upstream without an ETag safely returns the full body",
      chunkedPreviewWithoutValidator.status === 200 &&
        chunkedPreviewWithoutValidator.bytes.equals(IMAGE_FILE_BYTES) &&
        !Object.hasOwn(chunkedPreviewWithoutValidator.headers, "etag") &&
        mock.count(CHUNKED_ORIGINAL_PATH) === chunkedReadsBeforeRevalidation + 1 &&
        mock.last(CHUNKED_ORIGINAL_PATH)?.ifNoneMatch === '"browser-stale-validator"',
      JSON.stringify({
        status: chunkedPreviewWithoutValidator.status,
        bytes: chunkedPreviewWithoutValidator.bytes.length,
        etag: chunkedPreviewWithoutValidator.headers.etag ?? null,
        upstreamIfNoneMatch: mock.last(CHUNKED_ORIGINAL_PATH)?.ifNoneMatch,
      }),
    );

    const callsBeforeInvalidFileRequests = mock.calls.length;
    const invalidFileId = await get(
      harness.port,
      `/api/slack/messages/files/not-a-file/preview?key=${encodeURIComponent(mediaKey)}`,
    );
    const missingMediaKey = await get(
      harness.port,
      `/api/slack/messages/files/${IMAGE_FILE_ID}/preview`,
    );
    const staleMediaKey = await get(
      harness.port,
      `/api/slack/messages/files/${IMAGE_FILE_ID}/preview?key=00000000-0000-4000-8000-000000000000`,
    );
    check(
      "file preview: invalid file ids and missing keys are local 400s",
      hasError(invalidFileId, 400) &&
        invalidFileId.json?.code === "invalid_request" &&
        hasError(missingMediaKey, 400) &&
        missingMediaKey.json?.code === "invalid_request",
      JSON.stringify({ invalidFileId: invalidFileId.json, missingMediaKey: missingMediaKey.json }),
    );
    check(
      "file preview: a stale well-formed media key is rejected before Slack",
      hasError(staleMediaKey, 409) &&
        staleMediaKey.json?.code === "slack_media_key_changed" &&
        mock.calls.length === callsBeforeInvalidFileRequests,
      JSON.stringify(staleMediaKey.json),
    );

    const missingScopePreview = await get(
      harness.port,
      `/api/slack/messages/files/${MISSING_SCOPE_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`,
    );
    check(
      "file preview: files.info missing_scope maps to the public 403 envelope",
      hasError(missingScopePreview, 403) && missingScopePreview.json?.code === "missing_scope",
      JSON.stringify(missingScopePreview.json),
    );

    const genericPreview = await get(
      harness.port,
      `/api/slack/messages/files/${GENERIC_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`,
    );
    check(
      "file preview: a generic non-image without a safe thumbnail is unavailable",
      hasError(genericPreview, 404) &&
        genericPreview.json?.code === "file_preview_unavailable",
      JSON.stringify(genericPreview.json),
    );

    const leakCallsBefore = mock.calls.filter(
      (call) => call.method === "/token-steal",
    ).length;
    const unsafeRedirectPreview = await get(
      harness.port,
      `/api/slack/messages/files/${UNSAFE_REDIRECT_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`,
    );
    const leakCallsAfter = mock.calls.filter(
      (call) => call.method === "/token-steal",
    ).length;
    const unsafeThumbnailCall = mock.calls.findLast(
      (call) => call.method === UNSAFE_ORIGINAL_PATH,
    );
    check(
      "file preview: an unsafe redirect fails without forwarding the bearer token",
      hasError(unsafeRedirectPreview, 502) &&
        unsafeRedirectPreview.json?.code === "unsafe_file_url" &&
        unsafeThumbnailCall?.authorization === `Bearer ${TOKEN}` &&
        leakCallsAfter === leakCallsBefore,
      JSON.stringify({ error: unsafeRedirectPreview.json, unsafeThumbnailCall }),
    );

    const historyHarvestState = await readPersistedSlackState();
    const harvestedHistoryRoot =
      historyHarvestState.threads?.[`${CHANNEL}:${HARVEST_ROOT_TS}`];
    check(
      "history: subscribed roots and reply-user participation enter the scoped registry",
      harvestedHistoryRoot?.lastActivityTs === HARVEST_ROOT_MESSAGE.latest_reply &&
        harvestedHistoryRoot?.participantHint === true &&
        harvestedHistoryRoot?.subscribedHint === true,
      JSON.stringify(harvestedHistoryRoot),
    );

    const learnedConversations = await get(
      harness.port,
      "/api/slack/messages/conversations?fresh=1",
    );
    check(
      "history: latest channel-visible timestamp survives into later conversation lists",
      learnedConversations.json?.conversations?.find((item) => item.id === CHANNEL)
        ?.knownActivityTs === HARVEST_ROOT_TS,
      JSON.stringify(learnedConversations.json),
    );

    const secondHistory = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?cursor=${encodeURIComponent(firstHistory.json?.nextCursor || "")}`,
    );
    check("history: cursor page is 200", secondHistory.status === 200, `status ${secondHistory.status}`);
    check(
      "history: cursor reaches the older Slack page",
      secondHistory.json?.messages?.some((message) => message.ts === OLDER_HISTORY_MESSAGE.ts) &&
        mock.last("conversations.history")?.query?.cursor === HISTORY_CURSOR,
      JSON.stringify(secondHistory.json),
    );
    check(
      "history: missing Slack subscribed signal defaults to false",
      secondHistory.json?.messages?.find((message) => message.ts === OLDER_HISTORY_MESSAGE.ts)
        ?.threadSubscribed === false,
      JSON.stringify(secondHistory.json?.messages),
    );
    check("history: terminal cursor is empty or null", !secondHistory.json?.nextCursor);
    check("history cursor: no token leakage", hasNoToken(secondHistory));

    const historyCallsBeforeRepeat = mock.count("conversations.history");
    const repeatHistory = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history`,
    );
    const historyCallsAfterRepeat = mock.count("conversations.history");
    check(
      "history: immediate repeat remains stable",
      repeatHistory.status === 200 && JSON.stringify(repeatHistory.json) === JSON.stringify(firstHistory.json),
      JSON.stringify(repeatHistory.json),
    );
    // Caching is intentionally an implementation detail, so it has no required
    // response header. The local mock makes it observable when present without
    // hard-coding a cache mechanism into the public HTTP contract.
    if (historyCallsAfterRepeat === historyCallsBeforeRepeat) {
      check("history: immediate repeat reused the active timeline cache", true);
    } else {
      console.log(
        `  ℹ history cache not observable: mock saw ${historyCallsAfterRepeat - historyCallsBeforeRepeat} additional Slack read(s)`,
      );
    }

    const directoryCallsBefore = {
      users: mock.count("users.list"),
      groups: mock.count("usergroups.list"),
      emoji: mock.count("emoji.list"),
    };
    const [firstDirectory, coalescedDirectory] = await Promise.all([
      get(harness.port, "/api/slack/messages/directory"),
      get(harness.port, "/api/slack/messages/directory"),
    ]);
    check(
      "directory: normalized credential-free envelope is stable across coalesced callers",
      firstDirectory.status === 200 &&
        JSON.stringify(firstDirectory.json) === JSON.stringify(coalescedDirectory.json) &&
        Array.isArray(firstDirectory.json?.users) &&
        Array.isArray(firstDirectory.json?.userGroups) &&
        Array.isArray(firstDirectory.json?.customEmojis) &&
        typeof firstDirectory.json?.truncated === "boolean",
      JSON.stringify(firstDirectory.json),
    );
    check(
      "directory: users are active, sorted, normalized, and paged with a bounded Slack limit",
      firstDirectory.json?.users?.map((user) => user.displayName).join(",") ===
        "Alice,Build Bot,Probe User" &&
        firstDirectory.json.users.every((user) => user.id !== "U0123GONE") &&
        firstDirectory.json.users.find((user) => user.id === "U0123BOT")?.isBot === true &&
        firstDirectory.json.users.find((user) => user.id === "U0123BOT")?.avatarUrl ===
          "https://probe.slack.test/buildbot.png" &&
        mock.last("users.list")?.query?.limit === "200",
      JSON.stringify(firstDirectory.json?.users),
    );
    check(
      "directory: active user groups are sorted and disabled groups are absent",
      firstDirectory.json?.userGroups?.map((group) => group.handle).join(",") ===
        "admins,platform",
      JSON.stringify(firstDirectory.json?.userGroups),
    );
    const nestedCustomEmoji = firstDirectory.json?.customEmojis?.find(
      (emoji) => emoji.name === "nested_alias",
    );
    check(
      "directory: custom emoji aliases resolve and unsafe/cyclic entries are omitted",
      nestedCustomEmoji?.aliasFor === "party_parrot" &&
        nestedCustomEmoji?.url === "https://emoji.probe.slack.test/party-parrot.gif" &&
        !firstDirectory.json.customEmojis.some((emoji) =>
          ["loop_a", "loop_b", "unsafe_file"].includes(emoji.name)
        ),
      JSON.stringify(firstDirectory.json?.customEmojis),
    );
    check(
      "directory: concurrent callers share one pagination sweep and optional-source read",
      mock.count("users.list") === directoryCallsBefore.users + 2 &&
        mock.count("usergroups.list") === directoryCallsBefore.groups + 1 &&
        mock.count("emoji.list") === directoryCallsBefore.emoji + 1,
    );
    const directoryCallsAfterFirst = mock.calls.length;
    const cachedDirectory = await get(harness.port, "/api/slack/messages/directory");
    check(
      "directory: immediate repeat uses the identity-bound service cache",
      cachedDirectory.status === 200 &&
        JSON.stringify(cachedDirectory.json) === JSON.stringify(firstDirectory.json) &&
        mock.calls.length === directoryCallsAfterFirst,
    );
    check(
      "directory: response and headers contain no credential",
      hasNoToken(firstDirectory) && hasNoToken(coalescedDirectory) && hasNoToken(cachedDirectory),
    );

    const thread = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/threads/${ROOT_TS}`,
    );
    check("thread: 200", thread.status === 200, `status ${thread.status}`);
    check(
      "thread: root and replies use normalized envelopes",
      thread.json?.conversationId === CHANNEL &&
        thread.json?.threadTs === ROOT_TS &&
        isNormalizedMessage(thread.json?.root, CHANNEL) &&
        Array.isArray(thread.json?.replies) &&
        thread.json.replies.every((message) => isNormalizedMessage(message, CHANNEL)),
      JSON.stringify(thread.json),
    );
    check(
      "thread: root and replies retain thread identity + chronology",
      thread.json?.root?.isThreadRoot === true &&
        thread.json?.root?.threadSubscribed === true &&
        thread.json?.replies?.every((message) => message.threadTs === ROOT_TS) &&
        messagesAreChronological(thread.json?.replies),
      JSON.stringify(thread.json),
    );
    check(
      "thread: messages convenience list includes root and replies",
      Array.isArray(thread.json?.messages) &&
        thread.json.messages.length === 3 &&
        thread.json.messages[0]?.ts === ROOT_TS &&
        messagesAreChronological(thread.json.messages),
      JSON.stringify(thread.json?.messages),
    );
    check("thread: no token leakage", hasNoToken(thread));
    const threadReadsBeforeCachedHit = mock.count("conversations.replies");
    const cachedThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/threads/${ROOT_TS}?cached=1`,
    );
    check(
      "thread: cache-only hit preserves the full thread envelope without Slack",
      cachedThread.status === 200 && cachedThread.json?.cached === true &&
        JSON.stringify(cachedThread.json?.messages) === JSON.stringify(thread.json?.messages) &&
        mock.count("conversations.replies") === threadReadsBeforeCachedHit,
      JSON.stringify(cachedThread.json),
    );

    const directOnlyThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/threads/${DIRECT_ONLY_ROOT_TS}`,
    );
    const directHarvestState = await readPersistedSlackState();
    const directHarvestedRoot =
      directHarvestState.threads?.[`${CHANNEL}:${DIRECT_ONLY_ROOT_TS}`];
    check(
      "thread: a viewer-authored returned reply contributes a participant hint",
      directOnlyThread.status === 200 &&
        directOnlyThread.json?.replies?.some(
          (message) => message.author?.id === "U0123SELF",
        ) &&
        directHarvestedRoot?.lastActivityTs === DIRECT_ONLY_ROOT_MESSAGE.latest_reply &&
        directHarvestedRoot?.participantHint === true &&
        !Object.hasOwn(directHarvestedRoot || {}, "subscribedHint"),
      JSON.stringify({ response: directOnlyThread.json, tracked: directHarvestedRoot }),
    );

    // --- Exact message/thread Wake bridge -----------------------------------
    const initialWakes = await get(harness.port, "/api/slack/messages/wakes");
    check(
      "wakes: enabled task bridge starts empty",
      initialWakes.status === 200 &&
        initialWakes.json?.enabled === true &&
        Array.isArray(initialWakes.json?.wakes) &&
        initialWakes.json.wakes.length === 0,
      JSON.stringify(initialWakes.json),
    );
    const wakeRef = { conversationId: CHANNEL, threadTs: ROOT_TS, ts: null };
    const createdWake = await post(harness.port, "/api/slack/messages/wakes", {
      ref: wakeRef,
      title: "Renamed probe thread",
      commandId: "wake-create-probe",
    });
    const createdWakeItem = createdWake.json?.wake;
    check(
      "wakes: POST durably creates one exact thread watch and returns the full list",
      createdWake.status === 201 &&
        createdWake.json?.ok === true &&
        createdWakeItem?.title === "Renamed probe thread" &&
        isDeepStrictEqual(createdWakeItem?.ref, wakeRef) &&
        Array.isArray(createdWake.json?.wakes) &&
        createdWake.json.wakes.length === 1 &&
        createdWake.json.wakes[0]?.id === createdWakeItem?.id,
      JSON.stringify(createdWake.json),
    );
    const repeatedWake = await post(harness.port, "/api/slack/messages/wakes", {
      ref: wakeRef,
      title: "Must not replace the chosen name",
      commandId: "wake-create-probe-repeat",
    });
    check(
      "wakes: repeated exact ref is idempotent and preserves its chosen name",
      repeatedWake.status === 200 &&
        repeatedWake.json?.wake?.id === createdWakeItem?.id &&
        repeatedWake.json?.wake?.title === "Renamed probe thread" &&
        repeatedWake.json?.wakes?.length === 1,
      JSON.stringify(repeatedWake.json),
    );
    const listedWakes = await get(harness.port, "/api/slack/messages/wakes");
    check(
      "wakes: GET projects the identity-scoped live watch without credentials",
      listedWakes.status === 200 &&
        listedWakes.json?.wakes?.length === 1 &&
        listedWakes.json.wakes[0]?.id === createdWakeItem?.id &&
        hasNoToken(listedWakes),
      JSON.stringify(listedWakes.json),
    );
    const deletedWake = await remove(harness.port, "/api/slack/messages/wakes", {
      id: createdWakeItem?.id,
      commandId: "wake-delete-probe",
    });
    check(
      "wakes: DELETE durably unwatches by opaque id and returns the empty full list",
      deletedWake.status === 200 &&
        deletedWake.json?.ok === true &&
        Array.isArray(deletedWake.json?.wakes) &&
        deletedWake.json.wakes.length === 0,
      JSON.stringify(deletedWake.json),
    );

    // --- Writes --------------------------------------------------------------
    // All mutations require a caller-generated command id. Reject bad command
    // ids before touching Slack: this keeps an accidental double-click from
    // becoming an outbound write at all.
    const postsBeforeBadCommand = mock.count("chat.postMessage");
    const missingPostCommand = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: "This must not be sent without a command id" },
    );
    check(
      "post: missing command id is a public 400",
      hasError(missingPostCommand, 400),
      JSON.stringify(missingPostCommand.json),
    );
    check(
      "post: missing command id makes no Slack write",
      mock.count("chat.postMessage") === postsBeforeBadCommand,
    );

    const malformedPostCommand = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: "This must not be sent with a malformed command id", commandId: "bad command id" },
    );
    check(
      "post: malformed command id is a public 400",
      hasError(malformedPostCommand, 400),
      JSON.stringify(malformedPostCommand.json),
    );
    check(
      "post: malformed command id makes no Slack write",
      mock.count("chat.postMessage") === postsBeforeBadCommand,
    );

    const reactionsBeforeMissingCommand = mock.count("reactions.add");
    const missingReactionCommand = await post(harness.port, "/api/slack/messages/reaction", {
      conversationId: CHANNEL,
      ts: ROOT_TS,
      name: "rocket",
      action: "add",
    });
    check(
      "reaction: missing command id is a public 400",
      hasError(missingReactionCommand, 400),
      JSON.stringify(missingReactionCommand.json),
    );
    check(
      "reaction: missing command id makes no Slack write",
      mock.count("reactions.add") === reactionsBeforeMissingCommand,
    );

    const rootCommandId = "probe-root-post-1";
    const rootPost = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: ROOT_POST_TEXT, commandId: rootCommandId },
    );
    const rootWritesAfterFirst = mock.count("chat.postMessage");
    check("post: root message returns 201", rootPost.status === 201, `status ${rootPost.status}`);
    check(
      "post: root response is normalized without a thread timestamp",
      rootPost.json?.ok === true &&
        rootPost.json?.conversationId === CHANNEL &&
        rootPost.json?.threadTs === null &&
        rootPost.json?.message?.threadTs === null &&
        rootPost.json?.message?.text === ROOT_POST_TEXT &&
        isNormalizedMessage(rootPost.json?.message, CHANNEL),
      JSON.stringify(rootPost.json),
    );
    check(
      "post: root sends exactly one Slack POST body",
      isExactSlackWrite(mock.last("chat.postMessage"), "chat.postMessage", {
        channel: CHANNEL,
        text: ROOT_POST_TEXT,
      }),
      JSON.stringify(mock.last("chat.postMessage")),
    );

    const repeatedRootPost = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: ROOT_POST_TEXT, commandId: rootCommandId },
    );
    check(
      "post: repeated command returns the confirmed response",
      repeatedRootPost.status === 201 && isDeepStrictEqual(repeatedRootPost.json, rootPost.json),
      JSON.stringify(repeatedRootPost.json),
    );
    check(
      "post: repeated command performs only one Slack write",
      mock.count("chat.postMessage") === rootWritesAfterFirst,
      `chat.postMessage calls ${rootWritesAfterFirst} → ${mock.count("chat.postMessage")}`,
    );

    const threadPost = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      {
        text: THREAD_POST_TEXT,
        threadTs: ROOT_TS,
        replyBroadcast: true,
        commandId: "probe-thread-post-1",
      },
    );
    check("post: thread reply returns 201", threadPost.status === 201, `status ${threadPost.status}`);
    check(
      "post: thread reply retains its root timestamp",
      threadPost.json?.ok === true &&
        threadPost.json?.conversationId === CHANNEL &&
        threadPost.json?.threadTs === ROOT_TS &&
        threadPost.json?.message?.threadTs === ROOT_TS &&
        threadPost.json?.message?.text === THREAD_POST_TEXT,
      JSON.stringify(threadPost.json),
    );
    check(
      "post: thread reply sends thread and broadcast fields exactly",
      isExactSlackWrite(mock.last("chat.postMessage"), "chat.postMessage", {
        channel: CHANNEL,
        text: THREAD_POST_TEXT,
        thread_ts: ROOT_TS,
        reply_broadcast: true,
      }),
      JSON.stringify(mock.last("chat.postMessage")),
    );
    const postedThreadState = await readPersistedSlackState();
    const postedThreadRoot = postedThreadState.threads?.[`${CHANNEL}:${ROOT_TS}`];
    const conversationsAfterBroadcastReply = await get(
      harness.port,
      "/api/slack/messages/conversations?fresh=1",
    );
    check(
      "post: confirmed thread reply merges participant/follow hints without losing exact activity",
      postedThreadRoot?.lastActivityTs === threadPost.json?.message?.ts &&
        postedThreadRoot?.participantHint === true &&
        postedThreadRoot?.subscribedHint === true,
      JSON.stringify(postedThreadRoot),
    );
    check(
      "post: broadcast reply also advances channel-visible activity",
      conversationsAfterBroadcastReply.json?.conversations?.find((item) => item.id === CHANNEL)
        ?.knownActivityTs === threadPost.json?.message?.ts,
      JSON.stringify(conversationsAfterBroadcastReply.json),
    );

    // --- Message edits ------------------------------------------------------
    const updatePath = `/api/slack/messages/conversations/${CHANNEL}/update`;
    const updatedTs = rootPost.json.message.ts;
    const editBody = { ts: updatedTs, text: "Edited :wave: &amp; saved", commandId: "probe-edit-1" };
    const updatesBeforeValidation = mock.count("chat.update");
    for (const body of [
      { ts: updatedTs, text: "missing command" },
      { ...editBody, ts: "invalid" },
      { ...editBody, text: " " },
      { ...editBody, commandId: "invalid command" },
    ]) {
      const invalidUpdate = await post(harness.port, updatePath, body);
      check("edit: malformed inputs fail before reaching Slack",
        hasError(invalidUpdate, 400) && mock.count("chat.update") === updatesBeforeValidation,
        JSON.stringify(invalidUpdate.json));
    }
    const editResult = await post(harness.port, updatePath, editBody);
    check("edit: confirmed response carries the target and normalized partial content",
      editResult.status === 200 && editResult.json?.ok === true && editResult.json?.refreshRequired === true &&
        editResult.json?.conversationId === CHANNEL && editResult.json?.ts === updatedTs &&
        editResult.json?.message?.ts === updatedTs && editResult.json?.message?.text === editBody.text &&
        editResult.json?.message?.displayText === "Edited 👋 & saved" &&
        !Object.hasOwn(editResult.json.message, "files"),
      JSON.stringify(editResult.json));
    check("edit: transport sends one authenticated chat.update without attachments or blocks",
      isExactSlackWrite(mock.last("chat.update"), "chat.update", {
        channel: CHANNEL, ts: updatedTs, text: editBody.text,
      }), JSON.stringify(mock.last("chat.update")));
    const editReplay = await post(harness.port, updatePath, editBody);
    check("edit: confirmed command replay never repeats the upstream write",
      editReplay.status === 200 && isDeepStrictEqual(editReplay.json, editResult.json) &&
        mock.count("chat.update") === updatesBeforeValidation + 1);
    for (const [body, code, label] of [
      [{ ...editBody, ts: ROOT_TS, commandId: "edit-other-author" }, "cant_update_message", "only edit messages"],
      [{ ...editBody, text: "__edit_window_closed__", commandId: "edit-too-old" }, "edit_window_closed", "time limit"],
    ]) {
      const rejection = await post(harness.port, updatePath, body);
      check(`edit: ${code} surfaces Slack's edit restriction`,
        hasError(rejection, 403) && rejection.json.code === code && rejection.json.error.includes(label),
        JSON.stringify(rejection.json));
    }
    const editsBeforeDroppedReply = mock.count("chat.update");
    const uncertainEditBody = { ...editBody, text: TRANSPORT_FAILURE_POST_TEXT, commandId: "edit-dropped-reply" };
    const uncertainEditResult = await post(harness.port, updatePath, uncertainEditBody);
    const uncertainEditReplay = await post(harness.port, updatePath, uncertainEditBody);
    check("edit: dropped response is never auto-retried and repeated command requires refresh",
      hasError(uncertainEditResult, 502) && hasError(uncertainEditReplay, 409) &&
        uncertainEditReplay.json?.code === "command_outcome_unknown" &&
        mock.count("chat.update") === editsBeforeDroppedReply + 1,
      JSON.stringify(uncertainEditReplay.json));
    check("edit: responses never expose the Slack credential",
      [editResult, editReplay, uncertainEditResult, uncertainEditReplay].every(hasNoToken));

    // --- External file uploads ----------------------------------------------
    const crossOriginUploadCalls = mock.calls.length;
    const crossOriginUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "cross-origin.txt",
        commandId: "cross-origin-file",
        headers: {
          origin: "https://attacker.invalid",
          "sec-fetch-site": "cross-site",
        },
      },
    );
    check(
      "file upload: cross-origin multipart is rejected before credentials or body handling",
      // Core's trust wall (server.js) answers this before the route, in the
      // envelope too.
      hasError(crossOriginUpload, 403) &&
        crossOriginUpload.json?.code === "cross_origin_request" &&
        mock.calls.length === crossOriginUploadCalls,
      JSON.stringify(crossOriginUpload.json),
    );

    const uploadCallsBeforeInvalid = mock.calls.length;
    const invalidFileUploads = [
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { filename: "missing-command.txt" },
      ),
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { includeFile: false, commandId: "missing-file" },
      ),
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { bytes: Buffer.alloc(0), filename: "empty.txt", commandId: "empty-file" },
      ),
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { filename: "..", commandId: "invalid-file-name" },
      ),
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        {
          filename: "duplicate-field.txt",
          commandId: "duplicate-field",
          extraEntries: [["commandId", "duplicate-field"]],
        },
      ),
      await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        {
          filename: "unknown-field.txt",
          commandId: "unknown-field",
          extraEntries: [["unexpected", "value"]],
        },
      ),
      await rawPost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        JSON.stringify({ commandId: "not-multipart" }),
        sameOriginUploadHeaders(harness.port),
      ),
    ];
    check(
      "file upload: missing/empty/unsafe/duplicate/unknown/non-multipart inputs are local 400s",
      invalidFileUploads.every((response) => hasError(response, 400)),
      JSON.stringify(invalidFileUploads.map((response) => response.json)),
    );
    check(
      "file upload: invalid multipart inputs make no Slack call",
      mock.calls.length === uploadCallsBeforeInvalid,
      `Slack calls ${uploadCallsBeforeInvalid} → ${mock.calls.length}`,
    );

    const oversizedFileUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        bytes: Buffer.alloc(25 * 1024 * 1024 + 1),
        filename: "oversized.bin",
        commandId: "oversized-file",
      },
    );
    check(
      "file upload: payloads over 25 MiB return a public 413 before Slack",
      hasError(oversizedFileUpload, 413) && mock.calls.length === uploadCallsBeforeInvalid,
      JSON.stringify(oversizedFileUpload.json),
    );

    const earlyLengthCalls = mock.calls.length;
    const earlyLengthUpload = await declaredMultipartPost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      UPLOAD_MAX_REQUEST_BYTES + 1,
    );
    check(
      "file upload: oversized declared length is rejected without waiting for or calling Slack",
      hasError(earlyLengthUpload, 413) &&
        earlyLengthUpload.json?.code === "file_upload_too_large" &&
        mock.calls.length === earlyLengthCalls,
      JSON.stringify(earlyLengthUpload.json),
    );

    const chunkedOverflowCalls = mock.calls.length;
    const chunkedOverflowUpload = await overflowingChunkedMultipartPost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
    );
    check(
      "file upload: a never-ending chunked overflow is terminated at the streaming cap",
      chunkedOverflowUpload.event !== "timeout" &&
        chunkedOverflowUpload.elapsedMs < 5_000 &&
        mock.calls.length === chunkedOverflowCalls,
      JSON.stringify(chunkedOverflowUpload),
    );

    const busyCallsStart = mock.calls.length;
    const firstBusyGate = mock.holdNextUploadTicket(TOKEN);
    const firstBusyUpload = multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "busy-slot-one.txt", commandId: "busy-slot-one" },
    );
    await firstBusyGate.started;
    const secondBusyGate = mock.holdNextUploadTicket(TOKEN);
    const secondBusyUpload = multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "busy-slot-two.txt", commandId: "busy-slot-two" },
    );
    await secondBusyGate.started;
    const rejectedBusyUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "busy-slot-three.txt", commandId: "busy-slot-three" },
    );
    check(
      "file upload: process-wide admission bounds simultaneous buffered uploads",
      hasError(rejectedBusyUpload, 503) &&
        rejectedBusyUpload.json?.code === "file_upload_busy" &&
        rejectedBusyUpload.json?.retryAfterMs === 1_000 &&
        rejectedBusyUpload.headers["retry-after"] === "1" &&
        mock.calls.length === busyCallsStart + 2,
      JSON.stringify({ response: rejectedBusyUpload.json, headers: rejectedBusyUpload.headers }),
    );
    firstBusyGate.release();
    secondBusyGate.release();
    const completedBusyUploads = await Promise.all([firstBusyUpload, secondBusyUpload]);
    check(
      "file upload: admission slots are released after the accepted uploads finish",
      completedBusyUploads.every((response) => response.status === 201),
      JSON.stringify(completedBusyUploads.map((response) => response.json)),
    );

    const rootUploadCommand = "probe-root-file-1";
    const rootUploadCallsStart = mock.calls.length;
    const rootUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        bytes: UPLOAD_FILE_BYTES,
        filename: "probe-upload.png",
        text: "  Upload comment from the probe  ",
        commandId: rootUploadCommand,
      },
    );
    const rootUploadCalls = mock.calls.slice(rootUploadCallsStart);
    const ticketCall = rootUploadCalls.find((call) => call.method === "files.getUploadURLExternal");
    const rawUploadCall = rootUploadCalls.find((call) => call.method.startsWith("/upload/v1/"));
    const completionCall = rootUploadCalls.find((call) => call.method === "files.completeUploadExternal");
    check(
      "file upload: root send returns one normalized safe file result",
      rootUpload.status === 201 &&
        rootUpload.json?.ok === true &&
        rootUpload.json?.conversationId === CHANNEL &&
        rootUpload.json?.threadTs === null &&
        rootUpload.json?.files?.length === 1 &&
        rootUpload.json.files[0]?.name === "probe-upload.png" &&
        !JSON.stringify(rootUpload.json).includes("upload/v1/") &&
        !JSON.stringify(rootUpload.json).includes("url_private"),
      JSON.stringify(rootUpload.json),
    );
    check(
      "file upload: ticket request carries only the sanitized name and exact byte length",
      isExactSlackWrite(ticketCall, "files.getUploadURLExternal", {
        filename: "probe-upload.png",
        length: UPLOAD_FILE_BYTES.length,
      }) && ticketCall?.authorization === `Bearer ${TOKEN}`,
      JSON.stringify(ticketCall),
    );
    check(
      "file upload: raw stage sends exact bytes and headers without OAuth",
      rawUploadCall?.requestMethod === "POST" &&
        rawUploadCall.authorization === "" &&
        rawUploadCall.contentType === "application/octet-stream" &&
        rawUploadCall.bodyBytes.equals(UPLOAD_FILE_BYTES),
      JSON.stringify({
        method: rawUploadCall?.method,
        authorization: rawUploadCall?.authorization,
        contentType: rawUploadCall?.contentType,
        bytes: rawUploadCall?.bodyBytes?.length,
      }),
    );
    check(
      "file upload: canonical form completion shares into the exact root channel with initial_comment",
      completionCall?.authorization === `Bearer ${TOKEN}` && isExactSlackWrite(
        completionCall,
        "files.completeUploadExternal",
        {
          files: [{ id: rootUpload.json?.files?.[0]?.id, title: "probe-upload.png" }],
          channel_id: CHANNEL,
          initial_comment: "  Upload comment from the probe  ",
        },
      ),
      JSON.stringify({ contentType: completionCall?.contentType, form: completionCall?.bodyForm }),
    );

    const rootUploadOutboundCount = mock.calls.length;
    const repeatedRootUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        bytes: Buffer.from(UPLOAD_FILE_BYTES),
        filename: "probe-upload.png",
        text: "  Upload comment from the probe  ",
        commandId: rootUploadCommand,
      },
    );
    check(
      "file upload: confirmed command replay returns the cached result with no new Slack stage",
      repeatedRootUpload.status === 201 &&
        isDeepStrictEqual(repeatedRootUpload.json, rootUpload.json) &&
        mock.calls.length === rootUploadOutboundCount,
      JSON.stringify(repeatedRootUpload.json),
    );

    const threadUploadCallsStart = mock.calls.length;
    const threadUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "thread-image.png",
        text: "Thread image caption",
        threadTs: ROOT_TS,
        commandId: "probe-thread-file-1",
      },
    );
    const threadCompletion = mock.calls.slice(threadUploadCallsStart)
      .find((call) => call.method === "files.completeUploadExternal");
    check(
      "file upload: thread image and caption use the exact root completion arguments",
      threadUpload.status === 201 &&
        threadUpload.json?.threadTs === ROOT_TS &&
        isExactSlackWrite(threadCompletion, "files.completeUploadExternal", {
          files: [{ id: threadUpload.json?.files?.[0]?.id, title: "thread-image.png" }],
          channel_id: CHANNEL,
          initial_comment: "Thread image caption",
          thread_ts: ROOT_TS,
        }),
      JSON.stringify({ contentType: threadCompletion?.contentType, form: threadCompletion?.bodyForm }),
    );

    const invalidDestinationCallsStart = mock.calls.length;
    const invalidDestinationUpload = await multipartFilePost(
      harness.port,
      "/api/slack/messages/conversations/U0123SENDER/files",
      {
        filename: "user-destination.png",
        text: "This must stay local",
        threadTs: ROOT_TS,
        commandId: "invalid-file-destination",
      },
    );
    check(
      "file upload: a user id is rejected locally before it can consume an upload ticket",
      hasError(invalidDestinationUpload, 400) &&
        invalidDestinationUpload.json?.code === "invalid_file_destination" &&
        /shareable Slack conversation/i.test(invalidDestinationUpload.json?.error || "") &&
        mock.calls.length === invalidDestinationCallsStart,
      JSON.stringify(invalidDestinationUpload.json),
    );

    const threadArgumentFailure = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "thread-argument-error.txt",
        text: "Caption is not the problem",
        threadTs: ROOT_TS,
        commandId: "thread-argument-error",
      },
    );
    check(
      "file upload: Slack's safe thread pointer becomes an actionable retry without upstream diagnostics",
      hasError(threadArgumentFailure, 400) &&
        threadArgumentFailure.json?.code === "invalid_arguments" &&
        threadArgumentFailure.json?.error ===
          "Slack rejected this thread's root message. Refresh the thread and try again." &&
        !JSON.stringify(threadArgumentFailure.json).includes("private upstream"),
      JSON.stringify(threadArgumentFailure.json),
    );

    const genericTicketArgumentFailure = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "generic-argument-ticket.png",
        commandId: "generic-ticket-argument-error",
      },
    );
    check(
      "file upload: a pointerless ticket rejection still identifies the safe failed stage",
      hasError(genericTicketArgumentFailure, 400) &&
        genericTicketArgumentFailure.json?.code === "invalid_arguments" &&
        genericTicketArgumentFailure.json?.error ===
          "Slack rejected the file name or size. Try pasting or choosing the file again.",
      JSON.stringify(genericTicketArgumentFailure.json),
    );

    const captionArgumentFailure = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "caption-argument-error.png",
        text: "Caption Slack will reject",
        commandId: "caption-argument-error",
      },
    );
    check(
      "file upload: Slack's safe caption pointer becomes actionable without upstream diagnostics",
      hasError(captionArgumentFailure, 400) &&
        captionArgumentFailure.json?.code === "invalid_arguments" &&
        captionArgumentFailure.json?.error ===
          "Slack rejected the file caption. Shorten it and try again." &&
        !JSON.stringify(captionArgumentFailure.json).includes("private caption diagnostic"),
      JSON.stringify(captionArgumentFailure.json),
    );

    const genericCompletionArgumentFailure = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      {
        filename: "generic-argument-complete.png",
        text: "Valid-looking caption",
        commandId: "generic-completion-argument-error",
      },
    );
    check(
      "file upload: a pointerless completion rejection still identifies the safe failed stage",
      hasError(genericCompletionArgumentFailure, 400) &&
        genericCompletionArgumentFailure.json?.code === "invalid_arguments" &&
        genericCompletionArgumentFailure.json?.error ===
          "Slack rejected the final file-share request. Refresh the conversation before trying again.",
      JSON.stringify(genericCompletionArgumentFailure.json),
    );

    const missingUploadScope = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "missing-scope.txt", commandId: "missing-upload-scope" },
    );
    const policyUploadFailure = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "too-large.txt", commandId: "workspace-upload-limit" },
    );
    check(
      "file upload: missing files:write and workspace size policy map to 403/413",
      hasError(missingUploadScope, 403) &&
        missingUploadScope.json?.code === "missing_scope" &&
        hasError(policyUploadFailure, 413) &&
        policyUploadFailure.json?.code === "file_upload_size_restricted",
      JSON.stringify({ missing: missingUploadScope.json, policy: policyUploadFailure.json }),
    );
    const remainingPolicyUploads = [];
    for (const [filename, expectedStatus, expectedCode] of [
      ["forbidden-type.exe", 415, "file_type_not_allowed"],
      ["uploads-disabled.txt", 403, "file_uploads_disabled"],
      ["images-only.txt", 403, "file_uploads_except_images_disabled"],
      ["storage-full.txt", 403, "storage_limit_reached"],
      ["posting-denied.txt", 403, "posting_to_channel_denied"],
    ]) {
      const response = await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { filename, commandId: `policy-file-${remainingPolicyUploads.length}` },
      );
      remainingPolicyUploads.push({ response, expectedStatus, expectedCode });
    }
    check(
      "file upload: documented type/disable/storage/posting policies have useful public statuses",
      remainingPolicyUploads.every(({ response, expectedStatus, expectedCode }) =>
        hasError(response, expectedStatus) && response.json?.code === expectedCode
      ),
      JSON.stringify(remainingPolicyUploads.map(({ response }) => response.json)),
    );

    const completionPolicyUploads = [];
    for (const [filename, expectedStatus, expectedCode] of [
      ["invalid-channel-complete.txt", 400, "invalid_channel"],
      ["workspace-access-complete.txt", 403, "team_access_not_granted"],
      ["ekm-denied-complete.txt", 403, "ekm_access_denied"],
    ]) {
      const response = await multipartFilePost(
        harness.port,
        `/api/slack/messages/conversations/${CHANNEL}/files`,
        { filename, commandId: `completion-policy-file-${completionPolicyUploads.length}` },
      );
      completionPolicyUploads.push({ response, expectedStatus, expectedCode });
    }
    check(
      "file upload: documented completion input and workspace policies map to 400/403",
      completionPolicyUploads.every(({ response, expectedStatus, expectedCode }) =>
        hasError(response, expectedStatus) && response.json?.code === expectedCode
      ),
      JSON.stringify(completionPolicyUploads.map(({ response }) => response.json)),
    );

    const leakTargetsBeforeUnsafeUpload = mock.count("token-steal");
    const unsafeUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "unsafe-upload.txt", commandId: "unsafe-upload-url" },
    );
    const redirectedUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "redirect-upload.txt", commandId: "redirect-upload-url" },
    );
    check(
      "file upload: unsafe upload host and redirect fail closed without reaching the target",
      hasError(unsafeUpload, 502) &&
        hasError(redirectedUpload, 502) &&
        mock.count("token-steal") === leakTargetsBeforeUnsafeUpload,
      JSON.stringify({ unsafe: unsafeUpload.json, redirect: redirectedUpload.json }),
    );

    const non200TicketCallsBefore = mock.count("files.getUploadURLExternal");
    const non200RawCallsBefore = mock.calls.filter((call) =>
      call.method.startsWith(UPLOAD_PATH_PREFIX)
    ).length;
    const non200CompleteCallsBefore = mock.count("files.completeUploadExternal");
    const non200Upload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "non-200-success.txt", commandId: "non-200-upload" },
    );
    check(
      "file upload: a non-200 2xx raw response is not accepted as success",
      hasError(non200Upload, 502),
      JSON.stringify(non200Upload.json),
    );
    const repeatedNon200Upload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "non-200-success.txt", commandId: "non-200-upload" },
    );
    check(
      "file upload: a raw-stage failure releases the same command id for a fresh ticket and transfer",
      hasError(repeatedNon200Upload, 502) &&
        repeatedNon200Upload.json?.code !== "command_outcome_unknown" &&
        mock.count("files.getUploadURLExternal") === non200TicketCallsBefore + 2 &&
        mock.calls.filter((call) => call.method.startsWith(UPLOAD_PATH_PREFIX)).length ===
          non200RawCallsBefore + 2 &&
        mock.count("files.completeUploadExternal") === non200CompleteCallsBefore,
      JSON.stringify(repeatedNon200Upload.json),
    );

    const ambiguousCompleteCallsBefore = mock.count("files.completeUploadExternal");
    const ambiguousUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "ambiguous-complete.txt", commandId: "ambiguous-file-complete" },
    );
    const repeatedAmbiguousUpload = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "ambiguous-complete.txt", commandId: "ambiguous-file-complete" },
    );
    check(
      "file upload: ambiguous completion is never retried under the same command id",
      hasError(ambiguousUpload, 502) &&
        hasError(repeatedAmbiguousUpload, 409) &&
        repeatedAmbiguousUpload.json?.code === "command_outcome_unknown" &&
        mock.count("files.completeUploadExternal") === ambiguousCompleteCallsBefore + 1,
      JSON.stringify({ first: ambiguousUpload.json, repeat: repeatedAmbiguousUpload.json }),
    );
    check(
      "file upload: every public upload response hides tokens and private upload URLs",
      [
        rootUpload,
        repeatedRootUpload,
        threadUpload,
        missingUploadScope,
        policyUploadFailure,
        unsafeUpload,
        redirectedUpload,
        non200Upload,
        repeatedNon200Upload,
        ambiguousUpload,
        repeatedAmbiguousUpload,
      ].every((response) =>
        hasNoToken(response) &&
        !JSON.stringify(response).includes("upload/v1/") &&
        !JSON.stringify(response).includes("url_private")
      ),
    );

    const addReaction = await post(harness.port, "/api/slack/messages/reaction", {
      conversationId: CHANNEL,
      ts: ROOT_TS,
      name: "rocket",
      action: "add",
      commandId: "probe-reaction-add-1",
    });
    check("reaction: add returns 200", addReaction.status === 200, `status ${addReaction.status}`);
    check(
      "reaction: add has a normalized result",
      addReaction.json?.ok === true &&
        addReaction.json?.conversationId === CHANNEL &&
        addReaction.json?.ts === ROOT_TS &&
        addReaction.json?.action === "add" &&
        addReaction.json?.reaction?.name === "rocket",
      JSON.stringify(addReaction.json),
    );
    check(
      "reaction: add sends the exact Slack POST body",
      isExactSlackWrite(mock.last("reactions.add"), "reactions.add", {
        channel: CHANNEL,
        timestamp: ROOT_TS,
        name: "rocket",
      }),
      JSON.stringify(mock.last("reactions.add")),
    );

    const removeReaction = await post(harness.port, "/api/slack/messages/reaction", {
      conversationId: CHANNEL,
      ts: ROOT_TS,
      name: "rocket",
      action: "remove",
      commandId: "probe-reaction-remove-1",
    });
    check("reaction: remove returns 200", removeReaction.status === 200, `status ${removeReaction.status}`);
    check(
      "reaction: remove has a normalized result",
      removeReaction.json?.ok === true &&
        removeReaction.json?.conversationId === CHANNEL &&
        removeReaction.json?.ts === ROOT_TS &&
        removeReaction.json?.action === "remove" &&
        removeReaction.json?.reaction?.name === "rocket",
      JSON.stringify(removeReaction.json),
    );
    check(
      "reaction: remove sends the exact Slack POST body",
      isExactSlackWrite(mock.last("reactions.remove"), "reactions.remove", {
        channel: CHANNEL,
        timestamp: ROOT_TS,
        name: "rocket",
      }),
      JSON.stringify(mock.last("reactions.remove")),
    );

    // A mutation failure is intentionally ambiguous: it may have reached
    // Slack. The backend surfaces it but must not replay either HTTP failures
    // or a dropped connection automatically.
    const writesBeforeHttpFailure = mock.count("chat.postMessage");
    const httpFailure = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: HTTP_FAILURE_POST_TEXT, commandId: "probe-write-http-failure-1" },
    );
    check(
      "post: upstream 5xx surfaces a public failure",
      hasError(httpFailure, 503),
      JSON.stringify(httpFailure.json),
    );
    check(
      "post: upstream 5xx is never automatically retried",
      mock.count("chat.postMessage") === writesBeforeHttpFailure + 1,
      `chat.postMessage calls ${writesBeforeHttpFailure} → ${mock.count("chat.postMessage")}`,
    );
    const httpFailureRepeat = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: HTTP_FAILURE_POST_TEXT, commandId: "probe-write-http-failure-1" },
    );
    check(
      "post: ambiguous 5xx command is held instead of replayed",
      hasError(httpFailureRepeat, 409) &&
        httpFailureRepeat.json?.code === "command_outcome_unknown" &&
        mock.count("chat.postMessage") === writesBeforeHttpFailure + 1,
      JSON.stringify(httpFailureRepeat.json),
    );

    const writesBeforeTransportFailure = mock.count("chat.postMessage");
    const transportFailure = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: TRANSPORT_FAILURE_POST_TEXT, commandId: "probe-write-transport-failure-1" },
    );
    check(
      "post: dropped upstream connection surfaces a public failure",
      hasError(transportFailure, 502),
      JSON.stringify(transportFailure.json),
    );
    check(
      "post: dropped upstream connection is never automatically retried",
      mock.count("chat.postMessage") === writesBeforeTransportFailure + 1,
      `chat.postMessage calls ${writesBeforeTransportFailure} → ${mock.count("chat.postMessage")}`,
    );
    const transportFailureRepeat = await post(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/post`,
      { text: TRANSPORT_FAILURE_POST_TEXT, commandId: "probe-write-transport-failure-1" },
    );
    check(
      "post: ambiguous transport command is held instead of replayed",
      hasError(transportFailureRepeat, 409) &&
        transportFailureRepeat.json?.code === "command_outcome_unknown" &&
        mock.count("chat.postMessage") === writesBeforeTransportFailure + 1,
      JSON.stringify(transportFailureRepeat.json),
    );
    check(
      "writes: no token leakage",
      [
        missingPostCommand,
        malformedPostCommand,
        missingReactionCommand,
        rootPost,
        repeatedRootPost,
        threadPost,
        addReaction,
        removeReaction,
        httpFailure,
        transportFailure,
      ].every(hasNoToken),
    );

    const missingHistory = await get(
      harness.port,
      "/api/slack/messages/conversations/C0999MISS/history",
    );
    check("history: Slack channel_not_found maps to a public 404", hasError(missingHistory, 404), JSON.stringify(missingHistory.json));

    const invalidSlackCursor = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?cursor=unknown-cursor`,
    );
    check("history: Slack invalid_cursor maps to a public 400", hasError(invalidSlackCursor, 400), JSON.stringify(invalidSlackCursor.json));

    const missingThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/threads/1712345999.000999`,
    );
    check("thread: Slack thread_not_found maps to a public 404", hasError(missingThread, 404), JSON.stringify(missingThread.json));

    check(
      "Slack mock received the probe credential on API/file reads and no credential on raw uploads",
      mock.calls.every((call) =>
        call.method.startsWith("/upload/v1/")
          ? call.authorization === ""
          : call.method === "apps.connections.open"
            ? call.authorization === `Bearer ${SOCKET_APP_TOKEN}`
          : call.authorization === `Bearer ${TOKEN}`
      ),
      JSON.stringify(mock.calls.map((call) => ({ method: call.method, authorization: call.authorization }))),
    );
    check(
      "server logs do not contain either probe token",
      !harness.logs().includes(TOKEN) && !harness.logs().includes(SOCKET_APP_TOKEN),
    );

    // Let one old-token preview commit its headers and first chunk, reconnect,
    // then release a second chunk. The relay may retain the already-delivered
    // prefix, but it must reject every byte that arrives after the identity
    // switch instead of streaming old-workspace media under the new session.
    const delayedGate = mock.holdNextDelayedPreview();
    const delayedPreviewRoute =
      `/api/slack/messages/files/${DELAYED_FILE_ID}/preview?key=${encodeURIComponent(mediaKey)}`;
    const delayedPreviewStream = streamingGet(harness.port, delayedPreviewRoute);
    const delayedUpstreamStarted = await Promise.race([
      delayedGate.started.then(() => true),
      sleep(3_000).then(() => false),
    ]);
    const delayedFirstChunkObserved = await Promise.race([
      delayedPreviewStream.firstData.then(() => true),
      sleep(3_000).then(() => false),
    ]);
    const switchedDuringPreview = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { key: SECOND_TOKEN },
    );
    delayedGate.release();
    let delayedPreviewResult = await Promise.race([
      delayedPreviewStream.done,
      sleep(3_000).then(() => null),
    ]);
    if (!delayedPreviewResult) {
      delayedPreviewStream.abort();
      delayedPreviewResult = await delayedPreviewStream.done;
    }
    const delayedThumbnailCall = mock.calls.findLast(
      (call) => call.method === DELAYED_ORIGINAL_PATH,
    );
    check(
      "file preview: reconnect stops later chunks from the old identity",
      delayedUpstreamStarted &&
        delayedFirstChunkObserved &&
        switchedDuringPreview.status === 200 &&
        switchedDuringPreview.json?.viewer?.name === "Second Probe User" &&
        delayedPreviewResult.status === 200 &&
        delayedPreviewResult.bytes.equals(DELAYED_FILE_EARLY_BYTES) &&
        !delayedPreviewResult.bytes.includes(DELAYED_FILE_LATE_BYTES) &&
        delayedThumbnailCall?.authorization === `Bearer ${TOKEN}`,
      JSON.stringify({
        upstreamStarted: delayedUpstreamStarted,
        firstChunkObserved: delayedFirstChunkObserved,
        switchStatus: switchedDuringPreview.status,
        relayStatus: delayedPreviewResult.status,
        relayEvent: delayedPreviewResult.event,
        relayBytes: delayedPreviewResult.bytes.toString("utf8"),
        relayError: delayedPreviewResult.error,
      }),
    );

    const switchedMediaStatus = await get(harness.port, "/api/slack/messages/status");
    const callsBeforeOldPartitionPreview = mock.calls.length;
    const oldPartitionPreview = await get(harness.port, imagePreviewRoute);
    check(
      "file preview: changing credentials rotates the browser media partition",
      switchedMediaStatus.status === 200 &&
        /^[A-Za-z0-9_-]{43}$/.test(switchedMediaStatus.json?.mediaKey || "") &&
        switchedMediaStatus.json.mediaKey !== mediaKey,
      JSON.stringify({
        before: mediaKey,
        after: switchedMediaStatus.json?.mediaKey,
      }),
    );
    check(
      "file preview: the prior credential partition is rejected before Slack",
      hasError(oldPartitionPreview, 409) &&
        oldPartitionPreview.json?.code === "slack_media_key_changed" &&
        mock.calls.length === callsBeforeOldPartitionPreview,
      JSON.stringify(oldPartitionPreview.json),
    );

    // Re-validating the same token refreshes its scopes/status but is not an
    // identity change. Hold completion across that reconnect and require the
    // original command to finish and remain locally replayable.
    await harness.restart({ SLACK_API_TOKEN: TOKEN });
    const sameCredentialRestartStatus = await get(harness.port, "/api/slack/messages/status");
    check(
      "status: the same credential keeps its media partition across a server restart",
      sameCredentialRestartStatus.status === 200 &&
        sameCredentialRestartStatus.json?.mediaKey === mediaKey,
      JSON.stringify({
        before: mediaKey,
        after: sameCredentialRestartStatus.json?.mediaKey,
      }),
    );
    const imageReadsBeforeRestartRevalidation = mock.count(IMAGE_ORIGINAL_PATH);
    const imageBytesBeforeRestartRevalidation = mock.imagePreviewBytesServed();
    const restartRevalidatedImagePreview = await rawGet(
      harness.port,
      imagePreviewRoute,
      { "if-none-match": imagePreview.headers.etag },
    );
    check(
      "file preview: restart revalidation reuses unchanged browser bytes",
        restartRevalidatedImagePreview.status === 304 &&
        restartRevalidatedImagePreview.headers.etag === imagePreview.headers.etag &&
        restartRevalidatedImagePreview.bytes.length === 0 &&
        mock.count(IMAGE_ORIGINAL_PATH) === imageReadsBeforeRestartRevalidation + 1 &&
        mock.imagePreviewBytesServed() === imageBytesBeforeRestartRevalidation &&
        mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch === imagePreview.headers.etag,
      JSON.stringify({
        status: restartRevalidatedImagePreview.status,
        etag: restartRevalidatedImagePreview.headers.etag,
        bytes: restartRevalidatedImagePreview.bytes.length,
        rawReads: mock.count(IMAGE_ORIGINAL_PATH) - imageReadsBeforeRestartRevalidation,
        upstreamBytes:
          mock.imagePreviewBytesServed() - imageBytesBeforeRestartRevalidation,
        upstreamIfNoneMatch: mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch,
      }),
    );
    mock.setImageByteRevision(2);
    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });
    const changedPreviewStatus = await get(harness.port, "/api/slack/messages/status");
    const imageReadsBeforeChangedRevalidation = mock.count(IMAGE_ORIGINAL_PATH);
    const imageBytesBeforeChangedRevalidation = mock.imagePreviewBytesServed();
    const changedImagePreview = await rawGet(
      harness.port,
      imagePreviewRoute,
      { "if-none-match": imagePreview.headers.etag },
    );
    check(
      "file preview: changed bytes at the same URL fetch a new representation and validator",
      changedPreviewStatus.json?.mediaKey === mediaKey &&
        changedImagePreview.status === 200 &&
        changedImagePreview.bytes.equals(IMAGE_FILE_BYTES_REVISION_2) &&
        changedImagePreview.headers.etag === '"probe-image-v2"' &&
        mock.count(IMAGE_ORIGINAL_PATH) === imageReadsBeforeChangedRevalidation + 1 &&
        mock.imagePreviewBytesServed() - imageBytesBeforeChangedRevalidation ===
          IMAGE_FILE_BYTES_REVISION_2.length &&
        mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch === imagePreview.headers.etag,
      JSON.stringify({
        status: changedImagePreview.status,
        oldEtag: imagePreview.headers.etag,
        newEtag: changedImagePreview.headers.etag,
        rawReads: mock.count(IMAGE_ORIGINAL_PATH) - imageReadsBeforeChangedRevalidation,
        upstreamBytes:
          mock.imagePreviewBytesServed() - imageBytesBeforeChangedRevalidation,
        upstreamIfNoneMatch: mock.last(IMAGE_ORIGINAL_PATH)?.ifNoneMatch,
      }),
    );
    const sameIdentityCredentialSwitch = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { key: ROTATED_TOKEN },
    );
    const sameIdentityRotatedStatus = await get(harness.port, "/api/slack/messages/status");
    const callsBeforeSameIdentityOldPreview = mock.calls.length;
    const sameIdentityOldPreview = await get(harness.port, imagePreviewRoute);
    check(
      "status: a new credential rotates media even for the same workspace and viewer",
      sameIdentityCredentialSwitch.status === 200 &&
        sameIdentityRotatedStatus.status === 200 &&
        sameIdentityRotatedStatus.json?.workspace?.id === status.json?.workspace?.id &&
        sameIdentityRotatedStatus.json?.viewer?.id === status.json?.viewer?.id &&
        sameIdentityRotatedStatus.json?.mediaKey !== mediaKey,
      JSON.stringify({
        workspace: sameIdentityRotatedStatus.json?.workspace?.id,
        viewer: sameIdentityRotatedStatus.json?.viewer?.id,
        before: mediaKey,
        after: sameIdentityRotatedStatus.json?.mediaKey,
      }),
    );
    check(
      "file preview: same-identity credential rotation rejects the prior partition locally",
      hasError(sameIdentityOldPreview, 409) &&
        sameIdentityOldPreview.json?.code === "slack_media_key_changed" &&
        mock.calls.length === callsBeforeSameIdentityOldPreview,
      JSON.stringify(sameIdentityOldPreview.json),
    );

    await harness.restart({ SLACK_API_TOKEN: TOKEN });
    const restoredCredentialStatus = await get(harness.port, "/api/slack/messages/status");
    check(
      "status: restoring the original credential restores its persisted media partition",
      restoredCredentialStatus.status === 200 &&
        restoredCredentialStatus.json?.mediaKey === mediaKey,
      JSON.stringify({
        expected: mediaKey,
        actual: restoredCredentialStatus.json?.mediaKey,
      }),
    );
    const sameTokenCompletionGate = mock.holdNextUploadCompletion(TOKEN);
    const sameTokenCommandId = "same-token-completion-file";
    const sameTokenStagesBefore = {
      tickets: mock.count("files.getUploadURLExternal"),
      raw: mock.calls.filter((call) => call.method.startsWith(UPLOAD_PATH_PREFIX)).length,
      completions: mock.count("files.completeUploadExternal"),
    };
    const sameTokenUpload = multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "same-token-completion.txt", commandId: sameTokenCommandId },
    );
    await sameTokenCompletionGate.started;
    const sameTokenReconnect = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { key: TOKEN },
    );
    sameTokenCompletionGate.release();
    const sameTokenUploadResult = await sameTokenUpload;
    const sameTokenStagesAfterCompletion = {
      tickets: mock.count("files.getUploadURLExternal"),
      raw: mock.calls.filter((call) => call.method.startsWith(UPLOAD_PATH_PREFIX)).length,
      completions: mock.count("files.completeUploadExternal"),
    };
    const sameTokenReplay = await multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "same-token-completion.txt", commandId: sameTokenCommandId },
    );
    const sameTokenStagesAfterReplay = {
      tickets: mock.count("files.getUploadURLExternal"),
      raw: mock.calls.filter((call) => call.method.startsWith(UPLOAD_PATH_PREFIX)).length,
      completions: mock.count("files.completeUploadExternal"),
    };
    check(
      "file upload: same-token reconnect during completion preserves the successful identity-bound write",
      sameTokenReconnect.status === 200 &&
        sameTokenUploadResult.status === 201 &&
        sameTokenUploadResult.json?.files?.[0]?.name === "same-token-completion.txt" &&
        sameTokenStagesAfterCompletion.tickets === sameTokenStagesBefore.tickets + 1 &&
        sameTokenStagesAfterCompletion.raw === sameTokenStagesBefore.raw + 1 &&
        sameTokenStagesAfterCompletion.completions === sameTokenStagesBefore.completions + 1,
      JSON.stringify({ reconnect: sameTokenReconnect.json, upload: sameTokenUploadResult.json }),
    );
    check(
      "file upload: same-token reconnect preserves command dedupe after completion",
      sameTokenReplay.status === 201 &&
        isDeepStrictEqual(sameTokenReplay.json, sameTokenUploadResult.json) &&
        isDeepStrictEqual(sameTokenStagesAfterReplay, sameTokenStagesAfterCompletion),
      JSON.stringify({ replay: sameTokenReplay.json, stages: sameTokenStagesAfterReplay }),
    );

    // A Connect can replace the user token after a message transport has
    // started. The old request must reject rather than normalize workspace-B
    // data with workspace-A's viewer identity; the next request then resolves
    // B normally.
    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });
    await get(harness.port, "/api/slack/messages/status");

    const uploadRaceCallsStart = mock.calls.length;
    const heldOldUploadTicket = mock.holdNextUploadTicket(TOKEN);
    const oldIdentityUpload = multipartFilePost(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/files`,
      { filename: "identity-race.txt", commandId: "identity-race-file" },
    );
    await heldOldUploadTicket.started;
    const switchedDuringUpload = await post(harness.port, "/api/slack/notifications/connect", {
      key: SECOND_TOKEN,
    });
    heldOldUploadTicket.release();
    const oldIdentityUploadResult = await oldIdentityUpload;
    const uploadRaceCalls = mock.calls.slice(uploadRaceCallsStart);
    check(
      "file upload: Connect after ticket allocation prevents old bytes and completion",
      switchedDuringUpload.status === 200 &&
        hasError(oldIdentityUploadResult, 409) &&
        oldIdentityUploadResult.json?.code === "slack_identity_changed" &&
        uploadRaceCalls.filter((call) => call.method === "files.getUploadURLExternal").length === 1 &&
        !uploadRaceCalls.some((call) => call.method.startsWith("/upload/v1/")) &&
        !uploadRaceCalls.some((call) => call.method === "files.completeUploadExternal"),
      JSON.stringify({ response: oldIdentityUploadResult.json, calls: uploadRaceCalls.map((call) => call.method) }),
    );

    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });
    await get(harness.port, "/api/slack/messages/status");
    const directoryBeforeConnect = await get(harness.port, "/api/slack/messages/directory");
    const heldOldHistory = mock.holdNextHistory(TOKEN);
    const oldIdentityHistory = get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?fresh=1`,
    );
    await heldOldHistory.started;
    const switchedDuringHistory = await post(harness.port, "/api/slack/notifications/connect", {
      key: SECOND_TOKEN,
    });
    check(
      "history: Connect can replace credentials while a message read is in flight",
      switchedDuringHistory.status === 200 && switchedDuringHistory.json?.viewer?.name === "Second Probe User",
      JSON.stringify(switchedDuringHistory.json),
    );
    heldOldHistory.release();
    const oldIdentityHistoryResult = await oldIdentityHistory;
    check(
      "history: old-token in-flight data is rejected and enrichment stays on its captured token",
      hasError(oldIdentityHistoryResult, 409) &&
        oldIdentityHistoryResult.json?.code === "slack_identity_changed" &&
        mock.last("users.info")?.authorization === `Bearer ${TOKEN}`,
      JSON.stringify(oldIdentityHistoryResult.json),
    );
    const historyAfterInFlightConnect = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history?fresh=1`,
    );
    const switchedHistoryRoot = historyAfterInFlightConnect.json?.messages?.find((message) => message.ts === ROOT_TS);
    check(
      "history: next read after Connect uses the new viewer identity",
      historyAfterInFlightConnect.status === 200 &&
        switchedHistoryRoot?.reactions?.[0]?.mine === false &&
        mock.last("conversations.history")?.authorization === `Bearer ${SECOND_TOKEN}`,
      JSON.stringify(historyAfterInFlightConnect.json),
    );
    const switchedThreadState = await readPersistedSlackState();
    check(
      "identity: changing team/viewer clears the prior identity's tracked roots",
      switchedThreadState.activity?.identityKey === "T0123SECOND:U0123OTHER" &&
        !Object.keys(switchedThreadState.threads || {}).some((key) =>
          key.startsWith(`${TRACKED_CHANNEL}:`)
        ),
      JSON.stringify({
        identity: switchedThreadState.activity?.identityKey,
        threadKeys: Object.keys(switchedThreadState.threads || {}),
      }),
    );
    const directoryAfterConnect = await get(harness.port, "/api/slack/messages/directory");
    check(
      "directory: Connect clears the old workspace cache and binds the refill to the new token",
      directoryBeforeConnect.json?.users?.some((user) => user.displayName === "Probe User") &&
        !directoryBeforeConnect.json?.users?.some((user) => user.displayName === "Second Directory User") &&
        directoryAfterConnect.status === 200 &&
        directoryAfterConnect.json?.users?.some(
          (user) => user.displayName === "Second Directory User",
        ) &&
        directoryAfterConnect.json?.customEmojis?.some((emoji) => emoji.name === "second_party") &&
        mock.last("emoji.list")?.authorization === `Bearer ${SECOND_TOKEN}`,
      JSON.stringify(directoryAfterConnect.json),
    );
    check(
      "directory: credential-switch responses expose neither token",
      hasNoToken(directoryBeforeConnect) &&
        !JSON.stringify(directoryAfterConnect).includes(SECOND_TOKEN),
    );

    // The Connect flow can replace a token while a message-status auth.test is
    // still waiting. The stale result must be discarded; otherwise the new
    // workspace could inherit the old viewer id for reaction ownership.
    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });
    const heldOldAuth = mock.holdNextAuth(TOKEN);
    const staleStatus = get(harness.port, "/api/slack/messages/status");
    await heldOldAuth.started;
    const switchedConnection = await post(harness.port, "/api/slack/notifications/connect", {
      key: SECOND_TOKEN,
    });
    check(
      "status: Connect can switch credentials while an old auth request is in flight",
      switchedConnection.status === 200 && switchedConnection.json?.viewer?.name === "Second Probe User",
      JSON.stringify(switchedConnection.json),
    );
    heldOldAuth.release();
    const statusAfterCredentialRace = await staleStatus;
    check(
      "status: stale auth result is discarded in favor of the current credential",
      statusAfterCredentialRace.status === 200 &&
        statusAfterCredentialRace.json?.viewer?.id === "U0123OTHER" &&
        statusAfterCredentialRace.json?.workspace?.id === "T0123SECOND",
      JSON.stringify(statusAfterCredentialRace.json),
    );
    check(
      "status: a present OAuth grant list independently disables absent file scopes",
      statusAfterCredentialRace.status === 200 &&
        statusAfterCredentialRace.json?.capabilities?.files === false &&
        statusAfterCredentialRace.json?.capabilities?.fileUploads === false &&
        !JSON.stringify(statusAfterCredentialRace.json).includes("x-oauth-scopes") &&
        !JSON.stringify(statusAfterCredentialRace.json).includes("channels:history"),
      JSON.stringify(statusAfterCredentialRace.json),
    );
    const historyAfterCredentialRace = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history`,
    );
    const racedRoot = historyAfterCredentialRace.json?.messages?.find((message) => message.ts === ROOT_TS);
    check(
      "status: new-token reads use the new viewer for reaction ownership",
      historyAfterCredentialRace.status === 200 &&
        racedRoot?.reactions?.[0]?.mine === false &&
        mock.last("conversations.history")?.authorization === `Bearer ${SECOND_TOKEN}`,
      JSON.stringify(historyAfterCredentialRace.json),
    );
    check(
      "credential-switch responses do not leak either probe token",
      hasNoToken(statusAfterCredentialRace) &&
        !JSON.stringify(historyAfterCredentialRace).includes(SECOND_TOKEN),
    );

    // The legacy notification sweep has its own workspace-wide cache and name
    // enrichment. If Connect lands while an old users.info call is waiting, the
    // old workspace must neither refill that cache nor seed a peer name that the
    // retry under the new token can reuse.
    await harness.restart({}, { secrets: { "slack.userToken": TOKEN } });
    const heldLegacyUser = mock.holdNextUserInfo(TOKEN, "U0123ALIC");
    const staleLegacyNotifications = get(harness.port, "/api/slack/notifications");
    await heldLegacyUser.started;
    const switchedLegacyConnection = await post(
      harness.port,
      "/api/slack/notifications/connect",
      { key: SECOND_TOKEN },
    );
    heldLegacyUser.release();
    const legacyAfterCredentialRace = await staleLegacyNotifications;
    const legacyDm = legacyAfterCredentialRace.json?.notifications?.find(
      (notification) => notification.id === DIRECT_MESSAGE,
    );
    check(
      "legacy notifications discard old-token data and name enrichment after Connect",
      switchedLegacyConnection.status === 200 &&
        legacyAfterCredentialRace.status === 200 &&
        legacyAfterCredentialRace.json?.workspaceUrl === "https://second-probe.slack.test/" &&
        legacyDm?.title === "@Second Alice" &&
        legacyDm?.summary === "Hello @Second Alice" &&
        legacyDm?.ref?.conversationId === DIRECT_MESSAGE &&
        legacyDm?.ref?.threadTs === null &&
        legacyDm?.ref?.ts === legacyDm?.latestTs,
      JSON.stringify(legacyAfterCredentialRace.json),
    );
    const cachedLegacyAfterRace = await get(harness.port, "/api/slack/notifications");
    check(
      "legacy notification cache remains bound to the new identity",
      cachedLegacyAfterRace.json?.workspaceUrl === "https://second-probe.slack.test/" &&
        cachedLegacyAfterRace.json?.notifications?.find(
          (notification) => notification.id === DIRECT_MESSAGE,
        )?.title === "@Second Alice",
      JSON.stringify(cachedLegacyAfterRace.json),
    );
    const notificationSeededConversations = await get(
      harness.port,
      "/api/slack/messages/conversations?fresh=1",
    );
    check(
      "legacy notification history seeds the identity-scoped Messages activity index",
      notificationSeededConversations.json?.conversations?.find(
        (conversation) => conversation.id === DIRECT_MESSAGE,
      )?.knownActivityTs === legacyDm?.latestTs,
      JSON.stringify({
        expected: legacyDm?.latestTs,
        conversation: notificationSeededConversations.json?.conversations?.find(
          (conversation) => conversation.id === DIRECT_MESSAGE,
        ),
      }),
    );
    check(
      "legacy credential-race responses never expose either token",
      hasNoToken(legacyAfterCredentialRace) &&
        !JSON.stringify(cachedLegacyAfterRace).includes(SECOND_TOKEN),
    );

    // Reproduce the live shape that exposed starvation: one channel owns 42 of
    // 62 recent roots while the user's followed root lives in a two-root
    // channel below the global top 30. Stop before replacing the isolated state
    // so shutdown cannot overwrite this deterministic fixture.
    await harness.stop();
    const fairThreads = Object.fromEntries([
      ...FAIR_NOISY_ROOT_MESSAGES.map((root, index) => [
        `${FAIR_NOISY_CHANNEL}:${root.ts}`,
        {
          channel: FAIR_NOISY_CHANNEL,
          threadTs: root.ts,
          lastActivityTs: root.latest_reply,
          ...(index === FAIR_NOISY_ROOT_MESSAGES.length - 1
            ? { participantHint: true }
            : {}),
        },
      ]),
      [
        `${FAIR_TARGET_CHANNEL}:${FAIR_PARTICIPANT_ROOT_TS}`,
        {
          channel: FAIR_TARGET_CHANNEL,
          threadTs: FAIR_PARTICIPANT_ROOT_TS,
          lastActivityTs: FAIR_PARTICIPANT_ROOT_MESSAGE.latest_reply,
          participantHint: true,
        },
      ],
      [
        `${FAIR_TARGET_CHANNEL}:${FAIR_TARGET_OTHER_ROOT_TS}`,
        {
          channel: FAIR_TARGET_CHANNEL,
          threadTs: FAIR_TARGET_OTHER_ROOT_TS,
          lastActivityTs: FAIR_TARGET_OTHER_ROOT_MESSAGE.latest_reply,
        },
      ],
    ]);
    fs.writeFileSync(
      slackStatePath,
      `${JSON.stringify({
        version: 3,
        dismissed: {},
        mentionsOnly: {},
        threads: fairThreads,
      }, null, 2)}\n`,
    );
    await harness.start({ SLACK_API_TOKEN: TOKEN });

    const fairCallsStart = mock.calls.length;
    const fairFirst = await get(
      harness.port,
      "/api/slack/messages/threads?limit=30&fresh=1",
    );
    const fairFirstKeys = new Set(
      (fairFirst.json?.threads || []).map(
        (item) => `${item.conversationId}:${item.threadTs}`,
      ),
    );
    check(
      "recent threads: fair metadata rounds include the older two-root channel without Slack probes",
      fairFirst.status === 200 &&
        fairFirstKeys.size === 30 &&
        mock.calls.slice(fairCallsStart).every(
          (call) => call.method !== "conversations.replies",
        ) &&
        fairFirstKeys.has(`${FAIR_TARGET_CHANNEL}:${FAIR_PARTICIPANT_ROOT_TS}`) &&
        fairFirstKeys.has(`${FAIR_TARGET_CHANNEL}:${FAIR_TARGET_OTHER_ROOT_TS}`) &&
        fairFirst.json?.threads?.some(
          (item) =>
            item.conversationId === FAIR_TARGET_CHANNEL &&
            item.threadTs === FAIR_PARTICIPANT_ROOT_TS &&
            item.participantHint === true &&
            item.metadataOnly === true,
        ),
      JSON.stringify({
        replies: mock.calls.slice(fairCallsStart).filter(
          (call) => call.method === "conversations.replies",
        ).length,
        targetMetadata: [...fairFirstKeys].filter(
          (key) => key.startsWith(`${FAIR_TARGET_CHANNEL}:`),
        ),
      }),
    );
    check(
      "recent threads: participant priority reaches an old noisy-channel root before newer generic roots",
      fairFirstKeys.has(
        `${FAIR_NOISY_CHANNEL}:${FAIR_NOISY_ROOT_MESSAGES.at(-1).ts}`,
      ),
      JSON.stringify([...fairFirstKeys].filter((key) => key.startsWith(`${FAIR_NOISY_CHANNEL}:`))),
    );
    const adoptedV3State = await readPersistedSlackState();
    check(
      "recent threads: ownerless v3 roots are adopted once by the first verified identity",
      adoptedV3State.version === 6 &&
        adoptedV3State.activity?.identityKey === "T0123PROBE:U0123SELF" &&
        Boolean(
          adoptedV3State.threads?.[
            `${FAIR_TARGET_CHANNEL}:${FAIR_PARTICIPANT_ROOT_TS}`
          ],
        ),
      JSON.stringify({
        version: adoptedV3State.version,
        identity: adoptedV3State.activity?.identityKey,
        threadCount: Object.keys(adoptedV3State.threads || {}).length,
      }),
    );

    const fairSecondCallsStart = mock.calls.length;
    const fairSecond = await get(
      harness.port,
      "/api/slack/messages/threads?limit=30&fresh=1",
    );
    const fairSecondKeys = new Set(
      (fairSecond.json?.threads || []).map(
        (item) => `${item.conversationId}:${item.threadTs}`,
      ),
    );
    check(
      "recent threads: weak per-channel metadata rotates without replies fan-out",
      new Set([...fairFirstKeys, ...fairSecondKeys]).size > fairFirstKeys.size &&
        mock.calls.slice(fairSecondCallsStart).every(
          (call) => call.method !== "conversations.replies",
        ),
      JSON.stringify({ first: fairFirstKeys.size, union: new Set([...fairFirstKeys, ...fairSecondKeys]).size }),
    );

    // Exercise scope-header compatibility and parser bounds on cold processes so
    // no earlier status cache can mask a changed mock response. Restore the
    // realistic default grants even if a restart or assertion throws.
    try {
      mock.setOauthScopesHeader(TOKEN, null);
      await harness.restart({ SLACK_API_TOKEN: TOKEN });
      const omittedScopeHeaderStatus = await get(
        harness.port,
        "/api/slack/messages/status",
      );
      check(
        "status scopes: an omitted x-oauth-scopes header preserves optimistic file capability",
        omittedScopeHeaderStatus.status === 200 &&
          omittedScopeHeaderStatus.json?.capabilities?.files === true &&
          omittedScopeHeaderStatus.json?.capabilities?.fileUploads === true,
        JSON.stringify(omittedScopeHeaderStatus.json),
      );
      check(
        "status scopes: an omitted grant header reports read-sync capability as unknown",
        isDeepStrictEqual(omittedScopeHeaderStatus.json?.capabilities?.readSync, {
          known: false,
          channel: null,
          privateChannel: null,
          im: null,
          mpim: null,
        }),
        JSON.stringify(omittedScopeHeaderStatus.json?.capabilities?.readSync),
      );

      mock.setOauthScopesHeader(TOKEN, "files:read");
      await harness.restart({ SLACK_API_TOKEN: TOKEN });
      const readOnlyFileStatus = await get(harness.port, "/api/slack/messages/status");
      check(
        "status scopes: files:read does not imply files:write upload capability",
        readOnlyFileStatus.status === 200 &&
          readOnlyFileStatus.json?.capabilities?.files === true &&
          readOnlyFileStatus.json?.capabilities?.fileUploads === false,
        JSON.stringify(readOnlyFileStatus.json),
      );
      check(
        "status scopes: an explicit partial grant list fails every read-sync type closed",
        isDeepStrictEqual(readOnlyFileStatus.json?.capabilities?.readSync, {
          known: true,
          channel: false,
          privateChannel: false,
          im: false,
          mpim: false,
        }),
        JSON.stringify(readOnlyFileStatus.json?.capabilities?.readSync),
      );

      mock.setOauthScopesHeader(TOKEN, "files:write");
      await harness.restart({ SLACK_API_TOKEN: TOKEN });
      const writeOnlyFileStatus = await get(harness.port, "/api/slack/messages/status");
      check(
        "status scopes: files:write does not imply private preview capability",
        writeOnlyFileStatus.status === 200 &&
          writeOnlyFileStatus.json?.capabilities?.files === false &&
          writeOnlyFileStatus.json?.capabilities?.fileUploads === true,
        JSON.stringify(writeOnlyFileStatus.json),
      );

      const overflowScopeHeader = [
        "files:read",
        ...Array.from({ length: 256 }, (_, index) => `probe_scope_${index}:read`),
      ].join(",");
      mock.setOauthScopesHeader(TOKEN, overflowScopeHeader);
      await harness.restart({ SLACK_API_TOKEN: TOKEN });
      const overflowScopeHeaderStatus = await get(
        harness.port,
        "/api/slack/messages/status",
      );
      check(
        "status scopes: more than 256 entries fail closed even when files:read is present",
        overflowScopeHeaderStatus.status === 200 &&
          overflowScopeHeaderStatus.json?.capabilities?.files === false &&
          overflowScopeHeaderStatus.json?.capabilities?.fileUploads === false,
        JSON.stringify(overflowScopeHeaderStatus.json),
      );

      // Semicolon is legal in an HTTP field value but not in a Slack OAuth scope,
      // so this reaches the application parser without asking Node to emit an
      // illegal control character.
      mock.setOauthScopesHeader(TOKEN, "files:read;channels:read");
      await harness.restart({ SLACK_API_TOKEN: TOKEN });
      const unusableScopeHeaderStatus = await get(
        harness.port,
        "/api/slack/messages/status",
      );
      check(
        "status scopes: a present syntactically unusable grant list fails closed",
        unusableScopeHeaderStatus.status === 200 &&
          unusableScopeHeaderStatus.json?.capabilities?.files === false &&
          unusableScopeHeaderStatus.json?.capabilities?.fileUploads === false,
        JSON.stringify(unusableScopeHeaderStatus.json),
      );
    } finally {
      mock.resetOauthScopesHeaders();
    }

    // A plain reply may be omitted from a DM's conversations.history response.
    // It still belongs to the thread card only: emitting a parent DM
    // card for the same timestamp leaves an indistinguishable card behind after
    // `,u` opens and acknowledges the thread (the 2026-08-03 regression). Start
    // from a cold registry with no Socket event: conversations.info.latest's
    // thread_ts must seed and force-probe the root in this same correctness read
    // (the 2026-08-13 stolen-Socket-event incident).
    mock.setDirectThreadReplyOnly(true);
    await harness.restart({
      SLACK_API_TOKEN: TOKEN,
      REPORT_VIEWER_NOTIF: "1",
      REPORT_VIEWER_NOTIF_OS: "0",
    });
    const untrackedDirectThreadNotifications = await get(
      harness.port,
      "/api/slack/notifications",
    );
    const untrackedUnifiedNotifications = await get(
      harness.port,
      "/api/notifications?source=slack",
    );
    const recoveredDirectThreadNotificationIds =
      (untrackedDirectThreadNotifications.json?.notifications || [])
        .filter((item) => item.ref?.conversationId === DIRECT_MESSAGE)
        .map((item) => item.id);
    check(
      "notifications: REST recovers an untracked DM thread reply missed by Socket Mode",
      isDeepStrictEqual(recoveredDirectThreadNotificationIds, [
        `${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}`,
      ]) &&
        untrackedUnifiedNotifications.json?.notifications?.some(
          (item) =>
            item.id === `slack:${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}` &&
            item.state === "unread",
        ) &&
        !untrackedUnifiedNotifications.json?.notifications?.some(
          (item) => item.id === `slack:${DIRECT_MESSAGE}`,
        ),
      JSON.stringify({
        legacy: recoveredDirectThreadNotificationIds,
        unified: untrackedUnifiedNotifications.json?.notifications,
      }),
    );
    const directThread = await get(
      harness.port,
      `/api/slack/messages/conversations/${DIRECT_MESSAGE}/threads/${DIRECT_THREAD_ROOT_TS}`,
    );
    const directThreadFollow = await post(
      harness.port,
      "/api/slack/notifications/thread",
      {
        conversationId: DIRECT_MESSAGE,
        threadTs: DIRECT_THREAD_ROOT_TS,
        name: "Direct-message thread",
        followed: true,
      },
    );
    const directThreadNotifications = await get(
      harness.port,
      "/api/slack/notifications",
    );
    const ownedUnifiedNotifications = await get(
      harness.port,
      "/api/notifications?source=slack",
    );
    const directThreadNotificationIds = (directThreadNotifications.json?.notifications || [])
      .filter((item) => item.ref?.conversationId === DIRECT_MESSAGE)
      .map((item) => item.id);
    check(
      "notifications: an ordinary DM reply produces only its thread card, never a duplicate parent card",
      directThread.status === 200 && directThreadFollow.status === 200 &&
        directThread.json?.messages?.some(
          (message) => message.ts === DIRECT_THREAD_REPLY_TS,
        ) &&
        isDeepStrictEqual(directThreadNotificationIds, [
          `${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}`,
        ]) &&
        !ownedUnifiedNotifications.json?.notifications?.some(
          (item) => item.id === `slack:${DIRECT_MESSAGE}`,
        ) &&
        ownedUnifiedNotifications.json?.notifications?.some(
          (item) =>
            item.id === `slack:${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}` &&
            item.state === "unread",
        ),
      JSON.stringify({
        thread: directThread.json,
        ids: directThreadNotificationIds,
        unified: ownedUnifiedNotifications.json?.notifications,
      }),
    );
    const directThreadRead = await post(
      harness.port,
      `/api/slack/messages/conversations/${DIRECT_MESSAGE}/read`,
      {
        throughTs: DIRECT_THREAD_REPLY_TS,
        threadTs: DIRECT_THREAD_ROOT_TS,
        identityKey: "T0123PROBE:U0123SELF",
      },
    );
    const directThreadNotificationsAfterRead = await get(
      harness.port,
      "/api/slack/notifications",
    );
    const unifiedNotificationsAfterRead = await get(
      harness.port,
      "/api/notifications?source=slack",
    );
    const directThreadIdsAfterRead =
      (directThreadNotificationsAfterRead.json?.notifications || [])
        .filter((item) => item.ref?.conversationId === DIRECT_MESSAGE)
        .map((item) => item.id);
    const directThreadReadState = await readPersistedSlackState();
    check(
      "notifications: the thread read receipt used by `,u` clears the reply with no parent left behind",
      directThreadRead.status === 200 &&
        directThreadRead.json?.notificationId ===
          `${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}` &&
        directThreadRead.json?.local?.ok === true &&
        directThreadRead.json?.local?.unified?.changed === true &&
        directThreadRead.json?.local?.parent?.changed === true &&
        directThreadReadState.dismissed?.[DIRECT_MESSAGE] ===
          Number.parseFloat(DIRECT_THREAD_REPLY_TS) &&
        unifiedNotificationsAfterRead.json?.notifications?.some(
          (item) =>
            item.id === `slack:${DIRECT_MESSAGE}:${DIRECT_THREAD_ROOT_TS}` &&
            item.state === "dismissed",
        ) &&
        isDeepStrictEqual(directThreadIdsAfterRead, []),
      JSON.stringify({
        read: directThreadRead.json,
        ids: directThreadIdsAfterRead,
        dismissed: directThreadReadState.dismissed,
        unified: unifiedNotificationsAfterRead.json?.notifications,
      }),
    );
    await post(
      harness.port,
      "/api/slack/notifications/thread",
      {
        conversationId: DIRECT_MESSAGE,
        threadTs: DIRECT_THREAD_ROOT_TS,
        name: "Direct-message thread",
        followed: false,
      },
    );
    mock.setDirectThreadReplyOnly(false);

    // --- per-channel notification levels -------------------------------------
    // Levels are server state and gate the notification cards. This runs LAST
    // because reading /api/slack/notifications drives the unread sweep, which
    // would perturb the exact conversations.history call counts asserted above.
    await harness.restart({ SLACK_API_TOKEN: TOKEN });

    // Baseline BEFORE the read, or the assertion below is `x === x`.
    const levelReadCalls = mock.calls.length;
    const levelsBefore = await get(harness.port, "/api/slack/notifications/channels");
    check(
      "levels: the read endpoint reports the four levels and no demotions yet",
      levelsBefore.status === 200 &&
        isDeepStrictEqual(levelsBefore.json?.levels, [
          "all",
          "mentions-broadcasts",
          "mentions",
          "muted",
        ]) &&
        isDeepStrictEqual(levelsBefore.json?.channels, []),
      JSON.stringify(levelsBefore.json),
    );
    check(
      "levels: reading them makes no Slack calls at all",
      mock.calls.length === levelReadCalls,
      `Slack calls ${levelReadCalls} -> ${mock.calls.length}`,
    );

    const defaultNotifs = await get(harness.port, "/api/slack/notifications");
    const defaultChannelCard = (defaultNotifs.json?.notifications || []).find(
      (item) => item.id === CHANNEL,
    );
    check(
      "levels: a channel at the every-message default produces a card reporting level 'all'",
      defaultNotifs.status === 200 && Boolean(defaultChannelCard) &&
        defaultChannelCard.level === "all" &&
        // The legacy 2-value alias rides along for a tab on older frontend code.
        defaultChannelCard.mode === "all" &&
        typeof defaultChannelCard.unreadCount === "number",
      JSON.stringify({ level: defaultChannelCard?.level, mode: defaultChannelCard?.mode }),
    );

    const badLevel = await post(harness.port, "/api/slack/notifications/mode", {
      id: CHANNEL,
      level: "mute",
    });
    const missingId = await post(harness.port, "/api/slack/notifications/mode", {
      level: "muted",
    });
    // The /api/slack/notifications family answers the envelope too (4.5b),
    // its message kept and the code invalid_request.
    check(
      "levels: an unknown level and a missing id are both rejected",
      hasError(badLevel, 400) && badLevel.json.code === "invalid_request" &&
        hasError(missingId, 400) && missingId.json.code === "invalid_request" &&
        badLevel.json.error.includes("'muted'"),
      JSON.stringify({ badLevel: badLevel.json, missingId: missingId.json }),
    );

    const muteWrite = await post(harness.port, "/api/slack/notifications/mode", {
      id: CHANNEL,
      name: "general",
      level: "muted",
    });
    const mutedState = await readPersistedSlackState();
    check(
      "levels: muting persists at v6 under `channels`, with the legacy alias beside it",
      muteWrite.status === 200 && muteWrite.json?.level === "muted" &&
        mutedState.version === 6 &&
        isDeepStrictEqual(mutedState.channels?.[CHANNEL], { name: "general", level: "muted" }) &&
        mutedState.mentionsOnly?.[CHANNEL] === "general",
      JSON.stringify({ channels: mutedState.channels, mentionsOnly: mutedState.mentionsOnly }),
    );

    const mutedNotifs = await get(harness.port, "/api/slack/notifications");
    check(
      "levels: a muted channel produces no card, and is listed so it can be restored",
      !(mutedNotifs.json?.notifications || []).some((item) => item.id === CHANNEL) &&
        (mutedNotifs.json?.channels || []).some(
          (item) => item.id === CHANNEL && item.level === "muted" && item.name === "general",
        ),
      JSON.stringify({
        ids: (mutedNotifs.json?.notifications || []).map((item) => item.id),
        channels: mutedNotifs.json?.channels,
      }),
    );

    const legacyWrite = await post(harness.port, "/api/slack/notifications/mode", {
      id: CHANNEL,
      mode: "mentions",
    });
    const legacyState = await readPersistedSlackState();
    check(
      "levels: a legacy `mode: mentions` body still lands, as mentions-broadcasts",
      legacyWrite.status === 200 && legacyWrite.json?.level === "mentions-broadcasts" &&
        legacyState.channels?.[CHANNEL]?.level === "mentions-broadcasts" &&
        // An empty name preserves the stored one.
        legacyState.channels?.[CHANNEL]?.name === "general",
      JSON.stringify(legacyState.channels),
    );

    const restoreWrite = await post(harness.port, "/api/slack/notifications/mode", {
      id: CHANNEL,
      level: "all",
    });
    const restoredState = await readPersistedSlackState();
    check(
      "levels: restoring the default deletes the entry, so 'present' means 'user changed it'",
      restoreWrite.status === 200 &&
        restoredState.channels?.[CHANNEL] === undefined &&
        restoredState.mentionsOnly?.[CHANNEL] === undefined,
      JSON.stringify({ channels: restoredState.channels, mentionsOnly: restoredState.mentionsOnly }),
    );
    const restoredNotifs = await get(harness.port, "/api/slack/notifications");
    check(
      "levels: the restored channel's card comes back",
      (restoredNotifs.json?.notifications || []).some((item) => item.id === CHANNEL),
      JSON.stringify((restoredNotifs.json?.notifications || []).map((item) => item.id)),
    );

    // A v5 state file predates the level split. Its `mentionsOnly` demotions must
    // survive a restart as mentions-broadcasts — byte-exactly the old gate — and
    // be rewritten at v6.
    await harness.stop();
    fs.writeFileSync(
      slackStatePath,
      `${JSON.stringify(
        {
          version: 5,
          dismissed: {},
          mentionsOnly: { [CHANNEL]: "general", [PRIVATE_CHANNEL]: "private-probe" },
          threads: {},
        },
        null,
        2,
      )}\n`,
    );
    await harness.start({ SLACK_API_TOKEN: TOKEN });
    const migratedLevels = await get(harness.port, "/api/slack/notifications/channels");
    check(
      "levels: a v5 file migrates both demotions to mentions-broadcasts",
      migratedLevels.status === 200 &&
        (migratedLevels.json?.channels || []).every(
          (item) => item.level === "mentions-broadcasts",
        ) &&
        (migratedLevels.json?.channels || []).length === 2,
      JSON.stringify(migratedLevels.json?.channels),
    );
    // Force a save so the rewrite is observable.
    await post(harness.port, "/api/slack/notifications/mode", {
      id: PRIVATE_CHANNEL,
      level: "mentions",
    });
    const migratedFile = await readPersistedSlackState();
    check(
      "levels: the migrated file is rewritten at v6 with both keys in agreement",
      migratedFile.version === 6 &&
        migratedFile.channels?.[CHANNEL]?.level === "mentions-broadcasts" &&
        migratedFile.channels?.[PRIVATE_CHANNEL]?.level === "mentions" &&
        migratedFile.mentionsOnly?.[CHANNEL] === "general" &&
        migratedFile.mentionsOnly?.[PRIVATE_CHANNEL] === "private-probe",
      JSON.stringify({
        version: migratedFile.version,
        channels: migratedFile.channels,
        mentionsOnly: migratedFile.mentionsOnly,
      }),
    );
    const migratedNotifs = await get(harness.port, "/api/slack/notifications");
    check(
      "levels: the migrated channel now needs a mention, so its plain-unread card is gone",
      !(migratedNotifs.json?.notifications || []).some((item) => item.id === CHANNEL),
      JSON.stringify((migratedNotifs.json?.notifications || []).map((item) => item.id)),
    );
    check("levels: no token leakage", hasNoToken(migratedNotifs) && hasNoToken(migratedLevels));

    // --- joined-channel directory (the widget's "Mute channels…" picker) ------
    // Every joined channel, so a level can be set before a channel ever produces
    // a card: channels only (a level never lands on a DM), sorted by name, from a
    // channels-only users.conversations walk that a minute-long cache makes free
    // to repeat.
    const directoryWalksBefore = mock.count("users.conversations");
    const channelDirectory = await get(harness.port, "/api/slack/notifications/channel-directory");
    const directoryWalk = mock.calls
      .filter((call) => call.method === "users.conversations")
      .slice(directoryWalksBefore);
    check(
      "channel directory: lists every joined channel (public and private), never a DM, sorted by name",
      channelDirectory.status === 200 &&
        isDeepStrictEqual(channelDirectory.json, {
          channels: [
            { id: CHANNEL, name: "general", isPrivate: false },
            { id: PRIVATE_CHANNEL, name: "private-probe", isPrivate: true },
          ],
          complete: true,
        }),
      JSON.stringify(channelDirectory.json),
    );
    check(
      "channel directory: walks every page of a channels-only users.conversations listing",
      directoryWalk.length === 2 &&
        directoryWalk.every((call) =>
          call.query?.types === "public_channel,private_channel" &&
          call.query?.exclude_archived === "true") &&
        directoryWalk[1].query?.cursor === CONVERSATION_CURSOR,
      JSON.stringify(directoryWalk.map((call) => call.query)),
    );
    const directoryCallsBeforeRepeat = mock.calls.length;
    const repeatedDirectory = await get(harness.port, "/api/slack/notifications/channel-directory");
    check(
      "channel directory: a repeat read inside the cache window makes no Slack call",
      repeatedDirectory.status === 200 &&
        isDeepStrictEqual(repeatedDirectory.json, channelDirectory.json) &&
        mock.calls.length === directoryCallsBeforeRepeat,
      `Slack calls ${directoryCallsBeforeRepeat} -> ${mock.calls.length}`,
    );
    check(
      "channel directory: no token leakage",
      hasNoToken(channelDirectory) && hasNoToken(repeatedDirectory),
    );

    // --- durable Slack names --------------------------------------------------
    // Names the shared directory learns are kept in an identity-scoped, 0600
    // state file and restored as STALE entries on the next boot, so a restart
    // shows "@Alice" while users.info is still refreshing. A different owner
    // never inherits them. Runs after the levels block: it restarts twice.
    const namesPath = path.join(harness.stateDir, "slack-user-names.json");
    const readNamesFile = () => {
      const text = fs.readFileSync(namesPath, "utf8");
      return { text, json: JSON.parse(text), mode: fs.statSync(namesPath).mode & 0o777 };
    };
    const noProbeToken = (text) => ![TOKEN, SECOND_TOKEN, ROTATED_TOKEN].some((token) => text.includes(token));
    const findDm = (response) =>
      response.json?.conversations?.find((conversation) => conversation.id === DIRECT_MESSAGE);

    await harness.restart({ SLACK_API_TOKEN: TOKEN });
    const namesStatus = await get(harness.port, "/api/slack/messages/status");
    const namesLearned = await get(harness.port, "/api/slack/messages/conversations?fresh=1");
    check(
      "names: the first owner learns the direct-message peer",
      namesStatus.status === 200 && findDm(namesLearned)?.title === "@Alice",
      JSON.stringify(findDm(namesLearned)),
    );

    // SIGTERM flushes the debounced save; the file must already exist and be
    // scoped to the confirmed owner before the next boot reads it.
    await harness.restart({ SLACK_API_TOKEN: TOKEN });
    const ownerNames = readNamesFile();
    check(
      "names: shutdown persists an owner-scoped, private name file without credentials",
      ownerNames.json.version === 1 &&
        ownerNames.json.identityKey === "T0123PROBE:U0123SELF" &&
        ownerNames.json.users?.U0123ALIC?.d === "Alice" &&
        ownerNames.mode === 0o600 &&
        noProbeToken(ownerNames.text),
      JSON.stringify({ mode: ownerNames.mode.toString(8), json: ownerNames.json }),
    );
    // No status call first: the boot restore alone must name the peer.
    const heldOwnerName = mock.holdNextUserInfo(TOKEN, "U0123ALIC");
    const restoredConversations = await get(harness.port, "/api/slack/messages/conversations");
    const restoredHistory = await get(
      harness.port,
      `/api/slack/messages/conversations/${CHANNEL}/history`,
    );
    const ownerRefreshAttempted = await Promise.race([
      heldOwnerName.started.then(() => true),
      sleep(3_000).then(() => false),
    ]);
    heldOwnerName.release();
    check(
      "names: after a restart the remembered DM title shows while users.info is pending",
      findDm(restoredConversations)?.title === "@Alice" && ownerRefreshAttempted,
      JSON.stringify({ dm: findDm(restoredConversations), ownerRefreshAttempted }),
    );
    const restoredAliceAuthors = (restoredHistory.json?.messages || []).filter(
      (message) => message.author?.id === "U0123ALIC",
    );
    check(
      "names: remembered authors are named (not their handle) before users.info answers",
      restoredHistory.status === 200 &&
        restoredAliceAuthors.length > 0 &&
        restoredAliceAuthors.every((message) => message.author.name === "Alice"),
      JSON.stringify(restoredAliceAuthors.map((message) => message.author)),
    );

    // Another credential's owner must start from nothing: its own users.info is
    // held, so an inherited name would be the only way to show "@Alice".
    await harness.restart({ SLACK_API_TOKEN: SECOND_TOKEN });
    const heldOtherName = mock.holdNextUserInfo(SECOND_TOKEN, "U0123ALIC");
    const otherConversations = await get(harness.port, "/api/slack/messages/conversations");
    heldOtherName.release();
    check(
      "names: a different owner does not inherit the remembered names",
      otherConversations.status === 200 &&
        findDm(otherConversations) &&
        findDm(otherConversations).title !== "@Alice",
      JSON.stringify(findDm(otherConversations)),
    );
    await harness.stop();
    const otherNames = readNamesFile();
    check(
      "names: the file is rewritten for the new owner and drops the old owner's names",
      otherNames.json.identityKey === "T0123SECOND:U0123OTHER" &&
        !Object.values(otherNames.json.users || {}).some((entry) => entry.d === "Alice") &&
        otherNames.mode === 0o600 &&
        noProbeToken(otherNames.text),
      JSON.stringify({ mode: otherNames.mode.toString(8), json: otherNames.json }),
    );
  }

  // server.js hands the message service its own app id, read off the Socket
  // Mode token (the mock never arms a socket, so the token stays set): the
  // viewer's sends through that app read unlabeled, another person's do not.
  // Last, on its own restart — an unsafe-target restart blanks the token, and
  // an earlier read would persist state later fixtures overwrite.
  mock.setSocketOpenTarget(null);
  await harness.restart({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    SLACK_API_TOKEN: TOKEN,
    SLACK_APP_TOKEN: SOCKET_APP_TOKEN,
  });
  const ownAppStatus = await get(harness.port, "/api/slack/messages/status");
  const ownAppHistory = await get(harness.port, `/api/slack/messages/conversations/${CHANNEL}/history`);
  const ownAppMarks = Object.fromEntries((ownAppHistory.json?.messages || [])
    .filter((message) => [NEWER_HISTORY_MESSAGE.ts, HARVEST_ROOT_MESSAGE.ts].includes(message.ts))
    .map((message) => [message.ts === NEWER_HISTORY_MESSAGE.ts ? "viewer" : "alice", message.sentVia]));
  check(
    "history: the viewer's sends through the app token's app read unlabeled; another person's stay labeled",
    ownAppStatus.json?.viewer?.id === "U0123SELF" && ownAppHistory.status === 200 &&
      ownAppMarks.viewer === null && ownAppMarks.alice?.appId === "A0PROBEAPP" && ownAppMarks.alice?.name === null,
    JSON.stringify({ viewer: ownAppStatus.json?.viewer, status: ownAppHistory.status, ownAppMarks }),
  );
} finally {
  await harness.shutdown();
  await mock.close();
}

finish("probe-slack-messages");
