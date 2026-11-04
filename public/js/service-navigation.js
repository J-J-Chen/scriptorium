// One global entry per service. Existing views own their layouts and state;
// this header only routes navigation and reflects the surface actually visible.
// The services are the plugin host's nav groups (core/plugin-host.js; the
// slack, linear, requests and pr-reviews plugins register their Slack, Linear,
// Requests and Reviews groups), walked by
// order: the first group with an open view is the visible service, each group
// syncs its own header markup, and Back closes every group.
import { tabsEl } from "./core/dom.js";
import { pluginHost } from "./core/plugin-host.js";

const byId = (id) => document.getElementById(id);
const lastViews = new Map(); // group id -> the view it showed last
const wired = new Set();
let syncQueued = false;
let initialized = false;

function visibleService() {
  for (const group of pluginHost.nav.list()) {
    for (const { view, isOpen } of group.views) {
      if (isOpen()) return { service: group.id, view };
    }
  }
  return { service: null, view: null };
}

function syncNavigation() {
  const { service, view } = visibleService();
  if (service) lastViews.set(service, view);
  byId("serviceNavigation").hidden = !service;
  for (const group of pluginHost.nav.list()) group.sync?.(service, view);
  tabsEl.hidden = Boolean(service);
  window.dispatchEvent(new CustomEvent("service-navigation:changed", { detail: { service, view } }));
}

function scheduleSync() {
  if (syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => { syncQueued = false; syncNavigation(); });
}

function backToWorkspace() {
  // A group whose page remembers where focus was when it opened (Reviews: a
  // workspace terminal in edit mode keeps typing after ← like after `o`)
  // restores it; otherwise focus lands on the keyboard sink as before. Decided
  // before anything closes.
  const restoring = new Set(pluginHost.nav.list().filter((group) => group.leaveRestoresFocus?.()).map((group) => group.id));
  for (const group of pluginHost.nav.list()) group.close({ restoreFocus: restoring.has(group.id) });
  syncNavigation();
  if (!restoring.size) byId("keyboardSink")?.focus({ preventScroll: true });
}

function openService(service) {
  if (visibleService().service === service) { backToWorkspace(); return; }
  const group = pluginHost.nav.get(service);
  if (!group?.open) return;
  group.open(lastViews.get(service) ?? group.defaultView);
  syncNavigation();
  group.afterOpen?.();
}

function handleHeaderKeydown(event) {
  // Header controls keep native keyboard activation/tabbing instead of sending
  // Enter/Space/Tab into the underlying conversation or issue keyboard router.
  if ((event.target.id === "usageBar" &&
       ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", " ", "Enter"].includes(event.key)) ||
      event.key === "Tab" ||
      ((event.key === "Enter" || event.key === " ") && event.target.closest("button,a"))) {
    event.stopPropagation();
  }
}

function wireGroup(group) {
  if (wired.has(group.id)) return;
  wired.add(group.id);
  group.wire?.({ openService, handleHeaderKeydown });
}

export function initServiceNavigation() {
  initialized = true;
  for (const group of pluginHost.nav.list()) wireGroup(group);
  // A plugin's group registers after boot (plugin-loader.js): wire and show it then.
  pluginHost.nav.onAdd((group) => {
    if (!initialized) return;
    wireGroup(group);
    scheduleSync();
  });
  byId("serviceBack").addEventListener("click", backToWorkspace);
  byId("serviceNavigation").addEventListener("keydown", handleHeaderKeydown);
  byId("usageBar").addEventListener("keydown", handleHeaderKeydown);
  window.addEventListener("service-view:changed", scheduleSync);
  window.addEventListener("top-level-view:open", scheduleSync);
  syncNavigation();
}
