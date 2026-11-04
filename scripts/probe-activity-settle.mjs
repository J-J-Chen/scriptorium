// Regression probe: input-promoted "running" must SETTLE, never pin (the
// 2026-07-01 pinned-green workspace). Enter in an agent's picker/menu promotes
// the tab to "running" on a GUESS (observeAiInput can't tell a prompt submit
// from a menu pick); before the fix that promotion armed NO settle timer and an
// idle screen verdict never re-armed one, so the tab stayed green forever with
// the mirror knowing the screen was idle. The rules pinned here, end to end
// (real pty + zdotdir markers + screen mirror — no test seams):
//   1. arrow-key navigation + Enter does NOT promote at all (escape sequences
//      never land in the submit buffer);
//   2. a typed submit that never shows work evidence settles BACK TO IDLE
//      silently — never "finished" (no fabricated Work-completed buzz) — and
//      menu chrome repaints never flip it to "waiting";
//   3. a run with real busy evidence still completes to "finished";
//   4. quitting straight out of an evidence-less promotion (precmd) settles
//      idle, not finished;
//   5. a submitted answer closes the terminal's Wake hot loop, while arrow
//      navigation, protocol replies, and an empty Enter leave it open; a plain
//      Up-history recall at the finished turn prompt clears the old loop and
//      starts a turn whose later Stop creates a fresh completion;
//   6. after a one-shot agent exits, its completion survives an empty shell
//      Enter but closes when a real shell command reaches preexec.
import fs from "node:fs";
import path from "node:path";
import {
  bootProbeServer,
  check,
  connectTerminal,
  finish,
  sleep,
} from "./probe-lib.mjs";

// Shrink the exact-capable fallback window (default 120s) so scenario 3 is
// probe-fast. The 6s AI_FINISH_QUIET_MS short window is a hardcoded const.
const FALLBACK_MS = 4000;
const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_AI_FINISH_FALLBACK_MS: String(FALLBACK_MS),
    REPORT_VIEWER_AI_HISTORY_RECALL_MS: "250",
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
  },
});

// A fake claude TUI: paints a resume-picker, then per input line either an
// idle input box (a picker selection — no work) or, for "work", a busy footer
// followed by a completion transient (a real turn).
const stubDir = path.join(harness.stateDir, "stub-bin");
const invocationTokenPath = path.join(harness.stateDir, "stub-invocation-token");
fs.mkdirSync(stubDir, { recursive: true });
fs.writeFileSync(
  path.join(stubDir, "claude"),
  `#!/bin/zsh
printf '%s' "$REPORT_VIEWER_AGENT_INVOCATION_TOKEN" > ${JSON.stringify(invocationTokenPath)}
trap '' INT  # survive a probe-sent ctrl-c (real agents run the tty raw)
case " $* " in
  *" --print "*)
    url="$REPORT_VIEWER_SIGNAL_URL?type=stop&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
    printf '%s' '{"hook_event_name":"Stop","last_assistant_message":"One-shot work completed."}' | curl -s -m 2 -X POST "$url" -H 'content-type: application/json' --data-binary @- >/dev/null 2>&1 || true
    printf 'ONE_SHOT_AGENT_DONE\\n'
    exit 0
    ;;
esac
printf '\\e[2J\\e[H'
printf 'Resume session\\n'
printf '\\u276f 1. yesterday-session\\n  2. older-session\\n'
printf '\\e[24;1HEnter to select \\u00b7 \\u2191/\\u2193 to navigate'
while IFS= read -r line; do
  case "$line" in
    *work*)
      printf '\\e[2J\\e[H'
      printf '\\e[22;1H\\u273b Brewing\\u2026 (esc to interrupt \\u00b7 3s)'
      sleep 1
      printf '\\e[2J\\e[H'
      printf '\\e[22;1H\\u273b Brewed for 2m 5s'
      printf '\\e[24;1H\\u23f5\\u23f5 bypass permissions on (shift+tab to cycle)'
      ;;
    *abort*)
      # A turn the user Esc-aborts: busy, then the interrupt transient. No
      # Stop hook ever fires for this — only the screen shows it ended.
      printf '\\e[2J\\e[H'
      printf '\\e[22;1H\\u273b Brewing\\u2026 (esc to interrupt \\u00b7 3s)'
      sleep 1
      printf '\\e[2J\\e[H'
      printf '\\e[22;1H\\u23bf  Interrupted \\u00b7 What should Claude do instead?'
      printf '\\e[24;1H\\u23f5\\u23f5 bypass permissions on (shift+tab to cycle)'
      ;;
    *hang*)
      # Busy (arming the fallback with evidence), then back to the idle box
      # WITHOUT a completion — used to prove Esc-then-ctrl-c still resets:
      # a swallowed ctrl-c leaves running armed and the fallback fabricates a
      # finished; the fall-through settles idle immediately.
      printf '\\e[2J\\e[H'
      printf '\\e[22;1H\\u273b Brewing\\u2026 (esc to interrupt \\u00b7 3s)'
      sleep 1.5
      printf '\\e[2J\\e[H'
      printf '\\e[24;1H\\u23f5\\u23f5 bypass permissions on (shift+tab to cycle)'
      ;;
    *quit*)
      exit 0
      ;;
    *)
      printf '\\e[2J\\e[H'
      printf '\\e[24;1H\\u23f5\\u23f5 bypass permissions on (shift+tab to cycle)'
      ;;
  esac
done
`,
  { mode: 0o755 },
);
// server.js resolves the real Claude binary at boot and its zsh function calls
// that absolute path. Restart with the freshly-created stub pinned explicitly;
// a PATH assignment on the later command no longer overrides the wrapper.
await harness.restart({
  REPORT_VIEWER_REAL_CLAUDE: path.join(stubDir, "claude"),
});

function activityStates(viewer) {
  return viewer.allMessages
    .filter((m) => m.type === "state" && m.activity)
    .map((m) => m.activity.state);
}
// Wait for `state` to appear at or after `fromIndex` — earlier transitions
// (e.g. the preexec idle) must not satisfy a later expectation.
async function waitForState(viewer, state, fromIndex, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const index = activityStates(viewer).indexOf(state, fromIndex);
    if (index !== -1) return index;
    if (Date.now() > deadline) {
      throw new Error(
        `waitForState(${state} from ${fromIndex}) timed out; saw ${JSON.stringify(activityStates(viewer))}`,
      );
    }
    await sleep(50);
  }
}

async function getHotTask(port, terminalId) {
  const response = await fetch(`http://127.0.0.1:${port}/api/tasks`);
  if (!response.ok) throw new Error(`GET /api/tasks failed: ${response.status}`);
  const payload = await response.json();
  return (payload.tasks || []).find((task) => task.id === `hot:${terminalId}`) || null;
}

try {
  const terminal = await harness.createTerminal({ cols: 80, rows: 24 });
  const viewer = await connectTerminal(harness.port, terminal.id);
  await viewer.settle(800, 10000); // shell rc done

  // Launch the fake claude (classifyAiCommand accepts leading VAR=val).
  viewer.send(`PATH=${stubDir}:$PATH claude --dangerously-skip-permissions\r`);
  await viewer.waitFor(/Resume session/, 8000);
  await sleep(700); // a screen sample past the picker paint
  const invocationToken = fs.readFileSync(invocationTokenPath, "utf8");

  const hotResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks/_test/hot-signal`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terminalId: terminal.id, type: "completion" }),
    },
  );
  if (!hotResponse.ok) throw new Error(`seed hot task failed: ${hotResponse.status}`);
  check(
    "seeded completion hot task for the real terminal",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  // 1a. Automatic terminal replies are ordinary input frames too. Fragment
  //     realistic 7-bit OSC (BEL-terminated), DCS (ST split across frames),
  //     C1 control strings, and legacy X10 mouse sequences, then press an
  //     otherwise empty Enter. Their printable/C0 payload must never
  //     contaminate the semantic buffer.
  const beforeProtocolReplies = activityStates(viewer).length;
  viewer.send("\x1b");
  viewer.send("]10;rgb:ffff/\t");
  viewer.send("ffff");
  viewer.send("\x07");
  viewer.send("\x1bP1$r0\t");
  viewer.send("m-tail\x1b");
  viewer.send("\\");
  viewer.send("\x9d10;rgb:0000/\t0000\x9c");
  viewer.send("\x901$r-c1\t-tail\x9c");
  viewer.send("\x1b[1\t;2R");
  viewer.send("\x1b[M");
  viewer.send(" !");
  viewer.send("!");
  viewer.send("\r");
  await sleep(900);
  check(
    "protocol replies + empty Enter do not promote to running",
    !activityStates(viewer).slice(beforeProtocolReplies).includes("running"),
    JSON.stringify(activityStates(viewer).slice(beforeProtocolReplies)),
  );
  check(
    "protocol replies + empty Enter leave the terminal hot task open",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  // 1. Arrow navigation + Enter (empty submit buffer) never promotes.
  viewer.send("\x1b[B\x1b[A\r");
  await sleep(900);
  check(
    "arrows + Enter do not promote to running",
    !activityStates(viewer).includes("running"),
    JSON.stringify(activityStates(viewer)),
  );
  check(
    "arrows + empty Enter leave the terminal hot task open",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  // 2. A typed pick promotes to running, then settles back to IDLE (short
  //    window: the screen is affirmatively idle and no work evidence ever
  //    appeared) — and never becomes finished or waiting.
  const beforePick = activityStates(viewer).length;
  viewer.send("abc\r");
  const runningAt = await waitForState(viewer, "running", beforePick);
  check("typed submit promotes to running", true);
  check(
    "typed submit marks the terminal hot task done",
    (await getHotTask(harness.port, terminal.id)) == null,
  );
  await waitForState(viewer, "idle", runningAt + 1, 12000); // ~6s quiet window + slack
  const pickStates = activityStates(viewer).slice(beforePick);
  check(
    "evidence-less running settled to idle, not finished",
    !pickStates.includes("finished"),
    JSON.stringify(pickStates),
  );
  check(
    "picker chrome never flipped the guess to waiting",
    !pickStates.includes("waiting"),
    JSON.stringify(pickStates),
  );

  // 2b. An authoritative "done" signal is honored FROM IDLE: a run our
  //     heuristics settled early (codex paints no reliable footer) still ends
  //     with its Stop/notify — the completion must not be lost.
  const beforeDone = activityStates(viewer).length;
  await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/signal?type=done&invocation=${encodeURIComponent(invocationToken)}`,
    { method: "POST" },
  );
  await waitForState(viewer, "finished", beforeDone, 4000);
  check("authoritative done signal from idle produces the completion", true);

  const finishedHot = await getHotTask(harness.port, terminal.id);

  // 2c. A truly blank Enter at the finished prompt is still passive. So is an
  //     Up separated from Enter by another semantic key, or one older than the
  //     bounded recall window. These guard the inferred history-submit path
  //     from reverting to the old broad "arrow/menu + Enter" phantom submit.
  viewer.send("\r");
  await sleep(300);
  check(
    "blank Enter at a finished prompt leaves the hot task open",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  viewer.send("\x1b[A\x1b[D\r");
  await sleep(300);
  check(
    "an intervening key keeps Up + Enter from becoming history submit",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  viewer.send("\x1b[A");
  await sleep(400); // outlive the probe's 250ms recall window
  viewer.send("\r");
  await sleep(300);
  check(
    "an expired Up key cannot reinterpret a later blank Enter",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  // 2d. The agent TUI (not the shell/server) owns history recall. A fragmented
  //     plain Up followed promptly by Enter at the settled finished prompt can
  //     submit a real non-empty prior line while the server's shadow text stays
  //     empty. Treat it as the normal input GUESS: clear only the captured open
  //     completion, transition to running, and let the production Stop path open
  //     the next completion. Leaving activity finished here loses that next Stop.
  const beforeHistory = activityStates(viewer).length;
  viewer.send("\x1b");
  viewer.send("[A");
  viewer.send("\r");
  const historyRunningAt = await waitForState(viewer, "running", beforeHistory, 3000);
  check("fragmented Up + Enter at finished starts the recalled turn", true);
  check(
    "history recall marks the captured old completion done",
    (await getHotTask(harness.port, terminal.id)) == null,
  );

  const historyStop = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/signal?type=stop&invocation=${encodeURIComponent(invocationToken)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        last_assistant_message: "Recalled turn completed.",
      }),
    },
  );
  if (!historyStop.ok) throw new Error(`history Stop failed: ${historyStop.status}`);
  await waitForState(viewer, "finished", historyRunningAt + 1, 6000);
  const recalledTurnHot = await getHotTask(harness.port, terminal.id);
  check(
    "the recalled turn's real Stop opens a fresh completion",
    recalledTurnHot?.state === "open" && recalledTurnHot.createdAt !== finishedHot?.createdAt,
  );

  // 2e. Application-cursor mode encodes Up as SS3 A. Pin that alternate xterm
  //     form too; use C1 CSI A for the next turn so both accepted plain encodings
  //     exercise the same finished->running lifecycle without widening the
  //     parser to modified/parameterized cursor sequences.
  const beforeSs3History = activityStates(viewer).length;
  viewer.send("\x1bO");
  viewer.send("A\r");
  await waitForState(viewer, "running", beforeSs3History, 3000);
  check(
    "SS3 Up + Enter clears the current open completion",
    (await getHotTask(harness.port, terminal.id)) == null,
  );
  await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/signal?type=done&invocation=${encodeURIComponent(invocationToken)}`,
    { method: "POST" },
  );
  const ss3RunningAt = activityStates(viewer).lastIndexOf("running");
  await waitForState(viewer, "finished", ss3RunningAt + 1, 3000);

  const beforeC1History = activityStates(viewer).length;
  viewer.send("\x9bA\r");
  await waitForState(viewer, "running", beforeC1History, 3000);
  check(
    "C1 CSI Up + Enter clears the current open completion",
    (await getHotTask(harness.port, terminal.id)) == null,
  );

  // 3. A run with real busy evidence still completes to finished.
  const beforeWork = activityStates(viewer).length;
  viewer.send("do work\r");
  const workRunningAt = await waitForState(viewer, "running", beforeWork);
  await waitForState(viewer, "finished", workRunningAt + 1, FALLBACK_MS + 10000);
  check(
    "busy-evidenced run completes to finished",
    activityStates(viewer).slice(beforeWork).includes("finished"),
  );

  // 3b. A user-aborted turn (busy, then the Interrupted transient — NO hook
  //     fires for an abort) settles to idle, never a fabricated finished.
  const beforeAbort = activityStates(viewer).length;
  viewer.send("start abort\r");
  const abortRunningAt = await waitForState(viewer, "running", beforeAbort);
  await waitForState(viewer, "idle", abortRunningAt + 1, 8000);
  await sleep(FALLBACK_MS + 1200); // outlive the armed fallback window
  const abortStates = activityStates(viewer).slice(beforeAbort);
  check(
    "aborted turn settles to idle with no fabricated finished",
    !abortStates.includes("finished"),
    JSON.stringify(abortStates),
  );

  // 3c. Esc then ctrl-c (the double-interrupt reflex): the esc tracker must
  //     not swallow the ctrl-c byte — the idle reset still fires, and the armed
  //     fallback never turns the abort into a finished.
  const beforeHang = activityStates(viewer).length;
  viewer.send("start hang\r");
  const hangRunningAt = await waitForState(viewer, "running", beforeHang);
  await sleep(2300); // busy sample landed (evidence + armed fallback), idle box repainted
  viewer.send("\x1b");
  await sleep(150);
  viewer.send("\x03");
  await waitForState(viewer, "idle", hangRunningAt + 1, 3000);
  await sleep(FALLBACK_MS + 1200);
  const hangStates = activityStates(viewer).slice(beforeHang);
  check(
    "Esc then ctrl-c resets to idle (control char not swallowed), no finished",
    !hangStates.includes("finished"),
    JSON.stringify(hangStates),
  );

  // 4. Quit straight out of a fresh evidence-less promotion: precmd settles
  //    idle (no second finished).
  const beforeQuit = activityStates(viewer).length;
  viewer.send("quit\r");
  await sleep(2500);
  const afterQuit = activityStates(viewer).slice(beforeQuit);
  check(
    "quit from an evidence-less promotion settles idle without a finish",
    afterQuit.includes("idle") && !afterQuit.includes("finished"),
    JSON.stringify(afterQuit),
  );

  // 5. A one-shot agent returns to the bare shell after opening its completion,
  //    so aiSession is null. Empty Enter remains passive; the next real shell
  //    command is an authoritative non-empty submission through zsh preexec.
  const beforeOneShot = activityStates(viewer).length;
  viewer.send(`PATH=${stubDir}:$PATH claude --print one-shot\r`);
  await viewer.waitFor(/ONE_SHOT_AGENT_DONE/, 8000);
  await waitForState(viewer, "finished", beforeOneShot, 4000);
  await viewer.settle(800, 8000); // let precmd preserve finished + clear aiSession
  check(
    "one-shot agent completion remains open after returning to the shell",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  viewer.send("\r");
  await sleep(700);
  check(
    "empty Enter at the shell leaves the one-shot completion open",
    (await getHotTask(harness.port, terminal.id))?.state === "open",
  );

  viewer.send("printf 'POST_AGENT_SHELL_COMMAND\\n'\r");
  await viewer.waitFor(/POST_AGENT_SHELL_COMMAND/, 4000);
  check(
    "real shell command marks the exited agent completion done",
    (await getHotTask(harness.port, terminal.id)) == null,
  );

  viewer.close();
} finally {
  await harness.shutdown();
}

finish("probe-activity-settle");
