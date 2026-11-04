// widgets/linear.js — Linear notifications widget (unread-only).

import { escapeHtml, requestTimeAgo } from "/js/core/util.js";
import { createLatestResource } from "/js/core/latest.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";
import { INTEGRATIONS_CHANGED_EVENT, integrationChipOn, refreshIntegrations } from "/js/core/integrations.js";
import { openInLinearApp } from "../linear-client.js";
import { createDndToggle, disconnectItemHtml, registerDropdownCloser, resetDisconnectItem, wireDisconnectItem } from "/js/widgets/frame.js";
import {
  closeLinearInbox,
  isLinearInboxOpen,
  openLinearInbox,
  openLinearInboxAt,
} from "../linear-inbox.js";
import {
  NOTIFICATION_DND_CHANGED_EVENT,
  NOTIFICATION_DND_EPOCH_EVENT,
  notificationSourceDndState,
  setNotificationSourceDnd,
} from "/js/notifications/dnd.js";

// --- Linear notifications widget ---------------------------------------------
const linearWidgetEl = document.querySelector("#linearWidget");

const linearToggleEl = document.querySelector("#linearToggle");

const linearCountEl = document.querySelector("#linearCount");

const linearLatestEl = document.querySelector("#linearLatest");

const linearDndEl = document.querySelector("#linearDnd");

const linearClearEl = document.querySelector("#linearClear");

const linearDropdownEl = document.querySelector("#linearDropdown");

const LINEAR_API_KEYS_URL = "https://linear.app/settings/api";

let linearNotifs = [];

let linearConfigured = true;

let linearDnd = false;

let linearDndPending = false;

let linearDndRefreshAfterPending = false;

let linearDndRevision = 0;

// assume connected until the first poll says otherwise
let linearInboxUrl = "https://linear.app";

let linearDropdownOpen = false;

// The newest poll wins: a newer one, or Inbox marking cards read
// (dropLinearNotifs), aborts the poll in flight and drops its answer.
const linearNotificationsLoad = createLatestResource(async (signal, fresh) => {
  const response = await fetch(
    fresh ? "/api/linear/notifications?fresh=1" : "/api/linear/notifications",
    { signal },
  );
  return response.ok ? response.json() : null;
});

// An aborted fresh poll may never reach the server, so the polls after it
// read fresh until one answers.
let linearFreshOwed = false;

// A connected chip's click opens Inbox, so its dropdown (the notification cards
// and the "Disconnect Linear…" item) opens from a right-click anywhere on the
// chip: with nothing unread only the Linear mark and the bell show.
let linearMenuOpen = false;

// The widget shows while Linear is enabled (/api/config integrations, 2.9c:
// off, the chip stays hidden and nothing polls). Its state drives what's shown:
//   - not configured  -> a "Connect" button; the dropdown holds the paste-key form
//   - has notifications -> count badge + latest; the diamond / `a` opens Inbox
//   - configured empty -> the diamond / `a` opens Inbox
function inboxToggleTitle(prefix) {
  return `${prefix}${linearDnd ? " · Do Not Disturb" : ""} (a)`;
}

function renderLinearWidget() {
  if (!integrationChipOn("linear")) {
    linearWidgetEl.hidden = true;
    if (linearDropdownOpen) closeLinearDropdown();
    return;
  }
  linearWidgetEl.hidden = false;
  linearWidgetEl.classList.remove("is-disconnected", "is-empty", "has-notifs");
  linearWidgetEl.classList.toggle("is-dnd", linearDnd);
  linearLatestEl.textContent = "";
  linearWidgetEl.dataset.notifIds = linearNotifs.map((notif) => notif.id).join("\n");
  if (!linearConfigured) {
    linearWidgetEl.classList.add("is-disconnected");
    linearToggleEl.title = "Connect Linear";
  } else if (linearNotifs.length) {
    linearWidgetEl.classList.add("has-notifs");
    linearCountEl.textContent = String(linearNotifs.length);
    // Surface the most recent notification inline so the latest is visible
    // without opening Inbox.
    const latest = linearNotifs[0];
    linearLatestEl.textContent = latest.summary || latest.title || latest.label || "Notification";
    linearToggleEl.title = inboxToggleTitle(
      `${linearNotifs.length} Linear notification${linearNotifs.length === 1 ? "" : "s"}`,
    );
  } else {
    linearWidgetEl.classList.add("is-empty");
    linearToggleEl.title = inboxToggleTitle("Linear inbox");
  }
  const dndAction = `${linearDnd ? "Turn off" : "Turn on"} Do Not Disturb for Linear`;
  linearDndEl.setAttribute("aria-pressed", String(linearDnd));
  linearDndEl.setAttribute("aria-label", dndAction);
  linearDndEl.setAttribute("aria-disabled", String(linearDndPending));
  linearDndEl.title = dndAction;
  // Keep an open dropdown in sync; close it if the new state has nothing to show
  // (e.g. the last card was just cleared while the menu was open).
  if (linearDropdownOpen) {
    if (linearDropdownHasContent()) renderLinearDropdown();
    else closeLinearDropdown();
  }
}

function linearConnectFormHtml() {
  return `<div class="chip-dropdown-header"><span>Connect Linear</span></div>
    <div class="chip-connect">
      <p class="chip-connect-help">Paste a Linear <b>personal API key</b> to see your inbox here.</p>
      <ol class="chip-connect-steps">
        <li>Open <a href="${LINEAR_API_KEYS_URL}" target="_blank" rel="noopener">Linear → Settings → API</a>.</li>
        <li>Under <b>Personal API keys</b>, create a key.</li>
        <li>Paste it below and Connect.</li>
      </ol>
      <form class="chip-connect-form">
        <input
          class="chip-connect-input"
          type="password"
          placeholder="lin_api_…"
          autocomplete="off"
          spellcheck="false"
          aria-label="Linear personal API key"
        />
        <button class="chip-connect-submit" type="submit">Connect</button>
      </form>
      <div class="chip-connect-error" role="alert" hidden></div>
    </div>`;
}

// One notification card. The most recent (`featured`) gets a prominent treatment
// and an inline summary line so you can read the gist without opening Linear.
function linearNotifCardHtml(notif, featured) {
  const meta = [notif.actor, requestTimeAgo(notif.createdAt)].filter(Boolean).join(" · ");
  const summary =
    featured && notif.summary
      ? `<span class="chip-notif-summary">${escapeHtml(notif.summary)}</span>`
      : "";
  return `<div class="chip-notif${featured ? " is-featured" : ""}" role="menuitem" tabindex="0" data-id="${escapeHtml(
    notif.id,
  )}"${notif.url ? ` data-url="${escapeHtml(notif.url)}"` : ""}>
      <span class="chip-notif-label">${escapeHtml(notif.label || "Notification")}${
        featured ? `<span class="chip-notif-latest">Latest</span>` : ""
      }</span>
      <span class="chip-notif-title">${escapeHtml(notif.title || "Linear notification")}</span>
      ${summary}
      ${meta ? `<span class="chip-notif-meta">${escapeHtml(meta)}</span>` : ""}
      <button class="chip-notif-close" type="button" data-close="${escapeHtml(
        notif.id,
      )}" title="Close notification" aria-label="Close notification">✕</button>
    </div>`;
}

function renderLinearDropdown() {
  if (!linearConfigured) {
    // Don't rebuild the connect form over a half-typed key: the refocus
    // refresh re-renders right when the user returns from copying it.
    if (linearDropdownEl.querySelector(".chip-connect-form")) return;
    linearDropdownEl.innerHTML = linearConnectFormHtml();
    return;
  }
  if (!linearNotifs.length) {
    linearDropdownEl.innerHTML = `<div class="chip-dropdown-header"><span>Notifications</span></div>
      <div class="chip-empty">No notifications</div>${disconnectItemHtml("linear")}`;
    return;
  }
  const [latest, ...rest] = linearNotifs;
  const header = `<div class="chip-dropdown-header">
      <span class="chip-dropdown-count">${linearNotifs.length}</span>
      <span class="chip-dropdown-title">Notifications</span>
    </div>`;
  const cards = linearNotifCardHtml(latest, true) + rest.map((n) => linearNotifCardHtml(n, false)).join("");
  linearDropdownEl.innerHTML = `${header}${cards}${disconnectItemHtml("linear")}`;
}

function linearDropdownHasContent() {
  return !linearConfigured || linearNotifs.length > 0 || linearMenuOpen;
}

function openLinearDropdown() {
  if (linearDropdownOpen || !linearDropdownHasContent()) return;
  linearDropdownOpen = true;
  linearWidgetEl.classList.add("open");
  // Lift the top bar above the requests view (and other in-page overlays) so the
  // dropdown renders on top instead of being clipped behind them.
  document.body.classList.add("chip-popover-open");
  linearToggleEl.setAttribute("aria-expanded", "true");
  linearDropdownEl.hidden = false;
  renderLinearDropdown();
  const input = linearDropdownEl.querySelector(".chip-connect-input");
  if (input) input.focus();
}

function closeLinearDropdown() {
  linearMenuOpen = false;
  resetDisconnectItem("linear");
  if (!linearDropdownOpen) return;
  linearDropdownOpen = false;
  linearWidgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  linearToggleEl.setAttribute("aria-expanded", "false");
  linearDropdownEl.hidden = true;
}

function toggleLinearDropdown() {
  if (linearDropdownOpen) closeLinearDropdown();
  else openLinearDropdown();
}

// Open a Linear web URL in the desktop app via its `linear://` deep link.
// openInLinearApp (desktop-app deep link, browser fallback) moved to
// ../linear-client.js.
function openLinearNotif(notif) {
  // A card without its own target still opens the inbox — a click should
  // never silently go nowhere.
  openInLinearApp(notif?.url || linearInboxUrl || "https://linear.app");
  // Clicking a notification acknowledges it: dismiss it from the widget AND
  // mark it read in Linear itself — you're opening the thing, so its unread
  // badge in the real inbox shouldn't linger after the widget calls it
  // handled. The × close button stays local-only: hiding a card here
  // shouldn't erase its unread cue in Linear.
  if (notif?.id) {
    dismissLinearNotif(notif.id);
    markLinearNotifRead(notif.id);
  }
  closeLinearDropdown();
}

async function markLinearNotifRead(id) {
  try {
    await fetch("/api/linear/notifications/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
  } catch {
    /* best-effort — the local dismissal already hides the card */
  }
}

async function dismissLinearNotif(id) {
  linearNotifs = linearNotifs.filter((notif) => notif.id !== id);
  renderLinearWidget();
  try {
    await fetch("/api/linear/notifications/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
  } catch {
    /* dismissal is best-effort; it will reconcile on the next poll */
  }
}

async function clearLinearNotifs() {
  const ids = linearNotifs.map((notif) => notif.id);
  if (!ids.length) return;
  linearNotifs = [];
  renderLinearWidget();
  try {
    await fetch("/api/linear/notifications/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
  } catch {
    /* best-effort */
  }
}

function dropLinearNotifs(ids) {
  const drop = new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && id));
  if (!drop.size) return;
  // Abort any in-flight poll so its pre-ack snapshot cannot restore a card
  // Inbox just marked read.
  linearNotificationsLoad.cancel();
  linearNotifs = linearNotifs.filter((notif) => !drop.has(notif.id));
  renderLinearWidget();
}

export async function refreshLinearNotifications(options = {}) {
  if (!integrationChipOn("linear")) return;
  const dndRevision = linearDndRevision;
  if (options.fresh) linearFreshOwed = true;
  try {
    const result = await linearNotificationsLoad.load(linearFreshOwed);
    if (result.superseded) return;
    linearFreshOwed = false;
    const data = result.value;
    if (!data) return;
    linearNotifs = Array.isArray(data.notifications) ? data.notifications : [];
    linearConfigured = data.configured !== false;
    if (
      !linearDndPending &&
      dndRevision === linearDndRevision &&
      typeof data.dnd === "boolean"
    ) {
      setNotificationSourceDnd(
        "linear",
        data.dnd,
        data.dndEpoch,
        data.dndRevision,
        data.dndSuppressedThrough,
      );
      linearDnd = notificationSourceDndState("linear").enabled;
    }
    if (typeof data.inboxUrl === "string" && data.inboxUrl) linearInboxUrl = data.inboxUrl;
    renderLinearWidget();
  } catch {
    linearFreshOwed = false;
    /* best-effort; keep the last good values */
  }
}

const toggleLinearDnd = createDndToggle({
  source: "linear",
  isPending: () => linearDndPending,
  setPending: (v) => {
    linearDndPending = v;
  },
  getUi: () => linearDnd,
  setUi: (v) => {
    linearDnd = v;
  },
  bumpRevision: () => {
    linearDndRevision += 1;
  },
  render: renderLinearWidget,
  takeRefreshAfterPending: () => {
    const fresh = linearDndRefreshAfterPending;
    linearDndRefreshAfterPending = false;
    return fresh;
  },
  onSettle: (fresh) => {
    if (fresh) void refreshLinearNotifications();
  },
});

async function submitLinearConnect(form) {
  const input = form.querySelector(".chip-connect-input");
  const submit = form.querySelector(".chip-connect-submit");
  const errorEl = linearDropdownEl.querySelector(".chip-connect-error");
  const key = (input?.value || "").trim();
  if (!key) {
    input?.focus();
    return;
  }
  if (errorEl) errorEl.hidden = true;
  if (submit) {
    submit.disabled = true;
    submit.textContent = "Connecting…";
  }
  const fail = (message) => {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    if (submit) {
      submit.disabled = false;
      submit.textContent = "Connect";
    }
  };
  try {
    const response = await fetch("/api/linear/notifications/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      fail(data.error || "That key didn't work. Check it and try again.");
      return;
    }
    linearConfigured = true;
    closeLinearDropdown();
    // A Connect turns Linear on server-side: adopt the live gate so this tab
    // does not stay stale (and starts the poller if it was not running).
    await refreshIntegrations();
    await refreshLinearNotifications();
  } catch {
    fail("Couldn't reach the server. Try again.");
  }
}

let linearPollingStarted = false;

// From boot, once /api/config is known: enabled, the chip shows at once (no
// flash before the first poll) and the poll starts; disabled, neither, until
// a refreshed config turns it on (INTEGRATIONS_CHANGED_EVENT below).
export function startLinearNotifPolling() {
  if (linearPollingStarted) return;
  // Off: re-render, which hides the chip (undoing any stray earlier render).
  if (!integrationChipOn("linear")) {
    renderLinearWidget();
    return;
  }
  linearPollingStarted = true;
  linearWidgetEl.hidden = false;
  refreshLinearNotifications();
  // Linear has no Socket Mode equivalent (real-time would need a public webhook
  // endpoint), so we just poll faster: ~15s feels near-instant for a side
  // widget and stays far under Linear's rate limits. Server cache (~12s) keeps
  // multiple tabs from multiplying the actual API calls. It rests while the tab
  // is hidden; the host's refresh-on-return entry (client/index.js) is the one
  // refresh on return.
  everyWhileVisible(refreshLinearNotifications, 15000, { runOnReturn: false });
}

linearToggleEl.addEventListener("click", (event) => {
  event.stopPropagation();
  // A pointer click leaves the native button focused without a focus ring. On the
  // next keystroke (e.g. tapping Shift) the browser reclassifies it as keyboard
  // focus and paints the blue :focus-visible ring, which lingers until focus
  // leaves the window. This is a mouse-driven control (like macOS Notification
  // Center), so drop focus after a pointer click; keyboard activation
  // (event.detail === 0) keeps focus so the dropdown stays navigable.
  if (event.detail !== 0) linearToggleEl.blur();
  if (!linearConfigured) {
    toggleLinearDropdown();
    return;
  }
  closeLinearDropdown();
  if (isLinearInboxOpen()) {
    closeLinearInbox();
    return;
  }
  if (linearNotifs[0]?.id) openLinearInboxAt(linearNotifs[0].id);
  else openLinearInbox();
});

linearWidgetEl.addEventListener("contextmenu", (event) => {
  if (!linearConfigured || linearDropdownEl.contains(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  if (linearDropdownOpen) {
    closeLinearDropdown();
    return;
  }
  linearMenuOpen = true;
  openLinearDropdown();
});

linearClearEl.addEventListener("click", (event) => {
  event.stopPropagation();
  clearLinearNotifs();
});

linearDndEl.addEventListener("click", (event) => {
  event.stopPropagation();
  void toggleLinearDnd();
});

linearDndEl.addEventListener("keydown", (event) => {
  // Keep native button activation local. Without this, the shell's normal-mode
  // Enter handler pops the active workspace window out before the click fires.
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
});

window.addEventListener(NOTIFICATION_DND_CHANGED_EVENT, (event) => {
  if (event.detail?.source !== "linear") return;
  if (event.detail.epoch && event.detail.revision == null) return;
  linearDnd = event.detail.enabled === true;
  renderLinearWidget();
});

window.addEventListener("linear-notifications:changed", (event) => {
  const ids = event.detail?.ids;
  if (Array.isArray(ids) && ids.length) dropLinearNotifs(ids);
  if (event.detail?.refresh === false) return;
  void refreshLinearNotifications({ fresh: true });
});

window.addEventListener(NOTIFICATION_DND_EPOCH_EVENT, () => {
  if (linearDndPending) {
    linearDndRefreshAfterPending = true;
    return;
  }
  void refreshLinearNotifications();
});

linearDropdownEl.addEventListener("submit", (event) => {
  const form = event.target.closest(".chip-connect-form");
  if (!form) return;
  event.preventDefault();
  submitLinearConnect(form);
});

linearDropdownEl.addEventListener("click", (event) => {
  const closeButton = event.target.closest("[data-close]");
  if (closeButton) {
    event.stopPropagation();
    dismissLinearNotif(closeButton.dataset.close);
    return;
  }
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  const notif = linearNotifs.find((n) => n.id === item.dataset.id);
  openLinearNotif(notif);
});

linearDropdownEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  event.preventDefault();
  const notif = linearNotifs.find((n) => n.id === item.dataset.id);
  openLinearNotif(notif);
});

wireDisconnectItem(linearDropdownEl, { id: "linear", onDisconnected: () => closeLinearDropdown() });
// A Linear Disconnect from any host (this chip, the Settings page, 2.10).
window.addEventListener("integration:disconnected", (event) => {
  if (event.detail?.id !== "linear") return;
  linearConfigured = false;
  linearNotifs = [];
  renderLinearWidget();
  void refreshLinearNotifications({ fresh: true });
});

window.addEventListener(INTEGRATIONS_CHANGED_EVENT, () => {
  renderLinearWidget();
  startLinearNotifPolling();
});

registerDropdownCloser({
  isOpen: () => linearDropdownOpen,
  contains: (target) => linearWidgetEl.contains(target),
  close: closeLinearDropdown,
});
