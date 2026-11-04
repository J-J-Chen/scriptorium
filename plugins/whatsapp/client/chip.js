// plugins/whatsapp/client/chip.js — WhatsApp unread chip (read-only; phase 3
// increment 3.6, public/js/widgets/whatsapp.js until then).
//
// The server reads WhatsApp for Mac's local store (server/reader.js); this
// tile polls /api/whatsapp/unread. It stays hidden at 0 unread chats and while
// WhatsApp is closed (the server's "stale": since 2026-11-02 a closed WhatsApp
// is no notification, as a closed WeChat is), and shows a red "!" when the
// store can't be read, so a problem never looks like "nothing unread". The chip
// itself is count-only (no chat names or message text); the dropdown lists the
// chats on a deliberate click. There is no ✕: a chat clears only when it is
// read in WhatsApp, and nothing here alerts. index.js mounts it (the loader runs
// the client only while the plugin is on); a non-ok read (the host's 503 once
// the plugin is off) keeps the last snapshot.

import { escapeHtml, timeAgo } from "/js/core/util.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";
import { registerDropdownCloser } from "/js/widgets/frame.js";

const POLL_MS = 10000;

// Set once by mountWhatsappChip (index.js builds the markup).
let whatsappWidgetEl = null;
let whatsappToggleEl = null;
let whatsappCountEl = null;
let whatsappMentionsEl = null;
let whatsappStatusEl = null;
let whatsappDropdownEl = null;

let waSnapshot = null;
let waStarted = false;
let waDropdownOpen = false;
let waRefreshGeneration = 0;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Mentions are only scanned in the listed (newest 50) chats; past that cap the
// server's mention total is a lower bound.
function mentionTotalText(snapshot) {
  const total = snapshot?.totalMentions || 0;
  return snapshot?.truncated ? `${total}+` : String(total);
}

// "hidden" | "notifs" | "error"
function whatsappView() {
  if (!waSnapshot?.enabled) return "hidden";
  if (waSnapshot.state === "error") return "error";
  if (waSnapshot.state === "ok" && waSnapshot.totalChats > 0) return "notifs";
  return "hidden"; // ok with nothing unread, WhatsApp closed (stale), or not installed
}

function chats() {
  return Array.isArray(waSnapshot?.chats) ? waSnapshot.chats : [];
}

function previewText(chat) {
  return chat?.preview || "";
}

function setToggleLabel(label) {
  whatsappToggleEl.title = label;
  whatsappToggleEl.setAttribute("aria-label", label);
}

function renderWhatsappWidget() {
  const view = whatsappView();
  whatsappWidgetEl.hidden = view === "hidden";
  whatsappWidgetEl.classList.toggle("has-notifs", view === "notifs");
  whatsappWidgetEl.classList.toggle("is-error", view === "error");
  if (view === "hidden") {
    closeWhatsappDropdown();
    return;
  }
  if (view === "notifs") {
    const { totalChats = 0, totalMessages = 0, totalMentions = 0 } = waSnapshot;
    // Unread messages, not chats (a chat marked unread counts as one).
    whatsappCountEl.textContent = String(totalMessages);
    whatsappMentionsEl.hidden = totalMentions === 0;
    whatsappMentionsEl.textContent = `@ ${mentionTotalText(waSnapshot)}`;
    whatsappStatusEl.textContent = "";
    setToggleLabel(
      [
        `${plural(totalMessages, "unread WhatsApp message")} in ${plural(totalChats, "chat")}`,
        totalMentions
          ? `${mentionTotalText(waSnapshot)} mention${totalMentions === 1 && !waSnapshot.truncated ? "" : "s"}`
          : "",
      ]
        .filter(Boolean)
        .join(" · "),
    );
  } else {
    whatsappCountEl.textContent = "!";
    whatsappMentionsEl.hidden = true;
    whatsappStatusEl.textContent = "Can't read WhatsApp";
    setToggleLabel("Can't read WhatsApp");
  }
  if (waDropdownOpen) renderWhatsappDropdown();
}

function cardHtml(chat, { featured = false } = {}) {
  const mention = chat.mentions > 0;
  const kindLabel =
    chat.kind === "group" ? (mention ? "Mentioned you · Group" : "Group") : "Direct message";
  const meta = [
    mention ? plural(chat.mentions, "mention") : "",
    chat.unread > 0 ? `${chat.unread} unread` : "Marked unread",
    // lastTs 0 = no last-message time (the reader's appleSecondsToMs), so it
    // stays blank rather than reading as 1970.
    chat.lastTs ? timeAgo(chat.lastTs) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const summary =
    featured && chat.preview
      ? `<span class="chip-notif-summary">${escapeHtml(previewText(chat))}</span>`
      : "";
  const classes = ["chip-notif"];
  if (featured) classes.push("is-featured");
  if (mention) classes.push("is-mention");
  return `<div class="${classes.join(" ")}" role="menuitem" tabindex="0" data-jid="${escapeHtml(chat.jid)}">
      <span class="chip-notif-label">${escapeHtml(kindLabel)}${
        featured ? `<span class="chip-notif-latest">Latest</span>` : ""
      }</span>
      <span class="chip-notif-title">${escapeHtml(chat.name)}</span>
      ${summary}
      <span class="chip-notif-meta">${escapeHtml(meta)}</span>
      <span class="whatsapp-go" aria-hidden="true">↗</span>
    </div>`;
}

function bannerHtml(kind, { title, text, path = "", action = "" }) {
  return `<div class="whatsapp-banner is-${kind}" role="status">
      <span class="whatsapp-banner-title">${escapeHtml(title)}</span>
      <span class="whatsapp-banner-text">${escapeHtml(text)}</span>
      ${path ? `<span class="whatsapp-banner-path">${escapeHtml(path)}</span>` : ""}
      ${action}
    </div>`;
}

function errorBannerHtml() {
  const error = waSnapshot.error || {};
  if (error.kind === "permission") {
    return bannerHtml("bad", {
      title: "Can't read WhatsApp's data",
      text: "macOS stopped letting Scriptorium read it. This usually happens after Homebrew upgrades Node, because the permission is tied to one Node binary.",
      path: error.nodePath ? `${error.nodePath} needs Full Disk Access` : "",
      action: `<button type="button" class="whatsapp-banner-action" data-whatsapp-privacy>Open Privacy &amp; Security</button>`,
    });
  }
  if (error.kind === "format") {
    return bannerHtml("bad", {
      title: "WhatsApp changed how it stores chats",
      text: "Its last update changed the data layout, so reading stopped rather than show wrong counts. Scriptorium needs an update to match.",
      path: error.appVersion ? `WhatsApp ${error.appVersion}` : "",
    });
  }
  return bannerHtml("bad", {
    title: "Can't read WhatsApp's data",
    text: "Reading WhatsApp's chat store keeps failing. It retries automatically.",
  });
}

function renderWhatsappDropdown() {
  const view = whatsappView();
  const list = chats();
  if (view === "error") {
    whatsappDropdownEl.innerHTML = `<div class="chip-dropdown-header"><span class="chip-dropdown-title">WhatsApp</span></div>${errorBannerHtml()}`;
    return;
  }
  const { totalChats = 0, totalMessages = 0 } = waSnapshot;
  const header = `<div class="chip-dropdown-header">
      <span class="chip-dropdown-count">${totalMessages}</span>
      <span class="chip-dropdown-title">Unread ${totalMessages === 1 ? "message" : "messages"} · ${plural(totalChats, "chat")}</span>
    </div>`;
  const [latest, ...rest] = list;
  const more =
    waSnapshot.truncated && totalChats > list.length
      ? `<div class="whatsapp-more" role="note">Showing the ${list.length} most recent of ${plural(totalChats, "chat")}.</div>`
      : "";
  whatsappDropdownEl.innerHTML =
    header +
    (latest ? cardHtml(latest, { featured: true }) : "") +
    rest.map((chat) => cardHtml(chat)).join("") +
    more +
    `<div class="slack-connection-actions"><button type="button" class="slack-connection-action" data-whatsapp-app>Open WhatsApp</button></div>`;
}

function openWhatsappDropdown() {
  if (waDropdownOpen || whatsappView() === "hidden") return;
  waDropdownOpen = true;
  whatsappWidgetEl.classList.add("open");
  document.body.classList.add("chip-popover-open");
  whatsappToggleEl.setAttribute("aria-expanded", "true");
  renderWhatsappDropdown();
  whatsappDropdownEl.hidden = false;
}

function closeWhatsappDropdown() {
  if (!waDropdownOpen) return;
  waDropdownOpen = false;
  whatsappWidgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  whatsappToggleEl.setAttribute("aria-expanded", "false");
  whatsappDropdownEl.hidden = true;
}

async function postWhatsappOpen(body) {
  return fetch("/api/whatsapp/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function openInWhatsapp(body) {
  closeWhatsappDropdown();
  try {
    const response = await postWhatsappOpen(body);
    if (response.ok || !body.jid) return;
    // The server's newer snapshot no longer lists this chat (read elsewhere
    // since our last poll): still bring WhatsApp forward, and refresh so the
    // outdated card disappears now rather than at the next poll.
    if (response.status === 404) await postWhatsappOpen({ target: "app" });
    void refreshWhatsapp({ fresh: true });
  } catch {
    /* best-effort: the chip keeps showing the unread chat */
  }
}

export async function refreshWhatsapp(options = {}) {
  if (!waStarted) return;
  const generation = ++waRefreshGeneration;
  try {
    const response = await fetch(options.fresh ? "/api/whatsapp/unread?fresh=1" : "/api/whatsapp/unread");
    if (!response.ok) return;
    const data = await response.json();
    if (generation !== waRefreshGeneration) return;
    waSnapshot = data;
    renderWhatsappWidget();
  } catch {
    /* best-effort; keep the last good values */
  }
}

// The poll rests while the tab is hidden; the host's refresh-on-return entry
// (index.js) is the one refresh on return.
export function startWhatsappPolling() {
  if (waStarted || !whatsappWidgetEl) return;
  waStarted = true;
  refreshWhatsapp();
  everyWhileVisible(refreshWhatsapp, POLL_MS, { runOnReturn: false });
}

// Binds the chip to its markup (index.js's chipRoot) and wires its listeners; once.
export function mountWhatsappChip(root) {
  if (whatsappWidgetEl) return;
  whatsappWidgetEl = root;
  whatsappToggleEl = root.querySelector("#whatsappToggle");
  whatsappCountEl = root.querySelector("#whatsappCount");
  whatsappMentionsEl = root.querySelector("#whatsappMentions");
  whatsappStatusEl = root.querySelector("#whatsappStatus");
  whatsappDropdownEl = root.querySelector("#whatsappDropdown");

  whatsappToggleEl.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.detail !== 0) whatsappToggleEl.blur();
    if (waDropdownOpen) closeWhatsappDropdown();
    else openWhatsappDropdown();
  });

  whatsappDropdownEl.addEventListener("click", (event) => {
    if (event.target.closest("[data-whatsapp-privacy]")) {
      event.stopPropagation();
      void openInWhatsapp({ target: "privacy" });
      return;
    }
    if (event.target.closest("[data-whatsapp-app]")) {
      event.stopPropagation();
      void openInWhatsapp({ target: "app" });
      return;
    }
    const item = event.target.closest(".chip-notif[data-jid]");
    if (!item) return;
    void openInWhatsapp({ jid: item.dataset.jid });
  });

  whatsappDropdownEl.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest("button, a")) return;
    const item = event.target.closest(".chip-notif[data-jid]");
    if (!item) return;
    event.preventDefault();
    void openInWhatsapp({ jid: item.dataset.jid });
  });

  registerDropdownCloser({
    isOpen: () => waDropdownOpen,
    contains: (target) => Boolean(whatsappWidgetEl?.contains(target)),
    close: closeWhatsappDropdown,
  });
}
