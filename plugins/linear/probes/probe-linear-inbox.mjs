#!/usr/bin/env node
// DOM-free regression probe for Linear Inbox mapping / grouping / search.
// Inbox is the history surface: read items stay visible, unread is a filter,
// local widget dismissals are not a reason to hide a row. The linear plugin's
// probe since 4.28b (scripts/ until then): it imports the plugin's legacy FE
// (client/legacy/), which a core probe may not (probe-plugin-layering (e)). It
// boots a server, so it is a test/probes.json integration entry, not a unit.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import { bootProbeServer, check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import {
  filterLinearInbox,
  groupLinearInboxByDay,
  humanizeLinearType,
  isLinearNotificationUnread,
  isLinearReviewNotification,
  isLinearReviewRequest,
  linearInboxDayKey,
  linearInboxTicketActivityAt,
  linearInboxDayLabel,
  linearInboxDetailVerbs,
  linearReviewDetailNote,
  mapLinearNotificationNode,
  moveLinearInboxSelection,
  normalizeLinearInboxItem,
  searchLinearInbox,
  sortLinearInbox,
  summarizeLinearText,
} from "../../../shared/linear-inbox-model.js";

// The linear plugin's legacy FE (4.28b) imports the shell by its browser URL
// ("/js/core/util.js"): in Node, a "/js/…" specifier from that tree is the
// checkout's public/js file, so the modules load here as they do in the page.
const LEGACY_FE = new URL("../client/legacy/", import.meta.url).href;
const PUBLIC_DIR = new URL("../../../public", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("/js/") && context.parentURL?.startsWith(LEGACY_FE)) {
      return nextResolve(`${PUBLIC_DIR}${specifier}`, context);
    }
    return nextResolve(specifier, context);
  },
});
const {
  linearIssueChipClass,
  renderLinearIssueLayout,
  renderLinearIssueProps,
  renderLinearIssueReactions,
} = await import("../client/legacy/linear-issue-view.js");
const { LINEAR_ISSUE_REVALIDATE_MS, linearIssueNeedsReread, openInLinearApp } = await import("../client/legacy/linear-client.js");

process.env.PROBE_QUIET ??= "1";

function localStamp(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour, 0, 0).toISOString();
}

const unreadComment = mapLinearNotificationNode({
  id: "n1",
  type: "issueNewComment",
  createdAt: localStamp(2026, 9, 14, 17),
  readAt: null,
  title: "Needs a second look",
  subtitle: "Saul commented",
  url: "https://linear.app/acme/issue/ENG-127",
  actor: { name: "Saul" },
  issue: { identifier: "ENG-127", title: "Owned bottleneck elsewhere" },
  comment: { id: "cmt-later", url: "https://linear.app/acme/issue/ENG-127#comment-1", body: "Please re-check the silent path." },
});

const readAssign = mapLinearNotificationNode({
  id: "n2",
  type: "issueAssignedToYou",
  createdAt: localStamp(2026, 9, 13, 12),
  readAt: localStamp(2026, 9, 13, 13),
  title: "Assigned to you",
  actor: { name: "Ada" },
  issue: { identifier: "OPS-917", title: "Owned stuck ticket" },
});

const archived = mapLinearNotificationNode({
  id: "n3",
  type: "issueStatusChanged",
  createdAt: localStamp(2026, 9, 10, 12),
  readAt: localStamp(2026, 9, 10, 13),
  archivedAt: localStamp(2026, 9, 10, 14),
  title: "Status changed",
  issue: { identifier: "ENG-200" },
});

const pr = mapLinearNotificationNode({
  id: "n4",
  type: "PullRequestNotification",
  createdAt: localStamp(2026, 9, 14, 16),
  title: "approved this pull request",
  subtitle: "bot[bot] approved",
  url: "https://linear.app/acme/inbox",
  pullRequest: { url: "https://linear.app/acme/review/pr-5", title: "PR #5" },
});

check("comment maps identifier + comment url + summary", unreadComment?.identifier === "ENG-127" && unreadComment.url.includes("#comment-1") && /silent path/.test(unreadComment.summary));
check("comment maps the comment id for scroll targeting", unreadComment?.commentId === "cmt-later");
check("widget title keeps identifier + Linear title", unreadComment?.title === "ENG-127 Needs a second look");
check("comment label is New comment", unreadComment?.label === "New comment");
check("unread has no readAt", isLinearNotificationUnread(unreadComment) === true);
check("read assign is not unread", isLinearNotificationUnread(readAssign) === false);
check("archived is not unread", isLinearNotificationUnread(archived) === false);
check("PR prefers the review url over the inbox permalink", pr?.url === "https://linear.app/acme/review/pr-5" && pr.identifier === null);
check("PR type humanizes", pr?.label === "Pull request notification");
check("PR is a review notification", isLinearReviewNotification(pr) === true);
check("comment is not a review notification", isLinearReviewNotification(unreadComment) === false);
check(
  "review detail verbs are copy + open-in-tab + Linear",
  linearInboxDetailVerbs(pr, { unread: true }).join(",") === "read,copy,tab,linear",
);
check(
  "ticket detail verbs are mark-read + copy + Linear (copy on every notification, not just reviews)",
  linearInboxDetailVerbs(unreadComment, { unread: true, inboxUrl: "https://linear.app" }).join(",") === "read,copy,linear",
);
check(
  "a read notification with no target of its own still offers copy (the inbox link)",
  linearInboxDetailVerbs({ id: "x", title: "Project update" }, { inboxUrl: "https://linear.app/acme/inbox" }).join(",") === "copy,linear",
);
check(
  "a ticket-only notification (identifier, no url) still offers copy",
  linearInboxDetailVerbs({ id: "y", identifier: "ENG-9" }).includes("copy"),
);
const requestedReview = mapLinearNotificationNode({
  id: "n-review",
  type: "pullRequestReviewRequested",
  createdAt: localStamp(2026, 9, 14, 15),
  title: "requested a review",
  subtitle: "Ada requested your review",
  url: "https://linear.app/acme/inbox",
  actor: { name: "Ada" },
  pullRequest: { url: "https://linear.app/acme/review/pr-9", title: "PR #9" },
});
check(
  "review-requested maps the review url and copy/tab verbs",
  requestedReview?.url === "https://linear.app/acme/review/pr-9" &&
    isLinearReviewNotification(requestedReview) &&
    linearInboxDetailVerbs(requestedReview, { unread: true }).includes("copy") &&
    linearInboxDetailVerbs(requestedReview, { unread: true }).includes("tab"),
);
check(
  "a ticket titled review is not treated as a review request",
  isLinearReviewNotification({
    type: "issueStatusChanged",
    title: "Ready for review",
    url: "https://linear.app/acme/issue/ENG-1",
  }) === false,
);
const prComment = mapLinearNotificationNode({
  id: "n5",
  type: "pullRequestCommented",
  createdAt: localStamp(2026, 9, 14, 16),
  title: "fix the silent path",
  subtitle: "Zebulon Farrow replied: Traced it and you are right.",
  url: "https://linear.app/acme/inbox",
  actor: { name: "Zebulon Farrow" },
  pullRequest: { url: "https://linear.app/acme/review/pr-7", title: "fix the silent path" },
  pullRequestCommentId: "prc-7",
});
check(
  "PR comment maps the comment body from the subtitle",
  prComment?.body === "Traced it and you are right." &&
    prComment.summary === "Traced it and you are right." &&
    prComment.commentId === "prc-7" &&
    prComment.label === "PR comment" &&
    prComment.actor === "Zebulon Farrow" &&
    isLinearReviewNotification(prComment),
);
const prMention = mapLinearNotificationNode({
  id: "n6",
  type: "pullRequestCommentMention",
  createdAt: localStamp(2026, 9, 14, 16),
  title: "fix the silent path",
  subtitle: "Ada mentioned you in a comment",
  actor: { name: "Ada" },
  pullRequest: { url: "https://linear.app/acme/review/pr-7", title: "fix the silent path" },
});
check(
  "PR mention without comment text does not invent a body",
  prMention?.label === "Mentioned in a PR comment" &&
    prMention.body === "" &&
    prMention.summary === "",
);
// Only a real review request says "review request" in the detail pane: being
// mentioned in a PR comment (2026-10-14) claimed a review nobody asked for.
check(
  "review-requested and re-requested are review requests",
  isLinearReviewRequest(requestedReview) &&
    isLinearReviewRequest({ type: "pullRequestReviewRerequested" }) &&
    linearReviewDetailNote(requestedReview).includes("review request"),
);
check(
  "a PR mention, comment, approval or failed check is never a review request",
  [prMention, prComment, ...["pullRequestMention", "pullRequestApproved", "pullRequestChecksFailed"].map((type) => ({ type }))]
    .every((item) => isLinearReviewNotification({ ...item, url: "https://linear.app/acme/review/pr-7" }) &&
      !isLinearReviewRequest(item) &&
      !/review request/i.test(linearReviewDetailNote(item)) &&
      linearReviewDetailNote(item).includes("pull request")),
);
check("missing id maps to null", mapLinearNotificationNode({ title: "nope" }) === null);
check("started state is the progress chip", linearIssueChipClass("started") === "is-progress");
const ticketHtml = renderLinearIssueLayout({
  identifier: "ENG-127",
  title: "Owned bottleneck elsewhere",
  state: "In Progress",
  stateType: "started",
  priority: "High",
  assignee: "Wren",
  creator: "Wren",
  createdAt: "2026-01-02T00:00:00.000Z",
  projectName: "Initial analysis",
  team: "Infra",
  description: "Need a second look.",
  comments: [
    { id: "cmt-later", body: "Later note", createdAt: "2026-09-02T12:00:00.000Z", author: "Bea" },
    { id: "cmt-first", body: "Need the trace first", createdAt: "2026-09-01T12:00:00.000Z", author: "Ada" },
    { id: "cmt-reply", parentId: "cmt-first", body: "On it", createdAt: "2026-09-01T13:00:00.000Z", author: "Bea" },
  ],
  history: [
    {
      createdAt: "2026-09-01T10:00:00.000Z",
      actor: { name: "Ada" },
      fromState: { name: "Todo" },
      toState: { name: "In Progress" },
    },
  ],
});
check(
  "shared ticket body includes status, priority, assignee, project",
  /plan-issue-props/.test(ticketHtml) &&
    /Status/.test(ticketHtml) &&
    /In Progress/.test(ticketHtml) &&
    /Priority/.test(ticketHtml) &&
    /High/.test(ticketHtml) &&
    /Assignee/.test(ticketHtml) &&
    /Wren/.test(ticketHtml) &&
    /Initial analysis/.test(ticketHtml) &&
    /Infra/.test(ticketHtml),
);
check(
  "shared ticket activity is chronological like Linear",
  /<h3>Activity<\/h3>/.test(ticketHtml) &&
    !/<h3>Comments<\/h3>/.test(ticketHtml) &&
    ticketHtml.indexOf("created the issue") < ticketHtml.indexOf("changed the status from Todo to In Progress") &&
    ticketHtml.indexOf("Need the trace first") < ticketHtml.indexOf("On it") &&
    ticketHtml.indexOf("On it") < ticketHtml.indexOf("Later note") &&
    ticketHtml.indexOf("changed the status from Todo to In Progress") < ticketHtml.indexOf("Need the trace first"),
);
check(
  "shared ticket includes a comment composer and reply control",
  /Leave a comment/.test(ticketHtml) &&
    /data-issue-verb="reply"/.test(ticketHtml) &&
    /plan-issue-replies/.test(ticketHtml),
);
const repliesHtml = (ticketHtml.match(/<ol class="plan-issue-replies">[\s\S]*?<\/ol>/) || [])[0] || "";
check(
  "thread replies stay one level and have no nested Reply",
  repliesHtml.includes("On it") && !/data-issue-verb="reply"/.test(repliesHtml),
);
// Reactions render as chips (glyph or proxied image + count, pressed when
// yours) plus an add button; an empty comment keeps a quiet header button.
const reactionTicket = renderLinearIssueLayout({
  identifier: "ENG-127",
  title: "Reactions",
  description: "Body",
  reactions: [{ emoji: "eyes", glyph: "👀", imageUrl: "", count: 2, mine: true, users: ["You", "Ada"] }],
  comments: [
    {
      id: "cmt-r",
      body: "Has reactions",
      createdAt: "2026-09-01T12:00:00.000Z",
      author: "Ada",
      reactions: [
        { emoji: "party-parrot", glyph: "", imageUrl: "/api/linear/emoji/party-parrot", count: 1, mine: false, users: ["Bea"] },
        { emoji: "unknown_one", glyph: "", imageUrl: "", count: 1, mine: false, users: [] },
      ],
    },
    { id: "cmt-none", body: "No reactions", createdAt: "2026-09-02T12:00:00.000Z", author: "Bea", reactions: [] },
  ],
});
const issueRow = (reactionTicket.match(/<div class="plan-issue-reactions"[^>]*data-reaction-comment=""[\s\S]*?<\/div>/) || [])[0] || "";
check(
  "issue reactions render under the description with an add button",
  /data-emoji="eyes"/.test(issueRow) &&
    /aria-pressed="true"/.test(issueRow) &&
    /👀/.test(issueRow) &&
    /You and Ada reacted with :eyes:/.test(issueRow) &&
    /data-issue-verb="react"/.test(issueRow) &&
    reactionTicket.indexOf("Body") < reactionTicket.indexOf('data-reaction-comment=""'),
);
check(
  "comment reactions show a proxied workspace emoji and fall back to :name:",
  /<img class="plan-issue-reaction-image" src="\/api\/linear\/emoji\/party-parrot"/.test(reactionTicket) &&
    /:unknown_one:/.test(reactionTicket) &&
    /1 person reacted with :unknown_one:/.test(reactionTicket),
);
check(
  "a comment without reactions gets only a quiet header add button",
  /plan-issue-reaction-add is-quiet"[^>]*data-reaction-comment="cmt-none"/.test(reactionTicket) &&
    !/class="plan-issue-reactions[^"]*"[^>]*data-reaction-comment="cmt-none"/.test(reactionTicket) &&
    !/is-quiet"[^>]*data-reaction-comment="cmt-r"/.test(reactionTicket),
);
check(
  "reaction controls never carry data-comment-id (the Inbox reveal queries it)",
  !/data-issue-verb="react(?:ion)?"[^>]*data-comment-id/.test(reactionTicket) &&
    !/data-comment-id[^>]*data-issue-verb="react(?:ion)?"/.test(reactionTicket),
);
check(
  "reaction markup is escaped",
  !/<script/.test(
    renderLinearIssueReactions(
      [{ emoji: "x", glyph: "<script>1</script>", count: 1, mine: false, users: ["<b>"] }],
      { issueId: "ENG-1\"><script>", commentId: "c" },
    ),
  ),
);
check(
  "no issue id or no reactions renders nothing unless asked",
  renderLinearIssueReactions([{ emoji: "eyes", count: 1 }], {}) === "" &&
    renderLinearIssueReactions([], { issueId: "ENG-1" }) === "" &&
    /plan-issue-reactions is-empty/.test(renderLinearIssueReactions([], { issueId: "ENG-1", always: true })),
);
check(
  "a loading or pre-reaction detail shows no issue reaction row",
  !/data-reaction-comment=""/.test(renderLinearIssueLayout({ identifier: "ENG-1", title: "x" })) &&
    !/data-reaction-comment=""/.test(renderLinearIssueLayout({ identifier: "ENG-1", reactions: [] }, { loading: true })),
);
check(
  "shared ticket props stay identical without a host",
  /Status/.test(renderLinearIssueProps({ state: "Todo", stateType: "unstarted" })),
);
// A related ticket links by its own URL only (phase 1 increment 1.6): one
// without a URL gets no link, never one built into a fixed workspace.
const linkedHrefs = [
  ...renderLinearIssueLayout({
    identifier: "OPS-711",
    title: "Links",
    parent: { identifier: "OPS-700", title: "Parent", url: "https://linear.app/acme/issue/OPS-700" },
    children: [{ identifier: "OPS-718", title: "Child" }],
  }).matchAll(/class="plan-issue-link" href="([^"]*)"/g),
].map((match) => match[1]);
check(
  "a related ticket links by its own URL; one without a URL gets no link",
  linkedHrefs.join(",") === "https://linear.app/acme/issue/OPS-700",
  linkedHrefs.join(","),
);

const all = sortLinearInbox([readAssign, unreadComment, archived, pr]);
check("sort is newest first", all[0]?.id === "n1" && all[1]?.id === "n4");
check("all filter drops archived only", filterLinearInbox(all, "all").map((n) => n.id).join(",") === "n1,n4,n2");
check("unread filter is unread + unarchived", filterLinearInbox(all, "unread").map((n) => n.id).join(",") === "n1,n4");

const now = new Date(2026, 8, 14, 18, 0, 0).getTime();
check("today key", linearInboxDayKey(localStamp(2026, 9, 14, 17), now) === "today");
check("yesterday key", linearInboxDayKey(localStamp(2026, 9, 13, 12), now) === "yesterday");
check("today label", linearInboxDayLabel("today") === "Today");
const groups = groupLinearInboxByDay(filterLinearInbox(all, "all"), now);
check("day groups newest-day first via input order", groups[0]?.key === "today" && groups[0].items.length === 2);
check("yesterday group exists", groups.some((g) => g.key === "yesterday" && g.items[0].id === "n2"));

const hits = searchLinearInbox(all, "silent ENG-127");
check("search requires every token", hits.length === 1 && hits[0].id === "n1");
check("search finds actor", searchLinearInbox(all, "ada").map((n) => n.id).join(",") === "n2");
check("empty search is the full list", searchLinearInbox(all, "  ").length === all.length);

check("move wraps forward", moveLinearInboxSelection(filterLinearInbox(all, "all"), "n2", 1) === "n1");
check("move wraps backward", moveLinearInboxSelection(filterLinearInbox(all, "unread"), "n1", -1) === "n4");
check("move on empty is null", moveLinearInboxSelection([], "n1", 1) === null);

const normalized = normalizeLinearInboxItem({
  id: "local-1",
  identifier: "OPS-1",
  type: "issueMention",
  title: "OPS-1 Mentioned",
  createdAt: "2026-09-14T10:00:00.000Z",
});
check("normalize fills unread defaults", normalized.readAt === null && normalized.label === "Mentioned");
check("normalize rejects empty id", normalizeLinearInboxItem({ title: "x" }) === null);
check("summarize clips", summarizeLinearText("word ".repeat(80), 40).endsWith("…"));
check("known type labels", humanizeLinearType("issueCommentMention") === "Mentioned in a comment");

// Freshness: the newest notification activity on a ticket, and when the shared
// issue cache must reread a ticket it already holds.
check(
  "map keeps the notification's updatedAt",
  mapLinearNotificationNode({ id: "u1", createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T11:00:00.000Z" })?.updatedAt ===
    "2026-09-14T11:00:00.000Z",
);
const activityRows = [
  { id: "a1", identifier: "ENG-1", createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T10:30:00.000Z" },
  { id: "a2", identifier: "eng-1", createdAt: "2026-09-14T10:10:00Z", updatedAt: null },
  { id: "a3", identifier: "ENG-2", createdAt: "2026-09-14T12:00:00.000Z" },
  { id: "a4", identifier: null, createdAt: "2026-09-14T13:00:00.000Z" },
];
check(
  "ticket activity is the newest createdAt/updatedAt among that ticket's rows (case-blind)",
  linearInboxTicketActivityAt(activityRows, "ENG-1") === "2026-09-14T10:30:00.000Z",
);
check("ticket activity is empty with no row or no ticket", linearInboxTicketActivityAt(activityRows, "ENG-9") === "" && linearInboxTicketActivityAt(activityRows, "") === "");
check(
  "ticket activity skips unparseable stamps",
  linearInboxTicketActivityAt([{ identifier: "X-1", createdAt: "not a date", updatedAt: "2026-09-14T09:00:00.000Z" }], "X-1") ===
    "2026-09-14T09:00:00.000Z",
);
const t0 = Date.parse("2026-09-14T12:00:00.000Z");
const readEntry = { detail: { identifier: "ENG-1" }, fetchedAt: t0, notifiedThrough: "2026-09-14T10:30:00.000Z" };
check("reread: never without a detail (the plain load path owns that)", linearIssueNeedsReread({ inflight: {} }, { notifiedAt: "2026-09-14T11:00:00.000Z" }) === false && linearIssueNeedsReread(undefined) === false);
check("reread: a notification newer than the read's mark", linearIssueNeedsReread(readEntry, { notifiedAt: "2026-09-14T10:31:00.000Z", now: t0 }) === true);
check("reread: not for the mark the read already covered", linearIssueNeedsReread(readEntry, { notifiedAt: "2026-09-14T10:30:00.000Z", now: t0 }) === false);
check("reread: not for an older notification", linearIssueNeedsReread(readEntry, { notifiedAt: "2026-09-14T09:00:00.000Z", now: t0 }) === false);
check(
  "reread: a mark against a read that covered none (the Plan read it)",
  linearIssueNeedsReread({ detail: {}, fetchedAt: t0 }, { notifiedAt: "2026-09-01T00:00:00.000Z", now: t0 }) === true,
);
check(
  "reread: the browser clock never decides a notification mark (skew-proof)",
  linearIssueNeedsReread(readEntry, { notifiedAt: "2026-09-14T10:31:00.000Z", now: t0 - 3_600_000 }) === true &&
    linearIssueNeedsReread(readEntry, { notifiedAt: "2026-09-14T10:00:00.000Z", now: t0 + 3_600_000 }) === false,
);
check("reread: revalidate inside the window serves the cache", linearIssueNeedsReread(readEntry, { revalidate: true, now: t0 + LINEAR_ISSUE_REVALIDATE_MS - 1 }) === false);
check("reread: revalidate past the window rereads", linearIssueNeedsReread(readEntry, { revalidate: true, now: t0 + LINEAR_ISSUE_REVALIDATE_MS }) === true);
check("reread: a stale detail without revalidate or a mark is served", linearIssueNeedsReread(readEntry, { now: t0 + 3_600_000 }) === false);
check("reread: a detail that never read (no fetchedAt) revalidates", linearIssueNeedsReread({ detail: {} }, { revalidate: true, now: t0 }) === true);

// A recording `open` shim leads the server's PATH: should the Linear open's
// live-only gate ever regress (or this probe run against older server code,
// which ran `open` unconditionally), the route's execFile("open") records here
// instead of launching Linear.app. Self-tests, neither of which can reach the
// real `open`: the shim records when run by its absolute path, and PATH
// resolves `open` to it; the open requests below run only when both pass.
const openShimRoot = tmpDir("linear-open", { reap: true });
const openShimDir = path.join(openShimRoot, "bin");
const openShimLog = path.join(openShimRoot, "open-shim.log");
const openShimPath = `${openShimDir}${path.delimiter}${process.env.PATH || ""}`;
const readOpenShimLog = () => {
  try {
    return fs.readFileSync(openShimLog, "utf8");
  } catch {
    return "";
  }
};
fs.mkdirSync(openShimDir);
fs.writeFileSync(
  path.join(openShimDir, "open"),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openShimLog}'\n`,
  { mode: 0o755 },
);
execFileSync(path.join(openShimDir, "open"), ["shim-self-test"]);
const openShimResolved = execFileSync("/bin/sh", ["-c", "command -v open"], {
  env: { ...process.env, PATH: openShimPath },
  encoding: "utf8",
}).trim();
const openShimReady = readOpenShimLog() === "shim-self-test\n" && openShimResolved === path.join(openShimDir, "open");
check("self-test: the open shim records and leads PATH", openShimReady,
  `${JSON.stringify(readOpenShimLog())} ${openShimResolved}`);
fs.writeFileSync(openShimLog, "");

// A Linear GraphQL fixture server for the slug checks at the end: the probe
// server's SCRIPTORIUM_LINEAR_API_URL (2.6b) points its real reads here (a
// loopback URL, the only kind a non-primary instance may reach: 2.11). Every
// read answers viewer{organization} with `fixtureOrg` (null: Linear names no
// org); ENG-127 is the one known issue.
let fixtureOrg = null;
const fixtureQueries = [];
const fixtureGraphql = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const { query = "", variables = {} } = JSON.parse(raw || "{}");
    // The Connect check is the one unnamed query.
    const op = query.match(/\b(?:query|mutation)\s+(\w+)/)?.[1] || (/viewer\s*\{\s*id\s+name\b/.test(query) ? "Connect" : "");
    fixtureQueries.push({ op, query });
    const organization = fixtureOrg;
    const page = { hasNextPage: false, endCursor: null };
    const node = {
      id: "gql-assigned",
      type: "issueAssignedToYou",
      createdAt: localStamp(2026, 9, 13, 12),
      readAt: localStamp(2026, 9, 13, 13),
      title: "Assigned to you",
      issue: { identifier: "ENG-127", title: "Owned bottleneck elsewhere" },
    };
    const data = {
      Connect: { viewer: { id: "viewer-fixture", name: "Ada", organization } },
      ReportViewerNotifications: { viewer: { organization }, notifications: { nodes: [node] } },
      ReportViewerInbox: { viewer: { organization }, notifications: { pageInfo: page, nodes: [node] } },
      ReportViewerPlan: { viewer: { name: "Ada", organization, assignedIssues: { nodes: [], pageInfo: page } } },
      ReportViewerIssue: {
        issue: variables.id === "ENG-127"
          ? { identifier: "ENG-127", title: "Owned bottleneck elsewhere", url: "https://linear.app/acme/issue/ENG-127" }
          : null,
      },
    }[op] || {};
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data }));
  });
});
await new Promise((resolve) => fixtureGraphql.listen(0, "127.0.0.1", resolve));

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
    REPORT_VIEWER_LINEAR_PLAN_TEST: "1",
    // The Linear desktop open's flag set, but no log seam (whatever the shell
    // carries): an isolated instance still answers reason:"off" (below).
    REPORT_VIEWER_LINEAR_DESKTOP_OPEN: "1",
    REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG: "",
    PATH: openShimPath,
    // No workspace slug pinned (a shell or .env.local line would pin one).
    LINEAR_WORKSPACE: "",
  },
});
// The workspace slugs in the linear.app links a response carries.
const linearSlugsIn = (value) =>
  [...new Set([...JSON.stringify(value).matchAll(/linear\.app\/([^/"\s]+)\//g)].map((match) => match[1]))].join(",");
const postJson = (url, body) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
// A refusal in the HTTP kit's envelope (4.5b): the old status, {ok: false}, the
// code, and the old sentence when one is given.
async function refusal(response, status, code, error) {
  const json = await response.json().catch(() => null);
  const ok = response.status === status && json?.ok === false && json.code === code && (error === undefined || json.error === error);
  return { ok, detail: JSON.stringify({ status: response.status, body: json }) };
}
try {
  const base = `http://127.0.0.1:${harness.port}`;
  const empty = await fetch(`${base}/api/linear/inbox`);
  const emptyJson = await empty.json();
  check("inbox GET before seed is configured+empty", empty.ok && emptyJson.configured === true && Array.isArray(emptyJson.notifications) && emptyJson.notifications.length === 0);
  // No slug known (none pinned, nothing read from Linear; phase 1 increment
  // 1.6): the inbox link is linear.app's root and a bare pasted ticket ID gets
  // no URL, so no link the server builds names a workspace.
  const bareTicket = await (await postJson(`${base}/api/linear/issue`, { input: "eng-127" })).json();
  const pastedTicket = await (await postJson(`${base}/api/linear/issue`, {
    input: "https://linear.app/acme/issue/ENG-128/title",
  })).json();
  check(
    "no slug known: the inbox link is linear.app's root",
    emptyJson.inboxUrl === "https://linear.app/" && linearSlugsIn(emptyJson) === "",
    emptyJson.inboxUrl,
  );
  check(
    "no slug known: a bare pasted ticket ID gets no URL; a pasted URL keeps its own",
    bareTicket.issue?.identifier === "ENG-127" && bareTicket.issue.url === "" && linearSlugsIn(bareTicket) === "" &&
      pastedTicket.issue?.url === "https://linear.app/acme/issue/ENG-128/title",
    JSON.stringify([bareTicket.issue?.url, pastedTicket.issue?.url]),
  );
  // The 4.5b envelope on the routes' own refusals (no upstream call: each is
  // refused before one).
  for (const [label, response, status, code, error] of [
    ["ticket lookup: an empty input", await postJson(`${base}/api/linear/issue`, { input: "" }), 400, "invalid_ticket",
      "Paste a Linear ticket ID or URL."],
    ["ticket lookup: no ticket ID in the input", await postJson(`${base}/api/linear/issue`, { input: "no id here" }), 400,
      "invalid_ticket", "Could not find a Linear ticket ID in that input."],
    ["mark-read: no id", await postJson(`${base}/api/linear/notifications/read`, {}), 400, "invalid_request",
      "Provide a notification id to mark read."],
    ["Connect: no key", await postJson(`${base}/api/linear/notifications/connect`, {}), 400, "key_required",
      "Paste a Linear personal API key."],
    ["Connect: a spaced key", await postJson(`${base}/api/linear/notifications/connect`, { key: "lin api fixture" }), 400,
      "invalid_key", "That doesn't look like a Linear API key (one line of visible characters, no spaces)."],
    ["issue detail: no ticket ID in the path", await fetch(`${base}/api/linear/plan/issue/no-id`), 400, "invalid_ticket",
      "Could not find a Linear ticket ID in that input."],
  ]) {
    const answer = await refusal(response, status, code, error);
    check(`${label}: ${status} ${code} in the envelope, its sentence kept`, answer.ok, answer.detail);
  }

  const seed = await fetch(`${base}/api/linear/inbox/_test/set`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      notifications: [
        {
          id: "http-unread",
          type: "issueNewComment",
          identifier: "ENG-127",
          title: "ENG-127 comment",
          createdAt: localStamp(2026, 9, 14, 17),
          readAt: null,
        },
        {
          id: "http-read",
          type: "issueAssignedToYou",
          identifier: "OPS-917",
          title: "OPS-917 assigned",
          createdAt: localStamp(2026, 9, 13, 12),
          readAt: localStamp(2026, 9, 13, 13),
        },
        {
          id: "http-archived",
          type: "issueStatusChanged",
          identifier: "ENG-200",
          title: "ENG-200 archived",
          createdAt: localStamp(2026, 9, 10, 12),
          archivedAt: localStamp(2026, 9, 10, 14),
        },
      ],
    }),
  });
  check("inbox test seam accepts a fixture", seed.ok);

  const inbox = await (await fetch(`${base}/api/linear/inbox?fresh=1`)).json();
  check(
    "inbox history includes read and drops archived",
    inbox.notifications.map((n) => n.id).join(",") === "http-unread,http-read",
  );
  check("inbox unread card still has no readAt", inbox.notifications[0].readAt === null);

  const widgetBefore = await (await fetch(`${base}/api/linear/notifications?fresh=1`)).json();
  check(
    "unread widget lists the live inbox card",
    Array.isArray(widgetBefore.notifications) &&
      widgetBefore.notifications.some((n) => n.id === "http-unread"),
  );

  const marked = await fetch(`${base}/api/linear/notifications/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "http-unread" }),
  });
  const markedJson = await marked.json();
  check("inbox mark-read updates the fixture", marked.ok && markedJson.marked === 1);

  const afterRead = await (await fetch(`${base}/api/linear/inbox?fresh=1`)).json();
  check(
    "read card stays in inbox history",
    afterRead.notifications.length === 2 && afterRead.notifications.every((n) => n.readAt),
  );

  const widgetAfterRead = await (await fetch(`${base}/api/linear/notifications?fresh=1`)).json();
  check(
    "unread widget drops a card the inbox marked read",
    Array.isArray(widgetAfterRead.notifications) &&
      widgetAfterRead.notifications.every((n) => n.id !== "http-unread"),
  );

  const resurrect = await fetch(`${base}/api/linear/inbox/_test/set`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      notifications: [
        {
          id: "http-unread",
          type: "issueNewComment",
          identifier: "ENG-127",
          title: "ENG-127 comment",
          createdAt: localStamp(2026, 9, 14, 17),
          readAt: null,
        },
      ],
    }),
  });
  check("inbox test seam can re-seed the marked id as unread", resurrect.ok);
  const widgetAfterResurrect = await (await fetch(`${base}/api/linear/notifications?fresh=1`)).json();
  check(
    "widget keeps an inbox-acked card hidden if Linear still reports unread",
    Array.isArray(widgetAfterResurrect.notifications) &&
      widgetAfterResurrect.notifications.every((n) => n.id !== "http-unread"),
  );

  const planSeed = await fetch(`${base}/api/linear/plan/_test/set`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      issues: [
        {
          identifier: "ENG-127",
          title: "Owned bottleneck elsewhere",
          state: "In Progress",
          stateType: "started",
          comments: [
            {
              id: "cmt-first",
              body: "Need the trace first",
              createdAt: "2026-09-01T12:00:00.000Z",
              user: { name: "Ada" },
            },
          ],
        },
      ],
    }),
  });
  check("plan test seam accepts a ticket for comments", planSeed.ok);

  const posted = await fetch(`${base}/api/linear/plan/issue/ENG-127/comment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "Posted from probe" }),
  });
  const postedJson = await posted.json();
  check(
    "comment POST creates a root comment",
    posted.ok && postedJson.comment?.body === "Posted from probe" && postedJson.comment?.id,
  );

  const blank = await fetch(`${base}/api/linear/plan/issue/ENG-127/comment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "   " }),
  });
  const blankAnswer = await refusal(blank, 400, "comment_required", "Write a comment first.");
  check("blank comment is rejected (400 comment_required)", blankAnswer.ok, blankAnswer.detail);
  const orphanReply = await refusal(
    await postJson(`${base}/api/linear/plan/issue/ENG-127/comment`, { body: "A reply", parentId: "cmt-none" }),
    400, "parent_not_found", "No comment to reply to.",
  );
  check("a reply to no comment is rejected (400 parent_not_found)", orphanReply.ok, orphanReply.detail);
  const unknownTicket = await refusal(
    await postJson(`${base}/api/linear/plan/issue/ZZZ-404/comment`, { body: "Hello" }), 404, "issue_not_found", "No test issue ZZZ-404.",
  );
  check("a comment on an unknown ticket is 404 issue_not_found", unknownTicket.ok, unknownTicket.detail);
  const unknownDetail = await refusal(await fetch(`${base}/api/linear/plan/issue/ZZZ-404`), 404, "issue_not_found", "No test issue ZZZ-404.");
  check("an unknown ticket's detail is 404 issue_not_found", unknownDetail.ok, unknownDetail.detail);

  const replied = await fetch(`${base}/api/linear/plan/issue/ENG-127/comment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "Reply from probe", parentId: "cmt-first" }),
  });
  const repliedJson = await replied.json();
  check(
    "comment POST can reply to a parent",
    replied.ok && repliedJson.comment?.parentId === "cmt-first",
  );

  const issue = await (await fetch(`${base}/api/linear/plan/issue/ENG-127`)).json();
  const comments = issue.issue?.comments || [];
  const activity = issue.issue?.activity || [];
  const first = activity.find((row) => row.body === "Need the trace first");
  check(
    "issue GET keeps posted comment and nested reply",
    comments.some((row) => row.body === "Posted from probe") &&
      first?.replies?.some((row) => row.body === "Reply from probe"),
  );

  // Reactions over the plan test seam: the real changeLinearReaction and the
  // real image fetch run against stand-in transports (viewer "viewer-test"),
  // and GET /_test/stats shows every call they made.
  const PNG_1PX =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const UPLOADS = "https://uploads.linear.app/probe";
  const reactionSeed = {
    issues: [
      {
        identifier: "ENG-128",
        previousIdentifiers: ["OLD-7"],
        title: "Reactions",
        state: "Todo",
        stateType: "unstarted",
        reactions: [
          { id: "ri-1", emoji: "eyes", createdAt: "2026-09-01T11:00:00.000Z", user: { id: "u-ada", name: "Ada" } },
        ],
        comments: [
          {
            id: "cmt-rx",
            body: "React to me",
            createdAt: "2026-09-01T12:00:00.000Z",
            user: { name: "Ada" },
            reactions: [
              { id: "rc-1", emoji: "party-parrot", createdAt: "2026-09-01T12:01:00.000Z", user: { id: "u-bea", name: "Bea" } },
              { id: "rc-2", emoji: "+1", createdAt: "2026-09-01T12:02:00.000Z", user: { id: "viewer-test", name: "You" } },
              { id: "rc-3", emoji: "+1", createdAt: "2026-09-01T12:03:00.000Z", user: { id: "u-bea", name: "Bea" } },
            ],
          },
        ],
      },
      { identifier: "ENG-129", title: "Other", state: "Todo", stateType: "unstarted", comments: [] },
    ],
    emojis: [
      { name: "party-parrot", url: `${UPLOADS}/parrot.png` },
      { name: "sneaky-svg", url: `${UPLOADS}/sneaky.svg` },
      { name: "elsewhere", url: "https://evil.example/elsewhere.png" },
      { name: "plain-http", url: "http://uploads.linear.app/probe/plain.png" },
      { name: "moved", url: `${UPLOADS}/moved.png` },
      { name: "huge", url: `${UPLOADS}/huge.png` },
      { name: "huge-chunked", url: `${UPLOADS}/huge-chunked.png` },
    ],
    emojiFiles: {
      [`${UPLOADS}/parrot.png`]: { type: "image/png", base64: PNG_1PX },
      [`${UPLOADS}/sneaky.svg`]: { type: "image/svg+xml", base64: "PHN2Zy8+" },
      [`${UPLOADS}/moved.png`]: { status: 302, location: "https://evil.example/x.png" },
      [`${UPLOADS}/huge.png`]: { type: "image/png", base64: PNG_1PX, length: 2 * 1024 * 1024 },
      [`${UPLOADS}/huge-chunked.png`]: { type: "image/png", size: 1024 * 1024 + 1 },
    },
  };
  const seedReactions = (extra = {}) =>
    fetch(`${base}/api/linear/plan/_test/set`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...reactionSeed, ...extra }),
    });
  const seamStats = async () => (await fetch(`${base}/api/linear/plan/_test/stats`)).json();
  check("plan test seam accepts reactions + workspace emoji", (await seedReactions()).ok);
  const react = (id, body, headers = { "content-type": "application/json" }) =>
    fetch(`${base}/api/linear/plan/issue/${id}/reaction`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const groupsOf = (reactions) =>
    (reactions || []).map((group) => `${group.emoji}:${group.count}:${group.mine}`).join(",");
  const rxDetail = (await (await fetch(`${base}/api/linear/plan/issue/ENG-128`)).json()).issue;
  const rxComment = rxDetail?.comments?.find((row) => row.id === "cmt-rx");
  check(
    "issue GET maps issue + comment reactions with glyphs, images and mine",
    rxDetail?.reactions?.[0]?.emoji === "eyes" &&
      rxDetail.reactions[0].glyph === "👀" &&
      rxDetail.reactions[0].mine === false &&
      groupsOf(rxComment?.reactions) === "party-parrot:1:false,+1:2:true" &&
      rxComment.reactions[0].imageUrl === "/api/linear/emoji/party-parrot" &&
      rxComment.reactions[1].glyph === "👍",
    groupsOf(rxComment?.reactions),
  );

  const added = await react("ENG-128", { commentId: "cmt-rx", emoji: "party-parrot", action: "add" });
  const addedJson = await added.json();
  const addedParrot = addedJson.reactions?.find((group) => group.emoji === "party-parrot");
  check(
    "reaction POST adds yours to someone else's chip",
    added.ok && addedJson.commentId === "cmt-rx" && addedParrot?.count === 2 && addedParrot.mine === true &&
      addedParrot.users[0] === "You",
  );
  let stats = await seamStats();
  const creates = stats.reactionCalls.filter((call) => call.operation === "ReportViewerReactionCreate");
  check(
    "the add read its target, then wrote once, unretried, with a server-minted id on the comment",
    stats.reactionCalls[0]?.operation === "ReportViewerCommentReactions" &&
      stats.reactionCalls[0].variables.issueId === "ENG-128" &&
      creates.length === 1 && creates[0].resilient === false &&
      /^[0-9a-f-]{36}$/.test(creates[0].variables.input?.id || "") &&
      creates[0].variables.input.commentId === "cmt-rx" && !("issueId" in creates[0].variables.input),
    JSON.stringify(stats.reactionCalls),
  );
  const again = await (await react("ENG-128", { commentId: "cmt-rx", emoji: "party-parrot", action: "add" })).json();
  stats = await seamStats();
  check(
    "adding the same reaction again is a no-op that writes nothing",
    again.reactions?.find((group) => group.emoji === "party-parrot")?.count === 2 &&
      stats.reactionCalls.filter((call) => call.operation === "ReportViewerReactionCreate").length === 1,
  );
  const removed = await (await react("ENG-128", { commentId: "cmt-rx", emoji: "+1", action: "remove" })).json();
  stats = await seamStats();
  const deletes = stats.reactionCalls.filter((call) => call.operation === "ReportViewerReactionDelete");
  check(
    "reaction POST removes only your own reaction (a teammate's +1 stays)",
    removed.ok && groupsOf(removed.reactions) === "party-parrot:2:true,+1:1:false" &&
      deletes.length === 1 && deletes[0].variables.id === "rc-2" && deletes[0].resilient === false,
    `${groupsOf(removed.reactions)} ${JSON.stringify(deletes)}`,
  );
  const removedAgain = await react("ENG-128", { commentId: "cmt-rx", emoji: "+1", action: "remove" });
  check("removing a reaction you no longer have is a no-op", removedAgain.ok);
  const issueAdd = await (await react("ENG-128", { emoji: "tada", action: "add" })).json();
  stats = await seamStats();
  const issueCreate = stats.reactionCalls.filter((call) => call.operation === "ReportViewerReactionCreate").at(-1);
  check(
    "reaction POST without a comment reacts to the issue (by its UUID)",
    issueAdd.ok && issueAdd.commentId === "" &&
      issueAdd.reactions.map((group) => `${group.emoji}:${group.mine}`).join(",") === "eyes:false,tada:true" &&
      issueAdd.reactions[1].glyph === "🎉" &&
      issueCreate?.variables?.input?.issueId === "issue-ENG-128",
  );
  const persisted = (await (await fetch(`${base}/api/linear/plan/issue/ENG-128`)).json()).issue;
  check(
    "issue GET shows the written reactions",
    persisted.reactions.some((group) => group.emoji === "tada" && group.mine) &&
      groupsOf(persisted.comments.find((row) => row.id === "cmt-rx")?.reactions) === "party-parrot:2:true,+1:1:false",
  );
  const moved = await react("OLD-7", { commentId: "cmt-rx", emoji: "heart", action: "add" });
  const movedJson = await moved.json();
  check(
    "a ticket opened by a previous identifier can react to its comments",
    moved.ok && movedJson.reactions?.some((group) => group.emoji === "heart" && group.mine),
    `${moved.status} ${JSON.stringify(movedJson)}`,
  );

  const textPlain = await refusal(await react("ENG-128", "emoji=eyes&action=add", { "content-type": "text/plain" }),
    415, "json-required", "Send the reaction as JSON.");
  check("a non-JSON reaction POST is refused (415 json-required, the kit's gate with the route's sentence)", textPlain.ok, textPlain.detail);
  const badEmoji = await refusal(await react("ENG-128", { emoji: "<img src=x>", action: "add" }), 400, "invalid_emoji",
    "Pick an emoji to react with.");
  check("a bad shortcode is refused (400 invalid_emoji)", badEmoji.ok, badEmoji.detail);
  const badAction = await refusal(await react("ENG-128", { emoji: "eyes", action: "toggle" }), 400, "invalid_action",
    "Reaction action must be 'add' or 'remove'.");
  check("an unknown action is refused (400 invalid_action)", badAction.ok, badAction.detail);
  const badComment = await refusal(await react("ENG-128", { commentId: "a b", emoji: "eyes", action: "add" }), 400,
    "invalid_comment_id", "That isn't a Linear comment id.");
  check("a malformed comment id is refused (400 invalid_comment_id)", badComment.ok, badComment.detail);
  const foreignComment = await refusal(await react("ENG-129", { commentId: "cmt-rx", emoji: "eyes", action: "add" }), 404,
    "comment_not_found", "That comment isn't on ENG-129.");
  check("a comment from another issue is refused (404 comment_not_found)", foreignComment.ok, foreignComment.detail);
  const goneComment = await react("ENG-128", { commentId: "cmt-gone", emoji: "eyes", action: "add" });
  const goneIssue = await react("ENG-999", { emoji: "eyes", action: "add" });
  const goneBodies = [await goneComment.json(), await goneIssue.json()];
  check(
    "a deleted comment or unknown issue is a 404 in our words, not Linear's (comment_not_found, issue_not_found)",
    goneComment.status === 404 && goneIssue.status === 404 &&
      goneBodies[0]?.ok === false && goneBodies[0].code === "comment_not_found" &&
      goneBodies[1]?.ok === false && goneBodies[1].code === "issue_not_found" &&
      !/Entity not found/.test(JSON.stringify(goneBodies)),
    JSON.stringify(goneBodies),
  );

  check("forced reaction failure seeds", (await seedReactions({ failReactions: "Linear is down" })).ok);
  const failed = await react("ENG-128", { commentId: "cmt-rx", emoji: "eyes", action: "add" });
  const failedJson = await failed.json();
  const afterFail = (await (await fetch(`${base}/api/linear/plan/issue/ENG-128`)).json()).issue;
  check(
    "a failed write answers 502 upstream_error with its error and changes nothing",
    failed.status === 502 && failedJson.ok === false && failedJson.code === "upstream_error" && failedJson.error === "Linear is down" &&
      !afterFail.comments.find((row) => row.id === "cmt-rx")?.reactions.some((group) => group.emoji === "eyes"),
  );
  check("reaction seam re-seeds", (await seedReactions()).ok);

  const emojis = await (await fetch(`${base}/api/linear/emojis`)).json();
  check(
    "workspace emoji list carries this server's image paths, fresh",
    emojis.fresh === true &&
      emojis.emojis?.slice(0, 2).map((row) => `${row.name}=${row.url}`).join(",") ===
        "party-parrot=/api/linear/emoji/party-parrot,sneaky-svg=/api/linear/emoji/sneaky-svg",
  );
  const image = await fetch(`${base}/api/linear/emoji/party-parrot`);
  const imageBytes = Buffer.from(await image.arrayBuffer());
  check(
    "workspace emoji image is served raster-only with nosniff + a closed CSP",
    image.status === 200 &&
      image.headers.get("content-type") === "image/png" &&
      image.headers.get("x-content-type-options") === "nosniff" &&
      image.headers.get("content-security-policy") === "default-src 'none'" &&
      imageBytes.equals(Buffer.from(PNG_1PX, "base64")),
  );
  stats = await seamStats();
  check(
    "the image was fetched upstream with the key and redirects off",
    stats.emojiFetches.length === 1 &&
      stats.emojiFetches[0].url === `${UPLOADS}/parrot.png` &&
      stats.emojiFetches[0].redirect === "manual" && stats.emojiFetches[0].authorized === true,
    JSON.stringify(stats.emojiFetches),
  );
  check("an SVG workspace emoji is never served", (await fetch(`${base}/api/linear/emoji/sneaky-svg`)).status === 404);
  check("a redirecting workspace emoji is refused", (await fetch(`${base}/api/linear/emoji/moved`)).status === 404);
  check(
    "an oversized workspace emoji is refused, declared or not",
    (await fetch(`${base}/api/linear/emoji/huge`)).status === 404 &&
      (await fetch(`${base}/api/linear/emoji/huge-chunked`)).status === 404,
  );
  const offHost = [
    (await fetch(`${base}/api/linear/emoji/elsewhere`)).status,
    (await fetch(`${base}/api/linear/emoji/plain-http`)).status,
  ];
  stats = await seamStats();
  check(
    "an emoji URL off https uploads.linear.app is never fetched",
    offHost.every((status) => status === 404) &&
      !stats.emojiFetches.some((row) => /evil\.example|^http:/.test(row.url)),
    JSON.stringify({ offHost, fetches: stats.emojiFetches.map((row) => row.url) }),
  );
  const noEmoji = await refusal(await fetch(`${base}/api/linear/emoji/nope`), 404, "emoji_not_found");
  check("an unknown workspace emoji is 404 emoji_not_found", noEmoji.ok, noEmoji.detail);
  const badName = await refusal(await fetch(`${base}/api/linear/emoji/a%20b`), 400, "invalid_emoji");
  check("a malformed emoji name is 400 invalid_emoji", badName.ok, badName.detail);

  // POST /api/linear/open (phase 0 increment 0.8): the desktop open is =1
  // opt-in on macOS on the live instance only, so this isolated server answers
  // 200 {ok:false, reason:"off"} even with the flag set, and the page's opener
  // takes the web app instead of reporting an error, also for the Inbox and
  // Plan's fallbackToBrowser:false.
  const openLinear = (body, contentType = "application/json") =>
    fetch(`${base}/api/linear/open`, {
      method: "POST",
      headers: { "content-type": contentType },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const issueUrl = "https://linear.app/acme/issue/ENG-127";
  check(
    "linear open: a non-JSON body is 415",
    (await openLinear(`url=${encodeURIComponent(issueUrl)}`, "application/x-www-form-urlencoded")).status === 415,
  );
  const offLinear = await refusal(await openLinear({ url: "https://evil.example/acme/issue/ENG-127" }), 400, "invalid_url",
    "Provide a linear.app URL.");
  check("linear open: a URL off linear.app is 400 invalid_url", offLinear.ok, offLinear.detail);
  // A valid link can reach execFile("open") should the gate regress: only
  // with the recording shim in place (its self-test above).
  if (!openShimReady) throw new Error("the open shim failed its self-test: the valid-link open requests were skipped");
  const offAnswer = await openLinear({ url: issueUrl });
  const offJson = await offAnswer.json();
  check(
    'linear open: an isolated instance answers 200 {ok:false, code:"open_disabled", reason:"off"} with =1 set, and never echoes the URL',
    offAnswer.status === 200 && offJson.ok === false && offJson.code === "open_disabled" && offJson.reason === "off" &&
      !JSON.stringify(offJson).includes("ENG-127"),
    JSON.stringify(offJson),
  );
  check('linear open: reason:"off" never ran `open`', readOpenShimLog() === "", JSON.stringify(readOpenShimLog()));
  // openInLinearApp (the plugin's legacy/linear-client.js) over a stand-in window.open
  // and fetch: the real answer above (inside a click, then with no user
  // activation), then a plain failure for contrast. `active` stands in for
  // navigator.userActivation.isActive (undefined: Node's navigator has none).
  const opened = [];
  const realFetch = globalThis.fetch;
  const hadWindow = Object.hasOwn(globalThis, "window");
  const realWindow = globalThis.window;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const runOpener = async (fetchImpl, { active } = {}) => {
    opened.length = 0;
    globalThis.fetch = fetchImpl;
    globalThis.window = { open: (url) => opened.push(url) };
    if (active !== undefined) {
      Object.defineProperty(globalThis, "navigator", {
        value: { userActivation: { isActive: active } },
        configurable: true,
        writable: true,
      });
    }
    try {
      await openInLinearApp(issueUrl, { fallbackToBrowser: false });
      return null;
    } catch (error) {
      return error;
    } finally {
      globalThis.fetch = realFetch;
      if (hadWindow) globalThis.window = realWindow;
      else delete globalThis.window;
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else delete globalThis.navigator;
    }
  };
  const viaServer = (input, init) => realFetch(String(input).startsWith("/") ? `${base}${input}` : input, init);
  const offError = await runOpener(viaServer, { active: true });
  check(
    'openInLinearApp: reason:"off" in a click opens the https URL even with fallbackToBrowser:false, and throws nothing',
    offError === null && opened.length === 1 && opened[0] === issueUrl,
    JSON.stringify({ error: offError?.message ?? null, opened }),
  );
  // WAKE's OS-push route (a hashchange, no user activation): the popup blocker
  // would drop the tab, so the caller gets the error and opens WAKE instead.
  const inactiveError = await runOpener(viaServer, { active: false });
  check(
    'openInLinearApp: reason:"off" with no user activation throws for fallbackToBrowser:false and opens nothing',
    inactiveError?.message === "Linear desktop open is off on this instance." && opened.length === 0,
    JSON.stringify({ error: inactiveError?.message ?? null, opened }),
  );
  const failError = await runOpener(async () =>
    new Response(JSON.stringify({ ok: false, error: "Couldn't open the Linear app." }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  check(
    "openInLinearApp: any other ok:false still throws with fallbackToBrowser:false and opens nothing",
    failError?.message === "Couldn't open the Linear app." && opened.length === 0,
    JSON.stringify({ error: failError?.message ?? null, opened }),
  );
  // Linear.app not installed (the platform adapter's app-missing, phase 3
  // increment 3.11): the web app is the path, as for "off", from Plan, Inbox
  // and WAKE alike; with no user activation the caller still falls back itself.
  const appMissing = async () =>
    new Response(JSON.stringify({ ok: false, reason: "app-missing", error: "The Linear app isn't installed." }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const missingError = await runOpener(appMissing, { active: true });
  check(
    'openInLinearApp: reason:"app-missing" in a click opens the https URL even with fallbackToBrowser:false, and throws nothing',
    missingError === null && opened.length === 1 && opened[0] === issueUrl,
    JSON.stringify({ error: missingError?.message ?? null, opened }),
  );
  const missingInactive = await runOpener(appMissing, { active: false });
  check(
    'openInLinearApp: reason:"app-missing" with no user activation throws for fallbackToBrowser:false and opens nothing',
    missingInactive?.message === "The Linear app isn't installed." && opened.length === 0,
    JSON.stringify({ error: missingInactive?.message ?? null, opened }),
  );

  // The _LOG seam (isolated instances only): records the deep link's argv and
  // runs nothing.
  const openLog = path.join(harness.stateDir, "linear-open.log");
  await harness.restart({ REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG: openLog });
  const recordedJson = await (await openLinear({ url: `${issueUrl}#comment-1` })).json();
  let recordedLines = "";
  try {
    recordedLines = fs.readFileSync(openLog, "utf8");
  } catch {
    /* not written */
  }
  check(
    "linear open: the log seam records the linear:// argv instead of running open",
    recordedJson.ok === true && recordedJson.recorded === true &&
      recordedLines === `${JSON.stringify(["linear://acme/issue/ENG-127#comment-1"])}\n`,
    JSON.stringify({ recordedJson, recordedLines }),
  );
  check("linear open: no request ran `open` (the shim log stays empty)", readOpenShimLog() === "",
    JSON.stringify(readOpenShimLog()));

  // The workspace slug (phase 1 increment 1.6) over the real reads, seams off,
  // against the GraphQL fixture server above; Connect sets the key.
  const graphqlEnv = {
    SCRIPTORIUM_LINEAR_API_URL: `http://127.0.0.1:${fixtureGraphql.address().port}/graphql`,
    REPORT_VIEWER_LINEAR_INBOX_TEST: "",
    REPORT_VIEWER_LINEAR_PLAN_TEST: "",
    REPORT_VIEWER_NOTIF_OS: "0",
  };
  const connect = async () => (await postJson(`${base}/api/linear/notifications/connect`, { key: "lin_fixture_key" })).ok;
  const issueUrl404 = async () => (await (await postJson(`${base}/api/linear/issue`, { input: "ENG-404" })).json()).issue?.url;
  await harness.restart(graphqlEnv);
  check("slug: Connect validates a key against the fixture", await connect());
  const noOrgInbox = await (await fetch(`${base}/api/linear/inbox?fresh=1`)).json();
  const noOrgWidget = await (await fetch(`${base}/api/linear/notifications?fresh=1`)).json();
  const noOrgTicket = (await (await postJson(`${base}/api/linear/issue`, { input: "eng-127" })).json()).issue;
  const noOrg404 = await issueUrl404();
  check(
    "slug: Linear naming no org leaves linear.app's root and no workspace in any link",
    noOrgInbox.configured && noOrgInbox.notifications.some((row) => row.id === "gql-assigned") &&
      noOrgInbox.inboxUrl === "https://linear.app/" && noOrgWidget.inboxUrl === "https://linear.app/" &&
      linearSlugsIn([noOrgInbox, noOrgWidget]) === "" && noOrg404 === "",
    JSON.stringify([noOrgInbox.inboxUrl, noOrgWidget.inboxUrl, noOrg404]),
  );
  check(
    "slug: with none known, a bare pasted ID that Linear knows takes the API's URL",
    noOrgTicket?.url === "https://linear.app/acme/issue/ENG-127",
    noOrgTicket?.url,
  );
  fixtureOrg = { urlKey: "acme" };
  const plan = await (await fetch(`${base}/api/linear/plan?fresh=1`)).json();
  const learned404 = await issueUrl404();
  const learnedInbox = await (await fetch(`${base}/api/linear/inbox?fresh=1`)).json();
  check(
    "slug: learned from the org's urlKey, it builds the inbox link and a bare pasted ID's URL",
    plan.configured && plan.viewer === "Ada" && learned404 === "https://linear.app/acme/issue/ENG-404" &&
      learnedInbox.inboxUrl === "https://linear.app/acme/inbox",
    JSON.stringify([plan.viewer, learned404, learnedInbox.inboxUrl]),
  );
  const urlKeyAsked = ["Connect", "ReportViewerNotifications", "ReportViewerInbox", "ReportViewerPlan"].filter((op) =>
    fixtureQueries.some((row) => row.op === op && /organization\s*\{\s*urlKey\s*\}/.test(row.query)));
  check(
    "slug: the Connect check and the notification, inbox and plan reads all ask for the org's urlKey",
    urlKeyAsked.length === 4,
    urlKeyAsked.join(","),
  );
  // LINEAR_WORKSPACE pins the slug over the one Linear names.
  await harness.restart({ ...graphqlEnv, LINEAR_WORKSPACE: "globex" });
  check("slug pin: Connect validates again", await connect());
  const pinnedInbox = await (await fetch(`${base}/api/linear/inbox?fresh=1`)).json();
  const pinned404 = await issueUrl404();
  check(
    "slug pin: LINEAR_WORKSPACE wins over the learned urlKey",
    pinnedInbox.inboxUrl === "https://linear.app/globex/inbox" && pinned404 === "https://linear.app/globex/issue/ENG-404",
    JSON.stringify([pinnedInbox.inboxUrl, pinned404]),
  );
} catch (error) {
  check("inbox HTTP seam", false, error.message);
} finally {
  await harness.shutdown();
  fixtureGraphql.closeAllConnections();
  await new Promise((resolve) => fixtureGraphql.close(resolve));
  fs.rmSync(openShimRoot, { recursive: true, force: true });
}

finish("probe-linear-inbox");
