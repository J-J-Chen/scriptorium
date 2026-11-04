// @ts-check
// Pure process-tree classification for terminal-hosted interactive agents.
//
// A provider root remains the resumable conversation while it runs nested
// tools (including another provider CLI). A tree qualifies as live only when
// some process below that root owns the tty foreground process group; an idle
// shell's background agent must never be promoted.
import path from "node:path";
import { agentKindFromExecutable } from "./agent-activity-lib.js";
import { defaultPlatform, isNoTty } from "./platform.js";

const CLAUDE_PID_MAP_PROCESS_START_TOLERANCE_MS = 2000;

// The single ps column contract shared by every process-tree scan (the psTree*
// parsers below encode the same column order). Defined once so its callers
// (listProcessTree below; agent-recovery.js processTreeSnapshot,
// scheduleAgentResumeBootstrap and rederiveRestoredAgentSessions;
// agent-activity.js scanForRunningAgentProcess) can't drift from the parser's
// expectations.
export const PS_TREE_ARGS = ["-axo", "pid=,ppid=,pgid=,tpgid=,tty=,command="];

// Async full-process-tree snapshot. `execFile` (child_process.execFile's
// signature) defaults to the platform adapter's exec, resolved at call time
// (platform.js: caps-resolved ps with C number and date formatting, counted);
// a probe may still inject its own. The 8MB buffer matches the historical
// execFileSync callers.
// Consumed off the hot path only: the Reviews projection's shared ps memo
// (server.js refreshReviewProcessTree; GETs schedule it, /signal never awaits it).
// Converting the hot Stop-hook path to this async ps was reverted because the
// mid-handler `await` broke the /signal route's atomicity w.r.t. the pty-output
// activity machine (a setTerminalActivity macrotask
// interleaved during the await and clobbered the pending-done). currentClaudeProviderStatus
// stays a sync ps (agent-recovery.js processTreeSnapshot, the platform's psSync) until
// that handler is restructured so its one ps await runs before
// any session-activity mutation (the "proper async fix" — deferred). Keeps the ps column
// contract in one place for that work.
export function listProcessTree({ execFile = defaultPlatform().exec, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("ps", PS_TREE_ARGS, { encoding: "utf8", maxBuffer }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export function claudePidMapMatchesProcessStart(record, processStartText) {
  const processStart = Date.parse(processStartText);
  if (!Number.isFinite(processStart)) return false;

  const hasStartedAt =
    record != null &&
    Object.prototype.hasOwnProperty.call(record, "startedAt");
  if (hasStartedAt) {
    if (
      typeof record.startedAt !== "number" ||
      !Number.isFinite(record.startedAt)
    ) {
      return false;
    }
    // Claude writes `startedAt` when its PID map is registered, after async
    // application initialization. It is not the OS process-birth timestamp and
    // may legitimately differ after startup load or a wall-clock correction.
    // Its shape is still checked above, but `procStart` below owns identity.
  }

  if (typeof record?.procStart !== "string" || !record.procStart.trim()) {
    // A map whose async `ps` lookup omitted the actual process-start field
    // cannot prove that a recycled PID is still the process which wrote it.
    return false;
  }

  // `procStart` is the process-birth proof. Current Claude writes an unlabeled
  // UTC wall clock; older releases may have written local time, so accept
  // either interpretation while retaining second-level `ps` precision.
  const mappedStarts = [
    Date.parse(record.procStart),
    Date.parse(`${record.procStart} UTC`),
  ];
  return mappedStarts.some(
    (mappedStart) =>
      Number.isFinite(mappedStart) &&
      Math.abs(mappedStart - processStart) <=
        CLAUDE_PID_MAP_PROCESS_START_TOLERANCE_MS,
  );
}

function providerForCommand(command) {
  const words = command.trim().split(/\s+/);
  const executable = path.basename(words[0] || "");
  const script = path.basename(words[1] || "");
  const provider =
    agentKindFromExecutable(executable) ||
    (/^node(?:js)?(?:-\d+(?:\.\d+)*)?$/.test(executable)
      ? agentKindFromExecutable(script)
      : null);
  return provider && !/codex-code-mode-host/.test(command)
    ? provider
    : null;
}

export function psTreeAgentDetails(psOutput, socketPaths) {
  const childrenByPid = new Map();
  const hostPidsBySocket = new Map();
  for (const line of String(psOutput || "").split("\n")) {
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/,
    );
    if (!match) continue;
    const [, pid, ppid, pgid, tpgid, tty, command] = match;
    const process = {
      pid,
      pgid: Number(pgid),
      tpgid: Number(tpgid),
      tty,
      command,
    };
    if (!childrenByPid.has(ppid)) childrenByPid.set(ppid, []);
    childrenByPid.get(ppid).push(process);
    const socketPath = socketPaths.find((candidate) =>
      command.includes(candidate),
    );
    if (socketPath) {
      if (!hostPidsBySocket.has(socketPath)) {
        hostPidsBySocket.set(socketPath, []);
      }
      hostPidsBySocket.get(socketPath).push(pid);
    }
  }

  const details = new Map();
  for (const [socketPath, pids] of hostPidsBySocket) {
    const stack = pids.flatMap((pid) =>
      (childrenByPid.get(pid) || []).map((process) => ({
        process,
        depth: 1,
        rootProvider: null,
      })),
    );
    const foregroundGroups = new Set();
    while (stack.length) {
      const { process, depth, rootProvider } = stack.pop();
      const { pid, command, pgid, tpgid, tty } = process;
      const provider = providerForCommand(command);
      // No controlling tty ("??" macOS, "?" Linux): a background provider.
      const isProvider = provider && !isNoTty(tty);
      const providerRoot =
        rootProvider ||
        (isProvider
          ? {
              provider,
              pid: Number(pid),
              command,
              depth,
              members: [],
            }
          : null);
      if (isProvider && providerRoot) {
        providerRoot.members.push({
          provider,
          pid: Number(pid),
          command,
        });
      }
      if (
        providerRoot &&
        !isNoTty(tty) &&
        tpgid > 0 &&
        pgid === tpgid
      ) {
        foregroundGroups.add(providerRoot);
      }
      for (const child of childrenByPid.get(pid) || []) {
        stack.push({
          process: child,
          depth: depth + 1,
          rootProvider: providerRoot,
        });
      }
    }

    const groups = [...foregroundGroups].sort(
      (a, b) => a.depth - b.depth || a.pid - b.pid,
    );
    const root = groups[0];
    if (!root) continue;
    let selected = root;
    if (root.provider === "codex") {
      const native = root.members.find(
        (candidate) =>
          candidate.provider === "codex" &&
          /\/vendor\/.+\/bin\/codex(?:\s|$)/.test(candidate.command),
      );
      if (native) selected = native;
    }
    details.set(socketPath, {
      provider: root.provider,
      pid: selected.pid,
      command: root.command,
    });
  }
  return details;
}

export function psTreeHasAgent(psOutput, socketPaths) {
  return psTreeAgentDetails(psOutput, socketPaths).size > 0;
}

// Idle hibernation's process verdict (src/server/terminals/hibernation.js,
// phase 5 increment 5.22) over one PS_TREE_ARGS sample: may this terminal's
// daemon end without ending anything but its shell, or a resumable agent and
// that agent's own tree? `socketPaths` are the daemon's socket forms (its argv
// names one); `provider` is the agent the session's resume spec says holds the
// foreground (null: none). Ending the daemon SIGHUPs the shell's whole session,
// so any other descendant (a foreground job, `cmd &`, `nohup`, a backgrounded
// dev server, a prompt helper) is a no, and so is a process outside the
// daemon's tree that still holds the shell's tty or the agent's (a double fork
// or setsid'd `( cmd & )` re-parented to launchd): ending the daemon would cut
// its terminal (EIO). Returns {ok, kind, provider?, detail?}:
//   ok    shell (only the shell; it owns the tty foreground) | agent (exactly
//         one foreground child whose chain of single-child wrappers, shims or
//         the session runner, reaches a tty provider root equal to `provider`,
//         with nothing under that root but the agent's own processes: see
//         agentForeignProcess)
//   no    no-host (not exactly one daemon names a socket) | host-children (the
//         daemon has more than its one tty child) | job (a background or
//         foreground child that is no agent, anything under the agent that is
//         not its own, or one tty holder outside the tree) | jobs (two or more
//         children or tty holders outside the tree) |
//         not-resumable (an agent runs that no resume spec names) |
//         state-mismatch (the spec and ps disagree)
export function psTreeHibernationVerdict(psOutput, socketPaths, options = {}) {
  const { rows, children } = psRowsByParent(psOutput);
  const forms = (socketPaths || []).filter((form) => typeof form === "string" && form);
  const named = rows.filter((row) => forms.some((form) => row.command.includes(form)));
  const namedPids = new Set(named.map((row) => row.pid));
  const hosts = named.filter((row) => !namedPids.has(row.ppid));
  if (hosts.length !== 1) return { ok: false, kind: "no-host", detail: `${hosts.length} daemons` };
  const hostChildren = children.get(hosts[0].pid) || [];
  if (hostChildren.length !== 1 || isNoTty(hostChildren[0].tty)) {
    return { ok: false, kind: "host-children", detail: `${hostChildren.length} children` };
  }
  const shell = hostChildren[0];
  const verdict = shellTreeVerdict(shell, children, options);
  if (!verdict.ok) return verdict;
  const agentTty = verdict.kind === "agent" ? rows.find((row) => row.pid === verdict.pid)?.tty : null;
  const outside = ttyHoldersOutside(rows, children, hosts[0], [shell.tty, agentTty]);
  if (!outside.length) return verdict;
  return {
    ok: false,
    kind: outside.length > 1 ? "jobs" : "job",
    ...(verdict.provider ? { provider: verdict.provider } : {}),
    detail: outside.slice(0, 3).map(shortCommand).join("; "),
  };
}

// The rows outside the daemon's whole tree whose tty is one of `ttys` (never a
// no-tty "??"): a job re-parented off the tree that ending the daemon would
// still cut off.
function ttyHoldersOutside(rows, children, host, ttys) {
  const held = new Set(ttys.filter((tty) => tty && !isNoTty(tty)));
  if (!held.size) return [];
  const tree = new Set([host.pid]);
  const queue = [host.pid];
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (tree.has(child.pid)) continue;
      tree.add(child.pid);
      queue.push(child.pid);
    }
  }
  return rows.filter((row) => !tree.has(row.pid) && held.has(row.tty));
}

// The verdict over the shell's own tree (psTreeHibernationVerdict's).
function shellTreeVerdict(shell, children, { provider = null, maxWrapperDepth = 4 } = {}) {
  const jobs = children.get(shell.pid) || [];
  if (jobs.length === 0) {
    if (!ownsTty(shell)) return { ok: false, kind: "job", detail: "the shell does not own its terminal" };
    return provider
      ? { ok: false, kind: "state-mismatch", detail: `no ${provider} runs` }
      : { ok: true, kind: "shell" };
  }
  if (jobs.length > 1) return { ok: false, kind: "jobs", detail: jobs.map(shortCommand).join("; ") };
  if (!ownsTty(jobs[0])) return { ok: false, kind: "job", detail: shortCommand(jobs[0]) };
  return agentChainVerdict(jobs[0], children, { provider, maxWrapperDepth });
}

// One ps sample's rows ({pid, ppid, pgid, tpgid, tty, command}) and children
// by parent pid.
function psRowsByParent(psOutput) {
  const rows = [];
  const children = new Map();
  for (const line of String(psOutput || "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    const row = {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      tpgid: Number(match[4]),
      tty: match[5],
      command: match[6],
    };
    rows.push(row);
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  return { rows, children };
}

// A process in its tty's foreground group.
function ownsTty(row) {
  return row.tpgid > 0 && row.pgid === row.tpgid && !isNoTty(row.tty);
}

function shortCommand(row) {
  return row.command.trim().slice(0, 80);
}

// The shell's one foreground job: through single-child wrappers (shims, the
// session runner) to a tty provider root equal to `provider`, with nothing
// under it but the agent's own processes.
function agentChainVerdict(job, children, { provider, maxWrapperDepth }) {
  let node = job;
  for (let depth = 0; ; depth += 1) {
    const found = providerForCommand(node.command);
    if (found && !isNoTty(node.tty)) {
      if (!provider) return { ok: false, kind: "not-resumable", provider: found, detail: shortCommand(node) };
      if (found !== provider) return { ok: false, kind: "state-mismatch", provider: found, detail: `${found} runs, not ${provider}` };
      const foreign = agentForeignProcess(node, found, children);
      if (foreign) return { ok: false, kind: "job", provider: found, detail: shortCommand(foreign) };
      return { ok: true, kind: "agent", provider: found, pid: node.pid };
    }
    const below = children.get(node.pid) || [];
    if (below.length !== 1 || depth >= maxWrapperDepth) return { ok: false, kind: "job", detail: shortCommand(job) };
    node = below[0];
  }
}

// The agent's own processes, which a hibernation may end with it: the provider
// root; a process of the same provider on its tty (Codex's native binary under
// its node wrapper) and Codex's code-mode host (codex-code-mode-host), both
// walked like the root; and its MCP servers, a child on the agent's tty whose
// command names MCP (`mcp`, `modelcontextprotocol`), each with its whole
// subtree (npx's node, the browser a server launched). Anything else under the
// agent is not its own and keeps the terminal: a Claude Code Bash command (no
// controlling tty, a run_in_background dev server among them), a Codex
// background terminal (a pty of its own), a language server or any other
// helper on the agent's tty, an MCP server whose command does not name MCP.
// The first such process, or null.
const MCP_SERVER_COMMAND = /\bmcp|mcp\b|modelcontextprotocol/i;
const CODEX_HELPER_COMMAND = /(?:^|\/)codex-code-mode-host(?:\s|$)/;
function agentForeignProcess(root, provider, children) {
  const queue = [root];
  while (queue.length) {
    const agent = queue.shift();
    for (const child of children.get(agent.pid) || []) {
      if (isNoTty(child.tty) || child.tty !== root.tty) return child;
      if (providerForCommand(child.command) === provider || (provider === "codex" && CODEX_HELPER_COMMAND.test(child.command))) {
        queue.push(child);
      } else if (!MCP_SERVER_COMMAND.test(child.command)) return child;
    }
  }
  return null;
}
