// slack-channel-levels.js — ONE identity-scoped projection of the server's
// per-channel notification levels, SHARED by the top-bar widget and the Messages
// page. The level is SERVER state (policy has to be enforceable with every tab
// closed), so this holds only a projection plus the controls that POST changes;
// what each level means lives server-side in slack-notify-levels.js.
//
// Both surfaces import THIS module — there is no same-tab event bus. A change on
// either side mutates the one Map here and notifies subscribers, so the widget's
// roster chips and the Messages nav never disagree while a poll is pending.
// Cross-tab convergence keeps today's path: the widget poll's `data.channels`
// feed adoptChannelLevelRoster().

import { SLACK_NOTIFY_DEFAULT_LEVEL } from "./slack-notify-levels.js";
import { announce, api, publicErrorMessage } from "./slack-messages-runtime.js";
import { conversationForId } from "./slack-messages-refs.js";
import { slackMessagesState } from "./slack-messages-state.js";

// The one projection of the server's per-channel levels. conversationId ->
// { name, level }; a channel at the every-message default is ABSENT.
const levels = new Map();

// Conversations with a level write in flight. The widget's roster poll must not
// clobber an optimistic local change that has not been acknowledged yet.
const pendingChannelLevelWrites = new Set();

// Surfaces re-render from these on any change — the replacement for the retired
// cross-surface event bus. listener({ id, name, level, previousLevel, source })
// where source is "local" (optimistic write, either surface), "committed" (that
// write persisted — the trigger for a discovery refresh), "roster" (widget poll),
// "load" (Messages GET) or "reset" (identity change).
const levelSubscribers = new Set();

// Expose the Map on slackMessagesState so the in-Messages readers and the browser
// probe (window.__slackMessages.state.channelLevels.get(...)) keep working while
// this module owns the storage. Getter-only: every write goes through the
// functions below.
Object.defineProperty(slackMessagesState, "channelLevels", {
  configurable: true,
  get: () => levels,
});

function notifyChannelLevels(detail) {
  for (const listener of [...levelSubscribers]) {
    try {
      listener(detail);
    } catch {
      // One surface's subscriber must not break the other's.
    }
  }
}

export function subscribeChannelLevels(listener) {
  levelSubscribers.add(listener);
  return () => levelSubscribers.delete(listener);
}

export function channelNotifyLevel(conversationId) {
  return levels.get(conversationId)?.level || SLACK_NOTIFY_DEFAULT_LEVEL;
}

/** Levels apply to channels only — DMs and group DMs always notify, as in Slack. */
export function conversationTakesNotifyLevel(conversationId) {
  const conversation = conversationForId(conversationId);
  return Boolean(conversation) && !conversation.isIm && !conversation.isMpim;
}

/**
 * Every demoted channel as `{ id, name, level }` (the Map only holds non-default
 * levels). Feeds the top-bar widget's "Muted / @-only" roster chips.
 */
export function channelLevelEntries() {
  return [...levels.entries()].map(([id, entry]) => ({
    id,
    name: entry.name || "",
    level: entry.level,
  }));
}

/**
 * Optimistic: patch the projection, notify subscribers (both surfaces repaint),
 * then persist. On failure the previous entry is restored and subscribers are
 * notified again, so a rejected write cannot leave a surface lying about what is
 * muted. A committed write fires a second "committed" notification so a surface
 * can re-read (a lowered level may surface previously-silenced cards). Returns
 * { ok, previousLevel }.
 */
export async function setChannelLevel({ id, name, level }) {
  if (!id) return { ok: false, previousLevel: SLACK_NOTIFY_DEFAULT_LEVEL };
  const previousEntry = levels.get(id) || null;
  const previousLevel = previousEntry?.level || SLACK_NOTIFY_DEFAULT_LEVEL;
  pendingChannelLevelWrites.add(id);
  if (level === SLACK_NOTIFY_DEFAULT_LEVEL) levels.delete(id);
  else levels.set(id, { name: name || previousEntry?.name || "", level });
  notifyChannelLevels({ id, name, level, previousLevel, source: "local" });
  try {
    await api.setNotifyLevel({ id, name, level });
  } catch (error) {
    if (previousEntry) levels.set(id, previousEntry);
    else levels.delete(id);
    notifyChannelLevels({ id, name, level: previousLevel, previousLevel: level, source: "local" });
    announce(publicErrorMessage(error, "Slack notification level could not be saved."));
    return { ok: false, previousLevel };
  } finally {
    pendingChannelLevelWrites.delete(id);
  }
  notifyChannelLevels({ id, name, level, previousLevel, source: "committed" });
  return { ok: true, previousLevel };
}

/**
 * Adopt the level roster the top-bar widget publishes on every poll — the only
 * authoritative, periodically-refreshed copy. Without this the projection would
 * be frozen at page load: a level changed in ANOTHER TAB would leave a list
 * hiding a channel that is no longer muted. In-flight local writes win, so a poll
 * landing mid-write cannot visibly revert the row the user just changed.
 */
export function adoptChannelLevelRoster(channels) {
  if (!Array.isArray(channels)) return; // fail open — never read as "all muted"
  const next = new Map();
  for (const channel of channels) {
    if (typeof channel?.id !== "string" || !channel.id) continue;
    next.set(channel.id, {
      name: typeof channel.name === "string" ? channel.name : "",
      level: typeof channel.level === "string" ? channel.level : SLACK_NOTIFY_DEFAULT_LEVEL,
    });
  }
  for (const id of pendingChannelLevelWrites) {
    const pending = levels.get(id);
    if (pending) next.set(id, pending);
    else next.delete(id);
  }
  const before = JSON.stringify([...levels.entries()].sort());
  const after = JSON.stringify([...next.entries()].sort());
  levels.clear();
  for (const [id, entry] of next) levels.set(id, entry);
  if (before === after) return;
  notifyChannelLevels({ source: "roster" });
}

export async function loadChannelLevels() {
  try {
    const payload = await api.notifyLevels();
    levels.clear();
    for (const channel of Array.isArray(payload?.channels) ? payload.channels : []) {
      if (typeof channel?.id !== "string" || !channel.id) continue;
      levels.set(channel.id, {
        name: typeof channel.name === "string" ? channel.name : "",
        level: typeof channel.level === "string" ? channel.level : SLACK_NOTIFY_DEFAULT_LEVEL,
      });
    }
    notifyChannelLevels({ source: "load" });
  } catch {
    // Fail open: with no level map every destination stays visible and audible.
    // Never let an unreadable map be mistaken for "everything is muted".
  }
}

export function resetChannelLevels() {
  levels.clear();
  pendingChannelLevelWrites.clear();
  notifyChannelLevels({ source: "reset" });
}
