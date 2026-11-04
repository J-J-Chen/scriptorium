// plugins/wechat/client/chip.js — WeChat unread chip (read-only, count only;
// phase 3 increment 3.7, public/js/widgets/wechat.js until then).
//
// WeChat for Mac encrypts its chat store, so the server reports the one thing
// WeChat publishes in the clear: the count on its Dock badge (server/reader.js).
// The chip shows that count and nothing else (no chat names, no message text,
// and no dropdown, since there is nothing to list); a click brings WeChat
// forward. It stays hidden at 0 and while WeChat is closed (the server's
// "stale": no badge then, and since 2026-10-08 a closed WeChat is no
// notification), and shows a red "!" when the badge can't be read, so a
// problem never looks like "nothing unread". Nothing here alerts. index.js
// mounts it (the loader runs the client only while the plugin is on); a non-ok
// read (the host's 503 once the plugin is off) keeps the last snapshot.

import { everyWhileVisible } from "/js/core/visible-interval.js";

const POLL_MS = 10000;
// After a click, re-read once WeChat has had time to come forward, without
// waiting for the next poll.
const AFTER_OPEN_REFRESH_MS = 2500;

// Set once by mountWechatChip (index.js builds the markup), so importing this
// module queries no DOM.
let wechatWidgetEl = null;
let wechatToggleEl = null;
let wechatCountEl = null;
let wechatStatusEl = null;

let wcSnapshot = null;
let wcStarted = false;
let wcRefreshGeneration = 0;

// "hidden" | "notifs" | "error"
function wechatView() {
  if (!wcSnapshot?.enabled) return "hidden";
  if (wcSnapshot.state === "error") return "error";
  if (wcSnapshot.state === "ok" && ["exact", "atLeast", "dot"].includes(wcSnapshot.countKind)) {
    return "notifs";
  }
  return "hidden"; // ok with no badge, WeChat closed (stale), or not installed
}

function countText() {
  const { countKind, count } = wcSnapshot;
  if (countKind === "exact") return String(count);
  if (countKind === "atLeast") return `${count}+`;
  return "•"; // a badge with no number
}

function countLabel() {
  const { countKind, count } = wcSnapshot;
  if (countKind === "exact") return `${count} unread WeChat message${count === 1 ? "" : "s"}`;
  if (countKind === "atLeast") return `${count}+ unread WeChat messages`;
  return "Unread WeChat messages";
}

function setToggleLabel(label) {
  wechatToggleEl.title = label;
  wechatToggleEl.setAttribute("aria-label", label);
}

function renderWechatWidget() {
  const view = wechatView();
  wechatWidgetEl.hidden = view === "hidden";
  wechatWidgetEl.classList.toggle("has-notifs", view === "notifs");
  wechatWidgetEl.classList.toggle("is-error", view === "error");
  if (view === "hidden") return;
  if (view === "notifs") {
    wechatCountEl.textContent = countText();
    wechatStatusEl.textContent = "";
    setToggleLabel(`${countLabel()} · click to open WeChat`);
    return;
  }
  wechatCountEl.textContent = "!";
  wechatStatusEl.textContent = "Can't read WeChat";
  setToggleLabel(
    wcSnapshot.error?.kind === "format"
      ? "macOS changed how it reports WeChat's Dock badge, so Scriptorium needs an update"
      : "Can't read WeChat's Dock badge · it retries automatically",
  );
}

async function openWechatApp() {
  try {
    await fetch("/api/wechat/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "app" }),
    });
  } catch {
    /* best-effort: the chip keeps its state */
  }
  window.setTimeout(() => void refreshWechat({ fresh: true }), AFTER_OPEN_REFRESH_MS);
}

export async function refreshWechat(options = {}) {
  if (!wcStarted) return;
  const generation = ++wcRefreshGeneration;
  try {
    const response = await fetch(options.fresh ? "/api/wechat/unread?fresh=1" : "/api/wechat/unread");
    if (!response.ok) return;
    const data = await response.json();
    if (generation !== wcRefreshGeneration) return;
    wcSnapshot = data;
    renderWechatWidget();
  } catch {
    /* best-effort; keep the last good values */
  }
}

// The poll rests while the tab is hidden; the host's refresh-on-return entry
// (index.js) is the one refresh on return.
export function startWechatPolling() {
  if (wcStarted || !wechatWidgetEl) return;
  wcStarted = true;
  refreshWechat();
  everyWhileVisible(refreshWechat, POLL_MS, { runOnReturn: false });
}

// Binds the chip index.js built (once; a second call is a no-op).
export function mountWechatChip(root) {
  if (wechatWidgetEl || !root) return;
  wechatWidgetEl = root;
  wechatToggleEl = root.querySelector("#wechatToggle");
  wechatCountEl = root.querySelector("#wechatCount");
  wechatStatusEl = root.querySelector("#wechatStatus");
  wechatToggleEl.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.detail !== 0) wechatToggleEl.blur();
    void openWechatApp();
  });
}
