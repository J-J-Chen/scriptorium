// plugins/pr-reviews/client/index.js — the pr-reviews plugin's client entry
// (phase 3 increment 3.16; app.js registered all of this as owner "legacy"
// until then). activate(host) renders the Reviews markup (markup.js: the nav
// tab, its note, the chip, the page and the settings modal, each at its
// index.html slot), imports the Reviews modules (legacy/**, moved out of
// public/js with the markup out of index.html in 4.28b; they read that markup
// when they load), then registers the Reviews page, its settings modal and the
// chip's quick dropdown as key-ladder pages, `o` (`O`: the next review that
// needs you), the Reviews service header group and the `reviews` notification
// opener, then starts the page and the chip. The page's stylesheet is this
// plugin's styles.css. The loader runs this only while the server runs the
// plugin: off, nothing here loads, none of the markup is in the page and o/O
// are unbound.
// The only awaits come before the first registration: the opener and the page
// it opens are wired in one task. Nothing here imports legacy/** statically
// (it would load before its markup exists).
import { nothing, renderSlot } from "/js/core/html.js";
import { integrationOffNotice } from "/js/core/integrations.js";
import { chip, navGroup, navNote, page, settingsModal } from "./markup.js";
import { dispatchReviewsNotificationOpen, reviewsRunIdFromEntity, reviewsRunIdFromOpenTarget } from "./open-target.js";

// Each markup block and the index.html slot it renders at.
const MARKUP = [
  ["pr-reviews-nav", navGroup],
  ["pr-reviews-nav-note", navNote],
  ["pr-reviews-chip", chip],
  ["pr-reviews-page", page],
  ["pr-reviews-settings", settingsModal],
];

// The service header group's helpers (a copy per client: the slack and linear
// plugins' have their own).
const navEl = (id) => document.getElementById(id);
function syncServiceToggle(button, open, label, suffix = "") {
  button.classList.toggle("active", open);
  button.setAttribute("aria-pressed", String(open));
  const text = `${open ? "Close" : "Open"} ${label}`;
  button.setAttribute("aria-label", text);
  button.title = `${text}${suffix}`;
}

export async function activate(host) {
  // The markup first, then the modules that read it at evaluation (the
  // core/dom.js pattern) in one import (legacy/index.js: the order the static
  // imports evaluated them, all or nothing).
  for (const [slot, template] of MARKUP) renderSlot(slot, template);
  const {
    handleReviewsDropdownKeydown,
    initPrReviews,
    isReviewsDropdownOpen,
    closeReviewsPage,
    focusNextReviewNeedingYou,
    handleReviewsPageKeydown,
    initReviewsPage,
    isReviewsPageOpen,
    openReviewsPage,
    toggleReviewsPage,
    handleReviewsSettingsKeydown,
    isReviewsSettingsOpen,
  } = await import("./legacy/index.js");
  // The Reviews page covers the workspace: its Normal-mode keys (j/k ⏎ ⇧⏎ i f
  // O o, Escape closing one layer, and 1/2/3/r inside the Verdict menu) are
  // handled there and every other bare key is swallowed so workspace commands
  // can't act under it. A key inside a review xterm in Insert mode already went
  // to the agent (the page handler does nothing). The one key it declines is the
  // service switch (`m`), which falls through to the command table.
  // It registers first: a refused first registration (the loader dropped this
  // client at its 5s bound) starts nothing, and its markup leaves the page.
  const registered = host.pages.register({
    id: "reviews-page",
    order: 1500,
    title: "Reviews",
    isOpen: isReviewsPageOpen,
    open: openReviewsPage,
    close: closeReviewsPage,
    handleKey(event, ctx) {
      if (!handleReviewsPageKeydown(event) && ctx.handleCommandKey(ctx.key, { shiftKey: event.shiftKey })) {
        event.preventDefault();
      }
      return true;
    },
  });
  if (!registered) {
    for (const [slot] of MARKUP) renderSlot(slot, nothing);
    return;
  }
  // The Reviews settings modal owns the keyboard while open, like the
  // workspace config popup: Escape closes it, everything else stays with its
  // inputs. Its handler is the only path (no listener on the modal itself).
  host.pages.register({
    id: "reviews-settings",
    order: 500,
    isOpen: isReviewsSettingsOpen,
    handleKey(event) {
      handleReviewsSettingsKeydown(event);
      return true;
    },
  });
  // The Reviews quick dropdown (chip) routes its j/k/⏎/⇧⏎/Shift+R here, over
  // whatever page is underneath. A key it does not use falls through, so `m`
  // still switches services and the dropdown's own top-level-view listener
  // closes it. Its Escape was consumed by frame.js's closer (the ladder's first
  // rung).
  host.pages.register({
    id: "reviews-dropdown",
    order: 1000,
    isOpen: isReviewsDropdownOpen,
    handleKey: (event) => handleReviewsDropdownKeydown(event),
  });
  // `o` opens/leaves the Reviews page (like `m` for Messages); `O` jumps to the
  // next review session that needs you, opening the page. 2.9c-gated: with
  // Reviews off in Settings (the plugin still running until a restart) it is
  // still consumed but only toasts "Reviews is off: enable it in Settings";
  // only the opening direction is gated, so an open page still closes on it.
  // Inside the Linear Inbox/Plan `o` is their own "open in Linear" verb: their
  // ladder rungs run before the command table, so it never reaches here from
  // there.
  host.keys.bind({
    key: "o",
    help: "Reviews (O: the next review that needs you)",
    run({ shiftKey = false } = {}) {
      if (!(isReviewsPageOpen() && !shiftKey) && !integrationOffNotice("prReviews")) return;
      if (shiftKey) focusNextReviewNeedingYou();
      else toggleReviewsPage();
    },
  });
  // The service header group (service-navigation.js), after Slack (100),
  // Linear (200) and Requests' Back entry (250).
  host.nav.register({
    id: "reviews",
    order: 300,
    views: [{ view: "reviews", isOpen: isReviewsPageOpen }],
    // Reviews remembers where focus was when it opened (a workspace terminal in
    // edit mode keeps typing after ← like after `o`); the other pages land on
    // the keyboard sink.
    leaveRestoresFocus: () => isReviewsPageOpen() && navEl("slackSearchView")?.hidden !== false,
    close: ({ restoreFocus }) => closeReviewsPage({ restoreFocus }),
    sync(service) {
      // Reviews markup is optional (an instance with an older shell still boots).
      const reviewsNavigation = navEl("reviewsServiceNavigation");
      if (reviewsNavigation) reviewsNavigation.hidden = service !== "reviews";
      const reviewsToggle = navEl("reviewsServiceToggle");
      if (reviewsToggle) syncServiceToggle(reviewsToggle, service === "reviews", "Reviews", " (o)");
      const reviewsTab = navEl("reviewsPageTab");
      if (reviewsTab) {
        reviewsTab.classList.toggle("active", service === "reviews");
        reviewsTab.setAttribute("aria-pressed", String(service === "reviews"));
      }
    },
    // The chip's #reviewsServiceToggle is wired by widgets/pr-reviews.js
    // (toggleReviewsPage); the page tab here only (re)selects the page.
    wire() {
      navEl("reviewsPageTab")?.addEventListener("click", () => openReviewsPage());
    },
  });
  // The notification opener (notifications/transport.js): an #open=reviews:…
  // target (an OS click) and a toast click. The Reviews page opens the session
  // (and marks it read when it shows it); false lets transport mark it read
  // too, which keeps the server state right if the page declined.
  host.notifications.onOpen("reviews", {
    parse: reviewsRunIdFromOpenTarget,
    open: dispatchReviewsNotificationOpen,
    openEntity(entity) {
      dispatchReviewsNotificationOpen(reviewsRunIdFromEntity(entity));
      return false;
    },
  });
  // What app.js's boot did: the page (its snapshot subscriber starts the poll),
  // then the chip (it shows only with an enabled snapshot).
  initReviewsPage();
  initPrReviews();
}
