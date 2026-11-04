#!/usr/bin/env node
// scripts/probe-run.mjs — the one probe runner (phase 5 increment 5.1). Test
// membership lives in test/probes.json (core) and each plugin manifest's
// probes.unit / probes.integration lists, never in a runner: the six legacy
// runners (probe-unit.sh, probe-all.sh, probe-notif-all.sh,
// probe-slack-all.sh, probe-workspaces-all.sh, probe-plugins-all.sh) are
// wrappers that exec this with their selection and keep their CLI.
//
//   node scripts/probe-run.mjs [--tier t,t] [--suite terminal] [--group g]
//     [--bail] [--junit <file>] [--node-test <dir>] [--list]
//     [--only <plugin id>] [--as <runner name>] [names…]
//
// Selection: --tier (the entries of those tiers), --suite terminal (the
// terminalSuite entries, today's probe-all.sh matrix), --group (notif, slack,
// workspaces, plugins); together they intersect. Names run in the given order;
// in a group a short name resolves first (`reconnect` is notif-reconnect), and
// under --group plugins a plugin id is its manifest's probes (and the unit and
// integration entries it owns). A core entry with `owner: <plugin id>` is that
// plugin's probe kept in test/probes.json for its needs, args or tier: it
// resolves in that plugin's probes/ only, and with the plugin dir not in the
// tree (a published tree without the private cswap-accounts plugin, 3.18) it
// leaves the run, returned as `absent` (probe-manifest excuses those names);
// named, it is a SKIP row (needs plugins/<owner>) and never starts. A named probe
// outside the selection still runs, after a one-line note. There is one host
// (phase 4 increment 4.14 deleted dtach): a leftover --modes ptyhost or both is
// accepted and changes nothing, --modes dtach exits 2. The whole selection
// is checked first: an unknown name, a bad option or an invalid manifest exits
// 2 in milliseconds, before anything runs.
//
// Each probe runs as its own process group (detached) from the repo root, with
// stdin closed and a timeout (the entry's timeoutSec, default 300). An unmet
// `need` (scripts/probe-needs.mjs) is a SKIP row and the probe never starts;
// a probe that exits 77 skipped itself (it printed `SKIP: <reason>`). Exit 0
// is PASS, anything else FAIL. A PASS/FAIL/SKIP table closes the run, and
// any FAIL exits 1, a run where every probe skipped exits 77 (nothing ran),
// else 0; --bail (or PROBE_BAIL=1) stops at the first FAIL. A timeout is a FAIL after SIGTERM to the probe's group, 5s,
// SIGKILL, then the sweep.
//
// The sweep: every probe gets PROBE_LEDGER, a file probe-lib appends each temp
// dir it registers to (bootProbeServer, reapOnExit); after a timeout or a
// stop, the runner sweeps those dirs as probe-lib's own teardown does
// (scripts/probe-sweep.mjs: launchd bootout, every process naming the dir,
// then the dir). A probe's orphan guard does the same when the probe dies by
// SIGKILL; the ledger is the runner's backstop.
//
// Signals: a SIGINT, SIGTERM or SIGHUP to the runner goes to every running
// probe's group; after 5s the groups still alive get SIGKILL, their ledgers are
// swept, the table so far prints (the stopped probes have no row) and the
// runner dies BY that signal (130/143/129), so a loop or chain it sits in
// stops too. A probe that exits 130 on its own also stops the run (under
// PROBE_JOBS the others running get SIGINT, as above).
//
// Known flakes (5.3): test/known-flakes.json lists [{probe, check, since,
// issue, note}], each a check name a probe prints. Every probe gets
// PROBE_RESULT, a file probe-lib's reportChecks() (finish() calls it) writes
// its check tally to; when a run fails and every failed check is listed for
// that probe, it runs once more, and a pass then is a FLAKY row, `(known: …)`,
// which is no failure. A probe that leaves no tally (a crash, a throw before
// its summary), times out, or fails an unlisted check is a FAIL as before, and
// so is a retry that skips itself (exit 77). A probe run outside the runner
// (`npm run smoke`) gets no retry.
// Under PROBE_JOBS a batch failure with only listed checks makes its alone
// rerun that retry; an alone rerun failing only listed checks gets the one
// retry it has not had. An invalid list exits 2, as a manifest does.
//
// Leaked temp dirs (5.2): every attempt gets its own PROBE_RUN_ID, which
// probe-lib's tmpDir() and bootProbeServer() put in each dir they make
// (`rv-<kind>-<id>-XXXXXX` under os.tmpdir()). After the attempt (and any sweep)
// an `rv-*-<id>-*` entry still there is a leak: it fails the probe under CI=true
// and is a warning (the row's note) otherwise, since concurrent local runs of
// one probe would make a strict check flaky.
//
// PROBE_TIME_SCALE=N (default 1; 5.4's integration CI job is to set 2) multiplies each
// probe's timeout and reaches the probes, where probe-lib scales its upper
// bounds only (waits, boot deadlines, settle caps), never sleep(). Anything
// but a positive number exits 2.
//
// PROBE_JOBS=N (N > 1) runs up to N probes at once (unset or 1: serial, each
// probe's output streamed). In a batch each probe writes a temp log, printed
// as one block (`>>> label (exit N, Ns)`) when it ends; browser-tier probes
// (headless Chrome) wait for the batch and run with nothing beside them; a
// probe that failed in the batch reruns alone after it, a PASS row marked
// `(passed alone; failed alongside others)` when it passes, its batch log kept
// and named, never printed. Entries with serialSec launch first, costliest
// first; rows always keep the requested order.
//
// Writes no file in the checkout: its ledgers, tallies and batch logs live in one temp
// dir (removed at the end, but for kept batch logs), and --junit is the only
// file it writes on request, beside --node-test's.
//
// nodeTest entries (`node --test <args>`: the test/unit and test/integration
// globs, and a probe file marked to run that way, 5.5) report one result per
// test, and a probe-lib probe under node --test reports each check() as a
// test. --node-test <dir> (CI's per-check JUnit) adds node's JUnit reporter
// to those entries only, writing <dir>/probe-<name>.xml beside the usual
// output; every other entry runs as it would without it (its row is in
// --junit). The runner makes <dir>. Under GitHub Actions (GITHUB_STEP_SUMMARY set) it
// appends the table to the job's summary as Markdown (5.4), unless it runs
// inside a probe (PROBE_LEDGER set).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants as osConstants } from "node:os";
import { NEEDS, SKIP_EXIT, chromePath, firstUnmetNeed } from "./probe-needs.mjs";
import { bootoutProbeLaunchdJobs, isSweepableDir, killProcessesUnderUntilQuiet, removeProbeDir } from "./probe-sweep.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST_FILE = "test/probes.json";
export const TIERS = Object.freeze(["unit", "integration", "terminal", "browser", "native", "manual"]);
// What CI and test:all schedule; native and manual never run unless named.
export const SCHEDULED_TIERS = Object.freeze(["unit", "integration", "terminal", "browser"]);
export const TIER_RANK = Object.freeze({ unit: 0, integration: 1, terminal: 2, browser: 3, native: 4, manual: 4 });
export const SUITES = Object.freeze(["terminal"]);
export const ENTRY_FIELDS = Object.freeze([
  "tier", "terminalSuite", "group", "needs", "file", "args", "timeoutSec",
  "schedule", "nodeTest", "tierReason", "note", "serialSec", "owner",
]);
export const DEFAULT_TIMEOUT_SEC = 300;
export const KNOWN_FLAKES_FILE = "test/known-flakes.json";
export const FLAKE_FIELDS = Object.freeze(["probe", "check", "since", "issue", "note"]);
// The probe libraries and tools that share the probe- prefix but are not probes.
export const LIBRARIES = Object.freeze(["probe-lib", "probe-sweep", "probe-orphan-guard", "probe-run", "probe-needs"]);
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const GROUP_RE = /^[a-z][a-z0-9-]*$/;
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]*$/;
const KILL_GRACE_MS = 5000;
// setTimeout's ceiling: a longer delay fires at once (a huge PROBE_TIME_SCALE).
const MAX_TIMER_MS = 2 ** 31 - 1;

// ---------- the manifest ----------

export function readCoreManifest(root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, MANIFEST_FILE), "utf8"));
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStringList = (v) => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);

// Problems with one entry's fields (the names are checked by the caller).
export function entryProblems(name, entry) {
  const out = [];
  const bad = (msg) => out.push(`${name}: ${msg}`);
  if (!isPlainObject(entry)) return [`${name}: an entry is an object`];
  for (const key of Object.keys(entry)) if (!ENTRY_FIELDS.includes(key)) bad(`unknown field ${key}`);
  if (!TIERS.includes(entry.tier)) bad(`tier ${JSON.stringify(entry.tier)} is not one of ${TIERS.join(", ")}`);
  if (entry.terminalSuite !== undefined && entry.terminalSuite !== true) bad("terminalSuite is true or absent");
  if (entry.group !== undefined && !(typeof entry.group === "string" && GROUP_RE.test(entry.group))) bad("group is a lowercase name");
  if (entry.owner !== undefined && !(typeof entry.owner === "string" && PLUGIN_ID_RE.test(entry.owner))) bad("owner is a plugin id");
  if (entry.owner !== undefined && entry.nodeTest) bad("an owned entry runs a plugin's probe file, never node --test");
  if (entry.needs !== undefined) {
    if (!isStringList(entry.needs)) bad("needs is a list of names");
    else for (const need of entry.needs) if (!NEEDS.includes(need)) bad(`need ${JSON.stringify(need)} is not one of ${NEEDS.join(", ")}`);
  }
  if (entry.file !== undefined && !(typeof entry.file === "string" && NAME_RE.test(entry.file))) bad("file is a probe stem (no probe- prefix, no extension)");
  if (entry.args !== undefined && !(Array.isArray(entry.args) && entry.args.every((a) => typeof a === "string"))) bad("args is a list of strings");
  for (const key of ["timeoutSec", "serialSec"]) {
    if (entry[key] !== undefined && !(Number.isInteger(entry[key]) && entry[key] > 0)) bad(`${key} is a positive whole number`);
  }
  for (const key of ["schedule", "tierReason", "note"]) {
    if (entry[key] !== undefined && !(typeof entry[key] === "string" && entry[key].trim())) bad(`${key} is a non-empty string`);
  }
  if (entry.nodeTest !== undefined && entry.nodeTest !== true) bad("nodeTest is true or absent");
  if (entry.nodeTest && entry.file !== undefined) bad("a nodeTest entry runs `node --test <args>`, no file");
  return out;
}

export function coreManifestProblems(manifest) {
  const out = [];
  if (!isPlainObject(manifest)) return [`${MANIFEST_FILE} is a JSON object`];
  if (manifest.version !== 1) out.push(`${MANIFEST_FILE}: version is 1`);
  for (const [key, vocab] of [["tiers", TIERS], ["needs", NEEDS]]) {
    const got = isPlainObject(manifest[key]) ? Object.keys(manifest[key]) : null;
    if (!got || got.length !== vocab.length || vocab.some((v) => !got.includes(v))) {
      out.push(`${MANIFEST_FILE}: ${key} documents exactly ${vocab.join(", ")}`);
    }
  }
  if (!isPlainObject(manifest.probes)) return [...out, `${MANIFEST_FILE}: probes is an object`];
  for (const [name, entry] of Object.entries(manifest.probes)) {
    if (!NAME_RE.test(name)) out.push(`${name}: a probe name is lowercase letters, digits and dashes, no probe- prefix`);
    out.push(...entryProblems(name, entry));
  }
  return out;
}

// Every entry, core then plugins (in plugin order), as a Map name -> entry;
// a plugin entry carries `plugin: <id>`. Plugin manifests list bare names
// (plugin-host.js validateManifest): unit and integration tiers. A core entry
// whose `owner` is no plugin in this tree moves to `absent` (name -> entry).
export async function loadEntries(root = ROOT, { plugins = true } = {}) {
  const problems = [];
  let manifest;
  try {
    manifest = readCoreManifest(root);
  } catch (error) {
    return { entries: new Map(), pluginIds: [], problems: [`${MANIFEST_FILE}: ${error.message}`], absent: new Map() };
  }
  problems.push(...coreManifestProblems(manifest));
  const entries = new Map(Object.entries(isPlainObject(manifest.probes) ? manifest.probes : {}));
  const pluginIds = [];
  if (plugins) {
    let loaded = [];
    try {
      const { loadPlugins } = await import("./plugins-index.mjs");
      loaded = await loadPlugins(root);
    } catch (error) {
      problems.push(`plugin manifests: ${error.message}`);
    }
    for (const plugin of loaded) {
      pluginIds.push(plugin.id);
      for (const tier of ["unit", "integration"]) {
        const names = plugin.manifest?.probes?.[tier];
        if (names === undefined) continue;
        if (!Array.isArray(names)) {
          problems.push(`plugins/${plugin.id}: probes.${tier} is a list of probe names`);
          continue;
        }
        for (const name of names) {
          if (typeof name !== "string" || !NAME_RE.test(name)) {
            problems.push(`plugins/${plugin.id}: probes.${tier} has ${JSON.stringify(name)}, not a probe name`);
          } else if (entries.has(name)) {
            const prior = entries.get(name);
            problems.push(`plugins/${plugin.id}: probe ${name} is also ${prior.plugin ? `plugins/${prior.plugin}'s` : `a ${MANIFEST_FILE} entry`}`);
          } else {
            entries.set(name, { tier, plugin: plugin.id });
          }
        }
      }
    }
  }
  const absent = new Map();
  if (plugins) {
    for (const [name, entry] of entries) {
      if (isPlainObject(entry) && typeof entry.owner === "string" && !entry.plugin && !pluginIds.includes(entry.owner)) {
        absent.set(name, entry);
        entries.delete(name);
      }
    }
  }
  return { entries, pluginIds, problems, absent };
}

// The probe file an entry runs: scripts/probe-<stem>.mjs first, else the one
// plugins/*/probes/probe-<stem>.{mjs,py} (a plugin entry or an owned one: its
// own plugin's). { file } repo-relative, or { error }.
export function resolveProbeFile(root, name, entry) {
  const stem = `probe-${entry.file ?? name}`;
  const scope = entry.plugin ?? entry.owner;
  if (!scope && fs.existsSync(path.join(root, "scripts", `${stem}.mjs`))) return { file: `scripts/${stem}.mjs` };
  let pluginDirs = [];
  try {
    pluginDirs = scope ? [scope] : fs.readdirSync(path.join(root, "plugins")).sort();
  } catch {
    /* no plugins/ */
  }
  const hits = [];
  for (const id of pluginDirs) {
    for (const ext of ["mjs", "py"]) {
      const rel = `plugins/${id}/probes/${stem}.${ext}`;
      try {
        if (fs.statSync(path.join(root, rel)).isFile()) hits.push(rel);
      } catch {
        /* not there */
      }
    }
  }
  if (hits.length === 1) return { file: hits[0] };
  if (!hits.length) return { error: `no probe file for ${name} (looked for scripts/${stem}.mjs and plugins/*/probes/${stem}.{mjs,py})` };
  return { error: `probe ${name} is ambiguous: ${hits.join(", ")}` };
}

// ---------- known flakes ----------

// Problems with the known-flakes list; `names` is every probe name in the
// tree (absent plugins' too: a published tree keeps the list whole).
export function knownFlakeProblems(list, names) {
  if (!Array.isArray(list)) return [`${KNOWN_FLAKES_FILE} is a list of {${FLAKE_FIELDS.join(", ")}}`];
  const out = [];
  const seen = new Set();
  list.forEach((flake, i) => {
    const at = `${KNOWN_FLAKES_FILE}[${i}]`;
    if (!isPlainObject(flake)) {
      out.push(`${at}: an entry is an object`);
      return;
    }
    for (const key of Object.keys(flake)) if (!FLAKE_FIELDS.includes(key)) out.push(`${at}: unknown field ${key}`);
    for (const key of FLAKE_FIELDS) {
      if (!(typeof flake[key] === "string" && flake[key].trim())) out.push(`${at}: ${key} is a non-empty string`);
    }
    if (typeof flake.probe === "string" && flake.probe && !names.has(flake.probe)) {
      out.push(`${at}: probe ${JSON.stringify(flake.probe)} is no probe entry (a bare name, no probe- prefix)`);
    }
    if (typeof flake.since === "string" && !(/^\d{4}-\d{2}-\d{2}$/.test(flake.since) && !Number.isNaN(Date.parse(`${flake.since}T00:00:00Z`)))) {
      out.push(`${at}: since is a YYYY-MM-DD date`);
    }
    const key = `${flake.probe}\n${flake.check}`;
    if (seen.has(key)) out.push(`${at}: ${flake.probe} lists ${JSON.stringify(flake.check)} twice`);
    seen.add(key);
  });
  return out;
}

// { flakes, problems }: no file is an empty list.
export function readKnownFlakes(root, names) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, KNOWN_FLAKES_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { flakes: [], problems: [] };
    return { flakes: [], problems: [`${KNOWN_FLAKES_FILE}: ${error.message}`] };
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch (error) {
    return { flakes: [], problems: [`${KNOWN_FLAKES_FILE}: ${error.message}`] };
  }
  const problems = knownFlakeProblems(list, names);
  return { flakes: problems.length ? [] : list, problems };
}

// The listed flakes behind a failed attempt's tally, or null when it is not
// all-known: no tally, a tally that does not add up, nothing failed by name, or
// one failed check that is not listed for this probe.
export function knownFailures(flakes, name, tally) {
  if (!tally || !Array.isArray(tally.failed) || !tally.failed.length) return null;
  if (tally.failed.length !== tally.total - tally.passed) return null;
  const hits = [];
  for (const check of tally.failed) {
    const hit = flakes.find((f) => f.probe === name && f.check === check);
    if (!hit) return null;
    if (!hits.includes(hit)) hits.push(hit);
  }
  return hits;
}

// ---------- the scan: a tier floor read from the source ----------

// Whole-line comments out: a probe that says "no puppeteer here" is not one.
function codeOf(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|#)/.test(line))
    .join("\n");
}

const PTY_PACKAGE = String.raw`(?:@homebridge\/node-pty-prebuilt-multiarch|node-pty)`;
// [tier, why, test(code)]: the heaviest match wins.
export const SCAN_RULES = Object.freeze([
  ["manual", "spawns wrangler or workerd", (code) => /\bspawn\w*\(\s*[^,)]*\b(?:wrangler|workerd)\b/.test(code) || /["'`][^"'`]*\.bin\/(?:wrangler|workerd)["'`]/.test(code)],
  ["browser", "puppeteer or launchBrowser", (code) => /from\s+["']puppeteer(?:-core)?["']|import\(\s*["']puppeteer(?:-core)?["']\s*\)|\blaunchBrowser\s*\(/.test(code)],
  ["terminal", "connectTerminal", (code) => /\bconnectTerminal\s*\(/.test(code)],
  ["terminal", "imports the pty package", (code) => new RegExp(String.raw`(?:from\s+|import\(\s*|require\(\s*)["']${PTY_PACKAGE}["']`).test(code)],
  ["terminal", "spawns a ptyhost or dtach host", (code) => /\bspawn\w*\(\s*(?:["'`][^"'`]*\b(?:dtach|ptyhost(?:-worker)?\.js)["'`]|DTACH|dtach)/.test(code) || /\bspawn\w*\([^)]{0,200}["'`][^"'`]*\bptyhost(?:-worker)?\.js["'`]/.test(code)],
  ["terminal", "/bin/zsh host workers", (code) => /\bspawn\w*\(\s*["']\/bin\/zsh["']/.test(code)],
  ["integration", "boots a server", (code) => /\b(?:bootProbeServer|spawnProbeServer|bootNotifServer)\s*\(/.test(code)],
  ["integration", "spawns server.js", (code) => /\bspawn\w*\([^;]{0,300}["'`][^"'`]*\bserver\.js["'`]/.test(code)],
]);

// { tier, why }: the heaviest tier the source shows (unit when nothing does).
// A name ending -native or a --native arg is native.
export function scanTier(source, { name = "", args = [] } = {}) {
  if (name.endsWith("-native") || args.includes("--native")) return { tier: "native", why: "--native" };
  const code = codeOf(source);
  let best = { tier: "unit", why: "nothing heavier found" };
  for (const [tier, why, test] of SCAN_RULES) {
    if (TIER_RANK[tier] > TIER_RANK[best.tier] && test(code)) best = { tier, why };
  }
  return best;
}

// ---------- arguments ----------

const USAGE = "usage: node scripts/probe-run.mjs [--tier t,t] [--suite terminal] [--group g] [--bail] [--junit <file>] [--node-test <dir>] [--list] [--only <plugin id>] [names…]";

export function parseArgs(argv, env = process.env) {
  const opts = { tiers: [], suite: null, group: null, bail: env.PROBE_BAIL === "1", junit: null, nodeTest: null, list: false, only: null, as: "probe-run.mjs", names: [], help: false };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--bail") opts.bail = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "--tier") {
      for (const t of value(i, arg).split(",")) {
        if (!TIERS.includes(t)) throw new Error(`unknown tier '${t}' (want ${TIERS.join("|")})`);
        if (!opts.tiers.includes(t)) opts.tiers.push(t);
      }
      i += 1;
    } else if (arg === "--suite") {
      opts.suite = value(i, arg);
      if (!SUITES.includes(opts.suite)) throw new Error(`unknown suite '${opts.suite}' (want ${SUITES.join("|")})`);
      i += 1;
    } else if (arg === "--group") {
      opts.group = value(i, arg);
      i += 1;
    } else if (arg === "--modes") {
      // Old callers' host modes (4.14): ptyhost is the only host, so ptyhost
      // and both run what they always ran; dtach has nothing left to run.
      const mode = value(i, arg);
      if (mode === "dtach") throw new Error("--modes dtach: the dtach host was removed (phase 4 increment 4.14); drop --modes");
      if (mode !== "both" && mode !== "ptyhost") throw new Error(`unknown --modes '${mode}' (ptyhost is the only host; drop --modes)`);
      i += 1;
    } else if (arg === "--junit") {
      opts.junit = path.resolve(value(i, arg));
      i += 1;
    } else if (arg === "--node-test") {
      opts.nodeTest = path.resolve(value(i, arg));
      i += 1;
    } else if (arg === "--only") {
      if (opts.only !== null) throw new Error("--only given twice");
      opts.only = value(i, arg);
      i += 1;
    } else if (arg === "--as") {
      opts.as = value(i, arg);
      i += 1;
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else opts.names.push(arg);
  }
  return opts;
}

export function parseJobs(raw) {
  if (raw === undefined || raw === "") return 1;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`PROBE_JOBS='${raw}' is not a positive whole number`);
  return Number(raw);
}

// The same rule as probe-lib's timeScale(), which falls back to 1 instead.
export function parseTimeScale(raw) {
  if (raw === undefined || raw === "") return 1;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw) || !(Number(raw) > 0)) throw new Error(`PROBE_TIME_SCALE='${raw}' is not a positive number`);
  return Number(raw);
}

// ---------- selection ----------

// A plugin's own probe under --group plugins: a manifest name, or an owned
// core entry of the tiers a manifest may list.
const pluginProbeOf = (entry) => entry.plugin ?? (entry.owner && ["unit", "integration"].includes(entry.tier) ? entry.owner : null);

function inSelection(entry, opts) {
  if (opts.tiers.length && !opts.tiers.includes(entry.tier)) return false;
  if (opts.suite === "terminal" && !entry.terminalSuite) return false;
  if (opts.group && entry.group !== opts.group && !(opts.group === "plugins" && pluginProbeOf(entry))) return false;
  return true;
}

function outsideNote(name, entry, opts) {
  if (opts.tiers.length && !opts.tiers.includes(entry.tier)) return `note: ${name} is tier ${entry.tier}`;
  if (opts.suite === "terminal" && !entry.terminalSuite) return `note: ${name} is not in the terminal suite (tier ${entry.tier})`;
  if (opts.group && entry.group !== opts.group) return `note: ${name} is not in group ${opts.group}`;
  return null;
}

// The names to run, in order, each once: { selected: [{name, entry}], notes,
// errors, absentNamed: [{name, entry}] } (named entries of a plugin not in the tree).
export function select(entries, pluginIds, opts, absent = new Map()) {
  const selected = [];
  const absentNamed = [];
  const notes = [];
  const errors = [];
  const add = (name) => {
    if (!selected.some((s) => s.name === name)) selected.push({ name, entry: entries.get(name) });
  };
  if (!opts.names.length) {
    if (!opts.tiers.length && !opts.suite && !opts.group && !opts.list) {
      errors.push("nothing selected: name probes or pick --tier, --suite or --group");
    }
    for (const [name, entry] of entries) if (inSelection(entry, opts)) add(name);
    if (opts.group && !opts.list && !selected.length) errors.push(`group ${opts.group} has no probes`);
  }
  for (const raw of opts.names) {
    if (opts.group === "plugins" && pluginIds.includes(raw)) {
      const before = selected.length;
      for (const tier of ["unit", "integration"]) {
        for (const [name, entry] of entries) if (pluginProbeOf(entry) === raw && entry.tier === tier) add(name);
      }
      if (selected.length === before) notes.push(`plugin '${raw}' declares no probes (or only ones already selected)`);
      continue;
    }
    const bare = raw.startsWith("probe-") ? raw.slice("probe-".length) : raw;
    const candidates = opts.group ? [`${opts.group}-${bare}`, bare] : [bare];
    const name = candidates.find((c) => entries.has(c) && (!opts.group || entries.get(c).group === opts.group))
      ?? candidates.find((c) => entries.has(c));
    const absentName = raw && !name ? candidates.find((c) => absent.has(c)) : undefined;
    if (absentName) {
      if (!absentNamed.some((s) => s.name === absentName)) absentNamed.push({ name: absentName, entry: absent.get(absentName) });
      continue;
    }
    if (!raw || !name) {
      errors.push(`unknown probe '${raw}'`);
      continue;
    }
    const note = outsideNote(name, entries.get(name), opts);
    if (note) notes.push(note);
    add(name);
  }
  if (opts.only !== null) {
    if (!pluginIds.includes(opts.only)) errors.push(`--only '${opts.only}' is no plugin`);
    if (!selected.some((s) => s.name === "plugins-off")) errors.push("--only narrows plugins-off: name plugins-off too");
  }
  return { selected, notes, errors, absentNamed };
}

// The runs, in the selected order.
export function planRuns(root, selected, opts) {
  const runs = [];
  const errors = [];
  const make = (name, entry) => {
    let command;
    if (entry.nodeTest) {
      const junit = opts.nodeTest
        ? ["--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${path.join(opts.nodeTest, `probe-${name}.xml`)}`]
        : [];
      command = [process.execPath, "--test", ...junit, ...(entry.args ?? [])];
    }
    else {
      const resolved = resolveProbeFile(root, name, entry);
      if (resolved.error) {
        errors.push(resolved.error);
        return null;
      }
      const runner = resolved.file.endsWith(".py") ? "python3" : process.execPath;
      const args = [...(entry.args ?? [])];
      if (name === "plugins-off" && opts.only !== null) args.push("--only", opts.only);
      command = [runner, resolved.file, ...args];
    }
    return {
      name,
      entry,
      label: `probe-${name}`,
      command,
      env: {},
      needs: [...(entry.needs ?? [])],
      alone: entry.tier === "browser",
      timeoutSec: Math.ceil((entry.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * (opts.timeScale ?? 1)),
    };
  };
  for (const { name, entry } of selected) runs.push(make(name, entry));
  return { runs: runs.filter(Boolean), errors };
}

function doneMessage(opts) {
  if (opts.suite === "terminal") return "ALL PROBES PASSED";
  const byGroup = { notif: "All notification probes passed.", slack: "All Slack probes passed.", workspaces: "All workspace probes passed.", plugins: "All plugin probes passed." };
  if (opts.group && byGroup[opts.group]) return byGroup[opts.group];
  if (opts.tiers.length === 1 && opts.tiers[0] === "unit") return "All unit probes passed.";
  return null;
}

// ---------- running ----------

const signalNumber = (sig) => osConstants.signals[sig] ?? 0;

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// The `rv-<kind>-<runId>-XXXXXX` entries in os.tmpdir() (tmpDir, bootProbeServer)
// still there after an attempt.
function leakedTmpDirs(runId) {
  try {
    const marker = `-${runId}-`;
    return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("rv-") && name.includes(marker)).sort();
  } catch {
    return [];
  }
}

// probe-lib's teardown, from outside: the dirs a stopped probe registered.
export function sweepLedger(file) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const dirs = [];
  const owned = [];
  for (const line of lines) {
    const tab = line.indexOf("\t");
    const dir = tab === -1 ? line : line.slice(tab + 1);
    if (!isSweepableDir(dir) || dirs.includes(dir)) continue;
    dirs.push(dir);
    if (line.startsWith("1\t")) owned.push(dir);
  }
  if (!dirs.length) return [];
  for (const step of [
    () => bootoutProbeLaunchdJobs(dirs),
    () => killProcessesUnderUntilQuiet(dirs, { signal: "SIGKILL" }),
    () => bootoutProbeLaunchdJobs(dirs),
  ]) {
    try {
      step();
    } catch {
      /* best effort */
    }
  }
  for (const dir of owned) {
    try {
      removeProbeDir(dir);
    } catch {
      /* best effort */
    }
  }
  return dirs;
}

// Synchronous writes: on macOS a pipe's stream writes are asynchronous, and
// the runner ends with process.exit, which would cut a piped table short.
function writeFd(fd, text) {
  const buf = Buffer.from(text);
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(fd, buf, off);
    } catch (error) {
      if (error.code !== "EAGAIN") return; // a closed stdout: nothing to tell
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
const write = (text) => writeFd(1, text);
const say = (line = "") => write(`${line}\n`);
const warn = (line) => writeFd(2, `${line}\n`);

function printFile(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  if (!text) return;
  write(text.endsWith("\n") ? text : `${text}\n`);
}

function skipReasonFrom(file) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const hit = lines.reverse().find((line) => /^SKIP\b/.test(line));
    return hit ? hit.replace(/^SKIP\b:?\s*/, "") : null;
  } catch {
    return null;
  }
}

const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

export function junitXml(rows, suiteName) {
  const failures = rows.filter((r) => r.status === "FAIL").length;
  const skipped = rows.filter((r) => r.status === "SKIP").length;
  const time = rows.reduce((sum, r) => sum + r.secs, 0);
  const cases = rows.map((r) => {
    const head = `  <testcase classname="probes.${xml(r.tier)}" name="${xml(r.label)}" time="${r.secs}">`;
    if (r.status === "FAIL") return `${head}\n    <failure message="${xml(r.detail)}"/>\n  </testcase>`;
    if (r.status === "SKIP") return `${head}\n    <skipped message="${xml(r.detail)}"/>\n  </testcase>`;
    if (r.status === "FLAKY") return `${head}\n    <system-out>${xml(`FLAKY (known): ${r.detail}`)}</system-out>\n  </testcase>`;
    return `${head}</testcase>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${xml(suiteName)}" tests="${rows.length}" failures="${failures}" skipped="${skipped}" time="${time}">\n${cases.join("\n")}\n</testsuite>\n`;
}

// The run's table as Markdown for $GITHUB_STEP_SUMMARY (5.4): a heading with
// the selection and the counts, the stop line if any, then a row per probe as
// the console table has it.
const mdCell = (s) => String(s).replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

export function stepSummary(rows, { title, stopped = "" }) {
  const counts = ["PASS", "FLAKY", "FAIL", "SKIP"]
    .map((status) => [status, rows.filter((r) => r.status === status).length])
    .filter(([, n]) => n)
    .map(([status, n]) => `${n} ${status}`);
  const lines = [`### ${mdCell(title)}: ${rows.length} run${counts.length ? ` (${counts.join(", ")})` : ""}`, ""];
  if (stopped) lines.push(mdCell(stopped), "");
  if (rows.length) {
    lines.push("| status | probe | tier | secs | detail |", "| --- | --- | --- | ---: | --- |");
    for (const r of rows) {
      const detail = [r.status === "FAIL" || r.status === "SKIP" ? r.detail : "", r.note].filter(Boolean).join(" ");
      lines.push(`| ${r.status} | ${mdCell(r.label)} | ${r.tier} | ${r.secs} | ${mdCell(detail)} |`);
    }
  }
  return `${lines.join("\n")}\n\n`;
}

// The flags that chose the run, for the summary's heading.
function selectionOf(opts) {
  const parts = [];
  if (opts.tiers.length) parts.push(`--tier ${opts.tiers.join(",")}`);
  if (opts.suite) parts.push(`--suite ${opts.suite}`);
  if (opts.group) parts.push(`--group ${opts.group}`);
  if (opts.only) parts.push(`--only ${opts.only}`);
  return [...parts, ...opts.names].join(" ");
}

// The tally a probe's own process wrote (probe-lib reportChecks), else null.
function readTally(file, pid) {
  try {
    const tally = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isPlainObject(tally) || tally.pid !== pid || !Number.isInteger(tally.passed) || !Number.isInteger(tally.total)) return null;
    if (!(Array.isArray(tally.failed) && tally.failed.every((c) => typeof c === "string"))) return null;
    return tally;
  } catch {
    return null;
  }
}

class Runner {
  constructor({ root, opts, runs, jobs, flakes = [], summaryFile = "" }) {
    this.root = root;
    this.opts = opts;
    this.summaryFile = summaryFile;
    this.runs = runs;
    this.jobs = jobs;
    this.flakes = flakes;
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "probe-run-"));
    // Each attempt's PROBE_RUN_ID: this run's 4 hex, then a counter.
    this.runIdBase = `r${randomBytes(2).toString("hex")}`;
    this.attempts = 0;
    this.keep = new Set();
    this.running = new Set();
    this.fatal = null; // the signal that stops the run
    this.stopped = ""; // why the run stopped early
    this.onSignal = (sig) => this.stop(sig);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, this.onSignal);
  }

  // Each run: state queued | done | rerun | stopped; code, secs, note.
  stop(sig) {
    if (this.fatal) return;
    this.fatal = sig;
    for (const run of this.running) {
      run.stoppedBy = sig;
      killGroup(run.pid, sig);
    }
  }

  // Spawns one run; resolves { code, secs, timedOut, tally } after its exit
  // (and, after a kill, the sweep). stdout: "inherit" or a log path.
  execute(run, log) {
    // Per attempt: a batch attempt's timeout never marks its rerun.
    run.timedOut = false;
    run.stoppedBy = undefined;
    const index = this.runs.indexOf(run);
    run.ledger = path.join(this.tmp, `${String(index).padStart(3, "0")}.dirs`);
    const tallyFile = path.join(this.tmp, `${String(index).padStart(3, "0")}.tally.json`);
    fs.rmSync(tallyFile, { force: true });
    const runId = `${this.runIdBase}${this.attempts++}`;
    const env = { ...process.env, ...run.env, PROBE_LEDGER: run.ledger, PROBE_RESULT: tallyFile, PROBE_RUN_ID: runId };
    let out = "inherit";
    if (log) {
      run.log = log;
      out = fs.openSync(log, "w");
    }
    const started = Date.now();
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(run.command[0], run.command.slice(1), { cwd: this.root, env, stdio: ["ignore", out, out], detached: true });
      } catch (error) {
        if (typeof out === "number") fs.closeSync(out);
        resolve({ code: 127, secs: 0, error: error.message });
        return;
      }
      if (typeof out === "number") fs.closeSync(out);
      run.pid = child.pid;
      this.running.add(run);
      if (this.fatal && child.pid) killGroup(child.pid, this.fatal);
      let killTimer = null;
      const hardKill = () => {
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
      };
      const timer = setTimeout(() => {
        run.timedOut = true;
        killGroup(child.pid, "SIGTERM");
        hardKill();
      }, Math.min(run.timeoutSec * 1000, MAX_TIMER_MS));
      let spawnError = null;
      child.on("error", (error) => {
        spawnError = error;
      });
      const fatalWatch = setInterval(() => {
        if ((this.fatal || run.stoppedBy) && !killTimer) hardKill();
      }, 100);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        clearInterval(fatalWatch);
        if (killTimer) clearTimeout(killTimer);
        this.running.delete(run);
        const secs = Math.round((Date.now() - started) / 1000);
        let status = code ?? (signal ? 128 + signalNumber(signal) : 1);
        if (spawnError && code === null && !signal) status = 127;
        if (run.timedOut || run.stoppedBy) {
          // The leader is gone; its group and the dirs it registered go too.
          if (child.pid && groupAlive(child.pid)) killGroup(child.pid, "SIGKILL");
          sweepLedger(run.ledger);
        }
        const tally = status !== 0 && !run.timedOut && !run.stoppedBy ? readTally(tallyFile, child.pid) : null;
        const leaked = leakedTmpDirs(runId);
        if (leaked.length && process.env.CI === "true" && status === 0) status = 1;
        resolve({ code: status, secs, timedOut: Boolean(run.timedOut), error: spawnError?.message, tally, leaked });
      });
    });
  }

  record(run, result, kind) {
    run.code = result.code;
    run.secs = result.secs;
    run.timedOut = result.timedOut;
    if (result.code === SKIP_EXIT) {
      run.skip = (run.log && skipReasonFrom(run.log)) || "the probe skipped itself (exit 77)";
    }
    if (kind === "rerun" && result.code === 0) run.note = "(passed alone; failed alongside others)";
    if (run.flakeRetry) {
      if (result.code === 0) run.flaky = run.flakeRetry;
      else if (result.code !== SKIP_EXIT) run.note = "(the known-flake retry failed too)";
      else {
        // A skip never stands in for the failure that earned the retry.
        run.code = run.flakeFailCode;
        run.skip = undefined;
        run.note = "(the known-flake retry skipped itself)";
      }
    }
    if (result.error) run.note = `(${result.error})`;
    if (result.leaked?.length) {
      const list = `${result.leaked.slice(0, 3).join(", ")}${result.leaked.length > 3 ? ", …" : ""}`;
      const leak = `(left ${result.leaked.length} temp dir(s) in ${os.tmpdir()}: ${list}${process.env.CI === "true" ? "" : "; a failure under CI"})`;
      run.note = run.note ? `${run.note} ${leak}` : leak;
    }
    run.state = "done";
  }

  // The listed flakes behind this failed attempt when it earns the one retry
  // a run gets (it never had one, and only listed checks failed), else null.
  flakeRetryFor(run, result) {
    if (run.flakeRetry || result.timedOut || run.stoppedBy) return null;
    if ([0, SKIP_EXIT, 130].includes(result.code)) return null;
    return knownFailures(this.flakes, run.name, result.tally);
  }

  // A failed attempt run alone (serial, alone or a batch rerun): its one
  // known-flake retry when it earns it, else the attempt as it is.
  async retryKnown(run, result) {
    const known = this.flakeRetryFor(run, result);
    if (!known || this.fatal) return result;
    run.flakeRetry = known;
    run.flakeFailCode = result.code;
    say(`>>> ${run.label} failed only known flakes (${known.map((f) => f.check).join("; ")}); it runs once more`);
    return this.execute(run, null);
  }

  failed(run) {
    return run.state === "done" && !run.skip && run.code !== 0;
  }

  async serial() {
    for (const run of this.runs) {
      if (this.fatal || this.stopped) break;
      if (run.unmet) {
        this.skipUnmet(run);
        continue;
      }
      say(`=== ${run.label} ===`);
      let result = await this.execute(run, null);
      if (!run.stoppedBy) result = await this.retryKnown(run, result);
      if (run.stoppedBy) {
        run.state = "stopped";
        this.stopped = this.stopLine([run.label]);
        break;
      }
      this.record(run, result, "serial");
      say();
      this.afterResult(run);
    }
  }

  skipUnmet(run) {
    run.state = "done";
    run.code = SKIP_EXIT;
    run.secs = 0;
    run.skip = `needs ${run.unmet.need} (${run.unmet.hint})`;
    say(`SKIP ${run.label}: ${run.skip}`);
  }

  afterResult(run) {
    if (run.code === 130) this.stopped = `interrupted during ${run.label}`;
    else if (this.failed(run) && this.opts.bail && !this.stopped) this.stopped = "stopped at the first failure (--bail)";
  }

  // A probe exited 130 (it caught a Ctrl-C) during the batch: the others still
  // running stop as on a SIGINT to the runner (no row, their ledgers swept),
  // but the runner itself is not signalled.
  interruptRunning() {
    for (const run of this.running) {
      run.stoppedBy = "SIGINT";
      killGroup(run.pid, "SIGINT");
    }
  }

  stopLine(labels) {
    const during = labels.length ? ` during ${labels.join(" ")}` : "";
    return this.fatal === "SIGINT" ? `interrupted${during}` : `stopped by ${this.fatal}${during}`;
  }

  async batch() {
    const alone = this.runs.filter((r) => r.alone).length;
    say(`${this.opts.as}: ${this.runs.length} probes, PROBE_JOBS=${this.jobs}${alone ? ` (${alone} alone after the batch)` : ""}`);
    for (const run of this.runs) if (run.unmet) this.skipUnmet(run);
    const batch = this.runs.filter((r) => !r.alone && !r.unmet);
    const first = batch.filter((r) => r.entry.serialSec).sort((a, b) => b.entry.serialSec - a.entry.serialSec);
    const order = [...first, ...batch.filter((r) => !r.entry.serialSec)];
    const inflight = new Map();
    let open = true;
    while (order.length || inflight.size) {
      while (open && !this.fatal && inflight.size < this.jobs && order.length) {
        const run = order.shift();
        const log = path.join(this.tmp, `${String(this.runs.indexOf(run)).padStart(2, "0")}-${run.label.replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
        inflight.set(run, this.execute(run, log).then((result) => ({ run, result })));
      }
      if (!inflight.size) break;
      const { run, result } = await Promise.race(inflight.values());
      inflight.delete(run);
      if (run.stoppedBy) {
        run.state = "stopped";
        continue;
      }
      this.reaped(run, result);
      if (this.stopped.startsWith("interrupted")) this.interruptRunning();
      if (this.stopped || this.fatal) open = false;
    }
    if (this.fatal) {
      const labels = this.runs.filter((r) => r.state === "stopped").map((r) => r.label);
      this.stopped = this.stopLine(labels);
      return;
    }
    for (const kind of ["alone", "rerun"]) {
      for (const run of this.runs) {
        if (this.stopped || this.fatal) break;
        if (kind === "alone" ? !(run.alone && !run.unmet && !run.state) : run.state !== "rerun") continue;
        const why = run.flakeRetry ? "only known flakes failed in the batch" : "it failed alongside others";
        say(kind === "alone" ? `>>> ${run.label} (alone, after the batch)` : `>>> ${run.label} (rerun alone: ${why})`);
        run.log = null;
        let result = await this.execute(run, null);
        if (!run.stoppedBy) result = await this.retryKnown(run, result);
        if (run.stoppedBy) {
          run.state = "stopped";
          this.stopped = this.stopLine([run.label]);
          break;
        }
        this.record(run, result, kind);
        this.afterResult(run);
      }
    }
  }

  reaped(run, result) {
    const failed = result.code !== 0 && result.code !== SKIP_EXIT && result.code !== 130;
    // Only listed checks failed: the alone rerun is its known-flake retry (under --bail too).
    const known = failed ? this.flakeRetryFor(run, result) : null;
    if (failed && (!this.opts.bail || known)) {
      run.state = "rerun";
      run.code = result.code;
      run.secs = result.secs;
      if (known) {
        run.flakeRetry = known;
        run.flakeFailCode = result.code;
      }
      this.keep.add(run.log);
      const why = known ? `failed only known flakes (${known.map((f) => f.check).join("; ")})` : "failed alongside others";
      say(`>>> ${run.label} (exit ${result.code}, ${result.secs}s${result.timedOut ? `, timed out after ${run.timeoutSec}s` : ""}) ${why}; it reruns alone after the batch. That run's log: ${run.log}`);
      return;
    }
    say(`>>> ${run.label} (exit ${result.code}, ${result.secs}s)`);
    printFile(run.log);
    this.record(run, result, "batch");
    this.afterResult(run);
  }

  rows() {
    return this.runs
      .filter((r) => r.state === "done" || r.state === "rerun")
      .map((r) => {
        const status = r.skip ? "SKIP" : r.code === 0 ? (r.flaky ? "FLAKY" : "PASS") : "FAIL";
        const known = r.flaky ? r.flaky.map((f) => `${f.check} (issue ${f.issue})`).join("; ") : "";
        const detail = r.skip ?? (status === "FAIL" ? (r.timedOut ? `timed out after ${r.timeoutSec}s` : `exit ${r.code}`) : known);
        const unrun = r.flakeRetry ? "(failed only known flakes; stopped before its retry)" : "(failed alongside others; never rerun alone)";
        const note = r.flaky ? `(known: ${known})` : (r.note ?? (r.state === "rerun" ? unrun : ""));
        return { label: r.label, tier: r.entry.tier, status, code: r.code, secs: r.secs ?? 0, note, detail };
      });
  }

  cleanup() {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(sig, this.onSignal);
    let left = [];
    try {
      left = fs.readdirSync(this.tmp);
    } catch {
      return;
    }
    for (const name of left) {
      const file = path.join(this.tmp, name);
      if (!this.keep.has(file)) fs.rmSync(file, { force: true });
    }
    try {
      fs.rmdirSync(this.tmp);
    } catch {
      /* a kept log */
    }
  }

  // Prints the table and ends the process: death by the stopping signal, 1 on a FAIL, else 0.
  finish() {
    const rows = this.rows();
    const width = Math.max(5, ...rows.map((r) => r.label.length));
    say();
    say(`--- ${this.opts.as}: ${rows.length} run ---`);
    for (const r of rows) {
      let line = `${r.status}  ${r.label.padEnd(width)}  ${r.secs}s`;
      if (r.status === "FAIL") line += `  (${r.detail})`;
      if (r.status === "SKIP") line += `  ${r.detail}`;
      if (r.note) line += `  ${r.note}`;
      say(line);
    }
    if (this.fatal && !this.stopped) this.stopped = this.stopLine([]);
    if (this.stopped) say(`${this.opts.as}: ${this.stopped}`);
    if (this.opts.junit) {
      try {
        fs.writeFileSync(this.opts.junit, junitXml(rows, this.opts.as));
      } catch (error) {
        warn(`${this.opts.as}: --junit ${this.opts.junit}: ${error.message}`);
      }
    }
    if (this.summaryFile) {
      try {
        fs.appendFileSync(this.summaryFile, stepSummary(rows, { title: `${this.opts.as} ${selectionOf(this.opts)}`.trim(), stopped: this.stopped }));
      } catch (error) {
        warn(`${this.opts.as}: GITHUB_STEP_SUMMARY ${this.summaryFile}: ${error.message}`);
      }
    }
    this.cleanup();
    const interrupted = this.fatal || this.stopped.startsWith("interrupted");
    if (interrupted) {
      const sig = this.fatal ?? "SIGINT";
      process.kill(process.pid, sig);
      process.exit(128 + signalNumber(sig));
    }
    const failures = rows.filter((r) => r.status === "FAIL");
    if (failures.length) {
      warn(`${this.opts.as}: ${failures.length} of ${rows.length} failed: ${failures.map((r) => r.label).join(" ")}`);
      process.exit(1);
    }
    const skips = rows.filter((r) => r.status === "SKIP").length;
    const flaky = rows.filter((r) => r.status === "FLAKY");
    if (rows.length && skips === rows.length) {
      // Nothing ran: a caller reading exit 0 as "it passed" must not.
      say(`${this.opts.as}: every probe skipped (${rows.length}); nothing ran`);
      process.exit(SKIP_EXIT);
    }
    const flakyNote = flaky.length ? ` (FLAKY (known): ${flaky.map((r) => r.label).join(" ")})` : "";
    say(`${doneMessage(this.opts) ?? `All ${rows.length - skips} passed.`}${skips ? ` (${skips} skipped)` : ""}${flakyNote}`);
    process.exit(0);
  }
}

function listEntries(selected) {
  const width = Math.max(4, ...selected.map((s) => s.name.length));
  for (const { name, entry } of selected) {
    const extras = [];
    if (entry.terminalSuite) extras.push("terminal-suite");
    if (entry.group) extras.push(`group=${entry.group}`);
    if (entry.plugin) extras.push(`plugin=${entry.plugin}`);
    if (entry.owner) extras.push(`owner=${entry.owner}`);
    if (entry.needs?.length) extras.push(`needs=${entry.needs.join(",")}`);
    if (entry.file) extras.push(`file=${entry.file}`);
    if (entry.args?.length) extras.push(`args=${entry.args.join(" ")}`);
    say(`${name.padEnd(width)}  ${entry.tier.padEnd(11)}${extras.length ? `  ${extras.join(" ")}` : ""}`.trimEnd());
  }
}

export async function main(argv, { root = ROOT, env = process.env } = {}) {
  let opts;
  let jobs;
  try {
    opts = parseArgs(argv, env);
    jobs = parseJobs(env.PROBE_JOBS);
    opts.timeScale = parseTimeScale(env.PROBE_TIME_SCALE);
  } catch (error) {
    warn(`probe-run: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    say(USAGE);
    return 0;
  }
  const { entries, pluginIds, problems, absent } = await loadEntries(root);
  if (problems.length) {
    warn(`${opts.as}: ${MANIFEST_FILE} or a plugin manifest is invalid; nothing ran:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    return 2;
  }
  const { flakes, problems: flakeProblems } = readKnownFlakes(root, new Set([...entries.keys(), ...absent.keys()]));
  if (flakeProblems.length) {
    warn(`${opts.as}: ${KNOWN_FLAKES_FILE} is invalid; nothing ran:\n${flakeProblems.map((p) => `  ${p}`).join("\n")}`);
    return 2;
  }
  if (opts.group && opts.group !== "plugins" && ![...entries.values()].some((e) => e.group === opts.group)) {
    warn(`${opts.as}: unknown group '${opts.group}'`);
    return 2;
  }
  const { selected, notes, errors, absentNamed } = select(entries, pluginIds, opts, absent);
  const { runs, errors: planErrors } = opts.list || errors.length ? { runs: [], errors: [] } : planRuns(root, selected, opts);
  // Named, an absent plugin's entry is a SKIP row: its file is not in the tree.
  for (const { name, entry } of opts.list ? [] : absentNamed) {
    runs.push({
      name, entry, label: `probe-${name}`, command: [], env: {}, needs: [], alone: false,
      timeoutSec: Math.ceil((entry.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * opts.timeScale),
      unmet: { need: `plugins/${entry.owner}`, hint: "the plugin that owns it is not in this tree" },
    });
  }
  if (errors.length || planErrors.length) {
    for (const error of [...errors, ...planErrors]) warn(`${opts.as}: ${error}`);
    if (opts.tiers.length || opts.suite || opts.group) {
      const pool = [...entries].filter(([, e]) => inSelection(e, opts)).map(([n]) => (opts.group && n.startsWith(`${opts.group}-`) ? n.slice(opts.group.length + 1) : n));
      warn(`  available: ${[...pool, ...(opts.group === "plugins" ? pluginIds : [])].join(" ")}`);
    } else {
      warn("  every probe: node scripts/probe-run.mjs --list");
    }
    warn(`  ${USAGE}`);
    return 2;
  }
  if (opts.list) {
    listEntries(selected);
    return 0;
  }
  for (const note of notes) say(note);
  if (opts.nodeTest) {
    try {
      fs.mkdirSync(opts.nodeTest, { recursive: true });
    } catch (error) {
      warn(`${opts.as}: --node-test ${opts.nodeTest}: ${error.message}`);
      return 2;
    }
  }
  for (const run of runs) {
    const unmet = firstUnmetNeed(run.needs, { root, env });
    if (unmet) run.unmet = unmet;
    // The probes fall back to the macOS Chrome only: hand them the one found.
    else if (run.needs.includes("chrome") && !env.CHROME_PATH) run.env = { ...run.env, CHROME_PATH: chromePath({ env }) };
  }
  // A run nested inside a probe (it has the outer runner's PROBE_LEDGER) is
  // not the job's own run: only the outermost writes the summary.
  const runner = new Runner({ root, opts, runs, jobs, flakes, summaryFile: env.PROBE_LEDGER ? "" : env.GITHUB_STEP_SUMMARY || "" });
  if (jobs > 1) await runner.batch();
  else await runner.serial();
  runner.finish();
  return 0;
}

function isEntry() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) main(process.argv.slice(2)).then((code) => process.exit(code));
