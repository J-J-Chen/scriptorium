// settings-page.js — the Settings page (phase 2 increment 2.10): one place to
// see what is on, what is configured, which agent CLIs were found and where
// state lives, and to turn integrations on. The top bar's gear
// (#settingsToggle) opens it; it binds no key and adds no keydown listener:
// app.js registers it as the legacy page "settings" (order 450), whose
// handleKey is handleSettingsKeydown (Escape closes, Tab stays inside).
//
// Reads (no-store, on every open and after every change): GET /api/settings
// (the rows: value, source, overriddenBy, restartRequired, doc), GET
// /api/settings/status (integrations' configured state and credential source,
// agent paths, paths, instance, config and state-file problems), GET
// /api/agents/support (CLI versions), GET /api/plugins (each plugin's server
// state) beside pluginHost.status() (its client) and pluginHost.settings
// (plugin panels: {id, order, title, render(el)}; render runs on every
// render into a fresh element, and a throw shows in the panel).
// Writes: PATCH /api/settings (a toggle or an agents row; a 409 names the env
// line that decides it), the Connect routes (Slack, Linear, Google's OAuth
// client) and frame.js's Disconnect item. After each it re-reads /api/config
// (refreshIntegrations: workspaceSlice.config.integrations, and every chip follows).
// A key whose PATCH answered restartRequired shows "restart to apply" until
// a later read sees another bootId than the read right after the PATCH; the
// Restart button is the requests plugin's `server-restart` service ({run,
// state}: the console's flow), so it shows only while that plugin is on
// (else the scripts/server.sh hint), and the page re-reads once it settles.
//
// Resources (phase 5 increment 5.17): GET /api/diagnostics, read with the
// others (on request only: the server's ps runs then) but never a load
// error. A 404 (an older server) says "Not supported by this server"; any
// other failure is an error line. It shows what the answer carries: totals
// (server, hosts, descendants, mirrors, transcripts, event loop, uptime),
// the budgets with their sources, and a table of terminals sorted by RSS,
// descendants, transcript or mirror (the sort lives in this module and resets
// on close). Jump closes the page and visits the terminal (the agent-alert
// path); Close asks first in its row, then closeTerminal() and a detach of
// the item from its workspace when that is not the active one. Hibernate
// (5.22; a ptyhost terminal that is not a review, read-only, exited or
// hibernated one) asks in its row the same way, then POSTs
// /api/terminals/<id>/hibernate as JSON once; a refusal (409 busy names the
// job) shows the server's sentence in the row. It works with idle
// hibernation off; waking stays the window's Restore or Enter.
//
// Storage (phase 5 increment 5.14): GET /api/storage, read with the others
// (the server memoizes its counts and its list) and, like Resources, never a
// load error (a 404: "Not supported by this server"). Bytes per category, the
// retention mode, the candidate count and bytes, why things were kept, the
// last pass, and Apply now. Apply now asks first: the confirm lists the
// candidates it snapshotted (Cancel focused) and sends nothing; its confirm
// POSTs {scanId} of that snapshot as JSON, once. A 409 scan-changed answer
// carries the new list: it replaces the shown one and the user asks again. A
// result line says what was removed, trimmed and freed, and why a file was
// left; then the page re-reads. 5.15: each candidate names its provider
// (STORAGE_PROVIDERS; an unknown one its id) and its reason in words, the
// new providers' skips have phrases, and a category no rule removes from (the
// WAKE task history) is tagged "kept for good"; a server without that row
// shows none.
//
// First run: when /api/config firstRun is true, boot opens the page once as
// the checklist (agents detected, choose integrations, connect each enabled
// one, Done). Done or any dismissal (Escape, ✕, the backdrop) PATCHes
// {"onboarding.completedAt": true}, so it never opens by itself again; when
// that PATCH fails (a newer settings.json, a server older than 2.10) this
// browser remembers the dismissal instead.
//
// About (phase 5 increment 5.8): what a bug report names, from reads the page
// already makes: the version and the commit (with "(dirty)" when tracked files
// differed from it at boot) from /api/config `build`, the instance mode and
// the state dir from /api/settings/status. A server without `build` shows
// "unknown version" and no commit; a build outside a git checkout, commit
// "unknown".
//
// Display (phase 4 increment 4.36; this browser's, no server read): the theme
// (core/theme.js: Dark, the default, Light or Match the system, applied at
// once) and desktop notifications: the browser's permission, asked only by
// this section's "Enable desktop notifications" button while the browser has
// no decision (notifications/toasts.js); granted and blocked are only shown.
//
// An old server (GET /api/settings answers 404) hides the gear.
import { workspaceSlice, terminalsSlice } from "./core/state.js";
import { THEME_CHOICES, readThemeChoice, setThemeChoice } from "./core/theme.js";
import { requestSystemNotificationPermission, systemNotificationPermission } from "./notifications/toasts.js";
import { basename, escapeHtml } from "./core/util.js";
import { setStatus } from "./core/persistence.js";
import { INTEGRATIONS_CHANGED_EVENT, refreshIntegrations } from "./core/integrations.js";
import { findWorkspace, workspaceKeyForTerminalId, workspaceTitle } from "./model/workspaces.js";
import { wsRemoveItem } from "./channel.js";
import { closeTerminal } from "./terminals.js";
import { visitAgentTerminal } from "./notifications/transport.js";
import { pluginHost, PLUGINS_READY_EVENT } from "./core/plugin-host.js";
import { GEAR_GLYPH } from "./devicons.js";
import { disconnectItemHtml, resetDisconnectItem, wireDisconnectItem } from "./widgets/frame.js";

const toggleEl = document.getElementById("settingsToggle");
const pageEl = document.getElementById("settingsPage");
const panelEl = document.getElementById("settingsPagePanel");
const titleEl = document.getElementById("settingsPageTitle");
const closeEl = document.getElementById("settingsPageClose");
const bodyEl = document.getElementById("settingsPageBody");
const footEl = document.getElementById("settingsPageFoot");

const ONBOARDING_KEY = "onboarding.completedAt";
const DISMISSED_STORAGE_KEY = "report-viewer-onboarding-dismissed-v1";
const AGENT_KINDS = ["claude", "codex", "cursor"];
// The Disconnect ids (frame.js): Gmail and Calendar share Google's.
const CREDENTIAL_OF = Object.freeze({ slack: "slack", linear: "linear", gmail: "google", gcal: "google" });
const CREDENTIAL_INTEGRATIONS = Object.keys(CREDENTIAL_OF);

const INTEGRATION_LABELS = Object.freeze({
  slack: "Slack",
  linear: "Linear",
  gmail: "Gmail",
  gcal: "Google Calendar",
  prReviews: "Reviews (GitHub pull requests)",
  requests: "Requests console",
  whatsapp: "WhatsApp unread chip",
  wechat: "WeChat unread chip",
  claudeAccounts: "Claude account routing",
  usage: "Usage bar",
  claudeUsage: "Claude usage",
  codexLiveUsage: "Codex live usage",
  cursorUsage: "Cursor usage",
  linearDesktopOpen: "Linear links open the desktop app",
  notionDesktopOpen: "Notion links open the desktop app",
  slackDesktopOpen: "Slack links open the desktop app",
  reportWatch: "Report watcher",
  ticketWorktrees: "Ticket worktrees",
  windowDescriptions: "Window descriptions",
});

// D6: the agents rows a stranger must be able to read without the schema.
const AGENT_ROW_LABELS = Object.freeze({
  "agents.reviewsCodexBypass": "Reviews: Codex full access (no sandbox, no approvals)",
  "agents.resumeAssumeYolo": "Recovery: resume unknown sessions with full access",
  "agents.codexEffort": "Codex effort (model_reasoning_effort)",
  "agents.codexModel": "Codex model for app-internal runs",
  "agents.codexLegacyOverrides": "Codex legacy overrides (status line, title, notify)",
  "agents.fork.enabled": "Fork button on agent chips",
  "agents.stateMode": "Agent activity source",
});

const CONNECT = Object.freeze({
  slack: {
    route: "/api/slack/notifications/connect",
    fields: [
      { name: "key", label: "User token", placeholder: "xoxp-…", required: true },
      { name: "appToken", label: "App-level token (optional, real-time)", placeholder: "xapp-…" },
    ],
  },
  linear: {
    route: "/api/linear/notifications/connect",
    fields: [{ name: "key", label: "Personal API key", placeholder: "lin_api_…", required: true }],
  },
  google: {
    route: "/api/gmail/connect",
    fields: [
      { name: "clientId", label: "OAuth client ID", placeholder: "….apps.googleusercontent.com", required: true },
      { name: "clientSecret", label: "OAuth client secret", required: true },
    ],
  },
});

let wired = false;
let open = false;
let checklist = false;
let firstRunOpened = false;
let generation = 0;
let data = null;
let loadError = "";
let focusBeforeOpen = null;
let footHtml = "";
let googleClientSaved = false;
// Keys a PATCH answered restartRequired for -> the bootId the read right after
// it saw (null until that read): a later read on another boot drops the key.
const restartPending = new Map();
const busy = new Set();
// >0 while this page's own refreshIntegrations runs: its integrations:changed
// is this page's doing, and the caller loads next anyway.
let ownRefresh = 0;
const rowErrors = new Map();
const connectErrors = new Map();
// Resources: the table's sort (kept across renders, reset on close) and each
// row's Close step, terminal id -> { pending, error } while it is asking.
const RESOURCE_SORT_DEFAULT = Object.freeze({ key: "rss", dir: "desc" });
let resourceSort = { ...RESOURCE_SORT_DEFAULT };
const closeSteps = new Map();
// Each row's Hibernate step (5.22), the same shape.
const hibernateSteps = new Map();
// Storage: Apply now's step ({scanId, candidates, totals, mode, armed,
// pending} while it asks: the list the user confirms), the list's disclosure,
// the last apply's answer and error (all reset on close).
let storageStep = null;
let storageListOpen = false;
let storageResult = null;
let storageError = "";

async function getJson(url) {
  try {
    const response = await fetch(url, { cache: "no-store" });
    const body = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, body };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}

async function sendJson(url, method, payload) {
  try {
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok && body?.ok !== false, status: response.status, body: body || {} };
  } catch {
    return { ok: false, status: 0, body: { error: "Couldn't reach the server. Try again." } };
  }
}

function errorText(result, fallback) {
  if (result.status === 404) return "This server does not have that yet: restart it to update.";
  const error = result.body?.error;
  // A plugin's 503 stub answers {code, plugin, reason} (plugin-host.js).
  if (error?.code === "plugin_disabled" && typeof error.plugin === "string") {
    return `The ${error.plugin} plugin is not running${error.reason ? ` (${error.reason})` : ""}.`;
  }
  return typeof error === "string" && error ? error : fallback;
}

function setGearVisible(visible) {
  if (toggleEl) toggleEl.hidden = !visible;
}

// --- loading ------------------------------------------------------------------

async function load() {
  const mine = ++generation;
  const [settings, status, support, plugins, config, diagnostics, storage] = await Promise.all([
    getJson("/api/settings"),
    getJson("/api/settings/status"),
    getJson("/api/agents/support"),
    getJson("/api/plugins"),
    getJson("/api/config"),
    getJson("/api/diagnostics"),
    getJson("/api/storage"),
  ]);
  if (mine !== generation || !open) return;
  if (settings.status === 404) {
    // A server from before 2.9a: no settings to show, and no gear.
    setGearVisible(false);
    closeSettingsPage({ dismissed: false });
    return;
  }
  const bootId = typeof config.body?.bootId === "string" ? config.body.bootId : null;
  for (const [key, stamp] of restartPending) {
    if (!bootId) break;
    if (stamp === null) restartPending.set(key, bootId);
    else if (stamp !== bootId) restartPending.delete(key);
  }
  if (!settings.ok || !status.ok) {
    loadError = errorText(settings.ok ? status : settings, "Couldn't read the settings. Try again.");
  } else {
    loadError = "";
    data = {
      rows: Array.isArray(settings.body?.rows) ? settings.body.rows : [],
      newer: settings.body?.newer === true,
      status: status.body || {},
      support: support.ok ? support.body : null,
      plugins: Array.isArray(plugins.body?.plugins) ? plugins.body.plugins : [],
      // /api/config build (5.8; About), null from a server without it.
      build: config.ok && config.body?.build && typeof config.body.build === "object" ? config.body.build : null,
      // Their own sections' business: a failure here is never loadError.
      diagnostics,
      storage,
    };
  }
  render();
}

// --- rendering ----------------------------------------------------------------

function rowOf(key) {
  return data?.rows.find((row) => row.key === key) || null;
}

function envNote(row) {
  return row?.overriddenBy
    ? `<span class="settings-tag is-env" title="${escapeHtml(`${row.overriddenBy} (${row.source === "file" ? "an env file" : "the service's environment"}) decides it`)}">set by env</span>`
    : "";
}

function restartNote(row) {
  return row && restartPending.has(row.key) ? '<span class="settings-tag is-restart">restart to apply</span>' : "";
}

function rowError(key) {
  const message = rowErrors.get(key);
  return message ? `<div class="settings-error" role="alert">${escapeHtml(message)}</div>` : "";
}

function hint(text) {
  return text ? `<div class="settings-hint">${escapeHtml(text)}</div>` : "";
}

// A control whose change is in flight stays enabled (a disabled control drops
// focus to <body>) and says aria-busy; a change made meanwhile is ignored and
// the answer's re-render shows the server's value.
function checkboxHtml(row, label) {
  const disabled = row.overriddenBy || data?.newer;
  return `<label class="settings-switch">
      <input type="checkbox" data-act="toggle" data-key="${escapeHtml(row.key)}" data-focus-id="toggle:${escapeHtml(row.key)}"${
        row.value === true ? " checked" : ""
      }${disabled ? " disabled" : ""}${busy.has(row.key) ? ' aria-busy="true"' : ""} />
      <span class="settings-label">${escapeHtml(label)}</span>
    </label>`;
}

function valueControlHtml(row, label) {
  if (row.type === "bool") return checkboxHtml(row, label);
  const disabled = row.overriddenBy || data?.newer ? " disabled" : "";
  const id = escapeHtml(row.key);
  if (row.type === "enum" && Array.isArray(row.values)) {
    const options = [`<option value=""${row.stored == null ? " selected" : ""}>default (${escapeHtml(String(row.default ?? "unset"))})</option>`]
      .concat(row.values.map((value) => `<option value="${escapeHtml(value)}"${row.stored === value ? " selected" : ""}>${escapeHtml(value)}</option>`));
    return `<label class="settings-field"><span class="settings-label">${escapeHtml(label)}</span>
        <select class="workspace-config-input" data-act="select" data-key="${id}" data-focus-id="select:${id}"${disabled}>${options.join("")}</select>
      </label>`;
  }
  const value = row.stored ?? "";
  return `<form class="settings-field settings-value-form" data-act="value" data-key="${id}">
      <span class="settings-label">${escapeHtml(label)}</span>
      <span class="settings-value-row">
        <input class="workspace-config-input" type="text" name="value" value="${escapeHtml(String(value))}" placeholder="${
          escapeHtml(row.value == null || row.value === "" ? "unset" : String(row.value))
        }" data-focus-id="value:${id}" spellcheck="false" autocomplete="off"${disabled} />
        <button type="submit" class="slack-connection-action" data-focus-id="save:${id}"${disabled}>Save</button>
      </span>
    </form>`;
}

function credentialText(entry) {
  if (entry.configured === null || entry.configured === undefined) return "";
  if (entry.configured) {
    const source = entry.credentialSource === "store" ? "" : ` (credential: ${entry.credentialSource === "process" || entry.credentialSource === "file" ? "set by env" : entry.credentialSource})`;
    return `<span class="settings-tag is-ok">connected${escapeHtml(source)}</span>`;
  }
  return `<span class="settings-tag">not connected</span>`;
}

function connectFormHtml(cred) {
  const spec = CONNECT[cred];
  const error = connectErrors.get(cred);
  const pending = busy.has(`connect:${cred}`);
  const fields = spec.fields
    .map((field) => `<label class="settings-field"><span class="settings-label">${escapeHtml(field.label)}</span>
        <input class="workspace-config-input" type="password" name="${field.name}" placeholder="${escapeHtml(field.placeholder || "")}"
          data-focus-id="connect:${cred}:${field.name}" autocomplete="off" spellcheck="false" /></label>`)
    .join("");
  const authorize =
    cred === "google"
      ? `<p class="settings-hint">${googleClientSaved ? "Client saved. Now" : "Already added the client? Then"}
          <a class="slack-connection-action" href="/api/gmail/auth/start" target="_blank" rel="noopener" data-focus-id="authorize:google">Authorize with Google</a></p>`
      : "";
  return `<form class="settings-connect" data-act="connect" data-cred="${cred}">
      ${fields}
      ${error ? `<div class="settings-error" role="alert">${escapeHtml(error)}</div>` : ""}
      <span class="settings-actions"><button type="submit" class="chip-connect-submit" data-focus-id="connect:${cred}:submit"${
        pending ? ' aria-disabled="true"' : ""
      }>${pending ? "Connecting…" : "Connect"}</button></span>
      ${authorize}
    </form>`;
}

// Gmail and Calendar share one Google login, so its Connect form and its
// Disconnect item each render on one row (frame.js keys the item by id):
// Gmail's when Gmail wants it, else Calendar's; the other row points there.
function googleHosts(entries) {
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
  const wantsConnect = (entry) => entry?.enabled && entry.configured === false;
  const pick = (want) => (want(byId.gmail) ? "gmail" : want(byId.gcal) ? "gcal" : null);
  return { connect: pick(wantsConnect), disconnect: pick((entry) => Boolean(entry?.configured)) };
}

// A plugin its feature rows turned on (enableByFeature: the usage bar) is on
// while its own row reads off; the tag says so, so the box never reads as off.
// The report watcher's enable alias is another row (an env REPORTS_DIR beats
// the stored value, 3.13): its tag names that env line.
const PLUGIN_OF_ROW = Object.freeze({ reportWatch: "report-watcher" });
function pluginOnNote(id, row) {
  const plugin = data.plugins.find((entry) => entry.id === (PLUGIN_OF_ROW[id] ?? id));
  if (plugin?.state !== "on" || row.value === true) return "";
  const envName = /^env (\S+)$/.exec(plugin.reason || "")?.[1];
  return envName
    ? `<span class="settings-tag is-env" title="${escapeHtml(`${envName} (the environment) turns it on`)}">on through ${escapeHtml(envName)}</span>`
    : `<span class="settings-tag is-ok" title="${escapeHtml(plugin.reason || "")}">on through its features</span>`;
}

// Gmail and Calendar are the google plugin's (3.10): with it off (an env
// SCRIPTORIUM_PLUGIN_GOOGLE=0) their routes answer 503, so their rows offer no
// Connect and say why. Core's Disconnect still works. An older server lists no
// google plugin: nothing changes.
function googlePluginOff() {
  const plugin = data.plugins.find((entry) => entry.id === "google");
  return plugin && plugin.state !== "on" ? plugin : null;
}

function integrationsHtml() {
  const entries = Array.isArray(data.status.integrations) ? data.status.integrations : [];
  const google = googleHosts(entries);
  const googleOff = googlePluginOff();
  const rows = entries.map((entry) => {
    const row = rowOf(`integrations.${entry.id}.enabled`);
    if (!row) return "";
    const label = INTEGRATION_LABELS[entry.id] || entry.id;
    const cred = CREDENTIAL_OF[entry.id] || null;
    const wantsConnect = cred && entry.enabled && entry.configured === false;
    let actions = "";
    if (cred === "google" && googleOff) {
      if (google.disconnect === entry.id) actions = disconnectItemHtml(cred, { forgetClient: true });
      else if (google.connect === entry.id) actions = hint(`The google plugin is ${googleOff.state} (${googleOff.reason || "no reason given"}): Google connects once it is on.`);
    } else if (cred === "google") {
      if (google.connect === entry.id) actions = connectFormHtml(cred);
      else if (google.disconnect === entry.id) actions = disconnectItemHtml(cred, { forgetClient: true });
      else if (wantsConnect && google.connect) actions = hint(`Connects with the Google login on the ${INTEGRATION_LABELS[google.connect]} row.`);
    } else if (wantsConnect) {
      actions = connectFormHtml(cred);
    } else if (cred && entry.configured) {
      actions = disconnectItemHtml(cred);
    }
    return `<div class="settings-row" data-integration-row="${escapeHtml(entry.id)}">
        <div class="settings-row-head">${checkboxHtml(row, label)}${envNote(row)}${pluginOnNote(entry.id, row)}${
          cred === "google" && googleOff ? `<span class="settings-tag" title="${escapeHtml(googleOff.reason || "")}">google plugin ${escapeHtml(googleOff.state)}</span>` : ""
        }${credentialText(entry)}${restartNote(row)}</div>
        ${hint(row.doc)}
        ${rowError(row.key)}
        ${actions}
      </div>`;
  });
  return section("integrations", "Integrations", rows.join(""));
}

function agentsHtml() {
  const support = data.support?.agents || {};
  const binaries = data.status.agents || {};
  const found = AGENT_KINDS.map((kind) => {
    const pathText = typeof binaries[kind] === "string" && binaries[kind] ? binaries[kind] : "";
    const info = support[kind] || {};
    const version = info.version ? `v${info.version}` : info.reason || "";
    return `<li class="settings-agent" data-agent="${kind}">
        <span class="settings-agent-name">${kind}</span>
        ${pathText ? `<code>${escapeHtml(pathText)}</code>` : '<span class="settings-tag">not found</span>'}
        ${version ? `<span class="settings-hint">${escapeHtml(version)}</span>` : ""}
      </li>`;
  });
  const rows = data.rows
    .filter((row) => row.key.startsWith("agents."))
    .map((row) => `<div class="settings-row" data-setting-row="${escapeHtml(row.key)}">
        <div class="settings-row-head">${valueControlHtml(row, AGENT_ROW_LABELS[row.key] || row.key)}${envNote(row)}${
          row.restartRequired ? '<span class="settings-tag is-restart">restart to apply</span>' : ""
        }</div>
        ${hint(row.doc)}
        ${rowError(row.key)}
      </div>`);
  return section("agents", "Agents", `<ul class="settings-agents">${found.join("")}</ul>${rows.join("")}`);
}

const THEME_LABELS = Object.freeze({ dark: "Dark", light: "Light", system: "Match the system" });

function themeHtml() {
  const current = readThemeChoice();
  const options = THEME_CHOICES.map(
    (value) => `<option value="${value}"${value === current ? " selected" : ""}>${escapeHtml(THEME_LABELS[value])}</option>`,
  );
  return `<label class="settings-field"><span class="settings-label">Theme</span>
      <select class="workspace-config-input" data-act="theme" data-focus-id="theme">${options.join("")}</select>
    </label>`;
}

// The browser's own notifications: today only calendar reminders while this
// tab is in the background use them (the server raises every other OS alert).
function desktopNotificationsHtml() {
  const state = systemNotificationPermission();
  const control = {
    default: '<button type="button" class="chip-connect-submit" data-act="notifications-enable" data-focus-id="notifications-enable">Enable desktop notifications</button>',
    granted: '<span class="settings-tag is-ok">on</span>',
    denied: '<span class="settings-tag">blocked by the browser</span>',
    unsupported: '<span class="settings-tag">not supported by this browser</span>',
  }[state] || "";
  const note = state === "denied"
    ? "Allow notifications for this site in the browser's site settings, then reload."
    : "Used for calendar reminders while this tab is in the background; the server raises every other OS alert itself.";
  return `<div class="settings-field" data-notifications="${escapeHtml(state)}">
      <span class="settings-label">Desktop notifications</span>${control}${hint(note)}
    </div>`;
}

function displayHtml() {
  return section("display", "Display", `${themeHtml()}${desktopNotificationsHtml()}`);
}

function aboutHtml() {
  const build = data.build;
  const version = typeof build?.version === "string" && build.version ? `v${build.version}` : "unknown version";
  const commit = typeof build?.sha === "string" && build.sha ? `${build.sha}${build.dirty === true ? " (dirty)" : ""}` : "unknown";
  const items = [
    ["Version", version],
    ...(build ? [["Commit", commit]] : []),
    ["Mode", data.status.instance?.mode || "unknown"],
    ["State dir", data.status.paths?.stateDir || "unknown"],
  ];
  return section("about", "About", definitionList(items));
}

function pathsHtml() {
  const paths = data.status.paths || {};
  const items = [
    ["Checkout (ROOT)", paths.root],
    ["State (STATE_DIR)", paths.stateDir],
    ["Workspaces", paths.workspacesDir],
    ["Backups", paths.backupsDir],
    ["Reports", paths.reportsDir],
  ].filter(([, value]) => typeof value === "string" && value);
  return section("paths", "Paths", definitionList(items));
}

function instanceHtml() {
  const instance = data.status.instance || {};
  const items = [
    ["Mode", [instance.mode, instance.source && `(${instance.source})`].filter(Boolean).join(" ")],
    ["Port", instance.port != null ? String(instance.port) : window.location.port],
  ];
  return section("instance", "Instance", `${definitionList(items)}${hint(instance.reason)}`);
}

// --- Resources (GET /api/diagnostics, 5.17) -------------------------------------

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function formatBytes(bytes) {
  if (!isNumber(bytes) || bytes < 0) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const kbToBytes = (kb) => (isNumber(kb) ? kb * 1024 : null);

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const [d, h, m] = [Math.floor(s / 86400), Math.floor((s % 86400) / 3600), Math.floor((s % 3600) / 60)];
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function formatAgo(ms) {
  if (!isNumber(ms)) return "never";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// The sortable columns: each row's value (null sorts last either way).
const RESOURCE_SORTS = Object.freeze({
  rss: (row) => (isNumber(row.hostRssKb) || isNumber(row.descendantsRssKb)
    ? (isNumber(row.hostRssKb) ? row.hostRssKb : 0) + (isNumber(row.descendantsRssKb) ? row.descendantsRssKb : 0)
    : null),
  descendants: (row) => (isNumber(row.descendants) ? row.descendants : null),
  transcript: (row) => (isNumber(row.transcriptBytes) ? row.transcriptBytes : null),
  mirror: (row) => (isNumber(row.mirror?.estBytes) ? row.mirror.estBytes : null),
});

function sortedTerminals(rows) {
  const valueOf = RESOURCE_SORTS[resourceSort.key] || RESOURCE_SORTS.rss;
  const sign = resourceSort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [va, vb] = [valueOf(a), valueOf(b)];
    const byValue = va === null || vb === null ? Number(va === null) - Number(vb === null) : sign * (va - vb);
    return byValue || String(a.id).localeCompare(String(b.id));
  });
}

function sortResources(key) {
  if (!Object.hasOwn(RESOURCE_SORTS, key)) return;
  resourceSort = resourceSort.key === key
    ? { key, dir: resourceSort.dir === "desc" ? "asc" : "desc" }
    : { key, dir: "desc" };
  render();
}

// The workspace's name and the window's title (its item title, else its cwd
// folder) as far as this page knows them, else a short id.
function terminalLabel(row) {
  const key = workspaceKeyForTerminalId(row.id) || (typeof row.workspace === "string" ? row.workspace : null);
  const workspace = key ? findWorkspace(key) : null;
  const item = (workspace?.items || []).find((it) => it.type === "terminal" && it.ref?.terminalId === row.id);
  const session = terminalsSlice.get().allTerminals.find((terminal) => terminal?.id === row.id);
  const windowTitle = (typeof item?.title === "string" && item.title.trim()) || (session?.cwd ? basename(session.cwd) : "");
  const parts = [workspace ? workspaceTitle(workspace) : "", windowTitle].filter(Boolean);
  return parts.length ? parts.join(" › ") : String(row.id).slice(0, 8);
}

function resourceTotalsHtml(body) {
  const totals = body.terminalTotals || {};
  const tiles = [];
  const tile = (label, value, title = "") => {
    tiles.push(`<div class="settings-stat"${title ? ` title="${escapeHtml(title)}"` : ""}>
        <span class="settings-stat-label">${escapeHtml(label)}</span>
        <span class="settings-stat-value">${escapeHtml(value)}</span>
      </div>`);
  };
  const count = isNumber(totals.count) ? totals.count : Array.isArray(body.terminals) ? body.terminals.length : null;
  if (count !== null) tile("Terminals", String(count));
  if (isNumber(body.memory?.rss)) tile("Server RSS", formatBytes(body.memory.rss), "The server process's resident memory");
  if (isNumber(totals.hostRssKb)) tile("Hosts' RSS", formatBytes(kbToBytes(totals.hostRssKb)), "Every terminal host daemon together");
  if (isNumber(totals.descendants)) {
    tile("Descendants", `${totals.descendants}${isNumber(totals.descendantsRssKb) ? ` · ${formatBytes(kbToBytes(totals.descendantsRssKb))}` : ""}`,
      "The processes under the terminals' shells (agents, their tools) and their RSS");
  }
  if (isNumber(totals.mirrorEstBytes)) tile("Mirrors", formatBytes(totals.mirrorEstBytes), "The server's screen mirrors (estimated: buffer rows × cols × 12 bytes)");
  if (isNumber(totals.transcriptBytes)) tile("Transcripts", formatBytes(totals.transcriptBytes), "The terminals' transcript files on disk");
  if (isNumber(body.elu?.utilization)) {
    tile("Event loop", `${(body.elu.utilization * 100).toFixed(1)}%`,
      `Event-loop utilization${isNumber(body.elu.windowS) ? ` over the last ${body.elu.windowS} s` : ""}`);
  }
  if (isNumber(body.uptimeS)) tile("Uptime", formatDuration(body.uptimeS));
  return tiles.length ? `<div class="settings-stats">${tiles.join("")}</div>` : "";
}

function budgetsHtml(budgets) {
  const items = Array.isArray(budgets?.items) ? budgets.items : [];
  if (!items.length && !budgets?.preset) return "";
  const rows = items.map((item) => {
    const source = typeof item.source === "string" ? item.source : "";
    const fromEnv = source === "env" || source === ".env.local";
    const raw = item.value !== null && typeof item.value === "object" ? JSON.stringify(item.value) : String(item.value ?? "unset");
    // A byte budget (its key says so) reads as a size; the exact count is its title.
    const bytes = /Bytes$/.test(String(item.key)) && isNumber(item.value);
    return `<li class="settings-budget" data-budget="${escapeHtml(String(item.key))}">
        <code>${escapeHtml(String(item.key))}</code>
        <span${bytes ? ` title="${escapeHtml(`${raw} bytes`)}"` : ""}>${escapeHtml(bytes ? formatBytes(item.value) : raw)}</span>
        ${source ? `<span class="settings-tag${fromEnv ? " is-env" : ""}"${item.env ? ` title="${escapeHtml(String(item.env))}"` : ""}>${escapeHtml(source)}</span>` : ""}
      </li>`;
  });
  const preset = budgets?.preset ? `<div class="settings-hint">Preset: <code>${escapeHtml(String(budgets.preset))}</code></div>` : "";
  return `<div class="settings-subhead">Budgets</div>${preset}${rows.length ? `<ul class="settings-budgets">${rows.join("")}</ul>` : ""}`;
}

function sortHeaderHtml(key, label) {
  const active = resourceSort.key === key;
  const dir = active ? resourceSort.dir : null;
  return `<th scope="col" class="is-number" aria-sort="${dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}">
      <button type="button" class="settings-sort${active ? " is-active" : ""}" data-act="res-sort" data-sort="${key}" data-focus-id="res-sort:${key}"
        title="Sort by ${escapeHtml(label.toLowerCase())}">${escapeHtml(label)}<span aria-hidden="true">${dir === "asc" ? "▴" : dir === "desc" ? "▾" : ""}</span></button>
    </th>`;
}

// Hibernate is offered where the server could take it: a ptyhost terminal
// whose summary is live, not a review and not read-only (the server still
// vets its processes: a job or a busy agent answers 409).
function hibernatable(row) {
  if (row.host !== "ptyhost" || row.hibernatedAt) return false;
  const session = terminalsSlice.get().allTerminals.find((terminal) => terminal?.id === row.id);
  return Boolean(session) && session.alive !== false && !session.review && !session.readOnly && !session.hibernated;
}

function hibernateStepHtml(row, step) {
  const id = escapeHtml(String(row.id));
  const error = step.error ? `<div class="settings-error" role="alert">${escapeHtml(step.error)}</div>` : "";
  const busyAttr = step.pending ? ' aria-disabled="true"' : "";
  return `<span class="settings-resource-actions is-confirming" role="group" aria-label="Hibernate this terminal">
      <button type="button" class="settings-mini is-danger" data-act="res-hibernate-confirm" data-terminal="${id}" data-focus-id="res-hibernate-confirm:${id}"
        title="Ends its shell and agent; the history stays, and Restore or Enter in its window starts a fresh shell and resumes the agent"${busyAttr}>${step.pending ? "Hibernating…" : "Hibernate terminal?"}</button>
      <button type="button" class="settings-mini" data-act="res-hibernate-cancel" data-terminal="${id}" data-focus-id="res-hibernate-cancel:${id}"${busyAttr}>Cancel</button>
    </span>${error}`;
}

function resourceActionsHtml(row) {
  const id = escapeHtml(String(row.id));
  if (hibernateSteps.has(row.id) && !closeSteps.has(row.id)) return hibernateStepHtml(row, hibernateSteps.get(row.id));
  const step = closeSteps.get(row.id);
  const error = step?.error ? `<div class="settings-error" role="alert">${escapeHtml(step.error)}</div>` : "";
  if (step) {
    // In flight: aria-disabled (a disabled button drops focus to <body>); the
    // click handler ignores them meanwhile.
    const busyAttr = step.pending ? ' aria-disabled="true"' : "";
    return `<span class="settings-resource-actions is-confirming" role="group" aria-label="Close this terminal">
        <button type="button" class="settings-mini is-danger" data-act="res-close-confirm" data-terminal="${id}" data-focus-id="res-close-confirm:${id}"
          title="Ends its shell and everything running in it"${busyAttr}>${step.pending ? "Closing…" : "Close terminal?"}</button>
        <button type="button" class="settings-mini" data-act="res-close-cancel" data-terminal="${id}" data-focus-id="res-close-cancel:${id}"${busyAttr}>Cancel</button>
      </span>${error}`;
  }
  const placed = Boolean(workspaceKeyForTerminalId(row.id));
  return `<span class="settings-resource-actions">
      <button type="button" class="settings-mini" data-act="res-jump" data-terminal="${id}" data-focus-id="res-jump:${id}"${
        placed ? ' title="Close Settings and show this terminal"' : ' disabled title="Not in a workspace"'
      }>Jump</button>
      ${hibernatable(row)
        ? `<button type="button" class="settings-mini" data-act="res-hibernate" data-terminal="${id}" data-focus-id="res-hibernate:${id}"
        title="End its shell and agent now and keep the history (asks first)">Hibernate</button>`
        : ""}
      <button type="button" class="settings-mini" data-act="res-close" data-terminal="${id}" data-focus-id="res-close:${id}">Close</button>
    </span>`;
}

function terminalRowHtml(row) {
  const label = terminalLabel(row);
  const rss = RESOURCE_SORTS.rss(row);
  const mirror = row.mirror || {};
  const cell = (col, value, text, title = "") =>
    `<td class="is-number" data-col="${col}" data-value="${value === null ? "" : value}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(text)}</td>`;
  const mirrorTitle = [
    isNumber(mirror.rows) && isNumber(mirror.cols) ? `${mirror.rows}×${mirror.cols}` : "",
    isNumber(mirror.bufferRows) ? `${mirror.bufferRows} buffer rows` : "",
    mirror.state || "",
  ].filter(Boolean).join(", ");
  return `<tr data-terminal-id="${escapeHtml(String(row.id))}">
      <td class="settings-resource-name" title="${escapeHtml(`${label}\n${row.id}`)}">${escapeHtml(label)}</td>
      <td class="settings-resource-host">${escapeHtml(row.host || "—")}${isNumber(row.hostPid) ? `<span class="settings-resource-pid">${row.hostPid}</span>` : ""}${
        row.hibernatedAt ? `<span class="settings-tag" data-hibernated title="${escapeHtml(`Hibernated ${new Date(row.hibernatedAt).toLocaleString()}`)}">hibernated</span>` : ""
      }</td>
      ${cell("rss", rss, formatBytes(kbToBytes(rss)), `host ${formatBytes(kbToBytes(row.hostRssKb))} + descendants ${formatBytes(kbToBytes(row.descendantsRssKb))}`)}
      ${cell("descendants", RESOURCE_SORTS.descendants(row), isNumber(row.descendants) ? String(row.descendants) : "—",
        isNumber(row.descendantsRssKb) ? `${formatBytes(kbToBytes(row.descendantsRssKb))} together` : "")}
      ${cell("transcript", RESOURCE_SORTS.transcript(row), formatBytes(row.transcriptBytes))}
      ${cell("mirror", RESOURCE_SORTS.mirror(row), mirror.estBytes ? formatBytes(mirror.estBytes) : "—", mirrorTitle)}
      <td class="is-number" data-col="viewers">${isNumber(row.viewers) ? row.viewers : "—"}</td>
      <td class="is-number" data-col="last-output"${isNumber(row.lastOutputAt) ? ` title="${escapeHtml(new Date(row.lastOutputAt).toLocaleString())}"` : ""}>${escapeHtml(formatAgo(row.lastOutputAt))}</td>
      <td>${resourceActionsHtml(row)}</td>
    </tr>`;
}

function terminalTableHtml(terminals) {
  if (!terminals.length) return `<div class="settings-subhead">Terminals</div>${hint("No terminals are open.")}`;
  return `<div class="settings-subhead">Terminals</div>
    <div class="settings-table-wrap">
      <table class="settings-table settings-resources">
        <thead><tr>
          <th scope="col">Terminal</th>
          <th scope="col">Host</th>
          ${sortHeaderHtml("rss", "RSS")}
          ${sortHeaderHtml("descendants", "Descendants")}
          ${sortHeaderHtml("transcript", "Transcript")}
          ${sortHeaderHtml("mirror", "Mirror")}
          <th scope="col" class="is-number">Viewers</th>
          <th scope="col" class="is-number">Last output</th>
          <th scope="col"><span class="visually-hidden">Actions</span></th>
        </tr></thead>
        <tbody>${sortedTerminals(terminals).map(terminalRowHtml).join("")}</tbody>
      </table>
    </div>`;
}

function resourcesHtml() {
  const result = data.diagnostics;
  if (result?.status === 404) return section("resources", "Resources", hint("Not supported by this server (restart it to update)."));
  const body = result?.ok && result.body && typeof result.body === "object" ? result.body : null;
  if (!body) {
    const message = !result || result.status === 0
      ? "Couldn't reach the server for the resource figures."
      : typeof result.body?.error === "string" && result.body.error
        ? result.body.error
        : `Couldn't read the resource figures (HTTP ${result.status}).`;
    return section("resources", "Resources", `<div class="settings-error" role="alert">${escapeHtml(message)}</div>`);
  }
  const terminals = Array.isArray(body.terminals) ? body.terminals.filter((row) => row && row.id != null) : null;
  const read = isNumber(body.at) ? `Read at ${new Date(body.at).toLocaleTimeString()}. ` : "";
  return section("resources", "Resources", [
    hint(`${read}Memory is resident (RSS); a mirror's size is an estimate.`),
    resourceTotalsHtml(body),
    typeof body.processError === "string" && body.processError
      ? `<div class="settings-error" role="alert">${escapeHtml(`Process sizes are unavailable: ${body.processError}`)}</div>`
      : "",
    budgetsHtml(body.budgets),
    terminals ? terminalTableHtml(terminals) : "",
  ].join(""));
}

// --- Storage (GET /api/storage, POST /api/storage/apply, 5.14) --------------------

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isoMs = (iso) => (typeof iso === "string" ? Date.parse(iso) : NaN);

// What the pass kept, or a rule it skipped (the answer's skipped[].reason).
// A reason missing here is a transcript not trimmed now (in use, still running).
const STORAGE_SKIPS = Object.freeze({
  "orphan-young": (n) => `${plural(n, "file")} of closed terminals under a day old`,
  "live-daemon": (n) => `${plural(n, "file")} a running process names`,
  "ps-failed": (n) => `${plural(n, "file")} kept: the process check failed`,
  "registry-quarantined": () => "orphans not checked this boot: terminals.json could not be read",
  "registry-newer": () => "orphans not checked this boot: terminals.json is from a newer version",
  "registry-problem": () => "orphans not checked this boot: terminals.json had a problem",
  "registry-rediscovered": () => "orphans not checked this boot: it adopted terminal hosts terminals.json did not list",
  "registry-empty": () => "orphans not checked this boot: no terminal is registered beside existing transcripts",
  "restore-unknown": () => "orphans not checked yet: the terminal restore has not reported",
  "over-budget": () => "transcripts stay over their budget: nothing more can be trimmed now",
  "scan-failed": (_n, provider) => `${provider ? providerLabel(provider) : "a provider"} could not be scanned (see the server log)`,
  // 5.15: the state files' quarantine, the requests plugin's run logs, and
  // the plugin host's path wall.
  "quarantine-newest": (n) => `the newest quarantined copy of ${plural(n, "file")} (kept at any age)`,
  "quarantine-young": (n) => `${plural(n, "quarantined copy", "quarantined copies")} under 30 days old`,
  "request-busy": (n) => `the run logs of ${plural(n, "request")} with a run or merge in progress`,
  "outside-plugin-state": (n, provider) => `${plural(n, "file")} ${provider ? providerLabel(provider) : "a plugin"} named outside its own state (dropped)`,
});

// The providers (GET /api/storage names each candidate's `provider` id; the
// server's labels, mirrored): a provider missing here shows its id.
const STORAGE_PROVIDERS = Object.freeze({
  terminals: "Terminals",
  "state.quarantine": "Quarantined state files",
  "state.backups": "State file backups",
  "requests.runLogs": "Request run logs",
  "pr-reviews.launchReceipts": "Review launch receipts",
});
const providerLabel = (id) => STORAGE_PROVIDERS[id] || String(id || "");

// A candidate's `reason` (the core's RETENTION_REASONS); another shows raw.
const STORAGE_REASONS = Object.freeze({
  orphan: "orphan: nothing owns it",
  idle: "idle past its window",
  budget: "over the transcripts' budget",
  expired: "past its retention window",
  superseded: "older than the backups kept",
});

// A category no rule ever removes from (5.15): its row says so.
const STORAGE_KEPT = Object.freeze({
  tasksHistory: "Kept for good: no retention rule ever removes it (the WAKE history of finished tasks).",
});

// Why an apply left a listed file (its answer's skipped[].reason, re-checked
// per file), read after a count ("2 already gone"); another shows raw.
const STORAGE_APPLY_SKIPS = Object.freeze({
  gone: "already gone",
  changed: "changed since the list",
  young: "written to since the list",
  small: "already small",
  registered: "of a terminal registered again",
  "registry-problem": "kept while terminals.json has a problem",
  "in-use": "in use",
  busy: "of a request with a run or merge",
  status: "of a request reopened since",
  off: "kept because the rule is off now",
  kept: "no longer beyond the copies kept",
  "plugin-not-running": "kept while its plugin is not running",
  stopping: "left because the server is stopping",
});

function storageBodyOf(result) {
  return result?.ok && result.body && typeof result.body === "object" ? result.body : null;
}

const storageCandidates = (list) => (Array.isArray(list) ? list.filter((c) => c && typeof c.path === "string") : []);

function storageModeHtml(body) {
  const mode = body.mode === "enforce" ? "enforce" : "report";
  const armedBy = body.armedBy === "env"
    ? "SCRIPTORIUM_RETENTION names it"
    : body.armedBy === "new-install"
      ? "this install began on the default budgets"
      : `Apply now${Number.isFinite(isoMs(body.enforceArmedAt)) ? `, ${new Date(isoMs(body.enforceArmedAt)).toLocaleString()}` : ""}`;
  const text = mode === "report"
    ? "Report: a pass only lists. Nothing is removed or trimmed unless you press Apply now."
    : body.armed
      ? `Enforce: each pass (once after boot, then daily) removes and trims what it lists. Armed by ${armedBy}.`
      : "Enforce, waiting: a pass only lists until your first Apply now, which arms the daily pass.";
  return `<div class="settings-row-head">
      <span class="settings-tag${mode === "enforce" && !body.armed ? " is-restart" : ""}" data-storage-mode="${mode}">${mode}${mode === "enforce" && !body.armed ? ", waiting" : ""}</span>
      <span class="settings-hint">${escapeHtml(text)}</span>
    </div>`;
}

function storageCategoriesHtml(body) {
  const all = Array.isArray(body.categories) ? body.categories.filter((c) => c && typeof c.id === "string") : [];
  const shown = all.filter((c) => (isNumber(c.bytes) && c.bytes > 0) || (isNumber(c.files) && c.files > 0));
  if (!shown.length) return hint(body.categoriesAt ? "The state dir is empty." : "Not counted yet.");
  const files = all.reduce((sum, c) => sum + (isNumber(c.files) ? c.files : 0), 0);
  const total = isNumber(body.totals?.stateBytes) ? body.totals.stateBytes : all.reduce((sum, c) => sum + (isNumber(c.bytes) ? c.bytes : 0), 0);
  const atLeast = (partial) => (partial ? "≥ " : "");
  const rows = shown.map((c) => `<tr data-category="${escapeHtml(c.id)}">
      <td>${escapeHtml(c.label || c.id)}${STORAGE_KEPT[c.id]
        ? ` <span class="settings-tag" data-storage-kept title="${escapeHtml(STORAGE_KEPT[c.id])}">kept for good</span>`
        : ""}</td>
      <td class="is-number" data-col="bytes" data-value="${isNumber(c.bytes) ? c.bytes : ""}" title="${escapeHtml(`${c.bytes} bytes`)}">${atLeast(c.partial)}${escapeHtml(formatBytes(c.bytes))}</td>
      <td class="is-number" data-col="files">${atLeast(c.partial)}${isNumber(c.files) ? c.files : "—"}</td>
    </tr>`);
  return `<div class="settings-table-wrap">
      <table class="settings-table settings-storage-categories">
        <thead><tr><th scope="col">Category</th><th scope="col" class="is-number">Size</th><th scope="col" class="is-number">Files</th></tr></thead>
        <tbody>${rows.join("")}
          <tr class="settings-storage-total" data-category="total">
            <td>All of the state dir</td>
            <td class="is-number" data-col="bytes" data-value="${total}" title="${escapeHtml(`${total} bytes`)}">${atLeast(body.categoriesPartial)}${escapeHtml(formatBytes(total))}</td>
            <td class="is-number" data-col="files">${atLeast(body.categoriesPartial)}${files}</td>
          </tr>
        </tbody>
      </table>
    </div>`;
}

function storageCandidatesHtml(candidates) {
  const rows = candidates.map((c) => {
    const action = c.action === "trim" ? `trim to ${formatBytes(c.afterBytes)}` : "delete";
    const modified = isoMs(c.modifiedAt);
    const reason = String(c.reason || "");
    return `<tr data-storage-path="${escapeHtml(c.path)}" data-provider="${escapeHtml(String(c.provider || ""))}">
        <td class="settings-storage-path" title="${escapeHtml(c.path)}"><code>${escapeHtml(c.path)}</code></td>
        <td data-col="provider">${escapeHtml(c.provider ? providerLabel(c.provider) : "—")}</td>
        <td data-col="action">${escapeHtml(action)}</td>
        <td data-col="reason" data-reason="${escapeHtml(reason)}">${escapeHtml(STORAGE_REASONS[reason] || reason)}</td>
        <td class="is-number" data-col="bytes" title="${escapeHtml(`${c.bytes} bytes`)}">${escapeHtml(formatBytes(c.bytes))}</td>
        <td class="is-number"${Number.isFinite(modified) ? ` title="${escapeHtml(new Date(modified).toLocaleString())}"` : ""}>${escapeHtml(Number.isFinite(modified) ? formatAgo(modified) : "—")}</td>
      </tr>`;
  });
  return `<div class="settings-table-wrap settings-storage-list">
      <table class="settings-table settings-storage-candidates">
        <thead><tr><th scope="col">File (in the state dir)</th><th scope="col">Kind</th><th scope="col">Action</th><th scope="col">Why</th><th scope="col" class="is-number">Size</th><th scope="col" class="is-number">Modified</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </div>`;
}

// "delete 5 files and trim 1 transcript, freeing about 1.2 MB"
function storageActsText(candidates, totals) {
  const deletes = candidates.filter((c) => c.action !== "trim").length;
  const trims = candidates.length - deletes;
  const acts = [deletes ? `delete ${plural(deletes, "file")}` : "", trims ? `trim ${plural(trims, "transcript")}` : ""].filter(Boolean).join(" and ");
  return `${acts}${isNumber(totals?.freeBytes) ? `, freeing about ${formatBytes(totals.freeBytes)}` : ""}`;
}

function storageSkipsHtml(skipped) {
  const counts = new Map();
  for (const s of Array.isArray(skipped) ? skipped : []) {
    if (!s || typeof s.reason !== "string") continue;
    const key = `${s.provider || ""}\u0000${s.reason}`;
    const prior = counts.get(key);
    counts.set(key, { provider: s.provider, reason: s.reason, count: (prior?.count || 0) + (isNumber(s.count) ? s.count : 1) });
  }
  // An unlisted reason: the terminals provider's is a transcript not trimmed
  // now (in use, still running); another provider's, a file kept.
  const phrases = [...counts.values()].map(({ provider, reason, count }) =>
    STORAGE_SKIPS[reason]?.(count, provider) ??
      (!provider || provider === "terminals"
        ? `${plural(count, "transcript")} not trimmed now (${reason})`
        : `${plural(count, "file")} of ${providerLabel(provider)} kept (${reason})`));
  return phrases.length ? `<div class="settings-hint" data-storage-skipped>${escapeHtml(`Kept: ${phrases.join(" · ")}.`)}</div>` : "";
}

function storageLastPassHtml(lastPass) {
  if (!lastPass || typeof lastPass !== "object") return "";
  const at = isoMs(lastPass.at);
  const acted = lastPass.acted
    ? `: removed ${lastPass.removed ?? 0}, trimmed ${lastPass.trimmed ?? 0}, freed ${formatBytes(lastPass.freedBytes ?? 0)}${lastPass.failed ? `, ${lastPass.failed} failed` : ""}`
    : `, listed ${plural(isNumber(lastPass.candidates) ? lastPass.candidates : 0, "file")}` +
      (lastPass.deferred === "restore" ? "; acting waits for the terminals restored at boot to settle" : "");
  return hint(`Last pass ${Number.isFinite(at) ? formatAgo(at) : ""} (${lastPass.trigger === "boot" ? "after boot" : lastPass.trigger || "pass"}, ${lastPass.mode || "?"})${acted}.`);
}

function storageResultText(answer) {
  const removed = isNumber(answer.removed) ? answer.removed : 0;
  const trimmed = isNumber(answer.trimmed) ? answer.trimmed : 0;
  const acts = [removed ? `removed ${plural(removed, "file")}` : "", trimmed ? `trimmed ${plural(trimmed, "transcript")}` : ""].filter(Boolean).join(" and ");
  const parts = [acts
    ? `${acts[0].toUpperCase()}${acts.slice(1)}; freed ${formatBytes(isNumber(answer.freedBytes) ? answer.freedBytes : 0)}.`
    : "Nothing was removed or trimmed."];
  const skipped = Array.isArray(answer.skipped) ? answer.skipped.filter(Boolean) : [];
  if (skipped.length) {
    // Each file the apply re-checked and left, by why (5.15 added most).
    const why = new Map();
    for (const s of skipped) {
      const reason = typeof s.reason === "string" && s.reason ? s.reason : "changed";
      why.set(reason, (why.get(reason) || 0) + 1);
    }
    const reasons = [...why].map(([reason, n]) => `${n} ${STORAGE_APPLY_SKIPS[reason] || reason}`).join(", ");
    parts.push(`${plural(skipped.length, "file")} left as ${skipped.length === 1 ? "it was" : "they were"} (${reasons}).`);
  }
  if (answer.armedNow) parts.push("Enforce is armed now: each daily pass acts on its own from here on.");
  return parts.join(" ");
}

function storageResultHtml() {
  if (!storageResult) return "";
  const failed = Array.isArray(storageResult.failed) ? storageResult.failed : [];
  const failures = failed.length
    ? `<div class="settings-error" role="alert">${escapeHtml(`${plural(failed.length, "file")} failed: ${failed.slice(0, 3).map((f) => `${f.path || f.provider} (${f.error || "error"})`).join(", ")}${failed.length > 3 ? ", …" : ""}`)}</div>`
    : "";
  return `<div class="settings-hint" role="status" data-storage-result>${escapeHtml(storageResultText(storageResult))}</div>${failures}`;
}

function storageConfirmHtml(step) {
  const busyAttr = step.pending ? ' aria-disabled="true"' : "";
  const note = step.mode === "report"
    ? "Report mode stays: later passes only list again."
    : step.armed
      ? ""
      : "This also arms enforce: from then on each daily pass acts on its own.";
  return `<div class="settings-storage-confirm" role="group" aria-label="Apply now">
      <div class="settings-label">${escapeHtml(`Apply now will ${storageActsText(step.candidates, step.totals)}. This cannot be undone.`)}</div>
      ${hint(note)}
      ${storageCandidatesHtml(step.candidates)}
      <span class="settings-actions">
        <button type="button" class="settings-mini is-danger" data-act="storage-confirm" data-focus-id="storage-confirm"${busyAttr}>${
          step.pending ? "Applying…" : escapeHtml(`Apply to ${plural(step.candidates.length, "file")}`)
        }</button>
        <button type="button" class="settings-mini" data-act="storage-cancel" data-focus-id="storage-cancel"${busyAttr}>Cancel</button>
      </span>
    </div>`;
}

function storageHtml() {
  const result = data.storage;
  if (result?.status === 404) return section("storage", "Storage", hint("Not supported by this server (restart it to update)."));
  const body = storageBodyOf(result);
  if (!body) {
    const message = !result || result.status === 0
      ? "Couldn't reach the server for the storage figures."
      : typeof result.body?.error === "string" && result.body.error
        ? result.body.error
        : `Couldn't read the storage figures (HTTP ${result.status}).`;
    return section("storage", "Storage", `<div class="settings-error" role="alert">${escapeHtml(message)}</div>`);
  }
  const candidates = storageCandidates(body.candidates);
  const counted = isoMs(body.categoriesAt);
  const parts = [
    hint(`Disk the state dir uses, by category: sizes only, no file is opened${Number.isFinite(counted) ? `; counted ${formatAgo(counted)}` : ""}.`),
    storageCategoriesHtml(body),
    body.categoriesPartial ? hint("The count stopped early: a size marked ≥ is at least that.") : "",
    '<div class="settings-subhead">Retention</div>',
    storageModeHtml(body),
  ];
  if (body.pending) {
    parts.push(hint("The first pass runs once the terminals restored at boot have settled; nothing is listed yet."));
  } else {
    const totals = body.totals || {};
    const count = isNumber(totals.candidates) ? totals.candidates : candidates.length;
    parts.push(`<div class="settings-label" data-storage-summary>${escapeHtml(count
      ? `${plural(count, "file")} could be removed or trimmed: ${formatBytes(totals.bytes)}, freeing about ${formatBytes(totals.freeBytes)}.`
      : "Nothing to remove or trim.")}</div>`);
    parts.push(storageSkipsHtml(body.skipped), storageLastPassHtml(body.lastPass));
  }
  if (storageStep) {
    parts.push(storageConfirmHtml(storageStep));
  } else {
    const canApply = !body.pending && candidates.length > 0 && typeof body.scanId === "string";
    parts.push(`<span class="settings-actions">
        <button type="button" class="settings-mini is-danger" data-act="storage-apply" data-focus-id="storage-apply"${
          canApply ? ' title="Lists the files first; nothing happens until you confirm"' : " disabled"
        }>Apply now…</button>
        ${candidates.length ? `<button type="button" class="settings-mini" data-act="storage-list" data-focus-id="storage-list" aria-expanded="${storageListOpen}">${
          storageListOpen ? "Hide the files" : escapeHtml(`Show the ${plural(candidates.length, "file")}`)
        }</button>` : ""}
      </span>`);
    if (storageListOpen && candidates.length) parts.push(storageCandidatesHtml(candidates));
  }
  if (storageError) parts.push(`<div class="settings-error" role="alert" data-storage-error>${escapeHtml(storageError)}</div>`);
  parts.push(storageResultHtml());
  return section("storage", "Storage", parts.join(""));
}

function problemLine(problem) {
  const file = problem.file || problem.name || "a state file";
  if (problem.code === "corrupt") {
    return `${file} could not be read${problem.quarantinedTo ? `; it was moved aside as ${problem.quarantinedTo} (beside it, in the state dir)` : ""}.`;
  }
  if (problem.code === "newer") return `${file} is from a newer version; changes to it are not saved this session.`;
  if (problem.code === "backup-failed") return `${file} was migrated without a backup copy.`;
  if (problem.code === "diagnostics") return "The configuration has problems (listed above).";
  return `${file}: ${problem.code || "problem"}.`;
}

function problemsHtml() {
  const diagnostics = Array.isArray(data.status.diagnostics) ? data.status.diagnostics : [];
  const files = Array.isArray(data.status.stateFiles) ? data.status.stateFiles : [];
  const backups = data.status.paths?.backupsDir;
  if (!diagnostics.length && !files.length) return section("problems", "Problems", hint("No problems this boot."));
  const config = diagnostics.map((d) => `<li class="settings-problem is-${escapeHtml(d.level || "warn")}">
      <span class="settings-tag">${escapeHtml(d.level || "warn")}</span>
      <span>${escapeHtml([d.env || d.key, d.reason].filter(Boolean).join(": "))}</span>
    </li>`);
  const state = files.map((p) => {
    const restorable = ["corrupt", "newer", "backup-failed"].includes(p.code) && p.name;
    return `<li class="settings-problem">
        <span>${escapeHtml(problemLine(p))}</span>
        ${restorable ? `<code class="settings-command">node scripts/state.mjs restore ${escapeHtml(p.name)}</code>` : ""}
      </li>`;
  });
  return section(
    "problems",
    "Problems",
    `<ul class="settings-problems">${config.concat(state).join("")}</ul>${
      backups ? hint(`Backups live in ${backups}; state.mjs restore picks the newest one (or --from <path>).`) : ""
    }`,
  );
}

function pluginsHtml() {
  const client = new Map((pluginHost.status().plugins || []).map((entry) => [entry.id, entry]));
  const items = data.plugins.map((plugin) => {
    const loaded = client.get(plugin.id);
    const clientText = loaded ? `client ${loaded.state}${loaded.error ? `: ${loaded.error}` : ""}` : "";
    return `<li class="settings-plugin" data-plugin="${escapeHtml(plugin.id)}">
        <span class="settings-agent-name">${escapeHtml(plugin.title || plugin.id)}</span>
        <span class="settings-tag${plugin.state === "on" ? " is-ok" : ""}">${escapeHtml(plugin.state || "unknown")}</span>
        ${plugin.pending ? '<span class="settings-tag is-restart">restart to apply</span>' : ""}
        ${hint([plugin.reason, clientText].filter(Boolean).join(" · "))}
      </li>`;
  });
  const panels = pluginHost.settings
    .list()
    .map((panel) => `<div class="settings-plugin-panel" data-plugin-panel="${escapeHtml(panel.id)}">
        <div class="settings-label">${escapeHtml(panel.title || panel.id)}</div>
        <div class="settings-plugin-panel-body"></div>
      </div>`);
  if (!items.length && !panels.length) return "";
  return section("plugins", "Plugins", `${items.length ? `<ul class="settings-plugins">${items.join("")}</ul>` : ""}${panels.join("")}`);
}

function definitionList(items) {
  return `<dl class="settings-dl">${items
    .map(([term, value]) => `<dt>${escapeHtml(term)}</dt><dd><code>${escapeHtml(value || "")}</code></dd>`)
    .join("")}</dl>`;
}

function section(id, title, inner) {
  return `<section class="settings-section" data-section="${id}"><h3 class="workspace-config-label">${escapeHtml(title)}</h3>${inner}</section>`;
}

function checklistHtml() {
  const binaries = data.status.agents || {};
  const foundKinds = AGENT_KINDS.filter((kind) => typeof binaries[kind] === "string" && binaries[kind]);
  // Steps 2 and 3 are about the integrations a login backs (the rest are plain
  // switches, and a few start on).
  const entries = (Array.isArray(data.status.integrations) ? data.status.integrations : [])
    .filter((entry) => CREDENTIAL_INTEGRATIONS.includes(entry.id));
  const enabled = entries.filter((entry) => entry.enabled);
  const waiting = enabled.filter((entry) => entry.configured === false);
  return `<section class="settings-checklist" data-section="checklist">
      <p class="settings-intro">Welcome. Four steps, all optional, and everything here stays in Settings (the gear) afterwards.</p>
      <ol class="settings-steps">
        <li class="${foundKinds.length ? "is-done" : ""}">Agents detected: ${
          foundKinds.length ? escapeHtml(foundKinds.join(", ")) : "none on the PATH yet (see Agents below)"
        }.</li>
        <li class="${enabled.length ? "is-done" : ""}">Choose integrations: Slack, Linear, Gmail and Google Calendar start off; turn on the ones you use below.</li>
        <li class="${enabled.length && !waiting.length ? "is-done" : ""}">Connect each one you turned on${
          waiting.length ? ` (${waiting.length} waiting)` : ""
        }.</li>
        <li>Done: press Done below when you are finished.</li>
      </ol>
    </section>`;
}

function restartBarHtml() {
  if (!restartPending.size) return "";
  const keys = [...restartPending.keys()];
  const restart = pluginHost.services.get("server-restart");
  const ui = restart?.state();
  const button = ui
    ? `<div class="settings-restart-action" data-restart-action><button type="button" class="chip-connect-submit" data-act="restart" data-focus-id="restart"${
        ui.busy ? " disabled" : ""
      }>${escapeHtml(ui.label)}</button>${ui.error ? `<pre class="thread-action-error">${escapeHtml(ui.error)}</pre>` : ""}</div>`
    : '<span class="settings-hint">Restart the server to apply them (<code>scripts/server.sh restart</code>).</span>';
  return `<div class="settings-restart" role="status">
      <span><span class="settings-tag is-restart">restart to apply</span> ${escapeHtml(keys.join(", "))}</span>
      ${button}
    </div>`;
}

// Re-rendering replaces the body's and the foot's controls: keep the focused
// one and each typed draft (another row's answer must not eat what is being
// typed). Focus a render did not destroy (✕, the panel) is left alone.
function captureUi() {
  const active = document.activeElement && panelEl.contains(document.activeElement) ? document.activeElement : null;
  const drafts = new Map();
  for (const input of bodyEl.querySelectorAll("input[data-focus-id]:not([type=checkbox])")) {
    drafts.set(input.dataset.focusId, { value: input.value, start: input.selectionStart, end: input.selectionEnd });
  }
  return { active, focusId: active?.dataset?.focusId || null, drafts };
}

function restoreUi({ active, focusId, drafts }) {
  for (const input of bodyEl.querySelectorAll("input[data-focus-id]:not([type=checkbox])")) {
    const draft = drafts.get(input.dataset.focusId);
    if (draft && !input.disabled) input.value = draft.value;
  }
  if (!active || active.isConnected) return;
  // frame.js's Disconnect controls carry no focus id: its own microtask
  // (keepDisconnectFocus, queued by this render) refocuses the same control.
  if (!focusId && active.closest?.(".integration-disconnect")) return;
  const target = focusId ? panelEl.querySelector(`[data-focus-id="${CSS.escape(focusId)}"]`) : null;
  if (target && !target.disabled) {
    target.focus({ preventScroll: true });
    const draft = drafts.get(focusId);
    if (draft && typeof target.setSelectionRange === "function" && draft.start != null) {
      try {
        target.setSelectionRange(draft.start, draft.end);
      } catch {
        // not a text input
      }
    }
  } else {
    panelEl.focus({ preventScroll: true });
  }
}

function render() {
  if (!open) return;
  titleEl.textContent = checklist ? "Welcome: first-run setup" : "Settings";
  const ui = captureUi();
  if (!data) {
    bodyEl.innerHTML = loadError
      ? `<div class="settings-error" role="alert">${escapeHtml(loadError)}</div>`
      : '<div class="settings-hint">Loading…</div>';
  } else {
    bodyEl.innerHTML = [
      loadError ? `<div class="settings-error" role="alert">${escapeHtml(loadError)}</div>` : "",
      data.newer ? '<div class="settings-error" role="alert">settings.json is from a newer version: nothing here can be changed this session.</div>' : "",
      checklist ? checklistHtml() : "",
      restartBarHtml(),
      integrationsHtml(),
      displayHtml(),
      agentsHtml(),
      aboutHtml(),
      pathsHtml(),
      instanceHtml(),
      resourcesHtml(),
      storageHtml(),
      problemsHtml(),
      pluginsHtml(),
    ].join("");
    renderPluginPanels();
  }
  // The foot changes only with the mode: rewritten only then, so Done keeps
  // its focus (and a click in flight its target) across body renders.
  const foot = checklist
    ? '<span class="settings-keys">esc skips setup</span><button type="button" class="chip-connect-submit" data-act="onboarding-done" data-focus-id="done">Done</button>'
    : '<span class="settings-keys">esc to close</span>';
  if (foot !== footHtml) {
    footEl.innerHTML = foot;
    footHtml = foot;
  }
  restoreUi(ui);
}

function renderPluginPanels() {
  for (const panel of pluginHost.settings.list()) {
    const host = bodyEl.querySelector(`[data-plugin-panel="${CSS.escape(panel.id)}"] .settings-plugin-panel-body`);
    if (!host) continue;
    try {
      if (typeof panel.render === "function") panel.render(host);
    } catch (error) {
      host.innerHTML = `<div class="settings-error" role="alert">${escapeHtml(`This panel failed: ${error?.message || error}`)}</div>`;
    }
  }
}

// --- changes ------------------------------------------------------------------

// After any change: /api/config's integrations (every chip follows), then this
// page's own reads.
async function refreshConfig() {
  ownRefresh += 1;
  try {
    await refreshIntegrations();
  } finally {
    ownRefresh -= 1;
  }
}

async function afterChange() {
  await refreshConfig();
  await load();
}

async function patchSetting(key, value) {
  if (busy.has(key)) return;
  busy.add(key);
  rowErrors.delete(key);
  render();
  const result = await sendJson("/api/settings", "PATCH", { [key]: value });
  busy.delete(key);
  if (!result.ok) {
    rowErrors.set(key, errorText(result, "That change was not saved."));
    render();
    return;
  }
  const needsRestart = Array.isArray(result.body.restartRequired) ? result.body.restartRequired : [];
  for (const changed of needsRestart) restartPending.set(changed, null);
  await afterChange();
}

async function submitConnect(form) {
  const cred = form.dataset.cred;
  const spec = CONNECT[cred];
  if (!spec || busy.has(`connect:${cred}`)) return;
  const payload = {};
  for (const field of spec.fields) {
    const value = String(form.elements[field.name]?.value || "").trim();
    if (!value && field.required) {
      form.elements[field.name]?.focus();
      return;
    }
    if (value) payload[field.name] = value;
  }
  busy.add(`connect:${cred}`);
  connectErrors.delete(cred);
  render();
  const result = await sendJson(spec.route, "POST", payload);
  busy.delete(`connect:${cred}`);
  if (!result.ok) {
    connectErrors.set(cred, errorText(result, "That didn't work. Check it and try again."));
    render();
    return;
  }
  for (const input of form.querySelectorAll("input")) input.value = "";
  for (const input of bodyEl.querySelectorAll(`[data-focus-id^="connect:${cred}:"]`)) input.value = "";
  if (cred === "slack" && payload.key) window.dispatchEvent(new CustomEvent("slack:identity-changed"));
  if (cred === "google") googleClientSaved = true;
  await refreshConfig();
  // The slack (3.21), linear (3.11) and google (3.10) plugins' chips: nothing
  // while the plugin is off.
  if (cred === "slack") void pluginHost.services.get("slack.notifications")?.refresh();
  else if (cred === "linear") void pluginHost.services.get("linear.notifications")?.refresh();
  else void pluginHost.services.get("google.notifications")?.refresh();
  await load();
}

function focusControl(focusId) {
  const target = bodyEl.querySelector(`[data-focus-id="${CSS.escape(focusId)}"]`);
  if (target && !target.disabled) target.focus({ preventScroll: true });
}

// Jump: the agent-alert path (visitAgentTerminal: open its workspace, select
// it, say why when it can't). Not a dismissal: a jump from the first-run
// checklist does not complete it.
function jumpToTerminal(id) {
  closeSettingsPage({ dismissed: false });
  visitAgentTerminal(id);
}

function askCloseTerminal(id) {
  if (closeSteps.has(id)) return;
  closeSteps.set(id, { pending: false, error: "" });
  render();
  // The safe default under the keyboard: Enter now cancels.
  focusControl(`res-close-cancel:${id}`);
}

function cancelCloseTerminal(id) {
  if (closeSteps.get(id)?.pending) return;
  closeSteps.delete(id);
  render();
  focusControl(`res-close:${id}`);
}

// The confirm: closeTerminal() (DELETE, then the FE's own teardown) detaches
// the item from the active workspace only, where a window's ✕ lives; an item
// in any other workspace is detached here, once.
async function confirmCloseTerminal(id) {
  const step = closeSteps.get(id);
  if (!step || step.pending) return;
  step.pending = true;
  step.error = "";
  render();
  const owners = workspaceSlice.get().workspaces.flatMap((workspace) =>
    (workspace.items || [])
      .filter((item) => item.type === "terminal" && item.ref?.terminalId === id)
      .map((item) => ({ key: workspace.key, itemId: item.id })));
  try {
    await closeTerminal(id);
  } catch (error) {
    step.pending = false;
    step.error = error?.message || "Couldn't close the terminal.";
    // The page closed meanwhile (its steps were cleared): the status line says it.
    if (open && closeSteps.get(id) === step) render();
    else setStatus(step.error);
    return;
  }
  // closeTerminal took the first item of the workspace active as it finished.
  const handled = owners.find((owner) => owner.key === workspaceSlice.get().activeWorkspaceKey) || null;
  for (const owner of owners) {
    if (owner === handled) continue;
    wsRemoveItem(owner.key, owner.itemId).catch((error) => setStatus(error.message));
  }
  // The row leaves the cached answer now: a reload whose other reads fail keeps
  // that answer, and the closed terminal must not come back as a live row.
  const body = data?.diagnostics?.body;
  if (Array.isArray(body?.terminals)) {
    body.terminals = body.terminals.filter((row) => row.id !== id);
    if (Number.isFinite(body.terminalTotals?.count)) body.terminalTotals.count = body.terminals.length;
  }
  if (closeSteps.get(id) === step) closeSteps.delete(id);
  if (open) await load();
}

function askHibernateTerminal(id) {
  if (hibernateSteps.has(id) || closeSteps.has(id)) return;
  hibernateSteps.set(id, { pending: false, error: "" });
  render();
  // The safe default under the keyboard: Enter now cancels.
  focusControl(`res-hibernate-cancel:${id}`);
}

function cancelHibernateTerminal(id) {
  if (hibernateSteps.get(id)?.pending) return;
  hibernateSteps.delete(id);
  render();
  focusControl(`res-hibernate:${id}`);
}

// A Resources row's Hibernate, its Cancel and its confirm, by data-act.
const HIBERNATE_ACTIONS = Object.freeze({
  "res-hibernate": (id) => askHibernateTerminal(id),
  "res-hibernate-cancel": (id) => cancelHibernateTerminal(id),
  "res-hibernate-confirm": (id) => confirmHibernateTerminal(id),
});

// The confirm: one JSON POST. The server vets the terminal again (a job, a
// busy or unresumable agent: 409 with its sentence, kept in the row); a 200
// re-reads the page, whose row then says hibernated.
async function confirmHibernateTerminal(id) {
  const step = hibernateSteps.get(id);
  if (!step || step.pending) return;
  step.pending = true;
  step.error = "";
  render();
  const result = await sendJson(`/api/terminals/${encodeURIComponent(id)}/hibernate`, "POST", {});
  const payload = result.body;
  let error = "";
  if (!result.ok || payload?.ok !== true) {
    if (result.status === 0) error = "Couldn't reach the server to hibernate the terminal.";
    else if (typeof payload?.error === "string" && payload.error.trim()) error = payload.error.trim();
    else if (result.status === 404) error = "This server cannot hibernate terminals; restart it to update.";
    else error = `Couldn't hibernate the terminal (HTTP ${result.status}).`;
  }
  if (error) {
    step.pending = false;
    step.error = error;
    if (open && hibernateSteps.get(id) === step) render();
    else setStatus(error);
    return;
  }
  // The cached row says so now: a reload whose other reads fail keeps it.
  const row = (data?.diagnostics?.body?.terminals || []).find((item) => item.id === id);
  if (row) {
    row.hibernatedAt = payload.terminal?.hibernated?.at || new Date().toISOString();
    row.hostPid = null;
  }
  if (hibernateSteps.get(id) === step) hibernateSteps.delete(id);
  if (open) {
    render();
    focusControl(`res-close:${id}`);
    await load();
  }
}

// Apply now asks first: the confirm lists exactly the candidates shown now,
// and only its confirm sends (that list's scanId: the server answers 409
// scan-changed when its own list differs).
function askStorageApply() {
  const body = storageBodyOf(data?.storage);
  const candidates = storageCandidates(body?.candidates);
  if (storageStep || !body || body.pending || !candidates.length || typeof body.scanId !== "string") return;
  storageStep = {
    scanId: body.scanId,
    candidates,
    totals: body.totals || null,
    mode: body.mode,
    armed: body.armed === true,
    pending: false,
  };
  storageError = "";
  storageResult = null;
  render();
  // The safe default under the keyboard: Enter now cancels.
  focusControl("storage-cancel");
}

function cancelStorageApply() {
  if (!storageStep || storageStep.pending) return;
  storageStep = null;
  render();
  focusControl("storage-apply");
}

async function confirmStorageApply() {
  const step = storageStep;
  if (!step || step.pending) return;
  step.pending = true;
  render();
  const result = await sendJson("/api/storage/apply", "POST", { scanId: step.scanId });
  // The page closed meanwhile (close resets the step): the status line says it.
  const here = open && storageStep === step;
  if (storageStep === step) storageStep = null;
  if (result.ok) {
    if (!here) {
      setStatus(storageResultText(result.body));
      return;
    }
    storageResult = result.body;
  } else if (result.status === 409 && result.body?.code === "scan-changed" && Array.isArray(result.body.candidates)) {
    // The answer is the server's new list: show it and let the user ask again.
    const { ok: _ok, code: _code, error, ...fresh } = result.body;
    const message = typeof error === "string" && error ? error : "The list changed since it was shown: review the new one.";
    if (!here) {
      setStatus(message);
      return;
    }
    data.storage = { status: 200, ok: true, body: { ...fresh, ok: true } };
    storageError = message;
    render();
    focusControl("storage-apply");
    return;
  } else {
    const message = errorText(result, "Apply now failed. Try again.");
    if (!here) {
      setStatus(message);
      return;
    }
    storageError = message;
  }
  render();
  const appliedAt = Date.now();
  await load();
  focusControl("storage-apply");
  if (result.ok) void rereadStorageCounts(appliedAt);
}

// After an apply the server recounts the categories in the background (a big
// state dir takes a while), and the read right after it still answers the old
// counts: Storage alone is read again on a short backoff until its count is
// newer than the apply. It stops once it is, after the last delay, when the
// page closes or when a newer load comes between. All of it fits the server's
// one-minute list cache, so these reads never run a ps.
const STORAGE_REREAD_DELAYS_MS = Object.freeze([1500, 3000, 6000, 12000]);
async function rereadStorageCounts(appliedAt) {
  const mine = generation;
  for (const delay of STORAGE_REREAD_DELAYS_MS) {
    const counted = isoMs(storageBodyOf(data?.storage)?.categoriesAt);
    if (!(counted < appliedAt)) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!open || mine !== generation) return;
    const storage = await getJson("/api/storage");
    if (!open || mine !== generation || !data) return;
    data.storage = storage;
    render();
  }
}

function dismissedHere() {
  try {
    return localStorage.getItem(DISMISSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

async function completeOnboarding() {
  if (workspaceSlice.get().config) workspaceSlice.get().config.firstRun = false;
  const result = await sendJson("/api/settings", "PATCH", { [ONBOARDING_KEY]: true });
  if (result.ok) return;
  // Not saved (a newer settings.json, a server older than 2.10): this browser
  // remembers it, so the checklist does not reopen on every load.
  try {
    localStorage.setItem(DISMISSED_STORAGE_KEY, "1");
  } catch {
    // Storage blocked: this page load still never reopens it.
  }
}

// --- open / close / keys ------------------------------------------------------

function wire() {
  if (wired) return;
  wired = true;
  closeEl.addEventListener("click", () => closeSettingsPage());
  pageEl.addEventListener("mousedown", (event) => {
    if (event.target === pageEl) closeSettingsPage();
  });
  // Each chip resets itself on frame.js's window event (integration:disconnected).
  for (const id of ["slack", "linear", "google"]) {
    wireDisconnectItem(bodyEl, { id, forgetClient: id === "google", onDisconnected: () => void afterChange() });
  }
  bodyEl.addEventListener("change", (event) => {
    const target = event.target;
    if (target.matches?.('input[data-act="toggle"]')) void patchSetting(target.dataset.key, target.checked);
    else if (target.matches?.('select[data-act="select"]')) void patchSetting(target.dataset.key, target.value || null);
    else if (target.matches?.('select[data-act="theme"]')) setThemeChoice(target.value);
  });
  bodyEl.addEventListener("submit", (event) => {
    const form = event.target;
    event.preventDefault();
    if (form.dataset?.act === "connect") void submitConnect(form);
    else if (form.dataset?.act === "value") void patchSetting(form.dataset.key, String(form.elements.value?.value ?? "").trim() || null);
  });
  // Buttons by data-act (a toggle's click or a form's is the change/submit
  // listeners' business); an aria-disabled one is in flight.
  bodyEl.addEventListener("click", (event) => {
    const target = event.target.closest?.("button[data-act]");
    if (!target || !bodyEl.contains(target) || target.getAttribute("aria-disabled") === "true") return;
    const id = target.dataset.terminal || "";
    const hibernateAction = HIBERNATE_ACTIONS[target.dataset.act];
    if (hibernateAction) {
      if (id) void hibernateAction(id);
      return;
    }
    switch (target.dataset.act) {
      case "restart": {
        // A restart that keeps this page (no reload): read again, so the new
        // boot drops what it applied.
        const restart = pluginHost.services.get("server-restart");
        if (!restart) return;
        void restart.run().then(() => {
          if (open) void load();
        });
        return;
      }
      case "res-sort":
        sortResources(target.dataset.sort);
        return;
      case "res-jump":
        if (id) jumpToTerminal(id);
        return;
      case "res-close":
        if (id) askCloseTerminal(id);
        return;
      case "res-close-cancel":
        if (id) cancelCloseTerminal(id);
        return;
      case "res-close-confirm":
        if (id) void confirmCloseTerminal(id);
        return;
      case "storage-apply":
        askStorageApply();
        return;
      case "storage-cancel":
        cancelStorageApply();
        return;
      case "storage-confirm":
        void confirmStorageApply();
        return;
      case "storage-list":
        storageListOpen = !storageListOpen;
        render();
        return;
      case "notifications-enable":
        // In the click itself: the browser asks only from a gesture.
        void requestSystemNotificationPermission().then(() => render());
        return;
      default:
    }
  });
  footEl.addEventListener("click", (event) => {
    if (event.target.closest?.('[data-act="onboarding-done"]')) closeSettingsPage();
  });
  // A chip's Connect (or another re-read) while the page is open.
  window.addEventListener(INTEGRATIONS_CHANGED_EVENT, () => {
    if (open && !ownRefresh) void load();
  });
  window.addEventListener(PLUGINS_READY_EVENT, () => render());
}

// Boot: the gear (Nerd Font, like the workspace ⚙), shown unless GET
// /api/settings answers 404 (a server older than 2.9a). Any other answer,
// even a failed read, keeps it: opening reads again and says what failed.
export function initSettingsPage() {
  if (!toggleEl) return;
  const glyph = toggleEl.querySelector(".requests-toggle-glyph");
  if (glyph) {
    glyph.textContent = GEAR_GLYPH;
    glyph.classList.add("nf");
  }
  toggleEl.addEventListener("click", () => {
    if (open) closeSettingsPage();
    else openSettingsPage();
  });
  void getJson("/api/settings").then((result) => setGearVisible(result.status !== 404));
}

// firstRun: boot's one automatic open (app.js, when /api/config firstRun).
export function openSettingsPage({ firstRun = false } = {}) {
  if (firstRun) {
    if (firstRunOpened || workspaceSlice.get().config?.firstRun !== true || dismissedHere()) return;
    firstRunOpened = true;
  }
  if (open) {
    panelEl.focus({ preventScroll: true });
    return;
  }
  wire();
  open = true;
  checklist = workspaceSlice.get().config?.firstRun === true && !dismissedHere();
  focusBeforeOpen = document.activeElement;
  pageEl.hidden = false;
  toggleEl?.classList.add("active");
  render();
  panelEl.focus({ preventScroll: true });
  void load();
}

// Done, Escape, ✕ and the backdrop all end the first-run checklist.
export function closeSettingsPage({ dismissed = true } = {}) {
  if (!open) return;
  open = false;
  generation += 1;
  pageEl.hidden = true;
  toggleEl?.classList.remove("active");
  for (const id of ["slack", "linear", "google"]) resetDisconnectItem(id);
  if (checklist && dismissed) void completeOnboarding();
  checklist = false;
  bodyEl.innerHTML = "";
  footEl.innerHTML = "";
  footHtml = "";
  rowErrors.clear();
  connectErrors.clear();
  resourceSort = { ...RESOURCE_SORT_DEFAULT };
  closeSteps.clear();
  hibernateSteps.clear();
  storageStep = null;
  storageListOpen = false;
  storageResult = null;
  storageError = "";
  const previous = focusBeforeOpen;
  focusBeforeOpen = null;
  if (previous && previous !== document.body && previous.isConnected && !pageEl.contains(previous)) {
    previous.focus({ preventScroll: true });
  } else if (pageEl.contains(document.activeElement)) {
    document.activeElement.blur();
  }
}

export function isSettingsPageOpen() {
  return open;
}

function focusables() {
  return [...panelEl.querySelectorAll("button, input, select, a[href]")].filter(
    (el) => !el.disabled && el.getClientRects().length > 0,
  );
}

// Every key while the page is open (app.js's ladder page). Escape closes;
// Tab cycles inside; everything else stays with the focused control.
export function handleSettingsKeydown(event) {
  if (!open) return false;
  if (event.key === "Escape") {
    event.preventDefault();
    closeSettingsPage();
    return true;
  }
  if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const items = focusables();
    if (!items.length) return false;
    const target = event.target instanceof Element ? event.target : null;
    const inside = target && panelEl.contains(target) && target !== panelEl;
    const index = inside ? items.indexOf(target) : -1;
    const atEdge = event.shiftKey ? index <= 0 : index === items.length - 1 || index < 0;
    if (!atEdge) return false;
    event.preventDefault();
    (event.shiftKey ? items[items.length - 1] : items[0]).focus();
    return true;
  }
  return false;
}
