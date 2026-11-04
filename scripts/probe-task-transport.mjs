// WAKE task-store TRANSPORT probe — the WS/HTTP wiring in server.js (chunk 2).
// The surfacing ENGINE + state machine are exhaustively unit-tested by
// probe-task-store.mjs (server-free); this probe pins the PLUMBING:
//   ws connect + ready + hello->snapshot (silent) · POST command -> delta push ·
//   GET snapshot fallback · multi-tab convergence · rejected command is ok:false
//   NOT an HTTP error · idempotent double-tap · sweep-driven surface broadcasts ·
//   restart-survival · invariants stay clean over the wire.
// Boots its own isolated server (throwaway state dir, random port) via
// bootProbeServer — whose shutdown() does `pkill -f <stateDir>` (the hard rule).
import { WebSocket } from "ws";
import { bootProbeServer, check, finish, sleep } from "./probe-lib.mjs";

const base = (port) => `http://127.0.0.1:${port}`;
async function post(port, route, body) {
  const res = await fetch(`${base(port)}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}
async function getJson(port, route) {
  const res = await fetch(`${base(port)}${route}`);
  return res.json();
}

// A WS task client — applies snapshot + deltas by id, the same contract the FE
// follows, so client.tasks is the rendered truth.
function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/tasks/socket`);
    const client = {
      ws,
      messages: [],
      tasks: new Map(),
      send: (o) => ws.send(JSON.stringify(o)),
      hello() {
        const got = this.waitFor((m) => m.type === "snapshot", 4000);
        this.send({ type: "hello" });
        return got;
      },
      waitFor(predicate, ms = 4000) {
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            ws.off("message", onMsg);
            rej(new Error("waitFor timed out"));
          }, ms);
          const onMsg = () => {
            const hit = this.messages.find(predicate);
            if (hit) {
              clearTimeout(timer);
              ws.off("message", onMsg);
              res(hit);
            }
          };
          ws.on("message", onMsg);
        });
      },
      close() {
        ws.close();
        return new Promise((r) => ws.once("close", r));
      },
    };
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      client.messages.push(msg);
      if (msg.type === "snapshot") {
        client.tasks = new Map();
        for (const t of msg.tasks || []) client.tasks.set(t.id, t);
      } else if (msg.type === "delta") {
        if (msg.removed) client.tasks.delete(msg.task.id);
        else if (msg.task) client.tasks.set(msg.task.id, msg.task);
      }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

const h = await bootProbeServer({
  env: { REPORT_VIEWER_TASKS: "1", REPORT_VIEWER_TASKS_TEST: "1", REPORT_VIEWER_NOTIF: "0" },
});
const port = h.port;

try {
  // 1) connect: a `ready` frame precedes hello; the initial snapshot is empty + silent
  const a = await connectWs(port);
  const ready = await a.waitFor((m) => m.type === "ready", 2000);
  check("attach sends a ready frame carrying seq", typeof ready.seq === "number");
  const snap = await a.hello();
  check("initial snapshot is empty", (snap.tasks || []).length === 0);
  check("snapshot carries baseSeq", typeof snap.baseSeq === "number");

  // 1b) Normal-mode terminal `s`: the production command verifies the terminal,
  // derives its label server-side, and atomically emits the canonical hot entity
  // already asleep. It must never expose generic hotSignal fabrication to the FE.
  const beforeUnknownTerminal = (await getJson(port, "/api/tasks")).stats;
  const unknownTerminalSleep = await post(port, "/api/tasks/sleep-terminal", {
    terminalId: "not-a-terminal",
    date: Date.now() + 60_000,
    commandId: "cmd-terminal-sleep-missing",
  });
  check("sleep-terminal rejects an id outside the live terminal registry",
    unknownTerminalSleep.status === 200 &&
      unknownTerminalSleep.json.ok === false &&
      unknownTerminalSleep.json.reason === "terminal-not-found" &&
      (await getJson(port, "/api/tasks")).stats.globalSeq ===
        beforeUnknownTerminal.globalSeq);
  check("a rejected command also carries the envelope's code and error (4.5b), reason kept",
    unknownTerminalSleep.json.code === "terminal_not_found" &&
      typeof unknownTerminalSleep.json.error === "string" && unknownTerminalSleep.json.error !== "",
    JSON.stringify(unknownTerminalSleep.json));

  const realTerminal = await h.createTerminal();
  const terminalWakeAt = Date.now() + 17 * 60_000;
  const terminalSleepA = await post(port, "/api/tasks/sleep-terminal", {
    terminalId: realTerminal.id,
    date: terminalWakeAt,
    commandId: "cmd-terminal-sleep-1",
    // These caller-controlled fields must be ignored; the server owns them.
    title: "forged title",
    hotType: "waiting-for-input",
    lane: "cool",
  });
  check("sleep-terminal returns the stable hot id + asleep state",
    terminalSleepA.json.ok === true &&
      terminalSleepA.json.id === `hot:${realTerminal.id}` &&
      terminalSleepA.json.state === "asleep");
  const terminalSleepDelta = await a.waitFor(
    (message) =>
      message.type === "delta" &&
      message.task?.id === terminalSleepA.json.id &&
      message.task?.state === "asleep",
  );
  const expectedTerminalLabel =
    realTerminal.cwd.split("/").filter(Boolean).at(-1) || "terminal";
  check("sleep-terminal's first delta is canonical + already asleep",
    terminalSleepDelta.task.source === "agent" &&
      terminalSleepDelta.task.sourceRef?.source === "agent" &&
      terminalSleepDelta.task.sourceRef?.key === realTerminal.id &&
      terminalSleepDelta.task.lane === "hot" &&
      terminalSleepDelta.task.state === "asleep" &&
      terminalSleepDelta.task.hotType === "completion" &&
      terminalSleepDelta.task.hotClear === "manual" &&
      terminalSleepDelta.task.hotDim === false &&
      terminalSleepDelta.task.title === expectedTerminalLabel &&
      terminalSleepDelta.task.title !== "forged title" &&
      terminalSleepDelta.task.trigger?.date === terminalWakeAt &&
      Number.isFinite(terminalSleepDelta.task.stateTimes?.sleptAt));
  check("sleep-terminal emits no transient open hot delta",
    a.messages.filter(
      (message) =>
        message.type === "delta" &&
        message.task?.id === terminalSleepA.json.id &&
        message.task?.state === "open",
    ).length === 0);

  const terminalSleepB = await post(port, "/api/tasks/sleep-terminal", {
    terminalId: realTerminal.id,
    date: terminalWakeAt,
    commandId: "cmd-terminal-sleep-1",
  });
  check("a retried terminal sleep recalls the same acknowledgement",
    terminalSleepB.json.id === terminalSleepA.json.id &&
      terminalSleepB.json.state === "asleep");
  check("a retried terminal sleep emits only one creation delta",
    a.messages.filter(
      (message) =>
        message.type === "delta" && message.task?.id === terminalSleepA.json.id,
    ).length === 1);
  check("terminal sleep leaves the store invariants clean",
    (await getJson(port, "/api/tasks/_test/invariants")).violations.length === 0);

  await post(port, "/api/tasks/done", { id: terminalSleepA.json.id });
  await h.deleteTerminal(realTerminal.id);
  const closedTerminalSleep = await post(port, "/api/tasks/sleep-terminal", {
    terminalId: realTerminal.id,
    date: Date.now() + 60_000,
    commandId: "cmd-terminal-sleep-closed",
  });
  check("sleep-terminal rejects a terminal removed before submit",
    closedTerminalSleep.json.ok === false &&
      closedTerminalSleep.json.reason === "terminal-not-found");

  // 2) capture via POST -> delta pushed to the WS client; GET reflects it
  const cap = await post(port, "/api/tasks/capture", { title: "buy mom a gift" });
  check("capture returns ok + an opaque id", cap.json.ok && typeof cap.json.id === "string" && cap.json.id.startsWith("manual:"));
  const id = cap.json.id;
  const d1 = await a.waitFor((m) => m.type === "delta" && m.task?.id === id);
  check("capture broadcasts a delta to the WS client", a.tasks.has(id));
  check("captured task lands in the tray (surfaceReason=capture)", d1.task.state === "tray" && d1.task.surfaceReason === "capture");
  const httpSnap = await getJson(port, "/api/tasks");
  check("GET /api/tasks HTTP fallback reflects the task", httpSnap.tasks.some((t) => t.id === id));

  // 2b) capture with a wake time is one atomic dormant creation. Retrying the
  // same commandId returns the cached response and cannot mint or emit a second.
  const wakeAt = Date.now() + 5 * 60_000;
  const wakeCapA = await post(port, "/api/tasks/capture", {
    title: "call the dentist",
    body: "ask about Tuesday",
    wakeAt,
    commandId: "cmd-cap-wake-1",
  });
  check("wakeAt capture returns an opaque id + asleep state",
    wakeCapA.json.ok === true &&
      wakeCapA.json.state === "asleep" &&
      typeof wakeCapA.json.id === "string" &&
      wakeCapA.json.id.startsWith("manual:"));
  const wakeId = wakeCapA.json.id;
  const wakeDelta = await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === wakeId,
  );
  check("wakeAt capture's first delta is already asleep with no tray bookkeeping",
    wakeDelta.task.state === "asleep" &&
      wakeDelta.task.trigger.date === wakeAt &&
      Number.isFinite(wakeDelta.task.stateTimes.sleptAt) &&
      wakeDelta.task.stateTimes.surfacedAt == null &&
      wakeDelta.task.surfaceReason == null);
  const wakeCapB = await post(port, "/api/tasks/capture", {
    title: "call the dentist",
    body: "ask about Tuesday",
    wakeAt,
    commandId: "cmd-cap-wake-1",
  });
  check("retried wakeAt capture returns the cached id + state",
    wakeCapB.json.id === wakeId && wakeCapB.json.state === "asleep");
  check("retried wakeAt capture emits only one creation delta",
    a.messages.filter((m) => m.type === "delta" && m.task?.id === wakeId).length === 1);
  const wakeHttpTask = (await getJson(port, "/api/tasks")).tasks.find((t) => t.id === wakeId);
  check("GET reflects the scheduled capture without losing ordinary fields",
    wakeHttpTask?.state === "asleep" &&
      wakeHttpTask.title === "call the dentist" &&
      wakeHttpTask.body === "ask about Tuesday");

  const beforeInvalidWake = (await getJson(port, "/api/tasks")).stats;
  const deltaCountBeforeInvalidWake = a.messages.filter((m) => m.type === "delta").length;
  const invalidWake = await post(port, "/api/tasks/capture", {
    title: "must not exist",
    wakeAt: Date.now() - 1000,
  });
  const afterInvalidWake = (await getJson(port, "/api/tasks")).stats;
  check("invalid wakeAt capture is a normal rejected command",
    invalidWake.status === 200 &&
      invalidWake.json.ok === false &&
      invalidWake.json.reason === "invalid-date" &&
      invalidWake.json.id == null);
  check("invalid wakeAt creates nothing, advances no seq, and emits no delta",
    afterInvalidWake.items === beforeInvalidWake.items &&
      afterInvalidWake.globalSeq === beforeInvalidWake.globalSeq &&
      a.messages.filter((m) => m.type === "delta").length === deltaCountBeforeInvalidWake);

  // 3) sleep via POST -> dormant + delta; invariants clean over the wire
  const slept = await post(port, "/api/tasks/sleep", { id, date: Date.now() + 60_000 });
  check("sleep returns ok", slept.json.ok === true);
  await a.waitFor((m) => m.type === "delta" && m.task?.id === id && m.task.state === "asleep");
  check("sleep moves the task to asleep (invisible)", a.tasks.get(id).state === "asleep");
  const inv1 = await getJson(port, "/api/tasks/_test/invariants");
  check("no invariant violations after sleep", inv1.violations.length === 0);

  // 4) a REJECTED command is ok:false (HTTP 200), NOT a transport error
  const noBackstop = await post(port, "/api/tasks/wait", { id, who: "quinn" });
  check("wait without a backstop -> HTTP 200 with ok:false (inv 3)", noBackstop.status === 200 && noBackstop.json.ok === false && noBackstop.json.reason === "backstop-required");
  check("the rejection's code is its reason in snake_case, with a message",
    noBackstop.json.code === "backstop_required" && noBackstop.json.error === "Waiting needs a backstop date.",
    JSON.stringify(noBackstop.json));
  const pastDate = await post(port, "/api/tasks/sleep", { id, date: Date.now() - 1000 });
  check("sleep with a past date -> ok:false invalid-date (inv 1)", pastDate.json.ok === false && pastDate.json.reason === "invalid-date");
  const unknown = await post(port, "/api/tasks/frobnicate", { id });
  check("an unknown command is a 404 in the envelope",
    unknown.status === 404 &&
      JSON.stringify(unknown.json) ===
        JSON.stringify({ ok: false, code: "unknown_task_command", error: "unknown task command: frobnicate" }),
    JSON.stringify(unknown.json));
  const inherited = await post(port, "/api/tasks/constructor", { id });
  check("an inherited name (constructor) is an unknown command too, never Object",
    inherited.status === 404 && inherited.json?.code === "unknown_task_command", JSON.stringify(inherited.json));

  // 5) multi-tab convergence — a 2nd tab sees existing state + future deltas
  const b = await connectWs(port);
  const snapB = await b.hello();
  check("second tab snapshot includes the existing task", (snapB.tasks || []).some((t) => t.id === id));
  const cap2 = await post(port, "/api/tasks/capture", { title: "second" });
  const id2 = cap2.json.id;
  await a.waitFor((m) => m.type === "delta" && m.task?.id === id2);
  await b.waitFor((m) => m.type === "delta" && m.task?.id === id2);
  check("both tabs converge on the new task", a.tasks.has(id2) && b.tasks.has(id2));

  // 6) idempotent double-tap — pick twice ok; done twice (2nd is a noop)
  await post(port, "/api/tasks/pick", { id: id2 });
  const pick2 = await post(port, "/api/tasks/pick", { id: id2 });
  check("double pick is idempotent (still today)", pick2.json.ok && a.tasks.get(id2) && (await getJson(port, "/api/tasks")).tasks.find((t) => t.id === id2).state === "today");
  await post(port, "/api/tasks/done", { id: id2 });
  await a.waitFor((m) => m.type === "delta" && m.task?.id === id2 && m.removed);
  check("done removes the task (delta removed=true)", !a.tasks.has(id2));
  const doneAgain = await post(port, "/api/tasks/done", { id: id2 });
  check("done on an already-gone id is a safe noop", doneAgain.json.ok === true && doneAgain.json.noop === true);

  // 6b) commandId idempotency — capture/nudge are NOT self-idempotent, so a
  //     retry with the SAME commandId must return the CACHED response (no
  //     duplicate task, no double-advanced ladder); a DISTINCT id is a new intent.
  const before = (await getJson(port, "/api/tasks")).stats.items;
  const capA = await post(port, "/api/tasks/capture", { title: "retried capture", commandId: "cmd-cap-1" });
  const capB = await post(port, "/api/tasks/capture", { title: "retried capture", commandId: "cmd-cap-1" }); // retry
  check("retried capture (same commandId) returns the SAME id — no duplicate", capA.json.id === capB.json.id);
  check("retried capture did not create a second task", (await getJson(port, "/api/tasks")).stats.items === before + 1);
  // nudge: set up a waiting item, nudge it, retry with the same commandId
  const wid = (await post(port, "/api/tasks/capture", { title: "await quinn" })).json.id;
  await post(port, "/api/tasks/wait", { id: wid, who: "quinn", backstop: Date.now() + 5 * 24 * 3600e3 });
  const n1 = await post(port, "/api/tasks/nudge", { id: wid, commandId: "cmd-nudge-1" });
  const n1retry = await post(port, "/api/tasks/nudge", { id: wid, commandId: "cmd-nudge-1" }); // retry
  check("retried nudge (same commandId) returns the cached response — ladder NOT double-advanced", n1.json.nudgeCount === 1 && n1retry.json.nudgeCount === 1);
  const n2 = await post(port, "/api/tasks/nudge", { id: wid, commandId: "cmd-nudge-2" }); // distinct intent
  check("a DISTINCT commandId nudge advances the ladder (deliberate re-nudge)", n2.json.nudgeCount === 2);

  // 7) sweep-driven surface broadcasts over the wire (a near-future date + a
  //    forced sweep after it elapses -> the store surfaces it and pushes a delta)
  const cap3 = await post(port, "/api/tasks/capture", { title: "wakes soon" });
  const id3 = cap3.json.id;
  await post(port, "/api/tasks/sleep", { id: id3, date: Date.now() + 200 });
  await a.waitFor((m) => m.type === "delta" && m.task?.id === id3 && m.task.state === "asleep");
  await sleep(350);
  await post(port, "/api/tasks/_test/sweep", {});
  await a.waitFor((m) => m.type === "delta" && m.task?.id === id3 && m.task.state === "tray", 3000);
  check("sweep-driven surface pushes a delta (dormant -> tray) over the WS", a.tasks.get(id3).state === "tray" && a.tasks.get(id3).surfaceReason === "date");

  // 7b) THE HOT LANE over the wire — a typed event opens an open loop (delta +
  //     snapshot), the FE-driven touch dims it, input clears the terminal's live
  //     loop, resume auto-clears a waiting loop, and a manual done clears one.
  //     hotSignal/hotInput/hotResume are server-driven (the activity-machine
  //     subscriber) so the probe drives them via the _test seam.
  const hs = await post(port, "/api/tasks/_test/hot-signal", { terminalId: "TERM-1", type: "completion", title: "claude · alpha" });
  check("hot-signal opens a hot loop", hs.json.result.ok && hs.json.result.id === "hot:TERM-1");
  const hid = hs.json.result.id;
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hid && m.task.state === "open");
  check("the hot loop pushes an open delta over the WS (lane hot)", a.tasks.get(hid).state === "open" && a.tasks.get(hid).lane === "hot");
  check("the hot loop holds no timer date (never expires)", a.tasks.get(hid).trigger.date == null);
  // touch (the one FE-driven hot verb) dims it in place
  await post(port, "/api/tasks/touch", { id: hid });
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hid && m.task.hotDim === true);
  check("POST /api/tasks/touch dims the loop in place (still open)", a.tasks.get(hid).hotDim === true && a.tasks.get(hid).state === "open");
  // waiting-for-input on a 2nd terminal auto-clears on resume
  const hw = await post(port, "/api/tasks/_test/hot-signal", { terminalId: "TERM-2", type: "waiting-for-input" });
  const hwid = hw.json.result.id;
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hwid && m.task.state === "open");
  const resumed = await post(port, "/api/tasks/_test/hot-resume", { terminalId: "TERM-2" });
  check("hot-resume auto-clears the waiting-for-input loop", resumed.json.result.cleared === true);
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hwid && m.removed);
  check("the resumed loop is removed over the WS", !a.tasks.has(hwid));
  // a manual done clears a hot loop (bridge verb); leave the touched TERM-1 loop open
  const hd = await post(port, "/api/tasks/_test/hot-signal", { terminalId: "TERM-3", type: "completion" });
  const hdid = hd.json.result.id;
  await post(port, "/api/tasks/done", { id: hdid });
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hdid && m.removed);
  check("done manually clears a hot loop over the wire", !a.tasks.has(hdid));
  // clear policy tracks the CURRENT type (2026-07-11 fix): a completion loop that
  // flips to an authoritative waiting-for-input adopts auto-on-resume, so a proven
  // resume DOES clear it over the wire (the stuck-⌨ bug fix).
  const hsC = await post(port, "/api/tasks/_test/hot-signal", { terminalId: "TERM-4", type: "completion" });
  const hcid = hsC.json.result.id;
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hcid && m.task.hotClear === "manual");
  await post(port, "/api/tasks/_test/hot-signal", { terminalId: "TERM-4", type: "waiting-for-input" }); // re-fire flips type
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hcid && m.task.hotClear === "auto-on-resume");
  const resumedC = await post(port, "/api/tasks/_test/hot-resume", { terminalId: "TERM-4" });
  check("FIX: resume clears a completion-first loop once it is CURRENTLY waiting-for-input", resumedC.json.result.cleared === true);
  await a.waitFor((m) => m.type === "delta" && m.task?.id === hcid && m.removed);
  check("the healed loop is removed over the wire", !a.tasks.has(hcid));

  // Direct terminal input closes either kind of LIVE terminal loop: entering a
  // new command means the prior completion was reviewed, and answering a prompt
  // means the waiting-for-input event was handled. This is deliberately broader
  // than hotResume, whose auto-clear policy remains waiting-only.
  const hiCompletion = await post(port, "/api/tasks/_test/hot-signal", {
    terminalId: "TERM-INPUT-COMPLETION",
    type: "completion",
  });
  const hiCompletionId = hiCompletion.json.result.id;
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === hiCompletionId && m.task.state === "open",
  );
  const inputCompletion = await post(port, "/api/tasks/_test/hot-input", {
    terminalId: "TERM-INPUT-COMPLETION",
  });
  check(
    "hot-input clears a live completion loop",
    inputCompletion.json.result.cleared === true,
  );
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === hiCompletionId && m.removed,
  );
  check("the input-cleared completion is removed over the WS", !a.tasks.has(hiCompletionId));

  const hiWaiting = await post(port, "/api/tasks/_test/hot-signal", {
    terminalId: "TERM-INPUT-WAITING",
    type: "waiting-for-input",
  });
  const hiWaitingId = hiWaiting.json.result.id;
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === hiWaitingId && m.task.state === "open",
  );
  const inputWaiting = await post(port, "/api/tasks/_test/hot-input", {
    terminalId: "TERM-INPUT-WAITING",
  });
  check(
    "hot-input clears a live waiting-for-input loop",
    inputWaiting.json.result.cleared === true,
  );
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === hiWaitingId && m.removed,
  );
  check("the input-cleared waiting loop is removed over the WS", !a.tasks.has(hiWaitingId));

  const unknownInput = await post(port, "/api/tasks/_test/hot-input", {
    terminalId: "TERM-INPUT-UNKNOWN",
  });
  check(
    "hot-input for an unknown terminal is a safe noop",
    unknownInput.json.result.ok === true && unknownInput.json.result.noop === true,
  );

  // Sleeping a hot loop is deliberate dormancy that only the user ends (2026-10-08,
  // reversing the 2026-07-28 rule): hot-input on a SLEPT loop is a no-op over
  // the wire — typing in that terminal never silently clears the sleep.
  const inputClearSignal = await post(port, "/api/tasks/_test/hot-signal", {
    terminalId: "TERM-INPUT-SLEEP-CLEAR",
    type: "waiting-for-input",
  });
  const inputClearId = inputClearSignal.json.result.id;
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === inputClearId && m.task.state === "open",
  );
  await post(port, "/api/tasks/sleep", { id: inputClearId, date: Date.now() + 60_000 });
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === inputClearId && m.task.state === "asleep",
  );
  const sleepingSeq = a.tasks.get(inputClearId).seq;
  const sleepingInput = await post(port, "/api/tasks/_test/hot-input", {
    terminalId: "TERM-INPUT-SLEEP-CLEAR",
  });
  const sleepingResume = await post(port, "/api/tasks/_test/hot-resume", {
    terminalId: "TERM-INPUT-SLEEP-CLEAR",
  });
  await sleep(150);
  const stillAsleep = (await getJson(port, "/api/tasks")).tasks.find((t) => t.id === inputClearId);
  check(
    "hot-input and hot-resume leave a deliberately sleeping hot task asleep over the wire",
    sleepingInput.json.result.noop === true && sleepingInput.json.result.cleared !== true &&
      sleepingResume.json.result.noop === true &&
      stillAsleep?.state === "asleep" && a.tasks.get(inputClearId)?.state === "asleep" &&
      a.tasks.get(inputClearId)?.seq === sleepingSeq,
  );

  const hiSleeping = await post(port, "/api/tasks/_test/hot-signal", {
    terminalId: "TERM-INPUT-SLEEPING",
    type: "waiting-for-input",
  });
  const hiSleepingId = hiSleeping.json.result.id;
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === hiSleepingId && m.task.state === "open",
  );
  const firstOpenSeq = a.tasks.get(hiSleepingId).seq;
  await post(port, "/api/tasks/sleep", {
    id: hiSleepingId,
    date: Date.now() + 60_000,
  });
  await a.waitFor(
    (m) =>
      m.type === "delta" &&
      m.task?.id === hiSleepingId &&
      m.task.state === "asleep" &&
      m.task.seq > firstOpenSeq,
  );
  // hiSleepingId is left UN-disposed (no input) so the wake paths below exercise a
  // genuinely-sleeping loop; the input-clears-sleeping case is covered above.
  const firstSleepSeq = a.tasks.get(hiSleepingId).seq;
  await post(port, "/api/tasks/wake", { id: hiSleepingId });
  await a.waitFor(
    (m) =>
      m.type === "delta" &&
      m.task?.id === hiSleepingId &&
      m.task.state === "open" &&
      m.task.seq > firstSleepSeq,
  );
  check(
    "manual wake returns a sleeping hot task to hot, not Today",
    a.tasks.get(hiSleepingId)?.lane === "hot" &&
      a.tasks.get(hiSleepingId)?.state === "open",
  );
  const manualWakeSeq = a.tasks.get(hiSleepingId).seq;
  const duplicateWake = await post(port, "/api/tasks/wake", { id: hiSleepingId });
  check(
    "a duplicate hot wake is a no-op over transport",
    duplicateWake.json.noop === true &&
      a.tasks.get(hiSleepingId)?.lane === "hot" &&
      a.tasks.get(hiSleepingId)?.state === "open" &&
      a.tasks.get(hiSleepingId)?.seq === manualWakeSeq,
  );
  await post(port, "/api/tasks/sleep", {
    id: hiSleepingId,
    date: Date.now() + 200,
  });
  await a.waitFor(
    (m) =>
      m.type === "delta" &&
      m.task?.id === hiSleepingId &&
      m.task.state === "asleep" &&
      m.task.seq > manualWakeSeq,
  );
  const secondSleepSeq = a.tasks.get(hiSleepingId).seq;
  await sleep(350);
  await post(port, "/api/tasks/_test/sweep", {});
  await a.waitFor(
    (m) =>
      m.type === "delta" &&
      m.task?.id === hiSleepingId &&
      m.task.state === "open" &&
      m.task.seq > secondSleepSeq,
    3000,
  );
  check(
    "timed wake returns a sleeping hot task to hot over the WS",
    a.tasks.get(hiSleepingId)?.lane === "hot" &&
      a.tasks.get(hiSleepingId)?.state === "open" &&
      a.tasks.get(hiSleepingId)?.trigger?.date == null,
  );

  const orphanSleep = await post(port, "/api/tasks/_test/hot-signal", {
    terminalId: "TERM-SLEEP-ORPHAN",
    type: "completion",
  });
  const orphanSleepId = orphanSleep.json.result.id;
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === orphanSleepId && m.task.state === "open",
  );
  await post(port, "/api/tasks/sleep", {
    id: orphanSleepId,
    date: Date.now() + 200,
  });
  await a.waitFor(
    (m) => m.type === "delta" && m.task?.id === orphanSleepId && m.task.state === "asleep",
  );
  await sleep(350); // due before restart; the 5s periodic sweep has not fired

  const invHot = await getJson(port, "/api/tasks/_test/invariants");
  check("invariants clean with a live hot loop", invHot.violations.length === 0);

  // 8) restart-survival — persisted tasks (cool AND hot) return after SIGTERM + boot
  await a.close();
  await b.close();
  await h.restart({ REPORT_VIEWER_TASKS: "1", REPORT_VIEWER_TASKS_TEST: "1", REPORT_VIEWER_NOTIF: "0" });
  const c = await connectWs(port);
  const snapC = await c.hello();
  const ids = (snapC.tasks || []).map((t) => t.id);
  check("tasks survive a restart", ids.includes(id) && ids.includes(id3));
  const survived = snapC.tasks.find((t) => t.id === id);
  check("the slept task is still asleep after restart", survived.state === "asleep");
  // TERM-1 is not a real terminal in the registry, so the boot reconcile (the hot
  // lane is bounded by LIVE terminals) clears the persisted loop — exercising the
  // orphan-cleanup path. Store-level hot persistence is proven in
  // probe-task-store.mjs; a loop whose real ptyhost terminal survived the restart
  // would instead be KEPT (terminals.has(key) true), by this same reconcile.
  const hotSurvived = snapC.tasks.find((t) => t.id === hid);
  check("boot reconcile clears a persisted hot loop whose terminal no longer exists (bounded by live terminals)", !hotSurvived);
  const orphanSleepSurvived = snapC.tasks.find((t) => t.id === orphanSleepId);
  check(
    "boot reconcile preserves a due hot sleep whose terminal no longer exists",
    orphanSleepSurvived?.lane === "cool" &&
      orphanSleepSurvived?.state === "tray" &&
      orphanSleepSurvived?.surfaceReason === "date" &&
      Number.isFinite(orphanSleepSurvived?.trigger?.date),
  );
  const invC = await getJson(port, "/api/tasks/_test/invariants");
  check("invariants remain clean after restart", invC.violations.length === 0);

  await c.close();
} finally {
  await h.shutdown();
}

finish("probe-task-transport");
