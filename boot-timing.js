// @ts-check
// Restart timing marks for launchd.out.log (restart-speed Tier 1, log-only).
// Each mark is ONE line: ms since process start (performance.now() counts from
// Node's timeOrigin) plus a Date.now() wall clock, because the launchd log has no
// timestamps of its own; the wall clock lines an old process's last line up with
// the new process's start. Fields are counts, durations and fixed labels only —
// never a cwd, title or terminal content.
//
// Probes parse these lines: probe-ptyhost-restore pins every label and its count,
// and probe-registry-atomic reads `terminals restored sessions=` as the number of
// sessions one boot restored (registry + ptyhost rediscovery). Renaming a label or
// changing what a count means needs both probes updated.
//
// A mark NEVER throws: most run at load, in the listen callback or in timer
// callbacks, where a throw is an uncaughtException the error policy
// (src/server/core/errors.js) treats as fatal, so a throwing log line would turn
// every boot into a launchd restart loop (one in a later promise callback would
// be logged and survived).
import { performance } from "node:perf_hooks";
import { createLogger } from "./src/server/core/logger.js";

// The marks are protocol lines: written raw (src/server/core/logger.js), never
// timestamped, levelled or hidden by the log level.
const writeMark = createLogger("boot").raw;

const markedOnce = new Set();

export function bootMark(label, fields = {}, log = writeMark) {
  try {
    let line = `[boot] ${label} t+${Math.round(performance.now())}ms wall=${Date.now()}`;
    for (const [key, value] of Object.entries(fields)) line += ` ${key}=${value}`;
    log(line);
  } catch {
    // Diagnostic only; never let timing take the boot down.
  }
}

// Process-wide once per key, so a mark shared by several code paths (e.g. the
// first viewer replay, snapshot or raw) logs exactly one line per boot.
export function bootMarkOnce(key, label, fields = {}, log = writeMark) {
  if (markedOnce.has(key)) return;
  markedOnce.add(key);
  bootMark(label, fields, log);
}

// Boot work outlives every synchronous mark: transcript seeds are QUEUED at boot
// but the headless mirrors parse them later in write-callback slices. Sample
// event-loop utilization in fixed windows and log ONCE — at the first quiet
// window, or at the cap if the loop never quiets — with the main-thread busy time
// spent since the watch began and the busiest window seen. Unref'd: never holds
// the process open.
export function watchBootSettle({
  windowMs = 5000,
  quietUtilization = 0.25,
  capMs = 300000,
  log = writeMark,
} = {}) {
  try {
    const start = performance.eventLoopUtilization();
    let previous = start;
    let peak = 0;
    const timer = setInterval(() => {
      try {
        const current = performance.eventLoopUtilization();
        const window = performance.eventLoopUtilization(current, previous);
        previous = current;
        peak = Math.max(peak, window.utilization);
        const total = performance.eventLoopUtilization(current, start);
        const quiet = window.utilization < quietUtilization;
        if (!quiet && total.idle + total.active < capMs) return;
        clearInterval(timer);
        bootMark(
          quiet ? "event loop settled" : "event loop still busy at cap",
          { busyMs: Math.round(total.active), peakWindowPct: Math.round(peak * 100) },
          log,
        );
      } catch {
        clearInterval(timer);
      }
    }, windowMs);
    timer.unref?.();
  } catch {
    // Diagnostic only.
  }
}
