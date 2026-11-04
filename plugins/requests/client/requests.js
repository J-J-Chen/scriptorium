// plugins/requests/client/requests.js — the self-service request console
// (the requests plugin's client, phase 3 increment 3.17; public/js/requests.js
// until then): list/detail/compose, drafts, live updates (the events socket's
// `requests` topic, 5.19, else the SSE stream), ship detection, peek terminal,
// search overlay, Tab pane switching, a finished request's Delete (5.15).
// Self-contained (own requestsState); imports core + uiscale + toasts only
// (its scripts/fixtures/fe-legacy-imports.json budget), all by absolute URL.

import { workspaceSlice, overlaysSlice } from "/js/core/state.js";
import { escapeHtml, normalizedKey, requestTimeAgo, requestTimestamp, neutralizeXtermRenderStalls, requestsConsoleEnabled, xtermLinkHandler } from "/js/core/util.js";
import { saveStateSoon, setStatus } from "/js/core/persistence.js";
import { buildTerminalTheme } from "/js/core/constants.js";
import { terminalFontSize } from "/js/uiscale.js";
import { showNotification, dismissToast } from "/js/notifications/toasts.js";
import { pinnedPageConfig, restartWaitOutcome, setButtonRestartPending, waitForNewBoot } from "/js/core/restart-reload.js";
import { createSearchOverlay } from "/js/core/search-overlay.js";
import { ApiError, apiFetch } from "/js/core/api.js";

// The top bar's ✦: built here (index.html carried it until 3.17) and mounted
// by client/index.js as the plugin's chip.
export const requestsToggleEl = Object.assign(document.createElement("button"), {
  id: "requestsToggle",
  className: "requests-toggle",
  type: "button",
  title: "Feature / bug requests",
});
requestsToggleEl.setAttribute("aria-label", "Open feature and bug requests");
requestsToggleEl.innerHTML = '<span class="requests-toggle-glyph" aria-hidden="true">✦</span>';

export const requestsViewEl = document.querySelector("#requestsView");

const requestsListEl = document.querySelector("#requestsList");

const requestsDetailEl = document.querySelector("#requestsDetail");

export const requestsSearchOverlayEl = document.querySelector("#requestsSearchOverlay");

const requestsSearchInputEl = document.querySelector("#requestsSearchInput");

const requestsSearchResultsEl = document.querySelector("#requestsSearchResults");

const newRequestButtonEl = document.querySelector("#newRequestButton");

export const requestsState = {
  open: false,
  items: [],
  query: "",
  searchResults: [],
  searchSelectedIndex: 0,
  selectedId: null,
  detailId: null,
  detail: null,
  composing: false,
  listFocused: false,
  detailFieldId: null, // last text field focused in the right pane (Tab memory)
  events: null, // the SSE stream's EventSource, while it carries the changes
  topic: null, // the events socket's `requests` topic (5.19): {up, offered}
  peek: null, // { term, fit, socket, requestId }
};

// The host's events API (initRequests): its subscribe answers true only with
// /api/config `eventsSocket` (5.19). null: the SSE stream, as before.
let requestEvents = null;
// The page's first sync (either transport) has run: a later one is a reconnect.
let requestEventsSyncedOnce = false;

// Half-typed text — a follow-up composer or a new-request form — is kept in
// localStorage so it survives a page refresh (the requests view reloads on every
// server restart, so losing an in-progress message is a real annoyance). Composer
// drafts are keyed by request id; the new-request form has a single draft.
const REQUEST_DRAFTS_KEY = "report-viewer-request-drafts-v1";

function loadRequestDrafts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(REQUEST_DRAFTS_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveRequestDrafts(drafts) {
  try {
    localStorage.setItem(REQUEST_DRAFTS_KEY, JSON.stringify(drafts));
  } catch {}
}

function getComposerDraft(id) {
  if (!id) return "";
  const text = loadRequestDrafts().composer?.[id];
  return typeof text === "string" ? text : "";
}

function setComposerDraft(id, text) {
  if (!id) return;
  const drafts = loadRequestDrafts();
  drafts.composer = drafts.composer || {};
  if (text) drafts.composer[id] = text;
  else delete drafts.composer[id];
  saveRequestDrafts(drafts);
}

function getNewRequestDraft() {
  const d = loadRequestDrafts().newRequest;
  return d && typeof d === "object" ? d : null;
}

function setNewRequestDraft(draft) {
  const drafts = loadRequestDrafts();
  if (draft && (draft.title || draft.body)) drafts.newRequest = draft;
  else delete drafts.newRequest;
  saveRequestDrafts(drafts);
}

// Persist which request is open (and whether the new-request form is up) so a
// refresh lands back where you were — next to the draft text restored above.
function rememberRequestsUi() {
  overlaysSlice.set({ requestsSelectedId: requestsState.selectedId });
  overlaysSlice.set({ requestsComposing: requestsState.composing });
  saveStateSoon();
}

// When this page (this app.js instance) started running. Static assets
// revalidate (no-cache) and index.html reloads a history or restored-tab load,
// so a fresh load always has the merged frontend code; this
// timestamp lets a "Reload page" CTA disappear once the page is already running
// code newer than the merge it points at — i.e. after the reload.
const PAGE_LOADED_AT = Date.now();

const REQUEST_STATUS_LABEL = {
  queued: "Queued",
  "follow-up": "Follow up",
  implementing: "Implementing",
  merging: "Merge queued",
  clarifying: "Needs you",
  merged: "Shipped",
  "followed-up": "Followed up",
  "needs-restart": "Restart to ship",
  failed: "Failed",
  complete: "Complete",
};

// The statuses a request can be deleted in (5.15; the server's
// TERMINAL_REQUEST_STATUSES): its work is over. A complete request can still
// be busy (marked complete while its run went on): the server answers 409.
const DELETABLE_STATUSES = new Set(["merged", "followed-up", "failed", "complete"]);

function statusBadge(status) {
  const label = REQUEST_STATUS_LABEL[status] || status;
  const spin = status === "implementing" || status === "merging" ? " spin" : "";
  return `<span class="status-badge${spin}" data-status="${status}">${escapeHtml(label)}</span>`;
}

// Requests confirmations use the shared top toast stack (showNotification),
// like Slack/agent toasts; the old bottom-center pill is gone.
const requestToast = (message) => showNotification({ title: message, kind: "work" });

// Activation (client/index.js): the console is the owner's opt-in
// (REPORT_VIEWER_REQUESTS=1; the plugin loads only while the server runs it).
// The /api/config features.requests gate (core/util.js requestsConsoleEnabled)
// stays: off, the toggle hides and no event stream opens, and openRequestsView
// declines too, so the `r` key, a restored open console and any other caller
// leave it shut.
export function initRequests(host = null) {
  requestEvents = host?.events ?? null;
  const enabled = requestsConsoleEnabled(workspaceSlice.get().config);
  requestsToggleEl.hidden = !enabled;
  if (enabled) connectRequestEvents();
}

export function openRequestsView() {
  // The plugin activates after /api/config, so the config is known here.
  if (!requestsConsoleEnabled(workspaceSlice.get().config)) return;
  window.dispatchEvent(
    new CustomEvent("top-level-view:open", { detail: { view: "requests" } }),
  );
  requestsState.open = true;
  overlaysSlice.set({ requestsOpen: true });
  saveStateSoon();
  requestsState.query = "";
  requestsSearchInputEl.value = "";
  requestsSearchOverlayEl.hidden = true;
  requestsViewEl.hidden = false;
  requestsToggleEl.classList.add("active");
  // Switching to the requests view clears the "a request shipped" pink glow and
  // the "a request failed" red outline — opening the panel acknowledges both.
  requestsToggleEl.classList.remove("has-shipped");
  requestsToggleEl.classList.remove("has-failed");
  connectRequestEvents();
  // On the first open after a page load, adopt the request we last had open (and
  // any in-progress new-request form) so a refresh restores both the view and the
  // draft text the user was typing.
  if (requestsState.selectedId == null && !requestsState.composing) {
    requestsState.selectedId = overlaysSlice.get().requestsSelectedId || null;
    requestsState.composing = Boolean(overlaysSlice.get().requestsComposing);
  }
  loadRequestsList().then(() => {
    if (requestsState.composing) {
      renderNewRequestForm();
    } else if (requestsState.selectedId && findRequestItem(requestsState.selectedId)) {
      selectRequest(requestsState.selectedId);
    } else if (requestsState.items[0]) {
      selectRequest(requestsState.items[0].id);
    } else {
      renderRequestsEmpty();
    }
  });
}

export function closeRequestsView() {
  requestsState.open = false;
  overlaysSlice.set({ requestsOpen: false });
  // Closing the panel ends the new-request form intent (the typed draft itself is
  // kept and re-offered on the next "+"), so reopening lands on a request rather
  // than a stale empty form. A refresh doesn't run this path, so it still restores.
  requestsState.composing = false;
  overlaysSlice.set({ requestsComposing: false });
  saveStateSoon();
  requestsSearchOverlayEl.hidden = true;
  requestsViewEl.hidden = true;
  requestsToggleEl.classList.remove("active");
  blurRequestsList();
  teardownPeek();
  // Keep the event stream connected so "Request shipped" toasts keep arriving
  // while the panel is closed; it's only torn down when the page unloads.
}

export function toggleRequestsView() {
  if (requestsState.open) closeRequestsView();
  else openRequestsView();
}

function findRequestItem(id) {
  return requestsState.items.find((r) => r.id === id) || null;
}

function isRequestComplete(r) {
  return r.status === "complete";
}

async function loadRequestsList() {
  try {
    const res = await fetch("/api/requests");
    const data = await res.json();
    const items = Array.isArray(data.requests) ? data.requests : [];
    // Keep active requests up top and tuck completed ones into a section at the
    // bottom. The server already sorts by updatedAt desc; a stable split keeps
    // that order within each group and keeps j/k navigation matching the view.
    requestsState.items = [
      ...items.filter((r) => !isRequestComplete(r)),
      ...items.filter(isRequestComplete),
    ];
  } catch {
    requestsState.items = [];
  }
  renderRequestsList();
}

// The left list always shows every request; searching now lives in its own
// overlay window (see showRequestsSearch) rather than filtering this list in
// place, so j/k navigation and the Completed split stay stable while searching.
function visibleRequests() {
  return requestsState.items;
}

function renderRequestsList() {
  if (!requestsState.items.length) {
    requestsListEl.innerHTML =
      '<div class="requests-empty" style="margin:28px auto;font-size:13px">No requests yet.<br>Click + to create one.</div>';
    return;
  }
  const items = visibleRequests();
  let completedHeaderShown = false;
  requestsListEl.innerHTML = items
    .map((r) => {
      let header = "";
      if (isRequestComplete(r) && !completedHeaderShown) {
        completedHeaderShown = true;
        header = '<div class="requests-section-head">Completed</div>';
      }
      const selected = r.id === requestsState.selectedId ? " selected" : "";
      return `${header}<div class="request-item${selected}" role="listitem" data-id="${r.id}">
        <div class="request-item-top">
          <span class="request-item-title">${escapeHtml(r.title)}</span>
          ${statusBadge(r.status)}
        </div>
        <div class="request-item-meta">
          <span class="request-kind">${escapeHtml(r.kind)}</span>
          <span>${escapeHtml(requestTimeAgo(r.updatedAt))}</span>
        </div>
      </div>`;
    })
    .join("");
}

function scrollSelectedRequestIntoView() {
  requestsListEl
    .querySelector(".request-item.selected")
    ?.scrollIntoView({ block: "nearest" });
}

function focusRequestsList() {
  const items = visibleRequests();
  if (!items.length) return;
  // Anchor navigation on a selection if nothing visible is picked yet.
  if (
    !requestsState.selectedId ||
    !items.some((r) => r.id === requestsState.selectedId)
  ) {
    selectRequest(items[0].id);
  }
  requestsState.listFocused = true;
  requestsListEl.classList.add("focused");
  requestsListEl.focus();
  scrollSelectedRequestIntoView();
  setStatus("Requests list");
}

export function blurRequestsList() {
  if (!requestsState.listFocused) return;
  requestsState.listFocused = false;
  requestsListEl.classList.remove("focused");
  overlaysSlice.set({ pendingG: false });
  if (document.activeElement === requestsListEl) requestsListEl.blur();
}

// ---- Tab: switch between the two panes -------------------------------------
// The view is two panes: the request list on the left, the detail pane (thread
// + follow-up composer, or the new-request form) on the right. Tab moves
// between them — including out of a focused text field, which is the only way
// back to the list once the composer owns the keyboard.
//
// The right pane's text fields are walked as a chain FIRST (title → description
// in the new-request form), so filling the form still tabs the way a form
// should; Tab off either end of the chain lands on the list.

function requestsDetailFields() {
  return Array.from(requestsDetailEl.querySelectorAll("#rqComposer, #rqTitle, #rqBody"));
}

function focusRequestsDetailField(field) {
  blurRequestsList();
  requestsState.detailFieldId = field.id || null;
  field.focus();
  const end = field.value?.length ?? 0;
  field.setSelectionRange?.(end, end);
  setStatus("Request detail");
}

function focusRequestsDetail(edge = "first") {
  const fields = requestsDetailFields();
  if (!fields.length) {
    // No text field at all (the "No request selected" empty state) — focus the
    // pane itself (tabIndex -1, see the wiring below) so Tab still visibly
    // leaves the list and the next Tab comes back.
    blurRequestsList();
    requestsDetailEl.focus();
    setStatus("Request detail");
    return;
  }
  // Return to whichever field you last left, so Tab out and back is a no-op.
  // A remembered id from the other layout simply won't be found (the pane's
  // innerHTML is replaced wholesale), which falls through to the edge field.
  const remembered = fields.find((f) => f.id === requestsState.detailFieldId);
  focusRequestsDetailField(
    remembered || (edge === "last" ? fields[fields.length - 1] : fields[0]),
  );
}

function focusRequestsListPane() {
  if (!visibleRequests().length) return false;
  focusRequestsList();
  return true;
}

export function switchRequestsPane(direction = 1) {
  if (requestsState.listFocused) {
    focusRequestsDetail(direction < 0 ? "last" : "first");
    return;
  }
  const active = document.activeElement;
  const fields = requestsDetailFields();
  if (active && requestsDetailEl.contains(active)) {
    const index = fields.indexOf(active);
    const next = index >= 0 ? fields[index + direction] : null;
    if (next) {
      focusRequestsDetailField(next);
      return;
    }
  }
  // Off the end of the chain (or focus is somewhere else entirely, e.g. right
  // after opening the view): go to the list. With no requests at all there is
  // nothing to focus over there, so wrap around the field chain instead —
  // otherwise Tab would look dead while filling the first request's form.
  if (focusRequestsListPane()) return;
  if (fields.length) {
    focusRequestsDetailField(fields[direction < 0 ? fields.length - 1 : 0]);
  }
}

function moveRequestsList(delta) {
  const items = visibleRequests();
  if (!items.length) return;
  const index = items.findIndex((r) => r.id === requestsState.selectedId);
  if (index < 0) {
    selectRequest(items[0].id);
    scrollSelectedRequestIntoView();
    return;
  }
  const next = Math.max(0, Math.min(items.length - 1, index + delta));
  if (next !== index) selectRequest(items[next].id);
  scrollSelectedRequestIntoView();
}

function jumpRequestsList(where) {
  const items = visibleRequests();
  if (!items.length) return;
  selectRequest(where === "top" ? items[0].id : items[items.length - 1].id);
  scrollSelectedRequestIntoView();
}

export function handleRequestsListKey(key, event) {
  switch (key) {
    case "j":
    case "ArrowDown":
      event.preventDefault();
      moveRequestsList(1);
      return true;
    case "k":
    case "ArrowUp":
      event.preventDefault();
      moveRequestsList(-1);
      return true;
    case "g":
      event.preventDefault();
      if (overlaysSlice.get().pendingG) {
        overlaysSlice.set({ pendingG: false });
        jumpRequestsList("top");
      } else {
        overlaysSlice.set({ pendingG: true });
        window.setTimeout(() => {
          overlaysSlice.set({ pendingG: false });
        }, 900);
      }
      return true;
    case "G":
      event.preventDefault();
      overlaysSlice.set({ pendingG: false });
      jumpRequestsList("bottom");
      return true;
    case "Enter":
    case "l":
    case "ArrowRight":
      // Drill into the selected request to type a follow-up.
      event.preventDefault();
      focusComposer();
      return true;
    default:
      return false;
  }
}

function renderRequestsEmpty() {
  requestsState.detailId = null;
  requestsDetailEl.innerHTML =
    '<div class="requests-empty"><h2>No request selected</h2>' +
    "<p>Pick a request on the left, or click + to file a feature or bug. " +
    "An agent will implement it in isolation and ship it to the app.</p></div>";
}

// Open the requests panel (if closed) and land on a specific request — used by
// the "Request shipped" toast so clicking it jumps straight to that request.
function openRequestToView(id) {
  if (requestsState.open) {
    selectRequest(id);
  } else {
    requestsState.selectedId = id;
    openRequestsView();
  }
}

export async function selectRequest(id) {
  dropDeleteStepUnless(id);
  requestsState.composing = false;
  requestsState.selectedId = id;
  rememberRequestsUi();
  teardownPeek();
  renderRequestsList();
  // A Delete refusal's line is judged by this GET too (the same row again,
  // the page reopened): settleDeleteError.
  const read = ++detailReads;
  try {
    const res = await fetch(`/api/requests/${id}`);
    if (!res.ok) {
      renderRequestsEmpty();
      return;
    }
    const data = await res.json();
    settleDeleteError(data.request, data.busy, read);
    renderRequestDetail(data.request, data.busy);
  } catch {
    renderRequestsEmpty();
  }
}

async function refreshSelected() {
  // This reload's number: a Delete refusal's line is judged only by a GET
  // begun after it (settleDeleteError).
  const read = ++detailReads;
  // Where the shown request sat before this reload: its neighbour takes that
  // place if it was deleted meanwhile.
  const shownBefore = requestsState.selectedId;
  const priorIndex = shownBefore ? requestsState.items.findIndex((r) => r.id === shownBefore) : -1;
  await loadRequestsList();
  if (requestsState.composing) return;
  if (!requestsState.selectedId) return;
  const id = requestsState.selectedId;
  try {
    const res = await fetch(`/api/requests/${id}`);
    if (res.status === 404 && requestsState.selectedId === id && !requestsState.composing) {
      // Deleted (5.15: here, in another tab, or its file removed): the change
      // event's GET is the evidence, so the detail never shows a ghost.
      await requestRemoved(id, id === shownBefore ? priorIndex : -1, { listLoaded: true });
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    settleDeleteError(data.request, data.busy, read);
    if (requestsState.detailId === data.request.id) {
      updateDetailParts(data.request, data.busy);
    } else {
      renderRequestDetail(data.request, data.busy);
    }
  } catch {
    // ignore
  }
}

function renderDetailHeaderHtml(req, busy) {
  const showCancel = Boolean(busy);
  const isComplete = req.status === "complete";
  const showComplete = !busy && !isComplete;
  const showRetry = !busy && req.status === "failed";
  const step = deleteUi.id === req.id ? deleteUi : null;
  const runs = (req.runs || []).length;
  const note = step?.asking
    ? `<div class="detail-delete-note">Deletes this request, its conversation and the logs of its ${runs === 1 ? "run" : `${runs} runs`} for good. Merged commits stay in git.</div>`
    : "";
  const error = step?.error
    ? `<div class="detail-action-error" role="alert" data-delete-error>${escapeHtml(step.error)}</div>`
    : "";
  return `
    <div class="detail-header-main">
      <h2 class="detail-title">${escapeHtml(req.title)}</h2>
      <div class="detail-sub">
        ${statusBadge(req.status)}
        <span class="request-kind">${escapeHtml(req.kind)}</span>
        <span>${runs} run(s)</span>
        <span>${escapeHtml(requestTimeAgo(req.updatedAt))}</span>
      </div>
      ${note}${error}
    </div>
    <div class="detail-actions">
      <button class="detail-btn ghost" data-act="peek">Agent terminal</button>
      ${showRetry ? '<button class="detail-btn primary" data-act="retry">Retry</button>' : ""}
      ${showComplete ? '<button class="detail-btn" data-act="complete">Mark complete</button>' : ""}
      ${isComplete ? '<button class="detail-btn ghost" data-act="reopen">Reopen</button>' : ""}
      ${showCancel ? '<button class="detail-btn ghost" data-act="cancel">Cancel run</button>' : ""}
      ${DELETABLE_STATUSES.has(req.status) ? deleteControlsHtml(step) : ""}
    </div>`;
}

// ---- Delete (5.15) ------------------------------------------------------------
// A finished request's Delete… asks first, in place (the Settings page's
// in-row confirm): "Delete request?" and Cancel, with Cancel focused so Enter
// backs out; Escape backs out too (client/index.js). Only the confirm sends
// DELETE /api/requests/:id, as JSON. No key deletes: the destructive verb is
// a click plus a confirm. The step lives here, not in the DOM, so a header
// re-render (a change event, a refresh) draws it as it is; another request's
// header shows none of it. A refusal's `error` keeps its `cause` and `since`
// (detailReads at the refusal), so the line goes once its cause is gone.
const DELETE_IDLE = Object.freeze({ id: null, asking: false, pending: false, error: "", cause: null, since: 0 });
let deleteUi = { ...DELETE_IDLE };
// The detail GETs begun so far (refreshSelected, selectRequest).
let detailReads = 0;
// The last header's busy flag, for a redraw of the header alone.
let detailBusy = false;

function deleteControlsHtml(step) {
  if (step?.asking || step?.pending) {
    // In flight: aria-disabled (a disabled button drops focus to <body>); the
    // click handler ignores them meanwhile.
    const busyAttr = step.pending ? ' aria-disabled="true"' : "";
    return `<span class="detail-delete-confirm" role="group" aria-label="Delete this request">
        <button type="button" class="detail-btn danger" data-act="delete-confirm"${busyAttr}>${step.pending ? "Deleting…" : "Delete request?"}</button>
        <button type="button" class="detail-btn ghost" data-act="delete-cancel"${busyAttr}>Cancel</button>
      </span>`;
  }
  return '<button type="button" class="detail-btn ghost danger" data-act="delete" title="Delete this request and its run logs (asks first)">Delete…</button>';
}

// A step for another request is dropped when the detail moves on, unless its
// DELETE is out (its answer still lands).
function dropDeleteStepUnless(id) {
  if (deleteUi.id !== id && !deleteUi.pending) deleteUi = { ...DELETE_IDLE };
}

// The header's controls are replaced wholesale; the one that held focus keeps
// it (by its data-act), or the control it turns into (the confirm's buttons
// into Delete…), else the pane itself: a re-render never drops focus to <body>.
const HEADER_FOCUS_FALLBACK = { "delete-confirm": "delete", "delete-cancel": "delete", delete: "delete-cancel" };

function renderHeaderKeepingFocus(header, req, busy) {
  const active = document.activeElement;
  const act = active && header.contains(active) ? active.dataset?.act || "" : null;
  header.innerHTML = renderDetailHeaderHtml(req, busy);
  if (act === null) return;
  const target = (act && header.querySelector(`[data-act="${act}"]`)) ||
    (HEADER_FOCUS_FALLBACK[act] && header.querySelector(`[data-act="${HEADER_FOCUS_FALLBACK[act]}"]`));
  if (target) target.focus({ preventScroll: true });
  else requestsDetailEl.focus({ preventScroll: true });
}

function redrawDetailHeader() {
  const header = requestsDetailEl.querySelector("#rqHeader");
  if (header && requestsState.detail) renderHeaderKeepingFocus(header, requestsState.detail, detailBusy);
}

function focusHeaderControl(act) {
  requestsDetailEl.querySelector(`#rqHeader [data-act="${act}"]`)?.focus({ preventScroll: true });
}

function askDeleteRequest(id) {
  if (!id || id !== requestsState.detailId || (deleteUi.id === id && (deleteUi.asking || deleteUi.pending))) return;
  if (!DELETABLE_STATUSES.has(requestsState.detail?.status)) return;
  deleteUi = { ...DELETE_IDLE, id, asking: true };
  blurRequestsList();
  redrawDetailHeader();
  // The safe default under the keyboard: Enter now cancels.
  focusHeaderControl("delete-cancel");
}

// Backs out of an open confirm (Cancel, Escape); false when none is open.
export function cancelRequestDelete() {
  if (!deleteUi.asking || deleteUi.pending || deleteUi.id !== requestsState.detailId) return false;
  deleteUi = { ...DELETE_IDLE };
  redrawDetailHeader();
  focusHeaderControl("delete");
  return true;
}

async function sendRequestDelete(id) {
  try {
    // JSON only (the server's 415 otherwise): a body-less request is not JSON.
    const res = await fetch(`/api/requests/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const type = res.headers.get("content-type") || "";
    const body = /\bjson\b/i.test(type) ? await res.json().catch(() => null) : null;
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

const DELETE_BUSY_TEXT = {
  "merge-queue": "Its merge is still running or waiting in the queue: delete it once the merge is done.",
  "run-active": "Its agent is still running: cancel the run (or let it end), then delete it.",
};

// The DELETE's answer -> {removed} or {error}. A JSON 404 with its code is
// the 5.15 server's "no such request": already gone, so it counts as removed.
// A 404 without one (express's HTML "Cannot DELETE") or a 405 is a server
// from before the route.
function deleteOutcome({ status, body }) {
  if (status === 200 && body?.ok !== false) return { removed: true };
  if (status === 404 && body?.code === "request-not-found") return { removed: true };
  if (status === 404 || status === 405) return { error: "Deleting a request is not supported by this server (restart it to update)." };
  if (status === 0) return { error: "Couldn't reach the server. Try again." };
  if (status === 409 && body?.code === "request-busy") return { error: deleteBusyText(body) };
  if (status === 503 && body?.error?.code === "plugin_disabled") return { error: "The requests console is not running on this server." };
  const text = typeof body?.error === "string" && body.error ? body.error : `Couldn't delete the request (HTTP ${status}).`;
  return { error: text };
}

// A 409 request-busy's line: an unfinished status, or a run or merge still
// going.
function deleteBusyText(body) {
  if (body.reason === "status") {
    const label = REQUEST_STATUS_LABEL[body.status] || body.status || "not finished";
    return `Only a finished request (shipped, followed up, failed or complete) can be deleted; this one is ${label}.`;
  }
  return DELETE_BUSY_TEXT[body.reason] || (typeof body.error === "string" && body.error) || "This request is busy.";
}

async function confirmDeleteRequest(id) {
  if (!id || deleteUi.id !== id || !deleteUi.asking || deleteUi.pending) return;
  deleteUi = { ...DELETE_IDLE, id, pending: true };
  redrawDetailHeader();
  const priorIndex = requestsState.items.findIndex((r) => r.id === id);
  const answer = await sendRequestDelete(id);
  const outcome = deleteOutcome(answer);
  if (outcome.removed) {
    deleteUi = { ...DELETE_IDLE };
    setComposerDraft(id, "");
    await requestRemoved(id, priorIndex);
    return;
  }
  deleteUi = { ...DELETE_IDLE, id, error: outcome.error, cause: refusalCause(answer), since: detailReads };
  if (requestsState.detailId === id) redrawDetailHeader();
  // A refusal's status may have moved on (reopened elsewhere): show it now.
  if (answer.status === 409 && requestsState.open) refreshSelected();
}

// What a refusal's line says holds: a 409's status (the server's, else the
// one shown) and, for a run or a merge in progress, that the request is busy;
// any other refusal (unreachable, an older server, the console off, an
// error) is about the server's answer, not the request.
function refusalCause({ status, body }) {
  const shown = requestsState.detail?.status ?? null;
  if (status !== 409) return { kind: "server", status: shown };
  return { kind: body?.reason === "status" ? "status" : "busy", status: typeof body?.status === "string" ? body.status : shown };
}

// A refusal's line stays only while its cause holds, judged by a GET begun
// after it (`read` > `since`): it goes when the status moved on, when a busy
// refusal's request is no longer busy, and for a server refusal as soon as
// the server answers that GET. Clicking Delete… again clears it too.
function settleDeleteError(req, busy, read) {
  const step = deleteUi;
  if (step.id !== req.id || !step.error || step.asking || step.pending || !step.cause || read <= step.since) return;
  const { kind, status } = step.cause;
  if (kind === "server" || req.status !== status || (kind === "busy" && !busy)) deleteUi = { ...DELETE_IDLE };
}

// A request left the server (deleted here or elsewhere): it leaves the list
// and, while it is the one shown, its neighbour takes its place (the row that
// slid into its slot, else the one above: markComplete's rule), or the empty
// state. Focus that was in the detail pane stays in the pane.
async function requestRemoved(id, priorIndex, { listLoaded = false } = {}) {
  const hadFocus = requestsDetailEl.contains(document.activeElement);
  if (!listLoaded) await loadRequestsList();
  if (requestsState.selectedId !== id || requestsState.composing) return;
  teardownPeek();
  const items = requestsState.items.filter((r) => r.id !== id);
  const next = items.length ? items[Math.min(Math.max(priorIndex, 0), items.length - 1)] : null;
  if (next) {
    await selectRequest(next.id);
  } else {
    requestsState.selectedId = null;
    requestsState.detail = null;
    rememberRequestsUi();
    renderRequestsList();
    renderRequestsEmpty();
  }
  const active = document.activeElement;
  if (hadFocus && requestsState.open && (!active || active === document.body)) {
    requestsDetailEl.focus({ preventScroll: true });
  }
}

function renderThreadMsg(entry, req) {
  const who = entry.role === "user" ? "You" : entry.role === "agent" ? "Agent" : "System";
  const kindClass = entry.meta?.kind ? ` ${entry.meta.kind}` : "";
  let meta = "";
  if (entry.meta?.commits?.length) {
    const commits = entry.meta.commits.map((c) => escapeHtml(c.slice(0, 8))).join(", ");
    const files = entry.meta.filesTouched?.length
      ? ` · ${entry.meta.filesTouched.map(escapeHtml).join(", ")}`
      : "";
    meta = `<div class="thread-meta">${commits}${files}</div>`;
  }
  let action = "";
  if (entry.meta?.kind === "merged") {
    // Once shipped, offer the action needed to actually see it — but only while
    // it's still pending. The CTA must vanish the moment the change is live, or
    // it's just confusing.
    //   - Server change: live once the server has restarted, which clears the
    //     request-level needsRestart flag (see clearPendingRestartsOnBoot).
    //   - Frontend change: live for this page once it's running code newer than
    //     the merge — i.e. the page was (re)loaded after the merge happened.
    //     So a reload makes its own "Reload page" button disappear.
    const mergedAt = Date.parse(entry.at);
    if (entry.meta.needsRestart) {
      if (req?.needsRestart) action = restartActionHtml();
    } else if (Number.isFinite(mergedAt) && mergedAt > PAGE_LOADED_AT) {
      action = `<div class="thread-action">
          <button class="detail-btn primary" data-act="reload">Reload page</button>
          <span class="thread-action-note">Reloads this page to load the new frontend code. Nothing else is affected.</span>
        </div>`;
    }
  }
  const ts = requestTimestamp(entry.at);
  const time = ts.short
    ? `<time class="thread-time" title="${escapeHtml(ts.full)}">${escapeHtml(ts.short)}</time>`
    : "";
  return `<div class="thread-msg ${entry.role}${kindClass}"><span class="thread-who">${who}${time}</span>${escapeHtml(
    entry.text,
  )}${meta}${action}</div>`;
}

function composerPlaceholder(req) {
  if (req.status === "clarifying") return "Answer the agent's question…";
  if (
    req.status === "implementing" ||
    req.status === "queued" ||
    req.status === "follow-up" ||
    req.status === "merging"
  )
    return "Agent is working… a message here informs its next run.";
  return "Ask a follow-up or request a change… (Enter to send, Shift+Enter for newline)";
}

function renderRequestDetail(req, busy) {
  requestsState.detailId = req.id;
  requestsState.detail = req;
  requestsDetailEl.innerHTML = `
    <div class="detail-header" id="rqHeader"></div>
    <div class="detail-thread" id="rqThread"></div>
    <div class="detail-peek" id="rqPeek">
      <div class="detail-peek-bar">
        <span>agent terminal — read-only stream</span>
        <button data-act="peek-close" title="Close">✕</button>
      </div>
      <div class="detail-peek-host" id="rqPeekHost"></div>
    </div>
    <div class="detail-composer">
      <textarea id="rqComposer" rows="1"></textarea>
      <button class="detail-btn primary" data-act="send">Send</button>
    </div>`;
  updateDetailParts(req, busy);
  // Restore any half-typed follow-up for this request so it survives a refresh.
  const composer = requestsDetailEl.querySelector("#rqComposer");
  const draft = getComposerDraft(req.id);
  if (composer && draft) {
    composer.value = draft;
    composer.style.height = "auto";
    composer.style.height = `${Math.min(160, composer.scrollHeight)}px`;
  }
  wireDetailEvents();
}

function updateDetailParts(req, busy) {
  requestsState.detail = req;
  detailBusy = Boolean(busy);
  // A confirm for a request that is no longer finished (reopened elsewhere)
  // closes; a DELETE already out still lands.
  if (deleteUi.id === req.id && deleteUi.asking && !DELETABLE_STATUSES.has(req.status)) deleteUi = { ...DELETE_IDLE };
  const header = requestsDetailEl.querySelector("#rqHeader");
  const thread = requestsDetailEl.querySelector("#rqThread");
  const composer = requestsDetailEl.querySelector("#rqComposer");
  if (header) renderHeaderKeepingFocus(header, req, busy);
  if (thread) {
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
    thread.innerHTML = (req.thread || []).map((entry) => renderThreadMsg(entry, req)).join("");
    if (atBottom) thread.scrollTop = thread.scrollHeight;
  }
  if (composer) composer.placeholder = composerPlaceholder(req);
  // keep the list badge in sync without a full reload race
  renderRequestsList();
}

function wireDetailEvents() {
  const ta = requestsDetailEl.querySelector("#rqComposer");
  if (ta) {
    ta.addEventListener("focus", blurRequestsList);
    ta.addEventListener("input", () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
      setComposerDraft(requestsState.detailId, ta.value);
    });
    ta.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        sendComposer(requestsState.detailId);
      }
    });
  }
}

export function focusComposer() {
  const ta = requestsDetailEl.querySelector("#rqComposer");
  if (!ta) return;
  blurRequestsList();
  ta.focus();
  const end = ta.value.length;
  ta.setSelectionRange(end, end);
}

async function sendComposer(id) {
  const ta = requestsDetailEl.querySelector("#rqComposer");
  if (!ta || !id) return;
  const text = ta.value.trim();
  if (!text) return;
  ta.value = "";
  ta.style.height = "auto";
  setComposerDraft(id, "");
  try {
    await fetch(`/api/requests/${id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    await refreshSelected();
  } catch {
    requestToast("Could not send message.");
  }
}

// A JSON POST (apiFetch sends {}, 4.5a) the server answered, whatever its
// status: only a failure to reach it throws.
async function postAnswered(url) {
  try {
    await apiFetch(url, { method: "POST" });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status === 0) throw error;
  }
}

async function cancelRequest(id) {
  if (!id) return;
  try {
    await postAnswered(`/api/requests/${id}/cancel`);
  } catch {}
  await refreshSelected();
}

async function retryRequest(id) {
  if (!id) return;
  try {
    await postAnswered(`/api/requests/${id}/retry`);
    await refreshSelected();
  } catch {
    requestToast("Could not retry.");
  }
}

export async function markComplete(id, complete) {
  if (!id) return;
  // When completing the request the cursor is on, keep that list position so the
  // next active request slides up into view (auto-displaying the next task)
  // instead of the cursor following the completed item down into the Completed
  // section. Completing only moves the item (count is unchanged), so the old
  // index still points at a valid row afterward.
  const keepPosition = complete && id === requestsState.selectedId;
  const priorIndex = keepPosition
    ? requestsState.items.findIndex((r) => r.id === id)
    : -1;
  try {
    await fetch(`/api/requests/${id}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ complete }),
    });
    if (priorIndex >= 0) {
      await loadRequestsList();
      const items = requestsState.items;
      if (items.length) {
        // Active requests sit above the Completed section. Keep the cursor on the
        // active request that slid up into priorIndex; but if we just completed
        // the last active one, priorIndex now lands on the just-completed item at
        // the top of Completed — clamp up to the last remaining active request so
        // the cursor moves up to the next uncompleted task. With no active
        // requests left, fall through to the top item.
        const activeCount = items.filter((r) => !isRequestComplete(r)).length;
        const targetIndex =
          activeCount > 0 ? Math.min(priorIndex, activeCount - 1) : 0;
        const next = items[Math.min(targetIndex, items.length - 1)];
        await selectRequest(next.id);
        scrollSelectedRequestIntoView();
      } else {
        renderRequestsEmpty();
      }
    } else {
      await refreshSelected();
    }
  } catch {
    requestToast(complete ? "Could not mark complete." : "Could not reopen.");
  }
}

// The Restart button's state lives here, not in its DOM: a thread re-render
// mid-restart (an SSE change, a refresh) must redraw it as it is. A refusal's
// detail stays under the button until the next attempt.
const RESTART_IDLE = { busy: false, label: "Restart server" };
let restartUi = { ...RESTART_IDLE, error: "" };
// Generation fence: a newer click supersedes an older one's wait.
let restartGeneration = 0;

// The Settings page's restart bar (settings-page.js) draws its button from
// this, so a re-render there shows the flow as it is.
export function restartButtonState() {
  return { ...restartUi };
}

function restartActionHtml() {
  const error = restartUi.error
    ? `<pre class="thread-action-error">${escapeHtml(restartUi.error)}</pre>`
    : "";
  return `<div class="thread-action" data-restart-action>
          <button class="detail-btn warn" data-act="restart"${restartUi.busy ? " disabled" : ""}>${escapeHtml(restartUi.label)}</button>
          <span class="thread-action-note">Checks the merged code still loads, then restarts the live server to apply the server-side change. Your terminals reconnect automatically; this page reloads only if its own code changed.</span>
          ${error}
        </div>`;
}

function setRestartUi(next) {
  restartUi = { ...restartUi, ...next };
  // Patched in place (not re-rendered) so the thread keeps its scroll position.
  // Every host on the page: the thread's and the Settings page's (2.10).
  for (const host of document.querySelectorAll("[data-restart-action]")) {
    const button = host.querySelector('[data-act="restart"]');
    if (button) {
      button.disabled = restartUi.busy;
      button.textContent = restartUi.label;
    }
    host.querySelector(".thread-action-error")?.remove();
    if (restartUi.error) {
      const pre = document.createElement("pre");
      pre.className = "thread-action-error";
      pre.textContent = restartUi.error;
      host.append(pre);
    }
  }
}

async function fetchCurrentBootId() {
  try {
    const res = await fetch("/api/config", { cache: "no-store", signal: AbortSignal.timeout(3000) });
    const body = res.ok ? await res.json() : null;
    return typeof body?.bootId === "string" ? body.bootId : null;
  } catch {
    return null;
  }
}

// The Restart button's flow; settings-page.js's "restart to apply" bar runs it
// too, through index.js's `server-restart` service (its host carries
// data-restart-action, so setRestartUi patches it). Bracketed by
// setButtonRestartPending (core/restart-reload.js), with the boot it ended on,
// so the stale-FE banner (update-banner.js) leaves that restart to it.
export async function restartServer() {
  if (restartUi.busy) return;
  setButtonRestartPending(true);
  let endedOn = null;
  try {
    endedOn = await runRestartFlow();
  } finally {
    setButtonRestartPending(false, { bootId: endedOn });
  }
}

// Resolves with the boot id the wait found (null when none answered or the
// flow stopped earlier).
async function runRestartFlow() {
  const generation = ++restartGeneration;
  setRestartUi({ busy: true, label: "Checking…", error: "" });
  // The serving process's id, in case the POST gives no usable answer.
  const bootIdBefore = await fetchCurrentBootId();
  // Its refusals come back as 200 bodies; a body under any other status is
  // read too (a JSON {} is sent: old servers ignore it, 4.5a).
  let data = null;
  try {
    data = await apiFetch("/api/server/restart", { method: "POST" });
  } catch (error) {
    data = error instanceof ApiError ? error.body : null;
  }
  if (generation !== restartGeneration) return null;
  if (data?.skipped) {
    // Not this server's to restart: not the primary, or (`unsupported`) a
    // primary launchd does not run under its service label. The reason names
    // the way to restart; an unsupported one also stays under the button. A
    // server from before `unsupported` never sends it.
    requestToast(data.reason || "Restart not applicable here.");
    setRestartUi({ ...RESTART_IDLE, error: data.unsupported ? String(data.reason || "") : "" });
    return null;
  }
  if (data?.ok === false && (data.code === undefined || data.code === "preflight_failed")) {
    // The preflight refused: nothing restarted, so there is nothing to wait for.
    // A server from before the remedy field sends none, one from before 4.5b
    // no code; any other refusal (a restart already draining) waits below.
    requestToast(`Restart refused: the ${data.check || "preflight"} check failed.`);
    const lines = [data.error || "Preflight failed.", data.detail, data.remedy && `Remedy: ${data.remedy}`];
    setRestartUi({ ...RESTART_IDLE, error: lines.filter(Boolean).join("\n").trim() });
    return null;
  }
  // Wait out the process that accepted the restart (its id comes back with the
  // answer), never the page-load id: that one is stale after any restart this
  // page survived. Without an answer a restart may still be underway.
  const baselineBootId =
    typeof data?.bootId === "string" ? data.bootId : bootIdBefore ?? pinnedPageConfig()?.bootId ?? null;
  setRestartUi({ label: "Restarting…" });
  requestToast("Server restarting…");
  let slowToast = null;
  let slowFired = false;
  const result = await waitForNewBoot({
    baselineBootId,
    isCancelled: () => generation !== restartGeneration,
    onSlow: ({ oldServerAnswering }) => {
      slowFired = true;
      setRestartUi(RESTART_IDLE);
      slowToast = showNotification({
        title: oldServerAnswering ? "Server did not restart" : "Server has not come back",
        body: oldServerAnswering
          ? "Still running its previous boot after 30s."
          : "No answer after 30s; still waiting for it.",
        kind: "work",
        sticky: true,
        actions: [{ label: "Dismiss" }],
      });
    },
  });
  if (slowToast) dismissToast(slowToast);
  if (generation !== restartGeneration) return null;
  const outcome = restartWaitOutcome(result, { pageConfig: pinnedPageConfig(), slowFired });
  if (outcome === "cancelled") return null;
  const endedOn = typeof result.config?.bootId === "string" ? result.config.bootId : null;
  if (outcome === "reload") {
    requestToast("Server restarted. Reloading for the new page code…");
    window.location.reload();
    return endedOn;
  }
  setRestartUi(RESTART_IDLE);
  if (outcome === "gave-up") {
    // The slow toast is replaced, never just removed: a crash loop (an error in
    // server.js's body passes the preflight) must keep a loud signal.
    showNotification({
      title: result.oldServerAnswering ? "Server did not restart" : "Server has not come back",
      body: "Stopped waiting for it. See the service log (scripts/service.sh logs) or run scripts/server.sh restart.",
      kind: "work",
      sticky: true,
      actions: [{ label: "Dismiss" }],
    });
    return null;
  }
  if (outcome === "offer-reload") {
    showNotification({
      title: "Server restarted",
      body: "This page's code changed. Reload to use it.",
      kind: "work",
      sticky: true,
      actions: [{ label: "Reload", primary: true, onClick: () => window.location.reload() }, { label: "Later" }],
    });
  } else {
    requestToast("Server restarted.");
  }
  // The peek's stream died with the old process and has no reconnect of its own.
  const peekEl = requestsDetailEl.querySelector("#rqPeek");
  if (requestsState.peek && peekEl?.classList.contains("open")) openPeek(requestsState.peek.requestId);
  if (requestsState.open) refreshSelected();
  return endedOn;
}

function reloadPage(btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Reloading…";
  }
  window.location.reload();
}

function togglePeek(id) {
  const peekEl = requestsDetailEl.querySelector("#rqPeek");
  if (!peekEl) return;
  if (requestsState.peek?.requestId === id && peekEl.classList.contains("open")) {
    closePeek();
  } else {
    openPeek(id);
  }
}

function openPeek(id) {
  closePeek();
  const peekEl = requestsDetailEl.querySelector("#rqPeek");
  const host = requestsDetailEl.querySelector("#rqPeekHost");
  if (!peekEl || !host) return;
  peekEl.classList.add("open");
  const term = new Terminal({
    convertEol: false,
    disableStdin: true,
    cursorBlink: false,
    cursorStyle: "bar",
    fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, monospace',
    fontSize: terminalFontSize(),
    // The workspace terminals' depth: /api/config terminalScrollback (5.20a;
    // 50000 from a server without the field).
    scrollback: workspaceSlice.get().config?.terminalScrollback ?? 50000,
    theme: buildTerminalTheme(),
    linkHandler: xtermLinkHandler,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  neutralizeXtermRenderStalls(term); // after open() — same stall class as the workspace terminals
  requestAnimationFrame(() => {
    try {
      fit.fit();
    } catch {}
  });
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${proto}://${window.location.host}/api/requests/${id}/stream`);
  // Force a full-viewport repaint after each parsed chunk (rAF-coalesced),
  // mirroring the workspace terminals: the peek host sits inside the same
  // counter-zoomed subtree, so it inherits the same "buffer right, paint
  // stale" failure modes.
  let refreshFrame = null;
  const scheduleRefresh = () => {
    if (refreshFrame || requestsState.peek?.term !== term) return;
    refreshFrame = requestAnimationFrame(() => {
      refreshFrame = null;
      // Re-check: closePeek can dispose this term between queueing and firing.
      if (requestsState.peek?.term !== term) return;
      try {
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch {}
    });
  };
  socket.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === "data") term.write(message.data, scheduleRefresh);
    } catch {}
  };
  requestsState.peek = { term, fit, socket, requestId: id };
}

function closePeek() {
  const peekEl = requestsDetailEl?.querySelector("#rqPeek");
  if (peekEl) peekEl.classList.remove("open");
  if (requestsState.peek) {
    try {
      requestsState.peek.socket.close();
    } catch {}
    try {
      requestsState.peek.term.dispose();
    } catch {}
    requestsState.peek = null;
  }
}

function teardownPeek() {
  closePeek();
}

export function renderNewRequestForm(initialKind) {
  dropDeleteStepUnless(null);
  requestsState.composing = true;
  requestsState.selectedId = null;
  requestsState.detailId = null;
  rememberRequestsUi();
  blurRequestsList();
  teardownPeek();
  renderRequestsList();
  // Restore a half-typed request so it survives a refresh; an explicit kind
  // (the ,y / ,u shortcuts) still wins over the draft's.
  const draft = getNewRequestDraft() || {};
  let kind = (initialKind || draft.kind) === "bug" ? "bug" : "feature";
  requestsDetailEl.innerHTML = `
    <form class="new-request-form" id="rqForm">
      <h2>New request</h2>
      <div class="kind-toggle" id="rqKind">
        <button type="button" data-kind="feature" class="${kind === "feature" ? "active" : ""}">✦ Feature</button>
        <button type="button" data-kind="bug" class="${kind === "bug" ? "active" : ""}">⚠ Bug</button>
      </div>
      <label>Title
        <input type="text" id="rqTitle" placeholder="Short summary" autocomplete="off" spellcheck="false" value="${escapeHtml(draft.title || "")}" />
      </label>
      <label>Description
        <textarea id="rqBody" placeholder="What do you want changed? Be as specific as helps — the agent will ask if it needs a decision.">${escapeHtml(draft.body || "")}</textarea>
      </label>
      <div class="new-request-actions">
        <button type="button" class="detail-btn ghost" data-act="cancel-new">Cancel</button>
        <button type="submit" class="detail-btn primary">Create &amp; run</button>
      </div>
    </form>`;
  const form = requestsDetailEl.querySelector("#rqForm");
  const kindEl = requestsDetailEl.querySelector("#rqKind");
  const titleEl = form.querySelector("#rqTitle");
  const bodyEl = form.querySelector("#rqBody");
  const saveDraft = () =>
    setNewRequestDraft({ title: titleEl.value, body: bodyEl.value, kind });
  kindEl.addEventListener("click", (event) => {
    const b = event.target.closest("[data-kind]");
    if (!b) return;
    kind = b.dataset.kind;
    kindEl.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    saveDraft();
  });
  titleEl.addEventListener("input", saveDraft);
  bodyEl.addEventListener("input", saveDraft);
  form.querySelector('[data-act="cancel-new"]').addEventListener("click", () => {
    requestsState.composing = false;
    setNewRequestDraft(null);
    if (requestsState.items[0]) selectRequest(requestsState.items[0].id);
    else {
      rememberRequestsUi();
      renderRequestsEmpty();
    }
  });
  bodyEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = titleEl.value.trim();
    const body = bodyEl.value.trim();
    if (!title) {
      titleEl.focus();
      return;
    }
    try {
      const res = await fetch("/api/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, body, kind }),
      });
      const data = await res.json();
      requestsState.composing = false;
      setNewRequestDraft(null);
      await loadRequestsList();
      if (data.request?.id) selectRequest(data.request.id);
    } catch {
      requestToast("Could not create request.");
    }
  });
  titleEl.focus();
}

// Statuses that mean the request's change landed on main. A request can ship
// more than once (followups), and a server-side change ships as "needs-restart"
// (merged, pending a restart) — all three count as shipped.
const SHIPPED_STATUSES = new Set(["merged", "followed-up", "needs-restart"]);

// Last seen status per request id; null until the first poll establishes a
// baseline so we don't toast every already-shipped request on page load.
let requestShipBaseline = null;

let shipCheckInFlight = false;

let shipCheckPending = false;

// Fired on every request "change" event (panel open or not). Diffs each
// request's status against the baseline and toasts the ones that just shipped.
async function checkRequestShipments() {
  if (shipCheckInFlight) {
    shipCheckPending = true;
    return;
  }
  shipCheckInFlight = true;
  try {
    const res = await fetch("/api/requests");
    const data = await res.json();
    const items = Array.isArray(data.requests) ? data.requests : [];
    const previous = requestShipBaseline;
    requestShipBaseline = new Map(items.map((r) => [r.id, r.status]));
    if (previous) {
      for (const r of items) {
        const prevStatus = previous.get(r.id) || "";
        if (
          SHIPPED_STATUSES.has(r.status) &&
          !SHIPPED_STATUSES.has(prevStatus) &&
          // Reopening a completed request restores it to its prior (often
          // shipped) status — that's not a fresh ship, so don't toast it.
          prevStatus !== "complete"
        ) {
          showNotification({
            title: "Request shipped",
            body: r.title,
            kind: "ship",
            onActivate: () => openRequestToView(r.id),
          });
          // Glow the toggle so a finished request is visible even with the panel
          // closed. Opening the panel clears it (switch-to-clear, like the tabs).
          if (!requestsState.open) requestsToggleEl.classList.add("has-shipped");
        }
        // A request that just FAILED gets a red outline on the toggle so it's
        // visible with the panel closed (cleared on open, like the ship glow).
        // Guarded on a real transition into "failed" so old failures already in
        // the list don't re-flag on every poll.
        if (r.status === "failed" && prevStatus !== "failed" && prevStatus !== "complete") {
          if (!requestsState.open) requestsToggleEl.classList.add("has-failed");
        }
      }
    }
  } catch {
    // best-effort; the next change event retries
  } finally {
    shipCheckInFlight = false;
    if (shipCheckPending) {
      shipCheckPending = false;
      checkRequestShipments();
    }
  }
}

// One change: a request moved (the stream's `change`, the topic's publish).
function requestEventsChanged() {
  checkRequestShipments();
  if (requestsState.open) refreshSelected();
}

// A reconnect means the server likely just restarted — pull fresh state so a
// stale "Restart to ship" clears itself without waiting for a manual refresh.
function requestEventsReconnected() {
  if (requestEventsSyncedOnce && requestsState.open) refreshSelected();
  requestEventsSyncedOnce = true;
}

// Always-on once connected: the panel's open/close no longer tears this down, so
// "Request shipped" toasts fire even while the requests view is closed. With
// the events socket the `requests` topic carries the changes and no
// EventSource opens (each tab's stream held one of the 6 HTTP/1.1 slots per
// host); its full marker (each subscribe: page load, reconnect, resync after a
// gap) is the stream's open + `connected`. A server that does not offer the
// topic (an older one behind a newer page, or a restart without the plugin)
// gets the EventSource until a later `ready` offers it again. While the
// socket is down nothing streams: its reconnect's marker runs the resync.
function connectRequestEvents() {
  if (requestsState.events || requestsState.topic) return;
  const topic = { up: false, offered: null };
  const subscribed = requestEvents?.subscribe({
    onFrame(frame) {
      if (frame.full !== true) {
        requestEventsChanged();
        return;
      }
      requestEventsReconnected();
      checkRequestShipments();
    },
    onLink(up) {
      topic.up = up;
    },
    onOffer(offered) {
      topic.offered = offered;
      if (offered) closeRequestEventStream();
      else openRequestEventStream();
    },
  });
  if (subscribed === true) requestsState.topic = topic;
  else openRequestEventStream();
}

function openRequestEventStream() {
  if (requestsState.events) return;
  try {
    const es = new EventSource("/api/requests/events");
    es.addEventListener("change", requestEventsChanged);
    // Seed the shipped-status baseline on connect (and after a reconnect).
    es.addEventListener("connected", () => {
      checkRequestShipments();
    });
    es.addEventListener("open", requestEventsReconnected);
    requestsState.events = es;
  } catch {
    // EventSource unsupported — list still refreshes on actions
  }
}

function closeRequestEventStream() {
  requestsState.events?.close();
  requestsState.events = null;
}

function renderRequestsSearchResults(results, selectedIndex) {
  requestsSearchResultsEl.innerHTML = "";
  const fragment = document.createDocumentFragment();
  const query = requestsState.query.trim();

  results.forEach((hit, index) => {
    const r = hit.request;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result";
    button.tabIndex = 0;
    if (index === selectedIndex) button.classList.add("selected");

    const title = document.createElement("span");
    title.className = "search-result-title";
    title.textContent = r.title || "(untitled)";

    const meta = document.createElement("span");
    meta.className = "search-result-path";
    meta.textContent = [
      r.kind,
      REQUEST_STATUS_LABEL[r.status] || r.status,
      requestTimeAgo(r.updatedAt),
    ]
      .filter(Boolean)
      .join(" · ");

    button.append(title, meta);

    const excerpt = requestSearchExcerpt(r.body, hit.match === "body" ? query : "");
    if (excerpt) {
      const excerptEl = document.createElement("span");
      excerptEl.className = "search-result-excerpt";
      excerptEl.textContent = excerpt;
      button.append(excerptEl);
    }

    button.addEventListener("click", () => {
      requestsSearch.setSelected(index);
      requestsSearch.choose();
    });
    fragment.append(button);
  });

  if (!results.length) {
    const empty = document.createElement("div");
    empty.className = "search-empty";
    empty.textContent = query ? "No matching requests" : "Type to search requests";
    fragment.append(empty);
  }

  requestsSearchResultsEl.append(fragment);
  requestsSearchResultsEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
}

const requestsSearch = createSearchOverlay({
  overlayEl: requestsSearchOverlayEl,
  inputEl: requestsSearchInputEl,
  search: (query) => {
    requestsState.query = query;
    return searchRequestItems(query);
  },
  render: renderRequestsSearchResults,
  onChoose: (hit) => {
    if (!hit) return;
    requestsSearch.close();
    selectRequest(hit.request.id);
  },
  keyOf: normalizedKey,
  showQuery: () => requestsState.query || "",
  focusSelect: true,
  // Drop focus from the (now hidden) input so the requests view's own keys work
  // again. The query is kept so reopening the search resumes where it left off.
  onClose: () => {
    if (document.activeElement === requestsSearchInputEl) requestsSearchInputEl.blur();
  },
});

export function showRequestsSearch() {
  if (!requestsState.open) return;
  requestsSearch.show();
}

// Rank requests against the query. Matching is fuzzy: the query is split into
// words, and every word must appear somewhere in the request (title, body, or
// kind/status) — but the words don't have to be adjacent or in order. Title
// hits weigh the most, so requests whose title covers more of the words rank
// first; ties keep the list's recency order (sort is stable).
function searchRequestItems(rawQuery) {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const hits = [];
  for (const r of requestsState.items) {
    const title = (r.title || "").toLowerCase();
    const body = (r.body || "").toLowerCase();
    const meta = `${r.kind || ""} ${REQUEST_STATUS_LABEL[r.status] || r.status || ""}`
      .toLowerCase();
    let score = 0;
    let usedBody = false;
    let usedMeta = false;
    let missed = false;
    for (const token of tokens) {
      if (title.includes(token)) {
        score += 4;
      } else if (body.includes(token)) {
        score += 2;
        usedBody = true;
      } else if (meta.includes(token)) {
        score += 1;
        usedMeta = true;
      } else {
        missed = true;
        break;
      }
    }
    if (missed) continue;
    hits.push({ request: r, match: usedBody ? "body" : usedMeta ? "meta" : "title", score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits;
}

function requestSearchExcerpt(body, rawQuery) {
  const text = (body || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  // Center the excerpt on the earliest query word found in the body — with
  // fuzzy multi-word queries there's no single phrase to look for.
  const lower = text.toLowerCase();
  let idx = -1;
  let matchLength = 0;
  for (const token of rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = lower.indexOf(token);
    if (at >= 0 && (idx < 0 || at < idx)) {
      idx = at;
      matchLength = token.length;
    }
  }
  if (idx < 0) return text.length > 140 ? `${text.slice(0, 140)} …` : text;
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + matchLength + 90);
  return (
    (start > 0 ? "… " : "") + text.slice(start, end) + (end < text.length ? " …" : "")
  );
}

requestsToggleEl.addEventListener("click", toggleRequestsView);

window.addEventListener("top-level-view:open", (event) => {
  if (event.detail?.view !== "requests" && requestsState.open) closeRequestsView();
});

// uiscale.js emits `ui-scale:changed` instead of reaching down into this module
// (breaks the uiscale → requests up-edge; pinned by probe-fe-layering). Reshape
// the peek terminal's xterm fontSize + refit, matching the workspace terminals.
window.addEventListener("ui-scale:changed", (event) => {
  const { fontSize } = event.detail;
  const peek = requestsState.peek;
  if (peek?.term && peek.term.options.fontSize !== fontSize) {
    peek.term.options.fontSize = fontSize;
    try {
      peek.fit.fit();
    } catch {}
  }
});

newRequestButtonEl.addEventListener("click", () => renderNewRequestForm());

requestsListEl.addEventListener("click", (event) => {
  const item = event.target.closest(".request-item");
  if (item) selectRequest(item.dataset.id);
});

// input / keydown / backdrop-click are wired by createSearchOverlay above.

// Focusable-but-not-tab-stop, both panes: Tab can hand a pane focus even when
// it holds no text field.
requestsListEl.tabIndex = -1;
requestsDetailEl.tabIndex = -1;

// Remember the field the caret was last in so Tab back into the pane resumes
// there. Clicks count too, not just Tab moves.
requestsDetailEl.addEventListener("focusin", (event) => {
  const id = event.target?.id;
  if (id === "rqComposer" || id === "rqTitle" || id === "rqBody") {
    requestsState.detailFieldId = id;
  }
});

requestsDetailEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  const id = requestsState.detailId;
  if (act === "peek") togglePeek(id);
  else if (act === "peek-close") closePeek();
  else if (act === "restart") restartServer();
  else if (act === "reload") reloadPage(btn);
  else if (act === "complete") markComplete(id, true);
  else if (act === "reopen") markComplete(id, false);
  else if (act === "retry") retryRequest(id);
  else if (act === "cancel") cancelRequest(id);
  else if (act === "send") sendComposer(id);
  else if (act === "delete") askDeleteRequest(id);
  else if (act === "delete-confirm") void confirmDeleteRequest(id);
  else if (act === "delete-cancel") cancelRequestDelete();
});
