#!/usr/bin/env node
// Isolated server + headless page: the "Disconnect…" items of the top-bar
// chips (wireDisconnectItem in public/js/widgets/frame.js, phase 2 increment
// 2.7), over a loopback fake Linear and the stored credentials of probe-lib's
// secrets seed.
//   - Linear: a right-click on the connected chip opens its dropdown with
//     "Disconnect Linear…"; the item opens a confirm step with Cancel focused;
//     Cancel goes back with the item focused; a closed dropdown forgets an
//     unanswered step;
//   - focus stays on the step's control across the widget's poll re-render
//     (innerHTML: the focused node is replaced), and across the step's own
//     pending and error re-renders (Enter on Disconnect: the in-flight buttons
//     stay focusable, a poll in flight changes nothing), so Enter never falls
//     through to <body> and the page underneath;
//   - a 404 (an older server) reads "update the server"; a 409 shows the
//     server's sentence; neither changes secrets.json;
//   - Disconnect closes the dropdown, removes the stored key and hides the
//     chip (it turned Linear off; 2.10 retired the reconnect mark that kept a
//     disconnected chip's Connect);
//   - Gmail at the authorize stage (the OAuth client alone) offers "Disconnect
//     Google…" with "Forget client credentials"; the checked box posts
//     {forgetClient: true} and the server goes back to the client stage.
// A refused answer is the page's request interception (held, for the pending
// state); every other request reaches the isolated server. Never Linear or
// Google: the fake answers on loopback.
//
// Usage: node scripts/probe-notif-disconnect-browser.mjs [--verbose]
//   (scripts/probe-notif-all.sh disconnect-browser)
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const LINEAR_KEY = "fake-linear-disconnectfe-0000";
const SENTENCE = "LINEAR_API_KEY (set in a fixture env) keeps Linear connected, so nothing was disconnected.";

const tmp = tmpDir("disconnect-fe", { reap: true });
for (const d of ["workspaces", "project"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });

// The loopback Linear: a viewer and an empty inbox for the stored key.
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    if (/\bviewer\b/.test(body)) {
      res.end(JSON.stringify({ data: { viewer: { id: "viewer-fixture", name: "Robin Fixture", organization: { urlKey: "fixture-org" } } } }));
    } else {
      res.end(JSON.stringify({ data: { notifications: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    }
  });
});
await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
const fakeBase = `http://127.0.0.1:${fake.address().port}`;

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
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
      SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "project"),
      REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
      REPORT_VIEWER_NOTIF_OS: "0",
      SCRIPTORIUM_LINEAR_API_URL: `${fakeBase}/graphql`,
      REPORT_VIEWER_GMAIL_TOKEN_BASE: fakeBase,
      REPORT_VIEWER_GMAIL_API_BASE: fakeBase,
      REPORT_VIEWER_GCAL_API_BASE: fakeBase,
      GMAIL_OAUTH_CLIENT_ID: "",
      GMAIL_OAUTH_CLIENT_SECRET: "",
    },
  });
  // Linear connected, Google at the authorize stage (its OAuth client alone).
  await harness.restart({}, {
    secrets: {
      "linear.apiKey": LINEAR_KEY,
      "google.clientId": "1001-disconnectfe.apps.googleusercontent.com",
      "google.clientSecret": "fake-client-secret-disconnectfe",
    },
  });
  const stored = () => Object.keys(JSON.parse(fs.readFileSync(harness.secretsFile, "utf8")).secrets || {});

  // The profile under the harness dir, so its sweep reaps Chrome with the server.
  browser = await launchBrowser({
    dir: harness.stateDir,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });

  // The next Disconnect POST answers `answer` ({status, body, holdMs}) here;
  // the rest reach the server. Every Disconnect POST's body is recorded.
  const posts = [];
  let answer = null;
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (!req.url().includes("/api/integrations/")) {
      void req.continue();
      return;
    }
    posts.push({ path: new URL(req.url()).pathname, body: req.postData() });
    const given = answer;
    answer = null;
    if (!given) {
      void req.continue();
      return;
    }
    setTimeout(() => {
      void req.respond({ status: given.status, contentType: given.contentType || "application/json", body: given.body });
    }, given.holdMs || 0);
  });

  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  // The chip is the linear plugin's markup (4.28b): it is in the page once its client activates.
  const connected = await waitFor(() => page.evaluate(() => document.querySelector("#linearWidget")?.classList.contains("is-empty")), 15000);
  check("fixture: the Linear chip is connected (an empty inbox)", connected);

  // The dropdown, its Disconnect item and where focus is.
  const view = (dropdown) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const item = el?.querySelector(".integration-disconnect");
    const active = document.activeElement;
    return {
      open: Boolean(el && !el.hidden),
      confirming: Boolean(item?.classList.contains("is-confirming")),
      text: item ? item.textContent.replace(/\s+/g, " ").trim() : null,
      error: item?.querySelector(".chip-connect-error")?.textContent || "",
      focused: item?.contains(active) ? active.dataset.disconnect || null : null,
      activeTag: active?.tagName || null,
      busy: item?.querySelector('[data-disconnect="confirm"]')?.getAttribute("aria-disabled") === "true",
    };
  }, dropdown);
  const show = (value) => JSON.stringify(value);
  // Tag the focused node: once it is gone, a re-render replaced it.
  const tagFocused = () => page.evaluate(() => {
    if (document.activeElement) document.activeElement.dataset.probeTag = "1";
  });
  const tagGone = () => page.evaluate(() => !document.querySelector("#linearDropdown [data-probe-tag]"));
  // The widget's 15s poll, run now through the app's own module instance.
  const pollLinear = () => page.evaluate(async () => {
    const widget = await import("/plugins/linear/client/legacy/widgets/linear.js");
    await widget.refreshLinearNotifications();
  });

  // --- the item, its confirm step and Cancel -------------------------------------
  await page.click("#linearServiceToggle", { button: "right" });
  await sleep(150);
  let state = await view("#linearDropdown");
  check("linear: a right-click opens the dropdown with the Disconnect item", state.open && state.text === "Disconnect Linear…", show(state));
  await page.click('#linearDropdown [data-disconnect="open"]');
  await sleep(100);
  state = await view("#linearDropdown");
  check("linear: the item opens its confirm step with Cancel focused, the dropdown still open",
    state.open && state.confirming && state.focused === "cancel" && /Nothing changes in Linear itself/.test(state.text), show(state));

  // --- focus across the widget's poll re-render ------------------------------------
  await tagFocused();
  await pollLinear();
  const replaced = await waitFor(tagGone, 3000);
  await sleep(50);
  state = await view("#linearDropdown");
  check("linear: a poll re-render replaces the focused Cancel and focus stays on the new one",
    replaced && state.confirming && state.focused === "cancel", show({ replaced, ...state }));

  await page.click('#linearDropdown [data-disconnect="cancel"]');
  await sleep(100);
  state = await view("#linearDropdown");
  check("linear: Cancel goes back to the item, which keeps focus", state.open && !state.confirming && state.focused === "open", show(state));
  await tagFocused();
  await pollLinear();
  await waitFor(tagGone, 3000);
  await sleep(50);
  state = await view("#linearDropdown");
  check("linear: a poll re-render keeps focus on the item too", state.focused === "open", show(state));

  await page.click('#linearDropdown [data-disconnect="open"]');
  await page.mouse.click(800, 600); // outside: the closer
  await sleep(150);
  await page.click("#linearServiceToggle", { button: "right" });
  await sleep(150);
  state = await view("#linearDropdown");
  check("linear: a closed dropdown forgets an unanswered confirm step", state.open && !state.confirming, show(state));

  // --- the keyboard path: 404, then a held 409 with a poll in flight ---------------
  await page.click('#linearDropdown [data-disconnect="open"]');
  await sleep(100);
  await page.keyboard.down("Shift");
  await page.keyboard.press("Tab");
  await page.keyboard.up("Shift");
  state = await view("#linearDropdown");
  check("linear: Shift+Tab from Cancel reaches Disconnect", state.focused === "confirm", show(state));
  answer = { status: 404, contentType: "text/html", body: "Cannot POST" };
  await page.keyboard.press("Enter");
  await waitFor(async () => (await view("#linearDropdown")).error, 3000);
  state = await view("#linearDropdown");
  check("linear: a 404 (an older server) says to update the server; focus stays on Disconnect; nothing changed",
    state.open && state.confirming && /update the server/.test(state.error) && state.focused === "confirm" &&
      stored().includes("linear.apiKey"),
    show(state));

  answer = { status: 409, body: JSON.stringify({ error: SENTENCE, code: "credential-overridden" }), holdMs: 1200 };
  await page.keyboard.press("Enter");
  const pending = await waitFor(async () => (await view("#linearDropdown")).busy, 1000);
  state = await view("#linearDropdown");
  check("linear: in flight, the step reads Disconnecting… and focus stays on its (aria-disabled) Disconnect",
    pending && /Disconnecting…/.test(state.text) && state.focused === "confirm", show(state));
  await tagFocused();
  await pollLinear();
  await waitFor(tagGone, 1000);
  await sleep(50);
  state = await view("#linearDropdown");
  check("linear: a poll re-render in flight keeps focus on Disconnect", state.busy && state.focused === "confirm", show(state));
  await waitFor(async () => (await view("#linearDropdown")).error, 4000);
  await sleep(50);
  state = await view("#linearDropdown");
  check("linear: a 409 shows the server's sentence and focus is back on the enabled Disconnect",
    state.open && state.confirming && !state.busy && state.error === SENTENCE && state.focused === "confirm", show(state));
  check("linear: neither refusal changed secrets.json", stored().includes("linear.apiKey"));

  // --- the real Disconnect: Enter on the refocused button -------------------------
  await page.keyboard.press("Enter");
  const gone = await waitFor(() => page.evaluate(() => document.querySelector("#linearWidget").hidden === true), 8000);
  state = await view("#linearDropdown");
  check("linear: Enter on it disconnects: the dropdown closes, the key goes and the chip hides (Linear is off now)",
    gone && !state.open && !stored().includes("linear.apiKey"), show({ gone, open: state.open, stored: stored() }));
  check("linear: each Disconnect posted {} to its route",
    posts.filter((entry) => entry.path === "/api/integrations/linear/disconnect").every((entry) => entry.body === "{}") &&
      posts.length === 3,
    show(posts));

  // --- Google: the authorize stage and Forget client credentials ---------------------
  await waitFor(() => page.evaluate(() => /authori[sz]e/i.test(document.querySelector("#gmailToggle")?.title || "")), 8000);
  await page.click("#gmailToggle");
  await sleep(200);
  state = await view("#gmailDropdown");
  check("gmail (authorize stage): the dropdown carries Disconnect Google…", state.open && state.text === "Disconnect Google…", show(state));
  await (await page.$('#gmailDropdown [data-disconnect="open"]'))?.click();
  await sleep(100);
  const box = await page.$('#gmailDropdown [data-disconnect="forget-client"]');
  check("gmail: the confirm step offers Forget client credentials, unchecked", Boolean(box) &&
    !(await page.evaluate(() => document.querySelector('#gmailDropdown [data-disconnect="forget-client"]').checked)));
  await box?.click();
  await (await page.$('#gmailDropdown [data-disconnect="confirm"]'))?.click();
  await waitFor(() => !stored().includes("google.clientId"), 4000);
  const googlePost = posts.filter((entry) => entry.path === "/api/integrations/google/disconnect").at(-1);
  check("gmail: the checked box posts {forgetClient: true} and the client goes",
    googlePost?.body === JSON.stringify({ forgetClient: true }) && !stored().includes("google.clientId") &&
      !stored().includes("google.clientSecret"),
    show({ googlePost, stored: stored() }));
  const setup = await page.evaluate(async () => (await (await fetch("/api/gmail/notifications")).json()).setup);
  check("gmail: the server is back at the client stage", setup === "client", setup);
  check("no page error", pageErrors.length === 0, pageErrors.join(" | "));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  await new Promise((resolve) => fake.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-notif-disconnect-browser");
