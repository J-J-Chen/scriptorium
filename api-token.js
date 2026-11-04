// api-token.js — the API token behind the trust wall (phase 2 increments 2.13,
// report mode, and 2.14, enforce). The wall (http-trust.js) keeps other web
// pages out; it cannot tell this user's browser and shims from another local
// process connecting to 127.0.0.1:PORT. The token can: each boot mints one, and
// every legitimate caller carries it, the browser as a cookie and the shims,
// notification clicks and helpers as a header read from a 0600 file. Report
// mode only classifies and logs who lacks it. Enforce (the default in primary
// and dev mode) refuses it: 401 on /api and upgrades, and the locked page for
// the app shell until `npm run open` (scripts/open.mjs) trades a launch nonce
// for the cookie.
//
// Files (STATE_DIR, 0600, written at config.commitBoot after the instance lock):
//   api-token.json    {version: 1, mode, enforceSince, tokens: [{value, issuedAt,
//                     supersededAt}]}: the ring, loaded through state-files.js
//                     (STATE_FILES row "api-token", newer mode writeThrough: a
//                     boot must always write its new token). Tokens current in
//                     the last 30 days (aged from supersededAt, the boot that
//                     replaced them, so a long uptime's token outlives it by 30
//                     days), the current one always kept, at most 4096. The
//                     first enforce boot after a file that records another mode
//                     (the flip) keeps only its own token and sets enforceSince:
//                     tokens handed out while report mode set cookies for any
//                     browser stop working.
//   api-token.header  `x-scriptorium-token: <current>`, for `curl -H @<file>`
//                     (so the token never enters argv) and readTokenHeaderFile.
//   api-launch.json   {version: 1, nonces: [{hash, expiresAt}]}: `npm run open`'s
//                     launch nonces as sha256 hex (never the nonce), 60 s each,
//                     single use, under an O_EXCL lock (config/file-lock.js)
//                     for open.mjs's append and the server's take.
// The cookie: scriptorium_token_<PORT> (cookies are not port-scoped), HttpOnly,
// SameSite=Strict, Path=/, Max-Age 400 days (the browser cap). In report mode it
// is set on the app shell (index.html) and on any /api response whose request
// carried no token cookie or a ring token that is not the current one. In
// enforce mode only a request that already authenticated gets it (a page load's
// refresh, the ring upgrade across restarts), plus the launch exchange's
// redirect; a 401 and the locked page never carry it.
//
// Classes (classifyApiRequest, every /api request and upgrade the wall passed):
//   ok             the current token (cookie or header)
//   ring-old       an older ring token (the cookie is upgraded)
//   first-contact  a browser request (Sec-Fetch-Site or Origin) with no token
//   misses:
//     browser      a browser request with a token cookie or header not in the ring
//     shim         a signal or account-broker path without a ring token
//     cli          no browser headers, no token
//     unknown      no browser headers, a token not in the ring
// Exempt (never checked): GET /api/gmail/oauth/callback (state + PKCE; Google's
// cross-site redirect carries no Strict cookie) and POST /api/csp-report (the
// browser posts it without credentials). Non-/api paths (static assets) are not
// classified; in enforce mode the app shell (a path ending in `/` or `.html`)
// is gated by shellGate.
//
// Enforce refuses every class but ok and ring-old, with one exception, the
// old-peer grace: a `shim` request for a live terminal whose shell predates
// the header env (no tokenEnv) passes until enforceSince + 14 days, when the
// caller's oldPeer check agrees (server.js: the entry, and a signal's
// `invocation=` against its agentInvocationToken). It still logs as a miss.
//
// Logs, aggregated per kind, class and path prefix, flushed every minute (the
// every() timer api-auth.log-flush) and at exit (stdout, so launchd.out.log):
// `[api-auth] miss|refused|first-contact class=<c> path=<prefix> n=<count>
// wall=<epoch ms of the first one>`. The prefix keeps three segments after
// /api, each id-like one as `*`. No token, nonce, cookie or query is ever
// logged. scripts/api-auth-report.mjs sums them.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { parse as legacyUrlParse } from "node:url";
import { writeAtomicJson, writeAtomicText } from "./atomic-json.js";
import { createFileLock } from "./config/file-lock.js";
import { isPlainObject, loadStateFile, stateFileRow } from "./state-files.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

export const API_AUTH_MODES = Object.freeze(["off", "report", "enforce"]);
export const API_TOKEN_FILE = "api-token.json";
export const API_TOKEN_HEADER_FILE = "api-token.header";
// npm run open's launch nonces (hashed); the file sandbox refuses it.
export const API_LAUNCH_FILE = "api-launch.json";
export const API_TOKEN_HEADER = "x-scriptorium-token";
// The wire name terminalHostEnv exports (one spelling, never folded in a shell).
export const API_TOKEN_HEADER_ENV = "SCRIPTORIUM_API_TOKEN_HEADER";
export const TOKEN_RING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const TOKEN_RING_CAP = 4096;
// How long after the flip a shell from before the header env may still signal.
export const OLD_PEER_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const LAUNCH_NONCE_TTL_MS = 60_000;
// Enforce's 401 body, on /api and on an upgrade alike: the object error the
// shims and old tabs read (error.code), plus the envelope's top-level code and
// message, the same values (4.5b), so the FE's ApiError reads one message
// whichever it looks at first.
const AUTH_REQUIRED_MESSAGE = "This request needs the API token: run `npm run open` to authorize a browser.";
export const AUTH_REQUIRED_BODY = Object.freeze({
  ok: false,
  error: Object.freeze({ code: "auth-required", message: AUTH_REQUIRED_MESSAGE }),
  code: "auth-required",
  message: AUTH_REQUIRED_MESSAGE,
});
const LAUNCH_NONCES_MAX = 64;
const LAUNCH_LOCK_WAIT_MS = 2000;
const COOKIE_MAX_AGE_S = 34_560_000;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const LOG_FLUSH_MS = 60_000;
const LOG_KEYS_MAX = 200;
const EXEMPT = new Set(["GET /api/gmail/oauth/callback", "POST /api/csp-report"]);
const SHIM_PATH = /^\/api\/terminals\/([^/]+)\/(signal|claude-accounts)$/i;
// The /api path of a target no reading parses: checked like any /api request.
const UNREAD_API_PATH = "/api/*";
// The characters that send parseurl past its fast path.
const LEGACY_PARSE_CHARS = /[\t\n\f\r #\u00a0\ufeff]/;
const SILENT = { log() {}, info() {}, warn() {}, error() {} };

const ROW = stateFileRow("api-token");
const LAUNCH_ROW = stateFileRow("api-launch");
const launchLock = createFileLock({
  busyError: (message) => Object.assign(new Error(message), { code: "api-launch-locked" }),
  tag: "[api-auth]",
});

// The page an unauthorized app-shell load gets (401): no app code, no data.
export const LOCKED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scriptorium: not authorized</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1rem;color:#222}
code{background:#eee;padding:.1em .35em;border-radius:3px}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}code{background:#333}}</style>
</head><body><h1>This tab is not authorized</h1>
<p>Run <code>npm run open</code> in the checkout to open an authorized tab.</p></body></html>
`;
const LOCKED_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// The mode this boot runs: the row's value, else enforce (off in probe mode).
// Anything but off, report or enforce runs the instance mode's default.
export function resolveApiAuthMode(value, instanceMode) {
  const fallback = instanceMode === "probe" ? "off" : "enforce";
  if (value === undefined || value === null || value === "") return { mode: fallback, requested: null, warning: null };
  return { mode: API_AUTH_MODES.includes(value) ? value : fallback, requested: value, warning: null };
}

export function tokenCookieName(port) {
  return `scriptorium_token_${port}`;
}

export function tokenCookie(port, value) {
  return `${tokenCookieName(port)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}`;
}

// The `Name: value` header of a header file as fetch() headers: {} when the file
// is missing, unreadable or not one `x-scriptorium-token: <hex>` line. Never throws.
export function readTokenHeaderFile(file) {
  let text = "";
  try {
    text = fsSync.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const match = /^x-scriptorium-token:[ \t]*([0-9a-f]{64})[ \t]*\r?\n?$/i.exec(text);
  return match ? { [API_TOKEN_HEADER]: match[1] } : {};
}

// A launch nonce's stored form: its sha256 as hex (the nonce is never written).
export function launchNonceHash(nonce) {
  return createHash("sha256").update(String(nonce), "utf8").digest("hex");
}

function validateLaunchFile(json) {
  if (!isPlainObject(json)) return "is not an object";
  if (json.nonces !== undefined && !Array.isArray(json.nonces)) return "nonces is not a list";
  return true;
}

// Under the launch lock: load api-launch.json (STATE_FILES row "api-launch"),
// hand its well-formed entries to change(), and write what it returns (null:
// leave the file as it is).
function withLaunchFile(stateDir, change, { log = SILENT, onProblem } = {}) {
  const file = path.join(stateDir, API_LAUNCH_FILE);
  const lockPath = `${file}.lock`;
  const held = launchLock.acquireLock(lockPath, LAUNCH_LOCK_WAIT_MS, log);
  try {
    const loaded = loadStateFile(file, {
      name: LAUNCH_ROW.name,
      version: LAUNCH_ROW.version,
      newerMode: LAUNCH_ROW.newer,
      validate: validateLaunchFile,
      defaults: () => null,
      onProblem,
      log,
    });
    const top = isPlainObject(loaded.data) ? loaded.data : {};
    const nonces = (Array.isArray(top.nonces) ? top.nonces : []).filter((entry) =>
      isPlainObject(entry) && typeof entry.hash === "string" && TOKEN_RE.test(entry.hash) && Number.isFinite(entry.expiresAt));
    const next = change(nonces);
    if (!next) return;
    const version = loaded.status === "newer" && Number.isInteger(top.version) ? top.version : LAUNCH_ROW.version;
    writeAtomicJson(file, { ...top, version, nonces: next });
  } finally {
    launchLock.releaseLock(lockPath, held, log);
  }
}

// open.mjs: mint a nonce and append its hash with a 60 s expiry (expired
// entries pruned, at most 64 kept). The nonce itself goes only into the URL.
export function mintLaunchNonce(stateDir, { now = Date.now, randomNonce = () => randomBytes(32).toString("hex"), log } = {}) {
  const nonce = randomNonce();
  const at = now();
  withLaunchFile(stateDir, (nonces) => [
    ...nonces.filter((entry) => entry.expiresAt > at).slice(-(LAUNCH_NONCES_MAX - 1)),
    { hash: launchNonceHash(nonce), expiresAt: at + LAUNCH_NONCE_TTL_MS },
  ], { log });
  return nonce;
}

// The server: true when `nonce` matches an unexpired entry, which is deleted
// (single use; expired entries go too). Never throws: an unreadable file or a
// held lock is false.
export function takeLaunchNonce(stateDir, nonce, { now = Date.now, log = SILENT, onProblem } = {}) {
  if (typeof nonce !== "string" || !TOKEN_RE.test(nonce)) return false;
  const hash = Buffer.from(launchNonceHash(nonce), "utf8");
  const at = now();
  let found = false;
  try {
    withLaunchFile(stateDir, (nonces) => {
      const kept = [];
      for (const entry of nonces) {
        const same = timingSafeEqual(hash, Buffer.from(entry.hash, "utf8"));
        if (entry.expiresAt <= at) continue;
        if (same) found = true;
        else kept.push(entry);
      }
      return kept.length === nonces.length ? null : kept;
    }, { log, onProblem });
  } catch (error) {
    log.warn?.(`[api-auth] could not read ${API_LAUNCH_FILE} (${error?.code || "error"})`);
    return false;
  }
  return found;
}

// The ring kept: well-formed entries (first of each value), current within
// maxAgeMs of now (aged from supersededAt, else issuedAt) or the current one,
// oldest first, at most `cap` with the current one always among them. Entries
// keep any field this version does not know.
export function pruneTokenRing(tokens, { now, current, maxAgeMs = TOKEN_RING_MAX_AGE_MS, cap = TOKEN_RING_CAP } = {}) {
  const seen = new Set();
  const kept = [];
  for (const entry of Array.isArray(tokens) ? tokens : []) {
    if (!isPlainObject(entry) || typeof entry.value !== "string" || !TOKEN_RE.test(entry.value)) continue;
    if (typeof entry.issuedAt !== "number" || !Number.isFinite(entry.issuedAt) || seen.has(entry.value)) continue;
    seen.add(entry.value);
    const since = Number.isFinite(entry.supersededAt) ? entry.supersededAt : entry.issuedAt;
    if (entry.value === current || now - since <= maxAgeMs) kept.push(entry);
  }
  kept.sort((a, b) => a.issuedAt - b.issuedAt);
  if (kept.length <= cap) return kept;
  const currentEntry = kept.find((entry) => entry.value === current);
  const newest = kept.slice(-cap);
  if (!currentEntry || newest.includes(currentEntry)) return newest;
  return [...newest.slice(1), currentEntry].sort((a, b) => a.issuedAt - b.issuedAt);
}

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

// Every value of cookie `name` in a Cookie header (quotes stripped).
function cookieValues(header, name) {
  const raw = Array.isArray(header) ? header.join("; ") : typeof header === "string" ? header : "";
  const out = [];
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    out.push(part.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1"));
  }
  return out;
}

// The target's paths as routing reads them, the routed one first. Express and
// its router route parseurl's pathname: kept as sent (`/x/../api` is not /api
// to them) and read from an absolute-form target whose authority WHATWG URL
// rejects (`GET http://1.2.3.4.5/api/x` routes /api/x). The upgrade handler
// routes `new URL(url, base).pathname`, which resolves dot segments and
// `%2e%2e`. Classifying by one reading alone would let a target the other
// routes to /api through unchecked, so a target is /api when either reads it
// so (apiPathsOf), and one neither parses is checked as /api.
// parseurl 1.3.3's reading, which Express 5 and router 2 route by: a target
// that starts with `/` and holds none of LEGACY_PARSE_CHARS is its own path up
// to the first `?`; any other goes through node:url's legacy parse. Copied,
// not imported: the service scripts load this module from a checkout with no
// node_modules (probe-api-token checks it against Express's own copy).
export function routedTarget(raw) {
  if (raw.startsWith("/") && !LEGACY_PARSE_CHARS.test(raw)) {
    const query = raw.indexOf("?");
    return query === -1 ? { pathname: raw, query: null } : { pathname: raw.slice(0, query), query: raw.slice(query + 1) };
  }
  const parsed = legacyUrlParse(raw);
  return { pathname: parsed.pathname, query: parsed.query };
}

function targetOf(url) {
  const raw = String(url || "");
  const paths = [];
  let params = null;
  try {
    const routed = routedTarget(raw);
    if (typeof routed?.pathname === "string") {
      paths.push(routed.pathname);
      params = new URLSearchParams(typeof routed.query === "string" ? routed.query : "");
    }
  } catch {
    /* the WHATWG reading alone */
  }
  try {
    const parsed = new URL(raw, "http://localhost");
    if (!paths.includes(parsed.pathname)) paths.push(parsed.pathname);
    params = parsed.searchParams;
  } catch {
    /* the routed reading alone */
  }
  return { paths, params: params || new URLSearchParams() };
}

function isApiPath(pathname) {
  const lower = pathname.toLowerCase();
  return lower === "/api" || lower.startsWith("/api/");
}

// The readings that are /api (as sent: Express routes match case-insensitively,
// as http-trust.js reads them, so the test lowercases), or UNREAD_API_PATH
// when nothing parses the target.
function apiPathsOf(paths) {
  return paths.length ? paths.filter(isApiPath) : [UNREAD_API_PATH];
}

// The app shell as the static mount serves it: a reading percent-decoded once
// and normalized (`/x/..`, `/index.html/.`, `/index.html%2f.`), lowercased
// after decoding (`/index.htm%4C`; macOS's file system matches names
// case-insensitively) ends in `/` (a directory) or `.html`. Never an /api
// target; one nothing parses gets the locked page.
function isShellTarget(paths) {
  if (!paths.length) return true;
  if (paths.some(isApiPath)) return false;
  return paths.some((pathname) => {
    let served;
    try {
      served = path.posix.normalize(decodeURIComponent(pathname)).toLowerCase();
    } catch {
      return false; // the static mount answers 400
    }
    return served.endsWith("/") || served.endsWith(".html");
  });
}

// A shim path's terminal id (as routed: decoded, its case kept), its kind and
// the signal's `invocation=` (null when absent), for the old-peer check.
function shimTarget(pathname, params) {
  const found = SHIM_PATH.exec(pathname);
  if (!found) return null;
  let terminalId = found[1];
  try {
    terminalId = decodeURIComponent(terminalId);
  } catch {
    /* kept as sent */
  }
  return { terminalId, kind: found[2].toLowerCase(), invocation: params.has("invocation") ? params.get("invocation") : null };
}

// /api plus up to three segments; a segment that is not a short plain word
// (an id, a name, anything encoded) logs as `*`.
export function apiPathPrefix(pathname) {
  const segments = String(pathname || "").toLowerCase().split("/").filter(Boolean).slice(1, 4);
  return ["/api", ...segments.map((s) => (/^[a-z][a-z_-]{0,31}$/.test(s) ? s : "*"))].join("/");
}

// One request or upgrade -> { class, prefix, setCookie, shim }, or null for a
// path that is not checked (not /api). `match(token)` answers "current", "old"
// or null. setCookie: the request carried no token cookie, or only older ring
// ones. shim: a `shim` request's {terminalId, kind, invocation}. Exempt and
// shim need every /api reading to agree (targetOf).
export function classifyApiRequest(req, { port, match }) {
  const { paths, params } = targetOf(req?.url);
  const api = apiPathsOf(paths);
  if (!api.length) return null;
  const pathname = api[0];
  const method = String(req?.method || "GET").toUpperCase();
  const prefix = apiPathPrefix(pathname);
  if (api.every((p) => EXEMPT.has(`${method} ${p.toLowerCase()}`))) return { class: "exempt", prefix, setCookie: false };
  const headers = req?.headers || {};
  const cookies = cookieValues(headers.cookie, tokenCookieName(port)).map(match);
  const header = headerValue(headers, API_TOKEN_HEADER);
  const presented = header === undefined ? cookies : [...cookies, match(String(header).trim())];
  const browser = headerValue(headers, "sec-fetch-site") !== undefined || headerValue(headers, "origin") !== undefined;
  let cls;
  if (presented.includes("current")) cls = "ok";
  else if (presented.includes("old")) cls = "ring-old";
  else if (browser) cls = presented.length ? "browser" : "first-contact";
  else if (api.every((p) => SHIM_PATH.test(p))) cls = "shim";
  else cls = presented.length ? "unknown" : "cli";
  const setCookie = cookies.length === 0 || (cookies.includes("old") && !cookies.includes("current"));
  return cls === "shim" ? { class: cls, prefix, setCookie, shim: shimTarget(pathname, params) } : { class: cls, prefix, setCookie };
}

const MISS_CLASSES = new Set(["browser", "shim", "cli", "unknown"]);
const AUTHENTICATED = new Set(["ok", "ring-old"]);

// The per-minute log: count(kind, class, prefix) aggregates; flush(write)
// writes one line per key and starts a new window.
export function createAuthLog({ now = Date.now, maxKeys = LOG_KEYS_MAX } = {}) {
  let window = new Map();
  return {
    count(kind, cls, prefix) {
      let key = `${kind} ${cls} ${prefix}`;
      if (!window.has(key) && window.size >= maxKeys) key = `${kind} ${cls} (other)`;
      const entry = window.get(key);
      if (entry) entry.n += 1;
      else window.set(key, { kind, cls, prefix: key.endsWith(" (other)") ? "(other)" : prefix, n: 1, wall: now() });
    },
    flush(write) {
      const entries = [...window.values()];
      window = new Map();
      for (const { kind, cls, prefix, n, wall } of entries) {
        write(`[api-auth] ${kind} class=${cls} path=${prefix} n=${n} wall=${wall}`);
      }
      return entries.length;
    },
    get size() {
      return window.size;
    },
  };
}

function validateTokenFile(json) {
  if (!isPlainObject(json)) return "is not an object";
  if (json.tokens !== undefined && !Array.isArray(json.tokens)) return "tokens is not a list";
  return true;
}

// The ring a boot writes: `top` is the loaded file's object. The flip (the
// first enforce boot after a file that records another mode, or none) keeps
// only this boot's token, so the cookies report mode handed to any browser
// that asked stop working, and starts enforceSince; otherwise every loaded
// token stopped being current at this boot, so its 30 days count from now (a
// tab may have held it until the last moment of a long uptime).
export function nextTokenRing(top, { mode, current, at }) {
  const loaded = Array.isArray(top.tokens) ? top.tokens : [];
  const flip = mode === "enforce" && top.mode !== "enforce";
  const previous = flip ? [] : loaded.map((entry) =>
    (isPlainObject(entry) && !Number.isFinite(entry.supersededAt) ? { ...entry, supersededAt: at } : entry));
  const tokens = pruneTokenRing([...previous, { value: current, issuedAt: at }], { now: at, current });
  let enforceSince = top.enforceSince ?? null;
  if (mode === "enforce") enforceSince = flip || !Number.isFinite(top.enforceSince) ? at : top.enforceSince;
  return { tokens, enforceSince, voided: flip ? loaded.length : null };
}

function sendLockedPage(req, res) {
  res.removeHeader?.("Set-Cookie");
  res.statusCode = 401;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", LOCKED_PAGE_CSP);
  res.setHeader("X-Frame-Options", "DENY");
  res.end(req?.method === "HEAD" ? undefined : LOCKED_PAGE);
}

function sendLaunchRedirect(res, cookie) {
  res.statusCode = 303;
  res.setHeader("Set-Cookie", cookie);
  res.setHeader("Location", "/");
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

// Report mode's count: a first contact, or a miss.
function recordVerdict(authLog, verdict) {
  if (verdict.class === "first-contact") authLog.count("first-contact", verdict.class, verdict.prefix);
  else if (MISS_CLASSES.has(verdict.class)) authLog.count("miss", verdict.class, verdict.prefix);
}

// A throwing or non-true oldPeer answer refuses.
function oldPeerAllows(oldPeer, shim) {
  try {
    return oldPeer(shim) === true;
  } catch {
    return false;
  }
}

// The token, its files and the per-request check. commit() runs once, at
// config.commitBoot: it loads the ring, mints this boot's token and writes both
// files (a failed write is logged, never thrown: in report mode a missing
// header file only makes the shims' calls `shim` misses; in enforce mode they
// are refused and rv-signal-post spools them). oldPeer({terminalId, kind,
// invocation}) answers whether a header-less shim request comes from an old
// peer (server.js: the terminal's registry entry), which passes only in the
// grace.
export function createApiAuth({
  stateDir,
  port,
  mode = "report",
  requested = null,
  now = Date.now,
  randomToken = () => randomBytes(32).toString("hex"),
  onProblem,
  log = console,
  flushMs = LOG_FLUSH_MS,
  // The flush's every(name, ms, fn) (server.js, through config.commitBoot: the
  // lifecycle registry's, which stopAll() clears before the exit flush).
  every = intervalEvery,
  oldPeer = () => false,
  graceMs = OLD_PEER_GRACE_MS,
} = {}) {
  const file = path.join(stateDir, API_TOKEN_FILE);
  const headerFile = path.join(stateDir, API_TOKEN_HEADER_FILE);
  const authLog = createAuthLog({ now });
  let ring = []; // [{ value, buf }], oldest first; the last is current
  let current = null;
  let enforceSince = null;
  let voided = null; // the flip's count of tokens it dropped, else null
  let cancelFlush = null;
  const flushToLog = () => authLog.flush((line) => log.log?.(line));

  function commit() {
    const loaded = loadStateFile(file, {
      name: ROW.name,
      version: ROW.version,
      newerMode: ROW.newer,
      validate: validateTokenFile,
      defaults: () => null,
      onProblem,
      log,
    });
    const top = isPlainObject(loaded.data) ? loaded.data : {};
    current = randomToken();
    const next = nextTokenRing(top, { mode, current, at: now() });
    const { tokens } = next;
    ({ enforceSince, voided } = next);
    const version = loaded.status === "newer" && Number.isInteger(top.version) ? top.version : ROW.version;
    const payload = { ...top, version, mode, enforceSince, tokens };
    ring = tokens.map((entry) => ({ value: entry.value, buf: Buffer.from(entry.value, "utf8") }));
    try {
      writeAtomicJson(file, payload);
      writeAtomicText(headerFile, `${API_TOKEN_HEADER}: ${current}\n`);
    } catch (error) {
      log.warn?.(`[api-auth] could not write the token files (${error?.code || "error"}); callers that read ${API_TOKEN_HEADER_FILE} will ${
        mode === "enforce" ? "be refused" : "miss"}`);
    }
    // Once per instance: a second commit() never registers the name twice.
    if (mode !== "off" && flushMs > 0 && !cancelFlush) {
      cancelFlush = every("api-auth.log-flush", flushMs, flushToLog);
    }
    return { tokens: tokens.length, flipped: voided !== null };
  }

  // "current" | "old" | null, comparing against every ring entry in constant time.
  function match(candidate) {
    if (typeof candidate !== "string" || candidate.length !== 64) return null;
    const buf = Buffer.from(candidate, "utf8");
    if (buf.length !== 64) return null;
    let found = null;
    for (const entry of ring) {
      if (timingSafeEqual(buf, entry.buf) && found === null) found = entry.value === current ? "current" : "old";
    }
    return found;
  }

  const graceEndsAt = () => (enforceSince === null ? null : enforceSince + graceMs);

  // Enforce: true when the verdict is refused (counted `refused`). An old
  // peer's shim request passes in the grace, counted as a miss. oldPeer is
  // asked after the grace too (the server's card names the old peers it saw).
  function refuses(verdict) {
    if (AUTHENTICATED.has(verdict.class)) return false;
    if (verdict.class === "shim" && verdict.shim && oldPeerAllows(oldPeer, verdict.shim) && now() < graceEndsAt()) {
      authLog.count("miss", verdict.class, verdict.prefix);
      return false;
    }
    authLog.count("refused", verdict.class, verdict.prefix);
    return true;
  }

  // The request's token cookie is a ring token (the app shell's gate).
  function hasRingCookie(req) {
    return cookieValues(req?.headers?.cookie, tokenCookieName(port)).some((value) => match(value) !== null);
  }

  return {
    get mode() {
      return mode;
    },
    get enforceSince() {
      return enforceSince;
    },
    graceEndsAt,
    headerFile,
    match,
    commit,
    modeLine() {
      const line = `[api-auth] mode=${mode}${requested && requested !== mode ? ` requested=${requested}` : ""}`;
      if (mode !== "enforce") return line;
      return `${line} enforceSince=${new Date(enforceSince).toISOString()}${voided === null ? "" : ` ring=fresh voided=${voided}`
      }: authorize a browser with npm run open -- --state-dir ${stateDir}`;
    },
    // Each /api request: report mode classifies, counts and hands out or
    // upgrades the cookie, never refusing; enforce answers {refused: true} for
    // the caller's 401 and sets the cookie only on an authenticated request.
    checkHttp(req, res) {
      if (mode === "off" || (mode === "report" && !current)) return null;
      const verdict = classifyApiRequest(req, { port, match });
      if (!verdict || verdict.class === "exempt") return verdict;
      if (mode === "enforce") {
        if (refuses(verdict)) return { ...verdict, refused: true };
        if (verdict.setCookie && AUTHENTICATED.has(verdict.class)) res.append("Set-Cookie", tokenCookie(port, current));
        return verdict;
      }
      recordVerdict(authLog, verdict);
      if (verdict.setCookie) res.append("Set-Cookie", tokenCookie(port, current));
      return verdict;
    },
    // An upgrade (no Set-Cookie on a 101): null to admit, {status: 401} to
    // refuse (enforce). Report mode classifies and counts only.
    checkUpgrade(req) {
      if (mode === "off" || (mode === "report" && !current)) return null;
      const verdict = classifyApiRequest({ method: "GET", url: req?.url, headers: req?.headers }, { port, match });
      if (!verdict || verdict.class === "exempt") return null;
      if (mode === "enforce") return refuses(verdict) ? { status: 401 } : null;
      recordVerdict(authLog, verdict);
      return null;
    },
    // The app shell in enforce mode: a GET or HEAD whose path ends in `/` or
    // `.html`. A `?launch=` nonce that npm run open minted sets the cookie and
    // redirects to `/` (303); a ring cookie is served ("serve": pageCookie
    // refreshes it); anything else gets the locked page (401, no Set-Cookie).
    // "handled" when it answered. Other modes, methods and paths: "serve".
    shellGate(req, res) {
      if (mode !== "enforce") return "serve";
      const method = String(req?.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") return "serve";
      const { paths, params } = targetOf(req?.url);
      if (!isShellTarget(paths)) return "serve";
      if (params.has("launch")) {
        if (current && takeLaunchNonce(stateDir, params.get("launch"), { now, log, onProblem })) {
          sendLaunchRedirect(res, tokenCookie(port, current));
          return "handled";
        }
        authLog.count("refused", "launch", "/");
        sendLockedPage(req, res);
        return "handled";
      }
      if (hasRingCookie(req)) return "serve";
      sendLockedPage(req, res);
      return "handled";
    },
    // The app shell's response: report mode sets (and so refreshes) the cookie
    // on every load; enforce only for a request that carried a ring cookie.
    pageCookie(res) {
      if (mode === "off" || !current) return;
      if (mode === "enforce" && !hasRingCookie(res.req)) return;
      res.append("Set-Cookie", tokenCookie(port, current));
    },
    flush(write = (line) => log.log?.(line)) {
      return authLog.flush(write);
    },
    stop() {
      cancelFlush?.();
      cancelFlush = null;
    },
  };
}
