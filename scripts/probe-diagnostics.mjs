// probe-diagnostics.mjs — GET /api/diagnostics (src/server/core/diagnostics.js,
// phase 5 increment 5.17). Standalone: `node scripts/probe-diagnostics.mjs`.
//
// Pure: the 12-bytes-a-cell rule behind a mirror's estBytes, measured against
// process.memoryUsage().arrayBuffers around one @xterm/headless buffer;
// parseProcessTable; registerDiagnostics over a fake app (the process table is
// memoized 10 s on its clock per key, a changed key reads again, a failed read
// is not kept, a throwing section
// answers in sectionErrors while the rest answers, budgets map each source and
// carry the budget preset (5.13) only when given one, a throw outside a section
// answers 500 diagnostics_failed in the HTTP kit's envelope).
//
// A server (bootProbeServer, isolated; reaped on exit; one budget pinned in
// env): the answer's shape, the ELU sampler listed in `timers` (every timer
// with 0 `failures`, 5.26), budgets with
// their sources and the boot's budget preset (the probe seed's default), ps spawned once per request and not again inside the memo
// (counted through /api/capabilities, which spawns nothing). Then two
// terminals (a new terminal reads a fresh table inside the memo): viewers, lastViewedAt on attach and on the last viewer's detach
// (not on another one's), lastOutputAt on output, the host's pid and RSS, the
// transcript's size, the mirror's estBytes = bufferRows x cols x 12, totals.
//
// A second server (tasks, shadow agent state and api-auth report pinned): each
// area's named timer (5.26) listed once at its period, the 250 ms spool replay
// running, no timer running faster than its period, none failed.
import {
  bootProbeServer,
  check,
  connectTerminal,
  finish,
  sleep,
  stateTokenHeaders,
} from "./probe-lib.mjs";
import { createLifecycle } from "../src/server/core/lifecycle.js";
import { parseProcessTable, registerDiagnostics } from "../src/server/core/diagnostics.js";

const CELL_BYTES = 12;

// ---------- pure ----------

// First, while this process holds no other xterm buffer.
{
  const headless = await import("@xterm/headless");
  const { Terminal } = headless.default ?? headless;
  const cols = 200;
  const before = process.memoryUsage().arrayBuffers;
  const term = new Terminal({ cols, rows: 24, scrollback: 5000, allowProposedApi: true });
  let chunk = "";
  for (let i = 0; i < 5024; i += 1) chunk += `line ${i}\r\n`;
  await new Promise((resolve) => term.write(chunk, resolve));
  const bufferRows = term.buffer.normal.length;
  const perCell = (process.memoryUsage().arrayBuffers - before) / (bufferRows * cols);
  check(
    `an xterm buffer costs about ${CELL_BYTES} bytes a cell (the estBytes rule)`,
    perCell >= CELL_BYTES * 0.9 && perCell <= CELL_BYTES * 1.25,
    `${perCell.toFixed(2)} B/cell over ${bufferRows} rows x ${cols} cols`,
  );
  term.dispose();
}

{
  const table = parseProcessTable(
    "  101     1  2048 /usr/bin/zsh -l\n  102   101   512 sleep 10\nnot a row\n  103   101 0 \n",
  );
  check(
    "parseProcessTable keeps pid, ppid, rss and the whole command",
    table.rows.get(101)?.ppid === 1 && table.rows.get(101)?.rssKb === 2048 && table.rows.get(101)?.command === "/usr/bin/zsh -l",
    JSON.stringify([...table.rows]),
  );
  check(
    "parseProcessTable skips a malformed line and indexes children",
    table.rows.size === 3 && JSON.stringify(table.childrenOf.get(101)) === "[102,103]",
  );
}

{
  let clock = 1_000_000;
  let reads = 0;
  let failNext = false;
  const routes = new Map();
  const app = { get: (route, handler) => routes.set(route, handler) };
  const lifecycle = createLifecycle({ logger: { info() {}, warn() {}, error() {} } });
  const sources = { "a.key": "process", "b.key": "file", "c.key": "settings", "d.key": "default" };
  const diag = registerDiagnostics({
    app,
    lifecycle,
    listProcesses: async () => {
      reads += 1;
      if (failNext) {
        failNext = false;
        throw new Error("ps failed");
      }
      return "  7 1 100 fake\n";
    },
    spawnCounts: () => ({ ps: reads }),
    budgetKeys: [...Object.keys(sources), "missing.key"],
    budgetPreset: { preset: "legacy", rule: "settings" },
    readRow: (key) => {
      if (!(key in sources)) throw new Error(`unknown row ${key}`);
      return 1;
    },
    readRowSource: (key) => sources[key],
    rowEnv: (key) => `ENV_${key}`,
    now: () => clock,
  });
  let tableRows = null;
  let tableKey = "a";
  diag.section("table", async ({ processTable }) => ({ tableRows: (tableRows = (await processTable(tableKey)).rows.size) }));
  diag.section("broken", () => {
    throw new Error("section broke");
  });
  const ask = async () => {
    const res = {
      code: 200,
      body: null,
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        this.body = body;
      },
    };
    await routes.get("/api/diagnostics")({}, res);
    return res;
  };
  const first = await ask();
  check("the route answers 200 with ok", first.code === 200 && first.body?.ok === true, JSON.stringify(first.body?.sectionErrors));
  check("a section's object merges into the answer", first.body.tableRows === 1);
  check(
    "a throwing section answers in sectionErrors",
    first.body.sectionErrors?.broken === "section broke" && !("table" in first.body.sectionErrors),
  );
  await ask();
  check("the process table is memoized inside 10 s", reads === 1, `reads=${reads}`);
  tableKey = "b";
  await ask();
  check("a changed key reads again inside 10 s", reads === 2, `reads=${reads}`);
  clock += 10_000;
  failNext = true;
  const failed = await ask();
  check("a failed ps answers in sectionErrors", failed.body.sectionErrors?.table === "ps failed" && reads === 3);
  await ask();
  check("a failed read is not kept: the next request reads again", reads === 4 && tableRows === 1, `reads=${reads}`);
  const items = first.body.budgets?.items || [];
  check(
    "budgets map each source and leave out a key the build lacks",
    JSON.stringify(items.map((item) => item.source)) === JSON.stringify(["env", ".env.local", "settings", "default"]) &&
      items.every((item) => item.env === `ENV_${item.key}` && item.value === 1),
    JSON.stringify(items),
  );
  check("budgets carry the budget preset and its rule (5.13)",
    first.body.budgets?.preset === "legacy" && first.body.budgets?.rule === "settings", JSON.stringify(first.body.budgets));
  const bare = new Map();
  registerDiagnostics({ app: { get: (route, handler) => bare.set(route, handler) }, lifecycle, listProcesses: async () => "",
    budgetKeys: [], readRow: () => 1, readRowSource: () => "default" });
  const bareRes = { status() { return this; }, json(body) { this.body = body; } };
  await bare.get("/api/diagnostics")({}, bareRes);
  check("budgets without a preset given: items only", JSON.stringify(bareRes.body?.budgets) === JSON.stringify({ items: [] }),
    JSON.stringify(bareRes.body?.budgets));
  // A throw outside a section (the answer itself): 500 in the HTTP kit's envelope.
  const broken = new Map();
  registerDiagnostics({ app: { get: (route, handler) => broken.set(route, handler) }, lifecycle, listProcesses: async () => "",
    spawnCounts: () => {
      throw new Error("spawn counts broke");
    },
    budgetKeys: [], readRow: () => 1, readRowSource: () => "default" });
  const brokenRes = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await broken.get("/api/diagnostics")({}, brokenRes);
  check("a throw outside the sections answers 500 {ok: false, code: diagnostics_failed, error: its message}",
    brokenRes.code === 500 && JSON.stringify(brokenRes.body) ===
      JSON.stringify({ ok: false, code: "diagnostics_failed", error: "spawn counts broke" }), JSON.stringify(brokenRes));
  check("timers is empty before start()", Array.isArray(first.body.timers) && first.body.timers.length === 0);
  diag.start();
  check(
    "start() lists the ELU sampler as a lifecycle.every timer, no failures counted",
    lifecycle.timers().some((timer) => timer.name === "diagnostics elu" && timer.everyMs === 10_000 && timer.failures === 0),
  );
  await lifecycle.stopAll();
  check("stopAll clears the sampler", lifecycle.timers().length === 0);
}

// ---------- a server ----------

const SCROLLBACK = 5000;
const harness = await bootProbeServer({ env: { SCRIPTORIUM_SCREEN_SCROLLBACK: String(SCROLLBACK) } });
const base = `http://127.0.0.1:${harness.port}`;
const diagnostics = async () => {
  const res = await fetch(`${base}/api/diagnostics`);
  return { status: res.status, body: await res.json() };
};
const psCount = async () => (await (await fetch(`${base}/api/capabilities`)).json()).adapter?.spawnCounts?.ps ?? 0;
const row = (body, id) => (body.terminals || []).find((terminal) => terminal.id === id);
const viewers = [];
try {
  // Let the boot's own work settle before the spawn baseline.
  await sleep(2000);
  const ps0 = await psCount();
  const { status, body } = await diagnostics();
  const ps1 = await psCount();
  check("GET /api/diagnostics answers 200 with ok", status === 200 && body.ok === true, `status=${status}`);
  check("no section failed", !body.sectionErrors && !body.processError, JSON.stringify(body.sectionErrors ?? body.processError));
  check(
    "build, uptime, memory and resource usage are there",
    typeof body.build?.version === "string" &&
      typeof body.build?.bootId === "string" &&
      Number.isFinite(body.uptimeS) &&
      body.memory?.rss > 0 &&
      Number.isFinite(body.memory?.arrayBuffers) &&
      Number.isFinite(body.resource?.userCPUTime) &&
      body.resource?.maxRSS > 0,
  );
  check(
    "elu reads a utilization between 0 and 1 and cumulative active/idle",
    body.elu?.utilization >= 0 && body.elu?.utilization <= 1 && body.elu?.activeMs > 0 && body.elu?.idleMs > 0,
    JSON.stringify(body.elu),
  );
  check(
    "timers lists the ELU sampler (a lifecycle.every timer)",
    (body.timers || []).some((timer) => timer.name === "diagnostics elu" && timer.everyMs === 10_000),
    JSON.stringify(body.timers),
  );
  check(
    "each timer counts its failures (5.26), none on a fresh boot",
    (body.timers || []).every((timer) => timer.failures === 0),
    JSON.stringify(body.timers),
  );
  check("spawns.byCommand is an object of counts", body.spawns?.byCommand && typeof body.spawns.byCommand === "object");
  const budget = (key) => (body.budgets?.items || []).find((item) => item.key === key);
  check(
    "budgets: an env-pinned row reads env with its value",
    budget("screen.scrollback")?.source === "env" &&
      budget("screen.scrollback")?.value === SCROLLBACK &&
      budget("screen.scrollback")?.env === "SCRIPTORIUM_SCREEN_SCROLLBACK",
    JSON.stringify(budget("screen.scrollback")),
  );
  // .env.local reaches a probe server too, so the unpinned row reads default
  // or that file (the default source itself: the pure part above).
  check(
    "budgets: an unpinned row reads default or .env.local with its value",
    ["default", ".env.local"].includes(budget("terminal.transcriptTailBytes")?.source) &&
      Number.isInteger(budget("terminal.transcriptTailBytes")?.value) &&
      budget("terminal.transcriptTailBytes")?.env === "SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES",
    JSON.stringify(budget("terminal.transcriptTailBytes")),
  );
  check(
    "budgets: the boot's preset, the probe seed's default (stored), and the unpinned tail is 10 MiB unless .env.local sets it",
    body.budgets?.preset === "default" && body.budgets?.rule === "stored" &&
      (budget("terminal.transcriptTailBytes")?.source !== "default" || budget("terminal.transcriptTailBytes")?.value === 10 * 1024 * 1024),
    JSON.stringify(body.budgets),
  );
  check(
    "no terminals: an empty list and zero totals",
    Array.isArray(body.terminals) && body.terminals.length === 0 && body.terminalTotals?.count === 0,
  );
  check("one request spawned ps once", ps1 - ps0 === 1, `ps ${ps0} -> ${ps1}`);
  await diagnostics();
  const ps2 = await psCount();
  check("a second request inside the 10 s memo spawned no ps", ps2 === ps1, `ps ${ps1} -> ${ps2}`);

  // ---------- terminals ----------
  const one = await harness.createTerminal({ cols: 80, rows: 24 });
  const two = await harness.createTerminal({ cols: 120, rows: 30 });
  const ps3 = await psCount();
  const freshAt = Date.now();
  await diagnostics();
  const ps4 = await psCount();
  check("new terminals read a fresh table inside the memo", ps4 > ps3, `ps ${ps3} -> ${ps4}`);

  const attachAt = Date.now();
  const viewer = await connectTerminal(harness.port, one.id);
  viewers.push(viewer);
  await viewer.settle(800, 10000);
  let answer = (await diagnostics()).body;
  let first = row(answer, one.id);
  check("a viewer counts on its terminal", first?.viewers === 1 && row(answer, two.id)?.viewers === 0, JSON.stringify(first));
  check("attach stamps lastViewedAt", first?.lastViewedAt >= attachAt, `${first?.lastViewedAt} vs ${attachAt}`);

  const outputAt = Date.now();
  viewer.send("echo DIAG-OUT-$((6*7))\r");
  await viewer.waitFor(/DIAG-OUT-42/, 8000);
  // That table was read as the hosts started, before a shell was forked under
  // each (the same pids, so the same key): wait the memo out for the subtree.
  await sleep(Math.max(200, freshAt + 10_500 - Date.now()));
  answer = (await diagnostics()).body;
  first = row(answer, one.id);
  check("output stamps lastOutputAt", first?.lastOutputAt >= outputAt, `${first?.lastOutputAt} vs ${outputAt}`);
  check(
    "the host is named with its pid and RSS",
    first?.host === "ptyhost" && first?.hostPid > 0 && first?.hostRssKb > 0,
    JSON.stringify({ host: first?.host, hostPid: first?.hostPid, hostRssKb: first?.hostRssKb }),
  );
  check(
    "the host's subtree holds the shell",
    first?.descendants >= 1 && first?.descendantsRssKb > 0,
    JSON.stringify({ descendants: first?.descendants, descendantsRssKb: first?.descendantsRssKb }),
  );
  check("the transcript's size is read", first?.transcriptBytes > 0, String(first?.transcriptBytes));
  check("a live terminal is not hibernated", first?.hibernatedAt === null);
  const mirror = first?.mirror || {};
  check(
    `the mirror's estBytes is bufferRows x cols x ${CELL_BYTES}`,
    typeof mirror.state === "string" && mirror.estBytes === mirror.bufferRows * mirror.cols * CELL_BYTES,
    JSON.stringify(mirror),
  );
  check(
    "a seeded mirror reads the terminal's geometry and holds its rows",
    mirror.state !== "seeded" || (mirror.cols === 80 && mirror.rows === 24 && mirror.bufferRows >= 24 && mirror.bufferRows <= 24 + SCROLLBACK),
    JSON.stringify(mirror),
  );
  check(
    "terminalTotals add up the rows",
    answer.terminalTotals?.count === 2 &&
      answer.terminalTotals.viewers === 1 &&
      answer.terminalTotals.mirrorEstBytes === answer.terminals.reduce((sum, terminal) => sum + terminal.mirror.estBytes, 0) &&
      answer.terminalTotals.transcriptBytes >= first.transcriptBytes,
    JSON.stringify(answer.terminalTotals),
  );

  const detachAt = Date.now();
  viewer.close();
  await viewer.closed;
  await sleep(300);
  first = row((await diagnostics()).body, one.id);
  check("the last viewer's detach stamps lastViewedAt", first?.viewers === 0 && first?.lastViewedAt >= detachAt, JSON.stringify(first));

  const left = await connectTerminal(harness.port, two.id);
  const right = await connectTerminal(harness.port, two.id);
  viewers.push(left, right);
  await right.settle(800, 10000);
  const viewedAt = row((await diagnostics()).body, two.id)?.lastViewedAt;
  await sleep(50);
  left.close();
  await left.closed;
  await sleep(300);
  const second = row((await diagnostics()).body, two.id);
  check(
    "another viewer's detach leaves lastViewedAt alone",
    second?.viewers === 1 && Number.isFinite(viewedAt) && second?.lastViewedAt === viewedAt,
    `${viewedAt} -> ${second?.lastViewedAt} (viewers ${second?.viewers})`,
  );
} finally {
  for (const viewer of viewers) viewer.close();
  await harness.shutdown();
}

// ---------- the areas' named timers (5.26), a second boot ----------
// Each env that gates a timer is pinned here, never left to .env.local. Not
// pinned: leak.sweep (off on an isolated boot; probe-leak-monitor),
// requests.reap (probe-requests-reap-orphans) and the Slack timers
// (probe-slack-features).
const EXPECTED = [
  ["api-auth.log-flush", 60_000],
  ["tasks.sweep", 5_000],
  ["tasks.heartbeat", 15_000],
  ["agents.sleep-inhibitor-rescan", 30_000],
  ["agents.signal-spool-replay", 250],
  ["agents.hot-lane-floor", 30_000],
  ["agents.state-shadow-summary", 3_600_000],
  ["notifications.reconcile.agent", 30_000],
  ["notifications.reconcile.wake", 30_000],
  ["notifications.sweep", 5_000],
  ["notifications.heartbeat", 15_000],
  ["workspaces.sweep", 5_000],
  ["workspaces.heartbeat", 15_000],
  ["notifications.ws-ping", 15_000],
  ["workspaces.ws-ping", 15_000],
  ["tasks.ws-ping", 15_000],
  ["events.ws-ping", 15_000],
];
const timed = await bootProbeServer({
  env: {
    SCRIPTORIUM_TASKS: "1",
    SCRIPTORIUM_NOTIF: "1",
    SCRIPTORIUM_NOTIF_OS: "0",
    SCRIPTORIUM_SIGNAL_SPOOL_REPLAY_MS: "250",
    SCRIPTORIUM_AGENT_STATE: "shadow",
    SCRIPTORIUM_API_AUTH: "report",
  },
});
try {
  // Report mode: send the boot's token, so the reads log no miss.
  const headers = stateTokenHeaders(timed.stateDir);
  const read = async () => (await fetch(`http://127.0.0.1:${timed.port}/api/diagnostics`, { headers })).json();
  await sleep(1500);
  const body = await read();
  const timers = body.timers || [];
  const listed = (name) => timers.filter((timer) => timer.name === name);
  const wrong = EXPECTED.filter(([name, everyMs]) => listed(name).length !== 1 || listed(name)[0].everyMs !== everyMs);
  check(
    "a second boot (tasks, shadow state, api-auth report): each area's timer is listed once at its period",
    wrong.length === 0,
    JSON.stringify(wrong.map(([name, everyMs]) => [name, everyMs, listed(name).map((timer) => timer.everyMs)])),
  );
  check("api-auth.log-flush (commitBoot's every) is the first timer registered", timers[0]?.name === "api-auth.log-flush", timers[0]?.name);
  const replay = listed("agents.signal-spool-replay")[0];
  check("agents.signal-spool-replay runs at its 250 ms period", replay?.runs >= 2, JSON.stringify(replay));
  const fast = timers.filter((timer) => timer.runs > Math.floor(((body.uptimeS ?? 0) + 1) * 1000 / timer.everyMs) + 1);
  check("no timer ran more often than its period allows", fast.length === 0, JSON.stringify(fast));
  check("no timer failed", timers.every((timer) => timer.failures === 0), JSON.stringify(timers.filter((timer) => timer.failures)));
} finally {
  await timed.shutdown();
}

finish("probe-diagnostics");
