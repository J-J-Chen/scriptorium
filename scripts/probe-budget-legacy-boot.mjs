// Probe: the budget preset's first boot (phase 5 increment 5.13, decision D16;
// config/budgets.js). An install from before 5.13 must keep its 30 MiB
// transcript tail from its very first boot on the new code, and a new install
// gets 10 MiB.
//
//   1. `node server.js --import-check` writes nothing on either fixture: an
//      empty state dir, and a legacy `.logs` holding terminals.json and no
//      settings.json (the restart preflight stays read-only);
//   2. an empty state dir (no settings seed) boots on the default preset: the
//      `[boot] budgets` mark says preset=default rule=empty
//      transcriptTailBytes=10485760, the first daemon spawns with
//      `--tail-bytes 10485760`, the parked-mirror bound is 10 + 16 MiB, the
//      settings.json the boot creates records budgets.preset default, and
//      (5.20) /api/config terminalScrollback is 20000 with the 60 s "mirror
//      eviction" sweep registered;
//   3. that state dir reduced to its terminals.json (an install from before
//      Phase 2: no settings.json) boots on the legacy preset: preset=legacy
//      rule=state, `--tail-bytes 31457280`, a 30 + 16 MiB bound, the created
//      settings.json records budgets.preset legacy, terminalScrollback is 50000
//      and no eviction timer is registered.
//
// The rule order itself (stored, settings, state, legacy-dir, empty) is
// probe-settings-store's truth table.
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootProbeServer, check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;

// Every file under `dir` with its bytes (relative path -> base64), or null
// when the dir does not exist.
function snapshot(dir) {
  if (!fsSync.existsSync(dir)) return null;
  const out = {};
  const walk = (rel) => {
    for (const entry of fsSync.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(name);
      else out[name] = fsSync.readFileSync(path.join(dir, name)).toString("base64");
    }
  };
  walk("");
  return out;
}

// `node server.js --import-check` on `stateDir`: argv names `root`, so the
// teardown sweep would match it (it exits at once, starting nothing).
function importCheck(stateDir, root, emptyEnv) {
  return spawnSync(process.execPath, [path.join(ROOT_DIR, "server.js"), "--import-check", `--rv-probe-dir=${root}`], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    timeout: 30000,
    env: {
      PATH: process.env.PATH || "", HOME: path.join(root, "home"), PORT: "1",
      SCRIPTORIUM_STATE_DIR: stateDir, SCRIPTORIUM_MODE: "probe", SCRIPTORIUM_ENV_FILES: emptyEnv,
    },
  });
}

// The --tail-bytes of each ptyhost daemon whose argv names `stateDir`.
function daemonTails(stateDir) {
  const ps = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" });
  return (ps.stdout || "").split("\n")
    .filter((line) => line.includes("ptyhost.js") && line.includes(stateDir))
    .map((line) => Number(/--tail-bytes[= ](\d+)/.exec(line)?.[1] ?? NaN));
}

async function waitForDaemonTail(stateDir, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let tails = [];
  while (Date.now() < deadline) {
    tails = daemonTails(stateDir);
    if (tails.length) return tails;
    await sleep(100);
  }
  return tails;
}

async function mirrorStats(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/tasks/_test/mirror-stats`);
  return res.ok ? res.json() : null;
}

async function getJson(port, route) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`);
  return res.ok ? res.json() : null;
}

// /api/diagnostics' timers and the "mirror eviction" one (5.20). The sweep
// registers once the restore settled (at once with no terminals); an absent
// one is judged after the same 3 s.
async function evictTimer(port, { expect }) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const timers = (await getJson(port, "/api/diagnostics"))?.timers ?? null;
    const found = timers?.find((timer) => timer.name === "mirror eviction") ?? null;
    if ((expect && found) || Date.now() > deadline) return { timers, found };
    await sleep(200);
  }
}

function budgetsMark(logs) {
  const line = logs.split("\n").filter((l) => /^\[boot\] budgets /.test(l)).at(-1) ?? "";
  const field = (name) => new RegExp(`\\b${name}=(\\S+)`).exec(line)?.[1] ?? null;
  return { line, preset: field("preset"), rule: field("rule"), tail: Number(field("transcriptTailBytes")) };
}

const readSettings = (file) => {
  try {
    return JSON.parse(fsSync.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

// One boot's checks: the mark, the park bound, the created settings.json, the
// first daemon's tail, the browser scrollback and the mirror eviction timer.
async function bootChecks(label, h, { preset, rule, tail, scrollback, evictEveryMs }) {
  const mark = budgetsMark(h.logs());
  check(`${label}: [boot] budgets preset=${preset} rule=${rule} transcriptTailBytes=${tail}`,
    mark.preset === preset && mark.rule === rule && mark.tail === tail, mark.line || "no budgets mark");
  const stats = await mirrorStats(h.port);
  check(`${label}: the parked-mirror bound is the tail + 16 MiB`, stats?.demand?.parkMaxChars === tail + 16 * MiB,
    JSON.stringify(stats?.demand ?? null));
  const settings = readSettings(h.settingsFile);
  check(`${label}: the settings.json the boot created records budgets.preset ${preset} (rule ${rule})`,
    settings?.budgets?.preset === preset && settings.budgets.rule === rule && typeof settings.budgets.at === "string",
    JSON.stringify(settings?.budgets ?? null));
  const config = await getJson(h.port, "/api/config");
  check(`${label}: /api/config terminalScrollback is ${scrollback}`, config?.terminalScrollback === scrollback,
    String(config?.terminalScrollback));
  const { timers, found } = await evictTimer(h.port, { expect: evictEveryMs > 0 });
  check(evictEveryMs ? `${label}: the "mirror eviction" sweep runs every ${evictEveryMs / 1000} s` : `${label}: no mirror eviction timer`,
    Array.isArray(timers) && (evictEveryMs ? found?.everyMs === evictEveryMs : !found),
    JSON.stringify(timers?.map((timer) => [timer.name, timer.everyMs])));
  const terminal = await h.createTerminal({ cols: 80, rows: 24 });
  const tails = await waitForDaemonTail(h.stateDir);
  check(`${label}: the first daemon spawns with --tail-bytes ${tail}`, tails.length === 1 && tails[0] === tail, JSON.stringify(tails));
  return terminal;
}

const fixtures = fsSync.realpathSync(tmpDir("budget-boot", { reap: true }));
const emptyEnv = path.join(fixtures, "empty.env");
fsSync.writeFileSync(emptyEnv, "");
fsSync.mkdirSync(path.join(fixtures, "home"));

// 1. --import-check writes nothing on either fixture.
const emptyDir = path.join(fixtures, "empty-state");
fsSync.mkdirSync(emptyDir);
const legacyDir = path.join(fixtures, "checkout", ".logs");
fsSync.mkdirSync(legacyDir, { recursive: true });
fsSync.writeFileSync(path.join(legacyDir, "terminals.json"), JSON.stringify({ version: 1, sessions: [] }));
for (const [label, dir] of [["an empty state dir", emptyDir], ["a legacy .logs with terminals.json", legacyDir]]) {
  const before = snapshot(dir);
  const run = importCheck(dir, fixtures, emptyEnv);
  check(`--import-check on ${label}: exits 0 and writes nothing`,
    run.status === 0 && JSON.stringify(snapshot(dir)) === JSON.stringify(before),
    `status ${run.status} ${(run.stderr || "").slice(0, 300)} files ${JSON.stringify(Object.keys(snapshot(dir) ?? {}))}`);
}

// 2. An empty state dir: the default preset.
// The tail comes from this probe, never .env.local: a blank tail resolves the
// preset's default.
// 5.20's three keys likewise ("" resolves the preset's default).
const BOOT_ENV = {
  REPORT_VIEWER_TASKS_TEST: "1", REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: "",
  SCRIPTORIUM_BROWSER_SCROLLBACK: "", SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "", SCRIPTORIUM_MIRROR_BUDGET_MB: "",
};
const h = await bootProbeServer({ settings: null, env: BOOT_ENV });
try {
  const terminal = await bootChecks("empty state dir", h,
    { preset: "default", rule: "empty", tail: 10 * MiB, scrollback: 20_000, evictEveryMs: 60_000 });

  // 3. The same dir reduced to terminals.json, as an install from before
  // Phase 2 had it: the legacy preset from its first boot.
  await h.deleteTerminal(terminal.id);
  await h.stop();
  await h.killSessionHosts();
  const registry = path.join(h.stateDir, "terminals.json");
  const registryText = fsSync.existsSync(registry) ? fsSync.readFileSync(registry) : null;
  for (const entry of fsSync.readdirSync(h.stateDir)) {
    if (entry !== "terminals.json") fsSync.rmSync(path.join(h.stateDir, entry), { recursive: true, force: true });
  }
  if (!registryText) fsSync.writeFileSync(registry, JSON.stringify({ version: 1, sessions: [] }));
  check("legacy fixture: the state dir holds only terminals.json, no settings.json",
    JSON.stringify(fsSync.readdirSync(h.stateDir)) === JSON.stringify(["terminals.json"]));
  await h.start(BOOT_ENV, { settings: null });
  await bootChecks("terminals.json, no settings.json", h,
    { preset: "legacy", rule: "state", tail: 30 * MiB, scrollback: 50_000, evictEveryMs: 0 });
} finally {
  await h.shutdown();
}

finish("probe-budget-legacy-boot");
