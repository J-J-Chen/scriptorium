// reviews-settings.js — the Reviews settings modal (workspace-config style).
// Opened from the queue's gear and the Reviews page. Edits the first prompt,
// the repository → folder map, the verdict phrases and the launch add-ons
// (PATCH /api/pr-reviews/settings, only the fields that changed), shows the
// agent the sessions run with (read-only), and offers the one-time removal of
// the old Auto review's leftover checkouts.
//
// Keys: handleGlobalKeydown routes every key here while the modal is open
// (no listener on the modal itself). Escape closes one layer, Tab stays inside
// the dialog, Enter in a field saves, ⌘/Ctrl+Enter saves from the prompt too.

import { workspaceSlice } from "/js/core/state.js";
import { escapeHtml } from "/js/core/util.js";
import {
  getCleanup,
  getReviewsSnapshot,
  onReviewsSnapshot,
  patchReviewSettings,
  ReviewsApiError,
  runCleanup,
  setReviewsPollActive,
} from "./reviews-api.js";

const settingsEl = document.querySelector("#reviewsSettings");
const panelEl = document.querySelector("#reviewsSettingsPanel");
const formEl = document.querySelector("#reviewsSettingsForm");
const closeEl = document.querySelector("#reviewsSettingsClose");
const cancelEl = document.querySelector("#reviewsSettingsCancel");
const saveEl = document.querySelector("#reviewsSettingsSave");
const errorEl = document.querySelector("#reviewsSettingsError");

const VERDICT_ROWS = [
  ["approve", "Approve"],
  ["approveWithFindings", "Approve with findings"],
  ["postFindings", "Post findings"],
  ["reReview", "Re-review"],
];
const REPOSITORY_PATTERN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/u;
const MAX_ADD_ONS = 12;
const SKIP_REASONS = {
  "in-use": "still open in a session",
  dirty: "has uncommitted changes",
  "not-a-worktree": "not a git worktree",
  "git-failed": "git failed",
};

let open = false;
let original = null; // the saved values the draft started from
let draft = null; // what the form shows now
let saving = false;
let addingAddOn = false;
let cleanup = { status: "idle", list: null, result: null, error: "" };
let cleanupGeneration = 0;
let focusBeforeOpen = null;
let pointerDownOnBackdrop = false;
let wired = false;

const esc = (value) => escapeHtml(value ?? "");

function valuesFrom(snap) {
  const settings = snap?.settings || {};
  const preferences = snap?.preferences || {};
  return {
    prompt: typeof settings.prompt === "string" ? settings.prompt : "",
    repositories: (Array.isArray(settings.repositories) ? settings.repositories : [])
      .map((row) => ({ repository: String(row.repository || ""), path: String(row.path || ""), isNew: false })),
    verdictPhrases: Object.fromEntries(VERDICT_ROWS.map(([kind]) => [kind, String(preferences.verdictPhrases?.[kind] || "")])),
    addOns: (Array.isArray(preferences.addOns) ? preferences.addOns : [])
      .map((addOn) => ({ id: addOn.id, label: String(addOn.label || ""), text: String(addOn.text || "") })),
  };
}

function cloneValues(values) {
  return {
    prompt: values.prompt,
    repositories: values.repositories.map((row) => ({ ...row })),
    verdictPhrases: { ...values.verdictPhrases },
    addOns: values.addOns.map((addOn) => ({ ...addOn })),
  };
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function homeRelative(path) {
  const match = /^\/Users\/[^/]+(\/.*)?$/u.exec(path || "");
  return match ? `~${match[1] || ""}` : path;
}

// A typed `~` or `~/…` (the form an unfocused field shows) expands to the
// server's home dir (/api/config homeDir), as the file picker's open-path does.
// Without a known home it stays as typed and fails validation.
function expandHome(path) {
  const text = path.trim();
  const home = workspaceSlice.get().config?.homeDir || "";
  if (!home || (text !== "~" && !text.startsWith("~/"))) return text;
  return `${home.replace(/\/+$/u, "")}${text.slice(1)}` || "/";
}

// A folder field shows `~/…` while unfocused, so the distinguishing tail of a
// long path stays visible, and what was typed while it is edited. The draft
// holds what was typed (absolute or `~/…`); validate and buildPatch read it
// through expandHome, so a save always sends the absolute path.
const PATH_FIELD = /^repositories\.(\d+)\.path$/u;

function pathFieldValue(index, path) {
  return document.activeElement?.dataset?.field === `repositories.${index}.path` ? path : homeRelative(path);
}

// --- markup ----------------------------------------------------------------------

function agentHtml(agent) {
  if (!agent) return '<span class="reviews-dim">The agent settings appear once the queue loads.</span>';
  const provider = agent.provider ? agent.provider[0].toUpperCase() + agent.provider.slice(1) : "Agent";
  const first = [provider, agent.model, agent.effort ? `reasoning ${agent.effort}` : ""].filter(Boolean).join(" · ");
  const access = agent.access === "full" ? "Full access" : agent.access ? `${agent.access} access` : "";
  const approvals = agent.approvals === "never" ? "no approval prompts" : agent.approvals ? `approvals: ${agent.approvals}` : "";
  // Only a full-access review keeps the note; a sandboxed one (the server's
  // default) is narrower than a normal session.
  const normal = agent.access === "full" ? "same as your normal sessions" : "";
  const second = [access, approvals, normal].filter(Boolean).join(" · ");
  return `<span>${esc(first)}</span><span class="reviews-dim">${esc(second)}</span>`;
}

function repositoriesHtml() {
  const rows = draft.repositories.map((row, index) => {
    const name = row.isNew
      ? `<input class="workspace-config-input reviews-settings-repo-name" type="text" data-field="repositories.${index}.repository" value="${esc(row.repository)}" placeholder="owner/repo" autocomplete="off" spellcheck="false" aria-label="Repository">`
      : `<span class="reviews-settings-repo-name" title="${esc(row.repository)}">${esc(row.repository)}</span>`;
    return `<div class="reviews-settings-repo" data-row="${index}">${name}<input class="workspace-config-input reviews-mono" type="text" data-field="repositories.${index}.path" value="${esc(pathFieldValue(index, row.path))}" placeholder="/absolute/path/to/checkout" title="${esc(row.path)}" autocomplete="off" spellcheck="false" aria-label="Folder for ${esc(row.repository || "the new repository")}"><button type="button" class="reviews-settings-remove" data-act="remove-repo" data-index="${index}" aria-label="Remove ${esc(row.repository || "this repository")}" title="Remove">✕</button></div>`;
  }).join("");
  const empty = draft.repositories.length ? "" : '<span class="reviews-dim">No repositories yet — a PR from an unmapped repository can\'t start a session.</span>';
  return `<div class="reviews-settings-repos">${rows}${empty}<button type="button" class="reviews-settings-add" data-act="add-repo">+ add repository</button></div>`;
}

function verdictsHtml() {
  return VERDICT_ROWS.map(([kind, label]) => `<label class="reviews-settings-verdict"><span>${esc(label)}</span><input class="workspace-config-input reviews-mono" type="text" data-field="verdictPhrases.${kind}" value="${esc(draft.verdictPhrases[kind])}" maxlength="500" autocomplete="off" spellcheck="false" aria-label="${esc(label)} phrase"></label>`).join("");
}

function addOnsHtml() {
  const chips = draft.addOns.map((addOn, index) => `<span class="reviews-settings-addon" data-field="addOns.${index}.label" title="${esc(addOn.text || addOn.label)}"><span>${esc(addOn.label)}</span><button type="button" class="reviews-settings-addon-remove" data-act="remove-addon" data-index="${index}" aria-label="Remove ${esc(addOn.label)}" title="Remove">✕</button></span>`).join("");
  const full = draft.addOns.length >= MAX_ADD_ONS;
  const adder = addingAddOn
    ? `<input class="workspace-config-input reviews-settings-addon-input" type="text" data-act="addon-input" maxlength="60" placeholder="e.g. check the migrations" autocomplete="off" spellcheck="false" aria-label="New add-on">`
    : `<button type="button" class="reviews-settings-addon is-add" data-act="add-addon"${full ? " disabled" : ""} title="${full ? `Up to ${MAX_ADD_ONS} add-ons` : "Add an add-on"}">+ add</button>`;
  return `<div class="reviews-settings-addons">${chips}${adder}</div>`;
}

function cleanupHtml() {
  const { status, list, result, error } = cleanup;
  if (status === "loading" || status === "idle") return '<span class="reviews-dim">Checking for old review checkouts…</span>';
  if (status === "error") {
    return `<span class="reviews-settings-cleanup-text">Couldn't check the old checkouts: ${esc(error)}</span><button type="button" class="reviews-btn is-sm" data-act="cleanup-retry">Retry</button>`;
  }
  if (result) {
    const removed = Array.isArray(result.removed) ? result.removed : [];
    const skipped = Array.isArray(result.skipped) ? result.skipped : [];
    const head = removed.length
      ? `Removed ${plural(removed.length, "checkout")} · freed ${formatBytes(result.freedBytes)}`
      : "Nothing was removed";
    const launch = result.removedLaunchFiles ? ` · cleared ${plural(result.removedLaunchFiles, "launch file")}` : "";
    const skippedLines = skipped.map((item) => {
      const reason = SKIP_REASONS[item.reason] || item.reason || "skipped";
      return `<li><span class="reviews-mono" title="${esc(item.path)}">${esc(item.runId || item.path)}</span> — ${esc(reason)}${item.detail ? ` (${esc(item.detail)})` : ""}</li>`;
    }).join("");
    return `<div class="reviews-settings-cleanup-result"><span class="${removed.length ? "t-green" : ""}">${esc(head + launch)}.</span>${skipped.length ? `<span class="reviews-dim">${esc(plural(skipped.length, "checkout"))} kept:</span><ul>${skippedLines}</ul>` : ""}</div>`;
  }
  const candidates = Array.isArray(list?.candidates) ? list.candidates : [];
  const inUse = Array.isArray(list?.inUse) ? list.inUse : [];
  const skipped = Array.isArray(list?.skipped) ? list.skipped : [];
  const total = candidates.length + inUse.length + skipped.length;
  if (!total && !list?.staleLaunchFiles) {
    return '<span class="reviews-settings-cleanup-text reviews-dim">No old review checkouts left. New sessions don\'t make any.</span>';
  }
  const parts = [];
  if (total) parts.push(`The old Auto review left ${plural(total, "checkout")} behind (${formatBytes(list.totalBytes)}). New sessions don't make any.`);
  else parts.push(`The old Auto review left ${plural(list.staleLaunchFiles, "launch file")} behind. New sessions don't make any.`);
  const kept = [];
  if (inUse.length) kept.push(`${inUse.length} still open in a session ${inUse.length === 1 ? "stays" : "stay"}`);
  if (skipped.length) kept.push(`${skipped.length} can't be removed here`);
  const sub = kept.length ? `<span class="reviews-dim">${esc(kept.join(" · "))}.</span>` : "";
  const removes = total
    ? '<span class="reviews-dim">Removing a checkout also deletes its git-ignored files (build output, installed dependencies). Checkouts with uncommitted, untracked or unpushed work are kept.</span>'
    : "";
  const removable = candidates.length > 0 || list.staleLaunchFiles > 0;
  const running = status === "running";
  const title = candidates.length
    ? `Removes ${plural(candidates.length, "checkout")} no session uses (${formatBytes(candidates.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0))})`
    : "Nothing to remove while every checkout is in use";
  return `<span class="reviews-settings-cleanup-text"><span>${esc(parts.join(" "))}</span>${sub}${removes}</span><button type="button" class="reviews-btn is-sm" data-act="cleanup-run" title="${esc(title)}"${removable && !running ? "" : " disabled"}>${running ? "Removing…" : "Remove them"}</button>`;
}

function bodyHtml(snap) {
  if (!draft) {
    return '<div class="reviews-skeleton" aria-label="Loading settings"><span style="width:52%"></span><span style="width:88%"></span><span style="width:70%"></span></div>';
  }
  return `
    <div class="workspace-config-field">
      <span class="workspace-config-label">Shows up here</span>
      <span class="reviews-settings-copy">Every PR where GitHub asks you for a review. It stays after you post (GitHub drops you from the request list), until it merges or closes.</span>
    </div>
    <div class="workspace-config-field" data-group="repositories">
      <span class="workspace-config-label">Repositories</span>
      ${repositoriesHtml()}
      <span class="reviews-settings-note">Sessions start in this folder, like yours — reviews share the working tree.</span>
    </div>
    <div class="workspace-config-field">
      <span class="workspace-config-label is-cap">Agent · read-only</span>
      <div class="reviews-settings-agent" data-agent>${agentHtml(snap?.agent)}</div>
    </div>
    <label class="workspace-config-field" data-group="prompt">
      <span class="workspace-config-label">First prompt</span>
      <textarea class="workspace-config-input reviews-mono reviews-settings-prompt" data-field="prompt" rows="3" spellcheck="false" aria-label="First prompt">${esc(draft.prompt)}</textarea>
      <span class="reviews-settings-note">{url} or {PR URL} becomes the PR's link.</span>
    </label>
    <div class="workspace-config-field" data-group="verdictPhrases">
      <span class="workspace-config-label">Verdict phrases</span>
      <div class="reviews-settings-verdicts">${verdictsHtml()}</div>
      <span class="reviews-settings-note">Keep “dont approve or ask for changes” — a bare “post the findings” turned into CHANGES_REQUESTED twice.</span>
    </div>
    <div class="workspace-config-field" data-group="addOns">
      <span class="workspace-config-label">Launch add-ons <span class="reviews-settings-label-note">(⇧⏎ / ▾ on a card)</span></span>
      ${addOnsHtml()}
    </div>
    <div class="workspace-config-field">
      <span class="workspace-config-label">Old review checkouts</span>
      <div class="reviews-settings-cleanup" data-cleanup>${cleanupHtml()}</div>
    </div>`;
}

// Re-render the body without moving focus (focus-routing invariant): the field
// that held focus gets it back, caret included.
function renderBody({ focusField = "" } = {}) {
  const active = document.activeElement;
  let restore = null;
  if (active && formEl.contains(active)) {
    restore = {
      field: active.dataset?.field || "",
      act: active.dataset?.act || "",
      index: active.dataset?.index || "",
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
    };
  }
  const scrollTop = formEl.scrollTop;
  formEl.innerHTML = bodyHtml(getReviewsSnapshot());
  formEl.scrollTop = scrollTop;
  const target = focusField
    ? formEl.querySelector(`[data-field="${CSS.escape(focusField)}"], [data-act="${CSS.escape(focusField)}"]`)
    : restore && [...formEl.querySelectorAll("[data-field], [data-act]")].find((el) =>
      (el.dataset.field || "") === restore.field &&
      (el.dataset.act || "") === restore.act &&
      (el.dataset.index || "") === restore.index);
  if (target && !target.disabled) {
    target.focus({ preventScroll: Boolean(restore && !focusField) });
    if (restore && !focusField && restore.start != null && typeof target.setSelectionRange === "function") {
      try {
        target.setSelectionRange(restore.start, restore.end);
      } catch {
        /* not a text control */
      }
    }
  } else if (restore) {
    panelEl.focus({ preventScroll: true });
  }
  renderFooter();
}

function renderCleanup() {
  const slot = formEl.querySelector("[data-cleanup]");
  if (!slot) return;
  const hadFocus = slot.contains(document.activeElement);
  slot.innerHTML = cleanupHtml();
  if (hadFocus) (slot.querySelector("button:not([disabled])") || panelEl).focus({ preventScroll: true });
}

// Unsaved changes mark the modal [data-draft], so a hidden tab's auto-reload
// after a restart (update-banner.js) keeps the page: a re-render writes typed
// values into the markup (value === defaultValue) and list edits (add-ons,
// repositories) live in no text field at all.
function renderFooter() {
  const changed = draft ? Object.keys(buildPatch()).length > 0 : false;
  settingsEl.toggleAttribute("data-draft", changed);
  saveEl.disabled = saving || !draft;
  saveEl.textContent = saving ? "Saving…" : "Save";
  saveEl.title = changed ? "Save (⏎)" : "Nothing changed";
}

// --- errors ------------------------------------------------------------------------

function clearErrors() {
  errorEl.textContent = "";
  errorEl.hidden = true;
  for (const el of formEl.querySelectorAll(".reviews-settings-field-error")) el.remove();
  for (const el of formEl.querySelectorAll("[aria-invalid]")) el.removeAttribute("aria-invalid");
}

// Show `message` at the input named by an invalid-settings field path
// ('prompt', 'repositories.1.path', 'verdictPhrases.approve', 'addOns.3.label', …),
// falling back to its section, then the footer.
function showFieldError(field, message) {
  const path = String(field || "");
  let input = path ? formEl.querySelector(`[data-field="${CSS.escape(path)}"]`) : null;
  if (!input && /^addOns\.\d+\.text$/u.test(path)) {
    input = formEl.querySelector(`[data-field="${CSS.escape(path.replace(/\.text$/u, ".label"))}"]`);
  }
  const group = formEl.querySelector(`[data-group="${CSS.escape(path.split(".")[0])}"]`);
  const container = input?.closest(".workspace-config-field") || group;
  if (!container) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    return;
  }
  const note = document.createElement("span");
  note.className = "reviews-settings-field-error";
  note.setAttribute("role", "alert");
  note.textContent = message;
  container.append(note);
  if (input) {
    input.setAttribute("aria-invalid", "true");
    if (input.matches("input, textarea")) input.focus();
    else input.querySelector("button")?.focus();
  }
}

function singleLineProblem(value, max) {
  const text = value.trim();
  if (!text) return "Can't be empty";
  if (text.length > max) return `Keep it under ${max} characters`;
  if (CONTROL_CHARS.test(text)) return "Keep it on one line";
  return "";
}

function validate() {
  if (!draft.prompt.trim()) return { field: "prompt", message: "The first prompt can't be empty" };
  for (const [index, row] of draft.repositories.entries()) {
    const repository = row.repository.trim().toLowerCase();
    if (!REPOSITORY_PATTERN.test(repository)) {
      return { field: `repositories.${index}.repository`, message: "Use owner/repo, as on GitHub" };
    }
    if (!expandHome(row.path).startsWith("/")) {
      return { field: `repositories.${index}.path`, message: "Use the folder's full path (starts with / or ~/)" };
    }
  }
  const seen = new Set();
  for (const [index, row] of draft.repositories.entries()) {
    const repository = row.repository.trim().toLowerCase();
    if (seen.has(repository)) return { field: `repositories.${index}.repository`, message: "This repository is already listed" };
    seen.add(repository);
  }
  for (const [kind] of VERDICT_ROWS) {
    const problem = singleLineProblem(draft.verdictPhrases[kind], 500);
    if (problem) return { field: `verdictPhrases.${kind}`, message: problem };
  }
  return null;
}

function errorMessage(error) {
  if (!(error instanceof ReviewsApiError)) return "Couldn't save. Try again.";
  if (error.code === "disabled") return "Reviews is turned off";
  return error.message || "Couldn't save. Try again.";
}

// --- the patch (only what changed) ---------------------------------------------------

function buildPatch() {
  const patch = {};
  if (!draft || !original) return patch;
  if (draft.prompt !== original.prompt) patch.prompt = draft.prompt;
  const repositories = draft.repositories.map((row) => ({
    repository: row.repository.trim().toLowerCase(),
    path: expandHome(row.path),
  }));
  const repositoriesChanged = repositories.length !== original.repositories.length ||
    repositories.some((row, index) =>
      row.repository !== original.repositories[index].repository || row.path !== original.repositories[index].path);
  if (repositoriesChanged) patch.repositories = repositories;
  const phrases = {};
  for (const [kind] of VERDICT_ROWS) {
    const value = draft.verdictPhrases[kind].trim();
    if (value !== original.verdictPhrases[kind]) phrases[kind] = value;
  }
  if (Object.keys(phrases).length) patch.verdictPhrases = phrases;
  const addOnsChanged = draft.addOns.length !== original.addOns.length ||
    draft.addOns.some((addOn, index) => addOn.id !== original.addOns[index].id);
  if (addOnsChanged) {
    patch.addOns = draft.addOns.map((addOn) => (addOn.id
      ? { id: addOn.id, label: addOn.label, text: addOn.text || addOn.label }
      : { label: addOn.label, text: addOn.label }));
  }
  return patch;
}

async function save() {
  if (!open || saving || !draft) return;
  clearErrors();
  const problem = validate();
  if (problem) {
    showFieldError(problem.field, problem.message);
    return;
  }
  const patch = buildPatch();
  if (!Object.keys(patch).length) {
    closeReviewsSettings();
    return;
  }
  saving = true;
  renderFooter();
  try {
    await patchReviewSettings(patch);
    saving = false;
    closeReviewsSettings();
  } catch (error) {
    saving = false;
    renderFooter();
    if (error instanceof ReviewsApiError && error.code === "invalid-settings" && error.field) {
      showFieldError(error.field, error.message || "Check this value");
    } else {
      errorEl.textContent = errorMessage(error);
      errorEl.hidden = false;
    }
  }
}

// --- cleanup ------------------------------------------------------------------------

async function loadCleanup() {
  const generation = ++cleanupGeneration;
  cleanup = { status: "loading", list: null, result: null, error: "" };
  renderCleanup();
  try {
    const list = await getCleanup();
    if (generation !== cleanupGeneration) return;
    cleanup = { status: "ready", list, result: null, error: "" };
  } catch (error) {
    if (generation !== cleanupGeneration) return;
    cleanup = { status: "error", list: null, result: null, error: error?.message || "try again" };
  }
  if (open) renderCleanup();
}

async function removeOldCheckouts() {
  if (cleanup.status !== "ready" || !cleanup.list) return;
  const generation = ++cleanupGeneration;
  cleanup = { ...cleanup, status: "running" };
  renderCleanup();
  try {
    const result = await runCleanup();
    if (generation !== cleanupGeneration) return;
    cleanup = { status: "done", list: cleanup.list, result, error: "" };
  } catch (error) {
    if (generation !== cleanupGeneration) return;
    cleanup = { status: "error", list: null, result: null, error: error?.message || "try again" };
  }
  if (open) renderCleanup();
}

// --- add-ons / repositories -------------------------------------------------------------

function commitNewAddOn(input) {
  const label = input.value.trim();
  const problem = singleLineProblem(label, 60);
  if (problem) {
    clearErrors();
    showFieldError("addOns", label ? problem : "Type the add-on, then press ⏎");
    input.focus();
    return;
  }
  if (draft.addOns.some((addOn) => addOn.label.toLowerCase() === label.toLowerCase())) {
    clearErrors();
    showFieldError("addOns", "That add-on is already there");
    input.focus();
    return;
  }
  draft.addOns.push({ id: null, label, text: label });
  addingAddOn = draft.addOns.length < MAX_ADD_ONS;
  renderBody({ focusField: addingAddOn ? "addon-input" : "add-addon" });
}

function cancelNewAddOn() {
  addingAddOn = false;
  renderBody({ focusField: "add-addon" });
}

function handleFormClick(event) {
  const actEl = event.target.closest("[data-act]");
  if (!actEl || !formEl.contains(actEl) || actEl.disabled) return;
  const index = Number(actEl.dataset.index);
  switch (actEl.dataset.act) {
    case "add-repo":
      draft.repositories.push({ repository: "", path: "", isNew: true });
      renderBody({ focusField: `repositories.${draft.repositories.length - 1}.repository` });
      break;
    case "remove-repo":
      draft.repositories.splice(index, 1);
      clearErrors();
      renderBody({ focusField: "add-repo" });
      break;
    case "add-addon":
      addingAddOn = true;
      renderBody({ focusField: "addon-input" });
      break;
    case "remove-addon":
      draft.addOns.splice(index, 1);
      clearErrors();
      renderBody({ focusField: "add-addon" });
      break;
    case "cleanup-run": void removeOldCheckouts(); break;
    case "cleanup-retry": void loadCleanup(); break;
    default: break;
  }
}

function handleFormInput(event) {
  const field = event.target.dataset?.field || "";
  if (!draft || !field) return;
  const value = event.target.value;
  let match;
  if (field === "prompt") draft.prompt = value;
  else if ((match = /^repositories\.(\d+)\.(repository|path)$/u.exec(field))) {
    const row = draft.repositories[Number(match[1])];
    if (row) row[match[2]] = value;
  } else if ((match = /^verdictPhrases\.(\w+)$/u.exec(field))) {
    draft.verdictPhrases[match[1]] = value;
  }
  if (event.target.getAttribute("aria-invalid")) {
    event.target.removeAttribute("aria-invalid");
    event.target.closest(".workspace-config-field")?.querySelector(".reviews-settings-field-error")?.remove();
  }
  renderFooter();
}

// --- open / close ---------------------------------------------------------------------

function loadDraft(snap) {
  if (!snap || snap.enabled === false) return false;
  original = valuesFrom(snap);
  draft = cloneValues(original);
  return true;
}

// entryFocus: where focus was before the opener (the queue's ⚙) took it, so
// closing goes back to the workspace terminal rather than the closed queue.
export function openReviewsSettings({ entryFocus = null } = {}) {
  if (open) {
    panelEl.focus({ preventScroll: true });
    return;
  }
  wire();
  open = true;
  saving = false;
  addingAddOn = false;
  focusBeforeOpen = entryFocus?.isConnected ? entryFocus : document.activeElement;
  original = null;
  draft = null;
  loadDraft(getReviewsSnapshot());
  settingsEl.hidden = false;
  clearErrors();
  renderBody();
  setReviewsPollActive("settings", true);
  void loadCleanup();
  panelEl.focus({ preventScroll: true });
}

function closeReviewsSettings() {
  if (!open) return;
  open = false;
  cleanupGeneration += 1;
  settingsEl.hidden = true;
  settingsEl.removeAttribute("data-draft");
  formEl.innerHTML = "";
  original = null;
  draft = null;
  setReviewsPollActive("settings", false);
  const previous = focusBeforeOpen;
  focusBeforeOpen = null;
  if (previous && previous !== document.body && previous.isConnected && !settingsEl.contains(previous)) {
    previous.focus({ preventScroll: true });
  } else if (settingsEl.contains(document.activeElement)) {
    document.activeElement.blur();
  }
}

export function isReviewsSettingsOpen() {
  return open;
}

function focusables() {
  return [...panelEl.querySelectorAll("button, input, textarea, select, a[href]")]
    .filter((el) => !el.disabled && el.getClientRects().length > 0);
}

// Every key while the modal is open (called by handleGlobalKeydown). true = handled.
export function handleReviewsSettingsKeydown(event) {
  if (!open) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (event.key === "Escape") {
    event.preventDefault();
    if (addingAddOn && target?.dataset?.act === "addon-input") cancelNewAddOn();
    else closeReviewsSettings();
    return true;
  }
  if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    // Keep focus inside the dialog.
    const items = focusables();
    if (!items.length) return false;
    const inside = target && panelEl.contains(target) && target !== panelEl;
    const index = inside ? items.indexOf(target) : -1;
    const atEdge = event.shiftKey ? index <= 0 : index === items.length - 1 || index < 0;
    if (!atEdge) return false;
    event.preventDefault();
    (event.shiftKey ? items[items.length - 1] : items[0]).focus();
    return true;
  }
  if (event.key !== "Enter" || event.isComposing) return false;
  if (target?.dataset?.act === "addon-input") {
    event.preventDefault();
    commitNewAddOn(target);
    return true;
  }
  const inTextarea = target?.tagName === "TEXTAREA";
  if ((event.metaKey || event.ctrlKey) || (!inTextarea && target?.matches?.("input") && panelEl.contains(target))) {
    event.preventDefault();
    void save();
    return true;
  }
  return false;
}

function swapPathField(target, focused) {
  const match = PATH_FIELD.exec(target?.dataset?.field || "");
  const row = match && draft?.repositories[Number(match[1])];
  if (!row) return;
  const value = focused ? row.path : homeRelative(row.path);
  target.title = row.path;
  if (target.value === value) return;
  target.value = value;
  if (focused) target.setSelectionRange(value.length, value.length);
}

function wire() {
  if (wired || !settingsEl) return;
  wired = true;
  closeEl.addEventListener("click", () => closeReviewsSettings());
  cancelEl.addEventListener("click", () => closeReviewsSettings());
  formEl.addEventListener("submit", (event) => {
    event.preventDefault();
    void save();
  });
  formEl.addEventListener("click", handleFormClick);
  formEl.addEventListener("input", handleFormInput);
  formEl.addEventListener("focusin", (event) => swapPathField(event.target, true));
  formEl.addEventListener("focusout", (event) => swapPathField(event.target, false));
  // A click that starts AND ends on the dimmed backdrop closes (a drag that
  // began inside the panel must not).
  settingsEl.addEventListener("pointerdown", (event) => {
    pointerDownOnBackdrop = event.target === settingsEl;
  });
  settingsEl.addEventListener("click", (event) => {
    if (event.target === settingsEl && pointerDownOnBackdrop) closeReviewsSettings();
    pointerDownOnBackdrop = false;
  });
  onReviewsSnapshot((snap) => {
    if (!open) return;
    if (snap?.enabled === false) {
      closeReviewsSettings();
      return;
    }
    if (!draft) {
      // Opened before the first snapshot arrived.
      if (loadDraft(snap)) renderBody();
      return;
    }
    const agentEl = formEl.querySelector("[data-agent]");
    if (agentEl) agentEl.innerHTML = agentHtml(snap?.agent);
  });
}
