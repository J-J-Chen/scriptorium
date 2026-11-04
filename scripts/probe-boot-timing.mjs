// Unit probe for boot-timing.js (restart-speed Tier 1): the one-line restart
// timing marks written to launchd.out.log. Pins the line shape (ms since start +
// a wall clock, count/label fields only), once-per-key, and that a mark can never
// throw — marks run at load, in the listen callback and in timers, where a
// throw is fatal (src/server/core/errors.js). No server boot; in probe-unit.sh. The live boot
// sequence (each mark once, pool drained once) is pinned by probe-ptyhost-restore.
// The `build` mark (5.8): server.js's bootMark("build", buildMarkFields(...))
// is one canonical line with version, sha and dirty as bare tokens, "unknown"
// for a null (src/server/core/build-info.js; probe-build-info pins the call).
import { performance } from "node:perf_hooks";
import { bootMark, bootMarkOnce, watchBootSettle } from "../boot-timing.js";
import { buildMarkFields } from "../src/server/core/build-info.js";
import { check, finish, sleep } from "./probe-lib.mjs";

const LINE = /^\[boot\] ([a-z ]+) t\+(\d+)ms wall=(\d+)((?: \w+=[\w.-]+)*)$/;

function capture() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}

function busyFor(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    /* hold the event loop */
  }
}

// --- the build mark (5.8): fixed labels only ---------------------------------
function buildMarkChecks() {
  const { lines, log } = capture();
  bootMark("build", buildMarkFields({ version: "0.1.0", sha: "0123456789ab", dirty: true }), log);
  bootMark("build", buildMarkFields({ version: "0.1.0", sha: null, dirty: null }), log);
  bootMark("build", buildMarkFields({ version: "2.0.0-rc.1+meta data", sha: "0123456789ab", dirty: false }), log);
  const matches = lines.map((line) => LINE.exec(line));
  check("the build mark: label build, then version, sha and dirty",
    matches[0]?.[1] === "build" && matches[0]?.[4] === " version=0.1.0 sha=0123456789ab dirty=true", lines[0]);
  check("the build mark outside a git checkout: sha and dirty unknown",
    matches[1]?.[4] === " version=0.1.0 sha=unknown dirty=unknown", lines[1]);
  check("the build mark keeps the canonical shape whatever package.json's version holds",
    matches.every(Boolean) && matches[2]?.[4] === " version=2.0.0-rc.1_meta_data sha=0123456789ab dirty=false", lines.join(" | "));
}

async function main() {
  // --- line shape: label, t+ms since process start, wall clock, fields --------
  {
    const { lines, log } = capture();
    const wallBefore = Date.now();
    const sinceStartBefore = performance.now();
    bootMark("restore pool drained", { sessions: 4, replay: "snapshot" }, log);
    const sinceStartAfter = performance.now();
    const wallAfter = Date.now();
    const match = LINE.exec(lines[0] || "");
    check("one mark is exactly one line", lines.length === 1 && !lines[0].includes("\n"));
    check("the line has the canonical shape", Boolean(match), lines[0]);
    const t = Number(match?.[2]);
    const wall = Number(match?.[3]);
    check(
      "t+ is ms since process start",
      t >= Math.floor(sinceStartBefore) && t <= Math.ceil(sinceStartAfter),
      `t=${t}`,
    );
    check("wall is Date.now()", wall >= wallBefore && wall <= wallAfter, `wall=${wall}`);
    check("fields follow in order", match?.[4] === " sessions=4 replay=snapshot", match?.[4]);
  }

  buildMarkChecks();

  // --- a mark never throws -----------------------------------------------------
  {
    let threw = false;
    try {
      bootMark("throwing logger", {}, () => {
        throw new Error("EPIPE");
      });
      const hostile = {};
      Object.defineProperty(hostile, "bad", {
        enumerable: true,
        get() {
          throw new TypeError("getter");
        },
      });
      bootMark("throwing field", hostile, () => {});
      bootMark("unprintable field", { value: Object.create(null) }, () => {});
    } catch {
      threw = true;
    }
    check("a throwing logger, getter or unprintable field never escapes a mark", !threw);
  }

  // --- once per key, process-wide ---------------------------------------------
  {
    const { lines, log } = capture();
    bootMarkOnce("probe-key-a", "first viewer replay", { replay: "raw" }, log);
    bootMarkOnce("probe-key-a", "first viewer replay", { replay: "snapshot" }, log);
    bootMarkOnce("probe-key-b", "other mark", {}, log);
    check(
      "bootMarkOnce logs the first call per key only",
      lines.length === 2 && lines[0].endsWith(" replay=raw") && lines[1].startsWith("[boot] other mark "),
      lines.join(" | "),
    );
  }

  // --- settle watch: one line at the first quiet window ------------------------
  {
    const { lines, log } = capture();
    watchBootSettle({ windowMs: 25, capMs: 2000, log });
    await sleep(400);
    const match = LINE.exec(lines[0] || "");
    check(
      "an idle loop settles in one line",
      lines.length === 1 && match?.[1] === "event loop settled" && /busyMs=\d+ peakWindowPct=\d+$/.test(lines[0]),
      lines.join(" | "),
    );
  }

  // --- settle watch: a loop that never quiets logs once at the cap -------------
  {
    const { lines, log } = capture();
    watchBootSettle({ windowMs: 25, capMs: 200, log });
    const busy = setInterval(() => busyFor(20), 1);
    const deadline = Date.now() + 2000;
    while (!lines.length && Date.now() < deadline) await sleep(5);
    clearInterval(busy);
    await sleep(200); // a second line would land here
    const match = LINE.exec(lines[0] || "");
    check(
      "a busy loop logs once, at the cap",
      lines.length === 1 && match?.[1] === "event loop still busy at cap",
      lines.join(" | "),
    );
    const busyMs = Number(/busyMs=(\d+)/.exec(lines[0] || "")?.[1]);
    check("the cap line reports the busy time spent", busyMs >= 100, `busyMs=${busyMs}`);
  }
}

await main();
finish("probe-boot-timing");
