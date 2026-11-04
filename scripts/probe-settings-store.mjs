// Unit probe for config/settings.js (phase 2 increment 2.9a), the settings
// store behind STATE_DIR/settings.json. The settings rows: every FEATURES key
// server.js's featureReport lists, except the shell-only leakSweep, maps to
// exactly one settings row through an explicit table, and every settings row
// is one FEATURES key's or one of the settings-only rows (the credential-backed
// four, terminal.webgl, terminal.passEnv, logging.level, logging.maxBytes, agents.stateMode, the
// usage plugin's own row): a
// new flag fails here until it is mapped. The sleepInhibitor mapping (1 -> ac,
// display, 0 -> off). computeCreation, per row: first-run writes each default
// (null for an unset string or path, reportWatch's true), adopt-current what
// the row resolves to from the env alone (process > file > default), both the
// credential-backed four as configured(id) whatever the env says, neither the
// settingsCreate false rows (agents.stateMode, 4.26: unset, it follows the
// default; integrations.usage.enabled, 3.9: unset, its provider rows decide;
// logging.maxBytes, 4.11: unset, it follows the default), and the onboarding and migratedFrom rules. The store: nothing read
// at construction and nothing written before
// commitBoot (a provisional creation answers); commitBoot creates the file
// (0600, adopt-current when workspaces.json exists, its two log lines, once),
// loads a file that appeared before the write, moves a corrupt or
// version-less file aside (the corrupt problem) and creates one, keeps a
// creation it could not write in memory (the write-failed problem) and writes
// it on the next flush, and serves a newer file without ever writing it (the
// newer problem; patch 409 settings-newer). Precedence process > file >
// settings > default through live() and rows() (source, overriddenBy, stored,
// invalid), live() of a non-settings row, and its refusals. patch: 400
// setting-unknown and setting-invalid, 409 setting-overridden (process and
// file, naming the spelling and the env file), 503 before a missing file is
// created, all or nothing, null and "" unset, a value coerced to the row's
// type, {changed, restartRequired}, the debounced save. save(): true or false,
// never a throw (an unwritable dir and a held settings.json.lock answer false
// and re-arm; nothing dirty writes nothing), no lock or temp file left. The
// state-problem reporter's problems(): the last 50, names only. Last, config.js
// in a child: SETTINGS, live() and integrationConfigured (Slack, Linear, and
// Gmail/Calendar by the refresh token's scope), nothing written at load, the
// creation on commitBoot; and (2.9b) its boot layer: settings.json as config.js
// loads feeds RESOLVED (readRow, readRowSource, the frozen constants) less the
// credential-backed four, read-only. Review fixes (2.9a): adopt-current takes
// CURSOR_HOOKS ("1" only) from the raw rule, not the bool grammar (true/on/yes),
// while TASKS, WEBGL and AGENT_FORK (read through readRow since 2.5a) store
// their resolved value (2.9b); the adopt evidence is
// workspaces.json as it was when the store was built; save() merges a file
// another writer changed (only this store's patched keys re-applied); a path
// row's ~ expands and a relative path is 400; a creation the lock blocked is
// written by the saver's own retry, which clears the write-failed card, and
// the save-failed line is rate-limited; the reporter's clear(cardKey). The
// budget preset (phase 5 increment 5.13, D16): config/budgets.js's truth table
// (stored, settings, state, legacy-dir, empty; an invalid stored preset falls
// through; a dir that cannot be listed is never empty) and stateDirListing over
// real dirs and refusing readdirs; a creation records
// `budgets: {preset, rule, at}` and leaves a legacyDefault row out; commitBoot
// records it in an existing file that lacks a valid one (other budgets fields
// and unknown top-level keys kept byte-for-byte), never in a file that has one
// or a newer file, nor over a preset another writer stored after the load;
// rows() shows a legacyDefault row's default under the
// preset; and config.js in a child: BUDGETS and TRANSCRIPT_TAIL_BYTES per dir,
// an env line beating the preset, nothing written at load, commitBoot's record,
// an unlistable (0300) dir holding settings.json staying legacy.
// armBudgetEnforce (5.14, retention's Apply now): on an ok file it adds
// budgets.enforceArmedAt (preset, rule, at and unknown keys kept), a second
// call answers true and writes nothing, a newer file answers false and is
// never written, a missing file answers false, and an offline edit made after
// the load survives the save (only enforceArmedAt re-applied over theirs).
// Pure: temp dirs and child processes only, no server boot. In probe-unit.sh.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUDGET_RULES, resolveBudgetPreset, stateDirListing } from "../config/budgets.js";
import { resolveConfig } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import {
  CREDENTIAL_INTEGRATIONS, ONBOARDING_KEY, RAW_RULE_ROWS, computeCreation, createSettingsStore, credentialIntegrationOf, settingsRows,
} from "../config/settings.js";
import { createStateProblemReporter, stateFileRow } from "../state-files.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-10-29T08:00:00.000Z");
const MARK = "stg9q4";
const FAKE_LINEAR = `lin_api_fake-${MARK}`;

const ROWS = settingsRows(SCHEMA);
const KEYS = ROWS.map((row) => row.key);
// The rows a new settings.json holds (computeCreation skips settingsCreate false).
const CREATED = ROWS.filter((row) => row.settingsCreate !== false);
const rowOf = new Map(SCHEMA.map((row) => [row.key, row]));

// Each FEATURES key (server.js featureReport) and the settings row it maps to.
const FEATURE_TO_SETTING = {
  requests: "integrations.requests.enabled",
  prReviews: "integrations.prReviews.enabled",
  reviewsCodexBypass: "agents.reviewsCodexBypass",
  resumeAssumeYolo: "agents.resumeAssumeYolo",
  agentFork: "agents.fork.enabled",
  whatsapp: "integrations.whatsapp.enabled",
  wechat: "integrations.wechat.enabled",
  tasks: "features.tasks",
  windowDescriptions: "integrations.windowDescriptions.enabled",
  slackDesktopOpen: "integrations.slackDesktopOpen.enabled",
  notionDesktopOpen: "integrations.notionDesktopOpen.enabled",
  linearDesktopOpen: "integrations.linearDesktopOpen.enabled",
  claudeAccounts: "integrations.claudeAccounts.enabled",
  cursorHooks: "host.cursorHooks",
  claudeUsage: "integrations.claudeUsage.enabled",
  cursorUsage: "integrations.cursorUsage.enabled",
  codexLiveUsage: "integrations.codexLiveUsage.enabled",
  leakKill: "host.leakKill",
  sleepInhibitor: "host.sleepInhibitor",
  ticketWorktrees: "integrations.ticketWorktrees.enabled",
  reportWatch: "integrations.reportWatch.enabled",
  codexEffort: "agents.codexEffort",
  codexLegacyOverrides: "agents.codexLegacyOverrides",
  codexModel: "agents.codexModel",
  workspacesRoot: "paths.workspacesDir",
  reportsRoot: "paths.reportsDir",
};
// FEATURES keys with no settings row: shell env only.
const FEATURES_WITHOUT_SETTING = ["leakSweep"];
// Settings rows no FEATURES key reports.
const SETTINGS_ONLY = [
  "integrations.slack.enabled", "integrations.linear.enabled", "integrations.gmail.enabled", "integrations.gcal.enabled",
  "terminal.webgl", "terminal.passEnv", "logging.level", "logging.maxBytes", "agents.stateMode",
  // The usage plugin's own row (3.9): featureReport lists its provider features.
  "integrations.usage.enabled",
];

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WRITE_FAILED_CARD = "state-file:settings:write-failed";
const modeOf = (file) => fs.statSync(file).mode & 0o777;
const readDoc = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fingerprint = (file) => {
  const stat = fs.statSync(file);
  return `${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}:${stat.mtimeMs}:${stat.ino}`;
};
const leftovers = (dir) => fs.readdirSync(dir).filter((name) => /\.(?:lock|break|tmp)$/.test(name));
const settingAt = (doc, key) => key.split(".").reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), doc);

function caught(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error ?? new Error("threw a non-error");
  }
}
const isError = (error, code, status) => error?.code === code && error?.status === status;

function captureLog() {
  const lines = [];
  const push = (...args) => lines.push(args.map(String).join(" "));
  return { lines, log: { log: push, info: push, warn: push, error: push } };
}

function captureReporter() {
  const problems = [];
  return { problems, reporter: { onProblem: (problem) => problems.push(problem) } };
}

function fresh(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A settings.json.lock beside `file` held by this (live) process, fresh.
function plantLock(file) {
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
  return lock;
}

// A store over `dir`: the env layers and mode given, a fixed clock, no lock
// wait, and configured() from `configuredIds`.
function build({ dir, processEnv = {}, fileEnv = {}, mode = "primary", configuredIds = [], ...opts }) {
  const { lines, log } = captureLog();
  const file = path.join(dir, "settings.json");
  const store = createSettingsStore({
    file,
    schema: SCHEMA,
    resolveWith: (settings) => resolveConfig({ processEnv, fileEnv, settings, schema: SCHEMA, mode }),
    configured: (id) => configuredIds.includes(id),
    now: () => NOW,
    lockWaitMs: 0,
    log,
    ...opts,
  });
  return { store, lines, file };
}

function mappingCases() {
  const serverText = fs.readFileSync(path.join(ROOT_DIR, "server.js"), "utf8");
  const start = serverText.indexOf("function featureReport()");
  const body = start < 0 ? "" : serverText.slice(serverText.indexOf("const entries = [", start), serverText.indexOf("];", serverText.indexOf("const entries = [", start)));
  const features = [...body.matchAll(/^\s*\["(\w+)",/gm)].map((m) => m[1]);
  check(`server.js featureReport's entries list the FEATURES keys (${features.length})`, features.length >= 20, features.join(","));
  const unmapped = features.filter((key) => !FEATURE_TO_SETTING[key] && !FEATURES_WITHOUT_SETTING.includes(key));
  check("every FEATURES key but leakSweep has a settings row in the table (a new flag is mapped here)", unmapped.length === 0,
    unmapped.join(","));
  const stale = [...Object.keys(FEATURE_TO_SETTING), ...FEATURES_WITHOUT_SETTING].filter((key) => !features.includes(key));
  check("the table names no key FEATURES no longer has", stale.length === 0, stale.join(","));
  const notRows = Object.values(FEATURE_TO_SETTING).filter((key) => !KEYS.includes(key));
  check("each mapped settings key is a settings row (a settings source, not a credential, wire or removed row)",
    notRows.length === 0, notRows.join(","));
  const targets = Object.values(FEATURE_TO_SETTING);
  check("no two FEATURES keys share a settings row", new Set(targets).size === targets.length);
  const orphans = KEYS.filter((key) => !targets.includes(key) && !SETTINGS_ONLY.includes(key));
  const doubled = SETTINGS_ONLY.filter((key) => targets.includes(key) || !KEYS.includes(key));
  check("every settings row is one FEATURES key's or settings-only (the credential four, terminal.webgl, terminal.passEnv, " +
    "logging.level, logging.maxBytes, agents.stateMode, integrations.usage.enabled), never both",
    orphans.length === 0 && doubled.length === 0, [...orphans, ...doubled].join(","));
  check(`36 settings rows, in schema order (${KEYS.length})`,
    KEYS.length === 36 && same(KEYS, SCHEMA.filter((row) => KEYS.includes(row.key)).map((row) => row.key)));
  check("33 of them are written at creation: logging.maxBytes (4.11), agents.stateMode (an enum, shadow, process+settings) and integrations.usage.enabled are settingsCreate false",
    CREATED.length === 33 &&
      same(ROWS.filter((row) => row.settingsCreate === false).map((row) => row.key), ["logging.maxBytes", "agents.stateMode", "integrations.usage.enabled"]) &&
      same(rowOf.get("agents.stateMode").values, ["legacy", "shadow", "hooks"]) && rowOf.get("agents.stateMode").default === "shadow" &&
      same(rowOf.get("agents.stateMode").sources, ["process", "settings"]), `${CREATED.length}`);
  check("leakSweep's row (host.leakSweep) stays shell env only, and doordash is a removed row",
    !rowOf.get("host.leakSweep").sources.includes("settings") && SCHEMA.some((row) => row.removed && /DOORDASH/.test(row.env)) &&
      !KEYS.some((key) => /doordash/i.test(key)));
  check("the credential-backed four are bool rows with SCRIPTORIUM_/REPORT_VIEWER_ spellings, default false, process+file+settings",
    CREDENTIAL_INTEGRATIONS.every((id) => {
      const row = rowOf.get(`integrations.${id}.enabled`);
      const name = id.toUpperCase();
      return row && row.type === "bool" && row.default === false && row.env === `SCRIPTORIUM_${name}` &&
        same(row.aliases, [`REPORT_VIEWER_${name}`]) && same(row.sources, ["process", "file", "settings"]);
    }) && same(KEYS.map(credentialIntegrationOf).filter(Boolean), ["gcal", "gmail", "linear", "slack"]));
  check("agents.fork.enabled takes a settings value (default true); the two agent safety flags, " +
    "logging.level and logging.maxBytes stay shell env only; requests and whatsapp take a file line on the primary only (2.11)",
    rowOf.get("agents.fork.enabled").default === true && rowOf.get("agents.fork.enabled").sources.includes("settings") &&
      ["agents.reviewsCodexBypass", "agents.resumeAssumeYolo", "logging.level", "logging.maxBytes"]
        .every((key) => same(rowOf.get(key).sources, ["process", "settings"])) &&
      ["integrations.requests.enabled", "integrations.whatsapp.enabled"]
        .every((key) => same(rowOf.get(key).sources, ["process", "file", "settings"]) && same(rowOf.get(key).fileModes, ["primary"])));
  check("the settings row is STATE_FILES' settings.json: v1, minVersion 1, newer readOnly, one backup",
    same({ ...stateFileRow("settings") }, {
      name: "settings", file: "settings.json", version: 1, minVersion: 1, newer: "readOnly", keepBackups: 1, doc: "settings.md",
    }));
}

function sleepInhibitorCases() {
  const resolve = (value, layer = "processEnv") =>
    resolveConfig({ [layer]: { SCRIPTORIUM_SLEEP_INHIBITOR: value }, schema: SCHEMA, mode: "primary" }).values["host.sleepInhibitor"];
  check("sleepInhibitor: 1 -> ac, display -> display, 0 -> off (and off unset)",
    resolve("1") === "ac" && resolve("display") === "display" && resolve("0") === "off" &&
      resolveConfig({ schema: SCHEMA, mode: "primary" }).values["host.sleepInhibitor"] === "off");
  const created = computeCreation({
    schema: SCHEMA, configured: () => false, adopt: true, nowIso: NOW.toISOString(),
    resolved: resolveConfig({ fileEnv: { REPORT_VIEWER_SLEEP_INHIBITOR: "1" }, schema: SCHEMA, mode: "primary" }),
  });
  check("adopt-current writes an env SLEEP_INHIBITOR=1 as \"ac\"", created.host?.sleepInhibitor === "ac");
}

function creationCases() {
  const asked = [];
  const configured = (id) => {
    asked.push(id);
    return id === "linear";
  };
  const firstRun = computeCreation({
    schema: SCHEMA, configured, adopt: false, nowIso: NOW.toISOString(),
    resolved: resolveConfig({ processEnv: { SCRIPTORIUM_TASKS: "1", SCRIPTORIUM_SLACK: "1" }, schema: SCHEMA, mode: "primary" }),
  });
  const firstWrong = CREATED.filter((row) => {
    const id = credentialIntegrationOf(row.key);
    const want = id ? id === "linear" : row.default ?? null;
    return !same(settingAt(firstRun, row.key), want);
  }).map((row) => row.key);
  check("first-run: every row is its default (null when none), the env ignored, the credential four as configured()",
    firstWrong.length === 0 && same([...asked].sort(), [...CREDENTIAL_INTEGRATIONS].sort()), firstWrong.join(","));
  check("first-run: reportWatch true, agents.fork true, tasks false, codexEffort and the paths null",
    firstRun.integrations?.reportWatch?.enabled === true && firstRun.agents?.fork?.enabled === true &&
      firstRun.features?.tasks === false && firstRun.agents?.codexEffort === null && firstRun.paths?.workspacesDir === null &&
      firstRun.paths?.reportsDir === null);
  check("first-run and adopt-current leave agents.stateMode out (unset: the default, and a later default)",
    !Object.hasOwn(firstRun.agents ?? {}, "stateMode") &&
      !Object.hasOwn(computeCreation({
        schema: SCHEMA, configured: () => false, adopt: true, nowIso: NOW.toISOString(),
        resolved: resolveConfig({ processEnv: { SCRIPTORIUM_AGENT_STATE: "legacy" }, schema: SCHEMA, mode: "primary" }),
      }).agents ?? {}, "stateMode"));
  check("first-run and adopt-current leave integrations.usage.enabled out (a stored false would outrank the provider rows)",
    !Object.hasOwn(firstRun.integrations?.usage ?? {}, "enabled") &&
      !Object.hasOwn(computeCreation({
        schema: SCHEMA, configured: () => false, adopt: true, nowIso: NOW.toISOString(),
        resolved: resolveConfig({ processEnv: { SCRIPTORIUM_CLAUDE_USAGE: "1" }, schema: SCHEMA, mode: "primary" }),
      }).integrations?.usage ?? {}, "enabled"));
  check("first-run: version 1, onboarding.completedAt null, migratedFrom first-run",
    firstRun.version === 1 && same(firstRun.onboarding, { completedAt: null }) && firstRun.migratedFrom === "first-run");

  const resolved = resolveConfig({
    processEnv: {
      SCRIPTORIUM_TASKS: "1", REPORT_VIEWER_PR_REVIEWS: "1", SCRIPTORIUM_SLEEP_INHIBITOR: "display",
      SCRIPTORIUM_CODEX_MODEL: "gpt-fixture", SCRIPTORIUM_SLACK: "1", SLACK_API_TOKEN: `xoxp-fake-${MARK}`,
      SCRIPTORIUM_AGENT_FORK: "0",
    },
    fileEnv: { SCRIPTORIUM_REPORTS_WATCH: "0", SCRIPTORIUM_WEBGL: "1", REPORTS_DIR: "/fx/reports", SCRIPTORIUM_TASKS: "0" },
    schema: SCHEMA,
    mode: "primary",
  });
  const adopted = computeCreation({ schema: SCHEMA, configured: (id) => id === "gmail", adopt: true, nowIso: NOW.toISOString(), resolved });
  const adoptWrong = CREATED.filter((row) => {
    const id = credentialIntegrationOf(row.key);
    const want = id ? id === "gmail" : resolved.values[row.key] ?? null;
    return !same(settingAt(adopted, row.key), want);
  }).map((row) => row.key);
  check("adopt-current: every row is its env-only resolution (process > file > default, unset null), the credential four as configured()",
    adoptWrong.length === 0, adoptWrong.join(","));
  check("adopt-current: the process value beats the file's, a file value applies, unset stays default",
    adopted.features?.tasks === true && adopted.integrations?.prReviews?.enabled === true &&
      adopted.integrations?.reportWatch?.enabled === false && adopted.terminal?.webgl === true &&
      adopted.paths?.reportsDir === "/fx/reports" && adopted.host?.sleepInhibitor === "display" &&
      adopted.agents?.codexModel === "gpt-fixture" && adopted.agents?.codexEffort === null && adopted.agents?.fork?.enabled === false &&
      adopted.integrations?.ticketWorktrees?.enabled === false);
  check("adopt-current: SCRIPTORIUM_SLACK=1 with no configured credential still writes slack false (configured decides)",
    adopted.integrations?.slack?.enabled === false && adopted.integrations?.gmail?.enabled === true);
  check("adopt-current: onboarding.completedAt is now, migratedFrom adopt-current",
    same(adopted.onboarding, { completedAt: NOW.toISOString() }) && adopted.migratedFrom === "adopt-current");
  const text = JSON.stringify(adopted);
  check("the creation is plain JSON (round-trips), holds no credential value and no key outside the settings rows",
    same(JSON.parse(text), adopted) && !text.includes(MARK) &&
      same(Object.keys(adopted).sort(), ["agents", "features", "host", "integrations", "logging", "migratedFrom", "onboarding", "paths",
        "terminal", "version"]));
}

// The flag cursor-hooks.js reads raw (CURSOR_HOOKS): adopt-current keeps what
// it does today. TASKS, WEBGL and AGENT_FORK left the table in 2.9b: server.js
// reads them through readRow (the bool grammar), so their resolved value is
// what they do, and what adopt-current stores.
function rawRuleCases() {
  const RAW_KEYS = ["features.tasks", "terminal.webgl", "host.cursorHooks", "agents.fork.enabled"];
  check("RAW_RULE_ROWS names exactly the raw-read flag (CURSOR_HOOKS)",
    same(Object.keys(RAW_RULE_ROWS), ["host.cursorHooks"]) && same(Object.values(RAW_RULE_ROWS).map((r) => r.name), ["CURSOR_HOOKS"]));
  const create = (raw, { adopt = true } = {}) => {
    const processEnv = Object.fromEntries(Object.entries(raw).map(([name, value]) => [`SCRIPTORIUM_${name}`, value]));
    const resolved = resolveConfig({ processEnv, schema: SCHEMA, mode: "primary" });
    const doc = computeCreation({
      schema: SCHEMA, configured: () => false, adopt, nowIso: NOW.toISOString(), resolved, rawEnv: (name) => raw[name],
    });
    return { schema: RAW_KEYS.map((key) => resolved.values[key]), stored: RAW_KEYS.map((key) => settingAt(doc, key)) };
  };
  const spelled = create({ TASKS: "true", WEBGL: "on", CURSOR_HOOKS: "yes", AGENT_FORK: "false" });
  check("adopt-current: TASKS=true, WEBGL=on store true and AGENT_FORK=false false (the grammar readRow reads); CURSOR_HOOKS=yes false (raw)",
    same(spelled.schema, [true, true, true, false]) && same(spelled.stored, [true, true, false, false]), JSON.stringify(spelled));
  const yes = create({ TASKS: "yes", WEBGL: "true", CURSOR_HOOKS: "on", AGENT_FORK: "off" });
  check("adopt-current: the other spellings (yes, true; AGENT_FORK=off; CURSOR_HOOKS=on) alike", same(yes.stored, [true, true, false, false]),
    JSON.stringify(yes));
  const canonical = create({ TASKS: "1", WEBGL: "1", CURSOR_HOOKS: "1", AGENT_FORK: "0" });
  check("adopt-current: the canonical 1s store true and AGENT_FORK=0 stores false", same(canonical.stored, [true, true, true, false]),
    JSON.stringify(canonical));
  const unset = create({});
  check("adopt-current: unset stores TASKS, WEBGL, CURSOR_HOOKS false and AGENT_FORK true", same(unset.stored, [false, false, false, true]));
  const firstRun = create({ TASKS: "1", AGENT_FORK: "0" }, { adopt: false });
  check("first-run ignores the raw env (each default)", same(firstRun.stored, [false, false, false, true]));
}

function lifecycleCases(root) {
  // Nothing before commitBoot.
  const dir = fresh(root, "first-run");
  const { store, lines, file } = build({ dir, configuredIds: ["linear"] });
  const early = { current: store.current(), live: store.live("features.tasks"), rows: store.rows().length, firstRun: store.firstRun() };
  check("before commitBoot: a provisional first-run answers, and nothing is written in the state dir",
    early.current.migratedFrom === "first-run" && early.live === false && early.rows === 36 && early.firstRun === true &&
      fs.readdirSync(dir).length === 0 && store.fileStatus() === "missing");
  const notReady = caught(() => store.patch({ "features.tasks": true }));
  check("before commitBoot: a patch over a missing file answers 503 settings-not-ready and writes nothing",
    isError(notReady, "settings-not-ready", 503) && fs.readdirSync(dir).length === 0);
  const { reporter, problems } = captureReporter();
  const result = store.commitBoot({ reporter, log: { log: (...a) => lines.push(a.join(" ")), warn: (...a) => lines.push(a.join(" ")) } });
  const doc = fs.existsSync(file) ? readDoc(file) : null;
  check("commitBoot creates settings.json at 0600 (first-run, linear configured), no lock or temp file left",
    doc?.migratedFrom === "first-run" && doc.integrations?.linear?.enabled === true && doc.integrations?.slack?.enabled === false &&
      modeOf(file) === 0o600 && leftovers(dir).length === 0 && result.created === "first-run" && result.written === true &&
      problems.length === 0);
  check("the created file has no agents.stateMode, so live() answers its default shadow",
    doc && !Object.hasOwn(doc.agents ?? {}, "stateMode") && store.live("agents.stateMode") === "shadow");
  check("commitBoot logs the creation and the boot line (names and counts only)",
    lines.includes("[settings] created settings.json (first-run)") && lines.includes("[settings] first-run firstRun=true overridden=0"),
    lines.join(" | "));
  const print = fingerprint(file);
  check("commitBoot runs once: a second call returns the first result and writes nothing",
    store.commitBoot({ reporter }) === result && fingerprint(file) === print && store.fileStatus() === "ok");

  // adopt-current.
  const adoptDir = fresh(root, "adopt");
  fs.writeFileSync(path.join(adoptDir, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }));
  const adopt = build({ dir: adoptDir, processEnv: { SCRIPTORIUM_TASKS: "1" } });
  const adoptLog = captureLog();
  adopt.store.commitBoot({ log: adoptLog.log });
  const adoptDoc = readDoc(adopt.file);
  check("workspaces.json exists: adopt-current (the env's values, completedAt set, firstRun false)",
    adoptDoc.migratedFrom === "adopt-current" && adoptDoc.features?.tasks === true && adoptDoc.onboarding?.completedAt === NOW.toISOString() &&
      adopt.store.firstRun() === false && adoptLog.lines.includes("[settings] adopt-current firstRun=false overridden=1"),
    adoptLog.lines.join(" | "));

  // The adopt evidence is workspaces.json as it was when the store was built:
  // the workspace store may move a corrupt one aside before commitBoot, and a
  // fresh install's workspace store may write one first.
  const movedDir = fresh(root, "adopt-moved-aside");
  const movedWorkspaces = path.join(movedDir, "workspaces.json");
  fs.writeFileSync(movedWorkspaces, "{not json");
  const moved = build({ dir: movedDir });
  fs.renameSync(movedWorkspaces, `${movedWorkspaces}.corrupt-fixture`);
  moved.store.commitBoot({ log: captureLog().log });
  check("workspaces.json present when the store was built, moved aside before commitBoot: still adopt-current",
    readDoc(moved.file).migratedFrom === "adopt-current" && moved.store.firstRun() === false);
  const lateDir = fresh(root, "workspaces-late");
  const late = build({ dir: lateDir });
  fs.writeFileSync(path.join(lateDir, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }));
  late.store.commitBoot({ log: captureLog().log });
  check("workspaces.json absent when the store was built, written before commitBoot: first-run",
    readDoc(late.file).migratedFrom === "first-run" && late.store.firstRun() === true);

  // An existing file is loaded, never written.
  const keepDir = fresh(root, "existing");
  const keepFile = path.join(keepDir, "settings.json");
  fs.writeFileSync(keepFile, JSON.stringify({ version: 1, features: { tasks: true }, migratedFrom: "first-run", onboarding: { completedAt: null } }));
  const keepPrint = fingerprint(keepFile);
  const keep = build({ dir: keepDir });
  keep.store.commitBoot({ log: captureLog().log });
  check("an existing settings.json is served and never written by commitBoot",
    fingerprint(keepFile) === keepPrint && keep.store.live("features.tasks") === true && keep.store.meta().migratedFrom === "first-run");

  // A file that appears between the load and the creation write is loaded.
  const raceDir = fresh(root, "appeared");
  const race = build({ dir: raceDir });
  race.store.current();
  fs.writeFileSync(race.file, JSON.stringify({ version: 1, features: { tasks: true }, migratedFrom: "first-run", onboarding: { completedAt: "2026-01-01T00:00:00.000Z" } }));
  const racePrint = fingerprint(race.file);
  const raceLog = captureLog();
  race.store.commitBoot({ log: raceLog.log });
  check("a settings.json that appeared before the creation write is used, not overwritten",
    fingerprint(race.file) === racePrint && race.store.live("features.tasks") === true && race.store.firstRun() === false &&
      raceLog.lines.some((line) => line.includes("appeared")), raceLog.lines.join(" | "));
}

function corruptCases(root) {
  for (const [label, text] of [["not JSON", "{\"version\":1,"], ["version-less (below minVersion 1)", JSON.stringify({ features: { tasks: true } })],
    ["a section that is not an object", JSON.stringify({ version: 1, integrations: [] })]]) {
    const dir = fresh(root, `corrupt-${label.replace(/\W+/g, "-")}`);
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, text);
    const { store } = build({ dir });
    const before = store.current();
    const untouched = fs.readdirSync(dir).join(",") === "settings.json" && fs.readFileSync(file, "utf8") === text;
    const { reporter, problems } = captureReporter();
    const result = store.commitBoot({ reporter, log: captureLog().log });
    const copies = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));
    check(`a ${label} settings.json: read-only until commitBoot, then moved aside (a corrupt problem) and created again`,
      untouched && before.migratedFrom === "first-run" && result.status === "quarantined" && copies.length === 1 &&
        problems.length === 1 && problems[0].code === "corrupt" && problems[0].name === "settings" &&
        readDoc(file).migratedFrom === "first-run" && store.fileStatus() === "ok",
      `${result.status} copies=${copies.length} problems=${problems.map((p) => p.code).join(",")}`);
  }
}

function newerCases(root) {
  const dir = fresh(root, "newer");
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ version: 2, features: { tasks: true }, onboarding: { completedAt: null }, futureField: { a: 1 } }));
  const print = fingerprint(file);
  const { store, lines } = build({ dir });
  const { reporter, problems } = captureReporter();
  store.commitBoot({ reporter });
  check("a newer settings.json: the newer problem (readOnly), its data served", problems.length === 1 && problems[0].code === "newer" &&
    problems[0].mode === "readOnly" && store.live("features.tasks") === true && store.meta().newer === true && store.fileStatus() === "newer",
  problems.map((p) => p.code).join(","));
  const refused = caught(() => store.patch({ "features.tasks": false }));
  check("a newer settings.json: patch answers 409 settings-newer, before any other check",
    isError(refused, "settings-newer", 409) && isError(caught(() => store.patch({ "no.such": 1 })), "settings-newer", 409));
  check("a newer settings.json: flush answers ok without writing; nothing moved aside",
    store.flush().ok === true && fingerprint(file) === print && fs.readdirSync(dir).join(",") === "settings.json", lines.join(" | "));

  // A newer version writes the file after this store loaded it: the save
  // re-reads under the lock, keeps it, and refuses writes from then on.
  const lateDir = fresh(root, "newer-late");
  const late = build({ dir: lateDir });
  late.store.commitBoot({ log: captureLog().log });
  late.store.patch({ "terminal.webgl": true });
  fs.writeFileSync(late.file, JSON.stringify({ version: 2, terminal: { webgl: false } }));
  const latePrint = fingerprint(late.file);
  const lateFlush = late.store.flush();
  check("a newer settings.json written after the load: the save answers ok and leaves it; later patches answer 409 settings-newer",
    lateFlush.ok === true && fingerprint(late.file) === latePrint &&
      isError(caught(() => late.store.patch({ "terminal.webgl": false })), "settings-newer", 409) && late.store.meta().newer === true);
}

function precedenceCases(root) {
  const dir = fresh(root, "precedence");
  const envFile = path.join(dir, "fixture.env");
  fs.writeFileSync(envFile, "# fixture\nSCRIPTORIUM_WECHAT=0\n");
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    version: 1,
    features: { tasks: true },
    integrations: { prReviews: { enabled: true }, wechat: { enabled: true }, ticketWorktrees: { enabled: "maybe" } },
    host: { leakKill: true, sleepInhibitor: "loud" },
    migratedFrom: "adopt-current",
    onboarding: { completedAt: "2026-01-01T00:00:00.000Z" },
  }));
  const { store } = build({
    dir, envFiles: [envFile], processEnv: { REPORT_VIEWER_PR_REVIEWS: "0" }, fileEnv: { SCRIPTORIUM_WECHAT: "0" },
  });
  const rows = Object.fromEntries(store.rows().map((r) => [r.key, r]));
  const r = (key) => rows[key] || {};
  check("live(): settings beats the default (features.tasks true, source settings)",
    store.live("features.tasks") === true && r("features.tasks").source === "settings" && r("features.tasks").stored === true &&
      r("features.tasks").overriddenBy === null);
  check("live(): process beats settings (prReviews false, source process, overriddenBy the spelling set)",
    store.live("integrations.prReviews.enabled") === false && r("integrations.prReviews.enabled").source === "process" &&
      r("integrations.prReviews.enabled").overriddenBy === "REPORT_VIEWER_PR_REVIEWS" && r("integrations.prReviews.enabled").stored === true);
  check("live(): file beats settings (wechat false, source file)",
    store.live("integrations.wechat.enabled") === false && r("integrations.wechat.enabled").source === "file" &&
      r("integrations.wechat.enabled").overriddenBy === "SCRIPTORIUM_WECHAT");
  check("live(): nothing set -> the default (source default, stored null)",
    store.live("terminal.webgl") === false && r("terminal.webgl").source === "default" && r("terminal.webgl").stored === null);
  check("rows(): a stored value the type refuses resolves to the default, source settings, invalid true",
    r("host.sleepInhibitor").value === "off" && r("host.sleepInhibitor").source === "settings" && r("host.sleepInhibitor").invalid === true &&
      r("integrations.ticketWorktrees.enabled").invalid === true && r("host.leakKill").invalid === false);
  check("rows(): 36 rows in schema order with env, type, values, default, restartRequired and the schema's doc",
    same(store.rows().map((x) => x.key), KEYS) && r("host.sleepInhibitor").env === "SCRIPTORIUM_SLEEP_INHIBITOR" &&
      same(r("host.sleepInhibitor").values, ["off", "ac", "display"]) && r("host.sleepInhibitor").default === "off" &&
      r("integrations.reportWatch.enabled").default === true && r("paths.reportsDir").default === null &&
      store.rows().every((x) => x.restartRequired === !CREDENTIAL_INTEGRATIONS.includes(credentialIntegrationOf(x.key)) &&
        Object.keys(x).length === 12 && (x.doc === null || typeof x.doc === "string")) &&
      typeof r("terminal.webgl").doc === "string" && r("terminal.webgl").doc.length > 0 &&
      CREDENTIAL_INTEGRATIONS.every((id) => r(`integrations.${id}.enabled`).restartRequired === false));
  check("live(): a row with no settings source resolves as RESOLVED does",
    store.live("agents.psSnapshotTtlMs") === 500 && store.live("host.leakSweep") === undefined);
  check("live(): an unknown key or a credential throws",
    caught(() => store.live("no.such.key")) !== null && caught(() => store.live("slack.userToken")) !== null &&
      caught(() => store.live("linear.apiKey")) !== null);
  return { dir, store };
}

function patchCases(root) {
  const { dir, store } = precedenceCases(root);
  const file = path.join(dir, "settings.json");
  store.commitBoot({ log: captureLog().log });
  const print = fingerprint(file);
  const rev = store.revision;
  const unknown = caught(() => store.patch({ "features.tasks": false, "no.such.key": true }));
  check("patch: an unknown key answers 400 setting-unknown naming it, nothing applied",
    isError(unknown, "setting-unknown", 400) && unknown.message.includes("no.such.key") && same(unknown.keys, ["no.such.key"]) &&
      store.revision === rev && store.live("features.tasks") === true);
  const credential = caught(() => store.patch({ "slack.userToken": "x" }));
  check("patch: a credential key is not a setting (400 setting-unknown)", isError(credential, "setting-unknown", 400));
  const invalid = caught(() => store.patch({ "terminal.webgl": true, "host.sleepInhibitor": "loud" }));
  check("patch: a value the type refuses answers 400 setting-invalid naming the key and its values; all or nothing",
    isError(invalid, "setting-invalid", 400) && invalid.message.includes("host.sleepInhibitor") && invalid.message.includes("off, ac, display") &&
      store.revision === rev && store.live("terminal.webgl") === false);
  check("patch: an object, a number for a bool, an empty body are invalid",
    isError(caught(() => store.patch({ "terminal.webgl": { on: true } })), "setting-invalid", 400) &&
      isError(caught(() => store.patch({ "terminal.webgl": 1 })), "setting-invalid", 400) &&
      isError(caught(() => store.patch({})), "setting-invalid", 400) && isError(caught(() => store.patch(null)), "setting-invalid", 400));
  const proc = caught(() => store.patch({ "terminal.webgl": true, "integrations.prReviews.enabled": true }));
  check("patch: a key the process env sets answers 409 setting-overridden (its spelling, the service's environment); all or nothing",
    isError(proc, "setting-overridden", 409) && proc.source === "process" && proc.name === "REPORT_VIEWER_PR_REVIEWS" &&
      same(proc.keys, ["integrations.prReviews.enabled"]) && proc.message.includes("REPORT_VIEWER_PR_REVIEWS") &&
      proc.message.includes("service's environment") && store.revision === rev && store.live("terminal.webgl") === false,
    proc?.message);
  const both = caught(() => store.patch({ "integrations.wechat.enabled": true, "integrations.prReviews.enabled": false }));
  check("patch: a key an env file sets answers 409 naming the line's file; keys lists every overridden key asked",
    isError(both, "setting-overridden", 409) && both.source === "file" && both.name === "SCRIPTORIUM_WECHAT" &&
      both.file === path.join(dir, "fixture.env") && both.message.includes(path.join(dir, "fixture.env")) &&
      same(both.keys, ["integrations.wechat.enabled", "integrations.prReviews.enabled"]), both?.message);
  check("patch: every refusal left the file and the store as they were", fingerprint(file) === print && store.revision === rev);

  const ok = store.patch({ "integrations.ticketWorktrees.enabled": "on", "host.sleepInhibitor": "1", "terminal.webgl": false });
  check("patch: values are coerced to the row's type (\"on\" -> true, \"1\" -> ac); changed/restartRequired list the changed keys, values their live values",
    same(ok.changed, ["integrations.ticketWorktrees.enabled", "host.sleepInhibitor", "terminal.webgl"]) && same(ok.restartRequired, ok.changed) &&
      store.live("integrations.ticketWorktrees.enabled") === true && store.live("host.sleepInhibitor") === "ac" &&
      store.current().terminal?.webgl === false && store.revision === rev + 1 &&
      same(ok.values, { "integrations.ticketWorktrees.enabled": true, "host.sleepInhibitor": "ac", "terminal.webgl": false }));
  check("patch: the save is debounced: the file is unchanged until a flush", fingerprint(file) === print);
  const flushed = store.flush();
  const saved = readDoc(file);
  check("flush writes the patched document at 0600, keeping the other fields; no lock or temp file left",
    flushed.ok === true && saved.integrations?.ticketWorktrees?.enabled === true && saved.host?.sleepInhibitor === "ac" &&
      saved.terminal?.webgl === false && saved.integrations?.prReviews?.enabled === true && saved.migratedFrom === "adopt-current" &&
      modeOf(file) === 0o600 && leftovers(dir).length === 0);
  const unset = store.patch({ "features.tasks": null, "host.leakKill": "  " });
  store.flush();
  check("patch: null and a blank string unset a key (the default applies, the key leaves the file)",
    same(unset.changed, ["features.tasks", "host.leakKill"]) && store.live("features.tasks") === false && store.live("host.leakKill") === false &&
      !("tasks" in (readDoc(file).features || {})) && !("leakKill" in (readDoc(file).host || {})));
  // A number (logging.maxBytes, the one numeric settings row; 4.11's review):
  // stored as given, so 0 keeps meaning the default and a clamp is never hidden.
  const before = fingerprint(file);
  const low = caught(() => store.patch({ "logging.maxBytes": "100" }));
  check("patch: a number under the row's floor answers 400 setting-invalid naming the range and 0's meaning; nothing applied (never stored clamped)",
    isError(low, "setting-invalid", 400) && same(low.keys, ["logging.maxBytes"]) &&
      low.message === "logging.maxBytes takes a whole number of bytes from 1048576 up, or 0 for the default 10485760 (or null to unset it)" &&
      store.live("logging.maxBytes") === 10_485_760 && store.flush().ok && fingerprint(file) === before, low?.message);
  const zero = store.patch({ "logging.maxBytes": "0" });
  store.flush();
  const zeroStored = readDoc(file).logging?.maxBytes;
  const two = store.patch({ "logging.maxBytes": 2_097_152 });
  store.flush();
  check("patch: a number is stored as given: 0 stays 0 (the default applies, not pinned), one in range as itself",
    same(zero.changed, ["logging.maxBytes"]) && zeroStored === 0 && zero.values["logging.maxBytes"] === 10_485_760 &&
      same(two.changed, ["logging.maxBytes"]) && readDoc(file).logging?.maxBytes === 2_097_152 && store.live("logging.maxBytes") === 2_097_152,
    JSON.stringify({ zeroStored, zero: zero.values, two: two.values }));
  store.patch({ "logging.maxBytes": null });
  store.flush();
  const again = fingerprint(file);
  const same1 = store.patch({ "integrations.ticketWorktrees.enabled": true });
  check("patch: the same value changes nothing and saves nothing", same(same1.changed, []) && store.flush().ok && fingerprint(file) === again);
}

// Another writer (an offline `settings.mjs set`) changes settings.json after
// this store loaded it: the save merges instead of reverting it.
// ONBOARDING_KEY (2.10's first-run checklist): true stamps now() once; any
// other value is invalid; a near miss is still an unknown key.
function onboardingCases(root) {
  const dir = fresh(root, "onboarding");
  const { store, file } = build({ dir });
  store.commitBoot({ log: captureLog().log });
  const print = fingerprint(file);
  const rev = store.revision;
  const invalid = [false, "2026-01-01T00:00:00.000Z", null, 1].map((value) => caught(() => store.patch({ [ONBOARDING_KEY]: value })));
  check("onboarding: anything but true answers 400 setting-invalid naming the key; nothing applied",
    invalid.every((error) => isError(error, "setting-invalid", 400) && same(error.keys, [ONBOARDING_KEY])) &&
      store.revision === rev && store.firstRun() === true && fingerprint(file) === print);
  check("onboarding: a near miss (onboarding.other) is setting-unknown",
    isError(caught(() => store.patch({ "onboarding.other": true })), "setting-unknown", 400));
  const stamp = NOW.toISOString();
  const done = store.patch({ [ONBOARDING_KEY]: true, "terminal.webgl": true });
  check("onboarding: true stamps now(), beside a row in the same patch; it needs no restart and the store's firstRun turns false",
    same(done.changed, ["terminal.webgl", ONBOARDING_KEY]) && same(done.restartRequired, ["terminal.webgl"]) &&
      done.values[ONBOARDING_KEY] === stamp && done.values["terminal.webgl"] === true && store.firstRun() === false &&
      store.meta().completedAt === stamp);
  store.flush();
  check("onboarding: the flush writes the stamp", readDoc(file).onboarding?.completedAt === stamp && readDoc(file).terminal?.webgl === true);
  const again = fingerprint(file);
  check("onboarding: a second true changes nothing and saves nothing",
    same(store.patch({ [ONBOARDING_KEY]: true }).changed, []) && store.flush().ok && fingerprint(file) === again);
}

function mergeCases(root) {
  const dir = fresh(root, "merge");
  const { store, lines, file } = build({ dir });
  store.commitBoot({ log: captureLog().log });
  const base = readDoc(file);
  const theirs = { ...base, features: { ...base.features, tasks: true }, agents: { ...base.agents, codexModel: "gpt-theirs" } };
  fs.writeFileSync(`${file}.fixture`, JSON.stringify(theirs), { mode: 0o600 });
  fs.renameSync(`${file}.fixture`, file);
  store.patch({ "host.leakKill": true, "agents.codexModel": "gpt-ours" });
  check("merge: the patch is debounced and the store does not yet see the other writer's value", store.live("features.tasks") === false);
  store.flush();
  const merged = readDoc(file);
  check("merge: a file changed on disk keeps the other writer's key and re-applies only this store's patched keys",
    merged.features?.tasks === true && merged.host?.leakKill === true && merged.agents?.codexModel === "gpt-ours" &&
      store.live("features.tasks") === true && merged.migratedFrom === "first-run" && leftovers(dir).length === 0,
    JSON.stringify({ tasks: merged.features?.tasks, leakKill: merged.host?.leakKill, model: merged.agents?.codexModel }));
  check("merge: it logs `[settings] settings.json changed on disk; merged`",
    lines.filter((line) => line === "[settings] settings.json changed on disk; merged").length === 1, lines.join(" | "));
  store.patch({ "host.leakKill": false });
  store.flush();
  check("merge: a save after this store's own write merges nothing (the identity is recorded at the write)",
    lines.filter((line) => line.includes("changed on disk")).length === 1 && readDoc(file).features?.tasks === true);
  // An in-place rewrite (same inode): the size and mtime tell it.
  const inPlace = { ...readDoc(file), agents: { codexModel: "gpt-fixture-in-place" } };
  fs.writeFileSync(file, JSON.stringify(inPlace, null, 2));
  store.patch({ "terminal.webgl": true, "features.tasks": null });
  store.flush();
  const third = readDoc(file);
  check("merge: an in-place rewrite is merged too, and a patched unset removes the key",
    third.agents?.codexModel === "gpt-fixture-in-place" && third.terminal?.webgl === true && !("tasks" in (third.features || {})) &&
      lines.filter((line) => line.includes("changed on disk")).length === 2, lines.join(" | "));
}

// A path row: ~ expands, a relative path is refused.
function pathCases(root) {
  const dir = fresh(root, "paths");
  const { store, file } = build({ dir });
  store.commitBoot({ log: captureLog().log });
  const print = fingerprint(file);
  const relative = caught(() => store.patch({ "paths.reportsDir": "rel/dir" }));
  check("patch: a relative path answers 400 setting-invalid naming the row, nothing applied",
    isError(relative, "setting-invalid", 400) && relative.message.includes("paths.reportsDir") && same(relative.keys, ["paths.reportsDir"]) &&
      store.live("paths.reportsDir") === undefined, relative?.message);
  check("patch: ~user/x and ./x are refused too",
    isError(caught(() => store.patch({ "paths.workspacesDir": "~fixture/ws" })), "setting-invalid", 400) &&
      isError(caught(() => store.patch({ "paths.workspacesDir": "./ws" })), "setting-invalid", 400));
  const home = os.homedir();
  let ok = null;
  const tilde = caught(() => {
    ok = store.patch({ "paths.workspacesDir": "~/ws-fixture", "paths.reportsDir": "/fx/reports" });
  });
  check("patch: ~/x stores <home>/x, an absolute path stays", !tilde && same(ok?.changed, ["paths.workspacesDir", "paths.reportsDir"]) &&
    store.current().paths?.workspacesDir === path.join(home, "ws-fixture") && store.current().paths?.reportsDir === "/fx/reports",
  tilde?.message);
  const bare = caught(() => store.patch({ "paths.workspacesDir": "~" }));
  check("patch: a bare ~ stores the home directory", !bare && store.current().paths?.workspacesDir === home, bare?.message);
  check("patch: the refusals wrote nothing before the flush", fingerprint(file) === print);
}

async function saveCases(root) {
  const dir = fresh(root, "save");
  const { store, lines, file } = build({ dir });
  store.commitBoot({ log: captureLog().log });
  const print = fingerprint(file);
  check("flush with nothing dirty answers ok and writes nothing", store.flush().ok === true && fingerprint(file) === print);

  // A held settings.json.lock: false, the file untouched, re-armed; then written.
  const lock = plantLock(file);
  store.patch({ "terminal.webgl": true });
  let held;
  try {
    held = store.flush();
  } catch (error) {
    held = { threw: error?.code || "error" };
  }
  check("save(): a held settings.json.lock answers false, never a throw (settings-locked logged), writes nothing, keeps the lock",
    held.ok === false && fingerprint(file) === print && fs.existsSync(lock) && lines.some((line) => line === "[settings] save failed: settings-locked"),
    lines.join(" | "));
  fs.rmSync(lock);
  check("save(): once the lock is gone the retry writes", store.flush().ok === true && readDoc(file).terminal?.webgl === true &&
    leftovers(dir).length === 0);

  // An unwritable state dir: false, never a throw; then written.
  if (process.getuid?.() !== 0) {
    store.patch({ "terminal.webgl": false });
    fs.chmodSync(dir, 0o500);
    let result;
    let threw = false;
    try {
      result = store.flush();
    } catch {
      threw = true;
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    check("save(): an unwritable dir answers false and logs its code, never a throw",
      !threw && result?.ok === false && lines.some((line) => /^\[settings\] save failed: E[A-Z]+$/.test(line)), lines.join(" | "));
    check("save(): after the failure the store still writes once the dir is writable",
      store.flush().ok === true && readDoc(file).terminal?.webgl === false);
  }

  // A creation commitBoot could not write (the lock held): kept in memory,
  // the write-failed problem, written by the saver's own retry (no flush()),
  // which clears the card; the save-failed line is rate-limited meanwhile.
  const lockedDir = fresh(root, "creation-locked");
  let clock = NOW.getTime();
  const locked = build({ dir: lockedDir, debounceMs: 20, now: () => new Date(clock) });
  const creationLock = plantLock(locked.file);
  const problems = [];
  const cards = [];
  const real = createStateProblemReporter({ log: { warn() {} }, now: () => NOW });
  real.attach({
    reportSystem: (card) => cards.push(["report", card.key]),
    clearSystem: (key) => cards.push(["clear", key]),
  });
  const reporter = { onProblem: (problem) => (problems.push(problem), real.onProblem(problem)), clear: (key) => real.clear(key) };
  const result = locked.store.commitBoot({ reporter, log: captureLog().log });
  check("commitBoot: a creation it cannot write stays in memory and raises write-failed; nothing is written",
    result.written === false && locked.store.current().migratedFrom === "first-run" && !fs.existsSync(locked.file) &&
      problems.length === 1 && problems[0].code === "write-failed" && problems[0].name === "settings" &&
      typeof problems[0].title === "string" && !problems[0].body.includes("{") &&
      same(cards.at(-1), ["report", WRITE_FAILED_CARD]),
    problems.map((p) => p.code).join(","));
  await sleep(150);
  const failedLines = () => locked.lines.filter((line) => line.startsWith("[settings] save failed: settings-locked"));
  check("save failed is logged once while the retries keep failing within a minute",
    failedLines().length === 1 && failedLines()[0] === "[settings] save failed: settings-locked" && !fs.existsSync(locked.file),
    locked.lines.join(" | "));
  clock += 61_000;
  await sleep(80);
  check("a minute on, the next failure logs again with the count",
    failedLines().length === 2 && /\(\d+ failures so far\)$/.test(failedLines()[1]), locked.lines.join(" | "));
  fs.rmSync(creationLock);
  await sleep(150);
  check("commitBoot: the saver's own retry writes the creation (no flush), no lock or temp file left",
    fs.existsSync(locked.file) && readDoc(locked.file).migratedFrom === "first-run" && leftovers(lockedDir).length === 0,
    locked.lines.join(" | "));
  check("the write clears the write-failed card and logs the recovery",
    same(cards.at(-1), ["clear", WRITE_FAILED_CARD]) &&
      locked.lines.some((line) => /^\[settings\] settings\.json written after \d+ failed saves$/.test(line)),
    JSON.stringify(cards));
  plantLock(locked.file);
  locked.store.patch({ "terminal.webgl": true });
  await sleep(80);
  fs.rmSync(`${locked.file}.lock`);
  await sleep(100);
  check("after a success the next failure logs at once again, and a later write clears no card it did not raise",
    failedLines().length === 3 && failedLines()[2] === "[settings] save failed: settings-locked" &&
      cards.filter(([kind]) => kind === "clear").length === 2 && readDoc(locked.file).terminal?.webgl === true,
    `${locked.lines.join(" | ")} ${JSON.stringify(cards)}`);
}

function reporterCases() {
  const reporter = createStateProblemReporter({ log: { warn() {} }, now: () => NOW });
  for (let i = 0; i < 60; i += 1) {
    reporter.onProblem({ name: `store-${i}`, code: "corrupt", file: `/fx/private/dir/file-${i}.json`, detail: `content-${MARK}` });
  }
  const list = reporter.problems();
  check("problems(): the last 50, oldest first, {at, name, code, file (a base name), quarantinedTo, cardKey}, no path or content",
    list.length === 50 && list[0].name === "store-10" && list.at(-1).name === "store-59" &&
      same(Object.keys(list[0]).sort(), ["at", "cardKey", "code", "file", "name", "quarantinedTo"]) && list[0].file === "file-10.json" &&
      list[0].quarantinedTo === null &&
      list[0].cardKey === "state-file:store-10:corrupt" && list[0].at === NOW.toISOString() && !JSON.stringify(list).includes(MARK) &&
      !JSON.stringify(list).includes("/fx/private"));
  reporter.onProblem({ name: "moved", code: "corrupt", file: "/fx/private/dir/moved.json", quarantinedTo: "/fx/private/dir/moved.json.corrupt-1" });
  check("problems(): a quarantined problem names the moved-aside copy by its base name",
    reporter.problems().at(-1).quarantinedTo === "moved.json.corrupt-1" && !JSON.stringify(reporter.problems().at(-1)).includes("/fx/private"));
  reporter.onProblem({ name: "odd", code: "corrupt", file: { not: "a string" } });
  check("problems(): a malformed problem is listed without a throw", reporter.problems().at(-1).name === "odd" && reporter.problems().at(-1).file === null);

  // clear(cardKey): a queued problem is dropped, a delivered card cleared.
  const calls = [];
  const target = { reportSystem: (card) => calls.push(["report", card.key]), clearSystem: (key) => calls.push(["clear", key]) };
  const queued = createStateProblemReporter({ log: { warn() {} }, now: () => NOW });
  const card = { name: "settings", code: "write-failed", cardKey: WRITE_FAILED_CARD, title: "t", body: "b" };
  queued.onProblem(card);
  queued.onProblem({ name: "other", code: "corrupt", file: "/fx/other.json" });
  queued.clear(WRITE_FAILED_CARD);
  queued.attach(target);
  check("clear(): a problem still queued is dropped (never delivered); the others are; problems() keeps it",
    !calls.some(([, key]) => key === WRITE_FAILED_CARD) && calls.some(([kind, key]) => kind === "report" && key === "state-file:other:corrupt") &&
      queued.problems().some((p) => p.cardKey === WRITE_FAILED_CARD), JSON.stringify(calls));
  calls.length = 0;
  queued.onProblem(card);
  queued.clear(WRITE_FAILED_CARD);
  check("clear(): a delivered card is cleared through the store's clearSystem",
    same(calls, [["clear", WRITE_FAILED_CARD], ["report", WRITE_FAILED_CARD], ["clear", WRITE_FAILED_CARD]]), JSON.stringify(calls));
  const off = createStateProblemReporter({ log: { warn() {} } });
  off.attach(null);
  check("clear(): with notifications off it is a no-op, never a throw", caught(() => off.clear(WRITE_FAILED_CARD)) === null);
}

// config.js in a child: SETTINGS, live() and integrationConfigured, nothing
// written at load, the creation on commitBoot. Values never printed.
function childCases(root) {
  const configUrl = pathToFileURL(path.join(ROOT_DIR, "config.js")).href;
  const emptyEnv = path.join(root, "child-empty.env");
  fs.writeFileSync(emptyEnv, "");
  const gmail = "https://www.googleapis.com/auth/gmail.modify";
  const gcal = "https://www.googleapis.com/auth/calendar.readonly";
  const script = [
    `const c = await import(${JSON.stringify(configUrl)});`,
    "const fs = await import(\"node:fs\");",
    "const before = fs.readdirSync(c.STATE_DIR);",
    "const out = {",
    "  before, tasks: c.live(\"features.tasks\"), provisional: c.SETTINGS.current().migratedFrom,",
    "  configured: Object.fromEntries([\"slack\", \"linear\", \"gmail\", \"gcal\", \"other\"].map((id) => [id, c.integrationConfigured(id)])),",
    "  scopes: [c.GMAIL_SCOPE, c.GCAL_SCOPE], credentialKeys: c.INTEGRATION_CREDENTIAL_KEYS,",
    "  tasksSource: c.SETTINGS.rows().find((r) => r.key === \"features.tasks\").source,",
    "};",
    "out.afterReads = fs.readdirSync(c.STATE_DIR);",
    "c.SETTINGS.commitBoot({ log: { log() {}, warn() {} } });",
    "out.created = JSON.parse(fs.readFileSync(c.STATE_DIR + \"/settings.json\", \"utf8\"));",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n");
  const run = (stateDir, env) => {
    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH || "", HOME: path.join(root, "child-home"), SCRIPTORIUM_ENV_FILES: emptyEnv,
        SCRIPTORIUM_STATE_DIR: stateDir, SCRIPTORIUM_MODE: "dev", ...env,
      },
    });
    try {
      return { ...JSON.parse(child.stdout), output: child.stdout + child.stderr };
    } catch {
      return { error: (child.stderr || "").slice(0, 400), output: child.stdout + child.stderr };
    }
  };
  const writeSecrets = (stateDir, scope) => fs.writeFileSync(path.join(stateDir, "secrets.json"), JSON.stringify({
    version: 1,
    secrets: { "google.refreshToken": { value: `1//fake-${MARK}`, email: "owner@example.test", scope, setAt: NOW.toISOString(), source: "connect" } },
  }), { mode: 0o600 });
  const google = { GMAIL_OAUTH_CLIENT_ID: `client-${MARK}.apps.example.test`, GMAIL_OAUTH_CLIENT_SECRET: `GOCSPX-fake-${MARK}` };

  const both = fresh(root, "child-both");
  writeSecrets(both, `${gmail} ${gcal}`);
  const a = run(both, { SCRIPTORIUM_TASKS: "1", LINEAR_API_KEY: FAKE_LINEAR, ...google });
  check("child: config.js load and the store's reads write nothing in the state dir (a provisional first-run answers)",
    !a.error && same(a.before, ["secrets.json"]) && same(a.afterReads, ["secrets.json"]) && a.provisional === "first-run", a.error || "");
  check("child: live() resolves the launched env (SCRIPTORIUM_TASKS=1 -> true, source process)", a.tasks === true && a.tasksSource === "process");
  check("child: integrationConfigured: Linear (process key), Gmail and Calendar (client + a token with both scopes); Slack and an unknown id not",
    same(a.configured, { slack: false, linear: true, gmail: true, gcal: true, other: false }), JSON.stringify(a.configured));
  check("child: GMAIL_SCOPE, GCAL_SCOPE and INTEGRATION_CREDENTIAL_KEYS are exported",
    same(a.scopes, [gmail, gcal]) && same(a.credentialKeys, { slack: "slack.userToken", linear: "linear.apiKey", gmail: "google.refreshToken", gcal: "google.refreshToken" }));
  check("child: commitBoot creates settings.json with the configured integrations on",
    a.created?.migratedFrom === "first-run" && a.created.integrations?.linear?.enabled === true && a.created.integrations?.gmail?.enabled === true &&
      a.created.integrations?.gcal?.enabled === true && a.created.integrations?.slack?.enabled === false && a.created.features?.tasks === false);

  const gmailOnly = fresh(root, "child-gmail-only");
  writeSecrets(gmailOnly, gmail);
  fs.writeFileSync(path.join(gmailOnly, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }));
  const b = run(gmailOnly, { SCRIPTORIUM_TASKS: "1", REPORT_VIEWER_AGENT_FORK: "0", SLACK_API_TOKEN: "", ...google });
  check("child: a token without the calendar scope leaves Calendar unconfigured; a blank Slack token is not configured",
    same(b.configured, { slack: false, linear: false, gmail: true, gcal: false, other: false }), JSON.stringify(b.configured) + (b.error || ""));
  check("child: with workspaces.json the creation is adopt-current (the launched SCRIPTORIUM_TASKS=1 and AGENT_FORK=0 kept)",
    b.created?.migratedFrom === "adopt-current" && b.created.features?.tasks === true && b.created.agents?.fork?.enabled === false &&
      b.created.integrations?.gcal?.enabled === false &&
      typeof b.created.onboarding?.completedAt === "string");
  check("child: no output carries a credential value", !a.output.includes(MARK) && !b.output.includes(MARK));

  // config.js's raw strings: what server.js's readers see, the env files included.
  const rawDir = fresh(root, "child-raw-rule");
  fs.writeFileSync(path.join(rawDir, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }));
  const rawEnvFile = path.join(root, "child-raw.env");
  fs.writeFileSync(rawEnvFile, "SCRIPTORIUM_WEBGL=on\n");
  const c = run(rawDir, {
    SCRIPTORIUM_ENV_FILES: rawEnvFile, SCRIPTORIUM_TASKS: "true", SCRIPTORIUM_CURSOR_HOOKS: "yes", SCRIPTORIUM_AGENT_FORK: "false",
  });
  check("child: adopt-current under TASKS=true, CURSOR_HOOKS=yes, AGENT_FORK=false and an env file's WEBGL=on stores what they do today",
    !c.error && c.tasks === true && c.created?.migratedFrom === "adopt-current" && c.created.features?.tasks === true &&
      c.created.terminal?.webgl === true && c.created.host?.cursorHooks === false && c.created.agents?.fork?.enabled === false,
    c.error || JSON.stringify({ tasks: c.created?.features, terminal: c.created?.terminal, fork: c.created?.agents?.fork }));

  // The boot layer (2.9b): an existing settings.json feeds config.js's RESOLVED,
  // read-only, under any env line; the credential-backed four stay out of it.
  const envUrl = pathToFileURL(path.join(ROOT_DIR, "config", "env.js")).href;
  const layerScript = [
    `const c = await import(${JSON.stringify(configUrl)});`,
    `const e = await import(${JSON.stringify(envUrl)});`,
    "const fs = await import(\"node:fs\");",
    "const keys = [\"features.tasks\", \"integrations.ticketWorktrees.enabled\", \"agents.fork.enabled\", \"integrations.slack.enabled\", \"host.sleepInhibitor\"];",
    "process.stdout.write(JSON.stringify({",
    "  values: keys.map((k) => e.readRow(k)), sources: keys.map((k) => e.readRowSource(k)),",
    "  leakKill: c.LEAK_KILL_ENABLED, slackLive: c.live(\"integrations.slack.enabled\"),",
    "  invalid: c.CONFIG_DIAGNOSTICS.filter((d) => d.source === \"settings\").map((d) => `${d.code} ${d.key}`),",
    "  files: fs.readdirSync(c.STATE_DIR).sort(),",
    "}));",
  ].join("\n");
  const layerDir = fresh(root, "child-boot-layer");
  const layerDoc = {
    version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: NOW.toISOString() },
    features: { tasks: true }, agents: { fork: { enabled: false } }, host: { leakKill: true, sleepInhibitor: "sometimes" },
    integrations: { ticketWorktrees: { enabled: true }, slack: { enabled: true } },
  };
  fs.writeFileSync(path.join(layerDir, "settings.json"), JSON.stringify(layerDoc), { mode: 0o600 });
  const layerBytes = fs.readFileSync(path.join(layerDir, "settings.json"));
  const runLayer = (env) => {
    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: layerScript,
      encoding: "utf8",
      env: { PATH: process.env.PATH || "", HOME: path.join(root, "child-home"), SCRIPTORIUM_ENV_FILES: emptyEnv,
        SCRIPTORIUM_STATE_DIR: layerDir, SCRIPTORIUM_MODE: "dev", ...env },
    });
    try {
      return JSON.parse(child.stdout);
    } catch {
      return { error: (child.stderr || "").slice(0, 400) };
    }
  };
  const d = runLayer({});
  check("child boot layer: settings.json's values reach readRow and the frozen constants (source settings), no env line set",
    !d.error && same(d.values.slice(0, 3), [true, true, false]) && same(d.sources.slice(0, 3), ["settings", "settings", "settings"]) &&
      d.leakKill === true, d.error || JSON.stringify(d));
  check("child boot layer: the credential-backed four stay out of it (readRow default) while live() reads the file",
    !d.error && d.values[3] === false && d.sources[3] === "default" && d.slackLive === true, d.error || JSON.stringify(d));
  check("child boot layer: a stored value the type refuses resolves to the default with a settings `invalid` diagnostic",
    !d.error && d.values[4] === "off" && d.invalid.includes("invalid host.sleepInhibitor"), d.error || JSON.stringify(d));
  const e = runLayer({ SCRIPTORIUM_TASKS: "0", SCRIPTORIUM_LEAK_KILL: "0" });
  check("child boot layer: an env line wins over the file (source process)",
    !e.error && e.values[0] === false && e.sources[0] === "process" && e.leakKill === false, e.error || JSON.stringify(e));
  check("child boot layer: config.js's load writes nothing (settings.json byte-identical, no other file)",
    same(d.files, ["settings.json"]) && fs.readFileSync(path.join(layerDir, "settings.json")).equals(layerBytes));
}

// The budget preset (5.13): the pure rules, then the store's record of it.
function budgetCases(root) {
  const decide = (listing, settings = {}, isLegacyStateDir = false) => resolveBudgetPreset({ settings, listing, isLegacyStateDir });
  const at = (names, nonEmptyDirs = []) => ({ names, nonEmptyDirs });
  const table = [
    ["an empty dir: default (empty)", decide(at([])), "default", "empty"],
    ["a missing dir (no listing): default (empty)", resolveBudgetPreset({}), "default", "empty"],
    ["settings.json without budgets (adopt-current or first-run alike): legacy (settings)", decide(at(["settings.json"])), "legacy", "settings"],
    ["no settings.json, workspaces.json: legacy (state)", decide(at(["workspaces.json"])), "legacy", "state"],
    ["no settings.json, terminals.json: legacy (state)", decide(at(["terminals.json"])), "legacy", "state"],
    ["a non-empty transcripts/: legacy (state)", decide(at(["transcripts"], ["transcripts"])), "legacy", "state"],
    ["a non-empty ptyhost/: legacy (state)", decide(at(["ptyhost"], ["ptyhost"])), "legacy", "state"],
    ["empty transcripts/ and ptyhost/, other files: default", decide(at(["transcripts", "ptyhost", "server.lock", "logs"])), "default", "empty"],
    ["the checkout's .logs, empty: legacy (legacy-dir)", decide(at([]), {}, true), "legacy", "legacy-dir"],
    ["budgets.preset default wins over a dir full of state", decide(at(["settings.json", "terminals.json"], ["transcripts"]),
      { budgets: { preset: "default" } }, true), "default", "stored"],
    ["budgets.preset legacy wins in an empty dir", decide(at([]), { budgets: { preset: "legacy" } }), "legacy", "stored"],
    ["an invalid budgets.preset falls through (settings.json: legacy)", decide(at(["settings.json"]), { budgets: { preset: "huge" } }),
      "legacy", "settings"],
    ["a budgets that is no object falls through", decide(at([]), { budgets: "default" }), "default", "empty"],
    ["settings.json its load found, in a dir that cannot be listed (settingsExists): legacy (settings)",
      resolveBudgetPreset({ settingsExists: true, listing: at([]) }), "legacy", "settings"],
    ["a state dir that exists but cannot be listed: legacy (state), never a new install",
      decide({ names: [], nonEmptyDirs: [], unreadable: true }), "legacy", "state"],
  ];
  for (const [label, out, preset, rule] of table) {
    check(`budget preset: ${label}`, out.preset === preset && out.rule === rule, JSON.stringify(out));
  }
  check("budget preset: every rule it answers is a BUDGET_RULES name",
    table.every(([, out]) => BUDGET_RULES.includes(out.rule)) && same(BUDGET_RULES, ["stored", "settings", "state", "legacy-dir", "empty"]));
  const listed = fresh(root, "budget-listing");
  fs.mkdirSync(path.join(listed, "transcripts"));
  fs.mkdirSync(path.join(listed, "ptyhost"));
  fs.writeFileSync(path.join(listed, "ptyhost", "x.pid.json"), "{}");
  fs.writeFileSync(path.join(listed, "terminals"), "a file, not a dir");
  const readdir = (dir) => fs.readdirSync(dir);
  const listing = stateDirListing(listed, { readdir });
  check("stateDirListing: names the entries and only the state dirs that hold one (a missing dir lists as empty)",
    same([...listing.names].sort(), ["ptyhost", "terminals", "transcripts"]) && same(listing.nonEmptyDirs, ["ptyhost"]) &&
      same(stateDirListing(path.join(root, "budget-missing"), { readdir }), { names: [], nonEmptyDirs: [] }), JSON.stringify(listing));
  const failing = (code, failDir) => (dir) => {
    if (dir === failDir) throw Object.assign(new Error(`${code}: refused`), code ? { code } : {});
    return dir === "/fx" ? ["transcripts", "ptyhost"] : [];
  };
  check("stateDirListing: a dir readdir refuses (EACCES, or an error with no code) is unreadable; ENOENT is not",
    same(stateDirListing("/fx", { readdir: failing("EACCES", "/fx") }), { names: [], nonEmptyDirs: [], unreadable: true }) &&
      same(stateDirListing("/fx", { readdir: failing(undefined, "/fx") }), { names: [], nonEmptyDirs: [], unreadable: true }) &&
      same(stateDirListing("/fx", { readdir: failing("ENOENT", "/fx") }), { names: [], nonEmptyDirs: [] }));
  check("stateDirListing: a transcripts/ readdir refuses counts as non-empty; an empty ptyhost/ does not",
    same(stateDirListing("/fx", { readdir: failing("EPERM", path.join("/fx", "transcripts")) }),
      { names: ["transcripts", "ptyhost"], nonEmptyDirs: ["transcripts"] }));

  // A creation records the preset and leaves a legacyDefault row out.
  const legacy = { preset: "legacy", rule: "state" };
  const firstRun = computeCreation({ schema: SCHEMA, resolved: resolveConfig({ schema: SCHEMA, mode: "primary" }), configured: () => false,
    adopt: false, nowIso: NOW.toISOString(), budgets: legacy });
  check("computeCreation with budgets: budgets {preset, rule, at} beside the rows; without, none",
    same(firstRun.budgets, { preset: "legacy", rule: "state", at: NOW.toISOString() }) &&
      !Object.hasOwn(computeCreation({ schema: SCHEMA, resolved: resolveConfig({ schema: SCHEMA, mode: "primary" }), configured: () => false,
        adopt: false, nowIso: NOW.toISOString() }), "budgets"), JSON.stringify(firstRun.budgets));
  const budgetRow = { key: "fx.budget", env: "SCRIPTORIUM_FX_BUDGET", aliases: ["REPORT_VIEWER_FX_BUDGET"], type: "bytes", default: 10,
    legacyDefault: 30, min: 1, zeroMeans: "default", scope: "tuning", sources: ["process", "file", "settings"], doc: "a budget" };
  const plainRow = { ...budgetRow, key: "fx.plain", env: "SCRIPTORIUM_FX_PLAIN", aliases: ["REPORT_VIEWER_FX_PLAIN"] };
  delete plainRow.legacyDefault;
  const fxSchema = [budgetRow, plainRow];
  const fxCreation = computeCreation({ schema: fxSchema, resolved: resolveConfig({ schema: fxSchema, mode: "primary", preset: "legacy" }),
    configured: () => false, adopt: true, nowIso: NOW.toISOString(), budgets: legacy });
  check("computeCreation: a settings row with a legacyDefault is never written (it follows the preset), the plain row is",
    !Object.hasOwn(fxCreation.fx ?? {}, "budget") && fxCreation.fx?.plain === 10, JSON.stringify(fxCreation.fx));

  const storeOver = (dir, budgets, extra = {}) => build({ dir, budgets: budgets ? () => budgets : null, ...extra });
  // commitBoot creates the file with budgets.
  const createdDir = fresh(root, "budget-created");
  const created = storeOver(createdDir, { preset: "default", rule: "empty" });
  created.store.commitBoot({ log: captureLog().log });
  check("commitBoot's creation carries budgets {preset, rule, at}",
    same(readDoc(created.file).budgets, { preset: "default", rule: "empty", at: NOW.toISOString() }), JSON.stringify(readDoc(created.file)));

  // An existing file without budgets records it; unknown keys survive.
  const UNKNOWN = { nested: { list: [1, "two", { three: null }], flag: true }, note: "kept as written" };
  const recordDir = fresh(root, "budget-record");
  const recordFile = path.join(recordDir, "settings.json");
  fs.writeFileSync(recordFile, JSON.stringify({ version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: NOW.toISOString() },
    features: { tasks: true }, zzFuture: UNKNOWN, budgets: { enforceArmedAt: null, preset: "bogus" } }), { mode: 0o600 });
  const record = storeOver(recordDir, { preset: "legacy", rule: "settings" });
  const recordLog = captureLog();
  record.store.commitBoot({ log: recordLog.log });
  const recorded = readDoc(recordFile);
  check("commitBoot: an existing file without a valid budgets.preset records this boot's (other budgets fields kept), at 0600",
    same(recorded.budgets, { enforceArmedAt: null, preset: "legacy", rule: "settings", at: NOW.toISOString() }) &&
      recorded.features?.tasks === true && modeOf(recordFile) === 0o600 && leftovers(recordDir).length === 0,
    JSON.stringify(recorded.budgets));
  check("commitBoot: the record is logged (names only)", recordLog.lines.includes("[settings] recorded budgets preset=legacy rule=settings"),
    recordLog.lines.join(" | "));
  check("an unknown top-level key survives load and save byte-for-byte",
    JSON.stringify(recorded.zzFuture) === JSON.stringify(UNKNOWN) && Object.keys(recorded).includes("zzFuture"));
  record.store.patch({ "features.tasks": false });
  record.store.flush();
  const patched = readDoc(recordFile);
  check("... and through a later patch's save, with budgets kept",
    patched.features?.tasks === false && JSON.stringify(patched.zzFuture) === JSON.stringify(UNKNOWN) && patched.budgets?.preset === "legacy",
    JSON.stringify(patched));

  // Another writer stores a preset after this boot's load (scripts/settings.mjs
  // set while server.js is still importing): theirs stands, and their keys.
  const raceDir = fresh(root, "budget-race");
  const raceFile = path.join(raceDir, "settings.json");
  const raceBase = { version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: NOW.toISOString() }, features: { tasks: true } };
  fs.writeFileSync(raceFile, JSON.stringify(raceBase), { mode: 0o600 });
  const race = storeOver(raceDir, { preset: "legacy", rule: "settings" });
  race.store.bootLayer();
  const theirs = { ...raceBase, budgets: { preset: "default", rule: "set", at: "2026-01-02T03:04:05.000Z" }, zzTheirs: 1 };
  fs.writeFileSync(`${raceFile}.theirs`, JSON.stringify(theirs), { mode: 0o600 });
  fs.renameSync(`${raceFile}.theirs`, raceFile);
  const raceLog = captureLog();
  race.store.commitBoot({ log: raceLog.log });
  const raced = readDoc(raceFile);
  check("commitBoot: a budgets.preset another writer stored after the load stands (no record over it), their other keys too",
    same(raced.budgets, theirs.budgets) && raced.zzTheirs === 1 && raced.features?.tasks === true, JSON.stringify(raced));
  check("... and the log says theirs was kept, not recorded",
    raceLog.lines.includes("[settings] budgets preset=default was stored meanwhile; kept (this boot runs legacy)") &&
      !raceLog.lines.some((line) => line.startsWith("[settings] recorded budgets")), raceLog.lines.join(" | "));

  // A file with a valid preset, or a newer one, is never written.
  const keptDir = fresh(root, "budget-kept");
  const keptFile = path.join(keptDir, "settings.json");
  fs.writeFileSync(keptFile, JSON.stringify({ version: 1, migratedFrom: "first-run", onboarding: { completedAt: null },
    budgets: { preset: "default" } }));
  const keptPrint = fingerprint(keptFile);
  storeOver(keptDir, { preset: "default", rule: "stored" }).store.commitBoot({ log: captureLog().log });
  check("commitBoot: a file whose budgets.preset is valid is never written", fingerprint(keptFile) === keptPrint);
  const newerDir = fresh(root, "budget-newer");
  const newerFile = path.join(newerDir, "settings.json");
  fs.writeFileSync(newerFile, JSON.stringify({ version: stateFileRow("settings").version + 1, migratedFrom: "first-run" }));
  const newerPrint = fingerprint(newerFile);
  storeOver(newerDir, { preset: "legacy", rule: "settings" }).store.commitBoot({ log: captureLog().log, reporter: captureReporter().reporter });
  check("commitBoot: a newer file is never written to record budgets", fingerprint(newerFile) === newerPrint);
  const noneDir = fresh(root, "budget-no-getter");
  const noneFile = path.join(noneDir, "settings.json");
  fs.writeFileSync(noneFile, JSON.stringify({ version: 1, migratedFrom: "first-run", onboarding: { completedAt: null } }));
  const nonePrint = fingerprint(noneFile);
  storeOver(noneDir, null).store.commitBoot({ log: captureLog().log });
  check("a store built without budgets() records nothing", fingerprint(noneFile) === nonePrint);

  // rows(): a legacyDefault row's default under the preset.
  const rowsDir = fresh(root, "budget-rows");
  const rowsOf = (preset) => storeOver(rowsDir, { preset, rule: "stored" }, {
    schema: fxSchema, resolveWith: (settings) => resolveConfig({ settings, schema: fxSchema, mode: "primary", preset }),
  }).store.rows();
  const legacyRows = rowsOf("legacy");
  const defaultRows = rowsOf("default");
  check("rows(): a legacyDefault row's default (and value) follow the preset; a plain row's does not",
    legacyRows[0].default === 30 && legacyRows[0].value === 30 && defaultRows[0].default === 10 && defaultRows[0].value === 10 &&
      legacyRows[1].default === 10 && defaultRows[1].default === 10, JSON.stringify([legacyRows, defaultRows]));
}

// armBudgetEnforce (retention's Apply now, 5.14): the consent stamp, saved
// through the patched-keys path.
function armCases(root) {
  const ARMED_AT = "2026-10-29T09:30:00.000Z";
  const STORED = { preset: "default", rule: "set", at: "2026-01-02T03:04:05.000Z" };
  const UNKNOWN = { note: "kept as written", list: [1, "two"] };
  const okBase = { version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: NOW.toISOString() },
    features: { tasks: true }, budgets: STORED, zzFuture: UNKNOWN };
  const seed = (name, data) => {
    const dir = fresh(root, name);
    const file = path.join(dir, "settings.json");
    if (data) fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    const built = build({ dir, budgets: () => ({ preset: "default", rule: "stored" }) });
    return { dir, file, ...built };
  };

  const ok = seed("arm-ok", okBase);
  ok.store.commitBoot({ log: captureLog().log });
  const beforePrint = fingerprint(ok.file);
  check("armBudgetEnforce: commitBoot leaves a file with a valid preset untouched (the baseline)",
    same(readDoc(ok.file).budgets, STORED));
  const armed = ok.store.armBudgetEnforce(ARMED_AT);
  check("armBudgetEnforce: an ok file answers true and holds the stamp in memory at once",
    armed === true && ok.store.current()?.budgets?.enforceArmedAt === ARMED_AT, JSON.stringify(ok.store.current()?.budgets));
  const flushed = ok.store.flush();
  const written = readDoc(ok.file);
  check("armBudgetEnforce: the save writes budgets.enforceArmedAt beside preset, rule and at; other and unknown keys kept; 0600, no temp",
    flushed.ok && fingerprint(ok.file) !== beforePrint && same(written.budgets, { ...STORED, enforceArmedAt: ARMED_AT }) &&
      written.features?.tasks === true && JSON.stringify(written.zzFuture) === JSON.stringify(UNKNOWN) &&
      modeOf(ok.file) === 0o600 && leftovers(ok.dir).length === 0, JSON.stringify(written));
  const armedPrint = fingerprint(ok.file);
  const again = ok.store.armBudgetEnforce("2026-10-30T00:00:00.000Z");
  ok.store.flush();
  check("armBudgetEnforce: already armed answers true, keeps the first stamp and writes nothing",
    again === true && fingerprint(ok.file) === armedPrint && readDoc(ok.file).budgets?.enforceArmedAt === ARMED_AT);

  const newer = seed("arm-newer", { ...okBase, version: stateFileRow("settings").version + 1 });
  newer.store.commitBoot({ log: captureLog().log, reporter: captureReporter().reporter });
  const newerPrint = fingerprint(newer.file);
  const newerArmed = newer.store.armBudgetEnforce(ARMED_AT);
  newer.store.flush();
  check("armBudgetEnforce: a newer file answers false and is never written",
    newerArmed === false && fingerprint(newer.file) === newerPrint && leftovers(newer.dir).length === 0);

  const missing = seed("arm-missing", null);
  check("armBudgetEnforce: no settings document (nothing loaded or created) answers false and writes nothing",
    missing.store.armBudgetEnforce(ARMED_AT) === false && missing.store.flush() && !fs.existsSync(missing.file));

  // Another writer (an offline settings.mjs set) changes the file after this
  // store loaded it: theirs stands, with only enforceArmedAt on top.
  const race = seed("arm-race", okBase);
  race.store.commitBoot({ log: captureLog().log });
  const theirs = { ...okBase, features: { tasks: false }, budgets: { ...STORED, rule: "theirs" }, zzTheirs: 1 };
  fs.writeFileSync(`${race.file}.theirs`, JSON.stringify(theirs), { mode: 0o600 });
  fs.renameSync(`${race.file}.theirs`, race.file);
  check("armBudgetEnforce: armed after an offline edit", race.store.armBudgetEnforce(ARMED_AT) === true);
  race.store.flush();
  const merged = readDoc(race.file);
  check("armBudgetEnforce: the save merges: the other writer's keys and budgets fields stand, enforceArmedAt added, logged",
    same(merged.budgets, { ...theirs.budgets, enforceArmedAt: ARMED_AT }) && merged.features?.tasks === false && merged.zzTheirs === 1 &&
      race.lines.includes("[settings] settings.json changed on disk; merged"), JSON.stringify(merged));
}

// config.js in a child: the preset it resolves per state dir, the tail it
// gives, an env line beating the preset, and commitBoot's record.
function budgetChildCases(root) {
  const configUrl = pathToFileURL(path.join(ROOT_DIR, "config.js")).href;
  const emptyEnv = path.join(root, "budget-child-empty.env");
  fs.writeFileSync(emptyEnv, "");
  const script = [
    `const c = await import(${JSON.stringify(configUrl)});`,
    "const fs = await import(\"node:fs\");",
    "const list = () => { try { return fs.existsSync(c.STATE_DIR) ? fs.readdirSync(c.STATE_DIR).sort() : null; } catch (e) { return e.code; } };",
    "const out = { budgets: c.BUDGETS, tail: c.TRANSCRIPT_TAIL_BYTES, frozen: Object.isFrozen(c.BUDGETS), atLoad: list() };",
    "fs.mkdirSync(c.STATE_DIR, { recursive: true });",
    "c.SETTINGS.commitBoot({ log: { log() {}, warn() {} } });",
    "out.stored = JSON.parse(fs.readFileSync(c.STATE_DIR + \"/settings.json\", \"utf8\")).budgets ?? null;",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n");
  const run = (stateDir, env = {}) => {
    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      encoding: "utf8",
      env: { PATH: process.env.PATH || "", HOME: path.join(root, "budget-child-home"), SCRIPTORIUM_ENV_FILES: emptyEnv,
        SCRIPTORIUM_STATE_DIR: stateDir, SCRIPTORIUM_MODE: "probe", ...env },
    });
    try {
      return JSON.parse(child.stdout);
    } catch {
      return { error: (child.stderr || child.stdout || "").slice(0, 400) };
    }
  };
  const MiB = 1024 * 1024;
  const missing = run(path.join(root, "budget-child-missing"));
  check("child: a missing state dir is default (empty): a 10 MiB tail, nothing created at load, the creation records it",
    !missing.error && same(missing.budgets, { preset: "default", rule: "empty" }) && missing.tail === 10 * MiB && missing.frozen &&
      missing.atLoad === null && same(missing.stored, { preset: "default", rule: "empty", at: missing.stored?.at }) &&
      typeof missing.stored?.at === "string", missing.error || JSON.stringify(missing));
  const termsDir = fresh(root, "budget-child-terminals");
  fs.writeFileSync(path.join(termsDir, "terminals.json"), "[]");
  const terms = run(termsDir);
  check("child: terminals.json and no settings.json is legacy (state): a 30 MiB tail; the first-run creation records legacy",
    !terms.error && same(terms.budgets, { preset: "legacy", rule: "state" }) && terms.tail === 30 * MiB &&
      same(terms.atLoad, ["terminals.json"]) && terms.stored?.preset === "legacy" && terms.stored?.rule === "state",
    terms.error || JSON.stringify(terms));
  const ownerDir = fresh(root, "budget-child-settings");
  const ownerFile = path.join(ownerDir, "settings.json");
  fs.writeFileSync(ownerFile, JSON.stringify({ version: 1, migratedFrom: "adopt-current", onboarding: { completedAt: NOW.toISOString() } }));
  const owner = run(ownerDir);
  check("child: settings.json without budgets (an install from Phases 2-4) is legacy (settings), 30 MiB, and commitBoot records it",
    !owner.error && same(owner.budgets, { preset: "legacy", rule: "settings" }) && owner.tail === 30 * MiB &&
      same(owner.atLoad, ["settings.json"]) && owner.stored?.preset === "legacy" && owner.stored?.rule === "settings",
    owner.error || JSON.stringify(owner));
  const again = run(ownerDir);
  check("child: the next boot reads the stored preset (stored) and writes nothing",
    !again.error && same(again.budgets, { preset: "legacy", rule: "stored" }) && again.tail === 30 * MiB &&
      same(again.stored, owner.stored), again.error || JSON.stringify(again));
  const envDir = fresh(root, "budget-child-env");
  fs.writeFileSync(path.join(envDir, "settings.json"), JSON.stringify({ version: 1, migratedFrom: "first-run", onboarding: { completedAt: null } }));
  const pinned = run(envDir, { SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES: String(2 * MiB) });
  check("child: an env line beats the preset (legacy, the env's 2 MiB)",
    !pinned.error && pinned.budgets?.preset === "legacy" && pinned.tail === 2 * MiB, pinned.error || JSON.stringify(pinned));
  const storedDefault = fresh(root, "budget-child-stored-default");
  fs.writeFileSync(path.join(storedDefault, "settings.json"), JSON.stringify({ version: 1, migratedFrom: "adopt-current",
    onboarding: { completedAt: NOW.toISOString() }, budgets: { preset: "default", rule: "set" } }));
  fs.writeFileSync(path.join(storedDefault, "terminals.json"), "[]");
  const chosen = run(storedDefault);
  check("child: a stored budgets.preset default (Use new defaults) wins over the state dir's files: 10 MiB",
    !chosen.error && same(chosen.budgets, { preset: "default", rule: "stored" }) && chosen.tail === 10 * MiB &&
      same(chosen.stored, { preset: "default", rule: "set" }), chosen.error || JSON.stringify(chosen));
  // A state dir it may search but not list (0300): settings.json still loads by
  // name, so the install stays legacy rather than reading as an empty dir.
  if (process.getuid?.() === 0) {
    console.log("  (running as root: the unlistable state dir case is skipped)");
  } else {
    const hidden = fresh(root, "budget-child-unlistable");
    fs.writeFileSync(path.join(hidden, "settings.json"), JSON.stringify({ version: 1, migratedFrom: "adopt-current",
      onboarding: { completedAt: NOW.toISOString() } }));
    fs.chmodSync(hidden, 0o300);
    let unlisted;
    try {
      unlisted = run(hidden);
    } finally {
      fs.chmodSync(hidden, 0o700);
    }
    check("child: a state dir that cannot be listed but holds settings.json is legacy (settings, from its load), 30 MiB, recorded so",
      !unlisted.error && unlisted.atLoad === "EACCES" && same(unlisted.budgets, { preset: "legacy", rule: "settings" }) &&
        unlisted.tail === 30 * MiB && unlisted.stored?.preset === "legacy", unlisted.error || JSON.stringify(unlisted));
  }
}

async function main() {
  const root = fs.realpathSync(tmpDir("settings-store", { reap: true }));
  try {
    mappingCases();
    sleepInhibitorCases();
    creationCases();
    rawRuleCases();
    lifecycleCases(root);
    corruptCases(root);
    newerCases(root);
    patchCases(root);
    onboardingCases(root);
    mergeCases(root);
    pathCases(root);
    await saveCases(root);
    reporterCases();
    childCases(root);
    budgetCases(root);
    armCases(root);
    budgetChildCases(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  finish("probe-settings-store");
}

await main();
