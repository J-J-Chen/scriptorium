#!/usr/bin/env node
// probe-ticket-worktrees.mjs — unit for the ticket-worktrees plugin (phase 3
// increment 3.12; the matcher cases came out of scripts/probe-report-config in
// 3.13):
//   * server/worktrees.js: matchWorktreesForTicket's boundaries and
//     ticketWorktreeDir over an injected git + fs;
//   * manifest.js: the enable surface and the claimed "ticket" target;
//   * server/index.js: the candidate repos (workspace, team, default, base;
//     each once), resolveTicketDir's ownership check and fall-through, over an
//     injected finder and over a real git fixture, and the dry run: fixture
//     workspaces shaped like the owner's resolve every ticket as before;
//   * server/repos-store.js: load, set, save (0700 dir, 0600 file, unknown
//     top-level keys kept), a corrupt file quarantined, a newer one read-only;
//   * register(ctx) over a fake ctx: the resolver, both routes' answers and
//     errors (each the HTTP kit's envelope {ok: false, code, error}, 4.5b:
//     `error` the word it always was, the code its snake_case form), a
//     removed workspace's repo dropped, onStop/onFlush flushing.
// The plugin off is register() never running: no resolver, so POST
// /api/terminals uses the base dir (probe-plugins-off). (Listed in the
// manifest's probes.unit.) Isolated: an rv- temp dir only; the live server is
// never touched.
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { check, finish, tmpDir as probeTmpDir } from "../../../scripts/probe-lib.mjs";
import manifest from "../manifest.js";
import { REFUSAL_CODES, candidateRepos, defaultRepoOf, register, resolveTicketDir, teamKeyOf } from "../server/index.js";
import { createReposStore } from "../server/repos-store.js";
import { matchWorktreesForTicket, ticketWorktreeDir } from "../server/worktrees.js";

const fixtureRoot = fsSync.realpathSync(probeTmpDir("ticket-worktrees-probe", { reap: true }));
let tmpSeq = 0;
function tmpDir(prefix) {
  const dir = path.join(fixtureRoot, `${prefix}${(tmpSeq += 1)}`);
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const quiet = { info() {}, log() {}, warn() {}, error() {} };

// --- worktrees.js: the matcher (pure; the subtle OPS-46 != OPS-462 boundary) ---
{
  // Fixtures in the naming styles `git worktree list` shows (several conventions).
  const trees = [
    { path: "/Users/you/src/APP", branch: "main" },
    { path: "/Users/you/src/OPS-462_widgetsvc_x", branch: "you/ops-462-widgetsvc-x" },
    { path: "/Users/you/src/APP-ops-465", branch: "you/ops-465-route" },
    { path: "/Users/you/src/APP-1073_durable", branch: "APP-1073_durable" },
    { path: "/Users/you/src/wt-ops516-v26", branch: "you/ops-516-raise-drop" },
    { path: "/Users/you/src/APP-170_x", branch: "you/app-170-x" },
  ];
  const ids = (id) => matchWorktreesForTicket(id, trees).map((t) => t.path);
  check("match: OPS-462 hits its worktree (path + branch)",
    ids("OPS-462").join() === "/Users/you/src/OPS-462_widgetsvc_x");
  check("match: OPS-46 does NOT match OPS-462 (boundary)", ids("OPS-46").length === 0);
  check("match: APP-17 does NOT match APP-170 (boundary)", ids("APP-17").length === 0);
  check("match: APP-170 hits APP-170 only", ids("APP-170").join() === "/Users/you/src/APP-170_x");
  check("match: ops-465 hits APP-ops-465 (lowercased path + branch)",
    ids("ops-465").join() === "/Users/you/src/APP-ops-465");
  check("match: OPS-516 hits via branch even when path has no separator (wt-ops516)",
    ids("OPS-516").join() === "/Users/you/src/wt-ops516-v26");
  check("match: APP-1073 hits (path basename + branch)",
    ids("APP-1073").join() === "/Users/you/src/APP-1073_durable");
  check("match: empty identifier matches nothing", ids("").length === 0);

  // ticketWorktreeDir(identifier, repoRoot): `git -C <repoRoot> worktree list`
  // through an injected exec + fs. No repo root (no SCRIPTORIUM_DEFAULT_PROJECT_DIR,
  // phase 1 increment 1.6) is no lookup at all.
  const gitCalls = [];
  const exec = (cmd, args) => {
    gitCalls.push([cmd, ...args].join(" "));
    return [
      "worktree /src/app\nHEAD 1\nbranch refs/heads/main",
      "worktree /src/ABC-7_old\nHEAD 2\nbranch refs/heads/abc-7-old",
      "worktree /src/abc-7-new\nHEAD 3\nbranch refs/heads/you/abc-7-new",
    ].join("\n\n");
  };
  const mtimes = { "/src/app": 1, "/src/ABC-7_old": 2, "/src/abc-7-new": 3 };
  const fs = {
    statSync(p) {
      if (!(p in mtimes)) throw new Error("ENOENT");
      return { isDirectory: () => true, mtimeMs: mtimes[p] };
    },
  };
  check("worktree dir: the newest worktree matching the ticket, from git -C <repoRoot>",
    ticketWorktreeDir("ABC-7", "/src/app", { exec, fs }) === "/src/abc-7-new" &&
      gitCalls.join() === "git -C /src/app worktree list --porcelain",
    JSON.stringify(gitCalls));
  gitCalls.length = 0;
  check("worktree dir: no repo root runs no git and resolves nothing",
    ticketWorktreeDir("ABC-7", "", { exec, fs }) === "" && gitCalls.length === 0, JSON.stringify(gitCalls));
}

// --- manifest.js ---------------------------------------------------------------
check("manifest: default off; the owner's REPORT_VIEWER_TICKET_WORKTREES=1 and the enabled row ask for it; macOS and Linux",
  manifest.id === "ticket-worktrees" && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.ticketWorktrees.enabled" &&
    same(manifest.enableAliases, [{ env: "REPORT_VIEWER_TICKET_WORKTREES", when: "1" }]) &&
    same(manifest.platforms, ["darwin", "linux"]) && manifest.guard === undefined,
  JSON.stringify(manifest));
check("manifest: claims the FE's \"ticket\" target; its routes, client and probe; git optional",
  same(manifest.terminalTargets, ["ticket"]) && same(manifest.routePrefixes, ["/api/ticket-worktrees"]) &&
    manifest.client?.entry === "client/index.js" && same(manifest.probes, { unit: ["ticket-worktrees"] }) &&
    same(manifest.optional, { tools: ["git"] }) && manifest.probe?.env?.REPORT_VIEWER_TICKET_WORKTREES === "1",
  JSON.stringify(manifest));

// --- candidates and resolution (injected finder) -----------------------------
{
  check("team key: OPS of OPS-462; none for a malformed identifier",
    teamKeyOf("OPS-462") === "OPS" && teamKeyOf("A2-7") === "A2" && teamKeyOf("ops-462") === null &&
      teamKeyOf("OPS") === null && teamKeyOf("") === null && teamKeyOf(null) === null);
  const rows = (map) => (key) => map[key];
  check("default repo: SCRIPTORIUM_TICKET_WORKTREES_REPO wins, else the default project dir, else none",
    defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": "/r/one", "paths.defaultProjectDir": "/r/two" })) === "/r/one" &&
      defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": " ", "paths.defaultProjectDir": "/r/two/" })) === "/r/two" &&
      defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": "", "paths.defaultProjectDir": "" })) === "" &&
      defaultRepoOf(rows({})) === "");
  check("default repo: the repo's leading ~ is the home dir; a relative one resolves against the cwd",
    defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": "~/src/app" }), { home: "/h/you" }) === "/h/you/src/app" &&
      defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": "~" }), { home: "/h/you" }) === "/h/you" &&
      defaultRepoOf(rows({ "integrations.ticketWorktrees.repo": "rel/x" })) === path.resolve("rel/x"));
  check("default repo: the default project dir as config.js reads it (path.resolve, a relative one included)",
    defaultRepoOf(rows({ "paths.defaultProjectDir": "../app" })) === path.resolve("../app"));

  const workspace = { id: "wsA", baseTerminalDir: "/r/base", tickets: [{ identifier: "OPS-7" }, { identifier: "APP-3" }] };
  const maps = { workspaces: { wsA: "/r/ws" }, teams: { OPS: "/r/ops" } };
  check("candidates: the workspace's repo, the team's, the default, then the base dir",
    same(candidateRepos({ workspace, identifier: "OPS-7", maps, defaultRepo: "/r/def" }),
      [{ repo: "/r/ws", from: "workspace" }, { repo: "/r/ops", from: "team" },
        { repo: "/r/def", from: "default" }, { repo: "/r/base", from: "base" }]));
  check("candidates: a repo named twice is listed once (its first place); a team with no repo adds none",
    same(candidateRepos({ workspace: { ...workspace, baseTerminalDir: "/r/def/" }, identifier: "APP-3",
      maps: { workspaces: { wsA: "/r/def" } }, defaultRepo: "/r/def" }), [{ repo: "/r/def", from: "workspace" }]));
  check("candidates: the owner's shape (no repos.json, base dir = the default) is the default alone, as before 3.12",
    same(candidateRepos({ workspace: { id: "wsO", baseTerminalDir: "" }, identifier: "OPS-7", maps: { workspaces: {}, teams: {} },
      defaultRepo: "/r/def" }), [{ repo: "/r/def", from: "default" }]));

  const asked = [];
  const finder = (found) => (identifier, repo) => {
    asked.push(`${identifier}@${repo}`);
    return found[repo] || "";
  };
  const resolve = (target, found, extra = {}) => {
    asked.length = 0;
    return resolveTicketDir({ workspace, target, maps, defaultRepo: "/r/def", findDir: finder(found), ...extra });
  };
  check("resolve: the first candidate with a worktree wins (the workspace's)",
    resolve({ type: "ticket", identifier: "OPS-7" }, { "/r/ws": "/w/a", "/r/ops": "/w/b" }) === "/w/a" &&
      same(asked, ["OPS-7@/r/ws"]), JSON.stringify(asked));
  check("resolve: a repo with no worktree falls through (team, then default, then base)",
    resolve({ type: "ticket", identifier: "OPS-7" }, { "/r/base": "/w/base" }) === "/w/base" &&
      same(asked, ["OPS-7@/r/ws", "OPS-7@/r/ops", "OPS-7@/r/def", "OPS-7@/r/base"]), JSON.stringify(asked));
  check("resolve: none anywhere -> null (POST /api/terminals then uses the base dir)",
    resolve({ type: "ticket", identifier: "APP-3" }, {}) === null && asked.length === 3, JSON.stringify(asked));
  check("resolve: a lower-case identifier is the workspace's ticket, upper-cased",
    resolve({ type: "ticket", identifier: " ops-7 " }, { "/r/ops": "/w/b" }) === "/w/b", JSON.stringify(asked));
  check("resolve: a ticket the workspace does not name never runs git",
    resolve({ type: "ticket", identifier: "OPS-8" }, { "/r/ws": "/w/a" }) === null && asked.length === 0);
  check("resolve: no string identifier never runs git",
    resolve({ type: "ticket" }, { "/r/ws": "/w/a" }) === null && resolve({ type: "ticket", identifier: 7 }, {}) === null &&
      asked.length === 0);
}

// --- a real git fixture ------------------------------------------------------
let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], {
  stdio: ["ignore", "pipe", "ignore"],
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" },
});
// A repo with one commit, and a worktree beside it per name given.
function gitRepo(prefix, ...trees) {
  const repo = tmpDir(prefix);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "fixture");
  return [repo, ...trees.map((name) => {
    const tree = path.join(fixtureRoot, name);
    git(repo, "worktree", "add", "-q", "-b", `fixture/${name.toLowerCase()}`, tree);
    return tree;
  })];
}
if (hasGit) {
  const [opsRepo, opsTree] = gitRepo("ops-repo-", "OPS-9_fixture");
  const [appRepo] = gitRepo("app-repo-");
  const notRepo = tmpDir("plain-");
  const workspace = { id: "wsG", baseTerminalDir: notRepo, tickets: [{ identifier: "OPS-9" }, { identifier: "OPS-10" }] };
  const resolved = resolveTicketDir({ workspace, target: { identifier: "OPS-9" },
    maps: { workspaces: { wsG: appRepo }, teams: { OPS: opsRepo } }, defaultRepo: "" });
  check("git: the team repo's worktree, after the workspace repo listed none",
    resolved && fsSync.realpathSync(resolved) === fsSync.realpathSync(opsTree), String(resolved));
  check("git: a ticket with no worktree anywhere (a plain base dir) -> null",
    resolveTicketDir({ workspace, target: { identifier: "OPS-10" },
      maps: { workspaces: { wsG: appRepo }, teams: { OPS: opsRepo } }, defaultRepo: "" }) === null);

  // The dry run (Deploy): workspaces shaped like the owner's (most with no
  // base dir, a few with one: the default repo, a dir inside it, a plain
  // folder, another repo with worktrees of its own; no repos.json), every
  // (workspace, ticket) pair through the resolver core had before 3.12 and
  // through this one: the same dir, or null, for each.
  const [mainRepo, eng1Tree, ops5Tree] = gitRepo("main-repo-", "ENG-1_fixture", "ops-5-fixture");
  const [otherRepo] = gitRepo("other-repo-", "feature-x");
  const inside = path.join(mainRepo, "docs");
  fsSync.mkdirSync(inside);
  const plain = tmpDir("folder-");
  const tickets = (...ids) => ids.map((identifier) => ({ identifier, title: "" }));
  const owners = [
    { id: "ws_one", baseTerminalDir: "", tickets: tickets("ENG-1", "ENG-2") },
    { id: "ws_two", baseTerminalDir: "", tickets: tickets("OPS-5") },
    { id: "ws_three", baseTerminalDir: mainRepo, tickets: tickets("OPS-5", "WEB-3") },
    { id: "ws_four", baseTerminalDir: inside, tickets: tickets("ENG-1") },
    { id: "ws_five", baseTerminalDir: plain, tickets: tickets("ENG-1", "WEB-3") },
    { id: "ws_six", baseTerminalDir: otherRepo, tickets: tickets("OPS-5", "WEB-3") },
    { id: "ws_seven", baseTerminalDir: "", tickets: [] },
  ];
  const before = (ws, identifier) => {
    const id = identifier.trim().toUpperCase();
    return ((ws.tickets || []).some((t) => t.identifier === id) && ticketWorktreeDir(id, mainRepo)) || null;
  };
  // The plugin's default repo comes from the config rows as the owner sets
  // them (no SCRIPTORIUM_TICKET_WORKTREES_REPO; the default project dir, here
  // relative to the cwd, as config.js accepts it).
  const defaultRepo = defaultRepoOf((key) => ({
    "integrations.ticketWorktrees.repo": "", "paths.defaultProjectDir": path.relative(process.cwd(), mainRepo),
  })[key]);
  check("dry run: the default repo derived from the owner's rows is the default project dir", defaultRepo === mainRepo,
    defaultRepo);
  const pairs = [];
  for (const ws of owners) {
    for (const identifier of [...ws.tickets.map((t) => t.identifier), "ENG-1", "ops-5"]) {
      const target = { type: "ticket", identifier };
      pairs.push({ ws: ws.id, identifier, before: before(ws, identifier),
        after: resolveTicketDir({ workspace: ws, target, maps: { workspaces: {}, teams: {} }, defaultRepo }) });
    }
  }
  const differ = pairs.filter((p) => p.before !== p.after);
  const real = (dir) => (dir ? fsSync.realpathSync(dir) : dir);
  const opened = new Set(pairs.map((p) => real(p.after)).filter(Boolean));
  check("dry run: every owner-shaped (workspace, ticket) pair resolves as before 3.12",
    differ.length === 0 && pairs.length === 24, JSON.stringify({ differ, pairs: pairs.length }));
  check("dry run: not vacuous (both fixture worktrees opened, and some pairs fall back to the base dir)",
    opened.has(real(eng1Tree)) && opened.has(real(ops5Tree)) && pairs.some((p) => p.after === null),
    JSON.stringify([...opened]));
} else {
  console.log("  (skip) git fixture: no git on PATH");
}

// --- repos-store.js ------------------------------------------------------------
{
  const dir = tmpDir("store-");
  const file = path.join(dir, "plugins", "ticket-worktrees", "repos.json");
  const problems = [];
  const store = createReposStore({ file, log: quiet, backupDir: path.join(dir, "backups"),
    onStateProblem: (p) => problems.push(p), debounceMs: 5 });
  store.load();
  check("store: a missing file loads empty and writable",
    same(store.get(), { workspaces: {}, teams: {}, readOnly: false }) && !fsSync.existsSync(file));
  const answers = [
    store.setWorkspace("wsA", "/r/ws/"),
    store.setWorkspace("wsA", "/r/ws"),
    store.setTeam("OPS", " /r/ops "),
    store.setWorkspace("wsB", "relative/x"),
    store.setWorkspace("../x", "/r/x"),
    store.setTeam("ops", "/r/x"),
    store.setWorkspace("wsC", ""),
  ];
  check("store: set normalizes, reports changed, refuses a relative repo, a bad id or key, and clearing a missing entry is no change",
    same(answers, [{ ok: true, changed: true }, { ok: true, changed: false }, { ok: true, changed: true },
      { ok: false, error: "repo-not-absolute" }, { ok: false, error: "bad-workspace" }, { ok: false, error: "bad-team" },
      { ok: true, changed: false }]) &&
      same(store.get(), { workspaces: { wsA: "/r/ws" }, teams: { OPS: "/r/ops" }, readOnly: false }),
    JSON.stringify({ answers, get: store.get() }));
  check("store: get() is a frozen copy", Object.isFrozen(store.get()) && Object.isFrozen(store.get().workspaces));
  store.flush();
  const onDisk = JSON.parse(fsSync.readFileSync(file, "utf8"));
  check("store: flush writes {version 1, workspaces, teams}, the dir 0700, the file 0600",
    same(onDisk, { version: 1, workspaces: { wsA: "/r/ws" }, teams: { OPS: "/r/ops" } }) &&
      (fsSync.statSync(path.dirname(file)).mode & 0o777) === 0o700 && (fsSync.statSync(file).mode & 0o777) === 0o600,
    JSON.stringify(onDisk));

  fsSync.writeFileSync(file, JSON.stringify({ version: 1, note: "kept", workspaces: { wsA: "/r/ws", "bad id": "/r/x", wsR: "rel" },
    teams: { OPS: "/r/ops" } }));
  const again = createReposStore({ file, log: quiet, backupDir: path.join(dir, "backups"), debounceMs: 5 });
  again.load();
  again.setTeam("OPS", null);
  again.flush();
  check("store: a reload drops bad entries, a clear removes the key, an unknown top-level key is kept",
    same(JSON.parse(fsSync.readFileSync(file, "utf8")), { version: 1, note: "kept", workspaces: { wsA: "/r/ws" }, teams: {} }),
    fsSync.readFileSync(file, "utf8"));

  fsSync.writeFileSync(file, "{not json");
  const corrupt = createReposStore({ file, log: quiet, backupDir: path.join(dir, "backups"),
    onStateProblem: (p) => problems.push(p), debounceMs: 5 });
  corrupt.load();
  const aside = fsSync.readdirSync(path.dirname(file)).filter((name) => name.startsWith("repos.json.corrupt-"));
  check("store: a corrupt file is quarantined (moved aside, a state problem) and loads empty",
    aside.length === 1 && problems.some((p) => p?.name === "ticket-worktrees-repos") &&
      same(corrupt.get(), { workspaces: {}, teams: {}, readOnly: false }),
    JSON.stringify({ aside, problems }));

  const newer = JSON.stringify({ version: 2, workspaces: { wsA: "/r/ws" }, teams: {} });
  fsSync.writeFileSync(file, newer);
  const ro = createReposStore({ file, log: quiet, backupDir: path.join(dir, "backups"), debounceMs: 5 });
  ro.load();
  const refused = ro.setWorkspace("wsB", "/r/b");
  ro.flush();
  check("store: a newer file is served read-only: its repos read, a set refused (repos-newer), never written",
    ro.get().readOnly === true && ro.get().workspaces.wsA === "/r/ws" && same(refused, { ok: false, error: "repos-newer" }) &&
      ro.get().workspaces.wsB === undefined && fsSync.readFileSync(file, "utf8") === newer,
    JSON.stringify({ get: ro.get(), refused }));
}

// --- register(ctx) over a fake ctx ---------------------------------------------
{
  const stateDir = tmpDir("state-");
  // A repo holding OPS-7's worktree when git is there; a plain dir otherwise.
  const [repoDir, ops7Tree] = hasGit ? gitRepo("repo-", "OPS-7_fixture") : [tmpDir("repo-"), null];
  const routes = { get: new Map(), post: new Map() };
  const hooks = { change: [], stop: [], flush: [] };
  const resolvers = new Map();
  const workspaces = new Map([["wsA", { id: "wsA", tickets: [{ identifier: "OPS-7" }] }]]);
  const ctx = {
    config: { value: (key) => ({ "integrations.ticketWorktrees.repo": "", "paths.defaultProjectDir": "/r/def" })[key] },
    logger: quiet,
    statePath: (name) => path.join(stateDir, "plugins", "ticket-worktrees", name),
    services: { get: (name) => (name === "core.stateDir" ? stateDir : name === "core.stateProblems" ? () => {} : undefined) },
    terminals: { registerTargetResolver: (type, fn) => resolvers.set(type, fn) },
    workspaces: { onChange: (fn) => hooks.change.push(fn), get: (id) => workspaces.get(id) || null },
    router: {
      get: (route, fn) => routes.get.set(route, fn),
      postJson: (route, fn) => routes.post.set(route, fn),
    },
    lifecycle: { onStop: (fn) => hooks.stop.push(fn), onFlush: (fn) => hooks.flush.push(fn) },
  };
  register(ctx);
  check("register: the \"ticket\" resolver, GET repos, POST repo, one onChange, one onStop and one onFlush",
    same([...resolvers.keys()], ["ticket"]) && same([...routes.get.keys()], ["/api/ticket-worktrees/repos"]) &&
      same([...routes.post.keys()], ["/api/ticket-worktrees/repo"]) && hooks.change.length === 1 &&
      hooks.stop.length === 1 && hooks.flush.length === 1);

  const call = (fn, body) => {
    const out = { status: 200, body: null };
    const res = { status(code) { out.status = code; return res; }, json(value) { out.body = value; return res; } };
    fn({ body }, res);
    return out;
  };
  const post = (body) => call(routes.post.get("/api/ticket-worktrees/repo"), body);
  check("GET repos: empty maps, writable, the default repo named",
    same(call(routes.get.get("/api/ticket-worktrees/repos")).body,
      { workspaces: {}, teams: {}, readOnly: false, defaultRepo: "/r/def" }));
  const set = post({ workspaceId: "wsA", repo: repoDir });
  check("POST repo: a workspace's directory is stored and the new view answered",
    set.status === 200 && same(set.body.workspaces, { wsA: repoDir }), JSON.stringify(set));
  const team = post({ team: "OPS", repo: repoDir });
  check("POST repo: a team's directory is stored", team.status === 200 && same(team.body.teams, { OPS: repoDir }));
  const refusals = [
    post({ workspaceId: "wsA", repo: 7 }),
    post({ workspaceId: "wsA", repo: "relative/dir" }),
    post({ workspaceId: "wsA", repo: path.join(repoDir, "missing") }),
    post({ workspaceId: "wsZ", repo: repoDir }),
    post({ workspaceId: "wsA", team: "OPS", repo: repoDir }),
    post({ repo: repoDir }),
    post({ team: "ops", repo: repoDir }),
    post(null),
  ];
  const errors = refusals.map((r) => [r.status, r.body?.error]);
  check("POST repo: errors (not a string, relative, not a directory, unknown workspace, both or neither key, a bad team, no body)",
    same(errors, [[400, "repo-not-a-string"], [400, "repo-not-absolute"], [400, "repo-not-a-directory"],
      [404, "workspace-not-found"], [400, "workspaceId-or-team"], [400, "workspaceId-or-team"], [400, "bad-team"],
      [400, "workspaceId-or-team"]]), JSON.stringify(errors));
  const envelopes = refusals.map((r) => r.body);
  check("POST repo: each refusal is the envelope {ok: false, code, error}, the code the word's snake_case form (4.5b)",
    same(envelopes.map((body) => Object.keys(body)), envelopes.map(() => ["ok", "code", "error"])) &&
      same(envelopes.map((body) => [body.ok, body.code]), [[false, "repo_not_a_string"], [false, "repo_not_absolute"],
        [false, "repo_not_a_directory"], [false, "workspace_not_found"], [false, "workspace_id_or_team"], [false, "workspace_id_or_team"],
        [false, "bad_team"], [false, "workspace_id_or_team"]]), JSON.stringify(envelopes));
  check("POST repo: every refusal word repos-store.js answers has its code (repos-newer is the 409's)",
    ["repo-not-absolute", "bad-workspace", "bad-team", "repos-newer"].every((word) => /^[a-z][a-z0-9_]*$/.test(REFUSAL_CODES[word] || "")) &&
      REFUSAL_CODES["repos-newer"] === "repos_newer", JSON.stringify(REFUSAL_CODES));
  const dir = resolvers.get("ticket")(workspaces.get("wsA"), { type: "ticket", identifier: "OPS-7" });
  check("resolver: the stored workspace repo's worktree for the ticket",
    hasGit ? fsSync.realpathSync(dir || "/") === fsSync.realpathSync(ops7Tree) : dir === null, String(dir));

  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces.get("wsA") });
  const kept = call(routes.get.get("/api/ticket-worktrees/repos")).body.workspaces;
  hooks.change[0]({ id: "wsA", removed: true });
  const dropped = call(routes.get.get("/api/ticket-worktrees/repos")).body.workspaces;
  check("onChange: an edit keeps the workspace's repo; a removal drops it",
    same(kept, { wsA: repoDir }) && same(dropped, {}), JSON.stringify({ kept, dropped }));
  const cleared = post({ team: "OPS", repo: "" });
  check("POST repo: \"\" clears a team's repo", cleared.status === 200 && same(cleared.body.teams, {}));
  post({ team: "APP", repo: repoDir });
  const file = ctx.statePath("repos.json");
  hooks.stop[0]();
  const afterStop = JSON.parse(fsSync.readFileSync(file, "utf8"));
  post({ team: "OPS", repo: repoDir });
  hooks.flush[0]();
  const afterFlush = JSON.parse(fsSync.readFileSync(file, "utf8"));
  check("lifecycle: onStop and onFlush each write the pending repos now",
    same(afterStop.teams, { APP: repoDir }) && same(afterFlush.teams, { APP: repoDir, OPS: repoDir }),
    JSON.stringify({ afterStop, afterFlush }));
}

fsSync.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-ticket-worktrees");
