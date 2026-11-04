// widgets/frame.js — shared top-bar widget-frame helpers.
// The DND toggle (linear/gmail/slack/gcal) and the document-level dropdown closer
// (all five widgets) were copy-pasted per widget; this is the one copy. So is
// the "Disconnect…" item with its confirm step (2.7).
import { escapeHtml } from "../core/util.js";
import { setNotificationSourceDnd, notificationSourceDndState } from "../notifications/dnd.js";

// The optimistic, revision-fenced, server-confirmed DND toggle. Each widget keeps
// its own *Dnd / *DndPending / *DndRevision / *DndRefreshAfterPending module state
// and passes accessors; beforeToggle + onSettle carry gcal's reminder-evidence
// hooks (invalidate before, queue after). onSettle receives the "refresh after
// pending" flag the epoch-event handler may have set while the write was in flight.
export function createDndToggle({
  source,
  isPending,
  setPending,
  getUi,
  setUi,
  bumpRevision,
  render,
  takeRefreshAfterPending,
  onSettle,
  beforeToggle,
}) {
  return async function dndToggle() {
    if (isPending()) return;
    beforeToggle?.();
    bumpRevision();
    setUi(!getUi());
    setPending(true);
    render();
    try {
      const response = await fetch("/api/notifications/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dnd: { sources: { [source]: getUi() } } }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`DND update failed (${response.status})`);
      setNotificationSourceDnd(
        source,
        data.dnd?.sources?.[source] === true,
        data.dnd?.epoch,
        data.dnd?.revision,
        data.dnd?.suppressedThrough?.[source],
      );
      setUi(notificationSourceDndState(source).enabled);
    } catch {
      // A policy frame can overtake a failed write. The shared seam is
      // revision-aware, so its confirmed value wins over the captured UI state.
      setUi(notificationSourceDndState(source).enabled);
    } finally {
      // Fence reads launched both before and during the config write, and re-read
      // shared truth at the last possible point (a pushed policy can land after
      // the response branch's read but before this cleanup runs).
      bumpRevision();
      setPending(false);
      setUi(notificationSourceDndState(source).enabled);
      render();
      onSettle(takeRefreshAfterPending());
    }
  };
}

// ONE document click + ONE keydown listener iterating every registered dropdown,
// in place of a per-widget pair. Outside-click closes; Escape runs
// onEscape(event) (default: close) and marks the event handled (preventDefault)
// and consumed (isEscapeConsumedByDropdown); any other key while open runs
// onKeydown (gcal's ArrowLeft/ArrowRight day navigation rides this). The first
// registration attaches the listeners; every widget shares the one registry.
const dropdowns = [];
let dropdownListenersAttached = false;
const consumedEscapes = new WeakSet();

// The closer runs before handleGlobalKeydown (it is attached at widget module
// evaluation), so the router asks this to stop an Escape that already closed a
// dropdown from also closing the page or overlay underneath: one Escape, one
// layer. Narrower than defaultPrevented, which other listeners may set.
export function isEscapeConsumedByDropdown(event) {
  return consumedEscapes.has(event);
}
export function registerDropdownCloser(entry) {
  dropdowns.push(entry);
  if (dropdownListenersAttached) return;
  dropdownListenersAttached = true;
  document.addEventListener("click", (event) => {
    for (const d of dropdowns) {
      if (d.isOpen() && !d.contains(event.target)) d.close();
    }
  });
  document.addEventListener("keydown", (event) => {
    for (const d of dropdowns) {
      if (!d.isOpen()) continue;
      if (event.key === "Escape") {
        (d.onEscape || d.close)(event);
        event.preventDefault();
        consumedEscapes.add(event);
        continue;
      }
      d.onKeydown?.(event);
    }
  });
}

// --- Disconnect (2.7) ----------------------------------------------------------
// POST /api/integrations/:id/disconnect unsets the integration's stored
// credentials and purges what this machine cached for it; nothing upstream is
// revoked. The item lives in a dropdown that its widget rebuilds on every poll,
// so the confirm step's state (open, pending, error, the Google checkbox) is kept
// here per id and every render reproduces it. A click on the item re-renders it
// in place and stops there: the document closer would otherwise see a detached
// target and shut the dropdown.
const DISCONNECT_NAMES = Object.freeze({ slack: "Slack", linear: "Linear", google: "Google" });
const disconnectStates = new Map(); // id -> { confirming, pending, error, forgetClient }
// Every dropdown wireDisconnectItem wired, with its id (Google's item sits in
// both Gmail's and Calendar's).
const disconnectHosts = []; // { id, dropdownEl }
const itemSelector = (id) => `.integration-disconnect[data-integration="${CSS.escape(id)}"]`;

// A re-render replaces the focused control (the widget's poll rebuilds its
// dropdown with innerHTML; the item's own steps use outerHTML), and focus falls
// to <body>, where Enter and the bare keys act on the page underneath. Every
// render of the item runs this first: when one of its controls holds focus,
// a microtask (after the render's synchronous DOM write) focuses the same
// control in the new markup, or Cancel, Disconnect…, Disconnect when it is
// gone or disabled. Focus a render moved on purpose is left where it is.
function keepDisconnectFocus(id) {
  const control = document.activeElement?.closest?.(`${itemSelector(id)} [data-disconnect]`);
  const host = control && disconnectHosts.find((entry) => entry.id === id && entry.dropdownEl.contains(control));
  if (!host) return;
  const wanted = control.dataset.disconnect;
  queueMicrotask(() => {
    const active = document.activeElement;
    if (control.isConnected || (active && active !== document.body)) return;
    const item = host.dropdownEl.querySelector(itemSelector(id));
    const target = [wanted, "cancel", "open", "confirm"]
      .map((name) => item?.querySelector(`[data-disconnect="${name}"]`))
      .find((el) => el && !el.disabled);
    target?.focus();
  });
}

function disconnectState(id) {
  if (!disconnectStates.has(id)) {
    disconnectStates.set(id, { confirming: false, pending: false, error: "", forgetClient: false });
  }
  return disconnectStates.get(id);
}

// The item's markup for integration `id`; `forgetClient` adds Google's
// "Forget client credentials" checkbox to the confirm step.
export function disconnectItemHtml(id, { forgetClient = false } = {}) {
  keepDisconnectFocus(id);
  const state = disconnectState(id);
  const name = DISCONNECT_NAMES[id] || id;
  if (!state.confirming) {
    return `<div class="integration-disconnect" data-integration="${escapeHtml(id)}">
        <button type="button" class="slack-connection-action integration-disconnect-open" data-disconnect="open">Disconnect ${escapeHtml(name)}…</button>
      </div>`;
  }
  // While a Disconnect is in flight its buttons are aria-disabled, not
  // disabled: a disabled button drops focus to <body>. The click handler
  // ignores them meanwhile.
  const busy = state.pending ? ' aria-disabled="true"' : "";
  const checkbox = forgetClient
    ? `<label class="integration-disconnect-forget"><input type="checkbox" data-disconnect="forget-client"${
        state.forgetClient ? " checked" : ""
      }${state.pending ? " disabled" : ""} /> Forget client credentials (the OAuth client ID and secret)</label>`
    : "";
  return `<div class="integration-disconnect is-confirming" data-integration="${escapeHtml(id)}" role="group" aria-label="Disconnect ${escapeHtml(name)}">
      <p class="chip-connect-help">Disconnect ${escapeHtml(name)}? Its stored credentials and everything cached for it on this machine are removed. Nothing changes in ${escapeHtml(name)} itself: revoke the access there if you want it gone upstream.</p>
      ${checkbox}
      ${state.error ? `<div class="chip-connect-error" role="alert">${escapeHtml(state.error)}</div>` : ""}
      <div class="integration-disconnect-actions">
        <button type="button" class="chip-connect-submit integration-disconnect-confirm" data-disconnect="confirm"${busy}>${
          state.pending ? "Disconnecting…" : "Disconnect"
        }</button>
        <button type="button" class="slack-connection-action" data-disconnect="cancel"${busy}>Cancel</button>
      </div>
    </div>`;
}

// A closed dropdown forgets an unanswered confirm step (a Disconnect in flight
// keeps its state: its answer re-renders it).
export function resetDisconnectItem(id) {
  const state = disconnectStates.get(id);
  if (state && !state.pending) Object.assign(state, { confirming: false, error: "", forgetClient: false });
}

// The error line for a refused Disconnect. 404 is an old server without the
// route; everything else carries the server's sentence (a 409 names the env
// line that would keep the integration connected).
function disconnectError(status, data) {
  if (status === 404) return "This server has no Disconnect yet: update the server, then try again.";
  return typeof data?.error === "string" && data.error ? data.error : `Couldn't disconnect (HTTP ${status}).`;
}

async function postDisconnect(id, state) {
  try {
    const response = await fetch(`/api/integrations/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(id === "google" && state.forgetClient ? { forgetClient: true } : {}),
    });
    const data = await response.json().catch(() => ({}));
    return response.ok && data.ok ? { ok: true, data } : { ok: false, error: disconnectError(response.status, data) };
  } catch {
    return { ok: false, error: "Couldn't reach the server. Try again." };
  }
}

// Wire the item inside `dropdownEl` (once per widget). `onDisconnected(data)`
// re-renders the widget as disconnected; every widget hears the window event
// `integration:disconnected` ({detail: {id, settings}}), so Gmail and Calendar both
// follow a Google Disconnect made from either.
export function wireDisconnectItem(dropdownEl, { id, forgetClient = false, onDisconnected }) {
  disconnectHosts.push({ id, dropdownEl });
  const rerender = () => {
    const el = dropdownEl.querySelector(itemSelector(id));
    if (el) el.outerHTML = disconnectItemHtml(id, { forgetClient });
    return dropdownEl.querySelector(itemSelector(id));
  };
  // Native button activation stays here: the shell's normal-mode Enter handler
  // would otherwise act on the page underneath before the click fires.
  dropdownEl.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest?.(`${itemSelector(id)} [data-disconnect]`)) {
      event.stopPropagation();
    }
  });
  dropdownEl.addEventListener("change", (event) => {
    const box = event.target.closest?.(`${itemSelector(id)} [data-disconnect="forget-client"]`);
    if (box) disconnectState(id).forgetClient = box.checked;
  });
  dropdownEl.addEventListener("click", async (event) => {
    const button = event.target.closest?.(`${itemSelector(id)} button[data-disconnect]`);
    if (!button) return;
    event.stopPropagation();
    const state = disconnectState(id);
    const action = button.dataset.disconnect;
    if (state.pending) return;
    if (action === "open") {
      Object.assign(state, { confirming: true, error: "", forgetClient: false });
      rerender()?.querySelector('[data-disconnect="cancel"]')?.focus();
      return;
    }
    if (action === "cancel") {
      Object.assign(state, { confirming: false, error: "" });
      rerender()?.querySelector('[data-disconnect="open"]')?.focus();
      return;
    }
    if (action !== "confirm") return;
    Object.assign(state, { pending: true, error: "" });
    rerender();
    const result = await postDisconnect(id, state);
    if (!result.ok) {
      Object.assign(state, { pending: false, error: result.error });
      rerender();
      return;
    }
    Object.assign(state, { confirming: false, pending: false, error: "", forgetClient: false });
    onDisconnected?.(result.data);
    // `settings` is the answer's {disabled, kept} (2.9b step 6): the keys it
    // turned off, which core/integrations.js marks for a reconnect.
    window.dispatchEvent(new CustomEvent("integration:disconnected", { detail: { id, settings: result.data?.settings || null } }));
  });
}
