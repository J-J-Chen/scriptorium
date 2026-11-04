// http-trust.js — the loopback trust wall (pure: no imports, no state; server.js
// mounts it). Binding 127.0.0.1 keeps other machines out, but not other web
// pages in the user's own browser:
//  - browsers apply no same-origin rule to WebSocket handshakes, so any page
//    could open /api/terminals/<id>/socket and type into a shell;
//  - DNS rebinding (attacker.example resolving to 127.0.0.1) reaches every
//    route with the attacker's Host;
//  - a `text/plain` cross-site POST needs no preflight, and a cross-site GET
//    (<img>, <script>) still runs a read route's side effects.
// The wall, with no client change:
//  1. Host on EVERY request and upgrade: missing, malformed or not one of ours
//     -> 421 (rebinding).
//  2. Under /api/, every method: Sec-Fetch-Site cross-site or same-site -> 403
//     (except Google's OAuth redirect, a top-level navigation). Non-GET/HEAD/
//     OPTIONS: an Origin that is present and not ours (`null` included) -> 403.
//  3. Upgrades: an Origin present and not exactly ours -> 403; Sec-Fetch-Site
//     cross-site or same-site -> 403.
//  4. POST /api/csp-report (the browser's own CSP reports, log-only) skips the
//     Origin and Sec-Fetch-Site rules; Host still applies.
// No Origin and no Sec-Fetch-* (curl hooks, Node's fetch, the `ws` client,
// probes, terminal-notifier's curl) passes: browsers send Sec-Fetch-Site to
// every potentially trustworthy URL (loopback, *.localhost, https), and a typed
// URL or bookmark sends `none`. A plain-http extra host under any other name
// gets no Sec-Fetch-* from a browser, so only Host and Origin protect it:
// `weakHosts` lists those so the server can warn. The checks return verdicts
// and never throw on any header value; callers answer them without reflecting
// Host or Origin.

const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"];
// Cross-site navigations allowed under /api/: method + lowercased path.
const NAVIGATE_ALLOWLIST = new Set(["GET /api/gmail/oauth/callback"]);
// Routes the browser itself posts to, log-only: Host is their only check.
const BROWSER_REPORT_ROUTES = new Set(["POST /api/csp-report"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FOREIGN_FETCH_SITES = new Set(["cross-site", "same-site"]);

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

// `host:port` entries, lowercased; a bare host only when the port is 80 (a
// browser omits the default port).
function hostEntries(hostname, port) {
  const host = String(hostname).toLowerCase();
  return port === 80 ? [`${host}:80`, host] : [`${host}:${port}`];
}

function baseUrlParts(baseUrl) {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { host: url.host.toLowerCase(), origin: url.origin.toLowerCase() };
  } catch {
    return null;
  }
}

// The Host values this server answers: the three loopback names on its port,
// REPORT_VIEWER_ALLOWED_HOSTS (a comma list of host:port) and the host of
// REPORT_VIEWER_BASE_URL.
export function allowedHosts({ port, env = {} }) {
  const hosts = new Set(LOOPBACK_HOSTNAMES.flatMap((name) => hostEntries(name, Number(port))));
  for (const entry of String(env.REPORT_VIEWER_ALLOWED_HOSTS || "").split(",")) {
    const host = entry.trim().toLowerCase();
    if (host) hosts.add(host);
  }
  const base = baseUrlParts(env.REPORT_VIEWER_BASE_URL);
  if (base) hosts.add(base.host);
  return hosts;
}

// `http://` + each allowed host, plus REPORT_VIEWER_BASE_URL's own origin (it
// may be https).
export function allowedOrigins({ port, env = {} }) {
  const origins = new Set([...allowedHosts({ port, env })].map((host) => `http://${host}`));
  const base = baseUrlParts(env.REPORT_VIEWER_BASE_URL);
  if (base) origins.add(base.origin);
  return origins;
}

function apiPathOf(url) {
  const raw = String(url || "");
  const pathname = raw.split(/[?#]/, 1)[0].toLowerCase();
  // Express routes match case-insensitively, so /API/config is /api/config.
  return pathname === "/api" || pathname.startsWith("/api/") ? pathname : null;
}

// A host name browsers treat as potentially trustworthy over plain http.
function trustworthyHttpHost(host) {
  const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return LOOPBACK_HOSTNAMES.includes(hostname) || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    || hostname.endsWith(".localhost");
}

export function createTrustWall({ port, env = {} }) {
  const hosts = allowedHosts({ port, env });
  const origins = allowedOrigins({ port, env });
  const base = baseUrlParts(env.REPORT_VIEWER_BASE_URL);
  // Extra http hosts a browser sends no Sec-Fetch-* to (an https BASE_URL host is fine).
  const weakHosts = [...hosts].filter((host) =>
    !trustworthyHttpHost(host) && !(base && base.host === host && base.origin.startsWith("https:")));

  const hostOk = (headers) => {
    const host = headerValue(headers, "host");
    return typeof host === "string" && hosts.has(host.toLowerCase());
  };
  const originOk = (origin) => typeof origin === "string" && origins.has(origin.toLowerCase());
  const foreignFetchSite = (headers) =>
    FOREIGN_FETCH_SITES.has(String(headerValue(headers, "sec-fetch-site") || "").toLowerCase());

  // req: { method, url, headers } (an IncomingMessage works as is).
  function checkHttp(req) {
    const headers = req?.headers || {};
    if (!hostOk(headers)) return { ok: false, status: 421, kind: "host" };
    const apiPath = apiPathOf(req?.url);
    if (apiPath === null) return { ok: true };
    const method = String(req?.method || "GET").toUpperCase();
    if (BROWSER_REPORT_ROUTES.has(`${method} ${apiPath}`)) return { ok: true };
    if (foreignFetchSite(headers)) {
      const navigate = String(headerValue(headers, "sec-fetch-mode") || "").toLowerCase() === "navigate";
      if (!(navigate && NAVIGATE_ALLOWLIST.has(`${method} ${apiPath}`))) {
        return { ok: false, status: 403, kind: "fetch-site" };
      }
    }
    if (!SAFE_METHODS.has(method)) {
      const origin = headerValue(headers, "origin");
      if (origin !== undefined && !originOk(origin)) return { ok: false, status: 403, kind: "origin" };
    }
    return { ok: true };
  }

  function checkUpgrade(req) {
    const headers = req?.headers || {};
    if (!hostOk(headers)) return { ok: false, status: 421, kind: "host" };
    const origin = headerValue(headers, "origin");
    if (origin !== undefined && !originOk(origin)) return { ok: false, status: 403, kind: "origin" };
    if (foreignFetchSite(headers)) return { ok: false, status: 403, kind: "fetch-site" };
    return { ok: true };
  }

  // A URL on this dashboard: its origin is one of ours (never a prefix match,
  // so http://localhost:<port>@evil and http://localhost:<port>0 are refused).
  function isOwnUrl(target) {
    if (typeof target !== "string" || !target) return false;
    try {
      return origins.has(new URL(target).origin.toLowerCase());
    } catch {
      return false;
    }
  }

  return { hosts, origins, weakHosts, checkHttp, checkUpgrade, isOwnUrl };
}

// --- The app shell's CSP (enforced since phase 0 increment 0.15) -----------------
// The bodies of `html`'s inline scripts (a <script> without src), exactly as the
// browser hashes them for a 'sha256-…' source.
export function inlineScriptBodies(html) {
  const bodies = [];
  for (const match of String(html ?? "").matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\bsrc\s*=/i.test(match[1])) bodies.push(match[2]);
  }
  return bodies;
}

// The policy for an app-shell HTML response. `host` is the request's Host, which
// the wall has already matched against the allowed set (re-checked here, since it
// lands in a header); `scriptHashes` are `'sha256-…'` sources.
export function appShellCsp({ host, scriptHashes = [] } = {}) {
  const wsSelf = typeof host === "string" && /^[a-z0-9.:[\]-]+$/i.test(host) ? ` ws://${host.toLowerCase()}` : "";
  return [
    "default-src 'self'",
    ["script-src 'self'", ...scriptHashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${wsSelf}`,
    "frame-src 'self' http: https: data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "report-uri /api/csp-report",
  ].join("; ");
}

// What a CSP violation report names, never a path or query: the report-uri body
// ({"csp-report": {...}}) or a Reporting API batch ([{type: "csp-violation",
// body}]) -> [{ directive, blocked }], where `blocked` is an http(s)/ws(s)
// origin, another URL's scheme ("data:", "blob:") or a keyword ("inline",
// "eval"). Junk yields [], and nothing here throws.
const REPORT_BATCH_MAX = 20;
function blockedSource(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "none";
  if (/^[a-z][a-z-]{0,30}$/i.test(value)) return value.toLowerCase();
  try {
    const url = new URL(value);
    return /^(?:https?|wss?):$/.test(url.protocol) ? url.origin.toLowerCase() : url.protocol;
  } catch {
    return "invalid";
  }
}
export function cspViolations(body) {
  const entries = Array.isArray(body) ? body.slice(0, REPORT_BATCH_MAX) : [body];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const report = entry["csp-report"] ?? (entry.type === "csp-violation" ? entry.body : null);
    if (!report || typeof report !== "object") continue;
    const directive = String(report["effective-directive"] ?? report.effectiveDirective
      ?? report["violated-directive"] ?? "").trim().split(/\s/, 1)[0].toLowerCase();
    if (!/^[a-z-]{1,40}$/.test(directive)) continue;
    out.push({ directive, blocked: blockedSource(report["blocked-uri"] ?? report.blockedURL) });
  }
  return out;
}
