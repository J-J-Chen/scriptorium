// plugins/linear/client/index.js — the linear plugin's client entry (phase 3
// increment 3.11; app.js registered all of this as owner "legacy" until then).
// activate(host) renders the plugin's page markup (markup.js) at its
// index.html slots, then loads the legacy FE (client/legacy/, out of public/js
// since 4.28b), then registers the Plan (z) and Inbox (a) key-ladder pages and
// keys, the Linear service header group, the `linear` notification opener
// (WAKE's openUrl included), the workspace popup's tickets field and the
// chip's refresh on return, then starts the pages and the chip's poll. The
// chip keeps its top-bar place, and starts hidden, so it shows only once the
// poll starts with Linear on (2.9c). The loader runs this only while the
// server runs the plugin. Nothing here imports a legacy module statically:
// they read the markup when they evaluate (top-level querySelector).
import { pluginHost } from "/js/core/plugin-host.js";
import { renderSlot } from "/js/core/html.js";
import { integrationOffNotice } from "/js/core/integrations.js";
import { chip, pageTitles, pages, searchOverlays, serviceNav } from "./markup.js";
import { dispatchLinearNotificationOpen, linearIdFromOpenTarget } from "./open-target.js";

// The service header group's helpers (a copy per client: the slack and
// pr-reviews plugins' have their own).
const navEl = (id) => document.getElementById(id);
function syncServiceToggle(button, open, label, suffix = "") {
  button.classList.toggle("active", open);
  button.setAttribute("aria-pressed", String(open));
  const text = `${open ? "Close" : "Open"} ${label}`;
  button.setAttribute("aria-label", text);
  button.title = `${text}${suffix}`;
}
// A disconnected chip's own dropdown (its Connect form) opens with its page.
function openDisconnectedChip(service) {
  const widget = navEl(`${service}Widget`);
  if (widget.classList.contains("is-disconnected") && !widget.classList.contains("open")) {
    navEl(`${service}Toggle`).click();
  }
}

export async function activate(host) {
  // The markup first, in page order, each at its slot (where index.html had it).
  renderSlot("linear-page-titles", pageTitles);
  renderSlot("linear-service-nav", serviceNav);
  renderSlot("linear-chip", chip);
  renderSlot("linear-pages", pages);
  renderSlot("linear-search", searchOverlays);
  // Then the legacy tree in one import (legacy/index.js: the order this file's
  // static imports evaluated them before 4.28b, all or nothing).
  const {
    refreshLinearNotifications,
    startLinearNotifPolling,
    closeLinearPlan,
    handleLinearPlanKeydown,
    initLinearPlan,
    isLinearPlanOpen,
    toggleLinearPlan,
    openInLinearApp,
    closeLinearInbox,
    handleLinearInboxKeydown,
    initLinearInbox,
    isLinearInboxOpen,
    openLinearInbox,
    toggleLinearInbox,
    workspaceTicketsField,
  } = await import("./legacy/index.js");

  // Key-ladder pages, between Messages (1200) and Reviews (1500), as before.
  // A refused first registration (the loader dropped this client at its 5s
  // bound) starts nothing: no pages, keys, nav, chip or poll.
  const registered = host.pages.register({
    id: "linear-plan",
    order: 1300,
    title: "Plan",
    isOpen: isLinearPlanOpen,
    open: () => { if (!isLinearPlanOpen()) toggleLinearPlan(); },
    close: closeLinearPlan,
    handleKey(event) {
      handleLinearPlanKeydown(event);
      return true;
    },
  });
  if (!registered) return;
  host.pages.register({
    id: "linear-inbox",
    order: 1400,
    title: "Linear",
    isOpen: isLinearInboxOpen,
    open: openLinearInbox,
    close: closeLinearInbox,
    handleKey(event) {
      handleLinearInboxKeydown(event);
      return true;
    },
  });
  // `z` opens Plan. `o` inside Plan is already "open Linear.app", so the
  // overlay uses a free letter rather than fighting that verb.
  host.keys.bind({
    key: "z",
    help: "Plan",
    run() {
      if (isLinearPlanOpen() || integrationOffNotice("linear")) toggleLinearPlan();
    },
  });
  // `a` opens Linear inbox. `n` is WAKE New Task; `i` is insert; `l` opens a
  // workspace from the list. The Linear diamond is the matching click target.
  host.keys.bind({
    key: "a",
    help: "Linear inbox",
    run() {
      if (isLinearInboxOpen() || integrationOffNotice("linear")) toggleLinearInbox();
    },
  });

  // The service header group (service-navigation.js), between Slack (100) and
  // Reviews (300). Opening it closes Ask Slack (the slack plugin's slack-search page's close).
  host.nav.register({
    id: "linear",
    order: 200,
    views: [
      { view: "plan", isOpen: isLinearPlanOpen },
      { view: "inbox", isOpen: isLinearInboxOpen },
    ],
    defaultView: "inbox",
    open(lastView) {
      pluginHost.pages.get("slack-search")?.close?.({ restoreFocus: false });
      if (lastView === "plan") {
        if (!isLinearPlanOpen()) toggleLinearPlan();
      } else {
        openLinearInbox();
      }
    },
    afterOpen: () => openDisconnectedChip("linear"),
    close() {
      closeLinearInbox({ restoreFocus: false });
      closeLinearPlan({ restoreFocus: false });
    },
    sync(service, view) {
      navEl("linearServiceNavigation").hidden = service !== "linear";
      syncServiceToggle(navEl("linearServiceToggle"), service === "linear", "Linear");
      navEl("linearInboxToggle").classList.toggle("active", service === "linear" && view === "inbox");
      navEl("linearInboxToggle").setAttribute("aria-pressed", String(service === "linear" && view === "inbox"));
    },
    wire({ openService, handleHeaderKeydown }) {
      navEl("linearServiceToggle").addEventListener("click", () => openService("linear"));
      navEl("linearWidget").addEventListener("keydown", handleHeaderKeydown);
      navEl("linearInboxToggle").addEventListener("click", openLinearInbox);
    },
  });

  host.notifications.onOpen("linear", {
    parse: (target) => linearIdFromOpenTarget(target) || null,
    open: dispatchLinearNotificationOpen,
    // A Linear task's URL from WAKE (wake.js): the desktop app, else (off, or
    // the app missing) the web app with a user activation; with none (an
    // OS-push click) it rejects, so WAKE falls back itself.
    label: "Linear",
    openUrl: (url) => openInLinearApp(url, { fallbackToBrowser: false }),
  });

  // The workspace popup's associated tickets (workspaceconfig.js runs it; its
  // markup stays in index.html, hidden until this field's setup shows it).
  host.workspaceConfig.addField(workspaceTicketsField);

  // Refresh on return (the host's default 3000ms floor), as app.js's entry did.
  host.refreshOnReturn(() => refreshLinearNotifications({ fresh: true }), { id: "linear" });
  // Settings' Connect refreshes the chip at once (settings-page.js).
  host.services.provide("linear.notifications", Object.freeze({ refresh: (opts) => refreshLinearNotifications(opts) }));

  // What app.js's boot did: the pages, then the chip's poll (it unhides the
  // chip only with Linear on; off, it stays hidden).
  initLinearPlan();
  initLinearInbox();
  startLinearNotifPolling();
}
