#!/usr/bin/env node
// probe-sleep-inhibitor.mjs — PURE probe for the agent sleep inhibitor
// (agent-activity.js createSleepInhibitor, phase 0 increment 0.8). `spawn`,
// `pmset` (the `pmset -g ps` stdout) and the clock are injected, or, for the
// production path, a platform adapter (platform.js) with a fake spawn and
// execFile is installed: no real caffeinate, systemd-inhibit or pmset ever
// runs, and no server boots.
//   - the argv per mode: "display" is the pre-0.8 `caffeinate -d -i -w <pid>`,
//     "ac" is `-i -w <pid>` (never -d), "off" none;
//   - pmsetOnAcPower over real-shaped `pmset -g ps` output: only 'AC Power';
//   - "off": no spawn and no pmset read; "display": spawns at once, never
//     reads pmset, one child however often it is held;
//   - "ac": reads pmset before each start (a burst shares one read), spawns
//     on AC, never on battery (or UPS, an empty read, a failing pmset); the
//     rescan (recheckPower) re-reads while the child runs, stops it on battery
//     and starts it again back on AC; a plain hold while it runs reads nothing;
//     a release while a read is in flight wins;
//   - a spawn error marks it unavailable (one warning, no further spawn); an
//     exit asks the caller to re-evaluate, never while shutting down;
//   - no `spawn` injected (production): the child is the installed adapter's
//     inhibitSleep, `caffeinate [-d] -i -w <pid>` on darwin and
//     `systemd-inhibit --what=[idle:]sleep … tail --pid=<pid> -f /dev/null` on
//     linux, and release kills it; with no `pmset` injected either, "ac" reads
//     `pmset -g ps` through the adapter's exec on darwin, and on linux (no
//     pmset) never holds;
//   - the wiring through the REAL createAgentActivity: an agent terminal holds
//     the Mac awake through updateSleepInhibitor, the SLEEP_INHIBITOR_RESCAN_MS
//     tick (start()) stops it on battery, no agent releases it, and without an
//     injected mode the isolated config ("off") never spawns;
//   - start()'s timers are named every() timers (5.26): a recording fake pins
//     agents.sleep-inhibitor-rescan alone without a task store, then
//     agents.signal-spool-replay and agents.hot-lane-floor in that order
//     (period, unref), stop() cancels all three, and under the real registry
//     timers() lists them, a re-start after stop() registers again and
//     stopAll() clears them.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("probe-sleep-inhibitor");
// config.js reads these at module evaluation: an isolated instance (so its
// SLEEP_INHIBITOR_MODE is "off" whatever this shell carries) and no env file.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");
const { createAgentActivity, createSleepInhibitor, pmsetOnAcPower, sleepInhibitorArgs } =
  await import("../agent-activity.js");
const { SLEEP_INHIBITOR_MODE } = await import("../config.js");
const { createPlatform, useDefaultPlatform } = await import("../platform.js");

const PID = 4242;
const AC = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t100%; charged; 0:00 remaining present: true\n";
const BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t81%; discharging; 5:02 remaining present: true\n";
const UPS = "Now drawing from 'UPS Power'\n";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => new Promise((resolve) => setImmediate(resolve));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A fake world: spawned children, the power source, pmset reads, a clock.
function fakeWorld({ power = AC } = {}) {
  const world = { spawns: [], pmsetReads: 0, power, clock: 0, warnings: [], exits: 0 };
  world.spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("exit", null, "SIGTERM"));
      return true;
    };
    world.spawns.push({ command, args, options, child });
    return child;
  };
  world.pmset = () => {
    world.pmsetReads += 1;
    return typeof world.power === "function" ? world.power() : Promise.resolve(world.power);
  };
  world.now = () => world.clock;
  world.logger = { warn: (...parts) => world.warnings.push(parts.join(" ")) };
  world.live = () => world.spawns.filter((entry) => !entry.child.killed);
  world.inhibitor = (mode, extra = {}) => createSleepInhibitor({
    mode, spawn: world.spawn, pmset: world.pmset, pid: PID, now: world.now, logger: world.logger,
    onChildExit: () => { world.exits += 1; }, ...extra,
  });
  return world;
}

// --- argv and the pmset parser ---------------------------------------------------
check("argv: display is the pre-0.8 caffeinate -d -i -w <pid>", same(sleepInhibitorArgs("display", PID), ["-d", "-i", "-w", "4242"]));
check("argv: ac is caffeinate -i -w <pid> (no -d)", same(sleepInhibitorArgs("ac", PID), ["-i", "-w", "4242"]));
check("argv: off (or any other mode) is none", ["off", "", undefined, "1"].every((mode) => sleepInhibitorArgs(mode, PID) === null));
check("pmsetOnAcPower: 'AC Power' is AC", pmsetOnAcPower(AC) === true);
check(
  "pmsetOnAcPower: battery, UPS, empty and garbage are not",
  [BATTERY, UPS, "", undefined, "Now drawing from 'AC"].every((stdout) => pmsetOnAcPower(stdout) === false),
);

// --- off ----------------------------------------------------------------------------
{
  const world = fakeWorld();
  const inhibitor = world.inhibitor("off");
  inhibitor.hold();
  inhibitor.hold({ recheckPower: true });
  await settle();
  check("off: disabled, no spawn, no pmset read", inhibitor.enabled === false && world.spawns.length === 0 && world.pmsetReads === 0);
}

// --- display: today's behaviour ---------------------------------------------------------
{
  const world = fakeWorld({ power: BATTERY });
  const inhibitor = world.inhibitor("display");
  inhibitor.hold();
  check(
    "display: spawns caffeinate -d -i -w <pid> at once, stdio ignored",
    world.spawns.length === 1 && world.spawns[0].command === "caffeinate" &&
      same(world.spawns[0].args, ["-d", "-i", "-w", "4242"]) && world.spawns[0].options?.stdio === "ignore" &&
      inhibitor.active === true,
    JSON.stringify(world.spawns.map((entry) => entry.args)),
  );
  inhibitor.hold();
  inhibitor.hold({ recheckPower: true });
  await settle();
  check("display: one child however often held, and pmset is never read (battery or not)",
    world.spawns.length === 1 && world.pmsetReads === 0);
  inhibitor.release();
  await settle();
  check("display: release kills it", world.spawns[0].child.killed === true && inhibitor.active === false);
  check("display: its exit asks the caller to re-evaluate", world.exits === 1);
}

// --- ac -------------------------------------------------------------------------------------
{
  const world = fakeWorld({ power: AC });
  const inhibitor = world.inhibitor("ac");
  inhibitor.hold();
  inhibitor.hold();
  inhibitor.hold();
  await settle();
  check(
    "ac on AC: a burst of holds reads pmset once and spawns one caffeinate -i -w <pid>",
    world.pmsetReads === 1 && world.spawns.length === 1 && same(world.spawns[0].args, ["-i", "-w", "4242"]),
    JSON.stringify({ reads: world.pmsetReads, argv: world.spawns.map((entry) => entry.args) }),
  );
  world.clock += 10_000;
  inhibitor.hold();
  await settle();
  check("ac: a plain hold while caffeinate runs reads nothing", world.pmsetReads === 1 && world.spawns.length === 1);

  // The rescan: unplugged -> stopped; plugged back in -> started again.
  world.power = BATTERY;
  inhibitor.hold({ recheckPower: true });
  await settle();
  check(
    "ac rescan on battery: re-reads pmset and stops caffeinate",
    world.pmsetReads === 2 && world.spawns[0].child.killed === true && inhibitor.active === false,
  );
  await settle();
  check("ac: the stop's exit asks the caller to re-evaluate", world.exits === 1);
  inhibitor.hold();
  await settle();
  check("ac on battery: a hold inside the cache window reuses the reading (no spawn, no read)",
    world.pmsetReads === 2 && world.live().length === 0);
  world.clock += 10_000;
  inhibitor.hold();
  await settle();
  check("ac on battery: a start re-reads pmset and still never spawns", world.pmsetReads === 3 && world.live().length === 0);
  world.power = AC;
  world.clock += 10_000;
  inhibitor.hold({ recheckPower: true });
  await settle();
  check(
    "ac rescan back on AC: starts caffeinate -i -w <pid> again",
    world.pmsetReads === 4 && world.live().length === 1 && same(world.live()[0].args, ["-i", "-w", "4242"]),
  );
  inhibitor.release();
  await settle();
  check("ac: release stops it", world.live().length === 0 && inhibitor.active === false);
}
{
  // Never on UPS, an empty read, or a pmset that throws or rejects.
  for (const [label, power] of [
    ["UPS power", UPS],
    ["an empty read", ""],
    ["a pmset that throws", () => { throw new Error("pmset: not found"); }],
    ["a pmset that rejects", () => Promise.reject(new Error("pmset: timed out"))],
  ]) {
    const world = fakeWorld({ power });
    world.inhibitor("ac").hold();
    await settle();
    check(`ac: ${label} is not AC (no spawn)`, world.pmsetReads === 1 && world.spawns.length === 0);
  }
}
{
  // A release while the read is in flight wins over the hold that started it.
  let resolveRead;
  const world = fakeWorld({ power: () => new Promise((resolve) => { resolveRead = resolve; }) });
  const inhibitor = world.inhibitor("ac");
  inhibitor.hold();
  await settle();
  inhibitor.release();
  resolveRead(AC);
  await settle();
  check("ac: a release during the pmset read means no spawn", world.pmsetReads === 1 && world.spawns.length === 0);
}

// --- failure and shutdown -------------------------------------------------------------------
{
  const world = fakeWorld();
  const inhibitor = world.inhibitor("display");
  inhibitor.hold();
  world.spawns[0].child.emit("error", Object.assign(new Error("spawn caffeinate ENOENT"), { code: "ENOENT" }));
  world.spawns[0].child.emit("exit", null, null);
  inhibitor.hold();
  check(
    "a spawn error marks it unavailable: one warning, disabled, no further spawn, no re-evaluation",
    world.warnings.length === 1 && inhibitor.enabled === false && world.spawns.length === 1 && world.exits === 0,
    JSON.stringify(world.warnings),
  );
}
{
  let shuttingDown = false;
  const world = fakeWorld();
  const inhibitor = world.inhibitor("display", { isShuttingDown: () => shuttingDown });
  inhibitor.hold();
  shuttingDown = true;
  inhibitor.release();
  await settle();
  inhibitor.hold();
  check("shutting down: the exit asks for nothing and a hold spawns nothing", world.exits === 0 && world.spawns.length === 1);
  const acWorld = fakeWorld();
  acWorld.inhibitor("ac", { isShuttingDown: () => true }).hold();
  await settle();
  check("shutting down: ac reads no pmset", acWorld.pmsetReads === 0 && acWorld.spawns.length === 0);
}

// --- no spawn injected: the platform adapter's inhibitSleep (the production path) ------------
{
  const LINUX_ARGV = (what) => [
    "systemd-inhibit", `--what=${what}`, "--who=scriptorium", "--why=AI agents are working", "--mode=block",
    "tail", "--pid=4242", "-f", "/dev/null",
  ];
  // An adapter whose spawn is the fake world's and whose execFile answers
  // `pmset -g ps` with `pmsetStdout`, or fails ENOENT (a missing pmset).
  function adapterWorld(platform, { pmsetStdout = null } = {}) {
    const world = fakeWorld({ power: AC });
    world.execs = [];
    world.adapter = createPlatform({
      platform,
      spawn: world.spawn,
      execFile: (command, args, options, callback) => {
        world.execs.push([command, ...args]);
        const error = pmsetStdout === null ? Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }) : null;
        setImmediate(() => callback(error, pmsetStdout ?? "", ""));
        return {};
      },
      execFileSync: () => { throw new Error("the sleep inhibitor never runs a sync exec"); },
    });
    useDefaultPlatform(world.adapter);
    return world;
  }
  try {
    for (const [platform, mode, argv] of [
      ["darwin", "display", ["caffeinate", "-d", "-i", "-w", "4242"]],
      ["darwin", "ac", ["caffeinate", "-i", "-w", "4242"]],
      ["linux", "display", LINUX_ARGV("idle:sleep")],
      ["linux", "ac", LINUX_ARGV("sleep")],
    ]) {
      const world = adapterWorld(platform);
      const inhibitor = createSleepInhibitor({ mode, pmset: world.pmset, pid: PID, now: world.now, logger: world.logger });
      inhibitor.hold();
      await sleep(5);
      const spawned = world.spawns.map((entry) => [entry.command, ...entry.args]);
      check(
        `no spawn injected (${platform}, ${mode}): the adapter's inhibitSleep spawns ${argv.slice(0, 2).join(" ")} … (stdio ignored, counted)`,
        spawned.length === 1 && same(spawned[0], argv) && world.spawns[0].options?.stdio === "ignore" &&
          inhibitor.active === true && world.adapter.spawnCounts()[argv[0]] === 1,
        JSON.stringify(spawned),
      );
      inhibitor.release();
      await settle();
      check(`no spawn injected (${platform}, ${mode}): release kills it`, world.spawns[0]?.child.killed === true && inhibitor.active === false);
    }
    {
      const world = adapterWorld("darwin", { pmsetStdout: AC });
      const inhibitor = createSleepInhibitor({ mode: "ac", pid: PID, now: world.now, logger: world.logger });
      inhibitor.hold();
      await sleep(5);
      check(
        "no pmset injected (darwin, ac): `pmset -g ps` through the adapter's exec, then caffeinate -i -w <pid>",
        same(world.execs, [["pmset", "-g", "ps"]]) && world.spawns.length === 1 && same(world.spawns[0].args, ["-i", "-w", "4242"]),
        JSON.stringify({ execs: world.execs, argv: world.spawns.map((entry) => entry.args) }),
      );
      inhibitor.release();
    }
    {
      const world = adapterWorld("linux");
      const inhibitor = createSleepInhibitor({ mode: "ac", pid: PID, now: world.now, logger: world.logger });
      inhibitor.hold();
      await sleep(5);
      check(
        "no pmset injected (linux, ac): pmset is missing, so ac never holds",
        same(world.execs, [["pmset", "-g", "ps"]]) && world.spawns.length === 0 && inhibitor.active === false,
        JSON.stringify({ execs: world.execs, spawns: world.spawns.length }),
      );
    }
  } finally {
    useDefaultPlatform(null);
  }
}

// --- the wiring through the real createAgentActivity -----------------------------------------
function activityWith(world, sleepInhibitor, extra = {}) {
  const terminals = new Map();
  const activity = createAgentActivity({
    registry: { terminals, saveTerminalRegistry: () => {}, readTerminalRegistry: () => [] },
    host: { sessionSocketPath: (session) => path.join(tmp, `${session.id}.sock`) },
    recovery: {},
    constants: { SLEEP_INHIBITOR_RESCAN_MS: 20 },
    sleepInhibitor,
    ...extra,
  });
  return { terminals, activity };
}
check("this probe's config is isolated: SLEEP_INHIBITOR_MODE is off", SLEEP_INHIBITOR_MODE === "off");
{
  const world = fakeWorld({ power: AC });
  const { terminals, activity } = activityWith(world, { mode: "ac", spawn: world.spawn, pmset: world.pmset, now: world.now, pid: PID });
  terminals.set("t1", { id: "t1", aiSession: { kind: "claude" } });
  activity.updateSleepInhibitor();
  await settle();
  check(
    "createAgentActivity (ac): an agent terminal holds caffeinate -i -w <pid>",
    world.spawns.length === 1 && same(world.spawns[0].args, ["-i", "-w", "4242"]),
    JSON.stringify(world.spawns.map((entry) => entry.args)),
  );
  world.power = BATTERY;
  world.clock += 10_000;
  activity.start();
  const deadline = Date.now() + 2000;
  while (world.live().length && Date.now() < deadline) await sleep(10);
  activity.stop();
  check("createAgentActivity (ac): the rescan tick stops it on battery", world.live().length === 0 && world.pmsetReads >= 2);
  world.power = AC;
  world.clock += 10_000;
  activity.updateSleepInhibitor();
  await settle();
  check("createAgentActivity (ac): back on AC an activity edge starts it again", world.live().length === 1);
  terminals.delete("t1");
  activity.updateSleepInhibitor();
  await settle();
  check("createAgentActivity: no agent working releases it", world.live().length === 0);
}
{
  const world = fakeWorld({ power: AC });
  const { terminals, activity } = activityWith(world, { mode: "display", spawn: world.spawn, pmset: world.pmset, pid: PID });
  terminals.set("t1", { id: "t1", aiSession: { kind: "codex" } });
  activity.updateSleepInhibitor();
  check(
    "createAgentActivity (display): caffeinate -d -i -w <pid>, no pmset read",
    world.spawns.length === 1 && same(world.spawns[0].args, ["-d", "-i", "-w", "4242"]) && world.pmsetReads === 0,
  );
  activity.stopSleepInhibitor();
}
{
  // No injected mode: the isolated config's "off" (the fakes only catch a regression).
  const world = fakeWorld({ power: AC });
  const { terminals, activity } = activityWith(world, { spawn: world.spawn, pmset: world.pmset, pid: PID });
  terminals.set("t1", { id: "t1", aiSession: { kind: "claude" } });
  activity.updateSleepInhibitor();
  await settle();
  check("createAgentActivity with the config's mode (off here): no spawn, no pmset read",
    world.spawns.length === 0 && world.pmsetReads === 0);
}

// --- start()'s timers: named every() timers (5.26) ---------------------------------------------
{
  // A recording every(): never runs a step, so no spool, ps or pmset is read.
  const recorder = () => {
    const calls = [];
    const cancelled = [];
    const every = (name, ms, fn, { unref = true } = {}) => {
      calls.push({ name, ms, fn, unref });
      return () => cancelled.push(name);
    };
    return { calls, cancelled, every };
  };
  const shape = (calls) => JSON.stringify(calls.map(({ name, ms, unref }) => [name, ms, unref]));
  const world = fakeWorld({ power: AC });
  {
    const rec = recorder();
    const { activity } = activityWith(world, { mode: "ac", spawn: world.spawn, pmset: world.pmset, now: world.now, pid: PID }, { every: rec.every });
    activity.start();
    check("every(): without a task store start() registers only agents.sleep-inhibitor-rescan (its period, unref'd)",
      shape(rec.calls) === JSON.stringify([["agents.sleep-inhibitor-rescan", 20, true]]), shape(rec.calls));
    activity.stop();
    check("every(): stop() cancels the rescan", rec.cancelled.join() === "agents.sleep-inhibitor-rescan", rec.cancelled.join());
  }
  const taskTimers = {
    constants: { SLEEP_INHIBITOR_RESCAN_MS: 20, SIGNAL_SPOOL_REPLAY_INTERVAL_MS: 250, HOT_LANE_FLOOR_INTERVAL_MS: 30_000 },
    taskStore: {},
  };
  {
    const rec = recorder();
    const { activity } = activityWith(world, { mode: "off", spawn: world.spawn, pmset: world.pmset, pid: PID }, { ...taskTimers, every: rec.every });
    activity.start();
    check("every(): with a task store, the rescan, then agents.signal-spool-replay, then agents.hot-lane-floor (periods, unref'd)",
      shape(rec.calls) === JSON.stringify([
        ["agents.sleep-inhibitor-rescan", 20, true], ["agents.signal-spool-replay", 250, true], ["agents.hot-lane-floor", 30_000, true],
      ]), shape(rec.calls));
    check("every(): the floor's step is reconcileHotLaneFloor itself, and the rescan's step returns undefined",
      rec.calls[2]?.fn === activity.reconcileHotLaneFloor && rec.calls[0]?.fn?.() === undefined && world.spawns.length === 0);
    activity.stop();
    check("every(): stop() cancels all three",
      rec.cancelled.join() === "agents.sleep-inhibitor-rescan,agents.signal-spool-replay,agents.hot-lane-floor", rec.cancelled.join());
  }
  {
    // The spool replay's step returns undefined, so a rejection from either pass stays an
    // unhandledRejection (as under the bare setInterval), never a failure every() counts.
    const rec = recorder();
    const rejected = [];
    const onRejection = (error) => rejected.push(String(error?.message ?? error));
    process.on("unhandledRejection", onRejection);
    const taskStore = { flush() { throw new Error("probe: flush refused"); } };
    const { activity } = activityWith(world, { mode: "off", spawn: world.spawn, pmset: world.pmset, pid: PID }, { ...taskTimers, taskStore, every: rec.every });
    activity.start();
    const returned = rec.calls[1]?.fn?.();
    await sleep(20);
    process.off("unhandledRejection", onRejection);
    activity.stop();
    check("every(): the spool replay's step returns undefined, so its rejections stay unhandledRejections",
      rec.calls[1]?.name === "agents.signal-spool-replay" && returned === undefined &&
        rejected.length >= 1 && rejected.every((message) => message === "probe: flush refused"),
      JSON.stringify({ returned: typeof returned, rejected }));
  }
  {
    const { createLifecycle } = await import("../src/server/core/lifecycle.js");
    const lifecycle = createLifecycle({ logger: { log() {}, warn() {} } });
    const { activity } = activityWith(world, { mode: "off", spawn: world.spawn, pmset: world.pmset, pid: PID }, { ...taskTimers, every: lifecycle.every });
    activity.start();
    const listed = JSON.stringify(lifecycle.timers().map(({ name, everyMs }) => [name, everyMs]));
    check("every(): under the real registry, timers() lists the three at their periods",
      listed === JSON.stringify([["agents.sleep-inhibitor-rescan", 20], ["agents.signal-spool-replay", 250], ["agents.hot-lane-floor", 30_000]]), listed);
    activity.stop();
    let restarted = true;
    try {
      activity.start();
    } catch {
      restarted = false;
    }
    check("every(): stop() unregisters them, so a later start() registers again", restarted && lifecycle.timers().length === 3);
    lifecycle.stopAll();
    let quiet = true;
    try {
      activity.stop();
    } catch {
      quiet = false;
    }
    check("every(): stopAll() clears them, and stop() after it is a quiet no-op", lifecycle.timers().length === 0 && quiet);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
finish("probe-sleep-inhibitor");
