// core/integrations.js — the FE gate on /api/config `integrations` (phase 2
// increment 2.9c). The server (2.9b) answers `integrations: {<id>: {enabled}}`
// with each integration's live setting; a disabled one shows no chip, starts
// no poller and its bare key toasts instead of opening a page.
//
//   integrationEnabled(id): only an explicit `enabled: false` is off. A config
//     without the field (a server older than 2.9b) or without that id, or no
//     config yet, keeps the integration on, as it always was (a page key
//     pressed before the config lands keeps its intent).
//   integrationChipOn(id): the widget gate (the four chips' render, refresh and
//     starter). False while the config is unknown, so a focus-return refresh
//     that beats /api/config at boot neither polls nor unhides a chip; then
//     integrationEnabled: a disabled integration's chip is hidden, so it never
//     nags, and an enabled but unconfigured one keeps its Connect.
//   integrationOffNotice(id): false after toasting "<Name> is off: enable it in
//     Settings" when `id` is off (the bare-key gate in search.js and Ask
//     Slack), else true.
//   refreshIntegrations(): re-reads /api/config after a Connect or a Settings
//     change, adopts its `integrations` into workspaceSlice.config and dispatches
//     INTEGRATIONS_CHANGED_EVENT, on which each widget re-renders (showing or
//     hiding its chip) and starts its poller if that is now on. A failed read
//     changes nothing.
//
// A Disconnect (2.9b) also turns its integration off (google: gmail and gcal),
// so its chip hides at once; the Settings page (2.10) turns it back on. 2.9c
// kept a disconnected chip for its Connect form through a per-browser
// reconnect mark (localStorage) until Settings existed; 2.10 retired it, and
// a browser's leftover mark is removed at load.
import { workspaceSlice } from "./state.js";
import { reportNotice } from "./persistence.js";

export const INTEGRATIONS_CHANGED_EVENT = "integrations:changed";

// 2.9c's reconnect marks, retired by 2.10: dropped once, whatever they held.
try {
  localStorage.removeItem("report-viewer-integration-reconnect-v1");
} catch {
  // Storage blocked: nothing to drop.
}

const INTEGRATION_NAMES = Object.freeze({
  slack: "Slack",
  linear: "Linear",
  gmail: "Gmail",
  gcal: "Calendar",
  prReviews: "Reviews",
  requests: "Requests",
});

export function integrationEnabled(id) {
  return workspaceSlice.get().config?.integrations?.[id]?.enabled !== false;
}

export function integrationChipOn(id) {
  return workspaceSlice.get().config ? integrationEnabled(id) : false;
}

export function integrationOffNotice(id) {
  if (integrationEnabled(id)) return true;
  reportNotice(`${INTEGRATION_NAMES[id] || id} is off: enable it in Settings`);
  return false;
}

export async function refreshIntegrations() {
  let integrations;
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (!response.ok) return false;
    integrations = (await response.json())?.integrations;
  } catch {
    return false;
  }
  if (!workspaceSlice.get().config || !integrations || typeof integrations !== "object") return false;
  workspaceSlice.get().config.integrations = integrations;
  window.dispatchEvent(new CustomEvent(INTEGRATIONS_CHANGED_EVENT, { detail: { integrations } }));
  return true;
}

// widgets/frame.js fires this after a successful Disconnect from any host (a
// chip, the Settings page), with the answer's `settings.disabled`: the
// integrations.<id>.enabled keys the server turned off (an env line can keep
// one on; it is not listed). This tab adopts them at once, as a re-read would.
window.addEventListener("integration:disconnected", (event) => {
  const disabled = Array.isArray(event.detail?.settings?.disabled) ? event.detail.settings.disabled : [];
  for (const key of disabled) {
    const id = /^integrations\.([A-Za-z]+)\.enabled$/.exec(String(key))?.[1];
    const integrations = workspaceSlice.get().config?.integrations;
    if (id && integrations && typeof integrations === "object") integrations[id] = { ...integrations[id], enabled: false };
  }
});
