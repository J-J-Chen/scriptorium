// plugins/ticket-worktrees/server/repos-store.js — the ticket repo maps (phase 3
// increment 3.12, D2): STATE_DIR/plugins/ticket-worktrees/repos.json,
// {version: 1, workspaces: {<workspace id>: <repo>}, teams: {<team key>:
// <repo>}}, each repo an absolute path. Not workspace-store fields: a rollback's
// normalizeWorkspace would drop them; a rollback ignores this file.
//
// createReposStore({file, log, onStateProblem, backupDir, debounceMs})
//   -> {load, get, setWorkspace, setTeam, flush}
//   load()                 once, through state-files.js (row
//                          ticket-worktrees-repos: a corrupt file is
//                          quarantined, a newer one served and never written);
//   get()                  a frozen copy {workspaces, teams, readOnly};
//   setWorkspace(id, repo) / setTeam(key, repo)  a repo (absolute; null or ""
//                          clears) -> {ok, changed} or {ok: false, error};
//   flush()                the pending save now.
// Writes go through atomic-json.js by a debounced saver whose save() is
// synchronous, catches its own errors and returns true/false (false re-arms
// the retry); the directory is made 0700 on the first write.
import fsSync from "node:fs";
import path from "node:path";
import { createDebouncedSaver, isPlainObject, loadStateFile, stateFileRow, writeAtomicJson } from "../../../plugin-sdk.js";

const ROW = stateFileRow("ticket-worktrees-repos");
// A Linear team key: the identifier's prefix (OPS in OPS-462).
export const TEAM_KEY_RE = /^[A-Z][A-Z0-9]{0,19}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const REPO_MAX = 4096;

// A repo as stored: an absolute path, normalized, or null.
export function cleanRepo(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > REPO_MAX || text.includes("\0") || !path.isAbsolute(text)) return null;
  return path.resolve(text);
}

function cleanMap(map, keyOk) {
  const out = {};
  if (!isPlainObject(map)) return out;
  for (const [key, value] of Object.entries(map)) {
    const repo = cleanRepo(value);
    if (keyOk(key) && repo) out[key] = repo;
  }
  return out;
}

const validate = (data) => isPlainObject(data)
  && (data.workspaces === undefined || isPlainObject(data.workspaces))
  && (data.teams === undefined || isPlainObject(data.teams));

export function createReposStore({ file, log = console, onStateProblem, backupDir, debounceMs = 250 } = {}) {
  let workspaces = {};
  let teams = {};
  let rawTop = {};
  let readOnly = false;

  function load() {
    const loaded = loadStateFile(file, {
      name: ROW.name, version: ROW.version, newerMode: ROW.newer, validate,
      defaults: () => null, backupDir, log,
      onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
    });
    readOnly = loaded.status === "newer";
    const data = isPlainObject(loaded.data) ? loaded.data : {};
    rawTop = { ...data };
    workspaces = cleanMap(data.workspaces, (id) => WORKSPACE_ID_RE.test(id));
    teams = cleanMap(data.teams, (key) => TEAM_KEY_RE.test(key));
  }

  function save() {
    if (readOnly) return true;
    try {
      fsSync.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeAtomicJson(file, { ...rawTop, version: ROW.version, workspaces, teams }, { mode: 0o600 });
      return true;
    } catch (error) {
      log.warn?.(`[ticket-worktrees] repos.json save failed: ${error?.code || error?.message || error}`);
      return false;
    }
  }
  const saver = createDebouncedSaver({ save, debounceMs, log, label: "ticket-worktrees repos" });

  function set(map, key, value) {
    const text = typeof value === "string" ? value.trim() : value;
    const clear = text === null || text === undefined || text === "";
    const repo = clear ? null : cleanRepo(text);
    if (!clear && !repo) return { ok: false, error: "repo-not-absolute" };
    if (clear ? !Object.hasOwn(map, key) : map[key] === repo) return { ok: true, changed: false };
    // A newer file is served and never written (its STATE_FILES row: readOnly).
    if (readOnly) return { ok: false, error: "repos-newer" };
    if (clear) delete map[key];
    else map[key] = repo;
    saver.saveSoon();
    return { ok: true, changed: true };
  }

  return {
    load,
    get: () => Object.freeze({
      workspaces: Object.freeze({ ...workspaces }), teams: Object.freeze({ ...teams }), readOnly,
    }),
    setWorkspace(id, repo) {
      if (typeof id !== "string" || !WORKSPACE_ID_RE.test(id)) return { ok: false, error: "bad-workspace" };
      return set(workspaces, id, repo);
    },
    setTeam(key, repo) {
      if (typeof key !== "string" || !TEAM_KEY_RE.test(key)) return { ok: false, error: "bad-team" };
      return set(teams, key, repo);
    },
    flush: () => saver.flush(),
  };
}
