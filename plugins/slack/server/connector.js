// @ts-check
// plugins/slack/server/connector.js — the Slack notification connector (phase 3
// increment 3.20a, M3; notification-sources.js held it until then): the pure
// mapper from a Slack notification card to the store's canonical partial, its
// in-dashboard deep link, and the connector registerExternalConnectors built
// for `readSlack`. Alerting intent (v1, gated by the store's source DND policy):
//   slack DM / @-mention  -> action (OS when away)   ; channel "all" -> fyi
import { healthFromResult, slackTs } from "../../../plugin-sdk.js";

export function slackNotificationRef(n) {
  const explicitConversationId =
    typeof n?.ref?.conversationId === "string" ? n.ref.conversationId.trim() : "";
  if (explicitConversationId) {
    return {
      conversationId: explicitConversationId,
      threadTs:
        typeof n.ref.threadTs === "string" && n.ref.threadTs.trim()
          ? n.ref.threadTs.trim()
          : null,
      ts: typeof n.ref.ts === "string" && n.ref.ts.trim() ? n.ref.ts.trim() : null,
    };
  }

  const id = typeof n?.id === "string" ? n.id.trim() : "";
  if (!id) return null;
  const separator = n.type === "thread" || n.type === "thread-reply"
    ? id.indexOf(":")
    : -1;
  return {
    conversationId: separator > 0 ? id.slice(0, separator) : id,
    threadTs: separator > 0 ? id.slice(separator + 1) : null,
    ts: typeof n.latestTs === "string" && n.latestTs.trim() ? n.latestTs.trim() : null,
  };
}

function slackMessagesDeepLink(n) {
  const ref = slackNotificationRef(n);
  return ref
    ? `#open=${encodeURIComponent(`slack:${JSON.stringify(ref)}`)}`
    : "";
}

export function mapSlack(n) {
  const direct = Boolean(n.direct);
  // A channel left at the every-message default surfaces non-mention unread ->
  // fyi. DMs, and any channel the user DEMOTED (mentions / mentions+@channel /
  // muted), only ever produce a card for something addressed to them -> action.
  // `level` is the current field; `mode` is the legacy 2-value alias, and its
  // absence (thread cards, which carry no channel level) also reads as demoted —
  // a subscribed thread's replies are individually meaningful.
  const demoted = n.level ? n.level !== "all" : n.mode !== "all";
  const priority = direct || demoted ? "action" : "fyi";
  return {
    localId: n.id,
    type: direct ? "dm" : n.type === "thread" || n.type === "thread-reply" ? "thread-reply" : "mention",
    priority,
    title: n.title || n.label || "Slack",
    body: n.summary || n.actor || "",
    groupKey: n.id, // conversation-level: one card aggregates the unread slice
    ts: slackTs(n) || undefined,
    // Notification clicks stay inside the dashboard. The original Slack URLs
    // remain available on `raw` for explicit Open-in-Slack controls.
    deepLink: slackMessagesDeepLink(n),
    raw: n,
  };
}

// Registers the Slack connector on `store` (ctx.notifications: false with the
// store off), as registerExternalConnectors did for deps.readSlack.
export function registerSlackConnector(store, deps = {}) {
  const last = {}; // source -> last read result, for health()

  if (deps.readSlack) {
    store.registerConnector({
      source: "slack",
      reconcileIntervalMs: deps.slackIntervalMs || 60000,
      reconcile: async () => {
        const r = (last.slack = await deps.readSlack());
        return (r.notifications || []).map(mapSlack).filter((p) => p.localId);
      },
      markReadUpstream: deps.markSlackRead, // optional; off by default via config
      health: () => {
        const upstream = healthFromResult(last.slack);
        // Auth/API failures are the primary source verdict. Only consult the
        // optional live-transport signal after the last upstream read succeeded,
        // so a disconnected realtime channel cannot mask a token/scope problem.
        if (upstream.state !== "connected") return upstream;
        return deps.slackHealth?.() || upstream;
      },
    });
  }
}
