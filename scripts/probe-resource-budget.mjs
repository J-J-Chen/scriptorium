// probe-resource-budget.mjs — what an idle server costs with every integration
// off (phase 5 increment 5.17; docs/operations.md "Resource budget").
// Standalone: `node scripts/probe-resource-budget.mjs`.
//
// A server (bootProbeServer, isolated; reaped on exit) with every
// integrations.*.enabled row off (its env name = 0, which outranks a
// .env.local line, and in settings.json where the row takes settings; each
// settings row confirmed off in /api/settings, each plugin in /api/plugins)
// and no terminals, read through
// GET /api/diagnostics before and after IDLE_MS of nothing:
//   - the event loop's utilization over the idle span (from the cumulative
//     activeMs/idleMs deltas) stays under ELU_MAX;
//   - no periodic spawns: every command's count moved only by the first read's
//     own ps (each read's spawns are counted before its ps runs);
//   - the server's RSS stays under RSS_MAX_MB.
import { PROBE_DEFAULT_SETTINGS, bootProbeServer, check, finish, sleep } from "./probe-lib.mjs";
import { SCHEMA } from "../config/schema.js";

const IDLE_MS = 20_000;
const SETTLE_MS = 5_000;
const ELU_MAX = 0.05;
const RSS_MAX_MB = 300;

const settings = JSON.parse(JSON.stringify(PROBE_DEFAULT_SETTINGS));
settings.integrations = {};
const env = {};
const off = [];
for (const row of SCHEMA) {
  if (!/^integrations\.[^.]+\.enabled$/.test(row.key)) continue;
  off.push(row.key);
  if (row.sources?.includes("settings")) settings.integrations[row.key.split(".")[1]] = { enabled: false };
  env[row.env] = "0";
}

const harness = await bootProbeServer({ env, settings });
const base = `http://127.0.0.1:${harness.port}`;
const read = async () => {
  const res = await fetch(`${base}/api/diagnostics`);
  return { status: res.status, body: await res.json() };
};
try {
  const plugins = await (await fetch(`${base}/api/plugins`)).json().catch(() => null);
  const listed = plugins?.plugins || [];
  const on = listed.filter((plugin) => plugin.enabled || plugin.state === "on");
  const rows = ((await (await fetch(`${base}/api/settings`)).json().catch(() => null))?.rows || []).filter((row) =>
    off.includes(row.key));
  const rowsOn = rows.filter((row) => row.value !== false);
  check(
    `every integration is off (${off.length} rows, ${rows.length} read back, ${listed.length} plugins)`,
    off.length > 0 && rows.length > 0 && rowsOn.length === 0 && listed.length > 0 && on.length === 0,
    [...rowsOn.map((row) => row.key), ...on.map((plugin) => plugin.id)].join(", "),
  );

  // Let the boot's own work (the late plugins phase, the capabilities refine)
  // finish before the baseline.
  await sleep(SETTLE_MS);
  const first = await read();
  check("the first read answers", first.status === 200 && first.body.ok === true, `status=${first.status}`);
  await sleep(IDLE_MS);
  const second = await read();
  check("the second read answers", second.status === 200 && second.body.ok === true, `status=${second.status}`);

  const active = second.body.elu.activeMs - first.body.elu.activeMs;
  const idle = second.body.elu.idleMs - first.body.elu.idleMs;
  const elu = active / Math.max(1, active + idle);
  check(`idle ELU stays under ${ELU_MAX}`, elu < ELU_MAX, `${elu.toFixed(4)} (${active} ms active over ${active + idle} ms)`);

  const before = first.body.spawns?.byCommand || {};
  const after = second.body.spawns?.byCommand || {};
  const moved = {};
  for (const command of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const delta = (after[command] || 0) - (before[command] || 0);
    if (delta) moved[command] = delta;
  }
  check(
    "no periodic spawns: only the first read's own ps",
    JSON.stringify(moved) === JSON.stringify({ ps: 1 }),
    JSON.stringify(moved),
  );

  const rssMb = second.body.memory.rss / 1024 / 1024;
  check(`RSS stays under ${RSS_MAX_MB} MB`, rssMb < RSS_MAX_MB, `${rssMb.toFixed(1)} MB`);
  check(
    "the timers listed are lifecycle.every timers",
    Array.isArray(second.body.timers) && second.body.timers.some((timer) => timer.name === "diagnostics elu"),
    JSON.stringify(second.body.timers),
  );
} finally {
  await harness.shutdown();
}

finish("probe-resource-budget");
