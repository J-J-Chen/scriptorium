# Boot timing marks (`boot-timing.js`)

Moved verbatim from [foundation.md](../agents/foundation.md#boot-timingjs)
(phase 5 increment 5.9, to fit its size cap; only the relative link changed); that
doc owns it and its gate rows.

What the module writes (moved verbatim by phase 4 increment 4.4b, also for the
size cap):

Restart timing marks for `launchd.out.log` (log-only,
import-free leaf). `bootMark(label, fields)` writes ONE line, `[boot] <label>
t+<ms since process start>ms wall=<Date.now()> key=value…`: the launchd log has
no timestamps, so the wall clock lines the old process's `[shutdown] exit=` line
up with the new boot. `bootMarkOnce(key, …)` is process-wide once per key (the
first viewer replay, marked on every replay path: connect snapshot or raw, the
snapshot-failure fallback, and a splice's raw replay in `refreshViewerSnapshot`).
`watchBootSettle()` logs once when the event loop first goes quiet after boot
(unref'd utilization windows, 5-minute cap).

Marks: modules loaded, build, listening,
terminals restored, restore attach start/queued, event loop first free, restore
pool first pass/drained, seed chain drained, first lazy seed, first viewer
replay, listen callback done, event loop settled (or still busy at the cap).
`build` (5.8, once, after the import check) carries `version`, `sha`
and `dirty` as bare tokens, `unknown` for a null
(`src/server/core/build-info.js` `buildMarkFields`).
The pool's drained mark carries `deadDormant`, `demandAttached`,
`exited`, `blocked`, `dropped` and `waitMs`; with nothing retrying,
attached + demandAttached + deadDormant + deadSeeded + exited + blocked +
dropped = sessions. `restore attach queued` carries `demandHoldMs`, and
`seed chain drained` carries `demands`, `capped`, `maxHoldMs` and the
`bootHold` label (`demand` | `replay` | `cap` | `shutdown` | `off`: what
ended item 10b's boot hold; see
[terminal-backend.md](../agents/terminal-backend.md#the-viewer-demand-gate-item-10b)). Fields are counts, durations and
fixed labels only — never a cwd, title or terminal content — and a mark NEVER
throws (most run at load, in the listen callback or a timer, where a throw is
fatal: errors.js).
