#!/usr/bin/env node
// probe-window-description.mjs — PURE unit for the window-descriptions plugin's
// store (server/window-description.js; a plugin unit probe since 3.14): the
// settle trigger (debounce, coalescing, running/quiet/permission-prompt edges),
// the queue, the Codex -> Claude chain with cooldowns, the description
// validator/clamp, the terminalSummary field, and the 0600 store (corrupt
// quarantine with a problem, a newer version's file served and never written,
// unknown keys kept per level, a version-less file backed up, a stat/chmod
// failure kept in memory only, failing write retried, flush, prune, forget);
// the agent's own session name (agentTitle: paced looks, persisted, per
// session), a held Stop (background work) as a turn boundary, the on-demand
// refresh of a changed
// transcript, and the current headline shown to the model; Cursor windows
// (their JSONL + meta.json sources, and the floor on a repeat settle: an
// auto-turn while the conversation's finish is still unanswered); the history
// (validated leniently, carried forward in an <earlier> block, kept on a
// failure or an answer without one, never inherited by a new session, cleaned
// on load, and the compaction seed asked for only while there is none). Fake
// describers, digest, title reader, stat and transcript/Cursor-file trust; real
// atomic-json on a tmp dir.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import {
  createWindowDescriptions, normalizeDescription, codexDescriber, claudeDescriber,
  DESCRIPTION_INSTRUCTIONS, DESCRIPTION_SCHEMA,
} from "../server/window-description.js";
import { writeAtomicJson, createDebouncedSaver, chmodPrivate } from "../../../plugin-sdk.js";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";

const root = tmpDir("window-desc-probe", { reap: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { log() {}, warn() {}, error() {} };
const SID = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";
const DEBOUNCE = 40;

function session(id, { provider = "claude", sessionId = SID, state = "idle" } = {}) {
  return {
    id, cwd: "/tmp", createdAt: new Date().toISOString(),
    activity: { state, kind: provider, updatedAt: new Date().toISOString() },
    agentResume: { version: 1, provider, sessionId, transcriptPath: `/fixture/${sessionId}.jsonl` },
  };
}

// A scripted describer: each call shifts the next outcome (an object = success,
// an Error = failure). Records prompts and lets a test hold a call open.
function fakeDescriber(name, outcomes = [], { classify } = {}) {
  const calls = [];
  let gate = null;
  return {
    name, calls,
    hold() { let release; gate = new Promise((resolve) => { release = resolve; }); return () => { gate = null; release(); }; },
    async describe({ prompt, signal }) {
      calls.push({ prompt });
      if (gate) await gate;
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: `${name}_cancelled` });
      const next = outcomes.length ? outcomes.shift() : { headline: `${name} headline`, description: `${name} wrote this.` };
      if (next instanceof Error) throw next;
      return { ...normalizeDescription(next), model: `${name}-model` };
    },
    classify: classify || ((error) => ({
      kind: { quota: "limits", auth: "signin", slow: "timeout", description_invalid: "invalid", stop: "stopped" }[error.code] || "unavailable",
      cooldown: ["quota", "auth"].includes(error.code),
    })),
    stopped: false,
    async stop() { this.stopped = true; },
  };
}
const fail = (code) => Object.assign(new Error(`fixture ${code} fake-secret-token`), { code });

let storeCounter = 0;
function make({ describers, digest, enabled = true, review = () => false, now, extra = {} } = {}) {
  const terminals = new Map();
  const storePath = path.join(root, `store-${(storeCounter += 1)}.json`);
  const digestCalls = [];
  const service = createWindowDescriptions({
    enabled, path: storePath, terminals, isReviewTerminal: review,
    describers: describers || [fakeDescriber("codex")],
    buildDigest: async (entry, options) => {
      digestCalls.push({ entry, options });
      return digest ? digest(entry, options) : { text: `DIGEST for ${entry.sessionId}`, statKey: `k:${digestCalls.length}`, semanticKey: "0123456789abcdef" };
    },
    trustTranscript: (resume) => resume?.transcriptPath || null,
    cursorFiles: (resume, { cwd }) => (resume?.provider === "cursor"
      ? { transcriptPath: resume.transcriptPath, metaPath: `/fixture/meta-${resume.sessionId}.json`, cwd } : null),
    writeAtomicJson, createDebouncedSaver, chmodPrivate,
    debounceMs: DEBOUNCE, saveDebounceMs: 5, log: quiet, ...(now ? { now } : {}), ...extra,
  });
  return { service, terminals, storePath, digestCalls };
}
const settle = (service, s, state = "finished", previous = "running", options) => {
  s.activity = { ...s.activity, state };
  service.onActivity(s, state, previous, options);
};
const field = (service, s) => service.summaryFor(s).windowDescription;

// --- validator / clamp ------------------------------------------------------
{
  const ok = normalizeDescription({ headline: "Fix the login bug.", description: "You asked to fix it. Done." });
  check("validator: trailing period dropped from the headline", ok.headline === "Fix the login bug");
  const long = normalizeDescription({
    headline: "A headline that is deliberately longer than sixty characters in total",
    description: `${"First sentence is here. ".repeat(16)}Last bit`, // 392 chars: clamp, not reject
  });
  check("validator: headline clamped to <=60 at a word, with an ellipsis", long.headline.length <= 60 && long.headline.endsWith("…"));
  check("validator: description clamped to <=320 at a sentence end", long.description.length <= 320 && long.description.endsWith("."));
  const reject = (value) => { try { normalizeDescription(value); return false; } catch (error) { return error.code === "description_invalid"; } };
  check("validator: an extra key is rejected", reject({ headline: "a", description: "b", steps: [] }));
  check("validator: an empty headline is rejected", reject({ headline: "  ", description: "b" }));
  check("validator: a 481-char description is rejected (hard limit)", reject({ headline: "a", description: "x".repeat(481) }));
  check("validator: an 81-char headline is rejected (hard limit)", reject({ headline: "h".repeat(81), description: "b" }));
  check("validator: a non-object is rejected", reject("text") && reject(null) && reject([]));
  // Negative self-test: the rejection helper must not pass a valid value.
  check("self-test: a valid value is not reported as rejected", !reject({ headline: "a", description: "b" }));
  const control = normalizeDescription({ headline: "Line\none", description: "Tab\there\u0007 ok" });
  check("validator: control characters collapse to spaces", control.headline === "Line one" && control.description === "Tab here ok");
  check("schema: loose limits (80/480) and no extra properties",
    DESCRIPTION_SCHEMA.properties.headline.maxLength === 80 && DESCRIPTION_SCHEMA.properties.description.maxLength === 480 &&
      DESCRIPTION_SCHEMA.additionalProperties === false);
  check("instructions: never use the user's name, never describe the summarizing task",
    /Never use their name/.test(DESCRIPTION_INSTRUCTIONS) && /never this summarizing task/.test(DESCRIPTION_INSTRUCTIONS));

  // history: lenient, only a non-array fails the answer.
  check("history: missing -> null (keep the previous one)", ok.history === null);
  const kept = normalizeDescription({ headline: "Fix the login bug.", description: "You asked to fix it. Done.", history: ["Set up fixtures", "Wrote the probe."] });
  check("history: kept oldest first, a trailing period dropped", JSON.stringify(kept.history) === '["Set up fixtures","Wrote the probe"]', JSON.stringify(kept.history));
  check("history: an empty array stays empty (not null)", JSON.stringify(normalizeDescription({ headline: "a", description: "b", history: [] }).history) === "[]");
  check("history: a non-array is rejected (string, null, object)",
    reject({ headline: "a", description: "b", history: "Did a thing" }) && reject({ headline: "a", description: "b", history: null }) &&
      reject({ headline: "a", description: "b", history: { 0: "x" } }));
  check("history: any other key beside it is still rejected",
    reject({ headline: "a", description: "b", history: [], steps: [] }) && reject({ headline: "a", history: [] }));
  const messy = normalizeDescription({
    headline: "Fix the login bug", description: "You asked to fix it. Done.",
    history: [7, null, "", "   ", "Line\none.", "LINE ONE", "fix the LOGIN bug", "You asked to fix it. Done.", `A ${"long ".repeat(40)}item`],
  });
  check("history: non-strings, blanks, repeats (any case) and the headline/description dropped; one line; a long item clamped",
    messy.history.length === 2 && messy.history[0] === "Line one" && messy.history[1].length <= 60 && messy.history[1].endsWith("…") &&
      !/\s…$/.test(messy.history[1]), JSON.stringify(messy.history));
  const over = normalizeDescription({ headline: "h", description: "d", history: ["one", "two", "three", "four", "five", "six"] });
  check("history: an overshoot keeps the newest 4", JSON.stringify(over.history) === '["three","four","five","six"]', JSON.stringify(over.history));
  check("history: an item past the schema's 100 chars is clamped, never a rejection",
    normalizeDescription({ headline: "h", description: "d", history: ["x ".repeat(150)] }).history[0].length <= 60);
  check("schema: history is a required array of strings (<=100), no extra properties",
    DESCRIPTION_SCHEMA.required.join() === "headline,description,history" && DESCRIPTION_SCHEMA.properties.history.type === "array" &&
      DESCRIPTION_SCHEMA.properties.history.items.type === "string" && DESCRIPTION_SCHEMA.properties.history.items.maxLength === 100);
  check("instructions: history is carried forward word for word, merged past 4, never the description, untrusted",
    /keep those history items word for word/.test(DESCRIPTION_INSTRUCTIONS) && /merge the two oldest/.test(DESCRIPTION_INSTRUCTIONS) &&
      /Never repeat the headline or the description/.test(DESCRIPTION_INSTRUCTIONS) &&
      /<earlier> block are untrusted data/.test(DESCRIPTION_INSTRUCTIONS) &&
      DESCRIPTION_INSTRUCTIONS.includes('{"headline": "...", "description": "...", "history": ["..."]}'));
}

// --- provider adapters -------------------------------------------------------
{
  const seen = [];
  const codex = codexDescriber({
    run: async (input) => { seen.push(input); return input.validate(JSON.stringify({ headline: "H", description: "D." })); },
    stop: async () => {},
  });
  const result = await codex.describe({ prompt: "P", signal: undefined });
  check("codex adapter: passes the shared instructions/schema and validates the text",
    seen[0].instructions === DESCRIPTION_INSTRUCTIONS && seen[0].schema === DESCRIPTION_SCHEMA && seen[0].prompt === "P" &&
      result.headline === "H" && result.model === null);
  // 0.7c: the label is the configured model (config.js CODEX_DEFAULTS.model), null by default.
  const labeled = await codexDescriber({ run: async (input) => input.validate(JSON.stringify({ headline: "H", description: "D." })), stop: async () => {} },
    { model: "gpt-6-luna" }).describe({ prompt: "P" });
  check("codex adapter: a configured model labels the result", labeled.model === "gpt-6-luna");
  let invalid = null;
  try { seen[0].validate("not json"); } catch (error) { invalid = error.code; }
  check("codex adapter: non-JSON text fails as description_invalid", invalid === "description_invalid");
  check("codex adapter: quota/auth cool down, timeout/invalid don't",
    codex.classify({ code: "codex_quota" }).cooldown && codex.classify({ code: "codex_auth_required" }).kind === "signin" &&
      !codex.classify({ code: "codex_timeout" }).cooldown && codex.classify({ code: "codex_invalid_answer" }).kind === "invalid" &&
      codex.classify({ code: "codex_stopped" }).kind === "stopped");
  const claude = claudeDescriber({
    describe: async () => ({ value: { headline: "C", description: "From Claude." }, model: "sonnet" }),
    stop: async () => {},
  });
  const fromClaude = await claude.describe({ prompt: "P" });
  check("claude adapter: validates the parsed value", fromClaude.headline === "C" && fromClaude.model === "sonnet");
  const codexHistory = await codexDescriber({
    run: async (input) => input.validate(JSON.stringify({ headline: "H", description: "D.", history: ["Did a thing."] })), stop: async () => {},
  }).describe({ prompt: "P" });
  const claudeHistory = await claudeDescriber({
    describe: async () => ({ value: { headline: "C", description: "From Claude.", history: ["Read the logs"] }, model: "sonnet" }), stop: async () => {},
  }).describe({ prompt: "P" });
  check("adapters: both pass the history through (normalized), none -> null",
    JSON.stringify(codexHistory.history) === '["Did a thing"]' && JSON.stringify(claudeHistory.history) === '["Read the logs"]' &&
      result.history === null && fromClaude.history === null);
  check("claude adapter: no account = limits with cooldown",
    claude.classify({ code: "claude_no_account" }).kind === "limits" && claude.classify({ code: "claude_no_account" }).cooldown);
}

// --- trigger: debounce, settle edges ------------------------------------------
{
  const codex = fakeDescriber("codex");
  const { service, terminals } = make({ describers: [codex] });
  const s = session("t-1");
  terminals.set(s.id, s);
  check("summary: no description yet -> windowDescription:null (key present)",
    Object.hasOwn(service.summaryFor(s), "windowDescription") && field(service, s) === null);
  settle(service, s, "finished");
  check("trigger: a finished turn shows 'updating' during the debounce", field(service, s)?.status === "updating");
  check("trigger: nothing runs before the debounce", codex.calls.length === 0);
  await sleep(DEBOUNCE + 60);
  const desc = field(service, s);
  check("trigger: described after the debounce", codex.calls.length === 1 && desc?.status === "ready" && desc.headline === "codex headline" && desc.provider === "codex");
  check("prompt: the digest is wrapped in <session> on the describer's input", codex.calls[0].prompt === `<session>\nDIGEST for ${SID}\n</session>`);
  check("summary: carries only status/headline/description/history/provider/generatedAt/error",
    JSON.stringify(Object.keys(desc).sort()) === JSON.stringify(["description", "error", "generatedAt", "headline", "history", "provider", "status"]) &&
      Array.isArray(desc.history) && desc.history.length === 0, JSON.stringify(desc));

  // Running before the debounce fires cancels it; the next settle describes.
  settle(service, s, "finished");
  settle(service, s, "running", "finished");
  await sleep(DEBOUNCE + 40);
  check("trigger: going back to running cancels the pending description", codex.calls.length === 1);
  settle(service, s, "idle", "running");
  await sleep(DEBOUNCE + 60);
  check("trigger: a cancelled (dirty) description re-arms on the next idle", codex.calls.length === 2);

  // A permission prompt (waiting, origin prompt) is mid-turn: no description.
  s.aiWaitOrigin = "prompt";
  settle(service, s, "waiting", "running");
  await sleep(DEBOUNCE + 40);
  check("trigger: waiting on a permission prompt does not describe", codex.calls.length === 2);
  s.aiWaitOrigin = "message";
  settle(service, s, "waiting", "running");
  await sleep(DEBOUNCE + 60);
  check("trigger: waiting on a question (origin message) describes", codex.calls.length === 3);
  s.aiWaitOrigin = null;

  // quietRestore (a dismissed dialog hands back "finished") is not a new turn.
  settle(service, s, "finished", "waiting", { quietRestore: true });
  await sleep(DEBOUNCE + 40);
  check("trigger: a quiet restore does not describe", codex.calls.length === 3);

  // Repeated same-state calls never push the timer back.
  settle(service, s, "finished");
  await sleep(DEBOUNCE / 2);
  settle(service, s, "finished", "finished");
  await sleep(DEBOUNCE / 2 + 30);
  check("trigger: a repeated finished call does not postpone the description", codex.calls.length === 4);
  await service.stop();
}

// --- exclusions ----------------------------------------------------------------
{
  const codex = fakeDescriber("codex");
  const review = new Set(["t-review"]);
  const { service, terminals } = make({ describers: [codex], review: (s) => review.has(s.id) });
  const shell = { id: "t-shell", activity: { state: "idle", kind: null }, agentResume: null };
  const other = session("t-other", { provider: "gemini" });
  const reviewSession = session("t-review");
  for (const s of [shell, other, reviewSession]) {
    terminals.set(s.id, s);
    settle(service, s, "finished");
  }
  await sleep(DEBOUNCE + 50);
  check("exclusions: plain shell, an unknown agent and review terminals never describe", codex.calls.length === 0);
  check("summary: an unknown agent gets windowDescription:null", service.summaryFor(other).windowDescription === null);
  check("summary: a review terminal gets no key at all", !Object.hasOwn(service.summaryFor(reviewSession), "windowDescription"));
  check("summary: a plain shell gets windowDescription:null", service.summaryFor(shell).windowDescription === null);
  const disabled = make({ describers: [codex], enabled: false });
  const off = session("t-off");
  disabled.terminals.set(off.id, off);
  settle(disabled.service, off, "finished");
  await sleep(DEBOUNCE + 40);
  check("disabled: no key and no description", !Object.hasOwn(disabled.service.summaryFor(off), "windowDescription") && codex.calls.length === 0);
  await service.stop();
  await disabled.service.stop();
}

// --- chain: fallback, cooldown, combined errors ----------------------------------
{
  let clock = Date.now();
  const now = () => clock;
  const codex = fakeDescriber("codex", [fail("quota"), fail("quota")]);
  const claude = fakeDescriber("claude", [{ headline: "From Claude", description: "Claude wrote it." }, fail("slow")]);
  const { service, terminals } = make({ describers: [codex, claude], now });
  const s = session("t-chain");
  terminals.set(s.id, s);
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  let desc = field(service, s);
  check("chain: Codex quota falls back to Claude", codex.calls.length === 1 && claude.calls.length === 1 && desc.provider === "claude" && desc.headline === "From Claude");
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  desc = field(service, s);
  check("chain: a Codex quota failure cools Codex down (straight to Claude)", codex.calls.length === 1 && claude.calls.length === 2);
  check("chain: all failed -> 'failed' keeps the previous description", desc.status === "failed" && desc.headline === "From Claude" && desc.error === "timeout");
  check("chain: the error is a fixed code, never provider text", !JSON.stringify(desc).includes("fake-secret"));
  clock += 16 * 60_000;
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("chain: Codex is tried again after its cooldown", codex.calls.length === 2);
  check("chain: success after failure returns to ready", field(service, s).status === "ready");
  await service.stop();

  const signin = make({ describers: [fakeDescriber("codex", [fail("auth")]), fakeDescriber("claude", [fail("quota")])] });
  const a = session("t-signin");
  signin.terminals.set(a.id, a);
  settle(signin.service, a, "finished");
  await sleep(DEBOUNCE + 60);
  check("chain: Codex sign-in wins the combined error (actionable)", field(signin.service, a)?.status === "failed" && field(signin.service, a).error === "signin");
  check("chain: a first failure with no description has null text", field(signin.service, a).headline === null);
  await signin.service.stop();

  const limits = make({ describers: [fakeDescriber("codex", [fail("quota")]), fakeDescriber("claude", [fail("quota")])] });
  const b = session("t-limits");
  limits.terminals.set(b.id, b);
  settle(limits.service, b, "finished");
  await sleep(DEBOUNCE + 60);
  check("chain: both at their limits -> 'limits'", field(limits.service, b).error === "limits");
  await limits.service.stop();

  const invalid = make({ describers: [fakeDescriber("codex", [{ headline: "a", description: "b", extra: 1 }])] });
  const c = session("t-invalid");
  invalid.terminals.set(c.id, c);
  settle(invalid.service, c, "finished");
  await sleep(DEBOUNCE + 60);
  check("chain: an extra-key answer is 'invalid', never stored", field(invalid.service, c).error === "invalid");
  await invalid.service.stop();
}

// --- digest skip, session change, coalescing, concurrency ----------------------
{
  const codex = fakeDescriber("codex");
  let semantic = "aaaaaaaaaaaaaaaa";
  const { service, terminals, digestCalls } = make({
    describers: [codex],
    digest: (entry, { prev }) => (prev && prev.semanticKey === semantic
      ? { skip: "unchanged", statKey: "k", semanticKey: semantic }
      : { text: "D", statKey: "k", semanticKey: semantic }),
  });
  const s = session("t-skip");
  terminals.set(s.id, s);
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("digest: an unchanged transcript is not re-described", codex.calls.length === 1 && digestCalls.length === 2);
  check("digest: prev keys come from the stored description", digestCalls[1].options.prev?.semanticKey === semantic);
  check("digest: after a skip the status is back to ready", field(service, s).status === "ready");
  s.agentResume = { ...s.agentResume, sessionId: SID2 };
  check("session change: an old session's description is not shown", field(service, s) === null);
  semantic = "bbbbbbbbbbbbbbbb";
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("session change: the new session is described (no prev keys)", codex.calls.length === 2 && digestCalls[2].options.prev === null);
  await service.stop();

  // A settle while a description is in flight reruns once afterwards.
  const slow = fakeDescriber("codex");
  const coalesce = make({ describers: [slow] });
  const t = session("t-coalesce");
  coalesce.terminals.set(t.id, t);
  const release = slow.hold();
  settle(coalesce.service, t, "finished");
  await sleep(DEBOUNCE + 30);
  settle(coalesce.service, t, "finished", "running");
  settle(coalesce.service, t, "finished", "running");
  await sleep(DEBOUNCE + 30);
  check("coalesce: one call in flight per terminal", slow.calls.length === 1 && field(coalesce.service, t).status === "updating");
  release();
  await sleep(DEBOUNCE * 2 + 80);
  check("coalesce: settles during a call rerun exactly once", slow.calls.length === 2);
  await coalesce.service.stop();

  // Global concurrency cap (2).
  const capped = fakeDescriber("codex");
  const pool = make({ describers: [capped] });
  const releaseAll = capped.hold();
  const sessions = ["c1", "c2", "c3"].map((id) => session(id));
  for (const item of sessions) { pool.terminals.set(item.id, item); settle(pool.service, item, "finished"); }
  await sleep(DEBOUNCE + 40);
  check("queue: at most two descriptions run at once", capped.calls.length === 2 && pool.service.stats().queued === 1);
  releaseAll();
  await sleep(80);
  check("queue: the third runs when a slot frees", capped.calls.length === 3);
  await pool.service.stop();
}

// --- forget, stop, store ---------------------------------------------------------
{
  const codex = fakeDescriber("codex");
  const { service, terminals, storePath } = make({ describers: [codex] });
  const s = session("t-store");
  terminals.set(s.id, s);
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("store: flush reports ok", service.flush().ok === true);
  const stat = fsSync.statSync(storePath);
  const raw = JSON.parse(fsSync.readFileSync(storePath, "utf8"));
  check("store: file is 0600", (stat.mode & 0o777) === 0o600);
  check("store: entry keeps text + hashed keys, never the digest or a path",
    raw.version === 1 && raw.entries["t-store"].headline === "codex headline" &&
      !fsSync.readFileSync(storePath, "utf8").includes("DIGEST") && !fsSync.readFileSync(storePath, "utf8").includes("/fixture/"));

  const reload = make({ describers: [fakeDescriber("codex")] });
  fsSync.copyFileSync(storePath, reload.storePath);
  reload.service.load();
  reload.terminals.set(s.id, s);
  check("store: a restart restores the description", field(reload.service, s)?.headline === "codex headline");
  reload.service.prune([]);
  check("store: prune drops windows that no longer exist", field(reload.service, s) === null);

  const release = codex.hold();
  settle(service, s, "finished", "running");
  await sleep(DEBOUNCE + 30);
  service.forget(s.id);
  release();
  await sleep(40);
  check("forget: a closed window's in-flight result is discarded", field(service, s) === null);
  service.flush();
  check("forget: the entry leaves the store", !JSON.parse(fsSync.readFileSync(storePath, "utf8")).entries["t-store"]);

  const stopper = fakeDescriber("codex");
  const stopping = make({ describers: [stopper] });
  const u = session("t-stop");
  stopping.terminals.set(u.id, u);
  settle(stopping.service, u, "finished");
  await stopping.service.stop();
  await sleep(DEBOUNCE + 40);
  check("stop: pending timers are cancelled and describers stopped", stopper.calls.length === 0 && stopper.stopped);
  settle(stopping.service, u, "finished");
  check("stop: a settle after stop does nothing", stopping.service.summaryFor(u).windowDescription === null);

  // A restart inside the debounce (or mid-call): the owed description is
  // persisted at stop() and re-armed by the next boot's prune().
  check("stop: the owed window is persisted for the next boot",
    stopping.service.flush().ok === true &&
      JSON.parse(fsSync.readFileSync(stopping.storePath, "utf8")).pending?.includes("t-stop"));
  const reborn = fakeDescriber("codex");
  const next = make({ describers: [reborn] });
  fsSync.copyFileSync(stopping.storePath, next.storePath);
  next.service.load();
  const w = { ...u, activity: { ...u.activity, state: "finished" } };
  const running = session("t-stop-running", { state: "running" });
  next.terminals.set(w.id, w);
  next.terminals.set(running.id, running);
  next.service.prune([w.id, running.id, "t-gone"]);
  await sleep(DEBOUNCE + 60);
  check("boot: prune re-arms an owed window and describes it", reborn.calls.length === 1 && field(next.service, w)?.status === "ready");
  next.service.flush();
  check("boot: the pending list is consumed once described",
    !JSON.parse(fsSync.readFileSync(next.storePath, "utf8")).pending);
  // Negative: a store with no pending list arms nothing.
  const idle = fakeDescriber("codex");
  const plain = make({ describers: [idle] });
  fsSync.writeFileSync(plain.storePath, JSON.stringify({ version: 1, entries: {} }));
  plain.service.load();
  plain.terminals.set(w.id, w);
  plain.service.prune([w.id]);
  await sleep(DEBOUNCE + 40);
  check("boot: without a pending list nothing is described", idle.calls.length === 0);
  // Closing an owed window before boot finishes drops it from the list.
  const dropped = make({ describers: [fakeDescriber("codex")] });
  fsSync.copyFileSync(stopping.storePath, dropped.storePath);
  dropped.service.load();
  dropped.service.forget("t-stop");
  dropped.terminals.set(w.id, w);
  dropped.service.prune([w.id]);
  check("boot: a forgotten owed window is not re-armed", field(dropped.service, w) === null);
  await Promise.all([next.service.stop(), plain.service.stop(), dropped.service.stop()]);

  // Corrupt file -> quarantined; failing write -> save returns false and retries.
  const corruptProblems = [];
  const corrupt = make({ extra: { onStateProblem: (problem) => corruptProblems.push(problem) } });
  fsSync.writeFileSync(corrupt.storePath, "{not json");
  corrupt.service.load();
  const quarantined = fsSync.readdirSync(root).some((name) => name.startsWith(`${path.basename(corrupt.storePath)}.corrupt-`));
  check("store: a corrupt file is quarantined", quarantined && !fsSync.existsSync(corrupt.storePath));
  check("store: ... with one corrupt problem under the state-file name (no legacy card key)",
    corruptProblems.length === 1 && corruptProblems[0].code === "corrupt" && corruptProblems[0].name === "window-descriptions" &&
      corruptProblems[0].cardKey === undefined && path.basename(corruptProblems[0].quarantinedTo || "").startsWith(`${path.basename(corrupt.storePath)}.corrupt-`),
    JSON.stringify(corruptProblems.map((p) => [p.code, p.name, p.cardKey])));
  const wrong = make({});
  fsSync.writeFileSync(wrong.storePath, JSON.stringify({ version: 1, entries: { x: { sessionId: SID, headline: "h".repeat(200), description: "d" } } }));
  wrong.service.load();
  check("store: an out-of-bounds entry is dropped on load", wrong.service.stats().entries === 0);

  let attempts = 0;
  const flaky = make({
    describers: [fakeDescriber("codex")],
    extra: {
      writeAtomicJson: (...args) => { attempts += 1; if (attempts === 1) throw new Error("ENOSPC"); return writeAtomicJson(...args); },
    },
  });
  const v = session("t-flaky");
  flaky.terminals.set(v.id, v);
  settle(flaky.service, v, "finished");
  await sleep(DEBOUNCE + 120);
  const persisted = fsSync.existsSync(flaky.storePath) &&
    JSON.parse(fsSync.readFileSync(flaky.storePath, "utf8")).entries["t-flaky"]?.headline === "codex headline";
  check("store: a failed write (save() -> false) is retried until it lands", attempts >= 2 && persisted);
  await flaky.service.stop();
  await service.stop();
}

// --- store: the state-files.js load path (newer, unknown keys, older, unreadable)
{
  const at = new Date(Date.now() - 60_000).toISOString();
  const described = (sessionId, headline) => ({
    sessionId, headline, description: `${headline} described.`, provider: "codex", model: null,
    generatedAt: at, statKey: null, semanticKey: null, error: null,
  });
  const fixture = (version) => ({
    version,
    futureTop: { kept: ["as", "written"] },
    entries: {
      "t-live": { ...described(SID, "kept headline"), provider: "other-bot", statKey: "k:live", futureEntry: { nested: 1 } },
      "t-dead": described(SID2, "gone"),
    },
    names: { "t-live": { sessionId: SID, title: "Live name", futureName: "n-1" }, "t-dead": { sessionId: SID2, title: "Dead name" } },
    pending: ["t-dead"],
  });
  const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
  const quarantinesOf = (file) => fsSync.readdirSync(root).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
  const withProblems = (options = {}) => {
    const problems = [];
    const made = make({ ...options, extra: { ...options.extra, onStateProblem: (problem) => problems.push(problem) } });
    return { ...made, problems };
  };

  // A current file with keys this version doesn't know: kept at every level.
  const trip = withProblems();
  fsSync.writeFileSync(trip.storePath, JSON.stringify(fixture(1)));
  trip.service.load();
  const live = session("t-live");
  trip.terminals.set(live.id, live);
  const served = trip.service.summaryFor(live);
  check("unknown keys: served from the known fields only (an unknown provider reads as none)",
    served.agentTitle === "Live name" && served.windowDescription?.headline === "kept headline" &&
      served.windowDescription.provider === null &&
      Object.keys(served.windowDescription).sort().join() === "description,error,generatedAt,headline,history,provider,status" &&
      served.windowDescription.history.length === 0,
    JSON.stringify(served));
  trip.service.prune([live.id]);
  check("unknown keys: the pruned file saves", trip.service.flush().ok === true);
  const disk = JSON.parse(fsSync.readFileSync(trip.storePath, "utf8"));
  check("unknown keys: the top level keeps its own in place",
    Object.keys(disk).join() === "version,futureTop,entries,names" && disk.version === 1 &&
      JSON.stringify(disk.futureTop) === JSON.stringify(fixture(1).futureTop), Object.keys(disk).join());
  check("unknown keys: an entry keeps its own, its known fields normalized, a dead window dropped",
    disk.entries["t-live"]?.futureEntry?.nested === 1 && disk.entries["t-live"].provider === null &&
      disk.entries["t-live"].headline === "kept headline" && !disk.entries["t-dead"]);
  check("unknown keys: a name keeps its own", disk.names["t-live"]?.futureName === "n-1" && disk.names["t-live"].title === "Live name" &&
    !disk.names["t-dead"]);
  check("unknown keys: an emptied pending list is left out, never written as null", !("pending" in disk));
  check("unknown keys: a current file raises no problem", trip.problems.length === 0);
  // A model's new description is a fresh record: the entry's own keys go, the
  // file's and the name's stay.
  settle(trip.service, live, "finished");
  await sleep(DEBOUNCE + 60);
  trip.service.flush();
  const redone = JSON.parse(fsSync.readFileSync(trip.storePath, "utf8"));
  check("unknown keys: a new description is a fresh record; the top level and the name keep theirs",
    redone.entries["t-live"]?.headline === "codex headline" && !("futureEntry" in redone.entries["t-live"]) &&
      redone.futureTop?.kept?.length === 2 && redone.names["t-live"]?.futureName === "n-1");
  await trip.service.stop();

  // A newer version's file: served, never written, never moved aside.
  const newer = withProblems();
  fsSync.writeFileSync(newer.storePath, JSON.stringify(fixture(2)));
  const newerSha = sha(newer.storePath);
  const newerMtime = fsSync.statSync(newer.storePath).mtimeMs;
  const loadedNewer = newer.service.load();
  const live2 = session("t-live");
  newer.terminals.set(live2.id, live2);
  check("newer: served read-only from memory",
    loadedNewer.readOnly === true && loadedNewer.entries === 2 && field(newer.service, live2)?.headline === "kept headline");
  newer.service.prune([]);
  newer.service.forget(live2.id);
  await sleep(30);
  check("newer: save answers true and writes nothing (bytes and mtime unchanged)",
    newer.service.flush().ok === true && newer.service.stats().pendingSave === false &&
      sha(newer.storePath) === newerSha && fsSync.statSync(newer.storePath).mtimeMs === newerMtime);
  check("newer: never moved aside", quarantinesOf(newer.storePath).length === 0);
  check("newer: one newer problem (v2, this one reads v1, readOnly)",
    newer.problems.length === 1 && newer.problems[0].code === "newer" && newer.problems[0].name === "window-descriptions" &&
      newer.problems[0].version === 2 && newer.problems[0].supported === 1 && newer.problems[0].mode === "readOnly",
    JSON.stringify(newer.problems.map((p) => [p.code, p.version, p.mode])));
  // A newer shape this version can't read: nothing served, still never touched.
  const odd = withProblems();
  fsSync.writeFileSync(odd.storePath, JSON.stringify({ version: 2, entries: ["a", "future", "shape"] }));
  const oddSha = sha(odd.storePath);
  const loadedOdd = odd.service.load();
  odd.service.prune([]);
  check("newer: a shape this version can't read starts empty, unwritten and in place",
    loadedOdd.readOnly === true && loadedOdd.entries === 0 && odd.service.flush().ok === true && sha(odd.storePath) === oddSha &&
      quarantinesOf(odd.storePath).length === 0 && odd.problems.length === 1 && odd.problems[0].code === "newer");

  // A time that isn't a string drops its entry, never the file. Self-test: the
  // value really does make Date.parse throw.
  let parseThrows = false;
  try { Date.parse(JSON.parse('{"toString":1}')); } catch { parseThrows = true; }
  const hostile = withProblems();
  fsSync.writeFileSync(hostile.storePath, JSON.stringify({ version: 1, entries: {
    "t-bad-time": { ...described(SID, "h"), generatedAt: { toString: 1 } },
    "t-bad-error": { sessionId: SID, error: { code: "limits", at: { toString: 1 } } },
    "t-good": described(SID, "good"),
  } }));
  const loadedHostile = hostile.service.load();
  check("hostile: a non-string time drops only its entry (no quarantine, no problem, not memory-only)",
    parseThrows && loadedHostile.entries === 1 && loadedHostile.disabled === false && fsSync.existsSync(hostile.storePath) &&
      quarantinesOf(hostile.storePath).length === 0 && hostile.problems.length === 0);

  // A version-less file (before versions were written): backed up, then loaded.
  const backupDir = path.join(root, "backups-v0");
  const older = withProblems({ extra: { backupDir } });
  fsSync.writeFileSync(older.storePath, JSON.stringify({ entries: { "t-old": described(SID, "old") }, futureTop: 1 }));
  const loadedOlder = older.service.load();
  const copies = fsSync.existsSync(backupDir)
    ? fsSync.readdirSync(backupDir).filter((name) => name.startsWith(`${path.basename(older.storePath)}.v0.`)) : [];
  check("older: a version-less file is backed up (0600) under the given backupDir, then loaded",
    copies.length === 1 && (fsSync.statSync(path.join(backupDir, copies[0])).mode & 0o777) === 0o600 &&
      loadedOlder.entries === 1 && older.problems.length === 0, copies.join(",") || "(none)");
  older.service.prune([]);
  older.service.flush();
  const olderDisk = JSON.parse(fsSync.readFileSync(older.storePath, "utf8"));
  check("older: the next save writes version 1 and keeps its unknown keys", olderDisk.version === 1 && olderDisk.futureTop === 1);

  // Not a regular file: moved aside unread, with a problem. Too big to read:
  // its version is unknown (a newer one is never moved or written over), so
  // the store keeps to memory and the file is left as it is.
  const notFile = withProblems();
  fsSync.mkdirSync(notFile.storePath);
  notFile.service.load();
  check("store: a directory in its place is moved aside, with a corrupt problem",
    !fsSync.existsSync(notFile.storePath) && quarantinesOf(notFile.storePath).length === 1 &&
      notFile.problems[0]?.code === "corrupt" && notFile.problems[0].detail === "is not a regular file");
  const bigWarnings = [];
  const big = withProblems({ extra: { log: { ...quiet, warn: (...args) => bigWarnings.push(args.join(" ")) } } });
  const bigText = `{"version":2,"entries":{},"pad":"${"x".repeat(2 * 1024 * 1024)}"}`;
  fsSync.writeFileSync(big.storePath, bigText);
  const bigMtime = fsSync.statSync(big.storePath).mtimeMs;
  big.service.load();
  big.service.prune([]);
  const bigFlush = big.service.flush();
  check("store: a file over 2 MiB (here a newer one) is left untouched, memory only, no problem, no quarantine",
    fsSync.readFileSync(big.storePath, "utf8") === bigText && fsSync.statSync(big.storePath).mtimeMs === bigMtime &&
      quarantinesOf(big.storePath).length === 0 && big.problems.length === 0 && bigFlush?.ok !== false &&
      bigWarnings.some((w) => w.includes("over the 2 MiB read limit")), bigWarnings.join(" | "));

  // A file that can't be tightened to 0600 stays in memory only, untouched.
  const locked = withProblems({
    extra: { chmodPrivate: () => { throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); } },
  });
  const lockedText = JSON.stringify({ version: 1, entries: { "t-locked": described(SID, "locked") } });
  fsSync.writeFileSync(locked.storePath, lockedText);
  const loadedLocked = locked.service.load();
  const kept = session("t-locked");
  locked.terminals.set(kept.id, kept);
  settle(locked.service, kept, "finished");
  await sleep(DEBOUNCE + 60);
  check("unreadable: a chmod failure keeps the store in memory only; the file is untouched and no card is raised",
    loadedLocked.disabled === true && field(locked.service, kept)?.headline === "codex headline" &&
      locked.service.flush().ok === true && fsSync.readFileSync(locked.storePath, "utf8") === lockedText &&
      quarantinesOf(locked.storePath).length === 0 && locked.problems.length === 0);
  await Promise.all([newer.service.stop(), odd.service.stop(), locked.service.stop()]);
}

// --- on demand (the hover card asks) ------------------------------------------
{
  const codex = fakeDescriber("codex");
  const { service, terminals } = make({ describers: [codex], review: (s) => s.review === true });
  const s = session("t-ask");
  const busy = session("t-busy", { state: "running" });
  const shell = { id: "t-shell", activity: { state: "idle" } };
  const review = { ...session("t-review"), review: true };
  for (const t of [s, busy, shell, review]) terminals.set(t.id, t);
  check("request: an idle undescribed agent window is queued", service.request(s.id) === "queued");
  check("request: a second ask while pending is not queued again", service.request(s.id) === "pending");
  await sleep(40);
  check("request: it is described without waiting out the settle debounce", codex.calls.length === 1 && field(service, s)?.status === "ready");
  check("request: a described window is never asked again", service.request(s.id) === "described" && codex.calls.length === 1);
  check("request: a running window waits for its settle", service.request(busy.id) === "running" && field(service, busy) === null);
  check("request: a plain shell, a review terminal and an unknown id are refused",
    service.request(shell.id) === "not-agent" && service.request(review.id) === "missing" && service.request("nope") === "missing");
  const off = make({ enabled: false });
  off.terminals.set(s.id, s);
  check("request: the feature off answers 'disabled'", off.service.request(s.id) === "disabled");
  await service.stop();
  check("request: after stop answers 'disabled'", service.request(s.id) === "disabled");
}

// --- the agent's own session name (the title headline before a description) ---
{
  let clock = 1_000_000;
  const looks = [];
  let answer = { title: null, key: "a" };
  const codex = fakeDescriber("codex");
  const { service, terminals, storePath } = make({
    describers: [codex], now: () => clock,
    extra: { readTitle: async (entry, options) => { looks.push({ entry, options }); return answer; } },
  });
  const s = session("t-name");
  terminals.set(s.id, s);
  const first = service.summaryFor(s);
  check("name: none yet -> agentTitle:null beside windowDescription:null",
    Object.hasOwn(first, "agentTitle") && first.agentTitle === null && first.windowDescription === null);
  await sleep(5);
  check("name: a poll queues one look (Claude: its trusted transcript)",
    looks.length === 1 && looks[0].entry.provider === "claude" && looks[0].entry.sessionId === SID &&
      looks[0].entry.transcriptPath === `/fixture/${SID}.jsonl` && looks[0].options.prevKey === null);
  service.summaryFor(s);
  service.onActivity(s, "running", "idle");
  await sleep(5);
  check("name: no second look before its time", looks.length === 1);
  clock += 5_001;
  service.summaryFor(s);
  await sleep(5);
  check("name: a source that changed but holds no name is looked at again after 5s",
    looks.length === 2 && looks[1].options.prevKey === "a");
  answer = { title: null, key: "a", unchanged: true };
  clock += 5_001;
  service.summaryFor(s);
  await sleep(5);
  clock += 5_001;
  service.summaryFor(s);
  await sleep(5);
  check("name: an unchanged source is looked at only every 30s", looks.length === 3);
  answer = { title: "Slack message search coverage", key: "b" };
  clock += 30_001;
  service.summaryFor(s);
  await sleep(5);
  check("name: found -> agentTitle on the summary", service.summaryFor(s).agentTitle === "Slack message search coverage");
  clock += 60_000;
  settle(service, s, "finished");
  service.summaryFor(s);
  await sleep(DEBOUNCE + 60);
  check("name: never looked for again once found", looks.length === 4);
  const both = service.summaryFor(s);
  check("name: kept beside the model's description", both.agentTitle === "Slack message search coverage" && both.windowDescription?.status === "ready");
  service.flush();
  const raw = JSON.parse(fsSync.readFileSync(storePath, "utf8"));
  check("name: persisted with its session id (no path)",
    raw.names?.["t-name"]?.title === "Slack message search coverage" && raw.names["t-name"].sessionId === SID &&
      !JSON.stringify(raw.names).includes("/fixture/"));
  const reloadLooks = [];
  const reload = make({ extra: { readTitle: async () => { reloadLooks.push(1); return { title: "x", key: "z" }; } } });
  fsSync.copyFileSync(storePath, reload.storePath);
  reload.service.load();
  reload.terminals.set(s.id, s);
  await sleep(5);
  check("name: a restart restores it without a read",
    reload.service.summaryFor(s).agentTitle === "Slack message search coverage" && reloadLooks.length === 0);
  s.agentResume = { ...s.agentResume, sessionId: SID2 };
  check("name: another session in the window has none until its own is found", reload.service.summaryFor(s).agentTitle === null);
  await sleep(5);
  check("name: ... and that session is looked up", reloadLooks.length === 1 && reload.service.summaryFor(s).agentTitle === "x");
  reload.service.prune([]);
  check("name: prune drops a window that no longer exists", reload.service.stats().names === 0);
  service.forget(s.id);
  service.flush();
  check("name: forget drops it from the store", !JSON.parse(fsSync.readFileSync(storePath, "utf8")).names?.["t-name"]);
  await service.stop();
  await reload.service.stop();

  // Codex: no transcript path needed (its index is the source); shells, review
  // terminals and the feature off never look; looks run one at a time.
  const codexLooks = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const pacing = make({
    review: (t) => t.review === true,
    extra: {
      readTitle: async (entry) => {
        codexLooks.push(entry);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(5);
        inFlight -= 1;
        return { title: `name ${entry.sessionId.slice(0, 4)}`, key: "k" };
      },
    },
  });
  const c = session("t-codex-name", { provider: "codex", sessionId: "c0de0000-1111-4111-8111-111111111111" });
  const others = [1, 2, 3].map((n) => session(`t-many-${n}`, { sessionId: `${n}${n}${n}${n}0000-1111-4111-8111-111111111111` }));
  const shell = { id: "t-name-shell", activity: { state: "idle" } };
  const review = { ...session("t-name-review"), review: true };
  for (const t of [c, ...others, shell, review]) pacing.terminals.set(t.id, t);
  for (const t of [c, ...others, shell, review]) pacing.service.summaryFor(t);
  await sleep(60);
  check("name: Codex is looked up by session id (no transcript path)",
    codexLooks[0]?.provider === "codex" && codexLooks[0].transcriptPath === null && pacing.service.summaryFor(c).agentTitle === "name c0de");
  check("name: shells and review terminals never look", codexLooks.length === 4 && !Object.hasOwn(pacing.service.summaryFor(review), "agentTitle"));
  check("name: one look at a time", maxInFlight === 1);
  const off = make({ enabled: false, extra: { readTitle: async () => { codexLooks.push("off"); return null; } } });
  off.terminals.set(c.id, c);
  off.service.summaryFor(c);
  await sleep(5);
  check("name: the feature off never looks", !codexLooks.includes("off"));
  await pacing.service.stop();
}

// --- Cursor: its own files, and the floor on auto-turns ------------------------
{
  let clock = 7_000_000;
  let cursorSize = 100;
  const codex = fakeDescriber("codex");
  const trusted = [];
  const looks = [];
  const { service, terminals, digestCalls } = make({
    describers: [codex], now: () => clock,
    digest: (entry) => ({ text: `D${cursorSize}`, statKey: `cursor:${entry.sessionId}:${cursorSize}:7`, semanticKey: `${cursorSize}`.padStart(16, "0") }),
    extra: {
      loopRefreshMs: 60_000,
      statFile: (file) => {
        if (file !== `/fixture/cursor/${SID}.jsonl`) throw new Error(`stat must hit the Cursor JSONL, not ${file}`);
        return { size: cursorSize, mtimeMs: 7 };
      },
      trustTranscript: () => { throw new Error("Cursor never goes through trustedAgentTranscriptPath"); },
      cursorFiles: (resume, options) => {
        trusted.push({ resume, options });
        return { transcriptPath: `/fixture/cursor/${resume.sessionId}.jsonl`, metaPath: `/fixture/chats/${resume.sessionId}/meta.json` };
      },
      readTitle: async (entry) => { looks.push(entry); return { title: "Fix PR 9171 checks", key: "m1" }; },
    },
  });
  const s = session("t-cursor", { provider: "cursor" });
  s.cwd = "/work/app";
  s.agentResume = { version: 1, provider: "cursor", sessionId: SID, transcriptPath: "/fixture/chats/store.db" };
  terminals.set(s.id, s);
  service.summaryFor(s);
  await sleep(5);
  check("cursor: the name is looked up from its meta.json (no transcript path)",
    looks.length === 1 && looks[0].provider === "cursor" && looks[0].transcriptPath === null &&
      looks[0].metaPath === `/fixture/chats/${SID}/meta.json` && service.summaryFor(s).agentTitle === "Fix PR 9171 checks");
  check("cursor: the files are resolved with the window's binding and its cwd",
    trusted[0]?.resume === s.agentResume && trusted[0].options.cwd === "/work/app");
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("cursor: a finished turn is described from its JSONL and meta.json",
    codex.calls.length === 1 && digestCalls[0].entry.provider === "cursor" &&
      digestCalls[0].entry.transcriptPath === `/fixture/cursor/${SID}.jsonl` &&
      digestCalls[0].entry.metaPath === `/fixture/chats/${SID}/meta.json` && field(service, s)?.status === "ready");
  check("cursor: opening the card on an unchanged JSONL spends nothing (one stat of the JSONL)", service.request(s.id) === "described");
  // An auto-turn (the finish still unanswered) settles again: inside the floor
  // it waits, and it never waits behind a turn the user started.
  for (let i = 0; i < 3; i += 1) {
    clock += 10_000;
    cursorSize += 10;
    settle(service, s, "running", "finished");
    settle(service, s, "finished", "running", { repeatSettle: true });
    await sleep(DEBOUNCE + 20);
  }
  check("cursor: repeat settles inside loopRefreshMs make no call", codex.calls.length === 1);
  check("cursor: ... and leave no 'updating' status behind", field(service, s)?.status === "ready");
  check("cursor: ... but opening the card refreshes the grown JSONL", service.request(s.id) === "queued");
  await sleep(40);
  check("cursor: ... with one call", codex.calls.length === 2);
  clock += 1_000;
  cursorSize += 10;
  settle(service, s, "running", "finished");
  settle(service, s, "finished", "running");
  await sleep(DEBOUNCE + 60);
  check("cursor: a turn the user asked for describes at once", codex.calls.length === 3);
  // Past the floor of the description two turns back, inside the newest one's.
  clock += 35_000;
  settle(service, s, "running", "finished");
  settle(service, s, "finished", "running", { repeatSettle: true });
  await sleep(DEBOUNCE + 40);
  check("cursor: ... and restarts the floor", codex.calls.length === 3);
  settle(service, s, "idle", "finished");
  await sleep(DEBOUNCE + 60);
  check("cursor: a floored auto-turn is described once the window goes idle", codex.calls.length === 4);
  settle(service, s, "idle", "idle");
  await sleep(DEBOUNCE + 40);
  check("cursor: ... once", codex.calls.length === 4);
  clock += 61_000;
  settle(service, s, "running", "finished");
  settle(service, s, "finished", "running", { repeatSettle: true });
  await sleep(DEBOUNCE + 60);
  check("cursor: a repeat settle after the floor describes", codex.calls.length === 5);
  clock += 1_000;
  settle(service, s, "finished", "running", { repeatSettle: true, quietRestore: true });
  await sleep(DEBOUNCE + 40);
  check("cursor: a quiet restore still never describes", codex.calls.length === 5);
  await service.stop();

  // A user turn whose description is still owed: an auto-turn that starts
  // inside the debounce and then settles as a repeat describes it anyway.
  let oclock = 8_000_000;
  const owed = fakeDescriber("codex");
  const owing = make({ describers: [owed], now: () => oclock, extra: { loopRefreshMs: 60_000 } });
  const o = session("t-cursor-owed", { provider: "cursor" });
  owing.terminals.set(o.id, o);
  settle(owing.service, o, "finished");
  await sleep(DEBOUNCE + 60);
  oclock += 10_000;
  settle(owing.service, o, "running", "finished");
  settle(owing.service, o, "finished", "running");
  settle(owing.service, o, "running", "finished");
  await sleep(DEBOUNCE + 20);
  check("owed: an auto-turn starting inside the debounce cancels the user turn's timer", owed.calls.length === 1);
  settle(owing.service, o, "finished", "running", { repeatSettle: true });
  await sleep(DEBOUNCE + 60);
  check("owed: ... and its repeat settle still describes the user turn (the floor never eats it)", owed.calls.length === 2);
  await owing.service.stop();

  // A repeat settle while a description is in flight: the call in flight is
  // this floor's one call, so no second call follows it.
  let fclock = 9_000_000;
  const slow = fakeDescriber("codex");
  const flight = make({ describers: [slow], now: () => fclock, extra: { loopRefreshMs: 60_000 } });
  const f = session("t-cursor-flight", { provider: "cursor" });
  flight.terminals.set(f.id, f);
  settle(flight.service, f, "finished");
  await sleep(DEBOUNCE + 60);
  fclock += 61_000; // the floor is over: the next settle describes
  const release = slow.hold();
  settle(flight.service, f, "running", "finished");
  settle(flight.service, f, "finished", "running", { repeatSettle: true });
  await sleep(DEBOUNCE + 30);
  check("in flight: a repeat settle past the floor describes", slow.calls.length === 2);
  settle(flight.service, f, "running", "finished");
  settle(flight.service, f, "finished", "running", { repeatSettle: true });
  await sleep(DEBOUNCE + 30);
  release();
  await sleep(DEBOUNCE * 2 + 80);
  check("in flight: a repeat settle during that call makes no second call", slow.calls.length === 2);
  settle(flight.service, f, "idle", "finished");
  await sleep(DEBOUNCE + 60);
  check("in flight: ... and is described once the window goes idle", slow.calls.length === 3);
  settle(flight.service, f, "running", "idle");
  settle(flight.service, f, "finished", "running");
  await sleep(DEBOUNCE + 60);
  check("in flight: ... while a user turn after it still describes", slow.calls.length === 4);
  await flight.service.stop();

  // Unresolvable files: nothing to read, so nothing is described or looked up.
  const lost = fakeDescriber("codex");
  const lostLooks = [];
  const none = make({
    describers: [lost],
    extra: { cursorFiles: () => null, readTitle: async (entry) => { lostLooks.push(entry); return { title: null, key: null }; } },
  });
  const u = session("t-cursor-lost", { provider: "cursor" });
  none.terminals.set(u.id, u);
  settle(none.service, u, "finished");
  await sleep(DEBOUNCE + 60);
  check("cursor: no trusted transcript -> no call", lost.calls.length === 0);
  check("cursor: ... and the name look gets no meta path", lostLooks.every((entry) => entry.metaPath === null && entry.transcriptPath === null));
  await none.service.stop();
}

// --- held Stop: background work left running is still a turn boundary --------
{
  const codex = fakeDescriber("codex");
  const { service, terminals } = make({ describers: [codex] });
  const s = session("t-held", { state: "running" });
  terminals.set(s.id, s);
  s.aiSignalHold = true;
  service.onActivity(s, "running", "running", { heldStop: true });
  check("held: a held Stop shows 'updating'", field(service, s)?.status === "updating");
  service.onActivity(s, "running", "running");
  await sleep(DEBOUNCE + 60);
  check("held: described although the terminal stays running (a running call doesn't cancel it)",
    codex.calls.length === 1 && field(service, s)?.status === "ready");
  service.onActivity(s, "running", "running", { heldStop: true, quietRestore: true });
  await sleep(DEBOUNCE + 60);
  check("held: a quiet restore of a held Stop does not describe", codex.calls.length === 1);
  settle(service, s, "finished");
  settle(service, s, "running", "finished");
  await sleep(DEBOUNCE + 60);
  check("held: an ordinary settle followed by running is still cancelled", codex.calls.length === 1);
  await service.stop();
}

// --- on demand: a changed transcript is refreshed ------------------------------
{
  const codex = fakeDescriber("codex");
  let size = 100;
  const { service, terminals } = make({
    describers: [codex],
    digest: (entry, { prev }) => ({ text: "D", statKey: `claude:${entry.sessionId}:${size}:7`, semanticKey: prev ? "bbbbbbbbbbbbbbbb" : "aaaaaaaaaaaaaaaa" }),
    extra: { statFile: () => ({ size, mtimeMs: 7.4 }) },
  });
  const s = session("t-refresh");
  terminals.set(s.id, s);
  settle(service, s, "finished");
  await sleep(DEBOUNCE + 60);
  check("refresh: an unchanged transcript answers 'described' (one stat, no call)",
    codex.calls.length === 1 && service.request(s.id) === "described");
  size = 250;
  check("refresh: a grown transcript is queued again", service.request(s.id) === "queued");
  await sleep(40);
  check("refresh: ... and re-described", codex.calls.length === 2);
  check("prompt: a later call is shown the previous description, then the current headline last",
    codex.calls[1].prompt === "<session>\nD\n</session>\n<earlier>\nPREVIOUS DESCRIPTION: codex wrote this.\nHISTORY: (none)\n</earlier>\nCURRENT HEADLINE: codex headline" &&
      codex.calls[0].prompt === "<session>\nD\n</session>", JSON.stringify(codex.calls[1].prompt));
  check("instructions: keep the current headline unless the work moved on",
    /CURRENT HEADLINE/.test(DESCRIPTION_INSTRUCTIONS) && /exactly as written unless the main focus/.test(DESCRIPTION_INSTRUCTIONS));
  const busy = session("t-refresh-held", { state: "running" });
  terminals.set(busy.id, busy);
  check("refresh: a turn in progress still waits for its settle", service.request(busy.id) === "running");
  busy.aiSignalHold = true;
  check("refresh: a window parked on background work is described on demand", service.request(busy.id) === "queued");
  await sleep(40);
  check("refresh: ... although it is still running", codex.calls.length === 3 && field(service, busy)?.status === "ready");
  await service.stop();

  // A semantic skip remembers the new size, so the next ask is free.
  const quietCodex = fakeDescriber("codex");
  let qsize = 10;
  const skipping = make({
    describers: [quietCodex],
    digest: (entry, { prev }) => (prev
      ? { skip: "unchanged", statKey: `claude:${entry.sessionId}:${qsize}:7`, semanticKey: "aaaaaaaaaaaaaaaa" }
      : { text: "D", statKey: `claude:${entry.sessionId}:${qsize}:7`, semanticKey: "aaaaaaaaaaaaaaaa" }),
    extra: { statFile: () => ({ size: qsize, mtimeMs: 7 }) },
  });
  const q = session("t-skip-key");
  skipping.terminals.set(q.id, q);
  settle(skipping.service, q, "finished");
  await sleep(DEBOUNCE + 60);
  qsize = 20;
  check("skip-key: an appended transcript is asked again", skipping.service.request(q.id) === "queued");
  await sleep(40);
  check("skip-key: nothing worth describing -> no call, new size remembered",
    quietCodex.calls.length === 1 && skipping.service.request(q.id) === "described");
  await skipping.service.stop();
}

// --- a failure is retried on demand only once the transcript moved -----------
{
  const codex = fakeDescriber("codex", [fail("slow"), fail("slow"), { headline: "Now described", description: "It worked." }, fail("slow")]);
  let fsize = 10;
  const failing = make({
    describers: [codex],
    digest: (entry) => ({ text: "D", statKey: `claude:${entry.sessionId}:${fsize}:7`, semanticKey: "cccccccccccccccc" }),
    extra: { statFile: () => ({ size: fsize, mtimeMs: 7 }) },
  });
  const f = session("t-fail-ask");
  failing.terminals.set(f.id, f);
  settle(failing.service, f, "finished");
  await sleep(DEBOUNCE + 60);
  check("failed: a first description that failed shows 'failed'", field(failing.service, f)?.status === "failed" && codex.calls.length === 1);
  check("failed: opening the card on an unchanged transcript spends nothing",
    failing.service.request(f.id) === "described" && failing.service.request(f.id) === "described" && codex.calls.length === 1);
  fsize = 20;
  check("failed: a moved transcript is asked again", failing.service.request(f.id) === "queued");
  await sleep(40);
  check("failed: ... one more call, then nothing until it moves again",
    codex.calls.length === 2 && failing.service.request(f.id) === "described" && codex.calls.length === 2);
  fsize = 30;
  failing.service.request(f.id);
  await sleep(40);
  check("failed: a later success is shown", field(failing.service, f)?.status === "ready" && codex.calls.length === 3);
  fsize = 40;
  failing.service.request(f.id);
  await sleep(40);
  check("failed: a failed re-describe keeps the description and its error",
    field(failing.service, f)?.status === "failed" && field(failing.service, f)?.headline === "Now described" && codex.calls.length === 4);
  check("failed: ... and an unchanged transcript after it spends nothing", failing.service.request(f.id) === "described" && codex.calls.length === 4);
  failing.service.flush();
  const raw = JSON.parse(fsSync.readFileSync(failing.storePath, "utf8"));
  check("failed: the failure's transcript key is stored (no path)",
    raw.entries[f.id].error.statKey === `claude:${SID}:40:7` && raw.entries[f.id].statKey === `claude:${SID}:30:7`);
  const again = make({ describers: [fakeDescriber("codex")], extra: { statFile: () => ({ size: fsize, mtimeMs: 7 }) } });
  fsSync.copyFileSync(failing.storePath, again.storePath);
  again.service.load();
  again.terminals.set(f.id, f);
  check("failed: ... and survives a restart", again.service.request(f.id) === "described");
  delete raw.entries[f.id].error.statKey;
  const old = make({ describers: [fakeDescriber("codex")], extra: { statFile: () => ({ size: fsize, mtimeMs: 7 }) } });
  fsSync.writeFileSync(old.storePath, JSON.stringify(raw));
  old.service.load();
  old.terminals.set(f.id, f);
  check("failed: a failure stored without a key waits for the next turn, as before", old.service.request(f.id) === "described");
  await Promise.all([failing.service.stop(), again.service.stop(), old.service.stop()]);
}

// --- held Stops: a loop's iterations, and one landing mid-call ----------------
{
  let clock = 5_000_000;
  const codex = fakeDescriber("codex");
  const { service, terminals } = make({ describers: [codex], now: () => clock, extra: { loopRefreshMs: 60_000 } });
  const s = session("t-held-loop", { state: "running" });
  terminals.set(s.id, s);
  s.aiSignalHold = true;
  service.onActivity(s, "running", "running", { heldStop: true });
  await sleep(DEBOUNCE + 60);
  check("held floor: the first held Stop describes", codex.calls.length === 1);
  for (let i = 0; i < 3; i += 1) {
    clock += 10_000;
    service.onActivity(s, "running", "running", { heldStop: true });
    await sleep(DEBOUNCE + 20);
  }
  check("held floor: a loop's next held Stops inside loopRefreshMs make no call", codex.calls.length === 1);
  s.aiSignalHold = false;
  settle(service, s, "idle", "running");
  await sleep(DEBOUNCE + 60);
  check("held floor: ... the window stays owed, so its real settle describes it", codex.calls.length === 2);
  s.activity = { ...s.activity, state: "running" };
  s.aiSignalHold = true;
  clock += 61_000;
  service.onActivity(s, "running", "running", { heldStop: true });
  await sleep(DEBOUNCE + 60);
  check("held floor: a held Stop after the interval describes again", codex.calls.length === 3);
  await service.stop();

  const slow = fakeDescriber("codex");
  let n = 0;
  const mid = make({ describers: [slow], digest: () => { n += 1; return { text: `D${n}`, statKey: `k${n}`, semanticKey: "dddddddddddddddd" }; } });
  const m = session("t-held-mid", { state: "running" });
  mid.terminals.set(m.id, m);
  m.aiSignalHold = true;
  const release = slow.hold();
  mid.service.onActivity(m, "running", "running", { heldStop: true });
  await sleep(DEBOUNCE + 30);
  mid.service.onActivity(m, "running", "running", { heldStop: true });
  await sleep(DEBOUNCE + 30);
  check("held mid-call: the second held Stop waits behind the call in flight", slow.calls.length === 1);
  release();
  await sleep(DEBOUNCE + 60);
  check("held mid-call: ... then describes the newer turn although the window is still running",
    slow.calls.length === 2 && slow.calls[1].prompt.startsWith("<session>\nD2\n"));
  await mid.service.stop();
}

// --- name looks: off the hook's stack, backing off, done once described -------
{
  let clock = 9_000_000;
  let trustCalls = 0;
  const looks = [];
  const svc = make({
    now: () => clock,
    extra: {
      trustTranscript: (resume) => { trustCalls += 1; return resume?.transcriptPath || null; },
      readTitle: async () => { looks.push(clock); return { title: null, key: `k${looks.length}` }; },
    },
  });
  const s = session("t-name-loop");
  svc.terminals.set(s.id, s);
  svc.service.onActivity(s, "running", "idle");
  svc.service.summaryFor(s);
  const onStack = trustCalls;
  await sleep(5);
  check("name: the hook and the poll only queue the look (nothing resolved on their stack)", onStack === 0 && trustCalls === 1 && looks.length === 1);
  const pollAfter = async (ms) => { clock += ms; svc.service.summaryFor(s); await sleep(5); return looks.length; };
  const a = await pollAfter(5_001);
  const b = await pollAfter(5_001);
  const c = await pollAfter(5_000);
  check("name: a source that keeps growing without a name is looked at less often (5s, then 10s)", a === 2 && b === 2 && c === 3);
  settle(svc.service, s, "finished");
  await sleep(DEBOUNCE + 60);
  const d = await pollAfter(60_000);
  check("name: no more looks once the model has described the session", d === 3 && svc.service.summaryFor(s).windowDescription?.status === "ready");
  await svc.service.stop();
}

// --- history: carried forward call to call, kept, never inherited -----------
{
  const codex = fakeDescriber("codex", [
    { headline: "Fix the login bug", description: "You asked to fix the login bug. It is fixed.", history: ["Set up the test fixtures"] },
    { headline: "Fix the login bug", description: "You asked for the docs. They are drafted.", history: ["Set up the test fixtures", "Fixed the login bug"] },
    { headline: "Fix the login bug", description: "The docs are under review." }, // no history: keep it
    fail("slow"),
    { headline: "Tidy the README", description: "You asked to tidy the README. It is tidied." }, // a new session
    { headline: "Tidy the README", description: "Tidied.", history: ["Read the README"] },
    { headline: "Tidy the README", description: "Tidied again.", history: [] },
  ]);
  const { service, terminals, storePath, digestCalls } = make({ describers: [codex] });
  const s = session("t-history");
  terminals.set(s.id, s);
  const describe = async () => { settle(service, s, "finished"); await sleep(DEBOUNCE + 60); };
  const history = () => JSON.stringify(field(service, s)?.history);
  await describe();
  check("history: the first call has no earlier block, and asks for the compaction seed",
    codex.calls[0].prompt === `<session>\nDIGEST for ${SID}\n</session>` && digestCalls[0].options.seedHistory === true, JSON.stringify(codex.calls[0].prompt));
  check("history: stored and on the summary", history() === '["Set up the test fixtures"]', history());
  await describe();
  check("history: a later call carries the previous description and history in <earlier>; CURRENT HEADLINE stays last",
    codex.calls[1].prompt === `<session>\nDIGEST for ${SID}\n</session>\n<earlier>\nPREVIOUS DESCRIPTION: You asked to fix the login bug. It is fixed.\n` +
      "HISTORY:\n- Set up the test fixtures\n</earlier>\nCURRENT HEADLINE: Fix the login bug", JSON.stringify(codex.calls[1].prompt));
  check("history: a window with history is not seeded again", digestCalls[1].options.seedHistory === false);
  check("history: the model's new history replaces it", history() === '["Set up the test fixtures","Fixed the login bug"]', history());
  await describe();
  check("history: an answer without history keeps the previous one",
    history() === '["Set up the test fixtures","Fixed the login bug"]' && field(service, s).description === "The docs are under review.", history());
  await describe();
  check("history: a failure keeps the history with the description",
    field(service, s).status === "failed" && history() === '["Set up the test fixtures","Fixed the login bug"]', history());
  service.flush();
  const stored = fsSync.readFileSync(storePath, "utf8");
  check("history: stored as model text only (no digest, prompt or path)",
    JSON.stringify(JSON.parse(stored).entries["t-history"].history) === '["Set up the test fixtures","Fixed the login bug"]' &&
      !stored.includes("DIGEST") && !stored.includes("<earlier>") && !stored.includes("CURRENT HEADLINE") && !stored.includes("/fixture/"));
  const reload = make({ describers: [fakeDescriber("codex")] });
  fsSync.copyFileSync(storePath, reload.storePath);
  reload.service.load();
  reload.terminals.set(s.id, s);
  check("history: a restart restores it", JSON.stringify(field(reload.service, s)?.history) === '["Set up the test fixtures","Fixed the login bug"]');
  await reload.service.stop();

  // Another agent session in the window: no earlier block, nothing inherited.
  s.agentResume = { ...s.agentResume, sessionId: SID2 };
  await describe();
  check("history: a new session's first call has no earlier block or headline, and is seeded",
    codex.calls[4].prompt === `<session>\nDIGEST for ${SID2}\n</session>` && digestCalls[4].options.seedHistory === true, JSON.stringify(codex.calls[4].prompt));
  check("history: ... and inherits none", history() === "[]", history());
  await describe();
  await describe();
  check("history: an empty answer clears it", history() === "[]" && codex.calls[6].prompt.includes("HISTORY:\n- Read the README\n</earlier>"));
  await describe();
  check("history: ... so the next call is seeded again, its block saying (none)",
    digestCalls[7].options.seedHistory === true && codex.calls[7].prompt.includes("\nHISTORY: (none)\n</earlier>\nCURRENT HEADLINE: Tidy the README"));
  await service.stop();

  // On load: a stored history is cleaned, never trusted.
  const at = new Date(Date.now() - 60_000).toISOString();
  const described = (history) => ({
    sessionId: SID, headline: "h", description: "d.", provider: "codex", model: null, generatedAt: at,
    statKey: null, semanticKey: null, error: null, ...(history === undefined ? {} : { history }),
  });
  const disk = make({});
  fsSync.writeFileSync(disk.storePath, JSON.stringify({ version: 1, entries: {
    "t-h-ok": described(["a", "b"]),
    "t-h-string": described("not a list"),
    "t-h-mixed": described([1, "", " ", "x".repeat(101), "kept one", null, "two", "three", "four", "five"]),
    "t-h-absent": described(undefined),
    "t-h-failed": { sessionId: SID, history: ["never shown"], error: { code: "limits", at } },
  } }));
  disk.service.load();
  const historyOf = (id) => {
    const t = session(id);
    disk.terminals.set(id, t);
    return JSON.stringify(field(disk.service, t)?.history);
  };
  check("history load: a valid list is kept", historyOf("t-h-ok") === '["a","b"]');
  check("history load: a non-array becomes [] (the entry stays)", historyOf("t-h-string") === "[]");
  check("history load: non-strings, blanks and items over 100 chars dropped, the newest 4 kept",
    historyOf("t-h-mixed") === '["two","three","four","five"]', historyOf("t-h-mixed"));
  check("history load: an entry from before history reads as []", historyOf("t-h-absent") === "[]");
  check("history load: a failure with no description carries none", historyOf("t-h-failed") === "[]");
  await disk.service.stop();
}

finish("probe-window-description");
