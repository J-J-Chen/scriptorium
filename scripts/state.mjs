// `node scripts/state.mjs`: look at, and put back, the JSON state files that
// load through state-files.js (phase 2 increment 2.2a). It walks STATE_FILES,
// the one table of those files, and never imports server.js: no store, no
// route, no notification store. Run it with node; no server is needed.
//
//   list [--state-dir d] [--json]
//     Read-only. Per STATE_FILES row: its name and path, the version on disk
//     against the one this checkout reads, classified missing | ok | older |
//     newer | unreadable (loadStateFile in readOnly mode with a silent log,
//     so nothing is moved, copied or written), its newer mode, size, mtime,
//     how many backups (STATE_DIR/backups/<base>.v<N>.<ts>) and `.corrupt-`
//     copies it has, and who holds STATE_DIR/server.lock. The version and JSON
//     only: each store's own shape checks run when it loads.
//
//   restore <name> [--from <path>] [--state-dir d] [--yes]
//     Puts a copy back in place of <name>'s file. The source is --from, else
//     the newest backup of that file in STATE_DIR/backups that this checkout
//     can load (never a newer one: it would only bring the newer mode back;
//     none: refused, name one with --from). It must parse as a JSON object (a
//     `.corrupt-` copy usually does not: repair it by hand, then pass it with
//     --from). Refused (exit 3) while a live server holds
//     STATE_DIR/server.lock (instance-lock.js holderState; a lock it cannot
//     read counts as held): stop that server first, or its next save would
//     write over the restored file. Before replacing, the current file is
//     copied into STATE_DIR/backups under the loader's naming (or, when it is
//     not a versioned JSON object, beside itself as `<file>.corrupt-<ts>`), so
//     the restore can itself be restored. Then the source is written with
//     writeAtomicJson at 0600 (re-serialized: the same data, not always the
//     same bytes). A restore deletes no backup, except for a row with
//     keepBackups (secrets: 1, plaintext credentials): once the restore is
//     written, that file's backups beyond the newest keepBackups go, never
//     the copy just made (a source that was one of them goes too: it was read
//     first). An older version is migrated, and backed up again, by the
//     server at its next boot. Without --yes it prints what it would do and
//     writes nothing (exit 0).
//
//   migrate --dry-run [--state-dir d] [--json]
//     Copies each row file that exists into a fresh mkdtemp dir (0700), runs
//     loadStateFile on the copy with the row's version and newer mode (backups
//     into that temp dir, a silent log), prints name + status (ok, migrated
//     vN -> vM, newer, quarantined, missing) and removes the temp dir. The
//     state dir itself is only read. This CLI has none of the stores' own
//     migrations or shape checks (they live in the stores): those run when
//     each store loads.
//
// The state dir: --state-dir, else SCRIPTORIUM_STATE_DIR (REPORT_VIEWER_ too;
// two different values are a usage error, as config.js refuses them) from the
// shell, else config.js's own STATE_DIR / STATE_BACKUP_DIR, imported with
// REPORT_VIEWER_ENV_FILES set to an empty list so no .env file is read. From
// the root checkout that default is the live server's state dir.
//
// Exit codes: 0 ok; 1 a refused or failed restore; 2 a usage error; 3 a live
// (or unreadable) server.lock. Output names files and versions, never their
// content. probe-state-cli drives every path on temp dirs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomicJson } from "../atomic-json.js";
import { INSTANCE_LOCK_FILE, holderState } from "../instance-lock.js";
import { STATE_FILES, copyToBackups, isPlainObject, listBackups, loadStateFile } from "../state-files.js";

const SILENT = { log() {}, warn() {}, error() {} };
const USAGE = [
  "usage: node scripts/state.mjs list [--state-dir <dir>] [--json]",
  "       node scripts/state.mjs restore <name> [--from <path>] [--state-dir <dir>] [--yes]",
  "       node scripts/state.mjs migrate --dry-run [--state-dir <dir>] [--json]",
].join("\n");

function usage(message) {
  if (message) console.error(`state: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

// A refused or failed restore: one line, exit 1 (3 for the lock).
function refuse(message, code = 1) {
  console.error(`state: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { json: false, yes: false, dryRun: false, stateDir: null, from: null };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () => {
      if (eq > 0) return arg.slice(eq + 1) || usage(`${flag} needs a value`);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) usage(`${flag} needs a value`);
      i += 1;
      return next;
    };
    if (flag === "--state-dir") opts.stateDir = value();
    else if (flag === "--from") opts.from = value();
    else if (flag === "--json" && eq < 0) opts.json = true;
    else if (flag === "--yes" && eq < 0) opts.yes = true;
    else if (flag === "--dry-run" && eq < 0) opts.dryRun = true;
    else if (flag === "-h" || flag === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (flag.startsWith("-")) usage(`unknown option ${flag}`);
    else positionals.push(arg);
  }
  return { opts, positionals };
}

// --state-dir, the shell's state dir, or config.js's. Never reads a .env file.
async function resolveStateDir(explicit) {
  if (explicit) {
    const stateDir = path.resolve(explicit);
    return { stateDir, backupDir: path.join(stateDir, "backups"), source: "--state-dir" };
  }
  const canonical = process.env.SCRIPTORIUM_STATE_DIR;
  const legacy = process.env.REPORT_VIEWER_STATE_DIR;
  if (canonical != null && legacy != null && canonical !== legacy) {
    usage("SCRIPTORIUM_STATE_DIR and REPORT_VIEWER_STATE_DIR differ; unset one or make them equal");
  }
  const fromShell = canonical || legacy;
  if (fromShell) {
    const stateDir = path.resolve(fromShell);
    const source = canonical ? "SCRIPTORIUM_STATE_DIR" : "REPORT_VIEWER_STATE_DIR";
    return { stateDir, backupDir: path.join(stateDir, "backups"), source };
  }
  // Both spellings, so a shell's own SCRIPTORIUM_ENV_FILES cannot conflict.
  process.env.SCRIPTORIUM_ENV_FILES = path.delimiter;
  process.env.REPORT_VIEWER_ENV_FILES = path.delimiter;
  try {
    const config = await import("../config.js");
    return { stateDir: config.STATE_DIR, backupDir: config.STATE_BACKUP_DIR, source: `config.js (${config.STATE_DIR_REASON})` };
  } catch (error) {
    return usage(`could not resolve the state dir through config.js: ${error?.message || error}`);
  }
}

function rowOrUsage(name) {
  const row = STATE_FILES.find((r) => r.name === name);
  if (!row) usage(`no state file named ${name || "(none)"}; one of: ${STATE_FILES.map((r) => r.name).join(", ")}`);
  return row;
}

// A file's version as the loader reads it: a missing one is 0; anything but a
// non-negative integer, or one below the row's minVersion, is null
// (unrecognised).
function versionOfJson(json, row) {
  let version = json?.version;
  if (version === undefined || version === null) version = 0;
  return Number.isInteger(version) && version >= (row.minVersion ?? 0) ? version : null;
}

// Who holds STATE_DIR/server.lock: none | live | stale | unknown. A lock that
// cannot be read or parsed is "unknown", which restore treats as held.
function serverLock(stateDir) {
  const lockPath = path.join(stateDir, INSTANCE_LOCK_FILE);
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "none", path: lockPath };
    return { state: "unknown", path: lockPath, detail: `cannot be read (${error?.code || "error"})` };
  }
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch {
    holder = null;
  }
  if (!isPlainObject(holder) || !Number.isInteger(holder.pid)) {
    return { state: "unknown", path: lockPath, detail: "does not parse" };
  }
  return { state: holderState(holder), path: lockPath, pid: holder.pid, port: holder.port ?? null };
}

function describeLock(lock) {
  if (lock.state === "none") return "none (no server on this state dir)";
  if (lock.state === "unknown") return `unreadable: ${INSTANCE_LOCK_FILE} ${lock.detail}`;
  return `${lock.state === "live" ? "held by live" : "stale, left by"} pid ${lock.pid} (port ${lock.port ?? "?"})`;
}

function corruptCopies(file) {
  const prefix = `${path.basename(file)}.corrupt-`;
  try {
    return fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(prefix)).sort();
  } catch {
    return [];
  }
}

const LIST_STATUS = { missing: "missing", ok: "ok", migrated: "older", newer: "newer", corrupt: "unreadable" };

function classify(row, ctx) {
  const file = path.join(ctx.stateDir, row.file);
  const base = path.basename(row.file);
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  let onDisk;
  const loaded = loadStateFile(file, {
    name: row.name,
    version: row.version,
    minVersion: row.minVersion,
    versionOf: (json) => (onDisk = json.version),
    newerMode: row.newer,
    cardKey: row.cardKey,
    backupDir: ctx.backupDir,
    readOnly: true,
    log: SILENT,
  });
  const backups = listBackups(ctx.backupDir, base);
  const status = LIST_STATUS[loaded.status] || loaded.status;
  return {
    name: row.name,
    file: row.file,
    path: file,
    status,
    version: status === "missing" || status === "unreadable" ? null : (onDisk ?? 0),
    supported: row.version,
    newer: row.newer,
    size: stat?.isFile() ? stat.size : null,
    mtime: stat ? stat.mtime.toISOString() : null,
    backups: backups.length,
    newestBackup: backups.at(-1)?.name ?? null,
    corrupt: corruptCopies(file).length,
    detail: loaded.problem?.code === "corrupt" ? loaded.problem.detail : null,
  };
}

function humanSize(bytes) {
  if (bytes == null) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function table(rows) {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => String(r[col]).length)));
  return rows.map((r) => r.map((cell, col) => String(cell).padEnd(widths[col])).join("  ").trimEnd()).join("\n");
}

function list(ctx, opts) {
  const files = STATE_FILES.map((row) => classify(row, ctx));
  const lock = serverLock(ctx.stateDir);
  if (opts.json) {
    console.log(JSON.stringify({ stateDir: ctx.stateDir, backupDir: ctx.backupDir, source: ctx.source, lock, files }, null, 2));
    return;
  }
  const exists = fs.existsSync(ctx.stateDir);
  console.log(`state dir: ${ctx.stateDir} (from ${ctx.source})${exists ? "" : " (does not exist)"}`);
  console.log(`backups:   ${ctx.backupDir}`);
  console.log(`server:    ${describeLock(lock)}`);
  console.log("");
  const rows = [["NAME", "FILE", "STATUS", "ON DISK", "READS", "IF NEWER", "SIZE", "MODIFIED", "BACKUPS", "CORRUPT"]];
  for (const f of files) {
    rows.push([
      f.name,
      f.file,
      f.status,
      f.version == null ? "-" : `v${f.version}`,
      `v${f.supported}`,
      f.newer,
      humanSize(f.size),
      f.mtime ? f.mtime.replace(/\.\d+Z$/, "Z") : "-",
      f.backups,
      f.corrupt,
    ]);
  }
  console.log(table(rows));
  for (const f of files.filter((x) => x.detail)) console.log(`\n${f.name}: ${f.file} ${f.detail}`);
}

// After a restore, a row with keepBackups keeps at most that many backups of
// its file, `kept` (the copy just made) among them; every other row keeps all
// (Infinity, copyToBackups' own default). Here rather than through
// copyToBackups: it prunes before the restore is written, and not at all when
// it reuses an identical copy. Returns the names it deleted.
function pruneBackups(row, backupDir, base, kept) {
  const keep = row.keepBackups ?? Infinity;
  if (!Number.isFinite(keep)) return [];
  const others = listBackups(backupDir, base).filter((b) => b.name !== path.basename(kept));
  const removed = [];
  for (const old of others.slice(0, Math.max(0, others.length - (Math.max(1, keep) - 1)))) {
    try {
      fs.unlinkSync(path.join(backupDir, old.name));
      removed.push(old.name);
    } catch (error) {
      console.error(`state: could not delete the older backup ${old.name} (${error?.code || "error"})`);
    }
  }
  return removed;
}

// `<file>.corrupt-<ts>` beside it (the quarantine naming), copied, not moved.
function copyBeside(file, bytes) {
  for (let stamp = Date.now(); ; stamp += 1) {
    const target = `${file}.corrupt-${stamp}`;
    try {
      fs.writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
      return target;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
}

function versionNote(version, row) {
  if (version === row.version) return `v${version}, the version this checkout reads`;
  if (version < row.version) return `v${version}; the server migrates it to v${row.version} (backing it up first) at its next boot`;
  return `v${version}, NEWER than the v${row.version} this checkout reads; the server serves it in ${row.newer} mode`;
}

function restore(ctx, name, opts) {
  const row = rowOrUsage(name);
  const file = path.join(ctx.stateDir, row.file);
  const base = path.basename(row.file);
  let source;
  if (opts.from) source = path.resolve(opts.from);
  else {
    // The newest copy this checkout can load: a newer one would only put the
    // store back in its newer mode (the pre-restore copy of a newer file is
    // one), so it is never the default.
    const backups = listBackups(ctx.backupDir, base);
    const loadable = backups.filter((b) => b.version >= (row.minVersion ?? 0) && b.version <= row.version).at(-1);
    if (!loadable) {
      refuse(
        backups.length
          ? `no backup of ${base} in ${ctx.backupDir} is v${row.version} or older (${backups.map((b) => `v${b.version}`).join(", ")}); name a copy with --from <path>`
          : `no backup of ${base} in ${ctx.backupDir}; name a copy with --from <path>`,
      );
    }
    source = path.join(ctx.backupDir, loadable.name);
  }

  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(source, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      refuse(`${source} is not valid JSON, so it was not restored (a .corrupt- copy often is not: repair it by hand, then pass it with --from)`);
    }
    refuse(`cannot read ${source} (${error?.code || "error"})`);
  }
  if (!isPlainObject(payload)) refuse(`${source} is not a JSON object, so it was not restored`);
  const sourceVersion = versionOfJson(payload, row);
  if (sourceVersion === null) refuse(`${source} has an unrecognised version, so it was not restored`);

  const lock = serverLock(ctx.stateDir);
  if (lock.state === "live") {
    refuse(`a live server holds ${lock.path}: pid ${lock.pid}, port ${lock.port ?? "?"}. Stop it first (its next save would write over the restore); nothing was changed`, 3);
  }
  if (lock.state === "unknown") {
    refuse(`${lock.path} ${lock.detail}; if no server runs on ${ctx.stateDir}, remove it and run again. Nothing was changed`, 3);
  }

  let current = null;
  try {
    const bytes = fs.readFileSync(file);
    let version = null;
    try {
      const json = JSON.parse(bytes.toString("utf8"));
      version = isPlainObject(json) ? versionOfJson(json, row) : null;
    } catch {
      version = null;
    }
    current = { bytes, version };
  } catch (error) {
    if (error?.code !== "ENOENT") refuse(`cannot read the current ${file} (${error?.code || "error"}); nothing was changed`);
  }

  const keep = !current
    ? `there is no current ${base}`
    : current.version === null
      ? `the current ${base} (not a versioned JSON object) is first copied beside it as ${base}.corrupt-<ts>`
      : `the current ${base} (v${current.version}) is first copied to ${ctx.backupDir} as ${base}.v${current.version}.<ts>` +
        (row.keepBackups === undefined ? "" : `; older backups of ${base} beyond the newest ${row.keepBackups} are then deleted (keepBackups)`);
  if (!opts.yes) {
    console.log(`restore ${row.name} (dry run: pass --yes to write; nothing was changed)`);
    console.log(`  replace ${file}`);
    console.log(`  with    ${source} (${versionNote(sourceVersion, row)})`);
    console.log(`  ${keep}`);
    return;
  }

  let keptAt = null;
  if (current) {
    try {
      keptAt = current.version === null
        ? copyBeside(file, current.bytes)
        : copyToBackups(file, { bytes: current.bytes, backupDir: ctx.backupDir, version: current.version });
    } catch (error) {
      refuse(`could not copy the current ${base} aside (${error?.code || "error"}); nothing was restored`);
    }
  }
  try {
    writeAtomicJson(file, payload, { mode: 0o600 });
  } catch (error) {
    refuse(`could not write ${file} (${error?.code || "error"})${keptAt ? `; the previous file is kept as ${keptAt}` : ""}`);
  }
  // Only once the restore is written: a failed write leaves every copy.
  const pruned = current && current.version !== null ? pruneBackups(row, ctx.backupDir, base, keptAt) : [];
  console.log(`restored ${row.name}: ${file} from ${source} (${versionNote(sourceVersion, row)})`);
  console.log(keptAt ? `  the previous file is kept as ${keptAt} (restore it with --from)` : `  there was no previous ${base}`);
  if (pruned.length) console.log(`  deleted ${pruned.length} older backup(s) of ${base} (keepBackups ${row.keepBackups}): ${pruned.join(", ")}`);
}

function migrateDryRun(ctx, opts) {
  // mkdtemp makes it 0700 (a secrets.json copy is the owner's alone) and the
  // finally below removes it.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rv-state-migrate-"));
  const results = [];
  try {
    for (const row of STATE_FILES) {
      const real = path.join(ctx.stateDir, row.file);
      if (!fs.existsSync(real)) {
        results.push({ name: row.name, file: row.file, status: "missing" });
        continue;
      }
      const copy = path.join(tmp, row.file);
      try {
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.copyFileSync(real, copy);
      } catch (error) {
        results.push({ name: row.name, file: row.file, status: "unreadable", detail: `could not be copied (${error?.code || "error"})` });
        continue;
      }
      let onDisk;
      const loaded = loadStateFile(copy, {
        name: row.name,
        version: row.version,
        minVersion: row.minVersion,
        versionOf: (json) => (onDisk = json.version),
        newerMode: row.newer,
        cardKey: row.cardKey,
        backupDir: path.join(tmp, "backups"),
        log: SILENT,
      });
      results.push({
        name: row.name,
        file: row.file,
        status: loaded.status,
        from: loaded.status === "quarantined" ? null : (onDisk ?? 0),
        to: row.version,
        newer: row.newer,
        detail: loaded.problem?.code === "corrupt" ? loaded.problem.detail : null,
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const note = "Each store's own migrations and shape checks run when it loads; this checks the JSON and the version only.";
  if (opts.json) {
    console.log(JSON.stringify({ stateDir: ctx.stateDir, source: ctx.source, results, note }, null, 2));
    return;
  }
  console.log(`migrate --dry-run: ${ctx.stateDir} (from ${ctx.source}); copies in a temp dir, nothing here is written`);
  const rows = results.map((r) => {
    let what = "";
    if (r.status === "ok") what = `v${r.from}`;
    else if (r.status === "migrated") what = `v${r.from} -> v${r.to}`;
    else if (r.status === "newer") what = `v${r.from}, newer than v${r.to}: ${r.newer}`;
    else if (r.detail) what = r.detail;
    return [`  ${r.name}`, r.status, what];
  });
  console.log(table(rows));
  console.log(note);
}

const { opts, positionals } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positionals;
const allowed = {
  list: { json: true },
  restore: { yes: true, from: true },
  migrate: { json: true, dryRun: true },
};
if (!command) usage();
if (!Object.hasOwn(allowed, command)) usage(`unknown command ${command}`);
for (const [key, flag] of [["json", "--json"], ["yes", "--yes"], ["from", "--from"], ["dryRun", "--dry-run"]]) {
  if (opts[key] && !allowed[command][key]) usage(`${flag} does not apply to ${command}`);
}
if (command === "restore" && !rest.length) usage("restore needs the name of a state file");
if (rest.length > (command === "restore" ? 1 : 0)) usage(`unexpected argument ${rest.at(-1)}`);
if (command === "migrate" && !opts.dryRun) usage("migrate only has --dry-run: each store migrates its own file when it loads");

const ctx = await resolveStateDir(opts.stateDir);
if (command === "list") list(ctx, opts);
else if (command === "restore") restore(ctx, rest[0], opts);
else if (command === "migrate") migrateDryRun(ctx, opts);
