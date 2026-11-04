// slack-messages-wake.js — the WAKE task projection + the wake dialog
// (normalize/apply/render/reconcile/load/create/remove). wakeForRef/isWake live
// in refs; this module owns the dialog listeners (initSlackWakeDialog) and the
// wake load runtime (resetSlackWakeRuntime).

import { announce, api, errorNeedsIdentityReset, publicErrorMessage } from "./slack-messages-runtime.js";
import { canonicalSlackRef, slackRefKey } from "./slack-messages-model.js";
import { discoveredThread, messageForRef, wakeForRef } from "./slack-messages-refs.js";
import { navigationEl, wakeCancelEl, wakeDialogEl, wakeDialogTitleEl, wakeFormEl, wakeNameEl, wakeSleepEl, wakeSleepFieldEl, wakeSubmitEl } from "./slack-messages-dom.js";
import { parseWhen } from "/shared/wake-when.js";
import { randomId } from "/js/core/util.js";
import { whenOptions } from "/js/core/state.js";
import { scheduleAllVisibleSlackReads } from "./slack-read-sync.js";
import { slackMessagesState, validPersistedRef } from "./slack-messages-state.js";
import { messagesCtl } from "./slack-messages-controller.js";

let pendingWakeDialogRef = null;

let pendingWakeDialogSleep = false;

let wakeDialogReturnFocus = null;

let wakeDialogAttempt = null;

let wakeTaskSnapshotGeneration = 0;

const wakeTaskProjection = new Map();

// Deliberately UNBOUNDED (unlike the LRU-capped preview cache in
// slack-message-attachments.js). This is a correctness tombstone, not a
// convenience cache: wakeWithTaskProjection() below is the ONLY filter that
// suppresses a wake the task delta removed but an in-flight /wakes payload still
// carries. Evicting an id here would let that stale wake resurface, so the set
// must retain every removed id for the session's lifetime.
const removedWakeTaskIds = new Set();

export let slackWakesLoadPromise = null;

let wakeReconcileQueued = false;

function normalizeWake(raw) {
  const ref = validPersistedRef(raw?.ref);
  const id = typeof raw?.id === "string" ? raw.id.trim() : "";
  if (!ref || !id || id.length > 512) return null;
  return {
    id,
    title: typeof raw.title === "string" ? raw.title.trim().slice(0, 240) : "",
    ref,
    state: typeof raw.state === "string" ? raw.state : "watching",
  };
}

function wakeWithTaskProjection(wake, { requireProjection = false } = {}) {
  if (!wake || removedWakeTaskIds.has(wake.id)) return null;
  const task = wakeTaskProjection.get(wake.id);
  if (!task) {
    return requireProjection && wakeTaskSnapshotGeneration > 0 ? null : wake;
  }
  return {
    ...wake,
    title:
      typeof task.title === "string"
        ? task.title.trim().slice(0, 240)
        : wake.title,
    state: typeof task.state === "string" ? task.state : wake.state,
  };
}

function applyWakePayload(
  payload,
  { taskSnapshotGeneration = wakeTaskSnapshotGeneration, exactWakeOnly = false } = {},
) {
  if (typeof payload?.enabled === "boolean") {
    slackMessagesState.wakesEnabled = payload.enabled;
  }
  const requireProjection =
    taskSnapshotGeneration < wakeTaskSnapshotGeneration;
  if (!exactWakeOnly && Array.isArray(payload?.wakes)) {
    const byId = new Map();
    for (const raw of payload.wakes) {
      const wake = wakeWithTaskProjection(normalizeWake(raw), {
        requireProjection,
      });
      if (wake) byId.set(wake.id, wake);
    }
    slackMessagesState.wakes = [...byId.values()];
    return true;
  }
  const wake = wakeWithTaskProjection(normalizeWake(payload?.wake), {
    requireProjection,
  });
  if (!wake) return false;
  const index = slackMessagesState.wakes.findIndex((item) => item.id === wake.id);
  if (index >= 0) slackMessagesState.wakes.splice(index, 1, wake);
  else slackMessagesState.wakes.push(wake);
  return true;
}

function applyWakeTaskDelta(event) {
  const task = event.detail?.task;
  if (!task?.id) return;
  if (event.detail?.removed) {
    wakeTaskProjection.delete(task.id);
    removedWakeTaskIds.add(task.id);
  } else {
    wakeTaskProjection.set(task.id, task);
    removedWakeTaskIds.delete(task.id);
  }
  const index = slackMessagesState.wakes.findIndex((wake) => wake.id === task.id);
  if (index < 0) return;
  if (event.detail?.removed) {
    slackMessagesState.wakes.splice(index, 1);
  } else {
    const wake = wakeWithTaskProjection(slackMessagesState.wakes[index]);
    if (!wake) return;
    slackMessagesState.wakes.splice(index, 1, wake);
  }
  renderWakeSurfaces();
}

function applyWakeTaskSnapshot(event) {
  const previousTaskIds = new Set(wakeTaskProjection.keys());
  wakeTaskProjection.clear();
  for (const task of event.detail?.tasks || []) {
    if (!task?.id) continue;
    wakeTaskProjection.set(task.id, task);
    removedWakeTaskIds.delete(task.id);
    previousTaskIds.delete(task.id);
  }
  for (const taskId of previousTaskIds) removedWakeTaskIds.add(taskId);
  wakeTaskSnapshotGeneration += 1;

  let changed = false;
  const wakes = [];
  for (const current of slackMessagesState.wakes) {
    const task = wakeTaskProjection.get(current.id);
    if (!task) {
      removedWakeTaskIds.add(current.id);
      changed = true;
      continue;
    }
    const wake = wakeWithTaskProjection(current);
    wakes.push(wake);
    if (wake.title !== current.title || wake.state !== current.state) changed = true;
  }
  if (!changed) return;
  slackMessagesState.wakes = wakes;
  renderWakeSurfaces();
}

function renderWakeSurfaces() {
  messagesCtl.normalizeNavigationSelections();
  messagesCtl.renderNavigation();
  for (const view of Object.values(slackMessagesState.viewsById)) {
    // A cache/fresh opening or persisted-anchor restore already has a
    // source-of-truth render queued. Replacing its timeline here can race that
    // anchor's animation-frame scroll write and snap a warm restart to top.
    if (
      view.loading ||
      view.openingRefreshPending ||
      view.pendingResume ||
      view.pendingTargetTs
    ) {
      messagesCtl.renderWindowHeader(view);
      continue;
    }
    messagesCtl.renderWindow(view, { restoreTop: view.timelineEl?.scrollTop ?? null });
  }
}

function wakeSurfaceSignature() {
  return JSON.stringify([
    slackMessagesState.wakesEnabled,
    slackMessagesState.wakes.map((wake) => [
      wake.id,
      wake.title,
      wake.state,
      slackRefKey(wake.ref),
    ]),
  ]);
}

function queueWakeReconciliation() {
  wakeReconcileQueued = true;
  drainWakeReconciliation();
}

function drainWakeReconciliation() {
  if (
    !wakeReconcileQueued ||
    slackMessagesState.pendingWakeRefs.size > 0 ||
    slackWakesLoadPromise
  ) {
    return;
  }
  wakeReconcileQueued = false;
  void loadWakes();
}

export async function loadWakes() {
  // A collection snapshot read while a source mutation is in flight can be
  // older than the mutation's eventual server commit. Defer it until the last
  // write settles, then reconcile once from a clean server boundary.
  if (slackMessagesState.pendingWakeRefs.size > 0) {
    wakeReconcileQueued = true;
    return false;
  }
  if (slackWakesLoadPromise) return slackWakesLoadPromise;
  const identity = slackMessagesState.identityKey;
  if (!identity || slackMessagesState.status?.configured === false) return false;
  const identityGeneration = slackMessagesState.identityGeneration;
  const taskSnapshotGeneration = wakeTaskSnapshotGeneration;
  const generation = ++slackMessagesState.wakeRequestGeneration;
  let wakeSurfacesChanged = false;
  const load = (async () => {
    slackMessagesState.wakesLoading = true;
    slackMessagesState.wakesError = null;
    messagesCtl.renderNavigation();
    try {
      const payload = await api.wakes();
      if (
        generation !== slackMessagesState.wakeRequestGeneration ||
        identityGeneration !== slackMessagesState.identityGeneration ||
        identity !== slackMessagesState.identityKey
      ) {
        return false;
      }
      const priorWakeSurface = wakeSurfaceSignature();
      applyWakePayload(payload, { taskSnapshotGeneration });
      wakeSurfacesChanged = wakeSurfaceSignature() !== priorWakeSurface;
      slackMessagesState.wakesError = null;
      messagesCtl.markSlackMetadataLoaded("wakes");
      return true;
    } catch (error) {
      if (
        generation === slackMessagesState.wakeRequestGeneration &&
        identityGeneration === slackMessagesState.identityGeneration &&
        identity === slackMessagesState.identityKey
      ) {
        if (errorNeedsIdentityReset(error)) {
          messagesCtl.recoverSlackIdentity(error);
          return false;
        }
        slackMessagesState.wakesError = error;
      }
      return false;
    } finally {
      if (
        generation === slackMessagesState.wakeRequestGeneration &&
        identityGeneration === slackMessagesState.identityGeneration
      ) {
        slackMessagesState.wakesLoading = false;
        // Socket activity refreshes Wake metadata on a short freshness floor.
        // Most snapshots are identical; repainting every message row anyway
        // resets lazy media and queues a scroll restoration for every open view.
        if (wakeSurfacesChanged) renderWakeSurfaces();
        else messagesCtl.renderNavigation();
      }
    }
  })();
  slackWakesLoadPromise = load;
  return load.finally(() => {
    if (slackWakesLoadPromise === load) {
      slackWakesLoadPromise = null;
      drainWakeReconciliation();
    }
  });
}

function wakeDefaultTitle(ref, message = null) {
  const canonical = canonicalSlackRef(ref);
  const root = canonical?.threadTs ? discoveredThread(canonical)?.root : null;
  const source =
    message?.displayText ||
    message?.text ||
    root?.displayText ||
    root?.text ||
    messageForRef(canonical)?.displayText ||
    messageForRef(canonical)?.text ||
    messagesCtl.destinationMeta(canonical).context ||
    messagesCtl.destinationMeta(canonical).title ||
    "Slack Wake";
  return String(source).replace(/\s+/g, " ").trim().slice(0, 240) || "Slack Wake";
}

function restoreWakeDialogFocus() {
  const returnTarget = wakeDialogReturnFocus;
  wakeDialogReturnFocus = null;
  if (returnTarget?.isConnected && typeof returnTarget.focus === "function") {
    returnTarget.focus({ preventScroll: true });
    return;
  }
  if (slackMessagesState.focusGroup === "windows") {
    slackMessagesState.viewsById[slackMessagesState.windows.activeId]?.element?.focus({
      preventScroll: true,
    });
  } else {
    navigationEl.focus({ preventScroll: true });
  }
}

function configureWakeDialog({ sleep = false } = {}) {
  wakeDialogTitleEl.textContent = sleep ? "Sleep this Wake" : "Name this Wake";
  wakeSleepFieldEl.hidden = !sleep;
  wakeSleepEl.required = sleep;
  wakeSubmitEl.textContent = sleep ? "Sleep" : "Wake";
}

export function closeWakeDialog({ restoreFocus = true } = {}) {
  if (wakeDialogEl.hidden) return;
  wakeDialogEl.hidden = true;
  pendingWakeDialogRef = null;
  pendingWakeDialogSleep = false;
  wakeDialogAttempt = null;
  wakeFormEl.reset();
  configureWakeDialog();
  wakeSubmitEl.disabled = false;
  if (restoreFocus) {
    restoreWakeDialogFocus();
    scheduleAllVisibleSlackReads({ forceProjection: true });
  } else {
    wakeDialogReturnFocus = null;
  }
}

export function showWakeDialog(ref, { message = null, sleep = false } = {}) {
  if (slackMessagesState.wakesEnabled === false) {
    announce("Wake tasks are disabled in this Scriptorium");
    return false;
  }
  const canonical = validPersistedRef(ref);
  // A ref with neither ts nor threadTs is a whole-conversation (channel/DM) wake.
  if (!canonical) {
    announce("Select a Slack message, thread, or channel first");
    return false;
  }
  const key = slackRefKey(canonical);
  if (key && slackMessagesState.pendingWakeRefs.has(key)) {
    announce("Wake is still syncing");
    return false;
  }
  if (sleep && !canonical.threadTs && !canonical.ts) {
    announce("Select a Slack message or thread first");
    return false;
  }
  const existingWake = wakeForRef(canonical);
  if (existingWake && !sleep) {
    announce("Already subscribed to Wake");
    return false;
  }
  if (existingWake && sleep && existingWake.state !== "dropped") {
    announce("Open Wake to sleep this active task");
    return false;
  }
  pendingWakeDialogRef = canonical;
  pendingWakeDialogSleep = sleep;
  wakeDialogAttempt = null;
  wakeDialogReturnFocus = document.activeElement;
  wakeFormEl.reset();
  configureWakeDialog({ sleep });
  wakeNameEl.value = existingWake?.title || wakeDefaultTitle(canonical, message);
  wakeDialogEl.hidden = false;
  window.requestAnimationFrame(() => {
    if (wakeDialogEl.hidden) return;
    const input = sleep ? wakeSleepEl : wakeNameEl;
    input.focus();
    if (!sleep) input.select();
  });
  return true;
}

async function createWakeFromDialog() {
  const ref = validPersistedRef(pendingWakeDialogRef);
  if (!ref) return;
  const sleep = pendingWakeDialogSleep;
  const title = wakeNameEl.value.trim() || wakeDefaultTitle(ref);
  const rawSleep = wakeSleepEl.value.trim();
  let sleepAt;
  if (sleep) {
    if (!rawSleep) {
      announce("Enter a sleep time");
      wakeSleepEl.focus();
      return;
    }
    const parsed = parseWhen(rawSleep, Date.now(), whenOptions());
    if (!parsed.ok) {
      announce(parsed.error);
      wakeSleepEl.focus();
      return;
    }
    sleepAt = parsed.at;
  }
  const key = slackRefKey(ref);
  if (!key || slackMessagesState.pendingWakeRefs.has(key)) return;
  const overlapsWakeMutation = slackMessagesState.pendingWakeRefs.size > 0;
  const signature = JSON.stringify([key, title, sleep, rawSleep]);
  if (!wakeDialogAttempt || wakeDialogAttempt.signature !== signature) {
    wakeDialogAttempt = {
      commandId: randomId(sleep ? "slack-wake-sleep" : "slack-wake"),
      signature,
    };
  }
  const attempt = wakeDialogAttempt;
  // A request can outlive this dialog: Escape/Cancel may close it and another
  // Wake editor may open before the response arrives. Keep the server result,
  // but never let that old request close, reset, or re-enable the newer dialog.
  const dialogOwnsAttempt = () => wakeDialogAttempt === attempt && !wakeDialogEl.hidden;
  const identityGeneration = slackMessagesState.identityGeneration;
  const identityKey = slackMessagesState.identityKey;
  const contextIsCurrent = () =>
    identityGeneration === slackMessagesState.identityGeneration &&
    identityKey === slackMessagesState.identityKey;
  slackMessagesState.wakeRequestGeneration += 1;
  slackMessagesState.wakesLoading = false;
  slackMessagesState.pendingWakeRefs.add(key);
  if (overlapsWakeMutation) queueWakeReconciliation();
  wakeSubmitEl.disabled = true;
  try {
    const payload = await api.createWake(ref, {
      title,
      commandId: attempt.commandId,
      // Resolve relative expressions again for every retry. The idempotency key
      // stays stable, while a request that never reached the server does not
      // inherit an expired first submission.
      ...(sleep ? { sleepAt } : {}),
    });
    if (!contextIsCurrent()) return;
    // A mutation response carries a full list for convenience, but that list
    // can be an older server snapshot than another in-flight write. Compose
    // only this POST's exact result; an idle reconciliation fetches the full
    // canonical collection after all current writes settle.
    const applied = applyWakePayload(payload, { exactWakeOnly: true });
    const ownsDialog = dialogOwnsAttempt();
    const sleepApplied = !sleep || payload?.wake?.state === "asleep";
    if (sleep && !sleepApplied) {
      if (ownsDialog) closeWakeDialog({ restoreFocus: true });
      if (!applied) await loadWakes();
      else renderWakeSurfaces();
      if (!contextIsCurrent()) return;
      if (ownsDialog) announce("Wake is already active; press s again to open it");
      return;
    }
    if (ownsDialog) closeWakeDialog({ restoreFocus: true });
    if (!applied) await loadWakes();
    else renderWakeSurfaces();
    if (!contextIsCurrent()) return;
    if (ownsDialog) announce(sleep ? "Wake is sleeping" : "Subscribed to Wake");
  } catch (error) {
    if (!contextIsCurrent()) return;
    if (errorNeedsIdentityReset(error)) {
      messagesCtl.recoverSlackIdentity(error);
      return;
    }
    if (error?.code === "wake_disabled") slackMessagesState.wakesEnabled = false;
    if (!dialogOwnsAttempt()) return;
    wakeSubmitEl.disabled = false;
    announce(publicErrorMessage(error, "Slack Wake could not be created."));
  } finally {
    if (contextIsCurrent()) {
      slackMessagesState.pendingWakeRefs.delete(key);
      renderWakeSurfaces();
      drainWakeReconciliation();
    }
  }
}

export async function removeWake(ref) {
  const wake = wakeForRef(ref);
  const key = slackRefKey(wake?.ref);
  if (!wake || !key || slackMessagesState.pendingWakeRefs.has(key)) return false;
  const overlapsWakeMutation = slackMessagesState.pendingWakeRefs.size > 0;
  const identityGeneration = slackMessagesState.identityGeneration;
  const identityKey = slackMessagesState.identityKey;
  const contextIsCurrent = () =>
    identityGeneration === slackMessagesState.identityGeneration &&
    identityKey === slackMessagesState.identityKey;
  slackMessagesState.wakeRequestGeneration += 1;
  slackMessagesState.wakesLoading = false;
  slackMessagesState.pendingWakeRefs.add(key);
  if (overlapsWakeMutation) queueWakeReconciliation();
  try {
    const payload = await api.deleteWake(wake.id, randomId("slack-unwake"));
    if (!contextIsCurrent()) return false;
    if (typeof payload?.enabled === "boolean") slackMessagesState.wakesEnabled = payload.enabled;
    // Just like POST, do not let a stale response collection revive or erase
    // unrelated Wakes. DELETE is authoritative only for the id we sent.
    slackMessagesState.wakes = slackMessagesState.wakes.filter(
      (item) => item.id !== wake.id,
    );
    renderWakeSurfaces();
    announce("Removed from Wake");
    return true;
  } catch (error) {
    if (!contextIsCurrent()) return false;
    if (errorNeedsIdentityReset(error)) {
      messagesCtl.recoverSlackIdentity(error);
      return false;
    }
    if (error?.code === "wake_disabled") slackMessagesState.wakesEnabled = false;
    announce(publicErrorMessage(error, "Slack Wake could not be removed."));
    return false;
  } finally {
    if (contextIsCurrent()) {
      slackMessagesState.pendingWakeRefs.delete(key);
      renderWakeSurfaces();
      drainWakeReconciliation();
    }
  }
}

export function initSlackWakeDialog() {
  wakeFormEl.addEventListener("submit", (event) => {
    event.preventDefault();
    createWakeFromDialog();
  });
  wakeFormEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeWakeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = [wakeNameEl, wakeSleepEl, wakeCancelEl, wakeSubmitEl].filter(
      (element) => !element.closest("[hidden]") &&
        !element.disabled,
    );
    const index = controls.indexOf(document.activeElement);
    if (!controls.length || index < 0) return;
    const next = event.shiftKey
      ? controls[(index - 1 + controls.length) % controls.length]
      : controls[(index + 1) % controls.length];
    event.preventDefault();
    event.stopPropagation();
    next.focus();
  });
  wakeCancelEl.addEventListener("click", () => closeWakeDialog());
  wakeDialogEl.addEventListener("click", (event) => {
    if (event.target === wakeDialogEl) closeWakeDialog();
  });
  window.addEventListener("wake:task-snapshot", applyWakeTaskSnapshot);
  window.addEventListener("wake:task-delta", applyWakeTaskDelta);
}

export function resetSlackWakeRuntime() {
  slackWakesLoadPromise = null;
  wakeReconcileQueued = false;
}
