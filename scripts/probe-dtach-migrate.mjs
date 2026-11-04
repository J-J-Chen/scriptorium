// Regression probe for phase 4 increments 4.13 and 4.14: legacy dtach entries
// migrate to ptyhost on proof of death, a legacy entry whose master still runs
// is read-only (4.14 no longer hosts dtach), and a host this version does not
// know is foreign and read-only. A real server (bootProbeServer) restores a
// fixture registry; no dtach binary is involved: the legacy sockets either do
// not exist or are listeners in this process.
//
// Boot 1 (no delay):
//   - dead legacy entries (host "dtach", and one with no host) are re-tagged
//     ptyhost by the boot probe (`reason=boot`), with migratedFrom "dtach", one
//     backup of terminals.json (the bytes as read) per boot, and NO daemon until
//     a viewer opens one; the view then spawns exactly one daemon over the same
//     transcript, its first snapshot already free of the dead TUI's modes;
//   - a dead legacy entry whose agent was in the foreground (agentResume) is
//     resumed through recovery on its first view: one daemon, exactly one
//     resume invocation of a fake claude, with an invocation token;
//   - a legacy entry whose socket the server may not connect to (EACCES: a
//     connect error that proves nothing) stays legacy and spawns nothing, at
//     boot or on view, and its DELETE is a 409 (the pending notice);
//   - a LIVE legacy master (a listener at <state>/dtach/<id13>.sock, which pins
//     the socket path) restores read-only: listed readOnly, its viewer gets the
//     history and the legacy read-only notice, input brings the notice once
//     more, DELETE is a 409, no daemon ever spawns, its transcript is never
//     written and its entry keeps host "dtach";
//   - an exited legacy entry is re-tagged at restore (`reason=exited`) and never
//     spawns, its pane showing the history and then the exit;
//   - a foreign entry (host "futurehost") is listed readOnly; its viewer gets
//     the history and a read-only notice, input brings the notice once more, a
//     claim changes nothing, DELETE is a 409, nothing spawns, its transcript is
//     never written and its entry is saved byte-identical (through a create, a
//     close and every restart), its agent state inert.
// Boot 2 (SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS=2000): two viewers race a
//   legacy entry's pending probe: exactly one migration line in the boot (any
//   reason), exactly one daemon, no dtach process, and the final screen has no
//   dead mouse mode.
// Boot 3 (plain restart): no new migration line or backup, a migrated entry
//   that was never viewed still has no daemon, a viewed one is re-adopted (not
//   doubled, its agent not resumed again), the foreign entry is still
//   byte-identical, and the live legacy master is read-only again (host
//   "dtach", no daemon, its transcript untouched).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  bootProbeServer,
  captureReplay,
  check,
  checkCleanFirstSnapshot,
  connectTerminal,
  finish,
  inputModes,
  renderThrough,
  requireNeeds,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";
import { LEGACY_DTACH_NOTICE, LEGACY_DTACH_PENDING_NOTICE } from "../terminal-registry.js";

requireNeeds(["zsh"]);

// Fictional ids; their first 13 characters (the socket names) all differ.
const DEAD = "mig01-deadboot";
const RACE = "mig02-raceview";
const EXITED = "mig03-exited";
const FOREIGN = "mig04-foreign";
const NOHOST = "mig05-nohost";
const UNVIEWED = "mig06-unviewed";
const RESUME = "mig07-agentresume";
const NOACCESS = "mig08-noaccess";
const LIVE = "mig09-livemaster";
// A fictional Claude session the RESUME entry's agent was running.
const RESUME_SESSION = "00000000-0000-4000-8000-0000000000a7";
const NOTICE = "This terminal was created by a newer version; it is read-only here";

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The main buffer's text: an exited or foreign pane keeps the TUI's alternate
// screen active (no fresh shell neutralizes it), its history below on the main one.
function mainBufferText(term) {
  const buffer = term.buffer.normal;
  const lines = [];
  for (let y = 0; y < buffer.length; y += 1) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return lines.join("\n");
}
const sha256 = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");

function pgrepCount(pattern) {
  const r = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
  return String(r.stdout || "").split("\n").filter(Boolean).length;
}

async function waitUntil(fn, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

async function main() {
  const fixtureDir = tmpDir("dtach-migrate", { reap: true });
  // A fake claude: it logs its argv and invocation token, says so, and exits
  // (a fresh shell's resume then returns to the prompt).
  const resumeLog = path.join(fixtureDir, "claude-invocations.log");
  const fakeClaude = path.join(fixtureDir, "fake-bin", "claude");
  fsSync.mkdirSync(path.dirname(fakeClaude), { recursive: true });
  fsSync.writeFileSync(
    fakeClaude,
    `#!/bin/sh\nprintf 'token=%s args=%s\\n' "\${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" "$*" >> '${resumeLog}'\nprintf 'FAKE-CLAUDE-RESUMED\\r\\n'\n`,
    { mode: 0o755 },
  );
  let h;
  try {
    h = await bootProbeServer({
      env: {
        REPORT_VIEWER_TASKS_TEST: "1",
        REPORT_VIEWER_REAL_CLAUDE: fakeClaude,
        REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: path.join(fixtureDir, "claude-projects"),
        CLAUDE_CONFIG_DIR: path.join(fixtureDir, "claude-config"),
      },
    });
  } catch (error) {
    fsSync.rmSync(fixtureDir, { recursive: true, force: true });
    throw error;
  }
  const stateDir = h.stateDir;
  const registryPath = path.join(stateDir, "terminals.json");
  const transcriptsDir = path.join(stateDir, "transcripts");
  const backupDir = path.join(stateDir, "backups");
  const transcriptOf = (id) => path.join(transcriptsDir, `${id}.log`);
  const daemons = (id) => pgrepCount(`transcript ${escapeRe(transcriptOf(id))}`);
  const dtachProcs = () => pgrepCount(escapeRe(path.join(stateDir, "dtach")));
  const readRegistry = () => {
    try {
      return JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
    } catch {
      return null;
    }
  };
  const entryOf = (id) => readRegistry()?.terminals?.find((t) => t?.id === id) || null;
  const backups = () => {
    try {
      return fsSync.readdirSync(backupDir).filter((n) => n.startsWith("terminals.json.v2.")).sort();
    } catch {
      return [];
    }
  };
  const migrationLines = (id, why, from = 0) =>
    h.logs().slice(from).match(new RegExp(`\\[terminals\\] migrated dtach→ptyhost id=${escapeRe(id)} reason=${why}\\b`, "g"))?.length || 0;
  const anyMigrationLines = (from = 0) => h.logs().slice(from).match(/\[terminals\] migrated dtach→ptyhost /g)?.length || 0;
  const resumeInvocations = () => {
    try {
      return fsSync.readFileSync(resumeLog, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const listTerminals = async () => {
    const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`);
    return res.ok ? (await res.json()).terminals || [] : [];
  };
  const mirrorOf = async (id) => {
    const res = await fetch(`http://127.0.0.1:${h.port}/api/tasks/_test/mirror-stats`);
    return res.ok ? ((await res.json()).sessions || []).find((s) => s.id === id) || null : null;
  };
  const writeTranscript = (id) => {
    fsSync.mkdirSync(transcriptsDir, { recursive: true, mode: 0o700 });
    const marker = `${id.slice(0, 5).toUpperCase()}-HISTORY`;
    // Main-buffer history, then a dead TUI's footprint: alt screen, mouse,
    // focus reporting, bracketed paste.
    fsSync.writeFileSync(transcriptOf(id), `${marker}\r\n\x1b[?1049h\x1b[?1000h\x1b[?1004h\x1b[?2004h`, { mode: 0o600 });
    return marker;
  };
  const entry = (id, extra = {}) => ({
    id,
    cwd: fixtureDir,
    createdAt: "2026-10-01T00:00:00.000Z",
    cols: 80,
    rows: 24,
    ...extra,
  });
  const foreignEntry = entry(FOREIGN, {
    host: "futurehost",
    futureField: { nested: "kept-by-4.13" },
    hibernatedAt: "2026-10-01T02:00:00.000Z",
    aiPendingDoneEpisodeTs: 7,
    activity: { state: "running", kind: "claude", command: "claude", updatedAt: "2026-10-01T00:30:00.000Z" },
    agentResume: { provider: "claude", sessionId: "00000000-0000-4000-8000-0000000000f4", foregroundActive: true },
  });
  const foreignJson = JSON.stringify(foreignEntry);
  const foreignSaved = () => JSON.stringify(entryOf(FOREIGN)) === foreignJson;
  // Every entry boot 1 migrates.
  const MIGRATED = [DEAD, EXITED, NOHOST, UNVIEWED, RESUME];
  // The EACCES entry's socket: a live listener in this process on a mode-000
  // socket file (closed in the finally). Skipped when the path is past the
  // socket path limit (a spaced state dir).
  const noAccessSock = path.join(stateDir, "dtach", `${NOACCESS.slice(0, 13)}.sock`);
  const noAccessCase = Buffer.byteLength(noAccessSock) <= 103;
  let noAccessServer = null;
  // The live legacy master: a listener in this process at the exact path
  // config.js's LEGACY_DTACH_SOCKET_DIR and dtachSocketForId name (a wrong path
  // would read as ENOENT, "dead", and migrate it). It keeps listening through
  // every restart and is closed in the finally. Skipped like the EACCES case.
  const liveSock = path.join(stateDir, "dtach", `${LIVE.slice(0, 13)}.sock`);
  const liveCase = Buffer.byteLength(liveSock) <= 103;
  let liveServer = null;
  const livePidFile = path.join(stateDir, "ptyhost", `${LIVE}.pid.json`);
  const liveAliveLines = (from = 0) =>
    h.logs().slice(from).match(new RegExp(`\\[terminals\\] legacy dtach master alive id=${escapeRe(LIVE)} reason=boot\\b`, "g"))?.length || 0;

  try {
    // ---------- fixture: boot 1's registry ----------
    await h.stop();
    const markers = {};
    for (const id of [DEAD, EXITED, FOREIGN, NOHOST, UNVIEWED, RESUME, NOACCESS, LIVE]) markers[id] = writeTranscript(id);
    const foreignSha = sha256(transcriptOf(FOREIGN));
    const liveSha = sha256(transcriptOf(LIVE));
    if (noAccessCase) {
      fsSync.mkdirSync(path.dirname(noAccessSock), { recursive: true, mode: 0o700 });
      noAccessServer = net.createServer((socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        noAccessServer.once("error", reject);
        noAccessServer.listen(noAccessSock, resolve);
      });
      fsSync.chmodSync(noAccessSock, 0o000);
    } else {
      console.log(`  (skipped the EACCES case: its socket path is ${Buffer.byteLength(noAccessSock)} bytes)`);
    }
    if (liveCase) {
      fsSync.mkdirSync(path.dirname(liveSock), { recursive: true, mode: 0o700 });
      liveServer = net.createServer((socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        liveServer.once("error", reject);
        liveServer.listen(liveSock, resolve);
      });
    } else {
      console.log(`  (skipped the live legacy master case: its socket path is ${Buffer.byteLength(liveSock)} bytes)`);
    }
    const fixtureText = JSON.stringify({
      version: 2,
      terminals: [
        entry(DEAD, { host: "dtach" }),
        entry(EXITED, { host: "dtach", exitedAt: "2026-10-01T01:00:00.000Z", exitCode: 0 }),
        foreignEntry,
        entry(NOHOST),
        entry(UNVIEWED, { host: "dtach" }),
        // A legacy entry whose agent was in the foreground when its master died.
        entry(RESUME, {
          host: "dtach",
          activity: { state: "running", kind: "claude", command: "claude", updatedAt: "2026-10-01T00:30:00.000Z" },
          agentResume: {
            provider: "claude",
            sessionId: RESUME_SESSION,
            model: "claude-fictional-1",
            effort: "high",
            permissionMode: "default",
            cwd: fixtureDir,
            foregroundActive: true,
          },
        }),
        ...(noAccessCase ? [entry(NOACCESS, { host: "dtach" })] : []),
        // A legacy entry whose master still runs (4.14: read-only).
        ...(liveCase ? [entry(LIVE, { host: "dtach" })] : []),
      ],
    });
    fsSync.writeFileSync(registryPath, fixtureText, { mode: 0o600 });

    // ---------- boot 1 ----------
    await h.start();
    const settled = await waitUntil(() => {
      const reg = readRegistry();
      const hostOf = (id) => reg?.terminals?.find((t) => t.id === id)?.host;
      return MIGRATED.every((id) => hostOf(id) === "ptyhost") ? reg : null;
    }, 8000);
    check("boot 1: every legacy entry (dtach, exited, no host) is saved as ptyhost", Boolean(settled), JSON.stringify(readRegistry()?.terminals?.map((t) => [t.id, t.host])));
    check(
      "boot 1: each migrated entry records migratedFrom \"dtach\"; the foreign one does not",
      MIGRATED.every((id) => entryOf(id)?.migratedFrom === "dtach") && !("migratedFrom" in (entryOf(FOREIGN) || {})),
    );
    check(
      "boot 1: one migration line each: reason=boot for the dead ones, reason=exited for the exited one",
      migrationLines(DEAD, "boot") === 1 && migrationLines(NOHOST, "boot") === 1 && migrationLines(UNVIEWED, "boot") === 1 &&
        migrationLines(RESUME, "boot") === 1 && migrationLines(EXITED, "exited") === 1 && anyMigrationLines() === MIGRATED.length,
      `lines=${anyMigrationLines()}`,
    );
    const boot1Backups = backups();
    const backupText = boot1Backups.length === 1 ? fsSync.readFileSync(path.join(backupDir, boot1Backups[0]), "utf8") : "";
    check(
      "boot 1: one backup for five migrations, holding the registry exactly as read (legacy hosts), mode 0600",
      boot1Backups.length === 1 && backupText === fixtureText &&
        (fsSync.statSync(path.join(backupDir, boot1Backups[0])).mode & 0o777) === 0o600,
      `backups=${boot1Backups.join(",")}`,
    );
    check("boot 1: the migration and backup are logged", /\[terminals\] backed up terminals\.json as backups\/terminals\.json\.v2\./.test(h.logs()));
    await sleep(1500); // a boot-time spawn would have shown up by now
    check(
      "boot 1: nothing spawns at boot: no daemon for any migrated entry, no dtach process, no agent resumed",
      [...MIGRATED, NOACCESS, LIVE].every((id) => daemons(id) === 0) && dtachProcs() === 0 && resumeInvocations().length === 0,
      [...MIGRATED, NOACCESS, LIVE].map((id) => `${id}=${daemons(id)}`).join(" "),
    );
    if (noAccessCase) {
      check(
        "boot 1: the entry whose socket answers EACCES (a connect error that proves nothing) stays legacy, with no migration line",
        entryOf(NOACCESS)?.host === "dtach" && !("migratedFrom" in (entryOf(NOACCESS) || {})) && migrationLines(NOACCESS, "\\w+") === 0,
        JSON.stringify(entryOf(NOACCESS)),
      );
    }
    if (liveCase) {
      await waitUntil(() => liveAliveLines() >= 1, 5000);
      check(
        "boot 1: the live legacy master is read-only (one alive line), never migrated: its entry keeps host \"dtach\", no migratedFrom",
        liveAliveLines() === 1 && migrationLines(LIVE, "\\w+") === 0 && entryOf(LIVE)?.host === "dtach" && !("migratedFrom" in (entryOf(LIVE) || {})),
        `alive=${liveAliveLines()} entry=${JSON.stringify(entryOf(LIVE))}`,
      );
      check(
        "boot 1: no daemon for the live legacy master (no process, no pid file), its transcript never written",
        daemons(LIVE) === 0 && !fsSync.existsSync(livePidFile) && sha256(transcriptOf(LIVE)) === liveSha,
        `daemons=${daemons(LIVE)} pidfile=${fsSync.existsSync(livePidFile)}`,
      );
    }
    const listed = await listTerminals();
    const foreignListed = listed.find((t) => t.id === FOREIGN);
    check(
      "boot 1: the foreign terminal is listed readOnly with its own host, its agent state inert",
      foreignListed?.readOnly === true && foreignListed.host === "futurehost" && foreignListed.agentRecovery === null &&
        foreignListed.activity?.state === "idle" && foreignListed.alive === true,
      JSON.stringify(foreignListed)?.slice(0, 300),
    );
    check(
      "boot 1: a migrated terminal is listed as ptyhost, not readOnly",
      listed.find((t) => t.id === DEAD)?.host === "ptyhost" && !("readOnly" in (listed.find((t) => t.id === DEAD) || {})),
    );
    const foreignMirror = await mirrorOf(FOREIGN);
    check("boot 1: the foreign mirror is dormant (foreign) until viewed", foreignMirror?.state === "dormant" && foreignMirror?.reason === "foreign", JSON.stringify(foreignMirror));
    check("boot 1: the foreign entry is saved byte-identical by the boot's restore save", foreignSaved(), JSON.stringify(entryOf(FOREIGN)));
    if (liveCase) {
      const liveListed = listed.find((t) => t.id === LIVE);
      check(
        "boot 1: the live legacy master is listed readOnly, host \"dtach\"",
        liveListed?.readOnly === true && liveListed.host === "dtach",
        JSON.stringify(liveListed)?.slice(0, 300),
      );
    }

    // Dead legacy entry: the view respawns ONE ptyhost daemon over its transcript.
    {
      const viewer = await connectTerminal(h.port, DEAD);
      const first = await checkCleanFirstSnapshot("dead legacy view", viewer, markers[DEAD]);
      check("dead legacy view: the first snapshot is the kept history", first.text.includes(markers[DEAD]));
      const spawned = await waitUntil(() => daemons(DEAD) === 1, 10000);
      await viewer.settle(800, 10000);
      viewer.send("echo MIG''01-$((40+2))\r");
      await viewer.waitFor(/MIG01-42/, 10000).catch(() => {});
      check("dead legacy view: exactly one daemon, and its fresh shell answers", spawned && daemons(DEAD) === 1 && /MIG01-42/.test(viewer.bytes), `daemons=${daemons(DEAD)}`);
      check("dead legacy view: no dtach process", dtachProcs() === 0);
      check("dead legacy view: the viewer saw no exit", !viewer.allMessages.some((m) => m.type === "exit"));
      viewer.close();
    }

    // A dead legacy entry whose agent was in the foreground: its first view
    // starts one daemon, and recovery resumes the agent in that fresh shell,
    // exactly once (what a `dtach -A` fresh shell did before 4.13).
    {
      const viewer = await connectTerminal(h.port, RESUME);
      const spawned = await waitUntil(() => daemons(RESUME) === 1, 10000);
      await viewer.waitFor(/FAKE-CLAUDE-RESUMED/, 15000).catch(() => {});
      await waitUntil(() => resumeInvocations().length >= 1, 5000);
      await sleep(1500); // a second resume would have shown up by now
      const lines = resumeInvocations();
      check(
        "agent legacy view: exactly one daemon and exactly one resume (--resume <its session>, an invocation token), shown to the viewer",
        spawned && daemons(RESUME) === 1 && lines.length === 1 && lines[0].includes(`--resume ${RESUME_SESSION}`) &&
          /^token=rv_\S+ /.test(lines[0]) && /FAKE-CLAUDE-RESUMED/.test(viewer.bytes),
        `daemons=${daemons(RESUME)} lines=${JSON.stringify(lines)}`,
      );
      check("agent legacy view: no dtach process, no exit", dtachProcs() === 0 && !viewer.allMessages.some((m) => m.type === "exit"));
      viewer.close();
    }

    // EACCES is not proof of death: each view probes, gets the same answer,
    // shows a transient exit and starts nothing.
    if (noAccessCase) {
      const failedLines = () => h.logs().match(new RegExp(`dtach attach failed for ${escapeRe(NOACCESS)}: dtach liveness probe was inconclusive`, "g"))?.length || 0;
      for (const round of [1, 2]) {
        const viewer = await connectTerminal(h.port, NOACCESS);
        const transient = await waitUntil(() => viewer.allMessages.some((m) => m.type === "exit" && m.transient), 5000);
        await waitUntil(() => failedLines() >= round, 3000);
        await sleep(1000);
        check(
          `EACCES legacy view ${round}: a transient exit, no daemon, no dtach process, still legacy, no migration line`,
          transient && failedLines() === round && daemons(NOACCESS) === 0 && dtachProcs() === 0 &&
            entryOf(NOACCESS)?.host === "dtach" && migrationLines(NOACCESS, "\\w+") === 0,
          `failed=${failedLines()} daemons=${daemons(NOACCESS)} host=${entryOf(NOACCESS)?.host}`,
        );
        viewer.close();
      }
      const del = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${NOACCESS}`, { method: "DELETE" });
      const delBody = await del.json().catch(() => ({}));
      check(
        "EACCES legacy: DELETE is refused with 409 read-only (the pending notice: its master may run), and it stays listed",
        del.status === 409 && delBody.code === "read-only" && delBody.error === LEGACY_DTACH_PENDING_NOTICE &&
          (await listTerminals()).some((t) => t.id === NOACCESS) && entryOf(NOACCESS)?.host === "dtach",
        `status=${del.status} body=${JSON.stringify(delBody)}`,
      );
    }

    // A live legacy master: read-only, like a foreign terminal (4.14).
    if (liveCase) {
      const viewer = await connectTerminal(h.port, LIVE);
      const { replay } = await captureReplay(viewer);
      const rendered = await renderThrough(`\x1bc${replay}`);
      const notices = () => viewer.allMessages.filter((m) => m.type === "notice");
      await waitUntil(() => notices().length >= 1, 5000);
      check("live legacy view: ready says readOnly", viewer.ready?.terminal?.readOnly === true, JSON.stringify(viewer.ready?.terminal)?.slice(0, 200));
      check("live legacy view: the replay holds its history", mainBufferText(rendered.term).includes(markers[LIVE]));
      check(
        "live legacy view: the legacy read-only notice arrives with the replay",
        notices().length === 1 && notices()[0].code === "read-only" && notices()[0].message === LEGACY_DTACH_NOTICE,
        JSON.stringify(notices()),
      );
      viewer.send("echo typed-into-live-legacy\r");
      await waitUntil(() => notices().length >= 2, 3000);
      viewer.send("more\r");
      await sleep(800);
      check(
        "live legacy view: typing brings the notice once more, and only once",
        notices().length === 2 && notices()[1].message === LEGACY_DTACH_NOTICE,
        `notices=${notices().length}`,
      );
      const del = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${LIVE}`, { method: "DELETE" });
      const delBody = await del.json().catch(() => ({}));
      check(
        "live legacy: DELETE is refused with 409 read-only, and the terminal stays listed",
        del.status === 409 && delBody.code === "read-only" && delBody.error === LEGACY_DTACH_NOTICE &&
          (await listTerminals()).some((t) => t.id === LIVE),
        `status=${del.status} body=${JSON.stringify(delBody)}`,
      );
      await sleep(1500); // a view-time spawn would have shown up by now
      check(
        "live legacy view: no daemon (no process, no pid file), no dtach process, no exit, its transcript never written",
        daemons(LIVE) === 0 && !fsSync.existsSync(livePidFile) && dtachProcs() === 0 &&
          !viewer.allMessages.some((m) => m.type === "exit") && sha256(transcriptOf(LIVE)) === liveSha,
        `daemons=${daemons(LIVE)} pidfile=${fsSync.existsSync(livePidFile)}`,
      );
      check("live legacy view: its entry still says host \"dtach\"", entryOf(LIVE)?.host === "dtach", JSON.stringify(entryOf(LIVE)));
      viewer.close();
    }

    // Missing host: behaves like legacy.
    {
      const viewer = await connectTerminal(h.port, NOHOST);
      await checkCleanFirstSnapshot("no-host legacy view", viewer, markers[NOHOST]);
      const spawned = await waitUntil(() => daemons(NOHOST) === 1, 10000);
      await viewer.settle(800, 10000);
      check("no-host legacy view: exactly one daemon", spawned && daemons(NOHOST) === 1, `daemons=${daemons(NOHOST)}`);
      viewer.close();
    }

    // Exited legacy: the history, then the exit; never a spawn.
    {
      const viewer = await connectTerminal(h.port, EXITED);
      const { replay } = await captureReplay(viewer);
      const exitAt = await waitUntil(() => {
        const at = viewer.allMessages.findIndex((m) => m.type === "exit");
        return at >= 0 ? at + 1 : 0;
      }, 5000);
      const firstData = viewer.allMessages.findIndex((m) => m.type === "data");
      const rendered = await renderThrough(`\x1bc${replay}`);
      check(
        "exited legacy view: the replay holds the history, then the exit",
        mainBufferText(rendered.term).includes(markers[EXITED]) && exitAt > 0 && exitAt - 1 > firstData && firstData >= 0,
        `exitAt=${exitAt - 1} firstData=${firstData}`,
      );
      await sleep(2000);
      check("exited legacy view: no daemon two seconds later", daemons(EXITED) === 0);
      check("exited legacy view: the entry stays exited", typeof entryOf(EXITED)?.exitedAt === "string");
      viewer.close();
    }

    // Foreign: read-only.
    {
      const viewer = await connectTerminal(h.port, FOREIGN);
      const { replay } = await captureReplay(viewer);
      const rendered = await renderThrough(`\x1bc${replay}`);
      const notices = () => viewer.allMessages.filter((m) => m.type === "notice");
      await waitUntil(() => notices().length >= 1, 5000);
      check("foreign view: ready says readOnly", viewer.ready?.terminal?.readOnly === true, JSON.stringify(viewer.ready?.terminal)?.slice(0, 200));
      check("foreign view: the replay holds its history, its modes as written", mainBufferText(rendered.term).includes(markers[FOREIGN]));
      check(
        "foreign view: a read-only notice arrives with the replay",
        notices().length === 1 && notices()[0].code === "read-only" && notices()[0].message === NOTICE,
        JSON.stringify(notices()),
      );
      viewer.send("echo typed-into-foreign\r");
      await waitUntil(() => notices().length >= 2, 3000);
      viewer.send("more\r");
      viewer.claim(120, 40);
      await sleep(800);
      check("foreign view: typing brings the notice once more, and only once", notices().length === 2, `notices=${notices().length}`);
      const afterClaim = (await listTerminals()).find((t) => t.id === FOREIGN);
      check(
        "foreign view: a claim changes no geometry (listed and saved at 80x24)",
        afterClaim?.cols === 80 && afterClaim?.rows === 24 && entryOf(FOREIGN)?.cols === 80 && entryOf(FOREIGN)?.rows === 24,
        `listed=${afterClaim?.cols}x${afterClaim?.rows}`,
      );
      const del = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${FOREIGN}`, { method: "DELETE" });
      const delBody = await del.json().catch(() => ({}));
      check(
        "foreign: DELETE is refused with 409 read-only, and the terminal stays listed",
        del.status === 409 && delBody.code === "read-only" && delBody.ok === false && (await listTerminals()).some((t) => t.id === FOREIGN),
        `status=${del.status} body=${JSON.stringify(delBody)}`,
      );
      const signal = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${FOREIGN}/signal?type=done`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      check("foreign: its shell's signal is refused with 409 read-only", signal.status === 409 && (await signal.json().catch(() => ({}))).code === "read-only");
      check("foreign: nothing spawned, no dtach process", daemons(FOREIGN) === 0 && dtachProcs() === 0);
      check("foreign: its transcript was never written (sha256 unchanged)", sha256(transcriptOf(FOREIGN)) === foreignSha);
      viewer.close();
    }
    const created = await h.createTerminal();
    await waitUntil(() => entryOf(created.id), 5000);
    check("foreign: saved byte-identical after a create", foreignSaved(), JSON.stringify(entryOf(FOREIGN)));
    await h.deleteTerminal(created.id);
    await waitUntil(() => !entryOf(created.id), 5000);
    check("foreign: saved byte-identical after a close", foreignSaved(), JSON.stringify(entryOf(FOREIGN)));

    // ---------- boot 2: a viewer races the probe ----------
    await h.stop();
    check("boot 1 shutdown: the foreign entry is saved byte-identical", foreignSaved());
    markers[RACE] = writeTranscript(RACE);
    {
      const reg = readRegistry();
      reg.terminals.push(entry(RACE, { host: "dtach" }));
      fsSync.writeFileSync(registryPath, JSON.stringify(reg), { mode: 0o600 });
    }
    const boot2From = h.logs().length;
    await h.start({ SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS: "2000" });
    const viewers = await Promise.all([connectTerminal(h.port, RACE), connectTerminal(h.port, RACE)]);
    // A viewer of the live legacy master inside the same window: it connects
    // before the verdict, so only markLegacyDtachReadOnly's broadcast can tell
    // it the terminal is read-only.
    const liveEarly = liveCase ? await connectTerminal(h.port, LIVE) : null;
    await waitUntil(() => viewers.every((v) => v.ready), 3000);
    check(
      "boot 2: both viewers connected while the probe was still pending (host still dtach)",
      viewers.every((v) => v.ready?.terminal?.host === "dtach"),
      viewers.map((v) => v.ready?.terminal?.host).join(","),
    );
    if (liveEarly) {
      await waitUntil(() => liveEarly.ready, 3000);
      check(
        "boot 2: a live legacy viewer connected before the verdict (host dtach, not yet readOnly)",
        liveEarly.ready?.terminal?.host === "dtach" && !liveEarly.ready?.terminal?.readOnly,
        JSON.stringify(liveEarly.ready?.terminal)?.slice(0, 200),
      );
      const earlyNotices = () => liveEarly.allMessages.filter((m) => m.type === "notice");
      await waitUntil(() => earlyNotices().length >= 1, 8000);
      await sleep(500);
      check(
        "boot 2: the verdict tells that viewer once (the legacy read-only notice), no exit, no daemon, transcript and entry unchanged",
        earlyNotices().length === 1 && earlyNotices()[0].code === "read-only" && earlyNotices()[0].message === LEGACY_DTACH_NOTICE &&
          !liveEarly.allMessages.some((m) => m.type === "exit") && daemons(LIVE) === 0 && !fsSync.existsSync(livePidFile) &&
          sha256(transcriptOf(LIVE)) === liveSha && entryOf(LIVE)?.host === "dtach",
        `notices=${JSON.stringify(earlyNotices())} daemons=${daemons(LIVE)} entry=${JSON.stringify(entryOf(LIVE))?.slice(0, 120)}`,
      );
    }
    const raced = await waitUntil(() => daemons(RACE) >= 1, 12000);
    await viewers[0].settle(800, 10000);
    viewers[0].send("echo MIG''02-$((40+2))\r");
    await viewers[0].waitFor(/MIG02-42/, 10000).catch(() => {});
    await sleep(1500);
    check(
      "boot 2: one migration (exactly one line this boot, any reason), exactly one daemon, no dtach process, the fresh shell answers",
      raced && daemons(RACE) === 1 && dtachProcs() === 0 && migrationLines(RACE, "boot", boot2From) === 1 &&
        anyMigrationLines(boot2From) === 1 && /MIG02-42/.test(viewers[0].bytes),
      `daemons=${daemons(RACE)} dtach=${dtachProcs()} lines=${anyMigrationLines(boot2From)}`,
    );
    check("boot 2: the raced entry is saved as ptyhost", await waitUntil(() => entryOf(RACE)?.host === "ptyhost" && entryOf(RACE)?.migratedFrom === "dtach", 5000));
    const final = await renderThrough(viewers[1].bytes);
    const finalModes = inputModes(final.term);
    check(
      "boot 2: the final screen has no dead mouse or focus mode, on the normal buffer",
      finalModes.mouse === "none" && !finalModes.focus && final.term.buffer.active.type === "normal",
      `mouse=${finalModes.mouse} focus=${finalModes.focus} buffer=${final.term.buffer.active.type}`,
    );
    check("boot 2: neither viewer saw an exit", viewers.every((v) => !v.allMessages.some((m) => m.type === "exit")));
    check("boot 2: one more backup (this boot migrated)", backups().length === 2, backups().join(","));
    check(
      "boot 2: viewed migrated entries were re-adopted (still one daemon each, the agent not resumed again), the unviewed one has none",
      daemons(DEAD) === 1 && daemons(NOHOST) === 1 && daemons(RESUME) === 1 && resumeInvocations().length === 1 && daemons(UNVIEWED) === 0,
      `dead=${daemons(DEAD)} nohost=${daemons(NOHOST)} resume=${daemons(RESUME)}/${resumeInvocations().length} unviewed=${daemons(UNVIEWED)}`,
    );
    for (const viewer of viewers) viewer.close();
    liveEarly?.close();

    // ---------- boot 3: a plain restart ----------
    const boot3From = h.logs().length;
    await h.restart();
    await sleep(2000);
    check("boot 3: no migration line and no new backup", anyMigrationLines(boot3From) === 0 && backups().length === 2, `lines=${anyMigrationLines(boot3From)} backups=${backups().length}`);
    check(
      "boot 3: no daemon for the never-viewed migrated entry; the viewed ones still have exactly one; the agent was resumed once in all",
      daemons(UNVIEWED) === 0 && daemons(DEAD) === 1 && daemons(RACE) === 1 && daemons(NOHOST) === 1 && daemons(RESUME) === 1 &&
        resumeInvocations().length === 1 && dtachProcs() === 0 && daemons(NOACCESS) === 0,
      `unviewed=${daemons(UNVIEWED)} dead=${daemons(DEAD)} race=${daemons(RACE)} nohost=${daemons(NOHOST)} resume=${daemons(RESUME)}/${resumeInvocations().length}`,
    );
    check("boot 3: the foreign entry is still byte-identical", foreignSaved(), JSON.stringify(entryOf(FOREIGN)));
    check("boot 3: the foreign transcript is still untouched", sha256(transcriptOf(FOREIGN)) === foreignSha);
    check(
      "boot 3: every legacy entry with a proven-dead master is ptyhost now; only the EACCES and live ones are still dtach",
      (readRegistry()?.terminals || []).filter((t) => ![FOREIGN, NOACCESS, LIVE].includes(t.id)).every((t) => t.host === "ptyhost") &&
        (!noAccessCase || entryOf(NOACCESS)?.host === "dtach") && (!liveCase || entryOf(LIVE)?.host === "dtach"),
      JSON.stringify(readRegistry()?.terminals?.map((t) => [t.id, t.host])),
    );
    if (liveCase) {
      await waitUntil(() => liveAliveLines(boot3From) >= 1, 5000);
      const liveListed = (await listTerminals()).find((t) => t.id === LIVE);
      check(
        "boot 3: the live legacy master is read-only again (one alive line this boot, listed readOnly), its entry host \"dtach\" with no migratedFrom",
        liveAliveLines(boot3From) === 1 && liveListed?.readOnly === true && entryOf(LIVE)?.host === "dtach" &&
          !("migratedFrom" in (entryOf(LIVE) || {})),
        `alive=${liveAliveLines(boot3From)} listed=${JSON.stringify(liveListed)?.slice(0, 200)} entry=${JSON.stringify(entryOf(LIVE))}`,
      );
      check(
        "boot 3: still no daemon for the live legacy master (no process, no pid file), its transcript never written (sha256 unchanged)",
        daemons(LIVE) === 0 && !fsSync.existsSync(livePidFile) && sha256(transcriptOf(LIVE)) === liveSha,
        `daemons=${daemons(LIVE)} pidfile=${fsSync.existsSync(livePidFile)}`,
      );
    }
    check("no uncaught error in the server log", !/uncaughtException|unhandledRejection|UnhandledPromiseRejection|TypeError|ReferenceError/.test(h.logs()));
  } finally {
    if (noAccessServer) await new Promise((resolve) => noAccessServer.close(() => resolve()));
    if (liveServer) await new Promise((resolve) => liveServer.close(() => resolve()));
    await h.shutdown();
    fsSync.rmSync(fixtureDir, { recursive: true, force: true });
  }
  finish("probe-dtach-migrate");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
