// linear-issue-view.js — shared Linear ticket body (doc + status props +
// chronological activity). Plan and Inbox both render this; host chrome
// (Plan stack bar, Inbox notification bar) stays in the caller. DOM-free
// HTML so probes can import it.

import { escapeHtml, requestTimeAgo } from "/js/core/util.js";
import { buildLinearIssueActivity, githubLinkLabel } from "../../../../shared/linear-plan-model.js";

export function linearIssueChipClass(stateType) {
  if (stateType === "started") return "is-progress";
  if (stateType === "completed" || stateType === "canceled") return "is-done";
  return "is-todo";
}

function linearIssueShortDate(value) {
  if (!value) return "";
  const date = /T/.test(String(value)) ? new Date(value) : new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function renderLinearIssueMarkdown(text, { emptyHtml = `<p class="plan-issue-empty">No description</p>` } = {}) {
  const raw = String(text || "").trim();
  if (!raw) return emptyHtml;
  if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
    return `<p>${escapeHtml(raw)}</p>`;
  }
  return DOMPurify.sanitize(marked.parse(raw), { USE_PROFILES: { html: true } });
}

const AVATAR_TONES = [
  "lavender",
  "blue",
  "sapphire",
  "teal",
  "green",
  "yellow",
  "peach",
  "maroon",
  "pink",
  "mauve",
];

function activityInitials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function activityTone(name) {
  let hash = 0;
  for (const ch of String(name || "")) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

function renderActivityAvatar(name) {
  const tone = activityTone(name);
  return `<span class="plan-issue-avatar" style="--avatar-tone: var(--${tone})">${escapeHtml(activityInitials(name))}</span>`;
}

function linearIssueActivityTime(value) {
  const label = requestTimeAgo(value);
  if (!label) return linearIssueShortDate(value);
  if (label === "just now" || /[hm] ago$/.test(label)) return label;
  const days = Number((label.match(/^(\d+)d ago$/) || [])[1]);
  if (days && days < 14) return label;
  return linearIssueShortDate(value);
}

// Reactions: one chip per emoji (glyph or workspace-emoji image + count) and
// an add button. A comment with none keeps just a quiet add button in its
// header, so empty comments cost no extra row. linear-issue-reactions.js binds
// these by their data-reaction-* attributes (never data-comment-id, which the
// Inbox's comment reveal queries).
const ADD_REACTION_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="7" cy="8.5" r="5.25" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="5.2" cy="7.4" r="0.8" fill="currentColor"/><circle cx="8.8" cy="7.4" r="0.8" fill="currentColor"/><path d="M4.9 10.1c.6.8 1.3 1.2 2.1 1.2s1.5-.4 2.1-1.2" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M13 1.5v4M11 3.5h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;

function reactionPeople(users, count) {
  const names = (users || []).filter(Boolean).slice(0, count);
  if (!names.length) return `${count} ${count === 1 ? "person" : "people"}`;
  const others = count - names.length;
  if (others > 0) names.push(`${others} ${others === 1 ? "other" : "others"}`);
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

function renderReactionGlyph(reaction) {
  if (reaction.imageUrl) {
    return `<img class="plan-issue-reaction-image" src="${escapeHtml(reaction.imageUrl)}" alt="" loading="lazy" decoding="async">`;
  }
  return escapeHtml(reaction.glyph || `:${reaction.emoji}:`);
}

function reactionTargetAttrs(issueId, commentId) {
  return `data-reaction-issue="${escapeHtml(issueId)}" data-reaction-comment="${escapeHtml(commentId)}"`;
}

function renderReactionAdd(issueId, commentId, { className = "" } = {}) {
  const label = commentId ? "Add reaction to this comment" : "Add reaction to this issue";
  return `<button class="plan-issue-reaction-add${className ? ` ${className}` : ""}" type="button" data-issue-verb="react" ${reactionTargetAttrs(issueId, commentId)} aria-haspopup="dialog" aria-expanded="false" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${ADD_REACTION_ICON}</button>`;
}

export function renderLinearIssueReactions(reactions, { issueId = "", commentId = "", always = false } = {}) {
  const list = Array.isArray(reactions) ? reactions.filter((row) => row?.emoji && row.count > 0) : [];
  if (!issueId || (!list.length && !always)) return "";
  const chips = list
    .map((reaction) => {
      const shortcode = `:${reaction.emoji}:`;
      const who = `${reactionPeople(reaction.users, reaction.count)} reacted with ${shortcode}`;
      const action = reaction.mine ? `Remove your ${shortcode} reaction` : `React with ${shortcode}`;
      return `<button class="plan-issue-reaction${reaction.mine ? " is-mine" : ""}" type="button" data-issue-verb="reaction" ${reactionTargetAttrs(issueId, commentId)} data-emoji="${escapeHtml(reaction.emoji)}" aria-pressed="${reaction.mine ? "true" : "false"}" title="${escapeHtml(who)}" aria-label="${escapeHtml(`${action} · ${who}`)}">
        <span class="plan-issue-reaction-emoji">${renderReactionGlyph(reaction)}</span>
        <span class="plan-issue-reaction-count">${escapeHtml(String(reaction.count))}</span>
      </button>`;
    })
    .join("");
  return `<div class="plan-issue-reactions${list.length ? "" : " is-empty"}" ${reactionTargetAttrs(issueId, commentId)}>${chips}${renderReactionAdd(issueId, commentId)}</div>`;
}

function renderActivityItem(item, { issueId = "", replyToId = "", inThread = false } = {}) {
  const author = item?.author || "Linear";
  const when = linearIssueActivityTime(item?.createdAt);
  const time = when
    ? `<time datetime="${escapeHtml(item?.createdAt || "")}">${escapeHtml(when)}</time>`
    : "";
  if (item?.kind === "comment") {
    const commentId = item.id || "";
    const canReply = Boolean(!inThread && issueId && commentId);
    const replies = inThread
      ? ""
      : (item.replies || [])
          .map((row) => renderActivityItem(row, { issueId, replyToId, inThread: true }))
          .join("");
    const replyOpen = Boolean(canReply && replyToId === commentId);
    const canReact = Boolean(issueId && commentId);
    const reactions = canReact
      ? renderLinearIssueReactions(item.reactions, { issueId, commentId })
      : "";
    const headAdd = canReact && !reactions
      ? renderReactionAdd(issueId, commentId, { className: "is-quiet" })
      : "";
    return `<li class="plan-issue-comment" data-activity-kind="comment"${commentId ? ` data-comment-id="${escapeHtml(commentId)}"` : ""}>
      ${renderActivityAvatar(author)}
      <div class="plan-issue-comment-body">
        <div class="plan-issue-comment-head">
          <span class="plan-issue-comment-author">${escapeHtml(author)}</span>
          <span class="plan-issue-comment-meta">${time}${headAdd}</span>
        </div>
        <div class="markdown-body">${renderLinearIssueMarkdown(item.body || "", { emptyHtml: "" })}</div>
        ${reactions}
        ${replies ? `<ol class="plan-issue-replies">${replies}</ol>` : ""}
        ${canReply ? `<button class="plan-issue-reply-btn" type="button" data-issue-verb="reply" data-comment-id="${escapeHtml(commentId)}">${replyOpen ? "Cancel" : "Reply"}</button>` : ""}
        ${replyOpen ? renderLinearIssueComposer({ identifier: issueId, parentId: commentId, placeholder: `Reply to ${author}…`, submitLabel: "Reply" }) : ""}
      </div>
    </li>`;
  }
  return `<li class="plan-issue-event" data-activity-kind="${escapeHtml(item?.kind || "event")}">
    ${renderActivityAvatar(author)}
    <div class="plan-issue-event-body">
      <span class="plan-issue-event-author">${escapeHtml(author)}</span>
      <span class="plan-issue-event-text">${escapeHtml(item?.text || "")}</span>
    </div>
    ${time}
  </li>`;
}

function renderLinearIssueComposer({
  identifier = "",
  parentId = "",
  placeholder = "Leave a comment…",
  submitLabel = "Comment",
} = {}) {
  if (!identifier) return "";
  const composeKey = parentId || "root";
  return `<form class="plan-issue-compose" data-issue-id="${escapeHtml(identifier)}" data-parent-id="${escapeHtml(parentId)}">
    <textarea class="plan-issue-compose-input" data-issue-compose="${escapeHtml(composeKey)}" rows="2" placeholder="${escapeHtml(placeholder)}"></textarea>
    <div class="plan-issue-compose-bar">
      <span class="plan-issue-compose-hint">⌘↵ to ${escapeHtml(submitLabel.toLowerCase())}</span>
      <span class="plan-issue-compose-error" data-issue-compose-error hidden></span>
      <button class="plan-verb" type="submit">${escapeHtml(submitLabel)}</button>
    </div>
  </form>`;
}

function renderLinearIssueActivity(issue, { replyToId = "" } = {}) {
  const items = Array.isArray(issue?.activity) && issue.activity.length
    ? issue.activity
    : buildLinearIssueActivity(issue);
  const issueId = issue?.identifier || "";
  const list = items.length
    ? `<ol class="plan-issue-activity-list">
      ${items.map((item) => renderActivityItem(item, { issueId, replyToId })).join("")}
    </ol>`
    : "";
  if (!list && !issueId) return "";
  return `<section class="plan-issue-activity">
    <h3>Activity</h3>
    ${list || `<p class="plan-issue-empty">No activity yet</p>`}
  </section>`;
}

export function renderLinearIssueProp(label, value, { html = false } = {}) {
  if (value == null || value === "") return "";
  const dd = html ? value : escapeHtml(String(value));
  return `<div class="plan-issue-prop"><dt>${escapeHtml(label)}</dt><dd>${dd}</dd></div>`;
}

export function renderLinearIssueChips(issue, extra = []) {
  const chips = [];
  if (issue?.state) {
    chips.push(
      `<span class="issue-chip ${linearIssueChipClass(issue.stateType)}">${escapeHtml(issue.state)}</span>`,
    );
  }
  if (issue?.priority) {
    chips.push(
      `<span class="issue-chip${/urgent|high/i.test(issue.priority) ? " is-priority" : ""}">${escapeHtml(issue.priority)}</span>`,
    );
  }
  if (issue?.assignee && !issue.mine) {
    chips.push(`<span class="issue-chip">${escapeHtml(issue.assignee)}</span>`);
  }
  if (issue?.projectName) {
    chips.push(`<span class="issue-chip">${escapeHtml(issue.projectName)}</span>`);
  }
  if (issue?.githubUrl) {
    chips.push(
      `<span class="issue-chip is-github">${escapeHtml(githubLinkLabel(issue.githubUrl))}</span>`,
    );
  }
  for (const chip of extra) chips.push(chip);
  return chips.join("");
}

function renderLinearIssueHref(issue, caption = "") {
  if (!issue?.identifier && !issue?.url) return "";
  const id = issue.identifier || "";
  const url = issue.url || "";
  if (!url) return "";
  const title = caption
    ? `${caption} · ${issue.title || "Untitled"}`
    : issue.title || id || "Untitled";
  return `<a class="plan-issue-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
    <span class="plan-issue-link-id">${escapeHtml(id || "link")}</span>
    <span class="plan-issue-link-title">${escapeHtml(title)}</span>
  </a>`;
}

function statusProp(issue) {
  if (!issue?.state) return "";
  return renderLinearIssueProp(
    "Status",
    `<span class="issue-chip ${linearIssueChipClass(issue.stateType)}">${escapeHtml(issue.state)}</span>`,
    { html: true },
  );
}

function priorityProp(issue) {
  if (!issue?.priority) return "";
  return renderLinearIssueProp(
    "Priority",
    `<span class="issue-chip${/urgent|high/i.test(issue.priority) ? " is-priority" : ""}">${escapeHtml(issue.priority)}</span>`,
    { html: true },
  );
}

export function renderLinearIssueProps(issue, extra = []) {
  const labels = (issue?.labels || [])
    .map((label) => label?.name || label)
    .filter(Boolean)
    .join(", ");
  return [
    statusProp(issue),
    priorityProp(issue),
    renderLinearIssueProp("Assignee", issue?.assignee || (issue?.mine ? "You" : "")),
    renderLinearIssueProp("Creator", issue?.creator),
    renderLinearIssueProp("Project", issue?.projectName || (issue?.mine ? "No project" : "")),
    renderLinearIssueProp("Team", issue?.team),
    renderLinearIssueProp("Cycle", issue?.cycle),
    renderLinearIssueProp(
      "Estimate",
      issue?.estimate != null && issue.estimate !== "" ? String(issue.estimate) : "",
    ),
    renderLinearIssueProp("Due", linearIssueShortDate(issue?.dueDate)),
    ...extra,
    issue?.githubUrl
      ? renderLinearIssueProp("GitHub", githubLinkLabel(issue.githubUrl))
      : "",
    labels ? renderLinearIssueProp("Labels", labels) : "",
    renderLinearIssueProp("Updated", linearIssueShortDate(issue?.updatedAt)),
    renderLinearIssueProp("Created", linearIssueShortDate(issue?.createdAt)),
  ].join("");
}

export function renderLinearIssueLayout(issue, {
  loading = false,
  error = "",
  titleId = "",
  leadHtml = "",
  extraProps = [],
  renderLink = renderLinearIssueHref,
  replyToId = "",
  compose = true,
} = {}) {
  const title = issue?.title || (loading ? "Loading…" : "Untitled");
  const titleAttr = titleId ? ` id="${escapeHtml(titleId)}"` : "";
  const props = renderLinearIssueProps(issue, extraProps);
  const parent = issue?.parent ? renderLink(issue.parent, "Parent") : "";
  const children = (issue?.children || []).map((row) => renderLink(row)).join("");
  const relations = [
    ...(issue?.blockedBy || []).map((row) =>
      renderLink(typeof row === "string" ? { identifier: row } : row, "Blocks you"),
    ),
    ...(issue?.blocks || []).map((row) =>
      renderLink(typeof row === "string" ? { identifier: row } : row, "Waiting"),
    ),
    ...(issue?.related || []).map((row) => renderLink(row.issue || row, row.type || "Related")),
  ].join("");
  const attachments = (issue?.attachments || [])
    .filter((row) => row.url)
    .map((row) => {
      const label = row.title || githubLinkLabel(row.url) || row.url;
      return `<a class="plan-issue-link" href="${escapeHtml(row.url)}" target="_blank" rel="noopener noreferrer">
        <span class="plan-issue-link-id">${escapeHtml(row.sourceType || "link")}</span>
        <span class="plan-issue-link-title">${escapeHtml(label)}</span>
      </a>`;
    })
    .join("");
  const showCompose = Boolean(compose && !loading && issue?.identifier);
  return `<div class="plan-issue-body">
    <div class="plan-issue-layout">
      <article class="plan-issue-doc">
        ${leadHtml}
        <h1 class="plan-issue-title"${titleAttr}>${escapeHtml(title)}</h1>
        ${error ? `<p class="plan-issue-empty">${escapeHtml(error)}</p>` : ""}
        ${loading ? `<p class="plan-issue-empty">Loading ticket…</p>` : ""}
        ${parent ? `<div class="plan-issue-section"><h3>Parent</h3>${parent}</div>` : ""}
        ${!loading || issue?.description ? `<div class="markdown-body">${renderLinearIssueMarkdown(issue?.description || "")}</div>` : ""}
        ${!loading && Array.isArray(issue?.reactions) ? renderLinearIssueReactions(issue.reactions, { issueId: issue.identifier || "", always: true }) : ""}
        ${children ? `<div class="plan-issue-section"><h3>Sub-issues</h3>${children}</div>` : ""}
        ${relations ? `<div class="plan-issue-section"><h3>Relations</h3>${relations}</div>` : ""}
        ${attachments ? `<div class="plan-issue-section"><h3>Attachments</h3>${attachments}</div>` : ""}
        ${loading ? "" : renderLinearIssueActivity(issue, { replyToId })}
      </article>
      <aside class="plan-issue-props"><dl>${props || `<p class="plan-issue-empty">${loading ? "Loading…" : "No properties"}</p>`}</dl></aside>
    </div>
    ${showCompose ? renderLinearIssueComposer({ identifier: issue.identifier }) : ""}
  </div>`;
}
