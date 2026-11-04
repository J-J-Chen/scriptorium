// src/server/terminals/hibernation.js — opt-in idle hibernation, the Hibernate
// and Wake actions, and the soft and hard terminal caps (phase 5 increment
// 5.22). Two DI factories; nothing runs at load.
//
// Who may hibernate (stateBlocker, then one ps verdict):
// - a ptyhost terminal this server owns and has a link to (not closed, exited,
//   hibernated, read-only, version-blocked or superseded, no attach in flight),
//   and never a review terminal (Reviews keep their own sweep and Restore);
// - its activity idle or finished, with no stopped turn waiting for Continue
//   (activity.stop), no pending done, no background-work hold and no resume
//   launching or waiting;
// - no agent at all, or one whose resume spec has it in the foreground with a
//   session id (and, once ps shows it, a launch buildAgentResumeLaunch accepts:
//   resumeOk);
// - one fresh async ps of the whole tree (agent-process.js
//   psTreeHibernationVerdict) shows the shell alone owning its tty, or exactly
//   that agent (through its single-child wrappers) with nothing under it but
//   its own processes: the agent, Codex's native binary and code-mode host,
//   and its MCP servers (on its tty, the command naming MCP) with their
//   subtrees. A foreground or background job, `nohup`, a disowned job, a
//   prompt helper such as gitstatusd or any other descendant is a no: ending
//   the daemon would SIGHUP it. So is anything else under the agent (a Claude
//   Code Bash command, run_in_background's dev server among them, a Codex
//   background terminal, a language server), and any process outside the
//   daemon's tree still on the shell's or the agent's tty (a double-forked
//   `( cmd & )` re-parented to launchd: the end would cut its terminal). A
//   failed ps is a no.
// The idle sweep also needs 0 viewers and nothing seen for the quiet window:
// idleSince = max(createdAt, lastViewedAt, lastOutputAt, shellInputAt), all
// runtime clocks a restart restarts (5.17). The user's Hibernate skips the idle
// and viewer rules (the click is use).
//
// The sweep (createIdleHibernation): off unless terminal.idleHibernateHours >
// 0, and then start() registers nothing and no ps ever runs. On, it waits for
// the restore to settle, then runs every 5 minutes (lifecycle.every "idle
// hibernation"); test.idleHibernateMs, in probe mode only, replaces the quiet
// window and sweeps every max(100, ms/4). A sweep with no candidate runs no ps;
// otherwise one sample (re-taken past 2 s) vets at most 16 candidates and
// hibernates at most 4: first the ones no verdict has kept at their current
// idleSince, oldest first, then the kept ones, least recently vetted first, so
// a run of permanently ineligible terminals never uses up every sweep's vets
// (any use moves idleSince and forgets the verdict).
// host.hibernateTerminalSession re-runs `guard` synchronously after its own
// scan, right before the stamp: a viewer, input or output after the sample
// refuses. `mark` records {by, idleSince, agent} with
// the stamp (the exit settle then clears the agent's foreground flag), so a
// wake knows which agent to resume. A terminal closed while its daemon still
// ended is gone: the Hibernate route answers 404 not-found and the sweep
// reports nothing (no log, count or change).
//
// Wake: only POST /api/terminals/:id/wake (the FE's Restore or the Enter it
// consumes); never a workspace switch, a connect or a timer. A wake that lands
// while the hibernation is still ending the old daemon (session.hibernating,
// from the stamp: about 2 s) waits for that end first. When the record
// names the agent the resume spec still names, the spec is set foreground
// again (restoreReviewTerminal's step, any provider), then the host respawns a
// fresh shell over the kept history and agent recovery arms the resume (the
// shell's rc runs it; nothing is typed).
//
// Caps (createTerminalCaps): count() is the open terminals (not closed,
// exited, hibernated, read-only or review). softCap > 0: crossing above it
// posts one fyi system card (no count in it, so the store's dedupe holds);
// falling back to it or below resolves the card, so the next crossing posts
// again; boot only records the side (boot never alerts) and resolves a card
// left from an earlier boot whose condition no longer holds, including at
// softCap 0 (clearSystem: a no-op when there is no card). hardCap > 0: POST
// /api/terminals answers 429 {ok:false, code:"terminal-cap", error} at the cap
// and spawns nothing. Both 0 (the legacy preset's soft cap, everyone's hard
// cap): nothing is counted and nothing is posted.
//
// Known limits: a long-lived prompt helper under the shell (gitstatusd) reads
// as a job, so that shell never idles down; an agent's MCP server whose
// command does not name MCP or that runs off its tty, and any other helper it
// keeps (a language server), read as jobs too, so that agent never idles
// down; what an MCP server starts is its own and is not checked; a process
// that outlived an older terminal on a tty name the OS reused reads as a job
// of the new one; fork and plugin terminals are counted but never refused,
// and an exit is counted at the next create, close, hibernate or wake; under
// the default budgets retention may trim a hibernated terminal's transcript
// once it sits idle past terminal.transcriptIdleDays.
import { psTreeHibernationVerdict } from "../../../agent-process.js";

export const IDLE_SWEEP_MS = 5 * 60 * 1000;
export const MAX_PER_SWEEP = 4;
// Verdicts per sweep (each a parse, an agent's resumeOk a sqlite read).
export const MAX_VETS_PER_SWEEP = 16;
export const SAMPLE_FRESH_MS = 2000;
export const SOFT_CAP_KEY = "terminal-soft-cap";
const HOUR_MS = 60 * 60 * 1000;

const MESSAGES = Object.freeze({
  "not-found": "Terminal not found.",
  stopping: "The server is restarting.",
  review: "Reviews manage this terminal: restore or close it from Reviews.",
  "read-only": "This terminal belongs to a newer version of the server and is read-only here.",
  exited: "This terminal's shell has exited.",
  hibernated: "This terminal is already hibernated.",
  "not-hibernated": "This terminal is not hibernated.",
  "not-ptyhost": "Only a terminal on a ptyhost daemon can hibernate.",
  "not-ready": "This terminal's host is not connected right now. Try again shortly.",
  "agent-busy": "Its agent is working, stopped or waiting for an answer. Hibernate it once the agent is idle.",
  "not-resumable": "Its agent could not be resumed after a wake (no resumable session is recorded). End the agent first.",
  changed: "The terminal changed while it was checked. Try again.",
  hibernating: "It is still shutting down; try again in a moment.",
});

export function hibernationMessage(code, detail = "") {
  if (code === "busy") return `A job runs in this terminal${detail ? ` (${detail})` : ""}; hibernating would end it.`;
  return MESSAGES[code] || "The terminal cannot hibernate now.";
}

// {quietMs, sweepMs}, or null when off. The seam counts only in probe mode and
// only while the hours are set.
export function idleTimings({ hours, testMs, probe = false } = {}) {
  if (!(Number.isFinite(hours) && hours > 0)) return null;
  if (probe && Number.isFinite(testMs) && testMs > 0) {
    return { quietMs: testMs, sweepMs: Math.max(100, Math.floor(testMs / 4)) };
  }
  return { quietMs: hours * HOUR_MS, sweepMs: IDLE_SWEEP_MS };
}

// The latest use of a session (ms): its creation, a viewer, output or input.
export function idleSince(session) {
  return Math.max(
    Date.parse(session?.createdAt) || 0,
    Number(session?.lastViewedAt) || 0,
    Number(session?.lastOutputAt) || 0,
    Number(session?.shellInputAt) || 0,
  );
}

// The last time anything touched it after creation (the guard's "since the sample").
function lastTouched(session) {
  return Math.max(Number(session.lastViewedAt) || 0, Number(session.lastOutputAt) || 0, Number(session.shellInputAt) || 0);
}

// Why this server may not end the session's daemon at all (a code), or null.
function hostBlocker(session, isReviewTerminal) {
  if (!session || session.closed) return "not-found";
  if (isReviewTerminal(session)) return "review";
  if (session.readOnly) return "read-only";
  if (session.exitedAt) return "exited";
  if (session.hibernatedAt) return "hibernated";
  if (session.host !== "ptyhost") return "not-ptyhost";
  if (!session.ptyProcess || session.hostConnecting || session.hostVersionBlocked || session.hostSuperseded) return "not-ready";
  return null;
}

// Its agent is not at rest: running or waiting, a stopped turn waiting for
// Continue, a pending done, a background-work hold, a resume launching or
// waiting.
function agentBusy(session) {
  const activity = session.activity || {};
  if (!["idle", "finished"].includes(activity.state || "idle")) return true;
  if (activity.stop || session.aiPendingDone || Number.isFinite(session.aiPendingDoneAt) || session.aiSignalHold) return true;
  return ["launching", "waiting"].includes(session.agentRecoveryState);
}

// Synchronous: why this session may not hibernate now ({code}), or {expected}:
// the provider the resume spec has in the foreground (null: no agent).
// resumeSpec(session) is the normalized agentResume (or null).
export function stateBlocker(session, { isReviewTerminal = () => false, resumeSpec = () => null } = {}) {
  const blocked = hostBlocker(session, isReviewTerminal);
  if (blocked) return { code: blocked };
  if (agentBusy(session)) return { code: "agent-busy" };
  const spec = resumeSpec(session);
  const running = session.aiSession?.kind || null;
  const foreground = spec?.foregroundActive ? spec.provider : null;
  if (!running && !foreground) return { expected: null };
  if (!foreground || !spec.sessionId || (running && running !== foreground)) return { code: "not-resumable" };
  return { expected: foreground };
}

// The record hibernateTerminalSession stores with the stamp.
export function hibernationMark(session, by, { resumeSpec = () => null } = {}) {
  const since = idleSince(session);
  const spec = resumeSpec(session);
  return {
    by,
    idleSince: since > 0 ? new Date(since).toISOString() : null,
    agent: spec?.foregroundActive && spec.sessionId ? { provider: spec.provider, sessionId: spec.sessionId } : null,
  };
}

// A verdict that is not ok, as a route code.
function verdictCode(verdict) {
  if (verdict.kind === "not-resumable") return "not-resumable";
  if (verdict.kind === "state-mismatch") return "agent-busy";
  if (verdict.kind === "no-host") return "not-ready";
  return "busy";
}

// The sweep's order, and its verdict memory (`kept`: id -> {since, seq}, a
// verdict kept it at that idleSince; seq orders the vets): the candidates no
// verdict kept at their current idleSince first, oldest first, then the kept
// ones, least recently vetted first. An id that is no longer a candidate at
// the idleSince it was kept at is forgotten (any use moves idleSince).
function orderCandidates(candidates, kept) {
  const current = new Map(candidates.map(({ session, since }) => [session.id, since]));
  for (const [id, entry] of kept) if (current.get(id) !== entry.since) kept.delete(id);
  return [...candidates].sort((a, b) => {
    const ka = kept.get(a.session.id);
    const kb = kept.get(b.session.id);
    if (Boolean(ka) !== Boolean(kb)) return ka ? 1 : -1;
    return (ka && kb ? ka.seq - kb.seq : 0) || a.since - b.since;
  });
}

// Why the sweep keeps a vetted candidate ("" when it may go).
function keptReason(verdict, session, resumeOk) {
  if (!verdict.ok) return verdict.detail ? `${verdict.kind}: ${verdict.detail}` : verdict.kind;
  return verdict.kind === "agent" && !resumeOk(session) ? "not-resumable" : "";
}

export function createIdleHibernation({
  hours = 0,
  testMs,
  probe = false,
  terminals,
  host,
  isReviewTerminal = () => false,
  isShuttingDown = () => false,
  resumeSpec = () => null,
  resumeOk = () => false,
  armResume = () => {},
  sampleProcesses,
  verdictOf = psTreeHibernationVerdict,
  onChange = () => {},
  lifecycle = null,
  whenReady = () => Promise.resolve(),
  log = console,
  now = Date.now,
} = {}) {
  const timings = idleTimings({ hours, testMs, probe });
  let stopped = false;
  let sweeping = false;
  let cancelEvery = null;
  const stats = { sweeps: 0, samples: 0, hibernated: 0 };
  const kept = new Map(); // the verdict memory: orderCandidates
  let vetSeq = 0;
  const blockerOf = (session) => stateBlocker(session, { isReviewTerminal, resumeSpec });

  async function sample() {
    const at = now();
    stats.samples += 1;
    try {
      return { at, output: String(await sampleProcesses()) };
    } catch {
      return { at, output: null };
    }
  }

  // The idle sweep's synchronous filter: {expected, since} or null.
  function idlePlan(session, at) {
    const state = blockerOf(session);
    if (state.code) return null;
    if (session.clients?.size > 0) return null;
    const since = idleSince(session);
    if (at - since < timings.quietMs) return null;
    return { expected: state.expected, since };
  }

  async function sweep() {
    if (!timings || sweeping || stopped || isShuttingDown()) return;
    sweeping = true;
    stats.sweeps += 1;
    try {
      const at = now();
      const candidates = [];
      for (const session of terminals.values()) {
        const plan = idlePlan(session, at);
        if (plan) candidates.push({ session, since: plan.since });
      }
      const ordered = orderCandidates(candidates, kept);
      if (!ordered.length) return; // no candidate, no ps
      let snapshot = null;
      let acted = 0;
      let vetted = 0;
      for (const { session } of ordered) {
        if (acted >= MAX_PER_SWEEP || vetted >= MAX_VETS_PER_SWEEP || stopped || isShuttingDown()) break;
        if (!snapshot || now() - snapshot.at > SAMPLE_FRESH_MS) snapshot = await sample();
        if (snapshot.output == null) return; // a failed ps is a no for every candidate
        const plan = idlePlan(session, now());
        if (!plan || lastTouched(session) > snapshot.at) continue;
        vetted += 1;
        const verdict = verdictOf(snapshot.output, host.hostSocketForms(session.id), { provider: plan.expected });
        const why = keptReason(verdict, session, resumeOk);
        if (why) {
          kept.set(session.id, { since: plan.since, seq: (vetSeq += 1) });
          log.debug?.(`[hibernate] idle ${session.id}: kept (${why})`);
          continue;
        }
        if (await hibernateIdle(session, plan, verdict, snapshot.at)) acted += 1;
      }
    } finally {
      sweeping = false;
    }
  }

  // One vetted candidate; the host's guard re-checks it right before the stamp.
  async function hibernateIdle(session, plan, verdict, sampledAt) {
    const ok = await host.hibernateTerminalSession(session.id, {
      guard: (current) =>
        !stopped && !isShuttingDown() && Boolean(idlePlan(current, now())) && lastTouched(current) <= sampledAt,
      mark: (current) => hibernationMark(current, "idle", { resumeSpec }),
    });
    if (!ok) return false;
    kept.delete(session.id);
    if (closedMeanwhile(terminals, session)) return false; // closed while its daemon ended: nothing to report
    stats.hibernated += 1;
    const idleMin = Math.round((now() - plan.since) / 60_000);
    log.info?.(`[hibernate] idle ${session.id}: ${verdict.kind === "agent" ? verdict.provider : "shell"}, idle ${idleMin}m`);
    onChange(session, "hibernated");
    return true;
  }

  function start() {
    if (!timings) return; // off: no timer, no ps
    log.info?.(`[hibernate] idle hibernation on: quiet ${Math.round(timings.quietMs / 1000)}s, sweep every ${Math.round(timings.sweepMs / 1000)}s`);
    Promise.resolve()
      .then(() => whenReady())
      .then(() => {
        if (stopped || !lifecycle?.every) return;
        cancelEvery = lifecycle.every("idle hibernation", timings.sweepMs, sweep);
      })
      .catch((error) => log.warn?.("[hibernate] idle hibernation did not start:", error?.message || error));
  }

  function stop() {
    stopped = true;
    cancelEvery?.();
    cancelEvery = null;
  }

  const { hibernateByUser, wake } = createUserActions({
    terminals, host, isReviewTerminal, isShuttingDown, isStopped: () => stopped, resumeSpec, resumeOk, armResume,
    verdictOf, sample, blockerOf, onChange, log,
  });

  return {
    start,
    stop,
    sweep,
    hibernateByUser,
    wake,
    enabled: Boolean(timings),
    timings: () => timings,
    stats: () => ({ ...stats }),
  };
}

// After host.hibernateTerminalSession answered true: the session was closed
// (or replaced) while the hibernation still ended its old daemon.
function closedMeanwhile(terminals, session) {
  const current = terminals.get(session.id);
  return !current || current !== session || Boolean(current.closed);
}

// The user's Hibernate and Wake (createIdleHibernation's routes), over the
// sweep's dependencies; `isStopped` reads its stop.
function createUserActions({
  terminals, host, isReviewTerminal, isShuttingDown, isStopped, resumeSpec, resumeOk, armResume, verdictOf, sample, blockerOf,
  onChange, log,
}) {
  // The user's Hibernate (Settings › Resources): the state rule and one fresh
  // ps verdict, no idle or viewer rule. {status, code?, error?, session?}.
  async function hibernateByUser(id) {
    const refuse = (status, code, detail) => ({ status, code, error: hibernationMessage(code, detail) });
    if (isStopped() || isShuttingDown()) return refuse(503, "stopping");
    const first = blockerOf(terminals.get(id));
    if (first.code === "not-found") return refuse(404, "not-found");
    if (first.code) return refuse(409, first.code);
    const snapshot = await sample();
    const session = terminals.get(id);
    const state = blockerOf(session);
    if (state.code === "not-found") return refuse(404, "not-found");
    if (state.code) return refuse(409, state.code);
    if (snapshot.output == null) return refuse(409, "not-ready");
    if ((Number(session.shellInputAt) || 0) > snapshot.at) return refuse(409, "changed");
    const verdict = verdictOf(snapshot.output, host.hostSocketForms(id), { provider: state.expected });
    if (!verdict.ok) return refuse(409, verdictCode(verdict), verdict.kind === "job" || verdict.kind === "jobs" ? verdict.detail : "");
    if (verdict.kind === "agent" && !resumeOk(session)) return refuse(409, "not-resumable");
    const ok = await host.hibernateTerminalSession(id, {
      guard: (current) =>
        !isShuttingDown() && !blockerOf(current).code && (Number(current.shellInputAt) || 0) <= snapshot.at,
      mark: (current) => hibernationMark(current, "user", { resumeSpec }),
    });
    if (!ok) {
      const after = terminals.get(id);
      if (!after || after.closed) return refuse(404, "not-found");
      return refuse(409, after.hibernatedAt ? "hibernated" : "changed");
    }
    // Closed while the hibernation still ended its daemon: gone, not hibernated.
    if (closedMeanwhile(terminals, session)) return refuse(404, "not-found");
    log.info?.(`[hibernate] user ${id}: ${verdict.kind === "agent" ? verdict.provider : "shell"}`);
    onChange(session, "hibernated");
    return { status: 200, session };
  }

  // POST /api/terminals/:id/wake. {status, code?, error?, session?}. A
  // hibernation still ending the old daemon (session.hibernating) is awaited
  // first: waking before that would attach to the dying daemon.
  async function wake(id) {
    const refuse = (status, code) => ({ status, code, error: hibernationMessage(code) });
    const refusal = (session) => {
      if (isStopped() || isShuttingDown()) return refuse(503, "stopping");
      if (!session || session.closed) return refuse(404, "not-found");
      if (isReviewTerminal(session)) return refuse(409, "review");
      if (session.readOnly) return refuse(409, "read-only");
      if (session.exitedAt) return refuse(409, "exited");
      if (!session.hibernatedAt) return refuse(409, "not-hibernated");
      return null;
    };
    let session = terminals.get(id);
    const first = refusal(session);
    if (first) return first;
    if (session.hibernating) {
      await session.hibernating;
      session = terminals.get(id);
      const after = refusal(session);
      if (after) return after;
      if (session.hibernating) return refuse(409, "hibernating");
    }
    const agent = session.hibernation?.agent || null;
    if (agent) armResume(session, agent);
    if (!host.wakeTerminalSession(id)) return refuse(409, "not-hibernated");
    log.info?.(`[hibernate] wake ${id}${agent ? `: ${agent.provider} resume armed` : ""}`);
    onChange(session, "woke");
    return { status: 200, session };
  }

  return { hibernateByUser, wake };
}

// The open terminals the caps count.
export function countsTowardCap(session, { isReviewTerminal = () => false } = {}) {
  return Boolean(session) && !session.closed && !session.exitedAt && !session.hibernatedAt && !session.readOnly &&
    !isReviewTerminal(session);
}

export function createTerminalCaps({ softCap = 0, hardCap = 0, count, reportSystem = () => {}, clearSystem = () => {} } = {}) {
  const soft = Number.isFinite(softCap) && softCap > 0 ? softCap : 0;
  const hard = Number.isFinite(hardCap) && hardCap > 0 ? hardCap : 0;
  let above = null; // which side of the soft cap; null until boot()

  // Boot: record the side, never alert; a card left from an earlier boot whose
  // condition no longer holds is resolved.
  function boot() {
    if (!soft) {
      clearSystem(SOFT_CAP_KEY);
      return;
    }
    above = count() > soft;
    if (!above) clearSystem(SOFT_CAP_KEY);
  }

  // After any change of the count (a create, fork, wake, close or hibernate).
  function recount() {
    if (!soft) return;
    const n = count();
    if (above === null) {
      above = n > soft;
      return;
    }
    if (n > soft) {
      if (above) return;
      above = true;
      reportSystem({
        type: SOFT_CAP_KEY,
        key: SOFT_CAP_KEY,
        priority: "fyi",
        title: `More than ${soft} terminals are open`,
        body: "Each keeps its shell, agent and tool servers running. Close or hibernate the ones you're done with in Settings › Resources.",
      });
    } else if (above) {
      above = false;
      clearSystem(SOFT_CAP_KEY);
    }
  }

  // The hard cap's answer for a create, or null to go ahead.
  function refuseCreate() {
    if (!hard) return null;
    const n = count();
    if (n < hard) return null;
    return {
      status: 429,
      body: {
        ok: false,
        code: "terminal-cap",
        error: `${n} terminals are open, the most this server allows (SCRIPTORIUM_TERMINAL_HARD_CAP). Close or hibernate one first.`,
      },
    };
  }

  return { boot, recount, refuseCreate, softCap: soft, hardCap: hard };
}
