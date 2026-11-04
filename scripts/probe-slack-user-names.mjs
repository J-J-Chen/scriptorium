// Unit probe for slack-user-names.js: the durable, identity-scoped id -> name
// tier behind the shared Slack directory. Real atomic-json.js over a throwaway
// tmp dir and an injected clock — no server boot, no network.
//
// Pins: a missing file boots empty; the state-files.js load (2.2b): a corrupt,
// mis-shaped or version-less file, or a directory in its place, is quarantined
// aside with one corrupt problem and boots empty; a newer version's file is
// served read-only (never written, never moved aside) until a purge removes it;
// an oversize or unchmoddable file keeps the names in memory only, untouched,
// until a purge removes it;
// unknown keys survive at the top and per entry until that user is re-recorded
// or another identity binds; the written file is 0o600, compact, carries
// ONLY the whitelisted name fields (never a token/email/raw payload) and leaves
// no *.tmp sibling; entries are bounded (count LRU by lastSeen, age, bytes, field
// lengths); binding another identity forgets the file; recording is off while
// unbound; unchanged re-records do not churn saves — "unchanged" is the displayed
// label + avatar, so the users.info and users.list shapes of one person never
// alternate into rewrites; same-millisecond entries keep their eviction order
// across a reload; flush() drains a pending save.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import {
  chmodPrivate,
  createDebouncedSaver,
  writeAtomicJson,
} from "../atomic-json.js";
import { createSlackUserNameStore } from "../plugins/slack/server/slack-user-names.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const DAY = 24 * 60 * 60_000;
let clock = 1_800_000_000_000;
const now = () => clock;
const quiet = { warn() {} };
const tmpDirs = [];

function tmpFile() {
  const dir = tmpDir("slack-names");
  tmpDirs.push(dir);
  return { dir, file: path.join(dir, "slack-user-names.json") };
}

function makeStore(file, extra = {}) {
  return createSlackUserNameStore({
    path: file,
    writeAtomicJson,
    createDebouncedSaver,
    chmodPrivate,
    now,
    debounceMs: 60_000,
    log: quiet,
    ...extra,
  });
}

// A store whose state-file problems land in `problems`.
function withProblems(file, extra = {}) {
  const problems = [];
  const store = makeStore(file, { onStateProblem: (problem) => problems.push(problem), ...extra });
  return { store, problems };
}

const readFile = (file) => JSON.parse(fsSync.readFileSync(file, "utf8"));
const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
const siblings = (dir, prefix) => fsSync.readdirSync(dir).filter((name) => name.startsWith(prefix));
const profile = (display, extra = {}) => ({ display_name: display, real_name: "", name: "", image_72: null, ...extra });

try {
  // --- ENOENT boots empty; nothing records or writes while unbound ---
  {
    const { dir, file } = tmpFile();
    const store = makeStore(file);
    const loaded = store.load();
    const recorded = store.record("UANY", profile("Any"));
    check(
      "a missing file boots empty and an unbound store records nothing",
      loaded.entries === 0 && store.fileIdentity === null && recorded === false &&
        store.flush().ok === true && !fsSync.existsSync(file) && siblings(dir, "slack-user-names").length === 0,
      JSON.stringify(loaded),
    );
  }

  // --- the round trip: 0o600, compact, whitelisted keys, no tmp, restore shape ---
  {
    const { dir, file } = tmpFile();
    const store = makeStore(file);
    store.load();
    check("binding a fresh identity restores nothing", store.bind("T1:U1").length === 0);
    store.record("UALICE", {
      display_name: "Alice",
      real_name: "Alice Probe",
      name: "alice",
      image_72: "https://avatars.slack-edge.test/alice.png",
      email: "alice@example.test",
      token: "xoxp-must-never-persist",
      title: "Staff Engineer",
    });
    store.record("UBOB", { display_name: "", real_name: "Bob Real", name: "bob", image_72: "javascript:alert(1)" });
    const flushed = store.flush();
    const mode = fsSync.statSync(file).mode & 0o777;
    const text = fsSync.readFileSync(file, "utf8");
    const payload = JSON.parse(text);
    check("flush writes the pending save", flushed.ok === true && store.stats().pendingSave === false);
    check("the file is private (0o600)", mode === 0o600, mode.toString(8));
    check("the atomic write leaves no *.tmp sibling", siblings(dir, "slack-user-names.json.").length === 0,
      fsSync.readdirSync(dir).join(","));
    check(
      "the file holds only version, identity and whitelisted name fields",
      JSON.stringify(Object.keys(payload)) === JSON.stringify(["version", "identityKey", "users"]) &&
        payload.version === 1 && payload.identityKey === "T1:U1" &&
        JSON.stringify(payload.users.UALICE) === JSON.stringify({
          d: "Alice", r: "Alice Probe", n: "alice", a: "https://avatars.slack-edge.test/alice.png", s: clock,
        }) &&
        JSON.stringify(payload.users.UBOB) === JSON.stringify({ d: "", r: "Bob Real", n: "bob", s: clock }) &&
        !/xoxp|example\.test|Staff Engineer|javascript/.test(text) && !text.includes("\n  "),
      text,
    );
    const reloaded = makeStore(file);
    reloaded.load();
    const restored = reloaded.bind("T1:U1");
    check(
      "a reload restores the identity's names in the directory's compact profile shape",
      reloaded.fileIdentity === "T1:U1" && restored.length === 2 &&
        JSON.stringify(Object.fromEntries(restored).UALICE) === JSON.stringify({
          display_name: "Alice", real_name: "Alice Probe", name: "alice",
          image_72: "https://avatars.slack-edge.test/alice.png",
        }) &&
        Object.fromEntries(restored).UBOB.image_72 === null,
      JSON.stringify(restored),
    );
    const unbound = makeStore(file);
    unbound.load();
    unbound.bind("T1:U1");
    unbound.unbind();
    check("recording stops after unbind", unbound.record("UCAROL", profile("Carol")) === false);
    check("a rebind to the same identity returns what it already holds",
      unbound.bind("T1:U1").length === 2);
  }

  // --- another identity forgets the file; invalid keys bind nothing ---
  {
    const { file } = tmpFile();
    const store = makeStore(file);
    store.load();
    store.bind("T1:U1");
    store.record("UOLD", profile("Old Workspace Person"));
    store.flush();
    const other = makeStore(file);
    other.load();
    const restored = other.bind("T2:U2");
    check(
      "binding another identity returns nothing and forgets the file's names",
      restored.length === 0 && other.stats().entries === 0 && other.fileIdentity === "T2:U2" &&
        other.stats().pendingSave === true,
      JSON.stringify(other.stats()),
    );
    other.flush();
    const rewritten = readFile(file);
    check(
      "the forgotten identity's names are removed from disk",
      rewritten.identityKey === "T2:U2" && Object.keys(rewritten.users).length === 0,
      JSON.stringify(rewritten),
    );
    const invalid = ["", null, "T1", "t1:u1", "T1:U1:EXTRA", `${"T".repeat(129)}:U1`];
    check(
      "malformed identity keys never bind",
      invalid.every((key) => other.bind(key).length === 0) && other.stats().boundIdentity === null &&
        other.record("UNEW", profile("New")) === false,
    );
  }

  // --- corrupt, mis-shaped and version-less files are quarantined with a
  //     problem; boot is empty ---
  for (const [label, write] of [
    ["corrupt JSON", (file) => fsSync.writeFileSync(file, "{ not json")],
    ["a bad identity key", (file) => fsSync.writeFileSync(file, JSON.stringify({ version: 1, identityKey: "nope", users: {} }))],
    ["users as an array", (file) => fsSync.writeFileSync(file, JSON.stringify({ version: 1, identityKey: "T1:U1", users: [] }))],
    ["a version-less file", (file) => fsSync.writeFileSync(file, JSON.stringify({ identityKey: "T1:U1", users: {} }))],
    ["a directory in its place", (file) => fsSync.mkdirSync(file)],
  ]) {
    const { dir, file } = tmpFile();
    write(file);
    const { store, problems } = withProblems(file);
    const loaded = store.load();
    const quarantined = siblings(dir, "slack-user-names.json.corrupt-");
    check(
      `${label} is quarantined aside with one corrupt problem and boots empty`,
      loaded.entries === 0 && store.fileIdentity === null && !fsSync.existsSync(file) && quarantined.length === 1 &&
        problems.length === 1 && problems[0].code === "corrupt" && problems[0].name === "slack-user-names" &&
        problems[0].cardKey === undefined && path.basename(problems[0].quarantinedTo || "") === quarantined[0],
      `${fsSync.readdirSync(dir).join(",")} ${JSON.stringify(problems.map((p) => [p.code, p.name, p.detail]))}`,
    );
  }

  // --- a newer version's file is served read-only: never written, never moved
  //     aside, one newer problem; a purge removes it and ends read-only ---
  {
    const { dir, file } = tmpFile();
    fsSync.writeFileSync(file, JSON.stringify({
      version: 2,
      identityKey: "T1:U1",
      futureTop: { kept: true },
      users: { UNEWER: { d: "Newer Person", s: clock - DAY, futureEntry: 1 } },
    }));
    const before = sha(file);
    const mtime = fsSync.statSync(file).mtimeMs;
    const { store, problems } = withProblems(file);
    const loaded = store.load();
    const restored = Object.fromEntries(store.bind("T1:U1"));
    check(
      "newer: served read-only under its identity",
      loaded.readOnly === true && loaded.disabled === false && store.fileIdentity === "T1:U1" &&
        restored.UNEWER?.display_name === "Newer Person" && !("futureEntry" in restored.UNEWER),
      JSON.stringify(loaded),
    );
    const recorded = store.record("UMEMORY", profile("Memory Only"));
    const flushed = store.flush();
    check(
      "newer: a record and flush answer ok and write nothing (bytes and mtime unchanged)",
      recorded === true && flushed.ok === true && store.stats().pendingSave === false &&
        sha(file) === before && fsSync.statSync(file).mtimeMs === mtime,
    );
    check("newer: never moved aside", siblings(dir, "slack-user-names.json.corrupt-").length === 0);
    check(
      "newer: one newer problem (v2, this one reads v1, readOnly)",
      problems.length === 1 && problems[0].code === "newer" && problems[0].name === "slack-user-names" &&
        problems[0].version === 2 && problems[0].supported === 1 && problems[0].mode === "readOnly",
      JSON.stringify(problems.map((p) => [p.code, p.version, p.mode])),
    );
    store.bind("T2:U2");
    store.flush();
    check("newer: another identity's bind still writes nothing", sha(file) === before);
    const purged = store.purge();
    check(
      "newer: purge removes the file and ends read-only",
      purged === true && !fsSync.existsSync(file) && store.stats().readOnly === false,
      JSON.stringify(store.stats()),
    );
    store.bind("T1:U1");
    store.record("UFRESH", profile("Fresh"));
    store.flush();
    const fresh = readFile(file);
    check(
      "newer: after the purge the next Connect writes a fresh v1 file without the newer keys",
      fresh.version === 1 && fresh.identityKey === "T1:U1" && !("futureTop" in fresh) &&
        JSON.stringify(Object.keys(fresh.users)) === JSON.stringify(["UFRESH"]),
      JSON.stringify(fresh),
    );
  }
  {
    // A newer shape this version can't read: nothing served, still never touched.
    const { dir, file } = tmpFile();
    fsSync.writeFileSync(file, JSON.stringify({ version: 2, identityKey: "T1:U1", users: ["a", "future", "shape"] }));
    const before = sha(file);
    const { store, problems } = withProblems(file);
    const loaded = store.load();
    store.bind("T1:U1");
    store.record("UODD", profile("Odd"));
    store.flush();
    check(
      "newer: a shape this version can't read starts empty, unwritten and in place",
      loaded.readOnly === true && loaded.entries === 0 && sha(file) === before &&
        siblings(dir, "slack-user-names.json.corrupt-").length === 0 && problems.length === 1 && problems[0].code === "newer",
      JSON.stringify({ loaded, problems: problems.map((p) => p.code) }),
    );
  }

  // --- an oversize file keeps the names in memory only, the file untouched ---
  {
    const { dir, file } = tmpFile();
    const text = JSON.stringify({ version: 1, identityKey: "T1:U1", users: {} }) + " ".repeat(600);
    fsSync.writeFileSync(file, text);
    const mtime = fsSync.statSync(file).mtimeMs;
    const warnings = [];
    const { store, problems } = withProblems(file, {
      maxFileBytes: 512,
      log: { warn: (...args) => warnings.push(args.join(" ")) },
    });
    const loaded = store.load();
    store.bind("T1:U1");
    store.record("UBIG", profile("Big"));
    const flushed = store.flush();
    check(
      "an oversize file is left untouched: memory only, no problem, no quarantine",
      loaded.disabled === true && loaded.entries === 0 && flushed.ok === true &&
        fsSync.readFileSync(file, "utf8") === text && fsSync.statSync(file).mtimeMs === mtime &&
        siblings(dir, "slack-user-names.json.corrupt-").length === 0 && problems.length === 0 &&
        warnings.some((line) => line.includes("read limit")),
      `${JSON.stringify(loaded)} ${warnings.join(" | ")}`,
    );
    // A Disconnect removes it; with no file left to protect, the next Connect
    // records and writes again this session.
    const purged = store.purge();
    store.bind("T2:U2");
    store.record("UAFTER", profile("After"));
    const afterFlush = store.flush();
    check(
      "an oversize file: after a purge removes it, the next Connect writes a fresh file",
      purged === true && afterFlush.ok === true && store.stats().disabled === false && fsSync.existsSync(file) &&
        readFile(file).identityKey === "T2:U2" && JSON.stringify(Object.keys(readFile(file).users)) === JSON.stringify(["UAFTER"]),
      JSON.stringify(store.stats()),
    );
  }

  // --- unknown keys: kept at the top and per entry until the user is re-recorded
  //     or another identity binds ---
  {
    const { file } = tmpFile();
    fsSync.writeFileSync(file, JSON.stringify({
      version: 1,
      futureTop: { kept: ["as", "written"] },
      identityKey: "T1:U1",
      users: {
        UKEEP: { d: "Keep", s: clock - DAY, futureEntry: "e-1" },
        UBADA: { d: "Bad Avatar", a: "javascript:alert(1)", s: clock - DAY, futureEntry: 2 },
      },
    }));
    const { store, problems } = withProblems(file);
    store.load();
    const restored = Object.fromEntries(store.bind("T1:U1"));
    check(
      "unknown keys: never reach the directory's profile",
      JSON.stringify(Object.keys(restored.UKEEP || {}).sort()) === JSON.stringify(["display_name", "image_72", "name", "real_name"]),
      JSON.stringify(restored.UKEEP),
    );
    store.record("UOTHER", profile("Other"));
    store.flush();
    const disk = readFile(file);
    check(
      "unknown keys: the top level keeps its own in place",
      JSON.stringify(Object.keys(disk)) === JSON.stringify(["version", "futureTop", "identityKey", "users"]) &&
        disk.version === 1 && JSON.stringify(disk.futureTop) === JSON.stringify({ kept: ["as", "written"] }),
      JSON.stringify(Object.keys(disk)),
    );
    check(
      "unknown keys: an entry keeps its own; an invalid known optional (the avatar) is dropped, not kept raw",
      disk.users.UKEEP?.futureEntry === "e-1" && disk.users.UKEEP.d === "Keep" &&
        disk.users.UBADA?.futureEntry === 2 && !("a" in disk.users.UBADA) && disk.users.UOTHER?.d === "Other",
      JSON.stringify(disk.users),
    );
    check("unknown keys: a current file raises no problem", problems.length === 0);
    clock += 60_000;
    store.record("UKEEP", profile("Keep, Renamed"));
    store.flush();
    const rerecorded = readFile(file);
    check(
      "unknown keys: re-recording that user drops its own; the top level and other entries keep theirs",
      rerecorded.users.UKEEP?.d === "Keep, Renamed" && !("futureEntry" in rerecorded.users.UKEEP) &&
        rerecorded.users.UBADA?.futureEntry === 2 && rerecorded.futureTop?.kept?.length === 2,
      JSON.stringify(rerecorded),
    );
    store.bind("T2:U2");
    store.flush();
    const rebound = readFile(file);
    check(
      "unknown keys: binding another identity drops the top level's",
      rebound.identityKey === "T2:U2" && !("futureTop" in rebound) && Object.keys(rebound.users).length === 0,
      JSON.stringify(rebound),
    );
  }

  // --- a file we cannot read is never overwritten (memory-only) ---
  {
    const { file } = tmpFile();
    fsSync.writeFileSync(file, JSON.stringify({ version: 1, identityKey: "T1:U1", users: {} }));
    const before = fsSync.readFileSync(file, "utf8");
    const { store, problems } = withProblems(file, {
      chmodPrivate: () => {
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      },
    });
    const loaded = store.load();
    store.bind("T1:U1");
    store.record("UMEM", profile("Memory Only"));
    store.flush();
    check(
      "an unreadable file disables persistence instead of being clobbered (no problem raised)",
      loaded.disabled === true && fsSync.readFileSync(file, "utf8") === before && problems.length === 0,
      JSON.stringify(loaded),
    );
  }

  // --- normalization on load: ids, names, avatars, ages, future timestamps ---
  {
    const { file } = tmpFile();
    fsSync.writeFileSync(file, JSON.stringify({
      version: 1,
      identityKey: "T1:U1",
      extra: "kept",
      users: {
        UGOOD: { d: "Good", s: clock - DAY, x: "kept" },
        WGUEST: { r: "Guest Real", s: clock - 2 * DAY },
        UOLD: { d: "Too Old", s: clock - 91 * DAY },
        UFUTURE: { d: "Future", s: clock + 365 * DAY },
        ULONG: { d: "L".repeat(400), a: `https://avatars.slack-edge.test/${"a".repeat(1100)}.png`, s: clock - 3 * DAY },
        UCTRL: { d: "bad\u0000name", s: clock - DAY },
        UEMPTY: { d: "", r: "  ", s: clock - DAY },
        UNOSEEN: { d: "No Seen" },
        // Number() would throw on this lastSeen: only its entry is dropped.
        UHOSTILE: { d: "Hostile", s: { toString: 1 } },
        C0CHANNEL: { d: "Not A User", s: clock - DAY },
        "U lower": { d: "Bad Id", s: clock - DAY },
      },
    }));
    const { store, problems } = withProblems(file);
    store.load();
    const restored = Object.fromEntries(store.bind("T1:U1"));
    check(
      "load keeps only valid user ids with a name and a lastSeen inside the age window (no problem raised)",
      JSON.stringify(Object.keys(restored).sort()) === JSON.stringify(["UFUTURE", "UGOOD", "ULONG", "WGUEST"]) &&
        problems.length === 0,
      JSON.stringify(Object.keys(restored)),
    );
    check(
      "names are bounded to 256 characters and an over-long avatar is dropped",
      restored.ULONG?.display_name.length === 256 && restored.ULONG?.image_72 === null &&
        restored.WGUEST?.real_name === "Guest Real",
      JSON.stringify(restored.ULONG?.display_name.length),
    );
    store.record("UNEWER", profile("Newer"));
    store.flush();
    const saved = readFile(file);
    check(
      "a future lastSeen is clamped to now, and unknown keys round-trip",
      saved.users.UFUTURE?.s === clock && saved.extra === "kept" && saved.users.UGOOD?.x === "kept" &&
        !("a" in saved.users.ULONG),
      JSON.stringify(saved.users.UFUTURE),
    );
  }

  // --- caps: LRU by lastSeen, age on save, and the byte budget ---
  {
    const { file } = tmpFile();
    const store = makeStore(file, { maxEntries: 3 });
    store.load();
    store.bind("T1:U1");
    for (const id of ["UONE", "UTWO", "UTHREE"]) {
      clock += 1_000;
      store.record(id, profile(id));
    }
    clock += 1_000;
    store.record("UONE", profile("UONE renamed")); // refreshes UONE
    clock += 1_000;
    store.record("UFOUR", profile("UFOUR"));
    store.flush();
    check(
      "the count bound evicts the least recently seen entry",
      JSON.stringify(Object.keys(readFile(file).users).sort()) === JSON.stringify(["UFOUR", "UONE", "UTHREE"]),
      JSON.stringify(Object.keys(readFile(file).users)),
    );
    clock += 91 * DAY;
    store.record("UFIVE", profile("UFIVE"));
    store.flush();
    check(
      "entries past the age window are pruned on save",
      JSON.stringify(Object.keys(readFile(file).users)) === JSON.stringify(["UFIVE"]),
      JSON.stringify(Object.keys(readFile(file).users)),
    );
  }
  {
    const { file } = tmpFile();
    const maxFileBytes = 900;
    const store = makeStore(file, { maxFileBytes });
    store.load();
    store.bind("T1:U1");
    for (let index = 0; index < 20; index += 1) {
      clock += 1;
      store.record(`UBYTES${index}`, profile(`Person ${index} ${"x".repeat(40)}`));
    }
    store.flush();
    const size = fsSync.statSync(file).size;
    const kept = Object.keys(readFile(file).users);
    check(
      "the write is bounded by the byte budget and keeps the newest entries",
      size <= maxFileBytes && kept.length > 0 && kept.length < 20 && kept.includes("UBYTES19") &&
        !kept.includes("UBYTES0"),
      JSON.stringify({ size, kept: kept.length }),
    );
    const reloaded = makeStore(file, { maxFileBytes });
    check("a budget-bounded file loads back without quarantine", reloaded.load().entries === kept.length);
  }

  // --- unchanged re-records do not churn; lastSeen refreshes at most daily ---
  {
    const { file } = tmpFile();
    const store = makeStore(file);
    store.load();
    store.bind("T1:U1");
    store.record("USAME", profile("Same"));
    store.flush();
    const firstSeen = readFile(file).users.USAME.s;
    clock += 60_000;
    const unchanged = store.record("USAME", profile("Same"));
    const pendingAfterUnchanged = store.stats().pendingSave;
    const renamed = store.record("USAME", profile("Same, Renamed"));
    store.flush();
    clock += DAY;
    const refreshed = store.record("USAME", profile("Same, Renamed"));
    store.flush();
    check(
      "an unchanged name schedules no save; a change or a day-old sighting does",
      unchanged === false && pendingAfterUnchanged === false && renamed === true && refreshed === true &&
        readFile(file).users.USAME.s === clock && readFile(file).users.USAME.s > firstSeen,
      JSON.stringify(readFile(file).users.USAME),
    );
    check(
      "a nameless profile or a non-user id is never recorded",
      store.record("UNONAME", profile("")) === false && store.record("C0CHANNEL", profile("Chan")) === false &&
        store.record("UNULL", null) === false,
    );
  }

  // --- one person's users.info and users.list shapes are the same name ---
  {
    const { file } = tmpFile();
    const store = makeStore(file);
    store.load();
    store.bind("T1:U1");
    // users.info (compactUserProfile) keeps Slack's empty display_name; the
    // users.list seed carries the folded label there. Same label, same avatar.
    const fromInfo = { display_name: "", real_name: "Jane Doe", name: "jdoe", image_72: "https://avatars.slack-edge.test/j.png" };
    const fromList = { ...fromInfo, display_name: "Jane Doe" };
    store.record("UJANE", fromInfo);
    store.flush();
    clock += 60_000;
    const alternated = [fromList, fromInfo, fromList].map((shape) => store.record("UJANE", shape));
    const pending = store.stats().pendingSave;
    const relabeled = store.record("UJANE", { ...fromInfo, display_name: "JD" });
    const reavatared = store.record("UJANE", { ...fromInfo, display_name: "JD", image_72: "https://avatars.slack-edge.test/k.png" });
    store.flush();
    check(
      "alternating users.info/users.list shapes of one label never reschedule a save",
      alternated.every((changed) => changed === false) && pending === false &&
        relabeled === true && reavatared === true && readFile(file).users.UJANE.d === "JD",
      JSON.stringify({ alternated, pending, relabeled, reavatared }),
    );
  }

  // --- same-millisecond entries keep their eviction order across reloads ---
  {
    const { file } = tmpFile();
    const store = makeStore(file);
    store.load();
    store.bind("T1:U1");
    clock += 1_000;
    // One users.list sweep records every member at the same instant.
    for (const id of ["UTIEA", "UTIEB", "UTIEC"]) store.record(id, profile(id));
    store.flush();
    const order = (key) => {
      const reloaded = makeStore(file);
      reloaded.load();
      return reloaded.bind(key).map(([id]) => id);
    };
    const firstReload = order("T1:U1");
    // Re-save the reloaded order (a later record forces a full rewrite).
    const again = makeStore(file);
    again.load();
    again.bind("T1:U1");
    clock += 1_000;
    again.record("ULATER", profile("Later"));
    again.flush();
    const secondReload = order("T1:U1");
    check(
      "tied lastSeen entries keep their eviction order through save/load cycles",
      JSON.stringify(firstReload) === JSON.stringify(["UTIEA", "UTIEB", "UTIEC"]) &&
        JSON.stringify(secondReload) === JSON.stringify(["UTIEA", "UTIEB", "UTIEC", "ULATER"]),
      JSON.stringify({ firstReload, secondReload }),
    );
  }

  // --- Disconnect (2.7): purge() forgets every name, cancels a pending save,
  //     removes the file, and records nothing until a Connect binds again ---
  {
    const { dir, file } = tmpFile();
    const store = makeStore(file);
    store.load();
    store.bind("T1:U1");
    store.record("UPURGE", profile("Purged"));
    store.flush();
    store.record("UPENDING", profile("Pending"));
    const purged = store.purge();
    const flushed = store.flush();
    const recorded = store.record("UAFTER", profile("After"));
    check(
      "purge removes the file, cancels the pending save and unbinds",
      purged === true && flushed.ok === true && !fsSync.existsSync(file) && recorded === false &&
        store.stats().entries === 0 && store.stats().pendingSave === false && store.fileIdentity === null &&
        siblings(dir, "slack-user-names").length === 0,
      JSON.stringify(store.stats()),
    );
    const reloaded = makeStore(file);
    check("a store loaded after a purge starts empty", reloaded.load().entries === 0 && reloaded.bind("T1:U1").length === 0);
  }
} finally {
  for (const dir of tmpDirs) fsSync.rmSync(dir, { recursive: true, force: true });
}

finish("probe-slack-user-names");
