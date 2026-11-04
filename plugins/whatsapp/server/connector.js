// plugins/whatsapp/server/connector.js — the whatsapp notification connector
// (phase 3 increment 3.6; notification-sources.js's mapWhatsapp and its
// registerExternalConnectors block until then). One fyi `whatsapp-chat` card
// per unread chat: WhatsApp for Mac already banners, so the card is the
// persistent "anything unread?" surface, never a second buzz. server/index.js
// registers it through ctx.notifications.registerConnector.
//
// Pure: imports nothing. `read` is the reader's single-flight snapshot (it
// stamps checkedAt on every read attempt for the degrade watchdog);
// `getEntity(id)` is the store's card for `whatsapp:<jid>`, or null.

const ms = (n) => Number(n) || 0;

// One card per unread chat (reader.js). Persisted to notifications.json, so it
// carries the chat name + count only — never the message preview. ts = the
// chat's last-message time (a new message advances it).
export function mapWhatsapp(chat) {
  const unread = Number(chat?.unread) || 0;
  return {
    localId: chat?.jid,
    type: "whatsapp-chat",
    priority: "fyi",
    title: chat?.name || "WhatsApp chat",
    body: unread > 0 ? `${unread} unread` : "Marked unread",
    groupKey: chat?.jid,
    ts: ms(chat?.activityTs ?? chat?.lastTs) || undefined,
    deepLink: "",
    raw: {
      jid: chat?.jid,
      kind: chat?.kind === "group" ? "group" : "dm",
      unread,
      mentions: Number(chat?.mentions) || 0,
    },
  };
}

// The store's connector contract ({source, reconcileIntervalMs, reconcile,
// probe, health}).
export function createWhatsappConnector({ read, getEntity = () => null, intervalMs = 15000 } = {}) {
  let last = null; // the last reconcile's read, for health()
  return {
    source: "whatsapp",
    reconcileIntervalMs: intervalMs,
    reconcile: async () => {
      const r = (last = await read());
      const chats = Array.isArray(r?.chats) ? r.chats : [];
      return chats
        .map((chat) => {
          // A listed chat IS unread. If probe() already resolved its card and
          // no newer message arrived (the user marked it unread again), the
          // store only reopens on advanced activity — so step one past the
          // card's own persisted ts. Keyed on the STORE's state, not connector
          // memory, so it holds across restarts, probe-before-reconcile
          // ordering and chats with no message date.
          const base = ms(chat.lastTs);
          const held = typeof chat.jid === "string" ? getEntity(`whatsapp:${chat.jid}`) : null;
          const activityTs =
            held?.state === "resolved-upstream" && Number.isFinite(held.ts) && base <= held.ts
              ? held.ts + 1
              : base;
          return mapWhatsapp({ ...chat, activityTs });
        })
        .filter((p) => p.localId);
    },
    // reconcile is discover-only, so a chat read on the phone/Mac is cleared
    // here: 'read' ONLY from an authoritative (fresh, untruncated) read that
    // no longer lists the chat — muted/archived chats leave the set too.
    // Anything else fails open ('unknown').
    probe: async (ids) => {
      let r;
      try {
        r = await read();
      } catch {
        r = null;
      }
      const listed = new Set((r?.chats || []).map((c) => c.jid));
      const verdicts = new Map();
      for (const id of ids) {
        const jid = String(id).slice("whatsapp:".length);
        if (listed.has(jid)) verdicts.set(id, "unread");
        else verdicts.set(id, r?.complete ? "read" : "unknown");
      }
      return verdicts;
    },
    health: () => {
      const r = last;
      const checkedAt = Number.isFinite(r?.checkedAt) ? r.checkedAt : undefined;
      // App closed / not installed hides the chip; neither is a watchdog
      // condition.
      if (!r || r.state !== "error") return { state: "connected" };
      const detail = r.error?.detail || "WhatsApp read failed";
      if (r.error?.kind === "permission") {
        return { state: "auth-expired", detail: `${detail} — grant Full Disk Access to ${r.error.nodePath || "node"}`, checkedAt };
      }
      return { state: "degraded", detail, checkedAt };
    },
  };
}
