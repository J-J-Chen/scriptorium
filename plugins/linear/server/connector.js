// @ts-check
// plugins/linear/server/connector.js — the Linear notification connector (phase 3
// increment 3.11, M3; notification-sources.js held it until then): the pure
// mapper from a Linear inbox notification to the store's canonical partial, its
// in-dashboard deep link, and the connector registerExternalConnectors built
// for `readLinear`. Alerting intent (v1, gated by the store's source DND policy):
//   linear assign/mention/review/PR -> action         ; other -> fyi
import { healthFromResult } from "../../../plugin-sdk.js";

function linearInboxDeepLink(n) {
  const id = typeof n?.id === "string" ? n.id.trim() : "";
  return id ? `#open=linear:${encodeURIComponent(id)}` : "";
}

export function mapLinear(n) {
  const sig = `${n.type || ""} ${n.label || ""}`.toLowerCase();
  const action = /assign|mention|review|comment|pr|pull request/.test(sig);
  return {
    localId: n.id,
    type: "linear",
    priority: action ? "action" : "fyi",
    title: n.title || "Linear",
    body: n.summary || [n.label, n.actor].filter(Boolean).join(" · ") || "",
    groupKey: n.id,
    ts: n.createdAt ? Date.parse(n.createdAt) || undefined : undefined,
    // Clicks stay in the dashboard Inbox, like Slack → Messages. The Linear
    // web URL remains on `raw` for the explicit Open-in-Linear control.
    deepLink: linearInboxDeepLink(n),
    raw: n,
  };
}

// Registers the Linear connector on `store` (ctx.notifications: false with the
// store off), as registerExternalConnectors did for deps.readLinear.
export function registerLinearConnector(store, deps = {}) {
  const last = {}; // source -> last read result, for health()

  if (deps.readLinear) {
    store.registerConnector({
      source: "linear",
      reconcileIntervalMs: deps.linearIntervalMs || 15000,
      reconcile: async () => {
        const r = (last.linear = await deps.readLinear());
        return (r.notifications || []).map(mapLinear).filter((p) => p.localId);
      },
      markReadUpstream: deps.markLinearRead,
      health: () => healthFromResult(last.linear),
    });
  }
}
