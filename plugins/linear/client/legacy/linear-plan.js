// linear-plan.js — Focus Path Plan overlay. Assigned Linear issues as a
// bottleneck / ready-now / project / dependency path — not an inbox, not
// Messages, not Linear's filter UI. WAKE verbs propose; they never auto-place
// into Today. Tab cycles Next → Projects → Ready → Map. Enter on a ticket
// opens it; Enter on Projects focuses the map (the selected project's path),
// same as Inbox Enter focusing the detail pane.

import { tabsEl } from "/js/core/dom.js";
import { overlaysSlice, whenOptions } from "/js/core/state.js";
import { escapeHtml, normalizedKey, copyText } from "/js/core/util.js";
import { setStatus } from "/js/core/persistence.js";
import {
  openInLinearApp,
  loadLinearIssue,
  linearIssueEntry,
  forgetLinearIssue,
  forgetAllLinearIssues,
} from "./linear-client.js";
import { createSearchOverlay } from "/js/core/search-overlay.js";
import { tasksEnabled } from "/js/wake.js";
import { parseWhen } from "../../../../shared/wake-when.js";
import { openWorkspace } from "/js/workspace.js";
import {
  KIND_BLURBS,
  buildIssueIndex,
  buildProjectMap,
  classifyIssue,
  firstIssueInProject,
  resolveProjectScope,
  githubLinkLabel,
  githubPrLabel,
  isIssueOpen,
  linearTicketIdFromInput,
  projectKey,
  searchPlanItems,
} from "../../../../shared/linear-plan-model.js";
import {
  renderLinearIssueChips,
  renderLinearIssueLayout,
  renderLinearIssueProp,
} from "./linear-issue-view.js";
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

const viewEl = document.querySelector("#linearPlanView");
const toggleEl = document.querySelector("#linearPlanToggle");
const pageTitleEl = document.querySelector("#linearPlanPageTitle");
const nextCountEl = document.querySelector("[data-plan-count=next]");
const nextListEl = document.querySelector("[data-plan-list=next]");
const projectCountEl = document.querySelector("[data-plan-count=projects]");
const projectListEl = document.querySelector("[data-plan-list=projects]");
const readyCountEl = document.querySelector("[data-plan-count=ready]");
const readyListEl = document.querySelector("[data-plan-list=ready]");
const pathEl = document.querySelector("#linearPlanPath");
const issueOverlayEl = document.querySelector("#linearPlanIssue");
const issuePoolEl = document.querySelector("#linearPlanIssuePool");
const issueMasterEl = document.querySelector("#linearPlanIssueMaster");
const issueDividerEl = document.querySelector("#linearPlanIssueDivider");
const issueStackEl = document.querySelector("#linearPlanIssueStack");
const liveEl = document.querySelector("#linearPlanLive");
const searchOverlayEl = document.querySelector("#linearPlanSearchOverlay");
const searchInputEl = document.querySelector("#linearPlanSearchInput");
const searchResultsEl = document.querySelector("#linearPlanSearchResults");

const planState = {
  open: false,
  loading: false,
  error: "",
  configured: false,
  tasks: false,
  viewer: "",
  next: { items: [], overflow: 0 },
  ready: { groups: [], count: 0 },
  projects: [],
  issues: {},
  selectedId: null,
  selectedProjectId: null,
  focusGroup: "next",
  mapIndex: 0,
  whenOpen: false,
  verbError: "",
  issueOpen: false,
  issueId: null,
  issueStack: [],
  issueFocusId: null,
  // Issue detail lives in linear-client.js's shared cache (linearIssueEntry).
};

// planSearch (createSearchOverlay) owns the results + selected index.
const issueHintState = { open: false, typed: "", items: [] };
const ISSUE_HINT_CHARS = "asdfjklwencm";

let loadGeneration = 0;

function say(message) {
  if (liveEl) liveEl.textContent = message || "";
}

function issueMap() {
  return buildIssueIndex(Object.values(planState.issues || {}));
}

function selectedIssue() {
  return planState.issues[planState.selectedId] || null;
}

function wakeLabel(wake) {
  if (!wake?.state) return "None";
  if (wake.state === "today") return "Today";
  if (wake.state === "tray") return "In tray";
  if (wake.state === "asleep") return "Asleep";
  if (wake.state === "waiting") return "Waiting";
  if (wake.state === "parked") return "Parked";
  return wake.state;
}

function nextMeta(item, issue) {
  const parts = [`${item.blockedCount} waiting`];
  if (item.alsoStuck) parts.push("also stuck");
  const project = issue?.projectName || item.projectName;
  if (project) parts.push(project);
  if (issue?.agentRunning || item.agentRunning) parts.push("agent running");
  else if ((issue?.workspaces || item.workspaces)?.[0]?.name) {
    parts.push((issue?.workspaces || item.workspaces)[0].name);
  }
  return parts.join(" · ");
}

function fullIssue(identifier, fallback = null) {
  return planState.issues[identifier] || fallback;
}

const LINK_ICON = `<svg class="plan-link-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M6.6 9.4l2.8-2.8M7.2 5l.5-1a2.3 2.3 0 013.3 0l.9.9a2.3 2.3 0 010 3.3L10.6 9.4M8.8 11l-.5 1a2.3 2.3 0 01-3.3 0l-.9-.9a2.3 2.3 0 010-3.3L5.4 6.6"/></svg>`;
const COPIED_ICON = `<svg class="plan-copied-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3.5 8.4l3 3 6-6.2"/></svg>`;
const EXPAND_ICON = `<svg class="plan-expand-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M6 3H3v3M10 3h3v3M3 10v3h3M13 10v3h-3"/></svg>`;
const copiedTimers = new WeakMap();

function flashCopied(button) {
  if (!button) return;
  const prev = copiedTimers.get(button);
  if (prev) window.clearTimeout(prev);
  button.classList.remove("is-copied");
  void button.offsetWidth;
  button.classList.add("is-copied");
  button.setAttribute("aria-label", "Copied Linear URL");
  button.title = "Copied";
  copiedTimers.set(
    button,
    window.setTimeout(() => {
      button.classList.remove("is-copied");
      button.setAttribute("aria-label", "Copy Linear URL");
      button.title = "Copy Linear URL";
    }, 900),
  );
}

function cardActions(issue) {
  if (!issue) return "";
  const expand = `<button class="plan-card-action is-expand" type="button" data-plan-verb="expand" title="Open ticket" aria-label="Open ticket">${EXPAND_ICON}</button>`;
  const copy = issue.url
    ? `<button class="plan-card-action is-link" type="button" data-plan-verb="copy" title="Copy Linear URL" aria-label="Copy Linear URL">${LINK_ICON}${COPIED_ICON}</button>`
    : "";
  const github = issue.githubUrl
    ? `<button class="plan-card-action is-github" type="button" data-plan-verb="github" title="${escapeHtml(issue.githubUrl)}" aria-label="Open ${escapeHtml(githubPrLabel(issue.githubUrl))} on GitHub">${escapeHtml(githubPrLabel(issue.githubUrl))}</button>`
    : "";
  return `<div class="plan-card-actions">${expand}${copy}${github}</div>`;
}

function projectMeta(project) {
  const parts = [];
  if (project.bottleneck) parts.push(`${project.bottleneck} bottleneck${project.bottleneck === 1 ? "" : "s"}`);
  if (project.ready) parts.push(`${project.ready} ready`);
  if (project.stuck) parts.push(`${project.stuck} stuck`);
  return parts.join(" · ") || "No open work";
}

function projectMap() {
  const projectId = planState.selectedProjectId || projectKey(selectedIssue());
  if (!projectId && !selectedIssue()) {
    return {
      projectId: null,
      projectName: null,
      counts: { bottleneck: 0, ready: 0, stuck: 0 },
      chains: [],
      loose: [],
      shown: [],
    };
  }
  return buildProjectMap(projectId, issueMap());
}

function mapNodes() {
  return projectMap().shown;
}

function layerCaption(layer, layerIndex, layerCount) {
  const mineHere = layer.filter((issue) => issue.mine);
  if (mineHere.length === layer.length) {
    if (layer.every((issue) => classifyIssue(issue, issueMap()).ready)) {
      return "You own · ready";
    }
    return "You own";
  }
  if (layerIndex === 0) return "Blocks you · not yours";
  if (layerIndex === layerCount - 1) return "Waiting on you";
  return "On this path";
}

function cardKind(issue) {
  const full = planState.issues[issue.identifier] || issue;
  if (!full.mine) return "foreign";
  const c = classifyIssue(full, issueMap());
  return c.kind;
}

function cardRelation(issue) {
  const full = planState.issues[issue.identifier] || issue;
  const c = classifyIssue(full, issueMap());
  if (!full.mine) {
    return full.assignee ? `${full.assignee}` : "not yours";
  }
  if (c.kind === "bottleneck") {
    const parts = [`${c.blockedCount} waiting`];
    if (c.stuck) parts.push("also stuck");
    return parts.join(" · ");
  }
  if (c.kind === "stuck") {
    const blocker =
      (full.blockedBy || []).find((id) => isIssueOpen(planState.issues[id] || { identifier: id })) ||
      full.blockedBy?.[0];
    return blocker ? `waiting on ${blocker}` : "waiting on a blocker";
  }
  return "can start";
}

function selectIssue(identifier, { projectId = null, group = null } = {}) {
  const id = identifier ? String(identifier).toUpperCase() : null;
  if (!id || !planState.issues[id]) return;
  planState.selectedId = id;
  planState.selectedProjectId =
    projectId || resolveProjectScope(planState.issues[id], planState.selectedProjectId, issueMap());
  if (group) planState.focusGroup = group;
  planState.whenOpen = false;
  planState.verbError = "";
  const nodes = mapNodes();
  const idx = nodes.findIndex((issue) => issue.identifier === id);
  planState.mapIndex = idx >= 0 ? idx : 0;
  render();
  revealFocused();
}

function selectProject(projectId) {
  planState.selectedProjectId = projectId;
  const nextId = firstIssueInProject(projectId, planState.issues);
  if (nextId) planState.selectedId = nextId;
  planState.focusGroup = "projects";
  planState.whenOpen = false;
  render();
  revealFocused();
}

function renderNext() {
  nextCountEl.textContent = String(planState.next.items.length + planState.next.overflow);
  if (!planState.next.items.length) {
    nextListEl.innerHTML = `<p class="plan-empty">${
      planState.loading ? "Loading…" : "None — nothing you own is blocking other open work"
    }</p>`;
    return;
  }
  nextListEl.innerHTML = planState.next.items
    .map((item) => {
      const issue = fullIssue(item.identifier, item);
      const current = item.identifier === planState.selectedId;
      const selected = current && planState.focusGroup === "next";
      const mark = selected ? " is-selected" : current ? " is-current" : "";
      return `<article class="plan-next-card is-bottleneck${mark}" data-plan-id="${escapeHtml(item.identifier)}">
        ${cardActions(issue)}
        <span class="plan-next-kind">Bottleneck · you own</span>
        <span class="plan-next-id">${escapeHtml(item.identifier)}</span>
        <span class="plan-next-title">${escapeHtml(issue.title || item.title)}</span>
        <span class="plan-node-row">${issueChips(issue)}</span>
        <span class="plan-next-meta">${escapeHtml(nextMeta(item, issue))}</span>
      </article>`;
    })
    .join("") +
    (planState.next.overflow
      ? `<p class="plan-empty">+${planState.next.overflow} more folded into project counts</p>`
      : "");
}

function readyItems() {
  return (planState.ready.groups || []).flatMap((group) => group.items);
}

function renderReady() {
  if (!readyCountEl || !readyListEl) return;
  readyCountEl.textContent = String(planState.ready.count || 0);
  if (!planState.ready.groups.length) {
    readyListEl.innerHTML = `<p class="plan-empty">${
      planState.loading ? "Loading…" : "None — nothing you can start right now"
    }</p>`;
    return;
  }
  readyListEl.innerHTML = planState.ready.groups
    .map((group) => {
      const cards = group.items
        .map((item) => {
          const issue = fullIssue(item.identifier, item);
          const current = item.identifier === planState.selectedId;
          const selected = current && planState.focusGroup === "ready";
          const mark = selected ? " is-selected" : current ? " is-current" : "";
          return `<article class="plan-ready-card${mark}" data-plan-id="${escapeHtml(item.identifier)}">
            <span class="plan-ready-id">${escapeHtml(item.identifier)}</span>
            <span class="plan-ready-title">${escapeHtml(issue.title || item.title)}</span>
          </article>`;
        })
        .join("");
      return `<section class="plan-ready-group">
        <header class="plan-ready-head">
          <span class="plan-ready-name">${escapeHtml(group.name)}</span>
          <span class="plan-ready-count">${group.items.length}</span>
        </header>
        ${cards}
      </section>`;
    })
    .join("");
}

function renderProjects() {
  projectCountEl.textContent = String(planState.projects.length);
  if (!planState.projects.length) {
    projectListEl.innerHTML = `<p class="plan-empty">${planState.loading ? "Loading…" : "No assigned projects"}</p>`;
    return;
  }
  projectListEl.innerHTML = planState.projects
    .map((project) => {
      const current = project.id === planState.selectedProjectId;
      const selected = current && planState.focusGroup === "projects";
      const mark = selected ? " is-selected" : current ? " is-current" : "";
      return `<button class="plan-project${mark}" type="button" data-plan-project="${escapeHtml(project.id)}">
        <span class="plan-project-name">${escapeHtml(project.name)}</span>
        <span class="plan-project-counts">${project.bottleneck} · ${project.ready} · ${project.stuck}</span>
        <span class="plan-project-meta">${escapeHtml(projectMeta(project))}</span>
      </button>`;
    })
    .join("");
}

function issueChips(issue, extra = []) {
  return renderLinearIssueChips(issue, extra);
}

function focusFacts(issue) {
  const workspace = issue.workspaces?.[0];
  const rows = [
    ["Wake", wakeLabel(issue.wake)],
    ["Project", issue.projectName || "No project"],
    ["Assignee", issue.assignee || (issue.mine ? "You" : "—")],
  ];
  if (issue.priority) rows.push(["Priority", issue.priority]);
  if (workspace) rows.push(["Workspace", workspace.name || workspace.id]);
  if (issue.githubUrl) rows.push(["GitHub", githubLinkLabel(issue.githubUrl)]);
  return `<dl class="plan-facts">${rows
    .map(
      ([dt, dd]) =>
        `<div class="plan-fact"><dt>${escapeHtml(dt)}</dt><dd>${escapeHtml(dd)}</dd></div>`,
    )
    .join("")}</dl>`;
}

function verbs(issue) {
  if (!issue.mine) {
    return `<div class="plan-verbs">
      <button class="plan-verb" type="button" data-plan-verb="linear">open Linear</button>
    </div>
    <p class="plan-note">Neighbor only. Wait / nudge — this is not in Next.</p>`;
  }
  const wakeOff = !planState.tasks;
  const blocker = (issue.blockedBy || []).find((id) => planState.issues[id]) || issue.blockedBy?.[0];
  const workspace = issue.workspaces?.[0];
  const waitLabel = blocker ? `wait ${blocker}` : "wait";
  const when = planState.whenOpen
    ? `<label class="plan-when">
        <span>sleep when</span>
        <input id="linearPlanWhen" type="text" value="1d" placeholder="1d · 4h · 8/14" />
      </label>`
    : "";
  const err = planState.verbError ? `<p class="plan-note">${escapeHtml(planState.verbError)}</p>` : "";
  return `<div class="plan-verbs">
      <button class="plan-verb is-wake" type="button" data-plan-verb="pick"${wakeOff ? " disabled" : ""}>pick</button>
      <button class="plan-verb is-wake" type="button" data-plan-verb="wait"${wakeOff || !blocker ? " disabled" : ""}>${escapeHtml(waitLabel)}</button>
      <button class="plan-verb" type="button" data-plan-verb="sleep"${wakeOff ? " disabled" : ""}>sleep</button>
      <button class="plan-verb" type="button" data-plan-verb="workspace"${workspace ? "" : " disabled"}>open workspace</button>
      <button class="plan-verb" type="button" data-plan-verb="linear">open Linear</button>
    </div>${when}${err}`;
}

function renderMapCard(issue, { selected = false, current = false, related = false } = {}) {
  const full = planState.issues[issue.identifier] || issue;
  const kind = cardKind(full);
  const live = full.agentRunning
    ? `<span class="plan-live">● ${escapeHtml(full.workspaces?.[0]?.name || "workspace")} · agent running</span>`
    : "";
  const classes = [
    "plan-map-card",
    `is-${kind}`,
    selected ? "is-focus" : "",
    current && !selected ? "is-current" : "",
    related && !selected && !current ? "is-related" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<article class="${classes}" data-plan-id="${escapeHtml(full.identifier)}">
    ${cardActions(full)}
    <div class="plan-map-kind">${escapeHtml(kind === "foreign" ? "Not yours" : kind)}</div>
    <div class="plan-node-id">${escapeHtml(full.identifier)}</div>
    <div class="plan-node-title">${escapeHtml(full.title || "Untitled")}</div>
    <div class="plan-node-row">${issueChips(full, live ? [live] : [])}</div>
    <div class="plan-map-rel">${escapeHtml(cardRelation(full))}</div>
    ${selected ? focusFacts(full) + verbs(full) : ""}
  </article>`;
}

function renderChain(chain, relatedIds) {
  const layers = chain.layers || [];
  const parts = [];
  layers.forEach((layer, index) => {
    parts.push(`<div class="plan-map-layer">
      <p class="plan-path-caption">${escapeHtml(layerCaption(layer, index, layers.length))}</p>
      <div class="plan-map-cards">
        ${layer
          .map((issue) =>
            renderMapCard(issue, {
              selected: issue.identifier === planState.selectedId && planState.focusGroup === "map",
              current: issue.identifier === planState.selectedId,
              related: relatedIds.has(issue.identifier),
            }),
          )
          .join("")}
      </div>
    </div>`);
    if (index < layers.length - 1) {
      parts.push(`<div class="plan-path-link" aria-hidden="true"></div>`);
    }
  });
  return `<section class="plan-map-chain">${parts.join("")}</section>`;
}

function renderMap() {
  const issue = selectedIssue();
  if (!issue) {
    viewEl.classList.remove("has-map");
    pathEl.innerHTML = `<p class="plan-empty">${
      planState.error
        ? escapeHtml(planState.error)
        : planState.configured
          ? "Select a bottleneck or a project."
          : "Use Connect in the Linear header to load assigned issues."
    }</p>`;
    return;
  }
  const map = projectMap();
  const relatedIds = new Set(
    map.chains.find((chain) => chain.identifiers.includes(planState.selectedId))?.identifiers ||
      (planState.selectedId ? [planState.selectedId] : []),
  );
  viewEl.classList.add("has-map");
  const counts = `${map.counts.bottleneck} bottleneck${map.counts.bottleneck === 1 ? "" : "s"} · ${map.counts.ready} ready · ${map.counts.stuck} stuck`;
  const loose = map.loose.length
    ? `<section class="plan-map-loose">
        <p class="plan-path-caption">Ready · no open path</p>
        <p class="plan-roster-blurb">${escapeHtml(KIND_BLURBS.ready)}</p>
        <div class="plan-map-cards">
          ${map.loose
            .map((row) =>
              renderMapCard(row, {
                selected: row.identifier === planState.selectedId && planState.focusGroup === "map",
                current: row.identifier === planState.selectedId,
                related: relatedIds.has(row.identifier),
              }),
            )
            .join("")}
        </div>
      </section>`
    : "";
  pathEl.innerHTML = `<header class="plan-map-head">
      <div class="plan-map-kicker-row">
        <span class="plan-roster-kicker">Project map</span>
        <span class="plan-focus-hint" aria-hidden="true">j k</span>
      </div>
      <span class="plan-roster-name">${escapeHtml(map.projectName)}</span>
      <span class="plan-roster-counts">${escapeHtml(counts)}</span>
    </header>
    <div class="plan-map-body">
      ${map.chains.map((chain) => renderChain(chain, relatedIds)).join("")}
      ${loose}
    </div>`;
}

function issueLinkRow(issue, caption = "") {
  if (!issue?.identifier) return "";
  return `<button class="plan-issue-link" type="button" data-plan-verb="expand" data-plan-id="${escapeHtml(issue.identifier)}">
    <span class="plan-issue-link-id">${escapeHtml(issue.identifier)}</span>
    <span class="plan-issue-link-title">${escapeHtml(caption ? `${caption} · ${issue.title || "Untitled"}` : issue.title || "Untitled")}</span>
  </button>`;
}

function issueIdOf(value) {
  if (!value) return "";
  if (typeof value === "string") return value.trim().toUpperCase();
  return String(value.identifier || "").trim().toUpperCase();
}

function issueFromRef(value) {
  const id = issueIdOf(value);
  if (!id) return null;
  const local = planState.issues[id];
  const detail = linearIssueEntry(id)?.detail;
  if (!local && !detail) {
    return typeof value === "object" && value ? { identifier: id, ...value } : { identifier: id };
  }
  const merged = { ...(local || {}), ...(detail || {}), identifier: id };
  if (!merged.blockedBy?.length && local?.blockedBy?.length) merged.blockedBy = local.blockedBy;
  if (!merged.blocks?.length && local?.blocks?.length) merged.blocks = local.blocks;
  return merged;
}

function focusedIssueId() {
  if (planState.issueFocusId && planState.issueStack.includes(planState.issueFocusId)) {
    return planState.issueFocusId;
  }
  return planState.issueStack[0] || null;
}

function focusedIssueWindowEl() {
  const id = focusedIssueId();
  return id ? issueWindowById(id) : null;
}

function issueWindowById(id) {
  const key = issueIdOf(id);
  if (!key || !issuePoolEl) return null;
  return issuePoolEl.querySelector(`.plan-issue-window[data-plan-id="${CSS.escape(key)}"]`);
}

function issueScrollerEl(root = focusedIssueWindowEl()) {
  return root?.querySelector(".plan-issue-layout") || null;
}

function saveIssueScrolls() {
  const scrolls = {};
  issuePoolEl?.querySelectorAll(".plan-issue-window[data-plan-id]").forEach((el) => {
    const scroller = issueScrollerEl(el);
    if (scroller) scrolls[el.dataset.planId] = scroller.scrollTop;
  });
  return scrolls;
}

function restoreIssueScrolls(scrolls) {
  for (const [id, top] of Object.entries(scrolls || {})) {
    const scroller = issueScrollerEl(issueWindowById(id));
    if (scroller) scroller.scrollTop = top;
  }
}

function promoteIssueWindow(id) {
  const key = issueIdOf(id);
  if (!key) return;
  const idx = planState.issueStack.indexOf(key);
  if (idx > 0) planState.issueStack.splice(idx, 1);
  if (idx !== 0) planState.issueStack.unshift(key);
  planState.issueFocusId = key;
  planState.issueId = key;
}

function focusIssueWindow(id) {
  const key = issueIdOf(id);
  if (!key || !planState.issueStack.includes(key)) return;
  if (planState.issueFocusId === key) return;
  planState.issueFocusId = key;
  planState.issueId = key;
  if (planState.issues[key]) selectIssue(key, { group: planState.focusGroup || "map" });
  else renderIssuePopup();
}

function switchIssueWindow(delta) {
  const entries = planState.issueStack;
  if (entries.length < 2) return;
  const current = Math.max(0, entries.indexOf(focusedIssueId()));
  focusIssueWindow(entries[(current + delta + entries.length) % entries.length]);
}

function closeIssueWindow(id) {
  const key = issueIdOf(id);
  const idx = planState.issueStack.indexOf(key);
  if (idx < 0) return;
  planState.issueStack.splice(idx, 1);
  forgetLinearIssue(key);
  if (!planState.issueStack.length) {
    closeIssuePopup();
    return;
  }
  if (planState.issueFocusId === key) {
    planState.issueFocusId = planState.issueStack[Math.min(idx, planState.issueStack.length - 1)];
  }
  planState.issueId = focusedIssueId();
  renderIssuePopup();
}

function closeIssuePopup() {
  closeIssueHints();
  planState.issueOpen = false;
  planState.issueId = null;
  planState.issueFocusId = null;
  planState.issueStack = [];
  forgetAllLinearIssues();
  if (issueOverlayEl) {
    issueOverlayEl.hidden = true;
    issueOverlayEl.classList.remove("is-stack");
  }
  if (issueMasterEl) issueMasterEl.innerHTML = "";
  if (issueStackEl) {
    issueStackEl.innerHTML = "";
    issueStackEl.hidden = true;
  }
  if (issueDividerEl) issueDividerEl.hidden = true;
}

function scrollIssuePopup(delta) {
  const scroller = issueScrollerEl();
  if (!scroller) return;
  const step = Math.max(72, Math.round(scroller.clientHeight * 0.35));
  scroller.scrollBy(0, delta * step);
}

function issueHintLabels(count) {
  if (count <= 0) return [];
  let width = 1;
  while (ISSUE_HINT_CHARS.length ** width < count) width += 1;
  const labels = [];
  for (let i = 0; i < count; i += 1) {
    let n = i;
    let label = "";
    for (let w = 0; w < width; w += 1) {
      label = ISSUE_HINT_CHARS[n % ISSUE_HINT_CHARS.length] + label;
      n = Math.floor(n / ISSUE_HINT_CHARS.length);
    }
    labels.push(label);
  }
  return labels;
}

function issueHintTargets() {
  const root = issuePoolEl || issueOverlayEl;
  if (!root) return [];
  const bounds = root.getBoundingClientRect();
  return [...root.querySelectorAll("a[href], button")].filter((el) => {
    if (el.disabled) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    return (
      rect.bottom > bounds.top &&
      rect.top < bounds.bottom &&
      rect.right > bounds.left &&
      rect.left < bounds.right
    );
  });
}

function closeIssueHints() {
  issueHintState.open = false;
  issueHintState.typed = "";
  issueHintState.items = [];
  issueOverlayEl?.querySelector(".plan-issue-hints")?.remove();
}

function paintIssueHints() {
  const typed = issueHintState.typed;
  for (const item of issueHintState.items) {
    const hit = item.label.startsWith(typed);
    item.hint.hidden = !hit;
    if (!hit) continue;
    item.hint.innerHTML = `<b>${escapeHtml(typed)}</b>${escapeHtml(item.label.slice(typed.length))}`;
  }
}

function startIssueHints() {
  const wasOpen = issueHintState.open;
  closeIssueHints();
  const targets = issueHintTargets();
  if (!targets.length) {
    say("No links");
    return;
  }
  const labels = issueHintLabels(targets.length);
  const layer = document.createElement("div");
  layer.className = "plan-issue-hints";
  const origin = issueOverlayEl.getBoundingClientRect();
  const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  issueHintState.items = targets.map((el, index) => {
    const hint = document.createElement("span");
    hint.className = "plan-issue-hint";
    hint.dataset.hint = labels[index];
    const rect = el.getBoundingClientRect();
    hint.style.left = `${Math.round((rect.left - origin.left) / zoom)}px`;
    hint.style.top = `${Math.round((rect.top - origin.top) / zoom)}px`;
    layer.append(hint);
    return { el, label: labels[index], hint };
  });
  issueOverlayEl.append(layer);
  issueHintState.open = true;
  issueHintState.typed = "";
  paintIssueHints();
  if (!wasOpen) say("Links");
}

function typeIssueHint(key) {
  const typed = `${issueHintState.typed}${key}`;
  const matches = issueHintState.items.filter((item) => item.label.startsWith(typed));
  if (!matches.length) return;
  issueHintState.typed = typed;
  paintIssueHints();
  if (matches.length === 1 && matches[0].label === typed) activateIssueHint(matches[0]);
}

function activateIssueHint(item) {
  const target = item.el;
  closeIssueHints();
  target.click();
}

function handleIssueHintKey(key, event) {
  if (key === "Escape") {
    event.preventDefault();
    closeIssueHints();
    return true;
  }
  if (key === "Backspace") {
    event.preventDefault();
    issueHintState.typed = issueHintState.typed.slice(0, -1);
    paintIssueHints();
    return true;
  }
  if (key === "f" && !event.shiftKey) {
    event.preventDefault();
    startIssueHints();
    return true;
  }
  if (key.length === 1 && ISSUE_HINT_CHARS.includes(key)) {
    event.preventDefault();
    typeIssueHint(key);
    return true;
  }
  return false;
}

const loadIssueDetail = (id, opts = {}) =>
  loadLinearIssue(id, { ...opts, onChange: renderIssuePopup });

async function openIssuePopup(issue) {
  const id = issueIdOf(issue);
  if (!id) return;
  planState.issueOpen = true;
  promoteIssueWindow(id);
  // loadIssueDetail (below) synchronously seeds a loading entry + renders before
  // it awaits, so the first render already shows the loading state.
  if (planState.issues[id]) selectIssue(id, { group: planState.focusGroup || "map" });
  else renderIssuePopup();
  // A copy the shared cache already holds (an open window, or one the Inbox
  // read) shows at once and is reread when it is older than the revalidate
  // window, so a ticket is never shown as it was minutes ago.
  await loadIssueDetail(id, { revalidate: true });
}

function planIssueLink(issue, caption = "") {
  const id = issueIdOf(issue);
  const resolved = id && planState.issues[id] ? { ...planState.issues[id], ...issue, identifier: id } : issue;
  return issueLinkRow(resolved, caption);
}

function renderIssueWindowHtml(id, { focus = false } = {}) {
  const cache = linearIssueEntry(id) || {};
  const issue = issueFromRef(id) || { identifier: id };
  const kind = cardKind(issue);
  const loading = Boolean(cache.loading) && !cache.detail;
  const extraProps = [
    renderLinearIssueProp("Wake", issue.wake ? wakeLabel(issue.wake) : ""),
    issue.workspaces?.[0]
      ? renderLinearIssueProp("Workspace", issue.workspaces[0].name || issue.workspaces[0].id)
      : "",
  ];
  return `<section class="plan-issue-window${focus ? " is-focus" : ""}" data-plan-id="${escapeHtml(id)}" role="document">
    <header class="plan-issue-bar">
      <span class="plan-issue-id">${escapeHtml(issue.identifier || id)}</span>
      <span class="plan-issue-kind is-${escapeHtml(kind)}">${escapeHtml(kind === "foreign" ? "Not yours" : kind)}</span>
      <span class="plan-issue-bar-spacer"></span>
      ${issue.url ? `<button class="plan-card-action is-link" type="button" data-plan-verb="copy" title="Copy Linear URL" aria-label="Copy Linear URL">${LINK_ICON}${COPIED_ICON}</button>` : ""}
      ${issue.githubUrl ? `<button class="plan-card-action is-github" type="button" data-plan-verb="github" title="${escapeHtml(issue.githubUrl)}">${escapeHtml(githubPrLabel(issue.githubUrl))}</button>` : ""}
      <button class="plan-verb" type="button" data-plan-verb="linear">open Linear</button>
      <button class="plan-issue-close" type="button" data-plan-verb="close-issue" aria-label="Close ticket">✕</button>
    </header>
    ${renderLinearIssueLayout(issue, {
      loading,
      error: cache.error || "",
      titleId: focus ? "linearPlanIssueTitle" : "",
      extraProps,
      renderLink: planIssueLink,
      replyToId: linearIssueReplyTo(id),
    })}
  </section>`;
}

function renderIssuePopup() {
  if (!planState.open || !issueOverlayEl || !issueMasterEl || !issueStackEl) return;
  const keepHints = issueHintState.open;
  if (!planState.issueOpen || !planState.issueStack.length) {
    closeIssueHints();
    issueOverlayEl.hidden = true;
    issueOverlayEl.classList.remove("is-stack");
    issueMasterEl.innerHTML = "";
    issueStackEl.innerHTML = "";
    issueStackEl.hidden = true;
    if (issueDividerEl) issueDividerEl.hidden = true;
    return;
  }
  const focusId = focusedIssueId();
  planState.issueFocusId = focusId;
  planState.issueId = focusId;
  const stacked = planState.issueStack.length > 1;
  const scrolls = saveIssueScrolls();
  const composerFocus = captureLinearComposerFocus(issuePoolEl);
  issueOverlayEl.hidden = false;
  issueOverlayEl.classList.toggle("is-stack", stacked);
  if (issueDividerEl) issueDividerEl.hidden = !stacked;
  issueStackEl.hidden = !stacked;
  issueMasterEl.innerHTML = renderIssueWindowHtml(planState.issueStack[0], {
    focus: focusId === planState.issueStack[0],
  });
  issueStackEl.innerHTML = stacked
    ? planState.issueStack
        .slice(1)
        .map((id) => renderIssueWindowHtml(id, { focus: focusId === id }))
        .join("")
    : "";
  restoreIssueScrolls(scrolls);
  issuePoolEl?.querySelectorAll(".plan-issue-window[data-plan-id]").forEach((el) => {
    const windowId = el.dataset.planId;
    bindLinearIssueCompose(el, {
      identifier: windowId,
      getIssue: () => linearIssueEntry(windowId)?.detail || issueFromRef(windowId),
      setIssue: (_id, next) => {
        const cache = linearIssueEntry(windowId);
        if (cache) cache.detail = next;
      },
      render: () => renderIssuePopup(),
      onPosted: () => loadIssueDetail(windowId, { force: true }),
    });
    bindLinearIssueReactions(el, {
      identifier: windowId,
      getIssue: () => linearIssueEntry(windowId)?.detail || null,
      setIssue: (_id, next) => {
        const cache = linearIssueEntry(windowId);
        if (cache) cache.detail = next;
      },
      render: () => renderIssuePopup(),
      // A window closed mid-write was forgotten on purpose (fresh on reopen).
      onReacted: () =>
        planState.issueStack.includes(windowId) ? loadIssueDetail(windowId, { force: true }) : undefined,
    });
  });
  restoreLinearComposerFocus(issuePoolEl, composerFocus);
  if (keepHints) startIssueHints();
}

function render() {
  // Hidden views retain their DOM so late responses cannot reset their scroll
  // positions. Opening the view renders the latest data again.
  if (!planState.open) return;
  viewEl.classList.toggle("is-loading", planState.loading);
  const groups = availableGroups();
  if (groups.length && !groups.includes(planState.focusGroup)) {
    planState.focusGroup = groups[0];
    ensureGroupCaret();
  }
  renderNext();
  renderProjects();
  renderReady();
  renderMap();
  renderIssuePopup();
  renderFocusChrome();
  if (planState.whenOpen) {
    const input = document.querySelector("#linearPlanWhen");
    input?.focus();
    input?.select();
  }
}

function availableGroups() {
  return ["next", "projects", "ready", "map"].filter((group) => {
    if (group === "next") return planState.next.items.length > 0;
    if (group === "projects") return planState.projects.length > 0;
    if (group === "ready") return readyItems().length > 0;
    return mapNodes().length > 0;
  });
}

function renderFocusChrome() {
  if (!viewEl) return;
  viewEl.dataset.focusGroup = planState.focusGroup;
  viewEl.querySelector(".plan-box.is-next")?.classList.toggle("is-active-focus", planState.focusGroup === "next");
  viewEl.querySelector(".plan-box.is-projects")?.classList.toggle(
    "is-active-focus",
    planState.focusGroup === "projects",
  );
  viewEl.querySelector(".plan-box.is-ready")?.classList.toggle("is-active-focus", planState.focusGroup === "ready");
  viewEl.querySelector(".plan-path-stage")?.classList.toggle("is-active-focus", planState.focusGroup === "map");
}

function revealFocused() {
  const selected =
    planState.focusGroup === "projects"
      ? viewEl?.querySelector(".plan-project.is-selected")
      : planState.focusGroup === "next"
        ? viewEl?.querySelector(".plan-next-card.is-selected")
        : planState.focusGroup === "ready"
          ? viewEl?.querySelector(".plan-ready-card.is-selected")
          : viewEl?.querySelector(".plan-map-card.is-focus");
  selected?.scrollIntoView({ block: "nearest" });
}

function groupAnnounce() {
  if (planState.focusGroup === "next") {
    const id = planState.next.items.find((item) => item.identifier === planState.selectedId)?.identifier;
    return id ? `Next · ${id}` : "Next";
  }
  if (planState.focusGroup === "projects") {
    const name = planState.projects.find((project) => project.id === planState.selectedProjectId)?.name;
    return name ? `Projects · ${name}` : "Projects";
  }
  if (planState.focusGroup === "ready") {
    const id = readyItems().find((item) => item.identifier === planState.selectedId)?.identifier;
    return id ? `Ready · ${id}` : "Ready";
  }
  return planState.selectedId ? `Map · ${planState.selectedId}` : "Map";
}

function ensureGroupCaret() {
  if (planState.focusGroup === "next") {
    const items = planState.next.items;
    if (!items.length) return;
    if (items.some((item) => item.identifier === planState.selectedId)) return;
    const id = items[0].identifier;
    planState.selectedId = id;
    planState.selectedProjectId = resolveProjectScope(planState.issues[id], planState.selectedProjectId, issueMap());
    return;
  }
  if (planState.focusGroup === "projects") {
    if (planState.projects.some((project) => project.id === planState.selectedProjectId)) return;
    const first = planState.projects[0];
    if (!first) return;
    planState.selectedProjectId = first.id;
    const nextId = firstIssueInProject(first.id, planState.issues);
    if (nextId) planState.selectedId = nextId;
    return;
  }
  if (planState.focusGroup === "ready") {
    const items = readyItems();
    if (!items.length) return;
    if (items.some((item) => item.identifier === planState.selectedId)) return;
    const id = items[0].identifier;
    planState.selectedId = id;
    planState.selectedProjectId = resolveProjectScope(planState.issues[id], planState.selectedProjectId, issueMap());
    return;
  }
  const nodes = mapNodes();
  if (!nodes.length) return;
  if (!nodes.some((node) => node.identifier === planState.selectedId)) {
    planState.selectedId = nodes[0].identifier;
  }
  planState.mapIndex = Math.max(
    0,
    nodes.findIndex((node) => node.identifier === planState.selectedId),
  );
}

async function loadPlan({ fresh = false } = {}) {
  const generation = ++loadGeneration;
  planState.loading = true;
  planState.error = "";
  render();
  try {
    const res = await fetch(`/api/linear/plan${fresh ? "?fresh=1" : ""}`);
    const json = await res.json().catch(() => ({}));
    if (generation !== loadGeneration) return;
    if (!res.ok) throw new Error(json.error || `Plan failed (${res.status})`);
    planState.configured = Boolean(json.configured);
    planState.tasks = Boolean(json.tasks);
    planState.viewer = json.viewer || "";
    planState.error = json.error || "";
    planState.next = json.next || { items: [], overflow: 0 };
    planState.ready = json.ready || { groups: [], count: 0 };
    planState.projects = json.projects || [];
    planState.issues = json.issues || {};
    if (!planState.issues[planState.selectedId]) {
      planState.selectedId =
        planState.next.items[0]?.identifier ||
        Object.values(planState.issues).find((issue) => issue.mine)?.identifier ||
        null;
    }
    if (planState.selectedId && planState.issues[planState.selectedId]) {
      planState.selectedProjectId = resolveProjectScope(
        planState.issues[planState.selectedId],
        planState.selectedProjectId,
        issueMap(),
      );
    }
    const groups = availableGroups();
    if (groups.length && !groups.includes(planState.focusGroup)) {
      planState.focusGroup = groups[0];
    }
    ensureGroupCaret();
  } catch (error) {
    if (generation !== loadGeneration) return;
    planState.error = error.message || "Unable to load Plan.";
  } finally {
    if (generation === loadGeneration) {
      planState.loading = false;
      render();
      if (searchOverlayEl && !searchOverlayEl.hidden) planSearch.run();
      say(planState.error || `${planState.next.items.length} bottleneck${planState.next.items.length === 1 ? "" : "s"}`);
    }
  }
}

async function taskCommand(verb, body) {
  const res = await fetch(`/api/tasks/${verb}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${verb} failed (${res.status})`);
  if (json.ok === false) throw new Error(json.reason || `${verb} rejected`);
  return json;
}

// The ticket's WAKE task id, ingesting it first when needed. Called only right
// before an explicit Plan verb, so the ingest carries `revive: true`: a ticket
// completed in WAKE earlier (a history tombstone) comes back as a fresh live
// task instead of the store's "stale re-delivery stays gone". `fresh` skips the
// plan's issue.wake.id, which goes stale when the task is finished elsewhere
// after the Plan loaded.
async function ensureLinearTask(issue, { fresh = false } = {}) {
  if (!fresh && issue.wake?.id) return issue.wake.id;
  const id = `linear:${issue.identifier}`;
  await taskCommand("ingest", {
    source: "linear",
    items: [
      {
        id,
        title: `${issue.identifier} · ${issue.title}`.trim(),
        sourceRef: { source: "linear", key: issue.identifier },
        deepLink: issue.url,
        type: "ticket",
        revive: true,
      },
    ],
  });
  return id;
}

// sleep/pick/wait answer {ok:true, noop:true} only when the id is not a live
// task, so a noop means the verb did nothing. Retry once through a fresh
// ensure (revives a done ticket, replaces a stale id); a second noop (e.g. an
// older server that ignores `revive`) throws, so planState.verbError says so.
async function linearTaskVerb(issue, verb, body = {}) {
  let json = await taskCommand(verb, { ...body, id: await ensureLinearTask(issue) });
  if (json?.noop) {
    json = await taskCommand(verb, { ...body, id: await ensureLinearTask(issue, { fresh: true }) });
  }
  if (json?.noop) throw new Error(`${issue.identifier} has no WAKE task, so ${verb} did nothing.`);
  return json;
}

async function runVerb(verb, issue = selectedIssue(), source = null) {
  if (!issue) return;
  planState.verbError = "";
  try {
    if (verb === "close-issue") {
      closeIssueWindow(issue.identifier);
      return;
    }
    if (verb === "expand") {
      await openIssuePopup(issue);
      return;
    }
    if (verb === "copy") {
      if (!issue.url) throw new Error("No Linear URL for that issue.");
      await copyText(issue.url);
      flashCopied(source);
      setStatus(`Copied ${issue.identifier}`);
      return;
    }
    if (verb === "github") {
      if (!issue.githubUrl) throw new Error("No GitHub link on that issue.");
      window.open(issue.githubUrl, "_blank", "noopener,noreferrer");
      setStatus(`Opened ${githubLinkLabel(issue.githubUrl)}`);
      return;
    }
    if (verb === "linear") {
      if (!issue.url) throw new Error("No Linear URL for that issue.");
      await openInLinearApp(issue.url, { fallbackToBrowser: false });
      setStatus(`Opened ${issue.identifier} in Linear`);
      return;
    }
    if (verb === "workspace") {
      const workspace = issue.workspaces?.[0];
      if (!workspace) throw new Error("No workspace attached to that ticket.");
      closeLinearPlan();
      await openWorkspace(workspace.id);
      setStatus(`Opened ${workspace.name || workspace.id}`);
      return;
    }
    if (!planState.tasks || !tasksEnabled()) {
      throw new Error("WAKE is off.");
    }
    if (verb === "sleep" && !planState.whenOpen) {
      planState.whenOpen = true;
      render();
      return;
    }
    if (verb === "sleep") {
      const input = document.querySelector("#linearPlanWhen");
      const parsed = parseWhen(input?.value || "1d", Date.now(), whenOptions());
      if (!parsed.ok) throw new Error(parsed.error || "Need a future sleep time.");
      await linearTaskVerb(issue, "sleep", { date: parsed.at });
      planState.whenOpen = false;
      setStatus(`Slept ${issue.identifier}`);
    } else if (verb === "pick") {
      await linearTaskVerb(issue, "pick");
      setStatus(`Picked ${issue.identifier} into Today`);
    } else if (verb === "wait") {
      const blockerId = (issue.blockedBy || []).find((id) => planState.issues[id]) || issue.blockedBy?.[0];
      if (!blockerId) throw new Error("Nothing is blocking this issue.");
      const blocker = planState.issues[blockerId];
      const parsed = parseWhen("3d", Date.now(), whenOptions());
      if (!parsed.ok) throw new Error(parsed.error || "Need a wait backstop.");
      await linearTaskVerb(issue, "wait", {
        who: blocker?.assignee || blockerId,
        backstop: parsed.at,
      });
      setStatus(`Waiting on ${blockerId}`);
    }
    await loadPlan({ fresh: true });
  } catch (error) {
    planState.verbError = error.message || "That verb failed.";
    render();
    setStatus(planState.verbError);
  }
}

function onViewClick(event) {
  const refresh = event.target.closest("[data-plan-refresh]");
  if (refresh) {
    event.preventDefault();
    void loadPlan({ fresh: true });
    return;
  }
  const ticketLink = event.target.closest("a[href]");
  if (ticketLink && issueOverlayEl?.contains(ticketLink)) {
    const id = linearTicketIdFromInput(ticketLink.getAttribute("href") || ticketLink.href || "");
    if (id) {
      event.preventDefault();
      event.stopPropagation();
      void openIssuePopup({ identifier: id, url: ticketLink.href });
      return;
    }
    return;
  }
  const verb = event.target.closest("[data-plan-verb]");
  if (verb) {
    event.preventDefault();
    event.stopPropagation();
    const card = verb.closest("[data-plan-id]");
    const issue = (card && issueFromRef(card.dataset.planId)) || selectedIssue();
    void runVerb(verb.dataset.planVerb, issue, verb);
    return;
  }
  if (event.target.closest("[data-issue-compose], .plan-issue-compose, [data-issue-verb]")) {
    const issueWindow = event.target.closest(".plan-issue-window[data-plan-id]");
    if (issueWindow && issueWindow.dataset.planId !== focusedIssueId()) {
      focusIssueWindow(issueWindow.dataset.planId);
    }
    return;
  }
  const issueWindow = event.target.closest(".plan-issue-window[data-plan-id]");
  if (issueWindow && issueOverlayEl?.contains(issueWindow)) {
    event.preventDefault();
    focusIssueWindow(issueWindow.dataset.planId);
    return;
  }
  const project = event.target.closest("[data-plan-project]");
  if (project) {
    event.preventDefault();
    selectProject(project.dataset.planProject);
    return;
  }
  const card = event.target.closest("[data-plan-id]");
  if (card) {
    event.preventDefault();
    const group = card.closest("[data-plan-list=next]")
      ? "next"
      : card.closest("[data-plan-list=ready]")
        ? "ready"
        : "map";
    selectIssue(card.dataset.planId, { group });
  }
}

export function isLinearPlanOpen() {
  return planState.open;
}

export function closeLinearPlan({ restoreFocus = true } = {}) {
  if (!planState.open) return;
  planState.open = false;
  planState.whenOpen = false;
  closePlanSearch({ restoreFocus: false });
  closeIssueHints();
  viewEl.hidden = true;
  if (pageTitleEl) pageTitleEl.hidden = true;
  tabsEl.hidden = false;
  toggleEl.classList.remove("active");
  toggleEl.setAttribute("aria-pressed", "false");
  toggleEl.setAttribute("aria-label", "Linear plan");
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  if (restoreFocus) document.querySelector("#keyboardSink")?.focus();
}

function openLinearPlan() {
  if (planState.open) return;
  window.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "linear-plan" } }));
  planState.open = true;
  viewEl.hidden = false;
  if (pageTitleEl) pageTitleEl.hidden = false;
  tabsEl.hidden = true;
  toggleEl.classList.add("active");
  toggleEl.setAttribute("aria-pressed", "true");
  toggleEl.setAttribute("aria-label", "Linear plan");
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  viewEl.focus({ preventScroll: true });
  void loadPlan();
}

export function toggleLinearPlan() {
  if (planState.open) closeLinearPlan();
  else openLinearPlan();
}

function cycleGroup(delta) {
  const groups = availableGroups();
  if (!groups.length) return;
  const idx = groups.indexOf(planState.focusGroup);
  planState.focusGroup = groups[(idx < 0 ? 0 : idx + delta + groups.length) % groups.length];
  ensureGroupCaret();
  render();
  revealFocused();
  say(groupAnnounce());
}

function focusMap() {
  if (!availableGroups().includes("map")) return;
  planState.focusGroup = "map";
  ensureGroupCaret();
  render();
  revealFocused();
  say(groupAnnounce());
}

function moveInGroup(delta) {
  if (planState.focusGroup === "next") {
    const items = planState.next.items;
    if (!items.length) return;
    const idx = Math.max(0, items.findIndex((item) => item.identifier === planState.selectedId));
    const next = items[(idx + delta + items.length) % items.length];
    selectIssue(next.identifier, { group: "next" });
    say(`Next · ${next.identifier}`);
    return;
  }
  if (planState.focusGroup === "projects") {
    const items = planState.projects;
    if (!items.length) return;
    const idx = Math.max(0, items.findIndex((item) => item.id === planState.selectedProjectId));
    const project = items[(idx + delta + items.length) % items.length];
    selectProject(project.id);
    say(`Projects · ${project.name}`);
    return;
  }
  if (planState.focusGroup === "ready") {
    const items = readyItems();
    if (!items.length) return;
    const idx = Math.max(0, items.findIndex((item) => item.identifier === planState.selectedId));
    const next = items[(idx + delta + items.length) % items.length];
    selectIssue(next.identifier, { group: "ready" });
    say(`Ready · ${next.identifier}`);
    return;
  }
  const nodes = mapNodes();
  if (!nodes.length) return;
  planState.mapIndex = (planState.mapIndex + delta + nodes.length) % nodes.length;
  const issue = nodes[planState.mapIndex];
  selectIssue(issue.identifier, { group: "map" });
  say(`Map · ${issue.identifier}`);
}

// The gg/G dispatcher, shared by the group list and the issue popup so both jump
// with the same "g then g = top, G = bottom" contract as the rest of the app.
// Mirrors keyboard.js handleJumpKey over the shared overlaysSlice.pendingG latch, but
// takes the boundary action as a callback since the two surfaces jump different
// things (list selection vs popup scroll).
function planJumpKey(key, jump) {
  if (key === "G") {
    overlaysSlice.set({ pendingG: false });
    jump("bottom");
    return true;
  }
  if (key !== "g") return false;
  if (overlaysSlice.get().pendingG) {
    overlaysSlice.set({ pendingG: false });
    jump("top");
  } else {
    overlaysSlice.set({ pendingG: true });
    window.setTimeout(() => {
      overlaysSlice.set({ pendingG: false });
    }, 900);
  }
  return true;
}

// gg/G on the group list: select the first/last item of the focused group.
function jumpInGroup(where) {
  const pick = (items) => (where === "top" ? items[0] : items[items.length - 1]);
  if (planState.focusGroup === "next") {
    const items = planState.next.items;
    if (!items.length) return;
    const next = pick(items);
    selectIssue(next.identifier, { group: "next" });
    say(`Next · ${next.identifier}`);
    return;
  }
  if (planState.focusGroup === "projects") {
    const items = planState.projects;
    if (!items.length) return;
    const project = pick(items);
    selectProject(project.id);
    say(`Projects · ${project.name}`);
    return;
  }
  if (planState.focusGroup === "ready") {
    const items = readyItems();
    if (!items.length) return;
    const next = pick(items);
    selectIssue(next.identifier, { group: "ready" });
    say(`Ready · ${next.identifier}`);
    return;
  }
  const nodes = mapNodes();
  if (!nodes.length) return;
  planState.mapIndex = where === "top" ? 0 : nodes.length - 1;
  const issue = nodes[planState.mapIndex];
  selectIssue(issue.identifier, { group: "map" });
  say(`Map · ${issue.identifier}`);
}

// gg/G in the open issue popup: scroll its body to top/bottom.
function jumpIssuePopup(where) {
  const scroller = issueScrollerEl();
  if (scroller) scroller.scrollTo(0, where === "top" ? 0 : scroller.scrollHeight);
}

export function handleLinearPlanKeydown(event) {
  const key = normalizedKey(event);
  if (searchOverlayEl && !searchOverlayEl.hidden) return true;
  // The reaction picker is a portal, not a focus group: its search, grid
  // arrows, Tab loop and Escape own the keyboard while focused.
  if (linearReactionPickerContains(event.target)) return true;
  // Enter/Space on a keyboard-focused reaction chip or add button presses it.
  if (isLinearReactionKeyPress(event)) return true;
  const typing =
    event.target &&
    ["INPUT", "TEXTAREA"].includes(event.target.tagName);
  if (typing) {
    if (key === "Escape") {
      event.preventDefault();
      planState.whenOpen = false;
      render();
    }
    if (key === "Enter" && event.target.id === "linearPlanWhen") {
      event.preventDefault();
      void runVerb("sleep");
    }
    return true;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  if (key === "z") {
    event.preventDefault();
    closeLinearPlan();
    return true;
  }
  if (key === "/") {
    event.preventDefault();
    showPlanSearch();
    return true;
  }
  if (key === "Escape") {
    event.preventDefault();
    if (issueHintState.open) {
      closeIssueHints();
      return true;
    }
    if (planState.issueOpen) {
      closeIssueWindow(focusedIssueId());
      return true;
    }
    if (planState.whenOpen) {
      planState.whenOpen = false;
      render();
    } else closeLinearPlan();
    return true;
  }
  if (planState.issueOpen) {
    if (issueHintState.open && handleIssueHintKey(key, event)) return true;
    if (key === "Enter") {
      event.preventDefault();
      closeIssueWindow(focusedIssueId());
      return true;
    }
    if (key === "J") {
      event.preventDefault();
      switchIssueWindow(1);
      return true;
    }
    if (key === "K") {
      event.preventDefault();
      switchIssueWindow(-1);
      return true;
    }
    if (key === "j" || key === "ArrowDown") {
      event.preventDefault();
      scrollIssuePopup(1);
      return true;
    }
    if (key === "k" || key === "ArrowUp") {
      event.preventDefault();
      scrollIssuePopup(-1);
      return true;
    }
    if (key === "g" || key === "G") {
      event.preventDefault();
      planJumpKey(key, jumpIssuePopup);
      return true;
    }
    if (key === "f") {
      event.preventDefault();
      startIssueHints();
      return true;
    }
    if (key === "c") {
      event.preventDefault();
      focusLinearIssueComposer(focusedIssueWindowEl());
      return true;
    }
    if (key === "o") {
      event.preventDefault();
      void runVerb("linear", issueFromRef(focusedIssueId()) || selectedIssue());
      return true;
    }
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
  if (key === "g" || key === "G") {
    event.preventDefault();
    planJumpKey(key, jumpInGroup);
    return true;
  }
  if (key === "Enter") {
    event.preventDefault();
    if (planState.focusGroup === "projects") {
      focusMap();
      return true;
    }
    void runVerb("expand");
    return true;
  }
  if (key === "r") {
    event.preventDefault();
    void loadPlan({ fresh: true });
    return true;
  }
  if (key === "p") {
    event.preventDefault();
    void runVerb("pick");
    return true;
  }
  if (key === "s") {
    event.preventDefault();
    void runVerb("sleep");
    return true;
  }
  if (key === "w") {
    event.preventDefault();
    void runVerb("wait");
    return true;
  }
  if (key === "o") {
    event.preventDefault();
    void runVerb("linear");
    return true;
  }
  return true;
}

function renderPlanSearchResults(results, selectedIndex) {
  if (!searchResultsEl) return;
  const fragment = document.createDocumentFragment();
  results.forEach((hit, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result linear-plan-search-result";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === selectedIndex));
    button.classList.toggle("selected", index === selectedIndex);
    const badge = document.createElement("span");
    badge.className = "search-result-badge";
    badge.textContent = hit.type === "project" ? "project" : "ticket";
    const title = document.createElement("span");
    title.className = "search-result-title";
    title.textContent = hit.title;
    const path = document.createElement("span");
    path.className = "search-result-path";
    path.textContent = hit.path;
    button.append(badge, title, path);
    button.addEventListener("click", () => {
      planSearch.setSelected(index);
      planSearch.choose();
    });
    fragment.append(button);
  });
  if (!results.length) {
    const empty = document.createElement("div");
    empty.className = "search-empty";
    empty.textContent = planState.loading ? "Loading Plan…" : "No matching tickets or projects";
    fragment.append(empty);
  }
  searchResultsEl.replaceChildren(fragment);
  searchResultsEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
}

const planSearch = createSearchOverlay({
  overlayEl: searchOverlayEl,
  inputEl: searchInputEl,
  search: (query) =>
    searchPlanItems(query, { issues: planState.issues, projects: planState.projects }),
  render: renderPlanSearchResults,
  onChoose: (hit) => {
    if (!hit) return;
    planSearch.close({ restoreFocus: false });
    closeIssuePopup();
    if (hit.type === "project") {
      selectProject(hit.id);
    } else {
      const inNext = planState.next.items.some((item) => item.identifier === hit.id);
      const inReady = readyItems().some((item) => item.identifier === hit.id);
      selectIssue(hit.id, { group: inNext ? "next" : inReady ? "ready" : "map" });
    }
    viewEl?.focus({ preventScroll: true });
    (
      viewEl?.querySelector("[data-plan-id].is-focus") ||
      viewEl?.querySelector("[data-plan-id].is-selected") ||
      viewEl?.querySelector(".plan-project.is-selected")
    )?.scrollIntoView({ block: "nearest" });
  },
  keyOf: normalizedKey,
  onClose: ({ restoreFocus }) => {
    if (restoreFocus) viewEl?.focus({ preventScroll: true });
  },
});

function showPlanSearch() {
  planSearch.show();
}

function closePlanSearch(opts) {
  planSearch.close(opts);
}

export function initLinearPlan() {
  if (!viewEl || !toggleEl) return;
  toggleEl.addEventListener("click", openLinearPlan);
  viewEl.addEventListener("click", onViewClick);
  issueOverlayEl?.addEventListener("click", (event) => {
    if (event.target === issueOverlayEl) closeIssuePopup();
  });
  // input / keydown / backdrop-click are wired by createSearchOverlay (planSearch).
  window.addEventListener("top-level-view:open", (event) => {
    if (event.detail?.view !== "linear-plan") closeLinearPlan({ restoreFocus: false });
  });
}
