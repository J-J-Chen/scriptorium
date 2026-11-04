// report-watcher.js — auto-open generated report .md files into their workspace
// (the report-watcher plugin since phase 3 increment 3.13).
//
// Reports live under REPORTS_ROOT as one dir per ticket, named "<IDENTIFIER>:<slug>"
// (e.g. "OPS-462:widgetsvc_..."), each containing plan-report.md / validation-
// report.md and assets. A workspace with `autoOpenReports` on and one or more
// associated tickets wants the .md files for those tickets to pop open as file
// windows the moment they're generated.
//
// Design (mirrors workspace-store.js: DI'd side effects, pure-ish, testable):
//   * ONE recursive fs.watch on REPORTS_ROOT (active only while some workspace
//     has autoOpenReports + at least one ticket). The old per-global-root report
//     watcher this replaces proved recursive watch works here.
//   * "New files only": a `known` set is seeded with every .md currently under
//     REPORTS_ROOT when the watcher starts, so pre-existing reports never fire
//     and a re-save of an already-known report is ignored. Only a path that
//     appears AFTER the watch started (a freshly generated report, including in a
//     brand-new ticket dir) is opened — exactly once.
//   * A new .md's top path segment ("<ID>:<slug>") maps to workspaces by ticket
//     identifier prefix (so a ticket maps to ALL of its report dirs, incl.
//     "_retry" variants). onReport(workspaceId, absPath, title) is the action;
//     the plugin's server/index.js wires it to the workspaces facade's addFile
//     (workspaceStore.addItem({type:"file"})), whose delta rides the existing
//     FE reconcile -> render path.
//   * Reads workspaces live via getWorkspaces() at event time — no cached
//     ticket->dir map to invalidate. refresh() only decides watch on/off.

import fsSync from "node:fs";
import path from "node:path";

const DEFAULT_MD_EXTS = new Set([".md", ".markdown"]);
// Dirs we never descend into when seeding `known` (agent/tooling noise).
const SKIP_DIRS = new Set([".claude", ".git", "node_modules", "plan-assets", "validation-assets"]);

export function createReportWatcher({
  reportsRoot,
  getWorkspaces, // () => [{ id, tickets:[{identifier}], autoOpenReports }]
  onReport, // (workspaceId, absPath, title) => void
  markdownExts = DEFAULT_MD_EXTS,
  debounceMs = 350,
  fs = fsSync,
  log = console,
} = {}) {
  if (!reportsRoot) throw new Error("report watcher requires reportsRoot");
  const root = path.resolve(reportsRoot);

  let watcher = null;
  const known = new Set(); // abs .md paths we will NOT auto-open (pre-existing / already opened)
  const timers = new Map(); // abs path -> settle timer
  let seeded = false;

  function isMarkdown(name) {
    return markdownExts.has(path.extname(String(name)).toLowerCase());
  }

  // Recursive list of .md files under `dir` (bounded; skips noise dirs).
  function listMarkdown(dir, out = []) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        listMarkdown(full, out);
      } else if (isMarkdown(e.name)) {
        out.push(full);
      }
    }
    return out;
  }

  function seedKnown() {
    known.clear();
    for (const p of listMarkdown(root)) known.add(p);
    seeded = true;
  }

  function anyEnabled() {
    return (getWorkspaces() || []).some(
      (w) => w?.autoOpenReports && Array.isArray(w.tickets) && w.tickets.length > 0,
    );
  }

  // "<ID>:<slug>" (or bare "<ID>") -> ids of enabled workspaces whose tickets
  // include <ID>. Prefix match on "<ID>:" so "APP-17" never matches "APP-170".
  function workspacesForTopSeg(topSeg) {
    const seg = String(topSeg || "");
    if (!seg) return [];
    const out = [];
    for (const w of getWorkspaces() || []) {
      if (!w?.autoOpenReports) continue;
      const hit = (w.tickets || []).some((t) => {
        const id = String(t?.identifier || "").trim().toUpperCase();
        return id && (seg.toUpperCase() === id || seg.toUpperCase().startsWith(`${id}:`));
      });
      if (hit) out.push(w.id);
    }
    return out;
  }

  // Decide + dispatch for a single path (post-debounce).
  function settle(absPath) {
    if (known.has(absPath)) return; // pre-existing or already opened -> not "new"
    let st;
    try {
      st = fs.statSync(absPath);
    } catch {
      return; // gone (temp/rename churn) — a later event will re-fire
    }
    if (!st.isFile() || st.size === 0) return; // empty / mid-write
    const rel = path.relative(root, absPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return; // outside root
    const topSeg = rel.split(path.sep)[0];
    known.add(absPath); // one-shot regardless of whether any workspace wants it
    const wsIds = workspacesForTopSeg(topSeg);
    if (!wsIds.length) return;
    const title = path.basename(absPath);
    for (const wsId of wsIds) {
      try {
        onReport(wsId, absPath, title);
      } catch (e) {
        log.warn?.("report-watcher onReport failed:", e.message);
      }
    }
  }

  function scheduleSettle(absPath) {
    if (timers.has(absPath)) clearTimeout(timers.get(absPath));
    const t = setTimeout(() => {
      timers.delete(absPath);
      try {
        settle(absPath);
      } catch (e) {
        log.warn?.("report-watcher settle failed:", e.message);
      }
    }, debounceMs);
    t.unref?.();
    timers.set(absPath, t);
  }

  // Fallback when fs.watch hands us a null filename (macOS coalescing): diff the
  // current .md set against `known` and settle anything new.
  function rescan() {
    for (const p of listMarkdown(root)) if (!known.has(p)) scheduleSettle(p);
  }

  function startWatching() {
    if (watcher) return;
    if (!fs.existsSync(root)) return;
    if (!seeded) seedKnown();
    try {
      watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) {
          rescan();
          return;
        }
        if (!isMarkdown(filename)) return;
        scheduleSettle(path.resolve(root, String(filename)));
      });
      watcher.on("error", (e) => {
        log.warn?.("report-watcher error:", e.message);
        stop();
      });
    } catch (e) {
      log.warn?.("report-watcher could not start:", e.message);
      watcher = null;
    }
  }

  function stop() {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
      watcher = null;
    }
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  // (Re)evaluate whether to watch given the current workspaces. Called at boot
  // and after every workspace mutation that could flip tickets/autoOpenReports.
  function refresh() {
    if (anyEnabled()) startWatching();
    else stop();
  }

  return {
    refresh,
    stop,
    // test seams
    _settle: settle,
    _seedKnown: seedKnown,
    _known: known,
    _isWatching: () => Boolean(watcher),
    _workspacesForTopSeg: workspacesForTopSeg,
  };
}
