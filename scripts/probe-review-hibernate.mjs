// Real-server probe for Reviews hibernation: the service's sweep →
// server.js hibernateReviewTerminal → terminal-host hibernateTerminalSession,
// and Restore → restoreReviewTerminal → wakeTerminalSession. An isolated
// server (the Reviews real-server harness: fake gh, fake Codex, temp
// STATE_DIR) with REPORT_VIEWER_TEST_REVIEW_HIBERNATE_MS=1500.
//
// A review session whose PR merges hibernates once quiet: its ptyhost daemon,
// shell and Codex end; the registry keeps the entry (hibernatedAt) and the
// transcript; the card offers Restore. A viewer that connects meanwhile gets
// the history and never respawns it, and its typing goes nowhere; a server
// restart keeps it down. Restore (JSON only, else 415) starts a fresh shell
// over the kept history and arms the recorded Codex session's resume (no
// thread row exists here, so recovery reports it blocked instead of
// launching); the card opens the session again. Teardown pkills the harness's
// temp root and state dir.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { captureReplay, check, connectTerminal, finish, sleep } from "./probe-lib.mjs";
import { bootReviewsRealServer } from "./fixtures/pr-reviews-real-server.mjs";
import { readScenario, writeScenario } from "./fixtures/fake-gh-pr-reviews.mjs";

const REPO = "acme/app";
const NUMBER = 12760;
const KEY = `${REPO}#${NUMBER}`;
const SESSION_ID = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
let r = null;

async function until(read, timeoutMs = 15_000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};
// Every process under pid, from one ps snapshot.
function descendants(pid) {
  const children = new Map();
  for (const line of execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (!match) continue;
    const list = children.get(Number(match[2])) || [];
    list.push(Number(match[1]));
    children.set(Number(match[2]), list);
  }
  const found = [];
  const queue = [pid];
  while (queue.length) for (const child of children.get(queue.shift()) || []) { found.push(child); queue.push(child); }
  return found;
}

try {
  r = await bootReviewsRealServer({
    kind: "review-hibernate",
    // No Codex thread database: a restore's resume is armed but cannot launch.
    env: { REPORT_VIEWER_TEST_REVIEW_HIBERNATE_MS: "1500", REPORT_VIEWER_CODEX_STATE_DB: "/nonexistent/rv-probe-codex-state.sqlite" },
  });
  const { api, harness } = r;
  const stateDir = harness.stateDir;
  const registry = () => JSON.parse(fs.readFileSync(path.join(stateDir, "terminals.json"), "utf8"));
  const entryOf = (id) => registry().terminals.find((item) => item.id === id) || null;
  const pidFile = (id) => path.join(stateDir, "ptyhost", `${id}.pid.json`);
  const daemonPid = (id) => { try { return Number(JSON.parse(fs.readFileSync(pidFile(id), "utf8")).pid) || 0; } catch { return 0; } };
  const socketOf = (id) => path.join(stateDir, "ptyhost", `${id.slice(0, 13)}.sock`);
  const daemonsFor = (id) => { try { return execFileSync("pgrep", ["-f", socketOf(id)], { encoding: "utf8" }).trim().split("\n").filter(Boolean); } catch { return []; } };
  const cardOf = async () => (await api("GET", "/api/pr-reviews")).json?.cards?.find((card) => card.key === KEY) || null;
  const refresh = async () => { await sleep(3_200); return api("POST", "/api/pr-reviews/refresh"); };

  // --- a review session, finished ------------------------------------------------
  await api("POST", "/api/pr-reviews/refresh");
  const started = await api("POST", "/api/pr-reviews/runs", { repository: REPO, number: NUMBER, clientRequestId: "hib-start" });
  const runId = started.json?.run?.id;
  const terminalId = started.json?.run?.terminalId;
  check("launch: a review session starts (202)", started.status === 202 && Boolean(runId && terminalId), JSON.stringify(started.json)?.slice(0, 200));
  const ready = await until(async () => {
    const run = (await api("GET", `/api/pr-reviews/runs/${runId}`)).json?.run;
    return run?.state === "ready" ? run : null;
  }, 25_000);
  check("launch: Codex finishes its launch turn (ready)", Boolean(ready));
  const pid = await until(() => daemonPid(terminalId), 5_000);
  const tree = pid ? [pid, ...descendants(pid)] : [];
  check("launch: the session runs under a ptyhost daemon with a shell and Codex under it", tree.length >= 3, JSON.stringify(tree));
  let viewer = await connectTerminal(harness.port, terminalId);
  const before = (await captureReplay(viewer)).replay;
  viewer.close();
  const marker = /Worked for/.test(before) ? "Worked for" : before.trim().split("\n").filter((line) => line.trim().length > 6).at(-1)?.trim().slice(0, 20);
  check("launch: the session has history to keep", Boolean(marker), JSON.stringify(before.slice(-200)));
  const transcript = path.join(stateDir, "transcripts", `${terminalId}.log`);
  const transcriptBytes = fs.existsSync(transcript) ? fs.statSync(transcript).size : null;

  // --- the PR merges; the quiet session hibernates ---------------------------------
  const scenario = readScenario(r.fixtureDir);
  const pull = scenario.pulls.find((item) => item.number === NUMBER);
  const at = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
  Object.assign(pull, { state: "closed", merged: true, merged_at: at, closed_at: at, updated_at: at, requested_reviewers: [] });
  writeScenario(r.fixtureDir, scenario);
  await refresh();
  const hibernated = await until(async () => {
    const run = (await api("GET", `/api/pr-reviews/runs/${runId}`)).json?.run;
    return run?.state === "closed" ? run : null;
  }, 20_000);
  check("hibernate: the merged PR's quiet session closes (run closed, not live, same terminal)",
    hibernated?.live === false && hibernated.terminalId === terminalId, JSON.stringify(hibernated)?.slice(0, 200));
  const gone = await until(() => tree.every((p) => !alive(p)), 8_000);
  check("hibernate: the daemon, the shell and Codex have all exited", Boolean(gone), JSON.stringify(tree.filter(alive)));
  check("hibernate: no daemon holds the socket", daemonsFor(terminalId).length === 0 && !fs.existsSync(socketOf(terminalId)));
  const entry = entryOf(terminalId);
  check("hibernate: the registry keeps the terminal, marked hibernated", Boolean(entry?.hibernatedAt) && entry.purpose === "review", JSON.stringify(entry)?.slice(0, 200));
  check("hibernate: the transcript is kept", transcriptBytes != null && fs.existsSync(transcript) && fs.statSync(transcript).size >= transcriptBytes);
  let card = await cardOf();
  check("hibernate: the card offers Restore", card?.primary === "restore" && JSON.stringify(card.actions) === JSON.stringify(["restore", "openOnGithub"]) && /session closed/.test(card.note || ""),
    JSON.stringify(card && { primary: card.primary, actions: card.actions, note: card.note }));

  // --- a viewer meanwhile: history, no respawn, no input ----------------------------
  viewer = await connectTerminal(harness.port, terminalId);
  const shown = (await captureReplay(viewer)).replay;
  check("viewer: a viewer of the hibernated session gets its history", shown.includes(marker), JSON.stringify(shown.slice(-200)));
  viewer.send("echo typed-while-hibernated\r");
  await sleep(2_500);
  check("viewer: connecting and typing never respawn it", daemonsFor(terminalId).length === 0 && Boolean(entryOf(terminalId)?.hibernatedAt));
  check("viewer: the typed input reached nothing", !viewer.bytes.includes("typed-while-hibernated"));
  viewer.close();

  // --- a server restart keeps it down; seed the recorded Codex session --------------
  await harness.stop();
  const saved = registry();
  const stored = saved.terminals.find((item) => item.id === terminalId);
  stored.agentResume = { version: 1, provider: "codex", sessionId: SESSION_ID, cwd: r.repo, foregroundActive: false, capturedAt: at, updatedAt: at };
  fs.writeFileSync(path.join(stateDir, "terminals.json"), JSON.stringify(saved));
  await harness.start();
  await sleep(2_500);
  check("restart: a restart keeps it hibernated, no daemon", daemonsFor(terminalId).length === 0 && Boolean(entryOf(terminalId)?.hibernatedAt));
  card = await cardOf();
  check("restart: the card still offers Restore", card?.primary === "restore", JSON.stringify(card && { primary: card.primary }));
  viewer = await connectTerminal(harness.port, terminalId);
  const afterRestart = (await captureReplay(viewer)).replay;
  check("restart: a viewer after the restart gets the history from disk", afterRestart.includes(marker), JSON.stringify(afterRestart.slice(-200)));
  await sleep(2_000);
  check("restart: …and still never respawns it", daemonsFor(terminalId).length === 0);
  viewer.close();

  // --- Restore -------------------------------------------------------------------------
  const plain = await fetch(`${r.base}/api/pr-reviews/runs/${runId}/restore`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: "clientRequestId=hib-restore",
  });
  const plainBody = await plain.json().catch(() => null);
  check("restore: a non-JSON POST is 415 unsupported-media-type", plain.status === 415 && plainBody?.code === "unsupported-media-type", `${plain.status} ${JSON.stringify(plainBody)}`);
  check("restore: …and wakes nothing", daemonsFor(terminalId).length === 0 && Boolean(entryOf(terminalId)?.hibernatedAt));
  const restored = await api("POST", `/api/pr-reviews/runs/${runId}/restore`, { clientRequestId: "hib-restore" });
  check("restore: 202 {run} live on the same terminal", restored.status === 202 && restored.json?.run?.live === true && restored.json.run.terminalId === terminalId,
    `${restored.status} ${JSON.stringify(restored.json)?.slice(0, 200)}`);
  const back = await until(() => daemonsFor(terminalId).length > 0, 10_000);
  check("restore: a fresh daemon runs the terminal again", Boolean(back));
  check("restore: the registry mark is cleared", !entryOf(terminalId)?.hibernatedAt);
  const recovery = await until(async () => {
    const summary = (await api("GET", "/api/terminals")).json?.terminals?.find((item) => item.id === terminalId);
    const state = summary?.agentRecovery?.state;
    return state && state !== "inactive" && state !== "tracked" ? summary.agentRecovery : null;
  }, 10_000);
  check("restore: the recorded Codex session's resume was armed (blocked here: no thread row)",
    recovery?.sessionId === SESSION_ID && ["blocked", "launching"].includes(recovery.state), JSON.stringify(recovery));
  viewer = await connectTerminal(harness.port, terminalId);
  const woken = (await captureReplay(viewer)).replay;
  check("restore: the restored session keeps its history", woken.includes(marker), JSON.stringify(woken.slice(-200)));
  await viewer.settle(800, 6_000);
  viewer.send("echo restored-$((6*7))\r");
  let echoed = false;
  try { await viewer.waitFor(/restored-42/, 8_000); echoed = true; } catch { /* reported below */ }
  check("restore: the fresh shell takes input", echoed, JSON.stringify(viewer.bytes.slice(-200)));
  viewer.close();
  card = await cardOf();
  check("restore: the card opens the live session again", card?.primary === "open" && card.run?.live === true, JSON.stringify(card && { primary: card.primary, live: card.run?.live }));
  const replay = await api("POST", `/api/pr-reviews/runs/${runId}/restore`, { clientRequestId: "hib-restore" });
  check("restore: a replayed request answers 202", replay.status === 202 && daemonsFor(terminalId).length === 1);
  const again = await api("POST", `/api/pr-reviews/runs/${runId}/restore`, { clientRequestId: "hib-restore-2" });
  check("restore: a live session is 409 not-restorable", again.status === 409 && again.json?.code === "not-restorable", `${again.status} ${JSON.stringify(again.json)}`);

  // --- a shell job holding the tty is use the activity machine never sees ---------------
  const runState = async () => (await api("GET", `/api/pr-reviews/runs/${runId}`)).json?.run?.state;
  const sleeperUnder = () => {
    const daemon = daemonPid(terminalId);
    if (!daemon) return 0;
    for (const child of descendants(daemon)) {
      try {
        if (execFileSync("ps", ["-p", String(child), "-o", "command="], { encoding: "utf8" }).trim() === "sleep 120") return child;
      } catch { /* gone */ }
    }
    return 0;
  };
  viewer = await connectTerminal(harness.port, terminalId);
  await captureReplay(viewer);
  viewer.send("sleep 120\r");
  const sleeper = await until(sleeperUnder, 8_000);
  check("job: a foreground job runs in the restored shell", Boolean(sleeper));
  await sleep(6_000); // four quiet windows, many sweeps
  check("job: a quiet session whose tty a job holds is never hibernated (run live, daemon and job alive)",
    (await runState()) !== "closed" && daemonsFor(terminalId).length === 1 && alive(sleeper) && !entryOf(terminalId)?.hibernatedAt);
  viewer.send("\x03");
  const after = await until(async () => ((await runState()) === "closed" ? true : null), 15_000);
  check("job: once the job ended, the quiet session hibernates", Boolean(after) && Boolean(await until(() => daemonsFor(terminalId).length === 0 && Boolean(entryOf(terminalId)?.hibernatedAt), 8_000)));
  viewer.close();

  // --- close ---------------------------------------------------------------------------
  const closed = await api("POST", `/api/pr-reviews/runs/${runId}/close`, { clientRequestId: "hib-close" });
  check("close: Close session on a hibernated run ends it for good", closed.status === 200 && Boolean(await until(() => daemonsFor(terminalId).length === 0 && !entryOf(terminalId), 10_000)));
  const gh = r.ghReadOnly();
  check("gh: every call was a GET api read", gh.calls > 0 && gh.bad.length === 0, JSON.stringify(gh.bad.slice(0, 2)));
} catch (error) {
  check("hibernate probe completed without throwing", false, error?.stack || String(error));
} finally {
  await r?.teardown().catch(() => {});
}
finish("probe-review-hibernate");
