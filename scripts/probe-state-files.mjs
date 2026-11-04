// Unit probe for state-files.js (phase 2 increment 2.1): loadStateFile's six
// outcomes (missing, ok, quarantined, migrated, newer, and readOnly's corrupt),
// backups (0600, the migration chain, pruning to keepBackups, also with every
// copy in one frozen millisecond, an identical copy reused, a symlinked
// target), the problem reporter (queue before attach, cards
// after, log only for attach(null), card text naming paths, never content), and
// the workspace store on top of it: unknown keys at the top level, per
// workspace and per item survive a load and save while a route body's are
// dropped, a corrupt file is quarantined with a problem, and a newer file is
// never written. The notification store's top-level round-trip and newer mode
// ride along. 2.2a adds the four newer modes (readOnly, refuseNew, roundTrip,
// writeThrough: log line, card text and priority, and the quarantine of an
// unreadable newer file a writing store would overwrite), the corrupt-only
// legacy card key, and the STATE_FILES table's shape; 2.6a a row's optional
// keepBackups and a custom card's own priority; 2.2b its five rows' modes and
// versions. Pure: temp dirs only, no server boot. In probe-unit.sh.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { writeAtomicJson } from "../atomic-json.js";
import { createNotificationStore } from "../notification-store.js";
import {
  createStateProblemReporter,
  loadStateFile,
  NEWER_MODES,
  quarantineStateFile,
  STATE_FILES,
  stateFileRow,
  stateProblemCard,
  toFiniteNumber,
} from "../state-files.js";
import { createWorkspaceStore } from "../workspace-store.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

// Every byte a corrupt fixture carries is marked, so content leaking into a
// card or a log line is unambiguous.
const MARK = "state-files-probe-content";

const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
const modeOf = (file) => fsSync.statSync(file).mode & 0o777;
const siblings = (file, infix) =>
  fsSync.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${path.basename(file)}${infix}`));

function quietLog() {
  const lines = [];
  const push = (...args) => lines.push(args.map(String).join(" "));
  return { lines, log: { log: push, warn: push, error: push } };
}

function fakeStore() {
  const calls = [];
  return {
    calls,
    clearSystem: (key) => calls.push({ op: "clear", key }),
    reportSystem: (card) => calls.push({ op: "report", ...card }),
  };
}

function loaderCases(tmp) {
  const backupDir = path.join(tmp, "backups");
  const common = (extra = {}) => {
    const problems = [];
    const { lines, log } = quietLog();
    return {
      problems,
      lines,
      opts: {
        name: "fixture",
        version: 2,
        validate: (j) => (j && typeof j === "object" && Array.isArray(j.items) ? true : "items is not a list"),
        defaults: () => ({ items: [] }),
        backupDir,
        log,
        onProblem: (p) => problems.push(p),
        ...extra,
      },
    };
  };

  // --- missing ----------------------------------------------------------------
  {
    const file = path.join(tmp, "missing.json");
    const { problems, opts } = common();
    const r = loadStateFile(file, opts);
    check("missing: status missing, data = defaults(), no problem",
      r.status === "missing" && Array.isArray(r.data?.items) && r.data.items.length === 0 && problems.length === 0);
    check("missing: nothing created (no file, no backups dir)", !fsSync.existsSync(file) && !fsSync.existsSync(backupDir));
  }

  // --- ok ---------------------------------------------------------------------
  {
    const file = path.join(tmp, "ok.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: 2, items: [1], extra: { keep: true } }));
    const before = sha(file);
    const { problems, opts } = common();
    const r = loadStateFile(file, opts);
    check("ok: status ok, the parsed data (unknown keys included)",
      r.status === "ok" && r.data.items[0] === 1 && r.data.extra?.keep === true && problems.length === 0);
    check("ok: the file is untouched", sha(file) === before);
  }

  // --- corrupt: not JSON --------------------------------------------------------
  {
    const file = path.join(tmp, "torn.json");
    fsSync.writeFileSync(file, `{"version":2,"items":["${MARK}"`);
    const { problems, lines, opts } = common();
    const r = loadStateFile(file, opts);
    const q = r.problem?.quarantinedTo;
    check("corrupt JSON: status quarantined, data = defaults()", r.status === "quarantined" && r.data.items.length === 0);
    check("corrupt JSON: the quarantine path is returned and holds the bytes",
      typeof q === "string" && q.startsWith(`${file}.corrupt-`) && fsSync.readFileSync(q, "utf8").includes(MARK), String(q));
    check("corrupt JSON: the original path is gone (moved, not copied)", !fsSync.existsSync(file));
    check("corrupt JSON: onProblem fired exactly once with code corrupt and the name",
      problems.length === 1 && problems[0].code === "corrupt" && problems[0].name === "fixture" && problems[0].quarantinedTo === q);
    check("corrupt JSON: no log line quotes the file's content", !lines.some((l) => l.includes(MARK)), lines.join(" | "));
  }

  // --- corrupt: fails validation; cardKey carried --------------------------------
  {
    const file = path.join(tmp, "invalid.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: 2, items: MARK }));
    const { problems, opts } = common({ cardKey: "legacy-card-key" });
    const r = loadStateFile(file, opts);
    check("invalid shape: quarantined with the validator's reason",
      r.status === "quarantined" && siblings(file, ".corrupt-").length === 1 && problems[0]?.detail === "items is not a list",
      JSON.stringify(problems[0]?.detail));
    check("invalid shape: the problem carries the caller's cardKey", problems[0]?.cardKey === "legacy-card-key");
  }

  // --- corrupt: an unrecognised version -------------------------------------------
  {
    const file = path.join(tmp, "badversion.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: "two", items: [] }));
    const { opts } = common();
    const r = loadStateFile(file, opts);
    check("a non-integer version is quarantined, not migrated", r.status === "quarantined" && !fsSync.existsSync(backupDir));
  }

  // --- older: backup at 0600 first, then the migration chain in order ---------------
  {
    const file = path.join(tmp, "older.json");
    const rawText = `${JSON.stringify({ version: 0, list: ["a"], kept: 1 })}\n`;
    fsSync.writeFileSync(file, rawText);
    const before = sha(file);
    const order = [];
    const { problems, opts } = common({
      migrations: {
        0: (d) => {
          order.push(0);
          return { ...d, version: 1, items: d.list };
        },
        1: (d) => {
          order.push(1);
          return { ...d, version: 2, items: [...d.items, "b"] };
        },
      },
    });
    const r = loadStateFile(file, opts);
    const backups = fsSync.existsSync(backupDir) ? fsSync.readdirSync(backupDir).filter((n) => n.startsWith("older.json.v0.")) : [];
    check("older: status migrated, migrations ran 0 then 1",
      r.status === "migrated" && order.join(",") === "0,1" && r.data.items.join(",") === "a,b" && r.data.kept === 1, JSON.stringify(r.data));
    check("older: one raw backup <base>.v0.<ts> under backupDir", backups.length === 1, backups.join(","));
    const backupPath = path.join(backupDir, backups[0] || "none");
    check("older: the backup is byte-identical to the file and 0600",
      fsSync.existsSync(backupPath) && fsSync.readFileSync(backupPath, "utf8") === rawText && modeOf(backupPath) === 0o600,
      fsSync.existsSync(backupPath) ? modeOf(backupPath).toString(8) : "absent");
    check("older: the file itself is untouched (the caller persists)", sha(file) === before);
    check("older: no problem raised for a clean migration", problems.length === 0);
    check("older: the backups dir is private (0700)", modeOf(backupDir) === 0o700, modeOf(backupDir).toString(8));
    loadStateFile(file, common({ migrations: opts.migrations }).opts);
    check("older: an identical newest backup is reused, not copied again",
      fsSync.readdirSync(backupDir).filter((n) => n.startsWith("older.json.v0.")).length === 1);
  }

  // --- unversioned reads as v0; a missing step passes through ------------------------
  {
    const file = path.join(tmp, "unversioned.json");
    fsSync.writeFileSync(file, JSON.stringify({ items: ["x"] }));
    const { opts } = common();
    const r = loadStateFile(file, opts);
    check("no version field: migrated from v0 with a backup, data passed through",
      r.status === "migrated" && r.data.items[0] === "x" &&
        fsSync.readdirSync(backupDir).some((n) => n.startsWith("unversioned.json.v0.")));
  }

  // --- minVersion: below it (version-less included) is an unrecognised version ------
  {
    const below = path.join(tmp, "minversion.json");
    fsSync.writeFileSync(below, JSON.stringify({ items: ["x"] }));
    const { problems, opts } = common({ minVersion: 1 });
    const r = loadStateFile(below, opts);
    check("minVersion: a version-less file is quarantined as an unrecognised version, never backed up or migrated",
      r.status === "quarantined" && problems[0]?.detail === "has an unrecognised version" &&
        !fsSync.readdirSync(backupDir).some((n) => n.startsWith("minversion.json.")),
      JSON.stringify(problems[0]?.detail));
    const atMin = path.join(tmp, "atminversion.json");
    fsSync.writeFileSync(atMin, JSON.stringify({ version: 1, items: ["y"] }));
    const r2 = loadStateFile(atMin, common({ minVersion: 1 }).opts);
    check("minVersion: a file at it still migrates with a backup", r2.status === "migrated" && r2.data.items[0] === "y" &&
      fsSync.readdirSync(backupDir).some((n) => n.startsWith("atminversion.json.v1.")));
  }

  // --- a migration that throws quarantines --------------------------------------------
  {
    const file = path.join(tmp, "badmigrate.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: 1, items: [] }));
    const { problems, opts } = common({ migrations: { 1: () => { throw new Error(MARK); } } });
    const r = loadStateFile(file, opts);
    check("a migration that throws: quarantined, the backup kept, the reason names the step",
      r.status === "quarantined" && problems[0]?.detail?.includes("v1") && !problems[0]?.detail?.includes(MARK) &&
        fsSync.readdirSync(backupDir).some((n) => n.startsWith("badmigrate.json.v1.")),
      JSON.stringify(problems[0]?.detail));
  }

  // --- newer: no write, no quarantine, a newer problem --------------------------------
  {
    const file = path.join(tmp, "newer.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: 3, items: [7], future: "field" }));
    const before = sha(file);
    const mtime = fsSync.statSync(file).mtimeMs;
    const { problems, opts } = common();
    const r = loadStateFile(file, opts);
    check("newer: status newer, the validated data served", r.status === "newer" && r.data?.items[0] === 7 && r.data.future === "field");
    check("newer: the file is untouched (sha256 and mtime), nothing quarantined or backed up",
      sha(file) === before && fsSync.statSync(file).mtimeMs === mtime && siblings(file, ".corrupt-").length === 0 &&
        !fsSync.readdirSync(backupDir).some((n) => n.startsWith("newer.json.")));
    check("newer: one problem, code newer, both versions named",
      problems.length === 1 && problems[0].code === "newer" && problems[0].version === 3 && problems[0].supported === 2);
    const invalidFile = path.join(tmp, "newer-invalid.json");
    fsSync.writeFileSync(invalidFile, JSON.stringify({ version: 9, items: "not-a-list" }));
    const r2 = loadStateFile(invalidFile, common().opts);
    check("newer and invalid: data null, still never quarantined",
      r2.status === "newer" && r2.data === null && siblings(invalidFile, ".corrupt-").length === 0 && fsSync.existsSync(invalidFile));
  }

  // --- newer modes: a writing store's unreadable newer file is moved aside --------------
  for (const mode of NEWER_MODES) {
    const writes = mode === "roundTrip" || mode === "writeThrough";
    const valid = path.join(tmp, `newer-${mode}.json`);
    fsSync.writeFileSync(valid, JSON.stringify({ version: 3, items: [1], future: "kept" }));
    const before = sha(valid);
    const { problems, lines, opts } = common({ newerMode: mode, cardKey: "legacy-corrupt-key" });
    const r = loadStateFile(valid, opts);
    check(`newer (${mode}): served, untouched, one newer problem carrying the mode`,
      r.status === "newer" && r.data?.future === "kept" && sha(valid) === before && siblings(valid, ".corrupt-").length === 0 &&
        problems.length === 1 && problems[0].code === "newer" && problems[0].mode === mode);
    const logged = lines.find((l) => l.includes("newer version")) || "";
    check(`newer (${mode}): the log line says what this version does with it`,
      writes ? /keeping/.test(logged) && !/not saving/.test(logged) : /not saving/.test(logged), logged);
    const card = stateProblemCard(problems[0]);
    check(`newer (${mode}): its card is state-file:<name>:newer (the legacy key is the corrupt card's only), ${writes ? "fyi" : "action"}`,
      card.key === "state-file:fixture:newer" && card.priority === (writes ? "fyi" : "action") &&
        (writes ? /keeps saving it/.test(card.body) : /state\.mjs restore fixture/.test(card.body)),
      `${card.key} ${card.priority}: ${card.body}`);

    const invalid = path.join(tmp, `newer-${mode}-invalid.json`);
    fsSync.writeFileSync(invalid, JSON.stringify({ version: 3, items: "not-a-list" }));
    const bad = common({ newerMode: mode, cardKey: "legacy-corrupt-key" });
    const r2 = loadStateFile(invalid, bad.opts);
    if (writes) {
      check(`newer and invalid (${mode}): quarantined before the store writes over it, under the legacy corrupt key`,
        r2.status === "quarantined" && !fsSync.existsSync(invalid) && siblings(invalid, ".corrupt-").length === 1 &&
          bad.problems.length === 1 && stateProblemCard(bad.problems[0]).key === "legacy-corrupt-key");
    } else {
      check(`newer and invalid (${mode}): data null, never moved`,
        r2.status === "newer" && r2.data === null && fsSync.existsSync(invalid) && siblings(invalid, ".corrupt-").length === 0);
    }
  }
  {
    const file = path.join(tmp, "newer-unknown-mode.json");
    fsSync.writeFileSync(file, JSON.stringify({ version: 3, items: [] }));
    const { problems, opts } = common({ newerMode: "sometimes" });
    loadStateFile(file, opts);
    check("newer: an unknown newerMode acts as readOnly", problems[0]?.mode === "readOnly");
  }

  // --- readOnly: only classifies ---------------------------------------------------
  {
    const roDir = path.join(tmp, "ro");
    fsSync.mkdirSync(roDir);
    const roBackups = path.join(roDir, "backups");
    const torn = path.join(roDir, "torn.json");
    fsSync.writeFileSync(torn, "{");
    const old = path.join(roDir, "old.json");
    fsSync.writeFileSync(old, JSON.stringify({ version: 1, items: [] }));
    const listing = () => fsSync.readdirSync(roDir).sort().join(",");
    const before = listing();
    const { problems, opts } = common({ readOnly: true, backupDir: roBackups });
    const a = loadStateFile(torn, opts);
    const b = loadStateFile(old, opts);
    check("readOnly: a corrupt file classifies as corrupt and is not renamed",
      a.status === "corrupt" && fsSync.existsSync(torn) && a.problem?.quarantinedTo === null && problems[0]?.code === "corrupt");
    check("readOnly: an older file migrates in memory with no backup copy",
      b.status === "migrated" && !fsSync.existsSync(roBackups) && !b.backupTo);
    check("readOnly: the directory listing is unchanged", listing() === before, listing());
  }

  // --- pruning to keepBackups ---------------------------------------------------------
  {
    const pruneDir = path.join(tmp, "prune");
    fsSync.mkdirSync(pruneDir);
    const file = path.join(pruneDir, "p.json");
    const kept = path.join(pruneDir, "backups");
    // An unrelated base in the same dir must survive another base's pruning.
    fsSync.mkdirSync(kept, { recursive: true });
    fsSync.writeFileSync(path.join(kept, "other.json.v0.2000-01-01T00-00-00-000Z"), "{}");
    // Twelve loads in a tight loop: several land in one millisecond, so names
    // collide and take -2, -3, ... suffixes; the newest three must still win.
    for (let i = 0; i < 12; i += 1) {
      fsSync.writeFileSync(file, JSON.stringify({ version: 1, items: [i] }));
      loadStateFile(file, common({ backupDir: kept, keepBackups: 3 }).opts);
    }
    const left = fsSync.readdirSync(kept).filter((n) => n.startsWith("p.json.v1."));
    const contents = left
      .map((n) => JSON.parse(fsSync.readFileSync(path.join(kept, n), "utf8")).items[0])
      .sort((a, b) => a - b);
    check("pruning keeps the newest keepBackups copies of a base (same-millisecond names included)",
      left.length === 3 && contents.join(",") === "9,10,11", `${left.length}: ${contents.join(",")} (${left.join(" ")})`);
    check("pruning leaves another base's backups alone", fsSync.existsSync(path.join(kept, "other.json.v0.2000-01-01T00-00-00-000Z")));

    // The same twelve loads with the clock frozen, so every one lands in one
    // millisecond whatever the disk's speed: pruning frees the unsuffixed and
    // low names on the way, and a later copy that reused one would sort before
    // the copies it is newer than and be the next prune's victim.
    const frozenDir = path.join(pruneDir, "frozen");
    const RealDate = Date;
    const frozenAt = RealDate.now();
    globalThis.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [frozenAt]));
      }

      static now() {
        return frozenAt;
      }
    };
    try {
      for (let i = 0; i < 12; i += 1) {
        fsSync.writeFileSync(file, JSON.stringify({ version: 1, items: [i] }));
        loadStateFile(file, common({ backupDir: frozenDir, keepBackups: 3 }).opts);
      }
    } finally {
      globalThis.Date = RealDate;
    }
    const frozenLeft = fsSync.readdirSync(frozenDir).sort();
    const frozenContents = frozenLeft
      .map((n) => JSON.parse(fsSync.readFileSync(path.join(frozenDir, n), "utf8")).items[0])
      .sort((a, b) => a - b);
    check("pruning keeps the newest keepBackups copies when every load lands in one millisecond (a freed lower suffix is never reused)",
      frozenLeft.length === 3 && frozenContents.join(",") === "9,10,11" && frozenLeft.every((n) => /-1[012]$/.test(n)),
      `${frozenLeft.length}: ${frozenContents.join(",")} (${frozenLeft.join(" ")})`);

    // Copies stamped in the future (a clock set back, another machine's state
    // dir) never make pruning take the copy just written.
    const futureDir = path.join(pruneDir, "future");
    fsSync.mkdirSync(futureDir);
    for (let d = 1; d <= 5; d += 1) {
      fsSync.writeFileSync(path.join(futureDir, `f.json.v1.2099-01-0${d}T00-00-00-000Z`), `{"d":${d}}`);
    }
    const futureFile = path.join(pruneDir, "f.json");
    fsSync.writeFileSync(futureFile, JSON.stringify({ version: 1, items: ["now"] }));
    const fr = loadStateFile(futureFile, common({ backupDir: futureDir, keepBackups: 5 }).opts);
    check("pruning never deletes the copy it just wrote (future-dated copies present)",
      fr.status === "migrated" && fr.backupTo && fsSync.existsSync(fr.backupTo) &&
        fsSync.readFileSync(fr.backupTo, "utf8").includes("now") && fsSync.readdirSync(futureDir).length === 5,
      `${fr.backupTo} ${fsSync.readdirSync(futureDir).join(",")}`);
  }

  // --- the backup is byte-exact, even for bytes that are not UTF-8 ------------------
  {
    const file = path.join(tmp, "latin1.json");
    const original = Buffer.concat([Buffer.from('{"items":["caf'), Buffer.from([0xe9]), Buffer.from('"]}')]);
    fsSync.writeFileSync(file, original);
    const r = loadStateFile(file, common().opts);
    check("older: the backup holds the exact original bytes (not a UTF-8 re-encoding)",
      r.status === "migrated" && r.backupTo && Buffer.compare(fsSync.readFileSync(r.backupTo), original) === 0);
  }

  // --- quarantineStateFile and toFiniteNumber ---------------------------------------
  {
    const file = path.join(tmp, "unusable.json");
    fsSync.writeFileSync(file, `{"version":2,"items":["${MARK}"]}`);
    const problems = [];
    const { lines, log } = quietLog();
    const p = quarantineStateFile(file, { name: "fixture", log, onProblem: (x) => problems.push(x), detail: "could not be loaded (TypeError)" });
    check("quarantineStateFile: moved aside, one corrupt problem, no content in the log",
      !fsSync.existsSync(file) && p.quarantinedTo && fsSync.existsSync(p.quarantinedTo) && problems.length === 1 &&
        problems[0].code === "corrupt" && !lines.some((l) => l.includes(MARK)));
    const hostile = JSON.parse('{"a":{"toString":1},"b":{"valueOf":1,"toString":1},"c":[5],"d":"12","e":"x","f":true}');
    let threw = false;
    let got = [];
    try {
      got = ["a", "b", "c", "d", "e", "f"].map((k) => toFiniteNumber(hostile[k]));
    } catch {
      threw = true;
    }
    check("toFiniteNumber never throws and keeps only numbers and numeric strings",
      !threw && got.join(",") === "0,0,0,12,0,0" && toFiniteNumber(7.5) === 7.5 && Number.isNaN(toFiniteNumber(undefined, NaN)),
      got.join(","));
  }

  // --- a symlinked target: read through the link, written through the link ------------
  {
    const linkDir = path.join(tmp, "link");
    const realDir = path.join(tmp, "real");
    fsSync.mkdirSync(linkDir);
    fsSync.mkdirSync(realDir);
    const real = path.join(realDir, "s.json");
    const link = path.join(linkDir, "s.json");
    fsSync.writeFileSync(real, JSON.stringify({ version: 1, items: ["linked"] }));
    fsSync.symlinkSync(real, link);
    const linkBackups = path.join(linkDir, "backups");
    const r = loadStateFile(link, common({ backupDir: linkBackups }).opts);
    const copies = fsSync.existsSync(linkBackups) ? fsSync.readdirSync(linkBackups) : [];
    const copy = copies[0] ? path.join(linkBackups, copies[0]) : null;
    check("symlink: loads through the link and backs up the real bytes as a regular file",
      r.status === "migrated" && r.data.items[0] === "linked" && copy && !fsSync.lstatSync(copy).isSymbolicLink() &&
        fsSync.readFileSync(copy, "utf8").includes("linked"));
    writeAtomicJson(link, { version: 2, items: r.data.items });
    check("symlink: the caller's save writes through the link (link intact, real file updated)",
      fsSync.lstatSync(link).isSymbolicLink() && JSON.parse(fsSync.readFileSync(real, "utf8")).version === 2);
  }
}

function tableCases() {
  const docs = new Set(fsSync.readdirSync(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "docs", "agents")));
  const names = STATE_FILES.map((r) => r.name);
  const files = STATE_FILES.map((r) => r.file);
  // Backups and quarantines share STATE_DIR/backups by base name, so a base
  // name is unique too (a plugin's file, plugins/<id>/<name>.json, included).
  const bases = files.map((f) => path.basename(String(f)));
  check("STATE_FILES: unique names, files and base names",
    new Set(names).size === names.length && new Set(files).size === files.length && new Set(bases).size === bases.length);
  const bad = STATE_FILES.filter(
    (r) =>
      !/^[a-z][a-z0-9-]*$/.test(r.name) ||
      typeof r.file !== "string" || !/^(plugins\/[a-z][a-z0-9-]*\/)?[^/]+\.json$/.test(r.file) ||
      !Number.isInteger(r.version) || r.version < 1 ||
      (r.minVersion !== undefined && (!Number.isInteger(r.minVersion) || r.minVersion < 0 || r.minVersion > r.version)) ||
      !NEWER_MODES.includes(r.newer) ||
      (r.cardKey !== undefined && typeof r.cardKey !== "string") ||
      (r.keepBackups !== undefined && (!Number.isInteger(r.keepBackups) || r.keepBackups < 1)) ||
      !docs.has(r.doc),
  );
  check("STATE_FILES: each row has a name, a top-level .json file (or a plugin's, plugins/<id>/<name>.json), a version >= 1 (a minVersion, if any, at most it), a known newer mode, a keepBackups (if any) >= 1 and an existing owner doc",
    bad.length === 0, bad.map((r) => `${r.name}${docs.has(r.doc) ? "" : ` (no docs/agents/${r.doc})`}`).join(","));
  check("STATE_FILES: the rows are frozen", Object.isFrozen(STATE_FILES) && STATE_FILES.every((r) => Object.isFrozen(r)));
  let threw = false;
  try {
    stateFileRow("no-such-file");
  } catch {
    threw = true;
  }
  check("stateFileRow: a row by name; an unknown name throws", stateFileRow("terminals").newer === "writeThrough" && threw);
  // 2.2b's rows keep each store's old version rules: notif state and the DND
  // config take any version (none included), the others their minVersion.
  const modes2b = {
    "slack-notif-state": ["readOnly", 6, undefined],
    "slack-user-names": ["readOnly", 1, 1],
    "slack-search-history": ["readOnly", 2, 1],
    "pr-reviews": ["readOnly", 1, 1],
    "notifications-config": ["roundTrip", 1, undefined],
  };
  const off2b = Object.entries(modes2b).filter(([name, [newer, version, minVersion]]) => {
    const row = STATE_FILES.find((r) => r.name === name);
    return !row || row.newer !== newer || row.version !== version || row.minVersion !== minVersion;
  });
  check("STATE_FILES: 2.2b's rows (DND config roundTrip, the Slack and Reviews stores readOnly) with their versions and minVersions",
    off2b.length === 0, off2b.map(([name]) => name).join(","));
}

function reporterCases() {
  const problem = (name, code, extra = {}) => ({ name, code, file: `/state/${name}.json`, ...extra });

  // Queue before attach, flush after it, in order; clearSystem precedes reportSystem.
  {
    const { lines, log } = quietLog();
    const reporter = createStateProblemReporter({ log });
    const store = fakeStore();
    reporter.onProblem(problem("workspaces", "corrupt", { quarantinedTo: "/state/workspaces.json.corrupt-1" }));
    reporter.onProblem(problem("tasks", "corrupt", { cardKey: "tasks-state-corrupt:tasks.json", quarantinedTo: "/state/tasks.json.corrupt-2" }));
    check("reporter: nothing delivered before attach", store.calls.length === 0);
    reporter.attach(store);
    const ops = store.calls.map((c) => `${c.op}:${c.key}`);
    check("reporter: attach flushes the queue in order, clear before report",
      ops.join(",") ===
        "clear:state-file:workspaces:corrupt,report:state-file:workspaces:corrupt,clear:tasks-state-corrupt:tasks.json,report:tasks-state-corrupt:tasks.json",
      ops.join(","));
    check("reporter: the card key defaults to state-file:<name>:<code> and honours cardKey",
      store.calls[1].key === "state-file:workspaces:corrupt" && store.calls[3].key === "tasks-state-corrupt:tasks.json");
    check("reporter: an action-priority card naming the quarantine path",
      store.calls[1].priority === "action" && store.calls[1].body.includes("/state/workspaces.json.corrupt-1") &&
        store.calls[1].title.includes("workspaces.json"));
    reporter.onProblem(problem("usage", "newer", { version: 2, supported: 1 }));
    check("reporter: a problem after attach is delivered at once",
      store.calls.length === 6 && store.calls[5].key === "state-file:usage:newer" && store.calls[5].body.includes("v2"));
    reporter.onProblem(problem("terminals", "newer", { version: 3, supported: 2, mode: "writeThrough", cardKey: "terminal-registry-corrupt" }));
    const custom = stateProblemCard({ name: "config", code: "diagnostics", cardKey: "config-diagnostics", title: "T", body: "B" });
    check("stateProblemCard: a problem with its own title and body keeps its cardKey, title and body (any code)",
      custom.key === "config-diagnostics" && custom.title === "T" && custom.body === "B");
    const fyi = stateProblemCard({ name: "secrets", code: "imported", cardKey: "secrets-imported", title: "T", body: "B", priority: "fyi" });
    check("stateProblemCard: a custom card keeps the priority it names ({title, body, priority: \"fyi\"} is fyi)",
      fyi.key === "secrets-imported" && fyi.title === "T" && fyi.body === "B" && fyi.priority === "fyi", JSON.stringify(fyi));
    check("stateProblemCard: a custom card without a priority names none (the reporter raises it as action, as before)",
      custom.priority === undefined && Object.keys(custom).filter((k) => custom[k] !== undefined).sort().join(",") === "body,key,title",
      JSON.stringify(custom));
    check("reporter: a writing store's newer card is fyi, keyed state-file:<name>:newer despite a legacy cardKey",
      store.calls[7]?.key === "state-file:terminals:newer" && store.calls[7]?.priority === "fyi" && store.calls[5].priority === "action");
    check("reporter: an attached store logs no not-carded line", !lines.some((l) => l.includes("no card")));
    const customProblem = { name: "secrets", code: "imported", type: "secrets-imported", cardKey: "secrets-imported", title: "T", body: "B" };
    reporter.onProblem({ ...customProblem, priority: "fyi" });
    const raisedFyi = store.calls.at(-1);
    reporter.onProblem({ ...customProblem, cardKey: "custom-no-priority" });
    const raisedPlain = store.calls.at(-1);
    check("reporter: a custom card is raised with its own priority (fyi), one without one as action, each under its cardKey and type",
      raisedFyi?.key === "secrets-imported" && raisedFyi.priority === "fyi" && raisedFyi.type === "secrets-imported" &&
        raisedPlain?.key === "custom-no-priority" && raisedPlain.priority === "action",
      `${raisedFyi?.key} ${raisedFyi?.priority}, ${raisedPlain?.key} ${raisedPlain?.priority}`);
  }

  // attach(null): the queue drains to the log only; later problems log too.
  {
    const { lines, log } = quietLog();
    const reporter = createStateProblemReporter({ log });
    reporter.onProblem(problem("notifications", "corrupt", { quarantinedTo: "/state/notifications.json.corrupt-3" }));
    reporter.attach(null);
    reporter.onProblem(problem("slack-wake", "corrupt", { quarantinedTo: null }));
    check("reporter: attach(null) logs each queued and later problem, and raises no card",
      lines.length === 2 && lines[0].includes("notifications.json.corrupt-3") && lines[1].includes("slack-wake.json"),
      lines.join(" | "));
  }

  // A throwing store never breaks the caller.
  {
    const { lines, log } = quietLog();
    const reporter = createStateProblemReporter({ log });
    reporter.attach({ clearSystem() {}, reportSystem() { throw new Error("boom"); } });
    let threw = false;
    try {
      reporter.onProblem(problem("usage", "corrupt", { quarantinedTo: "/x" }));
    } catch {
      threw = true;
    }
    check("reporter: a store that throws is logged, not rethrown", !threw && lines.some((l) => l.includes("boom")));
  }

  // Card text never carries content.
  {
    const card = stateProblemCard({ name: "w", code: "corrupt", file: "/s/w.json", quarantinedTo: "/s/w.json.corrupt-9", detail: MARK });
    check("card: names the file and the quarantine path, never the detail/content",
      card.body.includes("/s/w.json.corrupt-9") && !JSON.stringify(card).includes(MARK));
  }
}

async function workspaceStoreCases(tmp) {
  const stateDir = path.join(tmp, "ws-state");
  fsSync.mkdirSync(stateDir);
  const registryPath = path.join(stateDir, "workspaces.json");
  const wsRoot = path.join(stateDir, "dirs");
  const problems = [];
  const { log } = quietLog();
  const mk = () =>
    createWorkspaceStore({
      stateDir,
      registryPath,
      workspacesRoot: wsRoot,
      logger: log,
      onStateProblem: (p) => problems.push(p),
      config: { saveDebounceMs: 5 },
    });

  // Unknown keys at all three levels survive a load and a save.
  const fixture = {
    version: 1,
    futureTop: { nested: [1, 2, { deep: true }] },
    globalSeq: 4,
    order: ["ws_a"],
    workspaces: [
      {
        id: "ws_a",
        name: "A",
        futureWorkspace: "kept",
        items: [
          { id: "it_1", type: "file", ref: { path: path.join(tmp, "f.md") }, title: "f", health: "ok", addedSeq: 2, futureItem: { x: 1 } },
          { id: "it_2", type: "report", ref: {}, title: "dropped type" },
        ],
        createdSeq: 1,
        updatedSeq: 3,
      },
    ],
  };
  fsSync.writeFileSync(registryPath, JSON.stringify(fixture));
  const store = mk();
  store.update("ws_a", { name: "A2", bogus: "route-key" });
  const created = store.create({ name: "B", bogusTop: 1, items: [{ type: "file", ref: { path: path.join(tmp, "g.md") }, bogusItem: 2 }] });
  store.addItem("ws_a", { type: "iframe", ref: { url: "https://example.invalid" }, bogusAdded: 3 });
  store.flush();
  const saved = JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
  const a = saved.workspaces.find((w) => w.id === "ws_a");
  const b = saved.workspaces.find((w) => w.id === created.id);
  check("workspaces: an unknown top-level key survives load + save byte-for-byte",
    JSON.stringify(saved.futureTop) === JSON.stringify(fixture.futureTop));
  check("workspaces: the top-level key order is kept (unknown key in its place)",
    Object.keys(saved).join(",") === "version,futureTop,globalSeq,order,workspaces", Object.keys(saved).join(","));
  check("workspaces: an unknown workspace key survives", a?.futureWorkspace === "kept" && a?.name === "A2");
  check("workspaces: an unknown item key survives",
    JSON.stringify(a?.items.find((it) => it.id === "it_1")?.futureItem) === JSON.stringify({ x: 1 }));
  check("workspaces: an unknown item TYPE is still dropped", !a?.items.some((it) => it.id === "it_2"));
  check("workspaces: route bodies' unknown keys are dropped (update, create, create items, addItem)",
    !("bogus" in a) && !("bogusTop" in b) && !b.items.some((it) => "bogusItem" in it) && !a.items.some((it) => "bogusAdded" in it),
    JSON.stringify({ a: Object.keys(a), b: Object.keys(b) }));
  check("workspaces: a clean load raised no problem", problems.length === 0);
  check("workspaces: the saved file is 0600", modeOf(registryPath) === 0o600);
  const flushed = store.flush();
  check("workspaces: flush() with nothing pending is a no-op that answers ok", flushed?.ok === true);
  store.shutdown();

  // A malformed `order` is repaired, not quarantined (restore rebuilds it).
  problems.length = 0;
  fsSync.writeFileSync(registryPath, JSON.stringify({ version: 1, globalSeq: 3, order: null, workspaces: [{ id: "ws_o", name: "O", createdSeq: 1, items: [] }] }));
  const orderStore = mk();
  check("workspaces: order: null loads its workspaces with no quarantine",
    orderStore.list().map((w) => w.id).join(",") === "ws_o" && problems.length === 0 && siblings(registryPath, ".corrupt-").length === 0);
  orderStore.shutdown();

  // Numbers a crafted file makes Number() throw on never crash the factory.
  const hostileText =
    '{"version":1,"globalSeq":{"toString":1},"order":["ws_h"],"workspaces":[{"id":"ws_h","name":"H","createdSeq":{"valueOf":1,"toString":1},"items":[{"id":"it_h","type":"iframe","ref":{},"addedSeq":{"toString":1}}]}]}';
  fsSync.writeFileSync(registryPath, hostileText);
  let hostileThrew = false;
  let hostileStore = null;
  try {
    hostileStore = mk();
  } catch {
    hostileThrew = true;
  }
  check("workspaces: a crafted numeric field does not throw out of the factory (the boot survives)",
    !hostileThrew && hostileStore?.get("ws_h")?.createdSeq === 0);
  hostileStore?.shutdown();
  fsSync.rmSync(registryPath, { force: true });

  // A corrupt file is quarantined with a problem, never overwritten in place.
  fsSync.writeFileSync(registryPath, `{"version":1,"workspaces":[{"id":"${MARK}"`);
  const corruptStore = mk();
  const quarantined = siblings(registryPath, ".corrupt-");
  check("workspaces: a corrupt file is quarantined and reported once",
    quarantined.length === 1 && problems.length === 1 && problems[0].code === "corrupt" && problems[0].name === "workspaces");
  check("workspaces: the store booted empty from it", corruptStore.list().length === 0);
  corruptStore.create({ name: "after" });
  corruptStore.flush();
  check("workspaces: the quarantined copy keeps the corrupt bytes after the next save",
    fsSync.readFileSync(path.join(stateDir, quarantined[0]), "utf8").includes(MARK) &&
      !fsSync.readFileSync(registryPath, "utf8").includes(MARK));
  corruptStore.shutdown();

  // A newer file is served, and never written (save answers ok without writing).
  fsSync.writeFileSync(registryPath, JSON.stringify({ ...fixture, version: 2 }));
  const before = sha(registryPath);
  problems.length = 0;
  const newerStore = mk();
  newerStore.create({ name: "not saved" });
  newerStore.update("ws_a", { name: "renamed" });
  const flushResult = newerStore.flush();
  newerStore.shutdown();
  check("workspaces: a newer file is served from memory", newerStore.get("ws_a")?.name === "renamed");
  check("workspaces: a newer file is never written (sha256 unchanged after mutations, flush and shutdown)",
    sha(registryPath) === before && flushResult?.ok === true);
  check("workspaces: a newer file raises one newer problem, no quarantine",
    problems.length === 1 && problems[0].code === "newer" && siblings(registryPath, ".corrupt-").length === 1);
}

function notificationStoreCases(tmp) {
  const stateDir = path.join(tmp, "notif-state");
  fsSync.mkdirSync(stateDir);
  const live = path.join(stateDir, "notifications.json");
  const hist = path.join(stateDir, "notifications-history.json");
  const { log } = quietLog();
  const problems = [];
  fsSync.writeFileSync(live, JSON.stringify({ version: 1, globalSeq: 0, entities: [], futureLive: [1] }));
  fsSync.writeFileSync(hist, JSON.stringify({ version: 1, history: [], futureHistory: "h" }));
  const store = createNotificationStore({ stateDir, logger: log, now: () => 1, onStateProblem: (p) => problems.push(p) });
  store.ingest("test", [{ localId: "e1", priority: "action", ts: 1 }]);
  store.flush();
  store.shutdown();
  const liveSaved = JSON.parse(fsSync.readFileSync(live, "utf8"));
  const histSaved = JSON.parse(fsSync.readFileSync(hist, "utf8"));
  check("notifications: unknown top-level keys survive in both files",
    JSON.stringify(liveSaved.futureLive) === "[1]" && histSaved.futureHistory === "h" && liveSaved.entities.length === 1);

  fsSync.writeFileSync(hist, JSON.stringify({ version: 5, history: [] }));
  const liveBefore = sha(live);
  const histBefore = sha(hist);
  const newer = createNotificationStore({ stateDir, logger: log, now: () => 2, onStateProblem: (p) => problems.push(p) });
  newer.ingest("test", [{ localId: "e2", priority: "action", ts: 2 }]);
  const flushed = newer.flush();
  newer.shutdown();
  check("notifications: a newer history file makes both files read-only (no write, flush ok)",
    sha(live) === liveBefore && sha(hist) === histBefore && flushed?.ok === true);
  check("notifications: the newer file raised a newer problem under its own name",
    problems.some((p) => p.code === "newer" && p.name === "notifications-history"));

  fsSync.writeFileSync(live, '{"version":1,"globalSeq":{"toString":1},"entities":[{"id":"test:h","seq":{"toString":1}}]}');
  let notifThrew = false;
  try {
    createNotificationStore({ stateDir, logger: log, now: () => 3, onStateProblem: (p) => problems.push(p) }).shutdown();
  } catch {
    notifThrew = true;
  }
  check("notifications: a crafted numeric field does not throw out of the factory", !notifThrew);

  fsSync.writeFileSync(live, `{"entities": "${MARK}"}`);
  fsSync.writeFileSync(hist, JSON.stringify({ version: 1, history: [] }));
  problems.length = 0;
  const corrupt = createNotificationStore({ stateDir, logger: log, now: () => 3, onStateProblem: (p) => problems.push(p) });
  corrupt.shutdown();
  check("notifications: a live file that fails validation is quarantined with a problem",
    problems.length === 1 && problems[0].name === "notifications" && siblings(live, ".corrupt-").length === 1);
}

async function main() {
  const tmp = tmpDir("state-files");
  try {
    loaderCases(tmp);
    tableCases();
    reporterCases();
    await workspaceStoreCases(tmp);
    notificationStoreCases(tmp);
  } finally {
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
  finish("state-files");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
