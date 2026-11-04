// Unit probe for scripts/state.mjs (phase 2 increment 2.2a), the state-file
// CLI. On a seeded temp state dir: `list` classifies every STATE_FILES row
// (ok, older, newer, missing, unreadable) with its versions, newer mode and
// backup / .corrupt- counts and writes nothing; `restore` without --yes writes
// nothing, with --yes takes the newest backup by default or a --from copy (a
// .corrupt- copy that is valid JSON), refuses a non-JSON source, and first
// copies the current file into backups under the loader's naming; a live
// server.lock (a real holder process whose argv names server.js) refuses with
// exit 3 naming its pid and port, an unparseable lock too, and the restore
// goes through once the holder is dead; `migrate --dry-run` reports each
// file's status from temp copies and leaves the state dir byte-identical and
// its temp dir removed. A version-less file below its row's minVersion
// (claude-accounts) reads as unreadable, quarantined and refused as a restore
// source, as the server would quarantine it. Also the state-dir resolution (--state-dir, both env
// spellings and their conflict, the config.js fallback, read-only) and the
// usage errors. 2.6a: `restore secrets` keeps at most the row's keepBackups (1)
// backups, the copy of the file it replaced among them, even when that copy
// is an identical one reused, while another row's restore keeps all; `list`
// and `migrate --dry-run` print no secrets.json value; and
// scripts/secrets.mjs `status` on a fixture secrets.json and a temp env file
// (SCRIPTORIUM_ENV_FILES) names each credential's source and store / file /
// env flags (--mode dev drops the env files), --json agrees with the text,
// a missing file reads as missing, the config.js fallback keeps the shell's
// env and env files, nothing is written and no fixture value is printed;
// its usage errors exit 2. 2.6b: secrets.mjs `set` stores stdin (one trailing
// newline stripped) at 0600 with source cli, keeps the other entries and
// leaves no lock or temp file; a value the store refuses and
// google.refreshToken exit 2, a different value in the shell's env or an env
// file exits 3 naming that line (the same value or a blank line does not), a
// newer or corrupt file or a lock that is not a file exits 1 with the file
// unchanged, a stale lock is replaced; `unset` of several keys; `get --field
// host|email` prints only that field and `--stdout-fd 3` writes only the
// stored value, only to fd 3 (fd 1 or 2 is a usage error); `export-env`
// writes formatEnvLine lines that parse back to the stored values at 0600,
// never overwrites, and refuses a name the file wall does not deny (not
// `.env.<name>.local`) and a path inside the checkout (through a symlink, or
// in another letter case on a case-insensitive volume) or any git work tree;
// set and unset exit 1 on a state dir whose one-time import is still to run.
// 2.8: `set --update-existing-env-line <f>` rewrites the key's existing lines
// in <f> in place after the store's write (every spelling, through a symlink,
// CRLF and the mode kept, a comment untouched, never a line added: no line,
// only the store; the 409 rule counts <f>'s line as rewritten, another
// file's still refuses), `unset` with it removes them, and `set --check`
// and `unset --check` refuse as set and unset do but write nothing.
// 2.9a: scripts/settings.mjs. `preview` prints one line per settings row, in
// schema order, with the value a boot would create and its rule (process,
// file with its env file, default, configured with each credential's
// source, not created for agents.stateMode), first-run (defaults, naming an env line that still overrides one)
// and adopt-current (workspaces.json: what the env resolves to), equal row for
// row, and in integrationConfigured, to what config.js itself computes in a
// child on the same env; --mode dev (Slack suppressed, no env-file
// credentials), --plist and --launchd-base as the process layer (this shell's
// env ignored, the plist's state dir), --env-file over SCRIPTORIUM_ENV_FILES,
// an existing settings.json named; it writes nothing. Offline `set` (no live
// server.lock): refused (exit 1) while settings.json is missing, else written
// at 0600 with every other field kept and no lock or temp file left, as JSON
// or an env word (1, display), unchanged with no write, null and "" unset;
// a value the row refuses exits 2, a line in this shell's env (a blank one
// too) or an env file that decides the key exits 3 (an env file line for a
// shell-only row does not), a newer or corrupt file or a lock that is not a
// file exits 1 unchanged, a stale lock is replaced; `get` reads the file; a
// path row is stored absolute (relative against the caller's cwd, ~ and ~/ as
// its HOME; ~name exits 2), and get or set with --port and no live lock exit
// 1 without touching the file.
// Against a fake server (a child whose argv names server.js holds a live
// server.lock): get and set go through GET and PATCH /api/settings with the
// state dir's token header and no Origin or Sec-Fetch-Site, set sends the
// typed value and maps 409 setting-overridden to 3, 400 to 2, any other
// refusal to 1, an invalid value never reaches the server and settings.json
// is never written; `compare` prints settings, effective-now (features,
// webglTerminals, the status route's configured), source and verdict per row
// (an env-decided row never MISMATCH, a path compared resolved, reportWatch
// n/a with no reports root and env-decided under an env REPORTS_DIR) and the mismatch count, credential rows n/a
// without the status route, exit 1 against an older server; once the server
// is gone get and set use the file, and an unparseable lock makes set
// refuse. --port is tied to the state dir: off its live lock's port without
// --state-dir it exits 2 with no request; the token goes only to the lock's
// port or with an explicit --state-dir (compare --port on a lockless dir
// sends none and says so); get and set --port on a lockless dir exit 1. A
// path row is PATCHed absolute and compare resolves a stored ~ or relative
// path the same way. An offline set whose server.lock turns live while it
// takes settings.json.lock (a NODE_OPTIONS preload writes it at that open)
// exits 1 unchanged. Usage errors exit 2. No fixture credential or token in
// any output.
// Pure: temp dirs only (a reaped tmpDir: its sweep ends the holder and the fake
// server with them), no server boot. Registered as `state-cli` in probe-unit.sh.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnvText, rowSpellings } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { credentialRows, credentialSpellings, importRefusal } from "../config/secrets.js";
import { settingsRows } from "../config/settings.js";
import { holderState } from "../instance-lock.js";
import { STATE_FILES } from "../state-files.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "state.mjs");
const SECRETS_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "secrets.mjs");
const SETTINGS_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "settings.mjs");
const root = fs.realpathSync(tmpDir("state-cli", { reap: true }));
const stateDir = path.join(root, "state");
const backupDir = path.join(stateDir, "backups");
const cliTmp = path.join(root, "tmp");
fs.mkdirSync(backupDir, { recursive: true });
fs.mkdirSync(cliTmp, { recursive: true });

// The CLI as a user runs it: no state dir from this shell unless a case sets
// one. secrets.mjs also gets no credential and no env-file list from this
// shell: each case names its own. settings.mjs, neither, nor a settings row's
// env name or the instance mode. `input` is its stdin; `fd3` opens a fourth
// pipe and returns what the CLI wrote to it; `cwd` is its working directory.
function run(args, env = {}, cli = CLI, { input, fd3 = false, cwd } = {}) {
  const base = { ...process.env, TMPDIR: cliTmp };
  const unset = ["SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_STATE_DIR"];
  if (cli !== CLI) unset.push("SCRIPTORIUM_ENV_FILES", "REPORT_VIEWER_ENV_FILES", ...credentialSpellings(SCHEMA));
  if (cli === SETTINGS_CLI) unset.push("SCRIPTORIUM_MODE", "REPORT_VIEWER_MODE", ...settingsRows(SCHEMA).flatMap(rowSpellings));
  for (const key of unset) delete base[key];
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { ...base, ...env },
    encoding: "utf8",
    timeout: 30_000,
    ...(input === undefined ? {} : { input }),
    ...(fd3 ? { stdio: ["pipe", "pipe", "pipe", "pipe"] } : {}),
    ...(cwd === undefined ? {} : { cwd }),
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return { code: result.status, out: result.stdout || "", err: result.stderr || "", json, fd3: fd3 ? result.output?.[3] ?? "" : null };
}
const sd = ["--state-dir", stateDir];

const write = (file, value, mode = 0o600) =>
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
const at = (name) => path.join(stateDir, name);

// Every file under the state dir: relative path -> sha256 and mode.
function snapshot(dir = stateDir) {
  const out = {};
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const hash = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        out[path.relative(dir, full)] = `${hash}:${(fs.statSync(full).mode & 0o777).toString(8)}`;
      }
    }
  };
  walk(dir);
  return JSON.stringify(Object.entries(out).sort());
}

// ---- The seed -------------------------------------------------------------
const CURRENT_WS = { version: 1, workspaces: [], order: [], globalSeq: 3, mark: "current" };
const OLDER_BACKUP = { version: 0, workspaces: [], order: [], globalSeq: 1, mark: "older-backup" };
const NEWEST_BACKUP = { version: 1, workspaces: [], order: [], globalSeq: 2, mark: "newest-backup" };
const CORRUPT_COPY = { version: 1, workspaces: [], order: [], globalSeq: 9, mark: "corrupt-copy" };
write(at("workspaces.json"), CURRENT_WS);
const olderBackup = path.join(backupDir, "workspaces.json.v0.2026-01-01T00-00-00-000Z");
const newestBackup = path.join(backupDir, "workspaces.json.v1.2026-02-01T00-00-00-000Z");
write(olderBackup, OLDER_BACKUP);
write(newestBackup, NEWEST_BACKUP);
const corruptJson = at("workspaces.json.corrupt-1700000000000");
write(corruptJson, CORRUPT_COPY);
write(at("usage.json"), { version: 0, codexLiveAttemptAt: 0 });
write(at("claude-accounts.json"), { version: 1, entries: {}, defaultAccountKey: JSON.stringify(["ada@example.test", "org-fixture-1"]) });
write(at("tasks.json"), { version: 2, globalSeq: 0, items: [] });
write(at("terminals.json"), { version: 2, terminals: [] });
write(at("linear-notifications.json"), '{"version":1,"dismissed":[');
const corruptText = at("linear-notifications.json.corrupt-1700000000001");
write(corruptText, '{"version":1,"dismissed":[');

const EXPECT = {
  workspaces: { status: "ok", version: 1, backups: 2, corrupt: 1 },
  usage: { status: "older", version: 0, backups: 0, corrupt: 0 },
  "claude-accounts": { status: "older", version: 1, backups: 0, corrupt: 0 },
  tasks: { status: "newer", version: 2, backups: 0, corrupt: 0 },
  terminals: { status: "ok", version: 2, backups: 0, corrupt: 0 },
  "linear-dismissed": { status: "unreadable", version: null, backups: 0, corrupt: 1 },
};

let holder = null;
try {
  // ---- list -----------------------------------------------------------------
  const pristine = snapshot();
  const listed = run(["list", "--json", ...sd]);
  const files = listed.json?.files || [];
  check("list --json exits 0 and names the state dir and its backups dir",
    listed.code === 0 && listed.json?.stateDir === stateDir && listed.json?.backupDir === backupDir && listed.json?.source === "--state-dir",
    `exit ${listed.code} ${listed.err.trim()}`);
  check("list has every STATE_FILES row exactly once, in table order",
    files.map((f) => f.name).join(",") === STATE_FILES.map((r) => r.name).join(","));
  for (const [name, want] of Object.entries(EXPECT)) {
    const f = files.find((x) => x.name === name) || {};
    const row = STATE_FILES.find((r) => r.name === name);
    check(`list: ${name} is ${want.status} (v${want.version ?? "-"} on disk, reads v${row.version}, ${want.backups} backups, ${want.corrupt} .corrupt- copies)`,
      f.status === want.status && f.version === want.version && f.supported === row.version && f.newer === row.newer &&
        f.backups === want.backups && f.corrupt === want.corrupt && f.path === at(row.file) && typeof f.size === "number" &&
        typeof f.mtime === "string",
      `${f.status} v${f.version ?? "-"}/v${f.supported} ${f.newer} backups=${f.backups} corrupt=${f.corrupt}`);
  }
  const missing = files.filter((f) => !EXPECT[f.name]);
  check("list: every unseeded row is missing (no size, no mtime, no version)",
    missing.length === STATE_FILES.length - Object.keys(EXPECT).length &&
      missing.every((f) => f.status === "missing" && f.size === null && f.mtime === null && f.version === null),
    missing.filter((f) => f.status !== "missing").map((f) => f.name).join(",") || "");
  check("list: an unreadable file says why, never its content",
    files.find((f) => f.name === "linear-dismissed")?.detail === "is not valid JSON" && !listed.out.includes('"dismissed":['));
  check("list: the newest backup is named", files.find((f) => f.name === "workspaces")?.newestBackup === path.basename(newestBackup));
  check("list: no server.lock reads as none", listed.json?.lock?.state === "none");
  const text = run(["list", ...sd]);
  check("list (text) exits 0 and shows every row, its status and the server line",
    text.code === 0 && STATE_FILES.every((r) => text.out.includes(r.name)) && text.out.includes("unreadable") &&
      text.out.includes("newer") && /server:\s+none/.test(text.out), `exit ${text.code}`);
  check("list writes nothing (the state dir is byte-identical)", snapshot() === pristine);

  // ---- migrate --dry-run ------------------------------------------------------
  const migrated = run(["migrate", "--dry-run", "--json", ...sd]);
  const results = Object.fromEntries((migrated.json?.results || []).map((r) => [r.name, r]));
  check("migrate --dry-run --json exits 0 with a result per row",
    migrated.code === 0 && Object.keys(results).length === STATE_FILES.length, `exit ${migrated.code} ${migrated.err.trim()}`);
  check("migrate: an older file reports migrated vN -> vM",
    results.usage?.status === "migrated" && results.usage.from === 0 && results.usage.to === 1 &&
      results["claude-accounts"]?.status === "migrated" && results["claude-accounts"].from === 1 && results["claude-accounts"].to === 2,
    JSON.stringify([results.usage, results["claude-accounts"]]));
  check("migrate: ok, newer (with its mode), quarantined and missing rows",
    results.workspaces?.status === "ok" && results.terminals?.status === "ok" &&
      results.tasks?.status === "newer" && results.tasks.newer === "readOnly" && results.tasks.from === 2 &&
      results["linear-dismissed"]?.status === "quarantined" && results["linear-dismissed"].detail === "is not valid JSON" &&
      results["gmail-dismissed"]?.status === "missing",
    JSON.stringify([results.tasks, results["linear-dismissed"]]));
  check("migrate: says each store's own checks run at its load", /shape checks run when it loads/.test(migrated.json?.note || ""));
  const migratedText = run(["migrate", "--dry-run", ...sd]);
  check("migrate --dry-run (text) prints the status and versions per row",
    migratedText.code === 0 && /usage\s+migrated\s+v0 -> v1/.test(migratedText.out) && /linear-dismissed\s+quarantined/.test(migratedText.out),
    migratedText.out.split("\n").slice(0, 3).join(" | "));
  check("migrate --dry-run leaves the state dir byte-identical (no backup, no .corrupt- copy)", snapshot() === pristine);
  check("migrate --dry-run removes its temp dir", fs.readdirSync(cliTmp).length === 0, fs.readdirSync(cliTmp).join(","));

  // ---- restore ----------------------------------------------------------------
  const preview = run(["restore", "workspaces", ...sd]);
  check("restore without --yes prints the plan and exits 0",
    preview.code === 0 && preview.out.includes("dry run") && preview.out.includes(newestBackup) && preview.out.includes("v1"),
    `exit ${preview.code} ${preview.err.trim()}`);
  check("restore without --yes writes nothing", snapshot() === pristine);

  const beforeBytes = fs.readFileSync(at("workspaces.json"));
  const backupsBefore = new Set(fs.readdirSync(backupDir));
  const restored = run(["restore", "workspaces", "--yes", ...sd]);
  const restoredJson = JSON.parse(fs.readFileSync(at("workspaces.json"), "utf8"));
  check("restore --yes takes the newest backup by default",
    restored.code === 0 && JSON.stringify(restoredJson) === JSON.stringify(NEWEST_BACKUP), `exit ${restored.code} ${restored.err.trim()}`);
  check("the restored file is 0600", (fs.statSync(at("workspaces.json")).mode & 0o777) === 0o600);
  const added = fs.readdirSync(backupDir).filter((n) => !backupsBefore.has(n));
  const keptCopy = added[0] ? path.join(backupDir, added[0]) : null;
  check("the current file was first copied into backups under the loader's naming, at 0600",
    added.length === 1 && /^workspaces\.json\.v1\.\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?$/.test(added[0]) &&
      fs.readFileSync(keptCopy).equals(beforeBytes) && (fs.statSync(keptCopy).mode & 0o777) === 0o600,
    added.join(",") || "(none)");
  check("restore deleted no backup", [...backupsBefore].every((n) => fs.existsSync(path.join(backupDir, n))));
  check("restore names the copy it kept", restored.out.includes(added[0] || "\0"));

  // A newer copy (the pre-restore copy of a newer file, a later release's
  // backup) is never the default: it would only bring the newer mode back.
  const newerCopy = path.join(backupDir, "workspaces.json.v9.2099-01-01T00-00-00-000Z");
  write(newerCopy, { version: 9, workspaces: [], order: [], globalSeq: 0, mark: "too-new" });
  const skipNewer = run(["restore", "workspaces", ...sd]);
  check("restore's default skips a newer backup for the newest one this checkout loads",
    skipNewer.code === 0 && !skipNewer.out.includes(newerCopy) && skipNewer.out.includes("workspaces.json.v1."),
    `exit ${skipNewer.code} ${skipNewer.out.split("\n").find((l) => l.includes("with ")) || skipNewer.err.trim()}`);
  fs.rmSync(newerCopy, { force: true });
  const gcalNewer = path.join(backupDir, "notifications-gcal-dnd-occurrences.json.v4.2099-01-01T00-00-00-000Z");
  write(gcalNewer, { version: 4, entries: [] });
  const beforeOnlyNewer = snapshot();
  const onlyNewer = run(["restore", "gcal-dnd", "--yes", ...sd]);
  check("restore refuses (exit 1, nothing written) when every backup of a row is newer, and says to use --from",
    onlyNewer.code === 1 && /v4/.test(onlyNewer.err) && /--from/.test(onlyNewer.err) && snapshot() === beforeOnlyNewer,
    `exit ${onlyNewer.code} ${onlyNewer.err.trim()}`);
  fs.rmSync(gcalNewer, { force: true });

  const fromCorrupt = run(["restore", "workspaces", "--from", corruptJson, "--yes", ...sd]);
  check("restore --from a .corrupt- copy that is valid JSON",
    fromCorrupt.code === 0 && JSON.parse(fs.readFileSync(at("workspaces.json"), "utf8")).mark === "corrupt-copy",
    `exit ${fromCorrupt.code} ${fromCorrupt.err.trim()}`);
  check("the .corrupt- source itself is left in place", fs.existsSync(corruptJson));

  const fromOlder = run(["restore", "workspaces", "--from", olderBackup, "--yes", ...sd]);
  check("restore --from an older backup writes it as it is (the server migrates it at boot)",
    fromOlder.code === 0 && JSON.parse(fs.readFileSync(at("workspaces.json"), "utf8")).version === 0 &&
      /migrates it to v1/.test(fromOlder.out) && run(["list", "--json", ...sd]).json?.files?.[0]?.status === "older",
    `exit ${fromOlder.code} ${fromOlder.err.trim()}`);

  const beforeRefusal = snapshot();
  const nonJson = run(["restore", "linear-dismissed", "--from", corruptText, "--yes", ...sd]);
  check("restore refuses a source that is not JSON (exit 1, a clear message)",
    nonJson.code === 1 && /is not valid JSON, so it was not restored/.test(nonJson.err), `exit ${nonJson.code} ${nonJson.err.trim()}`);
  const noBackup = run(["restore", "gmail-dismissed", "--yes", ...sd]);
  check("restore with no backup and no --from is refused (exit 1)", noBackup.code === 1 && /no backup of gmail-notifications\.json/.test(noBackup.err),
    `exit ${noBackup.code} ${noBackup.err.trim()}`);
  write(path.join(root, "list.json"), "[]");
  const notObject = run(["restore", "workspaces", "--from", path.join(root, "list.json"), "--yes", ...sd]);
  check("restore refuses JSON that is not an object (exit 1)", notObject.code === 1, `exit ${notObject.code}`);
  check("a refused restore writes nothing", snapshot() === beforeRefusal);

  // ---- a row's minVersion (claude-accounts: a version-less file is corrupt) ----
  const minDir = path.join(root, "min-version");
  fs.mkdirSync(minDir, { recursive: true });
  const versionless = { entries: {}, rateLimits: {} };
  write(path.join(minDir, "claude-accounts.json"), versionless);
  const minSd = ["--state-dir", minDir];
  const minBefore = snapshot(minDir);
  const minList = run(["list", "--json", ...minSd]).json?.files?.find((f) => f.name === "claude-accounts") || {};
  check("list: a version-less claude-accounts.json is unreadable (below its row's minVersion), as the server quarantines it",
    minList.status === "unreadable" && minList.detail === "has an unrecognised version", JSON.stringify(minList));
  const minMigrate = run(["migrate", "--dry-run", "--json", ...minSd]).json?.results?.find((r) => r.name === "claude-accounts") || {};
  check("migrate --dry-run: the same file is quarantined, not migrated from v0", minMigrate.status === "quarantined", JSON.stringify(minMigrate));
  const minSource = path.join(root, "claude-accounts-versionless.json");
  write(minSource, versionless);
  const minRestore = run(["restore", "claude-accounts", "--from", minSource, "--yes", ...minSd]);
  check("restore refuses a source below the row's minVersion (exit 1) and writes nothing",
    minRestore.code === 1 && /unrecognised version/.test(minRestore.err) && snapshot(minDir) === minBefore,
    `exit ${minRestore.code} ${minRestore.err.trim()}`);

  // ---- the live-lock refusal --------------------------------------------------
  const holderScript = path.join(root, "holder", "server.js");
  fs.mkdirSync(path.dirname(holderScript), { recursive: true });
  fs.writeFileSync(holderScript, "setInterval(() => {}, 1 << 30);\n");
  holder = spawn(process.execPath, [holderScript], { stdio: "ignore" });
  const lock = { pid: holder.pid, port: 45917, root: "/fictional/checkout", mode: "probe", bootId: "probe-boot", startedAt: new Date().toISOString() };
  write(at("server.lock"), lock);
  let judged = "stale";
  for (let i = 0; i < 20 && judged !== "live"; i += 1) {
    judged = holderState(lock);
    if (judged !== "live") await sleep(100);
  }
  check("precondition: instance-lock.js judges the holder live", judged === "live", judged);
  const lockedSnapshot = snapshot();
  const refused = run(["restore", "workspaces", "--yes", ...sd]);
  check("restore refuses while a live server holds server.lock: exit 3, naming its pid and port",
    refused.code === 3 && refused.err.includes(`pid ${holder.pid}`) && refused.err.includes("port 45917"),
    `exit ${refused.code} ${refused.err.trim()}`);
  const refusedPreview = run(["restore", "workspaces", ...sd]);
  check("the preview is refused the same way (exit 3)", refusedPreview.code === 3, `exit ${refusedPreview.code}`);
  check("the refusal writes nothing", snapshot() === lockedSnapshot);
  const lockedList = run(["list", "--json", ...sd]);
  check("list reports the live holder", lockedList.json?.lock?.state === "live" && lockedList.json.lock.pid === holder.pid &&
    lockedList.json.lock.port === 45917, JSON.stringify(lockedList.json?.lock));

  holder.kill("SIGKILL");
  await new Promise((resolve) => (holder.exitCode !== null || holder.signalCode !== null ? resolve() : holder.once("exit", resolve)));
  holder = null;
  const afterExit = run(["restore", "workspaces", "--yes", ...sd]);
  check("once the holder is dead the lock is stale and the restore goes through",
    afterExit.code === 0 && JSON.parse(fs.readFileSync(at("workspaces.json"), "utf8")).version === 1,
    `exit ${afterExit.code} ${afterExit.err.trim()}`);
  check("list reports the stale lock", run(["list", "--json", ...sd]).json?.lock?.state === "stale");

  write(at("server.lock"), "not a lock");
  const garbled = snapshot();
  const unparsed = run(["restore", "workspaces", "--yes", ...sd]);
  check("an unparseable server.lock is treated as held (exit 3) and nothing is written",
    unparsed.code === 3 && /does not parse/.test(unparsed.err) && snapshot() === garbled, `exit ${unparsed.code} ${unparsed.err.trim()}`);
  fs.rmSync(at("server.lock"));

  // ---- the state dir's resolution and usage errors ---------------------------
  const viaEnv = run(["list", "--json"], { SCRIPTORIUM_STATE_DIR: stateDir });
  check("SCRIPTORIUM_STATE_DIR from the shell picks the state dir",
    viaEnv.code === 0 && viaEnv.json?.stateDir === stateDir && viaEnv.json?.source === "SCRIPTORIUM_STATE_DIR", viaEnv.err.trim());
  const viaLegacy = run(["list", "--json"], { REPORT_VIEWER_STATE_DIR: stateDir });
  check("REPORT_VIEWER_STATE_DIR does too", viaLegacy.code === 0 && viaLegacy.json?.stateDir === stateDir, viaLegacy.err.trim());
  const conflict = run(["list"], { SCRIPTORIUM_STATE_DIR: stateDir, REPORT_VIEWER_STATE_DIR: root });
  check("two different spellings are a usage error (exit 2)", conflict.code === 2 && /differ/.test(conflict.err), `exit ${conflict.code}`);
  const flagWins = run(["list", "--json", "--state-dir", stateDir], { SCRIPTORIUM_STATE_DIR: root });
  check("--state-dir wins over the shell", flagWins.code === 0 && flagWins.json?.stateDir === stateDir);
  // config.js's own default (read-only: list never writes).
  const viaConfig = run(["list", "--json"]);
  check("with neither, config.js resolves the state dir (read-only)",
    viaConfig.code === 0 && /^config\.js \(/.test(viaConfig.json?.source || "") && path.isAbsolute(viaConfig.json?.stateDir || "") &&
      viaConfig.json?.backupDir === path.join(viaConfig.json.stateDir, "backups") && viaConfig.json?.files?.length === STATE_FILES.length,
    `exit ${viaConfig.code} ${viaConfig.json?.source || viaConfig.err.trim().split("\n")[0]}`);

  const usageCases = [
    [[], "no command"],
    [["frobnicate", ...sd], "an unknown command"],
    [["toString", ...sd], "a command named like an Object.prototype member"],
    [["restore", ...sd], "restore without a name"],
    [["restore", "no-such-file", ...sd], "an unknown state file"],
    [["migrate", ...sd], "migrate without --dry-run"],
    [["list", "--yes", ...sd], "a flag that does not apply"],
    [["list", "--state-dir"], "a flag without its value"],
    [["list", "extra", ...sd], "a stray argument"],
  ];
  const beforeUsage = snapshot();
  for (const [args, label] of usageCases) {
    const result = run(args);
    check(`usage error, exit 2: ${label}`, result.code === 2 && /usage: node scripts\/state\.mjs/.test(result.err), `exit ${result.code}`);
  }
  check("usage errors write nothing", snapshot() === beforeUsage);

  await secretsCases();
  await settingsCases();
} finally {
  if (holder) holder.kill("SIGKILL");
}

// ---- secrets (phase 2 increment 2.6a) ----------------------------------------
// Fictional values only, each unique, so one turning up in any output is
// unambiguous.
async function secretsCases() {
  const FIXTURE = {
    storeAppToken: "xapp-fake-state-cli-store-app",
    storeLinear: "lin_api_fake_state_cli_store",
    storeRefresh: "fake-refresh-state-cli-store",
    email: "ada@example.test",
    scope: "https://example.test/fake-scope",
    fileLinear: "lin_api_fake_state_cli_file",
    fileUserToken: "xoxp-fake-state-cli-file-user",
    fileRelayUrl: "https://relay-file.example.test/fake",
    envRelayUrl: "https://relay-env.example.test/fake",
    envAdminKey: "sk-ant-fake-state-cli-env-admin",
    oldBackup: "xapp-fake-state-cli-old-backup",
    newBackup: "xapp-fake-state-cli-new-backup",
    replaced: "xapp-fake-state-cli-replaced",
    // 2.6b: set, get and export-env.
    setLinear: "lin_api_fake_state_cli_set",
    setLinearAgain: "lin_api_fake_state_cli_set_again",
    setAppToken: "xapp-fake-state-cli-set-crlf",
    setUserToken: "xoxp-fake-state-cli-set-user",
    envUserToken: "xoxp-fake-state-cli-shell-user",
    setAdminKey: "sk-ant-fake-state-cli-set-admin",
    badValue: "lin_api_fake_state_cli_refused",
    getLinear: "lin_api_fake_state_cli_get",
    getShellLinear: "lin_api_fake_state_cli_get_shell",
    getRelayUrl: "https://relay-get.example.test:8443/fake-state-cli-relay-path?token=fake-state-cli-relay-query",
    getRelayPath: "fake-state-cli-relay-path",
    getRelayQuery: "fake-state-cli-relay-query",
    getRefresh: "fake-refresh-state-cli-get",
    exportLinear: "lin_api_fake state-cli # export",
    exportAppToken: "'xapp-fake-state-cli-export'",
    exportRelayUrl: "https://relay-export.example.test/fake-state-cli-export",
    exportRefresh: "fake-refresh-state-cli-export",
    pendingLinear: "lin_api_fake_state_cli_pending",
    pendingRefresh: "fake-refresh-state-cli-pending",
  };
  const VALUES = Object.values(FIXTURE);
  const outputs = [];
  // stdout and stderr only: fd 3 is where get --stdout-fd belongs.
  const runSecrets = (args, env = {}, opts = {}) => {
    const result = run(args, env, SECRETS_CLI, opts);
    outputs.push(result.out, result.err);
    return result;
  };
  const runState = (args, env = {}) => {
    const result = run(args, env);
    outputs.push(result.out, result.err);
    return result;
  };
  const leaked = () => VALUES.filter((v) => outputs.some((o) => o.includes(v))).length;

  // ---- state.mjs restore secrets: keepBackups 1 ------------------------------
  const keepDir = path.join(root, "keep-backups");
  const keepBackupsDir = path.join(keepDir, "backups");
  fs.mkdirSync(keepBackupsDir, { recursive: true });
  const secretsDoc = (appToken, setAt) => ({ version: 1, secrets: { "slack.appToken": { value: appToken, setAt, source: "import" } } });
  const keepFile = path.join(keepDir, "secrets.json");
  write(keepFile, secretsDoc(FIXTURE.replaced, "2026-03-01T00:00:00.000Z"));
  const oldSecrets = path.join(keepBackupsDir, "secrets.json.v1.2026-01-01T00-00-00-000Z");
  const newSecrets = path.join(keepBackupsDir, "secrets.json.v1.2026-02-01T00-00-00-000Z");
  write(oldSecrets, secretsDoc(FIXTURE.oldBackup, "2026-01-01T00:00:00.000Z"));
  write(newSecrets, secretsDoc(FIXTURE.newBackup, "2026-02-01T00:00:00.000Z"));
  // Another row in the same dir, with two backups of its own.
  write(path.join(keepDir, "workspaces.json"), CURRENT_WS);
  write(path.join(keepBackupsDir, "workspaces.json.v1.2026-01-01T00-00-00-000Z"), OLDER_BACKUP);
  write(path.join(keepBackupsDir, "workspaces.json.v1.2026-02-01T00-00-00-000Z"), NEWEST_BACKUP);
  const keepSd = ["--state-dir", keepDir];
  const secretsBackups = () => fs.readdirSync(keepBackupsDir).filter((n) => n.startsWith("secrets.json.")).sort();
  const workspacesBackups = () => fs.readdirSync(keepBackupsDir).filter((n) => n.startsWith("workspaces.json.")).sort();

  const keepListed = runState(["list", "--json", ...keepSd]);
  const keepRow = keepListed.json?.files?.find((f) => f.name === "secrets") || {};
  const keepText = runState(["list", ...keepSd]);
  const keepMigrate = runState(["migrate", "--dry-run", "--json", ...keepSd]);
  check("state.mjs list: the secrets row is ok (v1, 2 backups), its metadata only; list and migrate --dry-run print no secrets.json value",
    keepListed.code === 0 && keepRow.status === "ok" && keepRow.version === 1 && keepRow.backups === 2 && keepRow.newer === "refuseNew" &&
      keepText.code === 0 && /\bsecrets\s+secrets\.json\s+ok\b/.test(keepText.out) &&
      keepMigrate.code === 0 && keepMigrate.json?.results?.find((r) => r.name === "secrets")?.status === "ok" && leaked() === 0,
    `${keepRow.status} v${keepRow.version} backups=${keepRow.backups}, ${leaked()} value(s) printed`);

  const keepBefore = snapshot(keepDir);
  const keepPreview = runState(["restore", "secrets", ...keepSd]);
  check("restore secrets without --yes says older backups beyond the newest 1 go, and writes nothing",
    keepPreview.code === 0 && /beyond the newest 1 are then deleted \(keepBackups\)/.test(keepPreview.out) && snapshot(keepDir) === keepBefore,
    `exit ${keepPreview.code} ${keepPreview.err.trim()}`);

  const replacedBytes = fs.readFileSync(keepFile);
  const keepRestore = runState(["restore", "secrets", "--yes", ...keepSd]);
  const kept = secretsBackups();
  check("restore secrets --yes takes the newest backup by default",
    keepRestore.code === 0 && JSON.parse(fs.readFileSync(keepFile, "utf8")).secrets?.["slack.appToken"]?.value === FIXTURE.newBackup,
    `exit ${keepRestore.code} ${keepRestore.err.trim()}`);
  check("restore secrets --yes leaves one secrets backup (keepBackups 1): the copy of the file it replaced, at 0600",
    kept.length === 1 && fs.readFileSync(path.join(keepBackupsDir, kept[0])).equals(replacedBytes) &&
      (fs.statSync(path.join(keepBackupsDir, kept[0])).mode & 0o777) === 0o600,
    kept.join(",") || "(none)");
  check("restore secrets --yes names the two backups it deleted",
    /deleted 2 older backup\(s\) of secrets\.json \(keepBackups 1\)/.test(keepRestore.out) &&
      keepRestore.out.includes(path.basename(oldSecrets)) && keepRestore.out.includes(path.basename(newSecrets)),
    keepRestore.out.split("\n").find((l) => l.includes("deleted")) || "(no deleted line)");

  // The identical-copy path: the newest backup already holds the current
  // bytes, so copyToBackups reuses it (and prunes nothing itself).
  const extraOld = path.join(keepBackupsDir, "secrets.json.v1.2025-12-01T00-00-00-000Z");
  write(extraOld, secretsDoc(FIXTURE.oldBackup, "2025-12-01T00:00:00.000Z"));
  fs.copyFileSync(path.join(keepBackupsDir, kept[0]), keepFile);
  const fromSource = path.join(root, "secrets-restore-source.json");
  write(fromSource, secretsDoc(FIXTURE.newBackup, "2026-04-01T00:00:00.000Z"));
  const reused = runState(["restore", "secrets", "--from", fromSource, "--yes", ...keepSd]);
  check("restore secrets --yes keeps one backup when its copy reuses an identical backup too",
    reused.code === 0 && secretsBackups().join(",") === kept[0] && !fs.existsSync(extraOld),
    `exit ${reused.code} ${secretsBackups().join(",")}`);

  // A restore whose write fails deletes no backup: the prune runs only after
  // the restored file is written (the state dir is 0500, backups/ is not).
  const failDir = path.join(root, "restore-write-fails");
  const failBackups = path.join(failDir, "backups");
  fs.mkdirSync(failBackups, { recursive: true });
  const failFile = path.join(failDir, "secrets.json");
  write(failFile, secretsDoc(FIXTURE.replaced, "2026-03-01T00:00:00.000Z"));
  write(path.join(failBackups, "secrets.json.v1.2026-01-01T00-00-00-000Z"), secretsDoc(FIXTURE.oldBackup, "2026-01-01T00:00:00.000Z"));
  write(path.join(failBackups, "secrets.json.v1.2026-02-01T00-00-00-000Z"), secretsDoc(FIXTURE.newBackup, "2026-02-01T00:00:00.000Z"));
  const failBefore = fs.readdirSync(failBackups).sort();
  const failBytes = fs.readFileSync(failFile);
  fs.chmodSync(failDir, 0o500);
  let failed;
  try {
    failed = runState(["restore", "secrets", "--yes", "--state-dir", failDir]);
  } finally {
    fs.chmodSync(failDir, 0o700);
  }
  const failAfter = fs.readdirSync(failBackups).sort();
  check("restore secrets --yes whose write fails: non-zero exit, secrets.json unchanged, every older backup kept",
    failed.code !== 0 && fs.readFileSync(failFile).equals(failBytes) && failBefore.every((n) => failAfter.includes(n)) &&
      !/deleted/.test(failed.out),
    `exit ${failed.code} ${failBefore.join(",")} -> ${failAfter.join(",")}`);

  const workspacesBefore = workspacesBackups();
  const otherRestore = runState(["restore", "workspaces", "--yes", ...keepSd]);
  const workspacesAfter = workspacesBackups();
  check("another row's restore keeps all its backups (no keepBackups: never pruned)",
    otherRestore.code === 0 && workspacesBefore.length === 2 && workspacesAfter.length === 3 &&
      workspacesBefore.every((n) => workspacesAfter.includes(n)) && !/deleted/.test(otherRestore.out),
    `${workspacesBefore.length} -> ${workspacesAfter.length}`);

  // ---- secrets.mjs status ------------------------------------------------------
  const secDir = path.join(root, "secrets-state");
  fs.mkdirSync(secDir, { recursive: true });
  const secFile = path.join(secDir, "secrets.json");
  write(secFile, {
    version: 1,
    secrets: {
      "slack.appToken": { value: FIXTURE.storeAppToken, setAt: "2026-10-01T00:00:00.000Z", source: "import" },
      "linear.apiKey": { value: FIXTURE.storeLinear, setAt: "2026-10-02T00:00:00.000Z", source: "connect" },
      "google.refreshToken": {
        value: FIXTURE.storeRefresh, email: FIXTURE.email, scope: FIXTURE.scope, setAt: "2026-10-03T00:00:00.000Z", source: "import",
      },
    },
    imported: { at: "2026-10-01T00:00:00.000Z", from: ["/fictional/.env.local"], keys: ["slack.appToken", "google.refreshToken"] },
  });
  // gmail-oauth.json still holds the stored refresh token: match=yes.
  write(path.join(secDir, "gmail-oauth.json"), { version: 1, refreshToken: FIXTURE.storeRefresh, email: FIXTURE.email, scope: FIXTURE.scope });
  const envFile = path.join(root, "secrets-cli.env");
  write(envFile, [
    `LINEAR_API_KEY=${FIXTURE.fileLinear}`,
    `SLACK_API_TOKEN="${FIXTURE.fileUserToken}"`,
    "GMAIL_OAUTH_CLIENT_ID=",
    `SLACK_RELAY_URL=${FIXTURE.fileRelayUrl}`,
    "",
  ].join("\n"));
  const SHELL = { SCRIPTORIUM_ENV_FILES: envFile, SLACK_RELAY_URL: FIXTURE.envRelayUrl, ANTHROPIC_ADMIN_KEY: FIXTURE.envAdminKey };
  const secSd = ["--state-dir", secDir];
  // key: [source, store, file, env, setAt, stored, match] for the primary.
  // linear.apiKey's stored copy differs from the env file's (match=no).
  const EXPECT_STATUS = {
    "slack.appToken": ["store", "yes", "no", "no", "2026-10-01T00:00:00.000Z", "import", "-"],
    "slack.relayToken": ["none", "no", "no", "no", "-", "-", "-"],
    "slack.relayUrl": ["process", "no", "yes", "yes", "-", "-", "-"],
    "slack.userToken": ["file", "no", "yes", "no", "-", "-", "-"],
    "linear.apiKey": ["file", "yes", "yes", "no", "2026-10-02T00:00:00.000Z", "connect", "no"],
    "google.clientId": ["suppressed", "no", "no", "no", "-", "-", "-"],
    "google.clientSecret": ["none", "no", "no", "no", "-", "-", "-"],
    "anthropic.adminKey": ["process", "no", "no", "yes", "-", "-", "-"],
    "anthropic.costWorkspaceId": ["none", "no", "no", "no", "-", "-", "-"],
    "google.refreshToken": ["store", "yes", "no", "no", "2026-10-03T00:00:00.000Z", "import", "yes"],
  };
  const secPristine = snapshot(secDir);
  const envBytes = fs.readFileSync(envFile);
  const statusLine = /^([\w.]+) source=(\S+) store=(yes|no) file=(yes|no) env=(yes|no) setAt=(\S+) stored=(\S+) match=(yes|no|-)$/;
  const parseStatus = (out) => {
    const lines = {};
    for (const line of out.split("\n")) {
      const m = statusLine.exec(line);
      if (m) lines[m[1]] = m.slice(2);
    }
    return lines;
  };

  const text = runSecrets(["status", ...secSd], SHELL);
  const lines = parseStatus(text.out);
  check("secrets.mjs status exits 0 and opens with secrets.json's status (ok)",
    text.code === 0 && text.out.startsWith("secrets.json: ok\n"), `exit ${text.code} ${text.err.trim()}`);
  check("status: one line per credential, every key with source, store=, file=, env=, setAt, stored= and match=, in order",
    Object.keys(lines).join(",") === Object.keys(EXPECT_STATUS).join(","), Object.keys(lines).join(","));
  for (const [key, want] of Object.entries(EXPECT_STATUS)) {
    const got = lines[key] || [];
    check(`status: ${key} source=${want[0]} store=${want[1]} file=${want[2]} env=${want[3]} setAt=${want[4]} stored=${want[5]} match=${want[6]}`,
      got.join(" ") === want.join(" "), got.join(" ") || "(no line)");
  }
  check("status names the file it read and the env files", text.out.includes(secFile) && text.out.includes(envFile));

  const json = runSecrets(["status", "--json", ...secSd], SHELL);
  const jsonKeys = json.json?.keys || [];
  const yn = (flag) => (flag ? "yes" : "no");
  check("status --json parses: {file, status, keys} and agrees with the text, line for line",
    json.code === 0 && json.json?.file === secFile && json.json?.status === "ok" && json.json?.mode === "primary" &&
      jsonKeys.length === Object.keys(EXPECT_STATUS).length &&
      jsonKeys.every((k) =>
        [k.source, yn(k.store), yn(k.file), yn(k.env), k.setAt ?? "-", k.storedSource ?? "-", k.match == null ? "-" : yn(k.match)].join(" ") ===
          EXPECT_STATUS[k.key]?.join(" ")),
    `exit ${json.code} ${json.err.trim()}`);
  check("status --json carries no value field", jsonKeys.every((k) => !Object.hasOwn(k, "value")));

  const dev = runSecrets(["status", "--mode", "dev", "--json", ...secSd], SHELL);
  const devKey = (key) => dev.json?.keys?.find((k) => k.key === key) || {};
  check("status --mode dev: the env files count for nothing (linear.apiKey from the store, slack.userToken none), file= still says they are set",
    dev.code === 0 && dev.json?.mode === "dev" && devKey("linear.apiKey").source === "store" && devKey("slack.userToken").source === "none" &&
      devKey("slack.userToken").file === true && devKey("google.clientId").source === "none" && devKey("slack.relayUrl").source === "process",
    `exit ${dev.code} linear=${devKey("linear.apiKey").source} user=${devKey("slack.userToken").source}`);

  const viaEnv = runSecrets(["status", "--json"], { ...SHELL, SCRIPTORIUM_STATE_DIR: secDir });
  check("status: SCRIPTORIUM_STATE_DIR from the shell picks the state dir",
    viaEnv.code === 0 && viaEnv.json?.file === secFile && viaEnv.json?.stateDirSource === "SCRIPTORIUM_STATE_DIR", `exit ${viaEnv.code}`);
  // config.js's default state dir (read-only): imported only after this CLI
  // captured the shell's env and env-file list, which the import clears.
  const viaConfig = runSecrets(["status", "--json"], SHELL);
  const configKey = (key) => viaConfig.json?.keys?.find((k) => k.key === key) || {};
  check("status: with no state dir named, config.js resolves it, and the shell's env and env files still count",
    viaConfig.code === 0 && /^config\.js \(/.test(viaConfig.json?.stateDirSource || "") && path.isAbsolute(viaConfig.json?.file || "") &&
      path.basename(viaConfig.json.file) === "secrets.json" && configKey("anthropic.adminKey").env === true &&
      configKey("slack.userToken").file === true && JSON.stringify(viaConfig.json?.envFiles) === JSON.stringify([envFile]),
    `exit ${viaConfig.code} ${viaConfig.json?.stateDirSource || viaConfig.err.trim().split("\n")[0]}`);
  check("status writes nothing (the state dir and the env file are byte-identical)",
    snapshot(secDir) === secPristine && fs.readFileSync(envFile).equals(envBytes));

  const missingDir = path.join(root, "secrets-missing");
  fs.mkdirSync(missingDir, { recursive: true });
  const missing = runSecrets(["status", "--state-dir", missingDir], SHELL);
  const missingLines = parseStatus(missing.out);
  check("status: no secrets.json reads as missing; the env layers still answer",
    missing.code === 0 && missing.out.startsWith("secrets.json: missing\n") && missingLines["linear.apiKey"]?.slice(0, 2).join(" ") === "file no" &&
      missingLines["slack.appToken"]?.[0] === "none", `exit ${missing.code} ${missing.err.trim()}`);
  check("status on a missing secrets.json writes nothing (no import, no file, no dir)", fs.readdirSync(missingDir).length === 0,
    fs.readdirSync(missingDir).join(","));

  // ---- secrets.mjs set / unset (2.6b) ------------------------------------------
  // Every case names its env files (none.env does not exist), so the CLI never
  // falls back to the checkout's .env.local.
  const NO_ENV = { SCRIPTORIUM_ENV_FILES: path.join(root, "none.env") };
  const setDir = path.join(root, "secrets-set");
  fs.mkdirSync(setDir, { recursive: true });
  const setFile = path.join(setDir, "secrets.json");
  const setSd = ["--state-dir", setDir];
  const storedDoc = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const entryOf = (file, key) => storedDoc(file)?.secrets?.[key] ?? null;
  const modeOf = (file) => fs.statSync(file).mode & 0o777;
  const only = (dir, names) => fs.readdirSync(dir).sort().join(",") === [...names].sort().join(",");

  const first = runSecrets(["set", "linear.apiKey", ...setSd], NO_ENV, { input: `${FIXTURE.setLinear}\n` });
  const firstEntry = entryOf(setFile, "linear.apiKey");
  check("secrets.mjs set: stdin's value (its trailing newline stripped) stored with source cli and a setAt, the file at 0600",
    first.code === 0 && first.out === "set linear.apiKey (secrets.json)\n" && firstEntry?.value === FIXTURE.setLinear &&
      firstEntry.source === "cli" && !Number.isNaN(Date.parse(firstEntry.setAt)) && storedDoc(setFile)?.version === 1 &&
      modeOf(setFile) === 0o600,
    `exit ${first.code} ${first.err.trim()}`);
  check("set leaves no lock or temp file beside secrets.json", only(setDir, ["secrets.json"]), fs.readdirSync(setDir).join(","));

  const crlf = runSecrets(["set", "slack.appToken", ...setSd], NO_ENV, { input: `${FIXTURE.setAppToken}\r\n` });
  check("set: a trailing CRLF is stripped too, and the other stored key is kept",
    crlf.code === 0 && entryOf(setFile, "slack.appToken")?.value === FIXTURE.setAppToken &&
      entryOf(setFile, "linear.apiKey")?.value === FIXTURE.setLinear,
    `exit ${crlf.code} ${crlf.err.trim()}`);

  const beforeRefusals = snapshot(setDir);
  for (const [input, label] of [
    [`${FIXTURE.badValue}\n\n`, "two trailing newlines (only one is stripped)"],
    [`${FIXTURE.badValue}\rmore\n`, "an embedded CR"],
    ["", "an empty stdin"],
    [" \n", "a blank value"],
  ]) {
    const refused = runSecrets(["set", "linear.apiKey", ...setSd], NO_ENV, { input });
    check(`set refuses ${label}: exit 2 naming the key, nothing written`,
      refused.code === 2 && refused.err.includes("linear.apiKey") && snapshot(setDir) === beforeRefusals,
      `exit ${refused.code} ${refused.err.trim()}`);
  }
  const google = runSecrets(["set", "google.refreshToken", ...setSd], NO_ENV, { input: `${FIXTURE.badValue}\n` });
  check("set google.refreshToken is refused (exit 2: reconnect Google instead), nothing written",
    google.code === 2 && /reconnect Google/.test(google.err) && snapshot(setDir) === beforeRefusals, `exit ${google.code} ${google.err.trim()}`);

  const shellUser = { ...NO_ENV, SLACK_API_TOKEN: FIXTURE.envUserToken };
  const overShell = runSecrets(["set", "slack.userToken", ...setSd], shellUser, { input: `${FIXTURE.setUserToken}\n` });
  check("set refuses (exit 3) while this shell's env sets a different value: it names SLACK_API_TOKEN, nothing written",
    overShell.code === 3 && overShell.err.includes("SLACK_API_TOKEN") && overShell.err.includes("this shell's env") &&
      snapshot(setDir) === beforeRefusals,
    `exit ${overShell.code} ${overShell.err.trim()}`);
  const overFile = runSecrets(["set", "linear.apiKey", ...setSd], { SCRIPTORIUM_ENV_FILES: envFile }, { input: `${FIXTURE.setLinearAgain}\n` });
  check("set refuses (exit 3) while an env file sets a different value: it names LINEAR_API_KEY and that file, nothing written",
    overFile.code === 3 && overFile.err.includes("LINEAR_API_KEY") && overFile.err.includes(envFile) && snapshot(setDir) === beforeRefusals,
    `exit ${overFile.code} ${overFile.err.trim()}`);
  const sameShell = runSecrets(["set", "slack.userToken", ...setSd], shellUser, { input: `${FIXTURE.envUserToken}\n` });
  check("set of the value this shell's env already holds is no conflict: stored",
    sameShell.code === 0 && entryOf(setFile, "slack.userToken")?.value === FIXTURE.envUserToken, `exit ${sameShell.code} ${sameShell.err.trim()}`);
  const blankShell = runSecrets(["set", "linear.apiKey", ...setSd], { SCRIPTORIUM_ENV_FILES: envFile, LINEAR_API_KEY: "" },
    { input: `${FIXTURE.setLinearAgain}\n` });
  check("set under a blank shell line (it hides the env file's line, as for the server) is no conflict: stored",
    blankShell.code === 0 && entryOf(setFile, "linear.apiKey")?.value === FIXTURE.setLinearAgain, `exit ${blankShell.code} ${blankShell.err.trim()}`);
  check("set never touches an env file", fs.readFileSync(envFile).equals(envBytes));

  const lockPath = `${setFile}.lock`;
  write(lockPath, "not a lock record");
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  const stale = runSecrets(["set", "anthropic.adminKey", ...setSd], NO_ENV, { input: `${FIXTURE.setAdminKey}\n` });
  check("set replaces a stale lock (unreadable, a minute old), says so on stderr and leaves none behind",
    stale.code === 0 && /\[secrets\] replaced a stale secrets\.json\.lock/.test(stale.err) &&
      entryOf(setFile, "anthropic.adminKey")?.value === FIXTURE.setAdminKey && only(setDir, ["secrets.json"]),
    `exit ${stale.code} ${stale.err.trim()}`);
  fs.mkdirSync(lockPath);
  const beforeLockDir = snapshot(setDir);
  const lockDir = runSecrets(["set", "anthropic.adminKey", ...setSd], NO_ENV, { input: `${FIXTURE.setLinear}\n` });
  check("set with a lock that is not a file: exit 1 naming the lock, nothing written",
    lockDir.code === 1 && lockDir.err.includes("secrets.json.lock") && snapshot(setDir) === beforeLockDir &&
      entryOf(setFile, "anthropic.adminKey")?.value === FIXTURE.setAdminKey,
    `exit ${lockDir.code} ${lockDir.err.trim()}`);
  fs.rmdirSync(lockPath);

  for (const [name, content, label] of [
    ["secrets-newer", JSON.stringify({ version: 2, secrets: {} }), "a newer secrets.json"],
    ["secrets-corrupt", "{\"version\":1,\"secrets\":", "a corrupt secrets.json"],
  ]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, "secrets.json"), content);
    const before = snapshot(dir);
    const refused = runSecrets(["set", "linear.apiKey", "--state-dir", dir], NO_ENV, { input: `${FIXTURE.setLinear}\n` });
    check(`set refuses ${label}: exit 1, the file byte-identical, no lock left`,
      refused.code === 1 && snapshot(dir) === before && only(dir, ["secrets.json"]), `exit ${refused.code} ${refused.err.trim()}`);
  }
  // A primary state dir the one-time import has not reached (no secrets.json;
  // an env file credential and gmail-oauth.json's token to copy): set and
  // unset exit 1 and write nothing, since a file made now would stop the
  // import for good. The CLI refuses the import under its TMPDIR (cliTmp) and
  // /tmp, so a probe temp dir under /tmp cannot reach the case.
  const pendingDir = path.join(root, "secrets-pending");
  fs.mkdirSync(pendingDir, { recursive: true });
  const pendingGmail = path.join(pendingDir, "gmail-oauth.json");
  write(pendingGmail, { version: 1, refreshToken: FIXTURE.pendingRefresh, email: FIXTURE.email, scope: FIXTURE.scope });
  const pendingEnv = { SCRIPTORIUM_ENV_FILES: path.join(root, "pending.env") };
  write(pendingEnv.SCRIPTORIUM_ENV_FILES, `LINEAR_API_KEY=${FIXTURE.pendingLinear}\n`);
  const pendingSd = ["--state-dir", pendingDir];
  if (importRefusal({ stateDir: pendingDir, refuseImportUnder: [cliTmp, "/tmp"] }) === null) {
    const beforePending = snapshot(pendingDir);
    const pendingSet = runSecrets(["set", "anthropic.adminKey", ...pendingSd], pendingEnv, { input: `${FIXTURE.setAdminKey}\n` });
    check("set before the one-time import (an env-file key and gmail-oauth.json's token to copy): exit 1 naming both, start the server first, nothing written",
      pendingSet.code === 1 && pendingSet.err.includes("would copy linear.apiKey, google.refreshToken") &&
        /start the server once/.test(pendingSet.err) && snapshot(pendingDir) === beforePending,
      `exit ${pendingSet.code} ${pendingSet.err.trim()}`);
    const pendingUnset = runSecrets(["unset", "linear.apiKey", ...pendingSd], pendingEnv);
    check("unset before the one-time import: exit 1 too, nothing written",
      pendingUnset.code === 1 && /start the server once/.test(pendingUnset.err) && snapshot(pendingDir) === beforePending,
      `exit ${pendingUnset.code} ${pendingUnset.err.trim()}`);
    const gmailOnly = runSecrets(["set", "anthropic.adminKey", ...pendingSd], NO_ENV, { input: `${FIXTURE.setAdminKey}\n` });
    check("set before the import with only gmail-oauth.json's token to copy: exit 1 naming google.refreshToken, nothing written",
      gmailOnly.code === 1 && gmailOnly.err.includes("would copy google.refreshToken into it") && snapshot(pendingDir) === beforePending,
      `exit ${gmailOnly.code} ${gmailOnly.err.trim()}`);
  } else {
    console.log(`  - set/unset before the one-time import: not reachable here (${root} is under /tmp, where the CLI expects no import)`);
  }
  fs.rmSync(pendingGmail);
  const nothingPending = runSecrets(["set", "anthropic.adminKey", ...pendingSd], NO_ENV, { input: `${FIXTURE.setAdminKey}\n` });
  check("set on a missing secrets.json with nothing to import: stored (the import has nothing to lose)",
    nothingPending.code === 0 && entryOf(path.join(pendingDir, "secrets.json"), "anthropic.adminKey")?.value === FIXTURE.setAdminKey,
    `exit ${nothingPending.code} ${nothingPending.err.trim()}`);

  const noDir = path.join(root, "no-such-state");
  const typo = runSecrets(["set", "linear.apiKey", "--state-dir", noDir], NO_ENV, { input: `${FIXTURE.setLinear}\n` });
  check("set into a state dir that does not exist: exit 2, the dir is not created",
    typo.code === 2 && !fs.existsSync(noDir), `exit ${typo.code} ${typo.err.trim()}`);

  const unsetMany = runSecrets(["unset", "linear.apiKey", "slack.appToken", "slack.relayToken", ...setSd], NO_ENV);
  const afterUnset = storedDoc(setFile)?.secrets || {};
  check("unset of several keys removes the stored ones in one write and keeps the rest",
    unsetMany.code === 0 && unsetMany.out === "unset linear.apiKey\nunset slack.appToken\nslack.relayToken was not stored\n" &&
      !Object.hasOwn(afterUnset, "linear.apiKey") && !Object.hasOwn(afterUnset, "slack.appToken") &&
      afterUnset["slack.userToken"]?.value === FIXTURE.envUserToken && afterUnset["anthropic.adminKey"]?.value === FIXTURE.setAdminKey &&
      only(setDir, ["secrets.json"]),
    `exit ${unsetMany.code} ${unsetMany.out.trim()} ${unsetMany.err.trim()}`);
  const statBefore = fs.statSync(setFile);
  const bytesBefore = fs.readFileSync(setFile);
  const unsetNone = runSecrets(["unset", "linear.apiKey", ...setSd], NO_ENV);
  const statAfter = fs.statSync(setFile);
  check("unset of a key that is not stored: exit 0, no write (same inode, mtime and bytes)",
    unsetNone.code === 0 && unsetNone.out === "linear.apiKey was not stored\n" && statAfter.ino === statBefore.ino &&
      statAfter.mtimeMs === statBefore.mtimeMs && fs.readFileSync(setFile).equals(bytesBefore) && only(setDir, ["secrets.json"]),
    `exit ${unsetNone.code} ${unsetNone.err.trim()}`);

  // ---- secrets.mjs set/unset --update-existing-env-line and --check (2.8) ------
  const lineDir = path.join(root, "secrets-lines");
  const lineState = path.join(lineDir, "state");
  fs.mkdirSync(lineState, { recursive: true });
  const lineSd = ["--state-dir", lineState];
  const lineFile = path.join(lineState, "secrets.json");
  // An imported-nothing file, as after the server's first boot (else the
  // pending one-time import refuses every write here).
  write(lineFile, { version: 1, secrets: {} });
  const lineEmpty = snapshot(lineState);
  const realEnv = path.join(lineDir, "real.env");
  const linkEnv = path.join(lineDir, "link.env");
  const otherEnv = path.join(lineDir, "other.env");
  const RELAY_OLD = "relay-token-state-cli-old";
  const RELAY_NEW = "relay-token-state-cli-new";
  const relayLines = (token) => `OTHER=1\r\n  SLACK_RELAY_TOKEN=${token}\r\n# SLACK_RELAY_TOKEN=commented\nSLACK_RELAY_TOKEN=${token}\nTAIL=2`;
  fs.writeFileSync(realEnv, relayLines(RELAY_OLD), { mode: 0o640 });
  fs.chmodSync(realEnv, 0o640);
  fs.symlinkSync(realEnv, linkEnv);
  VALUES.push(RELAY_OLD, RELAY_NEW);
  const lineEnv = { SCRIPTORIUM_ENV_FILES: linkEnv };
  const lineArgs = ["--update-existing-env-line", linkEnv, ...lineSd];
  const plain = runSecrets(["set", "slack.relayToken", ...lineSd], lineEnv, { input: RELAY_NEW });
  check("set without the flag still refuses (exit 3) the env file's own different line",
    plain.code === 3 && snapshot(lineState) === lineEmpty, `exit ${plain.code} ${plain.err.trim()}`);
  const checked = runSecrets(["set", "slack.relayToken", "--check", ...lineArgs], lineEnv, { input: RELAY_NEW });
  check("set --check: passes (that file's line counts as rewritten), says so and writes nothing: secrets.json and the env file as they were",
    checked.code === 0 && checked.out === "set slack.relayToken: --check passed, nothing written\n" && snapshot(lineState) === lineEmpty &&
      fs.readFileSync(realEnv, "utf8") === relayLines(RELAY_OLD), `exit ${checked.code} ${checked.err.trim()}`);
  const rewritten = runSecrets(["set", "slack.relayToken", ...lineArgs], lineEnv, { input: `${RELAY_NEW}\n` });
  check("set --update-existing-env-line: stored, then every existing line rewritten in place (CRLF, the indent dropped, the comment and the rest byte for byte)",
    rewritten.code === 0 && entryOf(lineFile, "slack.relayToken")?.value === RELAY_NEW &&
      rewritten.out === `set slack.relayToken (secrets.json)\nupdated SLACK_RELAY_TOKEN in ${linkEnv}\n` &&
      fs.readFileSync(realEnv, "utf8") === relayLines(RELAY_NEW).replace(`  SLACK_RELAY_TOKEN=${RELAY_NEW}`, `SLACK_RELAY_TOKEN=${RELAY_NEW}`),
    `exit ${rewritten.code} ${rewritten.err.trim()} ${JSON.stringify(fs.readFileSync(realEnv, "utf8"))}`);
  check("...through the symlink: still a link, the file it names at its old mode 0640, no temp file beside it",
    fs.lstatSync(linkEnv).isSymbolicLink() && modeOf(realEnv) === 0o640 && only(lineDir, ["link.env", "real.env", "state"]),
    `${modeOf(realEnv).toString(8)} ${fs.readdirSync(lineDir).join(",")}`);
  const noLine = runSecrets(["set", "slack.relayUrl", ...lineArgs], lineEnv, { input: "wss://relay-lines.example.test/relay/connect" });
  check("set of a key the file has no line for: only the store changes, no line is added",
    noLine.code === 0 && noLine.out === "set slack.relayUrl (secrets.json)\n" && !fs.readFileSync(realEnv, "utf8").includes("SLACK_RELAY_URL") &&
      entryOf(lineFile, "slack.relayUrl")?.value === "wss://relay-lines.example.test/relay/connect", `exit ${noLine.code} ${noLine.err.trim()}`);
  const noFile = runSecrets(["set", "slack.relayToken", "--update-existing-env-line", path.join(lineDir, "missing.env"), ...lineSd], lineEnv,
    { input: RELAY_NEW });
  check("set naming a file that does not exist: only the store changes, the file is not created",
    noFile.code === 0 && !fs.existsSync(path.join(lineDir, "missing.env")), `exit ${noFile.code} ${noFile.err.trim()}`);
  fs.writeFileSync(otherEnv, `SLACK_RELAY_TOKEN=${RELAY_OLD}\n`, { mode: 0o600 });
  const lineBefore = snapshot(lineState);
  const other = runSecrets(["set", "slack.relayToken", ...lineArgs], { SCRIPTORIUM_ENV_FILES: [otherEnv, linkEnv].join(path.delimiter) },
    { input: RELAY_OLD.replace("old", "third") });
  const otherCheck = runSecrets(["set", "slack.relayToken", "--check", ...lineArgs], { SCRIPTORIUM_ENV_FILES: [otherEnv, linkEnv].join(path.delimiter) },
    { input: RELAY_OLD.replace("old", "third") });
  check("set (and --check) with another env file's different line first: exit 3 naming that file, nothing written, neither file touched",
    other.code === 3 && other.err.includes(otherEnv) && otherCheck.code === 3 && snapshot(lineState) === lineBefore &&
      fs.readFileSync(realEnv, "utf8").includes(`SLACK_RELAY_TOKEN=${RELAY_NEW}\n`), `exit ${other.code}/${otherCheck.code} ${other.err.trim()}`);
  fs.rmSync(otherEnv);
  const unsetBefore = snapshot(lineState);
  const unsetChecked = runSecrets(["unset", "slack.relayToken", "slack.relayUrl", "--check", ...lineArgs], lineEnv);
  check("unset --check: passes, says so and writes nothing: secrets.json and the env file as they were",
    unsetChecked.code === 0 && unsetChecked.out === "unset slack.relayToken slack.relayUrl: --check passed, nothing written\n" &&
      snapshot(lineState) === unsetBefore && fs.readFileSync(realEnv, "utf8").includes(`SLACK_RELAY_TOKEN=${RELAY_NEW}\n`),
    `exit ${unsetChecked.code} ${unsetChecked.err.trim()}`);
  const newerState = path.join(root, "secrets-lines-newer");
  fs.mkdirSync(newerState, { recursive: true });
  write(path.join(newerState, "secrets.json"), { version: 99, secrets: {} });
  const newerBefore = snapshot(newerState);
  const unsetNewer = runSecrets(["unset", "slack.relayToken", "--check", "--state-dir", newerState], NO_ENV);
  check("unset --check of a newer secrets.json: exit 1 as unset would, nothing written",
    unsetNewer.code === 1 && /newer version/.test(unsetNewer.err) && snapshot(newerState) === newerBefore,
    `exit ${unsetNewer.code} ${unsetNewer.err.trim()}`);
  const removed = runSecrets(["unset", "slack.relayToken", "slack.relayUrl", ...lineArgs], lineEnv);
  check("unset --update-existing-env-line: unset both, then the key's lines removed (the comment and the rest kept)",
    removed.code === 0 && removed.out === `unset slack.relayToken\nunset slack.relayUrl\nremoved SLACK_RELAY_TOKEN from ${linkEnv}\n` &&
      fs.readFileSync(realEnv, "utf8") === "OTHER=1\r\n# SLACK_RELAY_TOKEN=commented\nTAIL=2" && modeOf(realEnv) === 0o640 &&
      entryOf(lineFile, "slack.relayToken") === null, `exit ${removed.code} ${removed.out.trim()} ${removed.err.trim()}`);
  const checkUsage = runSecrets(["get", "slack.relayUrl", "--field", "host", "--check", ...lineSd], NO_ENV);
  const flagGet = runSecrets(["get", "slack.relayUrl", "--field", "host", "--update-existing-env-line", linkEnv, ...lineSd], NO_ENV);
  check("--check and --update-existing-env-line are set's and unset's only: usage errors (exit 2) elsewhere",
    checkUsage.code === 2 && /--check does not apply to get/.test(checkUsage.err) && flagGet.code === 2 &&
      /--update-existing-env-line does not apply to get/.test(flagGet.err), `${checkUsage.code} ${flagGet.code}`);

  // ---- secrets.mjs get (2.6b) ----------------------------------------------------
  const getDir = path.join(root, "secrets-get");
  fs.mkdirSync(getDir, { recursive: true });
  const GET_EMAIL = "grace@example.test";
  write(path.join(getDir, "secrets.json"), {
    version: 1,
    secrets: {
      "linear.apiKey": { value: FIXTURE.getLinear, setAt: "2026-10-01T00:00:00.000Z", source: "cli" },
      "slack.relayUrl": { value: FIXTURE.getRelayUrl, setAt: "2026-10-01T00:00:00.000Z", source: "import" },
      "google.refreshToken": { value: FIXTURE.getRefresh, email: GET_EMAIL, scope: FIXTURE.scope, setAt: "2026-10-01T00:00:00.000Z", source: "connect" },
      "anthropic.adminKey": { value: "", setAt: "2026-10-01T00:00:00.000Z", source: "cli" },
    },
  });
  const getSd = ["--state-dir", getDir];
  const getPristine = snapshot(getDir);
  const host = runSecrets(["get", "slack.relayUrl", "--field", "host", ...getSd], NO_ENV);
  check("get slack.relayUrl --field host prints the host alone (no path, no query)",
    host.code === 0 && host.out === "relay-get.example.test:8443\n" && host.err === "", `exit ${host.code} ${host.err.trim()}`);
  const email = runSecrets(["get", "google.refreshToken", "--field", "email", ...getSd], NO_ENV);
  check("get google.refreshToken --field email prints the stored email alone",
    email.code === 0 && email.out === `${GET_EMAIL}\n` && email.err === "", `exit ${email.code} ${email.err.trim()}`);
  const toFd = runSecrets(["get", "linear.apiKey", "--stdout-fd", "3", ...getSd], NO_ENV, { fd3: true });
  check("get --stdout-fd 3 writes the stored value, exactly and with no newline, to fd 3 and nothing to stdout or stderr",
    toFd.code === 0 && toFd.fd3 === FIXTURE.getLinear && toFd.out === "" && toFd.err === "", `exit ${toFd.code} ${toFd.err.trim()}`);
  const shellGet = runSecrets(["get", "linear.apiKey", "--stdout-fd", "3", ...getSd],
    { SCRIPTORIUM_ENV_FILES: envFile, LINEAR_API_KEY: FIXTURE.getShellLinear }, { fd3: true });
  check("get reads the stored entry, never the env layers (a shell value and an env file line do not answer)",
    shellGet.code === 0 && shellGet.fd3 === FIXTURE.getLinear, `exit ${shellGet.code} ${shellGet.err.trim()}`);
  const relayFd = runSecrets(["get", "slack.relayUrl", "--stdout-fd", "3", ...getSd], NO_ENV, { fd3: true });
  check("get --stdout-fd reads the stored relay URL too",
    relayFd.code === 0 && relayFd.fd3 === FIXTURE.getRelayUrl && relayFd.out === "", `exit ${relayFd.code} ${relayFd.err.trim()}`);
  const notStored = runSecrets(["get", "anthropic.adminKey", "--stdout-fd", "3", ...getSd], NO_ENV, { fd3: true });
  check("get of a key not stored (a blank entry counts as none): exit 1, nothing on fd 3",
    notStored.code === 1 && /anthropic\.adminKey is not stored/.test(notStored.err) && notStored.fd3 === "" && notStored.out === "",
    `exit ${notStored.code} ${notStored.err.trim()}`);
  const corruptGet = runSecrets(["get", "linear.apiKey", "--stdout-fd", "3", "--state-dir", path.join(root, "secrets-corrupt")], NO_ENV, { fd3: true });
  check("get on a corrupt secrets.json: exit 1, nothing on fd 3", corruptGet.code === 1 && corruptGet.fd3 === "", `exit ${corruptGet.code}`);
  check("get writes nothing", snapshot(getDir) === getPristine);

  // ---- secrets.mjs export-env (2.6b) ---------------------------------------------
  const exportDir = path.join(root, "secrets-export");
  fs.mkdirSync(exportDir, { recursive: true });
  const exportStored = {
    "linear.apiKey": FIXTURE.exportLinear,
    "slack.appToken": FIXTURE.exportAppToken,
    "slack.relayUrl": FIXTURE.exportRelayUrl,
  };
  write(path.join(exportDir, "secrets.json"), {
    version: 1,
    secrets: {
      ...Object.fromEntries(Object.entries(exportStored).map(([key, value]) => [key, { value, setAt: "2026-10-01T00:00:00.000Z", source: "import" }])),
      "slack.userToken": { value: "   ", setAt: "2026-10-01T00:00:00.000Z", source: "cli" },
      "google.refreshToken": { value: FIXTURE.exportRefresh, email: GET_EMAIL, scope: FIXTURE.scope, setAt: "2026-10-01T00:00:00.000Z", source: "connect" },
    },
  });
  const exportSd = ["--state-dir", exportDir];
  const exportPristine = snapshot(exportDir);
  const outDir = path.join(root, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, ".env.secrets-export.local");
  const wantRows = credentialRows(SCHEMA).filter((row) => Object.hasOwn(exportStored, row.key));
  const exported = runSecrets(["export-env", target, ...exportSd], NO_ENV);
  const exportText = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  const parsed = parseEnvText(exportText);
  check("export-env prints the names written, in schema order, and notes the skipped google.refreshToken",
    exported.code === 0 && exported.out === wantRows.map((row) => `exported ${row.env}\n`).join("") &&
      /google\.refreshToken has no env name/.test(exported.err),
    `exit ${exported.code} ${exported.out.trim()} ${exported.err.trim()}`);
  check("export-env's file is 0600 and parses back (config/load.js parseEnvText) to exactly the stored values under their canonical names",
    fs.existsSync(target) && modeOf(target) === 0o600 && parsed.length === wantRows.length &&
      parsed.every(([name, value], i) => name === wantRows[i].env && value === exportStored[wantRows[i].key]),
    parsed.map(([name]) => name).join(","));
  check("export-env skips google.refreshToken and a blank entry", !exportText.includes(FIXTURE.exportRefresh) && !/SLACK_API_TOKEN/.test(exportText));
  const exportBytes = fs.readFileSync(target);
  const again = runSecrets(["export-env", target, ...exportSd], NO_ENV);
  check("export-env never overwrites: an existing file exits 1 and keeps its bytes",
    again.code === 1 && /exists/.test(again.err) && fs.readFileSync(target).equals(exportBytes), `exit ${again.code} ${again.err.trim()}`);
  const plainName = path.join(outDir, "secrets-export.env");
  const unwalled = runSecrets(["export-env", plainName, ...exportSd], NO_ENV);
  check("export-env refuses a name the file wall does not deny (not .env.<name>.local): exit 2 suggesting one, nothing created",
    unwalled.code === 2 && unwalled.err.includes(".env.secrets-export.local") && !fs.existsSync(plainName),
    `exit ${unwalled.code} ${unwalled.err.trim()}`);
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // The CLI keeps its own copy of the file wall's pattern; a drift would let
  // export-env write a name the wall serves.
  const dotenvPattern = (file) => fs.readFileSync(path.join(REPO, file), "utf8").match(/^const PROJECT_DOTENV = (\/.+\/);$/m)?.[1];
  check("secrets.mjs's PROJECT_DOTENV is server.js's file-wall pattern, byte for byte",
    dotenvPattern("scripts/secrets.mjs") !== undefined && dotenvPattern("scripts/secrets.mjs") === dotenvPattern("server.js"),
    `${dotenvPattern("scripts/secrets.mjs")} vs ${dotenvPattern("server.js")}`);
  const inCheckout = path.join(REPO, `.env.rv-state-cli-export-${process.pid}.local`);
  const checkoutLink = path.join(root, "checkout-link");
  fs.symlinkSync(REPO, checkoutLink);
  const viaLink = path.join(checkoutLink, path.basename(inCheckout));
  try {
    const inside = runSecrets(["export-env", inCheckout, ...exportSd], NO_ENV);
    check("export-env refuses a file inside the checkout (exit 2), nothing created",
      inside.code === 2 && /inside this checkout/.test(inside.err) && !fs.existsSync(inCheckout), `exit ${inside.code} ${inside.err.trim()}`);
    const linked = runSecrets(["export-env", viaLink, ...exportSd], NO_ENV);
    check("export-env refuses a path that reaches the checkout through a symlinked dir (exit 2), nothing created",
      linked.code === 2 && !fs.existsSync(inCheckout), `exit ${linked.code} ${linked.err.trim()}`);
    // The checkout in another letter case: the same dir on a case-insensitive
    // volume (macOS's default), which only the on-disk realpath recognizes.
    const swapped = path.join(path.dirname(REPO), [...path.basename(REPO)].map((c) =>
      (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join(""));
    if (swapped !== REPO && fs.existsSync(swapped)) {
      const cased = runSecrets(["export-env", path.join(swapped, path.basename(inCheckout)), ...exportSd], NO_ENV);
      check("export-env refuses the checkout spelled in another letter case (exit 2: inside this checkout), nothing created",
        cased.code === 2 && /inside this checkout/.test(cased.err) && !fs.existsSync(inCheckout), `exit ${cased.code} ${cased.err.trim()}`);
    } else {
      console.log("  - export-env in another letter case: not reachable here (a case-sensitive volume)");
    }
  } finally {
    fs.rmSync(inCheckout, { force: true });
  }
  // Any git work tree, not only this checkout: the root checkout or a sibling
  // worktree could commit it too.
  const otherRepo = path.join(root, "other-repo");
  fs.mkdirSync(path.join(otherRepo, "sub"), { recursive: true });
  const gitInit = spawnSync("git", ["init", "-q", otherRepo], { encoding: "utf8", timeout: 30_000 });
  const inRepo = path.join(otherRepo, "sub", ".env.secrets-export.local");
  const repoRefused = runSecrets(["export-env", inRepo, ...exportSd], NO_ENV);
  check("export-env refuses a path inside another git work tree (exit 2 naming it), nothing created",
    gitInit.status === 0 && repoRefused.code === 2 && /inside the git work tree/.test(repoRefused.err) && !fs.existsSync(inRepo),
    `git init ${gitInit.status}; exit ${repoRefused.code} ${repoRefused.err.trim()}`);
  check("export-env writes nothing in the state dir", snapshot(exportDir) === exportPristine);

  const secretsUsage = [
    [[], {}, "no command"],
    [["frobnicate", ...secSd], {}, "an unknown command"],
    [["set", ...secSd], {}, "set without a key"],
    [["set", "nope.key", ...secSd], {}, "set of an unknown key"],
    [["set", "LINEAR_API_KEY", ...secSd], {}, "set of an env name, not a key"],
    [["set", "linear.apiKey", "slack.appToken", ...secSd], {}, "set of two keys"],
    [["set", "linear.apiKey", "--json", ...secSd], {}, "--json on set"],
    [["set", "linear.apiKey", "--mode", "dev", ...secSd], {}, "--mode on set (it is built for the primary)"],
    [["set", "linear.apiKey", "--field", "host", ...secSd], {}, "--field on set"],
    [["unset", ...secSd], {}, "unset without a key"],
    [["unset", "linear.apiKey", "nope.key", ...secSd], {}, "unset with an unknown key among them"],
    [["get", "linear.apiKey", ...secSd], {}, "get without --field or --stdout-fd"],
    [["get", "slack.relayUrl", "--field", "host", "--stdout-fd", "3", ...secSd], {}, "get with both --field and --stdout-fd"],
    [["get", "--stdout-fd", "3", ...secSd], {}, "get without a key"],
    [["get", "linear.apiKey", "--field", "host", ...secSd], {}, "--field host on a key that is not slack.relayUrl"],
    [["get", "linear.apiKey", "--field", "email", ...secSd], {}, "--field email on a key that is not google.refreshToken"],
    [["get", "slack.relayUrl", "--field", "query", ...secSd], {}, "an unknown --field"],
    [["get", "linear.apiKey", "--stdout-fd", "1", ...secSd], {}, "--stdout-fd 1 (stdout)"],
    [["get", "linear.apiKey", "--stdout-fd", "2", ...secSd], {}, "--stdout-fd 2 (stderr)"],
    [["get", "linear.apiKey", "--stdout-fd", "three", ...secSd], {}, "a --stdout-fd that is not a number"],
    [["export-env", ...secSd], {}, "export-env without a file"],
    [["export-env", path.join(root, "a.env"), path.join(root, "b.env"), ...secSd], {}, "export-env with two files"],
    [["status", "--field", "host", ...secSd], {}, "--field on status"],
    [["status", "--stdout-fd", "3", ...secSd], {}, "--stdout-fd on status"],
    [["toString", ...secSd], {}, "a command named like an Object.prototype member"],
    [["status", "--bogus", ...secSd], {}, "an unknown option"],
    [["status", "--json=1", ...secSd], {}, "a value on a boolean flag"],
    [["status", "--mode", "live", ...secSd], {}, "a --mode that is not primary, dev or probe"],
    [["status", "--state-dir"], {}, "a flag without its value"],
    [["status", "extra", ...secSd], {}, "a stray argument"],
    [["status"], { SCRIPTORIUM_STATE_DIR: secDir, REPORT_VIEWER_STATE_DIR: root }, "two different state-dir spellings"],
    [["status", ...secSd], { SCRIPTORIUM_ENV_FILES: envFile, REPORT_VIEWER_ENV_FILES: path.join(root, "other.env") }, "two different env-file lists"],
  ];
  const beforeSecretsUsage = snapshot(secDir);
  for (const [args, env, label] of secretsUsage) {
    const result = runSecrets(args, env);
    check(`secrets.mjs usage error, exit 2: ${label}`, result.code === 2 && /usage: node scripts\/secrets\.mjs/.test(result.err), `exit ${result.code}`);
  }
  check("secrets.mjs usage errors write nothing", snapshot(secDir) === beforeSecretsUsage);
  check("no fixture value in any secrets.mjs or state.mjs output (stdout and stderr)", leaked() === 0, `${leaked()} value(s) printed`);
}

// ---- settings (phase 2 increment 2.9a) -----------------------------------------
// scripts/settings.mjs on temp state dirs; its running-server paths against a
// fake server in a child process (the CLI runs under spawnSync, which blocks
// this process's event loop), whose argv names server.js so instance-lock.js
// judges its server.lock live.
async function settingsCases() {
  const MARK = "stcli7k2";
  const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
  const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
  const FIXTURE = {
    fileUserToken: `xoxp-fake-${MARK}-file-user`,
    fileClientId: `client-${MARK}.apps.example.test`,
    fileClientSecret: `GOCSPX-fake-${MARK}`,
    storeRefresh: `1//fake-${MARK}-refresh`,
    token: createHash("sha256").update(`fake-token-${MARK}`).digest("hex"),
    otherToken: createHash("sha256").update(`fake-other-token-${MARK}`).digest("hex"),
    noneToken: createHash("sha256").update(`fake-none-token-${MARK}`).digest("hex"),
  };
  const VALUES = Object.values(FIXTURE);
  const outputs = [];
  const ROWS = settingsRows(SCHEMA);
  const KEYS = ROWS.map((row) => row.key);
  const runSettings = (args, env = {}, options = {}) => {
    const result = run(args, env, SETTINGS_CLI, options);
    outputs.push(result.out, result.err);
    return result;
  };
  // The CLI and config.js on exactly `env` (nothing from this shell), for the
  // parity checks.
  const exact = (args, env, input) => {
    const result = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 30_000, ...(input ? { input } : {}) });
    outputs.push(result.stdout || "", result.stderr || "");
    return { code: result.status, out: result.stdout || "", err: result.stderr || "" };
  };
  const leaked = () => VALUES.filter((v) => outputs.some((o) => o.includes(v))).length;
  const readDoc = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const modeOf = (file) => fs.statSync(file).mode & 0o777;
  const only = (dir, names) => fs.readdirSync(dir).sort().join(",") === [...names].sort().join(",");
  const stamp = (file) => {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.mtimeMs}:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
  };
  // preview's row lines: key -> [value-json, rule], in output order.
  const previewRows = (out) => {
    const rows = new Map();
    for (const line of out.split("\n")) {
      const m = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m && KEYS.includes(m[1])) rows.set(m[1], [m[2], m[3]]);
    }
    return rows;
  };
  const NONE_ENV = path.join(root, "settings-none.env");

  // ---- settings.mjs preview ------------------------------------------------------
  const pvDir = path.join(root, "settings-preview");
  fs.mkdirSync(pvDir, { recursive: true });
  write(path.join(pvDir, "secrets.json"), {
    version: 1,
    secrets: {
      "google.refreshToken": {
        value: FIXTURE.storeRefresh, email: "ada@example.test", scope: `${GMAIL_SCOPE} ${GCAL_SCOPE}`,
        setAt: "2026-10-01T00:00:00.000Z", source: "connect",
      },
    },
  });
  const pvEnv = path.join(root, "settings-preview.env");
  write(pvEnv, [
    "SCRIPTORIUM_PR_REVIEWS=1",
    "REPORT_VIEWER_TASKS=0",
    "SCRIPTORIUM_SLEEP_INHIBITOR=1",
    `SLACK_API_TOKEN=${FIXTURE.fileUserToken}`,
    `GMAIL_OAUTH_CLIENT_ID=${FIXTURE.fileClientId}`,
    `GMAIL_OAUTH_CLIENT_SECRET=${FIXTURE.fileClientSecret}`,
    "",
  ].join("\n"));
  // The process layer: this shell's env, exactly (no --state-dir: the env's).
  const pvShell = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: path.join(root, "settings-home"),
    TMPDIR: cliTmp,
    SCRIPTORIUM_MODE: "primary",
    SCRIPTORIUM_STATE_DIR: pvDir,
    SCRIPTORIUM_ENV_FILES: pvEnv,
    SCRIPTORIUM_WINDOW_DESCRIPTIONS: "1",
    REPORTS_DIR: "/fictional/reports",
  };
  const pvEnvBytes = fs.readFileSync(pvEnv);
  let pvBefore = snapshot(pvDir);
  // config.js's own creation on the same env: SETTINGS.current() is the
  // provisional creation while settings.json is missing (nothing written).
  const configUrl = new URL("../config.js", import.meta.url).href;
  const configChild = (env = pvShell) => {
    const script = [
      `const c = await import(${JSON.stringify(configUrl)});`,
      "process.stdout.write(JSON.stringify({ creation: c.SETTINGS.current(), configured: Object.fromEntries(",
      "  [\"slack\", \"linear\", \"gmail\", \"gcal\"].map((id) => [id, c.integrationConfigured(id)])) }));",
    ].join("\n");
    const result = exact(["--input-type=module"], env, script);
    try {
      return JSON.parse(result.out);
    } catch {
      return { error: result.err.trim().split("\n").slice(-2).join(" ") };
    }
  };
  const valueOf = (doc, key) => JSON.stringify(key.split(".").reduce((node, part) => node?.[part], doc) ?? null);
  const parity = (rows, child) =>
    !child.error && KEYS.every((key) => rows.get(key)?.[0] === valueOf(child.creation, key)) &&
      ["slack", "linear", "gmail", "gcal"].every((id) => rows.get(`integrations.${id}.enabled`)?.[0] === String(child.configured?.[id]));

  const first = exact([SETTINGS_CLI, "preview"], pvShell);
  const firstRows = previewRows(first.out);
  check("settings.mjs preview (first-run) exits 0 with one line per settings row, in schema order",
    first.code === 0 && [...firstRows.keys()].join(",") === KEYS.join(","), `exit ${first.code} ${first.err.trim()}`);
  const want = (rows, key, value, rule) => {
    const got = rows.get(key) || [];
    return got[0] === value && (rule instanceof RegExp ? rule.test(got[1] || "") : got[1] === rule);
  };
  const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  check("preview first-run: each default, naming the env line that still overrides it (file with its env file, process)",
    want(firstRows, "integrations.prReviews.enabled", "false", `default; file SCRIPTORIUM_PR_REVIEWS (${pvEnv}) overrides it`) &&
      want(firstRows, "integrations.windowDescriptions.enabled", "false", "default; process SCRIPTORIUM_WINDOW_DESCRIPTIONS overrides it") &&
      want(firstRows, "paths.reportsDir", "null", "default; process REPORTS_DIR overrides it") &&
      want(firstRows, "host.sleepInhibitor", "\"off\"", new RegExp(`^default; file SCRIPTORIUM_SLEEP_INHIBITOR \\(${quote(pvEnv)}\\)`)) &&
      want(firstRows, "integrations.reportWatch.enabled", "true", "default") && want(firstRows, "agents.codexModel", "null", "default") &&
      want(firstRows, "agents.stateMode", "null", "not created (unset: the default)"),
    [...firstRows].slice(0, 3).map(([k, v]) => `${k} ${v.join(" ")}`).join(" | "));
  check("preview: the credential-backed four are configured(id) with each credential's source (an env-file Slack token, the Google pair + a stored token with the calendar scope)",
    want(firstRows, "integrations.slack.enabled", "true", "configured (slack.userToken=file)") &&
      want(firstRows, "integrations.linear.enabled", "false", "configured (linear.apiKey=none)") &&
      want(firstRows, "integrations.gmail.enabled", "true", "configured (google.clientId=file google.clientSecret=file google.refreshToken=store)") &&
      want(firstRows, "integrations.gcal.enabled", "true",
        "configured (google.clientId=file google.clientSecret=file google.refreshToken=store calendar-scope=yes)"),
    ["slack", "linear", "gmail", "gcal"].map((id) => firstRows.get(`integrations.${id}.enabled`)?.join(" ")).join(" | "));
  check("preview first-run: names migratedFrom=first-run, a missing settings.json, the state dir from the env and the mode from the process layer",
    /^migratedFrom=first-run \(no workspaces\.json/m.test(first.out) && /^settings\.json: missing; the next boot creates it/m.test(first.out) &&
      first.out.includes(`state dir:     ${pvDir} (from SCRIPTORIUM_STATE_DIR)`) &&
      /^process layer: this shell's env; mode primary \(from the process layer\)$/m.test(first.out) && first.out.includes(`env files:     ${pvEnv}`));
  const firstChild = configChild();
  check("preview first-run names the budget preset a boot records there (5.13): default for a dir with no state, as config.js's creation",
    /^budgets\.preset=default \(empty: a new state dir/m.test(first.out) && firstChild.creation?.budgets?.preset === "default",
    `${first.out.split("\n").find((l) => l.startsWith("budgets.")) ?? "(no budgets line)"} | ${JSON.stringify(firstChild.creation?.budgets ?? null)}`);
  check("preview first-run equals config.js's own creation on the same env, row for row, and its integrationConfigured",
    parity(firstRows, firstChild), firstChild.error || KEYS.filter((key) => firstRows.get(key)?.[0] !== valueOf(firstChild.creation, key)).join(","));

  check("preview and config.js's load write nothing (the state dir is byte-identical)", snapshot(pvDir) === pvBefore);
  write(path.join(pvDir, "workspaces.json"), { version: 1, workspaces: [] });
  pvBefore = snapshot(pvDir);
  const adopt = exact([SETTINGS_CLI, "preview"], pvShell);
  const adoptRows = previewRows(adopt.out);
  check("preview adopt-current (workspaces.json exists): what each row resolves to from the env, with the line that decides it",
    adopt.code === 0 && [...adoptRows.keys()].join(",") === KEYS.join(",") &&
      want(adoptRows, "integrations.prReviews.enabled", "true", `file SCRIPTORIUM_PR_REVIEWS (${pvEnv})`) &&
      want(adoptRows, "features.tasks", "false", `file REPORT_VIEWER_TASKS (${pvEnv})`) &&
      want(adoptRows, "integrations.windowDescriptions.enabled", "true", "process SCRIPTORIUM_WINDOW_DESCRIPTIONS") &&
      want(adoptRows, "host.sleepInhibitor", "\"ac\"", `file SCRIPTORIUM_SLEEP_INHIBITOR (${pvEnv})`) &&
      want(adoptRows, "paths.reportsDir", "\"/fictional/reports\"", "process REPORTS_DIR") &&
      want(adoptRows, "agents.fork.enabled", "true", "default") && want(adoptRows, "integrations.slack.enabled", "true", "configured (slack.userToken=file)") &&
      want(adoptRows, "agents.stateMode", "null", "not created (unset: the default)"),
    `exit ${adopt.code} ${adopt.err.trim()}`);
  check("preview adopt-current: names migratedFrom=adopt-current (onboarding done, firstRun false)",
    /^migratedFrom=adopt-current \(workspaces\.json exists.*firstRun is false\)$/m.test(adopt.out));
  check("preview adopt-current: workspaces.json makes the budget preset legacy (state)",
    /^budgets\.preset=legacy \(state: the state dir holds state from before 5\.13/m.test(adopt.out),
    adopt.out.split("\n").find((l) => l.startsWith("budgets.")) ?? "(no budgets line)");
  const adoptChild = configChild();
  check("preview adopt-current equals config.js's own creation on the same env, row for row",
    parity(adoptRows, adoptChild), adoptChild.error || KEYS.filter((key) => adoptRows.get(key)?.[0] !== valueOf(adoptChild.creation, key)).join(","));

  // Non-canonical spellings: TASKS, WEBGL and AGENT_FORK are read through
  // readRow (the bool grammar) since 2.5a, so adopt-current stores what that
  // grammar makes them (2.9b: they left RAW_RULE_ROWS); CURSOR_HOOKS, read raw
  // by cursor-hooks.js, keeps today's effect (`yes` stays off).
  const rawShell = {
    ...pvShell, SCRIPTORIUM_WEBGL: "on", REPORT_VIEWER_TASKS: "true", SCRIPTORIUM_AGENT_FORK: "false", SCRIPTORIUM_CURSOR_HOOKS: "yes",
  };
  const rawPreview = exact([SETTINGS_CLI, "preview"], rawShell);
  const rawRows = previewRows(rawPreview.out);
  const rawChild = configChild(rawShell);
  check("preview adopt-current: non-canonical spellings store what the server reads (WEBGL=on and TASKS=true on, AGENT_FORK=false off; the raw CURSOR_HOOKS=yes off), as config.js's creation",
    rawPreview.code === 0 && rawRows.get("terminal.webgl")?.[0] === "true" && rawRows.get("features.tasks")?.[0] === "true" &&
      rawRows.get("agents.fork.enabled")?.[0] === "false" && rawRows.get("host.cursorHooks")?.[0] === "false" && parity(rawRows, rawChild),
    rawChild.error || ["terminal.webgl", "features.tasks", "agents.fork.enabled", "host.cursorHooks"]
      .map((key) => `${key} ${rawRows.get(key)?.[0]}/${valueOf(rawChild.creation, key)}`).join(" "));

  // A refresh token without the calendar scope: Gmail on, Calendar off, as
  // config.js decides on the same env.
  const gmailOnlyDir = path.join(root, "settings-preview-gmail");
  fs.mkdirSync(gmailOnlyDir, { recursive: true });
  const gmailOnlySecrets = readDoc(path.join(pvDir, "secrets.json"));
  gmailOnlySecrets.secrets["google.refreshToken"].scope = GMAIL_SCOPE;
  write(path.join(gmailOnlyDir, "secrets.json"), gmailOnlySecrets);
  const gmailOnlyShell = { ...pvShell, SCRIPTORIUM_STATE_DIR: gmailOnlyDir };
  const gmailOnly = exact([SETTINGS_CLI, "preview"], gmailOnlyShell);
  const gmailOnlyRows = previewRows(gmailOnly.out);
  const gmailOnlyChild = configChild(gmailOnlyShell);
  check("preview: a refresh token without the calendar scope leaves Calendar off (calendar-scope=no), Gmail on, as config.js decides",
    gmailOnly.code === 0 && want(gmailOnlyRows, "integrations.gmail.enabled", "true", /^configured \(/) &&
      want(gmailOnlyRows, "integrations.gcal.enabled", "false", /calendar-scope=no\)$/) && parity(gmailOnlyRows, gmailOnlyChild),
    gmailOnlyChild.error || `${gmailOnlyRows.get("integrations.gcal.enabled")?.join(" ")} vs ${JSON.stringify(gmailOnlyChild.configured)}`);

  const dev = exact([SETTINGS_CLI, "preview", "--mode", "dev"], pvShell);
  const devRows = previewRows(dev.out);
  check("preview --mode dev: the env files' credentials do not count (Slack none), the store's Google token is refused (2.11's guard)",
    dev.code === 0 && want(devRows, "integrations.slack.enabled", "false", "configured (slack.userToken=none)") &&
      // The stored refresh token's upstream (the Google bases) is not loopback:
      // the guard suppresses it on a dev instance without DEV_ALLOW_UPSTREAM.
      want(devRows, "integrations.gmail.enabled", "false", "configured (google.clientId=none google.clientSecret=none google.refreshToken=suppressed)") &&
      /mode dev \(from --mode\)/.test(dev.out),
    `exit ${dev.code} ${devRows.get("integrations.slack.enabled")?.join(" ")}`);

  const otherEnv = path.join(root, "settings-other.env");
  write(otherEnv, "SCRIPTORIUM_TICKET_WORKTREES=1\n");
  const named = exact([SETTINGS_CLI, "preview", "--env-file", otherEnv], pvShell);
  const namedRows = previewRows(named.out);
  check("preview --env-file replaces SCRIPTORIUM_ENV_FILES's list",
    named.code === 0 && want(namedRows, "integrations.ticketWorktrees.enabled", "true", `file SCRIPTORIUM_TICKET_WORKTREES (${otherEnv})`) &&
      want(namedRows, "integrations.prReviews.enabled", "false", "default") && named.out.includes(`env files:     ${otherEnv}\n`),
    `exit ${named.code} ${named.err.trim()}`);

  const plutil = spawnSync("plutil", ["-help"], { encoding: "utf8" });
  if (process.platform === "darwin" && !plutil.error) {
    const plistJson = path.join(root, "settings-plist.json");
    const plist = path.join(root, "settings-service.plist");
    const emptyEnv = path.join(root, "settings-empty.env");
    write(emptyEnv, "");
    write(plistJson, {
      Label: "com.example.fictional",
      EnvironmentVariables: { SCRIPTORIUM_TICKET_WORKTREES: "1", SCRIPTORIUM_STATE_DIR: pvDir, SCRIPTORIUM_ENV_FILES: emptyEnv },
    });
    const converted = spawnSync("plutil", ["-convert", "xml1", "-o", plist, plistJson], { encoding: "utf8" });
    const fromPlist = exact([SETTINGS_CLI, "preview", "--plist", plist, "--launchd-base"],
      { ...pvShell, SCRIPTORIUM_STATE_DIR: path.join(root, "settings-not-this"), SCRIPTORIUM_ENV_FILES: pvEnv });
    const plistRows = previewRows(fromPlist.out);
    check("preview --plist --launchd-base: the plist's EnvironmentVariables are the process layer (this shell's ignored), its state dir and env files too",
      converted.status === 0 && fromPlist.code === 0 &&
        want(plistRows, "integrations.ticketWorktrees.enabled", "true", "process SCRIPTORIUM_TICKET_WORKTREES") &&
        want(plistRows, "integrations.windowDescriptions.enabled", "false", "default") &&
        want(plistRows, "integrations.slack.enabled", "false", "configured (slack.userToken=none)") &&
        fromPlist.out.includes(`state dir:     ${pvDir} (from SCRIPTORIUM_STATE_DIR (process layer))`) &&
        fromPlist.out.includes(`process layer: ${plist}'s EnvironmentVariables over launchd's base env; mode primary (from the default)`),
      `exit ${fromPlist.code} ${fromPlist.err.trim()}`);
    const badPlist = runSettings(["preview", "--plist", path.join(root, "no-such.plist"), "--state-dir", pvDir], { SCRIPTORIUM_ENV_FILES: NONE_ENV });
    check("preview --plist of a file plutil cannot read: exit 1 naming it", badPlist.code === 1 && /cannot read .*no-such\.plist/.test(badPlist.err),
      `exit ${badPlist.code}`);
  } else {
    console.log("  - preview --plist: not reachable here (no plutil)");
  }
  check("preview writes nothing (the state dir and the env file are byte-identical, no settings.json)",
    snapshot(pvDir) === pvBefore && fs.readFileSync(pvEnv).equals(pvEnvBytes) && !fs.existsSync(path.join(pvDir, "settings.json")));

  const existsDir = path.join(root, "settings-exists");
  fs.mkdirSync(existsDir, { recursive: true });
  write(path.join(existsDir, "settings.json"), { version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: "2026-01-01T00:00:00.000Z" } });
  const exists = runSettings(["preview", "--state-dir", existsDir], { SCRIPTORIUM_ENV_FILES: NONE_ENV });
  check("preview with a settings.json: says it exists (its status and migratedFrom), so no boot creates it",
    exists.code === 0 && /^settings\.json: exists \(ok, migratedFrom=adopt-current\); no boot creates it again/m.test(exists.out),
    `exit ${exists.code} ${exists.err.trim()}`);

  // ---- settings.mjs set / get offline (no live server.lock) ------------------------
  const NO_ENV = { SCRIPTORIUM_ENV_FILES: NONE_ENV };
  const emptyDir = path.join(root, "settings-missing");
  fs.mkdirSync(emptyDir, { recursive: true });
  const noFile = runSettings(["set", "features.tasks", "true", "--state-dir", emptyDir], NO_ENV);
  check("set with no settings.json: exit 1, start the server once so it creates it, nothing created",
    noFile.code === 1 && /start the server once so it creates settings\.json/.test(noFile.err) && fs.readdirSync(emptyDir).length === 0,
    `exit ${noFile.code} ${noFile.err.trim()}`);
  const noFileGet = runSettings(["get", "features.tasks", "--state-dir", emptyDir], NO_ENV);
  check("get with no settings.json and no server: exit 1", noFileGet.code === 1 && /does not exist/.test(noFileGet.err), `exit ${noFileGet.code}`);

  const stDir = path.join(root, "settings-set");
  fs.mkdirSync(stDir, { recursive: true });
  const stFile = path.join(stDir, "settings.json");
  const stSd = ["--state-dir", stDir];
  write(stFile, {
    version: 1,
    integrations: { slack: { enabled: true } },
    features: { tasks: false },
    host: { futureKnob: "kept" },
    onboarding: { completedAt: "2026-01-01T00:00:00.000Z" },
    migratedFrom: "adopt-current",
    futureField: { kept: true },
  }, 0o644);
  const setTasks = runSettings(["set", "features.tasks", "true", ...stSd], NO_ENV);
  const afterTasks = readDoc(stFile);
  check("set (no server): written to settings.json at 0600, every other field kept, no lock or temp file left",
    setTasks.code === 0 && setTasks.out === "set features.tasks (settings.json)\n" && afterTasks?.features?.tasks === true &&
      afterTasks.integrations?.slack?.enabled === true && afterTasks.host?.futureKnob === "kept" && afterTasks.futureField?.kept === true &&
      afterTasks.migratedFrom === "adopt-current" && modeOf(stFile) === 0o600 && only(stDir, ["settings.json"]),
    `exit ${setTasks.code} ${setTasks.err.trim()}`);
  const setWord = runSettings(["set", "host.leakKill", "1", ...stSd], NO_ENV);
  const setEnum = runSettings(["set", "host.sleepInhibitor", "display", ...stSd], NO_ENV);
  const setText = runSettings(["set", "agents.codexModel", "5", ...stSd], NO_ENV);
  const setPathValue = runSettings(["set", "paths.workspacesDir", "/fictional/workspaces", ...stSd], NO_ENV);
  const typed = readDoc(stFile);
  check("set stores the row's typed value: an env word (1 -> true), an enum word, a number for a string row as text, a path",
    [setWord, setEnum, setText, setPathValue].every((r) => r.code === 0) && typed?.host?.leakKill === true &&
      typed.host.sleepInhibitor === "display" && typed?.agents?.codexModel === "5" && typed?.paths?.workspacesDir === "/fictional/workspaces",
    [setWord, setEnum, setText, setPathValue].map((r) => `${r.code} ${r.err.trim()}`).join(" | "));
  // A number (logging.maxBytes, the one numeric settings row; 4.11's review):
  // stored as given, so 0 keeps meaning the default and a clamp is never hidden.
  const beforeNumber = snapshot(stDir);
  const tooLow = runSettings(["set", "logging.maxBytes", "100", ...stSd], NO_ENV);
  const notBytes = runSettings(["set", "logging.maxBytes", "10MB", ...stSd], NO_ENV);
  const RANGE = "logging.maxBytes takes a whole number of bytes from 1048576 up, or 0 for the default 10485760 (or null to unset it); nothing was written";
  check("set of a number under the row's floor, or not a whole number: exit 2 naming the range and 0's meaning; nothing written (never stored clamped)",
    tooLow.code === 2 && notBytes.code === 2 && tooLow.err.includes(RANGE) && notBytes.err.includes(RANGE) && snapshot(stDir) === beforeNumber,
    `${tooLow.code} ${tooLow.err.trim()} | ${notBytes.code} ${notBytes.err.trim()}`);
  const setZero = runSettings(["set", "logging.maxBytes", "0", ...stSd], NO_ENV);
  const zeroStored = readDoc(stFile)?.logging?.maxBytes;
  const setTwo = runSettings(["set", "logging.maxBytes", "2097152", ...stSd], NO_ENV);
  const twoStored = readDoc(stFile)?.logging?.maxBytes;
  const unsetNumber = runSettings(["set", "logging.maxBytes", "null", ...stSd], NO_ENV);
  check("set of a number stores it as given: 0 stays 0 (the default applies, not pinned), one in range as itself",
    setZero.code === 0 && zeroStored === 0 && setTwo.code === 0 && twoStored === 2_097_152 && unsetNumber.code === 0 &&
      !Object.hasOwn(readDoc(stFile)?.logging || {}, "maxBytes"),
    `${zeroStored} ${twoStored} | ${[setZero, setTwo, unsetNumber].map((r) => `${r.code} ${r.err.trim()}`).join(" | ")}`);
  // A path row as the caller's shell means it: relative against its cwd, a
  // leading ~ its HOME; ~name refused.
  const callerCwd = path.join(root, "settings-caller-cwd");
  const callerHome = path.join(root, "settings-caller-home");
  fs.mkdirSync(callerCwd, { recursive: true });
  fs.mkdirSync(callerHome, { recursive: true });
  const relSet = runSettings(["set", "paths.reportsDir", "reports/../reports/sub", ...stSd], NO_ENV, { cwd: callerCwd });
  const bareHome = runSettings(["set", "paths.workspacesDir", "~", ...stSd], { ...NO_ENV, HOME: callerHome });
  const bareHomeValue = readDoc(stFile)?.paths?.workspacesDir;
  const homeSet = runSettings(["set", "paths.workspacesDir", "~/ws", ...stSd], { ...NO_ENV, HOME: callerHome }, { cwd: callerCwd });
  const resolvedPaths = readDoc(stFile)?.paths;
  check("set of a path row stores it absolute: relative against the caller's cwd, ~ and ~/ as its HOME",
    [relSet, bareHome, homeSet].every((r) => r.code === 0) && resolvedPaths?.reportsDir === path.join(callerCwd, "reports", "sub") &&
      bareHomeValue === callerHome && resolvedPaths?.workspacesDir === path.join(callerHome, "ws"),
    `${JSON.stringify(resolvedPaths)} ${bareHomeValue} | ${[relSet, bareHome, homeSet].map((r) => `${r.code} ${r.err.trim()}`).join(" | ")}`);
  const beforeOtherHome = snapshot(stDir);
  const otherHome = runSettings(["set", "paths.workspacesDir", "~somebody/ws", ...stSd], NO_ENV, { cwd: callerCwd });
  check("set of a path row naming another user's home (~name): exit 2, nothing written",
    otherHome.code === 2 && /another user's home/.test(otherHome.err) && snapshot(stDir) === beforeOtherHome, `exit ${otherHome.code} ${otherHome.err.trim()}`);
  const noneLockPort = runSettings(["set", "features.tasks", "false", "--port", "4123", ...stSd], NO_ENV);
  const noneLockGet = runSettings(["get", "features.tasks", "--port", "4123", ...stSd], NO_ENV);
  check("get and set with --port while no server.lock names a server: exit 1, never the file",
    noneLockPort.code === 1 && noneLockGet.code === 1 && /--port 4123 names no server of this state dir/.test(noneLockPort.err) &&
      /no running server/.test(noneLockGet.err) && noneLockGet.out === "" && snapshot(stDir) === beforeOtherHome,
    `${noneLockPort.code} ${noneLockPort.err.trim()} | ${noneLockGet.code} ${noneLockGet.out.trim()}`);
  const beforeSame = stamp(stFile);
  const same = runSettings(["set", "features.tasks", "on", ...stSd], NO_ENV);
  check("set of the value already stored: `unchanged`, no write (same inode, mtime and bytes)",
    same.code === 0 && same.out === "features.tasks unchanged (settings.json)\n" && stamp(stFile) === beforeSame,
    `exit ${same.code} ${same.err.trim()}`);
  const unsetNull = runSettings(["set", "agents.codexModel", "null", ...stSd], NO_ENV);
  const unsetBlank = runSettings(["set", "host.leakKill", "", ...stSd], NO_ENV);
  const unset = readDoc(stFile);
  check("set null and set \"\" unset the key (its default applies); the rest of the section stays",
    unsetNull.code === 0 && unsetBlank.code === 0 && !Object.hasOwn(unset?.agents || {}, "codexModel") &&
      !Object.hasOwn(unset?.host || {}, "leakKill") && unset?.host?.sleepInhibitor === "display" && unset.host.futureKnob === "kept",
    `${unsetNull.code} ${unsetNull.err.trim()} | ${unsetBlank.code} ${unsetBlank.err.trim()}`);
  const getStored = runSettings(["get", "host.sleepInhibitor", ...stSd], NO_ENV);
  const getUnset = runSettings(["get", "agents.codexModel", ...stSd], NO_ENV);
  check("get (no server) prints settings.json's own entry, null when unset",
    getStored.code === 0 && getStored.out === "host.sleepInhibitor stored=\"display\"\n" &&
      getUnset.code === 0 && getUnset.out === "agents.codexModel stored=null\n", `${getStored.out.trim()} | ${getUnset.out.trim()}`);

  // 5.13: the budget preset's own key, settings.json only (the server reads it at boot).
  const presetBefore = runSettings(["get", "budgets.preset", ...stSd], NO_ENV);
  const presetSet = runSettings(["set", "budgets.preset", "default", ...stSd], NO_ENV);
  const presetDoc = readDoc(stFile);
  const presetGet = runSettings(["get", "budgets.preset", ...stSd], NO_ENV);
  check("set budgets.preset default (no server): written with rule set and at, every other field kept, the moved default on stderr; get reads it",
    presetBefore.code === 0 && presetBefore.out === "budgets.preset stored=null rule=null\n" &&
      presetSet.code === 0 && presetSet.out === "set budgets.preset (settings.json)\n" &&
      /terminal\.transcriptTailBytes \(SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES\) defaults to 10485760, was 31457280/.test(presetSet.err) &&
      presetDoc?.budgets?.preset === "default" && presetDoc.budgets.rule === "set" && typeof presetDoc.budgets.at === "string" &&
      presetDoc.host?.futureKnob === "kept" && presetDoc.futureField?.kept === true && modeOf(stFile) === 0o600 &&
      presetGet.code === 0 && presetGet.out === "budgets.preset stored=\"default\" rule=\"set\"\n",
    `${presetBefore.out.trim()} | ${presetSet.code} ${presetSet.err.trim()} | ${presetGet.out.trim()}`);
  const presetStamp = stamp(stFile);
  const presetSame = runSettings(["set", "budgets.preset", "default", ...stSd], NO_ENV);
  const presetBad = runSettings(["set", "budgets.preset", "huge", ...stSd], NO_ENV);
  const presetPort = runSettings(["set", "budgets.preset", "legacy", "--port", "4123", ...stSd], NO_ENV);
  check("set budgets.preset: the value already stored is `unchanged` with no write; another word exits 2; --port exits 2; nothing written",
    presetSame.code === 0 && presetSame.out === "budgets.preset unchanged (settings.json)\n" && presetBad.code === 2 &&
      /takes one of default, legacy/.test(presetBad.err) && presetPort.code === 2 && /drop --port/.test(presetPort.err) &&
      stamp(stFile) === presetStamp, `${presetSame.code} | ${presetBad.code} ${presetBad.err.trim()} | ${presetPort.code}`);
  write(path.join(stDir, "server.lock"), "not a lock");
  const presetLocked = runSettings(["set", "budgets.preset", "legacy", ...stSd], NO_ENV);
  check("set budgets.preset while server.lock does not parse: exit 1, stop the server first, nothing written",
    presetLocked.code === 1 && /stop the server, then retry/.test(presetLocked.err) && stamp(stFile) === presetStamp,
    `exit ${presetLocked.code} ${presetLocked.err.trim()}`);
  fs.rmSync(path.join(stDir, "server.lock"));
  const presetBack = runSettings(["set", "budgets.preset", "legacy", ...stSd], NO_ENV);
  check("set budgets.preset legacy over a stored default: the tail's default moves back (from the preset the install resolved)",
    presetBack.code === 0 && /defaults to 31457280, was 10485760/.test(presetBack.err) && readDoc(stFile)?.budgets?.preset === "legacy",
    `${presetBack.code} ${presetBack.err.trim()}`);
  // A settings.json with no budgets already resolves legacy (rule settings).
  const noPresetDir = path.join(root, "settings-no-preset");
  fs.mkdirSync(noPresetDir);
  write(path.join(noPresetDir, "settings.json"), { version: 1, migratedFrom: "adopt-current" });
  const presetNoMove = runSettings(["set", "budgets.preset", "legacy", "--state-dir", noPresetDir], NO_ENV);
  check("set budgets.preset legacy where settings.json has none: written, and stderr says no default changes (it already resolved legacy)",
    presetNoMove.code === 0 && presetNoMove.out === "set budgets.preset (settings.json)\n" &&
      /no budget default changes \(this install already resolved the legacy preset\)/.test(presetNoMove.err) &&
      !/defaults to/.test(presetNoMove.err) && readDoc(path.join(noPresetDir, "settings.json"))?.budgets?.preset === "legacy",
    `${presetNoMove.code} ${presetNoMove.err.trim()}`);

  const beforeRefusals = snapshot(stDir);
  for (const [args, label] of [
    [["host.sleepInhibitor", "bogus"], "an enum value the row does not list"],
    [["features.tasks", "maybe"], "a word that is not a boolean"],
    [["integrations.slack.enabled", "{\"on\":true}"], "a JSON object for a boolean row"],
  ]) {
    const refused = runSettings(["set", ...args, ...stSd], NO_ENV);
    check(`set refuses ${label}: exit 2 naming the key and what it takes, nothing written`,
      refused.code === 2 && refused.err.includes(args[0]) && /takes/.test(refused.err) && snapshot(stDir) === beforeRefusals,
      `exit ${refused.code} ${refused.err.trim()}`);
  }
  const overShell = runSettings(["set", "features.tasks", "false", ...stSd], { ...NO_ENV, SCRIPTORIUM_TASKS: "1" });
  check("set refuses (exit 3) while this shell's env decides the key: names SCRIPTORIUM_TASKS, nothing written",
    overShell.code === 3 && overShell.err.includes("SCRIPTORIUM_TASKS in this shell's env") && snapshot(stDir) === beforeRefusals,
    `exit ${overShell.code} ${overShell.err.trim()}`);
  const blankShell = runSettings(["set", "features.tasks", "false", ...stSd], { ...NO_ENV, REPORT_VIEWER_TASKS: "" });
  check("a blank line in this shell's env decides the key too (its default): exit 3, nothing written",
    blankShell.code === 3 && blankShell.err.includes("REPORT_VIEWER_TASKS") && snapshot(stDir) === beforeRefusals,
    `exit ${blankShell.code} ${blankShell.err.trim()}`);
  const stEnv = path.join(root, "settings-set.env");
  write(stEnv, "REPORT_VIEWER_LEAK_KILL=1\nSCRIPTORIUM_LOG_LEVEL=warn\n");
  const overFile = runSettings(["set", "host.leakKill", "false", ...stSd], { SCRIPTORIUM_ENV_FILES: stEnv });
  check("set refuses (exit 3) while an env file decides the key: names REPORT_VIEWER_LEAK_KILL and that file, nothing written",
    overFile.code === 3 && overFile.err.includes(`REPORT_VIEWER_LEAK_KILL in ${stEnv}`) && snapshot(stDir) === beforeRefusals,
    `exit ${overFile.code} ${overFile.err.trim()}`);
  // (integrations.whatsapp.enabled was this row until 2.11 made it file-sourced
  // on the primary.)
  const shellOnly = runSettings(["set", "logging.level", "debug", ...stSd], { SCRIPTORIUM_ENV_FILES: stEnv });
  check("an env file line for a row read from the shell only (logging.level) decides nothing: stored",
    shellOnly.code === 0 && readDoc(stFile)?.logging?.level === "debug", `exit ${shellOnly.code} ${shellOnly.err.trim()}`);

  const stLock = `${stFile}.lock`;
  write(stLock, "not a lock record");
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(stLock, longAgo, longAgo);
  const stale = runSettings(["set", "terminal.webgl", "true", ...stSd], NO_ENV);
  check("set replaces a stale settings.json.lock (unreadable, a minute old), says so on stderr and leaves none behind",
    stale.code === 0 && /\[settings\] replaced a stale settings\.json\.lock/.test(stale.err) && readDoc(stFile)?.terminal?.webgl === true &&
      only(stDir, ["settings.json"]), `exit ${stale.code} ${stale.err.trim()}`);
  fs.rmSync(stLock, { force: true });
  fs.mkdirSync(stLock);
  const beforeLockDir = snapshot(stDir);
  const lockDir = runSettings(["set", "terminal.webgl", "false", ...stSd], NO_ENV);
  check("set with a lock that is not a file: exit 1 naming the lock, nothing written",
    lockDir.code === 1 && lockDir.err.includes("settings.json.lock") && snapshot(stDir) === beforeLockDir, `exit ${lockDir.code} ${lockDir.err.trim()}`);
  fs.rmdirSync(stLock);

  for (const [name, content, label, getOk] of [
    ["settings-newer", JSON.stringify({ version: 2, features: { tasks: true } }), "a newer settings.json", true],
    ["settings-corrupt", "{\"version\":1,\"features\":", "a corrupt settings.json", false],
  ]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, "settings.json"), content);
    const before = snapshot(dir);
    const refused = runSettings(["set", "features.tasks", "false", "--state-dir", dir], NO_ENV);
    const read = runSettings(["get", "features.tasks", "--state-dir", dir], NO_ENV);
    check(`set refuses ${label}: exit 1, the file byte-identical, no lock left; get ${getOk ? "still reads it" : "exits 1"}`,
      refused.code === 1 && snapshot(dir) === before && only(dir, ["settings.json"]) &&
        (getOk ? read.code === 0 && read.out === "features.tasks stored=true\n" : read.code === 1),
      `exit ${refused.code} ${refused.err.trim()} | get ${read.code} ${read.out.trim()}`);
  }
  const noDir = path.join(root, "settings-no-such-state");
  const typo = runSettings(["set", "features.tasks", "true", "--state-dir", noDir], NO_ENV);
  check("set into a state dir that does not exist: exit 2, the dir is not created", typo.code === 2 && !fs.existsSync(noDir), `exit ${typo.code}`);

  // ---- a running server (the fake) -------------------------------------------------
  const srvDir = path.join(root, "settings-server");
  const fakeDir = path.join(root, "settings-fake");
  fs.mkdirSync(srvDir, { recursive: true });
  fs.mkdirSync(fakeDir, { recursive: true });
  const srvFile = path.join(srvDir, "settings.json");
  write(srvFile, { version: 1, features: { tasks: false }, onboarding: { completedAt: null }, migratedFrom: "first-run" });
  const srvSd = ["--state-dir", srvDir];
  const fakeScript = path.join(fakeDir, "server.js");
  fs.writeFileSync(fakeScript, [
    "const fs = require(\"node:fs\");",
    "const http = require(\"node:http\");",
    "const path = require(\"node:path\");",
    "const [stateDir, fakeDir] = process.argv.slice(2);",
    "const config = () => JSON.parse(fs.readFileSync(path.join(fakeDir, \"config.json\"), \"utf8\"));",
    "const server = http.createServer((req, res) => {",
    "  const chunks = [];",
    "  req.on(\"data\", (chunk) => chunks.push(chunk));",
    "  req.on(\"end\", () => {",
    "    const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(\"utf8\") };",
    "    fs.appendFileSync(path.join(fakeDir, \"requests.jsonl\"), `${JSON.stringify(record)}\\n`);",
    "    const answer = config().routes[`${req.method} ${req.url}`] || { status: 404, body: { error: \"Not found.\" } };",
    "    res.writeHead(answer.status, { \"content-type\": \"application/json\" });",
    "    res.end(JSON.stringify(answer.body));",
    "  });",
    "});",
    "server.listen(0, \"127.0.0.1\", () => {",
    "  const { port } = server.address();",
    "  fs.writeFileSync(path.join(stateDir, \"api-token.header\"), `x-scriptorium-token: ${config().token}\\n`, { mode: 0o600 });",
    "  const lock = { pid: process.pid, port, root: \"/fictional/checkout\", mode: \"probe\", bootId: \"fake-boot\", startedAt: new Date().toISOString() };",
    "  fs.writeFileSync(path.join(stateDir, \"server.lock\"), JSON.stringify(lock));",
    "});",
    "",
  ].join("\n"));
  const requestsFile = path.join(fakeDir, "requests.jsonl");
  const takeRequests = () => {
    let text = "";
    try {
      text = fs.readFileSync(requestsFile, "utf8");
    } catch {
      text = "";
    }
    fs.writeFileSync(requestsFile, "");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const answer = (routes) => write(path.join(fakeDir, "config.json"), { token: FIXTURE.token, routes });
  const ok = (body) => ({ status: 200, body });
  // The fake's /api/settings, /api/settings/status and /api/config: every
  // settings row's live value equal to what the server runs on now, except
  // the designed rows below. Each row's effective-now field, written out
  // here (not derived as the CLI derives it), so a settings row the CLI
  // cannot map fails the compare checks. null: no /api/config field serves
  // it (agents.stateMode, 4.26: read once at boot), so compare reads n/a.
  const EFFECTIVE = {
    "paths.reportsDir": ["features", "reportsRoot"],
    "paths.workspacesDir": ["features", "workspacesRoot"],
    "terminal.webgl": ["config", "webglTerminals"],
    // childEnv applies it at each spawn; /api/config reports no value for it.
    "terminal.passEnv": ["none", null],
    // The logger's level (4.9), configured once at boot; /api/config reports no value for it.
    "logging.level": ["none", null],
    // The log rotation cap (4.11), read once at boot; /api/config reports no value for it.
    "logging.maxBytes": ["none", null],
    "agents.codexEffort": ["features", "codexEffort"],
    "agents.codexLegacyOverrides": ["features", "codexLegacyOverrides"],
    "agents.codexModel": ["features", "codexModel"],
    "agents.fork.enabled": ["features", "agentFork"],
    "agents.resumeAssumeYolo": ["features", "resumeAssumeYolo"],
    "agents.reviewsCodexBypass": ["features", "reviewsCodexBypass"],
    "agents.stateMode": null,
    "features.tasks": ["features", "tasks"],
    "integrations.claudeAccounts.enabled": ["features", "claudeAccounts"],
    "integrations.claudeUsage.enabled": ["features", "claudeUsage"],
    "integrations.codexLiveUsage.enabled": ["features", "codexLiveUsage"],
    "integrations.cursorUsage.enabled": ["features", "cursorUsage"],
    // The usage plugin's own row (3.9): /api/config reports its provider features, not it.
    "integrations.usage.enabled": ["none", null],
    "integrations.gcal.enabled": ["configured", "gcal"],
    "integrations.gmail.enabled": ["configured", "gmail"],
    "integrations.linear.enabled": ["configured", "linear"],
    "integrations.linearDesktopOpen.enabled": ["features", "linearDesktopOpen"],
    "integrations.notionDesktopOpen.enabled": ["features", "notionDesktopOpen"],
    "integrations.prReviews.enabled": ["features", "prReviews"],
    "integrations.reportWatch.enabled": ["features", "reportWatch"],
    "integrations.requests.enabled": ["features", "requests"],
    "integrations.slack.enabled": ["configured", "slack"],
    "integrations.slackDesktopOpen.enabled": ["features", "slackDesktopOpen"],
    "integrations.ticketWorktrees.enabled": ["features", "ticketWorktrees"],
    "integrations.wechat.enabled": ["features", "wechat"],
    "integrations.whatsapp.enabled": ["features", "whatsapp"],
    "integrations.windowDescriptions.enabled": ["features", "windowDescriptions"],
    "host.cursorHooks": ["features", "cursorHooks"],
    "host.leakKill": ["features", "leakKill"],
    "host.sleepInhibitor": ["features", "sleepInhibitor"],
  };
  check("the compare fixture's effective-now table covers every settings row exactly",
    Object.keys(EFFECTIVE).sort().join(",") === [...KEYS].sort().join(","),
    KEYS.filter((key) => !Object.hasOwn(EFFECTIVE, key)).join(",") || Object.keys(EFFECTIVE).filter((key) => !KEYS.includes(key)).join(","));
  const typical = (row) => (row.type === "bool" ? true : row.type === "enum" ? row.values.at(-1) :
    row.type === "list" ? ["FIXTURE_NAME"] : row.type === "path" ? `/fictional/${row.key}` : `fixture-${row.key.split(".").at(-1)}`);
  // key -> {value (live), stored, source, invalid, now (effective-now)}, and the verdict expected.
  const DESIGNED = {
    "features.tasks": [{ value: true, stored: false, source: "process", now: true }, "match"],
    "integrations.prReviews.enabled": [{ value: true, stored: null, source: "file", now: false }, "n/a"],
    "host.leakKill": [{ value: true, stored: true, now: false }, "MISMATCH"],
    "integrations.slack.enabled": [{ value: false, stored: false, now: true }, "MISMATCH"],
    "paths.workspacesDir": [{ value: "/fictional/ws/sub/..", stored: "/fictional/ws/sub/..", now: "/fictional/ws" }, "match"],
    "paths.reportsDir": [{ value: null, stored: null, source: "default", now: null }, "match"],
    "integrations.reportWatch.enabled": [{ value: true, stored: true, now: false }, "n/a"],
    "integrations.wechat.enabled": [{ value: false, stored: "maybe", invalid: true, now: false }, "match"],
    "agents.fork.enabled": [{ value: true, stored: true, now: "claude,codex" }, "match"],
    "agents.codexModel": [{ value: null, stored: null, source: "default", now: null }, "match"],
    // No effective value to compare (EFFECTIVE above): n/a.
    "terminal.passEnv": [{}, "n/a"],
    "logging.level": [{}, "n/a"],
    "logging.maxBytes": [{}, "n/a"],
    "agents.stateMode": [{}, "n/a"],
    "integrations.usage.enabled": [{}, "n/a"],
  };
  const fakeRows = [];
  const features = {};
  const configured = {};
  let webgl = null;
  for (const row of ROWS) {
    const base = typical(row);
    const [designed] = DESIGNED[row.key] ?? [{}];
    const live = Object.hasOwn(designed, "value") ? designed.value : base;
    fakeRows.push({
      key: row.key, env: row.env, value: live, stored: Object.hasOwn(designed, "stored") ? designed.stored : live,
      source: designed.source ?? "settings", overriddenBy: null, type: row.type, values: row.values ?? null, default: row.default ?? null,
      restartRequired: true, invalid: designed.invalid === true,
    });
    const now = Object.hasOwn(designed, "now") ? designed.now : live;
    const [from, field] = EFFECTIVE[row.key] ?? [];
    if (from === "features") features[field] = now;
    else if (from === "configured") configured[field] = now;
    else if (from === "config") webgl = now;
  }
  const settingsBody = { version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: "2026-01-01T00:00:00.000Z" }, firstRun: false, newer: false, rows: fakeRows };
  const statusBody = {
    integrations: KEYS.filter((key) => /^integrations\.[^.]+\.enabled$/.test(key)).map((key) => {
      const id = key.split(".")[1];
      const credential = Object.hasOwn(configured, id);
      return { id, enabled: true, configured: credential ? configured[id] : null, credentialSource: credential ? "store" : null, health: null };
    }),
  };
  const configBody = { webglTerminals: webgl, tasks: features.tasks, features, bootId: "fake-boot" };
  const PATCHED = (key) => ok({ ok: true, changed: [key], restartRequired: [key], values: {} });
  const baseRoutes = { "GET /api/settings": ok(settingsBody), "GET /api/settings/status": ok(statusBody), "GET /api/config": ok(configBody) };
  answer({ ...baseRoutes, "PATCH /api/settings": PATCHED("features.tasks") });

  let fake = null;
  try {
    fake = spawn(process.execPath, [fakeScript, srvDir, fakeDir], { stdio: "ignore" });
    let lock = null;
    let judged = "none";
    for (let i = 0; i < 50 && judged !== "live"; i += 1) {
      lock = readDoc(path.join(srvDir, "server.lock"));
      judged = lock ? holderState(lock) : "none";
      if (judged !== "live") await sleep(100);
    }
    check("precondition: the fake server is up and instance-lock.js judges its server.lock live", judged === "live" && Number.isInteger(lock?.port),
      judged);
    const port = lock?.port;
    const srvBefore = stamp(srvFile);
    const clean = (req) => !Object.hasOwn(req.headers, "origin") && !Object.hasOwn(req.headers, "sec-fetch-site");
    const tokened = (req) => req.headers["x-scriptorium-token"] === FIXTURE.token;
    takeRequests();

    const liveGet = runSettings(["get", "features.tasks", ...srvSd], NO_ENV);
    const getReqs = takeRequests();
    check("get with a live server: GET /api/settings, `<key> value= source= stored=` from its row",
      liveGet.code === 0 && liveGet.out === "features.tasks value=true source=process stored=false\n" &&
        getReqs.length === 1 && getReqs[0].method === "GET" && getReqs[0].url === "/api/settings",
      `exit ${liveGet.code} ${liveGet.out.trim()} ${liveGet.err.trim()}`);
    check("its request carries the state dir's token header and no Origin or Sec-Fetch-Site", getReqs.length === 1 && tokened(getReqs[0]) && clean(getReqs[0]));

    const liveSet = runSettings(["set", "features.tasks", "false", ...srvSd], NO_ENV);
    const setReqs = takeRequests();
    check("set with a live server: PATCH /api/settings with a JSON body of the typed value, the token and no Origin or Sec-Fetch-Site",
      liveSet.code === 0 && setReqs.length === 1 && setReqs[0].method === "PATCH" && setReqs[0].url === "/api/settings" &&
        setReqs[0].body === "{\"features.tasks\":false}" && /^application\/json/.test(setReqs[0].headers["content-type"] || "") &&
        tokened(setReqs[0]) && clean(setReqs[0]),
      `exit ${liveSet.code} ${liveSet.err.trim()} ${JSON.stringify(setReqs.map((r) => r.body))}`);
    check("set (server) prints `set <key> (server)`, says on stderr a restart applies it, and never writes settings.json",
      liveSet.out === "set features.tasks (server)\n" && /next restart/.test(liveSet.err) && stamp(srvFile) === srvBefore, liveSet.out.trim());
    answer({ ...baseRoutes, "PATCH /api/settings": PATCHED("host.leakKill") });
    const word = runSettings(["set", "host.leakKill", "1", ...srvSd], NO_ENV);
    const unsetLive = runSettings(["set", "agents.codexModel", "null", ...srvSd], NO_ENV);
    const typedReqs = takeRequests().map((r) => r.body);
    check("set (server) sends the row's typed value (an env word as true) and null to unset",
      word.code === 0 && unsetLive.code === 0 && typedReqs.join(" ") === "{\"host.leakKill\":true} {\"agents.codexModel\":null}",
      typedReqs.join(" "));
    check("set (server) of a value the server did not change prints `unchanged`",
      unsetLive.out === "agents.codexModel unchanged (server)\n", unsetLive.out.trim());
    const invalidLive = runSettings(["set", "host.sleepInhibitor", "bogus", ...srvSd], NO_ENV);
    check("set (server) of a value the row refuses: exit 2 before any request", invalidLive.code === 2 && takeRequests().length === 0,
      `exit ${invalidLive.code}`);
    const refusals = [
      [409, { error: "SCRIPTORIUM_TASKS is set in the service's environment and overrides the features.tasks setting.", code: "setting-overridden",
        keys: ["features.tasks"], source: "process", name: "SCRIPTORIUM_TASKS" }, 3, "409 setting-overridden"],
      [400, { error: "features.tasks takes a bool (or null to unset it)", code: "setting-invalid", keys: ["features.tasks"] }, 2, "400 setting-invalid"],
      [409, { error: "settings.json was written by a newer version: nothing is saved this session", code: "settings-newer" }, 1, "409 settings-newer"],
      [503, { error: "settings.json is not created yet; try again", code: "settings-not-ready" }, 1, "503 settings-not-ready"],
    ];
    for (const [status, body, code, label] of refusals) {
      answer({ ...baseRoutes, "PATCH /api/settings": { status, body } });
      const refused = runSettings(["set", "features.tasks", "true", ...srvSd], NO_ENV);
      check(`set (server) answered ${label}: exit ${code} with the server's sentence, settings.json untouched`,
        refused.code === code && refused.err.includes(body.error) && stamp(srvFile) === srvBefore, `exit ${refused.code} ${refused.err.trim()}`);
    }
    takeRequests();

    const srvSnapshot = snapshot(srvDir);
    const compared = runSettings(["compare", ...srvSd], NO_ENV);
    const compareReqs = takeRequests();
    const compareLines = new Map();
    for (const line of compared.out.split("\n")) {
      const m = /^(\S+)\s+settings=(\S+)\s+effective-now=(\S+)\s+(\S+)\s+(match|MISMATCH|n\/a)$/.exec(line);
      if (m) compareLines.set(m[1], m.slice(2));
    }
    check("compare (the lock's port): exit 0, one line per settings row in order, after the server line",
      compared.code === 0 && [...compareLines.keys()].join(",") === KEYS.join(",") &&
        compared.out.startsWith(`server on port ${port}: migratedFrom=adopt-current firstRun=false newer=false\n`),
      `exit ${compared.code} ${compared.err.trim()}`);
    const wrongVerdicts = KEYS.filter((key) => compareLines.get(key)?.[3] !== (DESIGNED[key]?.[1] ?? "match"));
    check("compare verdicts: equal rows match, an env-decided row never MISMATCHes, a stored path compares resolved, reportWatch n/a with no reports root, " +
      "an invalid stored value compares its default, agents.stateMode (no /api/config field) n/a; a setting off a running feature (or an unconfigured credential) is MISMATCH",
      wrongVerdicts.length === 0, wrongVerdicts.map((key) => `${key}=${compareLines.get(key)?.[3]}`).join(" "));
    check("compare prints the stored value, the effective value (features, agentFork as a boolean, webglTerminals, configured) and the source",
      compareLines.get("features.tasks")?.slice(0, 3).join(" ") === "false true process" &&
        compareLines.get("integrations.slack.enabled")?.slice(0, 3).join(" ") === "false true settings" &&
        compareLines.get("agents.fork.enabled")?.[1] === "true" && compareLines.get("terminal.webgl")?.[1] === "true" &&
        compareLines.get("integrations.wechat.enabled")?.slice(0, 3).join(" ") === "\"maybe\" false settings(invalid)",
      ["features.tasks", "integrations.slack.enabled", "integrations.wechat.enabled"].map((key) => compareLines.get(key)?.join(" ")).join(" | "));
    check("compare's last line counts the mismatches", compared.out.endsWith("2 mismatch(es) on rows without an env override\n"),
      compared.out.trim().split("\n").at(-1));
    check("compare makes three GETs, each with the token and no Origin or Sec-Fetch-Site, and writes nothing",
      compareReqs.map((r) => `${r.method} ${r.url}`).sort().join(",") === "GET /api/config,GET /api/settings,GET /api/settings/status" &&
        compareReqs.every((r) => tokened(r) && clean(r)) && snapshot(srvDir) === srvSnapshot,
      compareReqs.map((r) => `${r.method} ${r.url}`).join(","));
    answer({ ...baseRoutes, "GET /api/settings/status": { status: 404, body: { error: "Not found." } } });
    const noStatus = runSettings(["compare", "--port", String(port), ...srvSd], NO_ENV);
    const statusLines = new Map(noStatus.out.split("\n").map((line) => line.split(/\s+/)).filter((cells) => KEYS.includes(cells[0]))
      .map((cells) => [cells[0], cells]));
    check("compare --port without the status route: the credential rows read n/a (effective-now -), a note on stderr, exit 0",
      noStatus.code === 0 && ["slack", "linear", "gmail", "gcal"].every((id) =>
        statusLines.get(`integrations.${id}.enabled`)?.at(-1) === "n/a" && statusLines.get(`integrations.${id}.enabled`)?.[2] === "effective-now=-") &&
        /GET \/api\/settings\/status/.test(noStatus.err) && noStatus.out.endsWith("1 mismatch(es) on rows without an env override\n"),
      `exit ${noStatus.code} ${noStatus.err.trim()}`);
    {
      // 3.13: an env REPORTS_DIR turns the report watcher on over a stored
      // false (the plugin's alias), so that row is env-decided: n/a, not MISMATCH.
      const rootRows = fakeRows.map((row) => (row.key === "paths.reportsDir"
        ? { ...row, value: "/fictional/reports", stored: null, source: "process" }
        : row.key === "integrations.reportWatch.enabled" ? { ...row, value: false, stored: false, source: "settings" } : row));
      answer({ ...baseRoutes, "GET /api/settings": ok({ ...settingsBody, rows: rootRows }),
        "GET /api/config": ok({ ...configBody, features: { ...features, reportsRoot: "/fictional/reports", reportWatch: true } }) });
      const rooted = runSettings(["compare", ...srvSd], NO_ENV);
      const rootedLine = rooted.out.split("\n").find((line) => line.startsWith("integrations.reportWatch.enabled "));
      check("compare: an env REPORTS_DIR decides reportWatch (a stored false under a running watcher reads n/a, the count unchanged)",
        rooted.code === 0 && /settings=false\s+effective-now=true\s+settings\s+n\/a$/.test(rootedLine || "") &&
          rooted.out.endsWith("2 mismatch(es) on rows without an env override\n"),
        `${rootedLine} | ${rooted.out.trim().split("\n").at(-1)}`);
      takeRequests();
    }
    answer({ "GET /api/config": ok(configBody) });
    const older = runSettings(["compare", ...srvSd], NO_ENV);
    const olderGet = runSettings(["get", "features.tasks", ...srvSd], NO_ENV);
    check("an older server (no /api/settings): compare and get exit 1 saying so",
      older.code === 1 && /answered 404.*older than 2\.9a/.test(older.err) && olderGet.code === 1, `exit ${older.code} ${older.err.trim()}`);
    takeRequests();

    // A path row goes out absolute (the caller's cwd and HOME), as offline.
    answer({ ...baseRoutes, "PATCH /api/settings": PATCHED("paths.reportsDir") });
    const relLive = runSettings(["set", "paths.reportsDir", "rel/reports", ...srvSd], NO_ENV, { cwd: callerCwd });
    const homeLive = runSettings(["set", "paths.workspacesDir", "~/ws", ...srvSd], { ...NO_ENV, HOME: callerHome });
    const pathBodies = takeRequests().map((r) => r.body);
    check("set (server) of a path row PATCHes it absolute: relative against the caller's cwd, ~/ as its HOME",
      relLive.code === 0 && homeLive.code === 0 &&
        pathBodies.join(" ") === `${JSON.stringify({ "paths.reportsDir": path.join(callerCwd, "rel", "reports") })} ` +
          `${JSON.stringify({ "paths.workspacesDir": path.join(callerHome, "ws") })}`,
      pathBodies.join(" "));
    // compare reads a stored ~ or relative path the same way.
    const pathRows = fakeRows.map((row) => (row.key === "paths.workspacesDir" ? { ...row, value: "~/ws", stored: "~/ws" } :
      row.key === "paths.reportsDir" ? { ...row, value: "rel/reports", stored: "rel/reports", source: "settings" } : row));
    const pathFeatures = { ...features, workspacesRoot: path.join(callerHome, "ws"), reportsRoot: path.join(callerCwd, "rel", "reports") };
    answer({ ...baseRoutes, "GET /api/settings": ok({ ...settingsBody, rows: pathRows }), "GET /api/config": ok({ ...configBody, features: pathFeatures }) });
    const pathCompare = runSettings(["compare", ...srvSd], { ...NO_ENV, HOME: callerHome }, { cwd: callerCwd });
    const verdictOf = (out, key) => out.split("\n").find((line) => line.startsWith(`${key} `))?.split(/\s+/).at(-1);
    check("compare resolves a stored path as set does: ~/ against HOME, relative against the cwd (both match)",
      pathCompare.code === 0 && verdictOf(pathCompare.out, "paths.workspacesDir") === "match" && verdictOf(pathCompare.out, "paths.reportsDir") === "match",
      `${verdictOf(pathCompare.out, "paths.workspacesDir")} ${verdictOf(pathCompare.out, "paths.reportsDir")} ${pathCompare.err.trim()}`);
    answer({ ...baseRoutes, "PATCH /api/settings": PATCHED("features.tasks") });
    takeRequests();

    // --port is tied to the state dir: the token goes only to the port its live
    // server.lock names, or with an explicit --state-dir.
    const otherDir = path.join(root, "settings-other-state");
    fs.mkdirSync(otherDir, { recursive: true });
    write(path.join(otherDir, "settings.json"), { version: 1, features: { tasks: false }, onboarding: { completedAt: null }, migratedFrom: "first-run" });
    write(path.join(otherDir, "api-token.header"), `x-scriptorium-token: ${FIXTURE.otherToken}\n`);
    write(path.join(otherDir, "server.lock"), JSON.stringify({ ...lock, port: port === 65535 ? port - 1 : port + 1 }));
    const otherEnv = { ...NO_ENV, SCRIPTORIUM_STATE_DIR: otherDir };
    const otherBefore = snapshot(otherDir);
    const offPort = [["compare"], ["get", "features.tasks"], ["set", "features.tasks", "true"]]
      .map((args) => runSettings([...args, "--port", String(port)], otherEnv));
    check("a --port off the port of the state dir's live server.lock, with no --state-dir: exit 2 for compare, get and set, no request, nothing written",
      offPort.every((r) => r.code === 2 && /is not the port of the server holding/.test(r.err)) && takeRequests().length === 0 &&
        snapshot(otherDir) === otherBefore, offPort.map((r) => `${r.code} ${r.err.trim()}`).join(" | "));
    const explicitOther = runSettings(["get", "features.tasks", "--port", String(port), "--state-dir", otherDir], NO_ENV);
    const explicitReqs = takeRequests();
    check("the same --port with --state-dir named explicitly: the request goes, with that state dir's token",
      explicitOther.code === 0 && explicitReqs.length === 1 && explicitReqs[0].headers["x-scriptorium-token"] === FIXTURE.otherToken,
      `exit ${explicitOther.code} ${explicitOther.err.trim()}`);
    const envMatch = runSettings(["compare", "--port", String(port)], { ...NO_ENV, SCRIPTORIUM_STATE_DIR: srvDir });
    const envMatchReqs = takeRequests();
    check("a --port equal to the state dir's live lock port (state dir from the env): the token goes, no note",
      envMatch.code === 0 && envMatchReqs.length === 3 && envMatchReqs.every(tokened) && !/is not sent/.test(envMatch.err),
      `exit ${envMatch.code} ${envMatch.err.trim()}`);
    const noneDir = path.join(root, "settings-none-state");
    fs.mkdirSync(noneDir, { recursive: true });
    write(path.join(noneDir, "settings.json"), { version: 1, features: { tasks: true }, onboarding: { completedAt: null }, migratedFrom: "first-run" });
    write(path.join(noneDir, "api-token.header"), `x-scriptorium-token: ${FIXTURE.noneToken}\n`);
    const noneBefore = snapshot(noneDir);
    const noneCompare = runSettings(["compare", "--port", String(port)], { ...NO_ENV, SCRIPTORIUM_STATE_DIR: noneDir });
    const noneReqs = takeRequests();
    check("compare --port while the env's state dir has no live lock: requests go without its token, and stderr says so",
      noneCompare.code === 0 && noneReqs.length === 3 && noneReqs.every((r) => !Object.hasOwn(r.headers, "x-scriptorium-token")) &&
        /API token is not sent to port/.test(noneCompare.err), `exit ${noneCompare.code} ${noneCompare.err.trim()}`);
    const noneExplicit = runSettings(["compare", "--port", String(port), "--state-dir", noneDir], NO_ENV);
    const noneExplicitReqs = takeRequests();
    check("compare --port with that state dir named by --state-dir: its token goes",
      noneExplicit.code === 0 && noneExplicitReqs.length === 3 && noneExplicitReqs.every((r) => r.headers["x-scriptorium-token"] === FIXTURE.noneToken),
      `exit ${noneExplicit.code} ${noneExplicit.err.trim()}`);
    const noneGet = runSettings(["get", "features.tasks", "--port", String(port), "--state-dir", noneDir], NO_ENV);
    const noneSet = runSettings(["set", "features.tasks", "false", "--port", String(port), "--state-dir", noneDir], NO_ENV);
    check("get and set --port at a live server while the state dir's own lock is none: exit 1, no request, never the file",
      noneGet.code === 1 && noneGet.out === "" && noneSet.code === 1 && takeRequests().length === 0 && snapshot(noneDir) === noneBefore,
      `${noneGet.code} ${noneGet.out.trim()} | ${noneSet.code} ${noneSet.err.trim()}`);

    // An offline set that a booting server races: server.lock turns live while
    // set takes settings.json.lock (a preload writes it at that open), so the
    // re-check under the lock refuses and nothing is written.
    const raceDir = path.join(root, "settings-race");
    fs.mkdirSync(raceDir, { recursive: true });
    const raceFile = path.join(raceDir, "settings.json");
    write(raceFile, { version: 1, features: { tasks: false }, onboarding: { completedAt: null }, migratedFrom: "first-run" });
    const racePreload = path.join(fakeDir, "race-preload.mjs");
    fs.writeFileSync(racePreload, [
      "import fs from \"node:fs\";",
      `const target = ${JSON.stringify(`${raceFile}.lock`)};`,
      `const lockFile = ${JSON.stringify(path.join(raceDir, "server.lock"))};`,
      `const record = ${JSON.stringify(JSON.stringify(lock))};`,
      "const open = fs.openSync;",
      "let fired = false;",
      "fs.openSync = function openSync(file, flags, ...rest) {",
      "  if (!fired && String(file) === target && flags === \"wx\") {",
      "    fired = true;",
      "    fs.writeFileSync(lockFile, record);",
      "  }",
      "  return open.call(this, file, flags, ...rest);",
      "};",
      "",
    ].join("\n"));
    const raceBefore = stamp(raceFile);
    const raced = runSettings(["set", "features.tasks", "true", "--state-dir", raceDir],
      { ...NO_ENV, NODE_OPTIONS: `--import=${pathToFileURL(racePreload).href}` });
    check("an offline set whose server.lock turns live while it takes settings.json.lock: exit 1 (a server started; retry to PATCH it), " +
      "settings.json unchanged, no lock left, no request",
      raced.code === 1 && /a server started; retry to PATCH it/.test(raced.err) && stamp(raceFile) === raceBefore &&
        only(raceDir, ["settings.json", "server.lock"]) && takeRequests().length === 0,
      `exit ${raced.code} ${raced.out.trim()} ${raced.err.trim()}`);

    fake.kill("SIGKILL");
    await new Promise((resolve) => (fake.exitCode !== null || fake.signalCode !== null ? resolve() : fake.once("exit", resolve)));
    fake = null;
    const goneGet = runSettings(["get", "features.tasks", ...srvSd], NO_ENV);
    const goneSet = runSettings(["set", "features.tasks", "true", ...srvSd], NO_ENV);
    check("once the server is gone (a stale lock), get reads settings.json and set writes it",
      goneGet.code === 0 && goneGet.out === "features.tasks stored=false\n" && goneSet.code === 0 &&
        goneSet.out === "set features.tasks (settings.json)\n" && readDoc(srvFile)?.features?.tasks === true,
      `${goneGet.code} ${goneGet.err.trim()} | ${goneSet.code} ${goneSet.err.trim()}`);
    const gone = runSettings(["compare", ...srvSd], NO_ENV);
    check("compare with no running server and no --port: exit 1", gone.code === 1 && /no running server/.test(gone.err), `exit ${gone.code}`);
    write(path.join(srvDir, "server.lock"), "not a lock");
    const garbled = snapshot(srvDir);
    const garbledGet = runSettings(["get", "features.tasks", ...srvSd], NO_ENV);
    const garbledSet = runSettings(["set", "features.tasks", "false", ...srvSd], NO_ENV);
    check("an unparseable server.lock: get reads the file (saying so), set refuses (exit 1) and writes nothing",
      garbledGet.code === 0 && /does not parse/.test(garbledGet.err) && garbledSet.code === 1 && /does not parse/.test(garbledSet.err) &&
        snapshot(srvDir) === garbled, `${garbledGet.code} | ${garbledSet.code} ${garbledSet.err.trim()}`);
  } finally {
    if (fake) fake.kill("SIGKILL");
  }

  const settingsUsage = [
    [[], "no command"],
    [["frobnicate"], "an unknown command"],
    [["toString"], "a command named like an Object.prototype member"],
    [["get"], "get without a key"],
    [["get", "nope.key"], "get of an unknown key"],
    [["get", "SCRIPTORIUM_TASKS"], "get of an env name, not a key"],
    [["set", "features.tasks"], "set without a value"],
    [["set", "features.tasks", "true", "extra"], "set with a stray argument"],
    [["preview", "extra"], "preview with a stray argument"],
    [["preview", "--port", "3777"], "--port on preview"],
    [["compare", "--mode", "dev"], "--mode on compare"],
    [["get", "features.tasks", "--plist", "x.plist"], "--plist on get"],
    // An existing file: node itself stops (exit 9) on a missing --env-file.
    [["set", "features.tasks", "true", "--env-file", stEnv], "--env-file on set"],
    [["preview", "--mode", "live"], "a --mode that is not primary, dev or probe"],
    [["get", "features.tasks", "--port", "0"], "--port 0"],
    [["get", "features.tasks", "--port", "abc"], "a --port that is not a number"],
    [["preview", "--launchd-base=1"], "a value on a boolean flag"],
    [["preview", "--bogus"], "an unknown option"],
    [["get", "features.tasks", "--state-dir"], "a flag without its value"],
    [["get", "features.tasks"], "two different state-dir spellings", { SCRIPTORIUM_STATE_DIR: stDir, REPORT_VIEWER_STATE_DIR: root }],
  ];
  const beforeUsage = snapshot(stDir);
  for (const [args, label, env = {}] of settingsUsage) {
    const result = runSettings(args, { ...NO_ENV, ...env });
    check(`settings.mjs usage error, exit 2: ${label}`, result.code === 2 && /usage: node scripts\/settings\.mjs/.test(result.err), `exit ${result.code}`);
  }
  check("settings.mjs usage errors write nothing", snapshot(stDir) === beforeUsage);
  check("no fixture credential or token in any settings.mjs or config.js output (stdout and stderr)", leaked() === 0, `${leaked()} value(s) printed`);
}

finish("state-cli");
