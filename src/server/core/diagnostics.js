// GET /api/diagnostics (phase 5 increment 5.17): what the app costs, and which
// terminal is responsible. registerDiagnostics(ctx) mounts the route; areas add
// their part with section(name, fn) (server.js registers the terminals one), so
// core never imports terminals. A section's fn gets {processTable(key)} and returns
// an object merged into the answer; a throwing section answers in
// `sectionErrors` and the rest still answers.
//
// Cost rules (D11): nothing here polls the OS. The process table (one async
// `ps -axo pid=,ppid=,rss=,command=` through the platform adapter, so it counts
// in spawns.byCommand.ps) is taken only on request and memoized 10 s per key (a
// section passes what the table must cover, e.g. its terminals: a new one
// would be missing from an older table, so a changed key reads again). The only
// timer is the ELU sampler, a lifecycle.every (spawns nothing), so it is listed
// in `timers` with the rest of them.
//
// Imports only built-ins: everything else arrives in ctx (layering rule S2).
import { performance } from "node:perf_hooks";

const PROCESS_TABLE_TTL_MS = 10_000;
const ELU_SAMPLE_MS = 10_000;
const ELU_WINDOW_MS = 60_000;

// readRowSource's vocabulary -> the panel's (5.13 adds "preset").
const SOURCE_NAMES = Object.freeze({ process: "env", file: ".env.local", settings: "settings", default: "default" });

const RESOURCE_FIELDS = [
  "userCPUTime",
  "systemCPUTime",
  "maxRSS",
  "fsRead",
  "fsWrite",
  "voluntaryContextSwitches",
  "involuntaryContextSwitches",
];

// `ps -axo pid=,ppid=,rss=,command=` -> {rows: pid -> {ppid, rssKb, command},
// childrenOf: ppid -> [pid]}. Exported for the probe.
export function parseProcessTable(output) {
  const rows = new Map();
  const childrenOf = new Map();
  for (const line of String(output || "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    rows.set(pid, { ppid, rssKb: Number(match[3]), command: match[4] });
    if (!childrenOf.has(ppid)) childrenOf.set(ppid, []);
    childrenOf.get(ppid).push(pid);
  }
  return { rows, childrenOf };
}

// ctx: {app, lifecycle, listProcesses(fields) -> Promise<string>, spawnCounts(),
// build, budgetKeys, budgetPreset ({preset, rule}: which default each budget
// resolved to, config/budgets.js), readRow(key), readRowSource(key),
// rowEnv(key), now}.
export function registerDiagnostics(ctx) {
  const {
    app,
    lifecycle,
    listProcesses,
    spawnCounts = () => ({}),
    build = null,
    budgetKeys = [],
    budgetPreset = null,
    readRow,
    readRowSource,
    rowEnv = () => null,
    now = Date.now,
  } = ctx;
  const sections = new Map();
  let table = null; // {at, key, promise}
  const samples = []; // {at, elu}

  function processTable(key = "") {
    const at = now();
    if (!table || table.key !== key || at - table.at >= PROCESS_TABLE_TTL_MS) {
      table = { at, key, promise: Promise.resolve().then(() => listProcesses("pid=,ppid=,rss=,command=")).then(parseProcessTable) };
      // A failed read is not kept: the next request tries again.
      const mine = table;
      mine.promise.catch(() => {
        if (table === mine) table = null;
      });
    }
    return table.promise;
  }

  function sampleElu() {
    samples.push({ at: performance.now(), elu: performance.eventLoopUtilization() });
    while (samples.length > 1 && performance.now() - samples[1].at >= ELU_WINDOW_MS) samples.shift();
  }

  function eluSection() {
    const current = performance.eventLoopUtilization();
    const oldest = samples[0];
    const window = oldest ? performance.eventLoopUtilization(current, oldest.elu) : current;
    const windowS = oldest ? (performance.now() - oldest.at) / 1000 : performance.now() / 1000;
    return {
      utilization: Number(window.utilization.toFixed(4)),
      windowS: Math.round(windowS),
      activeMs: Math.round(current.active),
      idleMs: Math.round(current.idle),
    };
  }

  function budgetsSection() {
    const items = [];
    for (const key of budgetKeys) {
      try {
        items.push({ key, env: rowEnv(key), value: readRow(key), source: SOURCE_NAMES[readRowSource(key)] ?? readRowSource(key) });
      } catch {
        // A key this build does not have: left out.
      }
    }
    return { ...(budgetPreset ? { preset: budgetPreset.preset, rule: budgetPreset.rule } : {}), items };
  }

  function resourceSection() {
    const usage = process.resourceUsage();
    return Object.fromEntries(RESOURCE_FIELDS.map((field) => [field, usage[field]]));
  }

  async function answer() {
    const body = {
      ok: true,
      at: now(),
      ...(build ? { build } : {}),
      uptimeS: Math.round(process.uptime()),
      memory: process.memoryUsage(),
      resource: resourceSection(),
      elu: eluSection(),
      timers: lifecycle.timers(),
      spawns: { byCommand: spawnCounts() },
      budgets: budgetsSection(),
    };
    const sectionErrors = {};
    for (const [name, fn] of sections) {
      try {
        Object.assign(body, await fn({ processTable }));
      } catch (error) {
        sectionErrors[name] = String(error?.message || error);
      }
    }
    if (Object.keys(sectionErrors).length) body.sectionErrors = sectionErrors;
    return body;
  }

  app.get("/api/diagnostics", async (_req, res) => {
    try {
      res.json(await answer());
    } catch (error) {
      res.status(500).json({ ok: false, code: "diagnostics_failed", error: String(error?.message || error) });
    }
  });

  return {
    section(name, fn) {
      if (sections.has(name)) throw new Error(`diagnostics: section ${name} is already registered`);
      sections.set(name, fn);
    },
    // The listen callback starts the ELU sampler (a lifecycle.every timer).
    start() {
      sampleElu();
      lifecycle.every("diagnostics elu", ELU_SAMPLE_MS, sampleElu);
    },
  };
}
