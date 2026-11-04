// The logger and the redactor (phase 4 increment 4.9). Every token below is a
// fake of the right shape, never a real credential.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { bootMark } from "../../boot-timing.js";
import { LOG_LEVELS, configureLogging, createLogger, describeError, loggingLevel } from "../../src/server/core/logger.js";
import { redactLog, redactSecrets } from "../../src/server/core/redact.js";

const NOW = new Date("2026-01-02T03:04:05.006Z");
const TS = "2026-01-02T03:04:05.006Z";

function recorder() {
  const lines = [];
  const push = (stream) => (...args) => {
    assert.equal(args.length, 1, "the logger hands the console one finished line");
    lines.push([stream, args[0]]);
  };
  return { lines, console: { log: push("out"), warn: push("warn"), error: push("error") } };
}

afterEach(() => configureLogging({ level: "info" }));

test("format: <ISO ts> <LEVEL> [tag] message, each level on the stream its console call used", () => {
  const rec = recorder();
  const log = createLogger("terminals", { console: rec.console, now: () => NOW });
  configureLogging({ level: "debug" });
  log.debug("seeded");
  log.info("ready");
  log.log("ready again");
  log.warn("slow");
  log.error("broken");
  assert.deepEqual(rec.lines, [
    ["out", `${TS} DEBUG [terminals] seeded`],
    ["out", `${TS} INFO [terminals] ready`],
    ["out", `${TS} INFO [terminals] ready again`],
    ["warn", `${TS} WARN [terminals] slow`],
    ["error", `${TS} ERROR [terminals] broken`],
  ]);
});

test("levels: info by default, configureLogging hides what is below it, raw is never hidden", () => {
  assert.deepEqual(LOG_LEVELS, ["debug", "info", "warn", "error"]);
  assert.equal(loggingLevel(), "info");
  const rec = recorder();
  const log = createLogger("t", { console: rec.console, now: () => NOW });
  log.debug("hidden at info");
  log.info("shown");
  configureLogging({ level: "warn" });
  assert.equal(loggingLevel(), "warn");
  log.info("hidden at warn");
  log.warn("shown at warn");
  configureLogging({ level: "error" });
  log.warn("hidden at error");
  log.error("shown at error");
  log.raw("[boot] listening t+1ms wall=1767323045006");
  assert.deepEqual(rec.lines.map(([, line]) => line), [
    `${TS} INFO [t] shown`,
    `${TS} WARN [t] shown at warn`,
    `${TS} ERROR [t] shown at error`,
    "[boot] listening t+1ms wall=1767323045006",
  ]);
  assert.throws(() => configureLogging({ level: "WARN" }), /unknown level "WARN"/);
  assert.throws(() => configureLogging({}), /unknown level/);
  assert.equal(loggingLevel(), "error", "a refused level changes nothing");
});

test("arguments format as console does: printf, several arguments, an Error's stack", () => {
  const rec = recorder();
  const log = createLogger("requests", { console: rec.console, now: () => NOW });
  log.warn("Unable to read request file %s:", "r1.json", "EACCES");
  log.warn("Calendar failed:", 503, { retry: true });
  const error = new Error("boom");
  log.error("handler failed:", error);
  assert.equal(rec.lines[0][1], `${TS} WARN [requests] Unable to read request file r1.json: EACCES`);
  assert.equal(rec.lines[1][1], `${TS} WARN [requests] Calendar failed: 503 { retry: true }`);
  const [first, ...frames] = rec.lines[2][1].split("\n");
  assert.equal(first, `${TS} ERROR [requests] handler failed: Error: boom`);
  assert.ok(frames.length && frames.every((frame) => /^\s+at /.test(frame)), "stack frames follow unprefixed");
});

test("a message that opens with its own tag keeps it; child() extends the tag", () => {
  const rec = recorder();
  const host = createLogger("plugins", { console: rec.console, now: () => NOW });
  host.warn("[plugin:alpha]", "hello from alpha");
  host.warn("[plugins] alpha failed:", "nope");
  host.warn("no tag of its own");
  host.child("beta").info("started");
  createLogger("", { console: rec.console, now: () => NOW }).warn("[agent-continue] 0f3e1a2b continued");
  createLogger("", { console: rec.console, now: () => NOW }).info("untagged");
  assert.deepEqual(rec.lines.map(([, line]) => line), [
    `${TS} WARN [plugin:alpha] hello from alpha`,
    `${TS} WARN [plugins] alpha failed: nope`,
    `${TS} WARN [plugins] no tag of its own`,
    `${TS} INFO [plugins:beta] started`,
    `${TS} WARN [agent-continue] 0f3e1a2b continued`,
    `${TS} INFO untagged`,
  ]);
});

test("redaction: every message and stack, with fake values of each shape", () => {
  const fakes = {
    slack: "xoxb-000000000000-FAKEFAKE",
    slackClient: "xoxc-000000000000-FAKEFAKEFAKE",
    github: "ghp_FAKEFAKEFAKEFAKEFAKE0000",
    bearer: "Authorization: Bearer FAKEFAKEFAKEFAKEFAKE",
    header: `x-scriptorium-token: ${"00ff".repeat(16)}`,
    headerUpper: `X-Scriptorium-Token:${"ab12".repeat(16)}`,
    cookie: "scriptorium_token_3911=fake",
    launch: "http://localhost:3911/?launch=fake-nonce",
    query: "wss://example.invalid/link/?ticket=00000000-fake&app=1",
    refresh: "1//0gFAKEFAKEFAKEFAKEFAKE",
    claude: "sk-ant-ort01-FAKEFAKEFAKEFAKE",
  };
  const rec = recorder();
  const log = createLogger("t", { console: rec.console, now: () => NOW });
  for (const value of Object.values(fakes)) log.warn("saw", value);
  const error = new Error(`refused with ${fakes.slack}`);
  log.error(error);
  const text = rec.lines.map(([, line]) => line).join("\n");
  for (const [name, value] of Object.entries(fakes)) {
    const secret = value.replace(/^.*?(?:: Bearer |: ?|=)/, "");
    assert.ok(!text.includes(secret), `${name} is redacted`);
  }
  assert.match(text, /x-scriptorium-token: \[redacted\]/);
  assert.match(text, /scriptorium_token_3911=\[redacted\]/);
  assert.match(text, /\?launch=\[redacted\]/);
  assert.match(text, /\?ticket=\[redacted\]&app=1/);
  assert.match(text, /ERROR \[t\] Error: refused with \[redacted\]\n\s+at /);
});

test("redactLog leaves ordinary log text alone; redactSecrets (the digest) adds its heuristics", () => {
  const plain = [
    "[features] tasks=on(default) reviewsCodexBypass=off(default) webgl=on(settings)",
    "[secrets] sources slack.appToken=store slack.userToken=none google.refreshToken=file linear.apiKey=process",
    "[requests] merged 0123456789abcdef0123456789abcdef01234567 into main",
    "mail from someone@example.invalid bounced",
    "[geom] terminal 0f3e1a2b: heal: pty 120x40 grid 118x40",
    "path /Users/someone/project/1/0deadbeefdeadbeefdeadbeef stays",
  ];
  for (const line of plain) assert.equal(redactLog(line), line);
  assert.equal(redactSecrets("mail someone@example.invalid"), "mail [email]");
  assert.equal(redactSecrets("DATABASE_PASSWORD=hunter2hunter2"), "DATABASE_PASSWORD=[redacted]");
  assert.equal(redactSecrets("sha 0123456789abcdef0123456789abcdef01234567"), "sha [hex]");
  assert.equal(redactSecrets("token xoxb-000000000000-FAKEFAKE"), "token [redacted]");
});

test("redactLog stays linear on a long line", () => {
  // `eyJ-` repeated with no dot: each `eyJ` is a JWT start that once rescanned the run.
  const long = `${"a".repeat(200_000)} ${"b-".repeat(50_000)} ${"eyJ-".repeat(50_000)}.x`;
  const started = performance.now();
  redactLog(long);
  assert.ok(performance.now() - started < 500, "400k characters redact well under a second");
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.RkFLRUZBS0VGQUtF";
  assert.equal(redactLog(`jwt-${jwt} and x-eyJ-${jwt}`), "jwt-[redacted jwt] and x-[redacted jwt]");
});

test("protocol lines pass through raw byte-identical", () => {
  const rec = recorder();
  const log = createLogger("server", { console: rec.console, now: () => NOW });
  const listen = "Scriptorium: http://localhost:3911";
  const shutdown = "[shutdown] exit=closed signal=SIGTERM at=1767323045006";
  log.raw(listen);
  bootMark("listening", { port: 3911 }, (line) => log.raw(line));
  log.raw(shutdown);
  assert.deepEqual(rec.lines.map(([stream]) => stream), ["out", "out", "out"]);
  assert.equal(rec.lines[0][1], listen);
  assert.match(rec.lines[1][1], /^\[boot\] listening t\+\d+ms wall=\d{13} port=3911$/);
  assert.equal(rec.lines[2][1], shutdown);
  // raw writes what it is given, unredacted: protocol lines carry no values.
  log.raw("[secrets] sources slack.appToken=store");
  assert.equal(rec.lines[3][1], "[secrets] sources slack.appToken=store");
  // rawWarn is the same line on stderr (the [config] warnings).
  log.rawWarn("[config] warn invalid logging.level source=process");
  assert.deepEqual(rec.lines[4], ["warn", "[config] warn invalid logging.level source=process"]);
});

test("a log call never throws", () => {
  const throwing = { log() { throw new Error("EPIPE"); }, warn() { throw new Error("EPIPE"); }, error() { throw new Error("EPIPE"); } };
  const log = createLogger("t", { console: throwing, now: () => NOW });
  assert.doesNotThrow(() => { log.info("x"); log.warn("x"); log.error("x"); log.raw("x"); log.rawWarn("x"); });
  const hostile = { [Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspect"); }, toString() { throw new Error("str"); } };
  const rec = recorder();
  assert.doesNotThrow(() => createLogger("t", { console: rec.console, now: () => NOW }).warn("odd:", hostile));
  assert.doesNotThrow(() => createLogger("t", { console: rec.console, now: () => { throw new Error("clock"); } }).warn("x"));
});

test("describeError: the stack and each cause's message, never the error's other properties", () => {
  const cause = new Error("connect timeout");
  const error = new Error("fetch failed", { cause });
  error.request = { headers: { authorization: "Bearer FAKEFAKEFAKEFAKEFAKE" } };
  const text = describeError(error);
  assert.ok(text.startsWith("Error: fetch failed\n    at "));
  assert.match(text, /\n {2}cause: Error: connect timeout$/);
  assert.ok(!text.includes("authorization") && !text.includes("FAKE"));
  assert.equal(describeError("plain string"), "plain string");
  const loop = new Error("self");
  loop.cause = loop;
  assert.ok(describeError(loop).startsWith("Error: self"));
  assert.equal(describeError(Object.create(null)), "[undescribable error]");
  assert.match(describeError(new Error("x", { cause: Object.create(null) })), /^Error: x\n[\s\S]*\n {2}cause: \[undescribable cause\]$/);
});
