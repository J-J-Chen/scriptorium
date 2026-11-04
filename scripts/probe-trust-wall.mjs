#!/usr/bin/env node
// probe-trust-wall.mjs — e2e for the loopback trust wall (http-trust.js, mounted
// first in server.js and at the top of its upgrade handler). An isolated server
// (bootProbeServer) is driven with raw node:http requests, so Host, Origin and
// Sec-Fetch-* are exactly what a browser, a rebinding page or a curl hook sends:
//  - a foreign Host gets 421 on a static page and on /api; an upgrade with
//    `Host: [` leaves the server alive (it used to throw, uncaught);
//  - each of the six WebSocket paths refuses a foreign Origin with 403 (no 101;
//    the wall's JSON body, as on /api) and accepts no Origin and the app's own;
//  - cross-site GETs and text/plain POSTs are refused and change nothing, while
//    Google's OAuth redirect still reaches its state check;
//  - curl-shaped hooks still pass; /api/linear/open is JSON-only; the
//    notification deep-link target is compared by origin; a text/plain
//    POST /api/terminals no longer 500s; REPORT_VIEWER_ALLOWED_HOSTS admits a name.
//  - the app shell: GET / carries X-Frame-Options and the enforcing CSP (0.15)
//    whose hash matches index.html's inline script; a headless Chrome loads the
//    app with no violation, then a real script-src violation is blocked and its
//    report logs one deduped [csp] line; a report POST with `Origin: null` is
//    logged, not refused; SCRIPTORIUM_CSP=report-only sends it Report-Only.
// Run: node scripts/probe-trust-wall.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { inlineScriptBodies } from "../http-trust.js";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.dirname(path.dirname(new URL(import.meta.url).pathname));

const fixtureDir = tmpDir("trust-wall", { reap: true });
const workspacesDir = path.join(fixtureDir, "workspaces");
const readableFile = path.join(fixtureDir, "readable.txt");
fs.mkdirSync(workspacesDir, { recursive: true });
fs.writeFileSync(readableFile, "trust wall fixture\n");

function rawRequest(port, { method = "GET", urlPath, headers = {}, body = null, host = `127.0.0.1:${port}` }) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: urlPath,
      setHost: false,
      headers: { ...(host === null ? {} : { host }), ...headers },
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", (error) => resolve({ status: "error", error: error.message, text: "" }));
    req.end(body ?? undefined);
  });
}

function rawUpgrade(port, urlPath, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: urlPath,
      setHost: false,
      headers: {
        host: `127.0.0.1:${port}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ status: 101 });
    });
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", (error) => resolve({ status: "error", error: error.message }));
    req.end();
  });
}

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const workspaceDirs = () => fs.readdirSync(workspacesDir).sort().join(",");

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_REQUESTS: "1",
    REPORT_VIEWER_NOTIF_OPEN_DRYRUN: "1",
    // A Chrome-family default browser, so the open route reaches the dry run
    // (a CI runner's default is not Chrome: the route would really `open`).
    REPORT_VIEWER_STEER_BUNDLE_ID: "com.google.chrome",
    REPORT_VIEWER_WORKSPACES_DIR: workspacesDir,
    REPORT_VIEWER_FILE_ROOTS: fixtureDir,
    REPORT_VIEWER_ALLOWED_HOSTS: "",
    REPORT_VIEWER_BASE_URL: "",
  },
});
const { port } = harness;
const OWN = `http://127.0.0.1:${port}`;
try {
  // --- Host (DNS rebinding) ---------------------------------------------------
  for (const urlPath of ["/", "/api/config"]) {
    const res = await rawRequest(port, { urlPath, host: `rebind.example.invalid:${port}` });
    check(`a foreign Host on GET ${urlPath} gets 421`, res.status === 421, `status=${res.status}`);
    if (urlPath === "/api/config") {
      check("the 421 body is the wall's JSON (the envelope), no-store, and reflects nothing",
        json(res.text)?.code === "cross_origin_request" && json(res.text)?.ok === false
          && json(res.text)?.error === "This server answers only its own host names." && res.headers["cache-control"] === "no-store"
          && !res.text.includes("rebind"), res.text);
    }
  }
  const noHost = await rawRequest(port, { urlPath: "/api/config", host: null });
  // Node's HTTP/1.1 parser refuses a Host-less request itself (400) before the
  // wall runs; either way it never reaches a route.
  check("no Host header is refused (Node's 400, or the wall's 421)", [400, 421].includes(noHost.status), `status=${noHost.status}`);
  const ownHost = await rawRequest(port, { urlPath: "/api/config", host: `localhost:${port}` });
  check("our own Host names pass (localhost)", ownHost.status === 200, `status=${ownHost.status}`);

  // --- WebSocket upgrades -----------------------------------------------------
  const terminal = await harness.createTerminal();
  const wsPaths = [
    `/api/terminals/${terminal.id}/socket`,
    "/api/requests/req_trustwallprobe/stream",
    "/api/notifications/socket",
    "/api/workspaces/socket",
    "/api/tasks/socket",
    "/api/events/socket",
  ];
  for (const wsPath of wsPaths) {
    const name = wsPath.replace(terminal.id, "<id>");
    const foreign = await rawUpgrade(port, wsPath, { origin: "https://evil.example.invalid" });
    check(`WS ${name}: a foreign Origin gets 403, no 101, with the wall's JSON body (no-store, reflecting nothing)`,
      foreign.status === 403 && json(foreign.text)?.ok === false && json(foreign.text)?.code === "cross_origin_request"
        && foreign.headers?.["cache-control"] === "no-store" && !foreign.text.includes("evil"), `status=${foreign.status} ${foreign.text}`);
    const none = await rawUpgrade(port, wsPath);
    check(`WS ${name}: no Origin (the ws client) gets 101`, none.status === 101, `status=${none.status}`);
    const own = await rawUpgrade(port, wsPath, { origin: OWN, "sec-fetch-site": "same-origin" });
    check(`WS ${name}: the app's own Origin gets 101`, own.status === 101, `status=${own.status}`);
  }
  const crossSiteWs = await rawUpgrade(port, wsPaths[0], { "sec-fetch-site": "cross-site" });
  check("WS: Sec-Fetch-Site cross-site with no Origin gets 403", crossSiteWs.status === 403, `status=${crossSiteWs.status}`);
  const rebindWs = await rawUpgrade(port, wsPaths[0], { host: `rebind.example.invalid:${port}` });
  check("WS: a foreign Host gets 421, the wall's JSON body reflecting nothing",
    rebindWs.status === 421 && json(rebindWs.text)?.code === "cross_origin_request" && !rebindWs.text.includes("rebind"),
    `status=${rebindWs.status} ${rebindWs.text}`);
  const bracketWs = await rawUpgrade(port, wsPaths[0], { host: "[" });
  await sleep(200);
  const alive = await rawRequest(port, { urlPath: "/api/config" });
  check("WS: `Host: [` is refused and the server stays up", bracketWs.status === 421 && alive.status === 200,
    `upgrade=${bracketWs.status} followUp=${alive.status}`);

  // --- cross-site reads --------------------------------------------------------
  const configCross = await rawRequest(port, { urlPath: "/api/config", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } });
  check("GET /api/config with Sec-Fetch-Site: cross-site gets 403, the envelope",
    configCross.status === 403 && json(configCross.text)?.code === "cross_origin_request" && json(configCross.text)?.ok === false
      && json(configCross.text)?.error === "Cross-origin requests to the local Scriptorium are refused.", `status=${configCross.status}`);
  const fileUrl = `/api/files/content?path=${encodeURIComponent(readableFile)}`;
  const fileSame = await rawRequest(port, { urlPath: fileUrl, headers: { "sec-fetch-site": "same-origin" } });
  const fileCross = await rawRequest(port, { urlPath: fileUrl, headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } });
  check("GET /api/files/content: same-origin reads the file, cross-site gets the wall's 403",
    fileSame.status === 200 && fileCross.status === 403 && json(fileCross.text)?.code === "cross_origin_request",
    `same=${fileSame.status} cross=${fileCross.status}`);
  const oauth = await rawRequest(port, {
    urlPath: "/api/gmail/oauth/callback?state=x",
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
  });
  check("the Gmail OAuth redirect (cross-site navigate) reaches its state check: 400, HTML",
    oauth.status === 400 && /html/.test(oauth.headers["content-type"] || ""), `status=${oauth.status}`);

  // --- cross-site writes -------------------------------------------------------
  const before = workspaceDirs();
  for (const site of ["cross-site", "same-site"]) {
    const res = await rawRequest(port, {
      method: "POST",
      urlPath: "/api/workspaces/create",
      headers: { "content-type": "text/plain", "sec-fetch-site": site, "sec-fetch-mode": "no-cors" },
      body: JSON.stringify({ name: "trial" }),
    });
    check(`a text/plain POST /api/workspaces/create with Sec-Fetch-Site: ${site} gets 403`, res.status === 403, `status=${res.status}`);
  }
  const nullOrigin = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/workspaces/create",
    headers: { "content-type": "application/json", origin: "null" },
    body: JSON.stringify({ name: "trial" }),
  });
  check("an Origin: null POST gets 403", nullOrigin.status === 403, `status=${nullOrigin.status}`);
  await sleep(200);
  const workspaces = json((await rawRequest(port, { urlPath: "/api/workspaces" })).text);
  const names = JSON.stringify(workspaces || {});
  check("no refused POST created a workspace dir or a workspace",
    workspaceDirs() === before && !names.includes('"trial"'), `dirs=${workspaceDirs()}`);
  const restart = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/server/restart",
    headers: { "content-type": "text/plain", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
  });
  check("a cross-site POST /api/server/restart gets 403", restart.status === 403, `status=${restart.status}`);

  // --- what must keep passing --------------------------------------------------
  const signal = await rawRequest(port, {
    method: "POST",
    urlPath: `/api/terminals/${terminal.id}/signal?type=stop`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: "Stop" }),
  });
  check("a curl-shaped signal POST (no Origin) is not refused by the wall",
    ![403, 421].includes(signal.status) && signal.status !== "error", `status=${signal.status}`);
  const linear = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/linear/open",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ url: "https://linear.app/acme/issue/ACME-1" }),
  });
  check("a header-less text/plain POST /api/linear/open gets 415", linear.status === 415, `status=${linear.status}`);
  for (const target of [`http://localhost:${port}@evil.invalid/`, `http://localhost:${port}0/`]) {
    const res = await rawRequest(port, {
      method: "POST",
      urlPath: "/api/notifications/open",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target }),
    });
    check(`/api/notifications/open refuses ${target} with 400`, res.status === 400, `status=${res.status}`);
  }
  if (process.platform === "darwin") {
    const own = await rawRequest(port, {
      method: "POST",
      urlPath: "/api/notifications/open",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: `http://localhost:${port}/#probe` }),
    });
    check("/api/notifications/open still takes our own URL (dry run)", own.status === 200 && json(own.text)?.dryRun === true, own.text);
  }
  const logBefore = harness.logs().length;
  const plainTerminal = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/terminals",
    headers: { "content-type": "text/plain" },
    body: "x",
  });
  await sleep(200);
  const newLog = harness.logs().slice(logBefore);
  check("a no-Origin text/plain POST /api/terminals is not a 500, and logs no stack",
    plainTerminal.status !== 500 && !/TypeError|\n\s+at /.test(newLog), `status=${plainTerminal.status} log=${newLog.slice(0, 300)}`);
  const plainId = json(plainTerminal.text)?.id;
  if (plainId) await harness.deleteTerminal(plainId);

  const trustLines = harness.logs().split("\n").filter((line) => line.startsWith("[trust] rejected"));
  check("the first rejection of each kind is logged once ([trust] rejected host|origin|fetch-site)",
    ["host", "origin", "fetch-site"].every((kind) => trustLines.filter((l) => l.startsWith(`[trust] rejected ${kind} `)).length === 1),
    trustLines.join(" | "));

  // --- the app shell's CSP (enforced, 0.15) and the report route ---------------
  const shell = await rawRequest(port, { urlPath: "/" });
  const enforced = shell.headers["content-security-policy"] || "";
  const inline = inlineScriptBodies(fs.readFileSync(path.join(ROOT_DIR, "public", "index.html"), "utf8"));
  const wantHash = `'sha256-${crypto.createHash("sha256").update(inline[0] ?? "", "utf8").digest("base64")}'`;
  check("GET / carries X-Frame-Options: SAMEORIGIN and the enforcing CSP, not Report-Only",
    shell.status === 200 && shell.headers["x-frame-options"] === "SAMEORIGIN" && enforced
      && !shell.headers["content-security-policy-report-only"],
    `status=${shell.status} xfo=${shell.headers["x-frame-options"]} report-only=${shell.headers["content-security-policy-report-only"]}`);
  check("GET /'s CSP hashes index.html's one inline script, keeps frame-ancestors 'self' and reports to /api/csp-report",
    inline.length === 1 && enforced.includes(`script-src 'self' ${wantHash};`) && enforced.includes("report-uri /api/csp-report")
      && enforced.includes("frame-ancestors 'self'") && enforced.includes(`connect-src 'self' ws://127.0.0.1:${port};`), enforced);
  check("a default boot logs no [csp] mode line (the escape hatch is off)", !/^\[csp\] mode=/m.test(harness.logs()));
  const asset = await rawRequest(port, { urlPath: "/css/tokens.css" });
  check("a non-HTML static file carries none of the three headers",
    !asset.headers["content-security-policy"] && !asset.headers["content-security-policy-report-only"] && !asset.headers["x-frame-options"]);

  const cspLines = () => harness.logs().split("\n").filter((line) => line.startsWith("[csp] "));
  const cspBefore = cspLines().length;
  let browser = null;
  try {
    browser = await launchBrowser({
      // The profile under the harness state dir: Chrome's argv names it, so the
      // harness's sweeps end it if this probe dies.
      dir: harness.stateDir,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const page = await browser.newPage();
    await page.goto(`${OWN}/`, { waitUntil: "load" });
    // The app's own load first, before anything is injected: under enforcement
    // a stale inline-script hash (or any other source the policy lacks) would
    // be blocked and reported here, and its line would dedupe into the one
    // the injected scripts produce below.
    await sleep(1500);
    const ownLoad = cspLines().slice(cspBefore);
    check("the app shell's own load (its hashed inline script, the vendor scripts, app.js) reports no violation",
      ownLoad.length === 0, JSON.stringify(ownLoad));
    await page.evaluate(() => {
      for (let i = 0; i < 2; i += 1) {
        const script = document.createElement("script");
        script.textContent = "window.__cspProbe = (window.__cspProbe || 0) + 1;";
        document.body.append(script);
      }
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !cspLines().slice(cspBefore).some((l) => l.includes("blocked=inline"))) await sleep(100);
    await sleep(500);
    const ran = await page.evaluate(() => window.__cspProbe);
    const inlineLines = cspLines().slice(cspBefore).filter((l) => l.includes("blocked=inline"));
    check("a real Chrome script-src violation is blocked (the script never ran) and logs exactly one [csp] line",
      inlineLines.length === 1 && /^\[csp\] violation script-src(?:-elem)? blocked=inline$/.test(inlineLines[0]) && ran === undefined,
      `lines=${JSON.stringify(cspLines().slice(cspBefore))} ran=${ran}`);
    check("the injected scripts report nothing else (no other [csp] line)",
      cspLines().slice(cspBefore).length === inlineLines.length, JSON.stringify(cspLines().slice(cspBefore)));
  } catch (error) {
    check("headless Chrome on the app shell ran", false, error.message);
  } finally {
    await browser?.close().catch(() => {});
  }

  const synthetic = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/csp-report",
    headers: { "content-type": "application/csp-report", origin: "null", "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ "csp-report": {
      "document-uri": `${OWN}/`, "effective-directive": "img-src",
      "blocked-uri": "https://images.example.invalid/a/private/path.png?token=abc",
    } }),
  });
  await sleep(200);
  const imgLines = cspLines().filter((l) => l.includes("img-src"));
  check("a report POST with Origin: null is logged, origin only, and answered 204",
    synthetic.status === 204 && imgLines.length === 1 && imgLines[0] === "[csp] violation img-src blocked=https://images.example.invalid",
    `status=${synthetic.status} lines=${JSON.stringify(imgLines)}`);
  const junk = await rawRequest(port, {
    method: "POST",
    urlPath: "/api/csp-report",
    headers: { "content-type": "application/reports+json" },
    body: "{not json",
  });
  check("a malformed report body still answers 204", junk.status === 204, `status=${junk.status}`);

  // --- REPORT_VIEWER_ALLOWED_HOSTS ---------------------------------------------
  const devHost = `devbox.invalid:${port}`;
  const refused = await rawRequest(port, { urlPath: "/api/config", host: devHost });
  await harness.restart({ REPORT_VIEWER_ALLOWED_HOSTS: devHost });
  const admitted = await rawRequest(port, { urlPath: "/api/config", host: devHost });
  const admittedWs = await rawUpgrade(port, "/api/workspaces/socket", { host: devHost, origin: `http://${devHost}` });
  check("REPORT_VIEWER_ALLOWED_HOSTS admits that Host (HTTP and its own Origin on an upgrade)",
    refused.status === 421 && admitted.status === 200 && admittedWs.status === 101,
    `before=${refused.status} after=${admitted.status} ws=${admittedWs.status}`);

  // --- the escape hatch: REPORT_VIEWER_CSP=report-only (0.15) -------------------
  await harness.restart({ REPORT_VIEWER_CSP: "report-only" });
  const hatch = await rawRequest(port, { urlPath: "/" });
  const hatchPolicy = hatch.headers["content-security-policy-report-only"] || "";
  check("REPORT_VIEWER_CSP=report-only sends the same policy Report-Only, with no enforcing header",
    hatch.status === 200 && !hatch.headers["content-security-policy"] && hatchPolicy.includes(`script-src 'self' ${wantHash};`)
      && hatchPolicy.includes("report-uri /api/csp-report") && hatch.headers["x-frame-options"] === "SAMEORIGIN",
    `status=${hatch.status} enforcing=${hatch.headers["content-security-policy"]} report-only=${hatchPolicy}`);
  check("...and logs one [csp] mode=report-only line at boot",
    (harness.logs().match(/^\[csp\] mode=report-only: /gm) || []).length === 1);
} finally {
  await harness.shutdown();
}

finish("probe-trust-wall");
