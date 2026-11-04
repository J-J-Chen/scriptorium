// `npm run doctor` (`node scripts/doctor.mjs [--json] [--paths]`): what this
// checkout needs, what it found and which instance it would be, before or after
// `npm start` (phase 1 increment 1.15a; the capability table, install hints and
// login-shell hits are phase 3's 3.1).
//
//   (no flag)  The report: platform, Node against package.json's engines and
//              .nvmrc, git, zsh, the agent CLIs (path through capabilities.js,
//              the resolver the server uses, and `--version` against
//              agent-adapters.js SUPPORTED), gh and whether a token is stored,
//              the optional tools and what each enables, the state dir and its
//              reason, the instance lock's holder, the port (free, this state
//              dir's server, another Scriptorium, another process), the longest
//              ptyhost socket path against the 103-byte limit, the env files,
//              the service label and whether launchd has it loaded, the mode,
//              each plugin's state as a start from this shell would decide it
//              (phase 3 3.3: the manifests, this boot's caps.static, the env
//              layers and settings.json through plugin-host.js's resolver, the
//              dry run's rows; no register(), timer or stream), then every
//              capability with its install hint.
//   --json     The same report as one JSON object on stdout.
//   --paths    Only where this install keeps things (state, logs, plist,
//              worktrees, workspaces, viewer-bin, socket dir, legacy pidfile)
//              as this shell resolves them, as a server started here would;
//              with --json, one object (Phase 5's purge reads it). `plist` is
//              the configured service label's plist path (serviceLabel),
//              whether or not it exists or runs this checkout, and its own
//              EnvironmentVariables are not applied: prove a plist is this
//              install's before acting on it. No check runs and nothing is
//              spawned.
//
// Read-only: it never writes, creates a dir, signals or starts anything, and
// talks to nothing beyond 127.0.0.1 (GET /api/config on the port, with this
// state dir's API token header when that file is readable). It does run
// commands that only read: each agent CLI's --version, `xcode-select -p`
// (macOS's /usr/bin/git is a stub; it is never run), `gh auth token` (output
// discarded: a stored token is reported, never printed, and never verified
// online), `launchctl print`, lsof, the login-shell lookup of capabilities.js
// refine(), and scripts/service-env.mjs --env/--lock (the service scripts'
// own resolver, run with this shell's env as the scripts run it).
//
// Exit 1 only when a row FAILs: an unsupported platform (win32), a Node outside
// package.json's engines, no git, or no zsh (terminals run zsh only, D9).
// Everything else is a warning or a note. Exit 2 for a usage error.
// probe-doctor drives it on stub PATHs and temp dirs.
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT = path.dirname(SCRIPT_DIR);
const USAGE = "usage: node scripts/doctor.mjs [--json] [--paths]";
export const LEVELS = Object.freeze(["ok", "note", "warn", "FAIL"]);
const CHILD_TIMEOUT_MS = 15_000;
const PORT_TIMEOUT_MS = 1_500;

// ---------------------------------------------------------------- pure rows

// The numeric core of a version ("v22.13.1" -> [22, 13, 1]), or null.
function versionParts(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? "").trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareParts(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

// One comparator of an engines range (`>=22.13`, `<27`, `^24.1`, `~22.13.0`,
// `24.x`, `*`) against [major, minor, patch]: true, false, or null when it
// does not parse. A partial version means what npm means: `>22` is `>=23`,
// `<=22` is `<23`, a bare `22` is `>=22 <23`.
function comparatorHolds(version, token) {
  if (token === "*" || token === "x" || token === "X") return true;
  const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(token);
  if (!match) return null;
  const op = match[1] || "=";
  const given = [];
  for (const part of match.slice(2, 5)) {
    if (part === undefined || /^[xX*]$/.test(part)) break;
    given.push(Number(part));
  }
  const floor = [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
  // The next version past what was given: 22 -> 23.0.0, 22.13 -> 22.14.0.
  const bump = (count) => floor.map((value, i) => (i < count - 1 ? value : i === count - 1 ? value + 1 : 0));
  const full = given.length === 3;
  const cmp = compareParts(version, floor);
  switch (op) {
    case ">=": return cmp >= 0;
    case ">": return full ? cmp > 0 : compareParts(version, bump(given.length)) >= 0;
    case "<": return cmp < 0;
    case "<=": return full ? cmp <= 0 : compareParts(version, bump(given.length)) < 0;
    case "^": {
      const lead = floor[0] > 0 || given.length === 1 ? 1 : floor[1] > 0 || given.length === 2 ? 2 : 3;
      return cmp >= 0 && compareParts(version, bump(lead)) < 0;
    }
    case "~": return cmp >= 0 && compareParts(version, bump(Math.min(given.length, 2))) < 0;
    default: return full ? cmp === 0 : cmp >= 0 && compareParts(version, bump(given.length)) < 0;
  }
}

// Does `version` satisfy an engines range? true | false | null (unparseable).
export function satisfiesRange(version, range) {
  const parts = versionParts(version);
  if (!parts || typeof range !== "string" || !range.trim()) return null;
  let any = false;
  for (const alternative of range.split("||")) {
    const tokens = alternative.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    const results = tokens.map((token) => comparatorHolds(parts, token));
    if (results.includes(null)) return null;
    if (results.every(Boolean)) any = true;
  }
  return any;
}

export function platformRow({ platform, release = "", arch = "" }) {
  const where = [release, arch && `(${arch})`].filter(Boolean).map((part) => ` ${part}`).join("");
  if (platform === "darwin") return { level: "ok", summary: `macOS${where}: supported` };
  if (platform === "linux") return { level: "note", summary: `Linux${where}: best effort (macOS is the supported platform)` };
  if (platform === "win32") return { level: "FAIL", summary: "Windows is not supported (use macOS, Linux or WSL2)" };
  return { level: "warn", summary: `${platform}: untested (macOS is the supported platform)` };
}

// Node against package.json's engines (FAIL outside it) and .nvmrc (a warning
// when this Node is another release than the one it pins).
export function nodeRow({ version, execPath = "", engines = null, nvmrc = null }) {
  const at = execPath ? ` (${execPath})` : "";
  const notes = [];
  let level = "ok";
  if (typeof engines === "string" && engines.trim()) {
    const fits = satisfiesRange(version, engines);
    if (fits === false) return { level: "FAIL", summary: `${version}${at} is outside package.json engines ${engines}` };
    if (fits === null) {
      level = "warn";
      notes.push(`cannot read package.json engines ${JSON.stringify(engines)}`);
    } else {
      notes.push(`engines ${engines}`);
    }
  }
  if (typeof nvmrc === "string" && nvmrc.trim()) {
    const pin = nvmrc.trim();
    const pinned = /^v?(\d+(?:\.\d+){0,2})$/.exec(pin);
    if (!pinned) {
      notes.push(`.nvmrc ${pin} (not a version number; not compared)`);
    } else {
      const want = pinned[1].split(".");
      const have = String(version).replace(/^v/, "").split(".");
      if (want.every((part, i) => part === have[i])) {
        notes.push(`.nvmrc ${pin}`);
      } else {
        if (level === "ok") level = "warn";
        notes.push(`.nvmrc pins ${pin}, a different release`);
      }
    }
  }
  return { level, summary: `${version}${at}${notes.length ? `: ${notes.join("; ")}` : ""}` };
}

// Where a missing tool comes from: `brew install x`, `apt install y`.
export function installHint(hints) {
  if (!hints) return "";
  const ways = [];
  if (hints.brew) ways.push(`brew install ${hints.brew}`);
  if (hints.apt) ways.push(`apt install ${hints.apt}`);
  return ways.join(" | ");
}

function toolText(tool) {
  if (!tool?.path) return "";
  return `${tool.path} (${tool.reason})`;
}

// git and zsh: present, else FAIL with the install hint (zsh: terminals need it).
// `devTools` is macOS's /usr/bin/git check (developerTools below): that file is
// only the Command Line Tools stub, a real git only when they are installed.
export function requiredToolRow(name, tool, hints, refinedHit = null, devTools = null) {
  const why = name === "zsh" ? "terminals run zsh only (D9)" : "";
  if (tool?.path && devTools && !devTools.ok) {
    return {
      level: "FAIL",
      summary: `${toolText(tool)} is the Command Line Tools stub and they are not installed (${devTools.reason}): run xcode-select --install, or brew install git and put it first on PATH`,
    };
  }
  if (tool?.path && devTools?.ok) return { level: "ok", summary: `${toolText(tool)}: developer tools at ${devTools.dir}` };
  if (tool?.path) return { level: "ok", summary: [toolText(tool), why].filter(Boolean).join(": ") };
  const parts = [`missing${name === "zsh" ? ": required for terminals (zsh only, D9)" : ""}`];
  const hint = installHint(hints);
  if (hint) parts.push(`install: ${hint}`);
  if (refinedHit) parts.push(`${refinedHit.path} ${refinedHit.note}`);
  return { level: "FAIL", summary: parts.join("; ") };
}

// What each optional tool enables, and what happens without it.
export const OPTIONAL_TOOLS = Object.freeze([
  {
    name: "terminal-notifier", on: ["darwin"],
    enables: "clickable OS notifications",
    without: "notifications fall back to osascript (no click-through)",
  },
  {
    name: "sqlite3",
    enables: "Codex session recovery, the Cursor usage chip and the WhatsApp chip",
    without: "node:sqlite stands in for Codex recovery; the Cursor usage and WhatsApp chips need the CLI",
  },
  {
    name: "lsof",
    enables: "leaked-daemon detection and process cwd lookups",
    without: "the leak monitor cannot list sockets or cwds",
  },
]);

export function optionalToolRow(spec, tool, hints, refinedHit = null) {
  if (tool?.path) return { level: "ok", summary: `${toolText(tool)}: ${spec.enables}` };
  const parts = [`missing: ${spec.without}`];
  const hint = installHint(hints);
  if (hint) parts.push(`install: ${hint}`);
  if (refinedHit) parts.push(`${refinedHit.path} ${refinedHit.note}`);
  return { level: "note", summary: parts.join("; ") };
}

// gh: present and a token stored. `token` is true (gh auth token exited 0),
// false (it exited non-zero) or a string saying why it could not tell.
export function ghRow(tool, token, hints, refinedHit = null) {
  if (!tool?.path) {
    const parts = ["missing: the Reviews page and PR lookups need it"];
    const hint = installHint(hints);
    if (hint) parts.push(`install: ${hint}`);
    if (refinedHit) parts.push(`${refinedHit.path} ${refinedHit.note}`);
    return { level: "note", summary: parts.join("; ") };
  }
  if (token === true) return { level: "ok", summary: `${toolText(tool)}: token present, not verified online` };
  if (token === false) return { level: "warn", summary: `${toolText(tool)}: no token stored (run gh auth login)` };
  return { level: "warn", summary: `${toolText(tool)}: could not check for a token (${token})` };
}

// An agent CLI: where the resolver found it and its --version against SUPPORTED.
// `support` is describeAgentSupport's {version, level, reason}.
export function agentRow(label, tool, support) {
  if (!tool?.path) return { level: "note", summary: `not found (${tool?.reason || "missing"}): ${label} terminals are unavailable` };
  const level = support?.level === "ok" ? "ok" : support?.level === "degraded" ? "warn" : "note";
  const verdict = !support?.level ? "version not read" : support.level === "ok" ? support.reason : `${support.level}: ${support.reason}`;
  return { level, summary: `${toolText(tool)}: ${verdict}` };
}

export function stateDirRow({ dir, reason, exists }) {
  return {
    level: "ok",
    summary: `${dir} (${reason})${exists ? "" : ": not created yet (the first start creates it)"}`,
  };
}

// The LOCK_* record of `service-env.mjs --lock` (or {error}).
export function lockRow(lock) {
  if (!lock || lock.error) return { level: "warn", summary: `could not read the lock: ${lock?.error || "no answer"}` };
  const where = lock.LOCK_HERE === "1" ? "this checkout" : lock.LOCK_ROOT ? `checkout ${lock.LOCK_ROOT}` : "checkout unknown";
  const facts = [
    lock.LOCK_PORT && `port ${lock.LOCK_PORT}`,
    lock.LOCK_MODE && `mode ${lock.LOCK_MODE}`,
    lock.LOCK_BOOT_ID && `boot ${lock.LOCK_BOOT_ID}`,
    lock.LOCK_STARTED_AT && `since ${lock.LOCK_STARTED_AT}`,
    where,
  ].filter(Boolean).join(", ");
  if (lock.LOCK_SOURCE === "none") return { level: "ok", summary: "none: no server holds this state dir" };
  if (lock.LOCK_SOURCE === "legacy-pidfile") {
    if (lock.LOCK_STATE === "live") return { level: "note", summary: `legacy .logs/report-viewer.pid: pid ${lock.LOCK_PID} runs a server.js (${where})` };
    return { level: "note", summary: `legacy .logs/report-viewer.pid: ${lock.LOCK_STATE}${lock.LOCK_PID ? ` (pid ${lock.LOCK_PID})` : ""}` };
  }
  if (lock.LOCK_STATE === "live") return { level: "ok", summary: `held by pid ${lock.LOCK_PID} (${facts})` };
  if (lock.LOCK_STATE === "stale") return { level: "note", summary: `stale: pid ${lock.LOCK_PID} is gone (the next start replaces it)` };
  return { level: "warn", summary: "unreadable server.lock: a start waits for it, then treats it as a dead writer's (anything but a regular file must be removed by hand)" };
}

// `port` is {state: free|scriptorium|other|unknown, bootId, mode, status,
// pids, error}; `lock` the LOCK_* record.
export function portRow(portNumber, port, lock) {
  if (!port) return { level: "warn", summary: "not checked" };
  if (port.state === "free") return { level: "ok", summary: "free" };
  if (port.state === "scriptorium") {
    const ours = lock?.LOCK_STATE === "live" && lock.LOCK_BOOT_ID && lock.LOCK_BOOT_ID === port.bootId;
    const facts = `boot ${port.bootId}${port.mode ? `, mode ${port.mode}` : ""}`;
    if (ours) return { level: "ok", summary: `this state dir's server answers (${facts})` };
    return { level: "warn", summary: `another Scriptorium answers (${facts}): a start here would find the port taken` };
  }
  if (port.state === "other") {
    const who = port.pids?.length ? `pid ${port.pids.join(", ")}` : "another process";
    const said = port.status ? `HTTP ${port.status}` : "no Scriptorium answer";
    return { level: "warn", summary: `in use by ${who} (${said} on /api/config): a start here would find the port taken` };
  }
  return { level: "warn", summary: `could not tell (${port.error || "no answer"})` };
}

export function socketRow({ dir, direct, maxBytes }) {
  const longest = path.join(dir, `${"x".repeat(13)}.sock`);
  const bytes = Buffer.byteLength(longest);
  const fits = bytes <= maxBytes;
  const level = fits ? "ok" : "warn";
  if (dir === direct) return { level, summary: `${bytes} of ${maxBytes} bytes (macOS sun_path is 104 with its NUL)` };
  const directBytes = Buffer.byteLength(path.join(direct, `${"x".repeat(13)}.sock`));
  return { level, summary: `${bytes} of ${maxBytes} bytes through the alias ${dir} (the state dir's own path would be ${directBytes})` };
}

export function envFilesRow({ files, named }) {
  const list = files.map((entry) => `${entry.file} (${entry.present ? "read" : "absent"})`);
  return { level: "note", summary: `${list.join(", ") || "none"}${named ? " [named by SCRIPTORIUM_ENV_FILES]" : ""}` };
}

// `service` is {label, plist, plistExists, workdir, loaded: true|false|null,
// platform, error}.
export function serviceRow(service) {
  if (!service) return { level: "warn", summary: "not checked" };
  if (service.error) return { level: "warn", summary: `${service.label || "?"}: ${service.error}` };
  if (service.platform !== "darwin") {
    return { level: "note", summary: `${service.label}: launchd is macOS-only; run npm start (or your own supervisor)` };
  }
  const plist = service.plistExists ? `plist ${service.plist}${service.workdir ? ` runs ${service.workdir}` : ""}` : `no plist at ${service.plist}`;
  const loaded = service.loaded === true ? "loaded" : service.loaded === false ? "not loaded" : "launchctl not checked";
  return { level: "note", summary: `${service.label}: ${plist}; ${loaded}` };
}

export function modeRow({ mode, source, reason }) {
  return { level: "note", summary: `${mode} (${source}${reason ? `: ${reason}` : ""})` };
}

// One plugin (a plugin-state-dryrun.mjs row): on is ok, off and unavailable
// are notes, failed (an invalid manifest) a warning; never a FAIL. The
// features of a plugin that is on follow its reason.
const PLUGIN_LEVELS = Object.freeze({ on: "ok", off: "note", unavailable: "note", failed: "warn" });
export function pluginRow(plugin) {
  const parts = [`${plugin.state} (${plugin.reason})`];
  const features = Object.entries(plugin.features || {});
  if (plugin.state === "on" && features.length) {
    parts.push(`features: ${features.map(([name, f]) => (f.state === "on" ? `${name} on` : `${name} ${f.state} (${f.reason})`)).join(", ")}`);
  }
  return { level: PLUGIN_LEVELS[plugin.state] ?? "warn", summary: parts.join("; ") };
}

// The Plugins section: a row per plugin, `plugins none` with no manifest, a
// warning when the manifests could not be read ({error}), nothing when not
// gathered (win32).
export function pluginRows(plugins) {
  if (!plugins) return [];
  if (!Array.isArray(plugins)) return [{ key: "plugins", level: "warn", summary: `could not read the manifests: ${plugins.error}` }];
  if (!plugins.length) return [{ key: "plugins", level: "note", summary: "none (no plugins/<id>/manifest.js in this checkout)" }];
  return plugins.map((plugin) => ({ key: plugin.id, ...pluginRow(plugin) }));
}

// The capability table (3.1): every tool this platform uses, its path and
// source or its install hint, and what the login shell found for a missing one.
export function capabilityLines(summary, hints) {
  const lines = [];
  for (const [name, tool] of Object.entries(summary.tools)) {
    if (tool.path) {
      lines.push({ name, text: `${tool.path} (${tool.reason})` });
      continue;
    }
    const parts = ["missing"];
    const hint = installHint(hints[name]);
    if (hint) parts.push(`install: ${hint}`);
    const hit = summary.refined?.[name];
    if (hit) parts.push(`${hit.path} ${hit.note}`);
    lines.push({ name, text: parts.join("; ") });
  }
  return lines;
}

// facts -> {ok, exitCode, checkout, rows, capabilities, plugins, paths}. Each
// row is {section, key, level, summary}.
export function buildReport(facts) {
  const rows = [];
  const add = (section, key, row) => rows.push({ section, key, level: row.level, summary: row.summary });
  add("System", "platform", platformRow(facts.platform));
  if (facts.node) add("System", "node", nodeRow(facts.node));
  const caps = facts.capabilities;
  const hints = facts.installHints || {};
  const refined = caps?.refined || {};
  if (caps) {
    add("System", "git", requiredToolRow("git", caps.tools.git, hints.git, refined.git, facts.gitDevTools || null));
    add("System", "zsh", requiredToolRow("zsh", caps.tools.zsh, hints.zsh, refined.zsh));
  }
  for (const agent of facts.agents || []) add("Agents", agent.name, agentRow(agent.label, agent.tool, agent.support));
  if (caps) {
    if ("gh" in caps.tools) add("Tools", "gh", ghRow(caps.tools.gh, facts.ghToken, hints.gh, refined.gh));
    for (const spec of OPTIONAL_TOOLS) {
      if (spec.on && !spec.on.includes(caps.platform)) continue;
      add("Tools", spec.name, optionalToolRow(spec, caps.tools[spec.name], hints[spec.name], refined[spec.name]));
    }
  }
  if (facts.instance) {
    const { instance } = facts;
    add("Instance", "state dir", stateDirRow(instance.stateDir));
    add("Instance", "lock", lockRow(facts.lock));
    add("Instance", `port ${instance.port}`, portRow(instance.port, facts.port, facts.lock));
    add("Instance", "socket path", socketRow(instance.socket));
    add("Instance", "env files", envFilesRow(instance.envFiles));
    add("Instance", "service", serviceRow(facts.service));
    add("Instance", "mode", modeRow(instance.mode));
  }
  for (const row of pluginRows(facts.plugins)) add("Plugins", row.key, row);
  const failed = rows.filter((row) => row.level === "FAIL");
  return {
    ok: failed.length === 0,
    exitCode: failed.length ? 1 : 0,
    checkout: facts.checkout,
    rows,
    capabilities: caps ? { ...caps, installHints: Object.fromEntries(caps.missing.filter((name) => hints[name]).map((name) => [name, hints[name]])) } : null,
    plugins: facts.plugins ?? null,
    paths: facts.paths || null,
  };
}

const pad = (text, width) => (text.length >= width ? `${text} ` : text.padEnd(width));

export function renderText(report) {
  const out = [`Scriptorium doctor: ${report.checkout} (read-only)`];
  let section = null;
  for (const row of report.rows) {
    if (row.section !== section) {
      section = row.section;
      out.push("", section);
    }
    out.push(`  ${pad(row.level, 6)}${pad(row.key, 19)}${row.summary}`);
  }
  const caps = report.capabilities;
  if (caps) {
    const total = Object.keys(caps.tools).length;
    out.push("", `Capabilities (${caps.platform}): ${total - caps.missing.length} of ${total} tools`);
    for (const line of capabilityLines(caps, caps.installHints || {})) out.push(`  ${pad(line.name, 19)}${line.text}`);
    const facilities = Object.entries(caps.facilities).map(([name, entry]) => `${name}=${entry.via || "none"}`).join(" ");
    out.push(`  facilities: ${facilities}`);
    const apps = Object.entries(caps.apps);
    const found = apps.filter(([, at]) => at).map(([name]) => name);
    const absent = apps.filter(([, at]) => !at).map(([name]) => name);
    out.push(`  apps: ${found.length ? found.join(", ") : "none found"}${absent.length ? `; not found: ${absent.join(", ")}` : ""}`);
    if (caps.refine && caps.refine !== "done") out.push(`  login-shell lookup: ${caps.refine}`);
  }
  const counts = LEVELS.map((level) => [level, report.rows.filter((row) => row.level === level).length]);
  const tally = counts.filter(([, n]) => n).map(([level, n]) => `${n} ${level}`).join(", ");
  const failed = report.rows.filter((row) => row.level === "FAIL").map((row) => row.key);
  out.push("", failed.length ? `FAILED: ${failed.join(", ")} (${tally}; exit 1)` : `OK (${tally}; exit 0)`);
  return `${out.join("\n")}\n`;
}

export function renderPaths(paths) {
  const width = Math.max(...Object.keys(paths).map((key) => key.length)) + 2;
  return `${Object.entries(paths).map(([key, value]) => `${key.padEnd(width)}${value ?? "-"}`).join("\n")}\n`;
}

// NAME='value' lines (service-env.mjs's output, '\'' inside) -> {NAME: value}.
export function parseAssignments(text) {
  const out = {};
  for (const line of String(text ?? "").split("\n")) {
    const match = /^([A-Z_][A-Z0-9_]*)='((?:[^']|'\\'')*)'$/.exec(line);
    if (match) out[match[1]] = match[2].replace(/'\\''/g, "'");
  }
  return out;
}

// ---------------------------------------------------------------- gathering

function run(file, args, { env, timeout = CHILD_TIMEOUT_MS, discardOutput = false } = {}) {
  return new Promise((resolve) => {
    try {
      const child = execFile(file, args, { env, timeout, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({
          code: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
          error: error && !Number.isInteger(error.code) ? String(error.code || error.signal || error.message) : null,
          killed: Boolean(error?.killed),
          stdout: discardOutput ? "" : stdout,
          stderr: discardOutput ? "" : stderr,
        });
      });
      child.stdin?.end();
    } catch (error) {
      resolve({ code: null, error: String(error?.code || error?.message || error), killed: false, stdout: "", stderr: "" });
    }
  });
}

// The service-env.mjs CLI, with the env this doctor was started with: the
// service scripts eval the same lines.
async function serviceEnv(args, shellEnv) {
  const result = await run(process.execPath, [path.join(SCRIPT_DIR, "service-env.mjs"), ...args], { env: shellEnv });
  if (result.code !== 0) {
    const reason = String(result.stderr || result.error || "").trim().split("\n").pop() || `exit ${result.code}`;
    return { error: reason.replace(/^service-env: /, "") };
  }
  return parseAssignments(result.stdout);
}

// macOS's /usr/bin/git is the xcrun stub: a real git only when the developer
// dir `xcode-select -p` names holds usr/bin/git (Command Line Tools or Xcode).
// The stub itself is never run: without the tools it opens the install dialog.
// null elsewhere (another git, another platform).
async function developerTools(gitPath, platform) {
  if (platform !== "darwin" || gitPath !== "/usr/bin/git") return null;
  const result = await run("/usr/bin/xcode-select", ["-p"], { timeout: 5000 });
  const dir = result.code === 0 ? String(result.stdout || "").trim() : "";
  if (!dir) return { ok: false, reason: "xcode-select names no developer dir" };
  if (!fs.existsSync(path.join(dir, "usr", "bin", "git"))) return { ok: false, reason: `${dir} holds no usr/bin/git` };
  return { ok: true, dir };
}

// Free, a Scriptorium (/api/config has a bootId), or another process.
async function checkPort(port, headers, lsofPath) {
  // config.js takes PORT as given (Number): net.connect throws on a bad one.
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { state: "unknown", error: `PORT ${port} is not a port number` };
  const reach = await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(PORT_TIMEOUT_MS, () => done({ state: "unknown", error: "connect timed out" }));
    socket.once("connect", () => done({ state: "open" }));
    socket.once("error", (error) => done(error?.code === "ECONNREFUSED" ? { state: "free" } : { state: "unknown", error: error?.code || "error" }));
  });
  if (reach.state !== "open") return reach;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/config`, { headers, signal: AbortSignal.timeout(PORT_TIMEOUT_MS) });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (response.ok && typeof body?.bootId === "string" && body.bootId) {
      // Whatever answers is printed: no control character reaches the terminal.
      const clean = (value) => value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 80);
      const mode = typeof body.instance?.mode === "string" ? clean(body.instance.mode) : null;
      return { state: "scriptorium", bootId: clean(body.bootId), mode };
    }
    return { state: "other", status: response.status, pids: await listenerPids(port, lsofPath) };
  } catch {
    return { state: "other", status: null, pids: await listenerPids(port, lsofPath) };
  }
}

async function listenerPids(port, lsofPath) {
  if (!lsofPath) return [];
  const result = await run(lsofPath, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 5000 });
  return String(result.stdout || "").split("\n").map((line) => line.trim()).filter((line) => /^\d+$/.test(line));
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// Each plugin's state as a server started from this shell would decide it:
// the dry run's rows (plugin-state-dryrun.mjs pluginStates) over the manifests
// alone (plugins-index.mjs loadPlugins: no server module, no register()), the
// env layers as config.js resolves them (this shell's env, then the env files),
// settings.json as it is now (read-only) and this boot's caps.static, in this
// instance's mode. [] with no plugin, {error} when a manifest cannot be read.
async function pluginFacts(config, shellEnv) {
  try {
    const { loadPlugins } = await import("./plugins-index.mjs");
    const plugins = await loadPlugins(config.ROOT_DIR);
    if (!plugins.length) return [];
    const { pluginStates, settingsAdapter } = await import("./plugin-state-dryrun.mjs");
    const { resolveConfig } = await import("../config/load.js");
    const { SCHEMA } = await import("../config/schema.js");
    const fileEnv = {};
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    config.loadLocalEnvFiles(config.ENV_FILES, {}, quiet, fileEnv);
    const resolved = resolveConfig({ processEnv: shellEnv, fileEnv, settings: {}, schema: SCHEMA, mode: config.INSTANCE_MODE });
    return pluginStates({
      manifests: plugins.map((plugin) => plugin.manifest), resolved, settings: settingsAdapter(config.SETTINGS.current()),
      caps: config.CAPS, mode: config.INSTANCE_MODE, redactValues: [...Object.values(shellEnv), ...Object.values(fileEnv)],
    });
  } catch (error) {
    return { error: String(error?.message || error) };
  }
}

async function gather(config, shellEnv) {
  const caps = config.CAPS;
  const { INSTALL_HINTS } = await import("../capabilities.js");
  const { describeAgentSupport, readAgentVersion } = await import("../agent-adapters.js");
  const { API_TOKEN_HEADER_FILE, readTokenHeaderFile } = await import("../api-token.js");
  const platform = caps.static.platform;
  let engines = null;
  try {
    engines = JSON.parse(readText(path.join(config.ROOT_DIR, "package.json")) || "{}")?.engines?.node ?? null;
  } catch {
    engines = null;
  }
  // gh's env: the schema-derived child env (config/child-env.js, purpose tool)
  // of the env this shell gave: no credential, app knob or prefixed name.
  const { childEnv: schemaChildEnv } = await import(pathToFileURL(path.join(config.ROOT_DIR, "config", "child-env.js")).href);
  const childEnv = schemaChildEnv({}, { purpose: "tool", env: shellEnv });
  const agentSpecs = [
    { name: "claude", kind: "claude", label: "Claude Code" },
    { name: "codex", kind: "codex", label: "Codex" },
    { name: "cursor-agent", kind: "cursor", label: "Cursor Agent" },
  ];
  const gh = caps.tool("gh");
  const launchctl = platform === "darwin" ? caps.tool("launchctl").path : "";
  const [agents, ghToken, serviceVars, lock, port, gitDevTools, , plugins] = await Promise.all([
    Promise.all(agentSpecs.map(async (spec) => {
      const tool = caps.tool(spec.name);
      if (!tool.path) return { ...spec, tool, support: null };
      const versionResult = await readAgentVersion(spec.kind, { binary: tool.path, env: process.env });
      return { ...spec, tool, support: describeAgentSupport(spec.kind, { versionResult }) };
    })),
    gh.path
      ? run(gh.path, ["auth", "token"], { env: childEnv, timeout: 5000, discardOutput: true }).then((result) => {
        if (result.code === 0) return true;
        if (Number.isInteger(result.code)) return false;
        return result.killed ? "gh auth token timed out" : result.error || "gh did not run";
      })
      : null,
    serviceEnv(["--env"], shellEnv),
    serviceEnv(["--lock", config.STATE_DIR, config.ROOT_DIR], shellEnv),
    checkPort(config.PORT, readTokenHeaderFile(path.join(config.STATE_DIR, API_TOKEN_HEADER_FILE)), caps.tool("lsof").path),
    developerTools(caps.tool("git").path, platform),
    caps.refine(),
    pluginFacts(config, shellEnv),
  ]);
  let service;
  if (serviceVars.error) {
    service = { label: config.SERVICE_LABEL, error: serviceVars.error };
  } else {
    service = {
      platform,
      label: serviceVars.LABEL,
      plist: serviceVars.PLIST,
      plistExists: fs.existsSync(serviceVars.PLIST),
      workdir: serviceVars.PLIST_WORKDIR,
      loaded: null,
    };
    if (launchctl) {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const result = await run(launchctl, ["print", `gui/${uid}/${serviceVars.LABEL}`], { timeout: 5000, discardOutput: true });
      service.loaded = Number.isInteger(result.code) ? result.code === 0 : null;
    }
  }
  return {
    checkout: config.ROOT_DIR,
    platform: { platform, release: os.release(), arch: process.arch },
    node: { version: process.version, execPath: process.execPath, engines, nvmrc: readText(path.join(config.ROOT_DIR, ".nvmrc")) },
    capabilities: caps.summary(),
    installHints: INSTALL_HINTS,
    agents,
    ghToken,
    gitDevTools,
    lock,
    port,
    service,
    plugins,
    instance: {
      port: config.PORT,
      stateDir: { dir: config.STATE_DIR, reason: config.STATE_DIR_REASON, exists: fs.existsSync(config.STATE_DIR) },
      socket: { dir: config.PTYHOST_SOCK_DIR, direct: config.PTYHOST_DIR, maxBytes: config.PTYHOST_SOCK_PATH_MAX_BYTES },
      envFiles: { files: config.ENV_FILES.map((file) => ({ file, present: fs.existsSync(file) })), named: config.ENV_FILES_NAMED },
      mode: { mode: config.INSTANCE_MODE, source: config.INSTANCE_MODE_SOURCE, reason: config.INSTANCE_MODE_REASON },
    },
    paths: installPaths(config),
  };
}

// Where this install keeps things, as this shell resolves them (Phase 5's
// purge resolves them here; see --paths above for what `plist` is).
function installPaths(config) {
  return {
    serviceLabel: config.SERVICE_LABEL,
    state: config.STATE_DIR,
    logs: path.join(config.STATE_DIR, "logs"),
    plist: process.platform === "darwin" ? path.join(os.homedir(), "Library", "LaunchAgents", `${config.SERVICE_LABEL}.plist`) : null,
    worktrees: config.WORKTREES_ROOT,
    workspaces: config.WORKSPACES_ROOT,
    viewerBin: config.VIEWER_BIN_DIR,
    // The /tmp socket alias dir, when this state dir's socket paths are too
    // long to bind directly (config.js ptyhostSockDir); else null: the
    // sockets live in the state dir.
    socketDir: config.PTYHOST_SOCK_DIR === config.PTYHOST_DIR ? null : path.dirname(config.PTYHOST_SOCK_DIR),
    legacyPidfile: path.join(config.ROOT_DIR, ".logs", "report-viewer.pid"),
  };
}

export function parseArgs(argv) {
  const opts = { json: false, paths: false };
  for (const arg of argv) {
    if (arg === "--json") opts.json = true;
    else if (arg === "--paths") opts.paths = true;
    else return null;
  }
  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  // stdout carries only the report: a module's log line goes to stderr.
  for (const name of ["log", "info", "debug"]) console[name] = (...args) => console.error(...args);
  // The env as this shell gave it, before config.js scrubs its credential and
  // instance names: what service-env.mjs (and the service scripts) see.
  const shellEnv = { ...process.env };
  const write = (report) => process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
  if (process.platform === "win32") {
    // config.js exits on win32 before it loads anything; say it as a row.
    const report = buildReport({ checkout: CHECKOUT, platform: { platform: process.platform, release: os.release(), arch: process.arch } });
    write(report);
    return report.exitCode;
  }
  const config = await import(pathToFileURL(path.join(CHECKOUT, "config.js")).href);
  if (opts.paths) {
    const paths = installPaths(config);
    process.stdout.write(opts.json ? `${JSON.stringify(paths, null, 2)}\n` : renderPaths(paths));
    return 0;
  }
  const report = buildReport(await gather(config, shellEnv));
  write(report);
  return report.exitCode;
}

// Run only as the entry (probe-doctor imports the pure rows). Compared by
// realpath: node names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`doctor: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
