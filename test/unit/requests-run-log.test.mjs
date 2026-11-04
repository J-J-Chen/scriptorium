// The request console's run-log writer (phase 4 increment 4.12,
// plugins/requests/server/run-log.js): one write stream per running run,
// chunks in order, read() never missing a chunk still in flight, the 5.15 cap
// across a rotation, a failed write counted (onError) and never thrown, every
// stream ended by close()/closeAll(), and the synchronous path after them. A
// temp dir per test, removed at the end; no server.
import assert from "node:assert/strict";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { after, test } from "node:test";
import { createRunLogWriter } from "../../plugins/requests/server/run-log.js";

const tmp = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "rv-run-log-")));
after(() => fsSync.rmSync(tmp, { recursive: true, force: true }));
let dirs = 0;
function writer(options = {}) {
  const dir = path.join(tmp, `d${(dirs += 1)}`);
  fsSync.mkdirSync(dir);
  const errors = [];
  const fileFor = (runId) => path.join(dir, `${runId}.log`);
  const log = createRunLogWriter({ fileFor, onError: (error, info) => errors.push({ ...info, code: error.code ?? error.message }), ...options });
  const disk = (runId) => ["", ".1"].map((tail) => (fsSync.existsSync(fileFor(runId) + tail) ? fsSync.readFileSync(fileFor(runId) + tail, "utf8") : null));
  return { log, errors, dir, fileFor, disk };
}
// Chunks of varied sizes (1..~600 bytes, some multi-byte), each tagged.
const chunks = (n, tag = "c") => Array.from({ length: n }, (_, i) => `${tag}${String(i).padStart(4, "0")}é${"x".repeat((i * 37) % 600)}\r\n`);
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("one stream per run: the chunks land in order, and read() sees all of them before any write finished", async () => {
  const { log, errors, disk } = writer();
  log.open("run_a");
  assert.deepEqual(log.stats(), { open: 1, closing: 0, ending: 0 });
  const all = chunks(400);
  for (const chunk of all) log.append("run_a", chunk);
  // Synchronously after the appends: nothing acknowledged yet, so the replay
  // comes from memory; the file holds at most what the stream already wrote.
  assert.equal(log.read("run_a"), all.join(""));
  assert.ok(Buffer.byteLength(disk("run_a")[0]) < Buffer.byteLength(all.join("")), "the file trails the appends");
  await log.close("run_a");
  assert.equal(disk("run_a")[0], all.join(""));
  assert.equal(log.read("run_a"), all.join(""));
  assert.deepEqual(log.stats(), { open: 0, closing: 0, ending: 0 });
  assert.deepEqual(errors, []);
});

test("open() starts a fresh log: an older file of that name is truncated", async () => {
  const { log, fileFor, disk } = writer();
  fsSync.writeFileSync(fileFor("run_b"), "stale bytes\n");
  log.open("run_b");
  log.append("run_b", "fresh\n");
  await log.close("run_b");
  assert.equal(disk("run_b")[0], "fresh\n");
});

test("the cap: .log.1 then .log, each within it, a suffix of the whole run; read() mid-rotation equals the files after", async () => {
  const cap = 4096;
  const { log, errors, disk, fileFor } = writer({ maxBytes: cap });
  log.open("run_c");
  const all = chunks(120, "r");
  let midRead = null;
  for (const [i, chunk] of all.entries()) {
    log.append("run_c", chunk);
    if (i === 80) midRead = log.read("run_c");
    if (i % 7 === 0) await tick(); // let some writes land between rotations
  }
  const whole = all.join("");
  const before = log.read("run_c");
  await log.close("run_c");
  const [current, older] = disk("run_c");
  assert.ok(older != null && current != null, "rotated");
  assert.ok(Buffer.byteLength(older) <= cap && Buffer.byteLength(current) <= cap, JSON.stringify([older.length, current.length]));
  assert.ok(whole.endsWith(older + current), "a suffix of the run, .1 first");
  assert.equal(before, older + current, "read() before close equals the files after");
  assert.ok(midRead.length > 0 && all.slice(0, 81).join("").endsWith(midRead), "the mid-run read is a suffix of what was appended by then");
  assert.ok(!fsSync.existsSync(`${fileFor("run_c")}.2`), "never a .2");
  assert.deepEqual(errors, []);
});

test("a rotation while the old stream still holds its chunks: read() takes them from memory, in order", async () => {
  const cap = 2048;
  const { log, disk } = writer({ maxBytes: cap });
  log.open("run_k");
  const all = chunks(40, "k"); // no tick: no write is acknowledged before the read
  for (const chunk of all) log.append("run_k", chunk);
  const replay = log.read("run_k");
  assert.ok(log.stats().ending >= 1, "a rotated-out stream is still ending");
  await log.close("run_k");
  const [current, older] = disk("run_k");
  assert.equal(replay, older + current);
  assert.ok(all.join("").endsWith(replay) && Buffer.byteLength(older) <= cap && Buffer.byteLength(current) <= cap);
});

test("a failing write is counted through onError, never thrown; the next append opens a fresh segment", async () => {
  let streams = 0;
  const failing = {
    ...fsSync,
    createWriteStream: (_file, { fd }) => {
      streams += 1;
      fsSync.closeSync(fd);
      return new Writable({
        write(_chunk, _encoding, callback) {
          setImmediate(() => callback(Object.assign(new Error("fixture disk full"), { code: "ENOSPC" })));
        },
      });
    },
  };
  const { log, errors } = writer({ fs: failing });
  log.open("run_d");
  assert.doesNotThrow(() => log.append("run_d", "one\n"));
  await tick();
  await tick();
  assert.doesNotThrow(() => log.append("run_d", "two\n"));
  assert.doesNotThrow(() => log.append("run_d", "three\n"));
  await tick();
  await tick();
  assert.deepEqual(errors.map((e) => [e.runId, e.op, e.code]), [["run_d", "write", "ENOSPC"], ["run_d", "write", "ENOSPC"], ["run_d", "write", "ENOSPC"]]);
  assert.equal(streams, 2, "the dead segment was replaced once");
  assert.equal(log.read("run_d"), "", "a lost chunk is not replayed");
  await log.close("run_d");
  assert.deepEqual(log.stats(), { open: 0, closing: 0, ending: 0 });
});

test("a create or open that fails (the run-logs dir is gone) is counted, never thrown", async () => {
  const { log, errors, dir } = writer();
  fsSync.rmSync(dir, { recursive: true });
  assert.doesNotThrow(() => log.open("run_e"));
  assert.doesNotThrow(() => log.append("run_e", "lost\n"));
  await log.close("run_e");
  assert.doesNotThrow(() => log.append("run_e", "after close\n"));
  assert.deepEqual(errors.map((e) => [e.op, e.code]), [["create", "ENOENT"], ["open", "ENOENT"], ["write", "ENOENT"]]);
});

test("a chunk appended while the stream ends waits for it, then is written in order", async () => {
  const { log, disk } = writer();
  log.open("run_f");
  for (const chunk of chunks(50, "f")) log.append("run_f", chunk);
  const closing = log.close("run_f");
  log.append("run_f", "late\n");
  assert.ok(log.read("run_f").endsWith("late\n"));
  assert.equal(log.stats().closing, 1);
  await closing;
  assert.equal(disk("run_f")[0], chunks(50, "f").join("") + "late\n");
  assert.equal(await log.close("run_f"), undefined, "close twice: a no-op");
});

test("closeAll() ends every stream; from then on appends and new runs are synchronous", async () => {
  const { log, disk } = writer();
  log.open("run_g");
  log.open("run_h");
  log.append("run_g", "g1\n");
  log.append("run_h", "h1\n");
  await log.closeAll();
  assert.deepEqual(log.stats(), { open: 0, closing: 0, ending: 0 });
  assert.equal(disk("run_g")[0], "g1\n");
  log.append("run_h", "h2\n");
  assert.equal(disk("run_h")[0], "h1\nh2\n", "written before append() returned");
  log.open("run_i");
  assert.deepEqual(log.stats(), { open: 0, closing: 0, ending: 0 }, "no stream after closeAll");
  log.append("run_i", "i1\n");
  assert.equal(disk("run_i")[0], "i1\n");
});

test("the synchronous path keeps the cap: a run with no stream rotates on the file's size", () => {
  const { log, disk } = writer({ maxBytes: 64 });
  for (let i = 0; i < 5; i++) log.append("run_j", `${String(i).repeat(30)}\n`);
  const [current, older] = disk("run_j");
  assert.ok(Buffer.byteLength(current) <= 64 && Buffer.byteLength(older) <= 64);
  assert.equal(older + current, `${"2".repeat(30)}\n${"3".repeat(30)}\n${"4".repeat(30)}\n`);
});
