// The budget preset (phase 5 increment 5.13, decision D16): which default each
// budget row resolves to. A new install gets the smaller budgets (`default`);
// every install from before 5.13 keeps its old ones (`legacy`: each row's
// legacyDefault, config/load.js), with no .env.local line and never shrunk,
// not even for one boot.
//
//   resolveBudgetPreset({settings, settingsExists, listing, isLegacyStateDir})
//     -> {preset, rule}
//     Pure. `settings` is settings.json's data as config.js loads it ({} when
//     missing or corrupt); `settingsExists` is true when that load found a
//     file (any status but missing: config.js passes the store's
//     fileStatus()); `listing` is the state dir as this boot found it, before
//     anything was written (stateDirListing below). The first rule that
//     applies decides:
//       stored      settings.budgets.preset is default or legacy: that one;
//       settings    settings.json exists (settingsExists, or the listing names
//                   it; any migratedFrom, corrupt too): legacy, every install
//                   from Phases 2-4, a stranger's first-run one included;
//       state       workspaces.json, terminals.json, a non-empty transcripts/
//                   or ptyhost/, or a state dir that exists but cannot be
//                   listed: legacy (an install that cannot be read is never
//                   taken for a new one);
//       legacy-dir  the state dir is the checkout's own .logs: legacy;
//       empty       otherwise (a missing or empty dir): default.
//   stateDirListing(dir, {readdir}) -> {names, nonEmptyDirs[, unreadable]}
//     The listing those rules read, through an injected readdir (fs.readdirSync):
//     the dir's entry names and which of transcripts/ and ptyhost/ hold an
//     entry. A missing dir (ENOENT) lists as empty; any other readdir error
//     on the dir sets `unreadable: true`, and on transcripts/ or ptyhost/
//     counts that one as non-empty. Read-only.
//
// Persisting is config/settings.js's (commitBoot writes `budgets: {preset,
// rule, at}` when settings.json lacks a valid one; a creation carries it), so
// this module and config.js's load write nothing.
import path from "node:path";
import { BUDGET_PRESETS } from "./load.js";

export const BUDGET_RULES = Object.freeze(["stored", "settings", "state", "legacy-dir", "empty"]);
const STATE_FILES = Object.freeze(["workspaces.json", "terminals.json"]);
const STATE_DIRS = Object.freeze(["transcripts", "ptyhost"]);

// settings.budgets.preset when it is one of BUDGET_PRESETS, else null.
export function storedBudgetPreset(settings) {
  const budgets = settings && typeof settings === "object" ? settings.budgets : null;
  const preset = budgets && typeof budgets === "object" && !Array.isArray(budgets) ? budgets.preset : null;
  return BUDGET_PRESETS.includes(preset) ? preset : null;
}

export function resolveBudgetPreset({ settings = {}, settingsExists = false, listing = {}, isLegacyStateDir = false } = {}) {
  const stored = storedBudgetPreset(settings);
  if (stored) return { preset: stored, rule: "stored" };
  const names = new Set(listing.names || []);
  const nonEmpty = new Set(listing.nonEmptyDirs || []);
  if (settingsExists === true || names.has("settings.json")) return { preset: "legacy", rule: "settings" };
  if (listing.unreadable === true || STATE_FILES.some((name) => names.has(name)) ||
    STATE_DIRS.some((name) => nonEmpty.has(name))) {
    return { preset: "legacy", rule: "state" };
  }
  if (isLegacyStateDir === true) return { preset: "legacy", rule: "legacy-dir" };
  return { preset: "default", rule: "empty" };
}

export function stateDirListing(dir, { readdir }) {
  const list = (target) => {
    try {
      return { entries: readdir(target).map(String), unreadable: false };
    } catch (error) {
      return { entries: [], unreadable: error?.code !== "ENOENT" };
    }
  };
  const top = list(dir);
  const nonEmptyDirs = STATE_DIRS.filter((name) => {
    if (!top.entries.includes(name)) return false;
    const sub = list(path.join(dir, name));
    return sub.entries.length > 0 || sub.unreadable;
  });
  return { names: top.entries, nonEmptyDirs, ...(top.unreadable ? { unreadable: true } : {}) };
}
