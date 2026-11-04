#!/usr/bin/env node
// Disk persistence, isolation, run fencing and bounded saved Slack results; the
// state-files.js load (2.2b): a v1 file backed up and read as it is, a newer
// version's served read-only and never written until clearAll removes it,
// unknown keys kept at the top and per entry but never listed or returned, an
// oversize file left untouched (503), a directory, version-less or malformed
// file quarantined with one corrupt problem, and metadata over the write
// budget at load quarantined too (a newer file stays, served empty).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomicJson } from "../atomic-json.js";
import { createSlackSearchHistory } from "../plugins/slack/server/slack-search-history.js";
import { normalizeSlackSearchInput } from "../plugins/slack/server/slack-search-model.js";

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "probe-slack-search-history-"));
const identity = "TONE:UONE", otherIdentity = "TTWO:UTWO";
const question = { query: "When did launch happen?", mode: "answer", filters: {}, priorQuestions: ["Who owns launch?"] };
const capabilities = { known: true, publicChannel: true, privateChannel: true, im: true, mpim: true };
let checks = 0, fileCount = 0, time = 10_000;
const file = () => path.join(temporary, `history-${++fileCount}.json`);
const now = () => ++time;
const source = (number = 1, extra = {}) => ({
  id: `source${number}`, channelId: "CONE", channelName: "launch", conversationType: "public_channel", conversationLabel: "#launch",
  ts: `1700000000.${String(number).padStart(6, "0")}`, userId: "UAUTHOR", userName: "Author", text: `Launch detail ${number}`,
  permalink: `https://fixture.slack.com/archives/CONE/p1700000000${String(number).padStart(6, "0")}`,
  context: [{ ts: "1699999999.000001", userId: "UBEFORE", userName: "Before", text: "Prior discussion" }], ...extra,
});
const result = (extra = {}) => ({
  accessKey: JSON.stringify(capabilities), coverage: "untrusted label", channelTypes: ["ignored"], missingScopes: ["ignored"],
  matches: [source()], answer: { paragraphs: [{ text: "Launch happened yesterday.", sourceIds: ["source1"] }], insufficientEvidence: false },
  sourceIdsUsed: ["source1"], research: { calls: 3, searches: 2, reads: 1, sources: 1, limited: false }, ...extra,
});
function check(label, action) { action(); console.log(`ok ${++checks} - ${label}`); }
const quiet = { warn() {}, log() {} };
const sha = (location) => createHash("sha256").update(fs.readFileSync(location)).digest("hex");
const quarantinesOf = (location) => fs.readdirSync(path.dirname(location))
  .filter((name) => name.startsWith(`${path.basename(location)}.corrupt-`));
// A store whose state-file problems land in `problems`.
function withProblems(location, options = {}) {
  const problems = [];
  const store = createSlackSearchHistory({ path: location, now, log: quiet, onStateProblem: (problem) => problems.push(problem), ...options });
  return { store, problems };
}
const isHistoryUnavailable = (error) => error.code === "history_unavailable" && error.status === 503;

try {
  check("saved answers and messages survive restart privately; list exposes metadata only", () => {
    const location = file(), store = createSlackSearchHistory({ path: location, now });
    const entry = store.record(identity, question);
    const snapshot = result({ token: "TOKEN_SECRET", requestId: "REQUEST_SECRET", cursor: "CURSOR_SECRET" });
    snapshot.matches[0].token = "SOURCE_TOKEN_SECRET";
    snapshot.answer.token = "ANSWER_TOKEN_SECRET";
    snapshot.research.token = "RESEARCH_TOKEN_SECRET";
    assert.equal(store.saveResult(identity, entry.id, entry.runId, snapshot), true);
    store.record(otherIdentity, { ...question, query: "Other workspace" });
    const restored = createSlackSearchHistory({ path: location });
    const [metadata] = restored.list(identity);
    assert.equal(metadata.hasResult, true); assert.equal(metadata.resultKind, "answer"); assert.equal(metadata.messageCount, 1);
    for (const key of ["result", "runId", "resultRunId", "matches", "answer", "accessKey"]) assert.equal(key in metadata, false);
    const loaded = restored.get(identity, entry.id);
    assert.equal(loaded.resultRunId, entry.runId);
    assert.equal(loaded.result.answer.paragraphs[0].text, snapshot.answer.paragraphs[0].text);
    assert.equal(loaded.result.matches[0].context[0].text, "Prior discussion");
    assert.deepEqual(loaded.result.channelTypes, ["public_channel", "private_channel", "im", "mpim"]);
    assert.equal(loaded.result.savedAt, metadata.resultSavedAt);
    assert.equal(restored.get(otherIdentity, entry.id), null);
    loaded.result.matches[0].text = "MUTATED";
    assert.notEqual(restored.get(identity, entry.id).result.matches[0].text, "MUTATED");
    assert.equal(fs.statSync(location).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(location, "utf8"), /TOKEN_SECRET|REQUEST_SECRET|CURSOR_SECRET/);
    const messages = restored.record(identity, { ...question, mode: "messages" });
    assert.equal(restored.saveResult(identity, messages.id, messages.runId, result({ answer: null })), true);
    assert.equal(restored.list(identity)[0].resultKind, "messages");
  });

  check("v1 questions migrate without inventing results or losing original input", () => {
    const location = file();
    writeAtomicJson(location, { version: 1, identities: { [identity]: [{ id: "old-question", ...question, createdAt: 2, updatedAt: 3 }] } });
    const v1Bytes = fs.readFileSync(location);
    const lines = [];
    const { store, problems } = withProblems(location, { log: { warn() {}, log: (line) => lines.push(line) } });
    const backups = fs.readdirSync(path.join(temporary, "backups")).filter((name) => name.startsWith(`${path.basename(location)}.v1.`));
    assert.equal(backups.length, 1);
    const backup = path.join(temporary, "backups", backups[0]);
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(backup).equals(v1Bytes));
    assert.equal(problems.length, 0);
    assert.ok(lines.some((line) => line.includes("[state] slack-search-history: migrated")));
    assert.deepEqual(store.list(identity), [{ id: "old-question", ...normalizeSlackSearchInput(question), createdAt: 2, updatedAt: 3, hasResult: false }]);
    const repeated = store.record(identity, question);
    assert.equal(repeated.id, "old-question"); assert.equal(repeated.createdAt, 2);
    assert.ok(repeated.runId); assert.equal(repeated.result, undefined);
    assert.equal(JSON.parse(fs.readFileSync(location, "utf8")).version, 2);
  });

  check("new runs retain saved results but fence stale saves and restored older results", () => {
    const store = createSlackSearchHistory({ path: file(), now });
    const first = store.record(identity, question);
    assert.equal(store.saveResult(identity, first.id, first.runId, result()), true);
    const second = store.record(identity, question);
    assert.equal(second.id, first.id); assert.notEqual(second.runId, first.runId); assert.equal(second.resultRunId, first.runId);
    assert.ok(second.result); assert.equal(store.list(identity).length, 1);
    assert.equal(store.saveResult(identity, first.id, first.runId, result({ answer: null })), false);
    assert.equal(store.get(identity, first.id).result.answer.paragraphs[0].text, "Launch happened yesterday.");
    assert.equal(store.saveResult(identity, second.id, second.runId, result({ answer: null })), true);
    assert.equal(store.get(identity, second.id).resultRunId, second.runId);
  });

  check("delete, clear, other identities and capacity eviction cannot be undone by late saves", () => {
    const store = createSlackSearchHistory({ path: file(), now });
    const entry = store.record(identity, question);
    store.remove(identity, entry.id);
    assert.equal(store.saveResult(identity, entry.id, entry.runId, result()), false);
    assert.equal(store.get(identity, entry.id), null);
    const retry = store.record(identity, question);
    assert.notEqual(retry.id, entry.id);
    assert.equal(store.saveResult(otherIdentity, retry.id, retry.runId, result()), false);
    store.clear(identity);
    assert.equal(store.saveResult(identity, retry.id, retry.runId, result()), false);
    const oldest = store.record(identity, question);
    for (let n = 0; n < 50; n++) store.record(identity, { ...question, query: `Question ${n}` });
    assert.equal(store.list(identity).length, 50);
    assert.equal(store.saveResult(identity, oldest.id, oldest.runId, result()), false);
  });

  check("unsafe links, invalid source identity, access mismatch and unsupported citations never persist", () => {
    const store = createSlackSearchHistory({ path: file(), now });
    const entry = store.record(identity, question);
    assert.equal(store.saveResult(identity, entry.id, entry.runId, result()), true);
    const invalid = [
      result({ matches: [source(1, { permalink: "javascript:alert(1)" })] }),
      result({ matches: [source(1, { permalink: "https://fixture.slack.com.evil.test/" })] }),
      result({ matches: [source(1, { permalink: "https://token@fixture.slack.com/" })] }),
      result({ matches: [source(1, { channelId: "INVALID" })] }),
      result({ matches: [source(1, { id: 123 })], sourceIdsUsed: [123] }),
      result({ matches: [source(1, { ts: "invalid" })] }),
      result({ matches: [source(), source()] }),
      result({ matches: [source(1, { channelId: "DONE", conversationType: "im" })], accessKey: JSON.stringify({ known: true, publicChannel: true }) }),
      result({ answer: { paragraphs: [{ text: "Unsupported", sourceIds: ["unknown"] }], insufficientEvidence: false } }),
      result({ sourceIdsUsed: [] }), result({ sourceIdsUsed: ["unknown"] }), result({ accessKey: "malformed" }),
    ];
    for (const snapshot of invalid) assert.equal(store.saveResult(identity, entry.id, entry.runId, snapshot), false);
    assert.equal(store.get(identity, entry.id).result.answer.paragraphs[0].text, "Launch happened yesterday.");
    assert.throws(() => store.list("__proto__"), (error) => error.code === "slack_identity_changed");
  });

  check("corrupt snapshots are dropped on load while their questions remain available", () => {
    const location = file(), store = createSlackSearchHistory({ path: location, now });
    const entry = store.record(identity, question);
    store.saveResult(identity, entry.id, entry.runId, result());
    const data = JSON.parse(fs.readFileSync(location, "utf8"));
    data.identities[identity][0].result.answer.paragraphs[0].sourceIds = ["missing"];
    writeAtomicJson(location, data, { mode: 0o600 });
    const restored = createSlackSearchHistory({ path: location });
    assert.equal(restored.list(identity)[0].hasResult, false);
    assert.equal(restored.get(identity, entry.id).query, question.query);
    assert.equal(restored.get(identity, entry.id).result, undefined);
    assert.ok(fs.existsSync(location));
  });

  check("result byte limits retain cited sources and bound Unicode-heavy evidence", () => {
    const store = createSlackSearchHistory({ path: file(), now });
    const entry = store.record(identity, question);
    const snapshot = result({ matches: Array.from({ length: 100 }, (_, n) => source(n + 1, { text: "界".repeat(6_000) })),
      sourceIdsUsed: ["source1"] });
    assert.equal(store.saveResult(identity, entry.id, entry.runId, snapshot), true);
    const saved = store.get(identity, entry.id).result;
    assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= 400 * 1024);
    assert.ok(saved.matches.length > 1 && saved.matches.length < 100);
    assert.ok(saved.matches.some((match) => match.id === "source1"));
    assert.deepEqual(saved.sourceIdsUsed, ["source1"]);
    assert.deepEqual(saved.answer, snapshot.answer);
  });

  check("per-identity and global budgets evict oldest results while retaining all questions", () => {
    const location = file(), store = createSlackSearchHistory({ path: location, now,
      maxIdentityBytes: 6_500, maxFileBytes: 9_000 });
    const saved = [];
    for (let n = 0; n < 4; n++) {
      const key = n < 3 ? identity : otherIdentity;
      const entry = store.record(key, { ...question, query: `Question ${n}` });
      assert.equal(store.saveResult(key, entry.id, entry.runId,
        result({ matches: [source(1, { text: "x".repeat(2_000) })] })), true);
      saved.push(entry);
    }
    assert.equal(store.list(identity).length, 3);
    assert.equal(store.list(otherIdentity).length, 1);
    assert.equal(store.get(identity, saved[0].id).result, undefined);
    assert.ok(store.get(otherIdentity, saved[3].id).result);
    assert.ok(fs.statSync(location).size <= 9_000);
    const restored = createSlackSearchHistory({ path: location, maxIdentityBytes: 6_500, maxFileBytes: 9_000 });
    assert.deepEqual(restored.list(identity), store.list(identity));
    const global = createSlackSearchHistory({ path: file(), now, maxIdentityBytes: 100_000, maxFileBytes: 5_000 });
    const older = global.record(identity, question);
    global.saveResult(identity, older.id, older.runId, result({ matches: [source(1, { text: "x".repeat(2_000) })] }));
    const newer = global.record(otherIdentity, question);
    global.saveResult(otherIdentity, newer.id, newer.runId, result({ matches: [source(1, { text: "x".repeat(2_000) })] }));
    assert.equal(global.list(identity)[0].hasResult, false);
    assert.equal(global.list(otherIdentity)[0].hasResult, true);
  });

  check("failed writes leave memory and previously saved disk data unchanged", () => {
    const location = file(); let rejectWrite = false;
    const store = createSlackSearchHistory({ path: location, now, write(...args) {
      if (rejectWrite) throw new Error("SECRET_DISK_PATH");
      writeAtomicJson(...args);
    } });
    const entry = store.record(identity, question);
    store.saveResult(identity, entry.id, entry.runId, result());
    const previous = store.get(identity, entry.id), disk = fs.readFileSync(location, "utf8");
    rejectWrite = true;
    for (const action of [() => store.saveResult(identity, entry.id, entry.runId, result({ answer: null })),
      () => store.record(identity, question), () => store.remove(identity, entry.id), () => store.clear(identity)]) {
      assert.throws(action, (error) => { assert.equal(error.code, "history_unavailable"); assert.doesNotMatch(error.message, /SECRET_DISK_PATH/); return true; });
      assert.deepEqual(store.get(identity, entry.id), previous);
      assert.equal(fs.readFileSync(location, "utf8"), disk);
    }
  });

  check("malformed JSON is quarantined before new private history is written", () => {
    const location = file(); fs.writeFileSync(location, "{bad");
    const { store, problems } = withProblems(location);
    assert.deepEqual(store.list(identity), []);
    assert.ok(fs.readdirSync(temporary).some((name) => name.startsWith(`${path.basename(location)}.corrupt-`)));
    assert.equal(problems.length, 1);
    assert.equal(problems[0].code, "corrupt"); assert.equal(problems[0].name, "slack-search-history");
    assert.equal(problems[0].cardKey, undefined);
    assert.equal(path.basename(problems[0].quarantinedTo), quarantinesOf(location)[0]);
    store.record(identity, question);
    assert.equal(fs.statSync(location).mode & 0o777, 0o600);
  });

  check("a directory in its place or a version-less file is quarantined with one corrupt problem", () => {
    for (const [make, detail] of [
      [(location) => fs.mkdirSync(location), "is not a regular file"],
      [(location) => writeAtomicJson(location, { identities: { [identity]: [] } }), "has an unrecognised version"],
    ]) {
      const location = file(); make(location);
      const { store, problems } = withProblems(location);
      assert.deepEqual(store.list(identity), []);
      assert.equal(fs.existsSync(location), false);
      assert.equal(quarantinesOf(location).length, 1);
      assert.equal(problems.length, 1); assert.equal(problems[0].code, "corrupt"); assert.equal(problems[0].detail, detail);
      store.record(identity, question);
      assert.equal(JSON.parse(fs.readFileSync(location, "utf8")).version, 2);
    }
  });

  check("a newer version's history is served read-only, never moved, until clearAll removes it", () => {
    const location = file();
    const at = 5_000;
    writeAtomicJson(location, { version: 3, futureTop: { kept: true }, identities: {
      [identity]: [{ id: "newer-question", ...question, createdAt: at, updatedAt: at, futureEntry: 1 }],
    } });
    const before = sha(location), mtime = fs.statSync(location).mtimeMs;
    const { store, problems } = withProblems(location);
    assert.deepEqual(store.list(identity).map((entry) => entry.id), ["newer-question"]);
    assert.equal("futureEntry" in store.list(identity)[0], false);
    const entry = store.record(identity, { ...question, query: "Asked this session" });
    assert.equal(store.saveResult(identity, entry.id, entry.runId, result()), true);
    assert.equal(store.get(identity, entry.id).result.answer.paragraphs[0].text, "Launch happened yesterday.");
    assert.deepEqual(store.remove(identity, "newer-question").map((item) => item.id), [entry.id]);
    assert.equal(sha(location), before); assert.equal(fs.statSync(location).mtimeMs, mtime);
    assert.equal(quarantinesOf(location).length, 0);
    assert.equal(problems.length, 1);
    assert.deepEqual([problems[0].code, problems[0].name, problems[0].version, problems[0].supported, problems[0].mode],
      ["newer", "slack-search-history", 3, 2, "readOnly"]);
    assert.equal(store.clearAll(), true);
    assert.equal(fs.existsSync(location), false);
    store.record(identity, question);
    const written = JSON.parse(fs.readFileSync(location, "utf8"));
    assert.equal(written.version, 2); assert.equal("futureTop" in written, false);
    // A newer shape this version can't read: nothing served, still never touched.
    const odd = file();
    writeAtomicJson(odd, { version: 3, identities: ["a", "future", "shape"] });
    const oddSha = sha(odd);
    const unread = withProblems(odd);
    assert.deepEqual(unread.store.list(identity), []);
    unread.store.record(identity, question);
    assert.equal(sha(odd), oddSha); assert.equal(quarantinesOf(odd).length, 0);
    assert.deepEqual(unread.problems.map((problem) => problem.code), ["newer"]);
  });

  check("unknown keys survive at the top and per entry, but list() and get() return known fields only", () => {
    const location = file();
    const at = 5_000;
    writeAtomicJson(location, { version: 2, futureTop: { kept: ["as", "written"] }, identities: {
      [identity]: [{ id: "kept-question", ...question, createdAt: at, updatedAt: at, futureEntry: { nested: 1 } }],
      "not-an-identity": [{ id: "dropped", ...question, createdAt: at, updatedAt: at }],
    } });
    const { store, problems } = withProblems(location);
    assert.equal(problems.length, 0);
    const other = store.record(identity, { ...question, query: "Another question" });
    assert.equal(store.saveResult(identity, other.id, other.runId, result()), true);
    let disk = JSON.parse(fs.readFileSync(location, "utf8"));
    assert.deepEqual(Object.keys(disk), ["version", "futureTop", "identities"]);
    assert.deepEqual(disk.futureTop, { kept: ["as", "written"] });
    assert.deepEqual(Object.keys(disk.identities), [identity]);
    assert.deepEqual(disk.identities[identity].find((item) => item.id === "kept-question").futureEntry, { nested: 1 });
    for (const item of store.list(identity)) assert.equal("futureEntry" in item, false);
    assert.equal("futureEntry" in store.get(identity, "kept-question"), false);
    // The same question again keeps its entry and that entry's unknown keys.
    const again = store.record(identity, question);
    assert.equal(again.id, "kept-question"); assert.equal("futureEntry" in again, false);
    assert.equal(store.saveResult(identity, again.id, again.runId, result()), true);
    disk = JSON.parse(fs.readFileSync(location, "utf8"));
    assert.deepEqual(disk.identities[identity].find((item) => item.id === "kept-question").futureEntry, { nested: 1 });
    assert.deepEqual(disk.futureTop, { kept: ["as", "written"] });
    assert.equal(store.clearAll(), true);
    store.record(identity, question);
    assert.equal("futureTop" in JSON.parse(fs.readFileSync(location, "utf8")), false);
  });

  check("an oversize history file is left untouched and history answers 503", () => {
    const location = file();
    fs.writeFileSync(location, "");
    fs.truncateSync(location, 16 * 1024 * 1024 + 1);
    const mtime = fs.statSync(location).mtimeMs;
    const { store, problems } = withProblems(location);
    assert.throws(() => store.list(identity), isHistoryUnavailable);
    assert.throws(() => store.record(identity, question), isHistoryUnavailable);
    assert.equal(fs.statSync(location).size, 16 * 1024 * 1024 + 1); assert.equal(fs.statSync(location).mtimeMs, mtime);
    assert.equal(quarantinesOf(location).length, 0); assert.equal(problems.length, 0);
    fs.rmSync(location);
  });
  check("metadata over the write budget at load is quarantined; a newer file stays, served empty", () => {
    const at = 5_000;
    // Questions alone (no results to drop) over a 2 KiB budget, under the
    // 16 MiB read limit: a file another version wrote or a hand edit.
    const entries = Array.from({ length: 20 }, (_, n) => ({
      id: `long-${n}`, ...question, query: `${n} ${"q".repeat(300)}`, priorQuestions: [], createdAt: at, updatedAt: at,
    }));
    const location = file();
    writeAtomicJson(location, { version: 2, identities: { [identity]: entries } });
    const current = withProblems(location, { maxFileBytes: 2_048 });
    assert.deepEqual(current.store.list(identity), []);
    assert.equal(fs.existsSync(location), false);
    assert.equal(quarantinesOf(location).length, 1);
    assert.deepEqual(current.problems.map((problem) => [problem.code, problem.detail]), [["corrupt", "could not be loaded (Error)"]]);
    const newer = file();
    writeAtomicJson(newer, { version: 3, identities: { [identity]: entries } });
    const newerSha = sha(newer);
    const unread = withProblems(newer, { maxFileBytes: 2_048 });
    assert.deepEqual(unread.store.list(identity), []);
    assert.equal(sha(newer), newerSha); assert.equal(quarantinesOf(newer).length, 0);
    assert.deepEqual(unread.problems.map((problem) => problem.code), ["newer"]);
  });
  check("clearAll (Disconnect) forgets every identity and removes the file; a late result writes nothing", () => {
    const location = file(), store = createSlackSearchHistory({ path: location, now });
    const entry = store.record(identity, question);
    store.record(otherIdentity, { ...question, query: "Other workspace" });
    assert.ok(fs.existsSync(location));
    assert.equal(store.clearAll(), true);
    assert.equal(fs.existsSync(location), false);
    assert.deepEqual(store.list(identity), []);
    assert.deepEqual(store.list(otherIdentity), []);
    assert.equal(store.saveResult(identity, entry.id, entry.runId, result()), false);
    assert.equal(fs.existsSync(location), false);
    assert.deepEqual(createSlackSearchHistory({ path: location, now }).list(identity), []);
  });
  check("clearAll answers false when the file stays (its dir refuses the removal); memory is cleared anyway", () => {
    const locked = fs.mkdtempSync(path.join(temporary, "locked-"));
    const location = path.join(locked, "history.json");
    const quiet = { warn() {} };
    const store = createSlackSearchHistory({ path: location, now, log: quiet });
    store.record(identity, question);
    fs.chmodSync(locked, 0o500);
    try {
      assert.equal(store.clearAll(), false);
      assert.ok(fs.existsSync(location));
      assert.deepEqual(store.list(identity), []);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });
  console.log(`\nPASS ${checks} Slack search history checks`);
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
