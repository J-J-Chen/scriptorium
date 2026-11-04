// probe-api-token-browser.mjs — a real tab under API token enforcement
// (api-token.js, phase 2 increment 2.14). Standalone: `node
// scripts/probe-api-token-browser.mjs` (needs Chrome: CHROME_PATH, else a
// known install; none is a skip).
//
// An isolated enforce-mode server (bootProbeServer; its Chrome profile under
// the probe dir, both reaped on exit): the app shell is the locked page until
// `open.mjs --print --state-dir <dir>` mints a launch link; the link's
// redirect loads the app. Then the server restarts twice on the same state
// dir, and the same document (no reload, no navigation) reconnects its
// sockets and fetches /api without a 401 or the "Session expired" banner,
// while its cookie moves to each new boot's token (the ring upgrade through
// Set-Cookie on an /api response; a WebSocket cannot carry one). Last, a
// report boot then an enforce one (the flip voids the tab's token): the
// restart prober's 401 shows the "Session expired" banner.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootProbeServer, check, finish, launchBrowser, sleep, stateTokenHeaders } from "./probe-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENFORCE = { SCRIPTORIUM_API_AUTH: "enforce", REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_TASKS: "1" };
const SOCKETS = ["/api/notifications/socket", "/api/workspaces/socket", "/api/tasks/socket", "/api/events/socket"];

// Every WebSocket the document makes, and one id per document (a reload
// gives a new one), recorded from the first script on.
const HOOK = `(() => {
  window.__probeDocId = String(performance.timeOrigin) + ":" + String(Math.random()).slice(2);
  window.__probeSockets = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      window.__probeSockets.push({ url: String(args[0]), at: Date.now(), socket: this });
    }
  };
})();`;

let harness = null;
let browser = null;
try {
  harness = await bootProbeServer({ env: ENFORCE });
  const { port, stateDir } = harness;
  const origin = `http://localhost:${port}`;
  const cookieName = `scriptorium_token_${port}`;
  const tokenNow = () => stateTokenHeaders(stateDir)["x-scriptorium-token"];
  check("the probe server enforces the token", /\[api-auth\] mode=enforce\b/.test(harness.logs()));

  browser = await launchBrowser({
    dir: harness.baseDir,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(HOOK);
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations += 1;
  });
  const unauthorized = [];
  page.on("response", (response) => {
    if (response.status() === 401) unauthorized.push(new URL(response.url()).pathname);
  });

  const locked = await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  check("before a launch, the app shell is the locked page (401) and the browser holds no token cookie",
    locked?.status() === 401 && /not authorized/i.test(await page.content()) &&
      !(await page.cookies(origin)).some((c) => c.name === cookieName));

  const link = execFileSync(process.execPath, [path.join(HERE, "open.mjs"), "--print", "--state-dir", stateDir], { encoding: "utf8" }).trim();
  check("open.mjs --print names this server's localhost port", link.startsWith(`${origin}/?launch=`), link.replace(/[0-9a-f]{64}/, "<nonce>"));
  unauthorized.length = 0;
  const landed = await page.goto(link, { waitUntil: "domcontentloaded" });
  check("the launch link redirects to / and loads the app (200)", landed?.status() === 200 && page.url() === `${origin}/`, page.url());

  // The document is up once its stores' sockets are open.
  const openSince = (since) => page.evaluate((routes, t) => routes.filter((route) =>
    window.__probeSockets.some((s) => s.at >= t && s.url.includes(route) && s.socket.readyState === 1)), SOCKETS, since);
  const waitOpen = async (since, label) => {
    const deadline = Date.now() + 45_000;
    let open = [];
    while (Date.now() < deadline) {
      open = await openSince(since);
      if (open.length === SOCKETS.length) return open;
      await sleep(250);
    }
    check(`${label}: every store socket reopens`, false, `open: ${open.join(", ") || "none"}`);
    return open;
  };
  await waitOpen(0, "first load");
  const docId = await page.evaluate(() => window.__probeDocId);
  const navigationsAtLoad = navigations;
  const cookieValue = async () => (await page.cookies(origin)).find((c) => c.name === cookieName)?.value ?? null;
  check("the tab's cookie holds the current token", (await cookieValue()) === tokenNow());

  for (const n of [1, 2]) {
    const before = tokenNow();
    const restartAt = Date.now();
    await harness.restart(ENFORCE);
    const after = tokenNow();
    const open = await waitOpen(restartAt, `restart ${n}`);
    // The app's own requests (the restart prober's /api/config first) upgrade
    // the cookie before this probe sends any.
    let cookie = await cookieValue();
    for (let i = 0; i < 40 && cookie !== after; i += 1) {
      await sleep(250);
      cookie = await cookieValue();
    }
    const answer = await page.evaluate(async () => {
      const res = await fetch("/api/config", { cache: "no-store" });
      return { status: res.status, bootId: (await res.json().catch(() => ({}))).bootId ?? null };
    });
    check(`restart ${n}: a new token, the sockets reopened and /api answers 200 in the same document`,
      after && after !== before && open.length === SOCKETS.length && answer.status === 200,
      `${answer.status} ${open.length}/${SOCKETS.length}`);
    check(`restart ${n}: the app's own requests moved the cookie to the new boot's token`, cookie === after);
  }
  check("no reload and no navigation across both restarts",
    (await page.evaluate(() => window.__probeDocId)) === docId && navigations === navigationsAtLoad, `${navigations - navigationsAtLoad} navigations`);
  check("no 401 reached the tab after the launch, and no Session expired banner",
    unauthorized.length === 0 && !(await page.evaluate(() => Boolean(document.getElementById("authExpiredBanner")))), unauthorized.join(", "));

  // A report boot, then enforce again: the flip voids every earlier token, so
  // the restart prober's 401 shows the banner instead of waiting.
  const reportAt = Date.now();
  await harness.restart({ ...ENFORCE, SCRIPTORIUM_API_AUTH: "report" });
  await waitOpen(reportAt, "a report boot");
  await harness.restart(ENFORCE);
  let banner = null;
  for (let i = 0; i < 120 && !banner; i += 1) {
    banner = await page.evaluate(() => document.getElementById("authExpiredBanner")?.textContent ?? null);
    if (!banner) await sleep(250);
  }
  check("after a flip voids the tab's token, the prober's 401 shows the Session expired banner (still no reload)",
    banner === "Session expired: run npm run open in the checkout." && (await page.evaluate(() => window.__probeDocId)) === docId, String(banner));
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // Backstop for anything started under the probe's own tree (see Hard rules).
  if (harness?.baseDir) spawnSync("pkill", ["-f", harness.baseDir], { stdio: "ignore" });
  if (harness?.baseDir) fs.rmSync(harness.baseDir, { recursive: true, force: true });
}
finish("probe-api-token-browser");
