// probe-retention-transcripts.mjs — retention's transcript sweep against real
// ptyhost daemons (phase 5 increment 5.14; src/server/core/retention.js,
// src/server/terminals/retention.js; docs/agents/terminal-backend.md). Ptyhost
// only (the sweep acts on ptyhost sessions; dtach/ is never touched). One isolated
// server (bootProbeServer), restarted per case on the same state dir:
//
//   boot 1  enforce from the env (armed), idle 14 d, idle tail 64 KiB: a fresh
//           state dir's pass lists nothing and runs no ps; a non-JSON apply is
//           415. Fixtures: A exited under a TUI's alt screen and mouse modes, B
//           a daemon later killed (dead-certain), B2 exited, C live; orphan
//           files aged 25 h (O1), 2 h (O2), and C2's beside a live process
//           whose argv names C2 (no registry entry);
//   boot 2  the pass (after `restore pool drained`, one ps): O1 removed, O2
//           kept (young), C2 kept (live-daemon) and its process alive; A
//           trimmed, rendering the same screen, alt buffer and mouse mode as
//           before, and so does its re-seeded snapshot; B trimmed, then a
//           viewer wakes it: the daemon appends to the same inode after
//           `\x1b\\`, its marker once; C untouched and still answering;
//   boot 3  a hold before each act: a viewer that connects to B2 during it
//           keeps B2 whole;
//   boot 4  report mode: lists O3, keeps it, no system card; a stale scanId is
//           409 (one ps), Apply now acts once and leaves settings.json as is;
//   boot 5  the owner: legacy budgets in settings.json, blank env: report,
//           nothing acted, the four budgets items at their legacy values,
//           /api/config without a retention key;
//   boot 6  enforce from the default preset after a switch (rule "set"):
//           waits; Apply now arms (budgets.enforceArmedAt) and acts;
//   boot 7  a corrupt terminals.json: the orphan rule is skipped
//           (registry-quarantined);
//   boot 8  terminals.json gone and every daemon killed: skipped
//           (registry-empty), every transcript kept.
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import {
  MODE_SET,
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  inputModes,
  reapOnExit,
  renderThrough,
  requireNeeds,
  sleep,
} from "./probe-lib.mjs";

requireNeeds(["zsh"]);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TAIL = 65_536;
// Fictional ids for the orphan fixtures.
const O1 = "0000a001-1111-4222-8333-444455556661";
const O2 = "0000a002-1111-4222-8333-444455556662";
const O3 = "0000a003-1111-4222-8333-444455556663";
const O4 = "0000a004-1111-4222-8333-444455556664";
const O5 = "0000a005-1111-4222-8333-444455556665";
const C2 = "0000c002-1111-4222-8333-444455556666";

const ENFORCE = {
  SCRIPTORIUM_RETENTION: "enforce",
  SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS: "14",
  SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES: String(TAIL),
  SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES: "0",
  SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES: "1048576",
  SCRIPTORIUM_TEST_RETENTION_HOLD_MS: "",
};
// Blank lines resolve the preset's default (and a blank mode line arms
// nothing); UNSET is the owner's launch env, which names none of the four.
const BLANK = {
  SCRIPTORIUM_RETENTION: "",
  SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS: "",
  SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES: "",
  SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES: "",
  SCRIPTORIUM_TEST_RETENTION_HOLD_MS: "",
};
const UNSET = Object.fromEntries(Object.keys(BLANK).map((name) => [name, undefined]));
const BASE_SETTINGS = {
  version: 1,
  integrations: { slack: { enabled: true }, linear: { enabled: true }, gmail: { enabled: true }, gcal: { enabled: true } },
  onboarding: { completedAt: "2026-01-01T00:00:00.000Z" },
  migratedFrom: "probe-lib",
};

const h = await bootProbeServer({ env: ENFORCE });
reapOnExit(h.baseDir);
const base = `http://127.0.0.1:${h.port}`;
const T = (id) => path.join(h.stateDir, "transcripts", `${id}.log`);
const P = (name) => path.join(h.stateDir, "ptyhost", name);
const exists = (file) => fsSync.existsSync(file);
const age = (file, ms) => {
  const at = new Date(Date.now() - ms);
  fsSync.utimesSync(file, at, at);
};
const orphanFiles = (id) => [T(id), P(`${id}.pid.json`), P(`${id}.exit.json`), P(`${id}.log`), P(`${id}.log.old`)];
function writeOrphan(id, ageMs) {
  fsSync.mkdirSync(path.dirname(T(id)), { recursive: true });
  fsSync.mkdirSync(path.dirname(P("x")), { recursive: true });
  for (const file of orphanFiles(id)) {
    fsSync.writeFileSync(file, file.endsWith(".pid.json") ? "{\"pid\":0}" : file.endsWith(".exit.json") ? "{\"code\":0}" : "orphan bytes\n");
    age(file, ageMs);
  }
}
const json = async (url, init) => {
  const res = await fetch(`${base}${url}`, init);
  return { status: res.status, body: await res.json().catch(() => null) };
};
const storage = () => json("/api/storage");
const applyNow = (body) => json("/api/storage/apply", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const terminalOf = async (id) => (await json("/api/terminals")).body?.terminals?.find((t) => t.id === id) ?? null;
async function until(fn, { timeoutMs = 20_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(intervalMs);
  }
}
// The boot pass's answer, once it ran.
const bootPass = () => until(async () => {
  const { body } = await storage();
  return body && body.pending === false && body.lastPass?.trigger === "boot" ? body : null;
}, { timeoutMs: 30_000 });
const daemonAlive = (id) => {
  try {
    const pid = JSON.parse(fsSync.readFileSync(P(`${id}.pid.json`), "utf8")).pid;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const count = (buffer, text) => buffer.toString("latin1").split(text).length - 1;
const systemCards = async () => ((await json("/api/notifications?source=system")).body?.notifications || [])
  .filter((card) => /retention|storage/i.test(JSON.stringify(card)));
let mark = 0;
const bootLogs = () => h.logs().slice(mark);

// A shell session's output, by a command and the marker it ends with.
async function run(viewer, command, marker, timeoutMs = 20_000) {
  viewer.send(`${command}; echo ${marker.replace("-", "''-")}\r`);
  await viewer.waitFor(new RegExp(marker), timeoutMs);
}
const FILLER = "yes 'retention probe filler line .......................................' | head -n 2500";

let holder = null;
try {
  // --- boot 1: a fresh state dir ----------------------------------------------------
  const first = await bootPass();
  check("boot 1: the pass ran: enforce armed by the env, nothing listed",
    first?.mode === "enforce" && first.armed === true && first.armedBy === "env" && first.candidates.length === 0,
    JSON.stringify(first && { mode: first.mode, armed: first.armed, armedBy: first.armedBy, candidates: first.candidates.length }));
  check("boot 1: nothing to do runs no ps (ps=0)", /\[retention\] pass trigger=boot mode=enforce armed=yes candidates=0 bytes=0 ps=0 /.test(h.logs()),
    h.logs().split("\n").filter((l) => l.includes("[retention]")).join(" | "));
  check("boot 1: the categories answer bytes per category",
    Array.isArray(first?.categories) && first.categories.some((c) => c.id === "transcripts") && first.totals.stateBytes > 0);
  const plain = await fetch(`${base}/api/storage/apply`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  check("boot 1: a non-JSON apply is 415", plain.status === 415, String(plain.status));

  const termA = await h.createTerminal();
  const termB = await h.createTerminal();
  const termB2 = await h.createTerminal();
  const termC = await h.createTerminal();
  const A = termA.id;
  const B = termB.id;
  const B2 = termB2.id;
  const C = termC.id;

  const va = await connectTerminal(h.port, A);
  await va.settle(800, 10_000);
  va.send(MODE_SET);
  await va.waitFor(/MODE-MARK/);
  await run(va, FILLER, "RTA-END");
  await va.settle(400, 5000);
  va.send("exit\r");
  const exitedA = await until(async () => (await terminalOf(A))?.alive === false);
  va.close();
  check("fixture: A exited under the alt screen", Boolean(exitedA));

  const vb = await connectTerminal(h.port, B);
  await vb.settle(800, 10_000);
  await run(vb, FILLER, "RTB-MARK");
  await vb.settle(400, 5000);
  vb.close();

  const vb2 = await connectTerminal(h.port, B2);
  await vb2.settle(800, 10_000);
  await run(vb2, FILLER, "RTB2-MARK");
  await vb2.settle(400, 5000);
  vb2.send("exit\r");
  await until(async () => (await terminalOf(B2))?.alive === false);
  vb2.close();

  const vc = await connectTerminal(h.port, C);
  await vc.settle(800, 10_000);
  await run(vc, FILLER, "RTC-MARK");
  await vc.settle(400, 5000);
  vc.close();
  await sleep(300);

  await h.stop();
  mark = h.logs().length;
  // B's daemon dies (a reboot's SIGKILL: no exit record); the rest live on.
  spawn("pkill", ["-9", "-f", T(B)], { stdio: "ignore" });
  await until(() => !daemonAlive(B), { timeoutMs: 5000 });
  writeOrphan(O1, 25 * HOUR);
  writeOrphan(O2, 2 * HOUR);
  fsSync.writeFileSync(T(C2), "a live stranger's transcript\n");
  fsSync.writeFileSync(P(`${C2}.log`), "daemon log\n");
  age(T(C2), 25 * HOUR);
  age(P(`${C2}.log`), 25 * HOUR);
  // A process the registry does not know whose argv names C2 (and the probe
  // dir, so the teardown sweep ends it); never rediscovered (no pid.json).
  holder = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", P(`${C2}.holder`), "--id", C2], { stdio: "ignore", detached: true });
  holder.unref();
  for (const id of [A, B, C]) age(T(id), 20 * DAY);
  const beforeA = fsSync.readFileSync(T(A));
  const sizeC = fsSync.statSync(T(C)).size;

  // --- boot 2: the pass acts --------------------------------------------------------
  await h.start(ENFORCE);
  const second = await bootPass();
  const logs2 = bootLogs();
  const drainedAt = logs2.indexOf("[boot] restore pool drained");
  const passAt = logs2.indexOf("[retention] pass trigger=boot");
  check("boot 2: the pass starts after the restore pool drained", drainedAt >= 0 && passAt > drainedAt, `${drainedAt} < ${passAt}`);
  check("boot 2: one ps for the plan (ps=1), acted", /\[retention\] pass trigger=boot mode=enforce armed=yes candidates=\d+ bytes=\d+ ps=1 .*removed=5 trimmed=2/.test(logs2),
    logs2.split("\n").filter((l) => l.includes("[retention]")).join(" | "));
  check("boot 2: the 25 h orphan's five files are removed, each logged",
    orphanFiles(O1).every((file) => !exists(file)) && (logs2.match(new RegExp(`\\[retention\\] removed (transcripts|ptyhost)/${O1}`, "g")) || []).length === 5);
  check("boot 2: the 2 h orphan is kept (orphan-young)", orphanFiles(O2).every(exists) &&
    second?.skipped?.some((s) => s.reason === "orphan-young"), JSON.stringify(second?.skipped));
  check("boot 2: a live process naming C2 keeps its files (live-daemon) and lives on",
    exists(T(C2)) && exists(P(`${C2}.log`)) && second?.skipped?.some((s) => s.reason === "live-daemon") && (() => {
      try {
        process.kill(holder.pid, 0);
        return true;
      } catch {
        return false;
      }
    })(), JSON.stringify(second?.skipped));

  const afterA = fsSync.readFileSync(T(A));
  check("A: the exited transcript is trimmed to the idle tail (plus the mode prelude)",
    afterA.length < beforeA.length && afterA.length <= TAIL + 512 && new RegExp(`\\[retention\\] trimmed transcripts/${A}\\.log ${beforeA.length} -> ${afterA.length} bytes \\(idle\\)`).test(logs2),
    `${beforeA.length} -> ${afterA.length}`);
  check("A: 0600 and the old mtime kept", (fsSync.statSync(T(A)).mode & 0o777) === 0o600 &&
    fsSync.statSync(T(A)).mtimeMs < Date.now() - 19 * DAY);
  const was = await renderThrough(beforeA);
  const now = await renderThrough(afterA);
  const screen = (r) => {
    const buffer = r.term.buffer.active;
    const rows = [];
    for (let y = buffer.baseY; y < buffer.baseY + r.term.rows; y += 1) rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
    return rows.join("\n");
  };
  check("A: the trimmed transcript renders the same screen, alt buffer and mouse mode",
    screen(now) === screen(was) && now.term.buffer.active.type === "alternate" && was.term.buffer.active.type === "alternate" &&
    inputModes(now.term).mouse === inputModes(was.term).mouse && inputModes(now.term).mouse !== "none" &&
    screen(now).includes("RTA-END"),
    `${now.term.buffer.active.type} mouse=${inputModes(now.term).mouse}`);
  // The dormant mirror re-seeds from the trimmed file on connect: the viewer's
  // replay (that snapshot) keeps the alt screen and the mouse mode too.
  const viewA = await connectTerminal(h.port, A);
  const replayA = await captureReplay(viewA, 8000);
  viewA.close();
  const seeded = await renderThrough(`\x1bc${replayA.replay}`);
  check("A: the re-seeded snapshot (a viewer's replay) shows the marker under the alt screen and the mouse mode",
    seeded.text.includes("RTA-END") && seeded.term.buffer.active.type === "alternate" &&
    inputModes(seeded.term).mouse === inputModes(was.term).mouse,
    `${seeded.term.buffer.active.type} mouse=${inputModes(seeded.term).mouse} want=${inputModes(was.term).mouse}`);

  const trimmedB = fsSync.readFileSync(T(B));
  const inodeB = fsSync.statSync(T(B)).ino;
  check("B: the dead-certain session's transcript is trimmed, its marker kept once",
    trimmedB.length <= TAIL + 512 && count(trimmedB, "RTB-MARK") === 1, `${trimmedB.length} bytes`);
  const wake = await connectTerminal(h.port, B);
  await wake.settle(800, 10_000);
  await run(wake, "true", "WAKE-B");
  await wake.settle(400, 5000);
  wake.close();
  const wokenB = fsSync.readFileSync(T(B));
  check("B: the woken daemon appends to the same inode after the ST seal",
    fsSync.statSync(T(B)).ino === inodeB && wokenB.subarray(0, trimmedB.length).equals(trimmedB) &&
    wokenB.subarray(trimmedB.length, trimmedB.length + 2).toString("latin1") === "\x1b\\" && wokenB.includes(Buffer.from("WAKE-B")),
    `${trimmedB.length} -> ${wokenB.length}`);
  check("B: its marker appears once after the wake", count(wokenB, "RTB-MARK") === 1, String(count(wokenB, "RTB-MARK")));

  check("C: the live session's transcript is untouched (live-link)", fsSync.statSync(T(C)).size === sizeC &&
    daemonAlive(C) && second?.skipped?.some((s) => s.reason === "live-link" || s.reason === "live-pid"), JSON.stringify(second?.skipped));
  const vc2 = await connectTerminal(h.port, C);
  await vc2.settle(800, 10_000);
  await run(vc2, "true", "C-STILL-HERE");
  vc2.close();
  check("C: the live shell still answers", vc2.bytes.includes("C-STILL-HERE"));

  // --- boot 3: a viewer during the hold keeps B2 -----------------------------------------
  await sleep(300);
  await h.stop();
  age(T(B2), 20 * DAY);
  const beforeB2 = fsSync.statSync(T(B2));
  mark = h.logs().length;
  await h.start({ ...ENFORCE, SCRIPTORIUM_TEST_RETENTION_HOLD_MS: "3000" });
  const held = await until(() => bootLogs().includes(`[test] retention held before ${B2}`), { timeoutMs: 30_000 });
  check("boot 3: the pass holds before B2's trim", Boolean(held));
  const vb2b = await connectTerminal(h.port, B2);
  await captureReplay(vb2b, 8000);
  await bootPass();
  vb2b.close();
  const afterB2 = fsSync.statSync(T(B2));
  check("boot 3: a viewer that joined during the hold keeps B2 whole (same inode, same size)",
    afterB2.ino === beforeB2.ino && afterB2.size === beforeB2.size && !bootLogs().includes(`trimmed transcripts/${B2}`),
    `${beforeB2.size} -> ${afterB2.size}`);

  // --- boot 4: report mode ------------------------------------------------------------
  await sleep(300);
  await h.stop();
  writeOrphan(O3, 25 * HOUR);
  mark = h.logs().length;
  await h.start({ ...ENFORCE, SCRIPTORIUM_RETENTION: "report" });
  const report = await bootPass();
  const listedO3 = report?.candidates?.filter((c) => c.path.includes(O3)) ?? [];
  check("boot 4: report lists the orphan and keeps it", report?.mode === "report" && report.armed === false &&
    listedO3.length === 5 && orphanFiles(O3).every(exists) && /pass trigger=boot mode=report armed=no .* ps=1 /.test(bootLogs()),
    JSON.stringify(report && { mode: report.mode, listed: listedO3.length }));
  check("boot 4: no notification or system card about retention", (await systemCards()).length === 0);
  check("boot 4: the candidate shape", listedO3.every((c) => c.provider === "terminals" && c.action === "delete" &&
    c.reason === "orphan" && Number.isInteger(c.bytes) && typeof c.modifiedAt === "string" && !("ref" in c)), JSON.stringify(listedO3[0]));
  const unknown = await applyNow({ providers: ["nope"] });
  check("boot 4: an unknown provider is 400", unknown.status === 400 && unknown.body?.code === "unknown-provider");
  // B2 (listed for an idle trim) keeps a viewer through the applies, so it
  // stays whole for boot 5's owner check.
  const keepB2 = await connectTerminal(h.port, B2);
  await captureReplay(keepB2, 8000);
  const settingsBefore = fsSync.readFileSync(h.settingsFile);
  const stale = await applyNow({ scanId: "0000000000000000" });
  check("boot 4: a stale scanId is 409 scan-changed with the fresh plan, one ps, nothing done",
    stale.status === 409 && stale.body?.code === "scan-changed" && typeof stale.body.scanId === "string" &&
    orphanFiles(O3).every(exists) && /apply refused scan-changed candidates=\d+ ps=1/.test(bootLogs()), JSON.stringify(stale.body)?.slice(0, 300));
  const applied = await applyNow({ scanId: stale.body?.scanId });
  await sleep(700);
  keepB2.close();
  check("boot 4: Apply now in report acts once, arms nothing, leaves settings.json as is",
    applied.status === 200 && applied.body?.armedNow === false && applied.body.mode === "report" && applied.body.removed === 5 &&
    applied.body.trimmed === 0 &&
    orphanFiles(O3).every((file) => !exists(file)) && fsSync.readFileSync(h.settingsFile).equals(settingsBefore),
    JSON.stringify(applied.body)?.slice(0, 300));

  // --- boot 5: the owner (legacy) ---------------------------------------------------------
  await sleep(300);
  await h.stop();
  writeOrphan(O4, 25 * HOUR);
  const b2Size = fsSync.statSync(T(B2)).size;
  mark = h.logs().length;
  await h.start(UNSET, { settings: { ...BASE_SETTINGS, budgets: { preset: "legacy", rule: "settings", at: "2026-10-01T00:00:00.000Z" } } });
  const owner = await bootPass();
  check("boot 5 (owner): report, unarmed, not waiting, preset legacy", owner?.mode === "report" && owner.armed === false &&
    owner.waitingForApply === false && owner.preset === "legacy", JSON.stringify(owner && { mode: owner.mode, preset: owner.preset }));
  check("boot 5 (owner): nothing removed or trimmed (orphan and idle transcript kept)",
    orphanFiles(O4).every(exists) && fsSync.statSync(T(B2)).size === b2Size && !/\[retention\] (removed|trimmed) /.test(bootLogs()));
  const diag = (await json("/api/diagnostics")).body;
  const items = Object.fromEntries((diag?.budgets?.items || []).map((item) => [item.key, item]));
  const want = { "retention.mode": "report", "terminal.transcriptIdleDays": 0, "terminal.transcriptIdleTailBytes": 1_048_576, "terminal.transcriptBudgetBytes": 0 };
  // Source "default" unless the checkout's .env.local names one (it is the
  // owner's file layer too); never "env".
  check("boot 5 (owner): /api/diagnostics budgets lists the four at their legacy values",
    diag?.budgets?.preset === "legacy" && Object.entries(want).every(([key, value]) => items[key]?.value === value && items[key]?.source !== "env"),
    JSON.stringify(Object.keys(want).map((key) => items[key])));
  const config = (await json("/api/config")).body || {};
  check("boot 5 (owner): /api/config carries no retention or storage key",
    !Object.keys(config).some((key) => /retention|storage|enforce/i.test(key)), Object.keys(config).join(","));
  check("boot 5 (owner): no system card about retention", (await systemCards()).length === 0);

  // --- boot 6: enforce after a preset switch waits for Apply now ------------------------------
  await sleep(300);
  await h.stop();
  mark = h.logs().length;
  await h.start(BLANK, { settings: { ...BASE_SETTINGS, budgets: { preset: "default", rule: "set", at: "2026-10-02T00:00:00.000Z" } } });
  const waiting = await bootPass();
  check("boot 6: enforce from the preset (a blank mode line names nothing) waits for Apply now; nothing acted",
    waiting?.mode === "enforce" && waiting.armed === false && waiting.waitingForApply === true && orphanFiles(O4).every(exists),
    JSON.stringify(waiting && { mode: waiting.mode, armed: waiting.armed, waiting: waiting.waitingForApply }));
  const armedNow = await applyNow({ scanId: waiting?.scanId });
  const stored = await until(() => {
    try {
      return JSON.parse(fsSync.readFileSync(h.settingsFile, "utf8")).budgets?.enforceArmedAt ? JSON.parse(fsSync.readFileSync(h.settingsFile, "utf8")).budgets : null;
    } catch {
      return null;
    }
  }, { timeoutMs: 5000 });
  check("boot 6: Apply now arms and acts; settings.json keeps the preset and records enforceArmedAt",
    armedNow.status === 200 && armedNow.body?.armedNow === true && armedNow.body.armedBy === "apply" &&
    orphanFiles(O4).every((file) => !exists(file)) && stored?.preset === "default" && stored.rule === "set" &&
    Number.isFinite(Date.parse(stored.enforceArmedAt)), JSON.stringify({ body: armedNow.body && { armedNow: armedNow.body.armedNow, armedBy: armedNow.body.armedBy }, stored }));
  const armed = (await storage()).body;
  check("boot 6: GET /api/storage then says armed by apply", armed?.armed === true && armed.armedBy === "apply" && armed.waitingForApply === false);

  // --- boot 7: a corrupt registry ------------------------------------------------------------
  await sleep(300);
  await h.stop();
  writeOrphan(O5, 25 * HOUR);
  fsSync.writeFileSync(path.join(h.stateDir, "terminals.json"), "{ not json");
  mark = h.logs().length;
  await h.start(ENFORCE);
  const corrupt = await bootPass();
  check("boot 7: a corrupt terminals.json skips the orphan rule (registry-quarantined)",
    corrupt?.skipped?.some((s) => s.reason === "registry-quarantined") && orphanFiles(O5).every(exists),
    JSON.stringify(corrupt?.skipped));

  // --- boot 8: no registry, every daemon gone ------------------------------------------------------
  await sleep(300);
  await h.stop();
  await h.killSessionHosts();
  fsSync.rmSync(path.join(h.stateDir, "terminals.json"), { force: true });
  const transcripts = fsSync.readdirSync(path.join(h.stateDir, "transcripts")).sort();
  mark = h.logs().length;
  await h.start(ENFORCE);
  const empty = await bootPass();
  check("boot 8: an empty registry beside transcripts skips the orphan rule (registry-empty), every transcript kept",
    empty?.skipped?.some((s) => s.reason === "registry-empty") && orphanFiles(O5).every(exists) &&
    transcripts.every((name) => exists(path.join(h.stateDir, "transcripts", name))), JSON.stringify(empty?.skipped));
} finally {
  try {
    if (holder?.pid) process.kill(holder.pid, "SIGKILL");
  } catch {
    // already gone
  }
  await h.shutdown();
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", h.baseDir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
}

finish("probe-retention-transcripts");
