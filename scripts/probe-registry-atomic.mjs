// Regression probe for the atomic terminal registry: saveTerminalRegistry
// writes terminals.json via writeAtomicJson (crash-safe, no
// torn file, no tmp residue), and the boot load (loadTerminalRegistry, through
// state-files.js since phase 2 increment 2.2a) quarantines a corrupt file and
// boots on [] with a `system` watchdog card (the legacy key
// terminal-registry-corrupt) instead of crash-looping. Phase 4 boots on a NEWER
// version's file (v3) and pins the write-through: its version, unknown top-level
// and entry keys and unknown host survive a create, a close and a restart, the
// newer card is fyi, and nothing is moved aside. Phase 5 pins the restore's
// per-entry guard: an entry whose normalization throws is dropped (its live
// daemon re-adopted), the rest restore, and the file is moved aside once.
//
// "Boots on []" is about the corrupt BYTES: nothing in them is ever restored.
// Since the ptyhost socket rediscovery (5ad02b0, 2026-09-18) a
// corrupt-registry boot is no longer necessarily EMPTY: a ptyhost daemon outlives
// the server, so the one phase 1 spawned is still running when phase 2 boots, and
// restoreTerminalSessions re-adopts it from its own pid file + socket + argv. That
// is intended (a torn registry must not strand a live session). The probe failed
// 8/9 from that commit on because it asserted an empty list with that daemon still
// alive. It now pins exactly what may come back:
//   - phase 2 (daemon alive): ONLY that daemon, under its own id, at its own pid
//     (re-adopted, not respawned), with the cwd parsed from its argv and nothing
//     taken from the corrupt bytes (ghost entry, poisoned cwd/shell/createdAt/
//     exitedAt). The fixture runs in its own directory, NOT $HOME: rediscovery
//     falls back to os.homedir() when the argv yields no cwd, so a $HOME fixture
//     would pass the cwd check with the argv parse broken (verifier, 2026-10-05);
//   - phase 3 (daemon killed): the same corrupt bytes restore NOTHING.
// Ptyhost-only (rediscovery is), so it runs once in scripts/probe-all.sh's SINGLE
// list beside ptyhost-rediscovery: 5ad02b0 changed terminal-host.js and ran that
// runner, but this probe was in no runner, so it sat red from 2026-09-18 on.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, bootProbeServer, sleep, tmpDir } from "./probe-lib.mjs";
import { connectNotif } from "./notif-probe-lib.mjs";

// Every value the corrupt bytes carry is marked, so a leak is unambiguous.
const CORRUPT_MARK = "corrupt-bytes-probe";
const GHOST_ID = `${CORRUPT_MARK}-ghost`;
const POISON_CREATED_AT = "2001-01-01T00:00:00.000Z";
// Phase 4's newer-version (v3) registry: an entry and values this version does
// not know.
const FUTURE_ID = "future-entry";
const FUTURE_MARK = "future-version-probe";
// Phase 5's entry that restores beside the one that cannot.
const KEPT_ID = "kept-entry";

function registrySiblings(dir, suffix) {
  return fsSync.readdirSync(dir).filter((n) => n.startsWith("terminals.json.") && n.endsWith(suffix));
}

async function listTerminals(harness) {
  const res = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`);
  return { ok: res.ok, terminals: res.ok ? (await res.json()).terminals || [] : [] };
}

// A realistic torn write: the real registry, cut off mid-entry. Ahead of the tear
// it carries a complete ghost entry (no daemon behind it) and the live session's
// entry with every restorable field poisoned, so a salvaging parser, a fallback to
// the quarantined copy, or a rediscovery that merges from the bytes all show up.
function tornRegistryText(liveEntry) {
  const ghost = {
    id: GHOST_ID,
    host: "ptyhost",
    cwd: `/${CORRUPT_MARK}/ghost`,
    shell: `/${CORRUPT_MARK}/sh`,
    createdAt: POISON_CREATED_AT,
    cols: 80,
    rows: 24,
  };
  const poisonedLive = {
    ...liveEntry,
    cwd: `/${CORRUPT_MARK}/cwd`,
    shell: `/${CORRUPT_MARK}/sh`,
    createdAt: POISON_CREATED_AT,
    exitedAt: POISON_CREATED_AT,
    exitCode: 0,
  };
  const whole = JSON.stringify({ version: 2, terminals: [ghost, poisonedLive] });
  return `${whole.slice(0, -2)},{"id":"x"`; // drop the closing `]}`, tear mid-entry
}

// The boot mark is logged once restoreTerminalSessions returns, so its count is the
// number of sessions THIS boot restored (registry + rediscovery), not a racy read.
// Its label and `sessions=` field are pinned by probe-ptyhost-restore (the
// boot-timing.js gate row), so a renamed mark fails that row too, not only this
// probe's `bootCount=null`.
function restoredBootCount(logs) {
  const marks = [...logs.matchAll(/\[boot\] terminals restored .*?sessions=(\d+)/g)];
  return marks.length ? Number(marks.at(-1)[1]) : null;
}

async function postJson(harness, route, body) {
  const res = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${route} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// The FE's own spawn path: a workspace terminal starts in the workspace's base
// terminal dir, which defaults to DEFAULT_PROJECT_DIR
// (= SCRIPTORIUM_DEFAULT_PROJECT_DIR, the fixture dir here).
async function createTerminalInWorkspace(harness, workspaceDir) {
  const { workspace } = await postJson(harness, "/api/workspaces/create", {
    name: "registry-atomic",
    dir: workspaceDir,
  });
  const { terminal } = await postJson(harness, "/api/terminals", {
    cols: 80,
    rows: 24,
    workspaceId: workspace.id,
  });
  return terminal;
}

async function bootOnCorrupt(harness, registryPath, text) {
  fsSync.writeFileSync(registryPath, text);
  const logStart = harness.logs().length;
  await harness.start(); // fresh boot on the corrupt file
  return restoredBootCount(harness.logs().slice(logStart));
}

// Bounded wait for the daemon's HELLO to land (hostPid is set by the attach).
async function waitForHostPid(harness, id, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let found = null;
  while (Date.now() < deadline) {
    found = (await listTerminals(harness)).terminals.find((t) => t.id === id) || null;
    if (found?.hostPid) return found;
    await sleep(50);
  }
  return found;
}

function processGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

async function main() {
  // The fixture terminal's own working directory, outside $HOME (see the header).
  // SCRIPTORIUM_DEFAULT_PROJECT_DIR makes it the default base terminal dir and
  // puts it inside the FILE_ROOTS wall, whose default is $HOME + that dir (when
  // it exists) + the workspaces root.
  // The fixture daemon's argv names it (--cwd): reaped with it on any exit.
  const fixtureDir = tmpDir("probe-cwd", { reap: true });
  let harness;
  try {
    harness = await bootProbeServer({ env: { SCRIPTORIUM_DEFAULT_PROJECT_DIR: fixtureDir } });
  } catch (error) {
    fsSync.rmSync(fixtureDir, { recursive: true, force: true });
    throw error;
  }
  const registryPath = path.join(harness.stateDir, "terminals.json");
  const readRegistry = () => {
    try {
      return JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
    } catch {
      return null;
    }
  };
  // Bounded poll for a registry the (debounced or synchronous) save has written.
  const waitForRegistry = async (predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const parsed = readRegistry();
      if (parsed && predicate(parsed)) return true;
      await sleep(50);
    }
    return false;
  };
  // Phase 4: everything the v3 file carries that this version does not know.
  const checkWrittenThrough = (when) => {
    const parsed = readRegistry();
    const entry = parsed?.terminals?.find((t) => t?.id === FUTURE_ID);
    check(
      `v3 ${when}: version 3, the unknown top-level key, the entry's unknown key and host all kept`,
      parsed?.version === 3 &&
        parsed.futureTop?.mark === FUTURE_MARK &&
        entry?.futureField?.nested === FUTURE_MARK &&
        entry?.host === "tmux-future",
      JSON.stringify({ version: parsed?.version, futureTop: parsed?.futureTop, entry })?.slice(0, 300),
    );
  };
  try {
    // --- 1. crash mid-life: registry whole, no tmp residue --------------------
    const live = await createTerminalInWorkspace(harness, path.join(fixtureDir, "workspace"));
    check("fixture terminal is a live ptyhost session", live.host === "ptyhost" && !!live.hostPid);
    check(
      "fixture terminal runs in its own dir, not $HOME (so only the argv can supply it)",
      live.cwd === fixtureDir && fixtureDir !== os.homedir(),
      `cwd=${live.cwd}`,
    );
    await sleep(700); // let the (debounced) registry save land
    check("registry exists after spawning a terminal", fsSync.existsSync(registryPath));
    harness.kill9();
    await sleep(300);
    let liveEntry = null;
    try {
      const p = JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
      liveEntry = Array.isArray(p?.terminals) ? p.terminals.find((t) => t?.id === live.id) || null : null;
    } catch {
      liveEntry = null;
    }
    check("terminals.json parses whole after a SIGKILL", !!liveEntry);
    check("no terminals.json tmp sibling after crash", registrySiblings(harness.stateDir, ".tmp").length === 0);

    // --- 2. corrupt registry, daemon still alive -> quarantine + watchdog card;
    //        only the live daemon comes back, re-adopted from its socket ---------
    const torn = tornRegistryText(liveEntry || { id: live.id, host: "ptyhost" });
    const bootCount = await bootOnCorrupt(harness, registryPath, torn);
    const { ok, terminals: restored } = await listTerminals(harness);
    check("server boots despite a corrupt registry", ok);
    const restoredIds = restored.map((t) => t.id);
    check(
      "no terminal restored from the corrupt bytes (ghost/torn entries absent)",
      !restoredIds.includes(GHOST_ID) && !restoredIds.includes("x"),
      `ids=${restoredIds.join(",") || "(none)"}`,
    );
    check(
      "the only session back is the still-live daemon, under its own id",
      bootCount === 1 && restoredIds.length === 1 && restoredIds[0] === live.id,
      `bootCount=${bootCount} ids=${restoredIds.join(",") || "(none)"}`,
    );
    const readopted = await waitForHostPid(harness, live.id);
    check(
      "it was re-adopted from its socket at the surviving daemon's pid (not respawned)",
      readopted?.hostPid === live.hostPid,
      `pid ${live.hostPid} -> ${readopted?.hostPid ?? "unset"}`,
    );
    // The registry is quarantined and the cwd is not $HOME, so the daemon's argv
    // (`--cwd`) is the only source that can produce this exact value.
    check(
      "its cwd is the daemon's own, parsed from its argv (not the $HOME fallback)",
      readopted?.cwd === fixtureDir,
      `cwd=${readopted?.cwd ?? "(absent)"}`,
    );
    check(
      "the re-adopted session carries nothing from the corrupt bytes",
      !!readopted &&
        !String(readopted.cwd).includes(CORRUPT_MARK) &&
        !String(readopted.shell).includes(CORRUPT_MARK) &&
        readopted.createdAt !== POISON_CREATED_AT &&
        readopted.alive === true &&
        !readopted.exitedAt,
      readopted
        ? `cwd=${readopted.cwd} shell=${readopted.shell} createdAt=${readopted.createdAt} alive=${readopted.alive}`
        : "(absent)",
    );
    check("registry quarantined aside as <file>.corrupt-<ts>", registrySiblings(harness.stateDir, "").some((n) => n.includes(".corrupt-")));
    // The corrupt file was renamed aside; the running server then rewrites a fresh
    // registry, so terminals.json — if present again — must parse clean, never carry
    // the truncated content.
    let freshClean = true;
    if (fsSync.existsSync(registryPath)) {
      try {
        const text = fsSync.readFileSync(registryPath, "utf8");
        freshClean = Array.isArray(JSON.parse(text)?.terminals) && !text.includes(CORRUPT_MARK);
      } catch {
        freshClean = false;
      }
    }
    check("the rewritten terminals.json is clean (not the corrupt bytes)", freshClean);

    // watchdog card present in the snapshot (system-source, so it never OS-pushes)
    const notif = await connectNotif(harness.port);
    try {
      await notif.hello({ subscriptions: [{ widgetId: "w", criteria: { source: "system" } }] });
      const card = notif.entities.get("system:terminal-registry-corrupt");
      check("a system watchdog card was raised for the corrupt registry", !!card, card ? card.title : "(absent)");
      check("the watchdog card is action priority", card?.priority === "action");
    } finally {
      await notif.close();
    }

    // --- 3. corrupt registry, no live daemon -> boot on [] ----------------------
    // The reboot analog: the server and its daemon both die (SIGKILL, so no exit
    // record), leaving a stale pid file. Wait for the pid itself to be gone rather
    // than trusting a fixed delay, so rediscovery sees a dead daemon.
    harness.kill9();
    await harness.killPtyhostDaemons();
    const deadline = Date.now() + 5000;
    while (!processGone(live.hostPid) && Date.now() < deadline) await sleep(50);
    check("the phase-1 daemon is gone before the next boot", processGone(live.hostPid));
    const emptyBootCount = await bootOnCorrupt(harness, registryPath, torn);
    const after = await listTerminals(harness);
    check(
      "no terminals restored from the corrupt file",
      after.ok && emptyBootCount === 0 && after.terminals.length === 0,
      `bootCount=${emptyBootCount} ids=${after.terminals.map((t) => t.id).join(",") || "(none)"}`,
    );
    check(
      "the second corrupt registry was quarantined too",
      registrySiblings(harness.stateDir, "").filter((n) => n.includes(".corrupt-")).length === 2,
    );

    // --- 4. a NEWER version's registry (v3) is written through ------------------
    // Its version, an unknown top-level key, an entry's unknown key and its
    // unknown host survive the restore save, a create, a close and a restart; the
    // newer card is fyi and nothing is moved aside. Its unknown host is restored
    // read-only (phase 4 increment 4.13) and written back verbatim.
    await harness.stop();
    fsSync.writeFileSync(
      registryPath,
      JSON.stringify({
        version: 3,
        futureTop: { mark: FUTURE_MARK },
        terminals: [
          {
            id: FUTURE_ID,
            host: "tmux-future",
            cwd: fixtureDir,
            shell: "/bin/sh",
            createdAt: "2026-10-01T00:00:00.000Z",
            cols: 80,
            rows: 24,
            exitedAt: "2026-10-01T01:00:00.000Z",
            exitCode: 0,
            futureField: { nested: FUTURE_MARK },
          },
        ],
      }),
    );
    await harness.start();
    const futureBoot = await listTerminals(harness);
    check(
      "v3: the server boots on a newer registry and serves its entry",
      futureBoot.ok && futureBoot.terminals.some((t) => t.id === FUTURE_ID),
      `ids=${futureBoot.terminals.map((t) => t.id).join(",") || "(none)"}`,
    );
    checkWrittenThrough("after the boot's restore save");
    const futureNotif = await connectNotif(harness.port);
    try {
      await futureNotif.hello({ subscriptions: [{ widgetId: "w", criteria: { source: "system" } }] });
      const card = futureNotif.entities.get("system:state-file:terminals:newer");
      check("v3: a newer-version system card was raised", !!card, card ? card.title : "(absent)");
      check("v3: the newer card is fyi (the registry keeps writing)", card?.priority === "fyi", `priority=${card?.priority}`);
    } finally {
      await futureNotif.close();
    }
    const added = await harness.createTerminal();
    check(
      "v3: a terminal created beside it lands in the file",
      await waitForRegistry((p) => p.terminals?.some((t) => t.id === added.id)),
    );
    checkWrittenThrough("after a create");
    await harness.deleteTerminal(added.id);
    check(
      "v3: the closed terminal leaves the file",
      await waitForRegistry((p) => Array.isArray(p.terminals) && !p.terminals.some((t) => t.id === added.id)),
    );
    checkWrittenThrough("after a close");
    await harness.stop();
    await harness.start();
    check(
      "v3: its entry is served again after a restart",
      (await listTerminals(harness)).terminals.some((t) => t.id === FUTURE_ID),
    );
    checkWrittenThrough("after a restart");
    check(
      "v3: nothing was moved aside (still only the two phase-2/3 .corrupt- copies)",
      registrySiblings(harness.stateDir, "").filter((n) => n.includes(".corrupt-")).length === 2,
    );

    // --- 5. an entry restore cannot normalize is dropped, not the boot ---------
    // A parseable entry whose normalization throws (agentResume.transcriptBytes
    // {"toString": 1}: Number() throws on it) used to crash the listen callback.
    // Now that entry alone is dropped BEFORE rediscovery, so its live daemon is
    // re-adopted at its own pid; the other entry restores, and the file is moved
    // aside once under the legacy card key before the restore save rewrites it.
    const victim = await harness.createTerminal();
    const victimLive = await waitForHostPid(harness, victim.id);
    check("bad entry: its terminal is a live ptyhost session", !!victimLive?.hostPid);
    check("bad entry: it lands in the file", await waitForRegistry((p) => p.terminals?.some((t) => t.id === victim.id)));
    await harness.stop(); // graceful: the daemon outlives the server
    const victimEntry = readRegistry()?.terminals?.find((t) => t?.id === victim.id) || { id: victim.id, host: "ptyhost" };
    fsSync.writeFileSync(
      registryPath,
      JSON.stringify({
        version: 2,
        terminals: [
          { ...victimEntry, cwd: `/${CORRUPT_MARK}/cwd`, agentResume: { provider: "claude", transcriptBytes: { toString: 1 } } },
          { id: KEPT_ID, host: "ptyhost", cwd: fixtureDir, shell: "/bin/sh", createdAt: "2026-10-01T00:00:00.000Z", cols: 80, rows: 24, exitedAt: "2026-10-01T01:00:00.000Z", exitCode: 0 },
        ],
      }),
    );
    await harness.start();
    const afterBad = await listTerminals(harness);
    check(
      "bad entry: the server boots and restores the other entry",
      afterBad.ok && afterBad.terminals.some((t) => t.id === KEPT_ID),
      `ids=${afterBad.terminals.map((t) => t.id).join(",") || "(none)"}`,
    );
    const readoptedVictim = await waitForHostPid(harness, victim.id);
    check(
      "bad entry: its live daemon is re-adopted by rediscovery at its own pid, nothing taken from the entry",
      readoptedVictim?.hostPid === victimLive?.hostPid && !String(readoptedVictim?.cwd).includes(CORRUPT_MARK),
      `pid ${victimLive?.hostPid} -> ${readoptedVictim?.hostPid ?? "unset"} cwd=${readoptedVictim?.cwd}`,
    );
    check(
      "bad entry: the file was moved aside once (a third .corrupt- copy)",
      registrySiblings(harness.stateDir, "").filter((n) => n.includes(".corrupt-")).length === 3,
    );
    check(
      "bad entry: the rewritten file holds both sessions and none of the bad entry's values",
      await waitForRegistry(
        (p) =>
          p.terminals?.some((t) => t.id === KEPT_ID) &&
          p.terminals?.some((t) => t.id === victim.id) &&
          !JSON.stringify(p).includes(CORRUPT_MARK),
      ),
    );
    const badNotif = await connectNotif(harness.port);
    try {
      await badNotif.hello({ subscriptions: [{ widgetId: "w", criteria: { source: "system" } }] });
      const card = badNotif.entities.get("system:terminal-registry-corrupt");
      // Phase 3's card is still on the same key: only a card naming phase 5's
      // own copy (the newest) proves this quarantine raised one.
      const newestCopy = registrySiblings(harness.stateDir, "")
        .filter((n) => n.includes(".corrupt-"))
        .sort((a, b) => Number(a.split(".corrupt-")[1]) - Number(b.split(".corrupt-")[1]))
        .at(-1);
      check("bad entry: the corrupt card is raised under the legacy key, action priority, naming this phase's copy",
        card?.priority === "action" && Boolean(newestCopy) && String(card?.body || "").includes(newestCopy),
        card ? `${card.title}: ${card.body}` : "(absent)");
    } finally {
      await badNotif.close();
    }
  } finally {
    await harness.shutdown();
    fsSync.rmSync(fixtureDir, { recursive: true, force: true });
  }
  finish("registry-atomic");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
