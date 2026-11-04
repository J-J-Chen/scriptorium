// probe-retention.mjs — the retention core and the terminals' provider, pure
// and on temp files (phase 5 increment 5.14; docs/agents/foundation.md
// "Retention", docs/agents/terminal-backend.md "src/server/terminals/retention.js").
// Standalone: `node scripts/probe-retention.mjs`. Unit tier: no server, no pty,
// no network; a temp dir under the OS temp root, removed on exit.
//
//   (a) retentionPolicy's truth table: report never armed; enforce armed by an
//       env line, a new install (rule "empty") or Apply now's enforceArmedAt;
//       anything else waits for Apply now.
//   (b) the budget rows under both presets (resolveConfig on the real SCHEMA):
//       legacy report/0/1 MiB/0, default enforce/14/1 MiB/2 GiB.
//   (c) classifyTerminalFile and the orphan rules: registered, workspace and
//       spawning ids kept, every file of an id older than 24 h, a socket only
//       when it is one and its prefix is free, unknown and .tmp names ignored;
//       orphanPassHealth's skips.
//   (d) atRestIneligible's reasons, the idle and budget plans (oldest first,
//       off at 0).
//   (e) the provider on temp files: ps zero times with no candidate, exactly
//       once with any; a live daemon's files dropped, a failed ps keeps all;
//       apply re-checks (a registration since the scan keeps the file), trims
//       in place.
//   (f) createRetention: report never applies, armed enforce does, waiting
//       does not; Apply now acts in report without arming, arms a waiting
//       enforce; scan-changed 409, unknown-provider 400, boot-pending 409;
//       past readyCapMs the boot pass only computes until whenReady settles;
//       unregister (5.15) drops a provider from the next plan.
//   (g) trimTranscriptAtRest: composeTailReplay's bytes, the ?1049h prelude,
//       0600, no temp left, mtime kept, a small file untouched, a symlink
//       refused.
//   (h) countCategories: readdir + lstat only (any other fs call throws),
//       never through a symlink, partial at maxEntries; categoryOf; scanIdOf.
import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { SCHEMA } from "../config/schema.js";
import { resolveConfig } from "../config/load.js";
import {
  categoryOf,
  countCategories,
  createRetention,
  retentionPolicy,
  scanIdOf,
} from "../src/server/core/retention.js";
import {
  atRestIneligible,
  classifyTerminalFile,
  createTerminalRetentionProvider,
  orphanPassHealth,
  planTerminalRetention,
  splitLive,
} from "../src/server/terminals/retention.js";
import { composeTailReplay, trimTranscriptAtRest } from "../transcript-lib.js";

const tmp = tmpDir("retention");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-10-20T12:00:00.000Z");
// Fictional terminal ids.
const id = (n) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-${String(n).padStart(12, "0")}`;
const A = id(1);
const B = id(2);
const C = id(3);
const D = id(4);
const E = id(5);
const p13 = (x) => x.slice(0, 13);

// --- (a) the policy ------------------------------------------------------------
{
  const table = [
    ["report from the default", { mode: "report" }, { armed: false, armedBy: null, waitingForApply: false }],
    ["report even from an env line", { mode: "report", modeSource: "process" }, { armed: false, armedBy: null, waitingForApply: false }],
    ["an unknown mode reads as report", { mode: "sometimes" }, { mode: "report", armed: false }],
    ["enforce from the shell env is armed (env)", { mode: "enforce", modeSource: "process", presetRule: "set" }, { armed: true, armedBy: "env" }],
    ["enforce from an env file is armed (env)", { mode: "enforce", modeSource: "file", presetRule: "set" }, { armed: true, armedBy: "env" }],
    ["enforce on a new install (this boot's rule empty)", { mode: "enforce", presetRule: "empty" }, { armed: true, armedBy: "new-install" }],
    ["enforce on a new install (stored rule empty)", { mode: "enforce", presetRule: "stored", storedBudgets: { preset: "default", rule: "empty" } }, { armed: true, armedBy: "new-install" }],
    ["enforce after a preset switch waits", { mode: "enforce", presetRule: "stored", storedBudgets: { preset: "default", rule: "set" } }, { armed: false, armedBy: null, waitingForApply: true }],
    ["enforce on a probe seed waits", { mode: "enforce", presetRule: "stored", storedBudgets: { preset: "default", rule: "probe-lib" } }, { armed: false, waitingForApply: true }],
    ["enforce armed by Apply now", { mode: "enforce", presetRule: "stored", storedBudgets: { rule: "set", enforceArmedAt: "2026-10-19T08:00:00.000Z" } }, { armed: true, armedBy: "apply", enforceArmedAt: "2026-10-19T08:00:00.000Z" }],
    ["an invalid enforceArmedAt arms nothing", { mode: "enforce", presetRule: "stored", storedBudgets: { rule: "set", enforceArmedAt: "soon" } }, { armed: false, waitingForApply: true, enforceArmedAt: null }],
    ["a non-object budgets is ignored", { mode: "enforce", presetRule: "stored", storedBudgets: ["empty"] }, { armed: false, waitingForApply: true }],
  ];
  for (const [label, input, want] of table) {
    const got = retentionPolicy(input);
    const ok = Object.entries(want).every(([key, value]) => got[key] === value);
    check(`policy: ${label}`, ok, JSON.stringify(got));
  }
}

// --- (b) the budget rows under both presets ----------------------------------------
{
  const keys = ["retention.mode", "terminal.transcriptIdleDays", "terminal.transcriptIdleTailBytes", "terminal.transcriptBudgetBytes"];
  const legacy = resolveConfig({ schema: SCHEMA, mode: "primary", preset: "legacy" });
  const fresh = resolveConfig({ schema: SCHEMA, mode: "primary", preset: "default" });
  const pick = (out) => keys.map((key) => out.values[key]);
  check("the legacy preset: report, idle off, 1 MiB tail, budget off (the owner's install)",
    JSON.stringify(pick(legacy)) === JSON.stringify(["report", 0, 1_048_576, 0]) &&
    keys.every((key) => legacy.sources[key] === "default"), JSON.stringify(pick(legacy)));
  check("the default preset: enforce, 14 days, 1 MiB tail, 2 GiB",
    JSON.stringify(pick(fresh)) === JSON.stringify(["enforce", 14, 1_048_576, 2_147_483_648]), JSON.stringify(pick(fresh)));
  const env = resolveConfig({
    schema: SCHEMA, mode: "primary", preset: "legacy",
    processEnv: { SCRIPTORIUM_RETENTION: "enforce", REPORT_VIEWER_TRANSCRIPT_IDLE_DAYS: "7", SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES: "0" },
  });
  check("an env line wins under legacy (either prefix); budget 0 stays off",
    env.values["retention.mode"] === "enforce" && env.sources["retention.mode"] === "process" &&
    env.values["terminal.transcriptIdleDays"] === 7 && env.values["terminal.transcriptBudgetBytes"] === 0,
    JSON.stringify(pick(env)));
  const hold = resolveConfig({ schema: SCHEMA, mode: "probe", fileEnv: { SCRIPTORIUM_TEST_RETENTION_HOLD_MS: "900" } });
  check("the hold seam is shell-env only: an env-file line is ignored", hold.values["test.retentionHoldMs"] === 0,
    String(hold.values["test.retentionHoldMs"]));
}

// --- (c) names, orphans, health ----------------------------------------------------
{
  check("classify: a transcript", JSON.stringify(classifyTerminalFile("transcripts", `${A}.log`)) ===
    JSON.stringify({ id: A, prefix: p13(A), kind: "transcript" }));
  check("classify: each ptyhost companion",
    ["pid.json", "exit.json", "log", "log.old"].every((ext) => classifyTerminalFile("ptyhost", `${A}.${ext}`)?.kind === "ptyhost"));
  check("classify: a socket names a 13-character prefix",
    JSON.stringify(classifyTerminalFile("ptyhost", `${p13(A)}.sock`)) === JSON.stringify({ id: null, prefix: p13(A), kind: "socket" }));
  check("classify: temp files, other names and other dirs are never ours",
    [["transcripts", `${A}.log.tmp`], ["transcripts", "notes.txt"], ["ptyhost", `${A}.pid.json.tmp`],
      ["ptyhost", `${A}.log.rest-trim.tmp`], ["dtach", `${A}.sock`], ["transcripts", `${A}.pid.json`], ["ptyhost", "x.sock"]]
      .every(([dir, name]) => classifyTerminalFile(dir, name) === null));

  const old = NOW - 25 * HOUR;
  const young = NOW - 23 * HOUR;
  const f = (dir, name, mtimeMs, extra = {}) => ({ dir, name, size: 100, mtimeMs, isFile: true, isSocket: false, ...extra });
  const sock = (name, mtimeMs) => f("ptyhost", name, mtimeMs, { isFile: false, isSocket: true });
  const entries = [
    f("transcripts", `${A}.log`, old), sock(`${p13(A)}.sock`, old), // registered
    f("transcripts", `${B}.log`, old), f("ptyhost", `${B}.pid.json`, old), f("ptyhost", `${B}.exit.json`, old),
    f("ptyhost", `${B}.log`, old), f("ptyhost", `${B}.log.old`, old), sock(`${p13(B)}.sock`, old), // orphan
    f("transcripts", `${C}.log`, old), f("ptyhost", `${C}.log`, young), sock(`${p13(C)}.sock`, old), // one young file
    f("transcripts", `${D}.log`, old), // a workspace item names it
    f("transcripts", `${E}.log`, old, { isFile: false }), // a symlink
    f("ptyhost", `${p13(E)}.sock`, old), // a regular file named like a socket
    f("transcripts", `${B}.log.tmp`, old), f("transcripts", "notes.txt", old),
  ];
  const plan = planTerminalRetention({ now: NOW, entries, registered: new Set([A]), keep: new Set([D]), policy: {} });
  const paths = plan.candidates.map((c) => c.path).sort();
  const wantB = [`transcripts/${B}.log`, `ptyhost/${B}.pid.json`, `ptyhost/${B}.exit.json`, `ptyhost/${B}.log`,
    `ptyhost/${B}.log.old`, `ptyhost/${p13(B)}.sock`].sort();
  check("orphans: exactly the unregistered id's six files (all its files 25 h old)", JSON.stringify(paths) === JSON.stringify(wantB),
    paths.join(" "));
  check("orphans: every candidate is a delete with reason orphan and its modifiedAt",
    plan.candidates.every((c) => c.action === "delete" && c.reason === "orphan" && c.modifiedAt === new Date(old).toISOString()));
  check("orphans: an id with one 23 h file keeps all its files and its socket (orphan-young)",
    plan.skipped.some((s) => s.reason === "orphan-young" && s.count === 3), JSON.stringify(plan.skipped));
  const spawning = planTerminalRetention({ now: NOW, entries, registered: new Set([A]), keep: new Set([D, B]), policy: {} });
  check("orphans: a create in flight (keep) holds its files", spawning.candidates.length === 0, JSON.stringify(spawning.candidates.map((c) => c.path)));
  const youngAll = planTerminalRetention({ now: NOW - 2 * HOUR, entries, registered: new Set([A]), keep: new Set([D]), policy: {} });
  check("orphans: 23 h old is young (nothing)", youngAll.candidates.length === 0);
  const unhealthy = planTerminalRetention({ now: NOW, entries, registered: new Set([A]), health: { ok: false, reason: "registry-empty" } });
  check("orphans: an unhealthy registry skips the rule", unhealthy.candidates.length === 0 &&
    unhealthy.skipped.some((s) => s.reason === "registry-empty"), JSON.stringify(unhealthy.skipped));

  const healthTable = [
    ["no problem, entries", { facts: { fileEntries: 3, failedEntries: 0, rediscovered: 0 }, transcriptFiles: 4 }, true, null],
    ["a corrupt registry", { problem: "corrupt", facts: { fileEntries: 0, failedEntries: 0, rediscovered: 0 } }, false, "registry-quarantined"],
    ["a newer registry", { problem: "newer", facts: { fileEntries: 1 } }, false, "registry-newer"],
    ["another problem", { problem: "backup-failed", facts: { fileEntries: 1 } }, false, "registry-problem"],
    ["a failed entry", { facts: { fileEntries: 3, failedEntries: 1, rediscovered: 0 } }, false, "registry-quarantined"],
    ["rediscovered daemons", { facts: { fileEntries: 3, failedEntries: 0, rediscovered: 2 } }, false, "registry-rediscovered"],
    ["an empty registry beside transcripts", { facts: { fileEntries: 0, failedEntries: 0, rediscovered: 0 }, transcriptFiles: 2 }, false, "registry-empty"],
    ["an empty registry, no transcripts", { facts: { fileEntries: 0, failedEntries: 0, rediscovered: 0 }, transcriptFiles: 0 }, true, null],
    ["before the restore", { facts: null }, false, "restore-unknown"],
  ];
  for (const [label, input, ok, reason] of healthTable) {
    const got = orphanPassHealth(input);
    check(`health: ${label}`, got.ok === ok && got.reason === reason, JSON.stringify(got));
  }
}

// --- (d) eligibility, idle and budget ----------------------------------------------
{
  const dead = { isSpawning: () => false, deadCertain: () => true, pidAlive: () => false };
  const base = { id: A, host: "ptyhost", exitedAt: "2026-10-01T00:00:00Z", clients: new Set() };
  const table = [
    ["no session", null, dead, "closed"],
    ["closed", { ...base, closed: true }, dead, "closed"],
    ["a foreign (read-only) session", { ...base, readOnly: true }, dead, "foreign"],
    ["a dtach session", { ...base, host: "dtach" }, dead, "host"],
    ["a viewer", { ...base, clients: new Set(["ws"]) }, dead, "viewer"],
    ["a live link", { ...base, hostLink: {} }, dead, "live-link"],
    ["an attach in flight", { ...base, hostConnecting: true }, dead, "attaching"],
    ["a spawn in flight", base, { ...dead, isSpawning: () => true }, "spawning"],
    ["a version-blocked daemon", { ...base, hostVersionBlocked: true }, dead, "foreign-daemon"],
    ["a superseded daemon", { ...base, hostSuperseded: true }, dead, "foreign-daemon"],
    ["awaiting its splice", { ...base, mirrorSeed: "pending-splice" }, dead, "pending"],
    ["its recorded pid alive", base, { ...dead, pidAlive: () => true }, "live-pid"],
    ["running, not dead-certain", { ...base, exitedAt: null }, { ...dead, deadCertain: () => false }, "running"],
    ["exited", base, dead, null],
    ["hibernated", { ...base, exitedAt: null, hibernatedAt: "2026-10-01T00:00:00Z" }, { ...dead, deadCertain: () => false }, null],
    ["dead-certain, not marked exited", { ...base, exitedAt: null }, dead, null],
  ];
  for (const [label, session, facts, want] of table) {
    const got = atRestIneligible(session, facts);
    check(`eligibility: ${label} -> ${want ?? "eligible"}`, got === want, String(got));
  }

  const MiB = 1_048_576;
  const t = (n, ageDays, size) => ({ dir: "transcripts", name: `${id(n)}.log`, size, mtimeMs: NOW - ageDays * DAY, isFile: true, isSocket: false });
  const entries = [t(11, 30, 5 * MiB), t(12, 20, 3 * MiB), t(13, 2, 9 * MiB), t(14, 0.5, 9 * MiB), t(15, 40, MiB / 2), t(16, 25, 4 * MiB)];
  const registered = new Set([11, 12, 13, 14, 15, 16].map(id));
  const asked = [];
  const ineligible = (x) => {
    asked.push(x);
    return x === id(16) ? "viewer" : null;
  };
  const idle = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { idleDays: 14, idleTailBytes: MiB } });
  check("idle: trims only registered, eligible transcripts idle 14+ days over the tail",
    JSON.stringify(idle.candidates.map((c) => c.path).sort()) === JSON.stringify([`transcripts/${id(11)}.log`, `transcripts/${id(12)}.log`]) &&
    idle.candidates.every((c) => c.action === "trim" && c.reason === "idle" && c.afterBytes === MiB),
    JSON.stringify(idle.candidates.map((c) => c.path)));
  check("idle: an ineligible session is skipped by its reason", idle.skipped.some((s) => s.reason === "viewer" && s.count === 1),
    JSON.stringify(idle.skipped));
  asked.length = 0;
  const off = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { idleDays: 0, budgetBytes: 0, idleTailBytes: MiB } });
  check("idle and budget off at 0: nothing, and no session is even asked", off.candidates.length === 0 && asked.length === 0);
  // A trimmed file is its tail plus a mode prelude: just over the tail, under
  // the 1.5x high-water, so the next pass leaves it (no daily re-trim).
  const rested = planTerminalRetention({
    now: NOW, entries: [t(17, 30, MiB + 200), t(18, 30, Math.round(1.5 * MiB) + 1)], registered: new Set([id(17), id(18)]),
    ineligible: () => null, policy: { idleDays: 14, budgetBytes: 1, idleTailBytes: MiB },
  });
  check("idle and budget: a file under 1.5x the tail is never re-trimmed",
    JSON.stringify(rested.candidates.map((c) => c.path)) === JSON.stringify([`transcripts/${id(18)}.log`]),
    JSON.stringify(rested.candidates.map((c) => c.path)));

  // total 30.5 MiB; budget 25 MiB: oldest eligible over the tail, 24 h quiet
  // (the 40 d file is under the tail, the 25 d one has a viewer): 30 d -> 26.5,
  // 20 d -> 24.5, done.
  const budget = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { budgetBytes: 25 * MiB, idleTailBytes: MiB } });
  check("budget: the oldest eligible first, until under budget (30 d, then 20 d)",
    JSON.stringify(budget.candidates.map((c) => c.path)) === JSON.stringify([`transcripts/${id(11)}.log`, `transcripts/${id(12)}.log`]) &&
    budget.candidates.every((c) => c.reason === "budget"), JSON.stringify(budget.candidates.map((c) => c.path)));
  const tight = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { budgetBytes: 2 * MiB, idleTailBytes: MiB } });
  check("budget: a session quiet under 24 h is never trimmed; over-budget reported when unmet",
    !tight.candidates.some((c) => c.path.includes(id(14))) && tight.candidates.some((c) => c.path.includes(id(13))) &&
    tight.skipped.some((s) => s.reason === "over-budget") && tight.skipped.some((s) => s.reason === "viewer"),
    JSON.stringify({ c: tight.candidates.map((c) => c.path), s: tight.skipped }));
  // Idle trims 30 d and 20 d (-> 24.5 MiB): under 25 MiB the budget adds
  // nothing; under 20 MiB it adds the 2 d file, never one already trimmed.
  const both = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { idleDays: 14, budgetBytes: 25 * MiB, idleTailBytes: MiB } });
  const both20 = planTerminalRetention({ now: NOW, entries, registered, ineligible, policy: { idleDays: 14, budgetBytes: 20 * MiB, idleTailBytes: MiB } });
  check("idle then budget: the idle trims count toward the budget, a file is listed once",
    both.candidates.length === 2 && both.candidates.every((c) => c.reason === "idle") &&
    JSON.stringify(both20.candidates.map((c) => `${c.path.slice(12, 22)}:${c.reason}`)) ===
      JSON.stringify([`${id(11).slice(0, 10)}:idle`, `${id(12).slice(0, 10)}:idle`, `${id(13).slice(0, 10)}:budget`]),
    JSON.stringify(both20.candidates.map((c) => `${c.path}:${c.reason}`)));

  const cands = [
    { ref: { id: A, prefix: p13(A) } }, { ref: { id: B, prefix: p13(B) } }, { ref: { id: null, prefix: p13(C) } }, { ref: { id: D, prefix: p13(D) } },
  ];
  const ps = [
    `  101 node /x/ptyhost.js --id ${A} --sock /x/ptyhost/${p13(A)}.sock --transcript /x/transcripts/${A}.log`,
    `  102 dtach -A /tmp/rv-1/${p13(D)}.sock`,
    `  103 zsh -c echo ${p13(C)}`,
  ].join("\n");
  const split = splitLive(cands, ps);
  check("splitLive: an id or its /<id13>.sock in a command line keeps it; a socket by any mention",
    JSON.stringify(split.live.map((c) => c.ref.id ?? c.ref.prefix)) === JSON.stringify([A, p13(C), D]) &&
    split.kept.length === 1 && split.kept[0].ref.id === B, JSON.stringify(split));
}

// --- (e) the provider on temp files ------------------------------------------------
async function providerCase() {
  const root = path.join(tmp, "provider");
  const transcriptDir = path.join(root, "transcripts");
  const ptyhostDir = path.join(root, "ptyhost");
  fsSync.mkdirSync(transcriptDir, { recursive: true });
  fsSync.mkdirSync(ptyhostDir, { recursive: true });
  const write = (dir, name, bytes, ageMs) => {
    const file = path.join(dir, name);
    fsSync.writeFileSync(file, Buffer.alloc(bytes, 0x61));
    const at = new Date(NOW - ageMs);
    fsSync.utimesSync(file, at, at);
    return file;
  };
  const terminals = new Map();
  let spawning = [];
  const host = {
    spawningIds: () => spawning,
    deadCertain: () => true,
    pidAlive: () => false,
    restoreHealth: () => ({ fileEntries: 1, failedEntries: 0, rediscovered: 0 }),
  };
  let psCalls = 0;
  let psText = "";
  let psFails = false;
  const provider = createTerminalRetentionProvider({
    stateDir: root, transcriptDir, ptyhostDir, terminals, host,
    policy: { idleDays: 14, idleTailBytes: 65_536, budgetBytes: 0 },
    ps: async () => {
      psCalls += 1;
      if (psFails) throw new Error("ps failed");
      return psText;
    },
    now: () => NOW,
  });
  const ctx = { now: () => NOW, shouldStop: () => false, between: async () => {} };

  terminals.set(A, { id: A, host: "ptyhost", exitedAt: "2026-09-01T00:00:00Z", clients: new Set() });
  write(transcriptDir, `${A}.log`, 1000, 30 * DAY);
  let result = await provider.scan(ctx);
  check("provider: nothing to do runs no ps", result.candidates.length === 0 && psCalls === 0 && result.processChecks === 0,
    `calls=${psCalls}`);

  write(transcriptDir, `${B}.log`, 500, 30 * HOUR);
  write(ptyhostDir, `${B}.pid.json`, 50, 30 * HOUR);
  write(transcriptDir, `${C}.log`, 500, 30 * HOUR);
  write(transcriptDir, `${D}.log`, 200_000, 20 * DAY); // registered, idle, over the tail
  terminals.set(D, { id: D, host: "ptyhost", exitedAt: "2026-09-01T00:00:00Z", clients: new Set() });
  psText = `  4242 node ptyhost.js --id ${C} --sock /x/${p13(C)}.sock`;
  result = await provider.scan(ctx);
  const listed = result.candidates.map((c) => c.path).sort();
  check("provider: candidates run exactly one ps", psCalls === 1 && result.processChecks === 1, `calls=${psCalls}`);
  check("provider: a live daemon's orphan is dropped (live-daemon), the rest listed",
    JSON.stringify(listed) === JSON.stringify([`ptyhost/${B}.pid.json`, `transcripts/${B}.log`, `transcripts/${D}.log`].sort()) &&
    result.skipped.some((s) => s.reason === "live-daemon" && s.count === 1), JSON.stringify({ listed, skipped: result.skipped }));

  psFails = true;
  const failed = await provider.scan(ctx);
  check("provider: a failed ps keeps everything (ps-failed)", failed.candidates.length === 0 &&
    failed.skipped.some((s) => s.reason === "ps-failed"), JSON.stringify(failed.skipped));
  psFails = false;

  // A registration between the scan and the act keeps the orphan.
  const lateB = result.candidates.filter((c) => c.path.includes(B));
  spawning = [B];
  const kept = await provider.apply(lateB, ctx);
  check("provider: a create in flight since the scan keeps the orphan (registered)",
    kept.done.length === 0 && kept.skipped.every((s) => s.reason === "registered") &&
    fsSync.existsSync(path.join(transcriptDir, `${B}.log`)), JSON.stringify(kept));
  spawning = [];
  // A viewer since the scan keeps the trim.
  terminals.get(D).clients = new Set(["viewer"]);
  const viewer = await provider.apply(result.candidates.filter((c) => c.path.includes(D)), ctx);
  check("provider: a viewer since the scan keeps the transcript (viewer)", viewer.done.length === 0 &&
    viewer.skipped[0]?.reason === "viewer" && fsSync.statSync(path.join(transcriptDir, `${D}.log`)).size === 200_000,
    JSON.stringify(viewer));
  terminals.get(D).clients = new Set();

  const applied = await provider.apply(result.candidates, ctx);
  check("provider: apply removes the orphan's files and trims the idle transcript",
    applied.done.length === 3 && !fsSync.existsSync(path.join(transcriptDir, `${B}.log`)) &&
    !fsSync.existsSync(path.join(ptyhostDir, `${B}.pid.json`)) && fsSync.existsSync(path.join(transcriptDir, `${C}.log`)) &&
    fsSync.statSync(path.join(transcriptDir, `${D}.log`)).size < 200_000 && terminals.get(D).transcriptBytes ===
      fsSync.statSync(path.join(transcriptDir, `${D}.log`)).size, JSON.stringify(applied));
  const again = await provider.apply(result.candidates.filter((c) => c.action === "delete"), ctx);
  check("provider: a file gone since the scan is skipped (gone), never an error",
    again.done.length === 0 && again.failed.length === 0 && again.skipped.every((s) => s.reason === "gone"), JSON.stringify(again));
}
await providerCase();

// --- (f) the core ------------------------------------------------------------------
function fakeProvider(id = "fake") {
  const state = { applied: 0, scans: 0, candidates: [{ path: "x/one.log", bytes: 10, action: "delete", reason: "orphan", ref: {} }] };
  return {
    state,
    provider: {
      id,
      label: "Fake",
      scan: async () => {
        state.scans += 1;
        return { candidates: state.candidates.map((c) => ({ ...c })), skipped: [], processChecks: 1 };
      },
      apply: async (list) => {
        state.applied += 1;
        return { done: list.map((c) => ({ path: c.path, action: c.action, reason: c.reason, before: c.bytes, after: 0 })), skipped: [], failed: [] };
      },
    },
  };
}
async function core({
  mode, modeSource = "default", presetRule = "stored", stored = { preset: "default", rule: "set" },
  whenReady = () => Promise.resolve(), readyCapMs,
}) {
  const lines = [];
  let armedAt = null;
  const config = {
    mode, modeSource, preset: "default", presetRule,
    storedBudgets: () => (armedAt ? { ...stored, enforceArmedAt: armedAt } : stored),
    arm: (at) => {
      armedAt = at;
      return true;
    },
  };
  const timers = [];
  const retention = createRetention({
    stateDir: path.join(tmp, "core-state"),
    config,
    log: { info: (line) => lines.push(line), warn: (...args) => lines.push(args.join(" ")) },
    lifecycle: { every: (name, ms, fn) => (timers.push({ name, ms, fn }), () => timers.push({ cancelled: name })) },
    whenReady,
    ...(readyCapMs ? { readyCapMs } : {}),
    pauseMs: 0,
    countCategories: async () => ({ categories: [{ id: "transcripts", label: "T", bytes: 10, files: 1 }], entries: 1, partial: false }),
  });
  const fake = fakeProvider();
  retention.register(fake.provider);
  return { retention, fake, lines, timers, armed: () => armedAt };
}
const settle = async (retention) => {
  for (let i = 0; i < 200 && !retention.isBootDone(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};
{
  const pending = await core({ mode: "report" });
  const early = await pending.retention.status();
  check("core: before the boot pass status is pending with empty lists",
    early.pending === true && early.candidates.length === 0 && early.scanId === null, JSON.stringify(early));
  let threw = null;
  try {
    await pending.retention.apply({});
  } catch (error) {
    threw = error;
  }
  check("core: Apply now before the boot pass is 409 boot-pending", threw?.status === 409 && threw?.code === "boot-pending");

  const report = await core({ mode: "report" });
  report.retention.start();
  await settle(report.retention);
  const status = await report.retention.status();
  check("core: report never applies on its own", report.fake.state.applied === 0 && status.mode === "report" &&
    status.armed === false && status.candidates.length === 1 && status.totals.freeBytes === 10 && status.pending === false,
    JSON.stringify(status));
  check("core: the candidates never carry the provider's ref", status.candidates.every((c) => !("ref" in c) && c.provider === "fake"));
  check("core: the pass line says report, armed=no, ps=1",
    report.lines.some((line) => /^\[retention\] pass trigger=boot mode=report armed=no candidates=1 bytes=10 ps=1 /.test(line)),
    report.lines.join(" | "));
  check("core: the daily pass is a lifecycle.every named retention", report.timers.some((t) => t.name === "retention" && t.ms === 86_400_000));
  const applied = await report.retention.apply({ scanId: status.scanId });
  check("core: Apply now in report acts once and arms nothing",
    applied.status === 200 && applied.body.removed === 1 && report.fake.state.applied === 1 && report.armed() === null &&
    applied.body.armedNow === false && applied.body.mode === "report", JSON.stringify(applied));
  report.retention.stop();
  check("core: stop cancels the daily timer", report.timers.some((t) => t.cancelled === "retention"));

  const armedEnv = await core({ mode: "enforce", modeSource: "process" });
  armedEnv.retention.start();
  await settle(armedEnv.retention);
  check("core: armed enforce applies in the boot pass", armedEnv.fake.state.applied === 1 &&
    armedEnv.lines.some((line) => /pass trigger=boot mode=enforce armed=yes .* removed=1/.test(line)), armedEnv.lines.join(" | "));

  const waiting = await core({ mode: "enforce" });
  waiting.retention.start();
  await settle(waiting.retention);
  const wStatus = await waiting.retention.status();
  check("core: a waiting enforce does not apply", waiting.fake.state.applied === 0 && wStatus.waitingForApply === true &&
    wStatus.armed === false, JSON.stringify(wStatus));
  const stale = await waiting.retention.apply({ scanId: "0000000000000000" });
  check("core: a stale scanId is 409 scan-changed with the fresh plan, nothing done, nothing armed",
    stale.status === 409 && stale.body.code === "scan-changed" && stale.body.scanId === wStatus.scanId &&
    stale.body.candidates.length === 1 && waiting.fake.state.applied === 0 && waiting.armed() === null &&
    waiting.lines.some((line) => /apply refused scan-changed candidates=1 ps=1/.test(line)), JSON.stringify(stale.body));
  let unknown = null;
  try {
    await waiting.retention.apply({ providers: ["nope"] });
  } catch (error) {
    unknown = error;
  }
  check("core: an unknown provider is 400 unknown-provider", unknown?.status === 400 && unknown?.code === "unknown-provider");
  let invalid = null;
  try {
    await waiting.retention.apply({ providers: "fake" });
  } catch (error) {
    invalid = error;
  }
  check("core: a providers that is not a list is 400 invalid-request", invalid?.status === 400 && invalid?.code === "invalid-request");
  // unregister (5.15): a failed plugin's providers leave the plan.
  const extra = fakeProvider("extra");
  waiting.retention.register(extra.provider);
  const listedExtra = (await waiting.retention.scan()).candidates.some((c) => c.provider === "extra");
  const unregistered = waiting.retention.unregister("extra");
  let gone = null;
  try {
    await waiting.retention.apply({ providers: ["extra"] });
  } catch (error) {
    gone = error;
  }
  const afterUnregister = await waiting.retention.scan();
  check("core: unregister drops a provider: the next plan leaves it out, an apply naming it is 400, a second unregister false",
    listedExtra && unregistered === true && gone?.code === "unknown-provider" && waiting.retention.unregister("extra") === false &&
    !afterUnregister.candidates.some((c) => c.provider === "extra") && afterUnregister.scanId === wStatus.scanId && extra.state.applied === 0,
    JSON.stringify(afterUnregister.candidates));
  const armedNow = await waiting.retention.apply({ scanId: wStatus.scanId, providers: ["fake"] });
  check("core: Apply now on a waiting enforce arms it and acts",
    armedNow.status === 200 && armedNow.body.armedNow === true && armedNow.body.armed === true &&
    armedNow.body.armedBy === "apply" && typeof waiting.armed() === "string" && waiting.fake.state.applied === 1,
    JSON.stringify(armedNow.body));
  await waiting.retention.pass("daily");
  check("core: the next pass of an armed enforce applies on its own", waiting.fake.state.applied === 2);
  waiting.retention.stop();
  let stopping = null;
  try {
    await waiting.retention.apply({});
  } catch (error) {
    stopping = error;
  }
  check("core: Apply now while stopping is 503 stopping", stopping?.status === 503 && stopping?.code === "stopping");

  // The restore never settles in time: the capped boot pass only computes,
  // and acting starts with the first pass after whenReady() resolves.
  let ready = () => {};
  const wedged = await core({
    mode: "enforce", modeSource: "process", readyCapMs: 20,
    whenReady: () => new Promise((resolve) => {
      ready = resolve;
    }),
  });
  wedged.retention.start();
  await settle(wedged.retention);
  const wedgedStatus = await wedged.retention.status();
  check("core: past readyCapMs the boot pass runs but an armed enforce does not act (deferred=restore)",
    wedged.fake.state.applied === 0 && wedged.retention.isRestoreSettled() === false &&
    wedgedStatus.lastPass?.acted === false && wedgedStatus.lastPass?.deferred === "restore" &&
    wedged.lines.some((line) => /did not settle in 0s; the boot pass only computes/.test(line)) &&
    wedged.lines.some((line) => /pass trigger=boot mode=enforce armed=yes candidates=1 .* deferred=restore/.test(line)),
    wedged.lines.join(" | "));
  const daily = wedged.timers.find((t) => t.name === "retention")?.fn;
  await daily?.();
  check("core: a daily pass while the restore is still unsettled only computes too", wedged.fake.state.applied === 0);
  ready();
  for (let i = 0; i < 50 && !wedged.retention.isRestoreSettled(); i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  await daily?.();
  check("core: once the restore settles the next pass acts", wedged.retention.isRestoreSettled() === true &&
    wedged.fake.state.applied === 1 && (await wedged.retention.status()).lastPass?.deferred === undefined);
  wedged.retention.stop();
}

// --- (g) trimTranscriptAtRest ------------------------------------------------------
{
  const file = path.join(tmp, "trim.log");
  const head = Buffer.from("\x1b[?1049h\x1b[?1000h\x1b[?1006hhead-marker\r\n", "latin1");
  const filler = Buffer.alloc(300_000, 0x2e);
  const tail = Buffer.from("\r\ntail-marker-zz\r\n", "latin1");
  const original = Buffer.concat([head, filler, tail]);
  fsSync.writeFileSync(file, original, { mode: 0o644 });
  const at = new Date(NOW - 20 * DAY);
  fsSync.utimesSync(file, at, at);
  const { prelude, kept } = composeTailReplay(original, 65_536);
  const want = Buffer.concat([Buffer.from(prelude, "latin1"), kept]);
  const result = trimTranscriptAtRest(file, 65_536);
  const after = fsSync.readFileSync(file);
  const stat = fsSync.statSync(file);
  check("trim at rest: the daemon's bytes (composeTailReplay prelude + tail)", result.trimmed === true && after.equals(want) &&
    result.before === original.length && result.after === after.length, `${result.before} -> ${result.after}`);
  check("trim at rest: the prelude restores the alt screen and the mouse modes",
    after.includes(Buffer.from("\x1b[?1049h")) && after.includes(Buffer.from("\x1b[?1000h")) && after.includes(Buffer.from("tail-marker-zz")) &&
    !after.includes(Buffer.from("head-marker")));
  check("trim at rest: 0600, mtime kept, no temp left",
    (stat.mode & 0o777) === 0o600 && Math.abs(stat.mtimeMs - at.getTime()) < 1000 &&
    !fsSync.readdirSync(tmp).some((name) => name.includes(".rest-trim.tmp")), `mode=${(stat.mode & 0o777).toString(8)}`);

  const small = path.join(tmp, "small.log");
  fsSync.writeFileSync(small, "short");
  const inode = fsSync.statSync(small).ino;
  const same = trimTranscriptAtRest(small, 65_536);
  check("trim at rest: a file under the tail is untouched (same inode)", same.trimmed === false && fsSync.statSync(small).ino === inode);

  const link = path.join(tmp, "link.log");
  fsSync.symlinkSync(file, link);
  let refused = null;
  try {
    trimTranscriptAtRest(link, 10);
  } catch (error) {
    refused = error;
  }
  check("trim at rest: a symlink is refused (ENOTFILE), its target untouched",
    refused?.code === "ENOTFILE" && fsSync.readFileSync(file).equals(want));
}

// --- (h) categories ----------------------------------------------------------------
{
  check("categoryOf: the state dir's names", [
    [["transcripts", true], "transcripts"], [["ptyhost", true], "ptyhost"], [["request-runs", true], "runLogs"],
    [["claude-logins", true], "agentLogins"], [["pr-reviews.json", false], "reviews"], [["secrets.json", false], "secrets"],
    [["tasks-history.json", false], "tasksHistory"], [["tasks-history.json.corrupt-1790000000000", false], "quarantine"],
    [["terminals.json.corrupt-2026-10-01", false], "quarantine"], [["launchd.out.log", false], "logs"],
    [["server.log.1", false], "logs"], [["usage.json", false], "caches"], [["terminals.json", false], "state"],
    [["notes.txt", false], "other"], [["transcripts", false], "other"], [["dtach", true], "other"],
  ].every(([[name, isDir], want]) => categoryOf(name, { isDir }) === want));

  const state = path.join(tmp, "cat-state");
  const outside = path.join(tmp, "outside");
  fsSync.mkdirSync(path.join(state, "transcripts"), { recursive: true });
  fsSync.mkdirSync(path.join(state, "claude-logins", "p1"), { recursive: true });
  fsSync.mkdirSync(outside, { recursive: true });
  fsSync.writeFileSync(path.join(state, "transcripts", `${A}.log`), Buffer.alloc(1000));
  fsSync.writeFileSync(path.join(state, "transcripts", `${B}.log`), Buffer.alloc(500));
  fsSync.writeFileSync(path.join(state, "secrets.json"), "{\"fictional\":\"value\"}");
  fsSync.writeFileSync(path.join(outside, "big.bin"), Buffer.alloc(100_000));
  fsSync.symlinkSync(outside, path.join(state, "claude-logins", "p1", "home"));
  fsSync.symlinkSync(outside, path.join(state, "linked-dir"));
  const calls = [];
  const guarded = new Proxy(fsPromises, {
    get(target, key) {
      if (key === "readdir" || key === "lstat") {
        return (...args) => {
          calls.push(key);
          return target[key](...args);
        };
      }
      return () => {
        throw new Error(`countCategories called fs.${String(key)}`);
      };
    },
  });
  const counted = await countCategories(state, { fs: guarded, pauseMs: 0 });
  const by = Object.fromEntries(counted.categories.map((c) => [c.id, c]));
  check("categories: readdir and lstat only (no open, read or stat)", counted.error === undefined &&
    calls.every((c) => c === "readdir" || c === "lstat"), [...new Set(calls)].join(","));
  check("categories: bytes and files per category", by.transcripts.bytes === 1500 && by.transcripts.files === 2 &&
    by.secrets.bytes === fsSync.lstatSync(path.join(state, "secrets.json")).size && by.secrets.files === 1,
    JSON.stringify(counted.categories));
  check("categories: a symlink counts as itself, never its target's 100000 bytes",
    by.agentLogins.files === 1 && by.agentLogins.bytes < 1000 && by.other.bytes < 1000 &&
    counted.categories.reduce((sum, c) => sum + c.bytes, 0) < 10_000, JSON.stringify(counted.categories));
  const partial = await countCategories(state, { pauseMs: 0, maxEntries: 2 });
  check("categories: maxEntries stops the walk and marks it partial", partial.partial === true && partial.entries === 2 &&
    partial.categories.some((c) => c.partial), JSON.stringify(partial));
  const missing = await countCategories(path.join(tmp, "no-such-state"), { pauseMs: 0 });
  check("categories: an unreadable state dir answers zeros with its error", missing.error === "ENOENT" &&
    missing.categories.every((c) => c.bytes === 0));

  const one = { provider: "terminals", path: "transcripts/a.log", action: "delete", reason: "orphan", bytes: 10 };
  const two = { provider: "terminals", path: "transcripts/b.log", action: "trim", reason: "idle", bytes: 99, afterBytes: 9 };
  check("scanIdOf: order-free, 16 hex, changes with any byte count",
    scanIdOf([one, two]) === scanIdOf([two, one]) && /^[0-9a-f]{16}$/.test(scanIdOf([one])) &&
    scanIdOf([one, two]) !== scanIdOf([one, { ...two, bytes: 98 }]) && scanIdOf([]) === scanIdOf([]));
}

finish("probe-retention");
