// linear-plan-model.js — pure classifier/grouper for the Linear Plan surface.
// Isomorphic model in shared/: imported by BOTH server.js and public/js (the
// Plan/Inbox/issue overlays). Import-free so a probe can load it standalone and
// the browser serves it from /shared/ (same rule as wake-when.js).
//
// Jobs this answers, and nothing else:
//   Next      = issues I own that other open issues wait on (bottlenecks)
//   Ready     = issues I own that I can start now, grouped by project
//   Projects  = scale valve: bottleneck · ready · stuck counts
//   Path      = one ticket's open blockers above, open blocked issues below
//   Map       = every owned ticket in the selected project as a card, with
//               open blockers above and waiting work below (never one lonely card)
//   Roster    = the same owned set grouped by kind (index, not the relationship)
//
// A ticket can be both stuck and a bottleneck; Next still treats it as a
// bottleneck. Foreign blockers are neighbors, never Next. Closed relations
// do not count. A related issue missing from the graph is treated as OPEN
// (fail-open: Linear reported the edge; we just lack its state).

const CLOSED_STATE_TYPES = new Set(["completed", "canceled"]);
const NO_PROJECT_ID = "none";
const NEXT_CAP = 5;
const ROSTER_CAP = 40;

export const KIND_BLURBS = {
  bottleneck: "Yours, and other open issues wait on it",
  ready: "Yours, unblocked, nobody waiting",
  stuck: "Yours, waiting on a blocker",
};

export function isIssueOpen(issue) {
  if (!issue) return true;
  return !CLOSED_STATE_TYPES.has(issue.stateType);
}

export function projectKey(issue) {
  return issue?.projectId || NO_PROJECT_ID;
}

function projectLabel(issue) {
  const name = typeof issue?.projectName === "string" ? issue.projectName.trim() : "";
  return name || "No project";
}

function cleanId(value) {
  return typeof value === "string" && value.trim() ? value.trim().toUpperCase() : "";
}

export function linearTicketIdFromInput(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const urlMatch = text.match(/linear\.app\/[^/\s]+\/issue\/([A-Z][A-Z0-9]+-\d+)/i);
  if (urlMatch) return urlMatch[1].toUpperCase();
  const idMatch = text.match(/^([A-Z][A-Z0-9]+-\d+)$/i);
  return idMatch ? idMatch[1].toUpperCase() : "";
}

function uniqueIds(ids) {
  const out = [];
  const seen = new Set();
  for (const raw of ids || []) {
    const id = cleanId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function isGithubUrl(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "github.com" || host.endsWith(".github.com");
  } catch {
    return false;
  }
}

export function pickGithubUrl(attachments) {
  const urls = [];
  for (const raw of attachments || []) {
    const url = typeof raw === "string" ? raw.trim() : String(raw?.url || "").trim();
    if (isGithubUrl(url)) urls.push(url);
  }
  return (
    urls.find((url) => /\/pull\/\d+/.test(url)) ||
    urls.find((url) => /\/issues\/\d+/.test(url)) ||
    urls[0] ||
    ""
  );
}

export function githubLinkLabel(url) {
  const match = String(url || "").match(
    /github\.com\/[^/]+\/([^/#]+)\/(?:pull|issues)\/(\d+)/i,
  );
  return match ? `${match[1]}#${match[2]}` : "GitHub";
}

export function githubPrLabel(url) {
  const match = String(url || "").match(/\/(?:pull|issues)\/(\d+)/i);
  return match ? `#${match[1]}` : "GitHub";
}

function preferGithubUrl(current, incoming) {
  if (!incoming) return current || "";
  if (!current) return incoming;
  const currentPr = /\/pull\/\d+/.test(current);
  const incomingPr = /\/pull\/\d+/.test(incoming);
  if (incomingPr && !currentPr) return incoming;
  return current;
}

function attachmentsFromNode(node) {
  if (Array.isArray(node?.attachments?.nodes)) return node.attachments.nodes;
  if (Array.isArray(node?.attachments)) return node.attachments;
  return [];
}

function normalizePlanIssue(raw) {
  if (!raw) return null;
  const identifier = cleanId(raw.identifier);
  if (!identifier) return null;
  return {
    identifier,
    title: typeof raw.title === "string" ? raw.title : "",
    url: typeof raw.url === "string" ? raw.url : "",
    priority: typeof raw.priority === "string" ? raw.priority : "",
    state: typeof raw.state === "string" ? raw.state : "",
    stateType: typeof raw.stateType === "string" ? raw.stateType : "",
    assignee: typeof raw.assignee === "string" ? raw.assignee : "",
    mine: Boolean(raw.mine),
    projectId: raw.projectId ? String(raw.projectId) : null,
    projectName: typeof raw.projectName === "string" ? raw.projectName : null,
    blocks: uniqueIds(raw.blocks),
    blockedBy: uniqueIds(raw.blockedBy),
    githubUrl: pickGithubUrl(attachmentsFromNode(raw)) || (isGithubUrl(raw.githubUrl) ? raw.githubUrl : ""),
  };
}

function mergeIssue(prev, next) {
  prev.mine = prev.mine || next.mine;
  if (!prev.title && next.title) prev.title = next.title;
  if (!prev.url && next.url) prev.url = next.url;
  if (!prev.priority && next.priority) prev.priority = next.priority;
  if (!prev.state && next.state) prev.state = next.state;
  if (!prev.stateType && next.stateType) prev.stateType = next.stateType;
  if (!prev.assignee && next.assignee) prev.assignee = next.assignee;
  if (!prev.projectId && next.projectId) prev.projectId = next.projectId;
  if (!prev.projectName && next.projectName) prev.projectName = next.projectName;
  prev.blocks = uniqueIds([...prev.blocks, ...next.blocks]);
  prev.blockedBy = uniqueIds([...prev.blockedBy, ...next.blockedBy]);
  prev.githubUrl = preferGithubUrl(prev.githubUrl, next.githubUrl);
  return prev;
}

export function buildIssueIndex(rawIssues) {
  const byId = new Map();
  for (const raw of rawIssues || []) {
    const issue = normalizePlanIssue(raw);
    if (!issue) continue;
    const prev = byId.get(issue.identifier);
    if (prev) mergeIssue(prev, issue);
    else byId.set(issue.identifier, issue);
  }
  return byId;
}

function relatedIsOpen(byId, identifier) {
  return isIssueOpen(byId.get(identifier));
}

export function classifyIssue(issue, byId) {
  if (!issue?.mine) {
    return {
      bottleneck: false,
      stuck: false,
      ready: false,
      kind: "foreign",
      blockedCount: 0,
      blockerCount: 0,
    };
  }
  const openBlocks = (issue.blocks || []).filter((id) => relatedIsOpen(byId, id));
  const openBlockedBy = (issue.blockedBy || []).filter((id) => relatedIsOpen(byId, id));
  const bottleneck = openBlocks.length > 0;
  const stuck = openBlockedBy.length > 0;
  const ready = !stuck && !bottleneck;
  return {
    bottleneck,
    stuck,
    ready,
    kind: bottleneck ? "bottleneck" : stuck ? "stuck" : "ready",
    blockedCount: openBlocks.length,
    blockerCount: openBlockedBy.length,
  };
}

export function selectNextBottlenecks(byId, { cap = NEXT_CAP, sleptIds = new Set() } = {}) {
  const slept = new Set([...sleptIds].map((id) => cleanId(id)).filter(Boolean));
  const rows = [];
  for (const issue of byId.values()) {
    if (!issue.mine || slept.has(issue.identifier)) continue;
    const c = classifyIssue(issue, byId);
    if (!c.bottleneck) continue;
    rows.push({ issue, blockedCount: c.blockedCount, alsoStuck: c.stuck });
  }
  rows.sort((a, b) => {
    if (b.blockedCount !== a.blockedCount) return b.blockedCount - a.blockedCount;
    return a.issue.identifier.localeCompare(b.issue.identifier);
  });
  const keep = Number.isFinite(cap) ? Math.max(0, cap) : NEXT_CAP;
  return {
    items: rows.slice(0, keep).map(({ issue, blockedCount, alsoStuck }) => ({
      identifier: issue.identifier,
      title: issue.title,
      blockedCount,
      alsoStuck,
      projectId: projectKey(issue),
      projectName: projectLabel(issue),
    })),
    overflow: Math.max(0, rows.length - keep),
  };
}

export function groupReadyNow(byId, { sleptIds = new Set() } = {}) {
  const slept = new Set([...sleptIds].map((id) => cleanId(id)).filter(Boolean));
  const byProject = new Map();
  for (const issue of byId.values()) {
    if (!issue.mine || slept.has(issue.identifier)) continue;
    const c = classifyIssue(issue, byId);
    if (!c.ready) continue;
    const id = projectKey(issue);
    if (!byProject.has(id)) byProject.set(id, { id, name: projectLabel(issue), items: [] });
    byProject.get(id).items.push({
      identifier: issue.identifier,
      title: issue.title,
      projectId: id,
      projectName: projectLabel(issue),
    });
  }
  for (const group of byProject.values()) {
    group.items.sort((a, b) => a.identifier.localeCompare(b.identifier));
  }
  const groups = [];
  for (const project of groupProjects(byId)) {
    const group = byProject.get(project.id);
    if (group?.items.length) groups.push(group);
  }
  for (const group of byProject.values()) {
    if (!groups.some((row) => row.id === group.id)) groups.push(group);
  }
  return {
    groups,
    count: groups.reduce((sum, group) => sum + group.items.length, 0),
  };
}

function emptyProject(id, name) {
  return { id, name, bottleneck: 0, ready: 0, stuck: 0, identifiers: [] };
}

export function groupProjects(byId) {
  const map = new Map();
  for (const issue of byId.values()) {
    if (!issue.mine) continue;
    const id = projectKey(issue);
    const name = projectLabel(issue);
    if (!map.has(id)) map.set(id, emptyProject(id, name));
    const group = map.get(id);
    group.identifiers.push(issue.identifier);
    const c = classifyIssue(issue, byId);
    if (c.bottleneck) group.bottleneck += 1;
    else if (c.stuck) group.stuck += 1;
    else if (c.ready) group.ready += 1;
  }
  return [...map.values()].sort((a, b) => {
    if (b.bottleneck !== a.bottleneck) return b.bottleneck - a.bottleneck;
    if (b.ready !== a.ready) return b.ready - a.ready;
    if (b.stuck !== a.stuck) return b.stuck - a.stuck;
    return a.name.localeCompare(b.name);
  });
}

function issueOrStub(byId, identifier) {
  return (
    byId.get(identifier) || {
      identifier,
      title: "",
      url: "",
      priority: "",
      state: "",
      stateType: "",
      assignee: "",
      mine: false,
      projectId: null,
      projectName: null,
      blocks: [],
      blockedBy: [],
    }
  );
}

export function buildFocusPath(selectedId, byId) {
  const id = cleanId(selectedId);
  const focus = byId.get(id) || null;
  if (!focus) return { blockedBy: [], focus: null, blocks: [] };
  return {
    blockedBy: focus.blockedBy.map((other) => issueOrStub(byId, other)).filter(isIssueOpen),
    focus,
    blocks: focus.blocks.map((other) => issueOrStub(byId, other)).filter(isIssueOpen),
  };
}

function rosterBucket(classification) {
  if (classification.bottleneck) return "bottleneck";
  if (classification.stuck) return "stuck";
  return "ready";
}

function sortRosterRows(rows, kind) {
  return rows.sort((a, b) => {
    if (kind === "bottleneck" && b.blockedCount !== a.blockedCount) {
      return b.blockedCount - a.blockedCount;
    }
    return a.identifier.localeCompare(b.identifier);
  });
}

export function listProjectRoster(projectId, byId, { limit = ROSTER_CAP } = {}) {
  const wanted = projectId || NO_PROJECT_ID;
  const groups = { bottleneck: [], ready: [], stuck: [] };
  let projectName = wanted === NO_PROJECT_ID ? "No project" : "";
  for (const issue of byId.values()) {
    if (!issue.mine) continue;
    if (projectKey(issue) !== wanted) continue;
    if (!projectName) projectName = projectLabel(issue);
    const c = classifyIssue(issue, byId);
    const kind = rosterBucket(c);
    groups[kind].push({
      identifier: issue.identifier,
      title: issue.title,
      kind,
      ready: kind === "ready",
      stuck: c.stuck,
      bottleneck: c.bottleneck,
      alsoStuck: c.bottleneck && c.stuck,
      blockedCount: c.blockedCount,
      blockerCount: c.blockerCount,
      state: issue.state,
      stateType: issue.stateType,
    });
  }
  if (!projectName) projectName = "No project";
  for (const kind of ["bottleneck", "ready", "stuck"]) sortRosterRows(groups[kind], kind);
  const keep = Number.isFinite(limit) ? Math.max(0, limit) : ROSTER_CAP;
  const ordered = [...groups.bottleneck, ...groups.ready, ...groups.stuck];
  const shown = ordered.slice(0, keep);
  const shownIds = new Set(shown.map((row) => row.identifier));
  return {
    projectId: wanted,
    projectName,
    counts: {
      bottleneck: groups.bottleneck.length,
      ready: groups.ready.length,
      stuck: groups.stuck.length,
    },
    bottleneck: groups.bottleneck.filter((row) => shownIds.has(row.identifier)),
    ready: groups.ready.filter((row) => shownIds.has(row.identifier)),
    stuck: groups.stuck.filter((row) => shownIds.has(row.identifier)),
    shown,
    hidden: Math.max(0, ordered.length - shown.length),
    blurbs: KIND_BLURBS,
  };
}

function compactRelatedIssue(node) {
  if (!node?.identifier) return null;
  return {
    identifier: cleanId(node.identifier),
    title: node.title || "",
    url: node.url || "",
    priority: node.priorityLabel || node.priority || "",
    state: node.state?.name || node.state || "",
    stateType: node.state?.type || node.stateType || "",
    assignee: node.assignee?.name || node.assignee || "",
    mine: false,
    projectId: node.project?.id || node.projectId || null,
    projectName: node.project?.name || node.projectName || null,
    blocks: [],
    blockedBy: [],
    githubUrl: pickGithubUrl(attachmentsFromNode(node)),
  };
}

// Reactions on an issue or a comment, grouped one chip per emoji. Accepts
// Linear's raw nodes ({id, emoji, createdAt, user{id,name}, externalUser{name}})
// or groups this function already made, so re-mapping a mapped comment (the FE
// rebuilds activity from `issue.comments`) keeps them. `emoji` is Linear's
// shortcode name ("+1", "eyes", or a workspace emoji). `emojiFor(name)` →
// {glyph, imageUrl} is injected by the server (the shared model stays
// import-free); `mine` is the viewer's own reaction, and "You" leads `users`.
const LINEAR_REACTION_EMOJI_RE = /^[a-z0-9_+:-]{1,100}$/i;
const LINEAR_REACTION_USER_CAP = 20;
const LINEAR_EMOJI_IMAGE_PREFIX = "/api/linear/emoji/";

export function isLinearReactionEmoji(value) {
  return typeof value === "string" && LINEAR_REACTION_EMOJI_RE.test(value);
}

function reactionImageUrl(value) {
  return typeof value === "string" && value.startsWith(LINEAR_EMOJI_IMAGE_PREFIX) ? value : "";
}

function reactionRows(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.nodes)) return raw.nodes;
  return [];
}

export function compactLinearReactions(raw, { viewerId = "", emojiFor = null } = {}) {
  const groups = [];
  const byEmoji = new Map();
  const rows = reactionRows(raw);
  const grouped = rows.some((row) => Number.isFinite(row?.count));
  const ordered = grouped
    ? rows
    : [...rows].sort((a, b) => String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")));
  for (const row of ordered) {
    const emoji = typeof row?.emoji === "string" ? row.emoji.trim() : "";
    if (!isLinearReactionEmoji(emoji)) continue;
    if (Number.isFinite(row.count)) {
      const count = Math.floor(row.count);
      if (count <= 0 || byEmoji.has(emoji)) continue;
      const group = {
        emoji,
        glyph: typeof row.glyph === "string" ? row.glyph : "",
        imageUrl: reactionImageUrl(row.imageUrl),
        count,
        mine: row.mine === true,
        users: (Array.isArray(row.users) ? row.users : [])
          .filter((name) => typeof name === "string" && name)
          .slice(0, LINEAR_REACTION_USER_CAP),
      };
      byEmoji.set(emoji, group);
      groups.push(group);
      continue;
    }
    let group = byEmoji.get(emoji);
    if (!group) {
      const look = (typeof emojiFor === "function" && emojiFor(emoji)) || {};
      group = {
        emoji,
        glyph: typeof look.glyph === "string" ? look.glyph : "",
        imageUrl: reactionImageUrl(look.imageUrl),
        count: 0,
        mine: false,
        users: [],
      };
      byEmoji.set(emoji, group);
      groups.push(group);
    }
    group.count += 1;
    const mine = Boolean(viewerId) && row.user?.id === viewerId;
    const name = mine ? "You" : row.user?.name || row.externalUser?.name || "";
    if (mine) group.mine = true;
    if (!name || group.users.includes(name)) continue;
    // "You" always leads, even past the cap (it displaces the last other name),
    // matching applyLinearReactionChange's optimistic add.
    if (mine) group.users = [name, ...group.users].slice(0, LINEAR_REACTION_USER_CAP);
    else if (group.users.length < LINEAR_REACTION_USER_CAP) group.users.push(name);
  }
  return groups;
}

function compactComment(node, ctx = {}) {
  if (!node) return null;
  const body = typeof node.body === "string" ? node.body : "";
  if (!body.trim() && !node.createdAt && !node.id) return null;
  const author =
    node.user?.name ||
    (typeof node.author === "string" ? node.author : node.author?.name) ||
    "";
  const parentId =
    (typeof node.parentId === "string" && node.parentId) ||
    node.parent?.id ||
    "";
  return {
    id: typeof node.id === "string" ? node.id : "",
    parentId,
    body,
    createdAt: node.createdAt || "",
    author,
    reactions: compactLinearReactions(node.reactions, ctx),
  };
}

const LINEAR_PRIORITY_LABELS = ["No priority", "Urgent", "High", "Medium", "Low"];
const ACTIVITY_KIND_RANK = { created: 0, event: 1, comment: 2 };

function historyName(value) {
  if (value == null || value === "") return "";
  if (typeof value === "number") return LINEAR_PRIORITY_LABELS[value] || "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[0-4]$/.test(trimmed)) return LINEAR_PRIORITY_LABELS[Number(trimmed)] || trimmed;
    return trimmed;
  }
  return String(value.name || "").trim();
}

function activityTime(item) {
  return Date.parse(item?.createdAt || "") || 0;
}

export function describeLinearHistory(node) {
  if (!node) return "";
  const fromState = historyName(node.fromState);
  const toState = historyName(node.toState);
  const fromAssignee = historyName(node.fromAssignee);
  const toAssignee = historyName(node.toAssignee);
  const fromPriority = historyName(node.fromPriority);
  const toPriority = historyName(node.toPriority);
  const fromTitle = typeof node.fromTitle === "string" ? node.fromTitle.trim() : "";
  const toTitle = typeof node.toTitle === "string" ? node.toTitle.trim() : "";
  const fromProject = historyName(node.fromProject);
  const toProject = historyName(node.toProject);
  const fromCycle = historyName(node.fromCycle);
  const toCycle = historyName(node.toCycle);
  if (toState && fromState && toState !== fromState) {
    return `changed the status from ${fromState} to ${toState}`;
  }
  if (toState && toState !== fromState) return `changed the status to ${toState}`;
  if (toAssignee && !fromAssignee) return `assigned ${toAssignee}`;
  if (!toAssignee && fromAssignee) return `unassigned ${fromAssignee}`;
  if (toAssignee && toAssignee !== fromAssignee) return `assigned ${toAssignee}`;
  if (toPriority && toPriority !== fromPriority) {
    return fromPriority
      ? `changed the priority from ${fromPriority} to ${toPriority}`
      : `changed the priority to ${toPriority}`;
  }
  if (toTitle && toTitle !== fromTitle) return "renamed the issue";
  if (toProject && toProject !== fromProject) return `moved the issue to ${toProject}`;
  if (!toProject && fromProject) return `removed the issue from ${fromProject}`;
  if (toCycle && toCycle !== fromCycle) return `moved the issue to ${toCycle}`;
  if (!toCycle && fromCycle) return `removed the issue from ${toCycle}`;
  if (node.updatedDescription) return "updated the description";
  if (node.autoClosed) return "closed the issue";
  if (node.autoArchived) return "archived the issue";
  return "";
}

function compactHistoryEvent(node) {
  if (!node) return null;
  const author =
    (typeof node.author === "string" ? node.author : "") ||
    node.actor?.name ||
    node.author?.name ||
    "";
  if (node.kind === "event" && node.text) {
    return {
      kind: "event",
      createdAt: node.createdAt || "",
      author,
      text: node.text,
    };
  }
  const text = describeLinearHistory(node);
  if (!text) return null;
  return {
    kind: "event",
    createdAt: node.createdAt || "",
    author,
    text,
  };
}

function sortLinearIssueActivity(items) {
  return [...(items || [])].filter(Boolean).sort((a, b) => {
    const dt = activityTime(a) - activityTime(b);
    if (dt !== 0) return dt;
    return (ACTIVITY_KIND_RANK[a.kind] || 9) - (ACTIVITY_KIND_RANK[b.kind] || 9);
  });
}

function historyNodes(node) {
  if (Array.isArray(node?.history?.nodes)) return node.history.nodes;
  if (Array.isArray(node?.history)) return node.history;
  return [];
}

function commentNodes(node) {
  if (Array.isArray(node?.comments?.nodes)) return node.comments.nodes;
  if (Array.isArray(node?.comments)) return node.comments;
  return [];
}

export function nestLinearComments(rawComments) {
  const items = [];
  const byId = new Map();
  for (const row of rawComments || []) {
    const comment = row?.kind === "comment" ? row : compactComment(row);
    if (!comment) continue;
    const item = {
      kind: "comment",
      id: comment.id || "",
      parentId: comment.parentId || "",
      createdAt: comment.createdAt || "",
      author: comment.author || "",
      body: comment.body || "",
      reactions: comment.reactions || [],
      replies: [],
    };
    items.push(item);
    if (item.id) byId.set(item.id, item);
  }
  const threadRoot = (item) => {
    const seen = new Set();
    let current = item;
    while (current?.parentId && byId.has(current.parentId)) {
      if (!current.id || seen.has(current.id) || current.parentId === current.id) break;
      seen.add(current.id);
      const parent = byId.get(current.parentId);
      if (!parent || parent === current) break;
      current = parent;
    }
    return current;
  };
  const roots = [];
  for (const item of items) {
    const root = threadRoot(item);
    if (root === item) roots.push(item);
    else root.replies.push(item);
  }
  for (const item of items) {
    item.replies = sortLinearIssueActivity(item.replies);
  }
  return sortLinearIssueActivity(roots);
}

export function buildLinearIssueActivity(issue) {
  const items = [];
  if (issue?.createdAt || issue?.creator) {
    items.push({
      kind: "created",
      createdAt: issue.createdAt || "",
      author: issue.creator || "",
      text: "created the issue",
    });
  }
  for (const row of issue?.history || []) {
    const mapped = compactHistoryEvent(row);
    if (mapped) items.push(mapped);
  }
  items.push(...nestLinearComments(issue?.comments));
  return sortLinearIssueActivity(items);
}

export function appendLinearIssueComment(issue, comment) {
  const mapped = compactComment(comment);
  if (!issue || !mapped) return issue;
  const comments = [...(issue.comments || [])];
  if (mapped.id && comments.some((row) => row.id === mapped.id)) {
    return { ...issue, activity: buildLinearIssueActivity({ ...issue, comments }) };
  }
  comments.push(mapped);
  const next = { ...issue, comments };
  next.activity = buildLinearIssueActivity(next);
  return next;
}

// The reactions on one target of a mapped issue: the issue itself (no
// commentId) or one of its comments. setLinearTargetReactions swaps in a new
// list (the server's answer, or a rollback) and rebuilds the nested activity;
// applyLinearReactionChange is the optimistic add/remove of the viewer's own
// reaction. Both return a NEW issue and never mutate the one passed in.
export function linearTargetReactions(issue, commentId = "") {
  if (!issue) return [];
  if (!commentId) return Array.isArray(issue.reactions) ? issue.reactions : [];
  const comment = (issue.comments || []).find((row) => row?.id === commentId);
  return Array.isArray(comment?.reactions) ? comment.reactions : [];
}

export function setLinearTargetReactions(issue, commentId = "", reactions = []) {
  if (!issue) return issue;
  const next = compactLinearReactions(reactions);
  if (!commentId) return { ...issue, reactions: next };
  const comments = issue.comments || [];
  if (!comments.some((row) => row?.id === commentId)) return issue;
  const updated = {
    ...issue,
    comments: comments.map((row) => (row?.id === commentId ? { ...row, reactions: next } : row)),
  };
  updated.activity = buildLinearIssueActivity(updated);
  return updated;
}

export function applyLinearReactionChange(issue, {
  commentId = "",
  emoji = "",
  action = "add",
  glyph = "",
  imageUrl = "",
} = {}) {
  if (!issue || !isLinearReactionEmoji(emoji)) return issue;
  const groups = linearTargetReactions(issue, commentId).map((group) => ({
    ...group,
    users: [...(group.users || [])],
  }));
  const index = groups.findIndex((group) => group.emoji === emoji);
  if (action === "add") {
    if (index >= 0 && groups[index].mine) return issue;
    if (index >= 0) {
      const group = groups[index];
      group.count += 1;
      group.mine = true;
      group.users = ["You", ...group.users.filter((name) => name !== "You")]
        .slice(0, LINEAR_REACTION_USER_CAP);
    } else {
      groups.push({
        emoji,
        glyph: typeof glyph === "string" ? glyph : "",
        imageUrl: reactionImageUrl(imageUrl),
        count: 1,
        mine: true,
        users: ["You"],
      });
    }
  } else if (action === "remove") {
    if (index < 0 || !groups[index].mine) return issue;
    const group = groups[index];
    group.count -= 1;
    group.mine = false;
    group.users = group.users.filter((name) => name !== "You");
    if (group.count <= 0) groups.splice(index, 1);
  } else {
    return issue;
  }
  return setLinearTargetReactions(issue, commentId, groups);
}

export function mapLinearIssueDetail(payload, { emojiFor = null } = {}) {
  const node = payload?.data?.issue;
  if (!node?.identifier) return null;
  const reactionCtx = {
    viewerId: typeof payload?.data?.viewer?.id === "string" ? payload.data.viewer.id : "",
    emojiFor,
  };
  const blocks = [];
  const blockedBy = [];
  const related = [];
  for (const rel of node.relations?.nodes || []) {
    const other = compactRelatedIssue(rel.relatedIssue);
    if (!other) continue;
    if (rel?.type === "blocks") blocks.push(other);
    else related.push({ type: rel.type || "related", issue: other });
  }
  for (const rel of node.inverseRelations?.nodes || []) {
    const other = compactRelatedIssue(rel.issue);
    if (!other) continue;
    if (rel?.type === "blocks") blockedBy.push(other);
    else related.push({ type: rel.type || "related", issue: other });
  }
  const attachments = attachmentsFromNode(node)
    .map((raw) => ({
      url: String(raw?.url || "").trim(),
      title: typeof raw?.title === "string" ? raw.title : "",
      sourceType: typeof raw?.sourceType === "string" ? raw.sourceType : "",
    }))
    .filter((row) => row.url);
  const comments = sortLinearIssueActivity(
    commentNodes(node).map((row) => compactComment(row, reactionCtx)).filter(Boolean),
  );
  const history = historyNodes(node).map(compactHistoryEvent).filter(Boolean);
  const creator = node.creator?.name || (typeof node.creator === "string" ? node.creator : "") || "";
  const createdAt = node.createdAt || "";
  const issue = {
    identifier: cleanId(node.identifier),
    title: node.title || "",
    description: typeof node.description === "string" ? node.description : "",
    url: node.url || "",
    state: node.state?.name || "",
    stateType: node.state?.type || "",
    priority: node.priorityLabel || "",
    assignee: node.assignee?.name || "",
    creator,
    projectId: node.project?.id || null,
    projectName: node.project?.name || null,
    team: node.team?.name || "",
    cycle: node.cycle?.name || "",
    estimate: node.estimate ?? null,
    dueDate: node.dueDate || "",
    createdAt,
    updatedAt: node.updatedAt || "",
    labels: (node.labels?.nodes || [])
      .map((label) => ({
        name: label?.name || "",
        color: label?.color || "",
      }))
      .filter((label) => label.name),
    parent: compactRelatedIssue(node.parent),
    children: (node.children?.nodes || []).map(compactRelatedIssue).filter(Boolean),
    blocks,
    blockedBy,
    related,
    attachments,
    githubUrl: pickGithubUrl(attachments),
    reactions: compactLinearReactions(node.reactions, reactionCtx),
    comments,
    history,
  };
  issue.activity = buildLinearIssueActivity(issue);
  return issue;
}

export function mapLinearAssignedPayload(payload) {
  const viewer = payload?.data?.viewer?.name || "";
  const nodes = payload?.data?.viewer?.assignedIssues?.nodes || [];
  const issues = [];
  for (const node of nodes) {
    if (!node?.identifier) continue;
    const blocks = [];
    const blockedBy = [];
    for (const rel of node.relations?.nodes || []) {
      if (rel?.type !== "blocks") continue;
      const other = compactRelatedIssue(rel.relatedIssue);
      if (!other) continue;
      blocks.push(other.identifier);
      issues.push(other);
    }
    for (const rel of node.inverseRelations?.nodes || []) {
      if (rel?.type !== "blocks") continue;
      const other = compactRelatedIssue(rel.issue);
      if (!other) continue;
      blockedBy.push(other.identifier);
      issues.push(other);
    }
    issues.push({
      identifier: cleanId(node.identifier),
      title: node.title || "",
      url: node.url || "",
      priority: node.priorityLabel || "",
      state: node.state?.name || "",
      stateType: node.state?.type || "",
      assignee: node.assignee?.name || "",
      mine: true,
      projectId: node.project?.id || null,
      projectName: node.project?.name || null,
      blocks,
      blockedBy,
      githubUrl: pickGithubUrl(attachmentsFromNode(node)),
    });
  }
  return { viewer, issues };
}

export function linearTaskKey(ref) {
  if (!ref || ref.source !== "linear") return null;
  if (typeof ref.key === "string") return cleanId(ref.key);
  if (ref.key && typeof ref.key.identifier === "string") return cleanId(ref.key.identifier);
  return null;
}

const DORMANT_WAKE_STATES = new Set(["asleep", "waiting", "parked"]);

export function sleptLinearIds(tasks) {
  const out = new Set();
  for (const task of tasks || []) {
    const id = linearTaskKey(task?.sourceRef);
    if (!id) continue;
    if (DORMANT_WAKE_STATES.has(task.state)) out.add(id);
  }
  return out;
}

function attachLocalFacts(issues, facts = {}) {
  const workspacesByTicket = facts.workspacesByTicket || {};
  const runningWorkspaceIds = new Set(facts.runningWorkspaceIds || []);
  const wakeByTicket = facts.wakeByTicket || {};
  for (const issue of Object.values(issues || {})) {
    const workspaces = workspacesByTicket[issue.identifier] || [];
    issue.workspaces = workspaces;
    issue.agentRunning = workspaces.some((ws) => runningWorkspaceIds.has(ws.id));
    issue.wake = wakeByTicket[issue.identifier] || null;
  }
  return issues;
}

function decorateIssue(issue, byId) {
  const c = classifyIssue(issue, byId);
  return {
    ...issue,
    kind: c.kind,
    bottleneck: c.bottleneck,
    stuck: c.stuck,
    ready: c.ready,
    blockedCount: c.blockedCount,
    blockerCount: c.blockerCount,
    workspaces: [],
    agentRunning: false,
    wake: null,
  };
}

function issuesFromIndex(byId) {
  const issues = {};
  for (const [id, issue] of byId) issues[id] = decorateIssue(issue, byId);
  return issues;
}

export function buildPlanModel(rawIssues, extras = {}) {
  const byId = buildIssueIndex(rawIssues);
  const sleptIds = extras.sleptIds instanceof Set ? extras.sleptIds : sleptLinearIds(extras.tasks);
  const next = selectNextBottlenecks(byId, { cap: extras.cap ?? NEXT_CAP, sleptIds });
  const ready = groupReadyNow(byId, { sleptIds });
  const projects = groupProjects(byId);
  const issues = issuesFromIndex(byId);
  attachLocalFacts(issues, extras.facts || {});
  for (const item of next.items) {
    const issue = issues[item.identifier];
    if (!issue) continue;
    item.workspaces = issue.workspaces;
    item.agentRunning = issue.agentRunning;
    item.wake = issue.wake;
  }
  for (const group of ready.groups) {
    for (const item of group.items) {
      const issue = issues[item.identifier];
      if (!issue) continue;
      item.workspaces = issue.workspaces;
      item.agentRunning = issue.agentRunning;
      item.wake = issue.wake;
    }
  }
  return { issues, next, ready, projects };
}

export function firstIssueInProject(projectId, issues, preferBottleneck = true) {
  const wanted = projectId || NO_PROJECT_ID;
  let bottleneck = null;
  let stuck = null;
  let fallback = null;
  for (const issue of Object.values(issues || {})) {
    if (!issue.mine) continue;
    if (projectKey(issue) !== wanted) continue;
    if (preferBottleneck && issue.bottleneck && !bottleneck) bottleneck = issue.identifier;
    if (issue.stuck && !stuck) stuck = issue.identifier;
    if (!fallback) fallback = issue.identifier;
  }
  return bottleneck || stuck || fallback;
}

function openRelatedIds(issue, byId) {
  const ids = [];
  for (const id of [...(issue.blockedBy || []), ...(issue.blocks || [])]) {
    if (!relatedIsOpen(byId, id)) continue;
    ids.push(id);
  }
  return uniqueIds(ids);
}

function unionFind() {
  const parent = new Map();
  const find = (id) => {
    if (!parent.has(id)) parent.set(id, id);
    const root = parent.get(id);
    if (root !== id) {
      const found = find(root);
      parent.set(id, found);
      return found;
    }
    return id;
  };
  return {
    add(id) {
      find(id);
    },
    union(a, b) {
      const pa = find(a);
      const pb = find(b);
      if (pa !== pb) parent.set(pa, pb);
    },
    groups() {
      const map = new Map();
      for (const id of parent.keys()) {
        const root = find(id);
        if (!map.has(root)) map.set(root, []);
        map.get(root).push(id);
      }
      return [...map.values()];
    },
  };
}

function layerComponent(ids, byId) {
  const set = new Set(ids);
  const blockedBy = new Map(ids.map((id) => [id, []]));
  const addEdge = (blocker, blocked) => {
    if (!set.has(blocker) || !set.has(blocked)) return;
    if (!relatedIsOpen(byId, blocker) || !relatedIsOpen(byId, blocked)) return;
    const row = blockedBy.get(blocked);
    if (row && !row.includes(blocker)) row.push(blocker);
  };
  for (const id of ids) {
    const issue = issueOrStub(byId, id);
    for (const other of issue.blockedBy || []) addEdge(other, id);
    for (const other of issue.blocks || []) addEdge(id, other);
  }
  const layer = new Map();
  const visiting = new Set();
  const depth = (id) => {
    if (layer.has(id)) return layer.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = blockedBy.get(id) || [];
    const next = deps.length ? Math.max(...deps.map(depth)) + 1 : 0;
    visiting.delete(id);
    layer.set(id, next);
    return next;
  };
  const rows = [];
  for (const id of ids) {
    const index = depth(id);
    if (!rows[index]) rows[index] = [];
    rows[index].push(issueOrStub(byId, id));
  }
  for (const row of rows) {
    if (!row) continue;
    row.sort((a, b) => a.identifier.localeCompare(b.identifier));
  }
  return rows.filter(Boolean);
}

export function buildProjectMap(projectId, byId) {
  const wanted = projectId || NO_PROJECT_ID;
  const mine = [];
  for (const issue of byId.values()) {
    if (!issue.mine) continue;
    if (projectKey(issue) !== wanted) continue;
    mine.push(issue);
  }
  mine.sort((a, b) => a.identifier.localeCompare(b.identifier));
  const projectName = mine[0] ? projectLabel(mine[0]) : wanted === NO_PROJECT_ID ? "No project" : "Project";
  const counts = { bottleneck: 0, ready: 0, stuck: 0 };
  const uf = unionFind();
  for (const issue of mine) {
    const c = classifyIssue(issue, byId);
    if (c.bottleneck) counts.bottleneck += 1;
    else if (c.stuck) counts.stuck += 1;
    else if (c.ready) counts.ready += 1;
    uf.add(issue.identifier);
    for (const other of openRelatedIds(issue, byId)) {
      uf.add(other);
      uf.union(issue.identifier, other);
    }
  }
  const mineIds = new Set(mine.map((issue) => issue.identifier));
  const chains = [];
  const loose = [];
  const seenMine = new Set();
  for (const ids of uf.groups()) {
    const mineHere = ids.filter((id) => mineIds.has(id)).sort();
    if (!mineHere.length) continue;
    for (const id of mineHere) seenMine.add(id);
    const layers = layerComponent(ids, byId);
    const hasEdge = ids.length > 1;
    if (!hasEdge) {
      loose.push(issueOrStub(byId, mineHere[0]));
      continue;
    }
    chains.push({
      id: mineHere[0],
      layers,
      identifiers: ids.slice().sort(),
    });
  }
  for (const issue of mine) {
    if (!seenMine.has(issue.identifier)) loose.push(issue);
  }
  chains.sort((a, b) => a.id.localeCompare(b.id));
  const shown = [];
  const seenShown = new Set();
  for (const chain of chains) {
    for (const layer of chain.layers) {
      for (const issue of layer) {
        if (seenShown.has(issue.identifier)) continue;
        seenShown.add(issue.identifier);
        shown.push(issue);
      }
    }
  }
  for (const issue of loose) {
    if (seenShown.has(issue.identifier)) continue;
    seenShown.add(issue.identifier);
    shown.push(issue);
  }
  return {
    projectId: wanted,
    projectName,
    counts,
    chains,
    loose,
    shown,
    blurbs: KIND_BLURBS,
  };
}

// A neighbor card (foreign blocker, or mine-in-another-project waiting on
// you) is a guest on this map. Selecting it must not retarget the project
// to the guest's own projectId — foreign stubs often have none, which
// would dump the view into "No project".
//
// Search can name a ticket that is not on the current map. Owned tickets
// go to their project. Foreign tickets go to a map that already shows
// them (the project whose owned work is waiting on them), never "No
// project" just because the stub has no projectId.
export function resolveProjectScope(issue, currentProjectId, byId) {
  if (!issue) return currentProjectId || NO_PROJECT_ID;
  if (currentProjectId) {
    const onMap = buildProjectMap(currentProjectId, byId).shown.some(
      (node) => node.identifier === issue.identifier,
    );
    if (onMap) return currentProjectId;
  }
  if (issue.mine) return projectKey(issue);
  return hostProjectForIssue(issue.identifier, byId) || currentProjectId || projectKey(issue);
}

function hostProjectForIssue(identifier, byId) {
  const id = cleanId(identifier);
  if (!id) return null;
  let unnamed = null;
  for (const project of groupProjects(byId)) {
    const shown = buildProjectMap(project.id, byId).shown.some((node) => node.identifier === id);
    if (!shown) continue;
    if (project.id !== NO_PROJECT_ID) return project.id;
    unnamed = project.id;
  }
  return unnamed;
}

function searchTokens(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function scoreHaystack(haystack, tokens) {
  if (!tokens.length) return 0;
  let score = 0;
  for (const token of tokens) {
    const index = haystack.indexOf(token);
    if (index < 0) return null;
    score += index === 0 ? 40 : Math.max(4, 18 - Math.min(14, index));
  }
  return score;
}

export function searchPlanItems(query, { issues = {}, projects = [] } = {}) {
  const tokens = searchTokens(query);
  const results = [];
  for (const project of projects) {
    const name = String(project?.name || "");
    if (!name && !project?.id) continue;
    const haystack = `${name} project`.toLowerCase();
    const score = scoreHaystack(haystack, tokens);
    if (score === null) continue;
    const bottleneck = Number(project.bottleneck) || 0;
    const ready = Number(project.ready) || 0;
    const stuck = Number(project.stuck) || 0;
    results.push({
      type: "project",
      id: project.id,
      title: name || "No project",
      path: `${bottleneck} bottleneck · ${ready} ready · ${stuck} stuck`,
      score: score + (tokens.some((token) => name.toLowerCase().includes(token)) ? 8 : 0),
    });
  }
  for (const issue of Object.values(issues || {})) {
    if (!issue?.identifier) continue;
    const kind = issue.kind || (issue.mine ? "ready" : "foreign");
    const haystack = [
      issue.identifier,
      issue.title,
      issue.projectName,
      issue.assignee,
      issue.state,
      kind,
      issue.githubUrl,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    let score = scoreHaystack(haystack, tokens);
    if (score === null) continue;
    const identifier = String(issue.identifier).toLowerCase();
    if (tokens.some((token) => identifier === token || identifier.startsWith(token))) score += 60;
    if (issue.mine) score += 4;
    results.push({
      type: "issue",
      id: issue.identifier,
      title: `${issue.identifier} · ${issue.title || "Untitled"}`,
      path: [kind === "foreign" ? "not yours" : kind, issue.projectName || "No project", issue.assignee, issue.state]
        .filter(Boolean)
        .join(" · "),
      score,
    });
  }
  results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  return results;
}
