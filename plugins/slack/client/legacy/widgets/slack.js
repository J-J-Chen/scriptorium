// widgets/slack.js — Slack notifications widget (DMs/mentions/threads,
// Socket Mode push via the events socket's `slack` topic, 5.19, else SSE).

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
import {
  resolveSlackMentionText,
  slackTextHtml,
} from "/js/slack-message-text.js";
import {
  loadSlackDirectory,
  slackDirectory,
  subscribeSlackDirectory,
} from "../slack-directory.js";
import { compareSlackTimestamps } from "../slack-messages-model.js";
import { openInSlackApp } from "../slack-app-open.js";
import {
  SLACK_NOTIFY_DEFAULT_LEVEL,
  slackNotifyLevelGlyph,
  slackNotifyLevelShortLabel,
  slackNotifyLevelState,
  slackNotifyLevelTitle,
} from "../slack-notify-levels.js";
import {
  adoptChannelLevelRoster,
  channelLevelEntries,
  channelNotifyLevel,
  setChannelLevel,
  subscribeChannelLevels,
} from "../slack-channel-levels.js";
import {
  closeSlackLevelMenu,
  openSlackLevelMenu,
  reanchorSlackLevelMenu,
  slackLevelMenuKey,
} from "../slack-level-menu.js";

// --- Slack notifications widget ----------------------------------------------
// The Slack analogue of the Linear widget above. It reuses the same markup,
// styles, and interaction model; the one visible difference is the badge, which
// reads "<total> @ <direct>" — <direct> being the unread DMs and @-mentions.
const slackWidgetEl = document.querySelector("#slackWidget");

const slackToggleEl = document.querySelector("#slackToggle");

const slackCountEl = document.querySelector("#slackCount");

const slackDirectEl = document.querySelector("#slackDirect");

const slackLatestEl = document.querySelector("#slackLatest");

const slackDndEl = document.querySelector("#slackDnd");

const slackClearEl = document.querySelector("#slackClear");

const slackDropdownEl = document.querySelector("#slackDropdown");

const SLACK_APPS_URL = "https://api.slack.com/apps";
const SLACK_WIDGET_READ_TIMEOUT_MS =
  Math.max(1, Number(globalThis.__slackWidgetReadTimeoutMs) || 10_000);
const SLACK_WIDGET_FALLBACK_FLOOR_MS = 30_000;
const SLACK_WIDGET_CACHE_RECOVERY_DELAY_MS = 750;
const SLACK_WIDGET_CACHE_RECOVERY_ATTEMPTS = 4;

let slackNotifs = [];

let slackDirectCount = 0;

// Poll/focus/policy reads share one browser request. Socket push has a separate
// cache-snapshot lane so it cannot wait behind a broad Slack reconstruction.
// Both lanes share a generation fence: after a newer response paints, an older
// request can finish but cannot move the widget backward.
let slackNotificationRefreshPromise = null;
let slackNotificationRefreshQueued = false;
let slackNotificationSnapshotPromise = null;
let slackNotificationSnapshotQueued = false;
let slackNotificationRequestGeneration = 0;
let slackNotificationAppliedGeneration = 0;
let slackNotificationFallbackAt = 0;
let slackNotifPollingStarted = false;
// {cards, stream, events}: armed by the slack plugin's client from its
// features (3.21) and its host's events API (5.19). null = never armed (the
// plugin off, or its client not loaded or dropped): nothing here renders,
// polls or streams.
let slackWidgetPlan = null;
let slackNotificationCacheRecoveryTimer = null;
let slackNotificationCacheRecoveryPending = false;
let slackNotificationCacheRecoveryAttemptsRemaining = 0;
let slackNotificationReplayCachedAfterOrdinary = false;

const slackProjectedReadThrough = new Map();
const SLACK_PROJECTED_READ_CAP = 500;

// The channels moved off the every-message default (the "Muted / @-only" roster)
// live in the ONE shared projection in ../slack-channel-levels.js, so this widget
// and the Messages page never disagree while a poll is pending. Read them with
// channelLevelEntries().

const SLACK_LEVEL_DISCOVERY_RANK = new Map([
  ["all", 0],
  ["mentions-broadcasts", 1],
  ["mentions", 2],
  ["muted", 3],
]);


let slackConfigured = true;

let slackDnd = false;

let slackDndPending = false;

let slackDndRefreshAfterPending = false;

let slackDndRevision = 0;

// assume connected until the first poll says otherwise
let slackError = null;

// a token/scope problem reported by the last poll
let slackWorkspaceUrl = "https://app.slack.com";

let slackDropdownOpen = false;

let slackRealtime = false;

// whether the server has a live Socket Mode push
let slackEventSource = null;
// The events socket's `slack` topic (5.19) once subscribed: {up, offered}.
let slackEventsTopic = null;
// The page's first push sync (either transport) has run: a later one is a
// reconnect.
let slackEventsEstablished = false;

// Connected users can reopen one of the existing credential forms: replace the
// user token after a scope update, or add an app token for real-time delivery.
let slackConnectFormMode = null;

// The "Mute channels…" picker. A card's level control only reaches a channel that
// already produced a card, and the roster only lists channels already moved off
// the default, so a quiet channel could not be muted ahead of time. The picker
// lists EVERY joined channel (/api/slack/notifications/channel-directory) and
// sets levels through the same shared portal menu, so muting stays pointer-only.
// It is a dropdown MODE like slackConnectFormMode: its shell (header, filter,
// list) is built once and every poll/SSE/level re-render rebuilds only the rows,
// so a half-typed filter keeps its text, caret and focus.
let slackChannelPickerOpen = false;
let slackChannelDirectory = null; // { channels: [{ id, name, isPrivate }], complete }
let slackChannelDirectoryError = null;
let slackChannelDirectoryLoading = false;
let slackChannelDirectoryGeneration = 0;
// The status and rows last painted, so an unchanged re-render leaves that DOM
// (and the element holding focus) alone. null forces the next paint.
let slackChannelPickerStatusPainted = null;
let slackChannelPickerRowsHtml = null;
const SLACK_CHANNEL_PICKER_ROW_CAP = 150;
// The first, uncached walk can span several paced users.conversations pages.
const SLACK_CHANNEL_DIRECTORY_TIMEOUT_MS = 30_000;

async function fetchSlackWidgetJson(path, { timeoutMs = SLACK_WIDGET_READ_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let timeoutId = null;
  const timeout = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => {
      controller.abort();
      reject(new Error("Slack widget request timed out."));
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      fetch(path, {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      }),
      timeout,
    ]);
    const data = await Promise.race([
      response.json(),
      timeout,
    ]);
    return { response, data };
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function clearSlackNotificationCacheRecovery() {
  slackNotificationCacheRecoveryPending = false;
  slackNotificationCacheRecoveryAttemptsRemaining = 0;
  if (slackNotificationCacheRecoveryTimer !== null) {
    window.clearTimeout(slackNotificationCacheRecoveryTimer);
    slackNotificationCacheRecoveryTimer = null;
  }
}

function scheduleSlackNotificationCacheRecovery({ resetAttempts = false } = {}) {
  if (resetAttempts) {
    slackNotificationCacheRecoveryPending = true;
    slackNotificationCacheRecoveryAttemptsRemaining = SLACK_WIDGET_CACHE_RECOVERY_ATTEMPTS;
  } else if (!slackNotificationCacheRecoveryPending) {
    return false;
  }
  if (slackNotificationCacheRecoveryAttemptsRemaining <= 0) {
    slackNotificationCacheRecoveryPending = false;
    return false;
  }
  if (
    slackNotificationRefreshPromise ||
    slackNotificationSnapshotPromise ||
    slackNotificationCacheRecoveryTimer !== null
  ) {
    return true;
  }
  slackNotificationCacheRecoveryAttemptsRemaining -= 1;
  slackNotificationCacheRecoveryTimer = window.setTimeout(() => {
    slackNotificationCacheRecoveryTimer = null;
    if (!slackNotificationCacheRecoveryPending) return;
    void refreshSlackNotifications({ cached: true });
  }, SLACK_WIDGET_CACHE_RECOVERY_DELAY_MS);
  return true;
}

function renderSlackLatest() {
  slackLatestEl.innerHTML = slackNotifs.length
    ? slackTextHtml(
        slackNotifs[0].title ||
          slackNotifs[0].summary ||
          slackNotifs[0].label ||
          "Notification",
        slackDirectory(),
      )
    : "";
}

// Same states as the Linear widget, plus an error state:
//   - not configured  -> a "Connect" button; the dropdown holds the paste-token form
//   - errored          -> a "needs attention" button; dropdown shows the error + reconnect form
//   - has notifications -> "<total> @ <direct>" badge + clear-all X; dropdown lists cards
//   - configured, empty -> just the glyph; clicking opens Slack directly
// Slack off in /api/config integrations (2.9c): no chip, no poll, no stream.
// Never armed, or armed without the notifications feature (3.21): no chip.
function renderSlackWidget() {
  if (!slackWidgetPlan?.cards || !integrationChipOn("slack")) {
    slackWidgetEl.hidden = true;
    if (slackDropdownOpen) closeSlackDropdown();
    return;
  }
  slackWidgetEl.hidden = false;
  slackWidgetEl.classList.remove("is-disconnected", "is-empty", "has-notifs");
  slackWidgetEl.classList.toggle("is-dnd", slackDnd);
  slackLatestEl.replaceChildren();
  slackDirectEl.hidden = true;
  if (!slackConfigured) {
    slackWidgetEl.classList.add("is-disconnected");
    slackToggleEl.title = "Connect Slack";
  } else if (slackError && !slackNotifs.length) {
    // A scope/token problem (e.g. after switching apps): treat like disconnected
    // so the user gets a reconnect affordance instead of a silently-empty widget.
    slackWidgetEl.classList.add("is-disconnected");
    slackToggleEl.title = slackError;
  } else if (slackNotifs.length) {
    slackWidgetEl.classList.add("has-notifs");
    slackCountEl.textContent = String(slackNotifs.length);
    // The Slack-specific bit: surface unread DMs/@-mentions as a second badge so
    // the total reads "<total> @ <direct>".
    if (slackDirectCount > 0) {
      slackDirectEl.textContent = `@ ${slackDirectCount}`;
      slackDirectEl.hidden = false;
    }
    renderSlackLatest();
    const directSuffix = slackDirectCount > 0
      ? ` · ${slackDirectCount} direct`
      : "";
    slackToggleEl.title = `${slackNotifs.length} Slack notification${
      slackNotifs.length === 1 ? "" : "s"
    }${directSuffix}${slackDnd ? " · Do Not Disturb" : ""}`;
  } else {
    slackWidgetEl.classList.add("is-empty");
    slackToggleEl.title = `Open Slack${slackDnd ? " · Do Not Disturb" : ""}`;
  }
  const dndAction = `${slackDnd ? "Turn off" : "Turn on"} Do Not Disturb for Slack`;
  slackDndEl.setAttribute("aria-pressed", String(slackDnd));
  slackDndEl.setAttribute("aria-label", dndAction);
  slackDndEl.setAttribute("aria-disabled", String(slackDndPending));
  slackDndEl.title = dndAction;
  if (slackDropdownOpen) {
    if (slackDropdownHasContent()) renderSlackDropdown();
    else closeSlackDropdown();
  }
}

function slackConnectFormHtml(error, opts = {}) {
  const upgrade = !!opts.realtimeUpgrade;
  const reconnect = !!opts.reconnect;
  const title = upgrade ? "Enable real-time" : reconnect ? "Update Slack connection" : "Connect Slack";
  const intro = upgrade
    ? `Add an <b>app-level token</b> for real-time notifications. Your user token stays as-is — leave that field blank.`
    : reconnect
      ? `Paste the refreshed Slack <b>user token</b>. Your existing real-time app token stays in place.`
      : `Paste a Slack <b>user token</b> to see your unread DMs and mentions here.`;
  const setupSteps = reconnect
    ? ""
    : `<ol class="chip-connect-steps">
        <li>Open <a href="${SLACK_APPS_URL}" target="_blank" rel="noopener">api.slack.com/apps</a> and create (or open) an app in your workspace.</li>
        <li>Under <b>OAuth &amp; Permissions</b>, add the <b>User Token Scopes</b> <code>channels:read</code>, <code>channels:write</code>, <code>groups:read</code>, <code>groups:write</code>, <code>im:read</code>, <code>im:write</code>, <code>mpim:read</code>, <code>mpim:write</code>, <code>channels:history</code>, <code>groups:history</code>, <code>im:history</code>, <code>mpim:history</code>, <code>users:read</code>, <code>usergroups:read</code>, <code>emoji:read</code>, <code>files:read</code>, <code>files:write</code>, <code>chat:write</code>, <code>reactions:read</code>, and <code>reactions:write</code>.</li>
        <li>Install (or reinstall) the app and copy the <b>User OAuth Token</b> (starts with <code>xoxp-</code>).</li>
        <li>Paste it below and Connect.</li>
      </ol>`;
  const appTokenField = reconnect
    ? ""
    : `<p class="chip-connect-help slack-realtime-help">Optional — for <b>real-time</b> notifications instead of polling: enable <b>Socket Mode</b>, subscribe to the user events <code>message.im</code>, <code>message.channels</code>, <code>message.groups</code>, <code>message.mpim</code>, then create an <b>app-level token</b> with <code>connections:write</code> and paste it (<code>xapp-…</code>).</p>
        <input
          class="slack-app-token-input"
          type="password"
          placeholder="xapp-…  (optional, real-time)"
          autocomplete="off"
          spellcheck="false"
          aria-label="Slack app-level token"
        />`;
  return `<div class="chip-dropdown-header"><span>${title}</span></div>
    <div class="chip-connect">
      <p class="chip-connect-help">${intro}</p>
      ${setupSteps}
      <form class="chip-connect-form">
        <input
          class="chip-connect-input"
          type="password"
          placeholder="xoxp-…"
          autocomplete="off"
          spellcheck="false"
          aria-label="Slack user token"
        />
        ${appTokenField}
        <button class="chip-connect-submit" type="submit">Connect</button>
      </form>
      <div class="chip-connect-error" role="alert"${error ? "" : " hidden"}>${
        error ? escapeHtml(error) : ""
      }</div>
    </div>`;
}

// The per-channel notification-level control. The menu itself is the shared
// portal in slack-level-menu.js: this dropdown scrolls, so a popover parented to
// a card (or worse, to a chip in the footer roster) is clipped out of sight.
// `key` is per-CONTROL — a channel can have both a card and a roster chip, and
// only the clicked one opens.
function slackLevelControlHtml(id, name, level) {
  const open = slackLevelMenuKey() === `card:${id}`;
  return `<button class="slack-notif-mode is-${slackNotifyLevelState(level)}${
    open ? " is-open" : ""
  }" type="button" data-level-menu="card:${escapeHtml(id)}" data-level-id="${escapeHtml(
    id,
  )}" data-level-name="${escapeHtml(name)}" data-level="${escapeHtml(
    level,
  )}" aria-haspopup="menu" aria-expanded="${open}" title="${escapeHtml(
    `${slackNotifyLevelTitle(level)} — click to change`,
  )}" aria-label="${escapeHtml(slackNotifyLevelTitle(level))}">${slackNotifyLevelGlyph(
    level,
  )}</button>`;
}

// One notification card. Mirrors the Linear card; direct (DM / @-mention) items
// get the `is-direct` class so they pick up the peach accent. Channel cards also
// carry the four-level notification control (all / mentions+@channel / mentions
// / muted); DMs and group DMs carry no level, as in Slack.
function slackNotifCardHtml(notif, featured) {
  const meta = [resolveSlackMentionText(notif.actor, slackDirectory()), requestTimeAgo(notif.createdAt)]
    .filter(Boolean)
    .join(" · ");
  const summary =
    featured && notif.summary
      ? `<span class="chip-notif-summary">${slackTextHtml(notif.summary, slackDirectory())}</span>`
      : "";
  const level = notif.level;
  const modeButton = level
    ? slackLevelControlHtml(notif.id, notif.name || "", level)
    : "";
  return `<div class="chip-notif${featured ? " is-featured" : ""}${
    notif.direct ? " is-direct" : ""
  }" role="menuitem" tabindex="0" data-id="${escapeHtml(notif.id)}"${
    notif.url ? ` data-url="${escapeHtml(notif.url)}"` : ""
  }>
      <span class="chip-notif-label">${escapeHtml(notif.label || "Notification")}${
        featured ? `<span class="chip-notif-latest">Latest</span>` : ""
      }</span>
      <span class="chip-notif-title">${slackTextHtml(
        notif.title || "Slack notification",
        slackDirectory(),
      )}</span>
      ${summary}
      ${meta ? `<span class="chip-notif-meta">${escapeHtml(meta)}</span>` : ""}
      ${modeButton}
      <button class="chip-notif-close" type="button" data-close="${escapeHtml(
        notif.id,
      )}" title="Close notification" aria-label="Close notification">✕</button>
    </div>`;
}

// Every channel moved off the every-message default, listed under the cards with
// its level and an undo. Muting produces no card at all, so there is no
// card-level control to find: this roster (or the "Mute channels…" picker) is the
// way back for a muted channel.
function slackDemotedChannelsHtml() {
  const demoted = channelLevelEntries();
  if (!demoted.length) return "";
  const chips = demoted
    .map((channel) => {
      const name = channel.name || channel.id;
      const level = channel.level || "mentions-broadcasts";
      const open = slackLevelMenuKey() === `chip:${channel.id}`;
      // The chip itself opens the level menu (the ✕ stays a one-click restore).
      return `<span class="slack-mentions-only-chip is-${slackNotifyLevelState(level)}"><button
        type="button" class="slack-mentions-only-chip-level" data-level-menu="chip:${escapeHtml(
          channel.id,
        )}" data-level-id="${escapeHtml(channel.id)}" data-level-name="${escapeHtml(
          channel.name || "",
        )}" data-level="${escapeHtml(level)}" aria-haspopup="menu"
        aria-expanded="${open}" title="${escapeHtml(
          `${slackNotifyLevelTitle(level)} — click to change`,
        )}"><span class="slack-level-glyph" aria-hidden="true">${slackNotifyLevelGlyph(
          level,
        )}</span>#${escapeHtml(name)}</button><button
        type="button" data-level-set="all" data-level-id="${escapeHtml(channel.id)}"
        data-level-name="${escapeHtml(channel.name || "")}"
        title="Notify on all messages again" aria-label="Notify on all messages in #${escapeHtml(
          name,
        )}">✕</button></span>`;
    })
    .join("");
  return `<div class="slack-mentions-only"><span class="slack-mentions-only-label">Muted / @-only</span>${chips}</div>`;
}

function renderSlackDropdown() {
  // Only a disconnect ends picker mode (fall through to the connect form). A
  // notification-read error is often transient and the picker reads its own
  // route, whose failures it reports with a Retry, so it stays put through one.
  if (slackChannelPickerOpen) {
    if (slackConfigured && !slackConnectFormMode) {
      renderSlackChannelPicker();
      return;
    }
    slackChannelPickerOpen = false;
  }
  // Whichever connect-form variant is on screen, don't rebuild it over the
  // user's half-typed tokens (this form has two fields, so a tab switch to
  // copy the second one triggers the refocus refresh mid-paste). Submit-path
  // errors write into the existing DOM, so nothing is lost by skipping.
  const formShowing = !!slackDropdownEl.querySelector(".chip-connect-form");
  // A connected user explicitly opened the user-token or app-token form.
  if (slackConnectFormMode && slackConfigured && !slackError) {
    if (!formShowing) {
      slackDropdownEl.innerHTML = slackConnectFormHtml(null, {
        realtimeUpgrade: slackConnectFormMode === "realtime",
        reconnect: slackConnectFormMode === "reconnect",
      });
    }
    return;
  }
  if (!slackConfigured) {
    if (!formShowing) slackDropdownEl.innerHTML = slackConnectFormHtml();
    return;
  }
  // A scope/token error: show the reconnect form with the reason, so the fix
  // (paste a freshly-scoped token) is one step away.
  if (slackError && !slackNotifs.length) {
    if (!formShowing) slackDropdownEl.innerHTML = slackConnectFormHtml(slackError) + disconnectItemHtml("slack");
    return;
  }
  if (!slackNotifs.length) {
    slackDropdownEl.innerHTML = `<div class="chip-empty">No notifications</div>${slackConnectionActionsHtml()}${slackDemotedChannelsHtml()}`;
    reanchorSlackLevelMenu();
    return;
  }
  const [latest, ...rest] = slackNotifs;
  const directNote = slackDirectCount > 0 ? ` · ${slackDirectCount} direct` : "";
  const realtimeNote = slackRealtime
    ? `<span class="slack-realtime-badge" title="Real-time via Slack Socket Mode">⚡ live</span>`
    : "";
  const header = `<div class="chip-dropdown-header">
      <span class="chip-dropdown-count">${slackNotifs.length}</span>
      <span class="chip-dropdown-title">Notifications${directNote}</span>
      ${realtimeNote}
    </div>`;
  const cards = slackNotifCardHtml(latest, true) + rest.map((n) => slackNotifCardHtml(n, false)).join("");
  slackDropdownEl.innerHTML = `${header}${cards}${slackConnectionActionsHtml()}${slackDemotedChannelsHtml()}`;
  reanchorSlackLevelMenu();
}

// Keep the connected widget useful even with an empty inbox: opening Slack and
// replacing either credential remain available from one stable menu.
function slackConnectionActionsHtml() {
  if (!slackConfigured || slackError) return "";
  const realtime = slackRealtime
    ? ""
    : `<button type="button" class="slack-connection-action is-realtime" data-slack-action="enable-realtime">⚡ Enable real-time</button>`;
  return `<div class="slack-connection-actions">
      <button type="button" class="slack-connection-action" data-slack-action="open-slack">Open Slack</button>
      <button type="button" class="slack-connection-action" data-slack-action="mute-channels" title="Set the notification level of any channel you've joined">Mute channels…</button>
      <button type="button" class="slack-connection-action" data-slack-action="update-connection">Update connection</button>
      ${realtime}
    </div>${disconnectItemHtml("slack")}`;
}

// --- "Mute channels…" picker ---------------------------------------------------

function slackChannelPickerShellHtml() {
  return `<div class="slack-channel-picker" role="group" aria-label="Channel notification levels">
      <div class="chip-dropdown-header">
        <button type="button" class="slack-channel-picker-back" data-slack-action="picker-back" title="Back to notifications" aria-label="Back to notifications">←</button>
        <span class="chip-dropdown-title">Channel notifications</span>
      </div>
      <input
        class="slack-channel-picker-filter"
        type="text"
        placeholder="Filter channels"
        autocomplete="off"
        spellcheck="false"
        aria-label="Filter channels"
      />
      <div class="slack-channel-picker-status" role="status"></div>
      <div class="slack-channel-picker-list"></div>
    </div>`;
}

function slackChannelPickerQuery() {
  const input = slackDropdownEl.querySelector(".slack-channel-picker-filter");
  return (input?.value || "").trim().replace(/^#/, "").toLowerCase();
}

// Name-prefix matches first, then the rest of the substring matches; both keep
// the server's alphabetical order.
function slackChannelPickerMatches(query) {
  const channels = slackChannelDirectory?.channels || [];
  if (!query) return channels;
  const prefix = [];
  const inner = [];
  for (const channel of channels) {
    const name = (channel.name || channel.id).toLowerCase();
    if (name.startsWith(query)) prefix.push(channel);
    else if (name.includes(query)) inner.push(channel);
  }
  return [...prefix, ...inner];
}

// A row is the level control itself: the shared [data-level-menu] click path
// opens the portal menu on it, exactly as a card's control does. aria-expanded is
// painted false: the menu sets it on its live anchor (and reanchoring moves it),
// so opening a menu never makes the rows differ from what was painted.
function slackChannelPickerRowHtml(channel) {
  const level = channelNotifyLevel(channel.id);
  const key = `pick:${channel.id}`;
  const name = channel.name || channel.id;
  const title = `#${name}${channel.isPrivate ? " (private)" : ""} · ${slackNotifyLevelTitle(level)}`;
  return `<button type="button" class="slack-channel-picker-row is-${slackNotifyLevelState(
    level,
  )}" data-level-menu="${escapeHtml(key)}" data-level-id="${escapeHtml(
    channel.id,
  )}" data-level-name="${escapeHtml(channel.name || "")}" data-level="${escapeHtml(
    level,
  )}" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(
    `${title} — click to change`,
  )}" aria-label="${escapeHtml(title)}"><span class="slack-channel-picker-glyph" aria-hidden="true">${
    channel.isPrivate ? "🔒" : "#"
  }</span><span class="slack-channel-picker-name">${escapeHtml(
    name,
  )}</span><span class="slack-channel-picker-level"><span class="slack-level-glyph" aria-hidden="true">${slackNotifyLevelGlyph(
    level,
  )}</span>${escapeHtml(slackNotifyLevelShortLabel(level))}</span></button>`;
}

// No silent caps: a truncated or partial list says so.
function slackChannelPickerStatusHtml(query, matchCount, shownCount) {
  if (slackChannelDirectoryError && !slackChannelDirectory) {
    return `${escapeHtml(slackChannelDirectoryError)} <button type="button" class="slack-channel-picker-retry" data-slack-action="picker-retry">Retry</button>`;
  }
  if (!slackChannelDirectory) return slackChannelDirectoryLoading ? "Loading channels…" : "";
  if (!slackChannelDirectory.channels.length) return "Slack listed no channels you have joined.";
  const notes = [];
  if (!matchCount) notes.push(`No channel matches “${escapeHtml(query)}”.`);
  else if (shownCount < matchCount) {
    notes.push(`Showing ${shownCount} of ${matchCount} — type to narrow.`);
  }
  if (!slackChannelDirectory.complete) {
    notes.push(`Slack listed only your first ${slackChannelDirectory.channels.length} channels.`);
  }
  return notes.join(" ");
}

function renderSlackChannelPickerList() {
  const statusEl = slackDropdownEl.querySelector(".slack-channel-picker-status");
  const listEl = slackDropdownEl.querySelector(".slack-channel-picker-list");
  if (!statusEl || !listEl) return;
  const query = slackChannelPickerQuery();
  const matches = slackChannelPickerMatches(query);
  const shown = matches.slice(0, SLACK_CHANNEL_PICKER_ROW_CAP);
  const statusHtml = slackChannelPickerStatusHtml(query, matches.length, shown.length);
  if (statusHtml !== slackChannelPickerStatusPainted) {
    slackChannelPickerStatusPainted = statusHtml;
    statusEl.innerHTML = statusHtml;
  }
  const rowsHtml = shown.map(slackChannelPickerRowHtml).join("");
  if (rowsHtml === slackChannelPickerRowsHtml) return;
  slackChannelPickerRowsHtml = rowsHtml;
  // A re-render never moves focus: put it back on the same channel's row.
  const focusedKey = listEl.contains(document.activeElement)
    ? document.activeElement.dataset.levelMenu
    : null;
  const scrollTop = listEl.scrollTop;
  listEl.innerHTML = rowsHtml;
  listEl.scrollTop = scrollTop;
  if (focusedKey) {
    listEl
      .querySelector(`[data-level-menu="${CSS.escape(focusedKey)}"]`)
      ?.focus({ preventScroll: true });
  }
  // An open row menu must follow its row to the rebuilt DOM (or close if the
  // filter dropped it); a menu left on a detached anchor loses focus on Escape.
  reanchorSlackLevelMenu();
}

function renderSlackChannelPicker() {
  if (!slackDropdownEl.querySelector(".slack-channel-picker")) {
    slackDropdownEl.innerHTML = slackChannelPickerShellHtml();
    slackChannelPickerStatusPainted = null;
    slackChannelPickerRowsHtml = null;
  }
  renderSlackChannelPickerList();
  reanchorSlackLevelMenu();
}

function normalizeSlackChannelDirectory(data) {
  const channels = [];
  for (const channel of Array.isArray(data?.channels) ? data.channels : []) {
    if (typeof channel?.id !== "string" || !channel.id) continue;
    channels.push({
      id: channel.id,
      name: typeof channel.name === "string" ? channel.name : "",
      isPrivate: channel.isPrivate === true,
    });
  }
  return { channels, complete: data?.complete !== false };
}

// Shows the last list at once and refreshes it behind the scenes (the server
// answers from a one-minute cache, so reopening the picker is cheap).
async function loadSlackChannelDirectory() {
  if (slackChannelDirectoryLoading) return;
  const generation = ++slackChannelDirectoryGeneration;
  slackChannelDirectoryLoading = true;
  slackChannelDirectoryError = null;
  if (slackDropdownOpen && slackChannelPickerOpen) renderSlackChannelPickerList();
  let error = null;
  try {
    const { response, data } = await fetchSlackWidgetJson(
      "/api/slack/notifications/channel-directory",
      { timeoutMs: SLACK_CHANNEL_DIRECTORY_TIMEOUT_MS },
    );
    if (generation !== slackChannelDirectoryGeneration) return;
    if (response.ok) slackChannelDirectory = normalizeSlackChannelDirectory(data);
    else {
      error = typeof data?.error === "string" && data.error
        ? data.error
        : "Slack channels could not be loaded.";
    }
  } catch {
    if (generation !== slackChannelDirectoryGeneration) return;
    error = "Slack channels could not be loaded.";
  }
  slackChannelDirectoryError = error;
  slackChannelDirectoryLoading = false;
  if (slackDropdownOpen && slackChannelPickerOpen) renderSlackChannelPickerList();
}

function resetSlackChannelDirectory() {
  slackChannelDirectoryGeneration += 1;
  slackChannelDirectory = null;
  slackChannelDirectoryError = null;
  slackChannelDirectoryLoading = false;
  slackChannelPickerStatusPainted = null;
  slackChannelPickerRowsHtml = null;
}

function openSlackChannelPicker() {
  slackConnectFormMode = null;
  slackChannelPickerOpen = true;
  renderSlackDropdown();
  slackDropdownEl.querySelector(".slack-channel-picker-filter")?.focus();
  void loadSlackChannelDirectory();
}

function closeSlackChannelPicker() {
  if (!slackChannelPickerOpen) return;
  closeSlackLevelMenu({ restoreFocus: false });
  slackChannelPickerOpen = false;
  renderSlackDropdown();
  slackDropdownEl.querySelector('[data-slack-action="mute-channels"]')?.focus();
}

// A level picked from a row's menu: the pick re-renders the rows synchronously
// (setChannelLevel notifies before its first await), and the menu closed without
// restoring focus, so land focus back on that channel's row.
function focusSlackChannelPickerRow(key) {
  const row = slackDropdownEl.querySelector(
    `.slack-channel-picker-list [data-level-menu="${CSS.escape(key)}"]`,
  );
  (row || slackDropdownEl.querySelector(".slack-channel-picker-filter"))?.focus({
    preventScroll: true,
  });
}

// Arrow keys walk filter → rows; Enter in the filter opens the first match's
// menu (choosing a level stays the menu's job, so Muted still needs a pointer).
function handleSlackChannelPickerKeydown(event) {
  // Enter/arrows mid-composition belong to the IME (commit, candidate list).
  if (event.isComposing || event.keyCode === 229) return;
  const input = slackDropdownEl.querySelector(".slack-channel-picker-filter");
  const rows = [...slackDropdownEl.querySelectorAll(".slack-channel-picker-row")];
  const index = rows.indexOf(event.target);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    (index < 0 ? rows[0] : rows[Math.min(index + 1, rows.length - 1)])?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    if (index > 0) rows[index - 1].focus();
    else input?.focus();
  } else if (event.key === "Enter" && event.target === input) {
    event.preventDefault();
    rows[0]?.click();
  }
}

// Escape inside the picker: clear a non-empty filter first, then close.
function handleSlackDropdownEscape() {
  const input = slackChannelPickerOpen
    ? slackDropdownEl.querySelector(".slack-channel-picker-filter")
    : null;
  if (input?.value) {
    input.value = "";
    renderSlackChannelPickerList();
    input.focus();
    return;
  }
  closeSlackDropdown();
}

function slackDropdownHasContent() {
  // Connected/empty still has Open Slack and Update connection actions.
  return true;
}

function openSlackDropdown() {
  if (slackDropdownOpen || !slackDropdownHasContent()) return;
  slackDropdownOpen = true;
  slackWidgetEl.classList.add("open");
  document.body.classList.add("slack-popover-open");
  slackToggleEl.setAttribute("aria-expanded", "true");
  document.querySelector("#slackUpdatesToggle").setAttribute("aria-expanded", "true");
  slackDropdownEl.hidden = false;
  renderSlackDropdown();
  const input = slackDropdownEl.querySelector(".chip-connect-input");
  if (input) input.focus();
}

function closeSlackDropdown() {
  if (!slackDropdownOpen) return;
  // The level menu is a portal on <body>, so it outlives this dropdown's own
  // hidden flag unless it is torn down explicitly.
  closeSlackLevelMenu({ restoreFocus: false });
  slackDropdownOpen = false;
  slackConnectFormMode = null; // return to notifications/actions next time
  slackChannelPickerOpen = false;
  resetDisconnectItem("slack");
  slackWidgetEl.classList.remove("open");
  document.body.classList.remove("slack-popover-open");
  slackToggleEl.setAttribute("aria-expanded", "false");
  document.querySelector("#slackUpdatesToggle").setAttribute("aria-expanded", "false");
  slackDropdownEl.hidden = true;
}

function toggleSlackDropdown() {
  if (slackDropdownOpen) closeSlackDropdown();
  else openSlackDropdown();
}

function slackNotificationRef(notif) {
  const explicitConversationId =
    typeof notif?.ref?.conversationId === "string"
      ? notif.ref.conversationId.trim()
      : "";
  if (explicitConversationId) {
    return {
      conversationId: explicitConversationId,
      threadTs:
        typeof notif.ref.threadTs === "string" && notif.ref.threadTs.trim()
          ? notif.ref.threadTs.trim()
          : null,
      ts:
        typeof notif.ref.ts === "string" && notif.ref.ts.trim()
          ? notif.ref.ts.trim()
          : null,
    };
  }

  // Compatibility with a notification cached by an older server. New payloads
  // carry `ref` because latestTs is not always the message represented by the
  // card (mention previews and first-unread thread links can differ from it).
  const id = typeof notif?.id === "string" ? notif.id.trim() : "";
  if (!id) return null;
  const separator = notif.type === "thread" ? id.indexOf(":") : -1;
  return {
    conversationId: separator > 0 ? id.slice(0, separator) : id,
    threadTs: separator > 0 ? id.slice(separator + 1) : null,
    ts:
      typeof notif.latestTs === "string" && notif.latestTs.trim()
        ? notif.latestTs.trim()
        : null,
  };
}

function slackNotificationCoverTs(notif) {
  const latest = typeof notif?.latestTs === "string" ? notif.latestTs.trim() : "";
  if (latest && compareSlackTimestamps(latest, latest) !== null) return latest;
  const ts = slackNotificationRef(notif)?.ts;
  return ts && compareSlackTimestamps(ts, ts) !== null ? ts : null;
}

function retireSlackNotification(notif) {
  const id = typeof notif?.id === "string" ? notif.id.trim() : "";
  if (!id) return false;
  const throughTs = slackNotificationCoverTs(notif);
  if (throughTs) {
    window.dispatchEvent(
      new CustomEvent("slack:message-read", {
        detail: { notificationId: id, throughTs },
      }),
    );
    return true;
  }
  void dismissSlackNotif(id);
  return true;
}

function openSlackNotif(notif) {
  const ref = slackNotificationRef(notif);
  const routeEvent = new CustomEvent("slack:notification-open", {
    cancelable: true,
    detail: {
      ref,
      notificationId: typeof notif?.id === "string" ? notif.id.trim() : null,
      coverThroughTs: slackNotificationCoverTs(notif),
    },
  });
  const handled = ref && !window.dispatchEvent(routeEvent);
  if (!handled) {
    // Messages declined it: the desktop app first (the server builds the deep
    // link), the card's web URL only if the app could not take it.
    const target = ref
      ? { conversationId: ref.conversationId, ts: ref.ts, threadTs: ref.threadTs }
      : {};
    void openInSlackApp(target, notif?.url || slackWorkspaceUrl);
  }
  closeSlackDropdown();
}

function slackNotifActivityTs(notif) {
  const exact = Number.parseFloat(notif?.latestTs || "");
  if (Number.isFinite(exact)) return exact;
  const created = Date.parse(notif?.createdAt || "");
  return Number.isFinite(created) ? created / 1000 : null;
}

// The list arrives newest-first (card 0 is the "Latest" one), so scanning it in
// reverse already starts at the oldest card; the activity timestamps then refine
// that order. A card minted by an older server can carry neither latestTs nor
// createdAt, and position is the only thing left to rank it by.
function oldestSlackNotif() {
  let oldest = null;
  let oldestTs = null;
  for (let index = slackNotifs.length - 1; index >= 0; index -= 1) {
    const notif = slackNotifs[index];
    const ts = slackNotifActivityTs(notif);
    if (!oldest || (ts != null && (oldestTs == null || ts < oldestTs))) {
      oldest = notif;
      oldestTs = ts;
    }
  }
  return oldest;
}

// The keyboard route behind `u`: open the OLDEST unread notification in the
// Messages page. Retire that card immediately so a deleted/unroutable target
// cannot pin the walk — Messages still tries to land on the destination, and
// a strictly newer latestTs can resurface the card. `beforeOpen` runs only
// once there is something to visit, so a miss never costs the caller the
// surface it was on (the same contract as the ,y hot-lane walk).
export function openOldestSlackNotification({ beforeOpen = null } = {}) {
  const notif = oldestSlackNotif();
  if (!notif) return false;
  if (beforeOpen) beforeOpen();
  retireSlackNotification(notif);
  openSlackNotif(notif);
  return true;
}

function rememberSlackProjectedRead(id, throughTs) {
  if (
    typeof id !== "string" ||
    !id ||
    typeof throughTs !== "string" ||
    compareSlackTimestamps(throughTs, throughTs) === null
  ) {
    return false;
  }
  const current = slackProjectedReadThrough.get(id);
  if (current && compareSlackTimestamps(current, throughTs) >= 0) return false;
  slackProjectedReadThrough.delete(id);
  slackProjectedReadThrough.set(id, throughTs);
  while (slackProjectedReadThrough.size > SLACK_PROJECTED_READ_CAP) {
    slackProjectedReadThrough.delete(slackProjectedReadThrough.keys().next().value);
  }
  return true;
}

function slackNotifSurvivesProjectedRead(notif) {
  const throughTs = slackProjectedReadThrough.get(notif?.id);
  if (!throughTs) return true;
  const exactComparison =
    typeof notif.latestTs === "string"
      ? compareSlackTimestamps(notif.latestTs, throughTs)
      : null;
  const activity = exactComparison === null ? slackNotifActivityTs(notif) : null;
  const through = exactComparison === null ? Number.parseFloat(throughTs) : null;
  const newer =
    exactComparison > 0 ||
    (Number.isFinite(through) && activity != null && activity > through);
  if (newer) slackProjectedReadThrough.delete(notif.id);
  return newer;
}

function removeSlackNotifLocally(id, throughTs = null) {
  const removed = slackNotifs.find((notif) => notif.id === id);
  if (!removed) return false;
  const exactComparison =
    typeof removed.latestTs === "string" && typeof throughTs === "string"
      ? compareSlackTimestamps(removed.latestTs, throughTs)
      : null;
  const through = exactComparison === null ? Number.parseFloat(throughTs) : null;
  const activity = exactComparison === null ? slackNotifActivityTs(removed) : null;
  // A newer card may have arrived after Messages calculated its visible
  // watermark. Keep that new activity instead of optimistically hiding it.
  if (
    exactComparison > 0 ||
    (Number.isFinite(through) && activity != null && activity > through)
  ) {
    return false;
  }
  slackNotifs = slackNotifs.filter((notif) => notif.id !== id);
  if (removed.direct) slackDirectCount = Math.max(0, slackDirectCount - 1);
  renderSlackWidget();
  return true;
}

async function dismissSlackNotif(id) {
  removeSlackNotifLocally(id);
  try {
    await fetch("/api/slack/notifications/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
  } catch {
    /* dismissal is best-effort; it will reconcile on the next poll */
  }
}

async function clearSlackNotifs() {
  const ids = slackNotifs.map((notif) => notif.id);
  if (!ids.length) return;
  slackNotifs = [];
  slackDirectCount = 0;
  renderSlackWidget();
  try {
    await fetch("/api/slack/notifications/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
  } catch {
    /* best-effort */
  }
}

// Project a just-changed level into this widget's card list so a muted card
// disappears immediately instead of lingering until the reconciliation poll. The
// roster chips read the shared map directly (channelLevelEntries), so only the
// cards need touching here. A demotion can only ever REMOVE cards.
function projectSlackLevelIntoCards(id, level) {
  for (const notif of slackNotifs) {
    if (notif.id === id) notif.level = level;
  }
  if (level === "muted") {
    slackNotifs = slackNotifs.filter((notif) => notif.id !== id);
    slackDirectCount = slackNotifs.filter((notif) => notif.direct).length;
  }
  renderSlackWidget();
}

function slackLevelNeedsDiscovery(previousLevel, nextLevel) {
  const previousRank = SLACK_LEVEL_DISCOVERY_RANK.get(previousLevel) ??
    SLACK_LEVEL_DISCOVERY_RANK.get(SLACK_NOTIFY_DEFAULT_LEVEL);
  const nextRank = SLACK_LEVEL_DISCOVERY_RANK.get(nextLevel) ??
    SLACK_LEVEL_DISCOVERY_RANK.get(SLACK_NOTIFY_DEFAULT_LEVEL);
  return nextRank < previousRank;
}

// The one shared writer both surfaces call. setChannelLevel patches the shared
// map + notifies subscribers optimistically ("local" → this widget projects the
// card drop), persists, then notifies "committed" → the subscriber below fires
// the reconciliation refresh. So the write path lives entirely in the callback.
async function setSlackChannelLevel(id, name, level) {
  closeSlackLevelMenu({ restoreFocus: false });
  await setChannelLevel({ id, name, level });
}

async function runSlackNotificationRefresh({ cached = false } = {}) {
  const dndRevision = slackDndRevision;
  const requestGeneration = ++slackNotificationRequestGeneration;
  try {
    if (cached && slackNotificationRefreshPromise) {
      slackNotificationReplayCachedAfterOrdinary = true;
    }
    const { response, data } = await fetchSlackWidgetJson(
      cached
        ? "/api/slack/notifications?cached=1"
        : "/api/slack/notifications",
    );
    if (cached && response.status === 409) {
      if (slackNotificationCacheRecoveryPending) {
        scheduleSlackNotificationCacheRecovery();
        return;
      }
      if (
        !slackNotificationRefreshPromise &&
        Date.now() - slackNotificationFallbackAt >= SLACK_WIDGET_FALLBACK_FLOOR_MS
      ) {
        slackNotificationFallbackAt = Date.now();
        queueMicrotask(() => refreshSlackNotifications());
      }
      return;
    }
    if (!response.ok) return;
    if (requestGeneration < slackNotificationAppliedGeneration) return;
    slackNotificationAppliedGeneration = requestGeneration;
    clearSlackNotificationCacheRecovery();
    const notifications = (Array.isArray(data.notifications) ? data.notifications : [])
      .filter(slackNotifSurvivesProjectedRead);
    // The server keeps the last valid observations during a recoverable Slack
    // failure. Retain locally too when talking to an older/restarting server so
    // a transient errored empty payload cannot flash the widget empty.
    if (!data.error || notifications.length || !slackNotifs.length) {
      slackNotifs = notifications;
    }
    slackDirectCount = slackNotifs.filter((notif) => notif.direct).length;
    slackConfigured = data.configured !== false;
    if (
      !slackDndPending &&
      dndRevision === slackDndRevision &&
      typeof data.dnd === "boolean"
    ) {
      setNotificationSourceDnd(
        "slack",
        data.dnd,
        data.dndEpoch,
        data.dndRevision,
        data.dndSuppressedThrough,
      );
      slackDnd = notificationSourceDndState("slack").enabled;
    }
    slackRealtime = data.realtime === true;
    slackError = typeof data.error === "string" ? data.error : null;
    if (typeof data.workspaceUrl === "string" && data.workspaceUrl) {
      slackWorkspaceUrl = data.workspaceUrl;
    }
    // This poll is the only authoritative, periodically-refreshed copy of the
    // level roster in the app. Adopt it into the shared map so BOTH surfaces
    // follow a change made in ANOTHER TAB (or by anything else) instead of being
    // frozen at page-load state. adoptChannelLevelRoster fires subscribers only
    // when the map actually changed; the "roster" branch below skips its own
    // render since this refresh renders right after.
    adoptChannelLevelRoster(data.channels);
    renderSlackWidget();
    if (slackConfigured) void loadSlackDirectory();
  } catch {
    if (!cached) scheduleSlackNotificationCacheRecovery({ resetAttempts: true });
    /* best-effort; keep the last good values */
  }
}

export function refreshSlackNotifications({ cached = false } = {}) {
  if (!slackWidgetPlan?.cards || !integrationChipOn("slack")) return Promise.resolve();
  if (cached) {
    // A push that overtakes an ordinary request paints from the target-updated
    // cache now. A stale ordinary read already in flight is fenced by request
    // generation, so it cannot roll the widget backward and does not need a
    // second broad follow-up sweep.
    if (slackNotificationSnapshotPromise) {
      slackNotificationSnapshotQueued = true;
      return slackNotificationSnapshotPromise;
    }
    const pending = runSlackNotificationRefresh({ cached: true });
    slackNotificationSnapshotPromise = pending;
    void pending.finally(() => {
      if (slackNotificationSnapshotPromise !== pending) return;
      slackNotificationSnapshotPromise = null;
      if (slackNotificationCacheRecoveryPending) {
        scheduleSlackNotificationCacheRecovery();
      }
      if (!slackNotificationSnapshotQueued) return;
      slackNotificationSnapshotQueued = false;
      queueMicrotask(() => refreshSlackNotifications({ cached: true }));
    });
    return pending;
  }
  if (slackNotificationRefreshPromise) {
    slackNotificationRefreshQueued = true;
    return slackNotificationRefreshPromise;
  }
  const pending = runSlackNotificationRefresh();
  slackNotificationRefreshPromise = pending;
  void pending.finally(() => {
    if (slackNotificationRefreshPromise !== pending) return;
    slackNotificationRefreshPromise = null;
    if (slackNotificationReplayCachedAfterOrdinary) {
      slackNotificationReplayCachedAfterOrdinary = false;
      queueMicrotask(() => refreshSlackNotifications({ cached: true }));
    }
    if (slackNotificationCacheRecoveryPending) {
      scheduleSlackNotificationCacheRecovery();
    }
    if (!slackNotificationRefreshQueued) return;
    slackNotificationRefreshQueued = false;
    queueMicrotask(refreshSlackNotifications);
  });
  return pending;
}

const toggleSlackDnd = createDndToggle({
  source: "slack",
  isPending: () => slackDndPending,
  setPending: (v) => {
    slackDndPending = v;
  },
  getUi: () => slackDnd,
  setUi: (v) => {
    slackDnd = v;
  },
  bumpRevision: () => {
    slackDndRevision += 1;
  },
  render: renderSlackWidget,
  takeRefreshAfterPending: () => {
    const fresh = slackDndRefreshAfterPending;
    slackDndRefreshAfterPending = false;
    return fresh;
  },
  onSettle: (fresh) => {
    if (fresh) void refreshSlackNotifications();
  },
});

async function submitSlackConnect(form) {
  const input = form.querySelector(".chip-connect-input");
  const appInput = form.querySelector(".slack-app-token-input");
  const submit = form.querySelector(".chip-connect-submit");
  const errorEl = slackDropdownEl.querySelector(".chip-connect-error");
  const key = (input?.value || "").trim();
  const appToken = (appInput?.value || "").trim();
  // The user token is required to first connect, but an already-connected widget
  // adding real-time can submit just the app-level token.
  if (!key && !(appToken && slackConfigured)) {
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
    const response = await fetch("/api/slack/notifications/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(appToken ? { key, appToken } : { key }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      fail(data.error || "That token didn't work. Check it and try again.");
      return;
    }
    slackConfigured = true;
    slackConnectFormMode = null;
    closeSlackDropdown();
    if (key) window.dispatchEvent(new CustomEvent("slack:identity-changed"));
    // A Connect turns Slack on server-side: adopt the live gate so this tab
    // does not stay stale (and starts the poller if it was not running).
    await refreshIntegrations();
    await refreshSlackNotifications();
  } catch {
    fail("Couldn't reach the server. Try again.");
  }
}

// Real-time push: the server opens a Slack Socket Mode connection and, when a
// relevant message lands, pushes a "slack-changed" so we re-fetch at once
// instead of waiting for the poll below. The poll stays as a reconciliation
// fallback (and the only path when no app-level token is configured). The push
// rides the events socket's `slack` topic when the host's events.subscribe
// takes it (/api/config `eventsSocket`, 5.19): no EventSource, so tabs hold no
// HTTP/1.1 slot for it. A server that does not offer the topic (an older one
// behind a newer page, or a restart without the plugin) gets the SSE stream
// until a later `ready` offers it again.
function connectSlackEvents() {
  if (slackEventsTopic || slackEventSource) return;
  const topic = { up: false, offered: null };
  const subscribed = slackWidgetPlan?.events?.subscribe({
    onFrame(frame) {
      if (frame.full === true) slackEventsReconnected();
      else slackEventsChanged(frame.payload);
    },
    onLink(up) {
      topic.up = up;
    },
    onOffer(offered) {
      topic.offered = offered;
      if (offered) closeSlackEventStream();
      else openSlackEventStream();
    },
  });
  if (subscribed === true) slackEventsTopic = topic;
  else openSlackEventStream();
}

function slackPushResync(detail, { cached = false } = {}) {
  refreshSlackNotifications({ cached });
  // The Messages surface owns its own reads, but it can cheaply refresh the
  // timestamp/thread indexes after the same Socket Mode signal — and, when the
  // push tells us which conversation(s) changed, live-refresh an already-open
  // timeline for exactly those conversations.
  window.dispatchEvent(new CustomEvent("slack:activity-changed", { detail }));
}

// One slack-changed (the stream's event data, the topic's payload). The payload
// names the changed conversation(s) so an open timeline can refresh itself
// without a full re-read of every open view. A missing/malformed list just
// means "no targeting hint" — indexes still refresh.
function slackEventsChanged(data) {
  const conversations = Array.isArray(data?.conversations) ? data.conversations : null;
  slackPushResync({ conversations, full: false }, { cached: true });
}

// The push reconnected (the stream's every (re)open, the topic's full marker
// on each subscribe: a reconnect, or a resync after a gap) — most often because
// the laptop's network went away in a battery dark-wake window and later came
// back. A reconnect is exactly the recovery moment, and it means we were
// OFFLINE and missed any slack-changed pushes while down. Re-sync on every
// (re)open instead of waiting for the next relevant Socket Mode frame or a
// manual tab focus — otherwise a message that arrived during the outage stays
// invisible until the user clicks back in (the whole point of real-time push,
// defeated). This rides the push (a network event), so it fires even while the
// tab is unfocused, unlike the throttled 60s poll. The first sync is already
// covered by startSlackNotifPolling's initial read (stream only: Messages' own
// reads), so skip it to avoid a boot refetch.
function slackEventsReconnected() {
  if (!slackEventsEstablished) {
    slackEventsEstablished = true;
    return;
  }
  // A reconnect means we were offline and can't know which conversations
  // changed while down, so ask the Messages surface to refresh every open
  // live-edge timeline, not just a hinted subset.
  slackPushResync({ conversations: null, full: true }, { cached: true });
}

function openSlackEventStream() {
  if (!window.EventSource || slackEventSource) return;
  const source = new EventSource("/api/slack/notifications/stream");
  slackEventSource = source;
  source.addEventListener("slack-changed", (event) => {
    let data = null;
    try {
      data = JSON.parse(event.data);
    } catch {
      /* malformed frame; fall back to an untargeted resync */
    }
    slackEventsChanged(data);
  });
  // EventSource auto-reconnects after a dropped stream; every open is a sync.
  source.addEventListener("open", slackEventsReconnected);
}

function closeSlackEventStream() {
  slackEventSource?.close();
  slackEventSource = null;
}

// The slack plugin's client arms it once (3.21) with {cards, stream} from its
// features: cards, the notifications feature (the chip, its poll); stream, the
// push stream (notifications, or Messages' live hints: messages + realtime);
// events, its host's events API (5.19: the push's `slack` topic). A
// refreshed config re-runs it bare. Enabled, the chip shows at once (no flash
// before the first poll), the poll and the push stream start; disabled, none
// of them, until a refreshed config turns Slack on.
export function startSlackNotifPolling(plan) {
  if (plan) {
    slackWidgetPlan = Object.freeze({
      cards: plan.cards === true, stream: plan.stream === true, events: plan.events ?? null,
    });
  }
  if (!slackWidgetPlan) return;
  // Off: re-render, which hides the chip (undoing any stray earlier render).
  if (!integrationChipOn("slack")) {
    renderSlackWidget();
    return;
  }
  if (slackWidgetPlan.stream) connectSlackEvents();
  if (!slackWidgetPlan.cards || slackNotifPollingStarted) return;
  slackNotifPollingStarted = true;
  slackWidgetEl.hidden = false;
  refreshSlackNotifications();
  // The cached poll rests while the tab is hidden; its runOnReturn call is the
  // cached refresh a return to visible made (this widget's own visibilitychange
  // listener until 5.27). The host's entry (client/index.js) still adds its
  // uncached refresh on a return (app.js), and a focus its cached one.
  everyWhileVisible(() => refreshSlackNotifications({ cached: true }), 60000);
  window.addEventListener("focus", () => {
    void refreshSlackNotifications({ cached: true });
  });
}

window.addEventListener(INTEGRATIONS_CHANGED_EVENT, () => {
  if (!slackWidgetPlan) return; // never armed: the slack plugin's client did not run
  renderSlackWidget();
  startSlackNotifPolling();
});

// The per-channel level map is shared with the Messages page (../slack-channel-
// levels.js) — no event bus. React to every change, whoever made it:
//  - "local":     an optimistic write on EITHER surface. Project the card drop so
//                 a muted card disappears without waiting for the poll.
//  - "committed": that write persisted. Reconcile the card list — a lowered level
//                 can surface previously-silenced cards (needs a fresh read); a
//                 raised one only removes, so a cached read suffices.
//  - "roster":    this widget's own poll adopted the roster; it renders right
//                 after, so skip a duplicate render here.
//  - "load"/"reset": the Messages page loaded or cleared the map — repaint chips.
subscribeChannelLevels((detail) => {
  const { id, level, previousLevel, source } = detail;
  if (source === "committed") {
    void refreshSlackNotifications({
      cached: !slackLevelNeedsDiscovery(previousLevel, level),
    });
    return;
  }
  if (source === "roster") return;
  if (id) projectSlackLevelIntoCards(id, level);
  else renderSlackWidget();
});

// Read-only debug/test surface: force a reconciliation poll (used by the probes
// where a level change made through the server needs to be pulled back in).
window.__slackWidget = { refresh: refreshSlackNotifications };

window.addEventListener("slack:message-read", (event) => {
  const id = typeof event.detail?.notificationId === "string"
    ? event.detail.notificationId
    : "";
  if (!id) return;
  rememberSlackProjectedRead(id, event.detail?.throughTs);
  removeSlackNotifLocally(id, event.detail?.throughTs);
});

slackToggleEl.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleSlackDropdown();
});

slackClearEl.addEventListener("click", (event) => {
  event.stopPropagation();
  clearSlackNotifs();
});

slackDndEl.addEventListener("click", (event) => {
  event.stopPropagation();
  void toggleSlackDnd();
});

slackDndEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
});

window.addEventListener(NOTIFICATION_DND_CHANGED_EVENT, (event) => {
  if (event.detail?.source !== "slack") return;
  if (event.detail.epoch && event.detail.revision == null) return;
  slackDnd = event.detail.enabled === true;
  renderSlackWidget();
});

window.addEventListener(NOTIFICATION_DND_EPOCH_EVENT, () => {
  if (slackDndPending) {
    slackDndRefreshAfterPending = true;
    return;
  }
  void refreshSlackNotifications();
});

slackDropdownEl.addEventListener("submit", (event) => {
  const form = event.target.closest(".chip-connect-form");
  if (!form) return;
  event.preventDefault();
  submitSlackConnect(form);
});

slackDropdownEl.addEventListener("click", (event) => {
  const connectionAction = event.target.closest("[data-slack-action]");
  if (connectionAction?.dataset.slackAction === "open-slack") {
    event.stopPropagation();
    closeSlackDropdown();
    void openInSlackApp({}, slackWorkspaceUrl);
    return;
  }
  if (connectionAction?.dataset.slackAction === "update-connection") {
    event.stopPropagation();
    slackConnectFormMode = "reconnect";
    renderSlackDropdown();
    slackDropdownEl.querySelector(".chip-connect-input")?.focus();
    return;
  }
  if (connectionAction?.dataset.slackAction === "enable-realtime") {
    event.stopPropagation();
    slackConnectFormMode = "realtime";
    renderSlackDropdown();
    slackDropdownEl.querySelector(".slack-app-token-input")?.focus();
    return;
  }
  // These re-render under the click, so stop it before the document closer sees
  // a detached target and shuts the dropdown.
  if (connectionAction?.dataset.slackAction === "mute-channels") {
    event.stopPropagation();
    openSlackChannelPicker();
    return;
  }
  if (connectionAction?.dataset.slackAction === "picker-back") {
    event.stopPropagation();
    closeSlackChannelPicker();
    return;
  }
  if (connectionAction?.dataset.slackAction === "picker-retry") {
    event.stopPropagation();
    // The reload repaints the status and removes this button: keep focus in the
    // picker, or the next keys would fall through to the page underneath.
    slackDropdownEl.querySelector(".slack-channel-picker-filter")?.focus();
    void loadSlackChannelDirectory();
    return;
  }
  const levelOption = event.target.closest("[data-level-set]");
  if (levelOption) {
    event.stopPropagation();
    setSlackChannelLevel(
      levelOption.dataset.levelId,
      levelOption.dataset.levelName || "",
      levelOption.dataset.levelSet,
    );
    return;
  }
  const levelButton = event.target.closest("[data-level-menu]");
  if (levelButton) {
    event.stopPropagation();
    const key = levelButton.dataset.levelMenu;
    const id = levelButton.dataset.levelId;
    const name = levelButton.dataset.levelName || "";
    if (slackLevelMenuKey() === key) closeSlackLevelMenu();
    else {
      openSlackLevelMenu(levelButton, {
        key,
        id,
        name,
        level: levelButton.dataset.level,
        onPick: (level) => {
          void setSlackChannelLevel(id, name, level);
          if (key.startsWith("pick:")) focusSlackChannelPickerRow(key);
        },
        // Every poll rebuilds this dropdown's innerHTML, so the anchor has to be
        // looked up again by its key.
        reanchor: (openSession) =>
          slackDropdownEl.querySelector(
            `[data-level-menu="${CSS.escape(openSession.key)}"]`,
          ),
      });
    }
    return;
  }
  const closeButton = event.target.closest("[data-close]");
  if (closeButton) {
    event.stopPropagation();
    dismissSlackNotif(closeButton.dataset.close);
    return;
  }
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  const notif = slackNotifs.find((n) => n.id === item.dataset.id);
  openSlackNotif(notif);
});

slackDropdownEl.addEventListener("input", (event) => {
  if (!event.target.matches?.(".slack-channel-picker-filter")) return;
  renderSlackChannelPickerList();
  const listEl = slackDropdownEl.querySelector(".slack-channel-picker-list");
  if (listEl) listEl.scrollTop = 0;
});

// Typing a filter or walking the rows must never reach a page's bare-key
// shortcuts underneath (Messages, WAKE and Reviews route letters before the
// global typing guard). Escape still bubbles to the dropdown closer.
slackDropdownEl.addEventListener("keydown", (event) => {
  if (!event.target.closest?.(".slack-channel-picker") || event.key === "Escape") return;
  handleSlackChannelPickerKeydown(event);
  event.stopPropagation();
});

slackDropdownEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.target.closest("button")) return; // buttons (✕, @) handle their own keys
  const item = event.target.closest(".chip-notif");
  if (!item) return;
  event.preventDefault();
  const notif = slackNotifs.find((n) => n.id === item.dataset.id);
  openSlackNotif(notif);
});

wireDisconnectItem(slackDropdownEl, { id: "slack", onDisconnected: () => closeSlackDropdown() });
// A Slack Disconnect from any host (this chip, the Settings page, 2.10).
window.addEventListener("integration:disconnected", (event) => {
  if (event.detail?.id !== "slack") return;
  slackConfigured = false;
  slackNotifs = [];
  slackDirectCount = 0;
  slackError = null;
  slackRealtime = false;
  renderSlackWidget();
  // The directory, Messages and Ask Slack drop the old identity's runtime.
  window.dispatchEvent(new CustomEvent("slack:identity-changed"));
  void refreshSlackNotifications();
});

registerDropdownCloser({
  isOpen: () => slackDropdownOpen,
  // A click in the picker's portal menu (on <body>) keeps the dropdown open, so
  // several channels can be set in a row; a picked option is already detached
  // from the menu by the time this runs, hence both selectors. A pick from a card
  // still closes it, as before.
  contains: (target) =>
    slackWidgetEl.contains(target) ||
    (slackChannelPickerOpen &&
      Boolean(target?.closest?.(".slack-level-menu, .slack-level-option"))),
  close: closeSlackDropdown,
  onEscape: handleSlackDropdownEscape,
});

window.addEventListener("slack:identity-changed", () => {
  // The shared directory module owns the directory reset (via its own
  // "slack:identity-changed" self-wire) and Messages' clearSlackIdentityRuntime;
  // the widget drops its per-notification read projection and the picker's
  // channel list here.
  slackProjectedReadThrough.clear();
  resetSlackChannelDirectory();
  if (slackDropdownOpen && slackChannelPickerOpen) {
    renderSlackChannelPicker();
    void loadSlackChannelDirectory();
  }
});

// Repaint the widget whenever the shared directory adopts new profiles/emoji —
// from the widget's own poll, from Messages, or after an identity reset clears
// it. Mirrors the old loader's inline render callbacks.
subscribeSlackDirectory(() => {
  if (slackDropdownOpen) renderSlackDropdown();
  renderSlackLatest();
});
