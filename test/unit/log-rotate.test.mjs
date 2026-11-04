// Log rotation (src/server/core/log-rotate.js, phase 4 increment 4.11): a
// copy-truncate under a writer that keeps appending (another process's, and
// this process's own during the copy: no line lost), a second rotation that
// replaces .1, and every refusal: a fd opened without O_APPEND (alone, or
// beside an O_APPEND fd on the same file), a platform with no check, an lsof
// that cannot answer, a fd that is no candidate's file (a pipe or TTY in
// production: here /dev/null, a character device, and a file outside the
// list), a path or fd swapped mid-pass, a failed or stopped copy (the older .1
// kept, no partial copy left), too little free space. Also the cap's edge, the
// logging.maxBytes row's default/0/floor, the timer through the real
// lifecycle (unref'd) and the Linux fdinfo path. The O_APPEND checks run for
// real (lsof on macOS, /proc fdinfo on Linux) against this process's own fds.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { resolveConfig } from "../../config/load.js";
import { SCHEMA } from "../../config/schema.js";
import { createLifecycle } from "../../src/server/core/lifecycle.js";
import {
  checkAppend,
  createLogRotation,
  LOG_ROTATE_DEFAULT_BYTES,
  LOG_ROTATE_EVERY_MS,
  LOG_ROTATE_MIN_BYTES,
  LOG_ROTATE_RESERVE_BYTES,
  LOG_ROTATE_TIMER,
  logCandidates,
  matchFds,
  parseFdinfoAppend,
  parseLsofAppend,
} from "../../src/server/core/log-rotate.js";

const MIB = 1 << 20;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "log-rotate-test-")));
const openFds = [];
after(() => {
  for (const fd of openFds) {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const REAL_CHECK = process.platform === "darwin" || process.platform === "linux";

let caseNo = 0;
// A fresh state dir with `name` pre-filled to `bytes` (old-N lines), mode 0644.
function stateWith(name, bytes) {
  const dir = path.join(tmp, `case-${++caseNo}`);
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const file = path.join(dir, name);
  const lines = [];
  let size = 0;
  for (let i = 0; size < bytes; i += 1) {
    const line = `old-${i} ${"o".repeat(90)}\n`;
    lines.push(line);
    size += line.length;
  }
  fs.writeFileSync(file, lines.join(""), { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  return { dir, file };
}
const openTracked = (file, flags) => {
  const fd = fs.openSync(file, flags);
  openFds.push(fd);
  return fd;
};
function recorder() {
  const lines = [];
  return { lines, logger: { info: (line) => lines.push(["info", line]), warn: (line) => lines.push(["warn", line]) } };
}
const modeOf = (file) => fs.statSync(file).mode & 0o777;
// A fake lifecycle.every: records the timer, returns its cancel.
function fakeEvery() {
  const timers = [];
  return {
    timers,
    every: (name, ms, fn) => {
      const timer = { name, ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}
// A fake lsof (darwin's check) answering `flags` (default: proven O_APPEND)
// for each fd; `calls` counts the spawns, `before` runs ahead of the answer.
function fakeLsof(flagsOf, { before = () => {} } = {}) {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args);
    before();
    const fds = args[args.indexOf("-d") + 1].split(",").map(Number);
    cb(null, `p${process.pid}\n${fds.map((fd) => `f${fd}\nG${flagsOf(fd) ?? "W,AP"};CX\n`).join("")}`, "");
  };
  return { calls, execFile };
}
// Exactly `bytes` of `tag-N` lines.
function exactly(tag, bytes) {
  const line = `${tag} ${"z".repeat(98 - tag.length)}\n`;
  const body = line.repeat(Math.floor((bytes - 1) / line.length));
  return body + "y".repeat(bytes - body.length - 1) + "\n";
}
const seqOf = (text) => [...text.matchAll(/^w(\d+) /gm)].map((m) => Number(m[1]));
const statfsFree = (free) => async () => ({ bavail: Math.floor(free / 4096), bsize: 4096 });

test("the candidates are the state dir's service logs", () => {
  assert.deepEqual(logCandidates("/srv/state"), [
    "/srv/state/launchd.out.log",
    "/srv/state/launchd.err.log",
    "/srv/state/logs/server.log",
    "/srv/state/logs/service.out.log",
    "/srv/state/logs/service.err.log",
  ]);
});

test("lsof's G field: AP among the names, the 0x8 bit in hex on darwin, else unproven", () => {
  const out = "p4242\nf1\nGW,AP;CX\nf2\nGW;CX\nf3\nG0xa;0x2\nf4\nG0x2;0x2\nf5\nG\nfcwd\nGR\n";
  const darwin = parseLsofAppend(out, { platform: "darwin" });
  assert.deepEqual([...darwin], [[1, true], [2, false], [3, true], [4, false], [5, null]]);
  const other = parseLsofAppend(out, { platform: "linux" });
  assert.equal(other.get(3), null, "hex flags are only read on darwin");
  assert.equal(parseLsofAppend("").size, 0);
  assert.equal(parseLsofAppend("p1\nf1\nGW,0x10000,AP;CX\n").get(1), true);
  // Only the exact AP name among the FILE flags (before the `;`) counts: other
  // names that hold an A (ASYN, PAAU, CA) and an AP among the process flags
  // do not.
  const names = parseLsofAppend("p1\nf1\nGW,ASYN;CX\nf2\nGW,PAAU\nf3\nGR,CA;CX\nf4\nGW;AP\nf5\nG W , AP ;CX\n");
  assert.deepEqual([...names], [[1, false], [2, false], [3, false], [4, false], [5, true]]);
});

test("fdinfo's flags line: octal, O_APPEND is 0o2000", () => {
  assert.equal(parseFdinfoAppend("pos:\t0\nflags:\t0102001\nmnt_id:\t21\n"), true);
  assert.equal(parseFdinfoAppend("pos:\t0\nflags:\t0100001\n"), false);
  assert.equal(parseFdinfoAppend("pos:\t0\n"), null);
});

test("the linux check reads <proc>/<pid>/fdinfo/<fd> (not fd/<fd>), on any host", async () => {
  const proc = path.join(tmp, "proc");
  fs.mkdirSync(path.join(proc, "4242", "fdinfo"), { recursive: true });
  fs.mkdirSync(path.join(proc, "4242", "fd"), { recursive: true });
  fs.writeFileSync(path.join(proc, "4242", "fdinfo", "2"), "pos:\t0\nflags:\t02001\nmnt_id:\t21\n");
  fs.writeFileSync(path.join(proc, "4242", "fd", "2"), "flags:\t01\n"); // the wrong file says the opposite
  fs.writeFileSync(path.join(proc, "4242", "fdinfo", "1"), "pos:\t0\nflags:\t0100001\n");
  const verdicts = await checkAppend([1, 2, 3], { platform: "linux", pid: 4242, procRoot: proc });
  assert.deepEqual([...verdicts].map(([fd, v]) => [fd, v.append]), [[1, false], [2, true], [3, null]]);
  assert.match(verdicts.get(3).reason, /fdinfo unreadable \(ENOENT\)/);
});

test("matchFds: a fd matches only the candidate that is its file (dev + inode); others and devices do not", () => {
  const { dir, file } = stateWith("launchd.err.log", 10);
  const other = path.join(dir, "other.log");
  fs.writeFileSync(other, "x\n");
  const onFile = openTracked(file, "a");
  const onOther = openTracked(other, "a");
  const onNull = openTracked("/dev/null", "a");
  const matches = matchFds([onFile, onOther, onNull, 987654], logCandidates(dir));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].file, file);
  assert.deepEqual(matches[0].fds, [onFile]);
  // A path swapped for another file under the same name no longer matches.
  fs.renameSync(file, `${file}.moved`);
  fs.writeFileSync(file, "a new file\n");
  assert.equal(matchFds([onFile], logCandidates(dir)).length, 0);
});

test("why the check: a truncate under a fd without O_APPEND leaves a hole of NUL bytes, one with it does not", () => {
  const file = path.join(tmp, "hole.log");
  for (const [flags, size, nuls] of [["w", 101, 100], ["a", 1, 0]]) {
    const fd = openTracked(file, flags);
    fs.writeSync(fd, "x".repeat(100));
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, "y");
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, size, flags);
    assert.equal(bytes.filter((byte) => byte === 0).length, nuls, flags);
  }
});

test("checkAppend: the real check proves this process's own O_APPEND fd and refuses a plain one", { skip: !REAL_CHECK }, async () => {
  const { file } = stateWith("launchd.out.log", 10);
  const appendFd = openTracked(file, "a");
  const plainFd = openTracked(file, "r+");
  const verdicts = await checkAppend([appendFd, plainFd]);
  assert.equal(verdicts.get(appendFd)?.append, true, JSON.stringify([...verdicts]));
  assert.equal(verdicts.get(plainFd)?.append, false, JSON.stringify([...verdicts]));
});

test("a writer that keeps appending: rotated with no NUL bytes, the size drops, .1 holds the old tail, both 0600", { skip: !REAL_CHECK }, async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.5 * MIB);
  const fd = openTracked(file, "a");
  // The child appends through the SAME open file (its stdout is our fd), as
  // the server's children share launchd's fds. Short -e code (no long argv).
  const child = spawn(
    process.execPath,
    ["-e", 'let n=0;const p="w".repeat(150);setInterval(()=>{for(let i=0;i<20;i++)require("fs").writeSync(1,`w${n++} ${p}\\n`)},2)'],
    { stdio: ["ignore", fd, "ignore"] },
  );
  try {
    const start = fs.statSync(file).size;
    for (let i = 0; i < 200 && fs.statSync(file).size < start + 64 * 1024; i += 1) await sleep(10);
    const before = fs.statSync(file).size;
    assert.ok(before > start, "the child is writing");
    const { lines, logger } = recorder();
    const { every, timers } = fakeEvery();
    const rotation = createLogRotation({ stateDir: dir, maxBytes: MIB, fds: [fd], logger, every });
    const result = await rotation.start();
    assert.equal(result.matched, 1);
    assert.equal(result.allowed, 1);
    assert.equal(result.results[0]?.rotated, true, JSON.stringify(result));
    const rotatedBytes = result.results[0].bytes;
    assert.ok(rotatedBytes >= before, `${rotatedBytes} >= ${before}`);
    assert.ok(fs.statSync(file).size < before, "the live file's size dropped");
    await sleep(150);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));

    const live = fs.readFileSync(file);
    const old = fs.readFileSync(`${file}.1`);
    assert.equal(live.indexOf(0), -1, "no NUL bytes in the live file (the writer continued at offset 0)");
    assert.equal(old.indexOf(0), -1, "no NUL bytes in .1");
    assert.ok(live.length > 0 && live.length < old.length, `${live.length} < ${old.length}`);
    assert.equal(old.length, rotatedBytes);
    const oldText = old.toString("utf8");
    assert.ok(oldText.startsWith("old-0 "), "the old file's head is in .1");
    assert.ok(oldText.endsWith("\n"), ".1 ends on a whole line");
    const seq = (text) => [...text.matchAll(/^w(\d+) /gm)].map((m) => Number(m[1]));
    const oldSeq = seq(oldText);
    const liveSeq = seq(live.toString("utf8"));
    assert.ok(oldSeq.length > 0 && liveSeq.length > 0);
    assert.ok(/^w\d+ w+\n/.test(live.toString("utf8")), "the live file starts with a whole line");
    assert.ok(liveSeq[0] > oldSeq.at(-1), `the live file continues after .1's tail (${oldSeq.at(-1)} -> ${liveSeq[0]})`);
    assert.equal(modeOf(file), 0o600);
    assert.equal(modeOf(`${file}.1`), 0o600);
    assert.deepEqual(lines, [["info", `rotated ${file} (${rotatedBytes} bytes) to ${file}.1`]]);
    assert.deepEqual(timers.map(({ name, ms }) => [name, ms]), [[LOG_ROTATE_TIMER, LOG_ROTATE_EVERY_MS]]);
    assert.equal(rotation.armed(), true);
    rotation.stop();
    assert.equal(timers[0].cancelled, true);
    assert.equal(rotation.armed(), false);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a fd opened without O_APPEND refuses: the file is untouched, one warn line, no timer", { skip: !REAL_CHECK }, async () => {
  const { dir, file } = stateWith("launchd.out.log", 1.2 * MIB);
  const fd = openTracked(file, "r+");
  const size = fs.statSync(file).size;
  const { lines, logger } = recorder();
  const { every, timers } = fakeEvery();
  const rotation = createLogRotation({ stateDir: dir, maxBytes: MIB, fds: [fd], logger, every });
  const result = await rotation.start();
  assert.equal(result.matched, 1);
  assert.equal(result.allowed, 0);
  assert.equal(fs.statSync(file).size, size);
  assert.equal(fs.existsSync(`${file}.1`), false);
  assert.equal(modeOf(file), 0o644, "nothing acted on it, not even the chmod");
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], "warn");
  assert.match(lines[0][1], new RegExp(`^not rotating ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(fd ${fd} is not O_APPEND`));
  assert.equal(timers.length, 0);
  // A second pass neither rotates nor warns again.
  await rotation.pass();
  assert.equal(lines.length, 1);
});

test("a platform with no O_APPEND check refuses with one warn line and spawns nothing", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  const fd = openTracked(file, "a");
  const size = fs.statSync(file).size;
  const { lines, logger } = recorder();
  const { every, timers } = fakeEvery();
  let spawned = 0;
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger, every, platform: "sunos",
    execFile: () => {
      spawned += 1;
    },
  });
  const result = await rotation.start();
  assert.equal(result.allowed, 0);
  assert.equal(spawned, 0);
  assert.equal(fs.statSync(file).size, size);
  assert.equal(fs.existsSync(`${file}.1`), false);
  assert.deepEqual(lines.map(([level]) => level), ["warn"]);
  assert.match(lines[0][1], /O_APPEND unproven, no O_APPEND check on sunos/);
  assert.equal(timers.length, 0);
});

test("an lsof that fails or names no flags leaves the fd unproven: no rotation", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  const fd = openTracked(file, "a");
  for (const answer of [
    (cb) => cb(Object.assign(new Error("Command failed"), { killed: true }), "", ""),
    (cb) => cb(null, `p${process.pid}\n`, ""),
  ]) {
    const { lines, logger } = recorder();
    const calls = [];
    const rotation = createLogRotation({
      stateDir: dir, maxBytes: MIB, fds: [fd], logger, every: fakeEvery().every, platform: "darwin",
      execFile: (cmd, args, opts, cb) => {
        calls.push([cmd, args, opts.timeout]);
        answer(cb);
      },
    });
    const result = await rotation.start();
    assert.equal(result.allowed, 0);
    assert.deepEqual(calls, [["lsof", ["-a", "-p", String(process.pid), "-d", String(fd), "-F", "fG", "+fg"], 2000]]);
    assert.equal(fs.existsSync(`${file}.1`), false);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], /O_APPEND unproven, (lsof failed \(timed out\)|lsof named no file flags)/);
  }
});

test("no candidate is the fd's file (a TTY, a pipe, /dev/null, another file): no check, no timer, no line", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  const nullFd = openTracked("/dev/null", "a");
  const elsewhere = openTracked(path.join(tmp, `elsewhere-${caseNo}.log`), "a");
  const { lines, logger } = recorder();
  const { every, timers } = fakeEvery();
  let spawned = 0;
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [nullFd, elsewhere], logger, every, platform: "darwin",
    execFile: () => {
      spawned += 1;
    },
  });
  const result = await rotation.start();
  assert.deepEqual(result, { matched: 0, allowed: 0, results: [] });
  assert.equal(spawned, 0);
  assert.equal(timers.length, 0);
  assert.equal(rotation.armed(), false);
  assert.deepEqual(lines, []);
  assert.equal(modeOf(file), 0o644);
});

test("below the cap, and AT it: no copy, the live file is made 0600, the timer runs, lsof ran once; one byte past it rotates", async () => {
  const { dir, file } = stateWith("logs/server.log", 4096);
  fs.writeFileSync(file, exactly("cap", MIB));
  fs.chmodSync(file, 0o644);
  const fd = openTracked(file, "a");
  const { lines, logger } = recorder();
  const { every, timers } = fakeEvery();
  const lsof = fakeLsof(() => "W,AP");
  const rotation = createLogRotation({ stateDir: dir, maxBytes: MIB, fds: [fd], logger, every, platform: "darwin", execFile: lsof.execFile });
  assert.equal(rotation.limit, MIB);
  const result = await rotation.start();
  assert.equal(fs.statSync(file).size, MIB, "a file exactly at the cap");
  assert.deepEqual(result.results, [{ file, rotated: false, bytes: 0 }]);
  assert.equal(fs.existsSync(`${file}.1`), false);
  assert.equal(modeOf(file), 0o600);
  assert.deepEqual(lines, []);
  assert.equal(timers.length, 1);
  await timers[0].fn();
  assert.deepEqual(lines, []);
  assert.equal(lsof.calls.length, 1, "each fd's O_APPEND verdict is checked once, not every pass");
  fs.writeSync(fd, "+");
  const past = await timers[0].fn();
  assert.equal(past.results[0]?.rotated, true, JSON.stringify(past));
  assert.equal(past.results[0].bytes, MIB + 1);
  assert.equal(fs.statSync(`${file}.1`).size, MIB + 1);
  assert.equal(lsof.calls.length, 1);
});

test("a failed copy keeps the live file and the older .1 whole, leaves no partial copy, warns once, and the next pass still runs", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  const fd = openTracked(file, "a");
  const size = fs.statSync(file).size;
  // An older generation the rename cannot replace (a non-empty directory):
  // the whole copy is made, then the last step fails.
  fs.mkdirSync(`${file}.1`);
  fs.writeFileSync(path.join(`${file}.1`, "keep"), "older generation\n");
  const { lines, logger } = recorder();
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger, every: fakeEvery().every, platform: "darwin", execFile: fakeLsof(() => "W,AP").execFile,
  });
  const first = await rotation.start();
  assert.equal(first.results[0]?.rotated, false);
  assert.ok(first.results[0]?.error);
  assert.equal(fs.statSync(file).size, size, "never truncated without a copy");
  assert.equal(fs.readFileSync(path.join(`${file}.1`, "keep"), "utf8"), "older generation\n", "the older .1 is untouched");
  assert.equal(fs.existsSync(`${file}.1.tmp`), false, "no partial copy left behind");
  assert.equal(modeOf(file), 0o600, "the live file is made 0600 even when its copy fails");
  assert.equal(lines.length, 1);
  assert.match(lines[0][1], /rotation failed/);
  const again = await rotation.pass();
  assert.ok(again.results[0]?.error);
  assert.equal(lines.length, 1, "the same failure again is not logged again");
  fs.rmSync(`${file}.1`, { recursive: true });
  const second = await rotation.pass();
  assert.equal(second.results[0]?.rotated, true, JSON.stringify(second));
  assert.equal(fs.statSync(`${file}.1`).size, size);
  assert.equal(fs.statSync(file).size, 0);
  // After a success, a failure is news again.
  fs.writeSync(fd, exactly("refill", 1_300_000));
  fs.rmSync(`${file}.1`);
  fs.mkdirSync(`${file}.1`);
  fs.writeFileSync(path.join(`${file}.1`, "keep"), "x");
  await rotation.pass();
  assert.equal(lines.filter(([level]) => level === "warn").length, 2);
});

test("fd 1 and fd 2 on one file rotate it once; stop() before start arms nothing", async () => {
  const { dir, file } = stateWith("logs/service.out.log", 1.2 * MIB);
  const a = openTracked(file, "a");
  const b = openTracked(file, "a");
  const { lines, logger } = recorder();
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [a, b], logger, every: fakeEvery().every, platform: "darwin",
    execFile: (cmd, args, opts, cb) => cb(null, `p${process.pid}\nf${a}\nGW,AP;CX\nf${b}\nGW,AP;CX\n`, ""),
  });
  const result = await rotation.start();
  assert.equal(result.matched, 1);
  assert.equal(result.results.length, 1);
  assert.equal(lines.filter(([level]) => level === "info").length, 1);

  const stopped = createLogRotation({ stateDir: dir, maxBytes: MIB, fds: [a], logger, every: fakeEvery().every, platform: "darwin" });
  stopped.stop();
  assert.deepEqual(await stopped.start(), { matched: 0, allowed: 0, results: [] });
  assert.equal(stopped.armed(), false);
});

test("the same file rotated twice: .1 is replaced by the second generation, no temp is left", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1);
  fs.writeFileSync(file, exactly("gen1", 1_200_000));
  const fd = openTracked(file, "a");
  const { lines, logger } = recorder();
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger, every: fakeEvery().every, platform: "darwin", execFile: fakeLsof(() => "W,AP").execFile,
  });
  const first = await rotation.start();
  assert.equal(first.results[0]?.rotated, true, JSON.stringify(first));
  fs.writeSync(fd, exactly("gen2", 1_300_000));
  const second = await rotation.pass();
  assert.equal(second.results[0]?.rotated, true, JSON.stringify(second));
  const old = fs.readFileSync(`${file}.1`, "utf8");
  assert.equal(old.length, 1_300_000);
  assert.ok(old.startsWith("gen2 ") && !old.includes("gen1 "), "the second generation replaced the first");
  assert.equal(fs.statSync(file).size, 0);
  assert.equal(modeOf(`${file}.1`), 0o600);
  assert.equal(fs.existsSync(`${file}.1.tmp`), false);
  assert.deepEqual(lines.map(([level]) => level), ["info", "info"]);
});

test("a stale .1.tmp a killed pass left (a file or a symlink) is replaced: the rotation succeeds, a link's target is untouched", async () => {
  for (const stale of ["file", "symlink"]) {
    const { dir, file } = stateWith("launchd.out.log", 1);
    fs.writeFileSync(file, exactly("live", 1_200_000));
    const outside = path.join(dir, "outside.txt");
    fs.writeFileSync(outside, "not a log\n");
    if (stale === "file") fs.writeFileSync(`${file}.1.tmp`, "half a copy");
    else fs.symlinkSync(outside, `${file}.1.tmp`);
    const fd = openTracked(file, "a");
    const rotation = createLogRotation({
      stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
      execFile: fakeLsof(() => "W,AP").execFile,
    });
    const result = await rotation.start();
    assert.equal(result.results[0]?.rotated, true, `${stale}: ${JSON.stringify(result)}`);
    assert.ok(fs.readFileSync(`${file}.1`, "utf8").startsWith("live "), stale);
    assert.equal(fs.existsSync(`${file}.1.tmp`), false, stale);
    assert.equal(fs.readFileSync(outside, "utf8"), "not a log\n", stale);
  }
});

// FileHandle's prototype (the class is not exported), to spy on datasync.
async function fileHandleProto() {
  const probe = path.join(tmp, "handle-proto");
  fs.writeFileSync(probe, "");
  const handle = await fs.promises.open(probe, "r");
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  return proto;
}
// Replace obj[name] while `body` runs; `spy(original, ...args)` stands in.
async function spying(patches, body) {
  const saved = patches.map(([obj, name]) => [obj, name, obj[name]]);
  for (const [obj, name, spy] of patches) {
    const original = obj[name];
    obj[name] = function (...args) {
      return spy.call(this, original.bind(this), ...args);
    };
  }
  try {
    return await body();
  } finally {
    for (const [obj, name, original] of saved) obj[name] = original;
  }
}

test("the copy is on disk before the truncate: datasync, fsync, rename over .1, fsync the directory, then ftruncate", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  const fd = openTracked(file, "a");
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  const order = [];
  const kind = (target) => (fs.fstatSync(target).isDirectory() ? "dir" : "file");
  const result = await spying([
    [await fileHandleProto(), "datasync", function (original) {
      order.push("datasync");
      return original();
    }],
    [fs, "fsyncSync", (original, target) => {
      order.push(`fsync ${kind(target)}`);
      return original(target);
    }],
    [fs, "renameSync", (original, from, to) => {
      order.push(`rename ${path.basename(from)} ${path.basename(to)}`);
      return original(from, to);
    }],
    [fs, "ftruncateSync", (original, target, len) => {
      order.push(target === fd ? `ftruncate live ${len}` : "ftruncate other");
      return original(target, len);
    }],
  ], () => rotation.start());
  assert.equal(result.results[0]?.rotated, true, JSON.stringify(result));
  assert.deepEqual(order, [
    "datasync",
    "fsync file",
    "rename launchd.err.log.1.tmp launchd.err.log.1",
    "fsync dir",
    "ftruncate live 0",
  ]);
});

test("a symlink planted at .1.tmp after the stale one is unlinked is not followed: the pass fails, nothing is truncated", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  fs.writeFileSync(`${file}.1`, "older generation\n");
  const outside = path.join(dir, "outside.txt");
  fs.writeFileSync(outside, "not a log\n");
  const fd = openTracked(file, "a");
  const before = fs.readFileSync(file);
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  let planted = false;
  const result = await spying([
    [fs.promises, "unlink", async (original, target) => {
      try {
        return await original(target);
      } finally {
        if (!planted && String(target) === `${file}.1.tmp`) {
          planted = true;
          fs.symlinkSync(outside, `${file}.1.tmp`);
        }
      }
    }],
  ], () => rotation.start());
  assert.ok(planted, "the race ran");
  assert.ok(result.results[0]?.error, JSON.stringify(result));
  assert.equal(fs.readFileSync(outside, "utf8"), "not a log\n", "the link's target is untouched");
  assert.ok(fs.readFileSync(file).equals(before), "the live file is whole");
  assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "older generation\n");
});

test("a file that shrinks while it is copied (another process truncated it) fails the pass: no rename, no truncate", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  fs.writeFileSync(`${file}.1`, "older generation\n");
  const fd = openTracked(file, "a");
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  const result = await spying([
    [await fileHandleProto(), "datasync", function (original) {
      fs.ftruncateSync(fd, 1000);
      return original();
    }],
  ], () => rotation.start());
  assert.match(result.results[0]?.error || "", /shrank/, JSON.stringify(result));
  assert.equal(fs.statSync(file).size, 1000, "not truncated by the pass");
  assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "older generation\n");
  assert.equal(fs.existsSync(`${file}.1.tmp`), false);
});

test("too little free space beside the copy: no copy, the older .1 kept, one warn line until it clears; statfs that cannot answer still rotates", async () => {
  const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
  fs.writeFileSync(`${file}.1`, "older generation\n");
  const fd = openTracked(file, "a");
  const size = fs.statSync(file).size;
  const { lines, logger } = recorder();
  let statfs = statfsFree(size + LOG_ROTATE_RESERVE_BYTES - 4096);
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile, statfs: (where) => statfs(where),
  });
  assert.equal(LOG_ROTATE_RESERVE_BYTES, 64 * MIB, "the documented margin");
  const first = await rotation.start();
  assert.deepEqual(first.results, [{ file, rotated: false, bytes: 0, skipped: "low-space" }]);
  assert.equal(rotation.armed(), true, "the timer runs, to retry");
  await rotation.pass();
  assert.equal(fs.statSync(file).size, size);
  assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "older generation\n");
  assert.equal(fs.existsSync(`${file}.1.tmp`), false);
  assert.equal(modeOf(file), 0o600);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0][1], new RegExp(`^not rotating ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} for now: ${size} bytes to copy, \\d+ free`));
  statfs = statfsFree(size + LOG_ROTATE_RESERVE_BYTES + 4096);
  assert.equal((await rotation.pass()).results[0]?.rotated, true);
  fs.writeSync(fd, exactly("refill", 1_300_000));
  statfs = async () => {
    throw Object.assign(new Error("statfs is not here"), { code: "ENOSYS" });
  };
  assert.equal((await rotation.pass()).results[0]?.rotated, true, "a statfs that cannot answer does not block the copy");
  assert.deepEqual(lines.map(([level]) => level), ["warn", "info", "info"]);
  rotation.stop();
});

test("a file with an O_APPEND fd AND a plain one on it is refused, whichever comes first (fake lsof)", async () => {
  for (const plainFirst of [false, true]) {
    const { dir, file } = stateWith("launchd.out.log", 1.2 * MIB);
    const appendFd = openTracked(file, "a");
    const plainFd = openTracked(file, "r+");
    const { lines, logger } = recorder();
    const rotation = createLogRotation({
      stateDir: dir, maxBytes: MIB, fds: plainFirst ? [plainFd, appendFd] : [appendFd, plainFd], logger, every: fakeEvery().every,
      platform: "darwin", execFile: fakeLsof((fd) => (fd === plainFd ? "R,W" : "W,AP")).execFile,
    });
    const result = await rotation.start();
    assert.equal(result.matched, 1);
    assert.equal(result.allowed, 0, `plain fd first: ${plainFirst}`);
    assert.equal(fs.existsSync(`${file}.1`), false);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], new RegExp(`\\(fd ${plainFd} is not O_APPEND`));
    assert.ok(!lines[0][1].includes(`fd ${appendFd} `), "only the plain fd is named");
  }
});

test("the real check: an O_APPEND fd beside a plain one at EOF on one file refuses, and the plain fd's next write leaves no NUL hole", { skip: !REAL_CHECK }, async () => {
  const { dir, file } = stateWith("launchd.out.log", 1.2 * MIB);
  const appendFd = openTracked(file, "a");
  const plainFd = openTracked(file, "r+");
  const size = fs.statSync(file).size;
  fs.readSync(plainFd, Buffer.alloc(size), 0, size, null); // the plain fd at EOF, as a writer's would be
  const { lines, logger } = recorder();
  const rotation = createLogRotation({ stateDir: dir, maxBytes: MIB, fds: [appendFd, plainFd], logger, every: fakeEvery().every });
  const result = await rotation.start();
  assert.equal(result.allowed, 0, JSON.stringify(lines));
  fs.writeSync(plainFd, "the next line through the plain fd\n");
  const live = fs.readFileSync(file);
  assert.equal(live.length, size + 35);
  assert.equal(live.indexOf(0), -1, "no NUL bytes");
  assert.match(lines[0][1], new RegExp(`\\(fd ${plainFd} is not O_APPEND`));
});

test("lines this process appends during the copy all land in .1 or the live file: none between the copy and the truncate", async () => {
  const { dir, file } = stateWith("launchd.err.log", 8 * MIB);
  const fd = openTracked(file, "a");
  let n = 0;
  let writing = true;
  // One line per event-loop turn, on the main thread (as the server's own
  // logger writes): the copy's every await lets some through.
  const tick = () => {
    if (!writing) return;
    fs.writeSync(fd, `w${n++} ${"w".repeat(90)}\n`);
    setImmediate(tick);
  };
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  setImmediate(tick);
  const result = await rotation.pass();
  const atTruncate = n;
  while (n < atTruncate + 50) await new Promise((resolve) => setImmediate(resolve));
  writing = false;
  assert.equal(result.results[0]?.rotated, true, JSON.stringify(result));
  const oldSeq = seqOf(fs.readFileSync(`${file}.1`, "utf8"));
  const liveSeq = seqOf(fs.readFileSync(file, "utf8"));
  assert.ok(oldSeq.length > 0 && liveSeq.length >= 50, `${oldSeq.length} lines in .1, ${liveSeq.length} live`);
  const all = [...oldSeq, ...liveSeq];
  const lost = Array.from({ length: n }, (_, i) => i).filter((i) => !all.includes(i));
  assert.deepEqual(lost, [], `lines lost between .1 (last ${oldSeq.at(-1)}) and the live file (first ${liveSeq[0]})`);
  assert.equal(all.length, n, "and none twice");
});

test("stop() while a pass copies: no truncate, the older .1 and the live file whole, no partial copy left", async () => {
  const { dir, file } = stateWith("launchd.err.log", 8 * MIB);
  fs.writeFileSync(`${file}.1`, "older generation\n");
  const fd = openTracked(file, "a");
  const before = fs.readFileSync(file);
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  let stoppedAt = null;
  const watch = () => {
    // The copy has begun (its temp exists) and is not done: stop now.
    if (fs.existsSync(`${file}.1.tmp`)) {
      stoppedAt = fs.statSync(`${file}.1.tmp`).size;
      rotation.stop();
    } else setImmediate(watch);
  };
  setImmediate(watch);
  const result = await rotation.start();
  assert.ok(stoppedAt !== null && stoppedAt < before.length, `stopped mid-copy (${stoppedAt} of ${before.length})`);
  assert.deepEqual(result.results, [{ file, rotated: false, stopped: true }]);
  assert.ok(fs.readFileSync(file).equals(before), "the live file is whole");
  assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "older generation\n");
  assert.equal(fs.existsSync(`${file}.1.tmp`), false);
  assert.equal(rotation.armed(), false);
});

test("a path swapped for another file, or the fd reused for another file, between the check and the copy: nothing is copied or truncated", async () => {
  // The path: renamed away and a new file put in its place.
  {
    const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
    const fd = openTracked(file, "a");
    const size = fs.statSync(file).size;
    const { lines, logger } = recorder();
    const swap = () => {
      fs.renameSync(file, `${file}.moved`);
      fs.writeFileSync(file, exactly("impostor", 1_300_000));
    };
    const rotation = createLogRotation({
      stateDir: dir, maxBytes: MIB, fds: [fd], logger, every: fakeEvery().every, platform: "darwin",
      execFile: fakeLsof(() => "W,AP", { before: swap }).execFile,
    });
    const result = await rotation.start();
    assert.equal(result.results[0]?.rotated, false);
    assert.match(result.results[0]?.error ?? "", /is no longer the fd's file/);
    assert.equal(fs.statSync(`${file}.moved`).size, size, "the fd's own file is not truncated");
    assert.equal(fs.statSync(file).size, 1_300_000, "the new file is not touched");
    assert.equal(fs.existsSync(`${file}.1`), false);
    assert.equal(lines.length, 1);
  }
  // The fd: closed and its number reused for a file that is no candidate.
  {
    const { dir, file } = stateWith("launchd.err.log", 1.2 * MIB);
    const other = path.join(dir, "other.log");
    fs.writeFileSync(other, exactly("other", 1_300_000));
    let fd = fs.openSync(file, "a");
    const reuse = () => {
      fs.closeSync(fd);
      const again = fs.openSync(other, "a");
      assert.equal(again, fd, "the lowest free fd number is reused");
      fd = again;
    };
    const rotation = createLogRotation({
      stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: fakeEvery().every, platform: "darwin",
      execFile: fakeLsof(() => "W,AP", { before: reuse }).execFile,
    });
    try {
      const result = await rotation.start();
      assert.deepEqual(result.results, [{ file, rotated: false }]);
      assert.equal(fs.statSync(other).size, 1_300_000, "the file now on the fd is not truncated");
      assert.equal(fs.existsSync(`${file}.1`), false);
    } finally {
      fs.closeSync(fd);
    }
  }
});

test("the logging.maxBytes row: unset or 0 is 10 MiB, under the 1 MiB floor counts as 1 MiB (warned), else as given; the module agrees", () => {
  const row = SCHEMA.find((r) => r.key === "logging.maxBytes");
  assert.equal(row.default, LOG_ROTATE_DEFAULT_BYTES);
  assert.equal(row.min, LOG_ROTATE_MIN_BYTES);
  const resolve = (processEnv, settings = {}) => {
    const r = resolveConfig({ processEnv, settings, schema: [row], mode: "probe" });
    return [r.values["logging.maxBytes"], r.diagnostics.map((d) => `${d.level} ${d.code} ${d.source}`)];
  };
  assert.deepEqual(resolve({}), [10_485_760, []]);
  assert.deepEqual(resolve({ SCRIPTORIUM_LOG_MAX_BYTES: "0" }), [10_485_760, []]);
  assert.deepEqual(resolve({}, { logging: { maxBytes: 0 } }), [10_485_760, []]);
  assert.deepEqual(resolve({ SCRIPTORIUM_LOG_MAX_BYTES: "1000" }), [1_048_576, ["warn clamped process"]]);
  assert.deepEqual(resolve({}, { logging: { maxBytes: 10 } }), [1_048_576, ["warn clamped settings"]]);
  assert.deepEqual(resolve({ SCRIPTORIUM_LOG_MAX_BYTES: "2097152" }), [2_097_152, []]);
  assert.equal(createLogRotation({}).limit, 10_485_760);
  assert.equal(createLogRotation({ maxBytes: Number.NaN }).limit, 10_485_760);
  assert.equal(createLogRotation({ maxBytes: 1000 }).limit, 1_048_576, "the module keeps the floor too");
  assert.equal(createLogRotation({ maxBytes: 3 * MIB }).limit, 3 * MIB);
});

test("the timer through the real lifecycle: logs.rotate every 10 minutes, unref'd, cleared by stopAll", async () => {
  const handles = [];
  const lifecycle = createLifecycle({
    logger: recorder().logger,
    setInterval: (fn, ms) => {
      const handle = { fn, ms, unrefd: false, cleared: false, unref() { this.unrefd = true; return this; } };
      handles.push(handle);
      return handle;
    },
    clearInterval: (handle) => {
      handle.cleared = true;
    },
  });
  const { dir, file } = stateWith("launchd.out.log", 4096);
  const fd = openTracked(file, "a");
  const rotation = createLogRotation({
    stateDir: dir, maxBytes: MIB, fds: [fd], logger: recorder().logger, every: lifecycle.every, platform: "darwin",
    execFile: fakeLsof(() => "W,AP").execFile,
  });
  lifecycle.register({ name: "log rotation", order: { start: 190, stop: 220 }, start: () => rotation.start(), stop: () => rotation.stop() });
  await lifecycle.startAll().get("log rotation");
  assert.deepEqual(lifecycle.timers().map(({ name, everyMs }) => [name, everyMs]), [[LOG_ROTATE_TIMER, LOG_ROTATE_EVERY_MS]]);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].ms, LOG_ROTATE_EVERY_MS);
  assert.equal(handles[0].unrefd, true, "unref'd: the timer never holds the process open");
  lifecycle.stopAll();
  assert.equal(handles[0].cleared, true);
  assert.equal(rotation.armed(), false);
  assert.deepEqual(await rotation.pass(), { matched: 0, allowed: 0, results: [] }, "a stopped rotation passes no more");
});
