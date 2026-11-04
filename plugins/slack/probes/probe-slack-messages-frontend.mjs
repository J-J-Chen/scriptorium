// DOM-free regression probe for Slack message frontend state semantics: the
// Messages model (slack-messages-model.js) and its browser API client
// (slack-messages-api.js), the slack plugin's legacy client modules since
// phase 4 increment 4.28b, so the probe lives in the plugin's probes/ (a core
// probe never imports a plugin's client: probe-plugin-layering (e)). The
// public leaves it once also covered (slack-message-text.js, the emoji
// picker's model) are scripts/probe-slack-message-text.mjs's.

import {
  beginSlackViewRequest,
  canonicalSlackRef,
  closeSlackWindow,
  compareSlackLatestActivity,
  compareSlackTimestamps,
  createSlackMessagesState,
  createSlackWindowIdFactory,
  currentSlackFocusTarget,
  enterSlackInsertMode,
  findSlackViewIdByRef,
  finishSlackViewRequest,
  focusSlackNavigation,
  focusSlackWindow,
  insertSlackRefAfterRemembered,
  invalidateSlackViewRequests,
  isSlackViewRequestCurrent,
  leaveSlackInsertMode,
  openSlackRefAsMaster,
  prependOlderSlackMessages,
  slackRefKey,
  slackRefsEqual,
  slackWindowIds,
  switchSlackFocusGroup,
} from "../client/legacy/slack-messages-model.js";
import { registerHooks } from "node:module";

// The legacy modules import the shell by its browser URL ("/js/core/api.js",
// the shell's own module instance in the page): in Node such a specifier from
// the plugin's client resolves to the checkout's public/js (or shared/), the
// files the server serves at those URLs. The api client is imported after the
// hook is in place.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\/(?:js|shared)\//.test(specifier) && context.parentURL?.includes("/plugins/slack/client/")) {
      const target = specifier.startsWith("/js/") ? `../../../public${specifier}` : `../../..${specifier}`;
      return nextResolve(new URL(target, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { createSlackMessagesApi } = await import("../client/legacy/slack-messages-api.js");

let checks = 0;
let failures = 0;
function check(name, ok) {
  checks += 1;
  if (ok) return;
  failures += 1;
  console.error(`not ok - ${name}`);
}
function finish(label) {
  if (failures) {
    console.error(`${label}: ${failures}/${checks} checks failed`);
    process.exitCode = 1;
    return;
  }
  console.log(`${label}: ${checks}/${checks} checks passed`);
}

const ref = (conversationId, threadTs = null, ts = null) => ({ conversationId, threadTs, ts });

// Known Slack activity sorts newest-first without float precision loss, while
// unknown conversation families retain their paginated order.
{
  check("Slack timestamp comparison preserves variable fractional precision",
    compareSlackTimestamps("1710000000.000010", "1710000000.0000099") > 0);
  const ordered = [
    { key: "unknown-b", activityTs: null, stableIndex: 3 },
    { key: "older", activityTs: "1710000000.0000099", stableIndex: 1 },
    { key: "unknown-a", activityTs: null, stableIndex: 2 },
    { key: "newer", activityTs: "1710000000.000010", stableIndex: 0 },
  ].sort(compareSlackLatestActivity);
  check("destination families sort known activity newest-first and unknowns stably",
    ordered.map((item) => item.key).join(",") === "newer,older,unknown-a,unknown-b");
}

// Canonical destination identity does not confuse a channel with its threads
// or exact messages, or delimiter-like input with another tuple.
{
  check("canonical ref trims IDs and normalizes an empty thread to null",
    JSON.stringify(canonicalSlackRef({ conversationId: " C1 ", threadTs: " " })) ===
      JSON.stringify(ref("C1")));
  check("channel refs compare across null/undefined threadTs",
    slackRefsEqual({ conversationId: "C1" }, ref("C1")));
  check("channel and thread refs are different", !slackRefsEqual(ref("C1"), ref("C1", "100.1")));
  check("thread equality includes the exact root timestamp",
    slackRefsEqual(ref("C1", "100.1"), ref("C1", "100.1")) &&
      !slackRefsEqual(ref("C1", "100.1"), ref("C1", "100.2")));
  check("an exact message differs from its containing channel",
    !slackRefsEqual(ref("C1"), ref("C1", null, "100.1")) &&
      slackRefsEqual(ref("C1", null, "100.1"), ref("C1", null, "100.1")));
  check("an exact thread reply includes both thread and message timestamps",
    !slackRefsEqual(ref("C1", "100.1"), ref("C1", "100.1", "100.2")) &&
      !slackRefsEqual(ref("C1", "100.1", "100.2"), ref("C1", "100.1", "100.3")));
  check("canonical keys cannot collide through delimiters",
    slackRefKey(ref("a|b", "c")) !== slackRefKey(ref("a", "b|c")) &&
      slackRefKey(ref("a", "b", "c|d")) !== slackRefKey(ref("a|b", "c", "d")));
  check("invalid refs have no canonical key", slackRefKey({ threadTs: "100.1" }) === null);
}

// IDs are unique both within a model and across allocator instances.
{
  const a = createSlackWindowIdFactory("probe");
  const b = createSlackWindowIdFactory("probe");
  const ids = [a(), a(), b(), b()];
  check("window ID factories never repeat IDs", new Set(ids).size === ids.length);

  let call = 0;
  const supplied = createSlackMessagesState({ createWindowId: () => `view-${++call}` });
  openSlackRefAsMaster(supplied, ref("C1"));
  insertSlackRefAfterRemembered(supplied, ref("C2"));
  check("a supplied deterministic allocator is honored",
    JSON.stringify(slackWindowIds(supplied)) === JSON.stringify(["view-1", "view-2"]));
}

// Enter: new destinations become master; old master goes to peer-stack top.
// Promoting an existing peer does not clone it.
{
  const state = createSlackMessagesState({ createWindowId: createSlackWindowIdFactory("enter") });
  const a = openSlackRefAsMaster(state, ref("A"));
  const b = insertSlackRefAfterRemembered(state, ref("B"));
  const c = insertSlackRefAfterRemembered(state, ref("C"));
  check("Shift+Enter builds the expected peer order", JSON.stringify(slackWindowIds(state)) === JSON.stringify([a.id, b.id, c.id]));

  const d = openSlackRefAsMaster(state, ref("D"));
  check("opening a new master puts the old master at peer-stack top",
    JSON.stringify(slackWindowIds(state)) === JSON.stringify([d.id, a.id, b.id, c.id]));
  const promoted = openSlackRefAsMaster(state, ref("C"));
  check("opening an existing peer promotes it and does not create a view",
    promoted.id === c.id && promoted.duplicate && Object.keys(state.viewsById).length === 4);
  check("peer promotion moves the former master to peer-stack top",
    JSON.stringify(slackWindowIds(state)) === JSON.stringify([c.id, d.id, a.id, b.id]));

  const masterAgain = openSlackRefAsMaster(state, ref("C"));
  check("reopening the master only focuses it", masterAgain.duplicate && !masterAgain.moved &&
    JSON.stringify(slackWindowIds(state)) === JSON.stringify([c.id, d.id, a.id, b.id]));
}

// Shift+Enter remembers the right-side target while navigation owns focus.
{
  const state = createSlackMessagesState({ createWindowId: createSlackWindowIdFactory("insert") });
  const master = openSlackRefAsMaster(state, ref("M"));
  const top = insertSlackRefAfterRemembered(state, ref("TOP"));
  focusSlackWindow(state, master.id);
  focusSlackNavigation(state, "pinned", ref("PIN"));
  const belowMaster = insertSlackRefAfterRemembered(state, ref("AFTER-M"));
  check("remembering master inserts at the peer-stack top",
    JSON.stringify(slackWindowIds(state)) === JSON.stringify([master.id, belowMaster.id, top.id]));

  focusSlackWindow(state, top.id);
  focusSlackNavigation(state, "wake", null);
  const afterPeer = insertSlackRefAfterRemembered(state, ref("AFTER-TOP"));
  check("remembering a peer inserts immediately after that peer",
    JSON.stringify(slackWindowIds(state)) === JSON.stringify([master.id, belowMaster.id, top.id, afterPeer.id]));
  check("a newly inserted view receives focus", state.focusGroup === "windows" && state.windows.activeId === afterPeer.id);

  focusSlackWindow(state, belowMaster.id);
  focusSlackNavigation(state, "all", ref("AFTER-TOP"));
  const before = slackWindowIds(state).slice();
  const duplicate = insertSlackRefAfterRemembered(state, ref("AFTER-TOP"));
  check("Shift+Enter suppresses an already-open duplicate", duplicate.duplicate &&
    duplicate.id === afterPeer.id && Object.keys(state.viewsById).length === 4);
  check("duplicate suppression does not reorder windows", JSON.stringify(slackWindowIds(state)) === JSON.stringify(before));
  check("duplicate suppression focuses the existing destination", state.windows.activeId === afterPeer.id);
  check("ref lookup finds the canonical open destination", findSlackViewIdByRef(state, { conversationId: " AFTER-TOP " }) === afterPeer.id);
}

// Tab restores group-local memory, including a non-master peer.
{
  const state = createSlackMessagesState({ createWindowId: createSlackWindowIdFactory("focus") });
  const master = openSlackRefAsMaster(state, ref("M"));
  const peer = insertSlackRefAfterRemembered(state, ref("P"));
  focusSlackNavigation(state, "wake", ref("W", "10.1"));
  check("navigation focus records its box and row", currentSlackFocusTarget(state).box === "wake" &&
    slackRefsEqual(currentSlackFocusTarget(state).ref, ref("W", "10.1")));
  switchSlackFocusGroup(state);
  check("Tab restores the last-focused peer instead of resetting to master",
    currentSlackFocusTarget(state).group === "windows" && currentSlackFocusTarget(state).id === peer.id);
  switchSlackFocusGroup(state);
  check("Tab restores the last navigation box and row", currentSlackFocusTarget(state).box === "wake" &&
    slackRefsEqual(currentSlackFocusTarget(state).ref, ref("W", "10.1")));
  check("focus-memory setup retained the master", state.windows.masterId === master.id);

  switchSlackFocusGroup(state);
  check("i enters Insert mode only for the focused window", enterSlackInsertMode(state) && state.mode === "insert");
  check("Escape returns to Normal mode", leaveSlackInsertMode(state) && state.mode === "normal");
  focusSlackNavigation(state, "all");
  check("i has no navigation-group meaning", !enterSlackInsertMode(state) && state.mode === "normal");
}

// d: successor-first nearest focus; closing master promotes the top peer.
{
  const state = createSlackMessagesState({ createWindowId: createSlackWindowIdFactory("close") });
  const master = openSlackRefAsMaster(state, ref("M"));
  const first = insertSlackRefAfterRemembered(state, ref("P1"));
  const second = insertSlackRefAfterRemembered(state, ref("P2"));
  const third = insertSlackRefAfterRemembered(state, ref("P3"));

  focusSlackWindow(state, second.id);
  const middleClose = closeSlackWindow(state);
  check("closing a middle peer focuses its visual successor", middleClose.nextId === third.id && state.windows.activeId === third.id);
  const endClose = closeSlackWindow(state);
  check("closing the last peer focuses its predecessor", endClose.nextId === first.id && state.windows.activeId === first.id);

  focusSlackWindow(state, master.id);
  const masterClose = closeSlackWindow(state);
  check("closing master promotes the top peer", masterClose.promotedId === first.id && state.windows.masterId === first.id);
  check("promoted master receives focus", state.windows.activeId === first.id);
  const finalClose = closeSlackWindow(state);
  check("closing the final window returns focus to navigation", finalClose.nextId === null &&
    state.windows.masterId === null && state.focusGroup === "navigation" &&
    state.windows.retainEmpty);
  openSlackRefAsMaster(state, ref("EXPLICIT"));
  check("explicitly opening a destination clears retained-empty state",
    state.windows.masterId !== null && !state.windows.retainEmpty);
}

// Older pages prepend chronologically, and overlaps retain the current copy.
{
  const current = [
    { id: "C:3.0", channelId: "C", ts: "3.0", text: "current overlap" },
    { id: "C:4.0", channelId: "C", ts: "4.0", text: "newest" },
  ];
  const older = [
    { id: "C:2.0", channelId: "C", ts: "2.0", text: "oldest" },
    { id: "C:3.0", channelId: "C", ts: "3.0", text: "stale overlap" },
    { id: "C:2.0", channelId: "C", ts: "2.0", text: "duplicate in page" },
    { channelId: "C", ts: "2.5", text: "derived ID" },
  ];
  const merged = prependOlderSlackMessages(current, older);
  check("older-page merge dedupes IDs", merged.length === 4 && new Set(merged.map((m) => m.id || `${m.channelId}:${m.ts}`)).size === 4);
  check("older-page merge is chronological", merged.map((m) => m.ts).join(",") === "2.0,2.5,3.0,4.0");
  check("the current overlap wins over stale older-page data", merged.find((m) => m.id === "C:3.0")?.text === "current overlap");
}

// Per-view request generations reject older completions and closed-view work.
{
  const state = createSlackMessagesState({ createWindowId: createSlackWindowIdFactory("request") });
  const master = openSlackRefAsMaster(state, ref("M"));
  const peer = insertSlackRefAfterRemembered(state, ref("P"));
  const oldRequest = beginSlackViewRequest(state, master.id);
  const freshRequest = beginSlackViewRequest(state, master.id);
  const peerRequest = beginSlackViewRequest(state, peer.id);
  check("a newer request invalidates only the same view's older generation",
    !isSlackViewRequestCurrent(state, oldRequest) && isSlackViewRequestCurrent(state, freshRequest) &&
      isSlackViewRequestCurrent(state, peerRequest));
  check("stale results cannot commit", !finishSlackViewRequest(state, oldRequest, { messages: [{ id: "stale" }] }) &&
    state.viewsById[master.id].messages.length === 0);
  check("the current result can commit", finishSlackViewRequest(state, freshRequest, { messages: [{ id: "fresh" }] }) &&
    state.viewsById[master.id].messages[0].id === "fresh" && !state.viewsById[master.id].loading);

  invalidateSlackViewRequests(state);
  check("identity-style invalidation expires every in-flight view request",
    !isSlackViewRequestCurrent(state, peerRequest));
  const doomed = beginSlackViewRequest(state, peer.id);
  closeSlackWindow(state, peer.id);
  check("a result for a closed view is stale", !isSlackViewRequestCurrent(state, doomed));
}

// Browser transport is bounded, and the only automatic retry is a safe fresh
// read after slack_view_changed. Writes are never replayed.
{
  const hangingFetch = (_path, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const timedApi = createSlackMessagesApi({
    fetchImpl: hangingFetch,
    readTimeoutMs: 5,
    writeTimeoutMs: 5,
  });
  let readError = null;
  try {
    await timedApi.status();
  } catch (error) {
    readError = error;
  }
  check("a hung read becomes a bounded network error",
    readError?.code === "network_error" && /timed out/i.test(readError.message));

  let bodyError = null;
  const stalledBodyApi = createSlackMessagesApi({
    fetchImpl: async (_path, { signal }) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
      }),
    }),
    readTimeoutMs: 5,
  });
  try {
    await stalledBodyApi.status();
  } catch (error) {
    bodyError = error;
  }
  check("the read timeout remains armed while the response body is consumed",
    bodyError?.code === "network_error" && /timed out/i.test(bodyError.message));

  let writeAttempts = 0;
  let writeError = null;
  const timedWriteApi = createSlackMessagesApi({
    fetchImpl: (path, options) => {
      writeAttempts += 1;
      return hangingFetch(path, options);
    },
    writeTimeoutMs: 5,
  });
  try {
    await timedWriteApi.postMessage(ref("C1"), { text: "probe", commandId: "post-probe" });
  } catch (error) {
    writeError = error;
  }
  check("a timed-out write is surfaced as outcome-unknown input",
    writeError?.code === "network_error");
  check("a timed-out write is never automatically replayed", writeAttempts === 1);

  const wakeRequests = [];
  const wakeApi = createSlackMessagesApi({
    fetchImpl: async (path, options) => {
      wakeRequests.push({ path, options });
      return { ok: true, status: 200, json: async () => ({ wakes: [] }) };
    },
  });
  const exactMessageRef = ref("C1", null, "1710000000.000100");
  await wakeApi.wakes();
  await wakeApi.createWake(exactMessageRef, {
    title: "Renamed wake",
    commandId: "wake-create",
  });
  await wakeApi.createWake(ref("C2", "1710000000.000200", "1710000000.000300"), {
    title: "Sleeping wake",
    commandId: "wake-create-sleep",
    sleepAt: 1710003600000,
  });
  await wakeApi.deleteWake("slack:wake-1", "wake-delete");
  const wakeCreateBody = JSON.parse(wakeRequests[1]?.options?.body || "{}");
  const sleepingWakeCreateBody = JSON.parse(wakeRequests[2]?.options?.body || "{}");
  const wakeDeleteBody = JSON.parse(wakeRequests[3]?.options?.body || "{}");
  check("Wake projection uses one credential-free collection endpoint",
    wakeRequests.every((request) => request.path === "/api/slack/messages/wakes") &&
      wakeRequests[0]?.options?.method === undefined &&
      wakeRequests[1]?.options?.method === "POST" &&
      wakeRequests[2]?.options?.method === "POST" &&
      wakeRequests[3]?.options?.method === "DELETE");
  check("Wake creation preserves an exact message ref, renamed title, command id, and no-sleep payload",
    JSON.stringify(wakeCreateBody.ref) === JSON.stringify(exactMessageRef) &&
      wakeCreateBody.title === "Renamed wake" && wakeCreateBody.commandId === "wake-create" &&
      !("sleepAt" in wakeCreateBody));
  check("Wake creation forwards an optional numeric sleep timestamp",
    sleepingWakeCreateBody.sleepAt === 1710003600000 &&
      sleepingWakeCreateBody.commandId === "wake-create-sleep");
  check("Wake removal is idempotency-keyed by server-owned wake id",
    wakeDeleteBody.id === "slack:wake-1" && wakeDeleteBody.commandId === "wake-delete");

  let markReadRequest = null;
  const markReadApi = createSlackMessagesApi({
    fetchImpl: async (path, options) => {
      markReadRequest = { path, options };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await markReadApi.markRead(ref("C/encoded", "1710000000.000100"), {
    throughTs: "1710000002.000300",
    identityKey: "T123:U456",
  });
  const markReadBody = JSON.parse(markReadRequest?.options?.body || "{}");
  check(
    "read receipts use one exact identity-bound local endpoint",
    markReadRequest?.path === "/api/slack/messages/conversations/C%2Fencoded/read" &&
      markReadRequest?.options?.method === "POST" &&
      markReadBody.throughTs === "1710000002.000300" &&
      markReadBody.threadTs === "1710000000.000100" &&
      markReadBody.identityKey === "T123:U456",
  );

  let uploadRequest = null;
  const uploadApi = createSlackMessagesApi({
    fetchImpl: async (path, options) => {
      uploadRequest = { path, options };
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    },
  });
  const uploadFile = new File(["probe file bytes"], "literal <probe>.txt", {
    type: "text/plain",
  });
  await uploadApi.uploadFile(ref("C/encoded", "1710000000.000100"), {
    file: uploadFile,
    text: "",
    commandId: "upload-probe",
  });
  const uploadForm = uploadRequest?.options?.body;
  const uploadedBlob = uploadForm instanceof FormData ? uploadForm.get("file") : null;
  check("file uploads use the credential-free local conversation endpoint",
    uploadRequest?.path === "/api/slack/messages/conversations/C%2Fencoded/files" &&
      uploadRequest?.options?.method === "POST");
  check("file uploads use multipart FormData without a caller-supplied boundary",
    uploadForm instanceof FormData &&
      uploadRequest.options.headers.accept === "application/json" &&
      !("content-type" in uploadRequest.options.headers));
  check("multipart upload preserves exact file metadata, bytes, optional text, thread, and command",
    uploadedBlob?.name === "literal <probe>.txt" && uploadedBlob?.type === "text/plain" &&
      await uploadedBlob.text() === "probe file bytes" && uploadForm.get("text") === "" &&
      uploadForm.get("threadTs") === "1710000000.000100" &&
      uploadForm.get("commandId") === "upload-probe");

  let uploadAttempts = 0;
  let uploadError = null;
  const timedUploadApi = createSlackMessagesApi({
    fetchImpl: (path, options) => {
      uploadAttempts += 1;
      return hangingFetch(path, options);
    },
    uploadTimeoutMs: 5,
  });
  try {
    await timedUploadApi.uploadFile(ref("C1"), {
      file: uploadFile,
      text: "file-only",
      commandId: "upload-timeout",
    });
  } catch (error) {
    uploadError = error;
  }
  check("a hung multipart upload uses its separate bounded timeout",
    uploadError?.code === "network_error" && /timed out/i.test(uploadError.message));
  check("a timed-out multipart upload is never automatically replayed", uploadAttempts === 1);

  const cachedReadCalls = [];
  const cachedReadApi = createSlackMessagesApi({
    fetchImpl: async (path) => {
      cachedReadCalls.push(path);
      return {
        ok: true,
        status: 200,
        json: async () => ({ cached: false }),
      };
    },
  });
  await cachedReadApi.readView(ref("C1", "1710000000.000100"), {
    cached: true,
    limit: 50,
  });
  check(
    "cache-only timeline reads use the existing credential-free endpoint",
    cachedReadCalls[0] ===
      "/api/slack/messages/conversations/C1/threads/1710000000.000100?limit=50&cached=1",
  );

  let cachedChangedCalls = 0;
  const cachedChangedApi = createSlackMessagesApi({
    fetchImpl: async () => {
      cachedChangedCalls += 1;
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: "View changed", code: "slack_view_changed" }),
      };
    },
  });
  try {
    await cachedChangedApi.readView(ref("C1"), { cached: true });
  } catch {}
  check(
    "cache-only reads never promote a miss or conflict into a fresh request",
    cachedChangedCalls === 1,
  );

  const changedCalls = [];
  const changedApi = createSlackMessagesApi({
    fetchImpl: async (path) => {
      changedCalls.push(path);
      if (changedCalls.length === 1) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: "View changed", code: "slack_view_changed" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) };
    },
  });
  await changedApi.readView(ref("C1"));
  check("slack_view_changed retries once through a fresh read",
    changedCalls.length === 2 && changedCalls[1].includes("fresh=1"));

  const conversationCalls = [];
  const changedConversationsApi = createSlackMessagesApi({
    fetchImpl: async (path) => {
      conversationCalls.push(path);
      if (conversationCalls.length === 1) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: "View changed", code: "slack_view_changed" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ conversations: [] }) };
    },
  });
  await changedConversationsApi.conversations();
  check("conversation-list view changes also retry once through a fresh read",
    conversationCalls.length === 2 && conversationCalls[1].includes("fresh=1"));

  const threadFeedCalls = [];
  const threadFeedApi = createSlackMessagesApi({
    fetchImpl: async (path) => {
      threadFeedCalls.push(path);
      return { ok: true, status: 200, json: async () => ({ threads: [] }) };
    },
  });
  await threadFeedApi.threads({ limit: 30, fresh: true });
  check("the recent-thread feed is a bounded credential-free local read",
    threadFeedCalls.length === 1 &&
      threadFeedCalls[0] === "/api/slack/messages/threads?limit=30&fresh=1");

  const directoryCalls = [];
  const directoryApi = createSlackMessagesApi({
    fetchImpl: async (path) => {
      directoryCalls.push(path);
      return { ok: true, status: 200, json: async () => ({ users: [] }) };
    },
  });
  await directoryApi.directory();
  check("the directory API uses the credential-free local GET endpoint",
    directoryCalls.length === 1 && directoryCalls[0] === "/api/slack/messages/directory");

  let repeatedCalls = 0;
  const repeatedChangedApi = createSlackMessagesApi({
    fetchImpl: async () => {
      repeatedCalls += 1;
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: "View changed", code: "slack_view_changed" }),
      };
    },
  });
  try {
    await repeatedChangedApi.readView(ref("C1"), { fresh: true });
  } catch {}
  check("a repeated slack_view_changed response is bounded to one retry", repeatedCalls === 2);

  // --- per-channel notification level -----------------------------------------
  const levelCalls = [];
  const levelApi = createSlackMessagesApi({
    fetchImpl: async (path, options) => {
      levelCalls.push({ path, method: options?.method || "GET", body: options?.body });
      return { ok: true, status: 200, json: async () => ({ channels: [] }) };
    },
  });
  await levelApi.notifyLevels();
  check(
    "reading the level map uses the local levels-only endpoint, never the unread sweep",
    levelCalls.length === 1 &&
      levelCalls[0].path === "/api/slack/notifications/channels" &&
      levelCalls[0].method === "GET",
    JSON.stringify(levelCalls),
  );
  await levelApi.setNotifyLevel({ id: "C1", name: "general", level: "muted" });
  check(
    "writing a level POSTs the explicit level, not the legacy two-value mode",
    levelCalls.length === 2 &&
      levelCalls[1].path === "/api/slack/notifications/mode" &&
      levelCalls[1].method === "POST" &&
      JSON.parse(levelCalls[1].body).level === "muted" &&
      JSON.parse(levelCalls[1].body).id === "C1" &&
      JSON.parse(levelCalls[1].body).mode === undefined,
    JSON.stringify(levelCalls[1]),
  );
}

// Message search (the "/" overlay): a read sent as a JSON POST, bounded by the
// READ timeout, never replayed, and cancelable by the caller. A caller abort
// surfaces as code "aborted" (the overlay drops it silently); only the
// client's own timeout is "network_error".
{
  const jsonReply = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  // Behaves like the platform fetch: an already-aborted signal rejects at once
  // (nothing is sent) and a later abort rejects the in-flight request.
  const abortableHang = (_path, { signal }) => new Promise((_resolve, reject) => {
    const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  // Observe a promise for at most `ms` without leaving a rejection unhandled.
  const settleWithin = (promise, ms) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ state: "pending" }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ state: "fulfilled", value });
      },
      (error) => {
        clearTimeout(timer);
        resolve({ state: "rejected", error });
      },
    );
  });
  // Records the abort listeners a request attaches to / detaches from a signal.
  const spiedSignal = () => {
    const controller = new AbortController();
    const added = [];
    const removed = [];
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type, listener, options) => {
      added.push({ type, listener });
      return add(type, listener, options);
    };
    signal.removeEventListener = (type, listener, options) => {
      removed.push({ type, listener });
      return remove(type, listener, options);
    };
    const detachedAll = () =>
      added.length > 0 &&
      added.every((entry) =>
        removed.some((gone) => gone.type === entry.type && gone.listener === entry.listener));
    return { controller, signal, added, removed, detachedAll };
  };

  // Request shape: exact endpoint, JSON body, cursor only when given.
  const searchCalls = [];
  const searchApi = createSlackMessagesApi({
    fetchImpl: async (path, options) => {
      searchCalls.push({ path, options });
      return jsonReply(200, {
        identityKey: "T1:U1",
        matches: [{ id: "C1:1710000000.000100" }],
        nextCursor: "cur-2",
      });
    },
  });
  const searchQuery = "deploy \"freeze\" & <ünï>";
  const firstPage = await searchApi.searchMessages({ query: searchQuery });
  await searchApi.searchMessages({ query: searchQuery, cursor: "cur-2" });
  await searchApi.searchMessages({ query: searchQuery, cursor: null });
  await searchApi.searchMessages({ query: searchQuery, cursor: "" }, {});
  const [plainSearch, pagedSearch, nullCursorSearch, emptyCursorSearch] = searchCalls;
  check("message search POSTs to the Messages search endpoint",
    searchCalls.length === 4 &&
      searchCalls.every((call) =>
        call.path === "/api/slack/messages/search" && call.options?.method === "POST"));
  check("message search sends JSON with JSON content-type and accept headers",
    plainSearch?.options?.headers?.["content-type"] === "application/json" &&
      plainSearch?.options?.headers?.accept === "application/json" &&
      typeof plainSearch?.options?.body === "string");
  check("a first-page search body is exactly {query}",
    plainSearch?.options?.body === JSON.stringify({ query: searchQuery }) &&
      JSON.parse(plainSearch.options.body).query === searchQuery);
  check("a paged search adds the opaque cursor alongside the query",
    pagedSearch?.options?.body === JSON.stringify({ query: searchQuery, cursor: "cur-2" }));
  check("a null or empty cursor is omitted from the body, never sent as null/empty",
    nullCursorSearch?.options?.body === plainSearch?.options?.body &&
      emptyCursorSearch?.options?.body === plainSearch?.options?.body);
  check("the typed query stays out of the URL",
    searchCalls.every((call) => !call.path.includes("?") && !call.path.includes("deploy")));
  check("a search resolves to the server payload unchanged",
    firstPage?.identityKey === "T1:U1" && firstPage?.nextCursor === "cur-2" &&
      firstPage?.matches?.[0]?.id === "C1:1710000000.000100");
  check("a search without a caller signal still hands fetch a live abortable signal",
    plainSearch?.options?.signal instanceof AbortSignal && !plainSearch.options.signal.aborted);

  // A caller abort mid-flight cancels the fetch and is "aborted", promptly.
  {
    let attempts = 0;
    let fetchSignal = null;
    const api = createSlackMessagesApi({
      fetchImpl: (path, options) => {
        attempts += 1;
        fetchSignal = options.signal;
        return abortableHang(path, options);
      },
      readTimeoutMs: 10_000,
      writeTimeoutMs: 10_000,
    });
    const caller = spiedSignal();
    const started = Date.now();
    const pending = settleWithin(
      api.searchMessages({ query: "abort me" }, { signal: caller.signal }),
      2_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const inFlightBeforeAbort = fetchSignal && !fetchSignal.aborted;
    caller.controller.abort();
    const outcome = await pending;
    check("a caller abort cancels the in-flight fetch's signal",
      inFlightBeforeAbort === true && fetchSignal?.aborted === true);
    check("a caller abort rejects with code aborted, not network_error",
      outcome.state === "rejected" && outcome.error?.name === "SlackMessagesApiError" &&
        outcome.error.code === "aborted" && outcome.error.status === 0 &&
        outcome.error.retryAfterMs === null);
    check("a caller abort settles at once, not at the read timeout", Date.now() - started < 1_000);
    check("an aborted search is never retried", attempts === 1);
    check("an aborted search detaches its listener from the caller's signal", caller.detachedAll());
  }

  // An already-aborted caller signal never sends and rejects as "aborted".
  {
    const fetchSawAborted = [];
    const api = createSlackMessagesApi({
      fetchImpl: (path, options) => {
        fetchSawAborted.push(options.signal.aborted);
        return abortableHang(path, options);
      },
      readTimeoutMs: 10_000,
    });
    const caller = new AbortController();
    caller.abort();
    const started = Date.now();
    const outcome = await settleWithin(
      api.searchMessages({ query: "never sent" }, { signal: caller.signal }),
      1_000,
    );
    check("an already-aborted caller signal rejects immediately with code aborted",
      outcome.state === "rejected" && outcome.error?.code === "aborted" &&
        Date.now() - started < 500);
    check("an already-aborted search reaches fetch only with an already-aborted signal",
      fetchSawAborted.length <= 1 && fetchSawAborted.every((aborted) => aborted === true));

    // The same against the platform fetch: an aborted signal rejects before any
    // connection is attempted, so the unreachable base URL is never dialed.
    const platformApi = createSlackMessagesApi({
      fetchImpl: (path, options) => fetch(new URL(path, "http://127.0.0.1:9"), options),
      readTimeoutMs: 2_000,
    });
    const platformOutcome = await settleWithin(
      platformApi.searchMessages({ query: "never sent" }, { signal: caller.signal }),
      1_500,
    );
    check("with the platform fetch, an already-aborted search is aborted, not a network error",
      platformOutcome.state === "rejected" && platformOutcome.error?.code === "aborted");
  }

  // A caller abort while the response body is still being read is "aborted".
  {
    const caller = new AbortController();
    const api = createSlackMessagesApi({
      fetchImpl: async (_path, { signal }) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
          queueMicrotask(() => caller.abort());
        }),
      }),
      readTimeoutMs: 10_000,
    });
    const outcome = await settleWithin(
      api.searchMessages({ query: "slow body" }, { signal: caller.signal }),
      1_000,
    );
    check("a caller abort during the response body is still code aborted",
      outcome.state === "rejected" && outcome.error?.code === "aborted");
  }

  // The client's own timeout stays "network_error", at the READ timeout.
  {
    let attempts = 0;
    const caller = spiedSignal();
    const api = createSlackMessagesApi({
      fetchImpl: (path, options) => {
        attempts += 1;
        return abortableHang(path, options);
      },
      readTimeoutMs: 5,
      writeTimeoutMs: 10_000,
    });
    const outcome = await settleWithin(
      api.searchMessages({ query: "slow" }, { signal: caller.signal }),
      1_000,
    );
    check("a hung search with a live caller signal times out as network_error",
      outcome.state === "rejected" && outcome.error?.code === "network_error" &&
        /timed out/i.test(outcome.error.message));
    check("a timed-out search is never automatically retried", attempts === 1);
    check("the internal timeout never aborts the caller's signal", !caller.signal.aborted);
    check("a timed-out search detaches its listener from the caller's signal",
      caller.detachedAll());
  }
  {
    const caller = new AbortController();
    const api = createSlackMessagesApi({
      fetchImpl: abortableHang,
      readTimeoutMs: 10_000,
      writeTimeoutMs: 5,
    });
    const request = api.searchMessages({ query: "read bound" }, { signal: caller.signal });
    const early = await settleWithin(request, 60);
    caller.abort();
    const late = await settleWithin(request, 1_000);
    check("message search is bounded by the read timeout, not the write timeout",
      early.state === "pending" && late.state === "rejected" && late.error?.code === "aborted");
  }

  // A settled search leaves nothing attached to a reused caller signal.
  {
    const caller = spiedSignal();
    let lastFetchSignal = null;
    const api = createSlackMessagesApi({
      fetchImpl: async (_path, options) => {
        lastFetchSignal = options.signal;
        return jsonReply(200, { matches: [] });
      },
    });
    await api.searchMessages({ query: "one" }, { signal: caller.signal });
    await api.searchMessages({ query: "two" }, { signal: caller.signal });
    check("each settled search detaches its abort listener from a reused caller signal",
      caller.added.length === 2 && caller.added.every((entry) => entry.type === "abort") &&
        caller.detachedAll());
    caller.controller.abort();
    check("aborting the caller signal after a search settled cancels nothing",
      lastFetchSignal instanceof AbortSignal && !lastFetchSignal.aborted);
  }

  // Server errors keep their status/code/retryAfterMs; none is retried.
  {
    let attempts = 0;
    const caller = spiedSignal();
    const api = createSlackMessagesApi({
      fetchImpl: async () => {
        attempts += 1;
        return jsonReply(429, {
          ok: false,
          code: "rate_limited",
          error: "Slack search is rate limited. Try again after the countdown.",
          retryAfterMs: 12_000,
        });
      },
    });
    const outcome = await settleWithin(
      api.searchMessages({ query: "busy" }, { signal: caller.signal }),
      1_000,
    );
    const error = outcome.error;
    check("a 429 search maps status, code, retryAfterMs and message from the JSON error",
      outcome.state === "rejected" && error?.name === "SlackMessagesApiError" &&
        error.status === 429 && error.code === "rate_limited" && error.retryAfterMs === 12_000 &&
        error.message === "Slack search is rate limited. Try again after the countdown.");
    check("a rate-limited search is never retried by the client", attempts === 1);
    check("a rejected search detaches its listener from the caller's signal", caller.detachedAll());

    const bareApi = createSlackMessagesApi({
      fetchImpl: async () => jsonReply(429, { ok: false, code: "rate_limited", error: "Busy." }),
    });
    const bare = await settleWithin(bareApi.searchMessages({ query: "busy" }), 1_000);
    check("a 429 without retryAfterMs leaves retryAfterMs null for the caller's default",
      bare.error?.status === 429 && bare.error.code === "rate_limited" &&
        bare.error.retryAfterMs === null);

    const deniedApi = createSlackMessagesApi({
      fetchImpl: async () => jsonReply(403, {
        ok: false,
        code: "slack_search_access",
        error: "Slack denied access to this search scope.",
      }),
    });
    const denied = await settleWithin(deniedApi.searchMessages({ query: "secret" }), 1_000);
    check("a 403 search keeps status 403 and the slack_search_access code",
      denied.error?.status === 403 && denied.error.code === "slack_search_access");

    // An older server has no route: Express answers an HTML 404.
    const oldServerApi = createSlackMessagesApi({
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        json: async () => {
          throw new SyntaxError("Unexpected token '<'");
        },
      }),
    });
    const oldServer = await settleWithin(oldServerApi.searchMessages({ query: "old" }), 1_000);
    check("an old server's non-JSON 404 surfaces as status 404 (old peer)",
      oldServer.error?.name === "SlackMessagesApiError" && oldServer.error.status === 404 &&
        oldServer.error.code === "request_failed");

    const transportApi = createSlackMessagesApi({
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const transport = await settleWithin(
      transportApi.searchMessages({ query: "offline" }, { signal: new AbortController().signal }),
      1_000,
    );
    check("a transport failure on search is network_error, not aborted",
      transport.error?.name === "SlackMessagesApiError" &&
        transport.error.code === "network_error" && transport.error.message === "fetch failed");
  }

  // Existing post()/get() callers keep their timeouts and request shape.
  {
    const markReadCalls = [];
    const api = createSlackMessagesApi({
      fetchImpl: (path, options) => {
        markReadCalls.push({ path, options });
        return abortableHang(path, options);
      },
      readTimeoutMs: 5,
      writeTimeoutMs: 250,
    });
    const started = Date.now();
    const request = api.markRead(ref("C1"), {
      throughTs: "1710000002.000300",
      identityKey: "T123:U456",
    });
    const early = await settleWithin(request, 60);
    const late = await settleWithin(request, 2_000);
    check("markRead still waits out the write timeout, not the read timeout",
      early.state === "pending" && late.state === "rejected" &&
        late.error?.code === "network_error" && /timed out/i.test(late.error.message) &&
        Date.now() - started >= 200);
    const markReadOptions = markReadCalls[0]?.options;
    check("markRead still POSTs JSON with only its own abortable signal",
      markReadCalls.length === 1 && markReadOptions?.method === "POST" &&
        markReadOptions.headers?.["content-type"] === "application/json" &&
        markReadOptions.signal instanceof AbortSignal &&
        Object.keys(markReadOptions).sort().join(",") === "body,headers,method,signal");

    const statusCalls = [];
    const statusApi = createSlackMessagesApi({
      fetchImpl: (path, options) => {
        statusCalls.push({ path, options });
        return abortableHang(path, options);
      },
      readTimeoutMs: 5,
      writeTimeoutMs: 10_000,
    });
    const statusOutcome = await settleWithin(statusApi.status(), 1_000);
    check("get() reads still use the read timeout and a no-store GET",
      statusOutcome.error?.code === "network_error" &&
        statusCalls[0]?.options?.method === undefined &&
        statusCalls[0]?.options?.cache === "no-store");
  }
}

finish("probe-slack-messages-frontend");
