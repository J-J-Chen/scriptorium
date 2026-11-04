// src/server/terminals/mirror-budget.js — server mirror eviction (phase 5
// increment 5.20). The rules are pure and the sweep is one DI factory; nothing
// runs at load and nothing is imported.
//
// A terminal's server-side mirror (terminal-screen.js, a headless xterm) holds
// up to screen.scrollback rows (about 50-70 MB at full depth and 120-200
// columns) from its first seed until the terminal closes. Eviction frees the
// mirror of a terminal whose screen nothing can change any more and that
// nobody reads: the next view or decision read reseeds it from the transcript,
// as the boot's lazy seeding does (item 10), through promoteMirrorForViewer or
// mirrorForRead({seed:true}), so "never read an unseeded mirror" holds.
//
// Evictable (evictionBlocker answers null), all of:
// - a usable screen (not broken or disposed) with mirrorSeed "seeded" that has
//   parsed everything fed to it (so no read barrier is pending);
// - a ptyhost session with no writer: no hostLink, no attach in flight
//   (hostConnecting), no spawn, and down for good: exited, hibernated (the end
//   finished: not `hibernating`) or dead-certain (the dead verdict applied the
//   fresh-shell reset and no HELLO came since, which clears it, and the host's
//   deadCertain fact: an exit record or a recorded pid that is gone). Never a
//   live daemon, one whose link is only down, a legacy dtach entry, a foreign or a
//   version-blocked one;
// - 0 viewers (so no history waiter and no viewer demand), the screen free in
//   the demand FIFO, no pending-done confirmation, no screen sample queued;
// - not shutting down and not inside the boot hold.
//
// Eviction (evictMirror): allocate a fresh unseeded screen at the session's
// geometry (none: no eviction), dispose the old one and bind the new one;
// mirrorSeed "dormant", mirrorDormantReason "evicted". A non-exited session
// (hibernated or dead) had the fresh-shell reset applied: it is pending again
// (freshShellResetPending) so the reseed re-applies it right after its RIS (I4
// in terminal-host.js); an exited one never takes the reset.
//
// Triggers (createMirrorEviction), each 0 = off:
// - mirror.idleEvictMin (SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN, 30; legacy 0):
//   evictable and unused that long. Used = the later of lastViewedAt (5.17;
//   createdAt for a terminal never viewed) and when a sweep first saw this
//   screen seeded, so a mirror a decision read just seeded is not evicted at
//   the next sweep and reseeded at the next read;
// - mirror.budgetMb (SCRIPTORIUM_MIRROR_BUDGET_MB, 512; legacy 0): while the
//   summed estBytes (terminal-host mirrorStatsFor: bufferRows x cols x 12) of
//   every mirror is over it, evict the evictable ones least recently used
//   first (ties by lastViewedAt). Live mirrors are counted, never evicted (shrinking them is deferred
//   until diagnostics show the need).
// Both 0 (the legacy preset), or mirror.lazySeed off (its kill switch keeps the
// pre-item mirrors): start() registers no timer and nothing is read. Else a
// lifecycle.every "mirror eviction" sweep runs every 60 s from once the boot
// restore settled. test.mirrorEvictMs (probe mode off the default state dir
// only, and only while a trigger is on) replaces the idle window and sweeps
// every max(100, ms/4). The sweep is synchronous (no await between a check and
// its eviction). One `[mirror-evict]` line per sweep that evicted something,
// nothing otherwise.
//
// Known limits: an exited dtach session (legacy) is never evicted; a mirror
// over budget that nothing may evict stays (no line, no card); a decision read
// of an evicted mirror pays one transcript-tail parse.

export const SWEEP_MS = 60_000;
const MINUTE_MS = 60_000;
const MIB = 1024 * 1024;

// "30m", "90s" or "375ms" (the on line).
const span = (ms) => (ms % MINUTE_MS === 0 ? `${ms / MINUTE_MS}m` : ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`);

// {idleMs, budgetBytes, sweepMs}, or null when off. The seam counts only in
// probe mode and only while a trigger is on.
export function evictionTimings({ idleMin = 0, budgetMb = 0, testMs, probe = false, lazySeed = true } = {}) {
  const idle = Number.isFinite(idleMin) && idleMin > 0 ? idleMin : 0;
  const budget = Number.isFinite(budgetMb) && budgetMb > 0 ? budgetMb : 0;
  if ((!idle && !budget) || !lazySeed) return null;
  const seam = probe && Number.isFinite(testMs) && testMs > 0 ? testMs : 0;
  return {
    idleMs: idle ? seam || idle * MINUTE_MS : 0,
    budgetBytes: budget * MIB,
    sweepMs: seam ? Math.max(100, Math.floor(seam / 4)) : SWEEP_MS,
  };
}

// Exited, hibernated (its end finished) or dead-certain: no daemon will write
// this terminal's screen again until a view or a wake starts a fresh one.
function downForGood(session, deadCertain) {
  if (session.exitedAt) return true;
  if (session.hibernatedAt) return !session.hibernating;
  return session.freshShellResetApplied === true && deadCertain(session.id) === true;
}

// A mirror that can be read or disposed (never bound to a local: the mirror
// tripwire, scripts/mirror-tripwire.mjs, scans this module).
function usableScreen(screen) {
  return Boolean(screen) && !screen.broken && !screen.disposed;
}

// Everything fed to the screen has parsed, so no read barrier is pending.
function fullyParsed(progress) {
  return Boolean(progress) && progress.parsed >= progress.fed;
}

// A writer that can still change the screen ("live"), or a host this server
// does not evict for ("foreign", "dtach"); null when no daemon will write it.
function writerBlocker(session, { spawning, deadCertain }) {
  if (session.readOnly || session.hostVersionBlocked) return "foreign";
  if (session.host !== "ptyhost") return "dtach";
  if (session.hostLink || session.hostConnecting || spawning.has(session.id)) return "live";
  return downForGood(session, deadCertain) ? null : "live";
}

// Someone reading or about to read the grid: a viewer (a history waiter is
// one), a pending-done confirmation, a screen sample, a demand, a parse.
function readerBlocker(session) {
  if ((session.clients?.size ?? 0) > 0) return "viewed";
  for (const ws of session.clients || []) if (ws.waitingForHistory) return "viewed";
  if (session.aiPendingDone || Number.isFinite(session.aiPendingDoneAt)) return "pending-done";
  if (session.screenSampleTimer || session.screenSampling) return "sampling";
  if (session.screen.demandState !== "free") return "demand";
  return fullyParsed(session.screen.progress) ? null : "parsing";
}

// Why this session's mirror may not be evicted now (a code), or null.
// `facts`: isShuttingDown(), bootHeld(), spawning (a Set of ids being
// created), deadCertain(id).
export function evictionBlocker(session, {
  isShuttingDown = () => false, bootHeld = () => false, spawning = new Set(), deadCertain = () => false,
} = {}) {
  if (!session || session.closed) return "closed";
  if (!usableScreen(session.screen)) return "no-mirror";
  if (session.mirrorSeed !== "seeded") return "unseeded";
  if (isShuttingDown()) return "shutting-down";
  if (bootHeld()) return "boot-hold";
  return writerBlocker(session, { spawning, deadCertain }) || readerBlocker(session);
}

// Evict one mirror; false when no fresh screen could be allocated (nothing
// changed). The caller checked evictionBlocker in the same synchronous step.
export function evictMirror(session, { createScreen }) {
  const fresh = createScreen({ cols: session.cols, rows: session.rows });
  if (!fresh) return false;
  session.screen.dispose();
  session.screen = fresh;
  session.mirrorSeed = "dormant";
  session.mirrorDormantReason = "evicted";
  // The fresh screen holds no reset; a non-exited (hibernated or dead) session
  // needs it again after the reseed's RIS.
  if (session.freshShellResetApplied && !session.exitedAt) session.freshShellResetPending = true;
  session.freshShellResetApplied = false;
  return true;
}

export function createMirrorEviction({
  idleMin = 0,
  budgetMb = 0,
  testMs,
  probe = false,
  lazySeed = true,
  terminals,
  createScreen,
  estBytesOf = () => 0,
  isShuttingDown = () => false,
  bootHeld = () => false,
  spawningIds = () => [],
  deadCertain = () => false,
  lifecycle = null,
  whenReady = () => Promise.resolve(),
  log = console,
  now = Date.now,
} = {}) {
  const timings = evictionTimings({ idleMin, budgetMb, testMs, probe, lazySeed });
  let stopped = false;
  let cancelEvery = null;
  const stats = { sweeps: 0, evicted: 0, idle: 0, budget: 0 };
  // When a sweep first saw each screen seeded (the "used" clock's floor).
  const seenSeeded = new WeakMap();

  const viewedAt = (session) => Number(session.lastViewedAt) || Date.parse(session.createdAt) || 0;

  function usedAt(session, at) {
    const viewed = viewedAt(session);
    let seen = seenSeeded.get(session.screen);
    if (seen === undefined) {
      seen = at;
      seenSeeded.set(session.screen, seen);
    }
    return Math.max(viewed, seen);
  }

  function sweep() {
    if (!timings || stopped || isShuttingDown()) return;
    stats.sweeps += 1;
    const at = now();
    const facts = { isShuttingDown, bootHeld, spawning: new Set(spawningIds()), deadCertain };
    let total = 0;
    const candidates = [];
    for (const session of terminals.values()) {
      if (session.closed) continue;
      const bytes = Number(estBytesOf(session)) || 0;
      total += bytes;
      if (evictionBlocker(session, facts)) continue;
      candidates.push({ session, bytes, used: usedAt(session, at), viewed: viewedAt(session) });
    }
    if (!candidates.length) return;
    const evicted = [];
    const evict = (candidate, why) => {
      if (evictionBlocker(candidate.session, facts)) return;
      if (!evictMirror(candidate.session, { createScreen })) return;
      total += (Number(estBytesOf(candidate.session)) || 0) - candidate.bytes;
      candidate.done = true;
      stats[why] += 1;
      evicted.push({ id: candidate.session.id, why });
    };
    if (timings.idleMs) {
      for (const candidate of candidates) if (at - candidate.used >= timings.idleMs) evict(candidate, "idle");
    }
    if (timings.budgetBytes && total > timings.budgetBytes) {
      // Ties (every mirror a first sweep saw seeded) go by lastViewedAt.
      const lru = candidates.filter((candidate) => !candidate.done).sort((a, b) => a.used - b.used || a.viewed - b.viewed);
      for (const candidate of lru) {
        if (total <= timings.budgetBytes) break;
        evict(candidate, "budget");
      }
    }
    if (!evicted.length) return;
    stats.evicted += evicted.length;
    const mib = (bytes) => Math.round((bytes / MIB) * 10) / 10;
    log.info?.(
      `[mirror-evict] evicted ${evicted.length}: ${evicted.map(({ id, why }) => `${id} (${why})`).join(", ")}; ` +
        `mirrors ${mib(total)} MiB${timings.budgetBytes ? ` of ${mib(timings.budgetBytes)} MiB` : ""}`,
    );
  }

  function start() {
    if (!timings) return; // off: no timer, nothing read
    const idle = timings.idleMs ? `idle ${span(timings.idleMs)}` : "idle off";
    const budget = timings.budgetBytes ? `budget ${timings.budgetBytes / MIB} MiB` : "budget off";
    log.info?.(`[mirror-evict] on: ${idle}, ${budget}, sweep every ${span(timings.sweepMs)}`);
    Promise.resolve()
      .then(() => whenReady())
      .then(() => {
        if (stopped || !lifecycle?.every) return;
        cancelEvery = lifecycle.every("mirror eviction", timings.sweepMs, sweep);
      })
      .catch((error) => log.warn?.("[mirror-evict] the sweep did not start:", error?.message || error));
  }

  function stop() {
    stopped = true;
    cancelEvery?.();
    cancelEvery = null;
  }

  return { start, stop, sweep, enabled: Boolean(timings), timings: () => timings, stats: () => ({ ...stats }) };
}
