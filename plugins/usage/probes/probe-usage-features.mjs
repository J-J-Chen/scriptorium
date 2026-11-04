// probe-usage-features.mjs — the usage plugin's per-provider features (the
// plugin's unit probe; phase 3 increment 3.9). Pure (no server, no browser, no
// real Keychain, codex or network): the manifest's enable surface and its
// guards (config.js's old claudeUsageEnabled/cursorUsageEnabled rules: an
// isolated instance reads Claude only with the fake usage URL, Cursor only with
// the fixture; codexLive has no wall); server/usage.js claudeOauthToken over a
// FAKE `security` run and a fixture credentials file (the token, every failure
// is null, the Keychain never falls back to the file); createUsage over a
// fixture usage.json (each provider's persisted numbers served only while its
// feature is on, the cost line only with anthropicAdminCost and an admin key, a stored
// cost dropped on load without one, forgetClaudeCost, a newer file read-only);
// the /api/usage cache TTL (5.27: no Claude token holds 5 minutes, a failed
// read retries at 60 s) over a stubbed token read, a loopback stand-in for the
// usage URL and a moved Date.now;
// and server/index.js register(ctx) over a fake ctx (the route, the late hook,
// the usage.claudeCost service). The manifest over the real resolver (layers,
// enableByFeature): probe-config-env; the route on a real server:
// probe-codex-usage and probe-cursor-usage.
//
// Run: node plugins/usage/probes/probe-usage-features.mjs (unit tier: the
// manifest's probes.unit)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { stateFileRow } from "../../../plugin-sdk.js";
import { claudeOauthToken, createUsage } from "../server/usage.js";
import { register } from "../server/index.js";
import manifest from "../manifest.js";

process.env.PROBE_QUIET ??= "1";

const fixtureRoot = tmpDir("usage-features", { reap: true });
// The Codex rollouts are read under the home (codexDefaultSessionsDir): an
// empty one, so the persisted numbers are all a read can serve.
const savedHome = process.env.HOME;
process.env.HOME = path.join(fixtureRoot, "home");
fs.mkdirSync(process.env.HOME, { recursive: true });

// --- the manifest ---------------------------------------------------------------

const features = manifest.features || {};
check("manifest: off by default, on by its own row or a provider's (enableByFeature)",
  manifest.id === "usage" && manifest.defaultEnabled === false && manifest.enableByFeature === true &&
    manifest.settingsKey === "integrations.usage.enabled");
check("manifest: one feature per provider; the Codex rollouts and the cost line default on, the account reads off",
  JSON.stringify(Object.keys(features).sort()) === JSON.stringify(["anthropicAdminCost", "claudeOauth", "codex", "codexLive", "cursor"]) &&
    features.codex.default === true && features.anthropicAdminCost.default === true &&
    ["claudeOauth", "codexLive", "cursor"].every((name) => features[name].default === false));
check("manifest: each account read keeps its Phase 0 row and its =1 alias",
  features.claudeOauth.settingsKey === "integrations.claudeUsage.enabled" &&
    features.claudeOauth.enableAliases?.[0]?.env === "REPORT_VIEWER_CLAUDE_USAGE" &&
    features.codexLive.settingsKey === "integrations.codexLiveUsage.enabled" &&
    features.codexLive.enableAliases?.[0]?.env === "REPORT_VIEWER_CODEX_LIVE_USAGE" &&
    features.cursor.settingsKey === "integrations.cursorUsage.enabled" &&
    features.cursor.enableAliases?.[0]?.env === "REPORT_VIEWER_CURSOR_USAGE" &&
    ["claudeOauth", "codexLive", "cursor"].every((name) => features[name].enableAliases[0].when === "1"));
check("manifest: usage.json keeps its STATE_DIR path, /api/usage is the plugin's",
  JSON.stringify(manifest.stateFiles) === JSON.stringify(["usage.json"]) &&
    JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/usage"]));

const guardCtx = (isPrimary, rows = {}) => ({ isPrimary, config: { value: (key) => rows[key] } });
const URL_ROW = { "integrations.claudeUsage.url": "http://127.0.0.1:9/usage" };
const FIXTURE_ROW = { "integrations.cursorUsage.fixture": "/tmp/fx-cursor.json" };
for (const [name, seamRow, seam, otherRow] of [
  ["claudeOauth", URL_ROW, "REPORT_VIEWER_CLAUDE_USAGE_URL", FIXTURE_ROW],
  ["cursor", FIXTURE_ROW, "REPORT_VIEWER_CURSOR_USAGE_FIXTURE", URL_ROW],
]) {
  const guard = features[name].guard;
  const refused = guard(guardCtx(false));
  check(`guard ${name}: the primary reads with no seam; an isolated instance only with ${seam}`,
    guard(guardCtx(true)).ok === true && guard(guardCtx(false, seamRow)).ok === true &&
      refused.ok === false && refused.reason.includes(seam),
    JSON.stringify(refused));
  check(`guard ${name}: the other provider's seam never lets it run, nor a blank one`,
    guard(guardCtx(false, otherRow)).ok === false &&
      guard(guardCtx(false, Object.fromEntries(Object.keys(seamRow).map((key) => [key, ""])))).ok === false);
}
check("guard: codexLive, codex and anthropicAdminCost have none (bootProbeServer blanks the live Codex flag)",
  ["codexLive", "codex", "anthropicAdminCost"].every((name) => features[name].guard === undefined));

// --- claudeOauthToken -------------------------------------------------------------

const credentials = (token) => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "fixture-refresh" } });
{
  const runs = [];
  const reads = [];
  const run = async (file, args, options) => {
    runs.push({ file, args, options });
    return { stdout: credentials("fixture-keychain-token") };
  };
  const readFile = async (file) => {
    reads.push(file);
    return credentials("fixture-file-token");
  };
  const token = await claudeOauthToken({ keychain: true, credentialsFile: "/fx/.credentials.json", run, readFile });
  check("claudeOauthToken: the Keychain item's token, read with `security find-generic-password -w` (a timeout set)",
    token === "fixture-keychain-token" && runs.length === 1 && runs[0].file === "security" &&
      JSON.stringify(runs[0].args) === JSON.stringify(["find-generic-password", "-s", "Claude Code-credentials", "-w"]) &&
      runs[0].options?.timeout > 0 && reads.length === 0,
    JSON.stringify({ token, runs, reads }));
  const failed = await claudeOauthToken({
    keychain: true, credentialsFile: "/fx/.credentials.json", readFile,
    run: async () => { throw new Error("security: item not found"); },
  });
  check("claudeOauthToken: a failed Keychain read is null, never the credentials file", failed === null && reads.length === 0);
  const noToken = await claudeOauthToken({ keychain: true, credentialsFile: "", run: async () => ({ stdout: "{}" }) });
  const notJson = await claudeOauthToken({ keychain: true, credentialsFile: "", run: async () => ({ stdout: "not json" }) });
  check("claudeOauthToken: a Keychain item with no token, or not JSON, is null", noToken === null && notJson === null);
  // `absent` (5.27): only a credential really not there answers it; any other
  // failure stays null, so the usage read retries it at 60 s.
  const ABSENT = Symbol("absent");
  const keychainWith = (outcome) => claudeOauthToken({
    keychain: true, credentialsFile: "", absent: ABSENT,
    run: async () => {
      if (outcome.stdout !== undefined) return outcome;
      throw Object.assign(new Error("security failed"), outcome);
    },
  });
  const notFound = await keychainWith({ code: 44 });
  const tokenless = await keychainWith({ stdout: "{}" });
  check("claudeOauthToken: `security` exit 44 (no item) or an item with no token answers `absent`",
    notFound === ABSENT && tokenless === ABSENT, String(notFound?.toString()) + " " + String(tokenless?.toString()));
  const locked = await keychainWith({ code: 36 });
  const timedOut = await keychainWith({ killed: true, signal: "SIGTERM", code: null });
  const garbled = await keychainWith({ stdout: "not json" });
  check("claudeOauthToken: a locked Keychain (exit 36), the timeout or an unparsable item stays null with `absent` set",
    locked === null && timedOut === null && garbled === null, JSON.stringify([locked, timedOut, garbled].map(String)));
}
{
  const dir = path.join(fixtureRoot, "claude-config");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ".credentials.json");
  let ran = false;
  const run = async () => {
    ran = true;
    return { stdout: credentials("never") };
  };
  fs.writeFileSync(file, credentials("fixture-file-token"));
  const token = await claudeOauthToken({ keychain: false, credentialsFile: file, run });
  check("claudeOauthToken: without the Keychain, the credentials file's token (no `security` run)",
    token === "fixture-file-token" && ran === false, String(token));
  fs.writeFileSync(file, "{ not json");
  const bad = await claudeOauthToken({ keychain: false, credentialsFile: file, run });
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: {} }));
  const empty = await claudeOauthToken({ keychain: false, credentialsFile: file, run });
  const missing = await claudeOauthToken({ keychain: false, credentialsFile: path.join(dir, "absent.json"), run });
  check("claudeOauthToken: a missing, unreadable or tokenless credentials file is null",
    bad === null && empty === null && missing === null && ran === false);
  const ABSENT = Symbol("absent");
  const absentFile = await claudeOauthToken({ keychain: false, credentialsFile: path.join(dir, "absent.json"), run, absent: ABSENT });
  const tokenlessFile = await claudeOauthToken({ keychain: false, credentialsFile: file, run, absent: ABSENT });
  fs.writeFileSync(file, "{ half-writ");
  const halfWritten = await claudeOauthToken({ keychain: false, credentialsFile: file, run, absent: ABSENT });
  const unreadable = await claudeOauthToken({ keychain: false, credentialsFile: dir, run, absent: ABSENT });
  check("claudeOauthToken: no credentials file (ENOENT) or no token in it answers `absent`; a half-written or unreadable one stays null",
    absentFile === ABSENT && tokenlessFile === ABSENT && halfWritten === null && unreadable === null,
    JSON.stringify([absentFile, tokenlessFile, halfWritten, unreadable].map(String)));
}

// --- createUsage over a fixture usage.json -----------------------------------------

const VERSION = stateFileRow("usage").version;
const now = new Date();
const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
const later = new Date(now.getTime() + 3 * 60 * 60_000).toISOString();
const window = (pct) => ({ fiveHour: { pct, resetsAt: later }, weekly: { pct: pct + 1, resetsAt: later } });
const COST = { total: 42.5, workspace: 7.25, currency: "USD", month };
const seeded = (extra = {}) => ({
  version: VERSION, claude: window(11), codex: window(21), cursor: window(31), claudeCost: COST, ...extra,
});
const OFF = Object.freeze({ claudeOauth: false, codex: false, codexLive: false, cursor: false, anthropicAdminCost: false });
const ROWS = {
  // A closed port: a cost read with a key fails at once and the persisted line is served.
  "usage.costApiBase": "http://127.0.0.1:9",
  "usage.codex.rolloutTrustMs": 600_000,
  "usage.codex.liveTtlMs": 600_000,
};
const secretsWith = (adminKey) => ({ get: (name) => (name === "anthropic.adminKey" ? adminKey : "") });
let caseIndex = 0;
const harness = ({ features = OFF, adminKey = "", file = seeded(), rows = ROWS, claudeToken } = {}) => {
  const dir = path.join(fixtureRoot, `state-${(caseIndex += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, "usage.json");
  if (file) fs.writeFileSync(statePath, JSON.stringify(file));
  const problems = [];
  const usage = createUsage({
    statePath, backupDir: path.join(dir, "backups"), onProblem: (problem) => problems.push(problem),
    readRow: (key) => rows[key], secrets: secretsWith(adminKey), features, codexPath: "", terminalPath: "/usr/bin:/bin",
    keychain: false, claudeToken,
    execFileImpl: async () => { throw new Error("the cursor reader must not run here"); },
  });
  const get = async () => {
    let body;
    await usage.route({}, { json: (payload) => { body = payload; } });
    return body;
  };
  const disk = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  return { usage, get, disk, statePath, problems };
};

{
  const { get, disk } = harness();
  const body = await get();
  check("createUsage: every feature off serves no provider, a persisted last-good included",
    body.claude === null && body.codex === null && body.cursor === null, JSON.stringify(body));
  check("createUsage: no admin key drops the stored cost line on load (a Disconnect while the plugin was off); the rest stays",
    disk().claudeCost === null && disk().claude?.fiveHour?.pct === 11 && disk().cursor?.fiveHour?.pct === 31 &&
      disk().version === VERSION,
    JSON.stringify(disk()));
}
{
  const { get } = harness({ features: { ...OFF, codex: true, anthropicAdminCost: true } });
  const body = await get();
  check("createUsage: codex on (no rollout, no binary) serves its persisted numbers; Claude and Cursor stay null",
    body.codex?.fiveHour?.pct === 21 && body.codex?.weekly?.pct === 22 && body.claude === null && body.cursor === null,
    JSON.stringify(body));
}
{
  const { get } = harness({ features: { ...OFF, claudeOauth: false, anthropicAdminCost: true }, adminKey: "fixture-admin-key" });
  const body = await get();
  check("createUsage: with an admin key the cost line shows while claudeOauth is off (no windows)",
    body.claude?.cost?.total === 42.5 && body.claude.fiveHour === null && body.claude.weekly === null,
    JSON.stringify(body));
}
{
  const { usage, get, disk } = harness({ features: { ...OFF, anthropicAdminCost: false }, adminKey: "fixture-admin-key" });
  const body = await get();
  check("createUsage: anthropicAdminCost off serves no cost line even with a key (and keeps it on disk)",
    body.claude === null && disk().claudeCost?.total === 42.5, JSON.stringify(body));
  check("forgetClaudeCost: the cost line leaves usage.json (true: written), the other providers stay",
    usage.forgetClaudeCost() === true && disk().claudeCost === null && disk().codex?.fiveHour?.pct === 21 &&
      usage.readOnly() === false,
    JSON.stringify(disk()));
}
{
  const newer = seeded({ version: VERSION + 98 });
  const { usage, disk, statePath } = harness({ features: { ...OFF, anthropicAdminCost: true }, adminKey: "fixture-admin-key", file: newer });
  const before = fs.readFileSync(statePath, "utf8");
  check("a newer usage.json is read-only: forgetClaudeCost answers false and the file is untouched",
    usage.readOnly() === true && usage.forgetClaudeCost() === false && fs.readFileSync(statePath, "utf8") === before &&
      disk().claudeCost?.total === 42.5);
}
{
  const { usage, statePath, problems } = harness({ file: null });
  fs.writeFileSync(statePath, "{ corrupt");
  usage.load();
  check("a corrupt usage.json is quarantined with a problem (the bar starts from no last-good numbers)",
    problems.length === 1 && !fs.existsSync(statePath), JSON.stringify(problems));
}

// --- the /api/usage cache TTL (5.27) -------------------------------------------------
// claudeOauth on, the token read stubbed (claudeToken: never the Keychain or a
// credentials file) and the usage URL a local server that counts hits; Date.now
// moved forward between polls, never slept out. No token (signed out: the
// read's `absent`) holds the 5-minute TTL, as the read being off does; a failed
// token read, or a token whose usage read failed, keeps the 60 s retry, and a
// good read the 5-minute TTL.
{
  let hits = 0;
  let answerOk = false;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(answerOk ? 200 : 500, { "content-type": "application/json" });
    res.end(answerOk ? JSON.stringify({ five_hour: { utilization: 12, resets_at: later }, seven_day: { utilization: 34, resets_at: later } }) : "{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rows = { ...ROWS, "integrations.claudeUsage.url": `http://127.0.0.1:${server.address().port}/usage` };
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    // "absent": the read's `absent` (signed out); null: a failed token read.
    let token = "absent";
    let tokenReads = 0;
    const claudeToken = async ({ absent }) => {
      tokenReads += 1;
      return token === "absent" ? absent : token;
    };
    const { get } = harness({ features: { ...OFF, claudeOauth: true }, file: null, rows, claudeToken });
    const first = await get();
    offset = 90_000;
    await get();
    check("TTL: no Claude token (signed out) holds the 5-minute TTL: a poll 90 s later reads nothing (was the 60 s retry)",
      first.claude === null && tokenReads === 1 && hits === 0, JSON.stringify({ tokenReads, hits }));
    offset = 5 * 60_000 + 1_000;
    token = null;
    await get();
    offset += 90_000;
    await get();
    check("TTL: a failed token read (a locked Keychain) keeps the 60 s retry: 90 s later it reads the token again",
      tokenReads === 3 && hits === 0, JSON.stringify({ tokenReads, hits }));
    offset += 90_000;
    token = "fixture-token";
    await get();
    check("TTL: past the retry the token is read again (a sign-in shows up within one TTL)",
      tokenReads === 4 && hits === 1, JSON.stringify({ tokenReads, hits }));
    offset += 90_000;
    answerOk = true;
    const retried = await get();
    check("TTL: a token whose usage read failed keeps the 60 s retry: 90 s later it reads again",
      tokenReads === 5 && hits === 2 && retried.claude?.fiveHour?.pct === 12, JSON.stringify({ tokenReads, hits, claude: retried.claude }));
    offset += 90_000;
    await get();
    check("TTL: a good read holds the 5-minute TTL: 90 s later nothing is read",
      tokenReads === 5 && hits === 2, JSON.stringify({ tokenReads, hits }));
  } finally {
    Date.now = realNow;
    server.close();
  }
}

// --- register(ctx) -----------------------------------------------------------------

{
  const dir = path.join(fixtureRoot, "register");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify(seeded()));
  const routes = [];
  const hooks = [];
  const provided = new Map();
  const execCalls = [];
  const ctx = {
    features: { claudeOauth: "off", codex: "on", codexLive: "off", cursor: "unavailable", anthropicAdminCost: "on" },
    statePath: (name) => path.join(dir, name),
    services: {
      get: (name) => ({ "core.stateDir": dir, "core.stateProblems": () => {}, "core.terminalPath": "/usr/bin:/bin" })[name],
      provide: (name, value) => provided.set(name, value),
    },
    config: { value: (key) => ROWS[key] },
    secrets: secretsWith(""),
    caps: { tool: () => null, has: () => false, static: { platform: "linux" } },
    platform: { execAsync: async (...args) => { execCalls.push(args); return { stdout: "" }; } },
    router: { get: (route, handler) => routes.push({ route, handler }) },
    lifecycle: { on: (phase, fn) => hooks.push({ phase, fn }) },
  };
  register(ctx);
  check("register: GET /api/usage, a late hook and the usage.claudeCost service (forget, readOnly)",
    routes.length === 1 && routes[0].route === "/api/usage" && hooks.length === 1 && hooks[0].phase === "late" &&
      typeof provided.get("usage.claudeCost")?.forget === "function" &&
      typeof provided.get("usage.claudeCost")?.readOnly === "function" && Object.isFrozen(provided.get("usage.claudeCost")));
  hooks[0].fn();
  let body;
  await routes[0].handler({}, { json: (payload) => { body = payload; } });
  check("register: only the features the host resolved \"on\" serve (unavailable is off): codex alone here",
    body?.codex?.fiveHour?.pct === 21 && body.claude === null && body.cursor === null && execCalls.length === 0,
    JSON.stringify(body));
  check("register: the service's forget writes the plugin's usage.json at ctx.statePath",
    provided.get("usage.claudeCost").forget() === true &&
      JSON.parse(fs.readFileSync(path.join(dir, "usage.json"), "utf8")).claudeCost === null);
}

process.env.HOME = savedHome;
fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-usage-features");
