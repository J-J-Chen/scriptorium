// @ts-check
// notifications/dnd.js — tab-local view of server-confirmed source DND.
// Server-pushed policy plus widget snapshots reconcile this state; the unified
// alert transport reads it to reject an alert already in flight when DND took
// effect.

import { dismissNotificationsForSource } from "./toasts.js";

const dndSources = new Map();
const dndFences = new Map();
// The DND list an old server's policy frame implies (it sends no
// dndSourceIds). A frozen literal of the five bells core had before 3.5: never
// derive it from, or share it with, a list that shrinks as integrations move
// into plugins, or a rolled-back server would lose bells.
const NOTIFICATION_DND_SOURCES = Object.freeze(["linear", "slack", "gmail", "gcal", "reviews"]);
let activePolicyEpoch = null;
let tokenlessReadySeen = false;
export const NOTIFICATION_DND_CHANGED_EVENT = "notification-dnd-changed";
export const NOTIFICATION_DND_EPOCH_EVENT = "notification-dnd-epoch-changed";
export const NOTIFICATION_CHANNEL_CHANGED_EVENT = "notification-channel-changed";

function normalizedEpoch(value) {
  return typeof value === "string" && value ? value : null;
}

function normalizedRevision(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizedToken(value) {
  const epoch = normalizedEpoch(value?.epoch);
  const revision = normalizedRevision(value?.revision);
  return epoch && revision != null ? { epoch, revision } : null;
}

function mergeFence(source, token) {
  if (!token) return;
  let byEpoch = dndFences.get(source);
  if (!byEpoch) {
    byEpoch = new Map();
    dndFences.set(source, byEpoch);
  }
  byEpoch.set(token.epoch, Math.max(byEpoch.get(token.epoch) ?? -1, token.revision));
}

function emitDndChanged(source, state) {
  window.dispatchEvent(new CustomEvent(NOTIFICATION_DND_CHANGED_EVENT, {
    detail: { source, ...state },
  }));
}

export function notificationSourceDndState(source) {
  const current = dndSources.get(source);
  return current
    ? { ...current }
    : { enabled: false, epoch: activePolicyEpoch, revision: null };
}

function emitDndEpoch(epoch) {
  window.dispatchEvent(new CustomEvent(NOTIFICATION_DND_EPOCH_EVENT, {
    detail: { epoch },
  }));
}

function clearCurrentDndSources(epoch) {
  const previous = [...dndSources.entries()];
  dndSources.clear();
  for (const [source] of previous) {
    emitDndChanged(source, { enabled: false, epoch, revision: null });
  }
}

export function setNotificationDndPolicyEpoch(epoch) {
  const nextEpoch = normalizedEpoch(epoch);
  if (!nextEpoch) {
    // A ready frame from a rolled-back/tokenless server is authoritative too.
    // Forget current suppression state so its tokenless alerts fail open, but
    // retain historical fences in case an already-queued old frame arrives.
    tokenlessReadySeen = true;
    activePolicyEpoch = null;
    clearCurrentDndSources(null);
    emitDndEpoch(null);
    return false;
  }
  tokenlessReadySeen = false;
  if (activePolicyEpoch === nextEpoch) {
    // The server follows every ready frame with a full policy snapshot, so a
    // same-epoch reconnect needs no redundant widget/network refresh here.
    return true;
  }
  activePolicyEpoch = nextEpoch;
  clearCurrentDndSources(nextEpoch);
  emitDndEpoch(nextEpoch);
  return true;
}

// Policy frames are server-pushed on every effective transition. Applying both
// allowlisted sources from one global revision makes cross-tab enable/disable
// immediate and, critically, records an enable fence even if the source is off
// again before its next widget poll.
export function applyNotificationDndPolicy(policy) {
  const epoch = normalizedEpoch(policy?.epoch);
  const revision = normalizedRevision(policy?.revision);
  if (!epoch || revision == null) {
    setNotificationDndPolicyEpoch(null);
    return false;
  }
  if (activePolicyEpoch !== epoch) setNotificationDndPolicyEpoch(epoch);
  const sources = policy?.sources && typeof policy.sources === "object"
    ? policy.sources
    : {};
  const suppressedThrough =
    policy?.suppressedThrough && typeof policy.suppressedThrough === "object"
      ? policy.suppressedThrough
      : {};
  // The server's DND list (3.5: core's bells plus every manifest's, enabled or
  // not), else this tab's constant (an old server sends none).
  const dndSourceIds = Array.isArray(policy?.dndSourceIds) &&
    policy.dndSourceIds.every((id) => typeof id === "string" && id)
    ? policy.dndSourceIds
    : NOTIFICATION_DND_SOURCES;
  let applied = true;
  for (const source of dndSourceIds) {
    applied = setNotificationSourceDnd(
      source,
      sources[source] === true,
      epoch,
      revision,
      suppressedThrough[source],
    ) && applied;
  }
  return applied;
}

export function setNotificationSourceDnd(
  source,
  enabled,
  epoch = null,
  revision = null,
  suppressedThrough = null,
) {
  if (typeof source !== "string" || !source) return false;
  const nextEpoch = normalizedEpoch(epoch);
  const nextRevision = normalizedRevision(revision);
  if (!nextEpoch || nextRevision == null) return false;
  const reportedWatermark = normalizedToken(suppressedThrough);
  mergeFence(source, reportedWatermark);
  if (reportedWatermark) {
    // An off-policy snapshot after a reconnect can be the first observation of
    // an entire on→off interval. Retire only toasts proven older than that
    // interval; a newer post-disable toast must remain visible.
    dismissNotificationsForSource(source, { throughPolicy: reportedWatermark });
  }
  if (enabled === true) mergeFence(source, { epoch: nextEpoch, revision: nextRevision });
  // A widget response can establish the epoch before the notification socket's
  // ready frame. Once ready has named a newer boot, delayed older HTTP results
  // may enrich their historical fence but cannot repaint or dismiss current UI.
  if (!activePolicyEpoch) {
    // Once a ready frame has explicitly identified a tokenless/rolled-back
    // server, delayed versioned widget responses from the prior deployment
    // cannot silently restore stale DND UI. Only a later valid ready or full
    // policy frame can establish a new authoritative epoch.
    if (tokenlessReadySeen) return false;
    activePolicyEpoch = nextEpoch;
  }
  if (nextEpoch !== activePolicyEpoch) return false;
  const current = dndSources.get(source);
  // Once this tab has versioned policy, an older/unversioned poll cannot roll
  // it backward. This is the same fence used for alert delivery below.
  if (
    current?.epoch === nextEpoch &&
    current.revision != null &&
    nextRevision < current.revision
  ) {
    return false;
  }
  const nextEnabled = enabled === true;
  const next = {
    enabled: nextEnabled,
    epoch: nextEpoch,
    revision: nextRevision,
  };
  dndSources.set(source, next);
  if (
    !current ||
    current.enabled !== next.enabled ||
    current.epoch !== next.epoch ||
    current.revision !== next.revision
  ) {
    emitDndChanged(source, next);
  }
  if (nextEnabled) {
    // Repeat cleanup on every authoritative enabled observation. Besides a
    // false→true transition, this catches a toast that raced the config write.
    dismissNotificationsForSource(source);
  }
  return true;
}

// Suppress only an alert covered by a confirmed fence from the SAME server
// policy epoch. Fences survive disable and epoch changes, so an old queued frame
// stays retired without allowing a reset/new server's low revision to be lost.
export function shouldSuppressNotificationAlert(source, alertEpoch, alertRevision) {
  const epoch = normalizedEpoch(alertEpoch);
  const revision = normalizedRevision(alertRevision);
  if (!epoch || revision == null) return false;
  const fence = dndFences.get(source)?.get(epoch);
  if (fence != null && revision <= fence) return true;

  if (!activePolicyEpoch) {
    if (tokenlessReadySeen) return false;
    activePolicyEpoch = epoch;
  }
  const current = dndSources.get(source);
  // An alert newer than this tab's policy observation was authorized only
  // while the source was unsuppressed. Adopt that evidence immediately so the
  // pressed toggle cannot remain stale until the next widget poll.
  if (
    epoch === activePolicyEpoch &&
    (current?.epoch !== epoch || current.revision == null || revision > current.revision)
  ) {
    setNotificationSourceDnd(
      source,
      false,
      epoch,
      revision,
      null,
    );
  }
  return false;
}
