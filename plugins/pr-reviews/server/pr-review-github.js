// Read-only GitHub boundary for the review queue. gh owns authentication; no
// credential, raw subprocess error, or PR/review body escapes this module.
// Every call is `gh api --method GET … --jq <projection>`; read() refuses to
// spawn anything else, so this module can never post, approve or comment.
import { execFile } from "node:child_process";

const HOST = "github.com";
const PAGE_SIZE = 100;
const REVIEW_PAGES = 3;
const TIMELINE_PAGES = 3;
const IDENTITY_TTL_MS = 10 * 60_000;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const REPOSITORY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;
const SHA = /^[a-f\d]{40}(?:[a-f\d]{24})?$/i;
const REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]);
const COMPARE_STATUSES = new Set(["ahead", "behind", "identical", "diverged"]);
// Search items carry no requested_reviewers/teams; the `has(...)` guards keep
// them null there (unknown) instead of [] (which would read as "not requested").
const PR_FIELDS = "{id,number,html_url,title,user:{login:.user.login,avatar_url:.user.avatar_url},state,draft,updated_at,closed_at,pull_request,repository_url,head:{sha:.head.sha,ref:.head.ref,repo:{full_name:.head.repo.full_name}},base:{sha:.base.sha,ref:.base.ref,repo:{full_name:.base.repo.full_name}},merged,merged_at,additions,deletions,changed_files,requested_reviewers:(if has(\"requested_reviewers\") then [.requested_reviewers[]? | {login,id}] else null end),requested_teams:(if has(\"requested_teams\") then [.requested_teams[]? | {slug}] else null end)}";
// Review bodies never leave gh: only their length (a COMMENTED review with an
// empty body is a thread reply, not a verdict, unless it opens inline threads:
// see countInlineComments).
const REVIEW_FIELDS = "{count:length,items:[.[] | {id,user:{id:.user.id,login:.user.login,type:.user.type},state,commit_id,submitted_at,body_length:((.body // \"\") | length)}]}";
// One review's inline comments: how many open a new thread rather than answer
// an existing one (in_reply_to_id). Comment bodies never leave gh either.
const REVIEW_COMMENT_FIELDS = "{count:length,fresh:([.[] | select(.in_reply_to_id == null)] | length)}";
const INLINE_READS_PER_LIST = 5; // more fail this listReviews; the next one continues
const INLINE_CACHE_MAX = 5_000;
const INLINE_LAG_MS = 2 * 60_000; // a newer review with no comments yet is a lagging read
const COMPARE_FIELDS = "{ahead_by,status}";
const MAX_ATTEMPTS = 2;
// runGh's timer: a timer firing more than LATE_MS past due (a Mac sleep, a long
// stall) re-arms GRACE_MS so the loop can read a gh that already exited, at most
// MAX_DEFERRALS times (performance.now counts sleep on macOS, so a sleep reads as
// late); a killed gh that ignores SIGTERM is abandoned after the backstop.
const LATE_MS = 250;
const GRACE_MS = 1_000;
const MAX_DEFERRALS = 3;
const KILL_BACKSTOP_MS = 2_000;

function failure(message, code = "github_unavailable", status = 503) {
  return Object.assign(new Error(message), { code, status });
}

// `failureClass` (a fixed token, for logs) and `transient` (read() retries it
// once) ride on the error; the message stays one of these fixed strings.
function classed(error, failureClass, transient = false) {
  return Object.assign(error, { failureClass, transient });
}

function subprocessFailure(error, stderr) {
  // Inspect only for classification. Returning gh's stderr could expose a token
  // from its environment/debug output, or a complete command and private data.
  const detail = String(stderr || "");
  const unavailable = (failureClass, transient) => classed(failure("Could not read GitHub. Check the connection and GitHub CLI login."), failureClass, transient);
  if (error?.code === "ENOENT") return classed(failure("GitHub CLI is not installed or is unavailable.", "github_cli_missing"), "cli_missing");
  if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return unavailable("too_large", false);
  if (/HTTP 401|Bad credentials|gh auth login|not logged into/i.test(detail)) {
    return classed(failure("Sign in to GitHub CLI with gh auth login to load review requests.", "github_auth_required", 401), "auth");
  }
  if (/rate limit|HTTP 429/i.test(detail)) return classed(failure("GitHub rate limit reached. Try again shortly.", "github_rate_limited", 429), "rate_limited");
  if (/HTTP 403|Resource not accessible|SSO/i.test(detail)) return classed(failure("GitHub access is restricted. Check the CLI account and repository access.", "github_forbidden", 403), "forbidden");
  if (/HTTP 404/i.test(detail)) return classed(failure("This GitHub pull request was not found or is no longer accessible.", "github_not_found", 404), "not_found");
  if (error?.killed || error?.signal || error?.code === "ETIMEDOUT") return classed(failure("GitHub did not respond in time. Try again.", "github_timeout", 504), "signal", true);
  // gh's own network and server failures (stderr shapes from gh 2.x): worth one
  // more try. x509, 422 and anything unrecognized are not.
  if (/HTTP 5\d\d\b/.test(detail)) return unavailable("http_5xx", true);
  if (/TLS handshake timeout/.test(detail)) return unavailable("tls_handshake", true);
  if (/error connecting to|no such host|check your internet connection/i.test(detail)) return unavailable("dns", true);
  if (/connection refused|no route to host|network is (?:unreachable|down)|i\/o timeout|can't assign requested address|context deadline exceeded/.test(detail)) return unavailable("connect", true);
  if (/connection reset|broken pipe|unexpected EOF|": EOF\s*$|use of closed network connection|http2: |stream error/m.test(detail)) return unavailable("reset", true);
  if (/invalid character '<' looking for|unexpected end of JSON input/.test(detail)) return unavailable("bad_body", true);
  return unavailable("other", false);
}

// The read-only wall: exactly one `--method GET`, never -X/--input/--method=…,
// and only `api` (no `pr review`, no graphql). Exported for the probe.
export function assertReadOnly(args) {
  const methods = args.filter((arg) => arg === "--method");
  const ok = args[0] === "api" && methods.length === 1 && args[args.indexOf("--method") + 1] === "GET" &&
    !args.some((arg) => /^(?:-X|--input|--method=)/.test(arg)) && !args.includes("graphql");
  if (!ok) throw failure("Refusing a GitHub request that is not a read.", "github_write_refused", 500);
}

function repositoryName(value) {
  if (typeof value !== "string" || !REPOSITORY.test(value) || [".", ".."].includes(value.split("/")[1])) {
    throw failure("A GitHub repository must be owner/repository.", "invalid_repository", 400);
  }
  return value.toLowerCase();
}

function pullNumber(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw failure("A pull request number must be a positive integer.", "invalid_pull_number", 400);
  return value;
}

function githubId(value) {
  const text = typeof value === "number" || typeof value === "string" ? String(value) : "";
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
}

function isoOrNull(value) {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value)) ? value : null;
}

function normalizedIdentity(value) {
  if (!value || !githubId(value.id) || typeof value.login !== "string" || !LOGIN.test(value.login) || (value.host && value.host !== HOST)) {
    throw failure("GitHub returned an invalid account response.", "github_invalid_response", 502);
  }
  return { id: String(value.id), login: value.login, host: HOST };
}

function repositoryFromSearch(value) {
  const match = /^https:\/\/api\.github\.com\/repos\/([^/?#]+\/[^/?#]+)$/.exec(value.repository_url || "");
  if (!match || !value.pull_request) throw failure("GitHub returned an invalid pull request.", "github_invalid_response", 502);
  return repositoryName(match[1]);
}

function boundedText(value, limit = 1024) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function avatarUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "avatars.githubusercontent.com" ? url.href : "";
  } catch { return ""; }
}

// `detailAt` (exact pulls/{n} reads only) stamps when the read that observed
// the reviewer lists began, so the queue can tell a fresh "not requested" from
// a stale one. The start, not the answer: a read in flight when you submit a
// review can still list you, and its answer lands after the review.
function normalizePull(value, repository, { exact = false, detailAt = null } = {}) {
  const number = value?.number;
  if (!Number.isSafeInteger(number) || number <= 0 || !githubId(value.id) || !["open", "closed"].includes(value.state)) {
    throw failure("GitHub returned an invalid pull request.", "github_invalid_response", 502);
  }
  if (exact && (!SHA.test(value.head?.sha || "") || !SHA.test(value.base?.sha || "") || typeof value.base?.repo?.full_name !== "string" || value.base.repo.full_name.toLowerCase() !== repository)) {
    throw failure("GitHub returned incomplete pull request revisions.", "github_invalid_response", 502);
  }
  const mergedAt = isoOrNull(value.merged_at) ?? isoOrNull(value.pull_request?.merged_at);
  const pull = {
    id: String(value.id),
    key: `${repository}#${number}`,
    repository,
    number,
    url: `https://${HOST}/${repository}/pull/${number}`,
    title: boundedText(value.title),
    author: { login: boundedText(value.user?.login, 100), avatarUrl: avatarUrl(value.user?.avatar_url) },
    state: value.merged || mergedAt ? "merged" : value.state,
    isDraft: value.draft === true,
    headSha: SHA.test(value.head?.sha || "") ? value.head.sha.toLowerCase() : null,
    baseSha: SHA.test(value.base?.sha || "") ? value.base.sha.toLowerCase() : null,
    baseRef: boundedText(value.base?.ref),
    headRef: boundedText(value.head?.ref),
    headRepository: value.head?.repo?.full_name ? repositoryName(value.head.repo.full_name) : null,
    updatedAt: isoOrNull(value.updated_at),
    closedAt: isoOrNull(value.closed_at) ?? mergedAt,
    mergedAt,
    additions: Number.isSafeInteger(value.additions) && value.additions >= 0 ? value.additions : null,
    deletions: Number.isSafeInteger(value.deletions) && value.deletions >= 0 ? value.deletions : null,
    changedFiles: Number.isSafeInteger(value.changed_files) && value.changed_files >= 0 ? value.changed_files : null,
  };
  // Reviewer lists exist only on pulls/{n}; a search row omits them entirely so
  // merging it over a stored detail never erases that evidence.
  if (Array.isArray(value.requested_reviewers)) {
    const users = value.requested_reviewers.slice(0, 100);
    pull.requestedReviewers = users.map((user) => boundedText(user?.login, 100)).filter(Boolean);
    pull.requestedReviewerIds = users.map((user) => githubId(user?.id)).filter(Boolean);
    pull.requestedTeams = Array.isArray(value.requested_teams) ? value.requested_teams.map((team) => boundedText(team?.slug, 100)).filter(Boolean).slice(0, 100) : [];
    pull.detailAt = detailAt;
  }
  return pull;
}

function normalizeReview(value) {
  const id = value?.id;
  const userId = githubId(value?.user?.id);
  if (!Number.isSafeInteger(id) || id <= 0 || !userId || !REVIEW_STATES.has(value.state)) return null;
  return {
    id,
    // Bots ("name[bot]") have logins outside the user pattern; identity
    // is the numeric id, the login is display-only.
    user: { id: userId, login: boundedText(value.user.login, 100), type: boundedText(value.user.type, 40) },
    state: value.state,
    submittedAt: isoOrNull(value.submitted_at),
    commitId: SHA.test(value.commit_id || "") ? value.commit_id.toLowerCase() : null,
    bodyLength: Number.isSafeInteger(value.body_length) && value.body_length >= 0 ? value.body_length : 0,
  };
}

export function createPrReviewGithub({
  execFileImpl = execFile, ghPath = "gh", timeoutMs = 15_000, maxPages = 10, now = Date.now, log = null, retryDelayMs = 1_000,
} = {}) {
  const pageLimit = Math.min(10, Math.max(1, Number(maxPages) || 10));
  const timeout = Math.min(60_000, Math.max(100, Number(timeoutMs) || 15_000));
  const lateMs = Math.min(LATE_MS, timeout / 2);
  const graceMs = Math.min(GRACE_MS, timeout);
  const retryDelay = Math.max(0, Number(retryDelayMs) || 0);
  let cachedIdentity = null; // {value, at}
  let identityRead = null;
  // review id → inline comments opening a new thread. A submitted review's own
  // comments are fixed (a later reply is a new review), so one read suffices.
  const inlineByReview = new Map();

  // One gh run → {error, stdout, stderr, timedOut}; never rejects. execFile's
  // own `timeout` can't be used: after a Mac sleep or a long stall its timer runs
  // before the loop reads a gh that already exited, killing a finished read.
  function runGh(args) {
    return new Promise((resolve) => {
      let child;
      let timer = null;
      let settled = false;
      let timedOut = false;
      let deferrals = 0;
      const done = (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ error, stdout, stderr, timedOut });
      };
      const decide = () => {
        if (settled) return;
        const exited = child && (child.exitCode !== null || child.signalCode !== null);
        if (exited && deferrals < MAX_DEFERRALS) { deferrals += 1; return arm(graceMs); }
        timedOut = true;
        if (!child) return done(null, "", ""); // an injected execFileImpl without a handle
        child.kill(); // SIGTERM; the pipes stay open so an exited gh still delivers its output
        timer = setTimeout(() => { // a gh that ignores SIGTERM must not wedge the poll
          if (settled) return;
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
          child.stdout?.destroy();
          child.stderr?.destroy();
          done(Object.assign(new Error("timeout"), { killed: true }), "", "");
        }, KILL_BACKSTOP_MS);
      };
      const arm = (delay) => {
        const due = performance.now() + delay;
        timer = setTimeout(() => {
          if (performance.now() - due > lateMs && deferrals < MAX_DEFERRALS) { deferrals += 1; return arm(graceMs); }
          setImmediate(decide); // after this turn's I/O, so an exit already queued is seen first
        }, delay);
      };
      try {
        child = execFileImpl(ghPath, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, windowsHide: true }, done);
      } catch (error) { return done(error, "", ""); }
      if (!settled) arm(timeout);
    });
  }

  // `kind` is a fixed token naming the read in logs and on the error (never the
  // endpoint). A transient failure is read once more, fresh; the final error
  // carries readKind, attempts, elapsedMs, failureClass and transient.
  async function read(kind, endpoint, fields = [], filter = ".") {
    const args = ["api", "--hostname", HOST, "--method", "GET", "--header", "Accept: application/vnd.github+json", "--header", "X-GitHub-Api-Version: 2022-11-28", endpoint, ...fields, "--jq", filter];
    assertReadOnly(args);
    const startedAt = performance.now();
    for (let attempt = 1; ; attempt += 1) {
      const { error, stdout, stderr, timedOut } = await runGh(args);
      let value = null;
      if (!error) { try { value = JSON.parse(String(stdout)); } catch { value = null; } }
      // Complete output wins over a late kill: the read finished.
      if (!error && value && typeof value === "object" && !Array.isArray(value)) return value;
      const cause = timedOut ? classed(failure("GitHub did not respond in time. Try again.", "github_timeout", 504), "timeout", true)
        : !error ? classed(failure("GitHub returned an invalid response.", "github_invalid_response", 502), "bad_output", true)
          : subprocessFailure(error, stderr);
      if (cause.code === "github_auth_required") cachedIdentity = null; // re-verify after re-login
      const elapsedMs = Math.round(performance.now() - startedAt);
      if (!cause.transient || attempt >= MAX_ATTEMPTS) throw Object.assign(cause, { readKind: kind, attempts: attempt, elapsedMs });
      try {
        log?.warn?.(`[pr-reviews] ${new Date(now()).toISOString()} gh ${kind} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${cause.failureClass} after ${elapsedMs}ms; retrying`);
      } catch { /* logging never fails a read */ }
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }

  // `gh api user`, cached 10 minutes; `force` re-reads (before accepting an
  // identity change), concurrent callers share one read, and an auth failure on
  // any read drops the cache.
  function identity({ force = false } = {}) {
    if (!force && cachedIdentity && now() - cachedIdentity.at < IDENTITY_TTL_MS) return Promise.resolve({ ...cachedIdentity.value });
    if (!identityRead) {
      identityRead = read("identity", "user", [], "{id,login}").then((value) => {
        const account = normalizedIdentity(value);
        cachedIdentity = { value: account, at: now() };
        return account;
      }).finally(() => { identityRead = null; });
    }
    return identityRead.then((account) => ({ ...account }));
  }

  // Direct review requests only (no team query), open, non-archived. An early
  // page failure throws; a later one returns what was read with incomplete:true.
  async function listRequested({ identity: knownIdentity } = {}) {
    const account = knownIdentity ? normalizedIdentity(knownIdentity) : await identity();
    const query = `is:pr is:open archived:false user-review-requested:${account.login}`;
    const found = new Map();
    let totalCount = null;
    let incomplete = false;
    let error = null;
    let errorCode = null;
    for (let page = 1; page <= pageLimit; page++) {
      let data;
      try {
        data = await read("search", "search/issues", ["-f", `q=${query}`, "-f", "advanced_search=true", "-f", `per_page=${PAGE_SIZE}`, "-f", `page=${page}`, "-f", "sort=updated", "-f", "order=desc"], `{total_count,incomplete_results,items:[.items[] | ${PR_FIELDS}]}`);
        if (!Array.isArray(data.items) || !Number.isSafeInteger(data.total_count) || data.total_count < 0 || typeof data.incomplete_results !== "boolean") {
          throw failure("GitHub returned an invalid review request list.", "github_invalid_response", 502);
        }
      } catch (readError) {
        if (page === 1 || [401, 403].includes(readError.status)) throw readError;
        incomplete = true;
        error = readError.message;
        errorCode = readError.code;
        break;
      }
      if (totalCount != null && data.total_count !== totalCount) incomplete = true;
      totalCount = Math.max(totalCount || 0, data.total_count);
      incomplete ||= data.incomplete_results;
      for (const item of data.items) {
        try {
          const pr = normalizePull(item, repositoryFromSearch(item));
          if (pr.state !== "open") { incomplete = true; continue; }
          found.set(pr.key, pr);
        } catch { incomplete = true; }
      }
      if (data.items.length < PAGE_SIZE || page * PAGE_SIZE >= totalCount) break;
    }
    incomplete ||= found.size < totalCount;
    return { identity: account, items: [...found.values()], totalCount, incomplete, checkedAt: new Date(now()).toISOString(), ...(error ? { error, errorCode } : {}) };
  }

  async function getPullRequest({ repository, number } = {}) {
    const normalizedRepository = repositoryName(repository);
    pullNumber(number);
    const detailAt = new Date(now()).toISOString();
    const value = await read("pull", `repos/${normalizedRepository}/pulls/${number}`, [], PR_FIELDS);
    if (value.number !== number) throw failure("GitHub returned a different pull request.", "github_invalid_response", 502);
    return normalizePull(value, normalizedRepository, { exact: true, detailAt });
  }

  // Every submitted (and pending) review, oldest first; pages 2–3 only while a
  // page is full. incomplete:true when malformed rows were dropped or more than
  // three pages exist. With viewerId, the viewer's empty-body COMMENTED reviews
  // that could be their latest review carry inlineComments (countInlineComments).
  async function listReviews({ repository, number, viewerId = null } = {}) {
    const normalizedRepository = repositoryName(repository);
    pullNumber(number);
    const viewer = viewerId == null ? null : githubId(viewerId);
    const items = [];
    let incomplete = false;
    for (let page = 1; page <= REVIEW_PAGES; page++) {
      const data = await read("reviews", `repos/${normalizedRepository}/pulls/${number}/reviews`, ["-f", `per_page=${PAGE_SIZE}`, "-f", `page=${page}`], REVIEW_FIELDS);
      if (!Array.isArray(data.items) || !Number.isSafeInteger(data.count) || data.count < 0) throw failure("GitHub returned an invalid review list.", "github_invalid_response", 502);
      for (const raw of data.items) {
        const review = normalizeReview(raw);
        if (review) items.push(review);
        else incomplete = true;
      }
      if (data.count < PAGE_SIZE) break;
      if (page === REVIEW_PAGES) incomplete = true;
    }
    if (viewer) await countInlineComments(normalizedRepository, number, items, viewer);
    return { items, incomplete };
  }

  // Codex posts findings as a COMMENTED review whose body is empty and whose
  // findings are inline comments; a thread reply is also an empty COMMENTED
  // review, but every comment in it answers an existing thread. Only the
  // viewer's latest substantive review counts anywhere (myReview, readback,
  // posted), so only their empty COMMENTED reviews newer than their newest
  // review that is substantive by itself need a count: newest first, stopping
  // at the first that opens a thread. A count that can't be learned now (a
  // failed read, or more uncounted reviews than one call reads) fails the list
  // like a failed page, so no caller takes an unknown review for a reply.
  async function countInlineComments(repository, number, items, viewer) {
    const time = (review) => Date.parse(review.submittedAt ?? "");
    const mine = items.filter((review) => review.user.id === viewer && Number.isFinite(time(review)));
    const plain = (review) => review.state === "COMMENTED" && review.bodyLength === 0;
    const floor = Math.max(-Infinity, ...mine.filter((review) => review.state !== "PENDING" && !plain(review)).map(time));
    const candidates = mine.filter((review) => plain(review) && time(review) >= floor).sort((a, b) => time(b) - time(a) || b.id - a.id);
    let reads = 0;
    for (const review of candidates) {
      let fresh = inlineByReview.get(review.id);
      if (fresh === undefined) {
        if (reads === INLINE_READS_PER_LIST) {
          throw Object.assign(failure("More inline review comments to read; the next read continues.", "github_unavailable", 503), { continues: true });
        }
        reads += 1;
        const data = await read("review-comments", `repos/${repository}/pulls/${number}/reviews/${review.id}/comments`, ["-f", `per_page=${PAGE_SIZE}`], REVIEW_COMMENT_FIELDS);
        if (!Number.isSafeInteger(data.count) || !Number.isSafeInteger(data.fresh) || data.fresh < 0 || data.fresh > data.count) {
          throw failure("GitHub returned an invalid review comment list.", "github_invalid_response", 502);
        }
        // GitHub won't submit an empty COMMENTED review without comments, so a
        // new one with none yet is a lagging read (unknown: fail, read it again
        // next time); an older one had its comments deleted.
        if (data.count === 0 && time(review) > now() - INLINE_LAG_MS) throw failure("GitHub hasn't listed that review's comments yet.", "github_unavailable", 503);
        fresh = data.fresh;
        if (inlineByReview.size >= INLINE_CACHE_MAX) inlineByReview.clear();
        inlineByReview.set(review.id, fresh);
      }
      review.inlineComments = fresh;
      if (fresh > 0) break;
    }
  }

  // How far `head` is from `base` (both full shas). A force-push shows as
  // diverged/behind; an unknown base (garbage-collected) is github_not_found.
  async function compareCommits({ repository, base, head } = {}) {
    const normalizedRepository = repositoryName(repository);
    if (!SHA.test(base || "") || !SHA.test(head || "")) throw failure("Comparing needs two full commit shas.", "invalid_commit", 400);
    const value = await read("compare", `repos/${normalizedRepository}/compare/${base.toLowerCase()}...${head.toLowerCase()}`, ["-f", "per_page=1"], COMPARE_FIELDS);
    if (!Number.isSafeInteger(value.ahead_by) || value.ahead_by < 0 || !COMPARE_STATUSES.has(value.status)) throw failure("GitHub returned an invalid comparison.", "github_invalid_response", 502);
    return { base: base.toLowerCase(), head: head.toLowerCase(), aheadBy: value.ahead_by, status: value.status };
  }

  // Who last requested the viewer's review: the newest review_requested
  // timeline event naming meId → {login, requestedAt}, or null.
  async function reviewRequester({ repository, number, meId } = {}) {
    const normalizedRepository = repositoryName(repository);
    pullNumber(number);
    const me = githubId(meId);
    if (!me) throw failure("A GitHub account id is required.", "invalid_identity", 400);
    // `me` is digits only, so it is safe to splice into the projection.
    const filter = `{count:length,last:([.[] | select(.event == "review_requested" and ((.requested_reviewer.id // 0) | tostring) == "${me}") | {login:.actor.login,requestedAt:.created_at}] | last)}`;
    let found = null;
    for (let page = 1; page <= TIMELINE_PAGES; page++) {
      const data = await read("timeline", `repos/${normalizedRepository}/issues/${number}/timeline`, ["-f", `per_page=${PAGE_SIZE}`, "-f", `page=${page}`], filter);
      if (!Number.isSafeInteger(data.count) || data.count < 0) throw failure("GitHub returned an invalid timeline.", "github_invalid_response", 502);
      if (data.last && typeof data.last.login === "string" && LOGIN.test(data.last.login)) found = { login: data.last.login, requestedAt: isoOrNull(data.last.requestedAt) };
      if (data.count < PAGE_SIZE) break;
    }
    return found;
  }

  // The core and search buckets: calls left and when each resets. GitHub never
  // counts a rate_limit read, so this answers while the limit is hit.
  async function rateLimit() {
    const value = await read("rate_limit", "rate_limit", [], "{core:{remaining:.resources.core.remaining,reset:.resources.core.reset},search:{remaining:.resources.search.remaining,reset:.resources.search.reset}}");
    const bucket = (data) => (Number.isSafeInteger(data?.remaining) && data.remaining >= 0 && Number.isSafeInteger(data.reset) && data.reset > 0
      ? { remaining: data.remaining, resetAt: new Date(data.reset * 1000).toISOString() } : null);
    return { core: bucket(value.core), search: bucket(value.search) };
  }

  return { identity, listRequested, getPullRequest, listReviews, compareCommits, reviewRequester, rateLimit };
}
