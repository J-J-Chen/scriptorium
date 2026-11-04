// Retention core (phase 5 increment 5.14): how much disk the state dir uses,
// what could be removed or trimmed, and when that is done.
//
// createRetention({stateDir, config, log, lifecycle, whenReady, holdMs, ...})
//   register({id, label, scan, apply}) adds a provider (the terminals area's is
//     src/server/terminals/retention.js; the state files' quarantine and
//     backups are src/server/core/state-retention.js; a plugin's come through
//     the plugin host's ctx.retention, 5.15). scan(ctx) -> {candidates, skipped,
//     processChecks?} lists what it would act on now (processChecks: the
//     process listings it ran, logged as ps=<n>); apply(candidates, ctx) acts
//     on them, re-checking each one in its own tick, and answers {done,
//     skipped, failed}. A candidate is
//     {path (relative to stateDir), bytes, action: "delete"|"trim", reason:
//     one of RETENTION_REASONS, afterBytes?, modifiedAt?, ref} (`ref` is the
//     provider's own and never leaves the server). unregister(id) takes one
//     out (a failed plugin's): later passes and applies never reach it.
//   status() -> the GET /api/storage answer (below); scan() -> the same, fresh.
//   apply({providers?, scanId?}) -> POST /api/storage/apply's answer. It always
//     plans afresh, serialized with the passes: a scanId that no longer matches
//     the fresh plan answers 409 scan-changed with that plan (the confirm the
//     user saw is what the consent covers); in enforce mode while unarmed it
//     also arms (config.arm). A user's apply acts in either mode.
//   start() (the lifecycle entry, after listen) waits for whenReady() (the
//     terminal restore pool drained and no viewer demand holding the mirrors),
//     runs one pass, then one every 24 h through lifecycle.every. Past
//     readyCapMs the boot pass runs anyway but only computes: a pass acts only
//     once whenReady() has resolved (deferred=restore in its line), never
//     during the boot hold. stop() halts a pass between two files (each act is
//     one synchronous step, so none is left half done).
//
// A pass: the category byte counts, every provider's scan, and, only when the
// policy says enforce and armed, every provider's apply. Report mode only
// computes. Nothing here posts a notification or a system card in any mode:
// the result is the log line `[retention] pass ...` and GET /api/storage.
//
// The policy (retentionPolicy, pure): `report` never acts on its own.
// `enforce` acts when armed: the mode is an env or env-file line naming it
// (server.js passes a blank or invalid line as the default),
// this install began on the default budget preset (its settings.json records
// budgets.rule "empty", or this boot resolved that rule), or Apply now set
// budgets.enforceArmedAt. An install that switched to the default preset
// later (rule "set", a probe seed's, a hand edit) waits for Apply now.
//
// countCategories walks the state dir with readdir and lstat only: it never
// opens a file (secrets.json is a size, never contents) and never follows a
// symlink (claude-logins/ links into the user's own ~/.claude). It yields
// every `yieldEvery` entries and stops at `maxEntries` (partial: true).
//
// Imports only built-ins: everything else arrives in the parameters (layering
// rule S2).
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const RETENTION_MODES = Object.freeze(["enforce", "report"]);
export const RETENTION_DAY_MS = 86_400_000;
// A candidate's `reason`: orphan (nothing owns it), idle (unused that long),
// budget (over a total), expired (past its own retention window: a launch
// receipt, a quarantined file) and superseded (a backup beyond the newest
// copies kept). 5.15 added the last two.
export const RETENTION_REASONS = Object.freeze(["orphan", "idle", "budget", "expired", "superseded"]);

// The categories, in panel order. A top-level entry of the state dir belongs to
// the first row whose `dirs` (a directory), `files` (a file) or `match` (a
// file name) names it; anything else is `other`. Everything under a directory
// counts with that directory.
export const STORAGE_CATEGORIES = Object.freeze([
  Object.freeze({ id: "transcripts", label: "Terminal transcripts", dirs: ["transcripts"] }),
  Object.freeze({ id: "ptyhost", label: "Terminal hosts", dirs: ["ptyhost"] }),
  Object.freeze({ id: "requests", label: "Requests", dirs: ["requests"] }),
  Object.freeze({ id: "runLogs", label: "Request run logs", dirs: ["request-runs"] }),
  Object.freeze({ id: "reviews", label: "Reviews", dirs: ["pr-reviews"], files: ["pr-reviews.json"] }),
  // 5.15: the WAKE task history is kept for good (no provider); its own row so
  // the panel shows its size.
  Object.freeze({ id: "tasksHistory", label: "WAKE task history", files: ["tasks-history.json"] }),
  Object.freeze({ id: "agentLogins", label: "Agent account logins", dirs: ["claude-logins"] }),
  Object.freeze({ id: "backups", label: "Backups", dirs: ["backups"] }),
  Object.freeze({ id: "quarantine", label: "Quarantined files", match: /\.corrupt-/ }),
  Object.freeze({ id: "logs", label: "Logs", match: /\.log(?:\.[^/]*)?$/ }),
  Object.freeze({ id: "caches", label: "Caches", files: ["slack-user-names.json", "usage.json"] }),
  Object.freeze({ id: "secrets", label: "Credentials (size only)", files: ["secrets.json"] }),
  Object.freeze({ id: "state", label: "State files", match: /\.json$/ }),
  Object.freeze({ id: "other", label: "Other" }),
]);

// The category id of one top-level entry of the state dir.
export function categoryOf(name, { isDir = false } = {}, table = STORAGE_CATEGORIES) {
  for (const row of table) {
    if (isDir && row.dirs?.includes(name)) return row.id;
    if (!isDir && row.files?.includes(name)) return row.id;
    if (!isDir && row.match?.test(name)) return row.id;
  }
  return "other";
}

const pause = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

// Bytes and files per category under stateDir. fs: {readdir(dir,
// {withFileTypes}), lstat(path)} (promises). Never throws: an unreadable state
// dir answers every category at 0 with `error`.
export async function countCategories(stateDir, {
  fs: fsImpl = fs,
  table = STORAGE_CATEGORIES,
  maxEntries = 400_000,
  yieldEvery = 256,
  pauseMs = 2,
  shouldStop = () => false,
} = {}) {
  const totals = new Map(table.map((row) => [row.id, { id: row.id, label: row.label, bytes: 0, files: 0 }]));
  if (!totals.has("other")) totals.set("other", { id: "other", label: "Other", bytes: 0, files: 0 });
  let entries = 0;
  let partial = false;
  const answer = (extra = {}) => ({ categories: [...totals.values()], entries, partial, ...extra });
  const step = async () => {
    entries += 1;
    if (entries % yieldEvery === 0) {
      await nextTick();
      if (pauseMs > 0) await pause(pauseMs);
    }
  };
  const count = async (file, id) => {
    try {
      const stat = await fsImpl.lstat(file);
      const total = totals.get(id);
      total.bytes += Number(stat.size) || 0;
      total.files += 1;
    } catch {
      // Gone meanwhile: not counted.
    }
  };
  let top;
  try {
    top = await fsImpl.readdir(stateDir, { withFileTypes: true });
  } catch (error) {
    return answer({ error: error?.code || "unreadable" });
  }
  for (let index = 0; index < top.length; index += 1) {
    const entry = top[index];
    const isDir = entry.isDirectory();
    const id = categoryOf(entry.name, { isDir }, table);
    const stopped = () => {
      if (entries < maxEntries && !shouldStop()) return false;
      partial = true;
      totals.get(id).partial = true;
      // The top-level entries never reached: their categories are partial too.
      for (const rest of top.slice(index + 1)) totals.get(categoryOf(rest.name, { isDir: rest.isDirectory() }, table)).partial = true;
      return true;
    };
    if (stopped()) break;
    if (!isDir) {
      await count(path.join(stateDir, entry.name), id);
      await step();
      continue;
    }
    // A directory: walk it, never through a symlink (the Dirent type is the
    // link's own, so a linked directory is counted as the link).
    const stack = [path.join(stateDir, entry.name)];
    let halted = false;
    while (stack.length && !halted) {
      const dir = stack.pop();
      let list;
      try {
        list = await fsImpl.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of list) {
        if (stopped()) {
          halted = true;
          break;
        }
        const full = path.join(dir, child.name);
        if (child.isDirectory()) stack.push(full);
        else await count(full, id);
        await step();
      }
    }
    if (halted) break;
  }
  return answer();
}

// A stable id for a candidate list: what the confirm showed, in any order.
export function scanIdOf(candidates = []) {
  const lines = candidates
    .map((c) => [c.provider, c.path, c.action, c.reason, c.bytes, c.afterBytes ?? ""].join("\u0000"))
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

const validIso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

// The pure policy. mode: the retention.mode row's value; modeSource: its
// readRowSource (process | file | settings | default); presetRule: this boot's
// BUDGETS.rule; storedBudgets: settings.json's `budgets` object.
export function retentionPolicy({ mode, modeSource = "default", preset = null, presetRule = null, storedBudgets = null } = {}) {
  const resolved = RETENTION_MODES.includes(mode) ? mode : "report";
  const budgets = storedBudgets && typeof storedBudgets === "object" && !Array.isArray(storedBudgets) ? storedBudgets : {};
  const enforceArmedAt = validIso(budgets.enforceArmedAt) ? budgets.enforceArmedAt : null;
  const base = { mode: resolved, preset, enforceArmedAt };
  if (resolved === "report") return { ...base, armed: false, armedBy: null, waitingForApply: false };
  let armedBy = null;
  if (modeSource === "process" || modeSource === "file") armedBy = "env";
  else if (presetRule === "empty" || budgets.rule === "empty") armedBy = "new-install";
  else if (enforceArmedAt) armedBy = "apply";
  return { ...base, armed: Boolean(armedBy), armedBy, waitingForApply: !armedBy };
}

function codedError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

const publicCandidate = ({ ref: _ref, ...rest }) => rest;

function totalsOf(candidates) {
  let bytes = 0;
  let freeBytes = 0;
  let deletes = 0;
  let trims = 0;
  for (const c of candidates) {
    bytes += c.bytes;
    if (c.action === "delete") {
      deletes += 1;
      freeBytes += c.bytes;
    } else {
      trims += 1;
      freeBytes += Math.max(0, c.bytes - (c.afterBytes ?? c.bytes));
    }
  }
  return { candidates: candidates.length, deletes, trims, bytes, freeBytes };
}

export function createRetention({
  stateDir,
  config = {},
  log = console,
  lifecycle = null,
  whenReady = () => Promise.resolve(),
  readyCapMs = 600_000,
  holdMs = 0,
  pauseMs = 5,
  everyMs = RETENTION_DAY_MS,
  categoriesTtlMs = 600_000,
  scanTtlMs = 60_000,
  countCategories: count = countCategories,
  now = Date.now,
} = {}) {
  const providers = new Map();
  let started = false;
  let stopped = false;
  let bootDone = false;
  let lastPass = null;
  let generation = 0;
  let queue = Promise.resolve();
  let scanCache = null; // {at, generation, promise}
  let categoriesCache = null; // {at, value}
  let categoriesInflight = null;
  let cancelEvery = null;
  // whenReady() resolved: the restore pool drained and no boot hold. Until
  // then a pass only computes (start's cap runs the boot pass without it).
  let restoreSettled = false;

  const info = (line) => (log.info ?? log.log)?.call(log, line);
  const warn = (...args) => (log.warn ?? log.log)?.call(log, ...args);

  // One pass or apply at a time; a failure never wedges the queue.
  function serialize(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  function policy() {
    let storedBudgets = null;
    try {
      storedBudgets = config.storedBudgets?.() ?? null;
    } catch {
      storedBudgets = null;
    }
    return retentionPolicy({
      mode: config.mode,
      modeSource: config.modeSource,
      preset: config.preset ?? null,
      presetRule: config.presetRule ?? null,
      storedBudgets,
    });
  }

  function register({ id, label, scan, apply }) {
    if (typeof id !== "string" || !id) throw new Error("retention: a provider needs an id");
    if (providers.has(id)) throw new Error(`retention: provider ${id} is already registered`);
    if (typeof scan !== "function" || typeof apply !== "function") throw new Error(`retention: provider ${id} needs scan and apply`);
    providers.set(id, { id, label: label || id, scan, apply });
  }

  // A provider out (a failed plugin's): the next status, pass or apply plans
  // without it. True when it was registered.
  function unregister(id) {
    if (!providers.delete(id)) return false;
    generation += 1;
    scanCache = null;
    return true;
  }

  // Each act's pacing: a yield, a short pause and (probe instances only) the
  // test hold, so a viewer can connect between two files.
  async function between(label) {
    await nextTick();
    if (pauseMs > 0) await pause(pauseMs);
    if (holdMs > 0 && !stopped) {
      info(`[test] retention held before ${label}`);
      await pause(holdMs);
    }
  }

  const ctx = () => ({ now, shouldStop: () => stopped, between });

  // Every provider's scan: {candidates (with ref), skipped, processChecks, at, scanId}.
  async function planAll() {
    const candidates = [];
    const skipped = [];
    let processChecks = 0;
    for (const provider of providers.values()) {
      let result;
      try {
        result = await provider.scan(ctx());
      } catch (error) {
        warn(`[retention] ${provider.id} scan failed:`, error?.message || error);
        skipped.push({ provider: provider.id, reason: "scan-failed" });
        continue;
      }
      for (const c of result?.candidates || []) candidates.push({ ...c, provider: provider.id });
      for (const s of result?.skipped || []) skipped.push({ provider: provider.id, ...s });
      processChecks += Number(result?.processChecks) || 0;
    }
    return { at: now(), candidates, skipped, processChecks, scanId: scanIdOf(candidates.map(publicCandidate)) };
  }

  function cachedPlan() {
    const at = now();
    if (!scanCache || scanCache.generation !== generation || at - scanCache.at >= scanTtlMs) {
      const mine = { at, generation, promise: planAll() };
      scanCache = mine;
      mine.promise.catch(() => {
        if (scanCache === mine) scanCache = null;
      });
    }
    return scanCache.promise;
  }

  function storePlan(plan) {
    scanCache = { at: plan.at, generation, promise: Promise.resolve(plan) };
  }

  async function freshCategories() {
    const t0 = now();
    const value = await count(stateDir, { shouldStop: () => stopped });
    value.ms = Math.max(0, now() - t0);
    value.at = now();
    categoriesCache = { at: value.at, value };
    return value;
  }

  // Memoized; a stale value answers at once while a fresh one is counted.
  function categories({ fresh = false } = {}) {
    if (!categoriesInflight && (fresh || !categoriesCache || now() - categoriesCache.at >= categoriesTtlMs)) {
      categoriesInflight = freshCategories().finally(() => {
        categoriesInflight = null;
      });
    }
    if (categoriesCache && !fresh) return Promise.resolve(categoriesCache.value);
    return categoriesInflight ?? Promise.resolve(categoriesCache?.value);
  }

  async function applyPlan(plan, only) {
    const done = [];
    const skipped = [];
    const failed = [];
    for (const provider of providers.values()) {
      if (only && !only.has(provider.id)) continue;
      const mine = plan.candidates.filter((c) => c.provider === provider.id);
      if (!mine.length) continue;
      let result;
      try {
        result = await provider.apply(mine, ctx());
      } catch (error) {
        warn(`[retention] ${provider.id} apply failed:`, error?.message || error);
        failed.push({ provider: provider.id, path: null, error: error?.code || "error" });
        continue;
      }
      for (const d of result?.done || []) {
        done.push({ provider: provider.id, ...d });
        info(d.action === "delete"
          ? `[retention] removed ${d.path} (${d.before} bytes, ${d.reason})`
          : `[retention] trimmed ${d.path} ${d.before} -> ${d.after} bytes (${d.reason})`);
      }
      for (const s of result?.skipped || []) skipped.push({ provider: provider.id, ...s });
      for (const f of result?.failed || []) {
        failed.push({ provider: provider.id, ...f });
        warn(`[retention] ${f.path} failed: ${f.error}`);
      }
    }
    generation += 1;
    scanCache = null;
    if (categoriesCache) categoriesCache.at = -Infinity; // recount on the next read
    const freedBytes = done.reduce((sum, d) => sum + Math.max(0, (d.before ?? 0) - (d.after ?? 0)), 0);
    return {
      removed: done.filter((d) => d.action === "delete").length,
      trimmed: done.filter((d) => d.action === "trim").length,
      freedBytes,
      done: done.map(({ ref: _ref, ...rest }) => rest),
      skipped,
      failed,
    };
  }

  async function pass(trigger) {
    return serialize(async () => {
      if (stopped) return null;
      const rule = policy();
      const cats = await categories({ fresh: true });
      if (stopped) return null;
      const plan = await planAll();
      let applied = null;
      const wouldAct = rule.mode === "enforce" && rule.armed && plan.candidates.length > 0;
      const deferred = wouldAct && !restoreSettled ? "restore" : null;
      if (!stopped && wouldAct && !deferred) {
        applied = await applyPlan(plan, null);
      } else {
        storePlan(plan);
      }
      const totals = totalsOf(plan.candidates);
      lastPass = {
        at: new Date(now()).toISOString(),
        trigger,
        mode: rule.mode,
        armed: rule.armed,
        acted: Boolean(applied),
        ...(deferred ? { deferred } : {}),
        candidates: totals.candidates,
        bytes: totals.bytes,
        ...(applied ? { removed: applied.removed, trimmed: applied.trimmed, freedBytes: applied.freedBytes, skippedAtApply: applied.skipped.length, failed: applied.failed.length } : {}),
      };
      info(
        `[retention] pass trigger=${trigger} mode=${rule.mode} armed=${rule.armed ? "yes" : "no"} ` +
        `candidates=${totals.candidates} bytes=${totals.bytes} ps=${plan.processChecks} categoriesMs=${Math.round(cats?.ms ?? 0)}` +
        (applied ? ` removed=${applied.removed} trimmed=${applied.trimmed} freed=${applied.freedBytes}` : "") +
        (deferred ? ` deferred=${deferred}` : "") +
        (plan.skipped.length ? ` skipped=${[...new Set(plan.skipped.map((s) => s.reason))].join(",")}` : ""),
      );
      return lastPass;
    });
  }

  function answerOf(rule, plan, cats) {
    const candidates = plan ? plan.candidates.map(publicCandidate) : [];
    return {
      ok: true,
      mode: rule.mode,
      armed: rule.armed,
      armedBy: rule.armedBy,
      waitingForApply: rule.waitingForApply,
      enforceArmedAt: rule.enforceArmedAt,
      preset: rule.preset,
      pending: !bootDone,
      scannedAt: plan ? new Date(plan.at).toISOString() : null,
      scanId: plan ? plan.scanId : null,
      categories: cats?.categories ?? [],
      categoriesAt: Number.isFinite(cats?.at) ? new Date(cats.at).toISOString() : null,
      categoriesPartial: Boolean(cats?.partial),
      candidates,
      totals: { ...totalsOf(candidates), stateBytes: (cats?.categories ?? []).reduce((sum, c) => sum + c.bytes, 0) },
      skipped: plan ? plan.skipped : [],
      lastPass,
    };
  }

  async function status() {
    const rule = policy();
    if (!bootDone) return answerOf(rule, null, null);
    const [cats, plan] = await Promise.all([categories(), cachedPlan()]);
    return answerOf(rule, plan, cats);
  }

  async function scan() {
    const rule = policy();
    const [cats, plan] = await Promise.all([categories({ fresh: true }), serialize(planAll)]);
    storePlan(plan);
    return answerOf(rule, plan, cats);
  }

  async function apply({ providers: asked, scanId } = {}) {
    if (asked !== undefined && asked !== null) {
      if (!Array.isArray(asked) || !asked.every((id) => typeof id === "string")) {
        throw codedError(400, "invalid-request", "providers is a list of provider ids");
      }
      const unknown = asked.filter((id) => !providers.has(id));
      if (unknown.length) throw codedError(400, "unknown-provider", `${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not a storage provider`, { providers: unknown });
    }
    if (scanId !== undefined && scanId !== null && typeof scanId !== "string") {
      throw codedError(400, "invalid-request", "scanId is the string GET /api/storage answered");
    }
    if (!bootDone) throw codedError(409, "boot-pending", "The first storage pass has not run yet; try again shortly.");
    if (stopped) throw codedError(503, "stopping", "The server is restarting.");
    return serialize(async () => {
      const plan = await planAll();
      if (typeof scanId === "string" && scanId !== plan.scanId) {
        storePlan(plan);
        info(`[retention] apply refused scan-changed candidates=${plan.candidates.length} ps=${plan.processChecks}`);
        const cats = await categories();
        return { status: 409, body: { ...answerOf(policy(), plan, cats), ok: false, code: "scan-changed", error: "The list changed since it was shown: review the new one." } };
      }
      const before = policy();
      let armedNow = false;
      if (before.mode === "enforce" && !before.armed) {
        try {
          armedNow = config.arm?.(new Date(now()).toISOString()) === true;
        } catch (error) {
          warn("[retention] arming failed:", error?.message || error);
        }
      }
      const result = await applyPlan(plan, asked ? new Set(asked) : null);
      const after = policy();
      info(
        `[retention] apply mode=${before.mode} armed=${after.armed ? "yes" : "no"}${armedNow ? " (armed now)" : ""} ` +
        `candidates=${plan.candidates.length} ps=${plan.processChecks} removed=${result.removed} trimmed=${result.trimmed} freed=${result.freedBytes}`,
      );
      return {
        status: 200,
        body: {
          ok: true,
          mode: after.mode,
          armed: after.armed,
          armedBy: after.armedBy,
          armedNow,
          enforceArmedAt: after.enforceArmedAt,
          scanId: plan.scanId,
          ...result,
        },
      };
    });
  }

  function start() {
    if (started) return;
    started = true;
    (async () => {
      try {
        let timer = null;
        // A rejection (never from whenRestoreSettled) leaves acting off this
        // boot: the passes still compute, and Apply now still acts.
        const ready = Promise.resolve().then(() => whenReady()).then(() => {
          restoreSettled = true;
        }, (error) => {
          warn("[retention] the terminal restore wait failed; passes only compute this boot:", error?.message || error);
        });
        await Promise.race([
          ready,
          new Promise((resolve) => {
            timer = setTimeout(() => {
              warn(`[retention] the terminal restore did not settle in ${Math.round(readyCapMs / 1000)}s; the boot pass only computes`);
              resolve();
            }, readyCapMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        if (stopped) return;
        await pass("boot");
      } catch (error) {
        warn("[retention] boot pass failed:", error?.message || error);
      } finally {
        bootDone = true;
      }
      if (!stopped && lifecycle?.every) {
        try {
          cancelEvery = lifecycle.every("retention", everyMs, () => pass("daily"));
        } catch (error) {
          warn("[retention] the daily pass could not start:", error?.message || error);
        }
      }
    })();
  }

  function stop() {
    stopped = true;
    cancelEvery?.();
    cancelEvery = null;
  }

  return {
    register,
    unregister,
    status,
    scan,
    apply,
    start,
    stop,
    pass,
    policy,
    providers: () => [...providers.values()].map(({ id, label }) => ({ id, label })),
    isBootDone: () => bootDone,
    isRestoreSettled: () => restoreSettled,
  };
}
