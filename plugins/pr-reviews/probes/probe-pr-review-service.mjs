// Pure probe for pr-review-service.js: a real pr-review-store.js on a temp
// file, with fake GitHub (read-only by construction: no write method exists),
// fake checkout, fake terminal host and a fake clock whose timers advance it.
// No server, no real agent, no network.
//
// Covers (build_spec probes): one record per PR (reuse), cwd/purpose/launch
// directory and ownsTerminal-before-spawn, restart in place (old terminal
// closed only after the new spawn), the concurrency cap, send gating and the
// exact paste → ≥300 ms → Enter, idempotent replays, the concurrent send mutex,
// re-review suffix + add-ons, readback matched / posting-late / disagrees → ack,
// the 8 s ready debounce, asking immediately, resolve on a new turn,
// onTerminalActivity never writing input, migration of the live-shaped legacy
// fixture (idempotent, never closing a session), A9 (never dropping a PR on an
// incomplete or failed read), a transient poll failure shown only on the second
// poll in a row (a sleep restarts the count), skip, settings and cleanup; and
// (3.15) the click's userAction reaching the launch reservation, the writes and
// the resume, never from a sweep.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../../../scripts/probe-lib.mjs";
import {
  assertNotificationPartialShape, assertRunShape, assertSnapshotShape, COMMON_ERROR_CODES, ERROR_CODES,
} from "../../../scripts/fixtures/pr-reviews-contract.mjs";
import { createPrReviewService, PrReviewError, reviewComposerState } from "../server/pr-review-service.js";
import { createPrReviewStore, DEFAULT_PR_REVIEW_PROMPT } from "../server/pr-review-store.js";
import { QUEUE_TIMINGS, reReviewSuffix } from "../server/pr-review-queue.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "probe-pr-review-service-")));
const silent = { log() {}, info() {}, warn() {}, error() {} };
const ACCOUNT = { id: "1000001", login: "wren-acme", host: "github.com" };
const IDENTITY_KEY = "github.com:1000001";
const REPO = "acme/app";
const keyOf = (number) => `${REPO}#${number}`;
const sha = (letter, number) => `${letter}${number}`.padEnd(40, "0");
const iso = (ms) => new Date(ms).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ROUTE = {
  refresh: "POST /api/pr-reviews/refresh",
  settings: "PATCH /api/pr-reviews/settings",
  runs: "POST /api/pr-reviews/runs",
  getRun: "GET /api/pr-reviews/runs/:id",
  send: "POST /api/pr-reviews/runs/:id/send",
  restart: "POST /api/pr-reviews/runs/:id/restart",
  resume: "POST /api/pr-reviews/runs/:id/resume",
  restore: "POST /api/pr-reviews/runs/:id/restore",
  close: "POST /api/pr-reviews/runs/:id/close",
  ack: "POST /api/pr-reviews/runs/:id/ack",
  skip: "POST /api/pr-reviews/skip",
  ignore: "POST /api/pr-reviews/ignore",
  cleanup: "POST /api/pr-reviews/cleanup-checkouts",
};

// --- fake clock: every timer the service arms runs on it --------------------

const clock = { now: Date.parse("2026-10-01T17:00:00.000Z"), seq: 0, timers: new Map() };
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  const id = ++clock.seq;
  clock.timers.set(id, { id, at: clock.now + Math.max(0, Number(ms) || 0), fn, args });
  return { id, unref() { return this; }, ref() { return this; }, hasRef() { return false; } };
};
globalThis.clearTimeout = (handle) => {
  if (handle != null) clock.timers.delete(typeof handle === "object" ? handle.id : handle);
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(rounds = 30) { for (let i = 0; i < rounds; i++) await tick(); }
async function advance(ms) {
  const target = clock.now + ms;
  for (;;) {
    await settle();
    const due = [...clock.timers.values()].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) break;
    clock.timers.delete(due.id);
    clock.now = Math.max(clock.now, due.at);
    due.fn(...due.args);
  }
  clock.now = target;
  await settle();
}

// --- fakes -------------------------------------------------------------------

function ghError(code, message = code, extra = {}) { return Object.assign(new Error(message), { code, ...extra }); }

function pullFixture(number, extra = {}) {
  return {
    id: String(9000 + number), key: keyOf(number), repository: REPO, number, url: `https://github.com/${REPO}/pull/${number}`,
    title: `PR ${number} change`, author: { login: "kit", avatarUrl: "" }, state: "open", isDraft: false,
    headSha: sha("a", number), baseSha: sha("b", number), baseRef: "main", headRef: `kit/change-${number}`, headRepository: REPO,
    updatedAt: iso(clock.now - 3_600_000), closedAt: null, mergedAt: null, additions: 10, deletions: 2, changedFiles: 3, ...extra,
  };
}

function makeGithub() {
  const gh = {
    account: { ...ACCOUNT }, identityError: null, listError: null, pullError: null, incomplete: false,
    requested: new Set(), pulls: new Map(), reviews: new Map(), reviewsIncomplete: new Set(), reviewsErrors: new Map(), aheadBy: 2, calls: [],
    searchHidden: new Set(), // still requested (the detail lists you) but missing from the search: index lag
    searchLagging: new Set(), // no longer requested (the detail drops you) but still in the search: index lag
    requesters: new Map(), // key → the timeline's newest request for you ({login, requestedAt})
    requesterError: null,
    pullErrors: new Map(), // key → the error that PR's detail read throws
    limits: null, limitsError: null, // what rateLimit() answers (null: plenty left)
  };
  const detail = (key) => {
    const requested = gh.requested.has(key);
    return {
      ...structuredClone(gh.pulls.get(key)), requestedReviewers: requested ? [ACCOUNT.login] : [],
      requestedReviewerIds: requested ? [ACCOUNT.id] : [], requestedTeams: [], detailAt: iso(clock.now),
    };
  };
  const searchRow = (key) => ({ ...structuredClone(gh.pulls.get(key)), headSha: null, baseSha: null, headRef: "", baseRef: "" });
  gh.api = {
    async identity({ force = false } = {}) {
      gh.calls.push(["identity", force]);
      if (gh.identityError) throw gh.identityError;
      return { ...gh.account };
    },
    async listRequested({ identity } = {}) {
      gh.calls.push(["listRequested"]);
      if (gh.listError) throw gh.listError;
      const items = [...new Set([...gh.requested, ...gh.searchLagging])].filter((key) => gh.pulls.has(key) && !gh.searchHidden.has(key)).map(searchRow);
      return { identity, items, totalCount: items.length, incomplete: gh.incomplete, checkedAt: iso(clock.now) };
    },
    async getPullRequest({ repository, number }) {
      const key = `${repository}#${number}`;
      gh.calls.push(["getPullRequest", key]);
      if (gh.pullError) throw gh.pullError;
      if (gh.pullErrors.has(key)) throw gh.pullErrors.get(key);
      if (!gh.pulls.has(key)) throw ghError("github_not_found", "Not found");
      return detail(key);
    },
    async listReviews({ repository, number, viewerId = null }) {
      const key = `${repository}#${number}`;
      gh.calls.push(["listReviews", key, viewerId]);
      if (gh.reviewsErrors.has(key)) throw gh.reviewsErrors.get(key);
      // Like the real module, inline-comment counts reach only the named viewer's reviews.
      const items = structuredClone(gh.reviews.get(key) || []);
      for (const review of items) if (viewerId == null || String(review.user?.id) !== String(viewerId)) delete review.inlineComments;
      return { items, incomplete: gh.reviewsIncomplete.has(key) };
    },
    async compareCommits({ repository, base, head }) {
      gh.calls.push(["compareCommits", `${repository}@${base}...${head}`]);
      return { base, head, aheadBy: gh.aheadBy, status: "ahead" };
    },
    async rateLimit() {
      gh.calls.push(["rateLimit"]);
      if (gh.limitsError) throw gh.limitsError;
      return structuredClone(gh.limits ?? {
        core: { remaining: 4000, resetAt: iso(clock.now + 3_600_000) }, search: { remaining: 30, resetAt: iso(clock.now + 60_000) },
      });
    },
    async reviewRequester({ repository, number }) {
      const key = `${repository}#${number}`;
      gh.calls.push(["reviewRequester", key]);
      if (gh.requesterError) throw gh.requesterError;
      return gh.requesters.get(key) ?? { login: "kit", requestedAt: iso(clock.now - 7_200_000) };
    },
  };
  gh.add = (number, extra = {}, { requested = true } = {}) => {
    gh.pulls.set(keyOf(number), pullFixture(number, extra));
    if (requested) gh.requested.add(keyOf(number));
    if (requested) gh.requesters.set(keyOf(number), { login: "kit", requestedAt: iso(clock.now - 7_200_000) });
  };
  // The author requests you (again) now: the timeline gains the request and
  // the PR's updatedAt moves, as on GitHub.
  gh.rerequest = (number, login = "kit") => {
    gh.requested.add(keyOf(number));
    gh.requesters.set(keyOf(number), { login, requestedAt: iso(clock.now) });
    gh.update(number, {});
  };
  gh.update = (number, patch) => gh.pulls.set(keyOf(number), { ...gh.pulls.get(keyOf(number)), updatedAt: iso(clock.now), ...patch });
  gh.review = (number, state, extra = {}) => {
    const list = gh.reviews.get(keyOf(number)) || [];
    list.push({
      id: 50_000 + list.length + number, user: { id: ACCOUNT.id, login: ACCOUNT.login, type: "User" }, state,
      submittedAt: iso(clock.now), commitId: gh.pulls.get(keyOf(number)).headSha, bodyLength: state === "APPROVED" ? 0 : 42, ...extra,
    });
    gh.reviews.set(keyOf(number), list);
  };
  return gh;
}

function makeHost() {
  const host = {
    sessions: new Map(), spawns: [], writes: [], closes: [], resumes: [], events: [], hibernations: [], restores: [], refuseHibernate: false,
    screen: { bracketedPaste: true, composer: "empty", footerBusy: false }, acceptInput: true,
    failSpawn: false, onSpawn: null, onWrite: null, resumeResult: { ok: true },
  };
  host.add = (id, extra = {}) => {
    const session = {
      id, cwd: extra.cwd || root, purpose: null, activity: { state: null }, busyEvidenceAt: null, idleEvidenceAt: null,
      waitingAt: null, codexForeground: true, agentSessionId: null, canResume: false, closed: false, exitedAt: null, ...extra,
    };
    host.sessions.set(id, session);
    return session;
  };
  host.createTerminalSession = async (opts) => {
    host.spawns.push(structuredClone(opts));
    host.events.push(["spawn", opts.id]);
    if (host.onSpawn) await host.onSpawn(opts);
    if (host.failSpawn) throw host.failSpawn instanceof Error ? host.failSpawn : new Error("spawn failed");
    return host.add(opts.id, { cwd: opts.cwd, purpose: opts.purpose });
  };
  host.closeTerminalSession = async (id) => {
    host.closes.push(id);
    host.events.push(["close", id]);
    const session = host.sessions.get(id);
    if (!session) return false;
    session.closed = true;
    session.exitedAt = clock.now;
    host.sessions.delete(id);
    return true;
  };
  host.getTerminal = (id) => host.sessions.get(id);
  host.writeTerminalInput = (session, data, userAction) => {
    host.writes.push({ id: session?.id, data, at: clock.now, userAction });
    host.onWrite?.(session, data);
    return host.acceptInput;
  };
  host.readTerminalScreen = async () => (host.screen ? { ...host.screen } : null);
  host.terminalReviewState = (session) => {
    if (!session) {
      return { alive: false, exited: true, hibernated: false, activityState: null, codexForeground: false, shellAtPrompt: false, agentSessionId: null,
        busyEvidenceAt: null, idleEvidenceAt: null, waitingAt: null, inputAt: null, canResume: false, sendInFlight: false };
    }
    const hibernated = !session.closed && !session.exitedAt && Boolean(session.hibernatedAt);
    const alive = !session.closed && !session.exitedAt && !hibernated;
    return {
      alive, exited: Boolean(session.exitedAt), hibernated, activityState: session.activity?.state ?? null,
      codexForeground: alive ? session.codexForeground : false, shellAtPrompt: Boolean(session.canResume),
      agentSessionId: session.agentSessionId, busyEvidenceAt: session.busyEvidenceAt, idleEvidenceAt: session.idleEvidenceAt,
      waitingAt: session.waitingAt, inputAt: session.inputAt ?? null, canResume: alive && Boolean(session.canResume), sendInFlight: false,
    };
  };
  // Like server.js's review wrappers over terminal-host's hibernate/wake; a
  // session with foregroundJob set has a shell job holding its tty.
  host.vets = [];
  host.canHibernateTerminal = async (id) => {
    host.vets.push(id);
    const session = host.sessions.get(id);
    return Boolean(session) && !session.foregroundJob;
  };
  host.hibernateTerminal = async (id) => {
    host.hibernations.push(id);
    host.events.push(["hibernate", id]);
    const session = host.sessions.get(id);
    if (!session || session.closed || session.exitedAt || session.hibernatedAt || host.refuseHibernate) return false;
    session.hibernatedAt = clock.now;
    session.activity = { state: null };
    return true;
  };
  host.restoreTerminal = (id) => {
    host.restores.push(id);
    host.events.push(["restore", id]);
    const session = host.sessions.get(id);
    if (!session || session.closed || session.exitedAt || !session.hibernatedAt) return false;
    session.hibernatedAt = null;
    return true;
  };
  host.resumeAgentInTerminal = async (session, userAction) => {
    host.resumes.push(session?.id);
    host.resumeActions = [...(host.resumeActions || []), userAction];
    return host.resumeResult;
  };
  host.listLiveCwds = () => new Set([...host.sessions.values()].map((session) => session.cwd));
  return host;
}

// Mirrors agent-activity.js: evidence stamps land BEFORE the activity edge.
function activity(h, terminalId, state) {
  const session = h.host.sessions.get(terminalId);
  const previous = session.activity?.state ?? null;
  if (state === "running") session.busyEvidenceAt = clock.now;
  if (state === "waiting") session.waitingAt = clock.now;
  if (state === "finished") session.idleEvidenceAt = Math.max(clock.now, (session.busyEvidenceAt ?? 0) + 1);
  session.activity = { state };
  const before = h.host.writes.length;
  h.service.onTerminalActivity(session, state, previous);
  if (h.host.writes.length !== before) h.activityWrites += h.host.writes.length - before;
}

function harness({ enabled = true, legacy = null, sessions = [], refreshMs = 3_600_000, setup, codexPermission, reserveLaunchId } = {}) {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const repoDir = path.join(dir, "APP");
  fs.mkdirSync(repoDir);
  const launchDirectory = path.join(dir, "launches");
  const filePath = path.join(dir, "pr-reviews.json");
  if (legacy) fs.writeFileSync(filePath, JSON.stringify(legacy(repoDir)));
  const store = createPrReviewStore({ filePath, defaultRepositories: [{ repository: REPO, path: repoDir }], log: silent });
  const gh = makeGithub();
  const host = makeHost();
  for (const [id, extra] of sessions) host.add(id, extra);
  const notify = {
    upserts: [], resolves: [],
    upsert(partial) { this.upserts.push(structuredClone(partial)); },
    resolve(id, reason) { this.resolves.push([id, reason]); },
  };
  const cleanupCalls = { list: [], remove: [] };
  const checkout = {
    async repositoryDir(repositoryPath, repository) {
      if (repository !== REPO || repositoryPath !== repoDir) {
        throw Object.assign(new Error(`Set the local checkout for ${repository} in Review settings.`), { code: "repository_unmapped" });
      }
      return repoDir;
    },
    async listLegacyCheckouts(input) {
      cleanupCalls.list.push(input);
      return { candidates: [], inUse: [], skipped: [], totalBytes: 0, staleLaunchFiles: 0 };
    },
    async removeLegacyCheckouts(input) {
      cleanupCalls.remove.push(input);
      return { removed: [], skipped: [], freedBytes: 0, removedLaunchFiles: 2 };
    },
  };
  const h = { dir, repoDir, launchDirectory, filePath, store, gh, host, notify, cleanupCalls, activityWrites: 0, logs: [] };
  setup?.(h);
  const build = () => createPrReviewService({
    enabled, store: h.store, github: gh.api, checkout, launchDirectory, checkoutRoots: [path.join(dir, "checkouts")],
    createTerminalSession: host.createTerminalSession, closeTerminalSession: host.closeTerminalSession, getTerminal: host.getTerminal,
    writeTerminalInput: host.writeTerminalInput, readTerminalScreen: host.readTerminalScreen,
    terminalReviewState: host.terminalReviewState, resumeAgentInTerminal: host.resumeAgentInTerminal, listLiveCwds: host.listLiveCwds,
    canHibernateTerminal: host.canHibernateTerminal, hibernateTerminal: host.hibernateTerminal, restoreTerminal: host.restoreTerminal,
    notify, getDndState: () => ({ enabled: false, epoch: "boot-1", revision: 3, suppressedThrough: null }),
    resolveAgentSettings: async () => ({ model: "fixture-model", modelSource: "config", effort: "ultra", effortSource: "config" }),
    assertPathAllowed: (value) => {
      const resolved = path.resolve(value);
      if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error("Path outside allowed roots");
      return resolved;
    },
    now: () => clock.now, log: { ...silent, info: (message) => h.logs.push(String(message)) }, refreshMs,
    ...(codexPermission === undefined ? {} : { codexPermission }),
    ...(reserveLaunchId === undefined ? {} : { reserveLaunchId }),
  });
  h.service = build();
  // A server restart: the old service stops, a fresh store reads the same file
  // and a fresh service (empty memory caches) starts over the same terminals.
  h.reboot = () => {
    h.service.stop();
    h.store = createPrReviewStore({ filePath, defaultRepositories: [{ repository: REPO, path: repoDir }], log: silent });
    h.service = build();
    return h.service;
  };
  return h;
}

// A forced poll (past the 3 s refresh floor).
async function poll(h) {
  await advance(3_100);
  const pending = h.service.refresh({ force: true });
  await settle();
  return pending;
}

async function attempt(fn) {
  try { return { value: await fn() }; } catch (error) { return { error }; }
}

// Asserts a PrReviewError whose code is one the route documents, with the HTTP
// status the contract assigns it.
function checkError(name, result, route, code) {
  const error = result.error;
  const status = ERROR_CODES[route]?.[code] ?? COMMON_ERROR_CODES[code];
  const ok = error instanceof PrReviewError && error.code === code && error.status === status && typeof error.message === "string" && error.message.length > 0;
  check(name, ok, ok ? "" : error ? `${error.status} ${error.code}: ${error.message}` : `resolved ${JSON.stringify(result.value)?.slice(0, 160)}`);
  return error;
}

function shapeOk(fn) {
  try { fn(); return ""; } catch (error) { return error.message; }
}

// Run a send while the fake clock moves (the paste gap and confirm window are timers).
async function sendDriven(h, id, body, stepMs = 100, maxMs = 10_000) {
  let done = false;
  const pending = h.service.sendRun(id, body).finally(() => { done = true; });
  pending.catch(() => {}); // observed below; never an unhandled rejection meanwhile
  for (let elapsed = 0; elapsed < maxMs && !done; elapsed += stepMs) {
    await settle();
    if (done) break;
    await advance(stepMs);
  }
  return pending;
}

// Launch a review and drive it to a finished turn (toast: past the 8 s settle).
async function readyRun(x, number, { toast = true } = {}) {
  const run = (await x.service.startRun({ repository: REPO, number, clientRequestId: rid() })).body.run;
  await advance(1_000);
  activity(x, run.terminalId, "running");
  await advance(5_000);
  activity(x, run.terminalId, "finished");
  if (toast) await advance(8_100);
  return run;
}

const findCard = (snapshot, number) => snapshot.cards.find((card) => card.key === keyOf(number)) || null;
const eq = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual));
const runOf = (h, id) => h.service.getRun(id).run;
let requestSeq = 0;
const rid = (label = "req") => `${label}-${++requestSeq}`;

async function section(name, fn) {
  try { await fn(); } catch (error) { check(`${name}: completed without throwing`, false, error?.stack || String(error)); }
}

try {
  // --- disabled ----------------------------------------------------------------
  await section("disabled", async () => {
    const h = harness({ enabled: false });
    const snapshot = h.service.snapshot();
    check("disabled: snapshot conforms to the contract", !shapeOk(() => assertSnapshotShape(snapshot)), shapeOk(() => assertSnapshotShape(snapshot)));
    check("disabled: enabled false, no identity, nothing listed, not loading",
      snapshot.enabled === false && snapshot.identity === null && snapshot.cards.length === 0 && snapshot.loading === false && snapshot.connected === false);
    checkError("disabled: refresh answers 503 disabled", await attempt(() => h.service.refresh({ force: true })), ROUTE.refresh, "disabled");
    checkError("disabled: startRun answers 503 disabled", await attempt(() => h.service.startRun({ repository: REPO, number: 1, clientRequestId: "x" })), ROUTE.runs, "disabled");
    checkError("disabled: settings answer 503 disabled", await attempt(() => h.service.updateSettings({ prompt: "x" })), ROUTE.settings, "disabled");
    const started = h.service.start();
    check("disabled: start() returns the migration result synchronously", started && typeof started.then !== "function" && Array.isArray(started.reviewTerminalIds));
    check("disabled: no GitHub call is ever made", h.gh.calls.length === 0);
    h.service.stop();
  });

  // --- the composer classifier over readFrame() frames --------------------------
  await section("composer", async () => {
    // One cursor row as readFrame() reads it: a blank cell is " ", the cells
    // from dimFrom on are dim (the empty composer's placeholder).
    const frame = (text, { cursorCol = 2, dimFrom = Infinity } = {}) => ({
      rows: [{ cells: [...text.padEnd(40)].map((chars, x) => ({ chars, dim: x >= dimFrom })) }],
      cursorRow: 0, cursorCol,
    });
    const cases = [
      ["an Ultra-effort empty composer (» + dim placeholder)", frame("» Ask Codex to do anything", { dimFrom: 2 }), "empty"],
      ["an Ultra-effort bare composer", frame("» "), "empty"],
      ["an Ultra-effort composer with a draft", frame("» fix the null check", { cursorCol: 20 }), "text"],
      ["a default-effort empty composer (› + dim placeholder)", frame("› Ask Codex to do anything", { dimFrom: 2 }), "empty"],
      ["a default-effort composer with a draft", frame("› hello", { cursorCol: 7 }), "text"],
      ["an older build's ▌ gutter", frame("▌ "), "empty"],
      ["shell mode with nothing typed (a verdict would run as a command)", frame("! "), "text"],
      ["shell mode with a command", frame("! ls", { cursorCol: 4 }), "text"],
      ["a dim marker (input disabled: Codex shutting down)", frame("› Shutting down...", { cursorCol: 18, dimFrom: 0 }), "unknown"],
      ["a dim Ultra marker", frame("» Ask Codex to do anything", { dimFrom: 0 }), "unknown"],
      ["a boxed composer (the closing border is chrome)", frame("│ » │", { cursorCol: 4 }), "empty"],
      ["a boxed composer with a draft", frame("│ » hi │", { cursorCol: 6 }), "text"],
      ["Claude's ❯ prompt is not Codex's composer", frame("❯ "), "unknown"],
      ["a cursor on an output row", frame("• Working (4s • esc to interrupt)", { cursorCol: 0 }), "unknown"],
      ["a marker right of the cursor", frame("   » ", { cursorCol: 1 }), "unknown"],
      ["no frame", null, "unknown"],
      ["no row at the cursor", { rows: [], cursorRow: 0, cursorCol: 0 }, "unknown"],
    ];
    for (const [name, input, want] of cases) {
      const got = reviewComposerState(input);
      check(`composer: ${name} reads ${want}`, got === want, got);
    }
  });

  // --- Codex's launch permission (phase 0 increment 0.10) ----------------------
  // The server decides it (config.js REVIEWS_CODEX_BYPASS -> server.js); the
  // service's own default is the sandbox, and the agent summary tells the truth.
  await section("codex permission", async () => {
    // A full harness, so only the permission guard can throw.
    check("codex permission: only bypass or sandbox is accepted",
      ["yolo", "full", "", null, true].every((codexPermission) => {
        try { harness({ codexPermission }).service.stop(); return false; } catch (error) { return /codexPermission must be bypass or sandbox/.test(error.message); }
      }));
    const owner = harness({ codexPermission: "bypass" });
    const agent = owner.service.snapshot().agent;
    check("codex permission: bypass reports full access with no approval prompts",
      agent.access === "full" && agent.approvals === "never" && !shapeOk(() => assertSnapshotShape(owner.service.snapshot())), JSON.stringify(agent));
    owner.service.stop();
    // Claude and Cursor get no permission flag, so a sandboxed server's summary
    // never claims a sandbox for them.
    const other = harness({ codexPermission: "sandbox" });
    const labels = [];
    for (const provider of ["claude", "cursor"]) {
      other.store.updateSettings({ provider });
      const snapshot = other.service.snapshot();
      labels.push({ provider: snapshot.agent.provider, access: snapshot.agent.access, approvals: snapshot.agent.approvals, problem: shapeOk(() => assertSnapshotShape(snapshot)) || null });
    }
    check("codex permission: a sandboxed server keeps Claude's and Cursor's label (no sandbox claimed)",
      JSON.stringify(labels) === JSON.stringify(["claude", "cursor"].map((provider) => ({ provider, access: "full", approvals: "never", problem: null }))),
      JSON.stringify(labels));
    other.service.stop();
  });

  // --- the main lifecycle ------------------------------------------------------
  // The default service: Codex launches sandboxed.
  const h = harness();
  for (const number of [12794, 12795, 12796, 12797, 12799]) h.gh.add(number);
  h.gh.add(12798, { isDraft: true });
  h.gh.add(12770, {}, { requested: false });

  await section("boot", async () => {
    const loading = h.service.snapshot();
    check("boot: before start the snapshot is loading with no identity", loading.loading === true && loading.identity === null && !shapeOk(() => assertSnapshotShape(loading)));
    const result = h.service.start();
    check("boot: start() returns {reviewTerminalIds} synchronously", result && typeof result.then !== "function" && JSON.stringify(result) === JSON.stringify({ reviewTerminalIds: [] }));
    await settle();
    const snapshot = h.service.snapshot();
    const problem = shapeOk(() => assertSnapshotShape(snapshot));
    check("boot: the first poll's snapshot conforms to the contract", !problem, problem);
    check("boot: identity, connected, not loading", snapshot.connected && snapshot.identity?.id === ACCOUNT.id && snapshot.identity?.login === ACCOUNT.login && !snapshot.loading && !snapshot.stale && snapshot.error === null);
    check("boot: requested PRs are cards; an unrequested one is not", findCard(snapshot, 12794)?.section === "needYou" && findCard(snapshot, 12798)?.section === "waitingOnAuthor" && !findCard(snapshot, 12770));
    check("boot: dnd fields come from getDndState", snapshot.dnd === false && snapshot.dndEpoch === "boot-1" && snapshot.dndRevision === 3 && snapshot.dndSuppressedThrough === null);
    check("boot: agent summary shows the effective model/effort and the sandbox (workspace-write, on-request approvals)",
      snapshot.agent.model === "fixture-model" && snapshot.agent.effort === "ultra" && snapshot.agent.access === "workspace-write" && snapshot.agent.approvals === "on-request" && snapshot.agent.folderLabel === "APP");
    check("boot: settings expose exactly the contract fields", JSON.stringify(Object.keys(snapshot.settings)) === JSON.stringify(["provider", "model", "effort", "prompt", "repositories"]));
    check("boot: tracked entries carry requester and detail bookkeeping",
      h.store.getTracked(IDENTITY_KEY)[keyOf(12794)]?.requestedBy === "kit" && Boolean(h.store.getTracked(IDENTITY_KEY)[keyOf(12794)]?.detailAt));
  });

  let A = null; // 12794
  let B = null; // 12795
  let C = null; // 12796
  let D = null; // 12797
  await section("launch", async () => {
    checkError("launch: a missing clientRequestId is invalid-request", await attempt(() => h.service.startRun({ repository: REPO, number: 12794 })), ROUTE.runs, "invalid-request");
    checkError("launch: an unknown field is invalid-request", await attempt(() => h.service.startRun({ repository: REPO, number: 12794, clientRequestId: rid(), extra: 1 })), ROUTE.runs, "invalid-request");
    checkError("launch: an unknown add-on is invalid-request", await attempt(() => h.service.startRun({ repository: REPO, number: 12794, clientRequestId: rid(), addOnIds: ["nope"] })), ROUTE.runs, "invalid-request");
    checkError("launch: an untracked PR is 404 not-tracked", await attempt(() => h.service.startRun({ repository: REPO, number: 12770, clientRequestId: rid() })), ROUTE.runs, "not-tracked");

    let ownedAtSpawn = null;
    let duringSpawn = null;
    h.host.onSpawn = (opts) => {
      ownedAtSpawn = h.service.ownsTerminal(opts.id);
      duringSpawn = h.service.snapshot().cards.find((card) => card.number === 12794)?.run || null;
    };
    const first = await h.service.startRun({ repository: REPO, number: 12794, clientRequestId: "launch-a", addOnIds: ["linear"] });
    h.host.onSpawn = null;
    A = first.body.run;
    const spawn = h.host.spawns.at(-1);
    check("launch: 202 {run, reused:false}", first.status === 202 && first.body.reused === false && Object.keys(first.body).sort().join() === "reused,run");
    const problem = shapeOk(() => assertRunShape(A));
    check("launch: the run conforms to the contract", !problem, problem);
    check("launch: ownsTerminal(id) is true before createTerminalSession runs", ownedAtSpawn === true);
    check("launch: spawn cwd is the mapped repository folder with purpose review",
      spawn.cwd === h.repoDir && spawn.purpose === "review" && spawn.id === A.terminalId && UUID.test(spawn.id));
    check("launch: the launch descriptor goes to the launch directory, never the repo (A1)",
      spawn.initialAgentLaunch.directory === h.launchDirectory && !spawn.initialAgentLaunch.directory.startsWith(h.repoDir) &&
      fs.readdirSync(h.repoDir).every((name) => !/\.json(\.claimed)?$/.test(name)));
    check("launch: the prompt names the PR URL and the chosen add-on",
      spawn.initialAgentLaunch.prompt === `${DEFAULT_PR_REVIEW_PROMPT.replace("{PR URL}", `https://github.com/${REPO}/pull/12794`)}\n\ncompare to the Linear ticket` &&
      spawn.initialAgentLaunch.provider === "codex");
    check("launch: the descriptor carries the server's Codex permission (sandbox by default)",
      spawn.initialAgentLaunch.codexPermission === "sandbox", JSON.stringify(spawn.initialAgentLaunch.codexPermission));
    check("launch: a new run is launching", A.state === "launching" && A.live === true && A.sendBlockedReason === "not-started");
    check("launch: a snapshot taken while the terminal is still spawning reads launching, never an ended session",
      duringSpawn?.state === "launching" && duringSpawn.live === true && duringSpawn.sendBlockedReason === "not-started",
      JSON.stringify(duringSpawn && { state: duringSpawn.state, live: duringSpawn.live, reason: duringSpawn.sendBlockedReason }));

    const replay = await h.service.startRun({ repository: REPO, number: 12794, clientRequestId: "launch-a", addOnIds: ["linear"] });
    check("launch: the same clientRequestId replays 202 without a second spawn", replay.status === 202 && replay.body.run.id === A.id && h.host.spawns.length === 1);
    checkError("launch: the same clientRequestId with a different body is invalid-request",
      await attempt(() => h.service.startRun({ repository: REPO, number: 12794, clientRequestId: "launch-a" })), ROUTE.runs, "invalid-request");
    const reused = await h.service.startRun({ repository: REPO, number: 12794, clientRequestId: rid() });
    check("launch: a live session is reused (200 reused:true, one record per PR)",
      reused.status === 200 && reused.body.reused === true && reused.body.run.id === A.id && h.host.spawns.length === 1 &&
      h.store.listRunsByPr(IDENTITY_KEY)[keyOf(12794)].length === 1);

    B = (await h.service.startRun({ repository: REPO, number: 12795, clientRequestId: rid() })).body.run;
    C = (await h.service.startRun({ repository: REPO, number: 12796, clientRequestId: rid() })).body.run;
    D = (await h.service.startRun({ repository: REPO, number: 12797, clientRequestId: rid() })).body.run;
    const limited = checkError("launch: a fifth active run is 409 concurrency-limit",
      await attempt(() => h.service.startRun({ repository: REPO, number: 12799, clientRequestId: rid() })), ROUTE.runs, "concurrency-limit");
    check("launch: concurrency-limit carries limit 4", limited?.extra?.limit === 4);
    check("launch: the snapshot counts 4 active runs", h.service.snapshot().concurrency.active === 4 && h.service.snapshot().concurrency.limit === 4);

    h.gh.account = { id: "777", login: "someone-else", host: "github.com" };
    checkError("launch: a different gh account is 409 identity-changed", await attempt(() => h.service.startRun({ repository: REPO, number: 12799, clientRequestId: rid() })), ROUTE.runs, "identity-changed");
    h.gh.account = { ...ACCOUNT };
    h.gh.identityError = ghError("github_auth_required", "gh auth login required");
    checkError("launch: a signed-out gh is 409 not-connected", await attempt(() => h.service.startRun({ repository: REPO, number: 12799, clientRequestId: rid() })), ROUTE.runs, "not-connected");
    h.gh.identityError = null;
  });

  await section("activity and notifications", async () => {
    await advance(1_000);
    activity(h, A.terminalId, "running");
    let view = runOf(h, A.id);
    check("activity: busy evidence confirms the turn (reviewing)", view.state === "reviewing" && h.store.getRun(A.id).turns[0].confirmedAt !== null);
    check("activity: a running edge resolves the run's notification as superseded", h.notify.resolves.some(([id, reason]) => id === A.id && reason === "superseded"));
    checkError("send: a reviewing run is 409 mid-turn", await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "mid-turn");

    await advance(60_000);
    activity(h, A.terminalId, "finished");
    await advance(7_900);
    check("notify: no ready toast before the 8 s debounce", h.notify.upserts.length === 0);
    await advance(200);
    const ready = h.notify.upserts.filter((partial) => partial.localId === A.id);
    check("notify: one review-ready after the 8 s debounce", ready.length === 1 && ready[0].type === "review-ready" && ready[0].title === "Review ready · #12794");
    const problem = ready[0] ? shapeOk(() => assertNotificationPartialShape(ready[0])) : "missing";
    check("notify: the ready partial conforms to the contract", !problem, problem);
    check("notify: ts is the turn end, raw names the run and terminal",
      ready[0]?.ts === h.host.sessions.get(A.terminalId).idleEvidenceAt && ready[0]?.raw.terminalId === A.terminalId && ready[0]?.deepLink === `#open=reviews:${A.id}`);
    check("notify: notifiedTurnSeq/notifiedTs persist", h.store.getRun(A.id).notifiedTurnSeq === 1 && h.store.getRun(A.id).notifiedTs === ready[0]?.ts);
    activity(h, A.terminalId, "finished");
    await advance(9_000);
    check("notify: a repeated finished edge does not toast again", h.notify.upserts.filter((partial) => partial.localId === A.id).length === 1);
    view = runOf(h, A.id);
    check("activity: the finished, notified run is ready and sendable", view.state === "ready" && view.canSend === true && view.turnEndedAt !== null);

    // B: finished then running again inside 8 s → no toast; then asking.
    activity(h, B.terminalId, "running");
    await advance(5_000);
    activity(h, B.terminalId, "finished");
    await advance(3_000);
    activity(h, B.terminalId, "running");
    await advance(10_000);
    check("notify: running again inside 8 s cancels the ready toast", !h.notify.upserts.some((partial) => partial.localId === B.id));
    activity(h, B.terminalId, "waiting");
    const asking = h.notify.upserts.filter((partial) => partial.localId === B.id);
    check("notify: waiting toasts review-asking immediately with ts = waitingAt",
      asking.length === 1 && asking[0].type === "review-asking" && asking[0].ts === h.host.sessions.get(B.terminalId).waitingAt &&
      asking[0].title === "Codex is asking · #12795" && !shapeOk(() => assertNotificationPartialShape(asking[0])));
    checkError("send: an asking run is 409 asking", await attempt(() => h.service.sendRun(B.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "asking");
    const partials = h.service.notificationPartials();
    check("notify: notificationPartials lists ready A and asking B with the live ts",
      partials.length === 2 && partials.some((p) => p.localId === A.id && p.type === "review-ready" && p.ts === ready[0]?.ts) &&
      partials.some((p) => p.localId === B.id && p.type === "review-asking" && p.ts === asking[0]?.ts) &&
      partials.every((p) => !shapeOk(() => assertNotificationPartialShape(p))));
    const firstDir = path.join(h.dir, "first-mapping");
    fs.mkdirSync(firstDir, { recursive: true });
    await h.service.updateSettings({ repositories: [{ repository: "acme/analytics", path: firstDir }, { repository: REPO, path: h.repoDir }] });
    const named = h.service.notificationPartials().find((p) => p.localId === A.id);
    check("notify: a PR outside the first mapping names its repository in the title",
      named?.title === "Review ready · app #12794" && !shapeOk(() => assertNotificationPartialShape(named)), named?.title);
    await h.service.updateSettings({ repositories: [{ repository: REPO, path: h.repoDir }] });
    check("hard rule: onTerminalActivity never wrote terminal input", h.activityWrites === 0 && h.host.writes.length === 0);
  });

  await section("send", async () => {
    h.host.screen = null;
    checkError("send: an unreadable screen is 409 screen-unknown", await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "screen-unknown");
    h.host.screen = { bracketedPaste: false, composer: "empty", footerBusy: false };
    checkError("send: bracketed paste off is 409 paste-mode-off", await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "paste-mode-off");
    h.host.screen = { bracketedPaste: true, composer: "text", footerBusy: false };
    checkError("send: a typed draft is 409 unsent-text", await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "unsent-text");
    // 3.22: an unrecognized input box is refused, never typed into silently.
    h.host.screen = { bracketedPaste: true, composer: "unknown", footerBusy: false };
    h.logs.length = 0;
    const unknown = checkError("send: an unrecognized composer is 409 composer-unknown",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "composer-unknown");
    check("send: composer-unknown carries the Send again / Send anyway copy",
      unknown?.message === "Couldn't recognize Codex's input box. Check the session, then Send again, or Send anyway.", unknown?.message);
    check("send: each send logs the composer state it read",
      h.logs.length === 1 && / send approve on acme\/app#12794: composer unknown$/u.test(h.logs[0]), JSON.stringify(h.logs));
    h.host.screen = { bracketedPaste: true, composer: "maybe", footerBusy: false };
    checkError("send: any composer reading but empty or text is composer-unknown",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "composer-unknown");
    h.host.screen = { bracketedPaste: true, composer: "unknown", footerBusy: false };
    checkError("send: Approve anyway (force:true) never passes an unrecognized composer",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: true, clientRequestId: rid() })), ROUTE.send, "composer-unknown");
    checkError('send: force:"head-moved" never passes it either',
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: "head-moved", clientRequestId: rid() })), ROUTE.send, "composer-unknown");
    h.host.screen = { bracketedPaste: true, composer: "text", footerBusy: false };
    checkError("send: Send anyway never passes a typed draft",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: "composer", clientRequestId: rid() })), ROUTE.send, "unsent-text");
    h.host.screen = { bracketedPaste: false, composer: "unknown", footerBusy: false };
    checkError("send: … nor paste mode off",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: "composer", clientRequestId: rid() })), ROUTE.send, "paste-mode-off");
    h.host.screen = null;
    checkError("send: … nor an unreadable screen",
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: ["head-moved", "composer"], clientRequestId: rid() })), ROUTE.send, "screen-unknown");
    for (const force of ["maybe", 1, [], ["composer", "draft"], [true], {}]) {
      checkError(`send: force ${JSON.stringify(force)} is invalid-request`,
        await attempt(() => h.service.sendRun(A.id, { kind: "approve", force, clientRequestId: rid() })), ROUTE.send, "invalid-request");
    }
    h.host.screen = { bracketedPaste: true, composer: "empty", footerBusy: false };
    checkError("send: an unknown kind is invalid-request", await attempt(() => h.service.sendRun(A.id, { kind: "merge", clientRequestId: rid() })), ROUTE.send, "invalid-request");
    checkError("send: add-ons on a verdict are invalid-request", await attempt(() => h.service.sendRun(A.id, { kind: "approve", addOnIds: ["light"], clientRequestId: rid() })), ROUTE.send, "invalid-request");
    checkError("send: an unknown run is 404 not-found", await attempt(() => h.service.sendRun("review_00000000-0000-4000-8000-000000000000", { kind: "approve", clientRequestId: rid() })), ROUTE.send, "not-found");
    check("send: no gated send wrote anything", h.host.writes.length === 0);

    const phrase = h.store.getPreferences().verdictPhrases.approve;
    let sendDone = false;
    const pending = h.service.sendRun(A.id, { kind: "approve", clientRequestId: "send-a-1" }).finally(() => { sendDone = true; });
    await settle();
    check("send: the phrase is pasted first, bracketed, with nothing else",
      h.host.writes.length === 1 && h.host.writes[0].data === `\x1b[200~${phrase}\x1b[201~` && h.host.writes[0].id === A.terminalId);
    checkError("send: a concurrent send is 409 send-in-progress (A5)",
      await attempt(() => h.service.sendRun(A.id, { kind: "postFindings", clientRequestId: rid() })), ROUTE.send, "send-in-progress");
    checkError("restart: a send in flight blocks restart with send-in-progress",
      await attempt(() => h.service.restartRun(A.id, { clientRequestId: rid() })), ROUTE.restart, "send-in-progress");
    await advance(299);
    check("send: Enter has not been written before 300 ms", h.host.writes.length === 1 && !sendDone);
    await advance(1);
    const result = await pending;
    check("send: Enter follows as its own write ≥300 ms later",
      h.host.writes.length === 2 && h.host.writes[1].data === "\r" && h.host.writes[1].at - h.host.writes[0].at >= 300);
    check("send: 202 {run} with the send pending and the verdict posting",
      result.status === 202 && Object.keys(result.body).join() === "run" && result.body.run.sendPending === true &&
      result.body.run.verdict?.kind === "approve" && result.body.run.verdict.readback.status === "posting" && !shapeOk(() => assertRunShape(result.body.run)));
    check("send: a verdict turn resolves the ready toast", h.notify.resolves.filter(([id]) => id === A.id).length >= 2);
    const replay = await h.service.sendRun(A.id, { kind: "approve", clientRequestId: "send-a-1" });
    check("send: the same clientRequestId replays 202 without writing again", replay.status === 202 && h.host.writes.length === 2);

    await advance(500);
    activity(h, A.terminalId, "running");
    await advance(300);
    const stored = h.store.getRun(A.id);
    check("send: busy evidence newer than the send confirms the verdict turn",
      stored.turns.at(-1).kind === "verdict" && stored.turns.at(-1).confirmedAt !== null && stored.sendWarning === null && runOf(h, A.id).sendPending === false);
    activity(h, A.terminalId, "finished");
    await advance(9_000);
    check("notify: a verdict turn never toasts review-ready", h.notify.upserts.filter((partial) => partial.localId === A.id).length === 1);
    check("send: a posting verdict blocks the next send with posting", runOf(h, A.id).sendBlockedReason === "posting");
    checkError("send: while posting the send answers 409 posting", await attempt(() => h.service.sendRun(A.id, { kind: "postFindings", clientRequestId: rid() })), ROUTE.send, "posting");

    h.gh.review(12794, "APPROVED");
    await advance(15_000);
    const matched = runOf(h, A.id);
    check("readback: an APPROVED review after the send matches", matched.verdict?.readback.status === "matched" && matched.verdict.readback.review?.state === "APPROVED" && matched.state === "matched");
    checkError("ack: a matched verdict is 409 not-ackable", await attempt(() => h.service.ackRun(A.id, { clientRequestId: rid() })), ROUTE.ack, "not-ackable");

    // Re-review after the head moved: suffix + add-on; verdict → history.
    const oldHead = sha("a", 12794);
    const newHead = sha("c", 12794);
    h.gh.update(12794, { headSha: newHead });
    await poll(h);
    const moved = runOf(h, A.id);
    check("re-review: the moved head is visible on the run", moved.headMoved === true && moved.approveBlockedReason === "head-moved");
    checkError("send: approve on a moved head is 409 head-moved", await attempt(() => h.service.sendRun(A.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "head-moved");
    h.host.screen = { bracketedPaste: true, composer: "unknown", footerBusy: false };
    checkError('send: Send anyway (force:"composer") never passes a moved head',
      await attempt(() => h.service.sendRun(A.id, { kind: "approve", force: "composer", clientRequestId: rid() })), ROUTE.send, "head-moved");
    h.host.screen = { bracketedPaste: true, composer: "empty", footerBusy: false };
    const writesBefore = h.host.writes.length;
    const reReview = await sendDriven(h, A.id, { kind: "reReview", addOnIds: ["light"], clientRequestId: rid() });
    const expected = `${h.store.getPreferences().verdictPhrases.reReview}${reReviewSuffix(oldHead, newHead, 2)} light touch`;
    check("re-review: the pasted phrase carries the suffix and the add-on",
      h.host.writes[writesBefore]?.data === `\x1b[200~${expected}\x1b[201~` && h.host.writes[writesBefore + 1]?.data === "\r");
    const afterReReview = h.store.getRun(A.id);
    check("re-review: the verdict moves to history; the turn carries the new head, reviewedSha waits for pickup (A13)",
      reReview.status === 202 && afterReReview.verdict === null && afterReReview.verdictHistory.at(-1)?.kind === "approve" &&
      afterReReview.reviewedSha === oldHead && afterReReview.turns.at(-1).kind === "reReview" && afterReReview.turns.at(-1).headSha === newHead &&
      afterReReview.turns.at(-1).previousReviewedSha === oldHead && runOf(h, A.id).reviewedSha === oldHead, `${afterReReview.reviewedSha}`);
    check("send: no warning inside the 6 s confirm window", runOf(h, A.id).sendWarning === null);
    await advance(6_000);
    check("send: without evidence the send warns after 6 s", runOf(h, A.id).sendWarning === "Codex didn't pick it up — check the session");
    activity(h, A.terminalId, "running");
    check("re-review: the running edge confirms the turn and advances reviewedSha to the new head",
      h.store.getRun(A.id).reviewedSha === newHead && h.store.getRun(A.id).headSha === newHead && runOf(h, A.id).reviewedSha === newHead && !runOf(h, A.id).headMoved);
    await advance(30_000);
    activity(h, A.terminalId, "finished");
    await advance(8_100);
    const reReady = h.notify.upserts.filter((partial) => partial.localId === A.id);
    check("notify: a finished re-review toasts once more", reReady.length === 2 && reReady[1].type === "review-ready");
    check("send: the warning clears once the turn is confirmed", runOf(h, A.id).sendWarning === null && runOf(h, A.id).state === "ready");

    h.host.acceptInput = false;
    checkError("send: a refused write is 503 input-rejected", await attempt(() => sendDriven(h, A.id, { kind: "postFindings", clientRequestId: rid() })), ROUTE.send, "input-rejected");
    h.host.acceptInput = true;
    const forced = h.host.writes.length;
    h.gh.update(12794, { headSha: sha("d", 12794) });
    await poll(h);
    const forceId = rid();
    const force = await sendDriven(h, A.id, { kind: "approve", force: true, clientRequestId: forceId });
    check("send: force approves despite a moved head", force.status === 202 && h.host.writes.length >= forced + 2 && h.store.getRun(A.id).verdict?.kind === "approve");
    check("send: force:true keeps its pre-3.22 fingerprint (a replay across the upgrade still matches)",
      h.store.getRun(A.id).clientRequests.find((record) => record.id === forceId)?.fingerprint === JSON.stringify(["send", ["approve", true, []]]));
  });

  await section("posting-late, disagrees, ack", async () => {
    activity(h, C.terminalId, "running");
    await advance(1_000);
    activity(h, C.terminalId, "finished");
    await advance(8_100);
    // Send anyway (3.22): the user's click passes an unrecognized composer.
    h.host.screen = { bracketedPaste: true, composer: "unknown", footerBusy: false };
    h.logs.length = 0;
    const anywayAt = h.host.writes.length;
    const anyway = await sendDriven(h, C.id, { kind: "postFindings", force: "composer", clientRequestId: rid() });
    h.host.screen = { bracketedPaste: true, composer: "empty", footerBusy: false };
    check('send: Send anyway (force:"composer") pastes the phrase and presses Enter past an unrecognized composer',
      anyway.status === 202 && h.host.writes[anywayAt]?.data === `\x1b[200~${h.store.getPreferences().verdictPhrases.postFindings}\x1b[201~` &&
        h.host.writes[anywayAt + 1]?.data === "\r" && h.host.writes.length === anywayAt + 2 && h.store.getRun(C.id).verdict?.kind === "postFindings");
    check("send: the forced send logs the composer it overrode",
      h.logs.some((line) => / send postFindings on acme\/app#12796: composer unknown \(Send anyway\)$/u.test(line)), JSON.stringify(h.logs));
    activity(h, C.terminalId, "running");
    await advance(1_000);
    activity(h, C.terminalId, "finished");
    await advance(300_000);
    check("readback: no review after 5 minutes is posting-late", runOf(h, C.id).verdict?.readback.status === "posting-late" && runOf(h, C.id).state === "posting-late");
    h.gh.review(12796, "CHANGES_REQUESTED");
    await advance(70_000); // the next poll piggybacks the readback
    await poll(h);
    const disagrees = runOf(h, C.id);
    check("readback: CHANGES_REQUESTED against postFindings is disagrees", disagrees.verdict?.readback.status === "disagrees" && disagrees.state === "disagrees");
    const acked = await h.service.ackRun(C.id, { clientRequestId: "ack-c" });
    check("ack: 200 {run} with the readback acked (no GitHub write)",
      acked.status === 200 && acked.body.run.verdict.readback.status === "acked" && !shapeOk(() => assertRunShape(acked.body.run)));
    const ackReplay = await h.service.ackRun(C.id, { clientRequestId: "ack-c" });
    check("ack: a replayed ack answers the same", ackReplay.status === 200);
    checkError("ack: a second ack is 409 not-ackable", await attempt(() => h.service.ackRun(C.id, { clientRequestId: rid() })), ROUTE.ack, "not-ackable");
  });

  await section("restart", async () => {
    const before = h.store.getRun(A.id);
    const oldTerminal = before.terminalId;
    let oldAliveAtSpawn = null;
    h.host.onSpawn = () => { oldAliveAtSpawn = h.host.sessions.has(oldTerminal); };
    const restarted = await h.service.restartRun(A.id, { clientRequestId: "restart-a" });
    h.host.onSpawn = null;
    const after = h.store.getRun(A.id);
    check("restart: 202 {run} keeps the run id with a new terminal",
      restarted.status === 202 && restarted.body.run.id === A.id && after.terminalId !== oldTerminal && UUID.test(after.terminalId) && !shapeOk(() => assertRunShape(restarted.body.run)));
    check("restart: the old terminal joins previousTerminalIds and stays owned",
      after.previousTerminalIds.includes(oldTerminal) && h.service.ownsTerminal(oldTerminal) && h.service.ownsTerminal(after.terminalId));
    const spawnAt = h.host.events.findIndex(([kind, id]) => kind === "spawn" && id === after.terminalId);
    const closeAt = h.host.events.findIndex(([kind, id]) => kind === "close" && id === oldTerminal);
    check("restart: the old terminal is closed only after the new spawn resolved", oldAliveAtSpawn === true && closeAt > spawnAt && spawnAt >= 0);
    check("restart: a fresh review turn on the current head, verdict moved to history",
      after.turns.at(-1).kind === "review" && after.verdict === null && after.reviewedSha === sha("d", 12794) && after.verdictHistory.at(-1)?.kind === "approve");
    check("restart: the spawn uses the mapped repo folder", h.host.spawns.at(-1).cwd === h.repoDir && h.host.spawns.at(-1).purpose === "review");
    const replay = await h.service.restartRun(A.id, { clientRequestId: "restart-a" });
    check("restart: a replayed restart does not spawn again", replay.status === 202 && h.host.spawns.filter((spawn) => spawn.id === after.terminalId).length === 1);
  });

  await section("resume", async () => {
    checkError("resume: a live Codex is 409 not-resumable", await attempt(() => h.service.resumeRun(D.id, { clientRequestId: rid() })), ROUTE.resume, "not-resumable");
    const session = h.host.sessions.get(D.terminalId);
    activity(h, D.terminalId, "running");
    await advance(1_000);
    activity(h, D.terminalId, "finished");
    Object.assign(session, { codexForeground: false, agentSessionId: "019a0000-0000-7000-8000-000000000000", canResume: true });
    h.service.snapshot(); // first observation starts the absence clock
    await advance(10_500);
    const exited = runOf(h, D.id);
    check("resume: Codex gone for 10 s is codex-exited and resumable", exited.state === "codex-exited" && exited.exited?.canResume === true);
    h.host.resumeResult = { ok: false, code: "shell-not-ready" };
    checkError("resume: a busy shell is 409 shell-not-ready", await attempt(() => h.service.resumeRun(D.id, { clientRequestId: rid() })), ROUTE.resume, "shell-not-ready");
    h.host.resumeResult = { ok: false, code: "input-rejected" };
    checkError("resume: a refused write is 503 input-rejected", await attempt(() => h.service.resumeRun(D.id, { clientRequestId: rid() })), ROUTE.resume, "input-rejected");
    h.host.resumeResult = { ok: true };
    const resumed = await h.service.resumeRun(D.id, { clientRequestId: rid() });
    check("resume: 202 {run} after the host typed the resume command", resumed.status === 202 && h.host.resumes.length === 3 && !shapeOk(() => assertRunShape(resumed.body.run)));
  });

  await section("close", async () => {
    const terminalId = h.store.getRun(D.id).terminalId;
    const closed = await h.service.closeRun(D.id, { clientRequestId: "close-d" });
    check("close: 200 {run} closed; the pty is killed, the record kept",
      closed.status === 200 && closed.body.run.state === "closed" && !h.host.sessions.has(terminalId) && h.store.getRun(D.id)?.phase === "closed");
    check("close: the run's notification resolves as cleared", h.notify.resolves.some(([id, reason]) => id === D.id && reason === "cleared"));
    const replay = await h.service.closeRun(D.id, { clientRequestId: "close-d" });
    check("close: a replayed close answers 200", replay.status === 200 && replay.body.run.state === "closed");
    checkError("close: an unknown run is 404 not-found", await attempt(() => h.service.closeRun("review_00000000-0000-4000-8000-000000000001", { clientRequestId: rid() })), ROUTE.close, "not-found");
    checkError("getRun: an unknown run is 404 not-found", await attempt(() => h.service.getRun("nope")), ROUTE.getRun, "not-found");
    const relaunched = await h.service.startRun({ repository: REPO, number: 12797, clientRequestId: rid() });
    check("close: launching a closed run's PR restarts the same record (202)",
      relaunched.status === 202 && relaunched.body.run.id === D.id && h.store.getRun(D.id).phase === "active" && h.store.listRunsByPr(IDENTITY_KEY)[keyOf(12797)].length === 1);
  });

  await section("skip", async () => {
    checkError("skip: a malformed key is invalid-request", await attempt(() => h.service.skip({ key: "nope", clientRequestId: rid() })), ROUTE.skip, "invalid-request");
    checkError("skip: an untracked PR is 404 not-tracked", await attempt(() => h.service.skip({ key: keyOf(12770), clientRequestId: rid() })), ROUTE.skip, "not-tracked");
    checkError("skip: a needYou card is 409 not-skippable", await attempt(() => h.service.skip({ key: keyOf(12799), clientRequestId: rid() })), ROUTE.skip, "not-skippable");
    const snapshot = await h.service.skip({ key: keyOf(12798), clientRequestId: "skip-draft" });
    check("skip: a waiting-on-author draft is skipped and the snapshot returned",
      !findCard(snapshot, 12798) && !shapeOk(() => assertSnapshotShape(snapshot)) && Boolean(h.store.getSkipped(IDENTITY_KEY)[keyOf(12798)]));
    const replay = await h.service.skip({ key: keyOf(12798), clientRequestId: "skip-draft" });
    check("skip: a replayed skip answers the snapshot", !findCard(replay, 12798));
    // Approved on GitHub: it sits in APPROVED, never WAITING ON AUTHOR, and skips the same way.
    h.gh.add(12830);
    await poll(h);
    h.gh.review(12830, "APPROVED");
    h.gh.requested.delete(keyOf(12830));
    await poll(h);
    await poll(h);
    const approved = findCard(h.service.snapshot(), 12830);
    check("skip: a PR you approved sits in approved", approved?.section === "approved" && approved.tag.kind === "approved", JSON.stringify(approved && [approved.section, approved.tag.kind]));
    const skippedApproved = await h.service.skip({ key: keyOf(12830), clientRequestId: rid() });
    check("skip: an approved card is skippable too", !findCard(skippedApproved, 12830) && Boolean(h.store.getSkipped(IDENTITY_KEY)[keyOf(12830)]));
  });

  await section("settings", async () => {
    const updated = await h.service.updateSettings({ prompt: "Review {PR URL} carefully", verdictPhrases: { approve: "lgtm, approve it" } });
    check("settings: a valid patch returns the snapshot with the new prompt and phrase",
      updated.settings.prompt === "Review {PR URL} carefully" && updated.preferences.verdictPhrases.approve === "lgtm, approve it" && !shapeOk(() => assertSnapshotShape(updated)));
    let error = checkError("settings: an unknown key is 400 invalid-settings", await attempt(() => h.service.updateSettings({ colour: "blue" })), ROUTE.settings, "invalid-settings");
    check("settings: invalid-settings names the field", error?.extra?.field === "colour");
    error = checkError("settings: an unsupported effort is invalid-settings", await attempt(() => h.service.updateSettings({ effort: "turbo" })), ROUTE.settings, "invalid-settings");
    check("settings: …with field effort", error?.extra?.field === "effort");
    error = checkError("settings: a folder outside the allowed roots is invalid-settings",
      await attempt(() => h.service.updateSettings({ repositories: [{ repository: REPO, path: "/etc" }] })), ROUTE.settings, "invalid-settings");
    check("settings: …with field repositories.0.path", error?.extra?.field === "repositories.0.path");
    error = checkError("settings: a phrase with a newline is invalid-settings",
      await attempt(() => h.service.updateSettings({ verdictPhrases: { approve: "two\nlines" } })), ROUTE.settings, "invalid-settings");
    check("settings: …naming the phrase", typeof error?.extra?.field === "string" && error.extra.field.startsWith("verdictPhrases"));
    error = checkError("settings: a bad prompt in a mixed patch is invalid-settings",
      await attempt(() => h.service.updateSettings({ prompt: "", verdictPhrases: { approve: "changed again" } })), ROUTE.settings, "invalid-settings");
    check("settings: a failed mixed patch rolls the preferences back", h.store.getPreferences().verdictPhrases.approve === "lgtm, approve it" && error?.extra?.field === "prompt");
    checkError("settings: a non-object patch is invalid-request", await attempt(() => h.service.updateSettings([])), ROUTE.settings, "invalid-request");
  });

  await section("unmapped repository", async () => {
    const other = path.join(h.dir, "elsewhere");
    fs.mkdirSync(other);
    await h.service.updateSettings({ repositories: [{ repository: REPO, path: other }] });
    const error = checkError("launch: an unmapped repository folder is 409 repository-unmapped",
      await attempt(() => h.service.startRun({ repository: REPO, number: 12799, clientRequestId: rid() })), ROUTE.runs, "repository-unmapped");
    check("launch: …with the checkout's friendly message", error?.message === `Set the local checkout for ${REPO} in Review settings.`);
    checkError("restart: an unmapped repository is 409 repository-unmapped", await attempt(() => h.service.restartRun(B.id, { clientRequestId: rid() })), ROUTE.restart, "repository-unmapped");
    await h.service.updateSettings({ repositories: [{ repository: REPO, path: h.repoDir }] });
  });

  await section("polling A9", async () => {
    h.gh.requested.delete(keyOf(12799));
    h.gh.incomplete = true;
    await poll(h);
    await poll(h);
    check("A9: an incomplete search never counts a PR absent", (h.store.getTracked(IDENTITY_KEY)[keyOf(12799)]?.absentPolls ?? -1) === 0 && Boolean(findCard(h.service.snapshot(), 12799)));
    h.gh.incomplete = false;
    h.gh.listError = ghError("github_unavailable", "GitHub didn't answer.");
    await poll(h);
    let snapshot = h.service.snapshot();
    check("A9: a failed poll keeps every card, stale with the error",
      snapshot.stale === true && snapshot.error?.code === "github_unavailable" && Boolean(findCard(snapshot, 12799)) && !shapeOk(() => assertSnapshotShape(snapshot)));
    h.gh.listError = ghError("github_auth_required", "Run gh auth login.");
    await poll(h);
    snapshot = h.service.snapshot();
    check("A9: signed-out gh keeps identity and cards, connected false",
      snapshot.connected === false && snapshot.identity?.id === ACCOUNT.id && snapshot.error?.code === "github_auth_required" && snapshot.cards.length > 0 && !shapeOk(() => assertSnapshotShape(snapshot)));
    checkError("restart: a signed-out gh is 409 not-connected", await attempt(() => h.service.restartRun(B.id, { clientRequestId: rid() })), ROUTE.restart, "not-connected");
    h.gh.listError = null;
    await poll(h);
    const once = h.store.getTracked(IDENTITY_KEY)[keyOf(12799)];
    check("A9: one complete poll without it counts it absent but keeps the card",
      once?.absentPolls === 1 && findCard(h.service.snapshot(), 12799)?.requested === false);
    await poll(h);
    check("A9: a second complete absence plus a fresh detail without the viewer drops it",
      !h.store.getTracked(IDENTITY_KEY)[keyOf(12799)] && !findCard(h.service.snapshot(), 12799));
  });

  await section("cleanup", async () => {
    const list = await h.service.listCleanup();
    const input = h.cleanupCalls.list.at(-1);
    check("cleanup: listing passes runs, roots, live cwds, launch dir and protected ids",
      Array.isArray(list.candidates) && input.runs.length === h.store.listRuns().length && input.roots[0] === path.join(h.dir, "checkouts") &&
      typeof input.liveCwds === "function" && input.liveCwds() instanceof Set && input.launchDirectory === h.launchDirectory && Array.isArray(input.protectTerminalIds));
    checkError("cleanup: without confirm is invalid-request", await attempt(() => h.service.runCleanup({ clientRequestId: rid() })), ROUTE.cleanup, "invalid-request");
    const first = await h.service.runCleanup({ confirm: true, clientRequestId: "cleanup-1" });
    const again = await h.service.runCleanup({ confirm: true, clientRequestId: "cleanup-1" });
    check("cleanup: a replayed cleanup runs once", first.removedLaunchFiles === 2 && again.removedLaunchFiles === 2 && h.cleanupCalls.remove.length === 1);
  });

  await section("hard rules", async () => {
    check("hard rule: no activity edge ever wrote input", h.activityWrites === 0);
    const kinds = new Set(h.gh.calls.map(([kind]) => kind));
    check("GitHub is read-only: only identity/search/detail/reviews/compare/requester reads",
      [...kinds].every((kind) => ["identity", "listRequested", "getPullRequest", "listReviews", "compareCommits", "reviewRequester"].includes(kind)));
    h.service.stop();
    const calls = h.gh.calls.length;
    await advance(3_600_000);
    check("stop: no poll, readback or toast timer runs after stop", h.gh.calls.length === calls && clock.timers.size === 0);
  });

  // --- transient poll failures: shown only once two polls in a row failed ------
  await section("transient failures", async () => {
    const r = harness({ refreshMs: 60_000 });
    for (const number of [13001, 13002]) r.gh.add(number);
    r.service.start();
    await settle();
    const transient = () => ghError("github_unavailable", "Could not read GitHub. Check the connection and GitHub CLI login.", { transient: true });
    const searches = () => r.gh.calls.filter(([kind]) => kind === "listRequested").length;
    const cardsKept = (snapshot) => Boolean(findCard(snapshot, 13001) && findCard(snapshot, 13002));
    const shown = (snapshot) => snapshot.error?.code === "github_unavailable" && snapshot.stale === true;
    const quiet = (snapshot) => snapshot.error === null && snapshot.stale === false;
    let snapshot = r.service.snapshot();
    check("transient: setup, the first poll lists both", quiet(snapshot) && cardsKept(snapshot));

    r.gh.listError = transient();
    await advance(60_000);
    snapshot = r.service.snapshot();
    check("A9: one transient failed poll is quiet: no error, not stale, every card kept",
      quiet(snapshot) && cardsKept(snapshot) && !shapeOk(() => assertSnapshotShape(snapshot)), JSON.stringify(snapshot.error));
    await advance(60_000);
    snapshot = r.service.snapshot();
    check("A9: two failed polls in a row keep every card, stale with the error",
      shown(snapshot) && cardsKept(snapshot) && !shapeOk(() => assertSnapshotShape(snapshot)));
    r.gh.listError = null;
    await advance(60_000);
    check("transient: a good poll clears it", quiet(r.service.snapshot()));
    r.gh.listError = transient();
    await advance(60_000);
    check("transient: …after which one failure is quiet again", quiet(r.service.snapshot()));

    r.gh.listError = ghError("github_forbidden", "GitHub access is restricted. Check the CLI account and repository access.");
    await advance(60_000);
    check("transient: a non-transient failure (403) shows at once", shown(r.service.snapshot()));
    r.gh.listError = null;
    await advance(60_000);

    // The identity re-verify: a transient failure keeps the verified account
    // for the poll; launches and non-transient failures stay strict.
    r.gh.identityError = transient();
    let before = searches();
    await advance(60_000);
    snapshot = r.service.snapshot();
    check("identity: a transient re-verify failure keeps the account and the search still runs",
      searches() === before + 1 && snapshot.identity?.id === ACCOUNT.id && snapshot.connected === true && quiet(snapshot));
    checkError("identity: …but a launch still re-reads it: 502 gh-error",
      await attempt(() => r.service.startRun({ repository: REPO, number: 13001, clientRequestId: rid() })), ROUTE.runs, "gh-error");
    r.gh.identityError = ghError("github_unavailable", "Could not read GitHub. Check the connection and GitHub CLI login.");
    before = searches();
    await advance(60_000);
    check("identity: a non-transient identity failure fails the poll, shown at once", searches() === before && shown(r.service.snapshot()));
    r.gh.identityError = null;
    await advance(60_000);

    // A sleep restarts the count: a timed poll that starts late, or a failing
    // poll that ran across one, counts as the first failure again.
    r.gh.listError = transient();
    await advance(60_000);
    clock.now += 20 * 60_000; // the Mac slept through the next poll's due time
    await advance(0);
    check("wake: the overdue poll's failure (20 min late) restarts the count: quiet", quiet(r.service.snapshot()));
    await advance(60_000);
    check("wake: …the next on-time failure shows it", shown(r.service.snapshot()));
    r.gh.listError = null;
    await advance(60_000);
    r.gh.listError = transient();
    await advance(60_000);
    const listRequested = r.gh.api.listRequested;
    let release = null;
    r.gh.api.listRequested = async () => {
      r.gh.calls.push(["listRequested"]);
      await new Promise((resolve) => { release = resolve; });
      throw transient();
    };
    await advance(60_000);
    clock.now += 20 * 60_000; // the Mac slept mid-poll
    release?.();
    await advance(0);
    r.gh.api.listRequested = listRequested;
    check("spanning: a failing poll that ran across a sleep restarts the count: quiet", Boolean(release) && quiet(r.service.snapshot()));
    await advance(60_000);
    check("spanning: …the next on-time failure shows it", shown(r.service.snapshot()));

    r.gh.listError = null;
    await advance(60_000);
    r.gh.listError = transient();
    await poll(r);
    check("forced: a failing refresh shows the error at once", shown(r.service.snapshot()));
    r.gh.listError = null;
    r.service.stop();

    // Boot: a quiet failure before any account keeps the skeleton, never a bare "Nothing needs you".
    const b = harness({ refreshMs: 60_000 });
    b.gh.add(13010);
    b.gh.identityError = transient();
    b.service.start();
    await settle();
    snapshot = b.service.snapshot();
    check("boot: one transient failure before any account keeps loading, no error",
      snapshot.loading === true && snapshot.error === null && snapshot.identity === null && !shapeOk(() => assertSnapshotShape(snapshot)), shapeOk(() => assertSnapshotShape(snapshot)));
    await advance(60_000);
    snapshot = b.service.snapshot();
    check("boot: …the second failed poll shows it",
      snapshot.loading === false && snapshot.error?.code === "github_unavailable" && !shapeOk(() => assertSnapshotShape(snapshot)), shapeOk(() => assertSnapshotShape(snapshot)));
    b.service.stop();

    // The account read but never the search: still the skeleton, persisted cards kept.
    const c = harness({ refreshMs: 60_000 });
    c.gh.add(13011);
    c.service.start();
    await settle();
    c.gh.listError = transient();
    c.reboot().start();
    await settle();
    snapshot = c.service.snapshot();
    check("boot: after a restart, identity read but the search transient → loading, no error, persisted card kept",
      snapshot.loading === true && snapshot.error === null && snapshot.identity?.id === ACCOUNT.id && Boolean(findCard(snapshot, 13011)) &&
      !shapeOk(() => assertSnapshotShape(snapshot)), shapeOk(() => assertSnapshotShape(snapshot)));
    c.service.stop();
    const d = harness({ refreshMs: 60_000 });
    d.gh.add(13012);
    d.gh.listError = transient();
    d.service.start();
    await settle();
    snapshot = d.service.snapshot();
    check("boot: an empty queue whose first search fails transiently keeps loading, never a bare empty queue",
      snapshot.loading === true && snapshot.error === null && snapshot.identity?.id === ACCOUNT.id && !shapeOk(() => assertSnapshotShape(snapshot)));
    d.gh.listError = null;
    await advance(60_000);
    snapshot = d.service.snapshot();
    check("boot: …the next good poll ends loading", snapshot.loading === false && snapshot.updatedAt != null && Boolean(findCard(snapshot, 13012)));
    d.service.stop();
  });

  // --- restarts: what the queue and the toasts must remember -------------------
  await section("restart keeps the detail", async () => {
    const r = harness();
    r.gh.add(12900);
    r.gh.add(12901, { baseRef: "kit/change-12900" });
    r.gh.add(12902);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12900);
    const newHead = sha("c", 12900);
    r.gh.update(12900, { headSha: newHead });
    await poll(r);
    const before = r.service.snapshot();
    check("restart/head: before the restart the moved head shows (UPDATED SINCE REVIEW, one stack)",
      findCard(before, 12900)?.tag.kind === "updated-since-review" && runOf(r, run.id).approveBlockedReason === "head-moved" && before.stacks.length === 1);
    // An older restart's damage: a lite copy that already lost its head and refs.
    const damaged = { ...r.store.getTracked(IDENTITY_KEY)[keyOf(12902)].pull, headSha: null, baseSha: null, headRef: "", baseRef: "" };
    r.store.upsertTracked(IDENTITY_KEY, { [keyOf(12902)]: { pull: damaged } });
    r.reboot().start();
    await settle();
    const after = r.service.snapshot();
    const view = runOf(r, run.id);
    check("restart/head: after the first poll the run still sees the moved head",
      view.headMoved === true && view.approveBlockedReason === "head-moved", JSON.stringify({ headMoved: view.headMoved, reason: view.approveBlockedReason }));
    checkError("restart/head: Approve is still 409 head-moved", await attempt(() => sendDriven(r, run.id, { kind: "approve", clientRequestId: rid() })), ROUTE.send, "head-moved");
    check("restart/head: the card is still UPDATED SINCE REVIEW on the new head",
      findCard(after, 12900)?.tag.kind === "updated-since-review" && findCard(after, 12900).headSha === newHead, findCard(after, 12900)?.tag.kind);
    check("restart/head: the commit delta survives the restart (\"2 new commits\", not a bare \"new commits\")",
      findCard(before, 12900)?.tag.detail === "2 new commits" && findCard(after, 12900)?.tag.detail === "2 new commits",
      JSON.stringify([findCard(before, 12900)?.tag.detail, findCard(after, 12900)?.tag.detail]));
    const lite = r.store.getTracked(IDENTITY_KEY)[keyOf(12900)].pull;
    check("restart/head: the persisted lite keeps the detail's head, base and refs",
      lite.headSha === newHead && lite.baseSha === sha("b", 12900) && lite.headRef === "kit/change-12900" && lite.baseRef === "main", JSON.stringify(lite).slice(0, 200));
    check("restart/head: the stack survives the restart",
      after.stacks.length === 1 && after.stacks[0].keys.join() === [keyOf(12900), keyOf(12901)].join(), JSON.stringify(after.stacks.map((stack) => stack.keys)));
    const healed = r.store.getTracked(IDENTITY_KEY)[keyOf(12902)].pull;
    check("restart/head: a lite copy missing its head is re-read on the first poll and heals",
      healed.headSha === sha("a", 12902) && healed.headRef === "kit/change-12902", JSON.stringify(healed).slice(0, 200));
    r.service.stop();
  });

  await section("ignore a review request", async () => {
    const r = harness();
    r.gh.add(12950);
    r.gh.add(12951);
    r.gh.add(12952);
    r.gh.add(12953);
    r.service.start();
    await settle();
    const ignore = (number, ignored = true, clientRequestId = rid("ignore")) => r.service.ignore({ key: keyOf(number), ignored, clientRequestId });
    const ignoredAt = (number) => r.store.getTracked(IDENTITY_KEY)[keyOf(number)]?.ignoredAt ?? null;
    checkError("ignore: a malformed key is invalid-request", await attempt(() => r.service.ignore({ key: "nope", ignored: true, clientRequestId: rid() })), ROUTE.ignore, "invalid-request");
    checkError("ignore: a missing ignored flag is invalid-request", await attempt(() => r.service.ignore({ key: keyOf(12950), clientRequestId: rid() })), ROUTE.ignore, "invalid-request");
    checkError("ignore: an unknown field is invalid-request", await attempt(() => r.service.ignore({ key: keyOf(12950), ignored: true, until: 1, clientRequestId: rid() })), ROUTE.ignore, "invalid-request");
    checkError("ignore: an untracked PR is 404 not-tracked", await attempt(() => ignore(12770)), ROUTE.ignore, "not-tracked");
    const before = r.service.snapshot();
    check("ignore: a NEW card offers ignore", findCard(before, 12950)?.tag.kind === "new" && findCard(before, 12950).actions.includes("ignore"));
    let snapshot = await ignore(12950, true, "ignore-12950");
    check("ignore: the NEW card leaves the snapshot and its count; ignoredAt is persisted",
      !findCard(snapshot, 12950) && snapshot.counts.needYou === before.counts.needYou - 1 && Boolean(ignoredAt(12950)) && !shapeOk(() => assertSnapshotShape(snapshot)));
    snapshot = await ignore(12950, true, "ignore-12950");
    check("ignore: a replayed ignore answers the snapshot", !findCard(snapshot, 12950));
    snapshot = await ignore(12950);
    check("ignore: ignoring it again (a second tab) succeeds", !findCard(snapshot, 12950));
    r.gh.update(12950, { headSha: sha("d", 12950) });
    await poll(r);
    check("ignore: new commits on the PR keep it hidden", !findCard(r.service.snapshot(), 12950) && Boolean(ignoredAt(12950)));
    r.reboot().start();
    await settle();
    check("ignore: it stays hidden across a restart", !findCard(r.service.snapshot(), 12950));
    snapshot = await ignore(12950, false);
    check("ignore: ignored:false undoes it (card back, ignoredAt cleared)", findCard(snapshot, 12950)?.tag.kind === "new" && ignoredAt(12950) === null);
    await ignore(12950);
    r.gh.requested.delete(keyOf(12950));
    await poll(r);
    check("ignore: a request withdrawn for one poll stays hidden", !findCard(r.service.snapshot(), 12950) && r.store.getTracked(IDENTITY_KEY)[keyOf(12950)]?.absentPolls === 1);
    r.gh.requested.add(keyOf(12950));
    await poll(r);
    check("ignore: requested again after leaving the search → the card is back, the ignore cleared",
      findCard(r.service.snapshot(), 12950)?.tag.kind === "new" && ignoredAt(12950) === null);
    // A search miss alone (index lag: the detail still lists you) is no new request.
    await ignore(12950);
    r.gh.searchHidden.add(keyOf(12950));
    await poll(r);
    check("ignore: a search miss whose detail still lists you marks no lapse",
      r.store.getTracked(IDENTITY_KEY)[keyOf(12950)]?.absentPolls === 1 && !r.store.getTracked(IDENTITY_KEY)[keyOf(12950)]?.requestLapsedAt && !findCard(r.service.snapshot(), 12950));
    r.gh.searchHidden.delete(keyOf(12950));
    await poll(r);
    snapshot = r.service.snapshot();
    check("ignore: …so back in the search it stays ignored", !findCard(snapshot, 12950) && Boolean(ignoredAt(12950)));
    const listed = snapshot.ignored.find((item) => item.key === keyOf(12950));
    check("ignore: the snapshot lists the ignored request for an Unignore",
      listed?.number === 12950 && listed.title === r.gh.pulls.get(keyOf(12950)).title && listed.ignoredAt === ignoredAt(12950) && !shapeOk(() => assertSnapshotShape(snapshot)));
    // Withdrawn (a detail proves it), then requested again while the search still
    // lags: the detail that lists you again ends the ignore.
    r.gh.requested.delete(keyOf(12950));
    await poll(r);
    check("ignore: a detail that no longer lists you marks the request lapsed", Boolean(r.store.getTracked(IDENTITY_KEY)[keyOf(12950)]?.requestLapsedAt));
    r.gh.requested.add(keyOf(12950));
    r.gh.searchHidden.add(keyOf(12950));
    r.gh.incomplete = true; // no second absence (that would drop it)
    await advance(5 * 60_000 + 1_000); // the stale detail recheck
    await poll(r);
    check("ignore: a detail listing you again after the lapse ends the ignore",
      ignoredAt(12950) === null && !r.store.getTracked(IDENTITY_KEY)[keyOf(12950)]?.requestLapsedAt && findCard(r.service.snapshot(), 12950)?.tag.kind === "new");
    r.gh.incomplete = false;
    r.gh.searchHidden.delete(keyOf(12950));
    await poll(r);
    // An undo + re-ignore that lands while a detail read is in flight wins over
    // the ignore fields that read computed from the older entry.
    await ignore(12953);
    r.gh.requested.delete(keyOf(12953));
    await poll(r);
    r.gh.requested.add(keyOf(12953));
    r.gh.searchHidden.add(keyOf(12953));
    r.gh.incomplete = true;
    const realGet = r.gh.api.getPullRequest;
    let raced = false;
    r.gh.api.getPullRequest = async (args) => {
      const pull = await realGet(args);
      if (args.number === 12953 && !raced) {
        raced = true;
        await ignore(12953, false);
        await ignore(12953);
      }
      return pull;
    };
    const lapsedBefore = r.store.getTracked(IDENTITY_KEY)[keyOf(12953)]?.requestLapsedAt;
    await advance(5 * 60_000 + 1_000);
    await poll(r);
    r.gh.api.getPullRequest = realGet;
    check("ignore: an ignore made during a detail read survives that read's patch",
      raced && Boolean(lapsedBefore) && Boolean(ignoredAt(12953)) && !findCard(r.service.snapshot(), 12953));
    r.gh.incomplete = false;
    r.gh.searchHidden.delete(keyOf(12953));
    // RE-REQUESTED: you reviewed (GitHub drops the request), then a minute
    // later were requested again.
    r.gh.review(12951, "COMMENTED");
    r.gh.requested.delete(keyOf(12951));
    await poll(r);
    await advance(60_000);
    r.gh.rerequest(12951);
    await poll(r);
    const reRequested = findCard(r.service.snapshot(), 12951);
    check("ignore: a RE-REQUESTED card without a session offers ignore",
      reRequested?.tag.kind === "re-requested" && reRequested.actions.includes("ignore"), JSON.stringify(reRequested && [reRequested.tag.kind, reRequested.actions]));
    snapshot = await ignore(12951);
    check("ignore: the RE-REQUESTED card is ignored", !findCard(snapshot, 12951));
    await advance(1_000);
    r.gh.review(12951, "APPROVED");
    r.gh.update(12951, {});
    await poll(r);
    check("ignore: a review of yours after the ignore shows the PR again", Boolean(findCard(r.service.snapshot(), 12951)));
    // Starting a review after the ignore shows it again, even once that session closes.
    await ignore(12952);
    const started = await r.service.startRun({ repository: REPO, number: 12952, clientRequestId: rid() });
    check("ignore: starting a review of an ignored PR shows its card", started.status === 202 && Boolean(findCard(r.service.snapshot(), 12952)));
    checkError("ignore: a card with a live session is 409 not-ignorable", await attempt(() => ignore(12952)), ROUTE.ignore, "not-ignorable");
    await r.service.closeRun(started.body.run.id, { clientRequestId: rid() });
    check("ignore: after that session closes the NEW card stays (the review began after the ignore)", findCard(r.service.snapshot(), 12952)?.tag.kind === "new");
    r.service.stop();
  });

  await section("ignore: a new request ends it", async () => {
    const r = harness();
    r.gh.add(12960);
    r.gh.add(12961);
    r.gh.add(12962);
    r.service.start();
    await settle();
    const ignore = (number, ignored = true) => r.service.ignore({ key: keyOf(number), ignored, clientRequestId: rid("ignore") });
    const entryOf = (number) => r.store.getTracked(IDENTITY_KEY)[keyOf(number)] ?? {};
    const requesterReads = (number) => r.gh.calls.filter(([kind, key]) => kind === "reviewRequester" && key === keyOf(number)).length;
    // Removed and re-added between two polls: no detail ever lacks you, the timeline shows the new request.
    await ignore(12960);
    let reads = requesterReads(12960);
    await poll(r);
    check("ignore/new: an idle poll of an ignored PR reads no timeline", requesterReads(12960) === reads && Boolean(entryOf(12960).ignoredAt));
    await advance(30_000);
    r.gh.rerequest(12960, "lyn");
    await poll(r);
    let card = findCard(r.service.snapshot(), 12960);
    check("ignore/new: a remove and re-add between two polls ends the ignore (the timeline's request is newer)",
      entryOf(12960).ignoredAt === null && card?.tag.kind === "new" && card.requestedBy === "lyn", JSON.stringify([entryOf(12960).ignoredAt, card?.requestedBy]));
    // A push while you are still requested: the timeline's request predates the ignore.
    await ignore(12961);
    reads = requesterReads(12961);
    r.gh.update(12961, { headSha: sha("e", 12961) });
    await poll(r);
    check("ignore/new: a push while still requested asks the timeline and stays ignored",
      requesterReads(12961) === reads + 1 && Boolean(entryOf(12961).ignoredAt) && !findCard(r.service.snapshot(), 12961));
    r.gh.requesterError = ghError("github_timeout", "GitHub timed out.");
    r.gh.update(12961, { title: "PR 12961 retitled" });
    await poll(r);
    r.gh.requesterError = null;
    check("ignore/new: a failed timeline read keeps it ignored and the poll healthy",
      Boolean(entryOf(12961).ignoredAt) && !findCard(r.service.snapshot(), 12961) && r.service.snapshot().error === null);
    // The lapse read fails, then the request comes back within the next poll.
    r.gh.requested.delete(keyOf(12961));
    r.gh.update(12961, {});
    r.gh.pullError = ghError("github_timeout", "GitHub timed out.");
    await poll(r);
    r.gh.pullError = null;
    check("ignore/new: the lapse read failed (absent once, no lapse marked)", entryOf(12961).absentPolls === 1 && !entryOf(12961).requestLapsedAt);
    await advance(30_000);
    r.gh.rerequest(12961);
    await poll(r);
    check("ignore/new: requested again after a failed lapse read ends the ignore",
      entryOf(12961).ignoredAt === null && findCard(r.service.snapshot(), 12961)?.tag.kind === "new");
    // Ignoring a withdrawn request's lingering card records the lapse its detail proved.
    r.gh.requested.delete(keyOf(12962));
    await poll(r);
    const lingering = findCard(r.service.snapshot(), 12962);
    check("ignore/new: a withdrawn request lingers (requested:false) and offers ignore",
      lingering?.requested === false && lingering.actions.includes("ignore"), JSON.stringify(lingering && [lingering.requested, lingering.actions]));
    await ignore(12962);
    check("ignore/new: ignoring the lingering card records the lapse at the ignore",
      Boolean(entryOf(12962).ignoredAt) && entryOf(12962).requestLapsedAt === entryOf(12962).ignoredAt);
    // The timeline read fails here, so only the recorded lapse can end the ignore.
    r.gh.requesterError = ghError("github_timeout", "GitHub timed out.");
    await advance(30_000);
    r.gh.rerequest(12962);
    await poll(r);
    r.gh.requesterError = null;
    check("ignore/new: requested again, the recorded lapse ends the ignore on the search sighting",
      entryOf(12962).ignoredAt === null && findCard(r.service.snapshot(), 12962)?.tag.kind === "new");
    r.service.stop();
  });

  await section("restart keeps reviewed PRs", async () => {
    const r = harness();
    r.gh.add(12910);
    r.gh.add(12911);
    r.service.start();
    await settle();
    // B: findings posted through the session, then the session closed.
    const run = await readyRun(r, 12910);
    await sendDriven(r, run.id, { kind: "postFindings", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    r.gh.review(12910, "COMMENTED");
    r.gh.requested.delete(keyOf(12910)); // a submitted review answers the request
    await advance(15_000);
    check("restart/reviewed: the posted findings matched", runOf(r, run.id).verdict?.readback.status === "matched");
    await r.service.closeRun(run.id, { clientRequestId: rid() });
    // B2: approved directly on GitHub, never a session.
    r.gh.review(12911, "APPROVED");
    r.gh.requested.delete(keyOf(12911));
    await poll(r);
    await poll(r);
    const before = r.service.snapshot();
    check("restart/reviewed: before the restart B waits on the author and B2 sits in approved",
      findCard(before, 12910)?.section === "waitingOnAuthor" && findCard(before, 12911)?.section === "approved");
    check("restart/reviewed: the tracked entries persist the viewer's review evidence",
      r.store.getTracked(IDENTITY_KEY)[keyOf(12911)]?.myReview?.state === "APPROVED" && Boolean(r.store.getTracked(IDENTITY_KEY)[keyOf(12911)]?.reviewsCheckedAt) &&
      r.store.getTracked(IDENTITY_KEY)[keyOf(12910)]?.myReview?.state === "COMMENTED");
    r.reboot().start();
    await settle();
    const first = r.service.snapshot();
    check("restart/reviewed: the first poll after a restart still shows them settled (never NEW)",
      findCard(first, 12910)?.section === "waitingOnAuthor" && findCard(first, 12911)?.section === "approved",
      JSON.stringify([findCard(first, 12910)?.tag.kind, findCard(first, 12911)?.tag.kind]));
    await poll(r);
    await poll(r);
    const later = r.service.snapshot();
    check("restart/reviewed: B (posted via a now-closed session) stays WAITING ON AUTHOR · COMMENTED and tracked",
      findCard(later, 12910)?.section === "waitingOnAuthor" && findCard(later, 12910).tag.kind === "commented" && Boolean(r.store.getTracked(IDENTITY_KEY)[keyOf(12910)]));
    check("restart/reviewed: B2 (approved on GitHub) stays APPROVED · APPROVED ✓ and tracked",
      findCard(later, 12911)?.section === "approved" && findCard(later, 12911).tag.label === "APPROVED ✓" && Boolean(r.store.getTracked(IDENTITY_KEY)[keyOf(12911)]));
    r.service.stop();
  });

  await section("a stale detail after a post", async () => {
    const r = harness();
    r.gh.add(12920);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12920);
    // The author edits the PR while the request stands: that poll re-reads a
    // detail that still lists the viewer.
    r.gh.update(12920, { title: "PR 12920 edited" });
    await poll(r);
    await sendDriven(r, run.id, { kind: "postFindings", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    await advance(2_000);
    activity(r, run.terminalId, "finished");
    r.gh.review(12920, "COMMENTED");
    r.gh.requested.delete(keyOf(12920));
    await advance(15_000);
    check("stale detail: the posted findings matched", runOf(r, run.id).verdict?.readback.status === "matched");
    const matched = findCard(r.service.snapshot(), 12920);
    check("stale detail: before the next poll the pre-post search hit is answered by the review (not RE-REQUESTED)",
      matched?.section === "waitingOnAuthor" && matched.requested === false, JSON.stringify(matched && { section: matched.section, tag: matched.tag.kind }));
    const reads = () => r.gh.calls.filter(([kind, key]) => kind === "getPullRequest" && key === keyOf(12920)).length;
    const before = reads();
    await poll(r);
    const card = findCard(r.service.snapshot(), 12920);
    check("stale detail: the poll that first misses the PR re-reads its detail", reads() === before + 1, `${reads() - before}`);
    check("stale detail: …so it waits on the author instead of RE-REQUESTED",
      card?.section === "waitingOnAuthor" && card.requested === false && card.tag.kind !== "re-requested", JSON.stringify(card && { section: card.section, tag: card.tag.kind }));
    r.service.stop();
  });

  // Approve through the session, Codex posting it on GitHub: GitHub drops the
  // request, but (lagging) the search index can keep listing the PR.
  async function approveInSession(r, number, { lagging = true } = {}) {
    const run = await readyRun(r, number);
    await sendDriven(r, run.id, { kind: "approve", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    await advance(2_000);
    activity(r, run.terminalId, "finished");
    r.gh.review(number, "APPROVED");
    r.gh.requested.delete(keyOf(number));
    if (lagging) r.gh.searchLagging.add(keyOf(number));
    await advance(15_000);
    return run;
  }
  const detailReads = (r, number) => r.gh.calls.filter(([kind, key]) => kind === "getPullRequest" && key === keyOf(number)).length;
  const cardView = (r, number) => {
    const card = findCard(r.service.snapshot(), number);
    return card && { section: card.section, tag: card.tag.kind, requested: card.requested, note: card.note };
  };

  // The 2026-11-02 shape: the approve verdict's posting readback reads the
  // PR's detail as the review lands. GitHub answers from before the review
  // (still listing you), and the review's submitted_at (whole second) is
  // before that read began.
  await section("a detail read in flight as the approval lands", async () => {
    const r = harness();
    r.gh.add(12924);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12924);
    await sendDriven(r, run.id, { kind: "approve", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    await advance(2_000);
    activity(r, run.terminalId, "finished");
    const realGet = r.gh.api.getPullRequest;
    let straddled = false;
    r.gh.api.getPullRequest = async (args) => {
      if (args.number !== 12924 || straddled) return realGet(args);
      straddled = true;
      const submittedAt = iso(Math.floor(clock.now / 1000) * 1000);
      clock.now += 300;
      const pull = await realGet(args); // begun 300 ms+ past the review's second, still listing you
      r.gh.review(12924, "APPROVED", { submittedAt });
      r.gh.requested.delete(keyOf(12924));
      return pull;
    };
    await poll(r);
    r.gh.api.getPullRequest = realGet;
    check("in flight: the posting readback's detail straddled the review and the verdict matched in that poll",
      straddled && runOf(r, run.id).verdict?.readback.status === "matched");
    check("in flight: the approved PR shows APPROVED, not RE-REQUESTED · no new commits",
      cardView(r, 12924)?.section === "approved" && cardView(r, 12924).requested === false, JSON.stringify(cardView(r, 12924)));
    r.service.stop();
  });

  // After an approval the search index can keep listing the PR while its
  // detail no longer lists you: for searchLagMs only a detail read since the
  // review tells that from a re-request, so the poll reads one each poll.
  await section("the search lags behind an approval", async () => {
    const r = harness();
    r.gh.add(12925);
    r.service.start();
    await settle();
    const run = await approveInSession(r, 12925);
    check("search lag: the approve verdict matched", runOf(r, run.id).verdict?.readback.status === "matched");
    const reads = () => detailReads(r, 12925);
    const entryOf = () => r.store.getTracked(IDENTITY_KEY)[keyOf(12925)] ?? {};
    const shown = () => cardView(r, 12925);
    // A search that answers late: its sighting is stamped when it began.
    const realList = r.gh.api.listRequested;
    let began = null;
    r.gh.api.listRequested = async (args) => {
      began = clock.now;
      const listed = await realList(args);
      clock.now += 700;
      return listed;
    };
    let before = reads();
    await poll(r);
    r.gh.api.listRequested = realList;
    check("search lag: a sighting is stamped when its search began", entryOf().lastRequestedAt === iso(began), `${entryOf().lastRequestedAt} vs ${iso(began)}`);
    check("search lag: the poll right after the approval reads the detail of the PR the search still lists", reads() === before + 1, `${reads() - before}`);
    check("search lag: …and it stays APPROVED, not RE-REQUESTED · no new commits", shown()?.section === "approved" && shown().requested === false, JSON.stringify(shown()));
    await advance(60_000);
    before = reads();
    await poll(r);
    check("search lag: a minute later (inside searchLagMs) the lagging sighting alone still shows APPROVED",
      shown()?.section === "approved" && shown().requested === false, JSON.stringify(shown()));
    check("search lag: …and the poll reads the detail again while the search lists it", reads() === before + 1, `${reads() - before}`);
    // A restart (empty memory caches) while the index still lags: the
    // persisted review decides the same way.
    r.reboot().start();
    await settle();
    await advance(60_000);
    await poll(r);
    check("search lag: after a restart the lagging search still shows APPROVED, not RE-REQUESTED",
      shown()?.section === "approved" && shown().requested === false, JSON.stringify(shown()));
    // The author really asks again, still inside searchLagMs and without
    // touching updatedAt: only the poll's own detail read can confirm it.
    await advance(60_000);
    r.gh.searchLagging.delete(keyOf(12925));
    r.gh.requested.add(keyOf(12925));
    r.gh.requesters.set(keyOf(12925), { login: "kit", requestedAt: iso(clock.now) });
    await poll(r);
    check("search lag: a real re-request shows on the poll that first sees it", shown()?.tag === "re-requested" && shown().requested === true && shown().note === "no new commits", JSON.stringify(shown()));
    before = reads();
    await advance(60_000);
    await poll(r);
    check("search lag: once a detail since the review lists you, no extra detail reads", reads() === before && shown()?.tag === "re-requested", `${reads() - before}`);
    r.service.stop();
  });

  // The extra reads stop searchLagMs after the review; from then on the
  // search alone counts again, as before.
  await section("the search lags past searchLagMs", async () => {
    const r = harness();
    r.gh.add(12926);
    r.service.start();
    await settle();
    await approveInSession(r, 12926);
    await poll(r);
    await advance(QUEUE_TIMINGS.searchLagMs);
    const before = detailReads(r, 12926);
    await poll(r);
    check("search lag/past: no extra detail reads once searchLagMs has passed", detailReads(r, 12926) === before, `${detailReads(r, 12926) - before}`);
    // Then the search drops it (the index caught up) and the author asks again later.
    r.gh.searchLagging.delete(keyOf(12926));
    await advance(60_000);
    await poll(r);
    check("search lag/past: the index caught up → APPROVED", cardView(r, 12926)?.section === "approved", JSON.stringify(cardView(r, 12926)));
    await advance(20 * 60_000);
    r.gh.pullErrors.set(keyOf(12926), ghError("github_timeout", "GitHub timed out."));
    r.gh.rerequest(12926);
    await poll(r);
    r.gh.pullErrors.delete(keyOf(12926));
    check("search lag/past: a re-request long after the review shows from the search alone, even when its detail read fails",
      cardView(r, 12926)?.tag === "re-requested" && cardView(r, 12926).requested === true, JSON.stringify(cardView(r, 12926)));
    r.service.stop();
  });

  // A real re-request inside searchLagMs whose detail read fails, then the
  // search fails too (a rate limit): that sighting is never proven, so the
  // card waits for the first search that succeeds past searchLagMs (the
  // index lagging while a read fails looks the same, and is likelier).
  await section("a re-request inside searchLagMs while every read fails", async () => {
    const r = harness();
    r.gh.add(12927);
    r.service.start();
    await settle();
    await approveInSession(r, 12927);
    await poll(r);
    await advance(60_000);
    r.gh.searchLagging.delete(keyOf(12927));
    r.gh.requested.add(keyOf(12927));
    r.gh.requesters.set(keyOf(12927), { login: "kit", requestedAt: iso(clock.now) });
    r.gh.pullErrors.set(keyOf(12927), ghError("github_timeout", "GitHub timed out."));
    await poll(r);
    check("search lag/outage: inside searchLagMs, its detail read failing, the sighting alone is not yet a re-request",
      cardView(r, 12927)?.section === "approved", JSON.stringify(cardView(r, 12927)));
    r.gh.listError = ghError("github_unavailable", "GitHub didn't answer.");
    await advance(QUEUE_TIMINGS.searchLagMs);
    await poll(r);
    check("search lag/outage: past searchLagMs with the search failing since, that sighting alone still isn't one",
      cardView(r, 12927)?.section === "approved", JSON.stringify(cardView(r, 12927)));
    r.gh.listError = null;
    await poll(r);
    r.gh.pullErrors.delete(keyOf(12927));
    check("search lag/outage: the first search that succeeds past searchLagMs shows RE-REQUESTED, its detail read still failing",
      cardView(r, 12927)?.tag === "re-requested" && cardView(r, 12927).requested === true, JSON.stringify(cardView(r, 12927)));
    r.service.stop();
  });

  await section("entries from before review evidence was kept", async () => {
    const r = harness();
    r.gh.add(12980);
    r.gh.add(12981);
    r.gh.review(12980, "COMMENTED"); // reviewed earlier, then re-requested
    await advance(60_000);
    r.gh.reviewsIncomplete.add(keyOf(12981));
    r.service.start();
    await settle();
    check("old entry: a re-requested PR I reviewed is RE-REQUESTED", findCard(r.service.snapshot(), 12980)?.tag.kind === "re-requested");
    // What an older server persisted: the detail without any review evidence.
    const legacy = Object.fromEntries(Object.entries(r.store.getTracked(IDENTITY_KEY)[keyOf(12980)])
      .filter(([field]) => !["myReview", "approvals", "reviewsCheckedAt"].includes(field)));
    r.store.untrack(IDENTITY_KEY, [keyOf(12980)]);
    r.store.upsertTracked(IDENTITY_KEY, { [keyOf(12980)]: legacy });
    check("old entry: (setup) the entry carries no review evidence", !Object.hasOwn(r.store.getTracked(IDENTITY_KEY)[keyOf(12980)], "myReview"));
    r.reboot().start();
    await settle();
    const card = findCard(r.service.snapshot(), 12980);
    check("old entry: the first poll after a restart re-reads it, so it stays RE-REQUESTED (not NEW)",
      card?.tag.kind === "re-requested" && r.store.getTracked(IDENTITY_KEY)[keyOf(12980)]?.myReview?.state === "COMMENTED", card?.tag.kind);
    const reads = () => r.gh.calls.filter(([kind, key]) => kind === "getPullRequest" && key === keyOf(12981)).length;
    const before = reads();
    await poll(r);
    await poll(r);
    check("old entry: a partial reviews list still records the evidence, so it is not re-read every poll",
      reads() === before && Object.hasOwn(r.store.getTracked(IDENTITY_KEY)[keyOf(12981)], "myReview"), `${reads() - before}`);
    r.service.stop();
  });

  await section("entries from before approvals were kept", async () => {
    const r = harness();
    r.gh.add(12982);
    r.gh.review(12982, "APPROVED", { id: 61_000, user: { id: "3001", login: "kit-acme", type: "User" } }); // someone else approved
    r.service.start();
    await settle();
    const approvalOf = () => JSON.stringify(findCard(r.service.snapshot(), 12982)?.approval ?? null);
    const want = JSON.stringify({ by: ["kit-acme"], stale: false });
    check("approvals: another reviewer's approval shows on my requested card", approvalOf() === want, approvalOf());
    // What the previous server persisted: review evidence and its bot flag, no approvals.
    const entry = r.store.getTracked(IDENTITY_KEY)[keyOf(12982)];
    const old = { ...Object.fromEntries(Object.entries(entry).filter(([field]) => field !== "approvals")), botApproved: true };
    r.store.untrack(IDENTITY_KEY, [keyOf(12982)]);
    r.store.upsertTracked(IDENTITY_KEY, { [keyOf(12982)]: old });
    const saved = r.store.getTracked(IDENTITY_KEY)[keyOf(12982)];
    check("approvals: (setup) the old entry keeps myReview, has no approvals, and loading drops botApproved",
      Object.hasOwn(saved, "myReview") && !Object.hasOwn(saved, "approvals") && !Object.hasOwn(saved, "botApproved"), JSON.stringify(Object.keys(saved)));
    r.reboot().start();
    await settle();
    check("approvals: the first poll after a restart re-reads an entry saved without approvals",
      approvalOf() === want && Object.hasOwn(r.store.getTracked(IDENTITY_KEY)[keyOf(12982)], "approvals"), approvalOf());
    r.service.stop();
  });

  await section("quota: rechecks by state", async () => {
    const r = harness();
    const reads = (number) => r.gh.calls.filter(([kind, key]) => kind === "getPullRequest" && key === keyOf(number)).length;
    const counts = () => ({ merged: reads(12960), closed: reads(12961), quiet: reads(12962), active: reads(12963) });
    const delta = (before) => Object.fromEntries(Object.entries(counts()).map(([name, value]) => [name, value - before[name]]));
    // Four PRs I reviewed (so they stay tracked, waiting on the author) leave
    // the search: one merges, one closes, one has been quiet for two days.
    for (const number of [12960, 12961, 12962, 12963]) { r.gh.add(number); r.gh.review(number, "COMMENTED"); }
    r.service.start();
    await settle();
    for (const number of [12960, 12961, 12962, 12963]) r.gh.requested.delete(keyOf(number));
    r.gh.update(12960, { state: "merged", mergedAt: iso(clock.now), closedAt: iso(clock.now) });
    r.gh.update(12961, { state: "closed", closedAt: iso(clock.now) });
    r.gh.update(12962, { updatedAt: iso(clock.now - 2 * 86_400_000) });
    let before = counts();
    await poll(r);
    eq("recheck: leaving the search reads each detail once", delta(before), { merged: 1, closed: 1, quiet: 1, active: 1 });
    before = counts();
    await advance(5 * 60_000);
    await poll(r);
    eq("recheck: after 5 min only the active open PR is read again", delta(before), { merged: 0, closed: 0, quiet: 0, active: 1 });
    before = counts();
    await advance(26 * 60_000);
    await poll(r);
    eq("recheck: after 30 min the quiet one is read too, never the merged or closed one", delta(before), { merged: 0, closed: 0, quiet: 1, active: 1 });
    before = counts();
    await advance(30 * 60_000);
    await poll(r);
    eq("recheck: after an hour the closed one is read (it could reopen); the merged one never", delta(before), { merged: 0, closed: 1, quiet: 1, active: 1 });
    check("recheck: the merged and closed PRs keep their cards", Boolean(findCard(r.service.snapshot(), 12960) && findCard(r.service.snapshot(), 12961)));

    // A failing detail waits 2 min, then 4, instead of being retried every poll.
    r.gh.pullErrors.set(keyOf(12963), ghError("github_timeout", "GitHub did not respond in time."));
    await advance(5 * 60_000);
    before = counts();
    await poll(r);
    check("backoff: the due read is attempted and fails", delta(before).active === 1);
    before = counts();
    await poll(r);
    await advance(60_000);
    await poll(r);
    check("backoff: the next polls within 2 min skip it", delta(before).active === 0, JSON.stringify(delta(before)));
    await advance(60_000);
    before = counts();
    await poll(r);
    check("backoff: after 2 min it is retried (and fails again)", delta(before).active === 1, JSON.stringify(delta(before)));
    before = counts();
    await advance(2 * 60_000);
    await poll(r);
    check("backoff: a second failure in a row waits 4 min", delta(before).active === 0, JSON.stringify(delta(before)));
    r.gh.pullErrors.delete(keyOf(12963));
    await advance(2 * 60_000);
    before = counts();
    await poll(r);
    check("backoff: …then it is retried and succeeds", delta(before).active === 1 && Date.parse(r.store.getTracked(IDENTITY_KEY)[keyOf(12963)]?.lastCheckedAt) >= clock.now - 5_000);
    before = counts();
    await poll(r);
    await advance(60_000);
    await poll(r);
    check("backoff: a success clears it (back on the 5 min recheck)", delta(before).active === 0, JSON.stringify(delta(before)));
    r.service.stop();
  });

  await section("quota: sessions, a closing PR, a stuck posting, a partial reviews read", async () => {
    const r = harness({ refreshMs: 60_000 });
    const reads = (number) => r.gh.calls.filter(([kind, key]) => kind === "getPullRequest" && key === keyOf(number)).length;
    for (const number of [12975, 12976, 12977, 12978]) r.gh.add(number);
    r.gh.review(12977, "COMMENTED");
    r.service.start();
    await settle();
    // A quiet PR under a review session keeps the 5-min recheck: a push must
    // reach the approve gate.
    const session = await readyRun(r, 12975);
    r.gh.requested.delete(keyOf(12975));
    r.gh.update(12975, { updatedAt: iso(clock.now - 2 * 86_400_000) });
    await advance(6 * 60_000);
    r.gh.update(12975, { headSha: sha("c", 12975) });
    let before = reads(12975);
    await advance(6 * 60_000);
    check("session: a quiet PR with a review session is still read every 5 min", reads(12975) - before >= 1 && r.service.getRun(session.id).run.headMoved === true,
      JSON.stringify([reads(12975) - before, r.service.getRun(session.id).run.headMoved]));

    // A verdict Codex never posts on a PR that then merges: read every poll for
    // 15 min, then never (merged is final).
    const stuck = await readyRun(r, 12976);
    await sendDriven(r, stuck.id, { kind: "approve", clientRequestId: rid() });
    activity(r, stuck.terminalId, "running");
    await advance(2_000);
    activity(r, stuck.terminalId, "finished");
    r.gh.requested.delete(keyOf(12976));
    r.gh.update(12976, { state: "merged", mergedAt: iso(clock.now), closedAt: iso(clock.now) });
    before = reads(12976);
    await advance(10 * 60_000);
    check("posting: inside the window the PR is read every poll", reads(12976) - before >= 8, `${reads(12976) - before}`);
    await advance(6 * 60_000);
    before = reads(12976);
    await advance(60 * 60_000);
    check("posting: after the window a merged PR is never read again (still POSTING · 5m+)", reads(12976) === before && runOf(r, stuck.id).verdict?.readback.status === "posting-late",
      JSON.stringify([reads(12976) - before, runOf(r, stuck.id).verdict?.readback, runOf(r, stuck.id).state]));

    // A closed PR: hourly, then every 5 min in the hour before the queue drops it.
    r.gh.requested.delete(keyOf(12977));
    r.gh.update(12977, { state: "closed", closedAt: iso(clock.now) });
    const closedAt = clock.now;
    await advance(2 * 60_000);
    before = reads(12977);
    await advance(3 * 3_600_000);
    check("closed: read about hourly", reads(12977) - before >= 2 && reads(12977) - before <= 4, `${reads(12977) - before}`);
    await advance(closedAt + 23 * 3_600_000 + 60_000 - clock.now);
    before = reads(12977);
    await advance(30 * 60_000);
    check("closed: every 5 min in its last hour", reads(12977) - before >= 5, `${reads(12977) - before}`);
    await advance(31 * 60_000);
    check("closed: …then the queue drops it", !r.store.getTracked(IDENTITY_KEY)[keyOf(12977)] && !findCard(r.service.snapshot(), 12977));

    // A reviews read that stops partway (more inline comments to count) is
    // progress, not a failure: no backoff. A plain failure backs off.
    r.gh.update(12978, { title: "PR 12978 edited" });
    r.gh.reviewsErrors.set(keyOf(12978), Object.assign(ghError("github_unavailable", "More to read."), { continues: true }));
    before = reads(12978);
    await advance(61_000);
    await advance(61_000);
    check("partial: a read that stopped partway is retried the next poll", reads(12978) - before === 2, `${reads(12978) - before}`);
    r.gh.reviewsErrors.set(keyOf(12978), ghError("github_timeout", "GitHub timed out."));
    before = reads(12978);
    await advance(61_000);
    await advance(61_000);
    check("partial: a plain failure is not retried the next poll", reads(12978) - before === 1, `${reads(12978) - before}`);
    r.gh.reviewsErrors.delete(keyOf(12978));
    r.service.stop();
  });

  await section("quota: a rate limit waits for GitHub's reset", async () => {
    const r = harness({ refreshMs: 60_000 });
    r.gh.add(12970);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12970);
    const calls = (kind) => r.gh.calls.filter(([name]) => name === kind).length;
    const resetMs = clock.now + 20 * 60_000;
    r.gh.listError = ghError("github_rate_limited", "GitHub rate limit reached. Try again shortly.");
    r.gh.limits = { core: { remaining: 0, resetAt: iso(resetMs) }, search: { remaining: 28, resetAt: iso(clock.now + 30_000) } };
    await poll(r);
    let snapshot = r.service.snapshot();
    check("rate limit: the snapshot carries GitHub's reset time",
      snapshot.stale === true && snapshot.error?.code === "github_rate_limited" && snapshot.error.resetAt === iso(resetMs) && !shapeOk(() => assertSnapshotShape(snapshot)),
      JSON.stringify(snapshot.error));
    const lists = calls("listRequested");
    const reviewReads = calls("listReviews");
    await poll(r);
    await poll(r);
    check("rate limit: a forced refresh before the reset reads nothing", calls("listRequested") === lists);
    await sendDriven(r, run.id, { kind: "postFindings", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    await advance(2_000);
    activity(r, run.terminalId, "finished");
    await advance(5 * 60_000);
    check("rate limit: readbacks and ready reads wait too", calls("listReviews") === reviewReads && calls("listRequested") === lists,
      `${calls("listReviews") - reviewReads} reviews, ${calls("listRequested") - lists} searches`);
    r.gh.listError = null;
    await advance(resetMs - clock.now - 1_000);
    check("rate limit: the timer does not poll before the reset", calls("listRequested") === lists);
    await advance(10_000);
    snapshot = r.service.snapshot();
    check("rate limit: the first poll after the reset clears the error", calls("listRequested") === lists + 1 && snapshot.error === null && snapshot.stale === false,
      JSON.stringify(snapshot.error));
    // A limit whose reset can't be read (a secondary limit) falls back to 5 min.
    r.gh.listError = ghError("github_rate_limited", "You have exceeded a secondary rate limit.");
    r.gh.limits = { core: { remaining: 3000, resetAt: iso(clock.now + 3_000_000) }, search: { remaining: 30, resetAt: iso(clock.now + 60_000) } };
    await advance(61_000);
    snapshot = r.service.snapshot();
    check("rate limit: a secondary limit has no reset time", snapshot.error?.code === "github_rate_limited" && !Object.hasOwn(snapshot.error, "resetAt"),
      JSON.stringify(snapshot.error));
    const at = calls("listRequested");
    await advance(4 * 60_000 + 50_000);
    check("rate limit: …and waits 5 min", calls("listRequested") === at);
    r.gh.listError = null;
    await advance(20_000);
    check("rate limit: …then polls again", calls("listRequested") === at + 1 && r.service.snapshot().error === null);
    r.service.stop();
  });

  await section("hibernate: a done PR's quiet session ends, restores, and closes a day later", async () => {
    const r = harness({ refreshMs: 60_000 });
    for (const number of [12981, 12982, 12983, 12984, 12985, 12986]) r.gh.add(number);
    r.service.start();
    await settle();
    const merged = await readyRun(r, 12981);
    const busy = await readyRun(r, 12982);
    const typed = await readyRun(r, 12983);
    const open = await readyRun(r, 12984);
    const closed = await readyRun(r, 12985);
    const job = await readyRun(r, 12986);
    r.host.sessions.get(job.terminalId).foregroundJob = true;
    for (const number of [12981, 12982, 12983, 12986]) {
      r.gh.requested.delete(keyOf(number));
      r.gh.update(number, { state: "merged", mergedAt: iso(clock.now), closedAt: iso(clock.now) });
    }
    r.gh.requested.delete(keyOf(12985));
    r.gh.update(12985, { state: "closed", closedAt: iso(clock.now) });
    const mergedAt = clock.now;
    await advance(61_000);
    activity(r, busy.terminalId, "running");
    await advance(25 * 60_000);
    check("quiet: nothing hibernates inside 30 min of the merge", r.host.hibernations.length === 0, JSON.stringify(r.host.hibernations));
    r.host.sessions.get(typed.terminalId).inputAt = clock.now;
    await advance(6 * 60_000);
    const run = r.store.getRun(merged.id);
    const session = r.host.sessions.get(merged.terminalId);
    check("quiet: a merged PR's session unused for 30 min hibernates (run closed, terminal kept)",
      run.phase === "closed" && run.hibernated?.terminalId === merged.terminalId && Boolean(run.hibernated?.at) && Boolean(session?.hibernatedAt) && !session.closed,
      JSON.stringify({ phase: run.phase, hibernated: run.hibernated, at: session?.hibernatedAt }));
    check("quiet: so does a closed (unmerged) PR's", r.store.getRun(closed.id).phase === "closed" && Boolean(r.store.getRun(closed.id).hibernated));
    check("quiet: its notification resolves as cleared", r.notify.resolves.some(([id, reason]) => id === merged.id && reason === "cleared"));
    check("busy: a session mid-turn is never hibernated", r.store.getRun(busy.id).phase === "active" && !r.host.hibernations.includes(busy.terminalId));
    check("typed: a session typed into 6 min ago is not hibernated yet", r.store.getRun(typed.id).phase === "active" && !r.host.hibernations.includes(typed.terminalId));
    check("job: a shell job holding the tty keeps the session; the run never even flips closed",
      r.host.vets.includes(job.terminalId) && !r.host.hibernations.includes(job.terminalId) && r.store.getRun(job.id).phase === "active" && r.store.getRun(job.id).hibernated == null,
      JSON.stringify({ vets: r.host.vets.filter((id) => id === job.terminalId).length, phase: r.store.getRun(job.id).phase }));
    let snapshot = r.service.snapshot();
    let card = findCard(snapshot, 12981);
    check("card: the snapshot conforms to the contract", !shapeOk(() => assertSnapshotShape(snapshot)), shapeOk(() => assertSnapshotShape(snapshot)));
    eq("card: a hibernated session's card offers Restore", { primary: card?.primary, actions: card?.actions, live: card?.run?.live, state: card?.run?.state },
      { primary: "restore", actions: ["restore", "openOnGithub"], live: false, state: "closed" });
    check("card: the note says the session closed", /^merged \S+ · session closed$/.test(card?.note || ""), card?.note);

    await advance(30 * 60_000);
    check("typed: …and hibernates once it has sat 30 min since the input", r.store.getRun(typed.id).phase === "closed" && Boolean(r.store.getRun(typed.id).hibernated));
    check("job: the host is asked again only after 30 min", r.host.vets.filter((id) => id === job.terminalId).length === 2 && r.store.getRun(job.id).phase === "active");
    r.host.sessions.get(job.terminalId).foregroundJob = false;
    await advance(31 * 60_000);
    check("job: once the job ended, it hibernates", r.store.getRun(job.id).phase === "closed" && r.host.hibernations.includes(job.terminalId));
    await advance(2 * 3_600_000);
    check("busy: still running 2.5 h later, still not hibernated", r.store.getRun(busy.id).phase === "active" && !r.host.hibernations.includes(busy.terminalId));
    check("open: an open PR's session is never hibernated", r.store.getRun(open.id).phase === "active" && !r.host.hibernations.includes(open.terminalId));

    checkError("restore: a missing clientRequestId is invalid-request", await attempt(() => r.service.restoreRun(merged.id, {})), ROUTE.restore, "invalid-request");
    checkError("restore: an unknown run is 404 not-found", await attempt(() => r.service.restoreRun("review_00000000-0000-4000-8000-000000000009", { clientRequestId: rid() })), ROUTE.restore, "not-found");
    checkError("restore: a live session is 409 not-restorable", await attempt(() => r.service.restoreRun(open.id, { clientRequestId: rid() })), ROUTE.restore, "not-restorable");
    const restored = await r.service.restoreRun(merged.id, { clientRequestId: "restore-a" });
    const after = r.store.getRun(merged.id);
    check("restore: 202 {run} live again on the same terminal", restored.status === 202 && restored.body.run.live === true && restored.body.run.terminalId === merged.terminalId &&
      !shapeOk(() => assertRunShape(restored.body.run)), JSON.stringify({ status: restored.status, live: restored.body.run.live }));
    check("restore: the host woke that terminal; the run is active, the mark gone",
      r.host.restores.at(-1) === merged.terminalId && after.phase === "active" && after.closedAt === null && after.hibernated === null && !r.host.sessions.get(merged.terminalId).hibernatedAt);
    const replay = await r.service.restoreRun(merged.id, { clientRequestId: "restore-a" });
    check("restore: a replayed request answers 202 without waking twice", replay.status === 202 && r.host.restores.filter((id) => id === merged.terminalId).length === 1);
    await advance(25 * 60_000);
    check("restore: a restore is use (not hibernated again 25 min later)", r.store.getRun(merged.id).phase === "active" && r.host.hibernations.filter((id) => id === merged.terminalId).length === 1);
    card = findCard(r.service.snapshot(), 12981);
    eq("restore: the card opens the session again", { primary: card?.primary, live: card?.run?.live }, { primary: "open", live: true });
    await advance(6 * 60_000);
    check("restore: left unused again, it hibernates again", r.store.getRun(merged.id).phase === "closed" && r.host.hibernations.filter((id) => id === merged.terminalId).length === 2);

    // A refusal (a legacy dtach entry, a race) puts the run back and waits 30 min.
    const again = await r.service.restoreRun(merged.id, { clientRequestId: rid() });
    check("refused: restored for the refusal case", again.status === 202);
    r.host.refuseHibernate = true;
    await advance(31 * 60_000);
    const tries = r.host.hibernations.filter((id) => id === merged.terminalId).length;
    check("refused: a refused hibernation reverts the run", r.store.getRun(merged.id).phase === "active" && r.store.getRun(merged.id).hibernated === null && tries === 3, `${tries}`);
    await advance(20 * 60_000);
    check("refused: and is not retried for 30 min", r.host.hibernations.filter((id) => id === merged.terminalId).length === 3);
    r.host.refuseHibernate = false;
    await advance(12 * 60_000);
    check("refused: then it is", r.store.getRun(merged.id).phase === "closed" && r.host.hibernations.filter((id) => id === merged.terminalId).length === 4);

    // Close session on a hibernated run is final: the terminal goes, no Restore.
    const closedRun = await r.service.closeRun(closed.id, { clientRequestId: rid() });
    check("close: a hibernated run's Close session closes the terminal for good",
      closedRun.status === 200 && r.host.closes.includes(closed.terminalId) && r.store.getRun(closed.id).hibernated === null);
    card = findCard(r.service.snapshot(), 12985);
    check("close: …and its card has no Restore", card && card.primary === "link" && !card.actions.includes("restore"), JSON.stringify(card && { primary: card.primary, actions: card.actions }));

    // Restart (relaunch) on a hibernated run starts afresh and closes the old terminal.
    const relaunched = await r.service.restartRun(typed.id, { clientRequestId: rid() });
    const relaunchedRun = r.store.getRun(typed.id);
    check("restart: a hibernated run restarts in a new terminal, the old one closed, the mark cleared",
      relaunched.status === 202 && relaunchedRun.terminalId !== typed.terminalId && r.host.closes.includes(typed.terminalId) && relaunchedRun.hibernated === null && relaunchedRun.phase === "active");

    // The card outlives closedAt + 24 h by a day past the hibernation; then the
    // queue drops it and the terminal closes for good.
    const hibernatedAt = Date.parse(r.store.getRun(merged.id).hibernated.at);
    await advance(mergedAt + 24 * 3_600_000 + 10 * 60_000 - clock.now);
    card = findCard(r.service.snapshot(), 12981);
    check("retention: a day after the merge the card is still there with Restore", card?.primary === "restore" && Boolean(r.store.getTracked(IDENTITY_KEY)[keyOf(12981)]));
    await advance(hibernatedAt + 24 * 3_600_000 + 3 * 60_000 - clock.now);
    check("retention: a day after the hibernation the card is dropped", !findCard(r.service.snapshot(), 12981) && !r.store.getTracked(IDENTITY_KEY)[keyOf(12981)]);
    check("retention: …and the hibernated terminal is closed for good", r.host.closes.includes(merged.terminalId) && r.store.getRun(merged.id).hibernated === null);
    checkError("retention: then it is 409 not-restorable", await attempt(() => r.service.restoreRun(merged.id, { clientRequestId: rid() })), ROUTE.restore, "not-restorable");
    r.service.stop();
  });

  await section("hibernate: use before a restart counts", async () => {
    const r = harness({ refreshMs: 60_000 });
    r.gh.add(12991);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12991);
    r.gh.requested.delete(keyOf(12991));
    r.gh.update(12991, { state: "merged", mergedAt: iso(clock.now), closedAt: iso(clock.now) });
    await advance(61_000);
    r.host.refuseHibernate = true; // keep it alive past the quiet window
    await advance(35 * 60_000);
    r.host.refuseHibernate = false;
    r.reboot().start();
    await settle();
    await advance(20 * 60_000);
    check("restart: a session is not hibernated within 30 min of a restart (typing stamps are memory-only)", r.store.getRun(run.id).phase === "active");
    await advance(12 * 60_000);
    check("restart: …but is after", r.store.getRun(run.id).phase === "closed" && Boolean(r.store.getRun(run.id).hibernated));
    r.service.stop();
  });

  await section("a re-review Codex never picks up", async () => {
    const r = harness();
    r.gh.add(12930);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12930);
    const oldHead = sha("a", 12930);
    const newHead = sha("c", 12930);
    r.gh.update(12930, { headSha: newHead });
    await poll(r);
    await sendDriven(r, run.id, { kind: "reReview", clientRequestId: rid() });
    await advance(16_000);
    const view = runOf(r, run.id);
    const snapshot = r.service.snapshot();
    const card = findCard(snapshot, 12930);
    check("re-review/unconfirmed: after 15 s it is DIDN'T START with Retry, not a stuck RE-REVIEWING",
      view.state === "didnt-start" && card?.section === "failed" && card.primary === "retry" && !view.rereviewing &&
      view.headerText === "Codex didn't pick up the re-review — check the session", `${view.state}/${card?.section}`);
    check("re-review/unconfirmed: it holds no concurrency slot", snapshot.concurrency.active === 0, String(snapshot.concurrency.active));
    check("re-review/unconfirmed: the reviewed head is still the old one, so approve stays blocked on the new head",
      view.reviewedSha === oldHead && r.store.getRun(run.id).reviewedSha === oldHead && view.approveBlockedReason === "head-moved", `${view.reviewedSha}`);
    checkError("re-review/unconfirmed: a forced verdict is 409 not-started", await attempt(() => sendDriven(r, run.id, { kind: "approve", force: true, clientRequestId: rid() })), ROUTE.send, "not-started");
    const retried = await r.service.restartRun(run.id, { clientRequestId: rid() });
    check("re-review/unconfirmed: Retry relaunches a fresh review on the current head",
      retried.status === 202 && r.store.getRun(run.id).turns.at(-1).kind === "review" && r.store.getRun(run.id).reviewedSha === newHead);
    r.service.stop();
  });

  await section("notifications follow the verified account", async () => {
    const r = harness();
    r.gh.add(12940);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12940);
    check("account: the ready toast fired for the verified account", r.notify.upserts.filter((partial) => partial.localId === run.id).length === 1);
    r.gh.account = { id: "777", login: "someone-else", host: "github.com" };
    await poll(r);
    check("account: accepting a different account resolves the previous account's card",
      r.notify.resolves.some(([id, reason]) => id === run.id && reason === "cleared"), JSON.stringify(r.notify.resolves));
    check("account: the reconcile offers nothing of the previous account", r.service.notificationPartials().length === 0);
    r.service.stop();

    // Before the first verification no live toast fires; the announcement is
    // recorded and the reconcile offers it once the account is verified.
    const u = harness();
    u.gh.add(12941);
    u.service.start();
    await settle();
    const pending = (await u.service.startRun({ repository: REPO, number: 12941, clientRequestId: rid() })).body.run;
    await advance(1_000);
    activity(u, pending.terminalId, "running");
    u.gh.identityError = ghError("github_unavailable", "GitHub didn't answer.");
    u.reboot().start();
    await settle();
    await advance(5_000);
    activity(u, pending.terminalId, "finished");
    await advance(8_100);
    const endedAt = Date.parse(u.store.getRun(pending.id).turns.at(-1).endedAt);
    check("account: with no verified account the ready toast does not fire", !u.notify.upserts.some((partial) => partial.localId === pending.id));
    check("account: …but the turn is recorded as announced", u.store.getRun(pending.id).notifiedTurnSeq === 1 && u.store.getRun(pending.id).notifiedTs === endedAt);
    check("account: the reconcile offers nothing before verification", u.service.notificationPartials().length === 0);
    activity(u, pending.terminalId, "waiting");
    check("account: an unverified wait does not toast either", !u.notify.upserts.some((partial) => partial.localId === pending.id));
    activity(u, pending.terminalId, "finished");
    u.gh.identityError = null;
    await poll(u);
    const offered = u.service.notificationPartials().filter((partial) => partial.localId === pending.id);
    check("account: once verified the reconcile offers the ready card with the turn-end ts",
      offered.length === 1 && offered[0].type === "review-ready" && offered[0].ts === endedAt, JSON.stringify(offered));
    u.service.stop();
  });

  await section("ready toasts survive a restart", async () => {
    const r = harness();
    for (const number of [12950, 12951, 12952]) r.gh.add(number);
    r.service.start();
    await settle();
    const launch = async (number) => (await r.service.startRun({ repository: REPO, number, clientRequestId: rid() })).body.run;
    const ended = await launch(12950);
    const midTurn = await launch(12951);
    const repeated = await launch(12952);
    await advance(1_000);
    for (const run of [ended, midTurn, repeated]) activity(r, run.terminalId, "running");
    await advance(5_000);
    activity(r, ended.terminalId, "finished");
    activity(r, repeated.terminalId, "finished");
    await advance(3_000); // the restart lands inside the 8 s settle
    r.reboot().start();
    await settle();
    // The host replays what it saw while the server was down: a spooled Codex
    // stop (a finished edge with fresh completion evidence) for the mid-turn
    // session, a repeated finished edge for another.
    activity(r, midTurn.terminalId, "finished");
    activity(r, repeated.terminalId, "finished");
    const toasts = (run) => r.notify.upserts.filter((partial) => partial.localId === run.id && partial.type === "review-ready");
    await advance(7_900);
    check("restart/ready: nothing toasts before the 8 s settle", [ended, midTurn, repeated].every((run) => toasts(run).length === 0));
    await advance(300);
    check("restart/ready: a turn that ended just before the restart toasts exactly once, with its turn end",
      toasts(ended).length === 1 && toasts(ended)[0].ts === Date.parse(r.store.getRun(ended.id).turns.at(-1).endedAt), String(toasts(ended).length));
    check("restart/ready: a completion replayed after the restart stamps the turn end and toasts once",
      r.store.getRun(midTurn.id).turns.at(-1).endedAt !== null && toasts(midTurn).length === 1);
    await advance(60_000);
    check("restart/ready: the re-armed timer and a repeated edge still toast once each",
      toasts(ended).length === 1 && toasts(midTurn).length === 1 && toasts(repeated).length === 1, JSON.stringify([ended, midTurn, repeated].map((run) => toasts(run).length)));
    r.service.stop();
  });

  await section("asking cards retire when the wait ends", async () => {
    const r = harness();
    for (const number of [12960, 12961, 12962, 12963, 12964]) r.gh.add(number);
    r.service.start();
    await settle();
    const launch = async (number) => (await r.service.startRun({ repository: REPO, number, clientRequestId: rid() })).body.run;
    const runs = [await launch(12960), await launch(12961), await launch(12962), await launch(12963)];
    const [answered, idled, downgraded, waiting] = runs;
    await advance(1_000);
    for (const run of runs) activity(r, run.terminalId, "running");
    await advance(2_000);
    for (const run of runs) activity(r, run.terminalId, "waiting");
    const cleared = (run) => r.notify.resolves.filter(([id, reason]) => id === run.id && reason === "cleared").length;
    check("asking: every wait toasted review-asking", runs.every((run) => r.notify.upserts.some((partial) => partial.localId === run.id && partial.type === "review-asking")));
    await advance(1_000);
    activity(r, answered.terminalId, "finished");
    check("asking: a wait that ends in a finished turn resolves its asking card", cleared(answered) === 1);
    activity(r, idled.terminalId, "idle");
    check("asking: a wait that ends any other way resolves it too", cleared(idled) === 1 && r.store.getRun(idled.id).askingTs === null);
    await advance(8_100);
    const ready = r.notify.upserts.filter((partial) => partial.localId === answered.id);
    check("asking: …and the finished turn's ready card follows with a later ts",
      ready.length === 2 && ready[1].type === "review-ready" && ready[1].ts > ready[0].ts);
    // A restore downgrade never reaches onTerminalActivity.
    r.host.sessions.get(downgraded.terminalId).activity = { state: "idle" };
    // An asking card an older server recorded (no askingTs on the run).
    const olderServer = await launch(12964); // the finished run freed a slot
    await advance(1_000);
    activity(r, olderServer.terminalId, "running");
    await advance(2_000);
    activity(r, olderServer.terminalId, "waiting");
    const { askingTs: _askingTs, ...unrecorded } = r.store.getRun(olderServer.id);
    r.store.saveRun(unrecorded);
    r.host.sessions.get(olderServer.terminalId).activity = { state: "idle" };
    check("asking: before the restart neither remaining card was cleared", [downgraded, waiting, olderServer].every((run) => cleared(run) === 0));
    r.reboot().start();
    await settle();
    check("asking: at start a card whose session no longer waits is resolved", cleared(downgraded) === 1 && r.store.getRun(downgraded.id).askingTs === null);
    check("asking: …a session still waiting keeps its card", cleared(waiting) === 0 && Number.isFinite(r.store.getRun(waiting.id).askingTs));
    check("asking: …an older server's asking card on an unfinished turn is resolved too", cleared(olderServer) === 1 && !Object.hasOwn(r.store.getRun(olderServer.id), "askingTs"));
    check("asking: …a ready card already shown for an ended turn is left alone", cleared(answered) === 1, String(cleared(answered)));
    r.service.stop();
  });

  await section("Enter is never pressed into the shell", async () => {
    const r = harness();
    r.gh.add(12970);
    r.gh.add(12971);
    r.service.start();
    await settle();
    const pasted = (from) => r.host.writes.slice(from);
    const run = await readyRun(r, 12970);
    const session = r.host.sessions.get(run.terminalId);
    r.host.onWrite = (target, data) => { if (target === session && data.startsWith("\x1b[200~")) session.codexForeground = false; };
    let from = r.host.writes.length;
    const exited = await attempt(() => sendDriven(r, run.id, { kind: "postFindings", clientRequestId: rid() }));
    r.host.onWrite = null;
    checkError("send: Codex exiting during the paste gap is 409 exited", exited, ROUTE.send, "exited");
    check("send: …the paste was written but Enter never was",
      pasted(from).length === 1 && pasted(from)[0].data.startsWith("\x1b[200~") && !pasted(from).some((write) => write.data === "\r"));
    check("send: …and no verdict or turn was recorded", r.store.getRun(run.id).verdict === null && r.store.getRun(run.id).turns.length === 1);
    const other = await readyRun(r, 12971);
    const otherSession = r.host.sessions.get(other.terminalId);
    r.host.onWrite = (target, data) => { if (target === otherSession && data.startsWith("\x1b[200~")) otherSession.exitedAt = clock.now; };
    from = r.host.writes.length;
    const gone = await attempt(() => sendDriven(r, other.id, { kind: "approve", clientRequestId: rid() }));
    r.host.onWrite = null;
    checkError("send: the pty exiting during the paste gap is 409 no-session", gone, ROUTE.send, "no-session");
    check("send: …no Enter and no verdict", !pasted(from).some((write) => write.data === "\r") && r.store.getRun(other.id).verdict === null);
    r.service.stop();
  });

  // --- spawn failure and gh-error ------------------------------------------------
  await section("spawn failure", async () => {
    const f = harness();
    f.gh.add(12801);
    f.service.start();
    await settle();
    f.host.failSpawn = true;
    checkError("launch: a failed spawn is 500 internal", await attempt(() => f.service.startRun({ repository: REPO, number: 12801, clientRequestId: "fail-1" })), ROUTE.runs, "internal");
    const failed = f.store.currentRunFor(IDENTITY_KEY, keyOf(12801));
    check("launch: the record is kept as failed and its request id released", failed?.state === "failed" && !failed.clientRequests.some((item) => item.id === "fail-1"));
    f.host.failSpawn = false;
    const retry = await f.service.startRun({ repository: REPO, number: 12801, clientRequestId: "fail-1" });
    check("launch: retry relaunches the same record (202)", retry.status === 202 && retry.body.run.id === failed.id && f.host.sessions.has(retry.body.run.terminalId));
    f.service.stop();

    // terminal-host.js with no zsh for the agent launch (phase 3 increment
    // 3.24): 409 zsh-missing on a launch and on a restart, nothing registered.
    const z = harness();
    z.gh.add(12803);
    z.service.start();
    await settle();
    const zshMissing = () => Object.assign(new Error("zsh is not installed, and agent sessions run in zsh."), { status: 409, code: "zsh-missing" });
    z.host.failSpawn = zshMissing();
    checkError("launch: no zsh is 409 zsh-missing", await attempt(() => z.service.startRun({ repository: REPO, number: 12803, clientRequestId: "zsh-1" })), ROUTE.runs, "zsh-missing");
    const zshFailed = z.store.currentRunFor(IDENTITY_KEY, keyOf(12803));
    check("launch: no zsh keeps the record as failed, its request id released",
      zshFailed?.state === "failed" && !zshFailed.clientRequests.some((item) => item.id === "zsh-1") && z.host.sessions.size === 0);
    z.host.failSpawn = false;
    const started = await z.service.startRun({ repository: REPO, number: 12803, clientRequestId: "zsh-1" });
    z.host.failSpawn = zshMissing();
    checkError("restart: no zsh is 409 zsh-missing", await attempt(() => z.service.restartRun(started.body.run.id, { clientRequestId: rid() })), ROUTE.restart, "zsh-missing");
    const kept = z.store.getRun(started.body.run.id);
    check("restart: no zsh keeps the run on its live terminal", kept?.terminalId === started.body.run.terminalId && z.host.sessions.has(kept.terminalId),
      JSON.stringify({ terminalId: kept?.terminalId }));
    z.host.failSpawn = false;
    z.service.stop();

    const g = harness();
    g.gh.add(12802);
    g.gh.pullError = ghError("github_timeout", "GitHub timed out.");
    g.service.start();
    await settle();
    checkError("launch: no head (detail unreadable) is 502 gh-error", await attempt(() => g.service.startRun({ repository: REPO, number: 12802, clientRequestId: rid() })), ROUTE.runs, "gh-error");
    check("launch: nothing was spawned for a gh-error", g.host.spawns.length === 0);
    g.service.stop();
  });

  // --- (l) a review posted outside the verdict buttons settles the run --------
  await section("posted outside the buttons", async () => {
    const r = harness();
    for (const number of [12970, 12971, 12972, 12973]) r.gh.add(number);
    r.service.start();
    await settle();
    const readyToasts = (run) => r.notify.upserts.filter((partial) => partial.localId === run.id && partial.type === "review-ready");
    const resolvesOf = (run) => r.notify.resolves.filter(([id]) => id === run.id);

    // 1. Toasted READY, then Codex posts the review with gh (no verdict button).
    const toasted = await readyRun(r, 12970);
    check("posted: the finished turn toasted review-ready once", readyToasts(toasted).length === 1 && runOf(r, toasted.id).state === "ready");
    r.gh.review(12970, "COMMENTED");
    r.gh.requested.delete(keyOf(12970)); // GitHub drops a reviewer who submits a review
    const resolvedBefore = resolvesOf(toasted).length;
    await poll(r);
    const view = runOf(r, toasted.id);
    check("posted: the next poll settles the run as posted (verdict stays null, still sendable)",
      view.state === "posted" && view.verdict === null && view.canSend === true && view.headerText.startsWith("you posted COMMENTED"), JSON.stringify([view.state, view.headerText]));
    const card = findCard(r.service.snapshot(), 12970);
    check("posted: the card waits on the author · COMMENTED ✓ [open]",
      card?.section === "waitingOnAuthor" && card.tag.kind === "commented" && card.tag.label.startsWith("COMMENTED ✓") && card.primary === "open" && card.run.state === "posted",
      JSON.stringify(card && [card.section, card.tag.label, card.primary]));
    check("posted: the Review ready card resolves once", resolvesOf(toasted).length === resolvedBefore + 1 && resolvesOf(toasted).at(-1)[1] === "superseded");
    check("posted: notifiedTs is cleared, the turn stays announced, nothing synthesized is persisted",
      r.store.getRun(toasted.id).notifiedTs === null && r.store.getRun(toasted.id).notifiedTurnSeq === 1 && r.store.getRun(toasted.id).verdict === null &&
      r.store.getRun(toasted.id).state === "finished");
    check("posted: the reconcile floor no longer offers the ready card", !r.service.notificationPartials().some((partial) => partial.localId === toasted.id));
    await poll(r);
    check("posted: a later poll does not resolve it again (idempotent)", resolvesOf(toasted).length === resolvedBefore + 1);
    check("posted: the RunView conforms to the contract", !shapeOk(() => assertRunShape(runOf(r, toasted.id))));

    // 2. The review lands while Codex is still working; the finished turn never toasts.
    const quiet = (await r.service.startRun({ repository: REPO, number: 12971, clientRequestId: rid() })).body.run;
    await advance(1_000);
    activity(r, quiet.terminalId, "running");
    r.gh.review(12971, "APPROVED");
    r.gh.requested.delete(keyOf(12971));
    await poll(r);
    check("posted: a review during a running turn keeps it reviewing", runOf(r, quiet.id).state === "reviewing");
    activity(r, quiet.terminalId, "finished");
    await advance(9_000);
    check("posted: the turn that posted it ends settled, without a Review ready toast",
      readyToasts(quiet).length === 0 && runOf(r, quiet.id).state === "posted" && r.store.getRun(quiet.id).notifiedTurnSeq === 1);

    // 3. A poll inside the 8 s settle cancels the pending toast.
    const pending = (await r.service.startRun({ repository: REPO, number: 12972, clientRequestId: rid() })).body.run;
    await advance(1_000);
    activity(r, pending.terminalId, "running");
    await advance(5_000);
    r.gh.review(12972, "COMMENTED");
    r.gh.requested.delete(keyOf(12972));
    activity(r, pending.terminalId, "finished");
    await poll(r); // 3.1 s into the settle
    await advance(10_000);
    check("posted: a poll inside the ready settle stops the toast", readyToasts(pending).length === 0 && runOf(r, pending.id).state === "posted");

    // 4. A turn that ended just before a restart, already reviewed: restore never re-arms it.
    const restored = (await r.service.startRun({ repository: REPO, number: 12973, clientRequestId: rid() })).body.run;
    await advance(1_000);
    activity(r, restored.terminalId, "running");
    r.gh.review(12973, "COMMENTED");
    r.gh.requested.delete(keyOf(12973));
    await poll(r); // persists the tracked entry's review evidence
    activity(r, restored.terminalId, "finished");
    await advance(2_000); // the restart lands inside the 8 s settle
    const upsertsBefore = r.notify.upserts.length;
    const callsBefore = r.gh.calls.length;
    r.reboot().start();
    await settle();
    const first = r.service.snapshot();
    check("posted/restart: the first poll after the restart reads none of their reviews",
      !r.gh.calls.slice(callsBefore).some(([name]) => name === "listReviews"), JSON.stringify(r.gh.calls.slice(callsBefore)));
    // 12971 was approved (APPROVED section); the others posted findings (waiting on the author).
    check("posted/restart: the persisted review evidence alone still settles every posted run",
      [12970, 12971, 12972, 12973].every((number) => findCard(first, number)?.section === (number === 12971 ? "approved" : "waitingOnAuthor")
        && findCard(first, number).run.state === "posted"),
      JSON.stringify([12970, 12971, 12972, 12973].map((number) => findCard(first, number)?.run?.state)));
    await advance(30_000);
    check("posted/restart: restoreNotifications re-arms no ready toast (and the floor offers none)",
      r.notify.upserts.length === upsertsBefore && !r.service.notificationPartials().some((partial) => partial.type === "review-ready"),
      JSON.stringify(r.notify.upserts.slice(upsertsBefore)));
    check("posted/restart: the restored turn is marked announced", r.store.getRun(restored.id).notifiedTurnSeq === 1 && r.store.getRun(restored.id).notifiedTs == null);

    // 5. A re-review after the posted review is a new turn: the older review never settles it.
    await poll(r);
    await sendDriven(r, toasted.id, { kind: "reReview", clientRequestId: rid() });
    activity(r, toasted.terminalId, "running");
    check("posted: a re-review turn runs (the older review does not settle it)", runOf(r, toasted.id).state === "reviewing");
    await advance(5_000);
    activity(r, toasted.terminalId, "finished");
    await advance(8_100);
    check("posted: the finished re-review is READY and toasts again", runOf(r, toasted.id).state === "ready" && readyToasts(toasted).length === 2,
      JSON.stringify([runOf(r, toasted.id).state, readyToasts(toasted).length]));
    const reTurn = r.store.getRun(toasted.id).turns.at(-1);
    check("posted: the re-review turn records the review known when it started (priorReviewId)",
      reTurn.kind === "reReview" && reTurn.priorReviewId === r.gh.reviews.get(keyOf(12970)).at(-1).id, JSON.stringify(reTurn));
    r.service.stop();
  });

  // --- (l2) Codex posts the review just before its turn ends, before any poll --
  await section("inline findings", async () => {
    const r = harness();
    for (const number of [12990, 12991, 12992]) r.gh.add(number);
    r.service.start();
    await settle();

    // Codex posts Post findings as an empty COMMENTED review whose findings are inline threads.
    const found = await readyRun(r, 12990);
    await sendDriven(r, found.id, { kind: "postFindings", clientRequestId: rid() });
    r.gh.review(12990, "COMMENTED", { bodyLength: 0, inlineComments: 2 });
    r.gh.requested.delete(keyOf(12990));
    await advance(15_000);
    const matched = runOf(r, found.id);
    check("inline: an empty COMMENTED review opening inline threads matches Post findings",
      matched.verdict?.readback.status === "matched" && matched.verdict.readback.review?.state === "COMMENTED" && matched.state === "matched", JSON.stringify(matched.verdict?.readback));
    const card = findCard(r.service.snapshot(), 12990);
    check("inline: the card waits on the author · COMMENTED ✓", card?.section === "waitingOnAuthor" && card.tag.label.startsWith("COMMENTED ✓"), JSON.stringify(card && [card.section, card.tag.label]));

    // A thread reply alone is not the findings.
    const reply = await readyRun(r, 12991);
    await sendDriven(r, reply.id, { kind: "postFindings", clientRequestId: rid() });
    r.gh.review(12991, "COMMENTED", { bodyLength: 0, inlineComments: 0 });
    await advance(15_000);
    check("inline: an empty COMMENTED review that only answers threads keeps posting", runOf(r, reply.id).verdict?.readback.status === "posting");

    // The #13158 shape: the readback timers ran out before the findings were
    // recognized; the next poll's detail read settles the late verdict.
    const late = await readyRun(r, 12992);
    await sendDriven(r, late.id, { kind: "postFindings", clientRequestId: rid() });
    await advance(300_000);
    check("inline: no recognizable review for 5 minutes is posting-late", runOf(r, late.id).state === "posting-late");
    r.gh.review(12992, "COMMENTED", { bodyLength: 0, inlineComments: 3 });
    await advance(70_000);
    await poll(r);
    check("inline: the next poll settles a late verdict once the findings are recognized", runOf(r, late.id).verdict?.readback.status === "matched" && runOf(r, late.id).state === "matched");

    const reads = r.gh.calls.filter(([name]) => name === "listReviews");
    check("inline: every review read names the verified viewer (poll detail and readback)",
      reads.length > 0 && reads.every(([, , viewerId]) => String(viewerId) === ACCOUNT.id), JSON.stringify(reads.filter(([, , viewerId]) => String(viewerId) !== ACCOUNT.id)));

    // After a restart the inline counts are unknown again. When one can't be
    // read, listReviews fails like a failed page: the persisted review keeps
    // the closed PR waiting on its author (never NEW, never untracked).
    await r.service.closeRun(found.id, { clientRequestId: rid() });
    await poll(r);
    await poll(r);
    check("inline: the closed findings PR waits on the author with its review persisted",
      findCard(r.service.snapshot(), 12990)?.section === "waitingOnAuthor" && r.store.getTracked(IDENTITY_KEY)[keyOf(12990)]?.myReview?.state === "COMMENTED");
    r.gh.reviewsErrors.set(keyOf(12990), ghError("github_unavailable", "More inline review comments to read; the next read continues."));
    r.reboot().start();
    await settle();
    await advance(6 * 60_000);
    const failedFrom = r.gh.calls.length;
    await poll(r);
    await poll(r);
    const failedReads = r.gh.calls.slice(failedFrom).filter(([name, key]) => name === "listReviews" && key === keyOf(12990)).length;
    const kept = findCard(r.service.snapshot(), 12990);
    check("inline: a failed review read after a restart keeps the card and the evidence",
      failedReads > 0 && kept?.section === "waitingOnAuthor" && kept.tag.kind === "commented" && r.store.getTracked(IDENTITY_KEY)[keyOf(12990)]?.myReview?.state === "COMMENTED",
      JSON.stringify([failedReads, kept && [kept.section, kept.tag.kind]]));
    r.gh.reviewsErrors.clear();
    await advance(6 * 60_000);
    await poll(r);
    check("inline: the next good read keeps it waiting on the author", findCard(r.service.snapshot(), 12990)?.section === "waitingOnAuthor");
    r.service.stop();

    // Without a restart: the PR was read with no review, then the viewer posts
    // inline findings outside the app and the read on the poll where the PR
    // leaves the search fails. The older in-memory list must not stand in.
    const s = harness();
    s.gh.add(12993);
    s.service.start();
    await settle();
    await poll(s);
    s.gh.review(12993, "COMMENTED", { bodyLength: 0, inlineComments: 2 });
    s.gh.requested.delete(keyOf(12993));
    s.gh.update(12993, {});
    s.gh.reviewsErrors.set(keyOf(12993), ghError("github_unavailable", "comments read failed"));
    await advance(60_000);
    await poll(s);
    s.gh.reviewsErrors.clear();
    await advance(60_000);
    await poll(s);
    await advance(60_000);
    await poll(s);
    check("inline: a failed read while an older list is in memory never untracks the PR", Boolean(s.store.getTracked(IDENTITY_KEY)[keyOf(12993)]) && Boolean(findCard(s.service.snapshot(), 12993)),
      JSON.stringify(findCard(s.service.snapshot(), 12993)?.section));
    await advance(5 * 60_000);
    await poll(s);
    check("inline: …and the next read settles it waiting on the author", findCard(s.service.snapshot(), 12993)?.section === "waitingOnAuthor");
    s.service.stop();
  });

  await section("posted before the ready toast", async () => {
    const r = harness();
    for (const number of [12980, 12981]) r.gh.add(number);
    r.service.start();
    await settle();
    const readyToasts = (run) => r.notify.upserts.filter((partial) => partial.localId === run.id && partial.type === "review-ready");

    // The #12794 timing: the review lands 20 s before the turn ends; the
    // next poll is far away, so only the ready check's own read can see it.
    const run = (await r.service.startRun({ repository: REPO, number: 12980, clientRequestId: rid() })).body.run;
    await advance(1_000);
    activity(r, run.terminalId, "running");
    await advance(5_000);
    r.gh.review(12980, "COMMENTED");
    await advance(20_000);
    activity(r, run.terminalId, "finished");
    const callsBefore = r.gh.calls.length;
    await advance(8_100);
    const reads = r.gh.calls.slice(callsBefore).filter(([name, key]) => name === "listReviews" && key === keyOf(12980));
    check("posted/ready: the ready check reads that PR's reviews once (read-only, no poll)",
      reads.length === 1 && !r.gh.calls.slice(callsBefore).some(([name]) => name === "listRequested"), JSON.stringify(r.gh.calls.slice(callsBefore)));
    check("posted/ready: no Review ready toast (no OS push) for a turn that posted the viewer's review",
      readyToasts(run).length === 0 && runOf(r, run.id).state === "posted", JSON.stringify([readyToasts(run).length, runOf(r, run.id).state]));
    check("posted/ready: the turn is announced and the review kept on the tracked entry (survives a restart)",
      r.store.getRun(run.id).notifiedTurnSeq === 1 && r.store.getRun(run.id).notifiedTs == null &&
      r.store.getTracked(r.store.getRun(run.id).identityKey)[keyOf(12980)]?.myReview?.state === "COMMENTED");

    // Without a review the same read finds nothing and the toast fires as before.
    const plain = await readyRun(r, 12981);
    check("posted/ready: a turn without a review still toasts READY after its reviews read",
      readyToasts(plain).length === 1 && runOf(r, plain.id).state === "ready" &&
      r.gh.calls.some(([name, key]) => name === "listReviews" && key === keyOf(12981)));

    // Codex then exits while the shell stays open: the settled run keeps a resume path.
    const session = r.host.sessions.get(run.terminalId);
    Object.assign(session, { codexForeground: false, agentSessionId: "019a0000-0000-7000-8000-000000000001", canResume: true });
    r.service.snapshot(); // first observation starts the absence clock
    await advance(10_500);
    const exited = runOf(r, run.id);
    check("posted/resume: Codex gone for 10 s stays posted (WAITING ON AUTHOR) with exited {canResume:true}",
      exited.state === "posted" && exited.exited?.canResume === true && exited.sendBlockedReason === "exited" && !shapeOk(() => assertRunShape(exited)),
      JSON.stringify([exited.state, exited.exited, exited.sendBlockedReason]));
    const card = findCard(r.service.snapshot(), 12980);
    check("posted/resume: the card offers resume", card?.section === "waitingOnAuthor" && card.actions.includes("resume"), JSON.stringify(card?.actions));
    const resumesBefore = r.host.resumes.length;
    const resumed = await r.service.resumeRun(run.id, { clientRequestId: rid() });
    check("posted/resume: resumeRun accepts it (202) and types the resume command", resumed.status === 202 && r.host.resumes.length === resumesBefore + 1);
    r.service.stop();
  });

  // The #13158 shape: findings posted and matched, Codex later
  // exited with the shell kept, then the author re-requested. Re-review used to
  // paste into the bare shell's session and fail 'exited' with nothing else on
  // offer; a start now relaunches the run in a fresh session.
  await section("re-review after Codex exited", async () => {
    const r = harness();
    r.gh.add(12986);
    r.service.start();
    await settle();
    const run = await readyRun(r, 12986);
    await sendDriven(r, run.id, { kind: "postFindings", clientRequestId: rid() });
    activity(r, run.terminalId, "running");
    await advance(2_000);
    activity(r, run.terminalId, "finished");
    r.gh.review(12986, "COMMENTED");
    r.gh.requested.delete(keyOf(12986));
    await advance(15_000);
    check("exited/re-review: the posted findings matched", runOf(r, run.id).state === "matched");

    const session = r.host.sessions.get(run.terminalId);
    Object.assign(session, { codexForeground: false, agentSessionId: "019a0000-0000-7000-8000-000000000002", canResume: true });
    r.service.snapshot(); // first observation starts the absence clock
    await advance(10_500);
    const exited = runOf(r, run.id);
    check("exited/re-review: Codex gone for 10 s stays matched, live, exited {canResume:true}, blocked 'exited'",
      exited.state === "matched" && exited.live && exited.exited?.canResume === true && exited.sendBlockedReason === "exited" && !shapeOk(() => assertRunShape(exited)),
      JSON.stringify([exited.state, exited.live, exited.exited, exited.sendBlockedReason]));
    const resumesBefore = r.host.resumes.length;
    const resumed = await r.service.resumeRun(run.id, { clientRequestId: rid() });
    check("exited/re-review: resumeRun accepts a matched run whose Codex exited (202)", resumed.status === 202 && r.host.resumes.length === resumesBefore + 1);
    r.service.snapshot(); // the resume reset the absence clock; Codex never came back
    await advance(10_500);

    r.gh.update(12986, { headSha: sha("c", 12986) });
    r.gh.rerequest(12986);
    await poll(r);
    const card = findCard(r.service.snapshot(), 12986);
    check("exited/re-review: re-requested → RE-REQUESTED [reReview] on the exited live run",
      card?.tag.kind === "re-requested" && card.primary === "reReview" && card.run?.live === true && card.run.exited?.canResume === true,
      JSON.stringify(card && { tag: card.tag.kind, primary: card.primary, exited: card.run?.exited }));
    const writesBefore = r.host.writes.length;
    checkError("exited/re-review: a reReview send into the bare shell is still refused 409 exited",
      await attempt(() => sendDriven(r, run.id, { kind: "reReview", clientRequestId: rid() })), ROUTE.send, "exited");
    check("exited/re-review: …and types nothing", r.host.writes.length === writesBefore);

    const spawnsBefore = r.host.spawns.length;
    const started = await r.service.startRun({ repository: REPO, number: 12986, clientRequestId: rid() });
    const after = runOf(r, run.id);
    check("exited/re-review: start relaunches the same run in a fresh session (202 reused:false), not a reuse",
      started.status === 202 && started.body.reused === false && started.body.run.id === run.id && r.host.spawns.length === spawnsBefore + 1 &&
        after.terminalId !== run.terminalId && after.terminalId === r.host.spawns.at(-1).id,
      JSON.stringify({ status: started.status, reused: started.body.reused, spawns: r.host.spawns.length - spawnsBefore }));
    check("exited/re-review: the old shell is closed and kept as an older session",
      r.host.closes.includes(run.terminalId) && after.olderSessions.some((older) => older.terminalId === run.terminalId),
      JSON.stringify(after.olderSessions));
    check("exited/re-review: the fresh session is launching a review of the new head (exited cleared)",
      after.state === "launching" && after.exited === null && after.reviewedSha === sha("c", 12986),
      JSON.stringify([after.state, after.exited, after.reviewedSha]));
    const again = await r.service.startRun({ repository: REPO, number: 12986, clientRequestId: rid() });
    check("exited/re-review: a second start reuses the fresh live session (200 reused:true)",
      again.status === 200 && again.body.reused === true && r.host.spawns.length === spawnsBefore + 1);
    r.service.stop();
  });

  // --- 3.15: the click's userAction reaches every typing or launching dep -------
  await section("click threading", async () => {
    const T = Object.freeze({ click: "fixture" });
    const reservations = [];
    let seq = 0;
    const r = harness({
      refreshMs: 60_000,
      reserveLaunchId: (userAction) => {
        reservations.push(userAction);
        return `00000000-0000-4000-8000-000000c1c${String(++seq).padStart(3, "0")}`;
      },
    });
    for (const number of [12991, 12992]) r.gh.add(number);
    r.service.start();
    await settle();
    // D5: the reservation is taken at the handler's entry, before the first
    // await (gh reads, the per-PR queue), so a slow launch never reserves late.
    const startP = r.service.startRun({ repository: REPO, number: 12991, clientRequestId: rid() }, { userAction: T });
    check("click: startRun reserves before its first await (D5)", reservations.length === 1, String(reservations.length));
    const started = await startP;
    const run = started.body.run;
    check("click: startRun reserves once with the click's token and spawns with that id",
      reservations.length === 1 && reservations[0] === T && r.host.spawns.at(-1).id === run.terminalId && run.terminalId === "00000000-0000-4000-8000-000000c1c001",
      JSON.stringify({ reservations: reservations.length, spawn: r.host.spawns.at(-1)?.id, terminal: run.terminalId }));
    await advance(1_000);
    activity(r, run.terminalId, "running");
    await advance(5_000);
    activity(r, run.terminalId, "finished");
    await advance(8_100);
    const restartP = r.service.restartRun(run.id, { clientRequestId: rid() }, { userAction: T });
    check("click: restartRun reserves before its first await (D5)", reservations.length === 2, String(reservations.length));
    const restarted = await restartP;
    check("click: restartRun reserves once more with the token and spawns with the new id",
      restarted.status === 202 && reservations.length === 2 && reservations[1] === T &&
        r.host.spawns.at(-1).id === "00000000-0000-4000-8000-000000c1c002" && runOf(r, run.id).terminalId === r.host.spawns.at(-1).id,
      JSON.stringify({ status: restarted.status, reservations: reservations.length, spawn: r.host.spawns.at(-1)?.id }));
    const terminalId = runOf(r, run.id).terminalId;
    await advance(1_000);
    activity(r, terminalId, "running");
    await advance(5_000);
    activity(r, terminalId, "finished");
    await advance(8_100);
    const writesBefore = r.host.writes.length;
    let sent = false;
    const pending = r.service.sendRun(run.id, { kind: "postFindings", clientRequestId: rid() }, { userAction: T }).finally(() => { sent = true; });
    pending.catch(() => {});
    for (let elapsed = 0; elapsed < 10_000 && !sent; elapsed += 100) {
      await settle();
      if (!sent) await advance(100);
    }
    await pending.catch(() => {});
    const sendWrites = r.host.writes.slice(writesBefore);
    check("click: sendRun passes the token to the paste and to the Enter",
      sendWrites.length === 2 && sendWrites.every((write) => write.userAction === T) && sendWrites[1].data === "\r",
      JSON.stringify(sendWrites.map((write) => ({ data: write.data.slice(0, 12), token: write.userAction === T }))));
    const session = r.host.sessions.get(terminalId);
    Object.assign(session, { codexForeground: false, agentSessionId: "019a0000-0000-7000-8000-000000000c1c", canResume: true });
    r.service.snapshot(); // first observation starts the absence clock
    await advance(10_500);
    await r.service.resumeRun(run.id, { clientRequestId: rid() }, { userAction: T });
    check("click: resumeRun passes the token to the resume", r.host.resumeActions?.at(-1) === T && r.host.resumes.at(-1) === terminalId);
    r.service.stop();

    // No reserveLaunchId (and no click context): a fresh UUID, and the deps see undefined.
    const plain = harness();
    plain.gh.add(12993);
    plain.service.start();
    await settle();
    const fresh = (await plain.service.startRun({ repository: REPO, number: 12993, clientRequestId: rid() })).body.run;
    check("click: without reserveLaunchId the spawn gets a fresh UUID", UUID.test(fresh.terminalId) && plain.host.spawns.at(-1).id === fresh.terminalId);
    await advance(1_000);
    activity(plain, fresh.terminalId, "running");
    await advance(5_000);
    activity(plain, fresh.terminalId, "finished");
    await advance(8_100);
    const plainBefore = plain.host.writes.length;
    await sendDriven(plain, fresh.id, { kind: "postFindings", clientRequestId: rid() }).catch(() => {});
    check("click: a send without a context passes undefined",
      plain.host.writes.length > plainBefore && plain.host.writes.slice(plainBefore).every((write) => write.userAction === undefined));
    plain.service.stop();

    // A hibernation sweep (a timer) reserves, spawns, types and resumes nothing.
    const sweep = harness({ refreshMs: 60_000, reserveLaunchId: (userAction) => { reservations.push(userAction); return "00000000-0000-4000-8000-000000c1cfff"; } });
    sweep.gh.add(12994);
    sweep.service.start();
    await settle();
    const done = await readyRun(sweep, 12994);
    const counts = () => ({ reservations: reservations.length, spawns: sweep.host.spawns.length, writes: sweep.host.writes.length, resumes: sweep.host.resumes.length });
    const before = counts();
    sweep.gh.requested.delete(keyOf(12994));
    sweep.gh.update(12994, { state: "merged", mergedAt: iso(clock.now), closedAt: iso(clock.now) });
    await advance(61_000);
    await advance(32 * 60_000);
    check("click: the sweep hibernated the done PR's session", sweep.host.hibernations.includes(done.terminalId));
    eq("click: …and recorded no reservation, spawn, write or resume", counts(), before);
    sweep.service.stop();
  });

  // --- migration of the live-shaped legacy fixture ----------------------------
  await section("migration", async () => {
    const live = ["bc000004-0000-4000-8000-000000000000", "bc000001-0000-4000-8000-000000000000", "bc000002-0000-4000-8000-000000000000"];
    const dead = "bc000005-0000-4000-8000-000000000000";
    const legacy = (repoDir) => ({
      version: 1,
      settings: { provider: "codex", model: "gpt-6.1-sol", effort: "high", prompt: DEFAULT_PR_REVIEW_PROMPT, includeTeams: false, repositories: [{ repository: REPO, path: repoDir }] },
      runs: [
        ["ab000001", 12795, "interrupted", "2026-09-30T18:00:00.000Z", dead],
        ["ab000002", 12795, "finished", "2026-09-30T19:00:00.000Z", live[0]],
        ["ab000003", 12797, "finished", "2026-09-30T20:00:00.000Z", live[1]],
        ["ab000004", 12794, "finished", "2026-09-30T21:00:00.000Z", live[2]],
      ].map(([seed, number, state, createdAt, terminalId]) => ({
        id: `review_${seed}-0000-4000-8000-000000000000`, identityKey: IDENTITY_KEY, prKey: keyOf(number), repository: REPO, number,
        title: `PR ${number}`, url: `https://github.com/${REPO}/pull/${number}`, headSha: sha("e", number), baseSha: sha("f", number), clientRequestId: "",
        preset: { provider: "codex", model: "gpt-6.1-sol", effort: "high", prompt: DEFAULT_PR_REVIEW_PROMPT }, prompt: "Please review this pr",
        terminalId, workspaceId: null, state, createdAt, startedAt: createdAt, error: null, checkoutPath: `/tmp/legacy-checkouts/review_${seed}`,
      })),
    });
    const m = harness({ legacy, sessions: live.map((id) => [id, { codexForeground: null }]) });
    check("migration: every run's terminal (incl. the dead one) is owned at construction", [...live, dead].every((id) => m.service.ownsTerminal(id)));
    const disabled = createPrReviewService({ enabled: false, store: m.store, github: m.gh.api, getTerminal: () => undefined, log: silent });
    check("migration: ownsTerminal holds even with the feature disabled", disabled.ownsTerminal(live[0]) && disabled.ownsTerminal(dead));
    for (const number of [12794, 12795, 12797]) m.gh.add(number);
    const result = m.service.start();
    check("migration: start() returns the live review terminals synchronously",
      result && typeof result.then !== "function" && JSON.stringify([...result.reviewTerminalIds].sort()) === JSON.stringify([...live].sort()));
    await settle();
    const superseded = m.store.getRun("review_ab000001-0000-4000-8000-000000000000");
    const current = m.store.getRun("review_ab000002-0000-4000-8000-000000000000");
    check("migration: #12795's interrupted run is superseded by its live finished run",
      superseded.supersededBy === current.id && !current.supersededBy && current.previousTerminalIds.includes(dead));
    check("migration: current runs are filled (phase, cwd, one ended turn, notifiedTurnSeq 1)",
      [current, m.store.getRun("review_ab000003-0000-4000-8000-000000000000"), m.store.getRun("review_ab000004-0000-4000-8000-000000000000")].every((run) =>
        run.phase === "active" && run.cwd === run.checkoutPath && run.turns.length === 1 && run.turns[0].endedAt && run.turns[0].confirmedAt &&
        run.notifiedTurnSeq === 1 && run.verdict === null && run.reviewedSha === run.headSha && ["finished", "interrupted"].includes(run.state)));
    check("migration: the 3 live legacy sessions are never closed", m.host.closes.length === 0 && live.every((id) => m.host.sessions.has(id)));
    check("migration: tracked is seeded for each current PR", [12794, 12795, 12797].every((number) => Boolean(m.store.getTracked(IDENTITY_KEY)[keyOf(number)])));
    check("migration: the marker is set", m.store.hasMigration("reviews-redesign-1"));
    await advance(30_000);
    check("migration: boot is silent (no toast, no reconcile partial for legacy runs)", m.notify.upserts.length === 0 && m.service.notificationPartials().length === 0);
    const snapshot = m.service.snapshot();
    check("migration: the migrated runs show as cards with live sessions",
      [12794, 12795, 12797].every((number) => findCard(snapshot, number)?.run?.live === true) && !shapeOk(() => assertSnapshotShape(snapshot)));
    const file = fs.readFileSync(m.filePath, "utf8");
    const again = m.service.migrate();
    check("migration: a second migrate is a no-op with the same terminal list",
      fs.readFileSync(m.filePath, "utf8") === file && JSON.stringify([...again.reviewTerminalIds].sort()) === JSON.stringify([...live].sort()));
    m.service.stop();
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-pr-review-service");
