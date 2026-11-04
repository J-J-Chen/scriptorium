#!/usr/bin/env node
// probe-terminal-registry.mjs — PURE unit for createTerminalRegistry (no server
// boot). Pins the registry's hardening + the atomic/quarantine behavior it
// owns:
//   (1) a real save writes an atomic, parseable file and leaves NO *.tmp sibling
//   (2) an injected writeAtomicJson that throws: the SYNCHRONOUS save rethrows to
//       the caller (WAL rollback depends on it), but the DEBOUNCED saveSoon timer
//       swallows + logs (a bare-timer throw would crash the live server)
//   (3) a corrupt file: readTerminalRegistry() returns [] and quarantines exactly
//       once; a missing file (ENOENT) returns [] WITHOUT quarantining
//   (4) newSession supplies the full default shape (dtachRestoreAlive===undefined /
//       pendingHostResize===null; 4.14: host "ptyhost", legacyAttachPending
//       null, no dtach attach-clear fields) and readOnlyNotice picks the
//       foreign or the legacy dtach notice
//   (5) the Reviews `purpose` flag: only "review" is ever written or restored
//       (cleanTerminalPurpose whitelist), it round-trips through save+read, and a
//       non-review entry stays byte-identical to the pre-Reviews shape
//   (7) the boot load (loadTerminalRegistry, through state-files.js, phase 2
//       increment 2.2a): missing, torn (quarantined, legacy card key), v1 (backed
//       up, written back as v2), v3 (written through: its version, top-level and
//       entry keys kept; the newer card is fyi; its foreign-host entry saved
//       JSON-identical, phase 4 increment 4.13), a newer file that fails
//       validation (quarantined), the owned raw keys (hibernatedAt,
//       aiPendingDone*) never written back from a ptyhost entry, and a
//       {"toString": 1} geometry that no longer throws
//   (8) phase 4 increment 4.13: the restore host mapping (restoredHostKind),
//       migratedFrom written only when set, and the dtach migration's backup
//       (once per boot, the bytes the load read until the boot probes settle,
//       then the file as it is, never a throw)
import fsSync from "node:fs";
import path from "node:path";
import { writeAtomicJson, quarantineCorruptFile } from "../atomic-json.js";
import { stateProblemCard } from "../state-files.js";
import {
  LEGACY_DTACH_NOTICE, READ_ONLY_NOTICE, createTerminalRegistry, cleanTerminalPurpose, readOnlyNotice, registryRawEntry, restoredHostKind,
} from "../terminal-registry.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = tmpDir("registry-probe");

// --- (1) real save is atomic + leaves no temp sibling ---
{
  const registryPath = path.join(tmp, "terminals-ok.json");
  const registry = createTerminalRegistry({ registryPath, writeAtomicJson, quarantineCorruptFile });
  registry.terminals.set("t1", {
    id: "t1",
    cwd: "/x",
    shell: "/bin/zsh",
    createdAt: "2026-09-17T00:00:00.000Z",
    host: "ptyhost",
    cols: 80,
    rows: 24,
  });
  registry.saveTerminalRegistry();
  let parsed = null;
  try {
    parsed = JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
  } catch {
    parsed = null;
  }
  check("save: file parses with version 2 + the session", parsed?.version === 2 && parsed.terminals?.[0]?.id === "t1");
  const siblings = fsSync.readdirSync(tmp).filter((f) => f.startsWith("terminals-ok.json") && f.endsWith(".tmp"));
  check("save: no *.tmp sibling left behind (rename committed)", siblings.length === 0, `saw ${siblings.join(",")}`);
}

// --- (2) sync save rethrows; the debounced timer swallows + logs ---
{
  const registryPath = path.join(tmp, "terminals-throw.json");
  const logged = [];
  const throwingWrite = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  const registry = createTerminalRegistry({
    registryPath,
    writeAtomicJson: throwingWrite,
    quarantineCorruptFile,
    log: { error: (...a) => logged.push(a.join(" ")) },
  });
  registry.terminals.set("t1", { id: "t1", createdAt: "2026-09-17T00:00:00.000Z" });

  let sawThrow = false;
  try {
    registry.saveTerminalRegistry();
  } catch {
    sawThrow = true;
  }
  check("save: the SYNCHRONOUS save rethrows a write failure (WAL rollback relies on it)", sawThrow);

  // A bare-timer throw would be an uncaught exception. Fail loudly if one escapes.
  let escaped = null;
  const onUncaught = (e) => (escaped = e);
  process.once("uncaughtException", onUncaught);
  process.once("unhandledRejection", onUncaught);
  registry.saveTerminalRegistrySoon();
  await sleep(1150); // let the 1000ms debounce fire
  process.removeListener("uncaughtException", onUncaught);
  process.removeListener("unhandledRejection", onUncaught);
  check("saveSoon: the debounced timer does NOT throw/reject on a write failure", escaped === null, escaped ? String(escaped.message || escaped) : "");
  check("saveSoon: the failure was logged via the injected log", logged.some((l) => l.includes("debounced save failed")), logged.join(" | "));
}

// --- (3) corrupt file -> [] + quarantine once; missing file -> [] no quarantine ---
{
  const registryPath = path.join(tmp, "terminals-corrupt.json");
  const tornText = '{"version":2,"terminals":[{"id":"a",'; // truncated
  fsSync.writeFileSync(registryPath, tornText);
  let parseMessage = "";
  try {
    JSON.parse(tornText);
  } catch (error) {
    parseMessage = error.message;
  }
  const quarantined = [];
  const problems = [];
  const logged = [];
  const capture = (...a) => logged.push(a.map(String).join(" "));
  const registry = createTerminalRegistry({
    registryPath,
    writeAtomicJson,
    quarantineCorruptFile: (p) => quarantined.push(p),
    onStateProblem: (p) => problems.push(p),
    log: { log: capture, warn: capture, error: capture },
  });
  const consoleErrors = [];
  const realConsoleError = console.error;
  console.error = (...a) => consoleErrors.push(a.map(String).join(" "));
  let result;
  try {
    result = registry.readTerminalRegistry();
  } finally {
    console.error = realConsoleError;
  }
  check("read: corrupt file returns [] (boot on defaults, don't crash-loop)", Array.isArray(result) && result.length === 0);
  check("read: quarantineCorruptFile called exactly once with the registry path", quarantined.length === 1 && quarantined[0] === registryPath, quarantined.join(","));
  check(
    "read: reported once through onStateProblem as corrupt under the legacy card key",
    problems.length === 1 && problems[0].code === "corrupt" && problems[0].cardKey === "terminal-registry-corrupt" &&
      stateProblemCard(problems[0]).key === "terminal-registry-corrupt",
    JSON.stringify(problems),
  );
  check(
    "read: nothing logged quotes the file's bytes (no parse message, no console.error)",
    consoleErrors.length === 0 && !!parseMessage && !logged.some((l) => l.includes(parseMessage) || l.includes('"id"')),
    [...consoleErrors, ...logged].join(" | "),
  );
}
{
  const registryPath = path.join(tmp, "terminals-missing.json"); // never created
  const quarantined = [];
  const registry = createTerminalRegistry({
    registryPath,
    writeAtomicJson,
    quarantineCorruptFile: (p) => quarantined.push(p),
  });
  const result = registry.readTerminalRegistry();
  check("read: missing file (ENOENT) returns [] WITHOUT quarantining", Array.isArray(result) && result.length === 0 && quarantined.length === 0);
}

// --- (4) newSession supplies the full default shape ---
{
  const registry = createTerminalRegistry({
    registryPath: path.join(tmp, "unused.json"),
    writeAtomicJson,
    quarantineCorruptFile,
  });
  const s = registry.newSession({ id: "t9", cwd: "/x", shell: "/bin/zsh", host: "ptyhost", cols: 0, rows: 0 });
  check(
    "newSession: dtachRestoreAlive stays undefined (the dtach liveness probe gates on !== undefined)",
    Object.prototype.hasOwnProperty.call(s, "dtachRestoreAlive") && s.dtachRestoreAlive === undefined,
  );
  check("newSession: pendingHostResize defaults to null (defaultPtyhostSessionFields spread)", s.pendingHostResize === null);
  check(
    "newSession: overrides win + cols/rows normalized (0 -> defaults 100/28)",
    s.id === "t9" && s.host === "ptyhost" && s.cols === 100 && s.rows === 28,
  );
  check(
    "newSession: ad-hoc fields now explicit (aiExactCapable=false, hotLastFinishTs=null, hostRespliceStreak=0)",
    s.aiExactCapable === false && s.hotLastFinishTs === null && s.hostRespliceStreak === 0,
  );
  // 4.14: the dtach host is gone; a session is ptyhost unless the caller names a legacy or foreign host.
  const bare = registry.newSession({ id: "t-bare" });
  check(
    "newSession (4.14): host defaults to \"ptyhost\", legacyAttachPending is null, the dtach attach-clear fields are gone",
    bare.host === "ptyhost" && Object.prototype.hasOwnProperty.call(bare, "legacyAttachPending") && bare.legacyAttachPending === null
      && ["attachClearBuffer", "pendingAttachClear", "dtachAttachPending"].every((key) => !Object.prototype.hasOwnProperty.call(bare, key)),
    JSON.stringify(Object.keys(bare).filter((key) => /attach|host/i.test(key))),
  );
  check(
    "readOnlyNotice: a live legacy dtach session gets LEGACY_DTACH_NOTICE; a foreign entry (or anything else) READ_ONLY_NOTICE",
    readOnlyNotice({ readOnly: "dtach" }) === LEGACY_DTACH_NOTICE && readOnlyNotice({ readOnly: "foreign" }) === READ_ONLY_NOTICE
      && readOnlyNotice(null) === READ_ONLY_NOTICE && LEGACY_DTACH_NOTICE !== READ_ONLY_NOTICE,
  );
  const s2 = registry.newSession({});
  check(
    "newSession: fresh mutable collections per call (own Set instances)",
    s.clients instanceof Set && s.agentRetiredInvocationTokens instanceof Set && s.clients !== s2.clients,
  );
}

// --- (5) the Reviews purpose flag: whitelist, round-trip, legacy bytes ---
{
  check(
    "purpose: cleanTerminalPurpose keeps only \"review\"",
    cleanTerminalPurpose("review") === "review" &&
      [undefined, null, "", "Review", "admin", " review", 1, {}, ["review"]].every(
        (value) => cleanTerminalPurpose(value) === null,
      ),
  );
  const saveOne = (name, overrides) => {
    const registryPath = path.join(tmp, name);
    const registry = createTerminalRegistry({ registryPath, writeAtomicJson, quarantineCorruptFile });
    const session = registry.newSession({
      id: "t5",
      cwd: "/x",
      shell: "/bin/zsh",
      createdAt: "2026-10-01T00:00:00.000Z",
      host: "ptyhost",
      ...overrides,
    });
    registry.terminals.set(session.id, session);
    registry.saveTerminalRegistry();
    return { registry, session, text: fsSync.readFileSync(registryPath, "utf8") };
  };
  const plain = saveOne("terminals-plain.json", {});
  check("purpose: newSession defaults to null", plain.session.purpose === null);
  const plainEntry = JSON.parse(plain.text).terminals[0];
  check(
    "purpose: a non-review entry carries no purpose key (pre-Reviews shape)",
    !Object.prototype.hasOwnProperty.call(plainEntry, "purpose"),
    Object.keys(plainEntry).join(","),
  );
  const bogus = saveOne("terminals-bogus.json", { purpose: "admin" });
  check("purpose: an unknown in-memory purpose is never written (byte-identical)", bogus.text === plain.text);
  const review = saveOne("terminals-review.json", { purpose: "review" });
  const reviewEntry = JSON.parse(review.text).terminals[0];
  check("purpose: a review entry persists purpose:\"review\"", reviewEntry.purpose === "review");
  const { purpose: _purpose, ...withoutPurpose } = reviewEntry;
  check(
    "purpose: removing it leaves exactly the legacy entry (no other shape change)",
    JSON.stringify(withoutPurpose) === JSON.stringify(plainEntry),
  );
  const [readBack] = review.registry.readTerminalRegistry();
  check(
    "purpose: round-trips save -> read -> restore whitelist",
    cleanTerminalPurpose(readBack?.purpose) === "review",
  );
  const handEdited = path.join(tmp, "terminals-hand-edited.json");
  fsSync.writeFileSync(
    handEdited,
    JSON.stringify({ version: 2, terminals: [{ ...plainEntry, purpose: "admin" }] }),
  );
  const [edited] = createTerminalRegistry({
    registryPath: handEdited,
    writeAtomicJson,
    quarantineCorruptFile,
  }).readTerminalRegistry();
  check("purpose: a hand-edited unknown purpose restores as null", cleanTerminalPurpose(edited?.purpose) === null);
}

// --- (6) hotWaitOrigin: the open WAKE item's wait origin survives a restart ---
{
  const saveOrigin = (name, hotWaitOrigin) => {
    const registryPath = path.join(tmp, name);
    const registry = createTerminalRegistry({ registryPath, writeAtomicJson, quarantineCorruptFile });
    const session = registry.newSession({ id: "t6", cwd: "/x", shell: "/bin/zsh", host: "ptyhost" });
    if (hotWaitOrigin !== undefined) session.hotWaitOrigin = hotWaitOrigin;
    registry.terminals.set(session.id, session);
    registry.saveTerminalRegistry();
    return { session, entry: registry.readTerminalRegistry()[0] };
  };
  const fresh = saveOrigin("terminals-origin-none.json");
  check("hotWaitOrigin: newSession defaults to null, saved as null",
    fresh.session.hotWaitOrigin === null && fresh.entry?.hotWaitOrigin === null);
  check("hotWaitOrigin: \"prompt\" and \"message\" round-trip save -> read",
    saveOrigin("terminals-origin-prompt.json", "prompt").entry?.hotWaitOrigin === "prompt" &&
      saveOrigin("terminals-origin-message.json", "message").entry?.hotWaitOrigin === "message");
  check("hotWaitOrigin: an unknown in-memory value is written as null",
    saveOrigin("terminals-origin-bogus.json", "dialog").entry?.hotWaitOrigin === null);
}

// --- (7) the boot load: loadTerminalRegistry through state-files.js ---
{
  const dir = fsSync.mkdtempSync(path.join(tmp, "load-"));
  const backupDir = path.join(dir, "backups");
  const quiet = { log() {}, warn() {}, error() {} };
  const boot = (name, text) => {
    const registryPath = path.join(dir, name);
    if (text !== undefined) fsSync.writeFileSync(registryPath, text);
    const problems = [];
    const registry = createTerminalRegistry({
      registryPath,
      writeAtomicJson,
      quarantineCorruptFile,
      backupDir,
      onStateProblem: (p) => problems.push(p),
      log: quiet,
    });
    return { registry, registryPath, problems, items: registry.loadTerminalRegistry() };
  };
  const corruptSiblings = (name) => fsSync.readdirSync(dir).filter((n) => n.startsWith(`${name}.corrupt-`));
  const legacyCorrupt = (problems) =>
    problems.length === 1 && problems[0].code === "corrupt" && stateProblemCard(problems[0]).key === "terminal-registry-corrupt";
  // Restore's own step, minus its side effects: the entry as read rides on the
  // session (registryRaw), and every known field is this version's; a foreign
  // entry (an unknown host) rides whole (foreignEntry), written back verbatim.
  const restoreAndSave = ({ registry, registryPath }, items) => {
    for (const item of items) {
      const kind = restoredHostKind(item);
      const session =
        kind === "foreign"
          ? registry.newSession({ id: item.id, host: "foreign", readOnly: "foreign", foreignEntry: structuredClone(item) })
          : registry.newSession({
              id: item.id,
              cwd: item.cwd,
              shell: item.shell,
              createdAt: item.createdAt,
              host: kind === "ptyhost" ? "ptyhost" : "dtach",
              cols: item.cols,
              rows: item.rows,
              exitedAt: item.exitedAt || null,
              registryRaw: registryRawEntry(item),
            });
      registry.terminals.set(session.id, session);
    }
    registry.saveTerminalRegistry();
    return JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
  };

  const missing = boot("missing.json");
  check(
    "load: a missing file is [] with no problem and nothing moved aside",
    missing.items.length === 0 && missing.problems.length === 0 && corruptSiblings("missing.json").length === 0,
  );

  const torn = boot("torn.json", '{"version":2,"terminals":[{"id":"a",');
  check(
    "load: a torn file is [], moved aside once, one corrupt problem under the legacy card key",
    torn.items.length === 0 && corruptSiblings("torn.json").length === 1 && !fsSync.existsSync(torn.registryPath) &&
      legacyCorrupt(torn.problems),
    JSON.stringify(torn.problems),
  );

  const entry = { id: "t-old", cwd: "/x", shell: "/bin/zsh", createdAt: "2026-10-01T00:00:00.000Z", host: "ptyhost", cols: 80, rows: 24 };
  const v1Text = JSON.stringify({ version: 1, terminals: [entry] });
  const v1 = boot("v1.json", v1Text);
  const v1Backups = fsSync.existsSync(backupDir) ? fsSync.readdirSync(backupDir).filter((n) => n.startsWith("v1.json.v1.")) : [];
  const v1Backup = v1Backups.length === 1 ? path.join(backupDir, v1Backups[0]) : null;
  check(
    "load: a v1 file is read as it is (no problem) after a byte-exact 0600 backup",
    v1.items.length === 1 && v1.items[0].id === "t-old" && v1.problems.length === 0 && !!v1Backup &&
      fsSync.readFileSync(v1Backup, "utf8") === v1Text && (fsSync.statSync(v1Backup).mode & 0o777) === 0o600,
    `backups=${v1Backups.join(",")}`,
  );
  const v1Saved = restoreAndSave(v1, v1.items);
  check("save: a v1 file is written back as v2", v1Saved.version === 2 && v1Saved.terminals?.[0]?.id === "t-old");

  const futureEntry = {
    id: "t-future",
    cwd: "/x",
    shell: "/bin/zsh",
    createdAt: "2026-10-01T00:00:00.000Z",
    host: "tmux-future",
    cols: 80,
    rows: 24,
    exitedAt: "2026-10-01T01:00:00.000Z",
    futureField: { nested: "kept" },
    hibernatedAt: "2026-10-01T02:00:00.000Z",
    aiPendingDoneEpisodeTs: 123,
    aiPendingDoneSpoolKey: "spool-a",
    aiPendingDoneSpoolMtimeMs: 456,
  };
  // A ptyhost entry from the same newer file: this version's keys are its own,
  // the unknown ones ride along.
  const futurePtyEntry = {
    ...futureEntry,
    id: "t-future-pty",
    host: "ptyhost",
  };
  const v3Text = JSON.stringify({ version: 3, futureTop: { mark: "kept" }, terminals: [futureEntry, futurePtyEntry] });
  const v3 = boot("v3.json", v3Text);
  const newer = v3.problems[0];
  const newerCard = newer ? stateProblemCard(newer) : null;
  check(
    "load: a v3 file is served (its entries as written) and left untouched",
    v3.items.length === 2 && v3.items[0].futureField?.nested === "kept" && fsSync.readFileSync(v3.registryPath, "utf8") === v3Text &&
      corruptSiblings("v3.json").length === 0,
  );
  check(
    "load: one newer problem (writeThrough), its card state-file:terminals:newer at fyi",
    v3.problems.length === 1 && newer.code === "newer" && newer.mode === "writeThrough" && newer.version === 3 &&
      newerCard.key === "state-file:terminals:newer" && newerCard.priority === "fyi",
    JSON.stringify(v3.problems),
  );
  const v3Saved = restoreAndSave(v3, v3.items);
  const savedFuture = v3Saved.terminals?.find((t) => t.id === "t-future") || {};
  const savedFuturePty = v3Saved.terminals?.find((t) => t.id === "t-future-pty") || {};
  check("save: a v3 file is written through at v3, its unknown top-level key kept", v3Saved.version === 3 && v3Saved.futureTop?.mark === "kept");
  check(
    "save: a foreign-host entry is written back JSON-identical (its host, unknown key, hibernatedAt and aiPendingDone* as read)",
    JSON.stringify(savedFuture) === JSON.stringify(futureEntry),
    JSON.stringify(savedFuture),
  );
  check(
    "save: a ptyhost entry keeps its unknown key, host ptyhost",
    savedFuturePty.futureField?.nested === "kept" && savedFuturePty.host === "ptyhost",
    JSON.stringify(savedFuturePty),
  );
  check(
    "save: the keys this version owns are never written back from a ptyhost entry's raw copy (hibernatedAt cleared in memory, aiPendingDone*)",
    !("hibernatedAt" in savedFuturePty) && !Object.keys(savedFuturePty).some((k) => k.startsWith("aiPendingDone")),
    Object.keys(savedFuturePty).join(","),
  );
  const fresh = v3.registry.newSession({ id: "t-fresh", cwd: "/x", shell: "/bin/zsh", host: "ptyhost" });
  v3.registry.terminals.set(fresh.id, fresh);
  v3.registry.saveTerminalRegistry();
  const freshEntry = JSON.parse(fsSync.readFileSync(v3.registryPath, "utf8")).terminals.find((t) => t.id === "t-fresh");
  check(
    "save: a fresh session beside it stays whitelisted (no raw keys, host ptyhost)",
    !!freshEntry && !("futureField" in freshEntry) && freshEntry.host === "ptyhost",
  );

  const badNewer = boot("v3-bad.json", JSON.stringify({ version: 3, terminals: {} }));
  check(
    "load: a newer file that fails validation is moved aside (legacy card key), never written over",
    badNewer.items.length === 0 && corruptSiblings("v3-bad.json").length === 1 && !fsSync.existsSync(badNewer.registryPath) &&
      legacyCorrupt(badNewer.problems),
    JSON.stringify(badNewer.problems),
  );

  const failing = boot("failing.json", JSON.stringify({ version: 2, terminals: [entry] }));
  failing.registry.quarantineTerminalRegistry("had 1 entry that could not be restored (TypeError)");
  check(
    "quarantineTerminalRegistry: moves the file aside once and reports corrupt under the legacy card key",
    corruptSiblings("failing.json").length === 1 && !fsSync.existsSync(failing.registryPath) && legacyCorrupt(failing.problems),
  );

  check(
    "registryRawEntry: a non-object entry has no raw copy",
    [null, undefined, "t1", 3, ["t1"]].every((value) => registryRawEntry(value) === null),
  );
  let threw = null;
  let odd = null;
  try {
    odd = failing.registry.newSession({ id: "t-odd", cols: { toString: 1 }, rows: { toString: 1 } });
  } catch (error) {
    threw = error;
  }
  check(
    "newSession: a {\"toString\": 1} geometry falls back to 100x28 instead of throwing",
    !threw && odd?.cols === 100 && odd?.rows === 28,
    threw ? threw.message : "",
  );
}

// --- (8) phase 4 increment 4.13: host mapping, migratedFrom, the migration backup ---
{
  check(
    "restoredHostKind: ptyhost; a missing, null or \"dtach\" host is legacy; anything else is foreign",
    restoredHostKind({ host: "ptyhost" }) === "ptyhost" &&
      [{}, { host: null }, { host: "dtach" }].every((item) => restoredHostKind(item) === "legacy") &&
      [{ host: "futurehost" }, { host: "" }, { host: 3 }, { host: { kind: "x" } }].every((item) => restoredHostKind(item) === "foreign"),
  );
  const dir = fsSync.mkdtempSync(path.join(tmp, "migrate-"));
  const backupDir = path.join(dir, "backups");
  const registryPath = path.join(dir, "terminals.json");
  const legacyText = JSON.stringify({
    version: 2,
    terminals: [
      { id: "t-legacy", cwd: "/x", shell: "/bin/zsh", createdAt: "2026-10-01T00:00:00.000Z", host: "dtach", cols: 80, rows: 24 },
      { id: "t-nohost", cwd: "/x", shell: "/bin/zsh", createdAt: "2026-10-01T00:00:00.000Z", cols: 80, rows: 24 },
    ],
  });
  fsSync.writeFileSync(registryPath, legacyText);
  const lines = [];
  const log = { info: (line) => lines.push(line), log() {}, warn: (line) => lines.push(line), error() {} };
  const registry = createTerminalRegistry({ registryPath, writeAtomicJson, quarantineCorruptFile, backupDir, log });
  const items = registry.loadTerminalRegistry();
  // The boot's restore save rewrites the file before any probe resolves.
  for (const item of items) {
    registry.terminals.set(item.id, registry.newSession({ id: item.id, cwd: item.cwd, shell: item.shell, host: "dtach", registryRaw: registryRawEntry(item) }));
  }
  registry.saveTerminalRegistry();
  const first = registry.backupBeforeDtachMigration();
  const second = registry.backupBeforeDtachMigration();
  const copies = fsSync.existsSync(backupDir) ? fsSync.readdirSync(backupDir) : [];
  check(
    "backupBeforeDtachMigration: one copy per boot, of the bytes the load read (not the restore save's), 0600",
    typeof first === "string" && second === null && copies.length === 1 && fsSync.readFileSync(first, "utf8") === legacyText &&
      (fsSync.statSync(first).mode & 0o777) === 0o600 && /^terminals\.json\.v2\./.test(path.basename(first)),
    `copies=${copies.join(",")}`,
  );
  check("backupBeforeDtachMigration: logs the copy", lines.some((line) => /\[terminals\] backed up terminals\.json as backups\/terminals\.json\.v2\./.test(line)), lines.join(" | "));
  const legacy = registry.terminals.get("t-legacy");
  legacy.host = "ptyhost";
  legacy.migratedFrom = "dtach";
  registry.saveTerminalRegistry();
  const saved = JSON.parse(fsSync.readFileSync(registryPath, "utf8")).terminals;
  check(
    "save: a migrated entry is host ptyhost with migratedFrom \"dtach\"; one never migrated has no migratedFrom key",
    saved.find((t) => t.id === "t-legacy")?.host === "ptyhost" && saved.find((t) => t.id === "t-legacy")?.migratedFrom === "dtach" &&
      !("migratedFrom" in saved.find((t) => t.id === "t-nohost")),
    JSON.stringify(saved),
  );
  const noDir = createTerminalRegistry({ registryPath: path.join(dir, "missing.json"), writeAtomicJson, quarantineCorruptFile, log });
  let threw = null;
  let result;
  try {
    result = noDir.backupBeforeDtachMigration();
  } catch (error) {
    threw = error;
  }
  check("backupBeforeDtachMigration: never throws (no file, no backup dir): null, logged", !threw && result === null && lines.some((line) => /migrating anyway/.test(line)));
  // A boot whose probes all settled without a migration (a live master, a
  // timeout): the boot's bytes are released, so a view-time migration later
  // copies the file as it is then, keeping the terminals created since boot.
  {
    const lateDir = fsSync.mkdtempSync(path.join(tmp, "migrate-late-"));
    const latePath = path.join(lateDir, "terminals.json");
    const lateBackups = path.join(lateDir, "backups");
    fsSync.writeFileSync(latePath, legacyText);
    const late = createTerminalRegistry({ registryPath: latePath, writeAtomicJson, quarantineCorruptFile, backupDir: lateBackups, log });
    for (const item of late.loadTerminalRegistry()) {
      late.terminals.set(item.id, late.newSession({ id: item.id, cwd: item.cwd, shell: item.shell, host: "dtach", registryRaw: registryRawEntry(item) }));
    }
    late.terminals.set("t-since-boot", late.newSession({ id: "t-since-boot", cwd: "/x", shell: "/bin/zsh", host: "ptyhost" }));
    late.saveTerminalRegistry();
    late.releaseDtachBootBytes();
    const nowText = fsSync.readFileSync(latePath, "utf8");
    const copy = late.backupBeforeDtachMigration();
    check(
      "backupBeforeDtachMigration after releaseDtachBootBytes: the file as it is now (a terminal created since boot kept), not the load's bytes",
      typeof copy === "string" && fsSync.readFileSync(copy, "utf8") === nowText && nowText !== legacyText && nowText.includes("t-since-boot"),
      typeof copy === "string" ? fsSync.readFileSync(copy, "utf8").slice(0, 200) : String(copy),
    );
  }
  const fresh = registry.newSession({ id: "t-defaults", host: "ptyhost" });
  check(
    "newSession: migratedFrom, dtachMigratedAt, readOnly and foreignEntry default to null",
    fresh.migratedFrom === null && fresh.dtachMigratedAt === null && fresh.readOnly === null && fresh.foreignEntry === null,
  );
}

try {
  fsSync.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* best effort */
}

finish("probe-terminal-registry");
