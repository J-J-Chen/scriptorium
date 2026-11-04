#!/usr/bin/env node
// Fake `gh` for the Reviews probes (REPORT_VIEWER_PR_REVIEWS_GH=<this file>).
// It answers only the read-only `gh api --method GET` calls pr-review-github.js
// makes, from a scenario on disk, and exits 2 LOUDLY on anything that could
// write to GitHub. Never point a probe at the real gh.
//
// Environment:
//   REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR  directory holding the mutable
//       scenario `state.json` (installScenario copies one of
//       scripts/fixtures/pr-reviews/<name>.json there). Probes edit it between
//       polls to move GitHub forward (a new review, a merge, a re-request).
//   REPORT_VIEWER_PR_REVIEWS_GH_LOG  file that receives one JSON line per
//       invocation: {argv, refused} (refused = the reason, or null).
//   REPORT_VIEWER_PR_REVIEWS_FAKE_JQ=real  apply --jq with the system jq instead
//       of the JS mirrors below (probe-pr-review-github cross-checks both).
//
// Refused (exit 2, nothing served): any command other than `api` (so `pr
// review`, `pr merge`, …), `-X`/`--method` other than GET, `--input`, `-f`/`-F`
// fields without an explicit GET (gh would POST them), and `graphql`.
//
// Scenario shape (state.json) — raw GitHub REST objects, so the module's real
// --jq projections and normalizers run over realistic data:
//   user:      {id, login}
//   pulls:     [pulls/{n} objects: number, id, html_url, title, user, state, draft,
//              updated_at, closed_at, merged, merged_at, head{sha,ref,repo{full_name}},
//              base{sha,ref,repo{full_name}}, additions, deletions, changed_files,
//              requested_reviewers[{login,id}], requested_teams[{slug}], body]
//   requested: optional ["owner/repo#n"] — the user-review-requested search hits;
//              absent = open pulls whose requested_reviewers include user.id
//   searchIncomplete: optional bool (search/issues incomplete_results)
//   reviews:   {"owner/repo#n": [review objects incl. body]}
//   reviewComments: {"owner/repo#n": [review comment objects: id,
//              pull_request_review_id, in_reply_to_id, user, body]}
//   timeline:  {"owner/repo#n": [issue timeline events]}
//   compare:   {"owner/repo@<base>...<head>": {ahead_by, status}}
//   rateLimit: optional rate_limit body ({resources: {core, search}}); absent =
//              every bucket full (a fixed reset, so two runs answer alike)
//   faults:    [{match: <regex over the endpoint>, times?: n, delayMs?, exit?,
//              stderr?, stdout?}] — first match wins; `times` counts down in
//              state.json; exit 0 with no stdout = delay then answer normally.
//
// --jq: the JS projections mirror pr-review-github.js's filters endpoint by
// endpoint (a filter of "." returns the raw body); FAKE_JQ=real runs the given
// filter through jq instead.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCENARIO_DIR = path.join(HERE, "pr-reviews");

// Copy a named scenario into `dir` as the mutable state.json; returns its path.
export function installScenario(name, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "state.json");
  fs.copyFileSync(path.join(SCENARIO_DIR, `${name}.json`), target);
  return target;
}

export function readScenario(dir) { return JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")); }
export function writeScenario(dir, scenario) { fs.writeFileSync(path.join(dir, "state.json"), `${JSON.stringify(scenario, null, 2)}\n`); }

function parseArgs(argv) {
  const parsed = { command: argv[0] ?? null, endpoint: null, methods: [], fields: {}, fieldCount: 0, jq: null, hostname: null, input: false, headers: [] };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--method" || arg === "-X") parsed.methods.push(String(next()).toUpperCase());
    else if (arg.startsWith("--method=")) parsed.methods.push(arg.slice(9).toUpperCase());
    else if (/^-X./.test(arg)) parsed.methods.push(arg.slice(2).toUpperCase());
    else if (arg === "--input" || arg.startsWith("--input=")) { parsed.input = true; if (arg === "--input") next(); }
    else if (["-f", "-F", "--field", "--raw-field"].includes(arg)) {
      const value = String(next() ?? "");
      const eq = value.indexOf("=");
      parsed.fields[eq < 0 ? value : value.slice(0, eq)] = eq < 0 ? "" : value.slice(eq + 1);
      parsed.fieldCount += 1;
    } else if (arg === "--jq" || arg === "-q") parsed.jq = next();
    else if (arg === "--hostname") parsed.hostname = next();
    else if (arg === "--header" || arg === "-H") parsed.headers.push(next());
    else if (!arg.startsWith("-") && parsed.endpoint === null) parsed.endpoint = arg;
  }
  return parsed;
}

// Why this invocation could write to GitHub, or null for a plain read.
export function writeAttempt(argv) {
  const parsed = parseArgs(argv);
  if (parsed.command !== "api") return `only \`gh api\` reads are faked; refusing \`gh ${argv.slice(0, 2).join(" ")}\``;
  const method = parsed.methods.length ? parsed.methods.at(-1) : null;
  if (parsed.methods.some((value) => value !== "GET")) return `non-GET method ${parsed.methods.join(",")}`;
  if (parsed.input) return "--input (a request body)";
  if (parsed.fieldCount > 0 && method !== "GET") return "-f/-F fields without --method GET (gh would POST them)";
  if (parsed.endpoint === "graphql" || /(?:^|\/)graphql$/.test(parsed.endpoint || "")) return "graphql";
  return null;
}

const get = (value, key) => (value !== null && typeof value === "object" && !Array.isArray(value) && value[key] !== undefined ? value[key] : null);
const length = (value) => (typeof value === "string" ? [...value].length : 0);
const lower = (value) => String(value || "").toLowerCase();
const keyOf = (pull) => `${lower(get(get(pull.base, "repo"), "full_name"))}#${pull.number}`;

// --- JS mirrors of pr-review-github.js's --jq filters ------------------------------
function prFields(v) {
  const user = get(v, "user");
  const side = (name) => { const s = get(v, name); return { sha: get(s, "sha"), ref: get(s, "ref"), repo: { full_name: get(get(s, "repo"), "full_name") } }; };
  const has = (key) => v !== null && typeof v === "object" && Object.hasOwn(v, key);
  const list = (key) => (Array.isArray(v[key]) ? v[key] : []);
  return {
    id: get(v, "id"), number: get(v, "number"), html_url: get(v, "html_url"), title: get(v, "title"),
    user: { login: get(user, "login"), avatar_url: get(user, "avatar_url") }, state: get(v, "state"), draft: get(v, "draft"),
    updated_at: get(v, "updated_at"), closed_at: get(v, "closed_at"), pull_request: get(v, "pull_request"), repository_url: get(v, "repository_url"),
    head: side("head"), base: side("base"), merged: get(v, "merged"), merged_at: get(v, "merged_at"),
    additions: get(v, "additions"), deletions: get(v, "deletions"), changed_files: get(v, "changed_files"),
    requested_reviewers: has("requested_reviewers") ? list("requested_reviewers").map((u) => ({ login: get(u, "login"), id: get(u, "id") })) : null,
    requested_teams: has("requested_teams") ? list("requested_teams").map((t) => ({ slug: get(t, "slug") })) : null,
  };
}
export const PROJECTIONS = {
  user: (body) => ({ id: get(body, "id"), login: get(body, "login") }),
  search: (body) => ({ total_count: get(body, "total_count"), incomplete_results: get(body, "incomplete_results"), items: (body.items || []).map(prFields) }),
  pull: (body) => prFields(body),
  reviews: (body) => ({
    count: body.length,
    items: body.map((r) => ({
      id: get(r, "id"), user: { id: get(get(r, "user"), "id"), login: get(get(r, "user"), "login"), type: get(get(r, "user"), "type") },
      state: get(r, "state"), commit_id: get(r, "commit_id"), submitted_at: get(r, "submitted_at"), body_length: length(get(r, "body") ?? ""),
    })),
  }),
  reviewComments: (body) => ({ count: body.length, fresh: body.filter((comment) => get(comment, "in_reply_to_id") === null).length }),
  compare: (body) => ({ ahead_by: get(body, "ahead_by"), status: get(body, "status") }),
  rateLimit: (body) => {
    const bucket = (name) => ({ remaining: get(get(get(body, "resources"), name), "remaining"), reset: get(get(get(body, "resources"), name), "reset") });
    return { core: bucket("core"), search: bucket("search") };
  },
  timeline: (body, filter) => {
    const me = /== "(\d+)"/.exec(filter || "")?.[1] ?? "";
    const hits = body.filter((e) => get(e, "event") === "review_requested" && String(get(get(e, "requested_reviewer"), "id") ?? 0) === me);
    const last = hits.at(-1);
    return { count: body.length, last: last ? { login: get(get(last, "actor"), "login"), requestedAt: get(last, "created_at") } : null };
  },
};

function notFound(endpoint) {
  return { code: 1, stdout: "", stderr: `gh: Not Found (HTTP 404)\nHTTP 404: Not Found (https://api.github.com/${endpoint})\n` };
}

function pageOf(items, fields) {
  const perPage = Math.max(1, Math.min(100, Number(fields.per_page) || 30));
  const page = Math.max(1, Number(fields.page) || 1);
  return items.slice((page - 1) * perPage, page * perPage);
}

function searchItem(pull) {
  const repo = get(get(pull.base, "repo"), "full_name");
  return {
    id: pull.id, number: pull.number, html_url: pull.html_url, title: pull.title, user: pull.user, state: pull.state, draft: pull.draft ?? false,
    updated_at: pull.updated_at, closed_at: pull.closed_at ?? null, repository_url: `https://api.github.com/repos/${repo}`,
    pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${pull.number}`, html_url: pull.html_url, merged_at: pull.merged_at ?? null },
  };
}

// Route one parsed read to {kind, body} or an error result.
function route(parsed, scenario) {
  const endpoint = parsed.endpoint || "";
  const pulls = Array.isArray(scenario.pulls) ? scenario.pulls : [];
  if (endpoint === "user") return { kind: "user", body: scenario.user };
  if (endpoint === "rate_limit") {
    const reset = 1_791_000_000;
    const full = (limit) => ({ limit, used: 0, remaining: limit, reset });
    return { kind: "rateLimit", body: scenario.rateLimit ?? { resources: { core: full(5000), search: full(30), graphql: full(5000) } } };
  }
  if (endpoint === "search/issues") {
    const q = String(parsed.fields.q || "");
    const login = /(?:^|\s)user-review-requested:(\S+)/.exec(q)?.[1] ?? /(?:^|\s)review-requested:(\S+)/.exec(q)?.[1];
    const openOnly = /(?:^|\s)is:open(?:\s|$)/.test(q);
    const requested = Array.isArray(scenario.requested) ? new Set(scenario.requested.map(lower)) : null;
    const hits = lower(login) !== lower(scenario.user?.login) ? [] : pulls.filter((pull) => (!openOnly || pull.state === "open") &&
      (requested ? requested.has(keyOf(pull)) : (pull.requested_reviewers || []).some((user) => String(user?.id) === String(scenario.user?.id))))
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.number - a.number);
    return { kind: "search", body: { total_count: hits.length, incomplete_results: scenario.searchIncomplete === true, items: pageOf(hits, parsed.fields).map(searchItem) } };
  }
  const match = /^repos\/([^/]+\/[^/]+)\/(pulls|issues|compare)\/(.+)$/.exec(endpoint);
  if (!match) return notFound(endpoint);
  const [, repo, collection, rest] = match;
  if (collection === "compare") {
    const body = scenario.compare?.[`${lower(repo)}@${lower(rest)}`];
    return body ? { kind: "compare", body } : notFound(endpoint);
  }
  const [number, sub, reviewId, reviewSub, ...extra] = rest.split("/");
  const prKey = `${lower(repo)}#${number}`;
  const pull = pulls.find((item) => keyOf(item) === prKey);
  if (!pull) return notFound(endpoint);
  if (collection === "pulls" && sub === undefined) return { kind: "pull", body: pull };
  if (collection === "pulls" && sub === "reviews" && reviewId !== undefined) {
    if (reviewSub !== "comments" || extra.length) return notFound(endpoint);
    const comments = (scenario.reviewComments?.[prKey] || []).filter((comment) => String(get(comment, "pull_request_review_id")) === reviewId);
    return { kind: "reviewComments", body: pageOf(comments, parsed.fields) };
  }
  if (collection === "pulls" && sub === "reviews") return { kind: "reviews", body: pageOf(scenario.reviews?.[prKey] || [], parsed.fields) };
  if (collection === "issues" && sub === "timeline") return { kind: "timeline", body: pageOf(scenario.timeline?.[prKey] || [], parsed.fields) };
  return notFound(endpoint);
}

function project(kind, body, filter) {
  if (filter === null || filter === ".") return body;
  if (process.env.REPORT_VIEWER_PR_REVIEWS_FAKE_JQ === "real") {
    const result = spawnSync(fs.existsSync("/usr/bin/jq") ? "/usr/bin/jq" : "jq", ["-c", filter], { input: JSON.stringify(body), encoding: "utf8" });
    if (result.status !== 0) throw new Error(`jq failed: ${result.stderr}`);
    return JSON.parse(result.stdout);
  }
  return PROJECTIONS[kind](body, filter);
}

// Answer one invocation: {code, stdout, stderr, delayMs, scenarioChanged}.
export function respond(argv, scenario) {
  const refusal = writeAttempt(argv);
  if (refusal) return { code: 2, stdout: "", stderr: `fake-gh-pr-reviews: REFUSED a GitHub write: ${refusal}\n  argv: ${JSON.stringify(argv)}\n`, delayMs: 0, scenarioChanged: false };
  const parsed = parseArgs(argv);
  if (parsed.hostname && parsed.hostname !== "github.com") return { code: 1, stdout: "", stderr: `unknown host ${parsed.hostname}\n`, delayMs: 0, scenarioChanged: false };
  let scenarioChanged = false;
  let delayMs = 0;
  const fault = (scenario.faults || []).find((item) => (item.times === undefined || item.times > 0) && new RegExp(item.match).test(parsed.endpoint || ""));
  if (fault) {
    if (fault.times !== undefined) { fault.times -= 1; scenarioChanged = true; }
    delayMs = Number(fault.delayMs) || 0;
    if (fault.exit || fault.stdout !== undefined) {
      return { code: Number(fault.exit) || 0, stdout: fault.stdout ?? "", stderr: fault.stderr ?? "", delayMs, scenarioChanged };
    }
  }
  const routed = route(parsed, scenario);
  if (!routed.kind) return { ...routed, delayMs, scenarioChanged };
  return { code: 0, stdout: `${JSON.stringify(project(routed.kind, routed.body, parsed.jq))}\n`, stderr: "", delayMs, scenarioChanged };
}

async function main(argv) {
  const logPath = process.env.REPORT_VIEWER_PR_REVIEWS_GH_LOG;
  const refusal = writeAttempt(argv);
  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ argv, refused: refusal })}\n`);
  if (refusal) {
    process.stderr.write(`fake-gh-pr-reviews: REFUSED a GitHub write: ${refusal}\n  argv: ${JSON.stringify(argv)}\n`);
    process.exit(2);
  }
  const dir = process.env.REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR;
  if (!dir || !fs.existsSync(path.join(dir, "state.json"))) {
    process.stderr.write("fake-gh-pr-reviews: set REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR to a directory with state.json\n");
    process.exit(4);
  }
  const scenario = readScenario(dir);
  const result = respond(argv, scenario);
  if (result.scenarioChanged) writeScenario(dir, scenario);
  if (result.delayMs) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}

let invokedDirectly = false;
try { invokedDirectly = fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { invokedDirectly = false; }
if (invokedDirectly) await main(process.argv.slice(2));
