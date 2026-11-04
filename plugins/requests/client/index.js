// plugins/requests/client/index.js — the requests plugin's client entry (phase
// 3 increment 3.17; app.js registered all of this as owner "legacy" until
// then). activate(host) mounts the ✦ chip, the console's two key-ladder pages
// with the b/y/u/v verbs (commandKey), the `r` key and its Back entry, then
// starts the console: the toggle and the one ship-toast feed (host.events'
// `requests` topic, else the SSE stream, 5.19), and a persisted open
// console's restore. The loader runs it only while the server runs the
// plugin, so a server without it opens no stream and no socket.
import { overlaysSlice } from "/js/core/state.js";
import { saveStateSoon, setStatus } from "/js/core/persistence.js";
import { integrationOffNotice } from "/js/core/integrations.js";
import {
  blurRequestsList,
  cancelRequestDelete,
  closeRequestsView,
  focusComposer,
  handleRequestsListKey,
  initRequests,
  markComplete,
  openRequestsView,
  renderNewRequestForm,
  requestsSearchOverlayEl,
  restartButtonState,
  restartServer,
  requestsState,
  requestsToggleEl,
  requestsViewEl,
  selectRequest,
  showRequestsSearch,
  switchRequestsPane,
  toggleRequestsView,
} from "./requests.js";

export function activate(host) {
  // The rightmost item in the top bar (the plugin's styles.css orders it last
  // in the chip slot).
  host.topbar.addChip({ id: "requests", order: 9000, build: () => requestsToggleEl });

  // The requests search overlay owns the keyboard while open; its own handler
  // (handleRequestsSearchKeydown) drives Escape/arrows/Enter.
  host.pages.register({
    id: "requests-search",
    order: 800,
    isOpen: () => !requestsSearchOverlayEl.hidden,
    handleKey: () => true,
  });

  host.pages.register({
    id: "requests",
    order: 1600,
    title: "Requests",
    isOpen: () => !requestsViewEl.hidden,
    open: openRequestsView,
    close: closeRequestsView,
    handleKey(event, { key, typing, activeElement, handleCommandKey, handleLeaderKey, startLeader }) {
      if (key === "Escape") {
        event.preventDefault();
        // An open Delete confirm backs out first (5.15), whatever holds focus.
        if (cancelRequestDelete()) return true;
        if (requestsState.listFocused) {
          blurRequestsList();
          setStatus("Requests");
        } else if (requestsState.composing && requestsState.items[0]) {
          selectRequest(requestsState.items[0].id);
        } else if (typing && activeElement && requestsViewEl.contains(activeElement)) {
          // Esc just leaves the focused text buffer (e.g. the follow-up composer),
          // like the list pane blurs on Esc. A second Esc then closes the view.
          activeElement.blur();
          setStatus("Requests");
        } else {
          closeRequestsView();
        }
        return true;
      }
      // Tab (either direction) moves between the view's two panes — the request
      // list and the detail pane. It runs BEFORE the typing gate below on
      // purpose: the composer and the new-request form own DOM focus, and Tab is
      // the way back out of them (requests.js walks the pane's own text fields
      // first, so the form still tabs field-to-field).
      if (key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        switchRequestsPane(event.shiftKey ? -1 : 1);
        return true;
      }
      // While the overlay is open it owns the keyboard, so only focus on its OWN
      // inputs counts as typing. A background terminal that still holds focus must
      // not swallow "/" or the leader comma (otherwise pressing "/" does nothing).
      const typingInRequests = typing && requestsViewEl.contains(activeElement);
      // Leader chords (,r ,y ,u) work inside the requests view too, but not while
      // typing in its inputs — there a comma is just a comma.
      if (!typingInRequests && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (overlaysSlice.get().leader) {
          event.preventDefault();
          handleLeaderKey(key);
          return true;
        }
        if (key === ",") {
          event.preventDefault();
          startLeader();
          return true;
        }
        // "/" opens the dedicated requests search window, matching the main page.
        if (key === "/") {
          event.preventDefault();
          blurRequestsList();
          showRequestsSearch();
          return true;
        }
        // With the left list focused (via ,c), j/k/g/G scroll it like the main page.
        if (requestsState.listFocused && handleRequestsListKey(key, event)) {
          return true;
        }
        // Bare command keys work in the requests view too (r closes it, y/u/v/b are
        // the request-local actions through commandKey below, m/t/e/c/p/w/q/z the
        // global ones) — the requests list binds no command letter, so this is
        // purely additive. Runs after the list-nav keys above so j/k/g/G/l keep
        // their scroll meaning.
        if (handleCommandKey(key, { shiftKey: event.shiftKey })) {
          event.preventDefault();
          return true;
        }
      }
      // Let the requests view own its inputs; don't run workspace vim keys.
      return true;
    },
    // The request-local verbs of four core letters, while the console is open
    // (search.js asks before its own meaning, whichever path the key came by):
    // b marks the open request complete, y files a new feature (Shift+Y still
    // walks the WAKE lane), u a new bug, v focuses the follow-up composer.
    commandKey(key, { shiftKey = false } = {}) {
      if (!requestsState.open) return false;
      if (key === "b") {
        if (requestsState.detailId && !requestsState.composing) markComplete(requestsState.detailId, true);
        return true;
      }
      if (key === "y" && !shiftKey) {
        renderNewRequestForm("feature");
        return true;
      }
      if (key === "u") {
        renderNewRequestForm("bug");
        return true;
      }
      if (key === "v") {
        focusComposer();
        return true;
      }
      return false;
    },
  });

  // `r` toggles the console (gated like every integration key: off, it is
  // consumed and only toasts; a page already open still closes on it).
  host.keys.bind({
    key: "r",
    help: "Requests",
    run() {
      if (requestsState.open || integrationOffNotice("requests")) toggleRequestsView();
    },
  });

  // Not a header service, but Back closes the console too.
  host.nav.register({
    id: "requests",
    order: 250,
    close() {
      if (requestsState.open) closeRequestsView();
    },
  });

  // The Restart button's flow, shared: the Settings page's "restart to apply"
  // bar (public/js/settings-page.js) runs it while this plugin is on.
  host.services.provide("server-restart", { run: restartServer, state: restartButtonState });

  // The toggle and the ship-toast feed (host.events), then a persisted open console
  // (boot's restore until 3.17); openRequestsView declines when /api/config
  // says the console is off, and the persisted flag is left as it was. A page
  // that opened since boot handed off (a deep link, a key) wins: the console
  // stays shut and forgets it was open, as that page would have closed it.
  initRequests(host);
  if (overlaysSlice.get().requestsOpen && overlaysSlice.get().viewOpenedSinceBoot) {
    overlaysSlice.set({ requestsOpen: false });
    saveStateSoon();
  } else if (overlaysSlice.get().requestsOpen) {
    openRequestsView();
  }
}
