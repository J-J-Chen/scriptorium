// plugins/requests/server/run-log.js — the request console's run-log writer
// (phase 4 increment 4.12; setupRequests in ./requests.js is its one user,
// docs/agents/workspaces.md "Run logs, retention and DELETE").
//
// A running run's chunks go to one fs.WriteStream (flags "a") on
// <runId>.log, off the event loop, in order; close(runId) ends it at the
// run's end and closeAll() at shutdown. Each segment's fd is opened
// synchronously and handed to the stream, so a rotation's rename (the 5.15
// cap: the log moves to <runId>.log.1 and a fresh one starts) never races the
// stream's own open: chunks still in flight on the old fd land in .1, the next
// ones in the new .log. The cap counts the bytes queued into a segment (no stat
// per chunk); a single chunk over the cap is written whole.
//
// The file trails the run by its writes in flight (a few ms; longer only on a
// stalled disk). read() makes up the lag: per segment, the bytes the stream
// acknowledged, read from disk, then the chunks it has not, from memory, so a
// peek's replay sees every chunk appended so far, exactly once.
//
// A failed write, open or create is passed to onError(error, {runId, op}) and
// never thrown (the caller counts it, the 4.10 convention); the failed chunks
// are lost, and the next append opens a fresh segment. An append for a run
// with no stream (never opened, closed, or every run after closeAll) is the
// synchronous path the console used before 4.12: rotate on the file's size,
// appendFileSync. One closing (its stream still ending) queues its chunks and
// writes them that way once the stream closed, so the order holds.

import fsSync from "node:fs";

// One file of a run's log as read() returns it: with a segment still writing
// it, the bytes its stream acknowledged, then the chunks it has not.
function readPart(fs, file, seg) {
  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    data = Buffer.alloc(0); // never rotated, not created yet, or pruned
  }
  if (!seg) return data.toString("utf8");
  const pending = seg.dead ? "" : seg.pending.join("");
  return data.subarray(0, seg.acked).toString("utf8") + pending;
}

export function createRunLogWriter({ fileFor, maxBytes = 0, onError = () => {}, fs = fsSync } = {}) {
  if (typeof fileFor !== "function") throw new TypeError("createRunLogWriter: fileFor is required");
  const capped = maxBytes > 0;
  // runId -> { file, seg, prev, closing, late, done }: seg the stream writing
  // <runId>.log, prev the last one rotated out (now writing .1) until it closed.
  const runs = new Map();
  const ending = new Set(); // segments ending, for stats()
  let final = false; // set by closeAll(): no new stream from here

  function report(error, runId, op) {
    try {
      onError(error, { runId, op });
    } catch {
      /* the counter itself failed: a run log never stops a run */
    }
  }

  function openSegment(run, runId, fresh) {
    const fd = fs.openSync(run.file, "a");
    let size = 0;
    try {
      if (fresh) fs.ftruncateSync(fd, 0);
      else size = fs.fstatSync(fd).size;
    } catch (error) {
      report(error, runId, "open");
    }
    const seg = { stream: null, pending: [], acked: size, bytes: size, dead: false, done: null };
    let stream;
    try {
      stream = fs.createWriteStream(run.file, { flags: "a", fd });
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    seg.stream = stream;
    seg.done = new Promise((resolve) => stream.once("close", resolve));
    // Each failed chunk is reported by its write callback; this keeps the
    // stream's own 'error' from being an uncaught one.
    stream.on("error", () => {
      seg.dead = true;
    });
    return seg;
  }

  function endSegment(seg) {
    if (!seg) return Promise.resolve();
    ending.add(seg);
    if (!seg.stream.destroyed && !seg.stream.writableEnded) seg.stream.end();
    return seg.done.then(() => {
      ending.delete(seg);
    });
  }

  function rotateOut(run) {
    const old = run.seg;
    run.seg = null;
    run.prev = old;
    endSegment(old).then(() => {
      if (run.prev === old) run.prev = null;
    });
  }

  function write(run, runId, chunk) {
    const bytes = Buffer.byteLength(chunk);
    if (run.seg && capped && run.seg.bytes > 0 && run.seg.bytes + bytes > maxBytes) {
      try {
        fs.renameSync(run.file, `${run.file}.1`);
        rotateOut(run);
      } catch (error) {
        // Not rotated (the rename failed): this segment grows past the cap.
        report(error, runId, "rotate");
      }
    }
    if (run.seg?.dead) {
      void endSegment(run.seg);
      run.seg = null;
    }
    if (!run.seg) {
      try {
        run.seg = openSegment(run, runId, false);
      } catch (error) {
        report(error, runId, "open");
        return;
      }
    }
    const seg = run.seg;
    seg.bytes += bytes;
    seg.pending.push(chunk);
    seg.stream.write(chunk, (error) => {
      // A stream's callbacks come in write order: the head is this chunk.
      seg.pending.shift();
      if (error) report(error, runId, "write");
      else seg.acked += bytes;
    });
  }

  // The pre-4.12 path: the rotation by the file's size, then appendFileSync.
  function appendSync(runId, chunk) {
    const file = fileFor(runId);
    if (capped) {
      try {
        const size = fs.statSync(file).size;
        if (size > 0 && size + Buffer.byteLength(chunk) > maxBytes) fs.renameSync(file, `${file}.1`);
      } catch (error) {
        if (error?.code !== "ENOENT") report(error, runId, "rotate");
      }
    }
    try {
      fs.appendFileSync(file, chunk);
    } catch (error) {
      report(error, runId, "write");
    }
  }

  // The run ended: its streams end; resolves once they closed (never rejects).
  function close(runId) {
    const run = runs.get(runId);
    if (!run) return Promise.resolve();
    if (run.done) return run.done;
    run.closing = true;
    run.done = Promise.all([endSegment(run.seg), endSegment(run.prev)]).then(() => {
      runs.delete(runId);
      for (const chunk of run.late.splice(0)) appendSync(runId, chunk);
    });
    return run.done;
  }

  return {
    // A run starts: its fresh (truncated) log and its stream.
    open(runId) {
      if (final || runs.has(runId)) return;
      const run = { file: fileFor(runId), seg: null, prev: null, closing: false, late: [], done: null };
      runs.set(runId, run);
      try {
        run.seg = openSegment(run, runId, true);
      } catch (error) {
        report(error, runId, "create");
      }
    },
    append(runId, chunk) {
      const run = runs.get(runId);
      if (!run) appendSync(runId, chunk);
      else if (run.closing) run.late.push(chunk);
      else write(run, runId, chunk);
    },
    // The whole log as the peek replays it: .1, then .log, each with the
    // chunks its stream still holds.
    read(runId) {
      const file = fileFor(runId);
      const run = runs.get(runId);
      return readPart(fs, `${file}.1`, run?.prev) + readPart(fs, file, run?.seg) + (run ? run.late.join("") : "");
    },
    close,
    // Shutdown: every stream ends, and from here every append is synchronous.
    closeAll() {
      final = true;
      return Promise.all([...runs.keys()].map(close)).then(() => undefined);
    },
    stats() {
      let open = 0;
      for (const run of runs.values()) if (!run.closing) open += 1;
      return { open, closing: runs.size - open, ending: ending.size };
    },
  };
}
