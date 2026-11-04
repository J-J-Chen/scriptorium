// Unit probe for config/secrets.js (phase 2 increments 2.6a, 2.6b), the
// SecretStore. The layers: suppressed > process > file > store, the file layer
// on the primary only (the credential rows' fileModes), the canonical spelling
// before an alias within a layer, a blank env value that skips the other env
// layer but not the store, values returned as written. suppress (over the env
// and the store, its reason in status(), lifted by a set and not by an unset;
// unknown keys throw). The credentialEnv view (env-named getters, alias
// getters undefined, names-only serialization, frozen). Construction that
// reads and writes nothing; probe-lib's seed keys equal store.keys. The
// writes (2.6b): set / setMany / unset (checkSet and checkUnset, 2.8:
// setMany's and unset's refusals with no lock and no write)
// read-modify-write at 0600 keeping every other entry and top-level field, an
// unset of nothing writing nothing, google.refreshToken's fields, the value
// rules (400 secrets-value), the 409 rule (credential-overridden naming the
// process env name or the env file's path; the same value or a blank is no
// conflict; setMany all or nothing), a newer file refused for the session
// (409 secrets-newer), a corrupt one never overwritten (500 secrets-corrupt)
// but a set after the quarantine writes a new file, a failed write leaving
// memory as it was, and the lock (a stale one replaced: dead pid, unparseable,
// ours, or alive but started after the lock was written (recycled), 10 s old;
// a held one, a live pid started before it included, 503 secrets-locked after
// lockWaitMs; a non-file lock refused; breaking one only under the
// `<lock>.break` guard (a held guard stops it, a 2 s old one is removed, a
// lock taken since it was judged stale is left alone; six processes breaking
// one leftover: exactly one replaces it); every rename onto secrets.json made
// while this process holds the lock; two writer processes that really
// interleave lose no update; no lock, guard or temp file left).
// importPending(): the import's keys before commitBoot, [] after it, on a
// refused dir or with nothing to import. commitBoot: the one-time import (the
// file layer's values and gmail-oauth.json's token only, never the process
// env's; 0600; the fyi secrets-imported card; both sources untouched), under
// the lock and only while the file is still missing (a CLI set since the load
// is kept; a held lock skips it), its refusals (not the primary; a state dir under a
// refuseImportUnder root in its lexical or real form, the OS temp dir by
// default; inside a linked worktree; a .gate-state segment; a
// secrets.json.corrupt-* beside it), a file value the launched env blanks
// left out, the relay pair's card exception, status().fileMatch, a suppress
// over a stored value, no server module reading a credential from
// process.env, {version: 1, secrets: {}} when there is nothing to import, a
// corrupt file quarantined with a restore card and no import, a newer file
// served and never written, invalid entries ignored, a failed write or a
// throwing reporter not fatal, and idempotence. No status(), sources line, log
// line, error, problem or card ever carries a credential value. Last,
// config.js in a child process: no credential name left in process.env or
// inherited by a grandchild, readRow() blind to credential rows, the file
// layer refused off the primary, nothing written at load, no setRuntime. Pure:
// temp dirs and child processes only, no server boot. In probe-unit.sh.
// Disconnect (2.7): disconnectPlan's keys per integration (google's client
// only with forgetClient) and its overridden list (a process or file value,
// never a blank or an unknown id); scrubCopies rewriting at 0600, under the
// lock, only the corrupt and backup copies of secrets.json holding a key,
// everything else in them kept, and listing (never following or rewriting) a
// symlink, an unparsable copy or a non-directory `backups`.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import util from "node:util";
import { parseEnvText } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import {
  createSecretStore, credentialRows, credentialSpellings, DISCONNECT_KEYS, disconnectPlan, importRefusal, STORE_ONLY_KEYS,
} from "../config/secrets.js";
import { createStateProblemReporter, stateProblemCard } from "../state-files.js";
import { PROBE_SECRET_KEYS, check, finish, tmpDir } from "./probe-lib.mjs";
import { ROOT as SOURCE_ROOT, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Every fake credential carries MARK, so a value reaching a log line, a
// problem, a card, status() or the sources line is unambiguous.
const MARK = "sntl7q";
const fake = (prefix, what) => `${prefix}fake-${MARK}-${what}`;
const PROC_SLACK = fake("xoxp-", "process");
const FILE_SLACK = fake("xoxp-", "file");
const STORE_SLACK = fake("xoxp-", "store");
const CONNECT_A = fake("xoxp-", "connect-a");
const CONNECT_B = fake("xoxp-", "connect-b");
const PROC_APP = fake("xapp-", "process");
const FILE_APP = fake("xapp-", "file");
const PROC_LINEAR = fake("lin_api_", "process");
const FILE_LINEAR = fake("lin_api_", "file");
const STORE_LINEAR = fake("lin_api_", "store");
const STORE_ANTHROPIC = fake("sk-ant-admin-", "store");
const FILE_CLIENT_ID = fake("", "client.apps.example.test");
const FILE_CLIENT_SECRET = fake("GOCSPX-", "client-secret");
const REFRESH = fake("1//", "refresh");
const GMAIL_EMAIL = "owner@example.test";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const NOW = new Date("2026-10-29T08:00:00.000Z");
const STORED_AT = "2026-10-01T00:00:00.000Z";

const ROWS = credentialRows(SCHEMA);
const KEYS = [...ROWS.map((row) => row.key), ...STORE_ONLY_KEYS];
const NAMES = credentialSpellings(SCHEMA);
const STATUS_FIELDS = ["key", "source", "stored", "setAt", "storedSource", "suppressed", "reason", "fileMatch"];

const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const modeOf = (file) => fs.statSync(file).mode & 0o777;
const listing = (dir) => fs.readdirSync(dir).sort().join(",");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const siblings = (file, infix) =>
  fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${path.basename(file)}${infix}`));
const entry = (value, source = "cli") => ({ value, setAt: STORED_AT, source });

// Every string the stores logged, reported or rendered: the final check scans
// it for MARK.
const seen = [];

function captureLog() {
  const lines = [];
  const push = (...args) => {
    const line = args.map(String).join(" ");
    lines.push(line);
    seen.push(line);
  };
  return { lines, log: { log: push, info: push, warn: push, error: push } };
}

function captureReporter() {
  const problems = [];
  const onProblem = (problem) => {
    problems.push(problem);
    seen.push(JSON.stringify(problem), JSON.stringify(stateProblemCard(problem)));
  };
  return { problems, reporter: { onProblem } };
}

function observe(store) {
  seen.push(JSON.stringify(store.status()), store.sourcesLine());
}

function throws(fn) {
  return caught(fn) !== null;
}

// The error fn threw (its message joins the leak scan), or null.
function caught(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    seen.push(String(error?.message));
    return error ?? new Error("threw a non-error");
  }
}

const isError = (error, code, status) => error?.code === code && error?.status === status;
// A lock, lock-break guard or temp file the store left in `dir`.
const leftovers = (dir) => fs.readdirSync(dir).filter((name) => /\.(?:lock|break|tmp)$/.test(name));
const readDoc = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fingerprint = (file) => {
  const stat = fs.statSync(file);
  return `${sha(file)}:${stat.mtimeMs}:${stat.ino}`;
};

// A pid that has exited (a finished child's).
function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

// A live pid that is not this process, for a fresh lock another writer holds:
// the parent's, or pid 1's when the parent is outside this pid namespace
// (`docker exec` starts the probe with ppid 0, which no lock can name).
const otherLivePid = process.ppid > 0 ? process.ppid : 1;

// A secrets.json.lock beside `file`, `ageMs` old, holding `raw` or {pid, at}.
function plantLock(file, { pid = null, ageMs = 0, raw = null } = {}) {
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, raw ?? JSON.stringify({ pid, at: new Date(Date.now() - ageMs).toISOString() }), { mode: 0o600 });
  const at = (Date.now() - ageMs) / 1000;
  fs.utimesSync(lock, at, at);
  return lock;
}

function fresh(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeSecrets(dir, doc) {
  fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify(doc), { mode: 0o600 });
}

// A store over `dir`: primary, no import refusal root and a fixed clock unless
// `opts` says otherwise (an explicit undefined reaches the factory's default).
function build({ dir, ...opts }) {
  const { lines, log } = captureLog();
  const file = path.join(dir, "secrets.json");
  const store = createSecretStore({
    file,
    schema: SCHEMA,
    mode: "primary",
    stateDir: dir,
    refuseImportUnder: [],
    now: () => NOW,
    log,
    ...opts,
  });
  return { store, lines, file };
}

function shapeCases() {
  check("the store serves the 9 credential rows in schema order, then google.refreshToken (11 env spellings)",
    ROWS.length === 9 && KEYS.at(-1) === "google.refreshToken" && NAMES.length === 11, `${ROWS.length} rows, ${NAMES.length} names`);
  check("every credential row reads the file layer on the primary only (fileModes)",
    ROWS.every((row) => same(row.fileModes, ["primary"])));
  // Readers go through SECRETS: no server module but config.js and config/**
  // names a credential spelling on process.env (it is deleted there at load).
  const spelled = new RegExp(String.raw`process\.env\s*(?:\.\s*|\[\s*["'\x60])(${NAMES.join("|")})\b`);
  const readers = listFiles(SERVER_GLOBS)
    .filter((file) => file !== "config.js" && !file.startsWith("config/"))
    .filter((file) => spelled.test(fs.readFileSync(path.join(SOURCE_ROOT, file), "utf8")));
  check("no server module (SERVER_GLOBS) but config.js and config/** reads a credential spelling from process.env (process.env.X or process.env[\"X\"])",
    readers.length === 0 && spelled.test('process.env["LINEAR_API_KEY"]') && spelled.test("process.env.SLACK_API_TOKEN"),
    readers.join(", "));
}

function layerCases(root) {
  // --- precedence: suppressed > process > file > store ---------------------------
  {
    const dir = fresh(root, "layers");
    writeSecrets(dir, {
      version: 1,
      secrets: {
        "slack.userToken": entry(STORE_SLACK),
        "linear.apiKey": entry(STORE_LINEAR),
        "anthropic.adminKey": entry(STORE_ANTHROPIC),
      },
    });
    const { store } = build({
      dir,
      processEnv: { SLACK_API_TOKEN: PROC_SLACK },
      fileEnv: { SLACK_API_TOKEN: FILE_SLACK, LINEAR_API_KEY: FILE_LINEAR },
    });
    check("store.keys: the credential rows in schema order, then google.refreshToken", same(store.keys, KEYS));
    // probe-lib's `secrets` seed mirrors the keys (it cannot import config.js),
    // and refuses any other: a key added here must join it.
    check("probe-lib's PROBE_SECRET_KEYS are store.keys, in order", same(PROBE_SECRET_KEYS, store.keys),
      PROBE_SECRET_KEYS.join(","));
    check("precedence: the process env over the file and the store",
      store.get("slack.userToken") === PROC_SLACK && store.source("slack.userToken") === "process");
    check("precedence: the file (primary) over the store",
      store.get("linear.apiKey") === FILE_LINEAR && store.source("linear.apiKey") === "file");
    check("precedence: the store when no env layer answers",
      store.get("anthropic.adminKey") === STORE_ANTHROPIC && store.source("anthropic.adminKey") === "store");
    check("precedence: unset everywhere is none, undefined",
      store.get("google.clientId") === undefined && store.source("google.clientId") === "none");
    const row = store.status().find((s) => s.key === "slack.userToken");
    check("status(): one row per key, fields {key, source, stored, setAt, storedSource, suppressed, reason, fileMatch}, no value",
      store.status().length === KEYS.length && store.status().every((s) => same(Object.keys(s), STATUS_FIELDS)) &&
      same(row, { key: "slack.userToken", source: "process", stored: true, setAt: STORED_AT, storedSource: "cli", suppressed: false, reason: null, fileMatch: false }),
      JSON.stringify(row));
    const line = store.sourcesLine();
    check("sourcesLine(): `[secrets] sources <key>=<source> ...`, schema order, google.refreshToken last",
      line === `[secrets] sources ${KEYS.map((key) => `${key}=${store.source(key)}`).join(" ")}` &&
      line.includes("slack.userToken=process linear.apiKey=file") && line.endsWith(" google.refreshToken=none"), line);
    const before = sha(path.join(dir, "secrets.json"));
    const refused = caught(() => store.set("slack.userToken", CONNECT_A, { source: "connect" }));
    check("precedence: a set under a different process value is refused (409 credential-overridden), the process value still answers",
      isError(refused, "credential-overridden", 409) && refused.source === "process" && refused.name === "SLACK_API_TOKEN" &&
      refused.file === null && store.get("slack.userToken") === PROC_SLACK && sha(path.join(dir, "secrets.json")) === before,
      `${refused?.code} ${refused?.status}`);
    observe(store);
  }

  // --- the file layer counts on the primary only -----------------------------------
  {
    const fileEnv = Object.fromEntries(ROWS.map((row) => [row.env, fake("", `file-${row.key}`)]));
    for (const mode of ["dev", "probe", undefined]) {
      const { store } = build({ dir: fresh(root, `modes-${mode}`), mode, fileEnv });
      const answered = ROWS.filter((row) => store.source(row.key) !== "none" || store.get(row.key) !== undefined);
      check(`file layer: ignored for every credential row in mode ${mode}`, answered.length === 0,
        answered.map((row) => row.key).join(", "));
      observe(store);
    }
    const { store } = build({ dir: fresh(root, "modes-primary"), fileEnv });
    check("file layer: the primary reads every credential row from it",
      ROWS.every((row) => store.source(row.key) === "file" && store.get(row.key) === fileEnv[row.env]));
    observe(store);
  }

  // --- spellings, and values as written ------------------------------------------------
  {
    const both = build({
      dir: fresh(root, "spellings"),
      processEnv: { SLACK_API_KEY: fake("xoxp-", "alias"), SLACK_API_TOKEN: fake("xoxp-", "canonical") },
      fileEnv: { LINEAR_API_TOKEN: fake("lin_api_", "alias"), LINEAR_API_KEY: fake("lin_api_", "canonical") },
    }).store;
    check("spellings: SLACK_API_TOKEN before SLACK_API_KEY in the process layer",
      both.get("slack.userToken") === fake("xoxp-", "canonical"));
    check("spellings: LINEAR_API_KEY before LINEAR_API_TOKEN in the file layer",
      both.get("linear.apiKey") === fake("lin_api_", "canonical") && both.source("linear.apiKey") === "file");
    const alias = build({
      dir: fresh(root, "spellings-alias"),
      processEnv: { SLACK_API_KEY: fake("xoxp-", "alias") },
      fileEnv: { LINEAR_API_TOKEN: fake("lin_api_", "alias") },
    }).store;
    check("spellings: an alias alone answers (SLACK_API_KEY, LINEAR_API_TOKEN)",
      alias.get("slack.userToken") === fake("xoxp-", "alias") && alias.source("slack.userToken") === "process" &&
      alias.get("linear.apiKey") === fake("lin_api_", "alias") && alias.source("linear.apiKey") === "file");
    const across = build({
      dir: fresh(root, "spellings-across"),
      processEnv: { SLACK_API_KEY: fake("xoxp-", "alias") },
      fileEnv: { SLACK_API_TOKEN: fake("xoxp-", "canonical") },
    }).store;
    check("spellings: the process layer's alias beats the file layer's canonical spelling",
      across.get("slack.userToken") === fake("xoxp-", "alias") && across.source("slack.userToken") === "process");
    const padded = `  ${fake("xapp-", "padded")}\t `;
    const asWritten = build({ dir: fresh(root, "as-written"), processEnv: { SLACK_APP_TOKEN: padded } }).store;
    check("a value is returned exactly as written (not trimmed)", asWritten.get("slack.appToken") === padded);
    observe(both);
    observe(alias);
    observe(across);
    observe(asWritten);
  }

  // --- a blank env value -------------------------------------------------------------
  {
    const dir = fresh(root, "blank-stored");
    writeSecrets(dir, { version: 1, secrets: { "slack.userToken": entry(STORE_SLACK) } });
    for (const blank of ["", "  \t"]) {
      const { store } = build({ dir, processEnv: { SLACK_API_TOKEN: blank }, fileEnv: { SLACK_API_TOKEN: FILE_SLACK } });
      check(`blank ${JSON.stringify(blank)} in the process env: the file layer is skipped, the store answers`,
        store.get("slack.userToken") === STORE_SLACK && store.source("slack.userToken") === "store");
      observe(store);
    }
    const none = build({
      dir: fresh(root, "blank-empty"),
      processEnv: { SLACK_API_TOKEN: "" },
      fileEnv: { SLACK_API_TOKEN: FILE_SLACK },
    }).store;
    check("blank in the process env with nothing stored: suppressed, undefined",
      none.get("slack.userToken") === undefined && none.source("slack.userToken") === "suppressed");
    const sameLayer = build({
      dir: fresh(root, "blank-alias"),
      processEnv: { SLACK_API_TOKEN: "", SLACK_API_KEY: fake("xoxp-", "alias") },
    }).store;
    check("a blank canonical spelling decides over an alias set in the same layer",
      sameLayer.get("slack.userToken") === undefined && sameLayer.source("slack.userToken") === "suppressed");
    const fileBlank = build({ dir: fresh(root, "blank-file"), fileEnv: { LINEAR_API_KEY: " " } }).store;
    check("a blank in the file layer (primary) is suppressed too",
      fileBlank.get("linear.apiKey") === undefined && fileBlank.source("linear.apiKey") === "suppressed");
    observe(none);
    observe(sameLayer);
    observe(fileBlank);
  }
}

function suppressCases(root) {
  const { store } = build({
    dir: fresh(root, "suppress"),
    processEnv: { SLACK_API_TOKEN: PROC_SLACK, SLACK_APP_TOKEN: PROC_APP },
  });
  const reason = "live Slack is off on this instance";
  store.suppress(["slack.userToken", "slack.appToken"], reason);
  check("suppress: beats the process value",
    store.get("slack.userToken") === undefined && store.source("slack.userToken") === "suppressed" &&
    store.get("slack.appToken") === undefined && store.source("slack.appToken") === "suppressed");
  const suppressed = store.status().find((s) => s.key === "slack.userToken");
  check("suppress: status() carries the suppress reason", suppressed.suppressed === true && suppressed.reason === reason);
  const over = store.overriddenBy("slack.userToken", CONNECT_A);
  check("suppress: overriddenBy ignores it (the process value still conflicts with a different one)",
    over?.source === "process" && over?.name === "SLACK_API_TOKEN");
  check("suppress: set, setMany, unset, overriddenBy, suppress, get, source and meta throw on an unknown key (an env name is not a key)",
    throws(() => store.set("slack.nope", CONNECT_A, { source: "connect" })) &&
    throws(() => store.setMany([{ key: "SLACK_API_TOKEN", value: CONNECT_A }], { source: "connect" })) &&
    throws(() => store.unset(["slack.nope"])) && throws(() => store.checkUnset(["slack.nope"])) && throws(() => store.overriddenBy("slack.nope", CONNECT_A)) &&
    throws(() => store.suppress(["slack.nope"])) && throws(() => store.get("slack.nope")) &&
    throws(() => store.source("SLACK_API_TOKEN")) && throws(() => store.meta("slack.nope")));
  check("suppress: no setRuntime (2.6b: Connect writes the store)", store.setRuntime === undefined);
  observe(store);

  // The live-Slack wall and onUnsafeUrl must hide a token served from
  // secrets.json too, not only an env one; a Connect (set) after onUnsafeUrl
  // applies at once, an unset leaves the suppress.
  const storedDir = fresh(root, "suppress-stored");
  writeSecrets(storedDir, { version: 1, secrets: { "slack.userToken": entry(STORE_SLACK), "slack.appToken": entry(fake("xapp-", "store")) } });
  const fromStore = build({ dir: storedDir }).store;
  check("suppress: before it the stored Slack pair is served (source store)",
    fromStore.get("slack.userToken") === STORE_SLACK && fromStore.source("slack.appToken") === "store");
  fromStore.suppress(["slack.userToken", "slack.appToken"], reason);
  const hidden = fromStore.status().find((s) => s.key === "slack.userToken");
  check("suppress: hides a stored credential (get undefined, source suppressed, the view too)",
    fromStore.get("slack.userToken") === undefined && fromStore.source("slack.userToken") === "suppressed" &&
    fromStore.get("slack.appToken") === undefined && fromStore.view().SLACK_API_TOKEN === undefined &&
    fromStore.view().SLACK_APP_TOKEN === undefined);
  check("suppress: status() of a suppressed stored key is stored and suppressed, with the reason",
    hidden.stored === true && hidden.suppressed === true && hidden.reason === reason && hidden.source === "suppressed");
  fromStore.set("slack.userToken", CONNECT_A, { source: "connect" });
  const lifted = fromStore.status().find((s) => s.key === "slack.userToken");
  check("suppress: a set() lifts it and serves the new stored value at once; the other key stays suppressed",
    fromStore.get("slack.userToken") === CONNECT_A && fromStore.source("slack.userToken") === "store" &&
    lifted.suppressed === false && lifted.reason === null && fromStore.source("slack.appToken") === "suppressed");
  const removed = fromStore.unset(["slack.appToken"]);
  const still = fromStore.status().find((s) => s.key === "slack.appToken");
  check("suppress: an unset() does not lift it (removed from the store, still suppressed with its reason)",
    same(removed, { removed: ["slack.appToken"] }) && still.stored === false && still.suppressed === true &&
    still.reason === reason && fromStore.source("slack.appToken") === "suppressed");
  observe(fromStore);
}

function viewCases(root) {
  const processEnv = Object.fromEntries(ROWS.map((row) => [row.env, fake("", `view-${row.key}`)]));
  processEnv.SLACK_API_KEY = fake("xoxp-", "view-alias");
  processEnv.LINEAR_API_TOKEN = fake("lin_api_", "view-alias");
  const { store } = build({ dir: fresh(root, "view"), processEnv });
  const view = store.view();
  check("view: each canonical env name's getter is get() of its row",
    ROWS.every((row) => view[row.env] === store.get(row.key) && view[row.env] === processEnv[row.env]));
  check("view: SLACK_API_TOKEN is slack.userToken, LINEAR_API_KEY linear.apiKey, GMAIL_OAUTH_CLIENT_ID google.clientId",
    view.SLACK_API_TOKEN === processEnv.SLACK_API_TOKEN && view.LINEAR_API_KEY === processEnv.LINEAR_API_KEY &&
    view.GMAIL_OAUTH_CLIENT_ID === processEnv.GMAIL_OAUTH_CLIENT_ID);
  check("view: an alias spelling's getter is undefined (SLACK_API_KEY, LINEAR_API_TOKEN)",
    view.SLACK_API_KEY === undefined && view.LINEAR_API_TOKEN === undefined);
  const aliasOnly = build({ dir: fresh(root, "view-alias"), processEnv: { SLACK_API_KEY: fake("xoxp-", "alias-only") } }).store.view();
  check("view: a value set under the alias is served by the canonical getter only",
    aliasOnly.SLACK_API_TOKEN === fake("xoxp-", "alias-only") && aliasOnly.SLACK_API_KEY === undefined);
  check("view: all 11 env names are non-enumerable properties",
    NAMES.every((name) => name in view && Object.getOwnPropertyDescriptor(view, name)?.enumerable === false));
  const renders = {
    keys: JSON.stringify(Object.keys(view)),
    spread: JSON.stringify({ ...view }),
    json: JSON.stringify(view),
    nested: JSON.stringify({ env: view }),
    string: String(view),
    template: `${view}`,
    inspect: util.inspect(view),
    inspectNested: util.inspect({ env: view }, { depth: 5 }),
    format: util.format("%s %o %j", view, view, view),
  };
  seen.push(...Object.values(renders));
  check("view: Object.keys is [] and {...view} is {}", renders.keys === "[]" && renders.spread === "{}");
  check("view: no rendering (keys, spread, JSON, String, template, util.inspect, util.format) carries a value",
    !Object.values(renders).some((text) => text.includes(MARK)));
  check("view: JSON, String and util.inspect name every env name",
    NAMES.every((name) => renders.json.includes(name) && renders.string.includes(name) && renders.inspect.includes(name)) &&
    renders.string.startsWith("[credentialEnv: "), renders.string);
  check("view: frozen, an assignment throws, and view() is one object",
    Object.isFrozen(view) && throws(() => { view.SLACK_API_TOKEN = CONNECT_A; }) && store.view() === view);
  observe(store);
  const live = build({ dir: fresh(root, "view-live") }).store;
  const liveView = live.view();
  const unsetBefore = liveView.SLACK_API_TOKEN;
  live.set("slack.userToken", CONNECT_B, { source: "connect" });
  check("view: a getter reads get() live (a set shows at once)", unsetBefore === undefined && liveView.SLACK_API_TOKEN === CONNECT_B);
  observe(live);
}

function constructionCases(root) {
  // A primary store with values to import, over a dir it cannot write.
  {
    const dir = fresh(root, "construct");
    const before = { list: listing(dir), mtime: fs.statSync(dir).mtimeMs };
    const unchanged = () => listing(dir) === before.list && fs.statSync(dir).mtimeMs === before.mtime;
    fs.chmodSync(dir, 0o500);
    try {
      let built = null;
      let threw = false;
      try {
        built = build({ dir, processEnv: { SLACK_API_TOKEN: PROC_SLACK }, fileEnv: { LINEAR_API_KEY: FILE_LINEAR } });
      } catch {
        threw = true;
      }
      check("construction: a primary store over a 0500 dir builds, logs nothing", !threw && built?.lines.length === 0);
      check("construction: nothing written (listing and mtime unchanged, no secrets.json)",
        unchanged() && !fs.existsSync(path.join(dir, "secrets.json")));
      check("fileStatus() on a missing file is missing", built?.store.fileStatus() === "missing");
      built?.store.get("linear.apiKey");
      if (built) observe(built.store);
      check("fileStatus, get, status and sourcesLine still write nothing", unchanged(), listing(dir));
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }

  // Lazy: the first use reads, not the factory.
  {
    const dir = fresh(root, "lazy");
    const { store } = build({ dir });
    writeSecrets(dir, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
    check("construction reads nothing: a secrets.json written after it is what the first use reads",
      store.get("linear.apiKey") === STORE_LINEAR && store.fileStatus() === "ok");
    observe(store);
  }
}

function importCases(root) {
  const dir = fresh(root, "import/state");
  const envDir = fresh(root, "import/env");
  const envFile = path.join(envDir, "app.env.local");
  fs.writeFileSync(envFile, [
    "# a fictional owner's env file",
    `SLACK_APP_TOKEN=${FILE_APP}`,
    `LINEAR_API_KEY=${FILE_LINEAR}`,
    `GMAIL_OAUTH_CLIENT_ID=${FILE_CLIENT_ID}`,
    `GMAIL_OAUTH_CLIENT_SECRET=${FILE_CLIENT_SECRET}`,
    "ANTHROPIC_ADMIN_KEY=",
    "",
  ].join("\n"), { mode: 0o600 });
  const fileEnv = Object.fromEntries(parseEnvText(fs.readFileSync(envFile, "utf8")));
  const gmailFile = path.join(dir, "gmail-oauth.json");
  fs.writeFileSync(gmailFile, JSON.stringify({ version: 1, refreshToken: REFRESH, email: GMAIL_EMAIL, scope: GMAIL_SCOPE }), { mode: 0o600 });
  const envSha = sha(envFile);
  const gmailSha = sha(gmailFile);
  const iso = NOW.toISOString();
  const fileKeys = ROWS.filter((row) => (fileEnv[row.env] ?? "").trim()).map((row) => row.key);
  const expectKeys = [...fileKeys, "google.refreshToken"];

  // SLACK_API_TOKEN is in the process env only; LINEAR_API_KEY in both layers.
  const { store, lines, file } = build({
    dir,
    processEnv: { SLACK_API_TOKEN: PROC_SLACK, LINEAR_API_KEY: PROC_LINEAR },
    fileEnv,
    envFiles: [envFile, path.join(envDir, "missing.env")],
  });
  const pending = store.importPending();
  const { reporter, problems } = captureReporter();
  const result = store.commitBoot({ reporter });
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  const fileShaAfter = sha(file);
  const mtimeAfter = fs.statSync(file).mtimeMs;

  check("import: the result is {status: missing, imported, keys, skipped: null}",
    same(result, { status: "missing", imported: true, keys: expectKeys, skipped: null }), JSON.stringify(result));
  check("importPending(): before commitBoot exactly the keys the import copied (the CLI refuses a write then), after it []",
    same(pending, expectKeys) && same(store.importPending(), []), JSON.stringify(pending));
  check("import: secrets.json written at 0600, version 1", modeOf(file) === 0o600 && doc.version === 1);
  check("import: exactly the file layer's non-blank keys plus google.refreshToken (no process-only key, no blank)",
    same(Object.keys(doc.secrets), expectKeys) && !("slack.userToken" in doc.secrets) && !("anthropic.adminKey" in doc.secrets),
    Object.keys(doc.secrets).join(","));
  check("import: each entry is {value: the file's, setAt: now(), source: import}",
    fileKeys.every((key) => {
      const row = ROWS.find((r) => r.key === key);
      return same(doc.secrets[key], { value: fileEnv[row.env], setAt: iso, source: "import" });
    }));
  check("import: a key in both layers stores the FILE value, never the process one",
    doc.secrets["linear.apiKey"]?.value === FILE_LINEAR);
  check("import: google.refreshToken carries gmail-oauth.json's token, email and scope",
    same(doc.secrets["google.refreshToken"], { value: REFRESH, email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: iso, source: "import" }));
  check("import: imported is {at: now(), from: [the existing env file, gmail-oauth.json], keys}",
    same(doc.imported, { at: iso, from: [envFile, gmailFile], keys: expectKeys }), JSON.stringify(doc.imported?.from));
  check("import: the env file and gmail-oauth.json are byte-identical", sha(envFile) === envSha && sha(gmailFile) === gmailSha);
  check("import: one secrets-imported problem (priority fyi, cardKey and type secrets-imported)",
    problems.length === 1 && problems[0].priority === "fyi" && problems[0].cardKey === "secrets-imported" &&
    problems[0].type === "secrets-imported" && problems[0].name === "secrets", `${problems.length} problems`);
  const card = problems.length ? stateProblemCard(problems[0]) : {};
  check("import: its card is keyed secrets-imported, fyi, naming the keys and the file",
    card.key === "secrets-imported" && card.priority === "fyi" && card.title === "Credentials copied into secrets.json" &&
    expectKeys.every((key) => card.body.includes(key)) && card.body.includes(file) &&
    card.body.includes("deleting one leaves the stored copy in use.") && !card.body.includes("relay"));
  const delivered = [];
  const stateProblems = createStateProblemReporter({ log: captureLog().log });
  stateProblems.attach({ clearSystem: () => {}, reportSystem: (raised) => delivered.push(raised) });
  if (problems.length) stateProblems.onProblem(problems[0]);
  check("import: the state-problem reporter raises it as type secrets-imported, key secrets-imported, priority fyi",
    delivered.length === 1 && delivered[0].type === "secrets-imported" && delivered[0].key === "secrets-imported" &&
    delivered[0].priority === "fyi");
  check("import: logs `[secrets] imported <keys>`, then the sources line last",
    lines.includes(`[secrets] imported ${expectKeys.join(",")}`) && lines.at(-1) === store.sourcesLine(), lines.join(" | "));
  const matches = Object.fromEntries(store.status().map((row) => [row.key, row.fileMatch]));
  check("status().fileMatch: true for every imported key (google.refreshToken against gmail-oauth.json), null for the rest",
    expectKeys.every((key) => matches[key] === true) && matches["slack.userToken"] === null && matches["anthropic.adminKey"] === null,
    JSON.stringify(matches));
  check("import: the env layers still answer first (process, file), the gmail token from the store",
    store.source("slack.userToken") === "process" && store.source("linear.apiKey") === "process" &&
    store.source("google.clientId") === "file" && store.get("google.refreshToken") === REFRESH &&
    store.source("google.refreshToken") === "store" && store.fileStatus() === "ok");
  observe(store);

  const dev = build({ dir, mode: "dev", fileEnv }).store;
  check("import: a dev store over the same dir serves every imported key from the store",
    expectKeys.every((key) => dev.source(key) === "store") && dev.get("linear.apiKey") === FILE_LINEAR &&
    dev.get("google.refreshToken") === REFRESH && dev.source("slack.userToken") === "none");
  check("meta(google.refreshToken): email, scope, setAt and source, no value",
    same(dev.meta("google.refreshToken"), { email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: iso, source: "import" }));
  seen.push(JSON.stringify(dev.meta("google.refreshToken")));
  observe(dev);

  const count = lines.length;
  const again = store.commitBoot({ reporter });
  check("commitBoot is idempotent: the same result object, no second card, no second log line",
    again === result && problems.length === 1 && lines.length === count);
  check("commitBoot: a second call does not rewrite secrets.json",
    sha(file) === fileShaAfter && fs.statSync(file).mtimeMs === mtimeAfter);

  // The relay pair is served from the store like every credential (2.8, once
  // slack-relay.sh writes it there): the .env.local pair wins while it is
  // there, and the stored pair answers once it is gone.
  {
    const relayDir = fresh(root, "import-relay/state");
    const relayEnv = { SLACK_RELAY_URL: "wss://relay.invalid/relay/connect", SLACK_RELAY_TOKEN: "relay-fake-token", SLACK_APP_TOKEN: FILE_APP };
    const first = build({ dir: relayDir, fileEnv: relayEnv }).store;
    const relayProblems = captureReporter();
    first.commitBoot({ reporter: relayProblems.reporter });
    const relayCard = relayProblems.problems.length ? stateProblemCard(relayProblems.problems[0]) : { body: "" };
    check("relay: the import card names no exception for the relay pair",
      relayCard.body.includes("slack.relayUrl") && relayCard.body.includes("deleting one leaves the stored copy in use. The env files") &&
      !/except|relay off/.test(relayCard.body), relayCard.body);
    const relayDoc = JSON.parse(fs.readFileSync(path.join(relayDir, "secrets.json"), "utf8"));
    check("relay: the import copies the relay pair",
      relayDoc.secrets["slack.relayUrl"]?.value === relayEnv.SLACK_RELAY_URL && relayDoc.secrets["slack.relayToken"]?.source === "import");
    check("relay: while the .env.local pair is there it answers (source file)",
      first.source("slack.relayUrl") === "file" && first.source("slack.relayToken") === "file");
    const after = build({ dir: relayDir, fileEnv: { SLACK_APP_TOKEN: FILE_APP } }).store;
    const view = after.view();
    check("relay: with the .env.local pair gone the stored pair answers (source store)",
      after.get("slack.relayUrl") === relayEnv.SLACK_RELAY_URL && after.source("slack.relayToken") === "store" &&
      view.SLACK_RELAY_TOKEN === relayEnv.SLACK_RELAY_TOKEN && after.source("slack.appToken") === "file");
    observe(first);
    observe(after);
  }

  // A stored copy the env files have moved past: match false, never a value.
  {
    const staleDir = fresh(root, "import-stale/state");
    writeSecrets(staleDir, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR, "import"), "google.refreshToken": entry(REFRESH, "import") } });
    fs.writeFileSync(path.join(staleDir, "gmail-oauth.json"), JSON.stringify({ version: 1, refreshToken: fake("1//", "reconsented") }), { mode: 0o600 });
    const stale = build({ dir: staleDir, fileEnv: { LINEAR_API_KEY: FILE_LINEAR } }).store;
    const rows = Object.fromEntries(stale.status().map((row) => [row.key, row.fileMatch]));
    check("status().fileMatch: false when the env files (or gmail-oauth.json) hold a different value than the store",
      rows["linear.apiKey"] === false && rows["google.refreshToken"] === false && stale.source("linear.apiKey") === "file",
      JSON.stringify(rows));
    observe(stale);
  }

  // A file value the launched env blanks (SLACK_API_TOKEN="" in the plist)
  // is not imported: the store answers past a blank and would turn it back on.
  {
    const blankDir = fresh(root, "import-blank/state");
    const { store: blanked, lines: blankLines } = build({
      dir: blankDir,
      processEnv: { SLACK_API_TOKEN: "", LINEAR_API_KEY: " " },
      fileEnv: { SLACK_API_TOKEN: FILE_SLACK, LINEAR_API_KEY: FILE_LINEAR, SLACK_APP_TOKEN: FILE_APP },
    });
    const blankPending = blanked.importPending();
    const blankResult = blanked.commitBoot({ reporter: captureReporter().reporter });
    const blankDoc = JSON.parse(fs.readFileSync(path.join(blankDir, "secrets.json"), "utf8"));
    check("import: a file value the launched env blanks is not imported (nor in importPending()); the other file keys are",
      same(blankResult.keys, ["slack.appToken"]) && same(Object.keys(blankDoc.secrets), ["slack.appToken"]) &&
      same(blankPending, ["slack.appToken"]), JSON.stringify(blankResult.keys));
    check("import: the blanked keys stay off after the import (source suppressed, undefined)",
      blanked.get("slack.userToken") === undefined && blanked.source("slack.userToken") === "suppressed" &&
      blanked.get("linear.apiKey") === undefined && blanked.source("linear.apiKey") === "suppressed");
    check("import: logs `[secrets] not imported (blank in the launched env): <keys>`",
      blankLines.includes("[secrets] not imported (blank in the launched env): slack.userToken,linear.apiKey"), blankLines.join(" | "));
    observe(blanked);
  }
}

function refusalCases(root) {
  const fileEnv = { LINEAR_API_KEY: FILE_LINEAR };
  // A store with a value to import that commitBoot must not import.
  const refused = (label, reason, { dir, ...opts }) => {
    const { store, lines, file } = build({ dir, fileEnv, ...opts });
    const pending = store.importPending();
    const { reporter, problems } = captureReporter();
    const result = store.commitBoot({ reporter });
    const primary = (opts.mode ?? "primary") === "primary";
    const importLines = lines.filter((line) => line.startsWith("[secrets] import"));
    check(`refused (${label}): skipped, no secrets.json, no card, ${primary ? "one skip line" : "no skip line"}, importPending() []`,
      same(pending, []) && result.skipped === reason && result.imported === false && !fs.existsSync(file) && problems.length === 0 &&
      same(importLines, primary ? [`[secrets] import skipped: ${reason}`] : []) && lines.at(-1) === store.sourcesLine(),
      JSON.stringify({ skipped: result.skipped, importLines }));
    observe(store);
  };
  const imports = (label, { dir, ...opts }) => {
    const { store, file } = build({ dir, fileEnv, ...opts });
    const pending = store.importPending();
    const result = store.commitBoot({ reporter: captureReporter().reporter });
    check(`imports (${label}); importPending() named the key before, [] after`,
      result.imported === true && result.skipped === null && fs.existsSync(file) && same(pending, ["linear.apiKey"]) &&
      same(store.importPending(), []), JSON.stringify(result));
    observe(store);
  };

  refused("mode dev", "not the primary instance", { dir: fresh(root, "refuse-dev"), mode: "dev" });
  refused("mode probe", "not the primary instance", { dir: fresh(root, "refuse-probe"), mode: "probe" });
  refused("state dir under a refuseImportUnder root, its parent", "under the temp dir",
    { dir: fresh(root, "refuse-root/state"), refuseImportUnder: [path.join(root, "refuse-root")] });

  // Lexical vs real: refuse-link -> refuse-real, and the probe root itself is
  // /var/... lexically, /private/var/... for real on macOS.
  const real = fresh(root, "refuse-real");
  const link = path.join(root, "refuse-link");
  fs.symlinkSync(real, link);
  fresh(real, "a");
  fresh(real, "b");
  refused("the state dir named through a symlinked parent, the root in its real form", "under the temp dir",
    { dir: path.join(link, "a"), refuseImportUnder: [real] });
  refused("the state dir in its real form, the root named through the symlink", "under the temp dir",
    { dir: path.join(real, "b"), refuseImportUnder: [link] });
  refused("the state dir's realpath, the root lexical", "under the temp dir",
    { dir: fs.realpathSync(fresh(root, "refuse-lexroot/state")), refuseImportUnder: [path.join(root, "refuse-lexroot")] });
  imports("a sibling sharing the root's name prefix is not under it",
    { dir: fresh(root, "refuse-realx/state"), refuseImportUnder: [real, link] });
  // A child whose name starts with ".." is still under the root.
  check("refused: a state dir named `..x` under the root is under it",
    importRefusal({ stateDir: fresh(root, "refuse-dots/..rv-state"), refuseImportUnder: [path.join(root, "refuse-dots")] }) ===
      "under the temp dir");

  refused("a .gate-state path segment", "under a .gate-state dir", { dir: fresh(root, "wt/.gate-state/state") });
  refused("the state dir inside worktreeRoot (a linked worktree's .logs)", "inside a linked worktree",
    { dir: fresh(root, "linked-wt/.logs"), worktreeRoot: path.join(root, "linked-wt") });
  imports("a state dir outside worktreeRoot", { dir: fresh(root, "linked-wt-state"), worktreeRoot: path.join(root, "linked-wt") });
  const quarantined = fresh(root, "refuse-corrupt-copy");
  fs.writeFileSync(path.join(quarantined, "secrets.json.corrupt-1767225600000"), "{", { mode: 0o600 });
  refused("a secrets.json.corrupt-* beside it", "a secrets.json.corrupt-* copy exists", { dir: quarantined });

  // The factory's default refuseImportUnder is [os.tmpdir()]: the probe root is
  // a mkdtemp dir under it.
  refused("the default refuseImportUnder (os.tmpdir()), lexical state dir", "under the temp dir",
    { dir: fresh(root, "default-tmp/state"), refuseImportUnder: undefined });
  refused("the default refuseImportUnder (os.tmpdir()), realpath state dir", "under the temp dir",
    { dir: fs.realpathSync(fresh(root, "default-tmp-real/state")), refuseImportUnder: undefined });

  // Nothing to import: a process-only value and a blank file line.
  {
    const { store, lines, file } = build({
      dir: fresh(root, "nothing"),
      processEnv: { SLACK_API_TOKEN: PROC_SLACK },
      fileEnv: { ANTHROPIC_ADMIN_KEY: "" },
    });
    const pending = store.importPending();
    const { reporter, problems } = captureReporter();
    const result = store.commitBoot({ reporter });
    check("nothing to import: importPending() [] (a CLI write may go first), then secrets.json is exactly {version: 1, secrets: {}} at 0600",
      same(pending, []) && fs.existsSync(file) && JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8"))) === '{"version":1,"secrets":{}}' &&
      modeOf(file) === 0o600);
    check("nothing to import: no card, `[secrets] imported none`, result keys []",
      problems.length === 0 && lines.includes("[secrets] imported none") && result.imported === true && same(result.keys, []));
    observe(store);
  }

  // A failed write: the boot goes on on the env layers.
  {
    const dir = fresh(root, "write-fails");
    fs.chmodSync(dir, 0o500);
    try {
      const { store, lines, file } = build({ dir, fileEnv });
      const { reporter, problems } = captureReporter();
      let threw = false;
      let result = null;
      try {
        result = store.commitBoot({ reporter });
      } catch {
        threw = true;
      }
      check("a failed import write: no throw, `[secrets] import failed`, no card, no file, the sources line still logged",
        !threw && result?.imported === false && problems.length === 0 && !fs.existsSync(file) &&
        lines.some((line) => line.startsWith("[secrets] import failed: could not write secrets.json")) &&
        lines.at(-1) === store.sourcesLine() && store.get("linear.apiKey") === FILE_LINEAR, lines.join(" | "));
      observe(store);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }

  // A reporter that throws.
  {
    const { store, lines, file } = build({ dir: fresh(root, "reporter-throws"), fileEnv });
    let threw = false;
    try {
      store.commitBoot({ reporter: { onProblem: () => { throw new Error("reporter down"); } } });
    } catch {
      threw = true;
    }
    check("a throwing reporter: commitBoot logs it and still imports",
      !threw && fs.existsSync(file) && lines.some((line) => line.startsWith("[secrets] problem reporter failed:")));
    observe(store);
  }
}

function corruptCases(root) {
  const fixtures = [
    ["not JSON", `{"version":1,"secrets":{"anthropic.adminKey":{"value":"${STORE_ANTHROPIC}"`],
    ["a version-less {}", "{}"],
    ["version-less with an entry", JSON.stringify({ secrets: { "anthropic.adminKey": entry(STORE_ANTHROPIC) } })],
  ];
  fixtures.forEach(([label, bytes], i) => {
    const dir = fresh(root, `corrupt-${i}`);
    const file = path.join(dir, "secrets.json");
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    const before = { sha: sha(file), list: listing(dir) };
    const { store, lines } = build({ dir, fileEnv: { LINEAR_API_KEY: FILE_LINEAR } });
    check(`corrupt (${label}): fileStatus() is corrupt before commitBoot, nothing moved, nothing served from it`,
      store.fileStatus() === "corrupt" && listing(dir) === before.list && sha(file) === before.sha &&
      store.get("anthropic.adminKey") === undefined && store.source("anthropic.adminKey") === "none");
    const refused = caught(() => store.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "connect" }));
    const unsetRefused = caught(() => store.unset(["anthropic.adminKey"]));
    const checkRefused = caught(() => store.checkSet([{ key: "anthropic.adminKey", value: STORE_ANTHROPIC }], { source: "cli" }));
    const checkUnsetRefused = caught(() => store.checkUnset(["anthropic.adminKey"]));
    check(`corrupt (${label}): set, unset, checkSet and checkUnset before commitBoot throw 500 secrets-corrupt; never overwritten, nothing moved, no lock left`,
      isError(refused, "secrets-corrupt", 500) && isError(unsetRefused, "secrets-corrupt", 500) && isError(checkRefused, "secrets-corrupt", 500) &&
      isError(checkUnsetRefused, "secrets-corrupt", 500) &&
      listing(dir) === before.list && sha(file) === before.sha, `${refused?.code} ${refused?.status}`);
    const { reporter, problems } = captureReporter();
    const result = store.commitBoot({ reporter });
    const copies = siblings(file, ".corrupt-");
    const copy = problems[0]?.quarantinedTo;
    check(`corrupt (${label}): commitBoot moves it to secrets.json.corrupt-* with its bytes`,
      copies.length === 1 && copy === path.join(dir, copies[0]) && sha(copy) === before.sha, copies.join(","));
    const card = problems.length === 1 ? stateProblemCard(problems[0]) : {};
    check(`corrupt (${label}): exactly one problem, card state-file:secrets:corrupt naming the restore command`,
      problems.length === 1 && card.key === "state-file:secrets:corrupt" && card.title === "secrets.json was corrupt" &&
      card.body.includes(`node scripts/state.mjs restore secrets --from ${copy}`), `${problems.length} problems`);
    check(`corrupt (${label}): the import is skipped on the primary (no new secrets.json)`,
      !fs.existsSync(file) && result.status === "quarantined" && result.imported === false &&
      result.skipped === "a secrets.json.corrupt-* copy exists" &&
      lines.includes("[secrets] import skipped: a secrets.json.corrupt-* copy exists") && store.fileStatus() === "quarantined",
      JSON.stringify(result));
    const written = store.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "connect" });
    check(`corrupt (${label}): after the quarantine a set writes a new secrets.json (0600, that key only) and logs that the copy is kept`,
      same(written, { written: ["anthropic.adminKey"] }) && modeOf(file) === 0o600 &&
      same(Object.keys(readDoc(file).secrets), ["anthropic.adminKey"]) && store.fileStatus() === "ok" &&
      lines.at(-1) === "[secrets] wrote a new secrets.json; the quarantined copy is kept");
    check(`corrupt (${label}): the quarantined copy is still there with its bytes, no lock left`,
      copy && sha(copy) === before.sha && siblings(file, ".corrupt-").length === 1 && leftovers(dir).length === 0);
    observe(store);
  });
}

function newerCases(root) {
  const dir = fresh(root, "newer");
  const file = path.join(dir, "secrets.json");
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    secrets: { "anthropic.adminKey": entry(STORE_ANTHROPIC) },
    futureField: { kept: true },
  }), { mode: 0o600 });
  const stat = fs.statSync(file);
  const before = { sha: sha(file), mtime: stat.mtimeMs, ino: stat.ino };
  const { store, lines } = build({ dir, fileEnv: { LINEAR_API_KEY: FILE_LINEAR } });
  check("newer (v2): served (get returns its value when no env layer answers)",
    store.fileStatus() === "newer" && store.get("anthropic.adminKey") === STORE_ANTHROPIC &&
    store.source("anthropic.adminKey") === "store");
  const { reporter, problems } = captureReporter();
  const result = store.commitBoot({ reporter });
  const card = problems.length === 1 ? stateProblemCard(problems[0]) : {};
  check("newer: one problem, card state-file:secrets:newer with action priority",
    problems.length === 1 && problems[0].code === "newer" && problems[0].mode === "refuseNew" &&
    card.key === "state-file:secrets:newer" && card.priority === "action", `${problems.length} problems`);
  const after = fs.statSync(file);
  check("newer: the file's bytes, mtime and inode unchanged after commitBoot, no import",
    sha(file) === before.sha && after.mtimeMs === before.mtime && after.ino === before.ino &&
    result.status === "newer" && result.imported === false && result.skipped === null &&
    !lines.some((line) => line.startsWith("[secrets] import")) && siblings(file, ".corrupt-").length === 0);
  check("newer: the replayed load log line names the newer version", lines.some((line) => line.includes("secrets.json is v2")));
  const setNewer = caught(() => store.set("slack.userToken", CONNECT_A, { source: "connect" }));
  const unsetNewer = caught(() => store.unset(["anthropic.adminKey"]));
  const checkNewer = caught(() => store.checkSet([{ key: "slack.userToken", value: CONNECT_A }], { source: "cli" }));
  const checkUnsetNewer = caught(() => store.checkUnset(["anthropic.adminKey"]));
  const unchanged = fs.statSync(file);
  check("newer: set, unset, checkSet and checkUnset throw 409 secrets-newer; bytes, mtime and inode unchanged, no lock left",
    isError(setNewer, "secrets-newer", 409) && isError(unsetNewer, "secrets-newer", 409) && isError(checkNewer, "secrets-newer", 409) &&
    isError(checkUnsetNewer, "secrets-newer", 409) && sha(file) === before.sha &&
    unchanged.mtimeMs === before.mtime && unchanged.ino === before.ino && leftovers(dir).length === 0,
    `${setNewer?.code} ${setNewer?.status}`);
  observe(store);

  // Newer found by a write's re-read (written after this store's load): the
  // refusal holds for the session, even once the file is v1 again.
  {
    const laterDir = fresh(root, "newer-later");
    const laterFile = path.join(laterDir, "secrets.json");
    writeSecrets(laterDir, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
    const later = build({ dir: laterDir }).store;
    later.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "connect" });
    writeSecrets(laterDir, { version: 2, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
    const v2 = sha(laterFile);
    const first = caught(() => later.set("slack.userToken", CONNECT_A, { source: "connect" }));
    const afterFirst = sha(laterFile);
    writeSecrets(laterDir, { version: 1, secrets: {} });
    const sticky = caught(() => later.set("slack.userToken", CONNECT_A, { source: "connect" }));
    check("newer on the re-read: 409 secrets-newer and the v2 file not written; still refused for the session once the file is v1 again",
      isError(first, "secrets-newer", 409) && isError(sticky, "secrets-newer", 409) && afterFirst === v2 &&
      same(readDoc(laterFile), { version: 1, secrets: {} }) && leftovers(laterDir).length === 0);
    observe(later);
  }
}

function entryCases(root) {
  const dir = fresh(root, "entries");
  writeSecrets(dir, {
    version: 1,
    secrets: {
      "slack.userToken": { value: 3 },
      "slack.appToken": { value: "   " },
      "linear.apiKey": fake("lin_api_", "bare-string"),
      "anthropic.adminKey": entry(STORE_ANTHROPIC),
      "google.refreshToken": { value: REFRESH, email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: STORED_AT, source: "import" },
      "not.a.key": entry(fake("", "stray")),
    },
  });
  const { store } = build({ dir });
  const stored = Object.fromEntries(store.status().map((s) => [s.key, s.stored]));
  check("an invalid entry ({value: 3}, a blank value, a bare string) is ignored, not fatal",
    store.fileStatus() === "ok" && ["slack.userToken", "slack.appToken", "linear.apiKey"].every((key) =>
      store.get(key) === undefined && store.source(key) === "none" && stored[key] === false) &&
    store.get("anthropic.adminKey") === STORE_ANTHROPIC && stored["anthropic.adminKey"] === true);
  check("meta(google.refreshToken) returns its email and scope without the value",
    same(store.meta("google.refreshToken"), { email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: STORED_AT, source: "import" }));
  check("meta() of a key with no valid stored entry is null", store.meta("slack.userToken") === null && store.meta("slack.relayUrl") === null);
  seen.push(JSON.stringify(store.meta("google.refreshToken")), JSON.stringify(store.meta("anthropic.adminKey")));
  observe(store);
}

function writeCases(root) {
  const iso = NOW.toISOString();
  // A missing file: set creates it.
  {
    const dir = fresh(root, "write-new");
    const { store, file } = build({ dir });
    const result = store.set("linear.apiKey", STORE_LINEAR, { source: "connect" });
    check("set on a missing file: {written: [key]}, secrets.json at 0600 is exactly {version: 1, secrets: {key: {value, setAt, source}}}",
      same(result, { written: ["linear.apiKey"] }) && modeOf(file) === 0o600 &&
      same(readDoc(file), { version: 1, secrets: { "linear.apiKey": { value: STORE_LINEAR, setAt: iso, source: "connect" } } }));
    const row = store.status().find((s) => s.key === "linear.apiKey");
    check("set: get, source, status and meta show it at once (source store, stored by connect)",
      store.get("linear.apiKey") === STORE_LINEAR && store.source("linear.apiKey") === "store" && row.stored === true &&
      row.storedSource === "connect" && row.setAt === iso && same(store.meta("linear.apiKey"), { setAt: iso, source: "connect" }) &&
      store.fileStatus() === "ok");
    check("set: no lock or temp file left", leftovers(dir).length === 0 && listing(dir) === "secrets.json", listing(dir));
    observe(store);
  }

  // An existing file: only the named keys change.
  {
    const dir = fresh(root, "write-rmw");
    const original = {
      version: 1,
      secrets: {
        "anthropic.adminKey": entry(STORE_ANTHROPIC, "import"),
        "slack.appToken": { value: "   " },
        "linear.apiKey": entry(STORE_LINEAR, "import"),
        "not.a.key": entry(fake("", "stray")),
      },
      imported: { at: STORED_AT, from: ["/fictional/app.env.local"], keys: ["anthropic.adminKey", "linear.apiKey"] },
      futureField: { kept: true },
    };
    writeSecrets(dir, original);
    const { store, file } = build({ dir });
    store.get("anthropic.adminKey");
    const many = store.setMany([
      { key: "slack.userToken", value: CONNECT_A },
      { key: "google.refreshToken", value: REFRESH, fields: { email: GMAIL_EMAIL, scope: GMAIL_SCOPE } },
    ], { source: "cli" });
    const doc = readDoc(file);
    const rest = (d) => ({ ...d, secrets: Object.fromEntries(Object.entries(d.secrets).filter(([k]) => !["slack.userToken", "google.refreshToken"].includes(k))) });
    check("setMany: {written: [keys]} in one write; every other entry (invalid and stray ones too), `imported` and unknown top-level fields kept as read",
      same(many, { written: ["slack.userToken", "google.refreshToken"] }) && same(rest(doc), original) && modeOf(file) === 0o600);
    check("setMany: each entry is {value, ...fields, setAt, source}",
      same(doc.secrets["slack.userToken"], { value: CONNECT_A, setAt: iso, source: "cli" }) &&
      same(doc.secrets["google.refreshToken"], { value: REFRESH, email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: iso, source: "cli" }));
    check("set: google.refreshToken's fields come back through meta(), never the value",
      same(store.meta("google.refreshToken"), { email: GMAIL_EMAIL, scope: GMAIL_SCOPE, setAt: iso, source: "cli" }) &&
      store.get("google.refreshToken") === REFRESH);
    seen.push(JSON.stringify(store.meta("google.refreshToken")));
    store.set("linear.apiKey", fake("lin_api_", "replaced"), { source: "connect" });
    check("set: replaces a stored key's entry whole (the import's entry becomes a connect one)",
      same(readDoc(file).secrets["linear.apiKey"], { value: fake("lin_api_", "replaced"), setAt: iso, source: "connect" }));

    const beforeCheck = fingerprint(file);
    const preview = store.checkUnset(["linear.apiKey", "anthropic.costWorkspaceId", "linear.apiKey"]);
    check("checkUnset: {removed} as unset would (the keys present, once each), and no write (bytes, mtime, inode unchanged)",
      same(preview, { removed: ["linear.apiKey"] }) && fingerprint(file) === beforeCheck && leftovers(dir).length === 0, JSON.stringify(preview));
    const removed = store.unset(["linear.apiKey", "anthropic.costWorkspaceId", "linear.apiKey"]);
    const afterUnset = readDoc(file);
    check("unset: {removed: [the keys present]} (an absent or repeated key is no error), only that key goes",
      same(removed, { removed: ["linear.apiKey"] }) && !("linear.apiKey" in afterUnset.secrets) &&
      same(afterUnset.secrets["not.a.key"], original.secrets["not.a.key"]) && same(afterUnset.futureField, { kept: true }) &&
      store.get("linear.apiKey") === undefined && store.source("linear.apiKey") === "none");
    const printed = fingerprint(file);
    const nothing = store.unset(["linear.apiKey", "google.clientId"]);
    check("unset of keys not stored: {removed: []} and no write (bytes, mtime, inode unchanged)",
      same(nothing, { removed: [] }) && fingerprint(file) === printed);
    const invalid = store.unset(["slack.appToken"]);
    check("unset removes an invalid entry too (present, not served)",
      same(invalid, { removed: ["slack.appToken"] }) && !("slack.appToken" in readDoc(file).secrets));
    check("writes: no lock or temp file left", leftovers(dir).length === 0, listing(dir));
    observe(store);

    const missingDir = fresh(root, "write-unset-missing");
    const { store: empty, file: emptyFile } = build({ dir: missingDir });
    check("unset on a missing file: {removed: []}, no file created",
      same(empty.unset(["linear.apiKey"]), { removed: [] }) && !fs.existsSync(emptyFile) && listing(missingDir) === "");
  }

  // A CLI write the server never saw is adopted by its next own write.
  {
    const dir = fresh(root, "write-adopt");
    const server = build({ dir }).store;
    check("adopt: the server store starts with nothing stored", server.get("anthropic.adminKey") === undefined);
    build({ dir }).store.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "cli" });
    server.set("linear.apiKey", STORE_LINEAR, { source: "connect" });
    check("adopt: a set re-reads under the lock, keeping (and serving) the other process's key",
      server.get("anthropic.adminKey") === STORE_ANTHROPIC && server.get("linear.apiKey") === STORE_LINEAR &&
      same(Object.keys(readDoc(path.join(dir, "secrets.json")).secrets), ["anthropic.adminKey", "linear.apiKey"]));
    observe(server);
  }
}

function valueCases(root) {
  const dir = fresh(root, "values");
  writeSecrets(dir, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
  const { store, file } = build({ dir });
  const printed = fingerprint(file);
  const bad = [
    ["\"\"", () => store.set("slack.userToken", "", { source: "connect" })],
    ["blanks", () => store.set("slack.userToken", " \t ", { source: "connect" })],
    ["undefined", () => store.set("slack.userToken", undefined, { source: "connect" })],
    ["a number", () => store.set("slack.userToken", 3, { source: "connect" })],
    ["a CR", () => store.set("slack.userToken", `${CONNECT_A}\r`, { source: "connect" })],
    ["an LF", () => store.set("slack.userToken", `${CONNECT_A}\nX=1`, { source: "connect" })],
    ["a NUL", () => store.set("slack.userToken", `${CONNECT_A}\0`, { source: "connect" })],
    ["8193 bytes", () => store.set("slack.userToken", `${MARK}${"x".repeat(8193 - MARK.length)}`, { source: "connect" })],
    ["8192 bytes of 2-byte characters plus one", () => store.set("slack.userToken", `${"é".repeat(4096)}x`, { source: "connect" })],
    ["no source", () => store.set("slack.userToken", CONNECT_A)],
    ["source import", () => store.set("slack.userToken", CONNECT_A, { source: "import" })],
    ["fields on a key that takes none", () => store.set("slack.userToken", CONNECT_A, { source: "connect", fields: { email: GMAIL_EMAIL } })],
    ["a reserved field (setAt)", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: { setAt: STORED_AT } })],
    ["a reserved field (value)", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: { value: REFRESH } })],
    ["a reserved field (source)", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: { source: "cli" } })],
    ["a non-string field", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: { email: 3 } })],
    ["a field with an LF", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: { scope: `${GMAIL_SCOPE}\nX` } })],
    ["fields that are not an object", () => store.set("google.refreshToken", REFRESH, { source: "connect", fields: "email" })],
    ["setMany of nothing", () => store.setMany([], { source: "connect" })],
    ["setMany naming a key twice", () => store.setMany([{ key: "slack.userToken", value: CONNECT_A }, { key: "slack.userToken", value: CONNECT_B }], { source: "connect" })],
    ["unset of nothing", () => store.unset([])],
    ["checkUnset of nothing", () => store.checkUnset([])],
  ];
  const wrong = [];
  for (const [label, fn] of bad) {
    const error = caught(fn);
    if (!isError(error, "secrets-value", 400) || error.message.includes(MARK)) wrong.push(`${label}: ${error?.code} ${error?.status}`);
  }
  check(`values: every bad value, source or field is 400 secrets-value naming no value (${bad.length} cases)`, wrong.length === 0, wrong.join("; "));
  check("values: nothing written, nothing served, no lock left (bytes, mtime, inode unchanged)",
    fingerprint(file) === printed && store.get("slack.userToken") === undefined && leftovers(dir).length === 0);
  const longest = `${MARK}${"y".repeat(8192 - MARK.length)}`;
  check("values: 8192 bytes is stored; an empty field is fine (the callback stores email \"\" when the profile read fails)",
    same(store.set("slack.userToken", longest, { source: "connect" }), { written: ["slack.userToken"] }) &&
    store.get("slack.userToken") === longest &&
    same(store.set("google.refreshToken", REFRESH, { source: "connect", fields: { email: "", scope: GMAIL_SCOPE } }), { written: ["google.refreshToken"] }) &&
    store.meta("google.refreshToken")?.email === "");
  observe(store);
}

function overrideCases(root) {
  const envDir = fresh(root, "override/env");
  const firstEnv = path.join(envDir, "first.env");
  const secondEnv = path.join(envDir, "second.env");
  fs.writeFileSync(firstEnv, "# no credentials here\nREPORT_VIEWER_FICTIONAL=1\n", { mode: 0o600 });
  fs.writeFileSync(secondEnv, `LINEAR_API_KEY=${FILE_LINEAR}\nSLACK_APP_TOKEN=${FILE_APP}\n`, { mode: 0o600 });
  const fileEnv = Object.fromEntries(parseEnvText(fs.readFileSync(secondEnv, "utf8")));
  const dir = fresh(root, "override/state");
  const { store, file } = build({
    dir,
    processEnv: { SLACK_API_KEY: PROC_SLACK, ANTHROPIC_ADMIN_KEY: "" },
    fileEnv,
    envFiles: [path.join(envDir, "missing.env"), firstEnv, secondEnv],
  });

  const proc = caught(() => store.set("slack.userToken", CONNECT_A, { source: "connect" }));
  check("409 (process): credential-overridden, source process, the spelling set (SLACK_API_KEY), file null",
    isError(proc, "credential-overridden", 409) && proc.source === "process" && proc.name === "SLACK_API_KEY" && proc.file === null,
    `${proc?.code} ${proc?.source} ${proc?.name}`);
  check("409 (process): the message names the env name and the launch environment, never a value",
    proc?.message === "SLACK_API_KEY is set in the server's launch environment (the launchd plist or the shell) and overrides " +
      "a Connect: remove it there and restart, then Connect again.", proc?.message);
  const fromFile = caught(() => store.set("linear.apiKey", CONNECT_A, { source: "connect" }));
  check("409 (file): source file, name LINEAR_API_KEY, file the first env file that sets it",
    isError(fromFile, "credential-overridden", 409) && fromFile.source === "file" && fromFile.name === "LINEAR_API_KEY" &&
    fromFile.file === secondEnv, `${fromFile?.source} ${fromFile?.file}`);
  check("409 (file): the message names the line's file",
    fromFile?.message === `LINEAR_API_KEY is set in ${secondEnv} and overrides a Connect: remove that line and restart, then Connect again.`,
    fromFile?.message);
  const checkFile = caught(() => store.checkSet([{ key: "linear.apiKey", value: CONNECT_A }], { source: "cli" }));
  const checkBad = caught(() => store.checkSet([{ key: "linear.apiKey", value: "two\nlines" }], { source: "cli" }));
  const checkOk = store.checkSet([{ key: "slack.relayToken", value: CONNECT_A }, { key: "linear.apiKey", value: FILE_LINEAR }], { source: "cli" });
  check("checkSet: set's 409 and 400 refusals, and {written} when nothing refuses (the env line's own value is no conflict)",
    isError(checkFile, "credential-overridden", 409) && checkFile.file === secondEnv && isError(checkBad, "secrets-value", 400) &&
      same(checkOk, { written: ["slack.relayToken", "linear.apiKey"] }), `${checkFile?.code} ${checkBad?.code} ${JSON.stringify(checkOk)}`);
  check("409: nothing written (checkSet neither: no file, lock or temp file)", !fs.existsSync(file) && leftovers(dir).length === 0);
  const noOrigin = build({ dir: fresh(root, "override/no-origin"), fileEnv }).store;
  const unknownFile = caught(() => noOrigin.set("linear.apiKey", CONNECT_A, { source: "connect" }));
  check("409 (file) with no env file naming it: file null, the message says an env file",
    unknownFile?.file === null && unknownFile?.message.startsWith("LINEAR_API_KEY is set in an env file and overrides a Connect"),
    unknownFile?.message);

  const both = caught(() => store.setMany([
    { key: "google.clientId", value: fake("", "connect.apps.example.test") },
    { key: "slack.appToken", value: fake("xapp-", "connect") },
  ], { source: "connect" }));
  check("409: setMany is all or nothing (the first key is not written when the second is overridden)",
    isError(both, "credential-overridden", 409) && both.name === "SLACK_APP_TOKEN" && !fs.existsSync(file) &&
    store.get("google.clientId") === undefined);

  check("overriddenBy: {key, source, name, file} for a different value; null for the same value (trimmed), google.refreshToken, an unset key",
    same(store.overriddenBy("linear.apiKey", CONNECT_A), { key: "linear.apiKey", source: "file", name: "LINEAR_API_KEY", file: secondEnv }) &&
    store.overriddenBy("linear.apiKey", ` ${FILE_LINEAR}\t`) === null && store.overriddenBy("google.refreshToken", REFRESH) === null &&
    store.overriddenBy("google.clientSecret", FILE_CLIENT_SECRET) === null);
  check("overriddenBy: a blank env value is no conflict (the store answers past it)",
    store.overriddenBy("anthropic.adminKey", STORE_ANTHROPIC) === null);

  const sameValue = store.set("linear.apiKey", `${FILE_LINEAR} `, { source: "connect" });
  check("the same value as the env layer's (padding aside) is stored, not a 409; the env layer still answers",
    same(sameValue, { written: ["linear.apiKey"] }) && readDoc(file).secrets["linear.apiKey"]?.source === "connect" &&
    store.source("linear.apiKey") === "file");
  const pastBlank = store.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "connect" });
  check("a key the launched env blanks is stored and served (source store)",
    same(pastBlank, { written: ["anthropic.adminKey"] }) && store.get("anthropic.adminKey") === STORE_ANTHROPIC &&
    store.source("anthropic.adminKey") === "store");
  const dev = build({ dir: fresh(root, "override/dev"), mode: "dev", fileEnv, envFiles: [secondEnv] }).store;
  check("off the primary the file layer does not count: no conflict, the store serves",
    dev.overriddenBy("linear.apiKey", CONNECT_A) === null &&
    same(dev.set("linear.apiKey", CONNECT_A, { source: "connect" }), { written: ["linear.apiKey"] }) && dev.source("linear.apiKey") === "store");
  observe(store);
  observe(noOrigin);
  observe(dev);
}

function failedWriteCases(root) {
  // secrets.json a symlink into a 0500 dir: the lock is taken, the write
  // (which follows the link) fails.
  const dir = fresh(root, "write-fails-rmw/state");
  const target = fresh(root, "write-fails-rmw/target");
  writeSecrets(target, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
  fs.symlinkSync(path.join(target, "secrets.json"), path.join(dir, "secrets.json"));
  const { store } = build({ dir });
  check("failed write: before it the stored value is served", store.get("linear.apiKey") === STORE_LINEAR);
  const printed = fingerprint(path.join(target, "secrets.json"));
  fs.chmodSync(target, 0o500);
  try {
    const error = caught(() => store.set("linear.apiKey", fake("lin_api_", "unwritable"), { source: "connect" }));
    check("failed write: the fs error, status 500, no value in its message",
      error?.code === "EACCES" && error?.status === 500 && !String(error?.message).includes(MARK), `${error?.code} ${error?.status}`);
    check("failed write: memory as it was (the old value served), the file unchanged, no lock or temp file left",
      store.get("linear.apiKey") === STORE_LINEAR && fingerprint(path.join(target, "secrets.json")) === printed &&
      leftovers(dir).length === 0 && leftovers(target).length === 0);
  } finally {
    fs.chmodSync(target, 0o700);
  }
  observe(store);
  // A lock that cannot be created (a 0500 state dir): the fs error, 500.
  const locked = fresh(root, "write-fails-lock");
  fs.chmodSync(locked, 0o500);
  try {
    const error = caught(() => build({ dir: locked }).store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    check("failed lock: a 0500 state dir throws EACCES, status 500, nothing written",
      error?.code === "EACCES" && error?.status === 500 && listing(locked) === "");
  } finally {
    fs.chmodSync(locked, 0o700);
  }
}

function lockCases(root) {
  const wait = 60;
  const timed = (fn) => {
    const started = Date.now();
    const error = caught(fn);
    return { error, ms: Date.now() - started };
  };
  // A lock that is replaced: the set goes through and leaves nothing.
  const replaced = (label, planted) => {
    const dir = fresh(root, `lock-${label.replace(/\W+/g, "-")}`);
    const { store, lines, file } = build({ dir, lockWaitMs: wait });
    const pid = planted.pid ?? "unknown";
    plantLock(file, planted);
    const { error } = timed(() => store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    check(`stale lock (${label}): replaced, the set stored, one log line naming the pid, no lock left`,
      error === null && store.get("linear.apiKey") === STORE_LINEAR && leftovers(dir).length === 0 &&
      same(lines, [`[secrets] replaced a stale secrets.json.lock (pid ${pid})`]), `${error?.code} ${lines.join(" | ")}`);
    observe(store);
  };
  // A lock that is held: 503 after lockWaitMs, the lock and the file untouched.
  const held = (label, planted, { callWait } = {}) => {
    const dir = fresh(root, `lock-${label.replace(/\W+/g, "-")}`);
    writeSecrets(dir, { version: 1, secrets: { "linear.apiKey": entry(STORE_LINEAR) } });
    const { store, lines, file } = build({ dir, lockWaitMs: callWait ? 30_000 : wait });
    const lock = plantLock(file, planted);
    const before = { lock: fingerprint(lock), file: fingerprint(file) };
    const { error, ms } = timed(() =>
      store.set("linear.apiKey", fake("lin_api_", "locked-out"), { source: "connect", ...(callWait ? { lockWaitMs: callWait } : {}) }));
    const waited = callWait ?? wait;
    const pid = planted.pid ?? "unknown";
    check(`held lock (${label}): 503 secrets-locked after lockWaitMs, the message naming the pid and the lock path`,
      isError(error, "secrets-locked", 503) && ms >= waited && ms < waited + 3000 && error.pid === (planted.pid ?? null) &&
      error.message === `secrets.json is being written by pid ${pid} (${lock}); try again, or remove the lock if nothing is writing it`,
      `${error?.code} ${error?.status} after ${ms} ms`);
    check(`held lock (${label}): the lock and secrets.json untouched, the old value served, nothing logged`,
      fs.existsSync(lock) && fingerprint(lock) === before.lock && fingerprint(file) === before.file &&
      store.get("linear.apiKey") === STORE_LINEAR && lines.length === 0 && listing(dir) === "secrets.json,secrets.json.lock");
    observe(store);
  };

  const dead = deadPid();
  replaced("a dead pid, 11 s old", { pid: dead, ageMs: 11_000 });
  replaced("this process's pid, 60 s old", { pid: process.pid, ageMs: 60_000 });
  replaced("unparseable, 11 s old", { raw: "", ageMs: 11_000 });
  replaced("a dead pid, 11 s in the future (clock set back)", { pid: deadPid(), ageMs: -11_000 });
  held("a dead pid, 2 s old", { pid: dead, ageMs: 2_000 });
  held("this process's pid, fresh", { pid: process.pid });
  held("unparseable, fresh", { raw: "{" });
  held("a live pid started before the lock (pid 1, up since boot), 60 s old", { pid: 1, ageMs: 60_000 });
  held("a per-call lockWaitMs over the store's 30 s", { pid: otherLivePid }, { callWait: 40 });
  // A live pid that started after its lock was written did not write it: a
  // recycled pid (ps's lstart). The child names the root, so the reap gets it.
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", root], { stdio: "ignore" });
  try {
    replaced("a live pid that started after the lock was written (recycled), 60 s old", { pid: sleeper.pid, ageMs: 60_000 });
    held("a live pid that started before the lock was written (the lock 60 s in the future: a clock set back)",
      { pid: sleeper.pid, ageMs: -60_000 });
  } finally {
    sleeper.kill("SIGKILL");
  }

  // A lock that is not a regular file is the owner's to clear.
  {
    const dir = fresh(root, "lock-symlink");
    const { store, file } = build({ dir, lockWaitMs: wait });
    fs.symlinkSync(path.join(dir, "elsewhere"), `${file}.lock`);
    const error = caught(() => store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    check("a symlink lock: refused (503 secrets-locked, `is not a regular file`), left in place, nothing written",
      isError(error, "secrets-locked", 503) && error.message.includes("is not a regular file") &&
      fs.lstatSync(`${file}.lock`).isSymbolicLink() && !fs.existsSync(file));
  }
}

// Breaking a stale lock takes `<lock>.break` (O_EXCL), so two breakers never
// both unlink: a guard another process holds stops the break, one 2 s old is a
// dead breaker's, and under the guard a lock taken since it was judged stale
// is left alone (fs.openSync wrapped in-process: the other breaker runs just
// before this one takes the guard).
function guardCases(root) {
  const wait = 60;
  {
    const dir = fresh(root, "guard-held");
    const { store, lines, file } = build({ dir, lockWaitMs: wait });
    const lock = plantLock(file, { pid: deadPid(), ageMs: 11_000 });
    fs.writeFileSync(`${lock}.break`, "", { mode: 0o600 });
    const before = { lock: fingerprint(lock), guard: fingerprint(`${lock}.break`) };
    const error = caught(() => store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    check("guard held by another breaker: the stale lock is not broken (503 secrets-locked after lockWaitMs), lock and guard untouched, nothing logged",
      isError(error, "secrets-locked", 503) && fingerprint(lock) === before.lock && fingerprint(`${lock}.break`) === before.guard &&
      !fs.existsSync(file) && lines.length === 0, `${error?.code} ${lines.join(" | ")}`);
  }
  {
    const dir = fresh(root, "guard-stale");
    const { store, lines, file } = build({ dir, lockWaitMs: 2000 });
    const pid = deadPid();
    const lock = plantLock(file, { pid, ageMs: 11_000 });
    fs.writeFileSync(`${lock}.break`, "", { mode: 0o600 });
    const old = (Date.now() - 3000) / 1000;
    fs.utimesSync(`${lock}.break`, old, old);
    const error = caught(() => store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    check("a guard 3 s old (a dead breaker's): removed, the stale lock replaced (one log line), the set stored, nothing left",
      error === null && store.get("linear.apiKey") === STORE_LINEAR && listing(dir) === "secrets.json" &&
      same(lines, [`[secrets] replaced a stale secrets.json.lock (pid ${pid})`]), `${error?.code} ${listing(dir)} ${lines.join(" | ")}`);
  }
  {
    const dir = fresh(root, "guard-recheck");
    const { store, lines, file } = build({ dir, lockWaitMs: wait });
    const lock = plantLock(file, { pid: deadPid(), ageMs: 11_000 });
    const open = fs.openSync;
    let taken = null;
    fs.openSync = (target, ...rest) => {
      if (target === `${lock}.break` && taken === null) {
        fs.unlinkSync(lock);
        plantLock(file, { pid: otherLivePid });
        taken = fingerprint(lock);
      }
      return open(target, ...rest);
    };
    let error;
    try {
      error = caught(() => store.set("linear.apiKey", STORE_LINEAR, { source: "connect" }));
    } finally {
      fs.openSync = open;
    }
    check("under the guard the lock is read again: one another writer took since it was judged stale is left alone (503, intact, no guard left, nothing logged)",
      taken !== null && isError(error, "secrets-locked", 503) && error.pid === otherLivePid && fingerprint(lock) === taken &&
      listing(dir) === "secrets.json.lock" && lines.length === 0, `${error?.code} ${listing(dir)} ${lines.join(" | ")}`);
  }
}

// Does the lock cover the write? Every rename onto secrets.json (the import,
// set, setMany, unset) must find secrets.json.lock holding this process's pid:
// fs.renameSync, which atomic-json.js calls through the shared node:fs object,
// wrapped in-process.
function lockSpanCases(root) {
  const dir = fresh(root, "lock-span");
  const { store, file } = build({ dir, fileEnv: { LINEAR_API_KEY: FILE_LINEAR } });
  const rename = fs.renameSync;
  const holders = [];
  fs.renameSync = (from, to) => {
    if (to === file) {
      try {
        holders.push(JSON.parse(fs.readFileSync(`${file}.lock`, "utf8")).pid);
      } catch (error) {
        holders.push(error?.code || "unparseable");
      }
    }
    return rename(from, to);
  };
  try {
    store.commitBoot({ reporter: captureReporter().reporter });
    store.set("slack.userToken", STORE_SLACK, { source: "connect" });
    store.setMany([{ key: "slack.userToken", value: CONNECT_A }, { key: "slack.appToken", value: PROC_APP }], { source: "connect" });
    store.unset(["slack.appToken"]);
  } finally {
    fs.renameSync = rename;
  }
  check("lock span: each of the 4 renames onto secrets.json (import, set, setMany, unset) ran while this process held secrets.json.lock",
    holders.length === 4 && holders.every((pid) => pid === process.pid), JSON.stringify(holders));
  check("lock span: the writes landed, no lock or temp file left",
    store.get("slack.userToken") === CONNECT_A && store.get("slack.appToken") === undefined && store.get("linear.apiKey") === FILE_LINEAR &&
    leftovers(dir).length === 0);
  observe(store);
}

// Writer processes over one secrets.json, released together: each sets its
// values round-robin over its keys, sleeping `gapMs` between sets and `holdMs`
// just before each rename onto secrets.json (under the lock: it widens the
// window between the re-read and the write). Each appends its name to `trace`
// at that rename and counts the EEXISTs it met taking the lock (its waits).
// The script goes in on stdin; it prints timings, counts, its log lines (pids
// only) and error codes.
function runWriters(root, { dir, sync, trace, writers, holdMs = 0, gapMs = 0 }) {
  const url = (rel) => JSON.stringify(pathToFileURL(path.join(ROOT_DIR, rel)).href);
  const script = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const { SCHEMA } = await import(${url("config/schema.js")});`,
    `const { createSecretStore } = await import(${url("config/secrets.js")});`,
    "const { dir, sync, trace, writer, count, keys, values, holdMs, gapMs } = JSON.parse(process.env.RACE);",
    'const file = path.join(dir, "secrets.json");',
    "const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
    "let waits = 0;",
    "const open = fs.openSync;",
    "fs.openSync = (target, ...rest) => {",
    "  try { return open(target, ...rest); } catch (error) {",
    '    if (error?.code === "EEXIST" && target === `${file}.lock`) waits += 1;',
    "    throw error;",
    "  }",
    "};",
    "const rename = fs.renameSync;",
    "fs.renameSync = (from, to) => {",
    "  if (to === file) { fs.appendFileSync(trace, writer); sleep(holdMs); }",
    "  return rename(from, to);",
    "};",
    "const lines = [];",
    'const push = (...args) => lines.push(args.map(String).join(" "));',
    "const log = { log: push, info: push, warn: push, error: push };",
    'const store = createSecretStore({ file, schema: SCHEMA, mode: "primary", stateDir: dir, refuseImportUnder: [], lockWaitMs: 10000, log });',
    'fs.writeFileSync(path.join(sync, writer), "");',
    "const until = Date.now() + 15000;",
    "while (fs.readdirSync(sync).length < count && Date.now() < until) sleep(1);",
    "const start = Date.now();",
    "try {",
    "  values.forEach((value, i) => {",
    '    store.set(keys[i % keys.length], value, { source: "cli" });',
    "    sleep(gapMs);",
    "  });",
    "  process.stdout.write(JSON.stringify({ start, end: Date.now(), waits, lines }));",
    "} catch (error) {",
    "  process.stdout.write(JSON.stringify({ error: String(error?.code), lines }));",
    "  process.exitCode = 1;",
    "}",
  ].join("\n");
  const count = Object.keys(writers).length;
  return Promise.all(Object.entries(writers).map(([writer, { keys, values }]) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module"], {
      cwd: root,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: root,
        RACE: JSON.stringify({ dir, sync, trace, writer, count, keys, values, holdMs, gapMs }),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      seen.push(out);
      let got = null;
      try {
        got = JSON.parse(out);
      } catch {
        got = null;
      }
      resolve({ writer, keys, status, got, out });
    });
    child.stdin.end(script);
  })));
}

// Two processes write one secrets.json at once, each set naming its own keys:
// with the lock and the re-read no update is lost. The writers must really
// interleave (one waited on the other, the lock changed hands more than once),
// or the check would prove nothing.
async function raceCases(root) {
  const dir = fresh(root, "race/state");
  const sync = fresh(root, "race/sync");
  const trace = path.join(root, "race", "trace");
  const file = path.join(dir, "secrets.json");
  writeSecrets(dir, { version: 1, secrets: { "not.a.key": entry(fake("", "race-stray")) }, futureField: { kept: true } });
  const values = (writer) => Array.from({ length: 20 }, (_, i) => fake("", `race-${writer}-${i}`));
  const results = await runWriters(root, {
    // gapMs beats config/file-lock.js LOCK_POLL_MS (20): a waiting writer polls
    // inside every gap, so the lock changes hands on any machine (with a 4 ms gap
    // a fast runner let one writer finish all 20 sets first, one handoff), and
    // holdMs keeps the lock busy a quarter of the time, so the writers collide.
    dir, sync, trace, holdMs: 10, gapMs: 30, writers: { a: { keys: KEYS.slice(0, 5), values: values("a") }, b: { keys: KEYS.slice(5), values: values("b") } },
  });
  const failed = results.filter((r) => r.status !== 0 || !r.got || r.got.error);
  check("race: both writer processes finished their 20 sets", failed.length === 0,
    failed.map((r) => `${r.writer}: exit ${r.status} ${r.out.replaceAll(MARK, "<mark>").slice(0, 300)}`).join("; "));
  const order = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
  const handoffs = [...order].filter((writer, i) => i > 0 && writer !== order[i - 1]).length;
  const waits = results.reduce((sum, r) => sum + (r.got?.waits ?? 0), 0);
  check("race: the writers interleaved (40 writes, a writer waited on the lock, it changed hands more than once)",
    order.length === 40 && waits >= 1 && handoffs >= 2, `writes ${order.length}, waits ${waits}, handoffs ${handoffs}: ${order}`);
  const doc = fs.existsSync(file) ? readDoc(file) : { secrets: {} };
  // Writer w's key k last got value i = 15 + k (20 sets round-robin over 5 keys).
  const lost = results.flatMap(({ writer, keys }) => keys.filter((key, k) =>
    doc.secrets[key]?.value !== fake("", `race-${writer}-${15 + k}`) || doc.secrets[key]?.source !== "cli"));
  check("race: no lost update (every key of both writers holds that writer's last value), the stray entry and top-level field kept",
    lost.length === 0 && same(doc.secrets["not.a.key"], entry(fake("", "race-stray"))) && same(doc.futureField, { kept: true }) &&
    Object.keys(doc.secrets).length === KEYS.length + 1, `lost: ${lost.join(",") || "none"}`);
  check("race: no lock or temp file left, secrets.json at 0600",
    leftovers(dir).length === 0 && listing(dir) === "secrets.json" && modeOf(file) === 0o600, listing(dir));
}

// Six processes find one stale lock (a dead pid, 11 s old) at once and each
// sets its own key: the guard lets exactly one replace it (one log line in
// all), no live lock is deleted (no update lost) and nothing is left.
async function breakerCases(root) {
  const dir = fresh(root, "breakers/state");
  const sync = fresh(root, "breakers/sync");
  const file = path.join(dir, "secrets.json");
  const pid = deadPid();
  plantLock(file, { pid, ageMs: 11_000 });
  const keys = KEYS.slice(0, 6);
  const writers = Object.fromEntries(keys.map((key, i) => [`w${i}`, { keys: [key], values: [fake("", `breaker-${i}`)] }]));
  const results = await runWriters(root, { dir, sync, trace: path.join(root, "breakers", "trace"), writers });
  const failed = results.filter((r) => r.status !== 0 || !r.got || r.got.error);
  const replacedLines = results.flatMap((r) => r.got?.lines ?? []).filter((line) => line.startsWith("[secrets] replaced"));
  check("breakers: all six writers finished, exactly one replaced the stale lock (one log line naming its pid)",
    failed.length === 0 && same(replacedLines, [`[secrets] replaced a stale secrets.json.lock (pid ${pid})`]),
    `${failed.length} failed; ${replacedLines.join(" | ")}`);
  const doc = fs.existsSync(file) ? readDoc(file) : { secrets: {} };
  const lost = keys.filter((key, i) => doc.secrets[key]?.value !== fake("", `breaker-${i}`));
  check("breakers: no update lost, no lock, guard or temp file left",
    lost.length === 0 && leftovers(dir).length === 0 && listing(dir) === "secrets.json", `lost: ${lost.join(",") || "none"}; ${listing(dir)}`);
}

function importLockCases(root) {
  const fileEnv = { LINEAR_API_KEY: FILE_LINEAR };
  // A CLI set between the load (missing) and commitBoot's import.
  {
    const dir = fresh(root, "import-appeared");
    const { store, lines, file } = build({ dir, fileEnv });
    check("import under the lock: the load saw no secrets.json", store.fileStatus() === "missing");
    build({ dir }).store.set("anthropic.adminKey", STORE_ANTHROPIC, { source: "cli" });
    const { reporter, problems } = captureReporter();
    const result = store.commitBoot({ reporter });
    check("import under the lock: the re-read finds it, the import is skipped (`[secrets] import skipped: secrets.json appeared`), no card",
      same(result, { status: "missing", imported: false, keys: [], skipped: "secrets.json appeared" }) && problems.length === 0 &&
      lines.includes("[secrets] import skipped: secrets.json appeared"), JSON.stringify(result));
    check("import under the lock: the CLI's file is kept as written and served (source store)",
      same(Object.keys(readDoc(file).secrets), ["anthropic.adminKey"]) && readDoc(file).secrets["anthropic.adminKey"].source === "cli" &&
      store.get("anthropic.adminKey") === STORE_ANTHROPIC && store.source("anthropic.adminKey") === "store" &&
      store.fileStatus() === "ok" && leftovers(dir).length === 0);
    observe(store);
  }
  // The lock held through the boot: skipped, logged, the boot goes on.
  {
    const dir = fresh(root, "import-locked");
    const { store, lines, file } = build({ dir, fileEnv, lockWaitMs: 40 });
    store.fileStatus();
    const lock = plantLock(file, { pid: otherLivePid });
    const before = fingerprint(lock);
    const result = store.commitBoot({ reporter: captureReporter().reporter });
    check("import with secrets.json.lock held: skipped, `[secrets] import skipped: secrets.json.lock is held (pid N)`, the sources line last",
      same(result, { status: "missing", imported: false, keys: [], skipped: `secrets.json.lock is held (pid ${otherLivePid})` }) &&
      lines.includes(`[secrets] import skipped: secrets.json.lock is held (pid ${otherLivePid})`) && lines.at(-1) === store.sourcesLine(),
      JSON.stringify(result));
    check("import with the lock held: no secrets.json, the lock untouched, the file layer still serves",
      !fs.existsSync(file) && fingerprint(lock) === before && store.get("linear.apiKey") === FILE_LINEAR);
    observe(store);
  }
}

// config.js in a child process: what it leaves in process.env, what a
// grandchild inherits, what readRow() serves, and SECRETS' sources. The
// script goes in on stdin (no long argv element); it prints names, sources
// and booleans only.
function childCases(root) {
  const dir = fresh(root, "child");
  const envFile = path.join(dir, "child.env");
  const childSlack = fake("xoxp-", "child-process");
  const childLinear = fake("lin_api_", "child-file");
  const childClientId = fake("", "child-client.apps.example.test");
  fs.writeFileSync(envFile, `LINEAR_API_KEY=${childLinear}\nGMAIL_OAUTH_CLIENT_ID=${childClientId}\n`, { mode: 0o600 });
  const url = (rel) => JSON.stringify(pathToFileURL(path.join(ROOT_DIR, rel)).href);
  const script = [
    'import { spawnSync } from "node:child_process";',
    'import fs from "node:fs";',
    `const c = await import(${url("config.js")});`,
    `const { readRow } = await import(${url("config/env.js")});`,
    `const { SCHEMA } = await import(${url("config/schema.js")});`,
    `const { credentialSpellings } = await import(${url("config/secrets.js")});`,
    // The schema's credential spellings, the names config.js deletes from
    // process.env (it exports no such list since 2.4a dropped APP_SECRET_ENV_KEYS).
    "const names = credentialSpellings(SCHEMA);",
    'const keys = ["slack.userToken", "linear.apiKey", "google.clientId"];',
    "const grandchild = spawnSync(process.execPath, [\"-e\", \"process.stdout.write(JSON.stringify(Object.keys(process.env)))\"], { encoding: \"utf8\" });",
    "let inherited = null;",
    "try { inherited = JSON.parse(grandchild.stdout).filter((name) => names.includes(name)); } catch {}",
    "const out = {",
    "  names,",
    "  left: names.filter((name) => process.env[name] !== undefined),",
    "  inherited,",
    '  readRowBlind: readRow("slack.userToken") === undefined && readRow("linear.apiKey") === undefined,',
    "  sources: Object.fromEntries(keys.map((key) => [key, c.SECRETS.source(key)])),",
    `  viewServesProcess: c.SECRETS.view().SLACK_API_TOKEN === ${JSON.stringify(childSlack)},`,
    `  fileServed: c.SECRETS.get("linear.apiKey") === ${JSON.stringify(childLinear)},`,
    "  stateDirEntries: fs.readdirSync(c.STATE_DIR),",
    '  writeApi: c.SECRETS.setRuntime === undefined && ["set", "setMany", "unset", "overriddenBy"].every((k) => typeof c.SECRETS[k] === "function"),',
    "};",
    'process.stdout.write("\\n" + JSON.stringify(out) + "\\n");',
  ].join("\n");

  for (const mode of ["dev", "primary"]) {
    const home = fresh(root, `child-${mode}/home`);
    const stateDir = fresh(root, `child-${mode}/state`);
    const run = spawnSync(process.execPath, ["--input-type=module"], {
      cwd: home,
      input: script,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: home,
        SCRIPTORIUM_ENV_FILES: envFile,
        SCRIPTORIUM_STATE_DIR: stateDir,
        SCRIPTORIUM_MODE: mode,
        SLACK_API_TOKEN: childSlack,
      },
    });
    const output = `${run.stdout || ""}${run.stderr || ""}`;
    let got = null;
    try {
      got = JSON.parse((run.stdout || "").trim().split("\n").at(-1));
    } catch {
      got = null;
    }
    const failure = got ? "" : `exit ${run.status}: ${output.replaceAll(MARK, "<mark>").slice(0, 600)}`;
    check(`child (${mode}): config.js loads and reports`, got !== null, failure);
    if (!got) continue;
    check(`child (${mode}): the schema's credential spellings are the 11 names, none left in process.env`,
      got.names.length === 11 && same([...got.names].sort(), [...NAMES].sort()) && same(got.left, []), got.left.join(", "));
    check(`child (${mode}): a grandchild spawned with the inherited env sees none of the 11 names`,
      Array.isArray(got.inherited) && got.inherited.length === 0, JSON.stringify(got.inherited));
    check(`child (${mode}): config/env.js readRow("slack.userToken") and readRow("linear.apiKey") are undefined`, got.readRowBlind);
    const want = mode === "primary"
      ? { "slack.userToken": "process", "linear.apiKey": "file", "google.clientId": "file" }
      : { "slack.userToken": "process", "linear.apiKey": "none", "google.clientId": "none" };
    check(`child (${mode}): SECRETS sources ${JSON.stringify(want)}`, same(got.sources, want), JSON.stringify(got.sources));
    check(`child (${mode}): the view serves the launched SLACK_API_TOKEN; the env file's key ${mode === "primary" ? "is" : "is not"} served`,
      got.viewServesProcess === true && got.fileServed === (mode === "primary"));
    check(`child (${mode}): config.js load and SECRETS reads wrote nothing in the state dir`,
      same(got.stateDirEntries, []) && listing(stateDir) === "", got.stateDirEntries.join(","));
    check(`child (${mode}): SECRETS has set, setMany, unset and overriddenBy, no setRuntime`, got.writeApi === true);
    check(`child (${mode}): its stdout and stderr carry no credential value`, !output.includes(MARK));
  }
}

// Disconnect's two helpers (phase 2 increment 2.7): the plan and the scrub of
// secrets.json's copies. Values here are not credential-shaped.
function disconnectCases(root) {
  const linear = fake("", "disconnect-linear");
  const admin = fake("", "disconnect-admin");
  const user = fake("", "disconnect-user");
  check("plan: every integration's keys are schema keys, google's client not among them",
    Object.values(DISCONNECT_KEYS).flat().every((key) => KEYS.includes(key)) &&
      same(DISCONNECT_KEYS.google, ["google.refreshToken"]) && DISCONNECT_KEYS.slack.includes("slack.relayToken"));
  const envFile = path.join(fresh(root, "disconnect/env"), "fixture.env");
  fs.writeFileSync(envFile, `LINEAR_API_KEY=${linear}\n`, { mode: 0o600 });
  const planned = build({
    dir: fresh(root, "disconnect/plan"),
    processEnv: { ANTHROPIC_ADMIN_KEY: admin, GMAIL_OAUTH_CLIENT_ID: "" },
    fileEnv: { LINEAR_API_KEY: linear },
    envFiles: [envFile],
  }).store;
  const google = disconnectPlan(planned, "google");
  const forget = disconnectPlan(planned, "google", { forgetClient: true });
  check("plan: google adds its client only with forgetClient",
    same(google.keys, ["google.refreshToken"]) && same(forget.keys, ["google.refreshToken", "google.clientId", "google.clientSecret"]));
  check("plan: a blank env value is no conflict (google is clear)", google.overridden.length === 0 && forget.overridden.length === 0);
  const anthropic = disconnectPlan(planned, "anthropic");
  check("plan: a process value is overridden (source process, its name, file null)",
    anthropic.overridden.length === 1 && anthropic.overridden[0].source === "process" &&
      anthropic.overridden[0].name === "ANTHROPIC_ADMIN_KEY" && anthropic.overridden[0].file === null);
  const fromFile = disconnectPlan(planned, "linear");
  check("plan: an env-file value is overridden (source file, the file that sets it)",
    fromFile.overridden.length === 1 && fromFile.overridden[0].source === "file" && fromFile.overridden[0].file === envFile);
  check("plan: an unknown id (or an inherited name) has no plan",
    disconnectPlan(planned, "fixture-unknown") === null && disconnectPlan(planned, "toString") === null);

  const dir = fresh(root, "disconnect/scrub");
  const doc = (secrets) => ({ version: 1, note: "kept", secrets });
  const both = { "linear.apiKey": entry(linear), "slack.userToken": entry(user) };
  writeSecrets(dir, doc({ "slack.userToken": entry(user) }));
  const write = (rel, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof text === "string" ? text : JSON.stringify(text), { mode });
  };
  write("secrets.json.corrupt-1", doc(both));
  write("backups/secrets.json.v1.a", doc(both));
  write("backups/secrets.json.v1.b", doc({ "slack.userToken": entry(user) }));
  write("backups/secrets.json.v1.c", "{not json");
  write("backups/secrets.json.v1.d", { version: 1, secrets: [linear] });
  write("backups/usage.json.v1.a", doc(both));
  write("slack-notifications.json.corrupt-1", doc(both));
  const outside = path.join(fresh(root, "disconnect/outside"), "copy.json");
  fs.writeFileSync(outside, JSON.stringify(doc(both)), { mode: 0o600 });
  fs.symlinkSync(outside, path.join(dir, "backups/secrets.json.v1.e"));
  const at = (rel) => path.join(dir, rel);
  const untouched = ["secrets.json", "backups/secrets.json.v1.b", "backups/secrets.json.v1.c", "backups/secrets.json.v1.d",
    "backups/usage.json.v1.a", "slack-notifications.json.corrupt-1"].map((rel) => [rel, fingerprint(at(rel))]);
  const outsideSha = sha(outside);
  const { store, lines } = build({ dir, lockWaitMs: 60 });
  const result = store.scrubCopies(["linear.apiKey"]);
  check("scrub: the copies holding the key are rewritten, by their path under the state dir",
    same(result.scrubbed, ["secrets.json.corrupt-1", "backups/secrets.json.v1.a"]), JSON.stringify(result.scrubbed));
  check("scrub: an unparsable copy, a non-object secrets and a symlink are listed, never rewritten",
    same(result.unscrubbed, ["backups/secrets.json.v1.c", "backups/secrets.json.v1.d", "backups/secrets.json.v1.e"]) &&
      sha(outside) === outsideSha && fs.lstatSync(at("backups/secrets.json.v1.e")).isSymbolicLink(),
    JSON.stringify(result.unscrubbed));
  const scrubbedDoc = readDoc(at("backups/secrets.json.v1.a"));
  check("scrub: a rewritten copy keeps every other entry and field, at 0600",
    same(Object.keys(scrubbedDoc.secrets), ["slack.userToken"]) && scrubbedDoc.note === "kept" && scrubbedDoc.version === 1 &&
      modeOf(at("backups/secrets.json.v1.a")) === 0o600 && modeOf(at("secrets.json.corrupt-1")) === 0o600 &&
      !Object.hasOwn(readDoc(at("secrets.json.corrupt-1")).secrets, "linear.apiKey"));
  check("scrub: secrets.json itself, a copy without the key and every other file are untouched",
    untouched.every(([rel, before]) => fingerprint(at(rel)) === before));
  check("scrub: no lock or temp file left, nothing logged",
    leftovers(dir).length === 0 && leftovers(at("backups")).length === 0 && lines.length === 0, lines.join(" | "));
  check("scrub: a second run finds nothing to rewrite", store.scrubCopies(["linear.apiKey"]).scrubbed.length === 0);
  check("scrub: an empty list is a 400 and an unknown key throws (as unset does), before any read",
    isError(caught(() => store.scrubCopies([])), "secrets-value", 400) &&
      /unknown key fixture\.unknown/.test(caught(() => store.scrubCopies(["fixture.unknown"]))?.message || ""));
  const lock = plantLock(path.join(dir, "secrets.json"), { pid: otherLivePid, ageMs: 0 });
  check("scrub: a held lock is a 503 secrets-locked", isError(caught(() => store.scrubCopies(["slack.userToken"])), "secrets-locked", 503) &&
    Object.hasOwn(readDoc(at("backups/secrets.json.v1.a")).secrets, "slack.userToken"));
  fs.rmSync(lock);
  const flat = fresh(root, "disconnect/flat");
  fs.writeFileSync(path.join(flat, "backups"), "not a directory");
  check("scrub: a `backups` that is not a directory is listed as such",
    same(build({ dir: flat }).store.scrubCopies(["linear.apiKey"]), { scrubbed: [], unscrubbed: ["backups"] }));
  observe(store);
}

async function main() {
  const root = tmpDir("secret-store", { reap: true });
  try {
    shapeCases();
    layerCases(root);
    suppressCases(root);
    viewCases(root);
    constructionCases(root);
    importCases(root);
    refusalCases(root);
    corruptCases(root);
    newerCases(root);
    entryCases(root);
    writeCases(root);
    valueCases(root);
    overrideCases(root);
    failedWriteCases(root);
    lockCases(root);
    guardCases(root);
    lockSpanCases(root);
    await raceCases(root);
    await breakerCases(root);
    importLockCases(root);
    disconnectCases(root);
    const leaked = seen.filter((text) => text.includes(MARK));
    check(`no log line, error, problem, card, status(), sourcesLine(), meta(), view rendering or child output carries a value (${seen.length} scanned)`,
      seen.length > 0 && leaked.length === 0, `${leaked.length} leaked`);
    childCases(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  finish("probe-secret-store");
}

await main();
