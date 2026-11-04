// probe-notion-links.mjs — which links open in the Notion desktop app, and how
// (the notion plugin's unit probe). Pure (no server, no browser, no `open`):
// shared/notion-links.js notionDesktopUrl (the page rule the server and the FE
// both apply: hosts, page ids, reserved Notion routes, lookalikes,
// userinfo/port/empty segments; the exact deep link: an app.notion.com path as
// is, a classic one under /p/, query and hash kept, deepLinkOpenNewTab=true set
// once), server/notion-desktop-link.js buildNotionDesktopUrl (the route's body
// rules) and openNotionDesktopUrl over a FAKE platform openApp (opened, a failed
// open, app-missing, no opener, a killed open -> pending, a throw, disabled, the
// log seam, a non-Notion URL refused); the manifest's enable surface and its
// guard (config.js's old notionDesktopOpenEnabled/_LogPath truth table: the
// primary only, an isolated instance only through its _LOG seam); and
// server/index.js (openOptions: only the primary launches, the seam is honoured
// off it only; register(ctx) over a fake ctx: postJson /api/notion/open, its
// 415/400 answers, the seam, the app named to openApp). The route on a real
// server: probe-notion-desktop-link.
//
// Run: node plugins/notion/probes/probe-notion-links.mjs (unit tier: the
// manifest's probes.unit)
import fs from "node:fs";
import path from "node:path";

import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { notionDesktopUrl } from "../../../shared/notion-links.js";
import { buildNotionDesktopUrl, openNotionDesktopUrl } from "../server/notion-desktop-link.js";
import { openOptions, register } from "../server/index.js";
import manifest from "../manifest.js";

process.env.PROBE_QUIET ??= "1";

const PAGE_ID = "0123456789abcdef0123456789abcdef";
const VIEW_ID = "fedcba9876543210fedcba9876543210";
const BLOCK_ID = "00112233445566778899aabbccddeeff";
const NEW_TAB = "deepLinkOpenNewTab=true";
const PAGE_URL = `https://www.notion.so/acme/Launch-plan-${PAGE_ID}`;
const DEEP_LINK = `notion://app.notion.com/p/acme/Launch-plan-${PAGE_ID}?${NEW_TAB}`;

const fixtureRoot = tmpDir("notion-links", { reap: true });

// --- shared/notion-links.js: notionDesktopUrl --------------------------------

function expectLink(name, input, deepLink) {
  const result = notionDesktopUrl(input);
  check(name, result === deepLink, JSON.stringify({ input, result }));
}
function expectNone(name, input) {
  const result = notionDesktopUrl(input);
  check(name, result === null, JSON.stringify({ input, result }));
}

// The current domain: the path as is (the app loads the URL the browser would).
expectLink("app.notion.com /p/<page> keeps its path",
  `https://app.notion.com/p/Launch-plan-${PAGE_ID}`, `notion://app.notion.com/p/Launch-plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("app.notion.com /p/<workspace>/<page> keeps its path",
  `https://app.notion.com/p/acme/Launch-plan-${PAGE_ID}`, `notion://app.notion.com/p/acme/Launch-plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("app.notion.com: a bare page id",
  `https://app.notion.com/p/${PAGE_ID}`, `notion://app.notion.com/p/${PAGE_ID}?${NEW_TAB}`);
expectLink("app.notion.com: an unprefixed path is kept as is too",
  `https://app.notion.com/acme/Launch-plan-${PAGE_ID}`, `notion://app.notion.com/acme/Launch-plan-${PAGE_ID}?${NEW_TAB}`);
// A classic host: the app's own https rewrite, under /p/.
expectLink("www.notion.so /<workspace>/<page> moves under /p/", PAGE_URL, DEEP_LINK);
expectLink("www.notion.so /<page> moves under /p/",
  `https://www.notion.so/Launch-plan-${PAGE_ID}`, `notion://app.notion.com/p/Launch-plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("www.notion.so: a bare page id",
  `https://www.notion.so/${PAGE_ID}`, `notion://app.notion.com/p/${PAGE_ID}?${NEW_TAB}`);
expectLink("www.notion.so: an already-/p/ path is kept",
  `https://www.notion.so/p/Launch-plan-${PAGE_ID}`, `notion://app.notion.com/p/Launch-plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("notion.so without www", `https://notion.so/acme/Plan-${PAGE_ID}`,
  `notion://app.notion.com/p/acme/Plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("www.notion.com", `https://www.notion.com/acme/Plan-${PAGE_ID}`,
  `notion://app.notion.com/p/acme/Plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("notion.com without www", `https://notion.com/Plan-${PAGE_ID}`,
  `notion://app.notion.com/p/Plan-${PAGE_ID}?${NEW_TAB}`);
expectLink("an uppercase page id", `https://www.notion.so/acme/Plan-${PAGE_ID.toUpperCase()}`,
  `notion://app.notion.com/p/acme/Plan-${PAGE_ID.toUpperCase()}?${NEW_TAB}`);
// Query and hash: the routing params (v view, p/pm peek) and the block anchor survive.
expectLink("a database view and a peek keep their query, the new-tab flag last",
  `https://www.notion.so/acme/${PAGE_ID}?v=${VIEW_ID}&p=${BLOCK_ID}&pm=s`,
  `notion://app.notion.com/p/acme/${PAGE_ID}?v=${VIEW_ID}&p=${BLOCK_ID}&pm=s&${NEW_TAB}`);
expectLink("a block anchor keeps its hash, after the query",
  `${PAGE_URL}?pvs=4#${BLOCK_ID}`, `notion://app.notion.com/p/acme/Launch-plan-${PAGE_ID}?pvs=4&${NEW_TAB}#${BLOCK_ID}`);
expectLink("a link's own deepLinkOpenNewTab is replaced, never doubled",
  `${PAGE_URL}?deepLinkOpenNewTab=false&pvs=4`,
  `notion://app.notion.com/p/acme/Launch-plan-${PAGE_ID}?${NEW_TAB}&pvs=4`);
expectLink("a trailing slash is fine", `${PAGE_URL}/`, DEEP_LINK);
expectLink("a mixed-case host is the same host", `https://WWW.Notion.SO/acme/Launch-plan-${PAGE_ID}`, DEEP_LINK);
expectLink("an explicit :443 is the default port", `https://www.notion.so:443/acme/Launch-plan-${PAGE_ID}`, DEEP_LINK);
expectLink("a non-ASCII title arrives percent-encoded (the link stays printable ASCII)",
  `https://www.notion.so/acme/Plän-${PAGE_ID}`, `notion://app.notion.com/p/acme/Pl%C3%A4n-${PAGE_ID}?${NEW_TAB}`);
expectLink("a percent-encoded title is kept as is",
  `https://www.notion.so/acme/Q4%20plan-${PAGE_ID}`, `notion://app.notion.com/p/acme/Q4%20plan-${PAGE_ID}?${NEW_TAB}`);

expectNone("a page-less workspace home", "https://www.notion.so/acme");
expectNone("the Notion root", "https://www.notion.so/");
expectNone("a help page", "https://www.notion.so/help/guides/getting-started");
expectNone("pricing on notion.com", "https://www.notion.com/pricing");
expectNone("a template gallery page", "https://www.notion.so/templates/category/roadmaps");
for (const reserved of [
  "agent", "chat", "team", "invoice", "ai-gtm", "library", "__export", "nativetab",
  "templates", "native", "invite", "space", "ds", "signed", "image",
]) {
  expectNone(`a classic /${reserved}/<id> is a Notion route, not a workspace`,
    `https://www.notion.so/${reserved}/Plan-${PAGE_ID}`);
}
expectLink("an app.notion.com Notion route keeps its path (the app routes /agent/<id> itself)",
  `https://app.notion.com/agent/${PAGE_ID}`, `notion://app.notion.com/agent/${PAGE_ID}?${NEW_TAB}`);
expectNone("a classic path deeper than /<workspace>/<page>", `https://www.notion.so/acme/team/Plan-${PAGE_ID}`);
expectNone("an id that is not the LAST segment", `https://www.notion.so/${PAGE_ID}/comments`);
expectNone("31 hex digits", `https://www.notion.so/acme/Plan-${PAGE_ID.slice(1)}`);
expectNone("a 32-hex tail glued to a word (no dash)", `https://www.notion.so/acme/Plan${PAGE_ID}`);
expectNone("a dashed UUID (the app routes it nowhere)", "https://www.notion.so/01234567-89ab-cdef-0123-456789abcdef");
expectNone("a page id only in the query", `https://www.notion.so/acme?p=${PAGE_ID}`);
expectNone("a page id only in the hash", `https://www.notion.so/acme#${PAGE_ID}`);
expectNone("a published notion.site page", `https://acme.notion.site/Launch-plan-${PAGE_ID}`);
expectNone("Notion Mail", `https://mail.notion.so/inbox/${PAGE_ID}`);
expectNone("Notion Calendar", `https://calendar.notion.so/event/${PAGE_ID}`);
expectNone("a file host", `https://file.notion.so/f/${PAGE_ID}`);
expectNone("a lookalike suffix host", `https://www.notion.so.example.test/acme/Plan-${PAGE_ID}`);
expectNone("a lookalike prefix host", `https://evilnotion.so/acme/Plan-${PAGE_ID}`);
expectNone("a trailing-dot host", `https://www.notion.so./acme/Plan-${PAGE_ID}`);
expectNone("http, not https", `http://www.notion.so/acme/Plan-${PAGE_ID}`);
expectNone("userinfo", `https://user:pass@www.notion.so/acme/Plan-${PAGE_ID}`);
expectNone("a username alone", `https://user@www.notion.so/acme/Plan-${PAGE_ID}`);
expectNone("a port", `https://www.notion.so:8443/acme/Plan-${PAGE_ID}`);
expectNone("an empty path segment", `https://www.notion.so//example.test/Plan-${PAGE_ID}`);
expectNone("an already-notion:// link", DEEP_LINK);
expectNone("a javascript: URL", `javascript:alert(1)//${PAGE_ID}`);
expectNone("a relative path", `/acme/Plan-${PAGE_ID}`);
expectNone("over 2048 characters", `${PAGE_URL}?pad=${"a".repeat(2048)}`);
expectNone("an empty string", "");
for (const value of [null, undefined, 42, {}, [PAGE_URL]]) {
  expectNone(`a non-string (${JSON.stringify(value) ?? "undefined"})`, value);
}

// --- notion-desktop-link.js: buildNotionDesktopUrl ---------------------------

{
  const result = buildNotionDesktopUrl({ url: PAGE_URL });
  check("build: { url } -> the deep link", result.url === DEEP_LINK && !("error" in result), JSON.stringify(result));
}
{
  const result = buildNotionDesktopUrl({ url: PAGE_URL, deepLink: "notion://evil", app: "Calculator" });
  check("build: unknown keys are ignored", result.url === DEEP_LINK, JSON.stringify(result));
}
// Each refusal carries the route's 400 envelope code (4.5b) beside its text.
for (const [name, body, code, error] of [
  ["a null body", null, "invalid_request", "Send a JSON object."],
  ["an array body", [PAGE_URL], "invalid_request", "Send a JSON object."],
  ["a string body", PAGE_URL, "invalid_request", "Send a JSON object."],
  ["no url", {}, "invalid_url", "url must be a string."],
  ["a numeric url", { url: 42 }, "invalid_url", "url must be a string."],
  ["an array url", { url: [PAGE_URL] }, "invalid_url", "url must be a string."],
  ["a help page", { url: "https://www.notion.so/help" }, "not_notion_page", "url isn't a Notion page link."],
  ["a non-Notion page", { url: `https://example.test/Plan-${PAGE_ID}` }, "not_notion_page", "url isn't a Notion page link."],
  ["a notion:// url", { url: DEEP_LINK }, "not_notion_page", "url isn't a Notion page link."],
]) {
  const result = buildNotionDesktopUrl(body);
  check(`build: rejects ${name} (${code})`,
    JSON.stringify(result) === JSON.stringify({ code, error }) && !("url" in result), JSON.stringify(result));
}

// --- notion-desktop-link.js: openNotionDesktopUrl over a fake openApp -------

// The platform adapter's openApp answers { ok:true }, { ok:false, error,
// killed? } or { ok:false, reason: "app-missing" | "unavailable" }.
function fakeOpen(behavior) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    return behavior ? behavior() : { ok: true };
  };
  return { impl, calls };
}

const readLog = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

{
  const fake = fakeOpen();
  const result = await openNotionDesktopUrl(DEEP_LINK, { enabled: true, openApp: fake.impl });
  check("open: opened -> { ok:true }", JSON.stringify(result) === JSON.stringify({ ok: true }), JSON.stringify(result));
  check(
    "open: hands openApp exactly the deep link with the 8s timeout",
    fake.calls.length === 1 && fake.calls[0].url === DEEP_LINK &&
      JSON.stringify(fake.calls[0].opts) === JSON.stringify({ timeoutMs: 8000 }),
    JSON.stringify(fake.calls),
  );
}
{
  const fake = fakeOpen();
  await openNotionDesktopUrl(DEEP_LINK, { enabled: true, openApp: fake.impl, timeoutMs: 1234 });
  check("open: timeoutMs passes through", fake.calls[0]?.opts?.timeoutMs === 1234, JSON.stringify(fake.calls));
}
for (const [label, answer] of [
  ["a failed open (exit 1: no app claims notion:)",
    { ok: false, error: `Command failed: open ${DEEP_LINK}\nLSOpenURLsWithRole() failed with error -10814` }],
  ["app-missing (no Notion.app)", { ok: false, reason: "app-missing" }],
  ["no `open` binary (unavailable)", { ok: false, reason: "unavailable" }],
  ["an answer with no ok", {}],
  ["no answer", undefined],
]) {
  const fake = fakeOpen(() => answer);
  const result = await openNotionDesktopUrl(DEEP_LINK, { enabled: true, openApp: fake.impl });
  check(`open: ${label} -> ok:false app_unavailable`,
    JSON.stringify(result) === JSON.stringify({ ok: false, code: "app_unavailable", error: "Notion desktop app isn't available." }) &&
      fake.calls.length === 1,
    JSON.stringify(result));
}
{
  const fake = fakeOpen(() => ({ ok: false, error: `Command failed: open ${DEEP_LINK}`, killed: true }));
  const result = await openNotionDesktopUrl(DEEP_LINK, { enabled: true, openApp: fake.impl });
  check("open: killed by its timeout (cold launch) -> ok:true pending, so the browser doesn't open it twice",
    JSON.stringify(result) === JSON.stringify({ ok: true, pending: true }), JSON.stringify(result));
}
for (const [label, impl] of [
  ["a synchronous openApp throw", () => {
    throw new TypeError("synchronous failure");
  }],
  ["a rejected openApp", () => Promise.reject(new Error("rejected"))],
]) {
  let threw = false;
  let result;
  try {
    result = await openNotionDesktopUrl(DEEP_LINK, { enabled: true, openApp: impl });
  } catch {
    threw = true;
  }
  check(`open: ${label} still resolves ok:false`, !threw && result?.ok === false && !result.pending, JSON.stringify(result));
}
{
  const fake = fakeOpen();
  const result = await openNotionDesktopUrl(DEEP_LINK, { enabled: false, openApp: fake.impl });
  check("open: disabled -> ok:false open_disabled, openApp NOT called",
    JSON.stringify(result) === JSON.stringify({ ok: false, code: "open_disabled", error: "Notion desktop open is off on this instance." }) &&
      fake.calls.length === 0,
    JSON.stringify({ result, calls: fake.calls }));
}
{
  const fake = fakeOpen();
  const result = await openNotionDesktopUrl(DEEP_LINK, { openApp: fake.impl });
  check("open: enabled defaults to off", result.ok === false && fake.calls.length === 0, JSON.stringify(result));
  const none = await openNotionDesktopUrl(DEEP_LINK, { enabled: true });
  check("open: enabled with no opener answers off", none.ok === false &&
    none.error === "Notion desktop open is off on this instance.", JSON.stringify(none));
}
{
  const logPath = path.join(fixtureRoot, "pure-open.log");
  const second = `notion://app.notion.com/p/${PAGE_ID}?${NEW_TAB}`;
  const fake = fakeOpen();
  const a = await openNotionDesktopUrl(DEEP_LINK, { enabled: true, logPath, openApp: fake.impl });
  const b = await openNotionDesktopUrl(second, { enabled: false, logPath, openApp: fake.impl });
  check("log seam: { ok:true, recorded:true } even when disabled",
    JSON.stringify(a) === JSON.stringify({ ok: true, recorded: true }) &&
      JSON.stringify(b) === JSON.stringify({ ok: true, recorded: true }),
    JSON.stringify({ a, b }));
  check("log seam: exact JSON argv lines, one per open",
    readLog(logPath) === `${JSON.stringify([DEEP_LINK])}\n${JSON.stringify([second])}\n`,
    JSON.stringify(readLog(logPath)));
  check("log seam: openApp NOT called", fake.calls.length === 0, JSON.stringify(fake.calls));
}
{
  const fake = fakeOpen();
  const result = await openNotionDesktopUrl(DEEP_LINK, {
    logPath: path.join(fixtureRoot, "missing-dir", "open.log"), enabled: true, openApp: fake.impl,
  });
  check("log seam: an unwritable log resolves ok:false record_failed and still runs nothing",
    JSON.stringify(result) === JSON.stringify({ ok: false, code: "record_failed", error: "Couldn't record the Notion link." }) &&
      fake.calls.length === 0,
    JSON.stringify(result));
}
for (const bad of [
  PAGE_URL,
  "notion:www.notion.so/acme",
  `${DEEP_LINK} --args`,
  ` ${DEEP_LINK}`,
  `${DEEP_LINK}\n`,
  `notion://www.notion.so/p/${PAGE_ID}`,
  `notion://app.notion.com.example.test/p/${PAGE_ID}`,
  `notion://mail.notion.so/${PAGE_ID}`,
  "notion://app.notion.com",
  "slack://open",
  42,
  null,
]) {
  const logPath = path.join(fixtureRoot, "refused.log");
  const fake = fakeOpen();
  const enabledResult = await openNotionDesktopUrl(bad, { enabled: true, openApp: fake.impl });
  const loggedResult = await openNotionDesktopUrl(bad, { logPath, openApp: fake.impl });
  const notLink = JSON.stringify({ ok: false, code: "not_notion_link", error: "Not a Notion app link." });
  check(`open: refuses ${JSON.stringify(bad)} (not_notion_link: neither run nor recorded)`,
    JSON.stringify(enabledResult) === notLink && JSON.stringify(loggedResult) === notLink && fake.calls.length === 0 && !readLog(logPath),
    JSON.stringify({ enabledResult, loggedResult }));
}

// --- manifest.js: the enable surface and the guard ----------------------------

check("manifest: macOS only, default off, enabled by its Phase 2 row and the legacy =1",
  JSON.stringify(manifest.platforms) === JSON.stringify(["darwin"]) && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.notionDesktopOpen.enabled" &&
    JSON.stringify(manifest.enableAliases) === JSON.stringify([{ env: "REPORT_VIEWER_NOTION_DESKTOP_OPEN", when: "1" }]),
  JSON.stringify(manifest));
check("manifest: owns /api/notion; its client is client/index.js; probes listed",
  JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/notion"]) &&
    manifest.client?.entry === "client/index.js" &&
    JSON.stringify(manifest.probes) === JSON.stringify({ unit: ["notion-links"], integration: ["notion-desktop-link"] }),
  JSON.stringify({ routePrefixes: manifest.routePrefixes, client: manifest.client, probes: manifest.probes }));
check("manifest: probe.env turns it on through the =1 and the _LOG seam, recording to /dev/null",
  JSON.stringify(manifest.probe?.env) === JSON.stringify({
    REPORT_VIEWER_NOTION_DESKTOP_OPEN: "1", REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG: "/dev/null",
  }),
  JSON.stringify(manifest.probe));

// The guard's ctx is the host's {config, settings, caps, platform, mode,
// isPrimary}; it reads only isPrimary and the _LOG row.
function guardCtx({ isPrimary, log }) {
  const reads = [];
  return {
    reads,
    ctx: {
      isPrimary,
      mode: isPrimary ? "primary" : "probe",
      platform: "darwin",
      config: { value: (key) => (reads.push(key), key === "integrations.notionDesktopOpen.log" ? log : undefined) },
      settings: { value: () => undefined },
      caps: {},
    },
  };
}
const guardOk = (answer) => (typeof answer === "boolean" ? answer : answer?.ok === true);
for (const [label, input, ok] of [
  ["the primary, no seam: on", { isPrimary: true, log: "" }, true],
  ["the primary with a stray _LOG line: on (server/index.js ignores the seam there)",
    { isPrimary: true, log: "/tmp/fx-open.log" }, true],
  ["an isolated instance with no seam: refused (no isolated arm)", { isPrimary: false, log: "" }, false],
  ["an isolated instance with the row unset: refused", { isPrimary: false, log: undefined }, false],
  ["an isolated instance with the _LOG seam: on (it records, never opens)",
    { isPrimary: false, log: "/tmp/fx-open.log" }, true],
]) {
  const { ctx, reads } = guardCtx(input);
  let answer;
  let threw = null;
  try {
    answer = manifest.guard(ctx);
  } catch (error) {
    threw = error;
  }
  check(`guard: ${label}`,
    !threw && !(answer instanceof Promise) && guardOk(answer) === ok &&
      (ok || (typeof answer?.reason === "string" && answer.reason.length > 0)) &&
      reads.every((key) => key === "integrations.notionDesktopOpen.log"),
    JSON.stringify({ answer, reads, threw: threw && String(threw) }));
}

// --- server/index.js: openOptions and register(ctx) ---------------------------

check("openOptions: the primary launches and ignores a stray _LOG seam",
  JSON.stringify(openOptions({ isPrimary: true, logPath: "/tmp/fx-open.log" })) ===
    JSON.stringify({ enabled: true, logPath: "" }));
check("openOptions: off the primary nothing launches; the seam records",
  JSON.stringify(openOptions({ isPrimary: false, logPath: "/tmp/fx-open.log" })) ===
    JSON.stringify({ enabled: false, logPath: "/tmp/fx-open.log" }) &&
    JSON.stringify(openOptions({ isPrimary: false, logPath: undefined })) === JSON.stringify({ enabled: false, logPath: "" }));

// A fake ctx: postJson records its routes, the platform records openApp.
function fakeCtx({ isPrimary, log = "", answer = { ok: true } }) {
  const routes = [];
  const opens = [];
  const ctx = {
    isPrimary,
    config: { value: (key) => (key === "integrations.notionDesktopOpen.log" ? log : undefined) },
    platform: {
      openApp: async (url, opts) => {
        opens.push({ url, opts });
        return answer;
      },
    },
    router: { postJson: (routePath, ...handlers) => routes.push({ routePath, handlers }) },
  };
  return { ctx, routes, opens };
}
async function call(route, body) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
  await route.handlers.at(-1)({ body }, res);
  return { status: res.statusCode, body: res.body };
}
{
  const strayLog = path.join(fixtureRoot, "stray-open.log");
  const primary = fakeCtx({ isPrimary: true, log: strayLog });
  const returned = register(primary.ctx);
  check("register: synchronous, one JSON-only route POST /api/notion/open",
    !(returned instanceof Promise) && primary.routes.length === 1 && primary.routes[0].routePath === "/api/notion/open" &&
      primary.routes[0].handlers.length === 1,
    JSON.stringify(primary.routes.map((route) => route.routePath)));
  const route = primary.routes[0];
  // Over a real server express.json's strict parse answers a JSON scalar 400
  // first; the handler still refuses one it is handed.
  for (const [label, body] of [["a JSON array", [{ url: PAGE_URL }]], ["a JSON string (handler only)", "x"], ["no body", undefined]]) {
    const answer = await call(route, body);
    check(`route: 415 json-required for ${label} (postJson checked only the Content-Type)`,
      answer.status === 415 && answer.body?.ok === false && answer.body?.error === "Send the request as JSON." &&
        answer.body?.code === "json-required",
      JSON.stringify(answer));
  }
  const refused = await call(route, { url: "https://www.notion.so/help/guides" });
  check("route: 400 not_notion_page for a link that is not a Notion page, in the envelope",
    refused.status === 400 &&
      JSON.stringify(refused.body) === JSON.stringify({ ok: false, code: "not_notion_page", error: "url isn't a Notion page link." }),
    JSON.stringify(refused));
  const noUrl = await call(route, {});
  check("route: 400 invalid_url for a body with no url string, in the envelope",
    noUrl.status === 400 && JSON.stringify(noUrl.body) === JSON.stringify({ ok: false, code: "invalid_url", error: "url must be a string." }),
    JSON.stringify(noUrl));
  const opened = await call(route, { url: PAGE_URL, app: "Calculator" });
  check("route on the primary: openApp(<deep link>, {app: \"Notion\", timeoutMs: 8000}) -> { ok:true } (the stray seam ignored)",
    opened.status === 200 && JSON.stringify(opened.body) === JSON.stringify({ ok: true }) &&
      primary.opens.length === 1 && primary.opens[0].url === DEEP_LINK &&
      JSON.stringify(primary.opens[0].opts) === JSON.stringify({ app: "Notion", timeoutMs: 8000 }) &&
      !fs.existsSync(strayLog),
    JSON.stringify({ opened, opens: primary.opens }));
  const pending = fakeCtx({ isPrimary: true, answer: { ok: false, error: "timed out", killed: true } });
  register(pending.ctx);
  const cold = await call(pending.routes[0], { url: PAGE_URL });
  check("route on the primary: a killed open answers pending",
    JSON.stringify(cold.body) === JSON.stringify({ ok: true, pending: true }), JSON.stringify(cold));
}
{
  const logPath = path.join(fixtureRoot, "route-open.log");
  const isolated = fakeCtx({ isPrimary: false, log: logPath });
  register(isolated.ctx);
  const recorded = await call(isolated.routes[0], { url: PAGE_URL });
  check("route off the primary: the seam records the deep link; openApp never runs",
    JSON.stringify(recorded.body) === JSON.stringify({ ok: true, recorded: true }) &&
      readLog(logPath) === `${JSON.stringify([DEEP_LINK])}\n` && isolated.opens.length === 0,
    JSON.stringify({ recorded, opens: isolated.opens }));
  const bare = fakeCtx({ isPrimary: false, log: "" });
  register(bare.ctx);
  const off = await call(bare.routes[0], { url: PAGE_URL });
  check("route off the primary with no seam (a guard regression): a soft 200 open_disabled, openApp never runs",
    off.status === 200 && off.body?.ok === false && off.body?.code === "open_disabled" &&
      off.body?.error === "Notion desktop open is off on this instance." && bare.opens.length === 0,
    JSON.stringify(off));
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-notion-links");
