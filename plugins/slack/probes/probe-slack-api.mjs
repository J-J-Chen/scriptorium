#!/usr/bin/env node
// Focused, network-free contract probe for slack-api.js raw file reads.
// The higher-level Slack message probe covers the HTTP preview route; this
// one keeps the conditional-request and redirect security boundary visible.

import { createSlackApiClient, SlackApiError } from "../server/slack-api.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

function slackTestUrl(url) {
  return ["files.slack.test", "cdn.slack.test"].includes(url.hostname);
}

// A read retry shares one deadline signal. The old per-attempt timeout let one
// nominal 12s route occupy the backend for ~24s, past the browser's 20s bound.
const retrySignals = [];
const retryClient = createSlackApiClient({
  baseUrl: "https://slack.test",
  timeoutMs: 1_000,
  fetchImpl: async (_url, options) => {
    retrySignals.push(options.signal);
    if (retrySignals.length === 1) throw new Error("connection reset");
    return Response.json({ ok: true, value: "retried" });
  },
});
const retryPayload = await retryClient.get("conversations.history", "probe-token");
check(
  "JSON GET retries a quick transport failure once",
  retryPayload.value === "retried" && retrySignals.length === 2,
);
check(
  "JSON GET retry shares one overall deadline signal",
  retrySignals[0] === retrySignals[1],
);

let abortCalls = 0;
const abortClient = createSlackApiClient({
  baseUrl: "https://slack.test",
  timeoutMs: 1_000,
  fetchImpl: async (_url, options) => {
    abortCalls += 1;
    return new Promise((_resolve, reject) => {
      if (options.signal.aborted) {
        reject(options.signal.reason);
        return;
      }
      options.signal.addEventListener("abort", () => reject(options.signal.reason), {
        once: true,
      });
    });
  },
});
const callerAbort = new AbortController();
const callerReason = new Error("route closed");
const abortedRead = abortClient
  .get("conversations.replies", "probe-token", {}, { signal: callerAbort.signal })
  .catch((error) => error);
await Promise.resolve();
callerAbort.abort(callerReason);
const abortedReadError = await abortedRead;
check(
  "caller abort stops a JSON GET without retrying",
  abortedReadError instanceof SlackApiError &&
    abortedReadError.cause === callerReason &&
    abortCalls === 1,
  `${abortedReadError?.name || "no error"}; ${abortCalls} call(s)`,
);

const argumentClient = createSlackApiClient({
  baseUrl: "https://slack.test",
  timeoutMs: 1_000,
  fetchImpl: async () => Response.json({
    ok: false,
    error: "invalid_arguments",
    response_metadata: {
      messages: [
        "[ERROR] expected a Slack conversation [json-pointer:/channel_id]",
        "[ERROR] expected the parent message [json-pointer:/thread_ts]",
        "[ERROR] unknown file [json-pointer:/files/0/id]",
        "private upstream diagnostic [json-pointer:/untrusted_payload]",
      ],
    },
  }),
});
let argumentError = null;
try {
  await argumentClient.post("files.completeUploadExternal", "probe-token", {});
} catch (error) {
  argumentError = error;
}
check(
  "JSON API errors retain only safe argument field pointers",
  argumentError instanceof SlackApiError &&
    argumentError.code === "invalid_arguments" &&
    argumentError.method === "files.completeUploadExternal" &&
    JSON.stringify(argumentError.argumentPointers) ===
      JSON.stringify(["/channel_id", "/thread_ts", "/files/0/id"]) &&
    !Object.values(argumentError).some((value) => String(value).includes("private upstream")),
  JSON.stringify(argumentError?.argumentPointers),
);

let formCall = null;
const formClient = createSlackApiClient({
  baseUrl: "https://slack.test",
  timeoutMs: 1_000,
  fetchImpl: async (url, options) => {
    formCall = { url: String(url), options };
    return Response.json({ ok: true });
  },
});
await formClient.postForm(
  "subscriptions.thread.mark",
  "probe-token",
  {
    channel: "C123",
    thread_ts: "1700000000.000100",
    ts: "1700000001.000200",
    read: true,
    omitted: null,
  },
);
const formParams = new URLSearchParams(formCall?.options?.body || "");
check(
  "form POST retains bearer auth and sends the legacy Slack wire format",
  formCall?.url === "https://slack.test/api/subscriptions.thread.mark" &&
    formCall.options.method === "POST" &&
    formCall.options.headers.Authorization === "Bearer probe-token" &&
    formCall.options.headers["Content-Type"] ===
      "application/x-www-form-urlencoded; charset=utf-8" &&
    formParams.get("channel") === "C123" &&
    formParams.get("thread_ts") === "1700000000.000100" &&
    formParams.get("ts") === "1700000001.000200" &&
    formParams.get("read") === "true" &&
    !formParams.has("omitted"),
  String(formCall?.options?.body || "no body"),
);

const completionFiles = [{ id: "F0123UPLOAD", title: "pasted-image.png" }];
await formClient.postForm(
  "files.completeUploadExternal",
  "probe-token",
  {
    files: completionFiles,
    channel_id: "D0123DIRECT",
    initial_comment: "Image caption",
    thread_ts: null,
  },
);
const completionFormParams = new URLSearchParams(formCall?.options?.body || "");
check(
  "form POST JSON-encodes structured upload arguments and omits nulls",
  formCall?.url === "https://slack.test/api/files.completeUploadExternal" &&
    formCall.options.headers["Content-Type"] ===
      "application/x-www-form-urlencoded; charset=utf-8" &&
    completionFormParams.get("files") === JSON.stringify(completionFiles) &&
    completionFormParams.get("channel_id") === "D0123DIRECT" &&
    completionFormParams.get("initial_comment") === "Image caption" &&
    !completionFormParams.has("thread_ts"),
  String(formCall?.options?.body || "no body"),
);

const redirectCalls = [];
const redirectClient = createSlackApiClient({
  timeoutMs: 1_000,
  fetchImpl: async (url, options) => {
    redirectCalls.push({ url: String(url), options });
    if (redirectCalls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://cdn.slack.test/private/chart.png" },
      });
    }
    return new Response(null, {
      status: 304,
      headers: { etag: 'W/"asset-v1"' },
    });
  },
});
const redirectAbort = new AbortController();
const redirected = await redirectClient.getRaw(
  "https://files.slack.test/private/chart.png",
  "probe-token",
  {
    isAllowedUrl: slackTestUrl,
    ifNoneMatch: '  W/"asset-v1"  ',
    signal: redirectAbort.signal,
  },
);
redirectAbort.abort();

check(
  "raw conditional read surfaces the authoritative 304",
  redirected.status === 304 && redirected.headers.get("etag") === 'W/"asset-v1"',
  `status ${redirected.status}`,
);
check(
  "raw conditional read forwards the normalized validator across allowed redirects",
  redirectCalls.length === 2 &&
    redirectCalls.every(
      (call) => call.options.headers["If-None-Match"] === 'W/"asset-v1"',
    ),
  JSON.stringify(redirectCalls.map((call) => call.options.headers)),
);
check(
  "raw redirect validation keeps OAuth authorization on allowed Slack hops",
  redirectCalls.every(
    (call) => call.options.headers.Authorization === "Bearer probe-token",
  ),
);

const rejectedValidators = [
  '"one", "two"',
  '"safe"\r\nX-Injected: value',
  `"${"a".repeat(1_025)}"`,
];
const rejectedCalls = [];
const rejectedClient = createSlackApiClient({
  timeoutMs: 1_000,
  fetchImpl: async (url, options) => {
    rejectedCalls.push({ url: String(url), options });
    return new Response("image bytes", {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  },
});
for (const ifNoneMatch of rejectedValidators) {
  const abort = new AbortController();
  const response = await rejectedClient.getRaw(
    "https://files.slack.test/private/chart.png",
    "probe-token",
    { isAllowedUrl: slackTestUrl, ifNoneMatch, signal: abort.signal },
  );
  await response.arrayBuffer();
  abort.abort();
}

check(
  "raw conditional read drops lists, header injection, and oversized validators",
  rejectedCalls.length === rejectedValidators.length &&
    rejectedCalls.every(
      (call) => !Object.hasOwn(call.options.headers, "If-None-Match"),
    ),
  JSON.stringify(rejectedCalls.map((call) => call.options.headers)),
);

let errorResponse = null;
const errorClient = createSlackApiClient({
  timeoutMs: 1_000,
  fetchImpl: async () => new Response("precondition failed", { status: 412 }),
});
try {
  await errorClient.getRaw(
    "https://files.slack.test/private/chart.png",
    "probe-token",
    { isAllowedUrl: slackTestUrl, ifNoneMatch: '"asset-v1"' },
  );
} catch (error) {
  errorResponse = error;
}
check(
  "raw conditional read still rejects non-304 HTTP errors",
  errorResponse instanceof SlackApiError && errorResponse.status === 412,
  `${errorResponse?.name || "no error"} ${errorResponse?.status || ""}`.trim(),
);

let unsolicitedNotModified = null;
const unconditionalClient = createSlackApiClient({
  timeoutMs: 1_000,
  fetchImpl: async () => new Response(null, { status: 304 }),
});
try {
  await unconditionalClient.getRaw(
    "https://files.slack.test/private/chart.png",
    "probe-token",
    { isAllowedUrl: slackTestUrl },
  );
} catch (error) {
  unsolicitedNotModified = error;
}
check(
  "raw read rejects an unsolicited 304 when it sent no valid condition",
  unsolicitedNotModified instanceof SlackApiError &&
    unsolicitedNotModified.code === "unexpected_file_not_modified" &&
    unsolicitedNotModified.status === 502,
  `${unsolicitedNotModified?.code || "no error"} ${unsolicitedNotModified?.status || ""}`.trim(),
);

finish("probe-slack-api");
