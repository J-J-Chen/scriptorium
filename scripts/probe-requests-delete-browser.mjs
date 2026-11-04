#!/usr/bin/env node
// Headless browser probe for the requests console's Delete action (phase 5
// increment 5.15, plugins/requests/client/requests.js) on an isolated probe
// server with the console on (SCRIPTORIUM_REQUESTS=1).
//
// Fixtures. On disk (the server's own records, all finished, so no boot
// reconcile schedules a run): a merged request with two runs' logs (.log and
// .log.1), a followed-up, a failed, a complete one, and a merged one another
// tab deletes. In page memory (GET /api/requests and /api/requests/:id
// answered in page, never on disk: a queued or implementing record on disk
// would make the boot reconcile start an agent run): one request per
// unfinished status (queued, follow-up, implementing, merging, clarifying,
// needs-restart).
//   - Delete… is absent for each unfinished status and shown for each finished
//     one (merged, followed-up, failed, complete);
//   - Delete… asks first, in place: "Delete request?" and Cancel, Cancel
//     focused, a note naming the run logs; nothing is sent; Cancel backs out
//     (focus on Delete…), and so does Escape (the console stays open);
//   - the confirm sends exactly one DELETE /api/requests/<id> as JSON
//     (content-type application/json, body {}), the real route answers 200:
//     the row leaves the list, its neighbour (the row that slid into its
//     slot) is shown, the record and its run logs are gone on disk, the other
//     requests' files stay, its composer draft is cleared and focus stays in
//     the detail pane;
//   - a 409 request-busy (answered in page) shows the reason (run-active: the
//     agent is still running; status: only a finished request) and keeps the
//     row, focus back on Delete…;
//   - each refusal's line lasts only while its cause does, judged by the GET a
//     change event runs (a real change: POST /complete of the complete
//     request, from outside; the shown request's GET patched in page): a
//     run-active line stays while the request is busy and goes once it is
//     not; a status line goes once the status moved on; an unreachable
//     server's (the DELETE aborted in page) and an older server's go once a
//     GET answers (a change's, or the same row clicked again);
//   - an older server's 404 (express's HTML "Cannot DELETE", no JSON) and a
//     405 say "not supported by this server" and keep the row;
//   - the 5.15 server's JSON 404 request-not-found (already gone) counts as
//     removed: the row leaves and the neighbour is shown;
//   - another tab's delete (a DELETE from outside the page) reaches the page
//     by its change event: the shown request's GET answers 404 and its
//     neighbour is shown, no ghost detail and no error.
//
// Usage: node scripts/probe-requests-delete-browser.mjs [--verbose]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, reapOnExit, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");

const tmp = tmpDir("requests-delete", { reap: true });
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_WEBGL: "0",
  // The console is the owner's opt-in (phase 0 increment 0.9); probe-lib blanks it.
  SCRIPTORIUM_REQUESTS: "1",
};

const DRAFTS_KEY = "report-viewer-request-drafts-v1";
const at = (minute) => `2026-03-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

// Fictional requests. The list sorts by updatedAt (newest first) with the
// complete ones in a Completed section at the bottom, so the order is fixed.
const FAKE = [
  ["req_zdel_queued", "queued", 59],
  ["req_zdel_followup", "follow-up", 58],
  ["req_zdel_implementing", "implementing", 57],
  ["req_zdel_merging", "merging", 56],
  ["req_zdel_clarifying", "clarifying", 55],
  ["req_zdel_restart", "needs-restart", 54],
].map(([id, status, minute]) => ({ id, status, updatedAt: at(minute) }));
const REAL = {
  merged: { id: "req_zdel_merged", status: "merged", updatedAt: at(40), runs: ["run_zdel_m1", "run_zdel_m2"] },
  other: { id: "req_zdel_other", status: "merged", updatedAt: at(35), runs: ["run_zdel_o1"] },
  followed: { id: "req_zdel_followed", status: "followed-up", updatedAt: at(30), runs: ["run_zdel_u1"] },
  failed: { id: "req_zdel_failed", status: "failed", updatedAt: at(20), runs: ["run_zdel_f1"] },
  complete: { id: "req_zdel_complete", status: "complete", updatedAt: at(10), runs: ["run_zdel_c1"] },
};
const titleOf = (id) => `Delete probe ${id.slice(9)} ZDEL`;
const fullRecord = ({ id, status, updatedAt, runs = [] }) => ({
  id,
  title: titleOf(id),
  kind: "feature",
  status,
  body: `A fictional request (${status}).`,
  createdAt: "2026-03-01T09:00:00.000Z",
  updatedAt,
  needsRestart: status === "needs-restart",
  thread: [{ id: "t1", role: "user", text: `A fictional request (${status}).`, at: "2026-03-01T09:00:00.000Z" }],
  runs: runs.map((runId) => ({ runId, status: "merged" })),
  mergedCommits: [],
});
const summaryOf = (record) => ({
  id: record.id, title: record.title, kind: record.kind, status: record.status, body: record.body, updatedAt: record.updatedAt,
});

function seed(stateDir) {
  const requestsDir = path.join(stateDir, "requests");
  const runsDir = path.join(stateDir, "request-runs");
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  for (const req of Object.values(REAL)) {
    fs.writeFileSync(path.join(requestsDir, `${req.id}.json`), JSON.stringify(fullRecord(req)));
    for (const runId of req.runs) fs.writeFileSync(path.join(runsDir, `${runId}.log`), `${runId} output\n`);
  }
  // The merged request's first run rotated once.
  fs.writeFileSync(path.join(runsDir, "run_zdel_m1.log.1"), "run_zdel_m1 older output\n");
}

// The in-page answers: the fake requests join the real list; `hidden` ids
// leave it (and their GET answers 404); `overrides` patch a real request's
// GET (its status, busy) and its list row; `deleteAnswers` scripts a DELETE
// (an answer, or abort: the network failing; `after` runs as it is given).
const fakes = new Map(FAKE.map((f) => [f.id, fullRecord(f)]));
const hidden = new Set();
const overrides = new Map();
const deleteAnswers = new Map();
const deletes = [];
// GETs of /api/requests/<id> the page has had answered, by id.
const detailGets = new Map();

function intercept(url) {
  return (request) => {
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (method === "GET" && pathname === "/api/requests") {
      void fetch(`${url}/api/requests`, { cache: "no-store" })
        .then((r) => r.json())
        .then((real) => {
          const merged = [...(real.requests || []), ...[...fakes.values()].map(summaryOf)]
            .filter((r) => !hidden.has(r.id))
            .map((r) => (overrides.get(r.id)?.status ? { ...r, status: overrides.get(r.id).status } : r))
            .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
          return request.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: merged }) });
        })
        .catch(() => request.continue().catch(() => {}));
      return true;
    }
    const match = /^\/api\/requests\/([^/]+)$/.exec(pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1]);
    if (method === "GET" && (fakes.has(id) || hidden.has(id))) {
      void request.respond(hidden.has(id)
        ? { status: 404, contentType: "application/json", body: JSON.stringify({ error: "Request not found." }) }
        : { status: 200, contentType: "application/json", body: JSON.stringify({ request: fakes.get(id), busy: false }) });
      return true;
    }
    if (method === "GET" && overrides.has(id)) {
      const over = overrides.get(id);
      void fetch(`${url}/api/requests/${encodeURIComponent(id)}`, { cache: "no-store" })
        .then(async (r) => ({ status: r.status, data: await r.json() }))
        .then(({ status, data }) => {
          if (status === 200 && data?.request) {
            if (over.status) data.request.status = over.status;
            if ("busy" in over) data.busy = over.busy;
          }
          return request.respond({ status, contentType: "application/json", body: JSON.stringify(data) });
        })
        .catch(() => request.continue().catch(() => {}));
      return true;
    }
    if (method === "DELETE") {
      deletes.push({ id, type: request.headers()["content-type"] || "", body: request.postData() ?? null });
      const scripted = deleteAnswers.get(id);
      if (!scripted) return false;
      deleteAnswers.delete(id);
      if (scripted.hide) hidden.add(id);
      scripted.after?.();
      void (scripted.abort ? request.abort("failed") : request.respond(scripted.answer));
      return true;
    }
    return false;
  };
}

// The console as the page shows it.
const view = () => {
  const header = document.querySelector("#rqHeader");
  const active = document.activeElement;
  return {
    open: document.querySelector("#requestsView")?.hidden === false,
    rows: [...document.querySelectorAll("#requestsList .request-item")].map((el) => el.dataset.id),
    selected: document.querySelector("#requestsList .request-item.selected")?.dataset.id || null,
    title: header?.querySelector(".detail-title")?.textContent || "",
    acts: [...(header?.querySelectorAll("[data-act]") || [])].map((el) => el.dataset.act),
    confirmText: header?.querySelector('[data-act="delete-confirm"]')?.textContent || "",
    note: header?.querySelector(".detail-delete-note")?.textContent.replace(/\s+/g, " ").trim() || "",
    error: header?.querySelector("[data-delete-error]")?.textContent || "",
    focusAct: active?.dataset?.act || "",
    focusId: active?.id || "",
    focusInView: Boolean(active && document.querySelector("#requestsView")?.contains(active)),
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

// Select a request by its row (an in-page click: the list re-renders on every
// change) and wait for its detail.
async function show(page, id) {
  await page.evaluate((rowId) => document.querySelector(`#requestsList .request-item[data-id="${rowId}"]`)?.click(), id);
  const shown = await waitFor(page, ([rowId, title]) =>
    document.querySelector("#requestsList .request-item.selected")?.dataset.id === rowId &&
      document.querySelector("#rqHeader .detail-title")?.textContent === title, [id, titleOf(id)]);
  if (!shown) throw new Error(`request ${id} did not show`);
  return page.evaluate(view);
}

// A real mouse click on a header control (focus follows it, as for a user).
async function press(page, act) {
  await page.click(`#rqHeader [data-act="${act}"]`);
}

// Delete…, then the confirm.
async function confirmDelete(page) {
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await press(page, "delete-confirm");
}

// A real change the page hears (the complete request marked complete again,
// from outside: its status stays, the server publishes a change), then the
// shown request's GET that change runs, answered and drawn.
async function poke(page, shownId) {
  const before = detailGets.get(shownId) || 0;
  const res = await fetch(`${serverUrl}/api/requests/${REAL.complete.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ complete: true }),
  });
  const deadline = Date.now() + 8000;
  while ((detailGets.get(shownId) || 0) <= before && Date.now() < deadline) await sleep(25);
  await sleep(200);
  return res.status === 200 && (detailGets.get(shownId) || 0) > before ? page.evaluate(view) : null;
}

const exists = (rel) => fs.existsSync(path.join(harness.stateDir, rel));

let harness = null;
let browser = null;
// The probe server's base URL (poke's outside POST).
let serverUrl = "";
try {
  harness = await bootProbeServer({ env });
  reapOnExit(harness.baseDir);
  seed(harness.stateDir);
  const url = `http://127.0.0.1:${harness.port}`;
  serverUrl = url;

  browser = await launchBrowser({
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });
  await page.setRequestInterception(true);
  const handled = intercept(url);
  page.on("request", (request) => {
    if (!handled(request)) request.continue().catch(() => {});
  });
  page.on("requestfinished", (request) => {
    const match = /^\/api\/requests\/([^/]+)$/.exec(new URL(request.url()).pathname);
    if (request.method() === "GET" && match) detailGets.set(decodeURIComponent(match[1]), (detailGets.get(decodeURIComponent(match[1])) || 0) + 1);
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
  await page.evaluate(() => window.__plugins.ready());
  // A half-typed follow-up on the request about to be deleted.
  await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ composer: { req_zdel_merged: "half typed" } })), DRAFTS_KEY);
  await page.waitForSelector("#requestsToggle", { visible: true, timeout: 5000 });
  await page.click("#requestsToggle");
  const listed = await waitFor(page, (want) => document.querySelectorAll("#requestsList .request-item").length === want,
    FAKE.length + Object.keys(REAL).length);
  const first = await page.evaluate(view);
  check("the console lists the six unfinished (in page) and five finished (on disk) requests, the complete one last",
    listed && first.open && first.rows.length === 11 && first.rows.at(-1) === REAL.complete.id, JSON.stringify(first.rows));

  // --- visibility ----------------------------------------------------------------------------
  const unfinished = {};
  for (const fake of FAKE) unfinished[fake.status] = (await show(page, fake.id)).acts;
  check("Delete… is absent for each unfinished status (queued, follow-up, implementing, merging, clarifying, needs-restart)",
    Object.keys(unfinished).length === 6 && Object.values(unfinished).every((acts) => !acts.some((a) => a.startsWith("delete"))),
    JSON.stringify(unfinished));
  const finished = {};
  for (const req of [REAL.merged, REAL.followed, REAL.failed, REAL.complete]) finished[req.status] = (await show(page, req.id)).acts;
  check("Delete… is shown for each finished status (merged, followed-up, failed, complete)",
    Object.keys(finished).length === 4 && Object.values(finished).every((acts) => acts.includes("delete")), JSON.stringify(finished));
  check("nothing was sent while browsing", deletes.length === 0, JSON.stringify(deletes));

  // --- ask first; Cancel and Escape back out ----------------------------------------------------
  await show(page, REAL.merged.id);
  await press(page, "delete");
  const asked = await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]') &&
    document.activeElement?.dataset?.act === "delete-cancel");
  const ask = await page.evaluate(view);
  check("Delete… asks first, in place: \"Delete request?\" and Cancel (focused), a note naming the run logs; nothing sent",
    asked && ask.confirmText === "Delete request?" && ask.acts.includes("delete-cancel") && !ask.acts.includes("delete") &&
      /logs of its 2 runs/.test(ask.note) && deletes.length === 0, JSON.stringify(ask));
  await press(page, "delete-cancel");
  const cancelled = await waitFor(page, () => document.activeElement?.dataset?.act === "delete" &&
    !document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  check("Cancel backs out: Delete… again (focused), nothing sent", cancelled && deletes.length === 0, JSON.stringify(await page.evaluate(view)));
  await press(page, "delete");
  await waitFor(page, () => document.activeElement?.dataset?.act === "delete-cancel");
  await page.keyboard.press("Escape");
  const escaped = await waitFor(page, () => document.activeElement?.dataset?.act === "delete" &&
    !document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  const afterEscape = await page.evaluate(view);
  check("Escape backs out of the confirm and leaves the console open (focus on Delete…), nothing sent",
    escaped && afterEscape.open && afterEscape.selected === REAL.merged.id && deletes.length === 0, JSON.stringify(afterEscape));

  // --- confirm: the real route's 200 ------------------------------------------------------------
  const rowsBefore = (await page.evaluate(view)).rows;
  const slot = rowsBefore.indexOf(REAL.merged.id);
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await press(page, "delete-confirm");
  const removed = await waitFor(page, ([gone, next, title]) =>
    !document.querySelector(`#requestsList .request-item[data-id="${gone}"]`) &&
      document.querySelector("#requestsList .request-item.selected")?.dataset.id === next &&
      document.querySelector("#rqHeader .detail-title")?.textContent === title,
  [REAL.merged.id, rowsBefore[slot + 1], titleOf(rowsBefore[slot + 1])]);
  await sleep(300);
  const afterDelete = await page.evaluate(view);
  const sent = deletes.slice();
  check("the confirm sends one DELETE /api/requests/<id> as JSON (content-type application/json, body {})",
    sent.length === 1 && sent[0].id === REAL.merged.id && /^application\/json/.test(sent[0].type) && sent[0].body === "{}",
    JSON.stringify(sent));
  check("200: the row leaves the list and its neighbour (the row that slid into its slot) is shown",
    removed && afterDelete.rows.length === rowsBefore.length - 1 && afterDelete.selected === REAL.other.id,
    JSON.stringify({ before: rowsBefore, after: afterDelete.rows, selected: afterDelete.selected }));
  check("200: the record and its run logs (.log and .log.1) are gone on disk; the other requests' files stay",
    !exists(`requests/${REAL.merged.id}.json`) && !exists("request-runs/run_zdel_m1.log") && !exists("request-runs/run_zdel_m1.log.1") &&
      !exists("request-runs/run_zdel_m2.log") &&
      [REAL.other, REAL.followed, REAL.failed, REAL.complete].every((r) => exists(`requests/${r.id}.json`) && exists(`request-runs/${r.runs[0]}.log`)));
  const draft = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "{}").composer || {}, DRAFTS_KEY);
  check("200: the deleted request's composer draft is cleared", !("req_zdel_merged" in draft), JSON.stringify(draft));
  check("200: focus stays in the detail pane (never dropped to <body>)",
    afterDelete.focusInView && afterDelete.focusId === "requestsDetail", JSON.stringify({ act: afterDelete.focusAct, id: afterDelete.focusId }));

  // --- 409 request-busy: the reason, the row kept ------------------------------------------------
  const busyAnswer = (reason, status) => ({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({ ok: false, error: "This request still has a run or a merge in progress.", code: "request-busy", reason, status }),
  });
  await show(page, REAL.complete.id);
  // From the refusal on, the GET says busy (as the server's would while its run is out).
  deleteAnswers.set(REAL.complete.id, {
    answer: busyAnswer("run-active", "complete"),
    after: () => overrides.set(REAL.complete.id, { busy: true }),
  });
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await press(page, "delete-confirm");
  const refused = await waitFor(page, () => /still running/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  await sleep(500);
  const afterBusy = await page.evaluate(view);
  check("409 run-active: the reason shows (its agent is still running), the row and the detail stay, Delete… is back (focused)",
    refused && afterBusy.rows.includes(REAL.complete.id) && afterBusy.selected === REAL.complete.id &&
      afterBusy.acts.includes("delete") && afterBusy.focusAct === "delete" && deletes.length === 2 && exists(`requests/${REAL.complete.id}.json`),
    JSON.stringify(afterBusy));
  const stillBusy = await poke(page, REAL.complete.id);
  check("409 run-active: a change that leaves the request busy keeps the line",
    stillBusy && /still running/.test(stillBusy.error) && stillBusy.acts.includes("cancel"), JSON.stringify(stillBusy));
  overrides.set(REAL.complete.id, { busy: false });
  const runEnded = await poke(page, REAL.complete.id);
  const runEndedGone = await waitFor(page, () => !document.querySelector("#rqHeader [data-delete-error]"), null, 3000);
  check("409 run-active: once a change shows the request no longer busy, the line goes (Delete… stays, the row and record too)",
    runEnded && runEndedGone && !(await page.evaluate(view)).acts.includes("cancel") && (await page.evaluate(view)).acts.includes("delete") &&
      exists(`requests/${REAL.complete.id}.json`), JSON.stringify(await page.evaluate(view)));
  overrides.delete(REAL.complete.id);

  // From the refusal on, the GET says implementing (as the server's would).
  deleteAnswers.set(REAL.complete.id, {
    answer: busyAnswer("status", "implementing"),
    after: () => overrides.set(REAL.complete.id, { status: "implementing" }),
  });
  await confirmDelete(page);
  const notFinished = await waitFor(page, () => /Only a finished request/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  await sleep(300);
  const afterStatus = await page.evaluate(view);
  check("409 status: says only a finished request can be deleted (naming the status), the row stays",
    notFinished && /this one is Implementing/.test(afterStatus.error) && afterStatus.rows.includes(REAL.complete.id), JSON.stringify(afterStatus));
  const sameStatus = await poke(page, REAL.complete.id);
  check("409 status: a change with the status unchanged keeps the line", sameStatus && /this one is Implementing/.test(sameStatus.error),
    JSON.stringify(sameStatus));
  // Moved on to Failed (a move to Merged would toast "Request shipped" over the header).
  overrides.set(REAL.complete.id, { status: "failed" });
  const movedOn = await poke(page, REAL.complete.id);
  const movedOnGone = await waitFor(page, () => !document.querySelector("#rqHeader [data-delete-error]"), null, 3000);
  check("409 status: once a change shows the status moved on (Failed), the line goes",
    movedOn && movedOnGone && (await page.evaluate(view)).acts.includes("delete"), JSON.stringify(await page.evaluate(view)));
  overrides.delete(REAL.complete.id);

  // The server unreachable: the DELETE fails in page.
  deleteAnswers.set(REAL.complete.id, { abort: true });
  await confirmDelete(page);
  const unreachable = await waitFor(page, () => /Couldn't reach the server/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  const reached = await poke(page, REAL.complete.id);
  const reachedGone = await waitFor(page, () => !document.querySelector("#rqHeader [data-delete-error]"), null, 3000);
  check("a DELETE that never reached the server: \"Couldn't reach the server\", gone once a change's GET answers",
    unreachable && reached && reachedGone && exists(`requests/${REAL.complete.id}.json`), JSON.stringify(await page.evaluate(view)));
  deleteAnswers.set(REAL.complete.id, { abort: true });
  await confirmDelete(page);
  await waitFor(page, () => /Couldn't reach the server/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  await show(page, REAL.followed.id);
  check("the refusal belongs to its request: another request's header shows none", (await page.evaluate(view)).error === "");

  // --- an older server: no route -----------------------------------------------------------------
  deleteAnswers.set(REAL.followed.id, {
    answer: { status: 404, contentType: "text/html; charset=utf-8", body: `<!DOCTYPE html><pre>Cannot DELETE /api/requests/${REAL.followed.id}</pre>` },
  });
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await press(page, "delete-confirm");
  const old404 = await waitFor(page, () => /not supported by this server/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  const afterOld = await page.evaluate(view);
  check("an older server's 404 (HTML, no code): \"not supported by this server\", the row stays",
    old404 && afterOld.rows.includes(REAL.followed.id) && afterOld.selected === REAL.followed.id && exists(`requests/${REAL.followed.id}.json`),
    JSON.stringify(afterOld));
  const answered = await poke(page, REAL.followed.id);
  const answeredGone = await waitFor(page, () => !document.querySelector("#rqHeader [data-delete-error]"), null, 3000);
  check("an older server's line goes once a change's GET of the request answers", answered && answeredGone, JSON.stringify(await page.evaluate(view)));
  deleteAnswers.set(REAL.followed.id, { answer: { status: 405, contentType: "text/plain", body: "Method Not Allowed" } });
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await page.evaluate(() => {
    document.querySelector("#rqHeader [data-delete-error]")?.remove();
  });
  await press(page, "delete-confirm");
  const got405 = await waitFor(page, () => /not supported by this server/.test(document.querySelector("#rqHeader [data-delete-error]")?.textContent || ""));
  check("a 405 also says \"not supported by this server\", the row stays",
    got405 && (await page.evaluate(view)).rows.includes(REAL.followed.id) && deletes.length === 7, JSON.stringify(deletes.map((d) => d.id)));
  // The same row clicked again: selectRequest's GET answers, so the line goes.
  await show(page, REAL.followed.id);
  const reselectGone = await waitFor(page, () => !document.querySelector("#rqHeader [data-delete-error]"), null, 3000);
  check("the 405's line goes once the same request is selected again and its GET answers (Delete… stays)",
    reselectGone && (await page.evaluate(view)).acts.includes("delete") && deletes.length === 7, JSON.stringify(await page.evaluate(view)));

  // --- the 5.15 server's JSON 404: already gone ---------------------------------------------------
  await show(page, REAL.failed.id);
  const rowsAtFailed = (await page.evaluate(view)).rows;
  const failedSlot = rowsAtFailed.indexOf(REAL.failed.id);
  deleteAnswers.set(REAL.failed.id, {
    hide: true,
    answer: { status: 404, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Request not found.", code: "request-not-found" }) },
  });
  await press(page, "delete");
  await waitFor(page, () => document.querySelector('#rqHeader [data-act="delete-confirm"]'));
  await press(page, "delete-confirm");
  const gone = await waitFor(page, ([id, next]) => !document.querySelector(`#requestsList .request-item[data-id="${id}"]`) &&
    document.querySelector("#requestsList .request-item.selected")?.dataset.id === next, [REAL.failed.id, rowsAtFailed[failedSlot + 1]]);
  const afterGone = await page.evaluate(view);
  check("a JSON 404 request-not-found (already gone): the list refreshes without it and its neighbour shows, no error",
    gone && afterGone.error === "" && afterGone.selected === REAL.complete.id, JSON.stringify(afterGone));

  // --- another tab deletes the shown request ------------------------------------------------------
  await show(page, REAL.other.id);
  const rowsAtOther = (await page.evaluate(view)).rows;
  const otherNext = rowsAtOther[rowsAtOther.indexOf(REAL.other.id) + 1];
  const outside = await fetch(`${url}/api/requests/${REAL.other.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const outsideBody = await outside.json().catch(() => null);
  const followed = await waitFor(page, ([id, next, title]) => !document.querySelector(`#requestsList .request-item[data-id="${id}"]`) &&
    document.querySelector("#requestsList .request-item.selected")?.dataset.id === next &&
    document.querySelector("#rqHeader .detail-title")?.textContent === title, [REAL.other.id, otherNext, titleOf(otherNext)], 10000);
  const afterOutside = await page.evaluate(view);
  check("another tab's delete (200 from outside) reaches the page: the shown request's GET 404s and its neighbour shows, no ghost, no error",
    outside.status === 200 && outsideBody?.ok === true && followed && afterOutside.error === "" && !exists(`requests/${REAL.other.id}.json`),
    JSON.stringify({ status: outside.status, afterOutside }));

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // Backstop for anything started under the probe's own tree (see Hard rules).
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  if (harness?.baseDir) spawnSync("pkill", ["-f", harness.baseDir], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-requests-delete-browser");
