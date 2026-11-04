// widgets/gmail.js — Gmail notifications widget (mark-read/trash, focus tab).

import { escapeHtml, requestTimeAgo } from "/js/core/util.js";
import { INTEGRATIONS_CHANGED_EVENT, integrationChipOn, refreshIntegrations } from "/js/core/integrations.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";
import { createDndToggle, disconnectItemHtml, registerDropdownCloser, resetDisconnectItem, wireDisconnectItem } from "/js/widgets/frame.js";
import {
  NOTIFICATION_DND_CHANGED_EVENT,
  NOTIFICATION_DND_EPOCH_EVENT,
  notificationSourceDndState,
  setNotificationSourceDnd,
} from "/js/notifications/dnd.js";

// --- Gmail notifications widget ------------------------------------------------
// Unread inbox email in the same widget frame as Linear/Slack, sitting to the
// left of Linear. One card per conversation: unread replies to the same thread
// collapse into its card. Beyond the shared body-click-to-open and local
// ×-dismiss, each card carries two Gmail-side actions: "Mark read" (clears the
// unread state in Gmail itself) and "Trash", both covering every unread message
// the card stands for. Connecting is two-stage: paste a Google
// Desktop OAuth client once, then run the consent flow; the server holds the
// refresh token.
const gmailWidgetEl = document.querySelector("#gmailWidget");

const gmailToggleEl = document.querySelector("#gmailToggle");

const gmailCountEl = document.querySelector("#gmailCount");

const gmailLatestEl = document.querySelector("#gmailLatest");

const gmailDndEl = document.querySelector("#gmailDnd");

const gmailClearEl = document.querySelector("#gmailClear");

const gmailDropdownEl = document.querySelector("#gmailDropdown");

const GMAIL_CONSOLE_CREDENTIALS_URL = "https://console.cloud.google.com/apis/credentials";
const GMAIL_CONSOLE_GMAIL_API_URL = "https://console.cloud.google.com/apis/library/gmail.googleapis.com";
const GMAIL_CONSOLE_CALENDAR_API_URL = "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com";
const GMAIL_CONSOLE_CONSENT_URL = "https://console.cloud.google.com/apis/credentials/consent";

// One entry per conversation (groupGmailThreads), not per unread message.
let gmailNotifs = [];
let gmailRefreshGeneration = 0;

let gmailConfigured = true;

let gmailDnd = false;

let gmailDndPending = false;

let gmailDndRefreshAfterPending = false;

let gmailDndRevision = 0;

// assume connected until the first poll says otherwise
let gmailSetup = null;

// "client" (paste OAuth client) or "authorize" (run consent)
let gmailError = null;

let gmailInboxUrl = "https://mail.google.com/mail/";

let gmailDropdownOpen = false;

// A connected chip with nothing unread opens Gmail itself, so its dropdown (and
// the "Disconnect Google…" item) also opens from a right-click on the chip.
let gmailMenuOpen = false;

// The Disconnect item, once Google holds anything to disconnect: a connected
// account, or the OAuth client alone (the authorize stage).
function gmailDisconnectHtml() {
  return gmailConfigured || gmailSetup === "authorize" ? disconnectItemHtml("google", { forgetClient: true }) : "";
}

// The server lists unread MESSAGES, so a busy thread used to arrive as one
// card per reply. Collapse them by Gmail threadId (a message without one stands
// alone) into a card that shows the newest message and carries every message
// id, so its actions and × cover the whole thread. A later reply is a new
// message id: the thread's card returns with just that reply. Newest first.
function gmailMessageTime(message) {
  const value = message?.createdAt;
  const ts = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(ts) ? ts : 0;
}

function groupGmailThreads(messages) {
  const threads = new Map();
  for (const message of messages) {
    if (!message?.id) continue;
    const key = message.threadId || message.id;
    if (!threads.has(key)) threads.set(key, []);
    threads.get(key).push(message);
  }
  return [...threads]
    .map(([key, group]) => {
      group.sort((a, b) => gmailMessageTime(b) - gmailMessageTime(a));
      return {
        ...group[0],
        id: key,
        messageIds: group.map((message) => message.id),
        senders: [...new Set(group.map((message) => message.actor).filter(Boolean))],
      };
    })
    .sort((a, b) => gmailMessageTime(b) - gmailMessageTime(a));
}

function gmailMessageIds(threads) {
  return threads.flatMap((thread) => thread.messageIds);
}

// Newest sender first: "Ada", "Ada, Bo", "Ada, Bo +2".
function gmailSendersText(senders) {
  if (senders.length <= 2) return senders.join(", ");
  return `${senders.slice(0, 2).join(", ")} +${senders.length - 2}`;
}

function setGmailToggleLabel(label) {
  gmailToggleEl.title = label;
  gmailToggleEl.setAttribute("aria-label", label);
}

// All Gmail opens (notification clicks + the toggle) reuse the ONE real Gmail
// tab. Reuse can't be done from inside the page for Gmail — window.name is wiped
// on cross-origin navigation (kills named-window reuse) and Gmail's COOP severs
// any window.open() handle. So the server steers the actual browser tab via
// AppleScript (POST /api/gmail/open), which survives reloads, COOP, and the tab
// being dragged to another window. If that path is unavailable (non-macOS,
// non-Chrome browser, or Automation permission not granted), fall back to a
// best-effort window.open(). The localhost round-trip is well under the popup
// blocker's transient-activation window, so the fallback open still counts as
// user-initiated.
const GMAIL_WINDOW_NAME = "report-viewer-gmail";

async function openGmailTab(url) {
  const target = url || gmailInboxUrl;
  try {
    const response = await fetch("/api/gmail/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: target }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.ok) return;
  } catch {
    // Network/endpoint failure — fall through to the browser open.
  }
  window.open(target, GMAIL_WINDOW_NAME);
}

// Same states as the Slack widget: disconnected (or errored-and-empty) shows
// the connect affordance, otherwise count badge / quiet glyph. Gmail off in
// /api/config integrations (2.9c): no chip, no poll.
function renderGmailWidget() {
  if (!integrationChipOn("gmail")) {
    gmailWidgetEl.hidden = true;
    if (gmailDropdownOpen) closeGmailDropdown();
    return;
  }
  gmailWidgetEl.hidden = false;
  gmailWidgetEl.classList.remove("is-disconnected", "is-empty", "has-notifs");
  gmailWidgetEl.classList.toggle("is-dnd", gmailDnd);
  gmailLatestEl.textContent = "";
  if (!gmailConfigured) {
    gmailWidgetEl.classList.add("is-disconnected");
    setGmailToggleLabel("Connect Gmail");
  } else if (gmailError && !gmailNotifs.length) {
    gmailWidgetEl.classList.add("is-disconnected");
    setGmailToggleLabel(gmailError);
  } else if (gmailNotifs.length) {
    gmailWidgetEl.classList.add("has-notifs");
    gmailCountEl.textContent = String(gmailNotifs.length);
    const latest = gmailNotifs[0];
    gmailLatestEl.textContent = latest.title || latest.summary || "Email";
    const messageCount = gmailMessageIds(gmailNotifs).length;
    const unread =
      messageCount === gmailNotifs.length
        ? `${messageCount} unread email${messageCount === 1 ? "" : "s"}`
        : `${gmailNotifs.length} unread thread${gmailNotifs.length === 1 ? "" : "s"} · ${messageCount} emails`;
    setGmailToggleLabel(`${unread}${gmailDnd ? " · Do Not Disturb" : ""}`);
  } else {
    gmailWidgetEl.classList.add("is-empty");
    setGmailToggleLabel(`Open Gmail${gmailDnd ? " · Do Not Disturb" : ""}`);
  }
  const dndAction = `${gmailDnd ? "Turn off" : "Turn on"} Do Not Disturb for Gmail`;
  gmailDndEl.setAttribute("aria-pressed", String(gmailDnd));
  gmailDndEl.setAttribute("aria-label", dndAction);
  gmailDndEl.setAttribute("aria-disabled", String(gmailDndPending));
  gmailDndEl.title = dndAction;
  if (gmailDropdownOpen) {
    if (gmailDropdownHasContent()) renderGmailDropdown();
    else closeGmailDropdown();
  }
}

function gmailConnectHtml() {
  if (gmailSetup === "authorize") {
    return `<div class="chip-dropdown-header"><span>Connect Gmail</span></div>
      <div class="chip-connect">
        <p class="chip-connect-help">The OAuth client is in place. Google will ask you to sign in and approve mailbox access (read + mark read/trash), then you land back here.</p>
        ${gmailError ? `<div class="chip-connect-error" style="margin: 0 0 8px;">${escapeHtml(gmailError)}</div>` : ""}
        <a class="chip-connect-submit gmail-authorize" href="/api/gmail/auth/start" target="_blank" rel="noopener">Authorize Gmail</a>
      </div>`;
  }
  return `<div class="chip-dropdown-header"><span>Connect Gmail</span></div>
    <div class="chip-connect">
      <p class="chip-connect-help">Gmail needs a Google OAuth <b>Desktop app</b> client.</p>
      <ol class="chip-connect-steps">
        <li>In your Google Cloud project, enable the <a href="${GMAIL_CONSOLE_GMAIL_API_URL}" target="_blank" rel="noopener">Gmail API</a> and the <a href="${GMAIL_CONSOLE_CALENDAR_API_URL}" target="_blank" rel="noopener">Google Calendar API</a>.</li>
        <li>Set the <a href="${GMAIL_CONSOLE_CONSENT_URL}" target="_blank" rel="noopener">OAuth consent screen</a> to <b>External</b> with publishing status <b>Testing</b>, and add yourself as a <b>test user</b>.</li>
        <li>Open <a href="${GMAIL_CONSOLE_CREDENTIALS_URL}" target="_blank" rel="noopener">Cloud console → Credentials</a>.</li>
        <li>Create credentials → OAuth client ID → <b>Desktop app</b>.</li>
        <li>Paste the client ID and secret below.</li>
      </ol>
      <form class="chip-connect-form gmail-connect-form">
        <input
          class="chip-connect-input gmail-client-id"
          type="text"
          placeholder="…apps.googleusercontent.com"
          autocomplete="off"
          spellcheck="false"
          aria-label="Google OAuth client ID"
        />
        <input
          class="chip-connect-input gmail-client-secret"
          type="password"
          placeholder="GOCSPX-…"
          autocomplete="off"
          spellcheck="false"
          aria-label="Google OAuth client secret"
        />
        <button class="chip-connect-submit" type="submit">Save</button>
      </form>
      <div class="chip-connect-error" role="alert" hidden></div>
    </div>`;
}

// `notif` is a thread (groupGmailThreads): the newest message's fields, keyed
// by the thread, plus the unread messageIds and senders it collapses.
function gmailNotifCardHtml(notif, featured) {
  const count = notif.messageIds.length;
  const meta = [gmailSendersText(notif.senders), requestTimeAgo(notif.createdAt)]
    .filter(Boolean)
    .join(" · ");
  const summary =
    featured && notif.summary
      ? `<span class="chip-notif-summary">${escapeHtml(notif.summary)}</span>`
      : "";
  return `<div class="chip-notif${featured ? " is-featured" : ""}" role="menuitem" tabindex="0" data-id="${escapeHtml(
    notif.id,
  )}"${notif.url ? ` data-url="${escapeHtml(notif.url)}"` : ""}>
      <span class="chip-notif-label">${escapeHtml(notif.label || "Email")}${
        count > 1 ? `<span class="gmail-thread-count">${count} unread</span>` : ""
      }${featured ? `<span class="chip-notif-latest">Latest</span>` : ""}</span>
      <span class="chip-notif-title">${escapeHtml(notif.title || "(no subject)")}</span>
      ${summary}
      ${meta ? `<span class="chip-notif-meta">${escapeHtml(meta)}</span>` : ""}
      <span class="gmail-notif-actions">
        <button class="gmail-notif-action" type="button" data-read="${escapeHtml(
          notif.id,
        )}" title="${count > 1 ? `Mark all ${count} read in Gmail` : "Mark read in Gmail"}">Mark read</button>
        <button class="gmail-notif-action is-trash" type="button" data-trash="${escapeHtml(
          notif.id,
        )}" title="${count > 1 ? `Move all ${count} to trash in Gmail` : "Move to trash in Gmail"}">Trash</button>
      </span>
      <button class="chip-notif-close" type="button" data-close="${escapeHtml(
        notif.id,
      )}" title="Dismiss here (stays unread in Gmail)" aria-label="Dismiss notification">✕</button>
    </div>`;
}

function renderGmailDropdown() {
  if (!gmailConfigured) {
    // Keep a half-filled connect form: the refocus refresh (and the 15s poll)
    // re-render right when the user returns from copying the client secret in
    // another tab, and a rebuild wipes both fields. The authorize stage has no
    // inputs, so it always re-renders (and a client→authorize transition still
    // replaces the form).
    if (gmailSetup !== "authorize" && gmailDropdownEl.querySelector(".gmail-connect-form")) {
      return;
    }
    gmailDropdownEl.innerHTML = gmailConnectHtml() + gmailDisconnectHtml();
    return;
  }
  if (!gmailNotifs.length) {
    gmailDropdownEl.innerHTML = `<div class="chip-empty">${
      gmailError ? escapeHtml(gmailError) : "No unread email"
    }</div>${gmailDisconnectHtml()}`;
    return;
  }
  const [latest, ...rest] = gmailNotifs;
  const header = `<div class="chip-dropdown-header">
      <span class="chip-dropdown-count">${gmailNotifs.length}</span>
      <span class="chip-dropdown-title">Unread email</span>
      <button class="gmail-mark-all" type="button" title="Mark every listed email read in Gmail and dismiss it here">✓ Mark all read</button>
    </div>`;
  gmailDropdownEl.innerHTML =
    header +
    gmailNotifCardHtml(latest, true) +
    rest.map((n) => gmailNotifCardHtml(n, false)).join("") +
    gmailDisconnectHtml();
}

function gmailDropdownHasContent() {
  return !gmailConfigured || gmailNotifs.length > 0 || !!gmailError || gmailMenuOpen;
}

function openGmailDropdown() {
  if (gmailDropdownOpen || !gmailDropdownHasContent()) return;
  gmailDropdownOpen = true;
  gmailWidgetEl.classList.add("open");
  document.body.classList.add("chip-popover-open");
  gmailToggleEl.setAttribute("aria-expanded", "true");
  gmailDropdownEl.hidden = false;
  renderGmailDropdown();
  const input = gmailDropdownEl.querySelector(".gmail-client-id");
  if (input) input.focus();
}

function closeGmailDropdown() {
  gmailMenuOpen = false;
  resetDisconnectItem("google");
  if (!gmailDropdownOpen) return;
  gmailDropdownOpen = false;
  gmailWidgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  gmailToggleEl.setAttribute("aria-expanded", "false");
  gmailDropdownEl.hidden = true;
}

function toggleGmailDropdown() {
  if (gmailDropdownOpen) closeGmailDropdown();
  else openGmailDropdown();
}

// Gmail-side actions ("read" | "trash") on every unread message of the card's
// thread. The card disappears immediately; if Gmail rejects the call, the
// fresh re-poll brings the card back instead of leaving phantom state.
async function actOnGmailNotif(id, action) {
  const thread = gmailNotifs.find((notif) => notif.id === id);
  if (!thread) return;
  // Fence any in-flight poll so its pre-ack snapshot cannot restore this card.
  gmailRefreshGeneration += 1;
  gmailNotifs = gmailNotifs.filter((notif) => notif !== thread);
  renderGmailWidget();
  try {
    const response = await fetch(`/api/gmail/notifications/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: thread.messageIds }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error();
  } catch {
    refreshGmailNotifications({ fresh: true });
  }
}

function openGmailNotif(notif) {
  // Just surface the Gmail tab (server focuses the existing one; a new tab falls
  // back to the inbox, NOT the specific message).
  openGmailTab(gmailInboxUrl);
  // Clicking no longer opens the message, so it must NOT act on it upstream:
  // clear the card LOCALLY (same path as ×) and leave the email unread in Gmail
  // so the user can still find and read it there.
  if (notif?.id) dismissGmailNotif(notif.id);
  closeGmailDropdown();
}

async function dismissGmailNotif(id) {
  const thread = gmailNotifs.find((notif) => notif.id === id);
  if (!thread) return;
  // Fence any in-flight poll so its pre-ack snapshot cannot restore this card.
  gmailRefreshGeneration += 1;
  gmailNotifs = gmailNotifs.filter((notif) => notif !== thread);
  renderGmailWidget();
  try {
    await fetch("/api/gmail/notifications/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: thread.messageIds }),
    });
  } catch {
    /* dismissal is best-effort; it will reconcile on the next poll */
  }
}

async function clearGmailNotifs() {
  const ids = gmailMessageIds(gmailNotifs);
  if (!ids.length) return;
  // Fence any in-flight poll so its pre-ack snapshot cannot restore these cards.
  gmailRefreshGeneration += 1;
  gmailNotifs = [];
  renderGmailWidget();
  try {
    await fetch("/api/gmail/notifications/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
  } catch {
    /* best-effort */
  }
}

export async function refreshGmailNotifications(options = {}) {
  if (!integrationChipOn("gmail")) return;
  const dndRevision = gmailDndRevision;
  const generation = ++gmailRefreshGeneration;
  try {
    const response = await fetch(
      options.fresh ? "/api/gmail/notifications?fresh=1" : "/api/gmail/notifications",
    );
    if (!response.ok) return;
    const data = await response.json();
    if (generation !== gmailRefreshGeneration) return;
    gmailNotifs = groupGmailThreads(Array.isArray(data.notifications) ? data.notifications : []);
    const wasConfigured = gmailConfigured;
    gmailConfigured = data.configured !== false;
    // Google's Connect finishes in the consent tab, which turns Gmail (and
    // Calendar, with its scope) on server-side: the first poll that finds it
    // connected re-reads the gate so the Calendar chip follows without a reload.
    if (!wasConfigured && gmailConfigured) void refreshIntegrations();
    gmailSetup = data.setup || null;
    gmailError = data.error || null;
    if (
      !gmailDndPending &&
      dndRevision === gmailDndRevision &&
      typeof data.dnd === "boolean"
    ) {
      const applied = setNotificationSourceDnd(
        "gmail",
        data.dnd,
        data.dndEpoch,
        data.dndRevision,
        data.dndSuppressedThrough,
      );
      if (applied) gmailDnd = notificationSourceDndState("gmail").enabled;
    }
    if (typeof data.inboxUrl === "string" && data.inboxUrl) gmailInboxUrl = data.inboxUrl;
    renderGmailWidget();
  } catch {
    /* best-effort; keep the last good values */
  }
}

const toggleGmailDnd = createDndToggle({
  source: "gmail",
  isPending: () => gmailDndPending,
  setPending: (v) => {
    gmailDndPending = v;
  },
  getUi: () => gmailDnd,
  setUi: (v) => {
    gmailDnd = v;
  },
  bumpRevision: () => {
    gmailDndRevision += 1;
  },
  render: renderGmailWidget,
  takeRefreshAfterPending: () => {
    const fresh = gmailDndRefreshAfterPending;
    gmailDndRefreshAfterPending = false;
    return fresh;
  },
  onSettle: (fresh) => {
    if (fresh) void refreshGmailNotifications();
  },
});

async function submitGmailConnect(form) {
  const clientIdInput = form.querySelector(".gmail-client-id");
  const secretInput = form.querySelector(".gmail-client-secret");
  const submit = form.querySelector(".chip-connect-submit");
  const errorEl = gmailDropdownEl.querySelector(".chip-connect-error");
  const clientId = (clientIdInput?.value || "").trim();
  const clientSecret = (secretInput?.value || "").trim();
  if (!clientId || !clientSecret) {
    (clientId ? secretInput : clientIdInput)?.focus();
    return;
  }
  if (errorEl) errorEl.hidden = true;
  if (submit) {
    submit.disabled = true;
    submit.textContent = "Saving…";
  }
  const fail = (message) => {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    if (submit) {
      submit.disabled = false;
      submit.textContent = "Save";
    }
  };
  try {
    const response = await fetch("/api/gmail/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, clientSecret }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      fail(data.error || "That didn't work. Check the values and try again.");
      return;
    }
    // Straight into stage 2: keep the dropdown open and show the authorize
    // button instead of making the user reopen it.
    gmailSetup = "authorize";
    gmailError = null;
    if (gmailDropdownOpen) renderGmailDropdown();
    void refreshIntegrations();
  } catch {
    fail("Couldn't reach the server. Try again.");
  }
}

// Header bulk action: mark every listed email read in Gmail AND dismiss the
// cards. The optimistic clear closes the dropdown (no content left); a failed
// call reconciles via a fresh re-poll, like the per-card actions.
async function markAllGmailRead() {
  const ids = gmailMessageIds(gmailNotifs);
  if (!ids.length) return;
  // Fence any in-flight poll so its pre-ack snapshot cannot restore these cards.
  gmailRefreshGeneration += 1;
  gmailNotifs = [];
  renderGmailWidget();
  try {
    const [readResponse] = await Promise.all([
      fetch("/api/gmail/notifications/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      }),
      fetch("/api/gmail/notifications/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      }),
    ]);
    const data = await readResponse.json().catch(() => ({}));
    if (!readResponse.ok || !data.ok) throw new Error();
  } catch {
    refreshGmailNotifications({ fresh: true });
  }
}

let gmailPollingStarted = false;

// From boot, once /api/config is known: enabled, the chip shows at once and the
// poll starts; disabled, neither, until a refreshed config turns it on.
export function startGmailNotifPolling() {
  if (gmailPollingStarted) return;
  // Off: re-render, which hides the chip (undoing any stray earlier render).
  if (!integrationChipOn("gmail")) {
    renderGmailWidget();
    return;
  }
  gmailPollingStarted = true;
  gmailWidgetEl.hidden = false;
  refreshGmailNotifications();
  // Same polling story as Linear: no push for localhost, so a ~15s poll over
  // the ~12s server cache. Gmail's per-user quota dwarfs this rate. It rests
  // while the tab is hidden; the host's refresh-on-return entry (client/index.js)
  // is the one refresh on return.
  everyWhileVisible(refreshGmailNotifications, 15000, { runOnReturn: false });
}

gmailToggleEl.addEventListener("click", (event) => {
  event.stopPropagation();
  if (event.detail !== 0) gmailToggleEl.blur();
  // Connected but nothing unread: skip the dropdown and open Gmail itself.
  if (gmailConfigured && !gmailNotifs.length && !gmailError) {
    openGmailTab(gmailInboxUrl);
    return;
  }
  toggleGmailDropdown();
});

gmailWidgetEl.addEventListener("contextmenu", (event) => {
  if (!gmailConfigured || gmailDropdownEl.contains(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  if (gmailDropdownOpen) {
    closeGmailDropdown();
    return;
  }
  gmailMenuOpen = true;
  openGmailDropdown();
});

gmailClearEl.addEventListener("click", (event) => {
  event.stopPropagation();
  clearGmailNotifs();
});

gmailDndEl.addEventListener("click", (event) => {
  event.stopPropagation();
  void toggleGmailDnd();
});

gmailDndEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
});

window.addEventListener(NOTIFICATION_DND_CHANGED_EVENT, (event) => {
  if (event.detail?.source !== "gmail") return;
  if (event.detail.epoch && event.detail.revision == null) return;
  gmailDnd = event.detail.enabled === true;
  renderGmailWidget();
});

window.addEventListener(NOTIFICATION_DND_EPOCH_EVENT, () => {
  if (gmailDndPending) {
    gmailDndRefreshAfterPending = true;
    return;
  }
  void refreshGmailNotifications();
});

gmailDropdownEl.addEventListener("submit", (event) => {
  const form = event.target.closest(".gmail-connect-form");
  if (!form) return;
  event.preventDefault();
  submitGmailConnect(form);
});

gmailDropdownEl.addEventListener("click", (event) => {
  const markAll = event.target.closest(".gmail-mark-all");
  if (markAll) {
    event.stopPropagation();
    markAllGmailRead();
    return;
  }
  const readButton = event.target.closest("[data-read]");
  if (readButton) {
    event.stopPropagation();
    actOnGmailNotif(readButton.dataset.read, "read");
    return;
  }
  const trashButton = event.target.closest("[data-trash]");
  if (trashButton) {
    event.stopPropagation();
    actOnGmailNotif(trashButton.dataset.trash, "trash");
    return;
  }
  const closeButton = event.target.closest("[data-close]");
  if (closeButton) {
    event.stopPropagation();
    dismissGmailNotif(closeButton.dataset.close);
    return;
  }
  if (event.target.closest(".gmail-authorize")) return; // plain link, let it navigate
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  const notif = gmailNotifs.find((n) => n.id === item.dataset.id);
  openGmailNotif(notif);
});

gmailDropdownEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.target.closest("input, button, a, form")) return;
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  event.preventDefault();
  const notif = gmailNotifs.find((n) => n.id === item.dataset.id);
  openGmailNotif(notif);
});

wireDisconnectItem(gmailDropdownEl, { id: "google", forgetClient: true, onDisconnected: () => closeGmailDropdown() });

// A Google Disconnect from any host (this chip, Calendar's, the Settings page)
// drops the cards and re-reads the setup stage: "authorize" with the client
// kept, "client" without it.
window.addEventListener("integration:disconnected", (event) => {
  if (event.detail?.id !== "google") return;
  gmailNotifs = [];
  void refreshGmailNotifications({ fresh: true });
});

window.addEventListener(INTEGRATIONS_CHANGED_EVENT, () => {
  renderGmailWidget();
  startGmailNotifPolling();
});

registerDropdownCloser({
  isOpen: () => gmailDropdownOpen,
  contains: (target) => gmailWidgetEl.contains(target),
  close: closeGmailDropdown,
});
