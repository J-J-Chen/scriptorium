// Step 1 probe: the agent connector. A terminal transitioning into finished/
// waiting ingests a PER-TERMINAL card (never a workspace aggregate — that once
// swallowed a sibling's finish); a new turn (running) resolves the stale card;
// OS fires server-side, singular, when away.
import {
  bootNotifServer,
  connectNotif,
  agentActivity,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "agent", criteria: { source: "agent" } }];

// Debounce off (0) so the base assertions see the finish fire immediately; the
// coalescing behavior is exercised separately below with a short window.
const harness = await bootNotifServer({ REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0" });
try {
  const t1 = await harness.createTerminal({ cols: 80, rows: 24 });
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS, focused: false });

  // finished -> a work-complete card + exactly ONE server OS fire (away)
  await agentActivity(harness.port, t1.id, "finished");
  await a.settle(250, 2500);
  const e1 = a.entities.get(`agent:${t1.id}`);
  check("finished ingested a work-complete card", e1 && e1.type === "work-complete" && e1.priority === "action");
  check("agent finish fired ONE server-native OS notification", harness.osFires().length === 1, `fires=${harness.osFires().length}`);

  // a new turn (running) makes the completion stale -> resolved
  await agentActivity(harness.port, t1.id, "running");
  await a.settle(150, 1500);
  check("a new turn resolved the stale completion", a.entities.get(`agent:${t1.id}`)?.state === "resolved-upstream");

  // waiting -> a fresh waiting card (re-alerts: new activity)
  await agentActivity(harness.port, t1.id, "waiting");
  await a.settle(150, 1500);
  const ew = a.entities.get(`agent:${t1.id}`);
  check("waiting ingested a waiting card, unread again", ew?.type === "waiting" && ew?.state === "unread");
  const waitingFire = harness.osFires().at(-1);
  check(
    "waiting OS alert says input is needed, not completed",
    harness.osFires().length === 2 && waitingFire?.title === "Agent waiting for input",
    JSON.stringify(waitingFire),
  );

  // per-terminal: a second terminal finishing is a SEPARATE card (no aggregate)
  const t2 = await harness.createTerminal({ cols: 80, rows: 24 });
  await agentActivity(harness.port, t2.id, "finished");
  await a.settle(150, 1500);
  check(
    "two agents => two distinct per-terminal cards",
    a.entities.has(`agent:${t1.id}`) && a.entities.has(`agent:${t2.id}`) && t1.id !== t2.id,
  );

  await a.close();
} finally {
  await harness.shutdown();
}

// Coalesce rapid finishes: a finish cancelled by a new turn within the window
// fires NOTHING; a finish that settles fires once after the window.
const h2 = await bootNotifServer({ REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "400" });
try {
  const t = await h2.createTerminal({ cols: 80, rows: 24 });
  const c = await connectNotif(h2.port);
  await c.hello({ subscriptions: SUBS, focused: false });

  // finish, then start a new turn BEFORE the 400ms window elapses -> coalesced away
  await agentActivity(h2.port, t.id, "finished");
  await sleep(120);
  await agentActivity(h2.port, t.id, "running");
  await sleep(550); // well past the original window
  check(
    "coalesce: a finish cancelled by a new turn fires NO OS notification",
    h2.osFires().length === 0,
    `fires=${h2.osFires().length}`,
  );
  const cancelled = c.entities.get(`agent:${t.id}`);
  check(
    "coalesce: the cancelled finish never surfaced an unread work-complete card",
    !cancelled || cancelled.type !== "work-complete" || cancelled.state === "resolved-upstream",
    JSON.stringify(cancelled && { type: cancelled.type, state: cancelled.state }),
  );

  // a finish that SETTLES (no new turn) fires exactly once after the window
  await agentActivity(h2.port, t.id, "finished");
  await sleep(600);
  await c.settle(150, 1500);
  check(
    "coalesce: a settled finish fires ONE OS notification after the window",
    h2.osFires().length === 1,
    `fires=${h2.osFires().length}`,
  );
  const settled = c.entities.get(`agent:${t.id}`);
  check(
    "coalesce: the settled finish surfaced a work-complete card",
    settled?.type === "work-complete" && settled?.state === "unread",
    JSON.stringify(settled && { type: settled.type, state: settled.state }),
  );

  await c.close();
} finally {
  await h2.shutdown();
}
finish("probe-notif-agent");
