// Route-level Slack WAKE probe: real server/task store/manager against a tiny
// local Slack Web API. Covers create/list/delete, full cursor paging, missing
// targets, and preservation of Slack error semantics.
import http from "node:http";
import fs from "node:fs";

import { bootProbeServer, check, finish, sleep } from "./probe-lib.mjs";

const TOKEN = "xoxp-slack-wake-route-probe-not-a-secret";
const TEAM = "TWAKEPROBE";
const VIEWER = "UWAKEPROBE";
const CHANNEL = "CWAKEPROBE";
const ROOT_TS = "1801000000.000001";
const PAGED_TS = "1801000100.000001";
const PAGED_REPLY_ONE = "1801000101.000001";
const PAGED_REPLY_TWO = "1801000102.000001";
const MISSING_TS = "1801000200.000001";
const SCOPE_TS = "1801000300.000001";
const RATE_TS = "1801000400.000001";
const HUGE_TS = "1801000500.000001";

function sendJson(res, payload, status = 200, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(payload));
}

async function bootMockSlack() {
  const calls = [];
  let pagedOverflow = false;
  let pagedOverflowRevision = 0;
  let historyMessages = [{ ts: "1802000000.000001", text: "latest top-level" }];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    calls.push({ method, params: Object.fromEntries(url.searchParams) });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      sendJson(
        res,
        {
          ok: true,
          url: "https://wake-probe.slack.test/",
          team: "Wake Probe",
          team_id: TEAM,
          user: "Wake Probe User",
          user_id: VIEWER,
        },
        200,
        { "x-oauth-scopes": "channels:history,channels:read,reactions:read" },
      );
      return;
    }
    if (method === "conversations.history") {
      if (url.searchParams.get("channel") !== CHANNEL) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      // A whole-conversation wake fingerprints only the latest HUMAN top-level ts.
      sendJson(res, { ok: true, messages: historyMessages });
      return;
    }
    if (method !== "conversations.replies") {
      sendJson(res, { ok: false, error: "unknown_method" });
      return;
    }
    const channel = url.searchParams.get("channel");
    const ts = url.searchParams.get("ts");
    const cursor = url.searchParams.get("cursor") || "";
    if (channel !== CHANNEL) {
      sendJson(res, { ok: false, error: "channel_not_found" });
      return;
    }
    if (ts === ROOT_TS) {
      sendJson(res, { ok: true, messages: [{ ts: ROOT_TS, text: "zero reply root" }] });
      return;
    }
    if (ts === PAGED_TS && pagedOverflow) {
      const page = cursor ? Number(cursor.slice("paged-overflow-".length)) : 0;
      sendJson(res, {
        ok: true,
        messages: [{
          ts: page === 0 ? PAGED_TS : `18010001${String(page).padStart(2, "0")}.000001`,
          ...(page === 0 ? {} : { thread_ts: PAGED_TS }),
          text: `overflow page ${page} revision ${pagedOverflowRevision}`,
        }],
        response_metadata: { next_cursor: `paged-overflow-${page + 1}` },
      });
      return;
    }
    if (ts === PAGED_TS && !cursor) {
      sendJson(res, {
        ok: true,
        messages: [
          { ts: PAGED_TS, text: "paged root", reply_count: 2, latest_reply: PAGED_REPLY_TWO },
          { ts: PAGED_REPLY_ONE, thread_ts: PAGED_TS, text: "first reply" },
        ],
        response_metadata: { next_cursor: "paged-2" },
      });
      return;
    }
    if (ts === PAGED_TS && cursor === "paged-2") {
      sendJson(res, {
        ok: true,
        messages: [{ ts: PAGED_REPLY_TWO, thread_ts: PAGED_TS, text: "second reply" }],
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (ts === MISSING_TS) {
      sendJson(res, { ok: false, error: "thread_not_found" });
      return;
    }
    if (ts === SCOPE_TS) {
      sendJson(res, { ok: false, error: "missing_scope" });
      return;
    }
    if (ts === RATE_TS) {
      sendJson(res, { ok: false, error: "ratelimited" }, 429, { "retry-after": "7" });
      return;
    }
    if (ts === HUGE_TS) {
      const page = cursor ? Number(cursor.slice("huge-".length)) : 0;
      sendJson(res, {
        ok: true,
        messages: [{
          ts: page === 0 ? HUGE_TS : `18010005${String(page).padStart(2, "0")}.000001`,
          ...(page === 0 ? {} : { thread_ts: HUGE_TS }),
          text: `huge page ${page}`,
        }],
        response_metadata: { next_cursor: `huge-${page + 1}` },
      });
      return;
    }
    sendJson(res, { ok: false, error: "thread_not_found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock Slack did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    setPagedOverflow(value) {
      pagedOverflow = value === true;
    },
    advancePagedOverflow() {
      pagedOverflowRevision += 1;
    },
    setHistoryMessages(messages) {
      historyMessages = structuredClone(messages);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function request(port, route, { method = "GET", body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Assertions below report the raw body when a route stops returning JSON.
  }
  return { status: response.status, json, text, headers: Object.fromEntries(response.headers) };
}

const postWake = (port, body) =>
  request(port, "/api/slack/messages/wakes", { method: "POST", body });

const mock = await bootMockSlack();
const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_NOTIF: "0",
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    REPORT_VIEWER_SLACK_WAKE_POLL_MS: "250",
  },
});

try {
  await harness.restart({ SLACK_API_TOKEN: TOKEN });

  const pagedCallsBefore = mock.calls.length;
  const wholeThread = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, threadTs: PAGED_TS },
    title: "Paged whole thread",
    commandId: "wake-route-whole",
  });
  const wholeThreadCalls = mock.calls.slice(pagedCallsBefore).filter(
    (call) => call.method === "conversations.replies" && call.params.ts === PAGED_TS,
  );
  check(
    "POST Wake fingerprints every page of a whole thread",
    wholeThread.status === 201 &&
      wholeThreadCalls.length === 2 &&
      wholeThreadCalls[1]?.params.cursor === "paged-2",
    JSON.stringify({ response: wholeThread.json, calls: wholeThreadCalls }),
  );
  check(
    "POST Wake returns both the created item and the authoritative full list",
    wholeThread.json?.wake?.title === "Paged whole thread" &&
      wholeThread.json?.wakes?.some((wake) => wake.id === wholeThread.json?.wake?.id),
    JSON.stringify(wholeThread.json),
  );

  const sleepAt = Date.now() + 30 * 60_000;
  const sleepingWake = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: ROOT_TS },
    title: "Sleep this root",
    sleepAt,
    commandId: "wake-route-sleep-create",
  });
  const sleepingTaskSnapshot = await request(harness.port, "/api/tasks");
  const sleepingTask = sleepingTaskSnapshot.json?.tasks?.find(
    (task) => task.id === sleepingWake.json?.wake?.id,
  );
  check(
    "POST Wake with sleepAt creates an exact watch directly asleep with both return triggers",
    sleepingWake.status === 201 && sleepingWake.json?.wake?.state === "asleep" &&
      sleepingTask?.watch === true && sleepingTask.state === "asleep" &&
      sleepingTask.trigger?.date === sleepAt && Number.isFinite(sleepingTask.trigger?.watermark) &&
      sleepingTask.stateTimes?.sleptAt != null,
    JSON.stringify({ response: sleepingWake.json, task: sleepingTask }),
  );
  const repeatedSleepingWake = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: ROOT_TS },
    title: "Must not rename or reschedule",
    sleepAt,
    commandId: "wake-route-sleep-repeat",
  });
  check(
    "repeating an asleep Wake preserves its id, title, and sleep deadline",
    repeatedSleepingWake.status === 200 &&
      repeatedSleepingWake.json?.wake?.id === sleepingWake.json?.wake?.id &&
      repeatedSleepingWake.json?.wake?.title === "Sleep this root" &&
      (await request(harness.port, "/api/tasks")).json?.tasks?.find(
        (task) => task.id === sleepingWake.json?.wake?.id,
      )?.trigger?.date === sleepAt,
    JSON.stringify(repeatedSleepingWake.json),
  );
  const invalidSleepCalls = mock.calls.length;
  const invalidSleepingWake = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: ROOT_TS },
    title: "Must not create",
    sleepAt: Date.now() - 1,
    commandId: "wake-route-sleep-invalid",
  });
  check(
    "an expired Wake sleep is rejected before any Slack read or task mutation",
    invalidSleepingWake.status === 400 && invalidSleepingWake.json?.code === "invalid_sleep_at" &&
      invalidSleepingWake.json?.ok === false &&
      mock.calls.length === invalidSleepCalls,
    JSON.stringify(invalidSleepingWake.json),
  );
  await request(harness.port, "/api/slack/messages/wakes", {
    method: "DELETE",
    body: { id: sleepingWake.json?.wake?.id, commandId: "wake-route-sleep-delete" },
  });

  // Whole-conversation (channel/DM) wake: a conversation-only ref is legal and
  // fires on the next new top-level message (fingerprint = latest history ts).
  const channelWake = await postWake(harness.port, {
    ref: { conversationId: CHANNEL },
    title: "Whole channel",
    commandId: "wake-route-channel",
  });
  check(
    "POST Wake accepts a conversation-only ref and baselines it dormant",
    channelWake.status === 201 &&
      channelWake.json?.wake?.ref?.threadTs === null &&
      channelWake.json?.wake?.ref?.ts === null &&
      channelWake.json?.wake?.state === "dropped",
    JSON.stringify(channelWake.json),
  );
  // A newer BOT/system message must NOT fire the channel wake: the poll
  // fingerprint counts only human top-level messages, matching the Socket path.
  mock.setHistoryMessages([
    { ts: "1802000050.000001", subtype: "bot_message", text: "CI bot" },
    { ts: "1802000000.000001", text: "latest top-level" },
  ]);
  let firedOnBot = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    const w = snapshot.json?.wakes?.find((wake) => wake.id === channelWake.json?.wake?.id);
    if (w?.state === "tray") { firedOnBot = true; break; }
  }
  check(
    "a bot/system message does NOT fire a channel wake (poll counts only human top-level)",
    firedOnBot === false,
    JSON.stringify({ firedOnBot }),
  );
  // A new HUMAN top-level message does fire it.
  mock.setHistoryMessages([
    { ts: "1802000100.000001", text: "human message" },
    { ts: "1802000050.000001", subtype: "bot_message", text: "CI bot" },
  ]);
  let channelSurfaced = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    channelSurfaced = snapshot.json?.wakes?.find((wake) => wake.id === channelWake.json?.wake?.id);
    if (channelSurfaced?.state === "tray") break;
  }
  check(
    "a new top-level message in a watched channel surfaces the conversation wake",
    channelSurfaced?.state === "tray" && channelSurfaced?.surfaceReason === "resurface",
    JSON.stringify(channelSurfaced),
  );
  // Remove it so it does not perturb the later conversations.replies count asserts.
  await request(harness.port, "/api/slack/messages/wakes", {
    method: "DELETE",
    body: { id: channelWake.json?.wake?.id, commandId: "wake-route-channel-delete" },
  });

  mock.setPagedOverflow(true);
  let overflowWake = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    overflowWake = snapshot.json?.wakes?.find((wake) => wake.id === wholeThread.json?.wake?.id);
    if (overflowWake?.state === "tray") break;
  }
  check(
    "an established thread growing past the scan ceiling surfaces once instead of going quiet",
    overflowWake?.state === "tray" && overflowWake?.surfaceReason === "resurface",
    JSON.stringify(overflowWake),
  );
  const rearmedOverflow = await request(harness.port, "/api/tasks/drop", {
    method: "POST",
    body: { id: wholeThread.json?.wake?.id, commandId: "wake-route-overflow-rearm" },
  });
  await sleep(600);
  const stableOverflow = await request(harness.port, "/api/slack/messages/wakes");
  const stableOverflowWake = stableOverflow.json?.wakes?.find(
    (wake) => wake.id === wholeThread.json?.wake?.id,
  );
  check(
    "the stable overflow fingerprint does not repeatedly surface after rearm",
    rearmedOverflow.status === 200 && stableOverflowWake?.state === "dropped",
    JSON.stringify({ rearm: rearmedOverflow.json, wake: stableOverflowWake }),
  );
  mock.advancePagedOverflow();
  let changedOverflowWake = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    changedOverflowWake = snapshot.json?.wakes?.find(
      (wake) => wake.id === wholeThread.json?.wake?.id,
    );
    if (changedOverflowWake?.state === "tray") break;
  }
  check(
    "a rearmed oversized thread surfaces again when its bounded observation changes",
    changedOverflowWake?.state === "tray" && changedOverflowWake?.surfaceReason === "resurface",
    JSON.stringify(changedOverflowWake),
  );
  // Keep the remaining request-count assertions isolated from the deliberately
  // fast overflow poll above. The surfaced watch/task and registry survive.
  await harness.stop();
  mock.setPagedOverflow(false);
  await harness.start({
    SLACK_API_TOKEN: TOKEN,
    REPORT_VIEWER_SLACK_WAKE_POLL_MS: "600000",
  });

  const exactCallsBefore = mock.calls.length;
  const exactReply = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, threadTs: PAGED_TS, ts: PAGED_REPLY_TWO },
    title: "Reply on page two",
    commandId: "wake-route-exact-reply",
  });
  const exactCalls = mock.calls.slice(exactCallsBefore).filter(
    (call) => call.method === "conversations.replies" && call.params.ts === PAGED_TS,
  );
  check(
    "POST Wake finds an exact reply beyond page one without truncating the read",
    exactReply.status === 201 && exactCalls.length === 2 && exactCalls[1]?.params.cursor === "paged-2",
    JSON.stringify({ response: exactReply.json, calls: exactCalls }),
  );

  const firstPageCallsBefore = mock.calls.length;
  const firstPageReply = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, threadTs: PAGED_TS, ts: PAGED_REPLY_ONE },
    title: "Reply on page one",
    commandId: "wake-route-first-page-reply",
  });
  const firstPageCalls = mock.calls.slice(firstPageCallsBefore).filter(
    (call) => call.method === "conversations.replies" && call.params.ts === PAGED_TS,
  );
  check(
    "exact-reply fingerprinting stops as soon as the selected message is found",
    firstPageReply.status === 201 && firstPageCalls.length === 1,
    JSON.stringify({ response: firstPageReply.json, calls: firstPageCalls }),
  );
  fs.chmodSync(harness.stateDir, 0o500);
  let rejectedDelete;
  try {
    rejectedDelete = await request(harness.port, "/api/slack/messages/wakes", {
      method: "DELETE",
      body: { id: firstPageReply.json?.wake?.id, commandId: "wake-route-delete-fault" },
    });
  } finally {
    fs.chmodSync(harness.stateDir, 0o700);
  }
  check(
    "DELETE reports a durable persistence failure and keeps the Wake subscribed",
    rejectedDelete.status === 503 &&
      rejectedDelete.json?.ok === false &&
      rejectedDelete.json?.code === "wake_unwatch_persist_failed" &&
      rejectedDelete.json?.error === "Unable to durably remove this Slack Wake. Try again.",
    JSON.stringify(rejectedDelete.json),
  );
  const removeFirstPageReply = await request(harness.port, "/api/slack/messages/wakes", {
    method: "DELETE",
    body: { id: firstPageReply.json?.wake?.id, commandId: "wake-route-first-page-delete" },
  });
  check(
    "the early-stop exact reply can be removed without disturbing sibling watches",
    removeFirstPageReply.status === 200 &&
      !removeFirstPageReply.json?.wakes?.some((wake) => wake.id === firstPageReply.json?.wake?.id),
    JSON.stringify(removeFirstPageReply.json),
  );

  const repeatedRoot = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, threadTs: ROOT_TS, ts: ROOT_TS },
    title: "Canonical root",
    commandId: "wake-route-root-one",
  });
  const canonicalRoot = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: ROOT_TS },
    title: "Must not replace",
    commandId: "wake-route-root-two",
  });
  check(
    "equal root threadTs/ts canonicalizes to the idempotent exact-message watch",
    repeatedRoot.status === 201 &&
      canonicalRoot.status === 200 &&
      repeatedRoot.json?.wake?.id === canonicalRoot.json?.wake?.id &&
      canonicalRoot.json?.wake?.title === "Canonical root",
    JSON.stringify({ repeatedRoot: repeatedRoot.json, canonicalRoot: canonicalRoot.json }),
  );

  const listed = await request(harness.port, "/api/slack/messages/wakes");
  check(
    "GET Wake lists the three durable exact watches",
    listed.status === 200 && listed.json?.enabled === true && listed.json?.wakes?.length === 3,
    JSON.stringify(listed.json),
  );

  const missing = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: MISSING_TS },
    title: "Must not exist",
    commandId: "wake-route-missing",
  });
  check(
    "creating a Wake for a missing message is rejected instead of baselined",
    missing.status === 404 && ["thread_not_found", "message_not_found"].includes(missing.json?.code),
    JSON.stringify(missing.json),
  );

  const missingScope = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: SCOPE_TS },
    title: "Missing scope",
    commandId: "wake-route-scope",
  });
  check(
    "Wake creation preserves Slack missing-scope HTTP/code semantics",
    missingScope.status === 403 && missingScope.json?.code === "missing_scope",
    JSON.stringify(missingScope.json),
  );

  const rateLimited = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, ts: RATE_TS },
    title: "Rate limited",
    commandId: "wake-route-rate",
  });
  check(
    "Wake creation preserves Slack rate-limit status and retry metadata",
    rateLimited.status === 429 &&
      rateLimited.json?.ok === false &&
      rateLimited.json?.code === "ratelimited" &&
      rateLimited.json?.retryAfterMs === 7_000 &&
      rateLimited.headers["retry-after"] === "7",
    JSON.stringify({ body: rateLimited.json, headers: rateLimited.headers }),
  );

  const huge = await postWake(harness.port, {
    ref: { conversationId: CHANNEL, threadTs: HUGE_TS },
    title: "Too large",
    commandId: "wake-route-huge",
  });
  const hugeCalls = mock.calls.filter(
    (call) => call.method === "conversations.replies" && call.params.ts === HUGE_TS,
  );
  check(
    "thread paging fails explicitly at the 1,000-message safety ceiling",
    huge.status === 422 &&
      huge.json?.code === "slack_wake_thread_too_large" &&
      hugeCalls.length === 5,
    JSON.stringify({ response: huge.json, calls: hugeCalls.length }),
  );

  const removed = await request(harness.port, "/api/slack/messages/wakes", {
    method: "DELETE",
    body: { id: canonicalRoot.json?.wake?.id, commandId: "wake-route-delete" },
  });
  check(
    "DELETE Wake durably unwatches only the selected item and returns the new list",
    removed.status === 200 &&
      removed.json?.ok === true &&
      removed.json?.wakes?.length === 2 &&
      !removed.json?.wakes?.some((wake) => wake.id === canonicalRoot.json?.wake?.id),
    JSON.stringify(removed.json),
  );

  // Exercise the exact-message overflow projection separately: once the
  // selected reply disappears from an oversized thread, the overflow digest
  // must still cover the observed thread prefix rather than only `{missing}`.
  await harness.stop();
  mock.setPagedOverflow(true);
  await harness.start({
    SLACK_API_TOKEN: TOKEN,
    REPORT_VIEWER_SLACK_WAKE_POLL_MS: "250",
  });
  let missingExactOverflow = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    missingExactOverflow = snapshot.json?.wakes?.find(
      (wake) => wake.id === exactReply.json?.wake?.id,
    );
    if (missingExactOverflow?.state === "tray") break;
  }
  check(
    "an exact reply that disappears inside an oversized thread surfaces once",
    missingExactOverflow?.state === "tray" && missingExactOverflow?.surfaceReason === "resurface",
    JSON.stringify(missingExactOverflow),
  );
  await request(harness.port, "/api/tasks/drop", {
    method: "POST",
    body: { id: exactReply.json?.wake?.id, commandId: "wake-route-exact-overflow-rearm" },
  });
  await sleep(600);
  mock.advancePagedOverflow();
  let changedExactOverflow = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(100);
    const snapshot = await request(harness.port, "/api/slack/messages/wakes");
    changedExactOverflow = snapshot.json?.wakes?.find(
      (wake) => wake.id === exactReply.json?.wake?.id,
    );
    if (changedExactOverflow?.state === "tray") break;
  }
  check(
    "a rearmed missing exact reply observes later changes in the bounded oversized prefix",
    changedExactOverflow?.state === "tray" && changedExactOverflow?.surfaceReason === "resurface",
    JSON.stringify(changedExactOverflow),
  );
} finally {
  await harness.shutdown();
  await mock.close();
}

finish("slack Wake route probe");
