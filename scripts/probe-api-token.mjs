// probe-api-token.mjs — the API token in report mode (api-token.js, phase 2
// increment 2.13) and in enforce mode (2.14). Standalone: `node
// scripts/probe-api-token.mjs`. The browser half of enforce (a tab authorized
// through open.mjs --print rides two restarts) is probe-api-token-browser.
//
// Pure: the mode resolution, the cookie's attributes, ring pruning by age (an
// injected clock) with the current token always kept and the cap, every
// classification class and the three exemptions' shape, the path prefix, the
// per-minute log aggregate (no token in a line) and its every() timer
// api-auth.log-flush (a recording fake and the real registry), the
// header-file reader, a newer api-token.json written through, api-auth-report
// over a fixture log, and a notification click's command sending the header
// file to a capture server.
//
// A server (bootProbeServer, isolated; reaped on exit): a probe boot runs with
// auth off (mode line, no cookie) yet writes both files at 0600; with
// SCRIPTORIUM_API_AUTH=report the app shell sets the cookie (HttpOnly,
// SameSite=Strict, Path=/, 400 days), a browser's first contact gets it, the
// header and the cookie authenticate, nothing is refused, each miss class is
// counted on its path prefix (upgrades too), the exemptions are never counted,
// a restart upgrades an older ring cookie through Set-Cookie, the generated
// rv-signal-post sends the header (its own variable or beside its spool dir),
// so does the server's live spool redelivery, a new terminal's shell has SCRIPTORIUM_API_TOKEN_HEADER and its registry
// entry tokenEnv 1, GET /api/files/content refuses the token files, and the
// exit flush's lines carry wall= and never a token. api-auth-report reads the
// probe's own log.
//
// Enforce, pure: the ring at the flip (nextTokenRing, a store over report
// boots), launch nonces (stored hashed, 0600, single use, 60 s, malformed or
// unknown refused), every class refused or admitted, the old-peer grace (the
// oldPeer answer, a throw, the 14-day bound on an injected clock) and the
// app shell's gate (the locked page, the launch redirect, no Set-Cookie on a
// refusal). Enforce, a server: the flip voids the report ring, 401 on /api
// (no Set-Cookie, browser or not; the object error with its code and message
// top-level too, 4.5b) and on the notifications, workspaces, tasks and
// terminal sockets (the same JSON body), the header and cookie admitted, the exemptions, a
// shim POST with the header file, old peers within the grace (with and
// without a matching invocation=) and after it, their card, the locked page,
// open.mjs --print's single-use launch link, and no token or nonce in the log.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  API_TOKEN_HEADER,
  AUTH_REQUIRED_BODY,
  apiPathPrefix,
  classifyApiRequest,
  createApiAuth,
  createAuthLog,
  launchNonceHash,
  LOCKED_PAGE,
  mintLaunchNonce,
  nextTokenRing,
  OLD_PEER_GRACE_MS,
  pruneTokenRing,
  readTokenHeaderFile,
  resolveApiAuthMode,
  routedTarget,
  takeLaunchNonce,
  tokenCookie,
  tokenCookieName,
  TOKEN_RING_CAP,
  TOKEN_RING_MAX_AGE_MS,
} from "../api-token.js";
import { readRotatedLog, summarizeAuthLog } from "./api-auth-report.mjs";
import { bootProbeServer, check, connectTerminal, finish, freePort, sleep, tmpDir } from "./probe-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(tmpDir("api-token", { reap: true }));
const hex = (c) => c.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const SILENT = { log() {}, warn() {}, error() {} };

// --- pure ------------------------------------------------------------------------
{
  check("mode: unset is enforce in primary and dev, off in probe",
    resolveApiAuthMode(undefined, "primary").mode === "enforce" && resolveApiAuthMode(undefined, "dev").mode === "enforce" &&
      resolveApiAuthMode(undefined, "probe").mode === "off" && resolveApiAuthMode("", "dev").mode === "enforce");
  check("mode: off, report and enforce are taken as set, in any instance mode, with no warning",
    resolveApiAuthMode("off", "primary").mode === "off" && resolveApiAuthMode("report", "probe").mode === "report" &&
      resolveApiAuthMode("enforce", "probe").mode === "enforce" && resolveApiAuthMode("enforce", "dev").warning === null);
  check("mode: any other value runs the instance mode's default",
    resolveApiAuthMode("strict", "primary").mode === "enforce" && resolveApiAuthMode("strict", "probe").mode === "off");

  check("cookie: named per port, HttpOnly, SameSite=Strict, Path=/, Max-Age 400 days",
    tokenCookieName(4123) === "scriptorium_token_4123" &&
      tokenCookie(4123, hex("a")) === `scriptorium_token_4123=${hex("a")}; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000`);

  const now = 100 * DAY;
  const ring = [
    { value: hex("1"), issuedAt: now - 40 * DAY },
    { value: hex("2"), issuedAt: now - 29 * DAY, extra: "kept" },
    { value: hex("2"), issuedAt: now - 1 * DAY },
    { value: "not-hex", issuedAt: now },
    { value: hex("3"), issuedAt: "yesterday" },
    { value: hex("4"), issuedAt: now },
  ];
  const pruned = pruneTokenRing(ring, { now, current: hex("4") });
  check("ring: tokens past 30 days and malformed entries go, the first of a value stays, oldest first, fields kept",
    JSON.stringify(pruned.map((t) => t.value[0])) === JSON.stringify(["2", "4"]) && pruned[0].extra === "kept",
    JSON.stringify(pruned.map((t) => t.value[0])));
  check("ring: a token ages from supersededAt when it has one (a long uptime's token stays 30 days after it)",
    pruneTokenRing([{ value: hex("6"), issuedAt: now - 40 * DAY, supersededAt: now - DAY }, { value: hex("7"), issuedAt: now - 20 * DAY,
      supersededAt: now - 31 * DAY }], { now, current: hex("8") }).map((t) => t.value[0]).join() === "6");
  check("ring: the current token is kept however old",
    pruneTokenRing([{ value: hex("5"), issuedAt: 0 }], { now, current: hex("5") }).length === 1);
  const many = Array.from({ length: 10 }, (_, i) => ({ value: i.toString(16).repeat(64), issuedAt: now - (10 - i) }));
  const capped = pruneTokenRing(many, { now, current: hex("0"), cap: 4 });
  check("ring: the cap keeps the newest, and always the current one",
    capped.length === 4 && capped.some((t) => t.value === hex("0")) && capped.at(-1).value === hex("9"),
    capped.map((t) => t.value[0]).join(""));
  check("ring: the defaults are 30 days and 4096", TOKEN_RING_MAX_AGE_MS === 30 * DAY && TOKEN_RING_CAP === 4096);

  const match = (t) => (t === hex("c") ? "current" : t === hex("o") ? "old" : null);
  const port = 4123;
  const cookie = (v) => ({ cookie: `other=1; ${tokenCookieName(port)}=${v}` });
  const classify = (method, url, headers = {}) => classifyApiRequest({ method, url, headers }, { port, match });
  const table = [
    ["the current cookie", classify("GET", "/api/config", { ...cookie(hex("c")), "sec-fetch-site": "same-origin" }), "ok", false],
    ["the current header, no cookie", classify("POST", "/api/terminals/x/signal", { [API_TOKEN_HEADER]: hex("c") }), "ok", true],
    ["an older ring cookie", classify("GET", "/api/config", { ...cookie(hex("o")), "sec-fetch-site": "same-origin" }), "ring-old", true],
    ["a browser with no token", classify("GET", "/api/config", { "sec-fetch-site": "same-origin" }), "first-contact", true],
    ["a browser (Origin only) with no token", classify("POST", "/api/x", { origin: "http://127.0.0.1:4123" }), "first-contact", true],
    ["a browser with a foreign cookie", classify("GET", "/api/config", { ...cookie(hex("f")), origin: "http://127.0.0.1:4123" }), "browser", false],
    ["a browser with a foreign header", classify("GET", "/api/config", { [API_TOKEN_HEADER]: "short", "sec-fetch-site": "none" }), "browser", true],
    ["a signal POST without the header", classify("POST", "/api/terminals/abc/signal?type=done"), "shim", true],
    ["an account-broker POST with a foreign header", classify("POST", "/api/terminals/abc/claude-accounts", { [API_TOKEN_HEADER]: hex("f") }), "shim", true],
    ["no browser headers, no token", classify("GET", "/api/config"), "cli", true],
    ["no browser headers, a foreign header", classify("GET", "/api/config", { [API_TOKEN_HEADER]: hex("f") }), "unknown", true],
    ["Google's OAuth redirect", classify("GET", "/api/gmail/oauth/callback?code=1&state=2", { "sec-fetch-site": "cross-site" }), "exempt", false],
    ["a CSP report", classify("POST", "/api/csp-report", { origin: "null" }), "exempt", false],
    ["an upper-case /API path", classify("GET", "/API/Config", { "sec-fetch-site": "same-origin" }), "first-contact", true],
    // Routed as /api (the upgrade handler's URL parse, Express's absolute-form), so classified as /api.
    ["a dot-segment socket path", classify("GET", "/x/../api/terminals/abc/socket"), "cli", true],
    ["an encoded dot-segment path", classify("GET", "/x/%2e%2e/api/terminals/abc/socket"), "cli", true],
    ["an absolute-form target", classify("POST", "http://127.0.0.1:4123/api/terminals/abc/signal"), "shim", true],
    // Express routes parseurl's reading, which keeps what WHATWG URL rejects or resolves away.
    ["an absolute-form target whose authority WHATWG URL rejects", classify("POST", "http://1.2.3.4.5/api/terminals"), "cli", true],
    ["an absolute-form target with an out-of-range port", classify("GET", "http://x:99999/api/config"), "cli", true],
    ["an upper-case absolute-form target with an empty authority", classify("GET", "HTTP://@/API/CONFIG"), "cli", true],
    ["a dot segment out of an /api mount", classify("GET", "/api/slack/../../app.js"), "cli", true],
    ["an exemption stepped out of by a dot segment", classify("POST", "/api/csp-report/../terminals"), "cli", true],
  ];
  for (const [label, verdict, cls, setCookie] of table) {
    check(`classify: ${label} -> ${cls}${setCookie ? " (+cookie)" : ""}`, verdict?.class === cls && verdict?.setCookie === setCookie,
      JSON.stringify(verdict));
  }
  check("classify: a static path is not checked", classify("GET", "/app.js") === null && classify("GET", "/") === null);
  // api-token.js copies parseurl's reading (the service scripts load it with no
  // node_modules): it must match the copy Express itself resolves.
  const expressParseurl = createRequire(createRequire(import.meta.url).resolve("express"))("parseurl");
  const readings = ["/api/x", "/api/x?a=1&b", "/x/../api/config", "/api/slack/../../app.js", "/a b/api", "/api#frag", "/api/\tx",
    "/api/x?q=a b", "/api/x\u00a0", "/api/x\ufeff", "//evil/api/config", "\\api\\config", "*", "", "http://1.2.3.4.5/api/terminals",
    "HTTP://@/API/CONFIG", "http://x:99999/api/config", "http://[::1]:3777/api/x?y=1", "/index.htm%4C", "/api;x=1/config"];
  const drift = readings.filter((raw) => {
    const ours = routedTarget(raw);
    const theirs = expressParseurl({ url: raw });
    return ours.pathname !== theirs.pathname || (ours.query ?? null) !== (theirs.query ?? null);
  });
  check(`classify: routedTarget reads ${readings.length} targets exactly as Express's parseurl does`, drift.length === 0, drift.map((r) => JSON.stringify(r)).join(" "));
  check("prefix: ids, encoded and long segments are *, three segments kept",
    apiPathPrefix("/api/terminals/0d3f-11/signal") === "/api/terminals/*/signal" &&
      apiPathPrefix("/api/slack/messages/status/extra") === "/api/slack/messages/status" &&
      apiPathPrefix("/api/files/a%2fb") === "/api/files/*" && apiPathPrefix("/api") === "/api");

  let clock = 1000;
  const authLog = createAuthLog({ now: () => clock, maxKeys: 2 });
  authLog.count("miss", "cli", "/api/config");
  clock = 2000;
  authLog.count("miss", "cli", "/api/config");
  authLog.count("first-contact", "first-contact", "/api/config");
  authLog.count("miss", "browser", "/api/workspaces");
  const lines = [];
  authLog.flush((line) => lines.push(line));
  check("log: one line per kind, class and prefix, n summed, wall = the first one's, overflow under (other)",
    JSON.stringify(lines) === JSON.stringify([
      "[api-auth] miss class=cli path=/api/config n=2 wall=1000",
      "[api-auth] first-contact class=first-contact path=/api/config n=1 wall=2000",
      "[api-auth] miss class=browser path=(other) n=1 wall=2000",
    ]), JSON.stringify(lines));
  check("log: a flush starts a new window", authLog.size === 0 && authLog.flush(() => {}) === 0);

  const headerOk = path.join(root, "ok.header");
  fs.writeFileSync(headerOk, `x-scriptorium-token: ${hex("a")}\n`);
  const headerBad = path.join(root, "bad.header");
  fs.writeFileSync(headerBad, `x-scriptorium-token: ${hex("a")}\nx-other: 1\n`);
  check("header file: one token line reads as the header; anything else, or no file, as none",
    readTokenHeaderFile(headerOk)[API_TOKEN_HEADER] === hex("a") && Object.keys(readTokenHeaderFile(headerBad)).length === 0 &&
      Object.keys(readTokenHeaderFile(path.join(root, "missing"))).length === 0);

  // The store: an injected clock and token source over a temp state dir.
  const stateDir = path.join(root, "unit-state");
  fs.mkdirSync(stateDir);
  let unitNow = 0;
  let seq = 0;
  const boot = () => {
    const auth = createApiAuth({
      stateDir, port, mode: "report", now: () => unitNow, randomToken: () => (++seq).toString(16).padStart(64, "0"), log: SILENT, flushMs: 0,
    });
    auth.commit();
    return auth;
  };
  const first = boot();
  const tokenOf = (n) => n.toString(16).padStart(64, "0");
  const read = () => JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
  check("store: a first boot writes {version 1, mode, enforceSince null, tokens:[current]} and the header file, both 0600",
    JSON.stringify(read()) === JSON.stringify({ version: 1, mode: "report", enforceSince: null, tokens: [{ value: tokenOf(1), issuedAt: 0 }] }) &&
      fs.readFileSync(path.join(stateDir, "api-token.header"), "utf8") === `x-scriptorium-token: ${tokenOf(1)}\n` &&
      (fs.statSync(path.join(stateDir, "api-token.json")).mode & 0o777) === 0o600 &&
      (fs.statSync(path.join(stateDir, "api-token.header")).mode & 0o777) === 0o600);
  check("store: match answers current for this boot's token", first.match(tokenOf(1)) === "current" && first.match(hex("f")) === null);
  unitNow = 20 * DAY;
  const second = boot();
  check("store: the next boot keeps the first token as old", second.match(tokenOf(1)) === "old" && second.match(tokenOf(2)) === "current" &&
    read().tokens.length === 2);
  check("store: the next boot stamps the token it replaced with supersededAt",
    JSON.stringify(read().tokens[0]) === JSON.stringify({ value: tokenOf(1), issuedAt: 0, supersededAt: 20 * DAY }), JSON.stringify(read().tokens));
  unitNow = 51 * DAY;
  const third = boot();
  check("store: 51 days on, the first token (replaced at day 20) is pruned; the second, current for 31 days until now, stays",
    third.match(tokenOf(1)) === null && third.match(tokenOf(2)) === "old" && read().tokens.map((t) => t.value).join() === [tokenOf(2), tokenOf(3)].join());
  fs.writeFileSync(path.join(stateDir, "api-token.json"),
    JSON.stringify({ version: 2, mode: "enforce", enforceSince: 5, futureField: { a: 1 }, tokens: [{ value: tokenOf(3), issuedAt: unitNow, more: 1 }] }));
  boot();
  const through = read();
  check("store: a newer file is written through (its version, enforceSince and unknown fields kept, the token appended)",
    through.version === 2 && through.enforceSince === 5 && through.futureField?.a === 1 && through.mode === "report" &&
      through.tokens.length === 2 && through.tokens[0].more === 1, JSON.stringify(through));

  // The flush is the every() timer api-auth.log-flush (5.26; server.js passes
  // the lifecycle registry's through config.commitBoot): a recording fake pins
  // its name, period and unref, one registration however often commit() runs,
  // the step writing the window, stop() cancelling it, none when off or at
  // flushMs 0; the real registry lists it and stopAll() clears it.
  const flushCalls = [];
  const flushCancels = [];
  const fakeEvery = (name, ms, fn, { unref = true } = {}) => {
    flushCalls.push({ name, ms, fn, unref });
    return () => flushCancels.push(name);
  };
  const flushLines = [];
  const flushing = (extra) => createApiAuth({
    stateDir, port, mode: "report", now: () => unitNow, randomToken: () => (++seq).toString(16).padStart(64, "0"),
    log: { ...SILENT, log: (line) => flushLines.push(line) }, flushMs: 60_000, ...extra,
  });
  const flusher = flushing({ every: fakeEvery });
  flusher.commit();
  flusher.commit();
  check("flush timer: commit() registers api-auth.log-flush once, at flushMs, unref'd",
    JSON.stringify(flushCalls.map(({ name, ms, unref }) => [name, ms, unref])) === JSON.stringify([["api-auth.log-flush", 60_000, true]]),
    JSON.stringify(flushCalls.map(({ name, ms, unref }) => [name, ms, unref])));
  flusher.checkUpgrade({ url: "/api/x", headers: {} }); // a cli miss, counted
  const flushed = flushCalls[0]?.fn?.();
  check("flush timer: its step writes the window's lines through log.log",
    flushed >= 1 && flushLines.length === flushed && flushLines.every((line) => line.startsWith("[api-auth] ")), JSON.stringify(flushLines));
  flusher.stop();
  check("flush timer: stop() cancels it", flushCancels.join() === "api-auth.log-flush", flushCancels.join());
  flushing({ every: fakeEvery, mode: "off" }).commit();
  flushing({ every: fakeEvery, flushMs: 0 }).commit();
  check("flush timer: none in off mode or at flushMs 0", flushCalls.length === 1);
  const { createLifecycle } = await import("../src/server/core/lifecycle.js");
  const lifecycle = createLifecycle({ logger: SILENT });
  const registered = flushing({ every: lifecycle.every });
  registered.commit();
  check("flush timer: under the real registry, timers() lists api-auth.log-flush at 60000",
    JSON.stringify(lifecycle.timers().map(({ name, everyMs }) => [name, everyMs])) === JSON.stringify([["api-auth.log-flush", 60_000]]),
    JSON.stringify(lifecycle.timers()));
  lifecycle.stopAll();
  let quietStop = true;
  try {
    registered.stop();
  } catch {
    quietStop = false;
  }
  check("flush timer: stopAll() clears it, and stop() after it is a quiet no-op", lifecycle.timers().length === 0 && quietStop);

  const fixture = [
    "[boot] modules loaded t+100ms wall=1000",
    "[api-auth] miss class=cli path=/api/config n=4 wall=900",
    "[boot] modules loaded t+100ms wall=5000",
    "[boot] listening t+150ms wall=5050 processStart=4900",
    "[api-auth] mode=report",
    "[api-auth] miss class=cli path=/api/config n=2 wall=5100",
    "[api-auth] miss class=cli path=/api/config n=1 wall=65100",
    "[api-auth] miss class=shim path=/api/terminals/*/signal n=3 wall=5200",
    "[api-auth] first-contact class=first-contact path=/api/config n=1 wall=5300",
    "[api-auth] refused class=browser path=/api/x n=1 wall=5400",
  ].join("\n");
  const summary = summarizeAuthLog(fixture, { since: 5000 });
  check("report: sums n per kind, class and prefix from --since on, and counts the boots in the window",
    summary.boots === 1 && summary.bootLines === 2 && summary.totals.miss.cli === 3 && summary.totals.miss.shim === 3 &&
      summary.totals["first-contact"]["first-contact"] === 1 && summary.totals.refused.browser === 1 && summary.rows.length === 4,
    JSON.stringify(summary));
  // A window across a log rotation (log-rotate.js, 4.11): its start moved to <log>.1.
  const rotatedLog = path.join(root, "rotated.log");
  const fixtureLines = fixture.split("\n");
  fs.writeFileSync(`${rotatedLog}.1`, fixtureLines.slice(0, 5).join("\n"));
  fs.writeFileSync(rotatedLog, `${fixtureLines.slice(5).join("\n")}\n`);
  const across = readRotatedLog(rotatedLog);
  fs.rmSync(`${rotatedLog}.1`);
  const liveOnly = readRotatedLog(rotatedLog);
  check("report: reads <log>.1 before the log, so a window across a rotation sums the same; no .1 is the log alone",
    across.rotated && JSON.stringify(summarizeAuthLog(across.text, { since: 5000 })) === JSON.stringify(summary) &&
      !liveOnly.rotated && summarizeAuthLog(liveOnly.text, { since: 5000 }).boots === 0,
    JSON.stringify({ across: across.rotated, liveOnly: liveOnly.rotated }));
}

// --- enforce, pure ------------------------------------------------------------------
// A fake Express response: what checkHttp, shellGate and pageCookie write.
function fakeRes(req) {
  const headers = {};
  return {
    req,
    headers,
    statusCode: 200,
    body: null,
    ended: false,
    append(name, value) {
      const key = name.toLowerCase();
      headers[key] = [...(headers[key] || []), value];
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    removeHeader(name) {
      delete headers[name.toLowerCase()];
    },
    end(body) {
      this.body = body ?? null;
      this.ended = true;
    },
  };
}
{
  const at = 50 * DAY;
  const reportTop = { mode: "report", enforceSince: null, tokens: [{ value: hex("1"), issuedAt: at - DAY }] };
  const flip = nextTokenRing(reportTop, { mode: "enforce", current: hex("2"), at });
  check("flip: a file in report mode, booted in enforce, keeps only the new token and starts enforceSince",
    flip.tokens.map((t) => t.value).join() === hex("2") && flip.enforceSince === at && flip.voided === 1, JSON.stringify(flip));
  check("flip: a file with no mode (a fresh install, a quarantined file) is a flip too",
    nextTokenRing({}, { mode: "enforce", current: hex("2"), at }).voided === 0);
  const enforceTop = { mode: "enforce", enforceSince: at - DAY, tokens: [{ value: hex("1"), issuedAt: at - DAY }] };
  const kept = nextTokenRing(enforceTop, { mode: "enforce", current: hex("2"), at });
  check("no flip: an enforce file booted in enforce keeps its ring (the old token superseded now) and its enforceSince",
    kept.tokens.length === 2 && kept.tokens[0].supersededAt === at && kept.enforceSince === at - DAY && kept.voided === null);
  check("report after enforce keeps the file's enforceSince (the next flip resets it)",
    nextTokenRing(enforceTop, { mode: "report", current: hex("2"), at }).enforceSince === at - DAY);

  // A store: two report boots, then the flip, then another enforce boot.
  const stateDir = path.join(root, "enforce-state");
  fs.mkdirSync(stateDir);
  let unitNow = 0;
  let seq = 0;
  const tokenOf = (n) => n.toString(16).padStart(64, "0");
  let oldPeerAnswer = () => true;
  const boot = (mode) => {
    const auth = createApiAuth({
      stateDir, port: 4124, mode, now: () => unitNow, randomToken: () => tokenOf(++seq), log: SILENT, flushMs: 0,
      oldPeer: (shim) => oldPeerAnswer(shim),
    });
    auth.commit();
    return auth;
  };
  boot("report");
  unitNow = DAY;
  boot("report");
  unitNow = 2 * DAY;
  const enforced = boot("enforce");
  const file = () => JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
  check("store: the flip voids the report ring (both report tokens refused), records enforce and enforceSince",
    enforced.match(tokenOf(1)) === null && enforced.match(tokenOf(2)) === null && enforced.match(tokenOf(3)) === "current" &&
      file().mode === "enforce" && file().enforceSince === 2 * DAY && file().tokens.length === 1);
  check("store: the flip's mode line says so and names the state dir for npm run open",
    /^\[api-auth\] mode=enforce enforceSince=\S+ ring=fresh voided=2: authorize a browser with npm run open -- --state-dir /.test(enforced.modeLine()),
    enforced.modeLine().replace(stateDir, "<dir>"));
  unitNow = 3 * DAY;
  const again = boot("enforce");
  check("store: the next enforce boot keeps the flip's token as old and the same enforceSince",
    again.match(tokenOf(3)) === "old" && again.match(tokenOf(4)) === "current" && file().enforceSince === 2 * DAY &&
      !/ring=fresh/.test(again.modeLine()));

  // checkHttp / checkUpgrade, in enforce.
  const port = 4124;
  const cookie = (v) => `${tokenCookieName(port)}=${v}`;
  const http1 = (method, url, headers = {}) => {
    const req = { method, url, headers };
    const res = fakeRes(req);
    return { verdict: again.checkHttp(req, res), res };
  };
  const cases = [
    ["the current cookie", http1("GET", "/api/config", { cookie: cookie(tokenOf(4)), "sec-fetch-site": "same-origin" }), false, false],
    ["an older ring cookie (upgraded)", http1("GET", "/api/config", { cookie: cookie(tokenOf(3)), "sec-fetch-site": "same-origin" }), false, true],
    ["the header alone (a curl: the cookie rides along)", http1("GET", "/api/x", { [API_TOKEN_HEADER]: tokenOf(4) }), false, true],
    ["a browser's first contact", http1("GET", "/api/config", { "sec-fetch-site": "same-origin" }), true, false],
    ["a browser with a voided report cookie", http1("GET", "/api/config", { cookie: cookie(tokenOf(2)), origin: "http://127.0.0.1:4124" }), true, false],
    ["no token (cli)", http1("GET", "/api/config"), true, false],
    ["a foreign header (unknown)", http1("GET", "/api/config", { [API_TOKEN_HEADER]: hex("f") }), true, false],
    ["the OAuth callback (exempt)", http1("GET", "/api/gmail/oauth/callback?state=1", { "sec-fetch-site": "cross-site" }), false, false],
    ["a CSP report (exempt)", http1("POST", "/api/csp-report", { origin: "null" }), false, false],
  ];
  for (const [label, { verdict, res }, refused, cookieSet] of cases) {
    const set = (res.headers["set-cookie"] || []).some((c) => c === tokenCookie(port, tokenOf(4)));
    check(`enforce http: ${label} -> ${refused ? "refused" : "admitted"}${cookieSet ? " (+cookie)" : ""}`,
      Boolean(verdict?.refused) === refused && set === cookieSet && (!refused || !res.headers["set-cookie"]), JSON.stringify(verdict));
  }
  check("enforce upgrade: refused with 401 without the token, admitted with the header or a ring cookie",
    again.checkUpgrade({ url: "/api/notifications/socket", headers: {} })?.status === 401 &&
      again.checkUpgrade({ url: "/api/notifications/socket", headers: { [API_TOKEN_HEADER]: tokenOf(4) } }) === null &&
      again.checkUpgrade({ url: "/api/workspaces/socket", headers: { cookie: cookie(tokenOf(3)), origin: "http://x" } }) === null);

  // The old-peer grace: the shim target, the answer, a throw, the bound.
  let asked = null;
  oldPeerAnswer = (shim) => {
    asked = shim;
    return true;
  };
  const shimUrl = "/api/terminals/ab%2Dcd/signal?type=done&invocation=rv_x";
  check("grace: a header-less shim request asks oldPeer with the decoded id, its kind and invocation=, and passes",
    !http1("POST", shimUrl).verdict?.refused && asked?.terminalId === "ab-cd" && asked?.kind === "signal" && asked?.invocation === "rv_x",
    JSON.stringify(asked));
  asked = null;
  http1("POST", "/api/terminals/t1/claude-accounts");
  check("grace: an account-broker call asks with kind claude-accounts and invocation null",
    asked?.kind === "claude-accounts" && asked?.invocation === null, JSON.stringify(asked));
  oldPeerAnswer = () => false;
  const denied = http1("POST", shimUrl).verdict?.refused;
  oldPeerAnswer = () => {
    throw new Error("probe");
  };
  const threw = http1("POST", shimUrl).verdict?.refused;
  oldPeerAnswer = () => "yes";
  const truthy = http1("POST", shimUrl).verdict?.refused;
  check("grace: oldPeer false, a throw or a non-true answer refuses", denied === true && threw === true && truthy === true);
  oldPeerAnswer = () => true;
  check("grace: a non-shim path without the token is refused even for an old peer",
    http1("GET", "/api/terminals/t1/socket").verdict?.refused === true);
  unitNow = 2 * DAY + OLD_PEER_GRACE_MS - 1;
  const lastMoment = http1("POST", shimUrl).verdict?.refused;
  unitNow = 2 * DAY + OLD_PEER_GRACE_MS;
  const ended = http1("POST", shimUrl).verdict?.refused;
  check("grace: 14 days from enforceSince (an injected clock), the last moment passes, then the old peer is refused",
    OLD_PEER_GRACE_MS === 14 * DAY && !lastMoment && ended === true && again.graceEndsAt() === 2 * DAY + 14 * DAY,
    `${lastMoment} ${ended} ${again.graceEndsAt()}`);
  const graceLines = [];
  again.flush((line) => graceLines.push(line));
  check("grace: a pass is logged as a miss, a refusal as refused (and no token in a line)",
    graceLines.some((l) => /^\[api-auth\] miss class=shim path=\/api\/terminals\/\*\/signal n=\d+ /.test(l)) &&
      graceLines.some((l) => /^\[api-auth\] refused class=shim /.test(l)) && graceLines.some((l) => /^\[api-auth\] refused class=cli /.test(l)) &&
      !graceLines.some((l) => /[0-9a-f]{64}/.test(l)), graceLines.join(" | "));

  // Launch nonces.
  unitNow = 3 * DAY;
  const nonce = mintLaunchNonce(stateDir, { now: () => unitNow });
  const launchFile = path.join(stateDir, "api-launch.json");
  const launchText = fs.readFileSync(launchFile, "utf8");
  check("launch: the file holds the nonce's sha256 with a 60 s expiry, never the nonce, at 0600",
    /^[0-9a-f]{64}$/.test(nonce) && !launchText.includes(nonce) && launchText.includes(launchNonceHash(nonce)) &&
      JSON.parse(launchText).nonces.at(-1).expiresAt === unitNow + 60_000 && (fs.statSync(launchFile).mode & 0o777) === 0o600);
  check("launch: taken once, then refused (single use)",
    takeLaunchNonce(stateDir, nonce, { now: () => unitNow + 59_999 }) === true && takeLaunchNonce(stateDir, nonce, { now: () => unitNow }) === false);
  const stale = mintLaunchNonce(stateDir, { now: () => unitNow });
  check("launch: an expired nonce, a malformed one and one never minted are refused; the expired entry is pruned",
    takeLaunchNonce(stateDir, stale, { now: () => unitNow + 60_000 }) === false && takeLaunchNonce(stateDir, "zz") === false &&
      takeLaunchNonce(stateDir, hex("e")) === false && JSON.parse(fs.readFileSync(launchFile, "utf8")).nonces.length === 0);
  const many = Array.from({ length: 70 }, () => mintLaunchNonce(stateDir, { now: () => unitNow }));
  check("launch: at most 64 unexpired entries are kept (the newest)",
    JSON.parse(fs.readFileSync(launchFile, "utf8")).nonces.length === 64 && takeLaunchNonce(stateDir, many.at(-1), { now: () => unitNow }));

  // The app shell's gate.
  const gate = (auth, method, url, headers = {}) => {
    const req = { method, url, headers };
    const res = fakeRes(req);
    return { answer: auth.shellGate(req, res), res };
  };
  const locked = gate(again, "GET", "/");
  check("shell: no cookie gets the locked page: 401, no-store, no Set-Cookie, a strict CSP, no script and no data",
    locked.answer === "handled" && locked.res.statusCode === 401 && locked.res.body === LOCKED_PAGE &&
      locked.res.headers["cache-control"] === "no-store" && !locked.res.headers["set-cookie"] &&
      /default-src 'none'/.test(locked.res.headers["content-security-policy"]) && !/<script/i.test(LOCKED_PAGE) &&
      LOCKED_PAGE.includes("npm run open") && !/[0-9a-f]{32}/.test(LOCKED_PAGE));
  const shellSpellings = ["/index.html", "/INDEX.HTML", "/%69ndex.html", "/index.htm%6c", "/index.htm%4C", "/x/../index.html",
    "/index.html/.", "/index.html%2f.", "/x%2f..%2f", "http://1.2.3.4.5/index.html"];
  check("shell: /index.html, its encoded and upper-case spellings, dot segments and an absolute-form target are gated too",
    shellSpellings.every((u) => gate(again, "GET", u).res.statusCode === 401),
    shellSpellings.filter((u) => gate(again, "GET", u).res.statusCode !== 401).join(" "));
  check("shell: a ring cookie is served (current or older), and pageCookie refreshes it",
    gate(again, "GET", "/", { cookie: cookie(tokenOf(3)) }).answer === "serve" && gate(again, "GET", "/", { cookie: cookie(tokenOf(4)) }).answer === "serve");
  const refresh = fakeRes({ headers: { cookie: cookie(tokenOf(3)) } });
  again.pageCookie(refresh);
  const noRefresh = fakeRes({ headers: {} });
  again.pageCookie(noRefresh);
  check("shell: pageCookie sets the current token only for a request that carried a ring cookie",
    (refresh.headers["set-cookie"] || []).includes(tokenCookie(port, tokenOf(4))) && !noRefresh.headers["set-cookie"]);
  const launchNonce = mintLaunchNonce(stateDir, { now: () => unitNow });
  const launched = gate(again, "GET", `/?launch=${launchNonce}`);
  const relaunched = gate(again, "GET", `/?launch=${launchNonce}`);
  check("shell: a launch nonce sets the cookie and redirects to / (303); a second use gets the locked page, no cookie",
    launched.answer === "handled" && launched.res.statusCode === 303 && launched.res.headers.location === "/" &&
      launched.res.headers["set-cookie"] === tokenCookie(port, tokenOf(4)) && relaunched.res.statusCode === 401 &&
      !relaunched.res.headers["set-cookie"]);
  check("shell: static assets, /api, other methods and report mode pass the gate",
    gate(again, "GET", "/app.js").answer === "serve" && gate(again, "GET", "/api/config").answer === "serve" &&
      gate(again, "POST", "/").answer === "serve" && gate(boot("report"), "GET", "/").answer === "serve");
}

// A notification click's command (notification-os.js clickArgs), run under sh
// against a capture server: the header file rides as -H @<file>.
async function captureServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    req.resume();
    req.on("end", () => res.end("{}"));
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { port, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}
{
  const capture = await captureServer();
  process.env.REPORT_VIEWER_BASE_URL = `http://127.0.0.1:${capture.port}`;
  const os = await import("../notification-os.js");
  const headerFile = path.join(root, "click state", "api-token.header");
  fs.mkdirSync(path.dirname(headerFile));
  fs.writeFileSync(headerFile, `x-scriptorium-token: ${hex("d")}\n`, { mode: 0o600 });
  os.setClickTokenHeaderFile(headerFile);
  const [flag, cmd] = os.clickArgs({ id: "probe-1" });
  check("click: an internal target is a curl -execute that passes the header file, never a token",
    flag === "-execute" && cmd.includes('-H "@$h"') && cmd.includes(`'${headerFile}'`) && !cmd.includes(hex("d")), cmd);
  // Async: the capture server answers from this process's event loop.
  const runClick = () => new Promise((resolve) => execFile("/bin/sh", ["-c", cmd], (error) => resolve(error?.code ?? 0)));
  const clickCodes = [await runClick()];
  fs.rmSync(headerFile);
  clickCodes.push(await runClick());
  check("click: the command sends the file's header, and without the file still posts, with no header",
    clickCodes.join() === "0,0" && capture.seen.length === 2 && capture.seen[0].headers[API_TOKEN_HEADER] === hex("d") &&
      capture.seen[1].headers[API_TOKEN_HEADER] === undefined && capture.seen.every((s) => s.url === "/api/notifications/open"),
    JSON.stringify(capture.seen.map((s) => [s.url, s.headers[API_TOKEN_HEADER] ?? null])));
  await capture.close();
}

// --- a server --------------------------------------------------------------------
function request(port, method, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, setCookie: res.headers["set-cookie"] || [], body: data }));
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error(`${method} ${route} timed out`)));
    req.end(body);
  });
}

// A refused upgrade's status, content type and body (null when it opened).
function refusedUpgrade(port, route, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      resolve(null);
    }, 5000);
    ws.once("open", () => {
      clearTimeout(timer);
      ws.terminate();
      resolve(null);
    });
    ws.on("error", () => {});
    ws.once("unexpected-response", (_req, res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.once("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, type: res.headers["content-type"] || "", cache: res.headers["cache-control"] || "", text });
        ws.terminate();
      });
      res.once("error", () => {});
    });
  });
}

function upgrade(port, route, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers });
    const done = (how) => {
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        /* closed */
      }
      resolve(how);
    };
    const timer = setTimeout(() => done("timeout"), 5000);
    ws.once("open", () => done("open"));
    ws.once("unexpected-response", () => done("refused"));
    ws.once("error", () => done("error"));
  });
}

// --- enforce, a server -------------------------------------------------------------
const ENFORCE = { SCRIPTORIUM_API_AUTH: "enforce" };
const SIGNAL_TYPE = "codex-session-start";

// Edits the registry (the server stopped): `edit(entry)` per listed terminal.
function editRegistry(stateDir, edits) {
  const file = path.join(stateDir, "terminals.json");
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const entry of registry.terminals) edits[entry.id]?.(entry);
  fs.writeFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
}

async function oldPeersCard(port, auth) {
  const res = await request(port, "GET", "/api/notifications?source=system", auth);
  return JSON.parse(res.body).notifications?.find((n) => n.id === "system:api-auth-old-peers") ?? null;
}


const tokenIn = (setCookie) => /scriptorium_token_\d+=([0-9a-f]{64})/.exec(setCookie.join("\n"))?.[1] ?? null;
const bootWall = (logs) => Number([...logs.matchAll(/\[boot\] modules loaded t\+\d+ms wall=(\d+)/g)].at(-1)?.[1] ?? 0);

const binDir = path.join(root, "bin");
// Tasks on: the live signal-spool redelivery checked below runs only with a
// task store (a probe server gets no .env.local on CI).
const harness = await bootProbeServer({ env: { REPORT_VIEWER_BIN_DIR_OVERRIDE: binDir, REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_TASKS: "1" } });
const { port, stateDir } = harness;
const REPORT = { SCRIPTORIUM_API_AUTH: "report" };
const headerFile = path.join(stateDir, "api-token.header");
const browser = { "sec-fetch-site": "same-origin" };
try {
  // Probe mode: auth off, files written all the same.
  const page = await request(port, "GET", "/");
  check("a probe boot logs [api-auth] mode=off and its app shell sets no cookie",
    /\[api-auth\] mode=off\b/.test(harness.logs()) && page.status === 200 && tokenIn(page.setCookie) === null);
  check("a probe boot still writes both token files at 0600",
    [path.join(stateDir, "api-token.json"), headerFile].every((f) => fs.existsSync(f) && (fs.statSync(f).mode & 0o777) === 0o600));

  await harness.restart(REPORT);
  const since = bootWall(harness.logs());
  const current = readTokenHeaderFile(headerFile)[API_TOKEN_HEADER];
  const file = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
  check("report boot: the mode line, the ring's last entry is the header file's token, mode recorded",
    /\[api-auth\] mode=report\b/.test(harness.logs()) && typeof current === "string" && file.tokens.at(-1).value === current &&
      file.tokens.length === 2 && file.mode === "report" && file.version === 1);

  const shell = await request(port, "GET", "/");
  const shellCookie = shell.setCookie.find((c) => c.startsWith(`${tokenCookieName(port)}=`)) || "";
  check("the app shell sets the current token's cookie with every attribute",
    tokenIn(shell.setCookie) === current && shellCookie === tokenCookie(port, current), shellCookie.replace(/=[0-9a-f]{64}/, "=<token>"));
  const asset = await request(port, "GET", "/app.js");
  check("a static asset sets no cookie", asset.status === 200 && tokenIn(asset.setCookie) === null);

  const first = await request(port, "GET", "/api/probe-first", browser);
  check("a browser's first /api request gets the cookie (and is not refused)", tokenIn(first.setCookie) === current && first.status === 404);
  const withCookie = await request(port, "GET", "/api/config", { ...browser, cookie: `${tokenCookieName(port)}=${current}` });
  check("the current cookie authenticates: 200, no new cookie", withCookie.status === 200 && tokenIn(withCookie.setCookie) === null);
  const withHeader = await request(port, "GET", "/api/probe-ok", { [API_TOKEN_HEADER]: current });
  check("the header authenticates (a 404 route, still classified ok)", withHeader.status === 404);

  // One deliberate request per miss class, on paths nothing else uses.
  const foreignCookie = `${tokenCookieName(port)}=${hex("f")}`;
  const missBrowser = [
    await request(port, "GET", "/api/probe-browser", { origin: `http://127.0.0.1:${port}`, cookie: foreignCookie }),
    await request(port, "GET", "/api/probe-browser", { ...browser, cookie: foreignCookie }),
  ];
  check("browser misses are not refused and get no cookie", missBrowser.every((r) => r.status === 404 && tokenIn(r.setCookie) === null));
  const shim = await request(port, "POST", "/api/terminals/00000000-0000-4000-8000-000000000000/signal?type=done", {
    "content-type": "application/json",
  }, "{}");
  const broker = await request(port, "POST", "/api/terminals/00000000-0000-4000-8000-000000000000/claude-accounts", {
    "content-type": "application/json",
  }, "{}");
  const cli = await request(port, "GET", "/api/probe-cli");
  const unknown = await request(port, "GET", "/api/probe-unknown", { [API_TOKEN_HEADER]: hex("f") });
  check("shim, cli and unknown misses reach their routes (nothing refused)",
    shim.status === 404 && broker.status !== 401 && broker.status !== 403 && cli.status === 404 && unknown.status === 404,
    `${shim.status} ${broker.status} ${cli.status} ${unknown.status}`);
  const oauth = await request(port, "GET", "/api/gmail/oauth/callback?state=probe", {
    "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate",
  });
  const csp = await request(port, "POST", "/api/csp-report", { ...browser, "content-type": "application/csp-report" }, "{}");
  check("the exemptions answer as before and get no cookie", oauth.status !== 401 && csp.status === 204 &&
    tokenIn(oauth.setCookie) === null && tokenIn(csp.setCookie) === null, `${oauth.status} ${csp.status}`);
  const wsMiss = await upgrade(port, "/api/notifications/socket", { origin: `http://127.0.0.1:${port}`, cookie: foreignCookie });
  const wsOk = await upgrade(port, "/api/notifications/socket", { [API_TOKEN_HEADER]: current });
  check("upgrades are classified, never refused for the token", wsMiss !== "timeout" && wsOk !== "timeout", `${wsMiss} ${wsOk}`);

  // The shims: rv-signal-post with its own variable, beside its spool dir, and with neither.
  const terminal = await harness.createTerminal();
  const signalPost = path.join(binDir, "rv-signal-post");
  const signalUrl = `http://127.0.0.1:${port}/api/terminals/${terminal.id}/signal?type=codex-session-start`;
  const runPost = (env) => execFileSync(signalPost, [signalUrl], {
    input: "{}", env: { ...process.env, SCRIPTORIUM_API_TOKEN_HEADER: "", REPORT_VIEWER_SIGNAL_SPOOL_DIR: "", ...env },
  });
  runPost({ SCRIPTORIUM_API_TOKEN_HEADER: headerFile });
  runPost({ REPORT_VIEWER_SIGNAL_SPOOL_DIR: path.join(stateDir, "signal-spool") });
  runPost({});
  // The server's own spool redelivery (agent-activity.js) re-POSTs a record
  // written after boot to its own port with this state dir's header: no miss.
  const spoolRecord = path.join(stateDir, "signal-spool", "sig.probeRedlv1.spool");
  fs.mkdirSync(path.dirname(spoolRecord), { recursive: true });
  // Written whole, then renamed in, so no tick reads it half-written.
  fs.writeFileSync(`${spoolRecord}.tmp`, `${signalUrl}\n{}`);
  fs.renameSync(`${spoolRecord}.tmp`, spoolRecord);
  for (let i = 0; i < 100 && fs.existsSync(spoolRecord); i += 1) await sleep(100);
  check("the live spool redelivery re-POSTs a record written after boot (the record is gone)", !fs.existsSync(spoolRecord));
  const viewer = await connectTerminal(port, terminal.id);
  viewer.send("printf 'HDR=%s\\n' \"$SCRIPTORIUM_API_TOKEN_HEADER\"\r");
  let shellHeader = null;
  try {
    await viewer.waitFor(/HDR=\/[^\r\n]+\r?\n/, 8000);
    shellHeader = /HDR=(\/[^\r\n]+)/.exec(viewer.bytes)?.[1] ?? null;
  } catch {
    /* reported below */
  }
  viewer.close();
  check("a new terminal's shell has SCRIPTORIUM_API_TOKEN_HEADER = STATE_DIR/api-token.header", shellHeader === headerFile,
    String(shellHeader));
  let entry = null;
  for (let i = 0; i < 40 && !entry; i += 1) {
    try {
      entry = JSON.parse(fs.readFileSync(path.join(stateDir, "terminals.json"), "utf8")).terminals.find((t) => t.id === terminal.id) ?? null;
    } catch {
      /* not saved yet */
    }
    if (!entry) await sleep(100);
  }
  check("its registry entry records tokenEnv: 1", entry?.tokenEnv === 1, JSON.stringify(entry?.tokenEnv));

  // A restart: the old token is ring-old and its cookie is upgraded.
  await harness.restart(REPORT);
  const next = readTokenHeaderFile(headerFile)[API_TOKEN_HEADER];
  const upgraded = await request(port, "GET", "/api/probe-old", { ...browser, cookie: `${tokenCookieName(port)}=${current}` });
  check("after a restart the old cookie is upgraded to the new token through Set-Cookie",
    next && next !== current && tokenIn(upgraded.setCookie) === next, `${tokenIn(upgraded.setCookie) === next}`);
  const nextBoot = bootWall(harness.logs());

  // The file sandbox refuses the token files (STATE_DIR made a file root).
  fs.writeFileSync(path.join(stateDir, "api-launch.json"), "{}\n", { mode: 0o600 });
  await harness.restart({ ...REPORT, REPORT_VIEWER_FILE_ROOTS: stateDir });
  const refused = [];
  for (const name of ["api-token.json", "api-token.header", "api-launch.json"]) {
    const res = await request(port, "GET", `/api/files/content?path=${encodeURIComponent(path.join(stateDir, name))}`, {
      [API_TOKEN_HEADER]: readTokenHeaderFile(headerFile)[API_TOKEN_HEADER],
    });
    refused.push(`${name} ${res.status} ${/private/.test(res.body) ? "private" : res.body.slice(0, 60)}`);
  }
  check("GET /api/files/content refuses api-token.json, api-token.header and api-launch.json (403, private)",
    refused.every((r) => / 403 private$/.test(r)), refused.join("; "));
  await harness.stop();

  // The exit flushes: the report boot's counts, exactly the deliberate ones.
  const logs = harness.logs();
  const window = summarizeAuthLog(logs, { since });
  const n = (kind, cls, prefix) => window.rows.find((r) => r.kind === kind && r.class === cls && r.path === prefix)?.n ?? 0;
  check("counted: first contact, browser misses (twice), shim (signal + broker), cli, unknown, a browser upgrade (the redelivery is not)",
    n("first-contact", "first-contact", "/api/probe-first") === 1 && n("miss", "browser", "/api/probe-browser") === 2 &&
      n("miss", "shim", "/api/terminals/*/signal") === 2 && n("miss", "shim", "/api/terminals/*/claude-accounts") === 1 &&
      n("miss", "cli", "/api/probe-cli") === 1 && n("miss", "unknown", "/api/probe-unknown") === 1 &&
      n("miss", "browser", "/api/notifications/socket") === 1,
    JSON.stringify(window.rows));
  const quiet = ["/api/probe-ok", "/api/probe-old", "/api/config", "/api/gmail/oauth/callback", "/api/csp-report"];
  check("never counted: the authenticated requests, the ring upgrade, the exemptions (and the header-carrying shim posts: 2 above)",
    !window.rows.some((r) => quiet.includes(r.path)), JSON.stringify(window.rows.filter((r) => quiet.includes(r.path))));
  const authLines = logs.split("\n").filter((l) => l.startsWith("[api-auth] "));
  check("every count line carries a wall= in the window",
    authLines.filter((l) => !l.startsWith("[api-auth] mode=")).every((l) => {
      const wall = Number(/ wall=(\d+)$/.exec(l)?.[1]);
      return wall >= since && wall <= Date.now();
    }), authLines.slice(0, 4).join(" | "));
  const ringTokens = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8")).tokens.map((t) => t.value);
  check("no token (the ring's, or a foreign one sent) appears in the log",
    ![...ringTokens, hex("f")].some((t) => logs.includes(t)), `${ringTokens.length} ring tokens`);

  const logFile = path.join(root, "probe.log");
  fs.writeFileSync(logFile, logs);
  const report = JSON.parse(execFileSync(process.execPath, [path.join(HERE, "api-auth-report.mjs"), "--log", logFile, "--since", String(since), "--json"],
    { encoding: "utf8" }));
  check("api-auth-report over this log: the window spans the restarts, the misses as counted",
    report.boots >= 3 && report.totals.miss.unknown === 1 && report.totals.miss.shim === 3 &&
      report.rows.some((r) => r.path === "/api/probe-browser" && r.n === 2) && nextBoot > since,
    JSON.stringify({ boots: report.boots, totals: report.totals.miss }));

  // Enforce over the same state dir: the flip, refusals, the launch link, old peers.
  {
    const reportToken = readTokenHeaderFile(headerFile)[API_TOKEN_HEADER];
    const tokenNow = () => readTokenHeaderFile(headerFile)[API_TOKEN_HEADER];
    const before = Date.now();
    await harness.start(ENFORCE);
    const since = bootWall(harness.logs());
    const current = tokenNow();
    const auth = { [API_TOKEN_HEADER]: current };
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
    check("enforce boot: the flip line, a fresh ring of one (this boot's token), mode and enforceSince recorded",
      /\[api-auth\] mode=enforce enforceSince=\S+ ring=fresh voided=[1-9]\d*: authorize a browser with npm run open -- --state-dir /.test(harness.logs()) &&
        file.mode === "enforce" && file.tokens.length === 1 && file.tokens[0].value === current && file.enforceSince >= before);

    // /api: 401, never a cookie.
    const refusedApi = [
      ["no token", await request(port, "GET", "/api/config")],
      ["a browser's first contact", await request(port, "GET", "/api/config", browser)],
      ["the report ring's token (voided at the flip)", await request(port, "GET", "/api/config", { [API_TOKEN_HEADER]: reportToken })],
      ["its cookie", await request(port, "GET", "/api/config", { ...browser, cookie: `${tokenCookieName(port)}=${reportToken}` })],
      ["a foreign header", await request(port, "GET", "/api/config", { [API_TOKEN_HEADER]: hex("f") })],
      // Express routes these to /api although WHATWG URL rejects the authority.
      ["an absolute-form target whose authority WHATWG URL rejects", await request(port, "GET", "http://1.2.3.4.5/api/config")],
      ["an upper-case one with an empty authority", await request(port, "GET", "HTTP://@/API/CONFIG")],
    ];
    for (const [label, res] of refusedApi) {
      let body = null;
      try {
        body = JSON.parse(res.body);
      } catch {
        /* reported below */
      }
      check(`enforce /api: ${label} -> 401 {ok:false, error:{code auth-required, message}, code, message}, no Set-Cookie`,
        res.status === 401 && body?.ok === false && body?.error?.code === "auth-required" && res.setCookie.length === 0
          && JSON.stringify(body) === JSON.stringify(AUTH_REQUIRED_BODY) && body.code === body.error.code && body.message === body.error.message,
        `${res.status} ${res.body}`);
    }
    const ok = await request(port, "GET", "/api/config", auth);
    const okCookie = await request(port, "GET", "/api/config", { ...browser, cookie: `${tokenCookieName(port)}=${current}` });
    check("enforce /api: the header and the current cookie are admitted", ok.status === 200 && okCookie.status === 200, `${ok.status} ${okCookie.status}`);
    const oauth = await request(port, "GET", "/api/gmail/oauth/callback?state=probe", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" });
    const csp = await request(port, "POST", "/api/csp-report", { ...browser, "content-type": "application/csp-report" }, "{}");
    const asset = await request(port, "GET", "/app.js");
    check("enforce: the three exemptions (a static asset, the OAuth callback, a CSP report) are never refused",
      asset.status === 200 && oauth.status !== 401 && csp.status === 204 && [asset, oauth, csp].every((r) => tokenIn(r.setCookie) === null),
      `${asset.status} ${oauth.status} ${csp.status}`);

    // The sockets: 401 without the token, open with it.
    const second = await harness.createTerminal();
    const sockets = ["/api/notifications/socket", "/api/workspaces/socket", "/api/tasks/socket", `/api/terminals/${second.id}/socket`];
    const bare = [];
    const withHeader = [];
    for (const route of sockets) {
      bare.push(`${route} ${await upgrade(port, route, { origin: `http://127.0.0.1:${port}` })}`);
      withHeader.push(`${route} ${await upgrade(port, route, auth)}`);
    }
    check("enforce upgrades: the notifications, workspaces, tasks and terminal sockets refuse a tab without the token",
      bare.every((r) => r.endsWith(" refused")), bare.join("; "));
    check("enforce upgrades: each opens with the header", withHeader.every((r) => r.endsWith(" open")), withHeader.join("; "));
    const upgradeRefusal = await refusedUpgrade(port, "/api/workspaces/socket", { origin: `http://127.0.0.1:${port}` });
    check("enforce upgrades: the 401 carries the /api 401's JSON body, no-store",
      upgradeRefusal?.status === 401 && /^application\/json/.test(upgradeRefusal.type) && /no-store/.test(upgradeRefusal.cache)
        && upgradeRefusal.text === JSON.stringify(AUTH_REQUIRED_BODY), JSON.stringify(upgradeRefusal));

    // A shim POST: refused without the header (a terminal with tokenEnv), passes with the header file.
    const signalUrl = (id, extra = "") => `/api/terminals/${id}/signal?type=${SIGNAL_TYPE}${extra}`;
    const json = { "content-type": "application/json" };
    const shimBare = await request(port, "POST", signalUrl(second.id), json, "{}");
    const signalPost = path.join(binDir, "rv-signal-post");
    const spool = path.join(root, "enforce-spool", "signal-spool");
    fs.mkdirSync(spool, { recursive: true });
    execFileSync(signalPost, [`http://127.0.0.1:${port}${signalUrl(second.id)}`], {
      input: "{}", env: { ...process.env, SCRIPTORIUM_API_TOKEN_HEADER: headerFile, REPORT_VIEWER_SIGNAL_SPOOL_DIR: spool },
    });
    check("enforce shim: a header-less signal for a terminal with tokenEnv is refused; rv-signal-post with the header file passes (nothing spooled)",
      shimBare.status === 401 && fs.readdirSync(spool).length === 0, `${shimBare.status} ${fs.readdirSync(spool).join()}`);

    // The locked page and the launch link.
    const lockedShell = await request(port, "GET", "/");
    check("enforce shell: / without a cookie is the locked page (401, no Set-Cookie, no-store, no app code, no data)",
      lockedShell.status === 401 && lockedShell.body === LOCKED_PAGE && lockedShell.setCookie.length === 0, `${lockedShell.status}`);
    const printed = execFileSync(process.execPath, [path.join(HERE, "open.mjs"), "--print", "--state-dir", stateDir], { encoding: "utf8" }).trim();
    const nonce = new RegExp(`^http://localhost:${port}/\\?launch=([0-9a-f]{64})$`).exec(printed)?.[1] ?? null;
    const launchText = fs.readFileSync(path.join(stateDir, "api-launch.json"), "utf8");
    check("open.mjs --print: a localhost URL on the lock's port with a 64-hex launch nonce, stored only as its hash",
      nonce !== null && !launchText.includes(nonce) && launchText.includes(launchNonceHash(nonce)), printed.replace(/[0-9a-f]{64}/, "<nonce>"));
    const launched = await request(port, "GET", `/?launch=${nonce}`, { "sec-fetch-site": "none" });
    const reused = await request(port, "GET", `/?launch=${nonce}`, { "sec-fetch-site": "none" });
    check("enforce launch: the nonce sets the current token's cookie and redirects to / (303); reused, the locked page and no cookie",
      launched.status === 303 && tokenIn(launched.setCookie) === current && reused.status === 401 && reused.setCookie.length === 0,
      `${launched.status} ${reused.status}`);
    const expired = mintLaunchNonce(stateDir, { now: () => Date.now() - 61_000 });
    const late = await request(port, "GET", `/?launch=${expired}`);
    check("enforce launch: a nonce past its 60 s is refused", late.status === 401 && late.setCookie.length === 0, `${late.status}`);
    // --host names the cookie's host; --port only checks the lock (a mismatch is a usage error, nothing minted).
    const openRun = (args) => spawnSync(process.execPath, [path.join(HERE, "open.mjs"), ...args], { encoding: "utf8" });
    const viaIp = openRun(["--print", "--host", "127.0.0.1", "--state-dir", stateDir]);
    const ipNonce = new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?launch=([0-9a-f]{64})$`).exec(viaIp.stdout.trim())?.[1] ?? null;
    const ipLaunch = ipNonce && await request(port, "GET", `/?launch=${ipNonce}`, { host: `127.0.0.1:${port}`, "sec-fetch-site": "none" });
    const launchBefore = fs.readFileSync(path.join(stateDir, "api-launch.json"), "utf8");
    const wrongPort = openRun(["--print", "--port", String(port + 1), "--state-dir", stateDir]);
    const badHost = openRun(["--print", "--host", "a/b", "--state-dir", stateDir]);
    check("open.mjs: --host 127.0.0.1 prints a link for that host that redeems (303); --port another port and a malformed --host exit 2, minting nothing",
      viaIp.status === 0 && ipLaunch?.status === 303 && wrongPort.status === 2 && /listens on port/.test(wrongPort.stderr) &&
        badHost.status === 2 && fs.readFileSync(path.join(stateDir, "api-launch.json"), "utf8") === launchBefore,
      `${viaIp.status} ${ipLaunch?.status} ${wrongPort.status} ${badHost.status}`);
    const shell = await request(port, "GET", "/", { cookie: `${tokenCookieName(port)}=${tokenIn(launched.setCookie)}` });
    check("enforce shell: the launch cookie loads the app shell, and the load refreshes it",
      shell.status === 200 && /<script/i.test(shell.body) && tokenIn(shell.setCookie) === current, `${shell.status}`);

    // Old peers: two terminals whose entries lose tokenEnv (one with an agent
    // invocation), made here so no earlier signal shaped their agent state. A
    // terminal whose daemon is gone respawns at restore and stops being one.
    const third = await harness.createTerminal();
    await harness.stop();
    const INVOCATION = "rv_probeOldPeerInvocation1";
    editRegistry(stateDir, {
      [third.id]: (entry) => delete entry.tokenEnv,
      [second.id]: (entry) => {
        delete entry.tokenEnv;
        entry.agentInvocationToken = INVOCATION;
      },
    });
    await harness.start(ENFORCE);
    const auth2 = { [API_TOKEN_HEADER]: tokenNow() };
    const ring2 = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
    check("enforce, a second boot: no flip (the previous token kept as old, enforceSince unchanged)",
      ring2.tokens.length === 2 && ring2.enforceSince === file.enforceSince && !/ring=fresh/.test(harness.logs().split("[boot] modules loaded").at(-1)));
    const peer = await request(port, "POST", signalUrl(third.id), json, "{}");
    const peerMatch = await request(port, "POST", signalUrl(second.id, `&invocation=${INVOCATION}`), json, "{}");
    const peerWrong = await request(port, "POST", signalUrl(second.id, "&invocation=rv_someoneElse"), json, "{}");
    const peerNone = await request(port, "POST", signalUrl(second.id), json, "{}");
    const unknownPeer = await request(port, "POST", signalUrl("00000000-0000-4000-8000-00000000abcd"), json, "{}");
    check("grace, a server: an old peer signals without the header; with an invocation token only a matching invocation= passes; an unknown terminal is refused",
      peer.status !== 401 && peerMatch.status !== 401 && peerWrong.status === 401 && peerNone.status === 401 && unknownPeer.status === 401,
      `${peer.status} ${peerMatch.status} ${peerWrong.status} ${peerNone.status} ${unknownPeer.status}`);
    const card = await oldPeersCard(port, auth2);
    check("grace, a server: the api-auth-old-peers card names the two terminals still to respawn, until the grace's date",
      card?.state !== "resolved-upstream" && /^2 terminals predate the API token$/.test(card?.title || "") && /until \d{4}-\d{2}-\d{2}/.test(card?.body || ""),
      JSON.stringify(card && { title: card.title, body: card.body, state: card.state }));

    // After the grace: enforceSince 15 days back (the file stays in enforce mode).
    await harness.stop();
    const aged = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8"));
    fs.writeFileSync(path.join(stateDir, "api-token.json"), JSON.stringify({ ...aged, enforceSince: Date.now() - 15 * DAY }));
    await harness.start(ENFORCE);
    const auth3 = { [API_TOKEN_HEADER]: tokenNow() };
    const afterGrace = await request(port, "POST", signalUrl(third.id), json, "{}");
    const lateSpool = path.join(root, "late-spool", "signal-spool");
    fs.mkdirSync(lateSpool, { recursive: true });
    execFileSync(signalPost, [`http://127.0.0.1:${port}${signalUrl(third.id)}`], {
      input: "{}", env: { ...process.env, SCRIPTORIUM_API_TOKEN_HEADER: "", REPORT_VIEWER_SIGNAL_SPOOL_DIR: lateSpool },
    });
    const ended = await oldPeersCard(port, auth3);
    check("after the grace: the old peer's header-less signal is refused, and rv-signal-post spools it for the next boot",
      afterGrace.status === 401 && fs.readdirSync(lateSpool).some((name) => name.endsWith(".spool")), `${afterGrace.status} ${fs.readdirSync(lateSpool).join()}`);
    check("after the grace: the card says the grace has ended", /grace has ended/.test(ended?.body || ""), ended?.body);

    // Respawned (closed) old peers clear the card at the next refresh (a boot).
    for (const id of [third.id, second.id]) await request(port, "DELETE", `/api/terminals/${id}`, auth3);
    await harness.restart(ENFORCE);
    const cleared = await oldPeersCard(port, { [API_TOKEN_HEADER]: tokenNow() });
    check("the card clears once no old peer is left", !cleared || cleared.state === "resolved-upstream", JSON.stringify(cleared?.state));
    await harness.stop();

    const logs = harness.logs();
    const window = summarizeAuthLog(logs, { since });
    const refused = (cls, prefix) => window.rows.find((r) => r.kind === "refused" && r.class === cls && (!prefix || r.path === prefix))?.n ?? 0;
    check("enforce log: refusals counted per class (cli, first-contact, browser, unknown, shim, a reused launch)",
      refused("cli", "/api/config") >= 1 && refused("first-contact", "/api/config") >= 1 && refused("browser", "/api/config") >= 1 &&
        refused("unknown", "/api/config") >= 1 && refused("shim") >= 1 && refused("launch", "/") >= 2, JSON.stringify(window.rows));
    check("enforce log: a grace pass is a shim miss", window.rows.some((r) => r.kind === "miss" && r.class === "shim"), JSON.stringify(window.rows));
    const tokens = JSON.parse(fs.readFileSync(path.join(stateDir, "api-token.json"), "utf8")).tokens.map((t) => t.value);
    check("enforce log: no token, launch nonce or launch query ever appears",
      ![...tokens, reportToken, nonce, expired].some((t) => t && logs.includes(t)) && !logs.includes("launch="), `${tokens.length} tokens`);
  }
} finally {
  await harness.shutdown();
}
finish("probe-api-token");
