#!/usr/bin/env node
// Isolated server + headless page for Linear reactions in the Inbox and Plan
// ticket views (the plugin's legacy linear-issue-reactions.js, plan test seam):
// chips render (standard glyph, proxied workspace-emoji image, yours pressed);
// a click toggles YOUR reaction on the server; Enter/Space press a chip or add
// button only when it holds KEYBOARD focus (a mouse-focused one leaves Enter to
// the view); keyboard focus survives the re-renders a write causes and is never
// restored once the user has moved on; a keyboard pick hands focus back to the
// add button; picker keys never reach the Inbox/Plan keys; one write per target
// at a time; a failed write rolls back; a reload read before a write never
// repaints over it; and a ticket closed mid-write reopens fresh. Reads only the
// test seam: never Linear.
//
// Usage: node scripts/probe-linear-reactions-browser.mjs [--verbose] [--shots <dir>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PARROT_URL = "https://uploads.linear.app/probe/emoji/party-parrot.png";

const tmp = tmpDir("lr-fe", { reap: true });
for (const d of ["workspaces", "project"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });

const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "project"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_LINEAR_PLAN_TEST: "1",
  REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
};

// Long enough that the ticket body scrolls (Plan's j would move it).
const LONG_DESCRIPTION = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of the issue body.`).join("\n\n");

const planSeed = {
  issues: [
    {
      identifier: "ENG-128",
      title: "Reaction target",
      mine: true,
      state: "Todo",
      stateType: "unstarted",
      projectId: null,
      projectName: null,
      blocks: [],
      blockedBy: [],
      description: LONG_DESCRIPTION,
      reactions: [
        { id: "ri-1", emoji: "eyes", createdAt: "2026-09-01T11:00:00.000Z", user: { id: "u-ada", name: "Ada" } },
      ],
      comments: [
        {
          id: "cmt-rx",
          body: "React to me",
          createdAt: "2026-09-01T12:00:00.000Z",
          user: { name: "Ada" },
          reactions: [
            { id: "rc-1", emoji: "party-parrot", createdAt: "2026-09-01T12:01:00.000Z", user: { id: "u-bea", name: "Bea" } },
            { id: "rc-2", emoji: "+1", createdAt: "2026-09-01T12:02:00.000Z", user: { id: "viewer-test", name: "You" } },
            { id: "rc-3", emoji: "+1", createdAt: "2026-09-01T12:03:00.000Z", user: { id: "u-bea", name: "Bea" } },
          ],
        },
        { id: "cmt-plain", body: "Nobody reacted", createdAt: "2026-09-02T12:00:00.000Z", user: { name: "Bea" } },
      ],
    },
    {
      identifier: "ENG-129",
      title: "Another ticket",
      mine: false,
      state: "Todo",
      stateType: "unstarted",
      projectId: null,
      projectName: null,
      blocks: [],
      blockedBy: [],
      description: "Somewhere else.",
      comments: [],
    },
  ],
  emojis: [{ name: "party-parrot", url: PARROT_URL }],
  emojiFiles: { [PARROT_URL]: { type: "image/png", base64: PNG_1PX } },
};

function localStamp(hoursAgo) {
  return new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
}

const inboxSeed = {
  notifications: [
    { id: "n-rx", type: "issueNewComment", identifier: "ENG-128", title: "ENG-128 comment", createdAt: localStamp(1), readAt: null },
    { id: "n-other", type: "issueAssignedToYou", identifier: "ENG-128", title: "ENG-128 assigned", createdAt: localStamp(2), readAt: null },
    { id: "n-129", type: "issueAssignedToYou", identifier: "ENG-129", title: "ENG-129 assigned", createdAt: localStamp(3), readAt: null },
  ],
};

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
  const serverIssue = async () => (await (await fetch(`${base}/api/linear/plan/issue/ENG-128`)).json()).issue;
  const serverChips = async (commentId = "") => {
    const issue = await serverIssue();
    const groups = commentId
      ? issue?.comments?.find((row) => row.id === commentId)?.reactions || []
      : issue?.reactions || [];
    return groups.map((group) => `${group.emoji}:${group.count}:${group.mine}`).join(",");
  };
  const stats = async () => (await fetch(`${base}/api/linear/plan/_test/stats`)).json();
  const writeCalls = async () =>
    (await stats()).reactionCalls.filter((call) => /Create|Delete/.test(call.operation));
  const setReactions = async (body) => (await post("/api/linear/plan/_test/reactions", body)).ok;
  check("plan seam seeds", (await post("/api/linear/plan/_test/set", planSeed)).ok);
  check("inbox seam seeds", (await post("/api/linear/inbox/_test/set", inboxSeed)).ok);

  browser = await launchBrowser({
    // The profile goes under the harness dir, so its sweep reaps Chrome with the server.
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

  // Every ticket GET for ENG-128, and (while `delayIssueMs` is set) a response
  // computed by the server at request time but handed to the page late: a
  // reload read before a write, landing after it.
  const ISSUE_PATH = "/api/linear/plan/issue/ENG-128";
  const issueGets = [];
  const delayedLandings = [];
  let intercepting = false;
  let delayIssueMs = 0;
  page.on("request", async (req) => {
    const isIssueGet = req.method() === "GET" && new URL(req.url()).pathname === ISSUE_PATH;
    if (isIssueGet) issueGets.push(Date.now());
    if (!intercepting) return;
    if (isIssueGet && delayIssueMs) {
      try {
        const upstream = await fetch(req.url());
        const body = await upstream.text();
        await sleep(delayIssueMs);
        await req.respond({ status: upstream.status, contentType: "application/json", body });
        delayedLandings.push(Date.now());
      } catch {
        req.continue().catch(() => {});
      }
      return;
    }
    req.continue().catch(() => {});
  });

  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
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

  const chipSel = (root, commentId, emoji) =>
    `${root} .plan-issue-reaction[data-reaction-comment="${commentId}"][data-emoji="${emoji}"]`;
  const addSel = (root, commentId) => `${root} .plan-issue-reaction-add[data-reaction-comment="${commentId}"]`;
  // Chips as rendered under one view: emoji · count · pressed.
  const chips = (root, commentId = "") =>
    page.evaluate(
      (sel, cid) =>
        [...document.querySelectorAll(`${sel} .plan-issue-reaction[data-reaction-comment="${cid}"]`)]
          .map((chip) =>
            `${chip.dataset.emoji}:${chip.querySelector(".plan-issue-reaction-count")?.textContent}:${chip.getAttribute("aria-pressed") === "true"}`)
          .join(","),
      root,
      commentId,
    );
  // Every distinct chip state a target showed, as the page painted them.
  const startChipLog = (root, commentId = "") =>
    page.evaluate((sel, cid) => {
      window.__chipObserver?.disconnect();
      const read = () =>
        [...document.querySelectorAll(`${sel} .plan-issue-reaction[data-reaction-comment="${cid}"]`)]
          .map((chip) =>
            `${chip.dataset.emoji}:${chip.querySelector(".plan-issue-reaction-count")?.textContent}:${chip.getAttribute("aria-pressed") === "true"}`)
          .join(",");
      const log = [read()];
      window.__chipLog = log;
      window.__chipObserver = new MutationObserver(() => {
        const next = read();
        if (log[log.length - 1] !== next) log.push(next);
      });
      window.__chipObserver.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    }, root, commentId);
  const chipLog = () => page.evaluate(() => window.__chipLog || []);
  const pickerState = () =>
    page.evaluate(() => {
      const el = document.querySelector("#linear-reaction-picker");
      return {
        count: document.querySelectorAll("#linear-reaction-picker").length,
        open: Boolean(el && !el.hidden),
        focusInside: Boolean(el && el.contains(document.activeElement)),
        optionFocused: Boolean(document.activeElement?.matches?.("#linear-reaction-picker [data-emoji-name]")),
        exact: Boolean(el?.querySelector(".slack-message-reaction-picker-exact")),
        label: el?.getAttribute("aria-label") || "",
      };
    });
  // What holds focus: a reaction control (and whether it shows a ring), or not.
  const focusInfo = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      const control = active?.closest?.("[data-reaction-issue]");
      return {
        control: Boolean(control && control === active),
        comment: control?.dataset.reactionComment ?? null,
        emoji: control?.dataset.emoji || (control?.classList.contains("plan-issue-reaction-add") ? "(add)" : ""),
        visible: Boolean(active?.matches?.(":focus-visible")),
        tag: active?.tagName || "",
      };
    });
  const pendingCount = () =>
    page.evaluate(() => document.querySelectorAll(".plan-issue-reaction.is-pending, .plan-issue-reaction-add.is-pending").length);
  const settled = async () => {
    await waitFor(async () => (await pendingCount()) === 0);
    // The reload that follows every write re-renders once more.
    await sleep(400);
  };
  // Keyboard focus as a user gets it: after a keypress, focus() is
  // :focus-visible (Chrome's modality heuristic), exactly like Tab.
  const keyboardFocus = async (selector) => {
    await page.keyboard.press("Shift");
    await page.focus(selector);
    return page.evaluate(
      (sel) => document.activeElement === document.querySelector(sel) && document.activeElement.matches(":focus-visible"),
      selector,
    );
  };
  // A settling write re-renders the view (rows are rebuilt with innerHTML), so
  // a found node can be replaced before the click lands: retry on a detach.
  const clickSel = async (selector) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await page.click(selector);
        return;
      } catch (error) {
        if (attempt >= 5 || !/detached|not clickable|No element/i.test(error.message)) throw error;
        await sleep(100);
      }
    }
  };
  const statusText = () => page.evaluate(() => document.querySelector("#status")?.textContent || "");
  const openNotification = (id) =>
    page.evaluate((nid) => window.dispatchEvent(new CustomEvent("linear:notification-open", { cancelable: true, detail: { id: nid } })), id);

  // --- Inbox: render -------------------------------------------------------------
  const INBOX = "#linearInboxView";
  await bareCommand("a");
  await page.waitForFunction(
    (sel) => document.querySelector(sel)?.hidden === false &&
      document.querySelector(`${sel} .plan-issue-reaction[data-emoji="party-parrot"]`),
    { timeout: 10000 },
    INBOX,
  );
  check("Inbox: issue reactions render under the description", (await chips(INBOX, "")) === "eyes:1:false", await chips(INBOX, ""));
  check(
    "Inbox: comment reactions render, yours pressed",
    (await chips(INBOX, "cmt-rx")) === "party-parrot:1:false,+1:2:true",
    await chips(INBOX, "cmt-rx"),
  );
  const visuals = await page.evaluate((sel) => {
    const eyes = document.querySelector(`${sel} .plan-issue-reaction[data-emoji="eyes"]`);
    const parrot = document.querySelector(`${sel} .plan-issue-reaction[data-emoji="party-parrot"] img`);
    const quiet = document.querySelector(`${sel} .plan-issue-reaction-add.is-quiet[data-reaction-comment="cmt-plain"]`);
    return {
      glyph: eyes?.querySelector(".plan-issue-reaction-emoji")?.textContent.trim(),
      title: eyes?.title,
      parrotSrc: parrot?.getAttribute("src"),
      quietInHead: Boolean(quiet?.closest(".plan-issue-comment-head")),
    };
  }, INBOX);
  check("Inbox: standard emoji shows its glyph and who reacted", visuals.glyph === "👀" && visuals.title === "Ada reacted with :eyes:", JSON.stringify(visuals));
  // The image is loading="lazy" and the long ticket body puts it below the fold.
  await page.evaluate((sel) => document.querySelector(`${sel} .plan-issue-reaction[data-emoji="party-parrot"]`)?.scrollIntoView({ block: "center" }), INBOX);
  const parrotLoaded = await waitFor(() => page.evaluate((sel) => {
    const img = document.querySelector(`${sel} .plan-issue-reaction[data-emoji="party-parrot"] img`);
    return Boolean(img?.complete && img.naturalWidth > 0);
  }, INBOX), 3000);
  check("Inbox: workspace emoji loads through the server proxy", parrotLoaded && visuals.parrotSrc === "/api/linear/emoji/party-parrot", JSON.stringify(visuals));
  const fetches = (await stats()).emojiFetches;
  check(
    "proxy: fetched Linear's upload once, authorized, without following redirects",
    fetches.length >= 1 && fetches.every((row) => row.url === PARROT_URL && row.redirect === "manual" && row.authorized),
    JSON.stringify(fetches),
  );
  check("Inbox: a comment without reactions keeps a quiet add button in its header", visuals.quietInHead);
  await shot("1-inbox-reactions");

  // --- Inbox: mouse ------------------------------------------------------------------
  await clickSel(chipSel(INBOX, "cmt-rx", "+1"));
  await waitFor(async () => (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:1:false");
  await settled();
  check(
    "Inbox: clicking your reaction removes only yours (UI + server)",
    (await chips(INBOX, "cmt-rx")) === "party-parrot:1:false,+1:1:false" &&
      (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:1:false",
    `${await chips(INBOX, "cmt-rx")} / ${await serverChips("cmt-rx")}`,
  );
  const afterMouse = await focusInfo();
  check("Inbox: a mouse click leaves no focus parked on a reaction control", !afterMouse.control, JSON.stringify(afterMouse));

  // --- Inbox: keyboard on a chip -------------------------------------------------
  const inboxSelection = () =>
    page.evaluate((sel) => ({
      row: document.querySelector(`${sel} .inbox-row.is-selected`)?.dataset.inboxId || "",
      group: document.querySelector(sel)?.dataset.focusGroup || "",
      scroll: document.querySelector(`${sel} .plan-issue-layout`)?.scrollTop ?? -1,
    }), INBOX);
  const beforeKeys = await inboxSelection();
  check("Inbox: a keyboard-focused chip shows its focus ring", await keyboardFocus(chipSel(INBOX, "cmt-rx", "+1")));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:2:true");
  await settled();
  let focus = await focusInfo();
  check(
    "Inbox: Enter on a keyboard-focused chip toggles it (UI + server)",
    (await chips(INBOX, "cmt-rx")) === "party-parrot:1:false,+1:2:true" &&
      (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:2:true",
    `${await chips(INBOX, "cmt-rx")} / ${await serverChips("cmt-rx")}`,
  );
  check(
    "Inbox: keyboard focus stays on that chip through the write's re-renders",
    focus.control && focus.comment === "cmt-rx" && focus.emoji === "+1" && focus.visible,
    JSON.stringify(focus),
  );
  await page.keyboard.press(" ");
  await waitFor(async () => (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:1:false");
  await settled();
  focus = await focusInfo();
  check(
    "Inbox: Space presses it too, and focus stays",
    (await chips(INBOX, "cmt-rx")) === "party-parrot:1:false,+1:1:false" && focus.control && focus.emoji === "+1",
    `${await chips(INBOX, "cmt-rx")} ${JSON.stringify(focus)}`,
  );
  const afterKeys = await inboxSelection();
  check("Inbox: those keys never moved the Inbox", JSON.stringify(afterKeys) === JSON.stringify(beforeKeys), JSON.stringify({ beforeKeys, afterKeys }));

  // --- Inbox: the picker from the keyboard -----------------------------------------
  check("picker: keyboard focus on the add button", await keyboardFocus(addSel(INBOX, "cmt-rx")));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await pickerState()).open);
  let picker = await pickerState();
  check(
    "picker: Enter on the add button opens it as its own portal, focus in its search",
    picker.open && picker.count === 1 && picker.focusInside && picker.label === "React to this comment",
    JSON.stringify(picker),
  );
  check(
    "picker: the add button reports the open dialog",
    await page.$eval(addSel(INBOX, "cmt-rx"), (el) => el.getAttribute("aria-expanded") === "true"),
  );
  await waitFor(() => page.evaluate(() => Boolean(document.querySelector("#linear-reaction-picker [data-category=custom]"))), 3000);
  const custom = await page.evaluate(() => {
    document.querySelector("#linear-reaction-picker [data-category=custom]")?.click();
    const option = document.querySelector('#linear-reaction-picker [data-emoji-name="party-parrot"]');
    return { option: Boolean(option), src: option?.querySelector("img")?.getAttribute("src") || "" };
  });
  check("picker: workspace emoji appear with their proxied image", custom.option && custom.src === "/api/linear/emoji/party-parrot", JSON.stringify(custom));
  await page.focus("#linear-reaction-picker input[type=search]");
  await page.keyboard.type("smile");
  await page.keyboard.press("ArrowDown");
  picker = await pickerState();
  check("picker: ArrowDown from the search focuses a real option", picker.optionFocused, JSON.stringify(picker));
  const isolationBefore = await inboxSelection();
  for (const key of ["j", "k", "l", "h", "g", "Tab"]) await page.keyboard.press(key);
  const isolationAfter = await inboxSelection();
  picker = await pickerState();
  check(
    "picker: j/k/l/h/g/Tab on an option never reach the Inbox",
    picker.open && picker.focusInside &&
      JSON.stringify(isolationAfter) === JSON.stringify(isolationBefore),
    JSON.stringify({ isolationBefore, isolationAfter, picker }),
  );
  await page.focus("#linear-reaction-picker input[type=search]");
  await page.evaluate(() => {
    const input = document.querySelector("#linear-reaction-picker input[type=search]");
    input.value = "";
  });
  await page.keyboard.type("zzqqx_not_real");
  check("picker: no 'Use :x:' fallback for Linear", !(await pickerState()).exact);
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await pickerState()).open);
  focus = await focusInfo();
  check(
    "picker: Escape closes only the picker and returns focus to the add button",
    !(await pickerState()).open &&
      (await page.evaluate((sel) => document.querySelector(sel)?.hidden === false, INBOX)) &&
      focus.control && focus.comment === "cmt-rx" && focus.emoji === "(add)",
    JSON.stringify(focus),
  );

  await page.keyboard.press("Enter");
  await waitFor(async () => (await pickerState()).open);
  await page.keyboard.type("tada");
  await shot("2-picker");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("cmt-rx")) === "party-parrot:1:false,+1:1:false,tada:1:true");
  await settled();
  focus = await focusInfo();
  check(
    "picker: a keyboard choice adds the reaction (UI + server)",
    !(await pickerState()).open &&
      (await chips(INBOX, "cmt-rx")) === "party-parrot:1:false,+1:1:false,tada:1:true",
    await chips(INBOX, "cmt-rx"),
  );
  check(
    "picker: after a keyboard choice focus is back on the add button, not the new chip",
    focus.control && focus.comment === "cmt-rx" && focus.emoji === "(add)" && focus.visible,
    JSON.stringify(focus),
  );
  await page.keyboard.press("Enter");
  await waitFor(async () => (await pickerState()).open);
  await page.keyboard.type("tada");
  const tadaDisabled = await page.evaluate(
    () => document.querySelector('#linear-reaction-picker [data-emoji-name="tada"]')?.disabled ?? null,
  );
  check("picker: an emoji you already used is disabled", tadaDisabled === true, String(tadaDisabled));
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await pickerState()).open);

  // --- Inbox: the picker from the mouse ----------------------------------------------
  await clickSel(addSel(INBOX, ""));
  await waitFor(async () => (await pickerState()).open);
  check("picker: the issue's add button labels the dialog for the issue", (await pickerState()).label === "React to this issue");
  await page.keyboard.type("rocket");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("")) === "eyes:1:false,rocket:1:true");
  await settled();
  check(
    "Inbox: reacting to the issue itself lands on the issue",
    (await chips(INBOX, "")) === "eyes:1:false,rocket:1:true",
    `${await chips(INBOX, "")} / ${await serverChips("")}`,
  );
  focus = await focusInfo();
  check(
    "picker: opened with the mouse but chosen from the keyboard, focus goes back to the add button",
    focus.control && focus.comment === "" && focus.emoji === "(add)" && focus.visible,
    JSON.stringify(focus),
  );

  await clickSel(addSel(INBOX, "cmt-plain"));
  await waitFor(async () => (await pickerState()).open);
  await page.evaluate(() => {
    const option = [...document.querySelectorAll("#linear-reaction-picker [data-emoji-name]")].find((el) => !el.disabled);
    option?.setAttribute("data-probe-pick", "1");
  });
  await clickSel("#linear-reaction-picker [data-probe-pick]");
  await waitFor(async () => /:true$/.test(await chips(INBOX, "cmt-plain")));
  await settled();
  const plainRow = await page.evaluate((sel) => ({
    quiet: Boolean(document.querySelector(`${sel} .plan-issue-reaction-add.is-quiet[data-reaction-comment="cmt-plain"]`)),
    row: Boolean(document.querySelector(`${sel} .plan-issue-reactions[data-reaction-comment="cmt-plain"] .plan-issue-reaction-add`)),
  }), INBOX);
  check("Inbox: a first reaction moves the add button from the header into the chip row", plainRow.row && !plainRow.quiet, JSON.stringify(plainRow));
  focus = await focusInfo();
  check("picker: a mouse choice leaves focus alone", !focus.control, JSON.stringify(focus));

  // --- Inbox: focus memory ends when the user moves on ---------------------------------
  check("memo: keyboard focus on a chip", await keyboardFocus(chipSel(INBOX, "", "eyes")));
  openNotification("n-129");
  await page.waitForFunction(
    (sel) => document.querySelector(`${sel} [data-reaction-issue="ENG-129"]`) && !document.querySelector(`${sel} [data-reaction-issue="ENG-128"]`),
    { timeout: 5000 },
    INBOX,
  );
  openNotification("n-rx");
  await page.waitForFunction((sel) => document.querySelector(`${sel} .plan-issue-reaction[data-emoji="eyes"]`), { timeout: 5000 }, INBOX);
  await sleep(300);
  focus = await focusInfo();
  check("memo: after showing another ticket, coming back does not pull focus onto a chip", !focus.control, JSON.stringify(focus));

  check("memo: keyboard focus on a chip again", await keyboardFocus(chipSel(INBOX, "", "rocket")));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("")) === "eyes:1:false");
  await settled();
  focus = await focusInfo();
  check("memo: removing the last of a chip hands focus to its add button", focus.control && focus.comment === "" && focus.emoji === "(add)", JSON.stringify(focus));
  await page.keyboard.press("c");
  const composing = await page.evaluate(() => document.activeElement?.matches?.("[data-issue-compose]") || false);
  check("memo: c moves focus to the composer", composing);
  await page.keyboard.type("draft");
  // A refresh re-renders the ticket under the composer (a programmatic click:
  // no pointer press, which would end the memory by itself).
  const rerenderInbox = async () => {
    await page.evaluate((sel) => document.querySelector(`${sel} .plan-issue-reactions`)?.setAttribute("data-probe-old", "1"), INBOX);
    await page.evaluate((sel) => document.querySelector(`${sel} [data-inbox-refresh]`)?.click(), INBOX);
    const done = await waitFor(
      () => page.evaluate((sel) => !document.querySelector(`${sel} [data-probe-old]`) && Boolean(document.querySelector(`${sel} .plan-issue-reactions`)), INBOX),
      3000,
    );
    await sleep(200);
    return done;
  };
  let rerendered = await rerenderInbox();
  focus = await focusInfo();
  check("memo: once focus went to the composer, a re-render never pulls it back to a chip", rerendered && !focus.control, JSON.stringify({ rerendered, focus }));
  // Same for keyboard focus moved on to another button in the ticket.
  check("memo: keyboard focus on a chip, once more", await keyboardFocus(chipSel(INBOX, "", "eyes")));
  check("memo: keyboard focus moves on to a reply button", await keyboardFocus(`${INBOX} [data-issue-verb=reply]`));
  rerendered = await rerenderInbox();
  focus = await focusInfo();
  check("memo: once focus moved on, a re-render never pulls it back to a chip", rerendered && !focus.control, JSON.stringify({ rerendered, focus }));

  // --- Inbox: one write per target, rollback, and the write fence ------------------------
  check("hold seam set", await setReactions({ holdReactionsMs: 600 }));
  await clickSel(chipSel(INBOX, "", "eyes"));
  await clickSel(chipSel(INBOX, "", "eyes")).catch(() => {});
  await sleep(100);
  await clickSel(chipSel(INBOX, "", "eyes")).catch(() => {});
  await waitFor(async () => (await serverChips("")) === "eyes:2:true");
  await settled();
  const pendingWrites = await writeCalls();
  check(
    "pending: clicks on a chip while its write is pending send exactly one write",
    pendingWrites.length === 1 && pendingWrites[0].resilient === false && (await chips(INBOX, "")) === "eyes:2:true",
    JSON.stringify(pendingWrites),
  );

  check("failure seam set", await setReactions({ failReactions: "Linear is down", holdReactionsMs: 300 }));
  await startChipLog(INBOX, "");
  await clickSel(chipSel(INBOX, "", "eyes"));
  await waitFor(async () => /Linear is down/.test(await statusText()));
  await settled();
  check("failure: the status line carries Linear's error", /Linear is down/.test(await statusText()), await statusText());
  const failureLog = await chipLog();
  check(
    "failure: the optimistic removal showed, then rolled back to what Linear has",
    JSON.stringify(failureLog) === JSON.stringify(["eyes:2:true", "eyes:1:false", "eyes:2:true"]) &&
      (await serverChips("")) === "eyes:2:true",
    JSON.stringify(failureLog),
  );

  // Write 1 settles and starts its reload; the reload's answer is held while
  // write 2 starts. Landing after write 2's optimistic paint, it must be
  // dropped, never repainting write 1's state over it.
  check("fence seam set", await setReactions({ holdReactionsMs: 300 }));
  await page.setRequestInterception(true);
  intercepting = true;
  delayIssueMs = 1500;
  await startChipLog(INBOX, "");
  await clickSel(chipSel(INBOX, "", "eyes"));
  await waitFor(async () => (await writeCalls()).length === 1 && (await pendingCount()) === 0);
  const secondWriteAt = Date.now();
  await clickSel(chipSel(INBOX, "", "eyes"));
  await waitFor(async () => (await writeCalls()).length === 2);
  await waitFor(async () => delayedLandings.length >= 2, 6000);
  await sleep(300);
  delayIssueMs = 0;
  intercepting = false;
  await page.setRequestInterception(false);
  const fenceLog = await chipLog();
  const lateLanding = delayedLandings.some((at) => at > secondWriteAt);
  const secondPaint = fenceLog.indexOf("eyes:2:true", fenceLog.indexOf("eyes:1:false"));
  check(
    "fence: a reload read before a write lands after it and is dropped (no flicker)",
    lateLanding &&
      JSON.stringify(fenceLog) === JSON.stringify(["eyes:2:true", "eyes:1:false", "eyes:2:true"]) &&
      secondPaint === fenceLog.length - 1 &&
      (await serverChips("")) === "eyes:2:true",
    JSON.stringify({ fenceLog, lateLanding, landings: delayedLandings.length }),
  );
  check("reaction seam reset", await setReactions({}));

  // Close the Inbox from its own view.
  await page.focus(INBOX);
  await page.keyboard.press("Escape");
  await page.waitForFunction((sel) => document.querySelector(sel)?.hidden !== false, { timeout: 5000 }, INBOX);

  // --- Plan ----------------------------------------------------------------------
  const PLAN = "#linearPlanView";
  const PLAN_WINDOW = `${PLAN} .plan-issue-window[data-plan-id="ENG-128"]`;
  const openPlanWindow = async () => {
    await clickSel(`${PLAN} [data-plan-id="ENG-128"]`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (sel) => document.querySelector(`${sel} .plan-issue-reaction[data-emoji="party-parrot"]`),
      { timeout: 10000 },
      PLAN_WINDOW,
    );
  };
  const planWindowOpen = () =>
    page.evaluate((sel) => Boolean(document.querySelector(sel)) && document.querySelector("#linearPlanIssue")?.hidden === false, PLAN_WINDOW);
  const planScroll = () => page.$eval(`${PLAN_WINDOW} .plan-issue-layout`, (el) => ({ top: el.scrollTop, room: el.scrollHeight - el.clientHeight }));
  await bareCommand("z");
  await page.waitForFunction(
    (sel) => document.querySelector(sel)?.hidden === false && document.querySelector(`${sel} [data-plan-id="ENG-128"]`),
    { timeout: 10000 },
    PLAN,
  );
  await openPlanWindow();
  check(
    "Plan: the ticket window shows what Linear has",
    (await chips(PLAN_WINDOW, "cmt-rx")) === (await serverChips("cmt-rx")),
    `${await chips(PLAN_WINDOW, "cmt-rx")} / ${await serverChips("cmt-rx")}`,
  );

  check("Plan: keyboard focus on a chip", await keyboardFocus(chipSel(PLAN_WINDOW, "cmt-rx", "party-parrot")));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("cmt-rx")).startsWith("party-parrot:2:true"));
  await settled();
  focus = await focusInfo();
  check(
    "Plan: Enter on a keyboard-focused chip toggles it and keeps the ticket open",
    (await planWindowOpen()) && (await chips(PLAN_WINDOW, "cmt-rx")).startsWith("party-parrot:2:true") &&
      focus.control && focus.emoji === "party-parrot",
    `${await chips(PLAN_WINDOW, "cmt-rx")} ${JSON.stringify(focus)}`,
  );

  check("Plan: keyboard focus on the add button", await keyboardFocus(addSel(PLAN_WINDOW, "cmt-rx")));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await pickerState()).open);
  const scrollBefore = await planScroll();
  await page.keyboard.type("smile");
  await page.keyboard.press("ArrowDown");
  const optionFocused = (await pickerState()).optionFocused;
  for (const key of ["j", "j", "k", "J", "g", "f"]) await page.keyboard.press(key);
  const scrollMid = await planScroll();
  picker = await pickerState();
  check(
    "Plan: keys on a focused picker option neither scroll nor switch the ticket",
    optionFocused && picker.open && picker.optionFocused && scrollMid.top === scrollBefore.top && scrollBefore.room > 100 &&
      (await planWindowOpen()),
    JSON.stringify({ optionFocused, picker, scrollBefore, scrollMid }),
  );
  const smileName = await page.evaluate(() => document.activeElement?.dataset?.emojiName || "");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await serverChips("cmt-rx")).includes(`${smileName}:1:true`));
  await settled();
  check(
    "Plan: Enter on the option adds it, and the ticket stays open",
    Boolean(smileName) && (await planWindowOpen()) && (await chips(PLAN_WINDOW, "cmt-rx")).includes(`${smileName}:1:true`),
    `${smileName} ${await chips(PLAN_WINDOW, "cmt-rx")}`,
  );
  // The add button sits at the bottom of the long body, so the ticket is
  // scrolled to its end: k is the key that would have moved it.
  await page.keyboard.press("k");
  const scrollAfterK = await planScroll();
  check("Plan: (control) k from the add button does scroll the ticket", scrollAfterK.top < scrollBefore.top, JSON.stringify({ scrollBefore, scrollAfterK }));
  await shot("3-plan-reactions");

  // Mouse-focused: open with the mouse, close with the mouse (focus returns to
  // the add button without a ring). Enter now belongs to Plan: it closes the
  // ticket rather than reopening the picker.
  await clickSel(addSel(PLAN_WINDOW, ""));
  await waitFor(async () => (await pickerState()).open);
  await clickSel("#linear-reaction-picker .slack-message-reaction-picker-close");
  await waitFor(async () => !(await pickerState()).open);
  focus = await focusInfo();
  check("Plan: (setup) the mouse-closed picker returns focus to the add button, no ring", focus.control && focus.emoji === "(add)" && !focus.visible, JSON.stringify(focus));
  await page.keyboard.press("Enter");
  await sleep(300);
  check(
    "Plan: Enter on a mouse-focused add button closes the ticket instead",
    !(await planWindowOpen()) && !(await pickerState()).open,
    JSON.stringify(await pickerState()),
  );

  // A ticket closed while its write is pending reopens with a fresh read.
  await openPlanWindow();
  check("hold seam set (Plan)", await setReactions({ holdReactionsMs: 800 }));
  await clickSel(chipSel(PLAN_WINDOW, "", "eyes"));
  await page.keyboard.press("Escape");
  await sleep(100);
  const closedMidWrite = !(await planWindowOpen());
  await waitFor(async () => (await writeCalls()).length === 1, 3000);
  await sleep(600);
  // Linear changes while the ticket is closed (a reaction from elsewhere).
  const elsewhere = await post("/api/linear/plan/issue/ENG-128/reaction", { emoji: "heart", action: "add" });
  const getsBeforeReopen = issueGets.length;
  await openPlanWindow();
  await waitFor(async () => (await chips(PLAN_WINDOW, "")) === "eyes:1:false,heart:1:true", 3000);
  check(
    "Plan: a ticket closed mid-write reopens with a fresh read of what Linear has",
    closedMidWrite && elsewhere.ok && issueGets.length > getsBeforeReopen &&
      (await chips(PLAN_WINDOW, "")) === "eyes:1:false,heart:1:true" && (await serverChips("")) === "eyes:1:false,heart:1:true",
    JSON.stringify({ closedMidWrite, gets: issueGets.length - getsBeforeReopen, ui: await chips(PLAN_WINDOW, ""), server: await serverChips("") }),
  );
  check("reaction seam reset (Plan)", await setReactions({}));

  // Switching views closes an open picker (no pointer press involved).
  await keyboardFocus(addSel(PLAN_WINDOW, ""));
  await page.keyboard.press("Enter");
  await waitFor(async () => (await pickerState()).open);
  await sleep(800);
  await page.evaluate(() => document.querySelector("#linearInboxToggle")?.click());
  await waitFor(async () => !(await pickerState()).open, 3000);
  check("picker: switching views closes it", !(await pickerState()).open);

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-linear-reactions-browser");
