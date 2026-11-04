#!/usr/bin/env node
// probe-report-watcher.mjs — unit for the report-watcher plugin (phase 3
// increment 3.13; the watcher cases came out of scripts/probe-report-config):
//   * report-watcher.js: ticket->report-dir prefix mapping, "new files only"
//     seeding, one-shot dispatch, autoOpenReports gating (a temp dir);
//   * manifest.js: the enable surface (REPORTS_DIR set, the reportWatch row) and
//     the guard (no reports root, nothing to watch);
//   * register(ctx) over a fake ctx: the late-phase refresh, a workspace delta's
//     refresh (all off stops the watch, one back on restarts it), a new report opened through workspaces.addFile in each workspace
//     that asked (a refused add logged, the rest still opened), no refresh once
//     the server is stopping or after onStop, and onStop closing the watch.
// The plugin off is register() never running: nothing watches, and the store
// keeps autoOpenReports (probe-report-config). (Listed in the manifest's
// probes.unit.) Isolated: an rv- temp dir only; the live server is never touched.
import fsSync from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import manifest from "../manifest.js";
import { register } from "../server/index.js";
import { createReportWatcher } from "../server/report-watcher.js";

const fixtureRoot = tmpDir("report-watcher-probe", { reap: true });
let tmpSeq = 0;
function caseDir(prefix) {
  const dir = path.join(fixtureRoot, `${prefix}${(tmpSeq += 1)}`);
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- manifest.js ---------------------------------------------------------------
check("manifest: default off; REPORTS_DIR set and the reportWatch row ask for it; macOS and Linux; late boot",
  manifest.id === "report-watcher" && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.reportWatch.enabled" &&
    same(manifest.enableAliases, [{ env: "REPORTS_DIR", when: "set" }]) &&
    same(manifest.platforms, ["darwin", "linux"]) && manifest.boot === "late",
  JSON.stringify(manifest));
check("manifest: no routes or state files of its own; a client (the popup toggle); its probe listed; probe.env names a root",
  manifest.routePrefixes === undefined && manifest.stateFiles === undefined && manifest.client?.entry === "client/index.js" &&
    same(manifest.probes, { unit: ["report-watcher"] }) && typeof manifest.probe?.env?.REPORTS_DIR === "string",
  JSON.stringify({ client: manifest.client, probes: manifest.probes, probe: manifest.probe }));
for (const [label, rows, ok] of [
  ["no reports root", {}, false],
  ["a null root (REPORTS_DIR \"\")", { "paths.reportsDir": null }, false],
  ["a root", { "paths.reportsDir": "/fx/reports" }, true],
]) {
  const answer = manifest.guard({ isPrimary: true, config: { value: (key) => rows[key] } });
  check(`guard: ${label} -> ${ok ? "ok" : "refused"}`,
    answer?.ok === ok && (ok || /no reports root/.test(answer.reason)), JSON.stringify(answer));
}

// ---------------------------------------------------------------------------
// The watcher (pure dispatch logic via _settle/_seedKnown)
// ---------------------------------------------------------------------------
{
  const reportsRoot = caseDir("rv-cfg-reports-");
  const mkReport = (dir, file, body = "x") => {
    const d = path.join(reportsRoot, dir);
    fsSync.mkdirSync(d, { recursive: true });
    const p = path.join(d, file);
    fsSync.writeFileSync(p, body);
    return p;
  };

  // A pre-existing report (must NOT auto-open — it's not "new").
  const preExisting = mkReport("OPS-462:widget_svc", "plan-report.md");

  let workspaces = [
    { id: "ws1", autoOpenReports: true, tickets: [{ identifier: "OPS-462" }] },
    { id: "ws2", autoOpenReports: true, tickets: [{ identifier: "APP-17" }] },
    { id: "wsOff", autoOpenReports: false, tickets: [{ identifier: "OPS-999" }] },
  ];
  const opened = [];
  const watcher = createReportWatcher({
    reportsRoot,
    getWorkspaces: () => workspaces,
    onReport: (wsId, abs, title) => opened.push({ wsId, abs, title }),
    debounceMs: 5,
  });

  watcher.refresh();
  check("watcher: starts when a workspace opts in", watcher._isWatching() === true);
  check("watcher: seeds pre-existing .md into known", watcher._known.has(preExisting));

  // Prefix mapping correctness.
  check("map: '<ID>:<slug>' matches the ticket", watcher._workspacesForTopSeg("OPS-462:widget_svc").join() === "ws1");
  check("map: bare '<ID>' matches", watcher._workspacesForTopSeg("OPS-462").join() === "ws1");
  check("map: APP-17 does NOT match APP-170 (prefix safety)", watcher._workspacesForTopSeg("APP-170:x").length === 0);
  check("map: APP-17:slug matches APP-17", watcher._workspacesForTopSeg("APP-17:fix").join() === "ws2");
  check("map: autoOpenReports=false workspace never matches", watcher._workspacesForTopSeg("OPS-999:x").length === 0);

  // A NEW report in a matching dir opens once into the right workspace.
  const fresh = mkReport("OPS-462:widget_svc", "validation-report.md");
  watcher._settle(fresh);
  check("new report: dispatched to the owning workspace",
    opened.length === 1 && opened[0].wsId === "ws1" && opened[0].abs === fresh && opened[0].title === "validation-report.md");

  // Re-settling the same path does nothing (now known) — "new files only".
  watcher._settle(fresh);
  check("new report: one-shot (re-settle does not re-open)", opened.length === 1);

  // The pre-existing file never opens even if touched (it's in known).
  watcher._settle(preExisting);
  check("pre-existing report: never auto-opens", opened.length === 1);

  // A new report under a dir matching NO ticket is ignored.
  const orphan = mkReport("ZZZ-1:misc", "plan-report.md");
  watcher._settle(orphan);
  check("unmatched ticket dir: ignored", opened.length === 1);

  // A new report for a dir whose workspace has the toggle OFF is ignored.
  const offReport = mkReport("OPS-999:x", "plan-report.md");
  watcher._settle(offReport);
  check("auto-open OFF: report ignored", opened.length === 1);

  // Toggle gating: all-off stops the watcher.
  workspaces = workspaces.map((w) => ({ ...w, autoOpenReports: false }));
  watcher.refresh();
  check("watcher: stops when no workspace opts in", watcher._isWatching() === false);

  watcher.stop();
}


// A null root never makes a watcher (the guard keeps the plugin off first).
{
  let refused = false;
  try { createReportWatcher({ reportsRoot: null, getWorkspaces: () => [], onReport() {} }); } catch { refused = true; }
  check("watcher: a null root never makes a watcher", refused);
}

// --- register(ctx) over a fake ctx ---------------------------------------------
{
  const reportsRoot = caseDir("rv-rw-plugin-reports-");
  fsSync.mkdirSync(path.join(reportsRoot, "OPS-7:seed"), { recursive: true });
  fsSync.writeFileSync(path.join(reportsRoot, "OPS-7:seed", "plan-report.md"), "old");
  let workspaces = [
    { id: "wsA", autoOpenReports: true, tickets: [{ identifier: "OPS-7" }] },
    { id: "wsB", autoOpenReports: true, tickets: [{ identifier: "OPS-7" }] },
    { id: "wsC", autoOpenReports: false, tickets: [{ identifier: "OPS-7" }] },
  ];
  const hooks = { late: [], change: [], stop: [] };
  const added = [];
  const warned = [];
  let shuttingDown = false;
  let refuse = null;
  const ctx = {
    config: { value: (key) => (key === "paths.reportsDir" ? reportsRoot : undefined) },
    logger: { info() {}, log() {}, error() {}, warn: (...args) => warned.push(args.join(" ")) },
    isShuttingDown: () => shuttingDown,
    lifecycle: {
      on: (phase, fn) => hooks[phase === "late" ? "late" : phase]?.push(fn),
      onStop: (fn) => hooks.stop.push(fn),
      onFlush() {},
    },
    workspaces: {
      list: () => workspaces,
      onChange: (fn) => hooks.change.push(fn),
      addFile: (id, file) => {
        if (id === refuse) throw new Error("no such workspace");
        added.push({ id, ...file });
        return { id: `item-${added.length}` };
      },
    },
  };
  register(ctx);
  check("register: one late-phase hook, one workspace onChange, one onStop",
    hooks.late.length === 1 && hooks.change.length === 1 && hooks.stop.length === 1,
    JSON.stringify({ late: hooks.late.length, change: hooks.change.length, stop: hooks.stop.length }));

  hooks.late[0]();
  await sleep(150);
  refuse = "wsB";
  const fresh = path.join(reportsRoot, "OPS-7:seed", "validation-report.md");
  fsSync.writeFileSync(fresh, "new");
  const deadline = Date.now() + 5000;
  while (added.length < 1 && Date.now() < deadline) await sleep(50);
  await sleep(500);
  check("register: after the late phase a new report opens through workspaces.addFile in each opted-in workspace (a refused add logged; the toggle-off one never)",
    same(added, [{ id: "wsA", path: fresh, title: "validation-report.md" }]) &&
      warned.some((line) => /report auto-open addItem failed: no such workspace/.test(line)),
    JSON.stringify({ added, warned }));
  check("register: a pre-existing report never opens", !added.some((a) => a.path.endsWith("plan-report.md")));

  // A delta that turns every workspace off stops the watch; one that turns one
  // back on restarts it (the refresh is the watcher's own). wsA turns back on
  // with no delta first, so only a stopped watch keeps the next report shut
  // (settle reads the workspaces live).
  workspaces = workspaces.map((w) => ({ ...w, autoOpenReports: false }));
  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces[0] });
  workspaces = workspaces.map((w) => (w.id === "wsA" ? { ...w, autoOpenReports: true } : w));
  const afterOff = path.join(reportsRoot, "OPS-7:seed", "after-off.md");
  fsSync.writeFileSync(afterOff, "x");
  await sleep(700);
  check("register: a workspace delta turning every workspace off stops the watch (a report written after it opens nowhere, even once a workspace wants it)",
    !added.some((a) => a.path === afterOff), JSON.stringify(added));
  fsSync.rmSync(afterOff);
  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces[0] });
  const afterRearm = path.join(reportsRoot, "OPS-7:seed", "after-rearm.md");
  fsSync.writeFileSync(afterRearm, "x");
  const rearmDeadline = Date.now() + 5000;
  while (!added.some((a) => a.path === afterRearm) && Date.now() < rearmDeadline) await sleep(50);
  await sleep(300);
  check("register: a workspace delta turning one back on restarts the watch (the next report opens in that workspace only)",
    same(added.filter((a) => a.path === afterRearm), [{ id: "wsA", path: afterRearm, title: "after-rearm.md" }]), JSON.stringify(added));
  workspaces = workspaces.map((w) => ({ ...w, autoOpenReports: false }));
  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces[0] });

  // Stopping: a delta during the drain never re-arms, and onStop closes the watch.
  shuttingDown = true;
  workspaces = workspaces.map((w) => (w.id === "wsA" ? { ...w, autoOpenReports: true } : w));
  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces[0] });
  const duringDrain = path.join(reportsRoot, "OPS-7:seed", "during-drain.md");
  fsSync.writeFileSync(duringDrain, "x");
  await sleep(700);
  check("register: a workspace delta while the server is stopping never re-arms the watch",
    !added.some((a) => a.path === duringDrain), JSON.stringify(added));
  shuttingDown = false;
  hooks.stop[0]();
  hooks.change[0]({ id: "wsA", removed: false, workspace: workspaces[0] });
  hooks.late[0]();
  const afterStop = path.join(reportsRoot, "OPS-7:seed", "after-stop.md");
  fsSync.writeFileSync(afterStop, "x");
  await sleep(700);
  check("register: after onStop no delta or late refresh re-arms it",
    !added.some((a) => a.path === afterStop), JSON.stringify(added));
}

fsSync.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-report-watcher");
