// Unit probe for slack-notif-state.js: the durable state store for
// slack-notifications.json. Uses the REAL atomic-json.js helpers and the real
// state-files.js load path over a throwaway tmp dir — no server boot — so the
// migrations, the atomic write, and the corrupt-file quarantine are checked end
// to end.
//
// The load-bearing property: a torn file is preserved aside (.corrupt-*, with
// one corrupt problem) and the store boots on defaults, so the next debounced
// save can NEVER overwrite the only copy of every mute/follow/dismiss watermark
// with empty state; and the v6 payload keeps writing the `mentionsOnly` legacy
// alias so a rollback degrades to noisier, never broken. 2.2b: a v0-v5 file is
// backed up (0600) before its normalizer upgrades it; a newer version's file is
// served read-only (save answers true unwritten, never moved, one newer
// problem) until a Disconnect's purge rewrites it (a failed purge write retries
// on the saver's debounce); unknown keys survive a load
// and save at the top level (in place), per channel, per followed thread and
// per registry thread, an invalid known optional is still dropped, and an owner
// change's forgetUnknown() drops the top-level ones; a hostile thread is skipped
// alone; an apply step that throws quarantines a current file only.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import {
  writeAtomicJson,
  createDebouncedSaver,
} from "../atomic-json.js";
import { isSlackTimestamp } from "../plugins/slack/server/slack-common.js";
import { createSlackNotifState } from "../plugins/slack/server/slack-notif-state.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

// Mirror server.js's normalizeSlackThreadActivityTs (injected in production).
function normalizeThreadActivityTs(value, fallbackTs = null) {
  if (isSlackTimestamp(value)) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric.toFixed(6);
  return isSlackTimestamp(fallbackTs) ? fallbackTs : null;
}

// Every fixture dir lives under one temp root, removed on exit (tmpDir).
const root = tmpDir("slack-state");

function makeStore(statePath, { problems = [], backupDir, lastGoodCap = 2000, debounceMs, write = writeAtomicJson } = {}) {
  return createSlackNotifState({
    path: statePath,
    writeAtomicJson: write,
    createDebouncedSaver,
    normalizeThreadActivityTs,
    lastGoodCap,
    backupDir,
    onStateProblem: (problem) => problems.push(problem),
    ...(debounceMs ? { debounceMs } : {}),
    log: { warn() {} },
  });
}

function tmpFile(name) {
  const dir = fsSync.mkdtempSync(path.join(root, "case-"));
  return { dir, file: path.join(dir, name) };
}

const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fsSync.readFileSync(file, "utf8"));
const backupsOf = (dir, version) => {
  const backups = path.join(dir, "backups");
  return fsSync.existsSync(backups)
    ? fsSync.readdirSync(backups).filter((n) => n.startsWith(`slack-notifications.json.v${version}.`))
    : [];
};
const modeOf = (file) => fsSync.statSync(file).mode & 0o777;

function siblings(dir, base, suffixStart) {
  return fsSync.readdirSync(dir).filter((n) => n.startsWith(`${base}.${suffixStart}`));
}

const V6_FIXTURE = {
  version: 6,
  dismissed: { C0GENERAL: 1700000000.0001 },
  channels: {
    C0MUTED: { name: "muted-chan", level: "muted" },
    C0MENTIONS: { name: "mentions-chan", level: "mentions" },
  },
  mentionsOnly: {},
  threadSubscriptions: {
    "C0THREAD:1700000100.000200": { channel: "C0THREAD", threadTs: "1700000100.000200", name: "a followed thread" },
  },
  threads: {
    "C0THREAD:1700000100.000200": {
      channel: "C0THREAD",
      threadTs: "1700000100.000200",
      lastActivityTs: "1700000150.000300",
      participantHint: true,
    },
  },
  activity: {
    identityKey: "T0TEAM:U0VIEWER",
    conversations: { C0GENERAL: "1700000000.000100" },
  },
  lastGood: {
    identityKey: "T0TEAM:U0VIEWER",
    credentialFingerprint: "a".repeat(64),
    workspaceUrl: "https://app.slack.com",
    appUrl: "slack://open",
    notifications: [{ id: "slack:C0GENERAL", createdAt: "2026-01-01T00:00:00.000Z" }],
  },
  lastFullSuccessAt: 1700000200000,
};

// --- v6 round-trip: load normalizes, save re-writes v6 incl. the legacy alias ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify(V6_FIXTURE, null, 2));
  const store = makeStore(file);
  const loaded = store.load();
  check(
    "v6 load: mute/mentions levels, followed thread, activity index, lastGood",
    loaded.channels.C0MUTED?.level === "muted" &&
      loaded.channels.C0MENTIONS?.level === "mentions" &&
      loaded.threadSubscriptions["C0THREAD:1700000100.000200"]?.channel === "C0THREAD" &&
      loaded.threads["C0THREAD:1700000100.000200"]?.lastActivityTs === "1700000150.000300" &&
      loaded.activityIdentityKey === "T0TEAM:U0VIEWER" &&
      loaded.conversationActivity.C0GENERAL === "1700000000.000100" &&
      loaded.lastGood?.data?.notifications?.[0]?.id === "slack:C0GENERAL" &&
      loaded.lastFullSuccessAt === 1700000200000 &&
      loaded.dismissed.C0GENERAL === 1700000000.0001,
    JSON.stringify(loaded.channels),
  );

  const ok = store.save(loaded);
  const written = JSON.parse(fsSync.readFileSync(file, "utf8"));
  check("save returns true and writes version 6", ok === true && written.version === 6);
  check(
    "save writes the mentionsOnly legacy alias for a demoted channel",
    written.mentionsOnly && typeof written.mentionsOnly === "object" &&
      Object.prototype.hasOwnProperty.call(written.mentionsOnly, "C0MENTIONS"),
    JSON.stringify(written.mentionsOnly),
  );
  check("save leaves no *.tmp sibling", siblings(dir, "slack-notifications.json", "").filter((n) => n.endsWith(".tmp")).length === 0);

  // load(save(load(x))) idempotent on the persistent fields.
  const reloaded = store.load();
  const persist = (s) => ({
    dismissed: s.dismissed,
    channels: s.channels,
    threadSubscriptions: s.threadSubscriptions,
    threads: s.threads,
    activityIdentityKey: s.activityIdentityKey,
    conversationActivity: s.conversationActivity,
    lastGood: s.lastGood,
    lastFullSuccessAt: s.lastFullSuccessAt,
  });
  check(
    "load(save(load(x))) is idempotent on the persistent fields",
    JSON.stringify(persist(reloaded)) === JSON.stringify(persist(loaded)),
  );
}

// --- v2 array dismissed → dropped + migrated flag ---
{
  const { file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify({ version: 2, dismissed: ["C0OLD", "C0OLD2"] }));
  const loaded = makeStore(file).load();
  check(
    "v2 array dismissed is dropped (migrated), not carried as a permanent blacklist",
    Object.keys(loaded.dismissed).length === 0 && loaded.migrated === true,
  );
}

// --- v3 with threads and no activity identity → adoptLegacyThreads ---
{
  const { file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      threads: {
        "C0THREAD:1700000100.000200": {
          channel: "C0THREAD",
          threadTs: "1700000100.000200",
          lastActivityTs: "1700000150.000300",
        },
      },
    }),
  );
  const loaded = makeStore(file).load();
  check(
    "v3 legacy thread registry is adopted once (adoptLegacyThreads)",
    loaded.adoptLegacyThreads === true &&
      Object.keys(loaded.threads).length === 1 &&
      loaded.activityIdentityKey === null,
  );
}

// --- v4 with an activity identity + threads → migrated (owner adoption) ---
{
  const { file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(
    file,
    JSON.stringify({
      version: 4,
      activity: { identityKey: "T0TEAM:U0VIEWER", conversations: {} },
      threads: {
        "C0THREAD:1700000100.000200": {
          channel: "C0THREAD",
          threadTs: "1700000100.000200",
          lastActivityTs: "1700000150.000300",
        },
      },
    }),
  );
  const loaded = makeStore(file).load();
  check(
    "v4 activity-owned thread registry loads with migrated set, not re-adopted",
    loaded.migrated === true && loaded.adoptLegacyThreads === false &&
      loaded.activityIdentityKey === "T0TEAM:U0VIEWER",
  );
}

// --- v5 mentionsOnly map → migrates to channels at mentions-broadcasts ---
{
  const { file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(
    file,
    JSON.stringify({ version: 5, mentionsOnly: { C0LEGACY: "legacy-chan" } }),
  );
  const loaded = makeStore(file).load();
  check(
    "v5 mentionsOnly migrates losslessly to a mentions-broadcasts channel level",
    loaded.channels.C0LEGACY?.level === "mentions-broadcasts" && loaded.migrated === true,
    JSON.stringify(loaded.channels),
  );
}

// --- torn JSON: quarantine aside + defaults; a following save keeps the aside ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, '{ "version": 6, "channels": { "C0MUTED": { "lev'); // truncated
  const problems = [];
  const store = makeStore(file, { problems });
  const loaded = store.load();
  check(
    "a torn file boots on empty defaults",
    Object.keys(loaded.channels).length === 0 &&
      Object.keys(loaded.dismissed).length === 0 &&
      loaded.lastGood === null,
  );
  const asideAfterLoad = siblings(dir, "slack-notifications.json", "corrupt-");
  check("the torn file is preserved aside as .corrupt-*", asideAfterLoad.length === 1, asideAfterLoad.join(","));
  check(
    "... with one corrupt problem under the state-file name (no legacy card key)",
    problems.length === 1 && problems[0].code === "corrupt" && problems[0].name === "slack-notif-state" &&
      problems[0].cardKey === undefined &&
      path.basename(problems[0].quarantinedTo || "").startsWith("slack-notifications.json.corrupt-"),
    JSON.stringify(problems.map((p) => [p.code, p.name, p.cardKey])),
  );

  // The critical invariant: a save after quarantine writes the main path and does
  // NOT destroy the aside (the only copy of the pre-crash watermarks).
  store.save(loaded);
  const asideAfterSave = siblings(dir, "slack-notifications.json", "corrupt-");
  const mainExists = fsSync.existsSync(file);
  check(
    "a save after quarantine writes the main file and keeps the .corrupt-* aside",
    mainExists && asideAfterSave.length === 1 && asideAfterSave[0] === asideAfterLoad[0],
  );
  check("no *.tmp left after the post-quarantine save", siblings(dir, "slack-notifications.json", "").filter((n) => n.endsWith(".tmp")).length === 0);
}

// --- a missing file (ENOENT) boots silently on defaults, no quarantine ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.rmSync(file, { force: true }); // ensure absent (mkdtemp made the dir only)
  const problems = [];
  const loaded = makeStore(file, { problems }).load();
  check(
    "a missing file boots on defaults with no quarantine sibling and no problem",
    loaded.lastGood === null &&
      Object.keys(loaded.channels).length === 0 &&
      siblings(dir, "slack-notifications.json", "corrupt-").length === 0 &&
      problems.length === 0,
  );
}

// --- older files (v2-v5): backed up first (0600), then upgraded as before ---
{
  const olderCases = {
    2: { version: 2, dismissed: ["C0OLD"] },
    3: {
      version: 3,
      threads: {
        "C0THREAD:1700000100.000200": { channel: "C0THREAD", threadTs: "1700000100.000200", lastActivityTs: "1700000150.000300" },
      },
    },
    4: {
      version: 4,
      activity: { identityKey: "T0TEAM:U0VIEWER", conversations: {} },
      threads: {
        "C0THREAD:1700000100.000200": { channel: "C0THREAD", threadTs: "1700000100.000200", lastActivityTs: "1700000150.000300" },
      },
    },
    5: { version: 5, mentionsOnly: { C0LEGACY: "legacy-chan" } },
  };
  const flagsOk = {
    2: (l) => l.migrated === true && Object.keys(l.dismissed).length === 0,
    3: (l) => l.adoptLegacyThreads === true && l.migrated === false,
    4: (l) => l.migrated === true && l.adoptLegacyThreads === false,
    5: (l) => l.migrated === true && l.channels.C0LEGACY?.level === "mentions-broadcasts",
  };
  for (const [version, fixture] of Object.entries(olderCases)) {
    const { dir, file } = tmpFile("slack-notifications.json");
    fsSync.writeFileSync(file, JSON.stringify(fixture));
    const problems = [];
    const store = makeStore(file, { problems });
    const loaded = store.load();
    const copies = backupsOf(dir, version);
    check(
      `v${version}: backed up (0600) under <dir>/backups before the upgrade, flags as before, no problem`,
      copies.length === 1 && modeOf(path.join(dir, "backups", copies[0])) === 0o600 &&
        fsSync.readFileSync(path.join(dir, "backups", copies[0]), "utf8") === JSON.stringify(fixture) &&
        flagsOk[version](loaded) && problems.length === 0,
      `${copies.join(",") || "(no backup)"} ${JSON.stringify({ migrated: loaded.migrated, adopt: loaded.adoptLegacyThreads })}`,
    );
    check(`v${version}: the next save writes v6`, store.save(loaded) === true && readJson(file).version === 6);
  }
  // A version-less file (before versions were written) reads as v0: backed up
  // under the given backupDir, then loaded as before.
  const { dir, file } = tmpFile("slack-notifications.json");
  const backupDir = path.join(dir, "given-backups");
  fsSync.writeFileSync(file, JSON.stringify({ channels: { C0MUTED: { name: "muted-chan", level: "muted" } } }));
  const problems = [];
  const loaded = makeStore(file, { problems, backupDir }).load();
  const copies = fsSync.existsSync(backupDir) ? fsSync.readdirSync(backupDir) : [];
  check(
    "v0 (no version): backed up under the given backupDir, then loaded; no problem",
    copies.length === 1 && copies[0].startsWith("slack-notifications.json.v0.") &&
      loaded.channels.C0MUTED?.level === "muted" && problems.length === 0,
    copies.join(",") || "(no backup)",
  );
}

// --- not an object: moved aside with a problem, defaults ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, "[]");
  const problems = [];
  const loaded = makeStore(file, { problems }).load();
  check(
    "a file that is not an object is moved aside, one corrupt problem, defaults",
    !fsSync.existsSync(file) && siblings(dir, "slack-notifications.json", "corrupt-").length === 1 &&
      problems.length === 1 && problems[0].code === "corrupt" && Object.keys(loaded.channels).length === 0,
    JSON.stringify(problems.map((p) => [p.code, p.detail])),
  );
}

// A v6 file with keys this version does not know, at every level it persists.
const THREAD_KEY = "C0THREAD:1700000100.000200";
const BAD_SCAN_KEY = "C0SCAN:1700000300.000400";
function withExtras(version) {
  return {
    version,
    futureFirst: { kept: ["as", "written"] },
    dismissed: V6_FIXTURE.dismissed,
    channels: {
      C0MUTED: { name: "muted-chan", level: "muted", futureChannel: { quiet: "hours" } },
      C0MENTIONS: { name: "mentions-chan", level: "mentions" },
    },
    mentionsOnly: {},
    threadSubscriptions: {
      [THREAD_KEY]: {
        channel: "C0THREAD", threadTs: "1700000100.000200", name: "a followed thread", upstream: "added", futureFollow: 1,
      },
      "C0BOGUS:1700000500.000600": {
        channel: "C0BOGUS", threadTs: "1700000500.000600", name: "bogus upstream", upstream: "bogus",
      },
    },
    threads: {
      [THREAD_KEY]: {
        channel: "C0THREAD", threadTs: "1700000100.000200", lastActivityTs: "1700000150.000300",
        participantHint: true, futureThread: "t-1",
      },
      [BAD_SCAN_KEY]: {
        channel: "C0SCAN", threadTs: "1700000300.000400", lastActivityTs: "1700000310.000000",
        participantHint: false, subscribedHint: "yes", mentionScanOldest: "not-a-ts", mentionScanCursor: "c-1",
      },
    },
    activity: V6_FIXTURE.activity,
    lastGood: V6_FIXTURE.lastGood,
    lastFullSuccessAt: V6_FIXTURE.lastFullSuccessAt,
    futureLast: 7,
  };
}

// --- unknown keys: kept at every level a save writes, in place at the top ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  const fixture = withExtras(6);
  fsSync.writeFileSync(file, JSON.stringify(fixture));
  const problems = [];
  const store = makeStore(file, { problems });
  const loaded = store.load();
  check(
    "unknown keys: served, the known fields normalized",
    loaded.channels.C0MUTED?.level === "muted" && loaded.channels.C0MUTED.futureChannel?.quiet === "hours" &&
      loaded.threadSubscriptions[THREAD_KEY]?.upstream === "added" &&
      loaded.threads[THREAD_KEY]?.participantHint === true && store.isReadOnly() === false,
    JSON.stringify(loaded.channels),
  );
  check("unknown keys: save writes", store.save(loaded) === true);
  const disk = readJson(file);
  check(
    "unknown keys: the top level keeps its own keys in place",
    Object.keys(disk).join() === Object.keys(fixture).join() && disk.version === 6 &&
      JSON.stringify(disk.futureFirst) === JSON.stringify(fixture.futureFirst) && disk.futureLast === 7,
    Object.keys(disk).join(),
  );
  check(
    "unknown keys: a channel keeps its own beside name and level",
    JSON.stringify(disk.channels.C0MUTED) === JSON.stringify(fixture.channels.C0MUTED) &&
      JSON.stringify(disk.channels.C0MENTIONS) === JSON.stringify(fixture.channels.C0MENTIONS),
    JSON.stringify(disk.channels),
  );
  check(
    "unknown keys: a followed thread keeps its own; an upstream this version can't read is dropped",
    disk.threadSubscriptions[THREAD_KEY]?.futureFollow === 1 && disk.threadSubscriptions[THREAD_KEY].upstream === "added" &&
      disk.threadSubscriptions["C0BOGUS:1700000500.000600"]?.name === "bogus upstream" &&
      !("upstream" in disk.threadSubscriptions["C0BOGUS:1700000500.000600"]),
    JSON.stringify(disk.threadSubscriptions),
  );
  const scan = disk.threads[BAD_SCAN_KEY];
  check(
    "unknown keys: a registry thread keeps its own; invalid hints and a half-valid mention scan are dropped",
    disk.threads[THREAD_KEY]?.futureThread === "t-1" && disk.threads[THREAD_KEY].participantHint === true &&
      scan && scan.lastActivityTs === "1700000310.000000" && !("participantHint" in scan) && !("subscribedHint" in scan) &&
      !("mentionScanOldest" in scan) && !("mentionScanCursor" in scan),
    JSON.stringify(disk.threads),
  );
  check("unknown keys: a current file raises no problem", problems.length === 0);

  // load(save(load(x))) stays idempotent with unknown keys aboard.
  const again = store.load();
  check(
    "unknown keys: a second load serves what the first saved",
    JSON.stringify(again.channels) === JSON.stringify(loaded.channels) &&
      JSON.stringify(again.threadSubscriptions) === JSON.stringify(loaded.threadSubscriptions) &&
      JSON.stringify(again.threads) === JSON.stringify(loaded.threads),
  );

  // A Slack owner change: the top-level unknown keys may be the old viewer's.
  store.forgetUnknown();
  store.save(again);
  const forgotten = readJson(file);
  check(
    "forgetUnknown(): the next save drops the top-level unknown keys, keeps this version's",
    !("futureFirst" in forgotten) && !("futureLast" in forgotten) && forgotten.version === 6 &&
      forgotten.channels.C0MUTED?.level === "muted" && fsSync.readdirSync(dir).length === 1,
    Object.keys(forgotten).join(),
  );
}

// --- a hostile lastActivityTs skips only its thread ---
{
  let numberThrows = false;
  try {
    Number(JSON.parse('{"toString":1}'));
  } catch {
    numberThrows = true;
  }
  const { dir, file } = tmpFile("slack-notifications.json");
  const fixture = {
    ...V6_FIXTURE,
    threads: {
      ...V6_FIXTURE.threads,
      "C0HOSTILE:1700000400.000500": { channel: "C0HOSTILE", threadTs: "1700000400.000500", lastActivityTs: { toString: 1 } },
    },
  };
  fsSync.writeFileSync(file, JSON.stringify(fixture));
  const problems = [];
  const loaded = makeStore(file, { problems }).load();
  check(
    "a hostile lastActivityTs ({toString: 1}) skips only its thread: no quarantine, no problem",
    numberThrows && Object.keys(loaded.threads).join() === THREAD_KEY && loaded.channels.C0MUTED?.level === "muted" &&
      fsSync.existsSync(file) && siblings(dir, "slack-notifications.json", "corrupt-").length === 0 && problems.length === 0,
    Object.keys(loaded.threads).join(),
  );
}

const EMPTY_SNAPSHOT = {
  dismissed: {},
  channels: {},
  threadSubscriptions: {},
  threads: {},
  activityIdentityKey: null,
  conversationActivity: {},
  lastGood: null,
  lastFullSuccessAt: 0,
};

// --- an apply step that throws: a current file is moved aside, a newer one is not ---
{
  // A cap that can't be a number makes lastGood's slice throw (a stand-in for
  // any processing failure of a parseable file).
  const badCap = Symbol("not-a-cap");
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify(V6_FIXTURE));
  const problems = [];
  const loaded = makeStore(file, { problems, lastGoodCap: badCap }).load();
  check(
    "an apply step that throws moves a current file aside (could not be loaded) and boots on defaults",
    !fsSync.existsSync(file) && siblings(dir, "slack-notifications.json", "corrupt-").length === 1 &&
      problems.length === 1 && problems[0].code === "corrupt" && /^could not be loaded \(TypeError\)$/.test(problems[0].detail || "") &&
      Object.keys(loaded.channels).length === 0,
    JSON.stringify(problems.map((p) => [p.code, p.detail])),
  );
  const newer = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(newer.file, JSON.stringify({ ...V6_FIXTURE, version: 7 }));
  const newerSha = sha(newer.file);
  const newerProblems = [];
  const newerStore = makeStore(newer.file, { problems: newerProblems, lastGoodCap: badCap });
  newerStore.load();
  check(
    "... while a newer file whose apply throws stays in place, unwritten (only its newer problem)",
    sha(newer.file) === newerSha && siblings(newer.dir, "slack-notifications.json", "corrupt-").length === 0 &&
      newerProblems.length === 1 && newerProblems[0].code === "newer" && newerStore.save(EMPTY_SNAPSHOT) === true &&
      sha(newer.file) === newerSha,
    JSON.stringify(newerProblems.map((p) => [p.code, p.detail])),
  );
}

// --- a newer version's file: served read-only, never written or moved ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify(withExtras(7)));
  const before = sha(file);
  const mtime = fsSync.statSync(file).mtimeMs;
  const problems = [];
  const store = makeStore(file, { problems, debounceMs: 5 });
  const loaded = store.load();
  check(
    "newer v7: served (levels, follows, registry, activity, lastGood) and read-only",
    store.isReadOnly() === true && loaded.channels.C0MUTED?.level === "muted" &&
      loaded.threadSubscriptions[THREAD_KEY]?.channel === "C0THREAD" && loaded.threads[THREAD_KEY]?.lastActivityTs === "1700000150.000300" &&
      loaded.activityIdentityKey === "T0TEAM:U0VIEWER" && loaded.lastGood?.data?.notifications?.length === 1,
  );
  loaded.channels.C0NEW = { name: "new-chan", level: "muted" };
  const saved = store.save(loaded);
  store.scheduleSave(() => loaded);
  const flushed = store.flush();
  await new Promise((resolve) => setTimeout(resolve, 30));
  check(
    "newer v7: save() answers true and scheduleSave + flush() is ok, both unwritten (bytes and mtime unchanged)",
    saved === true && flushed.ok === true && sha(file) === before && fsSync.statSync(file).mtimeMs === mtime,
  );
  check(
    "newer v7: one newer problem (v7, this one reads v6, readOnly); never moved, no backup",
    problems.length === 1 && problems[0].code === "newer" && problems[0].name === "slack-notif-state" &&
      problems[0].version === 7 && problems[0].supported === 6 && problems[0].mode === "readOnly" &&
      siblings(dir, "slack-notifications.json", "corrupt-").length === 0 && !fsSync.existsSync(path.join(dir, "backups")),
    JSON.stringify(problems.map((p) => [p.code, p.version, p.supported, p.mode])),
  );
  // Disconnect: the emptied state is written over it, without its unknown keys.
  const purged = store.purge(EMPTY_SNAPSHOT);
  const disk = readJson(file);
  check(
    "purge(empty) on the newer file answers true and writes v6 with no unknown top-level keys",
    purged === true && disk.version === 6 && !("futureFirst" in disk) && !("futureLast" in disk) &&
      Object.keys(disk.channels).length === 0 && disk.lastGood === null && store.isReadOnly() === false,
    Object.keys(disk).join(),
  );
}

// --- a Disconnect purge whose write fails re-arms the saver: the emptied state
//     lands after the debounce, without the file's unknown top-level keys ---
{
  const { file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify({ ...V6_FIXTURE, futureFirst: { kept: true } }));
  let failNext = false;
  let failures = 0;
  const write = (...args) => {
    if (failNext) {
      failNext = false;
      failures += 1;
      throw new Error("probe: the disk refused the write");
    }
    return writeAtomicJson(...args);
  };
  const store = makeStore(file, { debounceMs: 20, write });
  store.load();
  // The saver exists once anything scheduled a save (server.js does, at boot).
  store.scheduleSave(() => EMPTY_SNAPSHOT);
  failNext = true;
  const purged = store.purge(EMPTY_SNAPSHOT);
  const afterFailure = readJson(file);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const disk = readJson(file);
  check(
    "purge(): a failed write answers false and re-arms the saver; after the debounce the file is v6 and emptied, no unknown top-level keys",
    purged === false && failures === 1 && "futureFirst" in afterFailure &&
      disk.version === 6 && !("futureFirst" in disk) && Object.keys(disk.channels).length === 0 &&
      Object.keys(disk.threadSubscriptions).length === 0 && Object.keys(disk.dismissed).length === 0 && disk.lastGood === null,
    JSON.stringify({ purged, failures, keys: Object.keys(disk) }),
  );
}

// --- a newer version's shape this version can't read: served empty, untouched ---
{
  const { dir, file } = tmpFile("slack-notifications.json");
  fsSync.writeFileSync(file, JSON.stringify({
    version: 7,
    dismissed: ["a", "future", "shape"],
    channels: ["C0MUTED"],
    mentionsOnly: [],
    threadSubscriptions: [],
    threads: [],
    activity: [],
    lastGood: [],
  }));
  const before = sha(file);
  const problems = [];
  const store = makeStore(file, { problems });
  const loaded = store.load();
  check(
    "newer v7 in a shape this version can't read: served empty, read-only, unwritten and in place",
    store.isReadOnly() === true && Object.keys(loaded.channels).length === 0 && Object.keys(loaded.dismissed).length === 0 &&
      Object.keys(loaded.threads).length === 0 && loaded.lastGood === null && store.save(loaded) === true &&
      sha(file) === before && siblings(dir, "slack-notifications.json", "corrupt-").length === 0 &&
      problems.length === 1 && problems[0].code === "newer",
    JSON.stringify(problems.map((p) => [p.code, p.version])),
  );
}

finish("probe-slack-notif-state");
