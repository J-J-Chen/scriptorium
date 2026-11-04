// Read-only probe for pr-review-github.js against the FAKE gh only
// (scripts/fixtures/fake-gh-pr-reviews.mjs): PATH holds node alone (no gh),
// every invocation is logged, and the probe ends by asserting the log holds
// nothing but `gh api --method GET` reads. Covers identity caching, the
// direct-request search, PR detail (closed/merged/reviewer ids), reviews,
// compare, the timeline requester, error classification without leaking
// secrets, the one retry of a transient read (and only of one), the kill timer
// across a loop stall, the fake's write refusals, and that the fake's JS --jq mirrors agree
// with the real jq over the module's actual filters.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { installScenario, readScenario, writeAttempt, writeScenario } from "../../../scripts/fixtures/fake-gh-pr-reviews.mjs";
import { assertReadOnly, createPrReviewGithub } from "../server/pr-review-github.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, "../../../scripts/fixtures/fake-gh-pr-reviews.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-pr-review-github-"));
const bin = path.join(root, "bin");
const fixtureDir = path.join(root, "fixture");
const logPath = path.join(root, "gh.log");
fs.mkdirSync(bin);
fs.symlinkSync(process.execPath, path.join(bin, "node"));
// PATH is that dir alone: `env node` still resolves, the real gh does not (it
// sits in /usr/bin on Linux). Everything else here is spawned by absolute path.
process.env.PATH = bin;
process.env.REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR = fixtureDir;
process.env.REPORT_VIEWER_PR_REVIEWS_GH_LOG = logPath;
delete process.env.REPORT_VIEWER_PR_REVIEWS_FAKE_JQ;

const ME = { id: "1000001", login: "wren-acme" };
const sha = (seed) => `${seed}${"0123456789abcdef".repeat(3)}`.slice(0, 40);
const logLines = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const callCount = () => logLines().length;
async function rejects(promise, test) {
  try { await promise; return false; } catch (error) { return test(error); }
}
function mutate(fn) { const scenario = readScenario(fixtureDir); fn(scenario); writeScenario(fixtureDir, scenario); }
function fault(match, fields) { mutate((scenario) => { scenario.faults = [{ match, ...fields }]; }); }
const clearFaults = () => mutate((scenario) => { scenario.faults = []; });

try {
  check("the real gh is not reachable on PATH", spawnSync("/usr/bin/which", ["gh"]).status !== 0);
  installScenario("queue", fixtureDir);
  let clock = Date.parse("2026-10-01T19:00:00Z");
  const warned = []; // the module's retry log lines
  const github = createPrReviewGithub({ ghPath: FAKE_GH, now: () => clock, timeoutMs: 5_000, retryDelayMs: 0, log: { warn: (line) => warned.push(line) } });

  // --- identity -------------------------------------------------------------------
  {
    const before = callCount();
    const [a, b] = await Promise.all([github.identity(), github.identity()]);
    check("identity reads gh api user once for concurrent callers", callCount() - before === 1 && a.id === ME.id && a.login === ME.login && a.host === "github.com" && b.id === ME.id);
    await github.identity();
    check("identity is cached (no new gh call)", callCount() - before === 1);
    clock += 9 * 60_000;
    await github.identity();
    check("… for 10 minutes", callCount() - before === 1);
    clock += 61_000;
    await github.identity();
    check("… then re-read", callCount() - before === 2);
    await github.identity({ force: true });
    check("force re-reads", callCount() - before === 3);
    const copy = await github.identity();
    copy.login = "mutated";
    check("identity returns copies", (await github.identity()).login === ME.login);
    fault("/reviews$", { exit: 1, stderr: "HTTP 401: Bad credentials TOKEN=TOP_SECRET" });
    const authError = await rejects(github.listReviews({ repository: "acme/app", number: 12794 }), (error) => error.code === "github_auth_required" && error.status === 401 && !error.message.includes("TOP_SECRET"));
    clearFaults();
    const afterAuth = callCount();
    await github.identity();
    check("an auth error on any read drops the identity cache", authError && callCount() - afterAuth === 1);
  }

  // --- listRequested --------------------------------------------------------------
  {
    const before = callCount();
    const result = await github.listRequested({ identity: ME, includeTeams: true });
    const call = logLines().at(-1).argv;
    check("listRequested with a known identity makes one search call", callCount() - before === 1);
    check("search: direct requests only, open, non-archived, advanced_search", call.includes("q=is:pr is:open archived:false user-review-requested:wren-acme") &&
      call.includes("advanced_search=true") && !call.some((arg) => /(?:^|\s)review-requested:/.test(arg.replace("user-review-requested", ""))));
    const keys = result.items.map((item) => item.key).sort();
    check("search returns the requested open PRs (drafts and forks included), keys lowercase", JSON.stringify(keys) === JSON.stringify(
      ["acme/app#12760", "acme/app#12794", "acme/app#12795", "acme/app#12796", "acme/app#12797", "acme/app#12798", "acme/app#12799"]));
    check("complete search", result.incomplete === false && result.totalCount === 7 && result.checkedAt === new Date(clock).toISOString());
    const item = result.items.find((pull) => pull.number === 12794);
    check("search rows carry no reviewer evidence (keys absent, not [])", !("requestedReviewerIds" in item) && !("requestedReviewers" in item) && !("detailAt" in item));
    check("search rows: no invented revision; closedAt/mergedAt null; url canonical", item.headSha === null && item.closedAt === null && item.mergedAt === null &&
      item.url === "https://github.com/acme/app/pull/12794" && item.author.login === "kit-acme");
    check("draft flag survives", result.items.find((pull) => pull.number === 12798).isDraft === true);

    const fresh = await github.listRequested();
    check("listRequested without an identity resolves it (cached)", fresh.identity.id === ME.id);

    mutate((scenario) => {
      const template = scenario.pulls[0];
      for (let n = 1; n <= 101; n += 1) scenario.pulls.push({ ...template, id: 3_000_000_000 + n, number: 20_000 + n, updated_at: new Date(Date.parse("2026-09-01T00:00:00Z") + n * 1000).toISOString() });
    });
    const paged = await github.listRequested({ identity: ME });
    const pages = logLines().slice(-2).map((line) => line.argv.find((arg) => arg.startsWith("page=")));
    check("search paginates (108 results → 2 pages)", paged.items.length === 108 && paged.incomplete === false && pages.join() === "page=1,page=2");
    fault("^search/issues$", { exit: 1, stderr: "HTTP 502 TOP_SECRET", times: 0 });
    mutate((scenario) => { scenario.faults = [{ match: "^search/issues$", exit: 0, stdout: "", times: 0 }]; });
    // Page 2 fails: keep page 1, mark incomplete. ("network failure" is class
    // `other`, never retried; the other pages run a real child.)
    let pageCalls = 0;
    const flaky = createPrReviewGithub({
      ghPath: FAKE_GH, now: () => clock, retryDelayMs: 0,
      execFileImpl(file, args, options, callback) {
        pageCalls += 1;
        if (pageCalls === 2) { callback(Object.assign(new Error("boom TOP_SECRET"), { code: 1 }), "", "network failure token:TOP_SECRET"); return; }
        execFileSync; // the real child for every other page
        import("node:child_process").then(({ execFile }) => execFile(file, args, options, callback));
      },
    });
    clearFaults();
    const partial = await flaky.listRequested({ identity: ME });
    check("a later page failure returns page 1 with incomplete + errorCode, no secrets", partial.items.length === 100 && partial.incomplete && partial.errorCode === "github_unavailable" && !JSON.stringify(partial).includes("TOP_SECRET"));
    mutate((scenario) => { scenario.pulls = scenario.pulls.filter((pull) => pull.number < 20_000); scenario.searchIncomplete = true; });
    check("incomplete_results marks the search incomplete", (await github.listRequested({ identity: ME })).incomplete === true);
    mutate((scenario) => { scenario.searchIncomplete = false; });
    fault("^search/issues$", { exit: 1, stderr: "HTTP 403: API rate limit exceeded for user ID 1000001." });
    check("a first-page failure throws with its code (rate limit)", await rejects(github.listRequested({ identity: ME }), (error) => error.code === "github_rate_limited"));
    clearFaults();
    check("an injected identity is validated before any call", await rejects(github.listRequested({ identity: { ...ME, login: "wren is:closed" } }), (error) => error.code === "github_invalid_response"));
  }

  // --- getPullRequest -------------------------------------------------------------
  {
    const open = await github.getPullRequest({ repository: "Acme/APP", number: 12794 });
    check("detail: reviewer ids + logins + detailAt (now)", JSON.stringify(open.requestedReviewerIds) === JSON.stringify([ME.id]) &&
      JSON.stringify(open.requestedReviewers) === JSON.stringify([ME.login]) && open.detailAt === new Date(clock).toISOString() && JSON.stringify(open.requestedTeams) === "[]");
    // Stamped when the read began: it can still list you after a review that
    // landed while it was in flight.
    const began = clock;
    const pending = github.getPullRequest({ repository: "acme/app", number: 12794 });
    clock += 1_500;
    const late = await pending;
    check("detail: detailAt is when the read began, not when it answered", late.detailAt === new Date(began).toISOString(), late.detailAt);
    check("detail: exact revisions, refs, sizes; no body", open.headSha === sha("a2") && open.baseSha === sha("ba5e") && open.headRef === "kit/ops-740-rotate" &&
      open.baseRef === "main" && open.headRepository === "acme/app" && open.additions === 40 && open.body === undefined && !JSON.stringify(open).includes("never leave gh"));
    const merged = await github.getPullRequest({ repository: "acme/app", number: 12780 });
    check("detail: merged state with closedAt + mergedAt; not requested", merged.state === "merged" && merged.closedAt === "2026-10-01T15:10:00Z" &&
      merged.mergedAt === "2026-10-01T15:10:00Z" && merged.requestedReviewerIds.length === 0);
    const fork = await github.getPullRequest({ repository: "acme/app", number: 12760 });
    check("detail: a fork's head repository", fork.headRepository === "outside-dev/app");
    mutate((scenario) => { const pull = scenario.pulls.find((item) => item.number === 12770); pull.state = "closed"; pull.closed_at = "2026-10-01T18:00:00Z"; });
    const closed = await github.getPullRequest({ repository: "acme/app", number: 12770 });
    check("detail: closed (unmerged) keeps closedAt, mergedAt null", closed.state === "closed" && closed.closedAt === "2026-10-01T18:00:00Z" && closed.mergedAt === null);
    check("detail: 404 → github_not_found", await rejects(github.getPullRequest({ repository: "acme/app", number: 1 }), (error) => error.code === "github_not_found" && error.status === 404));
    const before = callCount();
    const invalid = await Promise.all([
      rejects(github.getPullRequest({ repository: "example/repo; touch /tmp/unsafe", number: 1 }), (error) => error.code === "invalid_repository"),
      rejects(github.getPullRequest({ repository: "example/../other", number: 1 }), (error) => error.code === "invalid_repository"),
      rejects(github.getPullRequest({ repository: "example/repo", number: "1;evil" }), (error) => error.code === "invalid_pull_number"),
      rejects(github.listReviews({ repository: "example/repo", number: 0 }), (error) => error.code === "invalid_pull_number"),
      rejects(github.compareCommits({ repository: "acme/app", base: "main", head: sha("a2") }), (error) => error.code === "invalid_commit"),
      rejects(github.reviewRequester({ repository: "acme/app", number: 12794, meId: "1 or 1" }), (error) => error.code === "invalid_identity"),
    ]);
    check("invalid references never reach gh", invalid.every(Boolean) && callCount() === before);
  }

  // --- listReviews ------------------------------------------------------------------
  {
    const { items, incomplete } = await github.listReviews({ repository: "acme/app", number: 12794 });
    check("reviews normalize (id number, user id string, bodyLength, commitId, submittedAt)", !incomplete && items.length === 2 &&
      typeof items[0].id === "number" && items[0].user.id === ME.id && items[0].user.login === ME.login && items[0].state === "COMMENTED" &&
      items[0].bodyLength === "Findings:\n- one".length && items[0].commitId === sha("a1") && items[0].submittedAt === "2026-10-01T16:05:00Z" && items[1].bodyLength === 0);
    check("review bodies never leave the module", !JSON.stringify(items).includes("Findings"));
    const bot = await github.listReviews({ repository: "acme/app", number: 12799 });
    check("bot reviewers are kept by id (no login regex); PENDING has no submittedAt", bot.items[0].user.id === "41000001" && bot.items[0].user.login === "review-bot[bot]" &&
      bot.items[1].state === "PENDING" && bot.items[1].submittedAt === null);
    const key = "acme/app#12795";
    const many = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: 4_000_000 + i, user: { id: 1001, login: "dex-acme", type: "User" }, state: "COMMENTED", commit_id: sha("b1"), submitted_at: "2026-10-01T10:00:00Z", body: "x", ...extra }));
    mutate((scenario) => { scenario.reviews[key] = many(150); });
    const before = callCount();
    const two = await github.listReviews({ repository: "acme/app", number: 12795 });
    check("reviews page while full (150 → 2 pages)", two.items.length === 150 && !two.incomplete && callCount() - before === 2);
    mutate((scenario) => { scenario.reviews[key] = many(301); });
    const capped = await github.listReviews({ repository: "acme/app", number: 12795 });
    check("reviews stop at 3 pages and say incomplete", capped.items.length === 300 && capped.incomplete);
    mutate((scenario) => { scenario.reviews[key] = [...many(1), { id: "x", user: { id: 1 }, state: "APPROVED" }, { id: 5, user: { id: null, login: "ghost" }, state: "APPROVED" }, { id: 6, user: { id: 1 }, state: "WEIRD" }]; });
    const dropped = await github.listReviews({ repository: "acme/app", number: 12795 });
    check("malformed review rows are dropped and flagged", dropped.items.length === 1 && dropped.incomplete);
  }

  // --- listReviews: inline findings (Codex posts them as an empty COMMENTED review) ---------
  {
    const key = "acme/app#12796";
    const me = Number(ME.id);
    const review = (id, user, state, body, at) => ({ id, user: { id: user, login: user === me ? ME.login : "dex-acme", type: "User" }, state, commit_id: sha("c1"), submitted_at: at, body });
    const comment = (id, reviewId, replyTo) => ({ id, pull_request_review_id: reviewId, in_reply_to_id: replyTo, user: { id: me }, body: "TOP_SECRET finding" });
    const addReviews = (...rows) => mutate((scenario) => { scenario.reviews[key].push(...rows); });
    const addComments = (...rows) => mutate((scenario) => { scenario.reviewComments[key].push(...rows); });
    mutate((scenario) => {
      scenario.reviews[key] = [
        review(7000, me, "COMMENTED", "", "2026-10-01T08:00:00Z"), // older than a substantive review: never read
        review(7001, me, "COMMENTED", "summary", "2026-10-01T09:00:00Z"), // has a body
        review(7004, me, "APPROVED", "", "2026-10-01T10:00:00Z"), // substantive by itself
        review(7002, me, "COMMENTED", "", "2026-10-01T11:00:00Z"), // two findings + one reply
        review(7003, 1001, "COMMENTED", "", "2026-10-01T11:30:00Z"), // someone else's
        review(7005, me, "COMMENTED", "", "2026-10-01T13:00:00Z"), // a thread reply only
      ];
      scenario.reviewComments = { [key]: [comment(8000, 7000, null), comment(8001, 7002, null), comment(8002, 7002, null), comment(8003, 7002, 9000), comment(8004, 7005, 8001), comment(8005, 7003, null)] };
    });
    const since = (mark) => logLines().slice(mark);
    const readIds = (mark) => since(mark).map((line) => line.argv.find((arg) => /\/reviews\/\d+\/comments$/.test(arg))).filter(Boolean).map((endpoint) => Number(endpoint.split("/").at(-2)));
    const itemOf = (result, id) => result.items.find((item) => item.id === id);
    const list = (viewerId = ME.id) => github.listReviews({ repository: "acme/app", number: 12796, viewerId });
    let mark = callCount();
    const plain = await github.listReviews({ repository: "acme/app", number: 12796 });
    check("without viewerId: no comment reads and no inlineComments", readIds(mark).length === 0 && plain.items.every((item) => !Object.hasOwn(item, "inlineComments")));
    mark = callCount();
    const read = await list();
    check("with viewerId: the viewer's empty COMMENTED reviews newer than their last substantive one, newest first, up to the first that opens a thread",
      JSON.stringify(readIds(mark)) === "[7005,7002]", JSON.stringify(readIds(mark)));
    check("inlineComments counts only comments that open a thread", itemOf(read, 7002).inlineComments === 2 && itemOf(read, 7005).inlineComments === 0 &&
      [7000, 7001, 7003, 7004].every((id) => !Object.hasOwn(itemOf(read, id), "inlineComments")));
    check("comment reads are GETs; comment bodies never leave the module", since(mark).every((line) => !line.refused && line.argv[line.argv.indexOf("--method") + 1] === "GET") &&
      !JSON.stringify(read).includes("TOP_SECRET"));
    mark = callCount();
    const cached = await list(me);
    check("counts are cached by review id (a numeric viewerId works too)", readIds(mark).length === 0 && itemOf(cached, 7002).inlineComments === 2 && itemOf(cached, 7005).inlineComments === 0);

    addReviews(review(7006, me, "COMMENTED", "", "2026-10-01T14:00:00Z"));
    addComments(comment(8006, 7006, 8002));
    mark = callCount();
    const reply = await list();
    check("a new thread reply is read once; the findings stay the newest substantive review", JSON.stringify(readIds(mark)) === "[7006]" &&
      itemOf(reply, 7006).inlineComments === 0 && itemOf(reply, 7002).inlineComments === 2);

    addReviews(review(7007, me, "COMMENTED", "", "2026-10-01T15:00:00Z"));
    addComments(comment(8007, 7007, null));
    fault("/reviews/7007/comments$", { exit: 1, stderr: "HTTP 502: Bad Gateway", times: 2 });
    check("a failed comment read fails the list (an unknown review is never taken for a reply)", await rejects(list(), (error) => error.code === "github_unavailable"));
    const retried = await list();
    check("…and the next call reads it", itemOf(retried, 7007).inlineComments === 1);
    fault("/reviews/7009/comments$", { exit: 1, stderr: "HTTP 502: Bad Gateway", times: 1 });
    addReviews(review(7009, me, "COMMENTED", "", "2026-10-01T15:10:00Z"));
    addComments(comment(8009, 7009, 8001));
    check("…while one 502 alone is ridden through by the retry", itemOf(await list(), 7009)?.inlineComments === 0);
    mutate((scenario) => { scenario.reviews[key] = scenario.reviews[key].filter((item) => item.id !== 7009); });
    fault("/reviews/7008/comments$", { exit: 1, stderr: "HTTP 429: Too Many Requests", times: 1 });
    addReviews(review(7008, me, "COMMENTED", "", "2026-10-01T15:30:00Z"));
    addComments(comment(8008, 7008, 8001));
    check("a rate-limited comment read throws github_rate_limited", await rejects(list(), (error) => error.code === "github_rate_limited"));
    clearFaults();
    check("…and the next call reads it", itemOf(await list(), 7008).inlineComments === 0);

    addReviews(...Array.from({ length: 6 }, (_, i) => review(7010 + i, me, "COMMENTED", "", `2026-10-01T16:0${i}:00Z`)));
    addComments(...Array.from({ length: 6 }, (_, i) => comment(8010 + i, 7010 + i, 8001)));
    mark = callCount();
    const burst = await rejects(list(), (error) => error.code === "github_unavailable");
    const first = readIds(mark);
    mark = callCount();
    const after = await list();
    check("more than five uncounted reviews fail the list after five reads; the next call continues where it stopped",
      burst && JSON.stringify(first) === "[7015,7014,7013,7012,7011]" && JSON.stringify(readIds(mark)) === "[7010]" &&
      itemOf(after, 7010).inlineComments === 0 && itemOf(after, 7007).inlineComments === 1, JSON.stringify([first, readIds(mark)]));

    addReviews(review(7020, me, "COMMENTED", "", "2026-10-01T16:30:00Z"), review(7021, me, "COMMENTED", "", "2026-10-01T17:00:00Z"));
    addComments(comment(8020, 7020, 8001), comment(8021, 7021, null));
    mark = callCount();
    const stop = await list();
    check("the scan stops at the newest review that opens a thread (older uncounted ones stay unread)", JSON.stringify(readIds(mark)) === "[7021]" &&
      itemOf(stop, 7021).inlineComments === 1 && !Object.hasOwn(itemOf(stop, 7020), "inlineComments"));

    addReviews(review(7031, me, "COMMENTED", "", "2026-10-01T18:00:00Z"), review(7030, me, "COMMENTED", "", new Date(clock - 30_000).toISOString()));
    mark = callCount();
    const lagging = await rejects(list(), (error) => error.code === "github_unavailable");
    clock += 2 * 60_000;
    const settled = await list();
    clock -= 2 * 60_000;
    check("a new review with no comments yet (a lagging read) fails the list; once older it counts 0, like one whose comments were deleted",
      lagging && JSON.stringify(readIds(mark)) === "[7030,7030,7031]" && itemOf(settled, 7030).inlineComments === 0 && itemOf(settled, 7031).inlineComments === 0 &&
      itemOf(settled, 7021).inlineComments === 1, JSON.stringify(readIds(mark)));
    mutate((scenario) => { scenario.reviews[key] = scenario.reviews[key].filter((item) => item.id !== 7030 && item.id !== 7031); });

    addReviews(review(7040, me, "APPROVED", "", "2026-10-01T19:00:00Z"));
    mark = callCount();
    await list();
    check("nothing is read once a newer review is substantive by itself", readIds(mark).length === 0);
    mark = callCount();
    await list("1 or 1");
    check("an invalid viewerId reads no comments", readIds(mark).length === 0);
  }

  // --- compareCommits ------------------------------------------------------------------
  {
    const ahead = await github.compareCommits({ repository: "acme/app", base: sha("a1"), head: sha("a2").toUpperCase() });
    check("compare → {base, head, aheadBy, status}", JSON.stringify(ahead) === JSON.stringify({ base: sha("a1"), head: sha("a2"), aheadBy: 2, status: "ahead" }));
    const diverged = await github.compareCommits({ repository: "acme/app", base: sha("b0"), head: sha("b1") });
    check("compare: a force-push reads as diverged", diverged.status === "diverged" && diverged.aheadBy === 0);
    check("compare: an unknown base is github_not_found", await rejects(github.compareCommits({ repository: "acme/app", base: sha("99"), head: sha("a2") }), (error) => error.code === "github_not_found"));
  }

  // --- rateLimit -----------------------------------------------------------------------
  {
    mutate((scenario) => {
      scenario.rateLimit = { resources: {
        core: { limit: 5000, used: 5000, remaining: 0, reset: 1792094763 },
        search: { limit: 30, used: 2, remaining: 28, reset: 1792091100 },
        graphql: { limit: 5000, used: 500, remaining: 4500, reset: 1792093719 },
      } };
    });
    const limits = await github.rateLimit();
    check("rateLimit → each bucket's calls left and reset time", JSON.stringify(limits) === JSON.stringify({
      core: { remaining: 0, resetAt: "2026-10-15T20:06:03.000Z" }, search: { remaining: 28, resetAt: "2026-10-15T19:05:00.000Z" },
    }), JSON.stringify(limits));
    mutate((scenario) => { scenario.rateLimit = { resources: { core: { remaining: "0", reset: 1792094763 } } }; });
    check("rateLimit: a malformed bucket reads as null, never a reset", JSON.stringify(await github.rateLimit()) === JSON.stringify({ core: null, search: null }));
    mutate((scenario) => { delete scenario.rateLimit; });
  }

  // --- reviewRequester -------------------------------------------------------------------
  {
    const requester = await github.reviewRequester({ repository: "acme/app", number: 12794, meId: ME.id });
    check("requester: the newest review_requested naming me (team requests ignored)", JSON.stringify(requester) === JSON.stringify({ login: "dex-acme", requestedAt: "2026-10-01T18:41:00Z" }));
    check("requester: null when no event names me", (await github.reviewRequester({ repository: "acme/app", number: 12796, meId: ME.id })) === null &&
      (await github.reviewRequester({ repository: "acme/app", number: 12794, meId: "1002" })) === null);
    mutate((scenario) => {
      const filler = Array.from({ length: 150 }, () => ({ event: "commented", actor: { login: "dex-acme" } }));
      scenario.timeline["acme/app#12795"] = [scenario.timeline["acme/app#12795"][0], ...filler, { event: "review_requested", actor: { login: "ari-acme" }, requested_reviewer: { id: Number(ME.id) }, created_at: "2026-10-01T19:00:00Z" }];
    });
    const later = await github.reviewRequester({ repository: "acme/app", number: 12795, meId: Number(ME.id) });
    check("requester: pages the timeline and keeps the latest match", later?.login === "ari-acme" && later.requestedAt === "2026-10-01T19:00:00Z");
  }

  // --- error classification and the one retry ------------------------------------------
  {
    const PULL = "^repos/acme/app/pulls/12795$";
    const pull = (client = github) => client.getPullRequest({ repository: "acme/app", number: 12795 });
    const noLeak = (error) => !error.message.includes("TOP_SECRET") && !JSON.stringify({ ...error }).includes("TOP_SECRET");
    // [stderr, exit, code, status, failureClass, transient (read twice)]
    const cases = [
      ["HTTP 401: Bad credentials TOP_SECRET", 1, "github_auth_required", 401, "auth", false],
      ["To get started with GitHub CLI, please run:  gh auth login", 4, "github_auth_required", 401, "auth", false],
      ["HTTP 403: API rate limit exceeded", 1, "github_rate_limited", 429, "rate_limited", false],
      ["HTTP 429: Too Many Requests", 1, "github_rate_limited", 429, "rate_limited", false],
      ["HTTP 403: Resource not accessible by integration", 1, "github_forbidden", 403, "forbidden", false],
      ["HTTP 404: Not Found", 1, "github_not_found", 404, "not_found", false],
      ["gh: Validation Failed (HTTP 422) TOP_SECRET", 1, "github_unavailable", 503, "other", false],
      ["error connecting to api.github.com token:TOP_SECRET", 1, "github_unavailable", 503, "dns", true],
      ["gh: Server Error (HTTP 502) TOP_SECRET", 1, "github_unavailable", 503, "http_5xx", true],
      ["read tcp 10.0.0.2:5->10.0.0.9:443: read: connection reset by peer TOP_SECRET", 1, "github_unavailable", 503, "reset", true],
    ];
    for (const [stderr, exit, code, status, failureClass, transient] of cases) {
      fault(PULL, { exit, stderr });
      const before = callCount();
      const ok = await rejects(pull(), (error) => error.code === code && error.status === status && error.failureClass === failureClass &&
        error.transient === transient && error.readKind === "pull" && error.attempts === (transient ? 2 : 1) && noLeak(error));
      check(`gh failure "${stderr.slice(0, 32)}…" → ${code} (${failureClass}), ${transient ? "read twice" : "read once"}, no secrets`,
        ok && callCount() - before === (transient ? 2 : 1), `${callCount() - before} calls`);
    }
    fault(PULL, { exit: 0, stdout: "not json TOP_SECRET" });
    let before = callCount();
    check("non-JSON output → github_invalid_response (bad_output), read twice, no echo", await rejects(pull(), (error) => error.code === "github_invalid_response" &&
      error.failureClass === "bad_output" && noLeak(error)) && callCount() - before === 2);

    fault(PULL, { exit: 1, stderr: "HTTP 502: Bad Gateway TOP_SECRET", times: 1 });
    before = callCount();
    const logged = warned.length;
    const rode = await pull();
    const lines = warned.slice(logged);
    check("one 502 is retried once and the read succeeds", rode.number === 12795 && callCount() - before === 2);
    check("…logging one line: read kind, attempt, class; never the endpoint, repo or stderr", lines.length === 1 &&
      /^\[pr-reviews\] \S+ gh pull attempt 1\/2 failed: http_5xx after \d+ms; retrying$/.test(lines[0]) && !/repos\/|acme|Bad Gateway|TOP_SECRET/.test(lines[0]), JSON.stringify(lines));
    fault(PULL, { exit: 1, stderr: "HTTP 502: Bad Gateway", times: 2 });
    check("two 502s in a row fail as github_unavailable after 2 attempts", await rejects(pull(), (error) => error.code === "github_unavailable" &&
      error.attempts === 2 && error.failureClass === "http_5xx" && Number.isSafeInteger(error.elapsedMs)));
    fault(PULL, { exit: 1, stderr: "Get \"https://api.github.com/repos/x\": net/http: TLS handshake timeout", times: 1 });
    before = callCount();
    check("a TLS handshake timeout is retried", (await pull()).number === 12795 && callCount() - before === 2);

    fault(PULL, { delayMs: 3_000 });
    const slow = createPrReviewGithub({ ghPath: FAKE_GH, timeoutMs: 400, retryDelayMs: 0 });
    check("a hung gh → github_timeout, after both attempts", await rejects(pull(slow), (error) => error.code === "github_timeout" && error.status === 504 &&
      error.attempts === 2 && error.failureClass === "timeout"));
    clearFaults();

    // A loop stall past the timeout (a Mac sleep, a long sync job) must not kill
    // a gh that already answered; one still hung after it is killed.
    const spin = (ms, mark) => {
      let started = false;
      let next = 0;
      for (const end = performance.now() + ms; performance.now() < end;) {
        if (!started && performance.now() >= next) { started = callCount() > mark; next = performance.now() + 50; }
      }
      return started;
    };
    const stalled = createPrReviewGithub({ ghPath: FAKE_GH, timeoutMs: 1_000, retryDelayMs: 0 });
    before = callCount();
    const finished = pull(stalled).catch((error) => error);
    check("stall setup: gh ran during the 4s stall", spin(4_000, before));
    const value = await finished;
    check("a stall past the timeout keeps a read gh already finished (one call)", value?.number === 12795 && callCount() - before === 1, value?.code || "");
    fault(PULL, { delayMs: 6_000 });
    before = callCount();
    const hung = pull(stalled).catch((error) => error);
    check("stall setup: the hung gh started during the stall", spin(4_000, before));
    check("…a gh still hung after the stall is killed: github_timeout", (await hung)?.code === "github_timeout");
    clearFaults();

    // A gh that ignores SIGTERM: the backstop SIGKILLs it, so the read still ends.
    // The 1s timeout lets the child install its trap under load; an attempt
    // under the 2s backstop means the SIGTERM landed first and nothing was tested.
    const trapLines = [];
    const trapping = createPrReviewGithub({
      timeoutMs: 1_000, retryDelayMs: 0, log: { warn: (line) => trapLines.push(line) },
      execFileImpl: (file, args, options, callback) => execFile(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30_000);", root], options, callback),
    });
    const trapStart = performance.now();
    const trapped = await pull(trapping).catch((error) => error);
    const firstMs = Number(/after (\d+)ms/.exec(trapLines[0] || "")?.[1]);
    const trapMs = Math.round(performance.now() - trapStart);
    check("trap setup: the first attempt outlived SIGTERM, so the backstop ran", firstMs >= 2_000, `first ${firstMs}ms`);
    check("a gh ignoring SIGTERM still ends the read (github_timeout, each attempt within ~4s)", trapped?.code === "github_timeout" && trapped.attempts === 2 &&
      firstMs < 4_000 && trapMs < 9_000, `${trapped?.code} first ${firstMs}ms total ${trapMs}ms`);
    const missing = createPrReviewGithub({ ghPath: path.join(root, "no-such-gh") });
    check("a missing gh → github_cli_missing", await rejects(missing.identity(), (error) => error.code === "github_cli_missing"));
    fault("^search/issues$", { exit: 1, stderr: "HTTP 401: Bad credentials", times: 1 });
    check("a fault with times:1 fires once", await rejects(github.listRequested({ identity: ME }), (error) => error.code === "github_auth_required") &&
      (await github.listRequested({ identity: ME })).items.length === 7);
    clearFaults();
  }

  // --- the read-only wall -------------------------------------------------------------
  {
    const recorded = [];
    const spy = createPrReviewGithub({ now: () => clock, execFileImpl(file, args, options, callback) { recorded.push({ file, args, options }); callback(null, JSON.stringify({ id: 1, login: "x" }), ""); } });
    await spy.identity();
    const [{ file, args, options }] = recorded;
    check("argv form: gh api --hostname github.com --method GET …, no shell", file === "gh" && args[0] === "api" && args[args.indexOf("--hostname") + 1] === "github.com" &&
      args.filter((arg) => arg === "--method").length === 1 && args[args.indexOf("--method") + 1] === "GET" && options.shell === undefined && options.maxBuffer > 0);
    const writes = [
      ["pr", "review", "12794", "--approve"], ["pr", "merge", "12794"], ["api", "-X", "POST", "repos/a/b/pulls/1/reviews"], ["api", "-XPOST", "repos/a/b/issues/1/comments"],
      ["api", "--method", "PATCH", "repos/a/b/pulls/1"], ["api", "--method=DELETE", "repos/a/b/pulls/1/reviews/2"], ["api", "--method", "PUT", "repos/a/b/pulls/1/merge"],
      ["api", "--method", "GET", "--input", "body.json", "repos/a/b/pulls/1/reviews"], ["api", "-f", "body=lgtm", "repos/a/b/issues/1/comments"],
      ["api", "-F", "event=APPROVE", "repos/a/b/pulls/1/reviews"], ["api", "--method", "GET", "graphql", "-f", "query=mutation{}"],
    ];
    const before = logLines().length;
    const exits = writes.map((argv) => spawnSync(FAKE_GH, argv, { encoding: "utf8", env: process.env }));
    check("the fake refuses every write shape with exit 2 and a loud message", exits.every((result) => result.status === 2 && /REFUSED a GitHub write/.test(result.stderr)));
    check("… and logs each refusal", logLines().slice(before).every((line) => line.refused) && logLines().length - before === writes.length);
    check("writeAttempt allows the module's GET reads", writeAttempt(["api", "--hostname", "github.com", "--method", "GET", "search/issues", "-f", "q=x", "--jq", "."]) === null);
  }

  // --- the fake's JS --jq mirrors agree with jq over the module's real filters -----------
  {
    const reads = logLines().filter((line) => !line.refused);
    const unique = new Map(reads.map((line) => [line.argv.join("\u0000"), line.argv]));
    if (fs.existsSync("/usr/bin/jq")) {
      clearFaults();
      let compared = 0;
      const mismatches = [];
      for (const argv of unique.values()) {
        const mirror = spawnSync(FAKE_GH, argv, { encoding: "utf8", env: { ...process.env, REPORT_VIEWER_PR_REVIEWS_GH_LOG: "" } });
        const real = spawnSync(FAKE_GH, argv, { encoding: "utf8", env: { ...process.env, REPORT_VIEWER_PR_REVIEWS_GH_LOG: "", REPORT_VIEWER_PR_REVIEWS_FAKE_JQ: "real" } });
        if (mirror.status !== 0 || real.status !== 0) continue;
        compared += 1;
        if (JSON.stringify(JSON.parse(mirror.stdout)) !== JSON.stringify(JSON.parse(real.stdout))) mismatches.push(argv.find((arg) => /^(?:user|search|repos|rate_limit)\b/.test(arg)));
      }
      const kinds = new Set([...unique.values()].map((argv) => argv.find((arg) => /^(?:user|search|repos|rate_limit)\b/.test(arg))?.replace(/\/\d+(?=\/|$)/g, "/N").replace(/compare\/.*/, "compare")));
      check("JS --jq mirrors match jq for every endpoint the module called", mismatches.length === 0 && compared >= 6 && kinds.size >= 6, `${compared} compared; mismatches ${mismatches.join(", ")}`);
    } else {
      check("JS --jq mirror cross-check skipped (no /usr/bin/jq)", true);
    }
  }

  // --- the module's own read-only wall (independent of the fake) ---------------
  {
    const refusal = (argv) => { try { assertReadOnly(argv); return null; } catch (error) { return error.code; } };
    check("assertReadOnly accepts one `--method GET` api read", refusal(["api", "--hostname", "github.com", "--method", "GET", "user", "--jq", "{id,login}"]) === null);
    const writes = [
      ["api", "--method", "POST", "repos/o/r/pulls/1/reviews"],
      ["api", "--method", "PATCH", "repos/o/r/pulls/1"],
      ["api", "--method", "DELETE", "repos/o/r/pulls/1/requested_reviewers"],
      ["api", "--method", "GET", "--method", "POST", "repos/o/r/pulls/1/reviews"],
      ["api", "-X", "POST", "repos/o/r/issues/1/comments"],
      ["api", "-XPOST", "repos/o/r/issues/1/comments"],
      ["api", "--method=PUT", "repos/o/r/pulls/1/merge"],
      ["api", "--method", "GET", "--input", "body.json", "repos/o/r/pulls/1/reviews"],
      ["api", "repos/o/r/pulls/1/reviews", "-f", "event=APPROVE"],
      ["api", "graphql", "--method", "GET", "-f", "query=mutation { x }"],
      ["pr", "review", "1", "--approve"],
      ["pr", "comment", "1", "--body", "x"],
    ];
    const codes = writes.map(refusal);
    check("assertReadOnly refuses every non-GET shape with github_write_refused", codes.every((code) => code === "github_write_refused"), codes.join(","));
  }

  const lines = logLines();
  const reads = lines.filter((line) => !line.refused);
  check("the gh log holds only `gh api --method GET` reads (refusals aside)", reads.length > 20 && reads.every(({ argv }) => argv[0] === "api" &&
    argv.filter((arg) => arg === "--method").length === 1 && argv[argv.indexOf("--method") + 1] === "GET" && !argv.some((arg) => /^(?:-X|--input)/.test(arg))));
} finally {
  spawnSync("/usr/bin/pkill", ["-f", root]);
  fs.rmSync(root, { recursive: true, force: true });
}

finish("probe-pr-review-github");
