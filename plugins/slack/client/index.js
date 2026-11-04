// plugins/slack/client/index.js — the slack plugin's client entry (phase 3
// increment 3.21; app.js registered all of this as owner "legacy" until then).
// activate(host) registers Messages (m) and, with the askSlack feature on, Ask
// Slack (?) as key-ladder pages and keys, the Slack service header group, the
// `slack` notification opener (WAKE's Slack watches open through it too), the
// chip's refresh on return (notifications on) and the slack.notifications
// service (search.js's u, Settings' Connect), then starts Messages, Ask Slack
// and the chip: its poll with the notifications feature on, the push stream
// with notifications, or messages + realtime (3.20b's live hints for an open
// Messages timeline; host.events' `slack` topic, else the SSE stream, 5.19).
// Since phase 4 increment 4.28b its modules live in client/legacy/ (moved out
// of public/js) and its page markup in markup.js (out of index.html): activate
// renders the markup at its index.html slots first, then imports the legacy
// modules (they read that markup when they load; nothing here imports one
// statically), then registers. Every await comes before the first
// registration, so the opener and the pages it opens are wired in one task.
import { integrationOffNotice } from "/js/core/integrations.js";
import { renderSlot } from "/js/core/html.js";
import { chip, overlays, pageTitle, pages, serviceNav } from "./markup.js";
import { dispatchSlackNotificationOpen, openSlackNotificationEntity, slackRefFromOpenTarget } from "./open-target.js";

// Each template of markup.js at its index.html slot (`<!-- slot:<name> -->`).
const MARKUP = Object.freeze([
  ["slack-page-title", pageTitle],
  ["slack-service-nav", serviceNav],
  ["slack-chip", chip],
  ["slack-pages", pages],
  ["slack-overlays", overlays],
]);

// The service header group's helpers (a copy per client: the linear and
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
  // The markup, then the legacy tree in one import (legacy/index.js: the
  // order the client's static imports evaluated them before 4.28b, the chip's,
  // Ask Slack's, Messages', all or nothing). A slot index.html lacks (a page
  // from before 4.28b, which still holds the markup itself) renders nothing.
  for (const [slot, template] of MARKUP) renderSlot(slot, template);
  const {
    openOldestSlackNotification,
    refreshSlackNotifications,
    startSlackNotifPolling,
    closeSlackSearch,
    handleSlackSearchKeydown,
    initSlackSearch,
    openSlackSearch,
    closeSlackMessages,
    handleSlackMessagesKeydown,
    initSlackMessages,
    isSlackMessagesOpen,
    toggleSlackMessages,
  } = await import("./legacy/index.js");

  // The plugin's features (its /api/config.plugins row): one the row does not
  // name is an older server's, so on, as before.
  const features = host.features || {};
  const on = (name) => !(name in features) || features[name] === "on";
  const ask = on("askSlack");
  const cards = on("notifications");
  const stream = cards || (on("messages") && on("realtime"));

  // The Messages page has its own two focus groups and Normal/Insert router.
  // Routed before the generic `typing` guard so Escape and the explicit send
  // chord still work while a per-window composer owns DOM focus. The page owns
  // its own leader table, so the WAKE bridges (source-context d/s/q and the
  // y/Y hot-lane walks: core's, app.js provides them as the core.wake service)
  // and the u notification walk are injected rather than imported there.
  // Messages registers first: a refused first registration (the loader dropped
  // this client at its 5s bound) starts nothing.
  const registered = host.pages.register({
    id: "slack-messages",
    order: 1200,
    title: "Messages",
    isOpen: isSlackMessagesOpen,
    open: () => { if (!isSlackMessagesOpen()) toggleSlackMessages(); },
    close: closeSlackMessages,
    handleKey(event) {
      const wake = host.services.get("core.wake");
      handleSlackMessagesKeydown(
        event,
        wake?.handleWakeContextKey,
        wake?.focusNextHotEvent,
        wake?.focusPrevHotEvent,
        openOldestSlackNotification,
      );
      return true;
    },
  });
  if (!registered) return;
  // Ask Slack, before every core rung but the dropdown closer (keyboard.js),
  // only with its feature on (its answers need a codex). True whenever it is
  // open (Escape closes it).
  if (ask) {
    host.pages.register({
      id: "slack-search",
      order: 100,
      title: "Ask Slack",
      open: openSlackSearch,
      close: closeSlackSearch,
      handleKey: (event) => handleSlackSearchKeydown(event),
    });
  }
  // Page keys (search.js's command table; 2.9c-gated: with Slack off in
  // Settings the key is still consumed but only toasts "Slack is off: enable it
  // in Settings". Only the opening direction is gated: a page already open
  // still closes on its key.)
  host.keys.bind({
    key: "m",
    help: "Slack messages",
    run() {
      if (isSlackMessagesOpen() || integrationOffNotice("slack")) toggleSlackMessages();
    },
  });
  // `?` opens Ask Slack (keyboard.js asks for it with its own guards; the
  // Slack-off toast is inside openSlackSearch).
  if (ask) host.keys.bind({ key: "?", help: "Ask Slack", run: () => openSlackSearch() });

  // The service header group (service-navigation.js), before Linear (200) and
  // Reviews (300).
  host.nav.register({
    id: "slack",
    order: 100,
    views: [
      ...(ask ? [{ view: "search", isOpen: () => !navEl("slackSearchView").hidden }] : []),
      { view: "messages", isOpen: isSlackMessagesOpen },
    ],
    defaultView: "messages",
    open(lastView) {
      if (ask && lastView === "search") {
        openSlackSearch();
      } else {
        closeSlackSearch({ restoreFocus: false });
        if (!isSlackMessagesOpen()) toggleSlackMessages();
      }
    },
    afterOpen: () => openDisconnectedChip("slack"),
    close() {
      closeSlackSearch({ restoreFocus: false });
      closeSlackMessages({ restoreFocus: false });
    },
    sync(service, view) {
      const group = navEl("slackServiceNavigation");
      group.hidden = service !== "slack";
      group.dataset.view = service === "slack" ? view : "";
      syncServiceToggle(navEl("slackServiceToggle"), service === "slack", "Slack");
      // Ask covers a retained Messages view. Only the visible mode is selected.
      navEl("slackMessagesToggle").classList.toggle("active", service === "slack" && view === "messages");
      navEl("slackMessagesToggle").setAttribute("aria-pressed", String(service === "slack" && view === "messages"));
    },
    wire({ openService, handleHeaderKeydown }) {
      navEl("slackServiceToggle").addEventListener("click", () => openService("slack"));
      navEl("slackWidget").addEventListener("keydown", handleHeaderKeydown);
      navEl("slackUpdatesToggle").addEventListener("click", (event) => {
        event.stopPropagation();
        navEl("slackToggle").click();
      });
    },
  });

  // The notification opener (notifications/transport.js): an #open=slack:…
  // target (an OS click), a toast click, and WAKE's woken Slack watches.
  host.notifications.onOpen("slack", {
    parse: slackRefFromOpenTarget,
    open: dispatchSlackNotificationOpen,
    openEntity: openSlackNotificationEntity,
  });

  // The chip's refresh on return (the host's default 3000ms floor), as
  // app.js's entry did, and the service core's u and Settings' Connect reach
  // it through (with the notifications feature off, both answer nothing).
  if (cards) host.refreshOnReturn(() => refreshSlackNotifications(), { id: "slack" });
  host.services.provide("slack.notifications", Object.freeze({
    refresh: (opts) => refreshSlackNotifications(opts),
    openOldest: (opts) => openOldestSlackNotification(opts),
  }));

  // Ask Slack's tab ships hidden (markup.js); Updates opens the chip's
  // dropdown, so it goes with the chip.
  navEl("slackSearchToggle").hidden = !ask;
  navEl("slackUpdatesToggle").hidden = !cards;

  // What app.js's boot did: Messages and Ask Slack, then the chip (it unhides
  // only with Slack on; off, it stays hidden) and the push stream.
  initSlackMessages();
  if (ask) initSlackSearch();
  startSlackNotifPolling({ cards, stream, events: host.events });
}
