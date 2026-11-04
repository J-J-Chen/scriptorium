// src/server/terminals/retention.js — the terminals' storage provider (phase 5
// increment 5.14) for src/server/core/retention.js. Three rules, each off unless
// its budget is set (the legacy preset turns the last two off):
//
// - Orphans (always computed; acted on only by an enforce pass or Apply now):
//   files in transcripts/ (`<id>.log`) and ptyhost/ (`<id>.pid.json`,
//   `<id>.exit.json`, `<id>.log`, `<id>.log.old`, `<id13>.sock`) whose id no
//   terminal in the registry has, no workspace item names and no create in
//   flight holds, every file of the id older than 24 h. Any other name (a
//   daemon's `.tmp`, dtach/, a symlink) is never touched. The whole rule is
//   skipped this boot when the registry had a state problem (corrupt, newer,
//   a restore entry that failed), when the boot re-adopted daemons the
//   registry did not know (rediscovery), or when the registry was empty while
//   transcripts exist (orphanPassHealth).
// - Idle trim (terminal.transcriptIdleDays, 0 = off): a registered ptyhost
//   session that is exited, hibernated or dead-certain and nothing can write
//   (atRestIneligible: no viewer, link, attach or spawn in flight, daemon not
//   version-blocked or superseded, not awaiting its splice, its recorded pid
//   not alive), with a transcript older than that many days and past the
//   trim high-water of terminal.transcriptIdleTailBytes (1.5x, as the daemon
//   trims: a trimmed file is its tail plus a mode prelude, so it is never
//   trimmed again), is trimmed to that tail.
// - Budget (terminal.transcriptBudgetBytes, 0 = off): while all transcripts
//   together exceed it, the oldest of those same eligible sessions (quiet for
//   a day or more) are trimmed first.
//
// Liveness: one async `ps -axww -o pid=,command=` per scan, and only when the
// plan has a candidate; a process whose command line names a candidate's id,
// or `/<id13>.sock`, keeps it. A failed ps keeps everything. No socket connect.
// Each act (a re-check, then an unlink or trimTranscriptAtRest) is one
// synchronous step: a spawn, wake, attach or respawn sets a field the re-check
// reads before its first await, so none can interleave with it.
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { transcriptTrimHighWater, trimTranscriptAtRest } from "../../../transcript-lib.js";

export const TERMINAL_RETENTION_ID = "terminals";
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const BUDGET_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TRANSCRIPT_NAME = new RegExp(`^(${UUID})\\.log$`, "i");
const PTYHOST_NAME = new RegExp(`^(${UUID})\\.(?:pid\\.json|exit\\.json|log|log\\.old)$`, "i");
const SOCKET_NAME = /^([0-9a-f]{8}-[0-9a-f]{4})\.sock$/i;

// {dir: "transcripts"|"ptyhost", name} -> {id, prefix, kind} for a name this
// provider owns, else null. A socket names only its id's first 13 characters.
export function classifyTerminalFile(dir, name) {
  if (dir === "transcripts") {
    const match = TRANSCRIPT_NAME.exec(name);
    return match ? { id: match[1], prefix: match[1].slice(0, 13), kind: "transcript" } : null;
  }
  if (dir === "ptyhost") {
    const match = PTYHOST_NAME.exec(name);
    if (match) return { id: match[1], prefix: match[1].slice(0, 13), kind: "ptyhost" };
    const socket = SOCKET_NAME.exec(name);
    if (socket) return { id: null, prefix: socket[1], kind: "socket" };
  }
  return null;
}

// Why a session's transcript may NOT be rewritten at rest now, or null. facts:
// {isSpawning(id), deadCertain(id), pidAlive(id)} from terminal-host.js.
export function atRestIneligible(session, facts = {}) {
  if (!session || session.closed) return "closed";
  if (session.readOnly) return "foreign";
  if (session.host !== "ptyhost") return "host";
  if (session.clients?.size > 0) return "viewer";
  if (session.hostLink) return "live-link";
  if (session.hostConnecting) return "attaching";
  if (facts.isSpawning?.(session.id)) return "spawning";
  if (session.hostVersionBlocked || session.hostSuperseded) return "foreign-daemon";
  if (session.mirrorSeed === "pending-splice") return "pending";
  if (facts.pidAlive?.(session.id) !== false) return "live-pid";
  if (!session.exitedAt && !session.hibernatedAt && facts.deadCertain?.(session.id) !== true) return "running";
  return null;
}

// Whether the orphan rule may run this boot. problem: the registry's state
// problem code ("corrupt", "newer", ...) or null; facts: terminal-host.js's
// restore counts {fileEntries, failedEntries, rediscovered}, null before the
// restore ran; transcriptFiles: the transcripts on disk.
export function orphanPassHealth({ problem = null, facts = null, transcriptFiles = 0 } = {}) {
  if (problem) return { ok: false, reason: problem === "newer" ? "registry-newer" : problem === "corrupt" ? "registry-quarantined" : "registry-problem" };
  if (!facts) return { ok: false, reason: "restore-unknown" };
  if (facts.failedEntries > 0) return { ok: false, reason: "registry-quarantined" };
  if (facts.rediscovered > 0) return { ok: false, reason: "registry-rediscovered" };
  if (!(facts.fileEntries > 0) && transcriptFiles > 0) return { ok: false, reason: "registry-empty" };
  return { ok: true, reason: null };
}

function candidateOf(file, action, reason, afterBytes) {
  return {
    path: `${file.dir}/${file.name}`,
    bytes: file.size,
    action,
    reason,
    ...(action === "trim" ? { afterBytes: Math.min(file.size, afterBytes) } : {}),
    modifiedAt: new Date(file.mtimeMs).toISOString(),
    ref: { dir: file.dir, name: file.name, id: file.id, prefix: file.prefix, kind: file.kind },
  };
}

// The pure plan. entries: [{dir, name, size, mtimeMs, isFile, isSocket}];
// registered: the registry's ids; keep: ids that are never orphans (workspace
// items, creates in flight); health: orphanPassHealth's; ineligible(id):
// atRestIneligible for that id's session, asked only for an aged transcript
// over the tail (so with idle and budget off it is never asked).
export function planTerminalRetention({
  now = Date.now(),
  entries = [],
  registered = new Set(),
  keep = new Set(),
  health = { ok: true, reason: null },
  policy = {},
  ineligible = () => "unknown",
} = {}) {
  const {
    idleDays = 0,
    idleTailBytes = 1_048_576,
    budgetBytes = 0,
    orphanMinAgeMs = ORPHAN_MIN_AGE_MS,
    budgetMinAgeMs = BUDGET_MIN_AGE_MS,
  } = policy;
  const candidates = [];
  const counts = new Map();
  const skip = (reason, n = 1) => counts.set(reason, (counts.get(reason) || 0) + n);
  const files = [];
  for (const entry of entries) {
    const owned = classifyTerminalFile(entry.dir, entry.name);
    if (!owned) continue;
    if (owned.kind === "socket" ? entry.isSocket !== true : entry.isFile !== true) continue;
    files.push({ ...entry, ...owned });
  }
  const held = (id) => registered.has(id) || keep.has(id);
  // Past this a transcript is worth a trim (the daemon's own 1.5x).
  const highWater = transcriptTrimHighWater(idleTailBytes);
  const heldPrefixes = new Set([...registered, ...keep].map((id) => String(id).slice(0, 13)));
  const old = (file, ageMs) => file.mtimeMs <= now - ageMs;

  // 1. Orphans.
  if (!health.ok) {
    skip(health.reason || "registry-problem");
  } else {
    const groups = new Map();
    const sockets = [];
    for (const file of files) {
      if (file.kind === "socket") sockets.push(file);
      else if (!held(file.id)) groups.set(file.id, [...(groups.get(file.id) || []), file]);
    }
    const youngPrefixes = new Set();
    for (const [id, group] of groups) {
      if (!group.every((file) => old(file, orphanMinAgeMs))) {
        youngPrefixes.add(id.slice(0, 13));
        skip("orphan-young", group.length);
        continue;
      }
      for (const file of group) candidates.push(candidateOf(file, "delete", "orphan"));
    }
    for (const socket of sockets) {
      if (heldPrefixes.has(socket.prefix)) continue;
      if (youngPrefixes.has(socket.prefix) || !old(socket, orphanMinAgeMs)) {
        skip("orphan-young");
        continue;
      }
      candidates.push(candidateOf(socket, "delete", "orphan"));
    }
  }

  // 2. Idle trims.
  const transcripts = files.filter((file) => file.kind === "transcript");
  const trimming = new Set();
  if (idleDays > 0) {
    for (const file of transcripts) {
      if (!registered.has(file.id) || !old(file, idleDays * DAY_MS) || file.size <= highWater) continue;
      const reason = ineligible(file.id);
      if (reason) {
        skip(reason);
        continue;
      }
      candidates.push(candidateOf(file, "trim", "idle", idleTailBytes));
      trimming.add(file.id);
    }
  }

  // 3. The transcripts' budget: the oldest eligible first.
  if (budgetBytes > 0) {
    let total = transcripts.reduce((sum, file) => sum + file.size, 0);
    for (const c of candidates) {
      if (c.ref.dir !== "transcripts") continue;
      total -= c.action === "delete" ? c.bytes : Math.max(0, c.bytes - c.afterBytes);
    }
    if (total > budgetBytes) {
      const pool = transcripts
        .filter((file) => registered.has(file.id) && !trimming.has(file.id) && file.size > highWater && old(file, budgetMinAgeMs))
        .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const file of pool) {
        if (total <= budgetBytes) break;
        const reason = ineligible(file.id);
        if (reason) {
          skip(reason);
          continue;
        }
        candidates.push(candidateOf(file, "trim", "budget", idleTailBytes));
        total -= file.size - Math.min(file.size, idleTailBytes);
      }
      if (total > budgetBytes) skip("over-budget");
    }
  }
  return { candidates, skipped: [...counts].map(([reason, count]) => ({ reason, count })) };
}

// Split candidates by one `ps -axww -o pid=,command=` text: a command line that
// names the id, or `/<id13>.sock` (the configured socket, its /tmp alias and a
// dtach master's alike), keeps every candidate of that id; a socket candidate
// is kept by any mention of its 13 characters.
export function splitLive(candidates, psText) {
  const text = String(psText ?? "").toLowerCase();
  const liveIds = new Set();
  const livePrefixes = new Set();
  for (const c of candidates) {
    const prefix = String(c.ref.prefix).toLowerCase();
    if (c.ref.id) {
      if (text.includes(String(c.ref.id).toLowerCase()) || text.includes(`/${prefix}.sock`)) {
        liveIds.add(c.ref.id);
        livePrefixes.add(prefix);
      }
    } else if (text.includes(prefix)) {
      livePrefixes.add(prefix);
    }
  }
  const kept = [];
  const live = [];
  for (const c of candidates) {
    const isLive = c.ref.id ? liveIds.has(c.ref.id) : livePrefixes.has(String(c.ref.prefix).toLowerCase());
    (isLive ? live : kept).push(c);
  }
  return { kept, live };
}

// The provider. host: terminal-host.js's retentionFacts ({spawningIds(),
// deadCertain(id), pidAlive(id), restoreHealth()}); registryProblem() the
// registry's state problem code or null (server.js latches it); keepIds() the
// ids workspace items name; policy {idleDays, idleTailBytes, budgetBytes};
// ps() one async process listing (the platform adapter's, counted).
export function createTerminalRetentionProvider({
  stateDir,
  transcriptDir,
  ptyhostDir,
  terminals,
  host,
  registryProblem = () => null,
  keepIds = () => [],
  policy = {},
  ps,
  now = Date.now,
} = {}) {
  const facts = {
    isSpawning: (id) => host.spawningIds().includes(id),
    deadCertain: (id) => host.deadCertain(id),
    pidAlive: (id) => host.pidAlive(id),
  };
  const keepSet = () => new Set([...keepIds(), ...host.spawningIds()]);

  // Only the names this provider owns are stat'ed (lstat: a link is never
  // followed), yielding every 256.
  async function list() {
    const entries = [];
    for (const [dir, abs] of [["transcripts", transcriptDir], ["ptyhost", ptyhostDir]]) {
      let names;
      try {
        names = await fs.readdir(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      let seen = 0;
      for (const dirent of names) {
        if (!classifyTerminalFile(dir, dirent.name)) continue;
        try {
          const stat = await fs.lstat(path.join(abs, dirent.name));
          entries.push({ dir, name: dirent.name, size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile(), isSocket: stat.isSocket() });
        } catch {
          // gone meanwhile
        }
        seen += 1;
        if (seen % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return entries;
  }

  const fileOf = (c) => path.join(c.ref.dir === "transcripts" ? transcriptDir : ptyhostDir, c.ref.name);

  async function scan() {
    const entries = await list();
    const transcriptFiles = entries.filter((e) => e.dir === "transcripts" && e.isFile).length;
    const health = orphanPassHealth({ problem: registryProblem(), facts: host.restoreHealth(), transcriptFiles });
    const plan = planTerminalRetention({
      now: now(),
      entries,
      registered: new Set(terminals.keys()),
      keep: keepSet(),
      health,
      policy,
      ineligible: (id) => atRestIneligible(terminals.get(id), facts),
    });
    if (!plan.candidates.length) return { ...plan, processChecks: 0 };
    let text;
    try {
      text = await ps();
    } catch {
      return { candidates: [], skipped: [...plan.skipped, { reason: "ps-failed", count: plan.candidates.length }], processChecks: 1 };
    }
    const { kept, live } = splitLive(plan.candidates, text);
    return {
      candidates: kept,
      skipped: [...plan.skipped, ...(live.length ? [{ reason: "live-daemon", count: live.length }] : [])],
      processChecks: 1,
    };
  }

  // One orphan: re-checked and unlinked in one synchronous step.
  function removeNow(c) {
    if (registryProblem()) return { skip: "registry-problem" };
    const ids = [...terminals.keys(), ...keepSet()];
    if (c.ref.id ? ids.includes(c.ref.id) : ids.some((id) => String(id).startsWith(c.ref.prefix))) return { skip: "registered" };
    const file = fileOf(c);
    let stat;
    try {
      stat = fsSync.lstatSync(file);
    } catch {
      return { skip: "gone" };
    }
    if (c.ref.kind === "socket" ? !stat.isSocket() : !stat.isFile()) return { skip: "changed" };
    if (!(stat.mtimeMs <= now() - ORPHAN_MIN_AGE_MS)) return { skip: "young" };
    fsSync.unlinkSync(file);
    return { before: stat.size, after: 0 };
  }

  // One trim: re-checked and rewritten in one synchronous step.
  function trimNow(c) {
    const session = terminals.get(c.ref.id);
    const reason = atRestIneligible(session, facts);
    if (reason) return { skip: reason };
    const file = fileOf(c);
    let stat;
    try {
      stat = fsSync.lstatSync(file);
    } catch {
      return { skip: "gone" };
    }
    if (!stat.isFile()) return { skip: "changed" };
    const minAgeMs = c.reason === "idle" ? (policy.idleDays || 0) * DAY_MS : BUDGET_MIN_AGE_MS;
    if (!(minAgeMs > 0) || !(stat.mtimeMs <= now() - minAgeMs)) return { skip: "young" };
    const tail = policy.idleTailBytes;
    if (!(tail > 0) || stat.size <= transcriptTrimHighWater(tail)) return { skip: "small" };
    const result = trimTranscriptAtRest(file, tail);
    if (!result.trimmed) return { skip: "small" };
    session.transcriptBytes = result.after;
    return { before: result.before, after: result.after };
  }

  async function apply(candidates, ctx) {
    const done = [];
    const skipped = [];
    const failed = [];
    for (const c of candidates) {
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      await ctx.between(c.ref.id || c.ref.prefix);
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      let outcome;
      try {
        outcome = c.action === "delete" ? removeNow(c) : trimNow(c);
      } catch (error) {
        failed.push({ path: c.path, error: error?.code || "error" });
        continue;
      }
      if (outcome.skip) skipped.push({ path: c.path, reason: outcome.skip });
      else done.push({ path: c.path, action: c.action, reason: c.reason, before: outcome.before, after: outcome.after });
    }
    return { done, skipped, failed };
  }

  return { id: TERMINAL_RETENTION_ID, label: "Terminals", scan, apply };
}
