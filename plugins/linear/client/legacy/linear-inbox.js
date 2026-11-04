// linear-inbox.js — Linear notification history overlay. The Linear diamond
// and bare `a` toggle it, same as `#`/`m` for Messages and `L`/`z` for Plan.
// Plan is the assigned work map; this is the "what happened / did I miss it"
// inbox. Read items stay visible. Selecting a row loads the issue; Enter
// focuses the ticket so j/k scroll it. `d` acknowledges (marks read in
// Linear, drops the row from Unread, and hides the card from the unread
// widget). From the detail pane it also returns focus to Unread.
// `o` opens Linear.app. Every notification gets copy-link; PR notifications
// also get open-in-tab. `c` comments on a ticket, else copies the link. Local
// widget dismissals do not hide rows here.

import { tabsEl } from "/js/core/dom.js";
import { overlaysSlice } from "/js/core/state.js";
import { escapeHtml, normalizedKey, requestTimeAgo, copyText } from "/js/core/util.js";
import { setStatus } from "/js/core/persistence.js";
import { openInLinearApp, loadLinearIssue, linearIssueEntry } from "./linear-client.js";
import { createSearchOverlay } from "/js/core/search-overlay.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";
import {
  filterLinearInbox,
  groupLinearInboxByDay,
  isLinearNotificationUnread,
  isLinearReviewNotification,
  linearInboxDetailVerbs,
  linearInboxTicketActivityAt,
  linearReviewDetailNote,
  moveLinearInboxSelection,
  searchLinearInbox,
  sortLinearInbox,
} from "../../../../shared/linear-inbox-model.js";
import { renderLinearIssueLayout, renderLinearIssueMarkdown } from "./linear-issue-view.js";
import {
  bindLinearIssueReactions,
  isLinearReactionKeyPress,
  linearReactionPickerContains,
} from "./linear-issue-reactions.js";
import {
  bindLinearIssueCompose,
  captureLinearComposerFocus,
  focusLinearIssueComposer,
  linearIssueReplyTo,
  restoreLinearComposerFocus,
} from "./linear-issue-compose.js";

const viewEl = document.querySelector("#linearInboxView");
const linearWidgetEl = document.querySelector("#linearWidget");
const linearToggleEl = document.querySelector("#linearToggle");
const pageTitleEl = document.querySelector("#linearInboxPageTitle");
const unreadCountEl = document.querySelector("[data-inbox-count=unread]");
const unreadListEl = document.querySelector("[data-inbox-list=unread]");
const allCountEl = document.querySelector("[data-inbox-count=all]");
const allListEl = document.querySelector("[data-inbox-list=all]");
const detailEl = document.querySelector("#linearInboxDetail");
const liveEl = document.querySelector("#linearInboxLive");
const searchOverlayEl = document.querySelector("#linearInboxSearchOverlay");
const searchInputEl = document.querySelector("#linearInboxSearchInput");
const searchResultsEl = document.querySelector("#linearInboxSearchResults");

const inboxState = {
  open: false,
  loading: false,
  error: "",
  configured: false,
  items: [],
  hasMore: false,
  cursor: null,
  focusGroup: "unread",
  selectedId: null,
  pendingSelectId: null,
  inboxUrl: "https://linear.app",
  // Issue detail lives in linear-client.js's shared cache (linearIssueEntry).
};

// inboxSearch (createSearchOverlay) owns the results + selected index.
let loadGeneration = 0;
let stopPoll = null; // the open Inbox's 20s poll (everyWhileVisible)
let revealedNotificationId = null;

function setInboxChrome(open) {
  linearWidgetEl?.classList.toggle("is-inbox-open", open);
  linearToggleEl?.classList.toggle("active", open);
  linearToggleEl?.setAttribute("aria-pressed", String(open));
  linearToggleEl?.setAttribute("aria-expanded", String(open));
  linearToggleEl?.setAttribute("aria-label", open ? "Close Linear inbox" : "Open Linear inbox");
  if (pageTitleEl) pageTitleEl.hidden = !open;
  tabsEl.hidden = open;
}

function say(message) {
  if (liveEl) liveEl.textContent = message || "";
}

function notifyLinearChanged(detail) {
  window.dispatchEvent(new CustomEvent("linear-notifications:changed", { detail: detail || {} }));
}

function itemsForGroup(group = inboxState.focusGroup) {
  return filterLinearInbox(inboxState.items, group === "unread" ? "unread" : "all");
}

function selectedItem() {
  return inboxState.items.find((item) => item.id === inboxState.selectedId) || null;
}

function takePendingSelection() {
  const id = inboxState.pendingSelectId;
  if (!id) return false;
  const item = inboxState.items.find((row) => row.id === id);
  if (!item) return false;
  inboxState.pendingSelectId = null;
  inboxState.selectedId = item.id;
  inboxState.focusGroup =
    isLinearNotificationUnread(item) && itemsForGroup("unread").some((row) => row.id === item.id)
      ? "unread"
      : "all";
  return true;
}

function ensureGroupCaret() {
  if (takePendingSelection()) return;
  if (inboxState.pendingSelectId) return;
  const items = itemsForGroup();
  if (items.some((item) => item.id === inboxState.selectedId)) return;
  inboxState.selectedId = items[0]?.id || null;
}

function selectItem(id, { group = inboxState.focusGroup, load = true } = {}) {
  inboxState.selectedId = id || null;
  inboxState.focusGroup = group;
  ensureGroupCaret();
  render();
  revealFocused();
  const item = selectedItem();
  if (load && item?.identifier) void loadIssue(item.identifier, { revalidate: true });
}

function revealFocused() {
  const row = viewEl?.querySelector(".inbox-row.is-selected");
  row?.scrollIntoView({ block: "nearest" });
}

function revealNotificationTarget() {
  const item = selectedItem();
  const commentId = item?.commentId;
  if (!commentId || !detailEl) {
    revealedNotificationId = item?.id || null;
    return false;
  }
  const el = detailEl.querySelector(`[data-comment-id="${CSS.escape(commentId)}"]`);
  if (!el) return false;
  detailEl.querySelectorAll(".plan-issue-comment.is-target").forEach((node) => {
    node.classList.remove("is-target");
  });
  el.classList.add("is-target");
  if (revealedNotificationId !== item.id) {
    el.scrollIntoView({ block: "center", inline: "nearest" });
    revealedNotificationId = item.id;
  }
  return true;
}

function groupAnnounce() {
  if (inboxState.focusGroup === "detail") {
    const item = selectedItem();
    return item
      ? `Detail · ${item.identifier || item.label} · ${item.title}`
      : "Detail";
  }
  const items = itemsForGroup();
  const item = selectedItem();
  const name = inboxState.focusGroup === "unread" ? "Unread" : "All";
  if (!item) return `${name} · ${items.length}`;
  return `${name} · ${item.identifier || item.label} · ${item.title}`;
}

function inboxItemUrl(item) {
  if (item?.url) return item.url;
  return inboxState.inboxUrl || "";
}

async function markRead(item = selectedItem()) {
  if (!item?.id || !isLinearNotificationUnread(item)) return;
  const leaveDetail = inboxState.focusGroup === "detail";
  item.readAt = new Date().toISOString();
  if (leaveDetail) inboxState.focusGroup = "unread";
  if (inboxState.focusGroup === "unread") ensureGroupCaret();
  render();
  // The caret moved on to the next unread row: show its ticket as it is now.
  const next = selectedItem();
  if (next?.identifier && next.id !== item.id) void loadIssue(next.identifier, { revalidate: true });
  if (leaveDetail) {
    revealFocused();
    say(groupAnnounce());
  }
  // Drop the unread widget card now. A refresh started before this POST
  // returns can still see the pre-ack list and put the card back.
  notifyLinearChanged({ ids: [item.id], refresh: false });
  try {
    await fetch("/api/linear/notifications/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: item.id }),
    });
  } catch {
    /* best-effort — local read already hid it from Unread */
  }
  notifyLinearChanged();
}

// Every Inbox read names the newest notification on the ticket, so a ticket
// the shared cache read before that activity (a comment, a reaction, a status
// change) is reread rather than shown as it was.
const loadIssue = (identifier, opts = {}) =>
  loadLinearIssue(identifier, {
    ...opts,
    notifiedAt: linearInboxTicketActivityAt(inboxState.items, identifier),
    onChange: render,
  });

async function loadInbox({ fresh = false, silent = false } = {}) {
  const generation = ++loadGeneration;
  let rereadForPending = false;
  if (!silent) {
    inboxState.loading = true;
    inboxState.error = "";
    render();
  }
  try {
    const res = await fetch(`/api/linear/inbox${fresh ? "?fresh=1" : ""}`);
    const json = await res.json().catch(() => ({}));
    if (generation !== loadGeneration) return;
    inboxState.configured = json.configured !== false;
    inboxState.error = json.error || "";
    inboxState.inboxUrl = json.inboxUrl || inboxState.inboxUrl;
    inboxState.items = sortLinearInbox(json.notifications || []);
    inboxState.hasMore = !!json.hasMore;
    inboxState.cursor = json.cursor || null;
    if (inboxState.focusGroup === "unread" && !itemsForGroup("unread").length) {
      inboxState.focusGroup = "all";
    }
    if (inboxState.pendingSelectId && !takePendingSelection()) {
      // A notification newer than the server's cached list (a toast can beat
      // it): read the list fresh once before giving up on the target.
      if (fresh) inboxState.pendingSelectId = null;
      else rereadForPending = true;
    }
    ensureGroupCaret();
    const item = selectedItem();
    // A silent poll rereads the shown ticket only for a newer notification on
    // it; opening or `r` also rereads a stale or (r) any copy.
    if (item?.identifier) {
      void loadIssue(item.identifier, fresh ? { force: true } : { revalidate: !silent });
    }
    say(inboxState.error || `${filterLinearInbox(inboxState.items, "unread").length} unread`);
  } catch (error) {
    if (generation !== loadGeneration) return;
    inboxState.error = error.message || "Unable to load Linear inbox.";
    say(inboxState.error);
  } finally {
    if (generation === loadGeneration) {
      inboxState.loading = false;
      render();
      if (rereadForPending) void loadInbox({ fresh: true, silent: true });
    }
  }
}

async function loadMore() {
  if (!inboxState.hasMore || !inboxState.cursor || inboxState.loading) return;
  inboxState.loading = true;
  render();
  try {
    const res = await fetch(`/api/linear/inbox?after=${encodeURIComponent(inboxState.cursor)}`);
    const json = await res.json().catch(() => ({}));
    const seen = new Set(inboxState.items.map((item) => item.id));
    const extra = sortLinearInbox(json.notifications || []).filter((item) => !seen.has(item.id));
    inboxState.items = sortLinearInbox([...inboxState.items, ...extra]);
    inboxState.hasMore = !!json.hasMore;
    inboxState.cursor = json.cursor || null;
    if (json.error) inboxState.error = json.error;
  } catch (error) {
    inboxState.error = error.message || "Unable to load more.";
  } finally {
    inboxState.loading = false;
    render();
  }
}

function renderRow(item, group) {
  const unread = isLinearNotificationUnread(item);
  const selected = item.id === inboxState.selectedId && inboxState.focusGroup === group;
  const when = requestTimeAgo(item.createdAt);
  const title = item.identifier
    ? `${item.identifier} ${item.issueTitle || item.title.replace(item.identifier, "").trim()}`.trim()
    : item.title;
  const summary = item.summary
    ? `<span class="inbox-row-summary">${escapeHtml(item.summary)}</span>`
    : "";
  return `<button class="inbox-row${selected ? " is-selected" : ""}${unread ? " is-unread" : ""}" type="button" role="option" aria-selected="${selected}" data-inbox-id="${escapeHtml(item.id)}" data-inbox-group="${group}">
    <span class="inbox-row-pip" aria-hidden="true"></span>
    <span class="inbox-row-copy">
      <span class="inbox-row-label">${escapeHtml(item.label || "Notification")}</span>
      <span class="inbox-row-title">${escapeHtml(title || "Linear notification")}</span>
      ${summary}
      <span class="inbox-row-meta">${escapeHtml([item.actor, when].filter(Boolean).join(" · "))}</span>
    </span>
  </button>`;
}

function renderGroupList(group, listEl) {
  if (!listEl) return;
  const items = itemsForGroup(group);
  if (!items.length) {
    const empty =
      inboxState.loading && !inboxState.items.length
        ? "Loading…"
        : group === "unread"
          ? "Caught up"
          : inboxState.configured
            ? "No notifications"
            : "Connect Linear to see inbox history";
    listEl.innerHTML = `<div class="inbox-empty">${escapeHtml(empty)}</div>`;
    return;
  }
  const groups = groupLinearInboxByDay(items);
  const more =
    group === "all" && inboxState.hasMore
      ? `<button class="inbox-load-more" type="button" data-inbox-verb="more">${inboxState.loading ? "Loading…" : "Load earlier"}</button>`
      : "";
  listEl.innerHTML =
    groups
      .map(
        (day) => `<div class="inbox-day">
        <div class="inbox-day-label">${escapeHtml(day.label)}</div>
        ${day.items.map((item) => renderRow(item, group)).join("")}
      </div>`,
      )
      .join("") + more;
}

function renderDetail() {
  if (!detailEl || !inboxState.open) return;
  const scrollTop = detailEl.querySelector(".plan-issue-layout")?.scrollTop || 0;
  const composerFocus = captureLinearComposerFocus(detailEl);
  if (!inboxState.configured && !inboxState.items.length) {
    detailEl.innerHTML = `<section class="inbox-detail-window">
      <div class="inbox-detail-empty">Use Connect in the Linear header to load inbox history.</div>
    </section>`;
    return;
  }
  const item = selectedItem();
  if (!item) {
    detailEl.innerHTML = `<section class="inbox-detail-window">
      <div class="inbox-detail-empty">${inboxState.loading ? "Loading…" : "Select a notification to see what happened."}</div>
    </section>`;
    return;
  }
  const unread = isLinearNotificationUnread(item);
  const cache = item.identifier ? linearIssueEntry(item.identifier) || {} : {};
  const issue = {
    ...(cache.detail || {}),
    identifier: item.identifier || cache.detail?.identifier || "",
    title: cache.detail?.title || item.issueTitle || item.title,
    url: cache.detail?.url || item.url || "",
  };
  const when = requestTimeAgo(item.createdAt);
  const review = isLinearReviewNotification(item);
  const commentText = item.body || item.summary || "";
  const leadHtml =
    commentText && item.identifier
      ? `<p class="inbox-detail-summary">${escapeHtml(item.summary || commentText)}</p>`
      : "";
  const verbs = linearInboxDetailVerbs(item, {
    unread,
    inboxUrl: inboxState.inboxUrl,
  });
  const verbButtons = verbs
    .map((verb) => {
      const label =
        verb === "read"
          ? "mark read"
          : verb === "copy"
            ? "copy link"
            : verb === "tab"
              ? "open in tab"
              : "open Linear";
      return `<button class="plan-verb" type="button" data-inbox-verb="${verb}">${label}</button>`;
    })
    .join("");
  const body = item.identifier
    ? renderLinearIssueLayout(issue, {
        loading: Boolean(cache.loading) && !cache.detail,
        error: cache.error || "",
        leadHtml,
        replyToId: linearIssueReplyTo(issue.identifier),
      })
    : `<div class="plan-issue-layout"><article class="plan-issue-doc">
        <h1 class="plan-issue-title">${escapeHtml(item.title || "Linear notification")}</h1>
        ${
          commentText
            ? `<div class="markdown-body inbox-detail-comment">${renderLinearIssueMarkdown(commentText)}</div>`
            : ""
        }
        ${
          review && item.url
            ? `${
                commentText
                  ? ""
                  : `<p class="plan-issue-empty">${escapeHtml(linearReviewDetailNote(item))}</p>`
              }
        <p class="inbox-detail-url"><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.url)}</a></p>`
            : commentText
              ? ""
              : `<p class="plan-issue-empty">${
                item.url
                  ? "This notification isn't a ticket. Open it in Linear."
                  : "No ticket on this notification."
              }</p>`
        }
      </article></div>`;
  detailEl.innerHTML = `<section class="inbox-detail-window" data-inbox-id="${escapeHtml(item.id)}">
    <header class="inbox-detail-bar">
      <span class="inbox-detail-label${unread ? " is-unread" : ""}">${escapeHtml(item.label || "Notification")}</span>
      <span class="inbox-detail-meta">${escapeHtml([item.actor, when].filter(Boolean).join(" · "))}</span>
      <span class="plan-focus-hint" aria-hidden="true">j k</span>
      <span class="inbox-detail-spacer"></span>
      ${verbButtons}
    </header>
    ${body}
  </section>`;
  if (issue.identifier) {
    bindLinearIssueCompose(detailEl, {
      identifier: issue.identifier,
      getIssue: () => linearIssueEntry(issue.identifier)?.detail || issue,
      setIssue: (_id, next) => {
        const nextCache = linearIssueEntry(issue.identifier);
        if (nextCache) nextCache.detail = next;
      },
      render: () => renderDetail(),
      onPosted: () => loadIssue(issue.identifier, { force: true }),
    });
    bindLinearIssueReactions(detailEl, {
      identifier: issue.identifier,
      getIssue: () => linearIssueEntry(issue.identifier)?.detail || null,
      setIssue: (_id, next) => {
        const nextCache = linearIssueEntry(issue.identifier);
        if (nextCache) nextCache.detail = next;
      },
      render: () => renderDetail(),
      onReacted: () => loadIssue(issue.identifier, { force: true }),
    });
  }
  const scroller = detailEl.querySelector(".plan-issue-layout");
  if (scroller) scroller.scrollTop = scrollTop;
  revealNotificationTarget();
  restoreLinearComposerFocus(detailEl, composerFocus);
}

function render() {
  // A response may settle after a tab switch. Keep the retained DOM and its
  // scroll positions until this view is visible again.
  if (!viewEl || !inboxState.open) return;
  const unread = itemsForGroup("unread");
  const all = itemsForGroup("all");
  if (unreadCountEl) unreadCountEl.textContent = String(unread.length);
  if (allCountEl) allCountEl.textContent = String(all.length);
  viewEl.dataset.focusGroup = inboxState.focusGroup;
  viewEl.querySelector("[data-inbox-box=unread]")?.classList.toggle(
    "is-active-focus",
    inboxState.focusGroup === "unread",
  );
  viewEl.querySelector("[data-inbox-box=all]")?.classList.toggle(
    "is-active-focus",
    inboxState.focusGroup === "all",
  );
  detailEl?.classList.toggle("is-active-focus", inboxState.focusGroup === "detail");
  renderGroupList("unread", unreadListEl);
  renderGroupList("all", allListEl);
  renderDetail();
}

function scrollDetail(delta) {
  const scroller = detailEl?.querySelector(".plan-issue-layout");
  if (!scroller) return;
  const step = Math.max(72, Math.round(scroller.clientHeight * 0.35));
  scroller.scrollBy(0, delta * step);
}

function focusDetail() {
  if (!selectedItem()) return;
  inboxState.focusGroup = "detail";
  render();
  say(groupAnnounce());
}

function cycleGroup(delta) {
  const groups = ["unread", "all", "detail"];
  const idx = groups.indexOf(inboxState.focusGroup);
  const next = groups[(idx < 0 ? 0 : idx + delta + groups.length) % groups.length];
  inboxState.focusGroup = next;
  if (next !== "detail") {
    const items = itemsForGroup(next);
    if (!items.some((item) => item.id === inboxState.selectedId)) {
      inboxState.selectedId = items[0]?.id || null;
    }
    const item = selectedItem();
    if (item?.identifier) void loadIssue(item.identifier, { revalidate: true });
  }
  render();
  if (next !== "detail") revealFocused();
  say(groupAnnounce());
}

function moveInGroup(delta) {
  if (inboxState.focusGroup === "detail") {
    scrollDetail(delta);
    return;
  }
  const items = itemsForGroup();
  if (!items.length) return;
  const nextId = moveLinearInboxSelection(items, inboxState.selectedId, delta);
  selectItem(nextId, { group: inboxState.focusGroup });
  say(groupAnnounce());
}

// gg/G boundary jump, the list peer of moveInGroup: on a row list it selects the
// first/last item; in the focused ticket it scrolls the detail to top/bottom —
// the same "j/k moves, gg/G to the ends" contract used on the main page,
// Requests, Plan, and Messages.
function jumpInGroup(where) {
  if (inboxState.focusGroup === "detail") {
    const scroller = detailEl?.querySelector(".plan-issue-layout");
    if (scroller) scroller.scrollTo(0, where === "top" ? 0 : scroller.scrollHeight);
    return;
  }
  const items = itemsForGroup();
  if (!items.length) return;
  const target = where === "top" ? items[0] : items[items.length - 1];
  selectItem(target.id, { group: inboxState.focusGroup });
  say(groupAnnounce());
}

async function runVerb(verb, item = selectedItem()) {
  try {
    if (verb === "more") {
      await loadMore();
      return;
    }
    if (verb === "refresh") {
      await loadInbox({ fresh: true });
      return;
    }
    if (verb === "read") {
      await markRead(item);
      setStatus("Marked read");
      return;
    }
    if (verb === "copy") {
      const url = inboxItemUrl(item);
      if (!url) throw new Error("No URL on that notification.");
      await copyText(url);
      setStatus("Copied link");
      return;
    }
    if (verb === "tab") {
      const url = inboxItemUrl(item);
      if (!url) throw new Error("No URL on that notification.");
      window.open(url, "_blank", "noopener,noreferrer");
      await markRead(item);
      setStatus("Opened in a new tab");
      return;
    }
    if (verb === "linear") {
      await openInLinearApp(inboxItemUrl(item), { fallbackToBrowser: false });
      await markRead(item);
      setStatus("Opened Linear");
    }
  } catch (error) {
    setStatus(error.message);
    say(error.message);
  }
}

function onViewClick(event) {
  const more = event.target.closest("[data-inbox-verb]");
  if (more) {
    event.preventDefault();
    void runVerb(more.dataset.inboxVerb, selectedItem());
    return;
  }
  const row = event.target.closest(".inbox-row");
  if (row) {
    event.preventDefault();
    selectItem(row.dataset.inboxId, { group: row.dataset.inboxGroup });
    const item = selectedItem();
    if (item && !item.identifier && item.url && !isLinearReviewNotification(item)) {
      void runVerb("linear", item);
    }
    return;
  }
  if (event.target.closest("[data-issue-compose], .plan-issue-compose, [data-issue-verb]")) {
    inboxState.focusGroup = "detail";
    if (viewEl) viewEl.dataset.focusGroup = "detail";
    viewEl?.querySelector("[data-inbox-box=unread]")?.classList.remove("is-active-focus");
    viewEl?.querySelector("[data-inbox-box=all]")?.classList.remove("is-active-focus");
    detailEl?.classList.add("is-active-focus");
    return;
  }
  if (event.target.closest(".inbox-detail")) {
    inboxState.focusGroup = "detail";
    if (viewEl) viewEl.dataset.focusGroup = "detail";
    viewEl?.querySelector("[data-inbox-box=unread]")?.classList.remove("is-active-focus");
    viewEl?.querySelector("[data-inbox-box=all]")?.classList.remove("is-active-focus");
    detailEl?.classList.add("is-active-focus");
    say(groupAnnounce());
  }
}

function renderInboxSearchResults(results, selectedIndex) {
  if (!searchResultsEl) return;
  searchResultsEl.innerHTML = "";
  if (!results.length) {
    searchResultsEl.innerHTML = `<div class="search-empty">No matching notifications</div>`;
    return;
  }
  results.forEach((item, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `search-result linear-inbox-search-result${index === selectedIndex ? " is-selected" : ""}`;
    button.dataset.inboxId = item.id;
    button.innerHTML = `<span class="search-result-title">${escapeHtml(item.identifier || item.label)}</span>
      <span class="search-result-meta">${escapeHtml(item.title)}</span>`;
    button.addEventListener("click", () => {
      inboxSearch.setSelected(index);
      inboxSearch.choose();
    });
    searchResultsEl.append(button);
  });
}

// Inbox WRAPS on arrow nav and keeps its historical preventDefault-only keydown
// (stopKeys:false) + raw event.key (keyOf default).
const inboxSearch = createSearchOverlay({
  overlayEl: searchOverlayEl,
  inputEl: searchInputEl,
  search: (query) => searchLinearInbox(inboxState.items, query),
  render: renderInboxSearchResults,
  onChoose: (item) => {
    if (!item) return;
    inboxSearch.close();
    const group =
      isLinearNotificationUnread(item) && itemsForGroup("unread").some((row) => row.id === item.id)
        ? "unread"
        : "all";
    selectItem(item.id, { group });
  },
  wrap: true,
  stopKeys: false,
  onClose: ({ restoreFocus }) => {
    if (restoreFocus) viewEl?.focus({ preventScroll: true });
  },
});

function showInboxSearch() {
  inboxSearch.show();
}

function closeInboxSearch(opts) {
  inboxSearch.close(opts);
}

export function isLinearInboxOpen() {
  return inboxState.open;
}

export function closeLinearInbox({ restoreFocus = true } = {}) {
  if (!inboxState.open) return;
  inboxState.open = false;
  closeInboxSearch({ restoreFocus: false });
  stopPoll?.();
  stopPoll = null;
  viewEl.hidden = true;
  setInboxChrome(false);
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  if (restoreFocus) document.querySelector("#keyboardSink")?.focus();
}

export function openLinearInbox({ fresh = false } = {}) {
  if (inboxState.open) return;
  window.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "linear-inbox" } }));
  inboxState.open = true;
  viewEl.hidden = false;
  setInboxChrome(true);
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  viewEl.focus({ preventScroll: true });
  void loadInbox({ fresh });
  // Silent, resting while the tab is hidden, and once on return.
  stopPoll ??= everyWhileVisible(() => loadInbox({ silent: true }), 20000);
}

export function openLinearInboxAt(id) {
  inboxState.pendingSelectId = typeof id === "string" && id.trim() ? id.trim() : null;
  if (inboxState.pendingSelectId) revealedNotificationId = null;
  if (inboxState.open) {
    ensureGroupCaret();
    render();
    revealFocused();
    // Not in the list we hold yet (the notification beat the Inbox poll):
    // read the list now; it takes the pending selection and loads the ticket.
    if (inboxState.pendingSelectId) {
      void loadInbox({ fresh: true, silent: true });
      return;
    }
    const item = selectedItem();
    if (item?.identifier) void loadIssue(item.identifier, { revalidate: true });
    return;
  }
  // Opened for one notification: read the list fresh so it holds that row.
  openLinearInbox({ fresh: Boolean(inboxState.pendingSelectId) });
}

export function toggleLinearInbox() {
  if (inboxState.open) closeLinearInbox();
  else openLinearInbox();
}

export function handleLinearInboxKeydown(event) {
  if (searchOverlayEl && !searchOverlayEl.hidden) return true;
  // The reaction picker is a portal, not a focus group: its search, grid
  // arrows, Tab loop and Escape own the keyboard while focused.
  if (linearReactionPickerContains(event.target)) return true;
  // Enter/Space on a keyboard-focused reaction chip or add button presses it.
  if (isLinearReactionKeyPress(event)) return true;
  const typing = event.target && ["INPUT", "TEXTAREA"].includes(event.target.tagName);
  if (typing) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.target.blur();
    }
    return true;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  const key = normalizedKey(event);
  if (key === "/") {
    event.preventDefault();
    showInboxSearch();
    return true;
  }
  if (key === "a") {
    event.preventDefault();
    closeLinearInbox();
    return true;
  }
  if (key === "Escape") {
    event.preventDefault();
    closeLinearInbox();
    return true;
  }
  if (key === "Tab") {
    event.preventDefault();
    cycleGroup(event.shiftKey ? -1 : 1);
    return true;
  }
  if (key === "h" || key === "ArrowLeft") {
    event.preventDefault();
    cycleGroup(-1);
    return true;
  }
  if (key === "l" || key === "ArrowRight") {
    event.preventDefault();
    cycleGroup(1);
    return true;
  }
  if (key === "j" || key === "ArrowDown") {
    event.preventDefault();
    moveInGroup(1);
    return true;
  }
  if (key === "k" || key === "ArrowUp") {
    event.preventDefault();
    moveInGroup(-1);
    return true;
  }
  if (key === "g") {
    event.preventDefault();
    if (overlaysSlice.get().pendingG) {
      overlaysSlice.set({ pendingG: false });
      jumpInGroup("top");
    } else {
      overlaysSlice.set({ pendingG: true });
      window.setTimeout(() => {
        overlaysSlice.set({ pendingG: false });
      }, 900);
    }
    return true;
  }
  if (key === "G") {
    event.preventDefault();
    overlaysSlice.set({ pendingG: false });
    jumpInGroup("bottom");
    return true;
  }
  if (key === "c") {
    event.preventDefault();
    const item = selectedItem();
    // No ticket to comment on (a review, a project update): copy its link.
    if (item && !item.identifier) {
      void runVerb("copy", item);
      return true;
    }
    focusLinearIssueComposer(detailEl);
    return true;
  }
  if (key === "Enter") {
    event.preventDefault();
    if (inboxState.focusGroup !== "detail") focusDetail();
    return true;
  }
  if (key === "d") {
    event.preventDefault();
    void runVerb("read");
    return true;
  }
  if (key === "o") {
    event.preventDefault();
    void runVerb("linear");
    return true;
  }
  if (key === "r") {
    event.preventDefault();
    void runVerb("refresh");
    return true;
  }
  return true;
}

export function initLinearInbox() {
  if (!viewEl) return;
  viewEl.addEventListener("click", onViewClick);
  viewEl.querySelector("[data-inbox-refresh]")?.addEventListener("click", (event) => {
    event.preventDefault();
    void runVerb("refresh");
  });
  // input / keydown / backdrop-click are wired by createSearchOverlay (inboxSearch).
  window.addEventListener("top-level-view:open", (event) => {
    if (event.detail?.view !== "linear-inbox") closeLinearInbox({ restoreFocus: false });
  });
}

window.addEventListener("linear:notification-open", (event) => {
  const id = typeof event.detail?.id === "string" ? event.detail.id.trim() : "";
  if (!id) return;
  event.preventDefault();
  openLinearInboxAt(id);
});
