#!/usr/bin/env node
// probe-notif-settings.mjs: STATE_DIR/settings.json and the /api/settings
// routes (phase 2 increment 2.9a) and the server's gating on them (2.9b;
// docs/agents/settings.md): the credential-backed integrations' keys apply at
// once, every other settings row from the next restart.
//
// One isolated server (bootNotifServer), its env files a fixture (the
// checkout's .env.local is never read by it) holding one flag line, and a
// Linear key and a Slack user token seeded in secrets.json (probe-lib's
// `secrets`), across restarts:
//   - First run (`settings: null`, a fresh state dir: no workspaces.json):
//     the boot creates a 0600 settings.json, migratedFrom first-run,
//     onboarding owed (completedAt null, /api/config.firstRun true); the four
//     credential-backed integrations are on exactly when their credential
//     resolves (Linear from the store; Gmail and Calendar blank: off; Slack
//     off although its token is stored, because the creation runs after the
//     upstream guard (2.11; Linear's URL is a loopback, Slack's the real
//     API): the status row reads `suppressed`, never `store`),
//     every other row its schema default (reportWatch on); the creation and
//     boot log lines.
//   - GET /api/settings: version, migratedFrom, firstRun, and a row per
//     settings key (value, stored, source, overriddenBy, restartRequired).
//   - PATCH: 415 json-required (text/plain, no body); 400 invalid-request
//     (malformed JSON, an array, {}), setting-unknown, setting-invalid; 409
//     setting-overridden for a key probe-lib blanks (process) and one the
//     fixture env file sets (file, naming the file), all or nothing (a valid
//     key beside it is not applied), each refusal the HTTP kit's envelope
//     ({ok: false, code, error}); a foreign Origin is the trust wall's 403.
//     None of them writes settings.json (sha256 unchanged). A 200 answers
//     changed + restartRequired (none for the integrations' keys) + the live
//     values, /api/config.integrations follows at once while
//     /api/config.features waits for a restart, and the 250 ms save lands
//     (0600, nothing left beside it); `null` unsets.
//   - A PATCH then an immediate restart (inside the 250 ms debounce): the
//     restarted server serves the value from settings.json, and the stopped
//     server's lifecycle flushed it (no `[lifecycle] backstop flushed
//     settings` line).
//   - A plain restart keeps the patched file and its first-run creation; a
//     restart with SCRIPTORIUM_TASKS=1 in the launched env answers 409
//     setting-overridden for features.tasks (name, source, keys) and leaves
//     settings.json byte-identical.
//   - Adopt-current: settings.json removed while workspaces.json exists, a
//     boot with SCRIPTORIUM_TASKS=1: migratedFrom adopt-current, completedAt
//     set, firstRun false on THAT boot, features.tasks stored from the env,
//     Linear on and Slack off from the credentials.
//   - GET /api/settings/status: one row per integrations.*.enabled key (the
//     four with configured, credentialSource and health, the rest null), the
//     agent binaries, paths, instance, settings meta, diagnostics and the
//     state-file problems; live-snapshot.mjs's settingsStatus reduces those
//     rows to {id, enabled, configured, credentialSource}, and a snapshot
//     from before 2.9a diffs against it only under settingsStatus; no
//     response, log line or state file other than secrets.json carries the
//     seeded key.
//   - Gating (2.9b), a second server talking only to a loopback fake (Slack's
//     Web API and Socket Mode, Linear GraphQL; every request recorded), booted
//     with Slack and Linear seeded and turned off: no request and no socket
//     reach the fake; the Slack and Linear status and list routes answer
//     {configured: false, disabled: true} (a list that needs the token: the
//     401 not_configured marked disabled; a Linear mark-read: 409
//     integration-disabled), a seeded Linear cache item is not ingested and
//     neither raises a degraded or health card. PATCH Linear on: it reads
//     with no restart; off again: disabled. A Linear Connect whose key write
//     fails (secrets.json.lock held) answers 503 and puts Linear back off
//     (live and in settings.json). Slack Connect turns Slack on and
//     opens the socket; PATCH off closes it, on reopens it; Disconnect turns
//     it off (`settings.disabled`) and closes it (the slack plugin, 3.20a:
//     its manifest's liveSetting keeps it registered while settings.json says
//     off). With SCRIPTORIUM_SLACK=0 launched the plugin is off, so Slack
//     Connect answers its 503 plugin_disabled stub naming the line, with
//     secrets.json byte-identical and no request to the fake; Linear Connect
//     with SCRIPTORIUM_LINEAR=0 answers the linear plugin's 503 stub the same
//     way (3.11; a 409 setting-overridden before). A PATCHed flag
//     row (features.tasks) answers restartRequired, changes nothing until a
//     restart, then applies (`[features]` reads tasks=on(settings)); a PATCHed
//     prReviews keeps its isolated wall (off, no-fixture).
//   - Gating, Google: a third server, a Google sign-in seeded, Gmail and
//     Calendar turned off: no request reaches the fake's token, Gmail or
//     Calendar endpoints; /api/gmail/notifications and /api/gcal/events
//     answer {configured: false, disabled: true} keeping `setup`; Gmail
//     mark-read and trash answer 409 integration-disabled; seeded Gmail and
//     Calendar cache items are not ingested, with no degraded or health card.
//     A consent without the Calendar scope turns only Gmail on (it reads at
//     once, Calendar stays disabled); PATCH Gmail off; a consent with the
//     scope turns both on (Calendar reads). With SCRIPTORIUM_GMAIL=0 and
//     SCRIPTORIUM_GCAL=0 launched, /api/gmail/connect and /auth/start answer
//     409 naming the line, nothing stored and no upstream call.
//   - The checkout's .env.local and the fixture env file keep their sha256.
//
// Never touches the live :3777 server or a real upstream.
// Run: node scripts/probe-notif-settings.mjs (probe-notif-all.sh settings)
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import http from "node:http";
import { WebSocketServer } from "ws";

import { diffSnapshots, takeSnapshot } from "./live-snapshot.mjs";
import { bootNotifServer, check, finish, listNotifs, sleep, sourceCache } from "./notif-probe-lib.mjs";
import { PROBE_DEFAULT_SETTINGS, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = "zq29asettingsfixture";
const LINEAR_KEY = `lin_api_${MARKER}one`;
const SLACK_TOKEN = `xoxp-fixture-${MARKER}two`;
const CREDENTIAL_IDS = ["slack", "linear", "gmail", "gcal"];

const scrub = (text) => String(text).replace(new RegExp(`\\S*${MARKER}\\S*`, "g"), "<fake value>");
const detail = (value) => scrub(JSON.stringify(value)).slice(0, 400);

// --- fixtures ------------------------------------------------------------------
const fixtureRoot = tmpDir("settings", { reap: true });
const fixtureEnv = path.join(fixtureRoot, "fixture.env");
// One flag line: the file layer that decides agents.fork.enabled (not an
// integration row: those read a file line on the primary only, 2.11).
fs.writeFileSync(fixtureEnv, "# probe-notif-settings: the server's only env file\nSCRIPTORIUM_AGENT_FORK=0\n");
const checkoutEnvLocal = path.join(ROOT_DIR, ".env.local");
const sha256 = (file) => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const checkoutBefore = sha256(checkoutEnvLocal);
const fixtureBefore = sha256(fixtureEnv);

const bodies = [];
let harness = null;

async function request(method, route, { body, raw, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] ??= "application/json";
    init.body = JSON.stringify(body);
  } else if (raw !== undefined) {
    init.body = raw;
  }
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`, init);
  const text = await response.text();
  bodies.push({ where: `${method} ${route}`, text });
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* HTML or empty */
  }
  return { status: response.status, json, text };
}
const get = (route) => request("GET", route);
const post = (route, body) => request("POST", route, { body });
const patch = (body, opts = {}) => request("PATCH", "/api/settings", { body, ...opts });

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(harness.settingsFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const settingsSha = () => sha256(harness.settingsFile);
const modeOf = (file) => fs.statSync(file).mode & 0o777;
const strays = () => fs.readdirSync(harness.stateDir).filter((name) => name.startsWith("settings.json") && name !== "settings.json");
const rowOf = (settings, key) => settings?.rows?.find((row) => row.key === key) || null;
const stored = (doc, key) => key.split(".").reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), doc);
// The last boot's lines from config/settings.js.
const settingsLines = () => harness.logs().split("\n").filter((line) => line.includes("[settings]"));
async function settled(predicate, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await sleep(50);
  return predicate();
}

try {
  // --- first run --------------------------------------------------------------
  harness = await bootNotifServer(
    {
      REPORT_VIEWER_ENV_FILES: fixtureEnv,
      // A loopback Linear URL keeps the stored key past the upstream guard
      // (nothing listens: the reads fail closed). The Gmail blanks keep a
      // shell export out of the launched env.
      SCRIPTORIUM_LINEAR_API_URL: "http://127.0.0.1:9/graphql",
      GMAIL_OAUTH_CLIENT_ID: "",
      GMAIL_OAUTH_CLIENT_SECRET: "",
    },
    { settings: null, secrets: { "linear.apiKey": LINEAR_KEY, "slack.userToken": SLACK_TOKEN } },
  );
  const created = readSettings();
  check("first run: the boot creates settings.json (0600, version 1, migratedFrom first-run, completedAt null)",
    created?.version === 1 && created.migratedFrom === "first-run" && created.onboarding?.completedAt === null &&
      modeOf(harness.settingsFile) === 0o600,
    detail({ migratedFrom: created?.migratedFrom, onboarding: created?.onboarding }));
  check("  the four credential-backed integrations are on exactly when their credential resolves (Linear only)",
    CREDENTIAL_IDS.every((id) => stored(created, `integrations.${id}.enabled`) === (id === "linear")),
    detail(created?.integrations));
  check("  every other row is its schema default (reportWatch on, prReviews and tasks off)",
    stored(created, "integrations.reportWatch.enabled") === true && stored(created, "integrations.prReviews.enabled") === false &&
      stored(created, "features.tasks") === false,
    detail({ reportWatch: stored(created, "integrations.reportWatch.enabled"), tasks: stored(created, "features.tasks") }));
  check("  it logs the creation and the boot line",
    settingsLines().some((line) => line.includes("created settings.json (first-run)")) &&
      settingsLines().some((line) => /\[settings\] first-run firstRun=true overridden=\d+/.test(line)),
    detail(settingsLines()));
  const firstSlack = (await get("/api/settings/status")).json?.integrations?.find((row) => row.id === "slack");
  check("  the creation ran after the upstream guard: a stored Slack token wrote slack false, its status row reads suppressed",
    stored(created, "integrations.slack.enabled") === false && firstSlack?.credentialSource === "suppressed" && firstSlack.configured === false,
    detail({ slack: stored(created, "integrations.slack.enabled"), firstSlack }));
  const config1 = (await get("/api/config")).json;
  check("  /api/config: firstRun true, integrations {id: {enabled}} with Linear on and Slack off",
    config1?.firstRun === true && config1.integrations?.linear?.enabled === true && config1.integrations?.slack?.enabled === false &&
      Object.values(config1.integrations).every((v) => Object.keys(v).join() === "enabled"),
    detail({ firstRun: config1?.firstRun, integrations: config1?.integrations }));

  // --- GET /api/settings ----------------------------------------------------------
  const view = (await get("/api/settings")).json;
  const linearRow = rowOf(view, "integrations.linear.enabled");
  const blankRow = rowOf(view, "agents.codexModel");
  check("GET /api/settings: version 1, migratedFrom first-run, firstRun true, a row per settings key",
    view?.version === 1 && view.migratedFrom === "first-run" && view.firstRun === true && view.onboarding?.completedAt === null &&
      Array.isArray(view.rows) && view.rows.length >= 31 && new Set(view.rows.map((row) => row.key)).size === view.rows.length,
    detail({ version: view?.version, migratedFrom: view?.migratedFrom, rows: view?.rows?.length }));
  check("  a stored row reads source settings, its value and stored value; an integration's key needs no restart (2.9b)",
    linearRow?.source === "settings" && linearRow.value === true && linearRow.stored === true && linearRow.overriddenBy === null &&
      linearRow.env === "SCRIPTORIUM_LINEAR" && linearRow.restartRequired === false && linearRow.type === "bool" &&
      rowOf(view, "features.tasks")?.restartRequired === true,
    detail({ linearRow, tasks: rowOf(view, "features.tasks")?.restartRequired }));
  check("  a row probe-lib blanks reads source process, overridden by its spelling",
    blankRow?.source === "process" && /CODEX_MODEL$/.test(blankRow.overriddenBy || ""), detail(blankRow));
  check("  the fixture env file's line reads source file",
    rowOf(view, "agents.fork.enabled")?.source === "file", detail(rowOf(view, "agents.fork.enabled")));

  // --- PATCH: refusals write nothing --------------------------------------------
  const before = settingsSha();
  const refusals = [
    ["text/plain", () => request("PATCH", "/api/settings", { raw: '{"integrations.slack.enabled":true}', headers: { "content-type": "text/plain" } }), 415, "json-required"],
    ["no body", () => request("PATCH", "/api/settings"), 415, "json-required"],
    ["malformed JSON", () => request("PATCH", "/api/settings", { raw: "{nope", headers: { "content-type": "application/json" } }), 400, "invalid-request"],
    ["an array", () => patch([{ "integrations.slack.enabled": true }]), 400, "invalid-request"],
    ["an empty object", () => patch({}), 400, "invalid-request"],
    ["an unknown key", () => patch({ "integrations.nope.enabled": true }), 400, "setting-unknown"],
    ["a non-settings row", () => patch({ "linear.apiKey": "x" }), 400, "setting-unknown"],
    ["an invalid value", () => patch({ "integrations.slack.enabled": "maybe" }), 400, "setting-invalid"],
  ];
  for (const [label, send, status, code] of refusals) {
    const res = await send();
    check(`PATCH ${label}: ${status} ${code} in the envelope`,
      res.status === status && res.json?.ok === false && res.json.code === code && typeof res.json.error === "string" && res.json.error !== "",
      detail({ status: res.status, body: res.json ?? res.text.slice(0, 80) }));
  }
  const blanked = await patch({ "integrations.slack.enabled": true, "agents.codexModel": "fixture-model" });
  check("PATCH a key probe-lib blanks (beside a valid one): 409 setting-overridden, source process, keys name only it",
    blanked.status === 409 && blanked.json?.code === "setting-overridden" && blanked.json.source === "process" &&
      /CODEX_MODEL$/.test(blanked.json.name || "") && JSON.stringify(blanked.json.keys) === '["agents.codexModel"]' &&
      blanked.json.error.includes(blanked.json.name),
    detail({ status: blanked.status, body: blanked.json }));
  const filed = await patch({ "agents.fork.enabled": true });
  check("PATCH a key the env file sets: 409 setting-overridden, source file, the sentence names the file",
    filed.status === 409 && filed.json?.code === "setting-overridden" && filed.json.source === "file" &&
      filed.json.name === "SCRIPTORIUM_AGENT_FORK" && filed.json.error.includes(fixtureEnv),
    detail({ status: filed.status, body: filed.json }));
  const foreign = await patch({ "integrations.slack.enabled": true }, { headers: { origin: "http://elsewhere.example" } });
  check("PATCH from a foreign Origin: the trust wall's 403", foreign.status === 403, `status ${foreign.status}`);
  await sleep(400); // past the save debounce: a refusal that armed it would show
  check("  no refusal wrote settings.json (sha256 unchanged), and all or nothing: Slack still off",
    settingsSha() === before && (await get("/api/config")).json?.integrations?.slack?.enabled === false);

  // --- PATCH 200 --------------------------------------------------------------------
  const featuresBefore = JSON.stringify(config1.features);
  const ok = await patch({ "integrations.slack.enabled": true, "integrations.gcal.enabled": true });
  check("PATCH 200: changed, restartRequired (none: the integrations' keys apply at once) and the live values",
    ok.status === 200 && ok.json?.ok === true &&
      JSON.stringify([...ok.json.changed].sort()) === '["integrations.gcal.enabled","integrations.slack.enabled"]' &&
      JSON.stringify(ok.json.restartRequired) === "[]" &&
      ok.json.values?.["integrations.slack.enabled"] === true && ok.json.values?.["integrations.gcal.enabled"] === true,
    detail({ status: ok.status, body: ok.json }));
  const config2 = (await get("/api/config")).json;
  check("  /api/config.integrations follows at once; /api/config.features is unchanged (flags wait for a restart)",
    config2?.integrations?.slack?.enabled === true && config2.integrations.gcal?.enabled === true &&
      JSON.stringify(config2.features) === featuresBefore);
  const saved = await settled(() => stored(readSettings(), "integrations.slack.enabled") === true);
  check("  the save lands: settings.json 0600 with both, nothing left beside it",
    saved && stored(readSettings(), "integrations.gcal.enabled") === true && modeOf(harness.settingsFile) === 0o600 && strays().length === 0,
    detail({ saved, strays: strays() }));
  const same = await patch({ "integrations.slack.enabled": true });
  check("  the same value again: 200, nothing changed", same.status === 200 && same.json?.changed?.length === 0, detail(same.json));
  const unset = await patch({ "integrations.gcal.enabled": null });
  const unsetSaved = await settled(() => stored(readSettings(), "integrations.gcal.enabled") === undefined);
  check("  null unsets: the key leaves settings.json and resolves to its default (off)",
    unset.status === 200 && unset.json?.values?.["integrations.gcal.enabled"] === false && unsetSaved &&
      rowOf((await get("/api/settings")).json, "integrations.gcal.enabled")?.source === "default",
    detail({ status: unset.status, body: unset.json, unsetSaved }));

  // --- restarts ---------------------------------------------------------------------
  // Inside the debounce: only the lifecycle's settings stop/flush writes it
  // before exit (the exit backstop would log that it had to).
  const logMark = harness.logs().length;
  const quick = await patch({ "integrations.gcal.enabled": true });
  await harness.restart({});
  const sinceQuick = harness.logs().slice(logMark);
  const quickView = (await get("/api/settings")).json;
  check("a PATCH then an immediate restart: the restarted server serves it from settings.json; no backstop flush in the stopped server",
    quick.status === 200 && rowOf(quickView, "integrations.gcal.enabled")?.value === true &&
      rowOf(quickView, "integrations.gcal.enabled")?.source === "settings" && stored(readSettings(), "integrations.gcal.enabled") === true &&
      !sinceQuick.includes("[lifecycle] backstop flushed settings") && sinceQuick.includes("[shutdown]"),
    detail({ status: quick.status, row: rowOf(quickView, "integrations.gcal.enabled"),
      backstop: sinceQuick.split("\n").filter((line) => line.includes("[lifecycle]")) }));
  const patched = settingsSha();
  await harness.restart({});
  const view2 = (await get("/api/settings")).json;
  check("a plain restart keeps the patched settings.json and its first-run creation",
    settingsSha() === patched && view2?.migratedFrom === "first-run" && view2.firstRun === true &&
      rowOf(view2, "integrations.slack.enabled")?.value === true && rowOf(view2, "integrations.slack.enabled")?.source === "settings",
    detail({ migratedFrom: view2?.migratedFrom, slack: rowOf(view2, "integrations.slack.enabled") }));

  await harness.restart({ SCRIPTORIUM_TASKS: "1" });
  const tasks = await patch({ "features.tasks": false });
  await sleep(400);
  check("with SCRIPTORIUM_TASKS=1 launched: PATCH features.tasks is 409 setting-overridden, settings.json byte-identical",
    tasks.status === 409 && tasks.json?.code === "setting-overridden" && tasks.json.source === "process" &&
      tasks.json.name === "SCRIPTORIUM_TASKS" && JSON.stringify(tasks.json.keys) === '["features.tasks"]' &&
      /SCRIPTORIUM_TASKS/.test(tasks.json.error) && settingsSha() === patched,
    detail({ status: tasks.status, body: tasks.json }));
  const tasksRow = rowOf((await get("/api/settings")).json, "features.tasks");
  check("  its row: value true from the env, stored false, overriddenBy SCRIPTORIUM_TASKS",
    tasksRow?.value === true && tasksRow.stored === false && tasksRow.source === "process" && tasksRow.overriddenBy === "SCRIPTORIUM_TASKS",
    detail(tasksRow));

  // --- adopt-current ------------------------------------------------------------------
  await harness.stop();
  const workspacesFile = path.join(harness.stateDir, "workspaces.json");
  if (!fs.existsSync(workspacesFile)) fs.writeFileSync(workspacesFile, '{"version":1,"workspaces":[]}\n');
  fs.rmSync(harness.settingsFile);
  await harness.start({ SCRIPTORIUM_TASKS: "1" }, { settings: null });
  const adopted = readSettings();
  check("adopt-current (workspaces.json, no settings.json): migratedFrom adopt-current, completedAt set, 0600",
    adopted?.migratedFrom === "adopt-current" && !Number.isNaN(Date.parse(adopted.onboarding?.completedAt)) &&
      modeOf(harness.settingsFile) === 0o600 && settingsLines().some((line) => line.includes("created settings.json (adopt-current)")),
    detail({ migratedFrom: adopted?.migratedFrom, onboarding: adopted?.onboarding }));
  check("  rows from what this boot runs on: features.tasks from the env, Linear on and Slack off from the credentials",
    stored(adopted, "features.tasks") === true && stored(adopted, "integrations.linear.enabled") === true &&
      stored(adopted, "integrations.slack.enabled") === false && stored(adopted, "integrations.reportWatch.enabled") === true,
    detail({ tasks: stored(adopted, "features.tasks"), integrations: adopted?.integrations }));
  const config3 = (await get("/api/config")).json;
  check("  firstRun false on that same boot; /api/config.integrations from the creation",
    config3?.firstRun === false && config3.integrations?.linear?.enabled === true && config3.integrations?.slack?.enabled === false,
    detail({ firstRun: config3?.firstRun, integrations: config3?.integrations }));

  // --- GET /api/settings/status ------------------------------------------------------
  const status = (await get("/api/settings/status")).json;
  const ids = (status?.integrations || []).map((row) => row.id);
  const enabledKeys = (view?.rows || []).map((row) => /^integrations\.([^.]+)\.enabled$/.exec(row.key)?.[1]).filter(Boolean);
  const linearStatus = status?.integrations?.find((row) => row.id === "linear");
  const slackStatus = status?.integrations?.find((row) => row.id === "slack");
  check("GET /api/settings/status: one row per integrations.*.enabled key, in schema order",
    ids.length >= 18 && JSON.stringify(ids) === JSON.stringify(enabledKeys) && CREDENTIAL_IDS.every((id) => ids.includes(id)),
    detail(ids));
  check("  the credential-backed rows: Linear configured from the store, Slack suppressed and not configured",
    linearStatus?.enabled === true && linearStatus.configured === true && linearStatus.credentialSource === "store" &&
      slackStatus?.configured === false && slackStatus.credentialSource === "suppressed" &&
      CREDENTIAL_IDS.every((id) => Object.hasOwn(status.integrations.find((row) => row.id === id), "health")),
    detail({ linearStatus, slackStatus }));
  check("  every other row carries null configured, credentialSource and health",
    status.integrations.filter((row) => !CREDENTIAL_IDS.includes(row.id))
      .every((row) => typeof row.enabled === "boolean" && row.configured === null && row.credentialSource === null && row.health === null));
  check("  agents, paths, instance, settings meta, diagnostics and state-file problems",
    ["claude", "codex", "cursor"].every((k) => typeof status.agents?.[k] === "string") &&
      fs.realpathSync(status.paths?.stateDir || "/nonexistent") === fs.realpathSync(harness.stateDir) &&
      ["root", "workspacesDir", "backupsDir", "reportsDir"].every((k) => Object.hasOwn(status.paths, k)) &&
      status.instance?.mode === "probe" && String(status.instance.port) === String(harness.port) &&
      status.settings?.migratedFrom === "adopt-current" && status.settings.firstRun === false && status.settings.newer === false &&
      Array.isArray(status.diagnostics) && Array.isArray(status.stateFiles),
    detail({ agents: Object.keys(status?.agents || {}), instance: status?.instance, settings: status?.settings }));

  // --- live-snapshot.mjs's settingsStatus -----------------------------------------------
  const snapshot = await takeSnapshot({ port: harness.port, stateDir: harness.stateDir });
  const reduced = status.integrations
    .map(({ id, enabled, configured, credentialSource }) => ({ id, enabled, configured, credentialSource }))
    .sort((a, b) => a.id.localeCompare(b.id));
  check("live-snapshot: settingsStatus is the status rows as {id, enabled, configured, credentialSource}, sorted by id",
    JSON.stringify(snapshot.settingsStatus) === JSON.stringify(reduced), detail(snapshot.settingsStatus?.slice?.(0, 2)));
  const { settingsStatus: _rows, ...older } = snapshot;
  const added = diffSnapshots(older, snapshot);
  check("  a snapshot from before 2.9a diffs as each added row's path, all covered by --allow settingsStatus",
    added.length === reduced.length * 3 && added.every((c) => c.before === "(absent)" && /^settingsStatus\[/.test(c.path)) &&
      diffSnapshots(older, snapshot, ["settingsStatus"]).every((c) => c.allowed),
    detail(added.slice(0, 2)));

  // --- no credential anywhere but secrets.json ----------------------------------------
  const leaks = [];
  if (harness.logs().includes(MARKER)) leaks.push("server output");
  for (const { where, text } of bodies) if (text.includes(MARKER)) leaks.push(`${where} response`);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && file !== harness.secretsFile) {
        try {
          if (fs.readFileSync(file).includes(MARKER)) leaks.push(path.relative(harness.stateDir, file));
        } catch {
          /* renamed away meanwhile */
        }
      }
    }
  };
  walk(harness.stateDir);
  check("no response, server output or state file other than secrets.json carries the seeded key", leaks.length === 0, leaks.join(", "));
} catch (error) {
  check("probe ran to completion", false, scrub(error.stack || error.message));
} finally {
  await harness?.shutdown();
}

// --- gating (2.9b): a second server, Slack and Linear seeded and turned off ------
const GATE_MARKER = "zq29bgatingfixture";
const GATE_SLACK_USER = `xoxp-fixture-${GATE_MARKER}one`;
const GATE_SLACK_APP = `xapp-1-A0FAKE0001-${GATE_MARKER}two`;
const GATE_LINEAR_KEY = `lin_api_${GATE_MARKER}three`;

// Google (the Google arm): the token endpoint, Gmail and Calendar.
const GATE_GOOGLE_ID = `1003-${GATE_MARKER}.apps.googleusercontent.com`;
const GATE_GOOGLE_SECRET = `fake-client-secret-${GATE_MARKER}`;
const GATE_REFRESH = `fake-refresh-${GATE_MARKER}`;
const GATE_ACCESS = `fake-access-${GATE_MARKER}`;
const GMAIL_SCOPE_URL = "https://www.googleapis.com/auth/gmail.modify";
const GCAL_SCOPE_URL = "https://www.googleapis.com/auth/calendar.readonly";
const BOTH_SCOPES = `${GMAIL_SCOPE_URL} ${GCAL_SCOPE_URL}`;
const CODE_BOTH = "fixture-consent-both";
const CODE_GMAIL_ONLY = "fixture-consent-gmail-only";

// Slack's Web API and Socket Mode open (a WebSocket that says hello),
// Linear's GraphQL and Google's token, Gmail and Calendar endpoints; every
// request recorded, every WebSocket connection counted.
async function bootGatingFake() {
  const calls = [];
  let connections = 0;
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (ws) => {
    connections += 1;
    ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: "A0FAKE0001" } }));
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls.push(url.pathname);
      const auth = req.headers.authorization || "";
      const send = (payload, status = 200) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname === "/token") {
        const form = new URLSearchParams(body);
        const grant = form.get("grant_type");
        if (grant === "authorization_code" && [CODE_BOTH, CODE_GMAIL_ONLY].includes(form.get("code"))) {
          send({ access_token: GATE_ACCESS, expires_in: 3600, token_type: "Bearer", refresh_token: GATE_REFRESH,
            scope: form.get("code") === CODE_BOTH ? BOTH_SCOPES : GMAIL_SCOPE_URL });
        } else if (grant === "refresh_token" && form.get("refresh_token") === GATE_REFRESH) {
          send({ access_token: GATE_ACCESS, expires_in: 3600, token_type: "Bearer", scope: BOTH_SCOPES });
        } else {
          send({ error: "invalid_request" }, 400);
        }
        return;
      }
      if (url.pathname.startsWith("/gmail/v1/users/me/") || url.pathname.startsWith("/calendar/v3/")) {
        if (auth !== `Bearer ${GATE_ACCESS}`) send({ error: { message: "Invalid Credentials" } }, 401);
        else if (url.pathname.endsWith("/profile")) send({ emailAddress: "pat.fixture@example.test" });
        else if (url.pathname.endsWith("/messages")) send({ messages: [], resultSizeEstimate: 0 });
        else if (url.pathname.endsWith("/calendarList")) send({ items: [] });
        else send({ error: { message: "Not Found" } }, 404);
        return;
      }
      if (url.pathname === "/graphql") {
        if (auth !== GATE_LINEAR_KEY) send({ errors: [{ message: "Authentication required, not authenticated" }] }, 400);
        else if (/\bviewer\b/.test(body)) send({ data: { viewer: { id: "lin-viewer-fixture", name: "Robin Fixture", organization: { urlKey: "fixture-org" }, assignedIssues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } });
        else send({ data: { notifications: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
        return;
      }
      const method = url.pathname.startsWith("/api/") ? url.pathname.slice("/api/".length) : "";
      if (method === "auth.test") {
        send(auth === `Bearer ${GATE_SLACK_USER}`
          ? { ok: true, url: "https://fixture-team.slack.test/", team: "Fixture Team", team_id: "T0FIXTURE", user: "Sam Fixture", user_id: "U0FIXTURE" }
          : { ok: false, error: "invalid_auth" });
      } else if (method === "apps.connections.open") {
        send(auth === `Bearer ${GATE_SLACK_APP}`
          ? { ok: true, url: `ws://127.0.0.1:${server.address().port}/link/?app=A0FAKE0001` }
          : { ok: false, error: "invalid_auth" });
      } else if (method === "users.conversations") {
        send({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
      } else if (method) {
        send({ ok: false, error: "unknown_method" });
      } else {
        send({ error: "not found" }, 404);
      }
    });
  });
  server.on("upgrade", (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws, req));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    calls,
    connections: () => connections,
    openSockets: () => [...sockets.clients].filter((ws) => ws.readyState === ws.OPEN).length,
    async close() {
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const gateSeed = { "slack.userToken": GATE_SLACK_USER, "slack.appToken": GATE_SLACK_APP, "linear.apiKey": GATE_LINEAR_KEY };
const gateSettings = {
  ...PROBE_DEFAULT_SETTINGS,
  integrations: { ...PROBE_DEFAULT_SETTINGS.integrations, slack: { enabled: false }, linear: { enabled: false } },
};
const gateScrub = (text) => String(text).replace(new RegExp(`\\S*${GATE_MARKER}\\S*`, "g"), "<fake value>");
const gateDetail = (value) => gateScrub(JSON.stringify(value)).slice(0, 400);
const enabledNow = async (id) => (await get("/api/config")).json?.integrations?.[id]?.enabled;
// Neither source raised a degraded or health card (a disabled read is "not configured").
const healthCards = async () => ((await listNotifs(harness.port, "source=system")).notifications || [])
  .map((card) => card.id).filter((id) => /(degraded|health):(slack|linear)/.test(id));

let fake = null;
const gateFixture = tmpDir("settings-gate", { reap: true });
const emptyEnv = path.join(gateFixture, "empty.env");
fs.writeFileSync(emptyEnv, "# probe-notif-settings: no env lines\n");
try {
  fake = await bootGatingFake();
  harness = await bootNotifServer(
    {
      REPORT_VIEWER_ENV_FILES: emptyEnv,
      REPORT_VIEWER_SLACK_API_BASE: fake.base,
      SLACK_CONNECTIONS_OPEN_URL: `${fake.base}/api/apps.connections.open`,
      SCRIPTORIUM_LINEAR_API_URL: `${fake.base}/graphql`,
    },
    { secrets: gateSeed, settings: gateSettings },
  );

  // --- turned off at boot: nothing reaches the fake --------------------------------
  await sleep(2500);
  check("gating: Slack and Linear turned off at boot: no request and no socket reached the fake",
    fake.calls.length === 0 && fake.connections() === 0, gateDetail({ calls: fake.calls, connections: fake.connections() }));
  const slackList = await get("/api/slack/notifications");
  const slackCached = await get("/api/slack/notifications?cached=1");
  const slackStatus = await get("/api/slack/messages/status");
  check("  /api/slack/notifications (and ?cached=1) answer 200 {configured: false, disabled: true}",
    slackList.status === 200 && slackList.json?.configured === false && slackList.json.disabled === true &&
      Array.isArray(slackList.json.notifications) && !slackList.json.notifications.length &&
      slackCached.status === 200 && slackCached.json?.disabled === true,
    gateDetail({ list: slackList.json, cached: slackCached.status }));
  check("  /api/slack/messages/status answers {configured: false, disabled: true}",
    slackStatus.status === 200 && slackStatus.json?.configured === false && slackStatus.json.disabled === true,
    gateDetail({ status: slackStatus.status, configured: slackStatus.json?.configured, disabled: slackStatus.json?.disabled }));
  const conversations = await get("/api/slack/messages/conversations");
  check("  a Slack list that needs the token: 401 not_configured, marked disabled",
    conversations.status === 401 && conversations.json?.code === "not_configured" && conversations.json.disabled === true,
    gateDetail({ status: conversations.status, body: conversations.json }));
  const linearList = await get("/api/linear/notifications");
  const linearPlan = await get("/api/linear/plan");
  const linearInbox = await get("/api/linear/inbox");
  check("  /api/linear/notifications, /plan and /inbox answer 200 {configured: false, disabled: true}",
    [linearList, linearPlan, linearInbox].every((r) => r.status === 200 && r.json?.configured === false && r.json.disabled === true),
    gateDetail([linearList, linearPlan, linearInbox].map((r) => ({ status: r.status, configured: r.json?.configured, disabled: r.json?.disabled }))));
  const markRead = await post("/api/linear/notifications/read", { id: "lin-fixture-1" });
  check("  a Linear mark-read (an upstream write) answers 409 integration-disabled",
    markRead.status === 409 && markRead.json?.code === "integration-disabled" && markRead.json.disabled === true && markRead.json.ok === false,
    gateDetail({ status: markRead.status, body: markRead.json }));
  await sourceCache(harness.port, "linear", {
    configured: true,
    notifications: [{ id: "lin-gate-1", type: "issueMention", label: "Mentioned", title: "FIX-9", createdAt: new Date().toISOString() }],
  });
  await sleep(600);
  const statusRows = (await get("/api/settings/status")).json?.integrations || [];
  const slackRow = statusRows.find((row) => row.id === "slack");
  check("  a seeded Linear cache item is not ingested, and no degraded or health card for either",
    !((await listNotifs(harness.port, "source=linear")).notifications || []).length && !(await healthCards()).length,
    gateDetail({ linear: (await listNotifs(harness.port, "source=linear")).notifications?.length, health: await healthCards() }));
  check("  the status row: Slack off, configured from the store, its connector health not configured",
    slackRow?.enabled === false && slackRow.configured === true && slackRow.credentialSource === "store" &&
      slackRow.health?.detail === "not configured",
    gateDetail(slackRow));
  check("  still no request reached the fake", fake.calls.length === 0 && fake.connections() === 0, gateDetail(fake.calls));

  // --- PATCH applies at once ---------------------------------------------------------
  const linearOn = await patch({ "integrations.linear.enabled": true });
  const linearRead = await get("/api/linear/notifications?fresh=1");
  check("PATCH Linear on: 200, no restart needed, it reads from the fake at once",
    linearOn.status === 200 && JSON.stringify(linearOn.json?.restartRequired) === "[]" &&
      linearRead.json?.configured === true && !linearRead.json.disabled && fake.calls.includes("/graphql"),
    gateDetail({ patch: linearOn.json, read: linearRead.json }));
  const linearOff = await patch({ "integrations.linear.enabled": false });
  check("PATCH Linear off: it reads disabled again",
    linearOff.status === 200 && (await get("/api/linear/notifications")).json?.disabled === true, gateDetail(linearOff.json));

  // --- a Connect whose credential write fails puts the setting back ---------------------
  // secrets.json.lock held by this live process (never stale): the key write
  // answers 503 after Connect turned Linear on; Linear must end off again, not
  // on with the older stored key.
  const gateLock = `${harness.secretsFile}.lock`;
  fs.writeFileSync(gateLock, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, { mode: 0o600, flag: "wx" });
  let lockedConnect;
  try {
    lockedConnect = await post("/api/linear/notifications/connect", { key: GATE_LINEAR_KEY });
  } finally {
    fs.rmSync(gateLock, { force: true });
  }
  await sleep(600); // past the 250 ms debounced save, so settings.json shows what stuck
  check("Linear Connect whose key write fails (secrets.json.lock held): 503, Linear put back off (live, settings.json, its list)",
    lockedConnect.status === 503 && (await enabledNow("linear")) === false &&
      stored(readSettings(), "integrations.linear.enabled") === false &&
      (await get("/api/linear/notifications")).json?.disabled === true &&
      harness.logs().includes("integrations.linear.enabled (connect failed: the Linear key not saved, rolled back)"),
    gateDetail({ status: lockedConnect.status, body: lockedConnect.json, stored: stored(readSettings(), "integrations.linear.enabled") }));

  // --- Connect turns Slack on and starts its socket -----------------------------------
  const connected = await post("/api/slack/notifications/connect", { key: GATE_SLACK_USER, appToken: GATE_SLACK_APP });
  const opened = await settled(() => fake.openSockets() === 1, 8000);
  const savedOn = await settled(() => stored(readSettings(), "integrations.slack.enabled") === true);
  check("Slack Connect: 200, turns Slack on (live and in settings.json) and opens the socket",
    connected.status === 200 && connected.json?.ok === true && (await enabledNow("slack")) === true && savedOn && opened,
    gateDetail({ status: connected.status, body: connected.json, savedOn, opened, sockets: fake.openSockets() }));
  const slackListOn = await get("/api/slack/notifications");
  check("  its list reads configured", slackListOn.json?.configured === true && !slackListOn.json.disabled, gateDetail(slackListOn.json));
  const slackOff = await patch({ "integrations.slack.enabled": false });
  const closed = await settled(() => fake.openSockets() === 0, 5000);
  check("PATCH Slack off: 200, the socket closes, the list answers disabled",
    slackOff.status === 200 && JSON.stringify(slackOff.json?.restartRequired) === "[]" && closed &&
      (await get("/api/slack/notifications")).json?.disabled === true,
    gateDetail({ patch: slackOff.json, sockets: fake.openSockets() }));
  const reopenedFrom = fake.connections();
  const slackOn = await patch({ "integrations.slack.enabled": true });
  check("PATCH Slack on: the socket opens again",
    slackOn.status === 200 && (await settled(() => fake.openSockets() === 1 && fake.connections() > reopenedFrom, 8000)),
    gateDetail({ patch: slackOn.json, sockets: fake.openSockets() }));

  // --- Disconnect turns it off (2.7 step 6) --------------------------------------------
  const gone = await post("/api/integrations/slack/disconnect", {});
  check("Disconnect: 200, settings.disabled names Slack's key, it reads off, the socket closes, the list answers disabled",
    gone.status === 200 && JSON.stringify(gone.json?.settings?.disabled) === '["integrations.slack.enabled"]' &&
      (await enabledNow("slack")) === false && (await settled(() => fake.openSockets() === 0, 5000)) &&
      (await get("/api/slack/notifications")).json?.disabled === true,
    gateDetail({ status: gone.status, settings: gone.json?.settings, kept: gone.json?.kept }));
  check("  settings.json follows (slack false)", await settled(() => stored(readSettings(), "integrations.slack.enabled") === false));

  // --- an env line keeping Slack off: Connect refuses before storing --------------------
  await harness.restart({ SCRIPTORIUM_SLACK: "0", SCRIPTORIUM_LINEAR: "0" });
  const secretsBefore = sha256(harness.secretsFile);
  const callsBefore = fake.calls.length;
  const refused = await post("/api/slack/notifications/connect", { key: GATE_SLACK_USER, appToken: GATE_SLACK_APP });
  // The env line turns the slack plugin off at boot (3.20a): the host's stub.
  check("with SCRIPTORIUM_SLACK=0 launched: Connect answers the slack plugin's 503 stub naming it, before any upstream call",
    refused.status === 503 && refused.json?.error?.code === "plugin_disabled" && refused.json.error.plugin === "slack" &&
      /SCRIPTORIUM_SLACK=0/.test(refused.json.error.reason || "") && fake.calls.length === callsBefore,
    gateDetail({ status: refused.status, body: refused.json, calls: fake.calls.slice(callsBefore) }));
  check("  nothing stored (secrets.json byte-identical) and no socket", sha256(harness.secretsFile) === secretsBefore && fake.openSockets() === 0);
  const linearRefused = await post("/api/linear/notifications/connect", { key: GATE_LINEAR_KEY });
  // The env line turns the linear plugin off at boot too (3.11): the host's stub.
  check("with SCRIPTORIUM_LINEAR=0 launched: Linear Connect answers the linear plugin's 503 stub naming it, before any upstream call",
    linearRefused.status === 503 && linearRefused.json?.error?.code === "plugin_disabled" && linearRefused.json.error.plugin === "linear" &&
      /SCRIPTORIUM_LINEAR=0/.test(linearRefused.json.error.reason || "") &&
      fake.calls.length === callsBefore && sha256(harness.secretsFile) === secretsBefore,
    gateDetail({ status: linearRefused.status, body: linearRefused.json, calls: fake.calls.slice(callsBefore) }));

  // --- a PATCHed flag row applies after a restart ----------------------------------------
  await harness.restart({});
  const flags = await patch({ "features.tasks": true, "integrations.prReviews.enabled": true });
  const configBefore = (await get("/api/config")).json;
  check("PATCH a flag row (features.tasks, prReviews): 200 restartRequired names both; nothing changes before a restart",
    flags.status === 200 && JSON.stringify([...(flags.json?.restartRequired || [])].sort()) ===
      '["features.tasks","integrations.prReviews.enabled"]' &&
      configBefore?.tasks === false && configBefore.features?.tasks === false && configBefore.features?.prReviews === false,
    gateDetail({ patch: flags.json, tasks: configBefore?.tasks }));
  await harness.restart({});
  const configAfter = (await get("/api/config")).json;
  const featuresLine = harness.logs().split("\n").filter((line) => line.startsWith("[features]")).at(-1) || "";
  check("  after a restart (no env line): tasks on, the [features] line says tasks=on(settings)",
    configAfter?.tasks === true && configAfter.features?.tasks === true && featuresLine.includes(" tasks=on(settings) "),
    gateDetail({ tasks: configAfter?.tasks, line: featuresLine.slice(0, 200) }));
  check("  a PATCHed prReviews keeps its isolated wall: off, no-fixture",
    configAfter?.features?.prReviews === false && featuresLine.includes("prReviews=off(no-fixture)"),
    gateDetail(featuresLine.match(/prReviews=\S+/)?.[0]));

  // --- no seeded credential in any response or log ---------------------------------------
  const gateLeaks = [];
  if (harness.logs().includes(GATE_MARKER)) gateLeaks.push("server output");
  for (const { where, text } of bodies) if (text.includes(GATE_MARKER)) gateLeaks.push(`${where} response`);
  check("gating: no response or server output carries a seeded credential", !gateLeaks.length, gateLeaks.join(", "));
} catch (error) {
  check("gating ran to completion", false, gateScrub(error.stack || error.message));
} finally {
  await harness?.shutdown();
  await fake?.close();
  fs.rmSync(gateFixture, { recursive: true, force: true });
}

// --- gating, Google: a third server, a Google sign-in seeded, Gmail and Calendar off ---
const googleSeed = {
  "google.clientId": GATE_GOOGLE_ID,
  "google.clientSecret": GATE_GOOGLE_SECRET,
  "google.refreshToken": { value: GATE_REFRESH, email: "pat.fixture@example.test", scope: BOTH_SCOPES },
};
const googleSettings = {
  ...PROBE_DEFAULT_SETTINGS,
  integrations: { ...PROBE_DEFAULT_SETTINGS.integrations, gmail: { enabled: false }, gcal: { enabled: false } },
};
const googleCalls = () => fake.calls.filter((call) => call === "/token" || /^\/(gmail|calendar)\//.test(call));
const googleCards = async () => [
  ...((await listNotifs(harness.port, "source=gmail")).notifications || []),
  ...((await listNotifs(harness.port, "source=gcal")).notifications || []),
].map((card) => card.id);
const googleHealth = async () => ((await listNotifs(harness.port, "source=system")).notifications || [])
  .map((card) => card.id).filter((id) => /(degraded|health):(gmail|gcal)/.test(id));
// The consent flow: /auth/start's state, then the callback with `code`.
async function consent(code) {
  const start = await fetch(`http://127.0.0.1:${harness.port}/api/gmail/auth/start`, { redirect: "manual" });
  const location = start.headers.get("location") || "";
  const state = location ? new URL(location).searchParams.get("state") || "" : "";
  const callback = await get(`/api/gmail/oauth/callback?state=${encodeURIComponent(state)}&code=${code}`);
  return { start: start.status, callback };
}
const googleFixture = tmpDir("settings-google", { reap: true });
const googleEmptyEnv = path.join(googleFixture, "empty.env");
fs.writeFileSync(googleEmptyEnv, "# probe-notif-settings: no env lines\n");
try {
  fake = await bootGatingFake();
  harness = await bootNotifServer(
    {
      REPORT_VIEWER_ENV_FILES: googleEmptyEnv,
      REPORT_VIEWER_GMAIL_TOKEN_BASE: fake.base,
      REPORT_VIEWER_GMAIL_API_BASE: fake.base,
      REPORT_VIEWER_GCAL_API_BASE: fake.base,
      GMAIL_OAUTH_CLIENT_ID: "",
      GMAIL_OAUTH_CLIENT_SECRET: "",
    },
    { secrets: googleSeed, settings: googleSettings },
  );

  await sleep(2500);
  check("gating, Google: Gmail and Calendar turned off at boot: no request reached the fake", googleCalls().length === 0,
    gateDetail(fake.calls));
  const gmailList = await get("/api/gmail/notifications?fresh=1");
  const gcalEvents = await get("/api/gcal/events?fresh=1");
  check("  /api/gmail/notifications answers 200 {configured: false, disabled: true} and keeps `setup`",
    gmailList.status === 200 && gmailList.json?.configured === false && gmailList.json.disabled === true &&
      typeof gmailList.json.setup === "string" && Array.isArray(gmailList.json.notifications) && !gmailList.json.notifications.length,
    gateDetail(gmailList.json));
  check("  /api/gcal/events answers 200 {configured: false, disabled: true} and keeps `setup`",
    gcalEvents.status === 200 && gcalEvents.json?.configured === false && gcalEvents.json.disabled === true &&
      typeof gcalEvents.json.setup === "string" && Array.isArray(gcalEvents.json.events) && !gcalEvents.json.events.length,
    gateDetail(gcalEvents.json));
  const gmailRead = await post("/api/gmail/notifications/read", { id: "gm-gate-1" });
  const gmailTrash = await post("/api/gmail/notifications/trash", { id: "gm-gate-1" });
  check("  a Gmail mark-read and trash (upstream writes) answer 409 integration-disabled",
    [gmailRead, gmailTrash].every((r) => r.status === 409 && r.json?.code === "integration-disabled" && r.json.disabled === true && r.json.ok === false),
    gateDetail([gmailRead, gmailTrash].map((r) => ({ status: r.status, body: r.json }))));
  const now = Date.now();
  await sourceCache(harness.port, "gmail", {
    configured: true,
    notifications: [{ id: "gm-gate-1", subject: "Fixture mail", actor: "Lee Fixture", createdAt: now }],
  });
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [{
      id: "gc-gate-1", title: "Fixture sync", start: new Date(now + 2 * 60_000).toISOString(),
      end: new Date(now + 30 * 60_000).toISOString(), allDay: false, reminders: [10], calendar: "Work",
    }],
  });
  await sleep(600);
  check("  seeded Gmail and Calendar cache items are not ingested, and no degraded or health card for either",
    !(await googleCards()).length && !(await googleHealth()).length,
    gateDetail({ cards: await googleCards(), health: await googleHealth() }));
  check("  still no request reached the fake", googleCalls().length === 0, gateDetail(fake.calls));

  // A consent whose token lacks the Calendar scope turns only Gmail on.
  const gmailOnly = await consent(CODE_GMAIL_ONLY);
  check("a Google consent without the Calendar scope: connected, Gmail on, Calendar still off",
    gmailOnly.start === 302 && gmailOnly.callback.status === 200 && /Google connected/.test(gmailOnly.callback.text) &&
      (await enabledNow("gmail")) === true && (await enabledNow("gcal")) === false &&
      (await settled(() => stored(readSettings(), "integrations.gmail.enabled") === true)),
    gateDetail({ start: gmailOnly.start, callback: gmailOnly.callback.status }));
  const gmailOn = await get("/api/gmail/notifications?fresh=1");
  check("  Gmail reads from the fake at once; Calendar still answers disabled",
    gmailOn.json?.configured === true && !gmailOn.json.disabled && fake.calls.some((call) => call.endsWith("/messages")) &&
      (await get("/api/gcal/events?fresh=1")).json?.disabled === true && !fake.calls.some((call) => call.startsWith("/calendar/")),
    gateDetail({ gmail: gmailOn.json, calls: googleCalls() }));
  const gmailOff = await patch({ "integrations.gmail.enabled": false });
  check("PATCH Gmail off: 200, it answers disabled again",
    gmailOff.status === 200 && (await get("/api/gmail/notifications")).json?.disabled === true, gateDetail(gmailOff.json));

  // A consent carrying the Calendar scope turns both on.
  const both = await consent(CODE_BOTH);
  const gcalOn = await get("/api/gcal/events?fresh=1");
  check("a Google consent with the Calendar scope: Gmail and Calendar on, Calendar reads from the fake",
    both.callback.status === 200 && /Google connected/.test(both.callback.text) &&
      (await enabledNow("gmail")) === true && (await enabledNow("gcal")) === true &&
      gcalOn.json?.configured === true && !gcalOn.json.disabled && fake.calls.some((call) => call.endsWith("/calendarList")),
    gateDetail({ callback: both.callback.status, gcal: gcalOn.json, calls: googleCalls() }));

  // Env lines keeping both off: the client Connect and the consent refuse,
  // naming the lines, before any write or upstream call.
  await harness.restart({ SCRIPTORIUM_GMAIL: "0", SCRIPTORIUM_GCAL: "0" });
  const googleSecretsBefore = sha256(harness.secretsFile);
  const googleCallsBefore = googleCalls().length;
  const clientRefused = await post("/api/gmail/connect", { clientId: GATE_GOOGLE_ID, clientSecret: GATE_GOOGLE_SECRET });
  const startRefused = await fetch(`http://127.0.0.1:${harness.port}/api/gmail/auth/start`, { redirect: "manual" });
  const startText = await startRefused.text();
  check("with SCRIPTORIUM_GMAIL=0 and SCRIPTORIUM_GCAL=0 launched: Google Connect answers 409 setting-overridden naming the line",
    clientRefused.status === 409 && clientRefused.json?.code === "setting-overridden" && clientRefused.json.name === "SCRIPTORIUM_GMAIL" &&
      clientRefused.json.ok === false,
    gateDetail({ status: clientRefused.status, body: clientRefused.json }));
  check("  and /auth/start answers 409 naming it; nothing stored, no upstream call",
    startRefused.status === 409 && startText.includes("SCRIPTORIUM_GMAIL") &&
      sha256(harness.secretsFile) === googleSecretsBefore && googleCalls().length === googleCallsBefore,
    gateDetail({ status: startRefused.status, text: startText.slice(0, 200) }));

  const googleLeaks = [];
  if (harness.logs().includes(GATE_MARKER)) googleLeaks.push("server output");
  for (const { where, text } of bodies) if (text.includes(GATE_MARKER)) googleLeaks.push(`${where} response`);
  check("gating, Google: no response or server output carries a seeded credential", !googleLeaks.length, googleLeaks.join(", "));
} catch (error) {
  check("gating, Google ran to completion", false, gateScrub(error.stack || error.message));
} finally {
  await harness?.shutdown();
  await fake?.close();
  fs.rmSync(googleFixture, { recursive: true, force: true });
}

check("the checkout's .env.local keeps its sha256 (or stays absent)", sha256(checkoutEnvLocal) === checkoutBefore);
check("the fixture env file keeps its sha256", sha256(fixtureEnv) === fixtureBefore);

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-notif-settings");
