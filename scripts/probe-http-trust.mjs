#!/usr/bin/env node
// probe-http-trust.mjs — PURE unit for http-trust.js, the loopback trust wall:
// the allowed Host/Origin sets, checkHttp's and checkUpgrade's truth tables (the
// Gmail OAuth navigate allowlist and the CSP report route included), isOwnUrl's
// origin compare, and the app-shell CSP helpers (inline-script bodies, the
// policy, a report reduced to directive + origin). The e2e half (the wall
// mounted in a real server, every WebSocket path, a real Chrome report) is
// probe-trust-wall.mjs.
// Run: node scripts/probe-http-trust.mjs
import { allowedHosts, allowedOrigins, appShellCsp, createTrustWall, cspViolations, inlineScriptBodies } from "../http-trust.js";
import { check, finish } from "./probe-lib.mjs";

const PORT = 3777;
const OWN = `http://localhost:${PORT}`;
const wall = createTrustWall({ port: PORT, env: {} });
const req = (method, url, headers = {}) => ({ method, url, headers: { host: `127.0.0.1:${PORT}`, ...headers } });
const verdict = (v) => (v.ok ? "ok" : `${v.status}/${v.kind}`);

// --- allowed sets ---------------------------------------------------------------
const hosts = allowedHosts({ port: PORT, env: {} });
check("hosts: the three loopback names on the port", ["127.0.0.1:3777", "localhost:3777", "[::1]:3777"].every((h) => hosts.has(h)) && hosts.size === 3, [...hosts].join(" "));
const extra = allowedHosts({
  port: PORT,
  env: { REPORT_VIEWER_ALLOWED_HOSTS: " DevBox.invalid:3777 , other.invalid:9000,, ", REPORT_VIEWER_BASE_URL: "https://dash.example.invalid/x" },
});
check("hosts: REPORT_VIEWER_ALLOWED_HOSTS entries (trimmed, lowercased) and BASE_URL's host",
  extra.has("devbox.invalid:3777") && extra.has("other.invalid:9000") && extra.has("dash.example.invalid") && extra.size === 6, [...extra].join(" "));
check("hosts: a bad BASE_URL adds nothing", allowedHosts({ port: PORT, env: { REPORT_VIEWER_BASE_URL: "not a url" } }).size === 3);
check("hosts: port 80 also allows the bare names", allowedHosts({ port: 80, env: {} }).has("localhost"));
const origins = allowedOrigins({ port: PORT, env: { REPORT_VIEWER_BASE_URL: "https://dash.example.invalid/x" } });
check("origins: http:// + each host, plus BASE_URL's own (https) origin",
  origins.has(OWN) && origins.has("http://127.0.0.1:3777") && origins.has("http://[::1]:3777") && origins.has("https://dash.example.invalid"),
  [...origins].join(" "));

// --- checkHttp ------------------------------------------------------------------
const httpCases = [
  ["no Host -> 421", { method: "GET", url: "/api/config", headers: {} }, "421/host"],
  ["foreign Host on a static file -> 421", req("GET", "/", { host: "rebind.example.invalid:3777" }), "421/host"],
  ["foreign Host on /api -> 421", req("GET", "/api/config", { host: "rebind.example.invalid:3777" }), "421/host"],
  ["right name, wrong port -> 421", req("GET", "/api/config", { host: "localhost:37770" }), "421/host"],
  ["malformed Host -> 421", req("GET", "/api/config", { host: "[" }), "421/host"],
  ["Host is case-insensitive", req("GET", "/api/config", { host: "LocalHost:3777" }), "ok"],
  ["curl/Node shape (no Origin, no Sec-Fetch) GET", req("GET", "/api/config"), "ok"],
  ["curl/Node shape POST (a hook)", req("POST", "/api/terminals/t1/signal?type=stop", { "content-type": "application/json" }), "ok"],
  ["Node fetch: sec-fetch-mode cors only", req("POST", "/api/x", { "sec-fetch-mode": "cors" }), "ok"],
  ["same-origin browser POST", req("POST", "/api/workspaces/create", { origin: OWN, "sec-fetch-site": "same-origin" }), "ok"],
  ["typed URL / bookmark (Sec-Fetch-Site none)", req("GET", "/api/files/content?path=/x", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" }), "ok"],
  ["cross-site GET /api -> 403", req("GET", "/api/config", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["same-site GET /api -> 403", req("GET", "/api/config", { "sec-fetch-site": "same-site" }), "403/fetch-site"],
  ["cross-site GET reaches /API case-insensitively -> 403", req("GET", "/API/Config", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["cross-site HEAD /api -> 403", req("HEAD", "/api/usage", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["cross-site OPTIONS /api -> 403", req("OPTIONS", "/api/config", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["cross-site text/plain POST -> 403", req("POST", "/api/workspaces/create", { "sec-fetch-site": "cross-site", "content-type": "text/plain" }), "403/fetch-site"],
  ["cross-site GET outside /api passes (static page)", req("GET", "/index.html", { "sec-fetch-site": "cross-site" }), "ok"],
  ["cross-site GET /apix is not /api", req("GET", "/apix", { "sec-fetch-site": "cross-site" }), "ok"],
  ["cross-site GET /api itself -> 403", req("GET", "/api", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["OAuth callback, cross-site navigate -> pass", req("GET", "/api/gmail/oauth/callback?state=x&code=y", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }), "ok"],
  ["OAuth callback, cross-site but not navigate -> 403", req("GET", "/api/gmail/oauth/callback?state=x", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }), "403/fetch-site"],
  ["OAuth callback POST, cross-site navigate -> 403", req("POST", "/api/gmail/oauth/callback", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }), "403/fetch-site"],
  ["another path, cross-site navigate -> 403", req("GET", "/api/gmail/oauth/start", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }), "403/fetch-site"],
  ["POST with a foreign Origin and no Sec-Fetch -> 403", req("POST", "/api/server/restart", { origin: "https://evil.example.invalid" }), "403/origin"],
  ["POST with Origin: null -> 403", req("POST", "/api/workspaces/create", { origin: "null" }), "403/origin"],
  ["POST with an empty Origin -> 403", req("POST", "/api/workspaces/create", { origin: "" }), "403/origin"],
  ["POST with our Origin on another port -> 403", req("POST", "/api/x", { origin: "http://localhost:37770" }), "403/origin"],
  ["POST with an https twin of our origin -> 403", req("POST", "/api/x", { origin: "https://localhost:3777" }), "403/origin"],
  ["GET with a foreign Origin (no Sec-Fetch) passes: Origin gates non-GET only", req("GET", "/api/config", { origin: "https://evil.example.invalid" }), "ok"],
  ["DELETE with our Origin passes", req("DELETE", "/api/x", { origin: "http://127.0.0.1:3777" }), "ok"],
  ["array-valued header is read, never thrown on", req("POST", "/api/x", { origin: ["https://evil.example.invalid"] }), "403/origin"],
  ["CSP report POST with Origin: null, cross-site -> pass (log-only route)", req("POST", "/api/csp-report", { origin: "null", "sec-fetch-site": "cross-site" }), "ok"],
  ["CSP report POST with a foreign Host -> 421", req("POST", "/api/csp-report", { host: "rebind.example.invalid:3777", origin: "null" }), "421/host"],
  ["GET /api/csp-report cross-site is not exempt -> 403", req("GET", "/api/csp-report", { "sec-fetch-site": "cross-site" }), "403/fetch-site"],
];
for (const [name, input, want] of httpCases) {
  const got = verdict(wall.checkHttp(input));
  check(`checkHttp: ${name}`, got === want, `got ${got}, want ${want}`);
}
const devbox = createTrustWall({ port: PORT, env: { REPORT_VIEWER_ALLOWED_HOSTS: "devbox.invalid:3777" } });
check("checkHttp: an ALLOWED_HOSTS name is admitted, with its own origin",
  verdict(devbox.checkHttp(req("POST", "/api/x", { host: "devbox.invalid:3777", origin: "http://devbox.invalid:3777" }))) === "ok");

let threw = null;
try {
  for (const bad of [null, undefined, {}, { headers: null }, { url: 7, headers: { host: 7 } }]) wall.checkHttp(bad);
} catch (error) {
  threw = error;
}
check("checkHttp: never throws on junk input", threw === null, String(threw));

// --- checkUpgrade ---------------------------------------------------------------
const up = (headers) => ({ method: "GET", url: "/api/terminals/t1/socket", headers: { host: `localhost:${PORT}`, ...headers } });
const upgradeCases = [
  ["no Origin (the ws client, probes) -> pass", up({}), "ok"],
  ["our Origin -> pass", up({ origin: OWN, "sec-fetch-site": "same-origin" }), "ok"],
  ["our Origin under another loopback name -> pass", up({ origin: "http://127.0.0.1:3777" }), "ok"],
  ["foreign Origin -> 403", up({ origin: "https://evil.example.invalid" }), "403/origin"],
  ["Origin: null -> 403", up({ origin: "null" }), "403/origin"],
  ["Origin with a path is not exact -> 403", up({ origin: `${OWN}/` }), "403/origin"],
  ["cross-site Sec-Fetch-Site -> 403", up({ "sec-fetch-site": "cross-site" }), "403/fetch-site"],
  ["same-site Sec-Fetch-Site -> 403", up({ "sec-fetch-site": "same-site" }), "403/fetch-site"],
  ["foreign Host -> 421", up({ host: "rebind.example.invalid:3777" }), "421/host"],
  ["malformed Host [ -> 421 (validated before any parse)", up({ host: "[" }), "421/host"],
  ["missing Host -> 421", { url: "/x", headers: {} }, "421/host"],
];
for (const [name, input, want] of upgradeCases) {
  const got = verdict(wall.checkUpgrade(input));
  check(`checkUpgrade: ${name}`, got === want, `got ${got}, want ${want}`);
}

// --- isOwnUrl -------------------------------------------------------------------
const urlCases = [
  [`${OWN}/#ws=abc`, true],
  [`http://127.0.0.1:${PORT}/`, true],
  [`http://[::1]:${PORT}/x`, true],
  [`http://localhost:${PORT}@evil.invalid/`, false],
  [`http://localhost:${PORT}0/`, false],
  [`https://localhost:${PORT}/`, false],
  ["javascript:alert(1)", false],
  ["", false],
  [null, false],
  ["not a url", false],
];
for (const [url, want] of urlCases) {
  check(`isOwnUrl(${JSON.stringify(url)}) === ${want}`, wall.isOwnUrl(url) === want);
}
check("weakHosts: none for the loopback defaults", wall.weakHosts.length === 0);
const mixed = createTrustWall({
  port: PORT,
  env: { REPORT_VIEWER_ALLOWED_HOSTS: "devbox.invalid:3777,dev.localhost:3777,127.0.0.2:3777", REPORT_VIEWER_BASE_URL: "https://dash.example.invalid/" },
});
check("weakHosts: only a plain-http name that is neither loopback nor *.localhost (an https BASE_URL host is fine)",
  JSON.stringify(mixed.weakHosts) === JSON.stringify(["devbox.invalid:3777"]), JSON.stringify(mixed.weakHosts));
const based = createTrustWall({ port: PORT, env: { REPORT_VIEWER_BASE_URL: "https://dash.example.invalid/" } });
check("isOwnUrl: REPORT_VIEWER_BASE_URL's origin counts", based.isOwnUrl("https://dash.example.invalid/#x") && !based.isOwnUrl("https://dash.example.invalid.evil/"));

// --- the app shell's CSP ---------------------------------------------------------
const html = `<head><script src="/a.js"></script><script>
  var x = 1;
</script><SCRIPT type="module">import "/m.js";</SCRIPT></head>`;
check("inlineScriptBodies: inline bodies only, byte-exact, any case",
  JSON.stringify(inlineScriptBodies(html)) === JSON.stringify(["\n  var x = 1;\n", 'import "/m.js";']), JSON.stringify(inlineScriptBodies(html)));
check("inlineScriptBodies: junk is []", inlineScriptBodies(null).length === 0 && inlineScriptBodies("<script>unterminated").length === 0);
const policy = appShellCsp({ host: "LocalHost:3777", scriptHashes: ["'sha256-AAA='"] });
check("appShellCsp: hashes in script-src, ws:// of the Host, report-uri, no unsafe-eval",
  policy.includes("script-src 'self' 'sha256-AAA=';") && policy.includes("connect-src 'self' ws://localhost:3777;")
    && policy.endsWith("report-uri /api/csp-report") && !policy.includes("unsafe-eval"), policy);
check("appShellCsp: a Host that could break the header adds no ws source",
  appShellCsp({ host: "a.invalid; script-src *" }).includes("connect-src 'self';") && appShellCsp({}).includes("connect-src 'self';"));
const reportCases = [
  ["report-uri inline script", { "csp-report": { "effective-directive": "script-src-elem", "blocked-uri": "inline" } }, [["script-src-elem", "inline"]]],
  ["violated-directive fallback, path and query dropped", { "csp-report": { "violated-directive": "img-src 'self'", "blocked-uri": "https://cdn.example.invalid/p/q.png?t=1" } }, [["img-src", "https://cdn.example.invalid"]]],
  ["Reporting API batch: blob/data become their scheme", [
    { type: "csp-violation", body: { effectiveDirective: "worker-src", blockedURL: "blob:http://127.0.0.1:3777/0b1c" } },
    { type: "csp-violation", body: { effectiveDirective: "img-src", blockedURL: "data:image/png;base64,AAA" } },
    { type: "deprecation", body: {} },
  ], [["worker-src", "blob:"], ["img-src", "data:"]]],
  ["a ws origin", { "csp-report": { "effective-directive": "connect-src", "blocked-uri": "ws://other.invalid:9/x" } }, [["connect-src", "ws://other.invalid:9"]]],
  ["a newline in the directive never reaches the log line", { "csp-report": { "effective-directive": "img-src\n[trust] forged", "blocked-uri": "inline" } }, [["img-src", "inline"]]],
  ["a directive that is not a directive word is dropped", { "csp-report": { "effective-directive": "<img src=x>", "blocked-uri": "inline" } }, []],
  ["junk", "nope", []],
];
for (const [name, body, want] of reportCases) {
  const got = cspViolations(body).map((v) => [v.directive, v.blocked]);
  check(`cspViolations: ${name}`, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
}
check("cspViolations: a batch is capped at 20 entries",
  cspViolations(Array.from({ length: 50 }, () => ({ "csp-report": { "effective-directive": "img-src", "blocked-uri": "data:x" } }))).length === 20);

finish("probe-http-trust");
