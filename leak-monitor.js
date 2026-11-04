// leak-monitor.js — process-leak hygiene, born from the 2026-07-06 battery
// incident: four `yes` processes a request-run agent left behind burned 99%
// CPU each for five days, and ~240 ptyhost daemons stranded by probe harness
// teardowns exhausted the ~511-pty system table (breaking every new terminal
// spawn) while holding ~9GB of RSS.
//
// Two halves, both keyed on signals that need no tuning to be safe:
//  - createLeakMonitor: a periodic sweep for the live server. Leaked daemons
//    are deterministic: a ptyhost whose state dir (its --transcript's, else
//    its --sock's) is not the live one and has no server attached (lsof: no
//    client on any of its hosts' sockets) belongs to a server that is gone.
//    The card's Clean up button (cleanLeakedDaemons) kills only PROBE RESIDUE
//    among them: hosts
//    (ptyhost daemons and the same dir's dtach masters) in an `rv-` dir under
//    a temp root, orphaned at two sightings ≥orphanProofMs apart (the earlier
//    of the last sweep and the click; the click waits if needed), with the
//    same command at every look. A stopped dev/worktree/live server's dir
//    (.dev-state, .logs) looks just as orphaned but holds someone's sessions,
//    so it is carded with advice and never killed; a running server's
//    terminals are never touched. SIGTERM, then SIGKILL after termGraceMs
//    only for a host ps re-verifies unchanged. Runaway orphans are conservative
//    (orphaned to launchd, or on Linux to init or a subreaper, AND tty-less
//    AND not an .app bundle AND ≥cpuThreshold% CPU on `cardStreak` CONSECUTIVE
//    sweeps). Findings become `system` cards
//    via the notification store — watchdog pill + in-app toast, never OS push
//    — and clear when the condition goes away. A confirmed runaway that
//    describeCwd classifies as a benign macOS system daemon (mediaanalysisd,
//    Docker's VM, …) is DELIBERATELY not carded: it isn't report-viewer's and
//    killing it only makes launchd respawn it, so it's out of scope — only OUR
//    runaways (workspace/request/ptyhost/unclassified) surface. The monitor
//    AUTO-KILLS only
//    the obviously-wrong tier: ≥killCpuThreshold% on every one of those
//    sweeps AND provably our own residue (cwd rooted in the request-worktrees
//    dir or the temp dir) AND never anything matching claude/codex/cursor-agent/
//    agent/ptyhost/server.js. Everything else is notify-only.
//  - sweepStrayProcesses: the request-runner's teardown net. The agent's
//    background Bash jobs run in their own process groups, so killing (or
//    outliving) the agent merely ORPHANS them; cwd under the run's worktree
//    is the one join key that survives the agent's death.
//
// Pure parsers/classifiers are exported for probes; side effects (ps/lsof/
// kill/store) are injected. Import-light on purpose: node stdlib, the
// platform adapter (platform.js, whose own graph is stdlib-only modules) and
// the import-free lifecycle registry's intervalEvery only.

import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultPlatform, isNoTty } from "./platform.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

// ps and lsof spawn through the platform adapter (defaultPlatform(), read at
// call time: server.js installs the boot's after every import has evaluated),
// whose locale rule pins ps's number and date formatting to C (under a
// comma-decimal locale pcpu prints "99,1") while keeping the server's
// LC_CTYPE, so a non-ASCII path in a command or an lsof name prints raw, not
// escaped. No call here passes an env of its own: the adapter's rule decides
// (before the adapter an explicit LC_ALL=C did, which escaped those paths).
const PS_ARGS = ["-xww", "-o", "pid=,ppid=,pgid=,pcpu=,etime=,tty=,command="];
// Auto-kill must NEVER touch the app's own infrastructure or a working agent,
// no matter what the CPU numbers say (same command shapes as the server's
// psTreeHasAgent, including Cursor's `agent` / `cursor-agent`). These stay notify-only.
const NEVER_AUTO_KILL = /ptyhost\.js|server\.js|(?:^|[/\s])(?:claude|codex|cursor-agent-sea|cursor-agent|agent)(?:\s|$)/;

function defaultListProcesses() {
  return new Promise((resolve, reject) => {
    defaultPlatform().exec(
      "ps",
      PS_ARGS,
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

// The three lsof scans below have no /proc fallback, so on Linux they need
// lsof (often not installed). Without it each fails closed: a cwd lookup finds
// nothing (no auto-kill, no card enrichment, a stray sweep kills nothing) and
// the socket scan rejects (no leaked-daemon kill; that card only fail-open
// after 3 failed sweeps).
//
// lsof exits non-zero whenever ANY process is unreadable, while still printing
// everything it could read — so stdout is the answer regardless of exit code.
function defaultListCwds() {
  return new Promise((resolve) => {
    const uid = String(typeof process.getuid === "function" ? process.getuid() : 0);
    defaultPlatform().exec(
      "lsof",
      ["-a", "-u", uid, "-d", "cwd", "-F", "pn"],
      { maxBuffer: 16 * 1024 * 1024 },
      (_error, stdout) => resolve(parseLsofCwd(stdout || "")),
    );
  });
}

// Targeted cwd lookup for a handful of pids (the auto-kill provenance check).
function defaultListCwdsForPids(pids) {
  if (!pids.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    defaultPlatform().exec(
      "lsof",
      ["-a", "-p", pids.join(","), "-d", "cwd", "-F", "pn"],
      { maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(parseLsofCwd(stdout || "")),
    );
  });
}

// The unix sockets of a handful of pids (the leaked-daemon attachment check).
// lsof exits 1 when a listed pid is gone while still printing the rest, so
// that answer stands. A killed (timed-out) lsof is a failed scan even with
// partial output: a host cut from it would read "missing", which must never
// let the rest of its dir look dead.
function defaultListUnixSockets(pids) {
  if (!pids.length) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    defaultPlatform().exec(
      "lsof",
      ["-nP", "-a", "-p", pids.join(","), "-U", "-F", "pn"],
      { maxBuffer: 4 * 1024 * 1024, timeout: 10000 },
      (error, stdout) => {
        if (error && (error.killed || error.signal || !stdout)) reject(error);
        else resolve(stdout || "");
      },
    );
  });
}

function realpathSafe(p) {
  try {
    return fsSync.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

// ps etime is "[[dd-]hh:]mm:ss".
export function parseEtimeSeconds(etime) {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(String(etime).trim());
  if (!m) return 0;
  const [, dd, hh, mm, ss] = m;
  return (Number(dd) || 0) * 86400 + (Number(hh) || 0) * 3600 + Number(mm) * 60 + Number(ss);
}

// Parse `ps -o pid=,ppid=,pgid=,pcpu=,etime=,tty=,command=` output. The pcpu
// group tolerates a comma decimal as a second line of defense behind the
// adapter's C number locale.
export function parsePsList(output) {
  const procs = [];
  for (const line of String(output).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    procs.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      pcpu: Number(m[4].replace(",", ".")),
      etimeSec: parseEtimeSeconds(m[5]),
      tty: m[6],
      command: m[7],
    });
  }
  return procs;
}

// A controlling terminal means an interactive session (the user's live shells,
// their foreground vim/claude) — never a headless leak. ps prints "??" (macOS),
// "?" (Linux) or "-" for tty-less processes (platform.js isNoTty); everything
// else is protected.
function hasControllingTty(proc) {
  return !isNoTty(proc.tty);
}

// The adapter's orphan rule, read at call time: ppid 1, or on Linux a
// subreaper (the user's `systemd --user`) an orphan of ours reparents to.
function defaultIsOrphan(ppid) {
  return defaultPlatform().processes.isOrphan(ppid);
}

// Every report-viewer terminal host outside the live state dir, tagged with its
// state dir: ptyhost daemons by `--transcript <dir>/transcripts/x.log` first,
// then by `--sock <dir>/ptyhost/x.sock`, and dtach masters by `dtach -A
// <dir>/dtach/x.sock`. A long state dir names its daemons' sockets through a
// /tmp alias (`--sock /tmp/ptysock-<uid>-<hash>/ptyhost/x.sock`, config.js
// ptyhostSockDir), so only the transcript names its real dir; the sockPath
// stays the argv's --sock, the name lsof reports for the socket. No age gate
// here: the planner needs a dir's young hosts too, to tell a live harness from
// a dead one.
export function classifyForeignTerminalHosts(procs, { liveStateDir }) {
  const live = path.resolve(liveStateDir) + path.sep;
  const hosts = [];
  for (const p of procs) {
    // Live-vs-foreign is decided by CONTAINMENT of the live dir in the argv,
    // not by the \S+ capture — a state dir containing a space would truncate
    // the capture and mis-flag every LIVE daemon as leaked. A truncated
    // capture never matches its socket's lsof name, so the planner treats
    // such a host as unknown and never signals it.
    if (p.command.includes(live)) continue;
    const isDaemon = p.command.includes("ptyhost.js");
    const kind = isDaemon ? "ptyhost" : "dtach";
    const sock = isDaemon
      ? /--sock\s+(\S+)/.exec(p.command)
      : /(?:^|\/)dtach\s+-[An]\s+(\S+)/.exec(p.command);
    if (!sock) continue;
    const transcript = isDaemon ? /--transcript\s+(\S+)/.exec(p.command) : null;
    const dir =
      (transcript && /^(.+)\/transcripts\/[^/]+$/.exec(transcript[1])) ||
      (isDaemon ? /^(.+)\/ptyhost\/[^/]+$/ : /^(.+)\/dtach\/[^/]+$/).exec(sock[1]);
    if (!dir) continue;
    hosts.push({ ...p, kind, sockPath: sock[1], stateDir: dir[1] });
  }
  return hosts;
}

// Parse `lsof -U -F pn` output into pid -> the names of its unix sockets.
export function parseLsofUnixSockets(output) {
  const byPid = new Map();
  for (const { pid, cwd: name } of parseLsofCwd(output)) {
    if (!byPid.has(pid)) byPid.set(pid, []);
    byPid.get(pid).push(name);
  }
  return byPid;
}

// On macOS a listening unix socket AND every connection it accepted carry the
// bound path as their lsof name, so the daemon's own socket path appearing once
// means no client is attached and twice or more means one is. A host lsof did
// not report at all is "missing" (exited between scans, or unreadable).
function hostAttachment(host, socketsByPid) {
  const names = socketsByPid?.get(host.pid);
  if (!names) return "missing";
  const count = names.filter((name) => name === host.sockPath).length;
  if (count === 0) return "unknown";
  return count === 1 ? "orphaned" : "attached";
}

// Probe-harness residue: a state dir under a temp root with an `rv-…` path
// component below it (every harness mkdtemps `<tmp>/rv-<name>-XXXXXX`). Only
// such dirs are ever killable. "No server attached" alone is not enough: the
// live server's own .logs looks exactly like that while it is stopped (seen
// from a second instance with the sweep on), and so does a dev.sh server's
// .dev-state between Ctrl-C and its next boot, which re-adopts its daemons.
export function isProbeResidueDir(dir, tempRoots) {
  for (const root of tempRoots) {
    if (!dir.startsWith(root + path.sep)) continue;
    if (dir.slice(root.length + 1).split(path.sep).some((part) => part.startsWith("rv-"))) {
      return true;
    }
  }
  return false;
}

// A leak is a host whose SERVER is gone, not merely one outside the live dir:
// a running dev.sh / worktree / probe server keeps a link to every ptyhost
// daemon and a capture client on every dtach master, so ANY attached host
// proves its state dir alive. Only dirs holding a ptyhost daemon count (that
// proves the dir is report-viewer state; a bare dtach master may be the
// user's own).
//  - leaked:   aged ptyhost daemons in dirs not proven alive — the card. Fail
//              open: unknown/missing hosts still count (notifying is harmless).
//              Each carries `cleanable` = its dir is probe residue.
//  - killable: aged, ORPHANED hosts (ptyhost and dtach) in cleanable dirs that
//              are neither alive nor uncertain. Fail closed: nothing unproven.
export function planLeakedDaemonCleanup({
  hosts,
  socketsByPid,
  minAgeSec,
  cleanableDir = () => false,
}) {
  const byDir = new Map();
  for (const host of hosts) {
    if (!byDir.has(host.stateDir)) byDir.set(host.stateDir, []);
    byDir.get(host.stateDir).push({ ...host, attachment: hostAttachment(host, socketsByPid) });
  }
  const leaked = [];
  const killable = [];
  const liveDirs = [];
  for (const [dir, list] of byDir) {
    if (!list.some((h) => h.kind === "ptyhost")) continue;
    if (list.some((h) => h.attachment === "attached")) {
      liveDirs.push(dir);
      continue;
    }
    const cleanable = cleanableDir(dir);
    const uncertain = list.some((h) => h.attachment === "unknown");
    for (const h of list) {
      if (h.etimeSec < minAgeSec) continue;
      if (h.kind === "ptyhost") leaked.push({ ...h, cleanable });
      if (cleanable && !uncertain && h.attachment === "orphaned") killable.push(h);
    }
  }
  return { leaked, killable, liveDirs };
}

// Runaway CANDIDATE = burning ≥cpuThreshold% CPU with the shape of OUR leak
// class: ppid 1 (or on Linux a subreaper; `isOrphan`) alone is NOT an orphan
// signal. On macOS launchd is the normal parent of every GUI app and
// LaunchAgent (on Linux the user's systemd manager is of every user service),
// and live ptyhost daemons reparent to it on every server restart — so
// candidates must ALSO be tty-less (interactive foreground work is legit) and
// not an app bundle (Chrome/Zoom/Slack doing real work must never card).
// Streak/confirmation/kill decisions live in the monitor, which tracks
// candidates across sweeps.
export function classifyRunawayCandidates(
  procs,
  { cpuThreshold = 75, selfPid = 0, isOrphan = defaultIsOrphan } = {},
) {
  return procs.filter(
    (p) =>
      isOrphan(p.ppid) &&
      p.pid !== selfPid &&
      !hasControllingTty(p) &&
      p.pcpu >= cpuThreshold &&
      !/\.app\/Contents\//.test(p.command),
  );
}

export function createLeakMonitor({
  reportSystem,
  clearSystem,
  listSystemCards = null,
  livePtyhostDir,
  intervalMs = 5 * 60 * 1000,
  cpuThreshold = 75,
  minDaemonAgeSec = 30 * 60,
  selfPid = process.pid,
  // Auto-kill tier ("obviously wrong"): sustained ≥killCpuThreshold% on every
  // confirming sweep AND cwd rooted under one of provenance roots (the
  // request-worktrees dir + the temp dir = residue of our own runs/probes).
  autoKill = true,
  killCpuThreshold = 90,
  worktreesRoot = null,
  // Cards appear after `cardStreak` consecutive candidate sweeps and clear
  // after `clearMisses` consecutive non-candidate sweeps (flap hysteresis).
  cardStreak = 3,
  clearMisses = 2,
  listProcesses = defaultListProcesses,
  listCwdsForPids = defaultListCwdsForPids,
  listUnixSockets = defaultListUnixSockets,
  // ppid -> is that an orphan's parent (the runaway candidate and the manual
  // kill's identity re-check); default: the platform adapter's rule.
  isOrphan = defaultIsOrphan,
  kill = process.kill.bind(process),
  // Leaked-host cleanup (the card's Clean up button): SIGTERM, then SIGKILL
  // whatever is still the same process after the grace. ptyhost tears down
  // on SIGTERM by killing its shell and exiting 2s later.
  termGraceMs = 3000,
  termPollMs = 250,
  // A host is signalled only when every sample over this long, taken from
  // the click every proofSampleMs, saw it orphaned: longer than a server's
  // restart gap, with no unobserved stretch in between.
  orphanProofMs = 15000,
  proofSampleMs = 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Monotonic and paused during system sleep (unlike Date.now), so a harness
  // frozen mid-restart across a sleep can't age into proof.
  now = () => performance.now(),
  // Probe seam: consider only terminal hosts whose state dir sits under this
  // root, so a probe server with the sweep forced on can never even look at
  // the live server's daemons.
  scopeRoot = null,
  // Temp roots under which an `rv-…` dir is probe-harness residue — the only
  // dirs the Clean up button may kill (isProbeResidueDir).
  tempRoots = [os.tmpdir(), "/tmp", "/private/tmp"],
  // Best-effort provenance for a carded runaway: describeCwd(cwd, command) ->
  // { origin, label, detail?, hint? } | null. Injected from server.js (it needs
  // the terminals + workspace singletons); fail-open (null keeps the card
  // generic). Called at most once per pid — the result is cached on the tracker
  // so the card body stays byte-stable across sweeps.
  describeCwd = null,
  log = console,
  // The sweep's interval (5.26), `leak.sweep`: every(name, ms, fn) -> cancel |
  // null, server.js the lifecycle registry's (unref'd, cleared by stopAll,
  // listed in /api/diagnostics); without one, intervalEvery's unref'd
  // setInterval.
  every = intervalEvery,
}) {
  let cancelSweep = null;
  let sweeping = false;
  // pid -> { command (captured at first sighting; identity guard against pid
  // reuse), streak, hiStreak, misses }. Cards persist in notifications.json
  // across server lives and reportSystem re-alerts on ANY title/body change —
  // so bodies are built ONLY from values stable across sweeps AND restarts
  // (pid + the captured command; never a minted timestamp, never the live
  // pcpu/argv — a setproctitle-style process rewrites its argv every sweep).
  // Live details ride in `raw`, which the dedupe ignores.
  const trackers = new Map();
  const provenanceRoots = [worktreesRoot, os.tmpdir()].filter(Boolean).map(realpathSafe);
  // Re-report the leaked-daemons card only on news: more leaked daemons, more
  // of them cleanable, or a dir it didn't name. A shrinking count (the user
  // cleaning up per the card's own advice) is not new activity and must not
  // resurrect a dismissed card. In-memory: after a restart the first sighting
  // re-reports, which reportSystem dedupes if nothing changed.
  let lastReported = null;
  // Consecutive sweeps whose socket scan failed. Without socket evidence every
  // foreign daemon looks leaked (a running dev server's too), so one failed
  // scan leaves the card alone; only a persistent failure cards fail-open.
  let socketScanFailures = 0;
  const liveStateDir = path.dirname(path.resolve(livePtyhostDir));
  const scope = scopeRoot ? path.resolve(scopeRoot) : null;
  const residueRoots = [...new Set(tempRoots.flatMap((r) => [path.resolve(r), realpathSafe(r)]))];
  let cleaning = false;
  // Bumped when a cleanup starts and before its own re-sweep: a sweep whose ps
  // predates the bump is stale and must not repaint (or revive) the card.
  let leakGen = 0;

  function persistedRunawayPids() {
    const pids = new Set();
    for (const card of listSystemCards ? listSystemCards() : []) {
      if (card.type === "runaway-process" && typeof card.id === "string") {
        const pid = Number(card.id.replace("system:runaway-", ""));
        if (pid) pids.add(pid);
      }
    }
    return pids;
  }

  function inScope(host) {
    return !scope || host.stateDir === scope || host.stateDir.startsWith(scope + path.sep);
  }

  // The leak plan for one ps snapshot. lsof runs only when an aged foreign
  // daemon exists; a failed lsof leaves every host "missing", which never
  // kills (fail closed) and is flagged `socketScanFailed` for the card.
  async function planLeaks(procs) {
    const hosts = classifyForeignTerminalHosts(procs, { liveStateDir }).filter(inScope);
    if (!hosts.some((h) => h.kind === "ptyhost" && h.etimeSec >= minDaemonAgeSec)) {
      return { leaked: [], killable: [], liveDirs: [], socketScanFailed: false };
    }
    let socketsByPid = null;
    try {
      socketsByPid = parseLsofUnixSockets(await listUnixSockets(hosts.map((h) => h.pid)));
    } catch (error) {
      log.warn?.(`leak-monitor: socket scan failed: ${error.message}`);
    }
    const plan = planLeakedDaemonCleanup({
      hosts,
      socketsByPid,
      minAgeSec: minDaemonAgeSec,
      cleanableDir: (dir) => isProbeResidueDir(dir, residueRoots),
    });
    return { ...plan, socketScanFailed: !socketsByPid };
  }

  // The card says which leaked daemons the button removes (probe residue) and
  // which it never touches (any other dir: most likely a stopped dev or
  // worktree server, whose next boot re-adopts them).
  function leakCardFields(leaked) {
    const dirsOf = (list) => [...new Set(list.map((h) => h.stateDir))];
    const shown = (dirs) =>
      dirs.slice(0, 3).join(", ") + (dirs.length > 3 ? `, +${dirs.length - 3} more` : "");
    const residue = leaked.filter((h) => h.cleanable);
    const other = leaked.filter((h) => !h.cleanable);
    const parts = ["ptyhost daemons whose server is gone, outside the live state dir."];
    if (residue.length) {
      parts.push(
        `${residue.length} in probe temp dirs (${shown(dirsOf(residue))}): ` +
          `the Clean up button below removes them.`,
      );
    }
    if (other.length) {
      parts.push(
        `${other.length} in ${shown(dirsOf(other))}: not probe residue (a stopped dev or ` +
          `worktree server?). Start that server again to re-adopt them, or pkill -f <state dir>.`,
      );
    }
    parts.push("Each holds a pty; the system caps at ~511 and exhaustion breaks new terminal spawns.");
    return {
      type: "leaked-daemons",
      key: "leaked-daemons",
      priority: leaked.length >= 20 ? "action" : "fyi",
      title: `${leaked.length} leaked terminal daemon${leaked.length === 1 ? "" : "s"}`,
      body: parts.join(" "),
      raw: {
        count: leaked.length,
        dirs: dirsOf(leaked),
        cleanable: residue.length,
        cleanableDirs: dirsOf(residue),
      },
    };
  }

  async function updateLeakCard(procs, gen) {
    const plan = await planLeaks(procs);
    if (gen !== leakGen) return plan;
    if (plan.socketScanFailed) {
      socketScanFailures += 1;
      if (socketScanFailures < 3) return plan;
    } else {
      socketScanFailures = 0;
    }
    const leaked = plan.leaked;
    if (leaked.length) {
      const fields = leakCardFields(leaked);
      const news =
        !lastReported ||
        fields.raw.count > lastReported.count ||
        fields.raw.cleanable > lastReported.cleanable ||
        fields.raw.dirs.some((dir) => !lastReported.dirs.has(dir));
      if (news) {
        reportSystem(fields);
        lastReported = {
          count: fields.raw.count,
          cleanable: fields.raw.cleanable,
          dirs: new Set(fields.raw.dirs),
        };
      }
    } else {
      clearSystem("leaked-daemons");
      lastReported = null;
    }
    return plan;
  }

  function leakCardLive() {
    return (listSystemCards ? listSystemCards() : []).some(
      (card) =>
        card.id === "system:leaked-daemons" && (card.state === "unread" || card.state === "read"),
    );
  }

  // The card's Clean up button. Authorized only while the leaked-daemons card
  // is live, and the kill set is computed here, never taken from the request:
  // hosts in probe-residue dirs proven orphaned (no client on their socket, in
  // a dir where no host has one) at the click AND at every sample after it,
  // one per proofSampleMs for orphanProofMs, with the same command. A probe
  // server mid-restart has every link down for a few seconds; it reconnects
  // within the window and is spared. Never a sweep's sighting: a sweep that
  // landed in one restart gap and a click in another prove nothing about the
  // minutes between. Each proven host is SIGTERMed, and whatever is still that
  // same process after termGraceMs is SIGKILLed. A forced re-sweep of the card
  // follows: it clears when nothing leaked remains, and otherwise shows the
  // real remaining count and dirs. Never throws.
  async function cleanLeakedDaemons() {
    if (!leakCardLive()) return { ok: false, reason: "not-flagged" };
    if (cleaning) return { ok: false, reason: "busy" };
    cleaning = true;
    leakGen += 1;
    try {
      const scan = async () => parsePsList(await listProcesses());
      let procs;
      try {
        procs = await scan();
      } catch (error) {
        return { ok: false, reason: "scan-failed", error: error.message };
      }
      const plan = await planLeaks(procs);
      let victims = plan.killable;
      const proofStart = now();
      while (victims.length && now() - proofStart < orphanProofMs) {
        await sleep(Math.min(proofSampleMs, orphanProofMs - (now() - proofStart)));
        let still = new Map();
        try {
          still = new Map((await planLeaks(await scan())).killable.map((h) => [h.pid, h.command]));
        } catch {
          /* a sample without evidence breaks the proof */
        }
        victims = victims.filter((h) => still.get(h.pid) === h.command);
      }
      let pending = [];
      for (const host of victims) {
        try {
          kill(host.pid, "SIGTERM");
          pending.push(host);
        } catch {
          /* already gone */
        }
      }
      // Only a pid still running the SAME command is ours to keep signalling.
      const stillRunning = (list, snapshot) => {
        const byPid = new Map(snapshot.map((p) => [p.pid, p.command]));
        return list.filter((h) => byPid.get(h.pid) === h.command);
      };
      const deadline = now() + termGraceMs;
      while (pending.length && now() < deadline) {
        await sleep(termPollMs);
        try {
          pending = stillRunning(pending, await scan());
        } catch {
          /* keep the last answer; the deadline still bounds the wait */
        }
      }
      let forced = 0;
      if (pending.length) {
        try {
          pending = stillRunning(pending, await scan());
        } catch {
          pending = []; // can't re-verify identity: never SIGKILL blind
        }
        for (const host of pending) {
          try {
            kill(host.pid, "SIGKILL");
            forced += 1;
          } catch {
            /* exited meanwhile */
          }
        }
        // Let launchd reap them, so the card re-sweep below doesn't still see them.
        if (forced) await sleep(termPollMs);
      }
      if (victims.length) {
        const dirs = [...new Set(victims.map((h) => h.stateDir))].join(", ");
        log.warn?.(
          `leak-monitor: cleaned ${victims.length} leaked terminal host(s) (${forced} needed SIGKILL) in ${dirs}`,
        );
      }
      // Force the re-report so a partial result shows its current count/dirs.
      leakGen += 1;
      lastReported = null;
      let after = { leaked: plan.leaked };
      try {
        after = await updateLeakCard(await scan(), leakGen);
      } catch {
        /* the next sweep re-evaluates the card */
      }
      const remaining = after.leaked.length;
      if (!victims.length && remaining) {
        const reason = after.leaked.some((h) => h.cleanable) ? "unverified" : "not-probe-residue";
        return { ok: false, reason, killed: 0, remaining, cleared: false };
      }
      return { ok: true, killed: victims.length, forced, remaining, cleared: remaining === 0 };
    } finally {
      cleaning = false;
    }
  }

  async function sweep() {
    if (sweeping) return; // never let a slow ps overlap sweeps
    sweeping = true;
    try {
      await sweepOnce();
    } finally {
      sweeping = false;
    }
  }

  async function sweepOnce() {
    const leakScanGen = leakGen;
    let procs;
    try {
      procs = parsePsList(await listProcesses());
    } catch (error) {
      // Fail open: a failed scan proves nothing — never clear cards on it.
      log.warn?.(`leak-monitor: ps scan failed: ${error.message}`);
      return;
    }

    if (!cleaning) await updateLeakCard(procs, leakScanGen);

    // ---- runaway orphans: track candidates across sweeps -------------------
    const candidates = classifyRunawayCandidates(procs, { cpuThreshold, selfPid, isOrphan });
    const candByPid = new Map(candidates.map((p) => [p.pid, p]));
    for (const p of candidates) {
      let t = trackers.get(p.pid);
      const command = p.command.slice(0, 160);
      if (!t || t.command !== command) {
        // New sighting — or the pid was reused by a different command: never
        // let an old streak convict a fresh process.
        t = { command, streak: 0, hiStreak: 0, misses: 0 };
        trackers.set(p.pid, t);
      }
      t.streak += 1;
      t.hiStreak = p.pcpu >= killCpuThreshold ? t.hiStreak + 1 : 0;
      t.misses = 0;
    }

    // Auto-kill tier: only the obviously wrong. Sustained ≥killCpuThreshold%
    // for the full confirmation streak, never an infra/agent command, and cwd
    // provably rooted in our own run/probe dirs. Anything less obvious stays
    // notify-only.
    if (autoKill) {
      const killable = [...trackers].filter(
        ([pid, t]) =>
          candByPid.has(pid) && t.hiStreak >= cardStreak && !NEVER_AUTO_KILL.test(t.command),
      );
      if (killable.length) {
        const cwds = await listCwdsForPids(killable.map(([pid]) => pid)).catch(() => []);
        const cwdByPid = new Map(cwds.map((c) => [c.pid, c.cwd]));
        for (const [pid, t] of killable) {
          const cwd = cwdByPid.get(pid);
          const ours =
            cwd && provenanceRoots.some((root) => cwd === root || cwd.startsWith(root + path.sep));
          if (!ours) continue;
          try {
            kill(pid, "SIGKILL");
          } catch {
            continue;
          }
          log.warn?.(`leak-monitor: auto-killed runaway leftover pid ${pid} (${t.command})`);
          trackers.delete(pid);
          clearSystem(`runaway-${pid}`);
        }
      }
    }

    // Card tier: notify once the streak confirms; body stays byte-stable.
    const confirmed = [...trackers].filter(
      ([pid, t]) => candByPid.has(pid) && t.streak >= cardStreak,
    );
    // Enrich (cwd -> owning workspace / request / macOS system daemon) ONCE per
    // pid and cache it on the tracker: reportSystem re-alerts on ANY body change,
    // so every later sweep must reproduce the same body. cwd + describeCwd are
    // the only added inputs and both are stable per-pid; the live pcpu/etime keep
    // riding in `raw` (which the dedupe ignores). Skipped entirely when no
    // describeCwd is injected (probe path) — zero extra lsof.
    if (describeCwd) {
      const needCwd = confirmed
        .filter(([, t]) => t.enrichment === undefined)
        .map(([pid]) => pid);
      if (needCwd.length) {
        const cwds = await listCwdsForPids(needCwd).catch(() => []);
        const cwdByPid = new Map(cwds.map((c) => [c.pid, c.cwd]));
        for (const [pid, t] of confirmed) {
          if (t.enrichment !== undefined) continue;
          const cwd = cwdByPid.get(pid) || null;
          let info = null;
          try {
            info = describeCwd(cwd, t.command) || null;
          } catch {
            info = null;
          }
          t.cwd = cwd;
          t.enrichment = info; // null = looked up, nothing found (don't re-look)
        }
      }
    }
    for (const [pid, t] of confirmed) {
      const info = t.enrichment || null;
      // Benign macOS system daemons (mediaanalysisd, Docker's VM, …) are OUT OF
      // SCOPE: they aren't report-viewer's processes and aren't user-actionable —
      // killing one only makes launchd respawn it, and it resumes the same work.
      // The monitor exists to catch OUR runaways (leaked ptyhost daemons, orphaned
      // agent subprocesses, request-run residue), so never card a clearly
      // macOS-owned daemon. Also clear any card a pre-this-change server life left
      // behind for its pid (it resolves normally once the process exits, but do
      // not wait for that).
      if (info?.origin === "system") {
        clearSystem(`runaway-${pid}`);
        continue;
      }
      // A pegged ptyhost daemon is its own known failure class (a reconnect
      // storm) with its own recovery — and killing a daemon kills its shell,
      // so the generic advice would be dangerous for it.
      const isDaemon = t.command.includes("ptyhost.js");
      const p = candByPid.get(pid);
      const origin = info
        ? ` ${info.label}${info.detail ? ` (${info.detail})` : ""}.${info.hint ? ` ${info.hint}` : ""}`
        : "";
      // Lead the TITLE with what the process IS and whether it's ours — the toast
      // body is single-line ellipsis-clipped, so the identity (which sits mid-body
      // after the generic "tty-less/launchd/CPU" preamble) never survives to the
      // glance. The origin classification already exists; surface it where it can't
      // be truncated. Stays byte-stable per pid (info is cached on the tracker).
      const name = info?.name || null;
      const title = isDaemon
        ? `Runaway terminal daemon (pid ${pid})`
        : info?.origin === "workspace"
          ? `Runaway process — workspace${name ? ` "${name}"` : ""} (pid ${pid})`
          : info?.origin === "request"
            ? `Runaway process — request${name ? ` "${name}"` : ""} (pid ${pid})`
            : `Runaway orphan process (pid ${pid})`;
      reportSystem({
        type: "runaway-process",
        key: `runaway-${pid}`,
        priority: "action",
        title,
        body: isDaemon
          ? `A terminal daemon (pid ${pid}) is burning ≥${cpuThreshold}% CPU across consecutive ` +
            `checks — likely wedged (reconnect-storm class). Recovery: use the Kill button below ` +
            `(or kill ${pid}), then reload the dashboard tab (the shell dies with the daemon; a fresh ` +
            `one respawns over kept history).`
          : `pid ${pid} is tty-less, reparented to launchd, and burning ≥${cpuThreshold}% CPU ` +
            `across consecutive checks.${origin} Command: ${t.command}. ` +
            `Use the Kill button below, or inspect: ps -p ${pid} -o pid,pcpu,etime,command.`,
        raw: {
          pid,
          pcpu: p.pcpu,
          etimeSec: p.etimeSec,
          liveCommand: p.command.slice(0, 200),
          cwd: t.cwd || null,
          origin: info?.origin || null,
          killable: true,
        },
      });
      // Mark the tracker as carded: killRunaway authorizes ONLY a carded pid.
      // The `origin === "system"` branch above `continue`s before here, and a
      // tracker whose enrichment threw never reaches this point either, so
      // neither can ever authorize a manual kill.
      t.carded = true;
    }

    // Hysteresis: clear only after `clearMisses` consecutive non-candidate
    // sweeps, so a single sub-threshold sample doesn't flap the card.
    for (const [pid, t] of [...trackers]) {
      if (candByPid.has(pid)) continue;
      t.misses += 1;
      if (t.misses >= clearMisses) {
        trackers.delete(pid);
        clearSystem(`runaway-${pid}`);
      }
    }
    // Cards persisted by a previous server life (no tracker) clear as soon as
    // their pid is no longer even a candidate.
    for (const pid of persistedRunawayPids()) {
      if (!trackers.has(pid) && !candByPid.has(pid)) clearSystem(`runaway-${pid}`);
    }
  }

  // Expected command for a flagged pid: the tracker's captured command (this
  // life) or, for a card persisted by a previous server life, the command
  // recorded in that card's raw. Used to reject a recycled pid.
  function expectedCommandFor(pid) {
    const t = trackers.get(pid);
    if (t?.command) return t.command;
    for (const card of listSystemCards ? listSystemCards() : []) {
      if (card.id === `system:runaway-${pid}` && card.raw?.liveCommand) {
        return card.raw.liveCommand;
      }
    }
    return null;
  }

  // Manual kill of a flagged runaway (the FE Kill button). Authorized ONLY for a
  // pid that currently carries a runaway-process card — a tracker that was
  // actually carded this life (`t.carded`), or a card persisted by a previous
  // server life. A raw streak is NOT enough: a system-origin runaway reaches the
  // card streak but is deliberately never carded, so it must never authorize a
  // kill (killing it only makes launchd respawn it). Re-verifies the
  // pid is STILL a tty-less orphan whose command matches what was carded, so a
  // recycled pid is never signalled. Unlike auto-kill this ignores
  // NEVER_AUTO_KILL: an explicit click IS consent (the card's own advice is to
  // kill it), and killing a wedged daemon/agent is exactly the recovery. Never
  // throws; returns a discriminated result the endpoint maps to an HTTP status.
  async function killRunaway(pid) {
    pid = Number(pid);
    if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "bad-pid" };
    const flaggedByTracker = trackers.get(pid)?.carded === true;
    const flaggedByCard = persistedRunawayPids().has(pid);
    if (!flaggedByTracker && !flaggedByCard) return { ok: false, reason: "not-flagged" };

    let procs;
    try {
      procs = parsePsList(await listProcesses());
    } catch (error) {
      return { ok: false, reason: "scan-failed", error: error.message };
    }
    const clearStale = () => {
      trackers.delete(pid);
      clearSystem(`runaway-${pid}`);
    };
    const live = procs.find((p) => p.pid === pid);
    if (!live) {
      // Already gone between the card and the click — nothing to kill; drop it.
      clearStale();
      return { ok: true, killed: false, alreadyGone: true };
    }
    // pid-reuse guard: the pid must still be the tty-less orphan we carded, and
    // (when we know it) still be running the same command.
    const expected = expectedCommandFor(pid);
    const identityOk =
      isOrphan(live.ppid) &&
      !hasControllingTty(live) &&
      (!expected || live.command.slice(0, 100) === expected.slice(0, 100));
    if (!identityOk) {
      // The pid now hosts something else — never signal it; drop the stale card.
      clearStale();
      return { ok: false, reason: "pid-reused" };
    }
    try {
      kill(pid, "SIGKILL");
    } catch (error) {
      if (error?.code === "ESRCH") {
        clearStale();
        return { ok: true, killed: false, alreadyGone: true };
      }
      return { ok: false, reason: "kill-failed", error: error?.message };
    }
    log.warn?.(`leak-monitor: manually killed runaway pid ${pid} (${live.command})`);
    clearStale();
    return { ok: true, killed: true, pid };
  }

  return {
    start() {
      if (cancelSweep) return;
      cancelSweep = every("leak.sweep", Math.max(5000, intervalMs), () => sweep().catch(() => {}));
      sweep().catch(() => {});
    },
    stop() {
      cancelSweep?.();
      cancelSweep = null;
    },
    sweep,
    killRunaway,
    cleanLeakedDaemons,
    flaggedRunawayPids: () => [...persistedRunawayPids()],
  };
}

// ---------------------------------------------------------------------------
// Stray sweep — the request-runner's teardown net.
// ---------------------------------------------------------------------------

// Parse `lsof -F pn` output: records are "p<pid>" lines each followed by the
// file-name lines ("n<path>") of that process.
export function parseLsofCwd(output) {
  const rows = [];
  let pid = null;
  for (const line of String(output).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || null;
    else if (line.startsWith("n") && pid != null) rows.push({ pid, cwd: line.slice(1) });
  }
  return rows;
}

// Victims = tty-LESS processes whose cwd sits under the run's worktree and
// which appear in the ps snapshot. The tty gate is load-bearing: the user
// cd'ing a live terminal into a run's worktree to inspect the agent's work
// must never lose that session — interactive processes are not our residue.
// Group-kill is allowed ONLY for pgids wholly contained in the victim set
// (every ps-listed member is itself a victim): the agent is spawned in the
// SERVER's process group, so its foreground children share our pgid — and in
// a shared-state misboot the victims can share the LIVE server's pgid —
// group-killing either would take a server down with the strays.
export function computeStrayKillPlan({ cwds, procs, worktreePath, protectPids = new Set() }) {
  const root = path.resolve(worktreePath);
  const prefix = root + path.sep;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const victims = [];
  for (const { pid, cwd } of cwds) {
    if (protectPids.has(pid)) continue;
    if (cwd !== root && !cwd.startsWith(prefix)) continue;
    const proc = byPid.get(pid);
    if (!proc) continue; // gone (or unseen) between snapshots — don't blind-fire
    if (hasControllingTty(proc)) continue;
    victims.push({ pid, pgid: proc.pgid, command: proc.command });
  }
  const victimPids = new Set(victims.map((v) => v.pid));
  const pgidMembers = new Map();
  for (const p of procs) {
    if (!pgidMembers.has(p.pgid)) pgidMembers.set(p.pgid, []);
    pgidMembers.get(p.pgid).push(p.pid);
  }
  const pgids = new Set();
  for (const v of victims) {
    if (!v.pgid || v.pgid <= 1) continue;
    const members = pgidMembers.get(v.pgid) || [];
    if (members.every((pid) => victimPids.has(pid))) pgids.add(v.pgid);
  }
  return { victims, pids: [...victimPids], pgids: [...pgids] };
}

// Kill whatever a finished agent run left rooted in its worktree. Never
// throws — a failed sweep must not fail the run pipeline.
export async function sweepStrayProcesses({
  worktreePath,
  listProcesses = defaultListProcesses,
  listCwds = defaultListCwds,
  kill = process.kill.bind(process),
  log = console,
}) {
  try {
    // lsof prints RESOLVED paths (/var/... is really /private/var/...), so
    // compare against the worktree's realpath, not the spelling we were given.
    const root = realpathSafe(worktreePath);
    const [psOut, cwds] = await Promise.all([listProcesses(), listCwds()]);
    const plan = computeStrayKillPlan({
      cwds,
      procs: parsePsList(psOut),
      worktreePath: root,
      protectPids: new Set([process.pid]),
    });
    for (const pgid of plan.pgids) {
      try {
        kill(-pgid, "SIGKILL");
      } catch {
        /* the group already exited */
      }
    }
    for (const pid of plan.pids) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
    return plan.victims;
  } catch (error) {
    log.warn?.(`stray sweep failed for ${worktreePath}: ${error.message}`);
    return [];
  }
}
