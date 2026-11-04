// @ts-check
// linear-inbox-model.js — DOM-free Linear inbox mapping / grouping / search.
// Isomorphic model in shared/: imported by BOTH the server (GraphQL → card, via
// server.js + slack-notifications.js) and the Inbox overlay. Keep it import-free
// so probes can load it standalone and the browser serves it from /shared/.

const LINEAR_NOTIF_LABELS = {
  issueAssignedToYou: "Assigned to you",
  issueUnassignedFromYou: "Unassigned from you",
  issueCreated: "New issue",
  issueNewComment: "New comment",
  issueCommentMention: "Mentioned in a comment",
  issueMention: "Mentioned",
  issueStatusChanged: "Status changed",
  issueBlocking: "Marked as blocking",
  issueDue: "Issue due",
  issueEmojiReaction: "Reaction",
  issueCommentReaction: "Reaction",
  issueSubscribed: "Subscribed",
  projectUpdateCreated: "Project update",
  projectUpdateMentionCreated: "Mentioned in a project update",
  pullRequestCommented: "PR comment",
  pullRequestCommentMention: "Mentioned in a PR comment",
  pullRequestReviewRequested: "Review requested",
  pullRequestReviewRerequested: "Review re-requested",
  pullRequestApproved: "PR approved",
};

export function summarizeLinearText(text, max = 160) {
  if (!text) return "";
  const flat = String(text).replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

export function humanizeLinearType(type) {
  if (!type) return "Notification";
  if (LINEAR_NOTIF_LABELS[type]) return LINEAR_NOTIF_LABELS[type];
  const words = String(type)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Notification";
}

export function isLinearNotificationUnread(item) {
  if (!item) return false;
  return !item.readAt && !item.archivedAt;
}

// Linear Reviews (PR review requested / approved / commented) are not tickets.
// The inbox can only hand the user the review URL — copy it or open it in a
// tab — so detection has to be positive (type or /review/ URL), never a
// ticket title that happens to say "review".
export function isLinearReviewNotification(item) {
  if (!item) return false;
  const type = String(item.type || "");
  if (/pullrequest|review/i.test(type)) return true;
  return /\/review\//i.test(String(item.url || ""));
}

// Only Linear's own review-request types are a request for YOUR review. A PR
// comment, mention or approval is still a review notification above (no
// ticket, open-in-tab), but calling it a request claims an ask nobody made.
export function isLinearReviewRequest(item) {
  return /^pullRequestReview(?:Re)?requested$/i.test(String(item?.type || ""));
}

// The detail pane's line for a review notification with no comment text.
export function linearReviewDetailNote(item) {
  const what = isLinearReviewRequest(item) ? "a review request" : "a pull request";
  return `This is ${what} — copy the link or open it in a new tab.`;
}

// Every notification gets "copy link", not just reviews: it copies the same
// link "open Linear" would open (its target, else the ticket, else the inbox).
export function linearInboxDetailVerbs(item, { unread = false, inboxUrl = "" } = {}) {
  const verbs = [];
  if (unread) verbs.push("read");
  if (item?.url || item?.identifier || inboxUrl) verbs.push("copy");
  if (isLinearReviewNotification(item) && item?.url) verbs.push("tab");
  if (item?.url || inboxUrl) verbs.push("linear");
  return verbs;
}

function linearCommentIdFromUrl(url) {
  const match = String(url || "").match(/#comment-([A-Za-z0-9-]+)/);
  return match?.[1] || "";
}

// Linear inlines PR review comments on the notification subtitle
// ("Ada replied: the actual comment") — PullRequestNotification has no
// comment field, and pullRequestCommentId is not a Comment entity.
function linearNotificationCommentBody(node) {
  const direct = String(node?.comment?.body || "").trim();
  if (direct) return direct;
  if (!/comment/i.test(String(node?.type || ""))) return "";
  const subtitle = String(node?.subtitle || "").trim();
  if (!subtitle || /mentioned you in a comment/i.test(subtitle)) return "";
  return subtitle.replace(/^.+?\s+(?:replied|commented):\s+/i, "").trim();
}

function linearActorFromSubtitle(subtitle) {
  const match = String(subtitle || "").match(
    /^(.+?)\s+(?:replied|commented|mentioned|requested|approved|re-requested)\b/i,
  );
  return match?.[1]?.trim() || "";
}

function linearNotificationTargetUrl(node) {
  if (!node || typeof node !== "object") return null;
  const url =
    node.comment?.url ||
    node.issue?.url ||
    node.pullRequest?.url ||
    node.project?.url ||
    node.url ||
    null;
  return typeof url === "string" && url ? url : null;
}

export function normalizeLinearInboxItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return null;
  const identifier =
    typeof raw.identifier === "string" && raw.identifier ? raw.identifier : null;
  const commentId =
    (typeof raw.commentId === "string" && raw.commentId) ||
    linearCommentIdFromUrl(raw.url);
  return {
    id,
    identifier,
    commentId: commentId || null,
    type: typeof raw.type === "string" ? raw.type : "",
    label: raw.label || humanizeLinearType(raw.type),
    actor: typeof raw.actor === "string" ? raw.actor : "",
    title: raw.title || "Linear notification",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    body: typeof raw.body === "string" ? raw.body : "",
    url: typeof raw.url === "string" && raw.url ? raw.url : null,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
    readAt: raw.readAt || null,
    archivedAt: raw.archivedAt || null,
    issueTitle: typeof raw.issueTitle === "string" ? raw.issueTitle : "",
    subtitle: typeof raw.subtitle === "string" ? raw.subtitle : "",
  };
}

// GraphQL Notification node → the card both the top-bar widget and Inbox use.
// Title formula is load-bearing for the widget ("ACME-12 Some title").
export function mapLinearNotificationNode(node) {
  if (!node?.id) return null;
  const identifier = node.issue?.identifier || null;
  const title =
    [identifier, node.title].filter(Boolean).join(" ") || "Linear notification";
  const commentBody = linearNotificationCommentBody(node);
  const commentId =
    (typeof node.comment?.id === "string" && node.comment.id) ||
    (typeof node.pullRequestCommentId === "string" && node.pullRequestCommentId) ||
    linearCommentIdFromUrl(node.comment?.url || node.url);
  return normalizeLinearInboxItem({
    id: node.id,
    identifier,
    commentId,
    type: node.type || "",
    label: humanizeLinearType(node.type),
    actor:
      node.actor?.name ||
      (commentBody ? linearActorFromSubtitle(node.subtitle) : node.subtitle || ""),
    title,
    summary: summarizeLinearText(commentBody),
    body: commentBody,
    url: linearNotificationTargetUrl(node),
    createdAt: node.createdAt || null,
    updatedAt: node.updatedAt || null,
    readAt: node.readAt || null,
    archivedAt: node.archivedAt || null,
    issueTitle: node.issue?.title || "",
    subtitle: node.subtitle || "",
  });
}

export function filterLinearInbox(items, filter = "all") {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (filter === "unread") return list.filter(isLinearNotificationUnread);
  return list.filter((item) => !item.archivedAt);
}

// The newest notification activity (Linear's clock, ISO) on one ticket: the
// latest createdAt/updatedAt among its rows. A ticket read before this mark
// predates something we were notified about, so the Inbox rereads it. Linear
// also bumps updatedAt when a row is marked read, which costs one harmless
// reread. "" = no row for that ticket.
export function linearInboxTicketActivityAt(items, identifier) {
  const key = String(identifier || "").toUpperCase();
  if (!key) return "";
  let newest = "";
  let newestMs = -Infinity;
  for (const item of Array.isArray(items) ? items : []) {
    if (String(item?.identifier || "").toUpperCase() !== key) continue;
    for (const stamp of [item.createdAt, item.updatedAt]) {
      const ms = Date.parse(stamp || "");
      if (Number.isFinite(ms) && ms > newestMs) {
        newestMs = ms;
        newest = new Date(ms).toISOString();
      }
    }
  }
  return newest;
}

export function sortLinearInbox(items) {
  return [...(Array.isArray(items) ? items : [])].sort((a, b) =>
    String(b?.createdAt || "").localeCompare(String(a?.createdAt || "")),
  );
}

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function linearInboxDayKey(iso, nowMs = Date.now()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const now = new Date(nowMs);
  const day = startOfLocalDay(date);
  const today = startOfLocalDay(now);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return "today";
  if (diff === 1) return "yesterday";
  if (diff > 1 && diff < 7) return `dow-${date.getDay()}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const dayNum = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${dayNum}`;
}

export function linearInboxDayLabel(key, iso) {
  if (key === "today") return "Today";
  if (key === "yesterday") return "Yesterday";
  if (key === "unknown") return "Unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown";
  if (String(key).startsWith("dow-")) {
    return date.toLocaleDateString(undefined, { weekday: "long" });
  }
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function groupLinearInboxByDay(items, nowMs = Date.now()) {
  const groups = [];
  const index = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const key = linearInboxDayKey(item?.createdAt, nowMs);
    let group = index.get(key);
    if (!group) {
      group = { key, label: linearInboxDayLabel(key, item?.createdAt), items: [] };
      index.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export function searchLinearInbox(items, rawQuery) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const tokens = String(rawQuery || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return list;
  return list.filter((item) => {
    const hay = [
      item.identifier,
      item.title,
      item.issueTitle,
      item.actor,
      item.label,
      item.summary,
      item.body,
      item.subtitle,
      item.type,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

export function moveLinearInboxSelection(items, selectedId, delta) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return null;
  const idx = list.findIndex((item) => item.id === selectedId);
  const from = idx < 0 ? (delta >= 0 ? -1 : 0) : idx;
  const next = list[(from + delta + list.length * 4) % list.length];
  return next?.id || null;
}
