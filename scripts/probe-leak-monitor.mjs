#!/usr/bin/env node
// probe-leak-monitor.mjs — pins leak-monitor.js (the 2026-07-06 battery/
// pty-exhaustion incident): the pure ps/lsof classifiers, the sweep's every()
// timer leak.sweep (5.26), the monitor's card/clear lifecycle (streak confirm
// + miss hysteresis, byte-stable card bodies with NO minted timestamps,
// count-increase-only leak re-reports, fail-open on a failed scan), the
// AUTO-KILL tier (obviously-wrong only:
// sustained ≥kill-threshold + provenance cwd + never infra/agent commands),
// the kill plan's protection rules (tty-attached sessions, wholly-contained
// pgid group kills), the Linux shapes (a subreaper parent through the
// injectable isOrphan or the installed platform adapter, the "?" no-tty
// marker), and a LIVE stray-sweep e2e re-creating the incident.

import { spawn } from "node:child_process";
import fs from "node:fs";
import {
  parseEtimeSeconds,
  parsePsList,
  classifyForeignTerminalHosts,
  isProbeResidueDir,
  planLeakedDaemonCleanup,
  classifyRunawayCandidates,
  createLeakMonitor,
  parseLsofCwd,
  parseLsofUnixSockets,
  computeStrayKillPlan,
  sweepStrayProcesses,
} from "../leak-monitor.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.stdout.write("\nprobe-leak-monitor\n");

// ---- parseEtimeSeconds ----------------------------------------------------
check("etime mm:ss", parseEtimeSeconds("43:47") === 43 * 60 + 47);
check("etime hh:mm:ss", parseEtimeSeconds("01:17:20") === 3600 + 17 * 60 + 20);
check("etime dd-hh:mm:ss", parseEtimeSeconds("04-21:20:00") === 4 * 86400 + 21 * 3600 + 20 * 60);
check("etime short", parseEtimeSeconds("0:04") === 4);
check("etime garbage -> 0", parseEtimeSeconds("??") === 0);

// ---- parsePsList ------------------------------------------------------------
// Columns: pid ppid pgid pcpu etime tty command
const PS_FIXTURE = [
  "  123     1   123 99.1 04-21:20:00 ??   yes",
  " 4567   890  4567  0.0 43:47 ??   /opt/homebrew/bin/node ptyhost.js --id abc --sock /tmp/rv-smoke-X/state/ptyhost/abc.sock --cols 80",
  " 7890     1  7890  0.2 05:00:00 ??   /opt/homebrew/bin/node ptyhost.js --id def --sock /Users/j/rv/.logs/ptyhost/def.sock",
  " 5555     1  5555 88.0 02:00:00 ttys004 /bin/zsh -il",
  " 6666     1  6666 95.0 02:00:00 ??   /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "not a ps line",
  "",
].join("\n");
const procs = parsePsList(PS_FIXTURE);
check("parsePsList: 5 procs", procs.length === 5, `got ${procs.length}`);
check(
  "parsePsList: fields incl. tty",
  procs[0].pid === 123 && procs[0].ppid === 1 && procs[0].pgid === 123 &&
    procs[0].pcpu === 99.1 && procs[0].tty === "??" && procs[0].command === "yes",
);
check("parsePsList: command keeps spaces", procs[1].command.includes("--sock /tmp/rv-smoke-X"));
check(
  "parsePsList: comma-decimal pcpu tolerated",
  parsePsList("  9     1     9 99,5 1:00 ??   yes")[0]?.pcpu === 99.5,
);

// ---- classifyForeignTerminalHosts + planLeakedDaemonCleanup -----------------
const LIVE = "/Users/j/rv/.logs/ptyhost";
const LIVE_STATE = "/Users/j/rv/.logs";
// The fixtures' temp roots: an `rv-…` dir below them is probe-harness residue.
const TEMP_ROOTS = ["/var/T", "/tmp"];
const residue = (dir) => isProbeResidueDir(dir, TEMP_ROOTS);
check(
  "residue: only an rv- dir under a temp root",
  residue("/var/T/rv-probe-x") &&
    residue("/var/T/claude-501/s/scratchpad/rv-probe-x") &&
    residue("/tmp/rv-smoke-X/state") &&
    !residue("/var/T/other/state") &&
    !residue("/var/Tx/rv-probe-x") &&
    !residue("/Users/j/rv-wt/x/.dev-state") &&
    !residue("/Users/you/src/report-viewer/.logs"),
);
// Leak plan for a ps snapshot with every host orphaned (one socket name each).
const orphanSockets = (hosts) => new Map(hosts.map((h) => [h.pid, [h.sockPath]]));
const planFor = (list, minAgeSec, sockets = null) => {
  const hosts = classifyForeignTerminalHosts(list, { liveStateDir: LIVE_STATE });
  return planLeakedDaemonCleanup({
    hosts,
    socketsByPid: sockets ? sockets(hosts) : orphanSockets(hosts),
    minAgeSec,
    cleanableDir: residue,
  });
};
let leaked = planFor(procs, 1800).leaked;
check("leaked: foreign sock flagged, live sock not", leaked.length === 1 && leaked[0].pid === 4567);
check("leaked: age gate holds back young daemons", planFor(procs, 10 * 3600).leaked.length === 0);
check(
  "leaked: sockPath + stateDir extracted",
  leaked[0]?.sockPath === "/tmp/rv-smoke-X/state/ptyhost/abc.sock" &&
    leaked[0]?.stateDir === "/tmp/rv-smoke-X/state",
);
const SPACED = parsePsList(
  " 42 1 42 0.0 2:00:00 ??   node ptyhost.js --id x --sock /Users/j/My Repo/.logs/ptyhost/x.sock",
);
check(
  "leaked: live dir with a space never mis-flags its own daemons",
  classifyForeignTerminalHosts(SPACED, { liveStateDir: "/Users/j/My Repo/.logs" }).length === 0,
);
// Phase 1 increment 1.4: a new install's live dir is ~/Library/Application
// Support/scriptorium (a space). A foreign dir with a space beside it (another
// clone's) truncates the \S+ capture: it is never attributed to that truncated
// dir, so never planned for a kill. A foreign unspaced probe dir still is.
const SPACED_LIVE = "/Users/j/Library/Application Support/scriptorium";
const OTHER = "/Users/j/Other Clone/.logs";
const SPACED_MIX = parsePsList(
  [
    ` 42 1 42 0.0 2:00:00 ??   node ptyhost.js --id a --sock ${SPACED_LIVE}/ptyhost/a.sock --transcript ${SPACED_LIVE}/transcripts/a.log`,
    ` 43 1 43 0.0 2:00:00 ??   node ptyhost.js --id b --sock ${OTHER}/ptyhost/b.sock --transcript ${OTHER}/transcripts/b.log`,
    ` 44 1 44 0.0 2:00:00 ??   dtach -A ${OTHER}/dtach/c.sock -z zsh`,
    " 45 1 45 0.0 2:00:00 ??   node ptyhost.js --id d --sock /tmp/rv-probe-Y/ptyhost/d.sock",
  ].join("\n"),
);
const spacedMix = classifyForeignTerminalHosts(SPACED_MIX, { liveStateDir: SPACED_LIVE });
check("spaced live dir (the macOS default): its own daemons are never foreign", !spacedMix.some((h) => h.pid === 42));
check(
  "a foreign spaced dir beside it is never attributed to a truncated dir",
  spacedMix.filter((h) => h.pid === 43 || h.pid === 44).every((h) => h.stateDir === OTHER),
  JSON.stringify(spacedMix.map((h) => [h.pid, h.stateDir])),
);
check(
  "a foreign unspaced probe dir beside it is still classified",
  spacedMix.some((h) => h.pid === 45 && h.stateDir === "/tmp/rv-probe-Y"),
);
const spacedPlan = planLeakedDaemonCleanup({
  hosts: spacedMix,
  socketsByPid: new Map(spacedMix.map((h) => [h.pid, [h.sockPath]])),
  minAgeSec: 1800,
  cleanableDir: (dir) => isProbeResidueDir(dir, ["/tmp"]),
});
check(
  "  and the cleanup plans only the probe residue, never the spaced dirs",
  spacedPlan.leaked.map((h) => h.pid).join() === "45",
  spacedPlan.leaked.map((h) => h.pid).join(),
);

// An alias-socket daemon (Phase 0 increment 0.6): a state dir too long for a
// 103-byte socket path names its sockets through /tmp/ptysock-<uid>-<hash>/
// ptyhost, so only --transcript names its real state dir. It is attributed
// there (not to the alias dir), its sockPath stays the --sock alias (the name
// lsof reports), a dead rv- one is cleanable residue, and the instance that
// owns it never sees it as foreign.
{
  const LONG = `/var/T/rv-longpath-a/${"p".repeat(80)}/state`;
  const ALIAS = "/tmp/ptysock-501-0123456789ab/ptyhost";
  const ALIAS_PS = parsePsList(
    ` 951 1 951 0.0 14:00:00 ??   node ptyhost.js --id q --sock ${ALIAS}/q.sock --transcript ${LONG}/transcripts/q.log --pidfile ${LONG}/ptyhost/q.pid.json`,
  );
  const [aliasHost] = classifyForeignTerminalHosts(ALIAS_PS, { liveStateDir: LIVE_STATE });
  check(
    "alias socket: attributed by --transcript to the real state dir, not the /tmp alias",
    aliasHost?.stateDir === LONG,
    String(aliasHost?.stateDir),
  );
  check("alias socket: sockPath stays the --sock alias (lsof's name)", aliasHost?.sockPath === `${ALIAS}/q.sock`);
  const aliasPlan = planFor(ALIAS_PS, 1800);
  check(
    "alias socket: a dead rv- long-path dir is carded cleanable and killable",
    aliasPlan.leaked.some((h) => h.pid === 951 && h.cleanable) && aliasPlan.killable.some((h) => h.pid === 951),
    `${aliasPlan.leaked.map((h) => h.pid)} / ${aliasPlan.killable.map((h) => h.pid)}`,
  );
  check(
    "alias socket: the owning instance never sees its own alias daemon as foreign",
    classifyForeignTerminalHosts(ALIAS_PS, { liveStateDir: LONG }).length === 0,
  );
  const sockOnly = parsePsList(` 952 1 952 0.0 14:00:00 ??   node ptyhost.js --id s --sock /var/T/rv-probe-z/ptyhost/s.sock`);
  check(
    "alias socket: a daemon without --transcript still falls back to its --sock dir",
    classifyForeignTerminalHosts(sockOnly, { liveStateDir: LIVE_STATE })[0]?.stateDir === "/var/T/rv-probe-z",
  );
}

// A dead probe dir (two daemons + a dtach master, no client anywhere), a LIVE
// dev server's dir (one daemon attached), a young harness, and the user's own
// dtach session in a dir with no ptyhost daemon.
const DEAD = "/var/T/rv-probe-dead";
const DEV = "/Users/j/rv-wt/x/.dev-state";
const HOSTS_PS = parsePsList(
  [
    ` 201 1 201 0.0 14:00:00 ??   node ptyhost.js --id a --sock ${DEAD}/ptyhost/a.sock --transcript ${DEAD}/transcripts/a.log`,
    ` 202 1 202 0.0 14:00:00 ??   node ptyhost.js --id b --sock ${DEAD}/ptyhost/b.sock --transcript ${DEAD}/transcripts/b.log`,
    ` 203 1 203 0.0 14:00:00 ??   /opt/homebrew/bin/dtach -A ${DEAD}/dtach/c.sock -E -z -r winch /bin/zsh`,
    ` 301 1 301 0.0 3:00:00 ??   node ptyhost.js --id d --sock ${DEV}/ptyhost/d.sock`,
    ` 302 1 302 0.0 3:00:00 ??   node ptyhost.js --id e --sock ${DEV}/ptyhost/e.sock`,
    ` 401 1 401 0.0 0:20 ??   node ptyhost.js --id f --sock /var/T/rv-probe-young/ptyhost/f.sock`,
    ` 501 1 501 0.0 9:00:00 ??   /opt/homebrew/bin/dtach -A /Users/j/mine/dtach/z.sock -E -z /bin/zsh`,
    ` 601 1 601 0.0 9:00:00 ??   node ptyhost.js --id g --sock ${LIVE}/g.sock`,
  ].join("\n"),
);
const hosts = classifyForeignTerminalHosts(HOSTS_PS, { liveStateDir: LIVE_STATE });
check(
  "hosts: ptyhost + dtach outside the live dir, tagged by kind and state dir",
  hosts.length === 7 &&
    hosts.find((h) => h.pid === 203)?.kind === "dtach" &&
    hosts.find((h) => h.pid === 203)?.stateDir === DEAD &&
    !hosts.some((h) => h.pid === 601),
  JSON.stringify(hosts.map((h) => [h.pid, h.kind, h.stateDir])),
);
// pid 302 has a client attached (its socket listed twice); 301 is between links.
const devAttached = (list) => {
  const m = orphanSockets(list);
  m.set(302, [`${DEV}/ptyhost/e.sock`, `${DEV}/ptyhost/e.sock`]);
  return m;
};
let plan = planFor(HOSTS_PS, 1800, devAttached);
const pids = (list) => list.map((h) => h.pid).sort((a, b) => a - b).join(",");
check("plan: leaked = the dead dir's aged daemons only", pids(plan.leaked) === "201,202", pids(plan.leaked));
check(
  "plan: killable = the dead dir's daemons AND its dtach master",
  pids(plan.killable) === "201,202,203",
  pids(plan.killable),
);
check(
  "plan: ONE attached host keeps its whole dir (a live dev server) off both lists",
  plan.liveDirs.includes(DEV) && ![...plan.leaked, ...plan.killable].some((h) => h.stateDir === DEV),
);
check(
  "plan: a dtach master in a dir with no ptyhost daemon is never ours",
  ![...plan.leaked, ...plan.killable].some((h) => h.pid === 501),
);
check(
  "plan: a young harness is neither carded nor killed",
  ![...plan.leaked, ...plan.killable].some((h) => h.pid === 401),
);
// The dev server is STOPPED (no host attached): carded, but never killable —
// its .dev-state is not probe residue and its next boot re-adopts them.
plan = planFor(HOSTS_PS, 1800);
check(
  "plan: a stopped dev server's dir is carded (not cleanable) but never killable",
  pids(plan.leaked) === "201,202,301,302" &&
    plan.leaked.filter((h) => !h.cleanable).map((h) => h.pid).join(",") === "301,302" &&
    pids(plan.killable) === "201,202,203",
  `${pids(plan.leaked)} / ${pids(plan.killable)}`,
);
// The live server's own dir seen from a second instance while it is stopped.
plan = planLeakedDaemonCleanup({
  hosts: classifyForeignTerminalHosts(
    parsePsList(
      " 701 1 701 0.0 37-00:00:00 ??   node ptyhost.js --id l --sock /Users/you/src/report-viewer/.logs/ptyhost/l.sock",
    ),
    { liveStateDir: "/Users/j/rv-wt/y/.logs" },
  ),
  socketsByPid: new Map([[701, ["/Users/you/src/report-viewer/.logs/ptyhost/l.sock"]]]),
  minAgeSec: 1800,
  cleanableDir: residue,
});
check(
  "plan: a stopped live server's .logs (foreign to another instance) is never killable",
  plan.leaked.length === 1 && plan.killable.length === 0,
);
check(
  "plan: the planner's default predicate kills nothing",
  planLeakedDaemonCleanup({ hosts, socketsByPid: orphanSockets(hosts), minAgeSec: 1800 }).killable.length === 0,
);
// A failed socket scan (no attachment evidence at all): card fails open, kill fails closed.
plan = planLeakedDaemonCleanup({ hosts, socketsByPid: null, minAgeSec: 1800, cleanableDir: residue });
check(
  "plan: no socket evidence still cards (fail open) but kills nothing (fail closed)",
  pids(plan.leaked) === "201,202,301,302" && plan.killable.length === 0,
  `${pids(plan.leaked)} / ${pids(plan.killable)}`,
);
// A host whose own socket is absent from its fd list is UNKNOWN: its dir is uncertain.
plan = planFor(HOSTS_PS, 1800, (list) => {
  const m = devAttached(list);
  m.set(202, ["/somewhere/else.sock"]);
  return m;
});
check(
  "plan: an unknown host makes its dir uncertain — nothing in it is killable",
  pids(plan.leaked) === "201,202" && plan.killable.length === 0,
  `${pids(plan.leaked)} / ${pids(plan.killable)}`,
);
// A host lsof did not report (exited between scans) never blocks the others,
// and is never itself signalled.
plan = planFor(HOSTS_PS, 1800, (list) => {
  const m = devAttached(list);
  m.delete(202);
  return m;
});
check(
  "plan: a host missing from lsof is not killed and does not block its dir",
  pids(plan.killable) === "201,203",
  pids(plan.killable),
);
// Probe residue holding only an orphaned dtach master: no ptyhost daemon
// proves it report-viewer state, so it is neither carded nor killed.
plan = planFor(
  parsePsList(" 901 1 901 0.0 9:00:00 ??   /opt/homebrew/bin/dtach -A /var/T/rv-probe-dtachonly/dtach/z.sock -E -z /bin/zsh"),
  1800,
);
check(
  "plan: a dtach-only residue dir is neither carded nor killable",
  plan.leaked.length === 0 && plan.killable.length === 0,
  `${pids(plan.leaked)} / ${pids(plan.killable)}`,
);
// A running harness whose only attached host is younger than the age gate
// (just spawned) still proves its dir alive.
const MIXED = "/var/T/rv-probe-mixed";
plan = planFor(
  parsePsList(
    [
      ` 911 1 911 0.0 14:00:00 ??   node ptyhost.js --id o --sock ${MIXED}/ptyhost/o.sock`,
      ` 912 1 912 0.0 0:20 ??   node ptyhost.js --id n --sock ${MIXED}/ptyhost/n.sock`,
    ].join("\n"),
  ),
  1800,
  (list) => {
    const m = orphanSockets(list);
    m.set(912, [`${MIXED}/ptyhost/n.sock`, `${MIXED}/ptyhost/n.sock`]);
    return m;
  },
);
check(
  "plan: a young attached host keeps its dir's aged orphans off both lists",
  plan.liveDirs.includes(MIXED) && plan.leaked.length === 0 && plan.killable.length === 0,
  `${pids(plan.leaked)} / ${pids(plan.killable)}`,
);
check(
  "parseLsofUnixSockets: pid -> socket names",
  (() => {
    const m = parseLsofUnixSockets("p10\nf17\nn/a.sock\nf20\nn/a.sock\np11\nf3\nn/b.sock\n");
    return m.get(10)?.length === 2 && m.get(11)?.[0] === "/b.sock";
  })(),
);

// ---- classifyRunawayCandidates ----------------------------------------------
let cands = classifyRunawayCandidates(procs, { cpuThreshold: 75, selfPid: 0 });
check("candidates: the orphaned burner qualifies", cands.some((p) => p.pid === 123));
check("candidates: tty-attached never qualifies (interactive work)", !cands.some((p) => p.pid === 5555));
check("candidates: .app bundle never qualifies (Chrome on a call)", !cands.some((p) => p.pid === 6666));
check(
  "candidates: self excluded",
  !classifyRunawayCandidates(procs, { cpuThreshold: 75, selfPid: 123 }).some((p) => p.pid === 123),
);
check(
  "candidates: low-cpu excluded",
  !classifyRunawayCandidates(procs, { cpuThreshold: 75 }).some((p) => p.pid === 4567),
);

// ---- Linux: a subreaper parent (isOrphan) and the "?" tty -----------------------
// An orphan of ours on Linux is reparented to the user's `systemd --user` (a
// subreaper), not to 1; ps prints "?" for no tty. isOrphan is injectable; its
// default is the platform adapter's rule (platform.js), read at call time.
const REAPER = 1500;
const linuxIsOrphan = (ppid) => ppid === 1 || ppid === REAPER;
const LINUX_PS = [
  ` 2101 ${REAPER} 2101 97.0 20:00 ?        python3 runaway.py`, // reparented to the subreaper
  " 2102  4321 2102 97.0 20:00 ?        python3 child.py", // a live, non-reaper parent
  ` 2103 ${REAPER} 2103 97.0 20:00 pts/0    python3 repl.py`, // a terminal's
  " 2104     1 2104 97.0 20:00 ?        python3 init-orphan.py", // reparented to init
].join("\n");
const linuxProcs = parsePsList(LINUX_PS);
check("linux ps: 4 rows, the no-tty marker read as \"?\"", linuxProcs.length === 4 && linuxProcs[0].tty === "?");
check(
  "linux candidates (isOrphan injected): a subreaper- or init-parented tty-less burner, never a non-reaper parent or a pts/N",
  classifyRunawayCandidates(linuxProcs, { cpuThreshold: 75, isOrphan: linuxIsOrphan }).map((p) => p.pid).join() === "2101,2104",
  JSON.stringify(classifyRunawayCandidates(linuxProcs, { cpuThreshold: 75, isOrphan: linuxIsOrphan }).map((p) => p.pid)),
);
check(
  "linux candidates: an isOrphan that rejects the subreaper keeps only init's",
  classifyRunawayCandidates(linuxProcs, { cpuThreshold: 75, isOrphan: (ppid) => ppid === 1 }).map((p) => p.pid).join() === "2104",
);
{
  const { createPlatform, useDefaultPlatform } = await import("../platform.js");
  useDefaultPlatform(createPlatform({ platform: "linux", subreapers: [REAPER] }));
  try {
    check(
      "linux candidates (default isOrphan): the installed adapter's subreaper counts",
      classifyRunawayCandidates(linuxProcs, { cpuThreshold: 75 }).map((p) => p.pid).join() === "2101,2104",
    );
  } finally {
    useDefaultPlatform(null);
  }
}
check(
  "linux stray plan: a \"?\" row is tty-less (a victim), a pts/N row is protected",
  computeStrayKillPlan({
    cwds: [{ pid: 2101, cwd: "/wt/run" }, { pid: 2103, cwd: "/wt/run" }],
    procs: linuxProcs,
    worktreePath: "/wt/run",
  }).pids.join() === "2101",
);
{
  const reported = [];
  const kills = [];
  let rows = LINUX_PS;
  const cardsStore = [];
  const monitor = createLeakMonitor({
    reportSystem: (c) => {
      reported.push(c);
      if (!cardsStore.some((x) => x.id === `system:${c.key}`)) cardsStore.push({ id: `system:${c.key}`, type: c.type, raw: c.raw });
    },
    clearSystem: (k) => {
      const i = cardsStore.findIndex((x) => x.id === `system:${k}`);
      if (i >= 0) cardsStore.splice(i, 1);
    },
    listSystemCards: () => cardsStore,
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    isOrphan: linuxIsOrphan,
    kill: (pid, sig) => kills.push([pid, sig]),
    listProcesses: async () => rows,
  });
  for (let i = 0; i < 3; i++) await monitor.sweep();
  const keys = reported.filter((c) => c.type === "runaway-process").map((c) => c.key).sort();
  check(
    "linux monitor (isOrphan injected): cards the subreaper- and init-parented burners only",
    keys.join() === "runaway-2101,runaway-2104",
    JSON.stringify(keys),
  );
  const killed = await monitor.killRunaway(2101);
  check(
    "linux monitor: the manual kill's identity re-check accepts the subreaper parent",
    killed.ok === true && killed.killed === true && kills.some(([pid, sig]) => pid === 2101 && sig === "SIGKILL"),
    JSON.stringify(killed),
  );
  // pid 2104 reused by a process whose parent is alive (not an orphan): refused.
  rows = LINUX_PS.replace(" 2104     1 2104", " 2104  4321 2104");
  const reused = await monitor.killRunaway(2104);
  check(
    "linux monitor: a carded pid now under a non-reaper parent is never signalled (pid-reused)",
    reused.ok === false && reused.reason === "pid-reused" && !kills.some(([pid]) => pid === 2104),
    JSON.stringify(reused),
  );
}

// ---- the sweep's interval (5.26): the every() timer leak.sweep ---------------
// A recording every(): start() registers leak.sweep once at
// Math.max(5000, intervalMs), unref'd (no options), and sweeps at once; a tick
// hands every() the sweep's promise, which never rejects; stop() cancels it.
{
  const registered = [];
  let cancels = 0;
  const every = (name, ms, fn, options) => {
    registered.push({ name, ms, fn, unref: options?.unref !== false });
    return () => {
      cancels += 1;
    };
  };
  let listed = 0;
  let psFail = false;
  const build = (intervalMs) => createLeakMonitor({
    reportSystem: () => {},
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    listCwdsForPids: async () => [],
    selfPid: 999999,
    autoKill: false,
    kill: () => {},
    listProcesses: async () => {
      listed += 1;
      if (psFail) throw new Error("ps blew up");
      return "";
    },
    ...(intervalMs === undefined ? {} : { intervalMs }),
    every,
  });
  const monitor = build(undefined);
  monitor.start();
  monitor.start();
  await sleep(5);
  check(
    "timer: start() registers leak.sweep once, at the 5 min default, unref'd, and sweeps at once",
    registered.length === 1 && registered[0].name === "leak.sweep" && registered[0].ms === 300000 &&
      registered[0].unref && listed === 1,
    JSON.stringify({ registered: registered.map(({ name, ms, unref }) => [name, ms, unref]), listed }),
  );
  psFail = true;
  const tick = registered[0].fn();
  let settled = "pending";
  await Promise.resolve(tick).then(() => { settled = "resolved"; }, () => { settled = "rejected"; });
  check("timer: a tick hands every() the sweep's promise, which resolves even when ps fails",
    typeof tick?.then === "function" && settled === "resolved" && listed === 2, JSON.stringify({ settled, listed }));
  psFail = false;
  monitor.stop();
  monitor.stop();
  check("timer: stop() cancels it (once)", cancels === 1, `cancels=${cancels}`);
  build(400).start();
  check("timer: a short intervalMs keeps the 5 s floor", registered.at(-1)?.ms === 5000, JSON.stringify(registered.at(-1)?.ms));
}

// ---- monitor lifecycle (notify tier) -----------------------------------------
{
  const reported = [];
  const cleared = [];
  let psOut = PS_FIXTURE;
  let psFail = false;
  const kills = [];
  const monitor = createLeakMonitor({
    reportSystem: (c) => reported.push(c),
    clearSystem: (k) => cleared.push(k),
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: true,
    listCwdsForPids: async () => [], // no cwd info -> not obviously ours -> never kill
    kill: (pid, sig) => kills.push([pid, sig]),
    listProcesses: async () => {
      if (psFail) throw new Error("ps blew up");
      return psOut;
    },
  });

  await monitor.sweep(); // 1
  check(
    "monitor: leaked-daemons card on sweep 1",
    reported.some((c) => c.type === "leaked-daemons" && c.title.startsWith("1 leaked")),
  );
  await monitor.sweep(); // 2
  check(
    "monitor: no runaway card before the streak confirms (2 sweeps)",
    !reported.some((c) => c.type === "runaway-process"),
  );
  await monitor.sweep(); // 3 — cardStreak reached
  const runawayCards = reported.filter((c) => c.type === "runaway-process");
  check("monitor: runaway card on sweep 3", runawayCards.length === 1 && runawayCards[0].key === "runaway-123");
  check("monitor: runaway card is action-priority", runawayCards[0]?.priority === "action");
  check(
    "monitor: runaway body carries NO timestamp (restart-stable)",
    runawayCards[0] && !/\d{4}-\d{2}-\d{2}T/.test(runawayCards[0].body + runawayCards[0].title),
  );
  check("monitor: unknown provenance is never auto-killed", kills.length === 0);

  await monitor.sweep(); // 4: same state — body must be byte-stable
  const runaway4 = reported.filter((c) => c.type === "runaway-process");
  check(
    "monitor: persistent condition re-reports byte-identical body",
    runaway4.length === 2 && runaway4[0].body === runaway4[1].body && runaway4[0].title === runaway4[1].title,
  );
  check(
    "monitor: unchanged leak count does NOT re-report",
    reported.filter((c) => c.type === "leaked-daemons").length === 1,
  );

  // Count increase re-reports; decrease stays silent.
  const MORE =
    PS_FIXTURE +
    "\n 8881 1 8881 0.0 3:00:00 ??   node ptyhost.js --id g --sock /tmp/rv-probe-Y/state/ptyhost/g.sock" +
    "\n 8882 1 8882 0.0 3:00:00 ??   node ptyhost.js --id h --sock /tmp/rv-probe-Y/state/ptyhost/h.sock";
  psOut = MORE;
  await monitor.sweep();
  const leakCards = reported.filter((c) => c.type === "leaked-daemons");
  check("monitor: leak count increase re-reports", leakCards.length === 2 && leakCards[1].title.startsWith("3 leaked"));
  psOut = PS_FIXTURE;
  await monitor.sweep();
  check(
    "monitor: leak count decrease stays silent",
    reported.filter((c) => c.type === "leaked-daemons").length === 2,
  );

  psFail = true;
  const clearsBefore = cleared.length;
  await monitor.sweep();
  check("monitor: failed ps scan clears nothing", cleared.length === clearsBefore);
  psFail = false;

  // Hysteresis: ONE missing sweep must not clear the card...
  psOut = "";
  await monitor.sweep();
  check("monitor: single miss does not clear (flap hysteresis)", !cleared.includes("runaway-123"));
  // ...the second consecutive miss does.
  await monitor.sweep();
  check(
    "monitor: clears both cards after two consecutive misses",
    cleared.includes("leaked-daemons") && cleared.includes("runaway-123"),
  );
}

// ---- auto-kill tier (obviously wrong only) -----------------------------------
{
  const WT_ROOT = "/wtroot";
  const YES = " 321 1 321 97.0 45:00 ??   yes";
  const CLAUDE = " 654 1 654 99.0 45:00 ??   /opt/homebrew/bin/claude --settings x";
  const CURSOR = " 655 1 655 99.0 45:00 ??   /Users/you/.local/bin/agent --yolo";
  const ELSEWHERE = " 777 1 777 99.0 45:00 ??   python3 train.py";
  const cwdMap = { 321: "/wtroot/req-abc-1", 654: "/wtroot/req-abc-1", 655: "/wtroot/req-abc-1", 777: "/Users/j/train" };
  let psRows = [YES, CLAUDE, CURSOR, ELSEWHERE];
  const t = { reported: [], cleared: [], kills: [] };
  t.monitor = createLeakMonitor({
    reportSystem: (c) => t.reported.push(c),
    clearSystem: (k) => t.cleared.push(k),
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: true,
    worktreesRoot: WT_ROOT,
    listCwdsForPids: async (pids) =>
      pids.filter((p) => cwdMap[p]).map((p) => ({ pid: p, cwd: cwdMap[p] })),
    kill: (pid, sig) => {
      t.kills.push([pid, sig]);
      psRows = psRows.filter((row) => !row.includes(` ${pid} 1 `)); // a killed process dies
    },
    listProcesses: async () => psRows.join("\n"),
  });
  await t.monitor.sweep();
  await t.monitor.sweep();
  check("auto-kill: nothing dies before the sustained streak", t.kills.length === 0);
  await t.monitor.sweep(); // hiStreak reaches 3
  check(
    "auto-kill: worktree-rooted `yes` at ≥90% x3 is killed",
    t.kills.some(([pid, sig]) => pid === 321 && sig === "SIGKILL"),
  );
  check(
    "auto-kill: claude is NEVER auto-killed even in a worktree at 99%",
    !t.kills.some(([pid]) => pid === 654),
  );
  check(
    "auto-kill: cursor agent is NEVER auto-killed even in a worktree at 99%",
    !t.kills.some(([pid]) => pid === 655),
  );
  check(
    "auto-kill: non-provenance cwd is notify-only",
    !t.kills.some(([pid]) => pid === 777) &&
      t.reported.some((c) => c.type === "runaway-process" && c.key === "runaway-777"),
  );
  check(
    "auto-kill: clears the warning without a success notification",
    t.cleared.includes("runaway-321") && !t.reported.some((c) => c.type === "runaway-killed"),
  );

  // pid reuse: same pid, different command -> the old streak must not convict.
  const reuseReported = [];
  let phase = " 900 1 900 95.0 1:00 ??   old-burner";
  const reuseMonitor = createLeakMonitor({
    reportSystem: (c) => reuseReported.push(c),
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    listProcesses: async () => phase,
  });
  await reuseMonitor.sweep();
  await reuseMonitor.sweep();
  phase = " 900 1 900 95.0 0:10 ??   fresh-different-process";
  await reuseMonitor.sweep(); // would be streak 3 without the identity guard
  check(
    "pid reuse: command change resets the streak (no card)",
    !reuseReported.some((c) => c.type === "runaway-process"),
  );
}

// ---- daemon-specific runaway advice ------------------------------------------
{
  const reported = [];
  const stormPs =
    " 4242 1 4242 99.0 2:00:00 ??   /opt/homebrew/bin/node ptyhost.js --id s --sock /Users/j/rv/.logs/ptyhost/s.sock";
  const monitor = createLeakMonitor({
    reportSystem: (c) => reported.push(c),
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: true,
    listCwdsForPids: async () => [],
    kill: () => {
      throw new Error("must not kill a daemon");
    },
    listProcesses: async () => stormPs,
  });
  for (let i = 0; i < 3; i++) await monitor.sweep();
  const card = reported.find((c) => c.type === "runaway-process");
  check(
    "monitor: pegged LIVE daemon gets the reconnect-storm recovery, not bare kill advice",
    Boolean(card) && /reload/.test(card.body) && /daemon/.test(card.body),
  );
}

// ---- stale persisted card cleanup (restart survival) ------------------------
{
  const cleared = [];
  const monitor = createLeakMonitor({
    reportSystem: () => {},
    clearSystem: (k) => cleared.push(k),
    listSystemCards: () => [{ id: "system:runaway-55555", type: "runaway-process" }],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    listProcesses: async () => "",
  });
  await monitor.sweep();
  check("monitor: stale card from a previous server life is cleared", cleared.includes("runaway-55555"));
}

// ---- parseLsofCwd -----------------------------------------------------------
const cwds = parseLsofCwd("p100\nn/a/b\np200\nn/c/d\ngarbage\n");
check("parseLsofCwd", cwds.length === 2 && cwds[0].pid === 100 && cwds[1].cwd === "/c/d");

// ---- computeStrayKillPlan ---------------------------------------------------
{
  const planProcs = parsePsList(
    [
      " 10 1 500 0.0 1:00 ??   yes", // stray, own group alone
      " 11 1 501 0.0 1:00 ??   zsh -c wrapper", // stray sharing pgid 501 with the server
      " 14 1 501 0.0 1:00 ??   node server.js", // protected (the server), pgid 501
      " 15 1 515 0.0 1:00 ttys009 -zsh", // user's interactive shell cd'd into the worktree
      " 16 1 500 0.0 1:00 ??   yes", // second stray in group 500
    ].join("\n"),
  );
  const plan = computeStrayKillPlan({
    cwds: [
      { pid: 10, cwd: "/wt/run-1" },
      { pid: 11, cwd: "/wt/run-1/sub" },
      { pid: 12, cwd: "/wt/run-10" }, // sibling prefix — not a victim
      { pid: 13, cwd: "/elsewhere" },
      { pid: 14, cwd: "/wt/run-1" }, // protected pid
      { pid: 15, cwd: "/wt/run-1" }, // tty-attached — protected
      { pid: 16, cwd: "/wt/run-1" },
      { pid: 99, cwd: "/wt/run-1" }, // absent from ps snapshot — skipped
    ],
    procs: planProcs,
    worktreePath: "/wt/run-1",
    protectPids: new Set([14]),
  });
  check(
    "kill plan: victims by cwd, prefix-safe",
    plan.pids.length === 3 && [10, 11, 16].every((p) => plan.pids.includes(p)),
    JSON.stringify(plan.pids),
  );
  check("kill plan: protected pid skipped", !plan.pids.includes(14));
  check("kill plan: tty-attached session is never a victim", !plan.pids.includes(15));
  check("kill plan: pid missing from ps snapshot is never blind-fired", !plan.pids.includes(99));
  check(
    "kill plan: group-kill only wholly-victim pgids (server-sharing group spared)",
    plan.pgids.includes(500) && !plan.pgids.includes(501),
    JSON.stringify(plan.pgids),
  );
}

// ---- LIVE e2e: the incident, re-created -------------------------------------
{
  const wt = tmpDir("straywt", { reap: true });
  const bystanderDir = tmpDir("bystander", { reap: true });
  const stray = spawn("yes", [], { cwd: wt, detached: true, stdio: "ignore" });
  stray.unref();
  const bystander = spawn("sleep", ["120"], { cwd: bystanderDir, detached: true, stdio: "ignore" });
  bystander.unref();
  try {
    await sleep(300);

    const victims = await sweepStrayProcesses({ worktreePath: wt, log: { warn: () => {} } });
    await sleep(300);

    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    check(
      "e2e: sweep reports the stray",
      victims.some((v) => v.pid === stray.pid),
      JSON.stringify(victims),
    );
    check("e2e: detached stray is dead", !alive(stray.pid));
    check("e2e: innocent process rooted elsewhere survives", alive(bystander.pid));
  } finally {
    // The probe must never leak its own fixtures — the first version of this
    // e2e leaked its `yes` on an assertion failure and the leak monitor
    // (correctly) carded it 40 minutes later.
    for (const p of [stray.pid, bystander.pid]) {
      try {
        process.kill(p, "SIGKILL");
      } catch {}
    }
    fs.rmSync(wt, { recursive: true, force: true });
    fs.rmSync(bystanderDir, { recursive: true, force: true });
  }
}

// ---- runaway card enrichment (describeCwd provenance) -----------------------
{
  const reported = [];
  let describeCalls = 0;
  const HOT = " 4321 1 4321 96.0 30:00 ??   /Users/j/wt/req-abc-2/node script.js";
  const monitor = createLeakMonitor({
    reportSystem: (c) => reported.push(c),
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    listCwdsForPids: async (pids) => pids.map((p) => ({ pid: p, cwd: "/Users/j/wt/req-abc-2" })),
    describeCwd: (cwd) => {
      describeCalls++;
      return cwd === "/Users/j/wt/req-abc-2"
        ? {
            origin: "request",
            name: "Fix the thing",
            label: 'Originated from request "Fix the thing"',
            detail: "run 2",
          }
        : null;
    },
    listProcesses: async () => HOT,
  });
  for (let i = 0; i < 5; i++) await monitor.sweep();
  const card = reported.find((c) => c.type === "runaway-process");
  check("enrich: body names the origin", Boolean(card) && /Originated from request "Fix the thing" \(run 2\)/.test(card.body));
  check(
    "enrich: title leads with the origin identity (not just a pid)",
    Boolean(card) && card.title === 'Runaway process — request "Fix the thing" (pid 4321)',
  );
  check(
    "enrich: raw carries pid+cwd+origin+killable",
    card?.raw?.pid === 4321 &&
      card.raw.cwd === "/Users/j/wt/req-abc-2" &&
      card.raw.origin === "request" &&
      card.raw.killable === true,
  );
  const runaways = reported.filter((c) => c.type === "runaway-process");
  check(
    "enrich: enriched body stays byte-stable across sweeps",
    runaways.length >= 2 && runaways.every((c) => c.body === runaways[0].body),
  );
  check("enrich: describeCwd resolved once per pid (cached on tracker)", describeCalls === 1);
}

// ---- benign macOS system daemon: OUT OF SCOPE, never carded -----------------
// A tty-less launchd-orphaned daemon burning CPU that describeCwd classifies as
// origin:"system" (mediaanalysisd, Docker's VM, …) is not report-viewer's and is
// not user-actionable, so the monitor must NOT card it — only OUR runaways
// (workspace/request/ptyhost/unknown) surface. A stale card from a prior server
// life is proactively cleared.
{
  const reported = [];
  const cleared = [];
  const HOT =
    " 5200 1 5200 97.0 45:00 ??   /System/Library/PrivateFrameworks/MediaAnalysis.framework/Versions/A/mediaanalysisd";
  const monitor = createLeakMonitor({
    reportSystem: (c) => reported.push(c),
    clearSystem: (k) => cleared.push(k),
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    listCwdsForPids: async (pids) => pids.map((p) => ({ pid: p, cwd: null })),
    describeCwd: () => ({
      origin: "system",
      name: "mediaanalysisd",
      label: "This is a macOS system process (mediaanalysisd), not a report-viewer workspace",
      hint: "Killing it is usually safe — launchd relaunches it.",
    }),
    listProcesses: async () => HOT,
  });
  for (let i = 0; i < 5; i++) await monitor.sweep();
  check(
    "system daemon: never carded (out of scope, not user-actionable)",
    !reported.some((c) => c.type === "runaway-process"),
  );
  check("system daemon: any stale card for its pid is cleared", cleared.includes("runaway-5200"));
}

// ---- system-origin runaway cannot authorize a manual kill --------------------
// A system daemon reaches the card streak (it IS a tty-less launchd orphan burning
// CPU) but is deliberately never carded. killRunaway must refuse it: a raw streak
// is not consent, and killing it only makes launchd respawn it. Before the fix
// (flaggedByTracker = streak >= cardStreak) this pid WOULD have been SIGKILLed.
{
  const kills = [];
  const HOT =
    " 5300 1 5300 97.0 45:00 ??   /System/Library/PrivateFrameworks/MediaAnalysis.framework/Versions/A/mediaanalysisd";
  const monitor = createLeakMonitor({
    reportSystem: () => {},
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    listCwdsForPids: async (pids) => pids.map((p) => ({ pid: p, cwd: null })),
    describeCwd: () => ({
      origin: "system",
      name: "mediaanalysisd",
      label: "This is a macOS system process (mediaanalysisd)",
    }),
    kill: (pid, sig) => kills.push([pid, sig]),
    listProcesses: async () => HOT,
  });
  for (let i = 0; i < 5; i++) await monitor.sweep();
  const r = await monitor.killRunaway(5300);
  check(
    "kill: a system-origin runaway (streak reached, never carded) is refused",
    r.ok === false && r.reason === "not-flagged",
  );
  check("kill: a system-origin refusal never signals", kills.length === 0);
}

// describeCwd that throws -> fail-open (still cards, no enrichment, still stable)
{
  const reported = [];
  const monitor = createLeakMonitor({
    reportSystem: (c) => reported.push(c),
    clearSystem: () => {},
    listSystemCards: () => [],
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    listCwdsForPids: async (pids) => pids.map((p) => ({ pid: p, cwd: "/x" })),
    describeCwd: () => {
      throw new Error("boom");
    },
    listProcesses: async () => " 4322 1 4322 96.0 30:00 ??   python3 boom.py",
  });
  for (let i = 0; i < 3; i++) await monitor.sweep();
  check(
    "enrich: describeCwd throw is swallowed (card still fires)",
    reported.some((c) => c.type === "runaway-process" && c.key === "runaway-4322"),
  );
}

// ---- manual kill (the FE Kill button / killRunaway) -------------------------
{
  const reported = [];
  const cleared = [];
  const kills = [];
  const cardsStore = [];
  const applyReport = (c) => {
    reported.push(c);
    const id = `system:${c.key}`;
    const rec = { id, type: c.type, raw: c.raw };
    const ex = cardsStore.find((x) => x.id === id);
    if (ex) Object.assign(ex, rec);
    else cardsStore.push(rec);
  };
  let psRows = [" 5150 1 5150 97.0 20:00 ??   python3 runaway.py"];
  const monitor = createLeakMonitor({
    reportSystem: applyReport,
    clearSystem: (k) => {
      cleared.push(k);
      const i = cardsStore.findIndex((x) => x.id === `system:${k}`);
      if (i >= 0) cardsStore.splice(i, 1);
    },
    listSystemCards: () => cardsStore,
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    kill: (pid, sig) => {
      kills.push([pid, sig]);
      psRows = psRows.filter((r) => !r.includes(` ${pid} 1 `));
    },
    listProcesses: async () => psRows.join("\n"),
  });

  const r0 = await monitor.killRunaway(5150);
  check("kill: refuses a pid with no card (not flagged)", r0.ok === false && r0.reason === "not-flagged");
  check("kill: an unflagged refusal never signals", kills.length === 0);

  for (let i = 0; i < 3; i++) await monitor.sweep();
  check("kill: card exists once the streak confirms", cardsStore.some((c) => c.id === "system:runaway-5150"));

  const r1 = await monitor.killRunaway(5150);
  check("kill: a flagged pid is SIGKILLed", r1.ok && r1.killed && kills.some(([p, s]) => p === 5150 && s === "SIGKILL"));
  check("kill: the warning card is cleared", cleared.includes("runaway-5150"));
  check(
    "kill: successful completion posts no follow-up notification",
    !reported.some((c) => c.type === "runaway-killed") &&
      !cardsStore.some((c) => c.type === "runaway-killed"),
  );

  const r2 = await monitor.killRunaway(5150);
  check("kill: a second kill is a no-op once the card is cleared", r2.ok === false && r2.reason === "not-flagged");
}

// A failed signal leaves the original warning live, which is the user-visible
// failure surface; only a confirmed successful kill clears it.
{
  const cleared = [];
  const cardsStore = [
    { id: "system:runaway-5151", type: "runaway-process", raw: { liveCommand: "python3 runaway.py" } },
  ];
  const monitor = createLeakMonitor({
    reportSystem: () => {},
    clearSystem: (key) => cleared.push(key),
    listSystemCards: () => cardsStore,
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    kill: () => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    },
    listProcesses: async () => " 5151 1 5151 97.0 20:00 ??   python3 runaway.py",
  });
  const result = await monitor.killRunaway(5151);
  check(
    "kill: a signal failure leaves the original warning active",
    result.ok === false && result.reason === "kill-failed" && !cleared.includes("runaway-5151"),
  );
}

// alreadyGone: a flagged pid whose process already died before the click gets
// its stale card cleared, and is never signalled.
{
  const cleared = [];
  const kills = [];
  const cardsStore = [
    { id: "system:runaway-7000", type: "runaway-process", raw: { liveCommand: "yes" } },
  ];
  const monitor = createLeakMonitor({
    reportSystem: () => {},
    clearSystem: (k) => cleared.push(k),
    listSystemCards: () => cardsStore,
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    kill: (pid, sig) => kills.push([pid, sig]),
    listProcesses: async () => "", // pid 7000 no longer in the process table
  });
  const r = await monitor.killRunaway(7000);
  check(
    "kill: a flagged-but-already-dead pid clears the card without signalling",
    r.ok && r.killed === false && r.alreadyGone === true && kills.length === 0 && cleared.includes("runaway-7000"),
  );
}

// pid-reuse guard: a flagged pid now hosting a DIFFERENT command must never be
// signalled (the stale card is dropped instead).
{
  const cleared = [];
  const kills = [];
  const cardsStore = [
    { id: "system:runaway-6001", type: "runaway-process", raw: { liveCommand: "old-burner --x" } },
  ];
  const monitor = createLeakMonitor({
    reportSystem: () => {},
    clearSystem: (k) => cleared.push(k),
    listSystemCards: () => cardsStore,
    livePtyhostDir: LIVE,
    listUnixSockets: async () => "", // hermetic: never shell out to lsof
    selfPid: 999999,
    autoKill: false,
    kill: (pid, sig) => kills.push([pid, sig]),
    listProcesses: async () => " 6001 1 6001 3.0 0:05 ??   totally-different-proc",
  });
  const r = await monitor.killRunaway(6001);
  check(
    "kill: refuses a recycled pid (command mismatch) and clears the stale card",
    r.ok === false && r.reason === "pid-reused" && kills.length === 0 && cleared.includes("runaway-6001"),
  );
}

// ---- cleanLeakedDaemons: the leaked-daemons card's Clean up button -----------
// A simulated process table: HOSTS_PS plus a RUNNING probe server's dir in
// residue space (rv-probe-live, `y` attached unless that server is
// mid-restart: `probeDetached` until `probeBackAt`, or `probeDown(clock)`).
// SIGTERM ends the dtach master at once and ptyhost `a` 2s later (a real
// ptyhost's teardown, inside the 3s grace); ptyhost `b` ignores it (wedged)
// and needs the SIGKILL. lsof answers from the same table; the dev server's
// `e` is attached unless `devDetached` (stopped). `psFails`/`lsofFails` may be
// a predicate of the clock; `events` are [{at, fn}] applied by ps at `at`.
const PROBE_LIVE = "/var/T/rv-probe-live";
const SIM_PS = [
  ...HOSTS_PS,
  ...parsePsList(
    [
      ` 801 1 801 0.0 14:00:00 ??   node ptyhost.js --id x --sock ${PROBE_LIVE}/ptyhost/x.sock`,
      ` 802 1 802 0.0 14:00:00 ??   node ptyhost.js --id y --sock ${PROBE_LIVE}/ptyhost/y.sock`,
    ].join("\n"),
  ),
];
function leakSim({ termGraceMs = 3000, scopeRoot = null } = {}) {
  const sim = {
    table: new Map(SIM_PS.map((p) => [p.pid, p])),
    signals: [],
    reported: [],
    cleared: [],
    cards: [],
    devDetached: false,
    probeDetached: false,
    probeBackAt: null,
    probeDown: null,
    lsofFails: false,
    lsofGate: null,
    psFails: false,
    onTerm: null,
    pendingTerm: new Set(),
    exitAt: new Map(),
    events: [],
    clock: 0,
  };
  const failing = (flag) => (typeof flag === "function" ? flag(sim.clock) : flag);
  const line = (p) => ` ${p.pid} ${p.ppid} ${p.pgid} 0.0 ${p.etimeSec >= 3600 ? "14:00:00" : "0:20"} ??   ${p.command}`;
  sim.monitor = createLeakMonitor({
    reportSystem: (c) => {
      sim.reported.push(c);
      sim.cards = [{ id: `system:${c.key}`, type: c.type, state: "unread", raw: c.raw }];
    },
    clearSystem: (k) => {
      sim.cleared.push(k);
      sim.cards = sim.cards.filter((c) => c.id !== `system:${k}`);
    },
    listSystemCards: () => sim.cards,
    log: { warn() {}, info() {}, log() {} },
    livePtyhostDir: LIVE,
    tempRoots: TEMP_ROOTS,
    scopeRoot,
    selfPid: 999999,
    autoKill: false,
    listProcesses: async () => {
      if (failing(sim.psFails)) throw new Error("ps blew up");
      // Hosts SIGTERMed one poll ago that honour it are gone by now.
      for (const pid of sim.pendingTerm) sim.table.delete(pid);
      sim.pendingTerm.clear();
      for (const [pid, at] of sim.exitAt) {
        if (sim.clock >= at) {
          sim.table.delete(pid);
          sim.exitAt.delete(pid);
        }
      }
      for (const event of sim.events.filter((e) => sim.clock >= e.at)) {
        sim.events.splice(sim.events.indexOf(event), 1);
        event.fn();
      }
      return [...sim.table.values()].map(line).join("\n");
    },
    listUnixSockets: async (pidList) => {
      if (sim.lsofGate) {
        const gate = sim.lsofGate;
        sim.lsofGate = null;
        await gate;
      }
      if (failing(sim.lsofFails)) throw new Error("lsof blew up");
      let out = "";
      for (const pid of pidList) {
        const host = classifyForeignTerminalHosts([sim.table.get(pid)].filter(Boolean), {
          liveStateDir: LIVE_STATE,
        })[0];
        if (!host) continue;
        const probeDown = sim.probeDown
          ? sim.probeDown(sim.clock)
          : sim.probeDetached && (sim.probeBackAt == null || sim.clock < sim.probeBackAt);
        const attached = (pid === 302 && !sim.devDetached) || (pid === 802 && !probeDown);
        out += `p${pid}\nf17\nn${host.sockPath}\n` + (attached ? `f20\nn${host.sockPath}\n` : "");
      }
      return out;
    },
    kill: (pid, sig) => {
      if (!sim.table.has(pid)) {
        const error = new Error("ESRCH");
        error.code = "ESRCH";
        throw error;
      }
      sim.signals.push([pid, sig]);
      if (sig === "SIGTERM" && sim.onTerm) sim.onTerm(pid);
      if (sig === "SIGKILL" || pid === 203) sim.table.delete(pid);
      else if (pid === 201) sim.exitAt.set(pid, sim.clock + 2000);
      else if (pid !== 202 && pid !== 811) sim.pendingTerm.add(pid);
    },
    sleep: async (ms) => {
      sim.clock += ms;
    },
    now: () => sim.clock,
    termGraceMs,
    termPollMs: 250,
  });
  return sim;
}
const sigs = (sim, sig) => sim.signals.filter(([, s]) => s === sig).map(([p]) => p).sort().join(",");
const NEVER = [301, 302, 401, 501, 601, 801, 802];
{
  const sim = leakSim();
  const refused = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: refused while no leaked-daemons card is live, nothing signalled",
    refused.ok === false && refused.reason === "not-flagged" && sim.signals.length === 0,
  );
  await sim.monitor.sweep();
  const card = sim.reported.find((c) => c.type === "leaked-daemons");
  check(
    "clean: the card counts only daemons whose server is gone",
    card?.title === "2 leaked terminal daemons" && card?.raw?.cleanable === 2,
    JSON.stringify(card?.raw),
  );
  check("clean: the card points at its Clean up button", /Clean up button/.test(card?.body || ""));
  const busyOther = sim.monitor.cleanLeakedDaemons();
  const busy = await sim.monitor.cleanLeakedDaemons();
  check("clean: a second concurrent click is refused as busy", busy.ok === false && busy.reason === "busy");
  const r = await busyOther;
  check(
    "clean: SIGTERMs the dead dir's daemons + dtach master; only the wedged one is SIGKILLed (2s teardown is inside the grace)",
    sigs(sim, "SIGTERM") === "201,202,203" && sigs(sim, "SIGKILL") === "202",
    JSON.stringify(sim.signals),
  );
  check(
    "clean: never signals a running server (dev or probe), a young harness, the user's dtach, or the live dir",
    !sim.signals.some(([pid]) => NEVER.includes(pid)),
  );
  check(
    "clean: reports the result and clears the card",
    r.ok === true && r.killed === 3 && r.forced === 1 && r.cleared === true && sim.cleared.includes("leaked-daemons"),
    JSON.stringify(r),
  );
}
{
  // A probe server restarts around the click (every link down from the click
  // for 5s): one orphaned sighting is not proof, and the second one, 15s
  // later, sees it attached again.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.probeDetached = true;
  sim.probeBackAt = 5000;
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a residue dir orphaned only at the click survives (second sighting ≥15s later sees it attached)",
    !sim.signals.some(([pid]) => pid === 801 || pid === 802) && sim.clock >= 15000,
    `${JSON.stringify(sim.signals)} clock=${sim.clock}`,
  );
  check("clean: the dead dir is still cleaned around it", r.killed === 3 && r.cleared === true, JSON.stringify(r));
}
{
  // The probe server is restarting at the sweep AND at a click 2s later, and
  // is back 8s after the sweep: two sightings inside one restart window are
  // not proof — the cleanup waits for one ≥orphanProofMs after the first.
  const sim = leakSim();
  sim.probeDetached = true;
  sim.probeBackAt = 8000;
  await sim.monitor.sweep();
  sim.clock = 2000;
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: two orphaned sightings inside one restart window are not proof (waits out orphanProofMs)",
    !sim.signals.some(([pid]) => pid === 801 || pid === 802) && sim.clock >= 15000,
    `${JSON.stringify(sim.signals)} clock=${sim.clock}`,
  );
  check("clean: the dead dir is cleaned after the proof wait", sigs(sim, "SIGTERM") === "201,202,203", JSON.stringify(r));
}
{
  // A stopped dev server (.dev-state, not residue): carded with its own advice,
  // never killed; after the residue is cleaned the card re-reports what
  // remains instead of silently restoring a stale count.
  const sim = leakSim();
  sim.devDetached = true;
  await sim.monitor.sweep();
  const card = sim.reported.at(-1);
  check(
    "clean: a stopped dev server's daemons are carded as not probe residue",
    card?.title === "4 leaked terminal daemons" &&
      card?.raw?.cleanable === 2 &&
      /2 in \/Users\/j\/rv-wt\/x\/\.dev-state: not probe residue/.test(card?.body || ""),
    card?.body,
  );
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: its daemons are never signalled, even orphaned at both sightings",
    !sim.signals.some(([pid]) => pid === 301 || pid === 302) && sigs(sim, "SIGTERM") === "201,202,203",
    JSON.stringify(sim.signals),
  );
  const after = sim.reported.at(-1);
  check(
    "clean: a partial result is not 'cleared', and the card re-reports the real remainder",
    r.ok === true && r.cleared === false && r.remaining === 2 &&
      after?.title === "2 leaked terminal daemons" && after?.raw?.cleanable === 0,
    `${JSON.stringify(r)} ${after?.title} ${JSON.stringify(after?.raw)}`,
  );
  const again = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a click with only non-residue left kills nothing and says why",
    again.ok === false && again.reason === "not-probe-residue" && sim.signals.length === 4,
    JSON.stringify(again),
  );
}
{
  // A residue dir that crossed the age gate after the last sweep: the click
  // is its first sighting, so the same click proves and cleans it too.
  const sim = leakSim();
  await sim.monitor.sweep();
  const late = parsePsList(
    ` 811 1 811 0.0 14:00:00 ??   node ptyhost.js --id l --sock /var/T/rv-probe-late/ptyhost/l.sock`,
  )[0];
  sim.table.set(811, late);
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: one click also covers a dead dir no sweep has seen yet (after the proof wait)",
    sigs(sim, "SIGTERM") === "201,202,203,811" && r.cleared === true,
    `${JSON.stringify(sim.signals)} ${JSON.stringify(r)}`,
  );
}
{
  // pid reuse between the sweep and the click: 201 now runs something that
  // is not a terminal host at all. (A recycled pid that is itself an orphaned
  // host in a residue dir is just a new first sighting, proven by the wait.)
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.table.set(201, { ...sim.table.get(201), command: "/usr/bin/some-other-tool --serve" });
  await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a pid recycled by a non-host process since the sweep is never signalled",
    !sim.signals.some(([pid]) => pid === 201) && sigs(sim, "SIGTERM") === "202,203",
    JSON.stringify(sim.signals),
  );
}
{
  // pid reuse inside the SIGTERM grace: the wedged 202 exits and its pid is
  // recycled by an unrelated process before the SIGKILL decision.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.onTerm = (pid) => {
    if (pid === 202) sim.table.set(202, { ...sim.table.get(202), command: "unrelated --proc" });
  };
  await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a pid recycled during the grace is never SIGKILLed",
    sigs(sim, "SIGKILL") === "",
    JSON.stringify(sim.signals),
  );
}
{
  // ps fails once the SIGTERMs are out: identity can't be re-verified, so no SIGKILL.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.onTerm = () => {
    sim.psFails = true;
  };
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: no SIGKILL without a fresh ps to re-verify identity",
    sigs(sim, "SIGKILL") === "" && sigs(sim, "SIGTERM") === "201,202,203" && r.cleared === false,
    `${JSON.stringify(sim.signals)} ${JSON.stringify(r)}`,
  );
}
{
  // A periodic sweep that read ps BEFORE the cleanup and finishes after it
  // must not revive the card the cleanup just cleared.
  const sim = leakSim();
  await sim.monitor.sweep();
  let release;
  sim.lsofGate = new Promise((resolve) => {
    release = resolve;
  });
  const staleSweep = sim.monitor.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  const r = await sim.monitor.cleanLeakedDaemons();
  const reportsAfterClean = sim.reported.length;
  release();
  await staleSweep;
  check(
    "clean: a sweep that scanned before the cleanup can't revive the cleared card",
    r.cleared === true && sim.reported.length === reportsAfterClean && sim.cards.length === 0,
    `${JSON.stringify(r)} reports ${reportsAfterClean}->${sim.reported.length} cards=${sim.cards.length}`,
  );
}
{
  // No socket evidence at the click: nothing is provable, nothing dies, card stays.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.lsofFails = true;
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a failed socket scan kills nothing and keeps the card",
    sim.signals.length === 0 && r.ok === false && r.reason === "unverified" && sim.cards.length === 1,
    JSON.stringify(r),
  );
}
{
  // A probe server that restarts every few minutes: a sweep lands in one
  // restart gap and the click in another, minutes later. The sweep's sighting
  // proves nothing about the time between, so the click samples on its own.
  const sim = leakSim();
  sim.probeDown = (t) => t < 4000 || (t >= 200000 && t < 204000);
  await sim.monitor.sweep();
  sim.clock = 200000;
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a sweep in one restart gap and a click in the next don't prove a running server dead",
    !sim.signals.some(([pid]) => pid === 801 || pid === 802) && r.killed === 3,
    `${JSON.stringify(sim.signals)} ${JSON.stringify(r)}`,
  );
}
{
  // Down at the click and again at the window's end, up in between: only a
  // sample taken mid-window sees it, so the proof must sample throughout.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.probeDown = (t) => t < 2000 || t >= 13000;
  await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a server attached at any moment of the window is spared (sampled throughout)",
    !sim.signals.some(([pid]) => pid === 801 || pid === 802) && sigs(sim, "SIGTERM") === "201,202,203",
    JSON.stringify(sim.signals),
  );
}
{
  // ps fails at one sample of the proof window: that host was unobserved, so unproven.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.psFails = (t) => t >= 5000 && t < 6000;
  const r = await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a failed ps at any proof sample breaks the proof (nothing signalled)",
    sim.signals.length === 0 && r.ok === false && r.reason === "unverified",
    `${JSON.stringify(sim.signals)} ${JSON.stringify(r)}`,
  );
}
{
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.lsofFails = (t) => t >= 9000 && t < 10000;
  await sim.monitor.cleanLeakedDaemons();
  check("clean: a failed socket scan at any proof sample breaks the proof", sim.signals.length === 0, JSON.stringify(sim.signals));
}
{
  // pid 201 is recycled mid-proof by another orphaned residue host: a new
  // process, never proven over the window, so never signalled.
  const sim = leakSim();
  await sim.monitor.sweep();
  sim.events.push({
    at: 7000,
    fn: () =>
      sim.table.set(201, {
        ...sim.table.get(201),
        command: "node ptyhost.js --id q --sock /var/T/rv-probe-other/ptyhost/q.sock",
      }),
  });
  await sim.monitor.cleanLeakedDaemons();
  check(
    "clean: a pid whose command changes during the proof is never signalled",
    !sim.signals.some(([pid]) => pid === 201) && sigs(sim, "SIGTERM") === "202,203",
    JSON.stringify(sim.signals),
  );
}
{
  // A failed socket scan makes every foreign daemon look leaked (the running
  // dev and probe servers' too): the card is left alone, and only a scan
  // failing three sweeps running cards fail-open.
  const sim = leakSim();
  await sim.monitor.sweep();
  const before = sim.reported.length;
  sim.lsofFails = true;
  await sim.monitor.sweep();
  await sim.monitor.sweep();
  check(
    "card: a failed socket scan doesn't inflate the card",
    sim.reported.length === before && sim.cards[0]?.raw?.count === 2,
    JSON.stringify(sim.reported.map((c) => c.title)),
  );
  await sim.monitor.sweep();
  check(
    "card: a socket scan failing three sweeps running cards fail-open",
    sim.reported.at(-1)?.title === "6 leaked terminal daemons",
    sim.reported.at(-1)?.title,
  );
}
{
  // The count doesn't grow but probe residue appears: the card is re-reported
  // so it gains its Clean up button.
  const sim = leakSim();
  const deadHosts = [201, 202, 203].map((pid) => sim.table.get(pid));
  for (const h of deadHosts) sim.table.delete(h.pid);
  sim.devDetached = true;
  await sim.monitor.sweep();
  check(
    "card: only a stopped dev server -> no cleanable residue",
    sim.reported.at(-1)?.raw?.cleanable === 0 && sim.reported.at(-1)?.raw?.count === 2,
  );
  sim.devDetached = false;
  for (const h of deadHosts) sim.table.set(h.pid, h);
  await sim.monitor.sweep();
  check(
    "card: same count but new cleanable residue in a new dir -> re-reported with it",
    sim.reported.length === 2 &&
      sim.reported.at(-1)?.raw?.cleanable === 2 &&
      JSON.stringify(sim.reported.at(-1)?.raw?.dirs) === JSON.stringify([DEAD]),
    JSON.stringify(sim.reported.map((c) => c.raw)),
  );
  sim.table.delete(202);
  await sim.monitor.sweep();
  check("card: a shrinking count alone is not re-reported", sim.reported.length === 2);
}
{
  // The scope seam: a monitor scoped to one root never even sees the rest.
  const sim = leakSim({ scopeRoot: DEAD });
  sim.devDetached = true;
  await sim.monitor.sweep();
  const card = sim.reported.at(-1);
  check(
    "scope: a scoped monitor cards and cleans only hosts under its root",
    JSON.stringify(card?.raw?.dirs) === JSON.stringify([DEAD]),
    JSON.stringify(card?.raw),
  );
  await sim.monitor.cleanLeakedDaemons();
  check("scope: nothing outside the root is signalled", sim.signals.every(([pid]) => pid >= 201 && pid <= 203));
}

finish("probe-leak-monitor");
