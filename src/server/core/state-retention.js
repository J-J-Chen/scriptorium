// src/server/core/state-retention.js — the state files' storage providers
// (phase 5 increment 5.15) for retention.js: the quarantined copies and the
// backups state-files.js leaves behind (docs/agents/state-files.md
// "Retention").
//
// - state.quarantine: `<file>.corrupt-<ts>` copies (atomic-json.js
//   quarantineCorruptFile) in the state dir's top level and the dirs the
//   STATE_FILES rows name (plugins/<id>/ for a plugin's row), never below
//   them. A copy quarantined more than 30 days ago (its <ts>, else its ctime:
//   the rename keeps the file's own mtime) goes, except the newest copy of
//   each original file, which stays at any age (secrets.json's import refusal
//   reads that one).
// - state.backups: backups/'s copies of each STATE_FILES row's file
//   (`<base>.v<N>.<ts>[-<n>]`, state-files.js listBackups' order) beyond its
//   newest keepBackups (5 unless the row says), oldest first. A base no row
//   names is left alone.
//
// Neither ever names a live state file (a candidate matches its copy pattern),
// follows a symlink (lstat; a regular file only, in a real directory), or reads
// claude-logins/, transcripts/ or any dir not listed. Each delete re-checks in
// one synchronous step: the same regular file (inode), still old and not the
// newest copy (quarantine), still beyond the kept count (backups).
//
// Imports only built-ins (layering rule S2): the rows and state-files.js
// listBackups arrive as parameters.
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const QUARANTINE_RETENTION_ID = "state.quarantine";
export const BACKUP_RETENTION_ID = "state.backups";
export const QUARANTINE_MAX_AGE_MS = 30 * 86_400_000;
export const DEFAULT_KEEP_BACKUPS = 5;
// Never scanned for quarantined copies, whatever a row says.
const NEVER_DIRS = new Set(["claude-logins", "transcripts"]);
const QUARANTINED = /^(.+)\.corrupt-([^/]+)$/;

// {name} -> {original, stamp} for a quarantined copy's name, else null.
export function classifyQuarantined(name) {
  const match = QUARANTINED.exec(String(name));
  return match && match[1] ? { original: match[1], stamp: match[2] } : null;
}

// When a copy was quarantined: the <ts> quarantineCorruptFile wrote
// (Date.now() digits), else the inode's change time (the rename set it).
export function quarantinedAt({ stamp, ctimeMs }, now = Date.now()) {
  if (/^\d{10,16}$/.test(String(stamp))) {
    const ms = Number(stamp);
    if (Number.isFinite(ms) && ms <= now + 86_400_000) return ms;
  }
  return Number.isFinite(ctimeMs) ? ctimeMs : now;
}

// The relative dirs a quarantined copy may sit in: the top level and each
// row's file's dir, minus NEVER_DIRS and anything climbing out.
export function quarantineDirs(rows = []) {
  const dirs = new Set(["."]);
  for (const row of rows) {
    if (typeof row?.file !== "string") continue;
    const dir = path.posix.dirname(row.file);
    const parts = dir.split("/");
    if (path.posix.isAbsolute(dir) || parts.some((part) => part === ".." || part === "")) continue;
    if (NEVER_DIRS.has(parts[0])) continue;
    dirs.add(dir);
  }
  return [...dirs].sort();
}

// The pure quarantine plan. entries: [{dir, name, size, mtimeMs, ctimeMs, ino,
// isFile}] (only names classifyQuarantined accepts count).
export function planQuarantine({ entries = [], now = Date.now(), maxAgeMs = QUARANTINE_MAX_AGE_MS } = {}) {
  const groups = new Map();
  for (const entry of entries) {
    const owned = classifyQuarantined(entry.name);
    if (!owned || entry.isFile !== true) continue;
    const key = `${entry.dir}\u0000${owned.original}`;
    const at = quarantinedAt({ stamp: owned.stamp, ctimeMs: entry.ctimeMs }, now);
    groups.set(key, [...(groups.get(key) || []), { ...entry, ...owned, at }]);
  }
  const candidates = [];
  let newest = 0;
  let young = 0;
  for (const group of groups.values()) {
    group.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const keep = group.at(-1);
    for (const copy of group) {
      const old = copy.at <= now - maxAgeMs;
      if (copy === keep) {
        if (old) newest += 1;
        continue;
      }
      if (!old) {
        young += 1;
        continue;
      }
      candidates.push({
        path: copy.dir === "." ? copy.name : `${copy.dir}/${copy.name}`,
        bytes: copy.size,
        action: "delete",
        reason: "expired",
        modifiedAt: new Date(copy.at).toISOString(),
        ref: { kind: "quarantine", dir: copy.dir, name: copy.name, original: copy.original, ino: copy.ino },
      });
    }
  }
  const skipped = [];
  if (newest) skipped.push({ reason: "quarantine-newest", count: newest });
  if (young) skipped.push({ reason: "quarantine-young", count: young });
  return { candidates, skipped };
}

// Each base's kept count: a row's keepBackups (5 when absent); two rows on
// one base keep the larger.
export function backupKeeps(rows = []) {
  const keeps = new Map();
  for (const row of rows) {
    if (typeof row?.file !== "string") continue;
    const base = path.posix.basename(row.file);
    const keep = Number.isInteger(row.keepBackups) && row.keepBackups >= 1 ? row.keepBackups : DEFAULT_KEEP_BACKUPS;
    keeps.set(base, Math.max(keeps.get(base) ?? 0, keep));
  }
  return keeps;
}

function lstatOrNull(file) {
  try {
    return fsSync.lstatSync(file);
  } catch {
    return null;
  }
}

const realDir = (dir) => lstatOrNull(dir)?.isDirectory() === true;

// The providers. rows: state-files.js STATE_FILES; listBackups(backupDir,
// base): state-files.js's (oldest first). maxAgeMs is the quarantine window.
export function createStateRetentionProviders({
  stateDir,
  backupDir = path.join(stateDir, "backups"),
  rows = [],
  listBackups,
  now = Date.now,
  maxAgeMs = QUARANTINE_MAX_AGE_MS,
} = {}) {
  const dirs = quarantineDirs(rows);
  const keeps = backupKeeps(rows);
  const absDir = (dir) => (dir === "." ? stateDir : path.join(stateDir, dir));

  // One dir's quarantined copies (lstat: a link is never followed), every dir
  // checked to be a real directory, the state dir included.
  async function listQuarantine() {
    const entries = [];
    if (!realDir(stateDir)) return entries;
    for (const dir of dirs) {
      const abs = absDir(dir);
      if (dir !== "." && !dir.split("/").every((_part, index, parts) => realDir(path.join(stateDir, ...parts.slice(0, index + 1))))) continue;
      let names;
      try {
        names = await fs.readdir(abs);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!classifyQuarantined(name)) continue;
        try {
          const stat = await fs.lstat(path.join(abs, name));
          entries.push({ dir, name, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, isFile: stat.isFile() });
        } catch {
          // gone meanwhile
        }
      }
    }
    return entries;
  }

  // The same group read synchronously, for apply's re-check.
  function quarantineGroupNow(dir, original) {
    const abs = absDir(dir);
    let names;
    try {
      names = fsSync.readdirSync(abs);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const owned = classifyQuarantined(name);
      if (!owned || owned.original !== original) continue;
      const stat = lstatOrNull(path.join(abs, name));
      if (stat?.isFile()) out.push({ dir, name, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, isFile: true });
    }
    return out;
  }

  // Each base's regular-file backups, oldest first, and its excess.
  function backupPlanNow() {
    const out = [];
    if (!realDir(backupDir) || typeof listBackups !== "function") return out;
    for (const [base, keep] of keeps) {
      const files = [];
      for (const backup of listBackups(backupDir, base)) {
        const stat = lstatOrNull(path.join(backupDir, backup.name));
        if (stat?.isFile()) files.push({ name: backup.name, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino });
      }
      for (const file of files.slice(0, Math.max(0, files.length - keep))) out.push({ base, keep, ...file });
    }
    return out;
  }

  const relBackup = path.relative(stateDir, backupDir).split(path.sep).join("/");

  async function act(candidates, ctx, removeNow) {
    const done = [];
    const skipped = [];
    const failed = [];
    for (const c of candidates) {
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      await ctx.between(c.ref.name);
      if (ctx.shouldStop()) {
        skipped.push({ path: c.path, reason: "stopping" });
        continue;
      }
      let outcome;
      try {
        outcome = removeNow(c);
      } catch (error) {
        failed.push({ path: c.path, error: error?.code || "error" });
        continue;
      }
      if (outcome.skip) skipped.push({ path: c.path, reason: outcome.skip });
      else done.push({ path: c.path, action: "delete", reason: c.reason, before: outcome.before, after: 0 });
    }
    return { done, skipped, failed };
  }

  const quarantine = {
    id: QUARANTINE_RETENTION_ID,
    label: "Quarantined state files",
    async scan() {
      return planQuarantine({ entries: await listQuarantine(), now: now(), maxAgeMs });
    },
    apply(candidates, ctx) {
      return act(candidates, ctx, (c) => {
        const group = quarantineGroupNow(c.ref.dir, c.ref.original);
        const mine = group.find((copy) => copy.name === c.ref.name);
        if (!mine) return { skip: "gone" };
        if (mine.ino !== c.ref.ino) return { skip: "changed" };
        const plan = planQuarantine({ entries: group, now: now(), maxAgeMs });
        if (!plan.candidates.some((p) => p.ref.name === c.ref.name)) return { skip: "kept" };
        fsSync.unlinkSync(path.join(absDir(c.ref.dir), c.ref.name));
        return { before: mine.size };
      });
    },
  };

  const backups = {
    id: BACKUP_RETENTION_ID,
    label: "State file backups",
    async scan() {
      const candidates = backupPlanNow().map((file) => ({
        path: `${relBackup}/${file.name}`,
        bytes: file.size,
        action: "delete",
        reason: "superseded",
        modifiedAt: new Date(file.mtimeMs).toISOString(),
        ref: { kind: "backup", base: file.base, name: file.name, ino: file.ino },
      }));
      return { candidates, skipped: [] };
    },
    apply(candidates, ctx) {
      return act(candidates, ctx, (c) => {
        const current = backupPlanNow().find((file) => file.name === c.ref.name && file.base === c.ref.base);
        if (!current) return lstatOrNull(path.join(backupDir, c.ref.name)) ? { skip: "kept" } : { skip: "gone" };
        if (current.ino !== c.ref.ino) return { skip: "changed" };
        fsSync.unlinkSync(path.join(backupDir, c.ref.name));
        return { before: current.size };
      });
    },
  };

  return [quarantine, backups];
}
