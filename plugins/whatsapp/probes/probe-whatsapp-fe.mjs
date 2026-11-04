#!/usr/bin/env node
// Isolated server + headless FE probe for the WhatsApp unread chip (the
// whatsapp plugin's client; phase 3 increment 3.6). Off by default on an
// isolated instance: /api/whatsapp/{unread,open} answer the host's 503 stub
// and the page has no chip and never reads them. On, over the fixture: the
// routes (open argv recorded through the REPORT_VIEWER_WHATSAPP_OPEN_LOG seam;
// nothing is ever launched), the connector's cards + probe-resolve in the
// notification store, and the chip itself: hidden at 0, count + @ pill only
// (no chat name or message text), dropdown cards, hidden while WhatsApp is
// closed (no "closed" state), the red "can't read" state, and the
// compatibility contract across the move (a 503
// after a good snapshot keeps it shown; a first read that is a 503 stays
// hidden). Reads ONLY the synthetic fixture store, never the user's WhatsApp.
//
// Usage: node plugins/whatsapp/probes/probe-whatsapp-fe.mjs [--verbose] [--shots <dir>]
//   --shots writes top-bar screenshots of each chip state for a visual check.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "../../../scripts/probe-lib.mjs";
import {
  OWN,
  PUSH_DATA,
  appleSeconds,
  buildWhatsappFixture,
  defaultScenario,
  execFixtureSql,
  writeFixtureDb,
} from "../../../scripts/fixtures/whatsapp-fixture.mjs";

const VERBOSE = process.argv.includes("--verbose");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;

const tmp = tmpDir("wa-fe", { reap: true });
const fx = buildWhatsappFixture(path.join(tmp, "fx"));
const openLog = path.join(tmp, "open.log");
const lockedDb = path.join(tmp, "locked.sqlite");
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });

const baseEnv = {
  // Keep a workspace boot inside the throwaway tree (like probe-filewindow-fe).
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_WHATSAPP: "",
};
const onEnv = {
  ...baseEnv,
  REPORT_VIEWER_WHATSAPP: "1",
  REPORT_VIEWER_WHATSAPP_DB: fx.dbPath,
  REPORT_VIEWER_WHATSAPP_PREFS: fx.prefsPath,
  REPORT_VIEWER_WHATSAPP_APP_RUNNING: "1",
  REPORT_VIEWER_WHATSAPP_OPEN_LOG: openLog,
  REPORT_VIEWER_NOTIF_TEST: "1",
};

const getJson = async (port, route) => (await fetch(`http://127.0.0.1:${port}${route}`)).json();
const getRaw = async (port, route) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: res.status, json: await res.json().catch(() => null) };
};
// The host's answer for a route of a plugin that is off (plugin-host.js).
const stubbed = (res) =>
  res.status === 503 && res.json?.ok === false && res.json.error?.code === "plugin_disabled" && res.json.error.plugin === "whatsapp";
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
const openLines = () =>
  fs.existsSync(openLog) ? fs.readFileSync(openLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const lastOpen = () => openLines().at(-1) || null;

// The chip mounts when the plugin's client activates (after the core boot):
// a wait reads a missing chip as not yet, and "shown" also waits for the
// plugin's stylesheet, which the loader links just before.
const CHIP_SHOWN = "document.querySelector('#whatsappWidget')?.hidden === false && Boolean(document.querySelector('link[data-plugin=\"whatsapp\"]')?.sheet)";
const CHIP_HIDDEN = "document.querySelector('#whatsappWidget')?.hidden === true";
const chipHas = (cls) => `Boolean(document.querySelector('#whatsappWidget')?.classList.contains(${JSON.stringify(cls)}))`;

// A page-memory stand-in for the 503 an old tab gets once the plugin is off:
// window.fetch answers /api/whatsapp/unread with the host's stub while
// window.__wa503.on, counting each answer.
function stub503InPage() {
  const realFetch = window.fetch;
  window.__wa503 = { on: true, served: 0 };
  window.fetch = (input, init) => {
    if (window.__wa503.on && String(input?.url ?? input).includes("/api/whatsapp/unread")) {
      window.__wa503.served += 1;
      const body = { ok: false, error: { code: "plugin_disabled", plugin: "whatsapp", reason: "settings: off" } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 503, headers: { "content-type": "application/json" } }));
    }
    return realFetch(input, init);
  };
}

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
    check("isolated instance: /api/config whatsapp=false", (await getJson(port, "/api/config")).whatsapp === false);
    // The plugin is off, so its routes answer the host's stub (a server before
    // 3.6 answered {enabled:false} and a 404).
    const unread = await getRaw(port, "/api/whatsapp/unread");
    check("plugin off: unread answers the host's 503 stub (plugin_disabled)", stubbed(unread), JSON.stringify(unread));
    const open = await post(port, "/api/whatsapp/open", { target: "app" });
    check("plugin off: open answers the same 503 stub and launches nothing", stubbed(open) && openLines().length === 0, JSON.stringify(open));
    const offPage = await newPage();
    const reads = [];
    offPage.on("request", (req) => {
      if (req.url().includes("/api/whatsapp/")) reads.push(req.url());
    });
    const plugins = await booted(offPage, `http://127.0.0.1:${port}`);
    const offChip = await offPage.evaluate(() => {
      const w = document.querySelector("#whatsappWidget");
      return { present: Boolean(w), shown: Boolean(w) && !w.hidden && getComputedStyle(w).display !== "none" };
    });
    check("plugin off: no chip on the page (absent or hidden)", !offChip.shown, JSON.stringify(offChip));
    check("plugin off: the page never reads /api/whatsapp", reads.length === 0, reads.join(" "));
    check("plugin off: the loader ran no whatsapp client", !plugins.some((p) => p.id === "whatsapp"), JSON.stringify(plugins));
    await offPage.close();
  }
  await harness.shutdown();
  harness = null;

  // --- on, over the fixture ---------------------------------------------------
  harness = await bootProbeServer({ env: onEnv });
  const { port } = harness;
  check("opted in: /api/config whatsapp=true", (await getJson(port, "/api/config")).whatsapp === true);
  const snap = await getJson(port, "/api/whatsapp/unread");
  check(
    "unread endpoint: 7 chats · 13 messages · 2 mentions, newest first",
    snap.enabled === true && snap.state === "ok" && snap.totalChats === 7 && snap.totalMessages === 13 && snap.totalMentions === 2 && snap.chats[0].name === "Mom",
    JSON.stringify({ state: snap.state, c: snap.totalChats, m: snap.totalMessages, err: snap.error }),
  );

  check("open: a listed phone DM deep-links", (await post(port, "/api/whatsapp/open", { jid: "15551112222@s.whatsapp.net" })).status === 200 && lastOpen()?.[0] === "whatsapp://send?phone=15551112222");
  await post(port, "/api/whatsapp/open", { jid: "120363000000001@g.us" });
  check("open: a group activates the app", lastOpen()?.join(" ") === "-b net.whatsapp.WhatsApp");
  const before = openLines().length;
  check("open: a jid not in the snapshot is refused", (await post(port, "/api/whatsapp/open", { jid: "15559999999@s.whatsapp.net" })).status === 404);
  check("open: a non-string jid is refused", (await post(port, "/api/whatsapp/open", { jid: { x: 1 } })).status === 404);
  check("open: an unknown target is refused", (await post(port, "/api/whatsapp/open", { target: "https://evil.example" })).status === 400);
  // Only a JSON body naming exactly one of jid/target may launch anything: a
  // preflight-free cross-site form/text POST must never activate WhatsApp.
  check("open: an empty JSON object is refused (no implicit 'activate the app')", (await post(port, "/api/whatsapp/open", {})).status === 400);
  check("open: jid AND target together are refused", (await post(port, "/api/whatsapp/open", { jid: "15551112222@s.whatsapp.net", target: "app" })).status === 400);
  check("open: a JSON array body is refused", (await post(port, "/api/whatsapp/open", [])).status === 415);
  check("open: a cross-site text/plain POST is refused by the trust wall", (await postRaw(port, "/api/whatsapp/open", "text/plain", "")) === 403);
  check("open: a cross-site form POST is refused by the trust wall", (await postRaw(port, "/api/whatsapp/open", "application/x-www-form-urlencoded", "jid=x&target=app")) === 403);
  check("open: a cross-site text/plain body that looks like JSON is refused by the trust wall", (await postRaw(port, "/api/whatsapp/open", "text/plain", '{"target":"app"}')) === 403);
  check("open: a header-less text/plain POST still gets the route's 415", (await postRaw(port, "/api/whatsapp/open", "text/plain", "", { crossSite: false })) === 415);
  check("open: a header-less form POST still gets the route's 415", (await postRaw(port, "/api/whatsapp/open", "application/x-www-form-urlencoded", "jid=x&target=app", { crossSite: false })) === 415);
  check("open: a header-less text/plain body that looks like JSON still gets the route's 415", (await postRaw(port, "/api/whatsapp/open", "text/plain", '{"target":"app"}', { crossSite: false })) === 415);
  check("refused opens launch nothing", openLines().length === before, JSON.stringify(openLines().slice(before)));
  // Count new log lines: the previous open already logged the same argv.
  const beforeApp = openLines().length;
  const appStatus = (await post(port, "/api/whatsapp/open", { target: "app" })).status;
  check(
    "open: target app activates WhatsApp",
    appStatus === 200 && openLines().length === beforeApp + 1 && lastOpen()?.join(" ") === "-b net.whatsapp.WhatsApp",
    JSON.stringify({ appStatus, opens: openLines().slice(beforeApp) }),
  );
  const beforePrivacy = openLines().length;
  const privacyStatus = (await post(port, "/api/whatsapp/open", { target: "privacy" })).status;
  check(
    "open: privacy opens the Full Disk Access pane",
    privacyStatus === 200 && openLines().length === beforePrivacy + 1 && /Privacy_AllFiles/.test(lastOpen()?.[0] || ""),
    JSON.stringify({ privacyStatus, opens: openLines().slice(beforePrivacy) }),
  );

  // Notification store: one fyi card per chat; no preview persisted.
  const cards = await waitFor(async () => {
    const list = (await getJson(port, "/api/notifications?source=whatsapp")).notifications || [];
    return list.length === 7 ? list : null;
  }, 8000);
  check("connector: 7 whatsapp-chat cards, all fyi", cards?.length === 7 && cards.every((c) => c.type === "whatsapp-chat" && c.priority === "fyi"), `cards=${cards?.length}`);
  check("connector cards never carry the message preview", cards && !JSON.stringify(cards).includes("Sunday"));

  // --- the chip ---------------------------------------------------------------
  const page = await newPage();
  const url = `http://127.0.0.1:${port}`;
  const plugins = await booted(page, url);
  check("the loader ran the whatsapp client (active)", plugins.some((p) => p.id === "whatsapp" && p.state === "active"), JSON.stringify(plugins));
  // A string: the page's own module instance, imported in the page (not by this probe).
  const refreshers = await page.evaluate('import("/js/core/plugin-host.js").then((m) => m.pluginHost.refresh.list())');
  check(
    "refresh on return: one whatsapp entry, its plugin's, on the default floor",
    refreshers.filter((r) => r.id === "whatsapp").map((r) => `${r.owner}@${r.floorMs}`).join() === "whatsapp@3000",
    JSON.stringify(refreshers),
  );
  const chip = () =>
    page.evaluate(() => {
      const w = document.querySelector("#whatsappWidget");
      const toggle = document.querySelector("#whatsappToggle");
      const shown = (el) => !el.hidden && getComputedStyle(el).display !== "none";
      return {
        hidden: w.hidden,
        classes: [...w.classList],
        count: document.querySelector("#whatsappCount").textContent,
        mentions: document.querySelector("#whatsappMentions").hidden ? null : document.querySelector("#whatsappMentions").textContent,
        // Everything the chip shows as text: visible children only.
        text: [...toggle.children].filter(shown).map((el) => el.textContent.trim()).filter(Boolean).join(" "),
        label: toggle.getAttribute("aria-label") || "",
        title: toggle.title || "",
        bell: Boolean(w.querySelector(".notif-dnd-toggle")),
        status: document.querySelector("#whatsappStatus").textContent,
        countBg: getComputedStyle(document.querySelector("#whatsappCount")).backgroundColor,
        statusColor: getComputedStyle(document.querySelector("#whatsappStatus")).color,
        statusShown: getComputedStyle(document.querySelector("#whatsappStatus")).display !== "none",
        // Mounted by its plugin in the plugins' chip slot (host.topbar.addChip).
        slot: w.parentElement?.id === "topBarChips" && w.dataset.chipOwner === "whatsapp",
        // The leftmost chip: the Reviews page's free-space note and the
        // instance pill (#instanceBadge, shown only on a dev instance) sit ahead
        // of every chip, so neither is a slot. The plugins' chip slot
        // (#topBarChips, display: contents) counts by its chips, if any.
        leftmost: [...document.querySelector(".top-bar-right").children]
          .flatMap((el) => (el.id === "topBarChips" ? [...el.children] : [el]))
          .find((el) => !el.classList.contains("service-nav-note") && el.id !== "instanceBadge") === w,
      };
    });
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), clip: { x: 760, y: 0, width: 1160, height: 640 } });
  };
  // The palette's resolved colours, to pin which "!" rule won (the red
  // is-error rules match the WeChat chip's).
  const palette = await page.evaluate(() => {
    const out = {};
    for (const name of ["teal", "red"]) {
      const el = document.createElement("span");
      el.style.color = `var(--${name})`;
      document.body.append(el);
      out[name] = getComputedStyle(el).color;
      el.remove();
    }
    return out;
  });
  await page.waitForFunction(CHIP_SHOWN, { timeout: 8000 });
  let c = await chip();
  check("chip: visible in the leftmost top-bar slot", !c.hidden && c.leftmost);
  check("chip: mounted in the plugins' chip slot, owned by the whatsapp plugin", c.slot);
  check("chip: count = unread messages (not chats), @ pill = mentions", c.count === "13" && c.mentions === "@ 2", JSON.stringify(c));
  check("chip: teal count pill", c.countBg === palette.teal, `${c.countBg} vs ${palette.teal}`);
  check("chip: shows only the counts — no chat name or message text", c.text === "13 @ 2", JSON.stringify(c.text));
  check(
    "chip: its tooltip/label carry counts only, never a chat name or preview",
    !/Mom|Sunday|Soccer|Priya/.test(`${c.label} ${c.title}`) && /^13 unread WhatsApp messages in 7 chats/.test(c.label),
    c.label,
  );
  check("chip: no count-only bell (the chip is always count-only)", c.bell === false);

  // An open tab across the move, or the plugin turned off under it: a 503
  // after a good snapshot keeps that snapshot shown (the next 10s poll).
  await page.evaluate(stub503InPage);
  await page.waitForFunction("window.__wa503.served > 0", { timeout: 15000 });
  await sleep(300);
  c = await chip();
  check("a 503 after a good snapshot keeps it shown (same count + @ pill)", !c.hidden && c.count === "13" && c.mentions === "@ 2", JSON.stringify(c));
  await page.evaluate(() => {
    window.__wa503.on = false;
  });
  // A fresh page whose first read is a 503: nothing to keep, so the chip stays hidden.
  const coldPage = await newPage();
  await coldPage.evaluateOnNewDocument(stub503InPage);
  await booted(coldPage, url);
  await coldPage.waitForFunction("window.__wa503.served > 0", { timeout: 15000 });
  await sleep(300);
  const cold = await coldPage.evaluate(() => {
    const w = document.querySelector("#whatsappWidget");
    return { present: Boolean(w), hidden: w ? w.hidden : null };
  });
  check("a first read that is a 503 leaves the chip hidden", cold.present && cold.hidden === true, JSON.stringify(cold));
  await coldPage.close();

  await shot("1-chip");
  await page.click("#whatsappToggle");
  await page.waitForFunction("!document.querySelector('#whatsappDropdown').hidden", { timeout: 4000 });
  await shot("2-dropdown");
  const dd = await page.evaluate(() => {
    const el = document.querySelector("#whatsappDropdown");
    const cards = [...el.querySelectorAll(".chip-notif")];
    return {
      title: el.querySelector(".chip-dropdown-title")?.textContent,
      headCount: el.querySelector(".chip-dropdown-count")?.textContent,
      text: el.textContent,
      count: cards.length,
      featured: cards[0]?.classList.contains("is-featured"),
      firstSummary: cards[0]?.querySelector(".chip-notif-summary")?.textContent,
      labels: cards.map((x) => x.querySelector(".chip-notif-label").childNodes[0].textContent.trim()),
      metas: cards.map((x) => x.querySelector(".chip-notif-meta").textContent),
      clearButton: Boolean(document.querySelector("#whatsappWidget .chip-clear")),
    };
  });
  check("dropdown: header leads with messages, then chats", dd.headCount === "13" && dd.title === "Unread messages · 7 chats", `${dd.headCount} / ${dd.title}`);
  check("dropdown: one card per chat, newest featured with its preview", dd.count === 7 && dd.featured && dd.firstSummary === "Are you coming Sunday?");
  check("dropdown: a mentioning group says so", dd.labels[1] === "Mentioned you · Group" && dd.metas[1].startsWith("2 mentions · 3 unread"), `${dd.labels[1]} / ${dd.metas[1]}`);
  check("dropdown: marked-unread chat", dd.metas[3].startsWith("Marked unread"), dd.metas[3]);
  check("no ✕ clear control (unread clears only in WhatsApp)", dd.clearButton === false);
  check(
    "dropdown: no sender anywhere — no member name, no push-name column data",
    !dd.text.includes("Priya") && PUSH_DATA.every((value) => !dd.text.includes(value)),
  );

  const opensBefore = openLines().length;
  await page.click("#whatsappDropdown .chip-notif.is-featured");
  await waitFor(() => openLines().length > opensBefore, 3000);
  check("clicking a DM card opens that chat", lastOpen()?.[0] === "whatsapp://send?phone=15551112222");
  check("clicking a card closes the dropdown", await page.$eval("#whatsappDropdown", (el) => el.hidden));
  await page.click("#whatsappToggle");
  await page.waitForSelector("#whatsappDropdown .slack-connection-action[data-whatsapp-app]", { visible: true, timeout: 3000 });
  const opensBeforeFooter = openLines().length;
  await page.click("#whatsappDropdown .slack-connection-action[data-whatsapp-app]");
  await waitFor(() => openLines().length > opensBeforeFooter, 3000);
  check(
    "footer 'Open WhatsApp' activates the app",
    openLines().length === opensBeforeFooter + 1 && lastOpen()?.join(" ") === "-b net.whatsapp.WhatsApp",
    JSON.stringify(openLines().slice(opensBeforeFooter)),
  );

  // A crowded service header (<=1600px, service nav shown) never clips the
  // count-only chip: the count and @ pill stay whole.
  await page.setViewport({ width: 1300, height: 900 });
  const crowded = await page.evaluate(() => {
    const nav = document.querySelector("#serviceNavigation");
    const wasHidden = nav.hidden;
    nav.hidden = false;
    const toggle = document.querySelector("#whatsappToggle");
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
  check(
    "crowded header: the count + @ pill stay whole (nothing clipped)",
    crowded.overflow <= 1 && crowded.inside && crowded.parts === 3,
    JSON.stringify(crowded),
  );

  // A card whose chat the server's newer snapshot no longer lists (read
  // elsewhere since the last poll): the click still activates WhatsApp and
  // refreshes the chip right away.
  const freshPolls = [];
  const onRequest = (req) => {
    if (req.url().includes("/api/whatsapp/unread?fresh=1")) freshPolls.push(req.url());
  };
  page.on("request", onRequest);
  await page.click("#whatsappToggle");
  await page.waitForFunction("!document.querySelector('#whatsappDropdown').hidden", { timeout: 4000 });
  await page.evaluate(() => {
    const card = document.querySelector("#whatsappDropdown .chip-notif");
    card.dataset.jid = "15559999999@s.whatsapp.net";
  });
  const opensBeforeStale = openLines().length;
  await page.click("#whatsappDropdown .chip-notif");
  await waitFor(() => openLines().length > opensBeforeStale, 3000);
  await waitFor(() => freshPolls.length > 0, 3000);
  page.off("request", onRequest);
  check(
    "a card the server no longer lists: falls back to activating WhatsApp + refreshes the chip",
    openLines().length === opensBeforeStale + 1 && lastOpen()?.join(" ") === "-b net.whatsapp.WhatsApp" && freshPolls.length > 0,
    JSON.stringify({ opens: openLines().slice(opensBeforeStale), freshPolls: freshPolls.length }),
  );

  // Everything read in WhatsApp -> chip hides; the store resolves the cards.
  execFixtureSql(fx.dbPath, "UPDATE ZWACHATSESSION SET ZUNREADCOUNT = 0;");
  const cleared = await waitFor(async () => (await getJson(port, "/api/whatsapp/unread?fresh=1")).totalChats === 0, 3000, 400);
  check("reading everything empties the snapshot", Boolean(cleared));
  await page.waitForFunction(CHIP_HIDDEN, { timeout: 15000 }).catch(() => {});
  check("chip hides at 0 unread", (await chip()).hidden === true);
  await post(port, "/api/notifications/_test/sweep", {});
  const resolved = await waitFor(async () => {
    const list = (await getJson(port, "/api/notifications?source=whatsapp")).notifications || [];
    return list.length && list.every((n) => n.state === "resolved-upstream") ? list : null;
  }, 5000);
  check("probe resolves every card read upstream", Boolean(resolved));

  // --- over the 50-chat cap: exact chat count, mention total marked "+" -------
  const many = defaultScenario();
  const nowMs = Date.now();
  many.chats = Array.from({ length: 52 }, (_, i) => ({
    pk: i + 1,
    jid: i === 0 ? "120363000000777@g.us" : `1555000${String(i).padStart(4, "0")}@s.whatsapp.net`,
    name: i === 0 ? "Big group" : `Chat ${i}`,
    unread: 2,
    last: appleSeconds(nowMs - i * 1000),
    type: i === 0 ? 1 : 0,
  }));
  many.messages = [{ pk: 1, chat: 1, fromMe: 0, text: `@${OWN.lid} look`, type: 0, date: appleSeconds(nowMs), member: null, push: null }];
  many.pushConfig = [];
  many.properties = [];
  const manyDb = writeFixtureDb(path.join(tmp, "many.sqlite"), many);
  await harness.restart({ ...onEnv, REPORT_VIEWER_WHATSAPP_DB: manyDb });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(CHIP_SHOWN, { timeout: 10000 });
  c = await chip();
  check("over the cap: chip counts every unread message; mentions are a lower bound", c.count === "104" && c.mentions === "@ 1+", JSON.stringify(c));
  await page.click("#whatsappToggle");
  await page.waitForFunction("!document.querySelector('#whatsappDropdown').hidden", { timeout: 4000 });
  const manyDd = await page.evaluate(() => ({
    count: document.querySelector("#whatsappDropdown .chip-dropdown-count")?.textContent,
    cards: document.querySelectorAll("#whatsappDropdown .chip-notif").length,
    more: document.querySelector("#whatsappDropdown .whatsapp-more")?.textContent || "",
  }));
  check(
    "over the cap: dropdown says it shows the 50 most recent of 52",
    manyDd.count === "104" && manyDd.cards === 50 && manyDd.more === "Showing the 50 most recent of 52 chats.",
    JSON.stringify(manyDd),
  );

  // --- WhatsApp closed: no chip at all, even with unread chats (2026-11-02: a
  // closed WhatsApp is no notification, the WeChat chip's rule), though the
  // API still reports it as stale --------------------------------------------
  execFixtureSql(fx.dbPath, "UPDATE ZWACHATSESSION SET ZUNREADCOUNT = 3 WHERE Z_PK = 1;");
  await harness.restart({ ...onEnv, REPORT_VIEWER_WHATSAPP_APP_RUNNING: "0" });
  const closedSnap = await getJson(port, "/api/whatsapp/unread");
  check(
    "closed: the API still says stale, with last-known unread chats (only the chip hides)",
    closedSnap.state === "stale" && closedSnap.appRunning === false && closedSnap.totalChats > 0,
    JSON.stringify({ state: closedSnap.state, appRunning: closedSnap.appRunning, chats: closedSnap.totalChats }),
  );
  // The chip mounts hidden, so a hidden chip proves nothing until this page has
  // read the stale snapshot: count the page's own reads (by state), then let
  // the chip render that read (the old chip turned yellow here).
  const readCounter = await page.evaluateOnNewDocument(() => {
    const realFetch = window.fetch;
    window.__waReads = [];
    window.fetch = async (input, init) => {
      const res = await realFetch(input, init);
      if (String(input?.url ?? input).includes("/api/whatsapp/unread")) {
        res.clone().json().then((body) => window.__waReads.push(body?.state ?? null), () => {});
      }
      return res;
    };
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction("window.__waReads?.includes('stale')", { timeout: 15000 });
  await page.removeScriptToEvaluateOnNewDocument(readCounter.identifier);
  await sleep(300);
  c = await chip();
  check(
    "closed: chip hidden, no '!' or 'WhatsApp closed'",
    c.hidden && !c.classes.some((x) => ["is-stale", "has-notifs", "is-error"].includes(x)) && c.status === "" && !/closed/i.test(`${c.label} ${c.title}`),
    JSON.stringify(c),
  );
  // A programmatic click reaches the hidden toggle's handler: still no dropdown.
  await page.evaluate(() => document.querySelector("#whatsappToggle").click());
  const closedDd = await page.evaluate(() => ({
    open: document.querySelector("#whatsappWidget").classList.contains("open"),
    shown: !document.querySelector("#whatsappDropdown").hidden,
  }));
  check("closed: no dropdown opens", !closedDd.open && !closedDd.shown, JSON.stringify(closedDd));
  await shot("4-closed");
  // WhatsApp launches: this same page's next poll (10s) brings the count back.
  await harness.restart(onEnv);
  await page.waitForFunction(`${chipHas("has-notifs")} && document.querySelector('#whatsappCount').textContent === "3"`, { timeout: 20000 });
  c = await chip();
  check("once WhatsApp runs again the count comes back on the same page", !c.hidden && c.count === "3" && c.status === "", JSON.stringify(c));

  // --- can't read: red "!" + Full Disk Access banner --------------------------
  fs.copyFileSync(fx.dbPath, lockedDb);
  fs.chmodSync(lockedDb, 0o000);
  await harness.restart({ ...onEnv, REPORT_VIEWER_WHATSAPP_DB: lockedDb });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(chipHas("is-error"), { timeout: 10000 });
  c = await chip();
  check("unreadable: red ! + 'Can't read WhatsApp', both shown", !c.hidden && c.count === "!" && c.status === "Can't read WhatsApp" && c.statusShown && c.text === "! Can't read WhatsApp", JSON.stringify(c.text));
  check("unreadable: the ! pill and label are red", c.countBg === palette.red && c.statusColor === palette.red, JSON.stringify({ c: c.countBg, s: c.statusColor, palette }));
  await page.click("#whatsappToggle");
  await shot("5-unreadable");
  const errDd = await page.evaluate(() => ({
    title: document.querySelector("#whatsappDropdown .whatsapp-banner.is-bad .whatsapp-banner-title")?.textContent,
    path: document.querySelector("#whatsappDropdown .whatsapp-banner-path")?.textContent || "",
  }));
  check("unreadable: banner names the node binary that needs Full Disk Access", errDd.title === "Can't read WhatsApp's data" && /needs Full Disk Access$/.test(errDd.path), JSON.stringify(errDd));
  const opensBeforePrivacy = openLines().length;
  await page.click("#whatsappDropdown [data-whatsapp-privacy]");
  await waitFor(() => openLines().length > opensBeforePrivacy, 3000);
  check(
    "unreadable: 'Open Privacy & Security' opens the pane",
    openLines().length === opensBeforePrivacy + 1 && /Privacy_AllFiles/.test(lastOpen()?.[0] || ""),
    JSON.stringify(openLines().slice(opensBeforePrivacy)),
  );
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  try {
    fs.chmodSync(lockedDb, 0o600);
  } catch {
    /* never created */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-whatsapp-fe");
