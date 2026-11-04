// Unit probe for notification-dnd-config.js: merge revision/watermark/interval
// semantics with an injected clock, malformed-file
// fail-open + repair-write + publish, and the stat-gated read (repeated reads on
// an unchanged file don't re-parse; an external rewrite is observed next read).
// The DND list is an input (3.5): no default, and policySnapshot carries it as
// dndSourceIds. The boot load through state-files.js (2.2b, row
// notifications-config, roundTrip): a newer file is read and saved as v1 with
// its unknown top-level and `dnd` keys (never `dnd.epoch`) under one fyi-mode
// problem; a corrupt file is moved aside at construction only (a mid-session
// truncation still repairs in place); a version-less one is backed up; a
// request body's extras never persist. Pure — a real tmp config file + an
// injected clock. Unit tier, group notif (probe-unit.sh, probe-notif-all.sh).
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { createNotifDndConfig } from "../notification-dnd-config.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const RETENTION = 36 * 60 * 60 * 1000;
// Today's five bells, in server.js's registration order (plugin-core.js dndSourceIds).
const SOURCES = ["slack", "linear", "gmail", "gcal", "reviews"];

function makeConfig(configPath, publishes) {
  let clock = 1_000_000_000;
  const cfg = createNotifDndConfig({
    configPath,
    epoch: "epoch-1",
    sources: SOURCES,
    now: () => clock,
    intervalRetentionMs: RETENTION,
    publish: (policy) => publishes.push(policy),
    log: () => {},
  });
  return { cfg, tick: (ms) => (clock += ms), at: () => clock };
}

const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
const corruptCopies = (dir) => fsSync.readdirSync(dir).filter((name) => name.includes(".corrupt-"));

// The 2.2b options: problems and [state] lines captured, backups in `backupDir`.
function makeStateConfig(dir, { backupDir = path.join(dir, "backups") } = {}) {
  const configPath = path.join(dir, "notifications-config.json");
  const problems = [];
  const lines = [];
  const capture = (...args) => lines.push(args.map(String).join(" "));
  let clock = 1_000_000_000;
  const build = () => createNotifDndConfig({
    configPath,
    epoch: "epoch-1",
    sources: SOURCES,
    now: () => clock,
    intervalRetentionMs: RETENTION,
    log: () => {},
    stateLog: { log: capture, warn: capture },
    backupDir,
    onStateProblem: (problem) => problems.push(problem),
  });
  return { configPath, backupDir, problems, lines, build, tick: (ms) => (clock += ms) };
}

function freshDir(root, name) {
  const dir = path.join(root, name);
  fsSync.mkdirSync(dir);
  return dir;
}

async function main() {
  const tmp = tmpDir("dndcfg", { reap: true });
  const configPath = path.join(tmp, "notifications-config.json");

  // --- merge semantics: enabling a source bumps the revision, sets a watermark
  //     at that revision, and opens a suppression interval at `now` -----------
  {
    const publishes = [];
    const { cfg, at } = makeConfig(configPath, publishes);
    const base = cfg.read(); // establishes runtime on the (absent) file → defaults
    const merged = cfg.merge(base, { dnd: { sources: { slack: true } } });
    check(
      "merge enabling a source bumps the DND revision",
      merged.dnd.revision > base.dnd.revision,
      `base=${base.dnd.revision} merged=${merged.dnd.revision}`,
    );
    check(
      "merge sets the source watermark at the new revision + this epoch",
      merged.dnd.suppressedThrough.slack?.revision === merged.dnd.revision &&
        merged.dnd.suppressedThrough.slack?.epoch === "epoch-1",
    );
    const interval = merged.dnd.suppressedIntervals.slack?.at(-1);
    check(
      "merge opens a suppression interval at `now`",
      interval && interval.startedAt === at() && interval.endedAt === null,
      JSON.stringify(interval),
    );
    // Disabling closes the open interval at `now`.
    const disabled = cfg.merge(merged, { dnd: { sources: { slack: false } } });
    const closed = disabled.dnd.suppressedIntervals.slack?.at(-1);
    check("merge disabling closes the open interval", closed && closed.endedAt === at());
  }

  // --- stat-gate: repeated reads on an unchanged file return the cached object
  //     (one parse); an external rewrite is observed on the next read ---------
  {
    fsSync.rmSync(configPath, { force: true });
    const publishes = [];
    const { cfg, tick } = makeConfig(configPath, publishes);
    const seed = cfg.merge(cfg.read(), { dnd: { sources: { gmail: true } } });
    cfg.write(seed); // persists + invalidates the stat cache
    const first = cfg.read(); // cache miss → parse
    let sameRef = true;
    for (let i = 0; i < 100; i += 1) {
      if (cfg.read() !== first) sameRef = false; // within TTL, unchanged → cached ref
    }
    check("100 reads on an unchanged file within the TTL parse once (cached ref)", sameRef);
    check("the cached read reflects the enabled source", first.dnd.sources.gmail === true);

    // Advance past the stat-gate TTL → a re-parse (fresh object, same content).
    tick(6000);
    const later = cfg.read();
    check("a read past the TTL re-parses (fresh object)", later !== first && later.dnd.sources.gmail === true);

    // External rewrite (truncation) must be observed on the very next read,
    // fail open (gmail no longer enabled), and repair the file back to valid.
    const before = publishes.length;
    fsSync.writeFileSync(configPath, "{");
    const failOpen = cfg.read();
    check("an external truncation is observed on the next read (fail-open)", failOpen.dnd.sources.gmail !== true);
    check("the malformed read repairs the file back to valid JSON", (() => {
      try {
        JSON.parse(fsSync.readFileSync(configPath, "utf8"));
        return true;
      } catch {
        return false;
      }
    })());
    check("the fail-open transition published a policy frame", publishes.length > before);
    check("a mid-session truncation is repaired in place, never moved aside", corruptCopies(tmp).length === 0,
      corruptCopies(tmp).join());
  }

  // --- the boot load: a newer version's file is read and saved as v1 (roundTrip)
  {
    const dir = freshDir(tmp, "newer");
    const state = makeStateConfig(dir);
    const futureTop = { kept: ["as", "written"] };
    const futureDnd = { mode: "later" };
    fsSync.writeFileSync(state.configPath, JSON.stringify({
      version: 2,
      futureTop,
      widgets: {},
      os: { enabled: false },
      dnd: { revision: 3, sources: {}, suppressedThrough: {}, suppressedIntervals: {}, futureDnd },
    }));
    const before = sha(state.configPath);
    const cfg = state.build();
    const [problem] = state.problems;
    check(
      "newer: construction raises one newer problem in roundTrip mode",
      state.problems.length === 1 && problem.code === "newer" && problem.name === "notifications-config" &&
        problem.version === 2 && problem.supported === 1 && problem.mode === "roundTrip" && problem.cardKey === undefined,
      JSON.stringify(state.problems),
    );
    check(
      "newer: the load logs a [state] line and neither moves nor backs up nor writes the file",
      state.lines.some((line) => line.startsWith("[state] notifications-config:") && line.includes("is v2")) &&
        sha(state.configPath) === before && corruptCopies(dir).length === 0 && !fsSync.existsSync(state.backupDir),
      state.lines.join(" | "),
    );
    const served = cfg.read();
    check(
      "newer: read() serves the file, its unknown keys included, without writing it",
      JSON.stringify(served.futureTop) === JSON.stringify(futureTop) &&
        JSON.stringify(served.dnd.futureDnd) === JSON.stringify(futureDnd) && served.os.enabled === false &&
        sha(state.configPath) === before,
      JSON.stringify(served),
    );
    cfg.write(cfg.merge(cfg.read(), { os: { enabled: true } }));
    const disk = JSON.parse(fsSync.readFileSync(state.configPath, "utf8"));
    check(
      "newer: a save writes v1 with the unknown top-level and dnd keys, never dnd.epoch",
      disk.version === 1 && disk.os.enabled === true &&
        JSON.stringify(disk.futureTop) === JSON.stringify(futureTop) &&
        JSON.stringify(disk.dnd.futureDnd) === JSON.stringify(futureDnd) && !("epoch" in disk.dnd),
      JSON.stringify(disk),
    );
    const written = sha(state.configPath);
    state.tick(6000);
    cfg.read();
    state.tick(6000);
    cfg.read();
    check("newer: reads past the TTL do not rewrite a file with dnd extras (no repair loop)",
      sha(state.configPath) === written);
    const next = makeStateConfig(dir);
    next.build();
    check("newer: the next boot reads the saved file as current (no problem, no backup)",
      next.problems.length === 0 && !fsSync.existsSync(next.backupDir), JSON.stringify(next.problems));
  }

  // --- a request body's extras never persist (merge takes widgets, os, dnd.sources)
  {
    const dir = freshDir(tmp, "body");
    const state = makeStateConfig(dir);
    const cfg = state.build();
    cfg.write(cfg.merge(cfg.read(), {
      version: 9,
      bodyExtra: 1,
      dnd: { epoch: "x", futureBody: 1, revision: 99, sources: { slack: true } },
    }));
    const disk = JSON.parse(fsSync.readFileSync(state.configPath, "utf8"));
    check(
      "body: its version, top-level extra and dnd extras never persist; its source does",
      disk.version === 1 && !("bodyExtra" in disk) && !("epoch" in disk.dnd) && !("futureBody" in disk.dnd) &&
        disk.dnd.sources.slack === true && disk.dnd.revision !== 99,
      JSON.stringify(disk),
    );
    check("body: read() reports this boot's epoch, not the body's", cfg.read().dnd.epoch === "epoch-1");
    cfg.write(cfg.merge(cfg.read(), { os: { enabled: false } }));
    cfg.write(cfg.merge(cfg.read(), { os: "on", widgets: ["w"] }));
    const kept = JSON.parse(fsSync.readFileSync(state.configPath, "utf8"));
    check("body: a non-object os or widgets is ignored, the saved one kept",
      kept.os.enabled === false && JSON.stringify(kept.widgets) === "{}", JSON.stringify(kept));
    check("body: a fresh file raises no problem", state.problems.length === 0, JSON.stringify(state.problems));
  }

  // --- the boot load: a corrupt file is moved aside at construction; DND off
  {
    const dir = freshDir(tmp, "corrupt");
    const state = makeStateConfig(dir);
    fsSync.writeFileSync(state.configPath, "{not json");
    const cfg = state.build();
    const [problem] = state.problems;
    const copies = corruptCopies(dir);
    check(
      "corrupt: one corrupt problem under the row name, the file moved aside",
      state.problems.length === 1 && problem.code === "corrupt" && problem.name === "notifications-config" &&
        problem.cardKey === undefined &&
        path.basename(problem.quarantinedTo || "").startsWith("notifications-config.json.corrupt-") &&
        copies.length === 1 && !fsSync.existsSync(state.configPath) &&
        fsSync.readFileSync(path.join(dir, copies[0]), "utf8") === "{not json",
      JSON.stringify({ problems: state.problems, copies }),
    );
    const served = cfg.read();
    check(
      "corrupt: read() serves defaults (every bell off) and writes nothing",
      served.version === 1 && Object.keys(served.dnd.sources).length === 0 && served.os.enabled === true &&
        !fsSync.existsSync(state.configPath),
      JSON.stringify(served),
    );

    const arrayDir = freshDir(tmp, "array");
    const array = makeStateConfig(arrayDir);
    fsSync.writeFileSync(array.configPath, "[]");
    array.build();
    check(
      "corrupt: a file that is not an object is moved aside too",
      array.problems.length === 1 && array.problems[0].code === "corrupt" && !fsSync.existsSync(array.configPath) &&
        corruptCopies(arrayDir).length === 1,
      JSON.stringify(array.problems),
    );
  }

  // --- the boot load: a version-less file is backed up, then read as today
  {
    const dir = freshDir(tmp, "v0");
    const state = makeStateConfig(dir, { backupDir: path.join(dir, "state-backups") });
    const legacy = JSON.stringify({
      widgets: { "widget-probe": { ackUpstreamPolicy: { read: true } } },
      os: { enabled: true },
      dnd: { revision: 2, sources: { gmail: true } },
    });
    fsSync.writeFileSync(state.configPath, legacy);
    const cfg = state.build();
    const backups = fsSync.existsSync(state.backupDir) ? fsSync.readdirSync(state.backupDir) : [];
    const backup = backups[0] ? path.join(state.backupDir, backups[0]) : null;
    check(
      "v0: the bytes are copied to the given backupDir at 0600, with no problem",
      state.problems.length === 0 && backups.length === 1 && backups[0].startsWith("notifications-config.json.v0.") &&
        (fsSync.statSync(backup).mode & 0o777) === 0o600 && fsSync.readFileSync(backup, "utf8") === legacy,
      JSON.stringify({ backups, problems: state.problems }),
    );
    check(
      "v0: a [state] migrated line, the file itself left as it was",
      state.lines.some((line) => line.startsWith("[state] notifications-config: migrated notifications-config.json v0 -> v1")) &&
        fsSync.readFileSync(state.configPath, "utf8") === legacy,
      state.lines.join(" | "),
    );
    const served = cfg.read();
    check("v0: read() serves its policy and widgets",
      served.dnd.sources.gmail === true && served.widgets["widget-probe"]?.ackUpstreamPolicy?.read === true,
      JSON.stringify(served));
    cfg.write(cfg.merge(served, {}));
    check("v0: the next save stamps v1", JSON.parse(fsSync.readFileSync(state.configPath, "utf8")).version === 1);
    const next = makeStateConfig(dir, { backupDir: state.backupDir });
    next.build();
    check("v0: the next boot reads it as current (no problem, no second backup)",
      next.problems.length === 0 && fsSync.readdirSync(state.backupDir).length === 1);
  }

  {
    const { cfg } = makeConfig(path.join(tmp, "list.json"), []);
    const snapshot = cfg.policySnapshot(cfg.read().dnd);
    check("policySnapshot carries the injected list as dndSourceIds (and still every per-source field)",
      JSON.stringify(snapshot.dndSourceIds) === JSON.stringify(SOURCES)
      && JSON.stringify(Object.keys(snapshot.sources)) === JSON.stringify(SOURCES),
      JSON.stringify(snapshot));
    check("a source outside the list never reads as DND-enabled", cfg.sourceDndState("whatsapp").enabled === false);
    let threw = null;
    try {
      createNotifDndConfig({ configPath: path.join(tmp, "none.json"), epoch: "e", intervalRetentionMs: RETENTION });
    } catch (error) {
      threw = error;
    }
    check("the factory has no default list: no `sources` throws", threw instanceof TypeError, String(threw));
  }

  fsSync.rmSync(tmp, { recursive: true, force: true });
  finish("notif-dnd-config");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
