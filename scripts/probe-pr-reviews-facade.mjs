#!/usr/bin/env node
// probe-pr-reviews-facade.mjs — PURE unit for the Reviews service's host deps
// over the core facades (phase 3 increment 3.15): the pr-reviews plugin's
// host-adapter.js over plugin-core.js's scoped view, with fake core handles
// and a fake clock. Only a click types: a write or a resume needs the click's
// live userAction (30 s, until its response is sent); a launch spawns with the
// id that click reserved (terminals.reserveId), live while its response is
// open, so a slow Start survives its gh reads. A timer (the hibernation
// sweep), a token kept past its response and another plugin's token are all
// refused, and nothing is written, resumed or created for them. Also the
// screen read (typedSinceRead -> "text"), the notify adapter and
// reviewOwners.claim's scoping. It spans core, so it lives in scripts/ and
// imports the plugin's server/** only (never its manifest: the field
// plugin-core reads is inlined below). No server, no spawn.
import { EventEmitter } from "node:events";
import { createPluginCore } from "../plugin-core.js";
import { createReviewHostAdapter } from "../plugins/pr-reviews/server/host-adapter.js";
import { check, finish } from "./probe-lib.mjs";

// Mirrors plugins/pr-reviews/manifest.js notifications (pinned by probe-pr-reviews-plugin).
const MANIFEST = Object.freeze({ id: "pr-reviews", notifications: { sources: [{ id: "reviews", dndBell: true }] } });

let clock = 1_000_000;
const now = () => clock;
const silent = { log() {}, info() {}, warn() {}, error() {} };
const core = createPluginCore({ manifests: [MANIFEST], now, logger: silent, userActionTtlMs: 30_000, userActionOpenMaxMs: 300_000 });

// --- fake core handles ---------------------------------------------------------
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let nextUuid = 0;
const sessions = new Map([["t-1", { id: "t-1", cwd: "/fx/app", closed: false, purpose: "review", shellInputAt: 0 }]]);
const rec = { writes: [], resumes: [], creates: [], hibernates: [], canHibernates: [], closes: [], restores: [], claims: [], ingests: [], resolves: [] };
// An empty Codex composer: the marker, then blanks up to the cursor.
const EMPTY_COMPOSER = { rows: [{ cells: [{ chars: "›" }, { chars: " " }, { chars: " " }] }], cursorRow: 0, cursorCol: 2 };
let frame = { view: { lines: ["› "] }, frame: EMPTY_COMPOSER, modes: { bracketedPaste: true } };
let typeDuringRead = false;
core.bind({
  notificationStore: {
    ingest: (source, partials) => (rec.ingests.push([source, partials]), partials),
    resolve: (id, reason) => rec.resolves.push([id, reason]),
  },
  notifDndConfig: { sourceDndState: (source) => ({ source, enabled: false }) },
  terminals: {
    get: (id) => sessions.get(id),
    ids: () => sessions.keys(),
    isReview: (session) => session?.purpose === "review",
    newId: () => uuid(++nextUuid),
    create: async (opts) => {
      rec.creates.push(opts);
      const session = { id: opts.id || uuid(900 + rec.creates.length), cwd: opts.cwd, closed: false, purpose: opts.purpose ?? null };
      sessions.set(session.id, session);
      return session;
    },
    close: async (id) => (rec.closes.push(id), true),
    writeInput: (session, data) => (rec.writes.push([session?.id, data]), true),
    resumeAgent: async (session) => (rec.resumes.push(session?.id), { ok: true }),
    hibernate: (id) => (rec.hibernates.push(id), true),
    canHibernate: (id) => (rec.canHibernates.push(id), true),
    restore: (id) => (rec.restores.push(id), true),
    processState: (session) => ({ alive: Boolean(session), activityState: null }),
    liveCwds: () => new Map([["t-1", "/fx/app"]]),
    claimReview: (list) => (rec.claims.push([...list]), { stamped: list.length, hotDropped: false }),
    mirrorForRead: (session) => ({
      readViewport: async () => {
        if (typeDuringRead) session.shellInputAt = Date.now() + 1;
        return true;
      },
      readFrame: () => frame,
    }),
  },
});
const f = core.forPlugin({ id: "pr-reviews", manifest: MANIFEST });
const warned = [];
const a = createReviewHostAdapter({ terminals: f.terminals, notifications: f.notifications, log: { warn: (line) => warned.push(line) } });
const LAUNCH = { directory: "/fx/launches", provider: "codex", model: null, effort: null, codexPermission: "sandbox", prompt: "review it" };
const codeOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (error) {
    return error?.code || error?.name || String(error);
  }
};
const counts = () => ({ writes: rec.writes.length, resumes: rec.resumes.length, creates: rec.creates.length });
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// --- 1. a sweep-originated write is refused (inside a timer: no request) ---------
{
  const before = counts();
  const results = await new Promise((resolve) => {
    setTimeout(async () => {
      const handle = a.getTerminal("t-1");
      resolve({
        adapterWrite: a.writeTerminalInput(handle, "\x1b[200~x\x1b[201~"),
        facadeWrite: await codeOf(() => f.terminals.write("t-1", "x")),
        resume: await codeOf(() => a.resumeAgentInTerminal(handle)),
        reserve: await codeOf(() => a.reserveLaunchId(undefined)),
        launch: await codeOf(() => a.createTerminalSession({ cwd: "/fx/app", purpose: "review", initialAgentLaunch: LAUNCH })),
        unreserved: await codeOf(() => a.createTerminalSession({ id: uuid(777), cwd: "/fx/app", purpose: "review", initialAgentLaunch: LAUNCH })),
      });
    }, 1);
  });
  check("timer: the adapter's write answers false (the service's 503 input-rejected) and logs the refusal",
    results.adapterWrite === false && warned.some((line) => line.includes("refused")), JSON.stringify(warned));
  check("timer: the facade's write throws user-action-required", results.facadeWrite === "user-action-required");
  check("timer: a resume rejects user-action-required", results.resume === "user-action-required");
  check("timer: a launch reservation throws user-action-required", results.reserve === "user-action-required");
  check("timer: a launch spawn rejects user-action-required; with an unreserved id it is a TypeError",
    results.launch === "user-action-required" && results.unreserved === "TypeError", JSON.stringify(results));
  check("timer: ZERO writes, resumes and creates", same(counts(), before), JSON.stringify(counts()));
}

// --- 2. the sweep's own calls pass through and type nothing --------------------
{
  const before = counts();
  await new Promise((resolve) => {
    setTimeout(async () => {
      await a.canHibernateTerminal("t-1");
      await a.hibernateTerminal("t-1");
      await a.closeTerminalSession("t-1");
      resolve();
    }, 1);
  });
  check("sweep: canHibernate, hibernate and close pass through from a timer",
    same(rec.canHibernates, ["t-1"]) && same(rec.hibernates, ["t-1"]) && same(rec.closes, ["t-1"]));
  check("sweep: …and record no write, resume or create", same(counts(), before));
}

// --- 3. a token kept past its response, another plugin's token ----------------------
{
  const before = counts();
  const res = new EventEmitter();
  const kept = core.userActions.mint({}, res, "pr-reviews");
  res.emit("finish");
  const foreign = core.userActions.mint({}, new EventEmitter(), "requests");
  const handle = a.getTerminal("t-1");
  const outcome = [];
  for (const token of [kept, foreign]) {
    outcome.push(a.writeTerminalInput(handle, "late", token), await codeOf(() => a.resumeAgentInTerminal(handle, token)),
      await codeOf(() => a.reserveLaunchId(token)));
  }
  check("refused: a token kept past its response and another plugin's: write false, resume and reservation user-action-required",
    same(outcome, [false, "user-action-required", "user-action-required", false, "user-action-required", "user-action-required"]),
    JSON.stringify(outcome));
  check("refused: zero writes, resumes and creates", same(counts(), before));
}

// --- 4. the click path ---------------------------------------------------------------
{
  const T = core.userActions.mint({}, new EventEmitter(), "pr-reviews");
  const handle = a.getTerminal("t-1");
  const writesBefore = rec.writes.length;
  const pasted = a.writeTerminalInput(handle, "\x1b[200~approve\x1b[201~", T);
  const entered = a.writeTerminalInput(handle, "\r", T);
  await a.resumeAgentInTerminal(handle, T);
  check("click: the paste then the Enter are written, in order",
    pasted && entered && same(rec.writes.slice(writesBefore), [["t-1", "\x1b[200~approve\x1b[201~"], ["t-1", "\r"]]));
  check("click: the resume is recorded once", same(rec.resumes, ["t-1"]));
}

// --- 5. a slow launch (Critique B3): the reservation outlives the 30 s token ------------
{
  const res = new EventEmitter();
  const T = core.userActions.mint({}, res, "pr-reviews");
  const id = a.reserveLaunchId(T);
  clock += 40_000; // gh reads and the per-PR queue took 40 s; the response is still open
  check("slow launch: the open click's token, past its TTL, reserves no second id",
    await codeOf(() => a.reserveLaunchId(T)) === "user-action-required");
  const createsBefore = rec.creates.length;
  const handle = await a.createTerminalSession({ id, cwd: "/fx/app", purpose: "review", initialAgentLaunch: LAUNCH });
  check("slow launch: the reserved id spawns past the TTL, reaching create once with that id",
    rec.creates.length === createsBefore + 1 && rec.creates.at(-1).id === id && rec.creates.at(-1).initialAgentLaunch?.prompt === "review it" &&
      handle?.id === id, JSON.stringify(rec.creates.at(-1)));
  const writesBefore = rec.writes.length;
  check("slow launch: a write with the same token now is refused (the TTL still bounds typing)",
    a.writeTerminalInput(a.getTerminal(id), "late", T) === false && rec.writes.length === writesBefore);
  check("slow launch: the same id again is a TypeError (single use)",
    await codeOf(() => a.createTerminalSession({ id, cwd: "/fx/app", purpose: "review", initialAgentLaunch: LAUNCH })) === "TypeError");
  const res2 = new EventEmitter();
  const id2 = a.reserveLaunchId(core.userActions.mint({}, res2, "pr-reviews"));
  res2.emit("finish");
  check("slow launch: a reservation whose click's response was sent is refused at spawn",
    await codeOf(() => a.createTerminalSession({ id: id2, cwd: "/fx/app", purpose: "review", initialAgentLaunch: LAUNCH })) === "user-action-required" &&
      rec.creates.length === createsBefore + 1);
}

// --- 6. the screen read -----------------------------------------------------------------
{
  sessions.set("t-1", { ...sessions.get("t-1"), closed: false, shellInputAt: 0 });
  const empty = await a.readTerminalScreen(a.getTerminal("t-1"));
  typeDuringRead = true;
  const typed = await a.readTerminalScreen(a.getTerminal("t-1"));
  typeDuringRead = false;
  sessions.get("t-1").shellInputAt = 0;
  frame = null;
  const none = await a.readTerminalScreen(a.getTerminal("t-1"));
  check("screen: no typing since the read began -> reviewComposerState(frame) (an empty composer) and the paste mode",
    empty?.bracketedPaste === true && empty?.composer === "empty", JSON.stringify(empty));
  check("screen: typing during the read -> composer \"text\" without classifying", typed?.composer === "text", JSON.stringify(typed));
  check("screen: a null frame reads null; an unknown terminal reads null", none === null && (await a.readTerminalScreen(null)) === null);
}

// --- 7. notify ------------------------------------------------------------------------
{
  a.notify.upsert({ id: "reviews:run1", title: "Ready" });
  a.notify.resolve("run1", "cleared");
  a.notify.resolve("reviews:run2", "superseded");
  check("notify: upsert ingests into 'reviews' with action priority",
    same(rec.ingests.at(-1), ["reviews", [{ id: "reviews:run1", title: "Ready", priority: "action" }]]), JSON.stringify(rec.ingests));
  check("notify: resolve('run1') resolves reviews:run1; a prefixed id stays as is",
    same(rec.resolves, [["reviews:run1", "cleared"], ["reviews:run2", "superseded"]]), JSON.stringify(rec.resolves));
  let coreSource = null;
  try {
    f.notifications.resolve("agent:t-1", "cleared");
  } catch (error) {
    coreSource = error.message;
  }
  check("notify: resolving agent:t-1 through the facade throws (a core source)", /agent is a core source/.test(coreSource || ""), coreSource);
  check("notify: getDndState is the facade's frozen 'reviews' DND state",
    a.getDndState()?.source === "reviews" && Object.isFrozen(a.getDndState()));
}

// --- 8. reviewOwners.claim scoping --------------------------------------------------
{
  f.reviewOwners.register((id) => id === "t-1");
  const result = f.reviewOwners.claim(["t-1", "t-9"]);
  check("claim: core gets only the ids the plugin's owner fn claims", same(rec.claims, [["t-1"]]) && result.stamped === 1, JSON.stringify(rec.claims));
}

finish("probe-pr-reviews-facade");
