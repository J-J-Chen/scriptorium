// probe-terminal-env.mjs — what an app terminal inherits: terminal-host's
// terminalEnv -> config/child-env.js childEnv, purpose `terminal` (phase 2
// increment 2.4a: one rule derived from config/schema.js; phase 0 increment 0.4
// first pinned it against config.js's old fixed list), on the ptyhost host.
//
// The server boots the way `npm start` would leave it: fake app secrets in its
// env and in a fixture env file (REPORT_VIEWER_ENV_FILES), npm's lifecycle env
// (npm_lifecycle_event, npm_config_prefix, INIT_CWD, NODE, COLOR), npm's
// `<checkout>/node_modules/.bin` (and an ancestor's) first on PATH, REPORTS_DIR
// and two app knobs 0.4's list never named (SLACK_NOTIF_CACHE_TTL_MS,
// GMAIL_NOTIF_QUERY) under their unprefixed names, an inherited REPORT_VIEWER_*
// flag, an external row (XDG_STATE_HOME), a name no row claims, tmux/screen's
// names and NO_COLOR, and SCRIPTORIUM_TERMINAL_PASS_ENV naming a key only the
// env file sets, an app knob and a credential. HOME is a fixture whose .zshrc
// defines an `nvm` stand-in that prints NVM-BROKEN when npm_config_prefix is
// set (the real nvm refuses to work then). One terminal writes
// `env | cut -d= -f1`, a few values, `echo $PATH` and the nvm verdict to
// fixture files. Pins:
//   - no secret row's name (the spelled-out list below and every non-wire
//     secret row in config/schema.js), no PORT/REPORTS_DIR, no app knob set
//     unprefixed, no name an app-owned (non-external) row claims except a wire
//     name the host sets, no REPORT_VIEWER_*/SCRIPTORIUM_* name but those wire
//     names, no fixture env-file key, no npm_*, INIT_CWD, NODE or COLOR, no
//     DEFAULT_PROJECT_DIR in either spelling (an instance key, 1.6), no TMUX,
//     TMUX_PANE, STY, WINDOW, WINDOWID, COLUMNS, LINES or NO_COLOR;
//   - what passes: XDG_STATE_HOME (an external row) and the unclaimed name,
//     with their launch values; terminal.passEnv's env-file-only key, with the
//     file's value, and its app knob; its credential stays out, and boot logs
//     a `[config] warn invalid terminal.passEnv` line for it;
//   - the terminal is ptyhost-hosted;
//   - no node_modules/.bin entry on PATH, and the nvm stand-in is happy;
//   - REPORT_VIEWER_CLAUDE_ACCOUNTS_URL never arrives with accounts off: the
//     cswap-accounts plugin's onSpawnEnv hook sets it only while on (3.18; it
//     was set and empty before), and every shim reads unset as routing off;
//   - the host env still arrives (REPORT_VIEWER_SIGNAL_URL, _BIN_DIR), and the
//     fixture ~/.zshenv's RV_ZSHENV export too (0.7d: the generated rc sources it);
//     _BIN_DIR is the harness's own shims dir under its temp dir (probe-lib),
//     never the checkout's .viewer-bin a sibling probe server would re-render;
//   - shell integration (phase 3 increment 3.24): the zsh terminal's summary
//     says {shell: "zsh", state: "active"}, and still does once restored by a
//     restart whose $SHELL is bash, where a new terminal is bash, "unsupported";
//   - the cmd3 marker end to end: in a fresh terminal `cx --version` (the
//     fixture alias for codex) binds codex as that terminal's agent, which the
//     typed line alone never did; a plain `ls` before it binds nothing;
//   - the transcript is created 0600 and the state dir is 0700;
//   - boot tightens what older builds left wide: after the state dir, the
//     transcripts dir and the transcript are chmod-ed 0755/0755/0644, a
//     restart leaves them 0700/0700/0600.
//   - the agent binaries (phase 0 increment 0.7a). The server's REAL_* and
//     aliases are blank, REPORT_VIEWER_AGENT_SEARCH_DIRS="" drops the known dirs
//     and TERMINAL_PATH's Homebrew prefix, and its PATH holds a FOREIGN rendered
//     .viewer-bin (another instance's shims) ahead of a fake codex and a user
//     `agent` script, and no claude at all. In the shell: `claude` with
//     REPORT_VIEWER_REAL_CLAUDE="" prints the not-found line and exits 127, and
//     runs a fake once one is on PATH; `codex --version` (the zsh function, and
//     the .viewer-bin wrapper reached through `env`) runs the fake, never the
//     foreign shim, with no loop; with no Cursor CLI resolved, `agent` is not a
//     function and a user `agent` runs with its argv untouched.
//   - the `claude` file shim's nesting guard (phase 0 increment 0.7b), reached
//     from a child shell (zsh's own `claude` function wins in zsh). Its real
//     claude is a fake that records its argv and, given --settings, runs that
//     file's SessionStart hook as Claude would: the hook POSTs to this
//     terminal's /signal, which binds the terminal's agentRecovery session id.
//     `claude -p hi` gets no --settings and leaves that binding unchanged, as do
//     CLAUDECODE=1, `claude mcp list` and a stdin or a stdout that is not a TTY;
//     `claude x` in an interactive bash under script(1) gets --settings and
//     binds it (the control); a foreign .viewer-bin/claude first on PATH with
//     REPORT_VIEWER_REAL_CLAUDE="" exits 127, no loop; zsh's function given a
//     bare REPORT_VIEWER_REAL_CLAUDE (a claude/ dir in the cwd) runs PATH's real
//     claude with one --settings, never the file shim.
// Negative self-test: on a build that spreads process.env into shells, the
// first group fails by name. On the pre-2.4a build (config.js childProcessEnv,
// checked 2026-10-30) the unprefixed app knobs leak and both passEnv checks
// fail.
//
// Run: node scripts/probe-terminal-env.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir } from "./probe-lib.mjs";
import { renderViewerBinFiles, viewerPaths } from "../viewer-bin.js";
// The pure schema modules only: config.js would load .env.local into this process.
import { SCHEMA } from "../config/schema.js";
import { isPrefixedName, rowSpellings, schemaWireNames } from "../config/load.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The unprefixed names config/schema.js's secret rows claim (the credentials
// childEnv strips from every child), spelled out here so a name the schema
// stops claiming fails this probe instead of silently passing.
const SECRET_KEYS = [
  "LINEAR_API_KEY", "LINEAR_API_TOKEN", "SLACK_API_TOKEN", "SLACK_API_KEY", "SLACK_APP_TOKEN",
  "SLACK_RELAY_URL", "SLACK_RELAY_TOKEN", "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET",
  "ANTHROPIC_ADMIN_KEY", "ANTHROPIC_COST_WORKSPACE_ID",
];
// Schema-derived: the names the host sets on purpose (wire rows and exportAs
// names, terminalHostEnv's overrides), every non-wire secret row's names (a
// wire secret goes only to the agent launch it belongs to), and every name an
// app-owned (non-external, non-wire) row claims.
const WIRE_NAMES = schemaWireNames(SCHEMA);
const SCHEMA_SECRET_NAMES = SCHEMA.filter((row) => row.secret && !row.wire).flatMap(rowSpellings);
const APP_ROW_NAMES = new Set(SCHEMA.filter((row) => row.external !== true && !row.wire).flatMap(rowSpellings));
// terminal.passEnv (SCRIPTORIUM_TERMINAL_PASS_ENV): a key only the env file
// sets, an app knob the launch env sets (kept although the schema strips it)
// and a credential the env file sets (skipped, with a boot warning).
const PASS_ENV = ["RV_PROBE_PASS_ENV_KEY", "LINEAR_WORKSPACE", "GMAIL_OAUTH_CLIENT_SECRET"];
// App knobs set unprefixed in the launch env that 0.4's fixed list never named.
const UNPREFIXED_APP_KNOBS = ["SLACK_NOTIF_CACHE_TTL_MS", "GMAIL_NOTIF_QUERY"];
// What terminalEnv drops: node-pty sanitized the tmux/screen and
// size names only when handed process.env itself, and NO_COLOR (a launcher's
// preference) would turn color off in every shell's tools.
const CONFUSING_NAMES = ["TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID", "COLUMNS", "LINES", "NO_COLOR"];
// The values each shell reports (all launch- or file-derived: equal on both servers).
const VALUE_NAMES = ["XDG_STATE_HOME", "RV_PROBE_UNCLAIMED", "RV_PROBE_PASS_ENV_KEY", "LINEAR_WORKSPACE", "REPORT_VIEWER_CLAUDE_ACCOUNTS_URL"];

const fixtureRoot = tmpDir("terminal-env", { reap: true });
const home = path.join(fixtureRoot, "home");
const out = path.join(fixtureRoot, "out");
for (const dir of [home, out, "project", "reports", "workspaces"].map((d) => path.resolve(fixtureRoot, d))) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(
  path.join(home, ".zshrc"),
  [
    "PROMPT='probe> '",
    'nvm() { if [ -n "${npm_config_prefix:-}" ]; then echo NVM-BROKEN; else echo NVM-OK; fi; }',
    // 3.24's cmd3 marker: an alias that hides the agent from the typed line.
    "alias cx=codex",
    "",
  ].join("\n"),
);
// The user's ~/.zshenv (phase 0 increment 0.7d): ZDOTDIR points zsh at the
// generated rc, which must source it.
fs.writeFileSync(path.join(home, ".zshenv"), "export RV_ZSHENV=1\n");
const envFile = path.join(fixtureRoot, "fixture.env");
fs.writeFileSync(
  envFile,
  [
    "RV_PROBE_ENV_FILE_KEY=from-the-env-file",
    // Only this file sets it; terminal.passEnv names it (PASS_ENV).
    "RV_PROBE_PASS_ENV_KEY=kept-from-the-env-file",
    "GMAIL_OAUTH_CLIENT_SECRET=fixture-gmail-secret",
    "ANTHROPIC_COST_WORKSPACE_ID=fixture-workspace",
    "",
  ].join("\n"),
);
const npmBins = [path.join(ROOT_DIR, "node_modules", ".bin"), path.join(path.dirname(ROOT_DIR), "node_modules", ".bin")];

// The agent-binary fixture (0.7a): another instance's rendered .viewer-bin, a
// fake codex, a user `agent` script and a fake claude kept OFF the server's PATH.
const foreignBin = path.join(fixtureRoot, "foreign-viewer-bin");
for (const [rel, { text, mode }] of renderViewerBinFiles({
  paths: viewerPaths(foreignBin, { realAgent: "", nodeExecPath: process.execPath, locale: "en_US.UTF-8" }),
})) {
  fs.mkdirSync(path.dirname(path.join(foreignBin, rel)), { recursive: true });
  fs.writeFileSync(path.join(foreignBin, rel), text, { mode });
}
const fakeScript = (dir, name, label) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nprintf '${label}|%s' "$*"\n`, { mode: 0o755 });
  return dir;
};
const fakeCodexDir = fakeScript(path.join(fixtureRoot, "fake-codex"), "codex", "FAKE-CODEX");
const userAgentDir = fakeScript(path.join(fixtureRoot, "user-bin"), "agent", "USER-AGENT");
const fakeClaudeDir = fakeScript(path.join(fixtureRoot, "fake-claude"), "claude", "FAKE-CLAUDE");
// The 0.7b real claude (reached through REPORT_VIEWER_REAL_CLAUDE): records
// {args, sessionId} to $RV_PROBE_CLAUDE_RECORD; given --settings, it runs that
// file's SessionStart hooks with a trusted transcript, as Claude would.
const recordingClaude = path.join(fixtureRoot, "real-claude", "claude");
fs.mkdirSync(path.dirname(recordingClaude), { recursive: true });
fs.writeFileSync(recordingClaude, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const sessionId = randomUUID();
if (args[0] === "--settings") {
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "probe", sessionId + ".jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: sessionId,
    transcript_path: transcript, cwd: process.cwd() });
  for (const group of JSON.parse(fs.readFileSync(args[1], "utf8")).hooks.SessionStart || []) {
    for (const hook of group.hooks || []) execFileSync("/bin/sh", ["-c", hook.command], { input, stdio: ["pipe", "ignore", "inherit"] });
  }
}
fs.writeFileSync(process.env.RV_PROBE_CLAUDE_RECORD, JSON.stringify({ args, sessionId }));
`, { mode: 0o755 });
// No /opt/homebrew/bin or /usr/local/bin: a real claude/codex there would answer.
const serverPath = [...npmBins, foreignBin, fakeCodexDir, userAgentDir, "/usr/bin:/bin:/usr/sbin:/sbin"].join(":");

const modeOf = (file) => fs.statSync(file).mode & 0o777;
const octal = (mode) => mode.toString(8).padStart(3, "0");

async function waitForFile(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (text.includes("\n")) return text;
    } catch {
      /* not written yet */
    }
    await sleep(50);
  }
  throw new Error(`${path.basename(file)} never appeared`);
}

// One shell's env: its names (`env | cut -d= -f1`), VALUE_NAMES' values
// ("<unset>" when absent), its PATH and the nvm verdict, each through a fixture
// file (tmp+mv where a partial read could mislead).
async function readShellEnv(term, tag) {
  const file = (name) => path.join(out, `${tag}-${name}`);
  const values = VALUE_NAMES.map((name) => `"${name}=\${${name}-<unset>}"`).join(" ");
  term.send(
    `env | cut -d= -f1 > ${file("names")}.tmp && mv ${file("names")}.tmp ${file("names")}; ` +
      `printf '%s\\n' ${values} > ${file("values")}.tmp && mv ${file("values")}.tmp ${file("values")}; ` +
      `echo "$PATH" > ${file("path")}; nvm > ${file("nvm")}; echo "$REPORT_VIEWER_BIN_DIR" > ${file("bin-dir")}\r`,
  );
  const names = new Set((await waitForFile(file("names"))).split("\n").map((line) => line.trim()).filter(Boolean));
  const valueLines = (await waitForFile(file("values"))).split("\n").filter(Boolean);
  const valueOf = Object.fromEntries(valueLines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return {
    names, valueOf, path: (await waitForFile(file("path"))).trim(), nvm: (await waitForFile(file("nvm"))).trim(),
    binDir: (await waitForFile(file("bin-dir"))).trim(),
  };
}

// The server's launch env.
const serverEnv = {
  HOME: home,
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(fixtureRoot, "project"),
  REPORTS_DIR: path.join(fixtureRoot, "reports"),
  REPORT_VIEWER_WORKSPACES_DIR: path.join(fixtureRoot, "workspaces"),
  REPORT_VIEWER_ENV_FILES: envFile,
  REPORT_VIEWER_NOTIF: "0",
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_TASKS: "0",
  REPORT_VIEWER_LEAK_SWEEP: "0",
  REPORT_VIEWER_PROBE_INHERITED_FLAG: "1",
  // Fake secrets in the server's own env (the bootProbeServer blanks for
  // Slack/Linear are set too: a blank name must not reach a shell either).
  GMAIL_OAUTH_CLIENT_ID: "fixture-client.apps.googleusercontent.com",
  ANTHROPIC_ADMIN_KEY: "",
  // App knobs under their unprefixed names, rows 0.4's list never named: the
  // schema rule strips every app-owned row's names (2.4a).
  SLACK_NOTIF_CACHE_TTL_MS: "45000",
  GMAIL_NOTIF_QUERY: "is:unread label:fixture",
  // An external row and a name no row claims: both reach the shell.
  XDG_STATE_HOME: path.join(fixtureRoot, "xdg-state"),
  RV_PROBE_UNCLAIMED: "from-the-launch-env",
  // terminal.passEnv and the app knob it keeps (PASS_ENV).
  SCRIPTORIUM_TERMINAL_PASS_ENV: PASS_ENV.join(","),
  LINEAR_WORKSPACE: "fictional-team",
  // A server started inside tmux/screen, with a sized env and NO_COLOR.
  TMUX: "/tmp/fictional-tmux-501/default,4242,0",
  TMUX_PANE: "%7",
  STY: "4242.fictional",
  WINDOW: "0",
  WINDOWID: "4242",
  COLUMNS: "321",
  LINES: "77",
  NO_COLOR: "1",
  // What `npm start` leaves in the server's env.
  npm_lifecycle_event: "start",
  npm_config_prefix: path.join(fixtureRoot, "npm-prefix"),
  npm_package_name: "report-viewer",
  INIT_CWD: ROOT_DIR,
  NODE: process.execPath,
  COLOR: "1",
  PATH: serverPath,
  // 0.7a: no binary override reaches the resolver, and no known dir either.
  REPORT_VIEWER_AGENT_SEARCH_DIRS: "",
  REPORT_VIEWER_REAL_CLAUDE: "",
  REPORT_VIEWER_CLAUDE_PATH: "",
  REPORT_VIEWER_CLAUDE_BIN: "",
  REPORT_VIEWER_REAL_CODEX: "",
  REPORT_VIEWER_CODEX_PATH: "",
  REPORT_VIEWER_REAL_AGENT: "",
  REPORT_VIEWER_AGENT_PATH: "",
  REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
  // 0.7b: this probe may itself run under Claude Code, whose CLAUDECODE=1
  // would reach the shells and pass every `claude` through. Claude's
  // transcripts (the SessionStart trust root) stay in the fixture HOME.
  CLAUDECODE: undefined,
  CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
};

let harness = null;
let viewer = null;
try {
  harness = await bootProbeServer({ env: serverEnv });
  const terminal = await harness.createTerminal({ cols: 120, rows: 30 });
  viewer = await connectTerminal(harness.port, terminal.id);
  await viewer.waitFor(/probe> /, 15000);
  const shellEnv = await readShellEnv(viewer, "ptyhost");
  const { names, valueOf } = shellEnv;
  const shellPath = shellEnv.path;
  const { nvm } = shellEnv;
  const shellBinDir = shellEnv.binDir;

  const present = (list) => list.filter((name) => names.has(name));
  const secretNames = [...new Set([...SECRET_KEYS, ...SCHEMA_SECRET_NAMES])];
  check(`no app secret reaches the shell (env or env file, blank or set, or named in terminal.passEnv)`,
    present(secretNames).length === 0, present(secretNames).join(", "));
  check(`no PORT or REPORTS_DIR`, present(["PORT", "REPORTS_DIR"]).length === 0, present(["PORT", "REPORTS_DIR"]).join(", "));
  check(`no app knob set unprefixed in the launch env (${UNPREFIXED_APP_KNOBS.join(", ")})`,
    present(UNPREFIXED_APP_KNOBS).length === 0, present(UNPREFIXED_APP_KNOBS).join(", "));
  const appRowNames = [...names].filter((name) => APP_ROW_NAMES.has(name) && !WIRE_NAMES.has(name) && !PASS_ENV.includes(name));
  check(`no name an app-owned schema row claims, but the host's wire names and terminal.passEnv's`,
    appRowNames.length === 0, appRowNames.join(", "));
  const prefixed = [...names].filter((name) => isPrefixedName(name) && !WIRE_NAMES.has(name));
  check(`every REPORT_VIEWER_*/SCRIPTORIUM_* name in the shell is a wire name the host sets`,
    prefixed.length === 0, prefixed.join(", "));
  check(`no key the env file filled`, !names.has("RV_PROBE_ENV_FILE_KEY"));
  const npmNames = [...names].filter((name) => name.startsWith("npm_"));
  check(`no npm_* and no INIT_CWD, NODE or COLOR`,
    npmNames.length === 0 && present(["INIT_CWD", "NODE", "COLOR"]).length === 0,
    [...npmNames, ...present(["INIT_CWD", "NODE", "COLOR"])].join(", "));
  check(`no inherited REPORT_VIEWER_* flag`, !names.has("REPORT_VIEWER_PROBE_INHERITED_FLAG") &&
    !names.has("REPORT_VIEWER_STATE_DIR") && !names.has("REPORT_VIEWER_ENV_FILES") &&
    present(["SCRIPTORIUM_TERMINAL_PASS_ENV", "REPORT_VIEWER_TERMINAL_PASS_ENV"]).length === 0);
  // An instance key (1.6): the server's SCRIPTORIUM_DEFAULT_PROJECT_DIR reaches no shell in either spelling.
  check(`no DEFAULT_PROJECT_DIR in either spelling`,
    present(["SCRIPTORIUM_DEFAULT_PROJECT_DIR", "REPORT_VIEWER_DEFAULT_PROJECT_DIR"]).length === 0,
    present(["SCRIPTORIUM_DEFAULT_PROJECT_DIR", "REPORT_VIEWER_DEFAULT_PROJECT_DIR"]).join(", "));
  check(`no tmux/screen name, COLUMNS, LINES or NO_COLOR`, present(CONFUSING_NAMES).length === 0,
    present(CONFUSING_NAMES).join(", "));
  check(`the host env still arrives (REPORT_VIEWER_SIGNAL_URL, REPORT_VIEWER_BIN_DIR)`,
    names.has("REPORT_VIEWER_SIGNAL_URL") && names.has("REPORT_VIEWER_BIN_DIR"));
  // 3.18: only the cswap-accounts plugin's onSpawnEnv hook sets it, and only
  // while on; off, nothing does, and childEnv strips an inherited one (a wire
  // name). The shims test `-n`, so unset reads as routing off, as "" did.
  check(`REPORT_VIEWER_CLAUDE_ACCOUNTS_URL is unset with accounts off (no plugin hook sets it)`,
    !names.has("REPORT_VIEWER_CLAUDE_ACCOUNTS_URL"), JSON.stringify(valueOf.REPORT_VIEWER_CLAUDE_ACCOUNTS_URL));
  check(`an external row (XDG_STATE_HOME) and a name no row claims pass with their launch values`,
    valueOf.XDG_STATE_HOME === serverEnv.XDG_STATE_HOME && valueOf.RV_PROBE_UNCLAIMED === serverEnv.RV_PROBE_UNCLAIMED,
    JSON.stringify(valueOf));
  check(`terminal.passEnv keeps a key only the env file sets (its file value) and an app knob`,
    valueOf.RV_PROBE_PASS_ENV_KEY === "kept-from-the-env-file" && valueOf.LINEAR_WORKSPACE === serverEnv.LINEAR_WORKSPACE,
    JSON.stringify(valueOf));
  const passEnvWarning = harness.logs().split("\n")
    .find((line) => line.includes("[config] warn invalid terminal.passEnv") && line.includes("GMAIL_OAUTH_CLIENT_SECRET"));
  check(`the credential terminal.passEnv names is skipped with a boot warning (names only)`,
    Boolean(passEnvWarning) && !passEnvWarning.includes("fixture-gmail-secret"),
    passEnvWarning || (harness.logs().match(/\[config\][^\n]*/g) || ["no [config] line"]).join(" | "));
  // probe-lib's per-probe shims dir: a sibling probe server's boot never rewrites them.
  check(`the shims are this probe's own (REPORT_VIEWER_BIN_DIR under its temp dir, not the checkout's .viewer-bin)`,
    shellBinDir === harness.binDir && shellBinDir.startsWith(`${harness.baseDir}${path.sep}`)
      && fs.existsSync(path.join(shellBinDir, "zdotdir", ".zshrc")),
    `${shellBinDir} vs ${harness.binDir}`);
  check(`the user's ~/.zshenv runs (its RV_ZSHENV export is in the shell)`, names.has("RV_ZSHENV"));
  const nodeModulesBins = shellPath.split(":").filter((entry) => /node_modules\/\.bin\/?$/.test(entry));
  check(`no node_modules/.bin on the shell's PATH`, nodeModulesBins.length === 0, nodeModulesBins.join(", ") || shellPath);
  check(`the shell's PATH still carries the server's own entries`, shellPath.split(":").includes("/usr/bin"), shellPath);
  check(`nvm is not refused (npm_config_prefix never reaches the shell)`, nvm === "NVM-OK", nvm);

  check("the terminal is ptyhost-hosted", terminal.host === "ptyhost", terminal.host);

  // --- shell integration and the cmd3 marker (3.24) ---
  const summaryOf = async (id) => {
    const { terminals } = await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json();
    return terminals.find((entry) => entry.id === id) || null;
  };
  const zshSummary = await summaryOf(terminal.id);
  check(`the zsh terminal's shellIntegration is {shell: zsh, state: active}`,
    JSON.stringify(zshSummary?.shellIntegration) === JSON.stringify({ shell: "zsh", state: "active" }),
    JSON.stringify(zshSummary?.shellIntegration));
  const aliasTerminal = await harness.createTerminal({ cols: 120, rows: 30 });
  const aliasViewer = await connectTerminal(harness.port, aliasTerminal.id);
  try {
    await aliasViewer.waitFor(/probe> /, 15000);
    aliasViewer.send(`ls > /dev/null; echo $? > ${path.join(out, "alias-ls.rc")}\r`);
    await waitForFile(path.join(out, "alias-ls.rc"));
    const afterLs = await summaryOf(aliasTerminal.id);
    aliasViewer.send(`cx --version > ${path.join(out, "alias-codex")} 2>&1; echo $? > ${path.join(out, "alias-codex.rc")}\r`);
    const aliasRc = (await waitForFile(path.join(out, "alias-codex.rc"))).trim();
    const aliasText = fs.readFileSync(path.join(out, "alias-codex"), "utf8");
    let afterAlias = null;
    for (let i = 0; i < 40 && afterAlias?.agentRecovery?.provider !== "codex"; i += 1) {
      afterAlias = await summaryOf(aliasTerminal.id);
      if (afterAlias?.agentRecovery?.provider !== "codex") await sleep(50);
    }
    check(`cmd3: \`cx --version\` (alias cx=codex) runs codex and binds it as the terminal's agent; \`ls\` bound none`,
      aliasRc === "0" && aliasText.startsWith("FAKE-CODEX|") && afterLs?.agentRecovery === null &&
        afterAlias?.agentRecovery?.provider === "codex",
      JSON.stringify({ aliasRc, aliasText: aliasText.slice(0, 40), ls: afterLs?.agentRecovery, alias: afterAlias?.agentRecovery }));
  } finally {
    aliasViewer.close();
  }

  // --- the agent binaries (0.7a) ---
  const config = await (await fetch(`http://127.0.0.1:${harness.port}/api/config`)).json();
  check(`/api/config agents: codex past the foreign shims, no claude, no Cursor CLI`,
    config.agents?.codex === path.join(fakeCodexDir, "codex") && config.agents?.claude === "" && config.agents?.cursor === "",
    JSON.stringify(config.agents));
  check(`the boot log names them ([agents] … claude=missing …)`,
    harness.logs().includes(`[agents] claude=missing codex=${path.join(fakeCodexDir, "codex")} cursor=missing`),
    (harness.logs().match(/\[agents\][^\n]*/) || ["no [agents] line"])[0]);
  const o = (name) => path.join(out, name);
  viewer.send(
    `claude --version > ${o("claude-missing")} 2>&1; echo $? > ${o("claude-missing.rc")}; ` +
      `codex --version > ${o("codex-fn")} 2>&1; echo $? > ${o("codex-fn.rc")}; ` +
      `env REPORT_VIEWER_REAL_CODEX= codex --version > ${o("codex-wrapper")} 2>&1; echo $? > ${o("codex-wrapper.rc")}; ` +
      `whence -w agent > ${o("agent-kind")}; agent hello world > ${o("agent")} 2>&1; echo $? > ${o("agent.rc")}; ` +
      `export PATH="${fakeClaudeDir}:$PATH"; claude hi > ${o("claude-fake")} 2>&1; echo $? > ${o("claude-fake.rc")}\r`,
  );
  const result = async (name) => {
    const rc = (await waitForFile(o(`${name}.rc`))).trim();
    return { rc, text: fs.readFileSync(o(name), "utf8") };
  };
  const missing = await result("claude-missing");
  check(`claude with REPORT_VIEWER_REAL_CLAUDE="" and none on PATH: the not-found line, exit 127`,
    missing.rc === "127" && missing.text.includes("claude: not found on PATH"), `${missing.rc} ${missing.text.trim()}`);
  const codexFn = await result("codex-fn");
  check(`codex --version (zsh function) runs the fake past a foreign .viewer-bin, no loop`,
    codexFn.rc === "0" && codexFn.text.startsWith("FAKE-CODEX|-c ") && codexFn.text.endsWith(" --version"),
    `${codexFn.rc} ${codexFn.text.slice(0, 120)}`);
  const codexWrapper = await result("codex-wrapper");
  check(`codex --version via the .viewer-bin wrapper (REAL_CODEX blank) skips both generated dirs`,
    codexWrapper.rc === "0" && codexWrapper.text.startsWith("FAKE-CODEX|-c ") && codexWrapper.text.endsWith(" --version"),
    `${codexWrapper.rc} ${codexWrapper.text.slice(0, 120)}`);
  const agentKind = fs.readFileSync(o("agent-kind"), "utf8").trim();
  const agent = await result("agent");
  check(`no Cursor CLI: \`agent\` is not our function, and a user agent runs with its argv untouched`,
    agentKind === "agent: command" && agent.rc === "0" && agent.text === "USER-AGENT|hello world",
    `${agentKind}; ${agent.rc} ${agent.text}`);
  const fake = await result("claude-fake");
  check(`claude with REPORT_VIEWER_REAL_CLAUDE="" runs a fake once it is on PATH`,
    fake.rc === "0" && /^FAKE-CLAUDE\|--settings \S+claude-hooks\.json hi$/.test(fake.text), `${fake.rc} ${fake.text}`);

  // --- the claude file shim's nesting guard (0.7b) ---
  // zsh's PATH now leads with the 0.7a fake; put .viewer-bin back in front so a
  // child shell's `claude` is the file shim, and aim the shim at the recorder.
  const boundSession = async () => {
    const { terminals } = await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json();
    return terminals.find((entry) => entry.id === terminal.id)?.agentRecovery?.sessionId ?? null;
  };
  const shimCase = async (name, command) => {
    viewer.send(`RV_PROBE_CLAUDE_RECORD=${o(name)} ${command}; echo $? > ${o(`${name}.rc`)}\r`);
    const rc = (await waitForFile(o(`${name}.rc`))).trim();
    let recorded = null;
    try {
      recorded = JSON.parse(fs.readFileSync(o(name), "utf8"));
    } catch {
      /* the fake never ran */
    }
    return { rc, recorded, args: recorded ? recorded.args.join(" ") : "(not run)" };
  };
  viewer.send(`export PATH="$REPORT_VIEWER_BIN_DIR:$PATH" REPORT_VIEWER_REAL_CLAUDE=${recordingClaude}; echo ok > ${o("shim-setup")}\r`);
  await waitForFile(o("shim-setup"));
  const boundBefore = await boundSession();
  const printCase = await shimCase("shim-print", "bash -c 'claude -p hi'");
  const boundAfterPrint = await boundSession();
  check(`claude -p hi from a child shell: the real claude, no --settings`,
    printCase.rc === "0" && printCase.args === "-p hi", `${printCase.rc} ${printCase.args}`);
  check(`claude -p hi: the terminal's /signal binding is unchanged (no hook ran)`,
    boundAfterPrint === boundBefore, `${boundBefore} -> ${boundAfterPrint}`);
  const nested = await shimCase("shim-claudecode", "CLAUDECODE=1 bash -c 'claude x'");
  check(`CLAUDECODE=1 claude x: no --settings`, nested.args === "x", `${nested.rc} ${nested.args}`);
  const admin = await shimCase("shim-admin", "bash -c 'claude mcp list'");
  check(`claude mcp list: untouched`, admin.args === "mcp list", `${admin.rc} ${admin.args}`);
  const piped = await shimCase("shim-no-tty", "bash -c 'claude x' < /dev/null");
  check(`claude x with a stdin that is not a TTY: no --settings`, piped.args === "x", `${piped.rc} ${piped.args}`);
  const redirected = await shimCase("shim-no-tty-out", "bash -c 'claude x' > /dev/null");
  check(`claude x with a stdout that is not a TTY: no --settings`, redirected.args === "x",
    `${redirected.rc} ${redirected.args}`);
  const boundAfterPassThrough = await boundSession();
  check(`no pass-through call moved the terminal's /signal binding`,
    boundAfterPassThrough === boundBefore, `${boundBefore} -> ${boundAfterPassThrough}`);
  const interactive = await shimCase("shim-tty", "script -q /dev/null bash -ic 'claude x'");
  // The harness's own shims dir (probe-lib renders each probe server's under its temp dir).
  const hooksFile = path.join(harness.binDir, "claude-hooks.json");
  check(`script -q /dev/null bash -ic 'claude x': --settings with this instance's hooks`,
    interactive.args === `--settings ${hooksFile} x`, `${interactive.rc} ${interactive.args}`);
  const boundAfterInteractive = await boundSession();
  check(`the interactive call's SessionStart hook reached /signal (the control: it binds the session id)`,
    Boolean(interactive.recorded) && boundAfterInteractive === interactive.recorded.sessionId,
    `${boundAfterInteractive} vs ${interactive.recorded?.sessionId}`);
  viewer.send(
    `env REPORT_VIEWER_REAL_CLAUDE= PATH="${foreignBin}:$REPORT_VIEWER_BIN_DIR:/usr/bin:/bin" claude x > ${o("shim-foreign")} 2>&1; ` +
      `echo $? > ${o("shim-foreign.rc")}\r`,
  );
  const foreign = await result("shim-foreign");
  check(`a foreign .viewer-bin/claude first on PATH, REPORT_VIEWER_REAL_CLAUDE="": 127, no loop`,
    foreign.rc === "127" && foreign.text.includes("claude: not found on PATH"), `${foreign.rc} ${foreign.text.trim()}`);
  // zsh's own function with a bare REPORT_VIEWER_REAL_CLAUDE (say
  // REPORT_VIEWER_CLAUDE_BIN=claude) and a claude/ dir in the cwd: -x passes
  // there, but `command claude` would land in the file shim, first on PATH
  // (a doubled --settings, or a self-exec loop). It must take PATH's real claude.
  const bareCwd = path.join(fixtureRoot, "bare-cwd");
  fs.mkdirSync(path.join(bareCwd, "claude"), { recursive: true });
  viewer.send(`builtin cd ${bareCwd}\r`);
  const zshBare = await shimCase("zsh-bare",
    `PATH="$REPORT_VIEWER_BIN_DIR:${path.dirname(recordingClaude)}:$PATH" REPORT_VIEWER_REAL_CLAUDE=claude claude x`);
  viewer.send("builtin cd - > /dev/null\r");
  check(`zsh claude x, a bare REPORT_VIEWER_REAL_CLAUDE and a claude/ dir in the cwd: PATH's real claude, one --settings`,
    zshBare.rc === "0" && zshBare.args === `--settings ${hooksFile} x`, `${zshBare.rc} ${zshBare.args}`);

  const transcript = path.join(harness.stateDir, "transcripts", `${terminal.id}.log`);
  check(`the transcript is created 0600`, fs.existsSync(transcript) && modeOf(transcript) === 0o600,
    fs.existsSync(transcript) ? octal(modeOf(transcript)) : "missing");
  check(`the state dir is 0700`, modeOf(harness.stateDir) === 0o700, octal(modeOf(harness.stateDir)));
  const ptyhostDir = path.join(harness.stateDir, "ptyhost");
  check("the ptyhost dir is created 0700", modeOf(ptyhostDir) === 0o700, octal(modeOf(ptyhostDir)));

  // Boot tightens what an older build left world-readable.
  viewer.close();
  viewer = null;
  const transcriptsDir = path.dirname(transcript);
  fs.chmodSync(harness.stateDir, 0o755);
  fs.chmodSync(transcriptsDir, 0o755);
  fs.chmodSync(transcript, 0o644);
  if (fs.existsSync(ptyhostDir)) fs.chmodSync(ptyhostDir, 0o755);
  // A $SHELL that is not zsh from here on (3.24): new plain terminals run bash.
  await harness.restart({ SHELL: "/bin/bash" });
  check(`boot chmods the state dir back to 0700`, modeOf(harness.stateDir) === 0o700, octal(modeOf(harness.stateDir)));
  check(`boot chmods the transcripts dir to 0700`, modeOf(transcriptsDir) === 0o700, octal(modeOf(transcriptsDir)));
  check(`boot chmods an existing transcript to 0600`, modeOf(transcript) === 0o600, octal(modeOf(transcript)));
  if (fs.existsSync(ptyhostDir)) {
    check(`boot chmods the ptyhost dir to 0700`, modeOf(ptyhostDir) === 0o700, octal(modeOf(ptyhostDir)));
  }
  const restored = await summaryOf(terminal.id);
  check(`restored by a restart, the zsh terminal is still {shell: zsh, state: active}`,
    JSON.stringify(restored?.shellIntegration) === JSON.stringify({ shell: "zsh", state: "active" }),
    JSON.stringify(restored?.shellIntegration));
  const bashTerminal = await harness.createTerminal({ cols: 100, rows: 28 });
  const bash = await summaryOf(bashTerminal.id);
  check(`SHELL=/bin/bash: a new terminal is bash, shellIntegration {shell: bash, state: unsupported}`,
    bash?.shell === "/bin/bash" && JSON.stringify(bash?.shellIntegration) === JSON.stringify({ shell: "bash", state: "unsupported" }),
    JSON.stringify({ shell: bash?.shell, shellIntegration: bash?.shellIntegration }));
} catch (error) {
  check(`probe ran to completion`, false, `${error.message}\n${harness?.logs().slice(-2000) || ""}`);
} finally {
  viewer?.close();
  await harness?.shutdown();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
finish("probe-terminal-env");
