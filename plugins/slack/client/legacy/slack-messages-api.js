// slack-messages-api.js — narrow browser client for the custom Slack message
// surface. Credentials stay on the server; this module only handles the local
// text-first HTTP contract and never retries writes. Requests go through
// core/api.js apiFetch (4.5a); this module keeps its timeouts, its error class
// and its codes.
import { ApiError, apiFetch } from "/js/core/api.js";

class SlackMessagesApiError extends Error {
  constructor(message, options = {}) {
    super(message || "Slack request failed.");
    this.name = "SlackMessagesApiError";
    this.status = options.status || 0;
    this.code = options.code || "request_failed";
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

// apiFetch's ApiError as this client's own: an unreadable 2xx (or one that is
// not an object), or a refusal read from its body ({} when that is not an
// object). A transport failure (status 0) goes on as is, its message kept.
function slackError(error) {
  if (!(error instanceof ApiError) || error.status === 0) return error;
  if (error.status >= 200 && error.status < 300) {
    return new SlackMessagesApiError("Slack returned an unreadable response.", {
      status: error.status,
      code: "invalid_response",
    });
  }
  const payload = error.body && typeof error.body === "object" && !Array.isArray(error.body) ? error.body : {};
  return new SlackMessagesApiError(payload.error || `Slack request failed (${error.status}).`, {
    status: error.status,
    code: payload.code,
    retryAfterMs: payload.retryAfterMs,
  });
}

function queryString(options = {}) {
  const query = new URLSearchParams();
  if (options.cursor) query.set("cursor", options.cursor);
  if (options.limit) query.set("limit", String(options.limit));
  if (options.cached) query.set("cached", "1");
  if (options.fresh) query.set("fresh", "1");
  const value = query.toString();
  return value ? `?${value}` : "";
}

export function createSlackMessagesApi({
  // Unset, apiFetch resolves the global fetch LIVE at each call: app-level
  // browser probes stub `window.fetch` after the modules have evaluated, and a
  // captured reference would escape to the real server. (Probes that need a
  // deterministic transport inject their own fetchImpl.)
  fetchImpl,
  readTimeoutMs = 20_000,
  writeTimeoutMs = 30_000,
  uploadTimeoutMs = 120_000,
} = {}) {
  // `signal` lets a caller cancel a superseded read; its abort surfaces as
  // code "aborted", never as the timeout's "network_error".
  async function requestWithTimeout(path, options, timeoutMs, signal = null) {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
    const cancel = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await apiFetch(path, { ...options, signal: controller.signal, expect: "object", fetchImpl });
    } catch (error) {
      if (signal?.aborted) {
        throw new SlackMessagesApiError("Slack request canceled.", { code: "aborted" });
      }
      if (controller.signal.aborted) {
        throw new SlackMessagesApiError("Slack request timed out.", {
          code: "network_error",
        });
      }
      throw slackError(error);
    } finally {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  async function get(path) {
    try {
      return await requestWithTimeout(
        path,
        {
          headers: { accept: "application/json" },
          cache: "no-store",
        },
        readTimeoutMs,
      );
    } catch (error) {
      if (error instanceof SlackMessagesApiError) throw error;
      throw new SlackMessagesApiError(error?.message || "Unable to reach Slack.", {
        code: "network_error",
      });
    }
  }

  async function post(path, body, { timeoutMs = writeTimeoutMs, signal = null } = {}) {
    try {
      return await requestWithTimeout(
        path,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
        signal,
      );
    } catch (error) {
      if (error instanceof SlackMessagesApiError) throw error;
      throw new SlackMessagesApiError(error?.message || "Unable to reach Slack.", {
        code: "network_error",
      });
    }
  }

  async function remove(path, body) {
    try {
      return await requestWithTimeout(
        path,
        {
          method: "DELETE",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        writeTimeoutMs,
      );
    } catch (error) {
      if (error instanceof SlackMessagesApiError) throw error;
      throw new SlackMessagesApiError(error?.message || "Unable to reach Slack.", {
        code: "network_error",
      });
    }
  }

  async function upload(path, form) {
    try {
      return await requestWithTimeout(
        path,
        {
          method: "POST",
          headers: { accept: "application/json" },
          // Let fetch supply the multipart boundary. Setting Content-Type here
          // would produce an invalid body and would also encourage base64 JSON
          // copies of potentially large files.
          body: form,
        },
        uploadTimeoutMs,
      );
    } catch (error) {
      if (error instanceof SlackMessagesApiError) throw error;
      throw new SlackMessagesApiError(error?.message || "Unable to reach Slack.", {
        code: "network_error",
      });
    }
  }

  async function readPage(path, options = {}) {
    try {
      return await get(`${path}${queryString(options)}`);
    } catch (error) {
      // Concurrent writes can invalidate both timeline and conversation-list
      // pages. Reads are safe to retry once, always through a fresh generation.
      if (error.code === "slack_view_changed" && !options.cached) {
        return get(`${path}${queryString({ ...options, fresh: true })}`);
      }
      throw error;
    }
  }

  async function readView(ref, options = {}) {
    const conversationId = encodeURIComponent(ref.conversationId);
    const path = ref.threadTs
      ? `/api/slack/messages/conversations/${conversationId}/threads/${encodeURIComponent(ref.threadTs)}`
      : `/api/slack/messages/conversations/${conversationId}/history`;
    return readPage(path, options);
  }

  return {
    status: () => get("/api/slack/messages/status"),
    directory: () => get("/api/slack/messages/directory"),
    conversations: (options = {}) =>
      readPage("/api/slack/messages/conversations", options),
    conversation: (conversationId) =>
      readPage(`/api/slack/messages/conversations/${encodeURIComponent(conversationId)}`),
    threads: (options = {}) => readPage("/api/slack/messages/threads", options),
    wakes: () => get("/api/slack/messages/wakes"),
    // Full-text message search for the "/" overlay. A read sent as POST so the
    // typed text stays out of URLs; never retried (each call spends Slack's
    // per-user search budget).
    searchMessages: ({ query, cursor = null }, { signal = null } = {}) =>
      post(
        "/api/slack/messages/search",
        { query, ...(cursor ? { cursor } : {}) },
        { timeoutMs: readTimeoutMs, signal },
      ),
    // Per-channel notification levels. Local server state only — no Slack
    // traffic — so hiding muted destinations costs nothing.
    notifyLevels: () => get("/api/slack/notifications/channels"),
    setNotifyLevel: (input) =>
      post("/api/slack/notifications/mode", {
        id: input.id,
        name: input.name || "",
        level: input.level,
      }),
    // Followed ("subscribe to updates") threads: server state, plus the
    // thread's Slack subscription (the response's `slack` says how that went).
    threadSubscriptions: () => get("/api/slack/notifications/threads"),
    setThreadSubscription: (input) =>
      post("/api/slack/notifications/thread", {
        conversationId: input.conversationId,
        threadTs: input.threadTs,
        name: input.name || "",
        followed: Boolean(input.followed),
      }),
    createWake: (ref, input) =>
      post("/api/slack/messages/wakes", {
        ref,
        title: input.title,
        commandId: input.commandId,
        ...(input.sleepAt === undefined ? {} : { sleepAt: input.sleepAt }),
      }),
    deleteWake: (id, commandId) =>
      remove("/api/slack/messages/wakes", { id, commandId }),
    readView,
    markRead: (ref, input) =>
      post(
        `/api/slack/messages/conversations/${encodeURIComponent(ref.conversationId)}/read`,
        {
          throughTs: input.throughTs,
          threadTs: ref.threadTs || null,
          identityKey: input.identityKey,
        },
      ),
    postMessage: (ref, input) =>
      post(`/api/slack/messages/conversations/${encodeURIComponent(ref.conversationId)}/post`, {
        text: input.text,
        threadTs: ref.threadTs || null,
        replyBroadcast: false,
        commandId: input.commandId,
      }),
    updateMessage: (ref, input) =>
      post(`/api/slack/messages/conversations/${encodeURIComponent(ref.conversationId)}/update`, {
        ts: input.ts,
        text: input.text,
        commandId: input.commandId,
      }),
    uploadFile: (ref, input) => {
      const form = new FormData();
      form.set("file", input.file, input.file.name);
      form.set("text", input.text || "");
      form.set("threadTs", ref.threadTs || "");
      form.set("commandId", input.commandId);
      return upload(
        `/api/slack/messages/conversations/${encodeURIComponent(ref.conversationId)}/files`,
        form,
      );
    },
    changeReaction: (input) =>
      post("/api/slack/messages/reaction", {
        conversationId: input.conversationId,
        ts: input.ts,
        name: input.name,
        action: input.action,
        commandId: input.commandId,
      }),
  };
}
