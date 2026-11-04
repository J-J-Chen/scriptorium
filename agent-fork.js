// agent-fork.js — Fork (POST /api/terminals/:id/fork): a NEW terminal window
// whose agent continues the source window's conversation under a NEW session
// id, through the provider's own fork (Claude `--resume SRC --fork-session
// --session-id NEW`, Codex `fork … SRC`), in the same folder, attached to the
// workspace right after the source (the FE places and focuses it).
//
// The source is never touched: nothing is typed into it, its agentResume and
// recovery claim are never written or claimed (buildAgentResumeLaunch is pure
// and its returned `spec` is the SOURCE's, never stored), and the fork's argv
// rides a one-shot version-2 launch descriptor (agent-launch.js) instead of
// keystrokes. A mid-turn source is allowed (owner decision, 2026-10-27): the
// fork copies the conversation up to the last record the CLI saved; a tool or
// reply still in progress stays with the source, and the fork sees it as
// interrupted (Claude: a synthetic is_error tool_result; Codex: a
// <turn_aborted> marker) and never re-runs it or continues on its own.
//
// Per source terminal and under a per-source lock, in order:
//   1. the synchronous gate (`gate`): the window is alive, not a review, not
//      being restored, has a bound session of a forkable provider, is the
//      owner of that session's claim when its agent is live, and is in the
//      named workspace. It runs again after every await and right before the
//      spawn, pinned to the same session object, agent invocation, lifecycle
//      generation and session id ("changed" otherwise);
//   2. a short settle after the source's last hook signal (its transcript lags
//      a Stop by ~100ms; measured 72-115ms);
//   3. a live Claude source: its own PID map must still name the bound id
//      (identity-drift: an in-TUI /branch or /resume RV has not rebound yet).
//      An unreadable map (ps failure, a map from another process start) is not
//      evidence of a switch: the fork proceeds and logs it;
//   4. the source's transcript must still be on disk (a fork of a cleaned-up
//      session would only print "No conversation found" in the pane);
//   5. the pure build (buildAgentResumeLaunch with {fork}); a missing
//      model/effort read is retried once after 300ms (a mid-turn tail);
//   6. the folder: allowed and a directory (never a HOME fallback);
//   7. the spawn under a reserved terminal id (a spawn that fails after the
//      host registered the terminal is closed again, never left running
//      outside every workspace), then IN THE SAME CONTINUATION (no I/O turn
//      between the registration and these, and the helper claims the
//      descriptor only from a later turn) the fork's bind guard, its title
//      (numbered against the items as they are NOW, so two concurrent forks
//      of windows sharing a title never pick the same one) and its item.
// Never retried; one `[agent-fork]` log line per attempt.
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import {
  buildAgentResumeLaunch,
  normalizeAgentResume,
  trustedAgentTranscriptPath,
} from "./agent-resume.js";
import { createLogger } from "./src/server/core/logger.js";

// The `log` seam's default sink (src/server/core/logger.js); its lines keep
// their own `[agent-fork]` tag.
const agentsLog = createLogger("agents");

// Cursor has no CLI fork (its in-TUI /fork swaps the pane's own chat).
export const AGENT_FORK_PROVIDERS = Object.freeze(["claude", "codex"]);
export const AGENT_FORK_SETTLE_MS = 300;
export const AGENT_FORK_RETRY_MS = 300;
const MAX_COLS = 1000;
const MAX_ROWS = 1000;
const RETRIED_BUILD_CODES = new Set(["missing-model", "missing-effort", "codex-transcript-settings-unknown"]);

// The providers whose windows offer Fork, from the AGENT_FORK knob's value
// (server.js passes its agents.fork.enabled row as "1"/"0"). SCRIPTORIUM_AGENT_FORK=0 turns the feature
// off (the FE hides the button; the route refuses every provider).
export function agentForkProviders(value) {
  return value === "0" ? [] : [...AGENT_FORK_PROVIDERS];
}

// /api/config features.agentFork: "claude,codex", or "off".
export function agentForkFeature(providers) {
  return providers.length ? providers.join(",") : "off";
}

function clampDimension(value, min, max) {
  if (value == null) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false };
  return { ok: true, value: Math.min(max, Math.max(min, Math.round(value))) };
}

// The route's body: { workspaceId, cols?, rows? }. Unknown keys are ignored
// (a newer FE may send more). -> { ok, workspaceId, cols, rows } | { ok:false, error }.
export function parseForkRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Send { workspaceId } as JSON." };
  }
  const { workspaceId } = body;
  if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 200 || /[\0-\x1f\x7f]/.test(workspaceId)) {
    return { ok: false, error: "workspaceId is required." };
  }
  const cols = clampDimension(body.cols, 2, MAX_COLS);
  const rows = clampDimension(body.rows, 1, MAX_ROWS);
  if (!cols.ok || !rows.ok) return { ok: false, error: "cols and rows must be numbers." };
  return { ok: true, workspaceId, cols: cols.value, rows: rows.value };
}

const FORK_SUFFIX = /\s*\(fork(?: \d+)?\)$/;

// The fork's title stem: the source item's title (or its folder's name) with
// any " (fork)" / " (fork N)" it already carries removed.
export function forkTitleBase(itemTitle, cwd) {
  const own = typeof itemTitle === "string" ? itemTitle.trim().replace(FORK_SUFFIX, "").trim() : "";
  if (own) return own;
  const folder = typeof cwd === "string" && cwd ? path.basename(cwd) : "";
  return folder || "terminal";
}

// "<base> (fork)", then "<base> (fork 2)", … — the first one no item in the
// workspace already carries.
export function nextForkTitle(base, existingTitles = []) {
  const taken = new Set(existingTitles.filter((title) => typeof title === "string").map((title) => title.trim()));
  if (!taken.has(`${base} (fork)`)) return `${base} (fork)`;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} (fork ${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

const PROVIDER_NAMES = { claude: "Claude", codex: "Codex", cursor: "Cursor" };

// One sentence per refusal, naming the window.
export function forkRefusalMessage(result, label = "This window", { provider = null, detail = null } = {}) {
  const t = label || "This window";
  switch (result) {
    case "gone": return `${t} is no longer running.`;
    case "review": return `${t} is a review session; reviews can't be forked.`;
    case "restarting": return "Server is restarting. Try again in a moment.";
    case "restoring": return `${t} is still being restored. Try again in a moment.`;
    case "no-session":
      return detail === "transcript-missing"
        ? `${t}'s saved conversation is gone, so it can't be forked.`
        : `${t} has no agent conversation to fork yet. Send it one message, then fork.`;
    case "unsupported-provider":
      return provider === "cursor"
        ? "Cursor can't fork a chat from the command line."
        : `Fork is turned off for ${PROVIDER_NAMES[provider] || "this agent"}.`;
    case "not-owner": return `Another window owns ${t}'s conversation; fork that window instead.`;
    case "identity-drift": return `${t} switched conversations; fork it after its next turn.`;
    case "changed": return `${t} changed while forking. Try again.`;
    case "in-flight": return `${t} is already being forked.`;
    case "cwd-unavailable": return `${t}'s folder is unavailable or outside the allowed folders.`;
    case "source-not-in-workspace": return `${t} isn't in this workspace any more.`;
    case "unsupported-approval": return `Codex no longer accepts ${t}'s "untrusted" approval mode, so it can't be forked.`;
    case "spawn-failed": return `Couldn't start a terminal for ${t}'s fork.`;
    case "zsh-missing": return `Agent sessions run in zsh, and none is installed, so ${t} can't be forked. Install zsh, then restart the server.`;
    default:
      if (result === "blocked:missing-model" || result === "blocked:missing-effort") {
        return `Couldn't confirm ${t}'s current model. Send it one message, then fork.`;
      }
      if (typeof result === "string" && result.startsWith("blocked:")) {
        return `${t}'s conversation can't be forked right now (${result.slice("blocked:".length)}).`;
      }
      return `${t} can't be forked right now.`;
  }
}

// The envelope code of each refusal (4.5b): the result in snake_case, except
// zsh-missing, the code the Reviews launch answers for the same thing. Every
// "blocked:<build code>" is `blocked`; the body's result keeps which.
const FORK_REFUSAL_CODES = Object.freeze({
  gone: "gone", review: "review", restarting: "restarting", restoring: "restoring", "no-session": "no_session",
  "unsupported-provider": "unsupported_provider", "not-owner": "not_owner", "identity-drift": "identity_drift",
  changed: "changed", "in-flight": "in_flight", "cwd-unavailable": "cwd_unavailable",
  "source-not-in-workspace": "source_not_in_workspace", "unsupported-approval": "unsupported_approval",
  "spawn-failed": "spawn_failed", "zsh-missing": "zsh-missing",
});

export function forkRefusalCode(result) {
  return Object.hasOwn(FORK_REFUSAL_CODES, result) ? FORK_REFUSAL_CODES[result] : "blocked";
}

const sourceItem = (workspace, terminalId) =>
  workspace?.items?.find((item) => item?.type === "terminal" && item.ref?.terminalId === terminalId) || null;

// A spawn error that is about the folder (the strict launch cwd branch in
// terminal-host.js, the descriptor's own check) rather than the host. Only for
// an error raised before the terminal was registered; an fs error naming the
// launch directory (STATE_DIR) is the server's, not the folder's.
function isFolderError(error, launchDirectory) {
  const status = Number(error?.status);
  if (status === 400 || status === 403) return true;
  if (/checkout is unavailable|folder is unavailable/i.test(String(error?.message || ""))) return true;
  if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) return false;
  const at = typeof error.path === "string" ? path.resolve(error.path) : "";
  return !at || !(at === launchDirectory || at.startsWith(`${launchDirectory}${path.sep}`));
}

// Drop a fork's launch descriptor whose spawn failed (best effort; the
// prepare-time sweep removes anything this misses after an hour).
function removeLaunchFile(directory, terminalId) {
  try {
    fsSync.rmSync(path.join(directory, `${terminalId}.json`), { force: true });
  } catch {
    /* the sweep has it */
  }
}

export function createAgentFork({
  terminals,
  isReviewTerminal = () => false,
  isShuttingDown = () => false,
  providers = AGENT_FORK_PROVIDERS,
  workspaceStore,
  createTerminalSession,
  // Ends a terminal the host registered before its spawn failed.
  closeTerminalSession = async () => false,
  terminalSummary = (session) => ({ id: session.id }),
  assertPathAllowed,
  launchDirectory,
  // agent-recovery.js: the Codex thread row, Claude's PID-map identity, the
  // owner of a conversation's recovery claim.
  readCodexThreadState = () => null,
  currentClaudeIdentity = () => ({ state: "unreadable", detail: "unwired" }),
  agentResumeClaimOwner = () => null,
  // config.js AGENT_RESUME_ASSUME_YOLO (server.js): a source with an
  // unrecorded permission mode forks in bypass mode only when true, else in
  // ask mode (the same rule as recovery).
  resumeAssumeYolo = false,
  buildLaunch = buildAgentResumeLaunch,
  trustedTranscriptPath = trustedAgentTranscriptPath,
  isDirectory = (dir) => fsSync.statSync(dir).isDirectory(),
  newSessionId = randomUUID,
  newTerminalId = randomUUID,
  removeLaunch = removeLaunchFile,
  settleMs = AGENT_FORK_SETTLE_MS,
  retryMs = AGENT_FORK_RETRY_MS,
  now = Date.now,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => agentsLog.warn(line),
} = {}) {
  if (!path.isAbsolute(String(launchDirectory || ""))) throw new Error("agent-fork: launchDirectory must be absolute.");
  const inFlight = new Set();

  const refuse = (result, detail = null) => ({ status: 409, result, ...(detail ? { detail } : {}) });

  // The synchronous checks, before the first await, after every one and right
  // before the spawn. -> refusal | null.
  function gate(terminalId, workspaceId, pin = null) {
    const session = terminals.get(terminalId);
    if (!session || session.closed || session.exitedAt || session.hibernatedAt || !session.ptyProcess) {
      return refuse("gone");
    }
    if (pin && session !== pin.session) return refuse("gone");
    if (isReviewTerminal(session)) return refuse("review");
    if (isShuttingDown()) return { status: 503, result: "restarting" };
    if (session.agentBootReconcilePromise || ["launching", "waiting"].includes(session.agentRecoveryState)) {
      return refuse("restoring");
    }
    const spec = normalizeAgentResume(session.agentResume);
    if (!spec?.sessionId) return refuse("no-session");
    if (!providers.includes(spec.provider)) return refuse("unsupported-provider", spec.provider);
    // A live agent whose conversation another window holds the claim on: this
    // window's bound id is the doubtful one (a failed bind, a stale restore).
    if (spec.foregroundActive) {
      const owner = agentResumeClaimOwner(spec);
      if (owner && owner !== session.id) return refuse("not-owner");
    }
    if (!sourceItem(workspaceStore?.get(workspaceId), session.id)) return refuse("source-not-in-workspace");
    if (
      pin &&
      (session.aiSession !== pin.aiSession ||
        session.agentLifecycleGeneration !== pin.generation ||
        spec.provider !== pin.provider ||
        spec.sessionId !== pin.sessionId)
    ) {
      return refuse("changed");
    }
    return null;
  }

  async function attempt(terminalId, request) {
    const { workspaceId } = request;
    const first = gate(terminalId, workspaceId);
    if (first) return first;
    const session = terminals.get(terminalId);
    const durable = normalizeAgentResume(session.agentResume);
    const provider = durable.provider;
    const pin = {
      session,
      aiSession: session.aiSession,
      generation: session.agentLifecycleGeneration,
      provider,
      sessionId: durable.sessionId,
    };
    const live = durable.foregroundActive;

    // The transcript lags the hook that ended a step by ~100ms: let a click
    // right on a Stop see that step.
    const signalAt = Number(session.aiSignalAt);
    if (live && Number.isFinite(signalAt)) {
      const wait = settleMs - (now() - signalAt);
      if (wait > 0) {
        await delay(wait);
        const afterSettle = gate(terminalId, workspaceId, pin);
        if (afterSettle) return afterSettle;
      }
    }

    if (live && provider === "claude") {
      let identity;
      try {
        identity = currentClaudeIdentity(session);
      } catch (error) {
        identity = { state: "unreadable", detail: String(error?.message || error).slice(0, 60) };
      }
      if (identity?.state === "mismatch" || identity?.state === "other-provider") {
        return refuse("identity-drift", identity.state);
      }
      if (identity?.state === "unreadable") {
        log(`[agent-fork] ${terminalId.slice(0, 8)} identity unverified (${identity.detail || "unknown"}); forking the bound session`);
      }
    }

    if (!trustedTranscriptPath(durable)) return refuse("no-session", "transcript-missing");

    const forkSessionId = provider === "claude" ? newSessionId() : null;
    const build = () => buildLaunch(
      { ...session.agentResume, foregroundActive: true },
      {
        codexThreadState: provider === "codex" ? readCodexThreadState(durable.sessionId) : null,
        fork: provider === "claude" ? { sessionId: forkSessionId } : {},
        assumeYolo: resumeAssumeYolo,
      },
    );
    let launch = build();
    if (!launch.ok && RETRIED_BUILD_CODES.has(launch.errorCode)) {
      // A mid-turn read may land between a record's hook and its flush.
      await delay(retryMs);
      const afterRetryWait = gate(terminalId, workspaceId, pin);
      if (afterRetryWait) return afterRetryWait;
      launch = build();
    }
    if (!launch.ok) {
      if (launch.errorCode === "unsupported-approval") return refuse("unsupported-approval");
      if (launch.errorCode === "fork-unsupported") return refuse("unsupported-provider", provider);
      return refuse(`blocked:${launch.errorCode || "unknown"}`);
    }
    if (provider === "claude" && launch.forkSessionId !== forkSessionId) return refuse("blocked:fork-invalid-id");

    let cwd;
    try {
      cwd = assertPathAllowed(launch.cwd || session.cwd);
      if (!isDirectory(cwd)) throw new Error("not a directory");
    } catch {
      return refuse("cwd-unavailable");
    }

    const workspace = workspaceStore.get(workspaceId);
    const base = forkTitleBase(sourceItem(workspace, session.id)?.title, launch.cwd || session.cwd);

    const beforeSpawn = gate(terminalId, workspaceId, pin);
    if (beforeSpawn) return beforeSpawn;
    // Reserved, so a spawn that throws AFTER the host registered the terminal
    // (the descriptor's ready write, its deadline) can be found and closed.
    const forkId = newTerminalId();
    let fork;
    try {
      fork = await createTerminalSession({
        id: forkId,
        cwd,
        cols: request.cols,
        rows: request.rows,
        initialAgentLaunch: {
          kind: "fork",
          directory: launchDirectory,
          provider,
          argv: launch.argv,
          sourceSessionId: durable.sessionId,
        },
      });
    } catch (error) {
      const registered = terminals.has(forkId);
      if (registered) {
        // Its shell would wait out the uncommitted launch and sit at a prompt
        // in a terminal no workspace lists, surviving restarts.
        try {
          await closeTerminalSession(forkId);
        } catch (closeError) {
          log(`[agent-fork] ${forkId.slice(0, 8)}: closing the failed fork's terminal failed: ${closeError?.message || closeError}`);
        }
      }
      removeLaunch(launchDirectory, forkId);
      if (isShuttingDown() || Number(error?.status) === 503) return { status: 503, result: "restarting" };
      if (!registered && error?.code === "zsh-missing") return refuse("zsh-missing");
      if (!registered && isFolderError(error, launchDirectory)) {
        return refuse("cwd-unavailable", String(error?.message || "").slice(0, 80));
      }
      return { status: 500, result: "spawn-failed", detail: String(error?.message || error).slice(0, 120) };
    }

    // Same continuation as the registration: the guard is in place before any
    // hook of the fork can arrive, and the item before the 201.
    fork.agentForkGuard = {
      provider,
      sourceSessionId: durable.sessionId,
      // Claude reports the pre-minted id from its first hook on (another id
      // binds first only when the pane's root Claude itself runs it: an
      // in-TUI /clear or /resume before the first turn); Codex mints its own
      // (any id but the source's binds).
      expectSessionId: forkSessionId,
      bound: false,
    };
    // Numbered against the items as they are now, in the same synchronous
    // run as the addItem: a concurrent fork of another window with the same
    // title stem may have attached its item during this spawn, and numbering
    // against the read before it would repeat that title.
    const current = workspaceStore.get(workspaceId);
    const title = nextForkTitle(base, ((current || workspace)?.items || []).map((item) => item?.title));
    try {
      const attached = current
        ? workspaceStore.addItem(workspaceId, { type: "terminal", ref: { terminalId: fork.id }, title })
        : null;
      if (!attached) log(`[agent-fork] ${fork.id.slice(0, 8)}: workspace ${workspaceId} is gone; the fork is not attached`);
    } catch (error) {
      log(`[agent-fork] ${fork.id.slice(0, 8)}: workspace item not attached: ${error?.message || error}`);
    }
    return {
      status: 201,
      result: "forked",
      fork,
      provider,
      title,
      assumedPermission: Boolean(launch.assumedPermission),
    };
  }

  // -> { status, body }, a refusal in the envelope {ok: false, code, result,
  // error}. The route has already answered 415/400/404.
  async function forkTerminal(terminalId, request) {
    const session = terminals.get(terminalId);
    const workspace = workspaceStore?.get(request.workspaceId);
    const itemTitle = sourceItem(workspace, terminalId)?.title;
    const label = (typeof itemTitle === "string" && itemTitle.trim()) || (session?.cwd ? path.basename(session.cwd) : "") || "This window";
    const provider = normalizeAgentResume(session?.agentResume)?.provider || null;
    let outcome;
    if (inFlight.has(terminalId)) {
      outcome = refuse("in-flight");
    } else {
      inFlight.add(terminalId);
      try {
        outcome = await attempt(terminalId, request);
      } catch (error) {
        outcome = { status: 500, result: "spawn-failed", detail: String(error?.message || error).slice(0, 120) };
      } finally {
        inFlight.delete(terminalId);
      }
    }
    log(
      `[agent-fork] src=${terminalId.slice(0, 8)} dst=${outcome.fork ? outcome.fork.id.slice(0, 8) : "-"} ` +
        `provider=${provider || "-"} result=${outcome.result}${outcome.detail ? ` (${outcome.detail})` : ""} ` +
        `assumed=${outcome.assumedPermission === true}`,
    );
    if (outcome.status === 201) {
      return {
        status: 201,
        body: {
          ok: true,
          terminal: terminalSummary(outcome.fork),
          provider: outcome.provider,
          title: outcome.title,
          assumedPermission: outcome.assumedPermission,
        },
      };
    }
    return {
      status: outcome.status,
      body: {
        ok: false,
        code: forkRefusalCode(outcome.result),
        result: outcome.result,
        error: forkRefusalMessage(outcome.result, label, {
          provider: outcome.result === "unsupported-provider" ? outcome.detail || provider : provider,
          detail: outcome.detail,
        }),
      },
    };
  }

  return { forkTerminal, gate };
}
