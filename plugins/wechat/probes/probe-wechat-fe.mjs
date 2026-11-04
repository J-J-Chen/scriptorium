#!/usr/bin/env node
// Isolated server + headless FE probe for the WeChat unread chip (the wechat
// plugin since phase 3 increment 3.7; scripts/probe-wechat-fe.mjs until then):
// the plugin defaults OFF on an isolated instance (a bare =1 without a fixture
// stays off) and off, /api/wechat/{unread,open} answer the host's 503 stub and
// the page has no chip; on, the routes (open argv recorded through the
// REPORT_VIEWER_WECHAT_OPEN_LOG seam: nothing is ever launched) and the chip
// its client mounts in the plugins' chip slot: hidden at 0, count only (exact,
// 99+, dot), a click that opens WeChat and re-reads, hidden while WeChat is
// closed (the API still says "stale"), the red "can't read" state, and the
// compatibility contract across the move (a 503 after a good snapshot keeps
// it shown; a first read that is a 503 stays hidden). The badge comes from the
// REPORT_VIEWER_WECHAT_FIXTURE file, rewritten mid-run: never the real app.
//
// Usage: node plugins/wechat/probes/probe-wechat-fe.mjs [--verbose] [--shots <dir>]
//   --shots writes top-bar screenshots of each chip state for a visual check.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "../../../scripts/probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;

const tmp = tmpDir("wechat-fe", { reap: true });
const fixture = path.join(tmp, "wechat-fixture.json");
const openLog = path.join(tmp, "open.log");
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const writeFixture = (value) => fs.writeFileSync(fixture, JSON.stringify(value));
writeFixture({ running: true, label: "3" });

const baseEnv = {
  // Keep a workspace boot inside the throwaway tree (like probe-filewindow-fe).
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_WECHAT: "",
  REPORT_VIEWER_WECHAT_FIXTURE: "",
};
const onEnv = {
  ...baseEnv,
  REPORT_VIEWER_WECHAT: "1",
  REPORT_VIEWER_WECHAT_FIXTURE: fixture,
  REPORT_VIEWER_WECHAT_OPEN_LOG: openLog,
};

const getJson = async (port, route) => (await fetch(`http://127.0.0.1:${port}${route}`)).json();
const getRaw = async (port, route) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: res.status, json: await res.json().catch(() => null) };
};
// The host's answer for a route of a plugin that is off (plugin-host.js).
const stubbed = (res) =>
  res.status === 503 && res.json?.ok === false && res.json.error?.code === "plugin_disabled" && res.json.error.plugin === "wechat";
const post = async (port, route, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
// A raw POST with an explicit content type (the cross-site "simple request"
// shapes). A browser's carries its Origin and Sec-Fetch-Site, so the trust wall
// (http-trust.js) answers 403 before the route; a header-less one (curl) reaches
// the route, whose own JSON-only rule answers 415.
const postRaw = async (port, route, contentType, body, { crossSite = true } = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      ...(crossSite ? { origin: "https://evil.example", "sec-fetch-site": "cross-site" } : {}),
    },
    body,
  });
  return res.status;
};
// A page-memory stand-in for the 503 an old tab gets once the plugin is off:
// window.fetch answers /api/wechat/unread with the host's stub while
// window.__wc503.on, counting each answer.
function stub503InPage() {
  const realFetch = window.fetch;
  window.__wc503 = { on: true, served: 0 };
  window.fetch = (input, init) => {
    if (window.__wc503.on && String(input?.url ?? input).includes("/api/wechat/unread")) {
      window.__wc503.served += 1;
      const body = { ok: false, error: { code: "plugin_disabled", plugin: "wechat", reason: "settings: off" } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 503, headers: { "content-type": "application/json" } }));
    }
    return realFetch(input, init);
  };
}
const openLines = () =>
  fs.existsSync(openLog) ? fs.readFileSync(openLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

async function waitFor(fn, timeoutMs, stepMs = 200) {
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
  browser = await launchBrowser({
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const pageErrors = [];
  const newPage = async () => {
    const p = await browser.newPage();
    await p.setViewport({ width: 1920, height: 900 });
    p.on("pageerror", (err) => pageErrors.push(err.message));
    p.on("console", (msg) => {
      if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
    });
    return p;
  };
  const booted = async (p, url) => {
    await p.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await p.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
    await p.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
    return p.evaluate(async () => (await window.__plugins.ready()).plugins);
  };

  // --- off by default on an isolated instance ---------------------------------
  harness = await bootProbeServer({ env: baseEnv });
  {
    const { port } = harness;
    check("isolated instance: /api/config wechat=false", (await getJson(port, "/api/config")).wechat === false);
    // The plugin is off, so its routes answer the host's stub (a server before
    // 3.7 answered {enabled:false} and a 404).
    const unread = await getRaw(port, "/api/wechat/unread");
    check("plugin off: unread answers the host's 503 stub (plugin_disabled)", stubbed(unread), JSON.stringify(unread));
    const open = await post(port, "/api/wechat/open", { target: "app" });
    check("plugin off: open answers the same 503 stub and launches nothing", stubbed(open) && openLines().length === 0, JSON.stringify(open));
    const offPage = await newPage();
    const reads = [];
    offPage.on("request", (req) => {
      if (req.url().includes("/api/wechat/")) reads.push(req.url());
    });
    const plugins = await booted(offPage, `http://127.0.0.1:${port}`);
    const offChip = await offPage.evaluate(() => {
      const w = document.querySelector("#wechatWidget");
      return { present: Boolean(w), shown: Boolean(w) && !w.hidden && getComputedStyle(w).display !== "none" };
    });
    check("plugin off: no chip on the page", !offChip.present, JSON.stringify(offChip));
    check("plugin off: the page never reads /api/wechat", reads.length === 0, reads.join(" "));
    check("plugin off: the loader ran no wechat client", !plugins.some((p) => p.id === "wechat"), JSON.stringify(plugins));
    await offPage.close();
  }
  await harness.restart({ ...baseEnv, REPORT_VIEWER_WECHAT: "1" });
  {
    const config = await getJson(harness.port, "/api/config");
    const row = config.plugins?.find((p) => p.id === "wechat");
    check("isolated =1 without a fixture stays off (never the real app): the plugin off",
      config.wechat === false && row?.state === "off", JSON.stringify(row));
  }
  await harness.shutdown();
  harness = null;

  // --- on, over the fixture ---------------------------------------------------
  harness = await bootProbeServer({ env: onEnv });
  const { port } = harness;
  check("opted in: /api/config wechat=true", (await getJson(port, "/api/config")).wechat === true);
  const snap = await getJson(port, "/api/wechat/unread");
  check(
    "unread endpoint: the badge count, nothing else",
    snap.enabled === true && snap.state === "ok" && snap.countKind === "exact" && snap.count === 3 &&
      JSON.stringify(Object.keys(snap).sort()) === JSON.stringify(["appRunning", "checkedAt", "count", "countKind", "enabled", "error", "state"]),
    JSON.stringify(snap),
  );

  const before = openLines().length;
  check("open: an empty JSON object is refused (no implicit launch)", (await post(port, "/api/wechat/open", {})).status === 400);
  check("open: an unknown target is refused", (await post(port, "/api/wechat/open", { target: "privacy" })).status === 400);
  check("open: a URL target is refused", (await post(port, "/api/wechat/open", { target: "https://evil.example" })).status === 400);
  check("open: a JSON array body is refused", (await post(port, "/api/wechat/open", [])).status === 415);
  check("open: a cross-site text/plain POST is refused by the trust wall", (await postRaw(port, "/api/wechat/open", "text/plain", "")) === 403);
  check("open: a cross-site form POST is refused by the trust wall", (await postRaw(port, "/api/wechat/open", "application/x-www-form-urlencoded", "target=app")) === 403);
  check("open: a cross-site text/plain body that looks like JSON is refused by the trust wall", (await postRaw(port, "/api/wechat/open", "text/plain", '{"target":"app"}')) === 403);
  check("open: a header-less text/plain POST still gets the route's 415", (await postRaw(port, "/api/wechat/open", "text/plain", "", { crossSite: false })) === 415);
  check("open: a header-less form POST still gets the route's 415", (await postRaw(port, "/api/wechat/open", "application/x-www-form-urlencoded", "target=app", { crossSite: false })) === 415);
  check("open: a header-less text/plain body that looks like JSON still gets the route's 415", (await postRaw(port, "/api/wechat/open", "text/plain", '{"target":"app"}', { crossSite: false })) === 415);
  check("refused opens launch nothing", openLines().length === before, JSON.stringify(openLines().slice(before)));
  const appStatus = (await post(port, "/api/wechat/open", { target: "app" })).status;
  check(
    "open: target app brings WeChat forward by bundle id",
    appStatus === 200 && openLines().length === before + 1 && openLines().at(-1)?.join(" ") === "-b com.tencent.xinWeChat",
    JSON.stringify({ appStatus, opens: openLines().slice(before) }),
  );

  // --- the chip ---------------------------------------------------------------
  const page = await newPage();
  // The probe drives every re-read itself: drop the chip's 10s poll, whose own
  // server reads would land between steps (an extra failure in the 3-strike
  // sequence, or a stale render after a step's refresh). Since 5.27 the chip's
  // everyWhileVisible arms it as the page's one 10s setInterval (WhatsApp is off
  // here and the Reviews page's 10s tick never starts), so it is matched by its
  // period, not its callback's name.
  await page.evaluateOnNewDocument(() => {
    const setIntervalReal = window.setInterval;
    window.setInterval = function (fn, ms, ...rest) {
      if (typeof fn === "function" && ms === 10000) return 0;
      return setIntervalReal.call(this, fn, ms, ...rest);
    };
  });
  const url = `http://127.0.0.1:${port}`;
  const plugins = await booted(page, url);
  check("the loader ran the wechat client (active)", plugins.some((p) => p.id === "wechat" && p.state === "active"), JSON.stringify(plugins));
  // A string: the page's own module instance, imported in the page (not by this probe).
  const refreshers = await page.evaluate('import("/js/core/plugin-host.js").then((m) => m.pluginHost.refresh.list())');
  check(
    "refresh on return: one wechat entry, its plugin's, on the default floor",
    refreshers.filter((r) => r.id === "wechat").map((r) => `${r.owner}@${r.floorMs}`).join() === "wechat@3000",
    JSON.stringify(refreshers),
  );
  const chip = () =>
    page.evaluate(() => {
      const w = document.querySelector("#wechatWidget");
      const toggle = document.querySelector("#wechatToggle");
      const shown = (el) => !el.hidden && getComputedStyle(el).display !== "none";
      return {
        hidden: w.hidden,
        classes: [...w.classList],
        count: document.querySelector("#wechatCount").textContent,
        // Everything the chip shows as text: visible children only.
        text: [...toggle.children].filter(shown).map((el) => el.textContent.trim()).filter(Boolean).join(" "),
        label: toggle.getAttribute("aria-label") || "",
        title: toggle.title || "",
        popup: toggle.hasAttribute("aria-haspopup") || Boolean(w.querySelector("[role=menu]")),
        status: document.querySelector("#wechatStatus").textContent,
        countBg: getComputedStyle(document.querySelector("#wechatCount")).backgroundColor,
        statusColor: getComputedStyle(document.querySelector("#wechatStatus")).color,
        // Mounted by its plugin in the plugins' chip slot (host.topbar.addChip),
        // its last chip (order 9100: after WhatsApp's and the requests
        // console's), right before Calendar: where index.html had it until 3.7.
        slot: w.parentElement?.id === "topBarChips" && w.dataset.chipOwner === "wechat" && !w.nextElementSibling &&
          w.parentElement.nextElementSibling?.id === "gcalWidget",
      };
    });
  // The palette's resolved colours, to pin which "!" rule actually won.
  const palette = await page.evaluate(() => {
    const out = {};
    for (const name of ["lavender", "red"]) {
      const el = document.createElement("span");
      el.style.color = `var(--${name})`;
      document.body.append(el);
      out[name] = getComputedStyle(el).color;
      el.remove();
    }
    return out;
  });
  // Re-read the badge now (the dynamic import returns the page's own module
  // instance), past the server's 1s floor; `until` waits for the render. A
  // string, as probe-whatsapp-fe's: the page's import, not this probe's.
  const refresh = async (until = null) => {
    await sleep(1100);
    await page.evaluate('import("/plugins/wechat/client/chip.js").then((m) => m.refreshWechat({ fresh: true }))');
    if (until) await page.waitForFunction(until, { timeout: 4000 }).catch(() => {});
  };
  const countIs = (text) => `!document.querySelector('#wechatWidget').hidden && document.querySelector('#wechatCount').textContent === ${JSON.stringify(text)}`;
  const chipHidden = "document.querySelector('#wechatWidget').hidden";
  const chipHas = (cls) => `document.querySelector('#wechatWidget').classList.contains(${JSON.stringify(cls)})`;
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    // Centred on the chip (other widgets load and shift it), at 3x for the glyph;
    // a hidden chip centres on the first shown widget after the chip slot
    // (Calendar: the chip is the slot's last), so the frame covers the place
    // the chip left.
    const box = await page.$eval("#wechatWidget", (el) => {
      const anchor = el.hidden ? document.querySelector("#topBarChips ~ :not([hidden])") || el.parentElement : el;
      const r = anchor.getBoundingClientRect();
      return { x: r.x - 160, y: r.y, width: r.width + 320, height: r.height };
    });
    await page.screenshot({
      path: path.join(SHOTS, `${name}.png`),
      clip: { x: Math.max(0, box.x), y: Math.max(0, box.y - 10), width: box.width, height: box.height + 20, scale: 3 },
    });
  };

  await page.waitForFunction("!document.querySelector('#wechatWidget').hidden", { timeout: 8000 });
  let c = await chip();
  check("chip: visible with the badge count, the chip slot's last chip, before Calendar", !c.hidden && c.count === "3" && c.slot, JSON.stringify(c));
  check("chip: shows only the count", c.text === "3", JSON.stringify(c.text));
  check("chip: its label says what the count is and what a click does", c.label === "3 unread WeChat messages · click to open WeChat" && c.title === c.label, c.label);
  check("chip: no dropdown (nothing to list)", c.popup === false);
  check("chip: lavender count pill (the plugin's stylesheet)", c.countBg === palette.lavender, `${c.countBg} vs ${palette.lavender}`);
  await shot("1-count");

  // An open tab across the move, or the plugin turned off under it: a 503
  // after a good snapshot keeps that snapshot shown.
  await page.evaluate(stub503InPage);
  await refresh();
  await page.waitForFunction("window.__wc503.served > 0", { timeout: 5000 });
  await sleep(300);
  c = await chip();
  check("a 503 after a good snapshot keeps it shown (same count)", !c.hidden && c.count === "3", JSON.stringify(c));
  await page.evaluate(() => {
    window.__wc503.on = false;
  });
  // A fresh page whose first read is a 503: nothing to keep, so the chip stays hidden.
  const coldPage = await newPage();
  await coldPage.evaluateOnNewDocument(stub503InPage);
  await booted(coldPage, url);
  await coldPage.waitForFunction("window.__wc503.served > 0", { timeout: 15000 });
  await sleep(300);
  const cold = await coldPage.evaluate(() => {
    const w = document.querySelector("#wechatWidget");
    return { present: Boolean(w), hidden: w ? w.hidden : null };
  });
  check("a first read that is a 503 leaves the chip hidden", cold.present && cold.hidden === true, JSON.stringify(cold));
  await coldPage.close();

  const opensBefore = openLines().length;
  const freshPolls = [];
  const onRequest = (req) => {
    if (req.url().includes("/api/wechat/unread?fresh=1")) freshPolls.push(req.url());
  };
  page.on("request", onRequest);
  await page.click("#wechatToggle");
  await waitFor(() => openLines().length > opensBefore, 3000);
  check(
    "click opens WeChat",
    openLines().length === opensBefore + 1 && openLines().at(-1)?.join(" ") === "-b com.tencent.xinWeChat",
    JSON.stringify(openLines().slice(opensBefore)),
  );
  await waitFor(() => freshPolls.length > 0, 5000);
  page.off("request", onRequest);
  check("after a click the chip re-reads without waiting for the poll", freshPolls.length > 0);

  writeFixture({ running: true, label: "1" });
  await refresh(countIs("1"));
  c = await chip();
  check("one message: singular label", c.count === "1" && c.label.startsWith("1 unread WeChat message ·"), c.label);

  writeFixture({ running: true, label: "99+" });
  await refresh(countIs("99+"));
  c = await chip();
  check("a capped badge shows 99+", c.count === "99+" && c.label.startsWith("99+ unread WeChat messages"), JSON.stringify(c));

  writeFixture({ running: true, label: "•" });
  await refresh(countIs("•"));
  c = await chip();
  check("a dot badge shows a dot (unread, no count)", !c.hidden && c.count === "•" && c.label.startsWith("Unread WeChat messages"), JSON.stringify(c));

  // WeChat running twice (a second account): lsappinfo's bundle-id read comes
  // back empty, and the chip must still count both instead of hiding as closed.
  writeFixture({ instances: ["2", "3"] });
  await refresh(countIs("5"));
  c = await chip();
  check("two WeChat instances: badges summed, not hidden as closed", !c.hidden && c.count === "5", JSON.stringify(c));

  // A crowded service header (<=1600px, service nav shown) never clips the chip.
  writeFixture({ running: true, label: "99+" });
  await refresh(countIs("99+"));
  await page.setViewport({ width: 1300, height: 900 });
  const crowded = await page.evaluate(() => {
    const nav = document.querySelector("#serviceNavigation");
    const wasHidden = nav.hidden;
    nav.hidden = false;
    const toggle = document.querySelector("#wechatToggle");
    const box = toggle.getBoundingClientRect();
    const parts = [...toggle.children].filter((el) => !el.hidden && el.getBoundingClientRect().width > 0);
    const result = {
      overflow: toggle.scrollWidth - toggle.clientWidth,
      inside: parts.every((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
      }),
      parts: parts.length,
    };
    nav.hidden = wasHidden;
    return result;
  });
  await page.setViewport({ width: 1920, height: 900 });
  check("crowded header: the glyph + count stay whole", crowded.overflow <= 1 && crowded.inside && crowded.parts === 2, JSON.stringify(crowded));

  writeFixture({ running: true, label: "" });
  await refresh(chipHidden);
  check("everything read (empty badge): chip hides", (await chip()).hidden === true);
  writeFixture({ running: true, label: "4" });
  await refresh(countIs("4"));
  writeFixture({ running: true, label: null });
  await refresh(chipHidden);
  check("never badged: chip stays hidden", (await chip()).hidden === true);

  // --- WeChat closed: no chip at all (2026-10-08: a closed WeChat is no
  // notification), though the API still reports it as stale ------------------
  writeFixture({ running: true, label: "4" });
  await refresh(countIs("4"));
  writeFixture({ running: false });
  await refresh(chipHidden);
  c = await chip();
  check(
    "closed: chip hidden, no yellow '!' or 'WeChat closed'",
    c.hidden && !c.classes.includes("is-stale") && c.status !== "WeChat closed" && !/closed/i.test(c.label),
    JSON.stringify(c),
  );
  const closedSnap = await getJson(port, "/api/wechat/unread");
  check("closed: the API still says stale (only the chip hides)", closedSnap.state === "stale" && closedSnap.appRunning === false, JSON.stringify(closedSnap));
  await shot("2-closed");
  // WeChat launches: the next read brings the count back.
  writeFixture({ running: true, label: "2" });
  await refresh(countIs("2"));
  c = await chip();
  check("once WeChat runs again the count comes back", !c.hidden && c.count === "2" && c.classes.includes("has-notifs"), JSON.stringify(c));

  // --- can't read: red "!" after a streak of failures ---------------------------
  writeFixture({ fail: true });
  await refresh();
  await refresh();
  c = await chip();
  check("1-2 failures keep the last count (no flicker)", !c.hidden && c.count === "2" && !c.classes.includes("is-error"), JSON.stringify(c));
  await refresh(chipHas("is-error"));
  c = await chip();
  check(
    "3 failures: red ! + 'Can't read WeChat', both shown",
    !c.hidden && c.classes.includes("is-error") && c.count === "!" && c.status === "Can't read WeChat" && c.text === "! Can't read WeChat" &&
      c.countBg === palette.red && c.statusColor === palette.red,
    JSON.stringify({ ...c, palette }),
  );
  check("read error label says it retries", /retries automatically/.test(c.label), c.label);
  await shot("3-error");
  writeFixture({ stdout: "lsappinfo 9: a new format" });
  await refresh("/changed how it reports/.test(document.querySelector('#wechatToggle').title)");
  c = await chip();
  check("an unknown lsappinfo shape: red, and the label names the cause", c.classes.includes("is-error") && /changed how it reports/.test(c.label), c.label);

  writeFixture({ running: false, installed: false });
  await refresh(chipHidden);
  check("not installed: hidden", (await chip()).hidden === true);
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-wechat-fe");
