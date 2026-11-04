#!/usr/bin/env node
// Headless browser probe for the Settings page and first-run checklist (phase 2
// increment 2.10, public/js/settings-page.js) on an isolated probe server.
//   Boot 1: settings.json seeded first-run (completedAt null, the four
//   credential-backed integrations off), a fictional Linear key in
//   secrets.json (configured, off: nothing polls; a probe's Slack token would
//   read suppressed behind the live-Slack wall), SCRIPTORIUM_WECHAT=0:
//   - the checklist opens once at boot (its steps and Done); the gear shows;
//   - the sections: Agents (the three kinds, the labelled agents rows),
//     About (5.8: v<package.json version>, the /api/config build sha with
//     "(dirty)" iff build.dirty, the mode, the state dir; right before
//     Paths), Paths (the state dir), Instance (the port), Problems;
//   - an overridden key (wechat) is disabled and says "set by env";
//   - Disconnect asks first (Cancel keeps it, nothing posted); the confirm
//     removes the key, the row reads "not connected", and no reconnect mark
//     keeps the (off) chip (2.10 retired 2.9c's marks);
//   - a toggle (ticketWorktrees) PATCHes and shows "restart to apply" (no
//     Restart button: the requests plugin is off on a probe);
//   - turning Linear on PATCHes and re-reads /api/config:
//     workspaceSlice.config.integrations.linear.enabled is true, its chip shows, its row
//     offers Connect; a refused Connect shows the server's sentence (answered
//     in-page: no upstream call);
//   - a plugin settings panel renders, and a throwing one says so;
//   - Done PATCHes onboarding.completedAt: /api/config firstRun turns false, a
//     reload opens nothing, and the gear then opens plain Settings;
//   - with the page closed, every printable key nothing binds (case-folded:
//     search.js, keyboard.js, the plugins' keys) opens no page and reads no
//     /api/settings;
//   - Resources (5.17, needs the server's GET /api/diagnostics): two real
//     shells in a workspace that is not the active one (one made to print, so
//     their transcripts differ); the section, after Instance, has a row per
//     terminal labelled "workspace › window", sorted by RSS descending; a
//     header click sorts by transcript (descending, then ascending: the rows
//     reorder, the header says so, focus stays on it); Close asks in its row
//     (no DELETE), Cancel backs out, the confirm sends exactly one DELETE
//     /api/terminals/<id>, the row goes, /api/terminals lacks it and its item
//     leaves its (non-active) workspace; Jump closes Settings and reveals the
//     other terminal (workspaceSlice.activeWorkspaceKey, layoutSlice.activeWindow).
//   Boot 2 (re-seeded first-run): a dismissal whose PATCH fails (answered 409
//   in page) is remembered by the browser, so a reload opens nothing; on a
//   clean page Escape dismisses the checklist and sets completedAt; a page
//   whose GET /api/diagnostics and GET /api/storage answer 404 (in page: a
//   server older than 5.17 and 5.14) says "Not supported by this server" in
//   Resources and in Storage, and with /api/config's build left out (older
//   than 5.8) About says "unknown version" with no Commit row; with Gmail on and not connected (status answered
//   in page), the Gmail row offers Connect and the Authorize link, and with the
//   google plugin off as well (/api/plugins answered in page, 3.10) it offers
//   neither, tags "google plugin off" and says why; a page whose GET
//   /api/settings answers 404 (a server older than 2.9a) hides the gear.
//   Boot 3 (Storage, 5.14; report mode from the env, idle and budget trims
//   off): a registered shell (so the orphan rule runs), a fictional orphan
//   id's transcript and host log aged 25 h, another orphan's transcript 2 h
//   old. Storage, after Resources, shows the categories, the mode (report),
//   2 candidates and the young file kept; "Show the files" lists them; Apply
//   now asks first (the list, Cancel focused) and posts nothing; Cancel backs
//   out; aging the young file meanwhile makes the confirm's POST (JSON, the
//   shown scanId) answer 409 scan-changed: the panel shows the new list (3)
//   and nothing is removed; asking again and confirming posts once more with
//   the new scanId, removes the 3 files (the shell's transcript kept) and says
//   so, and the category counts follow past two answers held stale in page
//   (the backoff's third read), then the re-reads stop; exactly two POSTs.
//   Boot 4 (5.15; report mode, the requests and pr-reviews plugins on, the
//   run-log expiry at 30 days): a finished request's 40-day-old run log, a
//   claimed launch receipt past its 10 minutes, a 40-day-old quarantined
//   copy beside a newer one, seven notifications-history backups and a padded
//   tasks-history.json. The pass lists each provider's file; Storage shows
//   each with its kind (the provider's label) and why in words, the WAKE
//   task history's size tagged "kept for good", the quarantine's skips in
//   words, and removes nothing. A 5.14-shaped answer (in page: no
//   tasksHistory row, an unknown provider and reasons) shows no row or tag,
//   the provider's id and the raw reasons.
//
// Usage: node scripts/probe-settings-browser.mjs [--verbose]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, connectTerminal, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");

const tmp = tmpDir("settings-browser", { reap: true });
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  SCRIPTORIUM_WECHAT: "0",
  // A loopback Linear URL keeps the seeded key past the upstream guard (2.11;
  // nothing listens: the reads fail closed), so Linear reads connected.
  SCRIPTORIUM_LINEAR_API_URL: "http://127.0.0.1:9/graphql",
  // The report watcher's enable alias (3.13): an env root beats the stored false below.
  REPORTS_DIR: path.join(tmp, "reports"),
};
const FIRST_RUN = {
  version: 1,
  integrations: { slack: { enabled: false }, linear: { enabled: false }, gmail: { enabled: false }, gcal: { enabled: false },
    reportWatch: { enabled: false } },
  onboarding: { completedAt: null },
  migratedFrom: "first-run",
};
const SECRETS = { "linear.apiKey": "lin_api_probe_fixture_key" };

// The printable keys nothing binds with the page closed: printable ASCII less
// CORE_KEYS (core/plugin-host.js), the plugins' keys and keyboard.js's, an
// uppercase letter whose lowercase is bound included (the router folds case).
const BOUND = new Set([..."cpbwteqyuvdsijkgGJKl,/?rmoza"]);
const UNBOUND = [...Array(0x7e - 0x21 + 1)]
  .map((_, i) => String.fromCharCode(0x21 + i))
  .filter((key) => !BOUND.has(key) && !BOUND.has(key.toLowerCase()));
const MARK_KEY = "report-viewer-integration-reconnect-v1";
const DISMISSED_KEY = "report-viewer-onboarding-dismissed-v1";

const settingsState = () => {
  const page = document.querySelector("#settingsPage");
  const body = document.querySelector("#settingsPageBody");
  return {
    open: page ? !page.hidden : null,
    title: document.querySelector("#settingsPageTitle")?.textContent || "",
    checklist: Boolean(body?.querySelector('[data-section="checklist"]')),
    done: Boolean(document.querySelector('#settingsPageFoot [data-act="onboarding-done"]')),
    gear: document.querySelector("#settingsToggle") ? !document.querySelector("#settingsToggle").hidden : null,
    sections: [...(body?.querySelectorAll("[data-section]") || [])].map((el) => el.dataset.section),
  };
};

async function waitFor(page, fn, arg, timeout = 8000) {
  try {
    await page.waitForFunction(fn, { timeout, polling: 50 }, arg);
    return true;
  } catch {
    return false;
  }
}

const rowSelector = (key) => `#settingsPageBody input[data-key="${key}"]`;

async function settingsRequests(page, counter) {
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/settings") || url.pathname.startsWith("/api/integrations")) {
      counter.push(`${request.method()} ${url.pathname} ${request.postData() || ""}`);
    }
  });
}

async function openApp(browser, url, { intercept = null } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });
  if (intercept) {
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      if (!intercept(request)) request.continue();
    });
  }
  const requests = [];
  await settingsRequests(page, requests);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  // plugins:ready re-renders an open Settings page (its plugin panels): a
  // click racing that render finds its node detached.
  await pluginsReady(page);
  return { page, pageErrors, requests };
}

// window.__plugins.ready() is the loader's promise (it settles once every
// plugin client activated or failed); bounded, so a page without it goes on.
async function pluginsReady(page, timeoutMs = 15000) {
  const ready = page.evaluate(() => window.__plugins?.ready()).catch(() => {});
  await Promise.race([ready, sleep(timeoutMs)]);
}

const fetchJson = (url) => fetch(url, { cache: "no-store" }).then((r) => r.json());

// About's rows as the page shows them (dt -> dd text).
const aboutRows = () => Object.fromEntries([...document.querySelectorAll('#settingsPageBody [data-section="about"] dt')]
  .map((dt) => [dt.textContent.trim(), dt.nextElementSibling?.textContent.trim() || ""]));

// About (5.8): the server's /api/config build (package.json's version, this
// worktree's sha and dirty flag), the mode and the state dir.
async function aboutChecks(page) {
  const { build } = await fetchJson(`http://127.0.0.1:${harness.port}/api/config`);
  const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const rows = await page.evaluate(aboutRows);
  const sections = await page.evaluate(() => [...document.querySelectorAll("#settingsPageBody [data-section]")].map((el) => el.dataset.section));
  check("/api/config build: package.json's version, this checkout's 12-hex sha, a boolean dirty",
    build?.version === version && /^[0-9a-f]{12}$/.test(build?.sha || "") && typeof build?.dirty === "boolean", JSON.stringify(build));
  check("About (right before Paths): Version v<version>, Commit the sha with (dirty) iff build.dirty, Mode probe, State dir",
    rows.Version === `v${version}` && rows.Commit === `${build?.sha}${build?.dirty ? " (dirty)" : ""}` &&
      rows.Mode === "probe" && rows["State dir"]?.includes(harness.stateDir) &&
      sections.indexOf("paths") === sections.indexOf("about") + 1, JSON.stringify({ rows, sections }));
}

async function postJson(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

// The Resources table as the page shows it: the rows' terminal ids in order,
// one column's raw values, its header's aria-sort, the focused control.
const resourcesView = (col) => {
  const section = document.querySelector('#settingsPageBody [data-section="resources"]');
  const rows = [...(section?.querySelectorAll("tbody tr[data-terminal-id]") || [])];
  return {
    ids: rows.map((tr) => tr.dataset.terminalId),
    values: rows.map((tr) => tr.querySelector(`[data-col="${col}"]`)?.dataset.value ?? ""),
    aria: section?.querySelector(`[data-sort="${col}"]`)?.closest("th")?.getAttribute("aria-sort") || "",
    focus: document.activeElement?.dataset?.focusId || "",
  };
};

// Non-null values in `dir` order, nulls ("") last.
function sortedAs(values, dir) {
  const nums = values.map((v) => (v === "" ? null : Number(v)));
  const firstNull = nums.indexOf(null);
  if (firstNull >= 0 && nums.slice(firstNull).some((n) => n !== null)) return false;
  const known = nums.filter((n) => n !== null);
  return known.every((n, i) => i === 0 || (dir === "asc" ? known[i - 1] <= n : known[i - 1] >= n));
}

// --- boot 3: Settings › Storage (5.14) -------------------------------------------------------
// Fictional terminal ids for the orphan fixtures.
const ORPHAN_OLD = "0000b001-1111-4222-8333-444455556671";
const ORPHAN_YOUNG = "0000b002-1111-4222-8333-444455556672";
const HOUR_MS = 3_600_000;
// Report mode from the env; idle and budget trims off, so only orphans list.
const STORAGE_ENV = {
  SCRIPTORIUM_RETENTION: "report",
  SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS: "0",
  SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES: "0",
};
const DONE_SETTINGS = { ...FIRST_RUN, onboarding: { completedAt: "2026-01-01T00:00:00.000Z" } };

// The Storage section as the page shows it.
const storageView = () => {
  const section = document.querySelector('#settingsPageBody [data-section="storage"]');
  const text = (sel) => section?.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() || "";
  const apply = section?.querySelector('[data-act="storage-apply"]');
  return {
    mode: section?.querySelector("[data-storage-mode]")?.dataset.storageMode || "",
    summary: text("[data-storage-summary]"),
    skipped: text("[data-storage-skipped]"),
    error: text("[data-storage-error]"),
    result: text("[data-storage-result]"),
    categories: [...(section?.querySelectorAll("tr[data-category]") || [])]
      .map((tr) => ({ id: tr.dataset.category, bytes: tr.querySelector('[data-col="bytes"]')?.dataset.value ?? "" })),
    listed: [...(section?.querySelectorAll(".settings-storage-candidates tr[data-storage-path]") || [])].map((tr) => tr.dataset.storagePath),
    confirm: Boolean(section?.querySelector('[data-act="storage-confirm"]')),
    confirmText: text(".settings-storage-confirm"),
    apply: apply ? { disabled: apply.disabled } : null,
    focus: document.activeElement?.dataset?.focusId || "",
  };
};

const parsedBody = (post) => {
  try {
    return JSON.parse(post?.body || "null");
  } catch {
    return null;
  }
};

async function storageBoot(browser) {
  const url = `http://127.0.0.1:${harness.port}`;
  // A registered shell: an empty registry beside transcripts skips the orphan rule.
  const keeper = (await harness.createTerminal()).id;
  const transcript = (id) => path.join(harness.stateDir, "transcripts", `${id}.log`);
  const hostLog = (id) => path.join(harness.stateDir, "ptyhost", `${id}.log`);
  const age = (file, ms) => {
    const at = new Date(Date.now() - ms);
    fs.utimesSync(file, at, at);
  };
  const fixtures = [[transcript(ORPHAN_OLD), 6000, 25], [hostLog(ORPHAN_OLD), 900, 25], [transcript(ORPHAN_YOUNG), 3000, 2]];
  for (const [file, bytes, hours] of fixtures) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "orphan bytes\n".repeat(Math.ceil(bytes / 13)).slice(0, bytes));
    age(file, hours * HOUR_MS);
  }
  await harness.restart(STORAGE_ENV, { settings: DONE_SETTINGS });
  const keeperHad = fs.existsSync(transcript(keeper));
  // The boot pass runs once the restore settles.
  let listed = null;
  for (const deadline = Date.now() + 30000; Date.now() < deadline; await sleep(200)) {
    const body = await fetchJson(`${url}/api/storage`).catch(() => null);
    if (body?.pending === false && body.lastPass?.trigger === "boot") {
      listed = body;
      break;
    }
  }
  const paths = (list) => [...(list || [])].sort();
  const wantOld = paths([`ptyhost/${ORPHAN_OLD}.log`, `transcripts/${ORPHAN_OLD}.log`]);
  const same = (a, b) => JSON.stringify(paths(a)) === JSON.stringify(b);
  check("boot 3: the report pass lists the aged orphan's two files and keeps the young one (the server's answer)",
    listed?.mode === "report" && listed.armed === false && same(listed.candidates?.map((c) => c.path), wantOld) &&
      listed.skipped?.some((s) => s.reason === "orphan-young"),
    JSON.stringify(listed && { mode: listed.mode, paths: listed.candidates?.map((c) => c.path), skipped: listed.skipped }));

  const posts = [];
  // Once armed (right before the final confirm), the first `staleLeft` GET
  // /api/storage answers keep the pre-apply counts, as a server still
  // recounting a big state dir answers: the panel re-reads on its backoff.
  const recount = { armed: false, staleLeft: 0, counts: null, gets: 0 };
  const { page, pageErrors } = await openApp(browser, url, {
    intercept: (request) => {
      if (!recount.armed || request.method() !== "GET" || new URL(request.url()).pathname !== "/api/storage") return false;
      recount.gets += 1;
      if (recount.staleLeft <= 0) return false;
      recount.staleLeft -= 1;
      void fetchJson(`${url}/api/storage`).then((real) => request.respond({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ ...real, categories: recount.counts.categories, categoriesAt: recount.counts.categoriesAt }),
      })).catch(() => request.continue());
      return true;
    },
  });
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/storage/apply") {
      posts.push({ method: request.method(), type: request.headers()["content-type"] || "", body: request.postData() || "" });
    }
  });
  await page.click("#settingsToggle");
  const shown = await waitFor(page, () => document.querySelector('#settingsPageBody [data-section="storage"] [data-storage-summary]'));
  const view = await page.evaluate(storageView);
  const bytesOf = Object.fromEntries(view.categories.map((c) => [c.id, Number(c.bytes)]));
  check("Storage shows bytes per category (transcripts, a total), the mode (report), 2 candidates and the young file kept",
    shown && view.mode === "report" && bytesOf.transcripts >= 9000 && bytesOf.total >= bytesOf.transcripts &&
      /^2 files could be removed or trimmed/.test(view.summary) && /under a day old/.test(view.skipped) && view.apply?.disabled === false,
    JSON.stringify(view));

  // Show the files: the list, nothing sent.
  await page.click('#settingsPageBody [data-act="storage-list"]');
  await waitFor(page, () => document.querySelector("#settingsPageBody .settings-storage-candidates"));
  const disclosed = await page.evaluate(storageView);
  check("Show the files lists both candidates and posts nothing", same(disclosed.listed, wantOld) && posts.length === 0, JSON.stringify(disclosed.listed));

  // Apply now asks first; Cancel backs out.
  await page.click('#settingsPageBody [data-act="storage-apply"]');
  const asking = await waitFor(page, () => document.querySelector('#settingsPageBody [data-act="storage-confirm"]'));
  await sleep(400);
  const ask = await page.evaluate(storageView);
  check("Apply now asks first: the confirm lists the 2 files (Cancel focused), posts nothing, the files stay",
    asking && same(ask.listed, wantOld) && ask.focus === "storage-cancel" && /Apply now will delete 2 files/.test(ask.confirmText) &&
      /Report mode stays/.test(ask.confirmText) && posts.length === 0 && fixtures.every(([file]) => fs.existsSync(file)),
    JSON.stringify({ ask, posts }));
  await page.click('#settingsPageBody [data-act="storage-cancel"]');
  const backed = await waitFor(page, () =>
    document.querySelector('#settingsPageBody [data-act="storage-apply"]') && !document.querySelector('#settingsPageBody [data-act="storage-confirm"]'));
  await sleep(300);
  check("Cancel backs out: Apply now again, nothing posted, the files stay",
    backed && posts.length === 0 && fixtures.every(([file]) => fs.existsSync(file)), JSON.stringify(posts));

  // The list changes after it was shown (the young file ages): the confirm's
  // POST answers 409 scan-changed with the new list.
  await page.click('#settingsPageBody [data-act="storage-apply"]');
  await waitFor(page, () => document.querySelector('#settingsPageBody [data-act="storage-confirm"]'));
  age(transcript(ORPHAN_YOUNG), 25 * HOUR_MS);
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/storage/apply"), { timeout: 15000 }).catch(() => null);
  await page.click('#settingsPageBody [data-act="storage-confirm"]');
  const refusedAnswer = await refused.then(async (r) => r && ({ status: r.status(), body: await r.json() })).catch(() => null);
  const changed = await waitFor(page, () =>
    /changed since it was shown/.test(document.querySelector("#settingsPageBody [data-storage-error]")?.textContent || ""));
  const after409 = await page.evaluate(storageView);
  check("the confirm posts once, as JSON, with the scanId the page showed",
    posts.length === 1 && posts[0].method === "POST" && /^application\/json/.test(posts[0].type) &&
      typeof listed?.scanId === "string" && parsedBody(posts[0])?.scanId === listed.scanId,
    JSON.stringify({ posts, shown: listed?.scanId }));
  check("a list changed meanwhile: 409 scan-changed; the panel shows the new list (3 files) and says so; nothing removed",
    refusedAnswer?.status === 409 && refusedAnswer.body?.code === "scan-changed" && changed &&
      /^3 files could be removed/.test(after409.summary) && !after409.confirm && fixtures.every(([file]) => fs.existsSync(file)),
    JSON.stringify({ status: refusedAnswer?.status, after409 }));

  // Ask again and confirm: one more POST, with the new list's scanId.
  await page.click('#settingsPageBody [data-act="storage-apply"]');
  await waitFor(page, () => document.querySelector('#settingsPageBody [data-act="storage-confirm"]'));
  const again = await page.evaluate(storageView);
  const applied = page.waitForResponse((r) => r.url().endsWith("/api/storage/apply"), { timeout: 15000 }).catch(() => null);
  const counts = await fetchJson(`${url}/api/storage`);
  Object.assign(recount, { armed: true, staleLeft: 2, counts, gets: 0 });
  await page.click('#settingsPageBody [data-act="storage-confirm"]');
  const appliedAnswer = await applied.then(async (r) => r && ({ status: r.status(), body: await r.json() })).catch(() => null);
  const done = await waitFor(page, () =>
    /^Removed 3 files/.test(document.querySelector("#settingsPageBody [data-storage-result]")?.textContent.trim() || "") &&
      /Nothing to remove or trim/.test(document.querySelector("#settingsPageBody [data-storage-summary]")?.textContent || ""), undefined, 15000);
  const final = await page.evaluate(storageView);
  check("confirming the new list posts once more (its scanId): 3 removed, report kept, the result line says so, the list then empty",
    again.listed.length === 3 && posts.length === 2 && parsedBody(posts[1])?.scanId === refusedAnswer?.body?.scanId &&
      appliedAnswer?.status === 200 && appliedAnswer.body?.removed === 3 && appliedAnswer.body.trimmed === 0 &&
      appliedAnswer.body.mode === "report" && appliedAnswer.body.armedNow === false && done && fixtures.every(([file]) => !fs.existsSync(file)),
    JSON.stringify({ again: again.listed.length, posts: posts.length, answer: appliedAnswer?.body && { removed: appliedAnswer.body.removed, mode: appliedAnswer.body.mode }, final }));
  // The reads right after an apply answer the old counts (here the load's and
  // the first re-read's, held stale in page); the panel's backoff (1.5 s, then
  // 3 s) reads again until the count is newer than the apply, then stops.
  const recounted = await waitFor(page, () => {
    const cell = document.querySelector('#settingsPageBody [data-section="storage"] tr[data-category="transcripts"] [data-col="bytes"]');
    return cell && Number(cell.dataset.value) < 9000;
  }, undefined, 15000);
  const getsAtRecount = recount.gets;
  check("the category counts follow the apply (transcripts drop by the removed bytes) without another click, past two stale answers",
    recounted && recount.staleLeft === 0 && getsAtRecount === 3, JSON.stringify({ gets: getsAtRecount, categories: (await page.evaluate(storageView)).categories }));
  await sleep(6500);
  check("the re-reads stop once the count is fresh (no read in the next backoff step)", recount.gets === getsAtRecount,
    `${getsAtRecount} -> ${recount.gets}`);
  recount.armed = false;
  check("the registered shell and its transcript are untouched",
    (await fetchJson(`${url}/api/terminals`)).terminals.some((t) => t.id === keeper) && fs.existsSync(transcript(keeper)) === keeperHad,
    `transcript before: ${keeperHad}`);
  check("boot 3: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await page.close();
  await harness.deleteTerminal(keeper);
}

// --- boot 4: Storage's 5.15 providers and the WAKE task history -------------------------------
const DAY_MS = 24 * HOUR_MS;
// The requests and pr-reviews plugins on (their providers register), with no
// GitHub or Codex to reach; the run-log expiry named (a probe's settings
// resolve no budget preset that sets it).
const PROVIDERS_ENV = {
  ...STORAGE_ENV,
  SCRIPTORIUM_REQUESTS: "1",
  SCRIPTORIUM_REQUEST_RUNLOG_DAYS: "30",
  REPORT_VIEWER_PR_REVIEWS: "1",
  REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null",
  REPORT_VIEWER_REAL_CODEX: "/dev/null",
};
const RECEIPT = "0000d001-1111-4222-8333-444455556681";

async function storageProvidersBoot(browser) {
  const url = `http://127.0.0.1:${harness.port}`;
  const S = harness.stateDir;
  const plant = (rel, ageMs, text = `${path.basename(rel)} bytes\n`) => {
    const file = path.join(S, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
    return rel;
  };
  // Planted while the server is down.
  await harness.stop();
  const oldIso = new Date(Date.now() - 40 * DAY_MS).toISOString();
  plant("requests/req_zstore_old.json", 40 * DAY_MS, JSON.stringify({
    id: "req_zstore_old", title: "Storage probe ZSTORE", kind: "feature", status: "merged", createdAt: oldIso, updatedAt: oldIso,
    needsRestart: false, thread: [], runs: [{ runId: "run_zstore_1", status: "merged" }], mergedCommits: [],
  }));
  const quarantineOld = `workspaces.json.corrupt-${Date.now() - 40 * DAY_MS}`;
  const want = {
    "requests.runLogs": [plant("request-runs/run_zstore_1.log", 40 * DAY_MS)],
    "pr-reviews.launchReceipts": [plant(`pr-reviews/launches/${RECEIPT}.json.claimed`, 30 * 60_000, "{}")],
    "state.quarantine": [plant(quarantineOld, 40 * DAY_MS)],
    "state.backups": [1, 2].map((m) => plant(`backups/notifications-history.json.v0.2026-0${m}-01T00-00-00-000Z`, 0)),
  };
  const kept = [
    plant(`workspaces.json.corrupt-${Date.now() - 35 * DAY_MS}`, 35 * DAY_MS),
    plant(`tasks.json.corrupt-${Date.now() - 10 * DAY_MS}`, 10 * DAY_MS),
    plant(`tasks.json.corrupt-${Date.now() - 5 * DAY_MS}`, 5 * DAY_MS),
    ...[3, 4, 5, 6, 7].map((m) => plant(`backups/notifications-history.json.v0.2026-0${m}-01T00-00-00-000Z`, 0)),
  ];
  // The WAKE task history (a valid, empty archive padded by a key the store keeps).
  plant("tasks-history.json", 0, JSON.stringify({ version: 1, history: [], probePad: "z".repeat(4000) }));
  await harness.start(PROVIDERS_ENV, { settings: DONE_SETTINGS });
  let listed = null;
  for (const deadline = Date.now() + 30000; Date.now() < deadline; await sleep(200)) {
    const body = await fetchJson(`${url}/api/storage`).catch(() => null);
    if (body?.pending === false && body.lastPass?.trigger === "boot") {
      listed = body;
      break;
    }
  }
  const byProvider = (candidates) => Object.fromEntries(Object.keys(want)
    .map((id) => [id, (candidates || []).filter((c) => c.provider === id).map((c) => c.path).sort()]));
  check("boot 4: the report pass lists each 5.15 provider's fixture (a run log, a receipt, a quarantined copy, two backups)",
    JSON.stringify(byProvider(listed?.candidates)) === JSON.stringify(want) && listed.mode === "report",
    JSON.stringify(listed && { got: byProvider(listed.candidates), skipped: listed.skipped }));

  const { page, pageErrors } = await openApp(browser, url);
  await page.click("#settingsToggle");
  await waitFor(page, () => document.querySelector('#settingsPageBody [data-section="storage"] [data-storage-summary]'));
  await page.click('#settingsPageBody [data-act="storage-list"]');
  await waitFor(page, () => document.querySelector("#settingsPageBody .settings-storage-candidates"));
  const rowsOf = () => [...document.querySelectorAll('#settingsPageBody [data-section="storage"] .settings-storage-candidates tr[data-storage-path]')]
    .map((tr) => ({
      path: tr.dataset.storagePath,
      provider: tr.dataset.provider,
      kind: tr.querySelector('[data-col="provider"]')?.textContent || "",
      reason: tr.querySelector('[data-col="reason"]')?.dataset.reason || "",
      why: tr.querySelector('[data-col="reason"]')?.textContent || "",
    }));
  const tasksRow = () => {
    const tr = document.querySelector('#settingsPageBody [data-section="storage"] tr[data-category="tasksHistory"]');
    return tr && {
      label: tr.querySelector("td")?.textContent.replace(/\s+/g, " ").trim() || "",
      bytes: Number(tr.querySelector('[data-col="bytes"]')?.dataset.value),
      kept: tr.querySelector("[data-storage-kept]")?.getAttribute("title") || "",
    };
  };
  const rows = await page.evaluate(rowsOf);
  const shown = (provider) => rows.filter((r) => r.provider === provider);
  const LABELS = {
    "requests.runLogs": ["Request run logs", "idle", "idle past its window"],
    "pr-reviews.launchReceipts": ["Review launch receipts", "expired", "past its retention window"],
    "state.quarantine": ["Quarantined state files", "expired", "past its retention window"],
    "state.backups": ["State file backups", "superseded", "older than the backups kept"],
  };
  const labelled = Object.entries(want).every(([provider, paths]) =>
    JSON.stringify(shown(provider).map((r) => r.path).sort()) === JSON.stringify(paths) &&
      shown(provider).every((r) => r.kind === LABELS[provider][0] && r.reason === LABELS[provider][1] && r.why === LABELS[provider][2]));
  check("Storage lists the new providers' files like the terminals' ones: each names its kind (provider label) and why in words",
    labelled, JSON.stringify(rows));
  const tasks = await page.evaluate(tasksRow);
  const served = listed?.categories?.find((c) => c.id === "tasksHistory");
  check("Storage shows the WAKE task history's size (the server's tasksHistory row), tagged kept for good",
    tasks && /^WAKE task history kept for good$/.test(tasks.label) && tasks.bytes >= 4000 && tasks.bytes === served?.bytes &&
      /Kept for good/.test(tasks.kept), JSON.stringify({ tasks, served }));
  const skippedText = await page.evaluate(() =>
    document.querySelector('#settingsPageBody [data-section="storage"] [data-storage-skipped]')?.textContent || "");
  check("the quarantine's skips read as words: the old newest copy kept (workspaces.json's; tasks.json's is young) and the young copy",
    /the newest quarantined copy of 1 file \(kept at any age\)/.test(skippedText) && /1 quarantined copy under 30 days old/.test(skippedText),
    skippedText);
  check("boot 4: report mode removed nothing (every fixture still there)",
    [...Object.values(want).flat(), ...kept].every((rel) => fs.existsSync(path.join(S, rel))));
  check("boot 4: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await page.close();

  // A 5.14 server's answer (in page): no tasksHistory row; plus a provider and
  // reasons this page has no words for.
  const older = await openApp(browser, url, {
    intercept: (request) => {
      if (request.method() !== "GET" || new URL(request.url()).pathname !== "/api/storage") return false;
      void fetchJson(`${url}/api/storage`).then((real) => request.respond({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...real,
          categories: real.categories.filter((c) => c.id !== "tasksHistory"),
          candidates: [...real.candidates, { provider: "future.thing", path: "future/thing.bin", bytes: 10, action: "delete", reason: "mystery" }],
          skipped: [...real.skipped, { provider: "future.thing", reason: "held", count: 2 }],
        }),
      })).catch(() => request.continue());
      return true;
    },
  });
  await older.page.click("#settingsToggle");
  await waitFor(older.page, () => document.querySelector('#settingsPageBody [data-section="storage"] [data-storage-summary]'));
  await older.page.click('#settingsPageBody [data-act="storage-list"]');
  await waitFor(older.page, () => document.querySelector("#settingsPageBody .settings-storage-candidates"));
  const olderUi = await older.page.evaluate(() => ({
    tasks: Boolean(document.querySelector('#settingsPageBody tr[data-category="tasksHistory"], #settingsPageBody [data-storage-kept]')),
    skipped: document.querySelector('#settingsPageBody [data-section="storage"] [data-storage-skipped]')?.textContent || "",
  }));
  olderUi.future = (await older.page.evaluate(rowsOf)).find((r) => r.provider === "future.thing") || null;
  check("a server without the tasksHistory row (5.14) and an unknown provider and reasons: no row, no tag; the id and the raw reasons show",
    !olderUi.tasks && olderUi.future?.kind === "future.thing" && olderUi.future.why === "mystery" &&
      /2 files of future\.thing kept \(held\)/.test(olderUi.skipped), JSON.stringify(olderUi));
  check("the older answer: no page errors", older.pageErrors.length === 0, older.pageErrors.slice(0, 3).join(" | "));
  await older.page.close();
}

let harness = null;
let browser = null;
try {
  harness = await bootProbeServer({ env, settings: FIRST_RUN, secrets: SECRETS });
  const url = `http://127.0.0.1:${harness.port}`;
  check("boot 1: /api/config firstRun is true (settings.json seeded first-run)", (await fetchJson(`${url}/api/config`)).firstRun === true);

  browser = await launchBrowser({
    dir: harness.baseDir,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  // In-page answers for the Connect routes: nothing reaches an upstream.
  let linearConnect = { status: 400, body: { ok: false, error: "That key didn't work (probe)." } };
  const { page, pageErrors, requests } = await openApp(browser, url, {
    intercept: (request) => {
      if (new URL(request.url()).pathname !== "/api/linear/notifications/connect") return false;
      request.respond({ status: linearConnect.status, contentType: "application/json", body: JSON.stringify(linearConnect.body) });
      return true;
    },
  });

  // --- the checklist opens once at boot -------------------------------------------
  const opened = await waitFor(page, () => {
    const body = document.querySelector("#settingsPageBody");
    return !document.querySelector("#settingsPage").hidden && body.querySelector('[data-section="integrations"]');
  });
  const first = await page.evaluate(settingsState);
  check("first run: the page opens at boot as the checklist (title, steps, Done)",
    opened && first.open === true && first.title.startsWith("Welcome") && first.checklist && first.done, JSON.stringify(first));
  check("first run: the gear shows (GET /api/settings answered)", first.gear === true);
  check("sections: checklist, integrations, agents, paths, instance, resources (right after instance), storage (right after resources), problems",
    ["checklist", "integrations", "agents", "paths", "instance", "resources", "storage", "problems"].every((id) => first.sections.includes(id)) &&
      first.sections.indexOf("resources") === first.sections.indexOf("instance") + 1 &&
      first.sections.indexOf("storage") === first.sections.indexOf("resources") + 1, first.sections.join());

  const agents = await page.evaluate(() => {
    const section = document.querySelector('[data-section="agents"]');
    return {
      kinds: [...section.querySelectorAll("[data-agent]")].map((el) => el.dataset.agent),
      text: section.textContent,
      bypass: (() => {
        const input = section.querySelector('input[data-key="agents.reviewsCodexBypass"]');
        return input ? { disabled: input.disabled, env: Boolean(input.closest(".settings-row")?.querySelector(".settings-tag.is-env")) } : null;
      })(),
    };
  });
  check("agents: the three kinds, and the labelled agents rows (D6)",
    agents.kinds.join() === "claude,codex,cursor" && agents.text.includes("Reviews: Codex full access (no sandbox, no approvals)") &&
      agents.text.includes("Recovery: resume unknown sessions with full access") && agents.text.includes("Codex effort") &&
      agents.text.includes("Codex model"), agents.kinds.join());
  check("agents: a row the env decides (the probe's blank SCRIPTORIUM_REVIEWS_CODEX_BYPASS) is disabled, set by env",
    agents.bypass?.disabled === true && agents.bypass.env === true, JSON.stringify(agents.bypass));
  const facts = await page.evaluate(() => ({
    paths: document.querySelector('[data-section="paths"]')?.textContent || "",
    instance: document.querySelector('[data-section="instance"]')?.textContent || "",
    problems: document.querySelector('[data-section="problems"]')?.textContent || "",
  }));
  check("paths name the state dir; instance names the mode and port",
    facts.paths.includes(harness.stateDir) && facts.instance.includes("probe") && facts.instance.includes(String(harness.port)),
    facts.instance.replace(/\s+/g, " ").trim().slice(0, 160));
  await aboutChecks(page);

  // --- an overridden key is disabled -----------------------------------------------
  const wechat = await page.evaluate((selector) => {
    const input = document.querySelector(selector);
    const tag = input?.closest(".settings-row")?.querySelector(".settings-tag.is-env");
    return input ? { disabled: input.disabled, tag: tag?.textContent || "", title: tag?.title || "" } : null;
  }, rowSelector("integrations.wechat.enabled"));
  check("an overridden key (SCRIPTORIUM_WECHAT=0) is disabled and says set by env, naming the spelling",
    wechat?.disabled === true && wechat.tag === "set by env" && wechat.title.includes("SCRIPTORIUM_WECHAT"), JSON.stringify(wechat));
  const reportWatch = await page.evaluate((selector) => {
    const input = document.querySelector(selector);
    const tags = [...(input?.closest(".settings-row")?.querySelectorAll(".settings-tag") || [])];
    return input ? { checked: input.checked, tags: tags.map((tag) => `${tag.className}|${tag.textContent}|${tag.title}`) } : null;
  }, rowSelector("integrations.reportWatch.enabled"));
  check("the report watcher's row stored off under an env REPORTS_DIR (its plugin on, 3.13): unchecked, tagged on through REPORTS_DIR",
    reportWatch?.checked === false && reportWatch.tags.length === 1 &&
      reportWatch.tags[0] === "settings-tag is-env|on through REPORTS_DIR|REPORTS_DIR (the environment) turns it on",
    JSON.stringify(reportWatch));

  // --- Disconnect asks first ----------------------------------------------------------
  const linearRow = '#settingsPageBody [data-integration-row="linear"]';
  const disconnectShown = await page.evaluate((row) => {
    const el = document.querySelector(row);
    return { text: el?.textContent || "", open: Boolean(el?.querySelector('[data-disconnect="open"]')) };
  }, linearRow);
  check("a configured integration (Linear's key, Linear off) reads connected and offers Disconnect…",
    disconnectShown.open && disconnectShown.text.includes("connected"), disconnectShown.text.slice(0, 200));
  await page.click(`${linearRow} [data-disconnect="open"]`);
  const confirming = await waitFor(page, (row) => document.querySelector(`${row} [data-disconnect="confirm"]`), linearRow);
  const asked = await page.evaluate((row) => document.querySelector(row)?.textContent || "", linearRow);
  check("Disconnect asks for confirmation first (Disconnect / Cancel, nothing posted yet)",
    confirming && asked.includes("Disconnect Linear?") && !requests.some((line) => line.includes("/disconnect")), asked.slice(0, 200));
  await page.click(`${linearRow} [data-disconnect="cancel"]`);
  const cancelled = await waitFor(page, (row) => document.querySelector(`${row} [data-disconnect="open"]`), linearRow);
  check("Cancel keeps it connected", cancelled && (await fetchJson(`${url}/api/settings/status`)).integrations.find((e) => e.id === "linear").configured === true);
  await page.click(`${linearRow} [data-disconnect="open"]`);
  await waitFor(page, (row) => document.querySelector(`${row} [data-disconnect="confirm"]`), linearRow);
  const disconnected = page.waitForResponse((r) => r.url().endsWith("/api/integrations/linear/disconnect"), { timeout: 8000 }).catch(() => null);
  await page.click(`${linearRow} [data-disconnect="confirm"]`);
  const answer = await disconnected.then((r) => r?.json()).catch(() => null);
  const gone = await waitFor(page, (row) => /not connected/.test(document.querySelector(row)?.textContent || ""), linearRow);
  check("the confirm disconnects (the key removed); the row then reads not connected",
    answer?.ok === true && gone && (await fetchJson(`${url}/api/settings/status`)).integrations.find((e) => e.id === "linear").configured === false,
    JSON.stringify(answer));
  const noMark = await page.evaluate((key) => ({ mark: localStorage.getItem(key), chipHidden: document.querySelector("#linearWidget").hidden }), MARK_KEY);
  check("no reconnect mark: the (off) Linear chip stays hidden after the Disconnect", noMark.mark === null && noMark.chipHidden === true, JSON.stringify(noMark));

  // --- a toggle PATCHes and shows "restart to apply" ----------------------------------
  const before = requests.length;
  const wasOn = await page.evaluate((selector) => document.querySelector(selector)?.checked, rowSelector("integrations.ticketWorktrees.enabled"));
  const patched = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH", { timeout: 8000 }).catch(() => null);
  await page.click(rowSelector("integrations.ticketWorktrees.enabled"));
  const patch = await patched.then(async (r) => r && ({ status: r.status(), body: await r.json(), sent: r.request().postData() }));
  const restartShown = await waitFor(page, () => {
    const row = document.querySelector('[data-integration-row="ticketWorktrees"]');
    return row?.querySelector(".settings-tag.is-restart") && document.querySelector(".settings-restart");
  });
  const restartUi = await page.evaluate(() => ({
    bar: document.querySelector(".settings-restart")?.textContent || "",
    button: Boolean(document.querySelector('.settings-restart [data-act="restart"]')),
  }));
  check("a toggle PATCHes its key and shows restart to apply (the bar names it)",
    patch?.status === 200 && JSON.parse(patch.sent || "{}")["integrations.ticketWorktrees.enabled"] === !wasOn &&
      patch.body.restartRequired.includes("integrations.ticketWorktrees.enabled") && restartShown &&
      restartUi.bar.includes("integrations.ticketWorktrees.enabled") && requests.length > before, JSON.stringify({ patch, restartUi }));
  check("no Restart button without the requests plugin's server-restart service (the plugin is off): the CLI line instead",
    restartUi.button === false && restartUi.bar.includes("scripts/server.sh restart"), restartUi.bar);

  // --- Linear on: workspaceSlice.config.integrations follows, Connect offered ---------------------
  const linearPatch = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH", { timeout: 8000 }).catch(() => null);
  await page.click(rowSelector("integrations.linear.enabled"));
  await linearPatch;
  const chipBefore = await page.evaluate(() => document.querySelector("#linearWidget").hidden);
  const linearOn = await waitFor(page, async () => {
    const { workspaceSlice } = await import("/js/core/state.js");
    return workspaceSlice.get().config.integrations.linear?.enabled === true &&
      document.querySelector('#settingsPageBody form[data-act="connect"][data-cred="linear"]') && !document.querySelector("#linearWidget").hidden;
  });
  check("turning Linear on re-reads /api/config (workspaceSlice.config.integrations.linear.enabled), shows its (hidden) chip and its Connect form",
    chipBefore === true && linearOn);
  check("Linear applies at once: no restart to apply on its row",
    await page.evaluate(() => !document.querySelector('[data-integration-row="linear"] .settings-tag.is-restart')));
  await page.type('#settingsPageBody form[data-cred="linear"] input[name="key"]', "lin_api_probe_fixture");
  await page.click('#settingsPageBody form[data-cred="linear"] button[type="submit"]');
  const refused = await waitFor(page, () => /didn't work \(probe\)/.test(document.querySelector('[data-integration-row="linear"]')?.textContent || ""));
  check("a refused Connect shows the server's sentence and keeps the form", refused);
  linearConnect = { status: 200, body: { ok: true, viewer: { name: "Probe Viewer" } } };
  const configReads = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/api/config")).length);
  await page.type('#settingsPageBody form[data-cred="linear"] input[name="key"]', "lin_api_probe_fixture");
  await page.click('#settingsPageBody form[data-cred="linear"] button[type="submit"]');
  const reread = await waitFor(page, (n) => performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/api/config")).length > n, configReads);
  check("an accepted Connect re-reads /api/config", reread);

  // --- a plugin settings panel ---------------------------------------------------------
  await page.evaluate(async () => {
    const { pluginHost } = await import("/js/core/plugin-host.js");
    pluginHost.forOwner("acme-notes").settings.register({ id: "acme-notes", title: "Acme notes", render: (el) => { el.textContent = "acme panel body"; } });
    pluginHost.forOwner("acme-broken").settings.register({ id: "acme-broken", title: "Acme broken", render: () => { throw new Error("panel boom"); } });
  });
  await page.click(rowSelector("integrations.ticketWorktrees.enabled"));
  const panels = await waitFor(page, () => {
    const text = document.querySelector('[data-section="plugins"]')?.textContent || "";
    return text.includes("acme panel body") && text.includes("This panel failed: panel boom");
  });
  check("plugin settings panels render (host.settings.register), a throwing one says so", panels);

  // --- Done -----------------------------------------------------------------------------
  const donePatch = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH" &&
    (r.request().postData() || "").includes("onboarding.completedAt"), { timeout: 8000 }).catch(() => null);
  await page.click('#settingsPageFoot [data-act="onboarding-done"]');
  const done = await donePatch.then(async (r) => r && ({ status: r.status(), body: await r.json() }));
  const closed = await waitFor(page, () => document.querySelector("#settingsPage").hidden);
  const config1 = await fetchJson(`${url}/api/config`);
  const settings1 = await fetchJson(`${url}/api/settings`);
  check("Done PATCHes onboarding.completedAt and closes; /api/config firstRun turns false",
    done?.status === 200 && done.body.changed.includes("onboarding.completedAt") && closed && config1.firstRun === false &&
      typeof settings1.onboarding?.completedAt === "string", JSON.stringify(done));

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await pluginsReady(page);
  await sleep(800);
  const afterReload = await page.evaluate(settingsState);
  check("first run opens once: after Done a reload opens nothing (the gear stays)", afterReload.open === false && afterReload.gear === true, JSON.stringify(afterReload));
  await page.click("#settingsToggle");
  await waitFor(page, () => document.querySelector('#settingsPageBody [data-section="integrations"]'));
  const plain = await page.evaluate(settingsState);
  check("the gear opens plain Settings (no checklist, no Done)",
    plain.open && plain.title === "Settings" && !plain.checklist && !plain.done, JSON.stringify(plain));
  await page.keyboard.press("Escape");
  await waitFor(page, () => document.querySelector("#settingsPage").hidden);

  // --- no key opens it -------------------------------------------------------------------
  const quietFrom = requests.length;
  const opened2 = [];
  for (const key of UNBOUND) {
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      document.querySelector("#keyboardSink")?.focus();
    });
    await page.keyboard.press(key);
    const state = await page.evaluate(async () => {
      const { pluginHost } = await import("/js/core/plugin-host.js");
      return {
        settings: !document.querySelector("#settingsPage").hidden,
        modal: document.querySelectorAll(".workspace-config:not([hidden])").length,
        pages: pluginHost.pages.list().filter((entry) => typeof entry.isOpen === "function" && entry.isOpen()).map((entry) => entry.id),
      };
    });
    if (state.settings || state.modal || state.pages.length) {
      opened2.push(`${key}${state.pages.length ? `(${state.pages.join("+")})` : ""}`);
      await page.keyboard.press("Escape");
    }
  }
  await sleep(300);
  check(`with the page closed, the ${UNBOUND.length} unbound printable keys open no page and read no /api/settings`,
    opened2.length === 0 && requests.length === quietFrom, `opened: ${opened2.join(" ")} requests: ${requests.slice(quietFrom).join(" | ")}`);

  // --- Resources (5.17): the per-terminal table ----------------------------------------------
  // An (empty) active workspace first, so the shells' workspace is not the
  // active one: Close must detach that item itself (closeTerminal only
  // detaches from the active workspace).
  const homeWs = (await postJson(`${url}/api/workspaces/create`, { name: "Probe home" })).workspace;
  await waitFor(page, async () => {
    const { workspaceSlice } = await import("/js/core/state.js");
    return Boolean(workspaceSlice.get().activeWorkspaceKey);
  });
  const resA = (await harness.createTerminal()).id;
  const resB = (await harness.createTerminal()).id;
  const resWs = (await postJson(`${url}/api/workspaces/create`, {
    name: "Probe resources",
    items: [
      { type: "terminal", ref: { terminalId: resA }, title: "build shell" },
      { type: "terminal", ref: { terminalId: resB }, title: "scratch shell" },
    ],
  })).workspace;
  // B prints a few KB, so the two transcripts differ and a sort must reorder.
  const printer = await connectTerminal(harness.port, resB);
  printer.send("seq 1 1500\r");
  await printer.waitFor(/\n1500\r?\n/, 10000).catch(() => {});
  printer.close();
  const known = await waitFor(page, async (id) => {
    const { workspaceSlice } = await import("/js/core/state.js");
    return workspaceSlice.get().workspaces.some((ws) => ws.key === id) && workspaceSlice.get().activeWorkspaceKey !== id;
  }, resWs.id);
  const diagnosticsStatus = await fetch(`${url}/api/diagnostics`, { cache: "no-store" }).then((r) => r.status).catch(() => 0);
  const needsServer = `(GET /api/diagnostics answered ${diagnosticsStatus})`;
  const deletes = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "DELETE" && pathname.startsWith("/api/terminals/")) deletes.push(pathname);
  });
  await page.click("#settingsToggle");
  const rowSel = (id) => `#settingsPageBody [data-section="resources"] tr[data-terminal-id="${id}"]`;
  const tableShown = await waitFor(page, (sels) => sels.every((sel) => document.querySelector(sel)), [rowSel(resA), rowSel(resB)]);
  const labels = await page.evaluate((sels) => sels.map((sel) => document.querySelector(`${sel} .settings-resource-name`)?.textContent.trim() || ""),
    [rowSel(resA), rowSel(resB)]);
  check(`resources: a row per probe terminal, labelled workspace › window ${needsServer}`,
    known && tableShown && labels[0] === "Probe resources › build shell" && labels[1] === "Probe resources › scratch shell",
    JSON.stringify({ known, labels, text: await page.evaluate(() => document.querySelector('[data-section="resources"]')?.textContent.replace(/\s+/g, " ").trim().slice(0, 160)) }));
  if (tableShown) {
    const byRss = await page.evaluate(resourcesView, "rss");
    check("resources: sorted by RSS, descending, by default", byRss.aria === "descending" && sortedAs(byRss.values, "desc"), JSON.stringify(byRss));
    await page.click('#settingsPageBody [data-act="res-sort"][data-sort="transcript"]');
    await waitFor(page, () => document.querySelector('[data-sort="transcript"]')?.closest("th")?.getAttribute("aria-sort") === "descending");
    const desc = await page.evaluate(resourcesView, "transcript");
    await page.click('#settingsPageBody [data-act="res-sort"][data-sort="transcript"]');
    await waitFor(page, () => document.querySelector('[data-sort="transcript"]')?.closest("th")?.getAttribute("aria-sort") === "ascending");
    const asc = await page.evaluate(resourcesView, "transcript");
    const pair = (view) => view.ids.filter((id) => id === resA || id === resB).join();
    check("resources: a header click sorts by transcript descending, a second ascending (the rows reorder; focus stays on the header)",
      desc.aria === "descending" && sortedAs(desc.values, "desc") && asc.aria === "ascending" && sortedAs(asc.values, "asc") &&
        pair(desc) === `${resB},${resA}` && pair(asc) === `${resA},${resB}` && asc.focus === "res-sort:transcript",
      JSON.stringify({ desc, asc }));

    // Close asks first; Cancel backs out; the confirm sends one DELETE.
    await page.click(`${rowSel(resB)} [data-act="res-close"]`);
    const asking = await waitFor(page, (sel) => document.querySelector(`${sel} [data-act="res-close-confirm"]`), rowSel(resB));
    await sleep(400);
    const askUi = await page.evaluate((sel) => ({
      text: document.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() || "",
      focus: document.activeElement?.dataset?.focusId || "",
    }), rowSel(resB));
    check("Close asks in its row (Close terminal? / Cancel, Cancel focused) and sends nothing",
      asking && askUi.text.includes("Close terminal?") && askUi.text.includes("Cancel") && askUi.focus === `res-close-cancel:${resB}` && deletes.length === 0,
      JSON.stringify({ askUi, deletes }));
    await page.click(`${rowSel(resB)} [data-act="res-close-cancel"]`);
    const backedOut = await waitFor(page, (sel) => document.querySelector(`${sel} [data-act="res-close"]`), rowSel(resB));
    await sleep(300);
    check("Cancel backs out: Close again, nothing sent, the terminal still there",
      backedOut && deletes.length === 0 && (await fetchJson(`${url}/api/terminals`)).terminals.some((t) => t.id === resB), JSON.stringify(deletes));
    await page.click(`${rowSel(resB)} [data-act="res-close"]`);
    await waitFor(page, (sel) => document.querySelector(`${sel} [data-act="res-close-confirm"]`), rowSel(resB));
    const deleted = page.waitForResponse((r) => r.request().method() === "DELETE" && r.url().endsWith(`/api/terminals/${resB}`), { timeout: 8000 }).catch(() => null);
    await page.click(`${rowSel(resB)} [data-act="res-close-confirm"]`);
    const deleteAnswer = await deleted;
    const rowGone = await waitFor(page, (sel) => !document.querySelector(sel) && document.querySelector('[data-section="resources"] tbody'), rowSel(resB));
    await sleep(500);
    const listed = (await fetchJson(`${url}/api/terminals`)).terminals.map((t) => t.id);
    check("the confirm sends exactly one DELETE /api/terminals/<id>; /api/terminals lacks it and its row is gone",
      deleteAnswer?.status() === 204 && deletes.length === 1 && deletes[0] === `/api/terminals/${resB}` && rowGone && !listed.includes(resB) && listed.includes(resA),
      JSON.stringify({ status: deleteAnswer?.status(), deletes, rowGone }));
    const items = await waitFor(page, async ({ wsId, gone }) => {
      const { workspaceSlice } = await import("/js/core/state.js");
      const ws = workspaceSlice.get().workspaces.find((w) => w.key === wsId);
      return ws && !ws.items.some((item) => item.ref?.terminalId === gone);
    }, { wsId: resWs.id, gone: resB });
    const stored = (await fetchJson(`${url}/api/workspaces`)).workspaces.find((ws) => ws.id === resWs.id);
    check("its item leaves its (non-active) workspace, once; the other stays",
      items && !stored.items.some((item) => item.ref?.terminalId === resB) && stored.items.some((item) => item.ref?.terminalId === resA),
      JSON.stringify(stored.items));

    // Jump: closes Settings and reveals the terminal in its workspace.
    await page.click(`${rowSel(resA)} [data-act="res-jump"]`);
    const jumped = await waitFor(page, async ({ wsId, id }) => {
      const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
      return document.querySelector("#settingsPage").hidden && workspaceSlice.get().activeWorkspaceKey === wsId &&
        layoutSlice.get().activeWindow?.type === "terminal" && layoutSlice.get().activeWindow.terminalId === id;
    }, { wsId: resWs.id, id: resA }, 10000);
    check("Jump closes Settings and reveals that terminal (its workspace active, its window focused)", jumped,
      JSON.stringify(await page.evaluate(async () => {
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        return { open: !document.querySelector("#settingsPage").hidden, active: workspaceSlice.get().activeWorkspaceKey, window: layoutSlice.get().activeWindow };
      })));
  } else {
    check(`resources: sort, Close and Jump not run: no table ${needsServer}`, false);
  }
  // Leave boot 2 nothing of this: the shell, both workspaces.
  await harness.deleteTerminal(resA).catch(() => {});
  for (const ws of [resWs, homeWs]) await postJson(`${url}/api/workspaces/delete`, { id: ws.id }).catch(() => {});
  check("boot 1: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await page.close();

  // --- boot 2: Escape dismisses the checklist ------------------------------------------------
  await harness.restart({}, { settings: FIRST_RUN });
  check("boot 2: re-seeded first-run (firstRun true)", (await fetchJson(`${url}/api/config`)).firstRun === true);
  // A dismissal the server refuses (409, as a newer settings.json answers):
  // the browser remembers it.
  const refusing = await openApp(browser, url, {
    intercept: (request) => {
      if (request.method() !== "PATCH" || !(request.postData() || "").includes("onboarding.completedAt")) return false;
      request.respond({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "probe: newer", code: "settings-newer" }) });
      return true;
    },
  });
  const refusedOpen = await waitFor(refusing.page, () => !document.querySelector("#settingsPage").hidden &&
    document.querySelector('#settingsPageBody [data-section="checklist"]'));
  await refusing.page.keyboard.press("Escape");
  const remembered = await waitFor(refusing.page, (key) => localStorage.getItem(key) === "1", DISMISSED_KEY);
  await refusing.page.reload({ waitUntil: "domcontentloaded" });
  await refusing.page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await sleep(1000);
  const stayedShut = await refusing.page.evaluate(() => document.querySelector("#settingsPage").hidden);
  check("a refused dismissal (409) is remembered by the browser: firstRun still true, yet a reload opens nothing",
    refusedOpen && remembered && stayedShut && (await fetchJson(`${url}/api/config`)).firstRun === true);
  await refusing.page.evaluate((key) => localStorage.removeItem(key), DISMISSED_KEY);
  await refusing.page.close();

  const second = await openApp(browser, url);
  const reopened = await waitFor(second.page, () => !document.querySelector("#settingsPage").hidden &&
    document.querySelector('#settingsPageBody [data-section="checklist"]'));
  check("boot 2: the checklist opens", reopened);
  const dismissPatch = second.page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PATCH", { timeout: 8000 }).catch(() => null);
  await second.page.keyboard.press("Escape");
  const dismissed = await dismissPatch.then((r) => r?.request().postData() ?? null);
  const closed2 = await waitFor(second.page, () => document.querySelector("#settingsPage").hidden);
  check("Escape dismisses the checklist and also sets completedAt (firstRun false)",
    closed2 && JSON.parse(dismissed || "{}")["onboarding.completedAt"] === true && (await fetchJson(`${url}/api/config`)).firstRun === false,
    String(dismissed));
  check("boot 2: no page errors", second.pageErrors.length === 0, second.pageErrors.slice(0, 3).join(" | "));
  await second.page.close();

  // --- a server older than 5.17, 5.14 and 5.8: GET /api/diagnostics and /api/storage 404, /api/config without build (in page) ---
  const noDiagnostics = await openApp(browser, url, {
    intercept: (request) => {
      const { pathname } = new URL(request.url());
      if (pathname === "/api/config" && request.method() === "GET") {
        void fetchJson(`${url}/api/config`).then((real) => {
          const { build: _build, ...older } = real;
          return request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(older) });
        }).catch(() => request.continue());
        return true;
      }
      if (pathname !== "/api/diagnostics" && pathname !== "/api/storage") return false;
      request.respond({ status: 404, contentType: "text/html", body: `Cannot GET ${pathname}` });
      return true;
    },
  });
  await noDiagnostics.page.click("#settingsToggle");
  const unsupported = await waitFor(noDiagnostics.page, () =>
    ["resources", "storage"].every((id) =>
      /Not supported by this server/.test(document.querySelector(`#settingsPageBody [data-section="${id}"]`)?.textContent || "")));
  const unsupportedUi = await noDiagnostics.page.evaluate(() => ({
    resources: document.querySelector('[data-section="resources"]')?.textContent.replace(/\s+/g, " ").trim() || "",
    storage: document.querySelector('[data-section="storage"]')?.textContent.replace(/\s+/g, " ").trim() || "",
    table: Boolean(document.querySelector('[data-section="resources"] table, [data-section="storage"] table')),
    apply: Boolean(document.querySelector('[data-section="storage"] [data-act="storage-apply"]')),
    loadError: Boolean(document.querySelector("#settingsPageBody > .settings-error")),
    integrations: Boolean(document.querySelector('#settingsPageBody [data-section="integrations"]')),
  }));
  check("GET /api/diagnostics and /api/storage 404: Resources and Storage say Not supported by this server (no table, no Apply now); the rest renders, no load error",
    unsupported && !unsupportedUi.table && !unsupportedUi.apply && !unsupportedUi.loadError && unsupportedUi.integrations, JSON.stringify(unsupportedUi));
  const noBuild = await noDiagnostics.page.evaluate(aboutRows);
  check("/api/config without build (a server older than 5.8): About says unknown version, no Commit row; Mode and State dir still shown",
    noBuild.Version === "unknown version" && !("Commit" in noBuild) && noBuild.Mode === "probe" && Boolean(noBuild["State dir"]),
    JSON.stringify(noBuild));
  check("no /api/diagnostics or /api/storage: no page errors", noDiagnostics.pageErrors.length === 0, noDiagnostics.pageErrors.slice(0, 3).join(" | "));
  await noDiagnostics.page.close();

  // --- the google plugin off (3.10): no Connect that could only 503 ---------------------------
  {
    const status = await fetchJson(`${url}/api/settings/status`);
    const plugins = await fetchJson(`${url}/api/plugins`);
    const gmailWantsConnect = {
      ...status,
      integrations: (status.integrations || []).map((entry) => (entry.id === "gmail" ? { ...entry, enabled: true, configured: false } : entry)),
    };
    const googleOff = {
      ...plugins,
      plugins: (plugins.plugins || []).map((entry) => (entry.id === "google"
        ? { ...entry, state: "off", reason: "env SCRIPTORIUM_PLUGIN_GOOGLE=0", registered: false } : entry)),
    };
    const answer = (bodies) => (request) => {
      const body = bodies[new URL(request.url()).pathname];
      if (request.method() !== "GET" || !body) return false;
      request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      return true;
    };
    const gmailRow = '#settingsPageBody [data-integration-row="gmail"]';
    const gmailUi = () => {
      const row = document.querySelector('#settingsPageBody [data-integration-row="gmail"]');
      return {
        connect: Boolean(row?.querySelector('form[data-act="connect"]')),
        authorize: Boolean(document.querySelector('#settingsPageBody a[href="/api/gmail/auth/start"]')),
        text: row?.textContent.replace(/\s+/g, " ").trim() || "",
      };
    };
    const on = await openApp(browser, url, { intercept: answer({ "/api/settings/status": gmailWantsConnect }) });
    await on.page.click("#settingsToggle");
    await waitFor(on.page, (sel) => document.querySelector(sel), gmailRow);
    const onUi = await on.page.evaluate(gmailUi);
    check("google plugin on, Gmail on and not connected: its row offers Connect and Authorize with Google",
      onUi.connect && onUi.authorize, JSON.stringify(onUi));
    await on.page.close();
    const off = await openApp(browser, url, {
      intercept: answer({ "/api/settings/status": gmailWantsConnect, "/api/plugins": googleOff }),
    });
    await off.page.click("#settingsToggle");
    await waitFor(off.page, (sel) => document.querySelector(sel), gmailRow);
    const offUi = await off.page.evaluate(gmailUi);
    check("google plugin off: the Gmail row offers no Connect or Authorize, tags \"google plugin off\" and names the env line",
      !offUi.connect && !offUi.authorize && /google plugin off/.test(offUi.text) && /SCRIPTORIUM_PLUGIN_GOOGLE=0/.test(offUi.text),
      JSON.stringify(offUi));
    check("google plugin off: no page errors", off.pageErrors.length === 0 && on.pageErrors.length === 0,
      [...on.pageErrors, ...off.pageErrors].slice(0, 3).join(" | "));
    await off.page.close();
  }

  // --- an old server: GET /api/settings 404 hides the gear -------------------------------------
  const old = await openApp(browser, url, {
    intercept: (request) => {
      if (new URL(request.url()).pathname !== "/api/settings") return false;
      request.respond({ status: 404, contentType: "text/html", body: "Cannot GET /api/settings" });
      return true;
    },
  });
  await sleep(1000);
  check("an old server (GET /api/settings 404) hides the gear",
    await old.page.evaluate(() => document.querySelector("#settingsToggle").hidden === true));
  check("old server: no page errors", old.pageErrors.length === 0, old.pageErrors.slice(0, 3).join(" | "));
  await old.page.close();

  await storageBoot(browser);
  await storageProvidersBoot(browser);
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // Backstop for anything started under the probe's own trees (see Hard rules).
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  if (harness?.baseDir) spawnSync("pkill", ["-f", harness.baseDir], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-settings-browser");
