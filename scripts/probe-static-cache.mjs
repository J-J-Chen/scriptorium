// probe-static-cache.mjs — static caching and the narrow vendor mounts
// (src/server/http/static.js, phase 4 increment 4.34). Standalone:
// `node scripts/probe-static-cache.mjs`.
//
// An isolated server (bootProbeServer; reaped on exit):
//  - the app shell, a public/ module, a /shared module, an on plugin's client
//    entry and styles, and each vendor file the FE loads answer 200
//    with `Cache-Control: no-cache` and an ETag;
//  - each one revalidated with its ETag answers 304, still no-cache; the app
//    shell's 304 keeps its X-Frame-Options and CSP (enforced, 0.15) headers;
//  - a shipped .map sibling is served; anything else under a vendor mount
//    answers 404 (`/vendor/emoji-datasource/package.json`, an absent .map, a
//    README, a directory).
// In process, over a temp tree (the checkout's files are never touched): the
// same helpers behind express answer a fresh body, with a new ETag, to the
// old ETag once a file's mtime changes, for a public-style mount and a
// vendor-style one. Then a headless Chrome (profile under that tree) goes Back
// to a page whose files changed meanwhile: with index.html's real inline
// script at the top of the page, the reload runs only the new code (no stale
// script runs, and a plugin-style import() after load matches the core);
// without it (the control), Chrome runs the cached old code.
import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import { bootProbeServer, check, finish, launchBrowser, tmpDir } from "./probe-lib.mjs";
import { revalidateHeaders, vendorStatic } from "../src/server/http/static.js";
import { FE_VENDOR_MOUNTS } from "../asset-fingerprint.js";
import { inlineScriptBodies } from "../http-trust.js";

const PAGE_VENDOR_FILES = [
  "/vendor/dompurify/purify.min.js",
  "/vendor/emoji-datasource/emoji.json",
  "/vendor/lit-html/lit-html.js",
  "/vendor/marked/marked.min.js",
  "/vendor/xterm-fit/lib/addon-fit.js",
  "/vendor/xterm-webgl/lib/addon-webgl.js",
  "/vendor/xterm/css/xterm.css",
  "/vendor/xterm/lib/xterm.js",
];

// node:http, not fetch: fetch adds `Cache-Control: no-cache` to a request
// that carries If-None-Match, and send() never answers 304 to that.
function get(base, url, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${url}`, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const cc = (res) => res.headers.get("cache-control");

async function revalidates(base, label, url, { extra } = {}) {
  const first = await get(base, url);
  const etag = first.headers.get("etag");
  check(`${label}: 200, no-cache, with an ETag`, first.status === 200 && cc(first) === "no-cache" && Boolean(etag),
    `${url} -> ${first.status} cache-control=${cc(first)} etag=${etag}`);
  if (!etag) return;
  const again = await get(base, url, { "If-None-Match": etag });
  check(`${label}: revalidated with its ETag -> 304, still no-cache, no body`,
    again.status === 304 && cc(again) === "no-cache" && again.body === "", `${url} -> ${again.status} cache-control=${cc(again)}`);
  extra?.(first, again);
}

async function liveServer() {
  // The requests plugin ships a client entry and a styles.css.
  const harness = await bootProbeServer({ env: { REPORT_VIEWER_REQUESTS: "1" } });
  const base = `http://127.0.0.1:${harness.port}`;
  try {
    await revalidates(base, "the app shell (/)", "/", {
      extra: (first, again) => {
        const kept = ["x-frame-options", "content-security-policy"]
          .filter((name) => first.headers.get(name) && again.headers.get(name) === first.headers.get(name));
        check("the app shell's 304 keeps X-Frame-Options and its CSP", kept.length === 2, kept.join(", "));
      },
    });
    await revalidates(base, "a public/ module (/app.js)", "/app.js");
    const shared = fsSync.readdirSync(new URL("../shared/", import.meta.url)).filter((name) => name.endsWith(".js")).sort()[0];
    await revalidates(base, `a /shared module (/shared/${shared})`, `/shared/${shared}`);
    const plugins = JSON.parse((await get(base, "/api/config")).body)?.plugins ?? [];
    const plugin = plugins.find((p) => p.id === "requests" && p.state === "on" && p.client && p.styles);
    check("the requests plugin is on, with a client entry and styles", Boolean(plugin), JSON.stringify(plugins.map((p) => [p.id, p.state])));
    if (plugin) {
      await revalidates(base, `plugin ${plugin.id}'s client entry`, plugin.client);
      await revalidates(base, `plugin ${plugin.id}'s styles`, plugin.styles);
    }
    for (const url of PAGE_VENDOR_FILES) await revalidates(base, url, url);
    const head = await get(base, "/vendor/marked/marked.min.js", {}, "HEAD");
    check("HEAD on a listed vendor file answers 200", head.status === 200 && cc(head) === "no-cache", `${head.status}`);
    const map = await get(base, "/vendor/xterm/lib/xterm.js.map");
    check("a shipped .map sibling is served", map.status === 200 && cc(map) === "no-cache", `${map.status}`);
    for (const url of [
      "/vendor/emoji-datasource/package.json",
      "/vendor/marked/marked.min.js.map",
      "/vendor/marked/README.md",
      "/vendor/xterm/lib/",
      "/vendor/xterm/package.json",
      "/vendor/dompurify/purify.js",
    ]) {
      const res = await get(base, url);
      check(`outside the allowlist: ${url} -> 404`, res.status === 404 && !res.body.includes("{\"name\""), `${res.status}`);
    }
  } finally {
    await harness.shutdown();
  }
}

// The helpers over a temp tree: a changed mtime is a new ETag and a fresh body.
async function mtimeChange() {
  const dir = tmpDir("static-cache", { reap: true });
  const publicDir = path.join(dir, "public");
  const vendorDir = path.join(dir, "pkg");
  fsSync.mkdirSync(publicDir);
  fsSync.mkdirSync(path.join(vendorDir, "lib"), { recursive: true });
  fsSync.writeFileSync(path.join(publicDir, "app.js"), "export const one = 1;\n");
  fsSync.writeFileSync(path.join(vendorDir, "lib", "kit.js"), "window.kit = 1;\n");
  fsSync.writeFileSync(path.join(vendorDir, "package.json"), "{\"name\":\"kit\"}\n");
  const app = express();
  app.use(express.static(publicDir, { setHeaders: revalidateHeaders }));
  app.use("/vendor/kit", vendorStatic({ root: vendorDir, files: ["lib/kit.js"] }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const [label, url, file] of [
      ["public-style mount", "/app.js", path.join(publicDir, "app.js")],
      ["vendor-style mount", "/vendor/kit/lib/kit.js", path.join(vendorDir, "lib", "kit.js")],
    ]) {
      const first = await get(base, url);
      const etag = first.headers.get("etag");
      const same = await get(base, url, { "If-None-Match": etag });
      check(`${label}: unchanged -> 304`, same.status === 304, `${same.status}`);
      const later = new Date(Date.now() + 60_000);
      fsSync.utimesSync(file, later, later);
      const fresh = await get(base, url, { "If-None-Match": etag });
      check(`${label}: after an mtime change the old ETag gets 200 with the body and a new ETag`,
        fresh.status === 200 && fresh.body === first.body && fresh.body.length > 0 && fresh.headers.get("etag") !== etag,
        `${fresh.status} ${etag} -> ${fresh.headers.get("etag")}`);
    }
    const outside = await get(base, "/vendor/kit/package.json");
    check("vendor-style mount: a file outside its list -> 404", outside.status === 404, `${outside.status}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// A Back to a page whose files changed while the tab was away. `inline` is
// the page's first script (index.html's real one, or "" for the control).
async function historyLoad(dir, inline) {
  const site = path.join(dir, inline ? "guarded" : "control");
  fsSync.mkdirSync(site);
  const write = (v) => {
    fsSync.writeFileSync(path.join(site, "index.html"), `<!doctype html><html><head><script>${inline}</script>`
      + `<script src="/vendor.js"></script><script type="module" src="/app.js"></script></head><body>v${v}</body></html>`);
    fsSync.writeFileSync(path.join(site, "vendor.js"), `window.__vendor = ${v}; fetch("/ran?vendor=${v}");\n`);
    fsSync.writeFileSync(path.join(site, "app.js"), `import { core } from "./core.js"; window.__app = core; fetch("/ran?app=${v}");\n`
      + `addEventListener("load", () => setTimeout(() => import("/plugin.js").then((m) => { window.__plugin = m.plugin; }, (e) => { window.__plugin = String(e); }), 50));\n`);
    fsSync.writeFileSync(path.join(site, "core.js"), v === 1 ? `export const core = 1;\n` : `export const core = 2; export const helper = 2;\n`);
    fsSync.writeFileSync(path.join(site, "plugin.js"), v === 1 ? `export const plugin = 1;\n` : `import { helper } from "./core.js"; export const plugin = helper;\n`);
    fsSync.writeFileSync(path.join(site, "away.html"), "<!doctype html><title>away</title>");
    const at = new Date(Date.now() + v * 60_000);
    for (const name of fsSync.readdirSync(site)) fsSync.utimesSync(path.join(site, name), at, at);
  };
  write(1);
  const ran = [];
  const app = express();
  app.get("/ran", (req, res) => { ran.push(req.url.split("?")[1]); res.status(204).end(); });
  app.use(express.static(site, { setHeaders: revalidateHeaders }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
  let browser = null;
  try {
    browser = await launchBrowser({
      dir: site,
      headless: true,
      // A bfcache restore keeps the old page alive (the app's sockets make it
      // ineligible anyway); this is the cache-backed history load.
      args: ["--no-first-run", "--disable-gpu", "--disable-back-forward-cache", "--disable-features=BackForwardCache"],
    });
    const page = await browser.newPage();
    await page.goto(`${base}/`, { waitUntil: "load" });
    await settle();
    await page.goto(`${base}/away.html`, { waitUntil: "load" });
    write(2);
    ran.length = 0;
    await page.goBack({ waitUntil: "load" });
    await page.waitForFunction("window.__plugin !== undefined", { timeout: 10_000 }).catch(() => {});
    await settle();
    const seen = await page.evaluate(() => ({
      vendor: window.__vendor, app: window.__app, plugin: window.__plugin,
      nav: performance.getEntriesByType("navigation")[0]?.type,
    }));
    return { seen, ran: [...ran] };
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function historyLoads() {
  const dir = tmpDir("static-history", { reap: true });
  const shell = inlineScriptBodies(fsSync.readFileSync(new URL("../public/index.html", import.meta.url), "utf8"))[0] ?? "";
  check("index.html's inline script reloads a back_forward load", /back_forward/.test(shell) && /location\.reload\(\)/.test(shell));
  const guarded = await historyLoad(dir, shell);
  check("Back to a changed page, with index.html's inline script: reloaded, only the new code ran",
    guarded.seen.nav === "reload" && guarded.seen.vendor === 2 && guarded.seen.app === 2 && guarded.seen.plugin === 2
      && guarded.ran.length > 0 && guarded.ran.every((entry) => entry.endsWith("=2")),
    JSON.stringify(guarded));
  const control = await historyLoad(dir, "");
  check("control: the same Back without it runs the cached old code (what the guard is for)",
    control.seen.nav === "back_forward" && control.seen.app === 1 && control.seen.plugin !== 2,
    JSON.stringify(control));
}

check("FE_VENDOR_MOUNTS lists exactly the vendor files the FE loads",
  JSON.stringify(FE_VENDOR_MOUNTS.flatMap(({ mount, files }) => files.map((file) => `${mount}/${file}`)).sort())
    === JSON.stringify([...PAGE_VENDOR_FILES].sort()));
try {
  await liveServer();
  await mtimeChange();
  await historyLoads();
} catch (error) {
  check("the probe ran to the end", false, error?.stack || String(error));
}
finish("probe-static-cache");
