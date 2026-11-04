#!/usr/bin/env node
// Isolated server + headless page: a Linear ticket shown for a notification is
// the ticket as it is NOW, never the copy the shared issue cache read earlier
// (the linear plugin's legacy linear-client.js + linear-inbox.js + linear-plan.js over the plan
// and inbox test seams). The 2026-10-14 report: a "reaction on your comment"
// and a "status changed" notification opened a ticket read minutes before,
// without the comment, the reaction or the new status.
//   - a notification on the ticket being viewed (the Inbox poll) rereads it;
//   - a quiet poll (nothing new) never rereads, so a viewed ticket isn't polled;
//   - a toast / OS click for a notification newer than the Inbox's list (open,
//     or closed) selects that row and shows the ticket fresh;
//   - `r` rereads the ticket too, not just the list;
//   - j/k over several rows of one stale ticket rereads it once, not per row;
//   - a quiet poll past the revalidate window still rereads nothing;
//   - `d` moves to the next unread row and shows that ticket as it is now;
//   - a reread landing while you type a comment keeps the comment box focused
//     (else the rest of the typing runs as Inbox keys);
//   - the Plan rereads a ticket the Inbox read longer ago than the
//     revalidate window, and serves a just-read one from the cache;
//   - a cold page load on `#open=linear:<id>` (an OS-push click) waits for
//     plugins:ready (the linear plugin's client registers the opener, phase 3
//     increment 3.11), then opens the Inbox on that row and clears the hash;
//   - a cold `#open=wake:<id>` for a Linear WAKE task, with the plugin's client
//     held back past the task snapshot, still opens the task's URL through the
//     plugin's opener (recorded by the _LOG seam), never the WAKE modal.
// The Inbox's 20s poll is captured (setInterval with 20000ms) and fired on
// demand, so a check never passes because a real poll happened to run. A read
// is aged by moving its fetchedAt back through the app's own linear-client.js
// module (same URL, same instance), never by sleeping out the window.
// Reads only the test seams: never Linear.
//
// Usage: node scripts/probe-linear-fresh-browser.mjs [--verbose]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
// Further back than the legacy linear-client.js LINEAR_ISSUE_REVALIDATE_MS.
const AGE_MS = 60_000;

const tmp = tmpDir("lfresh", { reap: true });
for (const d of ["workspaces", "project"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });

const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "project"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_LINEAR_PLAN_TEST: "1",
  REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
};

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

// The ticket as Linear has it; each step edits this and reseeds the plan seam.
const ticket = {
  identifier: "ENG-300",
  title: "Fresh ticket",
  mine: true,
  state: "Todo",
  stateType: "unstarted",
  projectId: null,
  projectName: null,
  blocks: [],
  blockedBy: [],
  description: "The ticket body.",
  comments: [{ id: "cmt-1", body: "First look", createdAt: ago(120), user: { name: "Ada" } }],
};
const other = {
  identifier: "ENG-301",
  title: "Another ticket",
  mine: true,
  state: "Todo",
  stateType: "unstarted",
  projectId: null,
  projectName: null,
  blocks: [],
  blockedBy: [],
  description: "Somewhere else.",
  comments: [],
};
const notifications = [
  { id: "n-old", type: "issueNewComment", identifier: "ENG-300", commentId: "cmt-1", title: "ENG-300 comment", createdAt: ago(110), readAt: null },
  { id: "n-301", type: "issueAssignedToYou", identifier: "ENG-301", title: "ENG-301 assigned", createdAt: ago(180), readAt: null },
];

async function waitFor(fn, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

let harness = null;
let browser = null;
try {
  harness = await bootProbeServer({ env });
  const base = `http://127.0.0.1:${harness.port}`;
  const post = (route, body) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const seedLinear = async () => (await post("/api/linear/plan/_test/set", { issues: [ticket, other] })).ok;
  const seedInbox = async () => (await post("/api/linear/inbox/_test/set", { notifications })).ok;
  check("plan seam seeds", await seedLinear());
  check("inbox seam seeds", await seedInbox());

  // Its profile under the harness dir, so its sweep reaps Chrome with the server.
  browser = await launchBrowser({
    dir: harness.baseDir,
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
  // The Inbox poll is the only 20s interval: park it and fire it on demand.
  await page.evaluateOnNewDocument(() => {
    const native = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...rest) => {
      if (ms !== 20000 || typeof fn !== "function") return native(fn, ms, ...rest);
      window.__probeInboxPoll = () => fn(...rest);
      return native(() => {}, 2 ** 31 - 1);
    };
  });

  const ISSUE_PATH = "/api/linear/plan/issue/ENG-300";
  const issueGets = [];
  const otherGets = [];
  const inboxGets = [];
  // While `holdIssueMs` is set (request interception on), ENG-300's GET is
  // held that long, so reads asked for meanwhile overlap it.
  let holdIssueMs = 0;
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (req.method() === "GET") {
      if (url.pathname === ISSUE_PATH) issueGets.push(Date.now());
      if (url.pathname === "/api/linear/plan/issue/ENG-301") otherGets.push(Date.now());
      if (url.pathname === "/api/linear/inbox") inboxGets.push(url.search);
    }
    if (!page.__intercepting) return;
    if (req.method() === "GET" && url.pathname === ISSUE_PATH && holdIssueMs) {
      setTimeout(() => req.continue().catch(() => {}), holdIssueMs);
      return;
    }
    req.continue().catch(() => {});
  });
  const setIssueHold = async (ms) => {
    holdIssueMs = ms;
    page.__intercepting = ms > 0;
    await page.setRequestInterception(ms > 0);
  };

  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  // z, a and the linear opener are the linear plugin's client's (3.11).
  await page.evaluate(() => window.__plugins.ready());
  const bareCommand = async (key) => {
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active && active.blur && active !== document.querySelector("#keyboardSink")) active.blur();
      document.querySelector("#keyboardSink")?.focus();
    });
    await page.keyboard.press(key);
  };
  const openNotification = (id) =>
    page.evaluate(
      (nid) => window.dispatchEvent(new CustomEvent("linear:notification-open", { cancelable: true, detail: { id: nid } })),
      id,
    );
  // Fire the parked Inbox poll; false when no 20s poll was captured.
  const firePoll = () =>
    page.evaluate(() => {
      if (typeof window.__probeInboxPoll !== "function") return false;
      window.__probeInboxPoll();
      return true;
    });
  // Age a ticket's cached read past the revalidate window (true = aged).
  const ageIssue = (id) =>
    page.evaluate(
      async (key, by) => {
        const { linearIssueEntry } = await import("/plugins/linear/client/legacy/linear-client.js");
        const entry = linearIssueEntry(key);
        if (!entry?.fetchedAt) return false;
        entry.fetchedAt -= by;
        return true;
      },
      id,
      AGE_MS,
    );
  const focusInbox = () => page.evaluate(() => document.querySelector("#linearInboxView")?.focus({ preventScroll: true }));

  // What a ticket view shows: its status, its comments (and each comment's
  // reactions), and which comment is the notification's target.
  const view = (root) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const status = [...el.querySelectorAll(".plan-issue-prop")]
        .find((row) => row.querySelector("dt")?.textContent.trim() === "Status")
        ?.querySelector("dd")?.textContent.trim() || "";
      const comments = [...el.querySelectorAll(".plan-issue-comment[data-comment-id]")].map((row) => {
        const id = row.dataset.commentId;
        const chips = [...el.querySelectorAll(`.plan-issue-reaction[data-reaction-comment="${id}"]`)]
          .map((chip) => `${chip.dataset.emoji}:${chip.querySelector(".plan-issue-reaction-count")?.textContent}`)
          .join(",");
        return chips ? `${id}[${chips}]` : id;
      });
      const target = el.querySelector(".plan-issue-comment.is-target")?.dataset.commentId || "";
      const selected = document.querySelector("#linearInboxView .inbox-row.is-selected")?.dataset.inboxId || "";
      return { status, comments: comments.join(" "), target, selected };
    }, root);
  const INBOX = "#linearInboxDetail";
  const inboxView = () => view(INBOX);
  const say = (value) => JSON.stringify(value);

  // --- The Inbox reads the ticket once ------------------------------------------
  await bareCommand("a");
  const first = await waitFor(async () => {
    const v = await inboxView();
    return v?.status === "Todo" && v.comments === "cmt-1" ? v : null;
  }, 10000);
  check("Inbox: the selected notification's ticket loads", Boolean(first) && first.selected === "n-old", say(await inboxView()));

  // --- A quiet poll never rereads a ticket --------------------------------------
  let gets = issueGets.length;
  check("the Inbox's 20s poll was captured", await firePoll());
  await sleep(600);
  await firePoll();
  await sleep(600);
  check(
    "Inbox: a poll with nothing new on the ticket doesn't reread it",
    issueGets.length === gets,
    `${issueGets.length - gets} rereads`,
  );

  // --- A notification on the ticket being viewed rereads it ----------------------
  // Linear: you commented, Bea reacted to it, and the status moved on.
  ticket.state = "In Progress";
  ticket.stateType = "started";
  ticket.comments = [
    ...ticket.comments,
    {
      id: "cmt-mine",
      body: "My take on it",
      createdAt: ago(5),
      user: { id: "viewer-test", name: "You" },
      reactions: [{ id: "rc-1", emoji: "+1", createdAt: ago(1), user: { id: "u-bea", name: "Bea" } }],
    },
  ];
  notifications.unshift({ id: "n-react", type: "issueCommentReaction", identifier: "ENG-300", commentId: "cmt-mine", title: "ENG-300 reaction", createdAt: ago(1), readAt: null });
  check("seams take the reaction + status change", (await seedLinear()) && (await seedInbox()));
  gets = issueGets.length;
  await firePoll();
  const polled = await waitFor(async () => {
    const v = await inboxView();
    return v?.status === "In Progress" && v.comments === "cmt-1 cmt-mine[+1:1]" ? v : null;
  }, 5000);
  check(
    "Inbox: a new notification on the shown ticket rereads it (your comment, the reaction, the new status)",
    Boolean(polled) && polled.selected === "n-old",
    say(await inboxView()),
  );
  check("Inbox: that reread is one GET", issueGets.length - gets === 1, `${issueGets.length - gets} GETs`);
  gets = issueGets.length;
  await firePoll();
  await sleep(600);
  check("Inbox: the next quiet poll doesn't reread it again", issueGets.length === gets, `${issueGets.length - gets} rereads`);

  // --- A toast click for a notification the Inbox list doesn't hold yet ----------
  // Status change right after the reread: inside the revalidate window, and
  // newer than the list the Inbox holds (no poll runs in between).
  ticket.state = "Done";
  ticket.stateType = "completed";
  notifications.unshift({ id: "n-status", type: "issueStatusChanged", identifier: "ENG-300", title: "ENG-300 status", createdAt: new Date().toISOString(), readAt: null });
  check("seams take the status change", (await seedLinear()) && (await seedInbox()));
  const inboxReadsBefore = inboxGets.length;
  await openNotification("n-status");
  const clicked = await waitFor(async () => {
    const v = await inboxView();
    return v?.selected === "n-status" && v.status === "Done" ? v : null;
  }, 4000);
  check(
    "Inbox open: a click on a notification newer than its list selects that row and shows the ticket fresh",
    Boolean(clicked),
    say(await inboxView()),
  );
  check(
    "Inbox open: that click read the list fresh",
    inboxGets.slice(inboxReadsBefore).some((search) => /fresh=1/.test(search)),
    say(inboxGets.slice(inboxReadsBefore)),
  );

  // --- `r` rereads the ticket, not just the list ---------------------------------
  ticket.description = "Edited body.";
  ticket.comments = [...ticket.comments, { id: "cmt-quiet", body: "No notification for this one", createdAt: ago(0), user: { name: "Ada" } }];
  check("seam takes a quiet edit", await seedLinear());
  gets = issueGets.length;
  await focusInbox();
  await page.keyboard.press("r");
  const refreshed = await waitFor(async () => {
    const v = await inboxView();
    return v?.comments.includes("cmt-quiet") ? v : null;
  }, 4000);
  check("Inbox: r rereads the shown ticket", Boolean(refreshed) && issueGets.length > gets, say(await inboxView()));

  // --- A toast click with the Inbox closed --------------------------------------
  await page.keyboard.press("Escape");
  await waitFor(() => page.evaluate(() => document.querySelector("#linearInboxView")?.hidden === true), 3000);
  ticket.comments = [
    ...ticket.comments,
    { id: "cmt-reply", body: "Replying to you", createdAt: ago(0), user: { name: "Bea" }, parent: { id: "cmt-mine" } },
  ];
  notifications.unshift({ id: "n-reply", type: "issueNewComment", identifier: "ENG-300", commentId: "cmt-reply", title: "ENG-300 reply", createdAt: new Date(Date.now() + 1000).toISOString(), readAt: null });
  check("seams take a reply", (await seedLinear()) && (await seedInbox()));
  const closedReadsBefore = inboxGets.length;
  await openNotification("n-reply");
  const reopened = await waitFor(async () => {
    const v = await inboxView();
    return v?.selected === "n-reply" && v.comments.includes("cmt-reply") && v.target === "cmt-reply" ? v : null;
  }, 5000);
  check(
    "Inbox closed: a notification click opens it on that row with the ticket fresh and the comment targeted",
    Boolean(reopened),
    say(await inboxView()),
  );
  check(
    "Inbox closed: opening for a notification reads the list fresh",
    /fresh=1/.test(inboxGets[closedReadsBefore] || ""),
    say(inboxGets.slice(closedReadsBefore)),
  );

  // --- j/k over one stale ticket's rows: one reread, not one per row -------------
  // Unread now holds n-reply, n-status, n-react, n-old (all ENG-300), then n-301.
  check("ENG-300's read aged", await ageIssue("ENG-300"));
  await setIssueHold(500);
  gets = issueGets.length;
  await focusInbox();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await sleep(1200);
  await setIssueHold(0);
  const stepped = await inboxView();
  check(
    "Inbox: j/k over three rows of a stale ticket rereads it once",
    issueGets.length - gets === 1 && stepped?.selected === "n-old",
    `${issueGets.length - gets} GETs ${say(stepped)}`,
  );

  // --- A quiet poll past the revalidate window rereads nothing ------------------
  await page.click('#linearInboxView .inbox-row[data-inbox-id="n-301"][data-inbox-group="unread"]');
  await waitFor(async () => (await inboxView())?.selected === "n-301" && otherGets.length > 0, 5000);
  // Linear: ENG-300 moves on with no notification for it.
  ticket.state = "Canceled";
  ticket.stateType = "canceled";
  check("seam takes a quiet status change", await seedLinear());
  check("both reads aged", (await ageIssue("ENG-300")) && (await ageIssue("ENG-301")));
  gets = issueGets.length;
  const otherBefore = otherGets.length;
  check("the parked poll fires", await firePoll());
  await sleep(700);
  check(
    "Inbox: a quiet poll past the revalidate window rereads neither ticket",
    issueGets.length === gets && otherGets.length === otherBefore,
    `${issueGets.length - gets} + ${otherGets.length - otherBefore} rereads`,
  );

  // --- d moves to the next unread row and shows that ticket as it is now ---------
  await focusInbox();
  await page.keyboard.press("d");
  const acked = await waitFor(async () => {
    const v = await inboxView();
    return v?.selected === "n-reply" && v.status === "Canceled" ? v : null;
  }, 4000);
  check(
    "Inbox: d moves to the next unread row and rereads its stale ticket (before any poll)",
    Boolean(acked) && issueGets.length > gets,
    `${issueGets.length - gets} GETs ${say(await inboxView())}`,
  );

  // --- A reread landing mid-comment keeps the comment box focused ----------------
  const composer = () =>
    page.evaluate(() => {
      const field = document.querySelector('#linearInboxDetail [data-issue-compose="root"]');
      return { value: field?.value ?? null, focused: Boolean(field) && document.activeElement === field };
    });
  await focusInbox();
  await page.keyboard.press("c");
  await waitFor(async () => (await composer()).focused, 2000);
  await page.keyboard.type("ab");
  ticket.comments = [...ticket.comments, { id: "cmt-late", body: "While you type", createdAt: ago(0), user: { name: "Ada" } }];
  notifications.unshift({ id: "n-late", type: "issueNewComment", identifier: "ENG-300", commentId: "cmt-late", title: "ENG-300 late", createdAt: new Date(Date.now() + 2000).toISOString(), readAt: null });
  check("seams take a comment while you type", (await seedLinear()) && (await seedInbox()));
  gets = issueGets.length;
  await firePoll();
  await waitFor(async () => (await inboxView())?.comments.includes("cmt-late"), 4000);
  // j/k would move the Inbox selection if focus had fallen out of the box.
  await page.keyboard.type("jj");
  const typed = await composer();
  const afterTyping = await inboxView();
  check(
    "Inbox: a reread landing while you type keeps the comment box focused and the keys in it",
    issueGets.length - gets === 1 && afterTyping?.comments.includes("cmt-late") &&
      typed.focused && typed.value === "abjj" && afterTyping.selected === "n-reply",
    `${issueGets.length - gets} GETs ${say({ typed, afterTyping })}`,
  );
  await page.evaluate(() => {
    const field = document.querySelector('#linearInboxDetail [data-issue-compose="root"]');
    if (!field) return;
    field.value = "";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.keyboard.press("Escape");

  // --- Plan shares the cache: stale copies are reread, fresh ones reused ---------
  const PLAN_WINDOW = '#linearPlanView .plan-issue-window[data-plan-id="ENG-300"]';
  // The Plan list re-renders as it loads (rows rebuilt with innerHTML), so a
  // found row can be replaced before the click lands: retry on a detach.
  const clickSel = async (selector) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await page.click(selector);
        return;
      } catch (error) {
        if (attempt >= 10 || !/detached|not clickable|No element/i.test(error.message)) throw error;
        await sleep(150);
      }
    }
  };
  const showPlan = async () => {
    await bareCommand("z");
    await page.waitForFunction(
      () => document.querySelector("#linearPlanView")?.hidden === false &&
        document.querySelector('#linearPlanView [data-plan-id="ENG-300"]'),
      { timeout: 10000 },
    );
  };
  const openPlanWindow = async () => {
    await clickSel(`#linearPlanView [data-plan-id="ENG-300"]`);
    await page.keyboard.press("Enter");
    await page.waitForFunction((sel) => document.querySelector(sel), { timeout: 10000 }, PLAN_WINDOW);
  };
  const closeInbox = async () => {
    await page.focus("#linearInboxView");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden !== false, { timeout: 5000 });
  };
  const closePlan = async () => {
    await page.keyboard.press("Escape");
    await waitFor(() => page.evaluate(() => document.querySelector("#linearPlanIssue")?.hidden !== false), 3000);
    await page.focus("#linearPlanView");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("#linearPlanView")?.hidden !== false, { timeout: 5000 });
  };
  await closeInbox();
  await showPlan();
  gets = issueGets.length;
  await openPlanWindow();
  await sleep(500);
  check(
    "Plan: a ticket the Inbox just read opens from the cache, no reread",
    issueGets.length === gets && (await view(PLAN_WINDOW))?.comments.includes("cmt-late"),
    `${issueGets.length - gets} GETs ${say(await view(PLAN_WINDOW))}`,
  );
  // Closing the Plan window forgets its copies; the Inbox reads ENG-300 again.
  await closePlan();
  await bareCommand("a");
  await waitFor(async () => (await inboxView())?.status === "Canceled", 5000);
  ticket.state = "Triage";
  ticket.stateType = "triage";
  check("seam takes another quiet status change", await seedLinear());
  check("the Inbox's read aged", await ageIssue("ENG-300"));
  await closeInbox();
  await showPlan();
  gets = issueGets.length;
  await openPlanWindow();
  const planFresh = await waitFor(async () => (await view(PLAN_WINDOW))?.status === "Triage", 4000);
  check(
    "Plan: a ticket the Inbox read longer ago than the revalidate window is reread on open",
    Boolean(planFresh) && issueGets.length - gets === 1,
    `${issueGets.length - gets} GETs ${say(await view(PLAN_WINDOW))}`,
  );
  await closePlan();

  // --- A cold load on #open=linear:<id> waits for the plugin's opener -----------
  {
    const cold = await browser.newPage();
    await cold.setViewport({ width: 1600, height: 1000 });
    const coldErrors = [];
    cold.on("pageerror", (err) => coldErrors.push(err.message));
    await cold.goto(`${base}/#open=${encodeURIComponent("linear:n-old")}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    const ready = await cold.evaluate(() => window.__plugins.ready());
    const linear = ready?.plugins?.find((plugin) => plugin.id === "linear");
    const landed = await waitFor(() => cold.evaluate(() => {
      const viewEl = document.querySelector("#linearInboxView");
      const selected = document.querySelector("#linearInboxView .inbox-row.is-selected")?.dataset.inboxId || "";
      return viewEl?.hidden === false && selected === "n-old" && location.hash === "" ? { selected, hash: location.hash } : null;
    }), 10000);
    const at = await cold.evaluate(() => ({
      open: document.querySelector("#linearInboxView")?.hidden === false,
      selected: document.querySelector("#linearInboxView .inbox-row.is-selected")?.dataset.inboxId || "",
      hash: location.hash,
    }));
    check("a cold load on #open=linear:<id> opens the Inbox on that row once the linear plugin is active, and clears the hash",
      linear?.state === "active" && Boolean(landed) && coldErrors.length === 0, say({ linear, at, coldErrors }));
    await cold.close().catch(() => {});
  }

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));

  // --- A cold #open=wake: for a Linear task waits for the plugin's opener -------
  // The server again with WAKE on and the open route's _LOG seam (an isolated
  // instance records, never opens). The cold page holds the linear plugin's
  // client back, so the task snapshot lands first: WAKE must decline until
  // plugins:ready rather than open its modal.
  {
    await page.close().catch(() => {});
    const openLog = path.join(tmp, "linear-open.log");
    await harness.restart({ SCRIPTORIUM_TASKS: "1", REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG: openLog });
    const captured = await (await post("/api/tasks/capture", {
      title: "ENG-300 follow-up",
      source: "linear",
      sourceRef: { source: "linear", key: "ENG-300" },
      deepLink: "https://linear.app/acme/issue/ENG-300",
    })).json().catch(() => ({}));
    check("WAKE capture takes a Linear task", captured?.ok === true && typeof captured.id === "string", say(captured));
    const cold = await browser.newPage();
    await cold.setViewport({ width: 1600, height: 1000 });
    const coldErrors = [];
    cold.on("pageerror", (err) => coldErrors.push(err.message));
    let held = 0;
    await cold.setRequestInterception(true);
    cold.on("request", (req) => {
      if (new URL(req.url()).pathname === "/plugins/linear/client/index.js") {
        held += 1;
        setTimeout(() => req.continue().catch(() => {}), 2500);
        return;
      }
      req.continue().catch(() => {});
    });
    await cold.goto(`${base}/#open=${encodeURIComponent(`wake:${captured.id}`)}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    const recorded = await waitFor(() => {
      try {
        return fs.readFileSync(openLog, "utf8").includes("linear://acme/issue/ENG-300");
      } catch {
        return false;
      }
    }, 15000);
    const at = await cold.evaluate(() => ({
      wakeOpen: document.querySelector("#wakeView")?.hidden === false,
      hash: location.hash,
    }));
    check("a cold #open=wake: for a Linear task, its plugin's client held past the task snapshot, opens the URL through the plugin's opener, not the WAKE modal",
      held === 1 && Boolean(recorded) && !at.wakeOpen && at.hash === "" && coldErrors.length === 0,
      say({ held, recorded: Boolean(recorded), at, coldErrors }));
    await cold.close().catch(() => {});
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-linear-fresh-browser");
