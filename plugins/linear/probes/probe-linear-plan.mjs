#!/usr/bin/env node
// DOM-free regression probe for Linear Plan classification (shared/linear-plan-model.js).
// Next = owned bottlenecks only; Ready Now = startable tickets grouped by
// project; projects count; path + siblings; slept stays out of Next and Ready;
// a ticket can be stuck AND a bottleneck. Pure — no server, no Linear.
import {
  buildFocusPath,
  buildIssueIndex,
  buildPlanModel,
  buildProjectMap,
  classifyIssue,
  firstIssueInProject,
  resolveProjectScope,
  searchPlanItems,
  groupProjects,
  groupReadyNow,
  listProjectRoster,
  githubLinkLabel,
  githubPrLabel,
  mapLinearAssignedPayload,
  mapLinearIssueDetail,
  linearTicketIdFromInput,
  pickGithubUrl,
  selectNextBottlenecks,
  sleptLinearIds,
  buildLinearIssueActivity,
  describeLinearHistory,
  nestLinearComments,
  appendLinearIssueComment,
  applyLinearReactionChange,
  compactLinearReactions,
  isLinearReactionEmoji,
  linearTargetReactions,
  setLinearTargetReactions,
} from "../../../shared/linear-plan-model.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";

function issue(partial) {
  return {
    identifier: "",
    title: "",
    url: "",
    priority: "",
    state: "Todo",
    stateType: "unstarted",
    assignee: "Wren",
    mine: true,
    projectId: "term",
    projectName: "Terminals",
    blocks: [],
    blockedBy: [],
    ...partial,
  };
}

const raw = [
  issue({
    identifier: "OPS-465",
    title: "Terminal modes bleed",
    state: "In Progress",
    stateType: "started",
    blocks: ["ENG-186", "OPS-512"],
    blockedBy: ["OPS-440"],
  }),
  issue({
    identifier: "ENG-201",
    title: "Slack scroll anchor",
    projectId: "slack",
    projectName: "Slack messages",
    blocks: ["ENG-210", "ENG-211", "ENG-212"],
  }),
  issue({
    identifier: "ENG-186",
    title: "Wake floor misses a finish",
    projectId: "wake",
    projectName: "WAKE / hot lane",
    blockedBy: ["OPS-465"],
  }),
  issue({ identifier: "OPS-512", title: "Pty table exhaustion", blockedBy: ["OPS-465"] }),
  issue({ identifier: "OPS-498", title: "Letterbox followers" }),
  issue({
    identifier: "OPS-477",
    title: "History burst drop",
    blockedBy: ["OPS-441"],
  }),
  issue({
    identifier: "OPS-440",
    title: "Fresh-shell reset design",
    mine: false,
    assignee: "Quinn",
    state: "In Progress",
    stateType: "started",
    blocks: ["OPS-465"],
  }),
  issue({
    identifier: "OPS-441",
    title: "Closed blocker",
    mine: false,
    state: "Done",
    stateType: "completed",
  }),
  issue({
    identifier: "ENG-210",
    title: "Peer A",
    mine: false,
    projectId: "slack",
    projectName: "Slack messages",
    blockedBy: ["ENG-201"],
  }),
  issue({
    identifier: "ENG-211",
    title: "Peer B",
    mine: false,
    projectId: "slack",
    projectName: "Slack messages",
    blockedBy: ["ENG-201"],
  }),
  issue({
    identifier: "ENG-212",
    title: "Peer C",
    mine: false,
    projectId: "slack",
    projectName: "Slack messages",
    blockedBy: ["ENG-201"],
  }),
];

const byId = buildIssueIndex(raw);
const c465 = classifyIssue(byId.get("OPS-465"), byId);
check("OPS-465 is a bottleneck", c465.bottleneck && c465.kind === "bottleneck");
check("OPS-465 is also stuck (foreign blocker)", c465.stuck && c465.blockerCount === 1);
check("OPS-465 blocks 2 open issues", c465.blockedCount === 2, String(c465.blockedCount));

const c186 = classifyIssue(byId.get("ENG-186"), byId);
check("ENG-186 is stuck, not Next material", c186.stuck && !c186.bottleneck && c186.kind === "stuck");

const c498 = classifyIssue(byId.get("OPS-498"), byId);
check("OPS-498 is ready", c498.ready && c498.kind === "ready");

const c477 = classifyIssue(byId.get("OPS-477"), byId);
check("closed blocker does not make OPS-477 stuck", c477.ready && !c477.stuck);

const c440 = classifyIssue(byId.get("OPS-440"), byId);
check("foreign blocker is not classified as mine", c440.kind === "foreign" && !c440.bottleneck);

const next = selectNextBottlenecks(byId, { cap: 5 });
check("Next contains only bottlenecks", next.items.every((row) => row.identifier === "OPS-465" || row.identifier === "ENG-201"));
check("Next orders by how many wait", next.items[0].identifier === "ENG-201" && next.items[0].blockedCount === 3);
check("Next does not include ready OPS-498", !next.items.some((row) => row.identifier === "OPS-498"));
check("Next does not include stuck ENG-186", !next.items.some((row) => row.identifier === "ENG-186"));
check("Next overflow is 0 at cap 5", next.overflow === 0);

const capped = selectNextBottlenecks(byId, { cap: 1 });
check("soft-cap folds extra bottlenecks", capped.items.length === 1 && capped.overflow === 1);

const sleptNext = selectNextBottlenecks(byId, { sleptIds: new Set(["eng-201"]) });
check("slept WAKE item stays out of Next", sleptNext.items.length === 1 && sleptNext.items[0].identifier === "OPS-465");

const readyNow = groupReadyNow(byId);
check(
  "Ready Now is only startable owned tickets",
  readyNow.count === 2 && readyNow.groups.every((group) => group.items.every((row) => row.identifier === "OPS-477" || row.identifier === "OPS-498")),
  JSON.stringify(readyNow),
);
check("Ready Now groups under Terminals", readyNow.groups.length === 1 && readyNow.groups[0].id === "term" && readyNow.groups[0].items.map((row) => row.identifier).join(",") === "OPS-477,OPS-498");
check("Ready Now excludes bottlenecks and stuck", !readyNow.groups.some((group) => group.items.some((row) => row.identifier === "OPS-465" || row.identifier === "ENG-186" || row.identifier === "ENG-201")));
const sleptReady = groupReadyNow(byId, { sleptIds: new Set(["OPS-498"]) });
check("slept ready ticket stays out of Ready Now", sleptReady.count === 1 && sleptReady.groups[0].items[0].identifier === "OPS-477");
const modelReady = buildPlanModel(raw);
check("buildPlanModel carries Ready Now", modelReady.ready.count === 2 && modelReady.ready.groups[0].name === "Terminals");
const extraReady = groupReadyNow(
  buildIssueIndex(
    raw.concat([
      issue({
        identifier: "ENG-300",
        title: "Ready elsewhere",
        projectId: "slack",
        projectName: "Slack messages",
      }),
    ]),
  ),
);
check(
  "Ready Now follows project order across groups",
  extraReady.groups.map((group) => group.id).join(",") === "term,slack" && extraReady.count === 3,
  extraReady.groups.map((group) => group.id).join(","),
);

const projects = groupProjects(byId);
const terminals = projects.find((p) => p.id === "term");
check(
  "Terminals counts 1 bottleneck · 1 ready · 2 stuck (512+477; 477 is ready actually)",
  terminals && terminals.bottleneck === 1 && terminals.ready === 2 && terminals.stuck === 1,
  JSON.stringify(terminals),
);
// OPS-465 bottleneck, OPS-498 ready, OPS-512 stuck, OPS-477 ready (closed blocker)
check("OPS-477 counted ready in Terminals", terminals.identifiers.includes("OPS-477"));

const slack = projects.find((p) => p.id === "slack");
check("Slack project has 1 bottleneck, no dump of foreign peers", slack && slack.bottleneck === 1 && slack.identifiers.length === 1);

const path = buildFocusPath("OPS-465", byId);
check("path blocker is the foreign neighbor", path.blockedBy.length === 1 && path.blockedBy[0].identifier === "OPS-440" && !path.blockedBy[0].mine);
check("path focus is OPS-465", path.focus?.identifier === "OPS-465");
check(
  "path blocks the two waiting issues",
  path.blocks.map((n) => n.identifier).sort().join(",") === "ENG-186,OPS-512",
);

const roster = listProjectRoster("term", byId);
check(
  "roster lists every owned Terminals ticket",
  roster.shown.map((s) => s.identifier).sort().join(",") === "OPS-465,OPS-477,OPS-498,OPS-512",
  roster.shown.map((s) => s.identifier).join(","),
);
check("roster keeps the selected bottleneck in the list", roster.bottleneck.some((s) => s.identifier === "OPS-465"));
check("roster ready is OPS-498 and OPS-477", roster.ready.map((s) => s.identifier).sort().join(",") === "OPS-477,OPS-498");
check("roster stuck is OPS-512", roster.stuck.length === 1 && roster.stuck[0].identifier === "OPS-512");
check("roster counts match the project valve", roster.counts.bottleneck === 1 && roster.counts.ready === 2 && roster.counts.stuck === 1);
check("roster excludes foreign OPS-440", !roster.shown.some((s) => s.identifier === "OPS-440"));
check("ENG-186 is a different project, not in Terminals roster", !roster.shown.some((s) => s.identifier === "ENG-186"));
check("ready blurb explains unblocked + nobody waiting", roster.blurbs.ready.includes("unblocked") && roster.blurbs.ready.includes("nobody waiting"));

const readyOnly = listProjectRoster("wake", byId);
check("WAKE roster is the one stuck ENG-186", readyOnly.stuck.length === 1 && readyOnly.stuck[0].identifier === "ENG-186" && readyOnly.ready.length === 0);

const map = buildProjectMap("term", byId);
check("map keeps project counts", map.counts.bottleneck === 1 && map.counts.ready === 2 && map.counts.stuck === 1);
check("map has one dependency chain", map.chains.length === 1, String(map.chains.length));
const chainIds = map.chains[0].layers.flat().map((n) => n.identifier);
check("chain starts with the foreign blocker", map.chains[0].layers[0].map((n) => n.identifier).join(",") === "OPS-440");
check("chain focus layer is OPS-465", map.chains[0].layers[1].map((n) => n.identifier).join(",") === "OPS-465");
check(
  "chain waiting layer has OPS-512 and ENG-186",
  map.chains[0].layers[2].map((n) => n.identifier).sort().join(",") === "ENG-186,OPS-512",
  chainIds.join(","),
);
check("map loose ready are OPS-477 and OPS-498", map.loose.map((n) => n.identifier).sort().join(",") === "OPS-477,OPS-498");
check("map shown includes the foreign neighbor as a card", map.shown.some((n) => n.identifier === "OPS-440"));

const stubGraph = buildIssueIndex([
  issue({ identifier: "BOT-1", title: "Mine bottleneck", blocks: ["PEER-9"] }),
  {
    identifier: "PEER-9",
    title: "Waiting peer",
    mine: false,
    assignee: "Ada",
    state: "Todo",
    stateType: "unstarted",
    blocks: [],
    blockedBy: [],
    projectId: "other",
    projectName: "Other",
  },
]);
const stubMap = buildProjectMap("term", stubGraph);
check(
  "stub waiting issues still layer under the bottleneck",
  stubMap.chains[0]?.layers[0]?.[0]?.identifier === "BOT-1" &&
    stubMap.chains[0]?.layers[1]?.[0]?.identifier === "PEER-9",
  JSON.stringify(stubMap.chains[0]?.layers.map((layer) => layer.map((n) => n.identifier))),
);

check(
  "selecting a foreign neighbor keeps the current project",
  resolveProjectScope(byId.get("OPS-440"), "term", byId) === "term",
);
check(
  "selecting a waiting issue from another project stays on this map",
  resolveProjectScope(byId.get("ENG-186"), "term", byId) === "term",
);
check(
  "selecting an off-map owned issue retargets to its project",
  resolveProjectScope(byId.get("ENG-201"), "term", byId) === "slack",
);
check(
  "selecting a foreign off-map blocker jumps to the map that shows it",
  resolveProjectScope(byId.get("OPS-440"), "slack", byId) === "term",
);
check(
  "a foreign blocker with no current project still finds its host map",
  resolveProjectScope(byId.get("OPS-440"), null, byId) === "term",
);

const missing = classifyIssue(
  issue({ identifier: "X-1", blocks: ["GHOST-9"] }),
  buildIssueIndex([issue({ identifier: "X-1", blocks: ["GHOST-9"] })]),
);
check("missing related issue is treated as open (fail-open bottleneck)", missing.bottleneck && missing.blockedCount === 1);

const mapped = mapLinearAssignedPayload({
  data: {
    viewer: {
      name: "Wren",
      assignedIssues: {
        nodes: [
          {
            identifier: "OPS-1",
            title: "Mine",
            url: "https://linear.app/acme/issue/OPS-1",
            priorityLabel: "High",
            state: { name: "In Progress", type: "started" },
            assignee: { name: "Wren" },
            project: { id: "p1", name: "Infra" },
            attachments: {
              nodes: [
                { url: "https://app.notion.com/p/notes", sourceType: "unknown" },
                {
                  url: "https://github.com/Acme/APP/pull/6703",
                  title: "retry cap",
                  sourceType: "github",
                },
              ],
            },
            relations: {
              nodes: [
                {
                  type: "blocks",
                  relatedIssue: {
                    identifier: "OPS-2",
                    title: "Waiting",
                    state: { name: "Todo", type: "unstarted" },
                    assignee: { name: "Ada" },
                  },
                },
                { type: "related", relatedIssue: { identifier: "OPS-9", title: "Ignore" } },
              ],
            },
            inverseRelations: {
              nodes: [
                {
                  type: "blocks",
                  issue: {
                    identifier: "OPS-0",
                    title: "Blocker",
                    state: { name: "In Progress", type: "started" },
                    assignee: { name: "Quinn" },
                  },
                },
              ],
            },
          },
        ],
      },
    },
  },
});
check("mapper keeps viewer name", mapped.viewer === "Wren");
const mine = mapped.issues.find((n) => n.identifier === "OPS-1" && n.mine);
check("mapper: relations type=blocks → I block relatedIssue", mine && mine.blocks.includes("OPS-2"));
check("mapper: inverseRelations type=blocks → issue blocks me", mine && mine.blockedBy.includes("OPS-0"));
check("mapper ignores related (non-blocks) edges", mine && !mine.blocks.includes("OPS-9"));
check("mapper emits foreign stubs", mapped.issues.some((n) => n.identifier === "OPS-0" && !n.mine));
check(
  "mapper picks the GitHub PR over a Notion attachment",
  mine && mine.githubUrl === "https://github.com/Acme/APP/pull/6703",
  mine?.githubUrl,
);
check("githubLinkLabel is repo#number", githubLinkLabel(mine.githubUrl) === "APP#6703");
check("githubPrLabel is #number only", githubPrLabel(mine.githubUrl) === "#6703");
check(
  "pickGithubUrl prefers a PR over an issue",
  pickGithubUrl([
    { url: "https://github.com/acme/app/issues/9", sourceType: "github" },
    { url: "https://github.com/acme/app/pull/12", sourceType: "github" },
  ]) === "https://github.com/acme/app/pull/12",
);
check("pickGithubUrl ignores non-GitHub links", pickGithubUrl([{ url: "https://app.notion.com/p/x" }]) === "");

const detail = mapLinearIssueDetail({
  data: {
    issue: {
      identifier: "OPS-711",
      title: "Tracing coverage",
      description: "Independent trace export\n\n- one\n- two",
      url: "https://linear.app/acme/issue/OPS-711",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      dueDate: "2026-09-20",
      estimate: 3,
      priorityLabel: "High",
      state: { name: "In Progress", type: "started" },
      assignee: { name: "Saul" },
      creator: { name: "Wren" },
      team: { name: "Infra" },
      project: { id: "platform", name: "Platform infrastructure" },
      cycle: { name: "Cycle 12" },
      labels: { nodes: [{ name: "observability", color: "#f5a97f" }] },
      parent: { identifier: "OPS-700", title: "Parent", url: "https://linear.app/acme/issue/OPS-700" },
      children: { nodes: [{ identifier: "OPS-718", title: "Child", state: { name: "Todo", type: "unstarted" } }] },
      attachments: { nodes: [{ url: "https://github.com/Acme/APP/pull/9", title: "pr", sourceType: "github" }] },
      relations: { nodes: [{ type: "blocks", relatedIssue: { identifier: "OPS-800", title: "Waiting" } }] },
      inverseRelations: { nodes: [{ type: "blocks", issue: { identifier: "OPS-710", title: "Blocker" } }] },
      comments: { nodes: [
        { id: "cmt-later", body: "Later note", createdAt: "2026-09-02T12:00:00.000Z", user: { name: "Bea" } },
        { id: "cmt-first", body: "Need the trace first", createdAt: "2026-09-01T12:00:00.000Z", user: { name: "Ada" } },
        { id: "cmt-reply", parent: { id: "cmt-first" }, body: "On it", createdAt: "2026-09-01T13:00:00.000Z", user: { name: "Bea" } },
      ] },
      history: { nodes: [
        {
          createdAt: "2026-09-01T10:00:00.000Z",
          actor: { name: "Ada" },
          fromState: { name: "Todo" },
          toState: { name: "In Progress" },
        },
      ] },
    },
  },
});
check("issue detail keeps the document fields", detail?.identifier === "OPS-711" && detail.description.includes("trace export") && detail.cycle === "Cycle 12");
check("issue detail maps blocks / blockedBy / parent / child", detail.blocks[0]?.identifier === "OPS-800" && detail.blockedBy[0]?.identifier === "OPS-710" && detail.parent?.identifier === "OPS-700" && detail.children[0]?.identifier === "OPS-718");
check("issue detail picks GitHub and keeps a comment", detail.githubUrl.includes("/pull/9") && detail.comments[0]?.author === "Ada");
check(
  "issue comments are chronological even when Linear returns newest first",
  detail.comments[0]?.body === "Need the trace first" &&
    detail.comments[1]?.body === "On it" &&
    detail.comments[2]?.body === "Later note",
);
check(
  "issue activity nests replies under the parent comment",
  detail.activity.map((row) => row.kind).join(",") === "created,event,comment,comment" &&
    /created the issue/.test(detail.activity[0]?.text || "") &&
    /In Progress/.test(detail.activity[1]?.text || "") &&
    detail.activity[2]?.body === "Need the trace first" &&
    detail.activity[2]?.replies?.[0]?.body === "On it" &&
    detail.activity[3]?.body === "Later note",
);
check(
  "status history reads like Linear",
  describeLinearHistory({
    fromState: { name: "Todo" },
    toState: { name: "In Progress" },
  }) === "changed the status from Todo to In Progress",
);
check(
  "activity builder sorts mixed comments without a prebuilt feed",
  buildLinearIssueActivity({
    creator: "Wren",
    createdAt: "2026-01-02T00:00:00.000Z",
    comments: [
      { body: "Later note", createdAt: "2026-09-02T12:00:00.000Z", author: "Bea" },
      { body: "Need the trace first", createdAt: "2026-09-01T12:00:00.000Z", author: "Ada" },
    ],
  }).map((row) => row.body || row.text).join("|") ===
    "created the issue|Need the trace first|Later note",
);
check(
  "nested replies stay off the root timeline",
  nestLinearComments([
    { id: "c1", body: "root", createdAt: "2026-09-01T12:00:00.000Z", author: "Ada" },
    { id: "c2", parentId: "c1", body: "reply", createdAt: "2026-09-01T13:00:00.000Z", author: "Bea" },
  ]).map((row) => `${row.body}:${row.replies.map((reply) => reply.body).join(",")}`).join("|") === "root:reply",
);
check(
  "Linear threads stay one level deep",
  (() => {
    const [root] = nestLinearComments([
      { id: "c1", body: "root", createdAt: "2026-09-01T12:00:00.000Z", author: "Ada" },
      { id: "c2", parentId: "c1", body: "reply", createdAt: "2026-09-01T13:00:00.000Z", author: "Bea" },
      { id: "c3", parentId: "c2", body: "reply to reply", createdAt: "2026-09-01T14:00:00.000Z", author: "Ada" },
    ]);
    return (
      root?.body === "root" &&
      root.replies.map((reply) => reply.body).join(",") === "reply,reply to reply" &&
      root.replies.every((reply) => reply.replies.length === 0)
    );
  })(),
);
check(
  "appendLinearIssueComment rebuilds activity",
  appendLinearIssueComment(
    { creator: "Wren", createdAt: "2026-01-02T00:00:00.000Z", comments: [] },
    { id: "c-new", body: "Posted", createdAt: "2026-09-03T00:00:00.000Z", author: "You" },
  ).activity.at(-1)?.body === "Posted",
);
// Reactions: grouped per emoji (first use first), viewer's own = mine with
// "You" leading, glyph/image injected by the server, images only from this
// server's own proxy path, idempotent over already-grouped input.
const REACTION_VIEWER = "viewer-1";
const emojiFor = (name) =>
  name === "eyes"
    ? { glyph: "👀" }
    : name === "party-parrot"
      ? { imageUrl: "/api/linear/emoji/party-parrot" }
      : name === "evil"
        ? { imageUrl: "https://evil.example/x.png" }
        : {};
const rawReactions = [
  { id: "r3", emoji: "party-parrot", createdAt: "2026-09-01T12:03:00.000Z", user: { id: "u2", name: "Bea" } },
  { id: "r1", emoji: "eyes", createdAt: "2026-09-01T12:01:00.000Z", user: { id: "u1", name: "Ada" } },
  { id: "r2", emoji: "eyes", createdAt: "2026-09-01T12:02:00.000Z", user: { id: REACTION_VIEWER, name: "Wren" } },
  { id: "r4", emoji: "evil", createdAt: "2026-09-01T12:04:00.000Z", externalUser: { name: "Guest" } },
  { id: "r5", emoji: "<img src=x>", createdAt: "2026-09-01T12:05:00.000Z", user: { id: "u1", name: "Ada" } },
];
const groups = compactLinearReactions(rawReactions, { viewerId: REACTION_VIEWER, emojiFor });
check(
  "reactions group per emoji in first-use order and drop a bad shortcode",
  groups.map((group) => `${group.emoji}:${group.count}`).join(",") === "eyes:2,party-parrot:1,evil:1",
);
check(
  "the viewer's reaction is mine and 'You' leads the names",
  groups[0].mine === true && groups[0].users.join("|") === "You|Ada" && groups[1].mine === false,
);
check(
  "glyphs and workspace-emoji images come from emojiFor; a foreign image URL is dropped",
  groups[0].glyph === "👀" &&
    groups[1].imageUrl === "/api/linear/emoji/party-parrot" &&
    groups[2].imageUrl === "" &&
    groups[2].users[0] === "Guest",
);
check(
  "grouped reactions map to themselves",
  JSON.stringify(compactLinearReactions(groups)) === JSON.stringify(groups),
);
check(
  "no viewer id means nothing is mine",
  compactLinearReactions(rawReactions, { emojiFor }).every((group) => !group.mine),
);
{
  // 25 teammates reacted first, then you: "You" still leads the capped names,
  // as it does after applyLinearReactionChange's optimistic add.
  const crowd = Array.from({ length: 25 }, (_, index) => ({
    id: `crowd-${index}`,
    emoji: "+1",
    createdAt: `2026-09-01T12:${String(index).padStart(2, "0")}:00.000Z`,
    user: { id: `u-${index}`, name: `User${index}` },
  }));
  const settled = compactLinearReactions(
    [...crowd, { id: "late", emoji: "+1", createdAt: "2026-09-01T13:00:00.000Z", user: { id: REACTION_VIEWER, name: "Wren" } }],
    { viewerId: REACTION_VIEWER },
  )[0];
  const optimistic = applyLinearReactionChange(
    { identifier: "X-1", reactions: compactLinearReactions(crowd, { viewerId: REACTION_VIEWER }), comments: [] },
    { emoji: "+1", action: "add" },
  ).reactions[0];
  check(
    "past the 20-name cap your late reaction still leads, and matches the optimistic chip",
    settled.count === 26 && settled.mine === true && settled.users.length === 20 &&
      settled.users[0] === "You" && settled.users.join("|") === optimistic.users.join("|"),
    `${settled.users.slice(0, 3).join("|")} vs ${optimistic.users.slice(0, 3).join("|")}`,
  );
}
check(
  "shortcode validation accepts Linear names and rejects markup",
  ["+1", "-1", "white_check_mark", "verbal-checkbox", "+1::skin-tone-2"].every(isLinearReactionEmoji) &&
    !["", "<b>", "a b", "x".repeat(101), null].some(isLinearReactionEmoji),
);

const reactedDetail = mapLinearIssueDetail({
  data: {
    viewer: { id: REACTION_VIEWER },
    issue: {
      identifier: "OPS-900",
      title: "Reactions",
      createdAt: "2026-09-01T00:00:00.000Z",
      reactions: [{ id: "ri", emoji: "eyes", createdAt: "2026-09-01T11:00:00.000Z", user: { id: "u1", name: "Ada" } }],
      comments: {
        nodes: [
          { id: "c1", body: "root", createdAt: "2026-09-01T12:00:00.000Z", user: { name: "Ada" }, reactions: rawReactions },
          {
            id: "c2",
            parent: { id: "c1" },
            body: "reply",
            createdAt: "2026-09-01T13:00:00.000Z",
            user: { name: "Bea" },
            reactions: [{ id: "rr", emoji: "eyes", createdAt: "2026-09-01T13:01:00.000Z", user: { id: REACTION_VIEWER, name: "Wren" } }],
          },
        ],
      },
    },
  },
}, { emojiFor });
const reactedRoot = reactedDetail.activity.find((row) => row.id === "c1");
check(
  "issue detail maps issue reactions and nests comment + reply reactions",
  reactedDetail.reactions[0]?.emoji === "eyes" &&
    reactedDetail.reactions[0]?.mine === false &&
    reactedRoot?.reactions?.[0]?.mine === true &&
    reactedRoot?.replies?.[0]?.reactions?.[0]?.mine === true,
);
check(
  "a detail without reaction data still maps (old shape)",
  Array.isArray(detail.reactions) && detail.reactions.length === 0 &&
    detail.comments.every((row) => Array.isArray(row.reactions)),
);

const addNew = applyLinearReactionChange(reactedDetail, { commentId: "c1", emoji: "tada", action: "add", glyph: "🎉" });
check(
  "optimistic add appends a mine chip without mutating the input",
  linearTargetReactions(addNew, "c1").at(-1)?.emoji === "tada" &&
    linearTargetReactions(addNew, "c1").at(-1)?.mine === true &&
    linearTargetReactions(addNew, "c1").at(-1)?.glyph === "🎉" &&
    linearTargetReactions(reactedDetail, "c1").every((group) => group.emoji !== "tada") &&
    addNew.activity.find((row) => row.id === "c1")?.reactions?.some((group) => group.emoji === "tada"),
);
const addExisting = applyLinearReactionChange(reactedDetail, { commentId: "c1", emoji: "party-parrot", action: "add" });
const parrot = linearTargetReactions(addExisting, "c1").find((group) => group.emoji === "party-parrot");
check(
  "optimistic add on someone else's chip counts you in first",
  parrot?.count === 2 && parrot.mine === true && parrot.users.join("|") === "You|Bea",
);
check(
  "adding a reaction you already have is a no-op",
  applyLinearReactionChange(reactedDetail, { commentId: "c1", emoji: "eyes", action: "add" }) === reactedDetail,
);
const removeMine = applyLinearReactionChange(reactedDetail, { commentId: "c2", emoji: "eyes", action: "remove" });
check(
  "optimistic remove drops your last reaction's chip, also inside a reply",
  linearTargetReactions(removeMine, "c2").length === 0 &&
    removeMine.activity.find((row) => row.id === "c1")?.replies?.[0]?.reactions?.length === 0,
);
const removeShared = applyLinearReactionChange(reactedDetail, { commentId: "c1", emoji: "eyes", action: "remove" });
check(
  "optimistic remove keeps a chip others still hold",
  linearTargetReactions(removeShared, "c1")[0]?.count === 1 &&
    linearTargetReactions(removeShared, "c1")[0]?.mine === false &&
    linearTargetReactions(removeShared, "c1")[0]?.users.join("|") === "Ada",
);
check(
  "removing a reaction that isn't yours is a no-op",
  applyLinearReactionChange(reactedDetail, { commentId: "c1", emoji: "party-parrot", action: "remove" }) === reactedDetail,
);
check(
  "issue-level add lands on issue.reactions",
  linearTargetReactions(applyLinearReactionChange(reactedDetail, { emoji: "+1", action: "add", glyph: "👍" }))
    .map((group) => `${group.emoji}:${group.mine}`).join(",") === "eyes:false,+1:true",
);
check(
  "setting reactions on an unknown comment leaves the issue alone",
  setLinearTargetReactions(reactedDetail, "missing", []) === reactedDetail,
);
check(
  "a posted comment keeps the other comments' reactions",
  appendLinearIssueComment(reactedDetail, {
    id: "c-new",
    body: "new",
    createdAt: "2026-09-03T00:00:00.000Z",
    author: "You",
  }).activity.find((row) => row.id === "c1")?.reactions?.length === 3,
);

check(
  "linearTicketIdFromInput reads a Linear URL",
  linearTicketIdFromInput("https://linear.app/acme/issue/OPS-711/title") === "OPS-711",
);
check("linearTicketIdFromInput reads a bare identifier", linearTicketIdFromInput("eng-127") === "ENG-127");
check("linearTicketIdFromInput ignores a non-Linear URL", linearTicketIdFromInput("https://github.com/acme/app/issues/9") === "");

const model = buildPlanModel(mapped.issues, {
  facts: {
    workspacesByTicket: { "OPS-1": [{ id: "ws_1", name: "respawn" }] },
    runningWorkspaceIds: ["ws_1"],
    wakeByTicket: { "OPS-1": { id: "linear:OPS-1", state: "tray" } },
  },
});
check("model attaches workspace + running agent + wake", model.issues["OPS-1"]?.agentRunning === true && model.issues["OPS-1"]?.wake?.state === "tray");
check("model Next leads with the owned bottleneck", model.next.items[0]?.identifier === "OPS-1");

check(
  "sleptLinearIds reads sourceRef.key",
  sleptLinearIds([
    { sourceRef: { source: "linear", key: "OPS-1" }, state: "asleep" },
    { sourceRef: { source: "linear", key: "OPS-2" }, state: "today" },
  ]).has("OPS-1") &&
    !sleptLinearIds([{ sourceRef: { source: "linear", key: "OPS-2" }, state: "today" }]).has("OPS-2"),
);

const full = buildPlanModel(raw);
check(
  "first bottleneck in Terminals is OPS-465",
  firstIssueInProject("term", full.issues) === "OPS-465",
);

const searchAll = searchPlanItems("", { issues: full.issues, projects: full.projects });
check(
  "empty / lists tickets and projects",
  searchAll.some((hit) => hit.id === "OPS-465") && searchAll.some((hit) => hit.type === "project" && hit.id === "slack"),
);
check("letterbox finds OPS-498", searchPlanItems("letterbox", { issues: full.issues, projects: full.projects })[0]?.id === "OPS-498");
check(
  "identifier ranks ahead of title noise",
  searchPlanItems("OPS-465", { issues: full.issues, projects: full.projects })[0]?.id === "OPS-465",
);
const slackHits = searchPlanItems("slack", { issues: full.issues, projects: full.projects });
check(
  "slack query hits the project and ENG-201",
  slackHits.some((hit) => hit.type === "project" && hit.id === "slack") && slackHits.some((hit) => hit.id === "ENG-201"),
);
check("assignee finds the foreign blocker", searchPlanItems("quinn", { issues: full.issues, projects: full.projects })[0]?.id === "OPS-440");
const wakeHits = searchPlanItems("wake finish", { issues: full.issues, projects: full.projects });
check(
  "AND tokens require every word",
  wakeHits.some((hit) => hit.id === "ENG-186") && !wakeHits.some((hit) => hit.id === "OPS-498"),
);

finish("probe-linear-plan");
