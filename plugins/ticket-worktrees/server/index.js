// plugins/ticket-worktrees/server/index.js — the ticket-worktrees plugin's
// server entry (phase 3 increment 3.12, D2; server.js registered the "ticket"
// terminal target as core's until then). register(ctx) loads the repo maps
// (server/repos-store.js) and registers the "ticket" resolver, a type the
// manifest claims (terminalTargets) because the FE has always sent it.
//
// A ticket the workspace names starts in its git worktree in the first
// candidate repo that has one (resolveTicketDir):
//   1. the workspace's own repo (repos.json workspaces[<workspace id>]);
//   2. the ticket's team repo (repos.json teams[<OPS of OPS-462>]);
//   3. SCRIPTORIUM_TICKET_WORKTREES_REPO, else the default project dir when one
//      is set: the only candidate before 3.12, so the owner's buttons resolve
//      as before;
//   4. the workspace's base terminal dir (not a repo: no worktree listed).
// A repo with no matching worktree falls through to the next, and a repo named
// twice is listed once. None -> null, and POST /api/terminals uses the base
// dir, as it does with the plugin off (no resolver). Synchronous, as resolvers
// are; the route checks the dir against the allowed roots.
//
// Routes: GET /api/ticket-worktrees/repos -> {workspaces, teams, defaultRepo,
// readOnly}; POST /api/ticket-worktrees/repo (JSON) {workspaceId, repo} or
// {team, repo}: an absolute directory, or "" / null to clear -> the same
// shape; 400 for a bad body, 404 for an unknown workspace, 409 repos-newer
// while a newer repos.json is served read-only, each the HTTP kit's envelope
// {ok: false, code, error} (4.5b: `error` the kebab word it always was, the
// code its snake_case form, REFUSAL_CODES). A removed workspace's repo goes
// with it (workspaces.onChange).
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEAM_KEY_RE, cleanRepo, createReposStore } from "./repos-store.js";
import { ticketWorktreeDir } from "./worktrees.js";

// The Linear team key of an identifier (OPS of OPS-462), or null.
export function teamKeyOf(identifier) {
  const key = /^([A-Z][A-Z0-9]*)-\d+$/.exec(String(identifier || ""))?.[1] ?? null;
  return key && TEAM_KEY_RE.test(key) ? key : null;
}

// The default repo (candidate 3): SCRIPTORIUM_TICKET_WORKTREES_REPO (a leading
// ~ is the home dir; relative resolves against the server's cwd), else the
// default project dir as config.js reads it (DEFAULT_PROJECT_DIR:
// path.resolve(value) when set, the dir core's resolver searched); "" when
// neither is.
export function defaultRepoOf(value, { home = os.homedir() } = {}) {
  const repo = value("integrations.ticketWorktrees.repo");
  if (typeof repo === "string" && repo.trim()) {
    const text = repo.trim();
    const clean = cleanRepo(path.resolve(text === "~" || text.startsWith("~/") ? path.join(home, text.slice(1)) : text));
    if (clean) return clean;
  }
  const dir = value("paths.defaultProjectDir");
  return (typeof dir === "string" && dir && cleanRepo(path.resolve(dir))) || "";
}

// The candidate repos, in order, each once: [{repo, from}].
export function candidateRepos({ workspace, identifier, maps, defaultRepo }) {
  const out = [];
  const add = (repo, from) => {
    const clean = cleanRepo(repo);
    if (clean && !out.some((c) => c.repo === clean)) out.push({ repo: clean, from });
  };
  add(maps?.workspaces?.[workspace?.id], "workspace");
  const team = teamKeyOf(identifier);
  if (team) add(maps?.teams?.[team], "team");
  add(defaultRepo, "default");
  add(workspace?.baseTerminalDir, "base");
  return out;
}

// The "ticket" target's dir, or null: the first candidate repo with a worktree
// for a ticket the workspace names. `findDir` is worktrees.js ticketWorktreeDir.
export function resolveTicketDir({ workspace, target, maps, defaultRepo, findDir = ticketWorktreeDir }) {
  if (typeof target?.identifier !== "string") return null;
  const identifier = target.identifier.trim().toUpperCase();
  if (!identifier || !(workspace?.tickets || []).some((t) => t?.identifier === identifier)) return null;
  for (const { repo } of candidateRepos({ workspace, identifier, maps, defaultRepo })) {
    const dir = findDir(identifier, repo);
    if (dir) return dir;
  }
  return null;
}

// A refusal's `error` word (the route's and repos-store.js's) -> its code.
export const REFUSAL_CODES = Object.freeze({
  "repo-not-a-string": "repo_not_a_string",
  "repo-not-absolute": "repo_not_absolute",
  "repo-not-a-directory": "repo_not_a_directory",
  "workspace-not-found": "workspace_not_found",
  "workspaceId-or-team": "workspace_id_or_team",
  "bad-workspace": "bad_workspace",
  "bad-team": "bad_team",
  "repos-newer": "repos_newer",
});

// The envelope, its status and `error` as before; a word the table lacks
// answers invalid_request.
function refuse(res, status, error) {
  const code = Object.hasOwn(REFUSAL_CODES, error) ? REFUSAL_CODES[error] : "invalid_request";
  return res.status(status).json({ ok: false, code, error });
}

const isDirectory = (dir) => {
  try {
    return fsSync.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

export function register(ctx) {
  const defaultRepo = defaultRepoOf((key) => ctx.config.value(key));
  const store = createReposStore({
    file: ctx.statePath("repos.json"),
    log: ctx.logger,
    backupDir: path.join(ctx.services.get("core.stateDir"), "backups"),
    onStateProblem: ctx.services.get("core.stateProblems"),
  });
  store.load();

  ctx.terminals.registerTargetResolver("ticket", (workspace, target) =>
    resolveTicketDir({ workspace, target, maps: store.get(), defaultRepo }));

  ctx.workspaces.onChange((change) => {
    if (change?.removed && typeof change.id === "string") store.setWorkspace(change.id, null);
  });

  const view = () => ({ ...store.get(), defaultRepo });
  ctx.router.get("/api/ticket-worktrees/repos", (_req, res) => res.json(view()));
  ctx.router.postJson("/api/ticket-worktrees/repo", (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const repo = body.repo;
    if (repo !== null && repo !== undefined && typeof repo !== "string") {
      return refuse(res, 400, "repo-not-a-string");
    }
    const clean = typeof repo === "string" && repo.trim() ? cleanRepo(repo) : null;
    if (typeof repo === "string" && repo.trim()) {
      if (!clean) return refuse(res, 400, "repo-not-absolute");
      if (!isDirectory(clean)) return refuse(res, 400, "repo-not-a-directory");
    }
    let out;
    if (typeof body.workspaceId === "string" && body.team === undefined) {
      if (!ctx.workspaces.get(body.workspaceId)) return refuse(res, 404, "workspace-not-found");
      out = store.setWorkspace(body.workspaceId, clean);
    } else if (typeof body.team === "string" && body.workspaceId === undefined) {
      out = store.setTeam(body.team, clean);
    } else {
      return refuse(res, 400, "workspaceId-or-team");
    }
    if (!out.ok) return refuse(res, out.error === "repos-newer" ? 409 : 400, out.error);
    return res.json(view());
  });

  // The debounced-store contract: a flushing onStop AND an onFlush.
  ctx.lifecycle.onStop(() => {
    store.flush();
  });
  ctx.lifecycle.onFlush(() => {
    store.flush();
  });
}
