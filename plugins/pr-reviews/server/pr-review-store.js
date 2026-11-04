// Durable review settings, preferences, tracked pull requests and run records.
// Terminal transcripts remain owned by the terminal host; this file stores only
// enough metadata to rebuild the Reviews queue and reopen sessions.
//
// The file loads through state-files.js (phase 2 increment 2.2b, STATE_FILES
// row `pr-reviews`, minVersion 1). Moved aside with a card: something that
// isn't a regular file, unparseable JSON, a missing version, and data restore
// can't repair (no settings object or runs list, an invalid or duplicate run,
// an invalid known setting). A newer version's file is served read-only: a
// change updates memory and is never written. A file over the read limit, or
// one that can't be stat'ed or read (EACCES/EPERM/EIO included), keeps the
// store in memory only, the file untouched; one it can read but not tighten
// to 0600 loads with a warning.
//
// Rollback contract (pr-reviews.json stays `version: 1`): from 2.2b this store
// keeps the unknown top-level sections, settings keys, preference keys and
// verdict kinds a newer version wrote (written back, never served: getSettings
// and getPreferences answer known keys only). Servers before 2.2b, back to the
// pre-redesign one (the probe's ROLLBACK_REF), require version 1, validate
// `settings` against the strict SETTINGS_KEYS (an unknown key quarantines the
// whole file) and each run's id/identityKey/prKey, and drop unknown top-level
// keys. So every new datum still lives in a NEW top-level section
// (`preferences`, `tracked`, `skipped`, `migrations`) or as additive run
// fields, never a new settings key, and a run's `state` keeps ONLY the legacy
// enum (legacyRunState maps the derived lifecycle onto it). The sections are
// normalized independently: a malformed one falls back to its defaults with a
// log line, never a quarantine of the whole file.
import fsSync from "node:fs";
import path from "node:path";
import { chmodPrivate, loadStateFile, quarantineStateFile, stateFileRow, writeAtomicJson } from "../../../plugin-sdk.js";

export const DEFAULT_PR_REVIEW_PROMPT = [
  "Please review this pr: {PR URL}",
  "Just review for now, dont post anything yet",
  "Start by questioning the premise: is the problem real, does the pr actually do what its description (or linked ticket, if there is one) says, is it the right fix at the right layer or just patching a symptom, could something simpler or already in the codebase do it.",
  "If the premise holds, say so in one line, not point by point, and move on. Thats not a finding, dont invent objections. If it doesnt, make that the first finding and back it with something concrete (code that already does this, a description that asks for something else, a bug path that cant actually be hit), not taste.",
  "List findings most severe first, no findings is a fine answer. Write each one so it makes sense to the pr author on its own, point to the file:line where there is one, and also say:",
  "- Likelihood: how likely it is to actually happen (high / medium / low), and what has to be true for it to happen",
  "- Impact: what goes wrong if it does happen, who or what it affects, and how bad that is",
  "Questions for me or anything you couldnt confirm go in a short note after the findings, not in them.",
].join("\n");
// Earlier defaults. Every save persists the whole settings object, so a saved
// prompt equal to one of these is a default nobody changed: it loads as the
// current default. Any other saved prompt is the user's and loads as saved.
const PREVIOUS_DEFAULT_PR_REVIEW_PROMPTS = new Set([
  "Please review this pr: {PR URL}\nJust review for now, dont post anything yet",
  [
    "Please review this pr: {PR URL}",
    "Just review for now, dont post anything yet",
    "For each finding, also say:",
    "- Likelihood: how likely it is to actually happen (high / medium / low), and what has to be true for it to happen",
    "- Impact: what goes wrong if it does happen, who or what it affects, and how bad that is",
  ].join("\n"),
]);
export const DEFAULT_VERDICT_PHRASES = Object.freeze({
  approve: "approve without comment",
  approveWithFindings: "approve the pr and put the findings in the body. only the findings, no summary.",
  postFindings: "post the findings to the pr as a review. only the findings, no summary. dont approve or ask for changes",
  reReview: "please check the latest changes and review them. just review, dont post",
});
export const DEFAULT_ADD_ONS = Object.freeze([
  { id: "linear", label: "compare to the Linear ticket", text: "compare to the Linear ticket" },
  { id: "stack", label: "review the stack as a unit", text: "review the stack as a unit" },
  { id: "light", label: "light touch", text: "light touch" },
].map((addOn) => Object.freeze(addOn)));
// Add-ons an earlier default list carried that the default prompt now asks for
// itself. While that prompt is in effect an unedited one loads dropped, so an
// untouched setup never asks twice; an edited one, or any beside a customized
// prompt, loads as saved.
const RETIRED_DEFAULT_ADD_ONS = [
  { id: "premise", label: "question the premise", text: "question the premise" },
];

// pr-reviews.json: its name, version and newer mode come from the STATE_FILES
// row. A bump needs a loadStateFile migration (there is none yet; the file's
// own `migrations` section is the service's record markers, a different thing).
const STATE_ROW = stateFileRow("pr-reviews");
// The top-level keys this version writes; any other is a newer version's and is
// written back where it was read.
const FILE_KEYS = ["version", "settings", "preferences", "tracked", "skipped", "migrations", "runs"];
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_RUN_BYTES = 64 * 1024;
const MAX_TRACKED_ENTRY_BYTES = 16 * 1024;
const MAX_TRACKED_PER_IDENTITY = 200;
const MAX_SKIPPED_PER_IDENTITY = 500;
const MAX_ADD_ONS = 12;
const SETTINGS_KEYS = new Set(["provider", "model", "effort", "prompt", "includeTeams", "repositories"]);
const PREFERENCE_KEYS = new Set(["verdictPhrases", "addOns"]);
const VERDICT_KINDS = Object.keys(DEFAULT_VERDICT_PHRASES);
const VERDICT_KIND_SET = new Set(VERDICT_KINDS);
const FINISHED_STATES = new Set(["completed", "finished", "ready", "review-ready", "failed", "cancelled", "closed", "archived", "interrupted"]);
// The persisted run `state` enum the previous server understands. Writing any
// other value would make a rolled-back server mis-project the run.
const LEGACY_RUN_STATES = new Set(["preparing", "running", "waiting", "finished", "failed", "interrupted"]);
const LEGACY_STATE_FOR = {
  launching: "running", reviewing: "running", asking: "running", posting: "running",
  ready: "finished", "posting-late": "finished", matched: "finished", acked: "finished", posted: "finished", disagrees: "finished",
  gone: "interrupted", "codex-exited": "interrupted", closed: "interrupted", "didnt-start": "failed",
};
// Bounded run sub-arrays (newest kept) so a long-lived session stays inside the
// 64 KiB per-run cap.
const RUN_ARRAY_CAPS = { turns: 50, verdictHistory: 20, previousTerminalIds: 20, clientRequests: 20 };
const TRACKED_TIME_FIELDS = ["firstRequestedAt", "lastRequestedAt", "lastCheckedAt", "requestedAt", "detailAt", "reviewsCheckedAt", "ignoredAt", "requestLapsedAt"];
const REPOSITORY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;
const PR_KEY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}#[1-9]\d{0,9}$/;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const ADD_ON_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MIGRATION_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function invalid(message, code = "invalid_settings", status = 400, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

function invalidField(field, message) { return invalid(message, "invalid_settings", 400, { field }); }

function object(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

// A plain object's entries whose key is in `keys` (knownOf) or not (unknownOf);
// {} for anything else.
function knownOf(value, keys) {
  return object(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => keys.has(key))) : {};
}

function unknownOf(value, keys) {
  return object(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => !keys.has(key))) : {};
}

function validTime(value) {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function plainKey(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !CONTROL_CHARS.test(value);
}

// A verdict/re-review phrase or add-on text: one line of 1..max characters with
// no C0 control character or DEL, so it can never break out of the bracketed
// paste it is typed into (ESC, \r and \n are all rejected). Returns it trimmed.
export function validatePhrase(value, { max = 500, field = "phrase" } = {}) {
  if (typeof value !== "string" || !value.trim()) throw invalidField(field, "Enter some text.");
  if (CONTROL_CHARS.test(value)) throw invalidField(field, "Use a single line without control characters.");
  const phrase = value.trim();
  if (phrase.length > max) throw invalidField(field, `Keep it within ${max} characters.`);
  return phrase;
}

// Map a derived RunView state onto the legacy persisted `state` enum. A legacy
// value passes through; anything unknown reads as interrupted.
export function legacyRunState(derivedState) {
  if (LEGACY_RUN_STATES.has(derivedState)) return derivedState;
  return LEGACY_STATE_FOR[derivedState] ?? "interrupted";
}

function normalizeRepositories(value) {
  if (!Array.isArray(value) || value.length > 100) throw invalidField("repositories", "Configure up to 100 repository locations.");
  const result = new Map();
  value.forEach((entry, index) => {
    if (!object(entry) || typeof entry.repository !== "string" || !REPOSITORY.test(entry.repository) || [".", ".."].includes(entry.repository.split("/")[1])) {
      throw invalidField(`repositories.${index}.repository`, "Each repository must use owner/repository.");
    }
    if (typeof entry.path !== "string" || entry.path.length > 4096 || !path.isAbsolute(entry.path) || CONTROL_CHARS.test(entry.path)) {
      throw invalidField(`repositories.${index}.path`, "Each repository location must be an absolute local path.");
    }
    const repository = entry.repository.toLowerCase();
    if (result.has(repository)) throw invalidField(`repositories.${index}.repository`, `Repository ${repository} has more than one location.`);
    result.set(repository, { repository, path: path.normalize(entry.path) });
  });
  return [...result.values()];
}

function validateSettings(value) {
  if (!object(value)) throw invalidField("settings", "Unrecognized review settings.");
  const unknown = Object.keys(value).find((key) => !SETTINGS_KEYS.has(key));
  if (unknown) throw invalidField(unknown, "Unrecognized review settings.");
  if (!["codex", "claude", "cursor"].includes(value.provider)) throw invalidField("provider", "Choose Codex, Claude, or Cursor as the review agent.");
  if (typeof value.model !== "string" || (value.model && !/^[a-z\d][a-z\d._:/-]{0,127}$/i.test(value.model))) throw invalidField("model", "The model must be a model identifier, or blank for the CLI default.");
  if (typeof value.effort !== "string" || (value.effort && !/^[a-z\d][a-z\d_-]{0,31}$/i.test(value.effort))) throw invalidField("effort", "The reasoning effort must be an identifier, or blank for the CLI default.");
  if (typeof value.prompt !== "string" || !value.prompt.trim() || Buffer.byteLength(value.prompt) > 16 * 1024 || value.prompt.includes("\0")) throw invalidField("prompt", "The review prompt must contain text and fit within 16 KiB.");
  if (typeof value.includeTeams !== "boolean") throw invalidField("includeTeams", "Include team requests must be true or false.");
  return { provider: value.provider, model: value.model, effort: value.effort, prompt: value.prompt, includeTeams: value.includeTeams, repositories: normalizeRepositories(value.repositories) };
}

function slug(label) {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "add-on";
}

// ≤12 add-ons; label 1..60, text 1..500 (defaults to the label); an absent id
// is minted from the label and suffixed until unique.
function normalizeAddOns(value) {
  if (!Array.isArray(value) || value.length > MAX_ADD_ONS) throw invalidField("addOns", `Configure up to ${MAX_ADD_ONS} add-ons.`);
  const drafts = value.map((entry, index) => {
    if (!object(entry)) throw invalidField(`addOns.${index}.label`, "Each add-on needs a label.");
    const label = validatePhrase(entry.label, { max: 60, field: `addOns.${index}.label` });
    const text = entry.text === undefined || entry.text === null ? label : validatePhrase(entry.text, { field: `addOns.${index}.text` });
    if (entry.id !== undefined && entry.id !== null && (typeof entry.id !== "string" || !ADD_ON_ID.test(entry.id))) throw invalidField(`addOns.${index}.id`, "Add-on ids use lowercase letters, digits and dashes.");
    return { id: entry.id ?? null, label, text };
  });
  const taken = new Set();
  for (const draft of drafts) {
    if (!draft.id) continue;
    if (taken.has(draft.id)) throw invalidField("addOns", `Add-on ${draft.id} appears more than once.`);
    taken.add(draft.id);
  }
  for (const draft of drafts) {
    if (draft.id) continue;
    const base = slug(draft.label);
    let id = base;
    for (let n = 2; taken.has(id); n += 1) id = `${base.slice(0, 40 - String(n).length - 1)}-${n}`;
    taken.add(id);
    draft.id = id;
  }
  return drafts;
}

function defaultPreferences() {
  return { verdictPhrases: { ...DEFAULT_VERDICT_PHRASES }, addOns: DEFAULT_ADD_ONS.map((addOn) => ({ ...addOn })) };
}

function mergedPreferences(current, patch) {
  if (!object(patch)) throw invalidField("preferences", "Review preferences must be an object.");
  const unknown = Object.keys(patch).find((key) => !PREFERENCE_KEYS.has(key));
  if (unknown) throw invalidField(unknown, "Unrecognized review preferences.");
  const verdictPhrases = { ...current.verdictPhrases };
  if (Object.hasOwn(patch, "verdictPhrases")) {
    if (!object(patch.verdictPhrases)) throw invalidField("verdictPhrases", "Verdict phrases must be an object.");
    for (const [kind, phrase] of Object.entries(patch.verdictPhrases)) {
      if (!VERDICT_KINDS.includes(kind)) throw invalidField(`verdictPhrases.${kind}`, "Unrecognized verdict.");
      verdictPhrases[kind] = validatePhrase(phrase, { field: `verdictPhrases.${kind}` });
    }
  }
  const addOns = Object.hasOwn(patch, "addOns") ? normalizeAddOns(patch.addOns) : current.addOns;
  return { verdictPhrases, addOns };
}

// Load-time: keep each valid phrase, default the rest; an invalid add-on list
// falls back to the defaults as a whole.
function loadedPreferences(value, log) {
  const preferences = defaultPreferences();
  if (value === undefined) return preferences;
  if (!object(value)) { log.warn?.("review preferences were malformed; using defaults"); return preferences; }
  for (const kind of VERDICT_KINDS) {
    const phrase = value.verdictPhrases?.[kind];
    if (phrase === undefined) continue;
    try { preferences.verdictPhrases[kind] = validatePhrase(phrase); } catch { log.warn?.(`review verdict phrase ${kind} was invalid; using the default`); }
  }
  if (value.addOns !== undefined) {
    try { preferences.addOns = normalizeAddOns(value.addOns); } catch { log.warn?.("review add-ons were invalid; using the defaults"); }
  }
  return preferences;
}

// A tracked entry is free-form (bounded) so the service can add bookkeeping;
// the well-known fields are typed and an invalid one reads as null/0.
function normalizeTrackedEntry(value) {
  if (!object(value)) return null;
  let encoded;
  try { encoded = JSON.stringify(value); } catch { return null; }
  if (Buffer.byteLength(encoded) > MAX_TRACKED_ENTRY_BYTES) return null;
  const entry = JSON.parse(encoded);
  for (const field of TRACKED_TIME_FIELDS) {
    if (Object.hasOwn(entry, field) && entry[field] !== null && !validTime(entry[field])) entry[field] = null;
  }
  if (Object.hasOwn(entry, "absentPolls")) entry.absentPolls = Number.isSafeInteger(entry.absentPolls) && entry.absentPolls >= 0 ? Math.min(entry.absentPolls, 1000) : 0;
  if (Object.hasOwn(entry, "requestedBy") && entry.requestedBy !== null && !(typeof entry.requestedBy === "string" && LOGIN.test(entry.requestedBy))) entry.requestedBy = null;
  if (Object.hasOwn(entry, "pull") && entry.pull !== null && !object(entry.pull)) entry.pull = null;
  if (Object.hasOwn(entry, "myReview") && entry.myReview !== null && !object(entry.myReview)) entry.myReview = null;
  if (Object.hasOwn(entry, "approvals")) entry.approvals = approvalsOf(entry.approvals);
  delete entry.botApproved; // the old single-bot flag; approvals replaced it
  return entry;
}

// Other reviewers' approvals ([{login, commitId}], newest first); bot logins
// ("name[bot]") fall outside LOGIN, so only the length is checked.
function approvalsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((approval) => object(approval) && typeof approval.login === "string" && approval.login.length > 0 && approval.login.length <= 100)
    .slice(0, 20)
    .map((approval) => ({ login: approval.login, commitId: typeof approval.commitId === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(approval.commitId) ? approval.commitId : null }));
}

function timeOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
}

function loadedTracked(value, log) {
  if (value === undefined) return {};
  if (!object(value)) { log.warn?.("tracked review requests were malformed; starting empty"); return {}; }
  const tracked = {};
  for (const [identityKey, entries] of Object.entries(value)) {
    if (!plainKey(identityKey) || !object(entries)) continue;
    const kept = {};
    for (const [prKey, raw] of Object.entries(entries)) {
      const entry = PR_KEY.test(prKey) ? normalizeTrackedEntry(raw) : null;
      if (entry) kept[prKey] = entry;
    }
    tracked[identityKey] = kept;
  }
  return tracked;
}

function loadedSkipped(value, log) {
  if (value === undefined) return {};
  if (!object(value)) { log.warn?.("skipped reviews were malformed; starting empty"); return {}; }
  const skipped = {};
  for (const [identityKey, entries] of Object.entries(value)) {
    if (!plainKey(identityKey) || !object(entries)) continue;
    skipped[identityKey] = Object.fromEntries(Object.entries(entries).filter(([prKey, at]) => PR_KEY.test(prKey) && validTime(at)));
  }
  return skipped;
}

function loadedMigrations(value, log) {
  if (value === undefined) return {};
  if (!object(value)) { log.warn?.("review migration markers were malformed; starting empty"); return {}; }
  return Object.fromEntries(Object.entries(value).filter(([name, at]) => MIGRATION_NAME.test(name) && validTime(at)));
}

function cappedRun(value) {
  if (!object(value)) return value;
  let run = value;
  for (const [key, cap] of Object.entries(RUN_ARRAY_CAPS)) {
    if (Array.isArray(run[key]) && run[key].length > cap) run = { ...run, [key]: run[key].slice(-cap) };
  }
  return run;
}

function validatedRun(value) {
  value = cappedRun(value);
  if (!object(value) || typeof value.id !== "string" || !/^[a-z\d][a-z\d_.:-]{0,159}$/i.test(value.id)) throw invalid("A review run requires a valid id.", "invalid_run");
  if (typeof value.identityKey !== "string" || !value.identityKey || value.identityKey.length > 200 || /[\x00-\x1f]/.test(value.identityKey)) throw invalid("A review run requires an account identity.", "invalid_run");
  if (typeof value.prKey !== "string" || !value.prKey || value.prKey.length > 200 || /[\x00-\x1f]/.test(value.prKey)) throw invalid("A review run requires a pull request key.", "invalid_run");
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw invalid("The review run must be JSON data.", "invalid_run"); }
  if (Buffer.byteLength(encoded) > MAX_RUN_BYTES) throw invalid("The review run metadata is too large.", "invalid_run");
  return JSON.parse(encoded);
}

function runTime(run) {
  const time = typeof run.createdAt === "number" ? run.createdAt : Date.parse(run.createdAt);
  return Number.isFinite(time) ? time : 0;
}

function newerRun(a, b) { return runTime(a) - runTime(b) || a.id.localeCompare(b.id); }

// The current run of each (account, pull request): the newest one that no
// later run superseded.
function currentRunIndex(runs) {
  const index = new Map();
  for (const run of runs) {
    if (run.supersededBy) continue;
    const key = `${run.identityKey}\n${run.prKey}`;
    const best = index.get(key);
    if (!best || newerRun(run, best) > 0) index.set(key, run);
  }
  return index;
}

// History cap: never evict a run whose terminal is live, the current run of a
// tracked pull request, or a legacy-active session; superseded runs go first,
// then closed ones, then other finished runs — oldest first within each tier.
function pruneRuns(runs, maxRuns, tracked = {}, isTerminalLive = () => false) {
  if (runs.length <= maxRuns) return runs;
  const current = new Set([...currentRunIndex(runs).values()].map((run) => run.id));
  const live = (run) => {
    try { return Boolean(run.terminalId) && isTerminalLive(run.terminalId) === true; } catch { return true; }
  };
  const tier = (run) => {
    if (live(run) || (current.has(run.id) && tracked[run.identityKey]?.[run.prKey])) return null;
    if (run.supersededBy) return 0;
    if (run.phase === "closed") return 1;
    return FINISHED_STATES.has(run.state ?? run.status) ? 2 : null;
  };
  const eligible = runs.map((run) => ({ run, tier: tier(run) })).filter((item) => item.tier !== null)
    .sort((a, b) => a.tier - b.tier || runTime(a.run) - runTime(b.run));
  const removed = new Set(eligible.slice(0, Math.max(0, runs.length - maxRuns)).map((item) => item.run.id));
  return runs.filter((run) => !removed.has(run.id));
}

function checkIdentityKey(identityKey) {
  if (!plainKey(identityKey)) throw invalid("A review account identity is required.", "invalid_tracked");
}

function checkPrKey(prKey) {
  if (typeof prKey !== "string" || !PR_KEY.test(prKey)) throw invalid("A pull request key must be lowercase owner/repository#number.", "invalid_tracked");
}

export function createPrReviewStore({
  filePath, defaultRepositories = [], maxRuns = 500, log = console,
  // loadStateFile's backup dir (default <dir>/backups) and problem sink
  // (corrupt or newer files: server.js's reporter turns them into cards).
  backupDir, onStateProblem,
} = {}) {
  if (typeof filePath !== "string" || !filePath) throw new Error("A review store file path is required.");
  const limit = Math.max(1, Math.min(2000, Math.floor(Number(maxRuns) || 500)));
  const defaults = validateSettings({ provider: "codex", model: "", effort: "", prompt: DEFAULT_PR_REVIEW_PROMPT, includeTeams: false, repositories: defaultRepositories });
  const problemOpts = {
    name: STATE_ROW.name, cardKey: STATE_ROW.cardKey, log,
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
  };
  const emptyState = () => ({ version: STATE_ROW.version, settings: defaults, preferences: defaultPreferences(), tracked: {}, skipped: {}, migrations: {}, runs: [] });
  const noExtras = () => ({ top: {}, settings: {}, preferences: {}, verdictPhrases: {} });
  let isTerminalLive = () => false;
  // Known keys only: everything the store serves and validates against.
  let state = emptyState();
  // What the file held beside this version's keys, written back on every
  // commit and never served: its top level as read (this version's keys
  // nulled, so an unknown one keeps its place), and its unknown settings,
  // preference and verdict-phrase keys. Tracked entries and runs keep theirs
  // whole; skipped, migrations, add-ons and identity keys stay whitelisted.
  let extras = noExtras();
  // A newer version's file: served from memory, never written.
  let readOnlyNewer = false;
  // A file this store can't safely read (over the read limit, or a stat or
  // read that failed): memory only, the file never written.
  let disabled = false;

  // Only what restore can't repair fails (the file is moved aside, or a newer
  // one served empty); a malformed section falls back on its own. Settings are
  // checked on their known keys, so a key a newer version added is kept, not
  // fatal; a known key with a value this version doesn't know (a future
  // provider) still fails.
  function validateFile(json) {
    if (!object(json)) return "is not an object";
    if (!object(json.settings)) return "has no settings object";
    if (!Array.isArray(json.runs)) return "has no runs list";
    let ids;
    try { ids = json.runs.map((run) => validatedRun(run).id); } catch { return "has an invalid run"; }
    if (new Set(ids).size !== ids.length) return "has duplicate run ids";
    try { validateSettings({ ...defaults, ...knownOf(json.settings, SETTINGS_KEYS) }); } catch { return "has invalid settings"; }
    return true;
  }

  function restore() {
    // Before the read: something that isn't a regular file is moved aside
    // unread, and a permissive file is tightened to 0600. A file over the read
    // limit, or a stat or read that fails (not ENOENT; EACCES/EPERM/EIO), keeps
    // the store in memory only with the file untouched: its version is unknown
    // (a newer one is never moved or written over), loadStateFile would move an
    // unreadable file aside, and the old store's throw here crashed the boot (a
    // crash loop under launchd's KeepAlive). A chmod that fails on a file it
    // can read only warns: the file loads, and the next commit's atomic rename
    // replaces it with an owned 0600 copy.
    const base = path.basename(filePath);
    try {
      const stat = fsSync.statSync(filePath);
      if (!stat.isFile()) {
        quarantineStateFile(filePath, { ...problemOpts, detail: "is not a regular file" });
        return;
      }
      if (stat.size > MAX_FILE_BYTES) {
        disabled = true;
        log.warn?.(`[state] ${STATE_ROW.name}: ${base} is over the 16 MiB read limit; keeping Reviews in memory only, the file untouched`);
        return;
      }
      // First, so a user-owned 0000 file becomes readable.
      try {
        chmodPrivate(filePath, { strict: true, log });
      } catch (error) {
        if (error?.code === "ENOENT") throw error;
        log.warn?.(`[state] ${STATE_ROW.name}: could not tighten ${base} to 0600 (${error?.code || "error"}); loading it as it is`);
      }
      // Proof it reads (an ACL that denies read, an EIO), before loadStateFile.
      fsSync.readFileSync(filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        disabled = true;
        log.warn?.(`[state] ${STATE_ROW.name}: ${base} is unavailable (${error?.code || "error"}); keeping Reviews in memory only, the file untouched`);
        return;
      }
    }
    // No loadStateFile migrations: minVersion is the version (1).
    const loaded = loadStateFile(filePath, {
      ...problemOpts, version: STATE_ROW.version, minVersion: STATE_ROW.minVersion, newerMode: STATE_ROW.newer,
      validate: validateFile, defaults: () => null, backupDir,
    });
    readOnlyNewer = loaded.status === "newer";
    const saved = loaded.data;
    if (!object(saved)) return;
    try {
      const runs = saved.runs.map(validatedRun);
      const settings = validateSettings({ ...defaults, ...knownOf(saved.settings, SETTINGS_KEYS) });
      if (PREVIOUS_DEFAULT_PR_REVIEW_PROMPTS.has(settings.prompt)) settings.prompt = DEFAULT_PR_REVIEW_PROMPT;
      const preferences = loadedPreferences(saved.preferences, log);
      if (settings.prompt === DEFAULT_PR_REVIEW_PROMPT) {
        preferences.addOns = preferences.addOns.filter((addOn) => !RETIRED_DEFAULT_ADD_ONS.some((retired) =>
          retired.id === addOn.id && retired.label === addOn.label && retired.text === addOn.text));
      }
      const tracked = loadedTracked(saved.tracked, log);
      for (const identityKey of Object.keys(tracked)) tracked[identityKey] = capTracked(tracked[identityKey], identityKey, runs);
      state = {
        version: STATE_ROW.version, settings, preferences, tracked,
        skipped: loadedSkipped(saved.skipped, log), migrations: loadedMigrations(saved.migrations, log), runs: pruneRuns(runs, limit, tracked),
      };
      const top = { ...saved };
      for (const key of FILE_KEYS) if (Object.hasOwn(top, key)) top[key] = null;
      extras = {
        top,
        settings: unknownOf(saved.settings, SETTINGS_KEYS),
        preferences: unknownOf(saved.preferences, PREFERENCE_KEYS),
        verdictPhrases: unknownOf(object(saved.preferences) ? saved.preferences.verdictPhrases : undefined, VERDICT_KIND_SET),
      };
    } catch (error) {
      // A file that parsed and validated but still can't be applied: start
      // empty rather than crash the boot, and move a current-version file
      // aside (a newer one stays where it is, unwritten).
      state = emptyState();
      extras = noExtras();
      if (!readOnlyNewer) quarantineStateFile(filePath, { ...problemOpts, detail: `could not be loaded (${error?.name || "Error"})` });
    }
  }
  restore();

  // LRU by lastRequestedAt down to the cap, never evicting a pull request whose
  // current run's terminal is live (that PR may then exceed the cap).
  function capTracked(entries, identityKey, runs) {
    const keys = Object.keys(entries);
    if (keys.length <= MAX_TRACKED_PER_IDENTITY) return entries;
    const current = currentRunIndex(runs);
    const pinned = (prKey) => {
      const run = current.get(`${identityKey}\n${prKey}`);
      try { return Boolean(run?.terminalId) && isTerminalLive(run.terminalId) === true; } catch { return true; }
    };
    const oldest = keys.filter((prKey) => !pinned(prKey))
      .sort((a, b) => (timeOf(entries[a].lastRequestedAt) ?? -Infinity) - (timeOf(entries[b].lastRequestedAt) ?? -Infinity) || a.localeCompare(b));
    const evict = new Set(oldest.slice(0, keys.length - MAX_TRACKED_PER_IDENTITY));
    return Object.fromEntries(Object.entries(entries).filter(([prKey]) => !evict.has(prKey)));
  }

  // The file form of a state: this version's keys over what the file held
  // beside them. Without extras it is the state itself, key for key.
  function diskOf(next) {
    return {
      ...extras.top, ...next,
      settings: { ...extras.settings, ...next.settings },
      preferences: {
        ...extras.preferences, ...next.preferences,
        verdictPhrases: { ...extras.verdictPhrases, ...next.preferences.verdictPhrases },
      },
    };
  }

  function commit(next) {
    const disk = diskOf(next);
    if (Buffer.byteLength(JSON.stringify(disk)) + 1 > MAX_FILE_BYTES) throw invalid("Review history is full. Existing active sessions have been preserved.", "review_store_full", 409);
    // A newer version's file, or one this store couldn't read, is never
    // written: the change holds in memory until the restart.
    if (!readOnlyNewer && !disabled) writeAtomicJson(filePath, disk, { mode: 0o600, pretty: false });
    state = next; // failed writes leave both the previous disk and memory state.
  }

  // A newer version's file: this session's changes are not saved.
  function isReadOnly() { return readOnlyNewer; }

  function setTerminalLiveness(fn) { isTerminalLive = typeof fn === "function" ? fn : () => false; }

  function getSettings() { return clone(state.settings); }
  function updateSettings(patch) {
    if (!object(patch)) throw invalidField("settings", "Review settings must be an object.");
    const settings = validateSettings({ ...state.settings, ...patch });
    commit({ ...state, settings });
    return clone(settings);
  }
  function getPreferences() { return clone(state.preferences); }
  function updatePreferences(patch) {
    const preferences = mergedPreferences(state.preferences, patch);
    commit({ ...state, preferences });
    return clone(preferences);
  }

  function getTracked(identityKey) { return clone(state.tracked[identityKey] || {}); }
  // upsertTracked(identityKey, prKey, patch) or upsertTracked(identityKey,
  // {[prKey]: patch}) — one write for a whole poll. Patches merge shallowly;
  // the earliest firstRequestedAt is kept.
  function upsertTracked(identityKey, prKeyOrUpdates, patch) {
    checkIdentityKey(identityKey);
    const updates = typeof prKeyOrUpdates === "string" ? { [prKeyOrUpdates]: patch } : prKeyOrUpdates;
    if (!object(updates)) throw invalid("Tracked updates must be an object keyed by pull request.", "invalid_tracked");
    const entries = { ...(state.tracked[identityKey] || {}) };
    for (const [prKey, value] of Object.entries(updates)) {
      checkPrKey(prKey);
      if (!object(value)) throw invalid("A tracked pull request update must be an object.", "invalid_tracked");
      const previous = entries[prKey];
      const entry = normalizeTrackedEntry({ ...previous, ...value, firstRequestedAt: previous?.firstRequestedAt ?? value.firstRequestedAt ?? null });
      if (!entry) throw invalid("The tracked pull request data is too large.", "invalid_tracked");
      entries[prKey] = entry;
    }
    const tracked = { ...state.tracked, [identityKey]: capTracked(entries, identityKey, state.runs) };
    commit({ ...state, tracked });
    return clone(tracked[identityKey]);
  }
  // Stops tracking (and forgets the skip watermark of) the given pull requests;
  // returns how many were tracked.
  function untrack(identityKey, prKeys) {
    const keys = new Set(Array.isArray(prKeys) ? prKeys : [prKeys]);
    const entries = state.tracked[identityKey] || {};
    const skips = state.skipped[identityKey] || {};
    const removed = Object.keys(entries).filter((prKey) => keys.has(prKey)).length;
    if (!removed && !Object.keys(skips).some((prKey) => keys.has(prKey))) return 0;
    const keep = (map) => Object.fromEntries(Object.entries(map).filter(([prKey]) => !keys.has(prKey)));
    commit({ ...state, tracked: { ...state.tracked, [identityKey]: keep(entries) }, skipped: { ...state.skipped, [identityKey]: keep(skips) } });
    return removed;
  }

  function getSkipped(identityKey) { return clone(state.skipped[identityKey] || {}); }
  // Skip watermark: the card stays hidden until the pull request's updatedAt
  // passes it. `null` clears it.
  function setSkipped(identityKey, prKey, updatedAt) {
    checkIdentityKey(identityKey);
    checkPrKey(prKey);
    if (updatedAt !== null && !validTime(updatedAt)) throw invalid("A skip needs the pull request's updatedAt time.", "invalid_tracked");
    const entries = { ...(state.skipped[identityKey] || {}) };
    if (updatedAt === null) delete entries[prKey];
    else entries[prKey] = new Date(updatedAt).toISOString();
    const kept = Object.entries(entries).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_SKIPPED_PER_IDENTITY);
    commit({ ...state, skipped: { ...state.skipped, [identityKey]: Object.fromEntries(kept) } });
    return clone(state.skipped[identityKey]);
  }

  function hasMigration(name) { return Object.hasOwn(state.migrations, name); }
  function markMigration(name, at = new Date().toISOString()) {
    if (typeof name !== "string" || !MIGRATION_NAME.test(name) || !validTime(at)) throw invalid("A migration marker needs a name and a time.", "invalid_migration");
    commit({ ...state, migrations: { ...state.migrations, [name]: new Date(at).toISOString() } });
    return true;
  }

  function listRuns(identityKey) {
    return clone(state.runs.filter((run) => identityKey == null || run.identityKey === identityKey).sort((a, b) => runTime(b) - runTime(a) || a.id.localeCompare(b.id)));
  }
  // Every run of the account grouped by pull request, newest first (superseded
  // runs included).
  function listRunsByPr(identityKey) {
    const groups = {};
    for (const run of listRuns(identityKey)) (groups[run.prKey] ||= []).push(run);
    return groups;
  }
  // currentRunFor(identityKey, prKey); the argument order is also accepted
  // reversed (a pull request key always contains '#').
  function currentRunFor(identityKey, prKey) {
    if (typeof identityKey === "string" && identityKey.includes("#") && typeof prKey === "string" && !prKey.includes("#")) [identityKey, prKey] = [prKey, identityKey];
    return clone(currentRunIndex(state.runs).get(`${identityKey}\n${prKey}`) || null);
  }
  function currentRunsByPr(identityKey) {
    const result = {};
    for (const run of currentRunIndex(state.runs).values()) if (run.identityKey === identityKey) result[run.prKey] = run;
    return clone(result);
  }
  // Every terminal any run ever owned (current and previous, every account and
  // supersession) — the isolation set for review terminals.
  function allTerminalIds() {
    const ids = new Set();
    for (const run of state.runs) {
      for (const id of [run.terminalId, ...(Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : [])]) {
        if (typeof id === "string" && id) ids.add(id);
      }
    }
    return [...ids];
  }
  function getRun(id) { return clone(state.runs.find((run) => run.id === id) || null); }

  function prepared(value) {
    const run = validatedRun(value);
    if (Object.hasOwn(run, "state") && !LEGACY_RUN_STATES.has(run.state)) throw invalid(`A review run state must be one of ${[...LEGACY_RUN_STATES].join(", ")}.`, "invalid_run");
    const existing = state.runs.find((item) => item.id === run.id);
    if (existing && (existing.identityKey !== run.identityKey || existing.prKey !== run.prKey)) throw invalid("A review run cannot change its account or pull request.", "invalid_run");
    return run;
  }
  // One write for several run records (migration, poll transitions).
  function saveRuns(values) {
    if (!Array.isArray(values)) throw invalid("Review runs must be a list.", "invalid_run");
    const runs = values.map(prepared);
    if (new Set(runs.map((run) => run.id)).size !== runs.length) throw invalid("Duplicate review run ids.", "invalid_run");
    const ids = new Set(runs.map((run) => run.id));
    commit({ ...state, runs: pruneRuns([...state.runs.filter((item) => !ids.has(item.id)), ...runs], limit, state.tracked, isTerminalLive) });
    return clone(runs);
  }
  function saveRun(value) { return saveRuns([value])[0]; }
  function updateRun(id, patch) {
    const current = state.runs.find((run) => run.id === id);
    if (!current) return null;
    if (!object(patch) || (Object.hasOwn(patch, "id") && patch.id !== id)) throw invalid("A review run id cannot change.", "invalid_run");
    return saveRun({ ...current, ...patch, id });
  }
  return {
    getSettings, updateSettings, getPreferences, updatePreferences,
    getTracked, upsertTracked, untrack, getSkipped, setSkipped, hasMigration, markMigration,
    listRuns, listRunsByPr, currentRunFor, currentRunsByPr, allTerminalIds, getRun, saveRun, saveRuns, updateRun,
    setTerminalLiveness, isReadOnly,
  };
}
